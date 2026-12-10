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
  S I -> (trap-error (string->n (pos S I)) (/. E -1)))

(define kl.ws?
  C -> (or (= C 32) (or (= C 9) (or (= C 10) (= C 13)))))

(define kl.delim?
  C -> (or (< C 0) (or (kl.ws? C) (or (= C 40) (or (= C 41) (or (= C 34) (= C 59)))))))

(define kl.digit?
  C -> (and (>= C 48) (<= C 57)))

(define kl.skip-line
  S I -> (let C (kl.byte-at S I)
           (if (or (< C 0) (= C 10))
               (if (< C 0) I (+ I 1))
               (kl.skip-line S (+ I 1)))))

(define kl.skip-ws
  S I -> (let C (kl.byte-at S I)
           (cond
             ((< C 0) I)
             ((kl.ws? C) (kl.skip-ws S (+ I 1)))
             ((= C 59) (kl.skip-ws S (kl.skip-line S (+ I 1))))
             (true I))))

(define kl.read-str-loop
  S I Acc -> (let C (kl.byte-at S I)
               (cond
                 ((< C 0) (simple-error "KLambda reader: unterminated string"))
                 ((= C 34) [(kl.join-strs (p.rev Acc)) (+ I 1)])
                 (true (kl.read-str-loop S (+ I 1) [(pos S I) | Acc])))))

(define kl.read-sym-loop
  S I Acc -> (let C (kl.byte-at S I)
               (if (kl.delim? C)
                   [(kl.join-strs (p.rev Acc)) I]
                   (kl.read-sym-loop S (+ I 1) [(pos S I) | Acc]))))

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
  _ -> -1)

\\ Total non-throwing pure primitives safe for dead-let elimination
(define p.pure-prim?
  = -> true
  cons -> true
  cons? -> true
  absvector? -> true
  number? -> true
  string? -> true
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
          (cond
            ((p.mem? Name Env)
              (if (= NArgs 0)
                  [closure-call [var Name] [nil]]
                  (p2.apply-chain [var Name] RArgs)))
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
                  [direct-call Name RArgs]))))))
  [app Fn Args] Env St ->
    (let RFn (p2.resolve-expr Fn Env St)
      (let RArgs (p2.resolve-list Args Env St)
        (if (= RArgs [])
            [closure-call RFn [nil]]
            (p2.apply-chain RFn RArgs)))))

(define p2.known-non-pvar?
  [num _] -> true
  [str _] -> true
  [bool _] -> true
  [nil] -> true
  [sym _] -> true
  [prim-call cons _] -> true
  _ -> false)

(define p2.pure-expr?
  [var _] -> true
  [num _] -> true
  [str _] -> true
  [bool _] -> true
  [nil] -> true
  [sym _] -> true
  _ -> false)

(define p2.mk-direct-call
  shen.lazyderef [X P] -> X where (and (p2.known-non-pvar? X) (p2.pure-expr? P))
  Name Args -> [direct-call Name Args])

(define p2.resolve-list
  [] _ _ -> []
  [E | Rest] Env St -> [(p2.resolve-expr E Env St) | (p2.resolve-list Rest Env St)])

(define p2.resolve-defuns
  [] _ Acc -> (p.rev Acc)
  [[defun Name Params Body] | Rest] St Acc ->
    (p2.resolve-defuns Rest St
      [[defun Name Params (p2.resolve-expr Body Params St)] | Acc]))

(define p2.ext-pairs-h
  [] _ Acc -> (p.rev Acc)
  [Name | Rest] ExtAr Acc ->
    (p2.ext-pairs-h Rest ExtAr [[Name | (d.get ExtAr Name 0)] | Acc]))

(define p2.run
  L1Prog ->
    (let Defs (hd L1Prog)
      (let MainExpr (hd (tl L1Prog))
        (let DefAr (shen.dict 1024)
          (let St (absvector 5)
            (do (p2.register-defuns Defs DefAr)
                (address-> St 0 DefAr)
                (address-> St 1 (shen.dict 128))
                (address-> St 2 (vb.new 32))
                (address-> St 3 (tbl.new 64))
                (address-> St 4 (shen.dict 64))
                (let ResDefs (p2.resolve-defuns Defs St [])
                  (let ResMain (p2.resolve-expr MainExpr [] St)
                    (let Curriers (vb.to-list (<-address St 2))
                      (let AllDefs (p.append ResDefs Curriers)
                        (let ExtNames (tbl.items (<-address St 3))
                          (let ExtPairs (p2.ext-pairs-h ExtNames (<-address St 4) [])
                            [AllDefs ResMain ExtPairs]))))))))))))

\\ ============================================================================
\\ PASS 3: Closure Conversion & Lambda Lifting (L2 -> L3)
\\ ============================================================================

(define p3.fv-add
  X Bound FVState ->
    (if (p.mem? X Bound)
        true
        (let Seen (<-address FVState 0)
          (if (d.has? Seen X)
              true
              (do (shen.dict-> Seen X true)
                  (vb.push (<-address FVState 1) X)
                  true)))))

(define p3.fv-list
  [] _ _ -> true
  [E | Rest] Bound FVS -> (do (p3.fv-expr E Bound FVS) (p3.fv-list Rest Bound FVS)))

(define p3.fv-expr
  [var X] Bound FVS -> (p3.fv-add X Bound FVS)
  [if C T E] Bound FVS -> (do (p3.fv-expr C Bound FVS)
                              (p3.fv-expr T Bound FVS)
                              (p3.fv-expr E Bound FVS))
  [let X Init Body] Bound FVS -> (do (p3.fv-expr Init Bound FVS)
                                     (p3.fv-expr Body [X | Bound] FVS))
  [lam X Body] Bound FVS -> (p3.fv-expr Body [X | Bound] FVS)
  [trap Body Handler] Bound FVS -> (do (p3.fv-expr Body Bound FVS)
                                       (p3.fv-expr Handler Bound FVS))
  [prim-call _ Args] Bound FVS -> (p3.fv-list Args Bound FVS)
  [direct-call _ Args] Bound FVS -> (p3.fv-list Args Bound FVS)
  [closure-call F A] Bound FVS -> (do (p3.fv-expr F Bound FVS) (p3.fv-expr A Bound FVS))
  _ _ _ -> true)

(define p3.free-vars
  Expr Bound ->
    (let FVS (absvector 2)
      (do (address-> FVS 0 (shen.dict 32))
          (address-> FVS 1 (vb.new 8))
          (p3.fv-expr Expr Bound FVS)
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
  Forms -> (p6.run (p5.run (p4.run (p3.run (p2.run (p1.run Forms)))))))
