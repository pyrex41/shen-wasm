\\ ============================================================================
\\ lower.shen — Pure Shen 43.9 Passes 7 & 8: WasmGC 3.0 Lowering & Binary Emitter
\\              Matches src/compiler/wasmgc/lower.ts & runtime.ts ABI exactly
\\              + Embeds "shen-wasm-meta" Wasm Custom Section for standalone boot
\\ ============================================================================

\\ ---- Small Integer Range & Helpers ----

(define l.is-i31?
  N -> (and (>= N -1073741824)
            (and (<= N 1073741823)
                 (and (= (bb.floor N) N)
                      (or (not (= N 0))
                          (not (= (pos (str N) 0) "-")))))))

(define l.repeat
  0 _ -> []
  N X -> [X | (l.repeat (- N 1) X)])

\\ ---- Lowering Context Accessors ----
\\ Ctx vector layout (16 slots):
\\  0: DeepCalls?     1: Redef?         2: SymTbl         3: StrTbl
\\  4: ImpCount       5: RtBase (=Imp)  6: UserBase       7: AuxBase
\\  8: UserIdxDict    9: ExtIdxDict    10: DynSlotDict   11: DynNamesVB
\\ 12: AuxFuncsVB    13: ErrStrIdsVec  14: ZClosMapDict  15: ZClosFnsVB

(define l.ctx-deep?     Ctx -> (<-address Ctx 0))
(define l.ctx-redef?    Ctx -> (<-address Ctx 1))
(define l.ctx-sym-tbl   Ctx -> (<-address Ctx 2))
(define l.ctx-str-tbl   Ctx -> (<-address Ctx 3))
(define l.ctx-imp-cnt   Ctx -> (<-address Ctx 4))
(define l.ctx-rt-base   Ctx -> (<-address Ctx 5))
(define l.ctx-user-base Ctx -> (<-address Ctx 6))
(define l.ctx-aux-base  Ctx -> (<-address Ctx 7))
(define l.ctx-user-idx  Ctx -> (<-address Ctx 8))
(define l.ctx-ext-idx   Ctx -> (<-address Ctx 9))
(define l.ctx-dyn-map   Ctx -> (<-address Ctx 10))
(define l.ctx-dyn-names Ctx -> (<-address Ctx 11))
(define l.ctx-aux-fns   Ctx -> (<-address Ctx 12))
(define l.ctx-err-ids   Ctx -> (<-address Ctx 13))
(define l.ctx-zclos-map Ctx -> (<-address Ctx 14))
(define l.ctx-zclos-fns Ctx -> (<-address Ctx 15))
(define l.ctx-dyn?       Ctx -> (<-address Ctx 16))
(define l.ctx-needs-fuel Ctx -> (<-address Ctx 17))
(define l.ctx-can-unwind Ctx -> (<-address Ctx 18))

(define l.ctx-g-sym-vals
  Ctx -> (+ (+ (w.g-base-count) (tbl.len (l.ctx-sym-tbl Ctx)))
            (vb.len (l.ctx-dyn-names Ctx))))

(define l.intern-zero-cap-closure
  Ctx TargetIdx ->
    (let M (l.ctx-zclos-map Ctx)
         Existing (d.get M TargetIdx -1)
      (if (>= Existing 0)
          Existing
          (let Fns (l.ctx-zclos-fns Ctx)
               Base (+ (l.ctx-g-sym-vals Ctx) 1)
               GIdx (+ Base (vb.len Fns))
            (do (vb.push Fns TargetIdx)
                (shen.dict-> M TargetIdx GIdx)
                GIdx)))))

(define l.rt-idx
  Ctx Off -> (+ (l.ctx-rt-base Ctx) Off))

(define l.err-id
  Ctx Slot -> (<-address (l.ctx-err-ids Ctx) Slot))

(define l.intern-sym
  Ctx Sym -> (tbl.intern (l.ctx-sym-tbl Ctx) (str Sym)))

(define l.intern-str
  Ctx S -> (tbl.intern (l.ctx-str-tbl Ctx) S))

(define l.alloc-aux-slot
  Ctx -> (vb.push (l.ctx-aux-fns Ctx) *placeholder*))

(define l.set-aux-fn
  Ctx Slot WFunc -> (vb.set (l.ctx-aux-fns Ctx) Slot WFunc))

\\ ---- WFunc Record: [ExportName Params Results Locals BodyBB NeedElemDecl?] ----

(define l.mk-wfunc
  ExpName Params Results Locals BodyBB Decl? ->
    (let F (absvector 6)
      (do (address-> F 0 ExpName)
          (address-> F 1 Params)
          (address-> F 2 Results)
          (address-> F 3 Locals)
          (address-> F 4 BodyBB)
          (address-> F 5 Decl?)
          F)))

(define l.wf-exp    F -> (<-address F 0))
(define l.wf-params F -> (<-address F 1))
(define l.wf-res    F -> (<-address F 2))
(define l.wf-locals F -> (<-address F 3))
(define l.wf-body   F -> (<-address F 4))
(define l.wf-decl?  F -> (<-address F 5))

\\ ============================================================================
\\ Unwind-Point & Free-Variable Analysis (for Fuel + $UNWIND deep calls)
\\ ============================================================================

(define l.c-has-nontail?
  [direct-call _ _ false] -> true
  [closure-call _ _ false] -> true
  [prim-call eval-kl _] -> true
  [prim-call thaw _] -> true
  [if _ C A] -> (or (l.a-has-nontail? C) (l.a-has-nontail? A))
  [try-inline Body _ HBody HExpr] ->
    (or (l.a-has-nontail? Body)
        (or (if (not (= HBody *none*)) (l.a-has-nontail? HBody) false)
            (not (= HExpr *none*))))
  _ -> false)

(define l.a-has-nontail?
  [halt C] -> (l.c-has-nontail? C)
  [anf-let _ Init Body] -> (or (l.c-has-nontail? Init) (l.a-has-nontail? Body)))

(define l.c-can-unwind?
  Ctx [direct-call Target _ false] ->
    (or (< (d.get (l.ctx-user-idx Ctx) Target -1) 0)
        (d.has? (l.ctx-can-unwind Ctx) Target))
  _ [closure-call _ _ false] -> true
  _ [prim-call eval-kl _] -> true
  _ [prim-call thaw _] -> true
  Ctx [if _ C A] -> (or (l.a-can-unwind? Ctx C) (l.a-can-unwind? Ctx A))
  Ctx [try-inline Body _ HBody HExpr] ->
    (or (l.a-can-unwind? Ctx Body)
        (or (if (not (= HBody *none*)) (l.a-can-unwind? Ctx HBody) false)
            (not (= HExpr *none*))))
  _ _ -> false)

(define l.a-can-unwind?
  Ctx [halt C] -> (l.c-can-unwind? Ctx C)
  Ctx [anf-let _ Init Body] -> (or (l.c-can-unwind? Ctx Init) (l.a-can-unwind? Ctx Body)))

(define l.has-self-tail-c?
  [direct-call Target _ true] Name -> (= Target Name)
  [if _ C A] Name -> (or (l.has-self-tail? Name C) (l.has-self-tail? Name A))
  _ _ -> false)

(define l.has-self-tail?
  Name [halt C] -> (l.has-self-tail-c? C Name)
  Name [anf-let _ _ Body] -> (l.has-self-tail? Name Body))

(define l.trmc-let?
  FnName [anf-let Name [direct-call Target _ false] [halt [prim cons [HeadAtom [var V]]]]] ->
    (and (= Target FnName)
         (and (= V Name)
              (not (= HeadAtom [var Name]))))
  _ _ -> false)

(define l.trmc-combine
  -1 _ -> -1
  _ -1 -> -1
  A B -> (+ A B))

(define l.trmc-count-c
  Ctx FnName [direct-call Target _ Tail?] InTail? InTry? ->
    (if (= Target FnName)
        (if (and Tail? (and InTail? (not InTry?))) 0 -1)
        (if (and (l.ctx-deep? Ctx)
                 (>= (d.get (l.ctx-user-idx Ctx) Target -1) 0))
            -1
            0))
  Ctx _ [closure-call _ _ _] _ _ -> (if (l.ctx-deep? Ctx) -1 0)
  Ctx _ [prim thaw _] _ _ -> (if (l.ctx-deep? Ctx) -1 0)
  Ctx FnName [if _ C A] InTail? InTry? ->
    (l.trmc-combine (l.trmc-count-a Ctx FnName C InTail? InTry?)
                    (l.trmc-count-a Ctx FnName A InTail? InTry?))
  Ctx FnName [try Body _ HBody] InTail? InTry? ->
    (let B (l.trmc-count-a Ctx FnName Body false true)
         H (if (= HBody *none*) 0 (l.trmc-count-a Ctx FnName HBody InTail? InTry?))
      (l.trmc-combine B H))
  _ _ _ _ _ -> 0)

(define l.trmc-count-a
  Ctx FnName [halt C] InTail? InTry? ->
    (l.trmc-count-c Ctx FnName C InTail? InTry?)
  Ctx FnName [anf-let Name [direct-call Target _ false] [halt [prim cons [HeadAtom [var V]]]]] InTail? InTry? ->
    (if (and InTail?
             (and (not InTry?)
                  (and (= Target FnName)
                       (and (= V Name)
                            (not (= HeadAtom [var Name]))))))
        1
        (let C1 (l.trmc-count-c Ctx FnName [direct-call Target [] false] false InTry?)
             C2 (l.trmc-count-a Ctx FnName [halt [prim cons [HeadAtom [var V]]]] InTail? InTry?)
          (l.trmc-combine C1 C2)))
  Ctx FnName [anf-let _ Init Body] InTail? InTry? ->
    (l.trmc-combine (l.trmc-count-c Ctx FnName Init false InTry?)
                    (l.trmc-count-a Ctx FnName Body InTail? InTry?))
  _ _ _ _ _ -> -1)

(define l.can-use-trmc?
  Ctx [fn Name Kind Params HasEnv? Body] ->
    (if (or (l.ctx-dyn? Ctx)
            (or HasEnv?
                (or (= (p.len Params) 0)
                    (= Kind main))))
        false
        (> (l.trmc-count-a Ctx Name Body true false) 0)))

(define l.cf-atom
  [var X] BoundD Seen Out _ ->
    (if (or (> (d.get BoundD X 0) 0) (d.has? Seen X))
        true
        (do (shen.dict-> Seen X true) (vb.push Out X) true))
  [env-ref _ _] _ _ _ EnvFlag -> (address-> EnvFlag 0 true)
  _ _ _ _ _ -> true)

(define l.cf-atoms
  [] _ _ _ _ -> true
  [A | Rest] BoundD Seen Out EnvFlag ->
    (do (l.cf-atom A BoundD Seen Out EnvFlag)
        (l.cf-atoms Rest BoundD Seen Out EnvFlag)))

(define l.cf-test
  [test-atom A] BoundD Seen Out EF -> (l.cf-atom A BoundD Seen Out EF)
  [test-eq-fast _ L R] BoundD Seen Out EF ->
    (do (l.cf-atom L BoundD Seen Out EF) (l.cf-atom R BoundD Seen Out EF))
  [test-prim _ Args] BoundD Seen Out EF -> (l.cf-atoms Args BoundD Seen Out EF))

(define l.cf-c
  [atom A] BoundD Seen Out EF -> (l.cf-atom A BoundD Seen Out EF)
  [eq-fast _ L R] BoundD Seen Out EF ->
    (do (l.cf-atom L BoundD Seen Out EF) (l.cf-atom R BoundD Seen Out EF))
  [make-closure _ Caps] BoundD Seen Out EF -> (l.cf-atoms Caps BoundD Seen Out EF)
  [prim-call _ Args] BoundD Seen Out EF -> (l.cf-atoms Args BoundD Seen Out EF)
  [direct-call _ Args _] BoundD Seen Out EF -> (l.cf-atoms Args BoundD Seen Out EF)
  [closure-call C A _] BoundD Seen Out EF ->
    (do (l.cf-atom C BoundD Seen Out EF) (l.cf-atom A BoundD Seen Out EF))
  [if Test C A] BoundD Seen Out EF ->
    (do (l.cf-test Test BoundD Seen Out EF)
        (l.cf-a C BoundD Seen Out EF)
        (l.cf-a A BoundD Seen Out EF))
  [try-inline Body ErrVar HBody HExpr] BoundD Seen Out EF ->
    (do (l.cf-a Body BoundD Seen Out EF)
        (if (not (= HBody *none*))
            (if (= ErrVar *none*)
                (l.cf-a HBody BoundD Seen Out EF)
                (do (p3.bound-inc BoundD ErrVar)
                    (l.cf-a HBody BoundD Seen Out EF)
                    (p3.bound-dec BoundD ErrVar)))
            true)
        (if (not (= HExpr *none*))
            (l.cf-atom HExpr BoundD Seen Out EF)
            true)))

(define l.cf-a
  [halt C] BoundD Seen Out EF -> (l.cf-c C BoundD Seen Out EF)
  [anf-let X Init Body] BoundD Seen Out EF ->
    (do (l.cf-c Init BoundD Seen Out EF)
        (p3.bound-inc BoundD X)
        (l.cf-a Body BoundD Seen Out EF)
        (p3.bound-dec BoundD X)))

(define l.collect-free-a
  AExpr Bound ->
    (let BoundD (shen.dict 32)
         Seen (shen.dict 32)
         Out (vb.new 8)
         EnvFlag (absvector 1)
      (do (p3.bound-init Bound BoundD)
          (address-> EnvFlag 0 false)
          (l.cf-a AExpr BoundD Seen Out EnvFlag)
          [(<-address EnvFlag 0) (vb.to-list Out)])))

(define l.collect-free-atom
  Atom ->
    (let BoundD (shen.dict 8)
         Seen (shen.dict 16)
         Out (vb.new 4)
         EnvFlag (absvector 1)
      (do (address-> EnvFlag 0 false)
          (l.cf-atom Atom BoundD Seen Out EnvFlag)
          [(<-address EnvFlag 0) (vb.to-list Out)])))

\\ ============================================================================
\\ Function Lowering State:
\\ FSt vector (12 slots):
\\  0: Ctx      1: FnName    2: ParamCount   3: LocalsVB
\\  4: LMapDict 5: BodyBB    6: AllowSelf?   7: LoopDepth
\\  8: CanUnwind?  9: ConsCacheStack  10: KnownConsStack  11: TmpClosSlot
\\ ============================================================================

(define l.mk-fst
  Ctx FnName PCount LMap AllowSelf? ->
    (let F (absvector 17)
      (do (address-> F 0 Ctx)
          (address-> F 1 FnName)
          (address-> F 2 PCount)
          (address-> F 3 (vb.new 16))
          (address-> F 4 LMap)
          (address-> F 5 (bb.new 128))
          (address-> F 6 AllowSelf?)
          (address-> F 7 0)
          (address-> F 8 false)
          (address-> F 9 [(shen.dict 8)])
          (address-> F 10 [(shen.dict 4)])
          (address-> F 11 -1)
          (address-> F 12 false)
          (address-> F 13 -1)
          (address-> F 14 -1)
          (address-> F 15 -1)
          (address-> F 16 -1)
          F)))

(define l.fst-ctx        F -> (<-address F 0))
(define l.fst-name       F -> (<-address F 1))
(define l.fst-pcount     F -> (<-address F 2))
(define l.fst-locs       F -> (<-address F 3))
(define l.fst-lmap       F -> (<-address F 4))
(define l.fst-bb         F -> (<-address F 5))
(define l.fst-self?      F -> (<-address F 6))
(define l.fst-ldepth     F -> (<-address F 7))
(define l.fst-can-unwind? F -> (<-address F 8))

(define l.fst-set-can-unwind
  F Flag -> (address-> F 8 Flag))

(define l.fst-trmc?      F -> (<-address F 12))
(define l.fst-trmc-head  F -> (<-address F 13))
(define l.fst-trmc-prev  F -> (<-address F 14))
(define l.fst-trmc-cell  F -> (<-address F 15))
(define l.fst-trmc-res   F -> (<-address F 16))

(define l.fst-set-trmc
  F HeadLoc PrevLoc CellLoc ResLoc ->
    (do (address-> F 12 true)
        (address-> F 13 HeadLoc)
        (address-> F 14 PrevLoc)
        (address-> F 15 CellLoc)
        (address-> F 16 ResLoc)))

(define l.fst-inc-ldepth
  F -> (address-> F 7 (+ (<-address F 7) 1)))

(define l.fst-dec-ldepth
  F -> (address-> F 7 (- (<-address F 7) 1)))

(define l.fst-push-cc
  F -> (address-> F 9 [(shen.dict 8) | (<-address F 9)]))

(define l.fst-pop-cc
  F -> (address-> F 9 (tl (<-address F 9))))

(define l.fst-cc-lookup-h
  [] _ -> -1
  [D | Rest] Key -> (let Hit (d.get D Key -1)
                      (if (>= Hit 0) Hit (l.fst-cc-lookup-h Rest Key))))

(define l.fst-cc-lookup
  F Key -> (l.fst-cc-lookup-h (<-address F 9) Key))

(define l.fst-cc-set
  F Key Loc -> (shen.dict-> (hd (<-address F 9)) Key Loc))

(define l.fst-push-kc
  F OptKey -> (let D (shen.dict 4)
                (do (if (>= OptKey 0) (shen.dict-> D OptKey true) true)
                    (address-> F 10 [D | (<-address F 10)]))))

(define l.fst-pop-kc
  F -> (address-> F 10 (tl (<-address F 10))))

(define l.fst-kc-h?
  [] _ -> false
  [D | Rest] Key -> (if (d.has? D Key) true (l.fst-kc-h? Rest Key)))

(define l.fst-kc?
  F Key -> (l.fst-kc-h? (<-address F 10) Key))

(define l.fst-get-tmp-clos
  F -> (let Cur (<-address F 11)
         (if (>= Cur 0)
             Cur
             (let Loc (l.alloc-local F *none* [ref-null (w.ty-closure)])
               (do (address-> F 11 Loc) Loc)))))

(define l.alloc-local
  F Name Ty ->
    (let Locs (l.fst-locs F)
         Idx (+ (l.fst-pcount F) (vb.len Locs))
      (do (vb.push Locs Ty)
            (if (not (= Name *none*))
                (shen.dict-> (l.fst-lmap F) Name Idx)
                true)
            Idx)))

(define l.get-local
  F Name ->
    (let Hit (d.get (l.fst-lmap F) Name -1)
      (if (>= Hit 0)
          Hit
          (simple-error (cn "lower: unbound local " (str Name))))))

\\ ============================================================================
\\ Atom, Primitive, Test, Zero-Throw Try, & Control-Flow Lowering
\\ ============================================================================

(define l.emit-atom
  F [nil] -> (w.emit-u (l.fst-bb F) (w.op-global-get) (w.g-nil))
  F [bool true] -> (w.emit-u (l.fst-bb F) (w.op-global-get) (w.g-true))
  F [bool false] -> (w.emit-u (l.fst-bb F) (w.op-global-get) (w.g-false))
  F [num N] ->
    (let B (l.fst-bb F)
      (if (l.is-i31? N)
          (do (w.emit-s B (w.op-i32-const) N)
              (w.emit-gc B (w.gc-ref-i31)))
          (do (w.emit1 B (w.op-f64-const))
              (bb.f64-le B N)
              (w.emit-gc-u B (w.gc-struct-new) (w.ty-float)))))
  F [sym-lit S] ->
    (let Id (l.intern-sym (l.fst-ctx F) S)
      (w.emit-u (l.fst-bb F) (w.op-global-get) (+ (w.g-base-count) Id)))
  F [str S] ->
    (let Id (l.intern-str (l.fst-ctx F) S)
      (do (w.emit-s (l.fst-bb F) (w.op-i32-const) Id)
          (w.emit-u (l.fst-bb F) (w.op-call) (w.imp-const-str))))
  F [var X] ->
    (w.emit-u (l.fst-bb F) (w.op-local-get) (l.get-local F X))
  F [env-ref Idx _] ->
    (let B (l.fst-bb F)
      (do (w.emit-u B (w.op-local-get) (l.get-local F $env))
          (w.emit-s B (w.op-i32-const) Idx)
          (w.emit-gc-u B (w.gc-array-get) (w.ty-env)))))

(define l.emit-atoms
  _ [] -> true
  F [A | Rest] -> (do (l.emit-atom F A) (l.emit-atoms F Rest)))

(define l.emit-cons-br-on-cast
  F Arg Field ->
    (let B (l.fst-bb F)
         Ctx (l.fst-ctx F)
      (do (w.emit-block-ref B (w.ty-cons))
            (l.emit-atom F Arg)
            (w.emit-br-on-cast-eq B 0 (w.ty-cons))
            (w.emit1 B (w.op-drop))
            (w.emit-s B (w.op-i32-const) (l.err-id Ctx (if (= Field 0) 7 8)))
            (w.emit-u B (w.op-call) (l.rt-idx Ctx 13))
            (w.emit1 B (w.op-drop))
            (w.emit1 B (w.op-unreachable))
          (w.emit1 B (w.op-end)))))

(define l.emit-cons-access
  F [var X] Field ->
    (let B (l.fst-bb F)
         LKey (l.get-local F X)
         Cached (l.fst-cc-lookup F LKey)
      (if (>= Cached 0)
          (do (w.emit-u B (w.op-local-get) Cached)
              (w.emit-gc-uu B (w.gc-struct-get) (w.ty-cons) Field))
          (let CLoc (l.alloc-local F *none* [ref-null (w.ty-cons)])
            (do (l.fst-cc-set F LKey CLoc)
                (if (l.fst-kc? F LKey)
                    (do (w.emit-u B (w.op-local-get) LKey)
                        (w.emit-gc-s B (w.gc-ref-cast) (w.ty-cons)))
                    (l.emit-cons-br-on-cast F [var X] Field))
                (w.emit-u B (w.op-local-tee) CLoc)
                (w.emit-gc-uu B (w.gc-struct-get) (w.ty-cons) Field)))))
  F Arg Field ->
    (let B (l.fst-bb F)
      (do (l.emit-cons-br-on-cast F Arg Field)
          (w.emit-gc-uu B (w.gc-struct-get) (w.ty-cons) Field))))

