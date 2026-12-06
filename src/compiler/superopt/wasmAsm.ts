/**
 * Direct WebAssembly 3.0 Bytecode Assembler & Binary Function Patcher
 *
 * Assembles LLM-proposed flat Wasm instruction streams (supporting i32, i64,
 * structured control flow, direct/tail calls, globals, and Wasm 3.0 throw tags)
 * directly into raw Wasm binary bytes, splices them into an L7_WasmGCModule,
 * re-emits the full .wasm binary via Pass 8, and validates via WebAssembly.validate().
 */

import { sleb128, uleb128, VAL } from '../wasmgc/binary';
import {
  type L7_WasmGCModule,
  type L8_WasmGCArtifact,
  pass8EmitWasmGC,
  TAG_IDX,
  type WasmFuncDef,
} from '../wasmgc/lower';

export interface ExtraLocalSpec {
  name: string;
  type: 'i32' | 'i64';
}

export interface TargetFuncDescriptor {
  name: string;
  watName: string;
  exportWrapperName: string; // Exported fn:... name for live differential invocation
  kind: WasmFuncDef['kind'];
  params: Array<{ name: string; type: 'i32' | 'eqref' }>;
  resultType: 'i32' | 'eqref';
  originalWat: string;
  originalOpCount: number;
  availableGlobals: string[];
  availableFunctions: Array<{ name: string; params: string[]; result: string }>;
}

export interface AssemblePatchResult {
  ok: boolean;
  error?: string;
  stage?: 'parse' | 'encode' | 'validate';
  artifact?: L8_WasmGCArtifact;
  patchedL7?: L7_WasmGCModule;
  rewrittenWat?: string;
  opCount?: number;
}

// Signed LEB128 for BigInt (supports full 64-bit i64.const)
function sleb128BigInt(value: bigint): number[] {
  const out: number[] = [];
  let v = value;
  let more = true;
  while (more) {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    const signBit = (byte & 0x40) !== 0;
    if ((v === 0n && !signBit) || (v === -1n && signBit)) {
      more = false;
    } else {
      byte |= 0x80;
    }
    out.push(byte);
  }
  return out;
}

const ZERO_ARG_OPS: Record<string, number> = {
  unreachable: 0x00,
  nop: 0x01,
  else: 0x05,
  end: 0x0b,
  return: 0x0f,
  drop: 0x1a,
  select: 0x1b,
  // i32 comparisons
  'i32.eqz': 0x45,
  'i32.eq': 0x46,
  'i32.ne': 0x47,
  'i32.lt_s': 0x48,
  'i32.lt_u': 0x49,
  'i32.gt_s': 0x4a,
  'i32.gt_u': 0x4b,
  'i32.le_s': 0x4c,
  'i32.le_u': 0x4d,
  'i32.ge_s': 0x4e,
  'i32.ge_u': 0x4f,
  // i64 comparisons
  'i64.eqz': 0x50,
  'i64.eq': 0x51,
  'i64.ne': 0x52,
  'i64.lt_s': 0x53,
  'i64.lt_u': 0x54,
  'i64.gt_s': 0x55,
  'i64.gt_u': 0x56,
  'i64.le_s': 0x57,
  'i64.le_u': 0x58,
  'i64.ge_s': 0x59,
  'i64.ge_u': 0x5a,
  // i32 arithmetic & bitops
  'i32.clz': 0x67,
  'i32.ctz': 0x68,
  'i32.popcnt': 0x69,
  'i32.add': 0x6a,
  'i32.sub': 0x6b,
  'i32.mul': 0x6c,
  'i32.div_s': 0x6d,
  'i32.div_u': 0x6e,
  'i32.rem_s': 0x6f,
  'i32.rem_u': 0x70,
  'i32.and': 0x71,
  'i32.or': 0x72,
  'i32.xor': 0x73,
  'i32.shl': 0x74,
  'i32.shr_s': 0x75,
  'i32.shr_u': 0x76,
  'i32.rotl': 0x77,
  'i32.rotr': 0x78,
  // i64 arithmetic & bitops
  'i64.clz': 0x79,
  'i64.ctz': 0x7a,
  'i64.popcnt': 0x7b,
  'i64.add': 0x7c,
  'i64.sub': 0x7d,
  'i64.mul': 0x7e,
  'i64.div_s': 0x7f,
  'i64.div_u': 0x80,
  'i64.rem_s': 0x81,
  'i64.rem_u': 0x82,
  'i64.and': 0x83,
  'i64.or': 0x84,
  'i64.xor': 0x85,
  'i64.shl': 0x86,
  'i64.shr_s': 0x87,
  'i64.shr_u': 0x88,
  'i64.rotl': 0x89,
  'i64.rotr': 0x8a,
  // Conversions
  'i32.wrap_i64': 0xa7,
  'i64.extend_i32_s': 0xac,
  'i64.extend_i32_u': 0xad,
};

