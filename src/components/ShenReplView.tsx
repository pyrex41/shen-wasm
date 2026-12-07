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
  let blockCommentDepth = 0;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (blockCommentDepth > 0) {
      if (ch === '\\' && next === '*') {
        blockCommentDepth++;
        i++;
      } else if (ch === '*' && next === '\\') {
        blockCommentDepth--;
        i++;
      }
      continue;
    }
    if (inString) {
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '\\' && next === '\\') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '\\' && next === '*') {
      blockCommentDepth++;
      i++;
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
  return !inString && blockCommentDepth === 0 && parens <= 0 && brackets <= 0 && braces <= 0;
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
