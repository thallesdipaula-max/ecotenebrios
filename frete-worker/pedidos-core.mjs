// Registro de pedidos (Vercel Blob privado) + emissão automática de etiqueta no Melhor Envio.
// Fluxo: Mercado Pago aprova -> webhook (/api/webhook-mp) ou /api/pedido -> busca pagamento na API do MP
// -> salva pedido no Blob -> compra e gera a etiqueta no Melhor Envio -> salva rastreio/link de impressão.

import { put, get, list } from '@vercel/blob';
import { ORIGIN_CEP, PRODUCTS, handleQuoteRequest } from './frete-core.mjs';

const ORDERS_PREFIX = 'orders/';
const FULFILLMENT_COOLDOWN_MS = 5 * 60 * 1000;

const memoryOrders = new Map();

function hasBlob(env) {
  return Boolean(String(env?.BLOB_READ_WRITE_TOKEN || '').trim());
}

function orderPath(id) {
  const safe = String(id || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'sem-id';
  return `${ORDERS_PREFIX}${safe}.json`;
}

export async function saveOrder(env, order) {
  order.updatedAt = new Date().toISOString();
  if (!hasBlob(env)) {
    memoryOrders.set(order.id, JSON.parse(JSON.stringify(order)));
    return order;
  }
  await put(orderPath(order.id), JSON.stringify(order, null, 2), {
    access: 'private',
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: 'application/json',
    token: String(env.BLOB_READ_WRITE_TOKEN).trim(),
  });
  return order;
}

export async function getOrderById(env, id) {
  const path = orderPath(id);
  if (!id) return null;
  if (!hasBlob(env)) return memoryOrders.get(id) || null;
  const blob = await get(path, {
    access: 'private',
    useCache: false,
    token: String(env.BLOB_READ_WRITE_TOKEN).trim(),
  });
  if (!blob) return null;
  try {
    const text = await new Response(blob.stream).text();
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function listOrders(env, { limit = 100 } = {}) {
  if (!hasBlob(env)) {
    return Array.from(memoryOrders.values()).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }
  const token = String(env.BLOB_READ_WRITE_TOKEN).trim();
  const listing = await list({ prefix: ORDERS_PREFIX, limit: Math.min(Math.max(limit, 1), 1000), token });
  const blobs = (listing.blobs || [])
    .slice()
    .sort((a, b) => String(b.uploadedAt).localeCompare(String(a.uploadedAt)));
  const orders = [];
  for (const b of blobs) {
    const blob = await get(b.pathname, { access: 'private', useCache: false, token });
    if (!blob) continue;
    try {
      const text = await new Response(blob.stream).text();
      orders.push(JSON.parse(text));
    } catch {}
  }
  orders.sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)));
  return orders;
}

function mpToken(env) {
  return String(env?.MP_ACCESS_TOKEN || '').trim();
}

