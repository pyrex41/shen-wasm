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

The current benchmark uses Shen 43.9 for the host and test inputs. Yggdrasil generates the AOT variants with its own 43.7 kernel. The historical results below used 43.7 throughout.

This requires `yggdrasil` on `PATH` (a build that pins ShenOSKernel 43.7) and `build/shen-stage2.wasm` (`npm run bootstrap:shen`). Yggdrasil's stage-1 host is this checkout's own CLI (`tsx scripts/shen-wasm-cli.mjs`, kernel 43.7) unless `YGGDRASIL_HOST` is set, and every shake passes `--kernel 43.7`. `--stack-size=4000` is needed because compiling the full ~330 KB kernel recurses deeper than V8's default stack allows. `--expose-gc` lets the harness call `gc()` before each timed section; the harness asserts that `gc()` is available in the parent and in every child process.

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
- **Cold start**: `instantiateWasmGC(artifact)`, which includes V8's `WebAssembly.compile` of the module, plus the host-stream prelude, plus a call to the manifest's `init=` function (`shen.initialise`).
- **Cold exec**: the first `callExport('main')`.
- **Warm exec**: the median of 21 `main` calls after 5 warmup calls. Override with `YGG_WARMUP` / `YGG_RUNS`. More than a handful of runs is needed because V8 tiers code up during the first calls; with 5 runs, einsteins-riddle looked spuriously slower when shaken.
- Every cold, warmup and warm `main` result must equal `expected` exactly.

Cold start and exec are measured **in a fresh child process per configuration**. In-process measurement let background tier-up and GC from the previous 700 KB module leak into the next "cold" number, which inflated shaken cold starts to 140–170 ms.

**Host-stream prelude.** Yggdrasil's kernel slice leaves stream binding to the host port, and `shen.initialise` reads `*stoutput*`. Every configuration therefore gets the same prelude, `(defun ygg.boot-streams () ...)`, which sets `*stoutput*`, `*stinput*`, `*sterror*` and `*home-directory*`. It is a definition, not a top-level expression. It is called via `callExport` just before `shen.initialise`, and its cost is counted in cold start.

**Environment for the numbers below:** a single `npm run test:yggdrasil` on 2026-12-11. Node.js v22.23.3, Apple M5, macOS. Yggdrasil `de94f5f` (kernel pinned to ShenOSKernel 43.7), with shen-wasm as its stage-1 host. Every slice reports `kernel-version=43.7`, the same kernel as `build/shen-stage2.wasm`. Timings below ~0.01 ms are at timer resolution and should be read as "≈ 0". Compile and cold-start times vary by roughly ±20–40% between runs on this machine; ratios are more stable than absolute values.

---

## A. AOT Shaken vs. AOT Full (`redefinable: false`)

Same compiler, same options, same program. The only difference is the shaken vs. `--no-shake` kernel slice, so this isolates **module size, V8 compile/instantiate, and boot overhead**.

| Program | Status | `.wasm` KB (shaken / full) | Compile ms (shaken / full) | Cold start ms (shaken / full) | Cold exec ms (shaken / full) | Warm exec ms (shaken / full) |
| :--- | :---: | ---: | ---: | ---: | ---: | ---: |
| `prime.shen` | PASS | **38.9** / 703.4 | **49** / 2177 | **2.19** / 9.60 | 0.038 / 0.120 | 0.003 / 0.001 |
| `n queens.shen` | PASS | **42.8** / 705.0 | **41** / 1947 | **2.30** / 9.08 | 0.473 / 0.494 | 0.119 / 0.131 |
| `bubble version 2.shen` | PASS | **42.4** / 704.1 | **42** / 1878 | **2.40** / 9.22 | 0.131 / 0.096 | 0.004 / 0.004 |
| `einsteins-riddle.shen` | PASS | **91.8** / 742.6 | **83** / 2387 | **2.82** / 9.49 | 14.952 / 11.878 | 5.315 / 4.534 |
| `powerset.shen` | PASS | **40.7** / 703.6 | **31** / 1715 | **2.46** / 8.92 | 0.054 / 0.069 | 0.001 / 0.001 |
| `cartprod.shen` | PASS | **40.7** / 703.6 | **37** / 2048 | **3.98** / 9.64 | 0.066 / 0.102 | 0.001 / 0.000 |
| `change.shen` | PASS | **40.1** / 703.7 | **31** / 1905 | **2.65** / 9.00 | 0.100 / 0.059 | 0.003 / 0.003 |
| `unification.shen` | PASS | **43.2** / 704.6 | **50** / 2581 | **3.41** / 10.14 | 0.527 / 0.297 | 0.008 / 0.018 |
| `calculator.shen` | PASS | **43.8** / 705.3 | **31** / 1624 | **2.32** / 10.49 | 0.104 / 0.164 | 0.001 / 0.001 |
| **Total / avg** | **9 / 9** | **47.2** / 708.4 avg | **394** / 18262 total | **24.5** / 85.6 total | 16.45 / 13.28 total | 5.455 / 4.693 total |