(define l.emit-inline-addsub
  F IsAdd? A0 A1 ->
    (let B (l.fst-bb F)
         Ctx (l.fst-ctx F)
         La (l.alloc-local F *none* eqref)
         Lb (l.alloc-local F *none* eqref)
         Lr (l.alloc-local F *none* i32)
      (do (l.emit-atom F A0)
                  (w.emit-u B (w.op-local-tee) La)
                  (w.emit-gc-s B (w.gc-ref-test) (w.heap-i31))
                  (l.emit-atom F A1)
                  (w.emit-u B (w.op-local-tee) Lb)
                  (w.emit-gc-s B (w.gc-ref-test) (w.heap-i31))
                  (w.emit1 B (w.op-i32-and))
                  (w.emit2 B (w.op-if) (w.val-eqref))
                    (w.emit-u B (w.op-local-get) La)
                    (w.emit-gc-s B (w.gc-ref-cast) (w.heap-i31))
                    (w.emit-gc B (w.gc-i31-get-s))
                    (w.emit-u B (w.op-local-get) Lb)
                    (w.emit-gc-s B (w.gc-ref-cast) (w.heap-i31))
                    (w.emit-gc B (w.gc-i31-get-s))
                    (w.emit1 B (if IsAdd? (w.op-i32-add) (w.op-i32-sub)))
                    (w.emit-u B (w.op-local-tee) Lr)
                    (w.emit-s B (w.op-i32-const) 1) (w.emit1 B (w.op-i32-shl))
                    (w.emit-s B (w.op-i32-const) 1) (w.emit1 B (w.op-i32-shr-s))
                    (w.emit-u B (w.op-local-get) Lr) (w.emit1 B (w.op-i32-eq))
                    (w.emit2 B (w.op-if) (w.val-eqref))
                      (w.emit-u B (w.op-local-get) Lr)
                      (w.emit-gc B (w.gc-ref-i31))
                    (w.emit1 B (w.op-else))
                      (w.emit-u B (w.op-local-get) Lr)
                      (w.emit1 B (w.op-f64-convert-i32-s))
                      (w.emit-gc-u B (w.gc-struct-new) (w.ty-float))
                    (w.emit1 B (w.op-end))
                  (w.emit1 B (w.op-else))
                    (w.emit-u B (w.op-local-get) La)
                    (w.emit-u B (w.op-local-get) Lb)
                    (w.emit-u B (w.op-call) (l.rt-idx Ctx (if IsAdd? 2 3)))
                  (w.emit1 B (w.op-end)))))

(define l.emit-prim-p1
  F + [A0 A1] -> (l.emit-inline-addsub F true A0 A1)
  F - [A0 A1] -> (l.emit-inline-addsub F false A0 A1)
  F * [A0 A1] -> (do (l.emit-atom F A0) (l.emit-atom F A1) (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 4)))
  F / [A0 A1] -> (do (l.emit-atom F A0) (l.emit-atom F A1) (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 5)))
  F < [A0 A1] -> (do (l.emit-atom F A0) (l.emit-atom F A1) (w.emit-s (l.fst-bb F) (w.op-i32-const) 0) (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 7)))
  F > [A0 A1] -> (do (l.emit-atom F A0) (l.emit-atom F A1) (w.emit-s (l.fst-bb F) (w.op-i32-const) 1) (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 7)))
  F <= [A0 A1] -> (do (l.emit-atom F A0) (l.emit-atom F A1) (w.emit-s (l.fst-bb F) (w.op-i32-const) 2) (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 7)))
  F >= [A0 A1] -> (do (l.emit-atom F A0) (l.emit-atom F A1) (w.emit-s (l.fst-bb F) (w.op-i32-const) 3) (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 7)))
  F = [A0 A1] -> (do (l.emit-atom F A0) (l.emit-atom F A1) (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 8)))
  F cons [A0 A1] -> (do (l.emit-atom F A0) (l.emit-atom F A1) (w.emit-gc-u (l.fst-bb F) (w.gc-struct-new) (w.ty-cons)))
  F hd [A0] -> (l.emit-cons-access F A0 0)
  F tl [A0] -> (l.emit-cons-access F A0 1)
  F cons? [A0] -> (do (l.emit-atom F A0) (w.emit-gc-s (l.fst-bb F) (w.gc-ref-test) (w.ty-cons)) (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 19)))
  F absvector [A0] -> (do (l.emit-atom F A0) (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 14)))
  F <-address [A0 A1] -> (do (l.emit-atom F A0) (l.emit-atom F A1) (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 15)))
  F address-> [A0 A1 A2] -> (do (l.emit-atom F A0) (l.emit-atom F A1) (l.emit-atom F A2) (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 16)))
  F absvector? [A0] -> (do (l.emit-atom F A0) (w.emit-gc-s (l.fst-bb F) (w.gc-ref-test) (w.ty-vec)) (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 19)))
  F Name Args -> (l.emit-prim-p2 F Name Args))

(define l.emit-integer-i32
  F A0 ->
    (let B (l.fst-bb F)
         Tmp (l.alloc-local F *none* eqref)
         FTmp (l.alloc-local F *none* f64)
      (do (l.emit-atom F A0)
          (w.emit-u B (w.op-local-tee) Tmp)
          (w.emit-gc-s B (w.gc-ref-test) (w.heap-i31))
          (w.emit2 B (w.op-if) (w.val-i32))
            (w.emit-s B (w.op-i32-const) 1)
          (w.emit1 B (w.op-else))
            (w.emit-u B (w.op-local-get) Tmp)
            (w.emit-gc-s B (w.gc-ref-test) (w.ty-float))
            (w.emit2 B (w.op-if) (w.val-i32))
              (w.emit-u B (w.op-local-get) Tmp)
              (w.emit-gc-s B (w.gc-ref-cast) (w.ty-float))
              (w.emit-gc-uu B (w.gc-struct-get) (w.ty-float) 0)
              (w.emit-u B (w.op-local-tee) FTmp)
              (w.emit-u B (w.op-local-get) FTmp)
              (w.emit1 B (w.op-f64-sub))
              (w.emit1 B (w.op-f64-const)) (bb.f64-le B 0)
              (w.emit1 B (w.op-f64-eq))
              (w.emit-u B (w.op-local-get) FTmp)
              (w.emit-u B (w.op-local-get) FTmp)
              (w.emit1 B (w.op-f64-trunc))
              (w.emit1 B (w.op-f64-eq))
              (w.emit1 B (w.op-i32-and))
            (w.emit1 B (w.op-else))
              (w.emit-s B (w.op-i32-const) 0)
            (w.emit1 B (w.op-end))
          (w.emit1 B (w.op-end)))))

(define l.emit-hash-i32-finish
  B LimI HI ->
    (do (w.emit-s B (w.op-i32-const) 73244475)
        (w.emit1 B (w.op-i32-mul))
        (w.emit-s B (w.op-i32-const) 2147483647)
        (w.emit1 B (w.op-i32-and))
        (w.emit-u B (w.op-local-get) LimI)
        (w.emit1 B (w.op-i32-rem-u))
        (w.emit-u B (w.op-local-tee) HI)
        (w.emit1 B (w.op-i32-eqz))
        (w.emit2 B (w.op-if) (w.val-i32))
          (w.emit-s B (w.op-i32-const) 1)
        (w.emit1 B (w.op-else))
          (w.emit-u B (w.op-local-get) HI)
        (w.emit1 B (w.op-end))
        (w.emit-gc B (w.gc-ref-i31))))

(define l.emit-hash
  F A0 A1 ->
    (let B (l.fst-bb F)
         KLoc (l.alloc-local F *none* eqref)
         LLoc (l.alloc-local F *none* eqref)
         LimI (l.alloc-local F *none* i32)
         HI (l.alloc-local F *none* i32)
      (do (l.emit-atom F A0)
          (w.emit-u B (w.op-local-set) KLoc)
          (l.emit-atom F A1)
          (w.emit-u B (w.op-local-tee) LLoc)
          (w.emit-gc-s B (w.gc-ref-test) (w.heap-i31))
          (w.emit2 B (w.op-if) (w.val-eqref))
            (w.emit-u B (w.op-local-get) LLoc)
            (w.emit-gc-s B (w.gc-ref-cast) (w.heap-i31))
            (w.emit-gc B (w.gc-i31-get-s))
            (w.emit-u B (w.op-local-tee) LimI)
            (w.emit-s B (w.op-i32-const) 1)
            (w.emit1 B (w.op-i32-gt-s))
            (w.emit2 B (w.op-if) (w.val-eqref))
              (w.emit-u B (w.op-local-get) KLoc)
              (w.emit-gc-s B (w.gc-ref-test) (w.ty-sym))
              (w.emit2 B (w.op-if) (w.val-eqref))
                (w.emit-u B (w.op-local-get) KLoc)
                (w.emit-gc-s B (w.gc-ref-cast) (w.ty-sym))
                (w.emit-gc-uu B (w.gc-struct-get) (w.ty-sym) 0)
                (l.emit-hash-i32-finish B LimI HI)
              (w.emit1 B (w.op-else))
                (w.emit-u B (w.op-local-get) KLoc)
                (w.emit-gc-s B (w.gc-ref-test) (w.heap-i31))
                (w.emit2 B (w.op-if) (w.val-eqref))
                  (w.emit-u B (w.op-local-get) KLoc)
                  (w.emit-gc-s B (w.gc-ref-cast) (w.heap-i31))
                  (w.emit-gc B (w.gc-i31-get-s))
                  (l.emit-hash-i32-finish B LimI HI)
                (w.emit1 B (w.op-else))
                  (w.emit-u B (w.op-local-get) KLoc)
                  (w.emit-u B (w.op-local-get) LLoc)
                  (w.emit-u B (w.op-call) (w.imp-val-hash))
                (w.emit1 B (w.op-end))
              (w.emit1 B (w.op-end))
            (w.emit1 B (w.op-else))
              (w.emit-u B (w.op-local-get) KLoc)
              (w.emit-u B (w.op-local-get) LLoc)
              (w.emit-u B (w.op-call) (w.imp-val-hash))
            (w.emit1 B (w.op-end))
          (w.emit1 B (w.op-else))
            (w.emit-u B (w.op-local-get) KLoc)
            (w.emit-u B (w.op-local-get) LLoc)
            (w.emit-u B (w.op-call) (w.imp-val-hash))
          (w.emit1 B (w.op-end)))))

(define l.emit-str-scan
  F [num M] A1 A2 ->
    (let B (l.fst-bb F)
      (do (w.emit-s B (w.op-i32-const) M)
          (l.emit-atom F A1)
          (l.emit-atom F A2)
          (w.emit-u B (w.op-call) (w.imp-str-scan))))
  F A0 A1 A2 ->
    (let B (l.fst-bb F)
      (do (l.emit-atom F A0)
          (w.emit-gc-s B (w.gc-ref-cast) (w.heap-i31))
          (w.emit-gc B (w.gc-i31-get-s))
          (l.emit-atom F A1)
          (l.emit-atom F A2)
          (w.emit-u B (w.op-call) (w.imp-str-scan)))))

(define l.sym-vals-cap
  SymCount -> (if (> (* SymCount 2) 16384) (* SymCount 2) 16384))

(define l.emit-global-set-fast
  F [sym-lit S] A1 ->
    (let Ctx (l.fst-ctx F)
         B (l.fst-bb F)
         GSymVals (l.ctx-g-sym-vals Ctx)
      (if (and (not (l.ctx-dyn? Ctx))
               (< (l.intern-sym Ctx S) (l.sym-vals-cap (tbl.len (l.ctx-sym-tbl Ctx)))))
          (let Sid (l.intern-sym Ctx S)
               VLoc (l.alloc-local F *none* eqref)
            (do (w.emit-u B (w.op-global-get) GSymVals)
                (w.emit-s B (w.op-i32-const) Sid)
                (l.emit-atom F A1)
                (w.emit-u B (w.op-local-tee) VLoc)
                (w.emit-gc-u B (w.gc-array-set) (w.ty-vec))
                (w.emit-u B (w.op-local-get) VLoc)))
          (l.emit-global-set-dyn F [sym-lit S] A1)))
  F A0 A1 -> (l.emit-global-set-dyn F A0 A1))

(define l.emit-global-set-dyn
  F A0 A1 ->
    (let Ctx (l.fst-ctx F)
         B (l.fst-bb F)
         GSymVals (l.ctx-g-sym-vals Ctx)
         SLoc (l.alloc-local F *none* eqref)
         VLoc (l.alloc-local F *none* eqref)
         IdLoc (l.alloc-local F *none* i32)
      (do (l.emit-atom F A0) (w.emit-u B (w.op-local-set) SLoc)
          (l.emit-atom F A1) (w.emit-u B (w.op-local-set) VLoc)
          (w.emit-u B (w.op-local-get) SLoc)
          (w.emit-gc-s B (w.gc-ref-test) (w.ty-sym))
          (w.emit2 B (w.op-if) (w.val-eqref))
            (w.emit-u B (w.op-local-get) SLoc)
            (w.emit-gc-s B (w.gc-ref-cast) (w.ty-sym))
            (w.emit-gc-uu B (w.gc-struct-get) (w.ty-sym) 0)
            (w.emit-u B (w.op-local-tee) IdLoc)
            (w.emit-u B (w.op-global-get) GSymVals)
            (w.emit-gc B (w.gc-array-len))
            (w.emit1 B (w.op-i32-lt-u))
            (w.emit2 B (w.op-if) (w.val-eqref))
              (w.emit-u B (w.op-global-get) GSymVals)
              (w.emit-u B (w.op-local-get) IdLoc)
              (w.emit-u B (w.op-local-get) VLoc)
              (w.emit-gc-u B (w.gc-array-set) (w.ty-vec))
              (w.emit-u B (w.op-local-get) VLoc)
            (w.emit1 B (w.op-else))
              (w.emit-u B (w.op-local-get) SLoc)
              (w.emit-u B (w.op-local-get) VLoc)
              (w.emit-u B (w.op-call) (w.imp-global-set))
            (w.emit1 B (w.op-end))
          (w.emit1 B (w.op-else))
            (w.emit-u B (w.op-local-get) SLoc)
            (w.emit-u B (w.op-local-get) VLoc)
            (w.emit-u B (w.op-call) (w.imp-global-set))
          (w.emit1 B (w.op-end)))))

(define l.emit-global-get-fast
  F [sym-lit S] ->
    (let Ctx (l.fst-ctx F)
         B (l.fst-bb F)
         GSymVals (l.ctx-g-sym-vals Ctx)
      (if (and (not (l.ctx-dyn? Ctx))
               (< (l.intern-sym Ctx S) (l.sym-vals-cap (tbl.len (l.ctx-sym-tbl Ctx)))))
          (let Sid (l.intern-sym Ctx S)
            (do (w.emit2 B (w.op-block) (w.val-eqref))
                  (w.emit-u B (w.op-global-get) GSymVals)
                  (w.emit-s B (w.op-i32-const) Sid)
                  (w.emit-gc-u B (w.gc-array-get) (w.ty-vec))
                  (w.emit-u B (w.op-br-on-non-null) 0)
                  (l.emit-atom F [sym-lit S])
                  (w.emit-u B (w.op-call) (w.imp-global-get))
                (w.emit1 B (w.op-end))))
          (l.emit-global-get-dyn F [sym-lit S] (w.imp-global-get) false)))
  F A0 -> (l.emit-global-get-dyn F A0 (w.imp-global-get) false))

(define l.emit-global-get-dyn
  F A0 FallbackImp DirectRet? ->
    (let Ctx (l.fst-ctx F)
         B (l.fst-bb F)
         GSymVals (l.ctx-g-sym-vals Ctx)
         SLoc (l.alloc-local F *none* eqref)
         IdLoc (l.alloc-local F *none* i32)
      (do (w.emit2 B (w.op-block) (w.val-eqref))
            (l.emit-atom F A0)
            (w.emit-u B (w.op-local-tee) SLoc)
            (w.emit-gc-s B (w.gc-ref-test) (w.ty-sym))
            (w.emit2 B (w.op-if) (w.val-void))
              (w.emit-u B (w.op-local-get) SLoc)
              (w.emit-gc-s B (w.gc-ref-cast) (w.ty-sym))
              (w.emit-gc-uu B (w.gc-struct-get) (w.ty-sym) 0)
              (w.emit-u B (w.op-local-tee) IdLoc)
              (w.emit-u B (w.op-global-get) GSymVals)
              (w.emit-gc B (w.gc-array-len))
              (w.emit1 B (w.op-i32-lt-u))
              (w.emit2 B (w.op-if) (w.val-void))
                (w.emit-u B (w.op-global-get) GSymVals)
                (w.emit-u B (w.op-local-get) IdLoc)
                (w.emit-gc-u B (w.gc-array-get) (w.ty-vec))
                (if DirectRet?
                    (w.emit-u B (w.op-br) 2)
                    (w.emit-u B (w.op-br-on-non-null) 2))
              (w.emit1 B (w.op-end))
            (w.emit1 B (w.op-end))
            (w.emit-u B (w.op-local-get) SLoc)
            (w.emit-u B (w.op-call) FallbackImp)
          (w.emit1 B (w.op-end)))))

(define l.emit-prim-p2
  F number? [A0] ->
    (let B (l.fst-bb F)
         Tmp (l.alloc-local F *none* eqref)
      (do (l.emit-atom F A0)
            (w.emit-u B (w.op-local-tee) Tmp)
            (w.emit-gc-s B (w.gc-ref-test) (w.heap-i31))
            (w.emit-u B (w.op-local-get) Tmp)
            (w.emit-gc-s B (w.gc-ref-test) (w.ty-float))
            (w.emit1 B (w.op-i32-or))
            (w.emit-u B (w.op-call) (l.rt-idx (l.fst-ctx F) 19))))
  F string? [A0] -> (do (l.emit-atom F A0) (w.emit-gc-s (l.fst-bb F) (w.gc-ref-test) (w.ty-str)) (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 19)))
  F symbol? [A0] -> (do (l.emit-atom F A0) (w.emit-gc-s (l.fst-bb F) (w.gc-ref-test) (w.ty-sym)) (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 19)))
  F empty? [A0] -> (do (l.emit-atom F A0) (w.emit-u (l.fst-bb F) (w.op-global-get) (w.g-nil)) (w.emit1 (l.fst-bb F) (w.op-ref-eq)) (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 19)))
  F not [A0] -> (do (l.emit-atom F A0) (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 11)) (w.emit1 (l.fst-bb F) (w.op-i32-eqz)) (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 19)))
  F integer? [A0] -> (do (l.emit-integer-i32 F A0) (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 19)))
  F hash [A0 A1] -> (l.emit-hash F A0 A1)
  F shen-wasm.str-scan [A0 A1 A2] -> (l.emit-str-scan F A0 A1 A2)
  F cn [A0 A1] -> (do (l.emit-atom F A0) (l.emit-atom F A1) (w.emit-u (l.fst-bb F) (w.op-call) (w.imp-str-cn)))
  F pos [A0 A1] -> (do (l.emit-atom F A0) (l.emit-atom F A1) (w.emit-u (l.fst-bb F) (w.op-call) (w.imp-str-pos)))
  F tlstr [A0] -> (do (l.emit-atom F A0) (w.emit-u (l.fst-bb F) (w.op-call) (w.imp-str-tlstr)))
  F str [A0] -> (do (l.emit-atom F A0) (w.emit-u (l.fst-bb F) (w.op-call) (w.imp-val-to-str)))
  F string->n [A0] -> (do (l.emit-atom F A0) (w.emit-u (l.fst-bb F) (w.op-call) (w.imp-str-to-n)))
  F n->string [A0] -> (do (l.emit-atom F A0) (w.emit-u (l.fst-bb F) (w.op-call) (w.imp-n-to-str)))
  F intern [A0] -> (do (l.emit-atom F A0) (w.emit-u (l.fst-bb F) (w.op-call) (w.imp-intern)))
  F set [A0 A1] -> (l.emit-global-set-fast F A0 A1)
  F value [A0] -> (l.emit-global-get-fast F A0)
  F thaw [A0] -> (do (l.emit-atom F A0) (w.emit-u (l.fst-bb F) (w.op-global-get) (w.g-nil)) (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 10)))
  F eval-kl [A0] -> (do (l.emit-atom F A0) (w.emit-u (l.fst-bb F) (w.op-call) (w.imp-eval-kl)))
  F simple-error [A0] -> (do (l.emit-atom F A0) (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 12)))
  F error-to-string [A0] -> (do (l.emit-atom F A0) (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 17)))
  F get-time [A0] -> (do (l.emit-atom F A0) (w.emit-u (l.fst-bb F) (w.op-call) (w.imp-get-time)))
  F pr [A0 A1] -> (do (w.emit-s (l.fst-bb F) (w.op-i32-const) 1) (l.emit-atom F A0) (l.emit-atom F A1) (w.emit-u (l.fst-bb F) (w.op-call) (w.imp-io-op)))
  F write-string [A0 A1] -> (do (w.emit-s (l.fst-bb F) (w.op-i32-const) 1) (l.emit-atom F A0) (l.emit-atom F A1) (w.emit-u (l.fst-bb F) (w.op-call) (w.imp-io-op)))
  F write-byte [A0 A1] -> (do (w.emit-s (l.fst-bb F) (w.op-i32-const) 2) (l.emit-atom F A0) (l.emit-atom F A1) (w.emit-u (l.fst-bb F) (w.op-call) (w.imp-io-op)))
  F read-byte [A0] -> (do (w.emit-s (l.fst-bb F) (w.op-i32-const) 3) (l.emit-atom F A0) (w.emit-u (l.fst-bb F) (w.op-global-get) (w.g-nil)) (w.emit-u (l.fst-bb F) (w.op-call) (w.imp-io-op)))
  F open [A0 A1] -> (do (w.emit-s (l.fst-bb F) (w.op-i32-const) 4) (l.emit-atom F A0) (l.emit-atom F A1) (w.emit-u (l.fst-bb F) (w.op-call) (w.imp-io-op)))
  F close [A0] -> (do (w.emit-s (l.fst-bb F) (w.op-i32-const) 5) (l.emit-atom F A0) (w.emit-u (l.fst-bb F) (w.op-global-get) (w.g-nil)) (w.emit-u (l.fst-bb F) (w.op-call) (w.imp-io-op)))
  F Name _ -> (simple-error (cn "lower: unsupported primitive " (str Name))))

