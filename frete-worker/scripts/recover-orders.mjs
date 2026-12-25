// Recupera vendas aprovadas que ainda não viraram etiqueta no carrinho do Melhor Envio.
// Uso: node scripts/recover-orders.mjs [--dry]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMelhorEnvioCart } from '../frete-core.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));
const env = {};
for (const line of fs.readFileSync(path.join(dir, '..', '.dev.vars'), 'utf8').split(/\r?\n/)) {
  const i = line.indexOf('=');
  if (i > 0 && !line.trim().startsWith('#')) env[line.slice(0, i).trim()] = line.slice(i + 1).trim();
}
const dry = process.argv.includes('--dry');

const res = await fetch('https://api.mercadopago.com/v1/payments/search?sort=date_created&criteria=desc&status=approved&limit=30', {
  headers: { Authorization: `Bearer ${env.MP_ACCESS_TOKEN}` },
});
const data = await res.json();
const orders = (data.results || []).filter((p) => String(p.external_reference || '').startsWith('ECO-'));
console.log(`Vendas aprovadas do site: ${orders.length}`);
for (const p of orders) {
  const m = p.metadata || {};
  console.log(`\n#${p.id} | ${p.date_approved} | R$ ${p.transaction_amount} | ${m.customer_name} | ${m.city}/${m.uf} | ${m.carrier} ${m.shipping_service}`);
  try {
    const out = await createMelhorEnvioCart(m, p.id, env, { dryRun: dry });
    console.log('  ->', dry ? 'DRY-RUN ok (payload montado)' : (out.duplicated ? `já estava no carrinho (id ${out.id})` : `adicionado ao carrinho (id ${out.id})`));
  } catch (e) {
    console.log('  -> ERRO:', e.message);
  }
}
