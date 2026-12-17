# Resolved Yggdrasil composition failure

A Wasm-hosted shen-compose 0.4.0 run used to fail with
`hd: expected a non-empty list` while listing the three edits in the
Yggdrasil source bundler. The source reader and individual edits succeeded.
The failure appeared when the kernel's `map` called a dynamically compiled
closure inside `compose.apply-edits`.

## What changed

Deep calls suspend work by returning a marker and recording pending
continuations. The module that compiled the closure used to allocate
its own marker. A caller in a different module saw an ordinary value
where it expected the file entry.

With deep calls enabled, the Shen and TypeScript compilers let a dynamic
module import the VM’s marker, fuel, stack, segment head and tail, and pending
frame. A caller can resume the chain across raw function references,
closures, and subsequent batches. Each VM owns its state. A TypeScript
caller also checks imported calls for suspension before using the result.
With deep calls disabled, each dynamic module retains its own local driver
globals. The regression instantiates both compilers' non-deep outputs
without driver imports and exercises their local entry and exit functions.
Rebuild stage 2 with the matching runtime before running these tests.

## Reproduce and verify

From the project root after installing dependencies, run the following
commands with Yggdrasil checked out at
`dfff02aaba12f309d67a96d0931fc9501f401214`.

```sh
npm run bootstrap:shen
npm run compose:fetch
npm run test:dynamic-unwind
YGGDRASIL_ROOT=/path/to/yggdrasil node scripts/repro-compose-yggdrasil.mjs
```

The regression checks every element of 10,000-item results through both
compilers. It exercises captured and zero-capture closures, calls within a
batch and across batches, nested calls, repeated execution and recovery
after trapped and unhandled errors. The Yggdrasil script verifies its
input hashes, the edit list and the committed fragment without writing.

The CI compatibility checks compare Wasm with the native shen-compose
0.4.0 release. They cover both evaluator profiles, both Bifrost fixtures,
Yggdrasil with `--only-changed` and the Shen/JIT v0.20 launcher and kernel
layers with `--only-changed --reindent`. The JIT fixture uses its Makefile
order. The original JIT release pinned shen-compose 0.3.0. This comparison
uses the same composer version on both hosts. It checks edit lists, output
filenames and bytes, current and stale outputs, and missing edit targets.