**What this shows:**

- **Size: 15× smaller.** Shaken modules average **47 KB** vs. **708 KB** for the full kernel (39–92 KB vs. 703–743 KB).
- **AOT compile: ~46× faster.** About **44 ms** per program vs. **~2.0 s**.
- **Cold start: ~3.5× faster.** **2.2–4.0 ms** vs. **8.9–10.5 ms** for instantiation, V8 module compile and `shen.initialise`.
- **Execution: no meaningful difference.** Cold and warm `main` are within run-to-run noise of each other. The one program with measurable warm time, einsteins-riddle, went both ways across three full runs: shaken vs. full 5.75 / 6.06, 4.71 / 4.76 and 5.32 / 4.53 ms (this run). Shaking removes code that is never called. It does not make the reachable code faster. The multi-× "run" speedups reported in earlier versions of this page came from comparing against dynamic `load` on stage-2 (table C), not from shaking.

---

## B. AOT Full: `redefinable: false` vs. `redefinable: true`

Same full-kernel slice and options. Only `redefinable` differs. `redefinable: true` is what `build/shen-stage2.wasm` uses: mutable function cells so `eval`/`load` can redefine functions, with the `i32` worker fast path disabled. This isolates **the optimization cost of supporting runtime redefinition**.

| Program | Status | `.wasm` KB (R=false / R=true) | Compile ms | Cold start ms | Cold exec ms | Warm exec ms |
| :--- | :---: | ---: | ---: | ---: | ---: | ---: |
| `prime.shen` | PASS | 703.4 / 740.3 | 2177 / 2176 | 9.60 / 9.42 | 0.120 / 0.056 | 0.001 / 0.003 |
| `n queens.shen` | PASS | 705.0 / 742.3 | 1947 / 1735 | 9.08 / 10.54 | 0.494 / 0.585 | 0.131 / 0.133 |
| `bubble version 2.shen` | PASS | 704.1 / 741.1 | 1878 / 2328 | 9.22 / 9.92 | 0.096 / 0.167 | 0.004 / 0.002 |
| `einsteins-riddle.shen` | PASS | 742.6 / 779.8 | 2387 / 1696 | 9.49 / 9.86 | 11.878 / 10.889 | 4.534 / 4.599 |
| `powerset.shen` | PASS | 703.6 / 740.5 | 1715 / 1874 | 8.92 / 9.66 | 0.069 / 0.111 | 0.001 / 0.001 |
| `cartprod.shen` | PASS | 703.6 / 740.6 | 2048 / 2095 | 9.64 / 10.93 | 0.102 / 0.070 | 0.000 / 0.000 |
| `change.shen` | PASS | 703.7 / 740.8 | 1905 / 1971 | 9.00 / 9.28 | 0.059 / 0.054 | 0.003 / 0.002 |
| `unification.shen` | PASS | 704.6 / 741.7 | 2581 / 2122 | 10.14 / 9.91 | 0.297 / 0.341 | 0.018 / 0.008 |
| `calculator.shen` | PASS | 705.3 / 742.2 | 1624 / 1749 | 10.49 / 9.00 | 0.164 / 0.125 | 0.001 / 0.001 |
| **Total / avg** | **9 / 9** | 708.4 / 745.5 avg | 18262 / 17747 total | 85.6 / 88.5 total | 13.28 / 12.40 total | 4.693 / 4.749 total |

**What this shows:**

- **Size: +5.2%** (+37 KB) for the mutable function cells and the extra call indirection.
- **Compile time: -3%**, which is within run-to-run variance (it was +5% and +9% in earlier runs).
- **Cold start, cold exec, warm exec: no measurable cost on these programs.** Per-program differences go both ways and are within run-to-run noise (einsteins-riddle warm: 4.53 vs. 4.60 ms). Even the arithmetic-flavoured programs (`prime.shen`, `change.shen`) finish in microseconds once warm, so any cost from losing the `i32` workers is below what this suite can resolve. A longer-running numeric benchmark would be needed to bound it.