async function getMPPayment(env, paymentId) {
  const token = mpToken(env);
  if (!token) throw new Error('MP_ACCESS_TOKEN não configurado.');
  const res = await fetch(`https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch {}
  return { ok: res.ok, status: res.status, data };
}

async function getMPMerchantOrder(env, merchantOrderId) {
  const token = mpToken(env);
  if (!token) throw new Error('MP_ACCESS_TOKEN não configurado.');
  const res = await fetch(`https://api.mercadopago.com/merchant_orders/${encodeURIComponent(merchantOrderId)}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch {}
  return { ok: res.ok, status: res.status, data };
}

function meBase(env) {
  return String(env?.MELHOR_ENVIO_SANDBOX || '').toLowerCase() === 'true'
    ? 'https://sandbox.melhorenvio.com.br'
    : 'https://melhorenvio.com.br';
}

function meHeaders(env) {
  const email = String(env?.MELHOR_ENVIO_EMAIL || 'raissa_sarles@hotmail.com').trim();
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${String(env?.MELHOR_ENVIO_TOKEN || '').trim()}`,
    'User-Agent': `Ecotenebrios (${email})`,
  };
}

async function meRequest(env, method, path, body) {
  const res = await fetch(`${meBase(env)}${path}`, {
    method,
    headers: meHeaders(env),
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  return { ok: res.ok, status: res.status, data };
}

function extractMeError(data) {
  if (!data) return '';
  if (typeof data === 'string') return data;
  if (typeof data.error === 'string') return data.error;
  if (data.error) return JSON.stringify(data.error);
  if (data.errors) return JSON.stringify(data.errors);
  if (data.message) return String(data.message);
  if (data.raw) return String(data.raw);
  return JSON.stringify(data).slice(0, 400);
}

function isBalanceError(message) {
  return /saldo|balance|insuficient|insufficient|sem cr[eé]dito|credit|wallet|carteira|pagamento/i.test(String(message || ''));
}

const DEFAULT_LOGGI_EXPRESS_AGENCY_ID = 38840; // Pegaki Tatuífer - Rua Quinze de Novembro, 895, Centro, Tatuí/SP

function normText(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
}

function requiredAgencyId(env, order) {
  const carrier = normText(order?.shipping?.carrier);
  const service = normText(order?.shipping?.serviceName);
  if (carrier.includes('loggi') && service.includes('express')) {
    const id = Number(env?.MELHOR_ENVIO_AGENCY_ID || DEFAULT_LOGGI_EXPRESS_AGENCY_ID);
    return Number.isFinite(id) && id > 0 ? Math.round(id) : DEFAULT_LOGGI_EXPRESS_AGENCY_ID;
  }
  return null;
}

function formatAgency(a, fallbackId) {
  const addr = a?.address || {};
  const city = addr.city?.city || (typeof addr.city === 'string' ? addr.city : '');
  const uf = addr.city?.state?.state_abbr || addr.state_abbr || '';
  return {
    id: a?.id ?? fallbackId ?? null,
    name: a?.name || '',
    company: a?.company_name || '',
    address: addr.address || '',
    number: addr.number || '',
    complement: addr.complement || '',
    district: addr.district || '',
    city,
    uf,
    cep: addr.postal_code || '',
  };
}

async function captureMeAgency(env, order, detail) {
  const f = order.fulfillment || (order.fulfillment = {});
  const raw = detail?.agency_id ?? detail?.agency?.id ?? null;
  if (raw == null || raw === '' || raw === 0) return;
  const id = Number(raw) || raw;
  if (f.agency && String(f.agency.id) === String(id) && (f.agency.address || f.agency.name)) return;
  let a = detail?.agency && typeof detail.agency === 'object' ? detail.agency : null;
  if (!a) {
    try {
      const res = await meRequest(env, 'GET', `/api/v2/me/shipment/agencies/${encodeURIComponent(id)}`);
      if (res.ok && res.data) a = res.data;
    } catch {}
  }
  f.agency = formatAgency(a, id);
}

function nowIso() {
  return new Date().toISOString();
}

export function pushEvent(order, type, message) {
  order.events = Array.isArray(order.events) ? order.events : [];
  const msg = String(message || '');
  const last = order.events[order.events.length - 1];
  if (last && last.type === type && last.message === msg) return;
  order.events.push({ at: nowIso(), type, message: msg });
  if (order.events.length > 100) order.events = order.events.slice(-100);
}

function sanitizeOrderId(raw) {
  return String(raw || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
}

function orderIdFromPayment(payment) {
  const ext = String(payment?.external_reference || '').trim();
  if (ext) return sanitizeOrderId(ext);
  return `MP-${payment?.id || Date.now()}`;
}

function parseItemsFromPayment(payment) {
  const meta = payment?.metadata || {};
  const rawItems = Array.isArray(payment?.additional_info?.items) ? payment.additional_info.items : [];
  const items = rawItems
    .filter((it) => it && !String(it.id || '').startsWith('frete-'))
    .map((it) => {
      const cleanId = String(it.id || '');
      const spec = PRODUCTS[cleanId];
      const quantity = Math.max(1, Math.floor(Number(it.quantity) || 1));
      const unitPrice = Number(it.unit_price);
      return {
        id: spec ? cleanId : null,
        name: String(it.title || spec?.name || 'Produto'),
        quantity,
        unitPrice: Number.isFinite(unitPrice) ? unitPrice : (spec?.price || 0),
      };
    });

  if (items.length) return items;

  // Fallback para pedidos antigos sem additional_info.items
  const summary = String(meta.items_summary || '').split('|').map((s) => s.trim()).filter(Boolean);
  const parsed = [];
  for (const part of summary) {
    const m = part.match(/^(\d+)\s*x\s*(.+)$/i);
    if (!m) continue;
    const quantity = Math.max(1, Number(m[1]) || 1);
    const rawName = m[2].replace(/\s*\(\d+%\s*OFF\)\s*$/i, '').trim();
    const entry = Object.entries(PRODUCTS).find(([, spec]) => spec.name.toLowerCase() === rawName.toLowerCase());
    const spec = entry ? entry[1] : null;
    const discountMatch = m[2].match(/(\d+)%\s*OFF/i);
    const discount = discountMatch ? Number(discountMatch[1]) / 100 : 0;
    parsed.push({
      id: entry ? entry[0] : null,
      name: rawName,
      quantity,
      unitPrice: spec ? Number((spec.price * (1 - discount)).toFixed(2)) : 0,
    });
  }
  return parsed;
}

function parseVolumes(meta) {
  try {
    const raw = meta?.volumes_json;
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .map((v) => ({
        weight: Number(v.weight || 0),
        height: Number(v.height || 0),
        width: Number(v.width || 0),
        length: Number(v.length || 0),
      }))
      .filter((v) => v.weight > 0 && v.height > 0 && v.width > 0 && v.length > 0);
  } catch {
    return [];
  }
}

export function buildOrderFromPayment(payment, existing = null) {
  const meta = payment?.metadata || {};
  const items = parseItemsFromPayment(payment);
  const productsTotal = Number(items.reduce((sum, it) => sum + it.unitPrice * it.quantity, 0).toFixed(2));

  const shipping = {
    serviceId: meta.service_id ? String(meta.service_id) : null,
    serviceName: String(meta.shipping_service || ''),
    carrier: String(meta.carrier || ''),
    days: Number(meta.shipping_days || 0) || null,
    charged: Number(meta.shipping_cost || 0),
    cep: String(meta.cep || '').replace(/\D/g, '').slice(0, 8),
    street: String(meta.street || ''),
    number: String(meta.number || ''),
    complement: String(meta.complement || ''),
    neighborhood: String(meta.neighborhood || ''),
    city: String(meta.city || ''),
    uf: String(meta.uf || '').toUpperCase().slice(0, 2),
    fullAddress: String(meta.full_address || ''),
    volumes: parseVolumes(meta),
  };

  const order = {
    id: orderIdFromPayment(payment),
    createdAt: existing?.createdAt || payment?.date_created || nowIso(),
    updatedAt: nowIso(),
    status: existing?.status || 'pending_payment',
    payment: {
      id: String(payment?.id ?? existing?.payment?.id ?? ''),
      status: String(payment?.status || ''),
      statusDetail: String(payment?.status_detail || ''),
      method: String(payment?.payment_method_id || ''),
      type: String(payment?.payment_type_id || ''),
      amount: Number(payment?.transaction_amount ?? existing?.payment?.amount ?? 0),
      netAmount: Number(payment?.transaction_details?.net_received_amount ?? 0),
      paidAt: payment?.date_approved || null,
      externalReference: String(payment?.external_reference || ''),
    },
    customer: {
      name: String(meta.customer_name || payment?.payer?.first_name || '') + (meta.customer_name ? '' : (payment?.payer?.last_name ? ' ' + payment.payer.last_name : '')),
      cpf: String(meta.cpf || payment?.payer?.identification?.number || ''),
      whatsapp: String(meta.whatsapp || ''),
      pet: String(meta.pet || ''),
    },
    items,
    totals: {
      products: productsTotal,
      shippingCharged: shipping.charged,
      charged: Number(payment?.transaction_amount ?? Number((productsTotal + shipping.charged).toFixed(2))),
    },
    shipping,
    fulfillment: existing?.fulfillment || {
      status: 'not_started',
      attempts: 0,
      lastAttemptAt: null,
      melhorenvioOrderId: null,
      protocol: null,
      tracking: null,
      labelUrl: null,
      shippingPaid: null,
      error: null,
    },
    events: Array.isArray(existing?.events) ? existing.events : [],
    lastSyncAt: existing?.lastSyncAt || null,
  };
  return order;
}

function buildFallbackVolumes(order) {
  let totalWeight = 0;
  let totalQty = 0;
  for (const it of order.items || []) {
    const spec = it.id && PRODUCTS[it.id] ? PRODUCTS[it.id] : null;
    const qty = Math.max(1, Number(it.quantity) || 1);
    totalQty += qty;
    totalWeight += (spec ? spec.weight : 0.1) * qty;
  }
  const height = Math.min(100, Math.max(6, 6 * Math.max(1, totalQty)));
  return [{
    weight: Number(Math.max(0.1, totalWeight).toFixed(2)),
    height,
    width: 11,
    length: 16,
  }];
}

async function resolveShipping(env, order) {
  const shipping = order.shipping || {};
  if (shipping.serviceId && Array.isArray(shipping.volumes) && shipping.volumes.length) {
    return { ok: true };
  }

  const itemsQty = {};
  for (const it of order.items || []) {
    if (it.id && PRODUCTS[it.id]) itemsQty[it.id] = (itemsQty[it.id] || 0) + Math.max(1, Number(it.quantity) || 1);
  }
  if (!shipping.cep || Object.keys(itemsQty).length === 0) {
    return { ok: false, error: 'Dados de envio insuficientes no pagamento para emitir a etiqueta.' };
  }

  const quoteRes = await handleQuoteRequest({ cep: shipping.cep, items: itemsQty }, env);
  if (quoteRes.status !== 200) {
    return { ok: false, error: quoteRes.data?.error || 'Não foi possível recotar o frete para emitir a etiqueta.' };
  }
  const quotes = quoteRes.data?.quotes || [];
  const norm = (s) => String(s || '').trim().toLowerCase();
  let match = quotes.find((q) => norm(q.company) === norm(shipping.carrier) && norm(q.name) === norm(shipping.serviceName));
  if (!match) match = quotes.find((q) => norm(q.name) === norm(shipping.serviceName));
  if (!match) match = quotes.find((q) => norm(q.company) === norm(shipping.carrier));
  if (!match) {
    return { ok: false, error: `Modalidade "${shipping.serviceName}" (${shipping.carrier}) não encontrada na recotação.` };
  }

  shipping.serviceId = String(match.id);
  shipping.serviceName = match.name || shipping.serviceName;
  shipping.carrier = match.company || shipping.carrier;
  shipping.days = match.days || shipping.days;
  if ((!Array.isArray(shipping.volumes) || !shipping.volumes.length) && Array.isArray(match.volumes) && match.volumes.length) {
    shipping.volumes = match.volumes;
  }
  if (!Array.isArray(shipping.volumes) || !shipping.volumes.length) {
    shipping.volumes = buildFallbackVolumes(order);
  }
  order.shipping = shipping;
  return { ok: true };
}

function buildCartPayload(env, order) {
  const fromEmail = String(env?.MELHOR_ENVIO_EMAIL || 'raissa_sarles@hotmail.com');
  const customer = order.customer || {};
  const shipping = order.shipping || {};
  const items = order.items || [];
  const toPhone = String(customer.whatsapp || '').replace(/\D/g, '');
  const productsTotal = Number(items.reduce((s, it) => s + Number(it.unitPrice || 0) * Number(it.quantity || 1), 0).toFixed(2));

  const payload = {
    service: Number(shipping.serviceId),
    from: {
      name: String(env?.MELHOR_ENVIO_FROM_NAME || 'Raíssa Sarles Oliveira De Paula'),
      email: fromEmail,
      phone: String(env?.MELHOR_ENVIO_FROM_PHONE || '15996808638'),
      document: String(env?.MELHOR_ENVIO_FROM_DOCUMENT || '09809534647'),
      state_register: 'ISENTO',
      address: String(env?.MELHOR_ENVIO_FROM_ADDRESS || 'Rua Anisio Mariano Correa'),
      number: String(env?.MELHOR_ENVIO_FROM_NUMBER || '1045'),
      complement: '',
      district: String(env?.MELHOR_ENVIO_FROM_DISTRICT || 'Residencial Astória'),
      city: String(env?.MELHOR_ENVIO_FROM_CITY || 'Tatuí'),
      state_abbr: String(env?.MELHOR_ENVIO_FROM_UF || 'SP'),
      postal_code: ORIGIN_CEP,
      country_id: 'BR',
    },
    to: {
      name: customer.name || '',
      email: String(env?.MELHOR_ENVIO_TO_EMAIL || 'ecotenebrios@gmail.com'),
      phone: toPhone,
      document: String(customer.cpf || '').replace(/\D/g, ''),
      state_register: 'ISENTO',
      address: shipping.street || '',
      number: shipping.number || '',
      complement: shipping.complement || '',
      district: shipping.neighborhood || '',
      city: shipping.city || '',
      state_abbr: shipping.uf || '',
      postal_code: shipping.cep || '',
      country_id: 'BR',
    },
    products: items.map((it) => ({
      name: it.name,
      quantity: String(it.quantity || 1),
      unitary_value: String(Number(it.unitPrice || 0).toFixed(2)),
    })),
    volumes: (shipping.volumes || []).map((v) => ({
      height: Math.max(1, Math.round(Number(v.height) || 1)),
      width: Math.max(1, Math.round(Number(v.width) || 1)),
      length: Math.max(1, Math.round(Number(v.length) || 1)),
      weight: Number(Number(v.weight || 0.1).toFixed(3)),
    })),
    options: {
      insurance_value: productsTotal,
      receipt: false,
      own_hand: false,
      reverse: false,
      non_commercial: true,
      platform: 'Ecotenebrios',
      reminder: `Pedido ${order.id}`,
      tags: [{
        tag: order.id,
        url: `https://ecotenebrios.com.br/sucesso/?external_reference=${encodeURIComponent(order.id)}`,
      }],
    },
  };
  const agencyId = requiredAgencyId(env, order);
  if (agencyId) payload.agency = agencyId;
  return payload;
}

