// Matched native/Wasm shen-compose 0.4.0 compatibility gate.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
const root = process.cwd();
const native = process.env.SHEN_COMPOSE_NATIVE;
if (!native) throw new Error('Set SHEN_COMPOSE_NATIVE to the verified shen-compose 0.4.0 executable');
const bifrost = path.resolve(process.env.BIFROST_ROOT || '../bifrost');
const ygg = path.resolve(process.env.YGGDRASIL_ROOT || '../yggdrasil');
const jit = path.resolve(process.env.SHEN_JIT_ROOT || '../shen-jit-thorn');
const kernel = path.resolve('vendor/shen-43.9');
const temp = mkdtempSync(path.join(tmpdir(), 'compose-compat-'));
const wasm = path.resolve('node_modules/.bin/tsx');
const cli = path.resolve('scripts/shen-wasm-cli.mjs');
let failures = 0;
function run(host, args) {
  const result = spawnSync(host === 'native' ? native : wasm, host === 'native' ? args : [cli, 'compose', ...args], { cwd: root, encoding: 'utf8', timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
  if (result.error) throw result.error;
  return { status: result.status, out: result.stdout, err: result.stderr };
}
function args(source, files, layer, out) {
  return ['--source', source, ...files.flatMap(f => ['--file', f]), '--layer', layer, '--output', out];
}
function inventory(dir) { return readdirSync(dir).sort().map(f => [f, readFileSync(path.join(dir, f)).toString('base64')]); }
function scenario(name, source, files, layer, flags = []) {
  const a = path.join(temp, `${name}-native`), b = path.join(temp, `${name}-wasm`);
  mkdirSync(a); mkdirSync(b);
  const na = [...args(source, files, layer, a), ...flags], wa = [...args(source, files, layer, b), ...flags];
  function check(label, action) {
    try { action(); console.log(`PASS ${name} ${label}`); }
    catch (error) { failures++; console.error(`FAIL ${name} ${label}: ${error.message}`); }
  }
  check('list', () => {
    const nl = run('native', [...na, '--list']), wl = run('wasm', [...wa, '--list']);
    assert.equal(nl.status, 0, `native list: ${nl.err}`);
    assert.equal(wl.status, 0, `wasm list: ${wl.err}`);
    assert.equal(wl.out, nl.out, 'list differs');
  });
  const nw = run('native', na), ww = run('wasm', wa);
  check('write and inventory', () => {
    assert.equal(nw.status, 0, `native write: ${nw.err}`);
    assert.equal(ww.status, 0, `wasm write: ${ww.err}`);
    assert.deepEqual(inventory(b), inventory(a), 'output differs');
  });
  for (const [host, options, dir, written] of [['native', na, a, nw], ['wasm', wa, b, ww]]) {
    check(`${host} check and stale`, () => {
      assert.equal(written.status, 0, `${host} did not generate output`);
      assert.equal(run(host, [...options, '--check']).status, 0, `${host} check`);
      const target = path.join(dir, readdirSync(dir).sort()[0]);
      const original = readFileSync(target);
      writeFileSync(target, 'stale\n');
      assert.notEqual(run(host, [...options, '--check']).status, 0, `${host} stale check`);
      writeFileSync(target, original);
    });
  }
}
try {
  assert.match(run('native', ['--version']).out, /shen-compose 0\.4\.0/);
  const mode = process.env.COMPAT_CASES || 'all';
  if (mode !== 'large') {
    scenario('wasm-toplevel', path.join(kernel, 'sources'), ['toplevel.shen'], path.resolve('port/evaluator/kernel'), ['--only-changed']);
    scenario('wasm-launcher', path.join(kernel, 'extensions'), ['launcher.shen'], path.resolve('port/evaluator/launcher'), ['--only-changed']);
    for (const host of ['node', 'browser']) scenario(`evaluator-${host}`, path.resolve('port/evaluator/base'), ['evaluator.shen'], path.resolve(`port/evaluator/${host}`));
    for (const variant of ['trace', 'fault']) scenario(`bifrost-${variant}`, path.join(bifrost, 'programs'), ['fib.shen'], path.join(bifrost, `compose/layers/${variant}`));
  }
  if (mode !== 'small') {
    scenario('yggdrasil', ygg, ['yggdrasil.shen'], path.join(ygg, 'compose/layers/source'), ['--only-changed']);
    scenario('jit-launcher', path.join(kernel, 'extensions'), ['launcher.shen'], path.join(jit, 'src/port/launcher'), ['--only-changed', '--reindent']);
    const kernelLayer = path.join(jit, 'src/port/kernel');
    const makefile = readFileSync(path.join(jit, 'Makefile'), 'utf8');
    const order = makefile.match(/^KERNEL_OVERRIDES := (.+)$/m);
    assert.ok(order, 'missing Shen/JIT kernel override order');
    const names = order[1].trim().split(/\s+/).map(name => `${name}.shen`);
    scenario('jit-kernel', path.join(kernel, 'sources'), names, kernelLayer, ['--only-changed', '--reindent']);
  }
  // A missing target must fail on both hosts.
  const layer = path.join(temp, 'missing'); mkdirSync(layer);
  writeFileSync(path.join(layer, 'manifest.shen'), '(features "bad")\n');
  writeFileSync(path.join(layer, 'bad.shen'), '(target "evaluator.shen") (override missing-function) (define missing-function -> 1)\n');
  for (const host of ['native', 'wasm']) {
    const r = run(host, args(path.resolve('port/evaluator/base'), ['evaluator.shen'], layer, temp));
    if (r.status === 0) { failures++; console.error(`FAIL ${host} accepted missing target`); }
    else console.log(`PASS ${host} missing target`);
  }
} finally { rmSync(temp, { recursive: true, force: true }); }
if (failures) process.exitCode = 1;
