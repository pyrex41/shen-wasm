\\ ============================================================================
\\ wasm-opcodes.shen — WebAssembly 3.0 GC, Tail-Call, & Exception Constants
\\                     Matching src/compiler/wasmgc/binary.ts & lower.ts ABI
\\ ============================================================================

\\ ---- Value Types ----
(define w.val-i32       -> 127) \\ 0x7f
(define w.val-i64       -> 126) \\ 0x7e
(define w.val-f32       -> 125) \\ 0x7d
(define w.val-f64       -> 124) \\ 0x7c
(define w.val-funcref   -> 112) \\ 0x70
(define w.val-externref -> 111) \\ 0x6f
(define w.val-anyref    -> 110) \\ 0x6e
(define w.val-eqref     -> 109) \\ 0x6d
(define w.val-i31ref    -> 108) \\ 0x6c
(define w.val-structref -> 107) \\ 0x6b
(define w.val-arrayref  -> 106) \\ 0x6a
(define w.val-ref-null  -> 99)  \\ 0x63
(define w.val-ref       -> 100) \\ 0x64
(define w.val-void      -> 64)  \\ 0x40

\\ ---- Abstract Heap Types (signed s33 immediates for sleb128 -> 0x70..0x6a) ----
(define w.heap-func   -> -16) \\ 0x70
(define w.heap-extern -> -17) \\ 0x6f
(define w.heap-any    -> -18) \\ 0x6e
(define w.heap-eq     -> -19) \\ 0x6d
(define w.heap-i31    -> -20) \\ 0x6c
(define w.heap-struct -> -21) \\ 0x6b
(define w.heap-array  -> -22) \\ 0x6a

\\ ---- Core Opcodes ----
(define w.op-unreachable     -> 0)   \\ 0x00
(define w.op-nop             -> 1)   \\ 0x01
(define w.op-block           -> 2)   \\ 0x02
(define w.op-loop            -> 3)   \\ 0x03
(define w.op-if              -> 4)   \\ 0x04
(define w.op-else            -> 5)   \\ 0x05
(define w.op-throw           -> 8)   \\ 0x08
(define w.op-end             -> 11)  \\ 0x0b
(define w.op-br              -> 12)  \\ 0x0c
(define w.op-br-if           -> 13)  \\ 0x0d
(define w.op-return          -> 15)  \\ 0x0f
(define w.op-call            -> 16)  \\ 0x10
(define w.op-return-call     -> 18)  \\ 0x12
(define w.op-call-ref        -> 20)  \\ 0x14
(define w.op-return-call-ref -> 21)  \\ 0x15
(define w.op-drop            -> 26)  \\ 0x1a
(define w.op-select          -> 27)  \\ 0x1b
(define w.op-try-table       -> 31)  \\ 0x1f
(define w.op-local-get       -> 32)  \\ 0x20
(define w.op-local-set       -> 33)  \\ 0x21
(define w.op-local-tee       -> 34)  \\ 0x22
(define w.op-global-get      -> 35)  \\ 0x23
(define w.op-global-set      -> 36)  \\ 0x24
(define w.op-i32-const       -> 65)  \\ 0x41
(define w.op-f64-const       -> 68)  \\ 0x44
(define w.op-i32-eqz         -> 69)  \\ 0x45
(define w.op-i32-eq          -> 70)  \\ 0x46
(define w.op-i32-ne          -> 71)  \\ 0x47
(define w.op-i32-lt-s        -> 72)  \\ 0x48
(define w.op-i32-lt-u        -> 73)  \\ 0x49
(define w.op-i32-gt-s        -> 74)  \\ 0x4a
(define w.op-i32-le-s        -> 76)  \\ 0x4c
(define w.op-i32-ge-s        -> 78)  \\ 0x4e
(define w.op-f64-eq          -> 97)  \\ 0x61
(define w.op-f64-ne          -> 98)  \\ 0x62
(define w.op-f64-lt          -> 99)  \\ 0x63
(define w.op-f64-gt          -> 100) \\ 0x64
(define w.op-f64-le          -> 101) \\ 0x65
(define w.op-f64-ge          -> 102) \\ 0x66
(define w.op-i32-add         -> 106) \\ 0x6a
(define w.op-i32-sub         -> 107) \\ 0x6b
(define w.op-i32-mul         -> 108) \\ 0x6c
(define w.op-i32-rem-u       -> 112) \\ 0x70
(define w.op-i32-and         -> 113) \\ 0x71
(define w.op-i32-or          -> 114) \\ 0x72
(define w.op-i32-shl         -> 116) \\ 0x74
(define w.op-i32-shr-s       -> 117) \\ 0x75
(define w.op-f64-trunc       -> 157) \\ 0x9d
(define w.op-f64-add         -> 160) \\ 0xa0
(define w.op-f64-sub         -> 161) \\ 0xa1
(define w.op-f64-mul         -> 162) \\ 0xa2
(define w.op-f64-div         -> 163) \\ 0xa3
(define w.op-i32-trunc-f64-s -> 170) \\ 0xaa
(define w.op-f64-convert-i32-s -> 183) \\ 0xb7
(define w.op-ref-null        -> 208) \\ 0xd0
(define w.op-ref-is-null     -> 209) \\ 0xd1
(define w.op-ref-func        -> 210) \\ 0xd2
(define w.op-ref-eq          -> 211) \\ 0xd3
(define w.op-br-on-non-null  -> 214) \\ 0xd6
(define w.op-gc-prefix       -> 251) \\ 0xfb