async function attemptFulfillment(env, order) {
  const f = order.fulfillment;
  f.attempts = (Number(f.attempts) || 0) + 1;
  f.lastAttemptAt = nowIso();
  f.error = null;

  const resolved = await resolveShipping(env, order);
  if (!resolved.ok) {
    f.status = 'manual_review';
    f.error = resolved.error;
    order.status = 'manual_review';
    pushEvent(order, 'manual_review', resolved.error || 'Revisão manual necessária');
    await saveOrder(env, order);
    return;
  }

  const requiredAgency = requiredAgencyId(env, order);

  // 1) Carrinho no Melhor Envio
  // Migra carrinhos antigos criados sem ponto de coleta (Loggi Express exige Pegaki definido no carrinho).
  if (f.melhorenvioOrderId && requiredAgency && !f.paidAt && !f.generatedAt && Number(f.cartAgencyId || 0) !== Number(requiredAgency)) {
    const oldId = f.melhorenvioOrderId;
    const del = await meRequest(env, 'DELETE', `/api/v2/me/cart/${encodeURIComponent(oldId)}`);
    pushEvent(order, 'cart_recreated', `Carrinho antigo removido para definir o ponto de coleta (Pegaki ${requiredAgency})${del.ok ? '' : ' — aviso: remoção retornou HTTP ' + del.status}`);
    f.melhorenvioOrderId = null;
    f.protocol = null;
    f.shippingQuoted = null;
    f.agency = null;
    f.meStatus = null;
    if (order.shipping) delete order.shipping.quotedAtCart;
    await saveOrder(env, order);
  }

  if (!f.melhorenvioOrderId) {
    f.status = 'creating_cart';
    order.status = 'label_processing';
    await saveOrder(env, order);

    const payload = buildCartPayload(env, order);
    const cart = await meRequest(env, 'POST', '/api/v2/me/cart', payload);
    if (!cart.ok || !cart.data?.id) {
      const msg = extractMeError(cart.data) || `Falha ao criar envio no Melhor Envio (HTTP ${cart.status}).`;
      f.status = 'label_error';
      f.error = msg;
      order.status = 'label_error';
      pushEvent(order, 'label_error', msg);
      await saveOrder(env, order);
      return;
    }
    f.melhorenvioOrderId = String(cart.data.id);
    f.protocol = cart.data.protocol || null;
    f.cartAgencyId = requiredAgency || null;
    await captureMeAgency(env, order, cart.data);
    if (requiredAgency && !f.agency) await captureMeAgency(env, order, { agency_id: requiredAgency });
    f.shippingQuoted = Number(cart.data.price ?? cart.data.quote ?? NaN);
    if (Number.isFinite(f.shippingQuoted)) order.shipping.quotedAtCart = f.shippingQuoted;
    pushEvent(order, 'cart_created', `Envio criado no Melhor Envio${f.protocol ? ' (' + f.protocol + ')' : ''}${requiredAgency ? ' • ponto de coleta definido' : ''}`);
    await saveOrder(env, order);
  }

  const meOrderId = f.melhorenvioOrderId;

  // 2) Compra da etiqueta (checkout usa saldo da carteira Melhor Envio)
  if (!f.paidAt) {
    f.status = 'paying_label';
    await saveOrder(env, order);

    const checkout = await meRequest(env, 'POST', '/api/v2/me/shipment/checkout', { orders: [meOrderId] });
    if (!checkout.ok) {
      const msg = extractMeError(checkout.data) || `Falha ao pagar etiqueta no Melhor Envio (HTTP ${checkout.status}).`;
      const alreadyPaid = /j[aá]\s+foram\s+pagas|already\s+paid|j[aá]\s+paga/i.test(msg);
      if (!alreadyPaid) {
        f.status = isBalanceError(msg) ? 'awaiting_balance' : 'label_error';
        f.error = msg;
        order.status = f.status;
        pushEvent(order, f.status, msg);
        await saveOrder(env, order);
        return;
      }
    }
    const paidOrder = checkout.data?.purchase?.orders?.[0];
    f.paidAt = paidOrder?.paid_at || nowIso();
    if (paidOrder && Number.isFinite(Number(paidOrder.price))) f.shippingPaid = Number(paidOrder.price);
    pushEvent(order, 'label_paid', `Etiqueta paga no Melhor Envio${Number.isFinite(f.shippingPaid) ? ' (R$ ' + f.shippingPaid.toFixed(2).replace('.', ',') + ')' : ''}`);
    await saveOrder(env, order);
  }

  // 3) Geração da etiqueta
  if (!f.generatedAt) {
    f.status = 'generating_label';
    await saveOrder(env, order);

    const gen = await meRequest(env, 'POST', '/api/v2/me/shipment/generate', { orders: [meOrderId] });
    const genEntry = gen.data && typeof gen.data === 'object' ? gen.data[meOrderId] : null;
    const genOk = gen.ok && (!genEntry || genEntry.status !== false);
    if (!genOk) {
      const msg = extractMeError(gen.data) || `Falha ao gerar etiqueta no Melhor Envio (HTTP ${gen.status}).`;
      f.status = 'label_error';
      f.error = msg;
      order.status = 'label_error';
      pushEvent(order, 'label_error', msg);
      await saveOrder(env, order);
      return;
    }
    f.generatedAt = nowIso();
    pushEvent(order, 'label_generated', 'Etiqueta gerada');
    await saveOrder(env, order);
  }

  // 4) Link público de impressão (opcional, não bloqueia)
  if (!f.labelUrl) {
    try {
      const printRes = await meRequest(env, 'POST', '/api/v2/me/shipment/print', { orders: [meOrderId], mode: 'public' });
      if (printRes.ok && printRes.data?.url) f.labelUrl = printRes.data.url;
    } catch {}
  }

  // 5) Detalhes/rastreio
  try {
    const detail = await meRequest(env, 'GET', `/api/v2/me/orders/${encodeURIComponent(meOrderId)}`);
    if (detail.ok && detail.data) {
      f.tracking = detail.data.tracking || detail.data.self_tracking || f.tracking || null;
      f.meStatus = detail.data.status || f.meStatus || null;
      if (Number.isFinite(Number(detail.data.price))) f.shippingPaid = Number(detail.data.price);
      f.paidAt = detail.data.paid_at || f.paidAt;
      f.generatedAt = detail.data.generated_at || f.generatedAt;
      await captureMeAgency(env, order, detail.data);
    }
  } catch {}

  f.status = 'label_issued';
  f.issuedAt = nowIso();
  f.error = null;
  order.status = 'label_issued';
  pushEvent(order, 'label_issued', `Etiqueta emitida${f.tracking ? ' • Rastreio ' + f.tracking : ''}`);
  await saveOrder(env, order);
}

