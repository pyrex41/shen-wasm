/**
 * Nanopass IR AST Definitions for Shen / KLambda -> WasmGC
 *
 * Each language level (L0 through L6) is a distinct, strictly typed AST
 * enforcing structural invariants verified at every pass boundary.
 */

export interface PrimMeta {
  name: string;
  arity: number;
  pure: boolean;
  category:
    | 'arithmetic'
    | 'comparison'
    | 'cons'
    | 'vector'
    | 'string'
    | 'symbol'
    | 'global'
    | 'error'
    | 'predicate'
    | 'io-eval';
  wasmgcLowering: string;
}

export const KL_PRIMITIVES: Record<string, PrimMeta> = {
  // Arithmetic
  '+': { name: '+', arity: 2, pure: true, category: 'arithmetic', wasmgcLowering: 'i31 fast-path i32.add / $Float f64.add' },
  '-': { name: '-', arity: 2, pure: true, category: 'arithmetic', wasmgcLowering: 'i31 fast-path i32.sub / $Float f64.sub' },
  '*': { name: '*', arity: 2, pure: true, category: 'arithmetic', wasmgcLowering: 'f64.mul -> i31ref if exact int else $Float (overflow-safe)' },
  '/': { name: '/', arity: 2, pure: true, category: 'arithmetic', wasmgcLowering: 'f64.div -> i31ref if exact int else $Float' },

  // Comparisons
  '=': { name: '=', arity: 2, pure: true, category: 'comparison', wasmgcLowering: 'ref.eq fast-path / recursive structural $rt_eq' },
  '<': { name: '<', arity: 2, pure: true, category: 'comparison', wasmgcLowering: 'i31 fast-path i32.lt_s / f64.lt' },
  '>': { name: '>', arity: 2, pure: true, category: 'comparison', wasmgcLowering: 'i31 fast-path i32.gt_s / f64.gt' },
  '<=': { name: '<=', arity: 2, pure: true, category: 'comparison', wasmgcLowering: 'i31 fast-path i32.le_s / f64.le' },
  '>=': { name: '>=', arity: 2, pure: true, category: 'comparison', wasmgcLowering: 'i31 fast-path i32.ge_s / f64.ge' },

  // Cons cells (WasmGC $Cons struct)
  cons: { name: 'cons', arity: 2, pure: true, category: 'cons', wasmgcLowering: 'struct.new $Cons' },
  hd: { name: 'hd', arity: 1, pure: false, category: 'cons', wasmgcLowering: 'ref.cast (ref $Cons); struct.get $Cons 0' },
  tl: { name: 'tl', arity: 1, pure: false, category: 'cons', wasmgcLowering: 'ref.cast (ref $Cons); struct.get $Cons 1' },
  'cons?': { name: 'cons?', arity: 1, pure: true, category: 'predicate', wasmgcLowering: 'ref.test (ref $Cons)' },

  // Absvectors (WasmGC $Vec mutable array)
  absvector: { name: 'absvector', arity: 1, pure: false, category: 'vector', wasmgcLowering: 'array.new $Vec ($g_nil, len)' },
  '<-address': { name: '<-address', arity: 2, pure: false, category: 'vector', wasmgcLowering: 'ref.cast (ref $Vec); array.get $Vec' },
  'address->': { name: 'address->', arity: 3, pure: false, category: 'vector', wasmgcLowering: 'ref.cast (ref $Vec); array.set $Vec; return vec' },
  'absvector?': { name: 'absvector?', arity: 1, pure: true, category: 'predicate', wasmgcLowering: 'ref.test (ref $Vec)' },

  // Type predicates
  'number?': { name: 'number?', arity: 1, pure: true, category: 'predicate', wasmgcLowering: 'ref.test (ref i31) | ref.test (ref $Float)' },
  'string?': { name: 'string?', arity: 1, pure: true, category: 'predicate', wasmgcLowering: 'ref.test (ref $Str)' },
  'symbol?': { name: 'symbol?', arity: 1, pure: true, category: 'predicate', wasmgcLowering: 'ref.test (ref $Sym)' },
  'empty?': { name: 'empty?', arity: 1, pure: true, category: 'predicate', wasmgcLowering: 'ref.eq $g_nil' },

  // Strings (WasmGC $Str wrapping JS externref)
  cn: { name: 'cn', arity: 2, pure: true, category: 'string', wasmgcLowering: 'host.str_cn (externref)' },
  pos: { name: 'pos', arity: 2, pure: false, category: 'string', wasmgcLowering: 'host.str_pos (externref, i32)' },
  tlstr: { name: 'tlstr', arity: 1, pure: false, category: 'string', wasmgcLowering: 'host.str_tlstr (externref)' },
  hdstr: { name: 'hdstr', arity: 1, pure: false, category: 'string', wasmgcLowering: 'host.str_pos (externref, 0)' },
  str: { name: 'str', arity: 1, pure: false, category: 'string', wasmgcLowering: 'host.val_to_str' },
  'string->n': { name: 'string->n', arity: 1, pure: false, category: 'string', wasmgcLowering: 'host.str_to_n -> ref.i31' },
  'n->string': { name: 'n->string', arity: 1, pure: false, category: 'string', wasmgcLowering: 'host.n_to_str -> $Str' },

  // Symbols & Dual-Namespace Globals
  intern: { name: 'intern', arity: 1, pure: true, category: 'symbol', wasmgcLowering: 'host.intern -> struct.new $Sym' },
  set: { name: 'set', arity: 2, pure: false, category: 'global', wasmgcLowering: 'host.global_set (dual namespace)' },
  value: { name: 'value', arity: 1, pure: false, category: 'global', wasmgcLowering: 'host.global_get (dual namespace)' },

  // Error handling
  'simple-error': { name: 'simple-error', arity: 1, pure: false, category: 'error', wasmgcLowering: 'host.simple_error (throw)' },
  'error-to-string': { name: 'error-to-string', arity: 1, pure: true, category: 'error', wasmgcLowering: 'ref.cast (ref $Err); struct.get $Err 0 -> $Str' },

  // Thunk / eval / time / streams
  thaw: { name: 'thaw', arity: 1, pure: false, category: 'io-eval', wasmgcLowering: 'call_ref $Fn1 (thunk, $g_nil)' },
  'eval-kl': { name: 'eval-kl', arity: 1, pure: false, category: 'io-eval', wasmgcLowering: 'host.eval_kl (hybrid interpreter)' },
  'get-time': { name: 'get-time', arity: 1, pure: false, category: 'io-eval', wasmgcLowering: 'host.get_time -> $Float' },
  'write-byte': { name: 'write-byte', arity: 2, pure: false, category: 'io-eval', wasmgcLowering: 'host.write_byte' },
  'read-byte': { name: 'read-byte', arity: 1, pure: false, category: 'io-eval', wasmgcLowering: 'host.read_byte' },
  open: { name: 'open', arity: 2, pure: false, category: 'io-eval', wasmgcLowering: 'host.open_stream' },
  close: { name: 'close', arity: 1, pure: false, category: 'io-eval', wasmgcLowering: 'host.close_stream' },
  'pr': { name: 'pr', arity: 2, pure: false, category: 'io-eval', wasmgcLowering: 'host.pr' },
  'write-string': { name: 'write-string', arity: 2, pure: false, category: 'io-eval', wasmgcLowering: 'host.io_op (bulk string write)' },
  // Inline Shen core predicates, native fast hash, & bulk reader helper
  not: { name: 'not', arity: 1, pure: false, category: 'predicate', wasmgcLowering: 'call $rt_is_true; i32.eqz -> $Bool' },
  'integer?': { name: 'integer?', arity: 1, pure: true, category: 'predicate', wasmgcLowering: 'ref.test i31 || finite trunc($Float)' },
  hash: { name: 'hash', arity: 2, pure: false, category: 'symbol', wasmgcLowering: 'in-Wasm i31/$Sym hash / host.val_hash' },
  'shen-wasm.str-scan': { name: 'shen-wasm.str-scan', arity: 3, pure: false, category: 'string', wasmgcLowering: 'host.str_scan (bulk KL reader)' },
};

