# Vendored `wasm-superopt` Browser Bridge Provenance

The prebuilt WebAssembly files in this directory (`wasm_sexpr_bridge_bg.wasm`, `wasm_sexpr_bridge.js`, and `.d.ts` bindings) are compiled from the sibling [`pyrex41/wasm-superopt`](https://github.com/pyrex41/wasm-superopt) repository (`bridge/`).

- **Source repo**: `pyrex41/wasm-superopt`
- **Base commit**: `58bc119d28c6a3a8d6f26ab044cd8d05bb99f04e` (+ `wasmgc.rs` & `aegraph.rs` WasmGC static-type soundness fixes for nullable `i31ref`, `br_on_cast` local writes, and `ref.cast` elimination)
- **SHA-256 (`wasm_sexpr_bridge_bg.wasm`)**: `0cfec07821f2203c1fc8d8fb5ca6de3cbe97033de45c19857b40c3e861959f06`

## Rebuild Instructions

From a sibling `../wasm-superopt` checkout:

```bash
cd ../wasm-superopt/bridge
cargo build --lib --release --target wasm32-unknown-unknown --features wasm
wasm-bindgen --target web --out-dir pkg target/wasm32-unknown-unknown/release/wasm_sexpr_bridge.wasm
cp pkg/wasm_sexpr_bridge.js pkg/wasm_sexpr_bridge.d.ts pkg/wasm_sexpr_bridge_bg.wasm pkg/wasm_sexpr_bridge_bg.wasm.d.ts ../../shen-wasm/src/vendor/wasm-superopt/
```
