// A dynamically compiled closure can be invoked by the kernel, its own batch,
// or a later batch. All three must resume the same continuation chain.
import assert from 'node:assert/strict';
import 'tsx/esm';
const { bootShenImage, instantiateStandaloneWasm } = await import('./wasm-host-io.mjs');
const { bootShen43WasmGC } = await import('../src/compiler/shenBoot.ts');

const definitions = `
(define regression-loop 0 -> [] N -> [N | (regression-loop (- N 1))])
(define regression-map N -> (map (/. X (regression-loop N)) [1]))
(define regression-captured N -> (/. X (regression-loop N)))
(define regression-zero -> (/. X (regression-loop 10000)))
(define regression-same F -> (F 1))
(define regression-exact
  0 [] -> true
  N [N | Rest] -> (regression-exact (- N 1) Rest)
  _ _ -> false)
(define regression-raise
  0 -> (simple-error "deep-error")
  N -> (+ 1 (regression-raise (- N 1))))
(define regression-failing N -> (/. X (regression-raise N)))
(define regression-nested
  0 -> (length (hd (regression-map 10000)))
  N -> (+ 1 (regression-nested (- N 1))))
`;

function check(instance, label) {
  function evaluate(src) {
    instance.clearStdout();
    try {
      instance.callExport('shen-wasm.eval-input', instance.jsToWasm(src));
      return instance.getStdout().join('').trim();
    } catch (error) {
      throw new Error(instance.formatError(error));
    }
  }
  // Force the first batch to compile before defining the cross-module caller.
  evaluate(definitions);
  assert.equal(evaluate('(regression-loop 1)'), '[1]');
  evaluate('(define regression-other N -> [0 | (regression-loop N)])');
  const tests = [
    '(regression-exact 10000 (regression-loop 10000))',
    '(regression-exact 10 (hd (regression-map 10)))',
    '(regression-exact 10000 (hd (regression-map 10000)))',
    '(regression-exact 10000 ((regression-captured 10000) 1))',
    '(regression-exact 10000 ((regression-zero) 1))',
    '(regression-exact 10000 (regression-same (regression-captured 10000)))',
    '(regression-exact 10000 (regression-same (regression-zero)))',
    '(regression-exact 10000 (hd (map (fn regression-loop) [10000])))',
    '(regression-exact 10000 (tl (regression-other 10000)))',
    '(= 20000 (regression-nested 10000))',
  ];
  for (let round = 0; round < 2; round++) {
    assert.throws(() => evaluate('((regression-failing 10000) 1)'), /deep-error/);
    assert.equal(evaluate('(trap-error (map (regression-failing 10000) [1]) (/. E (error-to-string E)))'), '"deep-error"');
    for (const test of tests) assert.equal(evaluate(test), 'true', label + ' ' + test);
  }
  console.log(label + ' dynamic deep-call and recovery checks passed.');
}

const { instance } = await instantiateStandaloneWasm('build/shen-stage2.wasm', process.cwd());
bootShenImage(instance);
check(instance, 'Self-hosted');
const browser = await bootShen43WasmGC();
check(browser.instance, 'TypeScript');

// Non-deep hosts export no shared driver. Their dynamically compiled functions
// still have local globals for the runtime's drive_enter / drive_exit calls.
function checkLocalDriver(bytes, label) {
  const module = new WebAssembly.Module(bytes);
  const host = { err_tag: instance.exports.$err_tag };
  for (const entry of WebAssembly.Module.imports(module)) {
    assert.equal(entry.module, 'host', label + ' unexpected import ' + entry.name);
    if (entry.kind === 'function') host[entry.name] = () => assert.fail(entry.name);
  }
  const { exports } = new WebAssembly.Instance(module, { host });
  const saved = exports.$drive_enter();
  const value = exports['fn:regression-id'](instance.jsToWasm(42));
  assert.equal(instance.formatValue(exports.$drive_exit(value, saved)), '42');
  console.log(label + ' non-deep dynamic module passed.');
}

const identity = '(defun regression-id (X) X)';
const tuple = instance.callExport('wasmgc.compile-dyn-kl-shallow', instance.jsToWasm(identity));
const vm = instance.exports;
const buf = vm.$cons_hd(tuple);
const data = vm.$vec_get(buf, 2);
const bytes = new Uint8Array(vm.$get_float(vm.$vec_get(buf, 1)));
for (let i = 0; i < bytes.length; i++) bytes[i] = vm.$get_float(vm.$vec_get(data, i));
checkLocalDriver(bytes, 'Self-hosted');
const { compileKLambdaToWasmGC } = await import('../src/compiler/pipeline.ts');
const compiled = compileKLambdaToWasmGC(identity, { deepCalls: false, dynamicModule: true });
assert.ok(compiled.ok, compiled.error);
checkLocalDriver(compiled.artifact.binary, 'TypeScript');
