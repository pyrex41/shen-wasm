# Evaluator composition

The upstream inputs come from the pinned kernel archive. Regeneration applies
two layers with `--only-changed` and translates their output before the host profile.

* `kernel/eval.shen` inserts a noninteractive form loop into the kernel's
  `sources/toplevel.shen` package. It initializes and evaluates each form
  separately so package and typechecking changes take effect immediately.
* `launcher/eval.shen` replaces the single-form rule in
  `extensions/launcher.shen` with a call to that loop. A changed upstream
  rule requires review before regeneration.
* `base/evaluator.shen` provides the stable Wasm entry point, stream predicate
  and boot globals. Node and browser layers supply identity and character input.

The stock kernel KLambda remains the bootstrap base. Only the new loop and
specialized launcher function are included from the upstream sources.
The interactive kernel REPL remains available unchanged.

The checked-in generated Shen and KLambda files, and the generated TypeScript
module, let the initial bootstrap run without a composer or an existing stage 2.
After building stage 2 and fetching the pinned composer, run
`npm run test:evaluator-compose` to check the source compositions and their
translations with the Wasm host. This is a second-host consistency check, not
native composer qualification. After bootstrap and `npm run compose:fetch`,
run `npm run compose:evaluator` to regenerate all checked-in outputs; then run
`npm run test:evaluator-compose` to verify them.
