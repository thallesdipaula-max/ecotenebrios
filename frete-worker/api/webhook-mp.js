import crypto from 'node:crypto';
import { processPayment, processMerchantOrder } from '../pedidos-core.mjs';

export const config = { maxDuration: 60 };

function verifySignature(req, paymentId, secret) {
  const signature = req.headers['x-signature'];
  const requestId = req.headers['x-request-id'];
  if (!signature || typeof signature !== 'string') return false;
  const parts = {};
  for (const chunk of signature.split(',')) {
    const [k, v] = chunk.split('=').map((s) => s && s.trim());
    if (k && v) parts[k] = v;
  }
  if (!parts.ts || !parts.v1) return false;
  const manifest = `${String(paymentId || '').toLowerCase()};request-id:${requestId || ''};ts:${parts.ts};`;
  const expected = crypto.createHmac('sha256', secret).update(manifest).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1));
  } catch {
    return false;
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST' && req.method !== 'GET') {
    return res.status(405).json({ error: 'Método não permitido.' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body || '{}'); } catch { body = {}; }
  }
  body = body && typeof body === 'object' ? body : {};

  const query = req.query || {};
  const type = String(body.type || body.topic || query.type || query.topic || '').toLowerCase();
  const dataId = body.data?.id || query['data.id'] || query.id || '';
  const resource = String(body.resource || query.resource || '');

  let paymentId = '';
  if (type === 'payment') {
    paymentId = String(dataId || resource.split('/').pop() || '');
  } else if (type === 'merchant_order') {
    paymentId = String(dataId || resource.split('/').pop() || '');
  } else {
    return res.status(200).json({ ok: true, ignored: type || 'sem-tipo' });
  }

  const secret = String(process.env.MP_WEBHOOK_SECRET || '').trim();
  if (secret && !verifySignature(req, dataId, secret)) {
    return res.status(401).json({ error: 'Assinatura inválida.' });
  }

  try {
    const result = type === 'merchant_order'
      ? await processMerchantOrder(process.env, paymentId)
      : await processPayment(process.env, paymentId);
    if (result.status >= 500) {
      return res.status(500).json({ ok: false, retry: true });
    }
    return res.status(200).json({ ok: true, status: result.data?.status || null, paymentStatus: result.data?.paymentStatus || null });
  } catch {
    return res.status(500).json({ ok: false, retry: true });
  }
}
