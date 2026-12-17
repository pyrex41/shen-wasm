\\ ============================================================================
\\ driver.shen — Self-Hosted Shen 43.9 -> WasmGC 3.0 Compiler Entrypoints
\\ ============================================================================

(define wasmgc.read-bytes-chunk
  Stream 0 Acc -> [more (kl.join-strs (p.rev Acc))]
  Stream Left Acc ->
    (let B (read-byte Stream)
      (if (< B 0)
          [eof (kl.join-strs (p.rev Acc))]
          (wasmgc.read-bytes-chunk Stream (- Left 1) [(n->string B) | Acc]))))

(define wasmgc.read-chunks-loop
  Stream Acc ->
    (let Res (wasmgc.read-bytes-chunk Stream 256 [])
         Tag (hd Res)
         Chunk (hd (tl Res))
      (if (= Tag eof)
              (kl.join-strs (p.rev [Chunk | Acc]))
              (wasmgc.read-chunks-loop Stream [Chunk | Acc]))))

(define wasmgc.read-file-str
  Path -> (let S (open Path in)
               Content (trap-error (wasmgc.read-chunks-loop S [])
                           (/. E (do (close S) (simple-error (error-to-string E)))))
            (do (close S) Content)))

(define wasmgc.read-kl-files-h
  [] Acc -> (p.rev Acc)
  [Path | Rest] Acc ->
    (let Src (wasmgc.read-file-str Path)
         Forms (kl.read-all-str Src)
      (wasmgc.read-kl-files-h Rest (p.rev-append Forms Acc))))

(define wasmgc.compile-kl-forms
  Forms DeepCalls? Redef? ->
    (let L6 (passes.run-all Forms)
      (lower.compile-l6 L6 DeepCalls? Redef?)))

(define wasmgc.compile-str
  Src DeepCalls? Redef? ->
    (wasmgc.compile-kl-forms (kl.read-all-str Src) DeepCalls? Redef?))

(define wasmgc.compile-dyn-kl
  Src ->
    (let Forms (kl.read-all-str Src)
         L6 (passes.run-all Forms)
      (lower.compile-l6-dyn L6)))

\\ A host without deep calls does not export any continuation globals.
(define wasmgc.compile-dyn-kl-shallow
  Src -> (lower.compile-l6-impl (passes.run-all (kl.read-all-str Src)) false false true))

(define wasmgc.compile-files
  InPaths OutPath DeepCalls? Redef? ->
    (let Forms (wasmgc.read-kl-files-h InPaths [])
         Bin (wasmgc.compile-kl-forms Forms DeepCalls? Redef?)
         Out (open OutPath out)
      (do (trap-error (bb.write-stream Bin Out)
                (/. E (do (close Out) (simple-error (error-to-string E)))))
              (close Out)
              (bb.len Bin))))

(define wasmgc.f64-bytes-h
  B I Acc -> (if (< I 0) Acc (wasmgc.f64-bytes-h B (- I 1) [(bb.get B I) | Acc])))

(define wasmgc.f64-bytes
  X -> (let B (bb.new 16)
         (do (bb.f64-le B X)
             (wasmgc.f64-bytes-h B 7 []))))
