/**
 * Yggdrasil-Shaken Shen Test Suite Benchmark & Verification
 *
 * For each official Shen test program in vendor/shen-43.7/tests/:
 *   1. Inlines the program with a `(define main -> <expr>)` entry point
 *   2. Runs `yggdrasil shake` to produce a minimal tree-shaken `.kl` slice
 *   3. Compiles the shaken slice directly with `shen-wasm` (O2) into a standalone WasmGC binary
 *   4. Validates with `WebAssembly.validate()`, instantiates, runs `(do (shen.initialise) (main))`,
 *      and verifies the result against the expected output.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { compileKLambdaToWasmGC } from '../src/compiler/pipeline.ts';
import { instantiateWasmGC } from '../src/compiler/wasmgc/runtime.ts';

const ROOT = process.cwd();
const TESTS_DIR = path.join(ROOT, 'vendor', 'shen-43.7', 'tests');

const CASES = [
  {
    name: 'prime.shen',
    file: 'prime.shen',
    expr: '(prime*? 97)',
    expected: 'true',
  },
  {
    name: 'n queens.shen',
    file: 'n queens.shen',
    expr: '(length (n-queens 5))',
    expected: '10',
  },
  {
    name: 'bubble version 2.shen',
    file: 'bubble version 2.shen',
    expr: '(bubble-sort [3 1 4 1 5 9 2 6])',
    expected: '[9 6 5 4 3 2 1 1]',
  },
  {
    name: 'einsteins-riddle.shen',
    file: 'einsteins-riddle.shen',
    expr: '(prolog? (riddle))',
    expected: 'german',
  },
  {
    name: 'powerset.shen',
    file: 'powerset.shen',
    expr: '(length (powerset* [1 2 3 4]))',
    expected: '16',
  },
  {
    name: 'cartprod.shen',
    file: 'cartprod.shen',
    expr: '(cartesian-product [1 2] [a b])',
    expected: '[[1 a] [1 b] [2 a] [2 b]]',
  },
  {
    name: 'change.shen',
    file: 'change.shen',
    expr: '(count-change 10)',
    expected: '11',
  },
  {
    name: 'unification.shen',
    file: 'unification.shen',
    expr: '(unify [f (intern "X") a] [f b (intern "Y")])',
    expected: '[[Y | a] [X | b]]',
  },
  {
    name: 'calculator.shen',
    file: 'calculator.shen',
    expr: '(do-calculation [[num 3] + [[num 4] * [num 5]]])',
    expected: '23',
  },
];

async function runCase(tmpBase, tc) {
  const slug = tc.name.replace(/[^a-zA-Z0-9_-]+/g, '_');
  const caseDir = path.join(tmpBase, slug);
  const outDir = path.join(caseDir, 'out');
  fs.mkdirSync(caseDir, { recursive: true });

  const srcPath = path.join(TESTS_DIR, tc.file);
  const progSrc = `${fs.readFileSync(srcPath, 'utf8')}\n\n(define main -> ${tc.expr})\n`;
  const progPath = path.join(caseDir, 'prog.shen');
  fs.writeFileSync(progPath, progSrc, 'utf8');

  // 1. Shake with yggdrasil
  const tShake0 = performance.now();
  execFileSync('yggdrasil', ['shake', progPath, outDir], { stdio: 'pipe' });
  const shakeMs = performance.now() - tShake0;

  const manifest = fs.readFileSync(path.join(outDir, 'yggdrasil.manifest.txt'), 'utf8');
  const needsEval = /needs-eval=true/.test(manifest);
  const kernelKl = fs.readFileSync(path.join(outDir, 'kernel.kl'), 'utf8');
  const userKl = fs.readFileSync(path.join(outDir, 'prog.kl'), 'utf8');
  const klBytes = Buffer.byteLength(kernelKl) + Buffer.byteLength(userKl);

  // 2. Compile shaken KLambda slice directly with shen-wasm (O2)
  const combinedKl = `${kernelKl}\n${userKl}\n(shen.initialise)\n(main)\n`;
  const tComp0 = performance.now();
  const compiled = compileKLambdaToWasmGC(combinedKl, { optLevel: 'O2', deepCalls: true });
  const compileMs = performance.now() - tComp0;

  if (!compiled.ok) {
    return { tc, ok: false, stage: 'compile', error: compiled.error, shakeMs, compileMs, klBytes, needsEval };
  }

  const wasmBytes = compiled.artifact.binary.byteLength;
  const valid = WebAssembly.validate(compiled.artifact.binary);
  if (!valid) {
    return { tc, ok: false, stage: 'validate', error: 'WebAssembly.validate() returned false', shakeMs, compileMs, klBytes, wasmBytes, needsEval };
  }

  // 3. Instantiate & run
  const tRun0 = performance.now();
  const inst = await instantiateWasmGC(compiled.artifact);
  const res = inst.runMain();
  const runMs = performance.now() - tRun0;

  if (!res.ok) {
    return { tc, ok: false, stage: 'run', error: res.error, shakeMs, compileMs, runMs, klBytes, wasmBytes, needsEval };
  }

  const actual = res.valueText;
  const ok = actual === tc.expected;
  return {
    tc,
    ok,
    stage: ok ? 'pass' : 'assert',
    error: ok ? undefined : `expected ${tc.expected}, got ${actual}`,
    actual,
    shakeMs,
    compileMs,
    runMs,
    klBytes,
    wasmBytes,
    needsEval,
  };
}

async function main() {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'shen-wasm-ygg-'));
  console.log('=== Yggdrasil-Shaken Shen 43.7 Test Suite on shen-wasm (O2) ===\n');
  console.log(
    `${'Program'.padEnd(24)} ${'Status'.padEnd(6)} ${'eval?'.padEnd(6)} ${'KL KB'.padStart(7)} ${'Wasm KB'.padStart(8)} ${'Shake'.padStart(8)} ${'Compile'.padStart(9)} ${'Run'.padStart(8)}`
  );
  console.log('-'.repeat(84));

  let passed = 0;
  let totalWasm = 0;
  let totalCompile = 0;
  let totalRun = 0;

  try {
    for (const tc of CASES) {
      const r = await runCase(tmpBase, tc);
      const status = r.ok ? 'PASS' : 'FAIL';
      const evalStr = r.needsEval ? 'yes' : 'no';
      const klKb = (r.klBytes / 1024).toFixed(1);
      const wasmKb = r.wasmBytes ? (r.wasmBytes / 1024).toFixed(1) : '-';
      const shakeStr = `${r.shakeMs.toFixed(0)}ms`;
      const compStr = `${r.compileMs.toFixed(0)}ms`;
      const runStr = r.runMs !== undefined ? `${r.runMs.toFixed(1)}ms` : '-';

      console.log(
        `${tc.name.padEnd(24)} ${status.padEnd(6)} ${evalStr.padEnd(6)} ${klKb.padStart(7)} ${wasmKb.padStart(8)} ${shakeStr.padStart(8)} ${compStr.padStart(9)} ${runStr.padStart(8)}`
      );
      if (r.ok) {
        passed++;
        totalWasm += r.wasmBytes;
        totalCompile += r.compileMs;
        totalRun += r.runMs;
      } else {
        console.log(`   -> [${r.stage}] ${r.error}`);
      }
    }
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }

  console.log('-'.repeat(84));
  console.log(
    `Passed: ${passed}/${CASES.length} | Avg Wasm: ${(totalWasm / Math.max(1, passed) / 1024).toFixed(1)} KB | Total Compile: ${totalCompile.toFixed(0)}ms | Total Run: ${totalRun.toFixed(1)}ms`
  );
  assert.equal(passed, CASES.length, `Only ${passed}/${CASES.length} shaken tests passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
