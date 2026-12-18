This file is a merged representation of a subset of the codebase, containing specifically included files, combined into a single document by Repomix.

# File Summary

## Purpose
This file contains a packed representation of a subset of the repository's contents that is considered the most important context.
It is designed to be easily consumable by AI systems for analysis, code review,
or other automated processes.

## File Format
The content is organized as follows:
1. This summary section
2. Repository information
3. Directory structure
4. Repository files (if enabled)
5. Multiple file entries, each consisting of:
  a. A header with the file path (## File: path/to/file)
  b. The full contents of the file in a code block

## Usage Guidelines
- This file should be treated as read-only. Any changes should be made to the
  original repository files, not this packed version.
- When processing this file, use the file path to distinguish
  between different files in the repository.
- Be aware that this file may contain sensitive information. Handle it with
  the same level of security as you would the original repository.

## Notes
- Some files may have been excluded based on .gitignore rules and Repomix's configuration
- Binary files are not included in this packed representation. Please refer to the Repository Structure section for a complete list of file paths, including binary files
- Only files matching these patterns are included: src/compiler/nanopass/passes.ts, src/compiler/superopt/verifier.ts, src/compiler/wasmgc/lower.ts, src/compiler/wasmgc/runtime.ts, src/data/presets.ts
- Files matching patterns in .gitignore are excluded
- Files matching default ignore patterns are excluded
- Files are sorted by Git change count (files with more changes are at the bottom)

# Directory Structure
```
src/
  compiler/
    nanopass/
      passes.ts
    superopt/
      verifier.ts
    wasmgc/
      lower.ts
      runtime.ts
  data/
    presets.ts
```

# Files

## File: src/data/presets.ts
```typescript
/**
 * Curated KLambda / Shen Example Programs & PR #26 Benchmark Suite
 */

export interface CodePreset {
  id: string;
  title: string;
  category: string;
  description: string;
  source: string;
}

export const CODE_PRESETS: CodePreset[] = [
  {
    id: 'even-odd-tco',
    title: 'Mutual Tail Recursion (1M calls)',
    category: 'Tail Calls',
    description: 'Mutually recursive even?/odd? compiled to Wasm return_call (0x12) with zero stack growth.',
    source: `; Mutual tail recursion compiled directly to WasmGC return_call (0x12)
; Runs 1,000,000 nested calls in O(1) stack space without a side stack or trampoline.

(defun even? (N)
  (cond
    ((= N 0) true)
    (true (odd? (- N 1)))))

(defun odd? (N)
  (cond
    ((= N 0) false)
    (true (even? (- N 1)))))

(even? 1000000)
`,
  },
  {
    id: 'fib',
    title: 'Fibonacci (i31ref fast path)',
    category: 'Arithmetic',
    description: 'Classic recursive fib(26) executing unboxed i31ref arithmetic with zero heap allocations.',
    source: `; Recursive Fibonacci using unboxed WasmGC i31ref integers
; Zero GC heap allocations on the entire call tree.

(defun fib (N)
  (if (< N 2)
      N
      (+ (fib (- N 1)) (fib (- N 2)))))

(fib 26)
`,
  },
  {
    id: 'closures-fold',
    title: 'Curried Closures & Higher-Order Fold',
    category: 'Closures',
    description: 'Demonstrates free-variable capture into WasmGC $Env arrays and return_call_ref dispatch.',
    source: `; Higher-order curried closures lifted by Pass 3 (Closure Conversion)
; Captured variables live in WasmGC $Env arrays; calls use call_ref / return_call_ref.

(defun foldl (F Acc Xs)
  (cond
    ((= () Xs) Acc)
    (true (foldl F ((F Acc) (hd Xs)) (tl Xs)))))

(defun map-list (F Xs)
  (if (= () Xs)
      ()
      (cons (F (hd Xs)) (map-list F (tl Xs)))))

(defun make-affine (Scale Bias)
  (lambda X (+ (* Scale X) Bias)))

(let transform (make-affine 3 7)
  (let add (lambda A (lambda B (+ A B)))
    (let mapped (map-list transform [1 2 3 4 5])
      (cons mapped (cons (foldl add 0 mapped) ())))))
`,
  },
  {
    id: 'nrev',
    title: 'Naive List Reverse ($Cons GC)',
    category: 'GC Allocation',
    description: 'Allocates WasmGC $Cons structs directly on the host garbage collector with specialized nil ref.eq.',
    source: `; Naive list reverse stressing WasmGC $Cons struct allocation
; Notice Pass 6 specializes (= () Xs) into single-instruction ref.eq!

(defun range-h (N Acc)
  (if (= N 0)
      Acc
      (range-h (- N 1) (cons N Acc))))

(defun append (Xs Ys)
  (if (= () Xs)
      Ys
      (cons (hd Xs) (append (tl Xs) Ys))))

(defun nrev (Xs)
  (if (= () Xs)
      ()
      (append (nrev (tl Xs)) (cons (hd Xs) ()))))

(nrev (range-h 12 ()))
`,
  },
  {
    id: 'dict-slice',
    title: 'Shen 43.7 Dictionary Slice (absvector)',
    category: 'Kernel 43.7',
    description: 'Runnable excerpt from official Shen 43.7 dict.kl using WasmGC $Vec mutable arrays & symbols.',
    source: `; Runnable excerpt from official Shen OS Kernel 43.7 (klambda/dict.kl)
; Uses WasmGC $Vec (array (mut eqref)), canonical $Sym globals, and trap-error.

(defun fillvector (Vec I Max Val)
  (if (> I Max)
      Vec
      (do (address-> Vec I Val)
          (fillvector Vec (+ I 1) Max Val))))

(defun shen.dict (Cap)
  (cond
    ((< Cap 1) (simple-error "invalid initial dict size"))
    (true
      (let V (absvector (+ 3 Cap))
        (do (address-> V 0 shen.dictionary)
            (address-> V 1 Cap)
            (address-> V 2 0)
            (fillvector V 3 (+ 2 Cap) ()))))))

(defun shen.dict? (X)
  (and (absvector? X)
       (= (trap-error (<-address X 0) (lambda E shen.not-dictionary))
          shen.dictionary)))

(defun assoc-get (Key Bucket)
  (cond
    ((= () Bucket) (simple-error (cn "key not found: " (str Key))))
    ((= Key (hd (hd Bucket))) (tl (hd Bucket)))
    (true (assoc-get Key (tl Bucket)))))

(let D (shen.dict 4)
  (do (address-> D 3 (cons (cons wasm-gc "zero-C-runtime") ()))
      (let ok (shen.dict? D)
        (let found (assoc-get wasm-gc (<-address D 3))
          (cons ok (cons found ()))))))
`,
  },
  {
    id: 'trap-error',
    title: 'Error Trapping & Recovery',
    category: 'Exceptions',
    description: 'Lifts trap-error protected body into a WasmGC closure thunk across the JS exception boundary.',
    source: `; trap-error lifts its body into a WasmGC thunk closure ($try_k)
; simple-error throws across the WasmGC/JS boundary and invokes the handler closure.

(defun safe-div (A B)
  (trap-error
    (if (= B 0)
        (simple-error "division by zero")
        (/ A B))
    (lambda E (cn "recovered: " (error-to-string E)))))

(cons (safe-div 84 2)
      (cons (safe-div 10 0) ()))
`,
  },
  {
    id: 'hybrid-eval-kl',
    title: 'Hybrid eval-kl + Compiled WasmGC',
    category: 'Hybrid Eval',
    description: 'Matches tizoc\'s design: compiled WasmGC functions invoked dynamically by the embedded eval-kl interpreter.',
    source: `; Compiled WasmGC defun invoked dynamically via the embedded eval-kl interpreter!
; Both share the exact same WasmGC heap objects ($Cons, i31ref, $Sym) and globals.

(defun hyp-sq (A B)
  (+ (* A A) (* B B)))

(let expr (cons hyp-sq (cons 5 (cons 12 ())))
  (do (set *last-expr* expr)
      (let val (eval-kl (value *last-expr*))
        (cons (str expr) (cons val ())))))
`,
  },
  {
    id: 'trap-control-flow',
    title: 'Zero-Throw Kernel trap-error',
    category: 'Exceptions',
    description: 'Shen kernel idioms (bound?, <-address bounds probe, string->byte) lowered in O2 to local branches with zero Wasm throw.',
    source: `; Shen's kernel uses trap-error as ordinary control flow:
;   bound?            -> (trap-error (value S) (lambda _ false))
;   shen.string->byte -> (trap-error (string->n (pos S I)) (lambda _ -1))
;   vector probing    -> (trap-error (<-address V I) (lambda _ end))
; In O2, when the handler ignores E, Pass 7 emits a local branch (zero try_table / throw!).

(defun bound? (S)
  (and (symbol? S)
       (let V (trap-error (value S) (lambda E shen.this-symbol-is-unbound))
         (if (= V shen.this-symbol-is-unbound) false true))))

(defun string->byte (S I)
  (trap-error (string->n (pos S I)) (lambda E -1)))

(defun sum-bytes (S I Acc)
  (let B (string->byte S I)
    (if (= B -1)
        Acc
        (sum-bytes S (+ I 1) (+ Acc B)))))

(defun vec-sum (V I Acc)
  (let X (trap-error (<-address V I) (lambda E done))
    (if (= X done)
        Acc
        (vec-sum V (+ I 1) (+ Acc X)))))

(let V (absvector 4)
  (do (address-> V 0 10)
      (address-> V 1 20)
      (address-> V 2 30)
      (address-> V 3 40)
      (set *pi* 3.14)
      (cons (bound? *pi*)
            (cons (bound? *unset*)
                  (cons (sum-bytes "Shen" 0 0)
                        (cons (vec-sum V 0 0) ()))))))
`,
  },
];

export interface BenchmarkSpec {
  id: string;
  name: string;
  prRefLabel: string;
  prAotDeepNs: number;
  prJitNs: number;
  iterations: number;
  callsPerRun: number;
  description: string;
  source: string;
}

export const PR26_BENCHMARKS: BenchmarkSpec[] = [
  {
    id: 'fib',
    name: 'fib (24)',
    prRefLabel: 'fib',
    prAotDeepNs: 1.54,
    prJitNs: 1.05,
    iterations: 1,
    callsPerRun: 150049, // 2*fib(25) - 1 = 150,049 calls for fib(24)
    description: 'Recursive Fibonacci(24) — 150,049 direct WasmGC calls with unboxed i31ref integers.',
    source: `(defun fib (N)
  (if (< N 2)
      N
      (+ (fib (- N 1)) (fib (- N 2)))))
(fib 24)`,
  },
  {
    id: 'even-odd',
    name: 'even?/odd? tail calls',
    prRefLabel: 'even?/odd? tail calls',
    prAotDeepNs: 0.50,
    prJitNs: 0.44,
    iterations: 1,
    callsPerRun: 2000000,
    description: '2,000,000 mutually recursive tail calls via native Wasm return_call (0x12).',
    source: `(defun even? (N) (if (= N 0) true (odd? (- N 1))))
(defun odd? (N) (if (= N 0) false (even? (- N 1))))
(even? 2000000)`,
  },
  {
    id: 'closure-calls',
    name: 'closure calls',
    prRefLabel: 'closure calls',
    prAotDeepNs: 1.90,
    prJitNs: 1.81,
    iterations: 1,
    callsPerRun: 500000,
    description: '500,000 indirect closure calls via WasmGC call_ref / return_call_ref ($Fn1).',
    source: `(defun loop-clos (F N Acc)
  (if (= N 0)
      Acc
      (loop-clos F (- N 1) (F Acc))))
(let step (let k 1 (lambda X (+ X k)))
  (loop-clos step 500000 0))`,
  },
  {
    id: 'nrev',
    name: 'nrev (GC cons list)',
    prRefLabel: 'nrev',
    prAotDeepNs: 3.24,
    prJitNs: 1.34,
    iterations: 1,
    callsPerRun: 125500, // ~500*501/2 = 125,250 cons + append calls
    description: 'Naive reverse of a 500-element list (~125k $Cons struct.new allocations on V8 WasmGC).',
    source: `(defun mklist (N Acc)
  (if (= N 0) Acc (mklist (- N 1) (cons N Acc))))
(defun append (Xs Ys)
  (if (= () Xs) Ys (cons (hd Xs) (append (tl Xs) Ys))))
(defun nrev (Xs)
  (if (= () Xs) () (append (nrev (tl Xs)) (cons (hd Xs) ()))))
(hd (nrev (mklist 500 ())))`,
  },
  {
    id: 'trap-error',
    name: 'trap-error (no throw)',
    prRefLabel: 'trap-error',
    prAotDeepNs: 1.97,
    prJitNs: 0.94,
    iterations: 1,
    callsPerRun: 25000,
    description: '25,000 trap-error frames across the WasmGC/JS host exception boundary.',
    source: `(defun trap-loop (N Acc)
  (if (= N 0)
      Acc
      (trap-loop (- N 1) (trap-error (+ Acc 1) (lambda E 0)))))
(trap-loop 25000 0)`,
  },
];

export const SELF_HOSTED_SHEN_NANOPASS_SKETCH = `\\* Self-hosted Shen Nanopass Compiler Sketch (inspired by tizoc's note on shen-jit #26)
   Demonstrates how Shen's native pattern-matching defrules express Nanopass passes concisely. *\\

(define pass1-desugar
  [and A B]           -> [if (pass1-desugar A) (pass1-desugar B) false]
  [or A B]            -> [if (pass1-desugar A) true (pass1-desugar B)]
  [do A B]            -> [let (gensym _do) (pass1-desugar A) (pass1-desugar B)]
  [freeze Body]       -> [lambda (gensym _th) (pass1-desugar Body)]
  [cond]              -> [simple-error "condition failure"]
  [cond [true Body]]  -> (pass1-desugar Body)
  [cond [P B] | Rest] -> [if (pass1-desugar P) (pass1-desugar B) (pass1-desugar [cond | Rest])]
  [if P T F]          -> [if (pass1-desugar P) (pass1-desugar T) (pass1-desugar F)]
  [let X E B]         -> [let X (pass1-desugar E) (pass1-desugar B)]
  [lambda X B]        -> [lambda X (pass1-desugar B)]
  [trap-error B H]    -> [trap-error (pass1-desugar B) (pass1-desugar H)]
  [F | Args]          -> [(pass1-desugar F) | (map pass1-desugar Args)]
  Atom                -> Atom)

(define pass4-mark-tails
  true  [call Fn | Args]       -> [return-call Fn | Args]
  true  [apply1 Callee Arg]    -> [return-call-ref Callee Arg]
  Tail? [if P T F]             -> [if (pass4-mark-tails false P)
                                      (pass4-mark-tails Tail? T)
                                      (pass4-mark-tails Tail? F)]
  Tail? [let X Init Body]      -> [let X (pass4-mark-tails false Init)
                                         (pass4-mark-tails Tail? Body)]
  _     Expr                   -> Expr)

(define pass6-specialize-eq
  [prim = A []]                -> [ref.eq nil A []]
  [prim = [] B]                -> [ref.eq nil [] B]
  [prim = A [sym S]]           -> [ref.eq sym A [sym S]]
  [prim = [sym S] B]           -> [ref.eq sym [sym S] B]
  Expr                         -> Expr)
`;
```

## File: src/compiler/nanopass/passes.ts
```typescript
/**
 * Nanopass Compiler Passes (L0 -> L1 -> L2 -> L3 -> L4 -> L5 -> L6)
 *
 * Supports CompileOptLevel ('O0' baseline vs 'O2' profile-guided WasmGC optimizations):
 * - O2 Pass 3: Native inline TryInline (for Wasm 3.0 try_table + throw, zero thunk/handler closures)
 * - O2 Pass 6: Unboxed boolean branch fusion (IfTest), EqFast ref.eq specialization,
 *              constant folding, dead let elimination, and sound i32 worker eligibility analysis.
 */

import {
  KL_PRIMITIVES,
  type CompileOptLevel,
  type I32WorkerSpec,
  type L0_Expr,
  type L0_Program,
  type L1_Expr,
  type L1_Program,
  type L2_Expr,
  type L2_Program,
  type L3_Expr,
  type L3_Function,
  type L3_Program,
  type L4_Expr,
  type L4_Function,
  type L4_Program,
  type L5_AExpr,
  type L5_Atom,
  type L5_CExpr,
  type L5_Function,
  type L5_Program,
  type L6_AExpr,
  type L6_Atom,
  type L6_CExpr,
  type L6_Function,
  type L6_Program,
  type L6_Test,
} from './ast';
import type { LanguageSpec, Nanopass, PassMetrics } from './framework';

function escStr(s: string): string {
  return JSON.stringify(s);
}

// ============================================================================
// Pretty Printers & Node Counters for L0..L6
// ============================================================================

export function ppL0Expr(e: L0_Expr): string {
  switch (e.tag) {
    case 'Num': return String(e.value);
    case 'Str': return escStr(e.value);
    case 'Bool': return e.value ? 'true' : 'false';
    case 'Nil': return '()';
    case 'Sym': return e.name;
    case 'If': return `(if ${ppL0Expr(e.test)} ${ppL0Expr(e.conseq)} ${ppL0Expr(e.alt)})`;
    case 'Cond': return `(cond ${e.clauses.map((c) => `(${ppL0Expr(c.test)} ${ppL0Expr(c.body)})`).join(' ')})`;
    case 'And': return `(and ${ppL0Expr(e.left)} ${ppL0Expr(e.right)})`;
    case 'Or': return `(or ${ppL0Expr(e.left)} ${ppL0Expr(e.right)})`;
    case 'Do': return `(do ${ppL0Expr(e.first)} ${ppL0Expr(e.second)})`;
    case 'Let': return `(let ${e.name} ${ppL0Expr(e.init)} ${ppL0Expr(e.body)})`;
    case 'Lambda': return `(lambda ${e.param} ${ppL0Expr(e.body)})`;
    case 'Freeze': return `(freeze ${ppL0Expr(e.body)})`;
    case 'TrapError': return `(trap-error ${ppL0Expr(e.body)} ${ppL0Expr(e.handler)})`;
    case 'App': return `(${[ppL0Expr(e.fn), ...e.args.map(ppL0Expr)].join(' ')})`;
  }
}

export function ppL0Program(p: L0_Program): string {
  const parts = p.defuns.map(
    (d) => `(defun ${d.name} (${d.params.join(' ')})\n  ${ppL0Expr(d.body)})`
  );
  for (const t of p.topExprs) parts.push(ppL0Expr(t));
  return parts.join('\n\n');
}

function countL0(e: L0_Expr): number {
  switch (e.tag) {
    case 'Num': case 'Str': case 'Bool': case 'Nil': case 'Sym': return 1;
    case 'If': return 1 + countL0(e.test) + countL0(e.conseq) + countL0(e.alt);
    case 'Cond': return 1 + e.clauses.reduce((a, c) => a + countL0(c.test) + countL0(c.body), 0);
    case 'And': case 'Or': return 1 + countL0(e.left) + countL0(e.right);
    case 'Do': return 1 + countL0(e.first) + countL0(e.second);
    case 'Let': return 1 + countL0(e.init) + countL0(e.body);
    case 'Lambda': case 'Freeze': return 1 + countL0(e.body);
    case 'TrapError': return 1 + countL0(e.body) + countL0(e.handler);
    case 'App': return 1 + countL0(e.fn) + e.args.reduce((a, x) => a + countL0(x), 0);
  }
}

export function measureL0(p: L0_Program): PassMetrics {
  const nodeCount =
    p.defuns.reduce((a, d) => a + 1 + countL0(d.body), 0) +
    p.topExprs.reduce((a, e) => a + countL0(e), 0);
  return { nodeCount, fnCount: p.defuns.length, tailCalls: 0, closures: 0, eqFastOps: 0 };
}

// --- L1 ---
function ppL1Expr(e: L1_Expr): string {
  switch (e.tag) {
    case 'Num': return String(e.value);
    case 'Str': return escStr(e.value);
    case 'Bool': return e.value ? 'true' : 'false';
    case 'Nil': return '()';
    case 'Sym': return e.name;
    case 'If': return `(if ${ppL1Expr(e.test)} ${ppL1Expr(e.conseq)} ${ppL1Expr(e.alt)})`;
    case 'Let': return `(let ${e.name} ${ppL1Expr(e.init)} ${ppL1Expr(e.body)})`;
    case 'Lambda': return `(lambda ${e.param} ${ppL1Expr(e.body)})`;
    case 'TrapError': return `(trap-error ${ppL1Expr(e.body)} ${ppL1Expr(e.handler)})`;
    case 'App': return `(${[ppL1Expr(e.fn), ...e.args.map(ppL1Expr)].join(' ')})`;
  }
}

function ppL1Program(p: L1_Program): string {
  const parts = p.defuns.map(
    (d) => `(defun ${d.name} (${d.params.join(' ')})\n  ${ppL1Expr(d.body)})`
  );
  for (const t of p.topExprs) parts.push(ppL1Expr(t));
  return parts.join('\n\n');
}

function countL1(e: L1_Expr): { nodes: number; lambdas: number } {
  switch (e.tag) {
    case 'Num': case 'Str': case 'Bool': case 'Nil': case 'Sym': return { nodes: 1, lambdas: 0 };
    case 'If': {
      const a = countL1(e.test), b = countL1(e.conseq), c = countL1(e.alt);
      return { nodes: 1 + a.nodes + b.nodes + c.nodes, lambdas: a.lambdas + b.lambdas + c.lambdas };
    }
    case 'Let': {
      const a = countL1(e.init), b = countL1(e.body);
      return { nodes: 1 + a.nodes + b.nodes, lambdas: a.lambdas + b.lambdas };
    }
    case 'Lambda': {
      const a = countL1(e.body);
      return { nodes: 1 + a.nodes, lambdas: 1 + a.lambdas };
    }
    case 'TrapError': {
      const a = countL1(e.body), b = countL1(e.handler);
      return { nodes: 1 + a.nodes + b.nodes, lambdas: a.lambdas + b.lambdas };
    }
    case 'App': {
      const f = countL1(e.fn);
      let nodes = 1 + f.nodes;
      let lambdas = f.lambdas;
      for (const arg of e.args) {
        const r = countL1(arg);
        nodes += r.nodes;
        lambdas += r.lambdas;
      }
      return { nodes, lambdas };
    }
  }
}

// --- L2 ---
function ppL2Expr(e: L2_Expr): string {
  switch (e.tag) {
    case 'Num': return String(e.value);
    case 'Str': return escStr(e.value);
    case 'Bool': return e.value ? 'true' : 'false';
    case 'Nil': return '()';
    case 'SymLit': return `'${e.name}`;
    case 'VarRef': return e.name;
    case 'FnRef': return `(fn-ref ${e.name}/${e.arity})`;
    case 'If': return `(if ${ppL2Expr(e.test)} ${ppL2Expr(e.conseq)} ${ppL2Expr(e.alt)})`;
    case 'Let': return `(let ${e.name} ${ppL2Expr(e.init)} ${ppL2Expr(e.body)})`;
    case 'Lambda': return `(lambda ${e.param} ${ppL2Expr(e.body)})`;
    case 'TrapError': return `(trap-error ${ppL2Expr(e.body)} ${ppL2Expr(e.handler)})`;
    case 'PrimCall': return `(prim:${e.prim}${e.args.length ? ' ' + e.args.map(ppL2Expr).join(' ') : ''})`;
    case 'DirectCall': return `(call:${e.fn}${e.args.length ? ' ' + e.args.map(ppL2Expr).join(' ') : ''})`;
    case 'DynCall': return `(dyn-call ${ppL2Expr(e.callee)}${e.args.length ? ' ' + e.args.map(ppL2Expr).join(' ') : ''})`;
  }
}

