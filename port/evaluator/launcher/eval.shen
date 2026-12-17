(target "launcher.shen")
(replace-rule eval-string
  (match Code -> (eval (head (read-from-string Code))))
  (with Code -> (shen.wasm-eval-forms (read-from-string Code))))