function publicSummary(order, extra = {}) {
  const f = order?.fulfillment || {};
  const base = {
    orderId: order?.id || null,
    paymentId: order?.payment?.id || null,
    paymentStatus: order?.payment?.status || null,
    carrier: order?.shipping?.carrier || null,
    service: order?.shipping?.serviceName || null,
    tracking: f.tracking || null,
    labelIssued: f.status === 'label_issued',
    status: f.status || 'not_started',
    ...extra,
  };

  if (f.status === 'label_issued') {
    base.message = base.tracking
      ? 'Pagamento aprovado e etiqueta emitida! Código de rastreio: ' + base.tracking
      : 'Pagamento aprovado e etiqueta emitida! O rastreio aparece em breve.';
  } else if (f.status === 'awaiting_balance') {
    base.awaitingBalance = true;
    base.message = 'Pagamento aprovado! Sua etiqueta está na fila de emissão — a Raíssa envia o rastreio pelo WhatsApp.';
  } else if (f.status === 'label_error' || f.status === 'manual_review') {
    base.message = 'Pagamento aprovado! A etiqueta será emitida manualmente e a Raíssa envia o rastreio pelo WhatsApp.';
  } else if (f.status === 'processing' || f.status === 'creating_cart' || f.status === 'paying_label' || f.status === 'generating_label') {
    base.message = 'Pagamento aprovado! Estamos emitindo a sua etiqueta...';
  } else {
    base.message = 'Pagamento aprovado! Estamos preparando o seu pedido.';
  }
  return base;
}

