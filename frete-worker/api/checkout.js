import { corsHeaders, handleCheckoutRequest } from '../frete-core.mjs';

export default async function handler(req, res) {
  const origin = req.headers.origin || '';
  const headers = corsHeaders(origin);
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Use POST /api/checkout' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const result = await handleCheckoutRequest(body, process.env, origin);
    return res.status(result.status).json(result.data);
  } catch {
    return res.status(400).json({ error: 'Requisição inválida.' });
  }
}
