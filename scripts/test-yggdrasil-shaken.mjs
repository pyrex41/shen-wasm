/**
 * Yggdrasil-Shaken vs. Full-Kernel AOT WasmGC Benchmark & Verification
 *
 * For each official Shen test program in vendor/shen-43.9/tests/:
 *   1. Inlines the program with a `(define main -> <expr>)` entry point (prog.shen).
 *   2. Runs Yggdrasil twice on the same prog.shen:
 *        yggdrasil shake            prog.shen <out>/shaken   (reachable kernel slice)
 *        yggdrasil shake --no-shake prog.shen <out>/full     (whole kernel)
 *   3. AOT-compiles three WasmGC configurations from `kernel.kl` + `prog.kl`
 *      (no top-level expressions; `shen.initialise` and `main` are called as exports):
 *        A. AOT Shaken  (redefinable: false)  shaken slice
 *        B. AOT Full    (redefinable: false)  --no-shake slice
 *        C. AOT Full    (redefinable: true)   --no-shake slice
 *      All use { optLevel: 'O2', deepCalls: true, treeShake: false } so shen-wasm's own
 *      L0 tree shaker never silently prunes the "full" kernel.
 *   4. For each configuration measures binary size and compile time in-process, then
 *      writes the artifact to disk and, in a fresh child process (truly cold V8 isolate),
 *      measures cold startup (instantiate + host-stream prelude + shen.initialise), cold
 *      exec (first `main`) and warm exec (median of RUNS calls after WARMUP calls),
 *      validating the binary and asserting every `main` result equals `expected` exactly.
 *   5. Separately, as a dynamic/interpreted reference (NOT apples-to-apples), boots
 *      build/shen-stage2.wasm in a fresh child process per program and times
 *      `(load "...")` and `<expr>` eval separately. If V8 aborts in the child (a Liftoff
 *      tail-call codegen assertion is hit by einsteins-riddle's dynamic module on arm64),
 *      the case is retried once with `--no-liftoff` and flagged in the output.
 *
 * The full-kernel compile recurses deeply; run via `npm run test:yggdrasil`, which
 * passes `--stack-size=4000 --expose-gc` to node (gc() is called before timed sections).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compileKLambdaToWasmGC } from '../src/compiler/pipeline.ts';
import { instantiateWasmGC } from '../src/compiler/wasmgc/runtime.ts';
import { bootShenImage, instantiateStandaloneWasm } from './wasm-host-io.mjs';

const ROOT = process.cwd();
const TESTS_DIR = path.join(ROOT, 'vendor', 'shen-43.9', 'tests');
const STAGE2_WASM = path.join(ROOT, 'build', 'shen-stage2.wasm');
const SCRIPT_PATH = fileURLToPath(import.meta.url);
// Small programs finish in microseconds and V8 tiers up over the first few calls,
// so a handful of runs mostly measures tier-up; use more warmup + timed runs.
const WARMUP = Number(process.env.YGG_WARMUP ?? 5);
const RUNS = Number(process.env.YGG_RUNS ?? 21);
const STAGE2_WARM_RUNS = 3;
// Yggdrasil's stage-1 host: this checkout's own shen-wasm CLI (kernel 43.9) unless
// YGGDRASIL_HOST says otherwise, so the shake never depends on sibling checkouts.
const YGG_HOST =
  process.env.YGGDRASIL_HOST ?? `${path.join(ROOT, 'node_modules', '.bin', 'tsx')} ${path.join(ROOT, 'scripts', 'shen-wasm-cli.mjs')}`;
const hasGc = typeof globalThis.gc === 'function';
const gc = () => globalThis.gc?.();

/**
 * Yggdrasil's kernel slice expects the host port to bind the standard stream globals
 * before `shen.initialise` (which reads `*stoutput*`). The same prelude is prepended to
 * every AOT configuration and its call is counted inside cold startup.
 */
const HOST_PRELUDE_KL = `(defun ygg.boot-streams ()
  (do (set *stoutput* stoutput)
      (do (set *stinput* stinput)
          (do (set *sterror* stoutput)
              (do (set *home-directory* "") true)))))
`;