// ============================================================================
// L0: KL-Src (Full KLambda Surface Syntax)
// ============================================================================

export type L0_Expr =
  | { tag: 'Num'; value: number }
  | { tag: 'Str'; value: string }
  | { tag: 'Bool'; value: boolean }
  | { tag: 'Nil' }
  | { tag: 'Sym'; name: string }
  | { tag: 'If'; test: L0_Expr; conseq: L0_Expr; alt: L0_Expr }
  | { tag: 'Cond'; clauses: Array<{ test: L0_Expr; body: L0_Expr }> }
  | { tag: 'And'; left: L0_Expr; right: L0_Expr }
  | { tag: 'Or'; left: L0_Expr; right: L0_Expr }
  | { tag: 'Do'; first: L0_Expr; second: L0_Expr }
  | { tag: 'Let'; name: string; init: L0_Expr; body: L0_Expr }
  | { tag: 'Lambda'; param: string; body: L0_Expr }
  | { tag: 'Freeze'; body: L0_Expr }
  | { tag: 'TrapError'; body: L0_Expr; handler: L0_Expr }
  | { tag: 'App'; fn: L0_Expr; args: L0_Expr[] };

export interface L0_Defun {
  tag: 'Defun';
  name: string;
  params: string[];
  body: L0_Expr;
}

