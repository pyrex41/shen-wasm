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

## Benchmark & Verification Results

Measured on Node.js 22+ (V8 WasmGC) via `scripts/test-yggdrasil-shaken.mjs` across 9 official Shen 43.7 test programs from `vendor/shen-43.7/tests/`, each shaken and compiled independently:

| Program | Status | `needs-eval` | Shaken `.kl` | Standalone `.wasm` | Shake | Compile (`O2`) | Run (boot + exec) |
| :--- | :---: | :---: | ---: | ---: | ---: | ---: | ---: |
| `prime.shen` | PASS | `no` | 13.3 KB | **25.0 KB** | 373 ms | 45 ms | **3.7 ms** |
| `n queens.shen` | PASS | `no` | 15.0 KB | **27.1 KB** | 397 ms | 32 ms | **3.8 ms** |
| `bubble version 2.shen` | PASS | `no` | 13.6 KB | **26.2 KB** | 406 ms | 26 ms | **1.9 ms** |
| `einsteins-riddle.shen` | PASS | `no` | 27.7 KB | **71.2 KB** | 419 ms | 61 ms | **20.6 ms** |
| `powerset.shen` | PASS | `no` | 13.7 KB | **25.2 KB** | 396 ms | 22 ms | **2.3 ms** |
| `cartprod.shen` | PASS | `no` | 13.5 KB | **24.9 KB** | 388 ms | 21 ms | **2.0 ms** |
| `change.shen` | PASS | `no` | 13.1 KB | **24.7 KB** | 418 ms | 19 ms | **1.8 ms** |
| `unification.shen` | PASS | `no` | 15.5 KB | **28.1 KB** | 421 ms | 27 ms | **2.8 ms** |
| `calculator.shen` | PASS | `no` | 14.1 KB | **26.8 KB** | 455 ms | 20 ms | **3.1 ms** |
| **Total / Average** | **9 / 9** | — | **15.5 KB avg** | **31.0 KB avg** | — | **273 ms total** | **41.8 ms total** |

---

## Key Takeaways

- **Tiny binaries (~31 KB avg)**: Because WasmGC delegates memory management to the host VM and `shen-wasm` emits Wasm 3.0 GC directly (no C runtime, no linear-memory allocator/GC), shaken Shen programs compile to **25–71 KB** standalone `.wasm` modules—roughly **10× smaller** than C-compiled `wasm32-wasi` slices (~360 KB).
- **Sub-5 ms cold start & execution**: Most shaken programs instantiate, run `(shen.initialise)`, and finish in **1.8–3.8 ms**; even full Prolog backtracking (`einsteins-riddle.shen`) completes in **20.6 ms** cold-start-to-result (down from ~73 ms when dynamically loaded into the full stage-2 image).
- **Fast AOT compilation**: Compiling all 9 shaken slices with `shen-wasm` (`O2`) takes **273 ms total** (~30 ms per program) with no C/LLVM toolchain required.