function stripComment(line: string): string {
  const idx = line.indexOf(';;');
  return (idx >= 0 ? line.slice(0, idx) : line).trim();
}

function parseBlockType(rest: string): { ok: true; byte: number; watSuffix: string } | { ok: false; error: string } {
  const clean = rest.trim();
  if (!clean) return { ok: true, byte: 0x40, watSuffix: '' };
  // Allow optional label like "$loop (result i32)" or just "$loop"
  const m = clean.match(/^(?:\$[a-zA-Z0-9_.-]+\s*)?(?:\(\s*result\s+(i32|i64|eqref)\s*\))?$/);
  if (!m) {
    return { ok: false, error: `Unsupported block signature "${clean}". Use empty, "(result i32)", "(result i64)", or "(result eqref)".` };
  }
  const r = m[1];
  if (!r) return { ok: true, byte: 0x40, watSuffix: '' };
  if (r === 'i32') return { ok: true, byte: VAL.I32, watSuffix: ' (result i32)' };
  if (r === 'i64') return { ok: true, byte: VAL.I64, watSuffix: ' (result i64)' };
  return { ok: true, byte: VAL.EQREF, watSuffix: ' (result eqref)' };
}

function extractParamName(watParam: string, fallbackIdx: number): { name: string; type: 'i32' | 'eqref' } {
  const m = watParam.match(/\(param\s+(\$[^\s)]+)\s+(i32|eqref)\)/);
  if (m) return { name: m[1], type: m[2] as 'i32' | 'eqref' };
  const t = watParam.includes('i32') ? 'i32' : 'eqref';
  return { name: `$p${fallbackIdx}`, type: t };
}

export function extractSuperoptTargets(l7: L7_WasmGCModule): TargetFuncDescriptor[] {
  const targets: TargetFuncDescriptor[] = [];
  const availableFunctions: Array<{ name: string; params: string[]; result: string }> = [];

  for (const f of l7.functions) {
    if (f.kind === 'i32-worker' || f.kind === 'defun') {
      const pTypes = f.params.map((p) => (p[0] === VAL.I32 ? 'i32' : 'eqref'));
      const rType = f.results[0]?.[0] === VAL.I32 ? 'i32' : 'eqref';
      availableFunctions.push({ name: f.watName, params: pTypes, result: rType });
    }
  }

  for (const f of l7.functions) {
    // Prioritize unboxed i32-worker functions (the hot numeric/recursive kernels!)
    if (f.kind !== 'i32-worker') continue;
    const baseName = f.name.endsWith('$i32') ? f.name.slice(0, -4) : f.name;
    const wrapper = l7.functions.find((w) => w.kind === 'defun' && w.name === baseName);
    const params = f.watParams.map((wp, i) => extractParamName(wp, i));
    const resultType: 'i32' | 'eqref' = f.results[0]?.[0] === VAL.I32 ? 'i32' : 'eqref';

    const header = `(func ${f.watName} ${f.watParams.join(' ')} ${f.watResults.join(' ')}`;
    const locLines = f.locals.map((l) => `  (local ${l.name.startsWith('$') ? l.name : '$' + l.name} ${l.watType})`);
    const bodyLines = f.watLines.map((l) => `  ${l}`);
    const originalWat = [header, ...locLines, ...bodyLines, ')'].join('\n');

    targets.push({
      name: f.name,
      watName: f.watName,
      exportWrapperName: wrapper?.exportName ?? `fn:${baseName}`,
      kind: f.kind,
      params,
      resultType,
      originalWat,
      originalOpCount: f.watLines.length,
      availableGlobals: ['$g_nil', '$g_true', '$g_false'],
      availableFunctions,
    });
  }

  return targets;
}

