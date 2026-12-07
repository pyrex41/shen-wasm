# Compiler & Runtime Design

`shen-wasm` compiles KLambda (the 46-primitive intermediate language of Shen 43.7) directly to **WebAssembly 3.0 GC** binaries using a **9-stage Nanopass architecture**. Both the TypeScript compiler (`src/compiler/`) and the self-hosted Shen 43.7 compiler (`compiler-shen/`) share the exact same intermediate languages, WasmGC type layout, and runtime ABI.

---

## 1. The 9-Stage Nanopass Pipeline (`L0` → `L8`)

Each pass transforms a small, well-defined intermediate language into the next, keeping invariants explicit and inspectable in the Compiler Workbench:

```
Source Text (.kl / .shen)
  │
  ├─ Pass 0 (read-kl)           ──► L0: KL-Src
  │    Raw KLambda reader (no bogus \" or \\ unescaping in KL strings;
  │    preserves exact Shen string bytes; handles Shen [a | b] lists).
  │
  ├─ Pass 1 (desugar-control)   ──► L1: KL-Core
  │    Lowers cond, and, or, do, freeze, multi-arg lambda/defun, and
  │    curried primitive/partial applications into core if/let/lambda/call.
  │
  ├─ Pass 2 (alpha-resolve)     ──► L2: KL-Resolved
  │    Alpha-renames lexical bindings, resolves defun arities (prioritizing
  │    kernel defuns over primitive names so Shen 43.7 definitions like
  │    symbol?, empty?, hdstr, pr are never shadowed), and records external
  │    function arities via a pre-scan pass.
  │
  ├─ Pass 3 (closure-convert)   ──► L3: KL-Closed
  │    Computes free variables, lifts lambdas into top-level functions taking
  │    an explicit (ref null $Env) parameter, and emits MakeClosure nodes.
  │
  ├─ Pass 4 (mark-tails)        ──► L4: KL-Tail
  │    Annotates every direct call and closure call in tail position for
  │    self-TCO loops, return_call (0x12), and return_call_ref (0x15).
  │
  ├─ Pass 5 (anf-normalize)     ──► L5: KL-ANF
  │    Transforms expressions into A-Normal Form (Atom / CExpr / AExpr),
  │    making evaluation order and continuation points explicit for lowering.
  │
  ├─ Pass 6 (peephole-opt)      ──► L6: KL-Opt
  │    Constant-folds Bool/numeric branches (including Let continuations),
  │    specializes constant atom equality tests (excluding 0 so (= -0.0 0)
  │    stays sound), fuses boolean predicates into unboxed i32 branch tests,
  │    and identifies sound unboxed i32-worker candidates at O2.
  │
  ├─ Pass 7 (lower-wasmgc)      ──► L7: WasmGC-IR
  │    Emits structured Wasm 3.0 GC instructions, runtime helper functions,
  │    unboxed i32 workers + overflow guards, zero-throw trap-error fast
  │    paths, mutable function-cell dispatch, and Fuel + $UNWIND continuations.
  │
  └─ Pass 8 (emit-wasmgc)       ──► L8: Validated .wasm Binary
       Serializes Wasm 3.0 GC sections (type, import, function, tag, global,
       export, element, code, custom "shen-wasm-meta") and validates via
       WebAssembly.validate().
```

### Optimization Levels (`O0` vs. `O2`)

| Feature | `O0` (Baseline) | `O2` (Optimized) |
| :--- | :--- | :--- |
| Booleans & branches | Boxed `$g_true` / `$g_false` comparisons | Unboxed `i32` branch fusion (`i32.eq`, `i32.lt_s`, `ref.test`) |
| Small integer arithmetic | Out-of-line runtime calls | Inline `i31ref` fast paths with 31-bit overflow checks |
| Hot numeric recursion | Boxed `eqref` workers | Sound unboxed `i32`-worker specialization (`$fn$i32`) + `$i31_overflow` bailout to generic `eqref` fallback |
| `trap-error` lowering | JS `host.trap_call` trampoline | Native Wasm 3.0 `try_table`/`throw $shen_err` + zero-throw null-sentinel fast paths |
| Cons access | Repeated casts | Cons-cast CSE + zero-throw `hd`/`tl` shortcut inside `trap-error` |

---

## 2. WasmGC 3.0 Value Representation

Every Shen value is a non-null `eqref` (`(ref eq)` in valid positions), leaving `ref.null eq` uninhabited so it can serve as a zero-allocation error sentinel.

| Tag (`$rt_tag`) | WasmGC Type | Representation & Notes |
| :---: | :--- | :--- |
| `0` | `$Nil` (singleton `$g_nil`) | Empty list `[]` / `()` |
| `1` | `$Bool` (singleton `$g_true`) | Boolean `true` |
| `2` | `$Bool` (singleton `$g_false`) | Boolean `false` |
| `3` | `i31ref` (unboxed 31-bit signed int) | Integers in `[-1073741824, 1073741823]` (`[-2^30, 2^30 - 1]`) — zero heap allocation |
| `4` | `$Float = (struct (field f64))` | Non-integer IEEE-754 floats, integers outside `i31`, `±Infinity`, `NaN`, and **`-0.0`** |
| `5` | `$Sym = (struct (field i32))` | Interned symbol ID (cached in Wasm globals for O(1) identity) |
| `6` | `$Str = (struct (field i32))` | Interned/host-backed string ID |
| `7` | `$Cons = (struct (field eqref) (field eqref))` | **Immutable** cons pair (`hd`/`tl`) for maximal V8/WasmGC optimization |
| `8` | `$Vec = (array (mut eqref))` | Shen `absvector` with single-comparison unsigned bounds checks (`i32.lt_u`) |
| `9` | `$Closure = (struct (field (ref $Fn1)) (field (ref null $Env)))` | First-class closure with `return_call_ref` direct dispatch |
| `10` | `$Err = (struct (field i32))` | First-class Shen error object carrying a string message ID |

