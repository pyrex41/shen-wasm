/** Prepare and audit Schubert's Steamroller using the pinned THORN sources. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readKLambda } from '../src/compiler/nanopass/reader.ts';
import { compileKLambdaToWasmGC } from '../src/compiler/pipeline.ts';
import { encodeName, encodeSection } from '../src/compiler/wasmgc/binary.ts';
import { instantiateWasmGC } from '../src/compiler/wasmgc/runtime.ts';
import { createNodeHostIo, instantiateStandaloneWasm } from './wasm-host-io.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const kernel = path.join(root, 'vendor/shen-43.9');
const thorn = path.join(kernel, 'lib/thorn');
const problem = path.join(thorn, 'Problems/schubert.shen');
const sources = ['datatypes.shen', 'THORN20.shen'].map(name => path.join(thorn, name));
const inferences = 5088693;

const streams = `
(defun char-stream? (Stream) (= Stream stoutput))
(defun thorn.boot-streams ()
  (do (set *home-directory* "")
    (do (set *stoutput* stoutput)
      (do (set *stinput* stinput) (set *sterror* stoutput)))))
`;

function compile(source, preparing) {
  const result = compileKLambdaToWasmGC(source, {
    optLevel: 'O2', deepCalls: true, redefinable: preparing, treeShake: !preparing,
  });
  assert(result.ok, `${result.failedStage}: ${result.error}`);
  return result.artifact;
}

function standardLibrary(kernelSource) {
  const source = fs.readFileSync(path.join(kernel, 'klambda/stlib.kl'), 'utf8');
  const [definitions, environment] = source.split(/(?=^\(defun stlib\.initialise-(?:environment|arities) )/m);
  assert(environment, 'expected the pinned standard-library initializer');
  const kernelNames = new Set(readKLambda(kernelSource).defuns.map(def => def.name));
  const starts = [...definitions.matchAll(/^\(defun ([^ ]+) /gm)];
  // stlib.kl can define a name more than once. Keep the last stlib definition
  // and preserve kernel definitions if the name is already present there.
  const byName = new Map(starts.map((match, i) => [
    match[1], definitions.slice(match.index, starts[i + 1]?.index),
  ]));
  const library = [...byName].filter(([name]) => !kernelNames.has(name))
    .map(([, form]) => form).join('\n');
  const register = readKLambda(library).defuns.reduceRight((rest, { name, params }) => {
    const body = params.reduceRight((body, param) => `(lambda ${param} ${body})`,
      `(${[name, ...params].join(' ')})`);
    const entry = params.length ? body : '()';
    return `(do (shen.update-lambda-table/precompiled ${name} ${params.length} (freeze ${entry}) true) ${rest})`;
  }, 'true');
  return { library, environment, register };
}

function artifactBytes(artifact) {
  const { symbols, strings, externalFns, deepCalls, redefinable, redefinableFnNames } = artifact;
  const json = JSON.stringify({ symbols, strings, externalFns, deepCalls, redefinable, redefinableFnNames });
  const section = encodeSection(0, [...encodeName('shen-wasm-meta'), ...Buffer.from(json)]);
  return Buffer.concat([artifact.binary, Buffer.from(section)]);
}

async function build(source, output, work) {
  const start = performance.now();
  const { SHEN_KERNEL_FILES, SHEN_KERNEL_INIT_SOURCE } = await import('../src/data/shen43Kernel.ts');
  const runtime = [...SHEN_KERNEL_FILES.map(file => file.source), SHEN_KERNEL_INIT_SOURCE, streams].join('\n');
  const { library, environment, register } = standardLibrary(runtime);
  const host = `${runtime}\n${library}\n${environment}
    (defun thorn.build.prepare (Source Target)
      (eval-kl (cons thorn.prepare.problem (cons Source (cons Target ())))))
    (defun thorn.build.init () (do (thorn.boot-streams) (do (shen.initialise)
      (do ${register} (do (stlib.initialise-environment) (map (lambda F (systemf F)) (external stlib)))))))
  `;
  const instance = await instantiateWasmGC(compile(host, true), { hostIo: createNodeHostIo(work) });
  const preparedPath = path.join(work, 'prepared.kl');
  const loadPaths = [...sources, path.join(root, 'scripts/thorn-prepare.shen')];
  try {
    instance.callExport('thorn.build.init');
    for (const file of loadPaths) instance.callExport('load', instance.jsToWasm(file));
    instance.clearStdout();
    instance.callExport('thorn.build.prepare', instance.jsToWasm(source), instance.jsToWasm(preparedPath));
  } catch (error) {
    throw new Error(instance.formatError(error));
  }
  assert(!fs.existsSync(path.join(work, 'prf.txt')), 'the query ran during preparation');
  const prepared = fs.readFileSync(preparedPath, 'utf8');
  const artifact = compile(`${runtime}\n${library}\n${prepared}
    (do (thorn.prepared.init) (thorn.prepared.query))
  `, false);
  assert(!artifact.exports.includes('fn:kb->'), 'database compiler is reachable from the saved entry');
  const bytes = artifactBytes(artifact);
  assert(WebAssembly.validate(bytes), 'prepared WasmGC module did not validate');
  fs.writeFileSync(output, bytes, { flag: 'wx' });
  return { bytes: bytes.length, buildMs: performance.now() - start };
}

async function run(wasm, cwd) {
  const start = performance.now();
  const { instance } = await instantiateStandaloneWasm(wasm, cwd);
  instance.callExport('thorn.prepared.init');
  const ready = performance.now();
  const result = instance.formatValue(instance.callExport('thorn.prepared.query'));
  const proofMs = performance.now() - ready;
  const out = instance.getStdout().join('');
  assert.equal(result, 'true', out);
  checkInferences(out);
  process.stdout.write(out);
  console.log(`cold start: ${(ready - start).toFixed(1)} ms; proof: ${proofMs.toFixed(1)} ms`);
}

function checkInferences(out) {
  assert.deepEqual([...out.matchAll(/^(\d+) inferences,/gm)].map(match => Number(match[1])), [inferences]);
}

function sameProof(stock, prepared) {
  const names = /\b([cfx])(\d+)\b/g;
  const a = stock.split(names);
  const b = prepared.split(names);
  if (a.length !== b.length) return false;
  const shifts = new Map();
  for (let i = 0; i < a.length; i += 3) {
    if (a[i] !== b[i] || a[i + 1] !== b[i + 1]) return false;
    if (i + 2 >= a.length) break;
    const prefix = a[i + 1];
    const shift = Number(b[i + 2]) - Number(a[i + 2]);
    if (shifts.has(prefix) && shifts.get(prefix) !== shift) return false;
    shifts.set(prefix, shift);
  }
  return true;
}

async function check(jit, work) {
  const stockDir = fs.mkdtempSync(path.join(work, 'stock-'));
  const launchDir = fs.mkdtempSync(path.join(work, 'launch-'));
  const stagedSource = path.join(work, 'schubert.shen');
  fs.copyFileSync(problem, stagedSource);
  const stock = execFileSync(jit, ['eval', '-l', sources[0], '-l', sources[1], '-l', stagedSource],
    { cwd: stockDir, encoding: 'utf8', timeout: 30000 });
  checkInferences(stock);
  const wasm = path.join(launchDir, 'steamroller.wasm');
  const { bytes, buildMs } = await build(stagedSource, wasm, work);
  fs.unlinkSync(stagedSource);
  const out = execFileSync(process.execPath, [
    '--import', createRequire(import.meta.url).resolve('tsx'), fileURLToPath(import.meta.url), 'run', wasm,
  ], { cwd: launchDir, encoding: 'utf8', timeout: 30000 });
  const proof = fs.readFileSync(path.join(launchDir, 'prf.txt'), 'utf8');
  const stockProof = fs.readFileSync(path.join(stockDir, 'prf.txt'), 'utf8');
  assert(proof.length > 0 && sameProof(stockProof, proof), 'prepared proof differs from stock Shen/JIT');
  process.stdout.write(out);
  console.log(`proof matches stock Shen/JIT; ${bytes} bytes; prepared in ${buildMs.toFixed(1)} ms`);
}

const [command, argument, ...extra] = process.argv.slice(2);
if (!argument || extra.length || !['build', 'run', 'check'].includes(command)) {
  console.error('Usage: thorn.mjs build OUT.wasm | run PROBLEM.wasm | check PATH/TO/shen-jit-stlib');
  process.exit(2);
}
try {
  const target = path.resolve(argument);
  if (command === 'run') {
    await run(target, process.cwd());
  } else {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'shen-wasm-thorn-'));
    try {
      if (command === 'check') await check(target, work);
      else {
        const { bytes, buildMs } = await build(problem, target, work);
        console.log(`${bytes} bytes; prepared in ${buildMs.toFixed(1)} ms`);
      }
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
