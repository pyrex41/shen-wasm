/**
 * Minimal WasmGC + JS Host Interop Runtime & Hybrid eval-kl Interpreter
 *
 * Bridges both O0 (JS try/catch trap_call) and O2 (native Wasm 3.0 WebAssembly.Exception
 * using the module's exported $err_tag so host errors are caught natively by Wasm try_table).
 */

import type { L8_WasmGCArtifact } from './lower';
import { compileKLambdaToWasmGC } from '../pipeline';

export type WasmVal = unknown;

interface WasmExceptionConstructor {
  new (tag: unknown, payload: unknown[]): Error & {
    is: (tag: unknown) => boolean;
    getArg: (tag: unknown, index: number) => WasmVal;
  };
}

interface BridgeExports {
  main: () => WasmVal;
  apply1: (callee: WasmVal, arg: WasmVal) => WasmVal;
  $err_tag?: unknown;
  $get_nil: () => WasmVal;
  $get_bool: (b: number) => WasmVal;
  $make_str: (s: string) => WasmVal;
  $get_str: (v: WasmVal) => string;
  $make_sym: (id: number) => WasmVal;
  $get_sym_id: (v: WasmVal) => number;
  $make_float: (x: number) => WasmVal;
  $get_float: (v: WasmVal) => number;
  $make_cons: (h: WasmVal, t: WasmVal) => WasmVal;
  $cons_hd: (v: WasmVal) => WasmVal;
  $cons_tl: (v: WasmVal) => WasmVal;
  $make_vec: (n: number) => WasmVal;
  $vec_len: (v: WasmVal) => number;
  $vec_get: (v: WasmVal, i: number) => WasmVal;
  $vec_set: (v: WasmVal, i: number, x: WasmVal) => WasmVal;
  $make_err: (m: string) => WasmVal;
  $get_err: (v: WasmVal) => string;
  $tag: (v: WasmVal) => number;
  $static_sym: (idx: number) => WasmVal;
  $make_eval_closure: (id: number) => WasmVal;
  $drive_enter: () => WasmVal;
  $drive_exit: (val: WasmVal, saved: WasmVal) => WasmVal;
  $drive_abort: (saved: WasmVal) => void;
  $set_dyn_fn: (slot: number, dynId: number) => void;
  [key: string]: unknown;
}

class ShenRuntimeError extends Error {
  wasmErr: WasmVal;
  constructor(message: string, wasmErr: WasmVal) {
    super(message);
    this.name = 'ShenRuntimeError';
    this.wasmErr = wasmErr;
  }
}

export interface ExecutionResult {
  ok: boolean;
  valueText: string;
  valueType: string;
  stdout: string[];
  durationMs: number;
  error?: string;
}

export interface WasmGCInstance {
  exports: BridgeExports;
  runMain: () => ExecutionResult;
  callExport: (fnName: string, ...args: WasmVal[]) => WasmVal;
  formatValue: (v: WasmVal) => string;
  describeType: (v: WasmVal) => string;
  jsToWasm: (v: unknown) => WasmVal;
  getStdout: () => string[];
  clearStdout: () => void;
  formatError: (e: unknown) => string;
}

function getWasmExceptionCtor(): WasmExceptionConstructor | null {
  const WA = WebAssembly as unknown as { Exception?: WasmExceptionConstructor };
  return typeof WA.Exception === 'function' ? WA.Exception : null;
}

export interface HostIoAdapter {
  open: (filePath: string, mode: 'in' | 'out') => unknown;
  close: (handle: unknown) => void;
  readByte: (handle: unknown) => number;
  writeByte: (handle: unknown, byte: number) => void;
  writeString?: (handle: unknown, text: string) => void;
}

export interface WasmGCHostOptions {
  hostIo?: HostIoAdapter;
}