function ppL2Program(p: L2_Program): string {
  const parts: string[] = [];
  const exts = Object.entries(p.externalFns);
  if (exts.length > 0) {
    parts.push(`; External kernel refs: ${exts.map(([k, a]) => `${k}/${a}`).join(', ')}`);
  }
  for (const d of p.defuns) {
    parts.push(`(defun ${d.name} (${d.params.join(' ')})\n  ${ppL2Expr(d.body)})`);
  }
  for (const t of p.topExprs) parts.push(ppL2Expr(t));
  return parts.join('\n\n');
}

// --- L3 ---
function ppL3Expr(e: L3_Expr): string {
  switch (e.tag) {
    case 'Num': return String(e.value);
    case 'Str': return escStr(e.value);
    case 'Bool': return e.value ? 'true' : 'false';
    case 'Nil': return '()';
    case 'SymLit': return `'${e.name}`;
    case 'VarRef': return e.name;
    case 'EnvRef': return `(env-ref ${e.index} ; ${e.origName})`;
    case 'MakeClosure': return `(make-closure ${e.fnId} [${e.captures.map(ppL3Expr).join(' ')}])`;
    case 'If': return `(if ${ppL3Expr(e.test)} ${ppL3Expr(e.conseq)} ${ppL3Expr(e.alt)})`;
    case 'Let': return `(let ${e.name} ${ppL3Expr(e.init)} ${ppL3Expr(e.body)})`;
    case 'TrapCall': return `(trap-call ${ppL3Expr(e.thunk)} ${ppL3Expr(e.handler)})`;
    case 'TryInline':
      return e.errVar !== null && e.handlerBody
        ? `(try-table ${ppL3Expr(e.body)} (catch ${e.errVar} ${ppL3Expr(e.handlerBody)}))`
        : `(try-table ${ppL3Expr(e.body)} (catch-apply ${e.handlerExpr ? ppL3Expr(e.handlerExpr) : ''}))`;
    case 'PrimCall': return `(prim:${e.prim}${e.args.length ? ' ' + e.args.map(ppL3Expr).join(' ') : ''})`;
    case 'DirectCall': return `(call:${e.fn}${e.args.length ? ' ' + e.args.map(ppL3Expr).join(' ') : ''})`;
    case 'ClosureCall': return `(apply1 ${ppL3Expr(e.callee)} ${ppL3Expr(e.arg)})`;
  }
}

function ppL3Program(p: L3_Program): string {
  return p.functions
    .map((f) => {
      const ps = f.hasEnv ? ['$env', ...f.params] : f.params;
      return `(fn [${f.kind}] ${f.name} (${ps.join(' ')})\n  ${ppL3Expr(f.body)})`;
    })
    .join('\n\n');
}

// --- L4 ---
function ppL4Expr(e: L4_Expr): string {
  switch (e.tag) {
    case 'Num': return String(e.value);
    case 'Str': return escStr(e.value);
    case 'Bool': return e.value ? 'true' : 'false';
    case 'Nil': return '()';
    case 'SymLit': return `'${e.name}`;
    case 'VarRef': return e.name;
    case 'EnvRef': return `(env-ref ${e.index})`;
    case 'MakeClosure': return `(make-closure ${e.fnId} [${e.captures.map(ppL4Expr).join(' ')}])`;
    case 'If': return `(if ${ppL4Expr(e.test)} ${ppL4Expr(e.conseq)} ${ppL4Expr(e.alt)})`;
    case 'Let': return `(let ${e.name} ${ppL4Expr(e.init)} ${ppL4Expr(e.body)})`;
    case 'TrapCall': return `(trap-call ${ppL4Expr(e.thunk)} ${ppL4Expr(e.handler)})`;
    case 'TryInline':
      return e.errVar !== null && e.handlerBody
        ? `(try-table ${ppL4Expr(e.body)} (catch ${e.errVar} ${ppL4Expr(e.handlerBody)}))`
        : `(try-table ${ppL4Expr(e.body)} (catch-apply ${e.handlerExpr ? ppL4Expr(e.handlerExpr) : ''}))`;
    case 'PrimCall': return `(prim:${e.prim}${e.args.length ? ' ' + e.args.map(ppL4Expr).join(' ') : ''})`;
    case 'DirectCall': return `(${e.tail ? 'tail-call' : 'call'}:${e.fn}${e.args.length ? ' ' + e.args.map(ppL4Expr).join(' ') : ''})`;
    case 'ClosureCall': return `(${e.tail ? 'tail-apply1' : 'apply1'} ${ppL4Expr(e.callee)} ${ppL4Expr(e.arg)})`;
  }
}

function ppL4Program(p: L4_Program): string {
  return p.functions
    .map((f) => {
      const ps = f.hasEnv ? ['$env', ...f.params] : f.params;
      return `(fn [${f.kind}] ${f.name} (${ps.join(' ')})\n  ${ppL4Expr(f.body)})`;
    })
    .join('\n\n');
}

// --- L5 & L6 ---
function ppAtom(a: L5_Atom): string {
  switch (a.tag) {
    case 'Num': return String(a.value);
    case 'Str': return escStr(a.value);
    case 'Bool': return a.value ? 'true' : 'false';
    case 'Nil': return '()';
    case 'SymLit': return `'${a.name}`;
    case 'VarRef': return a.name;
    case 'EnvRef': return `(env-ref ${a.index})`;
  }
}

function ppL5CExpr(c: L5_CExpr, indent: string): string {
  switch (c.tag) {
    case 'Atom': return ppAtom(c.atom);
    case 'MakeClosure': return `(make-closure ${c.fnId} [${c.captures.map(ppAtom).join(' ')}])`;
    case 'TrapCall': return `(trap-call ${ppAtom(c.thunk)} ${ppAtom(c.handler)})`;
    case 'TryInline':
      return c.errVar !== null && c.handlerBody
        ? `(try-table\n${indent}  ${ppL5AExpr(c.body, indent + '  ')}\n${indent}  (catch ${c.errVar} ${ppL5AExpr(c.handlerBody, indent + '  ')}))`
        : `(try-table\n${indent}  ${ppL5AExpr(c.body, indent + '  ')}\n${indent}  (catch-apply ${c.handlerExpr ? ppAtom(c.handlerExpr) : ''}))`;
    case 'PrimCall': return `(prim:${c.prim}${c.args.length ? ' ' + c.args.map(ppAtom).join(' ') : ''})`;
    case 'DirectCall': return `(${c.tail ? 'tail-call' : 'call'}:${c.fn}${c.args.length ? ' ' + c.args.map(ppAtom).join(' ') : ''})`;
    case 'ClosureCall': return `(${c.tail ? 'tail-apply1' : 'apply1'} ${ppAtom(c.callee)} ${ppAtom(c.arg)})`;
    case 'If':
      return `(if ${ppAtom(c.test)}\n${indent}  ${ppL5AExpr(c.conseq, indent + '  ')}\n${indent}  ${ppL5AExpr(c.alt, indent + '  ')})`;
  }
}

function ppL5AExpr(a: L5_AExpr, indent: string): string {
  if (a.tag === 'Halt') return ppL5CExpr(a.expr, indent);
  return `(let ${a.name} ${ppL5CExpr(a.init, indent + '  ')}\n${indent}${ppL5AExpr(a.body, indent)})`;
}

function ppL5Program(p: L5_Program): string {
  return p.functions
    .map((f) => {
      const ps = f.hasEnv ? ['$env', ...f.params] : f.params;
      return `(fn [${f.kind}] ${f.name} (${ps.join(' ')})\n  ${ppL5AExpr(f.body, '  ')})`;
    })
    .join('\n\n');
}

function ppL6Test(t: L6_Test): string {
  if (t.kind === 'Atom') return ppAtom(t.atom);
  if (t.kind === 'EqFast') return `(ref.eq:i32[${t.reason}] ${ppAtom(t.left)} ${ppAtom(t.right)})`;
  return `(prim:i32:${t.prim}${t.args.length ? ' ' + t.args.map(ppAtom).join(' ') : ''})`;
}

function ppL6CExpr(c: L6_CExpr, indent: string): string {
  switch (c.tag) {
    case 'Atom': return ppAtom(c.atom);
    case 'MakeClosure': return `(make-closure ${c.fnId} [${c.captures.map(ppAtom).join(' ')}])`;
    case 'TrapCall': return `(trap-call ${ppAtom(c.thunk)} ${ppAtom(c.handler)})`;
    case 'TryInline':
      return c.errVar !== null && c.handlerBody
        ? `(try-table\n${indent}  ${ppL6AExpr(c.body, indent + '  ')}\n${indent}  (catch ${c.errVar} ${ppL6AExpr(c.handlerBody, indent + '  ')}))`
        : `(try-table\n${indent}  ${ppL6AExpr(c.body, indent + '  ')}\n${indent}  (catch-apply ${c.handlerExpr ? ppAtom(c.handlerExpr) : ''}))`;
    case 'EqFast': return `(ref.eq[${c.reason}] ${ppAtom(c.left)} ${ppAtom(c.right)})`;
    case 'PrimCall': return `(prim:${c.prim}${c.args.length ? ' ' + c.args.map(ppAtom).join(' ') : ''})`;
    case 'DirectCall': return `(${c.tail ? 'return_call' : 'call'}:${c.fn}${c.args.length ? ' ' + c.args.map(ppAtom).join(' ') : ''})`;
    case 'ClosureCall': return `(${c.tail ? 'return_call_ref' : 'call_ref'} ${ppAtom(c.callee)} ${ppAtom(c.arg)})`;
    case 'If':
      return `(if ${ppL6Test(c.test)}\n${indent}  ${ppL6AExpr(c.conseq, indent + '  ')}\n${indent}  ${ppL6AExpr(c.alt, indent + '  ')})`;
  }
}

function ppL6AExpr(a: L6_AExpr, indent: string): string {
  if (a.tag === 'Halt') return ppL6CExpr(a.expr, indent);
  return `(let ${a.name} ${ppL6CExpr(a.init, indent + '  ')}\n${indent}${ppL6AExpr(a.body, indent)})`;
}

function ppL6Program(p: L6_Program): string {
  const workers = Object.values(p.i32Workers);
  const workerLine =
    workers.length > 0
      ? `; Unboxed i32 workers: ${workers.map((w) => `${w.fnName}$i32(${w.paramNames.map(() => 'i32').join(', ')}) -> ${w.returnKind}`).join(', ')}\n`
      : '';
  const header =
    `; Level: ${p.optLevel} | ${p.optStats.branchesFused} unboxed branches fused · ${p.optStats.eqSpecialized} ref.eq · ${p.optStats.inlineTryTables} native try_table · ${p.optStats.i32WorkersGenerated} i32 workers · ${p.optStats.constFolded} folded · ${p.optStats.deadLetsEliminated} dead lets\n` +
    workerLine +
    '\n';
  return (
    header +
    p.functions
      .map((f) => {
        const ps = f.hasEnv ? ['$env', ...f.params] : f.params;
        return `(fn [${f.kind}] ${f.name} (${ps.join(' ')})\n  ${ppL6AExpr(f.body, '  ')})`;
      })
      .join('\n\n')
  );
}

// ============================================================================
// PASS 1: desugar-control-and-forms (L0: KL-Src -> L1: KL-Core)
// ============================================================================

const L1_SPEC: LanguageSpec<L1_Program> = {
  id: 'L1',
  name: 'KL-Core',
  summary: 'Eliminates cond, and, or, do, and freeze into minimal core if/let/lambda forms.',
  grammar: [
    'Expr ::= Num | Str | Bool | Nil | Sym',
    '       | (if Expr Expr Expr)',
    '       | (let Var Expr Expr)',
    '       | (lambda Var Expr)',
    '       | (trap-error Expr Expr)',
    '       | (Expr Expr*)',
  ],
  removedForms: ['cond', 'and', 'or', 'do', 'freeze'],
  addedForms: [],
  verify(ir) {
    const forbidden = new Set(['Cond', 'And', 'Or', 'Do', 'Freeze']);
    const check = (e: L1_Expr) => {
      if (forbidden.has((e as { tag: string }).tag)) {
        throw new Error(`L1 invariant violated: forbidden node ${(e as { tag: string }).tag}`);
      }
      if (e.tag === 'If') { check(e.test); check(e.conseq); check(e.alt); }
      else if (e.tag === 'Let') { check(e.init); check(e.body); }
      else if (e.tag === 'Lambda') { check(e.body); }
      else if (e.tag === 'TrapError') { check(e.body); check(e.handler); }
      else if (e.tag === 'App') { check(e.fn); e.args.forEach(check); }
    };
    ir.defuns.forEach((d) => check(d.body));
    ir.topExprs.forEach(check);
  },
};

