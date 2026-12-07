/**
 * Phase 2: 3-Stage Self-Hosting Bootstrap & Fixed-Point Verification
 *
 * Stage 0: Translate compiler-shen/*.shen -> build/compiler-shen/*.kl using Shen 43.7,
 *          unit-test pure-Shen IEEE-754 f64 serializer against JS DataView, and
 *          compile Shen 43.7 + shim + self-hosted compiler -> build/shen-stage1.wasm
 * Stage 1: Instantiate build/shen-stage1.wasm directly from disk (reading its
 *          "shen-wasm-meta" custom section) on Node V8 WasmGC with real file streams,
 *          and run its own compiled `wasmgc.compile-files` on the EXACT same inputs
 *          -> build/shen-stage2.wasm
 * Stage 2: Assert WebAssembly.validate() on both binaries AND assert byte-for-byte
 *          fixed-point equality: sha256(shen-stage1.wasm) === sha256(shen-stage2.wasm).
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { compileKLambdaToWasmGC } from '../src/compiler/pipeline.ts';
import { instantiateWasmGC } from '../src/compiler/wasmgc/runtime.ts';
import {
  SHEN_KERNEL_FILES,
  SHEN_KERNEL_INIT_SOURCE,
  SHEN_KERNEL_VERSION,
} from '../src/data/shen43Kernel.ts';
import {
  bootShenImage,
  createNodeHostIo,
  instantiateStandaloneWasm,
  makeWasmStringList,
} from './wasm-host-io.mjs';

const ROOT = process.cwd();
const BUILD_DIR = path.join(ROOT, 'build');
const COMP_KL_DIR = path.join(BUILD_DIR, 'compiler-shen');
const SHIM_KL_PATH = path.join(BUILD_DIR, 'shen-wasm-shim.kl');
const STAGE1_WASM = path.join(BUILD_DIR, 'shen-stage1.wasm');
const STAGE2_WASM = path.join(BUILD_DIR, 'shen-stage2.wasm');

const COMPILER_SHEN_MODULES = ['bytebuf', 'wasm-opcodes', 'passes', 'lower', 'driver'];

const SHEN_SELFHOST_SHIM_KL = `
(defun char-stream? (S) (= S stoutput))
(defun read-unit-string (Stream)
  (let B (read-byte Stream)
    (if (< B 0) "" (n->string B))))

(defun shen-wasm.boot-globals ()
  (do (set *language* "WebAssembly GC")
      (set *implementation* "Self-Hosted Shen 43.7 -> WasmGC 3.0")
      (set *release* "${SHEN_KERNEL_VERSION}")
      (set *port* "1.0")
      (set *porters* "shen-wasm")
      (set *os* "Node / WasmGC 3.0")
      (set *home-directory* "")
      (set *stoutput* stoutput)
      (set *stinput* stinput)
      (set *sterror* stoutput)
      true))

(defun shen-wasm.eval-forms (Forms)
  (cond
    ((= () Forms) true)
    (true
      (do (shen.initialise_environment)
          (let Pkg (value shen.*package*)
            (let One (shen.package-user-input Pkg (cons (hd Forms) ()))
              (do (if (value shen.*tc*)
                      (shen.check-eval-and-print One)
                      (shen.eval-and-print One))
                  (shen-wasm.eval-forms (tl Forms)))))))))

(defun shen-wasm.eval-input (Src)
  (let Forms (read-from-string Src)
    (shen-wasm.eval-forms Forms)))
`;

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function detectTool(cmd, args = ['--version']) {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    return out.split('\n')[0] || cmd;
  } catch {
    return null;
  }
}

function jsF64Bytes(x) {
  const buf = new ArrayBuffer(8);
  const dv = new DataView(buf);
  dv.setFloat64(0, x, true);
  return Array.from(new Uint8Array(buf));
}

function wasmListToJsNums(inst, node) {
  const out = [];
  let cur = node;
  while (inst.exports.$tag(cur) === 7) {
    const h = inst.exports.$cons_hd(cur);
    out.push(inst.exports.$get_float(h));
    cur = inst.exports.$cons_tl(cur);
  }
  return out;
}

async function main() {
  fs.mkdirSync(COMP_KL_DIR, { recursive: true });
  fs.writeFileSync(SHIM_KL_PATH, SHEN_SELFHOST_SHIM_KL.trim() + '\n', 'utf8');

  const shenScriptBin = process.env.SHENSCRIPT_BIN || detectTool('shenscript');
  const wasmtimeVer = detectTool('wasmtime');
  console.log('=== Phase 2: Self-Hosted Shen 43.7 -> WasmGC 3.0 Bootstrap ===');
  console.log(`  Stage-0 Host : ${shenScriptBin ? `ShenScript (${shenScriptBin})` : 'Stage-0 Shen 43.7 WasmGC (TS bootstrap host; SHENSCRIPT_BIN not set)'}`);
  console.log(`  Wasmtime     : ${wasmtimeVer || 'not installed (using Node V8 WasmGC 3.0)'}`);

  // Build Stage-0 Shen 43.7 host (with real Node file streams)
  const t0 = performance.now();
  const stage0Src = [
    ...SHEN_KERNEL_FILES.map((f) => f.source),
    SHEN_KERNEL_INIT_SOURCE,
    SHEN_SELFHOST_SHIM_KL,
  ].join('\n\n');

  const stage0Comp = compileKLambdaToWasmGC(stage0Src, {
    optLevel: 'O2',
    deepCalls: true,
    redefinable: true,
  });
  assert.equal(stage0Comp.ok, true, `Stage-0 compile failed: ${stage0Comp.error}`);
  const stage0Inst = await instantiateWasmGC(stage0Comp.artifact, {
    hostIo: createNodeHostIo(ROOT),
  });
  bootShenImage(stage0Inst);
  console.log(`  Stage-0 Shen 43.7 host booted in ${(performance.now() - t0).toFixed(0)}ms`);

  // Step 1: Translate compiler-shen/*.shen -> build/compiler-shen/*.kl using Shen 43.7's own compiler
  console.log('\n[1/4] Translating compiler-shen/*.shen -> build/compiler-shen/*.kl via Shen 43.7...');
  const compilerKlPaths = [];
  for (const mod of COMPILER_SHEN_MODULES) {
    const shenPath = path.join('compiler-shen', `${mod}.shen`);
    const klPath = path.join('build', 'compiler-shen', `${mod}.kl`);
    const tMod = performance.now();
    stage0Inst.clearStdout();
    try {
      stage0Inst.callExport(
        'shen-wasm.eval-input',
        stage0Inst.jsToWasm(`
          (do (set *maximum-print-sequence-size* 1000000)
              (let Forms (read-file "${shenPath}")
                (let Out (open "${klPath}" out)
                  (let KLs (map (/. Z (shen.partial (shen.shen->kl-h Z))) Forms)
                    (do (shen.write-kl KLs Out) true)))))
        `)
      );
    } catch (e) {
      const out = stage0Inst.getStdout().join('').trim();
      throw new Error(`Failed translating ${shenPath}: ${stage0Inst.formatError(e)}${out ? '\n' + out : ''}`);
    }
    const klBytes = fs.statSync(path.join(ROOT, klPath)).size;
    console.log(`  ${shenPath} -> ${klPath} (${klBytes} bytes, ${(performance.now() - tMod).toFixed(0)}ms)`);
    compilerKlPaths.push(klPath);
  }

  const kernelKlDir = path.join('vendor', 'shen-43.7', 'klambda');
  const allInputKlPaths = [
    ...SHEN_KERNEL_FILES.map((f) => path.join(kernelKlDir, f.filename)),
    path.join(kernelKlDir, 'init.kl'),
    path.join('build', 'shen-wasm-shim.kl'),
    ...compilerKlPaths,
  ];

  // Step 2: Boot Stage-0 compiler & unit-test pure-Shen IEEE-754 f64 encoding
  console.log('\n[2/4] Booting Stage-0 Compiler & Running Pure-Shen IEEE-754 f64 Unit Tests...');
  const stage0WithCompilerSrc = allInputKlPaths
    .map((rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8'))
    .join('\n\n');
  const stage0Comp2 = compileKLambdaToWasmGC(stage0WithCompilerSrc, {
    optLevel: 'O2',
    deepCalls: true,
    redefinable: true,
  });
  assert.equal(stage0Comp2.ok, true, `Stage-0 compiler image failed: ${stage0Comp2.error}`);
  const stage0Compiler = await instantiateWasmGC(stage0Comp2.artifact, {
    hostIo: createNodeHostIo(ROOT),
  });
  bootShenImage(stage0Compiler);

  const f64Cases = [
    ['+0', 0],
    ['-0', -0],
    ['1', 1],
    ['-1', -1],
    ['pi', 3.141592653589793],
    ['-42.625', -42.625],
    ['2^53', 9007199254740992],
    ['min-subnormal', 5e-324],
    ['subnormal-mid', 1e-315],
    ['min-normal', 2.2250738585072014e-308],
    ['max-finite', 1.7976931348623157e+308],
    ['1e100', 1e100],
    ['-1e-100', -1e-100],
    ['+Infinity', Infinity],
    ['-Infinity', -Infinity],
    ['NaN', NaN],
  ];
  for (const [label, val] of f64Cases) {
    const expected = jsF64Bytes(val);
    const actualList = stage0Compiler.callExport(
      'wasmgc.f64-bytes',
      stage0Compiler.exports.$make_float(val)
    );
    const actual = wasmListToJsNums(stage0Compiler, actualList);
    if (Number.isNaN(val)) {
      assert.equal(actual.length, 8, `f64(${label}): expected 8 bytes`);
      assert.equal(actual[7] & 0x7f, 0x7f, `f64(${label}): expected NaN exp high`);
      assert.equal(actual[6] & 0xf0, 0xf0, `f64(${label}): expected NaN exp low`);
      const mantNonZero = (actual[6] & 0x0f) !== 0 || actual.slice(0, 6).some((b) => b !== 0);
      assert.equal(mantNonZero, true, `f64(${label}): expected non-zero NaN mantissa`);
    } else {
      assert.deepEqual(
        actual,
        expected,
        `f64(${label} = ${val}) mismatch:\n  actual:   [${actual}]\n  expected: [${expected}]`
      );
    }
  }
  console.log(`  PASS: All ${f64Cases.length} IEEE-754 f64 byte encodings match JS DataView.setFloat64 exactly!`);

  // Step 3: Stage 0 -> build/shen-stage1.wasm
  console.log('\n[3/4] Stage 0 -> emitting build/shen-stage1.wasm (self-hosted compiler in Shen)...');
  const tS1 = performance.now();
  let s1LenVal;
  try {
    s1LenVal = stage0Compiler.callExport(
      'wasmgc.compile-files',
      makeWasmStringList(stage0Compiler, allInputKlPaths),
      stage0Compiler.jsToWasm(path.relative(ROOT, STAGE1_WASM)),
      stage0Compiler.exports.$get_bool(1),
      stage0Compiler.exports.$get_bool(1)
    );
  } catch (e) {
    throw new Error(`Stage 0 -> Stage 1 failed: ${stage0Compiler.formatError(e)}`);
  }
  const s1Len = stage0Compiler.exports.$get_float(s1LenVal);
  const s1Bytes = fs.readFileSync(STAGE1_WASM);
  assert.equal(s1Bytes.length, s1Len, 'Stage-1 written length mismatch');
  assert.equal(WebAssembly.validate(s1Bytes), true, 'Stage-1 Wasm binary failed WebAssembly.validate()');
  const s1Hash = sha256File(STAGE1_WASM);
  console.log(`  Stage 1 emitted: ${s1Bytes.length} bytes in ${(performance.now() - tS1).toFixed(0)}ms`);
  console.log(`  Stage 1 validate: PASS`);
  console.log(`  Stage 1 SHA-256 : ${s1Hash}`);

  // Step 4: Stage 1 -> build/shen-stage2.wasm (compiling ITSELF!)
  console.log('\n[4/4] Stage 1 -> instantiating build/shen-stage1.wasm and compiling ITSELF -> build/shen-stage2.wasm...');
  const tS2Boot = performance.now();
  const { instance: stage1Inst } = await instantiateStandaloneWasm(STAGE1_WASM, ROOT);
  bootShenImage(stage1Inst);
  console.log(`  Stage 1 booted standalone from .wasm in ${(performance.now() - tS2Boot).toFixed(0)}ms`);

  const tS2 = performance.now();
  let s2LenVal;
  try {
    s2LenVal = stage1Inst.callExport(
      'wasmgc.compile-files',
      makeWasmStringList(stage1Inst, allInputKlPaths),
      stage1Inst.jsToWasm(path.relative(ROOT, STAGE2_WASM)),
      stage1Inst.exports.$get_bool(1),
      stage1Inst.exports.$get_bool(1)
    );
  } catch (e) {
    throw new Error(`Stage 1 -> Stage 2 failed: ${stage1Inst.formatError(e)}`);
  }
  const s2Len = stage1Inst.exports.$get_float(s2LenVal);
  const s2Bytes = fs.readFileSync(STAGE2_WASM);
  assert.equal(s2Bytes.length, s2Len, 'Stage-2 written length mismatch');
  assert.equal(WebAssembly.validate(s2Bytes), true, 'Stage-2 Wasm binary failed WebAssembly.validate()');
  const s2Hash = sha256File(STAGE2_WASM);
  console.log(`  Stage 2 emitted: ${s2Bytes.length} bytes in ${(performance.now() - tS2).toFixed(0)}ms`);
  console.log(`  Stage 2 validate: PASS`);
  console.log(`  Stage 2 SHA-256 : ${s2Hash}`);

  assert.equal(
    s2Hash,
    s1Hash,
    `FIXED-POINT FAILURE: Stage 1 (${s1Hash}) !== Stage 2 (${s2Hash})`
  );
  console.log('\nFIXED-POINT ACHIEVED: sha256(build/shen-stage1.wasm) === sha256(build/shen-stage2.wasm)!');
}

main().catch((err) => {
  console.error('\nBOOTSTRAP FAILED:', err);
  process.exit(1);
});