const CONFIGS = [
  { key: 'shakenR0', label: 'AOT Shaken (redefinable: false)', slice: 'shaken', redefinable: false },
  { key: 'fullR0', label: 'AOT Full   (redefinable: false)', slice: 'full', redefinable: false },
  { key: 'fullR1', label: 'AOT Full   (redefinable: true)', slice: 'full', redefinable: true },
];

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

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

function shake(progPath, outDir, noShake) {
  const args = ['shake', ...(noShake ? ['--no-shake'] : []), progPath, outDir];
  const t0 = performance.now();
  // Yggdrasil has its own kernel registry, separate from the stage-2 host.
  execFileSync('yggdrasil', [...args, '--kernel', '43.7'], { stdio: 'pipe', env: { ...process.env, YGGDRASIL_HOST: YGG_HOST } });
  const ms = performance.now() - t0;
  const manifest = fs.readFileSync(path.join(outDir, 'yggdrasil.manifest.txt'), 'utf8');
  const kernelKl = fs.readFileSync(path.join(outDir, 'kernel.kl'), 'utf8');
  const userKl = fs.readFileSync(path.join(outDir, 'prog.kl'), 'utf8');
  return {
    ms,
    needsEval: /needs-eval=true/.test(manifest),
    kernelVersion: /kernel-version=(\S+)/.exec(manifest)?.[1] ?? '?',
    initFn: /^init=(\S+)/m.exec(manifest)?.[1] ?? 'shen.initialise',
    kl: `${HOST_PRELUDE_KL}\n${kernelKl}\n${userKl}\n`,
    klBytes: Buffer.byteLength(kernelKl) + Buffer.byteLength(userKl),
  };
}

const ARTIFACT_FIELDS = ['symbols', 'strings', 'deepCalls', 'valid', 'validationError', 'redefinableFnNames', 'externalFns'];

/**
 * Child-process mode: instantiate a pre-compiled artifact in a fresh V8 isolate and time
 * cold startup, cold exec and warm exec. Running each configuration in its own process
 * keeps background tier-up / GC work from previously compiled modules (e.g. a 700 KB full
 * kernel compiled a moment earlier) out of the "cold" numbers.
 */
async function aotChild(artifactDir, expected, initFn) {
  const meta = JSON.parse(fs.readFileSync(path.join(artifactDir, 'artifact.json'), 'utf8'));
  const artifact = { ...meta, binary: new Uint8Array(fs.readFileSync(path.join(artifactDir, 'artifact.wasm'))) };
  const r = {};
  const done = (extra) => process.stdout.write(`\n@@AOT@@${JSON.stringify({ ...r, ...extra })}\n`);

  let inst;
  try {
    gc();
    const tBoot0 = performance.now();
    inst = await instantiateWasmGC(artifact);
    inst.callExport('ygg.boot-streams');
    inst.callExport(initFn);
    r.coldStartMs = performance.now() - tBoot0;
  } catch (e) {
    return done({ stage: 'startup', error: inst ? inst.formatError(e) : String(e?.message ?? e) });
  }

  const callMain = () => {
    const t0 = performance.now();
    const v = inst.callExport('main');
    const ms = performance.now() - t0;
    return { ms, text: inst.formatValue(v) };
  };

  try {
    gc();
    const cold = callMain();
    r.coldExecMs = cold.ms;
    if (cold.text !== expected) return done({ stage: 'assert', error: `cold main: expected ${expected}, got ${cold.text}` });

    for (let i = 0; i < WARMUP; i++) {
      const w = callMain();
      if (w.text !== expected) return done({ stage: 'assert', error: `warmup main: expected ${expected}, got ${w.text}` });
    }
    gc();
    const warm = [];
    for (let i = 0; i < RUNS; i++) {
      const w = callMain();
      if (w.text !== expected) return done({ stage: 'assert', error: `warm main #${i}: expected ${expected}, got ${w.text}` });
      warm.push(w.ms);
    }
    r.warmExecMs = median(warm);
  } catch (e) {
    return done({ stage: 'run', error: inst.formatError(e) });
  }
  return done({ ok: true, stage: 'pass', gc: hasGc });
}

