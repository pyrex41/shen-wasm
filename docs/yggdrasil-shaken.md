# Yggdrasil-Shaken Shen Builds

`shen-wasm` can compile tree-shaken KLambda slices produced by [Yggdrasil](https://github.com/pyrex41/yggdrasil) directly into minimal, standalone **WebAssembly 3.0 GC** binaries, without bundling the full Shen kernel, REPL, or `eval-kl` compiler.

This page compares the shaken builds against an **apples-to-apples AOT baseline**: the same program compiled by the same compiler with the same options, differing only in which kernel slice is fed in, or only in `redefinable`. Dynamic `load` on `build/shen-stage2.wasm` is kept as a separately labelled reference. It is not part of the comparison.

---

## How It Works

For any eval-free Shen program (`needs-eval=false`):

1. **Shake** the program with `yggdrasil shake prog.shen out/`. This produces a minimal `kernel.kl` + `prog.kl` containing only the reachable kernel and user definitions. (`yggdrasil shake --no-shake` emits the whole kernel instead, which is the baseline used below.)
2. **Compile** `kernel.kl` + `prog.kl` with `shen-wasm` (`O2`, `deepCalls: true`, `redefinable: false`, `treeShake: false`). The KL contains **only definitions**, with no top-level `(shen.initialise)` or `(main)`.
3. **Run** the resulting `.wasm` on V8 WasmGC (Node.js 22+ or any WasmGC-capable browser): instantiate, call the exported `shen.initialise`, then call the exported `main`.

Run the benchmark/verification suite with:

```bash
npm run test:yggdrasil   # = tsx --stack-size=4000 --expose-gc scripts/test-yggdrasil-shaken.mjs
```

This requires `yggdrasil` on `PATH` and `build/shen-stage2.wasm` (`npm run bootstrap:shen`). `--stack-size=4000` is needed because compiling the full ~330 KB kernel recurses deeper than V8's default stack allows. `--expose-gc` lets the harness call `gc()` before each timed section; the harness asserts that `gc()` is available in the parent and in every child process.

---

## Methodology

For each of the 9 official Shen test programs, the harness appends `(define main -> <expr>)` to the program to make `prog.shen`. It then runs Yggdrasil **twice on the same file**: `yggdrasil shake` (the shaken slice) and `yggdrasil shake --no-shake` (the full kernel). Three AOT WasmGC configurations are compiled from those slices:

| Config | Slice | Compile options |
| :--- | :--- | :--- |
| **AOT Shaken (`redefinable: false`)** | shaken | `{ optLevel: 'O2', deepCalls: true, redefinable: false, treeShake: false }` |
| **AOT Full (`redefinable: false`)** | `--no-shake` | `{ optLevel: 'O2', deepCalls: true, redefinable: false, treeShake: false }` |
| **AOT Full (`redefinable: true`)** | `--no-shake` | `{ optLevel: 'O2', deepCalls: true, redefinable: true, treeShake: false }` |

`treeShake: false` is explicit on every config. `compileKLambdaToWasmGC` defaults to `treeShake: true`, which would silently prune the "full" kernel inside `shen-wasm` and make the baseline meaningless.

Metrics per configuration:

- **`.wasm` KB** and **Compile ms**: measured in the parent process. Every binary must pass `WebAssembly.validate()`.
- **Cold start**: `instantiateWasmGC(artifact)`, which includes V8's `WebAssembly.compile` of the module, plus the host-stream prelude, plus `callExport('shen.initialise')`.
- **Cold exec**: the first `callExport('main')`.
- **Warm exec**: the median of 21 `main` calls after 5 warmup calls. Override with `YGG_WARMUP` / `YGG_RUNS`. More than a handful of runs is needed because V8 tiers code up during the first calls; with 5 runs, einsteins-riddle looked spuriously slower when shaken.
- Every cold, warmup and warm `main` result must equal `expected` exactly.

Cold start and exec are measured **in a fresh child process per configuration**. In-process measurement let background tier-up and GC from the previous 700 KB module leak into the next "cold" number, which inflated shaken cold starts to 140–170 ms.

**Host-stream prelude.** Yggdrasil's kernel slice leaves stream binding to the host port, and `shen.initialise` reads `*stoutput*`. Every configuration therefore gets the same prelude, `(defun ygg.boot-streams () ...)`, which sets `*stoutput*`, `*stinput*`, `*sterror*` and `*home-directory*`. It is a definition, not a top-level expression. It is called via `callExport` just before `shen.initialise`, and its cost is counted in cold start.

**Environment for the numbers below:** a single run of `scripts/test-yggdrasil-shaken.mjs` on 2026-12-11 against source commit `d5523fc` (plus this change). Node.js v22.23.3, Apple M5, macOS. Yggdrasil slices report `kernel-version=43.4`. Timings below ~0.01 ms are at timer resolution and should be read as "≈ 0". Compile and cold-start times vary by roughly ±20–40% between runs on this machine; ratios are more stable than absolute values.

---

## A. AOT Shaken vs. AOT Full (`redefinable: false`)

Same compiler, same options, same program. The only difference is the shaken vs. `--no-shake` kernel slice, so this isolates **module size, V8 compile/instantiate, and boot overhead**.

| Program | Status | `.wasm` KB (shaken / full) | Compile ms (shaken / full) | Cold start ms (shaken / full) | Cold exec ms (shaken / full) | Warm exec ms (shaken / full) |
| :--- | :---: | ---: | ---: | ---: | ---: | ---: |
| `prime.shen` | PASS | **38.9** / 703.3 | **59** / 2027 | **2.40** / 11.84 | 0.088 / 0.116 | 0.001 / 0.003 |
| `n queens.shen` | PASS | **42.8** / 705.0 | **61** / 2252 | **3.06** / 9.18 | 1.004 / 0.481 | 0.136 / 0.124 |
| `bubble version 2.shen` | PASS | **42.3** / 704.0 | **41** / 1983 | **2.69** / 15.10 | 0.097 / 0.084 | 0.004 / 0.004 |
| `einsteins-riddle.shen` | PASS | **91.7** / 742.5 | **75** / 1938 | **2.60** / 8.80 | 11.684 / 11.163 | 4.706 / 4.763 |
| `powerset.shen` | PASS | **40.6** / 703.5 | **36** / 1691 | **2.64** / 13.23 | 0.095 / 0.149 | 0.001 / 0.001 |
| `cartprod.shen` | PASS | **40.6** / 703.5 | **32** / 2141 | **3.98** / 9.05 | 0.102 / 0.091 | 0.001 / 0.001 |
| `change.shen` | PASS | **40.0** / 703.7 | **44** / 1770 | **2.33** / 8.82 | 0.046 / 0.061 | 0.001 / 0.003 |
| `unification.shen` | PASS | **43.1** / 704.6 | **44** / 1838 | **2.51** / 9.00 | 0.339 / 0.324 | 0.007 / 0.007 |
| `calculator.shen` | PASS | **43.7** / 705.2 | **44** / 1794 | **2.58** / 8.76 | 0.233 / 0.171 | 0.001 / 0.001 |
| **Total / avg** | **9 / 9** | **47.1** / 708.4 avg | **436** / 17435 total | **24.8** / 93.8 total | 13.69 / 12.64 total | 4.858 / 4.907 total |

**What this shows:**

- **Size: 15× smaller.** Shaken modules average **47 KB** vs. **708 KB** for the full kernel (39–92 KB vs. 703–742 KB).
- **AOT compile: ~40× faster.** About **48 ms** per program vs. **~1.9 s**.
- **Cold start: ~3.8× faster.** **2.3–4.0 ms** vs. **8.8–15.1 ms** for instantiation, V8 module compile and `shen.initialise`.
- **Execution: no meaningful difference.** Cold and warm `main` are within noise of each other (einsteins-riddle warm: 4.71 vs. 4.76 ms). Shaking removes code that is never called. It does not make the reachable code faster. The multi-× "run" speedups reported in earlier versions of this page came from comparing against dynamic `load` on stage-2 (table C), not from shaking.

---

## B. AOT Full: `redefinable: false` vs. `redefinable: true`

Same full-kernel slice and options. Only `redefinable` differs. `redefinable: true` is what `build/shen-stage2.wasm` uses: mutable function cells so `eval`/`load` can redefine functions, with the `i32` worker fast path disabled. This isolates **the optimization cost of supporting runtime redefinition**.

| Program | Status | `.wasm` KB (R=false / R=true) | Compile ms | Cold start ms | Cold exec ms | Warm exec ms |
| :--- | :---: | ---: | ---: | ---: | ---: | ---: |
| `prime.shen` | PASS | 703.3 / 740.3 | 2027 / 2510 | 11.84 / 16.01 | 0.116 / 0.063 | 0.003 / 0.002 |
| `n queens.shen` | PASS | 705.0 / 742.3 | 2252 / 2000 | 9.18 / 16.06 | 0.481 / 0.515 | 0.124 / 0.124 |
| `bubble version 2.shen` | PASS | 704.0 / 741.0 | 1983 / 2208 | 15.10 / 10.68 | 0.084 / 0.156 | 0.004 / 0.004 |
| `einsteins-riddle.shen` | PASS | 742.5 / 779.7 | 1938 / 1964 | 8.80 / 8.84 | 11.163 / 11.321 | 4.763 / 4.404 |
| `powerset.shen` | PASS | 703.5 / 740.5 | 1691 / 1876 | 13.23 / 10.82 | 0.149 / 0.102 | 0.001 / 0.001 |
| `cartprod.shen` | PASS | 703.5 / 740.5 | 2141 / 1887 | 9.05 / 10.83 | 0.091 / 0.060 | 0.001 / 0.001 |
| `change.shen` | PASS | 703.7 / 740.7 | 1770 / 1717 | 8.82 / 9.26 | 0.061 / 0.077 | 0.003 / 0.001 |
| `unification.shen` | PASS | 704.6 / 741.6 | 1838 / 2290 | 9.00 / 10.02 | 0.324 / 0.317 | 0.007 / 0.007 |
| `calculator.shen` | PASS | 705.2 / 742.1 | 1794 / 1831 | 8.76 / 9.16 | 0.171 / 0.196 | 0.001 / 0.001 |
| **Total / avg** | **9 / 9** | 708.4 / 745.4 avg | 17435 / 18284 total | 93.8 / 101.7 total | 12.64 / 12.81 total | 4.907 / 4.545 total |

**What this shows:**

- **Size: +5.2%** (+37 KB) for the mutable function cells and the extra call indirection.
- **Compile time: +~5%**, which is within run-to-run variance.
- **Cold start, cold exec, warm exec: no measurable cost on these programs.** Per-program differences go both ways and are within run-to-run noise (einsteins-riddle warm: 4.76 vs. 4.40 ms). Even the arithmetic-flavoured programs (`prime.shen`, `change.shen`) finish in microseconds once warm, so any cost from losing the `i32` workers is below what this suite can resolve. A longer-running numeric benchmark would be needed to bound it.

---

## C. Reference only (not apples-to-apples): dynamic `load` on `build/shen-stage2.wasm`

`build/shen-stage2.wasm` (1418.1 KB, `redefinable: true`, Shen **43.7**) is booted fresh in its own child process for each program. Boot includes one throwaway `eval-input` so that first-eval setup is not charged to the program. The harness then times, through `shen-wasm.eval-input`:

- `(load "vendor/shen-43.7/tests/<file>")`
- the first `<expr>`
- the median of 3 further `<expr>` evaluations ("warm")

Only `<expr>` stdout is compared, exactly, to `expected`, on the first and every warm evaluation.

This path reads, macro-expands and translates `.shen` source at runtime and evaluates `<expr>` through the dynamic `eval` path. It also uses a different kernel version (43.7 vs. Yggdrasil's 43.4). **Do not read it as a shaken-vs-full comparison.** It shows the cost of the dynamic route. The last column repeats the closest AOT configuration (Full, `redefinable: true`) for orientation only.

| Program | Status | Boot ms | `(load ...)` ms | `<expr>` first ms | `<expr>` warm ms | AOT Full R=true warm ms (table B) |
| :--- | :---: | ---: | ---: | ---: | ---: | ---: |
| `prime.shen` | PASS | 61.6 | 59.9 | 27.6 | 0.087 | 0.002 |
| `n queens.shen` | PASS | 19.5 | 42.8 | 30.3 | 1.239 | 0.124 |
| `bubble version 2.shen` | PASS | 18.2 | 28.7 | 27.1 | 0.240 | 0.004 |
| `einsteins-riddle.shen` ¹ | PASS | 145.4 | 149.0 | 735.7 | 5.541 | 4.404 |
| `powerset.shen` | PASS | 26.4 | 27.6 | 32.9 | 0.255 | 0.001 |
| `cartprod.shen` | PASS | 17.4 | 20.2 | 25.8 | 0.216 | 0.001 |
| `change.shen` | PASS | 17.3 | 30.0 | 27.5 | 0.094 | 0.001 |
| `unification.shen` | PASS | 17.7 | 5.5 | 28.3 | 0.234 | 0.007 |
| `calculator.shen` | PASS | 19.5 | 16.3 | 70.6 | 0.220 | 0.001 |
| **Total** | **9 / 9** | 343.0 | 380.0 | 1005.8 | 8.126 | 4.545 |

¹ With default V8 flags, `einsteins-riddle.shen` **aborts the V8 process** when Liftoff lazily compiles the dynamic module that `load` generates (`Check failed: is_int9(x)` in `LiftoffAssembler::PrepareTailCall`, arm64). It reproduces in isolation, without `--stack-size`. The harness retries that program once with `--no-liftoff`. TurboFan-only compilation of every dynamically generated function inflates its boot, load and first-`<expr>` times, so treat that row as an upper bound. The other 8 programs run with default flags.

**What this shows:** excluding einsteins-riddle, `(load ...)` costs 5.5–59.9 ms. The first `<expr>` after `load` costs 25.8–70.6 ms, and nearly all of that disappears on repeat evaluation, so it is a one-time cost of first running freshly loaded code. Once warm, `<expr>` takes 0.087–1.239 ms, which is still slower than the AOT warm column for the short programs. Each warm sample includes `eval-input` reading and evaluating the expression text, which the AOT `callExport('main')` does not. For einsteins-riddle the warm dynamic time (5.54 ms) is close to AOT (4.40 ms).

---

## Key Takeaways

- **Shaking buys size, AOT compile time and cold start, not steady-state speed.** With identical compiler settings: 15× smaller binaries, ~40× faster AOT compile, ~3.8× faster cold start, and execution within noise.
- **Supporting runtime `eval`/redefinition (`redefinable: true`) costs ~5% binary size** and no measurable execution time on these programs.
- **The big latency gap is AOT vs. dynamic loading, not shaken vs. full.** On stage-2, `(load ...)` plus the first `<expr>` costs tens of milliseconds per small program, and 885 ms for einsteins-riddle under `--no-liftoff`. The same programs AOT-compiled cold-execute `main` in about 1 ms or less (11.7 ms for einsteins-riddle), after a 2.3–4.0 ms cold start.
