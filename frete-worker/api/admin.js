import { corsHeaders } from '../frete-core.mjs';
import { adminLogin, verifySession, handleAdminAction } from '../admin-core.mjs';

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

function readBearer(req) {
  const h = req.headers.authorization || req.headers.Authorization;
  const raw = Array.isArray(h) ? h[0] : h;
  const m = /^Bearer\s+(.+)$/i.exec(String(raw || '').trim());
  return m ? m[1].trim() : '';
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

  try {
    if (action === 'login') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST.' });
      const result = await adminLogin(process.env, body.password ?? query.password, clientIp(req));
      return res.status(result.status).json(result.data);
    }

    if (!action) return res.status(400).json({ error: 'Informe action.' });

    const token = readBearer(req);
    const session = await verifySession(process.env, token);
    if (!session) return res.status(401).json({ error: 'Sessão inválida ou expirada. Faça login novamente.' });

    const result = await handleAdminAction(process.env, action, req.method, query, body);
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
