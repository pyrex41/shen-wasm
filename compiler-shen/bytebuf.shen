\\ ============================================================================
\\ bytebuf.shen — Pure Shen 43.7 O(1) Growable Byte/Vector Buffers,
\\                LEB128, IEEE-754 f64 Encoding, UTF-8, & Deterministic Tables
\\ ============================================================================

\\ ---- Integer Floor / Div / Mod Helpers (pure Shen 43.7 arithmetic) ----

(define bb.floor-pos-step
  X Lo Step -> (if (>= (+ Lo Step) X)
                   (if (= (+ Lo Step) X) (+ Lo Step) Lo)
                   (bb.floor-pos-step X (+ Lo Step) (* Step 2))))

(define bb.floor-pos-bin
  X Lo Hi -> (if (<= (- Hi Lo) 1)
                 (if (<= Hi X) Hi Lo)
                 (let Mid (+ Lo (bb.half (- Hi Lo)))
                   (if (<= Mid X)
                       (bb.floor-pos-bin X Mid Hi)
                       (bb.floor-pos-bin X Lo Mid)))))

(define bb.half-h
  N Step Acc -> (if (< N 2)
                    Acc
                    (if (>= N (* Step 2))
                        (bb.half-h (- N (* Step 2)) (* Step 2) (+ Acc Step))
                        (bb.half-h N 1 Acc))))

(define bb.half
  N -> (bb.half-h N 1 0))

(define bb.floor-pos
  X -> (if (< X 1)
           0
           (let Lo (bb.floor-pos-step X 0 1)
             (let Hi (if (= Lo 0) 1 (* Lo 2))
               (bb.floor-pos-bin X Lo Hi)))))

(define bb.floor
  X -> (if (>= X 0)
           (bb.floor-pos X)
           (let Ax (- 0 X)
             (let F (bb.floor-pos Ax)
               (if (= F Ax) (- 0 F) (- (- 0 F) 1))))))

(define bb.idiv
  A B -> (bb.floor (/ A B)))

(define bb.imod
  A B -> (- A (* (bb.idiv A B) B)))

\\ ---- Growable Byte Buffer: [Cap Len DataVec] ----

(define bb.new
  Cap -> (let C (if (< Cap 16) 16 Cap)
           (let B (absvector 3)
             (do (address-> B 0 C)
                 (address-> B 1 0)
                 (address-> B 2 (absvector C))
                 B))))

(define bb.len
  B -> (<-address B 1))

(define bb.get
  B I -> (<-address (<-address B 2) I))

(define bb.copy-loop
  Dst Src I N -> (if (>= I N)
                     Dst
                     (do (address-> Dst I (<-address Src I))
                         (bb.copy-loop Dst Src (+ I 1) N))))

(define bb.ensure
  B Need -> (let Cap (<-address B 0)
              (if (<= Need Cap)
                  B
                  (let NewCap (if (> (* Cap 2) Need) (* Cap 2) Need)
                    (let OldData (<-address B 2)
                      (let NewData (absvector NewCap)
                        (do (bb.copy-loop NewData OldData 0 (<-address B 1))
                            (address-> B 0 NewCap)
                            (address-> B 2 NewData)
                            B)))))))

(define bb.push
  B Byte -> (let Len (<-address B 1)
              (do (bb.ensure B (+ Len 1))
                  (address-> (<-address B 2) Len Byte)
                  (address-> B 1 (+ Len 1))
                  B)))

(define bb.push-bytes
  B [] -> B
  B [X | Rest] -> (bb.push-bytes (bb.push B X) Rest))

(define bb.append-loop
  DstData SrcData DstOff I N ->
    (if (>= I N)
        DstData
        (do (address-> DstData (+ DstOff I) (<-address SrcData I))
            (bb.append-loop DstData SrcData DstOff (+ I 1) N))))

(define bb.append-bb
  Dst Src -> (let DL (<-address Dst 1)
               (let SL (<-address Src 1)
                 (do (bb.ensure Dst (+ DL SL))
                     (bb.append-loop (<-address Dst 2) (<-address Src 2) DL 0 SL)
                     (address-> Dst 1 (+ DL SL))
                     Dst))))

\\ ---- LEB128 Encoders ----

(define bb.uleb128-loop
  B V -> (let Byte (bb.imod V 128)
           (let Next (bb.idiv V 128)
             (if (= Next 0)
                 (bb.push B Byte)
                 (do (bb.push B (+ Byte 128))
                     (bb.uleb128-loop B Next))))))

(define bb.uleb128
  B V -> (bb.uleb128-loop B V))