export interface L0_Program {
  lang: 'L0: KL-Src';
  defuns: L0_Defun[];
  topExprs: L0_Expr[];
}

// ============================================================================
// L1: KL-Core (Control & Sugar Eliminated: no cond, and, or, freeze, do)
// ============================================================================

export type L1_Expr =
  | { tag: 'Num'; value: number }
  | { tag: 'Str'; value: string }
  | { tag: 'Bool'; value: boolean }
  | { tag: 'Nil' }
  | { tag: 'Sym'; name: string }
  | { tag: 'If'; test: L1_Expr; conseq: L1_Expr; alt: L1_Expr }
  | { tag: 'Let'; name: string; init: L1_Expr; body: L1_Expr }
  | { tag: 'Lambda'; param: string; body: L1_Expr }
  | { tag: 'TrapError'; body: L1_Expr; handler: L1_Expr }
  | { tag: 'App'; fn: L1_Expr; args: L1_Expr[] };

export interface L1_Defun {
  tag: 'Defun';
  name: string;
  params: string[];
  body: L1_Expr;
}

export interface L1_Program {
  lang: 'L1: KL-Core';
  defuns: L1_Defun[];
  topExprs: L1_Expr[];
}

// ============================================================================
// L2: KL-Alpha (Dual-Namespace Resolved & Alpha-Renamed)
// ============================================================================

export type L2_Expr =
  | { tag: 'Num'; value: number }
  | { tag: 'Str'; value: string }
  | { tag: 'Bool'; value: boolean }
  | { tag: 'Nil' }
  | { tag: 'SymLit'; name: string }
  | { tag: 'VarRef'; name: string }
  | { tag: 'FnRef'; name: string; arity: number }
  | { tag: 'If'; test: L2_Expr; conseq: L2_Expr; alt: L2_Expr }
  | { tag: 'Let'; name: string; init: L2_Expr; body: L2_Expr }
  | { tag: 'Lambda'; param: string; body: L2_Expr }
  | { tag: 'TrapError'; body: L2_Expr; handler: L2_Expr }
  | { tag: 'PrimCall'; prim: string; args: L2_Expr[] }
  | { tag: 'DirectCall'; fn: string; args: L2_Expr[] }
  | { tag: 'DynCall'; callee: L2_Expr; args: L2_Expr[] };

export interface L2_Defun {
  tag: 'Defun';
  name: string;
  params: string[];
  body: L2_Expr;
}

