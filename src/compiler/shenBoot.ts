/**
 * Full Shen 43.7 WasmGC Kernel Bootloader & Live REPL Engine
 *
 * Compiles all 15 official Shen 43.7 .kl kernel files + init.kl (~737 defuns)
 * through the 9-stage Nanopass compiler with:
 *   - O2 optimizations (native Wasm 3.0 try_table, zero-throw local-branch trap-error, ref.eq)
 *   - Fuel + $UNWIND deep non-tail call continuation spilling
 *   - Mutable function cells so REPL redefinitions update compiled kernel callers
 */

import { compileKLambdaToWasmGC } from './pipeline';
import { instantiateWasmGC, type WasmGCInstance } from './wasmgc/runtime';
import {
  SHEN_KERNEL_FILES,
  SHEN_KERNEL_INIT_SOURCE,
  SHEN_KERNEL_VERSION,
} from '../data/shen43Kernel';

export interface ShenBootStats {
  version: string;
  fileCount: number;
  compileMs: number;
  bootMs: number;
  binaryBytes: number;
  fnCount: number;
  tailCalls: number;
  unwindPoints: number;
  redefinableCount: number;
  credits: string;
}

export interface ShenEvalResult {
  ok: boolean;
  output: string;
  durationMs: number;
  typeChecked: boolean;
  error?: string;
}

export interface ShenReplSession {
  stats: ShenBootStats;
  instance: WasmGCInstance;
  evalShen: (src: string) => ShenEvalResult;
  isTypeChecking: () => boolean;
  setTypeChecking: (enabled: boolean) => void;
}

/**
 * Minimal browser-REPL I/O shim + per-form evaluator helper.
 * `shen-wasm.eval-input` parses with Shen's own `read-from-string` and evaluates
 * each form sequentially so `(tc +)` followed by a typed `(define ...)` works
 * in a single REPL submission.
 */
const SHEN_BROWSER_REPL_SHIM = `
(defun char-stream? (S) (= S stoutput))
(defun read-unit-string (Stream)
  (simple-error "read-unit-string is not supported in the browser REPL"))

(defun shen-wasm.boot-globals ()
  (do (set *language* "WebAssembly GC")
      (set *implementation* "Nanopass KLambda -> WasmGC 3.0")
      (set *release* "${SHEN_KERNEL_VERSION}")
      (set *port* "1.0")
      (set *porters* "shen-wasm")
      (set *os* "Browser / V8 WasmGC")
      (set *home-directory* "")
      (set *stoutput* stoutput)
      (set *stinput* stinput)
      (set *sterror* stoutput)
      true))

(defun shen-wasm.eval-forms (Forms)
  (cond
    ((= () Forms) true)
    (true
      (do (shen.initialise_environment)
          (let Pkg (value shen.*package*)
            (let One (shen.package-user-input Pkg (cons (hd Forms) ()))
              (do (if (value shen.*tc*)
                      (shen.check-eval-and-print One)
                      (shen.eval-and-print One))
                  (shen-wasm.eval-forms (tl Forms)))))))))

(defun shen-wasm.eval-input (Src)
  (let Forms (read-from-string Src)
    (shen-wasm.eval-forms Forms)))
`;

let cachedCompiledArtifact: ReturnType<typeof compileKLambdaToWasmGC> | null = null;

function getCompiledShen43Artifact() {
  if (!cachedCompiledArtifact) {
    const combinedSource = [
      ...SHEN_KERNEL_FILES.map((f) => f.source),
      SHEN_KERNEL_INIT_SOURCE,
      SHEN_BROWSER_REPL_SHIM,
    ].join('\n\n');

    cachedCompiledArtifact = compileKLambdaToWasmGC(combinedSource, {
      optLevel: 'O2',
      deepCalls: true,
      redefinable: true,
    });
  }
  return cachedCompiledArtifact;
}

/**
 * Compile (cached across resets) and instantiate a fresh live Shen 43.7 WasmGC image.
 */
export async function bootShen43WasmGC(): Promise<ShenReplSession> {
  const comp = getCompiledShen43Artifact();
  if (!comp.ok || !comp.artifact) {
    throw new Error(
      `Failed to compile Shen ${SHEN_KERNEL_VERSION} kernel (${comp.failedStage}): ${comp.error}`
    );
  }
  const artifact = comp.artifact;

  const tBoot = performance.now();
  const instance = await instantiateWasmGC(artifact);

  // Set platform globals, run Shen's official (shen.initialise), and capture banner
  instance.clearStdout();
  instance.callExport('shen-wasm.boot-globals');
  instance.callExport('shen.initialise');
  instance.callExport(
    'shen-wasm.eval-input',
    instance.jsToWasm('(shen.execute-store-arity shen-wasm.str-scan 3)')
  );
  instance.clearStdout();
  instance.callExport('shen.credits');
  const credits = instance.getStdout().join('').trim();
  instance.clearStdout();

  const bootMs = performance.now() - tBoot;

  const isTypeChecking = (): boolean => {
    try {
      const res = instance.callExport('tc?');
      return instance.formatValue(res) === 'true';
    } catch {
      return false;
    }
  };

  const setTypeChecking = (enabled: boolean): void => {
    instance.clearStdout();
    instance.callExport('shen-wasm.eval-input', instance.jsToWasm(enabled ? '(tc +)' : '(tc -)'));
    instance.clearStdout();
  };

  const evalShen = (src: string): ShenEvalResult => {
    const trimmed = src.trim();
    if (!trimmed) {
      return {
        ok: true,
        output: '',
        durationMs: 0,
        typeChecked: isTypeChecking(),
      };
    }

    instance.clearStdout();
    const t0 = performance.now();
    try {
      instance.callExport('shen-wasm.eval-input', instance.jsToWasm(trimmed));
      const durationMs = performance.now() - t0;
      const output = instance.getStdout().join('').replace(/^\n+/, '').trimEnd();
      return {
        ok: true,
        output,
        durationMs,
        typeChecked: isTypeChecking(),
      };
    } catch (e) {
      const durationMs = performance.now() - t0;
      const partialOut = instance.getStdout().join('').replace(/^\n+/, '').trimEnd();
      return {
        ok: false,
        output: partialOut,
        durationMs,
        typeChecked: isTypeChecking(),
        error: instance.formatError(e),
      };
    }
  };

  return {
    stats: {
      version: SHEN_KERNEL_VERSION,
      fileCount: SHEN_KERNEL_FILES.length,
      compileMs: comp.totalCompileMs,
      bootMs,
      binaryBytes: artifact.stats.binaryBytes,
      fnCount: artifact.stats.fnCount,
      tailCalls: artifact.stats.tailCalls,
      unwindPoints: artifact.stats.unwindPoints,
      redefinableCount: artifact.redefinableFnNames.length,
      credits,
    },
    instance,
    evalShen,
    isTypeChecking,
    setTypeChecking,
  };
}