(define l.emit-prim
  F Name Args -> (l.emit-prim-p1 F Name Args))

(define l.emit-cmp-test-i32
  F CmpCode I32Op A0 [num N] ->
    (if (and (l.is-i31? N) (not (= (hd A0) num)))
        (let B (l.fst-bb F)
          (do (l.emit-atom F A0)
              (w.emit-gc-s B (w.gc-ref-test) (w.heap-i31))
              (w.emit2 B (w.op-if) (w.val-i32))
                (l.emit-atom F A0)
                (w.emit-gc-s B (w.gc-ref-cast) (w.heap-i31))
                (w.emit-gc B (w.gc-i31-get-s))
                (w.emit-s B (w.op-i32-const) N)
                (w.emit1 B I32Op)
              (w.emit1 B (w.op-else))
                (l.emit-atom F A0)
                (l.emit-atom F [num N])
                (w.emit-s B (w.op-i32-const) CmpCode)
                (w.emit-u B (w.op-call) (l.rt-idx (l.fst-ctx F) 6))
              (w.emit1 B (w.op-end))))
        (do (l.emit-atom F A0) (l.emit-atom F [num N])
            (w.emit-s (l.fst-bb F) (w.op-i32-const) CmpCode)
            (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 6))))
  F CmpCode _ A0 A1 ->
    (do (l.emit-atom F A0) (l.emit-atom F A1)
        (w.emit-s (l.fst-bb F) (w.op-i32-const) CmpCode)
        (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 6))))

(define l.emit-test-i32
  F [test-atom A] ->
    (do (l.emit-atom F A)
        (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 11)))
  F [test-eq-fast _ L R] ->
    (do (l.emit-atom F L)
        (l.emit-atom F R)
        (w.emit1 (l.fst-bb F) (w.op-ref-eq)))
  F [test-prim = [A0 A1]] ->
    (do (l.emit-atom F A0) (l.emit-atom F A1) (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 9)))
  F [test-prim < [A0 A1]] -> (l.emit-cmp-test-i32 F 0 (w.op-i32-lt-s) A0 A1)
  F [test-prim > [A0 A1]] -> (l.emit-cmp-test-i32 F 1 (w.op-i32-gt-s) A0 A1)
  F [test-prim <= [A0 A1]] -> (l.emit-cmp-test-i32 F 2 (w.op-i32-le-s) A0 A1)
  F [test-prim >= [A0 A1]] -> (l.emit-cmp-test-i32 F 3 (w.op-i32-ge-s) A0 A1)
  F [test-prim cons? [A0]] ->
    (do (l.emit-atom F A0) (w.emit-gc-s (l.fst-bb F) (w.gc-ref-test) (w.ty-cons)))
  F [test-prim absvector? [A0]] ->
    (do (l.emit-atom F A0) (w.emit-gc-s (l.fst-bb F) (w.gc-ref-test) (w.ty-vec)))
  F [test-prim string? [A0]] ->
    (do (l.emit-atom F A0) (w.emit-gc-s (l.fst-bb F) (w.gc-ref-test) (w.ty-str)))
  F [test-prim symbol? [A0]] ->
    (do (l.emit-atom F A0) (w.emit-gc-s (l.fst-bb F) (w.gc-ref-test) (w.ty-sym)))
  F [test-prim empty? [A0]] ->
    (do (l.emit-atom F A0) (w.emit-u (l.fst-bb F) (w.op-global-get) (w.g-nil)) (w.emit1 (l.fst-bb F) (w.op-ref-eq)))
  F [test-prim not [A0]] ->
    (do (l.emit-atom F A0) (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 11)) (w.emit1 (l.fst-bb F) (w.op-i32-eqz)))
  F [test-prim integer? [A0]] ->
    (l.emit-integer-i32 F A0)
  F [test-prim number? [A0]] ->
    (let B (l.fst-bb F)
         Tmp (l.alloc-local F *none* eqref)
      (do (l.emit-atom F A0)
            (w.emit-u B (w.op-local-tee) Tmp)
            (w.emit-gc-s B (w.gc-ref-test) (w.heap-i31))
            (w.emit-u B (w.op-local-get) Tmp)
            (w.emit-gc-s B (w.gc-ref-test) (w.ty-float))
            (w.emit1 B (w.op-i32-or)))))

\\ ---- Zero-Throw Local-Branch trap-error Shortcut ----

(define l.emit-null-branch
  F HBody Tail? ->
    (let B (l.fst-bb F)
         ResLoc (l.alloc-local F *none* eqref)
      (do (w.emit-u B (w.op-local-tee) ResLoc)
            (w.emit1 B (w.op-ref-is-null))
            (w.emit2 B (w.op-if) (w.val-eqref))
              (l.fst-inc-ldepth F)
              (l.emit-a F HBody Tail?)
              (l.fst-dec-ldepth F)
            (w.emit1 B (w.op-else))
              (w.emit-u B (w.op-local-get) ResLoc)
            (w.emit1 B (w.op-end)))))

(define l.try-zero-throw?
  F Body ErrVar HBody Tail? ->
    (if (or (= HBody *none*)
            (and (not (= ErrVar *none*)) (p6.uses-a? HBody ErrVar)))
        false
        (l.match-zero-throw F Body HBody Tail?)))

(define l.match-zero-throw
  F [anf-let T [prim-call pos [S I]] [halt [prim-call string->n [[var T]]]]] HBody Tail? ->
    (do (l.emit-atom F S)
        (l.emit-atom F I)
        (w.emit-u (l.fst-bb F) (w.op-call) (w.imp-str-try-byte-at))
        (l.emit-null-branch F HBody Tail?)
        true)
  F [halt [prim-call <-address [V I]]] HBody Tail? ->
    (do (l.emit-atom F V)
        (l.emit-atom F I)
        (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 39))
        (l.emit-null-branch F HBody Tail?)
        true)
  F [halt [prim-call value [Sym]]] HBody Tail? ->
    (do (l.emit-global-get-dyn F Sym (w.imp-global-try-get) true)
        (l.emit-null-branch F HBody Tail?)
        true)
  F [halt [prim-call pos [S I]]] HBody Tail? ->
    (do (l.emit-atom F S)
        (l.emit-atom F I)
        (w.emit-u (l.fst-bb F) (w.op-call) (w.imp-str-try-pos))
        (l.emit-null-branch F HBody Tail?)
        true)
  F [halt [prim-call tlstr [S]]] HBody Tail? ->
    (do (l.emit-atom F S)
        (w.emit-u (l.fst-bb F) (w.op-call) (w.imp-str-try-tlstr))
        (l.emit-null-branch F HBody Tail?)
        true)
  F [halt [prim-call string->n [S]]] HBody Tail? ->
    (do (l.emit-atom F S)
        (w.emit-u (l.fst-bb F) (w.op-call) (w.imp-str-try-to-n))
        (l.emit-null-branch F HBody Tail?)
        true)
  F [halt [prim-call hd [X]]] HBody Tail? ->
    (l.emit-cons-zero-throw F X 0 HBody Tail?)
  F [halt [prim-call tl [X]]] HBody Tail? ->
    (l.emit-cons-zero-throw F X 1 HBody Tail?)
  F [halt [prim-call simple-error [_]]] HBody Tail? ->
    (do (l.emit-a F HBody Tail?)
        true)
  _ _ _ _ -> false)

(define l.emit-cons-zero-throw
  F X Field HBody Tail? ->
    (let B (l.fst-bb F)
         Tmp (l.alloc-local F *none* eqref)
      (do (l.emit-atom F X)
            (w.emit-u B (w.op-local-tee) Tmp)
            (w.emit-gc-s B (w.gc-ref-test) (w.ty-cons))
            (w.emit2 B (w.op-if) (w.val-eqref))
              (w.emit-u B (w.op-local-get) Tmp)
              (w.emit-gc-s B (w.gc-ref-cast) (w.ty-cons))
              (w.emit-gc-uu B (w.gc-struct-get) (w.ty-cons) Field)
            (w.emit1 B (w.op-else))
              (l.fst-inc-ldepth F)
              (l.emit-a F HBody Tail?)
              (l.fst-dec-ldepth F)
            (w.emit1 B (w.op-end))
            true)))

\\ ============================================================================
\\ Deep-Call Fuel + $UNWIND Continuation & Join Factoring (O(N) Linear Size)
\\ ============================================================================

(define l.emit-pack-env
  F NeedsEnv? CapVars ->
    (let B (l.fst-bb F)
         Total (+ (if NeedsEnv? 1 0) (p.len CapVars))
      (if (= Total 0)
            (w.emit-s B (w.op-ref-null) (w.ty-env))
            (do (if NeedsEnv?
                    (w.emit-u B (w.op-local-get) (l.get-local F $env))
                    true)
                (l.emit-pack-vars F CapVars)
                (w.emit-gc-uu B (w.gc-array-new-fixed) (w.ty-env) Total)))))

(define l.emit-pack-vars
  _ [] -> true
  F [V | Rest] ->
    (do (w.emit-u (l.fst-bb F) (w.op-local-get) (l.get-local F V))
        (l.emit-pack-vars F Rest)))

(define l.emit-unpack-caps
  _ _ [] _ -> true
  F B [V | Rest] Idx ->
    (let Loc (l.alloc-local F V eqref)
      (do (w.emit-u B (w.op-local-get) 0)
          (w.emit-s B (w.op-i32-const) Idx)
          (w.emit-gc-u B (w.gc-array-get) (w.ty-env))
          (w.emit-u B (w.op-local-set) Loc)
          (l.emit-unpack-caps F B Rest (+ Idx 1)))))

(define l.emit-push-env-slots
  _ _ [] _ -> true
  B Idx [_ | Rest] EnvSlot ->
    (do (w.emit-u B (w.op-local-get) EnvSlot)
        (w.emit-s B (w.op-i32-const) Idx)
        (w.emit-gc-u B (w.gc-array-get) (w.ty-env))
        (l.emit-push-env-slots B (+ Idx 1) Rest EnvSlot)))

(define l.bind-params-map
  [] _ _ -> true
  [P | Rest] Idx Map ->
    (do (shen.dict-> Map P Idx)
        (l.bind-params-map Rest (+ Idx 1) Map)))

(define l.build-join-and-cont
  Ctx ResumeVar NeedsEnv? CapVars ContBody ->
    (let JoinSlot (l.alloc-aux-slot Ctx)
         JoinFnIdx (+ (l.ctx-aux-base Ctx) JoinSlot)
         JMap (shen.dict 32)
         P0 (if NeedsEnv? (do (shen.dict-> JMap $env 0) 1) 0)
         _ (l.bind-params-map CapVars P0 JMap)
         P1 (+ P0 (p.len CapVars))
         PCount (if (= ResumeVar *none*)
                                P1
                                (do (shen.dict-> JMap ResumeVar P1) (+ P1 1)))
         JParams (let Base (l.repeat (+ (p.len CapVars)
                                                      (if (= ResumeVar *none*) 0 1))
                                                   eqref)
                                 (if NeedsEnv? [[ref-null (w.ty-env)] | Base] Base))
         JF (l.mk-fst Ctx *join* PCount JMap false)
      (do (l.emit-a JF ContBody true)
                          (w.emit1 (l.fst-bb JF) (w.op-end))
                          (l.set-aux-fn Ctx JoinSlot
                            (l.mk-wfunc "" JParams [eqref] (vb.to-list (l.fst-locs JF)) (l.fst-bb JF) false))
                          (let ContSlot (l.alloc-aux-slot Ctx)
                               ContFnIdx (+ (l.ctx-aux-base Ctx) ContSlot)
                               KB (bb.new 48)
                            (do (if NeedsEnv?
                                        (do (w.emit-u KB (w.op-local-get) 0)
                                            (w.emit-s KB (w.op-i32-const) 0)
                                            (w.emit-gc-u KB (w.gc-array-get) (w.ty-env))
                                            (w.emit-gc-s KB (w.gc-ref-cast-null) (w.ty-env)))
                                        true)
                                    (l.emit-push-env-slots KB (if NeedsEnv? 1 0) CapVars 0)
                                    (if (not (= ResumeVar *none*))
                                        (w.emit-u KB (w.op-local-get) 1)
                                        true)
                                    (w.emit-u KB (w.op-return-call) JoinFnIdx)
                                    (w.emit1 KB (w.op-end))
                                    (l.set-aux-fn Ctx ContSlot
                                      (l.mk-wfunc "" [[ref-null (w.ty-env)] eqref] [eqref] [] KB true))
                                    [JoinFnIdx ContFnIdx])))))

(define l.build-leaf-cont
  Ctx ResumeVar NeedsEnv? CapVars ContBody ->
    (let Slot (l.alloc-aux-slot Ctx)
         FnIdx (+ (l.ctx-aux-base Ctx) Slot)
         KMap (shen.dict 32)
      (do (if (not (= ResumeVar *none*)) (shen.dict-> KMap ResumeVar 1) true)
              (let KF (l.mk-fst Ctx *cont* 2 KMap false)
                   KB (l.fst-bb KF)
                (do (if NeedsEnv?
                          (let PLoc (l.alloc-local KF $env [ref-null (w.ty-env)])
                            (do (w.emit-u KB (w.op-local-get) 0)
                                (w.emit-s KB (w.op-i32-const) 0)
                                (w.emit-gc-u KB (w.gc-array-get) (w.ty-env))
                                (w.emit-gc-s KB (w.gc-ref-cast-null) (w.ty-env))
                                (w.emit-u KB (w.op-local-set) PLoc)))
                          true)
                      (l.emit-unpack-caps KF KB CapVars (if NeedsEnv? 1 0))
                      (l.emit-a KF ContBody true)
                      (w.emit1 KB (w.op-end))
                      (l.set-aux-fn Ctx Slot
                        (l.mk-wfunc "" [[ref-null (w.ty-env)] eqref] [eqref] (vb.to-list (l.fst-locs KF)) KB true))
                      FnIdx)))))

(define l.build-catch-expr-cont
  Ctx NeedsEnv? CapVars HAtom ->
    (let Slot (l.alloc-aux-slot Ctx)
         FnIdx (+ (l.ctx-aux-base Ctx) Slot)
         KF (l.mk-fst Ctx *catch* 2 (shen.dict 16) false)
         KB (l.fst-bb KF)
      (do (if NeedsEnv?
                    (let PLoc (l.alloc-local KF $env [ref-null (w.ty-env)])
                      (do (w.emit-u KB (w.op-local-get) 0)
                          (w.emit-s KB (w.op-i32-const) 0)
                          (w.emit-gc-u KB (w.gc-array-get) (w.ty-env))
                          (w.emit-gc-s KB (w.gc-ref-cast-null) (w.ty-env))
                          (w.emit-u KB (w.op-local-set) PLoc)))
                    true)
                (l.emit-unpack-caps KF KB CapVars (if NeedsEnv? 1 0))
                (l.emit-atom KF HAtom)
                (w.emit-u KB (w.op-local-get) 1)
                (w.emit-u KB (w.op-return-call) (l.rt-idx Ctx 10))
                (w.emit1 KB (w.op-end))
                (l.set-aux-fn Ctx Slot
                  (l.mk-wfunc "" [[ref-null (w.ty-env)] eqref] [eqref] (vb.to-list (l.fst-locs KF)) KB true))
                FnIdx)))

\\ ============================================================================
\\ CExpr & AExpr Emission
\\ ============================================================================

(define l.emit-self-tail-sets
  _ _ [] -> true
  B Idx [Tmp | Rest] ->
    (do (w.emit-u B (w.op-local-get) Tmp)
        (w.emit-u B (w.op-local-set) Idx)
        (l.emit-self-tail-sets B (+ Idx 1) Rest)))

(define l.emit-self-tail-eval
  _ [] Acc -> (p.rev Acc)
  F [A | Rest] Acc ->
    (let Tmp (l.alloc-local F *none* eqref)
      (do (l.emit-atom F A)
          (w.emit-u (l.fst-bb F) (w.op-local-set) Tmp)
          (l.emit-self-tail-eval F Rest [Tmp | Acc]))))

(define l.emit-dyn-fuel-refund
  F -> (if (and (l.fst-can-unwind? F) (l.ctx-dyn? (l.fst-ctx F)))
           (let B (l.fst-bb F)
             (do (w.emit-u B (w.op-global-get) (w.g-fuel))
                 (w.emit-s B (w.op-i32-const) 1)
                 (w.emit1 B (w.op-i32-add))
                 (w.emit-u B (w.op-global-set) (w.g-fuel))))
           true))

(define l.emit-direct-call
  F Name Args Tail? ->
    (let B (l.fst-bb F)
         Ctx (l.fst-ctx F)
         UIdx (d.get (l.ctx-user-idx Ctx) Name -1)
      (if (>= UIdx 0)
              (cond
                ((and Tail?
                      (and (l.fst-self? F)
                           (and (= Name (l.fst-name F))
                                (= (p.len Args) (l.fst-pcount F)))))
                  (let Tmps (l.emit-self-tail-eval F Args [])
                    (do (l.emit-self-tail-sets B 0 Tmps)
                        (w.emit-u B (w.op-br) (l.fst-ldepth F)))))
                ((and Tail? (not (l.fst-trmc? F)))
                  (do (l.emit-atoms F Args)
                      (l.emit-dyn-fuel-refund F)
                      (w.emit-u B (w.op-return-call) UIdx)))
                (true
                  (do (l.emit-atoms F Args)
                      (w.emit-u B (w.op-call) UIdx))))
              (let EIdx (d.get (l.ctx-ext-idx Ctx) Name -1)
                (if (>= EIdx 0)
                    (let RealTail? (and Tail? (not (l.fst-trmc? F)))
                      (do (l.emit-atoms F Args)
                          (if RealTail? (l.emit-dyn-fuel-refund F) true)
                          (w.emit-u B (if RealTail? (w.op-return-call) (w.op-call)) EIdx)))
                    (simple-error (cn "lower: unknown call target " (str Name))))))))

(define l.emit-closure-call
  F Callee Arg Tail? ->
    (let B (l.fst-bb F)
         Ctx (l.fst-ctx F)
         CLoc (l.fst-get-tmp-clos F)
      (do (w.emit-block-ref B (w.ty-closure))
            (l.emit-atom F Callee)
            (w.emit-br-on-cast-eq B 0 (w.ty-closure))
            (w.emit1 B (w.op-drop))
            (w.emit-s B (w.op-i32-const) (l.err-id Ctx 5))
            (w.emit-u B (w.op-call) (l.rt-idx Ctx 13))
            (w.emit1 B (w.op-drop))
            (w.emit1 B (w.op-unreachable))
          (w.emit1 B (w.op-end))
          (w.emit-u B (w.op-local-tee) CLoc)
          (w.emit-gc-uu B (w.gc-struct-get) (w.ty-closure) 1)
          (l.emit-atom F Arg)
          (w.emit-u B (w.op-local-get) CLoc)
          (w.emit-gc-uu B (w.gc-struct-get) (w.ty-closure) 0)
          (if Tail?
              (do (l.emit-dyn-fuel-refund F)
                  (w.emit-u B (w.op-return-call-ref) (w.ty-fn1)))
              (w.emit-u B (w.op-call-ref) (w.ty-fn1))))))

(define l.emit-try-inline
  F Body ErrVar HBody HExpr Tail? ->
    (if (l.try-zero-throw? F Body ErrVar HBody Tail?)
        true
        (let B (l.fst-bb F)
             Ctx (l.fst-ctx F)
             HasHBody? (not (= HBody *none*))
          (do
                (w.emit2 B (w.op-block) (w.val-eqref))
                  (w.emit2 B (w.op-block) (w.val-eqref))
                    (w.emit2 B (w.op-try-table) (w.val-eqref))
                    (bb.uleb128 B 1)
                    (bb.push B 0)
                    (bb.uleb128 B (w.tag-shen-err))
                    (bb.uleb128 B 0)
                      (l.fst-inc-ldepth F) (l.fst-inc-ldepth F) (l.fst-inc-ldepth F)
                      (l.fst-push-cc F) (l.fst-push-kc F -1)
                      (l.emit-a F Body false)
                      (l.fst-pop-kc F) (l.fst-pop-cc F)
                      (l.fst-dec-ldepth F) (l.fst-dec-ldepth F) (l.fst-dec-ldepth F)
                    (w.emit1 B (w.op-end))
                    (if (and (l.ctx-deep? Ctx) (l.a-can-unwind? Ctx Body))
                        (let CatchInfo (if HasHBody?
                                  (let FV (l.collect-free-a HBody (if (= ErrVar *none*) [] [ErrVar]))
                                       NeedsEnv? (hd FV)
                                       CapVars (hd (tl FV))
                                    [NeedsEnv? CapVars (l.build-leaf-cont Ctx ErrVar NeedsEnv? CapVars HBody)])
                                  (let FV (l.collect-free-atom HExpr)
                                       NeedsEnv? (hd FV)
                                       CapVars (hd (tl FV))
                                    [NeedsEnv? CapVars (l.build-catch-expr-cont Ctx NeedsEnv? CapVars HExpr)]))
                             TryRes (l.alloc-local F *none* eqref)
                          (do (w.emit-u B (w.op-local-tee) TryRes)
                                (w.emit-u B (w.op-global-get) (w.g-unwind))
                                (w.emit1 B (w.op-ref-eq))
                                (w.emit2 B (w.op-if) (w.val-void))
                                  (w.emit-u B (w.op-ref-func) (hd (tl (tl CatchInfo))))
                                  (l.emit-pack-env F (hd CatchInfo) (hd (tl CatchInfo)))
                                  (w.emit-s B (w.op-i32-const) 1)
                                  (w.emit-u B (w.op-call) (l.rt-idx Ctx 40))
                                (w.emit1 B (w.op-end))
                                (w.emit-u B (w.op-local-get) TryRes)))
                        true)
                    (w.emit-u B (w.op-br) 1)
                  (w.emit1 B (w.op-end))
                  (if HasHBody?
                      (do (if (= ErrVar *none*)
                              (w.emit1 B (w.op-drop))
                              (let ErrLoc (l.alloc-local F ErrVar eqref)
                                (w.emit-u B (w.op-local-set) ErrLoc)))
                          (l.fst-inc-ldepth F)
                          (l.fst-push-cc F) (l.fst-push-kc F -1)
                          (l.emit-a F HBody Tail?)
                          (l.fst-pop-kc F) (l.fst-pop-cc F)
                          (l.fst-dec-ldepth F))
                      (let ErrLoc (l.alloc-local F *none* eqref)
                        (do (w.emit-u B (w.op-local-set) ErrLoc)
                            (l.emit-atom F HExpr)
                            (w.emit-u B (w.op-local-get) ErrLoc)
                            (if Tail? (l.emit-dyn-fuel-refund F) true)
                            (w.emit-u B (if Tail? (w.op-return-call) (w.op-call)) (l.rt-idx Ctx 10)))))
                (w.emit1 B (w.op-end))))))

