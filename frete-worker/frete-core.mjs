// Lógica compartilhada entre Cloudflare Worker (produção) e local-proxy.mjs (teste local).
// Origem: Tatuí/SP (18279-626) | Caixa padrão: 16 x 11 x 6 cm | Trava carga viva: <= 5 dias úteis.

export const ORIGIN_CEP = '18279626';
export const MAX_LIVE_DAYS = 5;

// Transportadoras com ponto de postagem confirmado em Tatuí/SP
const TATUI_CARRIERS = new Set(['correios', 'jadlog', 'loggi', 'jet', 'j&t', 'j&t express']);

// Ponto de postagem padrão: Pegaki Tatuífer (Tatuí/SP) — serviços aceitos por essa unidade.
export const PICKUP_AGENCY_ID = 38840;
export const PICKUP_AGENCY_SERVICES = new Set([1, 2, 12, 17, 22, 27, 31, 33, 36]);

export const ALLOWED_ORIGINS = new Set([
  'https://ecotenebrios.com.br',
  'https://www.ecotenebrios.com.br',
  'http://localhost:8080',
  'http://127.0.0.1:8080',
]);

export const PRODUCTS = {
  vivo: { name: 'Tenébrios Vivos (Kit)', price: 49.90, weight: 0.10, width: 11, height: 6, length: 16, live: true },
  desidratado: { name: 'Tenébrios Desidratados (50g)', price: 39.90, weight: 0.10, width: 11, height: 6, length: 16, live: false },
  minhoca: { name: 'Minhocas Californianas (50un)', price: 39.90, weight: 0.10, width: 11, height: 6, length: 16, live: true },
  frass: { name: 'Frass de Tenébrio (500g)', price: 39.90, weight: 0.55, width: 11, height: 6, length: 16, live: false },
};

const LOCAL_CITIES = new Set([
  'tatui', 'tatuí', 'boituva', 'cerquilho', 'cesario lange', 'cesário lange', 'sorocaba', 'itapetininga',
]);

const SUL_SUDESTE = new Set(['SP', 'RJ', 'MG', 'ES', 'PR', 'SC', 'RS']);

export function corsHeaders(origin) {
  const allow = ALLOWED_ORIGINS.has(origin) ? origin : 'https://ecotenebrios.com.br';
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Credentials': 'true',
    'Vary': 'Origin',
  };
}

export function cleanCep(cep) {
  return String(cep || '').replace(/\D/g, '').slice(0, 8);
}

