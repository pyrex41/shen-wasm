# Wasm Superoptimizer & Equivalence Verifier *(Experimental)*

> **Experimental:** The Wasm Superoptimizer is an experimental subsystem targeting standalone unboxed `i32`-worker hot paths. Its synthesis sketches, formal proof coverage, and CLI/HTTP interfaces are under active development.

The **Wasm Superoptimizer** (`src/compiler/superopt/` + `tools/rosette-superopt/`) optimizes individual `O2`-compiled WebAssembly functions directly at the bytecode level, gating every candidate rewrite through a multi-layer equivalence verifier before benchmarking live speedups.

---

## 1. The Superopt Idea

Standard optimizing compilers (`O2`) apply general, local transformations—constant folding, branch fusion, `i31ref` unboxing, and tail-call emission. They cannot discover global algorithmic or bitvector reductions for a specific function, such as:

- Collapsing 2,000,000 mutual tail calls (`even?` / `odd?`) into an O(1) bitmask `(N & 1) == 0` **with** the exact negative-input `$i31_overflow` guard.
- Collapsing 25,000 `try_table` iterations (`trap-loop`) or 45,000 loop iterations (`sum-to`) into O(1) 64-bit closed-form arithmetic (`Acc + N` or `Acc + N*(N+1)/2`) **with** exact `[-2^30, 2^30 - 1]` overflow checks.
- Rewriting doubly recursive `fib(24)` (150,049 recursive calls) into a 4-register iterative `loop` preserving the exact `fib(45)` 31-bit overflow boundary.

These rewrites are high-reward (often **10× to 10,000× faster** than `O2`) but notoriously easy to get subtly wrong—missing a negative countdown divergence, forgetting a 31-bit signed overflow guard near `2^30 - 1 = 1,073,741,823`, or introducing a Wasm trap like `INT32_MIN / -1`.

`shen-wasm` treats **proposal generation** and **soundness verification** as strictly separate concerns:

```
  Compiled O2 Target Function ($fn$i32)
                 │
                 ▼
  ┌──────────────────────────────────────────────────────────────┐
  │  Proposer (Choose Mode in UI or CLI)                         │
  │   • Gemini CEGIS Loop (up to 3 counterexample-guided rounds) │
  │   • Rosette + Z3 (Offline SMT Program Synthesis — zero LLM)  │
  │   • Manual Wasm Editor (Skip AI — hand-written flat Wasm)    │
  └──────────────────────────────┬───────────────────────────────┘
                                 │  extraLocals + flat instructions
                                 ▼
  ┌──────────────────────────────────────────────────────────────┐
  │  Layer 1: Direct Wasm 3.0 Assembler & WebAssembly.validate() │
  │    Assembles bytes, patches L7, re-emits L8 .wasm binary     │
  └──────────────────────────────┬───────────────────────────────┘
                                 ▼
  ┌──────────────────────────────────────────────────────────────┐
  │  Layer 2: Small-Step Wasm Operational Semantics              │
  │    Fuel-bounded & memoized i32/i64 stack-machine interpreter │
  │    (checks diverging negatives & exponential fib(44)/fib(45))│
  └──────────────────────────────┬───────────────────────────────┘
                                 ▼
  ┌──────────────────────────────────────────────────────────────┐
  │  Layer 2.5: Racket + Rosette Z3 SMT Proof Gate (if available)│
  │    Bitvector SMT verification over i31 (Total or Bounded)    │
  │    On SAT: returns exact concrete Z3 counterexample to CEGIS │
  └──────────────────────────────┬───────────────────────────────┘
                                 ▼
  ┌──────────────────────────────────────────────────────────────┐
  │  Layer 3: Native Differential & 31-Bit Overflow Oracle       │
  │    Runs O2 vs. Candidate natively on boundary, overflow,     │
  │    random, and main() cases, then benchmarks live speedups   │
  └──────────────────────────────────────────────────────────────┘
```

If any layer rejects a candidate, the verifier produces a precise counterexample (`inputs`, `origOutcome`, `optOutcome`, failing layer) and—in CEGIS mode—sends it back for repair. If all attempts fail, the original `O2` binary is preserved untouched.

---

## 2. UI Modes & Options

In the **Superoptimizer** tab:

### Program & Target Selectors