(define l.test-proven-cons-key
  F [test-prim cons? [[var X]]] -> (l.get-local F X)
  _ _ -> -1)

(define l.emit-c
  F [atom A] _ -> (l.emit-atom F A)
  F [eq-fast _ L R] _ ->
    (do (l.emit-atom F L)
        (l.emit-atom F R)
        (w.emit1 (l.fst-bb F) (w.op-ref-eq))
        (w.emit-u (l.fst-bb F) (w.op-call) (l.rt-idx (l.fst-ctx F) 19)))
  F [make-closure FnId Caps] _ ->
    (let B (l.fst-bb F)
         Ctx (l.fst-ctx F)
         TargetIdx (d.get (l.ctx-user-idx Ctx) FnId -1)
         NCaps (p.len Caps)
      (if (= NCaps 0)
          (w.emit-u B (w.op-global-get) (l.intern-zero-cap-closure Ctx TargetIdx))
          (do (w.emit-u B (w.op-ref-func) TargetIdx)
              (l.emit-atoms F Caps)
              (w.emit-gc-uu B (w.gc-array-new-fixed) (w.ty-env) NCaps)
              (w.emit-gc-u B (w.gc-struct-new) (w.ty-closure)))))
  F [prim-call Name Args] _ -> (l.emit-prim F Name Args)
  F [direct-call Name Args CExprTail?] Tail? ->
    (l.emit-direct-call F Name Args (and Tail? CExprTail?))
  F [closure-call C A CExprTail?] Tail? ->
    (l.emit-closure-call F C A (and Tail? CExprTail?))
  F [if Test Conseq Alt] Tail? ->
    (let B (l.fst-bb F)
         ConsKey (l.test-proven-cons-key F Test)
      (do (l.emit-test-i32 F Test)
          (w.emit2 B (w.op-if) (w.val-eqref))
            (l.fst-inc-ldepth F)
            (l.fst-push-cc F) (l.fst-push-kc F ConsKey)
            (l.emit-a F Conseq Tail?)
            (l.fst-pop-kc F) (l.fst-pop-cc F)
            (l.fst-dec-ldepth F)
          (w.emit1 B (w.op-else))
            (l.fst-inc-ldepth F)
            (l.fst-push-cc F) (l.fst-push-kc F -1)
            (l.emit-a F Alt Tail?)
            (l.fst-pop-kc F) (l.fst-pop-cc F)
            (l.fst-dec-ldepth F)
          (w.emit1 B (w.op-end))))
  F [try-inline Body ErrVar HBody HExpr] Tail? ->
    (l.emit-try-inline F Body ErrVar HBody HExpr Tail?))

(define l.emit-a
  F [anf-let Name [direct-call Target Args false] [halt [prim cons [HeadAtom [var V]]]]] true ->
    (let B (l.fst-bb F)
         HeadLoc (l.fst-trmc-head F)
         PrevLoc (l.fst-trmc-prev F)
         CellLoc (l.fst-trmc-cell F)
      (do (l.emit-atom F HeadAtom)
          (w.emit-u B (w.op-global-get) (w.g-nil))
          (w.emit-gc-u B (w.gc-struct-new) (w.ty-cons))
          (w.emit-u B (w.op-local-set) CellLoc)
          (w.emit-u B (w.op-local-get) PrevLoc)
          (w.emit1 B (w.op-ref-is-null))
          (w.emit2 B (w.op-if) (w.val-void))
            (w.emit-u B (w.op-local-get) CellLoc)
            (w.emit-u B (w.op-local-set) HeadLoc)
          (w.emit1 B (w.op-else))
            (w.emit-u B (w.op-local-get) PrevLoc)
            (w.emit-u B (w.op-local-get) CellLoc)
            (w.emit-gc-uu B (w.gc-struct-set) (w.ty-cons) 1)
          (w.emit1 B (w.op-end))
          (w.emit-u B (w.op-local-get) CellLoc)
          (w.emit-u B (w.op-local-set) PrevLoc)
          (let Tmps (l.emit-self-tail-eval F Args [])
            (do (l.emit-self-tail-sets B 0 Tmps)
                (w.emit-u B (w.op-br) (l.fst-ldepth F))))))
    where (and (l.fst-trmc? F)
               (and (= Target (l.fst-name F))
                    (and (= V Name)
                         (not (= HeadAtom [var Name])))))
  F [halt C] Tail? -> (l.emit-c F C Tail?)
  F [anf-let Name [make-closure FnId Caps] [halt [closure-call [var Name] Arg CExprTail?]]] Tail? ->
    (let B (l.fst-bb F)
         Ctx (l.fst-ctx F)
         TargetIdx (d.get (l.ctx-user-idx Ctx) FnId -1)
         NCaps (p.len Caps)
      (do (if (= NCaps 0)
              (w.emit-s B (w.op-ref-null) (w.ty-env))
              (do (l.emit-atoms F Caps)
                  (w.emit-gc-uu B (w.gc-array-new-fixed) (w.ty-env) NCaps)))
          (l.emit-atom F Arg)
          (if (and Tail? CExprTail?)
              (do (l.emit-dyn-fuel-refund F)
                  (w.emit-u B (w.op-return-call) TargetIdx))
              (w.emit-u B (w.op-call) TargetIdx))))
    where (not (= Arg [var Name]))
  F [anf-let Name Init Body] Tail? ->
    (let Ctx (l.fst-ctx F)
         B (l.fst-bb F)
      (if (and (l.ctx-deep? Ctx) (l.c-can-unwind? Ctx Init))
            (let FV (l.collect-free-a Body [Name])
                 NeedsEnv? (hd FV)
                 CapVars (hd (tl FV))
              (if (l.a-can-unwind? Ctx Body)
                      (let JC (l.build-join-and-cont Ctx Name NeedsEnv? CapVars Body)
                           JoinIdx (hd JC)
                           ContIdx (hd (tl JC))
                        (do (l.emit-c F Init false)
                                (let LIdx (l.alloc-local F Name eqref)
                                  (do (w.emit-u B (w.op-local-tee) LIdx)
                                      (w.emit-u B (w.op-global-get) (w.g-unwind))
                                      (w.emit1 B (w.op-ref-eq))
                                      (w.emit2 B (w.op-if) (w.val-eqref))
                                        (w.emit-u B (w.op-ref-func) ContIdx)
                                        (l.emit-pack-env F NeedsEnv? CapVars)
                                        (w.emit-s B (w.op-i32-const) 0)
                                        (w.emit-u B (w.op-call) (l.rt-idx Ctx 40))
                                        (w.emit-u B (w.op-global-get) (w.g-unwind))
                                      (w.emit1 B (w.op-else))
                                        (if NeedsEnv?
                                            (w.emit-u B (w.op-local-get) (l.get-local F $env))
                                            true)
                                        (l.emit-pack-vars F CapVars)
                                        (w.emit-u B (w.op-local-get) LIdx)
                                        (if Tail? (l.emit-dyn-fuel-refund F) true)
                                        (w.emit-u B (if Tail? (w.op-return-call) (w.op-call)) JoinIdx)
                                      (w.emit1 B (w.op-end))))))
                      (let ContIdx (l.build-leaf-cont Ctx Name NeedsEnv? CapVars Body)
                        (do (l.emit-c F Init false)
                            (let LIdx (l.alloc-local F Name eqref)
                              (do (w.emit-u B (w.op-local-tee) LIdx)
                                  (w.emit-u B (w.op-global-get) (w.g-unwind))
                                  (w.emit1 B (w.op-ref-eq))
                                  (w.emit2 B (w.op-if) (w.val-eqref))
                                    (w.emit-u B (w.op-ref-func) ContIdx)
                                    (l.emit-pack-env F NeedsEnv? CapVars)
                                    (w.emit-s B (w.op-i32-const) 0)
                                    (w.emit-u B (w.op-call) (l.rt-idx Ctx 40))
                                    (w.emit-u B (w.op-global-get) (w.g-unwind))
                                  (w.emit1 B (w.op-else))
                                    (l.fst-inc-ldepth F)
                                    (l.fst-push-cc F)
                                    (l.emit-a F Body Tail?)
                                    (l.fst-pop-cc F)
                                    (l.fst-dec-ldepth F)
                                  (w.emit1 B (w.op-end))))))))
            (do (l.emit-c F Init false)
                (let LIdx (l.alloc-local F Name eqref)
                  (do (w.emit-u B (w.op-local-set) LIdx)
                      (l.emit-a F Body Tail?)))))))

\\ ============================================================================
\\ User Function Lowering & Callee-Entry Fuel Trampoline
\\ ============================================================================

(define l.emit-push-param-range
  _ I N -> true where (>= I N)
  B I N -> (do (w.emit-u B (w.op-local-get) I)
               (l.emit-push-param-range B (+ I 1) N)))

(define l.emit-resume-unpack
  _ I N -> true where (>= I N)
  B I N -> (do (w.emit-u B (w.op-local-get) 0)
               (w.emit-s B (w.op-i32-const) I)
               (w.emit-gc-u B (w.gc-array-get) (w.ty-env))
               (l.emit-resume-unpack B (+ I 1) N)))

(define l.build-entry-resume-fn
  Ctx TargetIdx HasEnv? PCount ->
    (let Slot (l.alloc-aux-slot Ctx)
         FnIdx (+ (l.ctx-aux-base Ctx) Slot)
         B (bb.new 48)
      (do (if HasEnv?
              (do (w.emit-u B (w.op-local-get) 0)
                  (w.emit-s B (w.op-i32-const) 0)
                  (w.emit-gc-u B (w.gc-array-get) (w.ty-env))
                  (w.emit-gc-s B (w.gc-ref-cast-null) (w.ty-env))
                  (l.emit-resume-unpack B 1 PCount))
              (l.emit-resume-unpack B 0 PCount))
          (w.emit-u B (w.op-return-call) TargetIdx)
          (w.emit1 B (w.op-end))
          (l.set-aux-fn Ctx Slot
            (l.mk-wfunc "" [[ref-null (w.ty-env)] eqref] [eqref] [] B true))
          FnIdx)))

(define l.lower-user-fn
  Ctx [fn Name Kind Params HasEnv? Body] ->
    (let PCount (p.len Params)
         PTypes (if HasEnv?
                      [[ref-null (w.ty-env)] | (l.repeat (- PCount 1) eqref)]
                      (l.repeat PCount eqref))
         LMap (shen.dict 32)
         _ (l.bind-params-map Params 0 LMap)
         DynSlot (if (= Kind defun) (d.get (l.ctx-dyn-map Ctx) Name -1) -1)
         Trmc? (l.can-use-trmc? Ctx [fn Name Kind Params HasEnv? Body])
         AllowSelf? (or Trmc?
                        (and (not HasEnv?)
                             (and (> PCount 0)
                                  (l.has-self-tail? Name Body))))
         FnCanUnwind? (and (not Trmc?)
                           (and (l.ctx-deep? Ctx)
                                (d.has? (l.ctx-needs-fuel Ctx) Name)))
         TargetIdx (d.get (l.ctx-user-idx Ctx) Name -1)
         F (l.mk-fst Ctx Name PCount LMap AllowSelf?)
         _ (l.fst-set-can-unwind F FnCanUnwind?)
         _ (if Trmc?
               (let H (l.alloc-local F *none* [ref-null (w.ty-cons)])
                    P (l.alloc-local F *none* [ref-null (w.ty-cons)])
                    C (l.alloc-local F *none* [ref-null (w.ty-cons)])
                    R (l.alloc-local F *none* eqref)
                 (l.fst-set-trmc F H P C R))
               true)
         B (l.fst-bb F)
         ExpName (cond
                   ((= Kind main) "main")
                   ((= Kind defun) (cn "fn:" (str Name)))
                   (true ""))
      (do
                        (if (>= DynSlot 0)
                            (let GIdx (+ (w.g-base-count) (+ (tbl.len (l.ctx-sym-tbl Ctx)) DynSlot))
                              (do (w.emit-u B (w.op-global-get) GIdx)
                                  (w.emit-s B (w.op-i32-const) 0)
                                  (w.emit1 B (w.op-i32-ge-s))
                                  (w.emit2 B (w.op-if) (w.val-void))
                                    (w.emit-u B (w.op-global-get) GIdx)
                                    (l.emit-push-param-range B 0 PCount)
                                    (w.emit-gc-uu B (w.gc-array-new-fixed) (w.ty-vec) PCount)
                                    (w.emit-u B (w.op-call) (w.imp-eval-call-dyn))
                                    (w.emit1 B (w.op-return))
                                  (w.emit1 B (w.op-end))))
                            true)
                        (if FnCanUnwind?
                            (let ResumeIdx (l.build-entry-resume-fn Ctx TargetIdx HasEnv? PCount)
                              (do (w.emit-u B (w.op-global-get) (w.g-fuel))
                                  (w.emit-s B (w.op-i32-const) 1)
                                  (w.emit1 B (w.op-i32-sub))
                                  (w.emit-u B (w.op-global-set) (w.g-fuel))
                                  (w.emit-u B (w.op-global-get) (w.g-fuel))
                                  (w.emit-s B (w.op-i32-const) 0)
                                  (w.emit1 B (w.op-i32-le-s))
                                  (w.emit2 B (w.op-if) (w.val-void))
                                    (w.emit-u B (w.op-ref-func) ResumeIdx)
                                    (if (= PCount 0)
                                        (w.emit-s B (w.op-ref-null) (w.ty-env))
                                        (do (l.emit-push-param-range B 0 PCount)
                                            (w.emit-gc-uu B (w.gc-array-new-fixed) (w.ty-env) PCount)))
                                    (w.emit-s B (w.op-i32-const) 0)
                                    (w.emit-s B (w.op-ref-null) (w.ty-frame))
                                    (w.emit-gc-u B (w.gc-struct-new) (w.ty-frame))
                                    (w.emit-u B (w.op-global-set) (w.g-pending))
                                    (w.emit-u B (w.op-global-get) (w.g-unwind))
                                    (w.emit1 B (w.op-return))
                                  (w.emit1 B (w.op-end))))
                            true)
                        (if (and (= Kind main) (l.ctx-deep? Ctx))
                            (let SavedLoc (l.alloc-local F *none* [ref-null (w.ty-frame)])
                              (do (w.emit-u B (w.op-global-get) (w.g-stack))
                                  (w.emit-u B (w.op-local-set) SavedLoc)
                                  (w.emit-s B (w.op-ref-null) (w.ty-frame))
                                  (w.emit-u B (w.op-global-set) (w.g-stack))
                                  (w.emit-s B (w.op-i32-const) 2048)
                                  (w.emit-u B (w.op-global-set) (w.g-fuel))
                                  (l.emit-a F Body false)
                                  (w.emit-u B (w.op-local-get) SavedLoc)
                                  (w.emit-u B (w.op-return-call) (l.rt-idx Ctx 41))))
                            (if AllowSelf?
                                (do (w.emit2 B (w.op-loop) (w.val-eqref))
                                    (l.emit-a F Body true)
                                    (w.emit1 B (w.op-end))
                                    (if Trmc?
                                        (let HeadLoc (l.fst-trmc-head F)
                                             PrevLoc (l.fst-trmc-prev F)
                                             ResLoc (l.fst-trmc-res F)
                                          (do (w.emit-u B (w.op-local-set) ResLoc)
                                              (w.emit-u B (w.op-local-get) PrevLoc)
                                              (w.emit1 B (w.op-ref-is-null))
                                              (w.emit2 B (w.op-if) (w.val-eqref))
                                                (w.emit-u B (w.op-local-get) ResLoc)
                                              (w.emit1 B (w.op-else))
                                                (w.emit-u B (w.op-local-get) PrevLoc)
                                                (w.emit-u B (w.op-local-get) ResLoc)
                                                (w.emit-gc-uu B (w.gc-struct-set) (w.ty-cons) 1)
                                                (w.emit-u B (w.op-local-get) HeadLoc)
                                              (w.emit1 B (w.op-end))))
                                        true))
                                (l.emit-a F Body true)))
                        (l.emit-dyn-fuel-refund F)
                        (w.emit1 B (w.op-end))
                        (l.mk-wfunc ExpName PTypes [eqref] (vb.to-list (l.fst-locs F)) B (= Kind closure)))))

(define l.lower-user-fns
  _ [] Out -> Out
  Ctx [Fn | Rest] Out ->
    (do (vb.push Out (l.lower-user-fn Ctx Fn))
        (l.lower-user-fns Ctx Rest Out)))

\\ ============================================================================
\\ 46 Inline Runtime Helpers & JS Interop Bridges (indices RT_BASE + 0..45)
\\ ============================================================================

(define l.mk-rt-arith
  Ctx I32Op F64Op CheckOv? ->
    (let B (bb.new 96)
      (do (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-test) (w.heap-i31))
          (w.emit-u B (w.op-local-get) 1) (w.emit-gc-s B (w.gc-ref-test) (w.heap-i31))
          (w.emit1 B (w.op-i32-and))
          (w.emit2 B (w.op-if) (w.val-eqref))
            (if CheckOv?
                (do (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-cast) (w.heap-i31)) (w.emit-gc B (w.gc-i31-get-s))
                    (w.emit-u B (w.op-local-get) 1) (w.emit-gc-s B (w.gc-ref-cast) (w.heap-i31)) (w.emit-gc B (w.gc-i31-get-s))
                    (w.emit1 B I32Op)
                    (w.emit-u B (w.op-local-tee) 2)
                    (w.emit-s B (w.op-i32-const) 1) (w.emit1 B (w.op-i32-shl))
                    (w.emit-s B (w.op-i32-const) 1) (w.emit1 B (w.op-i32-shr-s))
                    (w.emit-u B (w.op-local-get) 2) (w.emit1 B (w.op-i32-eq))
                    (w.emit2 B (w.op-if) (w.val-eqref))
                      (w.emit-u B (w.op-local-get) 2) (w.emit-gc B (w.gc-ref-i31))
                    (w.emit1 B (w.op-else))
                      (w.emit-u B (w.op-local-get) 2) (w.emit1 B (w.op-f64-convert-i32-s))
                      (w.emit-gc-u B (w.gc-struct-new) (w.ty-float))
                    (w.emit1 B (w.op-end)))
                (do (w.emit-u B (w.op-local-get) 0) (w.emit-u B (w.op-call) (l.rt-idx Ctx 0))
                    (w.emit-u B (w.op-local-get) 1) (w.emit-u B (w.op-call) (l.rt-idx Ctx 0))
                    (w.emit1 B F64Op)
                    (w.emit-u B (w.op-call) (l.rt-idx Ctx 1))))
          (w.emit1 B (w.op-else))
            (w.emit-u B (w.op-local-get) 0) (w.emit-u B (w.op-call) (l.rt-idx Ctx 0))
            (w.emit-u B (w.op-local-get) 1) (w.emit-u B (w.op-call) (l.rt-idx Ctx 0))
            (w.emit1 B F64Op)
            (w.emit-u B (w.op-call) (l.rt-idx Ctx 1))
          (w.emit1 B (w.op-end))
          (w.emit1 B (w.op-end))
          (l.mk-wfunc "" [eqref eqref] [eqref] (if CheckOv? [i32] []) B false))))

(define l.build-rt-to-f64
  Ctx -> (let B (bb.new 64)
           (do (w.emit-u B (w.op-local-get) 0)
               (w.emit-gc-s B (w.gc-ref-test) (w.heap-i31))
               (w.emit2 B (w.op-if) (w.val-f64))
                 (w.emit-u B (w.op-local-get) 0)
                 (w.emit-gc-s B (w.gc-ref-cast) (w.heap-i31))
                 (w.emit-gc B (w.gc-i31-get-s))
                 (w.emit1 B (w.op-f64-convert-i32-s))
               (w.emit1 B (w.op-else))
                 (w.emit-u B (w.op-local-get) 0)
                 (w.emit-gc-s B (w.gc-ref-test) (w.ty-float))
                 (w.emit2 B (w.op-if) (w.val-f64))
                   (w.emit-u B (w.op-local-get) 0)
                   (w.emit-gc-s B (w.gc-ref-cast) (w.ty-float))
                   (w.emit-gc-uu B (w.gc-struct-get) (w.ty-float) 0)
                 (w.emit1 B (w.op-else))
                   (w.emit-s B (w.op-i32-const) (l.err-id Ctx 0))
                   (w.emit-u B (w.op-call) (l.rt-idx Ctx 13))
                   (w.emit1 B (w.op-drop))
                   (w.emit1 B (w.op-unreachable))
                 (w.emit1 B (w.op-end))
               (w.emit1 B (w.op-end))
               (w.emit1 B (w.op-end))
               (l.mk-wfunc "" [eqref] [f64] [] B false))))

