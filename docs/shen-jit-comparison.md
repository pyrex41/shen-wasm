# `shen-wasm` vs. `shen-jit`: Architecture, Optimizations & Performance

`shen-wasm` drew significant inspiration from `shen-jit`—particularly around making Shen's dynamic `eval-kl`, Prolog backtracking, `trap-error`, and list-heavy kernel idioms fast without sacrificing Shen 43.7 semantics. At the same time, targeting **WebAssembly 3.0 GC** (running in V8 / browsers / Node.js) instead of a native machine-code JIT leads to several fundamental architectural differences.

This document compares and contrasts the two implementations across runtime model, compilation pipeline, optimizations, and performance.

---

## 1. High-Level Comparison

| Dimension | `shen-jit` | `shen-wasm` |
| :--- | :--- | :--- |
| **Target** | Native machine code (x86-64 / AArch64) via a custom JIT backend | **WebAssembly 3.0 GC** (`.wasm` binaries running on V8 / Node.js / browsers) |
| **Memory Management** | Custom allocator & garbage collector | **Host-managed WasmGC 3.0** (`struct`, `array`, `i31ref`); zero custom GC code |
| **Value Tagging** | Low-bit / NaN-boxed 64-bit native tagged words | WasmGC `eqref` + unboxed 31-bit `i31ref` + `$Float` (`f64` struct) + nominal GC structs |
| **Compilation Model** | Runtime JIT compilation of KLambda functions to native code | **AOT** 9-stage Nanopass compiler for the 15-file Shen 43.7 kernel + **lazy batch dynamic WasmGC compilation** for `eval-kl` |
| **Self-Hosting** | Host-language runtime + JIT | **Pure Shen 43.7 self-hosted compiler** (`compiler-shen/*.shen`) with byte-for-byte 3-stage fixed-point bootstrap (`sha256(stage1) === sha256(stage2)`) |
| **Dynamic `eval-kl`** | Direct native JIT emission into executable memory | Self-hosted `wasmgc.compile-dyn-kl` emits valid WasmGC modules on the fly, sharing the kernel's `rec`-group types, `$g_sym_vals`, and direct Wasm-to-Wasm imports |
| **Portability / Sandbox** | Native OS/CPU binary | Runs identically in Node.js and statically in any WasmGC-capable browser |
| **Formal Verification** | Traditional testing | Experimental **Wasm Superoptimizer** gated by small-step operational semantics, differential oracle, and **Racket + Rosette (Z3 SMT)** |

---

## 2. Where `shen-wasm` Drew Inspiration from `shen-jit`

Many of the highest-leverage optimizations in `shen-wasm` were directly inspired by patterns proven effective in `shen-jit`:

1. **Fast `trap-error` Without Exception Overhead**
   Shen's kernel uses `trap-error` as routine control flow (dictionary probes, string indexing until out-of-bounds, unbound `value` checks). Rather than paying full exception-unwind costs on every probe, `shen-wasm` lowers common `trap-error` patterns to **zero-throw local branches** using `ref.null eq` as an uninhabited error sentinel (`hd`, `tl`, `<-address`, `value`, `string->n`), falling back to native Wasm 3.0 `try_table` / `throw $shen_err` only for genuine dynamic errors.
2. **In-Place Tail Recursion Modulo Cons (TRMC)**
   List-building kernel functions (`append`, `map`, `reverse`, etc.) are transformed with in-place TRMC using mutable `$Cons.tl` fields in AOT modules, turning O(N) stack-allocating recursion into O(1)-stack loops.
3. **Prolog Specialization & Bundled Prolog Helpers**
   Shen's Prolog engine (`shen.unify`, dereferencing, backtracking) dominates benchmarks like `einsteins-riddle.shen` and large parts of `runme.shen`. `shen-wasm` specializes Prolog helpers and links them directly into dynamic WasmGC modules so `eval-kl`-defined Prolog predicates execute at native Wasm speed.
4. **Closure Beta-Reduction & Direct Arity Dispatch**
   Avoiding unnecessary closure allocations for immediately applied lambdas, using non-null `(ref $Fn1)` in `$Closure`, and dispatching known-arity calls directly rather than routing through generic `apply`.
5. **Fast Symbol Global Access**
   Sharing the in-Wasm `$g_sym_vals` vector directly into dynamically compiled WasmGC modules so `value` / `set` avoid JS-host boundary crossings.
