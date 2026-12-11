import { useState } from 'react';
import { ArrowUpRight, Play, RotateCcw } from 'lucide-react';
import type { CompileOptLevel } from '../compiler/nanopass/ast';
import { compileKLambdaToWasmGC } from '../compiler/pipeline';
import { instantiateWasmGC } from '../compiler/wasmgc/runtime';
import { PR26_BENCHMARKS, type BenchmarkSpec } from '../data/presets';
import { SHEN_SUITE_BENCHMARKS } from '../data/shenSuiteBenchmarks';
import { bootShen43WasmGC } from '../compiler/shenBoot';

interface LevelRun {
  ok: boolean;
  resultValue: string;
  totalMs: number;
  nsPerCall: number;
  binaryBytes: number;
  i32Workers: number;
  tryTables: number;
  consCse: number;
  error?: string;
}

interface BenchmarkComparison {
  o0: LevelRun;
  o2: LevelRun;
  speedup: number;
  exactMatch: boolean;
}

interface BenchmarkSuiteProps {
  onLoadBenchmarkCode: (title: string, source: string) => void;
}

export function BenchmarkSuite({ onLoadBenchmarkCode }: BenchmarkSuiteProps) {
  const [results, setResults] = useState<Record<string, BenchmarkComparison>>({});
  const [runningId, setRunningId] = useState<string | null>(null);
  const [runningAll, setRunningAll] = useState(false);
  const [treeShake, setTreeShake] = useState(true);
  const [shenSuiteResults, setShenSuiteResults] = useState<
    Record<string, { ok: boolean; loadMs: number; evalMs: number; result: string; matched: boolean; error?: string }>
  >({});
  const [runningShenSuite, setRunningShenSuite] = useState(false);

  const handleRunShenSuite = async () => {
    setRunningShenSuite(true);
    setShenSuiteResults({});
    try {
      const runtime = await bootShen43WasmGC();
      for (const spec of SHEN_SUITE_BENCHMARKS) {
        await new Promise((r) => setTimeout(r, 10));
        const tLoad0 = performance.now();
        const loadRes = runtime.evalShen(spec.source);
        const loadMs = performance.now() - tLoad0;
        if (!loadRes.ok) {
          setShenSuiteResults((prev) => ({
            ...prev,
            [spec.id]: {
              ok: false,
              loadMs,
              evalMs: 0,
              result: '',
              matched: false,
              error: loadRes.error ?? 'Load failed',
            },
          }));
          continue;
        }
        const tEval0 = performance.now();
        const evalRes = runtime.evalShen(spec.expr);
        const evalMs = performance.now() - tEval0;
        const resultStr = evalRes.output ?? '';
        const matched = evalRes.ok && resultStr.trim() === spec.expected;
        setShenSuiteResults((prev) => ({
          ...prev,
          [spec.id]: {
            ok: evalRes.ok,
            loadMs,
            evalMs,
            result: resultStr,
            matched,
            error: evalRes.error,
          },
        }));
      }
    } finally {
      setRunningShenSuite(false);
    }
  };

  async function measureLevel(spec: BenchmarkSpec, optLevel: CompileOptLevel): Promise<LevelRun> {
    const compiled = compileKLambdaToWasmGC(spec.source, { optLevel, treeShake });
    if (!compiled.ok || !compiled.artifact) {
      return {
        ok: false,
        resultValue: '',
        totalMs: 0,
        nsPerCall: 0,
        binaryBytes: 0,
        i32Workers: 0,
        tryTables: 0,
        consCse: 0,
        error: compiled.error ?? 'Compilation failed',
      };
    }

    const inst = await instantiateWasmGC(compiled.artifact);
    // Warmup runs for V8 Liftoff -> TurboFan tier-up
    for (let w = 0; w < 2; w++) {
      const warm = inst.runMain();
      if (!warm.ok) {
        return {
          ok: false,
          resultValue: '',
          totalMs: warm.durationMs,
          nsPerCall: 0,
          binaryBytes: compiled.artifact.stats.binaryBytes,
          i32Workers: compiled.artifact.stats.i32Workers,
          tryTables: compiled.artifact.stats.tryTables,
          consCse: compiled.artifact.stats.consCastsEliminated,
          error: warm.error,
        };
      }
    }

    // Best of 5 measured runs
    let bestMs = Infinity;
    let lastVal = '';
    for (let r = 0; r < 5; r++) {
      const exec = inst.runMain();
      if (!exec.ok) {
        return {
          ok: false,
          resultValue: '',
          totalMs: exec.durationMs,
          nsPerCall: 0,
          binaryBytes: compiled.artifact.stats.binaryBytes,
          i32Workers: compiled.artifact.stats.i32Workers,
          tryTables: compiled.artifact.stats.tryTables,
          consCse: compiled.artifact.stats.consCastsEliminated,
          error: exec.error,
        };
      }
      if (exec.durationMs < bestMs) bestMs = exec.durationMs;
      lastVal = exec.valueText;
    }

    return {
      ok: true,
      resultValue: lastVal,
      totalMs: bestMs,
      nsPerCall: (bestMs * 1_000_000) / spec.callsPerRun,
      binaryBytes: compiled.artifact.stats.binaryBytes,
      i32Workers: compiled.artifact.stats.i32Workers,
      tryTables: compiled.artifact.stats.tryTables,
      consCse: compiled.artifact.stats.consCastsEliminated,
    };
  }

  async function runComparison(spec: BenchmarkSpec): Promise<BenchmarkComparison> {
    const o0 = await measureLevel(spec, 'O0');
    const o2 = await measureLevel(spec, 'O2');
    const speedup = o0.ok && o2.ok && o2.nsPerCall > 0 ? o0.nsPerCall / o2.nsPerCall : 0;
    const exactMatch = o0.ok && o2.ok && o0.resultValue === o2.resultValue;
    return { o0, o2, speedup, exactMatch };
  }

  async function handleRunSingle(spec: BenchmarkSpec) {
    setRunningId(spec.id);
    await new Promise((r) => setTimeout(r, 20));
    const cmp = await runComparison(spec);
    setResults((prev) => ({ ...prev, [spec.id]: cmp }));
    setRunningId(null);
  }

  async function handleRunAll() {
    setRunningAll(true);
    for (const spec of PR26_BENCHMARKS) {
      setRunningId(spec.id);
      await new Promise((r) => setTimeout(r, 20));
      const cmp = await runComparison(spec);
      setResults((prev) => ({ ...prev, [spec.id]: cmp }));
    }
    setRunningId(null);
    setRunningAll(false);
  }

  const completedRuns = Object.values(results).filter((r) => r.o0.ok && r.o2.ok && r.speedup > 0);
  const geoMeanSpeedup =
    completedRuns.length > 0
      ? Math.exp(completedRuns.reduce((acc, r) => acc + Math.log(r.speedup), 0) / completedRuns.length)
      : null;

  return (
    <div className="max-w-7xl mx-auto px-6 py-8 space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-6 border-b border-slate-200 pb-6">
        <div className="space-y-1.5 max-w-2xl">
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 tabular-nums">
            <span>tizoc/shen-jit #26 suite</span>
            <span aria-hidden="true">·</span>
            <span>Live O0 vs O2 WasmGC profiler</span>
            <span aria-hidden="true">·</span>
            <span>Best of 5 runs after 2 warmups</span>
            {geoMeanSpeedup !== null && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-semibold text-emerald-700">
                  {geoMeanSpeedup.toFixed(2)}× geometric mean speedup ({completedRuns.length}/5)
                </span>
              </>
            )}
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            Live WasmGC Profiler &amp; Benchmark Suite
          </h1>
          <p className="text-sm text-slate-600">
            Compiles and profiles each PR #26 benchmark under both <code className="font-mono">O0</code> (baseline)
            and <code className="font-mono">O2</code> (native <code className="font-mono">try_table</code>, unboxed{' '}
            <code className="font-mono">i32</code> workers, fused branches, self-TCO loops, and cons-cast CSE) directly
            in your browser&apos;s WasmGC engine.
          </p>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          {Object.keys(results).length > 0 && (
            <button
              type="button"
              onClick={() => setResults({})}
              disabled={runningAll || runningId !== null}
              className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              Clear
            </button>
          )}
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setTreeShake((prev) => !prev)}
            disabled={runningAll || runningId !== null}
            title="Toggle Yggdrasil L0 dead-function tree shaking for benchmark compilation"
            className={`px-3 py-2 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 ${
              treeShake
                ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                : 'bg-white border-slate-300 text-slate-600 hover:text-slate-900 hover:bg-slate-50'
            }`}
          >
            Yggdrasil Shake: {treeShake ? 'ON' : 'OFF'}
          </button>
          <button
            type="button"
            onClick={handleRunAll}
            disabled={runningAll || runningId !== null}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Play className="w-3.5 h-3.5" />
            {runningAll ? 'Profiling O0 vs O2...' : 'Profile All 5 (O0 vs O2)'}
          </button>
        </div>
        </div>
      </div>

      {/* O0 vs O2 Comparison Table */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                <th className="py-3 px-4">Benchmark</th>
                <th className="py-3 px-4 text-right">Calls / Run</th>
                <th className="py-3 px-4 text-right">O0 Baseline</th>
                <th className="py-3 px-4 text-right">O2 Optimized</th>
                <th className="py-3 px-4 text-right">Speedup</th>
                <th className="py-3 px-4 text-right">O2 Size</th>
                <th className="py-3 px-4 text-right">PR #26 AOT deep</th>
                <th className="py-3 px-4 text-right">PR #26 JIT</th>
                <th className="py-3 px-4">Result</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {PR26_BENCHMARKS.map((spec) => {
                const cmp = results[spec.id];
                const isRunning = runningId === spec.id;
                const activeTags: string[] = [];
                if (cmp?.o2.i32Workers) activeTags.push(`${cmp.o2.i32Workers} i32 worker${cmp.o2.i32Workers > 1 ? 's' : ''}`);
                if (cmp?.o2.tryTables) activeTags.push('native try_table');
                if (cmp?.o2.consCse) activeTags.push(`${cmp.o2.consCse} cons CSE`);

                return (
                  <tr key={spec.id} className="hover:bg-slate-50/60 transition-colors">
                    <td className="py-3 px-4">
                      <div className="font-medium text-slate-900">{spec.name}</div>
                      <div className="text-slate-500 mt-0.5 max-w-xs">{spec.description}</div>
                      {activeTags.length > 0 && (
                        <div className="text-[11px] font-mono text-slate-400 mt-0.5">
                          {activeTags.join(' · ')}
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-4 font-mono text-right tabular-nums text-slate-600">
                      {spec.callsPerRun.toLocaleString()}
                    </td>
                    <td className="py-3 px-4 font-mono text-right tabular-nums text-slate-600">
                      {isRunning ? '...' : cmp?.o0.ok ? `${cmp.o0.nsPerCall.toFixed(2)} ns` : '—'}
                    </td>
                    <td className="py-3 px-4 font-mono text-right tabular-nums font-semibold text-blue-700">
                      {isRunning ? 'Running...' : cmp?.o2.ok ? `${cmp.o2.nsPerCall.toFixed(2)} ns` : '—'}
                    </td>
                    <td className="py-3 px-4 font-mono text-right tabular-nums font-semibold text-emerald-700">
                      {isRunning ? '...' : cmp && cmp.speedup > 0 ? `${cmp.speedup.toFixed(2)}×` : '—'}
                    </td>
                    <td className="py-3 px-4 font-mono text-right tabular-nums text-slate-600">
                      {cmp?.o2.ok ? `${cmp.o2.binaryBytes.toLocaleString()} B` : '—'}
                    </td>
                    <td className="py-3 px-4 font-mono text-right tabular-nums text-slate-500">
                      {spec.prAotDeepNs.toFixed(2)} ns
                    </td>
                    <td className="py-3 px-4 font-mono text-right tabular-nums text-slate-500">
                      {spec.prJitNs.toFixed(2)} ns
                    </td>
                    <td className="py-3 px-4 font-mono text-slate-800 whitespace-nowrap">
                      {cmp ? (
                        cmp.o2.ok ? (
                          <span>
                            {cmp.o2.resultValue}
                            {!cmp.exactMatch && <span className="text-red-600 ml-1">(mismatch!)</span>}
                          </span>
                        ) : (
                          <span className="text-red-600">Error: {cmp.o2.error}</span>
                        )
                      ) : (
                        'Not run'
                      )}
                    </td>
                    <td className="py-3 px-4 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-3">
                        <button
                          type="button"
                          onClick={() => handleRunSingle(spec)}
                          disabled={runningAll || runningId !== null}
                          className="text-blue-700 hover:underline font-medium disabled:opacity-50"
                        >
                          Profile
                        </button>
                        <button
                          type="button"
                          onClick={() => onLoadBenchmarkCode(spec.name, spec.source)}
                          className="inline-flex items-center gap-0.5 text-slate-600 hover:text-slate-900 font-medium"
                        >
                          Inspect
                          <ArrowUpRight className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Shen 43.7 Test Suite (9 Programs) */}
      <div className="space-y-3 pt-2">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-slate-900">
              Shen 43.7 Test Suite (9 Programs)
            </h2>
            <p className="text-xs text-slate-600">
              Official <code className="font-mono">vendor/shen-43.7/tests/</code> programs executed on the booted Shen 43.7 WasmGC image.
            </p>
          </div>
          <button
            type="button"
            onClick={handleRunShenSuite}
            disabled={runningShenSuite || runningAll || runningId !== null}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-emerald-700 rounded-lg hover:bg-emerald-800 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Play className="w-3.5 h-3.5" />
            {runningShenSuite ? 'Running Shen 43.7 Suite...' : 'Run All 9 Shen Tests'}
          </button>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                  <th className="py-3 px-4">Program</th>
                  <th className="py-3 px-4">Expression</th>
                  <th className="py-3 px-4 text-right">Load</th>
                  <th className="py-3 px-4 text-right">Eval</th>
                  <th className="py-3 px-4">Result</th>
                  <th className="py-3 px-4">Expected</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {SHEN_SUITE_BENCHMARKS.map((spec) => {
                  const res = shenSuiteResults[spec.id];
                  return (
                    <tr key={spec.id} className="hover:bg-slate-50/50">
                      <td className="py-3 px-4 font-mono font-medium text-slate-900 whitespace-nowrap">
                        {spec.name}
                      </td>
                      <td className="py-3 px-4 font-mono text-slate-700">
                        {spec.expr}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-600 whitespace-nowrap">
                        {res ? `${res.loadMs.toFixed(1)} ms` : '—'}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-900 font-medium whitespace-nowrap">
                        {res ? `${res.evalMs.toFixed(1)} ms` : '—'}
                      </td>
                      <td className="py-3 px-4 font-mono whitespace-nowrap">
                        {res ? (
                          res.ok ? (
                            <span className={res.matched ? 'text-emerald-700 font-semibold' : 'text-red-600 font-semibold'}>
                              {res.result} {res.matched ? '✓' : '✗'}
                            </span>
                          ) : (
                            <span className="text-red-600">Error: {res.error}</span>
                          )
                        ) : (
                          <span className="text-slate-400">Not run</span>
                        )}
                      </td>
                      <td className="py-3 px-4 font-mono text-slate-600 whitespace-nowrap">
                        {spec.expected}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* O2 Optimization Pass Summary */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-6 pt-2">
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-1.5">
          <h3 className="text-sm font-semibold text-slate-900">Native Wasm 3.0 try_table + throw</h3>
          <p className="text-xs leading-relaxed text-slate-600">
            In <code className="font-mono">O2</code>, <code className="font-mono">trap-error</code> lowers directly to
            inline <code className="font-mono">try_table (catch $shen_err)</code> without allocating thunk or handler
            closures or crossing the JS boundary. Host errors throw <code className="font-mono">WebAssembly.Exception</code>{' '}
            using the exported <code className="font-mono">$err_tag</code>.
          </p>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-1.5">
          <h3 className="text-sm font-semibold text-slate-900">Unboxed i32 Workers &amp; Branch Fusion</h3>
          <p className="text-xs leading-relaxed text-slate-600">
            Pass 6 fuses boolean predicates directly into raw <code className="font-mono">i32</code> branches and
            specializes recursive integer defuns (<code className="font-mono">fib</code>,{' '}
            <code className="font-mono">even?/odd?</code>, <code className="font-mono">trap-loop</code>) into unboxed{' '}
            <code className="font-mono">$fn$i32</code> workers that bail out on 31-bit overflow to IEEE 754 floats.
          </p>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-1.5">
          <h3 className="text-sm font-semibold text-slate-900">Self-TCO Loops &amp; Cons-Cast CSE</h3>
          <p className="text-xs leading-relaxed text-slate-600">
            Self-tail-recursive defuns lower to tight Wasm <code className="font-mono">loop</code> instructions with
            unchanged parameters kept invariant so V8 hoists <code className="font-mono">ref.cast $Closure</code> out of
            loops, while scoped CSE removes redundant <code className="font-mono">ref.cast $Cons</code> pairs (548
            eliminated across the Shen 43.7 kernel).
          </p>
        </div>
      </div>
    </div>
  );
}
