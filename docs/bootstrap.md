# Self-Hosted Shen 43.7 Compiler & Fixed-Point Bootstrap

`shen-wasm` is self-hosted: the complete KLambda → WebAssembly 3.0 GC compiler is written in pure Shen 43.7 under `compiler-shen/` and compiles itself—alongside all 15 official Shen 43.7 kernel files and `init.kl`—to a standalone `.wasm` binary that reproduces itself **byte-for-byte**.

```
Stage 0 (Bootstrap Host)
  compiler-shen/*.shen ──(Shen 43.7 shen->kl-h)──► build/compiler-shen/*.kl
  kernel/*.kl + init.kl + compiler-shen/*.kl ──(Stage 0)──► build/shen-stage1.wasm
                                                                  │
                                                SHA-256 = H1      │ instantiate standalone
                                                                  ▼ (reads "shen-wasm-meta")
Stage 1 (Self-Hosted WasmGC Binary)
  kernel/*.kl + init.kl + compiler-shen/*.kl ──(Stage 1)──► build/shen-stage2.wasm
                                                                  │
                                                SHA-256 = H2      │
                                                                  ▼
                              ASSERT: H1 === H2  (Exact Byte-for-Byte Fixed Point!)
```

---

## 1. Compiler Modules (`compiler-shen/`)

| File | Role |
| :--- | :--- |
| `compiler-shen/bytebuf.shen` | O(1) amortized mutable byte buffers (`bb.*`), dynamic vectors (`vb.*`), string/symbol interning tables (`tbl.*` on `shen.dict`), ULEB128/SLEB128 encoding, UTF-8 encoding (`bb.push-utf8-cp`), and pure-Shen **IEEE-754 `f64` little-endian** serialization (`bb.f64-le`). |
| `compiler-shen/wasm-opcodes.shen` | WebAssembly 3.0 GC section IDs, value types, instruction opcodes, `0xFB` GC sub-opcodes, and signed `s33` abstract heap types (`w.heap-func = -16` .. `w.heap-array = -22`). |
| `compiler-shen/passes.shen` | Raw KLambda string reader (`kl.read-all-str`) and Nanopass Passes 1–6 (desugaring, alpha-resolution, closure conversion, tail marking, ANF normalization, peephole/equality optimization). |
| `compiler-shen/lower.shen` | Passes 7–8 WasmGC lowering, 46 inline runtime helpers (`l.build-rt-p1..p4`), Fuel + `$UNWIND` continuation factoring, mutable function cells, binary section emission, and `"shen-wasm-meta"` JSON custom section generation. |
| `compiler-shen/driver.shen` | Top-level entry points: `wasmgc.read-file-str`, `wasmgc.compile-kl-forms`, `wasmgc.compile-str`, `wasmgc.compile-files`, and `wasmgc.f64-bytes`. |

### Pure-Shen IEEE-754 `f64` Serialization

WebAssembly `f64.const` immediates require exact 8-byte IEEE-754 little-endian encodings, including subnormals, `±Infinity`, `NaN`, and `-0.0`. Because standard KLambda has no bit-cast primitive on floats, `compiler-shen/bytebuf.shen` implements `bb.f64-le` directly in Shen arithmetic (handling sign bit detection for `-0.0` via `(< (/ 1 X) 0)` / string sign check, exponent normalization, and 52-bit mantissa extraction).

During bootstrap, Step 2 tests `wasmgc.f64-bytes` on **16 edge-case floats** (`0.0`, `-0.0`, `1.0`, `-1.0`, `0.5`, `3.141592653589793`, `1e-308`, `5e-324` min subnormal, `2.2250738585072014e-308` min normal, `1.7976931348623157e+308` max finite, `2^53`, `±Infinity`, `NaN`, etc.) and asserts byte-for-byte equality against JavaScript's `DataView.setFloat64(..., true)`.

---

## 2. Standalone `.wasm` ABI (`"shen-wasm-meta"`)

Every `.wasm` emitted by `compiler-shen/lower.shen` embeds a custom section named `"shen-wasm-meta"` containing UTF-8 JSON metadata:

- Interned symbol table (`symbols`)
- Interned string table (`strings`)
- Mutable dynamic function-cell table (`dynFns`)
- External function imports (`externalFns`)
- Compilation flags (`deepCalls`, `redefinable`)

`scripts/wasm-host-io.mjs` reads this custom section directly via `WebAssembly.Module.customSections(mod, "shen-wasm-meta")` and instantiates `build/shen-stage1.wasm` and `build/shen-stage2.wasm` **directly from disk with zero TypeScript compiler involvement**.

---

## 3. Running the 3-Stage Bootstrap

```bash
npm run bootstrap:shen
```

What `scripts/bootstrap-shen.mjs` executes:

1. **Stage-0 `.shen` → `.kl` translation**: Boots Shen 43.7 (with `*maximum-print-sequence-size*` set to `1000000` so `shen.write-kl` never truncates long `cond` forms), translates all 5 `compiler-shen/*.shen` files into `build/compiler-shen/*.kl`, and writes `build/shen-wasm-shim.kl`.
2. **Pure-Shen IEEE-754 `f64` unit tests**: Verifies all 16 float encodings bit-for-bit against `DataView.setFloat64`.
3. **Stage 0 → Stage 1**: Compiles the 15 Shen 43.7 kernel `.kl` files + `init.kl` + shim + 5 compiler `.kl` files into `build/shen-stage1.wasm` (1,752,350 bytes), validates with `WebAssembly.validate()`, and hashes with SHA-256.
4. **Stage 1 → Stage 2**: Instantiates `build/shen-stage1.wasm` standalone, invokes its own `wasmgc.compile-files` export on the exact same inputs to emit `build/shen-stage2.wasm`, validates with `WebAssembly.validate()`, and asserts:

```
Stage 1 SHA-256 : a17cd1a365c507abe9931491fde8c51c40406590dbc396e7e9b269dda91c01c5
Stage 2 SHA-256 : a17cd1a365c507abe9931491fde8c51c40406590dbc396e7e9b269dda91c01c5
FIXED-POINT ACHIEVED: sha256(build/shen-stage1.wasm) === sha256(build/shen-stage2.wasm)!
```

---

## 4. Stage-2 Certification Suite

```bash
npm run test:shen-suite
```

`scripts/test-shen-suite.mjs` boots `build/shen-stage2.wasm` standalone (~100 ms) and certifies **20 test suites** against the self-compiled image:

- Core Shen 43.7 lists, higher-order functions, strings, vectors, and `shen.dict`
- Phase 1 soundness regressions (`symbol?` on closures/vectors/cons, `trap-error` on `(str [1 2])`, IEEE-754 equality)
- Prolog unification & backtracking (`defprolog` / `prolog?`)
- Shen-YACC (`defcc`) parser generation & execution
- T\* sequent-calculus type checker (`(tc +)`, typed factorial, ill-typed rejection, `(tc -)`)
- Live kernel function redefinition updating already-compiled `map` callers
- 20,000-deep non-tail `append` exercising Fuel + `$UNWIND` continuation spilling
- Official Shen 43.7 test files loaded directly from `vendor/shen-43.7/tests/`:
  - `n queens.shen` (`(length (n-queens 5))` → `10`)
  - `prime.shen` (`(prime*? 97)` → `true`)
  - `bubble version 2.shen` (`(bubble-sort [3 1 4 1 5 9 2 6])` → `[9 6 5 4 3 2 1 1]`)
  - `einsteins-riddle.shen` (`(prolog? (riddle))` → `german`)
  - `powerset.shen` (`(length (powerset* [1 2 3 4]))` → `16`)