### Soundness Invariants

- **Strict `str` on non-atoms**: `str` (`atomToStr`) raises a catchable `$shen_err` (`"str: expected an atom"`) on `$Cons` (7), `$Vec` (8), `$Closure` (9), and `$Err` (10). This ensures Shen 43.7's `(symbol? (/. X X))` and `(symbol? (absvector 0))` accurately return `false` and `writer.kl`'s `funex` formatting fallback works as specified.
- **IEEE-754 `-0.0` & `NaN` preservation**:
  - `$rt_from_f64` keeps `-0.0` boxed as `$Float` instead of canonicalizing it to `i31(0)` (guarded by `(x != 0) || (1/x > 0)`), preserving `-0.0`'s sign bit for byte serialization and arithmetic.
  - `$rt_eq_bool` guards its `ref.eq` fast path against `$Float` so `(= NaN NaN)` returns `false`, while comparing mixed `i31`/`$Float` pairs via `f64.eq` so `(= -0.0 0)` returns `true`.
  - Pass 6's `atomEqKind` excludes `0` from `ref.eq` specialization so `(= X 0)` always respects `-0.0`.
- **Signed `s33` abstract heap types**: WasmGC `ref.test`, `ref.cast`, and `ref.null` encode abstract heap types as signed 33-bit LEB128 values (`func = -16`, `extern = -17`, `any = -18`, `eq = -19`, `i31 = -20`, `struct = -21`, `array = -22`).

---

## 3. Zero-Throw Local-Branch `trap-error`

Shen's kernel uses `trap-error` heavily as control flow—for instance, probing dictionary slots, indexing strings until out-of-bounds (`shen.string->byte`), or checking `value` on unbound globals. Throwing and catching Wasm exceptions on every probe is expensive.

Because `ref.null eq` is uninhabited by valid Shen values, `O2` recognizes common single-operation `trap-error` bodies (`hd`, `tl`, `<-address`, `value`, `pos`, `tlstr`, `string->n`, and the fused `(let $t (pos S I) (string->n $t))` idiom in `shen.string->byte`) and lowers them to **non-throwing nullable helpers** that return `ref.null eq` on error, followed by a local `ref.is_null` branch to the handler body—eliminating both `try_table`/`throw` overhead and intermediate 1-character string allocations.

General `trap-error` expressions lower to native Wasm 3.0 `try_table (catch $shen_err ...)` (under `O2`) with catchable `$shen_err` exceptions thrown uniformly by both Wasm runtime helpers and JS host imports (`requireStr`, `requireNum`).

---

## 4. Deep Non-Tail Recursion: Fuel + `$UNWIND`

WebAssembly has a finite native call stack (~10,000 frames in V8), whereas Shen programs routinely recurse 20,000+ levels deep in non-tail position (e.g., `append` or `map` on long lists, or recursive compilation passes).

When `deepCalls: true` is enabled (always enabled for the Shen 43.7 kernel and self-hosted compiler):

1. **Zero-cost fast path**: Every non-tail call decrements a global `$g_fuel` counter (initial budget `512`). As long as `$g_fuel > 0`, calls execute directly on the native Wasm stack with zero heap allocations.
2. **Lazy continuation spilling**: When `$g_fuel` hits `0`, the callee returns the unique `$g_unwind` sentinel. Each unwinding caller allocates a compact GC `$Frame` struct capturing only its live variables (`$Env`) and a `$Fn1` resume continuation, pushes it onto the segment list (`$rt_push_frame`), and returns `$g_unwind`.
3. **O(N) Linear Continuation Factoring**: When a `Let` continuation contains inner unwind points, the compiler splits the continuation into a shared `$join` function + thin `$cont` wrapper (`buildJoinAndContFns`) so code size stays linear in AST size rather than quadratic.
4. **Trampoline driver (`$rt_drive`)**: At the entry point (`main` or exported `fn:*`), `$rt_drive` prepends spilled segments onto `$g_stack`, refills `$g_fuel`, and resumes continuations in a `loop` wrapped in a `try_table` that unwinds cleanly to the nearest `is_catch == 1` handler frame on `$shen_err`.

---

## 5. Mutable Function Cells & `eval-kl` Interop

Shen allows redefining any function—including compiled kernel functions like `sum` or `map`—at runtime via `(eval-kl [defun ...])`.

- **Mutable Function Cells (`redefinable: true`)**: Every compiled `defun` checks a dedicated mutable `i32` global slot (`$g_dyn_<name>`, initialized to `-1`). When untouched, the check is a single predicted not-taken branch. When redefined via `eval-kl`, the host writes the dynamic closure ID into that global, and every already-compiled caller immediately dispatches to the new definition via `host.eval_call_dyn`.
- **Native WasmGC `$Closure` Bridge**: Closures created dynamically by `eval-kl` are wrapped in real WasmGC `$Closure` structs backed by `$eval_closure_trampoline` (declared via `elem declare func`). Dynamic closures can therefore be passed directly into compiled WasmGC higher-order functions (`map`, `foldl`, `fix`) and vice versa without boundary wrappers.
- **Fast Bulk REPL & File I/O**: `SHEN_BROWSER_REPL_SHIM` defines `(defun char-stream? (S) (= S (stoutput)))` and routes output through `write-string` for bulk printing rather than byte-at-a-time loops. In Node.js, `scripts/wasm-host-io.mjs` plugs a buffered `fs` `HostIoAdapter` into `instantiateWasmGC(..., { hostIo })` so Shen's `open`/`close`/`read-byte`/`write-byte`/`write-string` work directly against disk files.