export interface L2_Program {
  lang: 'L2: KL-Alpha';
  defuns: L2_Defun[];
  topExprs: L2_Expr[];
  externalFns: Record<string, number>; // Unresolved defuns (e.g. compiling single kernel .kl file)
}

export type CompileOptLevel = 'O0' | 'O2';

// ============================================================================
// L3: KL-Closed (Closure-Converted & Lambda-Lifted: ZERO nested lambdas)
// ============================================================================

export type L3_Expr =
  | { tag: 'Num'; value: number }
  | { tag: 'Str'; value: string }
  | { tag: 'Bool'; value: boolean }
  | { tag: 'Nil' }
  | { tag: 'SymLit'; name: string }
  | { tag: 'VarRef'; name: string }
  | { tag: 'EnvRef'; index: number; origName: string }
  | { tag: 'MakeClosure'; fnId: string; captures: L3_Expr[] }
  | { tag: 'If'; test: L3_Expr; conseq: L3_Expr; alt: L3_Expr }
  | { tag: 'Let'; name: string; init: L3_Expr; body: L3_Expr }
  | { tag: 'TrapCall'; thunk: L3_Expr; handler: L3_Expr }
  | { tag: 'TryInline'; body: L3_Expr; errVar: string | null; handlerBody?: L3_Expr; handlerExpr?: L3_Expr }
  | { tag: 'PrimCall'; prim: string; args: L3_Expr[] }
  | { tag: 'DirectCall'; fn: string; args: L3_Expr[] }
  | { tag: 'ClosureCall'; callee: L3_Expr; arg: L3_Expr };

export interface L3_Function {
  tag: 'Fn';
  name: string;
  kind: 'defun' | 'lambda' | 'thunk' | 'curry-adapter' | 'entry';
  hasEnv: boolean;
  params: string[];
  body: L3_Expr;
}

export interface L3_Program {
  lang: 'L3: KL-Closed';
  functions: L3_Function[];
  externalFns: Record<string, number>;
}

// ============================================================================
// L4: KL-Tail (Tail-Call Annotated for return_call / return_call_ref)
// ============================================================================

export type L4_Expr =
  | { tag: 'Num'; value: number }
  | { tag: 'Str'; value: string }
  | { tag: 'Bool'; value: boolean }
  | { tag: 'Nil' }
  | { tag: 'SymLit'; name: string }
  | { tag: 'VarRef'; name: string }
  | { tag: 'EnvRef'; index: number; origName: string }
  | { tag: 'MakeClosure'; fnId: string; captures: L4_Expr[] }
  | { tag: 'If'; test: L4_Expr; conseq: L4_Expr; alt: L4_Expr }
  | { tag: 'Let'; name: string; init: L4_Expr; body: L4_Expr }
  | { tag: 'TrapCall'; thunk: L4_Expr; handler: L4_Expr }
  | { tag: 'TryInline'; body: L4_Expr; errVar: string | null; handlerBody?: L4_Expr; handlerExpr?: L4_Expr }
  | { tag: 'PrimCall'; prim: string; args: L4_Expr[] }
  | { tag: 'DirectCall'; fn: string; args: L4_Expr[]; tail: boolean }
  | { tag: 'ClosureCall'; callee: L4_Expr; arg: L4_Expr; tail: boolean };

export interface L4_Function {
  tag: 'Fn';
  name: string;
  kind: 'defun' | 'lambda' | 'thunk' | 'curry-adapter' | 'entry';
  hasEnv: boolean;
  params: string[];
  body: L4_Expr;
}

export interface L4_Program {
  lang: 'L4: KL-Tail';
  functions: L4_Function[];
  externalFns: Record<string, number>;
}

// ============================================================================
// L5: KL-ANF (Administrative Normal Form: every operand is an Atom)
// ============================================================================

export type L5_Atom =
  | { tag: 'Num'; value: number }
  | { tag: 'Str'; value: string }
  | { tag: 'Bool'; value: boolean }
  | { tag: 'Nil' }
  | { tag: 'SymLit'; name: string }
  | { tag: 'VarRef'; name: string }
  | { tag: 'EnvRef'; index: number; origName: string };