(define bb.sleb128-loop
  B V -> (let Byte (bb.imod V 128)
           (let Next (bb.idiv (- V Byte) 128)
             (let SignSet (>= Byte 64)
               (if (or (and (= Next 0) (not SignSet))
                       (and (= Next -1) SignSet))
                   (bb.push B Byte)
                   (do (bb.push B (+ Byte 128))
                       (bb.sleb128-loop B Next)))))))

(define bb.sleb128
  B V -> (bb.sleb128-loop B V))

\\ ---- Pure Shen IEEE-754 Little-Endian 64-bit Float Encoder ----

(define bb.f64-pow2-pos
  0 -> 1
  N -> (let Half (bb.f64-pow2-pos (bb.idiv N 2))
         (let Sq (* Half Half)
           (if (= (bb.imod N 2) 1) (* Sq 2) Sq))))

(define bb.f64-norm-hi
  X E -> (if (< X 2)
             [X E]
             (if (>= X 4294967296)
                 (bb.f64-norm-hi (/ X 4294967296) (+ E 32))
                 (if (>= X 65536)
                     (bb.f64-norm-hi (/ X 65536) (+ E 16))
                     (if (>= X 256)
                         (bb.f64-norm-hi (/ X 256) (+ E 8))
                         (bb.f64-norm-hi (/ X 2) (+ E 1)))))))

(define bb.f64-norm-lo
  X E -> (if (or (>= X 1) (<= E -1022))
             [X E]
             (if (and (< X (/ 1 4294967296)) (>= (- E 32) -1022))
                 (bb.f64-norm-lo (* X 4294967296) (- E 32))
                 (if (and (< X (/ 1 65536)) (>= (- E 16) -1022))
                     (bb.f64-norm-lo (* X 65536) (- E 16))
                     (if (and (< X (/ 1 256)) (>= (- E 8) -1022))
                         (bb.f64-norm-lo (* X 256) (- E 8))
                         (bb.f64-norm-lo (* X 2) (- E 1)))))))

(define bb.f64-emit-parts
  B Sign BiasedExp Mant52 ->
    (let Hi20 (bb.idiv Mant52 4294967296)
      (let Lo32 (- Mant52 (* Hi20 4294967296))
        (let B0 (bb.imod Lo32 256)
          (let Lo24 (bb.idiv Lo32 256)
            (let B1 (bb.imod Lo24 256)
              (let Lo16 (bb.idiv Lo24 256)
                (let B2 (bb.imod Lo16 256)
                  (let B3 (bb.idiv Lo16 256)
                    (let B4 (bb.imod Hi20 256)
                      (let Hi12 (bb.idiv Hi20 256)
                        (let B5 (bb.imod Hi12 256)
                          (let Top4 (bb.idiv Hi12 256)
                            (let B6 (+ (* (bb.imod BiasedExp 16) 16) Top4)
                              (let B7 (+ (* Sign 128) (bb.idiv BiasedExp 16))
                                (bb.push-bytes B [B0 B1 B2 B3 B4 B5 B6 B7]))))))))))))))))

(define bb.f64-finite
  B Sign Ax ->
    (let Pair (if (>= Ax 2)
                  (bb.f64-norm-hi Ax 0)
                  (if (< Ax 1)
                      (bb.f64-norm-lo Ax 0)
                      [Ax 0]))
      (let M (hd Pair)
        (let E (hd (tl Pair))
          (if (< M 1)
              (let Mant (bb.floor (+ (* M 4503599627370496) 0.5))
                (if (>= Mant 4503599627370496)
                    (bb.f64-emit-parts B Sign 1 0)
                    (bb.f64-emit-parts B Sign 0 Mant)))
              (let Mant (bb.floor (+ (* (- M 1) 4503599627370496) 0.5))
                (if (>= Mant 4503599627370496)
                    (bb.f64-emit-parts B Sign (+ E 1024) 0)
                    (bb.f64-emit-parts B Sign (+ E 1023) Mant))))))))

(define bb.f64-le
  B X ->
    (cond
      ((not (= X X))
        (bb.push-bytes B [0 0 0 0 0 0 248 127]))
      ((= X 0)
        (let IsNegZero (or (trap-error (< (/ 1 X) 0) (/. E false))
                           (= (pos (str X) 0) "-"))
          (if IsNegZero
              (bb.push-bytes B [0 0 0 0 0 0 0 128])
              (bb.push-bytes B [0 0 0 0 0 0 0 0]))))
      ((and (> X 0) (= X (* X 2)))
        (bb.push-bytes B [0 0 0 0 0 0 240 127]))
      ((and (< X 0) (= X (* X 2)))
        (bb.push-bytes B [0 0 0 0 0 0 240 255]))
      ((< X 0)
        (bb.f64-finite B 1 (- 0 X)))
      (true
        (bb.f64-finite B 0 X))))