export async function instantiateWasmGC(
  artifact: L8_WasmGCArtifact,
  options?: WasmGCHostOptions
): Promise<WasmGCInstance> {
  if (!artifact.valid) {
    throw new Error(`Cannot instantiate invalid WasmGC binary: ${artifact.validationError}`);
  }

  let exp!: BridgeExports;
  const stdout: string[] = [];
  const globals = new Map<string, WasmVal>();
  const GLOBAL_UNSET = Symbol('unset');
  const globalsById: WasmVal[] = new Array(artifact.symbols.length).fill(GLOBAL_UNSET);
  const symNameById: string[] = [...artifact.symbols];

  const SHARED_SYM_VALS_CAP = 8192;
  let sharedSymVals: WasmVal | null = null;
  function getSharedSymVals(): WasmVal {
    if (sharedSymVals === null) {
      sharedSymVals = exp.$make_vec(SHARED_SYM_VALS_CAP);
      for (let i = 0; i < Math.min(globalsById.length, SHARED_SYM_VALS_CAP); i++) {
        const v = globalsById[i];
        if (v !== undefined && v !== GLOBAL_UNSET) exp.$vec_set(sharedSymVals, i, v);
      }
    }
    return sharedSymVals;
  }

  function getGlobalFast(sym: WasmVal): WasmVal {
    if (exp.$tag(sym) === 5) {
      const id = exp.$get_sym_id(sym);
      if (sharedSymVals !== null && id < SHARED_SYM_VALS_CAP) {
        const sv = exp.$vec_get(sharedSymVals, id);
        if (sv !== null && sv !== undefined) return sv;
      }
      const v = globalsById[id];
      if (v !== undefined && v !== GLOBAL_UNSET) return v;
      const name = symNameById[id] ?? `sym#${id}`;
      if (!globals.has(name)) raiseShenError(`global variable ${name} has no value`);
      const mv = globals.get(name);
      globalsById[id] = mv;
      if (sharedSymVals !== null && id < SHARED_SYM_VALS_CAP) exp.$vec_set(sharedSymVals, id, mv);
      return mv;
    }
    const name = getSymName(sym);
    if (!globals.has(name)) raiseShenError(`global variable ${name} has no value`);
    return globals.get(name);
  }

  function setGlobalFast(sym: WasmVal, val: WasmVal): WasmVal {
    if (exp.$tag(sym) === 5) {
      const id = exp.$get_sym_id(sym);
      globalsById[id] = val;
      if (sharedSymVals !== null && id < SHARED_SYM_VALS_CAP) exp.$vec_set(sharedSymVals, id, val);
      const name = symNameById[id];
      if (name !== undefined) globals.set(name, val);
      return val;
    }
    globals.set(getSymName(sym), val);
    return val;
  }
  const symRefByName = new Map<string, WasmVal>();
  const constStrCache: WasmVal[] = new Array(artifact.strings.length);
  const startMs = performance.now();
  const WasmExn = getWasmExceptionCtor();

  // Throw a native WebAssembly.Exception($err_tag, [wasmErr]) when supported so Wasm try_table catches host errors!
  function raiseShenError(msg: string): never {
    const wasmErr = exp.$make_err(msg);
    if (WasmExn && exp.$err_tag) {
      throw new WasmExn(exp.$err_tag, [wasmErr]);
    }
    throw new ShenRuntimeError(msg, wasmErr);
  }

  function extractCaughtWasmErr(e: unknown): { msg: string; wasmErr: WasmVal } {
    if (
      e &&
      typeof e === 'object' &&
      'is' in e &&
      'getArg' in e &&
      typeof (e as { is: unknown }).is === 'function' &&
      typeof (e as { getArg: unknown }).getArg === 'function' &&
      exp.$err_tag &&
      (e as { is: (t: unknown) => boolean }).is(exp.$err_tag)
    ) {
      const wasmErr = (e as { getArg: (t: unknown, i: number) => WasmVal }).getArg(exp.$err_tag, 0);
      return { msg: exp.$get_err(wasmErr), wasmErr };
    }
    if (e instanceof ShenRuntimeError) {
      return { msg: e.message, wasmErr: e.wasmErr };
    }
    const msg = e instanceof Error ? e.message : String(e);
    return { msg, wasmErr: exp.$make_err(msg) };
  }

  function internSymbol(name: string): WasmVal {
    if (name === 'true') return exp.$get_bool(1);
    if (name === 'false') return exp.$get_bool(0);
    const existing = symRefByName.get(name);
    if (existing !== undefined) return existing;
    const id = symNameById.length;
    symNameById.push(name);
    const ref = exp.$make_sym(id);
    symRefByName.set(name, ref);
    return ref;
  }

  function getSymName(v: WasmVal): string {
    const tag = exp.$tag(v);
    if (tag === 5) {
      const id = exp.$get_sym_id(v);
      return symNameById[id] ?? `#sym:${id}`;
    }
    if (tag === 6) return exp.$get_str(v);
    raiseShenError(`Expected symbol, got ${formatValue(v)}`);
  }

  function formatValue(v: WasmVal, depth = 0): string {
    if (depth > 24) return '...';
    const tag = exp.$tag(v);
    switch (tag) {
      case 0: return '()';
      case 1: return 'true';
      case 2: return 'false';
      case 3:
      case 4: {
        const n = exp.$get_float(v);
        return Object.is(n, -0) ? '0' : String(n);
      }
      case 5: {
        const id = exp.$get_sym_id(v);
        return symNameById[id] ?? `#sym:${id}`;
      }
      case 6:
        return JSON.stringify(exp.$get_str(v));
      case 7: {
        const elems: string[] = [];
        let cur: WasmVal = v;
        let steps = 0;
        while (exp.$tag(cur) === 7 && steps < 64) {
          elems.push(formatValue(exp.$cons_hd(cur), depth + 1));
          cur = exp.$cons_tl(cur);
          steps++;
        }
        if (exp.$tag(cur) === 0) return `[${elems.join(' ')}]`;
        if (steps >= 64) return `[${elems.join(' ')} ...]`;
        return `[${elems.join(' ')} | ${formatValue(cur, depth + 1)}]`;
      }
      case 8: {
        const len = exp.$vec_len(v);
        const preview: string[] = [];
        const lim = Math.min(len, 12);
        for (let i = 0; i < lim; i++) preview.push(formatValue(exp.$vec_get(v, i), depth + 1));
        if (len > lim) preview.push(`...(${len - lim} more)`);
        return `#<absvector:${len} [${preview.join(' ')}]>`;
      }
      case 9: return '#<closure>';
      case 10: return `#<error ${JSON.stringify(exp.$get_err(v))}>`;
      default: return String(v);
    }
  }

  function describeType(v: WasmVal): string {
    const tag = exp.$tag(v);
    switch (tag) {
      case 0: return '$Nil (empty list)';
      case 1:
      case 2: return '$Bool (singleton struct)';
      case 3: return 'i31ref (unboxed 31-bit int)';
      case 4: return '$Float (boxed f64 struct)';
      case 5: return '$Sym (interned symbol struct)';
      case 6: return '$Str (JS externref struct)';
      case 7: return '$Cons (GC cons list)';
      case 8: return '$Vec (GC mutable array)';
      case 9: return '$Closure (GC fn1 + $Env)';
      case 10: return '$Err (error struct)';
      default: return 'eqref';
    }
  }

  function atomToStr(v: WasmVal): string {
    const tag = exp.$tag(v);
    if (tag === 6) return exp.$get_str(v);
    if (tag === 5) return symNameById[exp.$get_sym_id(v)] ?? '';
    if (tag === 4 && Object.is(exp.$get_float(v), -0)) return '-0';
    if (tag === 7 || tag === 8 || tag === 9 || tag === 10) {
      raiseShenError('str: expected an atom');
    }
    return formatValue(v);
  }

  const hostIo = options?.hostIo;
  const streamTable = new Map<string, unknown>();
  let nextStreamSeq = 1;

  function resolveStreamHandle(v: WasmVal): { key: string; handle: unknown } | null {
    if (exp.$tag(v) !== 5) return null;
    const key = symNameById[exp.$get_sym_id(v)];
    if (!key || !streamTable.has(key)) return null;
    return { key, handle: streamTable.get(key) };
  }

  function getStdStreamName(v: WasmVal): 'stinput' | 'stoutput' | 'sterror' | null {
    if (exp.$tag(v) !== 5) return null;
    const name = symNameById[exp.$get_sym_id(v)];
    if (name === 'stinput' || name === 'stoutput' || name === 'sterror') return name;
    return null;
  }

  function handleIoOp(op: number, a: WasmVal, b: WasmVal): WasmVal {
    if (op === 1) {
      const text = exp.$tag(a) === 6 ? exp.$get_str(a) : formatValue(a);
      const stream = resolveStreamHandle(b);
      if (stream && hostIo) {
        try {
          if (hostIo.writeString) {
            hostIo.writeString(stream.handle, text);
          } else {
            for (let i = 0; i < text.length; i++) hostIo.writeByte(stream.handle, text.charCodeAt(i) & 0xff);
          }
        } catch (e) {
          raiseShenError(`pr: ${e instanceof Error ? e.message : String(e)}`);
        }
      } else {
        const std = getStdStreamName(b);
        if (std === 'stoutput' || std === 'sterror') {
          stdout.push(text);
        } else {
          raiseShenError(`pr: invalid or closed stream ${formatValue(b)}`);
        }
      }
      return a;
    }
    if (op === 2) {
      const code = Math.trunc(requireNum(a, 'write-byte'));
      const stream = resolveStreamHandle(b);
      if (stream && hostIo) {
        try {
          hostIo.writeByte(stream.handle, code & 0xff);
        } catch (e) {
          raiseShenError(`write-byte: ${e instanceof Error ? e.message : String(e)}`);
        }
      } else {
        const std = getStdStreamName(b);
        if (std === 'stoutput' || std === 'sterror') {
          stdout.push(String.fromCharCode(code));
        } else {
          raiseShenError(`write-byte: invalid or closed stream ${formatValue(b)}`);
        }
      }
      return a;
    }
    if (op === 3) {
      const stream = resolveStreamHandle(a);
      if (stream && hostIo) {
        try {
          return exp.$make_float(hostIo.readByte(stream.handle));
        } catch (e) {
          raiseShenError(`read-byte: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      const std = getStdStreamName(a);
      if (std === 'stinput') {
        return exp.$make_float(-1);
      }
      raiseShenError(`read-byte: invalid or closed stream ${formatValue(a)}`);
    }
    if (op === 4) {
      if (!hostIo) raiseShenError('open: file streams are not available in this host');
      const filePath = requireStr(a, 'open');
      const dir = getSymName(b);
      if (dir !== 'in' && dir !== 'out') {
        raiseShenError(`open: direction must be 'in' or 'out', got ${dir}`);
      }
      try {
        const handle = hostIo.open(filePath, dir);
        const key = `shen.stream#${nextStreamSeq++}`;
        streamTable.set(key, handle);
        return internSymbol(key);
      } catch (e) {
        raiseShenError(`open: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (op === 5) {
      const stream = resolveStreamHandle(a);
      if (stream && hostIo) {
        streamTable.delete(stream.key);
        try {
          hostIo.close(stream.handle);
        } catch (e) {
          raiseShenError(`close: ${e instanceof Error ? e.message : String(e)}`);
        }
        return exp.$get_nil();
      }
      const std = getStdStreamName(a);
      if (std !== null) {
        return exp.$get_nil();
      }
      raiseShenError(`close: invalid or closed stream ${formatValue(a)}`);
    }
    return exp.$get_nil();
  }

  const evalClosures: Array<(arg: WasmVal) => WasmVal> = [];
  type DynAst =
    | { k: 'lit'; v: WasmVal }
    | { k: 'var'; n: string }
    | { k: 'if'; c: DynAst; t: DynAst; e: DynAst }
    | { k: 'cond'; clauses: Array<[DynAst, DynAst]> }
    | { k: 'let'; n: string; i: DynAst; b: DynAst }
    | { k: 'lam'; p: string; b: DynAst }
    | { k: 'frz'; b: DynAst }
    | { k: 'and'; a: DynAst; b: DynAst }
    | { k: 'or'; a: DynAst; b: DynAst }
    | { k: 'do'; a: DynAst; b: DynAst }
    | { k: 'call'; op: string; args: DynAst[] }
    | { k: 'raw'; node: WasmVal };

  interface DynDefun {
    params: string[];
    body: WasmVal;
    ast: DynAst;
    compiled?: (...args: WasmVal[]) => WasmVal;
    wasmFn?: (...args: WasmVal[]) => WasmVal;
  }

  function klValToSource(v: WasmVal): string | null {
    const tag = exp.$tag(v);
    if (tag === 0) return '()';
    if (tag === 1) return 'true';
    if (tag === 2) return 'false';
    if (tag === 3 || tag === 4) {
      const n = exp.$get_float(v);
      return Number.isFinite(n) ? String(n) : null;
    }
    if (tag === 5) {
      const name = getSymName(v);
      if (name.length === 0 || /[\s()[\]";]/.test(name)) return null;
      return name;
    }
    if (tag === 6) {
      const s = exp.$get_str(v);
      if (s.includes('"')) return null;
      return `"${s}"`;
    }
    if (tag === 7) {
      const parts: string[] = [];
      let cur = v;
      while (exp.$tag(cur) === 7) {
        const part = klValToSource(exp.$cons_hd(cur));
        if (part === null) return null;
        parts.push(part);
        cur = exp.$cons_tl(cur);
      }
      if (exp.$tag(cur) !== 0) return null; // improper list
      return `(${parts.join(' ')})`;
    }
    return null;
  }

  const DIRECT_KERNEL_LINK_SAFE = new Set<string>([
    'shen.pvar?', 'shen.lazyderef', 'shen.bindv', 'shen.unwind',
    'shen.gc', 'shen.decrement-ticket', 'shen.newpv', 'shen.ticket-number',
    'shen.nextticket', 'shen.make-prolog-variable', 'shen.unlocked?',
  ]);
  const pendingWasmBatch = new Set<string>();
  const batchDependents = new Map<string, Set<string>>();

  // Tiny Shen 43.7 Prolog runtime helpers (~20 one-line defuns from prolog.kl).
  // Bundled into dynamic WasmGC batches that use Prolog so unification/binding/deref
  // run 100% in-module with zero Wasm<->JS crossings and full L2 inlining.
  const PROLOG_HELPER_DEFS: ReadonlyArray<[string, string]> = [
    ['shen.unlocked?', '(defun shen.unlocked? (V1901) (<-address V1901 1))'],
    ['shen.pvar?', '(defun shen.pvar? (V2109) (and (absvector? V2109) (= (trap-error (<-address V2109 0) (lambda Z2110 shen.not-pvar)) shen.pvar)))'],
    ['shen.lazyderef', '(defun shen.lazyderef (V2111 V2112) (if (shen.pvar? V2111) (let W2113 (<-address V2112 (<-address V2111 1)) (if (= W2113 shen.-null-) V2111 (shen.lazyderef W2113 V2112))) V2111))'],
    ['shen.deref', '(defun shen.deref (V2114 V2115) (cond ((cons? V2114) (cons (shen.deref (hd V2114) V2115) (shen.deref (tl V2114) V2115))) (true (if (shen.pvar? V2114) (let W2116 (<-address V2115 (<-address V2114 1)) (if (= W2116 shen.-null-) V2114 (shen.deref W2116 V2115))) V2114))))'],
    ['shen.bind!', '(defun shen.bind! (V2117 V2118 V2119 V2120) (let W2121 (shen.bindv V2117 V2118 V2119) (let W2122 (thaw V2120) (if (= W2122 false) (shen.unwind V2117 V2119 W2122) W2122))))'],
    ['shen.bindv', '(defun shen.bindv (V2123 V2124 V2125) (address-> V2125 (<-address V2123 1) V2124))'],
    ['shen.unwind', '(defun shen.unwind (V2126 V2127 V2128) (do (address-> V2127 (<-address V2126 1) shen.-null-) V2128))'],
    ['shen.gc', '(defun shen.gc (V2140 V2141) (if (= V2141 false) (let W2142 (shen.ticket-number V2140) (do (shen.decrement-ticket W2142 V2140) V2141)) V2141))'],
    ['shen.decrement-ticket', '(defun shen.decrement-ticket (V2143 V2144) (address-> V2144 1 (- V2143 1)))'],
    ['shen.newpv', '(defun shen.newpv (V2145) (let W2146 (shen.ticket-number V2145) (let W2147 (shen.make-prolog-variable W2146) (let W2148 (shen.nextticket V2145 W2146) W2147))))'],
    ['shen.ticket-number', '(defun shen.ticket-number (V2149) (<-address V2149 1))'],
    ['shen.nextticket', '(defun shen.nextticket (V2150 V2151) (let W2152 (address-> V2150 V2151 shen.-null-) (address-> W2152 1 (+ V2151 1))))'],
    ['shen.make-prolog-variable', '(defun shen.make-prolog-variable (V2153) (address-> (address-> (absvector 2) 0 shen.pvar) 1 V2153))'],
    ['shen.incinfs', '(defun shen.incinfs () (set shen.*infs* (+ 1 (value shen.*infs*))))'],
    ['shen.occurs-check?', '(defun shen.occurs-check? (V2191 V2192) (cond ((= V2191 V2192) true) ((cons? V2192) (or (shen.occurs-check? V2191 (hd V2192)) (shen.occurs-check? V2191 (tl V2192)))) (true false)))'],
    ['shen.lzy=!', '(defun shen.lzy=! (V2167 V2168 V2169 V2170) (cond ((= V2167 V2168) (thaw V2170)) ((and (shen.pvar? V2167) (not (shen.occurs-check? V2167 (shen.deref V2168 V2169)))) (shen.bind! V2167 V2168 V2169 V2170)) ((and (shen.pvar? V2168) (not (shen.occurs-check? V2168 (shen.deref V2167 V2169)))) (shen.bind! V2168 V2167 V2169 V2170)) ((and (cons? V2167) (cons? V2168)) (shen.lzy=! (shen.lazyderef (hd V2167) V2169) (shen.lazyderef (hd V2168) V2169) V2169 (freeze (shen.lzy=! (shen.lazyderef (tl V2167) V2169) (shen.lazyderef (tl V2168) V2169) V2169 V2170)))) (true false)))'],
    ['shen.lzy=', '(defun shen.lzy= (V2182 V2183 V2184 V2185) (cond ((= V2182 V2183) (thaw V2185)) ((shen.pvar? V2182) (shen.bind! V2182 V2183 V2184 V2185)) ((shen.pvar? V2183) (shen.bind! V2183 V2182 V2184 V2185)) ((and (cons? V2182) (cons? V2183)) (shen.lzy= (shen.lazyderef (hd V2182) V2184) (shen.lazyderef (hd V2183) V2184) V2184 (freeze (shen.lzy= (shen.lazyderef (tl V2182) V2184) (shen.lazyderef (tl V2183) V2184) V2184 V2185)))) (true false)))'],
    ['return', '(defun return (V2204 V2205 V2206 V2207 V2208) (shen.deref V2204 V2205))'],
    ['when', '(defun when (V2215 V2216 V2217 V2218 V2219) (if V2215 (thaw V2219) false))'],
    ['is', '(defun is (V2220 V2221 V2222 V2223 V2224 V2225) (shen.lzy= (shen.lazyderef V2220 V2222) (shen.lazyderef V2221 V2222) V2222 V2225))'],
    ['is!', '(defun is! (V2226 V2227 V2228 V2229 V2230 V2231) (shen.lzy=! (shen.lazyderef V2226 V2228) (shen.lazyderef V2227 V2228) V2228 V2231))'],
    ['bind', '(defun bind (V2236 V2237 V2238 V2239 V2240 V2241) (shen.bind! V2236 V2237 V2238 V2241))'],
    ['var?', '(defun var? (V2242 V2243 V2244 V2245 V2246) (if (shen.pvar? (shen.lazyderef V2242 V2243)) (thaw V2246) false))'],
  ];

  function instantiateDynWasmBatch(
    entries: Array<{ fnName: string; def: DynDefun; source: string }>
  ): boolean {
    if (entries.length === 0) return false;
    let klSource = entries.map((e) => e.source).join('\n');
    if (klSource.includes('shen.lazyderef') || klSource.includes('shen.newpv') || klSource.includes('shen.bind!')) {
      const entryNames = new Set(entries.map((e) => e.fnName));
      const extras = PROLOG_HELPER_DEFS
        .filter(([name]) => !entryNames.has(name) && !dynamicFns.has(name))
        .map(([, src]) => src);
      if (extras.length > 0) klSource = `${extras.join('\n')}\n${klSource}`;
    }
    let dynBinary: Uint8Array;
    let dynSymbols: string[];
    let dynStrings: string[];
    let dynExternalFns: Record<string, number>;

    const selfHostedCompile = exp['fn:wasmgc.compile-dyn-kl'];
    if (typeof selfHostedCompile === 'function') {
      try {
        const tuple = runWithDrive(() =>
          (selfHostedCompile as (src: WasmVal) => WasmVal)(exp.$make_str(klSource))
        );
        const bbVal = exp.$cons_hd(tuple);
        const rest1 = exp.$cons_tl(tuple);
        const symsList = exp.$cons_hd(rest1);
        const rest2 = exp.$cons_tl(rest1);
        const strsList = exp.$cons_hd(rest2);
        const extList = exp.$cons_hd(exp.$cons_tl(rest2));

        const len = Math.trunc(exp.$get_float(exp.$vec_get(bbVal, 1)));
        const dataVec = exp.$vec_get(bbVal, 2);
        dynBinary = new Uint8Array(len);
        for (let i = 0; i < len; i++) {
          dynBinary[i] = exp.$get_float(exp.$vec_get(dataVec, i)) & 0xff;
        }

        dynSymbols = [];
        for (let cur = symsList; exp.$tag(cur) === 7; cur = exp.$cons_tl(cur)) {
          dynSymbols.push(exp.$get_str(exp.$cons_hd(cur)));
        }

        dynStrings = [];
        for (let cur = strsList; exp.$tag(cur) === 7; cur = exp.$cons_tl(cur)) {
          dynStrings.push(exp.$get_str(exp.$cons_hd(cur)));
        }

        dynExternalFns = {};
        for (let cur = extList; exp.$tag(cur) === 7; cur = exp.$cons_tl(cur)) {
          const pair = exp.$cons_hd(cur);
          const name = exp.$get_str(exp.$cons_hd(pair));
          const arity = Math.trunc(exp.$get_float(exp.$cons_hd(exp.$cons_tl(pair))));
          dynExternalFns[name] = arity;
        }
      } catch {
        return false;
      }
    } else {
      const res = compileKLambdaToWasmGC(klSource, {
        optLevel: 'O2',
        deepCalls: true,
        dynamicModule: true,
        resolveSymId: (name: string) => exp.$get_sym_id(internSymbol(name)),
      });
      if (!res.ok || !res.artifact || !res.artifact.valid) return false;
      dynBinary = res.artifact.binary;
      dynSymbols = res.artifact.symbols;
      dynStrings = res.artifact.strings;
      dynExternalFns = res.artifact.externalFns;
    }

    const dynStrCache: Array<WasmVal | undefined> = new Array(dynStrings.length);
    const dynKernelImports: Record<string, (...args: WasmVal[]) => WasmVal> = {};
    const linkedDynDeps: string[] = [];
    for (const [extName, extArity] of Object.entries(dynExternalFns)) {
      const extDyn = dynamicFns.get(extName);
      if (extDyn && extDyn.wasmFn && extDyn.params.length === extArity) {
        dynKernelImports[extName] = extDyn.wasmFn;
        linkedDynDeps.push(extName);
        continue;
      }
      if (DIRECT_KERNEL_LINK_SAFE.has(extName) && !extDyn) {
        const kfn = exp[`fn:${extName}`];
        if (typeof kfn === 'function' && (kfn as (...a: WasmVal[]) => WasmVal).length === extArity) {
          dynKernelImports[extName] = kfn as (...a: WasmVal[]) => WasmVal;
          continue;
        }
      }
      dynKernelImports[extName] = (...args: WasmVal[]) => {
        const dyn = dynamicFns.get(extName);
        if (dyn) return invokeDynamicDefun(dyn, args);
        const kfn = exp[`fn:${extName}`];
        if (typeof kfn === 'function') {
          const fn = kfn as (...a: WasmVal[]) => WasmVal;
          const arity = fn.length;
          if (args.length === arity) return runWithDrive(() => fn(...args));
          const invokeCompiled = (curArgs: WasmVal[]): WasmVal => {
            if (curArgs.length < arity) {
              return makeEvalClosure((nextArg: WasmVal) => invokeCompiled([...curArgs, nextArg]));
            }
            let r = runWithDrive(() => fn(...curArgs.slice(0, arity)));
            for (let i = arity; i < curArgs.length; i++) r = applyCallable(r, curArgs[i]);
            return r;
          };
          return invokeCompiled(args);
        }
        raiseShenError(`undefined function: ${extName}`);
      };
    }
    const dynImports = {
      host: {
        ...hostImports.host,
        const_str: (idx: number) => {
          if (dynStrCache[idx] === undefined) {
            dynStrCache[idx] = exp.$make_str(dynStrings[idx] ?? '');
          }
          return dynStrCache[idx];
        },
      },
      ...(Object.keys(dynKernelImports).length > 0 ? { kernel: dynKernelImports } : {}),
    };
    try {
      const dynMod = new WebAssembly.Module(dynBinary as BufferSource);
      const dynInst = new WebAssembly.Instance(dynMod, dynImports as WebAssembly.Imports);
      const dynExp = dynInst.exports as unknown as BridgeExports & {
        $init_singletons?: (nil: WasmVal, t: WasmVal, f: WasmVal, syms: WasmVal, symVals: WasmVal) => void;
      };
      if (typeof dynExp.$init_singletons === 'function') {
        const symsVec = exp.$make_vec(dynSymbols.length);
        for (let i = 0; i < dynSymbols.length; i++) {
          exp.$vec_set(symsVec, i, internSymbol(dynSymbols[i]));
        }
        dynExp.$init_singletons(exp.$get_nil(), exp.$get_bool(1), exp.$get_bool(0), symsVec, getSharedSymVals());
      }
      for (const { fnName, def } of entries) {
        const exportedFn = dynExp[`fn:${fnName}`];
        if (typeof exportedFn === 'function') {
          const wasmFn = exportedFn as (...args: WasmVal[]) => WasmVal;
          def.wasmFn = wasmFn;
          def.compiled = (...args: WasmVal[]) => {
            const saved = dynExp.$drive_enter();
            try {
              return dynExp.$drive_exit(wasmFn(...args), saved);
            } catch (e) {
              dynExp.$drive_abort(saved);
              throw e;
            }
          };
        }
      }
      for (const extName of linkedDynDeps) {
        let deps = batchDependents.get(extName);
        if (!deps) {
          deps = new Set<string>();
          batchDependents.set(extName, deps);
        }
        for (const { fnName } of entries) {
          deps.add(fnName);
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  function compilePendingWasmBatch(): void {
    const names = Array.from(pendingWasmBatch);
    pendingWasmBatch.clear();
    const serializable: Array<{ fnName: string; def: DynDefun; source: string }> = [];
    const fallback: Array<{ fnName: string; def: DynDefun }> = [];
    for (const fnName of names) {
      const def = dynamicFns.get(fnName);
      if (!def || def.compiled) continue;
      if (fnName.length === 0 || /[\s()[\]";]/.test(fnName) || def.params.some((p) => p.length === 0 || /[\s()[\]";]/.test(p))) {
        fallback.push({ fnName, def });
        continue;
      }
      const bodySrc = klValToSource(def.body);
      if (bodySrc === null) {
        fallback.push({ fnName, def });
        continue;
      }
      serializable.push({ fnName, def, source: `(defun ${fnName} (${def.params.join(' ')}) ${bodySrc})` });
    }
    if (serializable.length > 0 && !instantiateDynWasmBatch(serializable)) {
      for (const item of serializable) {
        if (!instantiateDynWasmBatch([item])) {
          item.def.compiled = compileDynDefun(item.fnName, item.def.params, item.def.ast);
        }
      }
    }
    for (const { fnName, def } of fallback) {
      def.compiled = compileDynDefun(fnName, def.params, def.ast);
    }
  }

  function compileDynDefun(fnName: string, params: string[], ast: DynAst): ((...args: WasmVal[]) => WasmVal) | undefined {
    const lits: WasmVal[] = [];
    const addLit = (v: WasmVal): string => {
      const idx = lits.length;
      lits.push(v);
      return `lits[${idx}]`;
    };
    const kFns: Array<(...a: WasmVal[]) => WasmVal> = [];
    const addKFn = (fn: (...a: WasmVal[]) => WasmVal): string => {
      const idx = kFns.length;
      kFns.push(fn);
      return `kf[${idx}]`;
    };
    let nextVar = 0;
    const fresh = (p: string) => `${p}${nextVar++}`;

    // Check if AST has any 'raw' nodes; if so, fall back to evalDynAst
    const hasRaw = (a: DynAst): boolean => {
      switch (a.k) {
        case 'raw': return true;
        case 'lit': case 'var': return false;
        case 'if': return hasRaw(a.c) || hasRaw(a.t) || hasRaw(a.e);
        case 'cond': return a.clauses.some(([c, b]) => hasRaw(c) || hasRaw(b));
        case 'let': return hasRaw(a.i) || hasRaw(a.b);
        case 'lam': return hasRaw(a.b);
        case 'frz': return hasRaw(a.b);
        case 'and': case 'or': case 'do': return hasRaw(a.a) || hasRaw(a.b);
        case 'call': return a.args.some(hasRaw);
      }
    };
    if (hasRaw(ast)) return undefined;

    const paramVars = params.map((_, i) => `p${i}`);
    const initScope = new Map<string, string>();
    params.forEach((p, i) => initScope.set(p, paramVars[i]));

    const emitExpr = (a: DynAst, scope: Map<string, string>): string => {
      switch (a.k) {
        case 'lit': return addLit(a.v);
        case 'var': {
          const v = scope.get(a.n);
          return v !== undefined ? v : addLit(internSymbol(a.n));
        }
        case 'if':
          return `(rt.bool(${emitExpr(a.c, scope)},"if")?${emitExpr(a.t, scope)}:${emitExpr(a.e, scope)})`;
        case 'cond': {
          let expr = `rt.err("cond: no matching clause")`;
          for (let i = a.clauses.length - 1; i >= 0; i--) {
            const [c, b] = a.clauses[i];
            expr = `(rt.bool(${emitExpr(c, scope)},"cond")?${emitExpr(b, scope)}:${expr})`;
          }
          return expr;
        }
        case 'let': {
          const vn = fresh('v');
          const next = new Map(scope);
          next.set(a.n, vn);
          return `((${vn})=>${emitExpr(a.b, next)})(${emitExpr(a.i, scope)})`;
        }
        case 'lam': {
          const vn = fresh('a');
          const next = new Map(scope);
          next.set(a.p, vn);
          return `rt.mkClos((${vn})=>${emitExpr(a.b, next)})`;
        }
        case 'frz':
          return `rt.mkClos(()=>${emitExpr(a.b, scope)})`;
        case 'and':
          return `(rt.bool(${emitExpr(a.a, scope)},"and")?${emitExpr(a.b, scope)}:rt.f)`;
        case 'or':
          return `(rt.bool(${emitExpr(a.a, scope)},"or")?rt.t:${emitExpr(a.b, scope)})`;
        case 'do':
          return `(${emitExpr(a.a, scope)},${emitExpr(a.b, scope)})`;
        case 'call': {
          const op = a.op;
          const args = a.args.map((x) => emitExpr(x, scope));
          if (scope.has(op)) {
            let acc = scope.get(op)!;
            for (const arg of args) acc = `rt.app(${acc},${arg})`;
            return acc;
          }
          if (op === 'cons' && args.length === 2) return `rt.cons(${args[0]},${args[1]})`;
          if (op === 'hd' && args.length === 1) return `rt.hd(${args[0]})`;
          if (op === 'tl' && args.length === 1) return `rt.tl(${args[0]})`;
          if (op === 'cons?' && args.length === 1) return `(rt.tag(${args[0]})===7?rt.t:rt.f)`;
          if (op === '=' && args.length === 2) return `(rt.eq(${args[0]},${args[1]})?rt.t:rt.f)`;
          if (op === 'thaw' && args.length === 1) return `rt.app(${args[0]},rt.nil)`;
          if (op === '+' && args.length === 2) return `rt.mkF(rt.num(${args[0]})+rt.num(${args[1]}))`;
          if (op === '-' && args.length === 2) return `rt.mkF(rt.num(${args[0]})-rt.num(${args[1]}))`;
          if (op === '*' && args.length === 2) return `rt.mkF(rt.num(${args[0]})*rt.num(${args[1]}))`;
          if (op === '<' && args.length === 2) return `(rt.num(${args[0]})<rt.num(${args[1]})?rt.t:rt.f)`;
          if (op === '>' && args.length === 2) return `(rt.num(${args[0]})>rt.num(${args[1]})?rt.t:rt.f)`;
          if (op === '<=' && args.length === 2) return `(rt.num(${args[0]})<=rt.num(${args[1]})?rt.t:rt.f)`;
          if (op === '>=' && args.length === 2) return `(rt.num(${args[0]})>=rt.num(${args[1]})?rt.t:rt.f)`;
          if (op === '<-address' && args.length === 2) return `rt.vget(${args[0]},rt.num(${args[1]})|0)`;
          if (op === 'address->' && args.length === 3) return `rt.vset(${args[0]},rt.num(${args[1]})|0,${args[2]})`;
          if (op === 'absvector' && args.length === 1) return `rt.mkV(rt.num(${args[0]})|0)`;
          if (op === 'absvector?' && args.length === 1) return `(rt.tag(${args[0]})===8?rt.t:rt.f)`;
          if (op === 'value' && args.length === 1) return `rt.val(${args[0]})`;
          if (op === 'set' && args.length === 2) return `rt.set(${args[0]},${args[1]})`;
          // Direct exact-arity call to a compiled WasmGC kernel function (when not dynamically overridden)
          const compiledKernel = exp[`fn:${op}`];
          if (typeof compiledKernel === 'function' && !dynamicFns.has(op) && args.length === compiledKernel.length) {
            const kref = addKFn(compiledKernel as (...a: WasmVal[]) => WasmVal);
            return `rt.drv(()=>${kref}(${args.join(',')}))`;
          }
          return `rt.call(${JSON.stringify(op)},[${args.join(',')}])`;
        }
        default:
          return 'rt.nil';
      }
    };

    // Emit tail-position code so self-recursive tail calls become a `while(true)` loop!
    const emitTail = (a: DynAst, scope: Map<string, string>): string => {
      if (a.k === 'if') {
        return `if(rt.bool(${emitExpr(a.c, scope)},"if")){${emitTail(a.t, scope)}}else{${emitTail(a.e, scope)}}`;
      }
      if (a.k === 'cond') {
        let s = '';
        for (let i = 0; i < a.clauses.length; i++) {
          const [c, b] = a.clauses[i];
          s += `${i === 0 ? 'if' : 'else if'}(rt.bool(${emitExpr(c, scope)},"cond")){${emitTail(b, scope)}}`;
        }
        s += `else{rt.err("cond: no matching clause");}`;
        return s;
      }
      if (a.k === 'let') {
        const vn = fresh('v');
        const next = new Map(scope);
        next.set(a.n, vn);
        return `{const ${vn}=${emitExpr(a.i, scope)};${emitTail(a.b, next)}}`;
      }
      if (a.k === 'do') {
        return `${emitExpr(a.a, scope)};${emitTail(a.b, scope)}`;
      }
      if (a.k === 'call' && a.op === fnName && a.args.length === params.length && !scope.has(fnName)) {
        const temps = a.args.map((x) => emitExpr(x, scope));
        const tvs = temps.map(() => fresh('t'));
        let s = tvs.map((tv, i) => `const ${tv}=${temps[i]};`).join('');
        s += paramVars.map((pv, i) => `${pv}=${tvs[i]};`).join('');
        s += 'continue;';
        return s;
      }
      if (a.k === 'call' && !scope.has(a.op) && !['cons', 'hd', 'tl', 'cons?', '=', 'thaw', '+', '-', '*', '<', '>', '<=', '>=', '<-address', 'address->', 'absvector', 'absvector?', 'value', 'set'].includes(a.op)) {
        const args = a.args.map((x) => emitExpr(x, scope));
        return `return rt.tailCall(${JSON.stringify(a.op)},[${args.join(',')}]);`;
      }
      return `return ${emitExpr(a, scope)};`;
    };

    try {
      const bodyCode = `while(true){${emitTail(ast, initScope)}}`;
      const factory = new Function('rt', 'lits', 'kf', `return function(${paramVars.join(',')}){${bodyCode}};`);
      const rt = {
        tag: exp.$tag,
        bool: (v: WasmVal, op: string) => requireBool(v, op),
        t: exp.$get_bool(1),
        f: exp.$get_bool(0),
        nil: exp.$get_nil(),
        cons: exp.$make_cons,
        hd: exp.$cons_hd,
        tl: exp.$cons_tl,
        eq: wasmEq,
        mkF: exp.$make_float,
        num: (v: WasmVal) => requireNum(v, 'op'),
        vget: exp.$vec_get,
        vset: (v: WasmVal, i: number, x: WasmVal) => { exp.$vec_set(v, i, x); return v; },
        mkV: exp.$make_vec,
        mkClos: makeEvalClosure,
        app: applyCallable,
        drv: runWithDrive,
        val: (sym: WasmVal) => getGlobalFast(sym),
        set: (sym: WasmVal, v: WasmVal) => setGlobalFast(sym, v),
        err: raiseShenError,
        tailCall: (op: string, args: WasmVal[]): WasmVal => {
          const dynFn = dynamicFns.get(op);
          if (dynFn && args.length === dynFn.params.length) {
            return { __tail: true, fn: dynFn, args } as unknown as WasmVal;
          }
          return rt.call(op, args);
        },
        call: (op: string, args: WasmVal[]): WasmVal => {
          const dynFn = dynamicFns.get(op);
          if (dynFn) return invokeDynamicDefun(dynFn, args);
          const compiledFn = exp[`fn:${op}`];
          if (typeof compiledFn === 'function') {
            const fn = compiledFn as (...a: WasmVal[]) => WasmVal;
            if (args.length === fn.length) return runWithDrive(() => fn(...args));
            const inv = (a: WasmVal[]): WasmVal => {
              if (a.length < fn.length) return makeEvalClosure((x: WasmVal) => inv([...a, x]));
              let r = runWithDrive(() => fn(...a.slice(0, fn.length)));
              for (let i = fn.length; i < a.length; i++) r = applyCallable(r, a[i]);
              return r;
            };
            return inv(args);
          }
          if (op === 'value') return getGlobalFast(args[0]);
          if (op === 'set') return setGlobalFast(args[0], args[1]);
          let fallbackList = exp.$get_nil();
          for (let i = args.length - 1; i >= 0; i--) fallbackList = exp.$make_cons(args[i], fallbackList);
          fallbackList = exp.$make_cons(internSymbol(op), fallbackList);
          return evalKlValue(fallbackList, new Map());
        },
      };
      return factory(rt, lits, kFns) as (...args: WasmVal[]) => WasmVal;
    } catch {
      return undefined;
    }
  }

  function extractDynAst(node: WasmVal): DynAst {
    const tag = exp.$tag(node);
    if (tag === 5) return { k: 'var', n: getSymName(node) };
    if (tag !== 7) return { k: 'lit', v: node };
    const list = listToArray(node);
    if (list.length === 0) return { k: 'lit', v: exp.$get_nil() };
    const head = list[0];
    if (exp.$tag(head) !== 5) return { k: 'raw', node };
    const op = getSymName(head);
    if (op === 'if' && list.length === 4) {
      return { k: 'if', c: extractDynAst(list[1]), t: extractDynAst(list[2]), e: extractDynAst(list[3]) };
    }
    if (op === 'let' && list.length === 4 && exp.$tag(list[1]) === 5) {
      return { k: 'let', n: getSymName(list[1]), i: extractDynAst(list[2]), b: extractDynAst(list[3]) };
    }
    if (op === 'lambda' && list.length === 3 && exp.$tag(list[1]) === 5) {
      return { k: 'lam', p: getSymName(list[1]), b: extractDynAst(list[2]) };
    }
    if (op === 'freeze' && list.length === 2) {
      return { k: 'frz', b: extractDynAst(list[1]) };
    }
    if (op === 'and' && list.length === 3) {
      return { k: 'and', a: extractDynAst(list[1]), b: extractDynAst(list[2]) };
    }
    if (op === 'or' && list.length === 3) {
      return { k: 'or', a: extractDynAst(list[1]), b: extractDynAst(list[2]) };
    }
    if (op === 'do' && list.length === 3) {
      return { k: 'do', a: extractDynAst(list[1]), b: extractDynAst(list[2]) };
    }
    if (op === 'cond') {
      const clauses: Array<[DynAst, DynAst]> = [];
      for (let i = 1; i < list.length; i++) {
        const cl = listToArray(list[i]);
        if (cl.length >= 2) clauses.push([extractDynAst(cl[0]), extractDynAst(cl[1])]);
      }
      return { k: 'cond', clauses };
    }
    if (op === 'trap-error' || op === 'defun') {
      return { k: 'raw', node };
    }
    const args: DynAst[] = new Array(list.length - 1);
    for (let i = 1; i < list.length; i++) args[i - 1] = extractDynAst(list[i]);
    return { k: 'call', op, args };
  }

  function evalDynAst(initAst: DynAst, initEnv: Record<string, WasmVal>): WasmVal {
    let ast = initAst;
    let env = initEnv;
    while (true) {
      switch (ast.k) {
        case 'lit':
          return ast.v;
        case 'var':
          return Object.prototype.hasOwnProperty.call(env, ast.n) ? env[ast.n] : internSymbol(ast.n);
        case 'raw': {
          const m = new Map<string, WasmVal>();
          for (const k in env) m.set(k, env[k]);
          return evalKlValue(ast.node, m);
        }
        case 'if': {
          const c = evalDynAst(ast.c, env);
          ast = requireBool(c, 'if') ? ast.t : ast.e;
          continue;
        }
        case 'cond': {
          let matched = false;
          for (let i = 0; i < ast.clauses.length; i++) {
            const [test, body] = ast.clauses[i];
            if (requireBool(evalDynAst(test, env), 'cond')) {
              ast = body;
              matched = true;
              break;
            }
          }
          if (matched) continue;
          raiseShenError('cond: no matching clause');
        }
        case 'let': {
          const v = evalDynAst(ast.i, env);
          const next = Object.assign(Object.create(null), env);
          next[ast.n] = v;
          env = next;
          ast = ast.b;
          continue;
        }
        case 'lam': {
          const captured = env;
          const param = ast.p;
          const body = ast.b;
          return makeEvalClosure((arg: WasmVal) => {
            const next = Object.assign(Object.create(null), captured);
            next[param] = arg;
            return evalDynAst(body, next);
          });
        }
        case 'frz': {
          const captured = env;
          const body = ast.b;
          return makeEvalClosure(() => evalDynAst(body, captured));
        }
        case 'and': {
          const a = evalDynAst(ast.a, env);
          if (!requireBool(a, 'and')) return exp.$get_bool(0);
          ast = ast.b;
          continue;
        }
        case 'or': {
          const a = evalDynAst(ast.a, env);
          if (requireBool(a, 'or')) return exp.$get_bool(1);
          ast = ast.b;
          continue;
        }
        case 'do': {
          evalDynAst(ast.a, env);
          ast = ast.b;
          continue;
        }
        case 'call': {
          const op = ast.op;
          const rawArgs = ast.args;
          const n = rawArgs.length;
          const evalArgs: WasmVal[] = new Array(n);
          for (let i = 0; i < n; i++) evalArgs[i] = evalDynAst(rawArgs[i], env);

          // Fast path: dynamic defun (TCO on exact arity)
          const dynFn = dynamicFns.get(op);
          if (dynFn) {
            if (n === dynFn.params.length) {
              const next: Record<string, WasmVal> = Object.create(null);
              for (let i = 0; i < n; i++) next[dynFn.params[i]] = evalArgs[i];
              env = next;
              ast = dynFn.ast;
              continue;
            }
            return invokeDynamicDefun(dynFn, evalArgs);
          }

          // Fast path: compiled WasmGC kernel function
          const compiledFn = exp[`fn:${op}`];
          if (typeof compiledFn === 'function') {
            const fn = compiledFn as (...args: WasmVal[]) => WasmVal;
            const arity = fn.length;
            if (n === arity) {
              return runWithDrive(() => fn(...evalArgs));
            }
            const invokeCompiled = (args: WasmVal[]): WasmVal => {
              if (args.length < arity) {
                return makeEvalClosure((nextArg: WasmVal) => invokeCompiled([...args, nextArg]));
              }
              let res = runWithDrive(() => fn(...args.slice(0, arity)));
              for (let i = arity; i < args.length; i++) res = applyCallable(res, args[i]);
              return res;
            };
            return invokeCompiled(evalArgs);
          }

          // Lexical closure variable
          if (Object.prototype.hasOwnProperty.call(env, op)) {
            let acc: WasmVal = env[op];
            for (let i = 0; i < n; i++) acc = applyCallable(acc, evalArgs[i]);
            return acc;
          }

          // Hot KLambda primitives
          if (op === 'cons') return exp.$make_cons(evalArgs[0], evalArgs[1]);
          if (op === 'hd') return exp.$cons_hd(evalArgs[0]);
          if (op === 'tl') return exp.$cons_tl(evalArgs[0]);
          if (op === 'cons?') return exp.$get_bool(exp.$tag(evalArgs[0]) === 7 ? 1 : 0);
          if (op === '=') return exp.$get_bool(wasmEq(evalArgs[0], evalArgs[1]) ? 1 : 0);
          if (op === '+') return exp.$make_float(requireNum(evalArgs[0], '+') + requireNum(evalArgs[1], '+'));
          if (op === '-') return exp.$make_float(requireNum(evalArgs[0], '-') - requireNum(evalArgs[1], '-'));
          if (op === '*') return exp.$make_float(requireNum(evalArgs[0], '*') * requireNum(evalArgs[1], '*'));
          if (op === '<') return exp.$get_bool(requireNum(evalArgs[0], '<') < requireNum(evalArgs[1], '<') ? 1 : 0);
          if (op === '>') return exp.$get_bool(requireNum(evalArgs[0], '>') > requireNum(evalArgs[1], '>') ? 1 : 0);
          if (op === '<=') return exp.$get_bool(requireNum(evalArgs[0], '<=') <= requireNum(evalArgs[1], '<=') ? 1 : 0);
          if (op === '>=') return exp.$get_bool(requireNum(evalArgs[0], '>=') >= requireNum(evalArgs[1], '>=') ? 1 : 0);
          if (op === 'thaw') return applyCallable(evalArgs[0], exp.$get_nil());
          if (op === 'value') return getGlobalFast(evalArgs[0]);
          if (op === 'set') return setGlobalFast(evalArgs[0], evalArgs[1]);
          if (op === '<-address') return exp.$vec_get(evalArgs[0], Math.trunc(requireNum(evalArgs[1], '<-address')));
          if (op === 'address->') {
            exp.$vec_set(evalArgs[0], Math.trunc(requireNum(evalArgs[1], 'address->')), evalArgs[2]);
            return evalArgs[0];
          }
          if (op === 'absvector') return exp.$make_vec(Math.trunc(requireNum(evalArgs[0], 'absvector')));
          if (op === 'absvector?') return exp.$get_bool(exp.$tag(evalArgs[0]) === 8 ? 1 : 0);

          // Fallback to full evalKlValue for uncommon primitives
          let fallbackList = exp.$get_nil();
          for (let i = n - 1; i >= 0; i--) fallbackList = exp.$make_cons(evalArgs[i], fallbackList);
          fallbackList = exp.$make_cons(internSymbol(op), fallbackList);
          return evalKlValue(fallbackList, new Map());
        }
      }
    }
  }

  const dynamicFns = new Map<string, DynDefun>();
  const dynFnById: Array<DynDefun> = [];
  const dynSlotByName = new Map<string, number>();
  artifact.redefinableFnNames.forEach((name, slot) => {
    dynSlotByName.set(name, slot);
  });

  function runWithDrive(fn: () => WasmVal): WasmVal {
    if (!artifact.deepCalls) return fn();
    const saved = exp.$drive_enter();
    try {
      const res = fn();
      return exp.$drive_exit(res, saved);
    } catch (e) {
      exp.$drive_abort(saved);
      throw e;
    }
  }

  const evalClosureDirect = new WeakMap<object, (arg: WasmVal) => WasmVal>();

  function makeEvalClosure(fn: (arg: WasmVal) => WasmVal): WasmVal {
    const id = evalClosures.length;
    evalClosures.push(fn);
    const ref = exp.$make_eval_closure(id);
    if (ref && typeof ref === 'object') evalClosureDirect.set(ref, fn);
    return ref;
  }

  function applyCallable(callee: WasmVal, arg: WasmVal): WasmVal {
    if (callee && typeof callee === 'object') {
      const direct = evalClosureDirect.get(callee);
      if (direct) return direct(arg);
    }
    return runWithDrive(() => exp.apply1(callee, arg));
  }

  function invokeDynamicDefun(def: DynDefun, args: WasmVal[]): WasmVal {
    if (args.length < def.params.length) {
      return makeEvalClosure((nextArg: WasmVal) => invokeDynamicDefun(def, [...args, nextArg]));
    }
    let curDef = def;
    let curArgs = args.slice(0, def.params.length);
    const extraArgs = args.slice(def.params.length);
    let res: WasmVal;
    while (true) {
      if (!curDef.compiled && pendingWasmBatch.size > 0) {
        compilePendingWasmBatch();
      }
      if (curDef.compiled) {
        res = curDef.compiled(...curArgs);
      } else {
        const nextEnv: Record<string, WasmVal> = Object.create(null);
        for (let i = 0; i < curDef.params.length; i++) nextEnv[curDef.params[i]] = curArgs[i];
        res = evalDynAst(curDef.ast, nextEnv);
      }
      if (res && typeof res === 'object' && (res as { __tail?: boolean }).__tail) {
        const t = res as { fn: DynDefun; args: WasmVal[] };
        curDef = t.fn;
        curArgs = t.args;
        continue;
      }
      break;
    }
    for (let i = 0; i < extraArgs.length; i++) {
      res = applyCallable(res, extraArgs[i]);
    }
    return res;
  }

  function wasmEq(a: WasmVal, b: WasmVal): boolean {
    const ta = exp.$tag(a);
    const tb = exp.$tag(b);
    if ((ta === 3 || ta === 4) && (tb === 3 || tb === 4)) {
      return exp.$get_float(a) === exp.$get_float(b);
    }
    if (ta !== tb) return false;
    switch (ta) {
      case 0: return true;
      case 1: case 2: return true;
      case 5: return exp.$get_sym_id(a) === exp.$get_sym_id(b);
      case 6: return exp.$get_str(a) === exp.$get_str(b);
      case 7: return wasmEq(exp.$cons_hd(a), exp.$cons_hd(b)) && wasmEq(exp.$cons_tl(a), exp.$cons_tl(b));
      case 8: {
        const len = exp.$vec_len(a);
        if (len !== exp.$vec_len(b)) return false;
        for (let i = 0; i < len; i++) {
          if (!wasmEq(exp.$vec_get(a, i), exp.$vec_get(b, i))) return false;
        }
        return true;
      }
      default: return a === b;
    }
  }

  function requireBool(v: WasmVal, op: string): boolean {
    const t = exp.$tag(v);
    if (t === 1) return true;
    if (t === 2) return false;
    raiseShenError(`${op}: expected boolean, got ${formatValue(v)}`);
  }

  function requireNum(v: WasmVal, op: string): number {
    const t = exp.$tag(v);
    if (t !== 3 && t !== 4) raiseShenError(`${op}: expected number, got ${formatValue(v)}`);
    return exp.$get_float(v);
  }

  function requireStr(v: WasmVal, op: string): string {
    if (exp.$tag(v) !== 6) raiseShenError(`${op}: expected string, got ${formatValue(v)}`);
    return exp.$get_str(v);
  }

  function listToArray(node: WasmVal): WasmVal[] {
    const out: WasmVal[] = [];
    let cur = node;
    while (exp.$tag(cur) === 7) {
      out.push(exp.$cons_hd(cur));
      cur = exp.$cons_tl(cur);
    }
    return out;
  }

  function evalKlValue(initNode: WasmVal, initEnv: Map<string, WasmVal>): WasmVal {
    let node = initNode;
    let lexEnv = initEnv;
    while (true) {
    const tag = exp.$tag(node);
    if (tag === 0 || tag === 1 || tag === 2 || tag === 3 || tag === 4 || tag === 6 || tag === 8 || tag === 9 || tag === 10) {
      return node;
    }
    if (tag === 5) {
      const name = getSymName(node);
      if (lexEnv.has(name)) return lexEnv.get(name);
      return node;
    }
    if (tag === 7) {
      const list = listToArray(node);
      if (list.length === 0) return exp.$get_nil();
      const head = list[0];
      if (exp.$tag(head) === 5) {
        const op = getSymName(head);
        if (op === 'defun') {
          const fnName = getSymName(list[1]);
          const params = listToArray(list[2]).map((p) => getSymName(p));
          const ast = extractDynAst(list[3]);
          const def: DynDefun = { params, body: list[3], ast };
          dynamicFns.set(fnName, def);
          pendingWasmBatch.add(fnName);
          const invalidQueue = [fnName];
          const visited = new Set<string>(invalidQueue);
          while (invalidQueue.length > 0) {
            const cur = invalidQueue.pop()!;
            const deps = batchDependents.get(cur);
            if (!deps) continue;
            batchDependents.delete(cur);
            for (const depName of deps) {
              if (visited.has(depName)) continue;
              visited.add(depName);
              const dep = dynamicFns.get(depName);
              if (dep) {
                dep.compiled = undefined;
                dep.wasmFn = undefined;
                pendingWasmBatch.add(depName);
                invalidQueue.push(depName);
              }
            }
          }
          const slot = dynSlotByName.get(fnName);
          if (slot !== undefined) {
            const dynId = dynFnById.length;
            dynFnById.push(def);
            exp.$set_dyn_fn(slot, dynId);
          }
          return internSymbol(fnName);
        }
        if (op === 'lambda') {
          const param = getSymName(list[1]);
          const bodyExpr = list[2];
          const capturedEnv = new Map(lexEnv);
          return makeEvalClosure((arg: WasmVal) => {
            const next = new Map(capturedEnv);
            next.set(param, arg);
            return evalKlValue(bodyExpr, next);
          });
        }
        if (op === 'freeze') {
          const bodyExpr = list[1];
          const capturedEnv = new Map(lexEnv);
          return makeEvalClosure(() => evalKlValue(bodyExpr, new Map(capturedEnv)));
        }
        if (op === 'if') {
          const cond = evalKlValue(list[1], lexEnv);
          node = requireBool(cond, 'if') ? list[2] : list[3];
          continue;
        }
        if (op === 'cond') {
          let matched = false;
          for (let i = 1; i < list.length; i++) {
            const clause = listToArray(list[i]);
            if (clause.length >= 2) {
              const test = evalKlValue(clause[0], lexEnv);
              if (requireBool(test, 'cond')) {
                node = clause[1];
                matched = true;
                break;
              }
            }
          }
          if (matched) continue;
          raiseShenError('cond: no matching clause');
        }
        if (op === 'let') {
          const varName = getSymName(list[1]);
          const val = evalKlValue(list[2], lexEnv);
          const next = new Map(lexEnv);
          next.set(varName, val);
          node = list[3];
          lexEnv = next;
          continue;
        }
        if (op === 'do') {
          evalKlValue(list[1], lexEnv);
          node = list[2];
          continue;
        }
        if (op === 'and') {
          const l = evalKlValue(list[1], lexEnv);
          if (!requireBool(l, 'and')) return exp.$get_bool(0);
          node = list[2];
          continue;
        }
        if (op === 'or') {
          const l = evalKlValue(list[1], lexEnv);
          if (requireBool(l, 'or')) return exp.$get_bool(1);
          node = list[2];
          continue;
        }
        if (op === 'trap-error') {
          try {
            return evalKlValue(list[1], lexEnv);
          } catch (e) {
            const { wasmErr } = extractCaughtWasmErr(e);
            const handler = evalKlValue(list[2], lexEnv);
            return applyCallable(handler, wasmErr);
          }
        }

        const evalArgs = list.slice(1).map((a) => evalKlValue(a, lexEnv));

        // Dynamic eval-kl defuns take precedence over static fallbacks
        const dynFn = dynamicFns.get(op);
        if (dynFn) {
          return invokeDynamicDefun(dynFn, evalArgs);
        }

        // Compiled module defuns take precedence over standalone primitives (with currying & over-application)
        const compiledFn = exp[`fn:${op}`];
        if (typeof compiledFn === 'function') {
          const fn = compiledFn as (...args: WasmVal[]) => WasmVal;
          const arity = fn.length;
          const invokeCompiled = (args: WasmVal[]): WasmVal => {
            if (args.length < arity) {
              return makeEvalClosure((nextArg: WasmVal) => invokeCompiled([...args, nextArg]));
            }
            let res = runWithDrive(() => fn(...args.slice(0, arity)));
            for (let i = arity; i < args.length; i++) {
              res = applyCallable(res, args[i]);
            }
            return res;
          };
          return invokeCompiled(evalArgs);
        }

        if (lexEnv.has(op)) {
          let acc: WasmVal = lexEnv.get(op);
          for (const a of evalArgs) acc = applyCallable(acc, a);
          return acc;
        }

        // Core KLambda primitives
        if (op === '+') return exp.$make_float(requireNum(evalArgs[0], '+') + requireNum(evalArgs[1], '+'));
        if (op === '-') return exp.$make_float(requireNum(evalArgs[0], '-') - requireNum(evalArgs[1], '-'));
        if (op === '*') return exp.$make_float(requireNum(evalArgs[0], '*') * requireNum(evalArgs[1], '*'));
        if (op === '/') {
          const d = requireNum(evalArgs[1], '/');
          if (d === 0) raiseShenError('division by zero');
          return exp.$make_float(requireNum(evalArgs[0], '/') / d);
        }
        if (op === '=') return exp.$get_bool(wasmEq(evalArgs[0], evalArgs[1]) ? 1 : 0);
        if (op === '<') return exp.$get_bool(requireNum(evalArgs[0], '<') < requireNum(evalArgs[1], '<') ? 1 : 0);
        if (op === '>') return exp.$get_bool(requireNum(evalArgs[0], '>') > requireNum(evalArgs[1], '>') ? 1 : 0);
        if (op === '<=') return exp.$get_bool(requireNum(evalArgs[0], '<=') <= requireNum(evalArgs[1], '<=') ? 1 : 0);
        if (op === '>=') return exp.$get_bool(requireNum(evalArgs[0], '>=') >= requireNum(evalArgs[1], '>=') ? 1 : 0);
        if (op === 'cons') return exp.$make_cons(evalArgs[0], evalArgs[1]);
        if (op === 'hd') {
          if (exp.$tag(evalArgs[0]) !== 7) raiseShenError('hd: expected non-empty list');
          return exp.$cons_hd(evalArgs[0]);
        }
        if (op === 'tl') {
          if (exp.$tag(evalArgs[0]) !== 7) raiseShenError('tl: expected non-empty list');
          return exp.$cons_tl(evalArgs[0]);
        }
        if (op === 'cons?') return exp.$get_bool(exp.$tag(evalArgs[0]) === 7 ? 1 : 0);
        if (op === 'empty?') return exp.$get_bool(exp.$tag(evalArgs[0]) === 0 ? 1 : 0);
        if (op === 'number?') {
          const t = exp.$tag(evalArgs[0]);
          return exp.$get_bool(t === 3 || t === 4 ? 1 : 0);
        }
        if (op === 'string?') return exp.$get_bool(exp.$tag(evalArgs[0]) === 6 ? 1 : 0);
        if (op === 'symbol?') return exp.$get_bool(exp.$tag(evalArgs[0]) === 5 ? 1 : 0);
        if (op === 'absvector?') return exp.$get_bool(exp.$tag(evalArgs[0]) === 8 ? 1 : 0);
        if (op === 'absvector') {
          const n = Math.trunc(requireNum(evalArgs[0], 'absvector'));
          if (!(n >= 0)) raiseShenError('absvector: size must be a non-negative integer');
          return exp.$make_vec(n);
        }
        if (op === '<-address') {
          if (exp.$tag(evalArgs[0]) !== 8) raiseShenError('<-address: expected absvector');
          const idx = Math.trunc(requireNum(evalArgs[1], '<-address'));
          if (!(idx >= 0 && idx < exp.$vec_len(evalArgs[0]))) raiseShenError('absvector index out of bounds');
          return exp.$vec_get(evalArgs[0], idx);
        }
        if (op === 'address->') {
          if (exp.$tag(evalArgs[0]) !== 8) raiseShenError('address->: expected absvector');
          const idx = Math.trunc(requireNum(evalArgs[1], 'address->'));
          if (!(idx >= 0 && idx < exp.$vec_len(evalArgs[0]))) raiseShenError('absvector index out of bounds');
          return exp.$vec_set(evalArgs[0], idx, evalArgs[2]);
        }
        if (op === 'cn') return exp.$make_str(requireStr(evalArgs[0], 'cn') + requireStr(evalArgs[1], 'cn'));
        if (op === 'pos') {
          const s = requireStr(evalArgs[0], 'pos');
          const i = Math.trunc(requireNum(evalArgs[1], 'pos'));
          if (!(i >= 0 && i < s.length)) raiseShenError(`pos: index ${i} out of bounds`);
          return exp.$make_str(s[i]);
        }
        if (op === 'hdstr') {
          const s = requireStr(evalArgs[0], 'hdstr');
          if (s.length === 0) raiseShenError('hdstr: empty string');
          return exp.$make_str(s[0]);
        }
        if (op === 'tlstr') {
          const s = requireStr(evalArgs[0], 'tlstr');
          if (s.length === 0) raiseShenError('tlstr: empty string');
          return exp.$make_str(s.slice(1));
        }
        if (op === 'str') return exp.$make_str(atomToStr(evalArgs[0]));
        if (op === 'string->n') {
          const s = requireStr(evalArgs[0], 'string->n');
          if (s.length === 0) raiseShenError('string->n: empty string');
          return exp.$make_float(s.charCodeAt(0));
        }
        if (op === 'n->string') {
          return exp.$make_str(String.fromCharCode(Math.trunc(requireNum(evalArgs[0], 'n->string'))));
        }
        if (op === 'intern') return internSymbol(requireStr(evalArgs[0], 'intern'));
        if (op === 'set') return setGlobalFast(evalArgs[0], evalArgs[1]);
        if (op === 'value') return getGlobalFast(evalArgs[0]);
        if (op === 'thaw') return applyCallable(evalArgs[0], exp.$get_nil());
        if (op === 'eval-kl') return evalKlValue(evalArgs[0], new Map());
        if (op === 'simple-error') {
          const msg = exp.$tag(evalArgs[0]) === 6 ? exp.$get_str(evalArgs[0]) : formatValue(evalArgs[0]);
          raiseShenError(msg);
        }
        if (op === 'error-to-string') {
          if (exp.$tag(evalArgs[0]) !== 10) raiseShenError('error-to-string: expected error');
          return exp.$make_str(exp.$get_err(evalArgs[0]));
        }
        if (op === 'get-time') {
          const m = exp.$tag(evalArgs[0]) === 5 ? getSymName(evalArgs[0]) : 'run';
          return exp.$make_float(m === 'unix' ? Date.now() / 1000 : (performance.now() - startMs) / 1000);
        }
        if (op === 'pr' || op === 'write-string') {
          return handleIoOp(1, evalArgs[0], evalArgs[1] ?? exp.$get_nil());
        }
        if (op === 'write-byte') {
          return handleIoOp(2, evalArgs[0], evalArgs[1] ?? exp.$get_nil());
        }
        if (op === 'read-byte') {
          return handleIoOp(3, evalArgs[0], exp.$get_nil());
        }
        if (op === 'open') {
          return handleIoOp(4, evalArgs[0], evalArgs[1]);
        }
        if (op === 'close') {
          return handleIoOp(5, evalArgs[0], exp.$get_nil());
        }
        raiseShenError(`eval-kl: undefined function ${op}`);
      }
      let callee = evalKlValue(head, lexEnv);
      for (let i = 1; i < list.length; i++) {
        callee = applyCallable(callee, evalKlValue(list[i], lexEnv));
      }
      return callee;
    }
    return node;
    }
  }

  const kernelStubs: Record<string, (...args: WasmVal[]) => WasmVal> = {};
  for (const extName of Object.keys(artifact.externalFns)) {
    kernelStubs[extName] = () => {
      raiseShenError(`External kernel function '${extName}' not linked in standalone module`);
    };
  }

  const hostImports = {
    host: {
      const_str: (idx: number) => {
        if (constStrCache[idx] === undefined) {
          constStrCache[idx] = exp.$make_str(artifact.strings[idx] ?? '');
        }
        return constStrCache[idx];
      },
      str_cn: (a: WasmVal, b: WasmVal) => exp.$make_str(requireStr(a, 'cn') + requireStr(b, 'cn')),
      str_pos: (s: WasmVal, idx: WasmVal) => {
        const str = requireStr(s, 'pos');
        const i = Math.trunc(requireNum(idx, 'pos'));
        if (!(i >= 0 && i < str.length)) {
          raiseShenError(`pos: index ${i} out of bounds for string of length ${str.length}`);
        }
        return exp.$make_str(str[i]);
      },
      str_tlstr: (s: WasmVal) => {
        const str = requireStr(s, 'tlstr');
        if (str.length === 0) raiseShenError('tlstr: empty string');
        return exp.$make_str(str.slice(1));
      },
      val_to_str: (v: WasmVal) => exp.$make_str(atomToStr(v)),
      str_to_n: (s: WasmVal) => {
        const str = requireStr(s, 'string->n');
        if (str.length === 0) raiseShenError('string->n: empty string');
        return exp.$make_float(str.charCodeAt(0));
      },
      n_to_str: (n: WasmVal) => exp.$make_str(String.fromCharCode(Math.trunc(requireNum(n, 'n->string')))),
      str_eq: (a: string, b: string) => (a === b ? 1 : 0),
      intern: (s: WasmVal) => internSymbol(requireStr(s, 'intern')),
      global_set: (sym: WasmVal, val: WasmVal) => setGlobalFast(sym, val),
      global_get: (sym: WasmVal) => getGlobalFast(sym),
      simple_error: (msgVal: WasmVal) => {
        const msg = exp.$tag(msgVal) === 6 ? exp.$get_str(msgVal) : formatValue(msgVal);
        raiseShenError(msg);
      },
      trap_call: (thunk: WasmVal, handler: WasmVal) => {
        try {
          return applyCallable(thunk, exp.$get_nil());
        } catch (e) {
          const { wasmErr } = extractCaughtWasmErr(e);
          return applyCallable(handler, wasmErr);
        }
      },
      eval_kl: (expr: WasmVal) => evalKlValue(expr, new Map()),
      get_time: (mode: WasmVal) => {
        const m = exp.$tag(mode) === 5 ? getSymName(mode) : 'run';
        if (m === 'unix') return exp.$make_float(Date.now() / 1000);
        return exp.$make_float((performance.now() - startMs) / 1000);
      },
      io_op: (op: number, a: WasmVal, b: WasmVal) => handleIoOp(op, a, b),
      eval_apply: (id: number, arg: WasmVal) => {
        const fn = evalClosures[id];
        if (!fn) raiseShenError('invalid eval-kl closure');
        return fn(arg);
      },
      global_try_get: (sym: WasmVal) => {
        const tag = exp.$tag(sym);
        let name: string | null = null;
        if (tag === 5) name = symNameById[exp.$get_sym_id(sym)] ?? null;
        else if (tag === 6) name = exp.$get_str(sym);
        if (name === null || !globals.has(name)) return null;
        return globals.get(name);
      },
      str_try_pos: (s: WasmVal, idx: WasmVal) => {
        if (exp.$tag(s) !== 6) return null;
        const ti = exp.$tag(idx);
        if (ti !== 3 && ti !== 4) return null;
        const str = exp.$get_str(s);
        const i = Math.trunc(exp.$get_float(idx));
        if (!(i >= 0 && i < str.length)) return null;
        return exp.$make_str(str[i]);
      },
      str_try_tlstr: (s: WasmVal) => {
        if (exp.$tag(s) !== 6) return null;
        const str = exp.$get_str(s);
        if (str.length === 0) return null;
        return exp.$make_str(str.slice(1));
      },
      str_try_to_n: (s: WasmVal) => {
        if (exp.$tag(s) !== 6) return null;
        const str = exp.$get_str(s);
        if (str.length === 0) return null;
        return exp.$make_float(str.charCodeAt(0));
      },
      str_try_byte_at: (s: WasmVal, idx: WasmVal) => {
        if (exp.$tag(s) !== 6) return null;
        const ti = exp.$tag(idx);
        if (ti !== 3 && ti !== 4) return null;
        const str = exp.$get_str(s);
        const i = Math.trunc(exp.$get_float(idx));
        if (!(i >= 0 && i < str.length)) return null;
        return exp.$make_float(str.charCodeAt(i));
      },
      eval_call_dyn: (dynId: number, argsVec: WasmVal) => {
        const def = dynFnById[dynId];
        if (!def) raiseShenError('invalid dynamic function cell');
        const len = exp.$vec_len(argsVec);
        const args: WasmVal[] = new Array(len);
        for (let i = 0; i < len; i++) args[i] = exp.$vec_get(argsVec, i);
        return invokeDynamicDefun(def, args);
      },
    },
    ...(Object.keys(kernelStubs).length > 0 ? { kernel: kernelStubs } : {}),
  };

  const wasmModule = await WebAssembly.compile(artifact.binary as BufferSource);
  const instance = await WebAssembly.instantiate(wasmModule, hostImports as WebAssembly.Imports);
  exp = instance.exports as unknown as BridgeExports;

  artifact.symbols.forEach((name, idx) => {
    symRefByName.set(name, exp.$static_sym(idx));
  });

  function jsToWasm(v: unknown): WasmVal {
    if (v === null || v === undefined) return exp.$get_nil();
    if (typeof v === 'boolean') return exp.$get_bool(v ? 1 : 0);
    if (typeof v === 'number') return exp.$make_float(v);
    if (typeof v === 'string') return exp.$make_str(v);
    return v;
  }

  return {
    exports: exp,
    runMain() {
      stdout.length = 0;
      const t0 = performance.now();
      try {
        const res = runWithDrive(() => exp.main());
        const durationMs = performance.now() - t0;
        return {
          ok: true,
          valueText: formatValue(res),
          valueType: describeType(res),
          stdout: [...stdout],
          durationMs,
        };
      } catch (e) {
        const durationMs = performance.now() - t0;
        const { msg } = extractCaughtWasmErr(e);
        return {
          ok: false,
          valueText: '',
          valueType: 'Error',
          stdout: [...stdout],
          durationMs,
          error: msg,
        };
      }
    },
    callExport(fnName: string, ...args: WasmVal[]) {
      const fn = exp[`fn:${fnName}`] ?? exp[fnName];
      if (typeof fn !== 'function') {
        throw new Error(`Exported WasmGC function '${fnName}' not found`);
      }
      return runWithDrive(() => (fn as (...a: WasmVal[]) => WasmVal)(...args));
    },
    formatValue,
    describeType,
    jsToWasm,
    getStdout: () => [...stdout],
    clearStdout: () => { stdout.length = 0; },
    formatError: (e: unknown) => extractCaughtWasmErr(e).msg,
  };
}
