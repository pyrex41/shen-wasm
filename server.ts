import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';
const SUPEROPT_MODEL = process.env.GEMINI_MODEL?.trim() || 'gemini-4-hydrogen';
const RACKET_BIN = process.env.RACKET_BIN?.trim() || 'racket';
const ROSETTE_CLI_PATH = path.resolve(__dirname, 'tools', 'rosette-superopt', 'cli.rkt');
const ROSETTE_TIMEOUT_MS = 15_000;
const ROSETTE_MAX_OUTPUT_BYTES = 256 * 1024;
const ALLOWED_SKETCHES = new Set(['auto', 'parity', 'closed-form', 'peephole', 'fib-loop']);
const DEPRECATED_MODELS = new Set([
  'gemini-1.5-flash',
  'gemini-1.5-pro',
  'gemini-pro',
  'gemini-2.0-flash',
  'gemini-2.0-pro',
  'gemini-2.0-flash-thinking',
]);

function supportsMediumThinking(model: string): boolean {
  return (
    model === 'gemini-4-hydrogen' ||
    model === 'gemini-4-neon' ||
    model === 'gemini-4-argon' ||
    model === 'gemini-4-carbon'
  );
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error(
      'GEMINI_API_KEY is not configured on the server. Add it in Settings > Secrets, or switch Model to "Skip AI (Manual Wasm)" to verify rewrites locally.'
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

// The reverse proxy intercepts 403 -> forbidden.html and 502/503/504 -> warmup.html (rewriting status to 200).
// Map those upstream codes to proxy-safe HTTP statuses while preserving the original code in JSON.
function safeApiErrorStatus(upstreamStatus: number): number {
  if (upstreamStatus === 403) return 401;
  if (upstreamStatus === 502 || upstreamStatus === 503 || upstreamStatus === 504) return 500;
  return upstreamStatus >= 400 && upstreamStatus < 600 ? upstreamStatus : 500;
}

interface PreviousAttempt {
  attempt: number;
  strategy: string;
  instructions: string[];
  failureStage: string;
  failureDetail: string;
}

interface ProposeRequestBody {
  programName: string;
  klambdaSource: string;
  model?: string;
  targetFn: {
    name: string;
    watName: string;
    kind: string;
    params: Array<{ name: string; type: 'i32' | 'eqref' }>;
    resultType: 'i32' | 'eqref';
    originalWat: string;
    availableGlobals: string[];
    availableFunctions: Array<{ name: string; params: string[]; result: string }>;
  };
  previousAttempts?: PreviousAttempt[];
}

const SUPEROPT_SYSTEM_INSTRUCTION = `You are a formal-methods WebAssembly superoptimizer.
Your goal is to optimize a SINGLE compiled WebAssembly function beyond what a general-purpose O2 compiler can do, while guaranteeing 100% bit-for-bit behavioral equivalence with the original function on ALL valid inputs (including negative integers, zero, and 31-bit signed integer overflow boundaries [-1073741824, 1073741823]).

CRITICAL SEMANTIC RULES FOR SHEN WASMGC i32 WORKERS:
1. Input parameters of type i32 are guaranteed to be in the 31-bit signed integer range [-1073741824, 1073741823] (i31ref range).
2. If the original function throws \`throw $i31_overflow\` when an intermediate or final result leaves [-1073741824, 1073741823], your rewritten Wasm MUST ALSO execute \`throw $i31_overflow\` on the exact same inputs! That lets the caller wrapper bail out safely to IEEE 754 float ($Float).
   - How to check 31-bit signed overflow on an i32 value in local $tmp:
     \`local.get $tmp\`, \`i32.const 1\`, \`i32.shl\`, \`i32.const 1\`, \`i32.shr_s\`, \`local.get $tmp\`, \`i32.ne\`, \`if\`, \`throw $i31_overflow\`, \`end\`
   - Or check 64-bit arithmetic in i64 (\`i64.extend_i32_s\`, compute in i64, check \`< -1073741824 || > 1073741823\`, throw \`$i31_overflow\`, else \`i32.wrap_i64\`) — which is often faster and cleaner!
3. If the original function diverges (loops forever, e.g. \`even?(-1)\` or \`trap-loop(-1, 0)\`) OR overflows on negative inputs:
   - Check carefully! For example, in \`even?(N)\` where \`N < 0\`, \`(- N 1)\` counts DOWN toward \`-1073741824\` and throws \`$i31_overflow\` (which bails out to float recursion or stops). If you use a fast O(1) parity formula for \`N >= 0\`, guard it with \`N >= 0\`: for \`N < 0\`, explicitly \`throw $i31_overflow\` OR execute the original loop/recursion so negative inputs match the original behavior! Wait: if the original function on \`N = -1\` throws \`$i31_overflow\` (after counting down to \`-1073741825\`), throwing \`$i31_overflow\` immediately for \`N < 0\` produces the EXACT SAME bailout to the generic \`eqref\` path, EXCEPT if the original returns immediately for \`N < 2\` (like \`fib(N)\`: for \`N < 2\`, \`fib(N) = N\`, so \`fib(-5) = -5\`!). Always read the original WAT carefully!
4. NEVER introduce undefined behavior (no division by zero, no unguarded negative shifts).

ALLOWED FLAT WASM INSTRUCTION SET (one instruction per array item in \`instructions\`):
- Constants: \`i32.const <int>\`, \`i64.const <int>\`
- Locals (reference parameters by their exact name or index, and declare any new locals in \`extraLocals\`):
  \`local.get <name>\`, \`local.set <name>\`, \`local.tee <name>\`
- Globals (only those listed in \`availableGlobals\`):
  \`global.get $g_true\`, \`global.get $g_false\`, \`global.get $g_nil\`
- i32 ops: \`i32.add\`, \`i32.sub\`, \`i32.mul\`, \`i32.div_s\`, \`i32.div_u\`, \`i32.rem_s\`, \`i32.rem_u\`, \`i32.and\`, \`i32.or\`, \`i32.xor\`, \`i32.shl\`, \`i32.shr_s\`, \`i32.shr_u\`, \`i32.eqz\`, \`i32.eq\`, \`i32.ne\`, \`i32.lt_s\`, \`i32.lt_u\`, \`i32.gt_s\`, \`i32.gt_u\`, \`i32.le_s\`, \`i32.le_u\`, \`i32.ge_s\`, \`i32.ge_u\`, \`i32.clz\`, \`i32.ctz\`, \`i32.popcnt\`
- i64 ops (great for exact overflow-safe closed forms and intermediate math!):
  \`i64.extend_i32_s\`, \`i64.extend_i32_u\`, \`i32.wrap_i64\`,
  \`i64.add\`, \`i64.sub\`, \`i64.mul\`, \`i64.div_s\`, \`i64.rem_s\`, \`i64.and\`, \`i64.or\`, \`i64.xor\`, \`i64.shl\`, \`i64.shr_s\`, \`i64.shr_u\`, \`i64.eqz\`, \`i64.eq\`, \`i64.ne\`, \`i64.lt_s\`, \`i64.gt_s\`, \`i64.le_s\`, \`i64.ge_s\`
- Control flow:
  \`block\`, \`block (result i32)\`, \`block (result eqref)\`,
  \`loop\`, \`loop (result i32)\`, \`loop (result eqref)\`,
  \`if\`, \`if (result i32)\`, \`if (result eqref)\`, \`else\`, \`end\`,
  \`br <depth>\`, \`br_if <depth>\`, \`return\`, \`drop\`, \`select\`, \`nop\`, \`unreachable\`
- Calls & Exceptions:
  \`call <fnName>\`, \`return_call <fnName>\` (only functions in \`availableFunctions\`),
  \`throw $i31_overflow\`
- Stack discipline: The final stack at function end MUST have exactly one value matching \`resultType\` (\`i32\` or \`eqref\`). Do NOT include the function's final closing \`end\` — the assembler appends it automatically. Every \`block\`, \`loop\`, and \`if\` you open MUST be closed with a matching \`end\`.

Provide a genuine, aggressive, idiosyncratic Wasm optimization (e.g., recursive-to-iterative register loop, O(1) closed-form recurrence with i64 overflow check, bitvector parity reduction, dead try_table elimination, loop unrolling, or overflow-check hoisting) along with structured formal proof obligations and a clean Lean 4 equivalence theorem.`;

const RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    strategy: {
      type: Type.STRING,
      description: 'Short title (4-8 words) of the idiosyncratic Wasm optimization applied.',
    },
    explanation: {
      type: Type.STRING,
      description: 'Concise technical explanation of why this rewrite is faster than O2 and preserves exact semantics including overflow/edge cases.',
    },
    extraLocals: {
      type: Type.ARRAY,
      description: 'Additional typed local variables needed beyond function parameters.',
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING, description: 'Local name starting with $, e.g. $a, $b, $i, $acc64' },
          type: { type: Type.STRING, description: 'Must be "i32" or "i64"' },
        },
        required: ['name', 'type'],
      },
    },
    instructions: {
      type: Type.ARRAY,
      description: 'Flat sequence of valid Wasm instructions forming the rewritten function body (without the implicit function-closing end).',
      items: { type: Type.STRING },
    },
    proofObligations: {
      type: Type.OBJECT,
      properties: {
        domain: { type: Type.STRING, description: 'Input domain over which equivalence holds, e.g. "∀ N ∈ [-2^30, 2^30 - 1]"' },
        invariant: { type: Type.STRING, description: 'Loop or relational invariant connecting original and rewritten Wasm states.' },
        overflowPreservation: { type: Type.STRING, description: 'Argument proving identical $i31_overflow behavior on all boundary inputs.' },
        steps: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '3 to 5 concise equational/inductive proof steps.',
        },
      },
      required: ['domain', 'invariant', 'overflowPreservation', 'steps'],
    },
    lean4Theorem: {
      type: Type.STRING,
      description: 'Clean Lean 4 formalization modeling the Wasm small-step semantics equivalence theorem between origFn and optFn.',
    },
  },
  required: ['strategy', 'explanation', 'extraLocals', 'instructions', 'proofObligations', 'lean4Theorem'],
};