(define l.build-rt-from-f64
  Ctx -> (let B (bb.new 96)
           (do (w.emit-u B (w.op-local-get) 0) (w.emit-u B (w.op-local-get) 0)
               (w.emit1 B (w.op-f64-trunc)) (w.emit1 B (w.op-f64-eq))
               (w.emit-u B (w.op-local-get) 0)
               (w.emit1 B (w.op-f64-const)) (bb.f64-le B -1073741824)
               (w.emit1 B (w.op-f64-ge)) (w.emit1 B (w.op-i32-and))
               (w.emit-u B (w.op-local-get) 0)
               (w.emit1 B (w.op-f64-const)) (bb.f64-le B 1073741823)
               (w.emit1 B (w.op-f64-le)) (w.emit1 B (w.op-i32-and))
               (w.emit-u B (w.op-local-get) 0)
               (w.emit1 B (w.op-f64-const)) (bb.f64-le B 0)
               (w.emit1 B (w.op-f64-ne))
               (w.emit1 B (w.op-f64-const)) (bb.f64-le B 1)
               (w.emit-u B (w.op-local-get) 0) (w.emit1 B (w.op-f64-div))
               (w.emit1 B (w.op-f64-const)) (bb.f64-le B 0) (w.emit1 B (w.op-f64-gt))
               (w.emit1 B (w.op-i32-or)) (w.emit1 B (w.op-i32-and))
               (w.emit2 B (w.op-if) (w.val-eqref))
                 (w.emit-u B (w.op-local-get) 0)
                 (w.emit1 B (w.op-i32-trunc-f64-s))
                 (w.emit-gc B (w.gc-ref-i31))
               (w.emit1 B (w.op-else))
                 (w.emit-u B (w.op-local-get) 0)
                 (w.emit-gc-u B (w.gc-struct-new) (w.ty-float))
               (w.emit1 B (w.op-end))
               (w.emit1 B (w.op-end))
               (l.mk-wfunc "" [f64] [eqref] [] B false))))

(define l.build-rt-div
  Ctx -> (let B (bb.new 64)
           (do (w.emit-u B (w.op-local-get) 0) (w.emit-u B (w.op-call) (l.rt-idx Ctx 0)) (w.emit-u B (w.op-local-set) 2)
               (w.emit-u B (w.op-local-get) 1) (w.emit-u B (w.op-call) (l.rt-idx Ctx 0)) (w.emit-u B (w.op-local-tee) 3)
               (w.emit1 B (w.op-f64-const)) (bb.f64-le B 0) (w.emit1 B (w.op-f64-eq))
               (w.emit2 B (w.op-if) (w.val-eqref))
                 (w.emit-s B (w.op-i32-const) (l.err-id Ctx 1))
                 (w.emit-u B (w.op-call) (l.rt-idx Ctx 13))
               (w.emit1 B (w.op-else))
                 (w.emit-u B (w.op-local-get) 2)
                 (w.emit-u B (w.op-local-get) 3)
                 (w.emit1 B (w.op-f64-div))
                 (w.emit-u B (w.op-call) (l.rt-idx Ctx 1))
               (w.emit1 B (w.op-end))
               (w.emit1 B (w.op-end))
               (l.mk-wfunc "" [eqref eqref] [eqref] [f64 f64] B false))))

(define l.emit-i32-cmp-pair
  B Op -> (do (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-cast) (w.heap-i31)) (w.emit-gc B (w.gc-i31-get-s))
              (w.emit-u B (w.op-local-get) 1) (w.emit-gc-s B (w.gc-ref-cast) (w.heap-i31)) (w.emit-gc B (w.gc-i31-get-s))
              (w.emit1 B Op)))

(define l.build-rt-cmp-i32
  Ctx -> (let B (bb.new 160)
           (do (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-test) (w.heap-i31))
               (w.emit-u B (w.op-local-get) 1) (w.emit-gc-s B (w.gc-ref-test) (w.heap-i31))
               (w.emit1 B (w.op-i32-and))
               (w.emit2 B (w.op-if) (w.val-i32))
                 (w.emit-u B (w.op-local-get) 2) (w.emit1 B (w.op-i32-eqz))
                 (w.emit2 B (w.op-if) (w.val-i32)) (l.emit-i32-cmp-pair B (w.op-i32-lt-s))
                 (w.emit1 B (w.op-else))
                   (w.emit-u B (w.op-local-get) 2) (w.emit-s B (w.op-i32-const) 1) (w.emit1 B (w.op-i32-eq))
                   (w.emit2 B (w.op-if) (w.val-i32)) (l.emit-i32-cmp-pair B (w.op-i32-gt-s))
                   (w.emit1 B (w.op-else))
                     (w.emit-u B (w.op-local-get) 2) (w.emit-s B (w.op-i32-const) 2) (w.emit1 B (w.op-i32-eq))
                     (w.emit2 B (w.op-if) (w.val-i32)) (l.emit-i32-cmp-pair B (w.op-i32-le-s))
                     (w.emit1 B (w.op-else)) (l.emit-i32-cmp-pair B (w.op-i32-ge-s))
                     (w.emit1 B (w.op-end))
                   (w.emit1 B (w.op-end))
                 (w.emit1 B (w.op-end))
               (w.emit1 B (w.op-else))
                 (w.emit-u B (w.op-local-get) 0) (w.emit-u B (w.op-call) (l.rt-idx Ctx 0)) (w.emit-u B (w.op-local-set) 3)
                 (w.emit-u B (w.op-local-get) 1) (w.emit-u B (w.op-call) (l.rt-idx Ctx 0)) (w.emit-u B (w.op-local-set) 4)
                 (w.emit-u B (w.op-local-get) 2) (w.emit1 B (w.op-i32-eqz))
                 (w.emit2 B (w.op-if) (w.val-i32)) (w.emit-u B (w.op-local-get) 3) (w.emit-u B (w.op-local-get) 4) (w.emit1 B (w.op-f64-lt))
                 (w.emit1 B (w.op-else))
                   (w.emit-u B (w.op-local-get) 2) (w.emit-s B (w.op-i32-const) 1) (w.emit1 B (w.op-i32-eq))
                   (w.emit2 B (w.op-if) (w.val-i32)) (w.emit-u B (w.op-local-get) 3) (w.emit-u B (w.op-local-get) 4) (w.emit1 B (w.op-f64-gt))
                   (w.emit1 B (w.op-else))
                     (w.emit-u B (w.op-local-get) 2) (w.emit-s B (w.op-i32-const) 2) (w.emit1 B (w.op-i32-eq))
                     (w.emit2 B (w.op-if) (w.val-i32)) (w.emit-u B (w.op-local-get) 3) (w.emit-u B (w.op-local-get) 4) (w.emit1 B (w.op-f64-le))
                     (w.emit1 B (w.op-else)) (w.emit-u B (w.op-local-get) 3) (w.emit-u B (w.op-local-get) 4) (w.emit1 B (w.op-f64-ge))
                     (w.emit1 B (w.op-end))
                   (w.emit1 B (w.op-end))
                 (w.emit1 B (w.op-end))
               (w.emit1 B (w.op-end))
               (w.emit1 B (w.op-end))
               (l.mk-wfunc "" [eqref eqref i32] [i32] [f64 f64] B false))))

(define l.build-rt-eq-bool
  Ctx -> (let B (bb.new 256)
           (do (w.emit-u B (w.op-local-get) 0) (w.emit-u B (w.op-local-get) 1) (w.emit1 B (w.op-ref-eq))
               (w.emit2 B (w.op-if) (w.val-void))
                 (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-test) (w.ty-float))
                 (w.emit2 B (w.op-if) (w.val-void))
                   (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-float)) (w.emit-gc-uu B (w.gc-struct-get) (w.ty-float) 0)
                   (w.emit-u B (w.op-local-get) 1) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-float)) (w.emit-gc-uu B (w.gc-struct-get) (w.ty-float) 0)
                   (w.emit1 B (w.op-f64-eq)) (w.emit1 B (w.op-return))
                 (w.emit1 B (w.op-end))
                 (w.emit-s B (w.op-i32-const) 1) (w.emit1 B (w.op-return))
               (w.emit1 B (w.op-end))
               (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-test) (w.ty-sym))
               (w.emit-u B (w.op-local-get) 1) (w.emit-gc-s B (w.gc-ref-test) (w.ty-sym))
               (w.emit1 B (w.op-i32-and))
               (w.emit2 B (w.op-if) (w.val-void))
                 (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-sym)) (w.emit-gc-uu B (w.gc-struct-get) (w.ty-sym) 0)
                 (w.emit-u B (w.op-local-get) 1) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-sym)) (w.emit-gc-uu B (w.gc-struct-get) (w.ty-sym) 0)
                 (w.emit1 B (w.op-i32-eq)) (w.emit1 B (w.op-return))
               (w.emit1 B (w.op-end))
               (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-test) (w.ty-float))
               (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-test) (w.heap-i31))
               (w.emit1 B (w.op-i32-or))
               (w.emit-u B (w.op-local-get) 1) (w.emit-gc-s B (w.gc-ref-test) (w.ty-float))
               (w.emit-u B (w.op-local-get) 1) (w.emit-gc-s B (w.gc-ref-test) (w.heap-i31))
               (w.emit1 B (w.op-i32-or))
               (w.emit1 B (w.op-i32-and))
               (w.emit2 B (w.op-if) (w.val-void))
                 (w.emit-u B (w.op-local-get) 0) (w.emit-u B (w.op-call) (l.rt-idx Ctx 0))
                 (w.emit-u B (w.op-local-get) 1) (w.emit-u B (w.op-call) (l.rt-idx Ctx 0))
                 (w.emit1 B (w.op-f64-eq)) (w.emit1 B (w.op-return))
               (w.emit1 B (w.op-end))
               (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-test) (w.ty-str))
               (w.emit-u B (w.op-local-get) 1) (w.emit-gc-s B (w.gc-ref-test) (w.ty-str))
               (w.emit1 B (w.op-i32-and))
               (w.emit2 B (w.op-if) (w.val-void))
                 (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-str)) (w.emit-gc-uu B (w.gc-struct-get) (w.ty-str) 0)
                 (w.emit-u B (w.op-local-get) 1) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-str)) (w.emit-gc-uu B (w.gc-struct-get) (w.ty-str) 0)
                 (w.emit-u B (w.op-call) (w.imp-str-eq)) (w.emit1 B (w.op-return))
               (w.emit1 B (w.op-end))
               (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-test) (w.ty-cons))
               (w.emit-u B (w.op-local-get) 1) (w.emit-gc-s B (w.gc-ref-test) (w.ty-cons))
               (w.emit1 B (w.op-i32-and))
               (w.emit2 B (w.op-if) (w.val-void))
                 (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-cons)) (w.emit-gc-uu B (w.gc-struct-get) (w.ty-cons) 0)
                 (w.emit-u B (w.op-local-get) 1) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-cons)) (w.emit-gc-uu B (w.gc-struct-get) (w.ty-cons) 0)
                 (w.emit-u B (w.op-call) (l.rt-idx Ctx 9)) (w.emit1 B (w.op-i32-eqz))
                 (w.emit2 B (w.op-if) (w.val-void)) (w.emit-s B (w.op-i32-const) 0) (w.emit1 B (w.op-return)) (w.emit1 B (w.op-end))
                 (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-cons)) (w.emit-gc-uu B (w.gc-struct-get) (w.ty-cons) 1)
                 (w.emit-u B (w.op-local-get) 1) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-cons)) (w.emit-gc-uu B (w.gc-struct-get) (w.ty-cons) 1)
                 (w.emit-u B (w.op-return-call) (l.rt-idx Ctx 9))
               (w.emit1 B (w.op-end))
               (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-test) (w.ty-vec))
               (w.emit-u B (w.op-local-get) 1) (w.emit-gc-s B (w.gc-ref-test) (w.ty-vec))
               (w.emit1 B (w.op-i32-and))
               (w.emit2 B (w.op-if) (w.val-void))
                 (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-vec)) (w.emit-u B (w.op-local-tee) 4) (w.emit-gc B (w.gc-array-len)) (w.emit-u B (w.op-local-tee) 3)
                 (w.emit-u B (w.op-local-get) 1) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-vec)) (w.emit-u B (w.op-local-tee) 5) (w.emit-gc B (w.gc-array-len))
                 (w.emit1 B (w.op-i32-ne))
                 (w.emit2 B (w.op-if) (w.val-void)) (w.emit-s B (w.op-i32-const) 0) (w.emit1 B (w.op-return)) (w.emit1 B (w.op-end))
                 (w.emit-s B (w.op-i32-const) 0) (w.emit-u B (w.op-local-set) 2)
                 (w.emit2 B (w.op-block) (w.val-void))
                   (w.emit2 B (w.op-loop) (w.val-void))
                     (w.emit-u B (w.op-local-get) 2) (w.emit-u B (w.op-local-get) 3) (w.emit1 B (w.op-i32-ge-s))
                     (w.emit-u B (w.op-br-if) 1)
                     (w.emit-u B (w.op-local-get) 4) (w.emit-u B (w.op-local-get) 2) (w.emit-gc-u B (w.gc-array-get) (w.ty-vec))
                     (w.emit-u B (w.op-local-get) 5) (w.emit-u B (w.op-local-get) 2) (w.emit-gc-u B (w.gc-array-get) (w.ty-vec))
                     (w.emit-u B (w.op-call) (l.rt-idx Ctx 9)) (w.emit1 B (w.op-i32-eqz))
                     (w.emit2 B (w.op-if) (w.val-void)) (w.emit-s B (w.op-i32-const) 0) (w.emit1 B (w.op-return)) (w.emit1 B (w.op-end))
                     (w.emit-u B (w.op-local-get) 2) (w.emit-s B (w.op-i32-const) 1) (w.emit1 B (w.op-i32-add)) (w.emit-u B (w.op-local-set) 2)
                     (w.emit-u B (w.op-br) 0)
                   (w.emit1 B (w.op-end))
                 (w.emit1 B (w.op-end))
                 (w.emit-s B (w.op-i32-const) 1) (w.emit1 B (w.op-return))
               (w.emit1 B (w.op-end))
               (w.emit-s B (w.op-i32-const) 0)
               (w.emit1 B (w.op-end))
               (l.mk-wfunc "" [eqref eqref] [i32] [i32 i32 [ref-null (w.ty-vec)] [ref-null (w.ty-vec)]] B false))))

(define l.emit-sym-tree
  B Lo Hi ->
    (if (= Lo Hi)
        (do (w.emit-u B (w.op-local-get) 0) (w.emit-s B (w.op-i32-const) Lo) (w.emit1 B (w.op-i32-eq))
            (w.emit2 B (w.op-if) (w.val-void))
              (w.emit-u B (w.op-global-get) (+ (w.g-base-count) Lo)) (w.emit1 B (w.op-return))
            (w.emit1 B (w.op-end)))
        (let Mid (bb.idiv (+ Lo Hi) 2)
          (do (w.emit-u B (w.op-local-get) 0) (w.emit-s B (w.op-i32-const) Mid) (w.emit1 B (w.op-i32-le-s))
              (w.emit2 B (w.op-if) (w.val-void))
                (l.emit-sym-tree B Lo Mid)
              (w.emit1 B (w.op-else))
                (l.emit-sym-tree B (+ Mid 1) Hi)
              (w.emit1 B (w.op-end))))))

(define l.emit-dyn-set-tree
  B DynGBase Lo Hi ->
    (if (= Lo Hi)
        (do (w.emit-u B (w.op-local-get) 0) (w.emit-s B (w.op-i32-const) Lo) (w.emit1 B (w.op-i32-eq))
            (w.emit2 B (w.op-if) (w.val-void))
              (w.emit-u B (w.op-local-get) 1)
              (w.emit-u B (w.op-global-set) (+ DynGBase Lo))
              (w.emit1 B (w.op-return))
            (w.emit1 B (w.op-end)))
        (let Mid (bb.idiv (+ Lo Hi) 2)
          (do (w.emit-u B (w.op-local-get) 0) (w.emit-s B (w.op-i32-const) Mid) (w.emit1 B (w.op-i32-le-s))
              (w.emit2 B (w.op-if) (w.val-void))
                (l.emit-dyn-set-tree B DynGBase Lo Mid)
              (w.emit1 B (w.op-else))
                (l.emit-dyn-set-tree B DynGBase (+ Mid 1) Hi)
              (w.emit1 B (w.op-end))))))

(define l.build-rt-drive
  Ctx -> (let B (bb.new 256)
           (do
             (w.emit2 B (w.op-block) (w.val-eqref))
               (w.emit2 B (w.op-loop) (w.val-void))
                 (w.emit-u B (w.op-local-get) 0) (w.emit-u B (w.op-global-get) (w.g-unwind)) (w.emit1 B (w.op-ref-eq))
                 (w.emit2 B (w.op-if) (w.val-void))
                   (w.emit-u B (w.op-global-get) (w.g-seg-head)) (w.emit1 B (w.op-ref-is-null)) (w.emit1 B (w.op-i32-eqz))
                   (w.emit2 B (w.op-if) (w.val-void))
                     (w.emit-u B (w.op-global-get) (w.g-seg-tail))
                     (w.emit-u B (w.op-global-get) (w.g-stack))
                     (w.emit-gc-uu B (w.gc-struct-set) (w.ty-frame) 3)
                     (w.emit-u B (w.op-global-get) (w.g-seg-head))
                     (w.emit-u B (w.op-global-set) (w.g-stack))
                     (w.emit-s B (w.op-ref-null) (w.ty-frame)) (w.emit-u B (w.op-global-set) (w.g-seg-head))
                     (w.emit-s B (w.op-ref-null) (w.ty-frame)) (w.emit-u B (w.op-global-set) (w.g-seg-tail))
                   (w.emit1 B (w.op-end))
                   (w.emit-u B (w.op-global-get) (w.g-pending)) (w.emit-u B (w.op-local-set) 2)
                   (w.emit-s B (w.op-ref-null) (w.ty-frame)) (w.emit-u B (w.op-global-set) (w.g-pending))
                   (w.emit-u B (w.op-global-get) (w.g-nil)) (w.emit-u B (w.op-local-set) 3)
                 (w.emit1 B (w.op-else))
                   (w.emit2 B (w.op-loop) (w.val-void))
                     (w.emit-u B (w.op-global-get) (w.g-stack)) (w.emit-u B (w.op-local-tee) 2) (w.emit1 B (w.op-ref-is-null))
                     (w.emit2 B (w.op-if) (w.val-void))
                       (w.emit-u B (w.op-local-get) 1) (w.emit-u B (w.op-global-set) (w.g-stack))
                       (w.emit-u B (w.op-local-get) 0) (w.emit-u B (w.op-br) 4)
                     (w.emit1 B (w.op-end))
                     (w.emit-u B (w.op-local-get) 2) (w.emit-gc-uu B (w.gc-struct-get) (w.ty-frame) 3) (w.emit-u B (w.op-global-set) (w.g-stack))
                     (w.emit-u B (w.op-local-get) 2) (w.emit-gc-uu B (w.gc-struct-get) (w.ty-frame) 2) (w.emit-u B (w.op-br-if) 0)
                   (w.emit1 B (w.op-end))
                   (w.emit-u B (w.op-local-get) 0) (w.emit-u B (w.op-local-set) 3)
                 (w.emit1 B (w.op-end))
                 (w.emit2 B (w.op-loop) (w.val-void))
                   (w.emit-s B (w.op-i32-const) 2048) (w.emit-u B (w.op-global-set) (w.g-fuel))
                   (w.emit2 B (w.op-block) (w.val-eqref))
                     (w.emit2 B (w.op-try-table) (w.val-void))
                     (bb.uleb128 B 1) (bb.push B 0) (bb.uleb128 B (w.tag-shen-err)) (bb.uleb128 B 0)
                       (w.emit-u B (w.op-local-get) 2) (w.emit-gc-uu B (w.gc-struct-get) (w.ty-frame) 1)
                       (w.emit-u B (w.op-local-get) 3)
                       (w.emit-u B (w.op-local-get) 2) (w.emit-gc-uu B (w.gc-struct-get) (w.ty-frame) 0)
                       (w.emit-u B (w.op-call-ref) (w.ty-fn1))
                       (w.emit-u B (w.op-local-set) 0)
                       (w.emit-u B (w.op-br) 3)
                     (w.emit1 B (w.op-end))
                     (w.emit1 B (w.op-unreachable))
                   (w.emit1 B (w.op-end))
                   (w.emit-u B (w.op-local-set) 3)
                   (w.emit-s B (w.op-ref-null) (w.ty-frame)) (w.emit-u B (w.op-global-set) (w.g-seg-head))
                   (w.emit-s B (w.op-ref-null) (w.ty-frame)) (w.emit-u B (w.op-global-set) (w.g-seg-tail))
                   (w.emit-s B (w.op-ref-null) (w.ty-frame)) (w.emit-u B (w.op-global-set) (w.g-pending))
                   (w.emit2 B (w.op-loop) (w.val-void))
                     (w.emit-u B (w.op-global-get) (w.g-stack)) (w.emit-u B (w.op-local-tee) 2) (w.emit1 B (w.op-ref-is-null))
                     (w.emit2 B (w.op-if) (w.val-void))
                       (w.emit-u B (w.op-local-get) 1) (w.emit-u B (w.op-global-set) (w.g-stack))
                       (w.emit-u B (w.op-local-get) 3) (w.emit-u B (w.op-throw) (w.tag-shen-err))
                     (w.emit1 B (w.op-end))
                     (w.emit-u B (w.op-local-get) 2) (w.emit-gc-uu B (w.gc-struct-get) (w.ty-frame) 3) (w.emit-u B (w.op-global-set) (w.g-stack))
                     (w.emit-u B (w.op-local-get) 2) (w.emit-gc-uu B (w.gc-struct-get) (w.ty-frame) 2) (w.emit-u B (w.op-br-if) 1)
                     (w.emit-u B (w.op-br) 0)
                   (w.emit1 B (w.op-end))
                 (w.emit1 B (w.op-end))
               (w.emit1 B (w.op-end))
               (w.emit1 B (w.op-unreachable))
             (w.emit1 B (w.op-end))
             (w.emit1 B (w.op-end))
             (l.mk-wfunc "" [eqref [ref-null (w.ty-frame)]] [eqref] [[ref-null (w.ty-frame)] eqref] B false))))