export async function lookupCep(cep) {
  try {
    const res = await fetch(`https://viacep.com.br/ws/${cep}/json/`, {
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data.erro) return null;
    return {
      cep: data.cep || cep,
      street: data.logradouro || '',
      city: data.localidade || '',
      uf: (data.uf || '').toUpperCase(),
      neighborhood: data.bairro || '',
    };
  } catch {
    return null;
  }
}

export function computeCartSummary(items) {
  const productsPayload = [];
  let totalItems = 0;
  let subtotal = 0;
  let hasLive = false;

  for (const [id, rawQty] of Object.entries(items || {})) {
    const spec = PRODUCTS[id];
    const qty = Math.max(0, Math.min(50, Math.floor(Number(rawQty) || 0)));
    if (!spec || qty <= 0) continue;
    totalItems += qty;
    subtotal += spec.price * qty;
    if (spec.live) hasLive = true;
    productsPayload.push({
      id,
      width: spec.width,
      height: spec.height,
      length: spec.length,
      weight: spec.weight,
      insurance_value: spec.price,
      quantity: qty,
    });
  }

  const discountRate = totalItems === 2 ? 0.05 : totalItems >= 3 ? 0.10 : 0;
  const finalSubtotal = Number((subtotal * (1 - discountRate)).toFixed(2));
  return { productsPayload, totalItems, subtotal, discountRate, finalSubtotal, hasLive };
}

export function applyBusinessRules(rawQuotes, { cepInfo, finalSubtotal, hasLive }) {
  const uf = cepInfo?.uf || '';
  const cityNorm = (cepInfo?.city || '').trim().toLowerCase();
  const isLocal = uf === 'SP' && LOCAL_CITIES.has(cityNorm);
  const qualifiesFree =
    (uf === 'SP' && finalSubtotal >= 49.90) ||
    (SUL_SUDESTE.has(uf) && uf !== 'SP' && finalSubtotal >= 100);

  let quotes = (Array.isArray(rawQuotes) ? rawQuotes : [])
    .filter((q) => {
      if (q.error || q.price == null || Number(q.price) <= 0) return false;
      const comp = (q.company?.name || '').trim().toLowerCase();
      return TATUI_CARRIERS.has(comp) && PICKUP_AGENCY_SERVICES.has(Number(q.id));
    })
    .map((q) => {
      const price = Number(Number(q.custom_price ?? q.price).toFixed(2));
      const days = Number(q.custom_delivery_time ?? q.delivery_time ?? 0);
      const company = q.company?.name || 'Transportadora';
      const volumes = (Array.isArray(q.packages) ? q.packages : [])
        .map((p) => ({
          weight: Number(p?.weight || 0),
          height: Number(p?.dimensions?.height || 0),
          width: Number(p?.dimensions?.width || 0),
          length: Number(p?.dimensions?.length || 0),
        }))
        .filter((v) => v.weight > 0 && v.height > 0 && v.width > 0 && v.length > 0);
      return {
        id: String(q.id),
        name: q.name || 'Envio',
        company,
        price,
        originalPrice: price,
        days,
        isFree: false,
        isExpress: /sedex|express|\.com|package/i.test(q.name || '') || days <= 3,
        volumes,
      };
    });

  let filteredOutSlow = false;
  if (hasLive) {
    const fast = quotes.filter((q) => q.days > 0 && q.days <= MAX_LIVE_DAYS);
    if (fast.length < quotes.length) filteredOutSlow = true;
    quotes = fast;
  }

  quotes.sort((a, b) => a.price - b.price || a.days - b.days);

  // Marca frete grátis na opção econômica/rápida padrão elegível (mantendo originalPrice para ancoragem)
  if (qualifiesFree && quotes.length > 0) {
    // Em SP ou Sul/SE elegível, prioriza a opção mais barata dentro do prazo seguro (ex: SEDEX em SP)
    const target = quotes[0];
    target.isFree = true;
    target.price = 0;
  }

  if (isLocal) {
    quotes.unshift({
      id: 'local-tatui',
      name: 'Entrega Expressa Local',
      company: 'Ecotenébrios (Tatuí e Região)',
      price: 0,
      originalPrice: 0,
      days: 1,
      isFree: false,
      isLocalCombo: true,
      note: 'Mesmo dia ou dia seguinte, combinado com a Raíssa no WhatsApp',
    });
  }

  return {
    quotes,
    qualifiesFree,
    isLocal,
    hasLive,
    filteredOutSlow,
    maxLiveDays: MAX_LIVE_DAYS,
  };
}

export async function handleQuoteRequest(body, env) {
  const cep = cleanCep(body?.cep);
  if (cep.length !== 8) {
    return { status: 400, data: { error: 'Informe um CEP válido com 8 dígitos.' } };
  }

  const cart = computeCartSummary(body?.items);
  if (cart.totalItems === 0) {
    return { status: 400, data: { error: 'Adicione ao menos 1 item ao pedido.' } };
  }

  const cepInfo = await lookupCep(cep);
  const token = (env.MELHOR_ENVIO_TOKEN || '').trim();
  const email = (env.MELHOR_ENVIO_EMAIL || 'raissa_sarles@hotmail.com').trim();
  const isSandbox = String(env.MELHOR_ENVIO_SANDBOX || '').toLowerCase() === 'true';

  if (!token || token === 'COLE_SEU_TOKEN_AQUI') {
    // Modo simulado apenas para desenvolvimento local antes do token ser colado
    if (String(env.ALLOW_MOCK || '') === 'true') {
      const uf = cepInfo?.uf || 'SP';
      const basePac = uf === 'SP' ? 19.90 : SUL_SUDESTE.has(uf) ? 26.50 : 42.90;
      const baseSedex = uf === 'SP' ? 22.90 : SUL_SUDESTE.has(uf) ? 34.90 : 58.90;
      const mockRaw = [
        { id: 1, name: 'PAC', company: { name: 'Correios' }, price: basePac, delivery_time: uf === 'SP' ? 4 : 8 },
        { id: 2, name: 'SEDEX', company: { name: 'Correios' }, price: baseSedex, delivery_time: uf === 'SP' ? 2 : 4 },
        { id: 3, name: '.Package', company: { name: 'Jadlog' }, price: basePac + 2, delivery_time: uf === 'SP' ? 3 : 6 },
      ];
      const rules = applyBusinessRules(mockRaw, { cepInfo, finalSubtotal: cart.finalSubtotal, hasLive: cart.hasLive });
      return { status: 200, data: { mock: true, cep, location: cepInfo, ...rules } };
    }
    return { status: 503, data: { error: 'Token do Melhor Envio não configurado.' } };
  }

  const baseUrl = isSandbox ? 'https://sandbox.melhorenvio.com.br' : 'https://melhorenvio.com.br';
  const res = await fetch(`${baseUrl}/api/v2/me/shipment/calculate`, {
    method: 'POST',
    headers: {
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
      'User-Agent': `Ecotenebrios (${email})`,
    },
    body: JSON.stringify({
      from: { postal_code: ORIGIN_CEP },
      to: { postal_code: cep },
      products: cart.productsPayload,
      options: { receipt: false, own_hand: false },
    }),
  });

  if (!res.ok) {
    const errTxt = await res.text();
    return { status: 502, data: { error: 'Erro ao consultar o Melhor Envio.', detail: errTxt.slice(0, 200) } };
  }

  const rawQuotes = await res.json();
  const rules = applyBusinessRules(rawQuotes, { cepInfo, finalSubtotal: cart.finalSubtotal, hasLive: cart.hasLive });
  return { status: 200, data: { mock: false, cep, location: cepInfo, ...rules } };
}


export function isValidCpf(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return false;
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += Number(d[i]) * (10 - i);
  let rev = 11 - (sum % 11);
  if (rev >= 10) rev = 0;
  if (rev !== Number(d[9])) return false;
  sum = 0;
  for (let i = 0; i < 10; i++) sum += Number(d[i]) * (11 - i);
  rev = 11 - (sum % 11);
  if (rev >= 10) rev = 0;
  return rev === Number(d[10]);
}

export async function handleCheckoutRequest(body, env, origin = '') {
  const cep = cleanCep(body?.cep);
  if (cep.length !== 8) {
    return { status: 400, data: { error: 'Informe um CEP válido com 8 dígitos.' } };
  }

  const cart = computeCartSummary(body?.items);
  if (cart.totalItems === 0) {
    return { status: 400, data: { error: 'Adicione ao menos 1 item ao pedido.' } };
  }

  const cust = body?.customer || {};
  const custName = String(cust.name || '').trim().replace(/\s+/g, ' ');
  const nameParts = custName.split(' ').filter(Boolean);
  const cpfDigits = String(cust.cpf || '').replace(/\D/g, '');
  const waDigits = String(cust.whatsapp || '').replace(/\D/g, '');
  const number = String(cust.number || '').trim();
  const complement = String(cust.complement || '').trim();
  const pet = String(cust.pet || '').trim();

  if (nameParts.length < 2 || custName.length < 5) {
    return { status: 400, data: { error: 'Informe nome e sobrenome completos de quem vai receber.' } };
  }
  if (!isValidCpf(cpfDigits)) {
    return { status: 400, data: { error: 'Informe um CPF válido para emissão da etiqueta da transportadora.' } };
  }
  if (waDigits.length < 10) {
    return { status: 400, data: { error: 'Informe seu WhatsApp com DDD para enviarmos o rastreio.' } };
  }
  if (!number) {
    return { status: 400, data: { error: 'Informe o número do endereço para entrega.' } };
  }

  // Recalcula frete no servidor (Zero Trust)
  const quoteRes = await handleQuoteRequest({ cep, items: body.items }, env);
  if (quoteRes.status !== 200) return quoteRes;

  const quoteId = String(body?.quoteId || '');
  const quote = (quoteRes.data.quotes || []).find((q) => String(q.id) === quoteId);
  if (!quote) {
    return { status: 400, data: { error: 'Modalidade de frete inválida para este CEP.' } };
  }
  if (quote.isLocalCombo) {
    return { status: 400, data: { error: 'Entrega local em Tatuí e região é combinada pelo WhatsApp.' } };
  }

  const loc = quoteRes.data.location || {};
  const street = String(cust.street || loc.street || '').trim();
  const neighborhood = String(cust.neighborhood || loc.neighborhood || '').trim();
  const city = String(cust.city || loc.city || '').trim();
  const uf = String(cust.uf || loc.uf || '').trim().toUpperCase();
  if (!street) {
    return { status: 400, data: { error: 'Informe a rua/logradouro para entrega.' } };
  }
  if (!neighborhood) {
    return { status: 400, data: { error: 'Informe o bairro para entrega.' } };
  }
  if (!city || uf.length !== 2) {
    return { status: 400, data: { error: 'Informe a cidade e o estado (UF) para entrega.' } };
  }

  const fullAddress = `${street}, ${number}${complement ? ' - ' + complement : ''} - ${neighborhood}, ${city}/${uf} - CEP ${cep}`;
  const deliverySummary = `Dest: ${custName} | CPF: ${cpfDigits} | Whats: ${waDigits} | End: ${fullAddress}${pet ? ' | Pet: ' + pet : ''}`;

  const mpItems = [];
  let productsTotal = 0;
  for (const p of cart.productsPayload) {
    const spec = PRODUCTS[p.id];
    const discountedUnit = Number((spec.price * (1 - cart.discountRate)).toFixed(2));
    productsTotal += discountedUnit * p.quantity;
    mpItems.push({
      id: p.id,
      title: cart.discountRate > 0 ? `${spec.name} (${cart.discountRate * 100}% OFF)` : spec.name,
      description: deliverySummary.slice(0, 250),
      quantity: p.quantity,
      currency_id: 'BRL',
      unit_price: discountedUnit,
    });
  }

  const shippingCost = Number(Number(quote.price || 0).toFixed(2));
  if (shippingCost > 0) {
    mpItems.push({
      id: `frete-${quote.id}`,
      title: `Frete ${quote.name} (${quote.company}) - CEP ${cep}`,
      description: deliverySummary.slice(0, 250),
      quantity: 1,
      currency_id: 'BRL',
      unit_price: shippingCost,
    });
  }

  const totalAmount = Number((productsTotal + shippingCost).toFixed(2));
  const extRef = `ECO-${waDigits.slice(-9)}-${cep}-${quote.id}`.slice(0, 64);

  const isLocalOrigin = origin.startsWith('http://localhost') || origin.startsWith('http://127.0.0.1');
  const baseUrl = isLocalOrigin ? origin.replace(/\/$/, '') : 'https://ecotenebrios.com.br';
  const mpToken = (env.MP_ACCESS_TOKEN || '').trim();

  if (!mpToken || mpToken === 'COLE_SEU_TOKEN_MP_AQUI') {
    if (String(env.ALLOW_MOCK || '') === 'true') {
      return {
        status: 200,
        data: {
          mock: true,
          preferenceId: 'MOCK-PREF-123',
          totalAmount,
          externalReference: extRef,
          init_point: `${baseUrl}/sucesso/?status=approved&payment_id=TESTE-MP&external_reference=${encodeURIComponent(extRef)}`,
        },
      };
    }
    return { status: 503, data: { error: 'Token do Mercado Pago não configurado.' } };
  }

  const prefPayload = {
    items: mpItems,
    payer: {
      name: nameParts[0],
      surname: nameParts.slice(1).join(' '),
      identification: {
        type: 'CPF',
        number: cpfDigits,
      },
      phone: {
        area_code: waDigits.slice(0, 2),
        number: waDigits.slice(2),
      },
      address: {
        zip_code: cep,
        street_name: street,
        street_number: number,
      },
    },
    back_urls: {
      success: `${baseUrl}/sucesso/`,
      pending: `${baseUrl}/sucesso/`,
      failure: `${baseUrl}/comprar/`,
    },
    statement_descriptor: 'ECOTENEBRIOS',
    external_reference: extRef,
    additional_info: deliverySummary.slice(0, 600),
    metadata: {
      customer_name: custName,
      cpf: cpfDigits,
      whatsapp: waDigits,
      pet,
      cep,
      street,
      number,
      complement,
      neighborhood,
      city,
      uf,
      full_address: fullAddress,
      service_id: String(quote.id),
      items: cart.productsPayload.map((p) => `${p.id}:${p.quantity}`).join(','),
      carrier: quote.company,
      shipping_service: quote.name,
      shipping_days: quote.days,
      shipping_cost: shippingCost,
      service_id: String(quote.id),
      volumes_json: JSON.stringify(quote.volumes || []).slice(0, 500),
      order_id: extRef,
      items_summary: mpItems.map((i) => `${i.quantity}x ${i.title}`).join(' | '),
    },
  };
  const publicApiBase = String(env.PUBLIC_API_BASE || 'https://ecotenebrios-frete.vercel.app').replace(/\/+$/, '');
  prefPayload.notification_url = `${publicApiBase}/api/webhook-mp`;
  if (!isLocalOrigin) {
    prefPayload.auto_return = 'approved';
    prefPayload.notification_url = 'https://ecotenebrios-frete.vercel.app/api/mp-webhook';
  }

  const mpRes = await fetch('https://api.mercadopago.com/checkout/preferences', {
    method: 'POST',
    headers: {
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${mpToken}`,
    },
    body: JSON.stringify(prefPayload),
  });

  const mpData = await mpRes.json().catch(() => ({}));
  if (!mpRes.ok || !mpData.init_point) {
    return {
      status: 502,
      data: { error: 'Erro ao gerar checkout no Mercado Pago.', detail: mpData.message || '' },
    };
  }

  return {
    status: 200,
    data: {
      mock: false,
      preferenceId: mpData.id,
      totalAmount,
      externalReference: extRef,
      init_point: mpData.init_point,
    },
  };
}


// ================= Pós-pagamento: registra o pedido no carrinho do Melhor Envio =================
const meBase = (env) => (String(env.MELHOR_ENVIO_SANDBOX || '').toLowerCase() === 'true' ? 'https://sandbox.melhorenvio.com.br' : 'https://melhorenvio.com.br');
const meHeaders = (env) => ({
  'Accept': 'application/json',
  'Content-Type': 'application/json',
  'Authorization': `Bearer ${(env.MELHOR_ENVIO_TOKEN || '').trim()}`,
  'User-Agent': `Ecotenebrios (${(env.MELHOR_ENVIO_EMAIL || 'raissa_sarles@hotmail.com').trim()})`,
});

export function parseItemsFromMeta(meta) {
  const out = {};
  for (const part of String(meta?.items || '').split(',')) {
    const [id, q] = part.split(':');
    if (PRODUCTS[id] && Number(q) > 0) out[id] = Number(q);
  }
  if (Object.keys(out).length) return out;
  for (const seg of String(meta?.items_summary || '').split('|')) {
    const m = seg.trim().match(/^(\d+)x\s+(.*)$/);
    if (!m) continue;
    const title = m[2].toLowerCase();
    for (const [id, spec] of Object.entries(PRODUCTS)) {
      if (title.startsWith(spec.name.toLowerCase())) out[id] = (out[id] || 0) + Number(m[1]);
    }
  }
  return out;
}

export async function createMelhorEnvioCart(meta, paymentId, env, { dryRun = false } = {}) {
  const headers = meHeaders(env);
  const base = meBase(env);
  const tag = `MP-${paymentId}`;

  const items = parseItemsFromMeta(meta);
  const cart = computeCartSummary(items);
  if (!cart.totalItems) throw new Error('Pedido sem itens reconhecíveis nos metadados.');

  // idempotência: não duplica se o webhook for reenviado
  const cartRes = await fetch(`${base}/api/v2/me/cart`, { headers });
  if (cartRes.ok) {
    const list = (await cartRes.json()).data || [];
    const dup = list.find((it) => JSON.stringify(it.tags || []).includes(tag));
    if (dup) return { id: dup.id, duplicated: true };
  }

  let serviceId = Number(meta.service_id || 0);
  if (!serviceId) {
    const q = await handleQuoteRequest({ cep: meta.cep, items }, env);
    const found = (q.data.quotes || []).find((x) => x.company === meta.carrier && x.name === meta.shipping_service);
    if (!found) throw new Error('Não foi possível identificar o serviço de frete do pedido.');
    serviceId = Number(found.id);
  }

  const meRes = await fetch(`${base}/api/v2/me`, { headers });
  const addrRes = await fetch(`${base}/api/v2/me/addresses`, { headers });
  if (!meRes.ok || !addrRes.ok) throw new Error('Falha ao ler remetente no Melhor Envio.');
  const me = await meRes.json();
  const sender = ((await addrRes.json()).data || [])[0];
  if (!sender) throw new Error('Remetente sem endereço cadastrado no Melhor Envio.');

  const body = {
    service: serviceId,
    from: {
      name: `${me.firstname} ${me.lastname}`.trim(),
      phone: String(me.phone?.phone || '').replace(/\D/g, ''),
      email: me.email || env.MELHOR_ENVIO_EMAIL,
      document: String(me.document || '').replace(/\D/g, ''),
      address: sender.address,
      complement: sender.complement || '',
      number: String(sender.number),
      district: sender.district,
      city: sender.city?.city,
      state_abbr: sender.city?.state?.state_abbr,
      country_id: 'BR',
      postal_code: String(sender.postal_code).replace(/\D/g, ''),
    },
    to: {
      name: String(meta.customer_name || '').trim(),
      phone: String(meta.whatsapp || '').replace(/\D/g, ''),
      email: env.MELHOR_ENVIO_EMAIL || me.email,
      document: String(meta.cpf || '').replace(/\D/g, ''),
      address: meta.street,
      complement: meta.complement || '',
      number: String(meta.number),
      district: meta.neighborhood,
      city: meta.city,
      state_abbr: String(meta.uf || '').toUpperCase(),
      country_id: 'BR',
      postal_code: cleanCep(meta.cep),
    },
    products: cart.productsPayload.map((p) => ({ name: PRODUCTS[p.id].name, quantity: p.quantity, unitary_value: PRODUCTS[p.id].price })),
    volumes: [{
      height: 6 * Math.min(5, Math.ceil(cart.totalItems / 2)),
      width: 11,
      length: 16,
      weight: Number(cart.productsPayload.reduce((s, p) => s + p.weight * p.quantity, 0).toFixed(2)),
    }],
    options: {
      insurance_value: Number(cart.subtotal.toFixed(2)),
      receipt: false,
      own_hand: false,
      reverse: false,
      non_commercial: true,
    },
    tags: [{ tag, url: null }],
  };

  if (dryRun) return { dryRun: true, body };

  const res = await fetch(`${base}/api/v2/me/cart`, { method: 'POST', headers, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Melhor Envio recusou o carrinho: ${JSON.stringify(data).slice(0, 300)}`);
  return { id: data.id, duplicated: false };
}

export async function handleMpWebhook(query, body, env) {
  const type = body?.type || query?.type || query?.topic;
  const paymentId = body?.data?.id || query?.['data.id'] || query?.id;
  if (!paymentId || (type && type !== 'payment')) return { status: 200, data: { ignored: true } };

  const mpToken = (env.MP_ACCESS_TOKEN || '').trim();
  const res = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, { headers: { Authorization: `Bearer ${mpToken}` } });
  if (!res.ok) return { status: 502, data: { error: 'Pagamento não encontrado no Mercado Pago.' } };
  const pay = await res.json();
  if (pay.status !== 'approved' || !String(pay.external_reference || '').startsWith('ECO-')) {
    return { status: 200, data: { ignored: true, status: pay.status } };
  }
  try {
    const out = await createMelhorEnvioCart(pay.metadata || {}, pay.id, env);
    return { status: 200, data: { ok: true, ...out } };
  } catch (e) {
    return { status: 500, data: { error: String(e.message || e) } };
  }
}