function validateProposeBody(body: unknown): { ok: true; data: ProposeRequestBody } | { ok: false; error: string } {
  if (!body || typeof body !== 'object') {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }
  const b = body as Record<string, unknown>;
  if (typeof b.programName !== 'string' || b.programName.length > 200) {
    return { ok: false, error: 'Invalid programName.' };
  }
  if (typeof b.klambdaSource !== 'string' || b.klambdaSource.length > 40_000) {
    return { ok: false, error: 'Invalid or oversized klambdaSource.' };
  }
  if (!b.targetFn || typeof b.targetFn !== 'object') {
    return { ok: false, error: 'Missing targetFn descriptor.' };
  }
  const tf = b.targetFn as Record<string, unknown>;
  if (
    typeof tf.name !== 'string' ||
    typeof tf.watName !== 'string' ||
    typeof tf.originalWat !== 'string' ||
    tf.originalWat.length > 40_000 ||
    !Array.isArray(tf.params) ||
    (tf.resultType !== 'i32' && tf.resultType !== 'eqref')
  ) {
    return { ok: false, error: 'Invalid targetFn specification.' };
  }
  if (b.model !== undefined && b.model !== '') {
    if (typeof b.model !== 'string' || !/^[a-zA-Z0-9._-]{1,80}$/.test(b.model.trim())) {
      return { ok: false, error: 'Invalid model identifier.' };
    }
    if (DEPRECATED_MODELS.has(b.model.trim())) {
      return { ok: false, error: `Model "${b.model.trim()}" is deprecated and unsupported.` };
    }
  }
  if (b.previousAttempts !== undefined) {
    if (!Array.isArray(b.previousAttempts) || b.previousAttempts.length > 6) {
      return { ok: false, error: 'Invalid previousAttempts array.' };
    }
  }
  return { ok: true, data: body as ProposeRequestBody };
}