\\ ---- UTF-8 String & Wasm Name/Section/Vec Encoding ----

(define bb.push-utf8-cp
  B Cp -> (cond
            ((< Cp 128)
              (bb.push B Cp))
            ((< Cp 2048)
              (bb.push-bytes B [(+ 192 (bb.idiv Cp 64))
                                (+ 128 (bb.imod Cp 64))]))
            (true
              (bb.push-bytes B [(+ 224 (bb.idiv Cp 4096))
                                (+ 128 (bb.imod (bb.idiv Cp 64) 64))
                                (+ 128 (bb.imod Cp 64))]))))

(define bb.utf8-str-loop
  B Str I -> (let C (trap-error (string->n (pos Str I)) (/. E -1))
               (if (< C 0)
                   B
                   (do (bb.push-utf8-cp B C)
                       (bb.utf8-str-loop B Str (+ I 1))))))

(define bb.utf8-str
  B Str -> (bb.utf8-str-loop B Str 0))

(define bb.name
  B Str -> (let Tmp (bb.new 32)
             (do (bb.utf8-str Tmp Str)
                 (bb.uleb128 B (bb.len Tmp))
                 (bb.append-bb B Tmp))))

(define bb.section
  B Id Payload -> (do (bb.push B Id)
                      (bb.uleb128 B (bb.len Payload))
                      (bb.append-bb B Payload)))

(define bb.write-stream-loop
  Data I N Stream ->
    (if (>= I N)
        N
        (do (write-byte (<-address Data I) Stream)
            (bb.write-stream-loop Data (+ I 1) N Stream))))

(define bb.write-stream
  B Stream -> (bb.write-stream-loop (<-address B 2) 0 (<-address B 1) Stream))

\\ ---- Growable Generic Vector Buffer: [Cap Len DataVec] ----

(define vb.new
  Cap -> (let C (if (< Cap 8) 8 Cap)
           (let V (absvector 3)
             (do (address-> V 0 C)
                 (address-> V 1 0)
                 (address-> V 2 (absvector C))
                 V))))

(define vb.len
  V -> (<-address V 1))

(define vb.get
  V I -> (<-address (<-address V 2) I))

(define vb.set
  V I Val -> (do (address-> (<-address V 2) I Val) Val))

(define vb.ensure
  V Need -> (let Cap (<-address V 0)
              (if (<= Need Cap)
                  V
                  (let NewCap (if (> (* Cap 2) Need) (* Cap 2) Need)
                    (let OldData (<-address V 2)
                      (let NewData (absvector NewCap)
                        (do (bb.copy-loop NewData OldData 0 (<-address V 1))
                            (address-> V 0 NewCap)
                            (address-> V 2 NewData)
                            V)))))))

(define vb.push
  V Item -> (let Len (<-address V 1)
              (do (vb.ensure V (+ Len 1))
                  (address-> (<-address V 2) Len Item)
                  (address-> V 1 (+ Len 1))
                  Len)))

(define vb.to-list-loop
  Data I Acc -> (if (< I 0)
                    Acc
                    (vb.to-list-loop Data (- I 1) [(<-address Data I) | Acc])))

(define vb.to-list
  V -> (vb.to-list-loop (<-address V 2) (- (<-address V 1) 1) []))

\\ ---- Deterministic Insertion-Order Intern Table: [Dict VecBuf] ----

(define d.get
  D K Def -> (trap-error (shen.<-dict D K) (/. E Def)))

(define d.has?
  D K -> (not (= (d.get D K *d-missing*) *d-missing*)))

(define tbl.new
  Cap -> (let T (absvector 2)
           (do (address-> T 0 (shen.dict Cap))
               (address-> T 1 (vb.new 32))
               T)))

(define tbl.intern
  T Key -> (let D (<-address T 0)
             (let Hit (d.get D Key -1)
               (if (>= Hit 0)
                   Hit
                   (let Id (vb.push (<-address T 1) Key)
                     (do (shen.dict-> D Key Id)
                         Id))))))

(define tbl.lookup
  T Key -> (d.get (<-address T 0) Key -1))

(define tbl.len
  T -> (vb.len (<-address T 1)))

(define tbl.get-item
  T I -> (vb.get (<-address T 1) I))

(define tbl.items
  T -> (vb.to-list (<-address T 1)))