export const pass1DesugarControl: Nanopass<L0_Program, L1_Program> = {
  id: 'desugar-control',
  index: 1,
  name: 'Desugar Control & Forms',
  summary: 'Lowers cond, and, or, do, and freeze into core if, let, and 1-arg lambda thunks per Shen 43.7 porting spec.',
  sourceLang: 'L0: KL-Src',
  targetLang: L1_SPEC,
  transform(prog) {
    let tmpCounter = 0;
    const fresh = (prefix: string) => `${prefix}_${++tmpCounter}`;

    function desugar(e: L0_Expr): L1_Expr {
      switch (e.tag) {
        case 'Num': return { tag: 'Num', value: e.value };
        case 'Str': return { tag: 'Str', value: e.value };
        case 'Bool': return { tag: 'Bool', value: e.value };
        case 'Nil': return { tag: 'Nil' };
        case 'Sym': return { tag: 'Sym', name: e.name };
        case 'If':
          return { tag: 'If', test: desugar(e.test), conseq: desugar(e.conseq), alt: desugar(e.alt) };
        case 'And':
          return { tag: 'If', test: desugar(e.left), conseq: desugar(e.right), alt: { tag: 'Bool', value: false } };
        case 'Or':
          return { tag: 'If', test: desugar(e.left), conseq: { tag: 'Bool', value: true }, alt: desugar(e.right) };
        case 'Do':
          return { tag: 'Let', name: fresh('_do'), init: desugar(e.first), body: desugar(e.second) };
        case 'Cond': {
          let acc: L1_Expr = {
            tag: 'App',
            fn: { tag: 'Sym', name: 'simple-error' },
            args: [{ tag: 'Str', value: 'condition failure' }],
          };
          for (let i = e.clauses.length - 1; i >= 0; i--) {
            const c = e.clauses[i];
            if (c.test.tag === 'Bool' && c.test.value === true && i === e.clauses.length - 1) {
              acc = desugar(c.body);
            } else {
              acc = { tag: 'If', test: desugar(c.test), conseq: desugar(c.body), alt: acc };
            }
          }
          return acc;
        }
        case 'Let':
          return { tag: 'Let', name: e.name, init: desugar(e.init), body: desugar(e.body) };
        case 'Lambda':
          return { tag: 'Lambda', param: e.param, body: desugar(e.body) };
        case 'Freeze':
          return { tag: 'Lambda', param: fresh('_freeze'), body: desugar(e.body) };
        case 'TrapError':
          return { tag: 'TrapError', body: desugar(e.body), handler: desugar(e.handler) };
        case 'App':
          return { tag: 'App', fn: desugar(e.fn), args: e.args.map(desugar) };
      }
    }

    return {
      lang: 'L1: KL-Core',
      defuns: prog.defuns.map((d) => ({
        tag: 'Defun',
        name: d.name,
        params: [...d.params],
        body: desugar(d.body),
      })),
      topExprs: prog.topExprs.map(desugar),
    };
  },
  prettyPrint: ppL1Program,
  measure(p) {
    let nodes = 0, lambdas = 0;
    for (const d of p.defuns) {
      const r = countL1(d.body);
      nodes += 1 + r.nodes;
      lambdas += r.lambdas;
    }
    for (const e of p.topExprs) {
      const r = countL1(e);
      nodes += r.nodes;
      lambdas += r.lambdas;
    }
    return { nodeCount: nodes, fnCount: p.defuns.length, tailCalls: 0, closures: lambdas, eqFastOps: 0 };
  },
};

// ============================================================================
// PASS 2: alpha-rename-and-resolve (L1: KL-Core -> L2: KL-Alpha)
// ============================================================================

const L2_SPEC: LanguageSpec<L2_Program> = {
  id: 'L2',
  name: 'KL-Alpha',
  summary: 'Resolves Shen dual-namespace (innocent symbols vs lexicals vs primitives vs defuns) and alpha-renames all bindings.',
  grammar: [
    'Expr ::= Num | Str | Bool | Nil | SymLit | VarRef | FnRef',
    '       | (prim:op Expr*) | (call:defun Expr*) | (dyn-call Expr Expr*)',
    '       | (if Expr Expr Expr) | (let UniqueVar Expr Expr)',
    '       | (lambda UniqueVar Expr) | (trap-error Expr Expr)',
  ],
  removedForms: ['Sym (ambiguous)', 'App (ambiguous)'],
  addedForms: ['SymLit', 'VarRef', 'FnRef', 'PrimCall', 'DirectCall', 'DynCall'],
  verify(ir) {
    const check = (e: L2_Expr, scope: Set<string>) => {
      switch (e.tag) {
        case 'VarRef':
          if (!scope.has(e.name)) {
            throw new Error(`L2 invariant violated: unbound lexical VarRef ${e.name}`);
          }
          break;
        case 'If': check(e.test, scope); check(e.conseq, scope); check(e.alt, scope); break;
        case 'Let': {
          check(e.init, scope);
          const next = new Set(scope);
          next.add(e.name);
          check(e.body, next);
          break;
        }
        case 'Lambda': {
          const next = new Set(scope);
          next.add(e.param);
          check(e.body, next);
          break;
        }
        case 'TrapError': check(e.body, scope); check(e.handler, scope); break;
        case 'PrimCall': case 'DirectCall': e.args.forEach((a) => check(a, scope)); break;
        case 'DynCall': check(e.callee, scope); e.args.forEach((a) => check(a, scope)); break;
      }
    };
    for (const d of ir.defuns) {
      check(d.body, new Set(d.params));
    }
    for (const t of ir.topExprs) check(t, new Set());
  },
};

export const pass2AlphaResolve: Nanopass<L1_Program, L2_Program> = {
  id: 'alpha-resolve',
  index: 2,
  name: 'Alpha-Rename & Dual-Namespace Resolve',
  summary: 'Uniquely renames all lexical bindings and splits raw symbols/applications into innocent SymLit, VarRef, PrimCall, DirectCall, and DynCall.',
  sourceLang: 'L1: KL-Core',
  targetLang: L2_SPEC,
  transform(prog) {
    let uid = 0;
    const rename = (base: string) => `${base}$${++uid}`;

    const defunArity = new Map<string, number>();
    for (const d of prog.defuns) {
      defunArity.set(d.name, d.params.length);
    }

    const externalFns: Record<string, number> = {};

    // Pre-pass: compute maximum call-site arity for unresolved external symbols so that
    // partial applications of external kernel functions curry cleanly against a single
    // canonical Wasm import signature (preventing arity collisions across call sites).
    const externalMaxArity = new Map<string, number>();
    function scanExternalArities(e: L1_Expr, bound: Set<string>): void {
      switch (e.tag) {
        case 'Num': case 'Str': case 'Bool': case 'Nil': case 'Sym':
          return;
        case 'If':
          scanExternalArities(e.test, bound);
          scanExternalArities(e.conseq, bound);
          scanExternalArities(e.alt, bound);
          return;
        case 'Let': {
          scanExternalArities(e.init, bound);
          const next = new Set(bound);
          next.add(e.name);
          scanExternalArities(e.body, next);
          return;
        }
        case 'Lambda': {
          const next = new Set(bound);
          next.add(e.param);
          scanExternalArities(e.body, next);
          return;
        }
        case 'TrapError':
          scanExternalArities(e.body, bound);
          scanExternalArities(e.handler, bound);
          return;
        case 'App': {
          for (const a of e.args) scanExternalArities(a, bound);
          if (e.fn.tag === 'Sym') {
            const symName = e.fn.name;
            if (!bound.has(symName) && !defunArity.has(symName) && !KL_PRIMITIVES[symName]) {
              const prev = externalMaxArity.get(symName) ?? 0;
              if (e.args.length > prev) externalMaxArity.set(symName, e.args.length);
            }
          } else {
            scanExternalArities(e.fn, bound);
          }
          return;
        }
      }
    }
    for (const d of prog.defuns) scanExternalArities(d.body, new Set(d.params));
    for (const t of prog.topExprs) scanExternalArities(t, new Set());

    function resolve(e: L1_Expr, env: Map<string, string>): L2_Expr {
      switch (e.tag) {
        case 'Num': return { tag: 'Num', value: e.value };
        case 'Str': return { tag: 'Str', value: e.value };
        case 'Bool': return { tag: 'Bool', value: e.value };
        case 'Nil': return { tag: 'Nil' };
        case 'Sym': {
          const bound = env.get(e.name);
          if (bound !== undefined) {
            return { tag: 'VarRef', name: bound };
          }
          return { tag: 'SymLit', name: e.name };
        }
        case 'If':
          return {
            tag: 'If',
            test: resolve(e.test, env),
            conseq: resolve(e.conseq, env),
            alt: resolve(e.alt, env),
          };
        case 'Let': {
          const init = resolve(e.init, env);
          const fresh = rename(e.name);
          const next = new Map(env);
          next.set(e.name, fresh);
          return { tag: 'Let', name: fresh, init, body: resolve(e.body, next) };
        }
        case 'Lambda': {
          const fresh = rename(e.param);
          const next = new Map(env);
          next.set(e.param, fresh);
          return { tag: 'Lambda', param: fresh, body: resolve(e.body, next) };
        }
        case 'TrapError':
          return { tag: 'TrapError', body: resolve(e.body, env), handler: resolve(e.handler, env) };
        case 'App': {
          const resolvedArgs = e.args.map((a) => resolve(a, env));
          if (e.fn.tag === 'Sym') {
            const symName = e.fn.name;
            const boundVar = env.get(symName);
            if (boundVar !== undefined) {
              return { tag: 'DynCall', callee: { tag: 'VarRef', name: boundVar }, args: resolvedArgs };
            }
            // Explicit (defun ...) definitions in the program take precedence over standalone
            // KL_PRIMITIVES fallbacks (e.g., Shen 43.7 kernel definitions of symbol?, empty?, hdstr, pr).
            const arity = defunArity.get(symName);
            if (arity !== undefined) {
              if (resolvedArgs.length === arity) {
                return { tag: 'DirectCall', fn: symName, args: resolvedArgs };
              }
              if (resolvedArgs.length < arity) {
                const missing = arity - resolvedArgs.length;
                const extraParams = Array.from({ length: missing }, (_, i) => rename(`_p${i}`));
                let body: L2_Expr = {
                  tag: 'DirectCall',
                  fn: symName,
                  args: [...resolvedArgs, ...extraParams.map((p): L2_Expr => ({ tag: 'VarRef', name: p }))],
                };
                for (let i = extraParams.length - 1; i >= 0; i--) {
                  body = { tag: 'Lambda', param: extraParams[i], body };
                }
                return body;
              }
              let acc: L2_Expr = {
                tag: 'DirectCall',
                fn: symName,
                args: resolvedArgs.slice(0, arity),
              };
              for (let i = arity; i < resolvedArgs.length; i++) {
                acc = { tag: 'DynCall', callee: acc, args: [resolvedArgs[i]] };
              }
              return acc;
            }
            const prim = KL_PRIMITIVES[symName];
            if (prim && resolvedArgs.length === prim.arity) {
              return { tag: 'PrimCall', prim: symName, args: resolvedArgs };
            }
            if (prim && resolvedArgs.length < prim.arity) {
              const missing = prim.arity - resolvedArgs.length;
              const extraParams = Array.from({ length: missing }, (_, i) => rename(`_p${i}`));
              let body: L2_Expr = {
                tag: 'PrimCall',
                prim: symName,
                args: [...resolvedArgs, ...extraParams.map((p): L2_Expr => ({ tag: 'VarRef', name: p }))],
              };
              for (let i = extraParams.length - 1; i >= 0; i--) {
                body = { tag: 'Lambda', param: extraParams[i], body };
              }
              return body;
            }
            const extArity = externalMaxArity.get(symName) ?? resolvedArgs.length;
            externalFns[symName] = extArity;
            if (resolvedArgs.length < extArity) {
              const missing = extArity - resolvedArgs.length;
              const extraParams = Array.from({ length: missing }, (_, i) => rename(`_p${i}`));
              let body: L2_Expr = {
                tag: 'DirectCall',
                fn: symName,
                args: [...resolvedArgs, ...extraParams.map((p): L2_Expr => ({ tag: 'VarRef', name: p }))],
              };
              for (let i = extraParams.length - 1; i >= 0; i--) {
                body = { tag: 'Lambda', param: extraParams[i], body };
              }
              return body;
            }
            return { tag: 'DirectCall', fn: symName, args: resolvedArgs };
          }
          return { tag: 'DynCall', callee: resolve(e.fn, env), args: resolvedArgs };
        }
      }
    }

    const defuns = prog.defuns.map((d) => {
      const env = new Map<string, string>();
      const params = d.params.map((p) => {
        const fresh = rename(p);
        env.set(p, fresh);
        return fresh;
      });
      return {
        tag: 'Defun' as const,
        name: d.name,
        params,
        body: resolve(d.body, env),
      };
    });

    const topExprs = prog.topExprs.map((e) => resolve(e, new Map()));

    return {
      lang: 'L2: KL-Alpha',
      defuns,
      topExprs,
      externalFns,
    };
  },
  prettyPrint: ppL2Program,
  measure(p) {
    let nodes = 0, closures = 0;
    const walk = (e: L2_Expr) => {
      nodes++;
      if (e.tag === 'Lambda') { closures++; walk(e.body); }
      else if (e.tag === 'If') { walk(e.test); walk(e.conseq); walk(e.alt); }
      else if (e.tag === 'Let') { walk(e.init); walk(e.body); }
      else if (e.tag === 'TrapError') { walk(e.body); walk(e.handler); }
      else if (e.tag === 'PrimCall' || e.tag === 'DirectCall') { e.args.forEach(walk); }
      else if (e.tag === 'DynCall') { walk(e.callee); e.args.forEach(walk); }
    };
    p.defuns.forEach((d) => { nodes++; walk(d.body); });
    p.topExprs.forEach(walk);
    return { nodeCount: nodes, fnCount: p.defuns.length, tailCalls: 0, closures, eqFastOps: 0 };
  },
};

// ============================================================================
// PASS 3: closure-convert-and-lift (L2: KL-Alpha -> L3: KL-Closed)
// ============================================================================

const L3_SPEC: LanguageSpec<L3_Program> = {
  id: 'L3',
  name: 'KL-Closed',
  summary: 'Computes free variables, creates flat closure environments ($Env), and lifts all lambdas to top-level functions (keeping trap-error inline for native try_table in O2).',
  grammar: [
    'Fn   ::= (fn [kind] Name ($env? Param*) Expr)',
    'Expr ::= Num | Str | Bool | Nil | SymLit | VarRef | (env-ref idx)',
    '       | (make-closure FnId [Expr*]) | (apply1 Expr Expr)',
    '       | (try-table Expr (catch ErrVar Expr)) | (trap-call Thunk Handler)',
    '       | (prim:op Expr*) | (call:fn Expr*) | (if Expr Expr Expr) | (let Var Expr Expr)',
  ],
  removedForms: ['Lambda (nested)', 'DynCall (multi-arg)'],
  addedForms: ['MakeClosure', 'EnvRef', 'ClosureCall (apply1)', 'TryInline (O2 try_table)', 'Lifted Top-Level Fns'],
  verify(ir) {
    const fnNames = new Set(ir.functions.map((f) => f.name));
    const check = (e: L3_Expr, hasEnv: boolean) => {
      const t = (e as { tag: string }).tag;
      if (t === 'Lambda' || t === 'TrapError' || t === 'DynCall') {
        throw new Error(`L3 invariant violated: forbidden form ${t}`);
      }
      if (e.tag === 'EnvRef' && !hasEnv) {
        throw new Error(`L3 invariant violated: EnvRef used inside non-closure function`);
      }
      if (e.tag === 'MakeClosure') {
        if (!fnNames.has(e.fnId)) {
          throw new Error(`L3 invariant violated: MakeClosure references missing fn ${e.fnId}`);
        }
        e.captures.forEach((c) => check(c, hasEnv));
      } else if (e.tag === 'If') {
        check(e.test, hasEnv); check(e.conseq, hasEnv); check(e.alt, hasEnv);
      } else if (e.tag === 'Let') {
        check(e.init, hasEnv); check(e.body, hasEnv);
      } else if (e.tag === 'TrapCall') {
        check(e.thunk, hasEnv); check(e.handler, hasEnv);
      } else if (e.tag === 'TryInline') {
        check(e.body, hasEnv);
        if (e.handlerBody) check(e.handlerBody, hasEnv);
        if (e.handlerExpr) check(e.handlerExpr, hasEnv);
      } else if (e.tag === 'PrimCall' || e.tag === 'DirectCall') {
        e.args.forEach((a) => check(a, hasEnv));
      } else if (e.tag === 'ClosureCall') {
        check(e.callee, hasEnv); check(e.arg, hasEnv);
      }
    };
    for (const f of ir.functions) check(f.body, f.hasEnv);
  },
};

function freeVarsL2(e: L2_Expr, bound: Set<string>, out: Set<string>): void {
  switch (e.tag) {
    case 'VarRef':
      if (!bound.has(e.name)) out.add(e.name);
      return;
    case 'If':
      freeVarsL2(e.test, bound, out);
      freeVarsL2(e.conseq, bound, out);
      freeVarsL2(e.alt, bound, out);
      return;
    case 'Let': {
      freeVarsL2(e.init, bound, out);
      const next = new Set(bound);
      next.add(e.name);
      freeVarsL2(e.body, next, out);
      return;
    }
    case 'Lambda': {
      const next = new Set(bound);
      next.add(e.param);
      freeVarsL2(e.body, next, out);
      return;
    }
    case 'TrapError':
      freeVarsL2(e.body, bound, out);
      freeVarsL2(e.handler, bound, out);
      return;
    case 'PrimCall':
    case 'DirectCall':
      e.args.forEach((a) => freeVarsL2(a, bound, out));
      return;
    case 'DynCall':
      freeVarsL2(e.callee, bound, out);
      e.args.forEach((a) => freeVarsL2(a, bound, out));
      return;
  }
}

