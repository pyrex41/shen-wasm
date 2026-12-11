# Yggdrasil-Shaken Shen 43.7 Builds

`shen-wasm` can compile tree-shaken KLambda slices produced by [Yggdrasil](https://github.com/pyrex41/yggdrasil) directly into minimal, standalone **WebAssembly 3.0 GC** binaries—without bundling the full 15-file Shen 43.7 kernel, REPL, or `eval-kl` compiler.

---

## How It Works

For any eval-free Shen program (`needs-eval=false`):

1. **Shake** the program with `yggdrasil shake prog.shen out/`, producing a minimal `kernel.kl` + `prog.kl` containing only the reachable kernel and user definitions.
2. **Compile** the concatenated slice (`kernel.kl` + `prog.kl` + `(shen.initialise)` + `(main)`) directly with `shen-wasm` (`O2`).
3. **Validate & Run** the resulting `.wasm` binary directly on V8 WasmGC (Node.js 22+ or any WasmGC-capable browser).

Run the full shaken benchmark/verification suite with:

```bash
npm run test:yggdrasil
```

(Requires `yggdrasil` on `PATH`.)

---

## Apples-to-Apples Comparison: Full Stage-2 Image vs. Yggdrasil-Shaken Standalone WasmGC

Measured on Node.js 22+ (V8 WasmGC) via `npm run test:yggdrasil` (`scripts/test-yggdrasil-shaken.mjs`), comparing the **exact same 9 official Shen 43.7 test programs** run two ways:
1. **Full image**: Dynamically loaded via `(do (load "...") <expr>)` on the already-booted `build/shen-stage2.wasm` (**1418.1 KB**, boot `25.4 ms`).
2. **Yggdrasil-shaken**: Shaken independently with `yggdrasil shake`, AOT-compiled with `shen-wasm` (`O2`), and timed end-to-end (cold instantiate + `(shen.initialise)` + `(main)`).

| Program | Status | Shaken `.wasm` | Full Run | Shaken Run | Speedup | Compile (`O2`) |
| :--- | :---: | ---: | ---: | ---: | ---: | ---: |
| `prime.shen` | PASS | **25.0 KB** | 45.2 ms | **2.2 ms** | **20.6×** | 50 ms |
| `n queens.shen` | PASS | **27.1 KB** | 20.6 ms | **3.1 ms** | **6.7×** | 35 ms |
| `bubble version 2.shen` | PASS | **26.2 KB** | 7.3 ms | **2.4 ms** | **3.0×** | 30 ms |
| `einsteins-riddle.shen` | PASS | **71.2 KB** | 120.2 ms | **20.3 ms** | **5.9×** | 72 ms |
| `powerset.shen` | PASS | **25.2 KB** | 3.4 ms | **2.1 ms** | **1.7×** | 23 ms |
| `cartprod.shen` | PASS | **24.9 KB** | 3.3 ms | **1.9 ms** | **1.8×** | 25 ms |
| `change.shen` | PASS | **24.7 KB** | 3.7 ms | **1.9 ms** | **2.0×** | 25 ms |
| `unification.shen` | PASS | **28.1 KB** | 5.6 ms | **3.3 ms** | **1.7×** | 25 ms |
| `calculator.shen` | PASS | **26.8 KB** | 36.4 ms | **2.1 ms** | **17.7×** | 20 ms |
| **Total / Average** | **9 / 9** | **31.0 KB avg** *(45.7× smaller)* | **245.7 ms** | **39.2 ms** | **6.3× faster** | **305 ms total** |

---

## Key Takeaways

- **Tiny binaries (~31 KB avg)**: Because WasmGC delegates memory management to the host VM and `shen-wasm` emits Wasm 3.0 GC directly (no C runtime, no linear-memory allocator/GC), shaken Shen programs compile to **25–71 KB** standalone `.wasm` modules—roughly **10× smaller** than C-compiled `wasm32-wasi` slices (~360 KB).
- **Sub-5 ms cold start & execution**: Most shaken programs instantiate, run `(shen.initialise)`, and finish in **1.9–3.3 ms**; even full Prolog backtracking (`einsteins-riddle.shen`) completes in **20.3 ms** cold-start-to-result (down from ~120 ms when dynamically loaded into the full stage-2 image).
- **Fast AOT compilation**: Compiling all 9 shaken slices with `shen-wasm` (`O2`) takes **305 ms total** (~34 ms per program) with no C/LLVM toolchain required.
