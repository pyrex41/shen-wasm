# shen-wasm

A direct **KLambda and Shen 43.9 → WebAssembly 3.0 GC** compiler, self-hosted in Shen 43.9 with a byte-for-byte fixed-point bootstrap, an interactive browser workbench and live Shen 43.9 REPL, and an **experimental** formally gated **Wasm Superoptimizer** backed by small-step operational semantics, native differential testing, and **Racket + Rosette (Z3 SMT)**.

No C toolchain, no Emscripten, no custom mark-sweep collector: Shen values compile directly to WebAssembly 3.0 GC structs, arrays, and unboxed `i31ref` integers managed by the host engine's garbage collector.

```
  Shen / KLambda (.shen / .kl)
             │
             ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │  9-Stage Nanopass Compiler (TypeScript & Self-Hosted Shen 43.9)     │
  │                                                                     │
  │  L0 KL-Src ──► L1 Core ──► L2 Resolved ──► L3 Closures              │
  │    ──► L4 Tail-Marked ──► L5 ANF ──► L6 Peephole                    │
  │    ──► L7 WasmGC IR (i31ref, try_table, return_call, Fuel+$UNWIND)  │
  │    ──► L8 Validated .wasm Binary + "shen-wasm-meta" custom section  │
  └───────────────────────────────┬─────────────────────────────────────┘
                                  │
           ┌──────────────────────┼──────────────────────┐
           ▼                      ▼                      ▼
   Browser / Node V8      Standalone Stage-2       Wasm Superoptimizer
   Live Shen 43.9 REPL    build/shen-stage2.wasm   (Experimental)
   (T*, Prolog, YACC,     (Self-compiled Shen      Post-O2 Rewriting +
    live redefinition)     compiler, exact SHA)    Small-Step / Z3 SMT
```

---

## Highlights

- **Full Shen 43.9 on WasmGC 3.0**: Compiles and boots all 15 official Shen 43.9 `.kl` kernel files + `init.kl`, passing Prolog unification/backtracking (`einsteins-riddle.shen`), Shen-YACC (`defcc`), the T\* sequent-calculus type checker (`(tc +)`), live kernel redefinition via mutable function cells, and 20,000+ deep non-tail recursion via Fuel + `$UNWIND` continuation spilling.
- **Self-Hosted Fixed-Point Bootstrap**: The entire Nanopass compiler is also implemented in pure Shen 43.9 (`compiler-shen/*.shen`). Stage 1 compiles itself into Stage 2 with an identical byte-for-byte `.wasm` image (`sha256(stage1) === sha256(stage2)`).
- **Wasm Superoptimizer & Equivalence Verifier *(Experimental)***: Rewrites hot `O2`-compiled unboxed `i32` Wasm functions directly—either via a **Gemini CEGIS loop**, **offline Racket + Rosette (Z3 SMT) synthesis**, or **manual Wasm editing**—and gates every candidate before benchmarking live speedups.
- **Zero-Throw `trap-error` & Native Wasm 3.0 Features**: Uses `i31ref` unboxed integers with exact IEEE-754 `-0.0`/`NaN` preservation, immutable `$Cons` cells, `return_call`/`return_call_ref` proper tail calls, `try_table`/`throw` exceptions, and null-sentinel fast paths for `hd`/`tl`/`<-address`/`value`/`string->n`.

---

## Quick Start

### Prerequisites