interface RosetteExecResult {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: string;
  timedOut?: boolean;
}

function runRosetteCli(subcommand: 'verify' | 'synthesize', payload: Record<string, unknown>): Promise<RosetteExecResult> {
  return new Promise((resolve) => {
    if (!fs.existsSync(ROSETTE_CLI_PATH)) {
      resolve({ ok: false, error: 'Rosette superoptimizer CLI is missing on server.' });
      return;
    }

    const child = spawn(RACKET_BIN, [ROSETTE_CLI_PATH, subcommand, '--stdin', '--json'], {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: __dirname,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const finish = (res: RosetteExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
        setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, 500);
      } catch {
        // ignore
      }
      finish({ ok: false, timedOut: true, error: `Rosette + Z3 ${subcommand} timed out after ${ROSETTE_TIMEOUT_MS / 1000}s.` });
    }, ROSETTE_TIMEOUT_MS);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length + chunk.length <= ROSETTE_MAX_OUTPUT_BYTES) stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length + chunk.length <= ROSETTE_MAX_OUTPUT_BYTES) stderr += chunk;
    });
    child.on('error', (err: Error) => {
      finish({ ok: false, error: `Failed to launch Racket (${RACKET_BIN}): ${err.message}` });
    });
    child.on('close', (code) => {
      if (timedOut) return;
      const trimmed = stdout.trim();
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (code === 0 && parsed.ok !== false) {
          finish({ ok: true, data: parsed });
        } else {
          finish({
            ok: false,
            error: typeof parsed.error === 'string' ? parsed.error : stderr.trim() || `Rosette exited with code ${code}`,
          });
        }
      } catch {
        finish({
          ok: false,
          error: stderr.trim() || trimmed.slice(0, 240) || `Rosette exited with code ${code}`,
        });
      }
    });

    try {
      child.stdin.write(JSON.stringify(payload));
      child.stdin.end();
    } catch (e) {
      finish({ ok: false, error: e instanceof Error ? e.message : 'Failed writing stdin to Rosette CLI.' });
    }
  });
}

