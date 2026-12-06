import { useMemo, useState } from 'react';
import { KL_PRIMITIVES, type PrimMeta } from '../compiler/nanopass/ast';
import { SELF_HOSTED_SHEN_NANOPASS_SKETCH } from '../data/presets';

const HEAP_LAYOUT = [
  {
    type: 'i31ref',
    encoding: '0x6C (unboxed)',
    fields: '31-bit signed integer inline in tagged ref',
    shenRole: 'Small integers [-1,073,741,824 .. 1,073,741,823]',
    benefit: 'Zero heap allocation; fast register i32 arithmetic & ref.eq',
  },
  {
    type: '$Nil',
    encoding: '(struct)',
    fields: '0 fields (canonical global $g_nil)',
    shenRole: 'Empty list ()',
    benefit: 'Single-cycle ref.eq against $g_nil',
  },
  {
    type: '$Bool',
    encoding: '(struct (field i32))',
    fields: 'val: i32 (canonical globals $g_true, $g_false)',
    shenRole: 'Booleans true / false',
    benefit: 'Single-cycle ref.eq in if tests',
  },
  {
    type: '$Float',
    encoding: '(struct (field f64))',
    fields: 'val: f64',
    shenRole: 'IEEE-754 floats & integers outside i31 range',
    benefit: 'Automatic overflow promotion from i31 arithmetic',
  },
  {
    type: '$Sym',
    encoding: '(struct (field i32))',
    fields: 'id: i32 (interned canonical globals)',
    shenRole: 'Innocent Shen symbols (dual namespace)',
    benefit: 'Dynamic intern() returns identical ref -> O(1) ref.eq',
  },
  {
    type: '$Str',
    encoding: '(struct (field externref))',
    fields: 'jsStr: externref',
    shenRole: 'Shen UTF strings',
    benefit: 'Zero-copy JS string interop; no UTF-8 linear memory copying',
  },
  {
    type: '$Cons',
    encoding: '(struct (mut eqref) (mut eqref))',
    fields: 'hd: eqref, tl: eqref',
    shenRole: 'Cons cells / linked lists',
    benefit: 'Managed directly by V8 / SpiderMonkey / Wasmtime generational GC',
  },
  {
    type: '$Vec',
    encoding: '(array (mut eqref))',
    fields: 'elements: eqref[]',
    shenRole: 'Shen absvector (dicts, property tables, Prolog vectors)',
    benefit: 'Bounds-checked hardware array.get / array.set / array.len',
  },
  {
    type: '$Closure',
    encoding: '(struct (ref null $Fn1) (ref null $Env))',
    fields: 'code: funcref, env: $Env array',
    shenRole: 'Lambdas, curried functions, freeze thunks',
    benefit: 'Direct typed call_ref / return_call_ref without vtables',
  },
  {
    type: '$Err',
    encoding: '(struct (field externref))',
    fields: 'message: externref',
    shenRole: 'Caught exception objects for error-to-string',
    benefit: 'Cleanly bridges JS try/catch for trap-error',
  },
];

const CATEGORIES: Array<{ id: string; label: string }> = [
  { id: 'all', label: 'All Primitives' },
  { id: 'arithmetic', label: 'Arithmetic' },
  { id: 'comparison', label: 'Comparison' },
  { id: 'cons', label: 'Cons Lists' },
  { id: 'vector', label: 'Absvectors' },
  { id: 'predicate', label: 'Predicates' },
  { id: 'string', label: 'Strings' },
  { id: 'symbol', label: 'Symbols' },
  { id: 'global', label: 'Globals' },
  { id: 'error', label: 'Errors' },
  { id: 'io-eval', label: 'Eval & I/O' },
];