export function makePass3ClosureConvert(optLevel: CompileOptLevel): Nanopass<L2_Program, L3_Program> {
  return {
    id: 'closure-convert',
    index: 3,
    name: 'Closure Conversion & Lambda Lifting',
    summary:
      optLevel === 'O2'
        ? 'Flattens lambda captures into WasmGC $Env arrays and keeps trap-error inline (zero thunk/handler closures) for native Wasm 3.0 try_table.'
        : 'Flattens captured environments into WasmGC $Env arrays and hoists all lambdas and trap-error thunks to top-level functions.',
    sourceLang: 'L2: KL-Alpha',
    targetLang: L3_SPEC,
    transform(prog) {
      const lifted: L3_Function[] = [];
      let lamCounter = 0;

      function convert(e: L2_Expr, envMap: Map<string, number>): L3_Expr {
        const lookupVar = (name: string): L3_Expr => {
          const idx = envMap.get(name);
          if (idx !== undefined) {
            return { tag: 'EnvRef', index: idx, origName: name };
          }
          return { tag: 'VarRef', name };
        };

        switch (e.tag) {
          case 'Num': return { tag: 'Num', value: e.value };
          case 'Str': return { tag: 'Str', value: e.value };
          case 'Bool': return { tag: 'Bool', value: e.value };
          case 'Nil': return { tag: 'Nil' };
          case 'SymLit': return { tag: 'SymLit', name: e.name };
          case 'VarRef': return lookupVar(e.name);
          case 'FnRef': return { tag: 'SymLit', name: e.name };
          case 'If':
            return {
              tag: 'If',
              test: convert(e.test, envMap),
              conseq: convert(e.conseq, envMap),
              alt: convert(e.alt, envMap),
            };
          case 'Let':
            return {
              tag: 'Let',
              name: e.name,
              init: convert(e.init, envMap),
              body: convert(e.body, envMap),
            };
          case 'Lambda': {
            const fvs = new Set<string>();
            freeVarsL2(e.body, new Set([e.param]), fvs);
            const fvList = Array.from(fvs);
            const childEnvMap = new Map<string, number>();
            fvList.forEach((v, i) => childEnvMap.set(v, i));

            const fnId = `$lam_${++lamCounter}`;
            const body = convert(e.body, childEnvMap);
            lifted.push({
              tag: 'Fn',
              name: fnId,
              kind: 'lambda',
              hasEnv: true,
              params: [e.param],
              body,
            });
            return {
              tag: 'MakeClosure',
              fnId,
              captures: fvList.map(lookupVar),
            };
          }
          case 'TrapError': {
            if (optLevel === 'O2') {
              // Native Wasm 3.0 try_table! Keep body inline — ZERO thunk allocation & ZERO JS call!
              const body = convert(e.body, envMap);
              if (e.handler.tag === 'Lambda') {
                // Inline the handler lambda directly as catch(errVar) -> handlerBody (ZERO handler closure!)
                return {
                  tag: 'TryInline',
                  body,
                  errVar: e.handler.param,
                  handlerBody: convert(e.handler.body, envMap),
                };
              }
              return {
                tag: 'TryInline',
                body,
                errVar: null,
                handlerExpr: convert(e.handler, envMap),
              };
            }
            // O0 baseline: lift protected body into thunk closure across JS host.trap_call
            const fvs = new Set<string>();
            freeVarsL2(e.body, new Set(), fvs);
            const fvList = Array.from(fvs);
            const childEnvMap = new Map<string, number>();
            fvList.forEach((v, i) => childEnvMap.set(v, i));

            const thunkId = `$try_${++lamCounter}`;
            const thunkBody = convert(e.body, childEnvMap);
            lifted.push({
              tag: 'Fn',
              name: thunkId,
              kind: 'thunk',
              hasEnv: true,
              params: ['_ignored'],
              body: thunkBody,
            });
            const thunkClos: L3_Expr = {
              tag: 'MakeClosure',
              fnId: thunkId,
              captures: fvList.map(lookupVar),
            };
            return {
              tag: 'TrapCall',
              thunk: thunkClos,
              handler: convert(e.handler, envMap),
            };
          }
          case 'PrimCall':
            return { tag: 'PrimCall', prim: e.prim, args: e.args.map((a) => convert(a, envMap)) };
          case 'DirectCall':
            return { tag: 'DirectCall', fn: e.fn, args: e.args.map((a) => convert(a, envMap)) };
          case 'DynCall': {
            let acc = convert(e.callee, envMap);
            if (e.args.length === 0) {
              return { tag: 'ClosureCall', callee: acc, arg: { tag: 'Nil' } };
            }
            for (const a of e.args) {
              acc = { tag: 'ClosureCall', callee: acc, arg: convert(a, envMap) };
            }
            return acc;
          }
        }
      }

      const defunFns: L3_Function[] = prog.defuns.map((d) => ({
        tag: 'Fn',
        name: d.name,
        kind: 'defun',
        hasEnv: false,
        params: [...d.params],
        body: convert(d.body, new Map()),
      }));

      let entryBody: L3_Expr = { tag: 'Nil' };
      if (prog.topExprs.length > 0) {
        entryBody = convert(prog.topExprs[prog.topExprs.length - 1], new Map());
        for (let i = prog.topExprs.length - 2; i >= 0; i--) {
          entryBody = {
            tag: 'Let',
            name: `_top_${i}`,
            init: convert(prog.topExprs[i], new Map()),
            body: entryBody,
          };
        }
      }

      const entryFn: L3_Function = {
        tag: 'Fn',
        name: '$main',
        kind: 'entry',
        hasEnv: false,
        params: [],
        body: entryBody,
      };

      return {
        lang: 'L3: KL-Closed',
        functions: [...defunFns, ...lifted, entryFn],
        externalFns: { ...prog.externalFns },
      };
    },
    prettyPrint: ppL3Program,
    measure(p) {
      let nodes = 0, closures = 0;
      const walk = (e: L3_Expr) => {
        nodes++;
        if (e.tag === 'MakeClosure') { closures++; e.captures.forEach(walk); }
        else if (e.tag === 'If') { walk(e.test); walk(e.conseq); walk(e.alt); }
        else if (e.tag === 'Let') { walk(e.init); walk(e.body); }
        else if (e.tag === 'TrapCall') { walk(e.thunk); walk(e.handler); }
        else if (e.tag === 'TryInline') {
          walk(e.body);
          if (e.handlerBody) walk(e.handlerBody);
          if (e.handlerExpr) walk(e.handlerExpr);
        }
        else if (e.tag === 'PrimCall' || e.tag === 'DirectCall') { e.args.forEach(walk); }
        else if (e.tag === 'ClosureCall') { walk(e.callee); walk(e.arg); }
      };
      p.functions.forEach((f) => { nodes++; walk(f.body); });
      return { nodeCount: nodes, fnCount: p.functions.length, tailCalls: 0, closures, eqFastOps: 0 };
    },
  };
}

export const pass3ClosureConvert = makePass3ClosureConvert('O2');

// ============================================================================
// PASS 4: mark-tail-positions (L3: KL-Closed -> L4: KL-Tail)
// ============================================================================

const L4_SPEC: LanguageSpec<L4_Program> = {
  id: 'L4',
  name: 'KL-Tail',
  summary: 'Annotates every DirectCall and ClosureCall in tail position for native Wasm return_call / return_call_ref emission.',
  grammar: [
    'Expr ::= ... | (tail-call:fn Expr*) | (call:fn Expr*)',
    '       | (tail-apply1 Expr Expr) | (apply1 Expr Expr)',
  ],
  removedForms: [],
  addedForms: ['tail-call (return_call)', 'tail-apply1 (return_call_ref)'],
  verify(ir) {
    const check = (e: L4_Expr, allowTail: boolean) => {
      if ((e.tag === 'DirectCall' || e.tag === 'ClosureCall') && e.tail && !allowTail) {
        throw new Error(`L4 invariant violated: tail call in non-tail position`);
      }
      if (e.tag === 'If') {
        check(e.test, false);
        check(e.conseq, allowTail);
        check(e.alt, allowTail);
      } else if (e.tag === 'Let') {
        check(e.init, false);
        check(e.body, allowTail);
      } else if (e.tag === 'MakeClosure') {
        e.captures.forEach((c) => check(c, false));
      } else if (e.tag === 'TrapCall') {
        check(e.thunk, false);
        check(e.handler, false);
      } else if (e.tag === 'TryInline') {
        // Inside try_table body, calls must NOT be tail calls so exceptions are caught
        check(e.body, false);
        if (e.handlerBody) check(e.handlerBody, allowTail);
        if (e.handlerExpr) check(e.handlerExpr, false);
      } else if (e.tag === 'PrimCall' || e.tag === 'DirectCall') {
        e.args.forEach((a) => check(a, false));
      } else if (e.tag === 'ClosureCall') {
        check(e.callee, false);
        check(e.arg, false);
      }
    };
    ir.functions.forEach((f) => check(f.body, true));
  },
};

export const pass4MarkTails: Nanopass<L3_Program, L4_Program> = {
  id: 'mark-tails',
  index: 4,
  name: 'Tail-Position Analysis',
  summary: 'Identifies direct and closure calls in tail position (respecting try_table handler boundaries) for native return_call / return_call_ref.',
  sourceLang: 'L3: KL-Closed',
  targetLang: L4_SPEC,
  transform(prog) {
    const definedFns = new Set(prog.functions.map((f) => f.name));

    function mark(e: L3_Expr, inTail: boolean): L4_Expr {
      switch (e.tag) {
        case 'Num': return { tag: 'Num', value: e.value };
        case 'Str': return { tag: 'Str', value: e.value };
        case 'Bool': return { tag: 'Bool', value: e.value };
        case 'Nil': return { tag: 'Nil' };
        case 'SymLit': return { tag: 'SymLit', name: e.name };
        case 'VarRef': return { tag: 'VarRef', name: e.name };
        case 'EnvRef': return { tag: 'EnvRef', index: e.index, origName: e.origName };
        case 'MakeClosure':
          return { tag: 'MakeClosure', fnId: e.fnId, captures: e.captures.map((c) => mark(c, false)) };
        case 'If':
          return {
            tag: 'If',
            test: mark(e.test, false),
            conseq: mark(e.conseq, inTail),
            alt: mark(e.alt, inTail),
          };
        case 'Let':
          return {
            tag: 'Let',
            name: e.name,
            init: mark(e.init, false),
            body: mark(e.body, inTail),
          };
        case 'TrapCall':
          return {
            tag: 'TrapCall',
            thunk: mark(e.thunk, false),
            handler: mark(e.handler, false),
          };
        case 'TryInline':
          return {
            tag: 'TryInline',
            body: mark(e.body, false), // MUST remain inside try_table frame
            errVar: e.errVar,
            handlerBody: e.handlerBody ? mark(e.handlerBody, inTail) : undefined,
            handlerExpr: e.handlerExpr ? mark(e.handlerExpr, false) : undefined,
          };
        case 'PrimCall':
          return { tag: 'PrimCall', prim: e.prim, args: e.args.map((a) => mark(a, false)) };
        case 'DirectCall':
          return {
            tag: 'DirectCall',
            fn: e.fn,
            args: e.args.map((a) => mark(a, false)),
            tail: inTail && (definedFns.has(e.fn) || e.fn in prog.externalFns),
          };
        case 'ClosureCall':
          return {
            tag: 'ClosureCall',
            callee: mark(e.callee, false),
            arg: mark(e.arg, false),
            tail: inTail,
          };
      }
    }

    const functions: L4_Function[] = prog.functions.map((f) => ({
      ...f,
      body: mark(f.body, true),
    }));

    return {
      lang: 'L4: KL-Tail',
      functions,
      externalFns: { ...prog.externalFns },
    };
  },
  prettyPrint: ppL4Program,
  measure(p) {
    let nodes = 0, tailCalls = 0, closures = 0;
    const walk = (e: L4_Expr) => {
      nodes++;
      if (e.tag === 'MakeClosure') { closures++; e.captures.forEach(walk); }
      else if (e.tag === 'If') { walk(e.test); walk(e.conseq); walk(e.alt); }
      else if (e.tag === 'Let') { walk(e.init); walk(e.body); }
      else if (e.tag === 'TrapCall') { walk(e.thunk); walk(e.handler); }
      else if (e.tag === 'TryInline') {
        walk(e.body);
        if (e.handlerBody) walk(e.handlerBody);
        if (e.handlerExpr) walk(e.handlerExpr);
      }
      else if (e.tag === 'PrimCall') { e.args.forEach(walk); }
      else if (e.tag === 'DirectCall') { if (e.tail) tailCalls++; e.args.forEach(walk); }
      else if (e.tag === 'ClosureCall') { if (e.tail) tailCalls++; walk(e.callee); walk(e.arg); }
    };
    p.functions.forEach((f) => { nodes++; walk(f.body); });
    return { nodeCount: nodes, fnCount: p.functions.length, tailCalls, closures, eqFastOps: 0 };
  },
};

// ============================================================================
// PASS 5: anf-normalize (L4: KL-Tail -> L5: KL-ANF)
// ============================================================================

const L5_SPEC: LanguageSpec<L5_Program> = {
  id: 'L5',
  name: 'KL-ANF',
  summary: 'Administrative Normal Form: hoists every compound sub-expression into explicit left-to-right let-bindings so all call/branch operands are atomic.',
  grammar: [
    'Atom  ::= Num | Str | Bool | Nil | SymLit | VarRef | (env-ref idx)',
    'CExpr ::= Atom | (prim:op Atom*) | (call:fn Atom*) | (tail-call:fn Atom*)',
    '        | (apply1 Atom Atom) | (tail-apply1 Atom Atom)',
    '        | (make-closure FnId [Atom*]) | (try-table AExpr (catch Var AExpr))',
    '        | (if Atom AExpr AExpr)',
    'AExpr ::= CExpr | (let Var CExpr AExpr)',
  ],
  removedForms: ['Nested compound operands'],
  addedForms: ['Strict Atom / CExpr / AExpr stratification'],
  verify(ir) {
    const atomTags = new Set(['Num', 'Str', 'Bool', 'Nil', 'SymLit', 'VarRef', 'EnvRef']);
    const checkAtom = (a: L5_Atom) => {
      if (!atomTags.has(a.tag)) {
        throw new Error(`L5 invariant violated: non-atomic operand ${a.tag}`);
      }
    };
    const checkC = (c: L5_CExpr) => {
      switch (c.tag) {
        case 'Atom': checkAtom(c.atom); break;
        case 'MakeClosure': c.captures.forEach(checkAtom); break;
        case 'TrapCall': checkAtom(c.thunk); checkAtom(c.handler); break;
        case 'TryInline':
          checkA(c.body);
          if (c.handlerBody) checkA(c.handlerBody);
          if (c.handlerExpr) checkAtom(c.handlerExpr);
          break;
        case 'PrimCall': case 'DirectCall': c.args.forEach(checkAtom); break;
        case 'ClosureCall': checkAtom(c.callee); checkAtom(c.arg); break;
        case 'If': checkAtom(c.test); checkA(c.conseq); checkA(c.alt); break;
      }
    };
    const checkA = (a: L5_AExpr) => {
      if (a.tag === 'Halt') checkC(a.expr);
      else { checkC(a.init); checkA(a.body); }
    };
    ir.functions.forEach((f) => checkA(f.body));
  },
};

