/**
 * Passes 7 & 8: WasmGC Lowering & Binary + WAT Emission (O0 Baseline & O2 Optimized)
 *
 * O2 Profile-Guided Optimizations:
 * 1. Native Wasm 3.0 Exception Handling (Tag section 0x0D, try_table 0x1F, throw 0x08)
 *    — eliminates JS boundary crossing & closure thunk allocation on trap-error.
 * 2. Unboxed Boolean Branch Fusion — emits raw i32 comparisons / ref.eq / ref.test
 *    directly into `if` with zero $js_get_bool / $rt_is_true boxing round-trips.
 * 3. Inline i31ref Fast-Path Arithmetic (+, -) with 2-shift overflow guards.
 * 4. Scoped Cons-Cell Cast Sharing (hd/tl CSE) — eliminates duplicate ref.cast (ref $Cons).
 * 5. Sound Unboxed i32 Worker Specialization — pure register i32 recursion for numeric
 *    SCCs (fib, even?/odd?, etc.) with zero-cost entry guard & overflow bailout to eqref.
 */

import type {
  CompileOptLevel,
  I32WorkerSpec,
  L6_AExpr,
  L6_Atom,
  L6_CExpr,
  L6_Function,
  L6_Program,
  L6_Test,
} from '../nanopass/ast';
import type { LanguageSpec, Nanopass, PassMetrics } from '../nanopass/framework';
import { usesVarInAExpr } from '../nanopass/passes';
import {
  encodeF64,
  encodeName,
  encodeSection,
  encodeVec,
  GC,
  HEAP,
  OP,
  refNullType,
  sleb128,
  uleb128,
  VAL,
} from './binary';

export const TYPE_IDX = {
  NIL: 0,      // (struct)
  BOOL: 1,     // (struct (field i32))
  FLOAT: 2,    // (struct (field f64))
  SYM: 3,      // (struct (field i32))
  STR: 4,      // (struct (field externref))
  CONS: 5,     // (struct (field eqref) (field (mut eqref)))
  VEC: 6,      // (array (mut eqref))
  ENV: 7,      // (array (mut eqref))
  FN1: 8,      // (func (param (ref null $Env) eqref) (result eqref))
  CLOSURE: 9,  // (struct (field (ref $Fn1)) (field (ref null $Env)))
  ERR: 10,     // (struct (field externref))
  UNWIND: 11,  // (struct)
  FRAME: 12,   // (struct (field (ref null $Fn1)) (field (ref null $Env)) (field i32) (field (mut (ref null $Frame))))
} as const;

export const TAG_IDX = {
  SHEN_ERR: 0,     // (tag $shen_err (param eqref))
  I31_OVERFLOW: 1, // (tag $i31_overflow)
} as const;

const GC_BR_ON_CAST = 0x18;
const DEFAULT_FUEL = 2048;

export interface WasmImport {
  module: string;
  name: string;
  sigKey: string;
  params: number[][];
  results: number[][];
  watParams: string[];
  watResults: string[];
}

export interface WasmFuncDef {
  name: string;
  watName: string;
  exportName?: string;
  kind: 'runtime' | 'bridge' | 'defun' | 'lambda' | 'thunk' | 'curry-adapter' | 'entry' | 'i32-worker' | 'f64-worker' | 'cont';
  params: number[][];
  results: number[][];
  watParams: string[];
  watResults: string[];
  locals: Array<{ type: number[]; watType: string; name: string }>;
  bodyBytes: number[];
  watLines: string[];
  referencedAsFuncref: boolean;
}

export interface LowerWasmGCOptions {
  deepCalls?: boolean;
  redefinable?: boolean;
  dynamicModule?: boolean;
  resolveSymId?: (name: string) => number;
}

export interface L7_WasmGCModule {
  lang: 'L7: WasmGC-IR';
  optLevel: CompileOptLevel;
  deepCalls: boolean;
  redefinable: boolean;
  dynamicModule?: boolean;
  redefinableFnNames: string[];
  zeroCapClosFnIdxs?: number[];
  symbols: string[];
  symbolIds?: number[];
  strings: string[];
  imports: WasmImport[];
  functions: WasmFuncDef[];
  externalFns: Record<string, number>;
  stats: {
    structTypes: number;
    arrayTypes: number;
    tailCallInstructions: number;
    closureAllocations: number;
    eqFastInstructions: number;
    tryTableCount: number;
    trapBranchesInlined: number;
    i32WorkerCount: number;
    consCastsEliminated: number;
    unwindPoints: number;
    instructionCount: number;
  };
}

export interface L8_WasmGCArtifact {
  lang: 'L8: WasmGC Binary';
  optLevel: CompileOptLevel;
  deepCalls: boolean;
  redefinable: boolean;
  redefinableFnNames: string[];
  zeroCapClosFnIdxs?: number[];
  binary: Uint8Array;
  wat: string;
  valid: boolean;
  validationError: string | null;
  symbols: string[];
  strings: string[];
  exports: string[];
  externalFns: Record<string, number>;
  stats: {
    binaryBytes: number;
    watLines: number;
    fnCount: number;
    tailCalls: number;
    closures: number;
    eqFastOps: number;
    tryTables: number;
    trapBranchesInlined: number;
    i32Workers: number;
    consCastsEliminated: number;
    unwindPoints: number;
  };
}

function sanitizeWatName(s: string): string {
  return '$' + s.replace(/[^a-zA-Z0-9_.-]/g, (c) => '_' + c.charCodeAt(0).toString(16));
}

function isI31Int(v: number): boolean {
  return Number.isInteger(v) && v >= -1073741824 && v <= 1073741823;
}

// ============================================================================
// PASS 7: lower-to-wasmgc-ir (L6: KL-Opt -> L7: WasmGC-IR)
// ============================================================================

const L7_SPEC: LanguageSpec<L7_WasmGCModule> = {
  id: 'L7',
  name: 'WasmGC-IR',
  summary: 'Typed WebAssembly 3.0 GC instructions with native try_table exceptions, fused i32 branches, inline i31 fast-paths, and unboxed i32 workers.',
  grammar: [
    'HeapTypes ::= $Nil | $Bool | $Float | $Sym | $Str | $Cons | $Vec | $Env | $Fn1 | $Closure | $Err',
    'Tags      ::= (tag $shen_err (param eqref)) | (tag $i31_overflow)',
    'Instr     ::= ref.i31 | i31.get_s | struct.new | struct.get | array.new | array.get | array.set',
    '            | ref.test | ref.cast | ref.eq | return_call | return_call_ref | try_table | throw',
  ],
  removedForms: ['Lisp/ANF AST nodes'],
  addedForms: ['Typed WasmGC Heap Structs/Arrays', 'Wasm 3.0 try_table / throw', 'Unboxed i32 Workers'],
  verify(ir) {
    if (ir.functions.length === 0) {
      throw new Error('L7 invariant violated: module has no functions');
    }
    if (!ir.functions.some((f) => f.exportName === 'main')) {
      throw new Error('L7 invariant violated: missing exported main entry function');
    }
  },
};

