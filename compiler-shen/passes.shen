\\ ============================================================================
\\ passes.shen — Pure Shen 43.7 KLambda Reader & Nanopass Passes 1-6 (L0 -> L6)
\\ ============================================================================

\\ ---- List Helpers (tail-recursive, deterministic) ----

(define p.rev-append
  [] Acc -> Acc
  [X | Xs] Acc -> (p.rev-append Xs [X | Acc]))

(define p.rev
  Xs -> (p.rev-append Xs []))

(define p.map-h
  _ [] Acc -> (p.rev Acc)
  F [X | Xs] Acc -> (p.map-h F Xs [(F X) | Acc]))

(define p.map
  F Xs -> (p.map-h F Xs []))

(define p.len-h
  [] N -> N
  [_ | Xs] N -> (p.len-h Xs (+ N 1)))

(define p.len
  Xs -> (p.len-h Xs 0))

(define p.append
  A B -> (p.rev-append (p.rev A) B))

(define p.nth
  0 [X | _] -> X
  N [_ | Xs] -> (p.nth (- N 1) Xs))

(define p.take
  0 _ -> []
  N [X | Xs] -> [X | (p.take (- N 1) Xs)])

(define p.drop
  0 Xs -> Xs
  N [_ | Xs] -> (p.drop (- N 1) Xs))

(define p.mem?
  _ [] -> false
  X [X | _] -> true
  X [_ | Xs] -> (p.mem? X Xs))

(define p.assoc-get
  _ [] Def -> Def
  K [[K | V] | _] _ -> V
  K [_ | Rest] Def -> (p.assoc-get K Rest Def))

(define p.index-of-h
  _ [] _ -> -1
  X [X | _] I -> I
  X [_ | Xs] I -> (p.index-of-h X Xs (+ I 1)))

(define p.index-of
  X Xs -> (p.index-of-h X Xs 0))

\\ ---- O(N log N) Balanced String Join ----

(define kl.join-pairs
  [] -> []
  [A] -> [A]
  [A B | Rest] -> [(cn A B) | (kl.join-pairs Rest)])

(define kl.join-strs
  [] -> ""
  [A] -> A
  Xs -> (kl.join-strs (kl.join-pairs Xs)))

