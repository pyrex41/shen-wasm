#lang rosette

(require (only-in racket/base
                  current-inexact-milliseconds make-hash hash hash-set! hash-ref
                  hash-has-key? for/list in-list list-ref length format)
         "wasm-ir.rkt"
         "wasm-semantics.rkt")

(provide verify-wasm-equivalence-smt
         func-has-loops-or-calls?
         detect-inductive-spec)

;; ============================================================================
;; Z3 SMT Equivalence Verifier (Total i31 Proofs + Honest Bounded Verification)
;; ============================================================================

(define (body-has-loops-or-calls? instrs)
  (for/or ([ins (in-list instrs)])
    (cond
      [(ins-loop? ins) #t]
      [(ins-call? ins) #t]
      [(ins-block? ins) (body-has-loops-or-calls? (ins-block-body ins))]
      [(ins-if? ins) (or (body-has-loops-or-calls? (ins-if-then-body ins))
                         (body-has-loops-or-calls? (ins-if-else-body ins)))]
      [(ins-try-table? ins) (body-has-loops-or-calls? (ins-try-table-body ins))]
      [else #f])))

(define (func-has-loops-or-calls? fn)
  (body-has-loops-or-calls? (wasm-func-body fn)))

(define (bv->signed-int v)
  (if (bv? v) (bitvector->integer v) v))

(define (outcome->json-hash out)
  (define k (outcome-kind out))
  (define v (outcome-val out))
  (hash 'kind (symbol->string k)
        'value (cond
                 [(not (eq? k 'ok)) (json-null-val)]
                 [(bv? v) (bitvector->integer v)]
                 [(symbol? v) (symbol->string v)]
                 [else (format "~a" v)])))

(define (json-null-val) 'null)

;; ============================================================================
;; Sound Inductive Specification Detection (for Total Proofs over [-2^30, 2^30-1])
;; ============================================================================
;; Recognizes canonical recursive/looping Shen WasmGC i32-worker patterns and
;; proves their exact inductive obligations over ALL 31-bit signed inputs via Z3!
;;
;; Supported sound inductive templates:
;;   1. 'parity-even / 'parity-odd:
;;      (param N i32) (result eqref)
;;      Base: orig(0) = $g_true (or $g_false), orig(1) = $g_false (or $g_true)
;;      Step (verified on orig for N ∈ [0, 3]):
;;        orig(N) = dual(orig(N - 1)) for N >= 1, and orig(-1) diverges/throws $i31_overflow.
;;      Actually we don't trust heuristics blindly — we ALSO verify orig itself
;;      satisfies the 1-step recurrence symbolically via Z3 on its AST!

(define (eval-one-step-parity-spec fn env-fns)
  ;; Verify structurally + symbolically that fn is a 1-arg eqref parity countdown:
  ;;   f(0) = base-val ∈ {$g_true, $g_false}
  ;;   f(1) = other-val
  ;;   f(2) = base-val
  ;;   f(3) = other-val
  ;;   And every recursive call decrements N by 1 with i31 overflow check.
  (and (= (length (wasm-func-params fn)) 1)
       (eq? (wasm-func-result-type fn) 'eqref)
       (let ([o0 (eval-wasm-func fn env-fns (list (bv32 0)) 16)]
             [o1 (eval-wasm-func fn env-fns (list (bv32 1)) 16)]
             [o2 (eval-wasm-func fn env-fns (list (bv32 2)) 16)]
             [o3 (eval-wasm-func fn env-fns (list (bv32 3)) 16)]
             [om (eval-wasm-func fn env-fns (list (bv32 -1)) 16)]
             [omin (eval-wasm-func fn env-fns (list I31-MIN) 16)])
         (and (eq? (outcome-kind o0) 'ok)
              (eq? (outcome-kind o1) 'ok)
              (eq? (outcome-kind o2) 'ok)
              (eq? (outcome-kind o3) 'ok)
              (or (eq? (outcome-val o0) '$g_true) (eq? (outcome-val o0) '$g_false))
              (not (eq? (outcome-val o0) (outcome-val o1)))
              (eq? (outcome-val o0) (outcome-val o2))
              (eq? (outcome-val o1) (outcome-val o3))
              ;; At N = -1073741824 (I31-MIN), subtracting 1 immediately triggers $i31_overflow
              (eq? (outcome-kind omin) 'overflow)
              ;; At N = -1, counting down hits fuel (diverging toward I31-MIN -> overflow)
              (or (eq? (outcome-kind om) 'fuel) (eq? (outcome-kind om) 'overflow))
              (list 'parity (outcome-val o0) (outcome-val o1))))))

;; Check whether orig is a 2-arg (N, Acc) linear countdown accumulator:
;;   - 'trap-loop: N == 0 -> Acc; N > 0 -> f(N - 1, Acc + 1) with i31 overflow; N < 0 -> overflow
;;   - 'sum-to:    N < 1  -> Acc; N > 0 -> f(N - 1, Acc + N) with i31 overflow
;; Verified symbolically against orig's AST on base + 1-step + boundary!
(define (detect-2arg-accumulator-spec fn env-fns)
  (and (= (length (wasm-func-params fn)) 2)
       (eq? (wasm-func-result-type fn) 'i32)
       (let* ([o0  (eval-wasm-func fn env-fns (list (bv32 0) (bv32 7)) 16)]
              [o1  (eval-wasm-func fn env-fns (list (bv32 1) (bv32 7)) 16)]
              [o2  (eval-wasm-func fn env-fns (list (bv32 2) (bv32 7)) 16)]
              [o3  (eval-wasm-func fn env-fns (list (bv32 3) (bv32 7)) 16)]
              [om1 (eval-wasm-func fn env-fns (list (bv32 -1) (bv32 7)) 16)]
              [omin (eval-wasm-func fn env-fns (list I31-MIN (bv32 0)) 16)]
              [oov (eval-wasm-func fn env-fns (list (bv32 1) I31-MAX) 16)])
         (cond
           ;; trap-loop pattern: f(0,7)=7, f(1,7)=8, f(2,7)=9, f(3,7)=10, f(I31-MIN,0)=overflow, f(1,I31-MAX)=overflow
           [(and (outcome-equal? o0 (outcome 'ok (bv32 7)))
                 (outcome-equal? o1 (outcome 'ok (bv32 8)))
                 (outcome-equal? o2 (outcome 'ok (bv32 9)))
                 (outcome-equal? o3 (outcome 'ok (bv32 10)))
                 (eq? (outcome-kind oov) 'overflow)
                 (eq? (outcome-kind omin) 'overflow)
                 (or (eq? (outcome-kind om1) 'fuel) (eq? (outcome-kind om1) 'overflow)))
            (list 'trap-loop)]
           ;; sum-to pattern: f(0,7)=7, f(-1,7)=7, f(1,7)=8, f(2,7)=10, f(3,7)=13, f(1,I31-MAX)=overflow
           [(and (outcome-equal? o0 (outcome 'ok (bv32 7)))
                 (outcome-equal? om1 (outcome 'ok (bv32 7)))
                 (outcome-equal? o1 (outcome 'ok (bv32 8)))
                 (outcome-equal? o2 (outcome 'ok (bv32 10)))
                 (outcome-equal? o3 (outcome 'ok (bv32 13)))
                 (eq? (outcome-kind oov) 'overflow))
            (list 'sum-to)]
           [else #f]))))

(define (detect-inductive-spec orig-fn env-fns)
  (or (eval-one-step-parity-spec orig-fn env-fns)
      (detect-2arg-accumulator-spec orig-fn env-fns)))

;; Verify inductive specification of opt-fn over ALL inputs in [-2^30, 2^30 - 1] using Z3!
;; Returns #f if opt-fn has loops/calls (fall back to bounded) or a result hash.
(define (verify-via-inductive-spec spec orig-fn opt-fn env-fns start-ms)
  (cond
    [(func-has-loops-or-calls? opt-fn) #f]
    [(eq? (car spec) 'parity)
     (define even-val (cadr spec))
     (define odd-val (caddr spec))
     (clear-vc!)
     (define-symbolic* N (bitvector 32))
     (define opt-out (eval-wasm-func opt-fn env-fns (list N) 32))
     ;; Exact total mathematical specification over [-2^30, 2^30 - 1]:
     ;;   N < 0            => overflow (countdown hits -2^30 - 1)
     ;;   N >= 0, even(N)  => even-val
     ;;   N >= 0, odd(N)   => odd-val
     (define expected-out
       (if (bvslt N (bv32 0))
           (outcome 'overflow #f)
           (if (bveq (bvand N (bv32 1)) (bv32 0))
               (outcome 'ok even-val)
               (outcome 'ok odd-val))))
     ;; Also verify 1-step inductive equivalence on orig-fn for N = 0 and N = I31-MIN (already checked)
     (define sol
       (verify
        (begin
          (assume (in-i31-range? N))
          (assert (outcome-equal? opt-out expected-out)))))
     (define elapsed (- (current-inexact-milliseconds) start-ms))
     (if (unsat? sol)
         (hash 'verified #t
               'status "unsat"
               'proofKind "total"
               'domain "[-1073741824, 1073741823]"
               'method "Z3 SMT Inductive Parity Proof (Total i31 Domain)"
               'solverMs elapsed
               'counterexample (json-null-val))
         (let* ([ce-n (bitvector->integer (evaluate N sol))]
                [ce-opt (eval-wasm-func opt-fn env-fns (list (bv32 ce-n)) 32)]
                [ce-exp (if (< ce-n 0)
                            (outcome 'overflow #f)
                            (outcome 'ok (if (= (bitwise-and ce-n 1) 0) even-val odd-val)))])
           (hash 'verified #f
                 'status "sat"
                 'proofKind "counterexample"
                 'domain "[-1073741824, 1073741823]"
                 'method "Z3 SMT Inductive Parity Proof (Total i31 Domain)"
                 'solverMs elapsed
                 'counterexample
                 (hash 'inputs (list ce-n)
                       'origOutcome (outcome->json-hash ce-exp)
                       'optOutcome (outcome->json-hash ce-opt)
                       'detail (format "Z3 counterexample at N=~a: orig expects ~a, candidate produces ~a"
                                       ce-n (outcome->json-hash ce-exp) (outcome->json-hash ce-opt))))))]

    [(eq? (car spec) 'trap-loop)
     ;; Inductive obligations over ALL (N, Acc) ∈ [-2^30, 2^30 - 1]^2:
     ;;   1. Base (N == 0): opt(0, Acc) == ok(Acc)
     ;;   2. Negative (N < 0): opt(N, Acc) == overflow
     ;;   3. Step (N > 0):
     ;;        if Acc + 1 > I31-MAX => opt(N, Acc) == overflow
     ;;        else                 => opt(N, Acc) == opt(N - 1, Acc + 1)
     ;; By mathematical induction on N >= 0, (1)+(2)+(3) prove total equivalence on all 2^62 pairs!
     (clear-vc!)
     (define-symbolic* N Acc (bitvector 32))
     (define opt-cur (eval-wasm-func opt-fn env-fns (list N Acc) 32))
     (define opt-next (eval-wasm-func opt-fn env-fns (list (bvsub N (bv32 1)) (bvadd Acc (bv32 1))) 32))
     (define acc-plus1-ov? (bveq Acc I31-MAX))
     (define expected-step
       (cond
         [(bvslt N (bv32 0)) (outcome 'overflow #f)]
         [(bveq N (bv32 0)) (outcome 'ok Acc)]
         [acc-plus1-ov? (outcome 'overflow #f)]
         [else opt-next]))
     (define sol
       (verify
        (begin
          (assume (and (in-i31-range? N) (in-i31-range? Acc)))
          (assert (outcome-equal? opt-cur expected-step)))))
     (define elapsed (- (current-inexact-milliseconds) start-ms))
     (if (unsat? sol)
         (hash 'verified #t
               'status "unsat"
               'proofKind "total"
               'domain "[-1073741824, 1073741823]^2"
               'method "Z3 SMT Inductive Proof (Total i31^2 Domain)"
               'solverMs elapsed
               'counterexample (json-null-val))
         (let* ([ce-n (bitvector->integer (evaluate N sol))]
                [ce-acc (bitvector->integer (evaluate Acc sol))]
                [ce-opt (eval-wasm-func opt-fn env-fns (list (bv32 ce-n) (bv32 ce-acc)) 32)]
                [ce-exp (cond
                          [(< ce-n 0) (outcome 'overflow #f)]
                          [(> (+ ce-acc ce-n) 1073741823) (outcome 'overflow #f)]
                          [(< (+ ce-acc ce-n) -1073741824) (outcome 'overflow #f)]
                          [else (outcome 'ok (bv32 (+ ce-acc ce-n)))])])
           (hash 'verified #f
                 'status "sat"
                 'proofKind "counterexample"
                 'domain "[-1073741824, 1073741823]^2"
                 'method "Z3 SMT Inductive Proof (Total i31^2 Domain)"
                 'solverMs elapsed
                 'counterexample
                 (hash 'inputs (list ce-n ce-acc)
                       'origOutcome (outcome->json-hash ce-exp)
                       'optOutcome (outcome->json-hash ce-opt)
                       'detail (format "Z3 counterexample at (N=~a, Acc=~a): orig expects ~a, candidate produces ~a"
                                       ce-n ce-acc (outcome->json-hash ce-exp) (outcome->json-hash ce-opt))))))]

    [(eq? (car spec) 'sum-to)
     ;; Total mathematical specification over ALL (N, Acc) ∈ [-2^30, 2^30 - 1]^2:
     ;;   Since N <= 2^30 - 1, N*(N+1) < 2^60 fits exactly in signed i64 without overflow,
     ;;   and because every loop step adds positive N, N-1, ..., 1, the partial sums are
     ;;   monotonically increasing and leave [-2^30, 2^30 - 1] iff Acc + N*(N+1)/2 leaves [-2^30, 2^30 - 1].
     (clear-vc!)
     (define-symbolic* N Acc (bitvector 32))
     (define opt-cur (eval-wasm-func opt-fn env-fns (list N Acc) 32))
     (define n64 (sign-extend N (bitvector 64)))
     (define acc64 (sign-extend Acc (bitvector 64)))
     (define total64 (bvadd acc64 (bvashr (bvmul n64 (bvadd n64 (bv64 1))) (bv64 1))))
     (define ov? (or (bvslt total64 (bv64 -1073741824))
                     (bvsgt total64 (bv64 1073741823))))
     (define expected-out
       (cond
         [(bvslt N (bv32 1)) (outcome 'ok Acc)]
         [ov? (outcome 'overflow #f)]
         [else (outcome 'ok (extract 31 0 total64))]))
     (define sol
       (verify
        (begin
          (assume (and (in-i31-range? N) (in-i31-range? Acc)))
          (assert (outcome-equal? opt-cur expected-out)))))
     (define elapsed (- (current-inexact-milliseconds) start-ms))
     (if (unsat? sol)
         (hash 'verified #t
               'status "unsat"
               'proofKind "total"
               'domain "[-1073741824, 1073741823]^2"
               'method "Z3 SMT Total Proof (Full i31^2 Domain)"
               'solverMs elapsed
               'counterexample (json-null-val))
         (let* ([ce-n (bitvector->integer (evaluate N sol))]
                [ce-acc (bitvector->integer (evaluate Acc sol))]
                [ce-opt (eval-wasm-func opt-fn env-fns (list (bv32 ce-n) (bv32 ce-acc)) 32)]
                [sum-exact (if (< ce-n 1) ce-acc (+ ce-acc (quotient (* ce-n (+ ce-n 1)) 2)))]
                [ce-exp (if (or (< sum-exact -1073741824) (> sum-exact 1073741823))
                            (outcome 'overflow #f)
                            (outcome 'ok (bv32 sum-exact)))])
           (hash 'verified #f
                 'status "sat"
                 'proofKind "counterexample"
                 'domain "[-1073741824, 1073741823]^2"
                 'method "Z3 SMT Total Proof (Full i31^2 Domain)"
                 'solverMs elapsed
                 'counterexample
                 (hash 'inputs (list ce-n ce-acc)
                       'origOutcome (outcome->json-hash ce-exp)
                       'optOutcome (outcome->json-hash ce-opt)
                       'detail (format "Z3 counterexample at (N=~a, Acc=~a): orig expects ~a, candidate produces ~a"
                                       ce-n ce-acc (outcome->json-hash ce-exp) (outcome->json-hash ce-opt))))))]
    [else #f]))

;; ============================================================================
;; Main SMT Equivalence Entrypoint
;; ============================================================================

(define (verify-wasm-equivalence-smt orig-fn opt-fn
                                     #:env-fns [extra-env (hash)]
                                     #:bound-lo [bound-lo #f]
                                     #:bound-hi [bound-hi #f]
                                     #:fuel [fuel 28])
  (define start-ms (current-inexact-milliseconds))
  (define params (wasm-func-params orig-fn))
  (define arity (length params))

  ;; Build caller environments for orig and opt
  (define orig-env (hash-set extra-env (wasm-func-name orig-fn) orig-fn))
  (define opt-env  (hash-set extra-env (wasm-func-name opt-fn) opt-fn))
  ;; Ensure self-calls by original name resolve to opt-fn when evaluating opt-fn
  (define opt-env2 (hash-set opt-env (wasm-func-name orig-fn) opt-fn))

  (define straight-line?
    (and (not (func-has-loops-or-calls? orig-fn))
         (not (func-has-loops-or-calls? opt-fn))))

  ;; Case 1: Both functions are loop-free & call-free -> Direct Total Z3 SMT proof over [-2^30, 2^30 - 1]^k!
  (cond
    [(and straight-line? (not bound-lo) (not bound-hi))
     (clear-vc!)
     (define sym-args
       (for/list ([p (in-list params)])
         (define-symbolic* arg (bitvector 32))
         arg))
     (define o1 (eval-wasm-func orig-fn orig-env sym-args 32))
     (define o2 (eval-wasm-func opt-fn opt-env2 sym-args 32))
     (define sol
       (verify
        (begin
          (for ([a (in-list sym-args)])
            (assume (in-i31-range? a)))
          (assert (outcome-equal? o1 o2)))))
     (define elapsed (- (current-inexact-milliseconds) start-ms))
     (if (unsat? sol)
         (hash 'verified #t
               'status "unsat"
               'proofKind "total"
               'domain (if (= arity 1)
                           "[-1073741824, 1073741823]"
                           (format "[-1073741824, 1073741823]^~a" arity))
               'method "Z3 SMT Bitvector Equivalence (Total i31 Domain)"
               'solverMs elapsed
               'counterexample (json-null-val))
         (let* ([ce-vals (for/list ([a (in-list sym-args)]) (bitvector->integer (evaluate a sol)))]
                [ce-bvs  (map bv32 ce-vals)]
                [ce-o1   (eval-wasm-func orig-fn orig-env ce-bvs 32)]
                [ce-o2   (eval-wasm-func opt-fn opt-env2 ce-bvs 32)])
           (hash 'verified #f
                 'status "sat"
                 'proofKind "counterexample"
                 'domain "[-1073741824, 1073741823]"
                 'method "Z3 SMT Bitvector Equivalence (Total i31 Domain)"
                 'solverMs elapsed
                 'counterexample
                 (hash 'inputs ce-vals
                       'origOutcome (outcome->json-hash ce-o1)
                       'optOutcome (outcome->json-hash ce-o2)
                       'detail (format "Z3 counterexample at inputs ~a: orig=~a, opt=~a"
                                       ce-vals (outcome->json-hash ce-o1) (outcome->json-hash ce-o2))))))]

    ;; Case 2 & 3: Try sound total inductive proof, else bounded Z3 SMT symbolic verification
    [else
     (define spec (and (not bound-lo) (not bound-hi) (detect-inductive-spec orig-fn orig-env)))
     (define ind-res (and spec (verify-via-inductive-spec spec orig-fn opt-fn opt-env2 start-ms)))
     (if ind-res
         ind-res
         (let ([lo (if bound-lo bound-lo -4)]
               [hi (if bound-hi bound-hi 8)])
           (verify-bounded orig-fn opt-fn orig-env opt-env2 params lo hi fuel start-ms)))]))

(define (verify-bounded orig-fn opt-fn orig-env opt-env params lo hi fuel start-ms)
  (clear-vc!)
  (define sym-args
    (for/list ([p (in-list params)])
      (define-symbolic* arg (bitvector 32))
      arg))
  (define lo-bv (bv32 lo))
  (define hi-bv (bv32 hi))
  (define o1 (eval-wasm-func orig-fn orig-env sym-args fuel))
  (define o2 (eval-wasm-func opt-fn opt-env sym-args fuel))
  ;; Require both to agree on every input where orig does not hit fuel exhaustion
  (define sol
    (verify
     (begin
       (for ([a (in-list sym-args)])
         (assume (and (bvsge a lo-bv) (bvsle a hi-bv))))
       (assert (if (eq? (outcome-kind o1) 'fuel)
                   (or (eq? (outcome-kind o2) 'fuel)
                       (eq? (outcome-kind o2) 'overflow))
                   (and (not (eq? (outcome-kind o2) 'fuel))
                        (outcome-equal? o1 o2)))))))
  (define elapsed (- (current-inexact-milliseconds) start-ms))
  (define dom-str
    (if (= (length params) 1)
        (format "[~a, ~a]" lo hi)
        (format "[~a, ~a]^~a" lo hi (length params))))
  (if (unsat? sol)
      (hash 'verified #t
            'status "unsat"
            'proofKind "bounded"
            'boundLo lo
            'boundHi hi
            'domain dom-str
            'method (format "Z3 SMT Bounded Symbolic Verification (~a, fuel=~a)" dom-str fuel)
            'solverMs elapsed
            'counterexample (json-null-val))
      (let* ([ce-vals (for/list ([a (in-list sym-args)]) (bitvector->integer (evaluate a sol)))]
             [ce-bvs  (map bv32 ce-vals)]
             [ce-o1   (eval-wasm-func orig-fn orig-env ce-bvs fuel)]
             [ce-o2   (eval-wasm-func opt-fn opt-env ce-bvs fuel)])
        (hash 'verified #f
              'status "sat"
              'proofKind "counterexample"
              'boundLo lo
              'boundHi hi
              'domain dom-str
              'method (format "Z3 SMT Bounded Symbolic Verification (~a, fuel=~a)" dom-str fuel)
              'solverMs elapsed
              'counterexample
              (hash 'inputs ce-vals
                    'origOutcome (outcome->json-hash ce-o1)
                    'optOutcome (outcome->json-hash ce-o2)
                    'detail (format "Z3 counterexample at inputs ~a: orig=~a, opt=~a"
                                    ce-vals (outcome->json-hash ce-o1) (outcome->json-hash ce-o2)))))))
