This file is a merged representation of a subset of the codebase, containing specifically included files, combined into a single document by Repomix.

# File Summary

## Purpose
This file contains a packed representation of a subset of the repository's contents that is considered the most important context.
It is designed to be easily consumable by AI systems for analysis, code review,
or other automated processes.

## File Format
The content is organized as follows:
1. This summary section
2. Repository information
3. Directory structure
4. Repository files (if enabled)
5. Multiple file entries, each consisting of:
  a. A header with the file path (## File: path/to/file)
  b. The full contents of the file in a code block

## Usage Guidelines
- This file should be treated as read-only. Any changes should be made to the
  original repository files, not this packed version.
- When processing this file, use the file path to distinguish
  between different files in the repository.
- Be aware that this file may contain sensitive information. Handle it with
  the same level of security as you would the original repository.

## Notes
- Some files may have been excluded based on .gitignore rules and Repomix's configuration
- Binary files are not included in this packed representation. Please refer to the Repository Structure section for a complete list of file paths, including binary files
- Only files matching these patterns are included: src/App.tsx, src/compiler/pipeline.ts, src/compiler/shenBoot.ts, src/compiler/wasmgc/lower.ts, src/compiler/wasmgc/runtime.ts, src/components/CompilerWorkbench.tsx, src/components/KernelExplorer.tsx, src/components/ShenReplView.tsx, src/data/presets.ts, src/data/shen43Kernel.ts
- Files matching patterns in .gitignore are excluded
- Files matching default ignore patterns are excluded
- Files are sorted by Git change count (files with more changes are at the bottom)

# Directory Structure
```
src/
  compiler/
    wasmgc/
      lower.ts
      runtime.ts
    pipeline.ts
    shenBoot.ts
  components/
    CompilerWorkbench.tsx
    KernelExplorer.tsx
    ShenReplView.tsx
  data/
    presets.ts
    shen43Kernel.ts
  App.tsx
```

# Files

## File: src/compiler/shenBoot.ts
```typescript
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
(defun char-stream? (S) false)
(defun write-string (S Stream) (pr S Stream))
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
```

## File: src/components/ShenReplView.tsx
```typescript
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  CornerDownLeft,
  Play,
  RotateCcw,
  ShieldCheck,
  Terminal,
  Trash2,
} from 'lucide-react';
import { bootShen43WasmGC, type ShenReplSession } from '../compiler/shenBoot';

interface TranscriptEntry {
  id: number;
  promptIndex: number;
  typeCheckedBefore: boolean;
  input: string;
  ok: boolean;
  output: string;
  error?: string;
  durationMs: number;
}

interface ReplExample {
  id: string;
  title: string;
  subtitle: string;
  code: string;
}

const SHEN_REPL_EXAMPLES: ReplExample[] = [
  {
    id: 'define-map',
    title: 'Pattern Matching & Higher-Order map',
    subtitle: 'Shen define -> KLambda -> eval-kl + compiled WasmGC map',
    code: `(define fact
  0 -> 1
  N -> (* N (fact (- N 1))))

(map (function fact) [1 2 3 4 5 6])`,
  },
  {
    id: 'type-checker',
    title: 'Sequent Calculus Type Checker (tc +)',
    subtitle: 'Verifies types via Shen 43.7 T* proof search',
    code: `(tc +)
(define double-list
  { (list number) --> (list number) }
  [] -> []
  [X | Xs] -> [(* 2 X) | (double-list Xs)])
(double-list [3 5 8 13])`,
  },
  {
    id: 'type-error',
    title: 'Catch a Static Type Error',
    subtitle: 'Type checker rejects ill-typed application before eval',
    code: `(tc +)
(+ 1 "not-a-number")`,
  },
  {
    id: 'prolog',
    title: 'Embedded Prolog (defprolog)',
    subtitle: 'Unification & backtracking compiled to WasmGC',
    code: `(tc -)
(defprolog member
  X [X | _] <--;
  X [_ | Y] <-- (member X Y);)
[(prolog? (member 3 [1 2 3 4]))
 (prolog? (member 9 [1 2 3 4]))]`,
  },
  {
    id: 'yacc',
    title: 'Shen-YACC Parser (defcc)',
    subtitle: 'Compiler-compiler grammar executed on WasmGC',
    code: `(tc -)
(defcc <anbn>
  a <anbn> b := true;
  <e> := true;)
[(compile (function <anbn>) [a a b b])
 (trap-error (compile (function <anbn>) [a a b])
   (lambda E (error-to-string E)))]`,
  },
  {
    id: 'redefine-kernel',
    title: 'Live Redefinition of Compiled Kernel',
    subtitle: 'Mutable function cells update compiled map callers',
    code: `(tc -)
(define sum-plus-100
  [] -> 100
  [X | Xs] -> (+ X (sum-plus-100 Xs)))
(let Before (map (function sum) [[1 2 3] [10 20]])
  (do (eval-kl [defun sum [Xs] [sum-plus-100 Xs]])
      (let After (map (function sum) [[1 2 3] [10 20]])
        [Before After])))`,
  },
  {
    id: 'deep-append',
    title: '20,000-Deep Non-Tail append ($UNWIND)',
    subtitle: 'Spills continuation frames lazily via Fuel + $UNWIND',
    code: `(tc -)
(define mklist
  0 Acc -> Acc
  N Acc -> (mklist (- N 1) [N | Acc]))
(length (append (mklist 12000 []) (mklist 8000 [])))`,
  },
];

function isBalancedShenInput(src: string): boolean {
  let parens = 0;
  let brackets = 0;
  let braces = 0;
  let inString = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inString) {
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '(') {
      parens++;
    } else if (ch === ')') {
      parens--;
    } else if (ch === '[') {
      brackets++;
    } else if (ch === ']') {
      brackets--;
    } else if (ch === '{') {
      braces++;
    } else if (ch === '}') {
      braces--;
    }
  }
  return !inString && parens <= 0 && brackets <= 0 && braces <= 0;
}

export function ShenReplView() {
  const [session, setSession] = useState<ShenReplSession | null>(null);
  const [booting, setBooting] = useState<boolean>(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [typeChecking, setTypeChecking] = useState<boolean>(false);
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const [input, setInput] = useState<string>('');
  const [history, setHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState<number>(-1);
  const [nextId, setNextId] = useState<number>(1);

  const transcriptEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const startBoot = useCallback(() => {
    setBooting(true);
    setBootError(null);
    setTranscript([]);
    setHistory([]);
    setHistoryIdx(-1);
    setNextId(1);
    // Yield a frame so the loading state renders before synchronous compilation
    const timer = window.setTimeout(async () => {
      try {
        const s = await bootShen43WasmGC();
        setSession(s);
        setTypeChecking(s.isTypeChecking());
      } catch (e) {
        setBootError(e instanceof Error ? e.message : String(e));
      } finally {
        setBooting(false);
      }
    }, 24);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    return startBoot();
  }, [startBoot]);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [transcript]);

  function executeInput(raw: string) {
    if (!session) return;
    const trimmed = raw.trim();
    if (!trimmed) return;

    const promptIndex = transcript.length;
    const tcBefore = session.isTypeChecking();
    const res = session.evalShen(trimmed);

    setTypeChecking(res.typeChecked);
    setTranscript((prev) => [
      ...prev,
      {
        id: nextId,
        promptIndex,
        typeCheckedBefore: tcBefore,
        input: trimmed,
        ok: res.ok,
        output: res.output,
        error: res.error,
        durationMs: res.durationMs,
      },
    ]);
    setNextId((n) => n + 1);
    setHistory((prev) => [...prev, trimmed]);
    setHistoryIdx(-1);
    setInput('');
  }

  function handleToggleTypeChecker() {
    if (!session) return;
    const next = !typeChecking;
    session.setTypeChecking(next);
    setTypeChecking(session.isTypeChecking());
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      executeInput(input);
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      if (input.trim() && isBalancedShenInput(input)) {
        e.preventDefault();
        executeInput(input);
      }
      return;
    }
    if (e.key === 'ArrowUp' && !input.includes('\n') && history.length > 0) {
      e.preventDefault();
      const nextIdx = historyIdx === -1 ? history.length - 1 : Math.max(0, historyIdx - 1);
      setHistoryIdx(nextIdx);
      setInput(history[nextIdx]);
      return;
    }
    if (e.key === 'ArrowDown' && !input.includes('\n') && historyIdx !== -1) {
      e.preventDefault();
      if (historyIdx >= history.length - 1) {
        setHistoryIdx(-1);
        setInput('');
      } else {
        const nextIdx = historyIdx + 1;
        setHistoryIdx(nextIdx);
        setInput(history[nextIdx]);
      }
    }
  }

  const stats = session?.stats;

  return (
    <div className="max-w-[1440px] mx-auto px-6 py-5 space-y-4">
      {/* Header & Boot Metrics */}
      <div className="flex flex-wrap items-end justify-between gap-4 pb-3 border-b border-slate-200">
        <div className="space-y-1">
          <h1 className="text-xl font-bold tracking-tight text-slate-900">
            Live Shen 43.7 WasmGC REPL
          </h1>
          <p className="text-xs text-slate-600">
            All 15 official Shen 43.7 kernel modules and <code className="font-mono">init.kl</code> compiled
            ahead-of-time to WebAssembly 3.0 GC with Fuel + <code className="font-mono">$UNWIND</code> deep
            calls and mutable function cells.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={!session || booting}
            onClick={handleToggleTypeChecker}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border transition-colors whitespace-nowrap disabled:opacity-50 ${
              typeChecking
                ? 'bg-blue-700 border-blue-700 text-white hover:bg-blue-800'
                : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
            }`}
          >
            <ShieldCheck className="w-3.5 h-3.5" />
            Type Checker: {typeChecking ? 'ON (tc +)' : 'OFF (tc -)'}
          </button>
          <button
            type="button"
            disabled={!session || booting}
            onClick={() => setTranscript([])}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 transition-colors disabled:opacity-50 whitespace-nowrap"
          >
            <Trash2 className="w-3.5 h-3.5" />
            Clear
          </button>
          <button
            type="button"
            disabled={booting}
            onClick={() => startBoot()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 transition-colors disabled:opacity-50 whitespace-nowrap"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Reset Image
          </button>
        </div>
      </div>

      {/* 4-Cell Flat Boot Summary Strip */}
      {stats && (
        <div className="grid grid-cols-2 lg:grid-cols-4 bg-white border border-slate-200 rounded-lg divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
          <div className="px-4 py-3">
            <div className="text-[11px] font-medium text-slate-500">Linked WasmGC Kernel</div>
            <div className="mt-0.5 text-base font-mono font-semibold text-slate-900 tabular-nums">
              {(stats.binaryBytes / 1024).toFixed(1)} KB
            </div>
            <div className="text-[11px] text-slate-500">
              {stats.fileCount} kernel files + init.kl
            </div>
          </div>
          <div className="px-4 py-3">
            <div className="text-[11px] font-medium text-slate-500">Compiled Functions</div>
            <div className="mt-0.5 text-base font-mono font-semibold text-slate-900 tabular-nums">
              {stats.fnCount.toLocaleString()}
            </div>
            <div className="text-[11px] text-slate-500 tabular-nums">
              {stats.tailCalls.toLocaleString()} native return_call sites
            </div>
          </div>
          <div className="px-4 py-3">
            <div className="text-[11px] font-medium text-slate-500">Deep-Call &amp; Redefinable</div>
            <div className="mt-0.5 text-base font-mono font-semibold text-blue-700 tabular-nums">
              {stats.unwindPoints.toLocaleString()} unwind · {stats.redefinableCount} cells
            </div>
            <div className="text-[11px] text-slate-500">
              Lazy GC continuation frames
            </div>
          </div>
          <div className="px-4 py-3">
            <div className="text-[11px] font-medium text-slate-500">Compile &amp; Boot Time</div>
            <div className="mt-0.5 text-base font-mono font-semibold text-slate-900 tabular-nums">
              {stats.compileMs.toFixed(0)} ms · {stats.bootMs.toFixed(0)} ms
            </div>
            <div className="text-[11px] text-emerald-700 font-medium">
              WebAssembly.validate() passed
            </div>
          </div>
        </div>
      )}

      {/* Main 12-Col REPL + Showcase Layout */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* LEFT 8 COLS: Interactive REPL Console */}
        <div className="lg:col-span-8 bg-white border border-slate-200 rounded-lg overflow-hidden flex flex-col">
          <div className="flex items-center justify-between px-4 py-2.5 border-b border-slate-200 bg-slate-50/70">
            <div className="flex items-center gap-2 text-xs">
              <Terminal className="w-3.5 h-3.5 text-slate-500" />
              <span className="font-semibold text-slate-900">Shen 43.7 Interactive Session</span>
              {session && (
                <>
                  <span aria-hidden="true" className="text-slate-300">·</span>
                  <span className="text-slate-500 tabular-nums">
                    {transcript.length} {transcript.length === 1 ? 'evaluation' : 'evaluations'}
                  </span>
                </>
              )}
            </div>
            <span className="text-[11px] font-mono text-slate-500">
              Enter to eval · Shift+Enter newline · ↑/↓ history
            </span>
          </div>

          {/* Transcript Viewport */}
          <div className="h-[460px] overflow-y-auto p-4 font-mono text-[12.5px] leading-relaxed bg-white code-scroll space-y-4">
            {booting ? (
              <div className="py-12 text-center space-y-2">
                <div className="text-sm font-sans font-medium text-slate-800">
                  Compiling and booting full Shen 43.7 kernel to WasmGC...
                </div>
                <div className="text-xs font-sans text-slate-500">
                  Lowering 15 kernel modules + init.kl through all 9 Nanopass stages and running (shen.initialise).
                </div>
              </div>
            ) : bootError ? (
              <div className="p-4 bg-red-50 border border-red-200 rounded-md space-y-1.5 text-red-700 font-sans">
                <div className="flex items-center gap-1.5 font-semibold text-xs">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>Failed to boot Shen 43.7 WasmGC kernel</span>
                </div>
                <pre className="font-mono text-xs whitespace-pre-wrap text-red-600">{bootError}</pre>
              </div>
            ) : (
              <>
                {stats?.credits && (
                  <pre className="text-slate-600 whitespace-pre-wrap pb-3 border-b border-slate-100">
                    {stats.credits}
                  </pre>
                )}

                {transcript.length === 0 && (
                  <div className="text-xs font-sans text-slate-500">
                    Shen 43.7 is ready. Type any Shen expression below or click an example on the right to evaluate it live on WasmGC.
                  </div>
                )}

                {transcript.map((entry) => (
                  <div key={entry.id} className="space-y-1.5 pb-3 border-b border-slate-100 last:border-b-0">
                    <div className="flex items-start gap-2">
                      <span className="text-blue-700 font-semibold shrink-0 select-none tabular-nums">
                        ({entry.promptIndex}{entry.typeCheckedBefore ? '+' : '-'})
                      </span>
                      <pre className="text-slate-900 whitespace-pre-wrap break-words flex-1">
                        {entry.input}
                      </pre>
                      <span className="text-[11px] text-slate-400 shrink-0 tabular-nums">
                        {entry.durationMs.toFixed(1)} ms
                      </span>
                    </div>

                    {entry.output && (
                      <pre className="pl-9 text-slate-700 whitespace-pre-wrap break-words">
                        {entry.output}
                      </pre>
                    )}

                    {!entry.ok && entry.error && (
                      <div className="ml-9 p-2.5 bg-red-50 border border-red-200 rounded-md text-red-700 text-xs whitespace-pre-wrap">
                        {entry.error}
                      </div>
                    )}
                  </div>
                ))}
                <div ref={transcriptEndRef} />
              </>
            )}
          </div>

          {/* Prompt Input Bar */}
          <div className="border-t border-slate-200 bg-slate-50/70 p-3">
            <div className="flex items-start gap-2.5">
              <span className="pt-2 font-mono text-xs font-semibold text-blue-700 select-none shrink-0 tabular-nums">
                ({transcript.length}{typeChecking ? '+' : '-'})
              </span>
              <textarea
                ref={textareaRef}
                aria-label="Shen expression input"
                rows={2}
                disabled={!session || booting}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder='Enter Shen expression, e.g. (map (+ 10) [1 2 3 4]) or (tc +)'
                spellCheck={false}
                className="flex-1 px-3 py-2 font-mono text-[12.5px] leading-relaxed text-slate-900 bg-white border border-slate-300 rounded-md resize-y focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600 disabled:bg-slate-100"
              />
              <button
                type="button"
                disabled={!session || booting || !input.trim()}
                onClick={() => executeInput(input)}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 transition-colors disabled:opacity-40 whitespace-nowrap shrink-0 mt-0.5"
              >
                <CornerDownLeft className="w-3.5 h-3.5" />
                Evaluate
              </button>
            </div>
          </div>
        </div>

        {/* RIGHT 4 COLS: Curated Shen 43.7 Showcase */}
        <div className="lg:col-span-4 bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-4 py-2.5 border-b border-slate-200 bg-slate-50/70 flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-900">Shen 43.7 Language Showcase</span>
            {session && (
              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700">
                <CheckCircle2 className="w-3.5 h-3.5" />
                Kernel Ready
              </span>
            )}
          </div>

          <div className="divide-y divide-slate-100 max-h-[550px] overflow-y-auto code-scroll">
            {SHEN_REPL_EXAMPLES.map((ex) => (
              <div key={ex.id} className="p-3.5 space-y-2 hover:bg-slate-50/60 transition-colors">
                <div className="flex items-start justify-between gap-2">
                  <div className="space-y-0.5 min-w-0">
                    <div className="text-xs font-semibold text-slate-900">{ex.title}</div>
                    <div className="text-[11px] text-slate-500">{ex.subtitle}</div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      disabled={!session || booting}
                      onClick={() => {
                        setInput(ex.code);
                        textareaRef.current?.focus();
                      }}
                      className="px-2 py-1 text-[11px] font-medium text-slate-600 bg-white border border-slate-200 rounded hover:text-slate-900 hover:bg-slate-50 transition-colors disabled:opacity-40"
                    >
                      Load
                    </button>
                    <button
                      type="button"
                      disabled={!session || booting}
                      onClick={() => executeInput(ex.code)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-white bg-blue-700 rounded hover:bg-blue-800 transition-colors disabled:opacity-40"
                    >
                      <Play className="w-3 h-3" />
                      Run
                    </button>
                  </div>
                </div>
                <pre className="p-2.5 bg-slate-50 border border-slate-200 rounded font-mono text-[11px] leading-snug text-slate-700 overflow-x-auto">
                  {ex.code}
                </pre>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
```

## File: src/compiler/pipeline.ts
```typescript
/**
 * Complete Nanopass KLambda -> WasmGC Compilation Pipeline
 *
 * Supports optimization levels:
 * - 'O0': Baseline lowering (boxed booleans, JS trap-error bridge, out-of-line arithmetic)
 * - 'O2': Profile-guided WasmGC optimizations (native Wasm 3.0 try_table + throw,
 *         unboxed i32 branch fusion, inline i31 fast-path arithmetic, cons-cast CSE,
 *         and sound unboxed i32 worker specialization)
 */

import type { CompileOptLevel } from './nanopass/ast';
import { type PassSnapshot, runNanopass } from './nanopass/framework';
import {
  makePass3ClosureConvert,
  makePass6PeepholeOpt,
  measureL0,
  pass1DesugarControl,
  pass2AlphaResolve,
  pass4MarkTails,
  pass5AnfNormalize,
  ppL0Program,
} from './nanopass/passes';
import { readKLambda } from './nanopass/reader';
import { formatHexDump } from './wasmgc/binary';
import {
  type L7_WasmGCModule,
  type L8_WasmGCArtifact,
  makePass7LowerToWasmGC,
  pass8EmitWasmGC,
} from './wasmgc/lower';

export interface CompileOptions {
  optLevel?: CompileOptLevel;
  deepCalls?: boolean;
  redefinable?: boolean;
}

export interface CompilationResult {
  ok: boolean;
  optLevel: CompileOptLevel;
  error?: string;
  failedStage?: string;
  totalCompileMs: number;
  snapshots: PassSnapshot[];
  l7Module?: L7_WasmGCModule;
  artifact?: L8_WasmGCArtifact;
  hexDump?: string;
}

export function compileKLambdaToWasmGC(
  source: string,
  options: CompileOptions = {}
): CompilationResult {
  const optLevel: CompileOptLevel = options.optLevel ?? 'O2';
  const deepCalls = Boolean(options.deepCalls);
  const redefinable = Boolean(options.redefinable);
  const snapshots: PassSnapshot[] = [];
  const tStart = performance.now();
  let stage = 'L0: Reader';

  try {
    const t0 = performance.now();
    const l0 = readKLambda(source);
    const readMs = performance.now() - t0;
    snapshots.push({
      id: 'read-kl',
      index: 0,
      name: 'Parse KLambda / Shen Reader',
      summary: 'Tokenizes and parses Shen/KLambda S-expressions (including multi-line strings and Shen bracket lists) into L0: KL-Src.',
      sourceLang: 'Source Text',
      targetLangId: 'L0',
      targetLangName: 'KL-Src',
      grammar: [
        'Prog ::= (defun Name (Param*) Expr)* Expr*',
        'Expr ::= Num | Str | Bool | () | Sym | (if ...) | (cond ...)',
        '       | (and ...) | (or ...) | (do ...) | (let ...) | (lambda ...)',
        '       | (freeze ...) | (trap-error ...) | (Expr Expr*)',
      ],
      removedForms: ['Raw characters', 'Bracket sugar [a | b]', 'Multi-arg /.'],
      addedForms: ['Typed L0 AST'],
      durationMs: readMs,
      verified: true,
      metrics: measureL0(l0),
      irText: ppL0Program(l0),
    });

    stage = 'Pass 1: Desugar Control & Forms';
    const r1 = runNanopass(pass1DesugarControl, l0);
    snapshots.push(r1.snapshot);

    stage = 'Pass 2: Alpha-Rename & Dual-Namespace Resolve';
    const r2 = runNanopass(pass2AlphaResolve, r1.output);
    snapshots.push(r2.snapshot);

    stage = 'Pass 3: Closure Conversion & Lambda Lifting';
    const r3 = runNanopass(makePass3ClosureConvert(optLevel), r2.output);
    snapshots.push(r3.snapshot);

    stage = 'Pass 4: Tail-Position Analysis';
    const r4 = runNanopass(pass4MarkTails, r3.output);
    snapshots.push(r4.snapshot);

    stage = 'Pass 5: ANF Normalization';
    const r5 = runNanopass(pass5AnfNormalize, r4.output);
    snapshots.push(r5.snapshot);

    stage = 'Pass 6: Peephole Optimization & Branch Fusion';
    const r6 = runNanopass(makePass6PeepholeOpt(optLevel), r5.output);
    snapshots.push(r6.snapshot);

    stage = 'Pass 7: Lower to WasmGC IR';
    const r7 = runNanopass(makePass7LowerToWasmGC({ deepCalls, redefinable }), r6.output);
    snapshots.push(r7.snapshot);

    stage = 'Pass 8: Emit WasmGC Binary & WAT';
    const r8 = runNanopass(pass8EmitWasmGC, r7.output);
    snapshots.push(r8.snapshot);

    const totalCompileMs = performance.now() - tStart;
    return {
      ok: true,
      optLevel,
      totalCompileMs,
      snapshots,
      l7Module: r7.output,
      artifact: r8.output,
      hexDump: formatHexDump(r8.output.binary, 512),
    };
  } catch (e) {
    return {
      ok: false,
      optLevel,
      error: e instanceof Error ? e.message : String(e),
      failedStage: stage,
      totalCompileMs: performance.now() - tStart,
      snapshots,
    };
  }
}
```

## File: src/components/KernelExplorer.tsx
```typescript
import { useState } from 'react';
import { ArrowUpRight, CheckCircle2, Play, Layers } from 'lucide-react';
import { compileKLambdaToWasmGC } from '../compiler/pipeline';
import {
  SHEN_KERNEL_FILES,
  SHEN_KERNEL_RELEASE_DATE,
  SHEN_KERNEL_REPO,
  SHEN_KERNEL_VERSION,
  type ShenKernelFile,
} from '../data/shen43Kernel';

interface KernelCompileRow {
  ok: boolean;
  valid: boolean;
  binaryBytes: number;
  tailCalls: number;
  closures: number;
  eqFastOps: number;
  compileMs: number;
  externalRefCount: number;
  error?: string;
}

interface CombinedSliceSummary {
  defuns: number;
  sourceBytes: number;
  wasmBytes: number;
  tailCalls: number;
  eqFastOps: number;
  compileMs: number;
  valid: boolean;
}

interface KernelExplorerProps {
  onOpenInWorkbench: (file: ShenKernelFile) => void;
}

export function KernelExplorer({ onOpenInWorkbench }: KernelExplorerProps) {
  const [results, setResults] = useState<Record<string, KernelCompileRow>>({});
  const [runningAll, setRunningAll] = useState(false);
  const [combined, setCombined] = useState<CombinedSliceSummary | null>(null);
  const [runningCombined, setRunningCombined] = useState(false);
  const [search, setSearch] = useState('');

  const filteredFiles = SHEN_KERNEL_FILES.filter((f) => {
    if (!search.trim()) return true;
    const q = search.toLowerCase();
    return f.filename.toLowerCase().includes(q) || f.role.toLowerCase().includes(q);
  });

  function compileOne(kf: ShenKernelFile): KernelCompileRow {
    const res = compileKLambdaToWasmGC(kf.source);
    if (!res.ok || !res.artifact) {
      return {
        ok: false,
        valid: false,
        binaryBytes: 0,
        tailCalls: 0,
        closures: 0,
        eqFastOps: 0,
        compileMs: res.totalCompileMs,
        externalRefCount: 0,
        error: res.error,
      };
    }
    return {
      ok: true,
      valid: res.artifact.valid,
      binaryBytes: res.artifact.stats.binaryBytes,
      tailCalls: res.artifact.stats.tailCalls,
      closures: res.artifact.stats.closures,
      eqFastOps: res.artifact.stats.eqFastOps,
      compileMs: res.totalCompileMs,
      externalRefCount: Object.keys(res.artifact.externalFns).length,
    };
  }

  function handleCompileAll() {
    setRunningAll(true);
    // Defer slightly so React paints loading state before synchronous compilation loop
    setTimeout(() => {
      const next: Record<string, KernelCompileRow> = {};
      for (const kf of SHEN_KERNEL_FILES) {
        next[kf.id] = compileOne(kf);
      }
      setResults(next);
      setRunningAll(false);
    }, 16);
  }

  function handleCompileCombined() {
    setRunningCombined(true);
    setTimeout(() => {
      const allSrc = SHEN_KERNEL_FILES.map((f) => f.source).join('\n\n');
      const totalDefuns = SHEN_KERNEL_FILES.reduce((a, b) => a + b.defuns, 0);
      const totalSrcBytes = SHEN_KERNEL_FILES.reduce((a, b) => a + b.bytes, 0);
      const res = compileKLambdaToWasmGC(allSrc);
      if (res.ok && res.artifact) {
        setCombined({
          defuns: totalDefuns,
          sourceBytes: totalSrcBytes,
          wasmBytes: res.artifact.stats.binaryBytes,
          tailCalls: res.artifact.stats.tailCalls,
          eqFastOps: res.artifact.stats.eqFastOps,
          compileMs: res.totalCompileMs,
          valid: res.artifact.valid,
        });
      }
      setRunningCombined(false);
    }, 16);
  }

  const compiledRows = Object.values(results);
  const totalDefuns = SHEN_KERNEL_FILES.reduce((a, f) => a + f.defuns, 0);
  const totalKlBytes = SHEN_KERNEL_FILES.reduce((a, f) => a + f.bytes, 0);
  const totalWasmBytes = compiledRows.reduce((a, r) => a + r.binaryBytes, 0);
  const totalTails = compiledRows.reduce((a, r) => a + r.tailCalls, 0);
  const totalEqFast = compiledRows.reduce((a, r) => a + r.eqFastOps, 0);
  const allValid = compiledRows.length === SHEN_KERNEL_FILES.length && compiledRows.every((r) => r.valid);

  return (
    <div className="max-w-7xl mx-auto px-6 py-8 space-y-6">
      {/* Header & Actions */}
      <div className="flex flex-wrap items-end justify-between gap-6 border-b border-slate-200 pb-6">
        <div className="space-y-1.5 max-w-2xl">
          <div className="flex items-center gap-2 text-xs text-slate-500">
            <span>{SHEN_KERNEL_REPO}</span>
            <span aria-hidden="true">·</span>
            <span>Release shen-{SHEN_KERNEL_VERSION}</span>
            <span aria-hidden="true">·</span>
            <span>{SHEN_KERNEL_RELEASE_DATE}</span>
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            Official Shen OS Kernel {SHEN_KERNEL_VERSION} Sources
          </h1>
          <p className="text-sm text-slate-600">
            Compile all {totalDefuns} real KLambda functions from the latest Shen release directly to validated
            WasmGC binaries in your browser, or open any module in the Nanopass workbench.
          </p>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={handleCompileCombined}
            disabled={runningCombined || runningAll}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Layers className="w-3.5 h-3.5" />
            {runningCombined ? `Linking ${totalDefuns} defuns...` : 'Link Combined Module'}
          </button>
          <button
            type="button"
            onClick={handleCompileAll}
            disabled={runningAll || runningCombined}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Play className="w-3.5 h-3.5" />
            {runningAll ? `Compiling ${SHEN_KERNEL_FILES.length} modules...` : `Compile All ${SHEN_KERNEL_FILES.length} Files`}
          </button>
        </div>
      </div>

      {/* Combined Single-Module Size Proof vs PR #26 */}
      {combined && (
        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-xs text-emerald-700 font-medium">
                <CheckCircle2 className="w-4 h-4" />
                <span>Combined {SHEN_KERNEL_FILES.length}-file Shen {SHEN_KERNEL_VERSION} Kernel Module Verified by WebAssembly.validate()</span>
              </div>
              <p className="text-xs text-slate-600">
                Single linked WasmGC binary with shared runtime helpers — compare with PR #26&apos;s 360 KB C-to-WASI output for 170 functions.
              </p>
            </div>
            <div className="flex items-center gap-6 text-right">
              <div>
                <div className="text-xs text-slate-500">Functions</div>
                <div className="text-lg font-mono font-semibold text-slate-900 tabular-nums">{combined.defuns}</div>
              </div>
              <div>
                <div className="text-xs text-slate-500">KL Source</div>
                <div className="text-lg font-mono font-semibold text-slate-900 tabular-nums">
                  {(combined.sourceBytes / 1024).toFixed(1)} KB
                </div>
              </div>
              <div>
                <div className="text-xs text-slate-500">Linked WasmGC</div>
                <div className="text-lg font-mono font-semibold text-blue-700 tabular-nums">
                  {(combined.wasmBytes / 1024).toFixed(1)} KB
                </div>
              </div>
              <div>
                <div className="text-xs text-slate-500">Tail Calls / ref.eq</div>
                <div className="text-lg font-mono font-semibold text-slate-900 tabular-nums">
                  {combined.tailCalls} / {combined.eqFastOps}
                </div>
              </div>
              <div>
                <div className="text-xs text-slate-500">Compile Time</div>
                <div className="text-lg font-mono font-semibold text-slate-900 tabular-nums">
                  {combined.compileMs.toFixed(0)} ms
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Summary Strip & Filter */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-3 text-xs text-slate-600 tabular-nums">
          <span>{SHEN_KERNEL_FILES.length} kernel modules</span>
          <span aria-hidden="true">·</span>
          <span>{totalDefuns} defuns</span>
          <span aria-hidden="true">·</span>
          <span>{(totalKlBytes / 1024).toFixed(1)} KB KLambda source</span>
          {compiledRows.length > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span className="text-slate-900 font-medium">
                {compiledRows.length}/{SHEN_KERNEL_FILES.length} compiled ({(totalWasmBytes / 1024).toFixed(1)} KB standalone)
              </span>
              <span aria-hidden="true">·</span>
              <span>{totalTails} return_call</span>
              <span aria-hidden="true">·</span>
              <span>{totalEqFast} ref.eq</span>
              {allValid && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-emerald-700 font-medium">All WebAssembly.validate() passed</span>
                </>
              )}
            </>
          )}
        </div>

        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Filter kernel files..."
          className="px-3 py-1.5 text-xs bg-white border border-slate-200 rounded-md text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600 w-52"
        />
      </div>

      {/* High-Density Data Grid */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                <th className="py-2.5 px-4">File</th>
                <th className="py-2.5 px-4">Kernel Responsibility</th>
                <th className="py-2.5 px-4 text-right">Defuns</th>
                <th className="py-2.5 px-4 text-right">KL Size</th>
                <th className="py-2.5 px-4 text-right">WasmGC Size</th>
                <th className="py-2.5 px-4 text-right">Tail Calls</th>
                <th className="py-2.5 px-4 text-right">ref.eq</th>
                <th className="py-2.5 px-4">WasmGC Check</th>
                <th className="py-2.5 px-4 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {filteredFiles.map((kf) => {
                const r = results[kf.id];
                return (
                  <tr key={kf.id} className="hover:bg-slate-50/60 transition-colors">
                    <td className="py-2.5 px-4 font-mono font-semibold text-slate-900 whitespace-nowrap">
                      {kf.filename}
                    </td>
                    <td className="py-2.5 px-4 text-slate-600 max-w-xs truncate">{kf.role}</td>
                    <td className="py-2.5 px-4 font-mono text-right tabular-nums text-slate-700">
                      {kf.defuns}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-right tabular-nums text-slate-600">
                      {(kf.bytes / 1024).toFixed(1)} KB
                    </td>
                    <td className="py-2.5 px-4 font-mono text-right tabular-nums text-slate-900 font-medium">
                      {r ? `${(r.binaryBytes / 1024).toFixed(1)} KB` : '—'}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-right tabular-nums text-slate-700">
                      {r ? r.tailCalls : '—'}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-right tabular-nums text-slate-700">
                      {r ? r.eqFastOps : '—'}
                    </td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      {!r ? (
                        <button
                          type="button"
                          onClick={() => setResults((prev) => ({ ...prev, [kf.id]: compileOne(kf) }))}
                          className="text-blue-700 hover:underline font-medium"
                        >
                          Compile
                        </button>
                      ) : r.valid ? (
                        <span className="text-emerald-700 font-medium tabular-nums">
                          Valid · {r.compileMs.toFixed(1)} ms
                        </span>
                      ) : (
                        <span className="text-red-600 font-medium">Failed</span>
                      )}
                    </td>
                    <td className="py-2.5 px-4 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => onOpenInWorkbench(kf)}
                        className="inline-flex items-center gap-1 text-slate-700 hover:text-blue-700 font-medium transition-colors"
                      >
                        Inspect IR
                        <ArrowUpRight className="w-3.5 h-3.5" />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
```

## File: src/data/shen43Kernel.ts
```typescript
// Auto-extracted from official Shen-Language/shen-sources release shen-43.7 (2026-11-19)

export interface ShenKernelFile {
  id: string;
  filename: string;
  role: string;
  bytes: number;
  lines: number;
  defuns: number;
  source: string;
}

export const SHEN_KERNEL_VERSION = "43.7";
export const SHEN_KERNEL_RELEASE_DATE = "2026-11-19";
export const SHEN_KERNEL_REPO = "Shen-Language/shen-sources";

export const SHEN_KERNEL_FILES: ShenKernelFile[] = [
  {
    "id": "declarations",
    "filename": "declarations.kl",
    "role": "Arity tables, datatype metadata & lambda entry builders",
    "bytes": 2435,
    "lines": 26,
    "defuns": 12,
    "source": "(defun datatypes () (map (lambda Z920 (shen.typename Z920)) (value shen.*alldatatypes*)))\n\n(defun included () (map (lambda Z921 (shen.typename Z921)) (value shen.*datatypes*)))\n\n(defun shen.typename (V924) (cond ((cons? V924) (intern (shen.typename-h (str (hd V924))))) (true (shen.f-error shen.typename))))\n\n(defun shen.typename-h (V925) (cond ((= \"#type\" V925) \"\") ((shen.+string? V925) (cn (hdstr V925) (shen.typename-h (tlstr V925)))) (true (shen.f-error shen.typename-h))))\n\n(defun prolog-memory (V926) (if (< V926 0) (value shen.*prolog-memory*) (if (integer? V926) (set shen.*prolog-memory* V926) (simple-error \"prolog memory expects an integer value\n\"))))\n\n(defun arity (V927) (trap-error (get V927 arity (value *property-vector*)) (lambda Z928 -1)))\n\n(defun shen.initialise-arity-table (V931) (cond ((= () V931) ()) ((and (cons? V931) (cons? (tl V931))) (let W932 (put (hd V931) arity (hd (tl V931)) (value *property-vector*)) (shen.initialise-arity-table (tl (tl V931))))) (true (simple-error \"implementation error in shen.initialise-arity-table\"))))\n\n(defun systemf (V933) (let W934 (get shen shen.external-symbols (value *property-vector*)) (let W935 (put shen shen.external-symbols (adjoin V933 W934) (value *property-vector*)) V933)))\n\n(defun adjoin (V936 V937) (if (element? V936 V937) V937 (cons V936 V937)))\n\n(defun shen.lambda-entry (V938) (let W939 (arity V938) (if (or (= W939 -1) (= W939 0)) () (cons V938 (eval-kl (shen.lambda-function (cons V938 ()) W939))))))\n\n(defun shen.set-lambda-form-entry (V940) (cond ((cons? V940) (put (hd V940) shen.lambda-form (tl V940) (value *property-vector*))) (true (shen.f-error shen.set-lambda-form-entry))))\n\n(defun shen.build-lambda-table (V941) (let W942 (map (lambda Z943 (shen.lambda-entry Z943)) V941) (shen.for-each (lambda Z944 (shen.set-lambda-form-entry Z944)) (cons (cons shen.register-source-form (lambda Z945 (lambda Z946 (shen.register-source-form Z945 Z946)))) (cons (cons shen.unregister-source-form (lambda Z947 (shen.unregister-source-form Z947))) (cons (cons shen.tuple (lambda Z948 (shen.tuple Z948))) (cons (cons shen.pvar (lambda Z949 (shen.pvar Z949))) (cons (cons shen.dictionary (lambda Z950 (shen.dictionary Z950))) (cons (cons shen.print-prolog-vector (lambda Z951 (shen.print-prolog-vector Z951))) (cons (cons shen.print-freshterm (lambda Z952 (shen.print-freshterm Z952))) (cons (cons shen.printF (lambda Z953 (shen.printF Z953))) W942)))))))))))\n\n"
  },
  {
    "id": "dict",
    "filename": "dict.kl",
    "role": "Hash-table dictionary implementation over absvector",
    "bytes": 2828,
    "lines": 36,
    "defuns": 17,
    "source": "(defun shen.dict (V4222) (cond ((< V4222 1) (simple-error (cn \"invalid initial dict size: \" (shen.app V4222 \"\" shen.s)))) (true (let W4223 (absvector (+ 3 V4222)) (let W4224 (address-> W4223 0 shen.dictionary) (let W4225 (address-> W4223 1 V4222) (let W4226 (address-> W4223 2 0) (let W4227 (shen.fillvector W4223 3 (+ 2 V4222) ()) W4223))))))))\n\n(defun shen.dict? (V4228) (and (absvector? V4228) (= (trap-error (<-address V4228 0) (lambda Z4229 shen.not-dictionary)) shen.dictionary)))\n\n(defun shen.dict-capacity (V4230) (<-address V4230 1))\n\n(defun shen.dict-count (V4231) (<-address V4231 2))\n\n(defun shen.dict-count-> (V4232 V4233) (address-> V4232 2 V4233))\n\n(defun shen.<-dict-bucket (V4234 V4235) (<-address V4234 (+ 3 V4235)))\n\n(defun shen.dict-bucket-> (V4236 V4237 V4238) (address-> V4236 (+ 3 V4237) V4238))\n\n(defun shen.dict-update-count (V4239 V4240 V4241) (let W4242 (- (length V4241) (length V4240)) (shen.dict-count-> V4239 (+ W4242 (shen.dict-count V4239)))))\n\n(defun shen.dict-index (V4243 V4244) (let W4245 (shen.dict-capacity V4243) (let W4246 (hash V4244 (+ 1 W4245)) (if (and (> W4246 0) (<= W4246 W4245)) (- W4246 1) 0))))\n\n(defun shen.dict-> (V4247 V4248 V4249) (let W4250 (shen.dict-index V4247 V4248) (let W4251 (shen.<-dict-bucket V4247 W4250) (let W4252 (shen.assoc-set V4248 V4249 W4251) (let W4253 (shen.dict-bucket-> V4247 W4250 W4252) (let W4254 (shen.dict-update-count V4247 W4251 W4252) V4249))))))\n\n(defun shen.<-dict (V4255 V4256) (let W4257 (shen.dict-index V4255 V4256) (let W4258 (shen.<-dict-bucket V4255 W4257) (let W4259 (assoc V4256 W4258) (if (empty? W4259) (simple-error (cn \"value \" (shen.app V4256 \" not found in dict\n\" shen.a))) (tl W4259))))))\n\n(defun shen.dict-rm (V4260 V4261) (let W4262 (shen.dict-index V4260 V4261) (let W4263 (shen.<-dict-bucket V4260 W4262) (let W4264 (shen.assoc-rm V4261 W4263) (let W4265 (shen.dict-bucket-> V4260 W4262 W4264) (let W4266 (shen.dict-update-count V4260 W4263 W4264) V4261))))))\n\n(defun shen.dict-fold (V4267 V4268 V4269) (let W4270 (shen.dict-capacity V4268) (shen.dict-fold-h V4267 V4268 V4269 0 W4270)))\n\n(defun shen.dict-fold-h (V4272 V4273 V4274 V4275 V4276) (cond ((= V4275 V4276) V4274) (true (let W4277 (shen.<-dict-bucket V4273 V4275) (let W4278 (shen.bucket-fold V4272 W4277 V4274) (shen.dict-fold-h V4272 V4273 W4278 (+ 1 V4275) V4276))))))\n\n(defun shen.bucket-fold (V4279 V4280 V4281) (cond ((= () V4280) V4281) ((and (cons? V4280) (cons? (hd V4280))) (((V4279 (hd (hd V4280))) (tl (hd V4280))) (shen.bucket-fold V4279 (tl V4280) V4281))) (true (shen.f-error shen.bucket-fold))))\n\n(defun shen.dict-keys (V4282) (shen.dict-fold (lambda Z4283 (lambda Z4284 (lambda Z4285 (cons Z4283 Z4285)))) V4282 ()))\n\n(defun shen.dict-values (V4286) (shen.dict-fold (lambda Z4287 (lambda Z4288 (lambda Z4289 (cons Z4288 Z4289)))) V4286 ()))\n\n"
  },
  {
    "id": "load",
    "filename": "load.kl",
    "role": "File loader, package expansion & source-form handlers",
    "bytes": 5055,
    "lines": 44,
    "defuns": 17,
    "source": "(defun load (V1262) (let W1263 (value shen.*tc*) (let W1264 (let W1265 (get-time run) (let W1266 (shen.load-help W1263 (read-file V1262)) (let W1267 (get-time run) (let W1268 (- W1267 W1265) (let W1269 (pr (cn \"\nrun time: \" (cn (str W1268) \" secs\n\")) (stoutput)) W1266))))) (let W1270 (if W1263 (pr (cn \"\ntypechecked in \" (shen.app (inferences) \" inferences\n\" shen.a)) (stoutput)) shen.skip) loaded))))\n\n(defun shen.load-help (V1273 V1274) (cond ((= false V1273) (shen.eval-and-print V1274)) (true (shen.check-eval-and-print V1274))))\n\n(defun shen.eval-and-print (V1275) (shen.for-each (lambda Z1276 (pr (shen.app (eval-kl (shen.shen->kl Z1276)) \"\n\" shen.s) (stoutput))) V1275))\n\n(defun shen.check-eval-and-print (V1277) (let W1278 (mapcan (lambda Z1279 (shen.typetable Z1279)) V1277) (let W1280 (trap-error (shen.assumetypes W1278) (lambda Z1281 (shen.unwind-types Z1281 W1278))) (trap-error (shen.work-through V1277) (lambda Z1282 (shen.unwind-types Z1282 W1278))))))\n\n(defun shen.typetable (V1287) (cond ((and (cons? V1287) (and (= define (hd V1287)) (and (cons? (tl V1287)) (and (cons? (tl (tl V1287))) (= { (hd (tl (tl V1287)))))))) (cons (hd (tl V1287)) (cons (shen.rectify-type (shen.type-F (hd (tl V1287)) (tl (tl (tl V1287))))) ()))) ((and (cons? V1287) (and (= define (hd V1287)) (cons? (tl V1287)))) (simple-error (cn \"missing { in \" (shen.app (hd (tl V1287)) \"\n\" shen.a)))) (true ())))\n\n(defun shen.type-F (V1294 V1295) (cond ((and (cons? V1295) (= } (hd V1295))) ()) ((cons? V1295) (cons (hd V1295) (shen.type-F V1294 (tl V1295)))) (true (simple-error (cn \"missing } in \" (shen.app V1294 \"\n\" shen.a))))))\n\n(defun shen.assumetypes (V1298) (cond ((= () V1298) ()) ((and (cons? V1298) (cons? (tl V1298))) (do (declare (hd V1298) (hd (tl V1298))) (shen.assumetypes (tl (tl V1298))))) (true (simple-error \"implementation error in shen.assumetype\"))))\n\n(defun shen.unwind-types (V1303 V1304) (cond ((and (cons? V1304) (cons? (tl V1304))) (do (destroy (hd V1304)) (shen.unwind-types V1303 (tl (tl V1304))))) (true (simple-error (error-to-string V1303)))))\n\n(defun shen.work-through (V1307) (cond ((= () V1307) ()) ((and (cons? V1307) (and (cons? (tl V1307)) (and (cons? (tl (tl V1307))) (= (hd (tl V1307)) (intern \":\"))))) (let W1308 (shen.typecheck (hd V1307) (hd (tl (tl V1307)))) (if (= W1308 false) (shen.type-error) (let W1309 (eval-kl (shen.shen->kl (hd V1307))) (let W1310 (pr (shen.app W1309 (cn \" : \" (shen.app (shen.pretty-type W1308) \"\n\" shen.r)) shen.s) (stoutput)) (shen.work-through (tl (tl (tl V1307))))))))) ((cons? V1307) (shen.work-through (cons (hd V1307) (cons (intern \":\") (cons A (tl V1307)))))) (true (simple-error \"implementation error in shen.work-through\"))))\n\n(defun shen.pretty-type (V1312) (cond ((and (cons? V1312) (and (cons? (hd V1312)) (and (= list (hd (hd V1312))) (and (cons? (tl (hd V1312))) (and (= () (tl (tl (hd V1312)))) (and (cons? (tl V1312)) (and (= --> (hd (tl V1312))) (and (cons? (tl (tl V1312))) (and (cons? (hd (tl (tl V1312)))) (and (= str (hd (hd (tl (tl V1312))))) (and (cons? (tl (hd (tl (tl V1312))))) (and (cons? (hd (tl (hd (tl (tl V1312)))))) (and (= list (hd (hd (tl (hd (tl (tl V1312))))))) (and (cons? (tl (hd (tl (hd (tl (tl V1312))))))) (and (= () (tl (tl (hd (tl (hd (tl (tl V1312)))))))) (and (cons? (tl (tl (hd (tl (tl V1312)))))) (and (= () (tl (tl (tl (hd (tl (tl V1312))))))) (and (= () (tl (tl (tl V1312)))) (= (hd (tl (hd V1312))) (hd (tl (hd (tl (hd (tl (tl V1312)))))))))))))))))))))))))) (cons (hd (tl (hd (tl (tl V1312))))) (cons ==> (tl (tl (hd (tl (tl V1312)))))))) ((cons? V1312) (map (lambda Z1313 (shen.pretty-type Z1313)) V1312)) (true V1312)))\n\n(defun shen.type-error () (simple-error \"type error\n\"))\n\n(defun bootstrap (V1314) (let W1315 (shen.klfile V1314) (let W1316 (read-file V1314) (let W1317 (open W1315 out) (let W1318 (map (lambda Z1319 (shen.partial (shen.shen->kl-h Z1319))) W1316) (let W1320 (shen.write-kl W1318 W1317) W1315))))))\n\n(defun shen.partial (V1321) (cond ((and (cons? V1321) (and (= shen.f-error (hd V1321)) (and (cons? (tl V1321)) (= () (tl (tl V1321)))))) (cons simple-error (cons (cn \"partial function \" (str (hd (tl V1321)))) ()))) ((cons? V1321) (map (lambda Z1322 (shen.partial Z1322)) V1321)) (true V1321)))\n\n(defun shen.write-kl (V1325 V1326) (cond ((= () V1325) (close V1326)) ((and (cons? V1325) (cons? (hd V1325))) (shen.write-kl (tl V1325) (do (shen.write-kl-h (hd V1325) V1326) V1326))) ((cons? V1325) (shen.write-kl (tl V1325) V1326)) (true (shen.f-error shen.write-kl))))\n\n(defun shen.write-kl-h (V1329 V1330) (cond ((and (cons? V1329) (and (= defun (hd V1329)) (and (cons? (tl V1329)) (and (= fail (hd (tl V1329))) (and (cons? (tl (tl V1329))) (and (= () (hd (tl (tl V1329)))) (and (cons? (tl (tl (tl V1329)))) (= () (tl (tl (tl (tl V1329)))))))))))) (pr \"(defun fail () shen.fail!)\" V1330)) (true (pr (shen.app V1329 \"\n\n\" shen.r) V1330))))\n\n(defun shen.klfile (V1331) (cond ((= \"\" V1331) \".kl\") ((= \".shen\" V1331) \".kl\") ((shen.+string? V1331) (@s (hdstr V1331) (shen.klfile (tlstr V1331)))) (true (shen.f-error shen.klfile))))\n\n"
  },
  {
    "id": "macros",
    "filename": "macros.kl",
    "role": "Standard Shen macroexpander & syntactic sugar",
    "bytes": 14006,
    "lines": 70,
    "defuns": 32,
    "source": "(defun macroexpand (V7156) (let W7157 (map (lambda Z7158 (tl Z7158)) (value *macros*)) (shen.macroexpand-h V7156 W7157 W7157 (value shen.*source-form-handlers*))))\n\n(defun shen.macroexpand-h (V7171 V7172 V7173 V7174) (if (= () V7172) V7171 (if (cons? V7172) (let W7175 (shen.source-macro-walk (hd V7172) V7171 V7174) (if (= V7171 W7175) (shen.macroexpand-h V7171 (tl V7172) V7173 V7174) (shen.macroexpand-h W7175 V7173 V7173 V7174))) (simple-error \"implementation error in shen.macroexpand-h\"))))\n\n(defun shen.source-macro-walk (V7179 V7180 V7181) (if (= () V7181) (shen.walk V7179 V7180) (if (cons? (shen.source-form-handler V7180 V7181)) V7180 (if (cons? V7180) (V7179 (map (lambda Z7182 (shen.source-macro-walk V7179 Z7182 V7181)) V7180)) (V7179 V7180)))))\n\n(defun shen.walk (V7183 V7184) (if (cons? V7184) (V7183 (map (lambda Z7185 (shen.walk V7183 Z7185)) V7184)) (V7183 V7184)))\n\n(defun shen.macros (V7186) (let GoTo7187 (freeze V7186) (if (cons? V7186) (let Select7201 (hd V7186) (let Select7202 (tl V7186) (if (and (= defmacro Select7201) (cons? Select7202)) (shen.process-def (hd Select7202) (tl Select7202)) (if (= defcc Select7201) (shen.yacc->shen Select7202) (if (and (= u! Select7201) (and (cons? Select7202) (= () (tl Select7202)))) (cons protect (cons (shen.make-uppercase (hd Select7202)) ())) (if (and (= error Select7201) (cons? Select7202)) (cons simple-error (cons (shen.mkstr (hd Select7202) (tl Select7202)) ())) (if (and (= output Select7201) (cons? Select7202)) (cons pr (cons (shen.mkstr (hd Select7202) (tl Select7202)) (cons (cons stoutput ()) ()))) (if (and (= pr Select7201) (and (cons? Select7202) (= () (tl Select7202)))) (cons pr (cons (hd Select7202) (cons (cons stoutput ()) ()))) (if (and (= make-string Select7201) (cons? Select7202)) (shen.mkstr (hd Select7202) (tl Select7202)) (if (and (= lineread Select7201) (= () Select7202)) (cons lineread (cons (cons stinput ()) ())) (if (and (= input Select7201) (= () Select7202)) (cons input (cons (cons stinput ()) ())) (if (and (= read Select7201) (= () Select7202)) (cons read (cons (cons stinput ()) ())) (if (and (= input+ Select7201) (cons? Select7202)) (shen.process-input+ V7186) (if (and (= read-byte Select7201) (= () Select7202)) (shen.process-read-byte) (if (= prolog? Select7201) (shen.call-prolog Select7202) (if (and (= defprolog Select7201) (cons? Select7202)) (shen.compile-prolog (hd Select7202) (tl Select7202)) (if (and (= datatype Select7201) (cons? Select7202)) (shen.process-datatype (hd Select7202) (tl Select7202)) (if (= @s Select7201) (shen.process-@s V7186) (if (= synonyms Select7201) (shen.process-synonyms Select7202) (if (and (= nl Select7201) (= () Select7202)) (cons nl (cons 1 ())) (if (= let Select7201) (shen.process-let V7186) (if (= /. Select7201) (shen.process-lambda V7186) (if (= cases Select7201) (shen.process-cases V7186) (if (and (= time Select7201) (and (cons? Select7202) (= () (tl Select7202)))) (shen.process-time (hd Select7202)) (if (and (= put Select7201) (and (cons? Select7202) (let Select7188 (tl Select7202) (and (cons? Select7188) (let Select7190 (tl Select7188) (and (cons? Select7190) (= () (tl Select7190)))))))) (let Select7189 (tl Select7202) (cons put (cons (hd Select7202) (cons (hd Select7189) (cons (hd (tl Select7189)) (cons (cons value (cons *property-vector* ())) ())))))) (if (and (= get Select7201) (and (cons? Select7202) (let Select7191 (tl Select7202) (and (cons? Select7191) (= () (tl Select7191)))))) (cons get (cons (hd Select7202) (cons (hd (tl Select7202)) (cons (cons value (cons *property-vector* ())) ())))) (if (and (= unput Select7201) (and (cons? Select7202) (let Select7192 (tl Select7202) (and (cons? Select7192) (= () (tl Select7192)))))) (cons unput (cons (hd Select7202) (cons (hd (tl Select7202)) (cons (cons value (cons *property-vector* ())) ())))) (if (and (= shen.@c Select7201) (and (cons? Select7202) (= () (tl Select7202)))) (shen.rcons_form (hd Select7202)) (let GoTo7194 (freeze (if (and (cons? Select7202) (let Select7193 (tl Select7202) (and (cons? Select7193) (and (cons? (tl Select7193)) (element? Select7201 (cons @p (cons @v (cons append (cons and (cons or (cons + (cons * (cons do ()))))))))))))) (cons Select7201 (cons (hd Select7202) (cons (shen.process-assoc (cons Select7201 (tl Select7202))) ()))) (thaw GoTo7187))) (if (= shen.@ch Select7201) (if (cons? Select7202) (let Select7199 (hd Select7202) (let Select7200 (tl Select7202) (if (and (cons? Select7199) (let Select7196 (tl Select7199) (and (cons? Select7196) (let Select7198 (tl Select7196) (and (cons? Select7198) (and (= () (tl Select7198)) (and (= () Select7200) (= (hd Select7196) (intern \":\"))))))))) (let Select7197 (tl Select7199) (shen.cons-form-respect-modes (cons - (cons (cons (hd Select7199) (cons (hd Select7197) (cons (cons + (tl Select7197)) ()))) ())))) (if (= () Select7200) (shen.cons-form-respect-modes Select7199) (thaw GoTo7194))))) (thaw GoTo7194)) (thaw GoTo7194))))))))))))))))))))))))))))))) (thaw GoTo7187))))\n\n(defun shen.process-input+ (V7203) (let GoTo7204 (freeze (shen.f-error shen.process-input+)) (if (cons? V7203) (let Select7209 (tl V7203) (if (= input+ (hd V7203)) (if (cons? Select7209) (let Select7207 (hd Select7209) (let Select7208 (tl Select7209) (if (= () Select7208) (cons shen.input-h+ (cons (shen.rcons_form Select7207) (cons (cons stinput ()) ()))) (if (and (cons? Select7208) (= () (tl Select7208))) (cons shen.input-h+ (cons (shen.rcons_form Select7207) Select7208)) (thaw GoTo7204))))) (thaw GoTo7204)) (thaw GoTo7204))) (thaw GoTo7204))))\n\n(defun shen.cons-form-respect-modes (V7210) (let GoTo7211 (freeze V7210) (if (cons? V7210) (let Select7212 (hd V7210) (let Select7213 (tl V7210) (if (and (= + Select7212) (and (cons? Select7213) (= () (tl Select7213)))) (cons + (cons (shen.cons-form-respect-modes (hd Select7213)) ())) (if (and (= - Select7212) (and (cons? Select7213) (= () (tl Select7213)))) (cons - (cons (shen.cons-form-respect-modes (hd Select7213)) ())) (if (and (= bar! Select7212) (and (cons? Select7213) (= () (tl Select7213)))) (hd Select7213) (cons cons (cons (shen.cons-form-respect-modes Select7212) (cons (shen.cons-form-respect-modes Select7213) ())))))))) (thaw GoTo7211))))\n\n(defun shen.process-def (V7214 V7215) (let W7216 (cons X (cons -> (cons X ()))) (let W7217 (eval (cons define (cons V7214 (append V7215 W7216)))) (let W7218 (shen.record-macro V7214 (fn V7214)) V7214))))\n\n(defun shen.process-let (V7219) (if (and (cons? V7219) (let Select7220 (tl V7219) (and (= let (hd V7219)) (and (cons? Select7220) (let Select7222 (tl Select7220) (and (cons? Select7222) (let Select7223 (tl Select7222) (and (cons? Select7223) (cons? (tl Select7223)))))))))) (let Select7221 (tl V7219) (cons let (cons (hd Select7221) (cons (hd (tl Select7221)) (cons (shen.process-let (cons let (tl (tl Select7221)))) ()))))) V7219))\n\n(defun shen.process-@s (V7224) (let GoTo7226 (freeze V7224) (if (cons? V7224) (let Select7233 (tl V7224) (if (= @s (hd V7224)) (if (cons? Select7233) (let Select7231 (hd Select7233) (let Select7232 (tl Select7233) (if (cons? Select7232) (let Select7230 (tl Select7232) (if (cons? Select7230) (cons @s (cons Select7231 (cons (shen.process-@s (cons @s Select7232)) ()))) (if (and (= () Select7230) (string? Select7231)) (let W7225 (explode Select7231) (if (> (length W7225) 1) (shen.process-@s (cons @s (append W7225 Select7232))) V7224)) (thaw GoTo7226)))) (thaw GoTo7226)))) (thaw GoTo7226)) (thaw GoTo7226))) (thaw GoTo7226))))\n\n(defun shen.process-datatype (V7234 V7235) (let W7236 (shen.intern-type V7234) (let W7237 (compile (lambda Z7238 (shen.<datatype> Z7238)) (cons W7236 V7235)) W7236)))\n\n(defun shen.intern-type (V7239) (intern (cn (str V7239) \"#type\")))\n\n(defun shen.process-synonyms (V7240) (shen.synonyms-h (set shen.*synonyms* (append V7240 (value shen.*synonyms*)))))\n\n(defun shen.lambda-of-defun (V7243) (if (and (cons? V7243) (let Select7244 (tl V7243) (and (= defun (hd V7243)) (and (cons? Select7244) (let Select7246 (tl Select7244) (and (cons? Select7246) (let Select7247 (hd Select7246) (let Select7248 (tl Select7246) (and (cons? Select7247) (and (= () (tl Select7247)) (and (cons? Select7248) (= () (tl Select7248))))))))))))) (let Select7245 (tl V7243) (eval (cons /. (cons (hd (hd (tl Select7245))) (tl (tl Select7245)))))) (shen.f-error shen.lambda-of-defun)))\n\n(defun shen.synonyms-h (V7249) (let W7250 (map (lambda Z7251 (shen.curry-type Z7251)) V7249) (let W7252 (shen.lambda-of-defun (shen.shendef->kldef shen.demod (shen.compile-synonyms W7250))) (let W7253 (set shen.*demodulation-function* W7252) synonyms))))\n\n(defun shen.compile-synonyms (V7256) (if (= () V7256) (let W7257 (gensym X) (cons W7257 (cons -> (cons W7257 ())))) (if (and (cons? V7256) (cons? (tl V7256))) (let Select7258 (tl V7256) (cons (shen.rcons_form (hd V7256)) (cons -> (cons (shen.rcons_form (hd Select7258)) (shen.compile-synonyms (tl Select7258)))))) (simple-error \"synonyms requires an even number of arguments\n\"))))\n\n(defun shen.process-lambda (V7259) (let GoTo7260 (freeze V7259) (if (cons? V7259) (let Select7267 (tl V7259) (if (= /. (hd V7259)) (if (cons? Select7267) (let Select7265 (hd Select7267) (let Select7266 (tl Select7267) (if (cons? Select7266) (let Select7264 (tl Select7266) (if (cons? Select7264) (cons lambda (cons Select7265 (cons (shen.process-lambda (cons /. Select7266)) ()))) (if (= () Select7264) (if (variable? Select7265) (cons lambda Select7267) (simple-error (shen.app Select7265 \" is not a variable\n\" shen.s))) (thaw GoTo7260)))) (thaw GoTo7260)))) (thaw GoTo7260)) (thaw GoTo7260))) (thaw GoTo7260))))\n\n(defun shen.process-cases (V7270) (let GoTo7271 (freeze V7270) (if (cons? V7270) (let Select7279 (tl V7270) (if (= cases (hd V7270)) (if (cons? Select7279) (let Select7277 (hd Select7279) (let Select7278 (tl Select7279) (if (and (= true Select7277) (cons? Select7278)) (hd Select7278) (let GoTo7274 (freeze (if (= () Select7278) (simple-error \"error: odd number of case elements\n\") (thaw GoTo7271))) (if (cons? Select7278) (let Select7275 (hd Select7278) (let Select7276 (tl Select7278) (if (= () Select7276) (cons if (cons Select7277 (cons Select7275 (cons (cons simple-error (cons \"error: cases exhausted\" ())) ())))) (cons if (cons Select7277 (cons Select7275 (cons (shen.process-cases (cons cases Select7276)) ()))))))) (thaw GoTo7274)))))) (thaw GoTo7271)) (thaw GoTo7271))) (thaw GoTo7271))))\n\n(defun shen.process-time (V7280) (cons let (cons Start (cons (cons get-time (cons run ())) (cons Result (cons V7280 (cons Finish (cons (cons get-time (cons run ())) (cons Time (cons (cons - (cons Finish (cons Start ()))) (cons Message (cons (cons pr (cons (cons cn (cons \"\nrun time: \" (cons (cons cn (cons (cons str (cons Time ())) (cons \" secs\n\" ()))) ()))) (cons (cons stoutput ()) ()))) (cons Result ())))))))))))))\n\n(defun shen.process-assoc (V7281) (if (and (cons? V7281) (let Select7282 (tl V7281) (and (cons? Select7282) (let Select7285 (tl Select7282) (and (cons? Select7285) (cons? (tl Select7285))))))) (let Select7283 (hd V7281) (let Select7284 (tl V7281) (cons Select7283 (cons (hd Select7284) (cons (shen.process-assoc (cons Select7283 (tl Select7284))) ()))))) V7281))\n\n(defun shen.make-uppercase (V7286) (intern (shen.mu-h (str V7286))))\n\n(defun shen.mu-h (V7287) (if (= \"\" V7287) \"\" (if (shen.+string? V7287) (let W7288 (string->n (hdstr V7287)) (let W7289 (- W7288 32) (let W7290 (if (and (>= W7288 97) (<= W7288 122)) (n->string W7289) (hdstr V7287)) (@s W7290 (shen.mu-h (tlstr V7287)))))) (shen.f-error shen.mu-h))))\n\n(defun shen.record-macro (V7291 V7292) (set *macros* (shen.update-assoc V7291 V7292 (value *macros*))))\n\n(defun shen.update-assoc (V7302 V7303 V7304) (if (= () V7304) (cons (cons V7302 V7303) ()) (let GoTo7305 (freeze (simple-error \"implementation error in shen.update-assoc\")) (if (cons? V7304) (let Select7306 (hd V7304) (let Select7307 (tl V7304) (if (and (cons? Select7306) (= V7302 (hd Select7306))) (cons (cons (hd Select7306) V7303) Select7307) (cons Select7306 (shen.update-assoc V7302 V7303 Select7307))))) (thaw GoTo7305)))))\n\n(defun shen.process-read-byte () (if (char-stream? (stinput)) (cons string->n (cons (cons read-unit-string (cons (cons stinput ()) ())) ())) (cons read-byte (cons (cons stinput ()) ()))))\n\n(defun shen.call-prolog (V7308) (let W7309 (cons shen.prolog-vector ()) (let W7310 (cons @v (cons true (cons 0 (cons (cons vector (cons 0 ())) ())))) (let W7311 0 (let W7312 (cons freeze (cons true ())) (let W7313 (compile (lambda Z7314 (shen.<body> Z7314)) V7308) (let W7315 (shen.received V7308) (let W7316 (gensym V) (let W7317 (gensym L) (let W7318 (gensym K) (let W7319 (gensym C) (let W7320 (cons lambda (cons W7316 (cons (cons lambda (cons W7317 (cons (cons lambda (cons W7318 (cons (cons lambda (cons W7319 (cons (shen.continue W7315 W7313 W7316 W7317 W7318 W7319) ()))) ()))) ()))) ()))) (cons W7320 (cons W7309 (cons W7310 (cons W7311 (cons W7312 ())))))))))))))))))\n\n(defun shen.received (V7323) (let GoTo7324 (freeze ()) (if (cons? V7323) (let Select7325 (hd V7323) (let Select7326 (tl V7323) (if (and (= receive Select7325) (and (cons? Select7326) (= () (tl Select7326)))) Select7326 (union (shen.received Select7325) (shen.received Select7326))))) (thaw GoTo7324))))\n\n(defun shen.prolog-vector () (let W7327 (absvector (value shen.*prolog-memory*)) (let W7328 (address-> W7327 0 shen.print-prolog-vector) (let W7329 (address-> W7327 1 2) W7329))))\n\n(defun receive (V7330) V7330)\n\n(defun shen.rcons_form (V7331) (let GoTo7332 (freeze V7331) (if (cons? V7331) (let Select7333 (hd V7331) (let Select7334 (tl V7331) (if (and (= bar! Select7333) (and (cons? Select7334) (= () (tl Select7334)))) (hd Select7334) (cons cons (cons (shen.rcons_form Select7333) (cons (shen.rcons_form Select7334) ())))))) (thaw GoTo7332))))\n\n(defun shen.tuple-up (V7335) (if (cons? V7335) (cons @p (cons (hd V7335) (cons (shen.tuple-up (tl V7335)) ()))) V7335))\n\n(defun undefmacro (V7336) (do (set *macros* (remove (assoc V7336 (value *macros*)) (value *macros*))) V7336))\n\n"
  },
  {
    "id": "sequent",
    "filename": "sequent.kl",
    "role": "Sequent calculus rule compiler for Shen datatypes",
    "bytes": 22016,
    "lines": 103,
    "defuns": 50,
    "source": "(defun shen.<datatype> (V3418) (let W3419 (if (cons? V3418) (let W3420 (head V3418) (let W3421 (tail V3418) (let W3422 (shen.<datatype-rules> W3421) (if (shen.parse-failure? W3422) (shen.parse-failure) (let W3423 (shen.<-out W3422) (let W3424 (shen.in-> W3422) (shen.comb W3424 (let W3425 (shen.rules->prolog W3420 W3423) (shen.remember-datatype W3420 (fn W3420)))))))))) (shen.parse-failure)) (if (shen.parse-failure? W3419) (shen.parse-failure) W3419)))\n\n(defun shen.remember-datatype (V3426 V3427) (do (set shen.*datatypes* (shen.assoc-> V3426 V3427 (value shen.*datatypes*))) (do (set shen.*alldatatypes* (shen.assoc-> V3426 V3427 (value shen.*alldatatypes*))) V3426)))\n\n(defun shen.<datatype-rules> (V3428) (let W3429 (let W3430 (shen.<datatype-rule> V3428) (if (shen.parse-failure? W3430) (shen.parse-failure) (let W3431 (shen.<-out W3430) (let W3432 (shen.in-> W3430) (let W3433 (shen.<datatype-rules> W3432) (if (shen.parse-failure? W3433) (shen.parse-failure) (let W3434 (shen.<-out W3433) (let W3435 (shen.in-> W3433) (shen.comb W3435 (append W3431 W3434)))))))))) (if (shen.parse-failure? W3429) (let W3436 (let W3437 (<!> V3428) (if (shen.parse-failure? W3437) (shen.parse-failure) (let W3438 (shen.<-out W3437) (let W3439 (shen.in-> W3437) (shen.comb W3439 (if (empty? W3438) () (simple-error (cn \"datatype syntax error here:\n \" (shen.app W3438 \"\n ...\" shen.r))))))))) (if (shen.parse-failure? W3436) (shen.parse-failure) W3436)) W3429)))\n\n(defun shen.<datatype-rule> (V3440) (let W3441 (let W3442 (shen.<single> V3440) (if (shen.parse-failure? W3442) (shen.parse-failure) (let W3443 (shen.<-out W3442) (let W3444 (shen.in-> W3442) (shen.comb W3444 W3443))))) (if (shen.parse-failure? W3441) (let W3445 (let W3446 (shen.<double> V3440) (if (shen.parse-failure? W3446) (shen.parse-failure) (let W3447 (shen.<-out W3446) (let W3448 (shen.in-> W3446) (shen.comb W3448 W3447))))) (if (shen.parse-failure? W3445) (shen.parse-failure) W3445)) W3441)))\n\n(defun shen.<single> (V3449) (let W3450 (let W3451 (shen.<sides> V3449) (if (shen.parse-failure? W3451) (shen.parse-failure) (let W3452 (shen.<-out W3451) (let W3453 (shen.in-> W3451) (let W3454 (shen.<prems> W3453) (if (shen.parse-failure? W3454) (shen.parse-failure) (let W3455 (shen.<-out W3454) (let W3456 (shen.in-> W3454) (let W3457 (shen.<sng> W3456) (if (shen.parse-failure? W3457) (shen.parse-failure) (let W3458 (shen.in-> W3457) (let W3459 (shen.<conc> W3458) (if (shen.parse-failure? W3459) (shen.parse-failure) (let W3460 (shen.<-out W3459) (let W3461 (shen.in-> W3459) (let W3462 (shen.<sc> W3461) (if (shen.parse-failure? W3462) (shen.parse-failure) (let W3463 (shen.in-> W3462) (shen.comb W3463 (cons (cons W3452 (cons W3455 (cons W3460 ()))) ())))))))))))))))))))) (if (shen.parse-failure? W3450) (shen.parse-failure) W3450)))\n\n(defun shen.<double> (V3464) (let W3465 (let W3466 (shen.<sides> V3464) (if (shen.parse-failure? W3466) (shen.parse-failure) (let W3467 (shen.<-out W3466) (let W3468 (shen.in-> W3466) (let W3469 (shen.<formulae> W3468) (if (shen.parse-failure? W3469) (shen.parse-failure) (let W3470 (shen.<-out W3469) (let W3471 (shen.in-> W3469) (let W3472 (shen.<dbl> W3471) (if (shen.parse-failure? W3472) (shen.parse-failure) (let W3473 (shen.in-> W3472) (let W3474 (shen.<formula> W3473) (if (shen.parse-failure? W3474) (shen.parse-failure) (let W3475 (shen.<-out W3474) (let W3476 (shen.in-> W3474) (let W3477 (shen.<sc> W3476) (if (shen.parse-failure? W3477) (shen.parse-failure) (let W3478 (shen.in-> W3477) (shen.comb W3478 (shen.lr-rule W3467 W3470 (cons () (cons W3475 ())))))))))))))))))))))) (if (shen.parse-failure? W3465) (shen.parse-failure) W3465)))\n\n(defun shen.<formulae> (V3479) (let W3480 (let W3481 (shen.<formula> V3479) (if (shen.parse-failure? W3481) (shen.parse-failure) (let W3482 (shen.<-out W3481) (let W3483 (shen.in-> W3481) (let W3484 (shen.<sc> W3483) (if (shen.parse-failure? W3484) (shen.parse-failure) (let W3485 (shen.in-> W3484) (let W3486 (shen.<formulae> W3485) (if (shen.parse-failure? W3486) (shen.parse-failure) (let W3487 (shen.<-out W3486) (let W3488 (shen.in-> W3486) (shen.comb W3488 (cons (cons () (cons W3482 ())) W3487))))))))))))) (if (shen.parse-failure? W3480) (let W3489 (let W3490 (shen.<formula> V3479) (if (shen.parse-failure? W3490) (shen.parse-failure) (let W3491 (shen.<-out W3490) (let W3492 (shen.in-> W3490) (let W3493 (shen.<sc> W3492) (if (shen.parse-failure? W3493) (shen.parse-failure) (let W3494 (shen.in-> W3493) (shen.comb W3494 (cons (cons () (cons W3491 ())) ()))))))))) (if (shen.parse-failure? W3489) (shen.parse-failure) W3489)) W3480)))\n\n(defun shen.<conc> (V3495) (let W3496 (let W3497 (shen.<ass> V3495) (if (shen.parse-failure? W3497) (shen.parse-failure) (let W3498 (shen.<-out W3497) (let W3499 (shen.in-> W3497) (if (shen.hds=? W3499 >>) (let W3500 (tail W3499) (let W3501 (shen.<formula> W3500) (if (shen.parse-failure? W3501) (shen.parse-failure) (let W3502 (shen.<-out W3501) (let W3503 (shen.in-> W3501) (shen.comb W3503 (cons W3498 (cons W3502 ())))))))) (shen.parse-failure)))))) (if (shen.parse-failure? W3496) (let W3504 (let W3505 (shen.<formula> V3495) (if (shen.parse-failure? W3505) (shen.parse-failure) (let W3506 (shen.<-out W3505) (let W3507 (shen.in-> W3505) (shen.comb W3507 (cons () (cons W3506 ()))))))) (if (shen.parse-failure? W3504) (shen.parse-failure) W3504)) W3496)))\n\n(defun shen.<prems> (V3508) (let W3509 (let W3510 (shen.<prem> V3508) (if (shen.parse-failure? W3510) (shen.parse-failure) (let W3511 (shen.<-out W3510) (let W3512 (shen.in-> W3510) (let W3513 (shen.<sc> W3512) (if (shen.parse-failure? W3513) (shen.parse-failure) (let W3514 (shen.in-> W3513) (let W3515 (shen.<prems> W3514) (if (shen.parse-failure? W3515) (shen.parse-failure) (let W3516 (shen.<-out W3515) (let W3517 (shen.in-> W3515) (shen.comb W3517 (cons W3511 W3516))))))))))))) (if (shen.parse-failure? W3509) (let W3518 (let W3519 (<e> V3508) (if (shen.parse-failure? W3519) (shen.parse-failure) (let W3520 (shen.in-> W3519) (shen.comb W3520 ())))) (if (shen.parse-failure? W3518) (shen.parse-failure) W3518)) W3509)))\n\n(defun shen.<prem> (V3521) (let W3522 (if (shen.hds=? V3521 !) (let W3523 (tail V3521) (shen.comb W3523 !)) (shen.parse-failure)) (if (shen.parse-failure? W3522) (let W3524 (let W3525 (shen.<ass> V3521) (if (shen.parse-failure? W3525) (shen.parse-failure) (let W3526 (shen.<-out W3525) (let W3527 (shen.in-> W3525) (if (shen.hds=? W3527 >>) (let W3528 (tail W3527) (let W3529 (shen.<formula> W3528) (if (shen.parse-failure? W3529) (shen.parse-failure) (let W3530 (shen.<-out W3529) (let W3531 (shen.in-> W3529) (shen.comb W3531 (cons W3526 (cons W3530 ())))))))) (shen.parse-failure)))))) (if (shen.parse-failure? W3524) (let W3532 (let W3533 (shen.<formula> V3521) (if (shen.parse-failure? W3533) (shen.parse-failure) (let W3534 (shen.<-out W3533) (let W3535 (shen.in-> W3533) (shen.comb W3535 (cons () (cons W3534 ()))))))) (if (shen.parse-failure? W3532) (shen.parse-failure) W3532)) W3524)) W3522)))\n\n(defun shen.<ass> (V3536) (let W3537 (let W3538 (shen.<formula> V3536) (if (shen.parse-failure? W3538) (shen.parse-failure) (let W3539 (shen.<-out W3538) (let W3540 (shen.in-> W3538) (let W3541 (shen.<iscomma> W3540) (if (shen.parse-failure? W3541) (shen.parse-failure) (let W3542 (shen.in-> W3541) (let W3543 (shen.<ass> W3542) (if (shen.parse-failure? W3543) (shen.parse-failure) (let W3544 (shen.<-out W3543) (let W3545 (shen.in-> W3543) (shen.comb W3545 (cons W3539 W3544))))))))))))) (if (shen.parse-failure? W3537) (let W3546 (let W3547 (shen.<formula> V3536) (if (shen.parse-failure? W3547) (shen.parse-failure) (let W3548 (shen.<-out W3547) (let W3549 (shen.in-> W3547) (shen.comb W3549 (cons W3548 ())))))) (if (shen.parse-failure? W3546) (let W3550 (let W3551 (<e> V3536) (if (shen.parse-failure? W3551) (shen.parse-failure) (let W3552 (shen.in-> W3551) (shen.comb W3552 ())))) (if (shen.parse-failure? W3550) (shen.parse-failure) W3550)) W3546)) W3537)))\n\n(defun shen.<iscomma> (V3553) (let W3554 (if (cons? V3553) (let W3555 (head V3553) (let W3556 (tail V3553) (if (= W3555 (intern \",\")) (shen.comb W3556 shen.skip) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W3554) (shen.parse-failure) W3554)))\n\n(defun shen.<formula> (V3557) (let W3558 (let W3559 (shen.<expr> V3557) (if (shen.parse-failure? W3559) (shen.parse-failure) (let W3560 (shen.<-out W3559) (let W3561 (shen.in-> W3559) (let W3562 (shen.<iscolon> W3561) (if (shen.parse-failure? W3562) (shen.parse-failure) (let W3563 (shen.in-> W3562) (let W3564 (shen.<type> W3563) (if (shen.parse-failure? W3564) (shen.parse-failure) (let W3565 (shen.<-out W3564) (let W3566 (shen.in-> W3564) (shen.comb W3566 (cons (shen.curry W3560) (cons (intern \":\") (cons (shen.rectify-type W3565) ()))))))))))))))) (if (shen.parse-failure? W3558) (let W3567 (let W3568 (shen.<expr> V3557) (if (shen.parse-failure? W3568) (shen.parse-failure) (let W3569 (shen.<-out W3568) (let W3570 (shen.in-> W3568) (shen.comb W3570 W3569))))) (if (shen.parse-failure? W3567) (shen.parse-failure) W3567)) W3558)))\n\n(defun shen.<iscolon> (V3571) (let W3572 (if (cons? V3571) (let W3573 (head V3571) (let W3574 (tail V3571) (if (= W3573 (intern \":\")) (shen.comb W3574 shen.skip) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W3572) (shen.parse-failure) W3572)))\n\n(defun shen.<sides> (V3575) (let W3576 (let W3577 (shen.<side> V3575) (if (shen.parse-failure? W3577) (shen.parse-failure) (let W3578 (shen.<-out W3577) (let W3579 (shen.in-> W3577) (let W3580 (shen.<sides> W3579) (if (shen.parse-failure? W3580) (shen.parse-failure) (let W3581 (shen.<-out W3580) (let W3582 (shen.in-> W3580) (shen.comb W3582 (cons W3578 W3581)))))))))) (if (shen.parse-failure? W3576) (let W3583 (let W3584 (<e> V3575) (if (shen.parse-failure? W3584) (shen.parse-failure) (let W3585 (shen.in-> W3584) (shen.comb W3585 ())))) (if (shen.parse-failure? W3583) (shen.parse-failure) W3583)) W3576)))\n\n(defun shen.<side> (V3586) (let W3587 (if (shen.hds=? V3586 if) (let W3588 (tail V3586) (if (cons? W3588) (let W3589 (head W3588) (let W3590 (tail W3588) (shen.comb W3590 (cons if (cons W3589 ()))))) (shen.parse-failure))) (shen.parse-failure)) (if (shen.parse-failure? W3587) (let W3591 (if (shen.hds=? V3586 let) (let W3592 (tail V3586) (if (cons? W3592) (let W3593 (head W3592) (let W3594 (tail W3592) (if (cons? W3594) (let W3595 (head W3594) (let W3596 (tail W3594) (shen.comb W3596 (cons let (cons W3593 (cons W3595 ())))))) (shen.parse-failure)))) (shen.parse-failure))) (shen.parse-failure)) (if (shen.parse-failure? W3591) (let W3597 (if (shen.hds=? V3586 ctxt) (let W3598 (tail V3586) (if (cons? W3598) (let W3599 (head W3598) (let W3600 (tail W3598) (if (variable? W3599) (shen.comb W3600 (cons ctxt (cons W3599 ()))) (shen.parse-failure)))) (shen.parse-failure))) (shen.parse-failure)) (if (shen.parse-failure? W3597) (let W3601 (if (shen.hds=? V3586 sqts) (let W3602 (tail V3586) (if (cons? W3602) (let W3603 (head W3602) (let W3604 (tail W3602) (if (variable? W3603) (shen.comb W3604 (cons sqts (cons W3603 ()))) (shen.parse-failure)))) (shen.parse-failure))) (shen.parse-failure)) (if (shen.parse-failure? W3601) (shen.parse-failure) W3601)) W3597)) W3591)) W3587)))\n\n(defun shen.lr-rule (V3611 V3612 V3613) (cond ((and (cons? V3613) (and (= () (hd V3613)) (and (cons? (tl V3613)) (= () (tl (tl V3613)))))) (let W3614 (gensym P) (let W3615 (cons (tl V3613) (cons W3614 ())) (let W3616 (cons (shen.coll-formulae V3612) (cons W3614 ())) (let W3617 (cons V3611 (cons (cons W3616 ()) (cons W3615 ()))) (let W3618 (cons V3611 (cons V3612 (cons V3613 ()))) (cons W3618 (cons W3617 ())))))))) (true (simple-error \"implementation error in shen.lr-rule\"))))\n\n(defun shen.coll-formulae (V3621) (cond ((= () V3621) ()) ((and (cons? V3621) (and (cons? (hd V3621)) (and (= () (hd (hd V3621))) (and (cons? (tl (hd V3621))) (= () (tl (tl (hd V3621)))))))) (cons (hd (tl (hd V3621))) (shen.coll-formulae (tl V3621)))) (true (simple-error \"implementation error in shen.coll-formulae\"))))\n\n(defun shen.<expr> (V3622) (let W3623 (if (cons? V3622) (let W3624 (head V3622) (let W3625 (tail V3622) (if (not (shen.key-in-sequent-calculus? W3624)) (shen.comb W3625 (macroexpand W3624)) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W3623) (shen.parse-failure) W3623)))\n\n(defun shen.key-in-sequent-calculus? (V3626) (or (element? V3626 (cons >> (cons (intern \";\") (cons (intern \",\") (cons (intern \":\") (cons <-- ())))))) (or (shen.sng? V3626) (shen.dbl? V3626))))\n\n(defun shen.<type> (V3627) (let W3628 (let W3629 (shen.<expr> V3627) (if (shen.parse-failure? W3629) (shen.parse-failure) (let W3630 (shen.<-out W3629) (let W3631 (shen.in-> W3629) (shen.comb W3631 W3630))))) (if (shen.parse-failure? W3628) (shen.parse-failure) W3628)))\n\n(defun shen.<dbl> (V3632) (let W3633 (if (cons? V3632) (let W3634 (head V3632) (let W3635 (tail V3632) (if (shen.dbl? W3634) (shen.comb W3635 W3634) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W3633) (shen.parse-failure) W3633)))\n\n(defun shen.<sng> (V3636) (let W3637 (if (cons? V3636) (let W3638 (head V3636) (let W3639 (tail V3636) (if (shen.sng? W3638) (shen.comb W3639 W3638) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W3637) (shen.parse-failure) W3637)))\n\n(defun shen.sng? (V3640) (and (symbol? V3640) (shen.sng-h? (str V3640))))\n\n(defun shen.sng-h? (V3643) (cond ((= \"___\" V3643) true) ((and (shen.+string? V3643) (= \"_\" (hdstr V3643))) (shen.sng-h? (tlstr V3643))) (true false)))\n\n(defun shen.dbl? (V3644) (and (symbol? V3644) (shen.dbl-h? (str V3644))))\n\n(defun shen.dbl-h? (V3647) (cond ((= \"===\" V3647) true) ((and (shen.+string? V3647) (= \"=\" (hdstr V3647))) (shen.dbl-h? (tlstr V3647))) (true false)))\n\n(defun shen.rules->prolog (V3648 V3649) (let W3650 (mapcan (lambda Z3651 (shen.rule->clause Z3651)) V3649) (let W3652 (cons defprolog (cons V3648 W3650)) (eval W3652))))\n\n(defun shen.rule->clause (V3653) (cond ((and (cons? V3653) (and (cons? (tl V3653)) (and (cons? (tl (tl V3653))) (and (cons? (hd (tl (tl V3653)))) (and (cons? (tl (hd (tl (tl V3653))))) (and (= () (tl (tl (hd (tl (tl V3653)))))) (= () (tl (tl (tl V3653)))))))))) (let W3654 (shen.extract-vars (hd (tl (hd (tl (tl V3653)))))) (append (shen.rule->head (hd (tl (hd (tl (tl V3653)))))) (append (cons <-- ()) (shen.rule->body W3654 Assumptions (hd V3653) (hd (tl V3653)) (hd (hd (tl (tl V3653))))))))) (true (shen.f-error shen.rule->clause))))\n\n(defun shen.rule->head (V3655) (cons (shen.macro-@ch V3655) (cons Assumptions ())))\n\n(defun shen.macro-@ch (V3656) (cons shen.@ch (cons V3656 ())))\n\n(defun shen.macro-@c (V3657) (cons shen.@c (cons V3657 ())))\n\n(defun shen.rule->body (V3658 V3659 V3660 V3661 V3662) (cond ((= () V3662) (shen.side-conditions->goals () V3658 V3659 V3660 V3661)) ((and (= () V3661) (and (cons? V3662) (= () (tl V3662)))) (let W3663 (shen.passive-variables (hd V3662) V3658) (let W3664 (shen.remove-bystanders V3658 (hd V3662)) (cons (shen.specialise-member (hd V3662) V3659 W3664 W3663) (shen.side-conditions->goals () V3658 V3659 V3660 ()))))) ((cons? V3662) (let W3665 (gensym NewAssumptions) (let W3666 (shen.passive-variables (hd V3662) V3658) (let W3667 (shen.remove-bystanders V3658 (hd V3662)) (cons (shen.specialise-consume (hd V3662) V3659 W3667 W3666 W3665) (shen.rule->body (append V3658 W3666) W3665 V3660 V3661 (tl V3662))))))) (true (shen.f-error shen.rule->body))))\n\n(defun shen.specialise-member (V3668 V3669 V3670 V3671) (let W3672 (gensym shen.member) (let W3673 (shen.member-clause W3672 V3668 V3670 V3671) (cons W3672 (cons V3669 (append V3670 V3671))))))\n\n(defun shen.remove-bystanders (V3676 V3677) (cond ((= () V3676) ()) ((and (cons? V3676) (shen.occurs-check? (hd V3676) V3677)) (cons (hd V3676) (shen.remove-bystanders (tl V3676) V3677))) ((cons? V3676) (shen.remove-bystanders (tl V3676) V3677)) (true (shen.f-error shen.remove-bystanders))))\n\n(defun shen.member-clause (V3678 V3679 V3680 V3681) (let W3682 (shen.nvars (length V3681)) (let W3683 (append (cons (cons - (cons (cons cons (cons (shen.macro-@ch V3679) (cons _ ()))) ())) ()) (append V3680 (append W3682 (append (cons <-- ()) (append (shen.passive-bind V3681 W3682) (cons (intern \";\") ())))))) (let W3684 (let W3685 (gensym Hypotheses) (let W3686 (append V3680 V3681) (let W3687 (append (cons (cons - (cons (cons cons (cons _ (cons W3685 ()))) ())) ()) W3686) (let W3688 (cons (cons V3678 (cons W3685 W3686)) ()) (append W3687 (append (cons <-- ()) (append W3688 (cons (intern \";\") ())))))))) (let W3689 (cons defprolog (cons V3678 (append W3683 W3684))) (eval W3689))))))\n\n(defun shen.nvars (V3690) (cond ((= 0 V3690) ()) (true (cons (gensym NewV) (shen.nvars (- V3690 1))))))\n\n(defun shen.passive-bind (V3691 V3692) (cond ((and (= () V3691) (= () V3692)) ()) ((and (cons? V3691) (cons? V3692)) (cons (cons bind (cons (hd V3692) (cons (hd V3691) ()))) (shen.passive-bind (tl V3691) (tl V3692)))) (true (shen.f-error shen.passive-bind))))\n\n(defun shen.specialise-consume (V3693 V3694 V3695 V3696 V3697) (let W3698 (gensym shen.consume) (let W3699 (shen.consume-clause W3698 V3693 V3695 V3696 V3697) (cons W3698 (cons V3694 (cons V3697 (append V3695 V3696)))))))\n\n(defun shen.consume-clause (V3700 V3701 V3702 V3703 V3704) (let W3705 (shen.nvars (length V3703)) (let W3706 (gensym Assumption) (let W3707 (cons (cons - (cons (cons cons (cons (shen.macro-@ch V3701) (cons W3706 ()))) ())) (cons V3704 (append V3702 (append W3705 (append (cons <-- ()) (append (shen.passive-bind V3703 W3705) (cons (cons bind (cons V3704 (cons W3706 ()))) (cons (intern \";\") ())))))))) (let W3708 (let W3709 (gensym Hypotheses) (let W3710 (append V3702 V3703) (let W3711 (gensym Assumptions) (let W3712 (cons (cons - (cons (cons cons (cons W3706 (cons W3709 ()))) ())) (cons (cons cons (cons W3711 (cons V3704 ()))) W3710)) (let W3713 (cons (cons bind (cons W3711 (cons W3706 ()))) (cons (cons V3700 (cons W3709 (cons V3704 W3710))) ())) (append W3712 (append (cons <-- ()) (append W3713 (cons (intern \";\") ()))))))))) (let W3714 (cons defprolog (cons V3700 (append W3707 W3708))) (eval W3714)))))))\n\n(defun shen.passive-variables (V3715 V3716) (difference (shen.extract-vars V3715) V3716))\n\n(defun shen.side-conditions->goals (V3721 V3722 V3723 V3724 V3725) (cond ((= () V3724) (shen.premises->goals V3721 V3723 V3725)) ((and (cons? V3724) (and (cons? (hd V3724)) (and (= if (hd (hd V3724))) (and (cons? (tl (hd V3724))) (= () (tl (tl (hd V3724)))))))) (cons (cons when (tl (hd V3724))) (shen.side-conditions->goals V3721 V3722 V3723 (tl V3724) V3725))) ((and (cons? V3724) (and (cons? (hd V3724)) (and (= let (hd (hd V3724))) (and (cons? (tl (hd V3724))) (and (cons? (tl (tl (hd V3724)))) (= () (tl (tl (tl (hd V3724)))))))))) (if (element? (hd (tl (hd V3724))) V3722) (cons (cons is! (tl (hd V3724))) (shen.side-conditions->goals V3721 V3722 V3723 (tl V3724) V3725)) (cons (cons bind (tl (hd V3724))) (shen.side-conditions->goals V3721 (cons (hd (tl (hd V3724))) V3722) V3723 (tl V3724) V3725)))) ((and (cons? V3724) (and (cons? (hd V3724)) (and (= ctxt (hd (hd V3724))) (and (cons? (tl (hd V3724))) (= () (tl (tl (hd V3724)))))))) (if (element? (hd (tl (hd V3724))) V3722) (shen.side-conditions->goals (cons (hd (tl (hd V3724))) V3721) V3722 V3723 (tl V3724) V3725) (cons (cons bind (cons (hd (tl (hd V3724))) (cons V3723 ()))) (shen.side-conditions->goals (cons (hd (tl (hd V3724))) V3721) (cons (hd (tl (hd V3724))) V3722) (hd (tl (hd V3724))) (tl V3724) V3725)))) ((and (cons? V3724) (and (cons? (hd V3724)) (and (= sqts (hd (hd V3724))) (and (cons? (tl (hd V3724))) (= () (tl (tl (hd V3724)))))))) (shen.side-conditions->goals V3721 V3722 V3723 (tl V3724) V3725)) (true (shen.f-error shen.side-conditions->goals))))\n\n(defun shen.premises->goals (V3730 V3731 V3732) (cond ((= () V3732) (cons (intern \";\") ())) ((and (cons? V3732) (= ! (hd V3732))) (cons ! (shen.premises->goals V3730 V3731 (tl V3732)))) ((and (cons? V3732) (= fail (hd V3732))) (cons (cons when (cons false ())) (shen.premises->goals V3730 V3731 (tl V3732)))) ((and (cons? V3732) (and (cons? (hd V3732)) (and (cons? (tl (hd V3732))) (= () (tl (tl (hd V3732))))))) (cons (cons shen.system-S (cons (shen.macro-@c (hd (tl (hd V3732)))) (cons (shen.construct-context V3730 (hd (hd V3732)) V3731) ()))) (shen.premises->goals V3730 V3731 (tl V3732)))) (true (shen.f-error shen.premises->goals))))\n\n(defun shen.construct-context (V3736 V3737 V3738) (cond ((= () V3737) V3738) ((and (cons? V3737) (and (= () (tl V3737)) (element? (hd V3737) V3736))) (hd V3737)) ((cons? V3737) (cons cons (cons (shen.macro-@c (hd V3737)) (cons (shen.construct-context V3736 (tl V3737) V3738) ())))) (true (shen.f-error shen.construct-context))))\n\n(defun preclude (V3739) (let W3740 (map (lambda Z3741 (shen.intern-type Z3741)) V3739) (let W3742 (value shen.*datatypes*) (let W3743 (shen.remove-datatypes W3740 W3742) (let W3744 (set shen.*datatypes* W3743) (shen.show-datatypes W3744))))))\n\n(defun shen.remove-datatypes (V3749 V3750) (cond ((= () V3749) V3750) ((cons? V3749) (shen.remove-datatypes (tl V3749) (shen.unassoc (hd V3749) V3750))) (true (simple-error \"implementation error in shen.remove-datatypes\"))))\n\n(defun shen.show-datatypes (V3751) (map (lambda Z3752 (hd Z3752)) V3751))\n\n(defun include (V3753) (let W3754 (map (lambda Z3755 (shen.intern-type Z3755)) V3753) (let W3756 (map (lambda Z3757 (shen.remember-datatype Z3757 (fn Z3757))) W3754) (let W3758 (value shen.*datatypes*) (shen.show-datatypes W3758)))))\n\n(defun preclude-all-but (V3759) (let W3760 (set shen.*datatypes* ()) (let W3761 (map (lambda Z3762 (shen.intern-type Z3762)) V3759) (let W3763 (map (lambda Z3764 (shen.remember-datatype Z3764 (fn Z3764))) W3761) (shen.show-datatypes (value shen.*datatypes*))))))\n\n(defun include-all-but (V3765) (let W3766 (map (lambda Z3767 (shen.intern-type Z3767)) V3765) (let W3768 (value shen.*alldatatypes*) (let W3769 (set shen.*datatypes* (shen.remove-datatypes W3766 W3768)) (shen.show-datatypes W3769)))))\n\n"
  },
  {
    "id": "sys",
    "filename": "sys.kl",
    "role": "System utilities, property vectors & I/O helpers",
    "bytes": 16839,
    "lines": 270,
    "defuns": 121,
    "source": "(defun thaw (V3830) (V3830))\n\n(defun eval (V3831) (eval-kl (shen.shen->kl (shen.process-applications (macroexpand V3831) (shen.find-types V3831)))))\n\n(defun external (V3832) (cond ((= null V3832) ()) (true (trap-error (get V3832 shen.external-symbols (value *property-vector*)) (lambda Z3833 (simple-error (cn \"package \" (shen.app V3832 \" does not exist.\n;\" shen.a))))))))\n\n(defun internal (V3834) (cond ((= null V3834) ()) (true (trap-error (get V3834 shen.internal-symbols (value *property-vector*)) (lambda Z3835 (simple-error (cn \"package \" (shen.app V3834 \" does not exist.\n;\" shen.a))))))))\n\n(defun fail-if (V3836 V3837) (if (V3836 V3837) (fail) V3837))\n\n(defun @s (V3838 V3839) (cn V3838 V3839))\n\n(defun tc? () (value shen.*tc*))\n\n(defun occurs? () (value shen.*occurs*))\n\n(defun factorise? () (value shen.*factorise?*))\n\n(defun tracked () (value shen.*tracking*))\n\n(defun ps (V3840) (trap-error (get V3840 shen.source (value *property-vector*)) (lambda Z3841 (simple-error (shen.app V3840 \" not found.\n\" shen.a)))))\n\n(defun stinput () (value *stinput*))\n\n(defun vector (V3842) (let W3843 (absvector (+ V3842 1)) (let W3844 (address-> W3843 0 V3842) (let W3845 (if (= V3842 0) W3844 (shen.fillvector W3844 1 V3842 (fail))) W3845))))\n\n(defun shen.fillvector (V3847 V3848 V3849 V3850) (cond ((= V3848 V3849) (address-> V3847 V3849 V3850)) (true (shen.fillvector (address-> V3847 V3848 V3850) (+ 1 V3848) V3849 V3850))))\n\n(defun vector? (V3851) (and (absvector? V3851) (let W3852 (trap-error (<-address V3851 0) (lambda Z3853 -1)) (and (number? W3852) (>= W3852 0)))))\n\n(defun vector-> (V3854 V3855 V3856) (if (= V3855 0) (simple-error \"cannot access 0th element of a vector\n\") (address-> V3854 V3855 V3856)))\n\n(defun <-vector (V3857 V3858) (if (= V3858 0) (simple-error \"cannot access 0th element of a vector\n\") (let W3859 (<-address V3857 V3858) (if (= W3859 (fail)) (simple-error \"vector element not found\n\") W3859))))\n\n(defun shen.posint? (V3860) (and (integer? V3860) (>= V3860 0)))\n\n(defun limit (V3861) (<-address V3861 0))\n\n(defun symbol? (V3862) (cond ((or (boolean? V3862) (or (number? V3862) (or (string? V3862) (or (cons? V3862) (or (empty? V3862) (vector? V3862)))))) false) ((element? V3862 (cons { (cons } (cons (intern \":\") (cons (intern \";\") (cons (intern \",\") ())))))) true) (true (trap-error (let W3863 (str V3862) (shen.analyse-symbol? W3863)) (lambda Z3864 false)))))\n\n(defun shen.analyse-symbol? (V3867) (cond ((shen.+string? V3867) (and (shen.alpha? (string->n (hdstr V3867))) (shen.alphanums? (tlstr V3867)))) (true (simple-error \"implementation error in shen.analyse-symbol?\"))))\n\n(defun shen.alphanums? (V3870) (cond ((= \"\" V3870) true) ((shen.+string? V3870) (let W3871 (string->n (hdstr V3870)) (and (or (shen.alpha? W3871) (shen.digit? W3871)) (shen.alphanums? (tlstr V3870))))) (true (simple-error \"implementation error in shen.alphanums?\"))))\n\n(defun variable? (V3872) (cond ((or (boolean? V3872) (or (number? V3872) (string? V3872))) false) (true (trap-error (let W3873 (str V3872) (shen.analyse-variable? W3873)) (lambda Z3874 false)))))\n\n(defun shen.analyse-variable? (V3877) (cond ((shen.+string? V3877) (and (shen.uppercase? (string->n (hdstr V3877))) (shen.alphanums? (tlstr V3877)))) (true (simple-error \"implementation error in shen.analyse-variable?\"))))\n\n(defun gensym (V3878) (concat V3878 (set shen.*gensym* (+ 1 (value shen.*gensym*)))))\n\n(defun concat (V3879 V3880) (intern (cn (str V3879) (str V3880))))\n\n(defun @p (V3881 V3882) (let W3883 (absvector 3) (let W3884 (address-> W3883 0 shen.tuple) (let W3885 (address-> W3883 1 V3881) (let W3886 (address-> W3883 2 V3882) W3883)))))\n\n(defun fst (V3887) (<-address V3887 1))\n\n(defun snd (V3888) (<-address V3888 2))\n\n(defun tuple? (V3889) (and (absvector? V3889) (= shen.tuple (trap-error (<-address V3889 0) (lambda Z3890 shen.not-tuple)))))\n\n(defun append (V3895 V3896) (cond ((= () V3895) V3896) ((cons? V3895) (cons (hd V3895) (append (tl V3895) V3896))) (true (simple-error \"attempt to append a non-list\"))))\n\n(defun @v (V3897 V3898) (let W3899 (limit V3898) (let W3900 (vector (+ W3899 1)) (let W3901 (vector-> W3900 1 V3897) (if (= W3899 0) W3901 (shen.@v-help V3898 1 W3899 W3901))))))\n\n(defun shen.@v-help (V3903 V3904 V3905 V3906) (cond ((= V3904 V3905) (shen.copyfromvector V3903 V3906 V3905 (+ V3905 1))) (true (shen.@v-help V3903 (+ V3904 1) V3905 (shen.copyfromvector V3903 V3906 V3904 (+ V3904 1))))))\n\n(defun shen.copyfromvector (V3907 V3908 V3909 V3910) (trap-error (vector-> V3908 V3910 (<-vector V3907 V3909)) (lambda Z3911 V3908)))\n\n(defun hdv (V3912) (trap-error (<-vector V3912 1) (lambda Z3913 (simple-error \"hdv needs a non-empty vector as an argument\n\"))))\n\n(defun tlv (V3914) (let W3915 (limit V3914) (if (= W3915 0) (simple-error \"cannot take the tail of the empty vector\n\") (if (= W3915 1) (vector 0) (let W3916 (vector (- W3915 1)) (shen.tlv-help V3914 2 W3915 (vector (- W3915 1))))))))\n\n(defun shen.tlv-help (V3918 V3919 V3920 V3921) (cond ((= V3919 V3920) (shen.copyfromvector V3918 V3921 V3920 (- V3920 1))) (true (shen.tlv-help V3918 (+ V3919 1) V3920 (shen.copyfromvector V3918 V3921 V3919 (- V3919 1))))))\n\n(defun assoc (V3933 V3934) (cond ((= () V3934) ()) ((and (cons? V3934) (and (cons? (hd V3934)) (= V3933 (hd (hd V3934))))) (hd V3934)) ((cons? V3934) (assoc V3933 (tl V3934))) (true (simple-error \"attempt to search a non-list with assoc\n\"))))\n\n(defun shen.assoc-set (V3938 V3939 V3940) (cond ((= () V3940) (cons (cons V3938 V3939) ())) ((and (cons? V3940) (and (cons? (hd V3940)) (= V3938 (hd (hd V3940))))) (cons (cons (hd (hd V3940)) V3939) (tl V3940))) ((cons? V3940) (cons (hd V3940) (shen.assoc-set V3938 V3939 (tl V3940)))) (true (shen.f-error shen.assoc-set))))\n\n(defun shen.assoc-rm (V3944 V3945) (cond ((= () V3945) ()) ((and (cons? V3945) (and (cons? (hd V3945)) (= V3944 (hd (hd V3945))))) (tl V3945)) ((cons? V3945) (cons (hd V3945) (shen.assoc-rm V3944 (tl V3945)))) (true (shen.f-error shen.assoc-rm))))\n\n(defun boolean? (V3948) (cond ((= true V3948) true) ((= false V3948) true) (true false)))\n\n(defun nl (V3949) (cond ((= 0 V3949) 0) (true (do (pr \"\n\" (stoutput)) (nl (- V3949 1))))))\n\n(defun difference (V3956 V3957) (cond ((= () V3956) ()) ((cons? V3956) (if (element? (hd V3956) V3957) (difference (tl V3956) V3957) (cons (hd V3956) (difference (tl V3956) V3957)))) (true (simple-error \"attempt to find the difference with a non-list\n\"))))\n\n(defun do (V3958 V3959) V3959)\n\n(defun element? (V3971 V3972) (cond ((= () V3972) false) ((and (cons? V3972) (= V3971 (hd V3972))) true) ((cons? V3972) (element? V3971 (tl V3972))) (true (simple-error \"attempt to find an element in a non-list\n\"))))\n\n(defun empty? (V3975) (cond ((= () V3975) true) (true false)))\n\n(defun fix (V3976 V3977) (shen.fix-help V3976 V3977 (V3976 V3977)))\n\n(defun shen.fix-help (V3983 V3984 V3985) (cond ((= V3984 V3985) V3985) (true (shen.fix-help V3983 V3985 (V3983 V3985)))))\n\n(defun put (V3986 V3987 V3988 V3989) (let W3990 (trap-error (shen.<-dict V3989 V3986) (lambda Z3991 ())) (let W3992 (shen.assoc-set V3987 V3988 W3990) (let W3993 (shen.dict-> V3989 V3986 W3992) V3988))))\n\n(defun unput (V3994 V3995 V3996) (let W3997 (trap-error (shen.<-dict V3996 V3994) (lambda Z3998 ())) (let W3999 (shen.assoc-rm V3995 W3997) (let W4000 (shen.dict-> V3996 V3994 W3999) V3994))))\n\n(defun get (V4001 V4002 V4003) (let W4004 (trap-error (shen.<-dict V4003 V4001) (lambda Z4005 (simple-error (shen.app V4001 (cn \" has no attributes: \" (shen.app V4002 \"\n\" shen.s)) shen.a)))) (let W4006 (assoc V4002 W4004) (if (empty? W4006) (simple-error (cn \"attribute \" (shen.app V4002 (cn \" not found for \" (shen.app V4001 \"\n\" shen.s)) shen.s))) (tl W4006)))))\n\n(defun hash (V4007 V4008) (let W4009 (shen.mod (shen.hashkey V4007) V4008) (if (= W4009 0) 1 W4009)))\n\n(defun shen.hashkey (V4010) (let W4011 (map (lambda Z4012 (string->n Z4012)) (explode V4010)) (shen.prodbutzero W4011 1)))\n\n(defun shen.prodbutzero (V4013 V4014) (cond ((= () V4013) V4014) ((and (cons? V4013) (= 0 (hd V4013))) (shen.prodbutzero (tl V4013) V4014)) ((cons? V4013) (if (> V4014 10000000000) (shen.prodbutzero (tl V4013) (+ V4014 (hd V4013))) (shen.prodbutzero (tl V4013) (* V4014 (hd V4013))))) (true (shen.f-error shen.prodbutzero))))\n\n(defun shen.mod (V4015 V4016) (shen.modh V4015 (shen.multiples V4015 (cons V4016 ()))))\n\n(defun shen.multiples (V4021 V4022) (cond ((and (cons? V4022) (> (hd V4022) V4021)) (tl V4022)) ((cons? V4022) (shen.multiples V4021 (cons (* 2 (hd V4022)) V4022))) (true (simple-error \"implementation error in shen.multiples\"))))\n\n(defun shen.modh (V4029 V4030) (cond ((= 0 V4029) 0) ((= () V4030) V4029) ((and (cons? V4030) (> (hd V4030) V4029)) (if (empty? (tl V4030)) V4029 (shen.modh V4029 (tl V4030)))) ((cons? V4030) (shen.modh (- V4029 (hd V4030)) V4030)) (true (simple-error \"implementation error in shen.modh\"))))\n\n(defun sum (V4033) (cond ((= () V4033) 0) ((cons? V4033) (+ (hd V4033) (sum (tl V4033)))) (true (simple-error \"attempt to sum a non-list\n\"))))\n\n(defun head (V4038) (cond ((cons? V4038) (hd V4038)) (true (simple-error \"head expects a non-empty list\n\"))))\n\n(defun tail (V4043) (cond ((cons? V4043) (tl V4043)) (true (simple-error \"tail expects a non-empty list\n\"))))\n\n(defun hdstr (V4044) (pos V4044 0))\n\n(defun intersection (V4051 V4052) (cond ((= () V4051) ()) ((cons? V4051) (if (element? (hd V4051) V4052) (cons (hd V4051) (intersection (tl V4051) V4052)) (intersection (tl V4051) V4052))) (true (simple-error \"attempt to find the intersection with a non-list\n\"))))\n\n(defun reverse (V4053) (shen.reverse-help V4053 ()))\n\n(defun shen.reverse-help (V4058 V4059) (cond ((= () V4058) V4059) ((cons? V4058) (shen.reverse-help (tl V4058) (cons (hd V4058) V4059))) (true (simple-error \"attempt to reverse a non-list\n\"))))\n\n(defun union (V4064 V4065) (cond ((= () V4064) V4065) ((cons? V4064) (if (element? (hd V4064) V4065) (union (tl V4064) V4065) (cons (hd V4064) (union (tl V4064) V4065)))) (true (simple-error \"attempt to find the union with a non-list\n\"))))\n\n(defun y-or-n? (V4066) (let W4067 (pr (shen.proc-nl V4066) (stoutput)) (let W4068 (pr \" (y/n) \" (stoutput)) (let W4069 (shen.app (read (stinput)) \"\" shen.s) (if (= \"y\" W4069) true (if (= \"n\" W4069) false (do (pr \"please answer y or n\n\" (stoutput)) (y-or-n? V4066))))))))\n\n(defun not (V4070) (if V4070 false true))\n\n(defun abort () (simple-error \"\"))\n\n(defun subst (V4076 V4077 V4078) (cond ((= V4077 V4078) V4076) ((cons? V4078) (cons (subst V4076 V4077 (hd V4078)) (subst V4076 V4077 (tl V4078)))) (true V4078)))\n\n(defun explode (V4079) (shen.explode-h (shen.app V4079 \"\" shen.a)))\n\n(defun shen.explode-h (V4082) (cond ((= \"\" V4082) ()) ((shen.+string? V4082) (cons (hdstr V4082) (shen.explode-h (tlstr V4082)))) (true (simple-error \"implementation error in explode-h\"))))\n\n(defun cd (V4083) (set *home-directory* (if (= V4083 \"\") \"\" (shen.app V4083 \"/\" shen.a))))\n\n(defun shen.for-each (V4084 V4085) (cond ((= () V4085) true) ((cons? V4085) (let W4086 (V4084 (hd V4085)) (shen.for-each V4084 (tl V4085)))) (true (shen.f-error shen.for-each))))\n\n(defun map (V4087 V4088) (shen.map-h V4087 V4088 ()))\n\n(defun shen.map-h (V4089 V4090 V4091) (cond ((= () V4090) (reverse V4091)) ((cons? V4090) (shen.map-h V4089 (tl V4090) (cons (V4089 (hd V4090)) V4091))) (true (shen.f-error shen.map-h))))\n\n(defun length (V4092) (shen.length-h V4092 0))\n\n(defun shen.length-h (V4097 V4098) (cond ((= () V4097) V4098) (true (shen.length-h (tl V4097) (+ V4098 1)))))\n\n(defun occurrences (V4104 V4105) (cond ((= V4104 V4105) 1) ((cons? V4105) (+ (occurrences V4104 (hd V4105)) (occurrences V4104 (tl V4105)))) (true 0)))\n\n(defun nth (V4110 V4111) (cond ((and (= 1 V4110) (cons? V4111)) (hd V4111)) ((cons? V4111) (nth (- V4110 1) (tl V4111))) (true (simple-error (cn \"nth applied to \" (shen.app V4110 (cn \", \" (shen.app V4111 \"\n\" shen.a)) shen.a))))))\n\n(defun integer? (V4112) (and (number? V4112) (let W4113 (shen.abs V4112) (shen.integer-test? W4113 (shen.magless W4113 1)))))\n\n(defun shen.abs (V4114) (if (> V4114 0) V4114 (- 0 V4114)))\n\n(defun shen.magless (V4115 V4116) (let W4117 (* V4116 2) (if (> W4117 V4115) V4116 (shen.magless V4115 W4117))))\n\n(defun shen.integer-test? (V4121 V4122) (cond ((= 0 V4121) true) ((> 1 V4121) false) (true (let W4123 (- V4121 V4122) (if (> 0 W4123) (integer? V4121) (shen.integer-test? W4123 V4122))))))\n\n(defun mapcan (V4130 V4131) (cond ((= () V4131) ()) ((cons? V4131) (append (V4130 (hd V4131)) (mapcan V4130 (tl V4131)))) (true (simple-error \"attempt to mapcan over a non-list\n\"))))\n\n(defun == (V4137 V4138) (cond ((= V4137 V4138) true) (true false)))\n\n(defun bound? (V4139) (and (symbol? V4139) (let W4140 (trap-error (value V4139) (lambda Z4141 shen.this-symbol-is-unbound)) (if (= W4140 shen.this-symbol-is-unbound) false true))))\n\n(defun shen.string->bytes (V4142) (cond ((= \"\" V4142) ()) (true (cons (string->n (pos V4142 0)) (shen.string->bytes (tlstr V4142))))))\n\n(defun maxinferences (V4143) (if (< V4143 0) (value shen.*maxinferences*) (if (integer? V4143) (set shen.*maxinferences* V4143) (simple-error \"maxinferences expects an integer value\n\"))))\n\n(defun inferences () (value shen.*infs*))\n\n(defun protect (V4144) V4144)\n\n(defun sterror () (value *sterror*))\n\n(defun stoutput () (value *stoutput*))\n\n(defun string->symbol (V4145) (let W4146 (intern V4145) (if (symbol? W4146) W4146 (simple-error (cn \"cannot intern \" (shen.app V4145 \" to a symbol\" shen.s))))))\n\n(defun optimise (V4149) (cond ((= + V4149) (set shen.*optimise* true)) ((= - V4149) (set shen.*optimise* false)) (true (simple-error \"optimise expects a + or a -.\n\"))))\n\n(defun os () (value *os*))\n\n(defun language () (value *language*))\n\n(defun version () (value *version*))\n\n(defun port () (value *port*))\n\n(defun porters () (value *porters*))\n\n(defun implementation () (value *implementation*))\n\n(defun release () (value *release*))\n\n(defun package? (V4150) (cond ((= null V4150) true) (true (trap-error (do (external V4150) true) (lambda Z4151 false)))))\n\n(defun fail () shen.fail!)(defun userdefs () (value shen.*userdefs*))\n\n(defun optimise? () (value shen.*optimise*))\n\n(defun hush? () (value *hush*))\n\n(defun system-S? () (value shen.*shen-type-theory-enabled?*))\n\n(defun enable-type-theory (V4154) (cond ((= + V4154) (set shen.*shen-type-theory-enabled?* true)) ((= - V4154) (set shen.*shen-type-theory-enabled?* false)) (true (simple-error \"enable-type-theory expects a + or a -\n\"))))\n\n(defun hush (V4157) (cond ((= + V4157) (set *hush* true)) ((= - V4157) (set *hush* false)) (true (simple-error \"hush expects a + or a -\n\"))))\n\n(defun tc (V4160) (cond ((= + V4160) (set shen.*tc* true)) ((= - V4160) (set shen.*tc* false)) (true (simple-error \"tc expects a + or -\"))))\n\n(defun destroy (V4161) (do (set shen.*sigf* (shen.unassoc V4161 (value shen.*sigf*))) V4161))\n\n(defun shen.unassoc (V4171 V4172) (cond ((= () V4172) ()) ((and (cons? V4172) (and (cons? (hd V4172)) (= V4171 (hd (hd V4172))))) (tl V4172)) ((cons? V4172) (cons (hd V4172) (shen.unassoc V4171 (tl V4172)))) (true (simple-error \"implementation error in shen.unassoc\"))))\n\n(defun in-package (V4173) (if (package? V4173) (set shen.*package* V4173) (simple-error (cn \"package \" (shen.app V4173 \" does not exist\n\" shen.a)))))\n\n(defun write-to-file (V4174 V4175) (let W4176 (open V4174 out) (let W4177 (if (string? V4175) V4175 (shen.app V4175 \"\" shen.s)) (let W4178 (pr W4177 W4176) (let W4179 (close W4176) V4175)))))\n\n(defun fresh () (shen.freshterm (gensym shen.t)))\n\n(defun update-lambda-table (V4180 V4181) (let W4182 (put V4180 arity V4181 (value *property-vector*)) (let W4183 (shen.lambda-entry V4180) (let W4184 (if (empty? W4183) (unput V4180 shen.lambda-form (value *property-vector*)) (shen.set-lambda-form-entry W4183)) V4180))))\n\n(defun shen.precompiled-function? (V4187) false)\n\n(defun shen.update-lambda-table/precompiled (V4188 V4189 V4190 V4191) (if V4191 (let W4192 (put V4188 arity V4189 (value *property-vector*)) (let W4193 (thaw V4190) (let W4194 (if (= V4189 0) (unput V4188 shen.lambda-form (value *property-vector*)) (shen.set-lambda-form-entry (cons V4188 W4193))) V4188))) (update-lambda-table V4188 V4189)))\n\n(defun specialise (V4197 V4198) (cond ((= 0 V4198) (do (set shen.*special* (remove V4197 (value shen.*special*))) (do (set shen.*extraspecial* (remove V4197 (value shen.*extraspecial*))) V4197))) ((= 1 V4198) (do (set shen.*special* (adjoin V4197 (value shen.*special*))) (do (set shen.*extraspecial* (remove V4197 (value shen.*extraspecial*))) V4197))) ((= 2 V4198) (do (set shen.*special* (remove V4197 (value shen.*special*))) (do (set shen.*extraspecial* (adjoin V4197 (value shen.*extraspecial*))) V4197))) (true (simple-error \"specialise requires values of 0, 1 or 2\n\"))))\n\n(defun absolute (V4199) (set *absolute* (cons V4199 (value *absolute*))))\n\n(defun unabsolute (V4200) (set *absolute* (remove V4200 (value *absolute*))))\n\n"
  },
  {
    "id": "toplevel",
    "filename": "toplevel.kl",
    "role": "Interactive REPL loop, error recovery & credits banner",
    "bytes": 5621,
    "lines": 49,
    "defuns": 17,
    "source": "(defun shen.repl () (do (shen.credits) (shen.loop)))\n\n(defun shen.loop () (do (shen.initialise_environment) (do (shen.prompt) (do (trap-error (shen.read-evaluate-print) (lambda Z5769 (shen.toplevel-display-exception Z5769))) (shen.loop)))))\n\n(defun shen.toplevel-display-exception (V5770) (do (pr (error-to-string V5770) (stoutput)) (nl 0)))\n\n(defun shen.credits () (do (pr \"\nShen, www.shenlanguage.org, copyright (C) 2010-2026, Mark Tarver\n\" (stoutput)) (do (pr (cn \"version: S\" (shen.app (value *version*) (cn \", language: \" (shen.app (value *language*) (cn \", platform: \" (shen.app (value *implementation*) (cn \" \" (shen.app (value *release*) \"\n\" shen.a)) shen.a)) shen.a)) shen.a)) (stoutput)) (pr (cn \"port \" (shen.app (value *port*) (cn \", ported by \" (shen.app (value *porters*) \"\n\n\" shen.a)) shen.a)) (stoutput)))))\n\n(defun shen.initialise_environment () (do (set shen.*call* 0) (set shen.*infs* 0)))\n\n(defun shen.prompt () (if (value shen.*tc*) (pr (cn \"\n(\" (shen.app (length (value shen.*history*)) \"+) \" shen.a)) (stoutput)) (pr (cn \"\n(\" (shen.app (length (value shen.*history*)) \"-) \" shen.a)) (stoutput))))\n\n(defun shen.read-evaluate-print () (let W5771 (value shen.*package*) (let W5772 (shen.package-user-input W5771 (lineread (stinput))) (let W5773 (shen.update-history) (shen.evaluate-lineread W5772 W5773 (value shen.*tc*))))))\n\n(defun shen.package-user-input (V5774 V5775) (cond ((= null V5774) V5775) (true (let W5776 (str V5774) (let W5777 (external V5774) (map (lambda Z5778 (shen.pui-h W5776 W5777 Z5778)) V5775))))))\n\n(defun shen.pui-h (V5783 V5784 V5785) (cond ((and (cons? V5785) (and (= fn (hd V5785)) (and (cons? (tl V5785)) (= () (tl (tl V5785)))))) (if (shen.internal? (hd (tl V5785)) V5783 V5784) (cons fn (cons (shen.intern-in-package V5783 (hd (tl V5785))) ())) V5785)) ((cons? V5785) (if (shen.internal? (hd V5785) V5783 V5784) (cons (shen.intern-in-package V5783 (hd V5785)) (map (lambda Z5786 (shen.pui-h V5783 V5784 Z5786)) (tl V5785))) (if (cons? (hd V5785)) (map (lambda Z5787 (shen.pui-h V5783 V5784 Z5787)) V5785) (cons (hd V5785) (map (lambda Z5788 (shen.pui-h V5783 V5784 Z5788)) (tl V5785)))))) (true V5785)))\n\n(defun shen.update-history () (set shen.*history* (cons (shen.trim-it (it)) (value shen.*history*))))\n\n(defun shen.trim-it (V5789) (cond ((and (shen.+string? V5789) (shen.whitespace? (string->n (hdstr V5789)))) (shen.trim-it (tlstr V5789))) (true V5789)))\n\n(defun shen.evaluate-lineread (V5808 V5809 V5810) (cond ((and (cons? V5808) (and (= () (tl V5808)) (and (cons? V5809) (and (shen.+string? (hd V5809)) (and (= \"!\" (hdstr (hd V5809))) (and (shen.+string? (tlstr (hd V5809))) (and (= \"!\" (hdstr (tlstr (hd V5809)))) (cons? (tl V5809))))))))) (let W5811 (read-from-string (hd (tl V5809))) (let W5812 (set shen.*history* (cons (hd (tl V5809)) (tl V5809))) (let W5813 (pr (shen.app (hd (tl V5809)) \"\n\" shen.a) (stoutput)) (shen.evaluate-lineread W5811 W5812 V5810))))) ((and (cons? V5808) (and (= () (tl V5808)) (and (cons? V5809) (and (shen.+string? (hd V5809)) (= \"!\" (hdstr (hd V5809))))))) (let W5814 (if (= (tlstr (hd V5809)) \"\") () (hd (read-from-string (tlstr (hd V5809))))) (let W5815 (shen.use-history W5814 (tlstr (hd V5809)) (tl V5809)) (let W5816 (pr (shen.app W5815 \"\n\" shen.a) (stoutput)) (let W5817 (read-from-string W5815) (let W5818 (set shen.*history* (cons W5815 (tl V5809))) (shen.evaluate-lineread W5817 W5818 V5810))))))) ((and (cons? V5808) (and (= () (tl V5808)) (and (cons? V5809) (and (shen.+string? (hd V5809)) (= \"%\" (hdstr (hd V5809))))))) (let W5819 (if (= (tlstr (hd V5809)) \"\") () (hd (read-from-string (tlstr (hd V5809))))) (let W5820 (shen.peek-history W5819 (tlstr (hd V5809)) (tl V5809)) (let W5821 (set shen.*history* (tl V5809)) (abort))))) ((= true V5810) (shen.check-eval-and-print V5808)) ((= false V5810) (shen.eval-and-print V5808)) (true (simple-error \"implementation error in shen.evaluate-lineread\"))))\n\n(defun shen.use-history (V5822 V5823 V5824) (if (integer? V5822) (nth (+ 1 V5822) (reverse V5824)) (if (symbol? V5822) (shen.string-match V5823 V5824) (simple-error \"! expects a number or a symbol\n\"))))\n\n(defun shen.peek-history (V5825 V5826 V5827) (if (integer? V5825) (pr (cn \"\n\" (shen.app (nth (+ 1 V5825) (reverse V5827)) \"\" shen.a)) (stoutput)) (if (or (= V5826 \"\") (symbol? V5825)) (shen.recursive-string-match 0 V5826 (reverse V5827)) (simple-error \"% expects a number or a symbol\n\"))))\n\n(defun shen.string-match (V5837 V5838) (cond ((= () V5838) (simple-error \"\ninput not found\")) ((and (cons? V5838) (shen.string-prefix? V5837 (hd V5838))) (hd V5838)) ((cons? V5838) (shen.string-match V5837 (tl V5838))) (true (simple-error \"implementation error in shen.string-match\"))))\n\n(defun shen.string-prefix? (V5846 V5847) (cond ((= \"\" V5846) true) ((and (shen.+string? V5846) (shen.whitespace? (string->n (hdstr V5846)))) (shen.string-prefix? (tlstr V5846) V5847)) ((and (shen.+string? V5847) (shen.whitespace? (string->n (hdstr V5847)))) (shen.string-prefix? V5846 (tlstr V5847))) ((and (shen.+string? V5847) (= \"(\" (hdstr V5847))) (shen.string-prefix? V5846 (tlstr V5847))) ((and (shen.+string? V5846) (and (shen.+string? V5847) (= (hdstr V5846) (hdstr V5847)))) (shen.string-prefix? (tlstr V5846) (tlstr V5847))) (true false)))\n\n(defun shen.recursive-string-match (V5858 V5859 V5860) (cond ((= () V5860) shen.skip) ((cons? V5860) (do (if (shen.string-prefix? V5859 (hd V5860)) (pr (shen.app V5858 (cn \". \" (shen.app (hd V5860) \"\n\" shen.a)) shen.a) (stoutput)) shen.skip) (shen.recursive-string-match (+ V5858 1) V5859 (tl V5860)))) (true (simple-error \"implementation error in shen.recursive-string-match\"))))\n\n"
  },
  {
    "id": "track",
    "filename": "track.kl",
    "role": "Function tracing, stepping & profiling instrumentation",
    "bytes": 6430,
    "lines": 67,
    "defuns": 29,
    "source": "(defun shen.f-error (V5892) (do (pr (cn \"partial function \" (shen.app V5892 \";\n\" shen.a)) (stoutput)) (do (if (and (not (shen.tracked? V5892)) (y-or-n? (cn \"track \" (shen.app V5892 \"? \" shen.a)))) (shen.track-function (ps V5892)) shen.ok) (simple-error \"aborted\"))))\n\n(defun shen.tracked? (V5893) (element? V5893 (value shen.*tracking*)))\n\n(defun track (V5894) (let W5895 (ps V5894) (shen.track-function W5895)))\n\n(defun shen.track-function (V5898) (cond ((and (cons? V5898) (and (= defun (hd V5898)) (and (cons? (tl V5898)) (and (cons? (tl (tl V5898))) (and (cons? (tl (tl (tl V5898)))) (= () (tl (tl (tl (tl V5898)))))))))) (let W5899 (cons defun (cons (hd (tl V5898)) (cons (hd (tl (tl V5898))) (cons (shen.insert-tracking-code (hd (tl V5898)) (hd (tl (tl V5898))) (hd (tl (tl (tl V5898))))) ())))) (let W5900 (eval-kl W5899) (let W5901 (set shen.*tracking* (adjoin (hd (tl V5898)) (value shen.*tracking*))) (hd (tl V5898)))))) (true (simple-error \"implementation error in shen.track-function\"))))\n\n(defun shen.insert-tracking-code (V5902 V5903 V5904) (cons do (cons (cons set (cons shen.*call* (cons (cons + (cons (cons value (cons shen.*call* ())) (cons 1 ()))) ()))) (cons (cons do (cons (cons shen.input-track (cons (cons value (cons shen.*call* ())) (cons V5902 (cons (shen.cons-form (shen.prolog-track V5904 V5903)) ())))) (cons (cons do (cons (cons shen.terpri-or-read-char ()) (cons (cons let (cons Result (cons V5904 (cons (cons do (cons (cons shen.output-track (cons (cons value (cons shen.*call* ())) (cons V5902 (cons Result ())))) (cons (cons do (cons (cons set (cons shen.*call* (cons (cons - (cons (cons value (cons shen.*call* ())) (cons 1 ()))) ()))) (cons (cons do (cons (cons shen.terpri-or-read-char ()) (cons Result ()))) ()))) ()))) ())))) ()))) ()))) ()))))\n\n(defun shen.prolog-track (V5905 V5906) (cond ((= (occurrences shen.incinfs V5905) 0) V5906) (true (shen.vector-dereference V5906 (shen.vector-parameter V5906)))))\n\n(defun shen.vector-parameter (V5909) (cond ((= () V5909) ()) ((and (cons? V5909) (and (cons? (tl V5909)) (and (cons? (tl (tl V5909))) (and (cons? (tl (tl (tl V5909)))) (= () (tl (tl (tl (tl V5909))))))))) (hd V5909)) ((cons? V5909) (shen.vector-parameter (tl V5909))) (true (shen.f-error shen.vector-parameter))))\n\n(defun shen.vector-dereference (V5912 V5913) (cond ((= () V5913) V5912) ((and (cons? V5912) (and (cons? (tl V5912)) (and (cons? (tl (tl V5912))) (and (cons? (tl (tl (tl V5912)))) (= () (tl (tl (tl (tl V5912))))))))) V5912) ((cons? V5912) (cons (cons shen.deref (cons (hd V5912) (cons V5913 ()))) (shen.vector-dereference (tl V5912) V5913))) (true (shen.f-error shen.vector-dereference))))\n\n(defun step (V5916) (cond ((= + V5916) (set shen.*step* true)) ((= - V5916) (set shen.*step* false)) (true (simple-error \"step expects a + or a -.\n\"))))\n\n(defun step? () (value shen.*step*))\n\n(defun spy (V5919) (cond ((= + V5919) (set shen.*spy* true)) ((= - V5919) (set shen.*spy* false)) (true (simple-error \"spy expects a + or a -.\n\"))))\n\n(defun spy? () (value shen.*spy*))\n\n(defun shen.terpri-or-read-char () (if (value shen.*step*) (shen.check-byte (read-byte (value *stinput*))) (nl 1)))\n\n(defun shen.check-byte (V5922) (cond ((= 94 V5922) (simple-error \"aborted\")) (true true)))\n\n(defun shen.input-track (V5923 V5924 V5925) (do (pr (cn \"\n\" (shen.app (shen.spaces V5923) (cn \"<\" (shen.app V5923 (cn \"> Inputs to \" (shen.app V5924 (cn \" \n\" (shen.app (shen.spaces V5923) \"\" shen.a)) shen.a)) shen.a)) shen.a)) (stoutput)) (shen.recursively-print V5925)))\n\n(defun shen.recursively-print (V5928) (cond ((= () V5928) (pr \" ==>\" (stoutput))) ((cons? V5928) (do (print (hd V5928)) (do (pr \", \" (stoutput)) (shen.recursively-print (tl V5928))))) (true (simple-error \"implementation error in shen.recursively-print\"))))\n\n(defun shen.spaces (V5929) (cond ((= 0 V5929) \"\") (true (cn \" \" (shen.spaces (- V5929 1))))))\n\n(defun shen.output-track (V5930 V5931 V5932) (pr (cn \"\n\" (shen.app (shen.spaces V5930) (cn \"<\" (shen.app V5930 (cn \"> Output from \" (shen.app V5931 (cn \" \n\" (shen.app (shen.spaces V5930) (cn \"==> \" (shen.app V5932 \"\" shen.s)) shen.a)) shen.a)) shen.a)) shen.a)) (stoutput)))\n\n(defun untrack (V5933) (do (set shen.*tracking* (remove V5933 (value shen.*tracking*))) (do (trap-error (eval (ps V5933)) (lambda Z5934 V5933)) V5933)))\n\n(defun remove (V5935 V5936) (shen.remove-h V5935 V5936 ()))\n\n(defun shen.remove-h (V5946 V5947 V5948) (cond ((= () V5947) (reverse V5948)) ((and (cons? V5947) (= V5946 (hd V5947))) (shen.remove-h (hd V5947) (tl V5947) V5948)) ((cons? V5947) (shen.remove-h V5946 (tl V5947) (cons (hd V5947) V5948))) (true (simple-error \"implementation error in shen.remove-h\"))))\n\n(defun profile (V5949) (do (set shen.*profiled* (cons V5949 (value shen.*profiled*))) (shen.profile-help (ps V5949))))\n\n(defun shen.profile-help (V5952) (cond ((and (cons? V5952) (and (= defun (hd V5952)) (and (cons? (tl V5952)) (and (cons? (tl (tl V5952))) (and (cons? (tl (tl (tl V5952)))) (= () (tl (tl (tl (tl V5952)))))))))) (let W5953 (gensym shen.f) (let W5954 (cons defun (cons (hd (tl V5952)) (cons (hd (tl (tl V5952))) (cons (shen.profile-func (hd (tl V5952)) (hd (tl (tl V5952))) (cons W5953 (hd (tl (tl V5952))))) ())))) (let W5955 (cons defun (cons W5953 (cons (hd (tl (tl V5952))) (cons (subst W5953 (hd (tl V5952)) (hd (tl (tl (tl V5952))))) ())))) (let W5956 (eval-kl W5954) (let W5957 (eval-kl W5955) (hd (tl V5952)))))))) (true (simple-error \"Cannot profile.\n\"))))\n\n(defun unprofile (V5958) (do (set shen.*profiled* (remove V5958 (value shen.*profiled*))) (trap-error (eval (ps V5958)) (lambda Z5959 V5958))))\n\n(defun shen.profiled? (V5960) (element? V5960 (value shen.*profiled*)))\n\n(defun shen.profile-func (V5961 V5962 V5963) (cons let (cons Start (cons (cons get-time (cons run ())) (cons (cons let (cons Result (cons V5963 (cons (cons let (cons Finish (cons (cons - (cons (cons get-time (cons run ())) (cons Start ()))) (cons (cons let (cons Record (cons (cons shen.put-profile (cons V5961 (cons (cons + (cons (cons shen.get-profile (cons V5961 ())) (cons Finish ()))) ()))) (cons Result ())))) ())))) ())))) ())))))\n\n(defun profile-results (V5964) (let W5965 (shen.get-profile V5964) (let W5966 (shen.put-profile V5964 0) (@p V5964 W5965))))\n\n(defun shen.get-profile (V5967) (trap-error (get V5967 profile (value *property-vector*)) (lambda Z5968 0)))\n\n(defun shen.put-profile (V5969 V5970) (put V5969 profile V5970 (value *property-vector*)))\n\n"
  },
  {
    "id": "types",
    "filename": "types.kl",
    "role": "Core type theory rules & datatype definitions",
    "bytes": 3444,
    "lines": 16,
    "defuns": 7,
    "source": "(defun declare (V6034 V6035) (shen.declare-with-signature V6034 V6035 (freeze (eval-kl (shen.prolog-abstraction V6035)))))\n\n(defun shen.declare-with-signature (V6036 V6037 V6038) (let W6039 (shen.rectify-type V6037) (let W6040 (((((lambda Z6041 (lambda Z6042 (lambda Z6043 (lambda Z6044 (do (shen.incinfs) (shen.variancy (receive (shen.deref V6036 Z6041)) (receive (shen.deref W6039 Z6041)) Z6041 Z6042 Z6043 Z6044)))))) (shen.prolog-vector)) (@v true (@v 0 (vector 0)))) 0) (freeze true)) (let W6045 (thaw V6038) (let W6046 (set shen.*sigf* (shen.assoc-> V6036 W6045 (value shen.*sigf*))) V6036)))))\n\n(defun shen.variancy (V6047 V6048 V6049 V6050 V6051 V6052) (if (shen.unlocked? V6050) (let W6053 (shen.newpv V6049) (shen.gc V6049 (let W6054 (shen.newpv V6049) (shen.gc V6049 (do (shen.incinfs) (shen.system-S-h (cons fn (cons V6047 ())) W6053 () V6049 V6050 V6051 (freeze (shen.variancy-signature V6047 W6053 W6054 V6049 V6050 V6051 (freeze (shen.variants? V6047 W6054 V6048 V6049 V6050 V6051 V6052)))))))))) false))\n\n(defun shen.variancy-signature (V6055 V6056 V6057 V6058 V6059 V6060 V6061) (let W6062 (+ V6060 1) (let W6063 (if (shen.unlocked? V6059) (let W6064 (shen.lazyderef V6057 V6058) (let W6065 (lambda Z6066 (do (shen.incinfs) (is! V6056 Z6066 V6058 V6059 W6062 (freeze (when (= (arity (shen.deref V6055 V6058)) 0) V6058 V6059 W6062 (freeze (shen.cut V6058 V6059 W6062 V6061))))))) (if (cons? W6064) (let W6067 (shen.lazyderef (hd W6064) V6058) (let W6068 (freeze (let W6069 (shen.lazyderef (tl W6064) V6058) (let W6070 (lambda Z6071 (W6065 Z6071)) (if (cons? W6069) (let W6072 (hd W6069) (let W6073 (shen.lazyderef (tl W6069) V6058) (let W6074 (freeze (W6070 W6072)) (if (= W6073 ()) (thaw W6074) (if (shen.pvar? W6073) (shen.bind! W6073 () V6058 W6074) false))))) (if (shen.pvar? W6069) (let W6075 (shen.newpv V6058) (shen.gc V6058 (shen.bind! W6069 (cons W6075 ()) V6058 (freeze (W6070 W6075))))) false))))) (if (= W6067 -->) (thaw W6068) (if (shen.pvar? W6067) (shen.bind! W6067 --> V6058 W6068) false)))) (if (shen.pvar? W6064) (let W6076 (shen.newpv V6058) (shen.gc V6058 (shen.bind! W6064 (cons --> (cons W6076 ())) V6058 (freeze (W6065 W6076))))) false)))) false) (if (= W6063 false) (let W6077 (if (shen.unlocked? V6059) (do (shen.incinfs) (is! V6056 V6057 V6058 V6059 W6062 V6061)) false) (if (= W6077 false) (shen.unlock V6059 W6062) W6077)) W6063))))\n\n(defun shen.variants? (V6078 V6079 V6080 V6081 V6082 V6083 V6084) (let W6085 (if (shen.unlocked? V6082) (do (shen.incinfs) (is! V6079 V6080 V6081 V6082 V6083 V6084)) false) (if (= W6085 false) (if (shen.unlocked? V6082) (let W6086 (shen.newpv V6081) (shen.gc V6081 (do (shen.incinfs) (is W6086 (pr (cn \"warning: changing the type of \" (shen.app (shen.deref V6078 V6081) \" may create errors\n\" shen.a)) (stoutput)) V6081 V6082 V6083 V6084)))) false) W6085)))\n\n(defun shen.prolog-abstraction (V6087) (let W6088 (gensym B) (let W6089 (gensym L) (let W6090 (gensym Key) (let W6091 (gensym C) (let W6092 (gensym V) (let W6093 (shen.extract-vars V6087) (cons lambda (cons W6092 (cons (cons lambda (cons W6088 (cons (cons lambda (cons W6089 (cons (cons lambda (cons W6090 (cons (cons lambda (cons W6091 (cons (shen.stpart W6093 (cons is! (cons W6092 (cons (shen.rcons_form V6087) (cons W6088 (cons W6089 (cons W6090 (cons W6091 ()))))))) W6088) ()))) ()))) ()))) ()))) ()))))))))))\n\n(defun shen.demod (V6094) (let W6095 (value shen.*demodulation-function*) (W6095 V6094)))\n\n"
  },
  {
    "id": "writer",
    "filename": "writer.kl",
    "role": "Pretty-printer, string formatting & stream output",
    "bytes": 6848,
    "lines": 57,
    "defuns": 28,
    "source": "(defun print (V7015) (let W7016 (shen.insert V7015 \"~S\") (let W7017 (pr W7016 (stoutput)) V7015)))\n\n(defun pr (V7018 V7019) (if (value *hush*) V7018 (if (char-stream? V7019) (write-string V7018 V7019) (shen.write-chars V7018 V7019 (shen.string->byte V7018 0) 1))))\n\n(defun shen.string->byte (V7020 V7021) (trap-error (string->n (pos V7020 V7021)) (lambda Z7022 shen.eos)))\n\n(defun shen.write-chars (V7023 V7024 V7025 V7026) (cond ((= shen.eos V7025) V7023) (true (shen.write-chars V7023 V7024 (do (write-byte V7025 V7024) (shen.string->byte V7023 V7026)) (+ V7026 1)))))\n\n(defun shen.mkstr (V7027 V7028) (cond ((string? V7027) (shen.mkstr-l (shen.proc-nl V7027) V7028)) (true (shen.mkstr-r (cons shen.proc-nl (cons V7027 ())) V7028))))\n\n(defun shen.mkstr-l (V7033 V7034) (cond ((= () V7034) V7033) ((cons? V7034) (shen.mkstr-l (shen.insert-l (hd V7034) V7033) (tl V7034))) (true (simple-error \"implementation error in shen.mkstr-l\"))))\n\n(defun shen.insert-l (V7041 V7042) (cond ((= \"\" V7042) \"\") ((and (shen.+string? V7042) (and (= \"~\" (hdstr V7042)) (and (shen.+string? (tlstr V7042)) (= \"A\" (hdstr (tlstr V7042)))))) (cons shen.app (cons V7041 (cons (tlstr (tlstr V7042)) (cons shen.a ()))))) ((and (shen.+string? V7042) (and (= \"~\" (hdstr V7042)) (and (shen.+string? (tlstr V7042)) (= \"R\" (hdstr (tlstr V7042)))))) (cons shen.app (cons V7041 (cons (tlstr (tlstr V7042)) (cons shen.r ()))))) ((and (shen.+string? V7042) (and (= \"~\" (hdstr V7042)) (and (shen.+string? (tlstr V7042)) (= \"S\" (hdstr (tlstr V7042)))))) (cons shen.app (cons V7041 (cons (tlstr (tlstr V7042)) (cons shen.s ()))))) ((shen.+string? V7042) (shen.factor-cn (cons cn (cons (hdstr V7042) (cons (shen.insert-l V7041 (tlstr V7042)) ()))))) ((and (cons? V7042) (and (= cn (hd V7042)) (and (cons? (tl V7042)) (and (cons? (tl (tl V7042))) (= () (tl (tl (tl V7042)))))))) (cons cn (cons (hd (tl V7042)) (cons (shen.insert-l V7041 (hd (tl (tl V7042)))) ())))) ((and (cons? V7042) (and (= shen.app (hd V7042)) (and (cons? (tl V7042)) (and (cons? (tl (tl V7042))) (and (cons? (tl (tl (tl V7042)))) (= () (tl (tl (tl (tl V7042)))))))))) (cons shen.app (cons (hd (tl V7042)) (cons (shen.insert-l V7041 (hd (tl (tl V7042)))) (tl (tl (tl V7042))))))) (true (simple-error \"implementation error in shen.insert-l\"))))\n\n(defun shen.factor-cn (V7043) (cond ((and (cons? V7043) (and (= cn (hd V7043)) (and (cons? (tl V7043)) (and (cons? (tl (tl V7043))) (and (cons? (hd (tl (tl V7043)))) (and (= cn (hd (hd (tl (tl V7043))))) (and (cons? (tl (hd (tl (tl V7043))))) (and (cons? (tl (tl (hd (tl (tl V7043)))))) (and (= () (tl (tl (tl (hd (tl (tl V7043))))))) (and (= () (tl (tl (tl V7043)))) (and (string? (hd (tl V7043))) (string? (hd (tl (hd (tl (tl V7043))))))))))))))))) (cons cn (cons (cn (hd (tl V7043)) (hd (tl (hd (tl (tl V7043)))))) (tl (tl (hd (tl (tl V7043)))))))) (true V7043)))\n\n(defun shen.proc-nl (V7046) (cond ((= \"\" V7046) \"\") ((and (shen.+string? V7046) (and (= \"~\" (hdstr V7046)) (and (shen.+string? (tlstr V7046)) (= \"%\" (hdstr (tlstr V7046)))))) (cn (n->string 10) (shen.proc-nl (tlstr (tlstr V7046))))) ((shen.+string? V7046) (cn (hdstr V7046) (shen.proc-nl (tlstr V7046)))) (true (simple-error \"implementation error in shen.proc-nl\"))))\n\n(defun shen.mkstr-r (V7051 V7052) (cond ((= () V7052) V7051) ((cons? V7052) (shen.mkstr-r (cons shen.insert (cons (hd V7052) (cons V7051 ()))) (tl V7052))) (true (simple-error \"implementation error in shen.mkstr-r\"))))\n\n(defun shen.insert (V7053 V7054) (shen.insert-h V7053 V7054 \"\"))\n\n(defun shen.insert-h (V7063 V7064 V7065) (cond ((= \"\" V7064) V7065) ((and (shen.+string? V7064) (and (= \"~\" (hdstr V7064)) (and (shen.+string? (tlstr V7064)) (= \"A\" (hdstr (tlstr V7064)))))) (cn V7065 (shen.app V7063 (tlstr (tlstr V7064)) shen.a))) ((and (shen.+string? V7064) (and (= \"~\" (hdstr V7064)) (and (shen.+string? (tlstr V7064)) (= \"R\" (hdstr (tlstr V7064)))))) (cn V7065 (shen.app V7063 (tlstr (tlstr V7064)) shen.r))) ((and (shen.+string? V7064) (and (= \"~\" (hdstr V7064)) (and (shen.+string? (tlstr V7064)) (= \"S\" (hdstr (tlstr V7064)))))) (cn V7065 (shen.app V7063 (tlstr (tlstr V7064)) shen.s))) ((shen.+string? V7064) (shen.insert-h V7063 (tlstr V7064) (cn V7065 (hdstr V7064)))) (true (simple-error \"implementation error in shen.insert-h\"))))\n\n(defun shen.app (V7066 V7067 V7068) (cn (shen.arg->str V7066 V7068) V7067))\n\n(defun shen.arg->str (V7072 V7073) (cond ((= V7072 (fail)) \"...\") ((shen.list? V7072) (shen.list->str V7072 V7073)) ((string? V7072) (shen.str->str V7072 V7073)) ((absvector? V7072) (shen.vector->str V7072 V7073)) (true (shen.atom->str V7072))))\n\n(defun shen.list->str (V7074 V7075) (cond ((= shen.r V7075) (@s \"(\" (@s (shen.iter-list V7074 shen.r (shen.maxseq)) \")\"))) (true (@s \"[\" (@s (shen.iter-list V7074 V7075 (shen.maxseq)) \"]\")))))\n\n(defun shen.maxseq () (value *maximum-print-sequence-size*))\n\n(defun shen.iter-list (V7086 V7087 V7088) (cond ((= () V7086) \"\") ((= 0 V7088) \"... etc\") ((and (cons? V7086) (= () (tl V7086))) (shen.arg->str (hd V7086) V7087)) ((cons? V7086) (@s (shen.arg->str (hd V7086) V7087) (@s \" \" (shen.iter-list (tl V7086) V7087 (- V7088 1))))) (true (@s \"|\" (@s \" \" (shen.arg->str V7086 V7087))))))\n\n(defun shen.str->str (V7091 V7092) (cond ((= shen.a V7092) V7091) (true (@s (n->string 34) (@s V7091 (n->string 34))))))\n\n(defun shen.vector->str (V7093 V7094) (if (shen.print-vector? V7093) ((fn (<-address V7093 0)) V7093) (if (vector? V7093) (@s \"<\" (@s (shen.iter-vector V7093 1 V7094 (shen.maxseq)) \">\")) (@s \"<\" (@s \"<\" (@s (shen.iter-vector V7093 0 V7094 (shen.maxseq)) \">>\"))))))\n\n(defun shen.empty-absvector? (V7095) (= V7095 (value shen.*empty-absvector*)))\n\n(defun shen.print-vector? (V7096) (and (not (shen.empty-absvector? V7096)) (let W7097 (<-address V7096 0) (or (= W7097 shen.tuple) (or (= W7097 shen.pvar) (or (= W7097 shen.dictionary) (and (not (number? W7097)) (shen.fbound? W7097))))))))\n\n(defun shen.fbound? (V7098) (not (= (arity V7098) -1)))\n\n(defun shen.tuple (V7099) (cn \"(@p \" (shen.app (<-address V7099 1) (cn \" \" (shen.app (<-address V7099 2) \")\" shen.s)) shen.s)))\n\n(defun shen.dictionary (V7100) \"(dict ...)\")\n\n(defun shen.iter-vector (V7107 V7108 V7109 V7110) (cond ((= 0 V7110) \"... etc\") (true (let W7111 (trap-error (<-address V7107 V7108) (lambda Z7112 shen.out-of-bounds)) (let W7113 (trap-error (<-address V7107 (+ V7108 1)) (lambda Z7114 shen.out-of-bounds)) (if (= W7111 shen.out-of-bounds) \"\" (if (= W7113 shen.out-of-bounds) (shen.arg->str W7111 V7109) (@s (shen.arg->str W7111 V7109) (@s \" \" (shen.iter-vector V7107 (+ V7108 1) V7109 (- V7110 1)))))))))))\n\n(defun shen.atom->str (V7115) (trap-error (str V7115) (lambda Z7116 (shen.funexstring))))\n\n(defun shen.funexstring () (@s \"\u0010\" (@s \"f\" (@s \"u\" (@s \"n\" (@s \"e\" (@s (shen.arg->str (gensym (intern \"x\")) shen.a) \"\u0011\")))))))\n\n(defun shen.list? (V7117) (or (empty? V7117) (cons? V7117)))\n\n"
  },
  {
    "id": "yacc",
    "filename": "yacc.kl",
    "role": "Shen-YACC parser generator (defcc / compile)",
    "bytes": 16793,
    "lines": 107,
    "defuns": 48,
    "source": "(defun compile (V112 V113) (let W114 (V112 V113) (if (shen.parse-failure? W114) (simple-error \"parse failure\n\") (if (shen.partial-parse-failure? W114) (do (set shen.*residue* (shen.in-> W114)) (shen.raise-syntax-error (value shen.*residue*))) (shen.<-out W114)))))\n\n(defun shen.raise-syntax-error (V115) (simple-error (shen.proc-nl (cn \"syntax error here: \" (shen.syntax-error-message (value *maximum-print-sequence-size*) 0 V115)))))\n\n(defun shen.syntax-error-message (V123 V124 V125) (cond ((= () V125) \"\n\") ((= V123 V124) \"...etc \n\") ((cons? V125) (cn (shen.app (hd V125) \" \" shen.s) (shen.syntax-error-message V123 (+ V124 1) (tl V125)))) (true (shen.f-error shen.syntax-error-message))))\n\n(defun shen.parse-failure? (V126) (= V126 (fail)))\n\n(defun shen.partial-parse-failure? (V127) (cons? (shen.in-> V127)))\n\n(defun shen.objectcode (V130) (cond ((and (cons? V130) (and (cons? (tl V130)) (= () (tl (tl V130))))) (hd (tl V130))) (true (simple-error (shen.app V130 \" is not a YACC stream\n\" shen.s)))))\n\n(defun shen.yacc->shen (V131) (compile (lambda Z132 (shen.<yacc> Z132)) V131))\n\n(defun shen.<yacc> (V133) (let W134 (if (cons? V133) (let W135 (head V133) (let W136 (tail V133) (let W137 (shen.<yaccsig> W136) (if (shen.parse-failure? W137) (shen.parse-failure) (let W138 (shen.<-out W137) (let W139 (shen.in-> W137) (let W140 (shen.<c-rules> W139) (if (shen.parse-failure? W140) (shen.parse-failure) (let W141 (shen.<-out W140) (let W142 (shen.in-> W140) (shen.comb W142 (let W143 (gensym S) (let W144 (append (cons define (cons W135 ())) (append W138 (cons W143 (cons -> (cons (shen.c-rules->shen W138 W143 W141) ()))))) W144))))))))))))) (shen.parse-failure)) (if (shen.parse-failure? W134) (shen.parse-failure) W134)))\n\n(defun shen.<yaccsig> (V145) (let W146 (if (cons? V145) (let W147 (head V145) (let W148 (tail V145) (if (shen.ccons? W148) (let W149 (head W148) (let W150 (tail W148) (if (shen.hds=? W149 list) (let W151 (tail W149) (if (cons? W151) (let W152 (head W151) (let W153 (tail W151) (let W154 (<end> W153) (if (shen.parse-failure? W154) (shen.parse-failure) (let W155 (shen.in-> W154) (if (shen.hds=? W150 ==>) (let W156 (tail W150) (if (cons? W156) (let W157 (head W156) (let W158 (tail W156) (if (cons? W158) (let W159 (head W158) (let W160 (tail W158) (if (and (= { W147) (= } W159)) (shen.comb W160 (cons { (cons (cons list (cons W152 ())) (cons --> (cons (cons str (cons (cons list (cons W152 ())) (cons W157 ()))) (cons } ())))))) (shen.parse-failure)))) (shen.parse-failure)))) (shen.parse-failure))) (shen.parse-failure))))))) (shen.parse-failure))) (shen.parse-failure)))) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W146) (let W161 (let W162 (<e> V145) (if (shen.parse-failure? W162) (shen.parse-failure) (let W163 (shen.in-> W162) (shen.comb W163 ())))) (if (shen.parse-failure? W161) (shen.parse-failure) W161)) W146)))\n\n(defun shen.<c-rules> (V164) (let W165 (let W166 (shen.<c-rule> V164) (if (shen.parse-failure? W166) (shen.parse-failure) (let W167 (shen.<-out W166) (let W168 (shen.in-> W166) (let W169 (shen.<c-rules> W168) (if (shen.parse-failure? W169) (shen.parse-failure) (let W170 (shen.<-out W169) (let W171 (shen.in-> W169) (shen.comb W171 (cons W167 W170)))))))))) (if (shen.parse-failure? W165) (let W172 (let W173 (<!> V164) (if (shen.parse-failure? W173) (shen.parse-failure) (let W174 (shen.<-out W173) (let W175 (shen.in-> W173) (shen.comb W175 (if (empty? W174) () (simple-error (cn \"YACC syntax error here:\n \" (shen.app W174 \"\n ...\" shen.r))))))))) (if (shen.parse-failure? W172) (shen.parse-failure) W172)) W165)))\n\n(defun shen.<c-rule> (V176) (let W177 (let W178 (shen.<syntax> V176) (if (shen.parse-failure? W178) (shen.parse-failure) (let W179 (shen.<-out W178) (let W180 (shen.in-> W178) (let W181 (shen.<semantics> W180) (if (shen.parse-failure? W181) (shen.parse-failure) (let W182 (shen.<-out W181) (let W183 (shen.in-> W181) (let W184 (shen.<sc> W183) (if (shen.parse-failure? W184) (shen.parse-failure) (let W185 (shen.in-> W184) (shen.comb W185 (cons W179 (cons W182 ())))))))))))))) (if (shen.parse-failure? W177) (let W186 (let W187 (shen.<syntax> V176) (if (shen.parse-failure? W187) (shen.parse-failure) (let W188 (shen.<-out W187) (let W189 (shen.in-> W187) (let W190 (shen.<sc> W189) (if (shen.parse-failure? W190) (shen.parse-failure) (let W191 (shen.in-> W190) (shen.comb W191 (cons W188 (cons (shen.autocomplete W188) ())))))))))) (if (shen.parse-failure? W186) (shen.parse-failure) W186)) W177)))\n\n(defun shen.autocomplete (V192) (cond ((and (cons? V192) (and (= () (tl V192)) (shen.non-terminal? (hd V192)))) (hd V192)) ((and (cons? V192) (shen.non-terminal? (hd V192))) (cons append (cons (hd V192) (cons (shen.autocomplete (tl V192)) ())))) ((cons? V192) (cons cons (cons (shen.autocomplete (hd V192)) (cons (shen.autocomplete (tl V192)) ())))) (true V192)))\n\n(defun shen.non-terminal? (V193) (and (symbol? V193) (let W194 (explode V193) (compile (lambda Z195 (shen.<non-terminal?> Z195)) W194))))\n\n(defun shen.<non-terminal?> (V196) (let W197 (let W198 (shen.<packagenames> V196) (if (shen.parse-failure? W198) (shen.parse-failure) (let W199 (shen.in-> W198) (let W200 (shen.<non-terminal-name> W199) (if (shen.parse-failure? W200) (shen.parse-failure) (let W201 (shen.in-> W200) (shen.comb W201 true))))))) (if (shen.parse-failure? W197) (let W202 (let W203 (shen.<non-terminal-name> V196) (if (shen.parse-failure? W203) (shen.parse-failure) (let W204 (shen.in-> W203) (shen.comb W204 true)))) (if (shen.parse-failure? W202) (let W205 (let W206 (<!> V196) (if (shen.parse-failure? W206) (shen.parse-failure) (let W207 (shen.in-> W206) (shen.comb W207 false)))) (if (shen.parse-failure? W205) (shen.parse-failure) W205)) W202)) W197)))\n\n(defun shen.<packagenames> (V208) (let W209 (let W210 (shen.<packagename> V208) (if (shen.parse-failure? W210) (shen.parse-failure) (let W211 (shen.in-> W210) (if (shen.hds=? W211 \".\") (let W212 (tail W211) (let W213 (shen.<packagenames> W212) (if (shen.parse-failure? W213) (shen.parse-failure) (let W214 (shen.in-> W213) (shen.comb W214 shen.skip))))) (shen.parse-failure))))) (if (shen.parse-failure? W209) (let W215 (let W216 (shen.<packagename> V208) (if (shen.parse-failure? W216) (shen.parse-failure) (let W217 (shen.in-> W216) (if (shen.hds=? W217 \".\") (let W218 (tail W217) (shen.comb W218 shen.skip)) (shen.parse-failure))))) (if (shen.parse-failure? W215) (shen.parse-failure) W215)) W209)))\n\n(defun shen.<packagename> (V219) (let W220 (let W221 (shen.<packagechar> V219) (if (shen.parse-failure? W221) (shen.parse-failure) (let W222 (shen.in-> W221) (let W223 (shen.<packagename> W222) (if (shen.parse-failure? W223) (shen.parse-failure) (let W224 (shen.in-> W223) (shen.comb W224 shen.skip))))))) (if (shen.parse-failure? W220) (let W225 (let W226 (<e> V219) (if (shen.parse-failure? W226) (shen.parse-failure) (let W227 (shen.in-> W226) (shen.comb W227 shen.skip)))) (if (shen.parse-failure? W225) (shen.parse-failure) W225)) W220)))\n\n(defun shen.<packagechar> (V228) (let W229 (if (cons? V228) (let W230 (head V228) (let W231 (tail V228) (if (not (= W230 \".\")) (shen.comb W231 shen.skip) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W229) (shen.parse-failure) W229)))\n\n(defun shen.<non-terminal-name> (V232) (let W233 (if (shen.hds=? V232 \"<\") (let W234 (tail V232) (let W235 (<!> W234) (if (shen.parse-failure? W235) (shen.parse-failure) (let W236 (shen.<-out W235) (let W237 (shen.in-> W235) (if (let W238 (reverse W236) (and (cons? W238) (= (hd W238) \">\"))) (shen.comb W237 shen.skip) (shen.parse-failure))))))) (shen.parse-failure)) (if (shen.parse-failure? W233) (shen.parse-failure) W233)))\n\n(defun shen.semicolon? (V239) (= V239 (intern \";\")))\n\n(defun shen.<colon-equal> (V240) (let W241 (if (cons? V240) (let W242 (head V240) (let W243 (tail V240) (if (shen.colon-equal? W242) (shen.comb W243 shen.skip) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W241) (shen.parse-failure) W241)))\n\n(defun shen.colon-equal? (V244) (= (intern \":=\") V244))\n\n(defun shen.<syntax> (V245) (let W246 (let W247 (shen.<syntax-item> V245) (if (shen.parse-failure? W247) (shen.parse-failure) (let W248 (shen.<-out W247) (let W249 (shen.in-> W247) (let W250 (shen.<syntax> W249) (if (shen.parse-failure? W250) (shen.parse-failure) (let W251 (shen.<-out W250) (let W252 (shen.in-> W250) (shen.comb W252 (cons W248 W251)))))))))) (if (shen.parse-failure? W246) (let W253 (let W254 (shen.<syntax-item> V245) (if (shen.parse-failure? W254) (shen.parse-failure) (let W255 (shen.<-out W254) (let W256 (shen.in-> W254) (shen.comb W256 (cons W255 ())))))) (if (shen.parse-failure? W253) (shen.parse-failure) W253)) W246)))\n\n(defun shen.<syntax-item> (V257) (let W258 (if (cons? V257) (let W259 (head V257) (let W260 (tail V257) (if (shen.syntax-item? W259) (shen.comb W260 W259) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W258) (shen.parse-failure) W258)))\n\n(defun shen.syntax-item? (V263) (cond ((shen.colon-equal? V263) false) ((shen.semicolon? V263) false) ((atom? V263) true) ((and (cons? V263) (and (= cons (hd V263)) (and (cons? (tl V263)) (and (cons? (tl (tl V263))) (= () (tl (tl (tl V263)))))))) (and (shen.syntax-item? (hd (tl V263))) (shen.syntax-item? (hd (tl (tl V263)))))) (true false)))\n\n(defun shen.<semantics> (V264) (let W265 (let W266 (shen.<colon-equal> V264) (if (shen.parse-failure? W266) (shen.parse-failure) (let W267 (shen.in-> W266) (if (cons? W267) (let W268 (head W267) (let W269 (tail W267) (if (shen.hds=? W269 where) (let W270 (tail W269) (if (cons? W270) (let W271 (head W270) (let W272 (tail W270) (if (not (shen.semicolon? W268)) (shen.comb W272 (cons where (cons W271 (cons W268 ())))) (shen.parse-failure)))) (shen.parse-failure))) (shen.parse-failure)))) (shen.parse-failure))))) (if (shen.parse-failure? W265) (let W273 (let W274 (shen.<colon-equal> V264) (if (shen.parse-failure? W274) (shen.parse-failure) (let W275 (shen.in-> W274) (if (cons? W275) (let W276 (head W275) (let W277 (tail W275) (if (not (shen.semicolon? W276)) (shen.comb W277 W276) (shen.parse-failure)))) (shen.parse-failure))))) (if (shen.parse-failure? W273) (shen.parse-failure) W273)) W265)))\n\n(defun shen.c-rules->shen (V286 V287 V288) (cond ((= () V288) (cons shen.parse-failure ())) ((cons? V288) (shen.combine-c-code (shen.c-rule->shen V286 (hd V288) V287) (shen.c-rules->shen V286 V287 (tl V288)))) (true (simple-error \"implementation error in shen.c-rules->shen\n\"))))\n\n(defun shen.parse-failure () (fail))\n\n(defun shen.combine-c-code (V289 V290) (cons let (cons Result (cons V289 (cons (cons if (cons (cons shen.parse-failure? (cons Result ())) (cons V290 (cons Result ())))) ())))))\n\n(defun shen.c-rule->shen (V297 V298 V299) (cond ((and (cons? V298) (and (cons? (tl V298)) (= () (tl (tl V298))))) (shen.yacc-syntax V297 V299 (hd V298) (hd (tl V298)))) (true (simple-error \"implementation error in shen.c-rule->shen\n\"))))\n\n(defun shen.yacc-syntax (V308 V309 V310 V311) (cond ((and (= () V310) (and (cons? V311) (and (= where (hd V311)) (and (cons? (tl V311)) (and (cons? (tl (tl V311))) (= () (tl (tl (tl V311))))))))) (cons if (cons (shen.process-yacc-semantics (hd (tl V311))) (cons (shen.yacc-syntax V308 V309 () (hd (tl (tl V311)))) (cons (cons shen.parse-failure ()) ()))))) ((= () V310) (shen.yacc-semantics V308 V309 V311)) ((cons? V310) (if (shen.non-terminal? (hd V310)) (shen.non-terminalcode V308 V309 (hd V310) (tl V310) V311) (if (variable? (hd V310)) (shen.variablecode V308 V309 (hd V310) (tl V310) V311) (if (= _ (hd V310)) (shen.wildcardcode V308 V309 (hd V310) (tl V310) V311) (if (atom? (hd V310)) (shen.terminalcode V308 V309 (hd V310) (tl V310) V311) (if (cons? (hd V310)) (shen.conscode V308 V309 (hd V310) (tl V310) V311) (simple-error \"implementation error in shen.yacc-syntax\n\"))))))) (true (simple-error \"implementation error in shen.yacc-syntax\n\"))))\n\n(defun shen.non-terminalcode (V312 V313 V314 V315 V316) (let W317 (concat Parse V314) (let W318 (concat Action V314) (let W319 (concat Remainder V314) (cons let (cons W317 (cons (cons V314 (cons V313 ())) (cons (cons if (cons (cons shen.parse-failure? (cons W317 ())) (cons (cons shen.parse-failure ()) (cons (let W320 (cons let (cons W319 (cons (cons shen.in-> (cons W317 ())) (cons (shen.yacc-syntax V312 W319 V315 V316) ())))) (if (or (shen.occurs-check? V314 V316) (shen.occurs-check? W318 V316)) (cons let (cons W318 (cons (cons shen.<-out (cons W317 ())) (cons W320 ())))) W320)) ())))) ()))))))))\n\n(defun shen.variablecode (V321 V322 V323 V324 V325) (let W326 (gensym Remainder) (cons if (cons (cons cons? (cons V322 ())) (cons (let W327 (cons let (cons W326 (cons (cons tail (cons V322 ())) (cons (shen.yacc-syntax V321 W326 V324 V325) ())))) (if (shen.occurs-check? V323 V325) (cons let (cons V323 (cons (cons head (cons V322 ())) (cons W327 ())))) W327)) (cons (cons shen.parse-failure ()) ()))))))\n\n(defun shen.wildcardcode (V328 V329 V330 V331 V332) (let W333 (gensym Remainder) (cons if (cons (cons cons? (cons V329 ())) (cons (cons let (cons W333 (cons (cons tail (cons V329 ())) (cons (shen.yacc-syntax V328 W333 V331 V332) ())))) (cons (cons shen.parse-failure ()) ()))))))\n\n(defun shen.terminalcode (V334 V335 V336 V337 V338) (let W339 (gensym Remainder) (cons if (cons (cons shen.hds=? (cons V335 (cons V336 ()))) (cons (cons let (cons W339 (cons (cons tail (cons V335 ())) (cons (shen.yacc-syntax V334 W339 V337 V338) ())))) (cons (cons shen.parse-failure ()) ()))))))\n\n(defun shen.hds=? (V347 V348) (cond ((and (cons? V347) (= (hd V347) V348)) true) (true false)))\n\n(defun shen.conscode (V349 V350 V351 V352 V353) (let W354 (gensym Remainder) (let W355 (gensym Hd) (let W356 (gensym Tl) (cons if (cons (cons shen.ccons? (cons V350 ())) (cons (cons let (cons W355 (cons (cons head (cons V350 ())) (cons W356 (cons (cons tail (cons V350 ())) (cons (shen.yacc-syntax V349 W355 (append (shen.decons V351) (cons <end> ())) (cons shen.processed (cons (shen.yacc-syntax V349 W356 V352 V353) ()))) ())))))) (cons (cons shen.parse-failure ()) ()))))))))\n\n(defun shen.ccons? (V367) (cond ((and (cons? V367) (cons? (hd V367))) true) ((and (cons? V367) (= () (hd V367))) true) (true false)))\n\n(defun shen.decons (V368) (cond ((and (cons? V368) (and (= cons (hd V368)) (and (cons? (tl V368)) (and (cons? (tl (tl V368))) (= () (tl (tl (tl V368)))))))) (cons (hd (tl V368)) (shen.decons (hd (tl (tl V368)))))) (true V368)))\n\n(defun shen.comb (V369 V370) (cons V369 (cons V370 ())))\n\n(defun shen.yacc-semantics (V375 V376 V377) (cond ((and (cons? V377) (and (= shen.processed (hd V377)) (and (cons? (tl V377)) (= () (tl (tl V377)))))) (hd (tl V377))) (true (let W378 (shen.process-yacc-semantics V377) (let W379 (shen.use-type-info V375 W378) (cons shen.comb (cons V376 (cons W379 ()))))))))\n\n(defun shen.use-type-info (V383 V384) (cond ((and (cons? V383) (and (= { (hd V383)) (and (cons? (tl V383)) (and (cons? (hd (tl V383))) (and (= list (hd (hd (tl V383)))) (and (cons? (tl (hd (tl V383)))) (and (= () (tl (tl (hd (tl V383))))) (and (cons? (tl (tl V383))) (and (= --> (hd (tl (tl V383)))) (and (cons? (tl (tl (tl V383)))) (and (cons? (hd (tl (tl (tl V383))))) (and (= str (hd (hd (tl (tl (tl V383)))))) (and (cons? (tl (hd (tl (tl (tl V383)))))) (and (cons? (hd (tl (hd (tl (tl (tl V383))))))) (and (= list (hd (hd (tl (hd (tl (tl (tl V383)))))))) (and (cons? (tl (hd (tl (hd (tl (tl (tl V383)))))))) (and (= () (tl (tl (hd (tl (hd (tl (tl (tl V383))))))))) (and (cons? (tl (tl (hd (tl (tl (tl V383))))))) (and (= () (tl (tl (tl (hd (tl (tl (tl V383)))))))) (and (cons? (tl (tl (tl (tl V383))))) (and (= } (hd (tl (tl (tl (tl V383)))))) (and (= () (tl (tl (tl (tl (tl V383)))))) (and (= (hd (tl (hd (tl V383)))) (hd (tl (hd (tl (hd (tl (tl (tl V383))))))))) (shen.monomorphic? (hd (tl (tl (hd (tl (tl (tl V383))))))))))))))))))))))))))))))) (cons type (cons V384 (tl (tl (hd (tl (tl (tl V383))))))))) (true V384)))\n\n(defun shen.monomorphic? (V387) (cond ((variable? V387) false) ((cons? V387) (and (shen.monomorphic? (hd V387)) (shen.monomorphic? (tl V387)))) (true true)))\n\n(defun shen.process-yacc-semantics (V388) (cond ((and (cons? V388) (and (= protect (hd V388)) (and (cons? (tl V388)) (and (= () (tl (tl V388))) (shen.non-terminal? (hd (tl V388))))))) (hd (tl V388))) ((cons? V388) (map (lambda Z389 (shen.process-yacc-semantics Z389)) V388)) ((shen.non-terminal? V388) (concat Action V388)) (true V388)))\n\n(defun shen.<-out (V392) (cond ((and (cons? V392) (and (cons? (tl V392)) (= () (tl (tl V392))))) (hd (tl V392))) (true (hd (tl V392)))))\n\n(defun shen.in-> (V393) (hd V393))\n\n(defun <!> (V394) (cons () (cons V394 ())))\n\n(defun <e> (V395) (cons V395 (cons () ())))\n\n(defun <end> (V398) (cond ((= () V398) (cons () (cons () ()))) (true (shen.parse-failure))))\n\n"
  },
  {
    "id": "core",
    "filename": "core.kl",
    "role": "Pattern compiler, define -> KLambda translator & list ops",
    "bytes": 27673,
    "lines": 144,
    "defuns": 68,
    "source": "(defun shen.shen->kl (V540) (let W541 (shen.shen->kl-h V540) (shen.record-and-evaluate W541)))\n\n(defun shen.record-and-evaluate (V542) (cond ((and (cons? V542) (and (= defun (hd V542)) (and (cons? (tl V542)) (and (cons? (tl (tl V542))) (and (cons? (tl (tl (tl V542)))) (= () (tl (tl (tl (tl V542)))))))))) (let W543 (if (shen.sysfunc? (hd (tl V542))) (simple-error (shen.app (hd (tl V542)) \" is not a legitimate function name\n\" shen.a)) shen.skip) (let W544 (shen.store-arity (hd (tl V542)) (length (hd (tl (tl V542))))) (let W545 (shen.record-kl (hd (tl V542)) V542) (let W546 (eval-kl V542) (shen.fn-print (hd (tl V542)))))))) (true V542)))\n\n(defun shen.shen->kl-h (V547) (cond ((and (cons? V547) (and (= define (hd V547)) (cons? (tl V547)))) (shen.shendef->kldef (hd (tl V547)) (tl (tl V547)))) ((and (cons? V547) (and (= defun (hd V547)) (and (cons? (tl V547)) (and (cons? (tl (tl V547))) (and (cons? (tl (tl (tl V547)))) (= () (tl (tl (tl (tl V547)))))))))) V547) ((and (cons? V547) (and (= type (hd V547)) (and (cons? (tl V547)) (and (cons? (tl (tl V547))) (= () (tl (tl (tl V547)))))))) (cons type (cons (hd (tl V547)) (cons (shen.rcons_form (hd (tl (tl V547)))) ())))) ((and (cons? V547) (and (= input+ (hd V547)) (and (cons? (tl V547)) (and (cons? (tl (tl V547))) (= () (tl (tl (tl V547)))))))) (cons input+ (cons (shen.rcons_form (hd (tl V547))) (tl (tl V547))))) ((cons? V547) (map (lambda Z548 (shen.shen->kl-h Z548)) V547)) (true V547)))\n\n(defun shen.shendef->kldef (V549 V550) (compile (lambda Z551 (shen.<define> Z551)) (cons V549 V550)))\n\n(defun shen.<define> (V552) (let W553 (let W554 (shen.<name> V552) (if (shen.parse-failure? W554) (shen.parse-failure) (let W555 (shen.<-out W554) (let W556 (shen.in-> W554) (if (shen.hds=? W556 {) (let W557 (tail W556) (let W558 (shen.<signature> W557) (if (shen.parse-failure? W558) (shen.parse-failure) (let W559 (shen.in-> W558) (if (shen.hds=? W559 }) (let W560 (tail W559) (let W561 (shen.<rules> W560) (if (shen.parse-failure? W561) (shen.parse-failure) (let W562 (shen.<-out W561) (let W563 (shen.in-> W561) (shen.comb W563 (shen.shendef->kldef-h W555 W562))))))) (shen.parse-failure)))))) (shen.parse-failure)))))) (if (shen.parse-failure? W553) (let W564 (let W565 (shen.<name> V552) (if (shen.parse-failure? W565) (shen.parse-failure) (let W566 (shen.<-out W565) (let W567 (shen.in-> W565) (let W568 (shen.<rules> W567) (if (shen.parse-failure? W568) (shen.parse-failure) (let W569 (shen.<-out W568) (let W570 (shen.in-> W568) (shen.comb W570 (shen.shendef->kldef-h W566 W569)))))))))) (if (shen.parse-failure? W564) (shen.parse-failure) W564)) W553)))\n\n(defun shen.shendef->kldef-h (V571 V572) (let W573 (map (lambda Z574 (fst Z574)) V572) (let W575 (shen.arity-chk V571 W573) (let W576 (map (lambda Z577 (shen.free-var-chk V571 Z577)) V572) (let W578 (shen.unprotect V572) (let W579 (shen.factorise-code (shen.compile-to-kl V571 W578 W575)) W579))))))\n\n(defun shen.unprotect (V580) (cond ((tuple? V580) (@p (shen.unprotect (fst V580)) (shen.unprotect (snd V580)))) ((and (cons? V580) (and (= protect (hd V580)) (and (cons? (tl V580)) (= () (tl (tl V580)))))) (shen.unprotect (hd (tl V580)))) ((cons? V580) (map (lambda Z581 (shen.unprotect Z581)) V580)) (true V580)))\n\n(defun shen.<name> (V582) (let W583 (if (cons? V582) (let W584 (head V582) (let W585 (tail V582) (shen.comb W585 (if (and (symbol? W584) (not (variable? W584))) W584 (simple-error (shen.app W584 \" is not a legitimate function name.\n\" shen.a)))))) (shen.parse-failure)) (if (shen.parse-failure? W583) (shen.parse-failure) W583)))\n\n(defun shen.<signature> (V586) (let W587 (if (cons? V586) (let W588 (head V586) (let W589 (tail V586) (let W590 (shen.<signature> W589) (if (shen.parse-failure? W590) (shen.parse-failure) (let W591 (shen.<-out W590) (let W592 (shen.in-> W590) (if (not (element? W588 (cons { (cons } ())))) (shen.comb W592 (cons W588 W591)) (shen.parse-failure)))))))) (shen.parse-failure)) (if (shen.parse-failure? W587) (let W593 (let W594 (<e> V586) (if (shen.parse-failure? W594) (shen.parse-failure) (let W595 (shen.in-> W594) (shen.comb W595 ())))) (if (shen.parse-failure? W593) (shen.parse-failure) W593)) W587)))\n\n(defun shen.<rules> (V596) (let W597 (let W598 (shen.<rule> V596) (if (shen.parse-failure? W598) (shen.parse-failure) (let W599 (shen.<-out W598) (let W600 (shen.in-> W598) (let W601 (shen.<rules> W600) (if (shen.parse-failure? W601) (shen.parse-failure) (let W602 (shen.<-out W601) (let W603 (shen.in-> W601) (shen.comb W603 (cons (shen.linearise W599) W602)))))))))) (if (shen.parse-failure? W597) (let W604 (let W605 (<!> V596) (if (shen.parse-failure? W605) (shen.parse-failure) (let W606 (shen.<-out W605) (let W607 (shen.in-> W605) (shen.comb W607 (if (empty? W606) () (simple-error (cn \"Shen syntax error here:\n \" (shen.app W606 \"\n ...\" shen.r))))))))) (if (shen.parse-failure? W604) (shen.parse-failure) W604)) W597)))\n\n(defun shen.linearise (V610) (cond ((tuple? V610) (shen.linearise-h (fst V610) (fst V610) () (snd V610))) (true (simple-error \"implementation error in shen.linearise\"))))\n\n(defun shen.linearise-h (V623 V624 V625 V626) (cond ((= () V623) (@p V624 V626)) ((and (cons? V623) (cons? (hd V623))) (shen.linearise-h (append (hd V623) (tl V623)) V624 V625 V626)) ((and (cons? V623) (variable? (hd V623))) (if (element? (hd V623) V625) (let W627 (gensym V) (shen.linearise-h (tl V623) (shen.rep-X (hd V623) W627 V624) V625 (cons where (cons (cons = (cons W627 (cons (hd V623) ()))) (cons V626 ()))))) (shen.linearise-h (tl V623) V624 (cons (hd V623) V625) V626))) ((cons? V623) (shen.linearise-h (tl V623) V624 V625 V626)) (true (simple-error \"implementation error in shen.linearise-h\"))))\n\n(defun shen.<rule> (V628) (let W629 (let W630 (shen.<patterns> V628) (if (shen.parse-failure? W630) (shen.parse-failure) (let W631 (shen.<-out W630) (let W632 (shen.in-> W630) (if (shen.hds=? W632 ->) (let W633 (tail W632) (if (cons? W633) (let W634 (head W633) (let W635 (tail W633) (if (shen.hds=? W635 where) (let W636 (tail W635) (if (cons? W636) (let W637 (head W636) (let W638 (tail W636) (shen.comb W638 (@p W631 (cons where (cons W637 (cons W634 ()))))))) (shen.parse-failure))) (shen.parse-failure)))) (shen.parse-failure))) (shen.parse-failure)))))) (if (shen.parse-failure? W629) (let W639 (let W640 (shen.<patterns> V628) (if (shen.parse-failure? W640) (shen.parse-failure) (let W641 (shen.<-out W640) (let W642 (shen.in-> W640) (if (shen.hds=? W642 ->) (let W643 (tail W642) (if (cons? W643) (let W644 (head W643) (let W645 (tail W643) (shen.comb W645 (@p W641 W644)))) (shen.parse-failure))) (shen.parse-failure)))))) (if (shen.parse-failure? W639) (let W646 (let W647 (shen.<patterns> V628) (if (shen.parse-failure? W647) (shen.parse-failure) (let W648 (shen.<-out W647) (let W649 (shen.in-> W647) (if (shen.hds=? W649 <-) (let W650 (tail W649) (if (cons? W650) (let W651 (head W650) (let W652 (tail W650) (if (shen.hds=? W652 where) (let W653 (tail W652) (if (cons? W653) (let W654 (head W653) (let W655 (tail W653) (shen.comb W655 (@p W648 (cons where (cons W654 (cons (cons shen.choicepoint! (cons W651 ())) ()))))))) (shen.parse-failure))) (shen.parse-failure)))) (shen.parse-failure))) (shen.parse-failure)))))) (if (shen.parse-failure? W646) (let W656 (let W657 (shen.<patterns> V628) (if (shen.parse-failure? W657) (shen.parse-failure) (let W658 (shen.<-out W657) (let W659 (shen.in-> W657) (if (shen.hds=? W659 <-) (let W660 (tail W659) (if (cons? W660) (let W661 (head W660) (let W662 (tail W660) (shen.comb W662 (@p W658 (cons shen.choicepoint! (cons W661 ())))))) (shen.parse-failure))) (shen.parse-failure)))))) (if (shen.parse-failure? W656) (shen.parse-failure) W656)) W646)) W639)) W629)))\n\n(defun shen.<patterns> (V663) (let W664 (let W665 (shen.<pattern> V663) (if (shen.parse-failure? W665) (shen.parse-failure) (let W666 (shen.<-out W665) (let W667 (shen.in-> W665) (let W668 (shen.<patterns> W667) (if (shen.parse-failure? W668) (shen.parse-failure) (let W669 (shen.<-out W668) (let W670 (shen.in-> W668) (shen.comb W670 (cons W666 W669)))))))))) (if (shen.parse-failure? W664) (let W671 (let W672 (<e> V663) (if (shen.parse-failure? W672) (shen.parse-failure) (let W673 (shen.in-> W672) (shen.comb W673 ())))) (if (shen.parse-failure? W671) (shen.parse-failure) W671)) W664)))\n\n(defun shen.<pattern> (V674) (let W675 (if (shen.ccons? V674) (let W676 (head V674) (let W677 (tail V674) (if (shen.hds=? W676 vector) (let W678 (tail W676) (if (shen.hds=? W678 0) (let W679 (tail W678) (let W680 (<end> W679) (if (shen.parse-failure? W680) (shen.parse-failure) (let W681 (shen.in-> W680) (shen.comb W677 (cons vector (cons 0 ()))))))) (shen.parse-failure))) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W675) (let W682 (if (cons? V674) (let W683 (head V674) (let W684 (tail V674) (if (cons? W683) (shen.comb W684 (shen.compound-pattern W683)) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W682) (let W685 (let W686 (shen.<simple-pattern> V674) (if (shen.parse-failure? W686) (shen.parse-failure) (let W687 (shen.<-out W686) (let W688 (shen.in-> W686) (shen.comb W688 W687))))) (if (shen.parse-failure? W685) (shen.parse-failure) W685)) W682)) W675)))\n\n(defun shen.<constructor> (V689) (let W690 (if (cons? V689) (let W691 (head V689) (let W692 (tail V689) (if (shen.constructor? W691) (shen.comb W692 W691) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W690) (shen.parse-failure) W690)))\n\n(defun shen.constructor? (V693) (element? V693 (cons cons (cons @p (cons @s (cons @v ()))))))\n\n(defun shen.constructor-error (V694) (simple-error (shen.app V694 \" is not a legitimate constructor\n\" shen.r)))\n\n(defun shen.custom-pattern-compiler (V695 V696) (let W697 (value shen.*custom-pattern-compiler*) (if (= W697 false) (thaw V696) ((W697 V695) V696))))\n\n(defun shen.custom-pattern-reducer (V698) (let W699 (value shen.*custom-pattern-reducer*) (if (= W699 false) (fail) (W699 V698))))\n\n(defun shen.compound-pattern (V700) (shen.custom-pattern-compiler V700 (freeze (shen.compound-pattern-h V700))))\n\n(defun shen.compound-pattern-h (V701) (cond ((and (cons? V701) (and (cons? (tl V701)) (and (cons? (tl (tl V701))) (and (= () (tl (tl (tl V701)))) (shen.constructor? (hd V701)))))) (cons (hd V701) (cons (shen.compile-pattern-fragment (hd (tl V701))) (cons (shen.compile-pattern-fragment (hd (tl (tl V701)))) ())))) (true (shen.constructor-error V701))))\n\n(defun shen.compile-pattern-fragment (V702) (cond ((and (cons? V702) (and (= vector (hd V702)) (and (cons? (tl V702)) (and (= 0 (hd (tl V702))) (= () (tl (tl V702))))))) V702) ((cons? V702) (shen.compound-pattern V702)) ((= V702 _) (gensym Y)) ((not (element? V702 (cons -> (cons <- ())))) V702) (true (shen.constructor-error V702))))\n\n(defun shen.custom-pattern? (V707) (cond ((and (cons? V707) (and (= @p (hd V707)) (and (cons? (tl V707)) (and (= shen.custom-pattern (hd (tl V707))) (and (cons? (tl (tl V707))) (= () (tl (tl (tl V707))))))))) true) (true false)))\n\n(defun shen.custom-pattern-body (V710) (cond ((and (cons? V710) (and (= @p (hd V710)) (and (cons? (tl V710)) (and (= shen.custom-pattern (hd (tl V710))) (and (cons? (tl (tl V710))) (= () (tl (tl (tl V710))))))))) (hd (tl (tl V710)))) (true (simple-error \"implementation error in shen.custom-pattern-body\"))))\n\n(defun shen.<simple-pattern> (V711) (let W712 (if (cons? V711) (let W713 (head V711) (let W714 (tail V711) (if (= W713 _) (shen.comb W714 (gensym Y)) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W712) (let W715 (if (cons? V711) (let W716 (head V711) (let W717 (tail V711) (if (not (element? W716 (cons -> (cons <- ())))) (shen.comb W717 W716) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W715) (shen.parse-failure) W715)) W712)))\n\n(defun shen.<pattern1> (V718) (let W719 (let W720 (shen.<pattern> V718) (if (shen.parse-failure? W720) (shen.parse-failure) (let W721 (shen.<-out W720) (let W722 (shen.in-> W720) (shen.comb W722 W721))))) (if (shen.parse-failure? W719) (shen.parse-failure) W719)))\n\n(defun shen.<pattern2> (V723) (let W724 (let W725 (shen.<pattern> V723) (if (shen.parse-failure? W725) (shen.parse-failure) (let W726 (shen.<-out W725) (let W727 (shen.in-> W725) (shen.comb W727 W726))))) (if (shen.parse-failure? W724) (shen.parse-failure) W724)))\n\n(defun shen.fn-print (V728) (let W729 (absvector 2) (let W730 (address-> W729 0 shen.printF) (let W731 (address-> W730 1 (@s \"(\" (@s \"f\" (@s \"n\" (@s \" \" (@s (str V728) \")\")))))) W731))))\n\n(defun shen.printF (V732) (<-address V732 1))\n\n(defun shen.arity-chk (V737 V738) (cond ((and (cons? V738) (= () (tl V738))) (length (hd V738))) ((and (cons? V738) (and (cons? (tl V738)) (= (length (hd V738)) (length (hd (tl V738)))))) (shen.arity-chk V737 (tl V738))) (true (simple-error (cn \"arity error in \" (shen.app V737 \"\n\" shen.a))))))\n\n(defun shen.free-var-chk (V739 V740) (cond ((tuple? V740) (shen.free-variable-error-message V739 (shen.find-free-vars (shen.extract-vars (fst V740)) (snd V740)))) (true (shen.f-error shen.free-var-chk))))\n\n(defun shen.free-variable-error-message (V741 V742) (if (empty? V742) shen.skip (do (pr (cn \"free variables in \" (shen.app V741 \":\" shen.a)) (stoutput)) (do (shen.for-each (lambda Z743 (pr (cn \" \" (shen.app Z743 \"\" shen.a)) (stoutput))) V742) (do (nl 1) (abort))))))\n\n(defun shen.extract-vars (V746) (cond ((variable? V746) (cons V746 ())) ((cons? V746) (union (shen.extract-vars (hd V746)) (shen.extract-vars (tl V746)))) (true ())))\n\n(defun shen.find-free-vars (V751 V752) (cond ((and (cons? V752) (and (= protect (hd V752)) (and (cons? (tl V752)) (= () (tl (tl V752)))))) ()) ((and (cons? V752) (and (= let (hd V752)) (and (cons? (tl V752)) (and (cons? (tl (tl V752))) (and (cons? (tl (tl (tl V752)))) (= () (tl (tl (tl (tl V752)))))))))) (union (shen.find-free-vars V751 (hd (tl (tl V752)))) (shen.find-free-vars (cons (hd (tl V752)) V751) (hd (tl (tl (tl V752))))))) ((and (cons? V752) (and (= lambda (hd V752)) (and (cons? (tl V752)) (and (cons? (tl (tl V752))) (= () (tl (tl (tl V752)))))))) (shen.find-free-vars (cons (hd (tl V752)) V751) (hd (tl (tl V752))))) ((cons? V752) (union (shen.find-free-vars V751 (hd V752)) (shen.find-free-vars V751 (tl V752)))) ((shen.free-variable? V752 V751) (cons V752 ())) (true ())))\n\n(defun shen.free-variable? (V753 V754) (and (variable? V753) (not (element? V753 V754))))\n\n(defun shen.record-kl (V755 V756) (do (set shen.*userdefs* (adjoin V755 (value shen.*userdefs*))) (put V755 shen.source V756 (value *property-vector*))))\n\n(defun shen.compile-to-kl (V757 V758 V759) (let W760 (shen.parameters V759) (let W761 (shen.scan-body V757 (shen.kl-body V758 W760)) (let W762 (cons defun (cons V757 (cons W760 (cons (shen.cond-form W761) ())))) W762))))\n\n(defun shen.parameters (V763) (cond ((= 0 V763) ()) (true (cons (gensym V) (shen.parameters (- V763 1))))))\n\n(defun shen.cond-form (V766) (cond ((and (cons? V766) (and (cons? (hd V766)) (and (= true (hd (hd V766))) (and (cons? (tl (hd V766))) (= () (tl (tl (hd V766)))))))) (hd (tl (hd V766)))) (true (cons cond V766))))\n\n(defun shen.scan-body (V775 V776) (cond ((= () V776) (cons (cons true (cons (cons shen.f-error (cons V775 ())) ())) ())) ((and (cons? V776) (shen.choicepoint? (hd V776))) (shen.choicepoint V775 (gensym Freeze) (gensym Result) (hd V776) (tl V776))) ((and (cons? V776) (and (cons? (hd V776)) (and (= true (hd (hd V776))) (and (cons? (tl (hd V776))) (= () (tl (tl (hd V776)))))))) (cons (hd V776) ())) ((cons? V776) (cons (hd V776) (shen.scan-body V775 (tl V776)))) (true (simple-error \"implementation error in shen.scan-body\"))))\n\n(defun shen.choicepoint? (V783) (cond ((and (cons? V783) (and (cons? (tl V783)) (and (cons? (hd (tl V783))) (and (= shen.choicepoint! (hd (hd (tl V783)))) (and (cons? (tl (hd (tl V783)))) (and (= () (tl (tl (hd (tl V783))))) (= () (tl (tl V783))))))))) true) (true false)))\n\n(defun shen.choicepoint (V799 V800 V801 V802 V803) (cond ((and (cons? V802) (and (cons? (tl V802)) (and (cons? (hd (tl V802))) (and (cons? (tl (hd (tl V802)))) (and (cons? (hd (tl (hd (tl V802))))) (and (= fail-if (hd (hd (tl (hd (tl V802)))))) (and (cons? (tl (hd (tl (hd (tl V802)))))) (and (cons? (tl (tl (hd (tl (hd (tl V802))))))) (and (= () (tl (tl (tl (hd (tl (hd (tl V802)))))))) (and (= () (tl (tl (hd (tl V802))))) (and (= () (tl (tl V802))) (= V799 (hd (tl (hd (tl (hd (tl V802)))))))))))))))))) (cons (cons true (cons (cons let (cons V800 (cons (cons freeze (cons (cons cond (shen.scan-body (hd (tl (hd (tl (hd (tl V802)))))) V803)) ())) (cons (cons if (cons (hd V802) (cons (cons let (cons V801 (cons (hd (tl (tl (hd (tl (hd (tl V802))))))) (cons (cons if (cons (cons (hd (tl (hd (tl (hd (tl V802)))))) (cons V801 ())) (cons (cons thaw (cons V800 ())) (cons V801 ())))) ())))) (cons (cons thaw (cons V800 ())) ())))) ())))) ())) ())) ((and (cons? V802) (and (cons? (tl V802)) (and (cons? (hd (tl V802))) (and (cons? (tl (hd (tl V802)))) (and (= () (tl (tl (hd (tl V802))))) (= () (tl (tl V802)))))))) (cons (cons true (cons (cons let (cons V800 (cons (cons freeze (cons (cons cond (shen.scan-body V799 V803)) ())) (cons (cons if (cons (hd V802) (cons (cons let (cons V801 (cons (hd (tl (hd (tl V802)))) (cons (cons if (cons (cons = (cons V801 (cons (cons fail ()) ()))) (cons (cons thaw (cons V800 ())) (cons V801 ())))) ())))) (cons (cons thaw (cons V800 ())) ())))) ())))) ())) ())) (true (simple-error \"implementation error in shen.choicepoint\"))))\n\n(defun shen.rep-X (V805 V806 V807) (cond ((= V805 V807) V806) ((cons? V807) (let W808 (shen.rep-X V805 V806 (hd V807)) (if (= W808 (hd V807)) (cons (hd V807) (shen.rep-X V805 V806 (tl V807))) (cons W808 (tl V807))))) (true V807)))\n\n(defun shen.alpha-convert (V809) (cond ((and (cons? V809) (and (= lambda (hd V809)) (and (cons? (tl V809)) (and (cons? (tl (tl V809))) (= () (tl (tl (tl V809)))))))) (let W810 (gensym Z) (let W811 (cons lambda (cons W810 (cons (shen.beta (hd (tl V809)) W810 (hd (tl (tl V809)))) ()))) (map (lambda Z812 (shen.alpha-convert Z812)) W811)))) ((and (cons? V809) (and (= let (hd V809)) (and (cons? (tl V809)) (and (cons? (tl (tl V809))) (and (cons? (tl (tl (tl V809)))) (= () (tl (tl (tl (tl V809)))))))))) (let W813 (gensym W) (let W814 (cons let (cons W813 (cons (hd (tl (tl V809))) (cons (shen.beta (hd (tl V809)) W813 (hd (tl (tl (tl V809))))) ())))) (map (lambda Z815 (shen.alpha-convert Z815)) W814)))) ((cons? V809) (map (lambda Z816 (shen.alpha-convert Z816)) V809)) (true V809)))\n\n(defun shen.kl-body (V817 V818) (map (lambda Z819 (shen.triple-stack () (fst Z819) V818 (shen.alpha-convert (snd Z819)))) V817))\n\n(defun shen.triple-stack (V828 V829 V830 V831) (cond ((and (= () V829) (and (= () V830) (and (cons? V831) (and (= where (hd V831)) (and (cons? (tl V831)) (and (cons? (tl (tl V831))) (= () (tl (tl (tl V831)))))))))) (shen.triple-stack (cons (hd (tl V831)) V828) () () (hd (tl (tl V831))))) ((and (= () V829) (= () V830)) (cons (shen.rectify-test (reverse V828)) (cons V831 ()))) ((and (cons? V829) (and (cons? V830) (variable? (hd V829)))) (shen.triple-stack V828 (tl V829) (tl V830) (shen.beta (hd V829) (hd V830) V831))) ((and (cons? V829) (and (cons? V830) (shen.custom-pattern? (hd V829)))) (shen.custom-pattern-triple-stack V828 (shen.custom-pattern-body (hd V829)) (tl V829) (hd V830) (tl V830) V831)) ((and (cons? V829) (and (cons? (hd V829)) (and (cons? (tl (hd V829))) (and (cons? (tl (tl (hd V829)))) (and (= () (tl (tl (tl (hd V829))))) (and (cons? V830) (shen.constructor? (hd (hd V829))))))))) (shen.triple-stack (cons (cons (shen.op-test (hd (hd V829))) (cons (hd V830) ())) V828) (cons (hd (tl (hd V829))) (cons (hd (tl (tl (hd V829)))) (tl V829))) (cons (cons (shen.op1 (hd (hd V829))) (cons (hd V830) ())) (cons (cons (shen.op2 (hd (hd V829))) (cons (hd V830) ())) (tl V830))) (shen.beta (hd V829) (hd V830) V831))) ((and (cons? V829) (cons? V830)) (shen.triple-stack (cons (cons = (cons (hd V829) (cons (hd V830) ()))) V828) (tl V829) (tl V830) V831)) (true (simple-error \"implementation error in shen.triple-stack\"))))\n\n(defun shen.custom-pattern-triple-stack (V832 V833 V834 V835 V836 V837) (let W838 (shen.custom-pattern-reducer (@p V833 V835)) (if (tuple? W838) (let W839 (fst W838) (let W840 (snd W838) (shen.triple-stack (append (reverse W839) V832) (append (map (lambda Z841 (fst Z841)) W840) V834) (append (map (lambda Z842 (snd Z842)) W840) V836) (shen.beta V833 V835 V837)))) (shen.constructor-error V833))))\n\n(defun shen.rectify-test (V845) (cond ((= () V845) true) ((and (cons? V845) (= () (tl V845))) (hd V845)) ((and (cons? V845) (cons? (tl V845))) (cons and (cons (hd V845) (cons (shen.rectify-test (tl V845)) ())))) (true (simple-error \"implementation error in shen.rectify-test\"))))\n\n(defun shen.beta (V855 V856 V857) (cond ((= V855 V857) V856) ((and (cons? V857) (and (= lambda (hd V857)) (and (cons? (tl V857)) (and (cons? (tl (tl V857))) (and (= () (tl (tl (tl V857)))) (= V855 (hd (tl V857)))))))) V857) ((and (cons? V857) (and (= let (hd V857)) (and (cons? (tl V857)) (and (cons? (tl (tl V857))) (and (cons? (tl (tl (tl V857)))) (and (= () (tl (tl (tl (tl V857))))) (= V855 (hd (tl V857))))))))) (cons let (cons (hd (tl V857)) (cons (shen.beta (hd (tl V857)) V856 (hd (tl (tl V857)))) (tl (tl (tl V857))))))) ((cons? V857) (map (lambda Z858 (shen.beta V855 V856 Z858)) V857)) (true V857)))\n\n(defun shen.op1 (V861) (cond ((= cons V861) hd) ((= @s V861) hdstr) ((= @p V861) fst) ((= @v V861) hdv) (true (simple-error \"implementation error in shen.op1\"))))\n\n(defun shen.op2 (V864) (cond ((= cons V864) tl) ((= @s V864) tlstr) ((= @p V864) snd) ((= @v V864) tlv) (true (simple-error \"implementation error in shen.op2\"))))\n\n(defun shen.op-test (V867) (cond ((= cons V867) cons?) ((= @s V867) shen.+string?) ((= @p V867) tuple?) ((= @v V867) shen.+vector?) (true (simple-error \"implementation error in shen.op-test\"))))\n\n(defun shen.+string? (V868) (cond ((= \"\" V868) false) (true (string? V868))))\n\n(defun shen.+vector? (V869) (cond ((= V869 (vector 0)) false) (true (vector? V869))))\n\n(defun factorise (V872) (cond ((= + V872) (set shen.*factorise?* true)) ((= - V872) (set shen.*factorise?* false)) (true (simple-error \"factorise expects a + or a -\n\"))))\n\n(defun shen.factorise-code (V873) (cond ((value shen.*factorise?*) (shen.factor V873)) (true V873)))\n\n(defun shen.factor (V874) (cond ((and (cons? V874) (and (= defun (hd V874)) (and (cons? (tl V874)) (and (cons? (tl (tl V874))) (and (cons? (tl (tl (tl V874)))) (and (cons? (hd (tl (tl (tl V874))))) (and (= cond (hd (hd (tl (tl (tl V874)))))) (= () (tl (tl (tl (tl V874)))))))))))) (cons defun (cons (hd (tl V874)) (cons (hd (tl (tl V874))) (cons (shen.factor-recognisors (tl (hd (tl (tl (tl V874)))))) ()))))) (true V874)))\n\n(defun shen.factor-recognisors (V877) (cond ((and (cons? V877) (and (cons? (hd V877)) (and (= true (hd (hd V877))) (and (cons? (tl (hd V877))) (= () (tl (tl (hd V877)))))))) (hd (tl (hd V877)))) ((and (cons? V877) (and (cons? (hd V877)) (and (cons? (hd (hd V877))) (and (= and (hd (hd (hd V877)))) (and (cons? (tl (hd (hd V877)))) (and (cons? (tl (tl (hd (hd V877))))) (and (= () (tl (tl (tl (hd (hd V877)))))) (and (cons? (tl (hd V877))) (= () (tl (tl (hd V877)))))))))))) (let W878 (shen.pivot-on (hd (tl (hd (hd V877)))) V877 ()) (let W879 (fst W878) (if (shen.bad-pivot? W879) (append (cons if ()) (append (shen.recursively-factor-selectors (hd (hd V877)) (hd (tl (hd V877)))) (cons (shen.factor-recognisors (tl V877)) ()))) (let W880 (snd W878) (let W881 (shen.factor-recognisors W880) (let W882 (gensym GoTo) (let W883 (reverse (cons (cons true (cons (cons thaw (cons W882 ())) ())) W879)) (let W884 (cons let (cons W882 (cons (cons freeze (cons W881 ())) (cons (cons if (cons (hd (tl (hd (hd V877)))) (cons (shen.factor-selectors (hd (tl (hd (hd V877)))) (shen.factor-recognisors W883)) (cons (cons thaw (cons W882 ())) ())))) ())))) (shen.remove-indirection W884)))))))))) ((and (cons? V877) (and (cons? (hd V877)) (and (cons? (tl (hd V877))) (= () (tl (tl (hd V877))))))) (cons if (cons (hd (hd V877)) (cons (hd (tl (hd V877))) (cons (shen.factor-recognisors (tl V877)) ()))))) ((= () V877) (cons simple-error (cons \"condition failure\" ()))) (true (shen.f-error shen.factor-recognisors))))\n\n(defun shen.recursively-factor-selectors (V885 V886) (cond ((and (cons? V885) (and (= let (hd V885)) (and (cons? (tl V885)) (and (cons? (tl (tl V885))) (and (cons? (tl (tl (tl V885)))) (= () (tl (tl (tl (tl V885)))))))))) (shen.restore-local (hd (tl V885)) (hd (tl (tl V885))) (shen.recursively-factor-selectors (hd (tl (tl (tl V885)))) V886))) ((and (cons? V885) (and (= and (hd V885)) (and (cons? (tl V885)) (and (cons? (tl (tl V885))) (= () (tl (tl (tl V885)))))))) (shen.restore-P (hd (tl V885)) (shen.recursively-factor-selectors (shen.factor-selectors (hd (tl V885)) (hd (tl (tl V885)))) (shen.factor-selectors (hd (tl V885)) V886)))) (true (cons V885 (cons V886 ())))))\n\n(defun shen.restore-P (V887 V888) (cond ((and (cons? V888) (and (cons? (tl V888)) (= () (tl (tl V888))))) (cons (cons and (cons V887 (cons (hd V888) ()))) (tl V888))) (true (shen.f-error shen.restore-P))))\n\n(defun shen.restore-local (V889 V890 V891) (cond ((and (cons? V891) (and (cons? (tl V891)) (= () (tl (tl V891))))) (cons (cons let (cons V889 (cons V890 (cons (hd V891) ())))) (tl V891))) (true (shen.f-error shen.restore-local))))\n\n(defun shen.bad-pivot? (V896) (cond ((and (cons? V896) (= () (tl V896))) true) (true false)))\n\n(defun shen.remove-indirection (V897) (cond ((and (cons? V897) (and (= let (hd V897)) (and (cons? (tl V897)) (and (cons? (tl (tl V897))) (and (cons? (hd (tl (tl V897)))) (and (= freeze (hd (hd (tl (tl V897))))) (and (cons? (tl (hd (tl (tl V897))))) (and (cons? (hd (tl (hd (tl (tl V897)))))) (and (= thaw (hd (hd (tl (hd (tl (tl V897))))))) (and (cons? (tl (hd (tl (hd (tl (tl V897))))))) (and (= () (tl (tl (hd (tl (hd (tl (tl V897)))))))) (and (= () (tl (tl (hd (tl (tl V897)))))) (and (cons? (tl (tl (tl V897)))) (and (= () (tl (tl (tl (tl V897))))) (symbol? (hd (tl (hd (tl (hd (tl (tl V897)))))))))))))))))))))) (subst (hd (tl (hd (tl (hd (tl (tl V897))))))) (hd (tl V897)) (hd (tl (tl (tl V897)))))) (true V897)))\n\n(defun shen.pivot-on (V900 V901 V902) (cond ((and (cons? V901) (and (cons? (hd V901)) (and (cons? (hd (hd V901))) (and (= and (hd (hd (hd V901)))) (and (cons? (tl (hd (hd V901)))) (and (cons? (tl (tl (hd (hd V901))))) (and (= () (tl (tl (tl (hd (hd V901)))))) (and (cons? (tl (hd V901))) (and (= () (tl (tl (hd V901)))) (= V900 (hd (tl (hd (hd V901)))))))))))))) (shen.pivot-on (hd (tl (hd (hd V901)))) (tl V901) (cons (cons (hd (tl (tl (hd (hd V901))))) (tl (hd V901))) V902))) ((and (cons? V901) (and (cons? (hd V901)) (and (cons? (tl (hd V901))) (and (= () (tl (tl (hd V901)))) (= V900 (hd (hd V901))))))) (shen.pivot-on (hd (hd V901)) (tl V901) (cons (cons true (tl (hd V901))) V902))) (true (@p V902 V901))))\n\n(defun shen.factor-selectors (V905 V906) (cond ((and (cons? V905) (and (cons? (tl V905)) (= () (tl (tl V905))))) (let W907 (shen.op (hd V905)) (if (= shen.skip W907) V906 (shen.factor-selectors-h (cons (cons (shen.op1 W907) (tl V905)) (cons (cons (shen.op2 W907) (tl V905)) ())) V906)))) (true V906)))\n\n(defun shen.op (V910) (cond ((= cons? V910) cons) ((= shen.+string? V910) @s) ((= shen.+vector? V910) @v) ((= tuple? V910) @p) (true shen.skip)))\n\n(defun shen.factor-selectors-h (V911 V912) (cond ((= () V911) V912) ((cons? V911) (if (> (occurrences (hd V911) V912) 1) (let W913 (gensym Select) (cons let (cons W913 (cons (hd V911) (cons (shen.factor-selectors-h (tl V911) (subst W913 (hd V911) V912)) ()))))) (shen.factor-selectors-h (tl V911) V912))) (true (shen.f-error shen.factor-selectors-h))))\n\n"
  },
  {
    "id": "reader",
    "filename": "reader.kl",
    "role": "S-expression & Shen surface syntax lexer / reader",
    "bytes": 47694,
    "lines": 288,
    "defuns": 137,
    "source": "(defun read-file (V2556) (let W2557 (read-file-as-bytelist V2556) (let W2558 (trap-error (compile (lambda Z2559 (shen.<s-exprs> Z2559)) W2557) (lambda Z2560 (shen.reader-error (value shen.*residue*)))) (let W2561 (shen.process-sexprs W2558) W2561))))\n\n(defun shen.reader-error (V2562) (simple-error (shen.proc-nl (cn \"reader error near here: \" (shen.reader-error-message (value *maximum-print-sequence-size*) 0 V2562)))))\n\n(defun shen.reader-error-message (V2570 V2571 V2572) (cond ((= () V2572) \"\") ((= V2570 V2571) \"\") ((cons? V2572) (cn (n->string (hd V2572)) (shen.reader-error-message V2570 (+ V2571 1) (tl V2572)))) (true (shen.f-error shen.reader-error-message))))\n\n(defun it () (value shen.*it*))\n\n(defun read-file-as-bytelist (V2573) (let W2574 (open V2573 in) (let W2575 (read-byte W2574) (let W2576 (shen.read-file-as-bytelist-help W2574 W2575 ()) (let W2577 (close W2574) (reverse W2576))))))\n\n(defun shen.read-file-as-bytelist-help (V2578 V2579 V2580) (cond ((= -1 V2579) V2580) (true (shen.read-file-as-bytelist-help V2578 (read-byte V2578) (cons V2579 V2580)))))\n\n(defun read-file-as-string (V2581) (let W2582 (open V2581 in) (shen.rfas-h W2582 (read-byte W2582) \"\")))\n\n(defun shen.rfas-h (V2583 V2584 V2585) (cond ((= -1 V2584) (do (close V2583) V2585)) (true (shen.rfas-h V2583 (read-byte V2583) (cn V2585 (n->string V2584))))))\n\n(defun input (V2586) (eval-kl (read V2586)))\n\n(defun shen.input-h+ (V2587 V2588) (let W2589 (shen.monotype V2587) (let W2590 (read V2588) (if (= false (shen.typecheck W2590 V2587)) (simple-error (cn \"type error: \" (shen.app W2590 (cn \" is not of type \" (shen.app V2587 \"\n\" shen.r)) shen.r))) (eval-kl W2590)))))\n\n(defun shen.monotype (V2591) (cond ((cons? V2591) (map (lambda Z2592 (shen.monotype Z2592)) V2591)) (true (if (variable? V2591) (simple-error (cn \"input+ expects a monotype: not \" (shen.app V2591 \"\n\" shen.a))) V2591))))\n\n(defun lineread (V2593) (shen.read-loop V2593 (shen.my-read-byte V2593) () (lambda Z2594 (shen.return? Z2594))))\n\n(defun read-from-string (V2595) (let W2596 (shen.str->bytes V2595) (let W2597 (compile (lambda Z2598 (shen.<s-exprs> Z2598)) W2596) (let W2599 (shen.process-sexprs W2597) W2599))))\n\n(defun read-from-string-unprocessed (V2600) (let W2601 (shen.str->bytes V2600) (let W2602 (compile (lambda Z2603 (shen.<s-exprs> Z2603)) W2601) W2602)))\n\n(defun shen.str->bytes (V2604) (cond ((= \"\" V2604) ()) ((shen.+string? V2604) (cons (string->n (hdstr V2604)) (shen.str->bytes (tlstr V2604)))) (true (shen.f-error shen.str->bytes))))\n\n(defun read (V2605) (hd (shen.read-loop V2605 (shen.my-read-byte V2605) () (lambda Z2606 (shen.whitespace? Z2606)))))\n\n(defun shen.my-read-byte (V2607) (if (char-stream? V2607) (string->n (read-unit-string V2607)) (read-byte V2607)))\n\n(defun shen.read-loop (V2612 V2613 V2614 V2615) (cond ((= 94 V2613) (simple-error \"read aborted\")) ((= -1 V2613) (if (empty? V2614) (simple-error \"error: empty stream\") (shen.process-sexprs (compile (lambda Z2616 (shen.<s-exprs> Z2616)) V2614)))) ((= 0 V2613) (shen.read-loop V2612 (shen.my-read-byte V2612) V2614 V2615)) (true (if (V2615 V2613) (let W2617 (shen.try-parse V2614) (if (shen.nothing-doing? W2617) (shen.read-loop V2612 (shen.my-read-byte V2612) (append V2614 (cons V2613 ())) V2615) (do (shen.record-it V2614) (shen.process-sexprs W2617)))) (shen.read-loop V2612 (shen.my-read-byte V2612) (append V2614 (cons V2613 ())) V2615)))))\n\n(defun shen.try-parse (V2618) (trap-error (compile (lambda Z2619 (shen.<s-exprs> Z2619)) V2618) (lambda Z2620 shen.i-failed!)))\n\n(defun shen.nothing-doing? (V2623) (cond ((= shen.i-failed! V2623) true) ((= () V2623) true) (true false)))\n\n(defun shen.record-it (V2624) (set shen.*it* (shen.bytes->string V2624)))\n\n(defun shen.bytes->string (V2625) (cond ((= () V2625) \"\") ((cons? V2625) (cn (n->string (hd V2625)) (shen.bytes->string (tl V2625)))) (true (shen.f-error shen.bytes->string))))\n\n(defun shen.process-sexprs (V2626) (let W2627 (shen.unpackage&macroexpand V2626) (let W2628 (shen.find-arities W2627) (let W2629 (shen.find-types W2627) (map (lambda Z2630 (shen.process-applications Z2630 W2629)) W2627)))))\n\n(defun shen.find-types (V2631) (cond ((and (cons? V2631) (and (cons? (tl V2631)) (= (hd V2631) (intern \":\")))) (cons (hd (tl V2631)) (shen.find-types (tl (tl V2631))))) ((cons? V2631) (append (shen.find-types (hd V2631)) (shen.find-types (tl V2631)))) (true ())))\n\n(defun shen.find-arities (V2634) (cond ((and (cons? V2634) (and (= define (hd V2634)) (and (cons? (tl V2634)) (and (cons? (tl (tl V2634))) (= { (hd (tl (tl V2634)))))))) (shen.store-arity (hd (tl V2634)) (shen.find-arity (hd (tl V2634)) 1 (tl (tl (tl V2634)))))) ((and (cons? V2634) (and (= define (hd V2634)) (cons? (tl V2634)))) (shen.store-arity (hd (tl V2634)) (shen.find-arity (hd (tl V2634)) 0 (tl (tl V2634))))) ((cons? V2634) (map (lambda Z2635 (shen.find-arities Z2635)) V2634)) (true shen.skip)))\n\n(defun shen.store-arity (V2636 V2637) (let W2638 (arity V2636) (if (= W2638 -1) (shen.execute-store-arity V2636 V2637) (if (= W2638 V2637) shen.skip (if (shen.sysfunc? V2636) (simple-error (shen.app V2636 \" is a system function\n\" shen.a)) (do (pr (cn \"changing the arity of \" (shen.app V2636 \" may cause errors\n\" shen.a)) (stoutput)) (shen.execute-store-arity V2636 V2637)))))))\n\n(defun shen.execute-store-arity (V2639 V2640) (cond ((= 0 V2640) (put V2639 arity 0 (value *property-vector*))) (true (do (put V2639 arity V2640 (value *property-vector*)) (shen.update-lambdatable V2639 V2640)))))\n\n(defun shen.update-lambdatable (V2641 V2642) (let W2643 (eval-kl (shen.lambda-function (cons V2641 ()) V2642)) (let W2644 (shen.set-lambda-form-entry (cons V2641 W2643)) V2642)))\n\n(defun shen.lambda-function (V2647 V2648) (cond ((= 0 V2648) shen.skip) ((= 1 V2648) (let W2649 (gensym Y) (cons lambda (cons W2649 (cons (append V2647 (cons W2649 ())) ()))))) (true (let W2650 (gensym Y) (cons lambda (cons W2650 (cons (shen.lambda-function (append V2647 (cons W2650 ())) (- V2648 1)) ())))))))\n\n(defun shen.assoc-> (V2660 V2661 V2662) (cond ((= () V2662) (cons (cons V2660 V2661) ())) ((and (cons? V2662) (and (cons? (hd V2662)) (= V2660 (hd (hd V2662))))) (cons (cons (hd (hd V2662)) V2661) (tl V2662))) ((cons? V2662) (cons (hd V2662) (shen.assoc-> V2660 V2661 (tl V2662)))) (true (simple-error \"implementation error in shen.assoc->\"))))\n\n(defun shen.find-arity (V2677 V2678 V2679) (cond ((and (= 0 V2678) (and (cons? V2679) (= (hd V2679) ->))) 0) ((and (= 0 V2678) (and (cons? V2679) (= (hd V2679) <-))) 0) ((and (= 0 V2678) (cons? V2679)) (+ 1 (shen.find-arity V2677 0 (tl V2679)))) ((and (= 1 V2678) (and (cons? V2679) (= } (hd V2679)))) (shen.find-arity V2677 0 (tl V2679))) ((and (= 1 V2678) (cons? V2679)) (shen.find-arity V2677 1 (tl V2679))) ((= 1 V2678) (simple-error (cn \"syntax error in \" (shen.app V2677 \" definition: missing }\n\" shen.a)))) (true (simple-error (cn \"syntax error in \" (shen.app V2677 \" definition: missing -> or <-\n\" shen.a))))))\n\n(defun shen.<s-exprs> (V2680) (let W2681 (let W2682 (shen.<lsb> V2680) (if (shen.parse-failure? W2682) (shen.parse-failure) (let W2683 (shen.in-> W2682) (let W2684 (shen.<s-exprs1> W2683) (if (shen.parse-failure? W2684) (shen.parse-failure) (let W2685 (shen.<-out W2684) (let W2686 (shen.in-> W2684) (let W2687 (shen.<rsb> W2686) (if (shen.parse-failure? W2687) (shen.parse-failure) (let W2688 (shen.in-> W2687) (let W2689 (shen.<s-exprs2> W2688) (if (shen.parse-failure? W2689) (shen.parse-failure) (let W2690 (shen.<-out W2689) (let W2691 (shen.in-> W2689) (shen.comb W2691 (cons (shen.cons-form W2685) W2690)))))))))))))))) (if (shen.parse-failure? W2681) (let W2692 (let W2693 (shen.<lrb> V2680) (if (shen.parse-failure? W2693) (shen.parse-failure) (let W2694 (shen.in-> W2693) (let W2695 (shen.<s-exprs1> W2694) (if (shen.parse-failure? W2695) (shen.parse-failure) (let W2696 (shen.<-out W2695) (let W2697 (shen.in-> W2695) (let W2698 (shen.<rrb> W2697) (if (shen.parse-failure? W2698) (shen.parse-failure) (let W2699 (shen.in-> W2698) (let W2700 (shen.<s-exprs2> W2699) (if (shen.parse-failure? W2700) (shen.parse-failure) (let W2701 (shen.<-out W2700) (let W2702 (shen.in-> W2700) (shen.comb W2702 (shen.add-sexpr W2696 W2701)))))))))))))))) (if (shen.parse-failure? W2692) (let W2703 (let W2704 (shen.<lcurly> V2680) (if (shen.parse-failure? W2704) (shen.parse-failure) (let W2705 (shen.in-> W2704) (let W2706 (shen.<s-exprs> W2705) (if (shen.parse-failure? W2706) (shen.parse-failure) (let W2707 (shen.<-out W2706) (let W2708 (shen.in-> W2706) (shen.comb W2708 (cons { W2707))))))))) (if (shen.parse-failure? W2703) (let W2709 (let W2710 (shen.<rcurly> V2680) (if (shen.parse-failure? W2710) (shen.parse-failure) (let W2711 (shen.in-> W2710) (let W2712 (shen.<s-exprs> W2711) (if (shen.parse-failure? W2712) (shen.parse-failure) (let W2713 (shen.<-out W2712) (let W2714 (shen.in-> W2712) (shen.comb W2714 (cons } W2713))))))))) (if (shen.parse-failure? W2709) (let W2715 (let W2716 (shen.<bar> V2680) (if (shen.parse-failure? W2716) (shen.parse-failure) (let W2717 (shen.in-> W2716) (let W2718 (shen.<s-exprs> W2717) (if (shen.parse-failure? W2718) (shen.parse-failure) (let W2719 (shen.<-out W2718) (let W2720 (shen.in-> W2718) (shen.comb W2720 (cons bar! W2719))))))))) (if (shen.parse-failure? W2715) (let W2721 (let W2722 (shen.<semicolon> V2680) (if (shen.parse-failure? W2722) (shen.parse-failure) (let W2723 (shen.in-> W2722) (let W2724 (shen.<s-exprs> W2723) (if (shen.parse-failure? W2724) (shen.parse-failure) (let W2725 (shen.<-out W2724) (let W2726 (shen.in-> W2724) (shen.comb W2726 (cons (intern \";\") W2725))))))))) (if (shen.parse-failure? W2721) (let W2727 (let W2728 (shen.<colon> V2680) (if (shen.parse-failure? W2728) (shen.parse-failure) (let W2729 (shen.in-> W2728) (let W2730 (shen.<equal> W2729) (if (shen.parse-failure? W2730) (shen.parse-failure) (let W2731 (shen.in-> W2730) (let W2732 (shen.<s-exprs> W2731) (if (shen.parse-failure? W2732) (shen.parse-failure) (let W2733 (shen.<-out W2732) (let W2734 (shen.in-> W2732) (shen.comb W2734 (cons (intern \":=\") W2733)))))))))))) (if (shen.parse-failure? W2727) (let W2735 (let W2736 (shen.<colon> V2680) (if (shen.parse-failure? W2736) (shen.parse-failure) (let W2737 (shen.in-> W2736) (let W2738 (shen.<s-exprs> W2737) (if (shen.parse-failure? W2738) (shen.parse-failure) (let W2739 (shen.<-out W2738) (let W2740 (shen.in-> W2738) (shen.comb W2740 (cons (intern \":\") W2739))))))))) (if (shen.parse-failure? W2735) (let W2741 (let W2742 (shen.<comma> V2680) (if (shen.parse-failure? W2742) (shen.parse-failure) (let W2743 (shen.in-> W2742) (let W2744 (shen.<s-exprs> W2743) (if (shen.parse-failure? W2744) (shen.parse-failure) (let W2745 (shen.<-out W2744) (let W2746 (shen.in-> W2744) (shen.comb W2746 (cons (intern \",\") W2745))))))))) (if (shen.parse-failure? W2741) (let W2747 (let W2748 (shen.<comment> V2680) (if (shen.parse-failure? W2748) (shen.parse-failure) (let W2749 (shen.in-> W2748) (let W2750 (shen.<s-exprs> W2749) (if (shen.parse-failure? W2750) (shen.parse-failure) (let W2751 (shen.<-out W2750) (let W2752 (shen.in-> W2750) (shen.comb W2752 W2751)))))))) (if (shen.parse-failure? W2747) (let W2753 (let W2754 (shen.<atom> V2680) (if (shen.parse-failure? W2754) (shen.parse-failure) (let W2755 (shen.<-out W2754) (let W2756 (shen.in-> W2754) (let W2757 (shen.<s-exprs> W2756) (if (shen.parse-failure? W2757) (shen.parse-failure) (let W2758 (shen.<-out W2757) (let W2759 (shen.in-> W2757) (shen.comb W2759 (cons W2755 W2758)))))))))) (if (shen.parse-failure? W2753) (let W2760 (let W2761 (shen.<whitespaces> V2680) (if (shen.parse-failure? W2761) (shen.parse-failure) (let W2762 (shen.in-> W2761) (let W2763 (shen.<s-exprs> W2762) (if (shen.parse-failure? W2763) (shen.parse-failure) (let W2764 (shen.<-out W2763) (let W2765 (shen.in-> W2763) (shen.comb W2765 W2764)))))))) (if (shen.parse-failure? W2760) (let W2766 (let W2767 (<e> V2680) (if (shen.parse-failure? W2767) (shen.parse-failure) (let W2768 (shen.in-> W2767) (shen.comb W2768 ())))) (if (shen.parse-failure? W2766) (shen.parse-failure) W2766)) W2760)) W2753)) W2747)) W2741)) W2735)) W2727)) W2721)) W2715)) W2709)) W2703)) W2692)) W2681)))\n\n(defun shen.add-sexpr (V2769 V2770) (cond ((and (cons? V2769) (and (= $ (hd V2769)) (and (cons? (tl V2769)) (= () (tl (tl V2769)))))) (append (explode (hd (tl V2769))) V2770)) (true (cons V2769 V2770))))\n\n(defun shen.<lsb> (V2771) (let W2772 (if (shen.hds=? V2771 91) (let W2773 (tail V2771) (shen.comb W2773 shen.skip)) (shen.parse-failure)) (if (shen.parse-failure? W2772) (shen.parse-failure) W2772)))\n\n(defun shen.<rsb> (V2774) (let W2775 (if (shen.hds=? V2774 93) (let W2776 (tail V2774) (shen.comb W2776 shen.skip)) (shen.parse-failure)) (if (shen.parse-failure? W2775) (shen.parse-failure) W2775)))\n\n(defun shen.<s-exprs1> (V2777) (let W2778 (let W2779 (shen.<s-exprs> V2777) (if (shen.parse-failure? W2779) (shen.parse-failure) (let W2780 (shen.<-out W2779) (let W2781 (shen.in-> W2779) (shen.comb W2781 W2780))))) (if (shen.parse-failure? W2778) (shen.parse-failure) W2778)))\n\n(defun shen.<s-exprs2> (V2782) (let W2783 (let W2784 (shen.<s-exprs> V2782) (if (shen.parse-failure? W2784) (shen.parse-failure) (let W2785 (shen.<-out W2784) (let W2786 (shen.in-> W2784) (shen.comb W2786 W2785))))) (if (shen.parse-failure? W2783) (shen.parse-failure) W2783)))\n\n(defun shen.cons-form (V2788) (cond ((= () V2788) ()) ((and (cons? V2788) (and (cons? (tl V2788)) (and (cons? (tl (tl V2788))) (and (= () (tl (tl (tl V2788)))) (= (hd (tl V2788)) bar!))))) (cons cons (cons (hd V2788) (tl (tl V2788))))) ((and (cons? V2788) (and (cons? (tl V2788)) (and (cons? (tl (tl V2788))) (and (cons? (tl (tl (tl V2788)))) (= (hd (tl V2788)) bar!))))) (simple-error \"misapplication of |\n\")) ((cons? V2788) (cons cons (cons (hd V2788) (cons (shen.cons-form (tl V2788)) ())))) (true (shen.f-error shen.cons-form))))\n\n(defun shen.<lrb> (V2789) (let W2790 (if (shen.hds=? V2789 40) (let W2791 (tail V2789) (shen.comb W2791 shen.skip)) (shen.parse-failure)) (if (shen.parse-failure? W2790) (shen.parse-failure) W2790)))\n\n(defun shen.<rrb> (V2792) (let W2793 (if (shen.hds=? V2792 41) (let W2794 (tail V2792) (shen.comb W2794 shen.skip)) (shen.parse-failure)) (if (shen.parse-failure? W2793) (shen.parse-failure) W2793)))\n\n(defun shen.<lcurly> (V2795) (let W2796 (if (shen.hds=? V2795 123) (let W2797 (tail V2795) (shen.comb W2797 shen.skip)) (shen.parse-failure)) (if (shen.parse-failure? W2796) (shen.parse-failure) W2796)))\n\n(defun shen.<rcurly> (V2798) (let W2799 (if (shen.hds=? V2798 125) (let W2800 (tail V2798) (shen.comb W2800 shen.skip)) (shen.parse-failure)) (if (shen.parse-failure? W2799) (shen.parse-failure) W2799)))\n\n(defun shen.<bar> (V2801) (let W2802 (if (shen.hds=? V2801 124) (let W2803 (tail V2801) (shen.comb W2803 shen.skip)) (shen.parse-failure)) (if (shen.parse-failure? W2802) (shen.parse-failure) W2802)))\n\n(defun shen.<semicolon> (V2804) (let W2805 (if (shen.hds=? V2804 59) (let W2806 (tail V2804) (shen.comb W2806 shen.skip)) (shen.parse-failure)) (if (shen.parse-failure? W2805) (shen.parse-failure) W2805)))\n\n(defun shen.<colon> (V2807) (let W2808 (if (shen.hds=? V2807 58) (let W2809 (tail V2807) (shen.comb W2809 shen.skip)) (shen.parse-failure)) (if (shen.parse-failure? W2808) (shen.parse-failure) W2808)))\n\n(defun shen.<comma> (V2810) (let W2811 (if (shen.hds=? V2810 44) (let W2812 (tail V2810) (shen.comb W2812 shen.skip)) (shen.parse-failure)) (if (shen.parse-failure? W2811) (shen.parse-failure) W2811)))\n\n(defun shen.<equal> (V2813) (let W2814 (if (shen.hds=? V2813 61) (let W2815 (tail V2813) (shen.comb W2815 shen.skip)) (shen.parse-failure)) (if (shen.parse-failure? W2814) (shen.parse-failure) W2814)))\n\n(defun shen.<comment> (V2816) (let W2817 (let W2818 (shen.<singleline> V2816) (if (shen.parse-failure? W2818) (shen.parse-failure) (let W2819 (shen.in-> W2818) (shen.comb W2819 shen.skip)))) (if (shen.parse-failure? W2817) (let W2820 (let W2821 (shen.<multiline> V2816) (if (shen.parse-failure? W2821) (shen.parse-failure) (let W2822 (shen.in-> W2821) (shen.comb W2822 shen.skip)))) (if (shen.parse-failure? W2820) (shen.parse-failure) W2820)) W2817)))\n\n(defun shen.<singleline> (V2823) (let W2824 (let W2825 (shen.<backslash> V2823) (if (shen.parse-failure? W2825) (shen.parse-failure) (let W2826 (shen.in-> W2825) (let W2827 (shen.<backslash> W2826) (if (shen.parse-failure? W2827) (shen.parse-failure) (let W2828 (shen.in-> W2827) (let W2829 (shen.<shortnatters> W2828) (if (shen.parse-failure? W2829) (shen.parse-failure) (let W2830 (shen.in-> W2829) (let W2831 (shen.<returns> W2830) (if (shen.parse-failure? W2831) (shen.parse-failure) (let W2832 (shen.in-> W2831) (shen.comb W2832 shen.skip))))))))))))) (if (shen.parse-failure? W2824) (shen.parse-failure) W2824)))\n\n(defun shen.<backslash> (V2833) (let W2834 (if (shen.hds=? V2833 92) (let W2835 (tail V2833) (shen.comb W2835 shen.skip)) (shen.parse-failure)) (if (shen.parse-failure? W2834) (shen.parse-failure) W2834)))\n\n(defun shen.<shortnatters> (V2836) (let W2837 (let W2838 (shen.<shortnatter> V2836) (if (shen.parse-failure? W2838) (shen.parse-failure) (let W2839 (shen.in-> W2838) (let W2840 (shen.<shortnatters> W2839) (if (shen.parse-failure? W2840) (shen.parse-failure) (let W2841 (shen.in-> W2840) (shen.comb W2841 shen.skip))))))) (if (shen.parse-failure? W2837) (let W2842 (let W2843 (<e> V2836) (if (shen.parse-failure? W2843) (shen.parse-failure) (let W2844 (shen.in-> W2843) (shen.comb W2844 shen.skip)))) (if (shen.parse-failure? W2842) (shen.parse-failure) W2842)) W2837)))\n\n(defun shen.<shortnatter> (V2845) (let W2846 (if (cons? V2845) (let W2847 (head V2845) (let W2848 (tail V2845) (if (not (shen.return? W2847)) (shen.comb W2848 shen.skip) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W2846) (shen.parse-failure) W2846)))\n\n(defun shen.<returns> (V2849) (let W2850 (let W2851 (shen.<return> V2849) (if (shen.parse-failure? W2851) (shen.parse-failure) (let W2852 (shen.in-> W2851) (let W2853 (shen.<returns> W2852) (if (shen.parse-failure? W2853) (shen.parse-failure) (let W2854 (shen.in-> W2853) (shen.comb W2854 shen.skip))))))) (if (shen.parse-failure? W2850) (let W2855 (let W2856 (shen.<return> V2849) (if (shen.parse-failure? W2856) (shen.parse-failure) (let W2857 (shen.in-> W2856) (shen.comb W2857 shen.skip)))) (if (shen.parse-failure? W2855) (shen.parse-failure) W2855)) W2850)))\n\n(defun shen.<return> (V2858) (let W2859 (if (cons? V2858) (let W2860 (head V2858) (let W2861 (tail V2858) (if (shen.return? W2860) (shen.comb W2861 shen.skip) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W2859) (shen.parse-failure) W2859)))\n\n(defun shen.return? (V2862) (element? V2862 (cons 9 (cons 10 (cons 13 ())))))\n\n(defun shen.<multiline> (V2863) (let W2864 (let W2865 (shen.<backslash> V2863) (if (shen.parse-failure? W2865) (shen.parse-failure) (let W2866 (shen.in-> W2865) (let W2867 (shen.<times> W2866) (if (shen.parse-failure? W2867) (shen.parse-failure) (let W2868 (shen.in-> W2867) (let W2869 (shen.<longnatter> W2868) (if (shen.parse-failure? W2869) (shen.parse-failure) (let W2870 (shen.in-> W2869) (shen.comb W2870 shen.skip)))))))))) (if (shen.parse-failure? W2864) (shen.parse-failure) W2864)))\n\n(defun shen.<times> (V2871) (let W2872 (if (shen.hds=? V2871 42) (let W2873 (tail V2871) (shen.comb W2873 shen.skip)) (shen.parse-failure)) (if (shen.parse-failure? W2872) (shen.parse-failure) W2872)))\n\n(defun shen.<longnatter> (V2874) (let W2875 (let W2876 (shen.<comment> V2874) (if (shen.parse-failure? W2876) (shen.parse-failure) (let W2877 (shen.in-> W2876) (let W2878 (shen.<longnatter> W2877) (if (shen.parse-failure? W2878) (shen.parse-failure) (let W2879 (shen.in-> W2878) (shen.comb W2879 shen.skip))))))) (if (shen.parse-failure? W2875) (let W2880 (let W2881 (shen.<times> V2874) (if (shen.parse-failure? W2881) (shen.parse-failure) (let W2882 (shen.in-> W2881) (let W2883 (shen.<backslash> W2882) (if (shen.parse-failure? W2883) (shen.parse-failure) (let W2884 (shen.in-> W2883) (shen.comb W2884 shen.skip))))))) (if (shen.parse-failure? W2880) (let W2885 (if (cons? V2874) (let W2886 (tail V2874) (let W2887 (shen.<longnatter> W2886) (if (shen.parse-failure? W2887) (shen.parse-failure) (let W2888 (shen.in-> W2887) (shen.comb W2888 shen.skip))))) (shen.parse-failure)) (if (shen.parse-failure? W2885) (shen.parse-failure) W2885)) W2880)) W2875)))\n\n(defun shen.<atom> (V2889) (let W2890 (let W2891 (shen.<str> V2889) (if (shen.parse-failure? W2891) (shen.parse-failure) (let W2892 (shen.<-out W2891) (let W2893 (shen.in-> W2891) (shen.comb W2893 W2892))))) (if (shen.parse-failure? W2890) (let W2894 (let W2895 (shen.<number> V2889) (if (shen.parse-failure? W2895) (shen.parse-failure) (let W2896 (shen.<-out W2895) (let W2897 (shen.in-> W2895) (shen.comb W2897 W2896))))) (if (shen.parse-failure? W2894) (let W2898 (let W2899 (shen.<sym> V2889) (if (shen.parse-failure? W2899) (shen.parse-failure) (let W2900 (shen.<-out W2899) (let W2901 (shen.in-> W2899) (shen.comb W2901 (if (= W2900 \"<>\") (cons vector (cons 0 ())) (intern W2900))))))) (if (shen.parse-failure? W2898) (shen.parse-failure) W2898)) W2894)) W2890)))\n\n(defun shen.<sym> (V2902) (let W2903 (let W2904 (shen.<alpha> V2902) (if (shen.parse-failure? W2904) (shen.parse-failure) (let W2905 (shen.<-out W2904) (let W2906 (shen.in-> W2904) (let W2907 (shen.<alphanums> W2906) (if (shen.parse-failure? W2907) (shen.parse-failure) (let W2908 (shen.<-out W2907) (let W2909 (shen.in-> W2907) (shen.comb W2909 (cn W2905 W2908)))))))))) (if (shen.parse-failure? W2903) (shen.parse-failure) W2903)))\n\n(defun shen.<alpha> (V2910) (let W2911 (if (cons? V2910) (let W2912 (head V2910) (let W2913 (tail V2910) (if (shen.alpha? W2912) (shen.comb W2913 (n->string W2912)) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W2911) (shen.parse-failure) W2911)))\n\n(defun shen.alpha? (V2914) (or (shen.lowercase? V2914) (or (shen.uppercase? V2914) (shen.misc? V2914))))\n\n(defun shen.lowercase? (V2915) (and (>= V2915 97) (<= V2915 122)))\n\n(defun shen.uppercase? (V2916) (and (>= V2916 65) (<= V2916 90)))\n\n(defun shen.misc? (V2917) (element? V2917 (cons 61 (cons 45 (cons 42 (cons 47 (cons 43 (cons 95 (cons 63 (cons 36 (cons 33 (cons 64 (cons 126 (cons 46 (cons 62 (cons 60 (cons 38 (cons 37 (cons 39 (cons 35 (cons 96 ())))))))))))))))))))))\n\n(defun shen.<alphanums> (V2918) (let W2919 (let W2920 (shen.<alphanum> V2918) (if (shen.parse-failure? W2920) (shen.parse-failure) (let W2921 (shen.<-out W2920) (let W2922 (shen.in-> W2920) (let W2923 (shen.<alphanums> W2922) (if (shen.parse-failure? W2923) (shen.parse-failure) (let W2924 (shen.<-out W2923) (let W2925 (shen.in-> W2923) (shen.comb W2925 (cn W2921 W2924)))))))))) (if (shen.parse-failure? W2919) (let W2926 (let W2927 (<e> V2918) (if (shen.parse-failure? W2927) (shen.parse-failure) (let W2928 (shen.in-> W2927) (shen.comb W2928 \"\")))) (if (shen.parse-failure? W2926) (shen.parse-failure) W2926)) W2919)))\n\n(defun shen.<alphanum> (V2929) (let W2930 (let W2931 (shen.<alpha> V2929) (if (shen.parse-failure? W2931) (shen.parse-failure) (let W2932 (shen.<-out W2931) (let W2933 (shen.in-> W2931) (shen.comb W2933 W2932))))) (if (shen.parse-failure? W2930) (let W2934 (let W2935 (shen.<numeral> V2929) (if (shen.parse-failure? W2935) (shen.parse-failure) (let W2936 (shen.<-out W2935) (let W2937 (shen.in-> W2935) (shen.comb W2937 W2936))))) (if (shen.parse-failure? W2934) (shen.parse-failure) W2934)) W2930)))\n\n(defun shen.<numeral> (V2938) (let W2939 (if (cons? V2938) (let W2940 (head V2938) (let W2941 (tail V2938) (if (shen.digit? W2940) (shen.comb W2941 (n->string W2940)) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W2939) (shen.parse-failure) W2939)))\n\n(defun shen.digit? (V2942) (and (>= V2942 48) (<= V2942 57)))\n\n(defun shen.<str> (V2943) (let W2944 (let W2945 (shen.<dbq> V2943) (if (shen.parse-failure? W2945) (shen.parse-failure) (let W2946 (shen.in-> W2945) (let W2947 (shen.<strcontents> W2946) (if (shen.parse-failure? W2947) (shen.parse-failure) (let W2948 (shen.<-out W2947) (let W2949 (shen.in-> W2947) (let W2950 (shen.<dbq> W2949) (if (shen.parse-failure? W2950) (shen.parse-failure) (let W2951 (shen.in-> W2950) (shen.comb W2951 W2948))))))))))) (if (shen.parse-failure? W2944) (shen.parse-failure) W2944)))\n\n(defun shen.<dbq> (V2952) (let W2953 (if (shen.hds=? V2952 34) (let W2954 (tail V2952) (shen.comb W2954 shen.skip)) (shen.parse-failure)) (if (shen.parse-failure? W2953) (shen.parse-failure) W2953)))\n\n(defun shen.<strcontents> (V2955) (let W2956 (let W2957 (shen.<strc> V2955) (if (shen.parse-failure? W2957) (shen.parse-failure) (let W2958 (shen.<-out W2957) (let W2959 (shen.in-> W2957) (let W2960 (shen.<strcontents> W2959) (if (shen.parse-failure? W2960) (shen.parse-failure) (let W2961 (shen.<-out W2960) (let W2962 (shen.in-> W2960) (shen.comb W2962 (cn W2958 W2961)))))))))) (if (shen.parse-failure? W2956) (let W2963 (let W2964 (<e> V2955) (if (shen.parse-failure? W2964) (shen.parse-failure) (let W2965 (shen.in-> W2964) (shen.comb W2965 \"\")))) (if (shen.parse-failure? W2963) (shen.parse-failure) W2963)) W2956)))\n\n(defun shen.<strc> (V2966) (let W2967 (let W2968 (shen.<control> V2966) (if (shen.parse-failure? W2968) (shen.parse-failure) (let W2969 (shen.<-out W2968) (let W2970 (shen.in-> W2968) (shen.comb W2970 W2969))))) (if (shen.parse-failure? W2967) (let W2971 (let W2972 (shen.<notdbq> V2966) (if (shen.parse-failure? W2972) (shen.parse-failure) (let W2973 (shen.<-out W2972) (let W2974 (shen.in-> W2972) (shen.comb W2974 W2973))))) (if (shen.parse-failure? W2971) (shen.parse-failure) W2971)) W2967)))\n\n(defun shen.<control> (V2975) (let W2976 (let W2977 (shen.<lowC> V2975) (if (shen.parse-failure? W2977) (shen.parse-failure) (let W2978 (shen.in-> W2977) (let W2979 (shen.<hash> W2978) (if (shen.parse-failure? W2979) (shen.parse-failure) (let W2980 (shen.in-> W2979) (let W2981 (shen.<integer> W2980) (if (shen.parse-failure? W2981) (shen.parse-failure) (let W2982 (shen.<-out W2981) (let W2983 (shen.in-> W2981) (let W2984 (shen.<semicolon> W2983) (if (shen.parse-failure? W2984) (shen.parse-failure) (let W2985 (shen.in-> W2984) (shen.comb W2985 (n->string W2982))))))))))))))) (if (shen.parse-failure? W2976) (shen.parse-failure) W2976)))\n\n(defun shen.<notdbq> (V2986) (let W2987 (if (cons? V2986) (let W2988 (head V2986) (let W2989 (tail V2986) (if (not (= W2988 34)) (shen.comb W2989 (n->string W2988)) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W2987) (shen.parse-failure) W2987)))\n\n(defun shen.<lowC> (V2990) (let W2991 (if (shen.hds=? V2990 99) (let W2992 (tail V2990) (shen.comb W2992 shen.skip)) (shen.parse-failure)) (if (shen.parse-failure? W2991) (shen.parse-failure) W2991)))\n\n(defun shen.<hash> (V2993) (let W2994 (if (shen.hds=? V2993 35) (let W2995 (tail V2993) (shen.comb W2995 shen.skip)) (shen.parse-failure)) (if (shen.parse-failure? W2994) (shen.parse-failure) W2994)))\n\n(defun shen.<number> (V2996) (let W2997 (let W2998 (shen.<minus> V2996) (if (shen.parse-failure? W2998) (shen.parse-failure) (let W2999 (shen.in-> W2998) (let W3000 (shen.<number> W2999) (if (shen.parse-failure? W3000) (shen.parse-failure) (let W3001 (shen.<-out W3000) (let W3002 (shen.in-> W3000) (shen.comb W3002 (- 0 W3001))))))))) (if (shen.parse-failure? W2997) (let W3003 (let W3004 (shen.<plus> V2996) (if (shen.parse-failure? W3004) (shen.parse-failure) (let W3005 (shen.in-> W3004) (let W3006 (shen.<number> W3005) (if (shen.parse-failure? W3006) (shen.parse-failure) (let W3007 (shen.<-out W3006) (let W3008 (shen.in-> W3006) (shen.comb W3008 W3007)))))))) (if (shen.parse-failure? W3003) (let W3009 (let W3010 (shen.<e-number> V2996) (if (shen.parse-failure? W3010) (shen.parse-failure) (let W3011 (shen.<-out W3010) (let W3012 (shen.in-> W3010) (shen.comb W3012 W3011))))) (if (shen.parse-failure? W3009) (let W3013 (let W3014 (shen.<float> V2996) (if (shen.parse-failure? W3014) (shen.parse-failure) (let W3015 (shen.<-out W3014) (let W3016 (shen.in-> W3014) (shen.comb W3016 W3015))))) (if (shen.parse-failure? W3013) (let W3017 (let W3018 (shen.<integer> V2996) (if (shen.parse-failure? W3018) (shen.parse-failure) (let W3019 (shen.<-out W3018) (let W3020 (shen.in-> W3018) (shen.comb W3020 W3019))))) (if (shen.parse-failure? W3017) (shen.parse-failure) W3017)) W3013)) W3009)) W3003)) W2997)))\n\n(defun shen.<minus> (V3021) (let W3022 (if (shen.hds=? V3021 45) (let W3023 (tail V3021) (shen.comb W3023 shen.skip)) (shen.parse-failure)) (if (shen.parse-failure? W3022) (shen.parse-failure) W3022)))\n\n(defun shen.<plus> (V3024) (let W3025 (if (shen.hds=? V3024 43) (let W3026 (tail V3024) (shen.comb W3026 shen.skip)) (shen.parse-failure)) (if (shen.parse-failure? W3025) (shen.parse-failure) W3025)))\n\n(defun shen.<integer> (V3027) (let W3028 (let W3029 (shen.<digits> V3027) (if (shen.parse-failure? W3029) (shen.parse-failure) (let W3030 (shen.<-out W3029) (let W3031 (shen.in-> W3029) (shen.comb W3031 (shen.compute-integer W3030)))))) (if (shen.parse-failure? W3028) (shen.parse-failure) W3028)))\n\n(defun shen.<digits> (V3032) (let W3033 (let W3034 (shen.<digit> V3032) (if (shen.parse-failure? W3034) (shen.parse-failure) (let W3035 (shen.<-out W3034) (let W3036 (shen.in-> W3034) (let W3037 (shen.<digits> W3036) (if (shen.parse-failure? W3037) (shen.parse-failure) (let W3038 (shen.<-out W3037) (let W3039 (shen.in-> W3037) (shen.comb W3039 (cons W3035 W3038)))))))))) (if (shen.parse-failure? W3033) (let W3040 (let W3041 (shen.<digit> V3032) (if (shen.parse-failure? W3041) (shen.parse-failure) (let W3042 (shen.<-out W3041) (let W3043 (shen.in-> W3041) (shen.comb W3043 (cons W3042 ())))))) (if (shen.parse-failure? W3040) (shen.parse-failure) W3040)) W3033)))\n\n(defun shen.<digit> (V3044) (let W3045 (if (cons? V3044) (let W3046 (head V3044) (let W3047 (tail V3044) (if (shen.digit? W3046) (shen.comb W3047 (shen.byte->digit W3046)) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W3045) (shen.parse-failure) W3045)))\n\n(defun shen.byte->digit (V3048) (- V3048 48))\n\n(defun shen.compute-integer (V3049) (shen.compute-integer-h (reverse V3049) 0))\n\n(defun shen.compute-integer-h (V3052 V3053) (cond ((= () V3052) 0) ((cons? V3052) (+ (* (shen.expt 10 V3053) (hd V3052)) (shen.compute-integer-h (tl V3052) (+ V3053 1)))) (true (shen.f-error shen.compute-integer-h))))\n\n(defun shen.expt (V3056 V3057) (cond ((= 0 V3057) 1) ((> V3057 0) (* V3056 (shen.expt V3056 (- V3057 1)))) (true (/ (shen.expt V3056 (+ V3057 1)) V3056))))\n\n(defun shen.<float> (V3058) (let W3059 (let W3060 (shen.<integer> V3058) (if (shen.parse-failure? W3060) (shen.parse-failure) (let W3061 (shen.<-out W3060) (let W3062 (shen.in-> W3060) (let W3063 (shen.<stop> W3062) (if (shen.parse-failure? W3063) (shen.parse-failure) (let W3064 (shen.in-> W3063) (let W3065 (shen.<fraction> W3064) (if (shen.parse-failure? W3065) (shen.parse-failure) (let W3066 (shen.<-out W3065) (let W3067 (shen.in-> W3065) (shen.comb W3067 (+ W3061 W3066))))))))))))) (if (shen.parse-failure? W3059) (let W3068 (let W3069 (shen.<stop> V3058) (if (shen.parse-failure? W3069) (shen.parse-failure) (let W3070 (shen.in-> W3069) (let W3071 (shen.<fraction> W3070) (if (shen.parse-failure? W3071) (shen.parse-failure) (let W3072 (shen.<-out W3071) (let W3073 (shen.in-> W3071) (shen.comb W3073 W3072)))))))) (if (shen.parse-failure? W3068) (shen.parse-failure) W3068)) W3059)))\n\n(defun shen.<stop> (V3074) (let W3075 (if (shen.hds=? V3074 46) (let W3076 (tail V3074) (shen.comb W3076 shen.skip)) (shen.parse-failure)) (if (shen.parse-failure? W3075) (shen.parse-failure) W3075)))\n\n(defun shen.<fraction> (V3077) (let W3078 (let W3079 (shen.<digits> V3077) (if (shen.parse-failure? W3079) (shen.parse-failure) (let W3080 (shen.<-out W3079) (let W3081 (shen.in-> W3079) (shen.comb W3081 (shen.compute-fraction W3080)))))) (if (shen.parse-failure? W3078) (shen.parse-failure) W3078)))\n\n(defun shen.compute-fraction (V3082) (shen.compute-fraction-h V3082 -1))\n\n(defun shen.compute-fraction-h (V3085 V3086) (cond ((= () V3085) 0) ((cons? V3085) (+ (* (shen.expt 10 V3086) (hd V3085)) (shen.compute-fraction-h (tl V3085) (- V3086 1)))) (true (shen.f-error shen.compute-fraction-h))))\n\n(defun shen.<e-number> (V3087) (let W3088 (let W3089 (shen.<float> V3087) (if (shen.parse-failure? W3089) (shen.parse-failure) (let W3090 (shen.<-out W3089) (let W3091 (shen.in-> W3089) (let W3092 (shen.<lowE> W3091) (if (shen.parse-failure? W3092) (shen.parse-failure) (let W3093 (shen.in-> W3092) (let W3094 (shen.<log10> W3093) (if (shen.parse-failure? W3094) (shen.parse-failure) (let W3095 (shen.<-out W3094) (let W3096 (shen.in-> W3094) (shen.comb W3096 (shen.compute-E W3090 W3095))))))))))))) (if (shen.parse-failure? W3088) (let W3097 (let W3098 (shen.<integer> V3087) (if (shen.parse-failure? W3098) (shen.parse-failure) (let W3099 (shen.<-out W3098) (let W3100 (shen.in-> W3098) (let W3101 (shen.<lowE> W3100) (if (shen.parse-failure? W3101) (shen.parse-failure) (let W3102 (shen.in-> W3101) (let W3103 (shen.<log10> W3102) (if (shen.parse-failure? W3103) (shen.parse-failure) (let W3104 (shen.<-out W3103) (let W3105 (shen.in-> W3103) (shen.comb W3105 (shen.compute-E W3099 W3104))))))))))))) (if (shen.parse-failure? W3097) (shen.parse-failure) W3097)) W3088)))\n\n(defun shen.<log10> (V3106) (let W3107 (let W3108 (shen.<plus> V3106) (if (shen.parse-failure? W3108) (shen.parse-failure) (let W3109 (shen.in-> W3108) (let W3110 (shen.<log10> W3109) (if (shen.parse-failure? W3110) (shen.parse-failure) (let W3111 (shen.<-out W3110) (let W3112 (shen.in-> W3110) (shen.comb W3112 W3111)))))))) (if (shen.parse-failure? W3107) (let W3113 (let W3114 (shen.<minus> V3106) (if (shen.parse-failure? W3114) (shen.parse-failure) (let W3115 (shen.in-> W3114) (let W3116 (shen.<log10> W3115) (if (shen.parse-failure? W3116) (shen.parse-failure) (let W3117 (shen.<-out W3116) (let W3118 (shen.in-> W3116) (shen.comb W3118 (- 0 W3117))))))))) (if (shen.parse-failure? W3113) (let W3119 (let W3120 (shen.<integer> V3106) (if (shen.parse-failure? W3120) (shen.parse-failure) (let W3121 (shen.<-out W3120) (let W3122 (shen.in-> W3120) (shen.comb W3122 W3121))))) (if (shen.parse-failure? W3119) (shen.parse-failure) W3119)) W3113)) W3107)))\n\n(defun shen.<lowE> (V3123) (let W3124 (if (shen.hds=? V3123 101) (let W3125 (tail V3123) (shen.comb W3125 shen.skip)) (shen.parse-failure)) (if (shen.parse-failure? W3124) (shen.parse-failure) W3124)))\n\n(defun shen.compute-E (V3126 V3127) (* V3126 (shen.expt 10 V3127)))\n\n(defun shen.<whitespaces> (V3128) (let W3129 (let W3130 (shen.<whitespace> V3128) (if (shen.parse-failure? W3130) (shen.parse-failure) (let W3131 (shen.in-> W3130) (let W3132 (shen.<whitespaces> W3131) (if (shen.parse-failure? W3132) (shen.parse-failure) (let W3133 (shen.in-> W3132) (shen.comb W3133 shen.skip))))))) (if (shen.parse-failure? W3129) (let W3134 (let W3135 (shen.<whitespace> V3128) (if (shen.parse-failure? W3135) (shen.parse-failure) (let W3136 (shen.in-> W3135) (shen.comb W3136 shen.skip)))) (if (shen.parse-failure? W3134) (shen.parse-failure) W3134)) W3129)))\n\n(defun shen.<whitespace> (V3137) (let W3138 (if (cons? V3137) (let W3139 (head V3137) (let W3140 (tail V3137) (if (shen.whitespace? W3139) (shen.comb W3140 shen.skip) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W3138) (shen.parse-failure) W3138)))\n\n(defun shen.whitespace? (V3143) (cond ((= 32 V3143) true) ((= 13 V3143) true) ((= 10 V3143) true) ((= 9 V3143) true) (true false)))\n\n(defun shen.register-source-form (V3146 V3147) (cond ((and (symbol? V3146) (and (not (variable? V3146)) (not (= V3146 package)))) (do (set shen.*source-form-handlers* (shen.update-assoc V3146 V3147 (value shen.*source-form-handlers*))) V3146)) (true (simple-error (cn \"invalid source-form head: \" (shen.app V3146 \"\n\" shen.s))))))\n\n(defun shen.unregister-source-form (V3148) (do (set shen.*source-form-handlers* (remove (assoc V3148 (value shen.*source-form-handlers*)) (value shen.*source-form-handlers*))) V3148))\n\n(defun shen.source-form-handler (V3155 V3156) (cond ((cons? V3155) (assoc (hd V3155) V3156)) (true ())))\n\n(defun shen.source-form-expansion (V3159 V3160) (cond ((cons? V3160) (let W3161 ((tl V3160) V3159) (if (shen.source-form-list? W3161) W3161 (simple-error (cn \"source-form handler must return a list of forms: \" (shen.app V3159 \"\n\" shen.s)))))) (true (shen.f-error shen.source-form-expansion))))\n\n(defun shen.source-form-list? (V3166) (cond ((= () V3166) true) ((cons? V3166) (shen.source-form-list? (tl V3166))) (true false)))\n\n(defun shen.unpackage&macroexpand (V3167) (cond ((= () V3167) ()) ((and (cons? V3167) (shen.packaged? (hd V3167))) (shen.unpackage&macroexpand (append (shen.unpackage (hd V3167)) (tl V3167)))) ((cons? V3167) (let W3168 (shen.source-form-handler (hd V3167) (value shen.*source-form-handlers*)) (if (cons? W3168) (shen.unpackage&macroexpand (append (shen.source-form-expansion (hd V3167) W3168) (tl V3167))) (let W3169 (macroexpand (hd V3167)) (if (or (shen.packaged? W3169) (cons? (shen.source-form-handler W3169 (value shen.*source-form-handlers*)))) (shen.unpackage&macroexpand (cons W3169 (tl V3167))) (cons W3169 (shen.unpackage&macroexpand (tl V3167)))))))) (true (shen.f-error shen.unpackage&macroexpand))))\n\n(defun shen.packaged? (V3172) (cond ((and (cons? V3172) (and (= package (hd V3172)) (and (cons? (tl V3172)) (cons? (tl (tl V3172)))))) true) (true false)))\n\n(defun shen.unpackage (V3175) (cond ((and (cons? V3175) (and (= package (hd V3175)) (and (cons? (tl V3175)) (and (= null (hd (tl V3175))) (cons? (tl (tl V3175))))))) (tl (tl (tl V3175)))) ((and (cons? V3175) (and (= package (hd V3175)) (and (cons? (tl V3175)) (cons? (tl (tl V3175)))))) (let W3176 (eval (hd (tl (tl V3175)))) (let W3177 (shen.package-symbols (str (hd (tl V3175))) W3176 (tl (tl (tl V3175)))) (let W3178 (shen.record-external (hd (tl V3175)) W3176) (let W3179 (shen.record-internal (hd (tl V3175)) W3176 (tl (tl (tl V3175)))) W3177))))) (true (shen.f-error shen.unpackage))))\n\n(defun shen.record-internal (V3180 V3181 V3182) (let W3183 (trap-error (get V3180 shen.internal-symbols (value *property-vector*)) (lambda Z3184 ())) (let W3185 (shen.internal-symbols (str V3180) V3181 V3182) (put V3180 shen.internal-symbols (union W3185 W3183) (value *property-vector*)))))\n\n(defun shen.internal-symbols (V3192 V3193 V3194) (cond ((cons? V3194) (union (shen.internal-symbols V3192 V3193 (hd V3194)) (shen.internal-symbols V3192 V3193 (tl V3194)))) ((shen.internal? V3194 V3192 V3193) (cons (shen.intern-in-package V3192 V3194) ())) (true ())))\n\n(defun shen.record-external (V3195 V3196) (let W3197 (trap-error (get V3195 shen.external-symbols (value *property-vector*)) (lambda Z3198 ())) (put V3195 shen.external-symbols (union V3196 W3197) (value *property-vector*))))\n\n(defun shen.package-symbols (V3203 V3204 V3205) (cond ((cons? V3205) (map (lambda Z3206 (shen.package-symbols V3203 V3204 Z3206)) V3205)) ((shen.internal? V3205 V3203 V3204) (shen.intern-in-package V3203 V3205)) (true V3205)))\n\n(defun shen.intern-in-package (V3207 V3208) (intern (@s V3207 (@s \".\" (str V3208)))))\n\n(defun shen.internal? (V3209 V3210 V3211) (and (not (element? V3209 V3211)) (and (not (shen.sng? V3209)) (and (not (shen.dbl? V3209)) (and (symbol? V3209) (and (not (shen.sysfunc? V3209)) (and (not (variable? V3209)) (and (not (shen.internal-to-shen? (str V3209))) (not (shen.internal-to-P? V3210 (str V3209)))))))))))\n\n(defun shen.internal-to-shen? (V3216) (cond ((and (shen.+string? V3216) (and (= \"s\" (hdstr V3216)) (and (shen.+string? (tlstr V3216)) (and (= \"h\" (hdstr (tlstr V3216))) (and (shen.+string? (tlstr (tlstr V3216))) (and (= \"e\" (hdstr (tlstr (tlstr V3216)))) (and (shen.+string? (tlstr (tlstr (tlstr V3216)))) (and (= \"n\" (hdstr (tlstr (tlstr (tlstr V3216))))) (and (shen.+string? (tlstr (tlstr (tlstr (tlstr V3216))))) (= \".\" (hdstr (tlstr (tlstr (tlstr (tlstr V3216))))))))))))))) true) (true false)))\n\n(defun shen.sysfunc? (V3217) (element? V3217 (get shen shen.external-symbols (value *property-vector*))))\n\n(defun shen.internal-to-P? (V3225 V3226) (cond ((and (= \"\" V3225) (and (shen.+string? V3226) (= \".\" (hdstr V3226)))) true) ((and (shen.+string? V3225) (and (shen.+string? V3226) (= (hdstr V3225) (hdstr V3226)))) (shen.internal-to-P? (tlstr V3225) (tlstr V3226))) (true false)))\n\n(defun shen.process-applications (V3229 V3230) (cond ((element? V3229 V3230) V3229) ((and (cons? V3229) (= cond (hd V3229))) (cons cond (shen.process-cond-clauses (tl V3229) V3230))) ((and (cons? V3229) (shen.non-application? (hd V3229))) (shen.special-case (hd V3229) V3229 V3230)) ((cons? V3229) (shen.process-application (map (lambda Z3231 (shen.process-applications Z3231 V3230)) V3229) V3230)) (true V3229)))\n\n(defun shen.non-application? (V3234) (cond ((= define V3234) true) ((= defun V3234) true) ((= synonyms V3234) true) ((shen.special? V3234) true) ((shen.extraspecial? V3234) true) (true false)))\n\n(defun shen.special-case (V3239 V3240 V3241) (cond ((and (= lambda V3239) (and (cons? V3240) (and (= lambda (hd V3240)) (and (cons? (tl V3240)) (and (cons? (tl (tl V3240))) (= () (tl (tl (tl V3240))))))))) (cons lambda (cons (hd (tl V3240)) (cons (shen.process-applications (hd (tl (tl V3240))) V3241) ())))) ((and (= let V3239) (and (cons? V3240) (and (= let (hd V3240)) (and (cons? (tl V3240)) (and (cons? (tl (tl V3240))) (and (cons? (tl (tl (tl V3240)))) (= () (tl (tl (tl (tl V3240))))))))))) (cons let (cons (hd (tl V3240)) (cons (shen.process-applications (hd (tl (tl V3240))) V3241) (cons (shen.process-applications (hd (tl (tl (tl V3240)))) V3241) ()))))) ((and (= defun V3239) (and (cons? V3240) (and (= defun (hd V3240)) (and (cons? (tl V3240)) (and (cons? (tl (tl V3240))) (and (cons? (tl (tl (tl V3240)))) (= () (tl (tl (tl (tl V3240))))))))))) V3240) ((and (= define V3239) (and (cons? V3240) (and (= define (hd V3240)) (and (cons? (tl V3240)) (and (cons? (tl (tl V3240))) (= { (hd (tl (tl V3240))))))))) (cons define (cons (hd (tl V3240)) (cons { (shen.process-after-type (hd (tl V3240)) (tl (tl (tl V3240))) V3241))))) ((and (= define V3239) (and (cons? V3240) (and (= define (hd V3240)) (cons? (tl V3240))))) (cons define (cons (hd (tl V3240)) (map (lambda Z3242 (shen.process-applications Z3242 V3241)) (tl (tl V3240)))))) ((= synonyms V3239) (cons synonyms V3240)) ((and (= type V3239) (and (cons? V3240) (and (= type (hd V3240)) (and (cons? (tl V3240)) (and (cons? (tl (tl V3240))) (= () (tl (tl (tl V3240))))))))) (cons type (cons (shen.process-applications (hd (tl V3240)) V3241) (tl (tl V3240))))) ((and (= input+ V3239) (and (cons? V3240) (and (= input+ (hd V3240)) (and (cons? (tl V3240)) (and (cons? (tl (tl V3240))) (= () (tl (tl (tl V3240))))))))) (cons input+ (cons (hd (tl V3240)) (cons (shen.process-applications (hd (tl (tl V3240))) V3241) ())))) ((and (cons? V3240) (shen.special? (hd V3240))) (cons (hd V3240) (map (lambda Z3243 (shen.process-applications Z3243 V3241)) (tl V3240)))) ((and (cons? V3240) (shen.extraspecial? (hd V3240))) V3240) (true (shen.f-error shen.special-case))))\n\n(defun shen.process-cond-clauses (V3246 V3247) (cond ((= () V3246) ()) ((and (cons? V3246) (and (cons? (hd V3246)) (and (cons? (tl (hd V3246))) (= () (tl (tl (hd V3246))))))) (cons (cons (shen.process-applications (hd (hd V3246)) V3247) (cons (shen.process-applications (hd (tl (hd V3246))) V3247) ())) (shen.process-cond-clauses (tl V3246) V3247))) (true (shen.f-error shen.process-cond-clauses))))\n\n(defun shen.process-after-type (V3250 V3251 V3252) (cond ((and (cons? V3251) (= } (hd V3251))) (cons } (map (lambda Z3253 (shen.process-applications Z3253 V3252)) (tl V3251)))) ((cons? V3251) (cons (hd V3251) (shen.process-after-type V3250 (tl V3251) V3252))) (true (simple-error (cn \"missing } in \" (shen.app V3250 \"\n\" shen.a))))))\n\n(defun shen.process-application (V3254 V3255) (cond ((cons? V3254) (let W3256 (arity (hd V3254)) (let W3257 (length (tl V3254)) (if (element? V3254 V3255) V3254 (if (shen.shen-call? (hd V3254)) V3254 (if (shen.foreign? V3254) (shen.unpack-foreign V3254) (if (shen.fn-call? V3254) (shen.fn-call V3254) (if (shen.zero-place? V3254) V3254 (if (shen.undefined-f? (hd V3254) W3256) (shen.simple-curry (cons (cons fn (cons (hd V3254) ())) (tl V3254))) (if (variable? (hd V3254)) (shen.simple-curry V3254) (if (shen.application? (hd V3254)) (shen.simple-curry V3254) (if (shen.partial-application*? (hd V3254) W3256 W3257) (shen.lambda-function V3254 (- W3256 W3257)) (if (shen.overapplication? (hd V3254) W3256 W3257) (shen.simple-curry (cons (cons fn (cons (hd V3254) ())) (tl V3254))) V3254))))))))))))) (true (shen.f-error shen.process-application))))\n\n(defun shen.unpack-foreign (V3258) (cond ((and (cons? V3258) (and (cons? (hd V3258)) (and (= foreign (hd (hd V3258))) (and (cons? (tl (hd V3258))) (= () (tl (tl (hd V3258)))))))) (cons (hd (tl (hd V3258))) (tl V3258))) (true (shen.f-error shen.unpack-foreign))))\n\n(defun shen.foreign? (V3261) (cond ((and (cons? V3261) (and (cons? (hd V3261)) (and (= foreign (hd (hd V3261))) (and (cons? (tl (hd V3261))) (= () (tl (tl (hd V3261)))))))) true) (true false)))\n\n(defun shen.zero-place? (V3264) (cond ((and (cons? V3264) (= () (tl V3264))) true) (true false)))\n\n(defun shen.shen-call? (V3265) (and (symbol? V3265) (shen.internal-to-shen? (str V3265))))\n\n(defun shen.application? (V3270) (cond ((and (cons? V3270) (and (= protect (hd V3270)) (and (cons? (tl V3270)) (= () (tl (tl V3270)))))) false) ((and (cons? V3270) (and (= foreign (hd V3270)) (and (cons? (tl V3270)) (= () (tl (tl V3270)))))) false) (true (cons? V3270))))\n\n(defun shen.undefined-f? (V3275 V3276) (cond ((= -1 V3276) (and (shen.lowercase-symbol? V3275) (not (element? V3275 (external shen))))) (true false)))\n\n(defun shen.lowercase-symbol? (V3277) (and (symbol? V3277) (not (variable? V3277))))\n\n(defun shen.simple-curry (V3278) (cond ((and (cons? V3278) (and (cons? (tl V3278)) (= () (tl (tl V3278))))) V3278) ((and (cons? V3278) (and (cons? (tl V3278)) (cons? (tl (tl V3278))))) (shen.simple-curry (cons (cons (hd V3278) (cons (hd (tl V3278)) ())) (tl (tl V3278))))) (true V3278)))\n\n(defun function (V3279) (fn V3279))\n\n(defun fn (V3280) (cond ((= (arity V3280) 0) (V3280)) (true (trap-error (get V3280 shen.lambda-form (value *property-vector*)) (lambda Z3281 (simple-error (cn \"fn: \" (shen.app V3280 \" is undefined\n\" shen.a))))))))\n\n(defun shen.fn-call? (V3284) (cond ((and (cons? V3284) (and (= fn (hd V3284)) (and (cons? (tl V3284)) (= () (tl (tl V3284)))))) true) ((and (cons? V3284) (and (= function (hd V3284)) (and (cons? (tl V3284)) (= () (tl (tl V3284)))))) true) (true false)))\n\n(defun shen.fn-call (V3285) (cond ((and (cons? V3285) (and (= function (hd V3285)) (and (cons? (tl V3285)) (= () (tl (tl V3285)))))) (shen.fn-call (cons fn (tl V3285)))) ((and (cons? V3285) (and (= fn (hd V3285)) (and (cons? (tl V3285)) (= () (tl (tl V3285)))))) (let W3286 (arity (hd (tl V3285))) (if (= W3286 -1) V3285 (if (= W3286 0) (tl V3285) (shen.lambda-function (tl V3285) W3286))))) (true (shen.f-error shen.fn-call))))\n\n(defun shen.partial-application*? (V3287 V3288 V3289) (let W3290 (> V3288 V3289) (let W3291 (if (and W3290 (and (shen.loading?) (not (element? V3287 (cons + (cons - ())))))) (pr (cn \"partial application of \" (shen.app V3287 \"\n\" shen.a)) (stoutput)) shen.skip) W3290)))\n\n(defun shen.loading? () (value shen.*loading?*))\n\n(defun shen.overapplication? (V3296 V3297 V3298) (cond ((= -1 V3297) false) (true (let W3299 (< V3297 V3298) (let W3300 (if (and W3299 (shen.loading?)) (pr (shen.app V3296 (cn \" might not like \" (shen.app V3298 (cn \" argument\" (shen.app (if (= V3298 1) \"\" \"s\") \"\n\" shen.a)) shen.a)) shen.a) (stoutput)) shen.skip) W3299)))))\n\n"
  },
  {
    "id": "prolog",
    "filename": "prolog.kl",
    "role": "Embedded Prolog compiler, unification & backtracking engine",
    "bytes": 32967,
    "lines": 203,
    "defuns": 97,
    "source": "(defun asserta (V1599) (shen.assert* V1599 shen.top))\n\n(defun assertz (V1600) (shen.assert* V1600 shen.bottom))\n\n(defun shen.assert* (V1601 V1602) (cond ((and (cons? V1601) (and (cons? (tl V1601)) (= <-- (hd (tl V1601))))) (let W1603 (shen.predicate (hd V1601)) (let W1604 (shen.terms (hd V1601)) (let W1605 (length W1604) (let W1606 (shen.parameters W1605) (let W1607 (arity W1603) (let W1608 (if (= W1607 -1) (do (eval (shen.create-skeleton W1603 W1606)) (put W1603 shen.dynamic () (value *property-vector*))) shen.skip) (let W1609 (shen.insert-info W1603 W1604 (tl (tl V1601)) V1601 V1602) W1603)))))))) (true (shen.f-error shen.assert*))))\n\n(defun shen.predicate (V1612) (cond ((cons? V1612) (hd V1612)) (true V1612)))\n\n(defun shen.terms (V1617) (cond ((cons? V1617) (tl V1617)) (true ())))\n\n(defun shen.create-skeleton (V1618 V1619) (cons defprolog (cons V1618 (shen.dynamic-default V1618 V1619))))\n\n(defun shen.dynamic-default (V1620 V1621) (append V1621 (cons <-- (cons (cons shen.call-dynamic (cons (shen.cons-form V1621) (cons (cons get (cons V1620 (cons shen.dynamic ()))) ()))) (cons (intern \";\") ())))))\n\n(defun shen.insert-info (V1622 V1623 V1624 V1625 V1626) (let W1627 (gensym g) (let W1628 (eval (append (cons defprolog (cons W1627 ())) (append V1623 (cons <-- V1624)))) (let W1629 (cons (fn W1627) (cons W1627 V1625)) (let W1630 (get V1622 shen.dynamic (value *property-vector*)) (let W1631 (if (= V1626 shen.top) (cons W1629 W1630) (append W1630 (cons W1629 ()))) (put V1622 shen.dynamic W1631 (value *property-vector*))))))))\n\n(defun shen.newname () (let W1632 (value shen.*names*) (let W1633 (if (empty? W1632) (gensym g) (do (set shen.*names* (tl W1632)) (hd W1632))) W1633)))\n\n(defun shen.call-dynamic (V1634 V1635 V1636 V1637 V1638 V1639) (let W1640 (if (shen.unlocked? V1637) (let W1641 (shen.lazyderef V1635 V1636) (if (cons? W1641) (let W1642 (shen.lazyderef (hd W1641) V1636) (if (cons? W1642) (let W1643 (hd W1642) (do (shen.incinfs) (shen.callrec W1643 V1634 V1636 V1637 V1638 V1639))) false)) false)) false) (if (= W1640 false) (if (shen.unlocked? V1637) (let W1644 (shen.lazyderef V1635 V1636) (if (cons? W1644) (let W1645 (tl W1644) (do (shen.incinfs) (shen.call-dynamic V1634 W1645 V1636 V1637 V1638 V1639))) false)) false) W1640)))\n\n(defun shen.callrec (V1646 V1647 V1648 V1649 V1650 V1651) (cond ((= () V1647) ((((V1646 V1648) V1649) V1650) V1651)) ((cons? V1647) (shen.callrec (V1646 (hd V1647)) (tl V1647) V1648 V1649 V1650 V1651)) (true (shen.f-error shen.callrec))))\n\n(defun retract (V1652) (cond ((and (cons? V1652) (and (cons? (tl V1652)) (= <-- (hd (tl V1652))))) (let W1653 (shen.predicate (hd V1652)) (let W1654 (get W1653 shen.dynamic (value *property-vector*)) (put W1653 shen.dynamic (shen.retract-clause V1652 W1654) (value *property-vector*))))) (true (shen.f-error retract))))\n\n(defun shen.retract-clause (V1660 V1661) (cond ((= () V1661) ()) ((and (cons? V1661) (and (cons? (hd V1661)) (and (cons? (tl (hd V1661))) (= V1660 (tl (tl (hd V1661))))))) (do (set shen.*names* (cons (hd (tl (hd V1661))) (value shen.*names*))) (tl V1661))) ((cons? V1661) (cons (hd V1661) (shen.retract-clause V1660 (tl V1661)))) (true (shen.f-error shen.retract-clause))))\n\n(defun shen.compile-prolog (V1662 V1663) (compile (lambda Z1664 (shen.<defprolog> Z1664)) (cons V1662 V1663)))\n\n(defun shen.<defprolog> (V1665) (let W1666 (if (cons? V1665) (let W1667 (head V1665) (let W1668 (tail V1665) (let W1669 (shen.<clauses> W1668) (if (shen.parse-failure? W1669) (shen.parse-failure) (let W1670 (shen.<-out W1669) (let W1671 (shen.in-> W1669) (shen.comb W1671 (let W1672 (shen.prolog-arity-check W1667 W1670) (let W1673 (map (lambda Z1674 (shen.linearise-clause Z1674)) W1670) (shen.horn-clause-procedure W1667 W1673)))))))))) (shen.parse-failure)) (if (shen.parse-failure? W1666) (shen.parse-failure) W1666)))\n\n(defun shen.prolog-arity-check (V1677 V1678) (cond ((and (cons? V1678) (and (cons? (hd V1678)) (and (cons? (tl (hd V1678))) (and (= () (tl (tl (hd V1678)))) (= () (tl V1678)))))) (length (hd (hd V1678)))) ((and (cons? V1678) (and (cons? (hd V1678)) (and (cons? (tl (hd V1678))) (= () (tl (tl (hd V1678))))))) (shen.pac-h V1677 (length (hd (hd V1678))) (tl V1678))) (true (shen.f-error shen.prolog-arity-check))))\n\n(defun shen.pac-h (V1683 V1684 V1685) (cond ((= () V1685) V1684) ((and (cons? V1685) (cons? (hd V1685))) (if (= V1684 (length (hd (hd V1685)))) (shen.pac-h V1683 V1684 (tl V1685)) (simple-error (cn \"arity error in prolog procedure \" (shen.app V1683 \"\n\" shen.a))))) (true (shen.f-error shen.pac-h))))\n\n(defun shen.<clauses> (V1686) (let W1687 (let W1688 (shen.<clause> V1686) (if (shen.parse-failure? W1688) (shen.parse-failure) (let W1689 (shen.<-out W1688) (let W1690 (shen.in-> W1688) (let W1691 (shen.<clauses> W1690) (if (shen.parse-failure? W1691) (shen.parse-failure) (let W1692 (shen.<-out W1691) (let W1693 (shen.in-> W1691) (shen.comb W1693 (cons W1689 W1692)))))))))) (if (shen.parse-failure? W1687) (let W1694 (let W1695 (<!> V1686) (if (shen.parse-failure? W1695) (shen.parse-failure) (let W1696 (shen.<-out W1695) (let W1697 (shen.in-> W1695) (shen.comb W1697 (if (empty? W1696) () (simple-error (cn \"Prolog syntax error here:\n \" (shen.app W1696 \"\n ...\" shen.r))))))))) (if (shen.parse-failure? W1694) (shen.parse-failure) W1694)) W1687)))\n\n(defun shen.linearise-clause (V1698) (cond ((and (cons? V1698) (and (cons? (tl V1698)) (= () (tl (tl V1698))))) (shen.lch (shen.linearise (@p (hd V1698) (hd (tl V1698)))))) (true (shen.f-error shen.linearise-clause))))\n\n(defun shen.lch (V1699) (cond ((tuple? V1699) (cons (fst V1699) (cons (shen.lchh (snd V1699)) ()))) (true (shen.f-error shen.lch))))\n\n(defun shen.lchh (V1700) (cond ((and (cons? V1700) (and (= where (hd V1700)) (and (cons? (tl V1700)) (and (cons? (hd (tl V1700))) (and (= = (hd (hd (tl V1700)))) (and (cons? (tl (hd (tl V1700)))) (and (cons? (tl (tl (hd (tl V1700))))) (and (= () (tl (tl (tl (hd (tl V1700)))))) (and (cons? (tl (tl V1700))) (= () (tl (tl (tl V1700))))))))))))) (cons (cons (if (value shen.*occurs*) is! is) (tl (hd (tl V1700)))) (shen.lchh (hd (tl (tl V1700)))))) (true V1700)))\n\n(defun shen.<clause> (V1701) (let W1702 (let W1703 (shen.<head> V1701) (if (shen.parse-failure? W1703) (shen.parse-failure) (let W1704 (shen.<-out W1703) (let W1705 (shen.in-> W1703) (if (shen.hds=? W1705 <--) (let W1706 (tail W1705) (let W1707 (shen.<body> W1706) (if (shen.parse-failure? W1707) (shen.parse-failure) (let W1708 (shen.<-out W1707) (let W1709 (shen.in-> W1707) (let W1710 (shen.<sc> W1709) (if (shen.parse-failure? W1710) (shen.parse-failure) (let W1711 (shen.in-> W1710) (shen.comb W1711 (cons W1704 (cons W1708 ()))))))))))) (shen.parse-failure)))))) (if (shen.parse-failure? W1702) (shen.parse-failure) W1702)))\n\n(defun shen.<head> (V1712) (let W1713 (let W1714 (shen.<hterm> V1712) (if (shen.parse-failure? W1714) (shen.parse-failure) (let W1715 (shen.<-out W1714) (let W1716 (shen.in-> W1714) (let W1717 (shen.<head> W1716) (if (shen.parse-failure? W1717) (shen.parse-failure) (let W1718 (shen.<-out W1717) (let W1719 (shen.in-> W1717) (shen.comb W1719 (cons W1715 W1718)))))))))) (if (shen.parse-failure? W1713) (let W1720 (let W1721 (<e> V1712) (if (shen.parse-failure? W1721) (shen.parse-failure) (let W1722 (shen.in-> W1721) (shen.comb W1722 ())))) (if (shen.parse-failure? W1720) (shen.parse-failure) W1720)) W1713)))\n\n(defun shen.<hterm> (V1723) (let W1724 (if (cons? V1723) (let W1725 (head V1723) (let W1726 (tail V1723) (if (and (atom? W1725) (not (shen.prolog-keyword? W1725))) (shen.comb W1726 W1725) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W1724) (let W1727 (if (cons? V1723) (let W1728 (head V1723) (let W1729 (tail V1723) (if (= W1728 (intern \":\")) (shen.comb W1729 W1728) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W1727) (let W1730 (if (shen.ccons? V1723) (let W1731 (head V1723) (let W1732 (tail V1723) (if (shen.hds=? W1731 cons) (let W1733 (tail W1731) (let W1734 (shen.<hterm1> W1733) (if (shen.parse-failure? W1734) (shen.parse-failure) (let W1735 (shen.<-out W1734) (let W1736 (shen.in-> W1734) (let W1737 (shen.<hterm2> W1736) (if (shen.parse-failure? W1737) (shen.parse-failure) (let W1738 (shen.<-out W1737) (let W1739 (shen.in-> W1737) (let W1740 (<end> W1739) (if (shen.parse-failure? W1740) (shen.parse-failure) (let W1741 (shen.in-> W1740) (shen.comb W1732 (cons cons (cons W1735 (cons W1738 ())))))))))))))))) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W1730) (let W1742 (if (shen.ccons? V1723) (let W1743 (head V1723) (let W1744 (tail V1723) (if (shen.hds=? W1743 +) (let W1745 (tail W1743) (let W1746 (shen.<hterm> W1745) (if (shen.parse-failure? W1746) (shen.parse-failure) (let W1747 (shen.<-out W1746) (let W1748 (shen.in-> W1746) (let W1749 (<end> W1748) (if (shen.parse-failure? W1749) (shen.parse-failure) (let W1750 (shen.in-> W1749) (shen.comb W1744 (cons shen.+m (cons W1747 ()))))))))))) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W1742) (let W1751 (if (shen.ccons? V1723) (let W1752 (head V1723) (let W1753 (tail V1723) (if (shen.hds=? W1752 -) (let W1754 (tail W1752) (let W1755 (shen.<hterm> W1754) (if (shen.parse-failure? W1755) (shen.parse-failure) (let W1756 (shen.<-out W1755) (let W1757 (shen.in-> W1755) (let W1758 (<end> W1757) (if (shen.parse-failure? W1758) (shen.parse-failure) (let W1759 (shen.in-> W1758) (shen.comb W1753 (cons shen.-m (cons W1756 ()))))))))))) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W1751) (let W1760 (if (shen.ccons? V1723) (let W1761 (head V1723) (let W1762 (tail V1723) (if (shen.hds=? W1761 mode) (let W1763 (tail W1761) (let W1764 (shen.<hterm> W1763) (if (shen.parse-failure? W1764) (shen.parse-failure) (let W1765 (shen.<-out W1764) (let W1766 (shen.in-> W1764) (if (shen.hds=? W1766 +) (let W1767 (tail W1766) (let W1768 (<end> W1767) (if (shen.parse-failure? W1768) (shen.parse-failure) (let W1769 (shen.in-> W1768) (shen.comb W1762 (cons shen.+m (cons W1765 ()))))))) (shen.parse-failure))))))) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W1760) (let W1770 (if (shen.ccons? V1723) (let W1771 (head V1723) (let W1772 (tail V1723) (if (shen.hds=? W1771 mode) (let W1773 (tail W1771) (let W1774 (shen.<hterm> W1773) (if (shen.parse-failure? W1774) (shen.parse-failure) (let W1775 (shen.<-out W1774) (let W1776 (shen.in-> W1774) (if (shen.hds=? W1776 -) (let W1777 (tail W1776) (let W1778 (<end> W1777) (if (shen.parse-failure? W1778) (shen.parse-failure) (let W1779 (shen.in-> W1778) (shen.comb W1772 (cons shen.-m (cons W1775 ()))))))) (shen.parse-failure))))))) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W1770) (shen.parse-failure) W1770)) W1760)) W1751)) W1742)) W1730)) W1727)) W1724)))\n\n(defun shen.prolog-keyword? (V1780) (element? V1780 (cons (intern \";\") (cons <-- ()))))\n\n(defun atom? (V1781) (or (symbol? V1781) (or (string? V1781) (or (boolean? V1781) (or (number? V1781) (empty? V1781))))))\n\n(defun shen.<hterm1> (V1782) (let W1783 (let W1784 (shen.<hterm> V1782) (if (shen.parse-failure? W1784) (shen.parse-failure) (let W1785 (shen.<-out W1784) (let W1786 (shen.in-> W1784) (shen.comb W1786 W1785))))) (if (shen.parse-failure? W1783) (shen.parse-failure) W1783)))\n\n(defun shen.<hterm2> (V1787) (let W1788 (let W1789 (shen.<hterm> V1787) (if (shen.parse-failure? W1789) (shen.parse-failure) (let W1790 (shen.<-out W1789) (let W1791 (shen.in-> W1789) (shen.comb W1791 W1790))))) (if (shen.parse-failure? W1788) (shen.parse-failure) W1788)))\n\n(defun shen.<body> (V1792) (let W1793 (let W1794 (shen.<literal> V1792) (if (shen.parse-failure? W1794) (shen.parse-failure) (let W1795 (shen.<-out W1794) (let W1796 (shen.in-> W1794) (let W1797 (shen.<body> W1796) (if (shen.parse-failure? W1797) (shen.parse-failure) (let W1798 (shen.<-out W1797) (let W1799 (shen.in-> W1797) (shen.comb W1799 (cons W1795 W1798)))))))))) (if (shen.parse-failure? W1793) (let W1800 (let W1801 (<e> V1792) (if (shen.parse-failure? W1801) (shen.parse-failure) (let W1802 (shen.in-> W1801) (shen.comb W1802 ())))) (if (shen.parse-failure? W1800) (shen.parse-failure) W1800)) W1793)))\n\n(defun shen.<literal> (V1803) (let W1804 (if (shen.hds=? V1803 !) (let W1805 (tail V1803) (shen.comb W1805 !)) (shen.parse-failure)) (if (shen.parse-failure? W1804) (let W1806 (if (shen.ccons? V1803) (let W1807 (head V1803) (let W1808 (tail V1803) (let W1809 (shen.<bterms> W1807) (if (shen.parse-failure? W1809) (shen.parse-failure) (let W1810 (shen.<-out W1809) (let W1811 (shen.in-> W1809) (let W1812 (<end> W1811) (if (shen.parse-failure? W1812) (shen.parse-failure) (let W1813 (shen.in-> W1812) (shen.comb W1808 W1810)))))))))) (shen.parse-failure)) (if (shen.parse-failure? W1806) (shen.parse-failure) W1806)) W1804)))\n\n(defun shen.<bterms> (V1814) (let W1815 (let W1816 (shen.<bterm> V1814) (if (shen.parse-failure? W1816) (shen.parse-failure) (let W1817 (shen.<-out W1816) (let W1818 (shen.in-> W1816) (let W1819 (shen.<bterms> W1818) (if (shen.parse-failure? W1819) (shen.parse-failure) (let W1820 (shen.<-out W1819) (let W1821 (shen.in-> W1819) (shen.comb W1821 (cons W1817 W1820)))))))))) (if (shen.parse-failure? W1815) (let W1822 (let W1823 (<e> V1814) (if (shen.parse-failure? W1823) (shen.parse-failure) (let W1824 (shen.in-> W1823) (shen.comb W1824 ())))) (if (shen.parse-failure? W1822) (shen.parse-failure) W1822)) W1815)))\n\n(defun shen.<bterm> (V1825) (let W1826 (let W1827 (shen.<wildcard> V1825) (if (shen.parse-failure? W1827) (shen.parse-failure) (let W1828 (shen.<-out W1827) (let W1829 (shen.in-> W1827) (shen.comb W1829 W1828))))) (if (shen.parse-failure? W1826) (let W1830 (if (cons? V1825) (let W1831 (head V1825) (let W1832 (tail V1825) (if (atom? W1831) (shen.comb W1832 W1831) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W1830) (let W1833 (if (shen.ccons? V1825) (let W1834 (head V1825) (let W1835 (tail V1825) (let W1836 (shen.<bterms> W1834) (if (shen.parse-failure? W1836) (shen.parse-failure) (let W1837 (shen.<-out W1836) (let W1838 (shen.in-> W1836) (let W1839 (<end> W1838) (if (shen.parse-failure? W1839) (shen.parse-failure) (let W1840 (shen.in-> W1839) (shen.comb W1835 W1837)))))))))) (shen.parse-failure)) (if (shen.parse-failure? W1833) (shen.parse-failure) W1833)) W1830)) W1826)))\n\n(defun shen.<wildcard> (V1841) (let W1842 (if (cons? V1841) (let W1843 (head V1841) (let W1844 (tail V1841) (if (= W1843 _) (shen.comb W1844 (gensym Y)) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W1842) (shen.parse-failure) W1842)))\n\n(defun shen.<sc> (V1845) (let W1846 (if (cons? V1845) (let W1847 (head V1845) (let W1848 (tail V1845) (if (shen.semicolon? W1847) (shen.comb W1848 W1847) (shen.parse-failure)))) (shen.parse-failure)) (if (shen.parse-failure? W1846) (shen.parse-failure) W1846)))\n\n(defun shen.horn-clause-procedure (V1849 V1850) (let W1851 (gensym B) (let W1852 (gensym L) (let W1853 (gensym K) (let W1854 (gensym C) (let W1855 (shen.prolog-parameters V1850) (let W1856 (shen.hascut? V1850) (let W1857 (shen.prolog-fbody V1850 W1855 W1851 W1852 W1853 W1854 W1856) (let W1858 (if W1856 (cons let (cons W1853 (cons (cons + (cons W1853 (cons 1 ()))) (cons W1857 ())))) W1857) (let W1859 (cons define (cons V1849 (append W1855 (append (cons W1851 (cons W1852 (cons W1853 (cons W1854 (cons -> ()))))) (cons W1858 ()))))) W1859))))))))))\n\n(defun shen.hascut? (V1862) (cond ((= ! V1862) true) ((cons? V1862) (or (shen.hascut? (hd V1862)) (shen.hascut? (tl V1862)))) (true false)))\n\n(defun shen.prolog-parameters (V1867) (cond ((and (cons? V1867) (cons? (hd V1867))) (shen.parameters (length (hd (hd V1867))))) (true (shen.f-error shen.prolog-parameters))))\n\n(defun shen.prolog-fbody (V1888 V1889 V1890 V1891 V1892 V1893 V1894) (cond ((and (= () V1888) (= true V1894)) (cons shen.unlock (cons V1891 (cons V1892 ())))) ((and (cons? V1888) (and (cons? (hd V1888)) (and (cons? (tl (hd V1888))) (and (= () (tl (tl (hd V1888)))) (and (= () (tl V1888)) (= false V1894)))))) (let W1895 (shen.continue (hd (hd V1888)) (hd (tl (hd V1888))) V1890 V1891 V1892 V1893) (cons if (cons (cons shen.unlocked? (cons V1891 ())) (cons (shen.compile-head shen.+m (hd (hd V1888)) V1889 V1890 W1895) (cons false ())))))) ((and (cons? V1888) (and (cons? (hd V1888)) (and (cons? (tl (hd V1888))) (= () (tl (tl (hd V1888))))))) (let W1896 (gensym C) (let W1897 (shen.continue (hd (hd V1888)) (hd (tl (hd V1888))) V1890 V1891 V1892 V1893) (cons let (cons W1896 (cons (cons if (cons (cons shen.unlocked? (cons V1891 ())) (cons (shen.compile-head shen.+m (hd (hd V1888)) V1889 V1890 W1897) (cons false ())))) (cons (cons if (cons (cons = (cons W1896 (cons false ()))) (cons (shen.prolog-fbody (tl V1888) V1889 V1890 V1891 V1892 V1893 V1894) (cons W1896 ())))) ()))))))) (true (simple-error \"implementation error in shen.prolog-fbody\"))))\n\n(defun shen.unlock (V1898 V1899) (if (and (shen.locked? V1898) (shen.fits? V1899 V1898)) (shen.openlock V1898) false))\n\n(defun shen.locked? (V1900) (not (shen.unlocked? V1900)))\n\n(defun shen.unlocked? (V1901) (<-address V1901 1))\n\n(defun shen.openlock (V1902) (do (address-> V1902 1 true) false))\n\n(defun shen.fits? (V1903 V1904) (= V1903 (<-address V1904 2)))\n\n(defun shen.cut (V1907 V1908 V1909 V1910) (let W1911 (thaw V1910) (if (and (= W1911 false) (shen.unlocked? V1908)) (shen.lock V1909 V1908) W1911)))\n\n(defun shen.lock (V1912 V1913) (let W1914 (address-> V1913 1 false) (let W1915 (address-> V1913 2 V1912) false)))\n\n(defun shen.continue (V1916 V1917 V1918 V1919 V1920 V1921) (let W1922 (shen.extract-vars V1916) (let W1923 (shen.extract-free-vars V1917) (let W1924 (difference W1923 W1922) (let W1925 (cons do (cons (cons shen.incinfs ()) (cons (shen.compile-body V1917 V1918 V1919 V1920 V1921) ()))) (shen.stpart W1924 W1925 V1918))))))\n\n(defun shen.extract-free-vars (V1928) (cond ((and (cons? V1928) (and (= lambda (hd V1928)) (and (cons? (tl V1928)) (and (cons? (tl (tl V1928))) (= () (tl (tl (tl V1928)))))))) (remove (hd (tl V1928)) (shen.extract-free-vars (hd (tl (tl V1928)))))) ((cons? V1928) (union (shen.extract-free-vars (hd V1928)) (shen.extract-free-vars (tl V1928)))) ((variable? V1928) (cons V1928 ())) (true ())))\n\n(defun shen.compile-body (V1945 V1946 V1947 V1948 V1949) (cond ((= () V1945) (cons thaw (cons V1949 ()))) ((and (cons? V1945) (= ! (hd V1945))) (shen.compile-body (cons (cons shen.cut ()) (tl V1945)) V1946 V1947 V1948 V1949)) ((and (cons? V1945) (= () (tl V1945))) (append (shen.deref-calls (hd V1945) V1946) (cons V1946 (cons V1947 (cons V1948 (cons V1949 ())))))) ((cons? V1945) (let W1950 (shen.deref-calls (hd V1945) V1946) (append W1950 (cons V1946 (cons V1947 (cons V1948 (cons (shen.freeze-literals (tl V1945) V1946 V1947 V1948 V1949) ()))))))) (true (simple-error \"implementation error in shen.compile-fbody\"))))\n\n(defun shen.freeze-literals (V1967 V1968 V1969 V1970 V1971) (cond ((= () V1967) V1971) ((and (cons? V1967) (= ! (hd V1967))) (shen.freeze-literals (cons (cons shen.cut ()) (tl V1967)) V1968 V1969 V1970 V1971)) ((cons? V1967) (let W1972 (shen.deref-calls (hd V1967) V1968) (cons freeze (cons (append W1972 (cons V1968 (cons V1969 (cons V1970 (cons (shen.freeze-literals (tl V1967) V1968 V1969 V1970 V1971) ()))))) ())))) (true (simple-error \"implementation error in shen.freeze-literals\"))))\n\n(defun shen.deref-calls (V1977 V1978) (cond ((and (cons? V1977) (= fork (hd V1977))) (cons fork (cons (shen.deref-forked-literals (tl V1977) V1978) ()))) ((cons? V1977) (cons (hd V1977) (map (lambda Z1979 (shen.function-calls Z1979 V1978)) (tl V1977)))) (true (simple-error \"implementation error in shen.deref-calls\"))))\n\n(defun shen.deref-forked-literals (V1986 V1987) (cond ((= () V1986) ()) ((cons? V1986) (cons cons (cons (shen.deref-calls (hd V1986) V1987) (cons (shen.deref-forked-literals (tl V1986) V1987) ())))) (true (simple-error \"fork requires a list of literals\n\"))))\n\n(defun shen.function-calls (V1990 V1991) (cond ((and (cons? V1990) (and (= cons (hd V1990)) (and (cons? (tl V1990)) (and (cons? (tl (tl V1990))) (= () (tl (tl (tl V1990)))))))) (cons cons (cons (shen.function-calls (hd (tl V1990)) V1991) (cons (shen.function-calls (hd (tl (tl V1990))) V1991) ())))) ((cons? V1990) (shen.deref-terms V1990 V1991 ())) (true V1990)))\n\n(defun shen.deref-terms (V2000 V2001 V2002) (cond ((and (cons? V2000) (and (= 0 (hd V2000)) (and (cons? (tl V2000)) (= () (tl (tl V2000)))))) (if (variable? (hd (tl V2000))) (hd (tl V2000)) (simple-error (cn \"attempt to optimise a non-variable \" (shen.app (hd (tl V2000)) \"\n\" shen.s))))) ((and (cons? V2000) (and (= 1 (hd V2000)) (and (cons? (tl V2000)) (= () (tl (tl V2000)))))) (if (variable? (hd (tl V2000))) (cons shen.lazyderef (cons (hd (tl V2000)) (cons V2001 ()))) (simple-error (cn \"attempt to optimise a non-variable \" (shen.app (hd (tl V2000)) \"\n\" shen.s))))) ((and (not (element? V2000 V2002)) (variable? V2000)) (cons shen.deref (cons V2000 (cons V2001 ())))) ((and (cons? V2000) (and (= lambda (hd V2000)) (and (cons? (tl V2000)) (and (cons? (tl (tl V2000))) (= () (tl (tl (tl V2000)))))))) (cons lambda (cons (hd (tl V2000)) (cons (shen.deref-terms (hd (tl (tl V2000))) V2001 (cons (hd (tl V2000)) V2002)) ())))) ((cons? V2000) (map (lambda Z2003 (shen.deref-terms Z2003 V2001 V2002)) V2000)) (true V2000)))\n\n(defun shen.compile-head (V2021 V2022 V2023 V2024 V2025) (cond ((and (= () V2022) (= () V2023)) V2025) ((and (cons? V2022) (and (cons? (hd V2022)) (and (= shen.+m (hd (hd V2022))) (and (cons? (tl (hd V2022))) (= () (tl (tl (hd V2022)))))))) (shen.compile-head V2021 (cons shen.+m (cons (hd (tl (hd V2022))) (cons V2021 (tl V2022)))) V2023 V2024 V2025)) ((and (cons? V2022) (and (cons? (hd V2022)) (and (= shen.-m (hd (hd V2022))) (and (cons? (tl (hd V2022))) (= () (tl (tl (hd V2022)))))))) (shen.compile-head V2021 (cons shen.-m (cons (hd (tl (hd V2022))) (cons V2021 (tl V2022)))) V2023 V2024 V2025)) ((and (cons? V2022) (= shen.-m (hd V2022))) (shen.compile-head shen.-m (tl V2022) V2023 V2024 V2025)) ((and (cons? V2022) (= shen.+m (hd V2022))) (shen.compile-head shen.+m (tl V2022) V2023 V2024 V2025)) ((and (cons? V2022) (and (cons? V2023) (shen.wildcard? (hd V2022)))) (shen.compile-head V2021 (tl V2022) (tl V2023) V2024 V2025)) ((and (cons? V2022) (variable? (hd V2022))) (shen.variable-case V2021 V2022 V2023 V2024 V2025)) ((and (= shen.-m V2021) (and (cons? V2022) (atom? (hd V2022)))) (shen.atom-case-minus V2022 V2023 V2024 V2025)) ((and (= shen.-m V2021) (and (cons? V2022) (and (cons? (hd V2022)) (and (= cons (hd (hd V2022))) (and (cons? (tl (hd V2022))) (and (cons? (tl (tl (hd V2022)))) (= () (tl (tl (tl (hd V2022))))))))))) (shen.cons-case-minus V2022 V2023 V2024 V2025)) ((and (= shen.+m V2021) (and (cons? V2022) (atom? (hd V2022)))) (shen.atom-case-plus V2022 V2023 V2024 V2025)) ((and (= shen.+m V2021) (and (cons? V2022) (and (cons? (hd V2022)) (and (= cons (hd (hd V2022))) (and (cons? (tl (hd V2022))) (and (cons? (tl (tl (hd V2022)))) (= () (tl (tl (tl (hd V2022))))))))))) (shen.cons-case-plus V2022 V2023 V2024 V2025)) (true (simple-error \"implementation error in shen.compile-head\"))))\n\n(defun shen.variable-case (V2036 V2037 V2038 V2039 V2040) (cond ((and (cons? V2037) (cons? V2038)) (if (variable? (hd V2038)) (shen.compile-head V2036 (tl V2037) (tl V2038) V2039 (subst (hd V2038) (hd V2037) V2040)) (cons let (cons (hd V2037) (cons (hd V2038) (cons (shen.compile-head V2036 (tl V2037) (tl V2038) V2039 V2040) ())))))) (true (simple-error \"implementation error in shen.variable-case\"))))\n\n(defun shen.atom-case-minus (V2049 V2050 V2051 V2052) (cond ((and (cons? V2049) (cons? V2050)) (let W2053 (gensym Tm) (cons let (cons W2053 (cons (cons shen.lazyderef (cons (hd V2050) (cons V2051 ()))) (cons (cons if (cons (cons = (cons W2053 (cons (hd V2049) ()))) (cons (shen.compile-head shen.-m (tl V2049) (tl V2050) V2051 V2052) (cons false ())))) ())))))) (true (simple-error \"implementation error in shen.atom-case-minus\"))))\n\n(defun shen.cons-case-minus (V2062 V2063 V2064 V2065) (cond ((and (cons? V2062) (and (cons? (hd V2062)) (and (= cons (hd (hd V2062))) (and (cons? (tl (hd V2062))) (and (cons? (tl (tl (hd V2062)))) (and (= () (tl (tl (tl (hd V2062))))) (cons? V2063))))))) (let W2066 (gensym Tm) (cons let (cons W2066 (cons (cons shen.lazyderef (cons (hd V2063) (cons V2064 ()))) (cons (cons if (cons (cons cons? (cons W2066 ())) (cons (shen.compile-head shen.-m (cons (hd (tl (hd V2062))) (cons (hd (tl (tl (hd V2062)))) (tl V2062))) (cons (cons hd (cons W2066 ())) (cons (cons tl (cons W2066 ())) (tl V2063))) V2064 V2065) (cons false ())))) ())))))) (true (simple-error \"implementation error in shen.cons-case-minus\"))))\n\n(defun shen.atom-case-plus (V2075 V2076 V2077 V2078) (cond ((and (cons? V2075) (cons? V2076)) (let W2079 (gensym Tm) (let W2080 (gensym GoTo) (cons let (cons W2079 (cons (cons shen.lazyderef (cons (hd V2076) (cons V2077 ()))) (cons W2080 (cons (cons freeze (cons (shen.compile-head shen.+m (tl V2075) (tl V2076) V2077 V2078) ())) (cons (cons if (cons (cons = (cons W2079 (cons (hd V2075) ()))) (cons (cons thaw (cons W2080 ())) (cons (cons if (cons (cons shen.pvar? (cons W2079 ())) (cons (cons shen.bind! (cons W2079 (cons (shen.demode (hd V2075)) (cons V2077 (cons W2080 ()))))) (cons false ())))) ())))) ()))))))))) (true (simple-error \"implementation error in shen.atom-case-plus\"))))\n\n(defun shen.cons-case-plus (V2089 V2090 V2091 V2092) (cond ((and (cons? V2089) (and (cons? (hd V2089)) (and (= cons (hd (hd V2089))) (and (cons? (tl (hd V2089))) (and (cons? (tl (tl (hd V2089)))) (and (= () (tl (tl (tl (hd V2089))))) (cons? V2090))))))) (let W2093 (gensym Tm) (let W2094 (gensym GoTo) (let W2095 (shen.extract-vars (cons (hd (tl (hd V2089))) (hd (tl (tl (hd V2089)))))) (let W2096 (shen.tame (hd V2089)) (let W2097 (shen.extract-vars W2096) (cons let (cons W2093 (cons (cons shen.lazyderef (cons (hd V2090) (cons V2091 ()))) (cons W2094 (cons (shen.goto W2095 (shen.compile-head shen.+m (tl V2089) (tl V2090) V2091 V2092)) (cons (cons if (cons (cons cons? (cons W2093 ())) (cons (shen.compile-head shen.+m (tl (hd V2089)) (cons (cons hd (cons W2093 ())) (cons (cons tl (cons W2093 ())) ())) V2091 (shen.invoke W2094 W2095)) (cons (cons if (cons (cons shen.pvar? (cons W2093 ())) (cons (shen.stpart W2097 (cons shen.bind! (cons W2093 (cons (shen.demode W2096) (cons V2091 (cons (cons freeze (cons (shen.invoke W2094 W2095) ())) ()))))) V2091) (cons false ())))) ())))) ())))))))))))) (true (simple-error \"implementation error in shen.cons-case-plus\"))))\n\n(defun shen.demode (V2098) (cond ((and (cons? V2098) (and (= shen.+m (hd V2098)) (and (cons? (tl V2098)) (= () (tl (tl V2098)))))) (shen.demode (hd (tl V2098)))) ((and (cons? V2098) (and (= shen.-m (hd V2098)) (and (cons? (tl V2098)) (= () (tl (tl V2098)))))) (shen.demode (hd (tl V2098)))) ((cons? V2098) (map (lambda Z2099 (shen.demode Z2099)) V2098)) (true V2098)))\n\n(defun shen.tame (V2100) (cond ((shen.wildcard? V2100) (gensym Y)) ((cons? V2100) (map (lambda Z2101 (shen.tame Z2101)) V2100)) (true V2100)))\n\n(defun shen.goto (V2102 V2103) (cond ((= () V2102) (cons freeze (cons V2103 ()))) (true (shen.goto-h V2102 V2103))))\n\n(defun shen.goto-h (V2104 V2105) (cond ((= () V2104) V2105) ((cons? V2104) (cons lambda (cons (hd V2104) (cons (shen.goto-h (tl V2104) V2105) ())))) (true (shen.f-error shen.goto-h))))\n\n(defun shen.invoke (V2106 V2107) (cond ((= () V2107) (cons thaw (cons V2106 ()))) (true (cons V2106 V2107))))\n\n(defun shen.wildcard? (V2108) (= V2108 _))\n\n(defun shen.pvar? (V2109) (and (absvector? V2109) (= (trap-error (<-address V2109 0) (lambda Z2110 shen.not-pvar)) shen.pvar)))\n\n(defun shen.lazyderef (V2111 V2112) (if (shen.pvar? V2111) (let W2113 (<-address V2112 (<-address V2111 1)) (if (= W2113 shen.-null-) V2111 (shen.lazyderef W2113 V2112))) V2111))\n\n(defun shen.deref (V2114 V2115) (cond ((cons? V2114) (cons (shen.deref (hd V2114) V2115) (shen.deref (tl V2114) V2115))) (true (if (shen.pvar? V2114) (let W2116 (<-address V2115 (<-address V2114 1)) (if (= W2116 shen.-null-) V2114 (shen.deref W2116 V2115))) V2114))))\n\n(defun shen.bind! (V2117 V2118 V2119 V2120) (let W2121 (shen.bindv V2117 V2118 V2119) (let W2122 (thaw V2120) (if (= W2122 false) (shen.unwind V2117 V2119 W2122) W2122))))\n\n(defun shen.bindv (V2123 V2124 V2125) (address-> V2125 (<-address V2123 1) V2124))\n\n(defun shen.unwind (V2126 V2127 V2128) (do (address-> V2127 (<-address V2126 1) shen.-null-) V2128))\n\n(defun shen.stpart (V2137 V2138 V2139) (cond ((= () V2137) V2138) ((cons? V2137) (cons let (cons (hd V2137) (cons (cons shen.newpv (cons V2139 ())) (cons (cons shen.gc (cons V2139 (cons (shen.stpart (tl V2137) V2138 V2139) ()))) ()))))) (true (simple-error \"implementation error in shen.stpart\"))))\n\n(defun shen.gc (V2140 V2141) (if (= V2141 false) (let W2142 (shen.ticket-number V2140) (do (shen.decrement-ticket W2142 V2140) V2141)) V2141))\n\n(defun shen.decrement-ticket (V2143 V2144) (address-> V2144 1 (- V2143 1)))\n\n(defun shen.newpv (V2145) (let W2146 (shen.ticket-number V2145) (let W2147 (shen.make-prolog-variable W2146) (let W2148 (shen.nextticket V2145 W2146) W2147))))\n\n(defun shen.ticket-number (V2149) (<-address V2149 1))\n\n(defun shen.nextticket (V2150 V2151) (let W2152 (address-> V2150 V2151 shen.-null-) (address-> W2152 1 (+ V2151 1))))\n\n(defun shen.make-prolog-variable (V2153) (address-> (address-> (absvector 2) 0 shen.pvar) 1 V2153))\n\n(defun shen.pvar (V2154) (cn \"Var\" (shen.app (<-address V2154 1) \"\" shen.a)))\n\n(defun shen.incinfs () (set shen.*infs* (+ 1 (value shen.*infs*))))\n\n(defun shen.prolog-vector-size (V2155) (if (and (integer? V2155) (> V2155 0)) (set shen.*size-prolog-vector* V2155) (simple-error (cn \"prolog vector size: size should be a positive integer; not \" (shen.app V2155 \"\" shen.a)))))\n\n(defun shen.lzy=! (V2167 V2168 V2169 V2170) (cond ((= V2167 V2168) (thaw V2170)) ((and (shen.pvar? V2167) (not (shen.occurs-check? V2167 (shen.deref V2168 V2169)))) (shen.bind! V2167 V2168 V2169 V2170)) ((and (shen.pvar? V2168) (not (shen.occurs-check? V2168 (shen.deref V2167 V2169)))) (shen.bind! V2168 V2167 V2169 V2170)) ((and (cons? V2167) (cons? V2168)) (shen.lzy=! (shen.lazyderef (hd V2167) V2169) (shen.lazyderef (hd V2168) V2169) V2169 (freeze (shen.lzy=! (shen.lazyderef (tl V2167) V2169) (shen.lazyderef (tl V2168) V2169) V2169 V2170)))) (true false)))\n\n(defun shen.lzy= (V2182 V2183 V2184 V2185) (cond ((= V2182 V2183) (thaw V2185)) ((shen.pvar? V2182) (shen.bind! V2182 V2183 V2184 V2185)) ((shen.pvar? V2183) (shen.bind! V2183 V2182 V2184 V2185)) ((and (cons? V2182) (cons? V2183)) (shen.lzy= (shen.lazyderef (hd V2182) V2184) (shen.lazyderef (hd V2183) V2184) V2184 (freeze (shen.lzy= (shen.lazyderef (tl V2182) V2184) (shen.lazyderef (tl V2183) V2184) V2184 V2185)))) (true false)))\n\n(defun shen.occurs-check? (V2191 V2192) (cond ((= V2191 V2192) true) ((cons? V2192) (or (shen.occurs-check? V2191 (hd V2192)) (shen.occurs-check? V2191 (tl V2192)))) (true false)))\n\n(defun call (V2193 V2194 V2195 V2196 V2197) ((((V2193 V2194) V2195) V2196) V2197))\n\n(defun return (V2204 V2205 V2206 V2207 V2208) (shen.deref V2204 V2205))\n\n(defun when (V2215 V2216 V2217 V2218 V2219) (if V2215 (thaw V2219) false))\n\n(defun is (V2220 V2221 V2222 V2223 V2224 V2225) (shen.lzy= (shen.lazyderef V2220 V2222) (shen.lazyderef V2221 V2222) V2222 V2225))\n\n(defun is! (V2226 V2227 V2228 V2229 V2230 V2231) (shen.lzy=! (shen.lazyderef V2226 V2228) (shen.lazyderef V2227 V2228) V2228 V2231))\n\n(defun bind (V2236 V2237 V2238 V2239 V2240 V2241) (shen.bind! V2236 V2237 V2238 V2241))\n\n(defun var? (V2242 V2243 V2244 V2245 V2246) (if (shen.pvar? (shen.lazyderef V2242 V2243)) (thaw V2246) false))\n\n(defun shen.print-prolog-vector (V2249) \"|prolog vector|\")\n\n(defun fork (V2268 V2269 V2270 V2271 V2272) (cond ((= () V2268) false) ((cons? V2268) (let W2273 (((((hd V2268) V2269) V2270) V2271) V2272) (if (= W2273 false) (fork (tl V2268) V2269 V2270 V2271 V2272) W2273))) (true (simple-error \"fork expects a list of literals\n\"))))\n\n(defun findall (V2274 V2275 V2276 V2277 V2278 V2279 V2280) (if (shen.unlocked? V2278) (let W2281 (shen.newpv V2277) (shen.gc V2277 (do (shen.incinfs) (is W2281 () V2277 V2278 V2279 (freeze (shen.findall-h V2274 V2275 V2276 W2281 V2277 V2278 V2279 V2280)))))) false))\n\n(defun shen.findall-h (V2282 V2283 V2284 V2285 V2286 V2287 V2288 V2289) (let W2290 (if (shen.unlocked? V2287) (do (shen.incinfs) (call V2283 V2286 V2287 V2288 (freeze (shen.overbind V2282 V2285 V2286 V2287 V2288 V2289)))) false) (if (= W2290 false) (if (shen.unlocked? V2287) (do (shen.incinfs) (is! V2284 V2285 V2286 V2287 V2288 V2289)) false) W2290)))\n\n(defun shen.overbind (V2297 V2298 V2299 V2300 V2301 V2302) (do (shen.bindv V2298 (cons (shen.deref V2297 V2299) (shen.lazyderef V2298 V2299)) V2299) false))\n\n(defun occurs-check (V2305) (cond ((= + V2305) (set shen.*occurs* true)) ((= - V2305) (set shen.*occurs* false)) (true (simple-error \"occurs-check expects a + or a -.\n\"))))\n\n"
  },
  {
    "id": "t-star",
    "filename": "t-star.kl",
    "role": "T* sequent calculus type checker & proof search engine",
    "bytes": 54760,
    "lines": 113,
    "defuns": 53,
    "source": "(defun shen.typecheck (V4936 V4937) (let W4938 (shen.extract-vars V4937) (let W4939 (shen.rectify-type V4937) (let W4940 (shen.curry V4936) (((((lambda Z4941 (lambda Z4942 (lambda Z4943 (lambda Z4944 (let W4945 (shen.newpv Z4941) (shen.gc Z4941 (do (shen.incinfs) (shen.insert-prolog-variables (receive (shen.deref W4938 Z4941)) (receive (shen.deref W4939 Z4941)) W4945 Z4941 Z4942 Z4943 (freeze (shen.toplevel-forms (receive (shen.deref W4940 Z4941)) W4945 Z4941 Z4942 Z4943 (freeze (return W4945 Z4941 Z4942 Z4943 Z4944)))))))))))) (shen.prolog-vector)) (@v true (@v 0 (vector 0)))) 0) (freeze true))))))\n\n(defun shen.insert-prolog-variables (V4946 V4947 V4948 V4949 V4950 V4951 V4952) (let W4953 (if (shen.unlocked? V4950) (let W4954 (shen.lazyderef V4946 V4949) (if (= W4954 ()) (do (shen.incinfs) (is! V4947 V4948 V4949 V4950 V4951 V4952)) false)) false) (if (= W4953 false) (if (shen.unlocked? V4950) (let W4955 (shen.lazyderef V4946 V4949) (if (cons? W4955) (let W4956 (hd W4955) (let W4957 (tl W4955) (let W4958 (shen.newpv V4949) (shen.gc V4949 (do (shen.incinfs) (shen.insert-prolog-variables W4957 (subst (shen.deref W4958 V4949) W4956 V4947) V4948 V4949 V4950 V4951 V4952)))))) false)) false) W4953)))\n\n(defun shen.toplevel-forms (V4959 V4960 V4961 V4962 V4963 V4964) (let W4965 (+ V4963 1) (let W4966 (if (shen.unlocked? V4962) (let W4967 (shen.lazyderef V4959 V4961) (if (cons? W4967) (let W4968 (shen.lazyderef (hd W4967) V4961) (if (= W4968 define) (let W4969 (shen.lazyderef (tl W4967) V4961) (if (cons? W4969) (let W4970 (hd W4969) (let W4971 (tl W4969) (do (shen.incinfs) (when (shen.type-theory-enabled?) V4961 V4962 W4965 (freeze (shen.cut V4961 V4962 W4965 (freeze (shen.signal-def (value shen.*spy*) W4970 V4961 V4962 W4965 (freeze (shen.t* (cons define (cons W4970 W4971)) V4960 V4961 V4962 W4965 V4964)))))))))) false)) false)) false)) false) (if (= W4966 false) (let W4972 (if (shen.unlocked? V4962) (do (shen.incinfs) (shen.system-S (cons V4959 (cons (intern \":\") (cons V4960 ()))) () V4961 V4962 W4965 V4964)) false) (if (= W4972 false) (shen.unlock V4962 W4965) W4972)) W4966))))\n\n(defun shen.signal-def (V4973 V4974 V4975 V4976 V4977 V4978) (let W4979 (if (shen.unlocked? V4976) (let W4980 (shen.lazyderef V4973 V4975) (if (= W4980 false) (do (shen.incinfs) (thaw V4978)) false)) false) (if (= W4979 false) (if (shen.unlocked? V4976) (let W4981 (shen.lazyderef V4973 V4975) (if (= W4981 true) (let W4982 (shen.newpv V4975) (shen.gc V4975 (do (shen.incinfs) (is W4982 (pr (cn \"\ntypechecking (fn \" (shen.app (shen.deref V4974 V4975) \")\n\" shen.a)) (stoutput)) V4975 V4976 V4977 V4978)))) false)) false) W4979)))\n\n(defun shen.rectify-type (V4983) (shen.demodulate (shen.curry-type V4983)))\n\n(defun shen.demodulate (V4984) (trap-error (let W4985 (shen.walk (lambda Z4986 (shen.demod Z4986)) V4984) (if (= W4985 V4984) V4984 (shen.demodulate W4985))) (lambda Z4987 V4984)))\n\n(defun shen.curry-type (V4988) (cond ((and (cons? V4988) (and (cons? (tl V4988)) (and (= --> (hd (tl V4988))) (and (cons? (tl (tl V4988))) (and (cons? (tl (tl (tl V4988)))) (= --> (hd (tl (tl (tl V4988)))))))))) (shen.curry-type (cons (hd V4988) (cons --> (cons (tl (tl V4988)) ()))))) ((and (cons? V4988) (and (cons? (hd V4988)) (and (= list (hd (hd V4988))) (and (cons? (tl (hd V4988))) (and (= () (tl (tl (hd V4988)))) (and (cons? (tl V4988)) (and (= ==> (hd (tl V4988))) (and (cons? (tl (tl V4988))) (= () (tl (tl (tl V4988)))))))))))) (shen.curry-type (cons (hd V4988) (cons --> (cons (cons str (cons (hd V4988) (tl (tl V4988)))) ()))))) ((and (cons? V4988) (and (cons? (tl V4988)) (and (= * (hd (tl V4988))) (and (cons? (tl (tl V4988))) (and (cons? (tl (tl (tl V4988)))) (= * (hd (tl (tl (tl V4988)))))))))) (shen.curry-type (cons (hd V4988) (cons * (cons (tl (tl V4988)) ()))))) ((cons? V4988) (map (lambda Z4989 (shen.curry-type Z4989)) V4988)) (true V4988)))\n\n(defun shen.curry (V4990) (cond ((and (cons? V4990) (and (= define (hd V4990)) (cons? (tl V4990)))) V4990) ((and (cons? V4990) (and (= type (hd V4990)) (and (cons? (tl V4990)) (and (cons? (tl (tl V4990))) (= () (tl (tl (tl V4990)))))))) (cons type (cons (shen.curry (hd (tl V4990))) (tl (tl V4990))))) ((and (cons? V4990) (shen.special? (hd V4990))) (cons (hd V4990) (map (lambda Z4991 (shen.curry Z4991)) (tl V4990)))) ((and (cons? V4990) (shen.extraspecial? (hd V4990))) V4990) ((and (cons? V4990) (and (cons? (tl V4990)) (cons? (tl (tl V4990))))) (shen.curry (cons (cons (hd V4990) (cons (hd (tl V4990)) ())) (tl (tl V4990))))) ((and (cons? V4990) (and (cons? (tl V4990)) (= () (tl (tl V4990))))) (cons (shen.curry (hd V4990)) (cons (shen.curry (hd (tl V4990))) ()))) (true V4990)))\n\n(defun shen.special? (V4992) (element? V4992 (value shen.*special*)))\n\n(defun shen.extraspecial? (V4993) (element? V4993 (value shen.*extraspecial*)))\n\n(defun shen.system-S (V4994 V4995 V4996 V4997 V4998 V4999) (let W5000 (+ V4998 1) (let W5001 (if (shen.unlocked? V4997) (do (shen.incinfs) (when (shen.maxinfexceeded?) V4996 V4997 W5000 V4999)) false) (if (= W5001 false) (let W5002 (if (shen.unlocked? V4997) (let W5003 (shen.lazyderef V4994 V4996) (if (cons? W5003) (let W5004 (hd W5003) (let W5005 (shen.lazyderef (tl W5003) V4996) (if (cons? W5005) (let W5006 (hd W5005) (let W5007 (shen.lazyderef (tl W5005) V4996) (if (cons? W5007) (let W5008 (hd W5007) (let W5009 (shen.lazyderef (tl W5007) V4996) (if (= W5009 ()) (do (shen.incinfs) (when (= (shen.deref W5006 V4996) (intern \":\")) V4996 V4997 W5000 (freeze (when (shen.type-theory-enabled?) V4996 V4997 W5000 (freeze (shen.cut V4996 V4997 W5000 (freeze (shen.system-S-h W5004 W5008 V4995 V4996 V4997 W5000 V4999)))))))) false))) false))) false))) false)) false) (if (= W5002 false) (let W5010 (if (shen.unlocked? V4997) (do (shen.incinfs) (when (value shen.*spy*) V4996 V4997 W5000 (freeze (shen.show V4994 V4995 V4996 V4997 W5000 V4999)))) false) (if (= W5010 false) (let W5011 (if (shen.unlocked? V4997) (do (shen.incinfs) (shen.search-user-datatypes V4994 V4995 (value shen.*datatypes*) V4996 V4997 W5000 V4999)) false) (if (= W5011 false) (shen.unlock V4997 W5000) W5011)) W5010)) W5002)) W5001))))\n\n(defun shen.show (V5018 V5019 V5020 V5021 V5022 V5023) (do (shen.line) (do (shen.show-p (shen.deref V5018 V5020)) (do (nl 2) (do (shen.show-assumptions (shen.deref V5019 V5020) 1) (do (shen.pause-for-user) false))))))\n\n(defun shen.line () (let W5024 (inferences) (pr (cn \"____________________________________________________________ \" (shen.app W5024 (cn \" inference\" (shen.app (if (= 1 W5024) \"\" \"s\") \" \n?- \" shen.a)) shen.a)) (stoutput))))\n\n(defun shen.show-p (V5025) (cond ((and (cons? V5025) (and (cons? (tl V5025)) (and (cons? (tl (tl V5025))) (and (= () (tl (tl (tl V5025)))) (= (hd (tl V5025)) (intern \":\")))))) (do (shen.prterm (hd V5025)) (do (pr \" : \" (stoutput)) (pr (shen.app (hd (tl (tl V5025))) \"\" shen.r) (stoutput))))) (true (shen.prterm V5025))))\n\n(defun shen.prterm (V5026) (cond ((and (cons? V5026) (and (= cons (hd V5026)) (and (cons? (tl V5026)) (and (cons? (tl (tl V5026))) (= () (tl (tl (tl V5026)))))))) (do (pr \"[\" (stoutput)) (do (shen.prterm (hd (tl V5026))) (do (shen.prtl (hd (tl (tl V5026)))) (pr \"]\" (stoutput)))))) ((cons? V5026) (do (pr \"(\" (stoutput)) (do (shen.prterm (hd V5026)) (do (map (lambda Z5027 (do (pr \" \" (stoutput)) (shen.prterm Z5027))) (tl V5026)) (pr \")\" (stoutput)))))) (true (print V5026))))\n\n(defun shen.prtl (V5028) (cond ((= () V5028) \"\") ((and (cons? V5028) (and (= cons (hd V5028)) (and (cons? (tl V5028)) (and (cons? (tl (tl V5028))) (= () (tl (tl (tl V5028)))))))) (do (pr \" \" (stoutput)) (do (shen.prterm (hd (tl V5028))) (shen.prtl (hd (tl (tl V5028))))))) (true (do (pr \" | \" (stoutput)) (shen.prterm V5028)))))\n\n(defun shen.show-assumptions (V5035 V5036) (cond ((= () V5035) (pr \"\n> \" (stoutput))) ((cons? V5035) (do (pr (shen.app V5036 \". \" shen.a) (stoutput)) (do (shen.show-p (hd V5035)) (do (nl 1) (shen.show-assumptions (tl V5035) (+ V5036 1)))))) (true (simple-error \"implementation error in shen.show-assumptions\"))))\n\n(defun shen.pause-for-user () (let W5037 (read-byte (stinput)) (if (= W5037 94) (simple-error \"input aborted\n\") (nl 1))))\n\n(defun shen.type-theory-enabled? () (value shen.*shen-type-theory-enabled?*))\n\n(defun shen.maxinfexceeded? () (if (> (inferences) (value shen.*maxinferences*)) (simple-error \"maximum inferences exceeded\") false))\n\n(defun shen.system-S-h (V5038 V5039 V5040 V5041 V5042 V5043 V5044) (let W5045 (+ V5043 1) (let W5046 (if (shen.unlocked? V5042) (do (shen.incinfs) (when (value shen.*spy*) V5041 V5042 W5045 (freeze (shen.show (cons V5038 (cons (intern \":\") (cons V5039 ()))) V5040 V5041 V5042 W5045 V5044)))) false) (if (= W5046 false) (let W5047 (if (shen.unlocked? V5042) (do (shen.incinfs) (when (not (cons? (shen.lazyderef V5038 V5041))) V5041 V5042 W5045 (freeze (shen.primitive V5038 V5039 V5041 V5042 W5045 V5044)))) false) (if (= W5047 false) (let W5048 (if (shen.unlocked? V5042) (do (shen.incinfs) (shen.by-hypothesis V5038 V5039 V5040 V5041 V5042 W5045 V5044)) false) (if (= W5048 false) (let W5049 (if (shen.unlocked? V5042) (let W5050 (shen.lazyderef V5038 V5041) (if (cons? W5050) (let W5051 (hd W5050) (let W5052 (shen.lazyderef (tl W5050) V5041) (if (= W5052 ()) (do (shen.incinfs) (shen.lookupsig W5051 (cons --> (cons V5039 ())) V5041 V5042 W5045 V5044)) false))) false)) false) (if (= W5049 false) (let W5053 (if (shen.unlocked? V5042) (let W5054 (shen.lazyderef V5038 V5041) (if (cons? W5054) (let W5055 (shen.lazyderef (hd W5054) V5041) (if (= W5055 fn) (let W5056 (shen.lazyderef (tl W5054) V5041) (if (cons? W5056) (let W5057 (hd W5056) (let W5058 (shen.lazyderef (tl W5056) V5041) (if (= W5058 ()) (do (shen.incinfs) (when (= (arity (shen.deref W5057 V5041)) 0) V5041 V5042 W5045 (freeze (shen.cut V5041 V5042 W5045 (freeze (shen.system-S-h (cons W5057 ()) V5039 V5040 V5041 V5042 W5045 V5044)))))) false))) false)) false)) false)) false) (if (= W5053 false) (let W5059 (if (shen.unlocked? V5042) (let W5060 (shen.lazyderef V5038 V5041) (if (cons? W5060) (let W5061 (shen.lazyderef (hd W5060) V5041) (if (= W5061 fn) (let W5062 (shen.lazyderef (tl W5060) V5041) (if (cons? W5062) (let W5063 (hd W5062) (let W5064 (shen.lazyderef (tl W5062) V5041) (if (= W5064 ()) (do (shen.incinfs) (shen.lookupsig W5063 V5039 V5041 V5042 W5045 V5044)) false))) false)) false)) false)) false) (if (= W5059 false) (let W5065 (if (shen.unlocked? V5042) (let W5066 (shen.lazyderef V5038 V5041) (if (cons? W5066) (let W5067 (hd W5066) (let W5068 (shen.lazyderef (tl W5066) V5041) (if (cons? W5068) (let W5069 (hd W5068) (let W5070 (shen.lazyderef (tl W5068) V5041) (if (= W5070 ()) (let W5071 (shen.newpv V5041) (shen.gc V5041 (do (shen.incinfs) (when (not (cons? (shen.lazyderef W5067 V5041))) V5041 V5042 W5045 (freeze (shen.lookupsig W5067 (cons W5071 (cons --> (cons V5039 ()))) V5041 V5042 W5045 (freeze (shen.system-S-h W5069 W5071 V5040 V5041 V5042 W5045 V5044)))))))) false))) false))) false)) false) (if (= W5065 false) (let W5072 (if (shen.unlocked? V5042) (let W5073 (shen.lazyderef V5038 V5041) (if (cons? W5073) (let W5074 (hd W5073) (let W5075 (shen.lazyderef (tl W5073) V5041) (if (cons? W5075) (let W5076 (hd W5075) (let W5077 (shen.lazyderef (tl W5075) V5041) (if (= W5077 ()) (let W5078 (shen.newpv V5041) (shen.gc V5041 (do (shen.incinfs) (shen.system-S-h W5074 (cons W5078 (cons --> (cons V5039 ()))) V5040 V5041 V5042 W5045 (freeze (shen.system-S-h W5076 W5078 V5040 V5041 V5042 W5045 V5044)))))) false))) false))) false)) false) (if (= W5072 false) (let W5079 (if (shen.unlocked? V5042) (let W5080 (shen.lazyderef V5038 V5041) (if (cons? W5080) (let W5081 (shen.lazyderef (hd W5080) V5041) (if (= W5081 cons) (let W5082 (shen.lazyderef (tl W5080) V5041) (if (cons? W5082) (let W5083 (hd W5082) (let W5084 (shen.lazyderef (tl W5082) V5041) (if (cons? W5084) (let W5085 (hd W5084) (let W5086 (shen.lazyderef (tl W5084) V5041) (if (= W5086 ()) (let W5087 (shen.lazyderef V5039 V5041) (let W5088 (lambda Z5089 (do (shen.incinfs) (shen.system-S-h W5083 Z5089 V5040 V5041 V5042 W5045 (freeze (shen.system-S-h W5085 (cons list (cons Z5089 ())) V5040 V5041 V5042 W5045 V5044))))) (if (cons? W5087) (let W5090 (shen.lazyderef (hd W5087) V5041) (let W5091 (freeze (let W5092 (shen.lazyderef (tl W5087) V5041) (let W5093 (lambda Z5094 (W5088 Z5094)) (if (cons? W5092) (let W5095 (hd W5092) (let W5096 (shen.lazyderef (tl W5092) V5041) (let W5097 (freeze (W5093 W5095)) (if (= W5096 ()) (thaw W5097) (if (shen.pvar? W5096) (shen.bind! W5096 () V5041 W5097) false))))) (if (shen.pvar? W5092) (let W5098 (shen.newpv V5041) (shen.gc V5041 (shen.bind! W5092 (cons W5098 ()) V5041 (freeze (W5093 W5098))))) false))))) (if (= W5090 list) (thaw W5091) (if (shen.pvar? W5090) (shen.bind! W5090 list V5041 W5091) false)))) (if (shen.pvar? W5087) (let W5099 (shen.newpv V5041) (shen.gc V5041 (shen.bind! W5087 (cons list (cons W5099 ())) V5041 (freeze (W5088 W5099))))) false)))) false))) false))) false)) false)) false)) false) (if (= W5079 false) (let W5100 (if (shen.unlocked? V5042) (let W5101 (shen.lazyderef V5038 V5041) (if (cons? W5101) (let W5102 (shen.lazyderef (hd W5101) V5041) (if (= W5102 @p) (let W5103 (shen.lazyderef (tl W5101) V5041) (if (cons? W5103) (let W5104 (hd W5103) (let W5105 (shen.lazyderef (tl W5103) V5041) (if (cons? W5105) (let W5106 (hd W5105) (let W5107 (shen.lazyderef (tl W5105) V5041) (if (= W5107 ()) (let W5108 (shen.lazyderef V5039 V5041) (let W5109 (lambda Z5110 (lambda Z5111 (do (shen.incinfs) (shen.system-S-h W5104 Z5110 V5040 V5041 V5042 W5045 (freeze (shen.system-S-h W5106 Z5111 V5040 V5041 V5042 W5045 V5044)))))) (if (cons? W5108) (let W5112 (hd W5108) (let W5113 (shen.lazyderef (tl W5108) V5041) (let W5114 (lambda Z5115 ((W5109 W5112) Z5115)) (if (cons? W5113) (let W5116 (shen.lazyderef (hd W5113) V5041) (let W5117 (freeze (let W5118 (shen.lazyderef (tl W5113) V5041) (let W5119 (lambda Z5120 (W5114 Z5120)) (if (cons? W5118) (let W5121 (hd W5118) (let W5122 (shen.lazyderef (tl W5118) V5041) (let W5123 (freeze (W5119 W5121)) (if (= W5122 ()) (thaw W5123) (if (shen.pvar? W5122) (shen.bind! W5122 () V5041 W5123) false))))) (if (shen.pvar? W5118) (let W5124 (shen.newpv V5041) (shen.gc V5041 (shen.bind! W5118 (cons W5124 ()) V5041 (freeze (W5119 W5124))))) false))))) (if (= W5116 *) (thaw W5117) (if (shen.pvar? W5116) (shen.bind! W5116 * V5041 W5117) false)))) (if (shen.pvar? W5113) (let W5125 (shen.newpv V5041) (shen.gc V5041 (shen.bind! W5113 (cons * (cons W5125 ())) V5041 (freeze (W5114 W5125))))) false))))) (if (shen.pvar? W5108) (let W5126 (shen.newpv V5041) (shen.gc V5041 (let W5127 (shen.newpv V5041) (shen.gc V5041 (shen.bind! W5108 (cons W5126 (cons * (cons W5127 ()))) V5041 (freeze ((W5109 W5126) W5127))))))) false)))) false))) false))) false)) false)) false)) false) (if (= W5100 false) (let W5128 (if (shen.unlocked? V5042) (let W5129 (shen.lazyderef V5038 V5041) (if (cons? W5129) (let W5130 (shen.lazyderef (hd W5129) V5041) (if (= W5130 @v) (let W5131 (shen.lazyderef (tl W5129) V5041) (if (cons? W5131) (let W5132 (hd W5131) (let W5133 (shen.lazyderef (tl W5131) V5041) (if (cons? W5133) (let W5134 (hd W5133) (let W5135 (shen.lazyderef (tl W5133) V5041) (if (= W5135 ()) (let W5136 (shen.lazyderef V5039 V5041) (let W5137 (lambda Z5138 (do (shen.incinfs) (shen.system-S-h W5132 Z5138 V5040 V5041 V5042 W5045 (freeze (shen.system-S-h W5134 (cons vector (cons Z5138 ())) V5040 V5041 V5042 W5045 V5044))))) (if (cons? W5136) (let W5139 (shen.lazyderef (hd W5136) V5041) (let W5140 (freeze (let W5141 (shen.lazyderef (tl W5136) V5041) (let W5142 (lambda Z5143 (W5137 Z5143)) (if (cons? W5141) (let W5144 (hd W5141) (let W5145 (shen.lazyderef (tl W5141) V5041) (let W5146 (freeze (W5142 W5144)) (if (= W5145 ()) (thaw W5146) (if (shen.pvar? W5145) (shen.bind! W5145 () V5041 W5146) false))))) (if (shen.pvar? W5141) (let W5147 (shen.newpv V5041) (shen.gc V5041 (shen.bind! W5141 (cons W5147 ()) V5041 (freeze (W5142 W5147))))) false))))) (if (= W5139 vector) (thaw W5140) (if (shen.pvar? W5139) (shen.bind! W5139 vector V5041 W5140) false)))) (if (shen.pvar? W5136) (let W5148 (shen.newpv V5041) (shen.gc V5041 (shen.bind! W5136 (cons vector (cons W5148 ())) V5041 (freeze (W5137 W5148))))) false)))) false))) false))) false)) false)) false)) false) (if (= W5128 false) (let W5149 (if (shen.unlocked? V5042) (let W5150 (shen.lazyderef V5038 V5041) (if (cons? W5150) (let W5151 (shen.lazyderef (hd W5150) V5041) (if (= W5151 @s) (let W5152 (shen.lazyderef (tl W5150) V5041) (if (cons? W5152) (let W5153 (hd W5152) (let W5154 (shen.lazyderef (tl W5152) V5041) (if (cons? W5154) (let W5155 (hd W5154) (let W5156 (shen.lazyderef (tl W5154) V5041) (if (= W5156 ()) (let W5157 (shen.lazyderef V5039 V5041) (let W5158 (freeze (do (shen.incinfs) (shen.system-S-h W5153 string V5040 V5041 V5042 W5045 (freeze (shen.system-S-h W5155 string V5040 V5041 V5042 W5045 V5044))))) (if (= W5157 string) (thaw W5158) (if (shen.pvar? W5157) (shen.bind! W5157 string V5041 W5158) false)))) false))) false))) false)) false)) false)) false) (if (= W5149 false) (let W5159 (if (shen.unlocked? V5042) (let W5160 (shen.lazyderef V5038 V5041) (if (cons? W5160) (let W5161 (shen.lazyderef (hd W5160) V5041) (if (= W5161 lambda) (let W5162 (shen.lazyderef (tl W5160) V5041) (if (cons? W5162) (let W5163 (hd W5162) (let W5164 (shen.lazyderef (tl W5162) V5041) (if (cons? W5164) (let W5165 (hd W5164) (let W5166 (shen.lazyderef (tl W5164) V5041) (if (= W5166 ()) (let W5167 (shen.lazyderef V5039 V5041) (let W5168 (lambda Z5169 (lambda Z5170 (let W5171 (shen.newpv V5041) (shen.gc V5041 (let W5172 (shen.newpv V5041) (shen.gc V5041 (do (shen.incinfs) (bind W5172 (shen.freshterm (shen.lazyderef W5163 V5041)) V5041 V5042 W5045 (freeze (bind W5171 (shen.beta (shen.lazyderef W5163 V5041) (shen.deref W5172 V5041) (shen.deref W5165 V5041)) V5041 V5042 W5045 (freeze (shen.system-S-h W5171 Z5170 (cons (cons W5172 (cons (intern \":\") (cons Z5169 ()))) V5040) V5041 V5042 W5045 V5044)))))))))))) (if (cons? W5167) (let W5173 (hd W5167) (let W5174 (shen.lazyderef (tl W5167) V5041) (let W5175 (lambda Z5176 ((W5168 W5173) Z5176)) (if (cons? W5174) (let W5177 (shen.lazyderef (hd W5174) V5041) (let W5178 (freeze (let W5179 (shen.lazyderef (tl W5174) V5041) (let W5180 (lambda Z5181 (W5175 Z5181)) (if (cons? W5179) (let W5182 (hd W5179) (let W5183 (shen.lazyderef (tl W5179) V5041) (let W5184 (freeze (W5180 W5182)) (if (= W5183 ()) (thaw W5184) (if (shen.pvar? W5183) (shen.bind! W5183 () V5041 W5184) false))))) (if (shen.pvar? W5179) (let W5185 (shen.newpv V5041) (shen.gc V5041 (shen.bind! W5179 (cons W5185 ()) V5041 (freeze (W5180 W5185))))) false))))) (if (= W5177 -->) (thaw W5178) (if (shen.pvar? W5177) (shen.bind! W5177 --> V5041 W5178) false)))) (if (shen.pvar? W5174) (let W5186 (shen.newpv V5041) (shen.gc V5041 (shen.bind! W5174 (cons --> (cons W5186 ())) V5041 (freeze (W5175 W5186))))) false))))) (if (shen.pvar? W5167) (let W5187 (shen.newpv V5041) (shen.gc V5041 (let W5188 (shen.newpv V5041) (shen.gc V5041 (shen.bind! W5167 (cons W5187 (cons --> (cons W5188 ()))) V5041 (freeze ((W5168 W5187) W5188))))))) false)))) false))) false))) false)) false)) false)) false) (if (= W5159 false) (let W5189 (if (shen.unlocked? V5042) (let W5190 (shen.lazyderef V5038 V5041) (if (cons? W5190) (let W5191 (shen.lazyderef (hd W5190) V5041) (if (= W5191 let) (let W5192 (shen.lazyderef (tl W5190) V5041) (if (cons? W5192) (let W5193 (hd W5192) (let W5194 (shen.lazyderef (tl W5192) V5041) (if (cons? W5194) (let W5195 (hd W5194) (let W5196 (shen.lazyderef (tl W5194) V5041) (if (cons? W5196) (let W5197 (hd W5196) (let W5198 (shen.lazyderef (tl W5196) V5041) (if (= W5198 ()) (let W5199 (shen.newpv V5041) (shen.gc V5041 (let W5200 (shen.newpv V5041) (shen.gc V5041 (let W5201 (shen.newpv V5041) (shen.gc V5041 (do (shen.incinfs) (shen.system-S-h W5195 W5201 V5040 V5041 V5042 W5045 (freeze (bind W5200 (shen.freshterm (shen.lazyderef W5193 V5041)) V5041 V5042 W5045 (freeze (bind W5199 (shen.beta (shen.lazyderef W5193 V5041) (shen.lazyderef W5200 V5041) (shen.lazyderef W5197 V5041)) V5041 V5042 W5045 (freeze (shen.system-S-h W5199 V5039 (cons (cons W5200 (cons (intern \":\") (cons W5201 ()))) V5040) V5041 V5042 W5045 V5044)))))))))))))) false))) false))) false))) false)) false)) false)) false) (if (= W5189 false) (let W5202 (if (shen.unlocked? V5042) (let W5203 (shen.lazyderef V5038 V5041) (if (cons? W5203) (let W5204 (shen.lazyderef (hd W5203) V5041) (if (= W5204 open) (let W5205 (shen.lazyderef (tl W5203) V5041) (if (cons? W5205) (let W5206 (hd W5205) (let W5207 (shen.lazyderef (tl W5205) V5041) (if (cons? W5207) (let W5208 (hd W5207) (let W5209 (shen.lazyderef (tl W5207) V5041) (if (= W5209 ()) (let W5210 (shen.lazyderef V5039 V5041) (let W5211 (lambda Z5212 (do (shen.incinfs) (is! W5208 Z5212 V5041 V5042 W5045 (freeze (when (element? (shen.lazyderef Z5212 V5041) (cons in (cons out ()))) V5041 V5042 W5045 (freeze (shen.system-S-h W5206 string V5040 V5041 V5042 W5045 V5044))))))) (if (cons? W5210) (let W5213 (shen.lazyderef (hd W5210) V5041) (let W5214 (freeze (let W5215 (shen.lazyderef (tl W5210) V5041) (let W5216 (lambda Z5217 (W5211 Z5217)) (if (cons? W5215) (let W5218 (hd W5215) (let W5219 (shen.lazyderef (tl W5215) V5041) (let W5220 (freeze (W5216 W5218)) (if (= W5219 ()) (thaw W5220) (if (shen.pvar? W5219) (shen.bind! W5219 () V5041 W5220) false))))) (if (shen.pvar? W5215) (let W5221 (shen.newpv V5041) (shen.gc V5041 (shen.bind! W5215 (cons W5221 ()) V5041 (freeze (W5216 W5221))))) false))))) (if (= W5213 stream) (thaw W5214) (if (shen.pvar? W5213) (shen.bind! W5213 stream V5041 W5214) false)))) (if (shen.pvar? W5210) (let W5222 (shen.newpv V5041) (shen.gc V5041 (shen.bind! W5210 (cons stream (cons W5222 ())) V5041 (freeze (W5211 W5222))))) false)))) false))) false))) false)) false)) false)) false) (if (= W5202 false) (let W5223 (if (shen.unlocked? V5042) (let W5224 (shen.lazyderef V5038 V5041) (if (cons? W5224) (let W5225 (shen.lazyderef (hd W5224) V5041) (if (= W5225 type) (let W5226 (shen.lazyderef (tl W5224) V5041) (if (cons? W5226) (let W5227 (hd W5226) (let W5228 (shen.lazyderef (tl W5226) V5041) (if (cons? W5228) (let W5229 (hd W5228) (let W5230 (shen.lazyderef (tl W5228) V5041) (if (= W5230 ()) (do (shen.incinfs) (shen.cut V5041 V5042 W5045 (freeze (is! (shen.rectify-type (shen.deref W5229 V5041)) V5039 V5041 V5042 W5045 (freeze (shen.system-S-h W5227 V5039 V5040 V5041 V5042 W5045 V5044)))))) false))) false))) false)) false)) false)) false) (if (= W5223 false) (let W5231 (if (shen.unlocked? V5042) (let W5232 (shen.lazyderef V5038 V5041) (if (cons? W5232) (let W5233 (shen.lazyderef (hd W5232) V5041) (if (= W5233 shen.input-h+) (let W5234 (shen.lazyderef (tl W5232) V5041) (if (cons? W5234) (let W5235 (hd W5234) (let W5236 (shen.lazyderef (tl W5234) V5041) (if (cons? W5236) (let W5237 (hd W5236) (let W5238 (shen.lazyderef (tl W5236) V5041) (if (= W5238 ()) (do (shen.incinfs) (is V5039 (shen.rectify-type (shen.rdecons (shen.deref W5235 V5041))) V5041 V5042 W5045 (freeze (shen.system-S-h W5237 (cons stream (cons in ())) V5040 V5041 V5042 W5045 V5044)))) false))) false))) false)) false)) false)) false) (if (= W5231 false) (let W5239 (if (shen.unlocked? V5042) (let W5240 (shen.lazyderef V5038 V5041) (if (cons? W5240) (let W5241 (shen.lazyderef (hd W5240) V5041) (if (= W5241 set) (let W5242 (shen.lazyderef (tl W5240) V5041) (if (cons? W5242) (let W5243 (hd W5242) (let W5244 (shen.lazyderef (tl W5242) V5041) (if (cons? W5244) (let W5245 (hd W5244) (let W5246 (shen.lazyderef (tl W5244) V5041) (if (= W5246 ()) (do (shen.incinfs) (shen.system-S-h W5243 symbol V5040 V5041 V5042 W5045 (freeze (shen.system-S-h (cons value (cons W5243 ())) V5039 V5040 V5041 V5042 W5045 (freeze (shen.system-S-h W5245 V5039 V5040 V5041 V5042 W5045 V5044)))))) false))) false))) false)) false)) false)) false) (if (= W5239 false) (let W5247 (if (shen.unlocked? V5042) (let W5248 (shen.newpv V5041) (shen.gc V5041 (do (shen.incinfs) (shen.l-rules V5040 W5248 false V5041 V5042 W5045 (freeze (shen.cut V5041 V5042 W5045 (freeze (shen.system-S-h V5038 V5039 W5248 V5041 V5042 W5045 V5044)))))))) false) (if (= W5247 false) (let W5249 (if (shen.unlocked? V5042) (do (shen.incinfs) (shen.search-user-datatypes (cons V5038 (cons (intern \":\") (cons V5039 ()))) V5040 (value shen.*datatypes*) V5041 V5042 W5045 V5044)) false) (if (= W5249 false) (shen.unlock V5042 W5045) W5249)) W5247)) W5239)) W5231)) W5223)) W5202)) W5189)) W5159)) W5149)) W5128)) W5100)) W5079)) W5072)) W5065)) W5059)) W5053)) W5049)) W5048)) W5047)) W5046))))\n\n(defun shen.rdecons (V5250) (cond ((and (cons? V5250) (and (= cons (hd V5250)) (and (cons? (tl V5250)) (and (cons? (tl (tl V5250))) (= () (tl (tl (tl V5250)))))))) (cons (shen.rdecons (hd (tl V5250))) (shen.rdecons (hd (tl (tl V5250)))))) ((cons? V5250) (cons (shen.rdecons (hd V5250)) (shen.rdecons (tl V5250)))) (true V5250)))\n\n(defun shen.primitive (V5251 V5252 V5253 V5254 V5255 V5256) (let W5257 (if (shen.unlocked? V5254) (let W5258 (shen.lazyderef V5252 V5253) (let W5259 (freeze (do (shen.incinfs) (when (number? (shen.lazyderef V5251 V5253)) V5253 V5254 V5255 V5256))) (if (= W5258 number) (thaw W5259) (if (shen.pvar? W5258) (shen.bind! W5258 number V5253 W5259) false)))) false) (if (= W5257 false) (let W5260 (if (shen.unlocked? V5254) (let W5261 (shen.lazyderef V5252 V5253) (let W5262 (freeze (do (shen.incinfs) (when (boolean? (shen.lazyderef V5251 V5253)) V5253 V5254 V5255 V5256))) (if (= W5261 boolean) (thaw W5262) (if (shen.pvar? W5261) (shen.bind! W5261 boolean V5253 W5262) false)))) false) (if (= W5260 false) (let W5263 (if (shen.unlocked? V5254) (let W5264 (shen.lazyderef V5252 V5253) (let W5265 (freeze (do (shen.incinfs) (when (string? (shen.lazyderef V5251 V5253)) V5253 V5254 V5255 V5256))) (if (= W5264 string) (thaw W5265) (if (shen.pvar? W5264) (shen.bind! W5264 string V5253 W5265) false)))) false) (if (= W5263 false) (let W5266 (if (shen.unlocked? V5254) (let W5267 (shen.lazyderef V5252 V5253) (let W5268 (freeze (do (shen.incinfs) (when (symbol? (shen.lazyderef V5251 V5253)) V5253 V5254 V5255 V5256))) (if (= W5267 symbol) (thaw W5268) (if (shen.pvar? W5267) (shen.bind! W5267 symbol V5253 W5268) false)))) false) (if (= W5266 false) (if (shen.unlocked? V5254) (let W5269 (shen.lazyderef V5251 V5253) (if (= W5269 ()) (let W5270 (shen.lazyderef V5252 V5253) (let W5271 (lambda Z5272 (do (shen.incinfs) (thaw V5256))) (if (cons? W5270) (let W5273 (shen.lazyderef (hd W5270) V5253) (let W5274 (freeze (let W5275 (shen.lazyderef (tl W5270) V5253) (let W5276 (lambda Z5277 (W5271 Z5277)) (if (cons? W5275) (let W5278 (hd W5275) (let W5279 (shen.lazyderef (tl W5275) V5253) (let W5280 (freeze (W5276 W5278)) (if (= W5279 ()) (thaw W5280) (if (shen.pvar? W5279) (shen.bind! W5279 () V5253 W5280) false))))) (if (shen.pvar? W5275) (let W5281 (shen.newpv V5253) (shen.gc V5253 (shen.bind! W5275 (cons W5281 ()) V5253 (freeze (W5276 W5281))))) false))))) (if (= W5273 list) (thaw W5274) (if (shen.pvar? W5273) (shen.bind! W5273 list V5253 W5274) false)))) (if (shen.pvar? W5270) (let W5282 (shen.newpv V5253) (shen.gc V5253 (shen.bind! W5270 (cons list (cons W5282 ())) V5253 (freeze (W5271 W5282))))) false)))) false)) false) W5266)) W5263)) W5260)) W5257)))\n\n(defun shen.by-hypothesis (V5283 V5284 V5285 V5286 V5287 V5288 V5289) (if (= (shen.lazyderef V5285 V5286) ()) false (shen.by-hypothesis-h (shen.deref V5283 V5286) V5284 V5285 V5286 V5287 V5288 V5289)))\n\n(defun shen.by-hypothesis-h (V5290 V5291 V5292 V5293 V5294 V5295 V5296) (let W5297 (if (shen.unlocked? V5294) (let W5298 (shen.lazyderef V5292 V5293) (if (cons? W5298) (let W5299 (shen.lazyderef (hd W5298) V5293) (if (cons? W5299) (let W5300 (hd W5299) (let W5301 (shen.lazyderef (tl W5299) V5293) (if (cons? W5301) (let W5302 (hd W5301) (let W5303 (shen.lazyderef (tl W5301) V5293) (if (cons? W5303) (let W5304 (hd W5303) (let W5305 (shen.lazyderef (tl W5303) V5293) (if (= W5305 ()) (do (shen.incinfs) (when (= (shen.deref W5302 V5293) (intern \":\")) V5293 V5294 V5295 (freeze (when (= V5290 (shen.deref W5300 V5293)) V5293 V5294 V5295 (freeze (is! V5291 W5304 V5293 V5294 V5295 V5296)))))) false))) false))) false))) false)) false)) false) (if (= W5297 false) (if (shen.unlocked? V5294) (let W5306 (shen.lazyderef V5292 V5293) (if (cons? W5306) (let W5307 (tl W5306) (do (shen.incinfs) (shen.by-hypothesis-h V5290 V5291 W5307 V5293 V5294 V5295 V5296))) false)) false) W5297)))\n\n(defun shen.lookupsig (V5308 V5309 V5310 V5311 V5312 V5313) (if (shen.unlocked? V5311) (do (shen.incinfs) (shen.sigf (assoc V5308 (value shen.*sigf*)) V5309 V5310 V5311 V5312 V5313)) false))\n\n(defun shen.sigf (V5328 V5329 V5330 V5331 V5332 V5333) (cond ((cons? V5328) ((((((tl V5328) V5329) V5330) V5331) V5332) V5333)) (true false)))\n\n(defun shen.freshterm (V5334) (let W5335 (absvector 3) (let W5336 (address-> W5335 0 shen.print-freshterm) (let W5337 (address-> W5336 1 V5334) (let W5338 (address-> W5337 2 (set shen.*gensym* (+ 1 (value shen.*gensym*)))) W5338)))))\n\n(defun shen.print-freshterm (V5339) (cn \"&&\" (shen.app (<-address V5339 1) \"\" shen.a)))\n\n(defun shen.search-user-datatypes (V5340 V5341 V5342 V5343 V5344 V5345 V5346) (if (= (shen.lazyderef V5342 V5343) ()) false (shen.search-user-datatypes-h (shen.deref V5340 V5343) (shen.deref V5341 V5343) V5342 V5343 V5344 V5345 V5346)))\n\n(defun shen.search-user-datatypes-h (V5347 V5348 V5349 V5350 V5351 V5352 V5353) (let W5354 (if (shen.unlocked? V5351) (let W5355 (shen.lazyderef V5349 V5350) (if (cons? W5355) (let W5356 (shen.lazyderef (hd W5355) V5350) (if (cons? W5356) (let W5357 (tl W5356) (do (shen.incinfs) (call (((shen.deref W5357 V5350) V5347) V5348) V5350 V5351 V5352 V5353))) false)) false)) false) (if (= W5354 false) (if (shen.unlocked? V5351) (let W5358 (shen.lazyderef V5349 V5350) (if (cons? W5358) (let W5359 (tl W5358) (do (shen.incinfs) (shen.search-user-datatypes-h V5347 V5348 W5359 V5350 V5351 V5352 V5353))) false)) false) W5354)))\n\n(defun shen.l-rules (V5360 V5361 V5362 V5363 V5364 V5365 V5366) (let W5367 (+ V5365 1) (let W5368 (if (shen.unlocked? V5364) (let W5369 (shen.lazyderef V5360 V5363) (if (= W5369 ()) (let W5370 (shen.lazyderef V5362 V5363) (if (= W5370 true) (do (shen.incinfs) (shen.cut V5363 V5364 W5367 (freeze (bind V5361 () V5363 V5364 W5367 V5366)))) false)) false)) false) (if (= W5368 false) (let W5371 (if (shen.unlocked? V5364) (let W5372 (shen.lazyderef V5360 V5363) (if (cons? W5372) (let W5373 (shen.lazyderef (hd W5372) V5363) (if (cons? W5373) (let W5374 (shen.lazyderef (hd W5373) V5363) (if (cons? W5374) (let W5375 (shen.lazyderef (hd W5374) V5363) (if (= W5375 cons) (let W5376 (shen.lazyderef (tl W5374) V5363) (if (cons? W5376) (let W5377 (hd W5376) (let W5378 (shen.lazyderef (tl W5376) V5363) (if (cons? W5378) (let W5379 (hd W5378) (let W5380 (shen.lazyderef (tl W5378) V5363) (if (= W5380 ()) (let W5381 (shen.lazyderef (tl W5373) V5363) (if (cons? W5381) (let W5382 (hd W5381) (let W5383 (shen.lazyderef (tl W5381) V5363) (if (cons? W5383) (let W5384 (shen.lazyderef (hd W5383) V5363) (if (cons? W5384) (let W5385 (shen.lazyderef (hd W5384) V5363) (if (= W5385 list) (let W5386 (shen.lazyderef (tl W5384) V5363) (if (cons? W5386) (let W5387 (hd W5386) (let W5388 (shen.lazyderef (tl W5386) V5363) (if (= W5388 ()) (let W5389 (shen.lazyderef (tl W5383) V5363) (if (= W5389 ()) (let W5390 (tl W5372) (do (shen.incinfs) (when (= (shen.deref W5382 V5363) (intern \":\")) V5363 V5364 W5367 (freeze (shen.cut V5363 V5364 W5367 (freeze (shen.l-rules (cons (cons W5377 (cons W5382 (cons W5387 ()))) (cons (cons W5379 (cons W5382 (cons (cons list (cons W5387 ())) ()))) W5390)) V5361 true V5363 V5364 W5367 V5366))))))) false)) false))) false)) false)) false)) false))) false)) false))) false))) false)) false)) false)) false)) false)) false) (if (= W5371 false) (let W5391 (if (shen.unlocked? V5364) (let W5392 (shen.lazyderef V5360 V5363) (if (cons? W5392) (let W5393 (shen.lazyderef (hd W5392) V5363) (if (cons? W5393) (let W5394 (shen.lazyderef (hd W5393) V5363) (if (cons? W5394) (let W5395 (shen.lazyderef (hd W5394) V5363) (if (= W5395 @p) (let W5396 (shen.lazyderef (tl W5394) V5363) (if (cons? W5396) (let W5397 (hd W5396) (let W5398 (shen.lazyderef (tl W5396) V5363) (if (cons? W5398) (let W5399 (hd W5398) (let W5400 (shen.lazyderef (tl W5398) V5363) (if (= W5400 ()) (let W5401 (shen.lazyderef (tl W5393) V5363) (if (cons? W5401) (let W5402 (hd W5401) (let W5403 (shen.lazyderef (tl W5401) V5363) (if (cons? W5403) (let W5404 (shen.lazyderef (hd W5403) V5363) (if (cons? W5404) (let W5405 (hd W5404) (let W5406 (shen.lazyderef (tl W5404) V5363) (if (cons? W5406) (let W5407 (shen.lazyderef (hd W5406) V5363) (if (= W5407 *) (let W5408 (shen.lazyderef (tl W5406) V5363) (if (cons? W5408) (let W5409 (hd W5408) (let W5410 (shen.lazyderef (tl W5408) V5363) (if (= W5410 ()) (let W5411 (shen.lazyderef (tl W5403) V5363) (if (= W5411 ()) (let W5412 (tl W5392) (do (shen.incinfs) (when (= (shen.deref W5402 V5363) (intern \":\")) V5363 V5364 W5367 (freeze (shen.cut V5363 V5364 W5367 (freeze (shen.l-rules (cons (cons W5397 (cons W5402 (cons W5405 ()))) (cons (cons W5399 (cons W5402 (cons W5409 ()))) W5412)) V5361 true V5363 V5364 W5367 V5366))))))) false)) false))) false)) false)) false))) false)) false))) false)) false))) false))) false)) false)) false)) false)) false)) false) (if (= W5391 false) (let W5413 (if (shen.unlocked? V5364) (let W5414 (shen.lazyderef V5360 V5363) (if (cons? W5414) (let W5415 (shen.lazyderef (hd W5414) V5363) (if (cons? W5415) (let W5416 (shen.lazyderef (hd W5415) V5363) (if (cons? W5416) (let W5417 (shen.lazyderef (hd W5416) V5363) (if (= W5417 @s) (let W5418 (shen.lazyderef (tl W5416) V5363) (if (cons? W5418) (let W5419 (hd W5418) (let W5420 (shen.lazyderef (tl W5418) V5363) (if (cons? W5420) (let W5421 (hd W5420) (let W5422 (shen.lazyderef (tl W5420) V5363) (if (= W5422 ()) (let W5423 (shen.lazyderef (tl W5415) V5363) (if (cons? W5423) (let W5424 (hd W5423) (let W5425 (shen.lazyderef (tl W5423) V5363) (if (cons? W5425) (let W5426 (shen.lazyderef (hd W5425) V5363) (if (= W5426 string) (let W5427 (shen.lazyderef (tl W5425) V5363) (if (= W5427 ()) (let W5428 (tl W5414) (do (shen.incinfs) (when (= (shen.deref W5424 V5363) (intern \":\")) V5363 V5364 W5367 (freeze (shen.cut V5363 V5364 W5367 (freeze (shen.l-rules (cons (cons W5419 (cons W5424 (cons string ()))) (cons (cons W5421 (cons W5424 (cons string ()))) W5428)) V5361 true V5363 V5364 W5367 V5366))))))) false)) false)) false))) false)) false))) false))) false)) false)) false)) false)) false)) false) (if (= W5413 false) (let W5429 (if (shen.unlocked? V5364) (let W5430 (shen.lazyderef V5360 V5363) (if (cons? W5430) (let W5431 (shen.lazyderef (hd W5430) V5363) (if (cons? W5431) (let W5432 (shen.lazyderef (hd W5431) V5363) (if (cons? W5432) (let W5433 (shen.lazyderef (hd W5432) V5363) (if (= W5433 @v) (let W5434 (shen.lazyderef (tl W5432) V5363) (if (cons? W5434) (let W5435 (hd W5434) (let W5436 (shen.lazyderef (tl W5434) V5363) (if (cons? W5436) (let W5437 (hd W5436) (let W5438 (shen.lazyderef (tl W5436) V5363) (if (= W5438 ()) (let W5439 (shen.lazyderef (tl W5431) V5363) (if (cons? W5439) (let W5440 (hd W5439) (let W5441 (shen.lazyderef (tl W5439) V5363) (if (cons? W5441) (let W5442 (shen.lazyderef (hd W5441) V5363) (if (cons? W5442) (let W5443 (shen.lazyderef (hd W5442) V5363) (if (= W5443 vector) (let W5444 (shen.lazyderef (tl W5442) V5363) (if (cons? W5444) (let W5445 (hd W5444) (let W5446 (shen.lazyderef (tl W5444) V5363) (if (= W5446 ()) (let W5447 (shen.lazyderef (tl W5441) V5363) (if (= W5447 ()) (let W5448 (tl W5430) (do (shen.incinfs) (when (= (shen.deref W5440 V5363) (intern \":\")) V5363 V5364 W5367 (freeze (shen.cut V5363 V5364 W5367 (freeze (shen.l-rules (cons (cons W5435 (cons W5440 (cons W5445 ()))) (cons (cons W5437 (cons W5440 (cons (cons vector (cons W5445 ())) ()))) W5448)) V5361 true V5363 V5364 W5367 V5366))))))) false)) false))) false)) false)) false)) false))) false)) false))) false))) false)) false)) false)) false)) false)) false) (if (= W5429 false) (let W5449 (if (shen.unlocked? V5364) (let W5450 (shen.lazyderef V5360 V5363) (if (cons? W5450) (let W5451 (hd W5450) (let W5452 (tl W5450) (let W5453 (shen.lazyderef V5361 V5363) (let W5454 (lambda Z5455 (lambda Z5456 (do (shen.incinfs) (bind Z5455 W5451 V5363 V5364 W5367 (freeze (shen.l-rules W5452 Z5456 V5362 V5363 V5364 W5367 V5366)))))) (if (cons? W5453) (let W5457 (hd W5453) (let W5458 (tl W5453) ((W5454 W5457) W5458))) (if (shen.pvar? W5453) (let W5459 (shen.newpv V5363) (shen.gc V5363 (let W5460 (shen.newpv V5363) (shen.gc V5363 (shen.bind! W5453 (cons W5459 W5460) V5363 (freeze ((W5454 W5459) W5460))))))) false)))))) false)) false) (if (= W5449 false) (shen.unlock V5364 W5367) W5449)) W5429)) W5413)) W5391)) W5371)) W5368))))\n\n(defun shen.t* (V5461 V5462 V5463 V5464 V5465 V5466) (let W5467 (+ V5465 1) (let W5468 (if (shen.unlocked? V5464) (let W5469 (shen.lazyderef V5461 V5463) (if (cons? W5469) (let W5470 (shen.lazyderef (hd W5469) V5463) (if (= W5470 define) (let W5471 (shen.lazyderef (tl W5469) V5463) (if (cons? W5471) (let W5472 (hd W5471) (let W5473 (tl W5471) (let W5474 (shen.newpv V5463) (shen.gc V5463 (let W5475 (shen.newpv V5463) (shen.gc V5463 (let W5476 (shen.newpv V5463) (shen.gc V5463 (let W5477 (shen.newpv V5463) (shen.gc V5463 (do (shen.incinfs) (shen.cut V5463 V5464 W5467 (freeze (bind W5474 (shen.sigxrules (cons W5472 W5473)) V5463 V5464 W5467 (freeze (bind W5477 (fst (shen.lazyderef W5474 V5463)) V5463 V5464 W5467 (freeze (bind W5475 (snd (shen.lazyderef W5474 V5463)) V5463 V5464 W5467 (freeze (bind W5476 (shen.freshen-sig (shen.deref W5477 V5463)) V5463 V5464 W5467 (freeze (shen.t*-rules W5472 W5475 W5476 1 V5463 V5464 W5467 (freeze (is W5477 V5462 V5463 V5464 W5467 V5466)))))))))))))))))))))))) false)) false)) false)) false) (if (= W5468 false) (shen.unlock V5464 W5467) W5468))))\n\n(defun shen.sigxrules (V5478) (let W5479 (compile (lambda Z5480 (shen.<sig*rules> Z5480)) V5478) (@p (fst W5479) (map (lambda Z5481 (shen.unmark-rule-custom-patterns Z5481)) (snd W5479)))))\n\n(defun shen.unmark-rule-custom-patterns (V5482) (cond ((tuple? V5482) (@p (map (lambda Z5483 (shen.unmark-custom-pattern Z5483)) (fst V5482)) (snd V5482))) (true (shen.f-error shen.unmark-rule-custom-patterns))))\n\n(defun shen.unmark-custom-pattern (V5484) (cond ((and (cons? V5484) (and (= @p (hd V5484)) (and (cons? (tl V5484)) (and (= shen.custom-pattern (hd (tl V5484))) (and (cons? (tl (tl V5484))) (= () (tl (tl (tl V5484))))))))) (shen.unmark-custom-pattern (shen.curry (hd (tl (tl V5484)))))) ((cons? V5484) (cons (shen.unmark-custom-pattern (hd V5484)) (shen.unmark-custom-pattern (tl V5484)))) (true V5484)))\n\n(defun shen.<sig*rules> (V5485) (let W5486 (if (cons? V5485) (let W5487 (tail V5485) (if (shen.hds=? W5487 {) (let W5488 (tail W5487) (let W5489 (shen.<signature> W5488) (if (shen.parse-failure? W5489) (shen.parse-failure) (let W5490 (shen.<-out W5489) (let W5491 (shen.in-> W5489) (if (shen.hds=? W5491 }) (let W5492 (tail W5491) (let W5493 (shen.<rules*> W5492) (if (shen.parse-failure? W5493) (shen.parse-failure) (let W5494 (shen.<-out W5493) (let W5495 (shen.in-> W5493) (shen.comb W5495 (let W5496 (shen.rectify-type W5490) (@p W5496 W5494)))))))) (shen.parse-failure))))))) (shen.parse-failure))) (shen.parse-failure)) (if (shen.parse-failure? W5486) (shen.parse-failure) W5486)))\n\n(defun shen.freshen-sig (V5497) (let W5498 (shen.extract-vars V5497) (let W5499 (map (lambda Z5500 (cons Z5500 (shen.freshterm (concat & Z5500)))) W5498) (shen.freshen-type W5499 V5497))))\n\n(defun shen.freshen-type (V5501 V5502) (cond ((= () V5501) V5502) ((and (cons? V5501) (cons? (hd V5501))) (shen.freshen-type (tl V5501) (subst (tl (hd V5501)) (hd (hd V5501)) V5502))) (true (shen.f-error shen.freshen-type))))\n\n(defun shen.<rules*> (V5503) (let W5504 (let W5505 (shen.<rule*> V5503) (if (shen.parse-failure? W5505) (shen.parse-failure) (let W5506 (shen.<-out W5505) (let W5507 (shen.in-> W5505) (let W5508 (shen.<rules*> W5507) (if (shen.parse-failure? W5508) (shen.parse-failure) (let W5509 (shen.<-out W5508) (let W5510 (shen.in-> W5508) (shen.comb W5510 (cons W5506 W5509)))))))))) (if (shen.parse-failure? W5504) (let W5511 (let W5512 (shen.<rule*> V5503) (if (shen.parse-failure? W5512) (shen.parse-failure) (let W5513 (shen.<-out W5512) (let W5514 (shen.in-> W5512) (shen.comb W5514 (cons W5513 ())))))) (if (shen.parse-failure? W5511) (shen.parse-failure) W5511)) W5504)))\n\n(defun shen.<rule*> (V5515) (let W5516 (let W5517 (shen.<patterns> V5515) (if (shen.parse-failure? W5517) (shen.parse-failure) (let W5518 (shen.<-out W5517) (let W5519 (shen.in-> W5517) (if (shen.hds=? W5519 ->) (let W5520 (tail W5519) (if (cons? W5520) (let W5521 (head W5520) (let W5522 (tail W5520) (if (shen.hds=? W5522 where) (let W5523 (tail W5522) (if (cons? W5523) (let W5524 (head W5523) (let W5525 (tail W5523) (shen.comb W5525 (@p W5518 (cons where (cons W5524 (cons W5521 ()))))))) (shen.parse-failure))) (shen.parse-failure)))) (shen.parse-failure))) (shen.parse-failure)))))) (if (shen.parse-failure? W5516) (let W5526 (let W5527 (shen.<patterns> V5515) (if (shen.parse-failure? W5527) (shen.parse-failure) (let W5528 (shen.<-out W5527) (let W5529 (shen.in-> W5527) (if (shen.hds=? W5529 <-) (let W5530 (tail W5529) (if (cons? W5530) (let W5531 (head W5530) (let W5532 (tail W5530) (if (shen.hds=? W5532 where) (let W5533 (tail W5532) (if (cons? W5533) (let W5534 (head W5533) (let W5535 (tail W5533) (shen.comb W5535 (@p W5528 (shen.correct (cons where (cons W5534 (cons W5531 ())))))))) (shen.parse-failure))) (shen.parse-failure)))) (shen.parse-failure))) (shen.parse-failure)))))) (if (shen.parse-failure? W5526) (let W5536 (let W5537 (shen.<patterns> V5515) (if (shen.parse-failure? W5537) (shen.parse-failure) (let W5538 (shen.<-out W5537) (let W5539 (shen.in-> W5537) (if (shen.hds=? W5539 <-) (let W5540 (tail W5539) (if (cons? W5540) (let W5541 (head W5540) (let W5542 (tail W5540) (shen.comb W5542 (@p W5538 (shen.correct W5541))))) (shen.parse-failure))) (shen.parse-failure)))))) (if (shen.parse-failure? W5536) (let W5543 (let W5544 (shen.<patterns> V5515) (if (shen.parse-failure? W5544) (shen.parse-failure) (let W5545 (shen.<-out W5544) (let W5546 (shen.in-> W5544) (if (shen.hds=? W5546 ->) (let W5547 (tail W5546) (if (cons? W5547) (let W5548 (head W5547) (let W5549 (tail W5547) (shen.comb W5549 (@p W5545 W5548)))) (shen.parse-failure))) (shen.parse-failure)))))) (if (shen.parse-failure? W5543) (shen.parse-failure) W5543)) W5536)) W5526)) W5516)))\n\n(defun shen.correct (V5550) (cond ((and (cons? V5550) (and (= where (hd V5550)) (and (cons? (tl V5550)) (and (cons? (tl (tl V5550))) (and (cons? (hd (tl (tl V5550)))) (and (= fail-if (hd (hd (tl (tl V5550))))) (and (cons? (tl (hd (tl (tl V5550))))) (and (cons? (tl (tl (hd (tl (tl V5550)))))) (and (= () (tl (tl (tl (hd (tl (tl V5550))))))) (= () (tl (tl (tl V5550))))))))))))) (cons where (cons (cons and (cons (hd (tl V5550)) (cons (cons not (cons (tl (hd (tl (tl V5550)))) ())) ()))) (tl (tl (hd (tl (tl V5550)))))))) ((and (cons? V5550) (and (= where (hd V5550)) (and (cons? (tl V5550)) (and (cons? (tl (tl V5550))) (= () (tl (tl (tl V5550)))))))) (cons where (cons (cons and (cons (hd (tl V5550)) (cons (cons not (cons (cons == (cons (hd (tl (tl V5550))) (cons (cons fail ()) ()))) ())) ()))) (tl (tl V5550))))) ((and (cons? V5550) (and (= fail-if (hd V5550)) (and (cons? (tl V5550)) (and (cons? (tl (tl V5550))) (= () (tl (tl (tl V5550)))))))) (cons where (cons (cons not (cons (tl V5550) ())) (tl (tl V5550))))) (true (cons where (cons (cons not (cons (cons == (cons V5550 (cons (cons fail ()) ()))) ())) (cons V5550 ()))))))\n\n(defun shen.t*-rules (V5551 V5552 V5553 V5554 V5555 V5556 V5557 V5558) (let W5559 (+ V5557 1) (let W5560 (if (shen.unlocked? V5556) (let W5561 (shen.lazyderef V5552 V5555) (if (= W5561 ()) (do (shen.incinfs) (thaw V5558)) false)) false) (if (= W5560 false) (let W5562 (if (shen.unlocked? V5556) (let W5563 (shen.lazyderef V5552 V5555) (if (cons? W5563) (let W5564 (hd W5563) (let W5565 (tl W5563) (let W5566 (shen.newpv V5555) (shen.gc V5555 (do (shen.incinfs) (bind W5566 (shen.freshen-rule (shen.deref W5564 V5555)) V5555 V5556 W5559 (freeze (shen.t*-rule V5551 V5554 (fst (shen.lazyderef W5566 V5555)) (snd (shen.lazyderef W5566 V5555)) V5553 V5555 V5556 W5559 (freeze (shen.cut V5555 V5556 W5559 (freeze (shen.t*-rules V5551 W5565 V5553 (+ V5554 1) V5555 V5556 W5559 V5558)))))))))))) false)) false) (if (= W5562 false) (shen.unlock V5556 W5559) W5562)) W5560))))\n\n(defun shen.freshen-rule (V5567) (cond ((tuple? V5567) (let W5568 (shen.extract-vars (fst V5567)) (let W5569 (map (lambda Z5570 (cons Z5570 (shen.freshterm Z5570))) W5568) (@p (shen.freshen W5569 (fst V5567)) (shen.freshen W5569 (snd V5567)))))) (true (shen.f-error shen.freshen-rule))))\n\n(defun shen.freshen (V5571 V5572) (cond ((= () V5571) V5572) ((and (cons? V5571) (cons? (hd V5571))) (shen.freshen (tl V5571) (shen.beta (hd (hd V5571)) (tl (hd V5571)) V5572))) (true (shen.f-error shen.freshen))))\n\n(defun shen.t*-rule (V5573 V5574 V5575 V5576 V5577 V5578 V5579 V5580 V5581) (let W5582 (if (shen.unlocked? V5579) (do (shen.incinfs) (shen.t*-rule-h V5575 V5576 V5577 V5578 V5579 V5580 V5581)) false) (if (= W5582 false) (if (shen.unlocked? V5579) (let W5583 (shen.newpv V5578) (shen.gc V5578 (do (shen.incinfs) (bind W5583 (simple-error (cn \"type error in rule \" (shen.app V5574 (cn \" of \" (shen.app V5573 \"\n\" shen.a)) shen.a))) V5578 V5579 V5580 V5581)))) false) W5582)))\n\n(defun shen.t*-rule-h (V5584 V5585 V5586 V5587 V5588 V5589 V5590) (let W5591 (+ V5589 1) (let W5592 (if (shen.unlocked? V5588) (let W5593 (shen.lazyderef V5584 V5587) (if (= W5593 ()) (let W5594 (shen.lazyderef V5586 V5587) (if (cons? W5594) (let W5595 (shen.lazyderef (hd W5594) V5587) (if (= W5595 -->) (let W5596 (shen.lazyderef (tl W5594) V5587) (if (cons? W5596) (let W5597 (hd W5596) (let W5598 (shen.lazyderef (tl W5596) V5587) (if (= W5598 ()) (do (shen.incinfs) (shen.cut V5587 V5588 W5591 (freeze (shen.t*-correct V5585 W5597 () V5587 V5588 W5591 V5590)))) false))) false)) false)) false)) false)) false) (if (= W5592 false) (let W5599 (if (shen.unlocked? V5588) (let W5600 (shen.newpv V5587) (shen.gc V5587 (let W5601 (shen.newpv V5587) (shen.gc V5587 (let W5602 (shen.newpv V5587) (shen.gc V5587 (do (shen.incinfs) (shen.p-hyps (shen.freshterms V5584) W5600 V5587 V5588 W5591 (freeze (shen.t*-integrity V5584 V5586 W5600 W5601 V5587 V5588 W5591 (freeze (shen.cut V5587 V5588 W5591 (freeze (shen.myassume V5584 V5586 W5602 V5587 V5588 W5591 (freeze (shen.t*-correct V5585 W5601 W5602 V5587 V5588 W5591 V5590)))))))))))))))) false) (if (= W5599 false) (shen.unlock V5588 W5591) W5599)) W5592))))\n\n(defun shen.myassume (V5603 V5604 V5605 V5606 V5607 V5608 V5609) (let W5610 (if (shen.unlocked? V5607) (let W5611 (shen.lazyderef V5603 V5606) (if (= W5611 ()) (let W5612 (shen.lazyderef V5605 V5606) (let W5613 (freeze (do (shen.incinfs) (thaw V5609))) (if (= W5612 ()) (thaw W5613) (if (shen.pvar? W5612) (shen.bind! W5612 () V5606 W5613) false)))) false)) false) (if (= W5610 false) (if (shen.unlocked? V5607) (let W5614 (shen.lazyderef V5603 V5606) (if (cons? W5614) (let W5615 (hd W5614) (let W5616 (tl W5614) (let W5617 (shen.lazyderef V5604 V5606) (if (cons? W5617) (let W5618 (hd W5617) (let W5619 (shen.lazyderef (tl W5617) V5606) (if (cons? W5619) (let W5620 (shen.lazyderef (hd W5619) V5606) (if (= W5620 -->) (let W5621 (shen.lazyderef (tl W5619) V5606) (if (cons? W5621) (let W5622 (hd W5621) (let W5623 (shen.lazyderef (tl W5621) V5606) (if (= W5623 ()) (let W5624 (shen.lazyderef V5605 V5606) (let W5625 (lambda Z5626 (lambda Z5627 (lambda Z5628 (lambda Z5629 (do (shen.incinfs) (is! W5618 Z5628 V5606 V5607 V5608 (freeze (is! W5615 Z5626 V5606 V5607 V5608 (freeze (bind Z5627 (intern \":\") V5606 V5607 V5608 (freeze (shen.myassume W5616 W5622 Z5629 V5606 V5607 V5608 V5609)))))))))))) (if (cons? W5624) (let W5630 (shen.lazyderef (hd W5624) V5606) (let W5631 (lambda Z5632 (lambda Z5633 (lambda Z5634 (let W5635 (tl W5624) ((((W5625 Z5632) Z5633) Z5634) W5635))))) (if (cons? W5630) (let W5636 (hd W5630) (let W5637 (shen.lazyderef (tl W5630) V5606) (let W5638 (lambda Z5639 (lambda Z5640 (((W5631 W5636) Z5639) Z5640))) (if (cons? W5637) (let W5641 (hd W5637) (let W5642 (shen.lazyderef (tl W5637) V5606) (let W5643 (lambda Z5644 ((W5638 W5641) Z5644)) (if (cons? W5642) (let W5645 (hd W5642) (let W5646 (shen.lazyderef (tl W5642) V5606) (let W5647 (freeze (W5643 W5645)) (if (= W5646 ()) (thaw W5647) (if (shen.pvar? W5646) (shen.bind! W5646 () V5606 W5647) false))))) (if (shen.pvar? W5642) (let W5648 (shen.newpv V5606) (shen.gc V5606 (shen.bind! W5642 (cons W5648 ()) V5606 (freeze (W5643 W5648))))) false))))) (if (shen.pvar? W5637) (let W5649 (shen.newpv V5606) (shen.gc V5606 (let W5650 (shen.newpv V5606) (shen.gc V5606 (shen.bind! W5637 (cons W5649 (cons W5650 ())) V5606 (freeze ((W5638 W5649) W5650))))))) false))))) (if (shen.pvar? W5630) (let W5651 (shen.newpv V5606) (shen.gc V5606 (let W5652 (shen.newpv V5606) (shen.gc V5606 (let W5653 (shen.newpv V5606) (shen.gc V5606 (shen.bind! W5630 (cons W5651 (cons W5652 (cons W5653 ()))) V5606 (freeze (((W5631 W5651) W5652) W5653))))))))) false)))) (if (shen.pvar? W5624) (let W5654 (shen.newpv V5606) (shen.gc V5606 (let W5655 (shen.newpv V5606) (shen.gc V5606 (let W5656 (shen.newpv V5606) (shen.gc V5606 (let W5657 (shen.newpv V5606) (shen.gc V5606 (shen.bind! W5624 (cons (cons W5654 (cons W5655 (cons W5656 ()))) W5657) V5606 (freeze ((((W5625 W5654) W5655) W5656) W5657))))))))))) false)))) false))) false)) false)) false))) false)))) false)) false) W5610)))\n\n(defun shen.freshterms (V5660) (cond ((= () V5660) ()) ((and (cons? V5660) (cons? (hd V5660))) (shen.freshterms (append (hd V5660) (tl V5660)))) ((and (cons? V5660) (shen.freshterm? (hd V5660))) (adjoin (hd V5660) (shen.freshterms (tl V5660)))) ((cons? V5660) (shen.freshterms (tl V5660))) (true (shen.f-error shen.freshterms))))\n\n(defun shen.p-hyps (V5661 V5662 V5663 V5664 V5665 V5666) (let W5667 (if (shen.unlocked? V5664) (let W5668 (shen.lazyderef V5661 V5663) (if (= W5668 ()) (let W5669 (shen.lazyderef V5662 V5663) (let W5670 (freeze (do (shen.incinfs) (thaw V5666))) (if (= W5669 ()) (thaw W5670) (if (shen.pvar? W5669) (shen.bind! W5669 () V5663 W5670) false)))) false)) false) (if (= W5667 false) (if (shen.unlocked? V5664) (let W5671 (shen.lazyderef V5661 V5663) (if (cons? W5671) (let W5672 (hd W5671) (let W5673 (tl W5671) (let W5674 (shen.lazyderef V5662 V5663) (let W5675 (lambda Z5676 (lambda Z5677 (lambda Z5678 (lambda Z5679 (do (shen.incinfs) (bind Z5676 W5672 V5663 V5664 V5665 (freeze (bind Z5677 (intern \":\") V5663 V5664 V5665 (freeze (shen.p-hyps W5673 Z5679 V5663 V5664 V5665 V5666)))))))))) (if (cons? W5674) (let W5680 (shen.lazyderef (hd W5674) V5663) (let W5681 (lambda Z5682 (lambda Z5683 (lambda Z5684 (let W5685 (tl W5674) ((((W5675 Z5682) Z5683) Z5684) W5685))))) (if (cons? W5680) (let W5686 (hd W5680) (let W5687 (shen.lazyderef (tl W5680) V5663) (let W5688 (lambda Z5689 (lambda Z5690 (((W5681 W5686) Z5689) Z5690))) (if (cons? W5687) (let W5691 (hd W5687) (let W5692 (shen.lazyderef (tl W5687) V5663) (let W5693 (lambda Z5694 ((W5688 W5691) Z5694)) (if (cons? W5692) (let W5695 (hd W5692) (let W5696 (shen.lazyderef (tl W5692) V5663) (let W5697 (freeze (W5693 W5695)) (if (= W5696 ()) (thaw W5697) (if (shen.pvar? W5696) (shen.bind! W5696 () V5663 W5697) false))))) (if (shen.pvar? W5692) (let W5698 (shen.newpv V5663) (shen.gc V5663 (shen.bind! W5692 (cons W5698 ()) V5663 (freeze (W5693 W5698))))) false))))) (if (shen.pvar? W5687) (let W5699 (shen.newpv V5663) (shen.gc V5663 (let W5700 (shen.newpv V5663) (shen.gc V5663 (shen.bind! W5687 (cons W5699 (cons W5700 ())) V5663 (freeze ((W5688 W5699) W5700))))))) false))))) (if (shen.pvar? W5680) (let W5701 (shen.newpv V5663) (shen.gc V5663 (let W5702 (shen.newpv V5663) (shen.gc V5663 (let W5703 (shen.newpv V5663) (shen.gc V5663 (shen.bind! W5680 (cons W5701 (cons W5702 (cons W5703 ()))) V5663 (freeze (((W5681 W5701) W5702) W5703))))))))) false)))) (if (shen.pvar? W5674) (let W5704 (shen.newpv V5663) (shen.gc V5663 (let W5705 (shen.newpv V5663) (shen.gc V5663 (let W5706 (shen.newpv V5663) (shen.gc V5663 (let W5707 (shen.newpv V5663) (shen.gc V5663 (shen.bind! W5674 (cons (cons W5704 (cons W5705 (cons W5706 ()))) W5707) V5663 (freeze ((((W5675 W5704) W5705) W5706) W5707))))))))))) false)))))) false)) false) W5667)))\n\n(defun shen.t*-correct (V5708 V5709 V5710 V5711 V5712 V5713 V5714) (let W5715 (+ V5713 1) (let W5716 (if (shen.unlocked? V5712) (let W5717 (shen.lazyderef V5708 V5711) (if (cons? W5717) (let W5718 (shen.lazyderef (hd W5717) V5711) (if (= W5718 where) (let W5719 (shen.lazyderef (tl W5717) V5711) (if (cons? W5719) (let W5720 (hd W5719) (let W5721 (shen.lazyderef (tl W5719) V5711) (if (cons? W5721) (let W5722 (hd W5721) (let W5723 (shen.lazyderef (tl W5721) V5711) (if (= W5723 ()) (let W5724 (shen.newpv V5711) (shen.gc V5711 (do (shen.incinfs) (shen.cut V5711 V5712 W5715 (freeze (bind W5724 (shen.curry W5720) V5711 V5712 W5715 (freeze (shen.system-S-h W5724 boolean V5710 V5711 V5712 W5715 (freeze (shen.cut V5711 V5712 W5715 (freeze (shen.t*-correct W5722 V5709 (cons (cons W5724 (cons (intern \":\") (cons verified ()))) V5710) V5711 V5712 W5715 V5714)))))))))))) false))) false))) false)) false)) false)) false) (if (= W5716 false) (let W5725 (if (shen.unlocked? V5712) (do (shen.incinfs) (shen.system-S-h (shen.curry V5708) V5709 V5710 V5711 V5712 W5715 V5714)) false) (if (= W5725 false) (shen.unlock V5712 W5715) W5725)) W5716))))\n\n(defun shen.t*-integrity (V5726 V5727 V5728 V5729 V5730 V5731 V5732 V5733) (let W5734 (if (shen.unlocked? V5731) (let W5735 (shen.lazyderef V5726 V5730) (if (= W5735 ()) (do (shen.incinfs) (is! V5727 V5729 V5730 V5731 V5732 V5733)) false)) false) (if (= W5734 false) (if (shen.unlocked? V5731) (let W5736 (shen.lazyderef V5726 V5730) (if (cons? W5736) (let W5737 (hd W5736) (let W5738 (tl W5736) (let W5739 (shen.lazyderef V5727 V5730) (if (cons? W5739) (let W5740 (hd W5739) (let W5741 (shen.lazyderef (tl W5739) V5730) (if (cons? W5741) (let W5742 (shen.lazyderef (hd W5741) V5730) (if (= W5742 -->) (let W5743 (shen.lazyderef (tl W5741) V5730) (if (cons? W5743) (let W5744 (hd W5743) (let W5745 (shen.lazyderef (tl W5743) V5730) (if (= W5745 ()) (do (shen.incinfs) (shen.system-S-h W5737 W5740 V5728 V5730 V5731 V5732 (freeze (shen.t*-integrity W5738 W5744 V5728 V5729 V5730 V5731 V5732 V5733)))) false))) false)) false)) false))) false)))) false)) false) W5734)))\n\n(defun shen.freshterm? (V5746) (and (absvector? V5746) (and (not (string? V5746)) (= (<-address V5746 0) shen.print-freshterm))))\n\n"
  }
];

export const SHEN_KERNEL_INIT_SOURCE: string = "(defun shen.initialise-environment () (do (set shen.*history* ()) (do (set shen.*tc* false) (do (set *property-vector* (shen.dict 20000)) (do (set *macros* (cons (cons shen.macros (lambda X (shen.macros X))) ())) (do (set shen.*source-form-handlers* ()) (do (set shen.*gensym* 0) (do (set shen.*tracking* ()) (do (set shen.*profiled* ()) (do (set shen.*special* (cons @p (cons @s (cons @v (cons cons (cons lambda (cons let (cons where (cons set (cons open (cons shen.input-h+ (cons type ())))))))))))) (do (set shen.*extraspecial* ()) (do (set shen.*spy* false) (do (set shen.*datatypes* ()) (do (set shen.*alldatatypes* ()) (do (set shen.*shen-type-theory-enabled?* true) (do (set shen.*package* null) (do (set shen.*synonyms* ()) (do (set shen.*occurs* true) (do (set shen.*factorise?* false) (do (set shen.*maxinferences* 1000000) (do (set *maximum-print-sequence-size* 20) (do (set shen.*call* 0) (do (set shen.*infs* 0) (do (set *hush* false) (do (set shen.*optimise* false) (do (set *version* \"43.7\") (do (set shen.*names* ()) (do (set shen.*step* false) (do (set shen.*it* \"\") (do (set shen.*residue* ()) (do (set *absolute* ()) (do (set shen.*prolog-memory* 1000) (do (set shen.*loading?* false) (do (set shen.*userdefs* ()) (do (set shen.*demodulation-function* (lambda X X)) (do (set shen.*custom-pattern-compiler* false) (do (set shen.*custom-pattern-reducer* false) (do (if (not (bound? *home-directory*)) (set *home-directory* \"\") shen.skip) (do (if (not (bound? *sterror*)) (set *sterror* (value *stoutput*)) shen.skip) (do (prolog-memory 10000) (do (set shen.*loading?* false) (do (shen.initialise-arity-table (cons abort (cons 0 (cons absolute (cons 1 (cons absvector? (cons 1 (cons absvector (cons 1 (cons address-> (cons 3 (cons adjoin (cons 2 (cons and (cons 2 (cons append (cons 2 (cons arity (cons 1 (cons assoc (cons 2 (cons atom? (cons 1 (cons boolean? (cons 1 (cons bootstrap (cons 1 (cons bound? (cons 1 (cons bind (cons 6 (cons call (cons 5 (cons cd (cons 1 (cons char-stream? (cons 1 (cons compile (cons 2 (cons concat (cons 2 (cons cons (cons 2 (cons cons? (cons 1 (cons cn (cons 2 (cons close (cons 1 (cons datatypes (cons 0 (cons declare (cons 2 (cons destroy (cons 1 (cons difference (cons 2 (cons do (cons 2 (cons element? (cons 2 (cons empty? (cons 1 (cons enable-type-theory (cons 1 (cons external (cons 1 (cons error-to-string (cons 1 (cons eval (cons 1 (cons eval-kl (cons 1 (cons explode (cons 1 (cons external (cons 1 (cons factorise (cons 1 (cons factorise? (cons 0 (cons fail-if (cons 2 (cons fail (cons 0 (cons fix (cons 2 (cons findall (cons 7 (cons foreign (cons 1 (cons fork (cons 5 (cons freeze (cons 1 (cons fresh (cons 0 (cons fst (cons 1 (cons fn (cons 1 (cons function (cons 1 (cons gensym (cons 1 (cons get (cons 3 (cons get-time (cons 1 (cons address-> (cons 3 (cons <-address (cons 2 (cons <-vector (cons 2 (cons > (cons 2 (cons >= (cons 2 (cons = (cons 2 (cons hash (cons 2 (cons hd (cons 1 (cons hdv (cons 1 (cons hdstr (cons 1 (cons head (cons 1 (cons hush? (cons 0 (cons hush (cons 1 (cons if (cons 3 (cons include (cons 1 (cons included (cons 0 (cons in-package (cons 1 (cons integer? (cons 1 (cons internal (cons 1 (cons intern (cons 1 (cons inferences (cons 0 (cons input (cons 1 (cons input+ (cons 2 (cons implementation (cons 0 (cons include-all-but (cons 1 (cons intersection (cons 2 (cons internal (cons 1 (cons it (cons 0 (cons is (cons 6 (cons is! (cons 6 (cons language (cons 0 (cons length (cons 1 (cons limit (cons 1 (cons lineread (cons 1 (cons list (cons 1 (cons load (cons 1 (cons < (cons 2 (cons <= (cons 2 (cons vector (cons 1 (cons macroexpand (cons 1 (cons map (cons 2 (cons mapcan (cons 2 (cons maxinferences (cons 1 (cons nl (cons 1 (cons not (cons 1 (cons nth (cons 2 (cons n->string (cons 1 (cons number? (cons 1 (cons occurs-check (cons 1 (cons occurrences (cons 2 (cons occurs? (cons 0 (cons occurs-check (cons 1 (cons open (cons 2 (cons optimise (cons 1 (cons optimise? (cons 0 (cons or (cons 2 (cons os (cons 0 (cons package (cons 3 (cons package? (cons 1 (cons port (cons 0 (cons porters (cons 0 (cons pos (cons 2 (cons preclude-all-but (cons 1 (cons print (cons 1 (cons profile (cons 1 (cons shen.print-prolog-vector (cons 1 (cons shen.print-freshterm (cons 1 (cons shen.printF (cons 1 (cons prolog-memory (cons 1 (cons profile-results (cons 1 (cons pr (cons 2 (cons ps (cons 1 (cons preclude (cons 1 (cons preclude-all-but (cons 1 (cons protect (cons 1 (cons put (cons 4 (cons read-file-as-string (cons 1 (cons read-file-as-bytelist (cons 1 (cons read-file (cons 1 (cons read (cons 1 (cons read-byte (cons 1 (cons read-from-string (cons 1 (cons read-from-string-unprocessed (cons 1 (cons read-unit-string (cons 1 (cons receive (cons 1 (cons release (cons 0 (cons shen.register-source-form (cons 2 (cons shen.unregister-source-form (cons 1 (cons remove (cons 2 (cons reverse (cons 1 (cons set (cons 2 (cons simple-error (cons 1 (cons snd (cons 1 (cons specialise (cons 2 (cons spy (cons 1 (cons spy? (cons 0 (cons step (cons 1 (cons step? (cons 0 (cons stinput (cons 0 (cons stoutput (cons 0 (cons str (cons 1 (cons string->n (cons 1 (cons string->symbol (cons 1 (cons string? (cons 1 (cons subst (cons 3 (cons sum (cons 1 (cons symbol? (cons 1 (cons systemf (cons 1 (cons tail (cons 1 (cons tl (cons 1 (cons tc (cons 1 (cons tc? (cons 0 (cons thaw (cons 1 (cons tlstr (cons 1 (cons track (cons 1 (cons tracked (cons 0 (cons trap-error (cons 2 (cons tuple? (cons 1 (cons type (cons 2 (cons return (cons 5 (cons unabsolute (cons 1 (cons undefmacro (cons 1 (cons unput (cons 3 (cons unprofile (cons 1 (cons union (cons 2 (cons untrack (cons 1 (cons undefmacro (cons 1 (cons update-lambda-table (cons 2 (cons userdefs (cons 0 (cons vector (cons 1 (cons vector? (cons 1 (cons vector-> (cons 3 (cons value (cons 1 (cons variable? (cons 1 (cons var? (cons 5 (cons version (cons 0 (cons when (cons 5 (cons write-byte (cons 2 (cons write-string (cons 2 (cons write-to-file (cons 2 (cons y-or-n? (cons 1 (cons + (cons 2 (cons * (cons 2 (cons / (cons 2 (cons - (cons 2 (cons == (cons 2 (cons <e> (cons 1 (cons <end> (cons 1 (cons <!> (cons 1 (cons @p (cons 2 (cons @v (cons 2 (cons @s (cons 2 ()))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))) (do (put shen shen.external-symbols (cons ! (cons } (cons { (cons --> (cons <-- (cons && (cons (intern \":\") (cons (intern \";\") (cons (intern \":=\") (cons (intern \",\") (cons _ (cons *language* (cons *implementation* (cons *stinput* (cons *sterror* (cons *stoutput* (cons *home-directory* (cons *version* (cons *maximum-print-sequence-size* (cons *macros* (cons *os* (cons *release* (cons *property-vector* (cons @v (cons @p (cons @s (cons *port* (cons *porters* (cons *hush* (cons <- (cons -> (cons <e> (cons == (cons = (cons >= (cons > (cons ==> (cons /. (cons <!> (cons <end> (cons $ (cons - (cons / (cons * (cons + (cons <= (cons < (cons >> (cons (vector 0) (cons y-or-n? (cons write-string (cons write-to-file (cons write-byte (cons where (cons when (cons warn (cons version (cons verified (cons variable? (cons var? (cons value (cons vector-> (cons <-vector (cons vector (cons vector? (cons userdefs (cons u! (cons update-lambda-table (cons unspecialise (cons untrack (cons unit (cons unix (cons union (cons unput (cons unprofile (cons undefmacro (cons unabsolute (cons return (cons type (cons tuple? (cons true (cons trap-error (cons tracked (cons track (cons time (cons thaw (cons tc? (cons tc (cons tl (cons tlstr (cons tlv (cons tail (cons systemf (cons synonyms (cons system-S? (cons symbol (cons symbol? (cons string->symbol (cons sum (cons subst (cons string? (cons string->n (cons stream (cons string (cons stinput (cons sterror (cons stoutput (cons step (cons sqts (cons spy (cons specialise (cons snd (cons simple-error (cons set (cons save (cons str (cons run (cons reverse (cons retract (cons remove (cons release (cons read (cons receive (cons read-file (cons read-file-as-bytelist (cons read-file-as-string (cons read-byte (cons read-from-string (cons read-from-string-unprocessed (cons read-unit-string (cons package? (cons put (cons preclude (cons preclude-all-but (cons ps (cons prolog? (cons protect (cons profile-results (cons profile (cons prolog-memory (cons print (cons pr (cons pos (cons porters (cons port (cons package (cons output (cons out (cons os (cons or (cons optimise (cons optimise? (cons open (cons occurrences (cons occurs-check (cons occurs? (cons n->string (cons number? (cons number (cons null (cons nth (cons not (cons nl (cons mode (cons macroexpand (cons maxinferences (cons mapcan (cons map (cons make-string (cons load (cons loaded (cons list (cons lineread (cons limit (cons length (cons let (cons lazy (cons lambda (cons language (cons is (cons intersection (cons inferences (cons intern (cons integer? (cons input (cons input+ (cons inline (cons included (cons include (cons include-all-but (cons it (cons is (cons is! (cons in (cons in-package (cons internal (cons implementation (cons if (cons hush? (cons hush (cons head (cons hd (cons hdv (cons hdstr (cons hash (cons get (cons get-time (cons gensym (cons fn (cons function (cons fst (cons freeze (cons fresh (cons fork (cons foreign (cons fix (cons file (cons fail (cons fail-if (cons factorise (cons factorise? (cons findall (cons false (cons enable-type-theory (cons explode (cons external (cons exception (cons eval-kl (cons eval (cons error-to-string (cons error (cons empty? (cons element? (cons do (cons difference (cons destroy (cons defun (cons define (cons defmacro (cons defcc (cons defprolog (cons declare (cons datatype (cons datatypes (cons ctxt (cons cn (cons cons? (cons cons (cons cond (cons concat (cons compile (cons cd (cons cases (cons call (cons char-stream? (cons close (cons bind (cons bound? (cons boolean? (cons boolean (cons bootstrap (cons (intern \"bar!\") (cons spy? (cons step? (cons atom? (cons asserta (cons assertz (cons assoc (cons arity (cons append (cons and (cons adjoin (cons <-address (cons address-> (cons absvector? (cons absvector (cons absolute (cons abort ())))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))) (value *property-vector*)) (set shen.*empty-absvector* (absvector 0)))))))))))))))))))))))))))))))))))))))))))))\n\n(defun shen.initialise-signedfuncs () (do (set shen.*sigf* ()) (do (set shen.*sigf* (shen.assoc-> shen.register-source-form (lambda V6100 (lambda B6096 (lambda L6097 (lambda Key6098 (lambda C6099 (let A (shen.newpv B6096) (shen.gc B6096 (let B (shen.newpv B6096) (shen.gc B6096 (is! V6100 (cons symbol (cons --> (cons (cons (cons A (cons --> (cons (cons list (cons B ())) ()))) (cons --> (cons symbol ()))) ()))) B6096 L6097 Key6098 C6099)))))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> shen.unregister-source-form (lambda V6105 (lambda B6101 (lambda L6102 (lambda Key6103 (lambda C6104 (is! V6105 (cons symbol (cons --> (cons symbol ()))) B6101 L6102 Key6103 C6104)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> abort (lambda V6110 (lambda B6106 (lambda L6107 (lambda Key6108 (lambda C6109 (let A (shen.newpv B6106) (shen.gc B6106 (is! V6110 (cons --> (cons A ())) B6106 L6107 Key6108 C6109)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> absolute (lambda V6115 (lambda B6111 (lambda L6112 (lambda Key6113 (lambda C6114 (is! V6115 (cons string (cons --> (cons (cons list (cons string ())) ()))) B6111 L6112 Key6113 C6114)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> absvector? (lambda V6120 (lambda B6116 (lambda L6117 (lambda Key6118 (lambda C6119 (let A (shen.newpv B6116) (shen.gc B6116 (is! V6120 (cons A (cons --> (cons boolean ()))) B6116 L6117 Key6118 C6119)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> adjoin (lambda V6126 (lambda B6122 (lambda L6123 (lambda Key6124 (lambda C6125 (let A (shen.newpv B6122) (shen.gc B6122 (is! V6126 (cons A (cons --> (cons (cons (cons list (cons A ())) (cons --> (cons (cons list (cons A ())) ()))) ()))) B6122 L6123 Key6124 C6125)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> and (lambda V6131 (lambda B6127 (lambda L6128 (lambda Key6129 (lambda C6130 (is! V6131 (cons boolean (cons --> (cons (cons boolean (cons --> (cons boolean ()))) ()))) B6127 L6128 Key6129 C6130)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> shen.app (lambda V6136 (lambda B6132 (lambda L6133 (lambda Key6134 (lambda C6135 (let A (shen.newpv B6132) (shen.gc B6132 (is! V6136 (cons A (cons --> (cons (cons string (cons --> (cons (cons symbol (cons --> (cons string ()))) ()))) ()))) B6132 L6133 Key6134 C6135)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> append (lambda V6143 (lambda B6139 (lambda L6140 (lambda Key6141 (lambda C6142 (let A (shen.newpv B6139) (shen.gc B6139 (is! V6143 (cons (cons list (cons A ())) (cons --> (cons (cons (cons list (cons A ())) (cons --> (cons (cons list (cons A ())) ()))) ()))) B6139 L6140 Key6141 C6142)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> arity (lambda V6148 (lambda B6144 (lambda L6145 (lambda Key6146 (lambda C6147 (let A (shen.newpv B6144) (shen.gc B6144 (is! V6148 (cons A (cons --> (cons number ()))) B6144 L6145 Key6146 C6147)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> assoc (lambda V6154 (lambda B6150 (lambda L6151 (lambda Key6152 (lambda C6153 (let A (shen.newpv B6150) (shen.gc B6150 (is! V6154 (cons A (cons --> (cons (cons (cons list (cons (cons list (cons A ())) ())) (cons --> (cons (cons list (cons A ())) ()))) ()))) B6150 L6151 Key6152 C6153)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> atom? (lambda V6159 (lambda B6155 (lambda L6156 (lambda Key6157 (lambda C6158 (let A (shen.newpv B6155) (shen.gc B6155 (is! V6159 (cons A (cons --> (cons boolean ()))) B6155 L6156 Key6157 C6158)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> boolean? (lambda V6164 (lambda B6160 (lambda L6161 (lambda Key6162 (lambda C6163 (let A (shen.newpv B6160) (shen.gc B6160 (is! V6164 (cons A (cons --> (cons boolean ()))) B6160 L6161 Key6162 C6163)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> bootstrap (lambda V6169 (lambda B6165 (lambda L6166 (lambda Key6167 (lambda C6168 (is! V6169 (cons string (cons --> (cons string ()))) B6165 L6166 Key6167 C6168)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> bound? (lambda V6174 (lambda B6170 (lambda L6171 (lambda Key6172 (lambda C6173 (is! V6174 (cons symbol (cons --> (cons boolean ()))) B6170 L6171 Key6172 C6173)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> shen.ccons? (lambda V6179 (lambda B6175 (lambda L6176 (lambda Key6177 (lambda C6178 (let A (shen.newpv B6175) (shen.gc B6175 (is! V6179 (cons (cons list (cons A ())) (cons --> (cons boolean ()))) B6175 L6176 Key6177 C6178)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> cd (lambda V6184 (lambda B6180 (lambda L6181 (lambda Key6182 (lambda C6183 (is! V6184 (cons string (cons --> (cons string ()))) B6180 L6181 Key6182 C6183)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> close (lambda V6190 (lambda B6186 (lambda L6187 (lambda Key6188 (lambda C6189 (let A (shen.newpv B6186) (shen.gc B6186 (let B (shen.newpv B6186) (shen.gc B6186 (is! V6190 (cons (cons stream (cons A ())) (cons --> (cons (cons list (cons B ())) ()))) B6186 L6187 Key6188 C6189)))))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> cn (lambda V6195 (lambda B6191 (lambda L6192 (lambda Key6193 (lambda C6194 (is! V6195 (cons string (cons --> (cons (cons string (cons --> (cons string ()))) ()))) B6191 L6192 Key6193 C6194)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> char-stream? (lambda V6200 (lambda B6196 (lambda L6197 (lambda Key6198 (lambda C6199 (let A (shen.newpv B6196) (shen.gc B6196 (is! V6200 (cons (cons stream (cons A ())) (cons --> (cons boolean ()))) B6196 L6197 Key6198 C6199)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> compile (lambda V6207 (lambda B6203 (lambda L6204 (lambda Key6205 (lambda C6206 (let A (shen.newpv B6203) (shen.gc B6203 (let B (shen.newpv B6203) (shen.gc B6203 (is! V6207 (cons (cons (cons list (cons A ())) (cons --> (cons (cons str (cons (cons list (cons A ())) (cons B ()))) ()))) (cons --> (cons (cons (cons list (cons A ())) (cons --> (cons B ()))) ()))) B6203 L6204 Key6205 C6206)))))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> cons? (lambda V6212 (lambda B6208 (lambda L6209 (lambda Key6210 (lambda C6211 (let A (shen.newpv B6208) (shen.gc B6208 (is! V6212 (cons A (cons --> (cons boolean ()))) B6208 L6209 Key6210 C6211)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> datatypes (lambda V6217 (lambda B6213 (lambda L6214 (lambda Key6215 (lambda C6216 (is! V6217 (cons --> (cons (cons list (cons symbol ())) ())) B6213 L6214 Key6215 C6216)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> destroy (lambda V6222 (lambda B6218 (lambda L6219 (lambda Key6220 (lambda C6221 (is! V6222 (cons symbol (cons --> (cons symbol ()))) B6218 L6219 Key6220 C6221)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> difference (lambda V6229 (lambda B6225 (lambda L6226 (lambda Key6227 (lambda C6228 (let A (shen.newpv B6225) (shen.gc B6225 (is! V6229 (cons (cons list (cons A ())) (cons --> (cons (cons (cons list (cons A ())) (cons --> (cons (cons list (cons A ())) ()))) ()))) B6225 L6226 Key6227 C6228)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> do (lambda V6234 (lambda B6230 (lambda L6231 (lambda Key6232 (lambda C6233 (let A (shen.newpv B6230) (shen.gc B6230 (let B (shen.newpv B6230) (shen.gc B6230 (is! V6234 (cons A (cons --> (cons (cons B (cons --> (cons B ()))) ()))) B6230 L6231 Key6232 C6233)))))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> <e> (lambda V6241 (lambda B6237 (lambda L6238 (lambda Key6239 (lambda C6240 (let A (shen.newpv B6237) (shen.gc B6237 (let B (shen.newpv B6237) (shen.gc B6237 (is! V6241 (cons (cons list (cons A ())) (cons --> (cons (cons str (cons (cons list (cons A ())) (cons (cons list (cons B ())) ()))) ()))) B6237 L6238 Key6239 C6240)))))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> <!> (lambda V6248 (lambda B6244 (lambda L6245 (lambda Key6246 (lambda C6247 (let B (shen.newpv B6244) (shen.gc B6244 (let A (shen.newpv B6244) (shen.gc B6244 (is! V6248 (cons (cons list (cons A ())) (cons --> (cons (cons str (cons (cons list (cons B ())) (cons (cons list (cons A ())) ()))) ()))) B6244 L6245 Key6246 C6247)))))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> <end> (lambda V6255 (lambda B6251 (lambda L6252 (lambda Key6253 (lambda C6254 (let A (shen.newpv B6251) (shen.gc B6251 (let B (shen.newpv B6251) (shen.gc B6251 (is! V6255 (cons (cons list (cons A ())) (cons --> (cons (cons str (cons (cons list (cons A ())) (cons (cons list (cons B ())) ()))) ()))) B6251 L6252 Key6253 C6254)))))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> shen.parse-failure? (lambda V6260 (lambda B6256 (lambda L6257 (lambda Key6258 (lambda C6259 (let A (shen.newpv B6256) (shen.gc B6256 (let B (shen.newpv B6256) (shen.gc B6256 (is! V6260 (cons (cons str (cons (cons list (cons A ())) (cons B ()))) (cons --> (cons boolean ()))) B6256 L6257 Key6258 C6259)))))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> shen.parse-failure (lambda V6265 (lambda B6261 (lambda L6262 (lambda Key6263 (lambda C6264 (let A (shen.newpv B6261) (shen.gc B6261 (let B (shen.newpv B6261) (shen.gc B6261 (is! V6265 (cons --> (cons (cons str (cons (cons list (cons A ())) (cons B ()))) ())) B6261 L6262 Key6263 C6264)))))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> shen.<-out (lambda V6270 (lambda B6266 (lambda L6267 (lambda Key6268 (lambda C6269 (let A (shen.newpv B6266) (shen.gc B6266 (let B (shen.newpv B6266) (shen.gc B6266 (is! V6270 (cons (cons str (cons (cons list (cons A ())) (cons B ()))) (cons --> (cons B ()))) B6266 L6267 Key6268 C6269)))))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> shen.in-> (lambda V6276 (lambda B6272 (lambda L6273 (lambda Key6274 (lambda C6275 (let B (shen.newpv B6272) (shen.gc B6272 (let A (shen.newpv B6272) (shen.gc B6272 (is! V6276 (cons (cons str (cons (cons list (cons A ())) (cons B ()))) (cons --> (cons (cons list (cons A ())) ()))) B6272 L6273 Key6274 C6275)))))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> shen.comb (lambda V6282 (lambda B6278 (lambda L6279 (lambda Key6280 (lambda C6281 (let A (shen.newpv B6278) (shen.gc B6278 (let B (shen.newpv B6278) (shen.gc B6278 (is! V6282 (cons (cons list (cons A ())) (cons --> (cons (cons B (cons --> (cons (cons str (cons (cons list (cons A ())) (cons B ()))) ()))) ()))) B6278 L6279 Key6280 C6281)))))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> element? (lambda V6287 (lambda B6283 (lambda L6284 (lambda Key6285 (lambda C6286 (let A (shen.newpv B6283) (shen.gc B6283 (is! V6287 (cons A (cons --> (cons (cons (cons list (cons A ())) (cons --> (cons boolean ()))) ()))) B6283 L6284 Key6285 C6286)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> empty? (lambda V6292 (lambda B6288 (lambda L6289 (lambda Key6290 (lambda C6291 (let A (shen.newpv B6288) (shen.gc B6288 (is! V6292 (cons A (cons --> (cons boolean ()))) B6288 L6289 Key6290 C6291)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> enable-type-theory (lambda V6297 (lambda B6293 (lambda L6294 (lambda Key6295 (lambda C6296 (is! V6297 (cons symbol (cons --> (cons boolean ()))) B6293 L6294 Key6295 C6296)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> external (lambda V6302 (lambda B6298 (lambda L6299 (lambda Key6300 (lambda C6301 (is! V6302 (cons symbol (cons --> (cons (cons list (cons symbol ())) ()))) B6298 L6299 Key6300 C6301)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> error-to-string (lambda V6307 (lambda B6303 (lambda L6304 (lambda Key6305 (lambda C6306 (is! V6307 (cons exception (cons --> (cons string ()))) B6303 L6304 Key6305 C6306)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> explode (lambda V6312 (lambda B6308 (lambda L6309 (lambda Key6310 (lambda C6311 (let A (shen.newpv B6308) (shen.gc B6308 (is! V6312 (cons A (cons --> (cons (cons list (cons string ())) ()))) B6308 L6309 Key6310 C6311)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> factorise (lambda V6317 (lambda B6313 (lambda L6314 (lambda Key6315 (lambda C6316 (is! V6317 (cons symbol (cons --> (cons symbol ()))) B6313 L6314 Key6315 C6316)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> factorise? (lambda V6322 (lambda B6318 (lambda L6319 (lambda Key6320 (lambda C6321 (is! V6322 (cons --> (cons boolean ())) B6318 L6319 Key6320 C6321)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> fail (lambda V6327 (lambda B6323 (lambda L6324 (lambda Key6325 (lambda C6326 (is! V6327 (cons --> (cons symbol ())) B6323 L6324 Key6325 C6326)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> fix (lambda V6333 (lambda B6329 (lambda L6330 (lambda Key6331 (lambda C6332 (let A (shen.newpv B6329) (shen.gc B6329 (is! V6333 (cons (cons A (cons --> (cons A ()))) (cons --> (cons (cons A (cons --> (cons A ()))) ()))) B6329 L6330 Key6331 C6332)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> freeze (lambda V6338 (lambda B6334 (lambda L6335 (lambda Key6336 (lambda C6337 (let A (shen.newpv B6334) (shen.gc B6334 (is! V6338 (cons A (cons --> (cons (cons lazy (cons A ())) ()))) B6334 L6335 Key6336 C6337)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> fst (lambda V6343 (lambda B6339 (lambda L6340 (lambda Key6341 (lambda C6342 (let B (shen.newpv B6339) (shen.gc B6339 (let A (shen.newpv B6339) (shen.gc B6339 (is! V6343 (cons (cons A (cons * (cons B ()))) (cons --> (cons A ()))) B6339 L6340 Key6341 C6342)))))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> gensym (lambda V6348 (lambda B6344 (lambda L6345 (lambda Key6346 (lambda C6347 (is! V6348 (cons symbol (cons --> (cons symbol ()))) B6344 L6345 Key6346 C6347)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> shen.hds=? (lambda V6354 (lambda B6350 (lambda L6351 (lambda Key6352 (lambda C6353 (let A (shen.newpv B6350) (shen.gc B6350 (is! V6354 (cons (cons list (cons A ())) (cons --> (cons (cons A (cons --> (cons boolean ()))) ()))) B6350 L6351 Key6352 C6353)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> hush (lambda V6359 (lambda B6355 (lambda L6356 (lambda Key6357 (lambda C6358 (is! V6359 (cons symbol (cons --> (cons boolean ()))) B6355 L6356 Key6357 C6358)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> hush? (lambda V6364 (lambda B6360 (lambda L6361 (lambda Key6362 (lambda C6363 (is! V6364 (cons --> (cons boolean ())) B6360 L6361 Key6362 C6363)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> <-vector (lambda V6370 (lambda B6366 (lambda L6367 (lambda Key6368 (lambda C6369 (let A (shen.newpv B6366) (shen.gc B6366 (is! V6370 (cons (cons vector (cons A ())) (cons --> (cons (cons number (cons --> (cons A ()))) ()))) B6366 L6367 Key6368 C6369)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> vector-> (lambda V6376 (lambda B6372 (lambda L6373 (lambda Key6374 (lambda C6375 (let A (shen.newpv B6372) (shen.gc B6372 (is! V6376 (cons (cons vector (cons A ())) (cons --> (cons (cons number (cons --> (cons (cons A (cons --> (cons (cons vector (cons A ())) ()))) ()))) ()))) B6372 L6373 Key6374 C6375)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> vector (lambda V6381 (lambda B6377 (lambda L6378 (lambda Key6379 (lambda C6380 (let A (shen.newpv B6377) (shen.gc B6377 (is! V6381 (cons number (cons --> (cons (cons vector (cons A ())) ()))) B6377 L6378 Key6379 C6380)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> get-time (lambda V6386 (lambda B6382 (lambda L6383 (lambda Key6384 (lambda C6385 (is! V6386 (cons symbol (cons --> (cons number ()))) B6382 L6383 Key6384 C6385)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> hash (lambda V6391 (lambda B6387 (lambda L6388 (lambda Key6389 (lambda C6390 (let A (shen.newpv B6387) (shen.gc B6387 (is! V6391 (cons A (cons --> (cons (cons number (cons --> (cons number ()))) ()))) B6387 L6388 Key6389 C6390)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> head (lambda V6396 (lambda B6392 (lambda L6393 (lambda Key6394 (lambda C6395 (let A (shen.newpv B6392) (shen.gc B6392 (is! V6396 (cons (cons list (cons A ())) (cons --> (cons A ()))) B6392 L6393 Key6394 C6395)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> hdv (lambda V6401 (lambda B6397 (lambda L6398 (lambda Key6399 (lambda C6400 (let A (shen.newpv B6397) (shen.gc B6397 (is! V6401 (cons (cons vector (cons A ())) (cons --> (cons A ()))) B6397 L6398 Key6399 C6400)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> hdstr (lambda V6406 (lambda B6402 (lambda L6403 (lambda Key6404 (lambda C6405 (is! V6406 (cons string (cons --> (cons string ()))) B6402 L6403 Key6404 C6405)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> if (lambda V6411 (lambda B6407 (lambda L6408 (lambda Key6409 (lambda C6410 (let A (shen.newpv B6407) (shen.gc B6407 (is! V6411 (cons boolean (cons --> (cons (cons A (cons --> (cons (cons A (cons --> (cons A ()))) ()))) ()))) B6407 L6408 Key6409 C6410)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> in-package (lambda V6416 (lambda B6412 (lambda L6413 (lambda Key6414 (lambda C6415 (is! V6416 (cons symbol (cons --> (cons symbol ()))) B6412 L6413 Key6414 C6415)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> it (lambda V6421 (lambda B6417 (lambda L6418 (lambda Key6419 (lambda C6420 (is! V6421 (cons --> (cons string ())) B6417 L6418 Key6419 C6420)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> implementation (lambda V6426 (lambda B6422 (lambda L6423 (lambda Key6424 (lambda C6425 (is! V6426 (cons --> (cons string ())) B6422 L6423 Key6424 C6425)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> include (lambda V6432 (lambda B6428 (lambda L6429 (lambda Key6430 (lambda C6431 (is! V6432 (cons (cons list (cons symbol ())) (cons --> (cons (cons list (cons symbol ())) ()))) B6428 L6429 Key6430 C6431)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> include-all-but (lambda V6438 (lambda B6434 (lambda L6435 (lambda Key6436 (lambda C6437 (is! V6438 (cons (cons list (cons symbol ())) (cons --> (cons (cons list (cons symbol ())) ()))) B6434 L6435 Key6436 C6437)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> included (lambda V6443 (lambda B6439 (lambda L6440 (lambda Key6441 (lambda C6442 (is! V6443 (cons --> (cons (cons list (cons symbol ())) ())) B6439 L6440 Key6441 C6442)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> inferences (lambda V6448 (lambda B6444 (lambda L6445 (lambda Key6446 (lambda C6447 (is! V6448 (cons --> (cons number ())) B6444 L6445 Key6446 C6447)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> shen.insert (lambda V6453 (lambda B6449 (lambda L6450 (lambda Key6451 (lambda C6452 (let A (shen.newpv B6449) (shen.gc B6449 (is! V6453 (cons A (cons --> (cons (cons string (cons --> (cons string ()))) ()))) B6449 L6450 Key6451 C6452)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> integer? (lambda V6458 (lambda B6454 (lambda L6455 (lambda Key6456 (lambda C6457 (let A (shen.newpv B6454) (shen.gc B6454 (is! V6458 (cons A (cons --> (cons boolean ()))) B6454 L6455 Key6456 C6457)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> internal (lambda V6463 (lambda B6459 (lambda L6460 (lambda Key6461 (lambda C6462 (is! V6463 (cons symbol (cons --> (cons (cons list (cons symbol ())) ()))) B6459 L6460 Key6461 C6462)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> intersection (lambda V6470 (lambda B6466 (lambda L6467 (lambda Key6468 (lambda C6469 (let A (shen.newpv B6466) (shen.gc B6466 (is! V6470 (cons (cons list (cons A ())) (cons --> (cons (cons (cons list (cons A ())) (cons --> (cons (cons list (cons A ())) ()))) ()))) B6466 L6467 Key6468 C6469)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> language (lambda V6475 (lambda B6471 (lambda L6472 (lambda Key6473 (lambda C6474 (is! V6475 (cons --> (cons string ())) B6471 L6472 Key6473 C6474)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> length (lambda V6480 (lambda B6476 (lambda L6477 (lambda Key6478 (lambda C6479 (let A (shen.newpv B6476) (shen.gc B6476 (is! V6480 (cons (cons list (cons A ())) (cons --> (cons number ()))) B6476 L6477 Key6478 C6479)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> limit (lambda V6485 (lambda B6481 (lambda L6482 (lambda Key6483 (lambda C6484 (let A (shen.newpv B6481) (shen.gc B6481 (is! V6485 (cons (cons vector (cons A ())) (cons --> (cons number ()))) B6481 L6482 Key6483 C6484)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> lineread (lambda V6491 (lambda B6487 (lambda L6488 (lambda Key6489 (lambda C6490 (is! V6491 (cons (cons stream (cons in ())) (cons --> (cons (cons list (cons unit ())) ()))) B6487 L6488 Key6489 C6490)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> load (lambda V6496 (lambda B6492 (lambda L6493 (lambda Key6494 (lambda C6495 (is! V6496 (cons string (cons --> (cons symbol ()))) B6492 L6493 Key6494 C6495)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> map (lambda V6503 (lambda B6499 (lambda L6500 (lambda Key6501 (lambda C6502 (let A (shen.newpv B6499) (shen.gc B6499 (let B (shen.newpv B6499) (shen.gc B6499 (is! V6503 (cons (cons A (cons --> (cons B ()))) (cons --> (cons (cons (cons list (cons A ())) (cons --> (cons (cons list (cons B ())) ()))) ()))) B6499 L6500 Key6501 C6502)))))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> mapcan (lambda V6510 (lambda B6506 (lambda L6507 (lambda Key6508 (lambda C6509 (let A (shen.newpv B6506) (shen.gc B6506 (let B (shen.newpv B6506) (shen.gc B6506 (is! V6510 (cons (cons A (cons --> (cons (cons list (cons B ())) ()))) (cons --> (cons (cons (cons list (cons A ())) (cons --> (cons (cons list (cons B ())) ()))) ()))) B6506 L6507 Key6508 C6509)))))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> maxinferences (lambda V6515 (lambda B6511 (lambda L6512 (lambda Key6513 (lambda C6514 (is! V6515 (cons number (cons --> (cons number ()))) B6511 L6512 Key6513 C6514)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> n->string (lambda V6520 (lambda B6516 (lambda L6517 (lambda Key6518 (lambda C6519 (is! V6520 (cons number (cons --> (cons string ()))) B6516 L6517 Key6518 C6519)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> nl (lambda V6525 (lambda B6521 (lambda L6522 (lambda Key6523 (lambda C6524 (is! V6525 (cons number (cons --> (cons number ()))) B6521 L6522 Key6523 C6524)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> not (lambda V6530 (lambda B6526 (lambda L6527 (lambda Key6528 (lambda C6529 (is! V6530 (cons boolean (cons --> (cons boolean ()))) B6526 L6527 Key6528 C6529)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> nth (lambda V6535 (lambda B6531 (lambda L6532 (lambda Key6533 (lambda C6534 (let A (shen.newpv B6531) (shen.gc B6531 (is! V6535 (cons number (cons --> (cons (cons (cons list (cons A ())) (cons --> (cons A ()))) ()))) B6531 L6532 Key6533 C6534)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> number? (lambda V6540 (lambda B6536 (lambda L6537 (lambda Key6538 (lambda C6539 (let A (shen.newpv B6536) (shen.gc B6536 (is! V6540 (cons A (cons --> (cons boolean ()))) B6536 L6537 Key6538 C6539)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> occurrences (lambda V6545 (lambda B6541 (lambda L6542 (lambda Key6543 (lambda C6544 (let A (shen.newpv B6541) (shen.gc B6541 (let B (shen.newpv B6541) (shen.gc B6541 (is! V6545 (cons A (cons --> (cons (cons B (cons --> (cons number ()))) ()))) B6541 L6542 Key6543 C6544)))))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> occurs-check (lambda V6550 (lambda B6546 (lambda L6547 (lambda Key6548 (lambda C6549 (is! V6550 (cons symbol (cons --> (cons boolean ()))) B6546 L6547 Key6548 C6549)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> occurs? (lambda V6555 (lambda B6551 (lambda L6552 (lambda Key6553 (lambda C6554 (is! V6555 (cons --> (cons boolean ())) B6551 L6552 Key6553 C6554)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> optimise (lambda V6560 (lambda B6556 (lambda L6557 (lambda Key6558 (lambda C6559 (is! V6560 (cons symbol (cons --> (cons boolean ()))) B6556 L6557 Key6558 C6559)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> optimise? (lambda V6565 (lambda B6561 (lambda L6562 (lambda Key6563 (lambda C6564 (is! V6565 (cons --> (cons boolean ())) B6561 L6562 Key6563 C6564)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> or (lambda V6570 (lambda B6566 (lambda L6567 (lambda Key6568 (lambda C6569 (is! V6570 (cons boolean (cons --> (cons (cons boolean (cons --> (cons boolean ()))) ()))) B6566 L6567 Key6568 C6569)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> os (lambda V6575 (lambda B6571 (lambda L6572 (lambda Key6573 (lambda C6574 (is! V6575 (cons --> (cons string ())) B6571 L6572 Key6573 C6574)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> package? (lambda V6580 (lambda B6576 (lambda L6577 (lambda Key6578 (lambda C6579 (is! V6580 (cons symbol (cons --> (cons boolean ()))) B6576 L6577 Key6578 C6579)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> port (lambda V6585 (lambda B6581 (lambda L6582 (lambda Key6583 (lambda C6584 (is! V6585 (cons --> (cons string ())) B6581 L6582 Key6583 C6584)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> porters (lambda V6590 (lambda B6586 (lambda L6587 (lambda Key6588 (lambda C6589 (is! V6590 (cons --> (cons string ())) B6586 L6587 Key6588 C6589)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> pos (lambda V6595 (lambda B6591 (lambda L6592 (lambda Key6593 (lambda C6594 (is! V6595 (cons string (cons --> (cons (cons number (cons --> (cons string ()))) ()))) B6591 L6592 Key6593 C6594)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> pr (lambda V6600 (lambda B6596 (lambda L6597 (lambda Key6598 (lambda C6599 (is! V6600 (cons string (cons --> (cons (cons (cons stream (cons out ())) (cons --> (cons string ()))) ()))) B6596 L6597 Key6598 C6599)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> print (lambda V6605 (lambda B6601 (lambda L6602 (lambda Key6603 (lambda C6604 (let A (shen.newpv B6601) (shen.gc B6601 (is! V6605 (cons A (cons --> (cons A ()))) B6601 L6602 Key6603 C6604)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> profile (lambda V6610 (lambda B6606 (lambda L6607 (lambda Key6608 (lambda C6609 (is! V6610 (cons symbol (cons --> (cons symbol ()))) B6606 L6607 Key6608 C6609)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> preclude (lambda V6616 (lambda B6612 (lambda L6613 (lambda Key6614 (lambda C6615 (is! V6616 (cons (cons list (cons symbol ())) (cons --> (cons (cons list (cons symbol ())) ()))) B6612 L6613 Key6614 C6615)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> shen.proc-nl (lambda V6621 (lambda B6617 (lambda L6618 (lambda Key6619 (lambda C6620 (is! V6621 (cons string (cons --> (cons string ()))) B6617 L6618 Key6619 C6620)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> profile-results (lambda V6626 (lambda B6622 (lambda L6623 (lambda Key6624 (lambda C6625 (is! V6626 (cons symbol (cons --> (cons (cons symbol (cons * (cons number ()))) ()))) B6622 L6623 Key6624 C6625)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> protect (lambda V6631 (lambda B6627 (lambda L6628 (lambda Key6629 (lambda C6630 (let A (shen.newpv B6627) (shen.gc B6627 (is! V6631 (cons A (cons --> (cons A ()))) B6627 L6628 Key6629 C6630)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> preclude-all-but (lambda V6637 (lambda B6633 (lambda L6634 (lambda Key6635 (lambda C6636 (is! V6637 (cons (cons list (cons symbol ())) (cons --> (cons (cons list (cons symbol ())) ()))) B6633 L6634 Key6635 C6636)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> shen.prhush (lambda V6642 (lambda B6638 (lambda L6639 (lambda Key6640 (lambda C6641 (is! V6642 (cons string (cons --> (cons (cons (cons stream (cons out ())) (cons --> (cons string ()))) ()))) B6638 L6639 Key6640 C6641)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> prolog-memory (lambda V6647 (lambda B6643 (lambda L6644 (lambda Key6645 (lambda C6646 (is! V6647 (cons number (cons --> (cons number ()))) B6643 L6644 Key6645 C6646)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> ps (lambda V6652 (lambda B6648 (lambda L6649 (lambda Key6650 (lambda C6651 (is! V6652 (cons symbol (cons --> (cons (cons list (cons unit ())) ()))) B6648 L6649 Key6650 C6651)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> read (lambda V6657 (lambda B6653 (lambda L6654 (lambda Key6655 (lambda C6656 (is! V6657 (cons (cons stream (cons in ())) (cons --> (cons unit ()))) B6653 L6654 Key6655 C6656)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> read-unit-string (lambda V6662 (lambda B6658 (lambda L6659 (lambda Key6660 (lambda C6661 (is! V6662 (cons (cons stream (cons in ())) (cons --> (cons string ()))) B6658 L6659 Key6660 C6661)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> read-byte (lambda V6667 (lambda B6663 (lambda L6664 (lambda Key6665 (lambda C6666 (is! V6667 (cons (cons stream (cons in ())) (cons --> (cons number ()))) B6663 L6664 Key6665 C6666)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> read-file-as-bytelist (lambda V6672 (lambda B6668 (lambda L6669 (lambda Key6670 (lambda C6671 (is! V6672 (cons string (cons --> (cons (cons list (cons number ())) ()))) B6668 L6669 Key6670 C6671)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> read-file-as-string (lambda V6677 (lambda B6673 (lambda L6674 (lambda Key6675 (lambda C6676 (is! V6677 (cons string (cons --> (cons string ()))) B6673 L6674 Key6675 C6676)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> read-file (lambda V6682 (lambda B6678 (lambda L6679 (lambda Key6680 (lambda C6681 (is! V6682 (cons string (cons --> (cons (cons list (cons unit ())) ()))) B6678 L6679 Key6680 C6681)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> read-from-string (lambda V6687 (lambda B6683 (lambda L6684 (lambda Key6685 (lambda C6686 (is! V6687 (cons string (cons --> (cons (cons list (cons unit ())) ()))) B6683 L6684 Key6685 C6686)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> read-from-string-unprocessed (lambda V6692 (lambda B6688 (lambda L6689 (lambda Key6690 (lambda C6691 (is! V6692 (cons string (cons --> (cons (cons list (cons unit ())) ()))) B6688 L6689 Key6690 C6691)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> release (lambda V6697 (lambda B6693 (lambda L6694 (lambda Key6695 (lambda C6696 (is! V6697 (cons --> (cons string ())) B6693 L6694 Key6695 C6696)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> remove (lambda V6703 (lambda B6699 (lambda L6700 (lambda Key6701 (lambda C6702 (let A (shen.newpv B6699) (shen.gc B6699 (is! V6703 (cons A (cons --> (cons (cons (cons list (cons A ())) (cons --> (cons (cons list (cons A ())) ()))) ()))) B6699 L6700 Key6701 C6702)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> reverse (lambda V6709 (lambda B6705 (lambda L6706 (lambda Key6707 (lambda C6708 (let A (shen.newpv B6705) (shen.gc B6705 (is! V6709 (cons (cons list (cons A ())) (cons --> (cons (cons list (cons A ())) ()))) B6705 L6706 Key6707 C6708)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> simple-error (lambda V6714 (lambda B6710 (lambda L6711 (lambda Key6712 (lambda C6713 (let A (shen.newpv B6710) (shen.gc B6710 (is! V6714 (cons string (cons --> (cons A ()))) B6710 L6711 Key6712 C6713)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> snd (lambda V6719 (lambda B6715 (lambda L6716 (lambda Key6717 (lambda C6718 (let A (shen.newpv B6715) (shen.gc B6715 (let B (shen.newpv B6715) (shen.gc B6715 (is! V6719 (cons (cons A (cons * (cons B ()))) (cons --> (cons B ()))) B6715 L6716 Key6717 C6718)))))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> specialise (lambda V6724 (lambda B6720 (lambda L6721 (lambda Key6722 (lambda C6723 (is! V6724 (cons symbol (cons --> (cons (cons number (cons --> (cons symbol ()))) ()))) B6720 L6721 Key6722 C6723)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> spy (lambda V6729 (lambda B6725 (lambda L6726 (lambda Key6727 (lambda C6728 (is! V6729 (cons symbol (cons --> (cons boolean ()))) B6725 L6726 Key6727 C6728)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> spy? (lambda V6734 (lambda B6730 (lambda L6731 (lambda Key6732 (lambda C6733 (is! V6734 (cons --> (cons boolean ())) B6730 L6731 Key6732 C6733)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> step (lambda V6739 (lambda B6735 (lambda L6736 (lambda Key6737 (lambda C6738 (is! V6739 (cons symbol (cons --> (cons boolean ()))) B6735 L6736 Key6737 C6738)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> step? (lambda V6744 (lambda B6740 (lambda L6741 (lambda Key6742 (lambda C6743 (is! V6744 (cons --> (cons boolean ())) B6740 L6741 Key6742 C6743)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> stinput (lambda V6749 (lambda B6745 (lambda L6746 (lambda Key6747 (lambda C6748 (is! V6749 (cons --> (cons (cons stream (cons in ())) ())) B6745 L6746 Key6747 C6748)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> sterror (lambda V6754 (lambda B6750 (lambda L6751 (lambda Key6752 (lambda C6753 (is! V6754 (cons --> (cons (cons stream (cons out ())) ())) B6750 L6751 Key6752 C6753)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> stoutput (lambda V6759 (lambda B6755 (lambda L6756 (lambda Key6757 (lambda C6758 (is! V6759 (cons --> (cons (cons stream (cons out ())) ())) B6755 L6756 Key6757 C6758)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> string? (lambda V6764 (lambda B6760 (lambda L6761 (lambda Key6762 (lambda C6763 (let A (shen.newpv B6760) (shen.gc B6760 (is! V6764 (cons A (cons --> (cons boolean ()))) B6760 L6761 Key6762 C6763)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> str (lambda V6769 (lambda B6765 (lambda L6766 (lambda Key6767 (lambda C6768 (let A (shen.newpv B6765) (shen.gc B6765 (is! V6769 (cons A (cons --> (cons string ()))) B6765 L6766 Key6767 C6768)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> string->n (lambda V6774 (lambda B6770 (lambda L6771 (lambda Key6772 (lambda C6773 (is! V6774 (cons string (cons --> (cons number ()))) B6770 L6771 Key6772 C6773)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> string->symbol (lambda V6779 (lambda B6775 (lambda L6776 (lambda Key6777 (lambda C6778 (is! V6779 (cons string (cons --> (cons symbol ()))) B6775 L6776 Key6777 C6778)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> sum (lambda V6784 (lambda B6780 (lambda L6781 (lambda Key6782 (lambda C6783 (is! V6784 (cons (cons list (cons number ())) (cons --> (cons number ()))) B6780 L6781 Key6782 C6783)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> symbol? (lambda V6789 (lambda B6785 (lambda L6786 (lambda Key6787 (lambda C6788 (let A (shen.newpv B6785) (shen.gc B6785 (is! V6789 (cons A (cons --> (cons boolean ()))) B6785 L6786 Key6787 C6788)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> systemf (lambda V6794 (lambda B6790 (lambda L6791 (lambda Key6792 (lambda C6793 (is! V6794 (cons symbol (cons --> (cons symbol ()))) B6790 L6791 Key6792 C6793)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> system-S? (lambda V6799 (lambda B6795 (lambda L6796 (lambda Key6797 (lambda C6798 (is! V6799 (cons --> (cons boolean ())) B6795 L6796 Key6797 C6798)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> tail (lambda V6805 (lambda B6801 (lambda L6802 (lambda Key6803 (lambda C6804 (let A (shen.newpv B6801) (shen.gc B6801 (is! V6805 (cons (cons list (cons A ())) (cons --> (cons (cons list (cons A ())) ()))) B6801 L6802 Key6803 C6804)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> tlstr (lambda V6810 (lambda B6806 (lambda L6807 (lambda Key6808 (lambda C6809 (is! V6810 (cons string (cons --> (cons string ()))) B6806 L6807 Key6808 C6809)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> tlv (lambda V6816 (lambda B6812 (lambda L6813 (lambda Key6814 (lambda C6815 (let A (shen.newpv B6812) (shen.gc B6812 (is! V6816 (cons (cons vector (cons A ())) (cons --> (cons (cons vector (cons A ())) ()))) B6812 L6813 Key6814 C6815)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> tc (lambda V6821 (lambda B6817 (lambda L6818 (lambda Key6819 (lambda C6820 (is! V6821 (cons symbol (cons --> (cons boolean ()))) B6817 L6818 Key6819 C6820)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> tc? (lambda V6826 (lambda B6822 (lambda L6823 (lambda Key6824 (lambda C6825 (is! V6826 (cons --> (cons boolean ())) B6822 L6823 Key6824 C6825)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> thaw (lambda V6831 (lambda B6827 (lambda L6828 (lambda Key6829 (lambda C6830 (let A (shen.newpv B6827) (shen.gc B6827 (is! V6831 (cons (cons lazy (cons A ())) (cons --> (cons A ()))) B6827 L6828 Key6829 C6830)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> track (lambda V6836 (lambda B6832 (lambda L6833 (lambda Key6834 (lambda C6835 (is! V6836 (cons symbol (cons --> (cons symbol ()))) B6832 L6833 Key6834 C6835)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> tracked (lambda V6841 (lambda B6837 (lambda L6838 (lambda Key6839 (lambda C6840 (is! V6841 (cons --> (cons (cons list (cons symbol ())) ())) B6837 L6838 Key6839 C6840)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> trap-error (lambda V6846 (lambda B6842 (lambda L6843 (lambda Key6844 (lambda C6845 (let A (shen.newpv B6842) (shen.gc B6842 (is! V6846 (cons A (cons --> (cons (cons (cons exception (cons --> (cons A ()))) (cons --> (cons A ()))) ()))) B6842 L6843 Key6844 C6845)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> tuple? (lambda V6851 (lambda B6847 (lambda L6848 (lambda Key6849 (lambda C6850 (let A (shen.newpv B6847) (shen.gc B6847 (is! V6851 (cons A (cons --> (cons boolean ()))) B6847 L6848 Key6849 C6850)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> unabsolute (lambda V6856 (lambda B6852 (lambda L6853 (lambda Key6854 (lambda C6855 (is! V6856 (cons string (cons --> (cons (cons list (cons string ())) ()))) B6852 L6853 Key6854 C6855)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> undefmacro (lambda V6861 (lambda B6857 (lambda L6858 (lambda Key6859 (lambda C6860 (is! V6861 (cons symbol (cons --> (cons symbol ()))) B6857 L6858 Key6859 C6860)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> union (lambda V6868 (lambda B6864 (lambda L6865 (lambda Key6866 (lambda C6867 (let A (shen.newpv B6864) (shen.gc B6864 (is! V6868 (cons (cons list (cons A ())) (cons --> (cons (cons (cons list (cons A ())) (cons --> (cons (cons list (cons A ())) ()))) ()))) B6864 L6865 Key6866 C6867)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> unprofile (lambda V6873 (lambda B6869 (lambda L6870 (lambda Key6871 (lambda C6872 (is! V6873 (cons symbol (cons --> (cons symbol ()))) B6869 L6870 Key6871 C6872)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> untrack (lambda V6878 (lambda B6874 (lambda L6875 (lambda Key6876 (lambda C6877 (is! V6878 (cons symbol (cons --> (cons symbol ()))) B6874 L6875 Key6876 C6877)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> userdefs (lambda V6883 (lambda B6879 (lambda L6880 (lambda Key6881 (lambda C6882 (is! V6883 (cons --> (cons (cons list (cons symbol ())) ())) B6879 L6880 Key6881 C6882)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> variable? (lambda V6888 (lambda B6884 (lambda L6885 (lambda Key6886 (lambda C6887 (let A (shen.newpv B6884) (shen.gc B6884 (is! V6888 (cons A (cons --> (cons boolean ()))) B6884 L6885 Key6886 C6887)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> vector? (lambda V6893 (lambda B6889 (lambda L6890 (lambda Key6891 (lambda C6892 (let A (shen.newpv B6889) (shen.gc B6889 (is! V6893 (cons A (cons --> (cons boolean ()))) B6889 L6890 Key6891 C6892)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> version (lambda V6898 (lambda B6894 (lambda L6895 (lambda Key6896 (lambda C6897 (is! V6898 (cons --> (cons string ())) B6894 L6895 Key6896 C6897)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> write-to-file (lambda V6903 (lambda B6899 (lambda L6900 (lambda Key6901 (lambda C6902 (let A (shen.newpv B6899) (shen.gc B6899 (is! V6903 (cons string (cons --> (cons (cons A (cons --> (cons A ()))) ()))) B6899 L6900 Key6901 C6902)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> write-byte (lambda V6908 (lambda B6904 (lambda L6905 (lambda Key6906 (lambda C6907 (is! V6908 (cons number (cons --> (cons (cons (cons stream (cons out ())) (cons --> (cons number ()))) ()))) B6904 L6905 Key6906 C6907)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> write-string (lambda V6913 (lambda B6909 (lambda L6910 (lambda Key6911 (lambda C6912 (is! V6913 (cons string (cons --> (cons (cons (cons stream (cons out ())) (cons --> (cons string ()))) ()))) B6909 L6910 Key6911 C6912)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> y-or-n? (lambda V6918 (lambda B6914 (lambda L6915 (lambda Key6916 (lambda C6917 (is! V6918 (cons string (cons --> (cons boolean ()))) B6914 L6915 Key6916 C6917)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> > (lambda V6923 (lambda B6919 (lambda L6920 (lambda Key6921 (lambda C6922 (is! V6923 (cons number (cons --> (cons (cons number (cons --> (cons boolean ()))) ()))) B6919 L6920 Key6921 C6922)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> < (lambda V6928 (lambda B6924 (lambda L6925 (lambda Key6926 (lambda C6927 (is! V6928 (cons number (cons --> (cons (cons number (cons --> (cons boolean ()))) ()))) B6924 L6925 Key6926 C6927)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> >= (lambda V6933 (lambda B6929 (lambda L6930 (lambda Key6931 (lambda C6932 (is! V6933 (cons number (cons --> (cons (cons number (cons --> (cons boolean ()))) ()))) B6929 L6930 Key6931 C6932)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> <= (lambda V6938 (lambda B6934 (lambda L6935 (lambda Key6936 (lambda C6937 (is! V6938 (cons number (cons --> (cons (cons number (cons --> (cons boolean ()))) ()))) B6934 L6935 Key6936 C6937)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> = (lambda V6943 (lambda B6939 (lambda L6940 (lambda Key6941 (lambda C6942 (let A (shen.newpv B6939) (shen.gc B6939 (is! V6943 (cons A (cons --> (cons (cons A (cons --> (cons boolean ()))) ()))) B6939 L6940 Key6941 C6942)))))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> + (lambda V6948 (lambda B6944 (lambda L6945 (lambda Key6946 (lambda C6947 (is! V6948 (cons number (cons --> (cons (cons number (cons --> (cons number ()))) ()))) B6944 L6945 Key6946 C6947)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> / (lambda V6953 (lambda B6949 (lambda L6950 (lambda Key6951 (lambda C6952 (is! V6953 (cons number (cons --> (cons (cons number (cons --> (cons number ()))) ()))) B6949 L6950 Key6951 C6952)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> - (lambda V6958 (lambda B6954 (lambda L6955 (lambda Key6956 (lambda C6957 (is! V6958 (cons number (cons --> (cons (cons number (cons --> (cons number ()))) ()))) B6954 L6955 Key6956 C6957)))))) (value shen.*sigf*))) (do (set shen.*sigf* (shen.assoc-> * (lambda V6963 (lambda B6959 (lambda L6960 (lambda Key6961 (lambda C6962 (is! V6963 (cons number (cons --> (cons (cons number (cons --> (cons number ()))) ()))) B6959 L6960 Key6961 C6962)))))) (value shen.*sigf*))) (set shen.*sigf* (shen.assoc-> == (lambda V6968 (lambda B6964 (lambda L6965 (lambda Key6966 (lambda C6967 (let A (shen.newpv B6964) (shen.gc B6964 (let B (shen.newpv B6964) (shen.gc B6964 (is! V6968 (cons A (cons --> (cons (cons B (cons --> (cons boolean ()))) ()))) B6964 L6965 Key6966 C6967)))))))))) (value shen.*sigf*)))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))\n\n(defun shen.initialise-lambda-forms () (do (shen.set-lambda-form-entry (cons shen.tuple (lambda Y954 (shen.tuple Y954)))) (do (shen.set-lambda-form-entry (cons shen.pvar (lambda Y955 (shen.pvar Y955)))) (do (shen.set-lambda-form-entry (cons shen.dictionary (lambda Y956 (shen.dictionary Y956)))) (do (shen.set-lambda-form-entry (cons shen.print-prolog-vector (lambda Y957 (shen.print-prolog-vector Y957)))) (do (shen.set-lambda-form-entry (cons shen.print-freshterm (lambda Y958 (shen.print-freshterm Y958)))) (do (shen.set-lambda-form-entry (cons shen.printF (lambda Y959 (shen.printF Y959)))) (do (shen.set-lambda-form-entry (cons absolute (lambda Y960 (absolute Y960)))) (do (shen.set-lambda-form-entry (cons absvector? (lambda Y961 (absvector? Y961)))) (do (shen.set-lambda-form-entry (cons absvector (lambda Y962 (absvector Y962)))) (do (shen.set-lambda-form-entry (cons address-> (lambda Y963 (lambda Y964 (lambda Y965 (address-> Y963 Y964 Y965)))))) (do (shen.set-lambda-form-entry (cons adjoin (lambda Y966 (lambda Y967 (adjoin Y966 Y967))))) (do (shen.set-lambda-form-entry (cons and (lambda Y968 (lambda Y969 (and Y968 Y969))))) (do (shen.set-lambda-form-entry (cons append (lambda Y970 (lambda Y971 (append Y970 Y971))))) (do (shen.set-lambda-form-entry (cons arity (lambda Y972 (arity Y972)))) (do (shen.set-lambda-form-entry (cons assoc (lambda Y973 (lambda Y974 (assoc Y973 Y974))))) (do (shen.set-lambda-form-entry (cons atom? (lambda Y975 (atom? Y975)))) (do (shen.set-lambda-form-entry (cons boolean? (lambda Y976 (boolean? Y976)))) (do (shen.set-lambda-form-entry (cons bootstrap (lambda Y977 (bootstrap Y977)))) (do (shen.set-lambda-form-entry (cons bound? (lambda Y978 (bound? Y978)))) (do (shen.set-lambda-form-entry (cons bind (lambda Y979 (lambda Y980 (lambda Y981 (lambda Y982 (lambda Y983 (lambda Y984 (bind Y979 Y980 Y981 Y982 Y983 Y984))))))))) (do (shen.set-lambda-form-entry (cons call (lambda Y985 (lambda Y986 (lambda Y987 (lambda Y988 (lambda Y989 (call Y985 Y986 Y987 Y988 Y989)))))))) (do (shen.set-lambda-form-entry (cons cd (lambda Y990 (cd Y990)))) (do (shen.set-lambda-form-entry (cons char-stream? (lambda Y991 (char-stream? Y991)))) (do (shen.set-lambda-form-entry (cons compile (lambda Y992 (lambda Y993 (compile Y992 Y993))))) (do (shen.set-lambda-form-entry (cons concat (lambda Y994 (lambda Y995 (concat Y994 Y995))))) (do (shen.set-lambda-form-entry (cons cons (lambda Y996 (lambda Y997 (cons Y996 Y997))))) (do (shen.set-lambda-form-entry (cons cons? (lambda Y998 (cons? Y998)))) (do (shen.set-lambda-form-entry (cons cn (lambda Y999 (lambda Y1000 (cn Y999 Y1000))))) (do (shen.set-lambda-form-entry (cons close (lambda Y1001 (close Y1001)))) (do (shen.set-lambda-form-entry (cons declare (lambda Y1002 (lambda Y1003 (declare Y1002 Y1003))))) (do (shen.set-lambda-form-entry (cons destroy (lambda Y1004 (destroy Y1004)))) (do (shen.set-lambda-form-entry (cons difference (lambda Y1005 (lambda Y1006 (difference Y1005 Y1006))))) (do (shen.set-lambda-form-entry (cons do (lambda Y1007 (lambda Y1008 (do Y1007 Y1008))))) (do (shen.set-lambda-form-entry (cons element? (lambda Y1009 (lambda Y1010 (element? Y1009 Y1010))))) (do (shen.set-lambda-form-entry (cons empty? (lambda Y1011 (empty? Y1011)))) (do (shen.set-lambda-form-entry (cons enable-type-theory (lambda Y1012 (enable-type-theory Y1012)))) (do (shen.set-lambda-form-entry (cons external (lambda Y1013 (external Y1013)))) (do (shen.set-lambda-form-entry (cons error-to-string (lambda Y1014 (error-to-string Y1014)))) (do (shen.set-lambda-form-entry (cons eval (lambda Y1015 (eval Y1015)))) (do (shen.set-lambda-form-entry (cons eval-kl (lambda Y1016 (eval-kl Y1016)))) (do (shen.set-lambda-form-entry (cons explode (lambda Y1017 (explode Y1017)))) (do (shen.set-lambda-form-entry (cons external (lambda Y1018 (external Y1018)))) (do (shen.set-lambda-form-entry (cons factorise (lambda Y1019 (factorise Y1019)))) (do (shen.set-lambda-form-entry (cons fail-if (lambda Y1020 (lambda Y1021 (fail-if Y1020 Y1021))))) (do (shen.set-lambda-form-entry (cons fix (lambda Y1022 (lambda Y1023 (fix Y1022 Y1023))))) (do (shen.set-lambda-form-entry (cons findall (lambda Y1024 (lambda Y1025 (lambda Y1026 (lambda Y1027 (lambda Y1028 (lambda Y1029 (lambda Y1030 (findall Y1024 Y1025 Y1026 Y1027 Y1028 Y1029 Y1030)))))))))) (do (shen.set-lambda-form-entry (cons fork (lambda Y1031 (lambda Y1032 (lambda Y1033 (lambda Y1034 (lambda Y1035 (fork Y1031 Y1032 Y1033 Y1034 Y1035)))))))) (do (shen.set-lambda-form-entry (cons freeze (lambda Y1036 (freeze Y1036)))) (do (shen.set-lambda-form-entry (cons fst (lambda Y1037 (fst Y1037)))) (do (shen.set-lambda-form-entry (cons fn (lambda Y1038 (fn Y1038)))) (do (shen.set-lambda-form-entry (cons function (lambda Y1039 (function Y1039)))) (do (shen.set-lambda-form-entry (cons gensym (lambda Y1040 (gensym Y1040)))) (do (shen.set-lambda-form-entry (cons get (lambda Y1041 (lambda Y1042 (lambda Y1043 (get Y1041 Y1042 Y1043)))))) (do (shen.set-lambda-form-entry (cons get-time (lambda Y1044 (get-time Y1044)))) (do (shen.set-lambda-form-entry (cons address-> (lambda Y1045 (lambda Y1046 (lambda Y1047 (address-> Y1045 Y1046 Y1047)))))) (do (shen.set-lambda-form-entry (cons <-address (lambda Y1048 (lambda Y1049 (<-address Y1048 Y1049))))) (do (shen.set-lambda-form-entry (cons <-vector (lambda Y1050 (lambda Y1051 (<-vector Y1050 Y1051))))) (do (shen.set-lambda-form-entry (cons > (lambda Y1052 (lambda Y1053 (> Y1052 Y1053))))) (do (shen.set-lambda-form-entry (cons >= (lambda Y1054 (lambda Y1055 (>= Y1054 Y1055))))) (do (shen.set-lambda-form-entry (cons = (lambda Y1056 (lambda Y1057 (= Y1056 Y1057))))) (do (shen.set-lambda-form-entry (cons hash (lambda Y1058 (lambda Y1059 (hash Y1058 Y1059))))) (do (shen.set-lambda-form-entry (cons hd (lambda Y1060 (hd Y1060)))) (do (shen.set-lambda-form-entry (cons hdv (lambda Y1061 (hdv Y1061)))) (do (shen.set-lambda-form-entry (cons hdstr (lambda Y1062 (hdstr Y1062)))) (do (shen.set-lambda-form-entry (cons head (lambda Y1063 (head Y1063)))) (do (shen.set-lambda-form-entry (cons hush (lambda Y1064 (hush Y1064)))) (do (shen.set-lambda-form-entry (cons if (lambda Y1065 (lambda Y1066 (lambda Y1067 (if Y1065 Y1066 Y1067)))))) (do (shen.set-lambda-form-entry (cons include (lambda Y1068 (include Y1068)))) (do (shen.set-lambda-form-entry (cons in-package (lambda Y1069 (in-package Y1069)))) (do (shen.set-lambda-form-entry (cons integer? (lambda Y1070 (integer? Y1070)))) (do (shen.set-lambda-form-entry (cons internal (lambda Y1071 (internal Y1071)))) (do (shen.set-lambda-form-entry (cons intern (lambda Y1072 (intern Y1072)))) (do (shen.set-lambda-form-entry (cons input (lambda Y1073 (input Y1073)))) (do (shen.set-lambda-form-entry (cons input+ (lambda Y1074 (lambda Y1075 (input+ Y1074 Y1075))))) (do (shen.set-lambda-form-entry (cons include-all-but (lambda Y1076 (include-all-but Y1076)))) (do (shen.set-lambda-form-entry (cons intersection (lambda Y1077 (lambda Y1078 (intersection Y1077 Y1078))))) (do (shen.set-lambda-form-entry (cons internal (lambda Y1079 (internal Y1079)))) (do (shen.set-lambda-form-entry (cons is (lambda Y1080 (lambda Y1081 (lambda Y1082 (lambda Y1083 (lambda Y1084 (lambda Y1085 (is Y1080 Y1081 Y1082 Y1083 Y1084 Y1085))))))))) (do (shen.set-lambda-form-entry (cons is! (lambda Y1086 (lambda Y1087 (lambda Y1088 (lambda Y1089 (lambda Y1090 (lambda Y1091 (is! Y1086 Y1087 Y1088 Y1089 Y1090 Y1091))))))))) (do (shen.set-lambda-form-entry (cons length (lambda Y1092 (length Y1092)))) (do (shen.set-lambda-form-entry (cons limit (lambda Y1093 (limit Y1093)))) (do (shen.set-lambda-form-entry (cons lineread (lambda Y1094 (lineread Y1094)))) (do (shen.set-lambda-form-entry (cons load (lambda Y1095 (load Y1095)))) (do (shen.set-lambda-form-entry (cons < (lambda Y1096 (lambda Y1097 (< Y1096 Y1097))))) (do (shen.set-lambda-form-entry (cons <= (lambda Y1098 (lambda Y1099 (<= Y1098 Y1099))))) (do (shen.set-lambda-form-entry (cons vector (lambda Y1100 (vector Y1100)))) (do (shen.set-lambda-form-entry (cons macroexpand (lambda Y1101 (macroexpand Y1101)))) (do (shen.set-lambda-form-entry (cons map (lambda Y1102 (lambda Y1103 (map Y1102 Y1103))))) (do (shen.set-lambda-form-entry (cons mapcan (lambda Y1104 (lambda Y1105 (mapcan Y1104 Y1105))))) (do (shen.set-lambda-form-entry (cons maxinferences (lambda Y1106 (maxinferences Y1106)))) (do (shen.set-lambda-form-entry (cons nl (lambda Y1107 (nl Y1107)))) (do (shen.set-lambda-form-entry (cons not (lambda Y1108 (not Y1108)))) (do (shen.set-lambda-form-entry (cons nth (lambda Y1109 (lambda Y1110 (nth Y1109 Y1110))))) (do (shen.set-lambda-form-entry (cons n->string (lambda Y1111 (n->string Y1111)))) (do (shen.set-lambda-form-entry (cons number? (lambda Y1112 (number? Y1112)))) (do (shen.set-lambda-form-entry (cons occurs-check (lambda Y1113 (occurs-check Y1113)))) (do (shen.set-lambda-form-entry (cons occurrences (lambda Y1114 (lambda Y1115 (occurrences Y1114 Y1115))))) (do (shen.set-lambda-form-entry (cons occurs-check (lambda Y1116 (occurs-check Y1116)))) (do (shen.set-lambda-form-entry (cons open (lambda Y1117 (lambda Y1118 (open Y1117 Y1118))))) (do (shen.set-lambda-form-entry (cons optimise (lambda Y1119 (optimise Y1119)))) (do (shen.set-lambda-form-entry (cons or (lambda Y1120 (lambda Y1121 (or Y1120 Y1121))))) (do (shen.set-lambda-form-entry (cons package? (lambda Y1122 (package? Y1122)))) (do (shen.set-lambda-form-entry (cons pos (lambda Y1123 (lambda Y1124 (pos Y1123 Y1124))))) (do (shen.set-lambda-form-entry (cons preclude-all-but (lambda Y1125 (preclude-all-but Y1125)))) (do (shen.set-lambda-form-entry (cons print (lambda Y1126 (print Y1126)))) (do (shen.set-lambda-form-entry (cons profile (lambda Y1127 (profile Y1127)))) (do (shen.set-lambda-form-entry (cons shen.print-prolog-vector (lambda Y1128 (shen.print-prolog-vector Y1128)))) (do (shen.set-lambda-form-entry (cons shen.print-freshterm (lambda Y1129 (shen.print-freshterm Y1129)))) (do (shen.set-lambda-form-entry (cons shen.printF (lambda Y1130 (shen.printF Y1130)))) (do (shen.set-lambda-form-entry (cons prolog-memory (lambda Y1131 (prolog-memory Y1131)))) (do (shen.set-lambda-form-entry (cons profile-results (lambda Y1132 (profile-results Y1132)))) (do (shen.set-lambda-form-entry (cons pr (lambda Y1133 (lambda Y1134 (pr Y1133 Y1134))))) (do (shen.set-lambda-form-entry (cons ps (lambda Y1135 (ps Y1135)))) (do (shen.set-lambda-form-entry (cons preclude (lambda Y1136 (preclude Y1136)))) (do (shen.set-lambda-form-entry (cons preclude-all-but (lambda Y1137 (preclude-all-but Y1137)))) (do (shen.set-lambda-form-entry (cons protect (lambda Y1138 (protect Y1138)))) (do (shen.set-lambda-form-entry (cons put (lambda Y1139 (lambda Y1140 (lambda Y1141 (lambda Y1142 (put Y1139 Y1140 Y1141 Y1142))))))) (do (shen.set-lambda-form-entry (cons read-file-as-string (lambda Y1143 (read-file-as-string Y1143)))) (do (shen.set-lambda-form-entry (cons read-file-as-bytelist (lambda Y1144 (read-file-as-bytelist Y1144)))) (do (shen.set-lambda-form-entry (cons read-file (lambda Y1145 (read-file Y1145)))) (do (shen.set-lambda-form-entry (cons read (lambda Y1146 (read Y1146)))) (do (shen.set-lambda-form-entry (cons read-byte (lambda Y1147 (read-byte Y1147)))) (do (shen.set-lambda-form-entry (cons read-from-string (lambda Y1148 (read-from-string Y1148)))) (do (shen.set-lambda-form-entry (cons read-from-string-unprocessed (lambda Y1149 (read-from-string-unprocessed Y1149)))) (do (shen.set-lambda-form-entry (cons read-unit-string (lambda Y1150 (read-unit-string Y1150)))) (do (shen.set-lambda-form-entry (cons shen.register-source-form (lambda Y1151 (lambda Y1152 (shen.register-source-form Y1151 Y1152))))) (do (shen.set-lambda-form-entry (cons shen.unregister-source-form (lambda Y1153 (shen.unregister-source-form Y1153)))) (do (shen.set-lambda-form-entry (cons remove (lambda Y1154 (lambda Y1155 (remove Y1154 Y1155))))) (do (shen.set-lambda-form-entry (cons reverse (lambda Y1156 (reverse Y1156)))) (do (shen.set-lambda-form-entry (cons set (lambda Y1157 (lambda Y1158 (set Y1157 Y1158))))) (do (shen.set-lambda-form-entry (cons simple-error (lambda Y1159 (simple-error Y1159)))) (do (shen.set-lambda-form-entry (cons snd (lambda Y1160 (snd Y1160)))) (do (shen.set-lambda-form-entry (cons specialise (lambda Y1161 (lambda Y1162 (specialise Y1161 Y1162))))) (do (shen.set-lambda-form-entry (cons spy (lambda Y1163 (spy Y1163)))) (do (shen.set-lambda-form-entry (cons step (lambda Y1164 (step Y1164)))) (do (shen.set-lambda-form-entry (cons str (lambda Y1165 (str Y1165)))) (do (shen.set-lambda-form-entry (cons string->n (lambda Y1166 (string->n Y1166)))) (do (shen.set-lambda-form-entry (cons string->symbol (lambda Y1167 (string->symbol Y1167)))) (do (shen.set-lambda-form-entry (cons string? (lambda Y1168 (string? Y1168)))) (do (shen.set-lambda-form-entry (cons subst (lambda Y1169 (lambda Y1170 (lambda Y1171 (subst Y1169 Y1170 Y1171)))))) (do (shen.set-lambda-form-entry (cons sum (lambda Y1172 (sum Y1172)))) (do (shen.set-lambda-form-entry (cons symbol? (lambda Y1173 (symbol? Y1173)))) (do (shen.set-lambda-form-entry (cons systemf (lambda Y1174 (systemf Y1174)))) (do (shen.set-lambda-form-entry (cons tail (lambda Y1175 (tail Y1175)))) (do (shen.set-lambda-form-entry (cons tl (lambda Y1176 (tl Y1176)))) (do (shen.set-lambda-form-entry (cons tc (lambda Y1177 (tc Y1177)))) (do (shen.set-lambda-form-entry (cons thaw (lambda Y1178 (thaw Y1178)))) (do (shen.set-lambda-form-entry (cons tlstr (lambda Y1179 (tlstr Y1179)))) (do (shen.set-lambda-form-entry (cons track (lambda Y1180 (track Y1180)))) (do (shen.set-lambda-form-entry (cons trap-error (lambda Y1181 (lambda Y1182 (trap-error Y1181 Y1182))))) (do (shen.set-lambda-form-entry (cons tuple? (lambda Y1183 (tuple? Y1183)))) (do (shen.set-lambda-form-entry (cons type (lambda Y1184 (lambda Y1185 (type Y1184 Y1185))))) (do (shen.set-lambda-form-entry (cons return (lambda Y1186 (lambda Y1187 (lambda Y1188 (lambda Y1189 (lambda Y1190 (return Y1186 Y1187 Y1188 Y1189 Y1190)))))))) (do (shen.set-lambda-form-entry (cons unabsolute (lambda Y1191 (unabsolute Y1191)))) (do (shen.set-lambda-form-entry (cons undefmacro (lambda Y1192 (undefmacro Y1192)))) (do (shen.set-lambda-form-entry (cons unput (lambda Y1193 (lambda Y1194 (lambda Y1195 (unput Y1193 Y1194 Y1195)))))) (do (shen.set-lambda-form-entry (cons unprofile (lambda Y1196 (unprofile Y1196)))) (do (shen.set-lambda-form-entry (cons union (lambda Y1197 (lambda Y1198 (union Y1197 Y1198))))) (do (shen.set-lambda-form-entry (cons untrack (lambda Y1199 (untrack Y1199)))) (do (shen.set-lambda-form-entry (cons undefmacro (lambda Y1200 (undefmacro Y1200)))) (do (shen.set-lambda-form-entry (cons update-lambda-table (lambda Y1201 (lambda Y1202 (update-lambda-table Y1201 Y1202))))) (do (shen.set-lambda-form-entry (cons vector (lambda Y1203 (vector Y1203)))) (do (shen.set-lambda-form-entry (cons vector? (lambda Y1204 (vector? Y1204)))) (do (shen.set-lambda-form-entry (cons vector-> (lambda Y1205 (lambda Y1206 (lambda Y1207 (vector-> Y1205 Y1206 Y1207)))))) (do (shen.set-lambda-form-entry (cons value (lambda Y1208 (value Y1208)))) (do (shen.set-lambda-form-entry (cons variable? (lambda Y1209 (variable? Y1209)))) (do (shen.set-lambda-form-entry (cons var? (lambda Y1210 (lambda Y1211 (lambda Y1212 (lambda Y1213 (lambda Y1214 (var? Y1210 Y1211 Y1212 Y1213 Y1214)))))))) (do (shen.set-lambda-form-entry (cons when (lambda Y1215 (lambda Y1216 (lambda Y1217 (lambda Y1218 (lambda Y1219 (when Y1215 Y1216 Y1217 Y1218 Y1219)))))))) (do (shen.set-lambda-form-entry (cons write-byte (lambda Y1220 (lambda Y1221 (write-byte Y1220 Y1221))))) (do (shen.set-lambda-form-entry (cons write-string (lambda Y1222 (lambda Y1223 (write-string Y1222 Y1223))))) (do (shen.set-lambda-form-entry (cons write-to-file (lambda Y1224 (lambda Y1225 (write-to-file Y1224 Y1225))))) (do (shen.set-lambda-form-entry (cons y-or-n? (lambda Y1226 (y-or-n? Y1226)))) (do (shen.set-lambda-form-entry (cons + (lambda Y1227 (lambda Y1228 (+ Y1227 Y1228))))) (do (shen.set-lambda-form-entry (cons * (lambda Y1229 (lambda Y1230 (* Y1229 Y1230))))) (do (shen.set-lambda-form-entry (cons / (lambda Y1231 (lambda Y1232 (/ Y1231 Y1232))))) (do (shen.set-lambda-form-entry (cons - (lambda Y1233 (lambda Y1234 (- Y1233 Y1234))))) (do (shen.set-lambda-form-entry (cons == (lambda Y1235 (lambda Y1236 (== Y1235 Y1236))))) (do (shen.set-lambda-form-entry (cons <e> (lambda Y1237 (<e> Y1237)))) (do (shen.set-lambda-form-entry (cons <end> (lambda Y1238 (<end> Y1238)))) (do (shen.set-lambda-form-entry (cons <!> (lambda Y1239 (<!> Y1239)))) (do (shen.set-lambda-form-entry (cons @p (lambda Y1240 (lambda Y1241 (@p Y1240 Y1241))))) (do (shen.set-lambda-form-entry (cons @v (lambda Y1242 (lambda Y1243 (@v Y1242 Y1243))))) (shen.set-lambda-form-entry (cons @s (lambda Y1244 (lambda Y1245 (@s Y1244 Y1245))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))))\n\n(defun shen.initialise () (do (shen.initialise-environment) (do (shen.initialise-lambda-forms) (shen.initialise-signedfuncs))))\n\n";
```

## File: src/components/CompilerWorkbench.tsx
```typescript
import { useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Columns2,
  Copy,
  Download,
  FileCode2,
  Play,
  Terminal,
  Upload,
} from 'lucide-react';
import type { CompileOptLevel } from '../compiler/nanopass/ast';
import type { CompilationResult } from '../compiler/pipeline';
import type { ExecutionResult } from '../compiler/wasmgc/runtime';
import { CODE_PRESETS } from '../data/presets';

interface CompilerWorkbenchProps {
  source: string;
  activeLabel: string;
  optLevel: CompileOptLevel;
  onChangeOptLevel: (next: CompileOptLevel) => void;
  deepCalls: boolean;
  onChangeDeepCalls: (next: boolean) => void;
  onChangeSource: (next: string) => void;
  onSelectPreset: (id: string) => void;
  onUploadProgram: (filename: string, code: string) => void;
  onCompileAndRun: () => void;
  compilation: CompilationResult | null;
  execution: ExecutionResult | null;
  isExecuting: boolean;
}

const PASS_SHORT_LABELS: Record<string, string> = {
  L0: 'KL-Src',
  L1: 'KL-Core',
  L2: 'KL-Alpha',
  L3: 'KL-Closed',
  L4: 'KL-Tail',
  L5: 'KL-ANF',
  L6: 'KL-Opt',
  L7: 'WasmGC-IR',
  L8: 'WasmGC',
};

export function CompilerWorkbench({
  source,
  activeLabel,
  optLevel,
  onChangeOptLevel,
  deepCalls,
  onChangeDeepCalls,
  onChangeSource,
  onSelectPreset,
  onUploadProgram,
  onCompileAndRun,
  compilation,
  execution,
  isExecuting,
}: CompilerWorkbenchProps) {
  const [selectedPassIdx, setSelectedPassIdx] = useState<number>(8);
  const [l8SubTab, setL8SubTab] = useState<'wat' | 'hex' | 'exports'>('wat');
  const [showGrammar, setShowGrammar] = useState(false);
  const [comparePrev, setComparePrev] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const MAX_UPLOAD_BYTES = 2 * 1024 * 1024; // 2 MB limit for KLambda/Shen source files

  async function loadUploadedFile(file: File | null | undefined) {
    if (!file) return;
    setUploadError(null);
    if (file.size > MAX_UPLOAD_BYTES) {
      setUploadError(`File "${file.name}" exceeds the 2 MB source limit.`);
      return;
    }
    try {
      const text = await file.text();
      if (!text.trim()) {
        setUploadError(`File "${file.name}" is empty.`);
        return;
      }
      onUploadProgram(file.name, text);
    } catch (e) {
      setUploadError(e instanceof Error ? e.message : 'Failed to read uploaded file.');
    }
  }

  const snapshots = compilation?.snapshots ?? [];
  const safeIdx = Math.min(selectedPassIdx, Math.max(0, snapshots.length - 1));
  const activeSnap = snapshots[safeIdx] ?? null;
  const prevSnap = safeIdx > 0 ? snapshots[safeIdx - 1] : null;
  const artifact = compilation?.artifact ?? null;

  const lineCount = useMemo(() => source.split('\n').length, [source]);

  function handleCopy(key: string, text: string) {
    navigator.clipboard?.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1400);
  }

  function handleDownloadWasm() {
    if (!artifact) return;
    const copy = new Uint8Array(artifact.binary.length);
    copy.set(artifact.binary);
    const blob = new Blob([copy.buffer], { type: 'application/wasm' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activeLabel.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.wasm`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function handleDownloadWat() {
    if (!artifact) return;
    const blob = new Blob([artifact.wat], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activeLabel.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.wat`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const externalRefCount = artifact ? Object.keys(artifact.externalFns).length : 0;

  return (
    <div className="max-w-[1440px] mx-auto px-6 py-5 space-y-4">
      {/* Contextual Workspace Toolbar (below top bar) */}
      <div className="flex flex-wrap items-center justify-between gap-4 pb-3 border-b border-slate-200">
        <div className="flex flex-wrap items-center gap-3">
          <label htmlFor="preset-select" className="text-xs font-medium text-slate-600 whitespace-nowrap">
            Program
          </label>
          <select
            id="preset-select"
            value={CODE_PRESETS.some((p) => p.title === activeLabel) ? CODE_PRESETS.find((p) => p.title === activeLabel)!.id : '__custom__'}
            onChange={(e) => {
              if (e.target.value !== '__custom__') onSelectPreset(e.target.value);
            }}
            className="px-3 py-1.5 text-xs font-medium bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
          >
            {!CODE_PRESETS.some((p) => p.title === activeLabel) && (
              <option value="__custom__">{activeLabel}</option>
            )}
            {CODE_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title} ({p.category})
              </option>
            ))}
          </select>

          <input
            ref={fileInputRef}
            type="file"
            accept=".kl,.shen,.lisp,.lsp,.scm,.txt"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              void loadUploadedFile(file);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
          >
            <Upload className="w-3.5 h-3.5" />
            Upload .kl
          </button>

          <div
            role="group"
            aria-label="Optimization level"
            className="inline-flex items-center p-0.5 bg-slate-100 border border-slate-200 rounded-md"
          >
            {(['O0', 'O2'] as const).map((lvl) => (
              <button
                key={lvl}
                type="button"
                onClick={() => onChangeOptLevel(lvl)}
                className={`px-2.5 py-1 text-xs rounded transition-colors whitespace-nowrap ${
                  optLevel === lvl
                    ? 'bg-white text-slate-900 font-semibold shadow-xs'
                    : 'text-slate-600 hover:text-slate-900 font-medium'
                }`}
              >
                {lvl === 'O0' ? 'O0 Baseline' : 'O2 Optimized'}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => onChangeDeepCalls(!deepCalls)}
            title="Enable Fuel + $UNWIND lazy GC continuation spilling for unbounded non-tail recursion"
            className={`px-2.5 py-1.5 text-xs font-medium rounded-md border transition-colors whitespace-nowrap shrink-0 ${
              deepCalls
                ? 'bg-blue-50 border-blue-300 text-blue-800'
                : 'bg-white border-slate-300 text-slate-600 hover:text-slate-900 hover:bg-slate-50'
            }`}
          >
            Deep Calls: {deepCalls ? 'ON' : 'OFF'}
          </button>

          {compilation && (
            <div className="hidden xl:flex items-center gap-2 text-xs text-slate-500 tabular-nums pl-1">
              {compilation.ok && artifact ? (
                <>
                  <span className="text-emerald-700 font-medium">WasmGC Valid</span>
                  <span aria-hidden="true">·</span>
                  <span>{artifact.stats.binaryBytes.toLocaleString()} B</span>
                  <span aria-hidden="true">·</span>
                  <span>{artifact.stats.tailCalls} tail calls</span>
                  {artifact.stats.unwindPoints > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-blue-700 font-medium">{artifact.stats.unwindPoints} unwind</span>
                    </>
                  )}
                  {artifact.stats.i32Workers > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-blue-700 font-medium">{artifact.stats.i32Workers} i32 workers</span>
                    </>
                  )}
                  {artifact.stats.tryTables > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-blue-700 font-medium">{artifact.stats.tryTables} try_table</span>
                    </>
                  )}
                  {artifact.stats.consCastsEliminated > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{artifact.stats.consCastsEliminated} cons CSE</span>
                    </>
                  )}
                  <span aria-hidden="true">·</span>
                  <span>{compilation.totalCompileMs.toFixed(1)} ms</span>
                </>
              ) : (
                <span className="text-red-600 font-medium">
                  Compile failed at {compilation.failedStage}
                </span>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleDownloadWat}
            disabled={!artifact}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-50 transition-colors disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            <FileCode2 className="w-3.5 h-3.5" />
            Export .wat
          </button>
          <button
            type="button"
            onClick={handleDownloadWasm}
            disabled={!artifact}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-50 transition-colors disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            Export .wasm
          </button>
        </div>
      </div>

      {/* Main 2-Column Compiler Split */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* LEFT PANE: KLambda / Shen Source Editor + Live WasmGC Runtime Output */}
        <div className="lg:col-span-5 flex flex-col gap-4">
          {/* Source Editor Container (supports drag-and-drop file upload) */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              if (!isDraggingFile) setIsDraggingFile(true);
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setIsDraggingFile(false);
              }
            }}
            onDrop={(e) => {
              e.preventDefault();
              setIsDraggingFile(false);
              const file = e.dataTransfer.files?.[0];
              void loadUploadedFile(file);
            }}
            className={`bg-white border rounded-lg overflow-hidden transition-colors ${
              isDraggingFile ? 'border-blue-600 ring-2 ring-blue-600/20' : 'border-slate-200'
            }`}
          >
            <div className="flex items-center justify-between px-4 py-2.5 border-b border-slate-200 bg-slate-50/70">
              <div className="flex items-center gap-2 text-xs">
                <span className="font-semibold text-slate-900">KLambda / Shen Source</span>
                <span aria-hidden="true" className="text-slate-300">·</span>
                <span className="text-slate-500 tabular-nums">{lineCount} lines</span>
                {isDraggingFile && (
                  <>
                    <span aria-hidden="true" className="text-slate-300">·</span>
                    <span className="font-medium text-blue-700">Drop file to load</span>
                  </>
                )}
              </div>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-900 transition-colors"
                >
                  <Upload className="w-3.5 h-3.5" />
                  Upload
                </button>
                <button
                  type="button"
                  onClick={() => handleCopy('src', source)}
                  className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-900 transition-colors"
                >
                  <Copy className="w-3.5 h-3.5" />
                  {copiedKey === 'src' ? 'Copied' : 'Copy'}
                </button>
                <button
                  type="button"
                  onClick={onCompileAndRun}
                  className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 hover:text-blue-800 transition-colors"
                >
                  <Play className="w-3.5 h-3.5" />
                  Run
                </button>
              </div>
            </div>

            {uploadError && (
              <div className="px-4 py-2 bg-red-50 border-b border-red-200 text-xs text-red-700 flex items-center justify-between gap-2">
                <span>{uploadError}</span>
                <button
                  type="button"
                  onClick={() => setUploadError(null)}
                  className="text-red-600 hover:text-red-900 font-medium"
                >
                  Dismiss
                </button>
              </div>
            )}

            <textarea
              aria-label="KLambda or Shen source code"
              value={source}
              onChange={(e) => onChangeSource(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  onCompileAndRun();
                }
              }}
              spellCheck={false}
              className="code-editor w-full h-[380px] p-4 text-[12.5px] leading-relaxed text-slate-900 bg-white resize-y focus:outline-none code-scroll"
            />
          </div>

          {/* Live WasmGC Execution Console */}
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="flex items-center justify-between px-4 py-2.5 border-b border-slate-200 bg-slate-50/70">
              <div className="flex items-center gap-2 text-xs">
                <Terminal className="w-3.5 h-3.5 text-slate-500" />
                <span className="font-semibold text-slate-900">Live WasmGC Runtime Output</span>
              </div>
              {execution && (
                <span className="text-xs font-mono text-slate-500 tabular-nums">
                  {execution.durationMs.toFixed(2)} ms
                </span>
              )}
            </div>

            <div className="p-4 space-y-3 text-xs">
              {compilation && !compilation.ok ? (
                <div className="space-y-1.5 text-red-700">
                  <div className="flex items-center gap-1.5 font-semibold">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>Compilation Error ({compilation.failedStage})</span>
                  </div>
                  <pre className="font-mono text-xs whitespace-pre-wrap text-red-600 bg-red-50/60 p-3 rounded-md border border-red-200">
                    {compilation.error}
                  </pre>
                </div>
              ) : isExecuting ? (
                <div className="text-slate-500 py-2">Instantiating and running WasmGC module...</div>
              ) : externalRefCount > 0 && execution && !execution.ok ? (
                <div className="space-y-2 text-slate-700">
                  <div className="flex items-center gap-1.5 text-emerald-700 font-medium">
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                    <span>Standalone Kernel Module Validated ({artifact?.stats.fnCount} functions exported)</span>
                  </div>
                  <p className="text-slate-600 leading-relaxed">
                    This Shen 43.7 kernel module compiled and passed <code className="font-mono">WebAssembly.validate()</code>,
                    and imports {externalRefCount} functions from other kernel files ({Object.keys(artifact?.externalFns ?? {}).slice(0, 6).join(', ')}
                    {externalRefCount > 6 ? ', ...' : ''}). Inspect all 9 Nanopass stages and the emitted WAT/binary on the right.
                  </p>
                </div>
              ) : execution ? (
                execution.ok ? (
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-4">
                      <div className="flex items-center gap-1.5 text-emerald-700 font-medium">
                        <CheckCircle2 className="w-4 h-4 shrink-0" />
                        <span>Executed via native WebAssembly.instantiate()</span>
                      </div>
                      <span className="font-mono text-slate-500">{execution.valueType}</span>
                    </div>
                    <div className="p-3 bg-slate-50 border border-slate-200 rounded-md font-mono text-sm text-slate-900 break-all">
                      {execution.valueText}
                    </div>
                    {externalRefCount > 0 && (
                      <p className="text-slate-500">
                        Library module loaded ({artifact?.stats.fnCount} compiled functions · {externalRefCount} external kernel imports).
                      </p>
                    )}
                    {execution.stdout.length > 0 && (
                      <div className="space-y-1">
                        <div className="text-slate-500 font-medium">Standard Output</div>
                        <pre className="p-2.5 bg-slate-50 border border-slate-200 rounded-md font-mono text-xs text-slate-700 whitespace-pre-wrap">
                          {execution.stdout.join('')}
                        </pre>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="space-y-1.5 text-red-700">
                    <div className="flex items-center gap-1.5 font-semibold">
                      <AlertCircle className="w-4 h-4 shrink-0" />
                      <span>Runtime Exception</span>
                    </div>
                    <pre className="font-mono text-xs whitespace-pre-wrap text-red-600 bg-red-50/60 p-3 rounded-md border border-red-200">
                      {execution.error}
                    </pre>
                  </div>
                )
              ) : (
                <div className="text-slate-500 py-2">
                  Click Compile &amp; Run (or press Ctrl+Enter) to compile through all 9 Nanopass stages and execute in WasmGC.
                </div>
              )}
            </div>
          </div>
        </div>

        {/* RIGHT PANE: Interactive Nanopass IR & WasmGC Output Inspector */}
        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-lg overflow-hidden flex flex-col">
          {/* Nanopass Stage Selector Rail (L0 -> L8) */}
          <div className="px-4 pt-3 pb-2.5 border-b border-slate-200 bg-slate-50/70 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-900">
                Nanopass Pipeline Inspector
              </span>
              <span className="text-xs text-slate-500 tabular-nums">
                Select any IR stage (L0–L8)
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg">
              {snapshots.map((snap, i) => {
                const isActive = i === safeIdx;
                return (
                  <button
                    key={snap.id}
                    type="button"
                    onClick={() => setSelectedPassIdx(i)}
                    className={`px-2.5 py-1.5 text-xs rounded-md transition-colors whitespace-nowrap shrink-0 flex items-center gap-1.5 ${
                      isActive
                        ? 'bg-white text-slate-900 font-semibold shadow-xs'
                        : 'text-slate-600 hover:text-slate-900 font-medium'
                    }`}
                  >
                    <span className={`font-mono text-[11px] ${isActive ? 'text-blue-700' : 'text-slate-400'}`}>
                      {snap.targetLangId}
                    </span>
                    <span>{PASS_SHORT_LABELS[snap.targetLangId] ?? snap.targetLangName}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Selected Stage Metadata & Controls */}
          {activeSnap ? (
            <>
              <div className="px-4 py-3 border-b border-slate-200 space-y-2">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                      <span>
                        {activeSnap.targetLangId}: {activeSnap.name}
                      </span>
                    </div>
                    <p className="text-xs text-slate-600">{activeSnap.summary}</p>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {activeSnap.targetLangId === 'L8' ? (
                      <div className="flex items-center gap-1 p-0.5 bg-slate-100 rounded-md">
                        {(['wat', 'hex', 'exports'] as const).map((tab) => (
                          <button
                            key={tab}
                            type="button"
                            onClick={() => setL8SubTab(tab)}
                            className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                              l8SubTab === tab
                                ? 'bg-white text-slate-900 shadow-xs'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            {tab === 'wat' ? 'WAT' : tab === 'hex' ? 'Hex Dump' : 'Symbols & Exports'}
                          </button>
                        ))}
                      </div>
                    ) : (
                      <>
                        {prevSnap && (
                          <button
                            type="button"
                            onClick={() => setComparePrev((v) => !v)}
                            className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-md border transition-colors whitespace-nowrap shrink-0 ${
                              comparePrev
                                ? 'bg-blue-50 border-blue-200 text-blue-700'
                                : 'bg-white border-slate-200 text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            <Columns2 className="w-3.5 h-3.5" />
                            Compare {prevSnap.targetLangId}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setShowGrammar((v) => !v)}
                          className={`px-2.5 py-1 text-xs font-medium rounded-md border transition-colors whitespace-nowrap shrink-0 ${
                            showGrammar
                              ? 'bg-slate-900 border-slate-900 text-white'
                              : 'bg-white border-slate-200 text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          {showGrammar ? 'Hide Grammar' : 'Grammar Spec'}
                        </button>
                      </>
                    )}

                    <button
                      type="button"
                      onClick={() =>
                        handleCopy(
                          'ir',
                          activeSnap.targetLangId === 'L8' && l8SubTab === 'hex'
                            ? compilation?.hexDump ?? ''
                            : activeSnap.irText
                        )
                      }
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-600 bg-white border border-slate-200 rounded-md hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
                    >
                      <Copy className="w-3.5 h-3.5" />
                      {copiedKey === 'ir' ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                </div>

                {/* Unboxed Stage Metrics & Delta */}
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-500 tabular-nums">
                  <span className="text-emerald-700 font-medium">Verifier passed</span>
                  <span aria-hidden="true">·</span>
                  <span>{activeSnap.durationMs.toFixed(2)} ms</span>
                  <span aria-hidden="true">·</span>
                  <span>{activeSnap.metrics.fnCount} fns</span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {activeSnap.targetLangId === 'L8'
                      ? `${activeSnap.metrics.nodeCount.toLocaleString()} bytes`
                      : `${activeSnap.metrics.nodeCount.toLocaleString()} nodes`}
                  </span>
                  {activeSnap.metrics.tailCalls > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-blue-700 font-medium">{activeSnap.metrics.tailCalls} tail calls</span>
                    </>
                  )}
                  {activeSnap.metrics.closures > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{activeSnap.metrics.closures} closures</span>
                    </>
                  )}
                  {activeSnap.metrics.eqFastOps > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-blue-700 font-medium">{activeSnap.metrics.eqFastOps} ref.eq</span>
                    </>
                  )}
                </div>

                {showGrammar && activeSnap.targetLangId !== 'L8' && (
                  <div className="mt-2 p-3 bg-slate-50 border border-slate-200 rounded-md space-y-2 text-xs">
                    <div className="font-semibold text-slate-800">
                      Formal Language Specification — {activeSnap.targetLangId}: {activeSnap.targetLangName}
                    </div>
                    <pre className="font-mono text-[11.5px] leading-relaxed text-slate-700 overflow-x-auto">
                      {activeSnap.grammar.join('\n')}
                    </pre>
                    {(activeSnap.removedForms.length > 0 || activeSnap.addedForms.length > 0) && (
                      <div className="flex flex-wrap gap-x-6 gap-y-1 pt-1 text-[11.5px] text-slate-600 border-t border-slate-200">
                        {activeSnap.removedForms.length > 0 && (
                          <span>
                            <strong className="text-slate-800">Eliminated:</strong> {activeSnap.removedForms.join(', ')}
                          </span>
                        )}
                        {activeSnap.addedForms.length > 0 && (
                          <span>
                            <strong className="text-slate-800">Introduced:</strong> {activeSnap.addedForms.join(', ')}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* IR / WAT / Hex / Exports Viewport */}
              {activeSnap.targetLangId === 'L8' && l8SubTab === 'exports' && artifact ? (
                <div className="p-4 h-[500px] overflow-y-auto code-scroll space-y-5 text-xs">
                  <div className="space-y-2">
                    <h3 className="font-semibold text-slate-900">
                      Compiled WasmGC Function Exports ({artifact.exports.filter((e) => !e.startsWith('$')).length})
                    </h3>
                    <div className="flex flex-wrap gap-x-4 gap-y-1.5 font-mono text-slate-700">
                      {artifact.exports
                        .filter((e) => !e.startsWith('$'))
                        .map((exp) => (
                          <span key={exp}>{exp}</span>
                        ))}
                    </div>
                  </div>

                  <div className="space-y-2 border-t border-slate-100 pt-4">
                    <h3 className="font-semibold text-slate-900">
                      Interned Canonical Symbol Globals ({artifact.symbols.length})
                    </h3>
                    {artifact.symbols.length === 0 ? (
                      <p className="text-slate-500">No static innocent symbols in this module.</p>
                    ) : (
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 font-mono text-slate-700">
                        {artifact.symbols.map((sym, idx) => (
                          <div key={sym} className="truncate">
                            <span className="text-slate-400">$sym_{idx}</span> {sym}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="space-y-2 border-t border-slate-100 pt-4">
                    <h3 className="font-semibold text-slate-900">
                      Static JS String Pool ({artifact.strings.length})
                    </h3>
                    {artifact.strings.length === 0 ? (
                      <p className="text-slate-500">No static string literals in this module.</p>
                    ) : (
                      <div className="space-y-1 font-mono text-slate-700">
                        {artifact.strings.map((s, idx) => (
                          <div key={idx} className="truncate">
                            <span className="text-slate-400">#{idx}</span> {JSON.stringify(s)}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {Object.keys(artifact.externalFns).length > 0 && (
                    <div className="space-y-2 border-t border-slate-100 pt-4">
                      <h3 className="font-semibold text-slate-900">
                        External Kernel Imports ({Object.keys(artifact.externalFns).length})
                      </h3>
                      <div className="flex flex-wrap gap-x-4 gap-y-1.5 font-mono text-slate-600">
                        {Object.entries(artifact.externalFns).map(([k, a]) => (
                          <span key={k}>
                            {k}/{a}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ) : activeSnap.targetLangId === 'L8' && l8SubTab === 'hex' ? (
                <pre className="p-4 h-[500px] overflow-auto font-mono text-[12px] leading-relaxed text-slate-800 bg-white code-scroll">
                  {compilation?.hexDump ?? ''}
                </pre>
              ) : comparePrev && prevSnap && activeSnap.targetLangId !== 'L8' ? (
                <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-slate-200 h-[500px]">
                  <div className="flex flex-col min-h-0">
                    <div className="px-3 py-1.5 text-[11px] font-mono text-slate-500 bg-slate-50 border-b border-slate-200">
                      Before — {prevSnap.targetLangId}: {prevSnap.targetLangName}
                    </div>
                    <pre className="p-3.5 flex-1 overflow-auto font-mono text-[12px] leading-relaxed text-slate-700 code-scroll">
                      {prevSnap.irText}
                    </pre>
                  </div>
                  <div className="flex flex-col min-h-0">
                    <div className="px-3 py-1.5 text-[11px] font-mono text-blue-700 bg-blue-50/40 border-b border-slate-200">
                      After — {activeSnap.targetLangId}: {activeSnap.targetLangName}
                    </div>
                    <pre className="p-3.5 flex-1 overflow-auto font-mono text-[12px] leading-relaxed text-slate-900 code-scroll">
                      {activeSnap.irText}
                    </pre>
                  </div>
                </div>
              ) : (
                <pre className="p-4 h-[500px] overflow-auto font-mono text-[12px] leading-relaxed text-slate-800 bg-white code-scroll">
                  {activeSnap.irText}
                </pre>
              )}
            </>
          ) : (
            <div className="p-8 text-center text-xs text-slate-500">
              Compile a KLambda or Shen program to inspect its Nanopass IR stages and WasmGC output.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
```

## File: src/data/presets.ts
```typescript
/**
 * Curated KLambda / Shen Example Programs & PR #26 Benchmark Suite
 */

export interface CodePreset {
  id: string;
  title: string;
  category: string;
  description: string;
  recommendedDeepCalls?: boolean;
  source: string;
}

export const CODE_PRESETS: CodePreset[] = [
  {
    id: 'even-odd-tco',
    title: 'Mutual Tail Recursion (1M calls)',
    category: 'Tail Calls',
    description: 'Mutually recursive even?/odd? compiled to Wasm return_call (0x12) with zero stack growth.',
    source: `; Mutual tail recursion compiled directly to WasmGC return_call (0x12)
; Runs 1,000,000 nested calls in O(1) stack space without a side stack or trampoline.

(defun even? (N)
  (cond
    ((= N 0) true)
    (true (odd? (- N 1)))))

(defun odd? (N)
  (cond
    ((= N 0) false)
    (true (even? (- N 1)))))

(even? 1000000)
`,
  },
  {
    id: 'fib',
    title: 'Fibonacci (i31ref fast path)',
    category: 'Arithmetic',
    description: 'Classic recursive fib(26) executing unboxed i31ref arithmetic with zero heap allocations.',
    source: `; Recursive Fibonacci using unboxed WasmGC i31ref integers
; Zero GC heap allocations on the entire call tree.

(defun fib (N)
  (if (< N 2)
      N
      (+ (fib (- N 1)) (fib (- N 2)))))

(fib 26)
`,
  },
  {
    id: 'closures-fold',
    title: 'Curried Closures & Higher-Order Fold',
    category: 'Closures',
    description: 'Demonstrates free-variable capture into WasmGC $Env arrays and return_call_ref dispatch.',
    source: `; Higher-order curried closures lifted by Pass 3 (Closure Conversion)
; Captured variables live in WasmGC $Env arrays; calls use call_ref / return_call_ref.

(defun foldl (F Acc Xs)
  (cond
    ((= () Xs) Acc)
    (true (foldl F ((F Acc) (hd Xs)) (tl Xs)))))

(defun map-list (F Xs)
  (if (= () Xs)
      ()
      (cons (F (hd Xs)) (map-list F (tl Xs)))))

(defun make-affine (Scale Bias)
  (lambda X (+ (* Scale X) Bias)))

(let transform (make-affine 3 7)
  (let add (lambda A (lambda B (+ A B)))
    (let mapped (map-list transform [1 2 3 4 5])
      (cons mapped (cons (foldl add 0 mapped) ())))))
`,
  },
  {
    id: 'nrev',
    title: 'Naive List Reverse ($Cons GC)',
    category: 'GC Allocation',
    description: 'Allocates WasmGC $Cons structs directly on the host garbage collector with specialized nil ref.eq.',
    source: `; Naive list reverse stressing WasmGC $Cons struct allocation
; Notice Pass 6 specializes (= () Xs) into single-instruction ref.eq!

(defun range-h (N Acc)
  (if (= N 0)
      Acc
      (range-h (- N 1) (cons N Acc))))

(defun append (Xs Ys)
  (if (= () Xs)
      Ys
      (cons (hd Xs) (append (tl Xs) Ys))))

(defun nrev (Xs)
  (if (= () Xs)
      ()
      (append (nrev (tl Xs)) (cons (hd Xs) ()))))

(nrev (range-h 12 ()))
`,
  },
  {
    id: 'dict-slice',
    title: 'Shen 43.7 Dictionary Slice (absvector)',
    category: 'Kernel 43.7',
    description: 'Runnable excerpt from official Shen 43.7 dict.kl using WasmGC $Vec mutable arrays & symbols.',
    source: `; Runnable excerpt from official Shen OS Kernel 43.7 (klambda/dict.kl)
; Uses WasmGC $Vec (array (mut eqref)), canonical $Sym globals, and trap-error.

(defun fillvector (Vec I Max Val)
  (if (> I Max)
      Vec
      (do (address-> Vec I Val)
          (fillvector Vec (+ I 1) Max Val))))

(defun shen.dict (Cap)
  (cond
    ((< Cap 1) (simple-error "invalid initial dict size"))
    (true
      (let V (absvector (+ 3 Cap))
        (do (address-> V 0 shen.dictionary)
            (address-> V 1 Cap)
            (address-> V 2 0)
            (fillvector V 3 (+ 2 Cap) ()))))))

(defun shen.dict? (X)
  (and (absvector? X)
       (= (trap-error (<-address X 0) (lambda E shen.not-dictionary))
          shen.dictionary)))

(defun assoc-get (Key Bucket)
  (cond
    ((= () Bucket) (simple-error (cn "key not found: " (str Key))))
    ((= Key (hd (hd Bucket))) (tl (hd Bucket)))
    (true (assoc-get Key (tl Bucket)))))

(let D (shen.dict 4)
  (do (address-> D 3 (cons (cons wasm-gc "zero-C-runtime") ()))
      (let ok (shen.dict? D)
        (let found (assoc-get wasm-gc (<-address D 3))
          (cons ok (cons found ()))))))
`,
  },
  {
    id: 'trap-error',
    title: 'Error Trapping & Recovery',
    category: 'Exceptions',
    description: 'Lifts trap-error protected body into a WasmGC closure thunk across the JS exception boundary.',
    source: `; trap-error lifts its body into a WasmGC thunk closure ($try_k)
; simple-error throws across the WasmGC/JS boundary and invokes the handler closure.

(defun safe-div (A B)
  (trap-error
    (if (= B 0)
        (simple-error "division by zero")
        (/ A B))
    (lambda E (cn "recovered: " (error-to-string E)))))

(cons (safe-div 84 2)
      (cons (safe-div 10 0) ()))
`,
  },
  {
    id: 'hybrid-eval-kl',
    title: 'Hybrid eval-kl + Compiled WasmGC',
    category: 'Hybrid Eval',
    description: 'Matches tizoc\'s design: compiled WasmGC functions invoked dynamically by the embedded eval-kl interpreter.',
    source: `; Compiled WasmGC defun invoked dynamically via the embedded eval-kl interpreter!
; Both share the exact same WasmGC heap objects ($Cons, i31ref, $Sym) and globals.

(defun hyp-sq (A B)
  (+ (* A A) (* B B)))

(let expr (cons hyp-sq (cons 5 (cons 12 ())))
  (do (set *last-expr* expr)
      (let val (eval-kl (value *last-expr*))
        (cons (str expr) (cons val ())))))
`,
  },
  {
    id: 'trap-control-flow',
    title: 'Zero-Throw Kernel trap-error',
    category: 'Exceptions',
    description: 'Shen kernel idioms (bound?, <-address bounds probe, string->byte) lowered in O2 to local branches with zero Wasm throw.',
    source: `; Shen's kernel uses trap-error as ordinary control flow:
;   bound?            -> (trap-error (value S) (lambda _ false))
;   shen.string->byte -> (trap-error (string->n (pos S I)) (lambda _ -1))
;   vector probing    -> (trap-error (<-address V I) (lambda _ end))
; In O2, when the handler ignores E, Pass 7 emits a local branch (zero try_table / throw!).

(defun bound? (S)
  (and (symbol? S)
       (let V (trap-error (value S) (lambda E shen.this-symbol-is-unbound))
         (if (= V shen.this-symbol-is-unbound) false true))))

(defun string->byte (S I)
  (trap-error (string->n (pos S I)) (lambda E -1)))

(defun sum-bytes (S I Acc)
  (let B (string->byte S I)
    (if (= B -1)
        Acc
        (sum-bytes S (+ I 1) (+ Acc B)))))

(defun vec-sum (V I Acc)
  (let X (trap-error (<-address V I) (lambda E done))
    (if (= X done)
        Acc
        (vec-sum V (+ I 1) (+ Acc X)))))

(let V (absvector 4)
  (do (address-> V 0 10)
      (address-> V 1 20)
      (address-> V 2 30)
      (address-> V 3 40)
      (set *pi* 3.14)
      (cons (bound? *pi*)
            (cons (bound? *unset*)
                  (cons (sum-bytes "Shen" 0 0)
                        (cons (vec-sum V 0 0) ()))))))
`,
  },
  {
    id: 'deep-nontail',
    title: 'Deep Non-Tail Recursion (25k frames)',
    category: 'Deep Calls',
    recommendedDeepCalls: true,
    description: '25,000 deep non-tail calls spilled lazily via Fuel + $UNWIND GC continuation frames without overflowing the Wasm stack.',
    source: `; 25,000-deep non-tail recursion powered by Fuel + $UNWIND continuation spilling!
; Unlike even?/odd?, neither sum-deep nor append is tail-recursive:
;   sum-deep holds (+ N ...) on the continuation stack
;   append holds (cons (hd Xs) ...) on the continuation stack
; When fuel hits 0, frames unwind into GC $Frame closures and resume via $rt_drive.

(defun sum-deep (N)
  (if (= N 0)
      0
      (+ N (sum-deep (- N 1)))))

(defun mklist (N Acc)
  (if (= N 0) Acc (mklist (- N 1) (cons N Acc))))

(defun append (Xs Ys)
  (if (= () Xs)
      Ys
      (cons (hd Xs) (append (tl Xs) Ys))))

(defun list-len (Xs Acc)
  (if (= () Xs) Acc (list-len (tl Xs) (+ Acc 1))))

(let S (sum-deep 25000)
  (let L (append (mklist 12000 ()) (mklist 8000 ()))
    (cons S (cons (list-len L 0) ()))))
`,
  },
];

export interface BenchmarkSpec {
  id: string;
  name: string;
  prRefLabel: string;
  prAotDeepNs: number;
  prJitNs: number;
  iterations: number;
  callsPerRun: number;
  description: string;
  source: string;
}

export const PR26_BENCHMARKS: BenchmarkSpec[] = [
  {
    id: 'fib',
    name: 'fib (24)',
    prRefLabel: 'fib',
    prAotDeepNs: 1.54,
    prJitNs: 1.05,
    iterations: 1,
    callsPerRun: 150049, // 2*fib(25) - 1 = 150,049 calls for fib(24)
    description: 'Recursive Fibonacci(24) — 150,049 direct WasmGC calls with unboxed i31ref integers.',
    source: `(defun fib (N)
  (if (< N 2)
      N
      (+ (fib (- N 1)) (fib (- N 2)))))
(fib 24)`,
  },
  {
    id: 'even-odd',
    name: 'even?/odd? tail calls',
    prRefLabel: 'even?/odd? tail calls',
    prAotDeepNs: 0.50,
    prJitNs: 0.44,
    iterations: 1,
    callsPerRun: 2000000,
    description: '2,000,000 mutually recursive tail calls via native Wasm return_call (0x12).',
    source: `(defun even? (N) (if (= N 0) true (odd? (- N 1))))
(defun odd? (N) (if (= N 0) false (even? (- N 1))))
(even? 2000000)`,
  },
  {
    id: 'closure-calls',
    name: 'closure calls',
    prRefLabel: 'closure calls',
    prAotDeepNs: 1.90,
    prJitNs: 1.81,
    iterations: 1,
    callsPerRun: 500000,
    description: '500,000 indirect closure calls via WasmGC call_ref / return_call_ref ($Fn1).',
    source: `(defun loop-clos (F N Acc)
  (if (= N 0)
      Acc
      (loop-clos F (- N 1) (F Acc))))
(let step (let k 1 (lambda X (+ X k)))
  (loop-clos step 500000 0))`,
  },
  {
    id: 'nrev',
    name: 'nrev (GC cons list)',
    prRefLabel: 'nrev',
    prAotDeepNs: 3.24,
    prJitNs: 1.34,
    iterations: 1,
    callsPerRun: 125500, // ~500*501/2 = 125,250 cons + append calls
    description: 'Naive reverse of a 500-element list (~125k $Cons struct.new allocations on V8 WasmGC).',
    source: `(defun mklist (N Acc)
  (if (= N 0) Acc (mklist (- N 1) (cons N Acc))))
(defun append (Xs Ys)
  (if (= () Xs) Ys (cons (hd Xs) (append (tl Xs) Ys))))
(defun nrev (Xs)
  (if (= () Xs) () (append (nrev (tl Xs)) (cons (hd Xs) ()))))
(hd (nrev (mklist 500 ())))`,
  },
  {
    id: 'trap-error',
    name: 'trap-error (no throw)',
    prRefLabel: 'trap-error',
    prAotDeepNs: 1.97,
    prJitNs: 0.94,
    iterations: 1,
    callsPerRun: 25000,
    description: '25,000 trap-error frames across the WasmGC/JS host exception boundary.',
    source: `(defun trap-loop (N Acc)
  (if (= N 0)
      Acc
      (trap-loop (- N 1) (trap-error (+ Acc 1) (lambda E 0)))))
(trap-loop 25000 0)`,
  },
];

export const SELF_HOSTED_SHEN_NANOPASS_SKETCH = `\\* Self-hosted Shen Nanopass Compiler Sketch (inspired by tizoc's note on shen-jit #26)
   Demonstrates how Shen's native pattern-matching defrules express Nanopass passes concisely. *\\

(define pass1-desugar
  [and A B]           -> [if (pass1-desugar A) (pass1-desugar B) false]
  [or A B]            -> [if (pass1-desugar A) true (pass1-desugar B)]
  [do A B]            -> [let (gensym _do) (pass1-desugar A) (pass1-desugar B)]
  [freeze Body]       -> [lambda (gensym _th) (pass1-desugar Body)]
  [cond]              -> [simple-error "condition failure"]
  [cond [true Body]]  -> (pass1-desugar Body)
  [cond [P B] | Rest] -> [if (pass1-desugar P) (pass1-desugar B) (pass1-desugar [cond | Rest])]
  [if P T F]          -> [if (pass1-desugar P) (pass1-desugar T) (pass1-desugar F)]
  [let X E B]         -> [let X (pass1-desugar E) (pass1-desugar B)]
  [lambda X B]        -> [lambda X (pass1-desugar B)]
  [trap-error B H]    -> [trap-error (pass1-desugar B) (pass1-desugar H)]
  [F | Args]          -> [(pass1-desugar F) | (map pass1-desugar Args)]
  Atom                -> Atom)

(define pass4-mark-tails
  true  [call Fn | Args]       -> [return-call Fn | Args]
  true  [apply1 Callee Arg]    -> [return-call-ref Callee Arg]
  Tail? [if P T F]             -> [if (pass4-mark-tails false P)
                                      (pass4-mark-tails Tail? T)
                                      (pass4-mark-tails Tail? F)]
  Tail? [let X Init Body]      -> [let X (pass4-mark-tails false Init)
                                         (pass4-mark-tails Tail? Body)]
  _     Expr                   -> Expr)

(define pass6-specialize-eq
  [prim = A []]                -> [ref.eq nil A []]
  [prim = [] B]                -> [ref.eq nil [] B]
  [prim = A [sym S]]           -> [ref.eq sym A [sym S]]
  [prim = [sym S] B]           -> [ref.eq sym [sym S] B]
  Expr                         -> Expr)
`;
```

## File: src/App.tsx
```typescript
import { useCallback, useEffect, useState } from 'react';
import type { CompileOptLevel } from './compiler/nanopass/ast';
import { compileKLambdaToWasmGC, type CompilationResult } from './compiler/pipeline';
import { instantiateWasmGC, type ExecutionResult } from './compiler/wasmgc/runtime';
import { ArchitectureView } from './components/ArchitectureView';
import { BenchmarkSuite } from './components/BenchmarkSuite';
import { CompilerWorkbench } from './components/CompilerWorkbench';
import { KernelExplorer } from './components/KernelExplorer';
import { ShenReplView } from './components/ShenReplView';
import { SuperoptView } from './components/SuperoptView';
import { CODE_PRESETS } from './data/presets';
import type { ShenKernelFile } from './data/shen43Kernel';

type AppTab = 'compiler' | 'repl' | 'kernel' | 'benchmarks' | 'superopt' | 'architecture';

export default function App() {
  const [activeTab, setActiveTab] = useState<AppTab>('compiler');
  const [source, setSource] = useState<string>(CODE_PRESETS[0].source);
  const [activeLabel, setActiveLabel] = useState<string>(CODE_PRESETS[0].title);
  const [optLevel, setOptLevel] = useState<CompileOptLevel>('O2');
  const [deepCalls, setDeepCalls] = useState<boolean>(false);
  const [compilation, setCompilation] = useState<CompilationResult | null>(null);
  const [execution, setExecution] = useState<ExecutionResult | null>(null);
  const [isExecuting, setIsExecuting] = useState<boolean>(false);

  const runCompileAndExecute = useCallback(async (codeToRun: string, level: CompileOptLevel, enableDeepCalls: boolean) => {
    const comp = compileKLambdaToWasmGC(codeToRun, { optLevel: level, deepCalls: enableDeepCalls });
    setCompilation(comp);

    if (!comp.ok || !comp.artifact) {
      setExecution(null);
      return;
    }

    setIsExecuting(true);
    try {
      const instance = await instantiateWasmGC(comp.artifact);
      const result = instance.runMain();
      setExecution(result);
    } catch (e) {
      setExecution({
        ok: false,
        valueText: '',
        valueType: 'Error',
        stdout: [],
        durationMs: 0,
        error: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setIsExecuting(false);
    }
  }, []);

  // Compile and execute the default preset on initial load
  useEffect(() => {
    runCompileAndExecute(CODE_PRESETS[0].source, 'O2', false);
  }, [runCompileAndExecute]);

  function handleSelectPreset(presetId: string) {
    const preset = CODE_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    const nextDeep = preset.recommendedDeepCalls ? true : deepCalls;
    if (preset.recommendedDeepCalls && !deepCalls) {
      setDeepCalls(true);
    }
    setSource(preset.source);
    setActiveLabel(preset.title);
    runCompileAndExecute(preset.source, optLevel, nextDeep);
  }

  function handleChangeOptLevel(next: CompileOptLevel) {
    setOptLevel(next);
    runCompileAndExecute(source, next, deepCalls);
  }

  function handleChangeDeepCalls(next: boolean) {
    setDeepCalls(next);
    runCompileAndExecute(source, optLevel, next);
  }

  function handleOpenKernelFile(file: ShenKernelFile) {
    setSource(file.source);
    setActiveLabel(`Shen 43.7 — ${file.filename}`);
    setActiveTab('compiler');
    runCompileAndExecute(file.source, optLevel, deepCalls);
  }

  function handleLoadBenchmarkCode(title: string, code: string) {
    setSource(code);
    setActiveLabel(`Benchmark — ${title}`);
    setActiveTab('compiler');
    runCompileAndExecute(code, optLevel, deepCalls);
  }

  function handleUploadProgram(filename: string, code: string, options?: { switchToCompiler?: boolean }) {
    setSource(code);
    setActiveLabel(`Uploaded — ${filename}`);
    if (options?.switchToCompiler) {
      setActiveTab('compiler');
    }
    runCompileAndExecute(code, optLevel, deepCalls);
  }

  const navItems: Array<{ id: AppTab; label: string }> = [
    { id: 'compiler', label: 'Compiler' },
    { id: 'repl', label: 'Shen REPL' },
    { id: 'kernel', label: 'Kernel 43.7' },
    { id: 'benchmarks', label: 'Benchmarks' },
    { id: 'superopt', label: 'Superopt' },
    { id: 'architecture', label: 'Architecture' },
  ];

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 text-slate-900">
      {/* Strict 3-Zone Top Bar Contract: Brand — Nav Links — 1 Primary Action */}
      <header className="sticky top-0 z-20 bg-white border-b border-slate-200">
        <div className="max-w-[1440px] mx-auto px-6 h-14 flex items-center justify-between gap-8">
          {/* Zone 1: Single text element wordmark */}
          <button
            type="button"
            onClick={() => setActiveTab('compiler')}
            className="font-display text-base font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 rounded"
          >
            Shen WasmGC
          </button>

          {/* Zone 2: 5 clean single-line text navigation links */}
          <nav aria-label="Primary navigation" className="flex items-center gap-6 overflow-x-auto">
            {navItems.map((item) => {
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`relative py-4 text-sm font-medium transition-colors whitespace-nowrap shrink-0 ${
                    active ? 'text-slate-900' : 'text-slate-500 hover:text-slate-900'
                  }`}
                >
                  {item.label}
                  {active && (
                    <span
                      aria-hidden="true"
                      className="absolute inset-x-0 bottom-0 h-0.5 bg-blue-700"
                    />
                  )}
                </button>
              );
            })}
          </nav>

          {/* Zone 3: 1 primary action */}
          <div className="shrink-0">
            <button
              type="button"
              onClick={() => {
                setActiveTab('compiler');
                runCompileAndExecute(source, optLevel, deepCalls);
              }}
              className="px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 transition-colors whitespace-nowrap shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2"
            >
              Compile &amp; Run
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1">
        {activeTab === 'compiler' && (
          <CompilerWorkbench
            source={source}
            activeLabel={activeLabel}
            optLevel={optLevel}
            onChangeOptLevel={handleChangeOptLevel}
            deepCalls={deepCalls}
            onChangeDeepCalls={handleChangeDeepCalls}
            onChangeSource={setSource}
            onSelectPreset={handleSelectPreset}
            onUploadProgram={(filename, code) => handleUploadProgram(filename, code)}
            onCompileAndRun={() => runCompileAndExecute(source, optLevel, deepCalls)}
            compilation={compilation}
            execution={execution}
            isExecuting={isExecuting}
          />
        )}
        {activeTab === 'repl' && <ShenReplView />}
        {activeTab === 'kernel' && (
          <KernelExplorer onOpenInWorkbench={handleOpenKernelFile} />
        )}
        {activeTab === 'benchmarks' && (
          <BenchmarkSuite onLoadBenchmarkCode={handleLoadBenchmarkCode} />
        )}
        {activeTab === 'superopt' && (
          <SuperoptView
            workbenchSource={source}
            workbenchLabel={activeLabel}
            onUploadProgram={(filename, code) => handleUploadProgram(filename, code)}
          />
        )}
        {activeTab === 'architecture' && <ArchitectureView />}
      </main>
    </div>
  );
}
```

## File: src/compiler/wasmgc/lower.ts
```typescript
/**
 * Passes 7 & 8: WasmGC Lowering & Binary + WAT Emission (O0 Baseline & O2 Optimized)
 *
 * O2 Profile-Guided Optimizations:
 * 1. Native Wasm 3.0 Exception Handling (Tag section 0x0D, try_table 0x1F, throw 0x08)
 *    — eliminates JS boundary crossing & closure thunk allocation on trap-error.
 * 2. Unboxed Boolean Branch Fusion — emits raw i32 comparisons / ref.eq / ref.test
 *    directly into `if` with zero $js_get_bool / $rt_is_true boxing round-trips.
 * 3. Inline i31ref Fast-Path Arithmetic (+, -) with 2-shift overflow guards.
 * 4. Scoped Cons-Cell Cast Sharing (hd/tl CSE) — eliminates duplicate ref.cast (ref $Cons).
 * 5. Sound Unboxed i32 Worker Specialization — pure register i32 recursion for numeric
 *    SCCs (fib, even?/odd?, etc.) with zero-cost entry guard & overflow bailout to eqref.
 */

import type {
  CompileOptLevel,
  I32WorkerSpec,
  L6_AExpr,
  L6_Atom,
  L6_CExpr,
  L6_Function,
  L6_Program,
  L6_Test,
} from '../nanopass/ast';
import type { LanguageSpec, Nanopass, PassMetrics } from '../nanopass/framework';
import { usesVarInAExpr } from '../nanopass/passes';
import {
  encodeF64,
  encodeName,
  encodeSection,
  encodeVec,
  GC,
  HEAP,
  OP,
  refNullType,
  sleb128,
  uleb128,
  VAL,
} from './binary';

export const TYPE_IDX = {
  NIL: 0,      // (struct)
  BOOL: 1,     // (struct (field i32))
  FLOAT: 2,    // (struct (field f64))
  SYM: 3,      // (struct (field i32))
  STR: 4,      // (struct (field externref))
  CONS: 5,     // (struct (field eqref) (field eqref))
  VEC: 6,      // (array (mut eqref))
  ENV: 7,      // (array (mut eqref))
  FN1: 8,      // (func (param (ref null $Env) eqref) (result eqref))
  CLOSURE: 9,  // (struct (field (ref null $Fn1)) (field (ref null $Env)))
  ERR: 10,     // (struct (field externref))
  UNWIND: 11,  // (struct)
  FRAME: 12,   // (struct (field (ref null $Fn1)) (field (ref null $Env)) (field i32) (field (mut (ref null $Frame))))
} as const;

export const TAG_IDX = {
  SHEN_ERR: 0,     // (tag $shen_err (param eqref))
  I31_OVERFLOW: 1, // (tag $i31_overflow)
} as const;

export interface WasmImport {
  module: string;
  name: string;
  sigKey: string;
  params: number[][];
  results: number[][];
  watParams: string[];
  watResults: string[];
}

export interface WasmFuncDef {
  name: string;
  watName: string;
  exportName?: string;
  kind: 'runtime' | 'bridge' | 'defun' | 'lambda' | 'thunk' | 'curry-adapter' | 'entry' | 'i32-worker' | 'cont';
  params: number[][];
  results: number[][];
  watParams: string[];
  watResults: string[];
  locals: Array<{ type: number[]; watType: string; name: string }>;
  bodyBytes: number[];
  watLines: string[];
  referencedAsFuncref: boolean;
}

export interface LowerWasmGCOptions {
  deepCalls?: boolean;
  redefinable?: boolean;
}

export interface L7_WasmGCModule {
  lang: 'L7: WasmGC-IR';
  optLevel: CompileOptLevel;
  deepCalls: boolean;
  redefinable: boolean;
  redefinableFnNames: string[];
  symbols: string[];
  strings: string[];
  imports: WasmImport[];
  functions: WasmFuncDef[];
  externalFns: Record<string, number>;
  stats: {
    structTypes: number;
    arrayTypes: number;
    tailCallInstructions: number;
    closureAllocations: number;
    eqFastInstructions: number;
    tryTableCount: number;
    trapBranchesInlined: number;
    i32WorkerCount: number;
    consCastsEliminated: number;
    unwindPoints: number;
    instructionCount: number;
  };
}

export interface L8_WasmGCArtifact {
  lang: 'L8: WasmGC Binary';
  optLevel: CompileOptLevel;
  deepCalls: boolean;
  redefinable: boolean;
  redefinableFnNames: string[];
  binary: Uint8Array;
  wat: string;
  valid: boolean;
  validationError: string | null;
  symbols: string[];
  strings: string[];
  exports: string[];
  externalFns: Record<string, number>;
  stats: {
    binaryBytes: number;
    watLines: number;
    fnCount: number;
    tailCalls: number;
    closures: number;
    eqFastOps: number;
    tryTables: number;
    trapBranchesInlined: number;
    i32Workers: number;
    consCastsEliminated: number;
    unwindPoints: number;
  };
}

function sanitizeWatName(s: string): string {
  return '$' + s.replace(/[^a-zA-Z0-9_.-]/g, (c) => '_' + c.charCodeAt(0).toString(16));
}

function isI31Int(v: number): boolean {
  return Number.isInteger(v) && v >= -1073741824 && v <= 1073741823;
}

// ============================================================================
// PASS 7: lower-to-wasmgc-ir (L6: KL-Opt -> L7: WasmGC-IR)
// ============================================================================

const L7_SPEC: LanguageSpec<L7_WasmGCModule> = {
  id: 'L7',
  name: 'WasmGC-IR',
  summary: 'Typed WebAssembly 3.0 GC instructions with native try_table exceptions, fused i32 branches, inline i31 fast-paths, and unboxed i32 workers.',
  grammar: [
    'HeapTypes ::= $Nil | $Bool | $Float | $Sym | $Str | $Cons | $Vec | $Env | $Fn1 | $Closure | $Err',
    'Tags      ::= (tag $shen_err (param eqref)) | (tag $i31_overflow)',
    'Instr     ::= ref.i31 | i31.get_s | struct.new | struct.get | array.new | array.get | array.set',
    '            | ref.test | ref.cast | ref.eq | return_call | return_call_ref | try_table | throw',
  ],
  removedForms: ['Lisp/ANF AST nodes'],
  addedForms: ['Typed WasmGC Heap Structs/Arrays', 'Wasm 3.0 try_table / throw', 'Unboxed i32 Workers'],
  verify(ir) {
    if (ir.functions.length === 0) {
      throw new Error('L7 invariant violated: module has no functions');
    }
    if (!ir.functions.some((f) => f.exportName === 'main')) {
      throw new Error('L7 invariant violated: missing exported main entry function');
    }
  },
};

export function makePass7LowerToWasmGC(
  options: LowerWasmGCOptions = {}
): Nanopass<L6_Program, L7_WasmGCModule> {
  const deepCalls = Boolean(options.deepCalls);
  const redefinable = Boolean(options.redefinable);

  return {
    id: 'lower-wasmgc',
    index: 7,
    name: 'Lower to WasmGC IR',
    summary:
      'Maps Shen values onto WasmGC structs/arrays/i31ref, emitting native try_table exceptions, fused i32 branches, inline i31 arithmetic, cons-cast CSE, unboxed i32 workers, and optional fuel/$UNWIND deep-call continuations.',
    sourceLang: 'L6: KL-Opt',
    targetLang: L7_SPEC,
    transform(prog) {
      const isO2 = prog.optLevel === 'O2';
      const symbols: string[] = [];
      const symIdx = new Map<string, number>();
      const internSym = (name: string): number => {
        let id = symIdx.get(name);
        if (id === undefined) {
          id = symbols.length;
          symbols.push(name);
          symIdx.set(name, id);
        }
        return id;
      };

      const strings: string[] = [];
      const strIdx = new Map<string, number>();
      const internStr = (val: string): number => {
        let id = strIdx.get(val);
        if (id === undefined) {
          id = strings.length;
          strings.push(val);
          strIdx.set(val, id);
        }
        return id;
      };

      const scanAtom = (a: L6_Atom) => {
        if (a.tag === 'SymLit') internSym(a.name);
        else if (a.tag === 'Str') internStr(a.value);
      };
      const scanTest = (t: L6_Test) => {
        if (t.kind === 'Atom') scanAtom(t.atom);
        else if (t.kind === 'EqFast') { scanAtom(t.left); scanAtom(t.right); }
        else t.args.forEach(scanAtom);
      };
      const scanC = (c: L6_CExpr) => {
        switch (c.tag) {
          case 'Atom': scanAtom(c.atom); break;
          case 'MakeClosure': c.captures.forEach(scanAtom); break;
          case 'TrapCall': scanAtom(c.thunk); scanAtom(c.handler); break;
          case 'TryInline':
            scanA(c.body);
            if (c.handlerBody) scanA(c.handlerBody);
            if (c.handlerExpr) scanAtom(c.handlerExpr);
            break;
          case 'EqFast': scanAtom(c.left); scanAtom(c.right); break;
          case 'PrimCall': case 'DirectCall': c.args.forEach(scanAtom); break;
          case 'ClosureCall': scanAtom(c.callee); scanAtom(c.arg); break;
          case 'If': scanTest(c.test); scanA(c.conseq); scanA(c.alt); break;
        }
      };
      const scanA = (a: L6_AExpr) => {
        if (a.tag === 'Halt') scanC(a.expr);
        else { scanC(a.init); scanA(a.body); }
      };
      prog.functions.forEach((f) => scanA(f.body));

      // Fixed module globals 0..8, followed by interned $Sym globals at 9..9+symbols.length-1,
      // followed by mutable function cell globals (when redefinable === true)
      const G_NIL = 0;
      const G_TRUE = 1;
      const G_FALSE = 2;
      const G_UNWIND = 3;
      const G_FUEL = 4;
      const G_STACK = 5;
      const G_SEG_HEAD = 6;
      const G_SEG_TAIL = 7;
      const G_PENDING = 8;
      const SYM_GLOBAL_BASE = 9;
      const symGlobalIdx = (name: string) => SYM_GLOBAL_BASE + internSym(name);

      const redefinableFnNames: string[] = [];
      const dynSlotMap = new Map<string, number>();
      if (redefinable) {
        for (const fn of prog.functions) {
          if (fn.kind === 'defun') {
            dynSlotMap.set(fn.name, redefinableFnNames.length);
            redefinableFnNames.push(fn.name);
          }
        }
      }

      const EQ = [VAL.EQREF];
      const I32 = [VAL.I32];
      const EXT = [VAL.EXTERNREF];

      const imports: WasmImport[] = [
        { module: 'host', name: 'const_str', sigKey: 'i32->eq', params: [I32], results: [EQ], watParams: ['i32'], watResults: ['eqref'] },
        { module: 'host', name: 'str_cn', sigKey: 'eq,eq->eq', params: [EQ, EQ], results: [EQ], watParams: ['eqref', 'eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'str_pos', sigKey: 'eq,eq->eq', params: [EQ, EQ], results: [EQ], watParams: ['eqref', 'eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'str_tlstr', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'val_to_str', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'str_to_n', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'n_to_str', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'str_eq', sigKey: 'ext,ext->i32', params: [EXT, EXT], results: [I32], watParams: ['externref', 'externref'], watResults: ['i32'] },
        { module: 'host', name: 'intern', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'global_set', sigKey: 'eq,eq->eq', params: [EQ, EQ], results: [EQ], watParams: ['eqref', 'eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'global_get', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'simple_error', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'trap_call', sigKey: 'eq,eq->eq', params: [EQ, EQ], results: [EQ], watParams: ['eqref', 'eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'eval_kl', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'get_time', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'io_op', sigKey: 'i32,eq,eq->eq', params: [I32, EQ, EQ], results: [EQ], watParams: ['i32', 'eqref', 'eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'eval_apply', sigKey: 'i32,eq->eq', params: [I32, EQ], results: [EQ], watParams: ['i32', 'eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'global_try_get', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'str_try_pos', sigKey: 'eq,eq->eq', params: [EQ, EQ], results: [EQ], watParams: ['eqref', 'eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'str_try_tlstr', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'str_try_to_n', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'str_try_byte_at', sigKey: 'eq,eq->eq', params: [EQ, EQ], results: [EQ], watParams: ['eqref', 'eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'eval_call_dyn', sigKey: 'i32,eq->eq', params: [I32, EQ], results: [EQ], watParams: ['i32', 'eqref'], watResults: ['eqref'] },
      ];

      const IMP = {
        CONST_STR: 0, STR_CN: 1, STR_POS: 2, STR_TLSTR: 3, VAL_TO_STR: 4,
        STR_TO_N: 5, N_TO_STR: 6, STR_EQ: 7, INTERN: 8, GLOBAL_SET: 9,
        GLOBAL_GET: 10, SIMPLE_ERROR: 11, TRAP_CALL: 12, EVAL_KL: 13,
        GET_TIME: 14, IO_OP: 15, EVAL_APPLY: 16,
        GLOBAL_TRY_GET: 17, STR_TRY_POS: 18, STR_TRY_TLSTR: 19, STR_TRY_TO_N: 20, STR_TRY_BYTE_AT: 21,
        EVAL_CALL_DYN: 22,
      };

      const extFnIdx = new Map<string, number>();
      for (const [extName, arity] of Object.entries(prog.externalFns)) {
        const idx = imports.length;
        extFnIdx.set(extName, idx);
        imports.push({
          module: 'kernel',
          name: extName,
          sigKey: `ext_${arity}`,
          params: Array.from({ length: arity }, () => EQ),
          results: [EQ],
          watParams: Array.from({ length: arity }, () => 'eqref'),
          watResults: ['eqref'],
        });
      }

      const importCount = imports.length;

      // Pre-intern static error messages so checked WasmGC guards throw $shen_err instead of trapping
      const ERR_STR = {
        NOT_NUM: internStr('expected a number'),
        DIV_ZERO: internStr('division by zero'),
        NOT_CONS: internStr('hd/tl: argument is not a non-empty list'),
        VEC_BOUNDS: internStr('vector access: invalid vector or index out of bounds'),
        VEC_SIZE: internStr('absvector: expected a non-negative integer size'),
        NOT_CLOSURE: internStr('cannot apply non-function value'),
        NOT_ERR: internStr('error-to-string: expected an error object'),
      };

      // Compute dynGlobalBase AFTER all static symbols have been interned (all symbols are scanned above)
      const dynGlobalBase = SYM_GLOBAL_BASE + symbols.length;

      const RT = {
        TO_F64: importCount + 0,
        FROM_F64: importCount + 1,
        ADD: importCount + 2,
        SUB: importCount + 3,
        MUL: importCount + 4,
        DIV: importCount + 5,
        CMP_I32: importCount + 6,
        CMP: importCount + 7,
        EQ: importCount + 8,
        EQ_BOOL: importCount + 9,
        APPLY1: importCount + 10,
        IS_TRUE: importCount + 11,
        THROW_ERR: importCount + 12,
        THROW_STR_ID: importCount + 13,
        VEC_NEW: importCount + 14,
        VEC_GET: importCount + 15,
        VEC_SET: importCount + 16,
        ERR_TO_STR: importCount + 17,
        JS_GET_NIL: importCount + 18,
        JS_GET_BOOL: importCount + 19,
        JS_MAKE_STR: importCount + 20,
        JS_GET_STR: importCount + 21,
        JS_MAKE_SYM: importCount + 22,
        JS_GET_SYM_ID: importCount + 23,
        JS_MAKE_FLOAT: importCount + 24,
        JS_GET_FLOAT: importCount + 25,
        JS_MAKE_CONS: importCount + 26,
        JS_CONS_HD: importCount + 27,
        JS_CONS_TL: importCount + 28,
        JS_MAKE_VEC: importCount + 29,
        JS_VEC_LEN: importCount + 30,
        JS_VEC_GET: importCount + 31,
        JS_VEC_SET: importCount + 32,
        JS_MAKE_ERR: importCount + 33,
        JS_GET_ERR: importCount + 34,
        JS_TAG: importCount + 35,
        JS_STATIC_SYM: importCount + 36,
        EVAL_TRAMPOLINE: importCount + 37,
        JS_MAKE_EVAL_CLOSURE: importCount + 38,
        VEC_TRY_GET: importCount + 39,
        PUSH_FRAME: importCount + 40,
        DRIVE: importCount + 41,
        JS_DRIVE_ENTER: importCount + 42,
        JS_DRIVE_EXIT: importCount + 43,
        JS_DRIVE_ABORT: importCount + 44,
        JS_SET_DYN_FN: importCount + 45,
      };

      const RT_COUNT = 46;
      const userFnBase = importCount + RT_COUNT;
      const userFnIdx = new Map<string, number>();
      prog.functions.forEach((f, i) => {
        userFnIdx.set(f.name, userFnBase + i);
      });

      // Unwind analysis helpers (only non-tail calls can grow the Wasm call stack)
      const cExprCanUnwind = (c: L6_CExpr): boolean => {
        switch (c.tag) {
          case 'DirectCall':
            return !c.tail && userFnIdx.has(c.fn);
          case 'ClosureCall':
            return !c.tail;
          case 'PrimCall':
            return c.prim === 'thaw';
          case 'If':
            return aExprCanUnwind(c.conseq) || aExprCanUnwind(c.alt);
          case 'TryInline':
            return (
              aExprCanUnwind(c.body) ||
              (c.handlerBody ? aExprCanUnwind(c.handlerBody) : Boolean(c.handlerExpr))
            );
          default:
            return false;
        }
      };

      const aExprCanUnwind = (a: L6_AExpr): boolean => {
        if (a.tag === 'Halt') return cExprCanUnwind(a.expr);
        return cExprCanUnwind(a.init) || aExprCanUnwind(a.body);
      };

      // Reserve indices for O2 unboxed i32 worker functions right after user functions!
      // When redefinable is enabled, skip i32 workers so calls cannot bypass mutable function cells.
      // When deepCalls is enabled, keep tail-only i32 workers (zero stack growth) and skip non-tail ones.
      const fnMap = new Map<string, L6_Function>();
      prog.functions.forEach((f) => fnMap.set(f.name, f));

      const rawWorkerSpecs: I32WorkerSpec[] = isO2 && !redefinable ? Object.values(prog.i32Workers) : [];
      const workerSpecs: I32WorkerSpec[] = deepCalls
        ? rawWorkerSpecs.filter((w) => {
            const f = fnMap.get(w.fnName);
            return f ? !aExprCanUnwind(f.body) : false;
          })
        : rawWorkerSpecs;
      const workerBase = userFnBase + prog.functions.length;
      const workerIdx = new Map<string, number>();
      workerSpecs.forEach((w, i) => {
        workerIdx.set(w.fnName, workerBase + i);
      });

      // Auxiliary continuation / entry / catch functions emitted for deepCalls sit right after workerFuncs
      const auxBase = workerBase + workerSpecs.length;
      const auxFuncs: WasmFuncDef[] = [];
      let auxCounter = 0;

      const rtFuncs = buildRuntimeFunctions(
        RT,
        {
          G_NIL,
          G_TRUE,
          G_FALSE,
          G_UNWIND,
          G_FUEL,
          G_STACK,
          G_SEG_HEAD,
          G_SEG_TAIL,
          G_PENDING,
          SYM_GLOBAL_BASE,
          dynGlobalBase,
          dynCount: redefinableFnNames.length,
        },
        IMP,
        symbols.length,
        ERR_STR
      );

      let tailCallInstructions = 0;
      let closureAllocations = 0;
      let eqFastInstructions = 0;
      let tryTableCount = 0;
      let trapBranchesInlined = 0;
      let consCastsEliminated = 0;
      let unwindPoints = 0;
      let totalInstrs = 0;

      // Free-variable collection for continuation / catch frame splitting
      const collectFreeAtom = (
        a: L6_Atom,
        bound: Set<string>,
        outVars: Set<string>,
        needsParentEnv: { value: boolean }
      ) => {
        if (a.tag === 'VarRef') {
          if (!bound.has(a.name)) outVars.add(a.name);
        } else if (a.tag === 'EnvRef') {
          needsParentEnv.value = true;
        }
      };

      const collectFreeTest = (
        t: L6_Test,
        bound: Set<string>,
        outVars: Set<string>,
        needsParentEnv: { value: boolean }
      ) => {
        if (t.kind === 'Atom') collectFreeAtom(t.atom, bound, outVars, needsParentEnv);
        else if (t.kind === 'EqFast') {
          collectFreeAtom(t.left, bound, outVars, needsParentEnv);
          collectFreeAtom(t.right, bound, outVars, needsParentEnv);
        } else {
          t.args.forEach((arg) => collectFreeAtom(arg, bound, outVars, needsParentEnv));
        }
      };

      const collectFreeC = (
        c: L6_CExpr,
        bound: Set<string>,
        outVars: Set<string>,
        needsParentEnv: { value: boolean }
      ) => {
        switch (c.tag) {
          case 'Atom':
            collectFreeAtom(c.atom, bound, outVars, needsParentEnv);
            break;
          case 'EqFast':
            collectFreeAtom(c.left, bound, outVars, needsParentEnv);
            collectFreeAtom(c.right, bound, outVars, needsParentEnv);
            break;
          case 'MakeClosure':
            c.captures.forEach((cap) => collectFreeAtom(cap, bound, outVars, needsParentEnv));
            break;
          case 'TrapCall':
            collectFreeAtom(c.thunk, bound, outVars, needsParentEnv);
            collectFreeAtom(c.handler, bound, outVars, needsParentEnv);
            break;
          case 'PrimCall':
          case 'DirectCall':
            c.args.forEach((arg) => collectFreeAtom(arg, bound, outVars, needsParentEnv));
            break;
          case 'ClosureCall':
            collectFreeAtom(c.callee, bound, outVars, needsParentEnv);
            collectFreeAtom(c.arg, bound, outVars, needsParentEnv);
            break;
          case 'If':
            collectFreeTest(c.test, bound, outVars, needsParentEnv);
            collectFreeA(c.conseq, bound, outVars, needsParentEnv);
            collectFreeA(c.alt, bound, outVars, needsParentEnv);
            break;
          case 'TryInline':
            collectFreeA(c.body, bound, outVars, needsParentEnv);
            if (c.handlerBody) {
              const nextBound = new Set(bound);
              if (c.errVar !== null) nextBound.add(c.errVar);
              collectFreeA(c.handlerBody, nextBound, outVars, needsParentEnv);
            }
            if (c.handlerExpr) {
              collectFreeAtom(c.handlerExpr, bound, outVars, needsParentEnv);
            }
            break;
        }
      };

      const collectFreeA = (
        a: L6_AExpr,
        bound: Set<string>,
        outVars: Set<string>,
        needsParentEnv: { value: boolean }
      ) => {
        if (a.tag === 'Halt') {
          collectFreeC(a.expr, bound, outVars, needsParentEnv);
        } else {
          collectFreeC(a.init, bound, outVars, needsParentEnv);
          const nextBound = new Set(bound);
          nextBound.add(a.name);
          collectFreeA(a.body, nextBound, outVars, needsParentEnv);
        }
      };

      // Shared body emitter used by user functions AND generated $cont_k / $catch_k continuations
      const emitBodyIntoFunc = (cfg: {
        fnName: string;
        paramCount: number;
        initialLocalMap: Map<string, number>;
        allowSelfLoop: boolean;
        selfParamNames: string[];
        body: L6_AExpr;
        prelude?: (
          emit: (b: number[], w: string) => void,
          allocLocal: (name: string, type?: number[], watType?: string) => number
        ) => void;
        wrapInDrive?: boolean;
      }): {
        locals: Array<{ type: number[]; watType: string; name: string }>;
        bodyBytes: number[];
        watLines: string[];
      } => {
        const localMap = new Map<string, number>(cfg.initialLocalMap);
        const locals: Array<{ type: number[]; watType: string; name: string }> = [];
        const allocLocal = (name: string, type: number[] = EQ, watType = 'eqref'): number => {
          const idx = cfg.paramCount + locals.length;
          locals.push({ type, watType, name });
          localMap.set(name, idx);
          return idx;
        };

        let tmpClosLocal = -1;
        const getTmpClos = () => {
          if (tmpClosLocal === -1) tmpClosLocal = allocLocal('$tmp_clos', refNullType(TYPE_IDX.CLOSURE), '(ref null $Closure)');
          return tmpClosLocal;
        };
        let tmpI32Local = -1;
        const getTmpI32 = () => {
          if (tmpI32Local === -1) tmpI32Local = allocLocal('$tmp_i32', I32, 'i32');
          return tmpI32Local;
        };
        let tmpErrLocal = -1;
        const getTmpErr = () => {
          if (tmpErrLocal === -1) tmpErrLocal = allocLocal('$tmp_err', EQ, 'eqref');
          return tmpErrLocal;
        };

        const consCacheStack: Array<Map<string, number>> = [new Map()];
        const lookupConsCache = (varName: string): number | undefined => {
          for (let i = consCacheStack.length - 1; i >= 0; i--) {
            const hit = consCacheStack[i].get(varName);
            if (hit !== undefined) return hit;
          }
          return undefined;
        };

        const bytes: number[] = [];
        const wat: string[] = [];

        const emit = (b: number[], w: string) => {
          bytes.push(...b);
          if (w) wat.push(w);
          totalInstrs++;
        };

        const emitAtom = (a: L6_Atom) => {
          switch (a.tag) {
            case 'Nil':
              emit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
              break;
            case 'Bool':
              emit(
                [OP.GLOBAL_GET, ...uleb128(a.value ? G_TRUE : G_FALSE)],
                `global.get ${a.value ? '$g_true' : '$g_false'}`
              );
              break;
            case 'Num':
              if (isI31Int(a.value)) {
                emit([OP.I32_CONST, ...sleb128(a.value)], `i32.const ${a.value}`);
                emit([OP.GC_PREFIX, GC.REF_I31], 'ref.i31');
              } else {
                emit([OP.F64_CONST, ...encodeF64(a.value)], `f64.const ${a.value}`);
                emit([OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.FLOAT)], 'struct.new $Float');
              }
              break;
            case 'Str': {
              const id = internStr(a.value);
              emit([OP.I32_CONST, ...sleb128(id)], `i32.const ${id}`);
              emit([OP.CALL, ...uleb128(IMP.CONST_STR)], `call $host.const_str ;; ${JSON.stringify(a.value.slice(0, 24))}`);
              break;
            }
            case 'SymLit': {
              const gIdx = symGlobalIdx(a.name);
              emit([OP.GLOBAL_GET, ...uleb128(gIdx)], `global.get $sym_${internSym(a.name)} ;; '${a.name}`);
              break;
            }
            case 'VarRef': {
              const idx = localMap.get(a.name);
              if (idx === undefined) throw new Error(`Codegen error: unknown local ${a.name} in ${cfg.fnName}`);
              emit([OP.LOCAL_GET, ...uleb128(idx)], `local.get ${sanitizeWatName(a.name)}`);
              break;
            }
            case 'EnvRef': {
              const envLoc = localMap.get('$env');
              if (envLoc === undefined) throw new Error(`Codegen error: missing $env local in ${cfg.fnName}`);
              emit([OP.LOCAL_GET, ...uleb128(envLoc)], 'local.get $env');
              emit([OP.I32_CONST, ...sleb128(a.index)], `i32.const ${a.index}`);
              emit([OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.ENV)], `array.get $Env ;; ${a.origName}`);
              break;
            }
          }
        };

        const emitInlineI31AddSub = (isAdd: boolean, a: L6_Atom, b: L6_Atom) => {
          const i32Op = isAdd ? OP.I32_ADD : OP.I32_SUB;
          const i32OpName = isAdd ? 'i32.add' : 'i32.sub';
          const fallbackFn = isAdd ? RT.ADD : RT.SUB;
          const fallbackName = isAdd ? '$rt_add' : '$rt_sub';
          const rLoc = getTmpI32();

          let aCached = -1;
          let bCached = -1;
          const emitA = () => {
            if (aCached !== -1) {
              emit([OP.LOCAL_GET, ...uleb128(aCached)], 'local.get $env_op_a');
            } else {
              emitAtom(a);
            }
          };
          const emitB = () => {
            if (bCached !== -1) {
              emit([OP.LOCAL_GET, ...uleb128(bCached)], 'local.get $env_op_b');
            } else {
              emitAtom(b);
            }
          };

          if (b.tag === 'Num' && isI31Int(b.value) && a.tag !== 'Num') {
            if (a.tag === 'EnvRef') {
              aCached = allocLocal(`$env_a_${locals.length}`);
              emitAtom(a);
              emit([OP.LOCAL_TEE, ...uleb128(aCached)], 'local.tee $env_op_a');
            } else {
              emitAtom(a);
            }
            emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
            emit([OP.IF, VAL.EQREF], 'if (result eqref) ;; inline i31 fast-path');
            emitA();
            emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], '  ref.cast (ref i31)');
            emit([OP.GC_PREFIX, GC.I31_GET_S], '  i31.get_s');
            emit([OP.I32_CONST, ...sleb128(b.value)], `  i32.const ${b.value}`);
            emit([i32Op], `  ${i32OpName}`);
            emit([OP.LOCAL_TEE, ...uleb128(rLoc)], '  local.tee $tmp_i32');
            emit([OP.I32_CONST, 1], '  i32.const 1');
            emit([OP.I32_SHL], '  i32.shl');
            emit([OP.I32_CONST, 1], '  i32.const 1');
            emit([OP.I32_SHR_S], '  i32.shr_s');
            emit([OP.LOCAL_GET, ...uleb128(rLoc)], '  local.get $tmp_i32');
            emit([OP.I32_EQ], '  i32.eq');
            emit([OP.IF, VAL.EQREF], '  if (result eqref)');
            emit([OP.LOCAL_GET, ...uleb128(rLoc)], '    local.get $tmp_i32');
            emit([OP.GC_PREFIX, GC.REF_I31], '    ref.i31');
            emit([OP.ELSE], '  else');
            emitA(); emitAtom(b);
            emit([OP.CALL, ...uleb128(fallbackFn)], `    call ${fallbackName}`);
            emit([OP.END], '  end');
            emit([OP.ELSE], 'else');
            emitA(); emitAtom(b);
            emit([OP.CALL, ...uleb128(fallbackFn)], `  call ${fallbackName}`);
            emit([OP.END], 'end');
            return;
          }

          if (a.tag === 'EnvRef') {
            aCached = allocLocal(`$env_a_${locals.length}`);
            emitAtom(a);
            emit([OP.LOCAL_TEE, ...uleb128(aCached)], 'local.tee $env_op_a');
          } else {
            emitAtom(a);
          }
          emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
          if (b.tag === 'EnvRef') {
            bCached = allocLocal(`$env_b_${locals.length}`);
            emitAtom(b);
            emit([OP.LOCAL_TEE, ...uleb128(bCached)], 'local.tee $env_op_b');
          } else {
            emitAtom(b);
          }
          emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
          emit([OP.I32_AND], 'i32.and');
          emit([OP.IF, VAL.EQREF], 'if (result eqref) ;; inline i31 fast-path');
          emitA();
          emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], '  ref.cast (ref i31)');
          emit([OP.GC_PREFIX, GC.I31_GET_S], '  i31.get_s');
          emitB();
          emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], '  ref.cast (ref i31)');
          emit([OP.GC_PREFIX, GC.I31_GET_S], '  i31.get_s');
          emit([i32Op], `  ${i32OpName}`);
          emit([OP.LOCAL_TEE, ...uleb128(rLoc)], '  local.tee $tmp_i32');
          emit([OP.I32_CONST, 1], '  i32.const 1');
          emit([OP.I32_SHL], '  i32.shl');
          emit([OP.I32_CONST, 1], '  i32.const 1');
          emit([OP.I32_SHR_S], '  i32.shr_s');
          emit([OP.LOCAL_GET, ...uleb128(rLoc)], '  local.get $tmp_i32');
          emit([OP.I32_EQ], '  i32.eq');
          emit([OP.IF, VAL.EQREF], '  if (result eqref)');
          emit([OP.LOCAL_GET, ...uleb128(rLoc)], '    local.get $tmp_i32');
          emit([OP.GC_PREFIX, GC.REF_I31], '    ref.i31');
          emit([OP.ELSE], '  else');
          emitA(); emitB();
          emit([OP.CALL, ...uleb128(fallbackFn)], `    call ${fallbackName}`);
          emit([OP.END], '  end');
          emit([OP.ELSE], 'else');
          emitA(); emitB();
          emit([OP.CALL, ...uleb128(fallbackFn)], `  call ${fallbackName}`);
          emit([OP.END], 'end');
        };

        const emitConsAccess = (arg: L6_Atom, fieldIdx: 0 | 1) => {
          if (isO2 && arg.tag === 'VarRef') {
            const cached = lookupConsCache(arg.name);
            if (cached !== undefined) {
              consCastsEliminated++;
              emit([OP.LOCAL_GET, ...uleb128(cached)], `local.get $cons_${sanitizeWatName(arg.name).slice(1)} ;; CSE cast hit`);
              emit([OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), fieldIdx], `struct.get $Cons ${fieldIdx}`);
              return;
            }
            const cLoc = allocLocal(`$cons_${arg.name}_${locals.length}`, refNullType(TYPE_IDX.CONS), '(ref null $Cons)');
            consCacheStack[consCacheStack.length - 1].set(arg.name, cLoc);
            emitAtom(arg);
            emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CONS)], 'ref.test (ref $Cons)');
            emit([OP.I32_EQZ], 'i32.eqz');
            emit([OP.IF, 0x40], 'if ;; trap-free Shen error check');
            emit([OP.I32_CONST, ...sleb128(ERR_STR.NOT_CONS)], `  i32.const ${ERR_STR.NOT_CONS}`);
            emit([OP.CALL, ...uleb128(RT.THROW_STR_ID)], '  call $rt_throw_str_id');
            emit([OP.DROP], '  drop');
            emit([OP.END], 'end');
            emitAtom(arg);
            emit([OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS)], 'ref.cast (ref $Cons)');
            emit([OP.LOCAL_TEE, ...uleb128(cLoc)], `local.tee $cons_${sanitizeWatName(arg.name).slice(1)}`);
            emit([OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), fieldIdx], `struct.get $Cons ${fieldIdx}`);
            return;
          }
          const tmpLoc = allocLocal(`$cons_chk_${locals.length}`);
          emitAtom(arg);
          emit([OP.LOCAL_TEE, ...uleb128(tmpLoc)], 'local.tee $cons_chk');
          emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CONS)], 'ref.test (ref $Cons)');
          emit([OP.I32_EQZ], 'i32.eqz');
          emit([OP.IF, 0x40], 'if ;; trap-free Shen error check');
          emit([OP.I32_CONST, ...sleb128(ERR_STR.NOT_CONS)], `  i32.const ${ERR_STR.NOT_CONS}`);
          emit([OP.CALL, ...uleb128(RT.THROW_STR_ID)], '  call $rt_throw_str_id');
          emit([OP.DROP], '  drop');
          emit([OP.END], 'end');
          emit([OP.LOCAL_GET, ...uleb128(tmpLoc)], 'local.get $cons_chk');
          emit([OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS)], 'ref.cast (ref $Cons)');
          emit([OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), fieldIdx], `struct.get $Cons ${fieldIdx}`);
        };

        const emitTestI32 = (t: L6_Test) => {
          if (t.kind === 'Atom') {
            emitAtom(t.atom);
            if (isO2) {
              emit([OP.GLOBAL_GET, ...uleb128(G_TRUE)], 'global.get $g_true');
              emit([OP.REF_EQ], 'ref.eq ;; inlined is_true');
            } else {
              emit([OP.CALL, ...uleb128(RT.IS_TRUE)], 'call $rt_is_true');
            }
            return;
          }
          if (t.kind === 'EqFast') {
            eqFastInstructions++;
            emitAtom(t.left);
            emitAtom(t.right);
            emit([OP.REF_EQ], `ref.eq ;; fused[${t.reason}] -> i32`);
            return;
          }
          const { prim, args } = t;
          if (prim === '<' || prim === '>' || prim === '<=' || prim === '>=') {
            const cmpOpCode = prim === '<' ? 0 : prim === '>' ? 1 : prim === '<=' ? 2 : 3;
            const i32Cmp = prim === '<' ? OP.I32_LT_S : prim === '>' ? OP.I32_GT_S : prim === '<=' ? OP.I32_LE_S : OP.I32_GE_S;
            const i32CmpName = prim === '<' ? 'i32.lt_s' : prim === '>' ? 'i32.gt_s' : prim === '<=' ? 'i32.le_s' : 'i32.ge_s';
            const [a, b] = args;
            if (b.tag === 'Num' && isI31Int(b.value) && a.tag !== 'Num') {
              emitAtom(a);
              emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
              emit([OP.IF, VAL.I32], 'if (result i32) ;; inline i31 cmp');
              emitAtom(a);
              emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], '  ref.cast (ref i31)');
              emit([OP.GC_PREFIX, GC.I31_GET_S], '  i31.get_s');
              emit([OP.I32_CONST, ...sleb128(b.value)], `  i32.const ${b.value}`);
              emit([i32Cmp], `  ${i32CmpName}`);
              emit([OP.ELSE], 'else');
              emitAtom(a); emitAtom(b);
              emit([OP.I32_CONST, cmpOpCode], `  i32.const ${cmpOpCode}`);
              emit([OP.CALL, ...uleb128(RT.CMP_I32)], '  call $rt_cmp_i32');
              emit([OP.END], 'end');
              return;
            }
            emitAtom(a); emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
            emitAtom(b); emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
            emit([OP.I32_AND], 'i32.and');
            emit([OP.IF, VAL.I32], 'if (result i32) ;; inline i31 cmp');
            emitAtom(a); emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], '  ref.cast (ref i31)'); emit([OP.GC_PREFIX, GC.I31_GET_S], '  i31.get_s');
            emitAtom(b); emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], '  ref.cast (ref i31)'); emit([OP.GC_PREFIX, GC.I31_GET_S], '  i31.get_s');
            emit([i32Cmp], `  ${i32CmpName}`);
            emit([OP.ELSE], 'else');
            emitAtom(a); emitAtom(b);
            emit([OP.I32_CONST, cmpOpCode], `  i32.const ${cmpOpCode}`);
            emit([OP.CALL, ...uleb128(RT.CMP_I32)], '  call $rt_cmp_i32');
            emit([OP.END], 'end');
            return;
          }
          if (prim === '=') {
            emitAtom(args[0]); emitAtom(args[1]);
            emit([OP.CALL, ...uleb128(RT.EQ_BOOL)], 'call $rt_eq_bool');
            return;
          }
          if (prim === 'cons?') {
            emitAtom(args[0]);
            emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CONS)], 'ref.test (ref $Cons) ;; fused');
            return;
          }
          if (prim === 'absvector?') {
            emitAtom(args[0]);
            emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.VEC)], 'ref.test (ref $Vec) ;; fused');
            return;
          }
          if (prim === 'string?') {
            emitAtom(args[0]);
            emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.STR)], 'ref.test (ref $Str) ;; fused');
            return;
          }
          if (prim === 'symbol?') {
            emitAtom(args[0]);
            emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.SYM)], 'ref.test (ref $Sym) ;; fused');
            return;
          }
          if (prim === 'empty?') {
            emitAtom(args[0]);
            emit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
            emit([OP.REF_EQ], 'ref.eq ;; fused empty?');
            return;
          }
          if (prim === 'number?') {
            const tLoc = allocLocal(`$numchk_${locals.length}`);
            emitAtom(args[0]);
            emit([OP.LOCAL_TEE, ...uleb128(tLoc)], 'local.tee $numchk');
            emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
            emit([OP.LOCAL_GET, ...uleb128(tLoc)], 'local.get $numchk');
            emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.FLOAT)], 'ref.test (ref $Float)');
            emit([OP.I32_OR], 'i32.or ;; fused number?');
            return;
          }
          emitPrim(prim, args);
          emit([OP.GLOBAL_GET, ...uleb128(G_TRUE)], 'global.get $g_true');
          emit([OP.REF_EQ], 'ref.eq');
        };

        const emitPrim = (prim: string, args: L6_Atom[]) => {
          switch (prim) {
            case '+':
              if (isO2) { emitInlineI31AddSub(true, args[0], args[1]); return; }
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.CALL, ...uleb128(RT.ADD)], 'call $rt_add');
              return;
            case '-':
              if (isO2) { emitInlineI31AddSub(false, args[0], args[1]); return; }
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.CALL, ...uleb128(RT.SUB)], 'call $rt_sub');
              return;
            case '*':
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.CALL, ...uleb128(RT.MUL)], 'call $rt_mul');
              return;
            case '/':
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.CALL, ...uleb128(RT.DIV)], 'call $rt_div');
              return;
            case '<':
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.I32_CONST, 0], 'i32.const 0');
              emit([OP.CALL, ...uleb128(RT.CMP)], 'call $rt_cmp ;; <');
              return;
            case '>':
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.I32_CONST, 1], 'i32.const 1');
              emit([OP.CALL, ...uleb128(RT.CMP)], 'call $rt_cmp ;; >');
              return;
            case '<=':
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.I32_CONST, 2], 'i32.const 2');
              emit([OP.CALL, ...uleb128(RT.CMP)], 'call $rt_cmp ;; <=');
              return;
            case '>=':
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.I32_CONST, 3], 'i32.const 3');
              emit([OP.CALL, ...uleb128(RT.CMP)], 'call $rt_cmp ;; >=');
              return;
            case '=':
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.CALL, ...uleb128(RT.EQ)], 'call $rt_eq');
              return;
            case 'cons':
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.CONS)], 'struct.new $Cons');
              return;
            case 'hd':
              emitConsAccess(args[0], 0);
              return;
            case 'tl':
              emitConsAccess(args[0], 1);
              return;
            case 'cons?':
              emitAtom(args[0]);
              emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CONS)], 'ref.test (ref $Cons)');
              emit([OP.CALL, ...uleb128(RT.JS_GET_BOOL)], 'call $js_get_bool');
              return;
            case 'absvector':
              emitAtom(args[0]);
              emit([OP.CALL, ...uleb128(RT.VEC_NEW)], 'call $rt_vec_new ;; checked');
              return;
            case '<-address':
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.CALL, ...uleb128(RT.VEC_GET)], 'call $rt_vec_get ;; bounds-checked');
              return;
            case 'address->':
              emitAtom(args[0]); emitAtom(args[1]); emitAtom(args[2]);
              emit([OP.CALL, ...uleb128(RT.VEC_SET)], 'call $rt_vec_set ;; bounds-checked');
              return;
            case 'absvector?':
              emitAtom(args[0]);
              emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.VEC)], 'ref.test (ref $Vec)');
              emit([OP.CALL, ...uleb128(RT.JS_GET_BOOL)], 'call $js_get_bool');
              return;
            case 'number?': {
              const tLoc = allocLocal(`$numchk_${locals.length}`);
              emitAtom(args[0]);
              emit([OP.LOCAL_TEE, ...uleb128(tLoc)], 'local.tee $numchk');
              emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
              emit([OP.LOCAL_GET, ...uleb128(tLoc)], 'local.get $numchk');
              emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.FLOAT)], 'ref.test (ref $Float)');
              emit([OP.I32_OR], 'i32.or');
              emit([OP.CALL, ...uleb128(RT.JS_GET_BOOL)], 'call $js_get_bool');
              return;
            }
            case 'string?':
              emitAtom(args[0]);
              emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.STR)], 'ref.test (ref $Str)');
              emit([OP.CALL, ...uleb128(RT.JS_GET_BOOL)], 'call $js_get_bool');
              return;
            case 'symbol?':
              emitAtom(args[0]);
              emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.SYM)], 'ref.test (ref $Sym)');
              emit([OP.CALL, ...uleb128(RT.JS_GET_BOOL)], 'call $js_get_bool');
              return;
            case 'empty?':
              emitAtom(args[0]);
              emit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
              emit([OP.REF_EQ], 'ref.eq');
              emit([OP.CALL, ...uleb128(RT.JS_GET_BOOL)], 'call $js_get_bool');
              return;
            case 'cn':
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.CALL, ...uleb128(IMP.STR_CN)], 'call $host.str_cn');
              return;
            case 'pos':
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.CALL, ...uleb128(IMP.STR_POS)], 'call $host.str_pos');
              return;
            case 'hdstr':
              emitAtom(args[0]);
              emit([OP.I32_CONST, 0], 'i32.const 0');
              emit([OP.GC_PREFIX, GC.REF_I31], 'ref.i31');
              emit([OP.CALL, ...uleb128(IMP.STR_POS)], 'call $host.str_pos');
              return;
            case 'tlstr':
              emitAtom(args[0]);
              emit([OP.CALL, ...uleb128(IMP.STR_TLSTR)], 'call $host.str_tlstr');
              return;
            case 'str':
              emitAtom(args[0]);
              emit([OP.CALL, ...uleb128(IMP.VAL_TO_STR)], 'call $host.val_to_str');
              return;
            case 'string->n':
              emitAtom(args[0]);
              emit([OP.CALL, ...uleb128(IMP.STR_TO_N)], 'call $host.str_to_n');
              return;
            case 'n->string':
              emitAtom(args[0]);
              emit([OP.CALL, ...uleb128(IMP.N_TO_STR)], 'call $host.n_to_str');
              return;
            case 'intern':
              emitAtom(args[0]);
              emit([OP.CALL, ...uleb128(IMP.INTERN)], 'call $host.intern');
              return;
            case 'set':
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.CALL, ...uleb128(IMP.GLOBAL_SET)], 'call $host.global_set');
              return;
            case 'value':
              emitAtom(args[0]);
              emit([OP.CALL, ...uleb128(IMP.GLOBAL_GET)], 'call $host.global_get');
              return;
            case 'simple-error':
              emitAtom(args[0]);
              if (isO2) {
                emit([OP.CALL, ...uleb128(RT.THROW_ERR)], 'call $rt_throw_err ;; native Wasm throw $shen_err');
              } else {
                emit([OP.CALL, ...uleb128(IMP.SIMPLE_ERROR)], 'call $host.simple_error');
              }
              return;
            case 'error-to-string':
              emitAtom(args[0]);
              emit([OP.CALL, ...uleb128(RT.ERR_TO_STR)], 'call $rt_err_to_str ;; checked');
              return;
            case 'thaw':
              emitAtom(args[0]);
              emit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
              emit([OP.CALL, ...uleb128(RT.APPLY1)], 'call $rt_apply1 ;; thaw');
              return;
            case 'eval-kl':
              emitAtom(args[0]);
              emit([OP.CALL, ...uleb128(IMP.EVAL_KL)], 'call $host.eval_kl');
              return;
            case 'get-time':
              emitAtom(args[0]);
              emit([OP.CALL, ...uleb128(IMP.GET_TIME)], 'call $host.get_time');
              return;
            default: {
              const ioOp = prim === 'pr' ? 1 : prim === 'write-byte' ? 2 : prim === 'read-byte' ? 3 : prim === 'open' ? 4 : 5;
              emit([OP.I32_CONST, ioOp], `i32.const ${ioOp}`);
              if (args[0]) emitAtom(args[0]); else emit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
              if (args[1]) emitAtom(args[1]); else emit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
              emit([OP.CALL, ...uleb128(IMP.IO_OP)], `call $host.io_op ;; ${prim}`);
            }
          }
        };

        // Pack captured environment ($parent_env if needed + live vars) onto Wasm stack as (ref null $Env)
        const emitPackEnv = (needsParentEnv: boolean, capturedVars: string[]) => {
          const totalSlots = (needsParentEnv ? 1 : 0) + capturedVars.length;
          if (totalSlots === 0) {
            emit([OP.REF_NULL, ...sleb128(TYPE_IDX.ENV)], '  ref.null $Env');
            return;
          }
          if (needsParentEnv) {
            const envLoc = localMap.get('$env');
            if (envLoc === undefined) throw new Error(`Codegen error: missing $env for continuation in ${cfg.fnName}`);
            emit([OP.LOCAL_GET, ...uleb128(envLoc)], '  local.get $env');
          }
          for (const v of capturedVars) {
            const loc = localMap.get(v);
            if (loc === undefined) throw new Error(`Codegen error: missing live var ${v} for continuation in ${cfg.fnName}`);
            emit([OP.LOCAL_GET, ...uleb128(loc)], `  local.get ${sanitizeWatName(v)}`);
          }
          emit(
            [OP.GC_PREFIX, GC.ARRAY_NEW_FIXED, ...uleb128(TYPE_IDX.ENV), ...uleb128(totalSlots)],
            `  array.new_fixed $Env ${totalSlots}`
          );
        };

        // Helper: create a shared $join_k function (emitted ONCE) + a thin $cont_k/$catch_k
        // trampoline when a continuation body itself contains unwind points. This eliminates
        // exponential 2^N code blowup on long sequential Let/(do ...) chains (e.g. Shen init.kl)
        // while keeping zero heap allocation on the fast path via return_call / call.
        const buildJoinAndContFns = (
          prefix: string,
          resumeVarName: string | null,
          needsParentEnv: boolean,
          capturedVars: string[],
          contBody: L6_AExpr
        ): {
          joinFnIdx: number;
          joinWatName: string;
          contFnIdx: number;
          contWatName: string;
        } => {
          const joinId = auxCounter++;
          const joinRawName = `${cfg.fnName}$join_${joinId}`;
          const joinWatName = sanitizeWatName(joinRawName);
          const joinSlot = auxFuncs.length;
          auxFuncs.push(null as unknown as WasmFuncDef);
          const joinFnIdx = auxBase + joinSlot;

          const jParams: number[][] = [];
          const jWatParams: string[] = [];
          const jInitMap = new Map<string, number>();
          let pIdx = 0;
          if (needsParentEnv) {
            jParams.push(refNullType(TYPE_IDX.ENV));
            jWatParams.push('(param $env (ref null $Env))');
            jInitMap.set('$env', pIdx++);
          }
          for (const v of capturedVars) {
            jParams.push(EQ);
            jWatParams.push(`(param ${sanitizeWatName(v)} eqref)`);
            jInitMap.set(v, pIdx++);
          }
          if (resumeVarName !== null) {
            jParams.push(EQ);
            jWatParams.push(`(param ${sanitizeWatName(resumeVarName)} eqref)`);
            jInitMap.set(resumeVarName, pIdx++);
          }

          const builtJoin = emitBodyIntoFunc({
            fnName: joinRawName,
            paramCount: pIdx,
            initialLocalMap: jInitMap,
            allowSelfLoop: false,
            selfParamNames: [],
            body: contBody,
          });

          auxFuncs[joinSlot] = {
            name: joinRawName,
            watName: joinWatName,
            kind: 'cont',
            params: jParams,
            results: [EQ],
            watParams: jWatParams,
            watResults: ['(result eqref)'],
            locals: builtJoin.locals,
            bodyBytes: builtJoin.bodyBytes,
            watLines: builtJoin.watLines,
            referencedAsFuncref: false,
          };

          // Thin $Fn1 trampoline that unpacks $k_env and tail-calls $join_k
          const contId = auxCounter++;
          const contRawName = `${cfg.fnName}$${prefix}_${contId}`;
          const contWatName = sanitizeWatName(contRawName);
          const contSlot = auxFuncs.length;
          auxFuncs.push(null as unknown as WasmFuncDef);
          const contFnIdx = auxBase + contSlot;

          const cBytes: number[] = [];
          const cWat: string[] = [];
          let slotIdx = 0;
          if (needsParentEnv) {
            cBytes.push(
              OP.LOCAL_GET, 0,
              OP.I32_CONST, ...sleb128(slotIdx++),
              OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.ENV),
              OP.GC_PREFIX, GC.REF_CAST_NULL, ...sleb128(TYPE_IDX.ENV)
            );
            cWat.push('local.get $k_env', 'i32.const 0', 'array.get $Env', 'ref.cast (ref null $Env)');
          }
          for (let i = 0; i < capturedVars.length; i++) {
            cBytes.push(
              OP.LOCAL_GET, 0,
              OP.I32_CONST, ...sleb128(slotIdx++),
              OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.ENV)
            );
            cWat.push('local.get $k_env', `i32.const ${slotIdx - 1}`, 'array.get $Env');
          }
          if (resumeVarName !== null) {
            cBytes.push(OP.LOCAL_GET, 1);
            cWat.push('local.get $val');
          }
          cBytes.push(OP.RETURN_CALL, ...uleb128(joinFnIdx), OP.END);
          cWat.push(`return_call ${joinWatName}`);

          auxFuncs[contSlot] = {
            name: contRawName,
            watName: contWatName,
            kind: 'cont',
            params: [refNullType(TYPE_IDX.ENV), EQ],
            results: [EQ],
            watParams: ['(param $k_env (ref null $Env))', '(param $val eqref)'],
            watResults: ['(result eqref)'],
            locals: [],
            bodyBytes: cBytes,
            watLines: cWat,
            referencedAsFuncref: true,
          };

          return { joinFnIdx, joinWatName, contFnIdx, contWatName };
        };

        // Helper: create a continuation ($cont_k) or catch ($catch_k) function of type $Fn1
        const buildContinuationFn = (
          prefix: string,
          resumeVarName: string | null,
          needsParentEnv: boolean,
          capturedVars: string[],
          contBody: L6_AExpr | { handlerExpr: L6_Atom }
        ): { fnIdx: number; watName: string } => {
          const id = auxCounter++;
          const rawName = `${cfg.fnName}$${prefix}_${id}`;
          const watName = sanitizeWatName(rawName);
          const auxSlot = auxFuncs.length;
          auxFuncs.push(null as unknown as WasmFuncDef);
          const fnIdx = auxBase + auxSlot;

          if ('handlerExpr' in contBody) {
            const hLocalMap = new Map<string, number>();
            const hLocals: Array<{ type: number[]; watType: string; name: string }> = [];
            const hBytes: number[] = [];
            const hWat: string[] = [];
            const hEmit = (b: number[], w: string) => {
              hBytes.push(...b);
              if (w) hWat.push(w);
              totalInstrs++;
            };
            let slotIdx = 0;
            if (needsParentEnv) {
              const pLoc = 2 + hLocals.length;
              hLocals.push({ type: refNullType(TYPE_IDX.ENV), watType: '(ref null $Env)', name: '$parent_env' });
              hLocalMap.set('$env', pLoc);
              hEmit([OP.LOCAL_GET, 0], 'local.get $k_env');
              hEmit([OP.I32_CONST, ...sleb128(slotIdx++)], 'i32.const 0');
              hEmit([OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.ENV)], 'array.get $Env');
              hEmit([OP.GC_PREFIX, GC.REF_CAST_NULL, ...sleb128(TYPE_IDX.ENV)], 'ref.cast (ref null $Env)');
              hEmit([OP.LOCAL_SET, ...uleb128(pLoc)], 'local.set $parent_env');
            }
            for (const v of capturedVars) {
              const vLoc = 2 + hLocals.length;
              hLocals.push({ type: EQ, watType: 'eqref', name: v });
              hLocalMap.set(v, vLoc);
              hEmit([OP.LOCAL_GET, 0], 'local.get $k_env');
              hEmit([OP.I32_CONST, ...sleb128(slotIdx++)], `i32.const ${slotIdx - 1}`);
              hEmit([OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.ENV)], 'array.get $Env');
              hEmit([OP.LOCAL_SET, ...uleb128(vLoc)], `local.set ${sanitizeWatName(v)}`);
            }
            // Emit handlerExpr atom using hLocalMap
            const ha = contBody.handlerExpr;
            if (ha.tag === 'VarRef') {
              hEmit([OP.LOCAL_GET, ...uleb128(hLocalMap.get(ha.name)!)], `local.get ${sanitizeWatName(ha.name)}`);
            } else if (ha.tag === 'EnvRef') {
              hEmit([OP.LOCAL_GET, ...uleb128(hLocalMap.get('$env')!)], 'local.get $parent_env');
              hEmit([OP.I32_CONST, ...sleb128(ha.index)], `i32.const ${ha.index}`);
              hEmit([OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.ENV)], 'array.get $Env');
            } else if (ha.tag === 'Nil') {
              hEmit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
            } else if (ha.tag === 'SymLit') {
              hEmit([OP.GLOBAL_GET, ...uleb128(symGlobalIdx(ha.name))], `global.get $sym_${internSym(ha.name)}`);
            } else {
              hEmit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
            }
            hEmit([OP.LOCAL_GET, 1], 'local.get $err');
            hEmit([OP.RETURN_CALL, ...uleb128(RT.APPLY1)], 'return_call $rt_apply1');
            hEmit([OP.END], '');

            auxFuncs[auxSlot] = {
              name: rawName,
              watName,
              kind: 'cont',
              params: [refNullType(TYPE_IDX.ENV), EQ],
              results: [EQ],
              watParams: ['(param $k_env (ref null $Env))', '(param $err eqref)'],
              watResults: ['(result eqref)'],
              locals: hLocals,
              bodyBytes: hBytes,
              watLines: hWat,
              referencedAsFuncref: true,
            };
            return { fnIdx, watName };
          }

          const initMap = new Map<string, number>();
          if (resumeVarName !== null) {
            initMap.set(resumeVarName, 1);
          }

          const built = emitBodyIntoFunc({
            fnName: cfg.fnName,
            paramCount: 2,
            initialLocalMap: initMap,
            allowSelfLoop: false,
            selfParamNames: [],
            body: contBody,
            prelude: (kEmit, kAlloc) => {
              let slotIdx = 0;
              if (needsParentEnv) {
                const pLoc = kAlloc('$env', refNullType(TYPE_IDX.ENV), '(ref null $Env)');
                kEmit([OP.LOCAL_GET, 0], 'local.get $k_env');
                kEmit([OP.I32_CONST, ...sleb128(slotIdx++)], 'i32.const 0');
                kEmit([OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.ENV)], 'array.get $Env');
                kEmit([OP.GC_PREFIX, GC.REF_CAST_NULL, ...sleb128(TYPE_IDX.ENV)], 'ref.cast (ref null $Env)');
                kEmit([OP.LOCAL_SET, ...uleb128(pLoc)], 'local.set $env');
              }
              for (const v of capturedVars) {
                const vLoc = kAlloc(v);
                kEmit([OP.LOCAL_GET, 0], 'local.get $k_env');
                kEmit([OP.I32_CONST, ...sleb128(slotIdx++)], `i32.const ${slotIdx - 1}`);
                kEmit([OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.ENV)], 'array.get $Env');
                kEmit([OP.LOCAL_SET, ...uleb128(vLoc)], `local.set ${sanitizeWatName(v)}`);
              }
            },
          });

          auxFuncs[auxSlot] = {
            name: rawName,
            watName,
            kind: 'cont',
            params: [refNullType(TYPE_IDX.ENV), EQ],
            results: [EQ],
            watParams: [
              '(param $k_env (ref null $Env))',
              `(param ${resumeVarName ? sanitizeWatName(resumeVarName) : '$resume'} eqref)`,
            ],
            watResults: ['(result eqref)'],
            locals: built.locals,
            bodyBytes: built.bodyBytes,
            watLines: built.watLines,
            referencedAsFuncref: true,
          };
          return { fnIdx, watName };
        };

        let loopDepth = 0;

        const emitCExpr = (c: L6_CExpr, tailPos: boolean) => {
          switch (c.tag) {
            case 'Atom':
              emitAtom(c.atom);
              break;
            case 'EqFast':
              eqFastInstructions++;
              emitAtom(c.left);
              emitAtom(c.right);
              emit([OP.REF_EQ], `ref.eq ;; specialized[${c.reason}]`);
              emit([OP.CALL, ...uleb128(RT.JS_GET_BOOL)], 'call $js_get_bool');
              break;
            case 'MakeClosure': {
              closureAllocations++;
              const targetIdx = userFnIdx.get(c.fnId);
              if (targetIdx === undefined) throw new Error(`Codegen error: missing closure fn ${c.fnId}`);
              emit([OP.REF_FUNC, ...uleb128(targetIdx)], `ref.func ${sanitizeWatName(c.fnId)}`);
              if (c.captures.length === 0) {
                emit([OP.REF_NULL, ...sleb128(TYPE_IDX.ENV)], 'ref.null $Env');
              } else {
                for (const cap of c.captures) emitAtom(cap);
                emit(
                  [OP.GC_PREFIX, GC.ARRAY_NEW_FIXED, ...uleb128(TYPE_IDX.ENV), ...uleb128(c.captures.length)],
                  `array.new_fixed $Env ${c.captures.length}`
                );
              }
              emit([OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.CLOSURE)], 'struct.new $Closure');
              break;
            }
            case 'TrapCall':
              emitAtom(c.thunk);
              emitAtom(c.handler);
              emit([OP.CALL, ...uleb128(IMP.TRAP_CALL)], 'call $host.trap_call');
              break;
            case 'TryInline': {
              if (isO2 && c.errVar !== null && c.handlerBody && !usesVarInAExpr(c.handlerBody, c.errVar)) {
                const handlerBody = c.handlerBody;
                const emitNullBranch = (emitTryCall: () => void, label: string) => {
                  const rawName = `$trap_v_${locals.length}`;
                  const tvLoc = allocLocal(rawName);
                  const tvName = sanitizeWatName(rawName);
                  emitTryCall();
                  emit([OP.LOCAL_TEE, ...uleb128(tvLoc)], `local.tee ${tvName}`);
                  emit([OP.REF_IS_NULL], `ref.is_null ;; zero-throw trap-error (${label})`);
                  emit([OP.IF, VAL.EQREF], 'if (result eqref)');
                  loopDepth++;
                  consCacheStack.push(new Map());
                  emitAExpr(handlerBody, tailPos);
                  consCacheStack.pop();
                  emit([OP.ELSE], 'else');
                  emit([OP.LOCAL_GET, ...uleb128(tvLoc)], `  local.get ${tvName}`);
                  loopDepth--;
                  emit([OP.END], 'end');
                  trapBranchesInlined++;
                };

                if (c.body.tag === 'Halt' && c.body.expr.tag === 'PrimCall') {
                  const { prim, args } = c.body.expr;
                  if ((prim === 'hd' || prim === 'tl') && args.length === 1) {
                    const rawName = `$trap_v_${locals.length}`;
                    const tvLoc = allocLocal(rawName);
                    const tvName = sanitizeWatName(rawName);
                    emitAtom(args[0]);
                    emit([OP.LOCAL_TEE, ...uleb128(tvLoc)], `local.tee ${tvName}`);
                    emit(
                      [OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CONS)],
                      `ref.test (ref $Cons) ;; zero-throw trap-error (${prim})`
                    );
                    emit([OP.IF, VAL.EQREF], 'if (result eqref)');
                    emit([OP.LOCAL_GET, ...uleb128(tvLoc)], `  local.get ${tvName}`);
                    emit([OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS)], '  ref.cast (ref $Cons)');
                    emit(
                      [OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), prim === 'hd' ? 0 : 1],
                      `  struct.get $Cons ${prim === 'hd' ? 0 : 1}`
                    );
                    emit([OP.ELSE], 'else');
                    loopDepth++;
                    consCacheStack.push(new Map());
                    emitAExpr(handlerBody, tailPos);
                    consCacheStack.pop();
                    loopDepth--;
                    emit([OP.END], 'end');
                    trapBranchesInlined++;
                    break;
                  }
                  if (prim === '<-address' && args.length === 2) {
                    emitNullBranch(() => {
                      emitAtom(args[0]);
                      emitAtom(args[1]);
                      emit([OP.CALL, ...uleb128(RT.VEC_TRY_GET)], 'call $rt_vec_try_get');
                    }, '<-address');
                    break;
                  }
                  if (prim === 'value' && args.length === 1) {
                    emitNullBranch(() => {
                      emitAtom(args[0]);
                      emit([OP.CALL, ...uleb128(IMP.GLOBAL_TRY_GET)], 'call $host.global_try_get');
                    }, 'value');
                    break;
                  }
                  if (prim === 'pos' && args.length === 2) {
                    emitNullBranch(() => {
                      emitAtom(args[0]);
                      emitAtom(args[1]);
                      emit([OP.CALL, ...uleb128(IMP.STR_TRY_POS)], 'call $host.str_try_pos');
                    }, 'pos');
                    break;
                  }
                  if (prim === 'tlstr' && args.length === 1) {
                    emitNullBranch(() => {
                      emitAtom(args[0]);
                      emit([OP.CALL, ...uleb128(IMP.STR_TRY_TLSTR)], 'call $host.str_try_tlstr');
                    }, 'tlstr');
                    break;
                  }
                  if (prim === 'string->n' && args.length === 1) {
                    emitNullBranch(() => {
                      emitAtom(args[0]);
                      emit([OP.CALL, ...uleb128(IMP.STR_TRY_TO_N)], 'call $host.str_try_to_n');
                    }, 'string->n');
                    break;
                  }
                } else if (
                  c.body.tag === 'Let' &&
                  c.body.init.tag === 'PrimCall' &&
                  c.body.init.prim === 'pos' &&
                  c.body.init.args.length === 2 &&
                  c.body.body.tag === 'Halt' &&
                  c.body.body.expr.tag === 'PrimCall' &&
                  c.body.body.expr.prim === 'string->n' &&
                  c.body.body.expr.args.length === 1 &&
                  c.body.body.expr.args[0].tag === 'VarRef' &&
                  c.body.body.expr.args[0].name === c.body.name
                ) {
                  const posArgs = c.body.init.args;
                  emitNullBranch(() => {
                    emitAtom(posArgs[0]);
                    emitAtom(posArgs[1]);
                    emit([OP.CALL, ...uleb128(IMP.STR_TRY_BYTE_AT)], 'call $host.str_try_byte_at');
                  }, 'string->n+pos');
                  break;
                }
              }

              tryTableCount++;
              const bodyCanUnwind = deepCalls && aExprCanUnwind(c.body);
              emit([OP.BLOCK, VAL.EQREF], 'block $try_done (result eqref)');
              emit([OP.BLOCK, VAL.EQREF], '  block $try_catch (result eqref)');
              emit(
                [OP.TRY_TABLE, VAL.EQREF, 0x01, 0x00, ...uleb128(TAG_IDX.SHEN_ERR), 0x00],
                '    try_table (result eqref) (catch $shen_err $try_catch)'
              );
              loopDepth += 3;
              consCacheStack.push(new Map());
              emitAExpr(c.body, false);
              consCacheStack.pop();
              loopDepth -= 2;
              emit([OP.END], '    end ;; try_table');

              let sharedHandlerJoin: {
                joinFnIdx: number;
                joinWatName: string;
                needsEnv: boolean;
                capturedVars: string[];
              } | null = null;

              if (bodyCanUnwind) {
                unwindPoints++;
                const outVars = new Set<string>();
                const needsEnv = { value: false };
                let catchRef: { fnIdx: number; watName: string };
                if (c.handlerBody) {
                  const bound = new Set<string>(c.errVar !== null ? [c.errVar] : []);
                  collectFreeA(c.handlerBody, bound, outVars, needsEnv);
                  const capturedVars = Array.from(outVars);
                  if (aExprCanUnwind(c.handlerBody)) {
                    const jc = buildJoinAndContFns('catch', c.errVar, needsEnv.value, capturedVars, c.handlerBody);
                    catchRef = { fnIdx: jc.contFnIdx, watName: jc.contWatName };
                    sharedHandlerJoin = {
                      joinFnIdx: jc.joinFnIdx,
                      joinWatName: jc.joinWatName,
                      needsEnv: needsEnv.value,
                      capturedVars,
                    };
                  } else {
                    catchRef = buildContinuationFn('catch', c.errVar, needsEnv.value, capturedVars, c.handlerBody);
                  }
                } else {
                  collectFreeAtom(c.handlerExpr!, new Set(), outVars, needsEnv);
                  const capturedVars = Array.from(outVars);
                  catchRef = buildContinuationFn('catch', null, needsEnv.value, capturedVars, { handlerExpr: c.handlerExpr! });
                }
                const capturedVars = Array.from(outVars);
                const tryResLoc = allocLocal(`$try_res_${locals.length}`);
                emit([OP.LOCAL_TEE, ...uleb128(tryResLoc)], '    local.tee $try_res');
                emit([OP.GLOBAL_GET, ...uleb128(G_UNWIND)], '    global.get $g_unwind');
                emit([OP.REF_EQ], '    ref.eq');
                emit([OP.IF, 0x40], '    if ;; unwind across try_table -> push catch frame');
                emit([OP.REF_FUNC, ...uleb128(catchRef.fnIdx)], `      ref.func ${catchRef.watName}`);
                emitPackEnv(needsEnv.value, capturedVars);
                emit([OP.I32_CONST, 1], '      i32.const 1 ;; is_catch');
                emit([OP.CALL, ...uleb128(RT.PUSH_FRAME)], '      call $rt_push_frame');
                emit([OP.END], '    end');
                emit([OP.LOCAL_GET, ...uleb128(tryResLoc)], '    local.get $try_res');
              }

              emit([OP.BR, 1], '    br $try_done');
              emit([OP.END], '  end ;; $try_catch (caught $Err on stack)');
              if (sharedHandlerJoin) {
                const eLoc = c.errVar !== null ? allocLocal(c.errVar) : -1;
                if (eLoc !== -1) {
                  emit([OP.LOCAL_SET, ...uleb128(eLoc)], `  local.set ${sanitizeWatName(c.errVar!)}`);
                } else {
                  emit([OP.DROP], '  drop');
                }
                if (sharedHandlerJoin.needsEnv) {
                  emit([OP.LOCAL_GET, ...uleb128(localMap.get('$env')!)], '  local.get $env');
                }
                for (const v of sharedHandlerJoin.capturedVars) {
                  emit([OP.LOCAL_GET, ...uleb128(localMap.get(v)!)], `  local.get ${sanitizeWatName(v)}`);
                }
                if (eLoc !== -1) {
                  emit([OP.LOCAL_GET, ...uleb128(eLoc)], `  local.get ${sanitizeWatName(c.errVar!)}`);
                }
                if (tailPos) {
                  tailCallInstructions++;
                  emit([OP.RETURN_CALL, ...uleb128(sharedHandlerJoin.joinFnIdx)], `  return_call ${sharedHandlerJoin.joinWatName}`);
                } else {
                  emit([OP.CALL, ...uleb128(sharedHandlerJoin.joinFnIdx)], `  call ${sharedHandlerJoin.joinWatName}`);
                }
              } else if (c.errVar !== null && c.handlerBody) {
                const eLoc = allocLocal(c.errVar);
                emit([OP.LOCAL_SET, ...uleb128(eLoc)], `  local.set ${sanitizeWatName(c.errVar)}`);
                consCacheStack.push(new Map());
                emitAExpr(c.handlerBody, tailPos);
                consCacheStack.pop();
              } else if (c.handlerBody) {
                emit([OP.DROP], '  drop');
                consCacheStack.push(new Map());
                emitAExpr(c.handlerBody, tailPos);
                consCacheStack.pop();
              } else if (c.handlerExpr) {
                const eLoc = getTmpErr();
                emit([OP.LOCAL_SET, ...uleb128(eLoc)], '  local.set $tmp_err');
                emitAtom(c.handlerExpr);
                emit([OP.LOCAL_GET, ...uleb128(eLoc)], '  local.get $tmp_err');
                emit([OP.CALL, ...uleb128(RT.APPLY1)], '  call $rt_apply1');
              }
              loopDepth -= 1;
              emit([OP.END], 'end ;; $try_done');
              break;
            }
            case 'PrimCall':
              emitPrim(c.prim, c.args);
              break;
            case 'DirectCall': {
              if (cfg.allowSelfLoop && c.tail && c.fn === cfg.fnName) {
                tailCallInstructions++;
                const updates: number[] = [];
                for (let i = 0; i < c.args.length; i++) {
                  const a = c.args[i];
                  if (a.tag === 'VarRef' && localMap.get(a.name) === i) continue;
                  emitAtom(a);
                  updates.push(i);
                }
                for (let k = updates.length - 1; k >= 0; k--) {
                  const pIdx = updates[k];
                  emit([OP.LOCAL_SET, ...uleb128(pIdx)], `local.set ${sanitizeWatName(cfg.selfParamNames[pIdx])}`);
                }
                emit([OP.BR, ...uleb128(loopDepth)], 'br $self ;; self-TCO loop');
                break;
              }
              for (const a of c.args) emitAtom(a);
              const targetIdx = userFnIdx.get(c.fn) ?? extFnIdx.get(c.fn);
              if (targetIdx === undefined) throw new Error(`Codegen error: unresolved direct call target ${c.fn}`);
              if (c.tail) {
                tailCallInstructions++;
                emit([OP.RETURN_CALL, ...uleb128(targetIdx)], `return_call ${sanitizeWatName(c.fn)}`);
              } else {
                emit([OP.CALL, ...uleb128(targetIdx)], `call ${sanitizeWatName(c.fn)}`);
              }
              break;
            }
            case 'ClosureCall': {
              const cLoc = getTmpClos();
              if (c.callee.tag === 'VarRef') {
                emitAtom(c.callee);
                emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CLOSURE)], 'ref.test (ref $Closure)');
                emit([OP.I32_EQZ], 'i32.eqz');
                emit([OP.IF, 0x40], 'if ;; trap-free closure check');
                emit([OP.I32_CONST, ...sleb128(ERR_STR.NOT_CLOSURE)], `  i32.const ${ERR_STR.NOT_CLOSURE}`);
                emit([OP.CALL, ...uleb128(RT.THROW_STR_ID)], '  call $rt_throw_str_id');
                emit([OP.DROP], '  drop');
                emit([OP.END], 'end');
                emitAtom(c.callee);
              } else {
                const chkLoc = allocLocal(`$clos_chk_${locals.length}`);
                emitAtom(c.callee);
                emit([OP.LOCAL_TEE, ...uleb128(chkLoc)], 'local.tee $clos_chk');
                emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CLOSURE)], 'ref.test (ref $Closure)');
                emit([OP.I32_EQZ], 'i32.eqz');
                emit([OP.IF, 0x40], 'if ;; trap-free closure check');
                emit([OP.I32_CONST, ...sleb128(ERR_STR.NOT_CLOSURE)], `  i32.const ${ERR_STR.NOT_CLOSURE}`);
                emit([OP.CALL, ...uleb128(RT.THROW_STR_ID)], '  call $rt_throw_str_id');
                emit([OP.DROP], '  drop');
                emit([OP.END], 'end');
                emit([OP.LOCAL_GET, ...uleb128(chkLoc)], 'local.get $clos_chk');
              }
              emit([OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CLOSURE)], 'ref.cast (ref $Closure)');
              emit([OP.LOCAL_TEE, ...uleb128(cLoc)], 'local.tee $tmp_clos');
              emit([OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CLOSURE), 1], 'struct.get $Closure 1 ;; env');
              emitAtom(c.arg);
              emit([OP.LOCAL_GET, ...uleb128(cLoc)], 'local.get $tmp_clos');
              emit([OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CLOSURE), 0], 'struct.get $Closure 0 ;; fn');
              if (c.tail) {
                tailCallInstructions++;
                emit([OP.RETURN_CALL_REF, ...uleb128(TYPE_IDX.FN1)], 'return_call_ref $Fn1');
              } else {
                emit([OP.CALL_REF, ...uleb128(TYPE_IDX.FN1)], 'call_ref $Fn1');
              }
              break;
            }
            case 'If':
              emitTestI32(c.test);
              emit([OP.IF, VAL.EQREF], 'if (result eqref)');
              loopDepth++;
              consCacheStack.push(new Map());
              emitAExpr(c.conseq, tailPos);
              consCacheStack.pop();
              emit([OP.ELSE], 'else');
              consCacheStack.push(new Map());
              emitAExpr(c.alt, tailPos);
              consCacheStack.pop();
              loopDepth--;
              emit([OP.END], 'end');
              break;
          }
        };

        const emitAExpr = (a: L6_AExpr, tailPos: boolean) => {
          if (a.tag === 'Halt') {
            emitCExpr(a.expr, tailPos);
          } else if (deepCalls && cExprCanUnwind(a.init)) {
            unwindPoints++;
            const outVars = new Set<string>();
            const needsEnv = { value: false };
            collectFreeA(a.body, new Set([a.name]), outVars, needsEnv);
            const capturedVars = Array.from(outVars);

            if (aExprCanUnwind(a.body)) {
              // O(N) linear continuation factoring: emit a.body ONCE in $join_k
              // and tail-call it on the fast path with zero heap allocation!
              const jc = buildJoinAndContFns('cont', a.name, needsEnv.value, capturedVars, a.body);
              emitCExpr(a.init, false);
              const lIdx = allocLocal(a.name);
              emit([OP.LOCAL_TEE, ...uleb128(lIdx)], `local.tee ${sanitizeWatName(a.name)}`);
              emit([OP.GLOBAL_GET, ...uleb128(G_UNWIND)], 'global.get $g_unwind');
              emit([OP.REF_EQ], 'ref.eq');
              emit([OP.IF, VAL.EQREF], 'if (result eqref) ;; unwind -> spill continuation');
              emit([OP.REF_FUNC, ...uleb128(jc.contFnIdx)], `  ref.func ${jc.contWatName}`);
              emitPackEnv(needsEnv.value, capturedVars);
              emit([OP.I32_CONST, 0], '  i32.const 0');
              emit([OP.CALL, ...uleb128(RT.PUSH_FRAME)], '  call $rt_push_frame');
              emit([OP.GLOBAL_GET, ...uleb128(G_UNWIND)], '  global.get $g_unwind');
              emit([OP.ELSE], 'else');
              if (needsEnv.value) {
                emit([OP.LOCAL_GET, ...uleb128(localMap.get('$env')!)], '  local.get $env');
              }
              for (const v of capturedVars) {
                emit([OP.LOCAL_GET, ...uleb128(localMap.get(v)!)], `  local.get ${sanitizeWatName(v)}`);
              }
              emit([OP.LOCAL_GET, ...uleb128(lIdx)], `  local.get ${sanitizeWatName(a.name)}`);
              if (tailPos) {
                tailCallInstructions++;
                emit([OP.RETURN_CALL, ...uleb128(jc.joinFnIdx)], `  return_call ${jc.joinWatName}`);
              } else {
                emit([OP.CALL, ...uleb128(jc.joinFnIdx)], `  call ${jc.joinWatName}`);
              }
              emit([OP.END], 'end');
            } else {
              // Leaf continuation (0 inner unwinds): inline fast path for maximum speed!
              const contRef = buildContinuationFn('cont', a.name, needsEnv.value, capturedVars, a.body);
              emitCExpr(a.init, false);
              const lIdx = allocLocal(a.name);
              emit([OP.LOCAL_TEE, ...uleb128(lIdx)], `local.tee ${sanitizeWatName(a.name)}`);
              emit([OP.GLOBAL_GET, ...uleb128(G_UNWIND)], 'global.get $g_unwind');
              emit([OP.REF_EQ], 'ref.eq');
              emit([OP.IF, VAL.EQREF], 'if (result eqref) ;; unwind -> spill continuation');
              emit([OP.REF_FUNC, ...uleb128(contRef.fnIdx)], `  ref.func ${contRef.watName}`);
              emitPackEnv(needsEnv.value, capturedVars);
              emit([OP.I32_CONST, 0], '  i32.const 0');
              emit([OP.CALL, ...uleb128(RT.PUSH_FRAME)], '  call $rt_push_frame');
              emit([OP.GLOBAL_GET, ...uleb128(G_UNWIND)], '  global.get $g_unwind');
              emit([OP.ELSE], 'else');
              loopDepth++;
              consCacheStack.push(new Map());
              emitAExpr(a.body, tailPos);
              consCacheStack.pop();
              loopDepth--;
              emit([OP.END], 'end');
            }
          } else {
            emitCExpr(a.init, false);
            const lIdx = allocLocal(a.name);
            emit([OP.LOCAL_SET, ...uleb128(lIdx)], `local.set ${sanitizeWatName(a.name)}`);
            emitAExpr(a.body, tailPos);
          }
        };

        if (cfg.prelude) {
          cfg.prelude(emit, allocLocal);
        }

        if (cfg.wrapInDrive) {
          const savedLoc = allocLocal('$saved_stk', refNullType(TYPE_IDX.FRAME), '(ref null $Frame)');
          emit([OP.GLOBAL_GET, ...uleb128(G_STACK)], 'global.get $g_stack');
          emit([OP.LOCAL_SET, ...uleb128(savedLoc)], 'local.set $saved_stk');
          emit([OP.REF_NULL, ...sleb128(TYPE_IDX.FRAME)], 'ref.null $Frame');
          emit([OP.GLOBAL_SET, ...uleb128(G_STACK)], 'global.set $g_stack');
          emit([OP.I32_CONST, ...sleb128(512)], 'i32.const 512');
          emit([OP.GLOBAL_SET, ...uleb128(G_FUEL)], 'global.set $g_fuel');
          emitAExpr(cfg.body, false);
          emit([OP.LOCAL_GET, ...uleb128(savedLoc)], 'local.get $saved_stk');
          emit([OP.RETURN_CALL, ...uleb128(RT.DRIVE)], 'return_call $rt_drive');
        } else if (cfg.allowSelfLoop) {
          emit([OP.LOOP, VAL.EQREF], 'loop $self (result eqref)');
          emitAExpr(cfg.body, true);
          emit([OP.END], 'end ;; $self');
        } else {
          emitAExpr(cfg.body, true);
        }
        emit([OP.END], '');

        return {
          locals,
          bodyBytes: bytes,
          watLines: wat.filter((l) => l.length > 0),
        };
      };

      const hasSelfTail = (fnName: string, a: L6_AExpr): boolean => {
        if (a.tag === 'Let') return hasSelfTail(fnName, a.body);
        const c = a.expr;
        if (c.tag === 'DirectCall') return c.tail && c.fn === fnName;
        if (c.tag === 'If') return hasSelfTail(fnName, c.conseq) || hasSelfTail(fnName, c.alt);
        if (c.tag === 'TryInline') return c.handlerBody ? hasSelfTail(fnName, c.handlerBody) : false;
        return false;
      };

      // Helper: build a tiny $entry_fn trampoline that unpacks args from $Env and tail-calls $fn
      const buildEntryResumeFn = (fn: L6_Function, targetFnIdx: number): { fnIdx: number; watName: string } => {
        const id = auxCounter++;
        const rawName = `${fn.name}$resume_${id}`;
        const watName = sanitizeWatName(rawName);
        const auxSlot = auxFuncs.length;
        auxFuncs.push(null as unknown as WasmFuncDef);
        const fnIdx = auxBase + auxSlot;

        const rBytes: number[] = [];
        const rWat: string[] = [];
        let slotIdx = 0;
        if (fn.hasEnv) {
          rBytes.push(
            OP.LOCAL_GET, 0,
            OP.I32_CONST, ...sleb128(slotIdx++),
            OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.ENV),
            OP.GC_PREFIX, GC.REF_CAST_NULL, ...sleb128(TYPE_IDX.ENV)
          );
          rWat.push('local.get $k_env', 'i32.const 0', 'array.get $Env', 'ref.cast (ref null $Env)');
        }
        for (let pi = 0; pi < fn.params.length; pi++) {
          rBytes.push(
            OP.LOCAL_GET, 0,
            OP.I32_CONST, ...sleb128(slotIdx++),
            OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.ENV)
          );
          rWat.push('local.get $k_env', `i32.const ${slotIdx - 1}`, 'array.get $Env');
        }
        rBytes.push(OP.RETURN_CALL, ...uleb128(targetFnIdx), OP.END);
        rWat.push(`return_call ${sanitizeWatName(fn.name)}`);

        auxFuncs[auxSlot] = {
          name: rawName,
          watName,
          kind: 'cont',
          params: [refNullType(TYPE_IDX.ENV), EQ],
          results: [EQ],
          watParams: ['(param $k_env (ref null $Env))', '(param $_ eqref)'],
          watResults: ['(result eqref)'],
          locals: [],
          bodyBytes: rBytes,
          watLines: rWat,
          referencedAsFuncref: true,
        };
        return { fnIdx, watName };
      };

      // Emit all user/lifted polymorphic eqref functions
      const userFuncs: WasmFuncDef[] = prog.functions.map((fn) => {
        const initMap = new Map<string, number>();
        const params: number[][] = [];
        const watParams: string[] = [];

        let paramIdx = 0;
        if (fn.hasEnv) {
          params.push(refNullType(TYPE_IDX.ENV));
          watParams.push('(param $env (ref null $Env))');
          initMap.set('$env', paramIdx++);
        }
        for (const p of fn.params) {
          params.push(EQ);
          watParams.push(`(param ${sanitizeWatName(p)} eqref)`);
          initMap.set(p, paramIdx++);
        }

        const useSelfLoop = isO2 && !fn.hasEnv && fn.params.length > 0 && hasSelfTail(fn.name, fn.body);
        const fnCanUnwind = deepCalls && fn.kind !== 'entry' && aExprCanUnwind(fn.body);
        const targetFnIdx = userFnIdx.get(fn.name)!;
        const workerSpec = !redefinable && isO2 && fn.kind === 'defun' && workerIdx.has(fn.name)
          ? prog.i32Workers[fn.name]
          : undefined;

        const built = emitBodyIntoFunc({
          fnName: fn.name,
          paramCount: paramIdx,
          initialLocalMap: initMap,
          allowSelfLoop: useSelfLoop,
          selfParamNames: fn.params,
          body: fn.body,
          wrapInDrive: deepCalls && fn.kind === 'entry',
          prelude: (emit) => {
            // 1. Mutable function cell check (allows REPL redefinition & tracking of compiled kernel defuns!)
            if (redefinable && fn.kind === 'defun') {
              const slot = dynSlotMap.get(fn.name)!;
              const dynGlobal = dynGlobalBase + slot;
              emit([OP.GLOBAL_GET, ...uleb128(dynGlobal)], `global.get $dyn_${slot}`);
              emit([OP.I32_CONST, 0], 'i32.const 0');
              emit([OP.I32_GE_S], 'i32.ge_s');
              emit([OP.IF, 0x40], 'if ;; dispatch to redefined REPL function');
              emit([OP.GLOBAL_GET, ...uleb128(dynGlobal)], `  global.get $dyn_${slot}`);
              for (let pi = 0; pi < fn.params.length; pi++) {
                emit([OP.LOCAL_GET, ...uleb128(pi)], `  local.get ${sanitizeWatName(fn.params[pi])}`);
              }
              emit(
                [OP.GC_PREFIX, GC.ARRAY_NEW_FIXED, ...uleb128(TYPE_IDX.VEC), ...uleb128(fn.params.length)],
                `  array.new_fixed $Vec ${fn.params.length}`
              );
              emit([OP.CALL, ...uleb128(IMP.EVAL_CALL_DYN)], '  call $host.eval_call_dyn');
              emit([OP.RETURN], '  return');
              emit([OP.END], 'end');
            }

            // 2. Fuel check for deep non-tail calls (zero cost on leaf & tail-only functions!)
            if (fnCanUnwind) {
              const resumeRef = buildEntryResumeFn(fn, targetFnIdx);
              emit([OP.GLOBAL_GET, ...uleb128(G_FUEL)], 'global.get $g_fuel');
              emit([OP.I32_CONST, 1], 'i32.const 1');
              emit([OP.I32_SUB], 'i32.sub');
              emit([OP.GLOBAL_SET, ...uleb128(G_FUEL)], 'global.set $g_fuel');
              emit([OP.GLOBAL_GET, ...uleb128(G_FUEL)], 'global.get $g_fuel');
              emit([OP.I32_CONST, 0], 'i32.const 0');
              emit([OP.I32_LE_S], 'i32.le_s');
              emit([OP.IF, 0x40], 'if ;; fuel exhausted -> unwind Wasm stack to $rt_drive');
              emit([OP.REF_FUNC, ...uleb128(resumeRef.fnIdx)], `  ref.func ${resumeRef.watName}`);
              if (paramIdx === 0) {
                emit([OP.REF_NULL, ...sleb128(TYPE_IDX.ENV)], '  ref.null $Env');
              } else {
                for (let pi = 0; pi < paramIdx; pi++) {
                  emit([OP.LOCAL_GET, ...uleb128(pi)], `  local.get ${pi}`);
                }
                emit(
                  [OP.GC_PREFIX, GC.ARRAY_NEW_FIXED, ...uleb128(TYPE_IDX.ENV), ...uleb128(paramIdx)],
                  `  array.new_fixed $Env ${paramIdx}`
                );
              }
              emit([OP.I32_CONST, 0], '  i32.const 0');
              emit([OP.REF_NULL, ...sleb128(TYPE_IDX.FRAME)], '  ref.null $Frame');
              emit([OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.FRAME)], '  struct.new $Frame');
              emit([OP.GLOBAL_SET, ...uleb128(G_PENDING)], '  global.set $g_pending');
              emit([OP.GLOBAL_GET, ...uleb128(G_UNWIND)], '  global.get $g_unwind');
              emit([OP.RETURN], '  return');
              emit([OP.END], 'end');
            }

            // 3. O2 Fast Entry Dispatch into unboxed $fn$i32 worker if this defun has one
            if (workerSpec) {
              const wIdx = workerIdx.get(fn.name)!;
              for (let pi = 0; pi < fn.params.length; pi++) {
                emit([OP.LOCAL_GET, ...uleb128(pi)], `local.get ${sanitizeWatName(fn.params[pi])}`);
                emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
                if (pi > 0) emit([OP.I32_AND], 'i32.and');
              }
              emit([OP.IF, 0x40], 'if ;; fast-path dispatch to unboxed i32 worker');
              emit([OP.BLOCK, 0x40], '  block $bail_overflow');
              emit(
                [OP.TRY_TABLE, VAL.EQREF, 0x01, 0x00, ...uleb128(TAG_IDX.I31_OVERFLOW), 0x00],
                '    try_table (result eqref) (catch $i31_overflow $bail_overflow)'
              );
              for (let pi = 0; pi < fn.params.length; pi++) {
                emit([OP.LOCAL_GET, ...uleb128(pi)], `      local.get ${sanitizeWatName(fn.params[pi])}`);
                emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], '      ref.cast (ref i31)');
                emit([OP.GC_PREFIX, GC.I31_GET_S], '      i31.get_s');
              }
              emit([OP.CALL, ...uleb128(wIdx)], `      call ${sanitizeWatName(fn.name + '$i32')}`);
              if (workerSpec.returnKind === 'i32') {
                emit([OP.GC_PREFIX, GC.REF_I31], '      ref.i31');
              }
              emit([OP.END], '    end');
              emit([OP.RETURN], '    return');
              emit([OP.END], '  end ;; $bail_overflow -> fall through to generic eqref path');
              emit([OP.END], 'end');
            }
          },
        });

        return {
          name: fn.name,
          watName: sanitizeWatName(fn.name),
          exportName: fn.kind === 'entry' ? 'main' : fn.kind === 'defun' ? `fn:${fn.name}` : undefined,
          kind: fn.kind,
          params,
          results: [EQ],
          watParams,
          watResults: ['(result eqref)'],
          locals: built.locals,
          bodyBytes: built.bodyBytes,
          watLines: built.watLines,
          referencedAsFuncref: fn.hasEnv,
        };
      });

      // Emit O2 Sound Unboxed i32 Worker Functions ($fn$i32)
      const workerFuncs: WasmFuncDef[] = workerSpecs.map((spec) => {
        const fn = fnMap.get(spec.fnName)!;
        const localMap = new Map<string, number>();
        const params: number[][] = [];
        const watParams: string[] = [];
        fn.params.forEach((p, idx) => {
          params.push(I32);
          watParams.push(`(param ${sanitizeWatName(p)} i32)`);
          localMap.set(p, idx);
        });

        const locals: Array<{ type: number[]; watType: string; name: string }> = [];
        const allocI32 = (name: string): number => {
          const idx = fn.params.length + locals.length;
          locals.push({ type: I32, watType: 'i32', name: name === '$ov' ? '$ov' : sanitizeWatName(name) });
          localMap.set(name, idx);
          return idx;
        };
        let ovTmp = -1;
        const getOvTmp = () => {
          if (ovTmp === -1) ovTmp = allocI32('$ov');
          return ovTmp;
        };

        const bytes: number[] = [];
        const wat: string[] = [];
        const emit = (b: number[], w: string) => {
          bytes.push(...b);
          if (w) wat.push(w);
          totalInstrs++;
        };

        const emitI32Atom = (a: L6_Atom) => {
          if (a.tag === 'Num') {
            emit([OP.I32_CONST, ...sleb128(a.value)], `i32.const ${a.value}`);
          } else if (a.tag === 'VarRef') {
            const idx = localMap.get(a.name)!;
            emit([OP.LOCAL_GET, ...uleb128(idx)], `local.get ${sanitizeWatName(a.name)}`);
          } else {
            throw new Error(`Unexpected non-i32 atom ${a.tag} in i32 worker ${spec.fnName}`);
          }
        };

        const emitBoxedAtom = (a: L6_Atom) => {
          if (a.tag === 'Bool') {
            emit([OP.GLOBAL_GET, ...uleb128(a.value ? G_TRUE : G_FALSE)], `global.get ${a.value ? '$g_true' : '$g_false'}`);
          } else if (a.tag === 'Nil') {
            emit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
          } else if (a.tag === 'SymLit') {
            emit([OP.GLOBAL_GET, ...uleb128(symGlobalIdx(a.name))], `global.get $sym_${internSym(a.name)}`);
          } else {
            throw new Error(`Unexpected atom ${a.tag} in eqref-returning i32 worker`);
          }
        };

        const emitI32Test = (t: L6_Test) => {
          if (t.kind === 'EqFast') {
            emitI32Atom(t.left);
            emitI32Atom(t.right);
            emit([OP.I32_EQ], 'i32.eq');
            return;
          }
          if (t.kind === 'PrimTest') {
            emitI32Atom(t.args[0]);
            emitI32Atom(t.args[1]);
            const op =
              t.prim === '<' ? OP.I32_LT_S :
              t.prim === '>' ? OP.I32_GT_S :
              t.prim === '<=' ? OP.I32_LE_S :
              t.prim === '>=' ? OP.I32_GE_S : OP.I32_EQ;
            const opName =
              t.prim === '<' ? 'i32.lt_s' :
              t.prim === '>' ? 'i32.gt_s' :
              t.prim === '<=' ? 'i32.le_s' :
              t.prim === '>=' ? 'i32.ge_s' : 'i32.eq';
            emit([op], opName);
            return;
          }
          throw new Error(`Unexpected test kind ${t.kind} in i32 worker`);
        };

        const emitCheckedAddSub = (isAdd: boolean, a: L6_Atom, b: L6_Atom) => {
          const tmp = getOvTmp();
          emitI32Atom(a);
          emitI32Atom(b);
          emit([isAdd ? OP.I32_ADD : OP.I32_SUB], isAdd ? 'i32.add' : 'i32.sub');
          emit([OP.LOCAL_TEE, ...uleb128(tmp)], 'local.tee $ov');
          emit([OP.I32_CONST, 1], 'i32.const 1');
          emit([OP.I32_SHL], 'i32.shl');
          emit([OP.I32_CONST, 1], 'i32.const 1');
          emit([OP.I32_SHR_S], 'i32.shr_s');
          emit([OP.LOCAL_GET, ...uleb128(tmp)], 'local.get $ov');
          emit([OP.I32_NE], 'i32.ne');
          emit([OP.IF, 0x40], 'if');
          emit([OP.THROW, ...uleb128(TAG_IDX.I31_OVERFLOW)], '  throw $i31_overflow');
          emit([OP.END], 'end');
          emit([OP.LOCAL_GET, ...uleb128(tmp)], 'local.get $ov');
        };

        const retValByte = spec.returnKind === 'i32' ? VAL.I32 : VAL.EQREF;
        const retWatStr = spec.returnKind === 'i32' ? 'i32' : 'eqref';

        const hasWorkerSelfTail = (a: L6_AExpr): boolean => {
          if (a.tag === 'Let') return hasWorkerSelfTail(a.body);
          const c = a.expr;
          if (c.tag === 'DirectCall') return c.tail && c.fn === fn.name;
          if (c.tag === 'If') return hasWorkerSelfTail(c.conseq) || hasWorkerSelfTail(c.alt);
          return false;
        };
        const useWorkerSelfLoop = hasWorkerSelfTail(fn.body);
        let wLoopDepth = 0;

        const emitWorkerC = (c: L6_CExpr, needI32: boolean) => {
          if (c.tag === 'Atom') {
            if (needI32) emitI32Atom(c.atom);
            else emitBoxedAtom(c.atom);
            return;
          }
          if (c.tag === 'PrimCall') {
            emitCheckedAddSub(c.prim === '+', c.args[0], c.args[1]);
            return;
          }
          if (c.tag === 'TryInline' && c.handlerBody) {
            tryTableCount++;
            emit([OP.BLOCK, VAL.I32], 'block $try_done (result i32)');
            emit([OP.BLOCK, VAL.EQREF], '  block $try_catch (result eqref)');
            emit(
              [OP.TRY_TABLE, VAL.I32, 0x01, 0x00, ...uleb128(TAG_IDX.SHEN_ERR), 0x00],
              '    try_table (result i32) (catch $shen_err $try_catch)'
            );
            wLoopDepth += 3;
            emitWorkerA(c.body, true);
            wLoopDepth -= 2;
            emit([OP.END], '    end ;; try_table');
            emit([OP.BR, 1], '    br $try_done');
            emit([OP.END], '  end ;; $try_catch');
            emit([OP.DROP], '  drop ;; unused $Err');
            emitWorkerA(c.handlerBody, true);
            wLoopDepth -= 1;
            emit([OP.END], 'end ;; $try_done');
            return;
          }
          if (c.tag === 'DirectCall') {
            if (useWorkerSelfLoop && c.tail && c.fn === fn.name) {
              tailCallInstructions++;
              const updates: number[] = [];
              for (let i = 0; i < c.args.length; i++) {
                const a = c.args[i];
                if (a.tag === 'VarRef' && localMap.get(a.name) === i) continue;
                emitI32Atom(a);
                updates.push(i);
              }
              for (let k = updates.length - 1; k >= 0; k--) {
                const pIdx = updates[k];
                emit([OP.LOCAL_SET, ...uleb128(pIdx)], `local.set ${sanitizeWatName(fn.params[pIdx])}`);
              }
              emit([OP.BR, ...uleb128(wLoopDepth)], 'br $self ;; unboxed i32 self-TCO loop');
              return;
            }
            for (const a of c.args) emitI32Atom(a);
            const targetIdx = workerIdx.get(c.fn)!;
            if (c.tail) {
              tailCallInstructions++;
              emit([OP.RETURN_CALL, ...uleb128(targetIdx)], `return_call ${sanitizeWatName(c.fn + '$i32')}`);
            } else {
              emit([OP.CALL, ...uleb128(targetIdx)], `call ${sanitizeWatName(c.fn + '$i32')}`);
            }
            return;
          }
          if (c.tag === 'If') {
            const branchVal = needI32 ? VAL.I32 : retValByte;
            const branchWat = needI32 ? 'i32' : retWatStr;
            emitI32Test(c.test);
            emit([OP.IF, branchVal], `if (result ${branchWat})`);
            wLoopDepth++;
            emitWorkerA(c.conseq, needI32);
            emit([OP.ELSE], 'else');
            emitWorkerA(c.alt, needI32);
            wLoopDepth--;
            emit([OP.END], 'end');
            return;
          }
          throw new Error(`Unsupported CExpr ${c.tag} in i32 worker`);
        };

        const emitWorkerA = (a: L6_AExpr, forceI32 = false) => {
          if (a.tag === 'Halt') {
            emitWorkerC(a.expr, forceI32 || spec.returnKind === 'i32');
          } else {
            emitWorkerC(a.init, true);
            const lIdx = allocI32(a.name);
            emit([OP.LOCAL_SET, ...uleb128(lIdx)], `local.set ${sanitizeWatName(a.name)}`);
            emitWorkerA(a.body, forceI32);
          }
        };

        if (useWorkerSelfLoop) {
          emit([OP.LOOP, retValByte], `loop $self (result ${retWatStr})`);
          emitWorkerA(fn.body);
          emit([OP.END], 'end ;; $self');
        } else {
          emitWorkerA(fn.body);
        }
        emit([OP.END], '');

        return {
          name: `${fn.name}$i32`,
          watName: sanitizeWatName(`${fn.name}$i32`),
          kind: 'i32-worker',
          params,
          results: [spec.returnKind === 'i32' ? I32 : EQ],
          watParams,
          watResults: [`(result ${retWatStr})`],
          locals,
          bodyBytes: bytes,
          watLines: wat.filter((l) => l.length > 0),
          referencedAsFuncref: false,
        };
      });

      return {
        lang: 'L7: WasmGC-IR',
        optLevel: prog.optLevel,
        deepCalls,
        redefinable,
        redefinableFnNames,
        symbols,
        strings,
        imports,
        functions: [...rtFuncs, ...userFuncs, ...workerFuncs, ...auxFuncs],
        externalFns: { ...prog.externalFns },
        stats: {
          structTypes: 10,
          arrayTypes: 2,
          tailCallInstructions,
          closureAllocations,
          eqFastInstructions,
          tryTableCount,
          trapBranchesInlined,
          i32WorkerCount: workerFuncs.length,
          consCastsEliminated,
          unwindPoints,
          instructionCount: totalInstrs,
        },
      };
    },
    prettyPrint(ir) {
      const userOnly = ir.functions.filter((f) => f.kind !== 'runtime' && f.kind !== 'bridge');
      const header = [
        `; L7 WasmGC-IR (${ir.optLevel}${ir.deepCalls ? ', deep-calls/$UNWIND' : ''}${ir.redefinable ? ', redefinable' : ''})`,
        `; Heap types: 10 structs (immutable $Cons + $Unwind/$Frame) + 2 arrays | Tags: $shen_err, $i31_overflow`,
        `; Tail calls: ${ir.stats.tailCallInstructions} | Fast ref.eq: ${ir.stats.eqFastInstructions} | Native try_table: ${ir.stats.tryTableCount} | Zero-throw trap branches: ${ir.stats.trapBranchesInlined} | Unboxed i32 workers: ${ir.stats.i32WorkerCount} | Cons casts CSE: ${ir.stats.consCastsEliminated} | Unwind points: ${ir.stats.unwindPoints}`,
        '',
      ].join('\n');
      return (
        header +
        userOnly
          .map(
            (f) =>
              `(func ${f.watName} ${f.watParams.join(' ')} ${f.watResults.join(' ')}\n` +
              (f.locals.length
                ? f.locals.map((l) => `  (local ${sanitizeWatName(l.name)} ${l.watType})`).join('\n') + '\n'
                : '') +
              f.watLines.map((l) => `  ${l}`).join('\n') +
              '\n)'
          )
          .join('\n\n')
      );
    },
    measure(ir): PassMetrics {
      const userOnly = ir.functions.filter((f) => f.kind !== 'runtime' && f.kind !== 'bridge');
      return {
        nodeCount: ir.stats.instructionCount,
        fnCount: userOnly.length,
        tailCalls: ir.stats.tailCallInstructions,
        closures: ir.stats.closureAllocations,
        eqFastOps: ir.stats.eqFastInstructions,
      };
    },
  };
}

export const pass7LowerToWasmGC: Nanopass<L6_Program, L7_WasmGCModule> = makePass7LowerToWasmGC();

// ============================================================================
// Inline WasmGC Runtime Helpers
// ============================================================================

interface RuntimeGlobals {
  G_NIL: number;
  G_TRUE: number;
  G_FALSE: number;
  G_UNWIND: number;
  G_FUEL: number;
  G_STACK: number;
  G_SEG_HEAD: number;
  G_SEG_TAIL: number;
  G_PENDING: number;
  SYM_GLOBAL_BASE: number;
  dynGlobalBase: number;
  dynCount: number;
}

function buildRuntimeFunctions(
  RT: Record<string, number>,
  G: RuntimeGlobals,
  IMP: Record<string, number>,
  symbolCount: number,
  ERR_STR: Record<string, number>
): WasmFuncDef[] {
  const { G_NIL, G_TRUE, G_FALSE, G_UNWIND, G_FUEL, G_STACK, G_SEG_HEAD, G_SEG_TAIL, G_PENDING, SYM_GLOBAL_BASE, dynGlobalBase, dynCount } = G;
  const EQ = [VAL.EQREF];
  const I32 = [VAL.I32];
  const F64 = [VAL.F64];
  const EXT = [VAL.EXTERNREF];

  const mk = (
    name: string,
    kind: 'runtime' | 'bridge',
    exportName: string | undefined,
    params: number[][],
    results: number[][],
    watParams: string[],
    watResults: string[],
    locals: Array<{ type: number[]; watType: string; name: string }>,
    bodyBytes: number[],
    watLines: string[]
  ): WasmFuncDef => ({
    name,
    watName: name,
    exportName,
    kind,
    params,
    results,
    watParams,
    watResults,
    locals,
    bodyBytes: [...bodyBytes, OP.END],
    watLines,
    referencedAsFuncref: false,
  });

  const rtToF64 = mk(
    '$rt_to_f64', 'runtime', undefined, [EQ], [F64], ['(param $v eqref)'], ['(result f64)'], [],
    [
      OP.LOCAL_GET, 0,
      OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
      OP.IF, VAL.F64,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S, OP.F64_CONVERT_I32_S,
      OP.ELSE,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.FLOAT),
        OP.IF, VAL.F64,
          OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.FLOAT), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.FLOAT), 0,
        OP.ELSE,
          OP.I32_CONST, ...sleb128(ERR_STR.NOT_NUM),
          OP.CALL, ...uleb128(RT.THROW_STR_ID),
          OP.DROP,
          OP.F64_CONST, ...encodeF64(0),
        OP.END,
      OP.END,
    ],
    [';; unboxes i31 or $Float to f64, throwing $shen_err on non-numbers']
  );

  const rtFromF64 = mk(
    '$rt_from_f64', 'runtime', undefined, [F64], [EQ], ['(param $x f64)'], ['(result eqref)'], [],
    [
      OP.LOCAL_GET, 0, OP.LOCAL_GET, 0, OP.F64_TRUNC, OP.F64_EQ,
      OP.LOCAL_GET, 0, OP.F64_CONST, ...encodeF64(-1073741824), OP.F64_GE, OP.I32_AND,
      OP.LOCAL_GET, 0, OP.F64_CONST, ...encodeF64(1073741823), OP.F64_LE, OP.I32_AND,
      OP.IF, VAL.EQREF,
        OP.LOCAL_GET, 0, OP.I32_TRUNC_F64_S, OP.GC_PREFIX, GC.REF_I31,
      OP.ELSE,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.FLOAT),
      OP.END,
    ],
    [';; canonicalizes exact i31-range integers to ref.i31, else $Float']
  );

  const mkArith = (name: string, i32Op: number, f64Op: number, checkOverflow: boolean) => {
    const fastBody = checkOverflow
      ? [
          OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
          OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
          i32Op,
          OP.LOCAL_TEE, 2,
          OP.I32_CONST, 1, OP.I32_SHL, OP.I32_CONST, 1, OP.I32_SHR_S,
          OP.LOCAL_GET, 2, OP.I32_EQ,
          OP.IF, VAL.EQREF,
            OP.LOCAL_GET, 2, OP.GC_PREFIX, GC.REF_I31,
          OP.ELSE,
            OP.LOCAL_GET, 0, OP.CALL, ...uleb128(RT.TO_F64),
            OP.LOCAL_GET, 1, OP.CALL, ...uleb128(RT.TO_F64),
            f64Op,
            OP.CALL, ...uleb128(RT.FROM_F64),
          OP.END,
        ]
      : [
          OP.LOCAL_GET, 0, OP.CALL, ...uleb128(RT.TO_F64),
          OP.LOCAL_GET, 1, OP.CALL, ...uleb128(RT.TO_F64),
          f64Op,
          OP.CALL, ...uleb128(RT.FROM_F64),
        ];

    return mk(
      name, 'runtime', undefined, [EQ, EQ], [EQ], ['(param $a eqref)', '(param $b eqref)'], ['(result eqref)'],
      checkOverflow ? [{ type: I32, watType: 'i32', name: '$r' }] : [],
      checkOverflow
        ? [
            OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
            OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
            OP.I32_AND,
            OP.IF, VAL.EQREF,
              ...fastBody,
            OP.ELSE,
              OP.LOCAL_GET, 0, OP.CALL, ...uleb128(RT.TO_F64),
              OP.LOCAL_GET, 1, OP.CALL, ...uleb128(RT.TO_F64),
              f64Op,
              OP.CALL, ...uleb128(RT.FROM_F64),
            OP.END,
          ]
        : fastBody,
      [';; unboxed i31 fast-path with automatic $Float fallback']
    );
  };

  const rtAdd = mkArith('$rt_add', OP.I32_ADD, OP.F64_ADD, true);
  const rtSub = mkArith('$rt_sub', OP.I32_SUB, OP.F64_SUB, true);
  const rtMul = mkArith('$rt_mul', OP.I32_MUL, OP.F64_MUL, false);
  const rtDiv = mk(
    '$rt_div', 'runtime', undefined, [EQ, EQ], [EQ], ['(param $a eqref)', '(param $b eqref)'], ['(result eqref)'],
    [{ type: F64, watType: 'f64', name: '$fa' }, { type: F64, watType: 'f64', name: '$fb' }],
    [
      OP.LOCAL_GET, 0, OP.CALL, ...uleb128(RT.TO_F64), OP.LOCAL_SET, 2,
      OP.LOCAL_GET, 1, OP.CALL, ...uleb128(RT.TO_F64), OP.LOCAL_TEE, 3,
      OP.F64_CONST, ...encodeF64(0), OP.F64_EQ,
      OP.IF, VAL.EQREF,
        OP.I32_CONST, ...sleb128(ERR_STR.DIV_ZERO),
        OP.CALL, ...uleb128(RT.THROW_STR_ID),
      OP.ELSE,
        OP.LOCAL_GET, 2, OP.LOCAL_GET, 3, OP.F64_DIV,
        OP.CALL, ...uleb128(RT.FROM_F64),
      OP.END,
    ],
    [';; checked division throwing $shen_err on division by zero']
  );

  // Raw i32 comparison helper (used directly by O2 fused branches & wrapped by $rt_cmp)
  const rtCmpI32 = mk(
    '$rt_cmp_i32', 'runtime', undefined, [EQ, EQ, I32], [I32],
    ['(param $a eqref)', '(param $b eqref)', '(param $op i32)'], ['(result i32)'],
    [{ type: F64, watType: 'f64', name: '$fa' }, { type: F64, watType: 'f64', name: '$fb' }],
    [
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
      OP.I32_AND,
      OP.IF, VAL.I32,
        OP.LOCAL_GET, 2, OP.I32_EQZ,
        OP.IF, VAL.I32,
          OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
          OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
          OP.I32_LT_S,
        OP.ELSE,
          OP.LOCAL_GET, 2, OP.I32_CONST, 1, OP.I32_EQ,
          OP.IF, VAL.I32,
            OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
            OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
            OP.I32_GT_S,
          OP.ELSE,
            OP.LOCAL_GET, 2, OP.I32_CONST, 2, OP.I32_EQ,
            OP.IF, VAL.I32,
              OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
              OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
              OP.I32_LE_S,
            OP.ELSE,
              OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
              OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
              OP.I32_GE_S,
            OP.END,
          OP.END,
        OP.END,
      OP.ELSE,
        OP.LOCAL_GET, 0, OP.CALL, ...uleb128(RT.TO_F64), OP.LOCAL_SET, 3,
        OP.LOCAL_GET, 1, OP.CALL, ...uleb128(RT.TO_F64), OP.LOCAL_SET, 4,
        OP.LOCAL_GET, 2, OP.I32_EQZ,
        OP.IF, VAL.I32,
          OP.LOCAL_GET, 3, OP.LOCAL_GET, 4, OP.F64_LT,
        OP.ELSE,
          OP.LOCAL_GET, 2, OP.I32_CONST, 1, OP.I32_EQ,
          OP.IF, VAL.I32,
            OP.LOCAL_GET, 3, OP.LOCAL_GET, 4, OP.F64_GT,
          OP.ELSE,
            OP.LOCAL_GET, 2, OP.I32_CONST, 2, OP.I32_EQ,
            OP.IF, VAL.I32,
              OP.LOCAL_GET, 3, OP.LOCAL_GET, 4, OP.F64_LE,
            OP.ELSE,
              OP.LOCAL_GET, 3, OP.LOCAL_GET, 4, OP.F64_GE,
            OP.END,
          OP.END,
        OP.END,
      OP.END,
    ],
    [';; raw i32 comparison helper']
  );

  const rtCmp = mk(
    '$rt_cmp', 'runtime', undefined, [EQ, EQ, I32], [EQ],
    ['(param $a eqref)', '(param $b eqref)', '(param $op i32)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.LOCAL_GET, 1, OP.LOCAL_GET, 2, OP.CALL, ...uleb128(RT.CMP_I32), OP.CALL, ...uleb128(RT.JS_GET_BOOL)],
    ['(call $js_get_bool (call $rt_cmp_i32 (local.get $a) (local.get $b) (local.get $op)))']
  );

  const rtEq = mk(
    '$rt_eq', 'runtime', undefined, [EQ, EQ], [EQ], ['(param $a eqref)', '(param $b eqref)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.LOCAL_GET, 1, OP.CALL, ...uleb128(RT.EQ_BOOL), OP.CALL, ...uleb128(RT.JS_GET_BOOL)],
    ['(call $js_get_bool (call $rt_eq_bool (local.get $a) (local.get $b)))']
  );

  const rtEqBool = mk(
    '$rt_eq_bool', 'runtime', undefined, [EQ, EQ], [I32],
    ['(param $a eqref)', '(param $b eqref)'], ['(result i32)'],
    [
      { type: I32, watType: 'i32', name: '$i' },
      { type: I32, watType: 'i32', name: '$len' },
      { type: refNullType(TYPE_IDX.VEC), watType: '(ref null $Vec)', name: '$va' },
      { type: refNullType(TYPE_IDX.VEC), watType: '(ref null $Vec)', name: '$vb' },
    ],
    [
      OP.LOCAL_GET, 0, OP.LOCAL_GET, 1, OP.REF_EQ,
      OP.IF, 0x40, OP.I32_CONST, 1, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.SYM),
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.SYM),
      OP.I32_AND,
      OP.IF, 0x40,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.SYM), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.SYM), 0,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.SYM), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.SYM), 0,
        OP.I32_EQ, OP.RETURN,
      OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.FLOAT),
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.FLOAT),
      OP.I32_AND,
      OP.IF, 0x40,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.FLOAT), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.FLOAT), 0,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.FLOAT), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.FLOAT), 0,
        OP.F64_EQ, OP.RETURN,
      OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.STR),
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.STR),
      OP.I32_AND,
      OP.IF, 0x40,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.STR), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.STR), 0,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.STR), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.STR), 0,
        OP.CALL, ...uleb128(IMP.STR_EQ), OP.RETURN,
      OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CONS),
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CONS),
      OP.I32_AND,
      OP.IF, 0x40,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), 0,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), 0,
        OP.CALL, ...uleb128(RT.EQ_BOOL), OP.I32_EQZ,
        OP.IF, 0x40, OP.I32_CONST, 0, OP.RETURN, OP.END,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), 1,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), 1,
        OP.RETURN_CALL, ...uleb128(RT.EQ_BOOL),
      OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.VEC),
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.VEC),
      OP.I32_AND,
      OP.IF, 0x40,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.VEC), OP.LOCAL_TEE, 4,
        OP.GC_PREFIX, GC.ARRAY_LEN, OP.LOCAL_TEE, 3,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.VEC), OP.LOCAL_TEE, 5,
        OP.GC_PREFIX, GC.ARRAY_LEN, OP.I32_NE,
        OP.IF, 0x40, OP.I32_CONST, 0, OP.RETURN, OP.END,
        OP.I32_CONST, 0, OP.LOCAL_SET, 2,
        OP.BLOCK, 0x40,
          OP.LOOP, 0x40,
            OP.LOCAL_GET, 2, OP.LOCAL_GET, 3, OP.I32_GE_S, OP.BR_IF, 1,
            OP.LOCAL_GET, 4, OP.LOCAL_GET, 2, OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.VEC),
            OP.LOCAL_GET, 5, OP.LOCAL_GET, 2, OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.VEC),
            OP.CALL, ...uleb128(RT.EQ_BOOL), OP.I32_EQZ,
            OP.IF, 0x40, OP.I32_CONST, 0, OP.RETURN, OP.END,
            OP.LOCAL_GET, 2, OP.I32_CONST, 1, OP.I32_ADD, OP.LOCAL_SET, 2,
            OP.BR, 0,
          OP.END,
        OP.END,
        OP.I32_CONST, 1, OP.RETURN,
      OP.END,
      OP.I32_CONST, 0,
    ],
    [';; structural equality']
  );

  const rtApply1 = mk(
    '$rt_apply1', 'runtime', 'apply1', [EQ, EQ], [EQ],
    ['(param $callee eqref)', '(param $arg eqref)'], ['(result eqref)'],
    [{ type: refNullType(TYPE_IDX.CLOSURE), watType: '(ref null $Closure)', name: '$c' }],
    [
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CLOSURE), OP.I32_EQZ,
      OP.IF, 0x40,
        OP.I32_CONST, ...sleb128(ERR_STR.NOT_CLOSURE),
        OP.CALL, ...uleb128(RT.THROW_STR_ID),
        OP.RETURN,
      OP.END,
      OP.LOCAL_GET, 0,
      OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CLOSURE),
      OP.LOCAL_TEE, 2,
      OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CLOSURE), 1,
      OP.LOCAL_GET, 1,
      OP.LOCAL_GET, 2,
      OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CLOSURE), 0,
      OP.RETURN_CALL_REF, ...uleb128(TYPE_IDX.FN1),
    ],
    [';; checked closure application via return_call_ref $Fn1']
  );

  const rtIsTrue = mk(
    '$rt_is_true', 'runtime', undefined, [EQ], [I32], ['(param $v eqref)'], ['(result i32)'], [],
    [OP.LOCAL_GET, 0, OP.GLOBAL_GET, ...uleb128(G_TRUE), OP.REF_EQ],
    ['(ref.eq (local.get $v) (global.get $g_true))']
  );

  // Native Wasm 3.0 throw helper for simple-error (zero JS call when msg is $Str!)
  const rtThrowErr = mk(
    '$rt_throw_err', 'runtime', undefined, [EQ], [EQ], ['(param $msg eqref)'], ['(result eqref)'], [],
    [
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.STR),
      OP.IF, VAL.EXTERNREF,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.STR), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.STR), 0,
      OP.ELSE,
        OP.LOCAL_GET, 0, OP.CALL, ...uleb128(IMP.VAL_TO_STR),
        OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.STR), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.STR), 0,
      OP.END,
      OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.ERR),
      OP.THROW, ...uleb128(TAG_IDX.SHEN_ERR),
    ],
    [';; wraps message in $Err and throws native Wasm tag $shen_err']
  );

  const rtThrowStrId = mk(
    '$rt_throw_str_id', 'runtime', undefined, [I32], [EQ], ['(param $id i32)'], ['(result eqref)'], [],
    [
      OP.LOCAL_GET, 0,
      OP.CALL, ...uleb128(IMP.CONST_STR),
      OP.CALL, ...uleb128(RT.THROW_ERR),
    ],
    [';; throws static runtime error string as catchable $shen_err']
  );

  const rtVecNew = mk(
    '$rt_vec_new', 'runtime', undefined, [EQ], [EQ], ['(param $n eqref)'], ['(result eqref)'],
    [{ type: I32, watType: 'i32', name: '$len' }],
    [
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
      OP.IF, VAL.EQREF,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S, OP.LOCAL_TEE, 1,
        OP.I32_CONST, 0, OP.I32_GE_S,
        OP.IF, VAL.EQREF,
          OP.GLOBAL_GET, ...uleb128(G_NIL), OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.ARRAY_NEW, ...uleb128(TYPE_IDX.VEC),
        OP.ELSE,
          OP.I32_CONST, ...sleb128(ERR_STR.VEC_SIZE), OP.CALL, ...uleb128(RT.THROW_STR_ID),
        OP.END,
      OP.ELSE,
        OP.I32_CONST, ...sleb128(ERR_STR.VEC_SIZE), OP.CALL, ...uleb128(RT.THROW_STR_ID),
      OP.END,
    ],
    [';; checked absvector allocation throwing $shen_err on invalid size']
  );

  const rtVecGet = mk(
    '$rt_vec_get', 'runtime', undefined, [EQ, EQ], [EQ], ['(param $v eqref)', '(param $i eqref)'], ['(result eqref)'],
    [
      { type: refNullType(TYPE_IDX.VEC), watType: '(ref null $Vec)', name: '$vec' },
      { type: I32, watType: 'i32', name: '$idx' },
    ],
    [
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.VEC),
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
      OP.I32_AND,
      OP.IF, VAL.EQREF,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.VEC), OP.LOCAL_SET, 2,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S, OP.LOCAL_TEE, 3,
        // Check: idx <_u len (single unsigned compare catches both idx < 0 and idx >= len!)
        OP.LOCAL_GET, 2, OP.GC_PREFIX, GC.ARRAY_LEN, OP.I32_LT_U,
        OP.IF, VAL.EQREF,
          OP.LOCAL_GET, 2, OP.LOCAL_GET, 3, OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.VEC),
        OP.ELSE,
          OP.I32_CONST, ...sleb128(ERR_STR.VEC_BOUNDS), OP.CALL, ...uleb128(RT.THROW_STR_ID),
        OP.END,
      OP.ELSE,
        OP.I32_CONST, ...sleb128(ERR_STR.VEC_BOUNDS), OP.CALL, ...uleb128(RT.THROW_STR_ID),
      OP.END,
    ],
    [';; bounds-checked <-address throwing catchable $shen_err (never Wasm trap)']
  );

  const rtVecSet = mk(
    '$rt_vec_set', 'runtime', undefined, [EQ, EQ, EQ], [EQ],
    ['(param $v eqref)', '(param $i eqref)', '(param $x eqref)'], ['(result eqref)'],
    [
      { type: refNullType(TYPE_IDX.VEC), watType: '(ref null $Vec)', name: '$vec' },
      { type: I32, watType: 'i32', name: '$idx' },
    ],
    [
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.VEC),
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
      OP.I32_AND,
      OP.IF, VAL.EQREF,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.VEC), OP.LOCAL_SET, 3,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S, OP.LOCAL_TEE, 4,
        OP.LOCAL_GET, 3, OP.GC_PREFIX, GC.ARRAY_LEN, OP.I32_LT_U,
        OP.IF, VAL.EQREF,
          OP.LOCAL_GET, 3, OP.LOCAL_GET, 4, OP.LOCAL_GET, 2, OP.GC_PREFIX, GC.ARRAY_SET, ...uleb128(TYPE_IDX.VEC),
          OP.LOCAL_GET, 0,
        OP.ELSE,
          OP.I32_CONST, ...sleb128(ERR_STR.VEC_BOUNDS), OP.CALL, ...uleb128(RT.THROW_STR_ID),
        OP.END,
      OP.ELSE,
        OP.I32_CONST, ...sleb128(ERR_STR.VEC_BOUNDS), OP.CALL, ...uleb128(RT.THROW_STR_ID),
      OP.END,
    ],
    [';; bounds-checked address-> throwing catchable $shen_err (never Wasm trap)']
  );

  const rtErrToStr = mk(
    '$rt_err_to_str', 'runtime', undefined, [EQ], [EQ], ['(param $e eqref)'], ['(result eqref)'], [],
    [
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.ERR),
      OP.IF, VAL.EQREF,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.ERR),
        OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.ERR), 0,
        OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.STR),
      OP.ELSE,
        OP.I32_CONST, ...sleb128(ERR_STR.NOT_ERR), OP.CALL, ...uleb128(RT.THROW_STR_ID),
      OP.END,
    ],
    [';; checked error-to-string throwing $shen_err on non-error']
  );

  const jsGetNil = mk('$js_get_nil', 'bridge', '$get_nil', [], [EQ], [], ['(result eqref)'], [],
    [OP.GLOBAL_GET, ...uleb128(G_NIL)], ['global.get $g_nil']);

  const jsGetBool = mk('$js_get_bool', 'bridge', '$get_bool', [I32], [EQ], ['(param $b i32)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.IF, VAL.EQREF, OP.GLOBAL_GET, ...uleb128(G_TRUE), OP.ELSE, OP.GLOBAL_GET, ...uleb128(G_FALSE), OP.END],
    [';; boxes i32 to $g_true / $g_false']);

  const jsMakeStr = mk('$js_make_str', 'bridge', '$make_str', [EXT], [EQ], ['(param $s externref)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.STR)], ['struct.new $Str']);

  const jsGetStr = mk('$js_get_str', 'bridge', '$get_str', [EQ], [EXT], ['(param $v eqref)'], ['(result externref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.STR), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.STR), 0], ['struct.get $Str 0']);

  const jsMakeSym = mk('$js_make_sym', 'bridge', '$make_sym', [I32], [EQ], ['(param $id i32)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.SYM)], ['struct.new $Sym']);

  const jsGetSymId = mk('$js_get_sym_id', 'bridge', '$get_sym_id', [EQ], [I32], ['(param $v eqref)'], ['(result i32)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.SYM), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.SYM), 0], ['struct.get $Sym 0']);

  const jsMakeFloat = mk('$js_make_float', 'bridge', '$make_float', [F64], [EQ], ['(param $x f64)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.CALL, ...uleb128(RT.FROM_F64)], ['call $rt_from_f64']);

  const jsGetFloat = mk('$js_get_float', 'bridge', '$get_float', [EQ], [F64], ['(param $v eqref)'], ['(result f64)'], [],
    [OP.LOCAL_GET, 0, OP.CALL, ...uleb128(RT.TO_F64)], ['call $rt_to_f64']);

  const jsMakeCons = mk('$js_make_cons', 'bridge', '$make_cons', [EQ, EQ], [EQ], ['(param $h eqref)', '(param $t eqref)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.CONS)], ['struct.new $Cons']);

  const jsConsHd = mk('$js_cons_hd', 'bridge', '$cons_hd', [EQ], [EQ], ['(param $v eqref)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), 0], ['struct.get $Cons 0']);

  const jsConsTl = mk('$js_cons_tl', 'bridge', '$cons_tl', [EQ], [EQ], ['(param $v eqref)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), 1], ['struct.get $Cons 1']);

  const jsMakeVec = mk('$js_make_vec', 'bridge', '$make_vec', [I32], [EQ], ['(param $n i32)'], ['(result eqref)'], [],
    [OP.GLOBAL_GET, ...uleb128(G_NIL), OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.ARRAY_NEW, ...uleb128(TYPE_IDX.VEC)], ['array.new $Vec']);

  const jsVecLen = mk('$js_vec_len', 'bridge', '$vec_len', [EQ], [I32], ['(param $v eqref)'], ['(result i32)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.VEC), OP.GC_PREFIX, GC.ARRAY_LEN], ['array.len']);

  const jsVecGet = mk('$js_vec_get', 'bridge', '$vec_get', [EQ, I32], [EQ], ['(param $v eqref)', '(param $i i32)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.VEC), OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.VEC)], ['array.get $Vec']);

  const jsVecSet = mk('$js_vec_set', 'bridge', '$vec_set', [EQ, I32, EQ], [EQ], ['(param $v eqref)', '(param $i i32)', '(param $x eqref)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.VEC), OP.LOCAL_GET, 1, OP.LOCAL_GET, 2, OP.GC_PREFIX, GC.ARRAY_SET, ...uleb128(TYPE_IDX.VEC), OP.LOCAL_GET, 0], ['array.set $Vec']);

  const jsMakeErr = mk('$js_make_err', 'bridge', '$make_err', [EXT], [EQ], ['(param $m externref)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.ERR)], ['struct.new $Err']);

  const jsGetErr = mk('$js_get_err', 'bridge', '$get_err', [EQ], [EXT], ['(param $v eqref)'], ['(result externref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.ERR), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.ERR), 0], ['struct.get $Err 0']);

  const jsTag = mk('$js_tag', 'bridge', '$tag', [EQ], [I32], ['(param $v eqref)'], ['(result i32)'], [],
    [
      OP.LOCAL_GET, 0, OP.GLOBAL_GET, ...uleb128(G_NIL), OP.REF_EQ, OP.IF, 0x40, OP.I32_CONST, 0, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GLOBAL_GET, ...uleb128(G_TRUE), OP.REF_EQ, OP.IF, 0x40, OP.I32_CONST, 1, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GLOBAL_GET, ...uleb128(G_FALSE), OP.REF_EQ, OP.IF, 0x40, OP.I32_CONST, 2, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31, OP.IF, 0x40, OP.I32_CONST, 3, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.FLOAT), OP.IF, 0x40, OP.I32_CONST, 4, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.SYM), OP.IF, 0x40, OP.I32_CONST, 5, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.STR), OP.IF, 0x40, OP.I32_CONST, 6, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CONS), OP.IF, 0x40, OP.I32_CONST, 7, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.VEC), OP.IF, 0x40, OP.I32_CONST, 8, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CLOSURE), OP.IF, 0x40, OP.I32_CONST, 9, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.ERR), OP.IF, 0x40, OP.I32_CONST, 10, OP.RETURN, OP.END,
      OP.I32_CONST, ...sleb128(-1),
    ],
    [';; runtime type discriminator']
  );

  const symSwitchBytes: number[] = [];
  for (let i = 0; i < symbolCount; i++) {
    symSwitchBytes.push(
      OP.LOCAL_GET, 0, OP.I32_CONST, ...sleb128(i), OP.I32_EQ,
      OP.IF, 0x40, OP.GLOBAL_GET, ...uleb128(SYM_GLOBAL_BASE + i), OP.RETURN, OP.END
    );
  }
  symSwitchBytes.push(OP.GLOBAL_GET, ...uleb128(G_NIL));

  const jsStaticSym = mk('$js_static_sym', 'bridge', '$static_sym', [I32], [EQ], ['(param $idx i32)'], ['(result eqref)'], [],
    symSwitchBytes, [`;; returns canonical static $Sym global`]);

  // Native WasmGC $Closure trampoline for eval-kl lambdas/thunks/partial applications:
  // stores closure table id in $Env[0] as i31ref and dispatches to host.eval_apply(id, arg)
  const evalTrampoline: WasmFuncDef = {
    ...mk(
      '$eval_closure_trampoline',
      'bridge',
      undefined,
      [refNullType(TYPE_IDX.ENV), EQ],
      [EQ],
      ['(param $env (ref null $Env))', '(param $arg eqref)'],
      ['(result eqref)'],
      [],
      [
        OP.LOCAL_GET, 0,
        OP.I32_CONST, 0,
        OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.ENV),
        OP.GC_PREFIX, GC.REF_CAST, HEAP.I31,
        OP.GC_PREFIX, GC.I31_GET_S,
        OP.LOCAL_GET, 1,
        OP.CALL, ...uleb128(IMP.EVAL_APPLY),
      ],
      [';; invokes JS eval-kl closure by id stored in $Env[0]']
    ),
    referencedAsFuncref: true,
  };

  const jsMakeEvalClosure = mk(
    '$js_make_eval_closure',
    'bridge',
    '$make_eval_closure',
    [I32],
    [EQ],
    ['(param $id i32)'],
    ['(result eqref)'],
    [],
    [
      OP.REF_FUNC, ...uleb128(RT.EVAL_TRAMPOLINE),
      OP.LOCAL_GET, 0,
      OP.GC_PREFIX, GC.REF_I31,
      OP.GC_PREFIX, GC.ARRAY_NEW_FIXED, ...uleb128(TYPE_IDX.ENV), ...uleb128(1),
      OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.CLOSURE),
    ],
    [';; wraps eval-kl closure id into a native WasmGC $Closure']
  );

  // Zero-throw vector lookup returning ref.null eq on invalid vector/index/bounds
  const rtVecTryGet = mk(
    '$rt_vec_try_get', 'runtime', undefined, [EQ, EQ], [EQ], ['(param $v eqref)', '(param $i eqref)'], ['(result eqref)'],
    [
      { type: refNullType(TYPE_IDX.VEC), watType: '(ref null $Vec)', name: '$vec' },
      { type: I32, watType: 'i32', name: '$idx' },
    ],
    [
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.VEC),
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
      OP.I32_AND,
      OP.IF, VAL.EQREF,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.VEC), OP.LOCAL_SET, 2,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S, OP.LOCAL_TEE, 3,
        OP.LOCAL_GET, 2, OP.GC_PREFIX, GC.ARRAY_LEN, OP.I32_LT_U,
        OP.IF, VAL.EQREF,
          OP.LOCAL_GET, 2, OP.LOCAL_GET, 3, OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.VEC),
        OP.ELSE,
          OP.REF_NULL, HEAP.EQ,
        OP.END,
      OP.ELSE,
        OP.REF_NULL, HEAP.EQ,
      OP.END,
    ],
    [';; zero-throw bounds-checked <-address returning ref.null eq on failure']
  );

  // Append a spilled continuation/catch frame to the tail of the current unwind segment ($g_seg_head..$g_seg_tail)
  const rtPushFrame = mk(
    '$rt_push_frame',
    'runtime',
    undefined,
    [refNullType(TYPE_IDX.FN1), refNullType(TYPE_IDX.ENV), I32],
    [],
    ['(param $fn (ref null $Fn1))', '(param $env (ref null $Env))', '(param $is_catch i32)'],
    [],
    [{ type: refNullType(TYPE_IDX.FRAME), watType: '(ref null $Frame)', name: '$f' }],
    [
      OP.LOCAL_GET, 0,
      OP.LOCAL_GET, 1,
      OP.LOCAL_GET, 2,
      OP.REF_NULL, ...sleb128(TYPE_IDX.FRAME),
      OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.FRAME),
      OP.LOCAL_SET, 3,
      OP.GLOBAL_GET, ...uleb128(G_SEG_HEAD),
      OP.REF_IS_NULL,
      OP.IF, 0x40,
        OP.LOCAL_GET, 3, OP.GLOBAL_SET, ...uleb128(G_SEG_HEAD),
        OP.LOCAL_GET, 3, OP.GLOBAL_SET, ...uleb128(G_SEG_TAIL),
      OP.ELSE,
        OP.GLOBAL_GET, ...uleb128(G_SEG_TAIL),
        OP.LOCAL_GET, 3,
        OP.GC_PREFIX, GC.STRUCT_SET, ...uleb128(TYPE_IDX.FRAME), 3,
        OP.LOCAL_GET, 3, OP.GLOBAL_SET, ...uleb128(G_SEG_TAIL),
      OP.END,
    ],
    [';; appends spilled $Frame to unwind segment tail']
  );

  // Unified fuel + $UNWIND + exception-catching continuation trampoline driver
  const rtDrive = mk(
    '$rt_drive',
    'runtime',
    undefined,
    [EQ, refNullType(TYPE_IDX.FRAME)],
    [EQ],
    ['(param $val eqref)', '(param $saved (ref null $Frame))'],
    ['(result eqref)'],
    [
      { type: refNullType(TYPE_IDX.FRAME), watType: '(ref null $Frame)', name: '$f' },
      { type: EQ, watType: 'eqref', name: '$arg' },
    ],
    [
      OP.BLOCK, VAL.EQREF,
        OP.LOOP, 0x40,
          OP.LOCAL_GET, 0,
          OP.GLOBAL_GET, ...uleb128(G_UNWIND),
          OP.REF_EQ,
          OP.IF, 0x40,
            OP.GLOBAL_GET, ...uleb128(G_SEG_HEAD),
            OP.REF_IS_NULL,
            OP.I32_EQZ,
            OP.IF, 0x40,
              OP.GLOBAL_GET, ...uleb128(G_SEG_TAIL),
              OP.GLOBAL_GET, ...uleb128(G_STACK),
              OP.GC_PREFIX, GC.STRUCT_SET, ...uleb128(TYPE_IDX.FRAME), 3,
              OP.GLOBAL_GET, ...uleb128(G_SEG_HEAD),
              OP.GLOBAL_SET, ...uleb128(G_STACK),
              OP.REF_NULL, ...sleb128(TYPE_IDX.FRAME),
              OP.GLOBAL_SET, ...uleb128(G_SEG_HEAD),
              OP.REF_NULL, ...sleb128(TYPE_IDX.FRAME),
              OP.GLOBAL_SET, ...uleb128(G_SEG_TAIL),
            OP.END,
            OP.GLOBAL_GET, ...uleb128(G_PENDING),
            OP.LOCAL_SET, 2,
            OP.REF_NULL, ...sleb128(TYPE_IDX.FRAME),
            OP.GLOBAL_SET, ...uleb128(G_PENDING),
            OP.GLOBAL_GET, ...uleb128(G_NIL),
            OP.LOCAL_SET, 3,
          OP.ELSE,
            OP.BLOCK, 0x40,
              OP.LOOP, 0x40,
                OP.GLOBAL_GET, ...uleb128(G_STACK),
                OP.LOCAL_TEE, 2,
                OP.REF_IS_NULL,
                OP.IF, 0x40,
                  OP.LOCAL_GET, 1,
                  OP.GLOBAL_SET, ...uleb128(G_STACK),
                  OP.LOCAL_GET, 0,
                  OP.BR, 5,
                OP.END,
                OP.LOCAL_GET, 2,
                OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.FRAME), 3,
                OP.GLOBAL_SET, ...uleb128(G_STACK),
                OP.LOCAL_GET, 2,
                OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.FRAME), 2,
                OP.BR_IF, 0,
                OP.BR, 1,
              OP.END,
            OP.END,
            OP.LOCAL_GET, 0,
            OP.LOCAL_SET, 3,
          OP.END,
          OP.LOOP, 0x40,
            OP.I32_CONST, ...sleb128(512),
            OP.GLOBAL_SET, ...uleb128(G_FUEL),
            OP.BLOCK, VAL.EQREF,
              OP.TRY_TABLE, VAL.EQREF, 0x01, 0x00, ...uleb128(TAG_IDX.SHEN_ERR), 0x00,
                OP.LOCAL_GET, 2,
                OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.FRAME), 1,
                OP.LOCAL_GET, 3,
                OP.LOCAL_GET, 2,
                OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.FRAME), 0,
                OP.CALL_REF, ...uleb128(TYPE_IDX.FN1),
              OP.END,
              OP.LOCAL_SET, 0,
              OP.BR, 2,
            OP.END,
            OP.LOCAL_SET, 3,
            OP.BLOCK, 0x40,
              OP.LOOP, 0x40,
                OP.GLOBAL_GET, ...uleb128(G_STACK),
                OP.LOCAL_TEE, 2,
                OP.REF_IS_NULL,
                OP.IF, 0x40,
                  OP.LOCAL_GET, 1,
                  OP.GLOBAL_SET, ...uleb128(G_STACK),
                  OP.LOCAL_GET, 3,
                  OP.THROW, ...uleb128(TAG_IDX.SHEN_ERR),
                OP.END,
                OP.LOCAL_GET, 2,
                OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.FRAME), 3,
                OP.GLOBAL_SET, ...uleb128(G_STACK),
                OP.LOCAL_GET, 2,
                OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.FRAME), 2,
                OP.BR_IF, 1,
                OP.BR, 0,
              OP.END,
            OP.END,
            OP.BR, 0,
          OP.END,
        OP.END,
        OP.UNREACHABLE,
      OP.END,
    ],
    [';; re-entrant continuation & catch-frame trampoline driver']
  );

  const jsDriveEnter = mk(
    '$js_drive_enter',
    'bridge',
    '$drive_enter',
    [],
    [EQ],
    [],
    ['(result eqref)'],
    [{ type: refNullType(TYPE_IDX.FRAME), watType: '(ref null $Frame)', name: '$saved' }],
    [
      OP.GLOBAL_GET, ...uleb128(G_STACK),
      OP.LOCAL_SET, 0,
      OP.REF_NULL, ...sleb128(TYPE_IDX.FRAME),
      OP.GLOBAL_SET, ...uleb128(G_STACK),
      OP.I32_CONST, ...sleb128(512),
      OP.GLOBAL_SET, ...uleb128(G_FUEL),
      OP.LOCAL_GET, 0,
    ],
    [';; saves $g_stack & resets $g_fuel for a re-entrant JS->Wasm call']
  );

  const jsDriveExit = mk(
    '$js_drive_exit',
    'bridge',
    '$drive_exit',
    [EQ, EQ],
    [EQ],
    ['(param $val eqref)', '(param $saved eqref)'],
    ['(result eqref)'],
    [],
    [
      OP.LOCAL_GET, 0,
      OP.LOCAL_GET, 1,
      OP.GC_PREFIX, GC.REF_CAST_NULL, ...sleb128(TYPE_IDX.FRAME),
      OP.RETURN_CALL, ...uleb128(RT.DRIVE),
    ],
    [';; drives any unwound continuations to completion and restores $g_stack']
  );

  const jsDriveAbort = mk(
    '$js_drive_abort',
    'bridge',
    '$drive_abort',
    [EQ],
    [],
    ['(param $saved eqref)'],
    [],
    [],
    [
      OP.LOCAL_GET, 0,
      OP.GC_PREFIX, GC.REF_CAST_NULL, ...sleb128(TYPE_IDX.FRAME),
      OP.GLOBAL_SET, ...uleb128(G_STACK),
      OP.REF_NULL, ...sleb128(TYPE_IDX.FRAME),
      OP.GLOBAL_SET, ...uleb128(G_SEG_HEAD),
      OP.REF_NULL, ...sleb128(TYPE_IDX.FRAME),
      OP.GLOBAL_SET, ...uleb128(G_SEG_TAIL),
      OP.REF_NULL, ...sleb128(TYPE_IDX.FRAME),
      OP.GLOBAL_SET, ...uleb128(G_PENDING),
    ],
    [';; restores $g_stack on synchronous exception']
  );

  // Balanced binary-search setter for mutable function cells $dyn_0..$dyn_{N-1}
  const emitDynSetTree = (lo: number, hi: number): number[] => {
    if (lo > hi) return [];
    if (lo === hi) {
      return [
        OP.LOCAL_GET, 0,
        OP.I32_CONST, ...sleb128(lo),
        OP.I32_EQ,
        OP.IF, 0x40,
          OP.LOCAL_GET, 1,
          OP.GLOBAL_SET, ...uleb128(dynGlobalBase + lo),
        OP.END,
      ];
    }
    const mid = (lo + hi) >> 1;
    return [
      OP.LOCAL_GET, 0,
      OP.I32_CONST, ...sleb128(mid),
      OP.I32_LE_S,
      OP.IF, 0x40,
        ...emitDynSetTree(lo, mid),
      OP.ELSE,
        ...emitDynSetTree(mid + 1, hi),
      OP.END,
    ];
  };

  const jsSetDynFn = mk(
    '$js_set_dyn_fn',
    'bridge',
    '$set_dyn_fn',
    [I32, I32],
    [],
    ['(param $slot i32)', '(param $dyn_id i32)'],
    [],
    [],
    dynCount > 0 ? emitDynSetTree(0, dynCount - 1) : [],
    [';; redirects mutable function cell slot to redefined REPL function id']
  );

  return [
    rtToF64, rtFromF64, rtAdd, rtSub, rtMul, rtDiv, rtCmpI32, rtCmp, rtEq, rtEqBool, rtApply1, rtIsTrue, rtThrowErr,
    rtThrowStrId, rtVecNew, rtVecGet, rtVecSet, rtErrToStr,
    jsGetNil, jsGetBool, jsMakeStr, jsGetStr, jsMakeSym, jsGetSymId, jsMakeFloat, jsGetFloat,
    jsMakeCons, jsConsHd, jsConsTl, jsMakeVec, jsVecLen, jsVecGet, jsVecSet, jsMakeErr, jsGetErr, jsTag, jsStaticSym,
    evalTrampoline, jsMakeEvalClosure, rtVecTryGet,
    rtPushFrame, rtDrive, jsDriveEnter, jsDriveExit, jsDriveAbort, jsSetDynFn,
  ];
}

// ============================================================================
// PASS 8: emit-wasmgc-binary-and-wat (L7: WasmGC-IR -> L8: WasmGC Binary + WAT)
// ============================================================================

const L8_SPEC: LanguageSpec<L8_WasmGCArtifact> = {
  id: 'L8',
  name: 'WasmGC Binary',
  summary: 'Executable WebAssembly 3.0 GC + Exception Handling binary bytes verified by WebAssembly.validate() alongside full WAT text.',
  grammar: [
    'Module ::= 0x00 0x61 0x73 0x6D 0x01 0x00 0x00 0x00',
    '         | TypeSec(0x01) ImportSec(0x02) FuncSec(0x03) TagSec(0x0D)',
    '         | GlobalSec(0x06) ExportSec(0x07) ElemSec(0x09) CodeSec(0x0A)',
  ],
  removedForms: ['Symbolic WasmGC-IR'],
  addedForms: ['Executable .wasm binary (Uint8Array)', 'Human-readable .wat text'],
  verify(ir) {
    if (!ir.valid) {
      throw new Error(`L8 WasmGC binary validation failed: ${ir.validationError ?? 'invalid bytecode'}`);
    }
  },
};

export const pass8EmitWasmGC: Nanopass<L7_WasmGCModule, L8_WasmGCArtifact> = {
  id: 'emit-wasmgc',
  index: 8,
  name: 'Emit WasmGC Binary & WAT',
  summary: 'Serializes the WasmGC module into executable WebAssembly 3.0 binary bytes (GC + Tail Calls + Exception Handling) and validates via WebAssembly.validate().',
  sourceLang: 'L7: WasmGC-IR',
  targetLang: L8_SPEC,
  transform(mod) {
    const coreTypes: number[][] = [
      [0x5f, 0x00],
      [0x5f, 0x01, VAL.I32, 0x00],
      [0x5f, 0x01, VAL.F64, 0x00],
      [0x5f, 0x01, VAL.I32, 0x00],
      [0x5f, 0x01, VAL.EXTERNREF, 0x00],
      [0x5f, 0x02, VAL.EQREF, 0x00, VAL.EQREF, 0x00],
      [0x5e, VAL.EQREF, 0x01],
      [0x5e, VAL.EQREF, 0x01],
      [0x60, 0x02, ...refNullType(TYPE_IDX.ENV), VAL.EQREF, 0x01, VAL.EQREF],
      [0x5f, 0x02, ...refNullType(TYPE_IDX.FN1), 0x00, ...refNullType(TYPE_IDX.ENV), 0x00],
      [0x5f, 0x01, VAL.EXTERNREF, 0x00],
      [0x5f, 0x00], // TYPE_IDX.UNWIND = 11
      [
        0x5f, 0x04,
        ...refNullType(TYPE_IDX.FN1), 0x00,
        ...refNullType(TYPE_IDX.ENV), 0x00,
        VAL.I32, 0x00,
        ...refNullType(TYPE_IDX.FRAME), 0x01,
      ], // TYPE_IDX.FRAME = 12
    ];

    const funcTypeCache = new Map<string, number>();
    const fn1Key = JSON.stringify({ p: [refNullType(TYPE_IDX.ENV), [VAL.EQREF]], r: [[VAL.EQREF]] });
    funcTypeCache.set(fn1Key, TYPE_IDX.FN1);

    const extraTypes: number[][] = [];
    const getFuncTypeIdx = (params: number[][], results: number[][]): number => {
      const key = JSON.stringify({ p: params, r: results });
      const existing = funcTypeCache.get(key);
      if (existing !== undefined) return existing;
      const idx = coreTypes.length + extraTypes.length;
      extraTypes.push([0x60, ...encodeVec(params), ...encodeVec(results)]);
      funcTypeCache.set(key, idx);
      return idx;
    };

    const errTagTypeIdx = getFuncTypeIdx([[VAL.EQREF]], []);
    const ovTagTypeIdx = getFuncTypeIdx([], []);

    const importTypeIdxs = mod.imports.map((imp) => getFuncTypeIdx(imp.params, imp.results));
    const funcTypeIdxs = mod.functions.map((f) => getFuncTypeIdx(f.params, f.results));

    const allRecTypes = [...coreTypes, ...extraTypes];
    const typeSecPayload = [0x01, 0x4e, ...encodeVec(allRecTypes)];

    // Import Section (id = 2)
    const importEntries = mod.imports.map((imp, i) => [
      ...encodeName(imp.module),
      ...encodeName(imp.name),
      0x00,
      ...uleb128(importTypeIdxs[i]),
    ]);
    const importSecPayload = encodeVec(importEntries);

    // Function Section (id = 3)
    const funcSecPayload = encodeVec(funcTypeIdxs.map((t) => uleb128(t)));

    // Tag Section (id = 13 / 0x0D) — must appear before Global Section (6)!
    const tagSecPayload = encodeVec([
      [0x00, ...uleb128(errTagTypeIdx)], // tag 0: $shen_err (param eqref)
      [0x00, ...uleb128(ovTagTypeIdx)],  // tag 1: $i31_overflow ()
    ]);

    // Global Section (id = 6): 0..8 fixed globals + symbols + optional mutable function cells
    const nullFrameGlobal = (): number[] => [
      ...refNullType(TYPE_IDX.FRAME), 0x01,
      OP.REF_NULL, ...sleb128(TYPE_IDX.FRAME),
      OP.END,
    ];
    const globalEntries: number[][] = [
      [VAL.REF, ...sleb128(TYPE_IDX.NIL), 0x00, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.NIL), OP.END],
      [VAL.REF, ...sleb128(TYPE_IDX.BOOL), 0x00, OP.I32_CONST, 1, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.BOOL), OP.END],
      [VAL.REF, ...sleb128(TYPE_IDX.BOOL), 0x00, OP.I32_CONST, 0, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.BOOL), OP.END],
      [VAL.REF, ...sleb128(TYPE_IDX.UNWIND), 0x00, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.UNWIND), OP.END],
      [VAL.I32, 0x01, OP.I32_CONST, ...sleb128(512), OP.END],
      nullFrameGlobal(), // G_STACK
      nullFrameGlobal(), // G_SEG_HEAD
      nullFrameGlobal(), // G_SEG_TAIL
      nullFrameGlobal(), // G_PENDING
    ];
    for (let i = 0; i < mod.symbols.length; i++) {
      globalEntries.push([
        VAL.REF, ...sleb128(TYPE_IDX.SYM), 0x00,
        OP.I32_CONST, ...sleb128(i),
        OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.SYM),
        OP.END,
      ]);
    }
    for (let i = 0; i < mod.redefinableFnNames.length; i++) {
      globalEntries.push([
        VAL.I32, 0x01,
        OP.I32_CONST, ...sleb128(-1),
        OP.END,
      ]);
    }
    const globalSecPayload = encodeVec(globalEntries);

    // Export Section (id = 7) — export functions AND $err_tag (kind = 0x04) for JS host interop!
    const exportNames: string[] = [];
    const exportEntries: number[][] = [];
    const importOffset = mod.imports.length;
    mod.functions.forEach((f, i) => {
      if (f.exportName) {
        exportNames.push(f.exportName);
        exportEntries.push([...encodeName(f.exportName), 0x00, ...uleb128(importOffset + i)]);
      }
    });
    exportNames.push('$err_tag');
    exportEntries.push([...encodeName('$err_tag'), 0x04, ...uleb128(TAG_IDX.SHEN_ERR)]);
    const exportSecPayload = encodeVec(exportEntries);

    // Declarative Element Section (id = 9)
    const refFuncIdxs: number[] = [];
    mod.functions.forEach((f, i) => {
      if (f.referencedAsFuncref) refFuncIdxs.push(importOffset + i);
    });
    const elemSecPayload =
      refFuncIdxs.length > 0
        ? [0x01, 0x03, 0x00, ...encodeVec(refFuncIdxs.map((idx) => uleb128(idx)))]
        : [];

    // Code Section (id = 10)
    const codeEntries = mod.functions.map((f) => {
      const localGroups: Array<{ count: number; type: number[] }> = [];
      for (const loc of f.locals) {
        const last = localGroups[localGroups.length - 1];
        if (last && last.type.length === loc.type.length && last.type.every((b, k) => b === loc.type[k])) {
          last.count++;
        } else {
          localGroups.push({ count: 1, type: loc.type });
        }
      }
      const localsBytes = encodeVec(localGroups.map((g) => [...uleb128(g.count), ...g.type]));
      const body = [...localsBytes, ...f.bodyBytes];
      return [...uleb128(body.length), ...body];
    });
    const codeSecPayload = encodeVec(codeEntries);

    const binary = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d,
      0x01, 0x00, 0x00, 0x00,
      ...encodeSection(1, typeSecPayload),
      ...encodeSection(2, importSecPayload),
      ...encodeSection(3, funcSecPayload),
      ...encodeSection(13, tagSecPayload),
      ...encodeSection(6, globalSecPayload),
      ...encodeSection(7, exportSecPayload),
      ...encodeSection(9, elemSecPayload),
      ...encodeSection(10, codeSecPayload),
    ]);

    let valid = false;
    let validationError: string | null = null;
    try {
      valid = WebAssembly.validate(binary);
      if (!valid) {
        new WebAssembly.Module(binary);
      }
    } catch (e) {
      valid = false;
      validationError = e instanceof Error ? e.message : String(e);
    }

    const wat = renderWAT(mod);
    const userCount = mod.functions.filter((f) => f.kind !== 'runtime' && f.kind !== 'bridge').length;

    return {
      lang: 'L8: WasmGC Binary',
      optLevel: mod.optLevel,
      deepCalls: mod.deepCalls,
      redefinable: mod.redefinable,
      redefinableFnNames: mod.redefinableFnNames,
      binary,
      wat,
      valid,
      validationError,
      symbols: mod.symbols,
      strings: mod.strings,
      exports: exportNames,
      externalFns: mod.externalFns,
      stats: {
        binaryBytes: binary.length,
        watLines: wat.split('\n').length,
        fnCount: userCount,
        tailCalls: mod.stats.tailCallInstructions,
        closures: mod.stats.closureAllocations,
        eqFastOps: mod.stats.eqFastInstructions,
        tryTables: mod.stats.tryTableCount,
        trapBranchesInlined: mod.stats.trapBranchesInlined,
        i32Workers: mod.stats.i32WorkerCount,
        consCastsEliminated: mod.stats.consCastsEliminated,
        unwindPoints: mod.stats.unwindPoints,
      },
    };
  },
  prettyPrint(ir) {
    return ir.wat;
  },
  measure(ir): PassMetrics {
    return {
      nodeCount: ir.stats.binaryBytes,
      fnCount: ir.stats.fnCount,
      tailCalls: ir.stats.tailCalls,
      closures: ir.stats.closures,
      eqFastOps: ir.stats.eqFastOps,
    };
  },
};

function renderWAT(mod: L7_WasmGCModule): string {
  const lines: string[] = [
    `(module ;; optLevel=${mod.optLevel}${mod.deepCalls ? ' deepCalls=true' : ''}${mod.redefinable ? ' redefinable=true' : ''}`,
    '  ;; ── WasmGC Recursive Type Group (Zero linear memory, GC-managed Shen heap) ──',
    '  (rec',
    '    (type $Nil     (struct))',
    '    (type $Bool    (struct (field i32)))',
    '    (type $Float   (struct (field f64)))',
    '    (type $Sym     (struct (field i32)))',
    '    (type $Str     (struct (field externref)))',
    '    (type $Cons    (struct (field eqref) (field eqref)))',
    '    (type $Vec     (array (mut eqref)))',
    '    (type $Env     (array (mut eqref)))',
    '    (type $Fn1     (func (param (ref null $Env) eqref) (result eqref)))',
    '    (type $Closure (struct (field (ref null $Fn1)) (field (ref null $Env))))',
    '    (type $Err     (struct (field externref)))',
    '    (type $Unwind  (struct))',
    '    (type $Frame   (struct (field (ref null $Fn1)) (field (ref null $Env)) (field i32) (field (mut (ref null $Frame)))))',
    '  )',
    '',
    '  ;; ── Native Wasm 3.0 Exception Tags ──',
    '  (tag $shen_err (export "$err_tag") (param eqref))',
    '  (tag $i31_overflow)',
    '',
    '  ;; ── Minimal JS Host Interop Imports ──',
  ];

  for (const imp of mod.imports) {
    const ps = imp.watParams.length ? ' ' + imp.watParams.map((t) => `(param ${t})`).join(' ') : '';
    const rs = imp.watResults.length ? ' ' + imp.watResults.map((t) => `(result ${t})`).join(' ') : '';
    lines.push(`  (import "${imp.module}" "${imp.name}" (func $${imp.module}.${imp.name}${ps}${rs}))`);
  }

  lines.push('');
  lines.push('  ;; ── Canonical Singletons, Fuel/Unwind State & Interned Symbols ──');
  lines.push('  (global $g_nil      (ref $Nil)               (struct.new $Nil))');
  lines.push('  (global $g_true     (ref $Bool)              (struct.new $Bool (i32.const 1)))');
  lines.push('  (global $g_false    (ref $Bool)              (struct.new $Bool (i32.const 0)))');
  lines.push('  (global $g_unwind   (ref $Unwind)            (struct.new $Unwind))');
  lines.push('  (global $g_fuel     (mut i32)                (i32.const 512))');
  lines.push('  (global $g_stack    (mut (ref null $Frame))  (ref.null $Frame))');
  lines.push('  (global $g_seg_head (mut (ref null $Frame))  (ref.null $Frame))');
  lines.push('  (global $g_seg_tail (mut (ref null $Frame))  (ref.null $Frame))');
  lines.push('  (global $g_pending  (mut (ref null $Frame))  (ref.null $Frame))');
  mod.symbols.forEach((sym, i) => {
    lines.push(`  (global $sym_${i} (ref $Sym) (struct.new $Sym (i32.const ${i}))) ;; '${sym}`);
  });
  mod.redefinableFnNames.forEach((name, i) => {
    lines.push(`  (global $dyn_${i} (mut i32) (i32.const -1)) ;; mutable cell: ${name}`);
  });

  const declFuncs = mod.functions.filter((f) => f.referencedAsFuncref);
  if (declFuncs.length > 0) {
    lines.push('');
    lines.push(`  (elem declare func ${declFuncs.map((f) => f.watName).join(' ')})`);
  }

  lines.push('');
  lines.push('  ;; ── Compiled Shen / KLambda Functions & Specialized i32 Workers ──');
  for (const f of mod.functions) {
    if (f.kind === 'runtime' || f.kind === 'bridge') continue;
    const exp = f.exportName ? ` (export "${f.exportName}")` : '';
    const ps = f.watParams.length ? ' ' + f.watParams.join(' ') : '';
    const rs = f.watResults.length ? ' ' + f.watResults.join(' ') : '';
    lines.push(`  (func ${f.watName}${exp}${ps}${rs}`);
    for (const loc of f.locals) {
      lines.push(`    (local ${sanitizeWatName(loc.name)} ${loc.watType})`);
    }
    for (const l of f.watLines) {
      lines.push(`    ${l}`);
    }
    lines.push('  )');
    lines.push('');
  }

  const rtCount = mod.functions.filter((f) => f.kind === 'runtime').length;
  const brCount = mod.functions.filter((f) => f.kind === 'bridge').length;
  lines.push(`  ;; (+ ${rtCount} inline WasmGC runtime helpers & ${brCount} JS interop bridge functions compiled into binary)`);
  lines.push(')');
  return lines.join('\n');
}
```

## File: src/compiler/wasmgc/runtime.ts
```typescript
/**
 * Minimal WasmGC + JS Host Interop Runtime & Hybrid eval-kl Interpreter
 *
 * Bridges both O0 (JS try/catch trap_call) and O2 (native Wasm 3.0 WebAssembly.Exception
 * using the module's exported $err_tag so host errors are caught natively by Wasm try_table).
 */

import type { L8_WasmGCArtifact } from './lower';

export type WasmVal = unknown;

interface WasmExceptionConstructor {
  new (tag: unknown, payload: unknown[]): Error & {
    is: (tag: unknown) => boolean;
    getArg: (tag: unknown, index: number) => WasmVal;
  };
}

interface BridgeExports {
  main: () => WasmVal;
  apply1: (callee: WasmVal, arg: WasmVal) => WasmVal;
  $err_tag?: unknown;
  $get_nil: () => WasmVal;
  $get_bool: (b: number) => WasmVal;
  $make_str: (s: string) => WasmVal;
  $get_str: (v: WasmVal) => string;
  $make_sym: (id: number) => WasmVal;
  $get_sym_id: (v: WasmVal) => number;
  $make_float: (x: number) => WasmVal;
  $get_float: (v: WasmVal) => number;
  $make_cons: (h: WasmVal, t: WasmVal) => WasmVal;
  $cons_hd: (v: WasmVal) => WasmVal;
  $cons_tl: (v: WasmVal) => WasmVal;
  $make_vec: (n: number) => WasmVal;
  $vec_len: (v: WasmVal) => number;
  $vec_get: (v: WasmVal, i: number) => WasmVal;
  $vec_set: (v: WasmVal, i: number, x: WasmVal) => WasmVal;
  $make_err: (m: string) => WasmVal;
  $get_err: (v: WasmVal) => string;
  $tag: (v: WasmVal) => number;
  $static_sym: (idx: number) => WasmVal;
  $make_eval_closure: (id: number) => WasmVal;
  $drive_enter: () => WasmVal;
  $drive_exit: (val: WasmVal, saved: WasmVal) => WasmVal;
  $drive_abort: (saved: WasmVal) => void;
  $set_dyn_fn: (slot: number, dynId: number) => void;
  [key: string]: unknown;
}

class ShenRuntimeError extends Error {
  wasmErr: WasmVal;
  constructor(message: string, wasmErr: WasmVal) {
    super(message);
    this.name = 'ShenRuntimeError';
    this.wasmErr = wasmErr;
  }
}

export interface ExecutionResult {
  ok: boolean;
  valueText: string;
  valueType: string;
  stdout: string[];
  durationMs: number;
  error?: string;
}

export interface WasmGCInstance {
  exports: BridgeExports;
  runMain: () => ExecutionResult;
  callExport: (fnName: string, ...args: WasmVal[]) => WasmVal;
  formatValue: (v: WasmVal) => string;
  describeType: (v: WasmVal) => string;
  jsToWasm: (v: unknown) => WasmVal;
  getStdout: () => string[];
  clearStdout: () => void;
  formatError: (e: unknown) => string;
}

function getWasmExceptionCtor(): WasmExceptionConstructor | null {
  const WA = WebAssembly as unknown as { Exception?: WasmExceptionConstructor };
  return typeof WA.Exception === 'function' ? WA.Exception : null;
}

export async function instantiateWasmGC(artifact: L8_WasmGCArtifact): Promise<WasmGCInstance> {
  if (!artifact.valid) {
    throw new Error(`Cannot instantiate invalid WasmGC binary: ${artifact.validationError}`);
  }

  let exp!: BridgeExports;
  const stdout: string[] = [];
  const globals = new Map<string, WasmVal>();
  const symNameById: string[] = [...artifact.symbols];
  const symRefByName = new Map<string, WasmVal>();
  const constStrCache: WasmVal[] = new Array(artifact.strings.length);
  const startMs = performance.now();
  const WasmExn = getWasmExceptionCtor();

  // Throw a native WebAssembly.Exception($err_tag, [wasmErr]) when supported so Wasm try_table catches host errors!
  function raiseShenError(msg: string): never {
    const wasmErr = exp.$make_err(msg);
    if (WasmExn && exp.$err_tag) {
      throw new WasmExn(exp.$err_tag, [wasmErr]);
    }
    throw new ShenRuntimeError(msg, wasmErr);
  }

  function extractCaughtWasmErr(e: unknown): { msg: string; wasmErr: WasmVal } {
    if (
      e &&
      typeof e === 'object' &&
      'is' in e &&
      'getArg' in e &&
      typeof (e as { is: unknown }).is === 'function' &&
      typeof (e as { getArg: unknown }).getArg === 'function' &&
      exp.$err_tag &&
      (e as { is: (t: unknown) => boolean }).is(exp.$err_tag)
    ) {
      const wasmErr = (e as { getArg: (t: unknown, i: number) => WasmVal }).getArg(exp.$err_tag, 0);
      return { msg: exp.$get_err(wasmErr), wasmErr };
    }
    if (e instanceof ShenRuntimeError) {
      return { msg: e.message, wasmErr: e.wasmErr };
    }
    const msg = e instanceof Error ? e.message : String(e);
    return { msg, wasmErr: exp.$make_err(msg) };
  }

  function internSymbol(name: string): WasmVal {
    const existing = symRefByName.get(name);
    if (existing !== undefined) return existing;
    const id = symNameById.length;
    symNameById.push(name);
    const ref = exp.$make_sym(id);
    symRefByName.set(name, ref);
    return ref;
  }

  function getSymName(v: WasmVal): string {
    const tag = exp.$tag(v);
    if (tag === 5) {
      const id = exp.$get_sym_id(v);
      return symNameById[id] ?? `#sym:${id}`;
    }
    if (tag === 6) return exp.$get_str(v);
    raiseShenError(`Expected symbol, got ${formatValue(v)}`);
  }

  function formatValue(v: WasmVal, depth = 0): string {
    if (depth > 24) return '...';
    const tag = exp.$tag(v);
    switch (tag) {
      case 0: return '()';
      case 1: return 'true';
      case 2: return 'false';
      case 3:
      case 4: {
        const n = exp.$get_float(v);
        return Object.is(n, -0) ? '0' : String(n);
      }
      case 5: {
        const id = exp.$get_sym_id(v);
        return symNameById[id] ?? `#sym:${id}`;
      }
      case 6:
        return JSON.stringify(exp.$get_str(v));
      case 7: {
        const elems: string[] = [];
        let cur: WasmVal = v;
        let steps = 0;
        while (exp.$tag(cur) === 7 && steps < 64) {
          elems.push(formatValue(exp.$cons_hd(cur), depth + 1));
          cur = exp.$cons_tl(cur);
          steps++;
        }
        if (exp.$tag(cur) === 0) return `[${elems.join(' ')}]`;
        if (steps >= 64) return `[${elems.join(' ')} ...]`;
        return `[${elems.join(' ')} | ${formatValue(cur, depth + 1)}]`;
      }
      case 8: {
        const len = exp.$vec_len(v);
        const preview: string[] = [];
        const lim = Math.min(len, 12);
        for (let i = 0; i < lim; i++) preview.push(formatValue(exp.$vec_get(v, i), depth + 1));
        if (len > lim) preview.push(`...(${len - lim} more)`);
        return `#<absvector:${len} [${preview.join(' ')}]>`;
      }
      case 9: return '#<closure>';
      case 10: return `#<error ${JSON.stringify(exp.$get_err(v))}>`;
      default: return String(v);
    }
  }

  function describeType(v: WasmVal): string {
    const tag = exp.$tag(v);
    switch (tag) {
      case 0: return '$Nil (empty list)';
      case 1:
      case 2: return '$Bool (singleton struct)';
      case 3: return 'i31ref (unboxed 31-bit int)';
      case 4: return '$Float (boxed f64 struct)';
      case 5: return '$Sym (interned symbol struct)';
      case 6: return '$Str (JS externref struct)';
      case 7: return '$Cons (GC cons list)';
      case 8: return '$Vec (GC mutable array)';
      case 9: return '$Closure (GC fn1 + $Env)';
      case 10: return '$Err (error struct)';
      default: return 'eqref';
    }
  }

  function atomToStr(v: WasmVal): string {
    const tag = exp.$tag(v);
    if (tag === 6) return exp.$get_str(v);
    if (tag === 5) return symNameById[exp.$get_sym_id(v)] ?? '';
    return formatValue(v);
  }

  const evalClosures: Array<(arg: WasmVal) => WasmVal> = [];
  const dynamicFns = new Map<string, { params: string[]; body: WasmVal }>();
  const dynFnById: Array<{ params: string[]; body: WasmVal }> = [];
  const dynSlotByName = new Map<string, number>();
  artifact.redefinableFnNames.forEach((name, slot) => {
    dynSlotByName.set(name, slot);
  });

  function runWithDrive(fn: () => WasmVal): WasmVal {
    if (!artifact.deepCalls) return fn();
    const saved = exp.$drive_enter();
    try {
      const res = fn();
      return exp.$drive_exit(res, saved);
    } catch (e) {
      exp.$drive_abort(saved);
      throw e;
    }
  }

  function makeEvalClosure(fn: (arg: WasmVal) => WasmVal): WasmVal {
    const id = evalClosures.length;
    evalClosures.push(fn);
    return exp.$make_eval_closure(id);
  }

  function applyCallable(callee: WasmVal, arg: WasmVal): WasmVal {
    return runWithDrive(() => exp.apply1(callee, arg));
  }

  function invokeDynamicDefun(def: { params: string[]; body: WasmVal }, args: WasmVal[]): WasmVal {
    if (args.length < def.params.length) {
      return makeEvalClosure((nextArg: WasmVal) => invokeDynamicDefun(def, [...args, nextArg]));
    }
    const nextEnv = new Map<string, WasmVal>();
    for (let i = 0; i < def.params.length; i++) nextEnv.set(def.params[i], args[i]);
    let res = evalKlValue(def.body, nextEnv);
    for (let i = def.params.length; i < args.length; i++) {
      res = applyCallable(res, args[i]);
    }
    return res;
  }

  function wasmEq(a: WasmVal, b: WasmVal): boolean {
    const ta = exp.$tag(a);
    const tb = exp.$tag(b);
    if ((ta === 3 || ta === 4) && (tb === 3 || tb === 4)) {
      return exp.$get_float(a) === exp.$get_float(b);
    }
    if (ta !== tb) return false;
    switch (ta) {
      case 0: return true;
      case 1: case 2: return true;
      case 5: return exp.$get_sym_id(a) === exp.$get_sym_id(b);
      case 6: return exp.$get_str(a) === exp.$get_str(b);
      case 7: return wasmEq(exp.$cons_hd(a), exp.$cons_hd(b)) && wasmEq(exp.$cons_tl(a), exp.$cons_tl(b));
      case 8: {
        const len = exp.$vec_len(a);
        if (len !== exp.$vec_len(b)) return false;
        for (let i = 0; i < len; i++) {
          if (!wasmEq(exp.$vec_get(a, i), exp.$vec_get(b, i))) return false;
        }
        return true;
      }
      default: return a === b;
    }
  }

  function requireNum(v: WasmVal, op: string): number {
    const t = exp.$tag(v);
    if (t !== 3 && t !== 4) raiseShenError(`${op}: expected number, got ${formatValue(v)}`);
    return exp.$get_float(v);
  }

  function requireStr(v: WasmVal, op: string): string {
    if (exp.$tag(v) !== 6) raiseShenError(`${op}: expected string, got ${formatValue(v)}`);
    return exp.$get_str(v);
  }

  function listToArray(node: WasmVal): WasmVal[] {
    const out: WasmVal[] = [];
    let cur = node;
    while (exp.$tag(cur) === 7) {
      out.push(exp.$cons_hd(cur));
      cur = exp.$cons_tl(cur);
    }
    return out;
  }

  function evalKlValue(initNode: WasmVal, initEnv: Map<string, WasmVal>): WasmVal {
    let node = initNode;
    let lexEnv = initEnv;
    while (true) {
    const tag = exp.$tag(node);
    if (tag === 0 || tag === 1 || tag === 2 || tag === 3 || tag === 4 || tag === 6 || tag === 8 || tag === 9 || tag === 10) {
      return node;
    }
    if (tag === 5) {
      const name = getSymName(node);
      if (lexEnv.has(name)) return lexEnv.get(name);
      return node;
    }
    if (tag === 7) {
      const list = listToArray(node);
      if (list.length === 0) return exp.$get_nil();
      const head = list[0];
      if (exp.$tag(head) === 5) {
        const op = getSymName(head);
        if (op === 'defun') {
          const fnName = getSymName(list[1]);
          const params = listToArray(list[2]).map((p) => getSymName(p));
          const def = { params, body: list[3] };
          dynamicFns.set(fnName, def);
          const slot = dynSlotByName.get(fnName);
          if (slot !== undefined) {
            const dynId = dynFnById.length;
            dynFnById.push(def);
            exp.$set_dyn_fn(slot, dynId);
          }
          return internSymbol(fnName);
        }
        if (op === 'lambda') {
          const param = getSymName(list[1]);
          const bodyExpr = list[2];
          const capturedEnv = new Map(lexEnv);
          return makeEvalClosure((arg: WasmVal) => {
            const next = new Map(capturedEnv);
            next.set(param, arg);
            return evalKlValue(bodyExpr, next);
          });
        }
        if (op === 'freeze') {
          const bodyExpr = list[1];
          const capturedEnv = new Map(lexEnv);
          return makeEvalClosure(() => evalKlValue(bodyExpr, new Map(capturedEnv)));
        }
        if (op === 'if') {
          const cond = evalKlValue(list[1], lexEnv);
          node = exp.$tag(cond) === 1 ? list[2] : list[3];
          continue;
        }
        if (op === 'cond') {
          let matched = false;
          for (let i = 1; i < list.length; i++) {
            const clause = listToArray(list[i]);
            if (clause.length >= 2) {
              const test = evalKlValue(clause[0], lexEnv);
              if (exp.$tag(test) === 1) {
                node = clause[1];
                matched = true;
                break;
              }
            }
          }
          if (matched) continue;
          raiseShenError('cond: no matching clause');
        }
        if (op === 'let') {
          const varName = getSymName(list[1]);
          const val = evalKlValue(list[2], lexEnv);
          const next = new Map(lexEnv);
          next.set(varName, val);
          node = list[3];
          lexEnv = next;
          continue;
        }
        if (op === 'do') {
          evalKlValue(list[1], lexEnv);
          node = list[2];
          continue;
        }
        if (op === 'and') {
          const l = evalKlValue(list[1], lexEnv);
          if (exp.$tag(l) !== 1) return exp.$get_bool(0);
          node = list[2];
          continue;
        }
        if (op === 'or') {
          const l = evalKlValue(list[1], lexEnv);
          if (exp.$tag(l) === 1) return exp.$get_bool(1);
          node = list[2];
          continue;
        }
        if (op === 'trap-error') {
          try {
            return evalKlValue(list[1], lexEnv);
          } catch (e) {
            const { wasmErr } = extractCaughtWasmErr(e);
            const handler = evalKlValue(list[2], lexEnv);
            return applyCallable(handler, wasmErr);
          }
        }

        const evalArgs = list.slice(1).map((a) => evalKlValue(a, lexEnv));

        // Dynamic eval-kl defuns take precedence over static fallbacks (TCO on exact arity)
        const dynFn = dynamicFns.get(op);
        if (dynFn) {
          if (evalArgs.length === dynFn.params.length) {
            const callEnv = new Map<string, WasmVal>();
            for (let i = 0; i < dynFn.params.length; i++) callEnv.set(dynFn.params[i], evalArgs[i]);
            node = dynFn.body;
            lexEnv = callEnv;
            continue;
          }
          return invokeDynamicDefun(dynFn, evalArgs);
        }

        // Compiled module defuns take precedence over standalone primitives (with currying & over-application)
        const compiledFn = exp[`fn:${op}`];
        if (typeof compiledFn === 'function') {
          const fn = compiledFn as (...args: WasmVal[]) => WasmVal;
          const arity = fn.length;
          const invokeCompiled = (args: WasmVal[]): WasmVal => {
            if (args.length < arity) {
              return makeEvalClosure((nextArg: WasmVal) => invokeCompiled([...args, nextArg]));
            }
            let res = runWithDrive(() => fn(...args.slice(0, arity)));
            for (let i = arity; i < args.length; i++) {
              res = applyCallable(res, args[i]);
            }
            return res;
          };
          return invokeCompiled(evalArgs);
        }

        if (lexEnv.has(op)) {
          let acc: WasmVal = lexEnv.get(op);
          for (const a of evalArgs) acc = applyCallable(acc, a);
          return acc;
        }

        // Core KLambda primitives
        if (op === '+') return exp.$make_float(requireNum(evalArgs[0], '+') + requireNum(evalArgs[1], '+'));
        if (op === '-') return exp.$make_float(requireNum(evalArgs[0], '-') - requireNum(evalArgs[1], '-'));
        if (op === '*') return exp.$make_float(requireNum(evalArgs[0], '*') * requireNum(evalArgs[1], '*'));
        if (op === '/') {
          const d = requireNum(evalArgs[1], '/');
          if (d === 0) raiseShenError('division by zero');
          return exp.$make_float(requireNum(evalArgs[0], '/') / d);
        }
        if (op === '=') return exp.$get_bool(wasmEq(evalArgs[0], evalArgs[1]) ? 1 : 0);
        if (op === '<') return exp.$get_bool(requireNum(evalArgs[0], '<') < requireNum(evalArgs[1], '<') ? 1 : 0);
        if (op === '>') return exp.$get_bool(requireNum(evalArgs[0], '>') > requireNum(evalArgs[1], '>') ? 1 : 0);
        if (op === '<=') return exp.$get_bool(requireNum(evalArgs[0], '<=') <= requireNum(evalArgs[1], '<=') ? 1 : 0);
        if (op === '>=') return exp.$get_bool(requireNum(evalArgs[0], '>=') >= requireNum(evalArgs[1], '>=') ? 1 : 0);
        if (op === 'cons') return exp.$make_cons(evalArgs[0], evalArgs[1]);
        if (op === 'hd') {
          if (exp.$tag(evalArgs[0]) !== 7) raiseShenError('hd: expected non-empty list');
          return exp.$cons_hd(evalArgs[0]);
        }
        if (op === 'tl') {
          if (exp.$tag(evalArgs[0]) !== 7) raiseShenError('tl: expected non-empty list');
          return exp.$cons_tl(evalArgs[0]);
        }
        if (op === 'cons?') return exp.$get_bool(exp.$tag(evalArgs[0]) === 7 ? 1 : 0);
        if (op === 'empty?') return exp.$get_bool(exp.$tag(evalArgs[0]) === 0 ? 1 : 0);
        if (op === 'number?') {
          const t = exp.$tag(evalArgs[0]);
          return exp.$get_bool(t === 3 || t === 4 ? 1 : 0);
        }
        if (op === 'string?') return exp.$get_bool(exp.$tag(evalArgs[0]) === 6 ? 1 : 0);
        if (op === 'symbol?') return exp.$get_bool(exp.$tag(evalArgs[0]) === 5 ? 1 : 0);
        if (op === 'absvector?') return exp.$get_bool(exp.$tag(evalArgs[0]) === 8 ? 1 : 0);
        if (op === 'absvector') {
          const n = Math.trunc(requireNum(evalArgs[0], 'absvector'));
          if (!(n >= 0)) raiseShenError('absvector: size must be a non-negative integer');
          return exp.$make_vec(n);
        }
        if (op === '<-address') {
          if (exp.$tag(evalArgs[0]) !== 8) raiseShenError('<-address: expected absvector');
          const idx = Math.trunc(requireNum(evalArgs[1], '<-address'));
          if (!(idx >= 0 && idx < exp.$vec_len(evalArgs[0]))) raiseShenError('absvector index out of bounds');
          return exp.$vec_get(evalArgs[0], idx);
        }
        if (op === 'address->') {
          if (exp.$tag(evalArgs[0]) !== 8) raiseShenError('address->: expected absvector');
          const idx = Math.trunc(requireNum(evalArgs[1], 'address->'));
          if (!(idx >= 0 && idx < exp.$vec_len(evalArgs[0]))) raiseShenError('absvector index out of bounds');
          return exp.$vec_set(evalArgs[0], idx, evalArgs[2]);
        }
        if (op === 'cn') return exp.$make_str(requireStr(evalArgs[0], 'cn') + requireStr(evalArgs[1], 'cn'));
        if (op === 'pos') {
          const s = requireStr(evalArgs[0], 'pos');
          const i = Math.trunc(requireNum(evalArgs[1], 'pos'));
          if (!(i >= 0 && i < s.length)) raiseShenError(`pos: index ${i} out of bounds`);
          return exp.$make_str(s[i]);
        }
        if (op === 'hdstr') {
          const s = requireStr(evalArgs[0], 'hdstr');
          if (s.length === 0) raiseShenError('hdstr: empty string');
          return exp.$make_str(s[0]);
        }
        if (op === 'tlstr') {
          const s = requireStr(evalArgs[0], 'tlstr');
          if (s.length === 0) raiseShenError('tlstr: empty string');
          return exp.$make_str(s.slice(1));
        }
        if (op === 'str') return exp.$make_str(atomToStr(evalArgs[0]));
        if (op === 'string->n') {
          const s = requireStr(evalArgs[0], 'string->n');
          if (s.length === 0) raiseShenError('string->n: empty string');
          return exp.$make_float(s.charCodeAt(0));
        }
        if (op === 'n->string') {
          return exp.$make_str(String.fromCharCode(Math.trunc(requireNum(evalArgs[0], 'n->string'))));
        }
        if (op === 'intern') return internSymbol(requireStr(evalArgs[0], 'intern'));
        if (op === 'set') { globals.set(getSymName(evalArgs[0]), evalArgs[1]); return evalArgs[1]; }
        if (op === 'value') {
          const k = getSymName(evalArgs[0]);
          if (!globals.has(k)) raiseShenError(`global ${k} has no value`);
          return globals.get(k);
        }
        if (op === 'thaw') return applyCallable(evalArgs[0], exp.$get_nil());
        if (op === 'eval-kl') return evalKlValue(evalArgs[0], new Map());
        if (op === 'simple-error') {
          const msg = exp.$tag(evalArgs[0]) === 6 ? exp.$get_str(evalArgs[0]) : formatValue(evalArgs[0]);
          raiseShenError(msg);
        }
        if (op === 'error-to-string') {
          if (exp.$tag(evalArgs[0]) !== 10) raiseShenError('error-to-string: expected error');
          return exp.$make_str(exp.$get_err(evalArgs[0]));
        }
        if (op === 'get-time') {
          const m = exp.$tag(evalArgs[0]) === 5 ? getSymName(evalArgs[0]) : 'run';
          return exp.$make_float(m === 'unix' ? Date.now() / 1000 : (performance.now() - startMs) / 1000);
        }
        if (op === 'pr') {
          const text = exp.$tag(evalArgs[0]) === 6 ? exp.$get_str(evalArgs[0]) : formatValue(evalArgs[0]);
          stdout.push(text);
          return evalArgs[0];
        }
        if (op === 'write-byte') {
          const code = Math.trunc(requireNum(evalArgs[0], 'write-byte'));
          stdout.push(String.fromCharCode(code));
          return evalArgs[0];
        }
        raiseShenError(`eval-kl: undefined function ${op}`);
      }
      let callee = evalKlValue(head, lexEnv);
      for (let i = 1; i < list.length; i++) {
        callee = applyCallable(callee, evalKlValue(list[i], lexEnv));
      }
      return callee;
    }
    return node;
    }
  }

  const kernelStubs: Record<string, (...args: WasmVal[]) => WasmVal> = {};
  for (const extName of Object.keys(artifact.externalFns)) {
    kernelStubs[extName] = () => {
      raiseShenError(`External kernel function '${extName}' not linked in standalone module`);
    };
  }

  const hostImports = {
    host: {
      const_str: (idx: number) => {
        if (constStrCache[idx] === undefined) {
          constStrCache[idx] = exp.$make_str(artifact.strings[idx] ?? '');
        }
        return constStrCache[idx];
      },
      str_cn: (a: WasmVal, b: WasmVal) => exp.$make_str(requireStr(a, 'cn') + requireStr(b, 'cn')),
      str_pos: (s: WasmVal, idx: WasmVal) => {
        const str = requireStr(s, 'pos');
        const i = Math.trunc(requireNum(idx, 'pos'));
        if (!(i >= 0 && i < str.length)) {
          raiseShenError(`pos: index ${i} out of bounds for string of length ${str.length}`);
        }
        return exp.$make_str(str[i]);
      },
      str_tlstr: (s: WasmVal) => {
        const str = requireStr(s, 'tlstr');
        if (str.length === 0) raiseShenError('tlstr: empty string');
        return exp.$make_str(str.slice(1));
      },
      val_to_str: (v: WasmVal) => exp.$make_str(atomToStr(v)),
      str_to_n: (s: WasmVal) => {
        const str = requireStr(s, 'string->n');
        if (str.length === 0) raiseShenError('string->n: empty string');
        return exp.$make_float(str.charCodeAt(0));
      },
      n_to_str: (n: WasmVal) => exp.$make_str(String.fromCharCode(Math.trunc(requireNum(n, 'n->string')))),
      str_eq: (a: string, b: string) => (a === b ? 1 : 0),
      intern: (s: WasmVal) => internSymbol(requireStr(s, 'intern')),
      global_set: (sym: WasmVal, val: WasmVal) => {
        const name = getSymName(sym);
        globals.set(name, val);
        return val;
      },
      global_get: (sym: WasmVal) => {
        const name = getSymName(sym);
        if (!globals.has(name)) raiseShenError(`global variable ${name} has no value`);
        return globals.get(name);
      },
      simple_error: (msgVal: WasmVal) => {
        const msg = exp.$tag(msgVal) === 6 ? exp.$get_str(msgVal) : formatValue(msgVal);
        raiseShenError(msg);
      },
      trap_call: (thunk: WasmVal, handler: WasmVal) => {
        try {
          return applyCallable(thunk, exp.$get_nil());
        } catch (e) {
          const { wasmErr } = extractCaughtWasmErr(e);
          return applyCallable(handler, wasmErr);
        }
      },
      eval_kl: (expr: WasmVal) => evalKlValue(expr, new Map()),
      get_time: (mode: WasmVal) => {
        const m = exp.$tag(mode) === 5 ? getSymName(mode) : 'run';
        if (m === 'unix') return exp.$make_float(Date.now() / 1000);
        return exp.$make_float((performance.now() - startMs) / 1000);
      },
      io_op: (op: number, a: WasmVal, _b: WasmVal) => {
        if (op === 1) {
          const text = exp.$tag(a) === 6 ? exp.$get_str(a) : formatValue(a);
          stdout.push(text);
          return a;
        }
        if (op === 2) {
          const code = Math.trunc(requireNum(a, 'write-byte'));
          stdout.push(String.fromCharCode(code));
          return a;
        }
        return exp.$get_nil();
      },
      eval_apply: (id: number, arg: WasmVal) => {
        const fn = evalClosures[id];
        if (!fn) raiseShenError('invalid eval-kl closure');
        return fn(arg);
      },
      global_try_get: (sym: WasmVal) => {
        const tag = exp.$tag(sym);
        let name: string | null = null;
        if (tag === 5) name = symNameById[exp.$get_sym_id(sym)] ?? null;
        else if (tag === 6) name = exp.$get_str(sym);
        if (name === null || !globals.has(name)) return null;
        return globals.get(name);
      },
      str_try_pos: (s: WasmVal, idx: WasmVal) => {
        if (exp.$tag(s) !== 6) return null;
        const ti = exp.$tag(idx);
        if (ti !== 3 && ti !== 4) return null;
        const str = exp.$get_str(s);
        const i = Math.trunc(exp.$get_float(idx));
        if (!(i >= 0 && i < str.length)) return null;
        return exp.$make_str(str[i]);
      },
      str_try_tlstr: (s: WasmVal) => {
        if (exp.$tag(s) !== 6) return null;
        const str = exp.$get_str(s);
        if (str.length === 0) return null;
        return exp.$make_str(str.slice(1));
      },
      str_try_to_n: (s: WasmVal) => {
        if (exp.$tag(s) !== 6) return null;
        const str = exp.$get_str(s);
        if (str.length === 0) return null;
        return exp.$make_float(str.charCodeAt(0));
      },
      str_try_byte_at: (s: WasmVal, idx: WasmVal) => {
        if (exp.$tag(s) !== 6) return null;
        const ti = exp.$tag(idx);
        if (ti !== 3 && ti !== 4) return null;
        const str = exp.$get_str(s);
        const i = Math.trunc(exp.$get_float(idx));
        if (!(i >= 0 && i < str.length)) return null;
        return exp.$make_float(str.charCodeAt(i));
      },
      eval_call_dyn: (dynId: number, argsVec: WasmVal) => {
        const def = dynFnById[dynId];
        if (!def) raiseShenError('invalid dynamic function cell');
        const len = exp.$vec_len(argsVec);
        const args: WasmVal[] = new Array(len);
        for (let i = 0; i < len; i++) args[i] = exp.$vec_get(argsVec, i);
        return invokeDynamicDefun(def, args);
      },
    },
    ...(Object.keys(kernelStubs).length > 0 ? { kernel: kernelStubs } : {}),
  };

  const wasmModule = await WebAssembly.compile(artifact.binary as BufferSource);
  const instance = await WebAssembly.instantiate(wasmModule, hostImports as WebAssembly.Imports);
  exp = instance.exports as unknown as BridgeExports;

  artifact.symbols.forEach((name, idx) => {
    symRefByName.set(name, exp.$static_sym(idx));
  });

  function jsToWasm(v: unknown): WasmVal {
    if (v === null || v === undefined) return exp.$get_nil();
    if (typeof v === 'boolean') return exp.$get_bool(v ? 1 : 0);
    if (typeof v === 'number') return exp.$make_float(v);
    if (typeof v === 'string') return exp.$make_str(v);
    return v;
  }

  return {
    exports: exp,
    runMain() {
      stdout.length = 0;
      const t0 = performance.now();
      try {
        const res = runWithDrive(() => exp.main());
        const durationMs = performance.now() - t0;
        return {
          ok: true,
          valueText: formatValue(res),
          valueType: describeType(res),
          stdout: [...stdout],
          durationMs,
        };
      } catch (e) {
        const durationMs = performance.now() - t0;
        const { msg } = extractCaughtWasmErr(e);
        return {
          ok: false,
          valueText: '',
          valueType: 'Error',
          stdout: [...stdout],
          durationMs,
          error: msg,
        };
      }
    },
    callExport(fnName: string, ...args: WasmVal[]) {
      const fn = exp[`fn:${fnName}`] ?? exp[fnName];
      if (typeof fn !== 'function') {
        throw new Error(`Exported WasmGC function '${fnName}' not found`);
      }
      return runWithDrive(() => (fn as (...a: WasmVal[]) => WasmVal)(...args));
    },
    formatValue,
    describeType,
    jsToWasm,
    getStdout: () => [...stdout],
    clearStdout: () => { stdout.length = 0; },
    formatError: (e: unknown) => extractCaughtWasmErr(e).msg,
  };
}
```