- **Program**: Choose one of 5 built-in benchmark kernels (`fib (24)`, `even?/odd? 2M`, `trap-error 25K`, `sum-to 45000`, `tribonacci (22)`), the **Current Workbench** program, or **Upload `.kl`/`.shen`**.
- **Target Wasm Function**: Lists every unboxed `i32`-worker (`$fn$i32`) emitted by `O2`, along with its signature and instruction count.
- **View KLambda Source**: Toggles the original KLambda program above the bytecode diff.

### Model / Synthesis Mode Selector

| Mode | Backend | API Key Needed? | Best For |
| :--- | :--- | :---: | :--- |
| **`Default (gemini-4-hydrogen)`** | `POST /api/superopt/propose` + Layer 2.5 Z3 SMT (if installed) | Yes (`GEMINI_API_KEY`) | General-purpose CEGIS superoptimization on arbitrary recursive/numeric KLambda programs using the server's `GEMINI_MODEL`. |
| **`gemini-4-hydrogen` / `gemini-3.1-flash-lite`** | `POST /api/superopt/propose` | Yes (`GEMINI_API_KEY`) | Comparing specific Gemini models on CEGIS synthesis quality and repair speed. |
| **`Rosette + Z3 (Offline SMT Synthesis)`** | `POST /api/superopt/synthesize-smt` | **No** | Deterministic, fully offline SMT program synthesis backed by Racket + Rosette + Z3 (`parity`, `closed-form`, `peephole`, `fib-loop`, `auto` sketches). |
| **`Custom model ID...`** | `POST /api/superopt/propose` | Yes (`GEMINI_API_KEY`) | Testing any non-deprecated Gemini model ID. |
| **`Skip AI (Manual Wasm)`** | Local browser verifier + Layer 2.5 Z3 SMT (if installed) | **No** | Hand-editing the target Wasm function body directly in the right pane (including `(local $name i32\|i64)` declarations) to test custom rewrites and inspect counterexamples immediately. |

### Export & Inspection Tabs

- **CEGIS Trace**: Round-by-round breakdown showing every accepted/rejected candidate, failing layer, exact counterexample, Z3 solver timing, and differential test table.
- **Proof Obligations**: Structured domain, loop/relational invariant, 31-bit overflow preservation argument, and equational proof steps.
- **Lean 4**: Draft Lean 4 formalization sketch (clearly labeled unchecked in-browser) exportable via **Export `.lean`**.
- **Export `.wasm`**: Downloads the patched, validated, superoptimized `.wasm` binary.

---

## 3. Honest Proof Badges

The verifier distinguishes explicitly between what was mathematically proved by Z3 and what was bounded or differentially checked:

| Badge | Meaning |
| :--- | :--- |
| **Z3 SMT Proved (Total over `[-2^30, 2^30 - 1]`)** | Z3 returned `unsat` over the **entire** signed 31-bit `i31ref` domain (`2^31` inputs for unary functions, `2^62` pairs for 2-arg accumulators), either directly on straight-line bitvector code or by symbolically unfolding one step of `orig` in Z3 to prove it satisfies the exact recurrence over all `i31` inputs before proving `opt` against it. |
| **Z3 SMT Verified (Bounded `[lo, hi]`)** | Z3 returned `unsat` over an explicitly reported bounded interval `[lo, hi]` with **both** `orig` and `opt` strictly terminating within fuel (if fuel is exhausted, the verifier returns `status: "unknown"`, `proofKind: "fuel-exceeded"`, never `unsat`), complemented by Layer 2 memoized small-step execution and Layer 3 native testing through overflow boundaries. |
| **Differential + Small-Step Checked** | Verified by `WebAssembly.validate()`, Layer 2 small-step operational semantics (including `try_table` catch-clause unwinding), and Layer 3 native differential + overflow-boundary testing (shown when Racket/Rosette is not installed on the server). |

---

## 4. Racket + Rosette (Z3 SMT) Engine & CLI

The formal SMT backend lives in `tools/rosette-superopt/`:

| File | Role |
| :--- | :--- |
| `wasm-ir.rkt` | Parses multi-function `.wat` modules and flat JSON instruction specs matching `wasmAsm.ts`. |
| `wasm-semantics.rkt` | `#lang rosette/safe` symbolic `(bitvector 32)` and `(bitvector 64)` Wasm semantics: exact `div_s`/`rem_s` (`INT32_MIN / -1` traps while `rem_s == 0`), masked shifts/rotates (`& 31` / `& 63`), pure bitvector `clz`/`ctz`/`popcnt`, `i64.extend_i32_s/u`, `i32.wrap_i64`, structured control flow, `try_table`, and `$i31_overflow` / `$shen_err` outcomes. |
| `verify-smt.rkt` | Z3 `(verify ...)` engine distinguishing total `i31` proofs (`proofKind: "total"`) from honest bounded proofs (`proofKind: "bounded"`) and concrete `sat` counterexamples. |
| `synth-smt.rkt` | Offline Rosette `(synthesize #:forall ... #:guarantee ...)` sketch synthesizer (`parity`, `closed-form`, `peephole`, `fib-loop`, `auto`) emitting `wasmAsm.ts`-compatible `extraLocals` + `instructions`. |
| `cli.rkt` | Standalone CLI supporting `verify`, `synthesize`, and `cegis` subcommands. |
| `tests.rkt` | RackUnit test suite (`npm run test:rosette`). |

### Standalone CLI Usage

Verify two `.wat` files directly from the command line:

```bash
racket tools/rosette-superopt/cli.rkt verify \
  --orig orig.wat \
  --opt candidate.wat \
  --json
```

Verify with an explicit bounded domain:

```bash
racket tools/rosette-superopt/cli.rkt verify \
  --orig fib-rec.wat \
  --opt fib-iter.wat \
  --bound-lo -4 \
  --bound-hi 10 \
  --json
```

Synthesize an equivalent Wasm rewrite offline via JSON on `stdin`:

```bash
printf '%s' '{"orig":"(func $mul2 (param $x i32) (result i32)\n  local.get $x\n  i32.const 2\n  i32.mul\n)","sketch":"peephole"}' \
  | racket tools/rosette-superopt/cli.rkt synthesize --stdin --json
```

Supported `--sketch` values: `auto`, `parity`, `closed-form`, `peephole`, `fib-loop`.

---

## 5. Server HTTP API

`server.ts` exposes three JSON endpoints under `/api/superopt/` plus `/api/health`:

- **`GET /api/health`**
  - Returns `{ ok, model, hasGeminiKey, hasRosette }`.
- **`POST /api/superopt/propose`**
  - Invokes the server-side `@google/genai` client with `GEMINI_API_KEY` and structured JSON schema output (`strategy`, `explanation`, `extraLocals`, `instructions`, `proofObligations`, `lean4Theorem`).
- **`POST /api/superopt/verify-smt`**
  - Body: `{ orig, opt, helperFunctions?, boundLo?, boundHi? }`
  - Spawns `cli.rkt verify --stdin --json` with `shell: false`, strict input validation, a 15s timeout, and a 256 KB output cap.
- **`POST /api/superopt/synthesize-smt`**
  - Body: `{ orig, helperFunctions?, sketch? }`
  - Spawns `cli.rkt synthesize --stdin --json` under the same subprocess limits and returns the synthesized Wasm body alongside its Z3 `verification` record.

---

## 6. Allowed Flat Wasm Subset

Both the browser assembler (`src/compiler/superopt/wasmAsm.ts`) and `tools/rosette-superopt/wasm-ir.rkt` support the same flat Wasm 3.0 instruction stream:

- **Constants**: `i32.const <n>`, `i64.const <n>`
- **Locals & Globals**: `local.get`, `local.set`, `local.tee`, `global.get $g_true | $g_false | $g_nil`
- **`i32` / `i64` ops**: `add`, `sub`, `mul`, `div_s`, `div_u`, `rem_s`, `rem_u`, `and`, `or`, `xor`, `shl`, `shr_s`, `shr_u`, `rotl`, `rotr`, `clz`, `ctz`, `popcnt`, `eqz`, `eq`, `ne`, `lt_s`, `lt_u`, `gt_s`, `gt_u`, `le_s`, `le_u`, `ge_s`, `ge_u`
- **Conversions**: `i32.wrap_i64`, `i64.extend_i32_s`, `i64.extend_i32_u`
- **Control flow**: `block`, `loop`, `if`, `else`, `end`, `br <depth>`, `br_if <depth>`, `return`, `drop`, `select`, `nop`, `unreachable`
- **Calls & exceptions**: `call <fn>`, `return_call <fn>`, `throw $i31_overflow`, `try_table`