/** Spawn this script in child mode with the parent's node flags (+ extra flags). Returns parsed JSON or a crash record. */
function spawnSelf(tag, args, extraFlags = []) {
  const p = spawnSync(process.execPath, [...process.execArgv, ...extraFlags, SCRIPT_PATH, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
  });
  const marker = `@@${tag}@@`;
  const line = (p.stdout ?? '').split('\n').find((l) => l.startsWith(marker));
  if (!line) {
    const fatal = /Check failed: [^\n]*/.exec(p.stderr ?? '')?.[0];
    return { crashed: true, error: fatal ?? `child exited ${p.status ?? p.signal}: ${(p.stderr ?? '').slice(-400)}` };
  }
  return JSON.parse(line.slice(marker.length));
}

function runConfig(cfg, sliceInfo, tc, caseDir) {
  const r = { cfg, ok: false, klBytes: sliceInfo.klBytes };
  const fail = (stage, error) => Object.assign(r, { stage, error });

  const tComp0 = performance.now();
  const compiled = compileKLambdaToWasmGC(sliceInfo.kl, {
    optLevel: 'O2',
    deepCalls: true,
    redefinable: cfg.redefinable,
    treeShake: false,
  });
  r.compileMs = performance.now() - tComp0;
  if (!compiled.ok) return fail('compile', compiled.error);

  r.wasmBytes = compiled.artifact.binary.byteLength;
  if (!WebAssembly.validate(compiled.artifact.binary)) {
    return fail('validate', 'WebAssembly.validate() returned false');
  }

  const artifactDir = path.join(caseDir, `aot-${cfg.key}`);
  fs.mkdirSync(artifactDir, { recursive: true });
  fs.writeFileSync(path.join(artifactDir, 'artifact.wasm'), compiled.artifact.binary);
  fs.writeFileSync(
    path.join(artifactDir, 'artifact.json'),
    JSON.stringify(Object.fromEntries(ARTIFACT_FIELDS.map((k) => [k, compiled.artifact[k]])))
  );

  const child = spawnSelf('AOT', ['--aot-run', artifactDir, tc.expected, sliceInfo.initFn]);
  if (child.crashed) return fail('crash', child.error);
  Object.assign(r, child);
  return r;
}

async function runCase(tmpBase, tc) {
  const slug = tc.name.replace(/[^a-zA-Z0-9_-]+/g, '_');
  const caseDir = path.join(tmpBase, slug);
  fs.mkdirSync(caseDir, { recursive: true });

  const progSrc = `${fs.readFileSync(path.join(TESTS_DIR, tc.file), 'utf8')}\n\n(define main -> ${tc.expr})\n`;
  const progPath = path.join(caseDir, 'prog.shen');
  fs.writeFileSync(progPath, progSrc, 'utf8');

  const slices = {
    shaken: shake(progPath, path.join(caseDir, 'shaken'), false),
    full: shake(progPath, path.join(caseDir, 'full'), true),
  };

  const results = {};
  for (const cfg of CONFIGS) {
    results[cfg.key] = runConfig(cfg, slices[cfg.slice], tc, caseDir);
  }
  return { tc, slices, results };
}

