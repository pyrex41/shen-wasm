# Evaluator composition

`base/evaluator.shen` contains the shared Shen reader, package and typechecking
loop and shared boot globals. Each host layer adds its own implementation and OS identity functions. The
minimal `char-stream?` and `read-unit-string` KLambda shims remain host-specific
because they bootstrap the Shen image and implement different I/O.

The checked-in generated Shen and KLambda files, and the generated TypeScript
module, let the initial bootstrap run without a composer or an existing stage 2.
After building stage 2 and fetching the pinned composer, run
`npm run test:evaluator-compose` to check the source compositions and their
translations with the Wasm host. This is a second-host consistency check, not
native composer qualification. After bootstrap and `npm run compose:fetch`,
run `npm run compose:evaluator` to regenerate all checked-in outputs; then run
`npm run test:evaluator-compose` to verify them.
