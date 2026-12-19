import { corsHeaders, handleQuoteRequest } from './frete-core.mjs';

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const headers = { ...corsHeaders(origin), 'Content-Type': 'application/json; charset=utf-8' };

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers });
    }
    if (request.method !== 'POST') {
      return new Response(JSON.stringify({ error: 'Use POST /' }), { status: 405, headers });
    }

    try {
      const body = await request.json();
      const result = await handleQuoteRequest(body, env);
      return new Response(JSON.stringify(result.data), { status: result.status, headers });
    } catch {
      return new Response(JSON.stringify({ error: 'Requisição inválida.' }), { status: 400, headers });
    }
  },
};
