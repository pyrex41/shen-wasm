# User & Developer Guide

This guide covers setting up `shen-wasm`, running the web workbench and backend server, configuring environment variables, running the full test and bootstrap matrix, and troubleshooting common issues.

---

## 1. Requirements

| Dependency | Minimum Version | Required For |
| :--- | :--- | :--- |
| **Node.js** | 22+ | Running the Express/Vite server, TS compiler, smoke tests, and V8 WasmGC 3.0 execution |
| **Racket** + **Rosette** + **Z3** | Racket 8.7+, Z3 4.8+ | Layer 2.5 Z3 SMT verification, offline Rosette synthesis, and `npm run test:rosette` |
| **Wasmtime** *(optional)* | 27+ (WasmGC) | Optional alternate runtime detection in `scripts/bootstrap-shen.mjs` |
| **Nix** *(optional)* | Flakes enabled | Reproducible one-command dev shell via `flake.nix` |

### Installing Racket + Rosette (Optional SMT Backend)

If Racket is not yet installed:

```bash
# Debian / Ubuntu
sudo apt-get update && sudo apt-get install -y racket z3

# macOS (Homebrew)
brew install --cask racket && brew install z3

# Install the Rosette package for Racket
raco pkg install --auto rosette

# Verify installation
racket -e '(require rosette) (displayln "ROSETTE_OK")'
```

### Using the Nix Flake

```bash
nix develop
# First-time setup inside the shell:
raco pkg install --auto rosette
```

`flake.nix` provisions `nodejs_22`, `wasmtime`, `racket`, and `z3`, and exports `RACKET_BIN` automatically.

---

## 2. Configuration & Environment Variables

All environment variables are read **server-side only** by `server.ts` (never exposed to browser bundles or requested via client UI). Copy `.env.example` to `.env` for local development:

```env
GEMINI_API_KEY="MY_GEMINI_API_KEY"
GEMINI_MODEL="gemini-4-hydrogen"
RACKET_BIN="racket"
APP_URL="MY_APP_URL"
```

| Variable | Default | Description |
| :--- | :--- | :--- |
| `GEMINI_API_KEY` | *(none)* | API key for `/api/superopt/propose`. Required only for Gemini CEGIS superoptimization. You can use the Compiler Workbench, Shen 43.7 REPL, Benchmarks, **Rosette + Z3 (Offline SMT Synthesis)**, and **Skip AI (Manual Wasm)** with no API key configured. |
| `GEMINI_MODEL` | `gemini-4-hydrogen` | Default Gemini model reported by `/api/health` and used when the Superoptimizer **Model** dropdown is set to `Default`. |
| `RACKET_BIN` | `racket` | Executable name or absolute path to Racket. Leave unset or set to `racket` whenever `racket` is on your `PATH`; set an explicit path (e.g., `/Applications/Racket v8.14/bin/racket`) if Racket is installed outside `PATH`. |
| `PORT` | `3000` | Port for the Express + Vite server (`0.0.0.0:$PORT`). |
| `SHENSCRIPT_BIN` | *(unset)* | Optional path to an external ShenScript executable if you want Stage 0 of `scripts/bootstrap-shen.mjs` to translate `.shen` → `.kl` externally instead of using the built-in Stage-0 WasmGC Shen 43.7 host. |

---

## 3. Running the Application

### Development Mode

```bash
npm install
npm run dev
```

`server.ts` launches Express on port `3000`, mounts Vite in middleware mode, probes whether Racket + Rosette is available, and exposes:

- `GET /api/health` — returns `{ ok, model, hasGeminiKey, hasRosette }`
- `POST /api/superopt/propose` — Gemini CEGIS Wasm rewrite proposals
- `POST /api/superopt/verify-smt` — Layer 2.5 Racket + Rosette Z3 SMT equivalence verifier
- `POST /api/superopt/synthesize-smt` — Offline Racket + Rosette Z3 SMT program synthesizer

### Production Build

```bash
npm run build
NODE_ENV=production npm start
```