export function patchL7WithRewrittenFunction(
  l7: L7_WasmGCModule,
  targetFnName: string,
  extraLocals: ExtraLocalSpec[],
  rawInstructions: string[]
): AssemblePatchResult {
  const fnIndexInL7 = l7.functions.findIndex((f) => f.name === targetFnName);
  if (fnIndexInL7 === -1) {
    return { ok: false, stage: 'parse', error: `Target function "${targetFnName}" not found in L7 module.` };
  }
  const origFn = l7.functions[fnIndexInL7];

  // Build local name -> index lookup
  const localIndex = new Map<string, number>();
  const paramNames: string[] = [];
  origFn.watParams.forEach((wp, idx) => {
    const p = extractParamName(wp, idx);
    paramNames.push(p.name);
    localIndex.set(p.name, idx);
    localIndex.set(p.name.replace(/^\$/, ''), idx);
    // Also map stripped alpha suffix e.g. $N_241 -> $N and N if unambiguous
    const base = p.name.replace(/_\d+$/, '');
    if (!localIndex.has(base)) localIndex.set(base, idx);
  });

  const newLocals: Array<{ type: number[]; watType: string; name: string }> = [];
  for (const el of extraLocals) {
    if (!el || typeof el.name !== 'string' || (el.type !== 'i32' && el.type !== 'i64')) {
      return { ok: false, stage: 'parse', error: `Invalid extraLocal declaration: ${JSON.stringify(el)}` };
    }
    const cleanName = el.name.startsWith('$') ? el.name : `$${el.name}`;
    if (localIndex.has(cleanName)) continue; // Avoid shadowing params
    const idx = origFn.params.length + newLocals.length;
    const typeByte = el.type === 'i64' ? [VAL.I64] : [VAL.I32];
    newLocals.push({ type: typeByte, watType: el.type, name: cleanName });
    localIndex.set(cleanName, idx);
    localIndex.set(cleanName.slice(1), idx);
  }

  // Function index lookup (importCount + index in l7.functions)
  const importCount = l7.imports.length;
  const funcIndexByName = new Map<string, number>();
  l7.functions.forEach((f, i) => {
    funcIndexByName.set(f.name, importCount + i);
    funcIndexByName.set(f.watName, importCount + i);
    funcIndexByName.set(f.watName.replace(/^\$/, ''), importCount + i);
  });

  // Global index lookup
  const globalIndexByName: Record<string, number> = {
    $g_nil: 0,
    g_nil: 0,
    $g_true: 1,
    g_true: 1,
    $g_false: 2,
    g_false: 2,
  };

  // Assemble flat instructions into Wasm bytecode
  const bytes: number[] = [];
  const formattedWat: string[] = [];
  const labelStack: Array<string | null> = [];
  let blockDepth = 0;
  let opCount = 0;

  const resolveLocal = (token: string): number | null => {
    if (/^\d+$/.test(token)) {
      const idx = Number(token);
      if (idx >= 0 && idx < origFn.params.length + newLocals.length) return idx;
      return null;
    }
    if (localIndex.has(token)) return localIndex.get(token)!;
    const withDollar = token.startsWith('$') ? token : `$${token}`;
    if (localIndex.has(withDollar)) return localIndex.get(withDollar)!;
    return null;
  };

  const resolveBranchDepth = (token: string): number | null => {
    if (/^\d+$/.test(token)) {
      const d = Number(token);
      return d >= 0 && d < labelStack.length ? d : null;
    }
    const clean = token.startsWith('$') ? token : `$${token}`;
    for (let i = labelStack.length - 1; i >= 0; i--) {
      if (labelStack[i] === clean) {
        return labelStack.length - 1 - i;
      }
    }
    return null;
  };

  for (let lineNo = 0; lineNo < rawInstructions.length; lineNo++) {
    const line = stripComment(rawInstructions[lineNo] ?? '');
    if (!line) continue;

    // Strip wrapping parentheses if LLM wrote S-expr like "(i32.const 1)"
    const normalized = line.replace(/^\((.+)\)$/, '$1').trim();
    const firstSpace = normalized.search(/\s/);
    const op = (firstSpace === -1 ? normalized : normalized.slice(0, firstSpace)).toLowerCase();
    const argStr = firstSpace === -1 ? '' : normalized.slice(firstSpace + 1).trim();

    opCount++;

    if (op === 'block' || op === 'loop' || op === 'if') {
      const labelMatch = argStr.match(/^(\$[a-zA-Z0-9_.-]+)/);
      const labelName = labelMatch ? labelMatch[1] : null;
      const parsedBt = parseBlockType(argStr);
      if (!parsedBt.ok) {
        return { ok: false, stage: 'parse', error: `Line ${lineNo + 1} ("${line}"): ${parsedBt.error}` };
      }
      const opcode = op === 'block' ? 0x02 : op === 'loop' ? 0x03 : 0x04;
      bytes.push(opcode, parsedBt.byte);
      formattedWat.push(`${'  '.repeat(blockDepth)}${op}${labelName ? ' ' + labelName : ''}${parsedBt.watSuffix}`);
      labelStack.push(labelName);
      blockDepth++;
      continue;
    }

    if (op === 'else') {
      if (blockDepth === 0) {
        return { ok: false, stage: 'parse', error: `Line ${lineNo + 1}: unexpected "else" outside of "if".` };
      }
      bytes.push(0x05);
      formattedWat.push(`${'  '.repeat(Math.max(0, blockDepth - 1))}else`);
      continue;
    }

    if (op === 'end') {
      if (blockDepth === 0) {
        return {
          ok: false,
          stage: 'parse',
          error: `Line ${lineNo + 1}: extra "end" — do not include the implicit function-closing "end".`,
        };
      }
      blockDepth--;
      labelStack.pop();
      bytes.push(0x0b);
      formattedWat.push(`${'  '.repeat(blockDepth)}end`);
      continue;
    }

    if (op in ZERO_ARG_OPS && argStr === '') {
      bytes.push(ZERO_ARG_OPS[op]);
      formattedWat.push(`${'  '.repeat(blockDepth)}${op}`);
      continue;
    }

    if (op === 'i32.const') {
      if (!/^-?\d+$/.test(argStr)) {
        return { ok: false, stage: 'parse', error: `Line ${lineNo + 1}: invalid i32.const immediate "${argStr}".` };
      }
      const n = Number(argStr);
      if (!Number.isSafeInteger(n) || n < -2147483648 || n > 2147483647) {
        return { ok: false, stage: 'parse', error: `Line ${lineNo + 1}: i32.const "${argStr}" out of signed 32-bit range.` };
      }
      bytes.push(0x41, ...sleb128(n | 0));
      formattedWat.push(`${'  '.repeat(blockDepth)}i32.const ${n | 0}`);
      continue;
    }

    if (op === 'i64.const') {
      if (!/^-?\d+$/.test(argStr)) {
        return { ok: false, stage: 'parse', error: `Line ${lineNo + 1}: invalid i64.const immediate "${argStr}".` };
      }
      const n = BigInt(argStr);
      if (n < -(1n << 63n) || n > (1n << 63n) - 1n) {
        return { ok: false, stage: 'parse', error: `Line ${lineNo + 1}: i64.const "${argStr}" out of signed 64-bit range.` };
      }
      bytes.push(0x42, ...sleb128BigInt(n));
      formattedWat.push(`${'  '.repeat(blockDepth)}i64.const ${n.toString()}`);
      continue;
    }

    if (op === 'local.get' || op === 'local.set' || op === 'local.tee') {
      const idx = resolveLocal(argStr);
      if (idx === null) {
        return {
          ok: false,
          stage: 'parse',
          error: `Line ${lineNo + 1}: unknown local "${argStr}". Available params: ${paramNames.join(', ')}; extraLocals: ${newLocals.map((l) => l.name).join(', ') || 'none'}.`,
        };
      }
      const opcode = op === 'local.get' ? 0x20 : op === 'local.set' ? 0x21 : 0x22;
      bytes.push(opcode, ...uleb128(idx));
      formattedWat.push(`${'  '.repeat(blockDepth)}${op} ${argStr}`);
      continue;
    }

    if (op === 'global.get') {
      const gIdx = globalIndexByName[argStr];
      if (gIdx === undefined) {
        return {
          ok: false,
          stage: 'parse',
          error: `Line ${lineNo + 1}: unknown global "${argStr}". Allowed globals: $g_nil, $g_true, $g_false.`,
        };
      }
      bytes.push(0x23, ...uleb128(gIdx));
      formattedWat.push(`${'  '.repeat(blockDepth)}global.get ${argStr}`);
      continue;
    }

    if (op === 'br' || op === 'br_if') {
      const depth = resolveBranchDepth(argStr);
      if (depth === null) {
        return {
          ok: false,
          stage: 'parse',
          error: `Line ${lineNo + 1}: invalid branch target "${argStr}" (current block depth is ${blockDepth}).`,
        };
      }
      bytes.push(op === 'br' ? 0x0c : 0x0d, ...uleb128(depth));
      formattedWat.push(`${'  '.repeat(blockDepth)}${op} ${depth}`);
      continue;
    }

    if (op === 'call' || op === 'return_call') {
      const fIdx = funcIndexByName.get(argStr);
      if (fIdx === undefined) {
        return {
          ok: false,
          stage: 'parse',
          error: `Line ${lineNo + 1}: unknown function "${argStr}".`,
        };
      }
      bytes.push(op === 'call' ? 0x10 : 0x12, ...uleb128(fIdx));
      formattedWat.push(`${'  '.repeat(blockDepth)}${op} ${argStr}`);
      continue;
    }

    if (op === 'throw') {
      if (argStr === '$i31_overflow' || argStr === '1') {
        bytes.push(0x08, ...uleb128(TAG_IDX.I31_OVERFLOW));
        formattedWat.push(`${'  '.repeat(blockDepth)}throw $i31_overflow`);
        continue;
      }
      if (argStr === '$shen_err' || argStr === '0') {
        bytes.push(0x08, ...uleb128(TAG_IDX.SHEN_ERR));
        formattedWat.push(`${'  '.repeat(blockDepth)}throw $shen_err`);
        continue;
      }
      return {
        ok: false,
        stage: 'parse',
        error: `Line ${lineNo + 1}: unknown throw tag "${argStr}". Use "$i31_overflow".`,
      };
    }

    return {
      ok: false,
      stage: 'parse',
      error: `Line ${lineNo + 1}: unsupported or malformed Wasm instruction "${line}".`,
    };
  }

  if (blockDepth !== 0) {
    return {
      ok: false,
      stage: 'parse',
      error: `Unbalanced control flow: ${blockDepth} open block/loop/if construct(s) missing closing "end".`,
    };
  }

  // Append implicit function-closing `end`
  bytes.push(0x0b);

  // Splice rewritten function into cloned L7 module and re-emit full binary
  const patchedFn: WasmFuncDef = {
    ...origFn,
    locals: newLocals,
    bodyBytes: bytes,
    watLines: formattedWat,
  };

  const patchedL7: L7_WasmGCModule = {
    ...l7,
    functions: l7.functions.map((f, idx) => (idx === fnIndexInL7 ? patchedFn : f)),
  };

  const artifact = pass8EmitWasmGC.transform(patchedL7);
  if (!artifact.valid) {
    return {
      ok: false,
      stage: 'validate',
      error: `WebAssembly.validate() rejected rewritten binary: ${artifact.validationError ?? 'type/stack mismatch'}`,
    };
  }

  const header = `(func ${patchedFn.watName} ${patchedFn.watParams.join(' ')} ${patchedFn.watResults.join(' ')}`;
  const locLines = newLocals.map((l) => `  (local ${l.name} ${l.watType})`);
  const rewrittenWat = [header, ...locLines, ...formattedWat.map((l) => `  ${l}`), ')'].join('\n');

  return {
    ok: true,
    artifact,
    patchedL7,
    rewrittenWat,
    opCount,
  };
}