/** Child-process mode: boot shen-stage2.wasm, time (load ...) and <expr>, print JSON. */
async function stage2Child(file, expr) {
  const tBoot0 = performance.now();
  const { instance: stage2 } = await instantiateStandaloneWasm(STAGE2_WASM, ROOT);
  bootShenImage(stage2);
  // One throwaway eval so the first-`eval-input` warm-up (~30 ms in a fresh process)
  // is attributed to boot rather than to the program's (load ...) / <expr>.
  stage2.callExport('shen-wasm.eval-input', stage2.jsToWasm('(+ 1 1)'));
  stage2.clearStdout();
  const bootMs = performance.now() - tBoot0;

  const evalTimed = (code) => {
    stage2.clearStdout();
    gc();
    const t0 = performance.now();
    stage2.callExport('shen-wasm.eval-input', stage2.jsToWasm(code));
    const ms = performance.now() - t0;
    return { ms, out: stage2.getStdout().join('').trim() };
  };

  let res;
  try {
    const load = evalTimed(`(load "vendor/shen-43.9/tests/${file}")`);
    const ex = evalTimed(expr);
    const warm = [];
    let warmOut = ex.out;
    for (let i = 0; i < STAGE2_WARM_RUNS && warmOut === ex.out; i++) {
      const w = evalTimed(expr);
      warm.push(w.ms);
      warmOut = w.out;
    }
    res = { bootMs, loadMs: load.ms, exprMs: ex.ms, exprWarmMs: median(warm), out: ex.out, warmOut, gc: hasGc };
  } catch (e) {
    res = { bootMs, error: stage2.formatError(e), gc: hasGc };
  }
  process.stdout.write(`\n@@STAGE2@@${JSON.stringify(res)}\n`);
}

function runStage2Reference(tc) {
  const args = ['--stage2-ref', tc.file, tc.expr];
  let flags = [];
  let r = spawnSelf('STAGE2', args, flags);
  let note;
  if (r.crashed) {
    note = `V8 abort with default flags (${r.error}); retried with --no-liftoff`;
    flags = ['--no-liftoff'];
    r = spawnSelf('STAGE2', args, flags);
  }
  const ok = !r.crashed && !r.error && r.out === tc.expected && r.warmOut === tc.expected;
  return { ...r, ok, flags, note };
}

const kb = (bytes) => (bytes / 1024).toFixed(1);
const ms1 = (v) => (v === undefined || Number.isNaN(v) ? '-' : v.toFixed(1));
const ms3 = (v) => (v === undefined || Number.isNaN(v) ? '-' : v.toFixed(3));

