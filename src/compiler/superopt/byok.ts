import type { SuperoptProposal } from './cegis';
import type { TargetFuncDescriptor } from './wasmAsm';

export type ByokProvider = 'none' | 'gemini' | 'openai-compat';

export interface ByokConfig {
  provider: ByokProvider;
  apiKey: string;
  baseUrl?: string;
  model?: string;
}

const STORAGE_KEY = 'shen_wasm_byok_config_v1';

export function loadByokConfig(): ByokConfig {
  if (typeof window === 'undefined') {
    return { provider: 'none', apiKey: '' };
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { provider: 'none', apiKey: '' };
    const parsed = JSON.parse(raw) as Partial<ByokConfig>;
    const provider: ByokProvider =
      parsed.provider === 'gemini' || parsed.provider === 'openai-compat' ? parsed.provider : 'none';
    return {
      provider,
      apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey : '',
      baseUrl: typeof parsed.baseUrl === 'string' ? parsed.baseUrl : '',
      model: typeof parsed.model === 'string' ? parsed.model : '',
    };
  } catch {
    return { provider: 'none', apiKey: '' };
  }
}

export function saveByokConfig(cfg: ByokConfig): void {
  if (typeof window === 'undefined') return;
  try {
    if (cfg.provider === 'none') {
      window.localStorage.removeItem(STORAGE_KEY);
    } else {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
    }
  } catch {
    // ignore storage quota / privacy mode errors
  }
}

export function isByokActive(cfg: ByokConfig | undefined): boolean {
  if (!cfg || cfg.provider === 'none') return false;
  if (cfg.provider === 'gemini') return cfg.apiKey.trim().length > 0;
  if (cfg.provider === 'openai-compat') return (cfg.baseUrl?.trim().length ?? 0) > 0;
  return false;
}

export interface ByokPreviousAttempt {
  attempt: number;
  strategy: string;
  instructions: string[];
  failureStage: string;
  failureDetail: string;
}

export interface ByokProposeParams {
  config: ByokConfig;
  programName: string;
  klambdaSource: string;
  targetFn: TargetFuncDescriptor;
  previousAttempts: ByokPreviousAttempt[];
  modelOverride?: string;
}

const SYSTEM_INSTRUCTION = `You are a formal-methods WebAssembly superoptimizer targeting pyrex41/shen-wasm.
Your goal is to optimize a SINGLE compiled WebAssembly function beyond what a general-purpose O2 compiler can do, while guaranteeing 100% bit-for-bit behavioral equivalence with the original function on ALL valid inputs (including negative integers, zero, and 31-bit signed integer overflow boundaries [-1073741824, 1073741823]).

CRITICAL SEMANTIC RULES FOR SHEN WASMGC i32 WORKERS:
1. Input parameters of type i32 are in the 31-bit signed integer range [-1073741824, 1073741823] (i31ref range).
2. If the original function throws \`throw $i31_overflow\` when an intermediate or final result leaves [-1073741824, 1073741823], your rewritten Wasm MUST ALSO execute \`throw $i31_overflow\` on the exact same inputs.
3. Preserve exact negative-input divergence or overflow bailout behavior.
4. NEVER introduce undefined behavior (no division by zero, no unguarded INT32_MIN / -1).

ALLOWED FLAT WASM INSTRUCTION SET (one instruction per array item in \`instructions\`):
- Constants: \`i32.const <int>\`, \`i64.const <int>\`
- Locals: \`local.get <name>\`, \`local.set <name>\`, \`local.tee <name>\`
- Globals (only those listed in availableGlobals): \`global.get $g_true\`, \`global.get $g_false\`, \`global.get $g_nil\`
- i32/i64 arithmetic, bitwise, comparison, conversion ops
- Control flow: \`block\`, \`loop\`, \`if\`, \`else\`, \`end\`, \`br\`, \`br_if\`, \`return\`, \`drop\`, \`select\`, \`nop\`, \`unreachable\`
- Calls & Exceptions: \`call <fnName>\`, \`return_call <fnName>\`, \`throw $i31_overflow\`
- Do NOT include the function's final closing \`end\`.

Return ONLY a valid JSON object with fields: strategy (string), explanation (string), extraLocals (array of {name, type: "i32"|"i64"}), instructions (string[]), and proofObligations ({domain, invariant, overflowPreservation, steps: string[]}).`;

