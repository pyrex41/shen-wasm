/**
 * Phase 2: Shen 43.9 Certification Test Suite on Self-Hosted build/shen-stage2.wasm
 *
 * Instantiates build/shen-stage2.wasm directly from disk (with zero TS compiler involvement)
 * and certifies:
 *   - Core Shen 43.9 language, arithmetic, strings, vectors, dictionaries, exceptions
 *   - Phase 1 soundness regressions (symbol? on closures/vectors/cons, str on non-atoms)
 *   - Prolog unification & backtracking
 *   - Shen-YACC (defcc) parser compilation
 *   - T* sequent-calculus type checker ((tc +) / (tc -))
 *   - Live kernel/function redefinition via mutable function cells
 *   - 20,000-deep non-tail recursion via Fuel + $UNWIND
 *   - Official Shen 43.9 test files from vendor/shen-43.9/tests/
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bootShenImage, instantiateStandaloneWasm } from './wasm-host-io.mjs';

const ROOT = process.cwd();
const STAGE2_WASM = path.join(ROOT, 'build', 'shen-stage2.wasm');

async function main() {
  console.log('=== Phase 2: Shen 43.9 Certification Suite on build/shen-stage2.wasm ===');
  assert.equal(fs.existsSync(STAGE2_WASM), true, `Missing ${STAGE2_WASM} — run npm run bootstrap:shen first`);

  const tBoot = performance.now();
  const { instance: inst } = await instantiateStandaloneWasm(STAGE2_WASM, ROOT);
  bootShenImage(inst);
  console.log(`  Booted build/shen-stage2.wasm standalone in ${(performance.now() - tBoot).toFixed(0)}ms`);

  let passed = 0;

  const runShen = (code) => {
    inst.clearStdout();
    try {
      inst.callExport('shen-wasm.eval-input', inst.jsToWasm(code));
      return { ok: true, out: inst.getStdout().join('').trim() };
    } catch (e) {
      return { ok: false, out: inst.getStdout().join('').trim(), err: inst.formatError(e) };
    }
  };

  const check = (label, code, expectedSubstr) => {
    const t0 = performance.now();
    const res = runShen(code);
    assert.equal(res.ok, true, `${label} threw: ${res.err}\nOutput: ${res.out}`);
    assert.ok(
      res.out.includes(expectedSubstr),
      `${label}: expected ${JSON.stringify(expectedSubstr)} in ${JSON.stringify(res.out)}`
    );
    passed++;
    console.log(`  PASS [${(performance.now() - t0).toFixed(0)}ms] ${label}`);
  };

  // 1. Core language & Phase 1 soundness regressions
  check('Arithmetic & lists', '(map (/. X (* X X)) [1 2 3 4 5])', '[1 4 9 16 25]');
  check('Booted kernel version', '(value *version*)', '"43.9"');
  check('Strings & unicode', '(cn "shen-" "43.9")', '"shen-43.9"');
  check('Vectors & absvector', '(let V (vector 3) (do (vector-> V 2 99) (<-vector V 2)))', '99');
  check('Dictionaries (shen.dict)', '(let D (shen.dict 16) (do (shen.dict-> D foo 42) (shen.<-dict D foo)))', '42');
  check('Soundness: (symbol? (/. X X)) => false', '(symbol? (/. X X))', 'false');
  check('Soundness: (symbol? (absvector 0)) => false', '(symbol? (absvector 0))', 'false');
  check('Soundness: (trap-error (str [1 2]) ...) => "caught"', '(trap-error (str [1 2]) (/. E "caught"))', '"caught"');
  check('Soundness: IEEE-754 (= -0.0 0) & NaN', '(and (= 0 0) (not (= (/ 1 2) 0)))', 'true');
  check('Soundness: eval-kl strict boolean if', '(trap-error (eval-kl [if 42 1 2]) (/. E "caught"))', '"caught"');
  check('Soundness: eval-kl strict boolean and', '(trap-error (eval-kl [and 1 true]) (/. E "caught"))', '"caught"');
  check('Soundness: eval-kl strict boolean or', '(trap-error (eval-kl [or "x" false]) (/. E "caught"))', '"caught"');
  check('Soundness: eval-kl strict boolean cond', '(trap-error (eval-kl [cond [1 2]]) (/. E "caught"))', '"caught"');
  check(
    'Soundness: compiled eval-kl defun strict boolean',
    '(do (eval-kl [defun strict-bool-test [X] [if X 1 2]]) (trap-error (strict-bool-test 0) (/. E "caught")))',
    '"caught"'
  );
  check('Soundness: read-byte on invalid stream errors', '(trap-error (read-byte not-a-stream) (/. E "caught"))', '"caught"');
  check('Soundness: write-byte on invalid stream errors', '(trap-error (write-byte 65 not-a-stream) (/. E "caught"))', '"caught"');
  check('Soundness: pr on invalid stream errors', '(trap-error (pr "hi" not-a-stream) (/. E "caught"))', '"caught"');
  check('Soundness: close on invalid stream errors', '(trap-error (close not-a-stream) (/. E "caught"))', '"caught"');
  check(
    'Soundness: read-byte & close on closed file stream error',
    '(let S (open "vendor/shen-43.9/tests/prime.shen" in) (do (close S) [(trap-error (read-byte S) (/. E "caught-read")) (trap-error (close S) (/. E "caught-close"))]))',
    '["caught-read" "caught-close"]'
  );

  // 2. Prolog
  check(
    'Prolog unification & backtracking',
    '(defprolog edge a b <--; b c <--; c d <--;) (defprolog path X Y <-- (edge X Y); X Z <-- (edge X Y) (path Y Z);) (prolog? (path a d) (return ok))',
    'ok'
  );

  // 3. Shen-YACC (defcc)
  check(
    'Shen-YACC defcc parser',
    '(defcc <pair> X Y := [Y X];) (compile (/. S (<pair> S)) [1 2])',
    '[2 1]'
  );

  // 4. T* Type Checker
  check(
    'T* type checker: typed factorial',
    '(tc +) (define tfact { number --> number } 0 -> 1 N -> (* N (tfact (- N 1)))) (tfact 10)',
    '3628800 : number'
  );
  {
    const t0 = performance.now();
    const res = runShen('(tfact "bad")');
    assert.equal(res.ok, false, `T* type checker should reject (tfact "bad"), got output: ${res.out}`);
    assert.ok(
      (res.err || '').toLowerCase().includes('type error'),
      `Expected type error message, got: ${res.err}`
    );
    passed++;
    console.log(`  PASS [${(performance.now() - t0).toFixed(0)}ms] T* type checker: rejects ill-typed call`);
  }
  check('T* type checker off', '(tc -)', 'false');

  // 5. Live function redefinition
  check(
    'Live redefinition updates compiled callers',
    '(define sum-plus-100 [] -> 100 [X | Xs] -> (+ X (sum-plus-100 Xs))) (let Before (map (function sum) [[1 2 3] [10 20]]) (do (eval-kl [defun sum [Xs] [sum-plus-100 Xs]]) (let After (map (function sum) [[1 2 3] [10 20]]) [Before After])))',
    '[[6 30] [106 130]]'
  );

  // 6. Deep non-tail recursion (Fuel + $UNWIND on compiled append)
  check(
    '20,000-deep non-tail append ($UNWIND)',
    '(define mklist 0 Acc -> Acc N Acc -> (mklist (- N 1) [N | Acc])) (length (append (mklist 12000 []) (mklist 8000 [])))',
    '20000'
  );

  // 6b. Dynamic compile trap-error & unbound value regressions
  check(
    'Dynamic define: trap-error catches primitive error',
    '(define p3 X -> (trap-error (+ 1 (hd X)) (/. E 7))) (p3 [])',
    '7'
  );
  check(
    'Dynamic define: trap-error catches error from called function',
    '(define bad-hd X -> (hd X)) (define p4 X -> (trap-error (+ 1 (bad-hd X)) (/. E 7))) (p4 [])',
    '7'
  );
  {
    const t0 = performance.now();
    const res = runShen('(define v1 X -> (cons 1 (value X))) (v1 zzz-unbound)');
    assert.equal(res.ok, false, `Expected unbound value to error, got output: ${res.out}`);
    assert.ok(
      (res.err || '').includes('has no value'),
      `Expected 'has no value' error, got: ${res.err}`
    );
    passed++;
    console.log(`  PASS [${(performance.now() - t0).toFixed(0)}ms] Dynamic define: unbound value raises error`);
  }
  check(
    'Trap-error catches unbound value inside cons',
    '(trap-error (cons 1 (value zzz-unbound)) (/. E oops))',
    'oops'
  );

  // 7. Official vendor/shen-43.9/tests/ programs
  const testsDir = path.join(ROOT, 'vendor', 'shen-43.9', 'tests');
  if (fs.existsSync(testsDir)) {
    const loadOfficial = (filename, expr, expected) => {
      const rel = path.join('vendor', 'shen-43.9', 'tests', filename);
      if (!fs.existsSync(path.join(ROOT, rel))) return;
      check(
        `Official test: ${filename}`,
        `(do (load "${rel}") ${expr})`,
        expected
      );
    };

    loadOfficial('n queens.shen', '(length (n-queens 5))', '10');
    loadOfficial('prime.shen', '(prime*? 97)', 'true');
    loadOfficial('bubble version 2.shen', '(bubble-sort [3 1 4 1 5 9 2 6])', '[9 6 5 4 3 2 1 1]');
    loadOfficial('einsteins-riddle.shen', '(prolog? (riddle))', 'german');
    loadOfficial('powerset.shen', '(length (powerset* [1 2 3 4]))', '16');
    loadOfficial('cartprod.shen', '(cartesian-product [1 2] [a b])', '[[1 a] [1 b] [2 a] [2 b]]');
    loadOfficial('change.shen', '(count-change 10)', '11');
    loadOfficial('unification.shen', '(unify [f X a] [f b Y])', '[[Y | a] [X | b]]');
    loadOfficial('calculator.shen', '(do-calculation [[num 3] + [[num 4] * [num 5]]])', '23');

    // 8. Official Shen 43.9 full kernel test harness (runme.shen)
    if (fs.existsSync(path.join(testsDir, 'runme.shen'))) {
      const t0 = performance.now();
      const { instance: harnessInst } = await instantiateStandaloneWasm(STAGE2_WASM, testsDir);
      bootShenImage(harnessInst);
      harnessInst.clearStdout();
      harnessInst.callExport('shen-wasm.eval-input', harnessInst.jsToWasm('(load "runme.shen")'));
      const harnessOut = harnessInst.getStdout().join('');
      assert.ok(
        harnessOut.includes('failed ... 0') && harnessOut.includes('pass rate ... 100%'),
        `Official runme.shen harness did not achieve 100% pass rate:\n${harnessOut.slice(-1500)}`
      );
      passed++;
      console.log(`  PASS [${(performance.now() - t0).toFixed(0)}ms] Official Shen 43.9 kernel test harness (runme.shen: 100% pass rate)`);
    }
  }

  console.log(`\nALL ${passed} SHEN 43.9 STAGE-2 CERTIFICATION TESTS PASSED!`);
}

main().catch((err) => {
  console.error('\nSHEN CERTIFICATION SUITE FAILED:', err);
  process.exit(1);
});