export function makePass7LowerToWasmGC(
  options: LowerWasmGCOptions = {}
): Nanopass<L6_Program, L7_WasmGCModule> {
  const deepCalls = Boolean(options.deepCalls);
  const redefinable = Boolean(options.redefinable);
  const isDyn = Boolean(options.dynamicModule);

  return {
    id: 'lower-wasmgc',
    index: 7,
    name: 'Lower to WasmGC IR',
    summary:
      'Maps Shen values onto WasmGC structs/arrays/i31ref, emitting native try_table exceptions, fused i32 branches, inline i31 arithmetic, cons-cast CSE, unboxed i32 workers, and optional fuel/$UNWIND deep-call continuations.',
    sourceLang: 'L6: KL-Opt',
    targetLang: L7_SPEC,
    transform(prog) {
      const isO2 = prog.optLevel === 'O2';
      const symbols: string[] = [];
      const symIdx = new Map<string, number>();
      const internSym = (name: string): number => {
        let id = symIdx.get(name);
        if (id === undefined) {
          id = symbols.length;
          symbols.push(name);
          symIdx.set(name, id);
        }
        return id;
      };

      const strings: string[] = [];
      const strIdx = new Map<string, number>();
      const internStr = (val: string): number => {
        let id = strIdx.get(val);
        if (id === undefined) {
          id = strings.length;
          strings.push(val);
          strIdx.set(val, id);
        }
        return id;
      };

      const scanAtom = (a: L6_Atom) => {
        if (a.tag === 'SymLit') internSym(a.name);
        else if (a.tag === 'Str') internStr(a.value);
      };
      const scanTest = (t: L6_Test) => {
        if (t.kind === 'Atom') scanAtom(t.atom);
        else if (t.kind === 'EqFast') { scanAtom(t.left); scanAtom(t.right); }
        else t.args.forEach(scanAtom);
      };
      const scanC = (c: L6_CExpr) => {
        switch (c.tag) {
          case 'Atom': scanAtom(c.atom); break;
          case 'MakeClosure': c.captures.forEach(scanAtom); break;
          case 'TrapCall': scanAtom(c.thunk); scanAtom(c.handler); break;
          case 'TryInline':
            scanA(c.body);
            if (c.handlerBody) scanA(c.handlerBody);
            if (c.handlerExpr) scanAtom(c.handlerExpr);
            break;
          case 'EqFast': scanAtom(c.left); scanAtom(c.right); break;
          case 'PrimCall': case 'DirectCall': c.args.forEach(scanAtom); break;
          case 'ClosureCall': scanAtom(c.callee); scanAtom(c.arg); break;
          case 'If': scanTest(c.test); scanA(c.conseq); scanA(c.alt); break;
        }
      };
      const scanA = (a: L6_AExpr) => {
        if (a.tag === 'Halt') scanC(a.expr);
        else { scanC(a.init); scanA(a.body); }
      };
      prog.functions.forEach((f) => scanA(f.body));

      // Fixed module globals 0..8, followed by interned $Sym globals at 9..9+symbols.length-1,
      // followed by mutable function cell globals (when redefinable === true)
      // Imports precede definitions. Every dynamic module shares its VM's driver.
      const G_UNWIND = 0;
      const G_FUEL = 1;
      const G_STACK = 2;
      const G_SEG_HEAD = 3;
      const G_SEG_TAIL = 4;
      const G_PENDING = 5;
      const G_NIL = 6;
      const G_TRUE = 7;
      const G_FALSE = 8;
      const SYM_GLOBAL_BASE = 9;
      const symGlobalIdx = (name: string) => SYM_GLOBAL_BASE + internSym(name);

      const redefinableFnNames: string[] = [];
      const dynSlotMap = new Map<string, number>();
      if (redefinable) {
        for (const fn of prog.functions) {
          if (fn.kind === 'defun') {
            dynSlotMap.set(fn.name, redefinableFnNames.length);
            redefinableFnNames.push(fn.name);
          }
        }
      }
      const G_SYM_VALS = SYM_GLOBAL_BASE + symbols.length + redefinableFnNames.length;
      const ZERO_CAP_CLOS_BASE = G_SYM_VALS + 1;
      const zeroCapClosMap = new Map<number, number>(); // fnIdx -> globalIdx
      const zeroCapClosFnIdxs: number[] = [];
      const internZeroCapClosure = (fnIdx: number): number => {
        const existing = zeroCapClosMap.get(fnIdx);
        if (existing !== undefined) return existing;
        const gIdx = ZERO_CAP_CLOS_BASE + zeroCapClosFnIdxs.length;
        zeroCapClosFnIdxs.push(fnIdx);
        zeroCapClosMap.set(fnIdx, gIdx);
        return gIdx;
      };

      const EQ = [VAL.EQREF];
      const I32 = [VAL.I32];
      const EXT = [VAL.EXTERNREF];

      const imports: WasmImport[] = [
        { module: 'host', name: 'const_str', sigKey: 'i32->eq', params: [I32], results: [EQ], watParams: ['i32'], watResults: ['eqref'] },
        { module: 'host', name: 'str_cn', sigKey: 'eq,eq->eq', params: [EQ, EQ], results: [EQ], watParams: ['eqref', 'eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'str_pos', sigKey: 'eq,eq->eq', params: [EQ, EQ], results: [EQ], watParams: ['eqref', 'eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'str_tlstr', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'val_to_str', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'str_to_n', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'n_to_str', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'str_eq', sigKey: 'ext,ext->i32', params: [EXT, EXT], results: [I32], watParams: ['externref', 'externref'], watResults: ['i32'] },
        { module: 'host', name: 'intern', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'global_set', sigKey: 'eq,eq->eq', params: [EQ, EQ], results: [EQ], watParams: ['eqref', 'eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'global_get', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'simple_error', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'trap_call', sigKey: 'eq,eq->eq', params: [EQ, EQ], results: [EQ], watParams: ['eqref', 'eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'eval_kl', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'get_time', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'io_op', sigKey: 'i32,eq,eq->eq', params: [I32, EQ, EQ], results: [EQ], watParams: ['i32', 'eqref', 'eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'eval_apply', sigKey: 'i32,eq->eq', params: [I32, EQ], results: [EQ], watParams: ['i32', 'eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'global_try_get', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'str_try_pos', sigKey: 'eq,eq->eq', params: [EQ, EQ], results: [EQ], watParams: ['eqref', 'eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'str_try_tlstr', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'str_try_to_n', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'str_try_byte_at', sigKey: 'eq,eq->eq', params: [EQ, EQ], results: [EQ], watParams: ['eqref', 'eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'eval_call_dyn', sigKey: 'i32,eq->eq', params: [I32, EQ], results: [EQ], watParams: ['i32', 'eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'val_hash', sigKey: 'eq,eq->eq', params: [EQ, EQ], results: [EQ], watParams: ['eqref', 'eqref'], watResults: ['eqref'] },
        { module: 'host', name: 'str_scan', sigKey: 'i32,eq,eq->eq', params: [I32, EQ, EQ], results: [EQ], watParams: ['i32', 'eqref', 'eqref'], watResults: ['eqref'] },
      ];

      const IMP = {
        CONST_STR: 0, STR_CN: 1, STR_POS: 2, STR_TLSTR: 3, VAL_TO_STR: 4,
        STR_TO_N: 5, N_TO_STR: 6, STR_EQ: 7, INTERN: 8, GLOBAL_SET: 9,
        GLOBAL_GET: 10, SIMPLE_ERROR: 11, TRAP_CALL: 12, EVAL_KL: 13,
        GET_TIME: 14, IO_OP: 15, EVAL_APPLY: 16,
        GLOBAL_TRY_GET: 17, STR_TRY_POS: 18, STR_TRY_TLSTR: 19, STR_TRY_TO_N: 20, STR_TRY_BYTE_AT: 21,
        EVAL_CALL_DYN: 22, VAL_HASH: 23, STR_SCAN: 24,
      };

      const extFnIdx = new Map<string, number>();
      for (const [extName, arity] of Object.entries(prog.externalFns)) {
        const idx = imports.length;
        extFnIdx.set(extName, idx);
        imports.push({
          module: 'kernel',
          name: extName,
          sigKey: `ext_${arity}`,
          params: Array.from({ length: arity }, () => EQ),
          results: [EQ],
          watParams: Array.from({ length: arity }, () => 'eqref'),
          watResults: ['eqref'],
        });
      }

      const importCount = imports.length;

      // Pre-intern static error messages so checked WasmGC guards throw $shen_err instead of trapping
      const ERR_STR = {
        NOT_NUM: internStr('expected a number'),
        DIV_ZERO: internStr('division by zero'),
        NOT_CONS: internStr('hd/tl: argument is not a non-empty list'),
        VEC_BOUNDS: internStr('vector access: invalid vector or index out of bounds'),
        VEC_SIZE: internStr('absvector: expected a non-negative integer size'),
        NOT_CLOSURE: internStr('cannot apply non-function value'),
        NOT_ERR: internStr('error-to-string: expected an error object'),
      };

      // Compute dynGlobalBase AFTER all static symbols have been interned (all symbols are scanned above)
      const dynGlobalBase = SYM_GLOBAL_BASE + symbols.length;

      const RT = {
        TO_F64: importCount + 0,
        FROM_F64: importCount + 1,
        ADD: importCount + 2,
        SUB: importCount + 3,
        MUL: importCount + 4,
        DIV: importCount + 5,
        CMP_I32: importCount + 6,
        CMP: importCount + 7,
        EQ: importCount + 8,
        EQ_BOOL: importCount + 9,
        APPLY1: importCount + 10,
        IS_TRUE: importCount + 11,
        THROW_ERR: importCount + 12,
        THROW_STR_ID: importCount + 13,
        VEC_NEW: importCount + 14,
        VEC_GET: importCount + 15,
        VEC_SET: importCount + 16,
        ERR_TO_STR: importCount + 17,
        JS_GET_NIL: importCount + 18,
        JS_GET_BOOL: importCount + 19,
        JS_MAKE_STR: importCount + 20,
        JS_GET_STR: importCount + 21,
        JS_MAKE_SYM: importCount + 22,
        JS_GET_SYM_ID: importCount + 23,
        JS_MAKE_FLOAT: importCount + 24,
        JS_GET_FLOAT: importCount + 25,
        JS_MAKE_CONS: importCount + 26,
        JS_CONS_HD: importCount + 27,
        JS_CONS_TL: importCount + 28,
        JS_MAKE_VEC: importCount + 29,
        JS_VEC_LEN: importCount + 30,
        JS_VEC_GET: importCount + 31,
        JS_VEC_SET: importCount + 32,
        JS_MAKE_ERR: importCount + 33,
        JS_GET_ERR: importCount + 34,
        JS_TAG: importCount + 35,
        JS_STATIC_SYM: importCount + 36,
        EVAL_TRAMPOLINE: importCount + 37,
        JS_MAKE_EVAL_CLOSURE: importCount + 38,
        VEC_TRY_GET: importCount + 39,
        PUSH_FRAME: importCount + 40,
        DRIVE: importCount + 41,
        JS_DRIVE_ENTER: importCount + 42,
        JS_DRIVE_EXIT: importCount + 43,
        JS_DRIVE_ABORT: importCount + 44,
        JS_SET_DYN_FN: importCount + 45,
        JS_GET_SYM_VALS: importCount + 46,
      };

      const RT_COUNT = 47;
      const userFnBase = importCount + RT_COUNT;
      const userFnIdx = new Map<string, number>();
      prog.functions.forEach((f, i) => {
        userFnIdx.set(f.name, userFnBase + i);
      });

      // Unwind analysis helpers (only non-tail calls can grow the Wasm call stack).
      // Once Tarjan SCC finishes, canReturnUnwind narrows DirectCall checks strictly
      // to callees that can actually return $g_unwind (backwards closure of needsFuelFns U hasDynamicCall).
      let canReturnUnwind: Set<string> | null = null;
      const cExprCanUnwind = (c: L6_CExpr): boolean => {
        switch (c.tag) {
          case 'DirectCall':
            // An imported defun may be linked directly to a prior dynamic batch.
            return !c.tail && (!userFnIdx.has(c.fn) || canReturnUnwind === null || canReturnUnwind.has(c.fn));
          case 'ClosureCall':
            return !c.tail;
          case 'PrimCall':
            return c.prim === 'thaw';
          case 'If':
            return aExprCanUnwind(c.conseq) || aExprCanUnwind(c.alt);
          case 'TryInline':
            return (
              aExprCanUnwind(c.body) ||
              (c.handlerBody ? aExprCanUnwind(c.handlerBody) : Boolean(c.handlerExpr))
            );
          default:
            return false;
        }
      };

      const aExprCanUnwind = (a: L6_AExpr): boolean => {
        if (a.tag === 'Halt') return cExprCanUnwind(a.expr);
        return cExprCanUnwind(a.init) || aExprCanUnwind(a.body);
      };

      // Idea #2: TRMC (Tail-Recursion Modulo Cons) eligibility analysis.
      // A self-recursive function is TRMC-eligible if every self-call is either
      // a tail call or directly wrapped in (cons <headAtom> <self-call>), with
      // at least one TRMC cons call, and (when deepCalls is on) no other unwinding
      // or non-self tail calls that could bypass the TRMC epilogue.
      const isTrmcLet = (fnName: string, a: L6_AExpr): boolean =>
        a.tag === 'Let' &&
        a.init.tag === 'DirectCall' &&
        !a.init.tail &&
        a.init.fn === fnName &&
        a.body.tag === 'Halt' &&
        a.body.expr.tag === 'PrimCall' &&
        a.body.expr.prim === 'cons' &&
        a.body.expr.args.length === 2 &&
        a.body.expr.args[1].tag === 'VarRef' &&
        a.body.expr.args[1].name === a.name &&
        !(a.body.expr.args[0].tag === 'VarRef' && a.body.expr.args[0].name === a.name);

      const canUseTrmc = (fn: L6_Function): boolean => {
        if (!isO2 || fn.hasEnv || fn.params.length === 0 || fn.kind === 'entry') return false;
        let trmcCount = 0;
        let ok = true;

        const visitC = (c: L6_CExpr, inTailPos: boolean, inTryBody: boolean): void => {
          if (!ok) return;
          switch (c.tag) {
            case 'DirectCall':
              if (c.fn === fn.name) {
                if (!c.tail || !inTailPos || inTryBody) {
                  ok = false;
                }
              } else if (deepCalls) {
                if (userFnIdx.has(c.fn)) ok = false;
              }
              break;
            case 'ClosureCall':
              if (deepCalls) ok = false;
              break;
            case 'PrimCall':
              if (deepCalls && c.prim === 'thaw') ok = false;
              break;
            case 'If':
              visitA(c.conseq, inTailPos, inTryBody);
              visitA(c.alt, inTailPos, inTryBody);
              break;
            case 'TryInline':
              visitA(c.body, false, true);
              if (c.handlerBody) visitA(c.handlerBody, inTailPos, inTryBody);
              else if (c.handlerExpr && deepCalls) ok = false;
              break;
            default:
              break;
          }
        };

        const visitA = (a: L6_AExpr, inTailPos: boolean, inTryBody: boolean): void => {
          if (!ok) return;
          if (a.tag === 'Halt') {
            visitC(a.expr, inTailPos, inTryBody);
            return;
          }
          if (inTailPos && !inTryBody && isTrmcLet(fn.name, a)) {
            trmcCount++;
            return;
          }
          visitC(a.init, false, inTryBody);
          visitA(a.body, inTailPos, inTryBody);
        };

        visitA(fn.body, true, false);
        return ok && trmcCount > 0;
      };

      const trmcFns = new Set<string>();
      for (const fn of prog.functions) {
        if (!isDyn && canUseTrmc(fn)) trmcFns.add(fn.name);
      }

      // Idea #1: SCC-Scoped Fuel Analysis (Tarjan's SCC on DirectCall graph + dynamic call reachability).
      // Leaf and acyclic functions (and TRMC functions with no other unwinds) never need G_FUEL checks!
      const needsFuelFns = new Set<string>();
      if (deepCalls) {
        const directEdges = new Map<string, Set<string>>();
        const hasDynamicCall = new Set<string>();

        const collectCallsC = (from: string, c: L6_CExpr, edges: Set<string>): void => {
          switch (c.tag) {
            case 'DirectCall':
              if (userFnIdx.has(c.fn)) {
                edges.add(c.fn);
              } else {
                hasDynamicCall.add(from);
              }
              break;
            case 'ClosureCall':
              hasDynamicCall.add(from);
              break;
            case 'PrimCall':
              if (c.prim === 'thaw') hasDynamicCall.add(from);
              break;
            case 'If':
              collectCallsA(from, c.conseq, edges);
              collectCallsA(from, c.alt, edges);
              break;
            case 'TryInline':
              collectCallsA(from, c.body, edges);
              if (c.handlerBody) collectCallsA(from, c.handlerBody, edges);
              else if (c.handlerExpr) hasDynamicCall.add(from);
              break;
            default:
              break;
          }
        };

        const collectCallsA = (from: string, a: L6_AExpr, edges: Set<string>): void => {
          if (a.tag === 'Halt') {
            collectCallsC(from, a.expr, edges);
          } else {
            collectCallsC(from, a.init, edges);
            collectCallsA(from, a.body, edges);
          }
        };

        for (const fn of prog.functions) {
          const edges = new Set<string>();
          if (!trmcFns.has(fn.name)) {
            collectCallsA(fn.name, fn.body, edges);
          }
          directEdges.set(fn.name, edges);
        }

        // Tarjan's SCC
        let tarjanIdx = 0;
        const indices = new Map<string, number>();
        const lowlink = new Map<string, number>();
        const onStack = new Set<string>();
        const stack: string[] = [];
        const inCycle = new Set<string>();

        const strongConnect = (v: string): void => {
          indices.set(v, tarjanIdx);
          lowlink.set(v, tarjanIdx);
          tarjanIdx++;
          stack.push(v);
          onStack.add(v);

          const neighbors = directEdges.get(v);
          if (neighbors) {
            for (const w of neighbors) {
              if (!indices.has(w)) {
                strongConnect(w);
                lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
              } else if (onStack.has(w)) {
                lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
              }
            }
          }

          if (lowlink.get(v) === indices.get(v)) {
            const scc: string[] = [];
            while (true) {
              const w = stack.pop()!;
              onStack.delete(w);
              scc.push(w);
              if (w === v) break;
            }
            if (scc.length > 1 || (scc.length === 1 && directEdges.get(scc[0])?.has(scc[0]))) {
              for (const n of scc) inCycle.add(n);
            }
          }
        };

        for (const fn of prog.functions) {
          if (!indices.has(fn.name)) strongConnect(fn.name);
        }

        // Propagate dynamic call reachability backwards along directEdges
        const revEdges = new Map<string, string[]>();
        for (const [u, vs] of directEdges) {
          for (const v of vs) {
            let list = revEdges.get(v);
            if (!list) {
              list = [];
              revEdges.set(v, list);
            }
            list.push(u);
          }
        }
        const canReachDynamic = new Set<string>(hasDynamicCall);
        const queue = Array.from(hasDynamicCall);
        while (queue.length > 0) {
          const cur = queue.pop()!;
          const preds = revEdges.get(cur);
          if (preds) {
            for (const p of preds) {
              if (!canReachDynamic.has(p)) {
                canReachDynamic.add(p);
                queue.push(p);
              }
            }
          }
        }

        for (const fn of prog.functions) {
          if (
            fn.kind !== 'entry' &&
            !trmcFns.has(fn.name) &&
            aExprCanUnwind(fn.body) &&
            (inCycle.has(fn.name) || canReachDynamic.has(fn.name))
          ) {
            needsFuelFns.add(fn.name);
          }
        }

        // Backwards closure of (needsFuelFns U hasDynamicCall) along directEdges:
        // any user function NOT in this set can never originate or propagate $g_unwind
        // (redefined cells run through host.eval_call_dyn which drives unwinds to completion).
        const unwindSet = new Set<string>(needsFuelFns);
        for (const n of hasDynamicCall) unwindSet.add(n);
        const uQueue = Array.from(unwindSet);
        while (uQueue.length > 0) {
          const cur = uQueue.pop()!;
          const preds = revEdges.get(cur);
          if (preds) {
            for (const p of preds) {
              if (!unwindSet.has(p)) {
                unwindSet.add(p);
                uQueue.push(p);
              }
            }
          }
        }
        canReturnUnwind = unwindSet;
      }

      // Reserve indices for O2 unboxed i32 worker functions right after user functions!
      // When redefinable is enabled, skip i32 workers so calls cannot bypass mutable function cells.
      // When deepCalls is enabled, keep tail-only i32 workers (zero stack growth) and skip non-tail ones.
      const fnMap = new Map<string, L6_Function>();
      prog.functions.forEach((f) => fnMap.set(f.name, f));

      const rawWorkerSpecs: I32WorkerSpec[] = isO2 && !redefinable ? Object.values(prog.i32Workers) : [];
      const workerSpecs: I32WorkerSpec[] = deepCalls
        ? rawWorkerSpecs.filter((w) => {
            const f = fnMap.get(w.fnName);
            return f ? !aExprCanUnwind(f.body) : false;
          })
        : rawWorkerSpecs;
      const workerBase = userFnBase + prog.functions.length;
      const workerIdx = new Map<string, number>();
      workerSpecs.forEach((w, i) => {
        workerIdx.set(w.fnName, workerBase + i);
      });

      const f64WorkerBase = workerBase + workerSpecs.length;
      const f64WorkerIdx = new Map<string, number>();
      workerSpecs.forEach((w, i) => {
        f64WorkerIdx.set(w.fnName, f64WorkerBase + i);
      });

      // Auxiliary continuation / entry / catch functions emitted for deepCalls sit right after f64WorkerFuncs
      const auxBase = f64WorkerBase + workerSpecs.length;
      const auxFuncs: WasmFuncDef[] = [];
      let auxCounter = 0;

      const rtFuncs = buildRuntimeFunctions(
        RT,
        {
          G_NIL,
          G_TRUE,
          G_FALSE,
          G_UNWIND,
          G_FUEL,
          G_STACK,
          G_SEG_HEAD,
          G_SEG_TAIL,
          G_PENDING,
          SYM_GLOBAL_BASE,
          dynGlobalBase,
          dynCount: redefinableFnNames.length,
          G_SYM_VALS,
        },
        IMP,
        symbols.length,
        ERR_STR,
        isDyn
      );

      let tailCallInstructions = 0;
      let closureAllocations = 0;
      let eqFastInstructions = 0;
      let tryTableCount = 0;
      let trapBranchesInlined = 0;
      let consCastsEliminated = 0;
      let unwindPoints = 0;
      let totalInstrs = 0;

      // Free-variable collection for continuation / catch frame splitting
      const collectFreeAtom = (
        a: L6_Atom,
        bound: Set<string>,
        outVars: Set<string>,
        needsParentEnv: { value: boolean }
      ) => {
        if (a.tag === 'VarRef') {
          if (!bound.has(a.name)) outVars.add(a.name);
        } else if (a.tag === 'EnvRef') {
          needsParentEnv.value = true;
        }
      };

      const collectFreeTest = (
        t: L6_Test,
        bound: Set<string>,
        outVars: Set<string>,
        needsParentEnv: { value: boolean }
      ) => {
        if (t.kind === 'Atom') collectFreeAtom(t.atom, bound, outVars, needsParentEnv);
        else if (t.kind === 'EqFast') {
          collectFreeAtom(t.left, bound, outVars, needsParentEnv);
          collectFreeAtom(t.right, bound, outVars, needsParentEnv);
        } else {
          t.args.forEach((arg) => collectFreeAtom(arg, bound, outVars, needsParentEnv));
        }
      };

      const collectFreeC = (
        c: L6_CExpr,
        bound: Set<string>,
        outVars: Set<string>,
        needsParentEnv: { value: boolean }
      ) => {
        switch (c.tag) {
          case 'Atom':
            collectFreeAtom(c.atom, bound, outVars, needsParentEnv);
            break;
          case 'EqFast':
            collectFreeAtom(c.left, bound, outVars, needsParentEnv);
            collectFreeAtom(c.right, bound, outVars, needsParentEnv);
            break;
          case 'MakeClosure':
            c.captures.forEach((cap) => collectFreeAtom(cap, bound, outVars, needsParentEnv));
            break;
          case 'TrapCall':
            collectFreeAtom(c.thunk, bound, outVars, needsParentEnv);
            collectFreeAtom(c.handler, bound, outVars, needsParentEnv);
            break;
          case 'PrimCall':
          case 'DirectCall':
            c.args.forEach((arg) => collectFreeAtom(arg, bound, outVars, needsParentEnv));
            break;
          case 'ClosureCall':
            collectFreeAtom(c.callee, bound, outVars, needsParentEnv);
            collectFreeAtom(c.arg, bound, outVars, needsParentEnv);
            break;
          case 'If':
            collectFreeTest(c.test, bound, outVars, needsParentEnv);
            collectFreeA(c.conseq, bound, outVars, needsParentEnv);
            collectFreeA(c.alt, bound, outVars, needsParentEnv);
            break;
          case 'TryInline':
            collectFreeA(c.body, bound, outVars, needsParentEnv);
            if (c.handlerBody) {
              const nextBound = new Set(bound);
              if (c.errVar !== null) nextBound.add(c.errVar);
              collectFreeA(c.handlerBody, nextBound, outVars, needsParentEnv);
            }
            if (c.handlerExpr) {
              collectFreeAtom(c.handlerExpr, bound, outVars, needsParentEnv);
            }
            break;
        }
      };

      const collectFreeA = (
        a: L6_AExpr,
        bound: Set<string>,
        outVars: Set<string>,
        needsParentEnv: { value: boolean }
      ) => {
        if (a.tag === 'Halt') {
          collectFreeC(a.expr, bound, outVars, needsParentEnv);
        } else {
          collectFreeC(a.init, bound, outVars, needsParentEnv);
          const nextBound = new Set(bound);
          nextBound.add(a.name);
          collectFreeA(a.body, nextBound, outVars, needsParentEnv);
        }
      };

      // Shared body emitter used by user functions AND generated $cont_k / $catch_k continuations
      const emitBodyIntoFunc = (cfg: {
        fnName: string;
        paramCount: number;
        initialLocalMap: Map<string, number>;
        allowSelfLoop: boolean;
        trmc?: boolean;
        selfParamNames: string[];
        body: L6_AExpr;
        prelude?: (
          emit: (b: number[], w: string) => void,
          allocLocal: (name: string, type?: number[], watType?: string) => number
        ) => void;
        wrapInDrive?: boolean;
        canUnwind?: boolean;
      }): {
        locals: Array<{ type: number[]; watType: string; name: string }>;
        bodyBytes: number[];
        watLines: string[];
      } => {
        const localMap = new Map<string, number>(cfg.initialLocalMap);
        const locals: Array<{ type: number[]; watType: string; name: string }> = [];
        const allocLocal = (name: string, type: number[] = EQ, watType = 'eqref'): number => {
          const idx = cfg.paramCount + locals.length;
          locals.push({ type, watType, name });
          localMap.set(name, idx);
          return idx;
        };
        let trmcHeadLoc = -1;
        let trmcPrevLoc = -1;
        let trmcCellLoc = -1;
        let trmcResLoc = -1;
        if (cfg.trmc) {
          trmcHeadLoc = allocLocal('$trmc_head', EQ, 'eqref');
          trmcPrevLoc = allocLocal('$trmc_prev', refNullType(TYPE_IDX.CONS), '(ref null $Cons)');
          trmcCellLoc = allocLocal('$trmc_cell', refNullType(TYPE_IDX.CONS), '(ref null $Cons)');
          trmcResLoc = allocLocal('$trmc_res', EQ, 'eqref');
        }

        let tmpClosLocal = -1;
        const getTmpClos = () => {
          if (tmpClosLocal === -1) tmpClosLocal = allocLocal('$tmp_clos', refNullType(TYPE_IDX.CLOSURE), '(ref null $Closure)');
          return tmpClosLocal;
        };
        let tmpI32Local = -1;
        const getTmpI32 = () => {
          if (tmpI32Local === -1) tmpI32Local = allocLocal('$tmp_i32', I32, 'i32');
          return tmpI32Local;
        };
        let tmpErrLocal = -1;
        const getTmpErr = () => {
          if (tmpErrLocal === -1) tmpErrLocal = allocLocal('$tmp_err', EQ, 'eqref');
          return tmpErrLocal;
        };

        const consCacheStack: Array<Map<string, number>> = [new Map()];
        const lookupConsCache = (varName: string): number | undefined => {
          for (let i = consCacheStack.length - 1; i >= 0; i--) {
            const hit = consCacheStack[i].get(varName);
            if (hit !== undefined) return hit;
          }
          return undefined;
        };

        const knownConsStack: Array<Set<string>> = [new Set()];
        const isKnownCons = (varName: string): boolean => {
          for (let i = knownConsStack.length - 1; i >= 0; i--) {
            if (knownConsStack[i].has(varName)) return true;
          }
          return false;
        };

        const bytes: number[] = [];
        const wat: string[] = [];

        const emit = (b: number[], w: string) => {
          bytes.push(...b);
          if (w) wat.push(w);
          totalInstrs++;
        };

        const emitAtom = (a: L6_Atom) => {
          switch (a.tag) {
            case 'Nil':
              emit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
              break;
            case 'Bool':
              emit(
                [OP.GLOBAL_GET, ...uleb128(a.value ? G_TRUE : G_FALSE)],
                `global.get ${a.value ? '$g_true' : '$g_false'}`
              );
              break;
            case 'Num':
              if (isI31Int(a.value)) {
                emit([OP.I32_CONST, ...sleb128(a.value)], `i32.const ${a.value}`);
                emit([OP.GC_PREFIX, GC.REF_I31], 'ref.i31');
              } else {
                emit([OP.F64_CONST, ...encodeF64(a.value)], `f64.const ${a.value}`);
                emit([OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.FLOAT)], 'struct.new $Float');
              }
              break;
            case 'Str': {
              const id = internStr(a.value);
              emit([OP.I32_CONST, ...sleb128(id)], `i32.const ${id}`);
              emit([OP.CALL, ...uleb128(IMP.CONST_STR)], `call $host.const_str ;; ${JSON.stringify(a.value.slice(0, 24))}`);
              break;
            }
            case 'SymLit': {
              const gIdx = symGlobalIdx(a.name);
              emit([OP.GLOBAL_GET, ...uleb128(gIdx)], `global.get $sym_${internSym(a.name)} ;; '${a.name}`);
              break;
            }
            case 'VarRef': {
              const idx = localMap.get(a.name);
              if (idx === undefined) throw new Error(`Codegen error: unknown local ${a.name} in ${cfg.fnName}`);
              emit([OP.LOCAL_GET, ...uleb128(idx)], `local.get ${sanitizeWatName(a.name)}`);
              break;
            }
            case 'EnvRef': {
              const envLoc = localMap.get('$env');
              if (envLoc === undefined) throw new Error(`Codegen error: missing $env local in ${cfg.fnName}`);
              emit([OP.LOCAL_GET, ...uleb128(envLoc)], 'local.get $env');
              emit([OP.I32_CONST, ...sleb128(a.index)], `i32.const ${a.index}`);
              emit([OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.ENV)], `array.get $Env ;; ${a.origName}`);
              break;
            }
          }
        };

        const emitInlineI31AddSub = (isAdd: boolean, a: L6_Atom, b: L6_Atom) => {
          const i32Op = isAdd ? OP.I32_ADD : OP.I32_SUB;
          const i32OpName = isAdd ? 'i32.add' : 'i32.sub';
          const fallbackFn = isAdd ? RT.ADD : RT.SUB;
          const fallbackName = isAdd ? '$rt_add' : '$rt_sub';
          const rLoc = getTmpI32();

          let aCached = -1;
          let bCached = -1;
          const emitA = () => {
            if (aCached !== -1) {
              emit([OP.LOCAL_GET, ...uleb128(aCached)], 'local.get $env_op_a');
            } else {
              emitAtom(a);
            }
          };
          const emitB = () => {
            if (bCached !== -1) {
              emit([OP.LOCAL_GET, ...uleb128(bCached)], 'local.get $env_op_b');
            } else {
              emitAtom(b);
            }
          };

          if (b.tag === 'Num' && isI31Int(b.value) && a.tag !== 'Num') {
            if (a.tag === 'EnvRef') {
              aCached = allocLocal(`$env_a_${locals.length}`);
              emitAtom(a);
              emit([OP.LOCAL_TEE, ...uleb128(aCached)], 'local.tee $env_op_a');
            } else {
              emitAtom(a);
            }
            emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
            emit([OP.IF, VAL.EQREF], 'if (result eqref) ;; inline i31 fast-path');
            emitA();
            emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], '  ref.cast (ref i31)');
            emit([OP.GC_PREFIX, GC.I31_GET_S], '  i31.get_s');
            emit([OP.I32_CONST, ...sleb128(b.value)], `  i32.const ${b.value}`);
            emit([i32Op], `  ${i32OpName}`);
            emit([OP.LOCAL_TEE, ...uleb128(rLoc)], '  local.tee $tmp_i32');
            emit([OP.I32_CONST, 1], '  i32.const 1');
            emit([OP.I32_SHL], '  i32.shl');
            emit([OP.I32_CONST, 1], '  i32.const 1');
            emit([OP.I32_SHR_S], '  i32.shr_s');
            emit([OP.LOCAL_GET, ...uleb128(rLoc)], '  local.get $tmp_i32');
            emit([OP.I32_EQ], '  i32.eq');
            emit([OP.IF, VAL.EQREF], '  if (result eqref)');
            emit([OP.LOCAL_GET, ...uleb128(rLoc)], '    local.get $tmp_i32');
            emit([OP.GC_PREFIX, GC.REF_I31], '    ref.i31');
            emit([OP.ELSE], '  else');
            emitA(); emitAtom(b);
            emit([OP.CALL, ...uleb128(fallbackFn)], `    call ${fallbackName}`);
            emit([OP.END], '  end');
            emit([OP.ELSE], 'else');
            emitA(); emitAtom(b);
            emit([OP.CALL, ...uleb128(fallbackFn)], `  call ${fallbackName}`);
            emit([OP.END], 'end');
            return;
          }

          if (a.tag === 'EnvRef') {
            aCached = allocLocal(`$env_a_${locals.length}`);
            emitAtom(a);
            emit([OP.LOCAL_TEE, ...uleb128(aCached)], 'local.tee $env_op_a');
          } else {
            emitAtom(a);
          }
          emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
          if (b.tag === 'EnvRef') {
            bCached = allocLocal(`$env_b_${locals.length}`);
            emitAtom(b);
            emit([OP.LOCAL_TEE, ...uleb128(bCached)], 'local.tee $env_op_b');
          } else {
            emitAtom(b);
          }
          emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
          emit([OP.I32_AND], 'i32.and');
          emit([OP.IF, VAL.EQREF], 'if (result eqref) ;; inline i31 fast-path');
          emitA();
          emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], '  ref.cast (ref i31)');
          emit([OP.GC_PREFIX, GC.I31_GET_S], '  i31.get_s');
          emitB();
          emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], '  ref.cast (ref i31)');
          emit([OP.GC_PREFIX, GC.I31_GET_S], '  i31.get_s');
          emit([i32Op], `  ${i32OpName}`);
          emit([OP.LOCAL_TEE, ...uleb128(rLoc)], '  local.tee $tmp_i32');
          emit([OP.I32_CONST, 1], '  i32.const 1');
          emit([OP.I32_SHL], '  i32.shl');
          emit([OP.I32_CONST, 1], '  i32.const 1');
          emit([OP.I32_SHR_S], '  i32.shr_s');
          emit([OP.LOCAL_GET, ...uleb128(rLoc)], '  local.get $tmp_i32');
          emit([OP.I32_EQ], '  i32.eq');
          emit([OP.IF, VAL.EQREF], '  if (result eqref)');
          emit([OP.LOCAL_GET, ...uleb128(rLoc)], '    local.get $tmp_i32');
          emit([OP.GC_PREFIX, GC.REF_I31], '    ref.i31');
          emit([OP.ELSE], '  else');
          emitA(); emitB();
          emit([OP.CALL, ...uleb128(fallbackFn)], `    call ${fallbackName}`);
          emit([OP.END], '  end');
          emit([OP.ELSE], 'else');
          emitA(); emitB();
          emit([OP.CALL, ...uleb128(fallbackFn)], `  call ${fallbackName}`);
          emit([OP.END], 'end');
        };

        const emitConsAccess = (arg: L6_Atom, fieldIdx: 0 | 1) => {
          if (isO2 && arg.tag === 'VarRef') {
            const cached = lookupConsCache(arg.name);
            if (cached !== undefined) {
              consCastsEliminated++;
              emit([OP.LOCAL_GET, ...uleb128(cached)], `local.get $cons_${sanitizeWatName(arg.name).slice(1)} ;; CSE cast hit`);
              emit([OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), fieldIdx], `struct.get $Cons ${fieldIdx}`);
              return;
            }
            const cLoc = allocLocal(`$cons_${arg.name}_${locals.length}`, refNullType(TYPE_IDX.CONS), '(ref null $Cons)');
            consCacheStack[consCacheStack.length - 1].set(arg.name, cLoc);
            if (isKnownCons(arg.name)) {
              consCastsEliminated++;
              emitAtom(arg);
              emit([OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS)], 'ref.cast (ref $Cons) ;; flow-proven cons');
              emit([OP.LOCAL_TEE, ...uleb128(cLoc)], `local.tee $cons_${sanitizeWatName(arg.name).slice(1)}`);
              emit([OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), fieldIdx], `struct.get $Cons ${fieldIdx}`);
              return;
            }
            emit([OP.BLOCK, VAL.REF, ...sleb128(TYPE_IDX.CONS)], 'block (result (ref $Cons)) ;; br_on_cast fused cons check');
            emitAtom(arg);
            emit([OP.GC_PREFIX, GC_BR_ON_CAST, 0x01, 0x00, HEAP.EQ, ...sleb128(TYPE_IDX.CONS)], '  br_on_cast 0 eqref (ref $Cons)');
            emit([OP.DROP], '  drop');
            emit([OP.I32_CONST, ...sleb128(ERR_STR.NOT_CONS)], `  i32.const ${ERR_STR.NOT_CONS}`);
            emit([OP.CALL, ...uleb128(RT.THROW_STR_ID)], '  call $rt_throw_str_id');
            emit([OP.DROP], '  drop');
            emit([OP.UNREACHABLE], '  unreachable');
            emit([OP.END], 'end');
            emit([OP.LOCAL_TEE, ...uleb128(cLoc)], `local.tee $cons_${sanitizeWatName(arg.name).slice(1)}`);
            emit([OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), fieldIdx], `struct.get $Cons ${fieldIdx}`);
            return;
          }
          if (isO2) {
            emit([OP.BLOCK, VAL.REF, ...sleb128(TYPE_IDX.CONS)], 'block (result (ref $Cons)) ;; br_on_cast fused cons check');
            emitAtom(arg);
            emit([OP.GC_PREFIX, GC_BR_ON_CAST, 0x01, 0x00, HEAP.EQ, ...sleb128(TYPE_IDX.CONS)], '  br_on_cast 0 eqref (ref $Cons)');
            emit([OP.DROP], '  drop');
            emit([OP.I32_CONST, ...sleb128(ERR_STR.NOT_CONS)], `  i32.const ${ERR_STR.NOT_CONS}`);
            emit([OP.CALL, ...uleb128(RT.THROW_STR_ID)], '  call $rt_throw_str_id');
            emit([OP.DROP], '  drop');
            emit([OP.UNREACHABLE], '  unreachable');
            emit([OP.END], 'end');
            emit([OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), fieldIdx], `struct.get $Cons ${fieldIdx}`);
            return;
          }
          const tmpLoc = allocLocal(`$cons_chk_${locals.length}`);
          emitAtom(arg);
          emit([OP.LOCAL_TEE, ...uleb128(tmpLoc)], 'local.tee $cons_chk');
          emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CONS)], 'ref.test (ref $Cons)');
          emit([OP.I32_EQZ], 'i32.eqz');
          emit([OP.IF, 0x40], 'if ;; trap-free Shen error check');
          emit([OP.I32_CONST, ...sleb128(ERR_STR.NOT_CONS)], `  i32.const ${ERR_STR.NOT_CONS}`);
          emit([OP.CALL, ...uleb128(RT.THROW_STR_ID)], '  call $rt_throw_str_id');
          emit([OP.DROP], '  drop');
          emit([OP.END], 'end');
          emit([OP.LOCAL_GET, ...uleb128(tmpLoc)], 'local.get $cons_chk');
          emit([OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS)], 'ref.cast (ref $Cons)');
          emit([OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), fieldIdx], `struct.get $Cons ${fieldIdx}`);
        };

        const emitTestI32 = (t: L6_Test) => {
          if (t.kind === 'Atom') {
            emitAtom(t.atom);
            if (isO2) {
              emit([OP.GLOBAL_GET, ...uleb128(G_TRUE)], 'global.get $g_true');
              emit([OP.REF_EQ], 'ref.eq ;; inlined is_true');
            } else {
              emit([OP.CALL, ...uleb128(RT.IS_TRUE)], 'call $rt_is_true');
            }
            return;
          }
          if (t.kind === 'EqFast') {
            eqFastInstructions++;
            emitAtom(t.left);
            emitAtom(t.right);
            emit([OP.REF_EQ], `ref.eq ;; fused[${t.reason}] -> i32`);
            return;
          }
          const { prim, args } = t;
          if (prim === '<' || prim === '>' || prim === '<=' || prim === '>=') {
            const cmpOpCode = prim === '<' ? 0 : prim === '>' ? 1 : prim === '<=' ? 2 : 3;
            const i32Cmp = prim === '<' ? OP.I32_LT_S : prim === '>' ? OP.I32_GT_S : prim === '<=' ? OP.I32_LE_S : OP.I32_GE_S;
            const i32CmpName = prim === '<' ? 'i32.lt_s' : prim === '>' ? 'i32.gt_s' : prim === '<=' ? 'i32.le_s' : 'i32.ge_s';
            const [a, b] = args;
            if (b.tag === 'Num' && isI31Int(b.value) && a.tag !== 'Num') {
              emitAtom(a);
              emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
              emit([OP.IF, VAL.I32], 'if (result i32) ;; inline i31 cmp');
              emitAtom(a);
              emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], '  ref.cast (ref i31)');
              emit([OP.GC_PREFIX, GC.I31_GET_S], '  i31.get_s');
              emit([OP.I32_CONST, ...sleb128(b.value)], `  i32.const ${b.value}`);
              emit([i32Cmp], `  ${i32CmpName}`);
              emit([OP.ELSE], 'else');
              emitAtom(a); emitAtom(b);
              emit([OP.I32_CONST, cmpOpCode], `  i32.const ${cmpOpCode}`);
              emit([OP.CALL, ...uleb128(RT.CMP_I32)], '  call $rt_cmp_i32');
              emit([OP.END], 'end');
              return;
            }
            emitAtom(a); emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
            emitAtom(b); emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
            emit([OP.I32_AND], 'i32.and');
            emit([OP.IF, VAL.I32], 'if (result i32) ;; inline i31 cmp');
            emitAtom(a); emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], '  ref.cast (ref i31)'); emit([OP.GC_PREFIX, GC.I31_GET_S], '  i31.get_s');
            emitAtom(b); emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], '  ref.cast (ref i31)'); emit([OP.GC_PREFIX, GC.I31_GET_S], '  i31.get_s');
            emit([i32Cmp], `  ${i32CmpName}`);
            emit([OP.ELSE], 'else');
            emitAtom(a); emitAtom(b);
            emit([OP.I32_CONST, cmpOpCode], `  i32.const ${cmpOpCode}`);
            emit([OP.CALL, ...uleb128(RT.CMP_I32)], '  call $rt_cmp_i32');
            emit([OP.END], 'end');
            return;
          }
          if (prim === '=') {
            emitAtom(args[0]); emitAtom(args[1]);
            emit([OP.CALL, ...uleb128(RT.EQ_BOOL)], 'call $rt_eq_bool');
            return;
          }
          if (prim === 'cons?') {
            emitAtom(args[0]);
            emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CONS)], 'ref.test (ref $Cons) ;; fused');
            return;
          }
          if (prim === 'absvector?') {
            emitAtom(args[0]);
            emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.VEC)], 'ref.test (ref $Vec) ;; fused');
            return;
          }
          if (prim === 'string?') {
            emitAtom(args[0]);
            emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.STR)], 'ref.test (ref $Str) ;; fused');
            return;
          }
          if (prim === 'symbol?') {
            emitAtom(args[0]);
            emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.SYM)], 'ref.test (ref $Sym) ;; fused');
            return;
          }
          if (prim === 'empty?') {
            emitAtom(args[0]);
            emit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
            emit([OP.REF_EQ], 'ref.eq ;; fused empty?');
            return;
          }
          if (prim === 'number?') {
            const tLoc = allocLocal(`$numchk_${locals.length}`);
            emitAtom(args[0]);
            emit([OP.LOCAL_TEE, ...uleb128(tLoc)], 'local.tee $numchk');
            emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
            emit([OP.LOCAL_GET, ...uleb128(tLoc)], 'local.get $numchk');
            emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.FLOAT)], 'ref.test (ref $Float)');
            emit([OP.I32_OR], 'i32.or ;; fused number?');
            return;
          }
          if (prim === 'not') {
            emitAtom(args[0]);
            emit([OP.CALL, ...uleb128(RT.IS_TRUE)], 'call $rt_is_true');
            emit([OP.I32_EQZ], 'i32.eqz ;; fused not');
            return;
          }
          if (prim === 'integer?') {
            const tLoc = allocLocal(`$intchk_${locals.length}`);
            const fLoc = allocLocal(`$intchkf_${locals.length}`, [VAL.F64], 'f64');
            emitAtom(args[0]);
            emit([OP.LOCAL_TEE, ...uleb128(tLoc)], 'local.tee $intchk');
            emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
            emit([OP.IF, VAL.I32], 'if (result i32)');
            emit([OP.I32_CONST, 1], '  i32.const 1');
            emit([OP.ELSE], 'else');
            emit([OP.LOCAL_GET, ...uleb128(tLoc)], '  local.get $intchk');
            emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.FLOAT)], '  ref.test (ref $Float)');
            emit([OP.IF, VAL.I32], '  if (result i32)');
            emit([OP.LOCAL_GET, ...uleb128(tLoc)], '    local.get $intchk');
            emit([OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.FLOAT)], '    ref.cast (ref $Float)');
            emit([OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.FLOAT), 0], '    struct.get $Float 0');
            emit([OP.LOCAL_TEE, ...uleb128(fLoc)], '    local.tee $intchkf');
            emit([OP.LOCAL_GET, ...uleb128(fLoc)], '    local.get $intchkf');
            emit([OP.F64_SUB], '    f64.sub');
            emit([OP.F64_CONST, ...encodeF64(0)], '    f64.const 0');
            emit([OP.F64_EQ], '    f64.eq ;; finite');
            emit([OP.LOCAL_GET, ...uleb128(fLoc)], '    local.get $intchkf');
            emit([OP.LOCAL_GET, ...uleb128(fLoc)], '    local.get $intchkf');
            emit([OP.F64_TRUNC], '    f64.trunc');
            emit([OP.F64_EQ], '    f64.eq ;; trunc == val');
            emit([OP.I32_AND], '    i32.and');
            emit([OP.ELSE], '  else');
            emit([OP.I32_CONST, 0], '    i32.const 0');
            emit([OP.END], '  end');
            emit([OP.END], 'end ;; fused integer?');
            return;
          }
          emitPrim(prim, args);
          emit([OP.GLOBAL_GET, ...uleb128(G_TRUE)], 'global.get $g_true');
          emit([OP.REF_EQ], 'ref.eq');
        };

        const emitPrim = (prim: string, args: L6_Atom[]) => {
          switch (prim) {
            case '+':
              if (isO2) { emitInlineI31AddSub(true, args[0], args[1]); return; }
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.CALL, ...uleb128(RT.ADD)], 'call $rt_add');
              return;
            case '-':
              if (isO2) { emitInlineI31AddSub(false, args[0], args[1]); return; }
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.CALL, ...uleb128(RT.SUB)], 'call $rt_sub');
              return;
            case '*':
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.CALL, ...uleb128(RT.MUL)], 'call $rt_mul');
              return;
            case '/':
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.CALL, ...uleb128(RT.DIV)], 'call $rt_div');
              return;
            case '<':
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.I32_CONST, 0], 'i32.const 0');
              emit([OP.CALL, ...uleb128(RT.CMP)], 'call $rt_cmp ;; <');
              return;
            case '>':
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.I32_CONST, 1], 'i32.const 1');
              emit([OP.CALL, ...uleb128(RT.CMP)], 'call $rt_cmp ;; >');
              return;
            case '<=':
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.I32_CONST, 2], 'i32.const 2');
              emit([OP.CALL, ...uleb128(RT.CMP)], 'call $rt_cmp ;; <=');
              return;
            case '>=':
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.I32_CONST, 3], 'i32.const 3');
              emit([OP.CALL, ...uleb128(RT.CMP)], 'call $rt_cmp ;; >=');
              return;
            case '=':
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.CALL, ...uleb128(RT.EQ)], 'call $rt_eq');
              return;
            case 'cons':
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.CONS)], 'struct.new $Cons');
              return;
            case 'hd':
              emitConsAccess(args[0], 0);
              return;
            case 'tl':
              emitConsAccess(args[0], 1);
              return;
            case 'cons?':
              emitAtom(args[0]);
              emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CONS)], 'ref.test (ref $Cons)');
              emit([OP.CALL, ...uleb128(RT.JS_GET_BOOL)], 'call $js_get_bool');
              return;
            case 'absvector':
              emitAtom(args[0]);
              emit([OP.CALL, ...uleb128(RT.VEC_NEW)], 'call $rt_vec_new ;; checked');
              return;
            case '<-address':
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.CALL, ...uleb128(RT.VEC_GET)], 'call $rt_vec_get ;; bounds-checked');
              return;
            case 'address->':
              emitAtom(args[0]); emitAtom(args[1]); emitAtom(args[2]);
              emit([OP.CALL, ...uleb128(RT.VEC_SET)], 'call $rt_vec_set ;; bounds-checked');
              return;
            case 'absvector?':
              emitAtom(args[0]);
              emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.VEC)], 'ref.test (ref $Vec)');
              emit([OP.CALL, ...uleb128(RT.JS_GET_BOOL)], 'call $js_get_bool');
              return;
            case 'number?': {
              const tLoc = allocLocal(`$numchk_${locals.length}`);
              emitAtom(args[0]);
              emit([OP.LOCAL_TEE, ...uleb128(tLoc)], 'local.tee $numchk');
              emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
              emit([OP.LOCAL_GET, ...uleb128(tLoc)], 'local.get $numchk');
              emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.FLOAT)], 'ref.test (ref $Float)');
              emit([OP.I32_OR], 'i32.or');
              emit([OP.CALL, ...uleb128(RT.JS_GET_BOOL)], 'call $js_get_bool');
              return;
            }
            case 'string?':
              emitAtom(args[0]);
              emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.STR)], 'ref.test (ref $Str)');
              emit([OP.CALL, ...uleb128(RT.JS_GET_BOOL)], 'call $js_get_bool');
              return;
            case 'symbol?':
              emitAtom(args[0]);
              emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.SYM)], 'ref.test (ref $Sym)');
              emit([OP.CALL, ...uleb128(RT.JS_GET_BOOL)], 'call $js_get_bool');
              return;
            case 'empty?':
              emitAtom(args[0]);
              emit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
              emit([OP.REF_EQ], 'ref.eq');
              emit([OP.CALL, ...uleb128(RT.JS_GET_BOOL)], 'call $js_get_bool');
              return;
            case 'not':
              emitAtom(args[0]);
              emit([OP.CALL, ...uleb128(RT.IS_TRUE)], 'call $rt_is_true');
              emit([OP.I32_EQZ], 'i32.eqz');
              emit([OP.CALL, ...uleb128(RT.JS_GET_BOOL)], 'call $js_get_bool');
              return;
            case 'integer?': {
              const tLoc = allocLocal(`$intv_${locals.length}`);
              const fLoc = allocLocal(`$intvf_${locals.length}`, [VAL.F64], 'f64');
              emitAtom(args[0]);
              emit([OP.LOCAL_TEE, ...uleb128(tLoc)], 'local.tee $intv');
              emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
              emit([OP.IF, VAL.I32], 'if (result i32)');
              emit([OP.I32_CONST, 1], '  i32.const 1');
              emit([OP.ELSE], 'else');
              emit([OP.LOCAL_GET, ...uleb128(tLoc)], '  local.get $intv');
              emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.FLOAT)], '  ref.test (ref $Float)');
              emit([OP.IF, VAL.I32], '  if (result i32)');
              emit([OP.LOCAL_GET, ...uleb128(tLoc)], '    local.get $intv');
              emit([OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.FLOAT)], '    ref.cast (ref $Float)');
              emit([OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.FLOAT), 0], '    struct.get $Float 0');
              emit([OP.LOCAL_TEE, ...uleb128(fLoc)], '    local.tee $intvf');
              emit([OP.LOCAL_GET, ...uleb128(fLoc)], '    local.get $intvf');
              emit([OP.F64_SUB], '    f64.sub');
              emit([OP.F64_CONST, ...encodeF64(0)], '    f64.const 0');
              emit([OP.F64_EQ], '    f64.eq');
              emit([OP.LOCAL_GET, ...uleb128(fLoc)], '    local.get $intvf');
              emit([OP.LOCAL_GET, ...uleb128(fLoc)], '    local.get $intvf');
              emit([OP.F64_TRUNC], '    f64.trunc');
              emit([OP.F64_EQ], '    f64.eq');
              emit([OP.I32_AND], '    i32.and');
              emit([OP.ELSE], '  else');
              emit([OP.I32_CONST, 0], '    i32.const 0');
              emit([OP.END], '  end');
              emit([OP.END], 'end');
              emit([OP.CALL, ...uleb128(RT.JS_GET_BOOL)], 'call $js_get_bool');
              return;
            }
            case 'hash': {
              // Fast in-Wasm hash for $Sym and i31 keys with i31 Limit > 1; fallback to host.val_hash
              const kLoc = allocLocal(`$hk_${locals.length}`);
              const lLoc = allocLocal(`$hl_${locals.length}`);
              const limI = allocLocal(`$hlim_${locals.length}`, I32, 'i32');
              const hI = allocLocal(`$hh_${locals.length}`, I32, 'i32');
              emitAtom(args[0]);
              emit([OP.LOCAL_SET, ...uleb128(kLoc)], 'local.set $hk');
              emitAtom(args[1]);
              emit([OP.LOCAL_TEE, ...uleb128(lLoc)], 'local.tee $hl');
              emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
              emit([OP.IF, VAL.EQREF], 'if (result eqref)');
              emit([OP.LOCAL_GET, ...uleb128(lLoc)], '  local.get $hl');
              emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], '  ref.cast (ref i31)');
              emit([OP.GC_PREFIX, GC.I31_GET_S], '  i31.get_s');
              emit([OP.LOCAL_TEE, ...uleb128(limI)], '  local.tee $hlim');
              emit([OP.I32_CONST, ...sleb128(1)], '  i32.const 1');
              emit([OP.I32_GT_S], '  i32.gt_s');
              emit([OP.IF, VAL.EQREF], '  if (result eqref)');
              emit([OP.LOCAL_GET, ...uleb128(kLoc)], '    local.get $hk');
              emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.SYM)], '    ref.test (ref $Sym)');
              emit([OP.IF, VAL.EQREF], '    if (result eqref)');
              emit([OP.LOCAL_GET, ...uleb128(kLoc)], '      local.get $hk');
              emit([OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.SYM)], '      ref.cast (ref $Sym)');
              emit([OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.SYM), 0], '      struct.get $Sym 0');
              emit([OP.I32_CONST, ...sleb128(73244475)], '      i32.const 73244475');
              emit([OP.I32_MUL], '      i32.mul');
              emit([OP.I32_CONST, ...sleb128(0x7fffffff)], '      i32.const 0x7fffffff');
              emit([OP.I32_AND], '      i32.and');
              emit([OP.LOCAL_GET, ...uleb128(limI)], '      local.get $hlim');
              emit([OP.I32_REM_U], '      i32.rem_u');
              emit([OP.LOCAL_TEE, ...uleb128(hI)], '      local.tee $hh');
              emit([OP.I32_EQZ], '      i32.eqz');
              emit([OP.IF, VAL.I32], '      if (result i32)');
              emit([OP.I32_CONST, 1], '        i32.const 1');
              emit([OP.ELSE], '      else');
              emit([OP.LOCAL_GET, ...uleb128(hI)], '        local.get $hh');
              emit([OP.END], '      end');
              emit([OP.GC_PREFIX, GC.REF_I31], '      ref.i31');
              emit([OP.ELSE], '    else');
              emit([OP.LOCAL_GET, ...uleb128(kLoc)], '      local.get $hk');
              emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], '      ref.test (ref i31)');
              emit([OP.IF, VAL.EQREF], '      if (result eqref)');
              emit([OP.LOCAL_GET, ...uleb128(kLoc)], '        local.get $hk');
              emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], '        ref.cast (ref i31)');
              emit([OP.GC_PREFIX, GC.I31_GET_S], '        i31.get_s');
              emit([OP.I32_CONST, ...sleb128(73244475)], '        i32.const 73244475');
              emit([OP.I32_MUL], '        i32.mul');
              emit([OP.I32_CONST, ...sleb128(0x7fffffff)], '        i32.const 0x7fffffff');
              emit([OP.I32_AND], '        i32.and');
              emit([OP.LOCAL_GET, ...uleb128(limI)], '        local.get $hlim');
              emit([OP.I32_REM_U], '        i32.rem_u');
              emit([OP.LOCAL_TEE, ...uleb128(hI)], '        local.tee $hh');
              emit([OP.I32_EQZ], '        i32.eqz');
              emit([OP.IF, VAL.I32], '        if (result i32)');
              emit([OP.I32_CONST, 1], '          i32.const 1');
              emit([OP.ELSE], '        else');
              emit([OP.LOCAL_GET, ...uleb128(hI)], '          local.get $hh');
              emit([OP.END], '        end');
              emit([OP.GC_PREFIX, GC.REF_I31], '        ref.i31');
              emit([OP.ELSE], '      else');
              emit([OP.LOCAL_GET, ...uleb128(kLoc)], '        local.get $hk');
              emit([OP.LOCAL_GET, ...uleb128(lLoc)], '        local.get $hl');
              emit([OP.CALL, ...uleb128(IMP.VAL_HASH)], '        call $host.val_hash');
              emit([OP.END], '      end');
              emit([OP.END], '    end');
              emit([OP.ELSE], '  else');
              emit([OP.LOCAL_GET, ...uleb128(kLoc)], '    local.get $hk');
              emit([OP.LOCAL_GET, ...uleb128(lLoc)], '    local.get $hl');
              emit([OP.CALL, ...uleb128(IMP.VAL_HASH)], '    call $host.val_hash');
              emit([OP.END], '  end');
              emit([OP.ELSE], 'else');
              emit([OP.LOCAL_GET, ...uleb128(kLoc)], '  local.get $hk');
              emit([OP.LOCAL_GET, ...uleb128(lLoc)], '  local.get $hl');
              emit([OP.CALL, ...uleb128(IMP.VAL_HASH)], '  call $host.val_hash');
              emit([OP.END], 'end');
              return;
            }
            case 'shen-wasm.str-scan': {
              const m = args[0]?.tag === 'Num' ? Math.trunc(args[0].value) : -1;
              if (m >= 0) {
                emit([OP.I32_CONST, ...sleb128(m)], `i32.const ${m}`);
              } else {
                emitAtom(args[0]);
                emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], 'ref.cast (ref i31)');
                emit([OP.GC_PREFIX, GC.I31_GET_S], 'i31.get_s');
              }
              emitAtom(args[1]);
              emitAtom(args[2]);
              emit([OP.CALL, ...uleb128(IMP.STR_SCAN)], 'call $host.str_scan');
              return;
            }
            case 'cn':
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.CALL, ...uleb128(IMP.STR_CN)], 'call $host.str_cn');
              return;
            case 'pos':
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.CALL, ...uleb128(IMP.STR_POS)], 'call $host.str_pos');
              return;
            case 'hdstr':
              emitAtom(args[0]);
              emit([OP.I32_CONST, 0], 'i32.const 0');
              emit([OP.GC_PREFIX, GC.REF_I31], 'ref.i31');
              emit([OP.CALL, ...uleb128(IMP.STR_POS)], 'call $host.str_pos');
              return;
            case 'tlstr':
              emitAtom(args[0]);
              emit([OP.CALL, ...uleb128(IMP.STR_TLSTR)], 'call $host.str_tlstr');
              return;
            case 'str':
              emitAtom(args[0]);
              emit([OP.CALL, ...uleb128(IMP.VAL_TO_STR)], 'call $host.val_to_str');
              return;
            case 'string->n':
              emitAtom(args[0]);
              emit([OP.CALL, ...uleb128(IMP.STR_TO_N)], 'call $host.str_to_n');
              return;
            case 'n->string':
              emitAtom(args[0]);
              emit([OP.CALL, ...uleb128(IMP.N_TO_STR)], 'call $host.n_to_str');
              return;
            case 'intern':
              emitAtom(args[0]);
              emit([OP.CALL, ...uleb128(IMP.INTERN)], 'call $host.intern');
              return;
            case 'set':
              if (isO2) {
                const symValsCapMain = Math.max(16384, symbols.length * 2);
                if (!isDyn && args[0]?.tag === 'SymLit') {
                  const sid = internSym(args[0].name);
                  if (sid < symValsCapMain) {
                    const vLoc = allocLocal(`$setv_${locals.length}`);
                    emit([OP.GLOBAL_GET, ...uleb128(G_SYM_VALS)], 'global.get $g_sym_vals');
                    emit([OP.I32_CONST, ...sleb128(sid)], `i32.const ${sid} ;; '${args[0].name}`);
                    emitAtom(args[1]);
                    emit([OP.LOCAL_TEE, ...uleb128(vLoc)], 'local.tee $setv');
                    emit([OP.GC_PREFIX, GC.ARRAY_SET, ...uleb128(TYPE_IDX.VEC)], 'array.set $Vec');
                    emit([OP.LOCAL_GET, ...uleb128(vLoc)], 'local.get $setv');
                    return;
                  }
                }
                const sLoc = allocLocal(`$sets_${locals.length}`);
                const vLoc = allocLocal(`$setv_${locals.length}`);
                const idLoc = allocLocal(`$setid_${locals.length}`, I32, 'i32');
                emitAtom(args[0]);
                emit([OP.LOCAL_SET, ...uleb128(sLoc)], 'local.set $sets');
                emitAtom(args[1]);
                emit([OP.LOCAL_SET, ...uleb128(vLoc)], 'local.set $setv');
                emit([OP.LOCAL_GET, ...uleb128(sLoc)], 'local.get $sets');
                emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.SYM)], 'ref.test $Sym');
                emit([OP.IF, VAL.EQREF], 'if (result eqref)');
                emit([OP.LOCAL_GET, ...uleb128(sLoc)], '  local.get $sets');
                emit([OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.SYM)], '  ref.cast $Sym');
                emit([OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.SYM), 0], '  struct.get $Sym 0');
                emit([OP.LOCAL_TEE, ...uleb128(idLoc)], '  local.tee $setid');
                emit([OP.GLOBAL_GET, ...uleb128(G_SYM_VALS)], '  global.get $g_sym_vals');
                emit([OP.GC_PREFIX, GC.ARRAY_LEN], '  array.len');
                emit([OP.I32_LT_U], '  i32.lt_u');
                emit([OP.IF, VAL.EQREF], '  if (result eqref)');
                emit([OP.GLOBAL_GET, ...uleb128(G_SYM_VALS)], '    global.get $g_sym_vals');
                emit([OP.LOCAL_GET, ...uleb128(idLoc)], '    local.get $setid');
                emit([OP.LOCAL_GET, ...uleb128(vLoc)], '    local.get $setv');
                emit([OP.GC_PREFIX, GC.ARRAY_SET, ...uleb128(TYPE_IDX.VEC)], '    array.set $Vec');
                emit([OP.LOCAL_GET, ...uleb128(vLoc)], '    local.get $setv');
                emit([OP.ELSE], '  else');
                emit([OP.LOCAL_GET, ...uleb128(sLoc)], '    local.get $sets');
                emit([OP.LOCAL_GET, ...uleb128(vLoc)], '    local.get $setv');
                emit([OP.CALL, ...uleb128(IMP.GLOBAL_SET)], '    call $host.global_set');
                emit([OP.END], '  end');
                emit([OP.ELSE], 'else');
                emit([OP.LOCAL_GET, ...uleb128(sLoc)], '  local.get $sets');
                emit([OP.LOCAL_GET, ...uleb128(vLoc)], '  local.get $setv');
                emit([OP.CALL, ...uleb128(IMP.GLOBAL_SET)], '  call $host.global_set');
                emit([OP.END], 'end');
                return;
              }
              emitAtom(args[0]); emitAtom(args[1]);
              emit([OP.CALL, ...uleb128(IMP.GLOBAL_SET)], 'call $host.global_set');
              return;
            case 'value':
              if (isO2) {
                const symValsCapMain = Math.max(16384, symbols.length * 2);
                if (!isDyn && args[0]?.tag === 'SymLit') {
                  const sid = internSym(args[0].name);
                  if (sid < symValsCapMain) {
                    emit([OP.BLOCK, VAL.EQREF], 'block (result eqref)');
                    emit([OP.GLOBAL_GET, ...uleb128(G_SYM_VALS)], '  global.get $g_sym_vals');
                    emit([OP.I32_CONST, ...sleb128(sid)], `  i32.const ${sid} ;; '${args[0].name}`);
                    emit([OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.VEC)], '  array.get $Vec');
                    emit([OP.BR_ON_NON_NULL, ...uleb128(0)], '  br_on_non_null 0');
                    emitAtom(args[0]);
                    emit([OP.CALL, ...uleb128(IMP.GLOBAL_GET)], '  call $host.global_get');
                    emit([OP.END], 'end');
                    return;
                  }
                }
                const sLoc = allocLocal(`$vals_${locals.length}`);
                const idLoc = allocLocal(`$valid_${locals.length}`, I32, 'i32');
                emit([OP.BLOCK, VAL.EQREF], 'block (result eqref)');
                emitAtom(args[0]);
                emit([OP.LOCAL_TEE, ...uleb128(sLoc)], '  local.tee $vals');
                emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.SYM)], '  ref.test $Sym');
                emit([OP.IF, 0x40], '  if');
                emit([OP.LOCAL_GET, ...uleb128(sLoc)], '    local.get $vals');
                emit([OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.SYM)], '    ref.cast $Sym');
                emit([OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.SYM), 0], '    struct.get $Sym 0');
                emit([OP.LOCAL_TEE, ...uleb128(idLoc)], '    local.tee $valid');
                emit([OP.GLOBAL_GET, ...uleb128(G_SYM_VALS)], '    global.get $g_sym_vals');
                emit([OP.GC_PREFIX, GC.ARRAY_LEN], '    array.len');
                emit([OP.I32_LT_U], '    i32.lt_u');
                emit([OP.IF, 0x40], '    if');
                emit([OP.GLOBAL_GET, ...uleb128(G_SYM_VALS)], '      global.get $g_sym_vals');
                emit([OP.LOCAL_GET, ...uleb128(idLoc)], '      local.get $valid');
                emit([OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.VEC)], '      array.get $Vec');
                emit([OP.BR_ON_NON_NULL, ...uleb128(2)], '      br_on_non_null 2');
                emit([OP.END], '    end');
                emit([OP.END], '  end');
                emit([OP.LOCAL_GET, ...uleb128(sLoc)], '  local.get $vals');
                emit([OP.CALL, ...uleb128(IMP.GLOBAL_GET)], '  call $host.global_get');
                emit([OP.END], 'end');
                return;
              }
              emitAtom(args[0]);
              emit([OP.CALL, ...uleb128(IMP.GLOBAL_GET)], 'call $host.global_get');
              return;
            case 'simple-error':
              emitAtom(args[0]);
              if (isO2 && !isDyn) {
                emit([OP.CALL, ...uleb128(RT.THROW_ERR)], 'call $rt_throw_err ;; native Wasm throw $shen_err');
              } else {
                emit([OP.CALL, ...uleb128(IMP.SIMPLE_ERROR)], 'call $host.simple_error');
              }
              return;
            case 'error-to-string':
              emitAtom(args[0]);
              emit([OP.CALL, ...uleb128(RT.ERR_TO_STR)], 'call $rt_err_to_str ;; checked');
              return;
            case 'thaw':
              emitAtom(args[0]);
              emit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
              emit([OP.CALL, ...uleb128(RT.APPLY1)], 'call $rt_apply1 ;; thaw');
              return;
            case 'eval-kl':
              emitAtom(args[0]);
              emit([OP.CALL, ...uleb128(IMP.EVAL_KL)], 'call $host.eval_kl');
              return;
            case 'get-time':
              emitAtom(args[0]);
              emit([OP.CALL, ...uleb128(IMP.GET_TIME)], 'call $host.get_time');
              return;
            default: {
              const ioOp = (prim === 'pr' || prim === 'write-string') ? 1 : prim === 'write-byte' ? 2 : prim === 'read-byte' ? 3 : prim === 'open' ? 4 : 5;
              emit([OP.I32_CONST, ioOp], `i32.const ${ioOp}`);
              if (args[0]) emitAtom(args[0]); else emit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
              if (args[1]) emitAtom(args[1]); else emit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
              emit([OP.CALL, ...uleb128(IMP.IO_OP)], `call $host.io_op ;; ${prim}`);
            }
          }
        };

        // Pack captured environment ($parent_env if needed + live vars) onto Wasm stack as (ref null $Env)
        const emitPackEnv = (needsParentEnv: boolean, capturedVars: string[]) => {
          const totalSlots = (needsParentEnv ? 1 : 0) + capturedVars.length;
          if (totalSlots === 0) {
            emit([OP.REF_NULL, ...sleb128(TYPE_IDX.ENV)], '  ref.null $Env');
            return;
          }
          if (needsParentEnv) {
            const envLoc = localMap.get('$env');
            if (envLoc === undefined) throw new Error(`Codegen error: missing $env for continuation in ${cfg.fnName}`);
            emit([OP.LOCAL_GET, ...uleb128(envLoc)], '  local.get $env');
          }
          for (const v of capturedVars) {
            const loc = localMap.get(v);
            if (loc === undefined) throw new Error(`Codegen error: missing live var ${v} for continuation in ${cfg.fnName}`);
            emit([OP.LOCAL_GET, ...uleb128(loc)], `  local.get ${sanitizeWatName(v)}`);
          }
          emit(
            [OP.GC_PREFIX, GC.ARRAY_NEW_FIXED, ...uleb128(TYPE_IDX.ENV), ...uleb128(totalSlots)],
            `  array.new_fixed $Env ${totalSlots}`
          );
        };

        // Helper: create a shared $join_k function (emitted ONCE) + a thin $cont_k/$catch_k
        // trampoline when a continuation body itself contains unwind points. This eliminates
        // exponential 2^N code blowup on long sequential Let/(do ...) chains (e.g. Shen init.kl)
        // while keeping zero heap allocation on the fast path via return_call / call.
        const buildJoinAndContFns = (
          prefix: string,
          resumeVarName: string | null,
          needsParentEnv: boolean,
          capturedVars: string[],
          contBody: L6_AExpr
        ): {
          joinFnIdx: number;
          joinWatName: string;
          contFnIdx: number;
          contWatName: string;
        } => {
          const joinId = auxCounter++;
          const joinRawName = `${cfg.fnName}$join_${joinId}`;
          const joinWatName = sanitizeWatName(joinRawName);
          const joinSlot = auxFuncs.length;
          auxFuncs.push(null as unknown as WasmFuncDef);
          const joinFnIdx = auxBase + joinSlot;

          const jParams: number[][] = [];
          const jWatParams: string[] = [];
          const jInitMap = new Map<string, number>();
          let pIdx = 0;
          if (needsParentEnv) {
            jParams.push(refNullType(TYPE_IDX.ENV));
            jWatParams.push('(param $env (ref null $Env))');
            jInitMap.set('$env', pIdx++);
          }
          for (const v of capturedVars) {
            jParams.push(EQ);
            jWatParams.push(`(param ${sanitizeWatName(v)} eqref)`);
            jInitMap.set(v, pIdx++);
          }
          if (resumeVarName !== null) {
            jParams.push(EQ);
            jWatParams.push(`(param ${sanitizeWatName(resumeVarName)} eqref)`);
            jInitMap.set(resumeVarName, pIdx++);
          }

          const builtJoin = emitBodyIntoFunc({
            fnName: joinRawName,
            paramCount: pIdx,
            initialLocalMap: jInitMap,
            allowSelfLoop: false,
            selfParamNames: [],
            body: contBody,
          });

          auxFuncs[joinSlot] = {
            name: joinRawName,
            watName: joinWatName,
            kind: 'cont',
            params: jParams,
            results: [EQ],
            watParams: jWatParams,
            watResults: ['(result eqref)'],
            locals: builtJoin.locals,
            bodyBytes: builtJoin.bodyBytes,
            watLines: builtJoin.watLines,
            referencedAsFuncref: false,
          };

          // Thin $Fn1 trampoline that unpacks $k_env and tail-calls $join_k
          const contId = auxCounter++;
          const contRawName = `${cfg.fnName}$${prefix}_${contId}`;
          const contWatName = sanitizeWatName(contRawName);
          const contSlot = auxFuncs.length;
          auxFuncs.push(null as unknown as WasmFuncDef);
          const contFnIdx = auxBase + contSlot;

          const cBytes: number[] = [];
          const cWat: string[] = [];
          let slotIdx = 0;
          if (needsParentEnv) {
            cBytes.push(
              OP.LOCAL_GET, 0,
              OP.I32_CONST, ...sleb128(slotIdx++),
              OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.ENV),
              OP.GC_PREFIX, GC.REF_CAST_NULL, ...sleb128(TYPE_IDX.ENV)
            );
            cWat.push('local.get $k_env', 'i32.const 0', 'array.get $Env', 'ref.cast (ref null $Env)');
          }
          for (let i = 0; i < capturedVars.length; i++) {
            cBytes.push(
              OP.LOCAL_GET, 0,
              OP.I32_CONST, ...sleb128(slotIdx++),
              OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.ENV)
            );
            cWat.push('local.get $k_env', `i32.const ${slotIdx - 1}`, 'array.get $Env');
          }
          if (resumeVarName !== null) {
            cBytes.push(OP.LOCAL_GET, 1);
            cWat.push('local.get $val');
          }
          cBytes.push(OP.RETURN_CALL, ...uleb128(joinFnIdx), OP.END);
          cWat.push(`return_call ${joinWatName}`);

          auxFuncs[contSlot] = {
            name: contRawName,
            watName: contWatName,
            kind: 'cont',
            params: [refNullType(TYPE_IDX.ENV), EQ],
            results: [EQ],
            watParams: ['(param $k_env (ref null $Env))', '(param $val eqref)'],
            watResults: ['(result eqref)'],
            locals: [],
            bodyBytes: cBytes,
            watLines: cWat,
            referencedAsFuncref: true,
          };

          return { joinFnIdx, joinWatName, contFnIdx, contWatName };
        };

        // Helper: create a continuation ($cont_k) or catch ($catch_k) function of type $Fn1
        const buildContinuationFn = (
          prefix: string,
          resumeVarName: string | null,
          needsParentEnv: boolean,
          capturedVars: string[],
          contBody: L6_AExpr | { handlerExpr: L6_Atom }
        ): { fnIdx: number; watName: string } => {
          const id = auxCounter++;
          const rawName = `${cfg.fnName}$${prefix}_${id}`;
          const watName = sanitizeWatName(rawName);
          const auxSlot = auxFuncs.length;
          auxFuncs.push(null as unknown as WasmFuncDef);
          const fnIdx = auxBase + auxSlot;

          if ('handlerExpr' in contBody) {
            const hLocalMap = new Map<string, number>();
            const hLocals: Array<{ type: number[]; watType: string; name: string }> = [];
            const hBytes: number[] = [];
            const hWat: string[] = [];
            const hEmit = (b: number[], w: string) => {
              hBytes.push(...b);
              if (w) hWat.push(w);
              totalInstrs++;
            };
            let slotIdx = 0;
            if (needsParentEnv) {
              const pLoc = 2 + hLocals.length;
              hLocals.push({ type: refNullType(TYPE_IDX.ENV), watType: '(ref null $Env)', name: '$parent_env' });
              hLocalMap.set('$env', pLoc);
              hEmit([OP.LOCAL_GET, 0], 'local.get $k_env');
              hEmit([OP.I32_CONST, ...sleb128(slotIdx++)], 'i32.const 0');
              hEmit([OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.ENV)], 'array.get $Env');
              hEmit([OP.GC_PREFIX, GC.REF_CAST_NULL, ...sleb128(TYPE_IDX.ENV)], 'ref.cast (ref null $Env)');
              hEmit([OP.LOCAL_SET, ...uleb128(pLoc)], 'local.set $parent_env');
            }
            for (const v of capturedVars) {
              const vLoc = 2 + hLocals.length;
              hLocals.push({ type: EQ, watType: 'eqref', name: v });
              hLocalMap.set(v, vLoc);
              hEmit([OP.LOCAL_GET, 0], 'local.get $k_env');
              hEmit([OP.I32_CONST, ...sleb128(slotIdx++)], `i32.const ${slotIdx - 1}`);
              hEmit([OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.ENV)], 'array.get $Env');
              hEmit([OP.LOCAL_SET, ...uleb128(vLoc)], `local.set ${sanitizeWatName(v)}`);
            }
            // Emit handlerExpr atom using hLocalMap
            const ha = contBody.handlerExpr;
            if (ha.tag === 'VarRef') {
              hEmit([OP.LOCAL_GET, ...uleb128(hLocalMap.get(ha.name)!)], `local.get ${sanitizeWatName(ha.name)}`);
            } else if (ha.tag === 'EnvRef') {
              hEmit([OP.LOCAL_GET, ...uleb128(hLocalMap.get('$env')!)], 'local.get $parent_env');
              hEmit([OP.I32_CONST, ...sleb128(ha.index)], `i32.const ${ha.index}`);
              hEmit([OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.ENV)], 'array.get $Env');
            } else if (ha.tag === 'Nil') {
              hEmit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
            } else if (ha.tag === 'SymLit') {
              hEmit([OP.GLOBAL_GET, ...uleb128(symGlobalIdx(ha.name))], `global.get $sym_${internSym(ha.name)}`);
            } else {
              hEmit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
            }
            hEmit([OP.LOCAL_GET, 1], 'local.get $err');
            hEmit([OP.RETURN_CALL, ...uleb128(RT.APPLY1)], 'return_call $rt_apply1');
            hEmit([OP.END], '');

            auxFuncs[auxSlot] = {
              name: rawName,
              watName,
              kind: 'cont',
              params: [refNullType(TYPE_IDX.ENV), EQ],
              results: [EQ],
              watParams: ['(param $k_env (ref null $Env))', '(param $err eqref)'],
              watResults: ['(result eqref)'],
              locals: hLocals,
              bodyBytes: hBytes,
              watLines: hWat,
              referencedAsFuncref: true,
            };
            return { fnIdx, watName };
          }

          const initMap = new Map<string, number>();
          if (resumeVarName !== null) {
            initMap.set(resumeVarName, 1);
          }

          const built = emitBodyIntoFunc({
            fnName: cfg.fnName,
            paramCount: 2,
            initialLocalMap: initMap,
            allowSelfLoop: false,
            selfParamNames: [],
            body: contBody,
            prelude: (kEmit, kAlloc) => {
              let slotIdx = 0;
              if (needsParentEnv) {
                const pLoc = kAlloc('$env', refNullType(TYPE_IDX.ENV), '(ref null $Env)');
                kEmit([OP.LOCAL_GET, 0], 'local.get $k_env');
                kEmit([OP.I32_CONST, ...sleb128(slotIdx++)], 'i32.const 0');
                kEmit([OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.ENV)], 'array.get $Env');
                kEmit([OP.GC_PREFIX, GC.REF_CAST_NULL, ...sleb128(TYPE_IDX.ENV)], 'ref.cast (ref null $Env)');
                kEmit([OP.LOCAL_SET, ...uleb128(pLoc)], 'local.set $env');
              }
              for (const v of capturedVars) {
                const vLoc = kAlloc(v);
                kEmit([OP.LOCAL_GET, 0], 'local.get $k_env');
                kEmit([OP.I32_CONST, ...sleb128(slotIdx++)], `i32.const ${slotIdx - 1}`);
                kEmit([OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.ENV)], 'array.get $Env');
                kEmit([OP.LOCAL_SET, ...uleb128(vLoc)], `local.set ${sanitizeWatName(v)}`);
              }
            },
          });

          auxFuncs[auxSlot] = {
            name: rawName,
            watName,
            kind: 'cont',
            params: [refNullType(TYPE_IDX.ENV), EQ],
            results: [EQ],
            watParams: [
              '(param $k_env (ref null $Env))',
              `(param ${resumeVarName ? sanitizeWatName(resumeVarName) : '$resume'} eqref)`,
            ],
            watResults: ['(result eqref)'],
            locals: built.locals,
            bodyBytes: built.bodyBytes,
            watLines: built.watLines,
            referencedAsFuncref: true,
          };
          return { fnIdx, watName };
        };

        let loopDepth = 0;

        const emitCExpr = (c: L6_CExpr, tailPos: boolean) => {
          switch (c.tag) {
            case 'Atom':
              emitAtom(c.atom);
              break;
            case 'EqFast':
              eqFastInstructions++;
              emitAtom(c.left);
              emitAtom(c.right);
              emit([OP.REF_EQ], `ref.eq ;; specialized[${c.reason}]`);
              emit([OP.CALL, ...uleb128(RT.JS_GET_BOOL)], 'call $js_get_bool');
              break;
            case 'MakeClosure': {
              const targetIdx = userFnIdx.get(c.fnId);
              if (targetIdx === undefined) throw new Error(`Codegen error: missing closure fn ${c.fnId}`);
              if (isO2 && c.captures.length === 0) {
                const gIdx = internZeroCapClosure(targetIdx);
                emit([OP.GLOBAL_GET, ...uleb128(gIdx)], `global.get $clos_${targetIdx} ;; zero-capture singleton`);
                break;
              }
              closureAllocations++;
              emit([OP.REF_FUNC, ...uleb128(targetIdx)], `ref.func ${sanitizeWatName(c.fnId)}`);
              if (c.captures.length === 0) {
                emit([OP.REF_NULL, ...sleb128(TYPE_IDX.ENV)], 'ref.null $Env');
              } else {
                for (const cap of c.captures) emitAtom(cap);
                emit(
                  [OP.GC_PREFIX, GC.ARRAY_NEW_FIXED, ...uleb128(TYPE_IDX.ENV), ...uleb128(c.captures.length)],
                  `array.new_fixed $Env ${c.captures.length}`
                );
              }
              emit([OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.CLOSURE)], 'struct.new $Closure');
              break;
            }
            case 'TrapCall':
              emitAtom(c.thunk);
              emitAtom(c.handler);
              emit([OP.CALL, ...uleb128(IMP.TRAP_CALL)], 'call $host.trap_call');
              break;
            case 'TryInline': {
              if (isO2 && c.errVar !== null && c.handlerBody && !usesVarInAExpr(c.handlerBody, c.errVar)) {
                const handlerBody = c.handlerBody;
                const emitNullBranch = (emitTryCall: () => void, label: string) => {
                  const rawName = `$trap_v_${locals.length}`;
                  const tvLoc = allocLocal(rawName);
                  const tvName = sanitizeWatName(rawName);
                  emitTryCall();
                  emit([OP.LOCAL_TEE, ...uleb128(tvLoc)], `local.tee ${tvName}`);
                  emit([OP.REF_IS_NULL], `ref.is_null ;; zero-throw trap-error (${label})`);
                  emit([OP.IF, VAL.EQREF], 'if (result eqref)');
                  loopDepth++;
                  consCacheStack.push(new Map());
                  emitAExpr(handlerBody, tailPos);
                  consCacheStack.pop();
                  emit([OP.ELSE], 'else');
                  emit([OP.LOCAL_GET, ...uleb128(tvLoc)], `  local.get ${tvName}`);
                  loopDepth--;
                  emit([OP.END], 'end');
                  trapBranchesInlined++;
                };

                if (c.body.tag === 'Halt' && c.body.expr.tag === 'PrimCall') {
                  const { prim, args } = c.body.expr;
                  if ((prim === 'hd' || prim === 'tl') && args.length === 1) {
                    const rawName = `$trap_v_${locals.length}`;
                    const tvLoc = allocLocal(rawName);
                    const tvName = sanitizeWatName(rawName);
                    emitAtom(args[0]);
                    emit([OP.LOCAL_TEE, ...uleb128(tvLoc)], `local.tee ${tvName}`);
                    emit(
                      [OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CONS)],
                      `ref.test (ref $Cons) ;; zero-throw trap-error (${prim})`
                    );
                    emit([OP.IF, VAL.EQREF], 'if (result eqref)');
                    emit([OP.LOCAL_GET, ...uleb128(tvLoc)], `  local.get ${tvName}`);
                    emit([OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS)], '  ref.cast (ref $Cons)');
                    emit(
                      [OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), prim === 'hd' ? 0 : 1],
                      `  struct.get $Cons ${prim === 'hd' ? 0 : 1}`
                    );
                    emit([OP.ELSE], 'else');
                    loopDepth++;
                    consCacheStack.push(new Map());
                    emitAExpr(handlerBody, tailPos);
                    consCacheStack.pop();
                    loopDepth--;
                    emit([OP.END], 'end');
                    trapBranchesInlined++;
                    break;
                  }
                  if (prim === '<-address' && args.length === 2) {
                    emitNullBranch(() => {
                      emitAtom(args[0]);
                      emitAtom(args[1]);
                      emit([OP.CALL, ...uleb128(RT.VEC_TRY_GET)], 'call $rt_vec_try_get');
                    }, '<-address');
                    break;
                  }
                  if (prim === 'value' && args.length === 1) {
                    emitNullBranch(() => {
                      if (isO2) {
                        const sLoc = allocLocal(`$tvals_${locals.length}`);
                        const idLoc = allocLocal(`$tvalid_${locals.length}`, I32, 'i32');
                        emit([OP.BLOCK, VAL.EQREF], 'block (result eqref)');
                        emitAtom(args[0]);
                        emit([OP.LOCAL_TEE, ...uleb128(sLoc)], '  local.tee $tvals');
                        emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.SYM)], '  ref.test $Sym');
                        emit([OP.IF, 0x40], '  if');
                        emit([OP.LOCAL_GET, ...uleb128(sLoc)], '    local.get $tvals');
                        emit([OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.SYM)], '    ref.cast $Sym');
                        emit([OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.SYM), 0], '    struct.get $Sym 0');
                        emit([OP.LOCAL_TEE, ...uleb128(idLoc)], '    local.tee $tvalid');
                        emit([OP.GLOBAL_GET, ...uleb128(G_SYM_VALS)], '    global.get $g_sym_vals');
                        emit([OP.GC_PREFIX, GC.ARRAY_LEN], '    array.len');
                        emit([OP.I32_LT_U], '    i32.lt_u');
                        emit([OP.IF, 0x40], '    if');
                        emit([OP.GLOBAL_GET, ...uleb128(G_SYM_VALS)], '      global.get $g_sym_vals');
                        emit([OP.LOCAL_GET, ...uleb128(idLoc)], '      local.get $tvalid');
                        emit([OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.VEC)], '      array.get $Vec');
                        emit([OP.BR, ...uleb128(2)], '      br 2');
                        emit([OP.END], '    end');
                        emit([OP.END], '  end');
                        emit([OP.LOCAL_GET, ...uleb128(sLoc)], '  local.get $tvals');
                        emit([OP.CALL, ...uleb128(IMP.GLOBAL_TRY_GET)], '  call $host.global_try_get');
                        emit([OP.END], 'end');
                      } else {
                        emitAtom(args[0]);
                        emit([OP.CALL, ...uleb128(IMP.GLOBAL_TRY_GET)], 'call $host.global_try_get');
                      }
                    }, 'value');
                    break;
                  }
                  if (prim === 'pos' && args.length === 2) {
                    emitNullBranch(() => {
                      emitAtom(args[0]);
                      emitAtom(args[1]);
                      emit([OP.CALL, ...uleb128(IMP.STR_TRY_POS)], 'call $host.str_try_pos');
                    }, 'pos');
                    break;
                  }
                  if (prim === 'tlstr' && args.length === 1) {
                    emitNullBranch(() => {
                      emitAtom(args[0]);
                      emit([OP.CALL, ...uleb128(IMP.STR_TRY_TLSTR)], 'call $host.str_try_tlstr');
                    }, 'tlstr');
                    break;
                  }
                  if (prim === 'string->n' && args.length === 1) {
                    emitNullBranch(() => {
                      emitAtom(args[0]);
                      emit([OP.CALL, ...uleb128(IMP.STR_TRY_TO_N)], 'call $host.str_try_to_n');
                    }, 'string->n');
                    break;
                  }
                  if (prim === 'simple-error' && args.length === 1 && c.handlerBody) {
                    // Lexical simple-error inside TryInline with unused error var:
                    // skip $Err allocation and Wasm throw/try_table completely!
                    emitAExpr(c.handlerBody, tailPos);
                    break;
                  }
                } else if (
                  c.body.tag === 'Let' &&
                  c.body.init.tag === 'PrimCall' &&
                  c.body.init.prim === 'pos' &&
                  c.body.init.args.length === 2 &&
                  c.body.body.tag === 'Halt' &&
                  c.body.body.expr.tag === 'PrimCall' &&
                  c.body.body.expr.prim === 'string->n' &&
                  c.body.body.expr.args.length === 1 &&
                  c.body.body.expr.args[0].tag === 'VarRef' &&
                  c.body.body.expr.args[0].name === c.body.name
                ) {
                  const posArgs = c.body.init.args;
                  emitNullBranch(() => {
                    emitAtom(posArgs[0]);
                    emitAtom(posArgs[1]);
                    emit([OP.CALL, ...uleb128(IMP.STR_TRY_BYTE_AT)], 'call $host.str_try_byte_at');
                  }, 'string->n+pos');
                  break;
                }
              }

              tryTableCount++;
              const bodyCanUnwind = deepCalls && aExprCanUnwind(c.body);
              emit([OP.BLOCK, VAL.EQREF], 'block $try_done (result eqref)');
              emit([OP.BLOCK, VAL.EQREF], '  block $try_catch (result eqref)');
              emit(
                [OP.TRY_TABLE, VAL.EQREF, 0x01, 0x00, ...uleb128(TAG_IDX.SHEN_ERR), 0x00],
                '    try_table (result eqref) (catch $shen_err $try_catch)'
              );
              loopDepth += 3;
              consCacheStack.push(new Map());
              emitAExpr(c.body, false);
              consCacheStack.pop();
              loopDepth -= 2;
              emit([OP.END], '    end ;; try_table');

              let sharedHandlerJoin: {
                joinFnIdx: number;
                joinWatName: string;
                needsEnv: boolean;
                capturedVars: string[];
              } | null = null;

              if (bodyCanUnwind) {
                unwindPoints++;
                const outVars = new Set<string>();
                const needsEnv = { value: false };
                let catchRef: { fnIdx: number; watName: string };
                if (c.handlerBody) {
                  const bound = new Set<string>(c.errVar !== null ? [c.errVar] : []);
                  collectFreeA(c.handlerBody, bound, outVars, needsEnv);
                  const capturedVars = Array.from(outVars);
                  if (aExprCanUnwind(c.handlerBody)) {
                    const jc = buildJoinAndContFns('catch', c.errVar, needsEnv.value, capturedVars, c.handlerBody);
                    catchRef = { fnIdx: jc.contFnIdx, watName: jc.contWatName };
                    sharedHandlerJoin = {
                      joinFnIdx: jc.joinFnIdx,
                      joinWatName: jc.joinWatName,
                      needsEnv: needsEnv.value,
                      capturedVars,
                    };
                  } else {
                    catchRef = buildContinuationFn('catch', c.errVar, needsEnv.value, capturedVars, c.handlerBody);
                  }
                } else {
                  collectFreeAtom(c.handlerExpr!, new Set(), outVars, needsEnv);
                  const capturedVars = Array.from(outVars);
                  catchRef = buildContinuationFn('catch', null, needsEnv.value, capturedVars, { handlerExpr: c.handlerExpr! });
                }
                const capturedVars = Array.from(outVars);
                const tryResLoc = allocLocal(`$try_res_${locals.length}`);
                emit([OP.LOCAL_TEE, ...uleb128(tryResLoc)], '    local.tee $try_res');
                emit([OP.GLOBAL_GET, ...uleb128(G_UNWIND)], '    global.get $g_unwind');
                emit([OP.REF_EQ], '    ref.eq');
                emit([OP.IF, 0x40], '    if ;; unwind across try_table -> push catch frame');
                emit([OP.REF_FUNC, ...uleb128(catchRef.fnIdx)], `      ref.func ${catchRef.watName}`);
                emitPackEnv(needsEnv.value, capturedVars);
                emit([OP.I32_CONST, 1], '      i32.const 1 ;; is_catch');
                emit([OP.CALL, ...uleb128(RT.PUSH_FRAME)], '      call $rt_push_frame');
                emit([OP.END], '    end');
                emit([OP.LOCAL_GET, ...uleb128(tryResLoc)], '    local.get $try_res');
              }

              emit([OP.BR, 1], '    br $try_done');
              emit([OP.END], '  end ;; $try_catch (caught $Err on stack)');
              if (sharedHandlerJoin) {
                const eLoc = c.errVar !== null ? allocLocal(c.errVar) : -1;
                if (eLoc !== -1) {
                  emit([OP.LOCAL_SET, ...uleb128(eLoc)], `  local.set ${sanitizeWatName(c.errVar!)}`);
                } else {
                  emit([OP.DROP], '  drop');
                }
                if (sharedHandlerJoin.needsEnv) {
                  emit([OP.LOCAL_GET, ...uleb128(localMap.get('$env')!)], '  local.get $env');
                }
                for (const v of sharedHandlerJoin.capturedVars) {
                  emit([OP.LOCAL_GET, ...uleb128(localMap.get(v)!)], `  local.get ${sanitizeWatName(v)}`);
                }
                if (eLoc !== -1) {
                  emit([OP.LOCAL_GET, ...uleb128(eLoc)], `  local.get ${sanitizeWatName(c.errVar!)}`);
                }
                if (tailPos) {
                  tailCallInstructions++;
                  emit([OP.RETURN_CALL, ...uleb128(sharedHandlerJoin.joinFnIdx)], `  return_call ${sharedHandlerJoin.joinWatName}`);
                } else {
                  emit([OP.CALL, ...uleb128(sharedHandlerJoin.joinFnIdx)], `  call ${sharedHandlerJoin.joinWatName}`);
                }
              } else if (c.errVar !== null && c.handlerBody) {
                const eLoc = allocLocal(c.errVar);
                emit([OP.LOCAL_SET, ...uleb128(eLoc)], `  local.set ${sanitizeWatName(c.errVar)}`);
                consCacheStack.push(new Map());
                emitAExpr(c.handlerBody, tailPos);
                consCacheStack.pop();
              } else if (c.handlerBody) {
                emit([OP.DROP], '  drop');
                consCacheStack.push(new Map());
                emitAExpr(c.handlerBody, tailPos);
                consCacheStack.pop();
              } else if (c.handlerExpr) {
                const eLoc = getTmpErr();
                emit([OP.LOCAL_SET, ...uleb128(eLoc)], '  local.set $tmp_err');
                emitAtom(c.handlerExpr);
                emit([OP.LOCAL_GET, ...uleb128(eLoc)], '  local.get $tmp_err');
                emit([OP.CALL, ...uleb128(RT.APPLY1)], '  call $rt_apply1');
              }
              loopDepth -= 1;
              emit([OP.END], 'end ;; $try_done');
              break;
            }
            case 'PrimCall':
              emitPrim(c.prim, c.args);
              break;
            case 'DirectCall': {
              if (cfg.allowSelfLoop && c.tail && c.fn === cfg.fnName) {
                tailCallInstructions++;
                const updates: number[] = [];
                for (let i = 0; i < c.args.length; i++) {
                  const a = c.args[i];
                  if (a.tag === 'VarRef' && localMap.get(a.name) === i) continue;
                  emitAtom(a);
                  updates.push(i);
                }
                for (let k = updates.length - 1; k >= 0; k--) {
                  const pIdx = updates[k];
                  emit([OP.LOCAL_SET, ...uleb128(pIdx)], `local.set ${sanitizeWatName(cfg.selfParamNames[pIdx])}`);
                }
                emit([OP.BR, ...uleb128(loopDepth)], 'br $self ;; self-TCO loop');
                break;
              }
              for (const a of c.args) emitAtom(a);
              const targetIdx = userFnIdx.get(c.fn) ?? extFnIdx.get(c.fn);
              if (targetIdx === undefined) throw new Error(`Codegen error: unresolved direct call target ${c.fn}`);
              if (c.tail && !cfg.trmc) {
                tailCallInstructions++;
                if (cfg.canUnwind && isDyn) {
                  emit([OP.GLOBAL_GET, ...uleb128(G_FUEL)], 'global.get $g_fuel');
                  emit([OP.I32_CONST, 1], 'i32.const 1');
                  emit([OP.I32_ADD], 'i32.add');
                  emit([OP.GLOBAL_SET, ...uleb128(G_FUEL)], 'global.set $g_fuel');
                }
                emit([OP.RETURN_CALL, ...uleb128(targetIdx)], `return_call ${sanitizeWatName(c.fn)}`);
              } else {
                emit([OP.CALL, ...uleb128(targetIdx)], `call ${sanitizeWatName(c.fn)}`);
              }
              break;
            }
            case 'ClosureCall': {
              const cLoc = getTmpClos();
              if (isO2) {
                emit([OP.BLOCK, VAL.REF, ...sleb128(TYPE_IDX.CLOSURE)], 'block (result (ref $Closure)) ;; br_on_cast fused closure check');
                emitAtom(c.callee);
                emit([OP.GC_PREFIX, GC_BR_ON_CAST, 0x01, 0x00, HEAP.EQ, ...sleb128(TYPE_IDX.CLOSURE)], '  br_on_cast 0 eqref (ref $Closure)');
                emit([OP.DROP], '  drop');
                emit([OP.I32_CONST, ...sleb128(ERR_STR.NOT_CLOSURE)], `  i32.const ${ERR_STR.NOT_CLOSURE}`);
                emit([OP.CALL, ...uleb128(RT.THROW_STR_ID)], '  call $rt_throw_str_id');
                emit([OP.DROP], '  drop');
                emit([OP.UNREACHABLE], '  unreachable');
                emit([OP.END], 'end');
              } else if (c.callee.tag === 'VarRef') {
                emitAtom(c.callee);
                emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CLOSURE)], 'ref.test (ref $Closure)');
                emit([OP.I32_EQZ], 'i32.eqz');
                emit([OP.IF, 0x40], 'if ;; trap-free closure check');
                emit([OP.I32_CONST, ...sleb128(ERR_STR.NOT_CLOSURE)], `  i32.const ${ERR_STR.NOT_CLOSURE}`);
                emit([OP.CALL, ...uleb128(RT.THROW_STR_ID)], '  call $rt_throw_str_id');
                emit([OP.DROP], '  drop');
                emit([OP.END], 'end');
                emitAtom(c.callee);
                emit([OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CLOSURE)], 'ref.cast (ref $Closure)');
              } else {
                const chkLoc = allocLocal(`$clos_chk_${locals.length}`);
                emitAtom(c.callee);
                emit([OP.LOCAL_TEE, ...uleb128(chkLoc)], 'local.tee $clos_chk');
                emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CLOSURE)], 'ref.test (ref $Closure)');
                emit([OP.I32_EQZ], 'i32.eqz');
                emit([OP.IF, 0x40], 'if ;; trap-free closure check');
                emit([OP.I32_CONST, ...sleb128(ERR_STR.NOT_CLOSURE)], `  i32.const ${ERR_STR.NOT_CLOSURE}`);
                emit([OP.CALL, ...uleb128(RT.THROW_STR_ID)], '  call $rt_throw_str_id');
                emit([OP.DROP], '  drop');
                emit([OP.END], 'end');
                emit([OP.LOCAL_GET, ...uleb128(chkLoc)], 'local.get $clos_chk');
                emit([OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CLOSURE)], 'ref.cast (ref $Closure)');
              }
              emit([OP.LOCAL_TEE, ...uleb128(cLoc)], 'local.tee $tmp_clos');
              emit([OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CLOSURE), 1], 'struct.get $Closure 1 ;; env');
              emitAtom(c.arg);
              emit([OP.LOCAL_GET, ...uleb128(cLoc)], 'local.get $tmp_clos');
              emit([OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CLOSURE), 0], 'struct.get $Closure 0 ;; fn');
              if (c.tail && !cfg.trmc) {
                tailCallInstructions++;
                if (cfg.canUnwind && isDyn) {
                  emit([OP.GLOBAL_GET, ...uleb128(G_FUEL)], 'global.get $g_fuel');
                  emit([OP.I32_CONST, 1], 'i32.const 1');
                  emit([OP.I32_ADD], 'i32.add');
                  emit([OP.GLOBAL_SET, ...uleb128(G_FUEL)], 'global.set $g_fuel');
                }
                emit([OP.RETURN_CALL_REF, ...uleb128(TYPE_IDX.FN1)], 'return_call_ref $Fn1');
              } else {
                emit([OP.CALL_REF, ...uleb128(TYPE_IDX.FN1)], 'call_ref $Fn1');
              }
              break;
            }
            case 'If': {
              // O2: Unboxed i31 fast-path with branchless select for untyped 2-arg comparisons
              // e.g. (if (> X Y) X Y) -> returns original eqref without re-boxing!
              if (
                isO2 &&
                c.test.kind === 'PrimTest' &&
                (c.test.prim === '<' || c.test.prim === '>' || c.test.prim === '<=' || c.test.prim === '>=') &&
                c.test.args.length === 2 &&
                c.conseq.tag === 'Halt' &&
                c.conseq.expr.tag === 'Atom' &&
                c.alt.tag === 'Halt' &&
                c.alt.expr.tag === 'Atom' &&
                (c.test.args[0].tag === 'VarRef' || (c.test.args[0].tag === 'Num' && Number.isInteger(c.test.args[0].value))) &&
                (c.test.args[1].tag === 'VarRef' || (c.test.args[1].tag === 'Num' && Number.isInteger(c.test.args[1].value)))
              ) {
                const a0 = c.test.args[0];
                const a1 = c.test.args[1];
                const cmpOp =
                  c.test.prim === '<' ? OP.I32_LT_S :
                  c.test.prim === '>' ? OP.I32_GT_S :
                  c.test.prim === '<=' ? OP.I32_LE_S : OP.I32_GE_S;
                const cmpWat =
                  c.test.prim === '<' ? 'i32.lt_s' :
                  c.test.prim === '>' ? 'i32.gt_s' :
                  c.test.prim === '<=' ? 'i32.le_s' : 'i32.ge_s';

                emitAtom(a0);
                emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
                emitAtom(a1);
                emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
                emit([OP.I32_AND], 'i32.and');
                emit([OP.IF, VAL.EQREF], 'if (result eqref) ;; i31 branchless select fast-path');
                emitAtom(c.conseq.expr.atom);
                emitAtom(c.alt.expr.atom);
                emitAtom(a0);
                emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], '  ref.cast (ref i31)');
                emit([OP.GC_PREFIX, GC.I31_GET_S], '  i31.get_s');
                emitAtom(a1);
                emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], '  ref.cast (ref i31)');
                emit([OP.GC_PREFIX, GC.I31_GET_S], '  i31.get_s');
                emit([cmpOp], `  ${cmpWat}`);
                emit([OP.SELECT_T, 0x01, VAL.EQREF], '  select (result eqref)');
                emit([OP.ELSE], 'else');
                emitTestI32(c.test);
                emit([OP.IF, VAL.EQREF], '  if (result eqref)');
                emitAtom(c.conseq.expr.atom);
                emit([OP.ELSE], '  else');
                emitAtom(c.alt.expr.atom);
                emit([OP.END], '  end');
                emit([OP.END], 'end');
                break;
              }

              emitTestI32(c.test);
              emit([OP.IF, VAL.EQREF], 'if (result eqref)');
              loopDepth++;
              consCacheStack.push(new Map());
              const provenCons =
                isO2 &&
                c.test.kind === 'PrimTest' &&
                c.test.prim === 'cons?' &&
                c.test.args.length === 1 &&
                c.test.args[0].tag === 'VarRef'
                  ? new Set([c.test.args[0].name])
                  : new Set<string>();
              knownConsStack.push(provenCons);
              emitAExpr(c.conseq, tailPos);
              knownConsStack.pop();
              consCacheStack.pop();
              emit([OP.ELSE], 'else');
              consCacheStack.push(new Map());
              knownConsStack.push(new Set());
              emitAExpr(c.alt, tailPos);
              knownConsStack.pop();
              consCacheStack.pop();
              loopDepth--;
              emit([OP.END], 'end');
              break;
            }
          }
        };

        const emitAExpr = (a: L6_AExpr, tailPos: boolean) => {
          if (cfg.trmc && tailPos && isTrmcLet(cfg.fnName, a) && a.tag === 'Let' && a.init.tag === 'DirectCall' && a.body.tag === 'Halt' && a.body.expr.tag === 'PrimCall') {
            tailCallInstructions++;
            const headAtom = a.body.expr.args[0];
            emitAtom(headAtom);
            emit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
            emit([OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.CONS)], 'struct.new $Cons ;; TRMC cell');
            emit([OP.LOCAL_SET, ...uleb128(trmcCellLoc)], 'local.set $trmc_cell');

            emit([OP.LOCAL_GET, ...uleb128(trmcPrevLoc)], 'local.get $trmc_prev');
            emit([OP.REF_IS_NULL], 'ref.is_null');
            emit([OP.IF, 0x40], 'if ;; TRMC first cell');
            emit([OP.LOCAL_GET, ...uleb128(trmcCellLoc)], '  local.get $trmc_cell');
            emit([OP.LOCAL_SET, ...uleb128(trmcHeadLoc)], '  local.set $trmc_head');
            emit([OP.ELSE], 'else ;; TRMC link prev.tl = cell');
            emit([OP.LOCAL_GET, ...uleb128(trmcPrevLoc)], '  local.get $trmc_prev');
            emit([OP.LOCAL_GET, ...uleb128(trmcCellLoc)], '  local.get $trmc_cell');
            emit([OP.GC_PREFIX, GC.STRUCT_SET, ...uleb128(TYPE_IDX.CONS), 1], '  struct.set $Cons 1');
            emit([OP.END], 'end');
            emit([OP.LOCAL_GET, ...uleb128(trmcCellLoc)], 'local.get $trmc_cell');
            emit([OP.LOCAL_SET, ...uleb128(trmcPrevLoc)], 'local.set $trmc_prev');

            const updates: number[] = [];
            for (let i = 0; i < a.init.args.length; i++) {
              const arg = a.init.args[i];
              if (arg.tag === 'VarRef' && localMap.get(arg.name) === i) continue;
              emitAtom(arg);
              updates.push(i);
            }
            for (let k = updates.length - 1; k >= 0; k--) {
              const pIdx = updates[k];
              emit([OP.LOCAL_SET, ...uleb128(pIdx)], `local.set ${sanitizeWatName(cfg.selfParamNames[pIdx])}`);
            }
            emit([OP.BR, ...uleb128(loopDepth)], 'br $self ;; TRMC loop');
            return;
          }
          if (a.tag === 'Halt') {
            emitCExpr(a.expr, tailPos);
          } else if (deepCalls && cExprCanUnwind(a.init)) {
            unwindPoints++;
            const outVars = new Set<string>();
            const needsEnv = { value: false };
            collectFreeA(a.body, new Set([a.name]), outVars, needsEnv);
            const capturedVars = Array.from(outVars);

            if (aExprCanUnwind(a.body)) {
              // O(N) linear continuation factoring: emit a.body ONCE in $join_k
              // and tail-call it on the fast path with zero heap allocation!
              const jc = buildJoinAndContFns('cont', a.name, needsEnv.value, capturedVars, a.body);
              emitCExpr(a.init, false);
              const lIdx = allocLocal(a.name);
              emit([OP.LOCAL_TEE, ...uleb128(lIdx)], `local.tee ${sanitizeWatName(a.name)}`);
              emit([OP.GLOBAL_GET, ...uleb128(G_UNWIND)], 'global.get $g_unwind');
              emit([OP.REF_EQ], 'ref.eq');
              emit([OP.IF, VAL.EQREF], 'if (result eqref) ;; unwind -> spill continuation');
              emit([OP.REF_FUNC, ...uleb128(jc.contFnIdx)], `  ref.func ${jc.contWatName}`);
              emitPackEnv(needsEnv.value, capturedVars);
              emit([OP.I32_CONST, 0], '  i32.const 0');
              emit([OP.CALL, ...uleb128(RT.PUSH_FRAME)], '  call $rt_push_frame');
              emit([OP.GLOBAL_GET, ...uleb128(G_UNWIND)], '  global.get $g_unwind');
              emit([OP.ELSE], 'else');
              if (needsEnv.value) {
                emit([OP.LOCAL_GET, ...uleb128(localMap.get('$env')!)], '  local.get $env');
              }
              for (const v of capturedVars) {
                emit([OP.LOCAL_GET, ...uleb128(localMap.get(v)!)], `  local.get ${sanitizeWatName(v)}`);
              }
              emit([OP.LOCAL_GET, ...uleb128(lIdx)], `  local.get ${sanitizeWatName(a.name)}`);
              if (tailPos) {
                tailCallInstructions++;
                emit([OP.RETURN_CALL, ...uleb128(jc.joinFnIdx)], `  return_call ${jc.joinWatName}`);
              } else {
                emit([OP.CALL, ...uleb128(jc.joinFnIdx)], `  call ${jc.joinWatName}`);
              }
              emit([OP.END], 'end');
            } else {
              // Leaf continuation (0 inner unwinds): inline fast path for maximum speed!
              const contRef = buildContinuationFn('cont', a.name, needsEnv.value, capturedVars, a.body);
              emitCExpr(a.init, false);
              const lIdx = allocLocal(a.name);
              emit([OP.LOCAL_TEE, ...uleb128(lIdx)], `local.tee ${sanitizeWatName(a.name)}`);
              emit([OP.GLOBAL_GET, ...uleb128(G_UNWIND)], 'global.get $g_unwind');
              emit([OP.REF_EQ], 'ref.eq');
              emit([OP.IF, VAL.EQREF], 'if (result eqref) ;; unwind -> spill continuation');
              emit([OP.REF_FUNC, ...uleb128(contRef.fnIdx)], `  ref.func ${contRef.watName}`);
              emitPackEnv(needsEnv.value, capturedVars);
              emit([OP.I32_CONST, 0], '  i32.const 0');
              emit([OP.CALL, ...uleb128(RT.PUSH_FRAME)], '  call $rt_push_frame');
              emit([OP.GLOBAL_GET, ...uleb128(G_UNWIND)], '  global.get $g_unwind');
              emit([OP.ELSE], 'else');
              loopDepth++;
              consCacheStack.push(new Map());
              emitAExpr(a.body, tailPos);
              consCacheStack.pop();
              loopDepth--;
              emit([OP.END], 'end');
            }
          } else if (
            isO2 &&
            a.init.tag === 'MakeClosure' &&
            a.body.tag === 'Halt' &&
            a.body.expr.tag === 'ClosureCall' &&
            a.body.expr.callee.tag === 'VarRef' &&
            a.body.expr.callee.name === a.name &&
            !(a.body.expr.arg.tag === 'VarRef' && a.body.expr.arg.name === a.name)
          ) {
            // Direct closure-call beta-reduction: skip $Closure allocation & call_ref
            const targetIdx = userFnIdx.get(a.init.fnId);
            if (targetIdx === undefined) throw new Error(`Codegen error: missing closure fn ${a.init.fnId}`);
            if (a.init.captures.length === 0) {
              emit([OP.REF_NULL, ...sleb128(TYPE_IDX.ENV)], 'ref.null $Env ;; beta-reduced closure');
            } else {
              for (const cap of a.init.captures) emitAtom(cap);
              emit(
                [OP.GC_PREFIX, GC.ARRAY_NEW_FIXED, ...uleb128(TYPE_IDX.ENV), ...uleb128(a.init.captures.length)],
                `array.new_fixed $Env ${a.init.captures.length} ;; beta-reduced closure`
              );
            }
            emitAtom(a.body.expr.arg);
            if (a.body.expr.tail && !cfg.trmc) {
              tailCallInstructions++;
              if (cfg.canUnwind && isDyn) {
                emit([OP.GLOBAL_GET, ...uleb128(G_FUEL)], 'global.get $g_fuel');
                emit([OP.I32_CONST, 1], 'i32.const 1');
                emit([OP.I32_ADD], 'i32.add');
                emit([OP.GLOBAL_SET, ...uleb128(G_FUEL)], 'global.set $g_fuel');
              }
              emit([OP.RETURN_CALL, ...uleb128(targetIdx)], `return_call ${sanitizeWatName(a.init.fnId)} ;; beta-reduced`);
            } else {
              emit([OP.CALL, ...uleb128(targetIdx)], `call ${sanitizeWatName(a.init.fnId)} ;; beta-reduced`);
            }
          } else {
            emitCExpr(a.init, false);
            const lIdx = allocLocal(a.name);
            emit([OP.LOCAL_SET, ...uleb128(lIdx)], `local.set ${sanitizeWatName(a.name)}`);
            emitAExpr(a.body, tailPos);
          }
        };

        if (cfg.prelude) {
          cfg.prelude(emit, allocLocal);
        }

        if (cfg.wrapInDrive) {
          const savedLoc = allocLocal('$saved_stk', refNullType(TYPE_IDX.FRAME), '(ref null $Frame)');
          emit([OP.GLOBAL_GET, ...uleb128(G_STACK)], 'global.get $g_stack');
          emit([OP.LOCAL_SET, ...uleb128(savedLoc)], 'local.set $saved_stk');
          emit([OP.REF_NULL, ...sleb128(TYPE_IDX.FRAME)], 'ref.null $Frame');
          emit([OP.GLOBAL_SET, ...uleb128(G_STACK)], 'global.set $g_stack');
          emit([OP.I32_CONST, ...sleb128(DEFAULT_FUEL)], `i32.const ${DEFAULT_FUEL}`);
          emit([OP.GLOBAL_SET, ...uleb128(G_FUEL)], 'global.set $g_fuel');
          emitAExpr(cfg.body, false);
          emit([OP.LOCAL_GET, ...uleb128(savedLoc)], 'local.get $saved_stk');
          emit([OP.RETURN_CALL, ...uleb128(RT.DRIVE)], 'return_call $rt_drive');
        } else if (cfg.allowSelfLoop) {
          emit([OP.LOOP, VAL.EQREF], 'loop $self (result eqref)');
          emitAExpr(cfg.body, true);
          emit([OP.END], 'end ;; $self');
          if (cfg.trmc) {
            emit([OP.LOCAL_SET, ...uleb128(trmcResLoc)], 'local.set $trmc_res');
            emit([OP.LOCAL_GET, ...uleb128(trmcPrevLoc)], 'local.get $trmc_prev');
            emit([OP.REF_IS_NULL], 'ref.is_null');
            emit([OP.IF, VAL.EQREF], 'if (result eqref) ;; TRMC epilogue');
            emit([OP.LOCAL_GET, ...uleb128(trmcResLoc)], '  local.get $trmc_res');
            emit([OP.ELSE], 'else');
            emit([OP.LOCAL_GET, ...uleb128(trmcPrevLoc)], '  local.get $trmc_prev');
            emit([OP.LOCAL_GET, ...uleb128(trmcResLoc)], '  local.get $trmc_res');
            emit([OP.GC_PREFIX, GC.STRUCT_SET, ...uleb128(TYPE_IDX.CONS), 1], '  struct.set $Cons 1');
            emit([OP.LOCAL_GET, ...uleb128(trmcHeadLoc)], '  local.get $trmc_head');
            emit([OP.END], 'end');
          }
        } else {
          emitAExpr(cfg.body, true);
        }
        if (cfg.canUnwind && isDyn) {
          emit([OP.GLOBAL_GET, ...uleb128(G_FUEL)], 'global.get $g_fuel');
          emit([OP.I32_CONST, 1], 'i32.const 1');
          emit([OP.I32_ADD], 'i32.add');
          emit([OP.GLOBAL_SET, ...uleb128(G_FUEL)], 'global.set $g_fuel');
        }
        emit([OP.END], '');

        return {
          locals,
          bodyBytes: bytes,
          watLines: wat.filter((l) => l.length > 0),
        };
      };

      const hasSelfTail = (fnName: string, a: L6_AExpr): boolean => {
        if (a.tag === 'Let') return hasSelfTail(fnName, a.body);
        const c = a.expr;
        if (c.tag === 'DirectCall') return c.tail && c.fn === fnName;
        if (c.tag === 'If') return hasSelfTail(fnName, c.conseq) || hasSelfTail(fnName, c.alt);
        if (c.tag === 'TryInline') return c.handlerBody ? hasSelfTail(fnName, c.handlerBody) : false;
        return false;
      };

      // Helper: build a tiny $entry_fn trampoline that unpacks args from $Env and tail-calls $fn
      const buildEntryResumeFn = (fn: L6_Function, targetFnIdx: number): { fnIdx: number; watName: string } => {
        const id = auxCounter++;
        const rawName = `${fn.name}$resume_${id}`;
        const watName = sanitizeWatName(rawName);
        const auxSlot = auxFuncs.length;
        auxFuncs.push(null as unknown as WasmFuncDef);
        const fnIdx = auxBase + auxSlot;

        const rBytes: number[] = [];
        const rWat: string[] = [];
        let slotIdx = 0;
        if (fn.hasEnv) {
          rBytes.push(
            OP.LOCAL_GET, 0,
            OP.I32_CONST, ...sleb128(slotIdx++),
            OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.ENV),
            OP.GC_PREFIX, GC.REF_CAST_NULL, ...sleb128(TYPE_IDX.ENV)
          );
          rWat.push('local.get $k_env', 'i32.const 0', 'array.get $Env', 'ref.cast (ref null $Env)');
        }
        for (let pi = 0; pi < fn.params.length; pi++) {
          rBytes.push(
            OP.LOCAL_GET, 0,
            OP.I32_CONST, ...sleb128(slotIdx++),
            OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.ENV)
          );
          rWat.push('local.get $k_env', `i32.const ${slotIdx - 1}`, 'array.get $Env');
        }
        rBytes.push(OP.RETURN_CALL, ...uleb128(targetFnIdx), OP.END);
        rWat.push(`return_call ${sanitizeWatName(fn.name)}`);

        auxFuncs[auxSlot] = {
          name: rawName,
          watName,
          kind: 'cont',
          params: [refNullType(TYPE_IDX.ENV), EQ],
          results: [EQ],
          watParams: ['(param $k_env (ref null $Env))', '(param $_ eqref)'],
          watResults: ['(result eqref)'],
          locals: [],
          bodyBytes: rBytes,
          watLines: rWat,
          referencedAsFuncref: true,
        };
        return { fnIdx, watName };
      };

      // Emit all user/lifted polymorphic eqref functions
      const userFuncs: WasmFuncDef[] = prog.functions.map((fn) => {
        const initMap = new Map<string, number>();
        const params: number[][] = [];
        const watParams: string[] = [];

        let paramIdx = 0;
        if (fn.hasEnv) {
          params.push(refNullType(TYPE_IDX.ENV));
          watParams.push('(param $env (ref null $Env))');
          initMap.set('$env', paramIdx++);
        }
        for (const p of fn.params) {
          params.push(EQ);
          watParams.push(`(param ${sanitizeWatName(p)} eqref)`);
          initMap.set(p, paramIdx++);
        }

        const useTrmc = trmcFns.has(fn.name);
        const useSelfLoop = useTrmc || (isO2 && !fn.hasEnv && fn.params.length > 0 && hasSelfTail(fn.name, fn.body));
        const fnCanUnwind = needsFuelFns.has(fn.name);
        const targetFnIdx = userFnIdx.get(fn.name)!;
        const workerSpec = !redefinable && isO2 && fn.kind === 'defun' && workerIdx.has(fn.name)
          ? prog.i32Workers[fn.name]
          : undefined;

        const built = emitBodyIntoFunc({
          fnName: fn.name,
          paramCount: paramIdx,
          initialLocalMap: initMap,
          allowSelfLoop: useSelfLoop,
          trmc: useTrmc,
          selfParamNames: fn.params,
          body: fn.body,
          wrapInDrive: deepCalls && fn.kind === 'entry',
          canUnwind: fnCanUnwind,
          prelude: (emit) => {
            // 1. Mutable function cell check (allows REPL redefinition & tracking of compiled kernel defuns!)
            if (redefinable && fn.kind === 'defun') {
              const slot = dynSlotMap.get(fn.name)!;
              const dynGlobal = dynGlobalBase + slot;
              emit([OP.GLOBAL_GET, ...uleb128(dynGlobal)], `global.get $dyn_${slot}`);
              emit([OP.I32_CONST, 0], 'i32.const 0');
              emit([OP.I32_GE_S], 'i32.ge_s');
              emit([OP.IF, 0x40], 'if ;; dispatch to redefined REPL function');
              emit([OP.GLOBAL_GET, ...uleb128(dynGlobal)], `  global.get $dyn_${slot}`);
              for (let pi = 0; pi < fn.params.length; pi++) {
                emit([OP.LOCAL_GET, ...uleb128(pi)], `  local.get ${sanitizeWatName(fn.params[pi])}`);
              }
              emit(
                [OP.GC_PREFIX, GC.ARRAY_NEW_FIXED, ...uleb128(TYPE_IDX.VEC), ...uleb128(fn.params.length)],
                `  array.new_fixed $Vec ${fn.params.length}`
              );
              emit([OP.CALL, ...uleb128(IMP.EVAL_CALL_DYN)], '  call $host.eval_call_dyn');
              emit([OP.RETURN], '  return');
              emit([OP.END], 'end');
            }

            // 2. Fuel check for deep non-tail calls (zero cost on leaf & tail-only functions!)
            if (fnCanUnwind) {
              const resumeRef = buildEntryResumeFn(fn, targetFnIdx);
              emit([OP.GLOBAL_GET, ...uleb128(G_FUEL)], 'global.get $g_fuel');
              emit([OP.I32_CONST, 1], 'i32.const 1');
              emit([OP.I32_SUB], 'i32.sub');
              emit([OP.GLOBAL_SET, ...uleb128(G_FUEL)], 'global.set $g_fuel');
              emit([OP.GLOBAL_GET, ...uleb128(G_FUEL)], 'global.get $g_fuel');
              emit([OP.I32_CONST, 0], 'i32.const 0');
              emit([OP.I32_LE_S], 'i32.le_s');
              emit([OP.IF, 0x40], 'if ;; fuel exhausted -> unwind Wasm stack to $rt_drive');
              emit([OP.REF_FUNC, ...uleb128(resumeRef.fnIdx)], `  ref.func ${resumeRef.watName}`);
              if (paramIdx === 0) {
                emit([OP.REF_NULL, ...sleb128(TYPE_IDX.ENV)], '  ref.null $Env');
              } else {
                for (let pi = 0; pi < paramIdx; pi++) {
                  emit([OP.LOCAL_GET, ...uleb128(pi)], `  local.get ${pi}`);
                }
                emit(
                  [OP.GC_PREFIX, GC.ARRAY_NEW_FIXED, ...uleb128(TYPE_IDX.ENV), ...uleb128(paramIdx)],
                  `  array.new_fixed $Env ${paramIdx}`
                );
              }
              emit([OP.I32_CONST, 0], '  i32.const 0');
              emit([OP.REF_NULL, ...sleb128(TYPE_IDX.FRAME)], '  ref.null $Frame');
              emit([OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.FRAME)], '  struct.new $Frame');
              emit([OP.GLOBAL_SET, ...uleb128(G_PENDING)], '  global.set $g_pending');
              emit([OP.GLOBAL_GET, ...uleb128(G_UNWIND)], '  global.get $g_unwind');
              emit([OP.RETURN], '  return');
              emit([OP.END], 'end');
            }

            // 3. O2 Fast Entry Dispatch into unboxed $fn$i32 worker (with unboxed $fn$f64 fallback on $i31_overflow or $Float args)
            if (workerSpec) {
              const wIdx = workerIdx.get(fn.name)!;
              const f64WIdx = f64WorkerIdx.get(fn.name)!;
              for (let pi = 0; pi < fn.params.length; pi++) {
                emit([OP.LOCAL_GET, ...uleb128(pi)], `local.get ${sanitizeWatName(fn.params[pi])}`);
                emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
                if (pi > 0) emit([OP.I32_AND], 'i32.and');
              }
              emit([OP.IF, 0x40], 'if ;; fast-path dispatch to unboxed i32 worker');
              emit([OP.BLOCK, 0x40], '  block $bail_overflow');
              emit(
                [OP.TRY_TABLE, VAL.EQREF, 0x01, 0x00, ...uleb128(TAG_IDX.I31_OVERFLOW), 0x00],
                '    try_table (result eqref) (catch $i31_overflow $bail_overflow)'
              );
              for (let pi = 0; pi < fn.params.length; pi++) {
                emit([OP.LOCAL_GET, ...uleb128(pi)], `      local.get ${sanitizeWatName(fn.params[pi])}`);
                emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], '      ref.cast (ref i31)');
                emit([OP.GC_PREFIX, GC.I31_GET_S], '      i31.get_s');
              }
              emit([OP.CALL, ...uleb128(wIdx)], `      call ${sanitizeWatName(fn.name + '$i32')}`);
              if (workerSpec.returnKind === 'i32') {
                emit([OP.GC_PREFIX, GC.REF_I31], '      ref.i31');
              }
              emit([OP.END], '    end');
              emit([OP.RETURN], '    return');
              emit([OP.END], '  end ;; $bail_overflow -> dispatch to unboxed f64 worker');
              for (let pi = 0; pi < fn.params.length; pi++) {
                emit([OP.LOCAL_GET, ...uleb128(pi)], `  local.get ${sanitizeWatName(fn.params[pi])}`);
                emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], '  ref.cast (ref i31)');
                emit([OP.GC_PREFIX, GC.I31_GET_S], '  i31.get_s');
                emit([OP.F64_CONVERT_I32_S], '  f64.convert_i32_s');
              }
              if (workerSpec.returnKind === 'eqref') {
                tailCallInstructions++;
                emit([OP.RETURN_CALL, ...uleb128(f64WIdx)], `  return_call ${sanitizeWatName(fn.name + '$f64')}`);
              } else {
                emit([OP.CALL, ...uleb128(f64WIdx)], `  call ${sanitizeWatName(fn.name + '$f64')}`);
                emit([OP.CALL, ...uleb128(RT.FROM_F64)], '  call $rt_from_f64');
                emit([OP.RETURN], '  return');
              }
              emit([OP.ELSE], 'else ;; secondary fast-path for numeric $Float/i31 args -> unboxed f64 worker');
              for (let pi = 0; pi < fn.params.length; pi++) {
                emit([OP.LOCAL_GET, ...uleb128(pi)], `  local.get ${sanitizeWatName(fn.params[pi])}`);
                emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], '  ref.test (ref i31)');
                emit([OP.LOCAL_GET, ...uleb128(pi)], `  local.get ${sanitizeWatName(fn.params[pi])}`);
                emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.FLOAT)], '  ref.test (ref $Float)');
                emit([OP.I32_OR], '  i32.or');
                if (pi > 0) emit([OP.I32_AND], '  i32.and');
              }
              emit([OP.IF, 0x40], '  if ;; all numeric args -> direct f64 worker');
              for (let pi = 0; pi < fn.params.length; pi++) {
                emit([OP.LOCAL_GET, ...uleb128(pi)], `    local.get ${sanitizeWatName(fn.params[pi])}`);
                emit([OP.CALL, ...uleb128(RT.TO_F64)], '    call $rt_to_f64');
              }
              if (workerSpec.returnKind === 'eqref') {
                tailCallInstructions++;
                emit([OP.RETURN_CALL, ...uleb128(f64WIdx)], `    return_call ${sanitizeWatName(fn.name + '$f64')}`);
              } else {
                emit([OP.CALL, ...uleb128(f64WIdx)], `    call ${sanitizeWatName(fn.name + '$f64')}`);
                emit([OP.CALL, ...uleb128(RT.FROM_F64)], '    call $rt_from_f64');
                emit([OP.RETURN], '    return');
              }
              emit([OP.END], '  end');
              emit([OP.END], 'end');
            }
          },
        });

        return {
          name: fn.name,
          watName: sanitizeWatName(fn.name),
          exportName: fn.kind === 'entry' ? 'main' : fn.kind === 'defun' ? `fn:${fn.name}` : undefined,
          kind: fn.kind,
          params,
          results: [EQ],
          watParams,
          watResults: ['(result eqref)'],
          locals: built.locals,
          bodyBytes: built.bodyBytes,
          watLines: built.watLines,
          referencedAsFuncref: fn.hasEnv,
        };
      });

      const hasWorkerSelfTail = (a: L6_AExpr, selfName: string): boolean => {
        if (a.tag === 'Let') return hasWorkerSelfTail(a.body, selfName);
        const c = a.expr;
        if (c.tag === 'DirectCall') return c.tail && c.fn === selfName;
        if (c.tag === 'If') return hasWorkerSelfTail(c.conseq, selfName) || hasWorkerSelfTail(c.alt, selfName);
        return false;
      };

      // Emit O2 Sound Unboxed i32 Worker Functions ($fn$i32)
      const workerFuncs: WasmFuncDef[] = workerSpecs.map((spec) => {
        const fn = fnMap.get(spec.fnName)!;
        const localMap = new Map<string, number>();
        const params: number[][] = [];
        const watParams: string[] = [];
        fn.params.forEach((p, idx) => {
          params.push(I32);
          watParams.push(`(param ${sanitizeWatName(p)} i32)`);
          localMap.set(p, idx);
        });

        const locals: Array<{ type: number[]; watType: string; name: string }> = [];
        const allocI32 = (name: string): number => {
          const idx = fn.params.length + locals.length;
          locals.push({ type: I32, watType: 'i32', name: name === '$ov' ? '$ov' : sanitizeWatName(name) });
          localMap.set(name, idx);
          return idx;
        };
        let ovTmp = -1;
        const getOvTmp = () => {
          if (ovTmp === -1) ovTmp = allocI32('$ov');
          return ovTmp;
        };

        const bytes: number[] = [];
        const wat: string[] = [];
        const emit = (b: number[], w: string) => {
          bytes.push(...b);
          if (w) wat.push(w);
          totalInstrs++;
        };

        const emitI32Atom = (a: L6_Atom) => {
          if (a.tag === 'Num') {
            emit([OP.I32_CONST, ...sleb128(a.value)], `i32.const ${a.value}`);
          } else if (a.tag === 'VarRef') {
            const idx = localMap.get(a.name)!;
            emit([OP.LOCAL_GET, ...uleb128(idx)], `local.get ${sanitizeWatName(a.name)}`);
          } else {
            throw new Error(`Unexpected non-i32 atom ${a.tag} in i32 worker ${spec.fnName}`);
          }
        };

        const emitBoxedAtom = (a: L6_Atom) => {
          if (a.tag === 'Bool') {
            emit([OP.GLOBAL_GET, ...uleb128(a.value ? G_TRUE : G_FALSE)], `global.get ${a.value ? '$g_true' : '$g_false'}`);
          } else if (a.tag === 'Nil') {
            emit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
          } else if (a.tag === 'SymLit') {
            emit([OP.GLOBAL_GET, ...uleb128(symGlobalIdx(a.name))], `global.get $sym_${internSym(a.name)}`);
          } else {
            throw new Error(`Unexpected atom ${a.tag} in eqref-returning i32 worker`);
          }
        };

        const emitI32Test = (t: L6_Test) => {
          if (t.kind === 'EqFast') {
            emitI32Atom(t.left);
            emitI32Atom(t.right);
            emit([OP.I32_EQ], 'i32.eq');
            return;
          }
          if (t.kind === 'PrimTest') {
            emitI32Atom(t.args[0]);
            emitI32Atom(t.args[1]);
            const op =
              t.prim === '<' ? OP.I32_LT_S :
              t.prim === '>' ? OP.I32_GT_S :
              t.prim === '<=' ? OP.I32_LE_S :
              t.prim === '>=' ? OP.I32_GE_S : OP.I32_EQ;
            const opName =
              t.prim === '<' ? 'i32.lt_s' :
              t.prim === '>' ? 'i32.gt_s' :
              t.prim === '<=' ? 'i32.le_s' :
              t.prim === '>=' ? 'i32.ge_s' : 'i32.eq';
            emit([op], opName);
            return;
          }
          throw new Error(`Unexpected test kind ${t.kind} in i32 worker`);
        };

        const emitCheckedAddSub = (isAdd: boolean, a: L6_Atom, b: L6_Atom) => {
          const tmp = getOvTmp();
          emitI32Atom(a);
          emitI32Atom(b);
          emit([isAdd ? OP.I32_ADD : OP.I32_SUB], isAdd ? 'i32.add' : 'i32.sub');
          emit([OP.LOCAL_TEE, ...uleb128(tmp)], 'local.tee $ov');
          emit([OP.I32_CONST, 1], 'i32.const 1');
          emit([OP.I32_SHL], 'i32.shl');
          emit([OP.I32_CONST, 1], 'i32.const 1');
          emit([OP.I32_SHR_S], 'i32.shr_s');
          emit([OP.LOCAL_GET, ...uleb128(tmp)], 'local.get $ov');
          emit([OP.I32_NE], 'i32.ne');
          emit([OP.IF, 0x40], 'if');
          emit([OP.THROW, ...uleb128(TAG_IDX.I31_OVERFLOW)], '  throw $i31_overflow');
          emit([OP.END], 'end');
          emit([OP.LOCAL_GET, ...uleb128(tmp)], 'local.get $ov');
        };

        const retValByte = spec.returnKind === 'i32' ? VAL.I32 : VAL.EQREF;
        const retWatStr = spec.returnKind === 'i32' ? 'i32' : 'eqref';

        const useWorkerSelfLoop = hasWorkerSelfTail(fn.body, fn.name);
        let wLoopDepth = 0;

        const emitWorkerC = (c: L6_CExpr, needI32: boolean) => {
          if (c.tag === 'Atom') {
            if (needI32) emitI32Atom(c.atom);
            else emitBoxedAtom(c.atom);
            return;
          }
          if (c.tag === 'PrimCall') {
            emitCheckedAddSub(c.prim === '+', c.args[0], c.args[1]);
            return;
          }
          if (c.tag === 'TryInline' && c.handlerBody) {
            tryTableCount++;
            emit([OP.BLOCK, VAL.I32], 'block $try_done (result i32)');
            emit([OP.BLOCK, VAL.EQREF], '  block $try_catch (result eqref)');
            emit(
              [OP.TRY_TABLE, VAL.I32, 0x01, 0x00, ...uleb128(TAG_IDX.SHEN_ERR), 0x00],
              '    try_table (result i32) (catch $shen_err $try_catch)'
            );
            wLoopDepth += 3;
            emitWorkerA(c.body, true);
            wLoopDepth -= 2;
            emit([OP.END], '    end ;; try_table');
            emit([OP.BR, 1], '    br $try_done');
            emit([OP.END], '  end ;; $try_catch');
            emit([OP.DROP], '  drop ;; unused $Err');
            emitWorkerA(c.handlerBody, true);
            wLoopDepth -= 1;
            emit([OP.END], 'end ;; $try_done');
            return;
          }
          if (c.tag === 'DirectCall') {
            if (useWorkerSelfLoop && c.tail && c.fn === fn.name) {
              tailCallInstructions++;
              const updates: number[] = [];
              for (let i = 0; i < c.args.length; i++) {
                const a = c.args[i];
                if (a.tag === 'VarRef' && localMap.get(a.name) === i) continue;
                emitI32Atom(a);
                updates.push(i);
              }
              for (let k = updates.length - 1; k >= 0; k--) {
                const pIdx = updates[k];
                emit([OP.LOCAL_SET, ...uleb128(pIdx)], `local.set ${sanitizeWatName(fn.params[pIdx])}`);
              }
              emit([OP.BR, ...uleb128(wLoopDepth)], 'br $self ;; unboxed i32 self-TCO loop');
              return;
            }
            for (const a of c.args) emitI32Atom(a);
            const targetIdx = workerIdx.get(c.fn)!;
            if (c.tail) {
              tailCallInstructions++;
              emit([OP.RETURN_CALL, ...uleb128(targetIdx)], `return_call ${sanitizeWatName(c.fn + '$i32')}`);
            } else {
              emit([OP.CALL, ...uleb128(targetIdx)], `call ${sanitizeWatName(c.fn + '$i32')}`);
            }
            return;
          }
          if (c.tag === 'If') {
            const branchVal = needI32 ? VAL.I32 : retValByte;
            const branchWat = needI32 ? 'i32' : retWatStr;
            emitI32Test(c.test);
            emit([OP.IF, branchVal], `if (result ${branchWat})`);
            wLoopDepth++;
            emitWorkerA(c.conseq, needI32);
            emit([OP.ELSE], 'else');
            emitWorkerA(c.alt, needI32);
            wLoopDepth--;
            emit([OP.END], 'end');
            return;
          }
          throw new Error(`Unsupported CExpr ${c.tag} in i32 worker`);
        };

        const emitWorkerA = (a: L6_AExpr, forceI32 = false) => {
          if (a.tag === 'Halt') {
            emitWorkerC(a.expr, forceI32 || spec.returnKind === 'i32');
          } else {
            emitWorkerC(a.init, true);
            const lIdx = allocI32(a.name);
            emit([OP.LOCAL_SET, ...uleb128(lIdx)], `local.set ${sanitizeWatName(a.name)}`);
            emitWorkerA(a.body, forceI32);
          }
        };

        if (useWorkerSelfLoop) {
          emit([OP.LOOP, retValByte], `loop $self (result ${retWatStr})`);
          emitWorkerA(fn.body);
          emit([OP.END], 'end ;; $self');
        } else {
          emitWorkerA(fn.body);
        }
        emit([OP.END], '');

        return {
          name: `${fn.name}$i32`,
          watName: sanitizeWatName(`${fn.name}$i32`),
          kind: 'i32-worker',
          params,
          results: [spec.returnKind === 'i32' ? I32 : EQ],
          watParams,
          watResults: [`(result ${retWatStr})`],
          locals,
          bodyBytes: bytes,
          watLines: wat.filter((l) => l.length > 0),
          referencedAsFuncref: false,
        };
      });

      // Emit O2 Sound Unboxed f64 Worker Functions ($fn$f64) for i31_overflow & direct $Float fallback
      const f64WorkerFuncs: WasmFuncDef[] = workerSpecs.map((spec) => {
        const fn = fnMap.get(spec.fnName)!;
        const localMap = new Map<string, number>();
        const params: number[][] = [];
        const watParams: string[] = [];
        fn.params.forEach((p, idx) => {
          params.push([VAL.F64]);
          watParams.push(`(param ${sanitizeWatName(p)} f64)`);
          localMap.set(p, idx);
        });

        const locals: Array<{ type: number[]; watType: string; name: string }> = [];
        const allocF64 = (name: string): number => {
          const idx = fn.params.length + locals.length;
          locals.push({ type: [VAL.F64], watType: 'f64', name: sanitizeWatName(name) });
          localMap.set(name, idx);
          return idx;
        };

        const bytes: number[] = [];
        const wat: string[] = [];
        const emit = (b: number[], w: string) => {
          bytes.push(...b);
          if (w) wat.push(w);
          totalInstrs++;
        };

        const emitF64Atom = (a: L6_Atom) => {
          if (a.tag === 'Num') {
            emit([OP.F64_CONST, ...encodeF64(a.value)], `f64.const ${a.value}`);
          } else if (a.tag === 'VarRef') {
            const idx = localMap.get(a.name)!;
            emit([OP.LOCAL_GET, ...uleb128(idx)], `local.get ${sanitizeWatName(a.name)}`);
          } else {
            throw new Error(`Unexpected non-f64 atom ${a.tag} in f64 worker ${spec.fnName}`);
          }
        };

        const emitBoxedAtom = (a: L6_Atom) => {
          if (a.tag === 'Num') {
            emit([OP.F64_CONST, ...encodeF64(a.value)], `f64.const ${a.value}`);
            emit([OP.CALL, ...uleb128(RT.FROM_F64)], 'call $rt_from_f64');
          } else if (a.tag === 'VarRef') {
            const idx = localMap.get(a.name)!;
            emit([OP.LOCAL_GET, ...uleb128(idx)], `local.get ${sanitizeWatName(a.name)}`);
            emit([OP.CALL, ...uleb128(RT.FROM_F64)], 'call $rt_from_f64');
          } else if (a.tag === 'Bool') {
            emit([OP.GLOBAL_GET, ...uleb128(a.value ? G_TRUE : G_FALSE)], `global.get ${a.value ? '$g_true' : '$g_false'}`);
          } else if (a.tag === 'Nil') {
            emit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
          } else if (a.tag === 'SymLit') {
            emit([OP.GLOBAL_GET, ...uleb128(symGlobalIdx(a.name))], `global.get $sym_${internSym(a.name)}`);
          } else {
            throw new Error(`Unexpected atom ${a.tag} in eqref-returning f64 worker ${spec.fnName}`);
          }
        };

        const emitF64Test = (t: L6_Test) => {
          if (t.kind === 'EqFast') {
            emitF64Atom(t.left);
            emitF64Atom(t.right);
            emit([OP.F64_EQ], 'f64.eq');
            return;
          }
          if (t.kind === 'PrimTest') {
            emitF64Atom(t.args[0]);
            emitF64Atom(t.args[1]);
            const op =
              t.prim === '<' ? OP.F64_LT :
              t.prim === '>' ? OP.F64_GT :
              t.prim === '<=' ? OP.F64_LE :
              t.prim === '>=' ? OP.F64_GE : OP.F64_EQ;
            const opName =
              t.prim === '<' ? 'f64.lt' :
              t.prim === '>' ? 'f64.gt' :
              t.prim === '<=' ? 'f64.le' :
              t.prim === '>=' ? 'f64.ge' : 'f64.eq';
            emit([op], opName);
            return;
          }
          throw new Error(`Unexpected test kind ${t.kind} in f64 worker ${spec.fnName}`);
        };

        const retValByte = spec.returnKind === 'i32' ? VAL.F64 : VAL.EQREF;
        const retWatStr = spec.returnKind === 'i32' ? 'f64' : 'eqref';
        const useWorkerSelfLoop = hasWorkerSelfTail(fn.body, fn.name);
        let wLoopDepth = 0;

        const emitWorkerC = (c: L6_CExpr, needF64: boolean) => {
          if (c.tag === 'Atom') {
            if (needF64) emitF64Atom(c.atom);
            else emitBoxedAtom(c.atom);
            return;
          }
          if (c.tag === 'PrimCall') {
            emitF64Atom(c.args[0]);
            emitF64Atom(c.args[1]);
            if (c.prim === '+') {
              emit([OP.F64_ADD], 'f64.add');
            } else if (c.prim === '-') {
              emit([OP.F64_SUB], 'f64.sub');
            } else if (c.prim === '*') {
              emit([OP.F64_MUL], 'f64.mul');
            } else {
              throw new Error(`Unsupported PrimCall "${c.prim}" in f64 worker ${spec.fnName}`);
            }
            if (!needF64) {
              emit([OP.CALL, ...uleb128(RT.FROM_F64)], 'call $rt_from_f64');
            }
            return;
          }
          if (c.tag === 'TryInline' && c.handlerBody) {
            tryTableCount++;
            emit([OP.BLOCK, VAL.F64], 'block $try_done (result f64)');
            emit([OP.BLOCK, VAL.EQREF], '  block $try_catch (result eqref)');
            emit(
              [OP.TRY_TABLE, VAL.F64, 0x01, 0x00, ...uleb128(TAG_IDX.SHEN_ERR), 0x00],
              '    try_table (result f64) (catch $shen_err $try_catch)'
            );
            wLoopDepth += 3;
            emitWorkerA(c.body, true);
            wLoopDepth -= 2;
            emit([OP.END], '    end ;; try_table');
            emit([OP.BR, 1], '    br $try_done');
            emit([OP.END], '  end ;; $try_catch');
            emit([OP.DROP], '  drop ;; unused $Err');
            emitWorkerA(c.handlerBody, true);
            wLoopDepth -= 1;
            emit([OP.END], 'end ;; $try_done');
            if (!needF64) {
              emit([OP.CALL, ...uleb128(RT.FROM_F64)], 'call $rt_from_f64');
            }
            return;
          }
          if (c.tag === 'DirectCall') {
            if (useWorkerSelfLoop && c.tail && c.fn === fn.name) {
              tailCallInstructions++;
              const updates: number[] = [];
              for (let i = 0; i < c.args.length; i++) {
                const a = c.args[i];
                if (a.tag === 'VarRef' && localMap.get(a.name) === i) continue;
                emitF64Atom(a);
                updates.push(i);
              }
              for (let k = updates.length - 1; k >= 0; k--) {
                const pIdx = updates[k];
                emit([OP.LOCAL_SET, ...uleb128(pIdx)], `local.set ${sanitizeWatName(fn.params[pIdx])}`);
              }
              emit([OP.BR, ...uleb128(wLoopDepth)], 'br $self ;; unboxed f64 self-TCO loop');
              return;
            }
            for (const a of c.args) emitF64Atom(a);
            const targetIdx = f64WorkerIdx.get(c.fn)!;
            if (c.tail) {
              tailCallInstructions++;
              emit([OP.RETURN_CALL, ...uleb128(targetIdx)], `return_call ${sanitizeWatName(c.fn + '$f64')}`);
            } else {
              emit([OP.CALL, ...uleb128(targetIdx)], `call ${sanitizeWatName(c.fn + '$f64')}`);
            }
            return;
          }
          if (c.tag === 'If') {
            const branchVal = needF64 ? VAL.F64 : retValByte;
            const branchWat = needF64 ? 'f64' : retWatStr;
            emitF64Test(c.test);
            emit([OP.IF, branchVal], `if (result ${branchWat})`);
            wLoopDepth++;
            emitWorkerA(c.conseq, needF64);
            emit([OP.ELSE], 'else');
            emitWorkerA(c.alt, needF64);
            wLoopDepth--;
            emit([OP.END], 'end');
            return;
          }
          throw new Error(`Unsupported CExpr ${c.tag} in f64 worker ${spec.fnName}`);
        };

        const emitWorkerA = (a: L6_AExpr, forceF64 = false) => {
          if (a.tag === 'Halt') {
            emitWorkerC(a.expr, forceF64 || spec.returnKind === 'i32');
          } else {
            emitWorkerC(a.init, true);
            const lIdx = allocF64(a.name);
            emit([OP.LOCAL_SET, ...uleb128(lIdx)], `local.set ${sanitizeWatName(a.name)}`);
            emitWorkerA(a.body, forceF64);
          }
        };

        if (useWorkerSelfLoop) {
          emit([OP.LOOP, retValByte], `loop $self (result ${retWatStr})`);
          emitWorkerA(fn.body);
          emit([OP.END], 'end ;; $self');
        } else {
          emitWorkerA(fn.body);
        }
        emit([OP.END], '');

        return {
          name: `${fn.name}$f64`,
          watName: sanitizeWatName(`${fn.name}$f64`),
          kind: 'f64-worker',
          params,
          results: [spec.returnKind === 'i32' ? [VAL.F64] : EQ],
          watParams,
          watResults: [`(result ${retWatStr})`],
          locals,
          bodyBytes: bytes,
          watLines: wat.filter((l) => l.length > 0),
          referencedAsFuncref: false,
        };
      });

      if (isDyn) {
        const initBytes: number[] = [
          OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.NIL), OP.GLOBAL_SET, ...uleb128(G_NIL),
          OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.BOOL), OP.GLOBAL_SET, ...uleb128(G_TRUE),
          OP.LOCAL_GET, 2, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.BOOL), OP.GLOBAL_SET, ...uleb128(G_FALSE),
          OP.LOCAL_GET, 4, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.VEC), OP.GLOBAL_SET, ...uleb128(G_SYM_VALS),
        ];
        for (let i = 0; i < symbols.length; i++) {
          initBytes.push(
            OP.LOCAL_GET, 3,
            OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.VEC),
            OP.I32_CONST, ...sleb128(i),
            OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.VEC),
            OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.SYM),
            OP.GLOBAL_SET, ...uleb128(SYM_GLOBAL_BASE + i)
          );
        }
        initBytes.push(OP.END);
        auxFuncs.push({
          name: '$js_init_singletons',
          watName: '$js_init_singletons',
          exportName: '$init_singletons',
          kind: 'bridge',
          params: [EQ, EQ, EQ, EQ, EQ],
          results: [],
          watParams: ['(param $nil eqref)', '(param $t eqref)', '(param $f eqref)', '(param $syms eqref)', '(param $sym_vals eqref)'],
          watResults: [],
          locals: [],
          bodyBytes: initBytes,
          watLines: [';; binds $g_nil, $g_true, $g_false, $g_sym_vals, and all $sym_i globals to host singletons'],
          referencedAsFuncref: false,
        });
      }

      return {
        lang: 'L7: WasmGC-IR',
        optLevel: prog.optLevel,
        deepCalls,
        redefinable,
        dynamicModule: isDyn,
        redefinableFnNames,
        zeroCapClosFnIdxs,
        symbols,
        symbolIds: options.resolveSymId ? symbols.map((s) => options.resolveSymId!(s)) : undefined,
        strings,
        imports,
        functions: [...rtFuncs, ...userFuncs, ...workerFuncs, ...f64WorkerFuncs, ...auxFuncs],
        externalFns: { ...prog.externalFns },
        stats: {
          structTypes: 10,
          arrayTypes: 2,
          tailCallInstructions,
          closureAllocations,
          eqFastInstructions,
          tryTableCount,
          trapBranchesInlined,
          i32WorkerCount: workerFuncs.length,
          consCastsEliminated,
          unwindPoints,
          instructionCount: totalInstrs,
        },
      };
    },
    prettyPrint(ir) {
      const userOnly = ir.functions.filter((f) => f.kind !== 'runtime' && f.kind !== 'bridge');
      const header = [
        `; L7 WasmGC-IR (${ir.optLevel}${ir.deepCalls ? ', deep-calls/$UNWIND' : ''}${ir.redefinable ? ', redefinable' : ''})`,
        `; Heap types: 10 structs (immutable $Cons + $Unwind/$Frame) + 2 arrays | Tags: $shen_err, $i31_overflow`,
        `; Tail calls: ${ir.stats.tailCallInstructions} | Fast ref.eq: ${ir.stats.eqFastInstructions} | Native try_table: ${ir.stats.tryTableCount} | Zero-throw trap branches: ${ir.stats.trapBranchesInlined} | Unboxed i32 workers: ${ir.stats.i32WorkerCount} | Cons casts CSE: ${ir.stats.consCastsEliminated} | Unwind points: ${ir.stats.unwindPoints}`,
        '',
      ].join('\n');
      return (
        header +
        userOnly
          .map(
            (f) =>
              `(func ${f.watName} ${f.watParams.join(' ')} ${f.watResults.join(' ')}\n` +
              (f.locals.length
                ? f.locals.map((l) => `  (local ${sanitizeWatName(l.name)} ${l.watType})`).join('\n') + '\n'
                : '') +
              f.watLines.map((l) => `  ${l}`).join('\n') +
              '\n)'
          )
          .join('\n\n')
      );
    },
    measure(ir): PassMetrics {
      const userOnly = ir.functions.filter((f) => f.kind !== 'runtime' && f.kind !== 'bridge');
      return {
        nodeCount: ir.stats.instructionCount,
        fnCount: userOnly.length,
        tailCalls: ir.stats.tailCallInstructions,
        closures: ir.stats.closureAllocations,
        eqFastOps: ir.stats.eqFastInstructions,
      };
    },
  };
}