(define l.build-rt-p1
  Ctx Out ->
    (do
      (vb.push Out (l.build-rt-to-f64 Ctx))
      (vb.push Out (l.build-rt-from-f64 Ctx))
      (vb.push Out (l.mk-rt-arith Ctx (w.op-i32-add) (w.op-f64-add) true))
      (vb.push Out (l.mk-rt-arith Ctx (w.op-i32-sub) (w.op-f64-sub) true))
      (vb.push Out (l.mk-rt-arith Ctx (w.op-i32-mul) (w.op-f64-mul) false))
      (vb.push Out (l.build-rt-div Ctx))
      (vb.push Out (l.build-rt-cmp-i32 Ctx))
      (let B (bb.new 16)
        (do (w.emit-u B (w.op-local-get) 0) (w.emit-u B (w.op-local-get) 1) (w.emit-u B (w.op-local-get) 2)
            (w.emit-u B (w.op-call) (l.rt-idx Ctx 6))
            (w.emit-u B (w.op-call) (l.rt-idx Ctx 19))
            (w.emit1 B (w.op-end))
            (vb.push Out (l.mk-wfunc "" [eqref eqref i32] [eqref] [] B false))))
      (let B (bb.new 16)
        (do (w.emit-u B (w.op-local-get) 0) (w.emit-u B (w.op-local-get) 1)
            (w.emit-u B (w.op-call) (l.rt-idx Ctx 9))
            (w.emit-u B (w.op-call) (l.rt-idx Ctx 19))
            (w.emit1 B (w.op-end))
            (vb.push Out (l.mk-wfunc "" [eqref eqref] [eqref] [] B false))))
      (vb.push Out (l.build-rt-eq-bool Ctx))
      (let B (bb.new 48)
        (do (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-test) (w.ty-closure)) (w.emit1 B (w.op-i32-eqz))
            (w.emit2 B (w.op-if) (w.val-void))
              (w.emit-s B (w.op-i32-const) (l.err-id Ctx 5))
              (w.emit-u B (w.op-call) (l.rt-idx Ctx 13))
              (w.emit1 B (w.op-return))
            (w.emit1 B (w.op-end))
            (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-closure)) (w.emit-u B (w.op-local-tee) 2)
            (w.emit-gc-uu B (w.gc-struct-get) (w.ty-closure) 1)
            (w.emit-u B (w.op-local-get) 1)
            (w.emit-u B (w.op-local-get) 2)
            (w.emit-gc-uu B (w.gc-struct-get) (w.ty-closure) 0)
            (w.emit-u B (w.op-return-call-ref) (w.ty-fn1))
            (w.emit1 B (w.op-end))
            (vb.push Out (l.mk-wfunc "apply1" [eqref eqref] [eqref] [[ref-null (w.ty-closure)]] B false))))
      (let B (bb.new 16)
        (do (w.emit-u B (w.op-local-get) 0) (w.emit-u B (w.op-global-get) (w.g-true)) (w.emit1 B (w.op-ref-eq)) (w.emit1 B (w.op-end))
            (vb.push Out (l.mk-wfunc "" [eqref] [i32] [] B false))))
      true))

(define l.build-rt-p2
  Ctx Out ->
    (do
      (let B (bb.new 48)
        (do (if (l.ctx-dyn? Ctx)
                (do (w.emit-u B (w.op-local-get) 0)
                    (w.emit-u B (w.op-call) (w.imp-simple-error)))
                (do (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-test) (w.ty-str))
                    (w.emit2 B (w.op-if) (w.val-externref))
                      (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-str)) (w.emit-gc-uu B (w.gc-struct-get) (w.ty-str) 0)
                    (w.emit1 B (w.op-else))
                      (w.emit-u B (w.op-local-get) 0) (w.emit-u B (w.op-call) (w.imp-val-to-str))
                      (w.emit-gc-s B (w.gc-ref-cast) (w.ty-str)) (w.emit-gc-uu B (w.gc-struct-get) (w.ty-str) 0)
                    (w.emit1 B (w.op-end))
                    (w.emit-gc-u B (w.gc-struct-new) (w.ty-err))
                    (w.emit-u B (w.op-throw) (w.tag-shen-err))))
            (w.emit1 B (w.op-end))
            (vb.push Out (l.mk-wfunc "" [eqref] [eqref] [] B false))))
      (let B (bb.new 16)
        (do (w.emit-u B (w.op-local-get) 0)
            (w.emit-u B (w.op-call) (w.imp-const-str))
            (if (l.ctx-dyn? Ctx)
                (w.emit-u B (w.op-call) (w.imp-simple-error))
                (do (w.emit-gc-s B (w.gc-ref-cast) (w.ty-str)) (w.emit-gc-uu B (w.gc-struct-get) (w.ty-str) 0)
                    (w.emit-gc-u B (w.gc-struct-new) (w.ty-err))
                    (w.emit-u B (w.op-throw) (w.tag-shen-err))))
            (w.emit1 B (w.op-end))
            (vb.push Out (l.mk-wfunc "" [i32] [eqref] [] B false))))
      (let B (bb.new 64)
        (do (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-test) (w.heap-i31))
            (w.emit2 B (w.op-if) (w.val-eqref))
              (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-cast) (w.heap-i31)) (w.emit-gc B (w.gc-i31-get-s))
              (w.emit-u B (w.op-local-tee) 1) (w.emit-s B (w.op-i32-const) 0) (w.emit1 B (w.op-i32-lt-s))
              (w.emit2 B (w.op-if) (w.val-eqref))
                (w.emit-s B (w.op-i32-const) (l.err-id Ctx 2)) (w.emit-u B (w.op-call) (l.rt-idx Ctx 13))
              (w.emit1 B (w.op-else))
                (w.emit-u B (w.op-global-get) (w.g-nil)) (w.emit-u B (w.op-local-get) 1) (w.emit-gc-u B (w.gc-array-new) (w.ty-vec))
              (w.emit1 B (w.op-end))
            (w.emit1 B (w.op-else))
              (w.emit-s B (w.op-i32-const) (l.err-id Ctx 2)) (w.emit-u B (w.op-call) (l.rt-idx Ctx 13))
            (w.emit1 B (w.op-end))
            (w.emit1 B (w.op-end))
            (vb.push Out (l.mk-wfunc "" [eqref] [eqref] [i32] B false))))
      (let B (bb.new 64)
        (do (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-test) (w.ty-vec))
            (w.emit-u B (w.op-local-get) 1) (w.emit-gc-s B (w.gc-ref-test) (w.heap-i31))
            (w.emit1 B (w.op-i32-and))
            (w.emit2 B (w.op-if) (w.val-eqref))
              (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-vec)) (w.emit-u B (w.op-local-set) 2)
              (w.emit-u B (w.op-local-get) 1) (w.emit-gc-s B (w.gc-ref-cast) (w.heap-i31)) (w.emit-gc B (w.gc-i31-get-s)) (w.emit-u B (w.op-local-tee) 3)
              (w.emit-u B (w.op-local-get) 2) (w.emit-gc B (w.gc-array-len)) (w.emit1 B (w.op-i32-lt-u))
              (w.emit2 B (w.op-if) (w.val-eqref))
                (w.emit-u B (w.op-local-get) 2) (w.emit-u B (w.op-local-get) 3) (w.emit-gc-u B (w.gc-array-get) (w.ty-vec))
              (w.emit1 B (w.op-else))
                (w.emit-s B (w.op-i32-const) (l.err-id Ctx 3)) (w.emit-u B (w.op-call) (l.rt-idx Ctx 13))
              (w.emit1 B (w.op-end))
            (w.emit1 B (w.op-else))
              (w.emit-s B (w.op-i32-const) (l.err-id Ctx 3)) (w.emit-u B (w.op-call) (l.rt-idx Ctx 13))
            (w.emit1 B (w.op-end))
            (w.emit1 B (w.op-end))
            (vb.push Out (l.mk-wfunc "" [eqref eqref] [eqref] [[ref-null (w.ty-vec)] i32] B false))))
      (let B (bb.new 80)
        (do (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-test) (w.ty-vec))
            (w.emit-u B (w.op-local-get) 1) (w.emit-gc-s B (w.gc-ref-test) (w.heap-i31))
            (w.emit1 B (w.op-i32-and))
            (w.emit2 B (w.op-if) (w.val-eqref))
              (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-vec)) (w.emit-u B (w.op-local-set) 3)
              (w.emit-u B (w.op-local-get) 1) (w.emit-gc-s B (w.gc-ref-cast) (w.heap-i31)) (w.emit-gc B (w.gc-i31-get-s)) (w.emit-u B (w.op-local-tee) 4)
              (w.emit-u B (w.op-local-get) 3) (w.emit-gc B (w.gc-array-len)) (w.emit1 B (w.op-i32-lt-u))
              (w.emit2 B (w.op-if) (w.val-eqref))
                (w.emit-u B (w.op-local-get) 3) (w.emit-u B (w.op-local-get) 4) (w.emit-u B (w.op-local-get) 2)
                (w.emit-gc-u B (w.gc-array-set) (w.ty-vec))
                (w.emit-u B (w.op-local-get) 0)
              (w.emit1 B (w.op-else))
                (w.emit-s B (w.op-i32-const) (l.err-id Ctx 4)) (w.emit-u B (w.op-call) (l.rt-idx Ctx 13))
              (w.emit1 B (w.op-end))
            (w.emit1 B (w.op-else))
              (w.emit-s B (w.op-i32-const) (l.err-id Ctx 4)) (w.emit-u B (w.op-call) (l.rt-idx Ctx 13))
            (w.emit1 B (w.op-end))
            (w.emit1 B (w.op-end))
            (vb.push Out (l.mk-wfunc "" [eqref eqref eqref] [eqref] [[ref-null (w.ty-vec)] i32] B false))))
      (let B (bb.new 48)
        (do (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-test) (w.ty-err))
            (w.emit2 B (w.op-if) (w.val-eqref))
              (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-err)) (w.emit-gc-uu B (w.gc-struct-get) (w.ty-err) 0)
              (w.emit-gc-u B (w.gc-struct-new) (w.ty-str))
            (w.emit1 B (w.op-else))
              (w.emit-s B (w.op-i32-const) (l.err-id Ctx 6)) (w.emit-u B (w.op-call) (l.rt-idx Ctx 13))
            (w.emit1 B (w.op-end))
            (w.emit1 B (w.op-end))
            (vb.push Out (l.mk-wfunc "" [eqref] [eqref] [] B false))))
      true))

(define l.build-rt-p3
  Ctx Out ->
    (do
      (let B (bb.new 16) (do (w.emit-u B (w.op-global-get) (w.g-nil)) (w.emit1 B (w.op-end)) (vb.push Out (l.mk-wfunc "$get_nil" [] [eqref] [] B false))))
      (let B (bb.new 24) (do (w.emit-u B (w.op-local-get) 0) (w.emit2 B (w.op-if) (w.val-eqref)) (w.emit-u B (w.op-global-get) (w.g-true)) (w.emit1 B (w.op-else)) (w.emit-u B (w.op-global-get) (w.g-false)) (w.emit1 B (w.op-end)) (w.emit1 B (w.op-end)) (vb.push Out (l.mk-wfunc "$get_bool" [i32] [eqref] [] B false))))
      (let B (bb.new 16) (do (w.emit-u B (w.op-local-get) 0) (w.emit-gc-u B (w.gc-struct-new) (w.ty-str)) (w.emit1 B (w.op-end)) (vb.push Out (l.mk-wfunc "$make_str" [externref] [eqref] [] B false))))
      (let B (bb.new 16) (do (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-str)) (w.emit-gc-uu B (w.gc-struct-get) (w.ty-str) 0) (w.emit1 B (w.op-end)) (vb.push Out (l.mk-wfunc "$get_str" [eqref] [externref] [] B false))))
      (let B (bb.new 16) (do (w.emit-u B (w.op-local-get) 0) (w.emit-gc-u B (w.gc-struct-new) (w.ty-sym)) (w.emit1 B (w.op-end)) (vb.push Out (l.mk-wfunc "$make_sym" [i32] [eqref] [] B false))))
      (let B (bb.new 16) (do (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-sym)) (w.emit-gc-uu B (w.gc-struct-get) (w.ty-sym) 0) (w.emit1 B (w.op-end)) (vb.push Out (l.mk-wfunc "$get_sym_id" [eqref] [i32] [] B false))))
      (let B (bb.new 16) (do (w.emit-u B (w.op-local-get) 0) (w.emit-u B (w.op-call) (l.rt-idx Ctx 1)) (w.emit1 B (w.op-end)) (vb.push Out (l.mk-wfunc "$make_float" [f64] [eqref] [] B false))))
      (let B (bb.new 16) (do (w.emit-u B (w.op-local-get) 0) (w.emit-u B (w.op-call) (l.rt-idx Ctx 0)) (w.emit1 B (w.op-end)) (vb.push Out (l.mk-wfunc "$get_float" [eqref] [f64] [] B false))))
      (let B (bb.new 16) (do (w.emit-u B (w.op-local-get) 0) (w.emit-u B (w.op-local-get) 1) (w.emit-gc-u B (w.gc-struct-new) (w.ty-cons)) (w.emit1 B (w.op-end)) (vb.push Out (l.mk-wfunc "$make_cons" [eqref eqref] [eqref] [] B false))))
      (let B (bb.new 16) (do (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-cons)) (w.emit-gc-uu B (w.gc-struct-get) (w.ty-cons) 0) (w.emit1 B (w.op-end)) (vb.push Out (l.mk-wfunc "$cons_hd" [eqref] [eqref] [] B false))))
      (let B (bb.new 16) (do (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-cons)) (w.emit-gc-uu B (w.gc-struct-get) (w.ty-cons) 1) (w.emit1 B (w.op-end)) (vb.push Out (l.mk-wfunc "$cons_tl" [eqref] [eqref] [] B false))))
      (let B (bb.new 16) (do (w.emit-u B (w.op-global-get) (w.g-nil)) (w.emit-u B (w.op-local-get) 0) (w.emit-gc-u B (w.gc-array-new) (w.ty-vec)) (w.emit1 B (w.op-end)) (vb.push Out (l.mk-wfunc "$make_vec" [i32] [eqref] [] B false))))
      (let B (bb.new 16) (do (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-vec)) (w.emit-gc B (w.gc-array-len)) (w.emit1 B (w.op-end)) (vb.push Out (l.mk-wfunc "$vec_len" [eqref] [i32] [] B false))))
      (let B (bb.new 16) (do (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-vec)) (w.emit-u B (w.op-local-get) 1) (w.emit-gc-u B (w.gc-array-get) (w.ty-vec)) (w.emit1 B (w.op-end)) (vb.push Out (l.mk-wfunc "$vec_get" [eqref i32] [eqref] [] B false))))
      (let B (bb.new 24) (do (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-vec)) (w.emit-u B (w.op-local-get) 1) (w.emit-u B (w.op-local-get) 2) (w.emit-gc-u B (w.gc-array-set) (w.ty-vec)) (w.emit-u B (w.op-local-get) 0) (w.emit1 B (w.op-end)) (vb.push Out (l.mk-wfunc "$vec_set" [eqref i32 eqref] [eqref] [] B false))))
      (let B (bb.new 16) (do (w.emit-u B (w.op-local-get) 0) (w.emit-gc-u B (w.gc-struct-new) (w.ty-err)) (w.emit1 B (w.op-end)) (vb.push Out (l.mk-wfunc "$make_err" [externref] [eqref] [] B false))))
      (let B (bb.new 16) (do (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-err)) (w.emit-gc-uu B (w.gc-struct-get) (w.ty-err) 0) (w.emit1 B (w.op-end)) (vb.push Out (l.mk-wfunc "$get_err" [eqref] [externref] [] B false))))
      true))

(define l.emit-tag-global-case
  B GIdx Ret ->
    (do (w.emit-u B (w.op-local-get) 0) (w.emit-u B (w.op-global-get) GIdx) (w.emit1 B (w.op-ref-eq))
        (w.emit2 B (w.op-if) (w.val-void)) (w.emit-s B (w.op-i32-const) Ret) (w.emit1 B (w.op-return)) (w.emit1 B (w.op-end))))

(define l.emit-tag-type-case
  B TyIdx Ret ->
    (do (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-test) TyIdx)
        (w.emit2 B (w.op-if) (w.val-void)) (w.emit-s B (w.op-i32-const) Ret) (w.emit1 B (w.op-return)) (w.emit1 B (w.op-end))))

(define l.build-rt-tag
  -> (let B (bb.new 160)
       (do (l.emit-tag-global-case B (w.g-nil) 0)
           (l.emit-tag-global-case B (w.g-true) 1)
           (l.emit-tag-global-case B (w.g-false) 2)
           (l.emit-tag-type-case B (w.heap-i31) 3)
           (l.emit-tag-type-case B (w.ty-float) 4)
           (l.emit-tag-type-case B (w.ty-sym) 5)
           (l.emit-tag-type-case B (w.ty-str) 6)
           (l.emit-tag-type-case B (w.ty-cons) 7)
           (l.emit-tag-type-case B (w.ty-vec) 8)
           (l.emit-tag-type-case B (w.ty-closure) 9)
           (l.emit-tag-type-case B (w.ty-err) 10)
           (w.emit-s B (w.op-i32-const) -1)
           (w.emit1 B (w.op-end))
           (l.mk-wfunc "$tag" [eqref] [i32] [] B false))))

