/**
 * Phase 1 Smoke & Soundness Verification Suite
 *
 * Verifies:
 *   1. All 9 KLambda compiler presets compile cleanly (O0 & O2), pass WebAssembly.validate(),
 *      and execute to matching results.
 *   2. Full Shen 43.7 kernel boots cleanly on WasmGC 3.0.
 *   3. Phase 1 soundness regressions:
 *      - (symbol? (lambda X X)) -> false
 *      - (symbol? (absvector 0)) -> false
 *      - (trap-error (str (cons 1 2)) (/. E "caught")) -> "caught"
 *      - (str (simple-error ...)) caught cleanly
 *      - Fast bulk REPL printing via write-string & char-stream?
 *   4. All 7 ShenReplView showcase expressions (factorial, Prolog, Shen-YACC, T* type checker,
 *      live kernel redefinition, 25k-deep non-tail recursion, closures/higher-order).
 */

import assert from 'node:assert/strict';
import { compileKLambdaToWasmGC } from '../src/compiler/pipeline.ts';
import { instantiateWasmGC } from '../src/compiler/wasmgc/runtime.ts';
import { bootShen43WasmGC } from '../src/compiler/shenBoot.ts';
import { parseWatFunctionForSmallStep, runSmallStepWasm } from '../src/compiler/superopt/smallStep.ts';
import { CODE_PRESETS } from '../src/data/presets.ts';