export const pass7LowerToWasmGC: Nanopass<L6_Program, L7_WasmGCModule> = makePass7LowerToWasmGC();

// ============================================================================
// Inline WasmGC Runtime Helpers
// ============================================================================

interface RuntimeGlobals {
  G_NIL: number;
  G_TRUE: number;
  G_FALSE: number;
  G_UNWIND: number;
  G_FUEL: number;
  G_STACK: number;
  G_SEG_HEAD: number;
  G_SEG_TAIL: number;
  G_PENDING: number;
  SYM_GLOBAL_BASE: number;
  dynGlobalBase: number;
  dynCount: number;
  G_SYM_VALS: number;
}

function buildRuntimeFunctions(
  RT: Record<string, number>,
  G: RuntimeGlobals,
  IMP: Record<string, number>,
  symbolCount: number,
  ERR_STR: Record<string, number>,
  isDyn = false
): WasmFuncDef[] {
  const { G_NIL, G_TRUE, G_FALSE, G_UNWIND, G_FUEL, G_STACK, G_SEG_HEAD, G_SEG_TAIL, G_PENDING, SYM_GLOBAL_BASE, dynGlobalBase, dynCount, G_SYM_VALS } = G;
  const EQ = [VAL.EQREF];
  const I32 = [VAL.I32];
  const F64 = [VAL.F64];
  const EXT = [VAL.EXTERNREF];

  const mk = (
    name: string,
    kind: 'runtime' | 'bridge',
    exportName: string | undefined,
    params: number[][],
    results: number[][],
    watParams: string[],
    watResults: string[],
    locals: Array<{ type: number[]; watType: string; name: string }>,
    bodyBytes: number[],
    watLines: string[]
  ): WasmFuncDef => ({
    name,
    watName: name,
    exportName,
    kind,
    params,
    results,
    watParams,
    watResults,
    locals,
    bodyBytes: [...bodyBytes, OP.END],
    watLines,
    referencedAsFuncref: false,
  });

  const rtToF64 = mk(
    '$rt_to_f64', 'runtime', undefined, [EQ], [F64], ['(param $v eqref)'], ['(result f64)'], [],
    [
      OP.LOCAL_GET, 0,
      OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
      OP.IF, VAL.F64,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S, OP.F64_CONVERT_I32_S,
      OP.ELSE,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.FLOAT),
        OP.IF, VAL.F64,
          OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.FLOAT), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.FLOAT), 0,
        OP.ELSE,
          OP.I32_CONST, ...sleb128(ERR_STR.NOT_NUM),
          OP.CALL, ...uleb128(RT.THROW_STR_ID),
          OP.DROP,
          OP.F64_CONST, ...encodeF64(0),
        OP.END,
      OP.END,
    ],
    [';; unboxes i31 or $Float to f64, throwing $shen_err on non-numbers']
  );

  const rtFromF64 = mk(
    '$rt_from_f64', 'runtime', undefined, [F64], [EQ], ['(param $x f64)'], ['(result eqref)'], [],
    [
      OP.LOCAL_GET, 0, OP.LOCAL_GET, 0, OP.F64_TRUNC, OP.F64_EQ,
      OP.LOCAL_GET, 0, OP.F64_CONST, ...encodeF64(-1073741824), OP.F64_GE, OP.I32_AND,
      OP.LOCAL_GET, 0, OP.F64_CONST, ...encodeF64(1073741823), OP.F64_LE, OP.I32_AND,
      OP.LOCAL_GET, 0, OP.F64_CONST, ...encodeF64(0), OP.F64_NE,
      OP.F64_CONST, ...encodeF64(1), OP.LOCAL_GET, 0, OP.F64_DIV, OP.F64_CONST, ...encodeF64(0), OP.F64_GT,
      OP.I32_OR, OP.I32_AND,
      OP.IF, VAL.EQREF,
        OP.LOCAL_GET, 0, OP.I32_TRUNC_F64_S, OP.GC_PREFIX, GC.REF_I31,
      OP.ELSE,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.FLOAT),
      OP.END,
    ],
    [';; canonicalizes exact i31-range integers (excluding -0.0) to ref.i31, else $Float']
  );

  const mkArith = (name: string, i32Op: number, f64Op: number, checkOverflow: boolean) => {
    const fastBody = checkOverflow
      ? [
          OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
          OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
          i32Op,
          OP.LOCAL_TEE, 2,
          OP.I32_CONST, 1, OP.I32_SHL, OP.I32_CONST, 1, OP.I32_SHR_S,
          OP.LOCAL_GET, 2, OP.I32_EQ,
          OP.IF, VAL.EQREF,
            OP.LOCAL_GET, 2, OP.GC_PREFIX, GC.REF_I31,
          OP.ELSE,
            OP.LOCAL_GET, 0, OP.CALL, ...uleb128(RT.TO_F64),
            OP.LOCAL_GET, 1, OP.CALL, ...uleb128(RT.TO_F64),
            f64Op,
            OP.CALL, ...uleb128(RT.FROM_F64),
          OP.END,
        ]
      : [
          OP.LOCAL_GET, 0, OP.CALL, ...uleb128(RT.TO_F64),
          OP.LOCAL_GET, 1, OP.CALL, ...uleb128(RT.TO_F64),
          f64Op,
          OP.CALL, ...uleb128(RT.FROM_F64),
        ];

    return mk(
      name, 'runtime', undefined, [EQ, EQ], [EQ], ['(param $a eqref)', '(param $b eqref)'], ['(result eqref)'],
      checkOverflow ? [{ type: I32, watType: 'i32', name: '$r' }] : [],
      checkOverflow
        ? [
            OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
            OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
            OP.I32_AND,
            OP.IF, VAL.EQREF,
              ...fastBody,
            OP.ELSE,
              OP.LOCAL_GET, 0, OP.CALL, ...uleb128(RT.TO_F64),
              OP.LOCAL_GET, 1, OP.CALL, ...uleb128(RT.TO_F64),
              f64Op,
              OP.CALL, ...uleb128(RT.FROM_F64),
            OP.END,
          ]
        : fastBody,
      [';; unboxed i31 fast-path with automatic $Float fallback']
    );
  };

  const rtAdd = mkArith('$rt_add', OP.I32_ADD, OP.F64_ADD, true);
  const rtSub = mkArith('$rt_sub', OP.I32_SUB, OP.F64_SUB, true);
  const rtMul = mkArith('$rt_mul', OP.I32_MUL, OP.F64_MUL, false);
  const rtDiv = mk(
    '$rt_div', 'runtime', undefined, [EQ, EQ], [EQ], ['(param $a eqref)', '(param $b eqref)'], ['(result eqref)'],
    [{ type: F64, watType: 'f64', name: '$fa' }, { type: F64, watType: 'f64', name: '$fb' }],
    [
      OP.LOCAL_GET, 0, OP.CALL, ...uleb128(RT.TO_F64), OP.LOCAL_SET, 2,
      OP.LOCAL_GET, 1, OP.CALL, ...uleb128(RT.TO_F64), OP.LOCAL_TEE, 3,
      OP.F64_CONST, ...encodeF64(0), OP.F64_EQ,
      OP.IF, VAL.EQREF,
        OP.I32_CONST, ...sleb128(ERR_STR.DIV_ZERO),
        OP.CALL, ...uleb128(RT.THROW_STR_ID),
      OP.ELSE,
        OP.LOCAL_GET, 2, OP.LOCAL_GET, 3, OP.F64_DIV,
        OP.CALL, ...uleb128(RT.FROM_F64),
      OP.END,
    ],
    [';; checked division throwing $shen_err on division by zero']
  );

  // Raw i32 comparison helper (used directly by O2 fused branches & wrapped by $rt_cmp)
  const rtCmpI32 = mk(
    '$rt_cmp_i32', 'runtime', undefined, [EQ, EQ, I32], [I32],
    ['(param $a eqref)', '(param $b eqref)', '(param $op i32)'], ['(result i32)'],
    [{ type: F64, watType: 'f64', name: '$fa' }, { type: F64, watType: 'f64', name: '$fb' }],
    [
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
      OP.I32_AND,
      OP.IF, VAL.I32,
        OP.LOCAL_GET, 2, OP.I32_EQZ,
        OP.IF, VAL.I32,
          OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
          OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
          OP.I32_LT_S,
        OP.ELSE,
          OP.LOCAL_GET, 2, OP.I32_CONST, 1, OP.I32_EQ,
          OP.IF, VAL.I32,
            OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
            OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
            OP.I32_GT_S,
          OP.ELSE,
            OP.LOCAL_GET, 2, OP.I32_CONST, 2, OP.I32_EQ,
            OP.IF, VAL.I32,
              OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
              OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
              OP.I32_LE_S,
            OP.ELSE,
              OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
              OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
              OP.I32_GE_S,
            OP.END,
          OP.END,
        OP.END,
      OP.ELSE,
        OP.LOCAL_GET, 0, OP.CALL, ...uleb128(RT.TO_F64), OP.LOCAL_SET, 3,
        OP.LOCAL_GET, 1, OP.CALL, ...uleb128(RT.TO_F64), OP.LOCAL_SET, 4,
        OP.LOCAL_GET, 2, OP.I32_EQZ,
        OP.IF, VAL.I32,
          OP.LOCAL_GET, 3, OP.LOCAL_GET, 4, OP.F64_LT,
        OP.ELSE,
          OP.LOCAL_GET, 2, OP.I32_CONST, 1, OP.I32_EQ,
          OP.IF, VAL.I32,
            OP.LOCAL_GET, 3, OP.LOCAL_GET, 4, OP.F64_GT,
          OP.ELSE,
            OP.LOCAL_GET, 2, OP.I32_CONST, 2, OP.I32_EQ,
            OP.IF, VAL.I32,
              OP.LOCAL_GET, 3, OP.LOCAL_GET, 4, OP.F64_LE,
            OP.ELSE,
              OP.LOCAL_GET, 3, OP.LOCAL_GET, 4, OP.F64_GE,
            OP.END,
          OP.END,
        OP.END,
      OP.END,
    ],
    [';; raw i32 comparison helper']
  );

  const rtCmp = mk(
    '$rt_cmp', 'runtime', undefined, [EQ, EQ, I32], [EQ],
    ['(param $a eqref)', '(param $b eqref)', '(param $op i32)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.LOCAL_GET, 1, OP.LOCAL_GET, 2, OP.CALL, ...uleb128(RT.CMP_I32), OP.CALL, ...uleb128(RT.JS_GET_BOOL)],
    ['(call $js_get_bool (call $rt_cmp_i32 (local.get $a) (local.get $b) (local.get $op)))']
  );

  const rtEq = mk(
    '$rt_eq', 'runtime', undefined, [EQ, EQ], [EQ], ['(param $a eqref)', '(param $b eqref)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.LOCAL_GET, 1, OP.CALL, ...uleb128(RT.EQ_BOOL), OP.CALL, ...uleb128(RT.JS_GET_BOOL)],
    ['(call $js_get_bool (call $rt_eq_bool (local.get $a) (local.get $b)))']
  );

  const rtEqBool = mk(
    '$rt_eq_bool', 'runtime', undefined, [EQ, EQ], [I32],
    ['(param $a eqref)', '(param $b eqref)'], ['(result i32)'],
    [
      { type: I32, watType: 'i32', name: '$i' },
      { type: I32, watType: 'i32', name: '$len' },
      { type: refNullType(TYPE_IDX.VEC), watType: '(ref null $Vec)', name: '$va' },
      { type: refNullType(TYPE_IDX.VEC), watType: '(ref null $Vec)', name: '$vb' },
    ],
    [
      OP.LOCAL_GET, 0, OP.LOCAL_GET, 1, OP.REF_EQ,
      OP.IF, 0x40,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.FLOAT),
        OP.IF, 0x40,
          OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.FLOAT), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.FLOAT), 0,
          OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.FLOAT), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.FLOAT), 0,
          OP.F64_EQ, OP.RETURN,
        OP.END,
        OP.I32_CONST, 1, OP.RETURN,
      OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.SYM),
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.SYM),
      OP.I32_AND,
      OP.IF, 0x40,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.SYM), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.SYM), 0,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.SYM), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.SYM), 0,
        OP.I32_EQ, OP.RETURN,
      OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.FLOAT),
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
      OP.I32_OR,
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.FLOAT),
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
      OP.I32_OR,
      OP.I32_AND,
      OP.IF, 0x40,
        OP.LOCAL_GET, 0, OP.CALL, ...uleb128(RT.TO_F64),
        OP.LOCAL_GET, 1, OP.CALL, ...uleb128(RT.TO_F64),
        OP.F64_EQ, OP.RETURN,
      OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.STR),
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.STR),
      OP.I32_AND,
      OP.IF, 0x40,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.STR), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.STR), 0,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.STR), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.STR), 0,
        OP.CALL, ...uleb128(IMP.STR_EQ), OP.RETURN,
      OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CONS),
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CONS),
      OP.I32_AND,
      OP.IF, 0x40,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), 0,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), 0,
        OP.CALL, ...uleb128(RT.EQ_BOOL), OP.I32_EQZ,
        OP.IF, 0x40, OP.I32_CONST, 0, OP.RETURN, OP.END,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), 1,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), 1,
        OP.RETURN_CALL, ...uleb128(RT.EQ_BOOL),
      OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.VEC),
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.VEC),
      OP.I32_AND,
      OP.IF, 0x40,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.VEC), OP.LOCAL_TEE, 4,
        OP.GC_PREFIX, GC.ARRAY_LEN, OP.LOCAL_TEE, 3,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.VEC), OP.LOCAL_TEE, 5,
        OP.GC_PREFIX, GC.ARRAY_LEN, OP.I32_NE,
        OP.IF, 0x40, OP.I32_CONST, 0, OP.RETURN, OP.END,
        OP.I32_CONST, 0, OP.LOCAL_SET, 2,
        OP.BLOCK, 0x40,
          OP.LOOP, 0x40,
            OP.LOCAL_GET, 2, OP.LOCAL_GET, 3, OP.I32_GE_S, OP.BR_IF, 1,
            OP.LOCAL_GET, 4, OP.LOCAL_GET, 2, OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.VEC),
            OP.LOCAL_GET, 5, OP.LOCAL_GET, 2, OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.VEC),
            OP.CALL, ...uleb128(RT.EQ_BOOL), OP.I32_EQZ,
            OP.IF, 0x40, OP.I32_CONST, 0, OP.RETURN, OP.END,
            OP.LOCAL_GET, 2, OP.I32_CONST, 1, OP.I32_ADD, OP.LOCAL_SET, 2,
            OP.BR, 0,
          OP.END,
        OP.END,
        OP.I32_CONST, 1, OP.RETURN,
      OP.END,
      OP.I32_CONST, 0,
    ],
    [';; structural equality']
  );

  const rtApply1 = mk(
    '$rt_apply1', 'runtime', 'apply1', [EQ, EQ], [EQ],
    ['(param $callee eqref)', '(param $arg eqref)'], ['(result eqref)'],
    [{ type: refNullType(TYPE_IDX.CLOSURE), watType: '(ref null $Closure)', name: '$c' }],
    [
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CLOSURE), OP.I32_EQZ,
      OP.IF, 0x40,
        OP.I32_CONST, ...sleb128(ERR_STR.NOT_CLOSURE),
        OP.CALL, ...uleb128(RT.THROW_STR_ID),
        OP.RETURN,
      OP.END,
      OP.LOCAL_GET, 0,
      OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CLOSURE),
      OP.LOCAL_TEE, 2,
      OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CLOSURE), 1,
      OP.LOCAL_GET, 1,
      OP.LOCAL_GET, 2,
      OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CLOSURE), 0,
      OP.RETURN_CALL_REF, ...uleb128(TYPE_IDX.FN1),
    ],
    [';; checked closure application via return_call_ref $Fn1']
  );

  const rtIsTrue = mk(
    '$rt_is_true', 'runtime', undefined, [EQ], [I32], ['(param $v eqref)'], ['(result i32)'], [],
    [OP.LOCAL_GET, 0, OP.GLOBAL_GET, ...uleb128(G_TRUE), OP.REF_EQ],
    ['(ref.eq (local.get $v) (global.get $g_true))']
  );

  // Native Wasm 3.0 throw helper for simple-error (zero JS call when msg is $Str!)
  // In dynamic modules, route through host.simple_error so the kernel's $err_tag is thrown.
  const rtThrowErr = mk(
    '$rt_throw_err', 'runtime', undefined, [EQ], [EQ], ['(param $msg eqref)'], ['(result eqref)'], [],
    isDyn
      ? [OP.LOCAL_GET, 0, OP.CALL, ...uleb128(IMP.SIMPLE_ERROR)]
      : [
          OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.STR),
          OP.IF, VAL.EXTERNREF,
            OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.STR), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.STR), 0,
          OP.ELSE,
            OP.LOCAL_GET, 0, OP.CALL, ...uleb128(IMP.VAL_TO_STR),
            OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.STR), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.STR), 0,
          OP.END,
          OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.ERR),
          OP.THROW, ...uleb128(TAG_IDX.SHEN_ERR),
        ],
    [isDyn ? ';; routes error through host.simple_error for kernel $err_tag' : ';; wraps message in $Err and throws native Wasm tag $shen_err']
  );

  const rtThrowStrId = mk(
    '$rt_throw_str_id', 'runtime', undefined, [I32], [EQ], ['(param $id i32)'], ['(result eqref)'], [],
    [
      OP.LOCAL_GET, 0,
      OP.CALL, ...uleb128(IMP.CONST_STR),
      OP.CALL, ...uleb128(RT.THROW_ERR),
    ],
    [';; throws static runtime error string as catchable $shen_err']
  );

  const rtVecNew = mk(
    '$rt_vec_new', 'runtime', undefined, [EQ], [EQ], ['(param $n eqref)'], ['(result eqref)'],
    [{ type: I32, watType: 'i32', name: '$len' }],
    [
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
      OP.IF, VAL.EQREF,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S, OP.LOCAL_TEE, 1,
        OP.I32_CONST, 0, OP.I32_GE_S,
        OP.IF, VAL.EQREF,
          OP.GLOBAL_GET, ...uleb128(G_NIL), OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.ARRAY_NEW, ...uleb128(TYPE_IDX.VEC),
        OP.ELSE,
          OP.I32_CONST, ...sleb128(ERR_STR.VEC_SIZE), OP.CALL, ...uleb128(RT.THROW_STR_ID),
        OP.END,
      OP.ELSE,
        OP.I32_CONST, ...sleb128(ERR_STR.VEC_SIZE), OP.CALL, ...uleb128(RT.THROW_STR_ID),
      OP.END,
    ],
    [';; checked absvector allocation throwing $shen_err on invalid size']
  );

  const rtVecGet = mk(
    '$rt_vec_get', 'runtime', undefined, [EQ, EQ], [EQ], ['(param $v eqref)', '(param $i eqref)'], ['(result eqref)'],
    [
      { type: refNullType(TYPE_IDX.VEC), watType: '(ref null $Vec)', name: '$vec' },
      { type: I32, watType: 'i32', name: '$idx' },
    ],
    [
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.VEC),
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
      OP.I32_AND,
      OP.IF, VAL.EQREF,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.VEC), OP.LOCAL_SET, 2,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S, OP.LOCAL_TEE, 3,
        // Check: idx <_u len (single unsigned compare catches both idx < 0 and idx >= len!)
        OP.LOCAL_GET, 2, OP.GC_PREFIX, GC.ARRAY_LEN, OP.I32_LT_U,
        OP.IF, VAL.EQREF,
          OP.LOCAL_GET, 2, OP.LOCAL_GET, 3, OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.VEC),
        OP.ELSE,
          OP.I32_CONST, ...sleb128(ERR_STR.VEC_BOUNDS), OP.CALL, ...uleb128(RT.THROW_STR_ID),
        OP.END,
      OP.ELSE,
        OP.I32_CONST, ...sleb128(ERR_STR.VEC_BOUNDS), OP.CALL, ...uleb128(RT.THROW_STR_ID),
      OP.END,
    ],
    [';; bounds-checked <-address throwing catchable $shen_err (never Wasm trap)']
  );

  const rtVecSet = mk(
    '$rt_vec_set', 'runtime', undefined, [EQ, EQ, EQ], [EQ],
    ['(param $v eqref)', '(param $i eqref)', '(param $x eqref)'], ['(result eqref)'],
    [
      { type: refNullType(TYPE_IDX.VEC), watType: '(ref null $Vec)', name: '$vec' },
      { type: I32, watType: 'i32', name: '$idx' },
    ],
    [
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.VEC),
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
      OP.I32_AND,
      OP.IF, VAL.EQREF,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.VEC), OP.LOCAL_SET, 3,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S, OP.LOCAL_TEE, 4,
        OP.LOCAL_GET, 3, OP.GC_PREFIX, GC.ARRAY_LEN, OP.I32_LT_U,
        OP.IF, VAL.EQREF,
          OP.LOCAL_GET, 3, OP.LOCAL_GET, 4, OP.LOCAL_GET, 2, OP.GC_PREFIX, GC.ARRAY_SET, ...uleb128(TYPE_IDX.VEC),
          OP.LOCAL_GET, 0,
        OP.ELSE,
          OP.I32_CONST, ...sleb128(ERR_STR.VEC_BOUNDS), OP.CALL, ...uleb128(RT.THROW_STR_ID),
        OP.END,
      OP.ELSE,
        OP.I32_CONST, ...sleb128(ERR_STR.VEC_BOUNDS), OP.CALL, ...uleb128(RT.THROW_STR_ID),
      OP.END,
    ],
    [';; bounds-checked address-> throwing catchable $shen_err (never Wasm trap)']
  );

  const rtErrToStr = mk(
    '$rt_err_to_str', 'runtime', undefined, [EQ], [EQ], ['(param $e eqref)'], ['(result eqref)'], [],
    [
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.ERR),
      OP.IF, VAL.EQREF,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.ERR),
        OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.ERR), 0,
        OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.STR),
      OP.ELSE,
        OP.I32_CONST, ...sleb128(ERR_STR.NOT_ERR), OP.CALL, ...uleb128(RT.THROW_STR_ID),
      OP.END,
    ],
    [';; checked error-to-string throwing $shen_err on non-error']
  );

  const jsGetNil = mk('$js_get_nil', 'bridge', '$get_nil', [], [EQ], [], ['(result eqref)'], [],
    [OP.GLOBAL_GET, ...uleb128(G_NIL)], ['global.get $g_nil']);

  const jsGetBool = mk('$js_get_bool', 'bridge', '$get_bool', [I32], [EQ], ['(param $b i32)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.IF, VAL.EQREF, OP.GLOBAL_GET, ...uleb128(G_TRUE), OP.ELSE, OP.GLOBAL_GET, ...uleb128(G_FALSE), OP.END],
    [';; boxes i32 to $g_true / $g_false']);

  const jsMakeStr = mk('$js_make_str', 'bridge', '$make_str', [EXT], [EQ], ['(param $s externref)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.STR)], ['struct.new $Str']);

  const jsGetStr = mk('$js_get_str', 'bridge', '$get_str', [EQ], [EXT], ['(param $v eqref)'], ['(result externref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.STR), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.STR), 0], ['struct.get $Str 0']);

  const jsMakeSym = mk('$js_make_sym', 'bridge', '$make_sym', [I32], [EQ], ['(param $id i32)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.SYM)], ['struct.new $Sym']);

  const jsGetSymId = mk('$js_get_sym_id', 'bridge', '$get_sym_id', [EQ], [I32], ['(param $v eqref)'], ['(result i32)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.SYM), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.SYM), 0], ['struct.get $Sym 0']);

  const jsMakeFloat = mk('$js_make_float', 'bridge', '$make_float', [F64], [EQ], ['(param $x f64)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.CALL, ...uleb128(RT.FROM_F64)], ['call $rt_from_f64']);

  const jsGetFloat = mk('$js_get_float', 'bridge', '$get_float', [EQ], [F64], ['(param $v eqref)'], ['(result f64)'], [],
    [OP.LOCAL_GET, 0, OP.CALL, ...uleb128(RT.TO_F64)], ['call $rt_to_f64']);

  const jsMakeCons = mk('$js_make_cons', 'bridge', '$make_cons', [EQ, EQ], [EQ], ['(param $h eqref)', '(param $t eqref)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.CONS)], ['struct.new $Cons']);

  const jsConsHd = mk('$js_cons_hd', 'bridge', '$cons_hd', [EQ], [EQ], ['(param $v eqref)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), 0], ['struct.get $Cons 0']);

  const jsConsTl = mk('$js_cons_tl', 'bridge', '$cons_tl', [EQ], [EQ], ['(param $v eqref)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), 1], ['struct.get $Cons 1']);

  const jsMakeVec = mk('$js_make_vec', 'bridge', '$make_vec', [I32], [EQ], ['(param $n i32)'], ['(result eqref)'], [],
    [OP.GLOBAL_GET, ...uleb128(G_NIL), OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.ARRAY_NEW, ...uleb128(TYPE_IDX.VEC)], ['array.new $Vec']);

  const jsVecLen = mk('$js_vec_len', 'bridge', '$vec_len', [EQ], [I32], ['(param $v eqref)'], ['(result i32)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.VEC), OP.GC_PREFIX, GC.ARRAY_LEN], ['array.len']);

  const jsVecGet = mk('$js_vec_get', 'bridge', '$vec_get', [EQ, I32], [EQ], ['(param $v eqref)', '(param $i i32)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.VEC), OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.VEC)], ['array.get $Vec']);

  const jsVecSet = mk('$js_vec_set', 'bridge', '$vec_set', [EQ, I32, EQ], [EQ], ['(param $v eqref)', '(param $i i32)', '(param $x eqref)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.VEC), OP.LOCAL_GET, 1, OP.LOCAL_GET, 2, OP.GC_PREFIX, GC.ARRAY_SET, ...uleb128(TYPE_IDX.VEC), OP.LOCAL_GET, 0], ['array.set $Vec']);

  const jsMakeErr = mk('$js_make_err', 'bridge', '$make_err', [EXT], [EQ], ['(param $m externref)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.ERR)], ['struct.new $Err']);

  const jsGetErr = mk('$js_get_err', 'bridge', '$get_err', [EQ], [EXT], ['(param $v eqref)'], ['(result externref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.ERR), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.ERR), 0], ['struct.get $Err 0']);

  const jsTag = mk('$js_tag', 'bridge', '$tag', [EQ], [I32], ['(param $v eqref)'], ['(result i32)'], [],
    [
      OP.LOCAL_GET, 0, OP.GLOBAL_GET, ...uleb128(G_NIL), OP.REF_EQ, OP.IF, 0x40, OP.I32_CONST, 0, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GLOBAL_GET, ...uleb128(G_TRUE), OP.REF_EQ, OP.IF, 0x40, OP.I32_CONST, 1, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GLOBAL_GET, ...uleb128(G_FALSE), OP.REF_EQ, OP.IF, 0x40, OP.I32_CONST, 2, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31, OP.IF, 0x40, OP.I32_CONST, 3, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.FLOAT), OP.IF, 0x40, OP.I32_CONST, 4, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.SYM), OP.IF, 0x40, OP.I32_CONST, 5, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.STR), OP.IF, 0x40, OP.I32_CONST, 6, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CONS), OP.IF, 0x40, OP.I32_CONST, 7, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.VEC), OP.IF, 0x40, OP.I32_CONST, 8, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CLOSURE), OP.IF, 0x40, OP.I32_CONST, 9, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.ERR), OP.IF, 0x40, OP.I32_CONST, 10, OP.RETURN, OP.END,
      OP.I32_CONST, ...sleb128(-1),
    ],
    [';; runtime type discriminator']
  );

  const symSwitchBytes: number[] = [];
  if (symbolCount > 0) {
    const emitSymGetTree = (lo: number, hi: number) => {
      if (lo === hi) {
        symSwitchBytes.push(
          OP.LOCAL_GET, 0, OP.I32_CONST, ...sleb128(lo), OP.I32_EQ,
          OP.IF, 0x40, OP.GLOBAL_GET, ...uleb128(SYM_GLOBAL_BASE + lo), OP.RETURN, OP.END
        );
        return;
      }
      const mid = (lo + hi) >> 1;
      symSwitchBytes.push(
        OP.LOCAL_GET, 0, OP.I32_CONST, ...sleb128(mid), OP.I32_LE_S,
        OP.IF, 0x40
      );
      emitSymGetTree(lo, mid);
      symSwitchBytes.push(OP.ELSE);
      emitSymGetTree(mid + 1, hi);
      symSwitchBytes.push(OP.END);
    };
    emitSymGetTree(0, symbolCount - 1);
  }
  symSwitchBytes.push(OP.GLOBAL_GET, ...uleb128(G_NIL));

  const jsStaticSym = mk('$js_static_sym', 'bridge', '$static_sym', [I32], [EQ], ['(param $idx i32)'], ['(result eqref)'], [],
    symSwitchBytes, [`;; returns canonical static $Sym global (binary search)`]);

  // Native WasmGC $Closure trampoline for eval-kl lambdas/thunks/partial applications:
  // stores closure table id in $Env[0] as i31ref and dispatches to host.eval_apply(id, arg)
  const evalTrampoline: WasmFuncDef = {
    ...mk(
      '$eval_closure_trampoline',
      'bridge',
      undefined,
      [refNullType(TYPE_IDX.ENV), EQ],
      [EQ],
      ['(param $env (ref null $Env))', '(param $arg eqref)'],
      ['(result eqref)'],
      [],
      [
        OP.LOCAL_GET, 0,
        OP.I32_CONST, 0,
        OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.ENV),
        OP.GC_PREFIX, GC.REF_CAST, HEAP.I31,
        OP.GC_PREFIX, GC.I31_GET_S,
        OP.LOCAL_GET, 1,
        OP.CALL, ...uleb128(IMP.EVAL_APPLY),
      ],
      [';; invokes JS eval-kl closure by id stored in $Env[0]']
    ),
    referencedAsFuncref: true,
  };

  const jsMakeEvalClosure = mk(
    '$js_make_eval_closure',
    'bridge',
    '$make_eval_closure',
    [I32],
    [EQ],
    ['(param $id i32)'],
    ['(result eqref)'],
    [],
    [
      OP.REF_FUNC, ...uleb128(RT.EVAL_TRAMPOLINE),
      OP.LOCAL_GET, 0,
      OP.GC_PREFIX, GC.REF_I31,
      OP.GC_PREFIX, GC.ARRAY_NEW_FIXED, ...uleb128(TYPE_IDX.ENV), ...uleb128(1),
      OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.CLOSURE),
    ],
    [';; wraps eval-kl closure id into a native WasmGC $Closure']
  );

  // Zero-throw vector lookup returning ref.null eq on invalid vector/index/bounds
  const rtVecTryGet = mk(
    '$rt_vec_try_get', 'runtime', undefined, [EQ, EQ], [EQ], ['(param $v eqref)', '(param $i eqref)'], ['(result eqref)'],
    [
      { type: refNullType(TYPE_IDX.VEC), watType: '(ref null $Vec)', name: '$vec' },
      { type: I32, watType: 'i32', name: '$idx' },
    ],
    [
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.VEC),
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
      OP.I32_AND,
      OP.IF, VAL.EQREF,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.VEC), OP.LOCAL_SET, 2,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S, OP.LOCAL_TEE, 3,
        OP.LOCAL_GET, 2, OP.GC_PREFIX, GC.ARRAY_LEN, OP.I32_LT_U,
        OP.IF, VAL.EQREF,
          OP.LOCAL_GET, 2, OP.LOCAL_GET, 3, OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.VEC),
        OP.ELSE,
          OP.REF_NULL, HEAP.EQ,
        OP.END,
      OP.ELSE,
        OP.REF_NULL, HEAP.EQ,
      OP.END,
    ],
    [';; zero-throw bounds-checked <-address returning ref.null eq on failure']
  );

  // Append a spilled continuation/catch frame to the tail of the current unwind segment ($g_seg_head..$g_seg_tail)
  const rtPushFrame = mk(
    '$rt_push_frame',
    'runtime',
    undefined,
    [refNullType(TYPE_IDX.FN1), refNullType(TYPE_IDX.ENV), I32],
    [],
    ['(param $fn (ref null $Fn1))', '(param $env (ref null $Env))', '(param $is_catch i32)'],
    [],
    [{ type: refNullType(TYPE_IDX.FRAME), watType: '(ref null $Frame)', name: '$f' }],
    [
      OP.LOCAL_GET, 0,
      OP.LOCAL_GET, 1,
      OP.LOCAL_GET, 2,
      OP.REF_NULL, ...sleb128(TYPE_IDX.FRAME),
      OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.FRAME),
      OP.LOCAL_SET, 3,
      OP.GLOBAL_GET, ...uleb128(G_SEG_HEAD),
      OP.REF_IS_NULL,
      OP.IF, 0x40,
        OP.LOCAL_GET, 3, OP.GLOBAL_SET, ...uleb128(G_SEG_HEAD),
        OP.LOCAL_GET, 3, OP.GLOBAL_SET, ...uleb128(G_SEG_TAIL),
      OP.ELSE,
        OP.GLOBAL_GET, ...uleb128(G_SEG_TAIL),
        OP.LOCAL_GET, 3,
        OP.GC_PREFIX, GC.STRUCT_SET, ...uleb128(TYPE_IDX.FRAME), 3,
        OP.LOCAL_GET, 3, OP.GLOBAL_SET, ...uleb128(G_SEG_TAIL),
      OP.END,
    ],
    [';; appends spilled $Frame to unwind segment tail']
  );

  // Unified fuel + $UNWIND + exception-catching continuation trampoline driver
  const rtDrive = mk(
    '$rt_drive',
    'runtime',
    undefined,
    [EQ, refNullType(TYPE_IDX.FRAME)],
    [EQ],
    ['(param $val eqref)', '(param $saved (ref null $Frame))'],
    ['(result eqref)'],
    [
      { type: refNullType(TYPE_IDX.FRAME), watType: '(ref null $Frame)', name: '$f' },
      { type: EQ, watType: 'eqref', name: '$arg' },
    ],
    [
      OP.BLOCK, VAL.EQREF,
        OP.LOOP, 0x40,
          OP.LOCAL_GET, 0,
          OP.GLOBAL_GET, ...uleb128(G_UNWIND),
          OP.REF_EQ,
          OP.IF, 0x40,
            OP.GLOBAL_GET, ...uleb128(G_SEG_HEAD),
            OP.REF_IS_NULL,
            OP.I32_EQZ,
            OP.IF, 0x40,
              OP.GLOBAL_GET, ...uleb128(G_SEG_TAIL),
              OP.GLOBAL_GET, ...uleb128(G_STACK),
              OP.GC_PREFIX, GC.STRUCT_SET, ...uleb128(TYPE_IDX.FRAME), 3,
              OP.GLOBAL_GET, ...uleb128(G_SEG_HEAD),
              OP.GLOBAL_SET, ...uleb128(G_STACK),
              OP.REF_NULL, ...sleb128(TYPE_IDX.FRAME),
              OP.GLOBAL_SET, ...uleb128(G_SEG_HEAD),
              OP.REF_NULL, ...sleb128(TYPE_IDX.FRAME),
              OP.GLOBAL_SET, ...uleb128(G_SEG_TAIL),
            OP.END,
            OP.GLOBAL_GET, ...uleb128(G_PENDING),
            OP.LOCAL_SET, 2,
            OP.REF_NULL, ...sleb128(TYPE_IDX.FRAME),
            OP.GLOBAL_SET, ...uleb128(G_PENDING),
            OP.GLOBAL_GET, ...uleb128(G_NIL),
            OP.LOCAL_SET, 3,
          OP.ELSE,
            OP.BLOCK, 0x40,
              OP.LOOP, 0x40,
                OP.GLOBAL_GET, ...uleb128(G_STACK),
                OP.LOCAL_TEE, 2,
                OP.REF_IS_NULL,
                OP.IF, 0x40,
                  OP.LOCAL_GET, 1,
                  OP.GLOBAL_SET, ...uleb128(G_STACK),
                  OP.LOCAL_GET, 0,
                  OP.BR, 5,
                OP.END,
                OP.LOCAL_GET, 2,
                OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.FRAME), 3,
                OP.GLOBAL_SET, ...uleb128(G_STACK),
                OP.LOCAL_GET, 2,
                OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.FRAME), 2,
                OP.BR_IF, 0,
                OP.BR, 1,
              OP.END,
            OP.END,
            OP.LOCAL_GET, 0,
            OP.LOCAL_SET, 3,
          OP.END,
          OP.LOOP, 0x40,
            OP.I32_CONST, ...sleb128(DEFAULT_FUEL),
            OP.GLOBAL_SET, ...uleb128(G_FUEL),
            OP.BLOCK, VAL.EQREF,
              OP.TRY_TABLE, VAL.EQREF, 0x01, 0x00, ...uleb128(TAG_IDX.SHEN_ERR), 0x00,
                OP.LOCAL_GET, 2,
                OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.FRAME), 1,
                OP.LOCAL_GET, 3,
                OP.LOCAL_GET, 2,
                OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.FRAME), 0,
                OP.CALL_REF, ...uleb128(TYPE_IDX.FN1),
              OP.END,
              OP.LOCAL_SET, 0,
              OP.BR, 2,
            OP.END,
            OP.LOCAL_SET, 3,
            OP.BLOCK, 0x40,
              OP.LOOP, 0x40,
                OP.GLOBAL_GET, ...uleb128(G_STACK),
                OP.LOCAL_TEE, 2,
                OP.REF_IS_NULL,
                OP.IF, 0x40,
                  OP.LOCAL_GET, 1,
                  OP.GLOBAL_SET, ...uleb128(G_STACK),
                  OP.LOCAL_GET, 3,
                  OP.THROW, ...uleb128(TAG_IDX.SHEN_ERR),
                OP.END,
                OP.LOCAL_GET, 2,
                OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.FRAME), 3,
                OP.GLOBAL_SET, ...uleb128(G_STACK),
                OP.LOCAL_GET, 2,
                OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.FRAME), 2,
                OP.BR_IF, 1,
                OP.BR, 0,
              OP.END,
            OP.END,
            OP.BR, 0,
          OP.END,
        OP.END,
        OP.UNREACHABLE,
      OP.END,
    ],
    [';; re-entrant continuation & catch-frame trampoline driver']
  );

  const jsDriveEnter = mk(
    '$js_drive_enter',
    'bridge',
    '$drive_enter',
    [],
    [EQ],
    [],
    ['(result eqref)'],
    [{ type: refNullType(TYPE_IDX.FRAME), watType: '(ref null $Frame)', name: '$saved' }],
    [
      OP.GLOBAL_GET, ...uleb128(G_STACK),
      OP.LOCAL_SET, 0,
      OP.REF_NULL, ...sleb128(TYPE_IDX.FRAME),
      OP.GLOBAL_SET, ...uleb128(G_STACK),
      OP.I32_CONST, ...sleb128(DEFAULT_FUEL),
      OP.GLOBAL_SET, ...uleb128(G_FUEL),
      OP.LOCAL_GET, 0,
    ],
    [';; saves $g_stack & resets $g_fuel for a re-entrant JS->Wasm call']
  );

  const jsDriveExit = mk(
    '$js_drive_exit',
    'bridge',
    '$drive_exit',
    [EQ, EQ],
    [EQ],
    ['(param $val eqref)', '(param $saved eqref)'],
    ['(result eqref)'],
    [],
    [
      OP.LOCAL_GET, 0,
      OP.LOCAL_GET, 1,
      OP.GC_PREFIX, GC.REF_CAST_NULL, ...sleb128(TYPE_IDX.FRAME),
      OP.RETURN_CALL, ...uleb128(RT.DRIVE),
    ],
    [';; drives any unwound continuations to completion and restores $g_stack']
  );

  const jsDriveAbort = mk(
    '$js_drive_abort',
    'bridge',
    '$drive_abort',
    [EQ],
    [],
    ['(param $saved eqref)'],
    [],
    [],
    [
      OP.LOCAL_GET, 0,
      OP.GC_PREFIX, GC.REF_CAST_NULL, ...sleb128(TYPE_IDX.FRAME),
      OP.GLOBAL_SET, ...uleb128(G_STACK),
      OP.REF_NULL, ...sleb128(TYPE_IDX.FRAME),
      OP.GLOBAL_SET, ...uleb128(G_SEG_HEAD),
      OP.REF_NULL, ...sleb128(TYPE_IDX.FRAME),
      OP.GLOBAL_SET, ...uleb128(G_SEG_TAIL),
      OP.REF_NULL, ...sleb128(TYPE_IDX.FRAME),
      OP.GLOBAL_SET, ...uleb128(G_PENDING),
    ],
    [';; restores $g_stack on synchronous exception']
  );

  // Balanced binary-search setter for mutable function cells $dyn_0..$dyn_{N-1}
  const emitDynSetTree = (lo: number, hi: number): number[] => {
    if (lo > hi) return [];
    if (lo === hi) {
      return [
        OP.LOCAL_GET, 0,
        OP.I32_CONST, ...sleb128(lo),
        OP.I32_EQ,
        OP.IF, 0x40,
          OP.LOCAL_GET, 1,
          OP.GLOBAL_SET, ...uleb128(dynGlobalBase + lo),
        OP.END,
      ];
    }
    const mid = (lo + hi) >> 1;
    return [
      OP.LOCAL_GET, 0,
      OP.I32_CONST, ...sleb128(mid),
      OP.I32_LE_S,
      OP.IF, 0x40,
        ...emitDynSetTree(lo, mid),
      OP.ELSE,
        ...emitDynSetTree(mid + 1, hi),
      OP.END,
    ];
  };

  const jsSetDynFn = mk(
    '$js_set_dyn_fn',
    'bridge',
    '$set_dyn_fn',
    [I32, I32],
    [],
    ['(param $slot i32)', '(param $dyn_id i32)'],
    [],
    [],
    dynCount > 0 ? emitDynSetTree(0, dynCount - 1) : [],
    [';; redirects mutable function cell slot to redefined REPL function id']
  );

  const jsGetSymVals = mk(
    '$js_get_sym_vals',
    'bridge',
    '$get_sym_vals',
    [],
    [EQ],
    [],
    ['(result eqref)'],
    [],
    [OP.GLOBAL_GET, ...uleb128(G_SYM_VALS)],
    ['global.get $g_sym_vals']
  );

  return [
    rtToF64, rtFromF64, rtAdd, rtSub, rtMul, rtDiv, rtCmpI32, rtCmp, rtEq, rtEqBool, rtApply1, rtIsTrue, rtThrowErr,
    rtThrowStrId, rtVecNew, rtVecGet, rtVecSet, rtErrToStr,
    jsGetNil, jsGetBool, jsMakeStr, jsGetStr, jsMakeSym, jsGetSymId, jsMakeFloat, jsGetFloat,
    jsMakeCons, jsConsHd, jsConsTl, jsMakeVec, jsVecLen, jsVecGet, jsVecSet, jsMakeErr, jsGetErr, jsTag, jsStaticSym,
    evalTrampoline, jsMakeEvalClosure, rtVecTryGet,
    rtPushFrame, rtDrive, jsDriveEnter, jsDriveExit, jsDriveAbort, jsSetDynFn, jsGetSymVals,
  ];
}

// ============================================================================
// PASS 8: emit-wasmgc-binary-and-wat (L7: WasmGC-IR -> L8: WasmGC Binary + WAT)
// ============================================================================

const L8_SPEC: LanguageSpec<L8_WasmGCArtifact> = {
  id: 'L8',
  name: 'WasmGC Binary',
  summary: 'Executable WebAssembly 3.0 GC + Exception Handling binary bytes verified by WebAssembly.validate() alongside full WAT text.',
  grammar: [
    'Module ::= 0x00 0x61 0x73 0x6D 0x01 0x00 0x00 0x00',
    '         | TypeSec(0x01) ImportSec(0x02) FuncSec(0x03) TagSec(0x0D)',
    '         | GlobalSec(0x06) ExportSec(0x07) ElemSec(0x09) CodeSec(0x0A)',
  ],
  removedForms: ['Symbolic WasmGC-IR'],
  addedForms: ['Executable .wasm binary (Uint8Array)', 'Human-readable .wat text'],
  verify(ir) {
    if (!ir.valid) {
      throw new Error(`L8 WasmGC binary validation failed: ${ir.validationError ?? 'invalid bytecode'}`);
    }
  },
};

export const pass8EmitWasmGC: Nanopass<L7_WasmGCModule, L8_WasmGCArtifact> = {
  id: 'emit-wasmgc',
  index: 8,
  name: 'Emit WasmGC Binary & WAT',
  summary: 'Serializes the WasmGC module into executable WebAssembly 3.0 binary bytes (GC + Tail Calls + Exception Handling) and validates via WebAssembly.validate().',
  sourceLang: 'L7: WasmGC-IR',
  targetLang: L8_SPEC,
  transform(mod) {
    const coreTypes: number[][] = [
      [0x5f, 0x00],
      [0x5f, 0x01, VAL.I32, 0x00],
      [0x5f, 0x01, VAL.F64, 0x00],
      [0x5f, 0x01, VAL.I32, 0x00],
      [0x5f, 0x01, VAL.EXTERNREF, 0x00],
      [0x5f, 0x02, VAL.EQREF, 0x00, VAL.EQREF, 0x01],
      [0x5e, VAL.EQREF, 0x01],
      [0x5e, VAL.EQREF, 0x01],
      [0x60, 0x02, ...refNullType(TYPE_IDX.ENV), VAL.EQREF, 0x01, VAL.EQREF],
      [0x5f, 0x02, VAL.REF, ...sleb128(TYPE_IDX.FN1), 0x00, ...refNullType(TYPE_IDX.ENV), 0x00],
      [0x5f, 0x01, VAL.EXTERNREF, 0x00],
      [0x5f, 0x00], // TYPE_IDX.UNWIND = 11
      [
        0x5f, 0x04,
        ...refNullType(TYPE_IDX.FN1), 0x00,
        ...refNullType(TYPE_IDX.ENV), 0x00,
        VAL.I32, 0x00,
        ...refNullType(TYPE_IDX.FRAME), 0x01,
      ], // TYPE_IDX.FRAME = 12
    ];

    const funcTypeCache = new Map<string, number>();
    const fn1Key = JSON.stringify({ p: [refNullType(TYPE_IDX.ENV), [VAL.EQREF]], r: [[VAL.EQREF]] });
    funcTypeCache.set(fn1Key, TYPE_IDX.FN1);

    const extraTypes: number[][] = [];
    const getFuncTypeIdx = (params: number[][], results: number[][]): number => {
      const key = JSON.stringify({ p: params, r: results });
      const existing = funcTypeCache.get(key);
      if (existing !== undefined) return existing;
      const idx = coreTypes.length + extraTypes.length;
      extraTypes.push([0x60, ...encodeVec(params), ...encodeVec(results)]);
      funcTypeCache.set(key, idx);
      return idx;
    };

    const errTagTypeIdx = getFuncTypeIdx([[VAL.EQREF]], []);
    const ovTagTypeIdx = getFuncTypeIdx([], []);

    const importTypeIdxs = mod.imports.map((imp) => getFuncTypeIdx(imp.params, imp.results));
    const funcTypeIdxs = mod.functions.map((f) => getFuncTypeIdx(f.params, f.results));

    // Emit core WasmGC struct/array types in a single rec group, and keep
    // function/import/tag signatures as standalone singleton types so cross-module
    // WasmGC linking (e.g. Wasmtime --preload) matches standard func types.
    const typeEntries: number[][] = [
      [0x4e, ...encodeVec(coreTypes)],
      ...extraTypes,
    ];
    const typeSecPayload = encodeVec(typeEntries);

    // Callbacks can return through a different module's apply1 or map.
    // A marker must travel with its pending continuation and fuel counter.
    const driveGlobals = !mod.deepCalls ? [] : [
      { name: '$unwind', type: [...refNullType(TYPE_IDX.UNWIND), 0] },
      { name: '$fuel', type: [VAL.I32, 1] },
      ...['$stack', '$seg_head', '$seg_tail', '$pending'].map(name =>
        ({ name, type: [...refNullType(TYPE_IDX.FRAME), 1] })),
    ];
    // Import Section (id = 2)
    const importEntries = mod.imports.map((imp, i) => [
      ...encodeName(imp.module),
      ...encodeName(imp.name),
      0x00,
      ...uleb128(importTypeIdxs[i]),
    ]);
    if (mod.dynamicModule) {
      importEntries.push([
        ...encodeName('host'),
        ...encodeName('err_tag'),
        0x04,
        0x00,
        ...uleb128(errTagTypeIdx),
      ]);
      for (const { name, type } of driveGlobals) {
        importEntries.push([...encodeName('drive'), ...encodeName(name), 0x03, ...type]);
      }
    }
    const importSecPayload = encodeVec(importEntries);

    // Function Section (id = 3)
    const funcSecPayload = encodeVec(funcTypeIdxs.map((t) => uleb128(t)));

    // Tag Section (id = 13 / 0x0D) — must appear before Global Section (6)!
    const tagSecPayload = mod.dynamicModule
      ? encodeVec([
          [0x00, ...uleb128(ovTagTypeIdx)],  // tag 1: $i31_overflow () (tag 0 is imported $shen_err)
        ])
      : encodeVec([
          [0x00, ...uleb128(errTagTypeIdx)], // tag 0: $shen_err (param eqref)
          [0x00, ...uleb128(ovTagTypeIdx)],  // tag 1: $i31_overflow ()
        ]);

    // Global Section (id = 6): 0..8 fixed globals + symbols + optional mutable function cells
    const nullFrameGlobal = (): number[] => [
      ...refNullType(TYPE_IDX.FRAME), 0x01,
      OP.REF_NULL, ...sleb128(TYPE_IDX.FRAME),
      OP.END,
    ];
    const singletonMut = mod.dynamicModule ? 0x01 : 0x00;
    const globalEntries: number[][] = mod.dynamicModule && mod.deepCalls ? [] : [
      [VAL.REF, ...sleb128(TYPE_IDX.UNWIND), 0x00, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.UNWIND), OP.END],
      [VAL.I32, 0x01, OP.I32_CONST, ...sleb128(DEFAULT_FUEL), OP.END],
      nullFrameGlobal(), // G_STACK
      nullFrameGlobal(), // G_SEG_HEAD
      nullFrameGlobal(), // G_SEG_TAIL
      nullFrameGlobal(), // G_PENDING
    ];
    globalEntries.push(
      [VAL.REF, ...sleb128(TYPE_IDX.NIL), singletonMut, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.NIL), OP.END],
      [VAL.REF, ...sleb128(TYPE_IDX.BOOL), singletonMut, OP.I32_CONST, 1, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.BOOL), OP.END],
      [VAL.REF, ...sleb128(TYPE_IDX.BOOL), singletonMut, OP.I32_CONST, 0, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.BOOL), OP.END],
    );
    for (let i = 0; i < mod.symbols.length; i++) {
      const symId = mod.symbolIds ? (mod.symbolIds[i] ?? i) : i;
      globalEntries.push([
        VAL.REF, ...sleb128(TYPE_IDX.SYM), singletonMut,
        OP.I32_CONST, ...sleb128(symId),
        OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.SYM),
        OP.END,
      ]);
    }
    for (let i = 0; i < mod.redefinableFnNames.length; i++) {
      globalEntries.push([
        VAL.I32, 0x01,
        OP.I32_CONST, ...sleb128(-1),
        OP.END,
      ]);
    }
    // G_SYM_VALS: in-Wasm $Vec global value table indexed by $Sym.id
    const symValsCap = mod.dynamicModule ? 0 : Math.max(16384, mod.symbols.length * 2);
    globalEntries.push([
      VAL.REF, ...sleb128(TYPE_IDX.VEC), singletonMut,
      OP.I32_CONST, ...sleb128(symValsCap),
      OP.GC_PREFIX, GC.ARRAY_NEW_DEFAULT, ...uleb128(TYPE_IDX.VEC),
      OP.END,
    ]);
    // Zero-capture closure singletons: (global (ref $Closure) (struct.new $Closure (ref.func $fn) (ref.null $Env)))
    for (const fnIdx of mod.zeroCapClosFnIdxs ?? []) {
      globalEntries.push([
        VAL.REF, ...sleb128(TYPE_IDX.CLOSURE), 0x00,
        OP.REF_FUNC, ...uleb128(fnIdx),
        OP.REF_NULL, ...sleb128(TYPE_IDX.ENV),
        OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.CLOSURE),
        OP.END,
      ]);
    }
    const globalSecPayload = encodeVec(globalEntries);

    // Export Section (id = 7) — export functions AND $err_tag (kind = 0x04) for JS host interop!
    const exportNames: string[] = [];
    const exportEntries: number[][] = [];
    const importOffset = mod.imports.length;
    mod.functions.forEach((f, i) => {
      if (f.exportName) {
        exportNames.push(f.exportName);
        exportEntries.push([...encodeName(f.exportName), 0x00, ...uleb128(importOffset + i)]);
      }
    });
    exportNames.push('$err_tag');
    exportEntries.push([...encodeName('$err_tag'), 0x04, ...uleb128(TAG_IDX.SHEN_ERR)]);
    if (!mod.dynamicModule) {
      driveGlobals.forEach(({ name }, index) => {
        exportNames.push(name);
        exportEntries.push([...encodeName(name), 0x03, ...uleb128(index)]);
      });
    }
    const exportSecPayload = encodeVec(exportEntries);

    // Declarative Element Section (id = 9)
    const refFuncIdxs: number[] = [];
    mod.functions.forEach((f, i) => {
      if (f.referencedAsFuncref) refFuncIdxs.push(importOffset + i);
    });
    const elemSecPayload =
      refFuncIdxs.length > 0
        ? [0x01, 0x03, 0x00, ...encodeVec(refFuncIdxs.map((idx) => uleb128(idx)))]
        : [];

    // Code Section (id = 10)
    const codeEntries = mod.functions.map((f) => {
      const localGroups: Array<{ count: number; type: number[] }> = [];
      for (const loc of f.locals) {
        const last = localGroups[localGroups.length - 1];
        if (last && last.type.length === loc.type.length && last.type.every((b, k) => b === loc.type[k])) {
          last.count++;
        } else {
          localGroups.push({ count: 1, type: loc.type });
        }
      }
      const localsBytes = encodeVec(localGroups.map((g) => [...uleb128(g.count), ...g.type]));
      const body = [...localsBytes, ...f.bodyBytes];
      return [...uleb128(body.length), ...body];
    });
    const codeSecPayload = encodeVec(codeEntries);

    const binary = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d,
      0x01, 0x00, 0x00, 0x00,
      ...encodeSection(1, typeSecPayload),
      ...encodeSection(2, importSecPayload),
      ...encodeSection(3, funcSecPayload),
      ...encodeSection(13, tagSecPayload),
      ...encodeSection(6, globalSecPayload),
      ...encodeSection(7, exportSecPayload),
      ...encodeSection(9, elemSecPayload),
      ...encodeSection(10, codeSecPayload),
    ]);

    let valid = false;
    let validationError: string | null = null;
    try {
      valid = WebAssembly.validate(binary);
      if (!valid) {
        new WebAssembly.Module(binary);
      }
    } catch (e) {
      valid = false;
      validationError = e instanceof Error ? e.message : String(e);
    }

    const wat = renderWAT(mod);
    const userCount = mod.functions.filter((f) => f.kind !== 'runtime' && f.kind !== 'bridge').length;

    return {
      lang: 'L8: WasmGC Binary',
      optLevel: mod.optLevel,
      deepCalls: mod.deepCalls,
      redefinable: mod.redefinable,
      redefinableFnNames: mod.redefinableFnNames,
      binary,
      wat,
      valid,
      validationError,
      symbols: mod.symbols,
      strings: mod.strings,
      exports: exportNames,
      externalFns: mod.externalFns,
      stats: {
        binaryBytes: binary.length,
        watLines: wat.split('\n').length,
        fnCount: userCount,
        tailCalls: mod.stats.tailCallInstructions,
        closures: mod.stats.closureAllocations,
        eqFastOps: mod.stats.eqFastInstructions,
        tryTables: mod.stats.tryTableCount,
        trapBranchesInlined: mod.stats.trapBranchesInlined,
        i32Workers: mod.stats.i32WorkerCount,
        consCastsEliminated: mod.stats.consCastsEliminated,
        unwindPoints: mod.stats.unwindPoints,
      },
    };
  },
  prettyPrint(ir) {
    return ir.wat;
  },
  measure(ir): PassMetrics {
    return {
      nodeCount: ir.stats.binaryBytes,
      fnCount: ir.stats.fnCount,
      tailCalls: ir.stats.tailCalls,
      closures: ir.stats.closures,
      eqFastOps: ir.stats.eqFastOps,
    };
  },
};

