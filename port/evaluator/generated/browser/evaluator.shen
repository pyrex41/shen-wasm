(define char-stream? S -> (= S stoutput))
(define shen-wasm.implementation -> "Nanopass KLambda -> WasmGC 3.0")
(define shen-wasm.os -> "Browser / V8 WasmGC")
(define read-unit-string Stream -> (simple-error "read-unit-string is not supported in the browser REPL"))

(define shen-wasm.boot-globals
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

(define shen-wasm.eval-input
  Src -> (shen.x.launcher.eval-string Src))