async function main() {
  console.log('=== Phase 1: Smoke & Soundness Test Suite ===');
  const tStart = performance.now();

  // 1. All 9 presets under O0 and O2
  console.log(`\n[1/3] Compiling & executing all ${CODE_PRESETS.length} presets (O0 + O2)...`);
  for (const preset of CODE_PRESETS) {
    const deepCalls = Boolean(preset.recommendedDeepCalls);
    const c0 = compileKLambdaToWasmGC(preset.source, { optLevel: 'O0', deepCalls });
    assert.equal(c0.ok, true, `Preset ${preset.id} O0 failed: ${c0.error}`);
    assert.equal(WebAssembly.validate(c0.artifact.binary), true, `Preset ${preset.id} O0 invalid Wasm`);

    const c2 = compileKLambdaToWasmGC(preset.source, { optLevel: 'O2', deepCalls });
    assert.equal(c2.ok, true, `Preset ${preset.id} O2 failed: ${c2.error}`);
    assert.equal(WebAssembly.validate(c2.artifact.binary), true, `Preset ${preset.id} O2 invalid Wasm`);

    const i0 = await instantiateWasmGC(c0.artifact);
    const i2 = await instantiateWasmGC(c2.artifact);
    const r0 = i0.runMain();
    const r2 = i2.runMain();
    assert.equal(r0.ok, true, `Preset ${preset.id} O0 runtime error: ${r0.error}`);
    assert.equal(r2.ok, true, `Preset ${preset.id} O2 runtime error: ${r2.error}`);
    assert.equal(r2.valueText, r0.valueText, `Preset ${preset.id} O0/O2 mismatch: ${r0.valueText} vs ${r2.valueText}`);
    console.log(`  PASS ${preset.id.padEnd(22)} => ${r2.valueText.slice(0, 60)}`);
  }

  // 2. Boot full Shen 43.7 kernel & run Phase 1 soundness checks
  console.log('\n[2/3] Booting Shen 43.7 WasmGC & verifying Phase 1 soundness + bulk printing...');
  const repl = await bootShen43WasmGC();
  console.log(
    `  Booted Shen ${repl.stats.version} (${repl.stats.fileCount} files, ${repl.stats.fnCount} fns, ${repl.stats.binaryBytes} bytes) in ${repl.stats.compileMs.toFixed(0)}ms + ${repl.stats.bootMs.toFixed(0)}ms`
  );

  const expectEval = (label, code, expectedSubstring) => {
    const res = repl.evalShen(code);
    assert.equal(res.ok, true, `${label} failed: ${res.error}\nOutput: ${res.output}`);
    assert.ok(
      res.output.includes(expectedSubstring),
      `${label}: expected output to contain ${JSON.stringify(expectedSubstring)}, got ${JSON.stringify(res.output)}`
    );
    console.log(`  PASS ${label}`);
  };

  expectEval('symbol? on closure is false', '(symbol? (/. X X))', 'false');
  expectEval('symbol? on absvector is false', '(symbol? (absvector 0))', 'false');
  expectEval('symbol? on cons is false', '(symbol? [1 2])', 'false');
  expectEval('symbol? on real symbol is true', '(symbol? foo)', 'true');
  expectEval('trap-error on (str (cons 1 2))', '(trap-error (str (cons 1 2)) (/. E "caught"))', '"caught"');
  expectEval('trap-error on (str (lambda))', '(trap-error (str (/. X X)) (/. E "caught-fn"))', '"caught-fn"');
  expectEval('char-stream? on stoutput is true', '(char-stream? (stoutput))', 'true');
  expectEval('bulk write-string printing', '(do (write-string "bulk-ok" (stoutput)) true)', 'bulk-ok');

  // 3. Showcase expressions
  console.log('\n[3/3] Running Shen 43.7 showcase expressions...');
  expectEval(
    'Recursive factorial',
    '(define fact 0 -> 1 N -> (* N (fact (- N 1)))) (fact 12)',
    '479001600'
  );
  expectEval(
    'Prolog unification',
    '(defprolog parent tom bob <--; bob ann <--;) (defprolog grandparent X Z <-- (parent X Y) (parent Y Z);) (prolog? (grandparent tom X) (return X))',
    'ann'
  );
  expectEval(
    'Shen-YACC parser',
    '(defcc <ab> a b := ok;) (compile (/. X (<ab> X)) [a b])',
    'ok'
  );
  expectEval(
    'T* type checker (+)',
    '(tc +) (define double { number --> number } X -> (+ X X)) (double 21)',
    '42 : number'
  );
  expectEval('T* type checker (-)', '(tc -)', 'false');
  expectEval(
    'Live kernel redefinition',
    '(define sum-plus-100 [] -> 100 [X | Xs] -> (+ X (sum-plus-100 Xs))) (let Before (map (function sum) [[1 2 3] [10 20]]) (do (eval-kl [defun sum [Xs] [sum-plus-100 Xs]]) (let After (map (function sum) [[1 2 3] [10 20]]) [Before After])))',
    '[[6 30] [106 130]]'
  );
  expectEval(
    '20,000-deep non-tail append ($UNWIND)',
    '(define mklist 0 Acc -> Acc N Acc -> (mklist (- N 1) [N | Acc])) (length (append (mklist 12000 []) (mklist 8000 [])))',
    '20000'
  );
  expectEval(
    'Higher-order map + closure',
    '(map (/. X (* X X)) [1 2 3 4 5])',
    '[1 4 9 16 25]'
  );

  // 4. Layer 2 Small-Step Wasm try_table catch & cross-frame unwind regression
  console.log('\n[4/4] Verifying Layer 2 small-step Wasm try_table catch clauses & unwind...');
  const throwerFn = parseWatFunctionForSmallStep(`(func $thrower (param $x i32) (result i32)
    local.get $x
    i32.const 0
    i32.lt_s
    if
      throw $i31_overflow
    end
    local.get $x
    i32.const 10
    i32.add
  )`);
  const catcherFn = parseWatFunctionForSmallStep(`(func $catcher (param $x i32) (result i32)
    block $on_ov
      try_table (result i32) (catch $i31_overflow $on_ov)
        local.get $x
        call $thrower
      end
      return
    end
    i32.const -999
  )`);
  const shenErrCatcherFn = parseWatFunctionForSmallStep(`(func $shen_catch (param $x i32) (result i32)
    block $handler (result eqref)
      try_table (result i32) (catch $shen_err 0)
        local.get $x
        i32.eqz
        if
          global.get $g_nil
          throw $shen_err
        end
        local.get $x
      end
      return
    end
    drop
    i32.const 42
  )`);
  assert.ok(throwerFn && catcherFn && shenErrCatcherFn, 'Failed to parse try_table test functions');
  const prog = {
    funcs: new Map([
      [throwerFn.watName, throwerFn],
      [catcherFn.watName, catcherFn],
      [shenErrCatcherFn.watName, shenErrCatcherFn],
    ]),
  };
  const memoCache = new Map();
  // Normal path
  const okRes = runSmallStepWasm(prog, '$catcher', [5], { memoize: true, memoCache });
  assert.deepEqual(okRes.status, 'ok');
  assert.equal(okRes.value.v, 15);
  // Caught cross-frame $i31_overflow (first call + memoized second call!)
  const caught1 = runSmallStepWasm(prog, '$catcher', [-1], { memoize: true, memoCache });
  assert.equal(caught1.status, 'ok');
  assert.equal(caught1.value.v, -999);
  const uncaughtDirect = runSmallStepWasm(prog, '$thrower', [-1], { memoize: true, memoCache });
  assert.equal(uncaughtDirect.status, 'overflow');
  // Now $thrower(-1) is cached as 'overflow' — calling $catcher(-1) must STILL catch it!
  const caught2 = runSmallStepWasm(prog, '$catcher', [-1], { memoize: true, memoCache });
  assert.equal(caught2.status, 'ok');
  assert.equal(caught2.value.v, -999);
  // Caught $shen_err with eqref payload + numeric depth 0
  const caughtShenErr = runSmallStepWasm(prog, '$shen_catch', [0]);
  assert.equal(caughtShenErr.status, 'ok');
  assert.equal(caughtShenErr.value.v, 42);
  console.log('  PASS Layer 2 try_table catch, cross-frame unwind & memoized overflow catch');

  // 5. Unboxed f64 worker fallback ($i31_overflow -> $fn$f64 + direct $Float entry + TryInline)
  console.log('\n[5/5] Verifying unboxed $fn$f64 worker fallback & direct $Float fast path...');
  const f64Cases = [
    {
      label: 'sum-tail(1000000, 0) i31_overflow -> $f64 worker',
      src: `(defun sum-tail (N Acc) (if (< N 1) Acc (sum-tail (- N 1) (+ Acc N)))) (sum-tail 1000000 0)`,
      expected: '500000500000',
    },
    {
      label: 'sum-tail(1000000, 1073741824.0) direct $Float -> $f64 worker',
      src: `(defun sum-tail (N Acc) (if (< N 1) Acc (sum-tail (- N 1) (+ Acc N)))) (sum-tail 1000000 1073741824.0)`,
      expected: '501074241824',
    },
    {
      label: 'trap-loop(100, 1073741800) TryInline i31_overflow -> $f64 worker',
      src: `(defun trap-loop (N Acc) (if (= N 0) Acc (trap-loop (- N 1) (trap-error (+ Acc 1) (lambda E 0))))) (trap-loop 100 1073741800)`,
      expected: '1073741900',
    },
    {
      label: 'even?(100000.0) direct $Float -> eqref-returning $f64 worker',
      src: `(defun even? (N) (if (= N 0) true (odd? (- N 1)))) (defun odd? (N) (if (= N 0) false (even? (- N 1)))) (even? 100000.0)`,
      expected: 'true',
    },
  ];
  for (const tc of f64Cases) {
    const c2 = compileKLambdaToWasmGC(tc.src, { optLevel: 'O2' });
    assert.equal(c2.ok, true, `${tc.label} compile failed: ${c2.error}`);
    assert.equal(WebAssembly.validate(c2.artifact.binary), true, `${tc.label} invalid Wasm`);
    const hasF64Worker = c2.l7Module.functions.some((f) => f.kind === 'f64-worker');
    assert.equal(hasF64Worker, true, `${tc.label}: expected f64-worker to be emitted`);
    const inst = await instantiateWasmGC(c2.artifact);
    const res = inst.runMain();
    assert.equal(res.ok, true, `${tc.label} runtime error: ${res.error}`);
    assert.equal(res.valueText, tc.expected, `${tc.label}: expected ${tc.expected}, got ${res.valueText}`);
    console.log(`  PASS ${tc.label} => ${res.valueText} (${res.durationMs.toFixed(2)}ms)`);
  }

  console.log(`\nALL PHASE 1 SMOKE & SOUNDNESS TESTS PASSED in ${(performance.now() - tStart).toFixed(0)}ms!`);
}

main().catch((err) => {
  console.error('\nSMOKE SUITE FAILED:', err);
  process.exit(1);
});