---

## C. Reference only (not apples-to-apples): dynamic `load` on `build/shen-stage2.wasm`

`build/shen-stage2.wasm` (1418.1 KB, `redefinable: true`, Shen **43.7**) is booted fresh in its own child process for each program. Boot includes one throwaway `eval-input` so that first-eval setup is not charged to the program. The harness then times, through `shen-wasm.eval-input`:

- `(load "vendor/shen-43.7/tests/<file>")`
- the first `<expr>`
- the median of 3 further `<expr>` evaluations ("warm")

Only `<expr>` stdout is compared, exactly, to `expected`, on the first and every warm evaluation.

This path reads, macro-expands and translates `.shen` source at runtime and evaluates `<expr>` through the dynamic `eval` path. It runs the same kernel (43.7) as the AOT builds. **Do not read it as a shaken-vs-full comparison.** It shows the cost of the dynamic route. The last column repeats the closest AOT configuration (Full, `redefinable: true`) for orientation only.

| Program | Status | Boot ms | `(load ...)` ms | `<expr>` first ms | `<expr>` warm ms | AOT Full R=true warm ms (table B) |
| :--- | :---: | ---: | ---: | ---: | ---: | ---: |
| `prime.shen` | PASS | 16.8 | 5.2 | 23.5 | 0.126 | 0.003 |
| `n queens.shen` | PASS | 16.3 | 7.8 | 29.7 | 1.061 | 0.133 |
| `bubble version 2.shen` | PASS | 16.3 | 3.0 | 25.9 | 0.209 | 0.002 |
| `einsteins-riddle.shen` ¹ | PASS | 152.4 | 154.3 | 727.0 | 5.321 | 4.599 |
| `powerset.shen` | PASS | 16.0 | 3.2 | 24.7 | 0.202 | 0.001 |
| `cartprod.shen` | PASS | 17.5 | 3.3 | 25.4 | 0.216 | 0.000 |
| `change.shen` | PASS | 16.7 | 3.6 | 25.0 | 0.145 | 0.002 |
| `unification.shen` | PASS | 17.8 | 5.2 | 27.6 | 0.216 | 0.008 |
| `calculator.shen` | PASS | 16.1 | 14.0 | 72.8 | 0.270 | 0.001 |
| **Total** | **9 / 9** | 285.9 | 199.6 | 981.8 | 7.766 | 4.749 |

¹ With default V8 flags, `einsteins-riddle.shen` **aborts the V8 process** when Liftoff lazily compiles the dynamic module that `load` generates (`Check failed: is_int9(x)` in `LiftoffAssembler::PrepareTailCall`, arm64). It reproduces in isolation, without `--stack-size`. The harness retries that program once with `--no-liftoff`. TurboFan-only compilation of every dynamically generated function inflates its boot, load and first-`<expr>` times, so treat that row as an upper bound. The other 8 programs run with default flags.

**What this shows:** excluding einsteins-riddle, `(load ...)` costs 3.0–14.0 ms. The first `<expr>` after `load` costs 23.5–72.8 ms, and nearly all of that disappears on repeat evaluation, so it is a one-time cost of first running freshly loaded code. Once warm, `<expr>` takes 0.126–1.061 ms, which is still slower than the AOT warm column for the short programs. Each warm sample includes `eval-input` reading and evaluating the expression text, which the AOT `callExport('main')` does not. For einsteins-riddle the warm dynamic time (5.32 ms) is close to AOT (4.60 ms).

---

## Key Takeaways

- **Shaking buys size, AOT compile time and cold start, not steady-state speed.** With identical compiler settings: 15× smaller binaries, ~46× faster AOT compile, ~3.5× faster cold start, and execution within noise.
- **Supporting runtime `eval`/redefinition (`redefinable: true`) costs ~5% binary size** and no measurable execution time on these programs.
- **The big latency gap is AOT vs. dynamic loading, not shaken vs. full.** On stage-2, `(load ...)` plus the first `<expr>` costs tens of milliseconds per small program, and 881 ms for einsteins-riddle under `--no-liftoff`. The same programs AOT-compiled cold-execute `main` in about 1 ms or less (15.0 ms for einsteins-riddle), after a 2.2–4.0 ms cold start.