export type L5_CExpr =
  | { tag: 'Atom'; atom: L5_Atom }
  | { tag: 'MakeClosure'; fnId: string; captures: L5_Atom[] }
  | { tag: 'TrapCall'; thunk: L5_Atom; handler: L5_Atom }
  | { tag: 'TryInline'; body: L5_AExpr; errVar: string | null; handlerBody?: L5_AExpr; handlerExpr?: L5_Atom }
  | { tag: 'PrimCall'; prim: string; args: L5_Atom[] }
  | { tag: 'DirectCall'; fn: string; args: L5_Atom[]; tail: boolean }
  | { tag: 'ClosureCall'; callee: L5_Atom; arg: L5_Atom; tail: boolean }
  | { tag: 'If'; test: L5_Atom; conseq: L5_AExpr; alt: L5_AExpr };

export type L5_AExpr =
  | { tag: 'Halt'; expr: L5_CExpr }
  | { tag: 'Let'; name: string; init: L5_CExpr; body: L5_AExpr };

export interface L5_Function {
  tag: 'Fn';
  name: string;
  kind: 'defun' | 'lambda' | 'thunk' | 'curry-adapter' | 'entry';
  hasEnv: boolean;
  params: string[];
  body: L5_AExpr;
}

export interface L5_Program {
  lang: 'L5: KL-ANF';
  functions: L5_Function[];
  externalFns: Record<string, number>;
}

// ============================================================================
// L6: KL-Opt (Peephole Optimized: EqFast, Unboxed IfTest, TryInline, i32 Workers)
// ============================================================================

export type L6_Atom = L5_Atom;

export type L6_Test =
  | { kind: 'Atom'; atom: L6_Atom }
  | { kind: 'EqFast'; left: L6_Atom; right: L6_Atom; reason: 'nil' | 'bool' | 'sym' | 'i31' }
  | { kind: 'PrimTest'; prim: string; args: L6_Atom[] };

export type L6_CExpr =
  | { tag: 'Atom'; atom: L6_Atom }
  | { tag: 'MakeClosure'; fnId: string; captures: L6_Atom[] }
  | { tag: 'TrapCall'; thunk: L6_Atom; handler: L6_Atom }
  | { tag: 'TryInline'; body: L6_AExpr; errVar: string | null; handlerBody?: L6_AExpr; handlerExpr?: L6_Atom }
  | { tag: 'EqFast'; left: L6_Atom; right: L6_Atom; reason: 'nil' | 'bool' | 'sym' | 'i31' }
  | { tag: 'PrimCall'; prim: string; args: L6_Atom[] }
  | { tag: 'DirectCall'; fn: string; args: L6_Atom[]; tail: boolean }
  | { tag: 'ClosureCall'; callee: L6_Atom; arg: L6_Atom; tail: boolean }
  | { tag: 'If'; test: L6_Test; conseq: L6_AExpr; alt: L6_AExpr };

export type L6_AExpr =
  | { tag: 'Halt'; expr: L6_CExpr }
  | { tag: 'Let'; name: string; init: L6_CExpr; body: L6_AExpr };

export interface I32WorkerSpec {
  fnName: string;
  paramNames: string[];
  returnKind: 'i32' | 'eqref';
}

export interface L6_Function {
  tag: 'Fn';
  name: string;
  kind: 'defun' | 'lambda' | 'thunk' | 'curry-adapter' | 'entry';
  hasEnv: boolean;
  params: string[];
  body: L6_AExpr;
}

export interface L6_Program {
  lang: 'L6: KL-Opt';
  optLevel: CompileOptLevel;
  functions: L6_Function[];
  externalFns: Record<string, number>;
  i32Workers: Record<string, I32WorkerSpec>;
  optStats: {
    constFolded: number;
    eqSpecialized: number;
    branchesFused: number;
    inlineTryTables: number;
    i32WorkersGenerated: number;
    deadLetsEliminated: number;
  };
}
