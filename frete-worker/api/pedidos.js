import { listOrders, processPayment, retryOrderByOrderId } from '../pedidos-core.mjs';

export const config = { maxDuration: 60 };

function getToken(req, query) {
  const header = req.headers['x-admin-token'];
  if (typeof header === 'string' && header.trim()) return header.trim();
  return String(query.token || '').trim();
}

function safeOrder(order) {
  return {
    id: order.id,
    status: order.status,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    payment: {
      id: order.payment?.id,
      status: order.payment?.status,
      method: order.payment?.method,
      amount: order.payment?.amount,
      paidAt: order.payment?.paidAt,
    },
    customer: {
      name: order.customer?.name,
      whatsapp: order.customer?.whatsapp,
      city: order.shipping?.city,
      uf: order.shipping?.uf,
    },
    items: (order.items || []).map((i) => ({ name: i.name, quantity: i.quantity, unitPrice: i.unitPrice })),
    shipping: {
      carrier: order.shipping?.carrier,
      service: order.shipping?.serviceName,
      serviceId: order.shipping?.serviceId,
      charged: order.shipping?.charged,
      cep: order.shipping?.cep,
    },
    fulfillment: order.fulfillment || null,
  };
}

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Use GET /api/pedidos?token=...' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body || '{}'); } catch { body = {}; }
  }
  body = body && typeof body === 'object' ? body : {};
  const query = { ...(req.query || {}), ...Object.fromEntries(new URLSearchParams((req.url || '').split('?')[1] || '')) };

  const expected = String(process.env.PEDIDOS_ADMIN_TOKEN || '').trim();
  const provided = getToken(req, query);
  if (!expected) return res.status(503).json({ error: 'PEDIDOS_ADMIN_TOKEN não configurado.' });
  if (provided !== expected) return res.status(401).json({ error: 'Token inválido.' });

  try {
    const action = String(query.action || body.action || '').toLowerCase();
    if (action === 'retry' || action === 'emitir') {
      const orderId = String(query.order_id || body.order_id || '').trim();
      const paymentId = String(query.payment_id || body.payment_id || '').trim();
      const result = orderId
        ? await retryOrderByOrderId(process.env, orderId)
        : paymentId
          ? await processPayment(process.env, paymentId, { force: true })
          : { status: 400, data: { error: 'Informe order_id ou payment_id.' } };
      return res.status(result.status).json(result.data);
    }

    const limit = Math.min(Math.max(Number(query.limit) || 100, 1), 500);
    const orders = await listOrders(process.env, { limit });
    return res.status(200).json({ count: orders.length, orders: orders.map(safeOrder) });
  } catch (e) {
    return res.status(500).json({ error: 'Erro ao consultar pedidos.', detail: String(e?.message || e) });
  }
}
