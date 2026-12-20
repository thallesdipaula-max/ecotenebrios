import { corsHeaders, ALLOWED_ORIGINS } from '../frete-core.mjs';
import {
  adminLogin,
  loginWithTotp,
  verifySession,
  handleAdminAction,
  appendAudit,
  buildSessionCookie,
  clearSessionCookie,
  isEcoHost,
  SESSION_COOKIE,
} from '../admin-core.mjs';

export const config = { maxDuration: 60 };

function parseQuery(url) {
  const qs = String(url || '').split('?')[1] || '';
  return Object.fromEntries(new URLSearchParams(qs));
}

function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  const raw = Array.isArray(xff) ? xff[0] : xff;
  return String(raw || req.headers['x-real-ip'] || '').split(',')[0].trim() || 'unknown';
}

function requestHost(req) {
  const h = req.headers['x-forwarded-host'] || req.headers.host || '';
  const raw = Array.isArray(h) ? h[0] : h;
  return String(raw || '').split(',')[0].trim();
}

function parseCookies(req) {
  const raw = req.headers.cookie;
  const header = Array.isArray(raw) ? raw.join('; ') : String(raw || '');
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}

function readBearer(req) {
  const h = req.headers.authorization || req.headers.Authorization;
  const raw = Array.isArray(h) ? h[0] : h;
  const m = /^Bearer\s+(.+)$/i.exec(String(raw || '').trim());
  return m ? m[1].trim() : '';
}

function readToken(req) {
  const cookieToken = parseCookies(req)[SESSION_COOKIE];
  if (cookieToken) return cookieToken;
  return readBearer(req);
}

function maxAgeFrom(expiresAt) {
  const exp = Date.parse(expiresAt || '');
  if (!Number.isFinite(exp)) return 8 * 60 * 60;
  return Math.max(0, Math.floor((exp - Date.now()) / 1000));
}

function sendAuthResult(res, host, ecoHost, result) {
  if (result.status === 200 && result.data?.token) {
    res.setHeader('Set-Cookie', buildSessionCookie(host, result.data.token, maxAgeFrom(result.data.expiresAt)));
    const data = { ...result.data };
    if (ecoHost) delete data.token;
    return res.status(200).json(data);
  }
  return res.status(result.status).json(result.data);
}

export default async function handler(req, res) {
  const origin = req.headers.origin || '';
  const headers = corsHeaders(origin);
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') return res.status(204).end();

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body || '{}'); } catch { body = {}; }
  }
  body = body && typeof body === 'object' ? body : {};
  const query = { ...(req.query || {}), ...parseQuery(req.url) };
  const action = String(query.action || body.action || '').toLowerCase();
  const host = requestHost(req);
  const ip = clientIp(req);
  const ecoHost = isEcoHost(host);

  try {
    if (action === 'ping') return res.status(200).json({ ok: true });

    if (!action) return res.status(400).json({ error: 'Informe action.' });

    if (req.method !== 'GET' && origin && !ALLOWED_ORIGINS.has(origin)) {
      return res.status(403).json({ error: 'Origem não permitida.' });
    }

    if (action === 'login' || action === 'login-totp') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST.' });
      const userAgent = String(req.headers['user-agent'] || '');
      const result = action === 'login'
        ? await adminLogin(process.env, body.password ?? query.password, ip, userAgent)
        : await loginWithTotp(process.env, body.challengeToken ?? query.challengeToken, body.code ?? query.code, ip, userAgent);
      return sendAuthResult(res, host, ecoHost, result);
    }

    const token = readToken(req);
    const session = await verifySession(process.env, token);
    if (!session) return res.status(401).json({ error: 'Sessão inválida ou expirada. Faça login novamente.' });

    const result = await handleAdminAction(process.env, action, req.method, query, body, {
      ip,
      expiresAt: session.expiresAt,
      sid: session.payload.sid || '',
    });

    if (action === 'change-password') {
      return sendAuthResult(res, host, ecoHost, result);
    }

    if (action === 'logout') {
      res.setHeader('Set-Cookie', clearSessionCookie(host));
    }

    if (['emitir', 'note', 'export', 'sync', 'reprocess'].includes(action)) {
      appendAudit(process.env, {
        type: `admin_${action}`,
        ip,
        ok: result.status < 400,
        id: query.id || null,
      }).catch(() => {});
    }

    if (result.csv != null) {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${result.filename || 'pedidos.csv'}"`);
      return res.status(200).send(result.csv);
    }
    return res.status(result.status).json(result.data);
  } catch (e) {
    return res.status(500).json({ error: 'Erro na área administrativa.', detail: String(e?.message || e) });
  }
}