\\ ============================================================================
\\ Raw KLambda S-Expression Reader (preserves literal strings, no \" unescaping)
\\ ============================================================================

(define kl.byte-at
  S I -> (shen-wasm.str-scan 4 S I))

(define kl.digit?
  C -> (and (>= C 48) (<= C 57)))

(define kl.skip-ws
  S I -> (shen-wasm.str-scan 0 S I))

(define kl.read-str-loop
  S I _ -> (shen-wasm.str-scan 1 S I))

(define kl.read-sym-loop
  S I _ -> (shen-wasm.str-scan 2 S I))

(define kl.pow10-pos
  0 -> 1
  N -> (let Half (kl.pow10-pos (bb.idiv N 2))
         (let Sq (* Half Half)
           (if (= (bb.imod N 2) 1) (* Sq 10) Sq))))

(define kl.parse-exp-digits
  S I Acc HasDig? ->
    (let C (kl.byte-at S I)
      (cond
        ((kl.digit? C) (kl.parse-exp-digits S (+ I 1) (+ (* Acc 10) (- C 48)) true))
        ((and (< C 0) HasDig?) Acc)
        (true *not-num*))))

(define kl.parse-exp
  S I -> (let C (kl.byte-at S I)
           (cond
             ((= C 45) (let E (kl.parse-exp-digits S (+ I 1) 0 false)
                         (if (= E *not-num*) *not-num* (- 0 E))))
             ((= C 43) (kl.parse-exp-digits S (+ I 1) 0 false))
             (true (kl.parse-exp-digits S I 0 false)))))

(define kl.parse-frac
  S I IntVal FracNum FracDen HasDig? ->
    (let C (kl.byte-at S I)
      (cond
        ((kl.digit? C)
          (kl.parse-frac S (+ I 1) IntVal (+ (* FracNum 10) (- C 48)) (* FracDen 10) true))
        ((and (or (= C 101) (= C 69)) HasDig?)
          (let E (kl.parse-exp S (+ I 1))
            (if (= E *not-num*)
                *not-num*
                (let Base (+ IntVal (/ FracNum FracDen))
                  (if (>= E 0)
                      (* Base (kl.pow10-pos E))
                      (/ Base (kl.pow10-pos (- 0 E))))))))
        ((and (< C 0) HasDig?)
          (+ IntVal (/ FracNum FracDen)))
        (true *not-num*))))

(define kl.parse-int
  S I Acc HasDig? ->
    (let C (kl.byte-at S I)
      (cond
        ((kl.digit? C)
          (kl.parse-int S (+ I 1) (+ (* Acc 10) (- C 48)) true))
        ((= C 46)
          (kl.parse-frac S (+ I 1) Acc 0 1 HasDig?))
        ((and (or (= C 101) (= C 69)) HasDig?)
          (let E (kl.parse-exp S (+ I 1))
            (if (= E *not-num*)
                *not-num*
                (if (>= E 0)
                    (* Acc (kl.pow10-pos E))
                    (/ Acc (kl.pow10-pos (- 0 E)))))))
        ((and (< C 0) HasDig?) Acc)
        (true *not-num*))))

(define kl.try-parse-num
  S -> (let C (kl.byte-at S 0)
         (cond
           ((< C 0) *not-num*)
           ((= C 45) (let V (kl.parse-int S 1 0 false)
                       (if (= V *not-num*) *not-num* (- 0 V))))
           ((= C 43) (kl.parse-int S 1 0 false))
           ((or (kl.digit? C) (= C 46)) (kl.parse-int S 0 0 false))
           (true *not-num*))))

(define kl.parse-atom
  Tok -> (cond
           ((= Tok "true") true)
           ((= Tok "false") false)
           (true (let N (kl.try-parse-num Tok)
                   (if (= N *not-num*) (intern Tok) N)))))

(define kl.read-list
  S I Acc -> (let J (kl.skip-ws S I)
               (let C (kl.byte-at S J)
                 (cond
                   ((< C 0) (simple-error "KLambda reader: unterminated list"))
                   ((= C 41) [(p.rev Acc) (+ J 1)])
                   (true (let Res (kl.read-one S J)
                           (kl.read-list S (hd (tl Res)) [(hd Res) | Acc])))))))

(define kl.read-one
  S I -> (let J (kl.skip-ws S I)
           (let C (kl.byte-at S J)
             (cond
               ((< C 0) [*eof* J])
               ((= C 40) (kl.read-list S (+ J 1) []))
               ((= C 41) (simple-error "KLambda reader: unexpected ')'"))
               ((= C 34) (kl.read-str-loop S (+ J 1) []))
               (true (let Res (kl.read-sym-loop S J [])
                       [(kl.parse-atom (hd Res)) (hd (tl Res))]))))))

(define kl.read-all-loop
  S I Acc -> (let J (kl.skip-ws S I)
               (let C (kl.byte-at S J)
                 (if (< C 0)
                     (p.rev Acc)
                     (let Res (kl.read-one S J)
                       (kl.read-all-loop S (hd (tl Res)) [(hd Res) | Acc]))))))

(define kl.read-all-str
  S -> (kl.read-all-loop S 0 []))

\\ ============================================================================
\\ Primitive Arities & Properties (matches src/compiler/nanopass/ir.ts)
\\ ============================================================================

(define p.prim-arity
  + -> 2
  - -> 2
  * -> 2
  / -> 2
  = -> 2
  < -> 2
  > -> 2
  <= -> 2
  >= -> 2
  cons -> 2
  hd -> 1
  tl -> 1
  cons? -> 1
  absvector -> 1
  <-address -> 2
  address-> -> 3
  absvector? -> 1
  number? -> 1
  string? -> 1
  str -> 1
  cn -> 2
  pos -> 2
  tlstr -> 1
  string->n -> 1
  n->string -> 1
  intern -> 1
  set -> 2
  value -> 1
  thaw -> 1
  eval-kl -> 1
  simple-error -> 1
  error-to-string -> 1
  get-time -> 1
  pr -> 2
  write-string -> 2
  write-byte -> 2
  read-byte -> 1
  open -> 2
  close -> 1
  not -> 1
  integer? -> 1
  empty? -> 1
  symbol? -> 1
  hash -> 2
  shen-wasm.str-scan -> 3
  _ -> -1)

\\ Core primitives that bypass sys.kl defuns for zero-crossing inline lowering
(define p.builtin-inline-prim?
  hash -> true
  integer? -> true
  not -> true
  empty? -> true
  symbol? -> true
  _ -> false)

\\ Total non-throwing pure primitives safe for dead-let elimination
(define p.pure-prim?
  = -> true
  cons -> true
  cons? -> true
  absvector? -> true
  number? -> true
  string? -> true
  integer? -> true
  empty? -> true
  symbol? -> true
  _ -> false)

(define p.fusable-bool-prim?
  = -> true
  < -> true
  > -> true
  <= -> true
  >= -> true
  cons? -> true
  absvector? -> true
  number? -> true
  string? -> true
  not -> true
  integer? -> true
  empty? -> true
  symbol? -> true
  _ -> false)

(define p.special-form?
  if -> true
  cond -> true
  and -> true
  or -> true
  let -> true
  do -> true
  lambda -> true
  freeze -> true
  trap-error -> true
  type -> true
  defun -> true
  _ -> false)

\\ ============================================================================
\\ PASS 1: Desugar Surface KLambda Forms (L0 -> L1)
\\ ============================================================================

(define p1.desugar-cond
  [] -> [app [sym simple-error] [[str "cond: no matching clause"]]]
  [[true Body] | _] -> (p1.desugar Body)
  [[Test Body] | Rest] -> [if (p1.desugar Test) (p1.desugar Body) (p1.desugar-cond Rest)])

(define p1.desugar-do
  [] -> [nil]
  [E] -> (p1.desugar E)
  [E | Rest] -> [let $do_tmp (p1.desugar E) (p1.desugar-do Rest)])

(define p1.desugar-list
  [] -> []
  [X | Xs] -> [(p1.desugar X) | (p1.desugar-list Xs)])

(define p1.desugar
  [] -> [nil]
  true -> [bool true]
  false -> [bool false]
  X -> [num X] where (number? X)
  X -> [str X] where (string? X)
  X -> [sym X] where (not (cons? X))
  [if C T E] -> [if (p1.desugar C) (p1.desugar T) (p1.desugar E)]
  [cond | Clauses] -> (p1.desugar-cond Clauses)
  [and A B] -> [if (p1.desugar A) (p1.desugar B) [bool false]]
  [or A B] -> [if (p1.desugar A) [bool true] (p1.desugar B)]
  [let X Init Body] -> [let X (p1.desugar Init) (p1.desugar Body)]
  [do | Exprs] -> (p1.desugar-do Exprs)
  [lambda X Body] -> [lam X (p1.desugar Body)]
  [freeze Body] -> [lam $_thunk (p1.desugar Body)]
  [thaw [freeze Body]] -> (p1.desugar Body)
  [[lambda X Body] Arg] -> [let X (p1.desugar Arg) (p1.desugar Body)]
  [trap-error Body Handler] -> [trap (p1.desugar Body) (p1.desugar Handler)]
  [type Expr _] -> (p1.desugar Expr)
  [Fn | Args] -> [app (p1.desugar Fn) (p1.desugar-list Args)])

(define p1.split-forms-h
  [] Defs Exprs -> [(p.rev Defs) (p.rev Exprs)]
  [[defun Name Params Body] | Rest] Defs Exprs ->
    (p1.split-forms-h Rest [[defun Name Params (p1.desugar Body)] | Defs] Exprs)
  [Form | Rest] Defs Exprs ->
    (p1.split-forms-h Rest Defs [(p1.desugar Form) | Exprs]))

(define p1.seq-exprs
  [] -> [nil]
  [E] -> E
  [E | Rest] -> [let $seq_tmp E (p1.seq-exprs Rest)])

(define p1.dedup-defuns-h
  [] _ Acc -> Acc
  [[defun Name Params Body] | Rest] Seen Acc ->
    (if (d.has? Seen Name)
        (p1.dedup-defuns-h Rest Seen Acc)
        (do (shen.dict-> Seen Name true)
            (p1.dedup-defuns-h Rest Seen [[defun Name Params Body] | Acc]))))

(define p1.dedup-defuns
  Defs -> (p1.dedup-defuns-h (p.rev Defs) (shen.dict 1024) []))

(define p1.run
  Forms -> (let Pair (p1.split-forms-h Forms [] [])
             [(p1.dedup-defuns (hd Pair)) (p1.seq-exprs (hd (tl Pair)))]))

\\ ============================================================================
\\ PASS 2: Scope, Arity, Auto-Currying & External Function Discovery (L1 -> L2)
\\ ============================================================================

(define p2.register-defuns
  [] _ -> true
  [[defun Name Params _] | Rest] D ->
    (do (shen.dict-> D Name (p.len Params))
        (p2.register-defuns Rest D)))

(define p2.make-currier-params
  0 Acc -> Acc
  N Acc -> (p2.make-currier-params (- N 1) [(intern (cn "$p" (str N))) | Acc]))

(define p2.make-currier-body
  prim Name Params -> [prim-call Name (p.map (/. P [var P]) Params)]
  defun Name Params -> [direct-call Name (p.map (/. P [var P]) Params)])

(define p2.wrap-lams
  [] Body -> Body
  [P | Rest] Body -> [lam P (p2.wrap-lams Rest Body)])

(define p2.get-or-make-currier
  Kind Name Arity State ->
    (let CurDict (<-address State 1)
      (let CurVec (<-address State 2)
        (let Key (cn (str Kind) (cn ":" (str Name)))
          (let Existing (d.get CurDict Key *none*)
            (if (not (= Existing *none*))
                Existing
                (let CName (intern (cn "$curry_" (cn (str Kind) (cn "_" (str Name)))))
                  (let Params (p2.make-currier-params Arity [])
                    (let Body (p2.wrap-lams Params (p2.make-currier-body Kind Name Params))
                      (let Def [defun CName [] Body]
                        (do (shen.dict-> CurDict Key CName)
                            (vb.push CurVec Def)
                            CName)))))))))))

(define p2.apply-chain
  Fn [] -> Fn
  Fn [A | Rest] -> (p2.apply-chain [closure-call Fn A] Rest))

(define p2.record-external
  Name Arity State ->
    (let ExtTbl (<-address State 3)
      (let ExtAr (<-address State 4)
        (let _ (tbl.intern ExtTbl Name)
          (if (not (d.has? ExtAr Name))
              (shen.dict-> ExtAr Name Arity)
              true)))))

(define p2.force-inline-prim?
  Name CurFn ->
    (and (p.builtin-inline-prim? Name)
         (not (and (= Name symbol?)
                   (or (= CurFn string->symbol) (= CurFn symbol?))))))

(define p2.resolve-expr
  [nil] _ _ -> [nil]
  [bool B] _ _ -> [bool B]
  [num N] _ _ -> [num N]
  [str S] _ _ -> [str S]
  [sym S] Env _ -> (if (p.mem? S Env) [var S] [sym-lit S])
  [if C T E] Env St ->
    [if (p2.resolve-expr C Env St)
        (p2.resolve-expr T Env St)
        (p2.resolve-expr E Env St)]
  [let X Init Body] Env St ->
    [let X (p2.resolve-expr Init Env St) (p2.resolve-expr Body [X | Env] St)]
  [lam X Body] Env St ->
    [lam X (p2.resolve-expr Body [X | Env] St)]
  [trap Body Handler] Env St ->
    [trap (p2.resolve-expr Body Env St) (p2.resolve-expr Handler Env St)]
  [app [sym Name] Args] Env St ->
    (let RArgs (p2.resolve-list Args Env St)
      (let NArgs (p.len RArgs)
        (let DefAr (<-address St 0)
          (let CurFn (<-address St 5)
            (cond
              ((p.mem? Name Env)
                (if (= NArgs 0)
                    [closure-call [var Name] [nil]]
                    (p2.apply-chain [var Name] RArgs)))
              ((and (p2.force-inline-prim? Name CurFn) (= NArgs (p.prim-arity Name)))
                [prim-call Name RArgs])
              ((>= (d.get DefAr Name -1) 0)
                (let Ar (d.get DefAr Name -1)
                  (cond
                    ((= NArgs Ar) (p2.mk-direct-call Name RArgs))
                    ((and (= Ar 0) (> NArgs 0))
                      (p2.apply-chain [direct-call Name []] RArgs))
                    ((< NArgs Ar)
                      (let CName (p2.get-or-make-currier defun Name Ar St)
                        (p2.apply-chain [direct-call CName []] RArgs)))
                    (true
                      (let HeadArgs (p.take Ar RArgs)
                        (let TailArgs (p.drop Ar RArgs)
                          (p2.apply-chain [direct-call Name HeadArgs] TailArgs)))))))
              ((>= (p.prim-arity Name) 0)
                (let Ar (p.prim-arity Name)
                  (cond
                    ((= NArgs Ar) [prim-call Name RArgs])
                    ((< NArgs Ar)
                      (let CName (p2.get-or-make-currier prim Name Ar St)
                        (p2.apply-chain [direct-call CName []] RArgs)))
                    (true
                      (let HeadArgs (p.take Ar RArgs)
                        (let TailArgs (p.drop Ar RArgs)
                          (p2.apply-chain [prim-call Name HeadArgs] TailArgs)))))))
              (true
                (do (p2.record-external Name NArgs St)
                    [direct-call Name RArgs])))))))
  [app Fn Args] Env St ->
    (let Spine (p2.match-fn-spine [app Fn Args] Env [])
      (if (not (= Spine *none*))
          (let Target (hd Spine)
               RawArgs (tl Spine)
               NArgs (p.len RawArgs)
               Ar (d.get (<-address St 0) Target -1)
            (if (and (>= NArgs 1) (= Ar NArgs))
                (p2.mk-direct-call Target (p2.resolve-list RawArgs Env St))
                (let RFn (p2.resolve-expr Fn Env St)
                     RArgs (p2.resolve-list Args Env St)
                  (if (= RArgs [])
                      [closure-call RFn [nil]]
                      (p2.apply-chain RFn RArgs)))))
          (let RFn (p2.resolve-expr Fn Env St)
               RArgs (p2.resolve-list Args Env St)
            (if (= RArgs [])
                [closure-call RFn [nil]]
                (p2.apply-chain RFn RArgs))))))

(define p2.match-fn-spine
  [app [app [sym fn] [[sym Target]]] Args] Env Acc ->
    (if (or (p.mem? fn Env) (p.mem? Target Env))
        *none*
        [Target | (p.append Args Acc)])
  [app Inner Args] Env Acc ->
    (p2.match-fn-spine Inner Env (p.append Args Acc))
  _ _ _ -> *none*)

(define p2.fresh
  St Prefix ->
    (let N (+ (<-address St 6) 1)
      (do (address-> St 6 N)
          (intern (cn Prefix (str N))))))

(define p2.ensure-ext
  Name Ar St ->
    (if (< (d.get (<-address St 0) Name -1) 0)
        (p2.record-external Name Ar St)
        true))

(define p2.known-atom-lit?
  [num _] -> true
  [str _] -> true
  [bool _] -> true
  [nil] -> true
  [sym-lit _] -> true
  _ -> false)

(define p2.known-non-pvar?
  [num _] -> true
  [str _] -> true
  [bool _] -> true
  [nil] -> true
  [sym-lit _] -> true
  [prim-call cons [ _ _ ]] -> true
  _ -> false)

(define p2.atomic-l2?
  [var _] -> true
  E -> (p2.known-atom-lit? E))

(define p2.pure-expr?
  [var _] -> true
  [num _] -> true
  [str _] -> true
  [bool _] -> true
  [nil] -> true
  [sym-lit _] -> true
  [lam _ _] -> true
  [prim-call cons [A B]] -> (and (p2.pure-expr? A) (p2.pure-expr? B))
  _ -> false)

(define p2.occurs-list?
  [] _ -> false
  [E | Rest] Name -> (or (p2.occurs-var? E Name) (p2.occurs-list? Rest Name)))

(define p2.occurs-var?
  [var X] Name -> (= X Name)
  [if C T E] Name -> (or (p2.occurs-var? C Name)
                         (or (p2.occurs-var? T Name) (p2.occurs-var? E Name)))
  [let X Init Body] Name -> (or (p2.occurs-var? Init Name)
                                (if (= X Name) false (p2.occurs-var? Body Name)))
  [lam X Body] Name -> (if (= X Name) false (p2.occurs-var? Body Name))
  [trap Body H] Name -> (or (p2.occurs-var? Body Name) (p2.occurs-var? H Name))
  [prim-call _ Args] Name -> (p2.occurs-list? Args Name)
  [direct-call _ Args] Name -> (p2.occurs-list? Args Name)
  [closure-call F A] Name -> (or (p2.occurs-var? F Name) (p2.occurs-var? A Name))
  _ _ -> false)

(define p2.is-freeze-lam?
  [lam P Body] -> (not (p2.occurs-var? Body P))
  _ -> false)

(define p2.make-thaw
  [lam P Body] -> Body where (not (p2.occurs-var? Body P))
  K -> [prim-call thaw [K]])

(define p2.spec-list
  [] _ -> []
  [E | Rest] St -> [(p2.spec-prolog E St) | (p2.spec-list Rest St)])

(define p2.spec-lzy-atom
  Lit Other P K St ->
    (do (p2.ensure-ext shen.pvar? 1 St)
        (p2.ensure-ext shen.bind! 4 St)
        (let OtherVar (if (p2.atomic-l2? Other) *none* (p2.fresh St "$u_val"))
             PVar (if (p2.atomic-l2? P) *none* (p2.fresh St "$u_p"))
             KVar (if (or (p2.atomic-l2? K) (p2.is-freeze-lam? K)) *none* (p2.fresh St "$u_k"))
             OtherRef (if (= OtherVar *none*) Other [var OtherVar])
             PRef (if (= PVar *none*) P [var PVar])
             KRef (if (= KVar *none*) K [var KVar])
             R0 [if [prim-call = [Lit OtherRef]]
                    (p2.make-thaw KRef)
                    [if [direct-call shen.pvar? [OtherRef]]
                        [direct-call shen.bind! [OtherRef Lit PRef KRef]]
                        [bool false]]]
             R1 (if (= KVar *none*) R0 [let KVar K R0])
             R2 (if (= PVar *none*) R1 [let PVar P R1])
          (if (= OtherVar *none*) R2 [let OtherVar Other R2]))))

(define p2.spec-prolog
  [if C T E] St -> [if (p2.spec-prolog C St) (p2.spec-prolog T St) (p2.spec-prolog E St)]
  [let X Init Body] St -> [let X (p2.spec-prolog Init St) (p2.spec-prolog Body St)]
  [lam X Body] St -> [lam X (p2.spec-prolog Body St)]
  [trap B H] St -> [trap (p2.spec-prolog B St) (p2.spec-prolog H St)]
  [closure-call F A] St -> [closure-call (p2.spec-prolog F St) (p2.spec-prolog A St)]
  [prim-call thaw [K]] St ->
    (let SK (p2.spec-prolog K St)
      (p2.make-thaw SK))
  [prim-call Name Args] St -> [prim-call Name (p2.spec-list Args St)]
  [direct-call shen.lazyderef [X P]] St ->
    (let SX (p2.spec-prolog X St)
         SP (p2.spec-prolog P St)
      (if (and (p2.known-non-pvar? SX) (p2.pure-expr? SP))
          SX
          [direct-call shen.lazyderef [SX SP]]))
  [direct-call shen.lzy= [X Y P K]] St ->
    (let SX (p2.spec-prolog X St)
         SY (p2.spec-prolog Y St)
         SP (p2.spec-prolog P St)
         SK (p2.spec-prolog K St)
      (cond
        ((and (p2.known-atom-lit? SX) (and (p2.known-atom-lit? SY) (p2.pure-expr? SP)))
          (if (= SX SY) (p2.make-thaw SK) [bool false]))
        ((p2.known-atom-lit? SX) (p2.spec-lzy-atom SX SY SP SK St))
        ((p2.known-atom-lit? SY) (p2.spec-lzy-atom SY SX SP SK St))
        ((and (= (hd SX) prim-call)
              (and (= (hd (tl SX)) cons)
                   (and (= (hd SY) prim-call) (= (hd (tl SY)) cons))))
          (let H1 (hd (hd (tl (tl SX))))
               T1 (hd (tl (hd (tl (tl SX)))))
               H2 (hd (hd (tl (tl SY))))
               T2 (hd (tl (hd (tl (tl SY)))))
               PVar (if (p2.atomic-l2? SP) *none* (p2.fresh St "$u_p"))
               PRef (if (= PVar *none*) SP [var PVar])
               FParam (p2.fresh St "$_frz")
            (do (p2.ensure-ext shen.lazyderef 2 St)
                (let InnerFrz [lam FParam
                                [direct-call shen.lzy=
                                  [[direct-call shen.lazyderef [T1 PRef]]
                                   [direct-call shen.lazyderef [T2 PRef]]
                                   PRef
                                   SK]]]
                     Unrolled (p2.spec-prolog
                                [direct-call shen.lzy=
                                  [[direct-call shen.lazyderef [H1 PRef]]
                                   [direct-call shen.lazyderef [H2 PRef]]
                                   PRef
                                   InnerFrz]]
                                St)
                  (if (= PVar *none*) Unrolled [let PVar SP Unrolled])))))
        (true [direct-call shen.lzy= [SX SY SP SK]])))
  [direct-call Name Args] St -> [direct-call Name (p2.spec-list Args St)]
  E _ -> E)

(define p2.mk-direct-call
  shen.lazyderef [X P] -> X where (and (p2.known-non-pvar? X) (p2.pure-expr? P))
  Name Args -> [direct-call Name Args])

(define p2.resolve-list
  [] _ _ -> []
  [E | Rest] Env St -> [(p2.resolve-expr E Env St) | (p2.resolve-list Rest Env St)])

(define p2.resolve-defuns
  [] _ Acc -> (p.rev Acc)
  [[defun Name Params Body] | Rest] St Acc ->
    (do (address-> St 5 Name)
        (let ResBody (p2.spec-prolog (p2.resolve-expr Body Params St) St)
          (p2.resolve-defuns Rest St
            [[defun Name Params ResBody] | Acc]))))

(define p2.ext-pairs-h
  [] _ Acc -> (p.rev Acc)
  [Name | Rest] ExtAr Acc ->
    (p2.ext-pairs-h Rest ExtAr [[Name | (d.get ExtAr Name 0)] | Acc]))

(define p2.run
  L1Prog ->
    (let Defs (hd L1Prog)
         MainExpr (hd (tl L1Prog))
         DefAr (shen.dict 1024)
         St (absvector 7)
      (do (p2.register-defuns Defs DefAr)
          (address-> St 0 DefAr)
          (address-> St 1 (shen.dict 128))
          (address-> St 2 (vb.new 32))
          (address-> St 3 (tbl.new 64))
          (address-> St 4 (shen.dict 64))
          (address-> St 5 *none*)
          (address-> St 6 0)
          (let ResDefs (p2.resolve-defuns Defs St [])
            (do (address-> St 5 *none*)
                (let ResMain (p2.spec-prolog (p2.resolve-expr MainExpr [] St) St)
                     Curriers (vb.to-list (<-address St 2))
                     AllDefs (p.append ResDefs Curriers)
                     ExtNames (tbl.items (<-address St 3))
                     ExtPairs (p2.ext-pairs-h ExtNames (<-address St 4) [])
                  [AllDefs ResMain ExtPairs]))))))

\\ ============================================================================
\\ PASS 2b: Prolog & Closure Normalization on L2 (#10-#13)
\\ ============================================================================

(define p2.pn-fresh
  St Prefix ->
    (let N (+ (<-address St 0) 1)
      (do (address-> St 0 N)
          (intern (cn Prefix (str N))))))

(define p2.shallow-pred?
  cons? -> true
  number? -> true
  string? -> true
  absvector? -> true
  empty? -> true
  atom? -> true
  symbol? -> true
  boolean? -> true
  tuple? -> true
  _ -> false)

(define p2.all-simple?
  [] -> true
  [E | Rest] -> (and (p2.simple-test? E) (p2.all-simple? Rest)))

(define p2.simple-test?
  [prim-call = Args] -> (p2.all-simple? Args)
  [prim-call cons? Args] -> (p2.all-simple? Args)
  [prim-call absvector? Args] -> (p2.all-simple? Args)
  [prim-call number? Args] -> (p2.all-simple? Args)
  [prim-call string? Args] -> (p2.all-simple? Args)
  [prim-call <-address Args] -> (p2.all-simple? Args)
  [direct-call shen.pvar? Args] -> (p2.all-simple? Args)
  [let _ Init Body] -> (and (p2.simple-test? Init) (p2.simple-test? Body))
  E -> (p2.atomic-l2? E))

(define p2.all-atomic?
  [] -> true
  [E | Rest] -> (and (p2.atomic-l2? E) (p2.all-atomic? Rest)))

(define p2.collect-newpv-chain
  [let W [direct-call shen.newpv [[var B2]]] [direct-call shen.gc [[var B3] Inner]]] B Seen Vars ->
    (if (and (= B2 B) (and (= B3 B) (not (p.mem? W Seen))))
        (p2.collect-newpv-chain Inner B [W | Seen] [W | Vars])
        [(p.rev Vars) [let W [direct-call shen.newpv [[var B2]]] [direct-call shen.gc [[var B3] Inner]]]])
  Expr _ _ Vars -> [(p.rev Vars) Expr])

(define p2.wrap-pvars
  [] _ _ _ Acc -> Acc
  [W | Rest] K BRef T0Ref Acc ->
    (let IdxE (if (= K 0) T0Ref [prim-call + [T0Ref [num K]]])
         MkPv [prim-call address->
                [[prim-call address->
                   [[prim-call absvector [[num 2]]] [num 0] [sym-lit shen.pvar]]]
                 [num 1]
                 IdxE]]
      [let W MkPv (p2.wrap-pvars Rest (+ K 1) BRef T0Ref Acc)]))

(define p2.wrap-init-nulls
  K Count _ _ _ Acc -> Acc where (>= K Count)
  K Count BRef T0Ref St Acc ->
    (let IdxE (if (= K 0) T0Ref [prim-call + [T0Ref [num K]]])
      [let (p2.pn-fresh St "$pv_nil")
           [prim-call address-> [BRef IdxE [sym-lit shen.-null-]]]
           (p2.wrap-init-nulls (+ K 1) Count BRef T0Ref St Acc)]))

(define p2.norm-list
  [] _ -> []
  [E | Rest] St -> [(p2.norm-expr E St) | (p2.norm-list Rest St)])

(define p2.norm-expr
  [if C T E] St -> [if (p2.norm-expr C St) (p2.norm-expr T St) (p2.norm-expr E St)]
  [lam P Body] St -> [lam P (p2.norm-expr Body St)]
  [trap B H] St -> [trap (p2.norm-expr B St) (p2.norm-expr H St)]
  [closure-call F A] St -> [closure-call (p2.norm-expr F St) (p2.norm-expr A St)]
  [let W0 [direct-call shen.newpv [[var B]]] [direct-call shen.gc [[var B2] Inner]]] St ->
    (let Pair (if (and (= B B2) (not (= W0 B)))
                  (p2.collect-newpv-chain Inner B [W0 B] [W0])
                  [[W0] Inner])
         Vars (hd Pair)
         Rem (hd (tl Pair))
         Count (p.len Vars)
      (if (>= Count 2)
          (let T0 (p2.pn-fresh St "$pv_t0")
               ResV (p2.pn-fresh St "$pv_res")
               NormInner (p2.norm-expr Rem St)
               BRef [var B]
               T0Ref [var T0]
               A0 [let ResV NormInner
                    [if [prim-call = [[var ResV] [bool false]]]
                        [let (p2.pn-fresh St "$pv_gc")
                             [prim-call address->
                               [BRef [num 1]
                                 [prim-call - [[prim-call <-address [BRef [num 1]]] [num Count]]]]]
                             [var ResV]]
                        [var ResV]]]
               A1 (p2.wrap-pvars Vars 0 BRef T0Ref A0)
               A2 [let (p2.pn-fresh St "$pv_adv")
                       [prim-call address-> [BRef [num 1] [prim-call + [T0Ref [num Count]]]]]
                       A1]
               A3 (p2.wrap-init-nulls 0 Count BRef T0Ref St A2)
            [let T0 [prim-call <-address [BRef [num 1]]] A3])
          [let W0 [direct-call shen.newpv [[var B]]]
               [direct-call shen.gc [[var B2] (p2.norm-expr Inner St)]]]))
  [let X Init Body] St ->
    (let NInit (p2.norm-expr Init St)
         NBody (p2.norm-expr Body St)
      (if (and (= (hd NInit) lam)
               (and (= (hd NBody) if)
                    (not (p2.occurs-var? (hd (tl NBody)) X))))
          (let Test (hd (tl NBody))
               Conseq (hd (tl (tl NBody)))
               Alt (hd (tl (tl (tl NBody))))
               InC (p2.occurs-var? Conseq X)
               InA (p2.occurs-var? Alt X)
            (cond
              ((and InC (not InA))
                [if Test [let X NInit Conseq] Alt])
              ((and (not InC) InA)
                [if Test Conseq [let X NInit Alt]])
              ((and (= (hd Alt) if)
                    (and (= (hd (tl (tl (tl Alt)))) [bool false])
                         (and (p2.simple-test? Test)
                              (and (p2.simple-test? (hd (tl Alt)))
                                   (not (p2.occurs-var? (hd (tl Alt)) X))))))
                [if [if Test [bool true] (hd (tl Alt))]
                    [let X NInit [if Test Conseq (hd (tl (tl Alt)))]]
                    [bool false]])
              (true [let X NInit NBody])))
          [let X NInit NBody]))
  [prim-call = Args] St ->
    (let NArgs (p2.norm-list Args St)
      (if (= (p.len NArgs) 2)
          (let A0 (hd NArgs)
               A1 (hd (tl NArgs))
            (if (and (= (hd A0) direct-call)
                     (and (= (hd (tl A0)) shen.deref)
                          (and (= (hd A1) direct-call)
                               (and (= (hd (tl A1)) shen.deref)
                                    (let D0 (hd (tl (tl A0)))
                                         D1 (hd (tl (tl A1)))
                                      (and (= (p.len D0) 2)
                                           (and (= (p.len D1) 2)
                                                (and (= (hd (hd (tl D0))) var)
                                                     (and (= (hd (tl D0)) (hd (tl D1)))
                                                          (p2.atomic-l2? (hd D1)))))))))))
                (let D0 (hd (tl (tl A0)))
                     D1 (hd (tl (tl A1)))
                  (do (address-> St 1 true)
                      [direct-call shen-wasm.deref= [(hd D0) (hd D1) (hd (tl D0))]]))
                [prim-call = NArgs]))
          [prim-call = NArgs]))
  [prim-call Name Args] St ->
    (let NArgs (p2.norm-list Args St)
      (if (and (p2.shallow-pred? Name)
               (and (= (p.len NArgs) 1)
                    (let A0 (hd NArgs)
                      (and (= (hd A0) direct-call)
                           (and (= (hd (tl A0)) shen.deref)
                                (= (p.len (hd (tl (tl A0)))) 2))))))
          [prim-call Name [[direct-call shen.lazyderef (hd (tl (tl (hd NArgs))))]]]
          [prim-call Name NArgs]))
  [direct-call shen.bind! [A0 A1 A2 A3]] St ->
    (let NA0 (p2.norm-expr A0 St)
         NA1 (p2.norm-expr A1 St)
         NA2 (p2.norm-expr A2 St)
         NA3 (p2.norm-expr A3 St)
      (if (= (hd NA3) lam)
          (let P (hd (tl NA3))
               CBody (hd (tl (tl NA3)))
               VVar (p2.pn-fresh St "$b_var")
               VVal (p2.pn-fresh St "$b_val")
               VB (p2.pn-fresh St "$b_vec")
               VRes (p2.pn-fresh St "$b_res")
               ContE (if (p2.occurs-var? CBody P) [let P [nil] CBody] CBody)
            [let VVar NA0
              [let VVal NA1
                [let VB NA2
                  [let (p2.pn-fresh St "$b_set")
                       [prim-call address-> [[var VB] [prim-call <-address [[var VVar] [num 1]]] [var VVal]]]
                       [let VRes ContE
                         [if [prim-call = [[var VRes] [bool false]]]
                             [let (p2.pn-fresh St "$b_unw")
                                  [prim-call address->
                                    [[var VB] [prim-call <-address [[var VVar] [num 1]]] [sym-lit shen.-null-]]]
                                  [var VRes]]
                             [var VRes]]]]]]])
          [direct-call shen.bind! [NA0 NA1 NA2 NA3]]))
  [direct-call shen.cut [A0 A1 A2 A3]] St ->
    (let NA0 (p2.norm-expr A0 St)
         NA1 (p2.norm-expr A1 St)
         NA2 (p2.norm-expr A2 St)
         NA3 (p2.norm-expr A3 St)
      (if (and (p2.atomic-l2? NA0)
               (and (p2.atomic-l2? NA1)
                    (and (p2.atomic-l2? NA2)
                         (and (= (hd NA3) lam)
                              (let B (hd (tl (tl NA3)))
                                (and (= (hd B) direct-call)
                                     (and (= (hd (tl B)) when)
                                          (let WArgs (hd (tl (tl B)))
                                            (and (= (p.len WArgs) 5)
                                                 (and (= (hd WArgs) [bool false])
                                                      (p2.all-atomic? WArgs)))))))))))
          [if [prim-call <-address [NA1 [num 1]]]
              [direct-call shen.lock [NA2 NA1]]
              [bool false]]
          [direct-call shen.cut [NA0 NA1 NA2 NA3]]))
  [direct-call Name Args] St ->
    (let NArgs (p2.norm-list Args St)
      (if (and (p2.shallow-pred? Name)
               (and (= (p.len NArgs) 1)
                    (let A0 (hd NArgs)
                      (and (= (hd A0) direct-call)
                           (and (= (hd (tl A0)) shen.deref)
                                (= (p.len (hd (tl (tl A0)))) 2))))))
          [direct-call Name [[direct-call shen.lazyderef (hd (tl (tl (hd NArgs))))]]]
          [direct-call Name NArgs]))
  E _ -> E)

(define p2.has-defun?
  [] _ -> false
  [[defun Name _ _] | _] Target -> true where (= Name Target)
  [_ | Rest] Target -> (p2.has-defun? Rest Target))

(define p2.has-ext?
  [] _ -> false
  [[Name | _] | _] Target -> true where (= Name Target)
  [_ | Rest] Target -> (p2.has-ext? Rest Target))

(define p2.norm-defuns
  [] _ Acc -> (p.rev Acc)
  [[defun Name Params Body] | Rest] St Acc ->
    (p2.norm-defuns Rest St [[defun Name Params (p2.norm-expr Body St)] | Acc]))

(define p2.make-deref-eq-defun
  St ->
    (let PX (p2.pn-fresh St "$deq_X")
         PY (p2.pn-fresh St "$deq_Y")
         PB (p2.pn-fresh St "$deq_B")
         VDX (p2.pn-fresh St "$deq_DX")
         VDY (p2.pn-fresh St "$deq_DY")
      [defun shen-wasm.deref= [PX PY PB]
        [let VDX [direct-call shen.lazyderef [[var PX] [var PB]]]
          [let VDY [direct-call shen.lazyderef [[var PY] [var PB]]]
            [if [prim-call = [[var VDX] [var VDY]]]
                [bool true]
                [if [prim-call cons? [[var VDX]]]
                    [if [prim-call cons? [[var VDY]]]
                        [if [direct-call shen-wasm.deref=
                              [[prim-call hd [[var VDX]]] [prim-call hd [[var VDY]]] [var PB]]]
                            [direct-call shen-wasm.deref=
                              [[prim-call tl [[var VDX]]] [prim-call tl [[var VDY]]] [var PB]]]
                            [bool false]]
                        [bool false]]
                    [bool false]]]]]]))

(define p2.norm-prolog
  L2Prog ->
    (let Defs (hd L2Prog)
         MainExpr (hd (tl L2Prog))
         ExtPairs (hd (tl (tl L2Prog)))
         St (absvector 2)
      (do (address-> St 0 0)
          (address-> St 1 false)
          (let NDefs (p2.norm-defuns Defs St [])
               NMain (p2.norm-expr MainExpr St)
               NeedDeq? (<-address St 1)
               OutDefs (if (and NeedDeq? (not (p2.has-defun? NDefs shen-wasm.deref=)))
                           (p.append NDefs [(p2.make-deref-eq-defun St)])
                           NDefs)
               OutExt (if (and NeedDeq?
                               (and (not (p2.has-defun? OutDefs shen.lazyderef))
                                    (not (p2.has-ext? ExtPairs shen.lazyderef))))
                          (p.append ExtPairs [[shen.lazyderef | 2]])
                          ExtPairs)
            [OutDefs NMain OutExt]))))

\\ ============================================================================
\\ PASS 2c: Bounded L2 Small-Function Inliner + inline-frozen
\\ ============================================================================

(define p2.in-fresh
  St Prefix ->
    (let N (+ (<-address St 0) 1)
      (do (address-> St 0 N)
          (intern (cn Prefix (str N))))))

(define p2.count-nodes-list
  [] N HasC -> [N HasC]
  [E | Rest] N HasC ->
    (let R (p2.count-nodes E)
      (p2.count-nodes-list Rest (+ N (hd R)) (or HasC (hd (tl R))))))

(define p2.count-nodes
  [if C T E] ->
    (let R1 (p2.count-nodes C)
         R2 (p2.count-nodes T)
         R3 (p2.count-nodes E)
      [(+ 1 (+ (hd R1) (+ (hd R2) (hd R3))))
       (or (hd (tl R1)) (or (hd (tl R2)) (hd (tl R3))))])
  [let _ Init Body] ->
    (let R1 (p2.count-nodes Init)
         R2 (p2.count-nodes Body)
      [(+ 1 (+ (hd R1) (hd R2))) (or (hd (tl R1)) (hd (tl R2)))])
  [lam _ Body] ->
    (let R1 (p2.count-nodes Body)
      [(+ 1 (hd R1)) (hd (tl R1))])
  [trap B H] ->
    (let R1 (p2.count-nodes B)
         R2 (p2.count-nodes H)
      [(+ 1 (+ (hd R1) (hd R2))) (or (hd (tl R1)) (hd (tl R2)))])
  [prim-call _ Args] -> (p2.count-nodes-list Args 1 false)
  [direct-call _ Args] -> (let R (p2.count-nodes-list Args 1 true) [(hd R) true])
  [closure-call F A] ->
    (let R1 (p2.count-nodes F)
         R2 (p2.count-nodes A)
      [(+ 1 (+ (hd R1) (hd R2))) true])
  _ -> [1 false])

(define p2.calls-fn-list?
  [] _ -> false
  [E | Rest] Target -> (or (p2.calls-fn? E Target) (p2.calls-fn-list? Rest Target)))

(define p2.calls-fn?
  [if C T E] Tgt -> (or (p2.calls-fn? C Tgt) (or (p2.calls-fn? T Tgt) (p2.calls-fn? E Tgt)))
  [let _ I B] Tgt -> (or (p2.calls-fn? I Tgt) (p2.calls-fn? B Tgt))
  [lam _ B] Tgt -> (p2.calls-fn? B Tgt)
  [trap B H] Tgt -> (or (p2.calls-fn? B Tgt) (p2.calls-fn? H Tgt))
  [prim-call _ Args] Tgt -> (p2.calls-fn-list? Args Tgt)
  [direct-call Name Args] Tgt -> (or (= Name Tgt) (p2.calls-fn-list? Args Tgt))
  [closure-call F A] Tgt -> (or (p2.calls-fn? F Tgt) (p2.calls-fn? A Tgt))
  _ _ -> false)

(define p2.count-cs-list
  [] _ -> true
  [E | Rest] D -> (do (p2.count-cs E D) (p2.count-cs-list Rest D)))

(define p2.count-cs
  [if C T E] D -> (do (p2.count-cs C D) (p2.count-cs T D) (p2.count-cs E D))
  [let _ I B] D -> (do (p2.count-cs I D) (p2.count-cs B D))
  [lam _ B] D -> (p2.count-cs B D)
  [trap B H] D -> (do (p2.count-cs B D) (p2.count-cs H D))
  [prim-call _ Args] D -> (p2.count-cs-list Args D)
  [direct-call Name Args] D ->
    (do (shen.dict-> D Name (+ (d.get D Name 0) 1))
        (p2.count-cs-list Args D))
  [closure-call F A] D -> (do (p2.count-cs F D) (p2.count-cs A D))
  _ _ -> true)

(define p2.count-cs-defuns
  [] _ -> true
  [[defun _ _ Body] | Rest] D -> (do (p2.count-cs Body D) (p2.count-cs-defuns Rest D)))

(define p2.collect-inlinable
  [] _ _ -> true
  [[defun Name Params Body] | Rest] CallsD D ->
    (do (if (and (<= (p.len Params) 6) (not (p2.calls-fn? Body Name)))
            (let R (p2.count-nodes Body)
                 Nodes (hd R)
                 HasC (hd (tl R))
                 Sites (d.get CallsD Name 0)
              (if (or (<= Nodes 10)
                      (and (<= Sites 8)
                           (or (and (not HasC) (<= Nodes 40)) (<= Nodes 18))))
                  (shen.dict-> D Name [Params Body])
                  true))
            true)
        (p2.collect-inlinable Rest CallsD D)))

(define p2.ren-lookup
  [] X -> X
  [[K | V] | _] K -> V
  [_ | Rest] X -> (p2.ren-lookup Rest X))

(define p2.alpha-list
  [] _ _ -> []
  [E | Rest] Ren St -> [(p2.alpha-clone E Ren St) | (p2.alpha-list Rest Ren St)])

(define p2.alpha-clone
  [var X] Ren _ -> [var (p2.ren-lookup Ren X)]
  [if C T E] Ren St -> [if (p2.alpha-clone C Ren St) (p2.alpha-clone T Ren St) (p2.alpha-clone E Ren St)]
  [let X Init Body] Ren St ->
    (let NI (p2.alpha-clone Init Ren St)
         NX (p2.in-fresh St "$in_")
      [let NX NI (p2.alpha-clone Body [[X | NX] | Ren] St)])
  [lam P Body] Ren St ->
    (let NP (p2.in-fresh St "$in_")
      [lam NP (p2.alpha-clone Body [[P | NP] | Ren] St)])
  [trap B H] Ren St -> [trap (p2.alpha-clone B Ren St) (p2.alpha-clone H Ren St)]
  [prim-call Name Args] Ren St -> [prim-call Name (p2.alpha-list Args Ren St)]
  [direct-call Name Args] Ren St -> [direct-call Name (p2.alpha-list Args Ren St)]
  [closure-call F A] Ren St -> [closure-call (p2.alpha-clone F Ren St) (p2.alpha-clone A Ren St)]
  E _ _ -> E)

(define p2.count-uses-list
  [] _ Acc -> Acc
  [E | Rest] Name Acc -> (p2.count-uses-list Rest Name (+ Acc (p2.count-uses E Name))))

(define p2.count-uses
  [var X] Name -> (if (= X Name) 1 0)
  [if C T E] Name -> (+ (p2.count-uses C Name) (+ (p2.count-uses T Name) (p2.count-uses E Name)))
  [let X Init Body] Name -> (+ (p2.count-uses Init Name) (if (= X Name) 0 (p2.count-uses Body Name)))
  [lam P Body] Name -> (if (= P Name) 0 (p2.count-uses Body Name))
  [trap B H] Name -> (+ (p2.count-uses B Name) (p2.count-uses H Name))
  [prim-call _ Args] Name -> (p2.count-uses-list Args Name 0)
  [direct-call _ Args] Name -> (p2.count-uses-list Args Name 0)
  [closure-call F A] Name -> (+ (p2.count-uses F Name) (p2.count-uses A Name))
  _ _ -> 0)

(define p2.subst-list
  [] _ _ _ _ _ -> []
  [E | Rest] Name Rep FvRep Clone? St ->
    [(p2.subst-var E Name Rep FvRep Clone? St) | (p2.subst-list Rest Name Rep FvRep Clone? St)])

(define p2.subst-var
  [var X] Name Rep _ Clone? St ->
    (if (= X Name)
        (if Clone? (p2.alpha-clone Rep [] St) Rep)
        [var X])
  [if C T E] Name Rep FvRep Clone? St ->
    [if (p2.subst-var C Name Rep FvRep Clone? St)
        (p2.subst-var T Name Rep FvRep Clone? St)
        (p2.subst-var E Name Rep FvRep Clone? St)]
  [let X Init Body] Name Rep FvRep Clone? St ->
    (let NI (p2.subst-var Init Name Rep FvRep Clone? St)
      (if (= X Name)
          [let X NI Body]
          (if (p.mem? X FvRep)
              (let NX (p2.in-fresh St "$sb_")
                   RB (p2.alpha-clone Body [[X | NX]] St)
                [let NX NI (p2.subst-var RB Name Rep FvRep Clone? St)])
              [let X NI (p2.subst-var Body Name Rep FvRep Clone? St)])))
  [lam P Body] Name Rep FvRep Clone? St ->
    (if (= P Name)
        [lam P Body]
        (if (p.mem? P FvRep)
            (let NP (p2.in-fresh St "$sb_")
                 RB (p2.alpha-clone Body [[P | NP]] St)
              [lam NP (p2.subst-var RB Name Rep FvRep Clone? St)])
            [lam P (p2.subst-var Body Name Rep FvRep Clone? St)]))
  [trap B H] Name Rep FvRep Clone? St ->
    [trap (p2.subst-var B Name Rep FvRep Clone? St) (p2.subst-var H Name Rep FvRep Clone? St)]
  [prim-call thaw [A0]] Name Rep FvRep Clone? St ->
    (let NA0 (p2.subst-var A0 Name Rep FvRep Clone? St)
      (if (= (hd NA0) lam)
          (let P (hd (tl NA0))
               B (hd (tl (tl NA0)))
            (if (p2.occurs-var? B P) [let P [nil] B] B))
          [prim-call thaw [NA0]]))
  [prim-call Op Args] Name Rep FvRep Clone? St ->
    [prim-call Op (p2.subst-list Args Name Rep FvRep Clone? St)]
  [direct-call Fn Args] Name Rep FvRep Clone? St ->
    [direct-call Fn (p2.subst-list Args Name Rep FvRep Clone? St)]
  [closure-call F A] Name Rep FvRep Clone? St ->
    (let NF (p2.subst-var F Name Rep FvRep Clone? St)
         NA (p2.subst-var A Name Rep FvRep Clone? St)
      (if (= (hd NF) lam)
          [let (hd (tl NF)) NA (hd (tl (tl NF)))]
          [closure-call NF NA]))
  E _ _ _ _ _ -> E)

(define p2.make-fresh-params
  [] _ RenAcc PAcc -> [RenAcc (p.rev PAcc)]
  [P | Rest] St RenAcc PAcc ->
    (let NP (p2.in-fresh St "$ip_")
      (p2.make-fresh-params Rest St [[P | NP] | RenAcc] [NP | PAcc])))

(define p2.bind-inlined-params
  [] [] Body _ -> Body
  [P | PRest] [A | ARest] Body St ->
    (let Inner (p2.bind-inlined-params PRest ARest Body St)
      (if (and (= (hd A) lam) (= (p2.count-uses Inner P) 1))
          (let FvA (p3.free-vars A [])
            (p2.subst-var Inner P A FvA false St))
          [let P A Inner])))

(define p2.in-rewrite-list
  [] _ _ _ _ -> []
  [E | Rest] Depth Active InlD St ->
    [(p2.in-rewrite E Depth Active InlD St) | (p2.in-rewrite-list Rest Depth Active InlD St)])

(define p2.in-rewrite
  [if C T E] Depth Active InlD St ->
    [if (p2.in-rewrite C Depth Active InlD St)
        (p2.in-rewrite T Depth Active InlD St)
        (p2.in-rewrite E Depth Active InlD St)]
  [let X Init Body] Depth Active InlD St ->
    (let NI (p2.in-rewrite Init Depth Active InlD St)
         NB (p2.in-rewrite Body Depth Active InlD St)
      (if (= (hd NI) lam)
          (let Uses (p2.count-uses NB X)
            (if (or (= Uses 1)
                    (and (> Uses 1) (and (<= Uses 3) (<= (hd (p2.count-nodes NI)) 25))))
                (let FvI (p3.free-vars NI [])
                     SubB (p2.subst-var NB X NI FvI (> Uses 1) St)
                  (p2.in-rewrite SubB Depth Active InlD St))
                [let X NI NB]))
          [let X NI NB]))
  [lam P Body] Depth Active InlD St ->
    [lam P (p2.in-rewrite Body Depth Active InlD St)]
  [trap B H] Depth Active InlD St ->
    [trap (p2.in-rewrite B Depth Active InlD St) (p2.in-rewrite H Depth Active InlD St)]
  [prim-call thaw [A0]] Depth Active InlD St ->
    (let NA0 (p2.in-rewrite A0 Depth Active InlD St)
      (if (= (hd NA0) lam)
          (let P (hd (tl NA0))
               B (hd (tl (tl NA0)))
            (if (p2.occurs-var? B P) [let P [nil] B] B))
          [prim-call thaw [NA0]]))
  [prim-call = [A0 A1]] Depth Active InlD St ->
    (let NA0 (p2.in-rewrite A0 Depth Active InlD St)
         NA1 (p2.in-rewrite A1 Depth Active InlD St)
      (cond
        ((and (= (hd NA0) direct-call)
              (and (= (hd (tl NA0)) shen.deref) (p2.known-atom-lit? NA1)))
          [prim-call = [[direct-call shen.lazyderef (hd (tl (tl NA0)))] NA1]])
        ((and (= (hd NA1) direct-call)
              (and (= (hd (tl NA1)) shen.deref) (p2.known-atom-lit? NA0)))
          [prim-call = [NA0 [direct-call shen.lazyderef (hd (tl (tl NA1)))]]])
        (true [prim-call = [NA0 NA1]])))
  [prim-call Op Args] Depth Active InlD St ->
    [prim-call Op (p2.in-rewrite-list Args Depth Active InlD St)]
  [closure-call F A] Depth Active InlD St ->
    (let NF (p2.in-rewrite F Depth Active InlD St)
         NA (p2.in-rewrite A Depth Active InlD St)
      (if (= (hd NF) lam)
          [let (hd (tl NF)) NA (hd (tl (tl NF)))]
          [closure-call NF NA]))
  [direct-call Name Args] Depth Active InlD St ->
    (let NArgs (p2.in-rewrite-list Args Depth Active InlD St)
         Tgt (d.get InlD Name *none*)
      (if (and (not (= Tgt *none*))
               (and (< Depth 2)
                    (and (not (p.mem? Name Active))
                         (= (p.len NArgs) (p.len (hd Tgt))))))
          (let Params (hd Tgt)
               TBody (hd (tl Tgt))
               FP (p2.make-fresh-params Params St [] [])
               Ren (hd FP)
               FreshPs (hd (tl FP))
               Cloned (p2.alpha-clone TBody Ren St)
               Rewritten (p2.in-rewrite Cloned (+ Depth 1) [Name | Active] InlD St)
            (p2.bind-inlined-params FreshPs NArgs Rewritten St))
          [direct-call Name NArgs]))
  E _ _ _ _ -> E)

(define p2.in-defuns
  [] _ _ Acc -> (p.rev Acc)
  [[defun Name Params Body] | Rest] InlD St Acc ->
    (p2.in-defuns Rest InlD St
      [[defun Name Params (p2.in-rewrite Body 0 [Name] InlD St)] | Acc]))

(define p2.inline-prog
  L2Prog ->
    (let Defs (hd L2Prog)
         MainExpr (hd (tl L2Prog))
         ExtPairs (hd (tl (tl L2Prog)))
         CallsD (shen.dict 1024)
         InlD (shen.dict 256)
         St (absvector 1)
      (do (address-> St 0 0)
          (p2.count-cs-defuns Defs CallsD)
          (p2.count-cs MainExpr CallsD)
          (p2.collect-inlinable Defs CallsD InlD)
          [(p2.in-defuns Defs InlD St [])
           (p2.in-rewrite MainExpr 0 [] InlD St)
           ExtPairs])))

\\ ============================================================================
\\ PASS 3: Closure Conversion & Lambda Lifting (L2 -> L3)
\\ ============================================================================

(define p3.bound-inc
  D X -> (shen.dict-> D X (+ (d.get D X 0) 1)))

(define p3.bound-dec
  D X -> (let N (- (d.get D X 1) 1)
           (if (<= N 0) (shen.dict-> D X 0) (shen.dict-> D X N))))

(define p3.bound-init
  [] _ -> true
  [X | Xs] D -> (do (p3.bound-inc D X) (p3.bound-init Xs D)))

(define p3.fv-add
  X BoundD FVState ->
    (if (> (d.get BoundD X 0) 0)
        true
        (let Seen (<-address FVState 0)
          (if (d.has? Seen X)
              true
              (do (shen.dict-> Seen X true)
                  (vb.push (<-address FVState 1) X)
                  true)))))

(define p3.fv-list
  [] _ _ -> true
  [E | Rest] BoundD FVS -> (do (p3.fv-expr E BoundD FVS) (p3.fv-list Rest BoundD FVS)))

(define p3.fv-expr
  [var X] BoundD FVS -> (p3.fv-add X BoundD FVS)
  [if C T E] BoundD FVS -> (do (p3.fv-expr C BoundD FVS)
                               (p3.fv-expr T BoundD FVS)
                               (p3.fv-expr E BoundD FVS))
  [let X Init Body] BoundD FVS -> (do (p3.fv-expr Init BoundD FVS)
                                      (p3.bound-inc BoundD X)
                                      (p3.fv-expr Body BoundD FVS)
                                      (p3.bound-dec BoundD X))
  [lam X Body] BoundD FVS -> (do (p3.bound-inc BoundD X)
                                 (p3.fv-expr Body BoundD FVS)
                                 (p3.bound-dec BoundD X))
  [trap Body Handler] BoundD FVS -> (do (p3.fv-expr Body BoundD FVS)
                                        (p3.fv-expr Handler BoundD FVS))
  [prim-call _ Args] BoundD FVS -> (p3.fv-list Args BoundD FVS)
  [direct-call _ Args] BoundD FVS -> (p3.fv-list Args BoundD FVS)
  [closure-call F A] BoundD FVS -> (do (p3.fv-expr F BoundD FVS) (p3.fv-expr A BoundD FVS))
  _ _ _ -> true)

(define p3.free-vars
  Expr Bound ->
    (let FVS (absvector 2)
         BoundD (shen.dict 32)
      (do (address-> FVS 0 (shen.dict 32))
          (address-> FVS 1 (vb.new 8))
          (p3.bound-init Bound BoundD)
          (p3.fv-expr Expr BoundD FVS)
          (vb.to-list (<-address FVS 1)))))

(define p3.fresh-lam
  St -> (let N (<-address St 0)
          (do (address-> St 0 (+ N 1))
              (intern (cn "$lam_" (str N))))))

(define p3.conv-var
  X EnvMap -> (let Idx (p.assoc-get X EnvMap -1)
                (if (>= Idx 0) [env-ref Idx X] [var X])))

(define p3.build-env-map
  [] _ Acc -> Acc
  [V | Rest] I Acc -> (p3.build-env-map Rest (+ I 1) [[V | I] | Acc]))

(define p3.drop-env
  _ [] -> []
  X [[X | _] | Rest] -> (p3.drop-env X Rest)
  X [Pair | Rest] -> [Pair | (p3.drop-env X Rest)])

(define p3.conv-list
  [] _ _ -> []
  [E | Rest] EnvMap St -> [(p3.conv-expr E EnvMap St) | (p3.conv-list Rest EnvMap St)])

(define p3.conv-expr
  [nil] _ _ -> [nil]
  [bool B] _ _ -> [bool B]
  [num N] _ _ -> [num N]
  [str S] _ _ -> [str S]
  [sym-lit S] _ _ -> [sym-lit S]
  [var X] EnvMap _ -> (p3.conv-var X EnvMap)
  [if C T E] EnvMap St ->
    [if (p3.conv-expr C EnvMap St)
        (p3.conv-expr T EnvMap St)
        (p3.conv-expr E EnvMap St)]
  [let X Init Body] EnvMap St ->
    [let X (p3.conv-expr Init EnvMap St) (p3.conv-expr Body (p3.drop-env X EnvMap) St)]
  [trap Body Handler] EnvMap St ->
    [trap (p3.conv-expr Body EnvMap St) (p3.conv-expr Handler EnvMap St)]
  [prim-call Name Args] EnvMap St ->
    [prim-call Name (p3.conv-list Args EnvMap St)]
  [direct-call Name Args] EnvMap St ->
    [direct-call Name (p3.conv-list Args EnvMap St)]
  [closure-call F A] EnvMap St ->
    [closure-call (p3.conv-expr F EnvMap St) (p3.conv-expr A EnvMap St)]
  [lam Param Body] EnvMap St ->
    (let FVs (p3.free-vars Body [Param])
      (let FnId (p3.fresh-lam St)
        (let InnerMap (p3.build-env-map FVs 0 [])
          (let CBody (p3.conv-expr Body InnerMap St)
            (let Caps (p.map (/. V (p3.conv-var V EnvMap)) FVs)
              (do (vb.push (<-address St 1) [fn FnId closure [$env Param] true CBody])
                  [make-closure FnId Caps])))))))

(define p3.conv-defuns
  [] _ Acc -> (p.rev Acc)
  [[defun Name Params Body] | Rest] St Acc ->
    (p3.conv-defuns Rest St
      [[fn Name defun Params false (p3.conv-expr Body [] St)] | Acc]))

(define p3.run
  L2Prog ->
    (let Defs (hd L2Prog)
      (let MainExpr (hd (tl L2Prog))
        (let ExtPairs (hd (tl (tl L2Prog)))
          (let St (absvector 2)
            (do (address-> St 0 0)
                (address-> St 1 (vb.new 128))
                (let TopFns (p3.conv-defuns Defs St [])
                  (let MainBody (p3.conv-expr MainExpr [] St)
                    (let MainFn [fn $main main [] false MainBody]
                      (let Lifted (vb.to-list (<-address St 1))
                        [(p.append TopFns (p.append Lifted [MainFn])) ExtPairs]))))))))))

\\ ============================================================================
\\ PASS 4: ANF Conversion (L3 -> L4)
\\ ============================================================================

(define p4.fresh-tmp
  Ctr -> (let N (<-address Ctr 0)
           (do (address-> Ctr 0 (+ N 1))
               (intern (cn "$_t" (str N))))))

(define p4.wrap-anf
  [anf-let X Init Body] K -> [anf-let X Init (p4.wrap-anf Body K)]
  [halt C] K -> (K C))

(define p4.anf-atom
  [nil] _ K -> (K [nil])
  [bool B] _ K -> (K [bool B])
  [num N] _ K -> (K [num N])
  [str S] _ K -> (K [str S])
  [sym-lit S] _ K -> (K [sym-lit S])
  [var X] _ K -> (K [var X])
  [env-ref I N] _ K -> (K [env-ref I N])
  Expr Ctr K ->
    (p4.wrap-anf (p4.anf-expr Expr Ctr)
      (/. C (let T (p4.fresh-tmp Ctr)
              [anf-let T C (K [var T])]))))

(define p4.anf-atoms-h
  [] Acc _ K -> (K (p.rev Acc))
  [E | Rest] Acc Ctr K ->
    (p4.anf-atom E Ctr (/. A (p4.anf-atoms-h Rest [A | Acc] Ctr K))))

(define p4.anf-atoms
  Exprs Ctr K -> (p4.anf-atoms-h Exprs [] Ctr K))

(define p4.anf-expr
  [nil] _ -> [halt [atom [nil]]]
  [bool B] _ -> [halt [atom [bool B]]]
  [num N] _ -> [halt [atom [num N]]]
  [str S] _ -> [halt [atom [str S]]]
  [sym-lit S] _ -> [halt [atom [sym-lit S]]]
  [var X] _ -> [halt [atom [var X]]]
  [env-ref I N] _ -> [halt [atom [env-ref I N]]]
  [if C T E] Ctr ->
    (p4.anf-atom C Ctr
      (/. CA [halt [if CA (p4.anf-expr T Ctr) (p4.anf-expr E Ctr)]]))
  [let X Init Body] Ctr ->
    (p4.wrap-anf (p4.anf-expr Init Ctr)
      (/. C [anf-let X C (p4.anf-expr Body Ctr)]))
  [make-closure FnId Caps] Ctr ->
    (p4.anf-atoms Caps Ctr (/. ACaps [halt [make-closure FnId ACaps]]))
  [prim-call Name Args] Ctr ->
    (p4.anf-atoms Args Ctr (/. AArgs [halt [prim-call Name AArgs]]))
  [direct-call Name Args] Ctr ->
    (p4.anf-atoms Args Ctr (/. AArgs [halt [direct-call Name AArgs]]))
  [closure-call F A] Ctr ->
    (p4.anf-atom F Ctr
      (/. FA (p4.anf-atom A Ctr
               (/. AA [halt [closure-call FA AA]]))))
  [trap Body Handler] Ctr ->
    (p4.anf-atom Handler Ctr
      (/. HA [halt [trap-call (p4.anf-expr Body Ctr) HA]])))

(define p4.conv-fns
  [] _ Acc -> (p.rev Acc)
  [[fn Name Kind Params HasEnv Body] | Rest] Ctr Acc ->
    (p4.conv-fns Rest Ctr
      [[fn Name Kind Params HasEnv (p4.anf-expr Body Ctr)] | Acc]))

(define p4.run
  L3Prog ->
    (let Fns (hd L3Prog)
      (let ExtPairs (hd (tl L3Prog))
        (let Ctr (absvector 1)
          (do (address-> Ctr 0 0)
              [(p4.conv-fns Fns Ctr []) ExtPairs])))))

\\ ============================================================================
\\ PASS 5: Tail-Call & Inline try_table Marking (L4 -> L5)
\\ ============================================================================

(define p5.find-closure-fn
  [] _ -> *none*
  [[fn Name closure _ _ Body] | _] Name -> Body
  [_ | Rest] Name -> (p5.find-closure-fn Rest Name))

(define p5.mark-c
  [atom A] _ _ -> [atom A]
  [make-closure Fn Caps] _ _ -> [make-closure Fn Caps]
  [prim-call Name Args] _ _ -> [prim-call Name Args]
  [direct-call Name Args] Tail? _ -> [direct-call Name Args Tail?]
  [closure-call C A] Tail? _ -> [closure-call C A Tail?]
  [if Test C A] Tail? LMap ->
    [if [test-atom Test] (p5.mark-a C Tail? LMap) (p5.mark-a A Tail? LMap)]
  [trap-call Body HAtom] _ LMap ->
    [try-inline (p5.mark-a Body false LMap) *none* *none* HAtom])

(define p5.mark-a
  [halt C] Tail? LMap -> [halt (p5.mark-c C Tail? LMap)]
  [anf-let X [make-closure FnId []] [halt [trap-call Body [var X]]]] _ LMap ->
    (let HInfo (d.get LMap FnId *none*)
      (if (= HInfo *none*)
          [anf-let X [make-closure FnId []]
            [halt [try-inline (p5.mark-a Body false LMap) *none* *none* [var X]]]]
          (let ErrVar (hd HInfo)
            (let HBody (hd (tl HInfo))
              [halt [try-inline (p5.mark-a Body false LMap)
                                ErrVar
                                (p5.mark-a HBody false LMap)
                                *none*]]))))
  [anf-let X Init Body] Tail? LMap ->
    [anf-let X (p5.mark-c Init false LMap) (p5.mark-a Body Tail? LMap)])

(define p5.index-zero-cap-closures
  [] D -> D
  [[fn Name closure [_ Param] true Body] | Rest] D ->
    (do (shen.dict-> D Name [Param Body])
        (p5.index-zero-cap-closures Rest D))
  [_ | Rest] D -> (p5.index-zero-cap-closures Rest D))

(define p5.mark-fns
  [] _ Acc -> (p.rev Acc)
  [[fn Name Kind Params HasEnv Body] | Rest] LMap Acc ->
    (p5.mark-fns Rest LMap
      [[fn Name Kind Params HasEnv (p5.mark-a Body true LMap)] | Acc]))

(define p5.run
  L4Prog ->
    (let Fns (hd L4Prog)
      (let ExtPairs (hd (tl L4Prog))
        (let LMap (p5.index-zero-cap-closures Fns (shen.dict 256))
          [(p5.mark-fns Fns LMap []) ExtPairs]))))

\\ ============================================================================
\\ PASS 6: Peephole Optimization (L5 -> L6)
\\   - Constant folding, ref.eq specialization (nil/sym/bool), branch fusion,
\\     dead pure-let elimination, and safe constant-Bool if folding
\\ ============================================================================

(define p6.uses-atom?
  [var X] Name -> (= X Name)
  _ _ -> false)

(define p6.uses-atoms?
  [] _ -> false
  [A | Rest] Name -> (or (p6.uses-atom? A Name) (p6.uses-atoms? Rest Name)))

(define p6.uses-test?
  [test-atom A] Name -> (p6.uses-atom? A Name)
  [test-eq-fast _ L R] Name -> (or (p6.uses-atom? L Name) (p6.uses-atom? R Name))
  [test-prim _ Args] Name -> (p6.uses-atoms? Args Name))

(define p6.uses-c?
  [atom A] Name -> (p6.uses-atom? A Name)
  [eq-fast _ L R] Name -> (or (p6.uses-atom? L Name) (p6.uses-atom? R Name))
  [make-closure _ Caps] Name -> (p6.uses-atoms? Caps Name)
  [prim-call _ Args] Name -> (p6.uses-atoms? Args Name)
  [direct-call _ Args _] Name -> (p6.uses-atoms? Args Name)
  [closure-call C A _] Name -> (or (p6.uses-atom? C Name) (p6.uses-atom? A Name))
  [if Test C A] Name -> (or (p6.uses-test? Test Name)
                            (or (p6.uses-a? C Name) (p6.uses-a? A Name)))
  [try-inline Body ErrVar HBody HExpr] Name ->
    (or (p6.uses-a? Body Name)
        (or (if (and (not (= HBody *none*)) (not (= ErrVar Name)))
                (p6.uses-a? HBody Name)
                false)
            (if (not (= HExpr *none*))
                (p6.uses-atom? HExpr Name)
                false))))

(define p6.uses-a?
  [halt C] Name -> (p6.uses-c? C Name)
  [anf-let X Init Body] Name ->
    (or (p6.uses-c? Init Name)
        (if (= X Name) false (p6.uses-a? Body Name))))

(define p6.pure-c?
  [atom _] -> true
  [eq-fast _ _ _] -> true
  [make-closure _ _] -> true
  [prim-call Name _] -> (p.pure-prim? Name)
  _ -> false)

(define p6.is-i31?
  N -> (and (integer? N) (and (>= N -1073741824) (<= N 1073741823))))

(define p6.fold-prim
  + [[num X] [num Y]] -> [atom [num (+ X Y)]]
  - [[num X] [num Y]] -> [atom [num (- X Y)]]
  * [[num X] [num Y]] -> [atom [num (* X Y)]]
  / [[num X] [num Y]] -> [atom [num (/ X Y)]] where (not (= Y 0))
  < [[num X] [num Y]] -> [atom [bool (< X Y)]]
  > [[num X] [num Y]] -> [atom [bool (> X Y)]]
  <= [[num X] [num Y]] -> [atom [bool (<= X Y)]]
  >= [[num X] [num Y]] -> [atom [bool (>= X Y)]]
  = [[num X] [num Y]] -> [atom [bool (= X Y)]]
  = [A [nil]] -> [eq-fast nil A [nil]]
  = [[nil] B] -> [eq-fast nil [nil] B]
  = [A [sym-lit S]] -> [eq-fast sym A [sym-lit S]]
  = [[sym-lit S] B] -> [eq-fast sym [sym-lit S] B]
  = [A [bool B]] -> [eq-fast bool A [bool B]]
  = [[bool B] A] -> [eq-fast bool [bool B] A]
  = [A [num N]] -> [eq-fast i31 A [num N]] where (and (p6.is-i31? N) (not (= N 0)))
  = [[num N] B] -> [eq-fast i31 [num N] B] where (and (p6.is-i31? N) (not (= N 0)))
  Name Args -> [prim-call Name Args])

(define p6.opt-c
  [atom A] -> [atom A]
  [eq-fast R L Ri] -> [eq-fast R L Ri]
  [make-closure Fn Caps] -> [make-closure Fn Caps]
  [direct-call Fn Args Tail?] -> [direct-call Fn Args Tail?]
  [closure-call C A Tail?] -> [closure-call C A Tail?]
  [prim-call Name Args] -> (p6.fold-prim Name Args)
  [try-inline Body ErrVar HBody HExpr] ->
    [try-inline (p6.opt-a Body)
                ErrVar
                (if (= HBody *none*) *none* (p6.opt-a HBody))
                HExpr]
  [if Test Conseq Alt] ->
    [if Test (p6.opt-a Conseq) (p6.opt-a Alt)])

(define p6.opt-let
  Name Init Body ->
    (cond
      ((and (= (hd Body) halt)
            (let E (hd (tl Body))
              (and (= (hd E) if)
                   (= (hd (tl E)) [test-atom [var Name]])
                   (not (p6.uses-a? (hd (tl (tl E))) Name))
                   (not (p6.uses-a? (hd (tl (tl (tl E)))) Name)))))
        (let E (hd (tl Body))
          (let Conseq (hd (tl (tl E)))
            (let Alt (hd (tl (tl (tl E))))
              (cond
                ((= (hd Init) eq-fast)
                  [halt [if [test-eq-fast (hd (tl Init)) (hd (tl (tl Init))) (hd (tl (tl (tl Init))))]
                            Conseq Alt]])
                ((and (= (hd Init) prim-call) (p.fusable-bool-prim? (hd (tl Init))))
                  [halt [if [test-prim (hd (tl Init)) (hd (tl (tl Init)))] Conseq Alt]])
                ((and (p6.pure-c? Init) (not (p6.uses-a? Body Name)))
                  Body)
                (true [anf-let Name Init Body]))))))
      ((and (p6.pure-c? Init) (not (p6.uses-a? Body Name)))
        Body)
      (true [anf-let Name Init Body])))

(define p6.would-capture?
  [halt _] _ -> false
  [anf-let X _ Rest] OuterBody -> (or (p6.uses-a? OuterBody X) (p6.would-capture? Rest OuterBody)))

(define p6.splice-let
  [halt C] Name OuterBody -> (p6.opt-let Name C OuterBody)
  [anf-let X Init Rest] Name OuterBody ->
    [anf-let X Init (p6.splice-let Rest Name OuterBody)])

(define p6.opt-a
  [halt [if [test-atom [bool true]] Conseq _]] -> (p6.opt-a Conseq)
  [halt [if [test-atom [bool false]] _ Alt]] -> (p6.opt-a Alt)
  [halt C] -> [halt (p6.opt-c C)]
  [anf-let Name [if [test-atom [bool true]] Conseq _] Body] ->
    (let OC (p6.opt-a Conseq)
      (let OB (p6.opt-a Body)
        (if (p6.would-capture? OC OB)
            [anf-let Name [if [test-atom [bool true]] OC [halt [atom [nil]]]] OB]
            (p6.splice-let OC Name OB))))
  [anf-let Name [if [test-atom [bool false]] _ Alt] Body] ->
    (let OA (p6.opt-a Alt)
      (let OB (p6.opt-a Body)
        (if (p6.would-capture? OA OB)
            [anf-let Name [if [test-atom [bool false]] [halt [atom [nil]]] OA] OB]
            (p6.splice-let OA Name OB))))
  [anf-let Name Init Body] ->
    (p6.opt-let Name (p6.opt-c Init) (p6.opt-a Body)))

(define p6.opt-fns
  [] Acc -> (p.rev Acc)
  [[fn Name Kind Params HasEnv Body] | Rest] Acc ->
    (p6.opt-fns Rest [[fn Name Kind Params HasEnv (p6.opt-a Body)] | Acc]))

(define p6.run
  L5Prog ->
    (let Fns (hd L5Prog)
      (let ExtPairs (hd (tl L5Prog))
        [(p6.opt-fns Fns []) ExtPairs])))

\\ ============================================================================
\\ Full Pass Pipeline L0 -> L6
\\ ============================================================================

(define passes.run-all
  Forms -> (p6.run (p5.run (p4.run (p3.run (p2.inline-prog (p2.norm-prolog (p2.run (p1.run Forms)))))))))