// Processa um pagamento do Mercado Pago: registra o pedido e emite a etiqueta (idempotente).
export async function processPayment(env, paymentId, { force = false, expectedRef = '' } = {}) {
  const pid = String(paymentId || '').replace(/\D/g, '');
  if (!pid) return { status: 400, data: { error: 'payment_id inválido.' } };

  let mp;
  try {
    mp = await getMPPayment(env, pid);
  } catch (e) {
    return { status: 500, data: { error: 'Falha ao consultar o Mercado Pago.', detail: String(e?.message || e) } };
  }
  if (!mp.ok) {
    if (mp.status === 404) return { status: 404, data: { error: 'Pagamento não encontrado.' } };
    return { status: 502, data: { error: 'Erro ao consultar o Mercado Pago.' } };
  }
  const payment = mp.data;
  if (expectedRef && String(payment.external_reference || '') !== String(expectedRef)) {
    return { status: 403, data: { error: 'Pedido não corresponde a este pagamento.' } };
  }
  const paymentStatus = String(payment.status || '').toLowerCase();
  if (paymentStatus !== 'approved') {
    const externalRef = payment.external_reference || null;
    return {
      status: 200,
      data: {
        orderId: externalRef || null,
        paymentId: pid,
        paymentStatus,
        status: paymentStatus === 'pending' || paymentStatus === 'in_process' ? 'pending_payment' : paymentStatus,
        labelIssued: false,
        message: paymentStatus === 'rejected' || paymentStatus === 'cancelled'
          ? 'Pagamento não aprovado.'
          : 'Pagamento ainda não aprovado. Assim que o Pix/boleto compensar, a etiqueta é emitida automaticamente.',
      },
    };
  }

  const existing = await getOrderById(env, orderIdFromPayment(payment));
  const order = buildOrderFromPayment(payment, existing);
  order.status = existing?.status === 'label_issued' ? 'label_issued' : 'paid';
  const f = order.fulfillment;
  if (!existing) {
    pushEvent(order, 'payment_approved', `Pagamento aprovado via ${payment.payment_method_id || 'Mercado Pago'} (R$ ${Number(payment.transaction_amount || 0).toFixed(2).replace('.', ',')})`);
  }

  // Já emitido de verdade (etiqueta gerada): devolve resumo sem repetir nada
  if (f.status === 'label_issued' && f.generatedAt) {
    await saveOrder(env, order);
    return { status: 200, data: publicSummary(order) };
  }

  const lastAttempt = f.lastAttemptAt ? Date.parse(f.lastAttemptAt) : 0;
  const age = Date.now() - lastAttempt;
  const inProcessing = f.status === 'processing' || f.status === 'creating_cart' || f.status === 'paying_label' || f.status === 'generating_label';
  const inProcessingRecent = inProcessing && age < 2 * 60 * 1000;
  const recentlyAttempted = age < FULFILLMENT_COOLDOWN_MS;
  const cooldownStatuses = new Set(['awaiting_balance', 'label_error', 'manual_review']);

  // Evita concorrência (webhook + página de sucesso) e repetição de erros recentes
  if (!force && (inProcessingRecent || (cooldownStatuses.has(f.status) && recentlyAttempted))) {
    return { status: 200, data: publicSummary(order) };
  }

  // Registra o pedido antes de tentar a etiqueta
  f.status = 'processing';
  order.status = 'paid';
  await saveOrder(env, order);

  try {
    await attemptFulfillment(env, order);
  } catch (e) {
    f.status = 'label_error';
    f.error = String(e?.message || e);
    order.status = 'label_error';
    pushEvent(order, 'label_error', f.error);
    await saveOrder(env, order);
  }

  return { status: 200, data: publicSummary(order) };
}