const NANOPASS_PIPELINE_OVERVIEW = [
  { id: 'L0', name: 'KL-Src', pass: 'Reader', rule: 'Parses Shen 43.7 .kl multi-line strings, symbols, and Shen bracket sugar.' },
  { id: 'L1', name: 'KL-Core', pass: 'Pass 1: Desugar Control', rule: 'Eliminates cond, and, or, do, freeze into core if / let / lambda.' },
  { id: 'L2', name: 'KL-Alpha', pass: 'Pass 2: Alpha & Namespace', rule: 'Separates dual-namespace symbols into VarRef, SymLit, PrimCall, DirectCall, DynCall.' },
  { id: 'L3', name: 'KL-Closed', pass: 'Pass 3: Closure Convert', rule: 'Computes free variables, builds $Env captures, hoists lambdas & trap-error thunks.' },
  { id: 'L4', name: 'KL-Tail', pass: 'Pass 4: Tail Analysis', rule: 'Marks tail DirectCalls and ClosureCalls for Wasm return_call / return_call_ref.' },
  { id: 'L5', name: 'KL-ANF', pass: 'Pass 5: ANF Normalize', rule: 'Stratifies expressions into Atom / CExpr / AExpr preserving left-to-right order.' },
  { id: 'L6', name: 'KL-Opt', pass: 'Pass 6: Peephole Opt', rule: 'Folds constants, eliminates dead pure lets, specializes (=) into WasmGC ref.eq.' },
  { id: 'L7', name: 'WasmGC-IR', pass: 'Pass 7: WasmGC Lower', rule: 'Maps values to eqref + i31ref + GC structs/arrays and inline runtime helpers.' },
  { id: 'L8', name: 'WasmGC Binary', pass: 'Pass 8: Binary & WAT', rule: 'Emits executable Wasm 3.0 bytecode (0xFB GC + 0x12/0x15 TCO) and validates.' },
];