export const pass5AnfNormalize: Nanopass<L4_Program, L5_Program> = {
  id: 'anf-normalize',
  index: 5,
  name: 'ANF Normalization',
  summary: 'Normalizes nested expressions into strict Administrative Normal Form (Atom/CExpr/AExpr) preserving KLambda left-to-right evaluation order.',
  sourceLang: 'L4: KL-Tail',
  targetLang: L5_SPEC,
  transform(prog) {
    let tmp = 0;
    const fresh = () => `$t${++tmp}`;

    function isAtom(e: L4_Expr): e is L5_Atom {
      return (
        e.tag === 'Num' ||
        e.tag === 'Str' ||
        e.tag === 'Bool' ||
        e.tag === 'Nil' ||
        e.tag === 'SymLit' ||
        e.tag === 'VarRef' ||
        e.tag === 'EnvRef'
      );
    }

    function normList(exprs: L4_Expr[], k: (atoms: L5_Atom[]) => L5_AExpr): L5_AExpr {
      const acc: L5_Atom[] = [];
      function step(i: number): L5_AExpr {
        if (i >= exprs.length) return k(acc);
        return normAtom(exprs[i], (a) => {
          acc.push(a);
          return step(i + 1);
        });
      }
      return step(0);
    }

    function normAtom(e: L4_Expr, k: (a: L5_Atom) => L5_AExpr): L5_AExpr {
      if (isAtom(e)) return k(e);
      return normExpr(e, (c) => {
        if (c.tag === 'Atom') return k(c.atom);
        const name = fresh();
        return { tag: 'Let', name, init: c, body: k({ tag: 'VarRef', name }) };
      });
    }

    function normExpr(e: L4_Expr, k: (c: L5_CExpr) => L5_AExpr): L5_AExpr {
      if (isAtom(e)) {
        return k({ tag: 'Atom', atom: e });
      }
      switch (e.tag) {
        case 'Let':
          return normExpr(e.init, (initC) => ({
            tag: 'Let',
            name: e.name,
            init: initC,
            body: normExpr(e.body, k),
          }));
        case 'If':
          return normAtom(e.test, (testAtom) => {
            const conseq = normExpr(e.conseq, (c) => ({ tag: 'Halt', expr: c }));
            const alt = normExpr(e.alt, (c) => ({ tag: 'Halt', expr: c }));
            return k({ tag: 'If', test: testAtom, conseq, alt });
          });
        case 'MakeClosure':
          return normList(e.captures, (atoms) =>
            k({ tag: 'MakeClosure', fnId: e.fnId, captures: atoms })
          );
        case 'TrapCall':
          return normAtom(e.thunk, (thunk) =>
            normAtom(e.handler, (handler) => k({ tag: 'TrapCall', thunk, handler }))
          );
        case 'TryInline': {
          const bodyA = normExpr(e.body, (c) => ({ tag: 'Halt', expr: c }));
          if (e.errVar !== null && e.handlerBody) {
            const handlerA = normExpr(e.handlerBody, (c) => ({ tag: 'Halt', expr: c }));
            return k({ tag: 'TryInline', body: bodyA, errVar: e.errVar, handlerBody: handlerA });
          }
          if (e.handlerExpr) {
            return normAtom(e.handlerExpr, (hAtom) =>
              k({ tag: 'TryInline', body: bodyA, errVar: null, handlerExpr: hAtom })
            );
          }
          return k({ tag: 'TryInline', body: bodyA, errVar: null });
        }
        case 'PrimCall':
          return normList(e.args, (atoms) => k({ tag: 'PrimCall', prim: e.prim, args: atoms }));
        case 'DirectCall':
          return normList(e.args, (atoms) =>
            k({ tag: 'DirectCall', fn: e.fn, args: atoms, tail: e.tail })
          );
        case 'ClosureCall':
          return normAtom(e.callee, (callee) =>
            normAtom(e.arg, (arg) => k({ tag: 'ClosureCall', callee, arg, tail: e.tail }))
          );
      }
    }

    const functions: L5_Function[] = prog.functions.map((f) => ({
      ...f,
      body: normExpr(f.body, (c) => ({ tag: 'Halt', expr: c })),
    }));

    return {
      lang: 'L5: KL-ANF',
      functions,
      externalFns: { ...prog.externalFns },
    };
  },
  prettyPrint: ppL5Program,
  measure(p) {
    let nodes = 0, tailCalls = 0, closures = 0;
    const walkC = (c: L5_CExpr) => {
      nodes++;
      if (c.tag === 'MakeClosure') closures++;
      else if (c.tag === 'DirectCall' && c.tail) tailCalls++;
      else if (c.tag === 'ClosureCall' && c.tail) tailCalls++;
      else if (c.tag === 'If') { walkA(c.conseq); walkA(c.alt); }
      else if (c.tag === 'TryInline') { walkA(c.body); if (c.handlerBody) walkA(c.handlerBody); }
    };
    const walkA = (a: L5_AExpr) => {
      nodes++;
      if (a.tag === 'Halt') walkC(a.expr);
      else { walkC(a.init); walkA(a.body); }
    };
    p.functions.forEach((f) => { nodes++; walkA(f.body); });
    return { nodeCount: nodes, fnCount: p.functions.length, tailCalls, closures, eqFastOps: 0 };
  },
};

// ============================================================================
// PASS 6: optimize-peephole (L5: KL-ANF -> L6: KL-Opt)
// ============================================================================

const FUSABLE_BOOL_PRIMS = new Set([
  '<', '>', '<=', '>=', '=', 'cons?', 'absvector?', 'string?', 'symbol?', 'number?', 'empty?',
]);

const L6_SPEC: LanguageSpec<L6_Program> = {
  id: 'L6',
  name: 'KL-Opt',
  summary: 'Fuses boolean tests into unboxed i32 if-branches, specializes ref.eq, folds constants, and identifies unboxed i32 worker functions.',
  grammar: [
    'Test  ::= Atom | (ref.eq:i32 Atom Atom) | (prim:i32:cmp|pred Atom*)',
    'CExpr ::= ... | (if Test AExpr AExpr) | (ref.eq[nil|bool|sym|i31] Atom Atom)',
    '        | (try-table AExpr (catch Var AExpr)) | (return_call:fn Atom*)',
  ],
  removedForms: ['Boxed bool temps in if-tests', 'Dead pure lets', 'Constant prim calls'],
  addedForms: ['Unboxed IfTest (i32)', 'EqFast (ref.eq)', 'Sound i32 Worker Specs'],
  verify(ir) {
    const checkC = (c: L6_CExpr) => {
      if (c.tag === 'If') { checkA(c.conseq); checkA(c.alt); }
      else if (c.tag === 'TryInline') { checkA(c.body); if (c.handlerBody) checkA(c.handlerBody); }
    };
    const checkA = (a: L6_AExpr) => {
      if (a.tag === 'Halt') checkC(a.expr);
      else { checkC(a.init); checkA(a.body); }
    };
    ir.functions.forEach((f) => checkA(f.body));
  },
};

function isSmallInt(v: number): boolean {
  return Number.isInteger(v) && v >= -1073741824 && v <= 1073741823;
}

function atomEqKind(a: L6_Atom): 'nil' | 'bool' | 'sym' | 'i31' | null {
  if (a.tag === 'Nil') return 'nil';
  if (a.tag === 'Bool') return 'bool';
  if (a.tag === 'SymLit') return 'sym';
  if (a.tag === 'Num' && isSmallInt(a.value)) return 'i31';
  return null;
}

function isPureCExpr(c: L6_CExpr): boolean {
  if (c.tag === 'Atom' || c.tag === 'EqFast' || c.tag === 'MakeClosure') return true;
  if (c.tag === 'PrimCall') return Boolean(KL_PRIMITIVES[c.prim]?.pure);
  return false;
}

function usesVarInTest(t: L6_Test, name: string): boolean {
  const inAtom = (at: L6_Atom) => at.tag === 'VarRef' && at.name === name;
  if (t.kind === 'Atom') return inAtom(t.atom);
  if (t.kind === 'EqFast') return inAtom(t.left) || inAtom(t.right);
  return t.args.some(inAtom);
}

export function usesVarInAExpr(a: L6_AExpr, name: string): boolean {
  const inAtom = (at: L6_Atom) => at.tag === 'VarRef' && at.name === name;
  const inC = (c: L6_CExpr): boolean => {
    switch (c.tag) {
      case 'Atom': return inAtom(c.atom);
      case 'MakeClosure': return c.captures.some(inAtom);
      case 'TrapCall': return inAtom(c.thunk) || inAtom(c.handler);
      case 'TryInline':
        return (
          usesVarInAExpr(c.body, name) ||
          (c.handlerBody !== undefined && c.errVar !== name && usesVarInAExpr(c.handlerBody, name)) ||
          (c.handlerExpr !== undefined && inAtom(c.handlerExpr))
        );
      case 'EqFast': return inAtom(c.left) || inAtom(c.right);
      case 'PrimCall': case 'DirectCall': return c.args.some(inAtom);
      case 'ClosureCall': return inAtom(c.callee) || inAtom(c.arg);
      case 'If': return usesVarInTest(c.test, name) || usesVarInAExpr(c.conseq, name) || usesVarInAExpr(c.alt, name);
    }
  };
  if (a.tag === 'Halt') return inC(a.expr);
  return inC(a.init) || (a.name !== name && usesVarInAExpr(a.body, name));
}

// ============================================================================
// Sound Unboxed i32 Worker Eligibility Analysis (Fixed-Point over Defuns)
// ============================================================================

function analyzeI32Workers(functions: L6_Function[]): Record<string, I32WorkerSpec> {
  const defuns = functions.filter((f) => f.kind === 'defun' && !f.hasEnv && f.params.length > 0);
  const fnMap = new Map<string, L6_Function>();
  for (const f of defuns) fnMap.set(f.name, f);

  // 3-state lattice ('unknown' -> 'i32' | 'eqref') so mutually-recursive
  // eqref-returning functions (e.g. even? / odd?) converge cleanly without premature rejection.
  const candidates = new Map<string, 'unknown' | 'i32' | 'eqref'>();
  for (const f of defuns) candidates.set(f.name, 'unknown');

  const INT_OPS = new Set(['+', '-']);
  const INT_CMPS = new Set(['<', '>', '<=', '>=', '=']);

  let changed = true;
  while (changed) {
    changed = false;
    for (const [fnName, currentRet] of Array.from(candidates.entries())) {
      const f = fnMap.get(fnName)!;
      const i32Vars = new Set<string>(f.params);
      let ok = true;
      let sawEqrefReturn = false;
      let sawI32Return = false;
      let sawSelfOrPeerCall = false;

      const isI32Atom = (a: L6_Atom): boolean =>
        (a.tag === 'Num' && isSmallInt(a.value)) || (a.tag === 'VarRef' && i32Vars.has(a.name));

      const isBoxableReturnAtom = (a: L6_Atom): boolean =>
        a.tag === 'Bool' || a.tag === 'Nil' || a.tag === 'SymLit';

      const checkTest = (t: L6_Test): boolean => {
        if (t.kind === 'EqFast') {
          return isI32Atom(t.left) && isI32Atom(t.right);
        }
        if (t.kind === 'PrimTest') {
          return INT_CMPS.has(t.prim) && t.args.length === 2 && isI32Atom(t.args[0]) && isI32Atom(t.args[1]);
        }
        return false;
      };

      // Check a nested expression that MUST produce an i32 (e.g. inside TryInline body/handler)
      const checkPureI32A = (a: L6_AExpr): boolean => {
        if (a.tag === 'Let') {
          const c = a.init;
          if (c.tag === 'PrimCall' && INT_OPS.has(c.prim) && c.args.length === 2 && isI32Atom(c.args[0]) && isI32Atom(c.args[1])) {
            i32Vars.add(a.name);
            return checkPureI32A(a.body);
          }
          if (c.tag === 'Atom' && isI32Atom(c.atom)) {
            i32Vars.add(a.name);
            return checkPureI32A(a.body);
          }
          if (c.tag === 'DirectCall' && candidates.has(c.fn) && c.args.every(isI32Atom) && candidates.get(c.fn) !== 'eqref') {
            sawSelfOrPeerCall = true;
            i32Vars.add(a.name);
            return checkPureI32A(a.body);
          }
          return false;
        }
        const c = a.expr;
        if (c.tag === 'Atom') return isI32Atom(c.atom);
        if (c.tag === 'PrimCall' && INT_OPS.has(c.prim) && c.args.length === 2 && isI32Atom(c.args[0]) && isI32Atom(c.args[1])) {
          return true;
        }
        if (c.tag === 'DirectCall' && candidates.has(c.fn) && c.args.every(isI32Atom) && candidates.get(c.fn) !== 'eqref') {
          sawSelfOrPeerCall = true;
          return true;
        }
        if (c.tag === 'If') {
          return checkTest(c.test) && checkPureI32A(c.conseq) && checkPureI32A(c.alt);
        }
        if (c.tag === 'TryInline' && c.errVar !== null && c.handlerBody) {
          return checkPureI32A(c.body) && checkPureI32A(c.handlerBody);
        }
        return false;
      };

      const checkA = (a: L6_AExpr, inReturnPos: boolean): void => {
        if (!ok) return;
        if (a.tag === 'Let') {
          const c = a.init;
          if (c.tag === 'PrimCall' && INT_OPS.has(c.prim) && c.args.length === 2 && isI32Atom(c.args[0]) && isI32Atom(c.args[1])) {
            i32Vars.add(a.name);
            checkA(a.body, inReturnPos);
            return;
          }
          if (c.tag === 'DirectCall' && candidates.has(c.fn) && c.args.every(isI32Atom)) {
            sawSelfOrPeerCall = true;
            if (candidates.get(c.fn) !== 'eqref') {
              i32Vars.add(a.name);
              checkA(a.body, inReturnPos);
              return;
            }
          }
          if (c.tag === 'Atom' && isI32Atom(c.atom)) {
            i32Vars.add(a.name);
            checkA(a.body, inReturnPos);
            return;
          }
          if (c.tag === 'TryInline' && c.errVar !== null && c.handlerBody) {
            if (checkPureI32A(c.body) && checkPureI32A(c.handlerBody)) {
              i32Vars.add(a.name);
              checkA(a.body, inReturnPos);
              return;
            }
          }
          ok = false;
          return;
        }
        // Halt
        const c = a.expr;
        if (c.tag === 'If') {
          if (!checkTest(c.test)) { ok = false; return; }
          checkA(c.conseq, inReturnPos);
          checkA(c.alt, inReturnPos);
          return;
        }
        if (c.tag === 'Atom') {
          if (isI32Atom(c.atom)) { sawI32Return = true; return; }
          if (isBoxableReturnAtom(c.atom)) { sawEqrefReturn = true; return; }
          ok = false;
          return;
        }
        if (c.tag === 'PrimCall' && INT_OPS.has(c.prim) && c.args.length === 2 && isI32Atom(c.args[0]) && isI32Atom(c.args[1])) {
          sawI32Return = true;
          return;
        }
        if (c.tag === 'TryInline' && c.errVar !== null && c.handlerBody) {
          if (checkPureI32A(c.body) && checkPureI32A(c.handlerBody)) {
            sawI32Return = true;
            return;
          }
          ok = false;
          return;
        }
        if (c.tag === 'DirectCall' && candidates.has(c.fn) && c.args.every(isI32Atom)) {
          sawSelfOrPeerCall = true;
          const peerRet = candidates.get(c.fn)!;
          if (peerRet === 'i32') sawI32Return = true;
          else if (peerRet === 'eqref') sawEqrefReturn = true;
          return;
        }
        ok = false;
      };

      checkA(f.body, true);

      // Only specialize recursive / mutually-recursive numeric functions (where unboxing pays off hugely!)
      if (!ok || !sawSelfOrPeerCall || (sawI32Return && sawEqrefReturn)) {
        candidates.delete(fnName);
        changed = true;
      } else {
        const inferredRet: 'unknown' | 'i32' | 'eqref' = sawEqrefReturn
          ? 'eqref'
          : sawI32Return
            ? 'i32'
            : 'unknown';
        if (inferredRet !== currentRet) {
          candidates.set(fnName, inferredRet);
          changed = true;
        }
      }
    }
  }

  const workers: Record<string, I32WorkerSpec> = {};
  for (const [fnName, returnKind] of candidates.entries()) {
    if (returnKind === 'unknown') continue;
    const f = fnMap.get(fnName)!;
    workers[fnName] = { fnName, paramNames: [...f.params], returnKind };
  }
  return workers;
}