export async function processMerchantOrder(env, merchantOrderId, opts = {}) {
  const mo = await getMPMerchantOrder(env, merchantOrderId);
  if (!mo.ok) return { status: 404, data: { error: 'Ordem de pagamento não encontrada.' } };
  const payments = Array.isArray(mo.data?.payments) ? mo.data.payments : [];
  const approved = payments.find((p) => String(p.status || '').toLowerCase() === 'approved') || payments[0];
  if (!approved?.id) return { status: 200, data: { status: 'pending_payment', labelIssued: false } };
  return processPayment(env, approved.id, opts);
}

export async function retryOrderByOrderId(env, orderId) {
  const order = await getOrderById(env, orderId);
  if (!order) return { status: 404, data: { error: 'Pedido não encontrado.' } };
  if (order.payment?.id) return processPayment(env, order.payment.id, { force: true });
  return { status: 400, data: { error: 'Pedido sem pagamento associado.' } };
}

// Atualiza status/rastreio de um pedido direto no Melhor Envio.
export async function syncOrderWithMelhorEnvio(env, order) {
  const f = order.fulfillment || (order.fulfillment = {});
  if (!f.melhorenvioOrderId) return { updated: false, error: 'Pedido ainda sem envio no Melhor Envio.' };

  const detail = await meRequest(env, 'GET', `/api/v2/me/orders/${encodeURIComponent(f.melhorenvioOrderId)}`);
  if (!detail.ok || !detail.data) {
    return { updated: false, error: extractMeError(detail.data) || `Falha ao consultar o Melhor Envio (HTTP ${detail.status}).` };
  }
  const d = detail.data;
  const before = { tracking: f.tracking || null, meStatus: f.meStatus || null };
  f.tracking = d.tracking || d.self_tracking || f.tracking || null;
  f.meStatus = d.status || f.meStatus || null;
  if (Number.isFinite(Number(d.price))) f.shippingPaid = Number(d.price);
  f.paidAt = d.paid_at || f.paidAt || null;
  f.generatedAt = d.generated_at || f.generatedAt || null;
  f.postedAt = d.posted_at || f.postedAt || null;
  f.deliveredAt = d.delivered_at || f.deliveredAt || null;
  await captureMeAgency(env, order, d);

  if (!f.labelUrl && f.generatedAt) {
    try {
      const printRes = await meRequest(env, 'POST', '/api/v2/me/shipment/print', { orders: [f.melhorenvioOrderId], mode: 'public' });
      if (printRes.ok && printRes.data?.url) f.labelUrl = printRes.data.url;
    } catch {}
  }

  const st = String(f.meStatus || '').toLowerCase();
  const hasGenerated = Boolean(f.generatedAt || ['generated', 'posted', 'delivered'].includes(st));
  if (!hasGenerated && f.status === 'label_issued') {
    f.status = f.paidAt ? 'label_processing' : 'processing';
    if (order.status === 'label_issued') order.status = f.paidAt ? 'label_processing' : 'paid';
  }
  if (st === 'delivered' && order.status !== 'delivered') {
    order.status = 'delivered';
    pushEvent(order, 'delivered', 'Envio entregue');
  } else if (st === 'posted' && order.status !== 'posted' && order.status !== 'delivered') {
    order.status = 'posted';
    pushEvent(order, 'posted', 'Envio postado');
  } else if ((st === 'canceled' || st === 'cancelled') && order.status !== 'canceled') {
    order.status = 'canceled';
    pushEvent(order, 'canceled', 'Envio cancelado no Melhor Envio');
  } else if (f.status !== 'label_issued' && hasGenerated) {
    f.status = 'label_issued';
    if (!f.issuedAt) f.issuedAt = nowIso();
    if (!f.generatedAt) f.generatedAt = d.generated_at || nowIso();
    order.status = order.status === 'label_processing' ? 'label_issued' : order.status;
    pushEvent(order, 'label_issued', `Etiqueta emitida${f.tracking ? ' • Rastreio ' + f.tracking : ''}`);
  }

  order.lastSyncAt = nowIso();
  await saveOrder(env, order);
  return {
    updated: before.tracking !== (f.tracking || null) || before.meStatus !== (f.meStatus || null),
    order,
  };
}

export async function syncActiveOrders(env) {
  const orders = await listOrders(env, { limit: 100 });
  const results = [];
  for (const order of orders) {
    const st = String(order.fulfillment?.meStatus || '').toLowerCase();
    if (!order.fulfillment?.melhorenvioOrderId) continue;
    if (st === 'delivered' || st === 'canceled' || st === 'cancelled') continue;
    try {
      const r = await syncOrderWithMelhorEnvio(env, order);
      results.push({ id: order.id, updated: !!r.updated, error: r.error || null, meStatus: order.fulfillment?.meStatus || null });
    } catch (e) {
      results.push({ id: order.id, updated: false, error: String(e?.message || e) });
    }
  }
  return results;
}

export async function addOrderNote(env, orderId, note) {
  const order = await getOrderById(env, orderId);
  if (!order) return { status: 404, data: { error: 'Pedido não encontrado.' } };
  const text = String(note || '').trim().slice(0, 500);
  if (!text) return { status: 400, data: { error: 'Anotação vazia.' } };
  pushEvent(order, 'note', text);
  await saveOrder(env, order);
  return { status: 200, data: { ok: true, order } };
}
