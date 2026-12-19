import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { corsHeaders, handleQuoteRequest, handleCheckoutRequest } from './frete-core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const devVarsPath = path.join(__dirname, '.dev.vars');

function loadEnv() {
  const env = { ALLOW_MOCK: 'true', MELHOR_ENVIO_EMAIL: 'raissa_sarles@hotmail.com', MELHOR_ENVIO_SANDBOX: 'false' };
  if (fs.existsSync(devVarsPath)) {
    for (const line of fs.readFileSync(devVarsPath, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq > 0) {
        const k = trimmed.slice(0, eq).trim();
        const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
        env[k] = v;
      }
    }
  }
  return env;
}

const PORT = 8787;
http.createServer(async (req, res) => {
  const origin = req.headers.origin || 'http://localhost:8080';
  const headers = { ...corsHeaders(origin), 'Content-Type': 'application/json; charset=utf-8' };

  if (req.method === 'OPTIONS') {
    res.writeHead(204, headers);
    return res.end();
  }
  if (req.method !== 'POST') {
    res.writeHead(405, headers);
    return res.end(JSON.stringify({ error: 'Use POST' }));
  }

  let raw = '';
  for await (const chunk of req) raw += chunk;
  try {
    const body = JSON.parse(raw || '{}');
    const urlPath = (req.url || '/').split('?')[0];
    const env = loadEnv();
    const result = (urlPath === '/checkout' || urlPath === '/api/checkout')
      ? await handleCheckoutRequest(body, env, origin)
      : await handleQuoteRequest(body, env);
    res.writeHead(result.status, headers);
    res.end(JSON.stringify(result.data));
  } catch (e) {
    res.writeHead(400, headers);
    res.end(JSON.stringify({ error: 'JSON inválido', detail: String(e) }));
  }
}).listen(PORT, '127.0.0.1', () => {
  console.log(`Proxy local (Frete + Checkout MP) ouvindo em http://127.0.0.1:${PORT}`);
});