export function makePass6PeepholeOpt(optLevel: CompileOptLevel): Nanopass<L5_Program, L6_Program> {
  return {
    id: 'peephole-opt',
    index: 6,
    name: 'Peephole Optimization & Branch Fusion',
    summary:
      optLevel === 'O2'
        ? 'Fuses boolean tests into unboxed i32 branches, specializes ref.eq, folds constants, and identifies sound unboxed i32 worker functions.'
        : 'Baseline O0 mode: specializes static ref.eq and folds constant arithmetic without branch fusion or i32 worker unboxing.',
    sourceLang: 'L5: KL-ANF',
    targetLang: L6_SPEC,
    transform(prog) {
      let constFolded = 0;
      let eqSpecialized = 0;
      let branchesFused = 0;
      let inlineTryTables = 0;
      let deadLetsEliminated = 0;

      function optC(c: L5_CExpr): L6_CExpr {
        switch (c.tag) {
          case 'Atom':
          case 'MakeClosure':
          case 'TrapCall':
          case 'DirectCall':
          case 'ClosureCall':
            return c;
          case 'TryInline':
            inlineTryTables++;
            return {
              tag: 'TryInline',
              body: optA(c.body),
              errVar: c.errVar,
              handlerBody: c.handlerBody ? optA(c.handlerBody) : undefined,
              handlerExpr: c.handlerExpr,
            };
          case 'If':
            if (c.test.tag === 'Bool') {
              const chosen = c.test.value ? c.conseq : c.alt;
              if (chosen.tag === 'Halt') {
                constFolded++;
                return optC(chosen.expr);
              }
            }
            return {
              tag: 'If',
              test: { kind: 'Atom', atom: c.test },
              conseq: optA(c.conseq),
              alt: optA(c.alt),
            };
          case 'PrimCall': {
            if (c.args.length === 2 && c.args[0].tag === 'Num' && c.args[1].tag === 'Num') {
              const x = c.args[0].value;
              const y = c.args[1].value;
              if (c.prim === '+') { constFolded++; return { tag: 'Atom', atom: { tag: 'Num', value: x + y } }; }
              if (c.prim === '-') { constFolded++; return { tag: 'Atom', atom: { tag: 'Num', value: x - y } }; }
              if (c.prim === '*') { constFolded++; return { tag: 'Atom', atom: { tag: 'Num', value: x * y } }; }
              if (c.prim === '/' && y !== 0) { constFolded++; return { tag: 'Atom', atom: { tag: 'Num', value: x / y } }; }
              if (c.prim === '<') { constFolded++; return { tag: 'Atom', atom: { tag: 'Bool', value: x < y } }; }
              if (c.prim === '>') { constFolded++; return { tag: 'Atom', atom: { tag: 'Bool', value: x > y } }; }
              if (c.prim === '<=') { constFolded++; return { tag: 'Atom', atom: { tag: 'Bool', value: x <= y } }; }
              if (c.prim === '>=') { constFolded++; return { tag: 'Atom', atom: { tag: 'Bool', value: x >= y } }; }
              if (c.prim === '=') { constFolded++; return { tag: 'Atom', atom: { tag: 'Bool', value: x === y } }; }
            }
            if (c.prim === '=' && c.args.length === 2) {
              const k0 = atomEqKind(c.args[0]);
              const k1 = atomEqKind(c.args[1]);
              const reason = k0 ?? k1;
              if (reason) {
                eqSpecialized++;
                return { tag: 'EqFast', left: c.args[0], right: c.args[1], reason };
              }
            }
            if (c.prim === 'empty?' && c.args.length === 1) {
              eqSpecialized++;
              return { tag: 'EqFast', left: c.args[0], right: { tag: 'Nil' }, reason: 'nil' };
            }
            return c;
          }
        }
      }

      function optimizeLet(name: string, init: L6_CExpr, body: L6_AExpr): L6_AExpr {
        // O2 Optimization: Fuse unboxed boolean test directly into If!
        // Pattern: (let t <EqFast | BoolPrimCall> (Halt (If (Atom t) conseq alt)))
        //   where t is NOT used inside conseq or alt!
        if (
          optLevel === 'O2' &&
          body.tag === 'Halt' &&
          body.expr.tag === 'If' &&
          body.expr.test.kind === 'Atom' &&
          body.expr.test.atom.tag === 'VarRef' &&
          body.expr.test.atom.name === name &&
          !usesVarInAExpr(body.expr.conseq, name) &&
          !usesVarInAExpr(body.expr.alt, name)
        ) {
          if (init.tag === 'EqFast') {
            branchesFused++;
            return {
              tag: 'Halt',
              expr: {
                tag: 'If',
                test: { kind: 'EqFast', left: init.left, right: init.right, reason: init.reason },
                conseq: body.expr.conseq,
                alt: body.expr.alt,
              },
            };
          }
          if (init.tag === 'PrimCall' && FUSABLE_BOOL_PRIMS.has(init.prim)) {
            branchesFused++;
            return {
              tag: 'Halt',
              expr: {
                tag: 'If',
                test: { kind: 'PrimTest', prim: init.prim, args: init.args },
                conseq: body.expr.conseq,
                alt: body.expr.alt,
              },
            };
          }
        }

        // Dead pure let elimination
        if (isPureCExpr(init) && !usesVarInAExpr(body, name)) {
          deadLetsEliminated++;
          return body;
        }
        return { tag: 'Let', name, init, body };
      }

      function wouldCapture(chosen: L6_AExpr, cont: L6_AExpr): boolean {
        let cur = chosen;
        while (cur.tag === 'Let') {
          if (usesVarInAExpr(cont, cur.name)) return true;
          cur = cur.body;
        }
        return false;
      }

      function spliceLetContinuation(chosen: L6_AExpr, bindName: string, cont: L6_AExpr): L6_AExpr {
        if (chosen.tag === 'Halt') {
          return optimizeLet(bindName, chosen.expr, cont);
        }
        const splicedBody = spliceLetContinuation(chosen.body, bindName, cont);
        return optimizeLet(chosen.name, chosen.init, splicedBody);
      }

      function optA(a: L5_AExpr): L6_AExpr {
        if (a.tag === 'Halt') {
          // Fold constant-boolean (if true/false conseq alt) regardless of whether chosen branch is Halt or Let
          if (a.expr.tag === 'If' && a.expr.test.tag === 'Bool') {
            constFolded++;
            return optA(a.expr.test.value ? a.expr.conseq : a.expr.alt);
          }
          return { tag: 'Halt', expr: optC(a.expr) };
        }
        if (a.init.tag === 'If' && a.init.test.tag === 'Bool') {
          const chosen = optA(a.init.test.value ? a.init.conseq : a.init.alt);
          const rest = optA(a.body);
          if (!wouldCapture(chosen, rest)) {
            constFolded++;
            return spliceLetContinuation(chosen, a.name, rest);
          }
        }
        const init = optC(a.init);
        const body = optA(a.body);
        return optimizeLet(a.name, init, body);
      }

      const functions: L6_Function[] = prog.functions.map((f) => ({
        ...f,
        body: optA(f.body),
      }));

      const i32Workers = optLevel === 'O2' ? analyzeI32Workers(functions) : {};

      return {
        lang: 'L6: KL-Opt',
        optLevel,
        functions,
        externalFns: { ...prog.externalFns },
        i32Workers,
        optStats: {
          constFolded,
          eqSpecialized,
          branchesFused,
          inlineTryTables,
          i32WorkersGenerated: Object.keys(i32Workers).length,
          deadLetsEliminated,
        },
      };
    },
    prettyPrint: ppL6Program,
    measure(p) {
      let nodes = 0, tailCalls = 0, closures = 0, eqFastOps = 0;
      const walkC = (c: L6_CExpr) => {
        nodes++;
        if (c.tag === 'MakeClosure') closures++;
        else if (c.tag === 'EqFast') eqFastOps++;
        else if (c.tag === 'DirectCall' && c.tail) tailCalls++;
        else if (c.tag === 'ClosureCall' && c.tail) tailCalls++;
        else if (c.tag === 'If') {
          if (c.test.kind === 'EqFast') eqFastOps++;
          walkA(c.conseq); walkA(c.alt);
        }
        else if (c.tag === 'TryInline') {
          walkA(c.body);
          if (c.handlerBody) walkA(c.handlerBody);
        }
      };
      const walkA = (a: L6_AExpr) => {
        nodes++;
        if (a.tag === 'Halt') walkC(a.expr);
        else { walkC(a.init); walkA(a.body); }
      };
      p.functions.forEach((f) => { nodes++; walkA(f.body); });
      return { nodeCount: nodes, fnCount: p.functions.length, tailCalls, closures, eqFastOps };
    },
  };
}

export const pass6PeepholeOpt = makePass6PeepholeOpt('O2');
```

## File: src/compiler/superopt/verifier.ts
```typescript
/**
 * 3-Layer Equivalence Verifier for Direct WebAssembly Superoptimization
 *
 * Gates every LLM-proposed WebAssembly rewrite before benchmarking or export:
 *   Layer 1: Native WebAssembly.validate() type, stack, and structured-CF verification (in wasmAsm.ts).
 *   Layer 2: Fuel-Bounded & Memoized Small-Step Wasm Stack-Machine Operational Semantics
 *            (smallStep.ts) — safely checks negative/diverging corner cases without browser hangs,
 *            and evaluates exponential recursive originals (e.g., fib(44), fib(45), trib(35)) to
 *            exact ground truth & exact $i31_overflow boundaries via pure-call memoization.
 *   Layer 3: Native WasmGC Differential & Overflow-Boundary Oracle — executes both original and
 *            patched .wasm binaries live across base, constant-seeded boundary, 31-bit overflow,
 *            stratified random, and full main() entrypoint vectors.
 */

import type { L7_WasmGCModule, L8_WasmGCArtifact } from '../wasmgc/lower';
import { instantiateWasmGC } from '../wasmgc/runtime';
import {
  buildSmallStepProgram,
  formatSmallOutcome,
  runSmallStepWasm,
  type SmallStepOutcome,
} from './smallStep';
import type { TargetFuncDescriptor } from './wasmAsm';

export interface VerificationCaseResult {
  category: 'base' | 'negative' | 'boundary' | 'overflow' | 'small-step' | 'random' | 'entrypoint';
  inputs: number[];
  origOutcome: string;
  optOutcome: string;
  match: boolean;
}

export interface VerificationReport {
  verified: boolean;
  totalCasesTested: number;
  passedCases: number;
  smallStepCasesPassed: number;
  categoriesSummary: Record<string, { passed: number; total: number }>;
  sampleCases: VerificationCaseResult[];
  counterexample?: {
    stage:
      | 'Small-Step Operational Semantics'
      | 'Native Execution'
      | 'Boundary & Overflow Oracle'
      | 'Entrypoint Equivalence'
      | 'Overflow Guard Audit';
    inputs: number[];
    origOutcome: string;
    optOutcome: string;
    detail: string;
  };
  durationMs: number;
}

const I31_MIN = -1073741824; // -2^30
const I31_MAX = 1073741823;  // 2^30 - 1

function isSmallI31(n: number): boolean {
  return Number.isInteger(n) && n >= I31_MIN && n <= I31_MAX;
}

/**
 * Extract integer constants from WAT to guide adversarial boundary testing.
 */
function extractConstantsFromWat(wat: string): number[] {
  const found = new Set<number>();
  const re = /(?:i32|i64)\.const\s+(-?\d+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(wat)) !== null) {
    const n = Number(m[1]);
    if (Number.isSafeInteger(n) && Math.abs(n) <= I31_MAX) {
      found.add(n);
      if (isSmallI31(n - 1)) found.add(n - 1);
      if (isSmallI31(n + 1)) found.add(n + 1);
    }
  }
  return Array.from(found);
}

/**
 * Detect doubly/triply recursive functions so native differential tests stay fast
 * while Layer 2 memoized small-step checks large N (23..50) to exact ground truth.
 */
function isLikelyExponential(origWat: string, fnWatName: string): boolean {
  const escaped = fnWatName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const calls = origWat.match(new RegExp(`\\bcall\\s+${escaped}\\b`, 'g'));
  return (calls?.length ?? 0) >= 2;
}

function smallStepOutcomesMatch(orig: SmallStepOutcome, opt: SmallStepOutcome): boolean {
  if (orig.status === 'ok' && opt.status === 'ok') {
    if (orig.value.kind !== opt.value.kind) return false;
    return orig.value.v === opt.value.v;
  }
  if (orig.status === 'overflow' && opt.status === 'overflow') {
    return true;
  }
  if (orig.status === 'trap' && opt.status === 'trap') {
    return true;
  }
  // If original exhausts fuel (e.g. even?(-1) counting down 2^30 steps to $i31_overflow),
  // then an optimized worker MUST ALSO either exhaust fuel OR bail out via $i31_overflow
  // (never silently return a concrete value like `true` or `false`!).
  if (orig.status === 'out_of_fuel') {
    return opt.status === 'out_of_fuel' || opt.status === 'overflow';
  }
  return false;
}

function generateNativeTestVectors(
  arity: number,
  origWat: string,
  rewrittenWat: string,
  fnWatName: string
): Array<{ category: VerificationCaseResult['category']; inputs: number[] }> {
  const cases: Array<{ category: VerificationCaseResult['category']; inputs: number[] }> = [];
  const seen = new Set<string>();
  const add = (category: VerificationCaseResult['category'], inputs: number[]) => {
    const key = inputs.join(',');
    if (seen.has(key)) return;
    seen.add(key);
    cases.push({ category, inputs });
  };

  const exp = isLikelyExponential(origWat, fnWatName);
  const maxSafeN = exp ? 22 : 1200;

  if (arity === 1) {
    const smallLimit = exp ? 20 : 40;
    for (let n = 0; n <= smallLimit; n++) {
      add('base', [n]);
    }
    for (const c of [...extractConstantsFromWat(origWat), ...extractConstantsFromWat(rewrittenWat)]) {
      if (c >= 0 && c <= maxSafeN) add('boundary', [c]);
    }
    if (!exp) {
      for (const n of [45, 46, 50, 100, 255, 256, 511, 512, 1000, 1023, 1024, 2000]) {
        add('boundary', [n]);
      }
      let seed = 0x5f3759df;
      const nextRand = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed;
      };
      for (let i = 0; i < 60; i++) {
        add('random', [nextRand() % 2500]);
      }
    } else {
      add('boundary', [21]);
      add('boundary', [22]);
    }
  } else if (arity === 2) {
    for (let a = 0; a <= 8; a++) {
      for (let b = -3; b <= 8; b++) {
        add('base', [a, b]);
      }
    }
    const overflowBValues = [
      I31_MAX,
      I31_MAX - 1,
      I31_MAX - 5,
      I31_MAX - 10,
      I31_MIN,
      I31_MIN + 1,
      I31_MIN + 5,
      0,
      -1,
      1000000,
    ];
    for (const a of [0, 1, 2, 5, 10, 20]) {
      for (const b of overflowBValues) {
        add('overflow', [a, b]);
      }
    }
    let seed = 0x1337c0de;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    for (let i = 0; i < 80; i++) {
      const a = nextRand() % 400;
      const b = (nextRand() % 2000000) - 1000000;
      add('random', [a, b]);
    }
    for (let i = 0; i < 20; i++) {
      const a = 1 + (nextRand() % 50);
      const b = I31_MAX - (nextRand() % 80);
      add('overflow', [a, b]);
    }
  } else {
    const vals = [0, 1, 2, 3, 5];
    for (const v0 of vals) {
      for (const v1 of [0, 1, 2]) {
        const rest = Array.from({ length: arity - 2 }, () => 1);
        add('base', [v0, v1, ...rest]);
      }
    }
  }

  return cases;
}

export async function verifyWasmEquivalence(
  origArtifact: L8_WasmGCArtifact,
  optArtifact: L8_WasmGCArtifact,
  target: TargetFuncDescriptor,
  rewrittenWat: string,
  origL7?: L7_WasmGCModule,
  optL7?: L7_WasmGCModule
): Promise<VerificationReport> {
  const t0 = performance.now();

  const fnExport = target.exportWrapperName;
  const arity = target.params.length;
  const categoriesSummary: Record<string, { passed: number; total: number }> = {};
  const sampleCases: VerificationCaseResult[] = [];
  let passedCases = 0;
  let smallStepCasesPassed = 0;

  const bumpCategory = (cat: string, passed: boolean) => {
    if (!categoriesSummary[cat]) categoriesSummary[cat] = { passed: 0, total: 0 };
    categoriesSummary[cat].total++;
    if (passed) categoriesSummary[cat].passed++;
  };

  // =========================================================================
  // LAYER 2: Fuel-Bounded & Memoized Small-Step Wasm Operational Semantics
  // =========================================================================
  if (origL7 && optL7) {
    const origProg = buildSmallStepProgram(origL7);
    const optProg = buildSmallStepProgram(optL7, { watName: target.watName, fullWat: rewrittenWat });

    if (origProg && optProg) {
      const negativeVectors: number[][] =
        arity === 1
          ? [[-1], [-2], [-3], [-5], [-17], [-100], [I31_MIN], [I31_MIN + 1]]
          : arity === 2
            ? [
                [-1, 0],
                [-1, 42],
                [-2, 5],
                [-5, 0],
                [-100, 1],
                [I31_MIN, 0],
                [0, I31_MIN],
                [1, I31_MIN],
              ]
            : [
                Array.from({ length: arity }, (_, i) => (i === 0 ? -1 : 0)),
                Array.from({ length: arity }, (_, i) => (i === 0 ? -5 : 1)),
              ];

      // 2a: Safe negative / diverging corner-case audit under bounded fuel (zero browser hangs!)
      for (const inputs of negativeVectors) {
        const o0 = runSmallStepWasm(origProg, target.watName, inputs, { maxSteps: 12_000, memoize: false });
        const o1 = runSmallStepWasm(optProg, target.watName, inputs, { maxSteps: 12_000, memoize: false });
        const match = smallStepOutcomesMatch(o0, o1);
        const origStr = formatSmallOutcome(o0);
        const optStr = formatSmallOutcome(o1);

        bumpCategory('negative', match);
        if (sampleCases.length < 18 || !match) {
          sampleCases.push({
            category: 'negative',
            inputs,
            origOutcome: origStr,
            optOutcome: optStr,
            match,
          });
        }

        if (!match) {
          return {
            verified: false,
            totalCasesTested: passedCases + 1,
            passedCases,
            smallStepCasesPassed,
            categoriesSummary,
            sampleCases,
            counterexample: {
              stage: 'Small-Step Operational Semantics',
              inputs,
              origOutcome: origStr,
              optOutcome: optStr,
              detail:
                `Small-step operational semantics mismatch on negative/corner input (${target.name.replace(/\$i32$/, '')} ${inputs.join(' ')}): ` +
                `original Wasm produced ${origStr}, but rewritten Wasm produced ${optStr}. ` +
                (o0.status === 'out_of_fuel'
                  ? 'Because the original worker counts down toward 31-bit underflow on negative inputs, your rewrite must guard negative inputs (throw $i31_overflow or preserve recursion) instead of returning a concrete value.'
                  : 'Check base/negative branch conditions so negative inputs match the original worker exactly.'),
            },
            durationMs: performance.now() - t0,
          };
        }

        passedCases++;
        smallStepCasesPassed++;
      }

      // 2b: Memoized exact ground-truth check for exponential / large-N overflow boundaries!
      // Computes exact fib(25), fib(30), fib(44)=701408733, fib(45)=THROW($i31_overflow), trib(35), etc. in <2ms!
      const exp = isLikelyExponential(target.originalWat, target.watName);
      if (arity === 1 && (exp || target.originalWat.includes('throw $i31_overflow'))) {
        const origMemo = new Map<string, SmallStepOutcome>();
        const optMemo = new Map<string, SmallStepOutcome>();
        const largeInputs = exp
          ? [23, 25, 30, 35, 36, 37, 40, 43, 44, 45, 46, 50]
          : [44, 45, 46, 50, 100];

        for (const n of largeInputs) {
          const o0 = runSmallStepWasm(origProg, target.watName, [n], {
            maxSteps: 120_000,
            memoize: true,
            memoCache: origMemo,
          });
          // Skip only if original itself couldn't finish even with memoization
          if (o0.status === 'out_of_fuel' || o0.status === 'trap') continue;

          let o1 = runSmallStepWasm(optProg, target.watName, [n], {
            maxSteps: 120_000,
            memoize: false,
          });
          // Preserve self-equivalence for exponential recursive candidates (e.g. unmodified fib
          // in manual Wasm mode): if unmemoized execution runs out of fuel, retry with pure-call
          // memoization (infinite loops still exhaust fuel and fail).
          if (o1.status === 'out_of_fuel') {
            o1 = runSmallStepWasm(optProg, target.watName, [n], {
              maxSteps: 120_000,
              memoize: true,
              memoCache: optMemo,
            });
          }
          const match = smallStepOutcomesMatch(o0, o1);
          const origStr = formatSmallOutcome(o0);
          const optStr = formatSmallOutcome(o1);

          bumpCategory('small-step', match);
          if (sampleCases.length < 18 || !match) {
            sampleCases.push({
              category: 'small-step',
              inputs: [n],
              origOutcome: origStr,
              optOutcome: optStr,
              match,
            });
          }

          if (!match) {
            return {
              verified: false,
              totalCasesTested: passedCases + 1,
              passedCases,
              smallStepCasesPassed,
              categoriesSummary,
              sampleCases,
              counterexample: {
                stage: o0.status === 'overflow' ? 'Overflow Guard Audit' : 'Small-Step Operational Semantics',
                inputs: [n],
                origOutcome: origStr,
                optOutcome: optStr,
                detail:
                  `Exact small-step semantics mismatch on (${target.name.replace(/\$i32$/, '')} ${n}): ` +
                  `original worker evaluates to ${origStr}, but rewritten Wasm evaluates to ${optStr}. ` +
                  (o0.status === 'overflow'
                    ? 'Every intermediate or final integer leaving [-1073741824, 1073741823] must execute `throw $i31_overflow` so the wrapper bails out cleanly to $Float.'
                    : 'Fix the recurrence, loop termination bound, or arithmetic precision so exact values match for large N.'),
              },
              durationMs: performance.now() - t0,
            };
          }

          passedCases++;
          smallStepCasesPassed++;
        }
      }
    }
  }

  // =========================================================================
  // LAYER 3: Native WasmGC Differential & Overflow-Boundary Oracle
  // =========================================================================
  const origInst = await instantiateWasmGC(origArtifact);
  const optInst = await instantiateWasmGC(optArtifact);

  const vectors = generateNativeTestVectors(arity, target.originalWat, rewrittenWat, target.watName);

  const invoke = (inst: Awaited<ReturnType<typeof instantiateWasmGC>>, args: number[]): { ok: boolean; text: string } => {
    try {
      const wasmArgs = args.map((n) => inst.jsToWasm(n));
      const res = inst.callExport(fnExport, ...wasmArgs);
      return { ok: true, text: inst.formatValue(res) };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { ok: false, text: `ERR(${msg})` };
    }
  };

  for (const vec of vectors) {
    const o0 = invoke(origInst, vec.inputs);
    const o1 = invoke(optInst, vec.inputs);
    const match = o0.ok === o1.ok && o0.text === o1.text;

    bumpCategory(vec.category, match);

    const record: VerificationCaseResult = {
      category: vec.category,
      inputs: vec.inputs,
      origOutcome: o0.text,
      optOutcome: o1.text,
      match,
    };

    if (sampleCases.length < 22 || !match) {
      sampleCases.push(record);
    }

    if (!match) {
      return {
        verified: false,
        totalCasesTested: passedCases + 1,
        passedCases,
        smallStepCasesPassed,
        categoriesSummary,
        sampleCases,
        counterexample: {
          stage: vec.category === 'overflow' ? 'Boundary & Overflow Oracle' : 'Native Execution',
          inputs: vec.inputs,
          origOutcome: o0.text,
          optOutcome: o1.text,
          detail: `Mismatch on (${target.name.replace(/\$i32$/, '')} ${vec.inputs.join(' ')}): original produced ${o0.text}, but rewritten Wasm produced ${o1.text}. Make sure 31-bit signed integer overflow (outside [-1073741824, 1073741823]) executes \`throw $i31_overflow\` so the caller bails out cleanly to $Float, and check base/negative cases.`,
        },
        durationMs: performance.now() - t0,
      };
    }

    passedCases++;
  }

  // Layer 3c: Full program main() entrypoint differential equivalence
  const mainOrig = origInst.runMain();
  const mainOpt = optInst.runMain();
  const mainMatch =
    mainOrig.ok === mainOpt.ok &&
    mainOrig.valueText === mainOpt.valueText &&
    mainOrig.stdout.join('') === mainOpt.stdout.join('');

  bumpCategory('entrypoint', mainMatch);

  sampleCases.push({
    category: 'entrypoint',
    inputs: [],
    origOutcome: mainOrig.ok ? mainOrig.valueText : `ERR(${mainOrig.error})`,
    optOutcome: mainOpt.ok ? mainOpt.valueText : `ERR(${mainOpt.error})`,
    match: mainMatch,
  });

  if (!mainMatch) {
    return {
      verified: false,
      totalCasesTested: passedCases + 1,
      passedCases,
      smallStepCasesPassed,
      categoriesSummary,
      sampleCases,
      counterexample: {
        stage: 'Entrypoint Equivalence',
        inputs: [],
        origOutcome: mainOrig.ok ? mainOrig.valueText : `ERR(${mainOrig.error})`,
        optOutcome: mainOpt.ok ? mainOpt.valueText : `ERR(${mainOpt.error})`,
        detail: `Program entrypoint main() diverged: original returned ${mainOrig.valueText}, rewritten returned ${mainOpt.valueText}.`,
      },
      durationMs: performance.now() - t0,
    };
  }

  passedCases++;

  return {
    verified: true,
    totalCasesTested: passedCases,
    passedCases,
    smallStepCasesPassed,
    categoriesSummary,
    sampleCases,
    durationMs: performance.now() - t0,
  };
}
```

## File: src/compiler/wasmgc/lower.ts
```typescript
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
  CONS: 5,     // (struct (field (mut eqref)) (field (mut eqref)))
  VEC: 6,      // (array (mut eqref))
  ENV: 7,      // (array (mut eqref))
  FN1: 8,      // (func (param (ref null $Env) eqref) (result eqref))
  CLOSURE: 9,  // (struct (field (ref null $Fn1)) (field (ref null $Env)))
  ERR: 10,     // (struct (field externref))
} as const;