async function main() {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'shen-wasm-ygg-'));
  const all = [];

  try {
    console.log(`Yggdrasil host: ${YGG_HOST}`);
    console.log(`=== Yggdrasil AOT WasmGC: Shaken vs. Full (O2, deepCalls, treeShake: false; warm = median of ${RUNS} after ${WARMUP} warmup) ===\n`);
    const hdr =
      `${'Program'.padEnd(24)} ${'Config'.padEnd(32)} ${'Status'.padEnd(6)} ${'KB'.padStart(7)} ` +
      `${'Compile ms'.padStart(10)} ${'Cold start'.padStart(10)} ${'Cold exec'.padStart(10)} ${'Warm exec'.padStart(10)}`;
    console.log(hdr);
    console.log('-'.repeat(hdr.length));

    for (const tc of CASES) {
      const c = await runCase(tmpBase, tc);
      all.push(c);
      for (const cfg of CONFIGS) {
        const r = c.results[cfg.key];
        console.log(
          `${tc.name.padEnd(24)} ${cfg.label.padEnd(32)} ${(r.ok ? 'PASS' : 'FAIL').padEnd(6)} ` +
            `${(r.wasmBytes ? kb(r.wasmBytes) : '-').padStart(7)} ${ms1(r.compileMs).padStart(10)} ` +
            `${ms3(r.coldStartMs).padStart(10)} ${ms3(r.coldExecMs).padStart(10)} ${ms3(r.warmExecMs).padStart(10)}`
        );
        if (!r.ok) console.log(`   -> [${cfg.key}:${r.stage}] ${r.error}`);
      }
      const s = c.slices;
      console.log(
        `${''.padEnd(24)} kernel ${s.shaken.kernelVersion}; KL shaken ${kb(s.shaken.klBytes)} KB / full ${kb(s.full.klBytes)} KB; ` +
          `needs-eval=${s.shaken.needsEval}; yggdrasil ${s.shaken.ms.toFixed(0)}ms / --no-shake ${s.full.ms.toFixed(0)}ms`
      );
    }
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }

  // Totals per configuration
  console.log('\n=== Totals (9 programs) ===');
  for (const cfg of CONFIGS) {
    const rs = all.map((c) => c.results[cfg.key]).filter((r) => r.ok);
    const sum = (k) => rs.reduce((a, r) => a + r[k], 0);
    console.log(
      `${cfg.label.padEnd(32)} pass ${rs.length}/${CASES.length} | avg ${kb(sum('wasmBytes') / Math.max(1, rs.length))} KB | ` +
        `compile ${sum('compileMs').toFixed(0)}ms | cold start ${sum('coldStartMs').toFixed(1)}ms | ` +
        `cold exec ${sum('coldExecMs').toFixed(2)}ms | warm exec ${sum('warmExecMs').toFixed(3)}ms`
    );
  }

  // Dynamic/interpreted reference on build/shen-stage2.wasm (one fresh child process per program)
  const gcMissing = [];
  const stage2Bytes = fs.statSync(STAGE2_WASM).size;
  console.log(
    `\n=== Reference only (NOT apples-to-apples): dynamic (load ...) + eval-kl on build/shen-stage2.wasm ` +
      `(${kb(stage2Bytes)} KB, redefinable: true, Shen 43.9; fresh boot per program) ===`
  );
  const rhdr = `${'Program'.padEnd(24)} ${'Status'.padEnd(6)} ${'boot ms'.padStart(9)} ${'load ms'.padStart(9)} ${'expr ms'.padStart(9)} ${'warm expr'.padStart(10)} ${'load+expr'.padStart(10)}`;
  console.log(rhdr);
  console.log('-'.repeat(rhdr.length));
  let refPassed = 0;
  let refLoad = 0;
  let refExpr = 0;
  for (const tc of CASES) {
    const d = runStage2Reference(tc);
    console.log(
      `${tc.name.padEnd(24)} ${(d.ok ? 'PASS' : 'FAIL').padEnd(6)} ${ms1(d.bootMs).padStart(9)} ${ms1(d.loadMs).padStart(9)} ` +
        `${ms3(d.exprMs).padStart(9)} ${ms3(d.exprWarmMs).padStart(10)} ${ms1(d.loadMs + d.exprMs).padStart(10)}${d.flags.length ? `  [${d.flags.join(' ')}]` : ''}`
    );
    if (d.note) console.log(`   -> note: ${d.note}`);
    if (d.gc === false) gcMissing.push(`stage2:${tc.name}`);
    if (d.ok) {
      refPassed++;
      refLoad += d.loadMs;
      refExpr += d.exprMs;
    } else {
      console.log(`   -> expected ${tc.expected}, got ${d.error ?? `${d.out} (warm: ${d.warmOut})`}`);
    }
  }
  console.log(
    `Reference pass ${refPassed}/${CASES.length} | load ${refLoad.toFixed(1)}ms | expr ${refExpr.toFixed(3)}ms ` +
      `(boot includes one throwaway eval-input; warm expr = median of ${STAGE2_WARM_RUNS})`
  );

  for (const c of all) for (const cfg of CONFIGS) if (c.results[cfg.key].gc === false) gcMissing.push(`${cfg.key}:${c.tc.name}`);
  assert.equal(hasGc, true, 'gc() not exposed in parent; run with --expose-gc (npm run test:yggdrasil)');
  assert.deepEqual(gcMissing, [], `gc() not exposed in child processes: ${gcMissing.join(', ')}`);
  const aotPassed = all.filter((c) => CONFIGS.every((cfg) => c.results[cfg.key].ok)).length;
  assert.equal(aotPassed, CASES.length, `Only ${aotPassed}/${CASES.length} programs passed in all AOT configurations`);
  assert.equal(refPassed, CASES.length, `Only ${refPassed}/${CASES.length} programs passed on the stage-2 reference`);
}

const CHILD_MODES = {
  '--stage2-ref': () => stage2Child(process.argv[3], process.argv[4]),
  '--aot-run': () => aotChild(process.argv[3], process.argv[4], process.argv[5]),
};
const entry = CHILD_MODES[process.argv[2]] ?? main;
entry().catch((err) => {
  console.error(err);
  process.exit(1);
});
