import { handleMpWebhook } from '../frete-core.mjs';

export default async function handler(req, res) {
  if (req.method !== 'POST' && req.method !== 'GET') return res.status(405).json({ error: 'Método não permitido' });
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const result = await handleMpWebhook(req.query || {}, body, process.env);
    return res.status(result.status).json(result.data);
  } catch (e) {
    return res.status(500).json({ error: String(e.message || e) });
  }
}
