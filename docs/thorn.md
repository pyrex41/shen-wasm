# Prepared THORN on WasmGC

The `thorn` command builds a standalone WasmGC module for Schubert's Steamroller
from the pinned Shen kernel's THORN sources. Preparation runs the stock database
compiler on shen-wasm and saves the generated predicates and the deferred query.
The module initializes THORN's settings and registers closures for the predicates
that THORN calls by name. Each launch runs the proof search.

## Build and run

Use Node.js 22+ with the repository's dependencies installed and the pinned
kernel fetched. From the repository root:

```sh
npm run thorn -- build build/steamroller.wasm
repo=$PWD
out=$(mktemp -d)
(cd "$out" && "$repo/node_modules/.bin/tsx" "$repo/scripts/thorn.mjs" run "$repo/build/steamroller.wasm")
```

Choose a new path for the module. The runner uses the Node host adapter and writes
`prf.txt` in its working directory. It reports cold instantiation and initialization
separately from proof-search time. A successful run prints `5088693 inferences`.
Use a writable working directory dedicated to the run.

## Compare with stock THORN

Supply a Shen/JIT executable built with its standard library, such as
`build/shen-jit-stlib` from a Shen/JIT source checkout:

```sh
npm run thorn -- check /path/to/shen-jit/build/shen-jit-stlib
```

The check runs stock THORN using the same kernel problem, builds from a scratch
copy, deletes that copy, then launches the Wasm module in a fresh Node process.
It compares the inference count and proof, allowing one constant offset per
generated name prefix. The benchmark currently covers Steamroller with the
ordinary THORN rules. The build uses neither rule specialization nor failure
caching from Shen/JIT.

On an Apple M5 with Node 22.23.3, the module was 1,441,036 bytes and took
7.63 seconds to prepare. Over three fresh launches on the same machine,
median instantiation and initialization took 29.6 ms, excluding Node startup.
Median proof search and proof-file output took 788 ms.

The dynamic Wasm reference loaded the same database but exhausted the default
Node.js heap during the proof search on the same host. The prepared
module completed and matched stock Shen/JIT. Dynamic Wasm proof parity remains
unverified.
