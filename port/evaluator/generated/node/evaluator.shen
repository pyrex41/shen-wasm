
(define shen-wasm.implementation -> "Self-Hosted Shen 43.9 -> WasmGC 3.0")
(define shen-wasm.os -> "Node / WasmGC 3.0")(define shen-wasm.boot-globals
  -> (do (set *language* "WebAssembly GC")
         (set *implementation* (shen-wasm.implementation))
         (set *release* "43.9")
         (set *port* "1.0")
         (set *porters* "shen-wasm")
         (set *os* (shen-wasm.os))
         (set *home-directory* "")
         (set *stoutput* stoutput)
         (set *stinput* stinput)
         (set *sterror* stoutput)
         true))

(define shen-wasm.eval-forms
  [] -> true
  [Form | Forms] ->
    (do (shen.initialise_environment)
        (let Pkg (value shen.*package*)
             One (shen.package-user-input Pkg [Form])
          (do (if (value shen.*tc*)
                  (shen.check-eval-and-print One)
                  (shen.eval-and-print One))
              (shen-wasm.eval-forms Forms)))))

(define shen-wasm.eval-input
  Src -> (shen-wasm.eval-forms (read-from-string Src)))