---

## 4. Interactive Views

| Tab | What You Can Do |
| :--- | :--- |
| **Compiler** | Edit KLambda/Shen source or pick from 9 curated presets, toggle `O0` vs. `O2` and `Deep Calls ($UNWIND)`, step through every Nanopass IR snapshot (`L0`–`L8`), inspect generated WAT & hex dumps, and execute the live `.wasm` module. |
| **Shen 43.7 REPL** | Boots all 15 official Shen 43.7 kernel files + `init.kl` ahead-of-time to WasmGC 3.0. Supports interactive expressions, `(tc +)` T\* type checking, `defprolog`, `defcc` (Shen-YACC), live kernel function redefinition, and one-click showcase snippets. |
| **Kernel** | Browse and compile individual `.kl` files from `vendor/shen-43.7/klambda/`. |
| **Benchmarks** | Run warmed-up comparative benchmarks measuring `O0` vs. `O2` WasmGC performance across recursion, tail calls, exceptions, closures, and lists. |
| **Superopt** *(Experimental)* | Experimental post-`O2` optimizer for hot `i32`-worker Wasm functions using Gemini CEGIS, offline Rosette + Z3 synthesis, or manual Wasm editing; inspect verified diffs, proof obligations, Z3 status, and export `.wasm` or draft `.lean` files. |
| **Architecture** | Visual reference for the Nanopass pipeline and WasmGC 3.0 heap/value representation. |

---

## 5. npm Scripts Reference

| Command | Purpose |
| :--- | :--- |
| `npm run dev` | Start Express + Vite development server on port `3000`. |
| `npm run build` | Build production client assets into `dist/`. |
| `npm run start` | Serve built app with Express (`server.ts`). |
| `npm run lint` | Run strict TypeScript typechecking (`tsc --noEmit`). |
| `npm run test:smoke` | Compile & execute all 9 presets (`O0` + `O2`), boot Shen 43.7, and run Phase 1 soundness, bulk-printing, and showcase tests. |
| `npm run bootstrap:shen` | Translate `compiler-shen/*.shen` → `build/compiler-shen/*.kl`, run 16 pure-Shen IEEE-754 `f64` tests, build `build/shen-stage1.wasm` and `build/shen-stage2.wasm`, validate both, and assert identical SHA-256 hashes. |
| `npm run test:shen-suite` | Boot `build/shen-stage2.wasm` standalone (zero TS compiler) and run 20 certification tests including official `vendor/shen-43.7/tests/` programs. |
| `npm run test:rosette` | Run the RackUnit suite in `tools/rosette-superopt/tests.rkt` covering Wasm bitvector semantics, total/bounded Z3 proofs, counterexamples, and offline synthesis. |

---

## 6. Troubleshooting

- **`/api/superopt/propose` returns `GEMINI_API_KEY is not configured`**: Add `GEMINI_API_KEY` to `.env` (or your host secrets), or switch the Superoptimizer **Model** dropdown to **Rosette + Z3 (Offline SMT Synthesis)** or **Skip AI (Manual Wasm)**—both work completely offline without an API key.
- **`Rosette + Z3 — unavailable` in the Superoptimizer UI**: Verify `racket -e '(require rosette) (displayln "ok")'` succeeds in your shell, set `RACKET_BIN` if `racket` is not on `PATH`, and restart the server. Check `curl http://localhost:3000/api/health` for `"hasRosette": true`.
- **`Missing build/shen-stage2.wasm` when running `npm run test:shen-suite`**: Run `npm run bootstrap:shen` first (`build/` is gitignored and generated on demand).
- **Running `test-shen-suite` or custom Shen scripts**: Note that `eval-kl` evaluates interactively defined functions via the JS tree-walking interpreter, whereas functions compiled ahead-of-time into the `.wasm` image (all Shen 43.7 kernel functions and `compiler-shen/*.shen`) run natively on WasmGC with Fuel + `$UNWIND` deep continuation spilling.