\\ ---- GC Sub-Opcodes (after 0xfb) ----
(define w.gc-struct-new        -> 0)
(define w.gc-struct-get        -> 2)
(define w.gc-struct-set        -> 5)
(define w.gc-array-new         -> 6)
(define w.gc-array-new-default -> 7)
(define w.gc-array-new-fixed   -> 8)
(define w.gc-array-get         -> 11)
(define w.gc-array-set         -> 14)
(define w.gc-array-len         -> 15)
(define w.gc-ref-test          -> 20)
(define w.gc-ref-cast          -> 22)
(define w.gc-ref-cast-null     -> 23)
(define w.gc-br-on-cast        -> 24)
(define w.gc-ref-i31           -> 28)
(define w.gc-i31-get-s         -> 29)

\\ ---- Composite Type Tags & Section IDs ----
(define w.ty-tag-array   -> 94) \\ 0x5e
(define w.ty-tag-struct  -> 95) \\ 0x5f
(define w.ty-tag-func    -> 96) \\ 0x60
(define w.ty-tag-rec     -> 78) \\ 0x4e
(define w.sec-custom     -> 0)
(define w.sec-type       -> 1)
(define w.sec-import     -> 2)
(define w.sec-function   -> 3)
(define w.sec-global     -> 6)
(define w.sec-export     -> 7)
(define w.sec-element    -> 9)
(define w.sec-code       -> 10)
(define w.sec-tag        -> 13)

\\ ---- Fixed Core WasmGC Type Indices (0..12) ----
(define w.ty-nil     -> 0)
(define w.ty-bool    -> 1)
(define w.ty-float   -> 2)
(define w.ty-sym     -> 3)
(define w.ty-str     -> 4)
(define w.ty-cons    -> 5)
(define w.ty-vec     -> 6)
(define w.ty-env     -> 7)
(define w.ty-fn1     -> 8)
(define w.ty-closure -> 9)
(define w.ty-err     -> 10)
(define w.ty-unwind  -> 11)
(define w.ty-frame   -> 12)

\\ ---- Fixed Exception Tags ----
(define w.tag-shen-err     -> 0)
(define w.tag-i31-overflow -> 1)