- **Node.js 22+** (V8 with WebAssembly 3.0 GC, tail calls, and exception handling enabled by default)
- **Optional (for Z3 SMT proofs & offline synthesis)**: [Racket](https://racket-lang.org/) + `raco pkg install --auto rosette` + Z3
- **Optional (reproducible dev shell)**: Nix with `flake.nix` (`nix develop`)

### Install & Run

```bash
npm install
npm run dev
```

Open `http://localhost:3000` to access the six interactive views:

1. **Compiler Workbench** — inspect every Nanopass IR transformation (`L0`→`L8`), toggle `O0`/`O2` and `deepCalls`, run `.wasm` live, and inspect WAT/hex output.
2. **Shen 43.9 REPL** — full interactive Shen 43.9 environment compiled AOT to WasmGC with Prolog, Shen-YACC, T\* type checking, and live redefinition.
3. **Kernel Explorer** — inspect and compile individual official Shen 43.9 `.kl` kernel files.
4. **Benchmark Suite** — side-by-side `O0` vs. `O2` native WasmGC execution timings.
5. **Superoptimizer *(Experimental)*** — post-`O2` per-function Wasm rewriting, formal equivalence verification, and live speedup benchmarking.
6. **Architecture** — interactive breakdown of the Nanopass passes and WasmGC memory layout.

### Run shen-compose on Wasm

The Node CLI runs [shen-compose 0.4.0](https://github.com/tizoc/shen-compose) on
the stage-2 image. No Shen/JIT installation is required. After installing dependencies,
run these commands from this checkout.

```sh
npm run bootstrap:shen  # skip if build/shen-stage2.wasm already exists
npm run compose:fetch
npm run -s cli -- compose --help
npm run test:compose    # requires Python 3 and a POSIX shell
```

The fetch step verifies upstream sources and tests by SHA-256 and copies the
source-position reader from the verified kernel archive. These files stay in
`build/shen-compose/` for offline use until you clean the build directory.

To use a separate project, set `SW=$PWD` in this checkout, then change into
the directory containing your `compose.shen`. Create the output directory
named in the config before generating files.

```sh
"$SW/node_modules/.bin/tsx" "$SW/scripts/shen-wasm-cli.mjs" compose --list
"$SW/node_modules/.bin/tsx" "$SW/scripts/shen-wasm-cli.mjs" compose
"$SW/node_modules/.bin/tsx" "$SW/scripts/shen-wasm-cli.mjs" compose --check
```

Load generated Shen with `shen-wasm eval -l generated/lib.shen -e '(example)'`,
substituting your output path and function name.

### Environment Variables

Copy `.env.example` to `.env` if running locally (all variables are server-side only):

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `GEMINI_API_KEY` | *(unset)* | Required only for Gemini-driven CEGIS superoptimization. Not needed for **Rosette + Z3 (Offline SMT Synthesis)** or **Skip AI (Manual Wasm)**. |
| `GEMINI_MODEL` | `gemini-4-hydrogen` | Default model ID used when the Superoptimizer Model selector is set to `Default`. |
| `RACKET_BIN` | `racket` | Path to the `racket` binary for Layer 2.5 Z3 SMT verification and offline Rosette synthesis. Leave unset if `racket` is on your `PATH`. |
| `PORT` | `3000` | Express + Vite dev server port. |

---

## The Wasm Superoptimizer *(Experimental)*

> **Experimental:** The Wasm Superoptimizer is an experimental feature targeting standalone unboxed `i32`-worker hot paths. Synthesis sketches, proof coverage, and APIs are actively evolving.

### The Core Idea

A general-purpose compiler—even an aggressive `O2` pass—can only apply local, universally profitable rewrites. It cannot safely guess that a 2,000,000-step mutual tail recursion (`even?`/`odd?`) collapses to O(1) bitvector parity, that a `trap-error` loop over `(+ Acc 1)` collapses to a single `i64`-guarded addition, or that `fib(24)`'s 150,049 recursive calls collapse to a 4-register `loop`.

**`shen-wasm`'s Superoptimizer** takes a different approach: it targets a **single compiled `O2` hot function** (`$fn$i32`), proposes an aggressive per-function Wasm rewrite, splices the assembled bytecode straight back into the `L7` module, and **only accepts the rewrite if it clears a multi-layer equivalence gate** covering negative inputs, diverging paths, and every 31-bit signed integer overflow boundary (`[-2^30, 2^30 - 1]` → `throw $i31_overflow`).

If any layer finds a discrepancy, it extracts a **concrete counterexample** (exact inputs + original vs. candidate outcomes) and—in CEGIS mode—feeds it back for up to 3 automatic repair rounds. If no candidate passes, the original `O2` binary is preserved untouched.

### Superoptimizer Modes & Options

In the **Superoptimizer** tab, choose a **Program** (from 5 built-in kernels, the current Compiler Workbench, or an uploaded `.kl`/`.shen` file), pick a **Target Wasm Function**, and choose a **Model / Mode**:

| Option | Availability | How It Works |
| :--- | :--- | :--- |
| **Default / Gemini models / Custom model ID** | **Static (BYOK)**, **Capped Free Proxy**, or **Local Server** | Runs a 3-round **CEGIS loop** proposing Wasm rewrites and proof obligations, repairing automatically from verifier counterexamples. On static deployments, configure your own key via **AI Compute (BYOK)** (Gemini API or OpenAI-compatible / OpenRouter / local Ollama) or use the optional capped Cloudflare Worker proxy (`workers/superopt-proxy/`). |
| **Rosette + Z3 (Offline SMT Synthesis)** | **Local server only** (`npm run dev` + Racket/Rosette/Z3) | Zero-LLM offline program synthesis via [`pyrex41/wasm-superopt`](https://github.com/pyrex41/wasm-superopt). Automatically disabled in static browser deployments (GitHub Pages). |
| **Skip AI (Manual Wasm)** | **Always available** (100% client-side) | Turns the right-hand diff pane into an editable flat Wasm assembler so you can hand-write or tweak instructions (plus `(local $x i32\|i64)` declarations) and run the exact same verifier and live speedup benchmark locally in the browser. |

> **Live Demo:** [`https://pyrex41.github.io/shen-wasm/`](https://pyrex41.github.io/shen-wasm/) runs the entire Shen WasmGC REPL, Nanopass compiler, and client-side Wasm verifier statically in the browser, with optional BYOK AI compute and a rate-limited free-tier Cloudflare Worker proxy. Server-only features (Racket + Rosette Z3 SMT) are automatically disabled on static hosting.

### Verification Stack & Honest Proof Badges

Every candidate—whether proposed by Gemini, synthesized by Rosette, or written by hand—passes through:

1. **Layer 1 — Binary Assembly & `WebAssembly.validate()`**: Assembles flat Wasm instructions into bytes, patches `L7`, re-emits `L8`, and runs the engine's native validator.
2. **Layer 2 — Small-Step Operational Semantics (`smallStep.ts`)**: Fuel-bounded, memoized `i32`/`i64` stack-machine interpreter that safely checks diverging negative inputs without hanging and evaluates exact exponential overflow boundaries (e.g., `fib(44)` vs. `fib(45)`).
3. **Layer 2.5 — Z3 SMT Proof Gate (`tools/rosette-superopt/verify-smt.rkt`)**: When Racket + Rosette is available (`hasRosette: true` on `/api/health`), runs Z3 bitvector verification and feeds any `sat` counterexample back into CEGIS.
4. **Layer 3 — Native Differential Oracle (`verifier.ts`)**: Executes both compiled `.wasm` binaries natively across boundary, overflow, stratified random, and `main()` inputs before benchmarking warmed-up speedups.

The UI never overclaims what was proved—every verified result displays one of three exact badges:

- **Z3 SMT Proved (Total over `[-2^30, 2^30 - 1]`)** — Z3 returned `unsat` over the entire 31-bit signed `i31ref` domain (straight-line bitvector equivalence or full inductive specification proof).
- **Z3 SMT Verified (Bounded `[lo, hi]`)** — Z3 returned `unsat` over an explicitly reported bounded input interval (e.g., iterative `fib` loops), complemented by Layer 2 + Layer 3 up through overflow boundaries.
- **Differential + Small-Step Checked** — Verified by Layers 1, 2, and 3 when Racket/Rosette is not installed on the host.

See [`docs/superopt.md`](docs/superopt.md) for the full CLI (`tools/rosette-superopt/cli.rkt`), HTTP API, and sketch reference.

---

## Verification & Test Matrix

The ShenOSKernel 43.9 sources are pinned in `shen-kernel.json` (release tag + archive SHA-256), not vendored. `npm install` (postinstall), `npm run kernel:fetch`, or `nix develop` fetches and verifies them into `vendor/shen-43.9/` and generates `src/data/shen43Kernel.ts`.

All six checks can be run from the repository root:

```bash
npm run lint             # TypeScript type check (tsc --noEmit)
npm run test:smoke       # 9 presets (O0+O2), Phase 1 soundness & Shen 43.9 showcase
npm run bootstrap:shen   # Pure-Shen IEEE-754 f64 tests + 3-stage fixed-point bootstrap
npm run test:shen-suite  # 40 Shen 43.9 certification tests on standalone build/shen-stage2.wasm
npm run test:rosette     # Racket + Rosette (Z3 SMT) verifier & synthesizer RackUnit suite
npm run build            # Production Vite bundle build
```

See [Prepared THORN on WasmGC](docs/thorn.md) to build Schubert's Steamroller
and compare its proof with stock THORN.

### Historical Shen 43.7 Test Suite Timing

Measured on Node.js 22+ (V8 WasmGC) running standalone `build/shen-stage2.wasm` via `npm run test:shen-suite`:

| Phase / Benchmark | Result | Time |
| :--- | :--- | :--- |
| Boot `build/shen-stage2.wasm` (15 `.kl` kernel files + `init.kl`) | Standalone ready | **~27 ms** |
| Official Shen 43.7 kernel test harness (`runme.shen`) | **154 / 154 passed (100%)** | **~2.1 s** |
| Remaining 38 certification tests (soundness, Prolog, YACC, T\*, `einsteins-riddle`, `n queens`, `calculator`, 20k-deep `$UNWIND`, dynamic `eval-kl`) | **38 / 38 passed** | **~275 ms** |
| **Full certification suite (`npm run test:shen-suite`)** | **39 / 39 passed** | **~2.4 s** |

---

## Documentation

| Document | Contents |
| :--- | :--- |
| [`docs/guide.md`](docs/guide.md) | Installation, Nix dev shell, environment variables, UI tabs, npm scripts, and troubleshooting |
| [`docs/design.md`](docs/design.md) | 9-stage Nanopass IR pipeline, WasmGC 3.0 value tagging, IEEE-754 `-0.0`/`NaN`, zero-throw `trap-error`, Fuel + `$UNWIND`, and mutable function cells |
| [`docs/bootstrap.md`](docs/bootstrap.md) | Self-hosted Shen 43.9 compiler (`compiler-shen/*.shen`), `"shen-wasm-meta"` standalone ABI, 3-stage fixed-point bootstrap, and Stage-2 certification |
| [`docs/superopt.md`](docs/superopt.md) | Experimental Wasm Superoptimizer architecture, CEGIS loop, all UI modes & proof badges, Racket + Rosette Z3 SMT engine, CLI flags, and server API |
| [`docs/shen-jit-comparison.md`](docs/shen-jit-comparison.md) | Architectural, optimization, and performance comparison between `shen-wasm` and `shen-jit` |
| [`docs/yggdrasil-shaken.md`](docs/yggdrasil-shaken.md) | Yggdrasil tree-shaken Shen 43.7 standalone WasmGC builds, binary sizes, and benchmark results |

---

## Repository Layout

```
shen-wasm/
├── compiler-shen/            # Pure Shen 43.9 self-hosted KL -> WasmGC 3.0 compiler
│   ├── bytebuf.shen          #   Byte buffers, LEB128, UTF-8, pure-Shen IEEE-754 f64
│   ├── wasm-opcodes.shen     #   Wasm 3.0 GC opcodes & signed s33 abstract heap types
│   ├── passes.shen           #   Raw KLambda reader & Nanopass passes 1..6
│   ├── lower.shen            #   Passes 7..8 WasmGC lowering, runtime helpers & serializer
│   └── driver.shen           #   File I/O & compilation entry points
├── docs/                     # Project manual and technical design documentation
├── scripts/                  # Smoke suite, 3-stage bootstrap, Stage-2 certification, Node host I/O
├── src/
│   ├── compiler/
│   │   ├── nanopass/         #   TypeScript Nanopass framework, reader, AST, passes 1..6
│   │   ├── wasmgc/           #   Wasm 3.0 binary encoder, lowering (passes 7..8), runtime host
│   │   ├── superopt/         #   Flat Wasm assembler, small-step interpreter, verifier, CEGIS loop
│   │   └── shenBoot.ts       #   Shen 43.9 browser REPL boot & bulk stream printing shim
│   ├── components/           #   Workbench, Shen REPL, Kernel Explorer, Benchmarks, Superopt, Architecture
│   └── data/                 #   Presets & bundled Shen 43.9 kernel sources
├── tools/rosette-superopt/   # Racket + Rosette (Z3 SMT) Wasm semantics, verifier, synthesizer & CLI
├── vendor/shen-43.9/         # (gitignored) official ShenOSKernel 43.9, fetched by hash from shen-kernel.json
├── flake.nix                 # Reproducible Nix devShell (Node 22, Wasmtime, Racket, Z3)
└── server.ts                 # Express + Vite server (/api/health, /api/superopt/*)
```

## Bifrost upgrade adapter

Use a clean committed checkout and a Bifrost CLI with `kernel upgrade`.
The [adapter](bifrost-upgrade.json) runs in a separate clone.
Supply SHEN_RELEASE_COMMIT and SHEN_RELEASE_DATE (YYYY-MM-DD) for a new release. npm and Node rebuild the bootstrap and both host evaluators against the verified sources. Certification includes the stage-2 suite. Rechecking an unchanged release should produce no PR.

Set VERSION and SHA256 from the trusted upstream release. Commit values are
full upstream Git IDs. Suite counts are reviewed totals for the selected
release. SHEN_SUITE_COUNTS is a quoted pair of kernel and extension counts.

```sh
bifrost kernel upgrade "$VERSION" --sha256 "$SHA256" --execute \
  --out "$(mktemp -d)/candidate" .
```

Inspect the staged diff under the reported clone path. Only add `--pr`
when the local Git and gh accounts should publish the passing change.
