(target "toplevel.shen")
(insert-before wasm-eval-forms loop)
(define wasm-eval-forms
  [] -> true
  [Form | Forms] ->
    (do (shen.initialise_environment)
        (let Pkg (value shen.*package*)
             One (shen.package-user-input Pkg [Form])
          (do (if (value shen.*tc*)
                  (shen.check-eval-and-print One)
                  (shen.eval-and-print One))
              (wasm-eval-forms Forms)))))
