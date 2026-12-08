import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';
const SUPEROPT_MODEL = process.env.GEMINI_MODEL?.trim() || 'gemini-4-hydrogen';
const RACKET_BIN = process.env.RACKET_BIN?.trim() || 'racket';
const ROSETTE_CLI_PATH =
  process.env.WASM_SUPEROPT_ROSETTE_CLI ||
  path.resolve(__dirname, '..', 'wasm-superopt', 'rosette', 'shen-wasm', 'cli.rkt');
const LLM_CLI_PATH =
  process.env.WASM_SUPEROPT_LLM_CLI ||
  path.resolve(__dirname, '..', 'wasm-superopt', 'llm', 'src', 'cli.ts');
const ROSETTE_TIMEOUT_MS = 15_000;
const LLM_TIMEOUT_MS = 90_000;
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

function runLlmSuperoptCli(
  subcommand: 'propose' | 'cegis',
  payload: Record<string, unknown>
): Promise<RosetteExecResult> {
  return new Promise((resolve) => {
    if (!fs.existsSync(LLM_CLI_PATH)) {
      resolve({ ok: false, error: `wasm-superopt LLM CLI is missing at ${LLM_CLI_PATH}.` });
      return;
    }

    const localTsx = path.resolve(__dirname, 'node_modules', '.bin', 'tsx');
    const cmd = fs.existsSync(localTsx) ? localTsx : 'npx';
    const args = fs.existsSync(localTsx)
      ? [LLM_CLI_PATH, subcommand, '--profile', 'shen-wasm', '--stdin']
      : ['tsx', LLM_CLI_PATH, subcommand, '--profile', 'shen-wasm', '--stdin'];

    const child = spawn(cmd, args, {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: __dirname,
      env: {
        ...process.env,
        WASM_SUPEROPT_ROSETTE_CLI: ROSETTE_CLI_PATH,
      },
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
      finish({ ok: false, timedOut: true, error: `wasm-superopt LLM ${subcommand} timed out after ${LLM_TIMEOUT_MS / 1000}s.` });
    }, LLM_TIMEOUT_MS);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length + chunk.length <= ROSETTE_MAX_OUTPUT_BYTES) stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length + chunk.length <= ROSETTE_MAX_OUTPUT_BYTES) stderr += chunk;
    });
    child.on('error', (err: Error) => {
      finish({ ok: false, error: `Failed to launch wasm-superopt LLM CLI: ${err.message}` });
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
            error: typeof parsed.error === 'string' ? parsed.error : stderr.trim() || `wasm-superopt LLM exited with code ${code}`,
          });
        }
      } catch {
        let errText = stderr.trim() || trimmed.slice(0, 240) || `wasm-superopt LLM exited with code ${code}`;
        try {
          const parsedErr = JSON.parse(stderr.trim()) as { error?: string };
          if (typeof parsedErr.error === 'string') errText = parsedErr.error;
        } catch {
          // keep raw stderr
        }
        finish({ ok: false, error: errText });
      }
    });

    try {
      child.stdin.write(JSON.stringify(payload));
      child.stdin.end();
    } catch (e) {
      finish({ ok: false, error: e instanceof Error ? e.message : 'Failed writing stdin to wasm-superopt LLM CLI.' });
    }
  });
}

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

    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
      res.status(safeApiErrorStatus(503)).json({
        ok: false,
        upstreamStatus: 503,
        error:
          'GEMINI_API_KEY is not configured on the server. Add it in Settings > Secrets, or switch Model to "Skip AI (Manual Wasm)" to verify rewrites locally.',
      });
      return;
    }

    const out = await runLlmSuperoptCli('propose', {
      profile: 'shen-wasm',
      programName,
      sourceCode: klambdaSource,
      targetFn,
      previousAttempts,
      model: requestedModel,
    });

    if (!out.ok || !out.data) {
      let msg = out.error ?? 'wasm-superopt LLM proposal failed.';
      let upstreamStatus = out.timedOut ? 504 : 502;
      const statusMatch = msg.match(/\b(400|401|403|404|429|500|502|503|504)\b/);
      if (statusMatch) upstreamStatus = Number(statusMatch[1]);
      res.status(safeApiErrorStatus(upstreamStatus)).json({
        ok: false,
        upstreamStatus,
        error: msg,
      });
      return;
    }

    res.json({
      ok: true,
      model: typeof out.data.model === 'string' ? out.data.model : requestedModel,
      proposal: out.data.proposal,
    });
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