function probeRosetteAvailability(): Promise<boolean> {
  return new Promise((resolve) => {
    if (!fs.existsSync(ROSETTE_CLI_PATH)) {
      resolve(false);
      return;
    }
    const child = spawn(RACKET_BIN, ['-e', '(require rosette) (displayln "ROSETTE_READY")'], {
      shell: false,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve(false);
    }, 8_000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c: string) => {
      if (out.length < 1024) out += c;
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 && out.includes('ROSETTE_READY'));
    });
  });
}

function validateSmtFuncSpec(spec: unknown): boolean {
  if (typeof spec === 'string') {
    return spec.length > 0 && spec.length <= 40_000;
  }
  if (!spec || typeof spec !== 'object') return false;
  const s = spec as Record<string, unknown>;
  if (typeof s.wat === 'string' && s.wat.length > 0 && s.wat.length <= 40_000) return true;
  if (typeof s.originalWat === 'string' && !Array.isArray(s.instructions)) {
    return s.originalWat.length > 0 && s.originalWat.length <= 40_000;
  }
  return (
    Array.isArray(s.params) &&
    s.params.length <= 16 &&
    Array.isArray(s.instructions) &&
    s.instructions.length <= 512 &&
    (s.resultType === 'i32' || s.resultType === 'i64' || s.resultType === 'eqref')
  );
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '256kb' }));

  let hasRosette = false;
  probeRosetteAvailability()
    .then((available) => {
      hasRosette = available;
      console.log(`Rosette + Z3 SMT backend: ${available ? 'available' : 'unavailable'}`);
    })
    .catch(() => {
      hasRosette = false;
    });

  app.get('/api/health', (_req: Request, res: Response) => {
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    res.json({
      ok: true,
      model: SUPEROPT_MODEL,
      hasGeminiKey: Boolean(apiKey && apiKey !== 'MY_GEMINI_API_KEY'),
      hasRosette,
    });
  });

  app.post('/api/superopt/verify-smt', async (req: Request, res: Response) => {
    if (!hasRosette) {
      res.status(safeApiErrorStatus(503)).json({
        ok: false,
        upstreamStatus: 503,
        error: 'Racket + Rosette (Z3 SMT) backend is not available on this server.',
      });
      return;
    }
    const body = req.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || !validateSmtFuncSpec(body.orig) || !validateSmtFuncSpec(body.opt)) {
      res.status(400).json({ ok: false, error: 'Invalid verify-smt payload: orig and opt Wasm function specs are required.' });
      return;
    }
    const helperFunctions = Array.isArray(body.helperFunctions)
      ? body.helperFunctions.filter((h) => validateSmtFuncSpec(h)).slice(0, 16)
      : [];
    const payload: Record<string, unknown> = {
      orig: body.orig,
      opt: body.opt,
      helperFunctions,
    };
    if (typeof body.boundLo === 'number' && Number.isInteger(body.boundLo)) payload.boundLo = body.boundLo;
    if (typeof body.boundHi === 'number' && Number.isInteger(body.boundHi)) payload.boundHi = body.boundHi;

    const out = await runRosetteCli('verify', payload);
    if (!out.ok || !out.data) {
      res.status(safeApiErrorStatus(out.timedOut ? 504 : 500)).json({
        ok: false,
        upstreamStatus: out.timedOut ? 504 : 500,
        error: out.error ?? 'Z3 SMT verification failed.',
      });
      return;
    }
    res.json(out.data);
  });

  app.post('/api/superopt/synthesize-smt', async (req: Request, res: Response) => {
    if (!hasRosette) {
      res.status(safeApiErrorStatus(503)).json({
        ok: false,
        upstreamStatus: 503,
        error: 'Racket + Rosette (Z3 SMT) backend is not available on this server.',
      });
      return;
    }
    const body = req.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || !validateSmtFuncSpec(body.orig)) {
      res.status(400).json({ ok: false, error: 'Invalid synthesize-smt payload: orig Wasm function spec is required.' });
      return;
    }
    const sketch = typeof body.sketch === 'string' && ALLOWED_SKETCHES.has(body.sketch) ? body.sketch : 'auto';
    const helperFunctions = Array.isArray(body.helperFunctions)
      ? body.helperFunctions.filter((h) => validateSmtFuncSpec(h)).slice(0, 16)
      : [];
    const out = await runRosetteCli('synthesize', {
      orig: body.orig,
      helperFunctions,
      sketch,
    });
    if (!out.ok || !out.data) {
      res.status(safeApiErrorStatus(out.timedOut ? 504 : 500)).json({
        ok: false,
        upstreamStatus: out.timedOut ? 504 : 500,
        error: out.error ?? 'Rosette + Z3 SMT synthesis failed.',
      });
      return;
    }
    res.json(out.data);
  });

  app.post('/api/superopt/propose', async (req: Request, res: Response) => {
    const parsed = validateProposeBody(req.body);
    if (!parsed.ok) {
      res.status(400).json({ ok: false, error: parsed.error });
      return;
    }

    const { programName, klambdaSource, targetFn, previousAttempts = [], model } = parsed.data;
    const requestedModel = model?.trim() || SUPEROPT_MODEL;

    let ai: GoogleGenAI;
    try {
      ai = getGeminiClient();
    } catch (e) {
      res.status(safeApiErrorStatus(503)).json({
        ok: false,
        upstreamStatus: 503,
        error: e instanceof Error ? e.message : 'Gemini API key unavailable.',
      });
      return;
    }

    const feedbackBlock =
      previousAttempts.length > 0
        ? `\n\nPREVIOUS REJECTED ATTEMPTS (CEGIS COUNTEREXAMPLE FEEDBACK — YOU MUST FIX EVERY ISSUE BELOW):\n${previousAttempts
            .map(
              (a) =>
                `Attempt #${a.attempt} (${a.strategy}):\n  Failed at: ${a.failureStage}\n  Exact verifier counterexample / error: ${a.failureDetail}\n  Rejected Wasm:\n    ${a.instructions.slice(0, 60).join('\n    ')}`
            )
            .join('\n\n')}`
        : '';

    const userPrompt = [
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
      `Propose a faster, provably equivalent Wasm instruction body for ${targetFn.watName}. Double-check stack heights, block/if/loop matching \`end\`s, and exact behavior on negative inputs, 0, 1, and 31-bit signed overflow boundaries [-1073741824, 1073741823].`,
    ].join('\n');

    try {
      const requestConfig = {
        model: requestedModel,
        contents: userPrompt,
        config: {
          systemInstruction: SUPEROPT_SYSTEM_INSTRUCTION,
          responseMimeType: 'application/json',
          responseSchema: RESPONSE_SCHEMA,
          ...(supportsMediumThinking(requestedModel)
            ? { thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM } }
            : {}),
        },
      };

      let response;
      const backoffsMs = [1000, 2000];
      for (let attempt = 0; ; attempt++) {
        try {
          response = await ai.models.generateContent(requestConfig);
          break;
        } catch (err: unknown) {
          const errMsg = err instanceof Error ? err.message : String(err);
          if (attempt < backoffsMs.length && /\b503\b|UNAVAILABLE/i.test(errMsg)) {
            await new Promise((r) => setTimeout(r, backoffsMs[attempt]));
            continue;
          }
          throw err;
        }
      }

      const rawText = (response.text ?? '').trim();
      if (!rawText) {
        res.status(safeApiErrorStatus(502)).json({
          ok: false,
          upstreamStatus: 502,
          error: 'Model returned an empty response.',
        });
        return;
      }

      const cleanedJson = rawText
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();

      let proposal: unknown;
      try {
        proposal = JSON.parse(cleanedJson);
      } catch {
        res.status(safeApiErrorStatus(502)).json({
          ok: false,
          upstreamStatus: 502,
          error: `Model returned invalid JSON: ${cleanedJson.slice(0, 180)}`,
        });
        return;
      }
      res.json({ ok: true, model: requestedModel, proposal });
    } catch (e: unknown) {
      let msg = e instanceof Error ? e.message : String(e);
      let upstreamStatus = 502;
      try {
        const parsedErr = JSON.parse(msg) as { error?: { message?: string; code?: number; status?: string } };
        if (parsedErr?.error?.message) {
          if (typeof parsedErr.error.code === 'number') upstreamStatus = parsedErr.error.code;
          msg = `${parsedErr.error.code ?? ''} ${parsedErr.error.status ?? ''}: ${parsedErr.error.message}`.trim();
        }
      } catch {
        const statusMatch = msg.match(/\b(400|401|403|404|429|500|502|503|504)\b/);
        if (statusMatch) upstreamStatus = Number(statusMatch[1]);
      }
      res.status(safeApiErrorStatus(upstreamStatus)).json({
        ok: false,
        upstreamStatus,
        error: msg,
      });
    }
  });

  // Never let unmatched /api/* routes fall through to SPA HTML (which causes confusing HTTP 200 non-JSON errors)
  app.all('/api/*', (req: Request, res: Response) => {
    res.status(404).json({ ok: false, error: `Unknown API route: ${req.method} ${req.path}` });
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      const indexPath = path.join(distDir, 'index.html');
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(404).send('Build output not found. Run npm run build.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Shen WasmGC server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
