// Autenticação e operações da área administrativa (/admin).
import crypto from 'node:crypto';
import { put, get } from '@vercel/blob';
import {
  listOrders,
  getOrderById,
  retryOrderByOrderId,
  syncOrderWithMelhorEnvio,
  syncActiveOrders,
  addOrderNote,
  processPayment,
  saveOrder,
  pushEvent,
} from './pedidos-core.mjs';

const TOKEN_TTL_SECONDS = 8 * 60 * 60;
const IP_WINDOW_MS = 10 * 60 * 1000;
const IP_MAX_ATTEMPTS = 6;
const ACCOUNT_WINDOW_MS = 15 * 60 * 1000;
const ACCOUNT_MAX_FAILURES = 10;
const ACCOUNT_LOCK_MS = 15 * 60 * 1000;
const ACCOUNT_PATH = 'auth/account.json';
const SECURITY_PATH = 'auth/security.json';
const AUDIT_PATH = 'auth/audit.json';
const memory = { account: null, security: null, audit: null };

export const SESSION_COOKIE = 'eco_admin_session';

function hasBlob(env) {
  return Boolean(String(env?.BLOB_READ_WRITE_TOKEN || '').trim());
}

async function readJson(env, path, key) {
  if (!hasBlob(env)) return memory[key];
  try {
    const blob = await get(path, {
      access: 'private',
      useCache: false,
      token: String(env.BLOB_READ_WRITE_TOKEN).trim(),
    });
    if (!blob) return null;
    const text = await new Response(blob.stream).text();
    const data = JSON.parse(text);
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

async function writeJson(env, path, key, data) {
  memory[key] = data;
  if (!hasBlob(env)) return data;
  await put(path, JSON.stringify(data, null, 2), {
    access: 'private',
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: 'application/json',
    token: String(env.BLOB_READ_WRITE_TOKEN).trim(),
  });
  return data;
}

function getAccount(env) {
  return readJson(env, ACCOUNT_PATH, 'account');
}

function saveAccount(env, account) {
  return writeJson(env, ACCOUNT_PATH, 'account', account);
}

function getSecurity(env) {
  return readJson(env, SECURITY_PATH, 'security');
}

function saveSecurity(env, security) {
  return writeJson(env, SECURITY_PATH, 'security', security);
}

export async function appendAudit(env, entry) {
  try {
    const data = (await readJson(env, AUDIT_PATH, 'audit')) || {};
    const events = Array.isArray(data.events) ? data.events : [];
    events.push({ at: new Date().toISOString(), ...entry });
    await writeJson(env, AUDIT_PATH, 'audit', { events: events.slice(-500) });
  } catch {}
}

function bootstrapHash(env) {
  return String(env?.ADMIN_PASSWORD_HASH || '').trim();
}

function mustChangePassword(env, account) {
  if (account) return Boolean(account.mustChangePassword);
  return String(env?.ADMIN_FORCE_PASSWORD_CHANGE ?? '1') !== '0';
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const N = 16384, r = 8, p = 1;
  const hash = crypto.scryptSync(String(password), salt, 64, { N, r, p, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${N}$${r}$${p}$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(password, stored) {
  try {
    const parts = String(stored || '').split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const N = Number(parts[1]), r = Number(parts[2]), p = Number(parts[3]);
    const salt = Buffer.from(parts[4], 'hex');
    const expected = Buffer.from(parts[5], 'hex');
    if (!salt.length || !expected.length) return false;
    const actual = crypto.scryptSync(String(password), salt, expected.length, { N, r, p, maxmem: 64 * 1024 * 1024 });
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function b64url(input) {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function b64urlDecode(str) {
  const pad = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(pad + '='.repeat((4 - pad.length % 4) % 4), 'base64');
}

export function createToken(env, { ttlSeconds = TOKEN_TTL_SECONDS, tv = 0 } = {}) {
  const secret = String(env?.ADMIN_JWT_SECRET || '').trim();
  if (!secret) throw new Error('ADMIN_JWT_SECRET não configurado.');
  const now = Math.floor(Date.now() / 1000);
  const payload = { sub: 'admin', iat: now, exp: now + ttlSeconds, tv: Number(tv) || 0 };
  const body = b64url(JSON.stringify(payload));
  const sig = b64url(crypto.createHmac('sha256', secret).update(body).digest());
  return { token: `${body}.${sig}`, payload };
}

export function verifyToken(env, token) {
  const secret = String(env?.ADMIN_JWT_SECRET || '').trim();
  if (!secret || !token) return null;
  try {
    const [body, sig] = String(token).split('.');
    if (!body || !sig) return null;
    const expected = b64url(crypto.createHmac('sha256', secret).update(body).digest());
    const a = Buffer.from(expected);
    const b = Buffer.from(sig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const payload = JSON.parse(b64urlDecode(body).toString('utf8'));
    const now = Math.floor(Date.now() / 1000);
    if (!payload || payload.sub !== 'admin' || !payload.exp || payload.exp <= now) return null;
    return { payload, expiresAt: new Date(payload.exp * 1000).toISOString() };
  } catch {
    return null;
  }
}

export async function verifySession(env, token) {
  const session = verifyToken(env, token);
  if (!session) return null;
  const account = await getAccount(env);
  const currentTv = Number(account?.tokenVersion || 0);
  const tokenTv = Number(session.payload.tv || 0);
  if (tokenTv !== currentTv) return null;
  return { ...session, mustChangePassword: mustChangePassword(env, account) };
}

function hostOnly(host) {
  return String(host || '').split(':')[0].toLowerCase();
}

export function isEcoHost(host) {
  const h = hostOnly(host);
  return h === 'ecotenebrios.com.br' || h.endsWith('.ecotenebrios.com.br');
}

function cookieAttrs(host) {
  const h = hostOnly(host);
  const secure = h === 'localhost' || h === '127.0.0.1' ? '' : '; Secure';
  const domain = isEcoHost(h) ? '; Domain=.ecotenebrios.com.br' : '';
  return `${secure}${domain}`;
}

export function buildSessionCookie(host, token, maxAgeSeconds) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}${cookieAttrs(host)}`;
}

export function clearSessionCookie(host) {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${cookieAttrs(host)}`;
}

function emptySecurity() {
  return { ips: {}, account: { failures: [], lockedUntil: null } };
}

function pruneSecurity(sec, now) {
  sec.ips = sec.ips && typeof sec.ips === 'object' ? sec.ips : {};
  for (const [ip, entry] of Object.entries(sec.ips)) {
    if (!entry || Number(entry.resetAt) <= now) delete sec.ips[ip];
  }
  const keys = Object.keys(sec.ips);
  if (keys.length > 150) {
    keys.sort((a, b) => Number(sec.ips[a].resetAt) - Number(sec.ips[b].resetAt));
    for (const k of keys.slice(0, keys.length - 150)) delete sec.ips[k];
  }
  if (!sec.account || typeof sec.account !== 'object') sec.account = { failures: [], lockedUntil: null };
  const failures = Array.isArray(sec.account.failures) ? sec.account.failures : [];
  sec.account.failures = failures.filter((t) => now - Number(t) < ACCOUNT_WINDOW_MS);
  if (sec.account.lockedUntil && Date.parse(sec.account.lockedUntil) <= now) sec.account.lockedUntil = null;
  return sec;
}

async function loginGuard(env, ip) {
  const now = Date.now();
  const sec = pruneSecurity((await getSecurity(env)) || emptySecurity(), now);
  if (sec.account.lockedUntil && Date.parse(sec.account.lockedUntil) > now) {
    return { allowed: false, sec };
  }
  let entry = sec.ips[ip];
  if (!entry || Number(entry.resetAt) <= now) {
    entry = { count: 0, resetAt: now + IP_WINDOW_MS };
    sec.ips[ip] = entry;
  }
  if (entry.count >= IP_MAX_ATTEMPTS) return { allowed: false, sec };
  return { allowed: true, sec, entry };
}

async function recordLoginFailure(env, ip, guard) {
  const now = Date.now();
  const sec = guard.sec;
  const entry = guard.entry || { count: 0, resetAt: now + IP_WINDOW_MS };
  entry.count += 1;
  sec.ips[ip] = entry;
  sec.account.failures.push(now);
  if (sec.account.failures.length >= ACCOUNT_MAX_FAILURES) {
    sec.account.lockedUntil = new Date(now + ACCOUNT_LOCK_MS).toISOString();
  }
  await saveSecurity(env, sec);
}

async function clearLoginFailures(env, ip, guard) {
  const sec = guard.sec;
  delete sec.ips[ip];
  sec.account.failures = [];
  sec.account.lockedUntil = null;
  await saveSecurity(env, sec);
}

export async function adminLogin(env, password, ip = 'unknown') {
  const account = await getAccount(env);
  const stored = account?.passwordHash || bootstrapHash(env);
  const secret = String(env?.ADMIN_JWT_SECRET || '').trim();
  if (!stored || !secret) {
    return { status: 503, data: { error: 'Área administrativa não configurada.' } };
  }
  if (!password) return { status: 400, data: { error: 'Informe a senha.' } };

  const guard = await loginGuard(env, ip);
  if (!guard.allowed) {
    await appendAudit(env, { type: 'login_blocked', ip });
    return { status: 429, data: { error: 'Muitas tentativas de login. Aguarde alguns minutos.' } };
  }
  if (!verifyPassword(password, stored)) {
    await recordLoginFailure(env, ip, guard);
    await appendAudit(env, { type: 'login_failed', ip });
    return { status: 401, data: { error: 'Senha incorreta.' } };
  }
  await clearLoginFailures(env, ip, guard);
  await appendAudit(env, { type: 'login_success', ip });
  const { token, payload } = createToken(env, { tv: Number(account?.tokenVersion || 0) });
  return {
    status: 200,
    data: {
      token,
      expiresAt: new Date(payload.exp * 1000).toISOString(),
      mustChangePassword: mustChangePassword(env, account),
    },
  };
}

export async function adminLogout(env, ip = 'unknown') {
  const account = await getAccount(env);
  if (account) {
    account.tokenVersion = Number(account.tokenVersion || 0) + 1;
    account.updatedAt = new Date().toISOString();
    await saveAccount(env, account);
  }
  await appendAudit(env, { type: 'logout', ip });
  return { status: 200, data: { ok: true } };
}

export async function changeAdminPassword(env, currentPassword, newPassword, ip = 'unknown') {
  const account = await getAccount(env);
  const stored = account?.passwordHash || bootstrapHash(env);
  if (!stored) return { status: 503, data: { error: 'Área administrativa não configurada.' } };
  if (!verifyPassword(currentPassword, stored)) {
    await appendAudit(env, { type: 'password_change_failed', ip });
    return { status: 400, data: { error: 'Senha atual incorreta.' } };
  }
  const next = String(newPassword || '');
  if (next.length < 12) return { status: 400, data: { error: 'A nova senha precisa ter pelo menos 12 caracteres.' } };
  if (next.length > 128) return { status: 400, data: { error: 'A nova senha é muito longa.' } };
  if (verifyPassword(next, stored)) return { status: 400, data: { error: 'A nova senha precisa ser diferente da atual.' } };

  const tokenVersion = Number(account?.tokenVersion || 0) + 1;
  const now = new Date().toISOString();
  const updated = {
    version: 1,
    passwordHash: hashPassword(next),
    mustChangePassword: false,
    tokenVersion,
    createdAt: account?.createdAt || now,
    updatedAt: now,
  };
  await saveAccount(env, updated);
  await saveSecurity(env, emptySecurity());
  await appendAudit(env, { type: 'password_changed', ip });
  const { token, payload } = createToken(env, { tv: tokenVersion });
  return {
    status: 200,
    data: {
      ok: true,
      token,
      expiresAt: new Date(payload.exp * 1000).toISOString(),
      mustChangePassword: false,
    },
  };
}

const STATUS_LABELS = {
  pending_payment: 'Aguardando pagamento',
  paid: 'Pago',
  label_processing: 'Emitindo etiqueta',
  label_issued: 'Etiqueta emitida',
  awaiting_balance: 'Aguardando saldo ME',
  label_error: 'Erro na etiqueta',
  manual_review: 'Revisão manual',
  posted: 'Postado',
  delivered: 'Entregue',
  canceled: 'Cancelado',
};

function digits(v) {
  return String(v || '').replace(/\D/g, '');
}

function matchesQuery(order, q) {
  if (!q) return true;
  const needle = String(q).trim().toLowerCase();
  if (!needle) return true;
  const hay = [
    order.id,
    order.customer?.name,
    order.customer?.cpf,
    digits(order.customer?.cpf),
    order.customer?.whatsapp,
    digits(order.customer?.whatsapp),
    order.shipping?.city,
    order.shipping?.uf,
    order.shipping?.cep,
    order.fulfillment?.tracking,
    order.payment?.id,
    order.shipping?.carrier,
    order.shipping?.serviceName,
    ...(order.items || []).map((i) => i.name),
    ...(order.events || []).map((e) => e.message),
  ]
    .filter(Boolean)
    .map((v) => String(v).toLowerCase());
  return hay.some((v) => v.includes(needle));
}

function matchesStatus(order, status) {
  if (!status || status === 'todos') return true;
  const st = String(status).toLowerCase();
  if (st === 'pendentes' || st === 'alertas') {
    return ['awaiting_balance', 'label_error', 'manual_review', 'label_processing', 'creating_cart', 'paying_label', 'generating_label', 'processing', 'paid'].includes(order.fulfillment?.status)
      || ['paid', 'label_processing', 'awaiting_balance', 'label_error', 'manual_review', 'pending_payment'].includes(order.status);
  }
  if (st === 'enviados' || st === 'em_transito') {
    const me = String(order.fulfillment?.meStatus || '').toLowerCase();
    return ['posted', 'in_transit', 'out_for_delivery', 'delivered'].includes(me);
  }
  return order.status === status
    || order.fulfillment?.status === status
    || String(order.fulfillment?.meStatus || '').toLowerCase() === st;
}

function inPeriod(order, from, to) {
  const ts = Date.parse(order.payment?.paidAt || order.createdAt || order.updatedAt || '');
  if (!Number.isFinite(ts)) return true;
  if (from) {
    const start = Date.parse(`${from}T00:00:00`);
    if (Number.isFinite(start) && ts < start) return false;
  }
  if (to) {
    const end = Date.parse(`${to}T23:59:59.999`);
    if (Number.isFinite(end) && ts > end) return false;
  }
  return true;
}

export function adminListOrders(orders, filters = {}) {
  const { q = '', status = 'todos', from = '', to = '', limit = '200' } = filters;
  const filtered = orders.filter((o) => inPeriod(o, from, to) && matchesStatus(o, status) && matchesQuery(o, q));
  const lim = Math.min(Math.max(Number(limit) || 200, 1), 500);
  return {
    total: filtered.length,
    orders: filtered.slice(0, lim).map(toListItem),
  };
}

function toListItem(order) {
  const f = order.fulfillment || {};
  return {
    id: order.id,
    status: order.status,
    statusLabel: STATUS_LABELS[order.status] || order.status,
    createdAt: order.createdAt,
    paidAt: order.payment?.paidAt || null,
    customer: {
      name: order.customer?.name || '',
      whatsapp: order.customer?.whatsapp || '',
      city: order.shipping?.city || '',
      uf: order.shipping?.uf || '',
    },
    items: (order.items || []).map((i) => ({ name: i.name, quantity: i.quantity, unitPrice: i.unitPrice })),
    totals: order.totals || {},
    payment: {
      id: order.payment?.id || '',
      status: order.payment?.status || '',
      method: order.payment?.method || '',
      amount: order.payment?.amount || 0,
    },
    shipping: {
      carrier: order.shipping?.carrier || '',
      service: order.shipping?.serviceName || '',
      tracking: f.tracking || '',
    },
    fulfillment: {
      status: f.status || 'not_started',
      meStatus: f.meStatus || '',
      error: f.error || '',
      tracking: f.tracking || '',
      labelUrl: f.labelUrl || '',
    },
    lastSyncAt: order.lastSyncAt || null,
  };
}

export function adminDetail(order) {
  const f = order.fulfillment || {};
  const wa = digits(order.customer?.whatsapp);
  return {
    ...order,
    statusLabel: STATUS_LABELS[order.status] || order.status,
    labels: {
      status: STATUS_LABELS[order.status] || order.status,
      fulfillment: STATUS_LABELS[f.status] || f.status || '',
      meStatus: STATUS_LABELS[String(f.meStatus || '').toLowerCase()] || f.meStatus || '',
    },
    links: {
      label: f.labelUrl || '',
      whatsapp: wa ? `https://wa.me/${wa.length <= 11 ? '55' + wa : wa}` : '',
      mercadopago: 'https://www.mercadopago.com.br/activities',
      melhorenvio: 'https://melhorenvio.com.br/painel/envios',
      sucesso: `https://ecotenebrios.com.br/sucesso/?external_reference=${encodeURIComponent(order.id)}`,
    },
  };
}

export function adminSummary(orders) {
  const now = new Date();
  const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  let revenueTotal = 0, revenueMonth = 0, labelCost = 0;
  const byStatus = {};
  for (const o of orders) {
    const amount = Number(o.payment?.amount || 0);
    revenueTotal += amount;
    const paidAt = o.payment?.paidAt || o.createdAt || '';
    if (String(paidAt).slice(0, 7) === monthKey) revenueMonth += amount;
    labelCost += Number(o.fulfillment?.shippingPaid || 0);
    const key = o.fulfillment?.status || 'not_started';
    byStatus[key] = (byStatus[key] || 0) + 1;
  }
  const count = (keys) => keys.reduce((s, k) => s + (byStatus[k] || 0), 0);
  return {
    totalOrders: orders.length,
    revenueTotal: Number(revenueTotal.toFixed(2)),
    revenueMonth: Number(revenueMonth.toFixed(2)),
    labelCostTotal: Number(labelCost.toFixed(2)),
    labelIssued: byStatus.label_issued || 0,
    awaitingBalance: byStatus.awaiting_balance || 0,
    errors: (byStatus.label_error || 0) + (byStatus.manual_review || 0),
    processing: count(['processing', 'creating_cart', 'paying_label', 'generating_label', 'not_started']),
    postedOrDelivered: orders.filter((o) => ['posted', 'delivered'].includes(o.status) || ['posted', 'delivered'].includes(String(o.fulfillment?.meStatus || '').toLowerCase())).length,
    byStatus,
  };
}

function csvEscape(value) {
  const s = String(value ?? '').replace(/\r?\n/g, ' ').trim();
  return /[",;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function ordersToCsv(orders) {
  const headers = [
    'pedido', 'data_pagamento', 'status_pedido', 'status_etiqueta', 'cliente', 'cpf', 'whatsapp', 'pet',
    'cep', 'endereco', 'numero', 'complemento', 'bairro', 'cidade', 'uf',
    'itens', 'valor_produtos', 'frete_cobrado', 'total_pago', 'custo_etiqueta',
    'transportadora', 'servico', 'rastreio', 'pagamento_id', 'metodo_pagamento', 'etiqueta_url', 'erro',
  ];
  const lines = [headers.join(';')];
  for (const o of orders) {
    const c = o.customer || {};
    const s = o.shipping || {};
    const f = o.fulfillment || {};
    const t = o.totals || {};
    const p = o.payment || {};
    lines.push([
      o.id,
      p.paidAt || '',
      STATUS_LABELS[o.status] || o.status || '',
      STATUS_LABELS[f.status] || f.status || '',
      c.name || '',
      c.cpf || '',
      c.whatsapp || '',
      c.pet || '',
      s.cep || '',
      s.street || '',
      s.number || '',
      s.complement || '',
      s.neighborhood || '',
      s.city || '',
      s.uf || '',
      (o.items || []).map((i) => `${i.quantity}x ${i.name}`).join(' | '),
      Number(t.products || 0).toFixed(2),
      Number(t.shippingCharged || 0).toFixed(2),
      Number(p.amount || 0).toFixed(2),
      f.shippingPaid != null ? Number(f.shippingPaid).toFixed(2) : '',
      s.carrier || '',
      s.serviceName || '',
      f.tracking || '',
      p.id || '',
      p.method || '',
      f.labelUrl || '',
      f.error || '',
    ].map(csvEscape).join(';'));
  }
  return '\uFEFF' + lines.join('\r\n');
}

// Despacha as ações protegidas da área admin (requer token válido).
export async function handleAdminAction(env, action, method, params = {}, body = {}, meta = {}) {
  const get = (k) => params[k] ?? body[k];
  const ip = meta.ip || 'unknown';

  if (action === 'session') {
    const account = await getAccount(env);
    return { status: 200, data: { authenticated: true, mustChangePassword: mustChangePassword(env, account), expiresAt: meta.expiresAt || null } };
  }

  if (action === 'change-password') {
    if (method !== 'POST') return { status: 405, data: { error: 'Use POST.' } };
    const result = await changeAdminPassword(env, get('currentPassword'), get('newPassword'), ip);
    return { status: result.status, data: result.data };
  }

  if (action === 'logout') {
    if (method !== 'POST') return { status: 405, data: { error: 'Use POST.' } };
    const result = await adminLogout(env, ip);
    return { status: result.status, data: result.data };
  }

  if (action === 'summary') {
    const orders = await listOrders(env, { limit: 500 });
    return { status: 200, data: { summary: adminSummary(orders), generatedAt: new Date().toISOString() } };
  }

  if (action === 'orders') {
    const orders = await listOrders(env, { limit: 500 });
    return { status: 200, data: adminListOrders(orders, params) };
  }

  if (action === 'order') {
    const id = String(get('id') || '');
    const order = await getOrderById(env, id);
    if (!order) return { status: 404, data: { error: 'Pedido não encontrado.' } };
    return { status: 200, data: { order: adminDetail(order) } };
  }

  if (action === 'emitir') {
    if (method !== 'POST') return { status: 405, data: { error: 'Use POST.' } };
    const id = String(get('id') || '');
    const result = await retryOrderByOrderId(env, id);
    const updated = await getOrderById(env, id);
    return {
      status: result.status === 404 ? 404 : 200,
      data: { result: result.data, order: updated ? adminDetail(updated) : null },
    };
  }

  if (action === 'sync') {
    if (method !== 'POST') return { status: 405, data: { error: 'Use POST.' } };
    const id = String(get('id') || '');
    if (id) {
      const order = await getOrderById(env, id);
      if (!order) return { status: 404, data: { error: 'Pedido não encontrado.' } };
      const r = await syncOrderWithMelhorEnvio(env, order);
      const updated = await getOrderById(env, id);
      return { status: 200, data: { result: { updated: !!r.updated, error: r.error || null }, order: updated ? adminDetail(updated) : null } };
    }
    const results = await syncActiveOrders(env);
    return { status: 200, data: { results } };
  }

  if (action === 'note') {
    if (method !== 'POST') return { status: 405, data: { error: 'Use POST.' } };
    const id = String(get('id') || '');
    const result = await addOrderNote(env, id, get('note'));
    const updated = result.status === 200 ? result.data.order : await getOrderById(env, id);
    return {
      status: result.status,
      data: { ok: result.status === 200, error: result.data?.error, order: updated ? adminDetail(updated) : null },
    };
  }

  if (action === 'export') {
    const orders = await listOrders(env, { limit: 500 });
    const { orders: list } = adminListOrders(orders, { ...params, limit: '500' });
    const full = [];
    for (const item of list) {
      const o = orders.find((x) => x.id === item.id);
      if (o) full.push(o);
    }
    const csv = ordersToCsv(full);
    return {
      status: 200,
      csv,
      filename: `pedidos-ecotenebrios-${new Date().toISOString().slice(0, 10)}.csv`,
    };
  }

  if (action === 'reprocess') {
    if (method !== 'POST') return { status: 405, data: { error: 'Use POST.' } };
    const paymentId = String(get('payment_id') || '');
    const result = await processPayment(env, paymentId, { force: true });
    return { status: result.status, data: result.data };
  }

  return { status: 404, data: { error: 'Ação desconhecida.' } };
}

export { saveOrder, pushEvent };