export const TAG_IDX = {
  SHEN_ERR: 0,     // (tag $shen_err (param eqref))
  I31_OVERFLOW: 1, // (tag $i31_overflow)
} as const;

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
  kind: 'runtime' | 'bridge' | 'defun' | 'lambda' | 'thunk' | 'curry-adapter' | 'entry' | 'i32-worker';
  params: number[][];
  results: number[][];
  watParams: string[];
  watResults: string[];
  locals: Array<{ type: number[]; watType: string; name: string }>;
  bodyBytes: number[];
  watLines: string[];
  referencedAsFuncref: boolean;
}

export interface L7_WasmGCModule {
  lang: 'L7: WasmGC-IR';
  optLevel: CompileOptLevel;
  symbols: string[];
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
    instructionCount: number;
  };
}

export interface L8_WasmGCArtifact {
  lang: 'L8: WasmGC Binary';
  optLevel: CompileOptLevel;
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

export const pass7LowerToWasmGC: Nanopass<L6_Program, L7_WasmGCModule> = {
  id: 'lower-wasmgc',
  index: 7,
  name: 'Lower to WasmGC IR',
  summary: 'Maps Shen values onto WasmGC structs/arrays/i31ref, emitting native try_table exceptions, fused i32 branches, inline i31 arithmetic, cons-cast CSE, and unboxed i32 workers.',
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

    const G_NIL = 0;
    const G_TRUE = 1;
    const G_FALSE = 2;
    const symGlobalIdx = (name: string) => 3 + internSym(name);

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
    ];

    const IMP = {
      CONST_STR: 0, STR_CN: 1, STR_POS: 2, STR_TLSTR: 3, VAL_TO_STR: 4,
      STR_TO_N: 5, N_TO_STR: 6, STR_EQ: 7, INTERN: 8, GLOBAL_SET: 9,
      GLOBAL_GET: 10, SIMPLE_ERROR: 11, TRAP_CALL: 12, EVAL_KL: 13,
      GET_TIME: 14, IO_OP: 15, EVAL_APPLY: 16,
      GLOBAL_TRY_GET: 17, STR_TRY_POS: 18, STR_TRY_TLSTR: 19, STR_TRY_TO_N: 20, STR_TRY_BYTE_AT: 21,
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
    };

    const RT_COUNT = 40;
    const userFnBase = importCount + RT_COUNT;
    const userFnIdx = new Map<string, number>();
    prog.functions.forEach((f, i) => {
      userFnIdx.set(f.name, userFnBase + i);
    });

    // Reserve indices for O2 unboxed i32 worker functions right after user functions!
    const workerSpecs: I32WorkerSpec[] = isO2 ? Object.values(prog.i32Workers) : [];
    const workerBase = userFnBase + prog.functions.length;
    const workerIdx = new Map<string, number>();
    workerSpecs.forEach((w, i) => {
      workerIdx.set(w.fnName, workerBase + i);
    });

    const rtFuncs = buildRuntimeFunctions(RT, G_NIL, G_TRUE, G_FALSE, IMP, symbols.length, ERR_STR);

    let tailCallInstructions = 0;
    let closureAllocations = 0;
    let eqFastInstructions = 0;
    let tryTableCount = 0;
    let trapBranchesInlined = 0;
    let consCastsEliminated = 0;
    let totalInstrs = 0;

