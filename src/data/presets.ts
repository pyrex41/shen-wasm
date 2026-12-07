/**
 * Curated KLambda / Shen Example Programs & PR #26 Benchmark Suite
 */

export interface CodePreset {
  id: string;
  title: string;
  category: string;
  description: string;
  recommendedDeepCalls?: boolean;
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
  {
    id: 'deep-nontail',
    title: 'Deep Non-Tail Recursion (25k frames)',
    category: 'Deep Calls',
    recommendedDeepCalls: true,
    description: '25,000 deep non-tail calls spilled lazily via Fuel + $UNWIND GC continuation frames without overflowing the Wasm stack.',
    source: `; 25,000-deep non-tail recursion powered by Fuel + $UNWIND continuation spilling!
; Unlike even?/odd?, neither sum-deep nor append is tail-recursive:
;   sum-deep holds (+ N ...) on the continuation stack
;   append holds (cons (hd Xs) ...) on the continuation stack
; When fuel hits 0, frames unwind into GC $Frame closures and resume via $rt_drive.

(defun sum-deep (N)
  (if (= N 0)
      0
      (+ N (sum-deep (- N 1)))))

(defun mklist (N Acc)
  (if (= N 0) Acc (mklist (- N 1) (cons N Acc))))

(defun append (Xs Ys)
  (if (= () Xs)
      Ys
      (cons (hd Xs) (append (tl Xs) Ys))))

(defun list-len (Xs Acc)
  (if (= () Xs) Acc (list-len (tl Xs) (+ Acc 1))))

(let S (sum-deep 25000)
  (let L (append (mklist 12000 ()) (mklist 8000 ()))
    (cons S (cons (list-len L 0) ()))))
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
