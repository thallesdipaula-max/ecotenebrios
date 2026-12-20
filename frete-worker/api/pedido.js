import { processPayment } from '../pedidos-core.mjs';
import { ALLOWED_ORIGINS } from '../frete-core.mjs';

export const config = { maxDuration: 60 };

function setCors(req, res) {
  const origin = req.headers.origin || '';
  const allow = ALLOWED_ORIGINS.has(origin) ? origin : 'https://ecotenebrios.com.br';
  res.setHeader('Access-Control-Allow-Origin', allow);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Vary', 'Origin');
}

export default async function handler(req, res) {
  setCors(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Use GET ou POST /api/pedido?payment_id=...' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body || '{}'); } catch { body = {}; }
  }
  body = body && typeof body === 'object' ? body : {};

  const query = req.query || {};
  const paymentId = String(query.payment_id || query.paymentId || body.payment_id || body.paymentId || req.url?.match(/[?&]payment_id=([^&]+)/)?.[1] || '');
  if (!paymentId) {
    return res.status(400).json({ error: 'Informe payment_id.' });
  }
  const ref = String(query.ref || query.external_reference || body.ref || body.external_reference || '').trim();
  if (!ref) {
    return res.status(400).json({ error: 'Informe a referência do pedido.' });
  }

  try {
    const result = await processPayment(process.env, paymentId, { expectedRef: ref });
    return res.status(result.status).json(result.data);
  } catch {
    return res.status(500).json({ error: 'Não foi possível consultar o pedido agora. Tente novamente em instantes.' });
  }
}