    // Helper: emit a single user/lifted polymorphic eqref function
    const userFuncs: WasmFuncDef[] = prog.functions.map((fn) => {
      const localMap = new Map<string, number>();
      const params: number[][] = [];
      const watParams: string[] = [];

      let paramIdx = 0;
      if (fn.hasEnv) {
        params.push(refNullType(TYPE_IDX.ENV));
        watParams.push('(param $env (ref null $Env))');
        localMap.set('$env', paramIdx++);
      }
      for (const p of fn.params) {
        params.push(EQ);
        watParams.push(`(param ${sanitizeWatName(p)} eqref)`);
        localMap.set(p, paramIdx++);
      }

      const locals: Array<{ type: number[]; watType: string; name: string }> = [];
      const allocLocal = (name: string, type: number[] = EQ, watType = 'eqref'): number => {
        const idx = paramIdx + locals.length;
        locals.push({ type, watType, name });
        localMap.set(name, idx);
        return idx;
      };

      let tmpClosLocal = -1;
      const getTmpClos = () => {
        if (tmpClosLocal === -1) tmpClosLocal = allocLocal('$tmp_clos', refNullType(TYPE_IDX.CLOSURE), '(ref null $Closure)');
        return tmpClosLocal;
      };
      let tmpVecLocal = -1;
      const getTmpVec = () => {
        if (tmpVecLocal === -1) tmpVecLocal = allocLocal('$tmp_vec', refNullType(TYPE_IDX.VEC), '(ref null $Vec)');
        return tmpVecLocal;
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

      // Scoped cons-cast CSE cache stack
      const consCacheStack: Array<Map<string, number>> = [new Map()];
      const lookupConsCache = (varName: string): number | undefined => {
        for (let i = consCacheStack.length - 1; i >= 0; i--) {
          const hit = consCacheStack[i].get(varName);
          if (hit !== undefined) return hit;
        }
        return undefined;
      };

      const bytes: number[] = [];
      const wat: string[] = [];

      const emit = (b: number[], w: string) => {
        bytes.push(...b);
        if (w) wat.push(w);
        totalInstrs++;
      };

      // O2 Fast Entry Dispatch into unboxed $fn$i32 worker if this defun has one!
      const workerSpec = isO2 && fn.kind === 'defun' ? prog.i32Workers[fn.name] : undefined;
      if (workerSpec) {
        const wIdx = workerIdx.get(fn.name)!;
        // Check all params are i31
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
        emit([OP.END], '  end ;; $bail_overflow -> fall through to generic eqref path');
        emit([OP.END], 'end');
      }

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
            if (idx === undefined) throw new Error(`Codegen error: unknown local ${a.name} in ${fn.name}`);
            emit([OP.LOCAL_GET, ...uleb128(idx)], `local.get ${sanitizeWatName(a.name)}`);
            break;
          }
          case 'EnvRef': {
            emit([OP.LOCAL_GET, 0], 'local.get $env');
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

        // Cache EnvRef operands once in a local to avoid duplicate array.get $Env loads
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

        // Fast path when b is small i31 constant (e.g. (- N 1), (+ Acc 1))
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

        // Fast path for two dynamic operands (e.g. (+ X k) inside closure-calls!)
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
          emitAtom(arg);
          emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CONS)], 'ref.test (ref $Cons)');
          emit([OP.I32_EQZ], 'i32.eqz');
          emit([OP.IF, 0x40], 'if ;; trap-free Shen error check');
          emit([OP.I32_CONST, ...sleb128(ERR_STR.NOT_CONS)], `  i32.const ${ERR_STR.NOT_CONS}`);
          emit([OP.CALL, ...uleb128(RT.THROW_STR_ID)], '  call $rt_throw_str_id');
          emit([OP.DROP], '  drop');
          emit([OP.END], 'end');
          emitAtom(arg);
          emit([OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS)], 'ref.cast (ref $Cons)');
          emit([OP.LOCAL_TEE, ...uleb128(cLoc)], `local.tee $cons_${sanitizeWatName(arg.name).slice(1)}`);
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

      // Emit raw i32 condition directly onto stack for fused `if` branches (ZERO bool boxing!)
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
        // PrimTest -> raw i32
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
            emitAtom(args[0]); emitAtom(args[1]);
            emit([OP.CALL, ...uleb128(IMP.GLOBAL_SET)], 'call $host.global_set');
            return;
          case 'value':
            emitAtom(args[0]);
            emit([OP.CALL, ...uleb128(IMP.GLOBAL_GET)], 'call $host.global_get');
            return;
          case 'simple-error':
            emitAtom(args[0]);
            if (isO2) {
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
            const ioOp = prim === 'pr' ? 1 : prim === 'write-byte' ? 2 : prim === 'read-byte' ? 3 : prim === 'open' ? 4 : 5;
            emit([OP.I32_CONST, ioOp], `i32.const ${ioOp}`);
            if (args[0]) emitAtom(args[0]); else emit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
            if (args[1]) emitAtom(args[1]); else emit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
            emit([OP.CALL, ...uleb128(IMP.IO_OP)], `call $host.io_op ;; ${prim}`);
          }
        }
      };

      const hasSelfTail = (a: L6_AExpr): boolean => {
        if (a.tag === 'Let') return hasSelfTail(a.body);
        const c = a.expr;
        if (c.tag === 'DirectCall') return c.tail && c.fn === fn.name;
        if (c.tag === 'If') return hasSelfTail(c.conseq) || hasSelfTail(c.alt);
        if (c.tag === 'TryInline') return c.handlerBody ? hasSelfTail(c.handlerBody) : false;
        return false;
      };
      const useSelfLoop = isO2 && !fn.hasEnv && fn.params.length > 0 && hasSelfTail(fn.body);
      let loopDepth = 0;

      const emitCExpr = (c: L6_CExpr) => {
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
            closureAllocations++;
            const targetIdx = userFnIdx.get(c.fnId);
            if (targetIdx === undefined) throw new Error(`Codegen error: missing closure fn ${c.fnId}`);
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
            // O2 Control-Flow Shortcut: when the handler ignores the error object and the body
            // is a single fallible primitive (or shen.string->byte's (string->n (pos S I))),
            // branch locally on type/bounds/null instead of emitting try_table + throw $shen_err!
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
                emitAExpr(handlerBody);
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
                  emitAExpr(handlerBody);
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
                    emitAtom(args[0]);
                    emit([OP.CALL, ...uleb128(IMP.GLOBAL_TRY_GET)], 'call $host.global_try_get');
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
            emit([OP.BLOCK, VAL.EQREF], 'block $try_done (result eqref)');
            emit([OP.BLOCK, VAL.EQREF], '  block $try_catch (result eqref)');
            emit(
              [OP.TRY_TABLE, VAL.EQREF, 0x01, 0x00, ...uleb128(TAG_IDX.SHEN_ERR), 0x00],
              '    try_table (result eqref) (catch $shen_err $try_catch)'
            );
            loopDepth += 3;
            consCacheStack.push(new Map());
            emitAExpr(c.body);
            consCacheStack.pop();
            loopDepth -= 2;
            emit([OP.END], '    end ;; try_table');
            emit([OP.BR, 1], '    br $try_done');
            emit([OP.END], '  end ;; $try_catch (caught $Err on stack)');
            if (c.errVar !== null && c.handlerBody) {
              const eLoc = allocLocal(c.errVar);
              emit([OP.LOCAL_SET, ...uleb128(eLoc)], `  local.set ${sanitizeWatName(c.errVar)}`);
              consCacheStack.push(new Map());
              emitAExpr(c.handlerBody);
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
            if (useSelfLoop && c.tail && c.fn === fn.name) {
              tailCallInstructions++;
              // Push only non-invariant args so unchanged params (e.g. closure F) stay loop-invariant for LICM!
              const updates: number[] = [];
              for (let i = 0; i < c.args.length; i++) {
                const a = c.args[i];
                if (a.tag === 'VarRef' && localMap.get(a.name) === i) continue;
                emitAtom(a);
                updates.push(i);
              }
              for (let k = updates.length - 1; k >= 0; k--) {
                const pIdx = updates[k];
                emit([OP.LOCAL_SET, ...uleb128(pIdx)], `local.set ${sanitizeWatName(fn.params[pIdx])}`);
              }
              emit([OP.BR, ...uleb128(loopDepth)], 'br $self ;; self-TCO loop');
              break;
            }
            for (const a of c.args) emitAtom(a);
            const targetIdx = userFnIdx.get(c.fn) ?? extFnIdx.get(c.fn);
            if (targetIdx === undefined) throw new Error(`Codegen error: unresolved direct call target ${c.fn}`);
            if (c.tail) {
              tailCallInstructions++;
              emit([OP.RETURN_CALL, ...uleb128(targetIdx)], `return_call ${sanitizeWatName(c.fn)}`);
            } else {
              emit([OP.CALL, ...uleb128(targetIdx)], `call ${sanitizeWatName(c.fn)}`);
            }
            break;
          }
          case 'ClosureCall': {
            const cLoc = getTmpClos();
            if (c.callee.tag === 'VarRef') {
              emitAtom(c.callee);
              emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CLOSURE)], 'ref.test (ref $Closure)');
              emit([OP.I32_EQZ], 'i32.eqz');
              emit([OP.IF, 0x40], 'if ;; trap-free closure check');
              emit([OP.I32_CONST, ...sleb128(ERR_STR.NOT_CLOSURE)], `  i32.const ${ERR_STR.NOT_CLOSURE}`);
              emit([OP.CALL, ...uleb128(RT.THROW_STR_ID)], '  call $rt_throw_str_id');
              emit([OP.DROP], '  drop');
              emit([OP.END], 'end');
              emitAtom(c.callee);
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
            }
            emit([OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CLOSURE)], 'ref.cast (ref $Closure)');
            emit([OP.LOCAL_TEE, ...uleb128(cLoc)], 'local.tee $tmp_clos');
            emit([OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CLOSURE), 1], 'struct.get $Closure 1 ;; env');
            emitAtom(c.arg);
            emit([OP.LOCAL_GET, ...uleb128(cLoc)], 'local.get $tmp_clos');
            emit([OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CLOSURE), 0], 'struct.get $Closure 0 ;; fn');
            if (c.tail) {
              tailCallInstructions++;
              emit([OP.RETURN_CALL_REF, ...uleb128(TYPE_IDX.FN1)], 'return_call_ref $Fn1');
            } else {
              emit([OP.CALL_REF, ...uleb128(TYPE_IDX.FN1)], 'call_ref $Fn1');
            }
            break;
          }
          case 'If':
            emitTestI32(c.test);
            emit([OP.IF, VAL.EQREF], 'if (result eqref)');
            loopDepth++;
            consCacheStack.push(new Map());
            emitAExpr(c.conseq);
            consCacheStack.pop();
            emit([OP.ELSE], 'else');
            consCacheStack.push(new Map());
            emitAExpr(c.alt);
            consCacheStack.pop();
            loopDepth--;
            emit([OP.END], 'end');
            break;
        }
      };

      const emitAExpr = (a: L6_AExpr) => {
        if (a.tag === 'Halt') {
          emitCExpr(a.expr);
        } else {
          emitCExpr(a.init);
          const lIdx = allocLocal(a.name);
          emit([OP.LOCAL_SET, ...uleb128(lIdx)], `local.set ${sanitizeWatName(a.name)}`);
          emitAExpr(a.body);
        }
      };

      if (useSelfLoop) {
        emit([OP.LOOP, VAL.EQREF], 'loop $self (result eqref)');
        emitAExpr(fn.body);
        emit([OP.END], 'end ;; $self');
      } else {
        emitAExpr(fn.body);
      }
      emit([OP.END], '');

      return {
        name: fn.name,
        watName: sanitizeWatName(fn.name),
        exportName: fn.kind === 'entry' ? 'main' : fn.kind === 'defun' ? `fn:${fn.name}` : undefined,
        kind: fn.kind,
        params,
        results: [EQ],
        watParams,
        watResults: ['(result eqref)'],
        locals,
        bodyBytes: bytes,
        watLines: wat.filter((l) => l.length > 0),
        referencedAsFuncref: fn.hasEnv,
      };
    });

    // Emit O2 Sound Unboxed i32 Worker Functions ($fn$i32)
    const fnMap = new Map<string, L6_Function>();
    prog.functions.forEach((f) => fnMap.set(f.name, f));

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

      const hasWorkerSelfTail = (a: L6_AExpr): boolean => {
        if (a.tag === 'Let') return hasWorkerSelfTail(a.body);
        const c = a.expr;
        if (c.tag === 'DirectCall') return c.tail && c.fn === fn.name;
        if (c.tag === 'If') return hasWorkerSelfTail(c.conseq) || hasWorkerSelfTail(c.alt);
        return false;
      };
      const useWorkerSelfLoop = hasWorkerSelfTail(fn.body);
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

    return {
      lang: 'L7: WasmGC-IR',
      optLevel: prog.optLevel,
      symbols,
      strings,
      imports,
      functions: [...rtFuncs, ...userFuncs, ...workerFuncs],
      externalFns: { ...prog.externalFns },
      stats: {
        structTypes: 8,
        arrayTypes: 2,
        tailCallInstructions,
        closureAllocations,
        eqFastInstructions,
        tryTableCount,
        trapBranchesInlined,
        i32WorkerCount: workerFuncs.length,
        consCastsEliminated,
        instructionCount: totalInstrs,
      },
    };
  },
  prettyPrint(ir) {
    const userOnly = ir.functions.filter((f) => f.kind !== 'runtime' && f.kind !== 'bridge');
    const header = [
      `; L7 WasmGC-IR (${ir.optLevel})`,
      `; Heap types: 8 structs (immutable $Cons) + 2 arrays | Tags: $shen_err, $i31_overflow`,
      `; Tail calls: ${ir.stats.tailCallInstructions} | Fast ref.eq: ${ir.stats.eqFastInstructions} | Native try_table: ${ir.stats.tryTableCount} | Zero-throw trap branches: ${ir.stats.trapBranchesInlined} | Unboxed i32 workers: ${ir.stats.i32WorkerCount} | Cons casts CSE: ${ir.stats.consCastsEliminated}`,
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

// ============================================================================
// Inline WasmGC Runtime Helpers
// ============================================================================

function buildRuntimeFunctions(
  RT: Record<string, number>,
  G_NIL: number,
  G_TRUE: number,
  G_FALSE: number,
  IMP: Record<string, number>,
  symbolCount: number,
  ERR_STR: Record<string, number>
): WasmFuncDef[] {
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
      OP.IF, VAL.EQREF,
        OP.LOCAL_GET, 0, OP.I32_TRUNC_F64_S, OP.GC_PREFIX, GC.REF_I31,
      OP.ELSE,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.FLOAT),
      OP.END,
    ],
    [';; canonicalizes exact i31-range integers to ref.i31, else $Float']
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
      OP.IF, 0x40, OP.I32_CONST, 1, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.SYM),
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.SYM),
      OP.I32_AND,
      OP.IF, 0x40,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.SYM), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.SYM), 0,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.SYM), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.SYM), 0,
        OP.I32_EQ, OP.RETURN,
      OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.FLOAT),
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.FLOAT),
      OP.I32_AND,
      OP.IF, 0x40,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.FLOAT), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.FLOAT), 0,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.FLOAT), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.FLOAT), 0,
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
  const rtThrowErr = mk(
    '$rt_throw_err', 'runtime', undefined, [EQ], [EQ], ['(param $msg eqref)'], ['(result eqref)'], [],
    [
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
    [';; wraps message in $Err and throws native Wasm tag $shen_err']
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
  for (let i = 0; i < symbolCount; i++) {
    symSwitchBytes.push(
      OP.LOCAL_GET, 0, OP.I32_CONST, ...sleb128(i), OP.I32_EQ,
      OP.IF, 0x40, OP.GLOBAL_GET, ...uleb128(3 + i), OP.RETURN, OP.END
    );
  }
  symSwitchBytes.push(OP.GLOBAL_GET, ...uleb128(G_NIL));

  const jsStaticSym = mk('$js_static_sym', 'bridge', '$static_sym', [I32], [EQ], ['(param $idx i32)'], ['(result eqref)'], [],
    symSwitchBytes, [`;; returns canonical static $Sym global`]);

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

  return [
    rtToF64, rtFromF64, rtAdd, rtSub, rtMul, rtDiv, rtCmpI32, rtCmp, rtEq, rtEqBool, rtApply1, rtIsTrue, rtThrowErr,
    rtThrowStrId, rtVecNew, rtVecGet, rtVecSet, rtErrToStr,
    jsGetNil, jsGetBool, jsMakeStr, jsGetStr, jsMakeSym, jsGetSymId, jsMakeFloat, jsGetFloat,
    jsMakeCons, jsConsHd, jsConsTl, jsMakeVec, jsVecLen, jsVecGet, jsVecSet, jsMakeErr, jsGetErr, jsTag, jsStaticSym,
    evalTrampoline, jsMakeEvalClosure, rtVecTryGet,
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
      [0x5f, 0x02, VAL.EQREF, 0x00, VAL.EQREF, 0x00],
      [0x5e, VAL.EQREF, 0x01],
      [0x5e, VAL.EQREF, 0x01],
      [0x60, 0x02, ...refNullType(TYPE_IDX.ENV), VAL.EQREF, 0x01, VAL.EQREF],
      [0x5f, 0x02, ...refNullType(TYPE_IDX.FN1), 0x00, ...refNullType(TYPE_IDX.ENV), 0x00],
      [0x5f, 0x01, VAL.EXTERNREF, 0x00],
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

    const allRecTypes = [...coreTypes, ...extraTypes];
    const typeSecPayload = [0x01, 0x4e, ...encodeVec(allRecTypes)];

    // Import Section (id = 2)
    const importEntries = mod.imports.map((imp, i) => [
      ...encodeName(imp.module),
      ...encodeName(imp.name),
      0x00,
      ...uleb128(importTypeIdxs[i]),
    ]);
    const importSecPayload = encodeVec(importEntries);

    // Function Section (id = 3)
    const funcSecPayload = encodeVec(funcTypeIdxs.map((t) => uleb128(t)));

    // Tag Section (id = 13 / 0x0D) — must appear before Global Section (6)!
    const tagSecPayload = encodeVec([
      [0x00, ...uleb128(errTagTypeIdx)], // tag 0: $shen_err (param eqref)
      [0x00, ...uleb128(ovTagTypeIdx)],  // tag 1: $i31_overflow ()
    ]);

    // Global Section (id = 6)
    const globalEntries: number[][] = [
      [VAL.REF, ...sleb128(TYPE_IDX.NIL), 0x00, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.NIL), OP.END],
      [VAL.REF, ...sleb128(TYPE_IDX.BOOL), 0x00, OP.I32_CONST, 1, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.BOOL), OP.END],
      [VAL.REF, ...sleb128(TYPE_IDX.BOOL), 0x00, OP.I32_CONST, 0, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.BOOL), OP.END],
    ];
    for (let i = 0; i < mod.symbols.length; i++) {
      globalEntries.push([
        VAL.REF, ...sleb128(TYPE_IDX.SYM), 0x00,
        OP.I32_CONST, ...sleb128(i),
        OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.SYM),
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
    `(module ;; optLevel=${mod.optLevel}`,
    '  ;; ── WasmGC Recursive Type Group (Zero linear memory, GC-managed Shen heap) ──',
    '  (rec',
    '    (type $Nil     (struct))',
    '    (type $Bool    (struct (field i32)))',
    '    (type $Float   (struct (field f64)))',
    '    (type $Sym     (struct (field i32)))',
    '    (type $Str     (struct (field externref)))',
    '    (type $Cons    (struct (field eqref) (field eqref)))',
    '    (type $Vec     (array (mut eqref)))',
    '    (type $Env     (array (mut eqref)))',
    '    (type $Fn1     (func (param (ref null $Env) eqref) (result eqref)))',
    '    (type $Closure (struct (field (ref null $Fn1)) (field (ref null $Env))))',
    '    (type $Err     (struct (field externref)))',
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
  lines.push('  ;; ── Canonical Singletons & Interned Symbols ──');
  lines.push('  (global $g_nil   (ref $Nil)  (struct.new $Nil))');
  lines.push('  (global $g_true  (ref $Bool) (struct.new $Bool (i32.const 1)))');
  lines.push('  (global $g_false (ref $Bool) (struct.new $Bool (i32.const 0)))');
  mod.symbols.forEach((sym, i) => {
    lines.push(`  (global $sym_${i} (ref $Sym) (struct.new $Sym (i32.const ${i}))) ;; '${sym}`);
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
```

## File: src/compiler/wasmgc/runtime.ts
```typescript
/**
 * Minimal WasmGC + JS Host Interop Runtime & Hybrid eval-kl Interpreter
 *
 * Bridges both O0 (JS try/catch trap_call) and O2 (native Wasm 3.0 WebAssembly.Exception
 * using the module's exported $err_tag so host errors are caught natively by Wasm try_table).
 */

import type { L8_WasmGCArtifact } from './lower';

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
}

function getWasmExceptionCtor(): WasmExceptionConstructor | null {
  const WA = WebAssembly as unknown as { Exception?: WasmExceptionConstructor };
  return typeof WA.Exception === 'function' ? WA.Exception : null;
}

export async function instantiateWasmGC(artifact: L8_WasmGCArtifact): Promise<WasmGCInstance> {
  if (!artifact.valid) {
    throw new Error(`Cannot instantiate invalid WasmGC binary: ${artifact.validationError}`);
  }

  let exp!: BridgeExports;
  const stdout: string[] = [];
  const globals = new Map<string, WasmVal>();
  const symNameById: string[] = [...artifact.symbols];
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
    return formatValue(v);
  }

  const evalClosures: Array<(arg: WasmVal) => WasmVal> = [];
  const dynamicFns = new Map<string, { params: string[]; body: WasmVal }>();

  function makeEvalClosure(fn: (arg: WasmVal) => WasmVal): WasmVal {
    const id = evalClosures.length;
    evalClosures.push(fn);
    return exp.$make_eval_closure(id);
  }

  function applyCallable(callee: WasmVal, arg: WasmVal): WasmVal {
    return exp.apply1(callee, arg);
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

  function evalKlValue(node: WasmVal, lexEnv: Map<string, WasmVal>): WasmVal {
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
          dynamicFns.set(fnName, { params, body: list[3] });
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
          return exp.$tag(cond) === 1 ? evalKlValue(list[2], lexEnv) : evalKlValue(list[3], lexEnv);
        }
        if (op === 'cond') {
          for (let i = 1; i < list.length; i++) {
            const clause = listToArray(list[i]);
            if (clause.length >= 2) {
              const test = evalKlValue(clause[0], lexEnv);
              if (exp.$tag(test) === 1) return evalKlValue(clause[1], lexEnv);
            }
          }
          raiseShenError('cond: no matching clause');
        }
        if (op === 'let') {
          const varName = getSymName(list[1]);
          const val = evalKlValue(list[2], lexEnv);
          const next = new Map(lexEnv);
          next.set(varName, val);
          return evalKlValue(list[3], next);
        }
        if (op === 'do') {
          evalKlValue(list[1], lexEnv);
          return evalKlValue(list[2], lexEnv);
        }
        if (op === 'and') {
          const l = evalKlValue(list[1], lexEnv);
          return exp.$tag(l) === 1 ? evalKlValue(list[2], lexEnv) : exp.$get_bool(0);
        }
        if (op === 'or') {
          const l = evalKlValue(list[1], lexEnv);
          return exp.$tag(l) === 1 ? exp.$get_bool(1) : evalKlValue(list[2], lexEnv);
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
          const invokeDyn = (args: WasmVal[]): WasmVal => {
            if (args.length < dynFn.params.length) {
              return makeEvalClosure((nextArg: WasmVal) => invokeDyn([...args, nextArg]));
            }
            const nextEnv = new Map<string, WasmVal>();
            for (let i = 0; i < dynFn.params.length; i++) nextEnv.set(dynFn.params[i], args[i]);
            let res = evalKlValue(dynFn.body, nextEnv);
            for (let i = dynFn.params.length; i < args.length; i++) {
              res = applyCallable(res, args[i]);
            }
            return res;
          };
          return invokeDyn(evalArgs);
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
            let res = fn(...args.slice(0, arity));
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
          if (n < 0) raiseShenError('absvector: size must be a non-negative integer');
          return exp.$make_vec(n);
        }
        if (op === '<-address') {
          if (exp.$tag(evalArgs[0]) !== 8) raiseShenError('<-address: expected absvector');
          const idx = Math.trunc(requireNum(evalArgs[1], '<-address'));
          if (idx < 0 || idx >= exp.$vec_len(evalArgs[0])) raiseShenError('absvector index out of bounds');
          return exp.$vec_get(evalArgs[0], idx);
        }
        if (op === 'address->') {
          if (exp.$tag(evalArgs[0]) !== 8) raiseShenError('address->: expected absvector');
          const idx = Math.trunc(requireNum(evalArgs[1], 'address->'));
          if (idx < 0 || idx >= exp.$vec_len(evalArgs[0])) raiseShenError('absvector index out of bounds');
          return exp.$vec_set(evalArgs[0], idx, evalArgs[2]);
        }
        if (op === 'cn') return exp.$make_str(requireStr(evalArgs[0], 'cn') + requireStr(evalArgs[1], 'cn'));
        if (op === 'pos') {
          const s = requireStr(evalArgs[0], 'pos');
          const i = Math.trunc(requireNum(evalArgs[1], 'pos'));
          if (i < 0 || i >= s.length) raiseShenError(`pos: index ${i} out of bounds`);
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
        if (op === 'set') { globals.set(getSymName(evalArgs[0]), evalArgs[1]); return evalArgs[1]; }
        if (op === 'value') {
          const k = getSymName(evalArgs[0]);
          if (!globals.has(k)) raiseShenError(`global ${k} has no value`);
          return globals.get(k);
        }
        if (op === 'thaw') return applyCallable(evalArgs[0], exp.$get_nil());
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
        if (op === 'pr') {
          const text = exp.$tag(evalArgs[0]) === 6 ? exp.$get_str(evalArgs[0]) : formatValue(evalArgs[0]);
          stdout.push(text);
          return evalArgs[0];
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
        if (i < 0 || i >= str.length) {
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
      global_set: (sym: WasmVal, val: WasmVal) => {
        const name = getSymName(sym);
        globals.set(name, val);
        return val;
      },
      global_get: (sym: WasmVal) => {
        const name = getSymName(sym);
        if (!globals.has(name)) raiseShenError(`global variable ${name} has no value`);
        return globals.get(name);
      },
      simple_error: (msgVal: WasmVal) => {
        const msg = exp.$tag(msgVal) === 6 ? exp.$get_str(msgVal) : formatValue(msgVal);
        raiseShenError(msg);
      },
      trap_call: (thunk: WasmVal, handler: WasmVal) => {
        try {
          return exp.apply1(thunk, exp.$get_nil());
        } catch (e) {
          const { wasmErr } = extractCaughtWasmErr(e);
          return exp.apply1(handler, wasmErr);
        }
      },
      eval_kl: (expr: WasmVal) => evalKlValue(expr, new Map()),
      get_time: (mode: WasmVal) => {
        const m = exp.$tag(mode) === 5 ? getSymName(mode) : 'run';
        if (m === 'unix') return exp.$make_float(Date.now() / 1000);
        return exp.$make_float((performance.now() - startMs) / 1000);
      },
      io_op: (op: number, a: WasmVal, _b: WasmVal) => {
        if (op === 1) {
          const text = exp.$tag(a) === 6 ? exp.$get_str(a) : formatValue(a);
          stdout.push(text);
          return a;
        }
        return exp.$get_nil();
      },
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
        if (i < 0 || i >= str.length) return null;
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
        if (i < 0 || i >= str.length) return null;
        return exp.$make_float(str.charCodeAt(i));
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
        const res = exp.main();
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
      return (fn as (...a: WasmVal[]) => WasmVal)(...args);
    },
    formatValue,
    describeType,
    jsToWasm,
    getStdout: () => [...stdout],
    clearStdout: () => { stdout.length = 0; },
  };
}
```