\\ ---- Fixed Globals (0..8) ----
\\ Imported globals come first. A dynamic module uses its VM's driver.
(define w.g-unwind   -> 0)
(define w.g-fuel     -> 1)
(define w.g-stack    -> 2)
(define w.g-seg-head -> 3)
(define w.g-seg-tail -> 4)
(define w.g-pending  -> 5)
(define w.g-nil      -> 6)
(define w.g-true     -> 7)
(define w.g-false    -> 8)
(define w.g-base-count -> 9)

\\ ---- Fixed Host Imports (0..22) ----
(define w.imp-const-str       -> 0)
(define w.imp-str-cn          -> 1)
(define w.imp-str-pos         -> 2)
(define w.imp-str-tlstr       -> 3)
(define w.imp-val-to-str      -> 4)
(define w.imp-str-to-n        -> 5)
(define w.imp-n-to-str        -> 6)
(define w.imp-str-eq          -> 7)
(define w.imp-intern          -> 8)
(define w.imp-global-set      -> 9)
(define w.imp-global-get      -> 10)
(define w.imp-simple-error    -> 11)
(define w.imp-trap-call       -> 12)
(define w.imp-eval-kl         -> 13)
(define w.imp-get-time        -> 14)
(define w.imp-io-op           -> 15)
(define w.imp-eval-apply      -> 16)
(define w.imp-global-try-get  -> 17)
(define w.imp-str-try-pos     -> 18)
(define w.imp-str-try-tlstr   -> 19)
(define w.imp-str-try-to-n    -> 20)
(define w.imp-str-try-byte-at -> 21)
(define w.imp-eval-call-dyn   -> 22)
(define w.imp-val-hash        -> 23)
(define w.imp-str-scan        -> 24)
(define w.imp-base-count      -> 25)

\\ ---- Bytecode Emission Helpers ----

(define w.emit1
  B Op -> (bb.push B Op))

(define w.emit2
  B Op A -> (do (bb.push B Op) (bb.push B A)))

(define w.emit-u
  B Op U -> (do (bb.push B Op) (bb.uleb128 B U)))

(define w.emit-s
  B Op S -> (do (bb.push B Op) (bb.sleb128 B S)))

(define w.emit-gc
  B Sub -> (do (bb.push B (w.op-gc-prefix)) (bb.uleb128 B Sub)))

(define w.emit-gc-u
  B Sub U -> (do (bb.push B (w.op-gc-prefix)) (bb.uleb128 B Sub) (bb.uleb128 B U)))

(define w.emit-gc-s
  B Sub S -> (do (bb.push B (w.op-gc-prefix)) (bb.uleb128 B Sub) (bb.sleb128 B S)))

(define w.emit-gc-uu
  B Sub U1 U2 -> (do (bb.push B (w.op-gc-prefix))
                     (bb.uleb128 B Sub)
                     (bb.uleb128 B U1)
                     (bb.uleb128 B U2)))

(define w.emit-ref-null-ty
  B TyIdx -> (do (bb.push B (w.val-ref-null)) (bb.sleb128 B TyIdx)))

(define w.emit-val-type
  B eqref -> (bb.push B (w.val-eqref))
  B i32 -> (bb.push B (w.val-i32))
  B f64 -> (bb.push B (w.val-f64))
  B externref -> (bb.push B (w.val-externref))
  B [ref-null Ty] -> (w.emit-ref-null-ty B Ty))

(define w.emit-block-ref
  B TyIdx -> (do (bb.push B (w.op-block)) (bb.push B (w.val-ref)) (bb.sleb128 B TyIdx)))

(define w.emit-br-on-cast-eq
  B Label TargetTy ->
    (do (bb.push B (w.op-gc-prefix))
        (bb.uleb128 B (w.gc-br-on-cast))
        (bb.push B 1)
        (bb.uleb128 B Label)
        (bb.sleb128 B (w.heap-eq))
        (bb.sleb128 B TargetTy)))