(define l.build-rt-p4
  Ctx Out ->
    (let SymCount (tbl.len (l.ctx-sym-tbl Ctx))
         DynCount (vb.len (l.ctx-dyn-names Ctx))
         DynGBase (+ (w.g-base-count) SymCount)
      (do
            (vb.push Out (l.build-rt-tag))
            (let B (bb.new 256)
              (do (if (> SymCount 0) (l.emit-sym-tree B 0 (- SymCount 1)) true)
                  (w.emit-u B (w.op-global-get) (w.g-nil))
                  (w.emit1 B (w.op-end))
                  (vb.push Out (l.mk-wfunc "$static_sym" [i32] [eqref] [] B false))))
            (let B (bb.new 24)
              (do (w.emit-u B (w.op-local-get) 0) (w.emit-s B (w.op-i32-const) 0)
                  (w.emit-gc-u B (w.gc-array-get) (w.ty-env))
                  (w.emit-gc-s B (w.gc-ref-cast) (w.heap-i31)) (w.emit-gc B (w.gc-i31-get-s))
                  (w.emit-u B (w.op-local-get) 1)
                  (w.emit-u B (w.op-call) (w.imp-eval-apply))
                  (w.emit1 B (w.op-end))
                  (vb.push Out (l.mk-wfunc "" [[ref-null (w.ty-env)] eqref] [eqref] [] B true))))
            (let B (bb.new 24)
              (do (w.emit-u B (w.op-ref-func) (l.rt-idx Ctx 37))
                  (w.emit-u B (w.op-local-get) 0) (w.emit-gc B (w.gc-ref-i31))
                  (w.emit-gc-uu B (w.gc-array-new-fixed) (w.ty-env) 1)
                  (w.emit-gc-u B (w.gc-struct-new) (w.ty-closure))
                  (w.emit1 B (w.op-end))
                  (vb.push Out (l.mk-wfunc "$make_eval_closure" [i32] [eqref] [] B false))))
            (let B (bb.new 64)
              (do (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-test) (w.ty-vec))
                  (w.emit-u B (w.op-local-get) 1) (w.emit-gc-s B (w.gc-ref-test) (w.heap-i31))
                  (w.emit1 B (w.op-i32-and))
                  (w.emit2 B (w.op-if) (w.val-eqref))
                    (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-vec)) (w.emit-u B (w.op-local-set) 2)
                    (w.emit-u B (w.op-local-get) 1) (w.emit-gc-s B (w.gc-ref-cast) (w.heap-i31)) (w.emit-gc B (w.gc-i31-get-s)) (w.emit-u B (w.op-local-tee) 3)
                    (w.emit-u B (w.op-local-get) 2) (w.emit-gc B (w.gc-array-len)) (w.emit1 B (w.op-i32-lt-u))
                    (w.emit2 B (w.op-if) (w.val-eqref))
                      (w.emit-u B (w.op-local-get) 2) (w.emit-u B (w.op-local-get) 3) (w.emit-gc-u B (w.gc-array-get) (w.ty-vec))
                    (w.emit1 B (w.op-else))
                      (w.emit-s B (w.op-ref-null) (w.heap-eq))
                    (w.emit1 B (w.op-end))
                  (w.emit1 B (w.op-else))
                    (w.emit-s B (w.op-ref-null) (w.heap-eq))
                  (w.emit1 B (w.op-end))
                  (w.emit1 B (w.op-end))
                  (vb.push Out (l.mk-wfunc "" [eqref eqref] [eqref] [[ref-null (w.ty-vec)] i32] B false))))
            (let B (bb.new 64)
              (do (w.emit-u B (w.op-local-get) 0) (w.emit-u B (w.op-local-get) 1) (w.emit-u B (w.op-local-get) 2)
                  (w.emit-s B (w.op-ref-null) (w.ty-frame))
                  (w.emit-gc-u B (w.gc-struct-new) (w.ty-frame)) (w.emit-u B (w.op-local-set) 3)
                  (w.emit-u B (w.op-global-get) (w.g-seg-head)) (w.emit1 B (w.op-ref-is-null))
                  (w.emit2 B (w.op-if) (w.val-void))
                    (w.emit-u B (w.op-local-get) 3) (w.emit-u B (w.op-global-set) (w.g-seg-head))
                    (w.emit-u B (w.op-local-get) 3) (w.emit-u B (w.op-global-set) (w.g-seg-tail))
                  (w.emit1 B (w.op-else))
                    (w.emit-u B (w.op-global-get) (w.g-seg-tail)) (w.emit-u B (w.op-local-get) 3)
                    (w.emit-gc-uu B (w.gc-struct-set) (w.ty-frame) 3)
                    (w.emit-u B (w.op-local-get) 3) (w.emit-u B (w.op-global-set) (w.g-seg-tail))
                  (w.emit1 B (w.op-end))
                  (w.emit1 B (w.op-end))
                  (vb.push Out (l.mk-wfunc "" [[ref-null (w.ty-fn1)] [ref-null (w.ty-env)] i32] [] [[ref-null (w.ty-frame)]] B false))))
            (vb.push Out (l.build-rt-drive Ctx))
            (let B (bb.new 24)
              (do (w.emit-u B (w.op-global-get) (w.g-stack)) (w.emit-u B (w.op-local-set) 0)
                  (w.emit-s B (w.op-ref-null) (w.ty-frame)) (w.emit-u B (w.op-global-set) (w.g-stack))
                  (w.emit-s B (w.op-i32-const) 2048) (w.emit-u B (w.op-global-set) (w.g-fuel))
                  (w.emit-u B (w.op-local-get) 0) (w.emit1 B (w.op-end))
                  (vb.push Out (l.mk-wfunc "$drive_enter" [] [eqref] [[ref-null (w.ty-frame)]] B false))))
            (let B (bb.new 16)
              (do (w.emit-u B (w.op-local-get) 0) (w.emit-u B (w.op-local-get) 1) (w.emit-gc-s B (w.gc-ref-cast-null) (w.ty-frame))
                  (w.emit-u B (w.op-return-call) (l.rt-idx Ctx 41)) (w.emit1 B (w.op-end))
                  (vb.push Out (l.mk-wfunc "$drive_exit" [eqref eqref] [eqref] [] B false))))
            (let B (bb.new 32)
              (do (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-cast-null) (w.ty-frame)) (w.emit-u B (w.op-global-set) (w.g-stack))
                  (w.emit-s B (w.op-ref-null) (w.ty-frame)) (w.emit-u B (w.op-global-set) (w.g-seg-head))
                  (w.emit-s B (w.op-ref-null) (w.ty-frame)) (w.emit-u B (w.op-global-set) (w.g-seg-tail))
                  (w.emit-s B (w.op-ref-null) (w.ty-frame)) (w.emit-u B (w.op-global-set) (w.g-pending))
                  (w.emit1 B (w.op-end))
                  (vb.push Out (l.mk-wfunc "$drive_abort" [eqref] [] [] B false))))
            (let B (bb.new 256)
              (do (if (> DynCount 0) (l.emit-dyn-set-tree B DynGBase 0 (- DynCount 1)) true)
                  (w.emit1 B (w.op-end))
                  (vb.push Out (l.mk-wfunc "$set_dyn_fn" [i32 i32] [] [] B false))))
            (let B (bb.new 16)
              (do (w.emit-u B (w.op-global-get) (l.ctx-g-sym-vals Ctx))
                  (w.emit1 B (w.op-end))
                  (vb.push Out (l.mk-wfunc "$get_sym_vals" [] [eqref] [] B false))))
            true)))

(define l.build-runtime-funcs
  Ctx Out ->
    (do (l.build-rt-p1 Ctx Out)
        (l.build-rt-p2 Ctx Out)
        (l.build-rt-p3 Ctx Out)
        (l.build-rt-p4 Ctx Out)))

\\ ============================================================================
\\ PASS 8: WebAssembly 3.0 Binary Module Serializer + "shen-wasm-meta" Section
\\ ============================================================================

(define l.type-key
  eqref -> "e"
  i32 -> "i"
  f64 -> "f"
  externref -> "x"
  [ref-null Ty] -> (cn "r" (str Ty)))

(define l.types-key
  [] -> ""
  [T | Rest] -> (cn (l.type-key T) (cn "," (l.types-key Rest))))

(define l.sig-key
  Params Results -> (cn (l.types-key Params) (cn "->" (l.types-key Results))))

(define l.intern-func-type
  TyDict ExtraTypes Params Results ->
    (let Key (l.sig-key Params Results)
         Hit (d.get TyDict Key -1)
      (if (>= Hit 0)
            Hit
            (let Idx (+ 13 (vb.len ExtraTypes))
              (do (shen.dict-> TyDict Key Idx)
                  (vb.push ExtraTypes [Params Results])
                  Idx)))))

(define l.emit-val-types
  _ [] -> true
  B [T | Rest] -> (do (w.emit-val-type B T) (l.emit-val-types B Rest)))

(define l.emit-func-type-entry
  B Params Results ->
    (do (bb.push B (w.ty-tag-func))
        (bb.uleb128 B (p.len Params)) (l.emit-val-types B Params)
        (bb.uleb128 B (p.len Results)) (l.emit-val-types B Results)))

(define l.emit-extra-types-h
  _ _ I N -> true where (>= I N)
  B ExtraTys I N ->
    (let Pair (vb.get ExtraTys I)
      (do (l.emit-func-type-entry B (hd Pair) (hd (tl Pair)))
          (l.emit-extra-types-h B ExtraTys (+ I 1) N))))

(define l.build-type-section
  ExtraTys ->
    (let S (bb.new 512)
         ExtraN (vb.len ExtraTys)
      (do
          (bb.uleb128 S (+ 1 ExtraN))
          (bb.push S (w.ty-tag-rec)) (bb.uleb128 S 13)
          (bb.push S (w.ty-tag-struct)) (bb.uleb128 S 0)
          (bb.push S (w.ty-tag-struct)) (bb.uleb128 S 1) (bb.push S (w.val-i32)) (bb.push S 0)
          (bb.push S (w.ty-tag-struct)) (bb.uleb128 S 1) (bb.push S (w.val-f64)) (bb.push S 0)
          (bb.push S (w.ty-tag-struct)) (bb.uleb128 S 1) (bb.push S (w.val-i32)) (bb.push S 0)
          (bb.push S (w.ty-tag-struct)) (bb.uleb128 S 1) (bb.push S (w.val-externref)) (bb.push S 0)
          (bb.push S (w.ty-tag-struct)) (bb.uleb128 S 2) (bb.push S (w.val-eqref)) (bb.push S 0) (bb.push S (w.val-eqref)) (bb.push S 1)
          (bb.push S (w.ty-tag-array)) (bb.push S (w.val-eqref)) (bb.push S 1)
          (bb.push S (w.ty-tag-array)) (bb.push S (w.val-eqref)) (bb.push S 1)
          (l.emit-func-type-entry S [[ref-null (w.ty-env)] eqref] [eqref])
          (bb.push S (w.ty-tag-struct)) (bb.uleb128 S 2) (bb.push S (w.val-ref)) (bb.sleb128 S (w.ty-fn1)) (bb.push S 0) (w.emit-ref-null-ty S (w.ty-env)) (bb.push S 0)
          (bb.push S (w.ty-tag-struct)) (bb.uleb128 S 1) (bb.push S (w.val-externref)) (bb.push S 0)
          (bb.push S (w.ty-tag-struct)) (bb.uleb128 S 0)
          (bb.push S (w.ty-tag-struct)) (bb.uleb128 S 4)
            (w.emit-ref-null-ty S (w.ty-fn1)) (bb.push S 0)
            (w.emit-ref-null-ty S (w.ty-env)) (bb.push S 0)
            (bb.push S (w.val-i32)) (bb.push S 0)
            (w.emit-ref-null-ty S (w.ty-frame)) (bb.push S 1)
          (l.emit-extra-types-h S ExtraTys 0 ExtraN)
          S)))

(define l.base-imports
  -> [["host" "const_str" [i32] [eqref]]
      ["host" "str_cn" [eqref eqref] [eqref]]
      ["host" "str_pos" [eqref eqref] [eqref]]
      ["host" "str_tlstr" [eqref] [eqref]]
      ["host" "val_to_str" [eqref] [eqref]]
      ["host" "str_to_n" [eqref] [eqref]]
      ["host" "n_to_str" [eqref] [eqref]]
      ["host" "str_eq" [externref externref] [i32]]
      ["host" "intern" [eqref] [eqref]]
      ["host" "global_set" [eqref eqref] [eqref]]
      ["host" "global_get" [eqref] [eqref]]
      ["host" "simple_error" [eqref] [eqref]]
      ["host" "trap_call" [eqref eqref] [eqref]]
      ["host" "eval_kl" [eqref] [eqref]]
      ["host" "get_time" [eqref] [eqref]]
      ["host" "io_op" [i32 eqref eqref] [eqref]]
      ["host" "eval_apply" [i32 eqref] [eqref]]
      ["host" "global_try_get" [eqref] [eqref]]
      ["host" "str_try_pos" [eqref eqref] [eqref]]
      ["host" "str_try_tlstr" [eqref] [eqref]]
      ["host" "str_try_to_n" [eqref] [eqref]]
      ["host" "str_try_byte_at" [eqref eqref] [eqref]]
      ["host" "eval_call_dyn" [i32 eqref] [eqref]]
      ["host" "val_hash" [eqref eqref] [eqref]]
      ["host" "str_scan" [i32 eqref eqref] [eqref]]])

(define l.ext-imports-h
  [] Acc -> (p.rev Acc)
  [[Name | Arity] | Rest] Acc ->
    (l.ext-imports-h Rest [["kernel" (str Name) (l.repeat Arity eqref) [eqref]] | Acc]))

(define l.register-imp-types
  [] _ _ Out -> Out
  [[_ _ Params Results] | Rest] TyDict ExtraTys Out ->
    (do (vb.push Out (l.intern-func-type TyDict ExtraTys Params Results))
        (l.register-imp-types Rest TyDict ExtraTys Out)))

(define l.emit-imports-h
  _ [] _ _ -> true
  S [[Mod Name _ _] | Rest] ImpTys I ->
    (do (bb.name S Mod) (bb.name S Name) (bb.push S 0) (bb.uleb128 S (vb.get ImpTys I))
        (l.emit-imports-h S Rest ImpTys (+ I 1))))

(define l.register-fn-types
  _ _ _ I N Out -> Out where (>= I N)
  AllFns TyDict ExtraTys I N Out ->
    (let F (vb.get AllFns I)
      (do (vb.push Out (l.intern-func-type TyDict ExtraTys (l.wf-params F) (l.wf-res F)))
          (l.register-fn-types AllFns TyDict ExtraTys (+ I 1) N Out))))

(define l.emit-uleb-vb
  _ _ I N -> true where (>= I N)
  B V I N -> (do (bb.uleb128 B (vb.get V I)) (l.emit-uleb-vb B V (+ I 1) N)))

(define l.emit-sym-globals
  _ I N _ -> true where (>= I N)
  S I N Mut ->
    (do (w.emit-ref-null-ty S (w.ty-sym)) (bb.push S Mut)
        (w.emit-s S (w.op-i32-const) I) (w.emit-gc-u S (w.gc-struct-new) (w.ty-sym)) (w.emit1 S (w.op-end))
        (l.emit-sym-globals S (+ I 1) N Mut)))

(define l.emit-dyn-globals
  _ I N -> true where (>= I N)
  S I N ->
    (do (bb.push S (w.val-i32)) (bb.push S 1)
        (w.emit-s S (w.op-i32-const) -1) (w.emit1 S (w.op-end))
        (l.emit-dyn-globals S (+ I 1) N)))

(define l.emit-zclos-globals
  _ _ I N -> true where (>= I N)
  S ZClosFns I N ->
    (do (bb.push S (w.val-ref)) (bb.sleb128 S (w.ty-closure)) (bb.push S 0)
        (w.emit-u S (w.op-ref-func) (vb.get ZClosFns I))
        (w.emit-s S (w.op-ref-null) (w.ty-env))
        (w.emit-gc-u S (w.gc-struct-new) (w.ty-closure))
        (w.emit1 S (w.op-end))
        (l.emit-zclos-globals S ZClosFns (+ I 1) N)))

\\ A closure may return through another module's map, apply1 or direct
\\ import. Keep the marker and its pending frames in the same VM.
(define l.drive-globals
  -> [["$unwind" [ref-null (w.ty-unwind)] 0]
      ["$fuel" i32 1]
      ["$stack" [ref-null (w.ty-frame)] 1]
      ["$seg_head" [ref-null (w.ty-frame)] 1]
      ["$seg_tail" [ref-null (w.ty-frame)] 1]
      ["$pending" [ref-null (w.ty-frame)] 1]])

(define l.import-drive-globals
  _ [] -> true
  S [[Name Ty Mut] | Rest] ->
    (do (bb.name S "drive") (bb.name S Name) (bb.push S 3)
        (w.emit-val-type S Ty) (bb.push S Mut)
        (l.import-drive-globals S Rest)))

(define l.export-drive-globals
  _ [] _ -> true
  Exps [[Name | _] | Rest] I ->
    (do (vb.push Exps [Name 3 I])
        (l.export-drive-globals Exps Rest (+ I 1))))

(define l.emit-drive-globals
  S ->
    (do
        (w.emit-ref-null-ty S (w.ty-unwind)) (bb.push S 0) (w.emit-gc-u S (w.gc-struct-new) (w.ty-unwind)) (w.emit1 S (w.op-end))
        (bb.push S (w.val-i32)) (bb.push S 1) (w.emit-s S (w.op-i32-const) 2048) (w.emit1 S (w.op-end))
        (w.emit-ref-null-ty S (w.ty-frame)) (bb.push S 1) (w.emit-s S (w.op-ref-null) (w.ty-frame)) (w.emit1 S (w.op-end))
        (w.emit-ref-null-ty S (w.ty-frame)) (bb.push S 1) (w.emit-s S (w.op-ref-null) (w.ty-frame)) (w.emit1 S (w.op-end))
        (w.emit-ref-null-ty S (w.ty-frame)) (bb.push S 1) (w.emit-s S (w.op-ref-null) (w.ty-frame)) (w.emit1 S (w.op-end))
        (w.emit-ref-null-ty S (w.ty-frame)) (bb.push S 1) (w.emit-s S (w.op-ref-null) (w.ty-frame)) (w.emit1 S (w.op-end))))

(define l.build-global-section
  SymCount DynCount ZClosFns Dyn? DriveImports ->
    (let S (bb.new 512)
         ZCount (vb.len ZClosFns)
         LocalCount (- (w.g-base-count) (p.len DriveImports))
         SingMut (if Dyn? 1 0)
         SymValsCap (if Dyn? 0 (l.sym-vals-cap SymCount))
      (do
        (bb.uleb128 S (+ (+ (+ (+ LocalCount SymCount) DynCount) 1) ZCount))
        (if (empty? DriveImports) (l.emit-drive-globals S) true)
        (w.emit-ref-null-ty S (w.ty-nil)) (bb.push S SingMut) (w.emit-gc-u S (w.gc-struct-new) (w.ty-nil)) (w.emit1 S (w.op-end))
        (w.emit-ref-null-ty S (w.ty-bool)) (bb.push S SingMut) (w.emit-s S (w.op-i32-const) 1) (w.emit-gc-u S (w.gc-struct-new) (w.ty-bool)) (w.emit1 S (w.op-end))
        (w.emit-ref-null-ty S (w.ty-bool)) (bb.push S SingMut) (w.emit-s S (w.op-i32-const) 0) (w.emit-gc-u S (w.gc-struct-new) (w.ty-bool)) (w.emit1 S (w.op-end))
        (l.emit-sym-globals S 0 SymCount SingMut)
        (l.emit-dyn-globals S 0 DynCount)
        (bb.push S (w.val-ref)) (bb.sleb128 S (w.ty-vec)) (bb.push S SingMut)
          (w.emit-s S (w.op-i32-const) SymValsCap)
          (w.emit-gc-u S (w.gc-array-new-default) (w.ty-vec))
          (w.emit1 S (w.op-end))
        (l.emit-zclos-globals S ZClosFns 0 ZCount)
        S)))

(define l.collect-exports-and-decls
  _ _ I N ExpVB DeclVB -> true where (>= I N)
  AllFns ImpCount I N ExpVB DeclVB ->
    (let F (vb.get AllFns I)
         FIdx (+ ImpCount I)
      (do (if (not (= (l.wf-exp F) ""))
                (vb.push ExpVB [(l.wf-exp F) 0 FIdx])
                true)
            (if (l.wf-decl? F)
                (vb.push DeclVB FIdx)
                true)
            (l.collect-exports-and-decls AllFns ImpCount (+ I 1) N ExpVB DeclVB))))

(define l.emit-exports-h
  _ _ I N -> true where (>= I N)
  S ExpVB I N ->
    (let E (vb.get ExpVB I)
      (do (bb.name S (hd E))
          (bb.push S (hd (tl E)))
          (bb.uleb128 S (hd (tl (tl E))))
          (l.emit-exports-h S ExpVB (+ I 1) N))))

(define l.emit-locals-list
  _ [] -> true
  B [Ty | Rest] ->
    (do (bb.uleb128 B 1) (w.emit-val-type B Ty)
        (l.emit-locals-list B Rest)))

(define l.emit-code-bodies
  _ _ I N -> true where (>= I N)
  S AllFns I N ->
    (let F (vb.get AllFns I)
         Locs (l.wf-locals F)
         Body (l.wf-body F)
         FnB (bb.new (+ (bb.len Body) 16))
      (do (bb.uleb128 FnB (p.len Locs))
                (l.emit-locals-list FnB Locs)
                (bb.append-bb FnB Body)
                (bb.uleb128 S (bb.len FnB))
                (bb.append-bb S FnB)
                (l.emit-code-bodies S AllFns (+ I 1) N))))

\\ ---- Custom Section: "shen-wasm-meta" (Deterministic JSON) ----

(define l.hex-digit
  N -> (if (< N 10) (+ 48 N) (+ 87 N)))

(define l.emit-json-esc-loop
  B Str I ->
    (let C (shen-wasm.str-scan 4 Str I)
      (cond
        ((< C 0) B)
        ((= C 34) (do (bb.push B 92) (bb.push B 34) (l.emit-json-esc-loop B Str (+ I 1))))
        ((= C 92) (do (bb.push B 92) (bb.push B 92) (l.emit-json-esc-loop B Str (+ I 1))))
        ((= C 10) (do (bb.push B 92) (bb.push B 110) (l.emit-json-esc-loop B Str (+ I 1))))
        ((= C 13) (do (bb.push B 92) (bb.push B 114) (l.emit-json-esc-loop B Str (+ I 1))))
        ((= C 9)  (do (bb.push B 92) (bb.push B 116) (l.emit-json-esc-loop B Str (+ I 1))))
        ((< C 32)
          (do (bb.push B 92) (bb.push B 117) (bb.push B 48) (bb.push B 48)
              (bb.push B (l.hex-digit (bb.idiv C 16)))
              (bb.push B (l.hex-digit (bb.imod C 16)))
              (l.emit-json-esc-loop B Str (+ I 1))))
        (true (do (bb.push-utf8-cp B C) (l.emit-json-esc-loop B Str (+ I 1)))))))

(define l.emit-json-str
  B Str -> (do (bb.push B 34) (l.emit-json-esc-loop B Str 0) (bb.push B 34)))

(define l.emit-json-str-vb-h
  _ _ I N -> true where (>= I N)
  B V I N ->
    (do (if (> I 0) (bb.push B 44) true)
        (l.emit-json-str B (vb.get V I))
        (l.emit-json-str-vb-h B V (+ I 1) N)))

(define l.emit-json-str-vb
  B V -> (do (bb.push B 91) (l.emit-json-str-vb-h B V 0 (vb.len V)) (bb.push B 93)))

(define l.emit-json-ext-h
  _ [] _ -> true
  B [[Name | Arity] | Rest] First? ->
    (do (if First? true (bb.push B 44))
        (l.emit-json-str B (str Name))
        (bb.push B 58)
        (bb.utf8-str B (str Arity))
        (l.emit-json-ext-h B Rest false)))

(define l.emit-json-key
  B Key First? ->
    (do (if First? true (bb.push B 44))
        (l.emit-json-str B Key)
        (bb.push B 58)))

(define l.build-meta-section
  Ctx ExtPairs ->
    (let S (bb.new 4096)
      (do (bb.name S "shen-wasm-meta")
          (bb.push S 123)
          (l.emit-json-key S "symbols" true)
          (l.emit-json-str-vb S (<-address (l.ctx-sym-tbl Ctx) 1))
          (l.emit-json-key S "strings" false)
          (l.emit-json-str-vb S (<-address (l.ctx-str-tbl Ctx) 1))
          (l.emit-json-key S "redefinableFnNames" false)
          (l.emit-json-str-vb S (l.ctx-dyn-names Ctx))
          (l.emit-json-key S "deepCalls" false)
          (bb.utf8-str S (if (l.ctx-deep? Ctx) "true" "false"))
          (l.emit-json-key S "redefinable" false)
          (bb.utf8-str S (if (l.ctx-redef? Ctx) "true" "false"))
          (l.emit-json-key S "externalFns" false)
          (bb.push S 123)
          (l.emit-json-ext-h S ExtPairs true)
          (bb.push S 125)
          (bb.push S 125)
          S)))

\\ ============================================================================
\\ Top-Level Lowering & Serialization Driver
\\ ============================================================================