export function ArchitectureView() {
  const [catFilter, setCatFilter] = useState('all');
  const [search, setSearch] = useState('');

  const primitives = useMemo(() => {
    const all: PrimMeta[] = Object.values(KL_PRIMITIVES);
    return all.filter((p) => {
      if (catFilter !== 'all' && p.category !== catFilter) return false;
      if (search.trim()) {
        const q = search.toLowerCase();
        return (
          p.name.toLowerCase().includes(q) ||
          p.wasmgcLowering.toLowerCase().includes(q) ||
          p.category.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [catFilter, search]);

  return (
    <div className="max-w-7xl mx-auto px-6 py-8 space-y-10">
      {/* Editorial Intro */}
      <section className="max-w-3xl space-y-2">
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">
          Direct KLambda to WasmGC Nanopass Architecture
        </h1>
        <p className="text-sm leading-relaxed text-slate-600">
          Instead of lowering Shen bytecode to C and shipping a custom linear-memory garbage collector, shadow stack,
          and trampoline loop, this compiler targets WebAssembly GC (Wasm 3.0) directly via nine verified Nanopass
          intermediate languages. Every Shen value shares the unified <code className="text-slate-900 font-medium">eqref</code> supertype,
          eliminating casts on identity checks while delegating GC, tail calls, and string interop to the host engine.
        </p>
      </section>

      {/* Section 1: 9-Stage Nanopass Progression */}
      <section className="space-y-4">
        <div className="flex items-baseline justify-between border-b border-slate-200 pb-3">
          <h2 className="text-base font-semibold text-slate-900">
            01. Nanopass Intermediate Language Chain
          </h2>
          <span className="text-xs text-slate-500 tabular-nums">
            9 languages · Strict structural verifier at every boundary
          </span>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                  <th className="py-2.5 px-4 w-20">Stage</th>
                  <th className="py-2.5 px-4 w-36">Language</th>
                  <th className="py-2.5 px-4 w-52">Nanopass Transform</th>
                  <th className="py-2.5 px-4">Invariant & Lowering Responsibility</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {NANOPASS_PIPELINE_OVERVIEW.map((row) => (
                  <tr key={row.id} className="hover:bg-slate-50/60 transition-colors">
                    <td className="py-2.5 px-4 font-mono text-xs font-semibold text-blue-700">{row.id}</td>
                    <td className="py-2.5 px-4 font-mono text-xs text-slate-900">{row.name}</td>
                    <td className="py-2.5 px-4 text-xs font-medium text-slate-800">{row.pass}</td>
                    <td className="py-2.5 px-4 text-xs text-slate-600">{row.rule}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* Section 2: WasmGC Heap & Value Representation */}
      <section className="space-y-4">
        <div className="flex items-baseline justify-between border-b border-slate-200 pb-3">
          <h2 className="text-base font-semibold text-slate-900">
            02. WasmGC Value & Heap Type Hierarchy
          </h2>
          <span className="text-xs text-slate-500">
            Universal value type: eqref (0x6D) · Zero linear memory bytes
          </span>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                  <th className="py-2.5 px-4 w-28">WasmGC Type</th>
                  <th className="py-2.5 px-4 w-64">Binary Definition</th>
                  <th className="py-2.5 px-4 w-60">Shen Value Mapping</th>
                  <th className="py-2.5 px-4">Runtime Advantage</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {HEAP_LAYOUT.map((h) => (
                  <tr key={h.type} className="hover:bg-slate-50/60 transition-colors">
                    <td className="py-2.5 px-4 font-mono font-semibold text-slate-900">{h.type}</td>
                    <td className="py-2.5 px-4 font-mono text-slate-600">{h.encoding}</td>
                    <td className="py-2.5 px-4 text-slate-800">{h.shenRole}</td>
                    <td className="py-2.5 px-4 text-slate-600">{h.benefit}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* Section 3: KLambda Primitives Lowering Matrix */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-3">
          <h2 className="text-base font-semibold text-slate-900">
            03. KLambda Primitive Lowering Matrix
          </h2>
          <div className="flex items-center gap-3">
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter primitives or opcodes..."
              className="px-3 py-1.5 text-xs bg-white border border-slate-200 rounded-md text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600 w-56"
            />
          </div>
        </div>

        {/* Interactive filter bar (functional buttons) */}
        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg w-fit">
          {CATEGORIES.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => setCatFilter(c.id)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                catFilter === c.id
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {c.label}
            </button>
          ))}
        </div>

        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                  <th className="py-2.5 px-4 w-40">Primitive</th>
                  <th className="py-2.5 px-4 w-20 text-right">Arity</th>
                  <th className="py-2.5 px-4 w-28">Purity</th>
                  <th className="py-2.5 px-4 w-28">Category</th>
                  <th className="py-2.5 px-4">WasmGC Instruction Sequence / Host Bridge</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {primitives.map((p) => (
                  <tr key={p.name} className="hover:bg-slate-50/60 transition-colors">
                    <td className="py-2 px-4 font-mono font-semibold text-slate-900">{p.name}</td>
                    <td className="py-2 px-4 font-mono text-right tabular-nums text-slate-600">{p.arity}</td>
                    <td className="py-2 px-4 text-slate-600">{p.pure ? 'Pure' : 'Effectful'}</td>
                    <td className="py-2 px-4 text-slate-500">{p.category}</td>
                    <td className="py-2 px-4 font-mono text-slate-700">{p.wasmgcLowering}</td>
                  </tr>
                ))}
                {primitives.length === 0 && (
                  <tr>
                    <td colSpan={5} className="py-8 text-center text-slate-500">
                      No KLambda primitives match your current filter.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* Section 4: Self-Hosted Shen Nanopass Sketch */}
      <section className="space-y-4">
        <div className="flex items-baseline justify-between border-b border-slate-200 pb-3">
          <h2 className="text-base font-semibold text-slate-900">
            04. Self-Hosted Shen Nanopass Blueprint
          </h2>
          <span className="text-xs text-slate-500">
            Pattern-matched passes written directly in Shen (per tizoc&apos;s bootstrap direction)
          </span>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <pre className="p-5 text-xs leading-relaxed font-mono text-slate-800 overflow-x-auto code-scroll">
            {SELF_HOSTED_SHEN_NANOPASS_SKETCH}
          </pre>
        </div>
      </section>
    </div>
  );
}