const GEMINI_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    strategy: { type: 'STRING' },
    explanation: { type: 'STRING' },
    extraLocals: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING' },
          type: { type: 'STRING' },
        },
        required: ['name', 'type'],
      },
    },
    instructions: {
      type: 'ARRAY',
      items: { type: 'STRING' },
    },
    proofObligations: {
      type: 'OBJECT',
      properties: {
        domain: { type: 'STRING' },
        invariant: { type: 'STRING' },
        overflowPreservation: { type: 'STRING' },
        steps: { type: 'ARRAY', items: { type: 'STRING' } },
      },
      required: ['domain', 'invariant', 'overflowPreservation', 'steps'],
    },
  },
  required: ['strategy', 'explanation', 'extraLocals', 'instructions', 'proofObligations'],
};

function buildUserPrompt(params: ByokProposeParams): string {
  const { programName, klambdaSource, targetFn, previousAttempts } = params;
  const feedbackBlock =
    previousAttempts.length > 0
      ? `\n\nPREVIOUS REJECTED ATTEMPTS (CEGIS COUNTEREXAMPLE FEEDBACK — FIX EVERY ISSUE):\n${previousAttempts
          .map(
            (a) =>
              `Attempt #${a.attempt} (${a.strategy}):\n  Failed at: ${a.failureStage}\n  Counterexample / error: ${a.failureDetail}\n  Rejected Wasm:\n    ${a.instructions.slice(0, 60).join('\n    ')}`
          )
          .join('\n\n')}`
      : '';

  return [
    `Program: ${programName}`,
    `Original KLambda Source:\n${klambdaSource}`,
    ``,
    `Target Wasm Function to Superoptimize Directly:`,
    `- Name: ${targetFn.name} (${targetFn.watName})`,
    `- Kind: ${targetFn.kind}`,
    `- Parameters: ${targetFn.params.map((p) => `${p.name}: ${p.type}`).join(', ')}`,
    `- Return Type: ${targetFn.resultType}`,
    `- Available Globals: ${targetFn.availableGlobals.join(', ')}`,
    `- Available Callable Functions: ${targetFn.availableFunctions.map((f) => `${f.name}(${f.params.join(', ')}) -> ${f.result}`).join(', ')}`,
    ``,
    `Current O2-Compiled Wasm Body:`,
    targetFn.originalWat,
    feedbackBlock,
    ``,
    `Propose a faster, provably equivalent Wasm instruction body for ${targetFn.watName}.`,
  ].join('\n');
}

function parseProposalJson(rawText: string): SuperoptProposal {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const parsed = JSON.parse(cleaned) as SuperoptProposal;
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.instructions)) {
    throw new Error('Provider returned JSON missing the required "instructions" array.');
  }
  return parsed;
}

export async function proposeViaByok(
  params: ByokProposeParams
): Promise<{ ok: true; model: string; proposal: SuperoptProposal } | { ok: false; error: string }> {
  const { config, modelOverride } = params;
  const userPrompt = buildUserPrompt(params);

  if (config.provider === 'gemini') {
    const apiKey = config.apiKey.trim();
    if (!apiKey) return { ok: false, error: 'Gemini BYOK API key is empty.' };
    const model = config.model?.trim() || modelOverride?.trim() || 'gemini-3.5-flash-lite';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          generationConfig: {
            responseMimeType: 'application/json',
            responseSchema: GEMINI_RESPONSE_SCHEMA,
          },
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        error?: { message?: string; code?: number };
      } | null;

      if (!res.ok) {
        return {
          ok: false,
          error: data?.error?.message || `Gemini API returned HTTP ${res.status}`,
        };
      }
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
      if (!text) return { ok: false, error: 'Gemini API returned an empty response.' };
      return { ok: true, model: `byok:${model}`, proposal: parseProposalJson(text) };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  if (config.provider === 'openai-compat') {
    const baseUrl = (config.baseUrl?.trim() || '').replace(/\/+$/, '');
    if (!baseUrl) return { ok: false, error: 'OpenAI-compatible Base URL is required.' };
    const model = config.model?.trim() || modelOverride?.trim() || 'gpt-4o-mini';
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (config.apiKey.trim()) {
      headers.Authorization = `Bearer ${config.apiKey.trim()}`;
    }

    try {
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: SYSTEM_INSTRUCTION },
            { role: 'user', content: userPrompt },
          ],
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        choices?: Array<{ message?: { content?: string } }>;
        error?: { message?: string };
      } | null;

      if (!res.ok) {
        return {
          ok: false,
          error: data?.error?.message || `OpenAI-compatible endpoint returned HTTP ${res.status}`,
        };
      }
      const text = data?.choices?.[0]?.message?.content ?? '';
      if (!text) return { ok: false, error: 'Provider returned an empty response.' };
      return { ok: true, model: `byok:${model}`, proposal: parseProposalJson(text) };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  return { ok: false, error: 'BYOK provider is not configured.' };
}
