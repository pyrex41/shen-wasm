\\ Copyright (c) 2019 Bruno Deferrari.
\\ BSD 3-Clause License: http://opensource.org/licenses/BSD-3-Clause

\\ Documentation: docs/extensions/launcher.md

(package shen.x.launcher [*argv* success error launch-repl show-help unknown-arguments]

(define eval-string
  Code -> (shen.wasm-eval-forms (read-from-string Code)))

)