(define l.preintern-errors
  StrTbl ->
    (let V (absvector 9)
      (do (address-> V 0 (tbl.intern StrTbl "expected a number"))
          (address-> V 1 (tbl.intern StrTbl "division by zero"))
          (address-> V 2 (tbl.intern StrTbl "absvector: expected non-negative integer size"))
          (address-> V 3 (tbl.intern StrTbl "<-address: index out of bounds"))
          (address-> V 4 (tbl.intern StrTbl "address->: index out of bounds"))
          (address-> V 5 (tbl.intern StrTbl "attempted to apply non-function"))
          (address-> V 6 (tbl.intern StrTbl "error-to-string: expected error"))
          (address-> V 7 (tbl.intern StrTbl "hd: expected a non-empty list"))
          (address-> V 8 (tbl.intern StrTbl "tl: expected a non-empty list"))
          V)))

(define l.register-ext-imports
  [] _ _ -> true
  [[Name | _] | Rest] Idx Map ->
    (do (shen.dict-> Map Name Idx)
        (l.register-ext-imports Rest (+ Idx 1) Map)))

(define l.register-user-fns
  [] _ _ _ _ _ -> true
  [[fn Name Kind _ _ _] | Rest] Idx UMap Redef? DynMap DynNames ->
    (do (shen.dict-> UMap Name Idx)
        (if (and Redef? (= Kind defun))
            (let Slot (vb.len DynNames)
              (do (shen.dict-> DynMap Name Slot)
                  (vb.push DynNames (str Name))))
            true)
        (l.register-user-fns Rest (+ Idx 1) UMap Redef? DynMap DynNames)))

(define l.prescan-atom
  Ctx [sym-lit S] -> (do (l.intern-sym Ctx S) true)
  Ctx [str S] -> (do (l.intern-str Ctx S) true)
  _ _ -> true)

(define l.prescan-atoms
  _ [] -> true
  Ctx [A | Rest] -> (do (l.prescan-atom Ctx A) (l.prescan-atoms Ctx Rest)))

(define l.prescan-test
  Ctx [test-atom A] -> (l.prescan-atom Ctx A)
  Ctx [test-eq-fast _ L R] -> (do (l.prescan-atom Ctx L) (l.prescan-atom Ctx R))
  Ctx [test-prim _ Args] -> (l.prescan-atoms Ctx Args))

(define l.prescan-c
  Ctx [atom A] -> (l.prescan-atom Ctx A)
  Ctx [eq-fast _ L R] -> (do (l.prescan-atom Ctx L) (l.prescan-atom Ctx R))
  Ctx [make-closure _ Caps] -> (l.prescan-atoms Ctx Caps)
  Ctx [prim-call _ Args] -> (l.prescan-atoms Ctx Args)
  Ctx [direct-call _ Args _] -> (l.prescan-atoms Ctx Args)
  Ctx [closure-call C A _] -> (do (l.prescan-atom Ctx C) (l.prescan-atom Ctx A))
  Ctx [if Test C A] -> (do (l.prescan-test Ctx Test) (l.prescan-a Ctx C) (l.prescan-a Ctx A))
  Ctx [try-inline Body _ HBody HExpr] ->
    (do (l.prescan-a Ctx Body)
        (if (not (= HBody *none*)) (l.prescan-a Ctx HBody) true)
        (if (not (= HExpr *none*)) (l.prescan-atom Ctx HExpr) true)))

(define l.prescan-a
  Ctx [halt C] -> (l.prescan-c Ctx C)
  Ctx [anf-let _ Init Body] -> (do (l.prescan-c Ctx Init) (l.prescan-a Ctx Body)))

(define l.prescan-fns
  _ [] -> true
  Ctx [[fn _ _ _ _ Body] | Rest] -> (do (l.prescan-a Ctx Body) (l.prescan-fns Ctx Rest)))

(define l.append-vb
  Dst Src I N -> true where (>= I N)
  Dst Src I N -> (do (vb.push Dst (vb.get Src I)) (l.append-vb Dst Src (+ I 1) N)))

(define l.emit-init-syms
  _ I N -> true where (>= I N)
  B I N ->
    (do (w.emit-u B (w.op-local-get) 3)
        (w.emit-gc-s B (w.gc-ref-cast) (w.ty-vec))
        (w.emit-s B (w.op-i32-const) I)
        (w.emit-gc-u B (w.gc-array-get) (w.ty-vec))
        (w.emit-gc-s B (w.gc-ref-cast) (w.ty-sym))
        (w.emit-u B (w.op-global-set) (+ (w.g-base-count) I))
        (l.emit-init-syms B (+ I 1) N)))

(define l.build-init-singletons
  SymCount GSymVals ->
    (let B (bb.new (+ 64 (* SymCount 16)))
      (do (w.emit-u B (w.op-local-get) 0) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-nil)) (w.emit-u B (w.op-global-set) (w.g-nil))
          (w.emit-u B (w.op-local-get) 1) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-bool)) (w.emit-u B (w.op-global-set) (w.g-true))
          (w.emit-u B (w.op-local-get) 2) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-bool)) (w.emit-u B (w.op-global-set) (w.g-false))
          (w.emit-u B (w.op-local-get) 4) (w.emit-gc-s B (w.gc-ref-cast) (w.ty-vec)) (w.emit-u B (w.op-global-set) GSymVals)
          (l.emit-init-syms B 0 SymCount)
          (w.emit1 B (w.op-end))
          (l.mk-wfunc "$init_singletons" [eqref eqref eqref eqref eqref] [] [] B false))))

(define l.ext-pairs-to-lists
  [] -> []
  [[Name | Arity] | Rest] -> [[(str Name) Arity] | (l.ext-pairs-to-lists Rest)])

\\ ============================================================================
\\ Tarjan SCC-Scoped Fuel Analysis (O(V + E))
\\ ============================================================================

(define l.cg-c
  From [direct-call Target _ _] UserIdx EdgesSeen HasDyn EdgesAcc ->
    (if (>= (d.get UserIdx Target -1) 0)
        (if (d.has? EdgesSeen Target)
            EdgesAcc
            (do (shen.dict-> EdgesSeen Target true)
                [Target | EdgesAcc]))
        (do (shen.dict-> HasDyn From true) EdgesAcc))
  From [closure-call _ _ _] _ _ HasDyn EdgesAcc ->
    (do (shen.dict-> HasDyn From true) EdgesAcc)
  From [prim-call thaw _] _ _ HasDyn EdgesAcc ->
    (do (shen.dict-> HasDyn From true) EdgesAcc)
  From [prim-call eval-kl _] _ _ HasDyn EdgesAcc ->
    (do (shen.dict-> HasDyn From true) EdgesAcc)
  From [if _ C A] UserIdx EdgesSeen HasDyn EdgesAcc ->
    (let Acc1 (l.cg-a From C UserIdx EdgesSeen HasDyn EdgesAcc)
      (l.cg-a From A UserIdx EdgesSeen HasDyn Acc1))
  From [try-inline Body _ HBody HExpr] UserIdx EdgesSeen HasDyn EdgesAcc ->
    (let Acc1 (l.cg-a From Body UserIdx EdgesSeen HasDyn EdgesAcc)
      (let Acc2 (if (not (= HBody *none*))
                    (l.cg-a From HBody UserIdx EdgesSeen HasDyn Acc1)
                    Acc1)
        (do (if (not (= HExpr *none*)) (shen.dict-> HasDyn From true) true)
            Acc2)))
  _ _ _ _ _ EdgesAcc -> EdgesAcc)

(define l.cg-a
  From [halt C] UserIdx EdgesSeen HasDyn EdgesAcc ->
    (l.cg-c From C UserIdx EdgesSeen HasDyn EdgesAcc)
  From [anf-let _ Init Body] UserIdx EdgesSeen HasDyn EdgesAcc ->
    (let Acc1 (l.cg-c From Init UserIdx EdgesSeen HasDyn EdgesAcc)
      (l.cg-a From Body UserIdx EdgesSeen HasDyn Acc1)))

(define l.cg-add-rev
  _ [] _ -> true
  From [To | Rest] RevD ->
    (do (shen.dict-> RevD To [From | (d.get RevD To [])])
        (l.cg-add-rev From Rest RevD)))

(define l.cg-build-fns
  [] _ _ _ _ -> true
  [[fn Name _ _ _ Body] | Rest] UserIdx EdgesD RevD HasDyn ->
    (let Seen (shen.dict 16)
         Edges (l.cg-a Name Body UserIdx Seen HasDyn [])
      (do (shen.dict-> EdgesD Name Edges)
          (l.cg-add-rev Name Edges RevD)
          (l.cg-build-fns Rest UserIdx EdgesD RevD HasDyn))))

(define l.tarjan-min
  A B -> (if (< A B) A B))

(define l.tarjan-pop-scc
  Stk OnStk Target Acc ->
    (let W (vb.pop Stk)
      (do (shen.dict-> OnStk W false)
          (let Acc2 [W | Acc]
            (if (= W Target) Acc2 (l.tarjan-pop-scc Stk OnStk Target Acc2))))))

(define l.tarjan-mark-cycle
  [] _ -> true
  [N | Rest] InCycle ->
    (do (shen.dict-> InCycle N true)
        (l.tarjan-mark-cycle Rest InCycle)))

(define l.tarjan-neighbors
  _ [] _ -> true
  V [W | Rest] TSt ->
    (let IdxD (<-address TSt 1)
         LowD (<-address TSt 2)
         OnStk (<-address TSt 3)
      (do (if (< (d.get IdxD W -1) 0)
              (do (l.tarjan-connect W TSt)
                  (shen.dict-> LowD V (l.tarjan-min (d.get LowD V 0) (d.get LowD W 0))))
              (if (d.get OnStk W false)
                  (shen.dict-> LowD V (l.tarjan-min (d.get LowD V 0) (d.get IdxD W 0)))
                  true))
          (l.tarjan-neighbors V Rest TSt))))

(define l.tarjan-connect
  V TSt ->
    (let CurIdx (<-address TSt 0)
         IdxD (<-address TSt 1)
         LowD (<-address TSt 2)
         OnStk (<-address TSt 3)
         Stk (<-address TSt 4)
         EdgesD (<-address TSt 5)
         InCycle (<-address TSt 6)
      (do (shen.dict-> IdxD V CurIdx)
          (shen.dict-> LowD V CurIdx)
          (address-> TSt 0 (+ CurIdx 1))
          (vb.push Stk V)
          (shen.dict-> OnStk V true)
          (let Neighbors (d.get EdgesD V [])
            (do (l.tarjan-neighbors V Neighbors TSt)
                (if (= (d.get LowD V -1) (d.get IdxD V -2))
                    (let Scc (l.tarjan-pop-scc Stk OnStk V [])
                      (if (or (cons? (tl Scc)) (p.mem? V Neighbors))
                          (l.tarjan-mark-cycle Scc InCycle)
                          true))
                    true))))))

(define l.tarjan-all
  [] _ -> true
  [[fn Name _ _ _ _] | Rest] TSt ->
    (do (if (< (d.get (<-address TSt 1) Name -1) 0)
            (l.tarjan-connect Name TSt)
            true)
        (l.tarjan-all Rest TSt)))

(define l.prop-dyn-seed
  [] _ _ _ -> true
  [[fn Name _ _ _ _] | Rest] HasDyn ReachD Q ->
    (do (if (d.has? HasDyn Name)
            (do (shen.dict-> ReachD Name true)
                (vb.push Q Name)
                true)
            true)
        (l.prop-dyn-seed Rest HasDyn ReachD Q)))

(define l.prop-dyn-preds
  [] _ _ -> true
  [P | Rest] ReachD Q ->
    (do (if (not (d.has? ReachD P))
            (do (shen.dict-> ReachD P true)
                (vb.push Q P)
                true)
            true)
        (l.prop-dyn-preds Rest ReachD Q)))

(define l.prop-dyn-loop
  Q RevD ReachD ->
    (if (= (vb.len Q) 0)
        true
        (let Cur (vb.pop Q)
          (do (l.prop-dyn-preds (d.get RevD Cur []) ReachD Q)
              (l.prop-dyn-loop Q RevD ReachD)))))

(define l.mark-needs-fuel
  [] _ _ _ -> true
  [[fn Name Kind _ _ Body] | Rest] InCycle ReachD OutD ->
    (do (if (and (not (= Kind main))
                 (and (l.a-has-nontail? Body)
                      (or (d.has? InCycle Name) (d.has? ReachD Name))))
            (shen.dict-> OutD Name true)
            true)
        (l.mark-needs-fuel Rest InCycle ReachD OutD)))

(define l.seed-can-unwind
  [] _ _ _ _ -> true
  [[fn Name _ _ _ _] | Rest] NeedsD HasDyn CanUnwD Q ->
    (do (if (or (d.has? NeedsD Name) (d.has? HasDyn Name))
            (do (shen.dict-> CanUnwD Name true)
                (vb.push Q Name)
                true)
            true)
        (l.seed-can-unwind Rest NeedsD HasDyn CanUnwD Q)))

(define l.compute-needs-fuel
  Fns UserIdx ->
    (let EdgesD (shen.dict 1024)
         RevD (shen.dict 1024)
         HasDyn (shen.dict 256)
         InCycle (shen.dict 256)
         ReachD (shen.dict 512)
         NeedsD (shen.dict 512)
         CanUnwD (shen.dict 512)
         Q (vb.new 256)
         Q2 (vb.new 256)
         TSt (absvector 7)
      (do (l.cg-build-fns Fns UserIdx EdgesD RevD HasDyn)
          (address-> TSt 0 0)
          (address-> TSt 1 (shen.dict 1024))
          (address-> TSt 2 (shen.dict 1024))
          (address-> TSt 3 (shen.dict 1024))
          (address-> TSt 4 (vb.new 256))
          (address-> TSt 5 EdgesD)
          (address-> TSt 6 InCycle)
          (l.tarjan-all Fns TSt)
          (l.prop-dyn-seed Fns HasDyn ReachD Q)
          (l.prop-dyn-loop Q RevD ReachD)
          (l.mark-needs-fuel Fns InCycle ReachD NeedsD)
          (l.seed-can-unwind Fns NeedsD HasDyn CanUnwD Q2)
          (l.prop-dyn-loop Q2 RevD CanUnwD)
          [NeedsD CanUnwD])))

(define lower.compile-l6-impl
  L6Prog DeepCalls? Redef? Dyn? ->
    (let Fns (hd L6Prog)
         ExtPairs (hd (tl L6Prog))
         SymTbl (tbl.new 1024)
         StrTbl (tbl.new 512)
         DynMap (shen.dict 1024)
         DynNames (vb.new 256)
         ExtIdx (shen.dict 64)
         ImpCount (+ (w.imp-base-count) (p.len ExtPairs))
         UserIdx (shen.dict 2048)
         UserBase (+ ImpCount 47)
         AuxBase (+ UserBase (p.len Fns))
         AuxFuncs (vb.new 256)
         ErrIds (l.preintern-errors StrTbl)
         ZClosMap (shen.dict 256)
         ZClosFns (vb.new 128)
         Ctx (absvector 19)
      (do
                                  (address-> Ctx 0 DeepCalls?)
                                  (address-> Ctx 1 Redef?)
                                  (address-> Ctx 2 SymTbl)
                                  (address-> Ctx 3 StrTbl)
                                  (address-> Ctx 4 ImpCount)
                                  (address-> Ctx 5 ImpCount)
                                  (address-> Ctx 6 UserBase)
                                  (address-> Ctx 7 AuxBase)
                                  (address-> Ctx 8 UserIdx)
                                  (address-> Ctx 9 ExtIdx)
                                  (address-> Ctx 10 DynMap)
                                  (address-> Ctx 11 DynNames)
                                  (address-> Ctx 12 AuxFuncs)
                                  (address-> Ctx 13 ErrIds)
                                  (address-> Ctx 14 ZClosMap)
                                  (address-> Ctx 15 ZClosFns)
                                  (address-> Ctx 16 Dyn?)
                                  (l.register-ext-imports ExtPairs (w.imp-base-count) ExtIdx)
                                  (l.register-user-fns Fns UserBase UserIdx Redef? DynMap DynNames)
                                  (let FuelPair (if DeepCalls? (l.compute-needs-fuel Fns UserIdx) [(shen.dict 4) (shen.dict 4)])
                                    (do (address-> Ctx 17 (hd FuelPair))
                                        (address-> Ctx 18 (hd (tl FuelPair)))))
                                  (l.prescan-fns Ctx Fns)
                                  (let AllFns (vb.new (+ 64 (p.len Fns)))
                                    (do
                                      (l.build-runtime-funcs Ctx AllFns)
                                      (l.lower-user-fns Ctx Fns AllFns)
                                      (l.append-vb AllFns AuxFuncs 0 (vb.len AuxFuncs))
                                      (if Dyn?
                                          (vb.push AllFns (l.build-init-singletons (tbl.len SymTbl) (l.ctx-g-sym-vals Ctx)))
                                          true)
                                      [(lower.serialize Ctx ExtPairs AllFns)
                                       (vb.to-list (<-address SymTbl 1))
                                       (vb.to-list (<-address StrTbl 1))
                                       (l.ext-pairs-to-lists ExtPairs)])))))

(define lower.compile-l6
  L6Prog DeepCalls? Redef? ->
    (hd (lower.compile-l6-impl L6Prog DeepCalls? Redef? false)))

(define lower.compile-l6-dyn
  L6Prog ->
    (lower.compile-l6-impl L6Prog true false true))

(define lower.serialize
  Ctx ExtPairs AllFns ->
    (let AllImports (p.rev-append (p.rev (l.base-imports)) (l.ext-imports-h ExtPairs []))
         DriveImports (if (and (l.ctx-dyn? Ctx) (l.ctx-deep? Ctx)) (l.drive-globals) [])
         ImpCount (p.len AllImports)
         FnCount (vb.len AllFns)
         TyDict (shen.dict 128)
         ExtraTys (vb.new 64)
      (do
                (shen.dict-> TyDict (l.sig-key [[ref-null (w.ty-env)] eqref] [eqref]) (w.ty-fn1))
                (let ErrTagTy (l.intern-func-type TyDict ExtraTys [eqref] [])
                     OvTagTy (l.intern-func-type TyDict ExtraTys [] [])
                     ImpTys (l.register-imp-types AllImports TyDict ExtraTys (vb.new ImpCount))
                     FnTys (l.register-fn-types AllFns TyDict ExtraTys 0 FnCount (vb.new FnCount))
                     ExpVB (vb.new 256)
                     DeclVB (vb.new 256)
                  (do
                              (vb.push ExpVB ["$err_tag" 4 (w.tag-shen-err)])
                              (if (and (l.ctx-deep? Ctx) (not (l.ctx-dyn? Ctx)))
                                  (l.export-drive-globals ExpVB (l.drive-globals) 0) true)
                              (l.collect-exports-and-decls AllFns ImpCount 0 FnCount ExpVB DeclVB)
                              (let Out (bb.new 65536)
                                (do
                                  (bb.push-bytes Out [0 97 115 109 1 0 0 0])
                                  (bb.section Out (w.sec-type) (l.build-type-section ExtraTys))
                                  (let ImpSec (bb.new 256)
                                       Dyn? (l.ctx-dyn? Ctx)
                                    (do (bb.uleb128 ImpSec (if Dyn? (+ (+ ImpCount 1) (p.len DriveImports)) ImpCount))
                                        (l.emit-imports-h ImpSec AllImports ImpTys 0)
                                        (if Dyn?
                                            (do (bb.name ImpSec "host")
                                                (bb.name ImpSec "err_tag")
                                                (bb.push ImpSec 4)
                                                (bb.push ImpSec 0)
                                                (bb.uleb128 ImpSec ErrTagTy)
                                                (l.import-drive-globals ImpSec DriveImports))
                                            true)
                                        (bb.section Out (w.sec-import) ImpSec)))
                                  (let FnSec (bb.new 256)
                                    (do (bb.uleb128 FnSec FnCount)
                                        (l.emit-uleb-vb FnSec FnTys 0 FnCount)
                                        (bb.section Out (w.sec-function) FnSec)))
                                  (let TagSec (bb.new 16)
                                    (do (if (l.ctx-dyn? Ctx)
                                            (do (bb.uleb128 TagSec 1)
                                                (bb.push TagSec 0) (bb.uleb128 TagSec OvTagTy))
                                            (do (bb.uleb128 TagSec 2)
                                                (bb.push TagSec 0) (bb.uleb128 TagSec ErrTagTy)
                                                (bb.push TagSec 0) (bb.uleb128 TagSec OvTagTy)))
                                        (bb.section Out (w.sec-tag) TagSec)))
                                  (bb.section Out (w.sec-global)
                                    (l.build-global-section (tbl.len (l.ctx-sym-tbl Ctx)) (vb.len (l.ctx-dyn-names Ctx)) (l.ctx-zclos-fns Ctx) (l.ctx-dyn? Ctx) DriveImports))
                                  (let ExpSec (bb.new 1024)
                                    (do (bb.uleb128 ExpSec (vb.len ExpVB))
                                        (l.emit-exports-h ExpSec ExpVB 0 (vb.len ExpVB))
                                        (bb.section Out (w.sec-export) ExpSec)))
                                  (if (> (vb.len DeclVB) 0)
                                      (let ElSec (bb.new 256)
                                        (do (bb.uleb128 ElSec 1)
                                            (bb.push ElSec 3)
                                            (bb.push ElSec 0)
                                            (bb.uleb128 ElSec (vb.len DeclVB))
                                            (l.emit-uleb-vb ElSec DeclVB 0 (vb.len DeclVB))
                                            (bb.section Out (w.sec-element) ElSec)))
                                      true)
                                  (let CodeSec (bb.new 65536)
                                    (do (bb.uleb128 CodeSec FnCount)
                                        (l.emit-code-bodies CodeSec AllFns 0 FnCount)
                                        (bb.section Out (w.sec-code) CodeSec)))
                                  (bb.section Out (w.sec-custom) (l.build-meta-section Ctx ExtPairs))
                                  Out)))))))
