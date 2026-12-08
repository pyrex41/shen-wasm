/**
 * Optional Capped Free-Tier Superoptimizer Proxy (Cloudflare Worker)
 *
 * Only active when GEMINI_API_KEY is configured via `wrangler secret put GEMINI_API_KEY`.
 * If unset, gracefully returns hasGeminiKey: false on /api/health and 503 on /api/superopt/propose
 * so the frontend falls back to BYOK or Manual Wasm mode.
 */

export interface Env {
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  ALLOWED_ORIGIN?: string;
  DAILY_IP_CAP?: string;
  DAILY_GLOBAL_CAP?: string;
  RATE_LIMIT_KV?: {
    get(key: string): Promise<string | null>;
    put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
  };
}

const SYSTEM_INSTRUCTION = `You are a formal-methods WebAssembly superoptimizer targeting pyrex41/shen-wasm.
Return ONLY a valid JSON object with fields: strategy, explanation, extraLocals ([{name, type}]), instructions (string[]), and proofObligations ({domain, invariant, overflowPreservation, steps}).
Preserve exact 31-bit signed integer overflow ($i31_overflow) and negative-input semantics.`;

function corsHeaders(env: Env, origin: string | null): Record<string, string> {
  const allowed = env.ALLOWED_ORIGIN?.trim() || '*';
  const acao = allowed === '*' ? '*' : origin === allowed ? origin : allowed;
  return {
    'Access-Control-Allow-Origin': acao,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

function json(data: unknown, status: number, headers: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

async function checkAndIncrementCap(env: Env, ip: string): Promise<{ allowed: boolean; reason?: string }> {
  if (!env.RATE_LIMIT_KV) return { allowed: true };
  const day = new Date().toISOString().slice(0, 10);
  const ipCap = Math.max(1, Number(env.DAILY_IP_CAP || 10));
  const globalCap = Math.max(1, Number(env.DAILY_GLOBAL_CAP || 200));

  const globalKey = `cap:global:${day}`;
  const ipKey = `cap:ip:${day}:${ip}`;
  const [gRaw, ipRaw] = await Promise.all([env.RATE_LIMIT_KV.get(globalKey), env.RATE_LIMIT_KV.get(ipKey)]);
  const gCount = Number(gRaw || 0);
  const ipCount = Number(ipRaw || 0);

  if (gCount >= globalCap) {
    return {
      allowed: false,
      reason: `Free-tier daily global quota (${globalCap}) reached. Use AI Compute (BYOK) with your own API key.`,
    };
  }
  if (ipCount >= ipCap) {
    return {
      allowed: false,
      reason: `Free-tier daily per-IP quota (${ipCap}) reached. Use AI Compute (BYOK) with your own API key.`,
    };
  }

  await Promise.all([
    env.RATE_LIMIT_KV.put(globalKey, String(gCount + 1), { expirationTtl: 90_000 }),
    env.RATE_LIMIT_KV.put(ipKey, String(ipCount + 1), { expirationTtl: 90_000 }),
  ]);
  return { allowed: true };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const headers = corsHeaders(env, request.headers.get('Origin'));

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers });
    }

    const apiKey = env.GEMINI_API_KEY?.trim();
    const defaultModel = env.GEMINI_MODEL?.trim() || 'gemini-3.5-flash-lite';

    if (url.pathname === '/api/health' && request.method === 'GET') {
      return json({ ok: true, model: defaultModel, hasGeminiKey: Boolean(apiKey), hasRosette: false, cappedFreeTier: true }, 200, headers);
    }

    if (url.pathname === '/api/superopt/propose' && request.method === 'POST') {
      if (!apiKey) {
        return json(
          { ok: false, error: 'Free-tier proxy is not enabled. Use AI Compute (BYOK) or Skip AI (Manual Wasm).' },
          503,
          headers
        );
      }

      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      const cap = await checkAndIncrementCap(env, ip);
      if (!cap.allowed) {
        return json({ ok: false, error: cap.reason }, 429, headers);
      }

      const body = (await request.json().catch(() => null)) as {
        programName?: string;
        klambdaSource?: string;
        model?: string;
        targetFn?: { name: string; watName: string; originalWat: string };
      } | null;
      if (!body?.targetFn?.originalWat) {
        return json({ ok: false, error: 'Invalid propose payload.' }, 400, headers);
      }

      const requestedModel =
        typeof body.model === 'string' && /^[a-zA-Z0-9._-]{1,80}$/.test(body.model.trim())
          ? body.model.trim()
          : defaultModel;

      const prompt = `Program: ${body.programName ?? 'unnamed'}\nOriginal KLambda:\n${body.klambdaSource ?? ''}\n\nTarget WAT (${body.targetFn.watName}):\n${body.targetFn.originalWat}`;
      const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(requestedModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const upstream = await fetch(geminiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: 'application/json' },
        }),
      });

      const data = (await upstream.json().catch(() => null)) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        error?: { message?: string };
      } | null;
      if (!upstream.ok) {
        return json({ ok: false, error: data?.error?.message || `Gemini returned HTTP ${upstream.status}` }, upstream.status, headers);
      }
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
      try {
        const proposal = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, ''));
        return json({ ok: true, model: requestedModel, proposal }, 200, headers);
      } catch {
        return json({ ok: false, error: 'Model returned invalid JSON.' }, 502, headers);
      }
    }

    return json({ ok: false, error: 'Not found' }, 404, headers);
  },
};
