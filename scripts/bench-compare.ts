#!/usr/bin/env node
/**
 * Apples-to-apples benchmark harness for shen-wasm.
 * Runs the curated PR26 benchmark set (and related deep recursion cases)
 * with compileKLambdaToWasmGC + instantiateWasmGC, comparing opt levels.
 *
 * Usage:
 *   npx tsx scripts/bench-compare.ts
 *   npx tsx scripts/bench-compare.ts --json
 */

import { performance } from 'node:perf_hooks';
import { PR26_BENCHMARKS, type BenchmarkSpec } from '../src/data/presets';
import { compileKLambdaToWasmGC } from '../src/compiler/pipeline';
import { instantiateWasmGC } from '../src/compiler/wasmgc/runtime';
import type { CompileOptLevel } from '../src/compiler/nanopass/ast';

interface LevelRun {
  ok: boolean;
  optLevel: CompileOptLevel;
  resultValue: string;
  totalMs: number;
  nsPerCall: number;
  binaryBytes: number;
  i32Workers?: number;
  tryTables?: number;
  consCse?: number;
  error?: string;
}

function pickBenchmarks(): BenchmarkSpec[] {
  // Include the core set mentioned: fib, even/odd, closure-calls, nrev, trap-error, deep append
  const wantIds = new Set(['fib', 'even-odd', 'closure-calls', 'nrev', 'trap-error', 'deep-nontail']);
  const selected = PR26_BENCHMARKS.filter((b) => wantIds.has(b.id));
  // If some missing, fall back to all PR26
  return selected.length >= 5 ? selected : PR26_BENCHMARKS;
}

async function measureLevel(spec: BenchmarkSpec, optLevel: CompileOptLevel): Promise<LevelRun> {
  const compiled = compileKLambdaToWasmGC(spec.source, { optLevel });
  if (!compiled.ok || !compiled.artifact) {
    return {
      ok: false,
      optLevel,
      resultValue: '',
      totalMs: 0,
      nsPerCall: 0,
      binaryBytes: 0,
      error: compiled.error ?? compiled.failedStage ?? 'Compilation failed',
    };
  }

  const inst = await instantiateWasmGC(compiled.artifact);

  // Warmup (helps V8 tiering in Node too)
  for (let w = 0; w < 2; w++) {
    const warm = inst.runMain();
    if (!warm.ok) {
      return {
        ok: false,
        optLevel,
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

  let bestMs = Infinity;
  let lastVal = '';
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    const exec = inst.runMain();
    const t1 = performance.now();
    const ms = exec.durationMs ?? (t1 - t0);
    if (!exec.ok) {
      return {
        ok: false,
        optLevel,
        resultValue: '',
        totalMs: ms,
        nsPerCall: 0,
        binaryBytes: compiled.artifact.stats.binaryBytes,
        i32Workers: compiled.artifact.stats.i32Workers,
        tryTables: compiled.artifact.stats.tryTables,
        consCse: compiled.artifact.stats.consCastsEliminated,
        error: exec.error,
      };
    }
    if (ms < bestMs) bestMs = ms;
    lastVal = exec.valueText;
  }

  return {
    ok: true,
    optLevel,
    resultValue: lastVal,
    totalMs: bestMs,
    nsPerCall: (bestMs * 1_000_000) / spec.callsPerRun,
    binaryBytes: compiled.artifact.stats.binaryBytes,
    i32Workers: compiled.artifact.stats.i32Workers,
    tryTables: compiled.artifact.stats.tryTables,
    consCse: compiled.artifact.stats.consCastsEliminated,
  };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const asJson = args.has('--json');

  const benches = pickBenchmarks();
  const results: Array<{
    id: string;
    name: string;
    callsPerRun: number;
    o0?: LevelRun;
    o2?: LevelRun;
    speedup?: number;
    exactMatch?: boolean;
  }> = [];

  for (const spec of benches) {
    const o0 = await measureLevel(spec, 'O0');
    const o2 = await measureLevel(spec, 'O2');
    const speedup = o0.ok && o2.ok && o2.nsPerCall > 0 ? o0.nsPerCall / o2.nsPerCall : undefined;
    const exactMatch = o0.ok && o2.ok && o0.resultValue === o2.resultValue;
    results.push({ id: spec.id, name: spec.name, callsPerRun: spec.callsPerRun, o0, o2, speedup, exactMatch });
  }

  if (asJson) {
    console.log(JSON.stringify({ node: process.version, platform: process.platform, results }, null, 2));
    return;
  }

  console.log(`shen-wasm bench-compare (node ${process.version}, ${process.platform})`);
  console.log('='.repeat(80));
  for (const r of results) {
    console.log(`\n[${r.id}] ${r.name} (calls/run=${r.callsPerRun})`);
    if (!r.o0?.ok) console.log(`  O0: FAIL ${r.o0?.error ?? 'unknown'}`);
    else console.log(`  O0: ${r.o0.nsPerCall.toFixed(3)} ns/call, best=${r.o0.totalMs.toFixed(2)} ms, val=${JSON.stringify(r.o0.resultValue)}, bytes=${r.o0.binaryBytes}`);
    if (!r.o2?.ok) console.log(`  O2: FAIL ${r.o2?.error ?? 'unknown'}`);
    else console.log(`  O2: ${r.o2.nsPerCall.toFixed(3)} ns/call, best=${r.o2.totalMs.toFixed(2)} ms, val=${JSON.stringify(r.o2.resultValue)}, bytes=${r.o2.binaryBytes}`);
    if (r.speedup != null) console.log(`  speedup O0/O2: ${r.speedup.toFixed(2)}x, exactMatch=${r.exactMatch}`);
  }
  console.log('\nNote: This harness compares shen-wasm O0 vs O2 in this environment. External ShenScript/Wasm baselines require separate runs (not available here).');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