6. **Direct Cross-Module Linking for Dynamic Code**
   Instead of bouncing `eval-kl`-compiled functions back through a JS trampoline to call kernel functions or other dynamically defined functions, `shen-wasm` links leaf kernel functions and cross-batch dynamic functions directly as Wasm-to-Wasm imports (with mutable function cells / patched eta-wrapper tables to preserve Shen's live redefinition semantics).

---

## 3. Key Architectural Differences

### 3.1 Host-Managed WasmGC vs. Custom Native Runtime
- **`shen-jit`** controls raw memory layout, pointer tagging, and GC safepoints directly. This allows ultra-compact NaN-boxing / pointer tagging, zero-overhead raw pointers, and custom inline caches, at the cost of maintaining a platform-specific backend and GC.
- **`shen-wasm`** delegates allocation, tracing, and compaction to V8's WasmGC collector. Every Shen value is a typed `eqref`:
  - Small integers (`[-2^30, 2^30 - 1]`) are unboxed `i31ref` (zero heap allocation).
  - Non-integer floats, out-of-range integers, `NaN`, and `-0.0` are boxed in `$Float` (`f64` struct), preserving exact IEEE-754 semantics (`(= -0.0 0)` is `true`, `(= NaN NaN)` is `false`).
  - Pairs, vectors, symbols, strings, closures, and errors are nominal WasmGC structs/arrays, letting V8's TurboFan/Turboshaft optimize field accesses and `br_on_cast` type checks.

### 3.2 Dynamic Compilation: JIT Machine Code vs. Lazy Batch WasmGC Modules
- **`shen-jit`** can emit and patch native code per function with minimal latency and zero module-instantiation overhead.
- **WebAssembly** does not allow mutating code in place or emitting bare functions outside a module. To make `eval-kl` fast without drowning in per-defun module instantiation overhead, `shen-wasm`:
  1. Uses **lazy batch compilation**: newly defined `eval-kl` functions are accumulated and compiled together into a single WasmGC module on first invocation.
  2. Runs the **self-hosted compiler (`wasmgc.compile-dyn-kl`)** inside Wasm itself to emit the dynamic `.wasm` binary.
  3. Shares the stage-2 `rec`-group type definitions, singleton globals (`$g_nil`, `$g_true`, `$g_false`), `$shen_err` tag, and `$g_sym_vals` directly across the AOT kernel and dynamic modules.

### 3.3 Deep Non-Tail Recursion: Native Stack vs. Fuel + `$UNWIND`
- Native JITs have direct access to large OS stacks (or segmented/copying stacks).
- Browser/V8 WebAssembly stacks are relatively shallow (~10k frames). For tail calls, `shen-wasm` uses native Wasm 3.0 `return_call` / `return_call_ref` and self-TCO loops (O(1) stack). For **deep non-tail recursion** (e.g., 20,000-deep `append`), `shen-wasm` uses **SCC-scoped fuel (`DEFAULT_FUEL = 2048`)** combined with `$UNWIND` continuation spilling—charging fuel only in non-tail recursive SCCs so non-recursive and tail-recursive hot paths pay zero fuel overhead.

### 3.4 Self-Hosting & Formal Verification
- `shen-wasm` maintains a full **self-hosted Shen 43.7 implementation** of the 9-stage Nanopass compiler (`compiler-shen/*.shen`) that bootstraps to a byte-for-byte fixed point (`build/shen-stage2.wasm`).
- On top of `O2` compilation, `shen-wasm` includes an experimental **post-`O2` Wasm Superoptimizer** that rewrites hot unboxed `i32` workers and verifies equivalence via small-step operational semantics, differential testing, and Racket + Rosette (Z3 SMT).

---

## 4. Performance Profile

### Current `shen-wasm` Timings (Node.js 22+ / V8 WasmGC)

Measured on standalone `build/shen-stage2.wasm` (`npm run test:shen-suite`):

| Benchmark / Suite | Result | Time |
| :--- | :--- | :--- |
| Boot `build/shen-stage2.wasm` (full Shen 43.7 kernel) | Ready | **34 ms** |
| Official Shen 43.7 test suite (`runme.shen`) | **154 / 154 passed (100%)** | **1.74 – 2.00 s** |
| `einsteins-riddle.shen` (Prolog backtracking) | Pass | **73 ms** |
| `calculator.shen` (Shen-YACC) | Pass | **33 ms** |
| `n queens.shen` | Pass | **12 ms** |
| 20,000-deep non-tail `append` (`$UNWIND`) | Pass | **4 ms** |
| Full 39-test Stage-2 certification suite | **39 / 39 passed** | **~2.3 s** |

### Where Each Approach Wins

- **Where `shen-jit` has an inherent edge**:
  - **Dynamic `eval-kl` compile latency**: Emitting native machine code into an executable buffer avoids WebAssembly module validation (`WebAssembly.Module`), instantiation, and V8's Liftoff→TurboFan tier-up per dynamic batch.
  - **Raw numeric & pointer-chasing throughput**: Native 64-bit NaN-boxing / low-bit tagging avoids `i31ref` 31-bit range limits and WasmGC's struct indirection for `f64` floats.
  - **Direct OS / FFI integration**: No host-boundary marshaling for file I/O or syscalls.

- **Where `shen-wasm` shines**:
  - **Fast cold boot & competitive steady-state throughput**: Booting the entire AOT-compiled Shen 43.7 kernel takes ~34 ms and running the full 154-test `runme.shen` suite takes ~1.7–2.0 s—well within the same ballpark as native implementations while running inside a sandboxed VM.
  - **Zero-install browser & cross-platform portability**: The exact same `build/shen-stage2.wasm` binary runs in Node.js and statically in web browsers with no native toolchain or platform-specific codegen.
  - **Host GC & safety**: Inherits V8's generational/concurrent garbage collector, memory safety, and sandbox isolation out of the box.
  - **Inspectable Nanopass IR & SMT-gated superoptimization**: Every pass (`L0`→`L8`) is inspectable, self-hosted, and amenable to formal verification over Wasm's clean, typed instruction set.