function renderWAT(mod: L7_WasmGCModule): string {
  const lines: string[] = [
    `(module ;; optLevel=${mod.optLevel}${mod.deepCalls ? ' deepCalls=true' : ''}${mod.redefinable ? ' redefinable=true' : ''}`,
    '  ;; ── WasmGC Recursive Type Group (Zero linear memory, GC-managed Shen heap) ──',
    '  (rec',
    '    (type $Nil     (struct))',
    '    (type $Bool    (struct (field i32)))',
    '    (type $Float   (struct (field f64)))',
    '    (type $Sym     (struct (field i32)))',
    '    (type $Str     (struct (field externref)))',
    '    (type $Cons    (struct (field eqref) (field (mut eqref))))',
    '    (type $Vec     (array (mut eqref)))',
    '    (type $Env     (array (mut eqref)))',
    '    (type $Fn1     (func (param (ref null $Env) eqref) (result eqref)))',
    '    (type $Closure (struct (field (ref $Fn1)) (field (ref null $Env))))',
    '    (type $Err     (struct (field externref)))',
    '    (type $Unwind  (struct))',
    '    (type $Frame   (struct (field (ref null $Fn1)) (field (ref null $Env)) (field i32) (field (mut (ref null $Frame)))))',
    '  )',
    '',
    '  ;; ── Native Wasm 3.0 Exception Tags ──',
    '  (tag $shen_err (export "$err_tag") (param eqref))',
    '  (tag $i31_overflow)',
    '',
    '  ;; ── Minimal JS Host Interop Imports ──',
  ];

  for (const imp of mod.imports) {
    const ps = imp.watParams.length ? ' ' + imp.watParams.map((t) => `(param ${t})`).join(' ') : '';
    const rs = imp.watResults.length ? ' ' + imp.watResults.map((t) => `(result ${t})`).join(' ') : '';
    lines.push(`  (import "${imp.module}" "${imp.name}" (func $${imp.module}.${imp.name}${ps}${rs}))`);
  }

  lines.push('');
  lines.push('  ;; ── Canonical Singletons, Fuel/Unwind State & Interned Symbols ──');
  const driveGlobal = (name: string, type: string, init: string) => {
    const binding = mod.deepCalls ? `(export "$${name}") ` : '';
    lines.push(mod.deepCalls && mod.dynamicModule
      ? `  (import "drive" "$${name}" (global $g_${name} ${type}))`
      : `  (global $g_${name} ${binding}${type} ${init})`);
  };
  driveGlobal('unwind', mod.deepCalls && mod.dynamicModule ? '(ref null $Unwind)' : '(ref $Unwind)', '(struct.new $Unwind)');
  driveGlobal('fuel', '(mut i32)', `(i32.const ${DEFAULT_FUEL})`);
  for (const name of ['stack', 'seg_head', 'seg_tail', 'pending']) {
    driveGlobal(name, '(mut (ref null $Frame))', '(ref.null $Frame)');
  }
  lines.push('  (global $g_nil      (ref $Nil)               (struct.new $Nil))');
  lines.push('  (global $g_true     (ref $Bool)              (struct.new $Bool (i32.const 1)))');
  lines.push('  (global $g_false    (ref $Bool)              (struct.new $Bool (i32.const 0)))');
  mod.symbols.forEach((sym, i) => {
    lines.push(`  (global $sym_${i} (ref $Sym) (struct.new $Sym (i32.const ${i}))) ;; '${sym}`);
  });
  mod.redefinableFnNames.forEach((name, i) => {
    lines.push(`  (global $dyn_${i} (mut i32) (i32.const -1)) ;; mutable cell: ${name}`);
  });

  const declFuncs = mod.functions.filter((f) => f.referencedAsFuncref);
  if (declFuncs.length > 0) {
    lines.push('');
    lines.push(`  (elem declare func ${declFuncs.map((f) => f.watName).join(' ')})`);
  }

  lines.push('');
  lines.push('  ;; ── Compiled Shen / KLambda Functions & Specialized i32 Workers ──');
  for (const f of mod.functions) {
    if (f.kind === 'runtime' || f.kind === 'bridge') continue;
    const exp = f.exportName ? ` (export "${f.exportName}")` : '';
    const ps = f.watParams.length ? ' ' + f.watParams.join(' ') : '';
    const rs = f.watResults.length ? ' ' + f.watResults.join(' ') : '';
    lines.push(`  (func ${f.watName}${exp}${ps}${rs}`);
    for (const loc of f.locals) {
      lines.push(`    (local ${sanitizeWatName(loc.name)} ${loc.watType})`);
    }
    for (const l of f.watLines) {
      lines.push(`    ${l}`);
    }
    lines.push('  )');
    lines.push('');
  }

  const rtCount = mod.functions.filter((f) => f.kind === 'runtime').length;
  const brCount = mod.functions.filter((f) => f.kind === 'bridge').length;
  lines.push(`  ;; (+ ${rtCount} inline WasmGC runtime helpers & ${brCount} JS interop bridge functions compiled into binary)`);
  lines.push(')');
  return lines.join('\n');
}
