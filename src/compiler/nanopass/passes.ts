/**
 * Nanopass Compiler Passes (L0 -> L1 -> L2 -> L3 -> L4 -> L5 -> L6)
 *
 * Supports CompileOptLevel ('O0' baseline vs 'O2' profile-guided WasmGC optimizations):
 * - O2 Pass 3: Native inline TryInline (for Wasm 3.0 try_table + throw, zero thunk/handler closures)
 * - O2 Pass 6: Unboxed boolean branch fusion (IfTest), EqFast ref.eq specialization,
 *              constant folding, dead let elimination, and sound i32 worker eligibility analysis.
 */

import {
  KL_PRIMITIVES,
  type CompileOptLevel,
  type I32WorkerSpec,
  type L0_Expr,
  type L0_Program,
  type L1_Expr,
  type L1_Program,
  type L2_Defun,
  type L2_Expr,
  type L2_Program,
  type L3_Expr,
  type L3_Function,
  type L3_Program,
  type L4_Expr,
  type L4_Function,
  type L4_Program,
  type L5_AExpr,
  type L5_Atom,
  type L5_CExpr,
  type L5_Function,
  type L5_Program,
  type L6_AExpr,
  type L6_Atom,
  type L6_CExpr,
  type L6_Function,
  type L6_Program,
  type L6_Test,
} from './ast';
import type { LanguageSpec, Nanopass, PassMetrics } from './framework';

function escStr(s: string): string {
  return JSON.stringify(s);
}

// ============================================================================
// Pretty Printers & Node Counters for L0..L6
// ============================================================================

export function ppL0Expr(e: L0_Expr): string {
  switch (e.tag) {
    case 'Num': return String(e.value);
    case 'Str': return escStr(e.value);
    case 'Bool': return e.value ? 'true' : 'false';
    case 'Nil': return '()';
    case 'Sym': return e.name;
    case 'If': return `(if ${ppL0Expr(e.test)} ${ppL0Expr(e.conseq)} ${ppL0Expr(e.alt)})`;
    case 'Cond': return `(cond ${e.clauses.map((c) => `(${ppL0Expr(c.test)} ${ppL0Expr(c.body)})`).join(' ')})`;
    case 'And': return `(and ${ppL0Expr(e.left)} ${ppL0Expr(e.right)})`;
    case 'Or': return `(or ${ppL0Expr(e.left)} ${ppL0Expr(e.right)})`;
    case 'Do': return `(do ${ppL0Expr(e.first)} ${ppL0Expr(e.second)})`;
    case 'Let': return `(let ${e.name} ${ppL0Expr(e.init)} ${ppL0Expr(e.body)})`;
    case 'Lambda': return `(lambda ${e.param} ${ppL0Expr(e.body)})`;
    case 'Freeze': return `(freeze ${ppL0Expr(e.body)})`;
    case 'TrapError': return `(trap-error ${ppL0Expr(e.body)} ${ppL0Expr(e.handler)})`;
    case 'App': return `(${[ppL0Expr(e.fn), ...e.args.map(ppL0Expr)].join(' ')})`;
  }
}

export function ppL0Program(p: L0_Program): string {
  const parts = p.defuns.map(
    (d) => `(defun ${d.name} (${d.params.join(' ')})\n  ${ppL0Expr(d.body)})`
  );
  for (const t of p.topExprs) parts.push(ppL0Expr(t));
  return parts.join('\n\n');
}

function countL0(e: L0_Expr): number {
  switch (e.tag) {
    case 'Num': case 'Str': case 'Bool': case 'Nil': case 'Sym': return 1;
    case 'If': return 1 + countL0(e.test) + countL0(e.conseq) + countL0(e.alt);
    case 'Cond': return 1 + e.clauses.reduce((a, c) => a + countL0(c.test) + countL0(c.body), 0);
    case 'And': case 'Or': return 1 + countL0(e.left) + countL0(e.right);
    case 'Do': return 1 + countL0(e.first) + countL0(e.second);
    case 'Let': return 1 + countL0(e.init) + countL0(e.body);
    case 'Lambda': case 'Freeze': return 1 + countL0(e.body);
    case 'TrapError': return 1 + countL0(e.body) + countL0(e.handler);
    case 'App': return 1 + countL0(e.fn) + e.args.reduce((a, x) => a + countL0(x), 0);
  }
}

export function measureL0(p: L0_Program): PassMetrics {
  const nodeCount =
    p.defuns.reduce((a, d) => a + 1 + countL0(d.body), 0) +
    p.topExprs.reduce((a, e) => a + countL0(e), 0);
  return { nodeCount, fnCount: p.defuns.length, tailCalls: 0, closures: 0, eqFastOps: 0 };
}

// --- L1 ---
function ppL1Expr(e: L1_Expr): string {
  switch (e.tag) {
    case 'Num': return String(e.value);
    case 'Str': return escStr(e.value);
    case 'Bool': return e.value ? 'true' : 'false';
    case 'Nil': return '()';
    case 'Sym': return e.name;
    case 'If': return `(if ${ppL1Expr(e.test)} ${ppL1Expr(e.conseq)} ${ppL1Expr(e.alt)})`;
    case 'Let': return `(let ${e.name} ${ppL1Expr(e.init)} ${ppL1Expr(e.body)})`;
    case 'Lambda': return `(lambda ${e.param} ${ppL1Expr(e.body)})`;
    case 'TrapError': return `(trap-error ${ppL1Expr(e.body)} ${ppL1Expr(e.handler)})`;
    case 'App': return `(${[ppL1Expr(e.fn), ...e.args.map(ppL1Expr)].join(' ')})`;
  }
}

function ppL1Program(p: L1_Program): string {
  const parts = p.defuns.map(
    (d) => `(defun ${d.name} (${d.params.join(' ')})\n  ${ppL1Expr(d.body)})`
  );
  for (const t of p.topExprs) parts.push(ppL1Expr(t));
  return parts.join('\n\n');
}

function countL1(e: L1_Expr): { nodes: number; lambdas: number } {
  switch (e.tag) {
    case 'Num': case 'Str': case 'Bool': case 'Nil': case 'Sym': return { nodes: 1, lambdas: 0 };
    case 'If': {
      const a = countL1(e.test), b = countL1(e.conseq), c = countL1(e.alt);
      return { nodes: 1 + a.nodes + b.nodes + c.nodes, lambdas: a.lambdas + b.lambdas + c.lambdas };
    }
    case 'Let': {
      const a = countL1(e.init), b = countL1(e.body);
      return { nodes: 1 + a.nodes + b.nodes, lambdas: a.lambdas + b.lambdas };
    }
    case 'Lambda': {
      const a = countL1(e.body);
      return { nodes: 1 + a.nodes, lambdas: 1 + a.lambdas };
    }
    case 'TrapError': {
      const a = countL1(e.body), b = countL1(e.handler);
      return { nodes: 1 + a.nodes + b.nodes, lambdas: a.lambdas + b.lambdas };
    }
    case 'App': {
      const f = countL1(e.fn);
      let nodes = 1 + f.nodes;
      let lambdas = f.lambdas;
      for (const arg of e.args) {
        const r = countL1(arg);
        nodes += r.nodes;
        lambdas += r.lambdas;
      }
      return { nodes, lambdas };
    }
  }
}

// --- L2 ---
function ppL2Expr(e: L2_Expr): string {
  switch (e.tag) {
    case 'Num': return String(e.value);
    case 'Str': return escStr(e.value);
    case 'Bool': return e.value ? 'true' : 'false';
    case 'Nil': return '()';
    case 'SymLit': return `'${e.name}`;
    case 'VarRef': return e.name;
    case 'FnRef': return `(fn-ref ${e.name}/${e.arity})`;
    case 'If': return `(if ${ppL2Expr(e.test)} ${ppL2Expr(e.conseq)} ${ppL2Expr(e.alt)})`;
    case 'Let': return `(let ${e.name} ${ppL2Expr(e.init)} ${ppL2Expr(e.body)})`;
    case 'Lambda': return `(lambda ${e.param} ${ppL2Expr(e.body)})`;
    case 'TrapError': return `(trap-error ${ppL2Expr(e.body)} ${ppL2Expr(e.handler)})`;
    case 'PrimCall': return `(prim:${e.prim}${e.args.length ? ' ' + e.args.map(ppL2Expr).join(' ') : ''})`;
    case 'DirectCall': return `(call:${e.fn}${e.args.length ? ' ' + e.args.map(ppL2Expr).join(' ') : ''})`;
    case 'DynCall': return `(dyn-call ${ppL2Expr(e.callee)}${e.args.length ? ' ' + e.args.map(ppL2Expr).join(' ') : ''})`;
  }
}

function ppL2Program(p: L2_Program): string {
  const parts: string[] = [];
  const exts = Object.entries(p.externalFns);
  if (exts.length > 0) {
    parts.push(`; External kernel refs: ${exts.map(([k, a]) => `${k}/${a}`).join(', ')}`);
  }
  for (const d of p.defuns) {
    parts.push(`(defun ${d.name} (${d.params.join(' ')})\n  ${ppL2Expr(d.body)})`);
  }
  for (const t of p.topExprs) parts.push(ppL2Expr(t));
  return parts.join('\n\n');
}

// --- L3 ---
function ppL3Expr(e: L3_Expr): string {
  switch (e.tag) {
    case 'Num': return String(e.value);
    case 'Str': return escStr(e.value);
    case 'Bool': return e.value ? 'true' : 'false';
    case 'Nil': return '()';
    case 'SymLit': return `'${e.name}`;
    case 'VarRef': return e.name;
    case 'EnvRef': return `(env-ref ${e.index} ; ${e.origName})`;
    case 'MakeClosure': return `(make-closure ${e.fnId} [${e.captures.map(ppL3Expr).join(' ')}])`;
    case 'If': return `(if ${ppL3Expr(e.test)} ${ppL3Expr(e.conseq)} ${ppL3Expr(e.alt)})`;
    case 'Let': return `(let ${e.name} ${ppL3Expr(e.init)} ${ppL3Expr(e.body)})`;
    case 'TrapCall': return `(trap-call ${ppL3Expr(e.thunk)} ${ppL3Expr(e.handler)})`;
    case 'TryInline':
      return e.errVar !== null && e.handlerBody
        ? `(try-table ${ppL3Expr(e.body)} (catch ${e.errVar} ${ppL3Expr(e.handlerBody)}))`
        : `(try-table ${ppL3Expr(e.body)} (catch-apply ${e.handlerExpr ? ppL3Expr(e.handlerExpr) : ''}))`;
    case 'PrimCall': return `(prim:${e.prim}${e.args.length ? ' ' + e.args.map(ppL3Expr).join(' ') : ''})`;
    case 'DirectCall': return `(call:${e.fn}${e.args.length ? ' ' + e.args.map(ppL3Expr).join(' ') : ''})`;
    case 'ClosureCall': return `(apply1 ${ppL3Expr(e.callee)} ${ppL3Expr(e.arg)})`;
  }
}

function ppL3Program(p: L3_Program): string {
  return p.functions
    .map((f) => {
      const ps = f.hasEnv ? ['$env', ...f.params] : f.params;
      return `(fn [${f.kind}] ${f.name} (${ps.join(' ')})\n  ${ppL3Expr(f.body)})`;
    })
    .join('\n\n');
}

// --- L4 ---
function ppL4Expr(e: L4_Expr): string {
  switch (e.tag) {
    case 'Num': return String(e.value);
    case 'Str': return escStr(e.value);
    case 'Bool': return e.value ? 'true' : 'false';
    case 'Nil': return '()';
    case 'SymLit': return `'${e.name}`;
    case 'VarRef': return e.name;
    case 'EnvRef': return `(env-ref ${e.index})`;
    case 'MakeClosure': return `(make-closure ${e.fnId} [${e.captures.map(ppL4Expr).join(' ')}])`;
    case 'If': return `(if ${ppL4Expr(e.test)} ${ppL4Expr(e.conseq)} ${ppL4Expr(e.alt)})`;
    case 'Let': return `(let ${e.name} ${ppL4Expr(e.init)} ${ppL4Expr(e.body)})`;
    case 'TrapCall': return `(trap-call ${ppL4Expr(e.thunk)} ${ppL4Expr(e.handler)})`;
    case 'TryInline':
      return e.errVar !== null && e.handlerBody
        ? `(try-table ${ppL4Expr(e.body)} (catch ${e.errVar} ${ppL4Expr(e.handlerBody)}))`
        : `(try-table ${ppL4Expr(e.body)} (catch-apply ${e.handlerExpr ? ppL4Expr(e.handlerExpr) : ''}))`;
    case 'PrimCall': return `(prim:${e.prim}${e.args.length ? ' ' + e.args.map(ppL4Expr).join(' ') : ''})`;
    case 'DirectCall': return `(${e.tail ? 'tail-call' : 'call'}:${e.fn}${e.args.length ? ' ' + e.args.map(ppL4Expr).join(' ') : ''})`;
    case 'ClosureCall': return `(${e.tail ? 'tail-apply1' : 'apply1'} ${ppL4Expr(e.callee)} ${ppL4Expr(e.arg)})`;
  }
}

function ppL4Program(p: L4_Program): string {
  return p.functions
    .map((f) => {
      const ps = f.hasEnv ? ['$env', ...f.params] : f.params;
      return `(fn [${f.kind}] ${f.name} (${ps.join(' ')})\n  ${ppL4Expr(f.body)})`;
    })
    .join('\n\n');
}

// --- L5 & L6 ---
function ppAtom(a: L5_Atom): string {
  switch (a.tag) {
    case 'Num': return String(a.value);
    case 'Str': return escStr(a.value);
    case 'Bool': return a.value ? 'true' : 'false';
    case 'Nil': return '()';
    case 'SymLit': return `'${a.name}`;
    case 'VarRef': return a.name;
    case 'EnvRef': return `(env-ref ${a.index})`;
  }
}

function ppL5CExpr(c: L5_CExpr, indent: string): string {
  switch (c.tag) {
    case 'Atom': return ppAtom(c.atom);
    case 'MakeClosure': return `(make-closure ${c.fnId} [${c.captures.map(ppAtom).join(' ')}])`;
    case 'TrapCall': return `(trap-call ${ppAtom(c.thunk)} ${ppAtom(c.handler)})`;
    case 'TryInline':
      return c.errVar !== null && c.handlerBody
        ? `(try-table\n${indent}  ${ppL5AExpr(c.body, indent + '  ')}\n${indent}  (catch ${c.errVar} ${ppL5AExpr(c.handlerBody, indent + '  ')}))`
        : `(try-table\n${indent}  ${ppL5AExpr(c.body, indent + '  ')}\n${indent}  (catch-apply ${c.handlerExpr ? ppAtom(c.handlerExpr) : ''}))`;
    case 'PrimCall': return `(prim:${c.prim}${c.args.length ? ' ' + c.args.map(ppAtom).join(' ') : ''})`;
    case 'DirectCall': return `(${c.tail ? 'tail-call' : 'call'}:${c.fn}${c.args.length ? ' ' + c.args.map(ppAtom).join(' ') : ''})`;
    case 'ClosureCall': return `(${c.tail ? 'tail-apply1' : 'apply1'} ${ppAtom(c.callee)} ${ppAtom(c.arg)})`;
    case 'If':
      return `(if ${ppAtom(c.test)}\n${indent}  ${ppL5AExpr(c.conseq, indent + '  ')}\n${indent}  ${ppL5AExpr(c.alt, indent + '  ')})`;
  }
}

function ppL5AExpr(a: L5_AExpr, indent: string): string {
  if (a.tag === 'Halt') return ppL5CExpr(a.expr, indent);
  return `(let ${a.name} ${ppL5CExpr(a.init, indent + '  ')}\n${indent}${ppL5AExpr(a.body, indent)})`;
}

function ppL5Program(p: L5_Program): string {
  return p.functions
    .map((f) => {
      const ps = f.hasEnv ? ['$env', ...f.params] : f.params;
      return `(fn [${f.kind}] ${f.name} (${ps.join(' ')})\n  ${ppL5AExpr(f.body, '  ')})`;
    })
    .join('\n\n');
}

function ppL6Test(t: L6_Test): string {
  if (t.kind === 'Atom') return ppAtom(t.atom);
  if (t.kind === 'EqFast') return `(ref.eq:i32[${t.reason}] ${ppAtom(t.left)} ${ppAtom(t.right)})`;
  return `(prim:i32:${t.prim}${t.args.length ? ' ' + t.args.map(ppAtom).join(' ') : ''})`;
}

function ppL6CExpr(c: L6_CExpr, indent: string): string {
  switch (c.tag) {
    case 'Atom': return ppAtom(c.atom);
    case 'MakeClosure': return `(make-closure ${c.fnId} [${c.captures.map(ppAtom).join(' ')}])`;
    case 'TrapCall': return `(trap-call ${ppAtom(c.thunk)} ${ppAtom(c.handler)})`;
    case 'TryInline':
      return c.errVar !== null && c.handlerBody
        ? `(try-table\n${indent}  ${ppL6AExpr(c.body, indent + '  ')}\n${indent}  (catch ${c.errVar} ${ppL6AExpr(c.handlerBody, indent + '  ')}))`
        : `(try-table\n${indent}  ${ppL6AExpr(c.body, indent + '  ')}\n${indent}  (catch-apply ${c.handlerExpr ? ppAtom(c.handlerExpr) : ''}))`;
    case 'EqFast': return `(ref.eq[${c.reason}] ${ppAtom(c.left)} ${ppAtom(c.right)})`;
    case 'PrimCall': return `(prim:${c.prim}${c.args.length ? ' ' + c.args.map(ppAtom).join(' ') : ''})`;
    case 'DirectCall': return `(${c.tail ? 'return_call' : 'call'}:${c.fn}${c.args.length ? ' ' + c.args.map(ppAtom).join(' ') : ''})`;
    case 'ClosureCall': return `(${c.tail ? 'return_call_ref' : 'call_ref'} ${ppAtom(c.callee)} ${ppAtom(c.arg)})`;
    case 'If':
      return `(if ${ppL6Test(c.test)}\n${indent}  ${ppL6AExpr(c.conseq, indent + '  ')}\n${indent}  ${ppL6AExpr(c.alt, indent + '  ')})`;
  }
}

function ppL6AExpr(a: L6_AExpr, indent: string): string {
  if (a.tag === 'Halt') return ppL6CExpr(a.expr, indent);
  return `(let ${a.name} ${ppL6CExpr(a.init, indent + '  ')}\n${indent}${ppL6AExpr(a.body, indent)})`;
}

function ppL6Program(p: L6_Program): string {
  const workers = Object.values(p.i32Workers);
  const workerLine =
    workers.length > 0
      ? `; Unboxed i32 workers: ${workers.map((w) => `${w.fnName}$i32(${w.paramNames.map(() => 'i32').join(', ')}) -> ${w.returnKind}`).join(', ')}\n`
      : '';
  const header =
    `; Level: ${p.optLevel} | ${p.optStats.branchesFused} unboxed branches fused · ${p.optStats.eqSpecialized} ref.eq · ${p.optStats.inlineTryTables} native try_table · ${p.optStats.i32WorkersGenerated} i32 workers · ${p.optStats.constFolded} folded · ${p.optStats.deadLetsEliminated} dead lets\n` +
    workerLine +
    '\n';
  return (
    header +
    p.functions
      .map((f) => {
        const ps = f.hasEnv ? ['$env', ...f.params] : f.params;
        return `(fn [${f.kind}] ${f.name} (${ps.join(' ')})\n  ${ppL6AExpr(f.body, '  ')})`;
      })
      .join('\n\n')
  );
}

// ============================================================================
// PASS 1: desugar-control-and-forms (L0: KL-Src -> L1: KL-Core)
// ============================================================================

const L1_SPEC: LanguageSpec<L1_Program> = {
  id: 'L1',
  name: 'KL-Core',
  summary: 'Eliminates cond, and, or, do, and freeze into minimal core if/let/lambda forms.',
  grammar: [
    'Expr ::= Num | Str | Bool | Nil | Sym',
    '       | (if Expr Expr Expr)',
    '       | (let Var Expr Expr)',
    '       | (lambda Var Expr)',
    '       | (trap-error Expr Expr)',
    '       | (Expr Expr*)',
  ],
  removedForms: ['cond', 'and', 'or', 'do', 'freeze'],
  addedForms: [],
  verify(ir) {
    const forbidden = new Set(['Cond', 'And', 'Or', 'Do', 'Freeze']);
    const check = (e: L1_Expr) => {
      if (forbidden.has((e as { tag: string }).tag)) {
        throw new Error(`L1 invariant violated: forbidden node ${(e as { tag: string }).tag}`);
      }
      if (e.tag === 'If') { check(e.test); check(e.conseq); check(e.alt); }
      else if (e.tag === 'Let') { check(e.init); check(e.body); }
      else if (e.tag === 'Lambda') { check(e.body); }
      else if (e.tag === 'TrapError') { check(e.body); check(e.handler); }
      else if (e.tag === 'App') { check(e.fn); e.args.forEach(check); }
    };
    ir.defuns.forEach((d) => check(d.body));
    ir.topExprs.forEach(check);
  },
};

export const pass1DesugarControl: Nanopass<L0_Program, L1_Program> = {
  id: 'desugar-control',
  index: 1,
  name: 'Desugar Control & Forms',
  summary: 'Lowers cond, and, or, do, and freeze into core if, let, and 1-arg lambda thunks per Shen 43.7 porting spec.',
  sourceLang: 'L0: KL-Src',
  targetLang: L1_SPEC,
  transform(prog) {
    let tmpCounter = 0;
    const fresh = (prefix: string) => `${prefix}_${++tmpCounter}`;

    function desugar(e: L0_Expr): L1_Expr {
      switch (e.tag) {
        case 'Num': return { tag: 'Num', value: e.value };
        case 'Str': return { tag: 'Str', value: e.value };
        case 'Bool': return { tag: 'Bool', value: e.value };
        case 'Nil': return { tag: 'Nil' };
        case 'Sym': return { tag: 'Sym', name: e.name };
        case 'If':
          return { tag: 'If', test: desugar(e.test), conseq: desugar(e.conseq), alt: desugar(e.alt) };
        case 'And':
          return { tag: 'If', test: desugar(e.left), conseq: desugar(e.right), alt: { tag: 'Bool', value: false } };
        case 'Or':
          return { tag: 'If', test: desugar(e.left), conseq: { tag: 'Bool', value: true }, alt: desugar(e.right) };
        case 'Do':
          return { tag: 'Let', name: fresh('_do'), init: desugar(e.first), body: desugar(e.second) };
        case 'Cond': {
          let acc: L1_Expr = {
            tag: 'App',
            fn: { tag: 'Sym', name: 'simple-error' },
            args: [{ tag: 'Str', value: 'condition failure' }],
          };
          for (let i = e.clauses.length - 1; i >= 0; i--) {
            const c = e.clauses[i];
            if (c.test.tag === 'Bool' && c.test.value === true && i === e.clauses.length - 1) {
              acc = desugar(c.body);
            } else {
              acc = { tag: 'If', test: desugar(c.test), conseq: desugar(c.body), alt: acc };
            }
          }
          return acc;
        }
        case 'Let':
          return { tag: 'Let', name: e.name, init: desugar(e.init), body: desugar(e.body) };
        case 'Lambda':
          return { tag: 'Lambda', param: e.param, body: desugar(e.body) };
        case 'Freeze':
          return { tag: 'Lambda', param: fresh('_freeze'), body: desugar(e.body) };
        case 'TrapError':
          return { tag: 'TrapError', body: desugar(e.body), handler: desugar(e.handler) };
        case 'App': {
          // 1. (thaw (freeze E)) -> E
          if (
            e.fn.tag === 'Sym' &&
            e.fn.name === 'thaw' &&
            e.args.length === 1 &&
            e.args[0].tag === 'Freeze'
          ) {
            return desugar(e.args[0].body);
          }

          const fn = desugar(e.fn);
          const args = e.args.map(desugar);

          // 2. Capture-safe single-arg beta-reduction: ((lambda X Body) A) -> (let X A Body)
          if (fn.tag === 'Lambda' && args.length === 1) {
            return { tag: 'Let', name: fn.param, init: args[0], body: fn.body };
          }
          return { tag: 'App', fn, args };
        }
      }
    }

    return {
      lang: 'L1: KL-Core',
      defuns: prog.defuns.map((d) => ({
        tag: 'Defun',
        name: d.name,
        params: [...d.params],
        body: desugar(d.body),
      })),
      topExprs: prog.topExprs.map(desugar),
    };
  },
  prettyPrint: ppL1Program,
  measure(p) {
    let nodes = 0, lambdas = 0;
    for (const d of p.defuns) {
      const r = countL1(d.body);
      nodes += 1 + r.nodes;
      lambdas += r.lambdas;
    }
    for (const e of p.topExprs) {
      const r = countL1(e);
      nodes += r.nodes;
      lambdas += r.lambdas;
    }
    return { nodeCount: nodes, fnCount: p.defuns.length, tailCalls: 0, closures: lambdas, eqFastOps: 0 };
  },
};

// ============================================================================
// PASS 2: alpha-rename-and-resolve (L1: KL-Core -> L2: KL-Alpha)
// ============================================================================

const L2_SPEC: LanguageSpec<L2_Program> = {
  id: 'L2',
  name: 'KL-Alpha',
  summary: 'Resolves Shen dual-namespace (innocent symbols vs lexicals vs primitives vs defuns) and alpha-renames all bindings.',
  grammar: [
    'Expr ::= Num | Str | Bool | Nil | SymLit | VarRef | FnRef',
    '       | (prim:op Expr*) | (call:defun Expr*) | (dyn-call Expr Expr*)',
    '       | (if Expr Expr Expr) | (let UniqueVar Expr Expr)',
    '       | (lambda UniqueVar Expr) | (trap-error Expr Expr)',
  ],
  removedForms: ['Sym (ambiguous)', 'App (ambiguous)'],
  addedForms: ['SymLit', 'VarRef', 'FnRef', 'PrimCall', 'DirectCall', 'DynCall'],
  verify(ir) {
    const check = (e: L2_Expr, scope: Set<string>) => {
      switch (e.tag) {
        case 'VarRef':
          if (!scope.has(e.name)) {
            throw new Error(`L2 invariant violated: unbound lexical VarRef ${e.name}`);
          }
          break;
        case 'If': check(e.test, scope); check(e.conseq, scope); check(e.alt, scope); break;
        case 'Let': {
          check(e.init, scope);
          const next = new Set(scope);
          next.add(e.name);
          check(e.body, next);
          break;
        }
        case 'Lambda': {
          const next = new Set(scope);
          next.add(e.param);
          check(e.body, next);
          break;
        }
        case 'TrapError': check(e.body, scope); check(e.handler, scope); break;
        case 'PrimCall': case 'DirectCall': e.args.forEach((a) => check(a, scope)); break;
        case 'DynCall': check(e.callee, scope); e.args.forEach((a) => check(a, scope)); break;
      }
    };
    for (const d of ir.defuns) {
      check(d.body, new Set(d.params));
    }
    for (const t of ir.topExprs) check(t, new Set());
  },
};

export const pass2AlphaResolve: Nanopass<L1_Program, L2_Program> = {
  id: 'alpha-resolve',
  index: 2,
  name: 'Alpha-Rename & Dual-Namespace Resolve',
  summary: 'Uniquely renames all lexical bindings and splits raw symbols/applications into innocent SymLit, VarRef, PrimCall, DirectCall, and DynCall.',
  sourceLang: 'L1: KL-Core',
  targetLang: L2_SPEC,
  transform(prog) {
    let uid = 0;
    const rename = (base: string) => `${base}$${++uid}`;

    const defunArity = new Map<string, number>();
    for (const d of prog.defuns) {
      defunArity.set(d.name, d.params.length);
    }

    const externalFns: Record<string, number> = {};

    // Pre-pass: compute maximum call-site arity for unresolved external symbols so that
    // partial applications of external kernel functions curry cleanly against a single
    // canonical Wasm import signature (preventing arity collisions across call sites).
    const externalMaxArity = new Map<string, number>();
    function scanExternalArities(e: L1_Expr, bound: Set<string>): void {
      switch (e.tag) {
        case 'Num': case 'Str': case 'Bool': case 'Nil': case 'Sym':
          return;
        case 'If':
          scanExternalArities(e.test, bound);
          scanExternalArities(e.conseq, bound);
          scanExternalArities(e.alt, bound);
          return;
        case 'Let': {
          scanExternalArities(e.init, bound);
          const next = new Set(bound);
          next.add(e.name);
          scanExternalArities(e.body, next);
          return;
        }
        case 'Lambda': {
          const next = new Set(bound);
          next.add(e.param);
          scanExternalArities(e.body, next);
          return;
        }
        case 'TrapError':
          scanExternalArities(e.body, bound);
          scanExternalArities(e.handler, bound);
          return;
        case 'App': {
          for (const a of e.args) scanExternalArities(a, bound);
          if (e.fn.tag === 'Sym') {
            const symName = e.fn.name;
            if (!bound.has(symName) && !defunArity.has(symName) && !KL_PRIMITIVES[symName]) {
              const prev = externalMaxArity.get(symName) ?? 0;
              if (e.args.length > prev) externalMaxArity.set(symName, e.args.length);
            }
          } else {
            scanExternalArities(e.fn, bound);
          }
          return;
        }
      }
    }
    for (const d of prog.defuns) scanExternalArities(d.body, new Set(d.params));
    for (const t of prog.topExprs) scanExternalArities(t, new Set());

    const BUILTIN_INLINE_PRIMS = new Set(['hash', 'integer?', 'not', 'empty?', 'symbol?']);
    let currentDefunName = '';

    function resolve(e: L1_Expr, env: Map<string, string>): L2_Expr {
      switch (e.tag) {
        case 'Num': return { tag: 'Num', value: e.value };
        case 'Str': return { tag: 'Str', value: e.value };
        case 'Bool': return { tag: 'Bool', value: e.value };
        case 'Nil': return { tag: 'Nil' };
        case 'Sym': {
          const bound = env.get(e.name);
          if (bound !== undefined) {
            return { tag: 'VarRef', name: bound };
          }
          return { tag: 'SymLit', name: e.name };
        }
        case 'If':
          return {
            tag: 'If',
            test: resolve(e.test, env),
            conseq: resolve(e.conseq, env),
            alt: resolve(e.alt, env),
          };
        case 'Let': {
          const init = resolve(e.init, env);
          const fresh = rename(e.name);
          const next = new Map(env);
          next.set(e.name, fresh);
          return { tag: 'Let', name: fresh, init, body: resolve(e.body, next) };
        }
        case 'Lambda': {
          const fresh = rename(e.param);
          const next = new Map(env);
          next.set(e.param, fresh);
          return { tag: 'Lambda', param: fresh, body: resolve(e.body, next) };
        }
        case 'TrapError':
          return { tag: 'TrapError', body: resolve(e.body, env), handler: resolve(e.handler, env) };
        case 'App': {
          // #14: Flatten curried ((fn F) A1 ... An) / (((fn F) A1) ... An) into DirectCall
          // when F is a known top-level defun with matching arity and not shadowed by a local.
          if (!env.has('fn')) {
            const spineArgs: L1_Expr[] = [];
            let cur: L1_Expr = e;
            let matchedFn: string | null = null;
            while (cur.tag === 'App') {
              if (
                cur.fn.tag === 'App' &&
                cur.fn.fn.tag === 'Sym' &&
                cur.fn.fn.name === 'fn' &&
                cur.fn.args.length === 1 &&
                cur.fn.args[0].tag === 'Sym'
              ) {
                const candidate = cur.fn.args[0].name;
                if (!env.has(candidate)) {
                  spineArgs.unshift(...cur.args);
                  matchedFn = candidate;
                }
                break;
              }
              spineArgs.unshift(...cur.args);
              cur = cur.fn;
            }
            if (matchedFn !== null && spineArgs.length >= 1) {
              const arity = defunArity.get(matchedFn);
              if (arity !== undefined && arity === spineArgs.length) {
                return {
                  tag: 'DirectCall',
                  fn: matchedFn,
                  args: spineArgs.map((a) => resolve(a, env)),
                };
              }
            }
          }

          const resolvedArgs = e.args.map((a) => resolve(a, env));
          if (e.fn.tag === 'Sym') {
            const symName = e.fn.name;
            const boundVar = env.get(symName);
            if (boundVar !== undefined) {
              return { tag: 'DynCall', callee: { tag: 'VarRef', name: boundVar }, args: resolvedArgs };
            }
            // Core fast-path primitives (hash, integer?, not, empty?, symbol?) bypass sys.kl defuns
            // to eliminate hot Wasm<->JS boundary crossings and shen.explode-h hashing.
            // Preserve sys.kl symbol? inside string->symbol & symbol? itself for full syntax validation.
            const forceBuiltinPrim =
              BUILTIN_INLINE_PRIMS.has(symName) &&
              !(symName === 'symbol?' && (currentDefunName === 'string->symbol' || currentDefunName === 'symbol?'));
            if (forceBuiltinPrim) {
              const prim = KL_PRIMITIVES[symName];
              if (prim && resolvedArgs.length === prim.arity) {
                return { tag: 'PrimCall', prim: symName, args: resolvedArgs };
              }
            }
            // Explicit (defun ...) definitions in the program take precedence over standalone
            // KL_PRIMITIVES fallbacks (e.g., Shen 43.7 kernel definitions of hdstr, pr).
            const arity = defunArity.get(symName);
            if (arity !== undefined) {
              if (resolvedArgs.length === arity) {
                return { tag: 'DirectCall', fn: symName, args: resolvedArgs };
              }
              if (resolvedArgs.length < arity) {
                const missing = arity - resolvedArgs.length;
                const extraParams = Array.from({ length: missing }, (_, i) => rename(`_p${i}`));
                let body: L2_Expr = {
                  tag: 'DirectCall',
                  fn: symName,
                  args: [...resolvedArgs, ...extraParams.map((p): L2_Expr => ({ tag: 'VarRef', name: p }))],
                };
                for (let i = extraParams.length - 1; i >= 0; i--) {
                  body = { tag: 'Lambda', param: extraParams[i], body };
                }
                return body;
              }
              let acc: L2_Expr = {
                tag: 'DirectCall',
                fn: symName,
                args: resolvedArgs.slice(0, arity),
              };
              for (let i = arity; i < resolvedArgs.length; i++) {
                acc = { tag: 'DynCall', callee: acc, args: [resolvedArgs[i]] };
              }
              return acc;
            }
            const prim = KL_PRIMITIVES[symName];
            if (prim && resolvedArgs.length === prim.arity) {
              return { tag: 'PrimCall', prim: symName, args: resolvedArgs };
            }
            if (prim && resolvedArgs.length < prim.arity) {
              const missing = prim.arity - resolvedArgs.length;
              const extraParams = Array.from({ length: missing }, (_, i) => rename(`_p${i}`));
              let body: L2_Expr = {
                tag: 'PrimCall',
                prim: symName,
                args: [...resolvedArgs, ...extraParams.map((p): L2_Expr => ({ tag: 'VarRef', name: p }))],
              };
              for (let i = extraParams.length - 1; i >= 0; i--) {
                body = { tag: 'Lambda', param: extraParams[i], body };
              }
              return body;
            }
            const extArity = externalMaxArity.get(symName) ?? resolvedArgs.length;
            externalFns[symName] = extArity;
            if (resolvedArgs.length < extArity) {
              const missing = extArity - resolvedArgs.length;
              const extraParams = Array.from({ length: missing }, (_, i) => rename(`_p${i}`));
              let body: L2_Expr = {
                tag: 'DirectCall',
                fn: symName,
                args: [...resolvedArgs, ...extraParams.map((p): L2_Expr => ({ tag: 'VarRef', name: p }))],
              };
              for (let i = extraParams.length - 1; i >= 0; i--) {
                body = { tag: 'Lambda', param: extraParams[i], body };
              }
              return body;
            }
            return { tag: 'DirectCall', fn: symName, args: resolvedArgs };
          }
          return { tag: 'DynCall', callee: resolve(e.fn, env), args: resolvedArgs };
        }
      }
    }

    const ensureExt = (fnName: string, arity: number) => {
      if (!defunArity.has(fnName) && externalFns[fnName] === undefined) {
        externalFns[fnName] = arity;
      }
    };

    const isKnownAtomLit = (e: L2_Expr): boolean =>
      e.tag === 'Num' || e.tag === 'Str' || e.tag === 'Bool' || e.tag === 'Nil' || e.tag === 'SymLit';

    const isKnownNonPvar = (e: L2_Expr): boolean =>
      isKnownAtomLit(e) || (e.tag === 'PrimCall' && e.prim === 'cons' && e.args.length === 2);

    const isAtomicL2 = (e: L2_Expr): boolean =>
      isKnownAtomLit(e) || e.tag === 'VarRef' || e.tag === 'FnRef';

    const isPureL2 = (e: L2_Expr): boolean => {
      if (isAtomicL2(e) || e.tag === 'Lambda') return true;
      if (e.tag === 'PrimCall' && e.prim === 'cons') return e.args.every(isPureL2);
      return false;
    };

    const atomsEqual = (a: L2_Expr, b: L2_Expr): boolean => {
      if (a.tag !== b.tag) return false;
      switch (a.tag) {
        case 'Num': return a.value === (b as typeof a).value;
        case 'Str': return a.value === (b as typeof a).value;
        case 'Bool': return a.value === (b as typeof a).value;
        case 'Nil': return true;
        case 'SymLit': return a.name === (b as typeof a).name;
        default: return false;
      }
    };

    const makeThaw = (k: L2_Expr): L2_Expr => {
      if (k.tag === 'Lambda' && k.param.startsWith('_freeze_')) {
        return k.body;
      }
      return { tag: 'PrimCall', prim: 'thaw', args: [k] };
    };

    const specializeProlog = (e: L2_Expr): L2_Expr => {
      switch (e.tag) {
        case 'Num':
        case 'Str':
        case 'Bool':
        case 'Nil':
        case 'SymLit':
        case 'VarRef':
        case 'FnRef':
          return e;
        case 'If':
          return {
            tag: 'If',
            test: specializeProlog(e.test),
            conseq: specializeProlog(e.conseq),
            alt: specializeProlog(e.alt),
          };
        case 'Let':
          return {
            tag: 'Let',
            name: e.name,
            init: specializeProlog(e.init),
            body: specializeProlog(e.body),
          };
        case 'Lambda':
          return {
            tag: 'Lambda',
            param: e.param,
            body: specializeProlog(e.body),
          };
        case 'TrapError':
          return {
            tag: 'TrapError',
            body: specializeProlog(e.body),
            handler: specializeProlog(e.handler),
          };
        case 'DynCall':
          return {
            tag: 'DynCall',
            callee: specializeProlog(e.callee),
            args: e.args.map(specializeProlog),
          };
        case 'PrimCall': {
          const args = e.args.map(specializeProlog);
          // Beta-reduce (thaw (lambda _freeze_N E)) -> E
          if (e.prim === 'thaw' && args.length === 1 && args[0].tag === 'Lambda' && args[0].param.startsWith('_freeze_')) {
            return args[0].body;
          }
          return { tag: 'PrimCall', prim: e.prim, args };
        }
        case 'DirectCall': {
          const args = e.args.map(specializeProlog);

          // (a) Eliminate shen.lazyderef on known non-pvar literals or cons cells:
          //     A Prolog variable is always an absvector with shen.pvar at index 0.
          if (e.fn === 'shen.lazyderef' && args.length === 2) {
            const [x, p] = args;
            if (isKnownNonPvar(x) && isPureL2(p)) {
              return x;
            }
          }

          // (b) Specialize shen.lzy= on statically known atom literals or cons spines.
          if (e.fn === 'shen.lzy=' && args.length === 4) {
            const [x, y, p, k] = args;

            // Both sides are known atom literals -> constant fold unification
            if (isKnownAtomLit(x) && isKnownAtomLit(y) && isPureL2(p)) {
              return atomsEqual(x, y) ? makeThaw(k) : { tag: 'Bool', value: false };
            }

            // One side is a known atom literal -> inline (= lit other) + pvar check,
            // eliminating cons? checks and generic shen.lzy= call.
            if (isKnownAtomLit(x) || isKnownAtomLit(y)) {
              const lit = isKnownAtomLit(x) ? x : y;
              const other = isKnownAtomLit(x) ? y : x;
              ensureExt('shen.pvar?', 1);
              ensureExt('shen.bind!', 4);

              const build = (otherRef: L2_Expr, pRef: L2_Expr, kRef: L2_Expr): L2_Expr => ({
                tag: 'If',
                test: { tag: 'PrimCall', prim: '=', args: [lit, otherRef] },
                conseq: makeThaw(kRef),
                alt: {
                  tag: 'If',
                  test: { tag: 'DirectCall', fn: 'shen.pvar?', args: [otherRef] },
                  conseq: { tag: 'DirectCall', fn: 'shen.bind!', args: [otherRef, lit, pRef, kRef] },
                  alt: { tag: 'Bool', value: false },
                },
              });

              let res: L2_Expr;
              const otherVar = isAtomicL2(other) ? null : rename('_u_val');
              const pVar = isAtomicL2(p) ? null : rename('_u_p');
              const kIsFreeze = k.tag === 'Lambda' && k.param.startsWith('_freeze_');
              const kVar = isAtomicL2(k) || kIsFreeze ? null : rename('_u_k');

              res = build(
                otherVar ? { tag: 'VarRef', name: otherVar } : other,
                pVar ? { tag: 'VarRef', name: pVar } : p,
                kVar ? { tag: 'VarRef', name: kVar } : k,
              );
              if (kVar) res = { tag: 'Let', name: kVar, init: k, body: res };
              if (pVar) res = { tag: 'Let', name: pVar, init: p, body: res };
              if (otherVar) res = { tag: 'Let', name: otherVar, init: other, body: res };
              return res;
            }

            // Both sides are statically known cons cells -> unroll one spine step
            // without cons? checks and recursively specialize inner steps.
            if (
              x.tag === 'PrimCall' && x.prim === 'cons' && x.args.length === 2 &&
              y.tag === 'PrimCall' && y.prim === 'cons' && y.args.length === 2
            ) {
              ensureExt('shen.lazyderef', 2);
              const [h1, t1] = x.args;
              const [h2, t2] = y.args;
              const pVar = isAtomicL2(p) ? null : rename('_u_p');
              const pRef: L2_Expr = pVar ? { tag: 'VarRef', name: pVar } : p;
              const innerFreeze: L2_Expr = {
                tag: 'Lambda',
                param: rename('_freeze_'),
                body: {
                  tag: 'DirectCall',
                  fn: 'shen.lzy=',
                  args: [
                    { tag: 'DirectCall', fn: 'shen.lazyderef', args: [t1, pRef] },
                    { tag: 'DirectCall', fn: 'shen.lazyderef', args: [t2, pRef] },
                    pRef,
                    k,
                  ],
                },
              };
              const unrolled: L2_Expr = specializeProlog({
                tag: 'DirectCall',
                fn: 'shen.lzy=',
                args: [
                  { tag: 'DirectCall', fn: 'shen.lazyderef', args: [h1, pRef] },
                  { tag: 'DirectCall', fn: 'shen.lazyderef', args: [h2, pRef] },
                  pRef,
                  innerFreeze,
                ],
              });
              return pVar ? { tag: 'Let', name: pVar, init: p, body: unrolled } : unrolled;
            }
          }

          return { tag: 'DirectCall', fn: e.fn, args };
        }
      }
    };

    const defuns = prog.defuns.map((d) => {
      currentDefunName = d.name;
      const env = new Map<string, string>();
      const params = d.params.map((p) => {
        const fresh = rename(p);
        env.set(p, fresh);
        return fresh;
      });
      return {
        tag: 'Defun' as const,
        name: d.name,
        params,
        body: specializeProlog(resolve(d.body, env)),
      };
    });
    currentDefunName = '';

    const topExprs = prog.topExprs.map((e) => specializeProlog(resolve(e, new Map())));

    return {
      lang: 'L2: KL-Alpha',
      defuns,
      topExprs,
      externalFns,
    };
  },
  prettyPrint: ppL2Program,
  measure(p) {
    let nodes = 0, closures = 0;
    const walk = (e: L2_Expr) => {
      nodes++;
      if (e.tag === 'Lambda') { closures++; walk(e.body); }
      else if (e.tag === 'If') { walk(e.test); walk(e.conseq); walk(e.alt); }
      else if (e.tag === 'Let') { walk(e.init); walk(e.body); }
      else if (e.tag === 'TrapError') { walk(e.body); walk(e.handler); }
      else if (e.tag === 'PrimCall' || e.tag === 'DirectCall') { e.args.forEach(walk); }
      else if (e.tag === 'DynCall') { walk(e.callee); e.args.forEach(walk); }
    };
    p.defuns.forEach((d) => { nodes++; walk(d.body); });
    p.topExprs.forEach(walk);
    return { nodeCount: nodes, fnCount: p.defuns.length, tailCalls: 0, closures, eqFastOps: 0 };
  },
};

// ============================================================================
// PASS 3: closure-convert-and-lift (L2: KL-Alpha -> L3: KL-Closed)
// ============================================================================

const L3_SPEC: LanguageSpec<L3_Program> = {
  id: 'L3',
  name: 'KL-Closed',
  summary: 'Computes free variables, creates flat closure environments ($Env), and lifts all lambdas to top-level functions (keeping trap-error inline for native try_table in O2).',
  grammar: [
    'Fn   ::= (fn [kind] Name ($env? Param*) Expr)',
    'Expr ::= Num | Str | Bool | Nil | SymLit | VarRef | (env-ref idx)',
    '       | (make-closure FnId [Expr*]) | (apply1 Expr Expr)',
    '       | (try-table Expr (catch ErrVar Expr)) | (trap-call Thunk Handler)',
    '       | (prim:op Expr*) | (call:fn Expr*) | (if Expr Expr Expr) | (let Var Expr Expr)',
  ],
  removedForms: ['Lambda (nested)', 'DynCall (multi-arg)'],
  addedForms: ['MakeClosure', 'EnvRef', 'ClosureCall (apply1)', 'TryInline (O2 try_table)', 'Lifted Top-Level Fns'],
  verify(ir) {
    const fnNames = new Set(ir.functions.map((f) => f.name));
    const check = (e: L3_Expr, hasEnv: boolean) => {
      const t = (e as { tag: string }).tag;
      if (t === 'Lambda' || t === 'TrapError' || t === 'DynCall') {
        throw new Error(`L3 invariant violated: forbidden form ${t}`);
      }
      if (e.tag === 'EnvRef' && !hasEnv) {
        throw new Error(`L3 invariant violated: EnvRef used inside non-closure function`);
      }
      if (e.tag === 'MakeClosure') {
        if (!fnNames.has(e.fnId)) {
          throw new Error(`L3 invariant violated: MakeClosure references missing fn ${e.fnId}`);
        }
        e.captures.forEach((c) => check(c, hasEnv));
      } else if (e.tag === 'If') {
        check(e.test, hasEnv); check(e.conseq, hasEnv); check(e.alt, hasEnv);
      } else if (e.tag === 'Let') {
        check(e.init, hasEnv); check(e.body, hasEnv);
      } else if (e.tag === 'TrapCall') {
        check(e.thunk, hasEnv); check(e.handler, hasEnv);
      } else if (e.tag === 'TryInline') {
        check(e.body, hasEnv);
        if (e.handlerBody) check(e.handlerBody, hasEnv);
        if (e.handlerExpr) check(e.handlerExpr, hasEnv);
      } else if (e.tag === 'PrimCall' || e.tag === 'DirectCall') {
        e.args.forEach((a) => check(a, hasEnv));
      } else if (e.tag === 'ClosureCall') {
        check(e.callee, hasEnv); check(e.arg, hasEnv);
      }
    };
    for (const f of ir.functions) check(f.body, f.hasEnv);
  },
};

function freeVarsL2(e: L2_Expr, bound: Set<string>, out: Set<string>): void {
  switch (e.tag) {
    case 'VarRef':
      if (!bound.has(e.name)) out.add(e.name);
      return;
    case 'If':
      freeVarsL2(e.test, bound, out);
      freeVarsL2(e.conseq, bound, out);
      freeVarsL2(e.alt, bound, out);
      return;
    case 'Let': {
      freeVarsL2(e.init, bound, out);
      const next = new Set(bound);
      next.add(e.name);
      freeVarsL2(e.body, next, out);
      return;
    }
    case 'Lambda': {
      const next = new Set(bound);
      next.add(e.param);
      freeVarsL2(e.body, next, out);
      return;
    }
    case 'TrapError':
      freeVarsL2(e.body, bound, out);
      freeVarsL2(e.handler, bound, out);
      return;
    case 'PrimCall':
    case 'DirectCall':
      e.args.forEach((a) => freeVarsL2(a, bound, out));
      return;
    case 'DynCall':
      freeVarsL2(e.callee, bound, out);
      e.args.forEach((a) => freeVarsL2(a, bound, out));
      return;
  }
}

/**
 * Prolog & Closure Normalization on L2 (ported from tizoc/shen-jit/src/lowerer/normalise.shen):
 *  - #10 norm-newpvs: Fuse consecutive (let Wk (shen.newpv B) (shen.gc B ...)) chains
 *    into a single bulk ticket reservation + single gc restore.
 *  - #11 Prolog continuation inlining: Inline (shen.bind! X Y B (freeze E)) and
 *    (shen.cut B L K (freeze (when false ...))) with zero closure allocation.
 *  - #12 Prolog deref equality & shallow predicates:
 *    (= (shen.deref X B) (shen.deref Y B)) -> (shen-wasm.deref= X Y B) (zero-copy)
 *    (P (shen.deref X B)) -> (P (shen.lazyderef X B)) for shallow predicates P.
 *  - #13 frozen-late: Sink (let G (freeze E) (if ...)) past pure guards or into
 *    the single branch that uses G.
 */
function normalizePrologL2(prog: L2_Program): L2_Program {
  let uid = 0;
  const fresh = (base: string) => `${base}_pn${++uid}`;
  let needsDerefEq = false;

  const isPureAtom = (e: L2_Expr): boolean =>
    e.tag === 'VarRef' || e.tag === 'Num' || e.tag === 'Str' || e.tag === 'Bool' || e.tag === 'Nil' || e.tag === 'SymLit';

  const isSimpleTest = (e: L2_Expr): boolean => {
    if (isPureAtom(e)) return true;
    if (e.tag === 'PrimCall') {
      return (
        (e.prim === '=' || e.prim === 'cons?' || e.prim === 'absvector?' || e.prim === 'number?' || e.prim === 'string?' || e.prim === '<-address') &&
        e.args.every(isSimpleTest)
      );
    }
    if (e.tag === 'DirectCall' && e.fn === 'shen.pvar?') {
      return e.args.every(isSimpleTest);
    }
    if (e.tag === 'Let') {
      return isSimpleTest(e.init) && isSimpleTest(e.body);
    }
    return false;
  };

  const occursVar = (e: L2_Expr, name: string): boolean => {
    switch (e.tag) {
      case 'VarRef': return e.name === name;
      case 'If': return occursVar(e.test, name) || occursVar(e.conseq, name) || occursVar(e.alt, name);
      case 'Let': return occursVar(e.init, name) || (e.name !== name && occursVar(e.body, name));
      case 'Lambda': return e.param !== name && occursVar(e.body, name);
      case 'TrapError': return occursVar(e.body, name) || occursVar(e.handler, name);
      case 'PrimCall': case 'DirectCall': return e.args.some((a) => occursVar(a, name));
      case 'DynCall': return occursVar(e.callee, name) || e.args.some((a) => occursVar(a, name));
      default: return false;
    }
  };

  const SHALLOW_PREDS = new Set([
    'cons?', 'number?', 'string?', 'absvector?', 'empty?', 'atom?', 'symbol?', 'boolean?', 'tuple?',
  ]);

  const norm = (e: L2_Expr): L2_Expr => {
    switch (e.tag) {
      case 'If':
        return { tag: 'If', test: norm(e.test), conseq: norm(e.conseq), alt: norm(e.alt) };
      case 'Lambda':
        return { tag: 'Lambda', param: e.param, body: norm(e.body) };
      case 'TrapError':
        return { tag: 'TrapError', body: norm(e.body), handler: norm(e.handler) };
      case 'DynCall':
        return { tag: 'DynCall', callee: norm(e.callee), args: e.args.map(norm) };
      case 'Let': {
        // #10: Fuse consecutive (let Wk (shen.newpv B) (shen.gc B ...)) chains (length >= 2)
        if (
          e.init.tag === 'DirectCall' &&
          e.init.fn === 'shen.newpv' &&
          e.init.args.length === 1 &&
          e.init.args[0].tag === 'VarRef' &&
          e.body.tag === 'DirectCall' &&
          e.body.fn === 'shen.gc' &&
          e.body.args.length === 2 &&
          e.body.args[0].tag === 'VarRef' &&
          e.body.args[0].name === e.init.args[0].name &&
          e.name !== e.init.args[0].name
        ) {
          const bName = e.init.args[0].name;
          const vars: string[] = [e.name];
          const seen = new Set<string>([bName, e.name]);
          let inner: L2_Expr = e.body.args[1];
          while (
            inner.tag === 'Let' &&
            !seen.has(inner.name) &&
            inner.init.tag === 'DirectCall' &&
            inner.init.fn === 'shen.newpv' &&
            inner.init.args.length === 1 &&
            inner.init.args[0].tag === 'VarRef' &&
            inner.init.args[0].name === bName &&
            inner.body.tag === 'DirectCall' &&
            inner.body.fn === 'shen.gc' &&
            inner.body.args.length === 2 &&
            inner.body.args[0].tag === 'VarRef' &&
            inner.body.args[0].name === bName
          ) {
            vars.push(inner.name);
            seen.add(inner.name);
            inner = inner.body.args[1];
          }
          if (vars.length >= 2) {
            const count = vars.length;
            const t0 = fresh('_pv_t0');
            const resVar = fresh('_pv_res');
            const normInner = norm(inner);
            const bRef: L2_Expr = { tag: 'VarRef', name: bName };
            const t0Ref: L2_Expr = { tag: 'VarRef', name: t0 };

            // Innermost: (let res normInner (if (= res false) (let _ (address-> B 1 (- (<-address B 1) count)) res) res))
            let acc: L2_Expr = {
              tag: 'Let',
              name: resVar,
              init: normInner,
              body: {
                tag: 'If',
                test: { tag: 'PrimCall', prim: '=', args: [{ tag: 'VarRef', name: resVar }, { tag: 'Bool', value: false }] },
                conseq: {
                  tag: 'Let',
                  name: fresh('_pv_gc'),
                  init: {
                    tag: 'PrimCall',
                    prim: 'address->',
                    args: [
                      bRef,
                      { tag: 'Num', value: 1 },
                      {
                        tag: 'PrimCall',
                        prim: '-',
                        args: [
                          { tag: 'PrimCall', prim: '<-address', args: [bRef, { tag: 'Num', value: 1 }] },
                          { tag: 'Num', value: count },
                        ],
                      },
                    ],
                  },
                  body: { tag: 'VarRef', name: resVar },
                },
                alt: { tag: 'VarRef', name: resVar },
              },
            };

            // Bind each Wk = (address-> (address-> (absvector 2) 0 'shen.pvar) 1 (+ t0 k))
            for (let k = count - 1; k >= 0; k--) {
              const idxExpr: L2_Expr =
                k === 0 ? t0Ref : { tag: 'PrimCall', prim: '+', args: [t0Ref, { tag: 'Num', value: k }] };
              const makePvar: L2_Expr = {
                tag: 'PrimCall',
                prim: 'address->',
                args: [
                  {
                    tag: 'PrimCall',
                    prim: 'address->',
                    args: [
                      { tag: 'PrimCall', prim: 'absvector', args: [{ tag: 'Num', value: 2 }] },
                      { tag: 'Num', value: 0 },
                      { tag: 'SymLit', name: 'shen.pvar' },
                    ],
                  },
                  { tag: 'Num', value: 1 },
                  idxExpr,
                ],
              };
              acc = { tag: 'Let', name: vars[k], init: makePvar, body: acc };
            }

            // Advance ticket counter once: (address-> B 1 (+ t0 count))
            acc = {
              tag: 'Let',
              name: fresh('_pv_adv'),
              init: {
                tag: 'PrimCall',
                prim: 'address->',
                args: [bRef, { tag: 'Num', value: 1 }, { tag: 'PrimCall', prim: '+', args: [t0Ref, { tag: 'Num', value: count }] }],
              },
              body: acc,
            };

            // Initialize slots B[t0..t0+count-1] = 'shen.-null-
            for (let k = count - 1; k >= 0; k--) {
              const idxExpr: L2_Expr =
                k === 0 ? t0Ref : { tag: 'PrimCall', prim: '+', args: [t0Ref, { tag: 'Num', value: k }] };
              acc = {
                tag: 'Let',
                name: fresh('_pv_nil'),
                init: {
                  tag: 'PrimCall',
                  prim: 'address->',
                  args: [bRef, idxExpr, { tag: 'SymLit', name: 'shen.-null-' }],
                },
                body: acc,
              };
            }

            // Read initial ticket counter once: (let t0 (<-address B 1) ...)
            return {
              tag: 'Let',
              name: t0,
              init: { tag: 'PrimCall', prim: '<-address', args: [bRef, { tag: 'Num', value: 1 }] },
              body: acc,
            };
          }
        }

        const init = norm(e.init);
        const body = norm(e.body);

        // #13: frozen-late — sink (let G (lambda _ E) ...) past pure guards or into the only branch that uses G
        if (init.tag === 'Lambda' && body.tag === 'If' && !occursVar(body.test, e.name)) {
          const inConseq = occursVar(body.conseq, e.name);
          const inAlt = occursVar(body.alt, e.name);
          if (inConseq && !inAlt) {
            return {
              tag: 'If',
              test: body.test,
              conseq: { tag: 'Let', name: e.name, init, body: body.conseq },
              alt: body.alt,
            };
          }
          if (!inConseq && inAlt) {
            return {
              tag: 'If',
              test: body.test,
              conseq: body.conseq,
              alt: { tag: 'Let', name: e.name, init, body: body.alt },
            };
          }
          // Prolog atom/cons head pattern:
          // (let G (freeze E) (if C1 Y1 (if C2 Y2 false)))
          // -> (if (or C1 C2) (let G (freeze E) (if C1 Y1 Y2)) false)
          if (
            body.alt.tag === 'If' &&
            body.alt.alt.tag === 'Bool' &&
            body.alt.alt.value === false &&
            isSimpleTest(body.test) &&
            isSimpleTest(body.alt.test) &&
            !occursVar(body.alt.test, e.name)
          ) {
            return {
              tag: 'If',
              test: { tag: 'If', test: body.test, conseq: { tag: 'Bool', value: true }, alt: body.alt.test },
              conseq: {
                tag: 'Let',
                name: e.name,
                init,
                body: { tag: 'If', test: body.test, conseq: body.conseq, alt: body.alt.conseq },
              },
              alt: { tag: 'Bool', value: false },
            };
          }
        }

        return { tag: 'Let', name: e.name, init, body };
      }
      case 'PrimCall': {
        const args = e.args.map(norm);
        // #12: (= (shen.deref X B) (shen.deref Y B)) -> (shen-wasm.deref= X Y B)
        if (
          e.prim === '=' &&
          args.length === 2 &&
          args[0].tag === 'DirectCall' &&
          args[0].fn === 'shen.deref' &&
          args[0].args.length === 2 &&
          args[1].tag === 'DirectCall' &&
          args[1].fn === 'shen.deref' &&
          args[1].args.length === 2 &&
          args[0].args[1].tag === 'VarRef' &&
          args[1].args[1].tag === 'VarRef' &&
          args[0].args[1].name === args[1].args[1].name &&
          isPureAtom(args[1].args[0])
        ) {
          needsDerefEq = true;
          return {
            tag: 'DirectCall',
            fn: 'shen-wasm.deref=',
            args: [args[0].args[0], args[1].args[0], args[0].args[1]],
          };
        }
        // #12: Shallow predicates on (shen.deref X B) -> (shen.lazyderef X B)
        if (
          SHALLOW_PREDS.has(e.prim) &&
          args.length === 1 &&
          args[0].tag === 'DirectCall' &&
          args[0].fn === 'shen.deref' &&
          args[0].args.length === 2
        ) {
          return {
            tag: 'PrimCall',
            prim: e.prim,
            args: [{ tag: 'DirectCall', fn: 'shen.lazyderef', args: args[0].args }],
          };
        }
        return { tag: 'PrimCall', prim: e.prim, args };
      }
      case 'DirectCall': {
        const args = e.args.map(norm);
        // #12: Shallow predicate DirectCalls (e.g. atom?, symbol?, empty?, boolean?, tuple?)
        if (
          SHALLOW_PREDS.has(e.fn) &&
          args.length === 1 &&
          args[0].tag === 'DirectCall' &&
          args[0].fn === 'shen.deref' &&
          args[0].args.length === 2
        ) {
          return {
            tag: 'DirectCall',
            fn: e.fn,
            args: [{ tag: 'DirectCall', fn: 'shen.lazyderef', args: args[0].args }],
          };
        }
        // #11: (shen.bind! X Y B (freeze E)) -> inline bindv + E + conditional unwind (zero closure)
        if (e.fn === 'shen.bind!' && args.length === 4 && args[3].tag === 'Lambda') {
          const cont = args[3];
          const vVar = fresh('_b_var');
          const vVal = fresh('_b_val');
          const vB = fresh('_b_vec');
          const vRes = fresh('_b_res');
          const contBody: L2_Expr = occursVar(cont.body, cont.param)
            ? { tag: 'Let', name: cont.param, init: { tag: 'Nil' }, body: cont.body }
            : cont.body;
          return {
            tag: 'Let',
            name: vVar,
            init: args[0],
            body: {
              tag: 'Let',
              name: vVal,
              init: args[1],
              body: {
                tag: 'Let',
                name: vB,
                init: args[2],
                body: {
                  tag: 'Let',
                  name: fresh('_b_set'),
                  init: {
                    tag: 'PrimCall',
                    prim: 'address->',
                    args: [
                      { tag: 'VarRef', name: vB },
                      { tag: 'PrimCall', prim: '<-address', args: [{ tag: 'VarRef', name: vVar }, { tag: 'Num', value: 1 }] },
                      { tag: 'VarRef', name: vVal },
                    ],
                  },
                  body: {
                    tag: 'Let',
                    name: vRes,
                    init: contBody,
                    body: {
                      tag: 'If',
                      test: { tag: 'PrimCall', prim: '=', args: [{ tag: 'VarRef', name: vRes }, { tag: 'Bool', value: false }] },
                      conseq: {
                        tag: 'Let',
                        name: fresh('_b_unw'),
                        init: {
                          tag: 'PrimCall',
                          prim: 'address->',
                          args: [
                            { tag: 'VarRef', name: vB },
                            { tag: 'PrimCall', prim: '<-address', args: [{ tag: 'VarRef', name: vVar }, { tag: 'Num', value: 1 }] },
                            { tag: 'SymLit', name: 'shen.-null-' },
                          ],
                        },
                        body: { tag: 'VarRef', name: vRes },
                      },
                      alt: { tag: 'VarRef', name: vRes },
                    },
                  },
                },
              },
            },
          };
        }
        // #11: (shen.cut B L K (freeze (when false ...))) -> (if (<-address L 1) (shen.lock K L) false)
        if (
          e.fn === 'shen.cut' &&
          args.length === 4 &&
          isPureAtom(args[0]) &&
          isPureAtom(args[1]) &&
          isPureAtom(args[2]) &&
          args[3].tag === 'Lambda' &&
          args[3].body.tag === 'DirectCall' &&
          args[3].body.fn === 'when' &&
          args[3].body.args.length === 5 &&
          args[3].body.args[0].tag === 'Bool' &&
          args[3].body.args[0].value === false &&
          args[3].body.args.every(isPureAtom)
        ) {
          return {
            tag: 'If',
            test: { tag: 'PrimCall', prim: '<-address', args: [args[1], { tag: 'Num', value: 1 }] },
            conseq: { tag: 'DirectCall', fn: 'shen.lock', args: [args[2], args[1]] },
            alt: { tag: 'Bool', value: false },
          };
        }
        return { tag: 'DirectCall', fn: e.fn, args };
      }
      default:
        return e;
    }
  };

  const defuns = prog.defuns.map((d) => ({ ...d, body: norm(d.body) }));
  const topExprs = prog.topExprs.map(norm);

  if (needsDerefEq && !defuns.some((d) => d.name === 'shen-wasm.deref=')) {
    const pX = fresh('X');
    const pY = fresh('Y');
    const pB = fresh('B');
    const vDX = fresh('DX');
    const vDY = fresh('DY');
    defuns.push({
      tag: 'Defun',
      name: 'shen-wasm.deref=',
      params: [pX, pY, pB],
      body: {
        tag: 'Let',
        name: vDX,
        init: { tag: 'DirectCall', fn: 'shen.lazyderef', args: [{ tag: 'VarRef', name: pX }, { tag: 'VarRef', name: pB }] },
        body: {
          tag: 'Let',
          name: vDY,
          init: { tag: 'DirectCall', fn: 'shen.lazyderef', args: [{ tag: 'VarRef', name: pY }, { tag: 'VarRef', name: pB }] },
          body: {
            tag: 'If',
            test: { tag: 'PrimCall', prim: '=', args: [{ tag: 'VarRef', name: vDX }, { tag: 'VarRef', name: vDY }] },
            conseq: { tag: 'Bool', value: true },
            alt: {
              tag: 'If',
              test: { tag: 'PrimCall', prim: 'cons?', args: [{ tag: 'VarRef', name: vDX }] },
              conseq: {
                tag: 'If',
                test: { tag: 'PrimCall', prim: 'cons?', args: [{ tag: 'VarRef', name: vDY }] },
                conseq: {
                  tag: 'If',
                  test: {
                    tag: 'DirectCall',
                    fn: 'shen-wasm.deref=',
                    args: [
                      { tag: 'PrimCall', prim: 'hd', args: [{ tag: 'VarRef', name: vDX }] },
                      { tag: 'PrimCall', prim: 'hd', args: [{ tag: 'VarRef', name: vDY }] },
                      { tag: 'VarRef', name: pB },
                    ],
                  },
                  conseq: {
                    tag: 'DirectCall',
                    fn: 'shen-wasm.deref=',
                    args: [
                      { tag: 'PrimCall', prim: 'tl', args: [{ tag: 'VarRef', name: vDX }] },
                      { tag: 'PrimCall', prim: 'tl', args: [{ tag: 'VarRef', name: vDY }] },
                      { tag: 'VarRef', name: pB },
                    ],
                  },
                  alt: { tag: 'Bool', value: false },
                },
                alt: { tag: 'Bool', value: false },
              },
              alt: { tag: 'Bool', value: false },
            },
          },
        },
      },
    });
  }

  return { ...prog, defuns, topExprs };
}

/**
 * Bounded L2 Small-Function Inliner + `inline-frozen` (ported from tizoc/shen-jit/src/lowerer/inline.shen)
 *
 * Inlines small non-recursive defuns (size <= 18, or <= 40 for leaf-only functions)
 * up to depth 2, and beta-reduces `(thaw (freeze E))` / `((lambda X B) A)` exposed
 * by inlining (eliminating Prolog `shen.bind!`, `is`, `shen.incinfs`, `shen.newpv`
 * call & closure overhead).
 */
function inlineL2Program(prog: L2_Program): L2_Program {
  let uid = 0;
  const fresh = (base: string) => `${base}_in${uid++}`;

  const countNodes = (e: L2_Expr): { nodes: number; hasCall: boolean } => {
    switch (e.tag) {
      case 'If': {
        const a = countNodes(e.test), b = countNodes(e.conseq), c = countNodes(e.alt);
        return { nodes: 1 + a.nodes + b.nodes + c.nodes, hasCall: a.hasCall || b.hasCall || c.hasCall };
      }
      case 'Let': {
        const a = countNodes(e.init), b = countNodes(e.body);
        return { nodes: 1 + a.nodes + b.nodes, hasCall: a.hasCall || b.hasCall };
      }
      case 'Lambda': {
        const a = countNodes(e.body);
        return { nodes: 1 + a.nodes, hasCall: a.hasCall };
      }
      case 'TrapError': {
        const a = countNodes(e.body), b = countNodes(e.handler);
        return { nodes: 1 + a.nodes + b.nodes, hasCall: a.hasCall || b.hasCall };
      }
      case 'PrimCall': {
        let nodes = 1, hasCall = false;
        for (const arg of e.args) {
          const r = countNodes(arg);
          nodes += r.nodes;
          hasCall = hasCall || r.hasCall;
        }
        return { nodes, hasCall };
      }
      case 'DirectCall': {
        let nodes = 1;
        for (const arg of e.args) nodes += countNodes(arg).nodes;
        return { nodes, hasCall: true };
      }
      case 'DynCall': {
        let nodes = 1 + countNodes(e.callee).nodes;
        for (const arg of e.args) nodes += countNodes(arg).nodes;
        return { nodes, hasCall: true };
      }
      default:
        return { nodes: 1, hasCall: false };
    }
  };

  const callsFn = (e: L2_Expr, target: string): boolean => {
    switch (e.tag) {
      case 'If': return callsFn(e.test, target) || callsFn(e.conseq, target) || callsFn(e.alt, target);
      case 'Let': return callsFn(e.init, target) || callsFn(e.body, target);
      case 'Lambda': return callsFn(e.body, target);
      case 'TrapError': return callsFn(e.body, target) || callsFn(e.handler, target);
      case 'PrimCall': return e.args.some((a) => callsFn(a, target));
      case 'DirectCall': return e.fn === target || e.args.some((a) => callsFn(a, target));
      case 'DynCall': return callsFn(e.callee, target) || e.args.some((a) => callsFn(a, target));
      default: return false;
    }
  };

  const inlinable = new Map<string, L2_Defun>();
  for (const d of prog.defuns) {
    if (d.params.length > 6) continue;
    if (callsFn(d.body, d.name)) continue;
    const { nodes, hasCall } = countNodes(d.body);
    if ((!hasCall && nodes <= 40) || nodes <= 18) {
      inlinable.set(d.name, d);
    }
  }
  if (inlinable.size === 0) return prog;

  const alphaClone = (e: L2_Expr, ren: Map<string, string>): L2_Expr => {
    switch (e.tag) {
      case 'VarRef': {
        const mapped = ren.get(e.name);
        return mapped !== undefined ? { tag: 'VarRef', name: mapped } : e;
      }
      case 'If':
        return { tag: 'If', test: alphaClone(e.test, ren), conseq: alphaClone(e.conseq, ren), alt: alphaClone(e.alt, ren) };
      case 'Let': {
        const init = alphaClone(e.init, ren);
        const nv = fresh(e.name);
        const next = new Map(ren);
        next.set(e.name, nv);
        return { tag: 'Let', name: nv, init, body: alphaClone(e.body, next) };
      }
      case 'Lambda': {
        const nv = fresh(e.param);
        const next = new Map(ren);
        next.set(e.param, nv);
        return { tag: 'Lambda', param: nv, body: alphaClone(e.body, next) };
      }
      case 'TrapError':
        return { tag: 'TrapError', body: alphaClone(e.body, ren), handler: alphaClone(e.handler, ren) };
      case 'PrimCall':
        return { tag: 'PrimCall', prim: e.prim, args: e.args.map((a) => alphaClone(a, ren)) };
      case 'DirectCall':
        return { tag: 'DirectCall', fn: e.fn, args: e.args.map((a) => alphaClone(a, ren)) };
      case 'DynCall':
        return { tag: 'DynCall', callee: alphaClone(e.callee, ren), args: e.args.map((a) => alphaClone(a, ren)) };
      default:
        return e;
    }
  };

  const countVarUses = (e: L2_Expr, name: string): number => {
    switch (e.tag) {
      case 'VarRef': return e.name === name ? 1 : 0;
      case 'If': return countVarUses(e.test, name) + countVarUses(e.conseq, name) + countVarUses(e.alt, name);
      case 'Let': return countVarUses(e.init, name) + (e.name === name ? 0 : countVarUses(e.body, name));
      case 'Lambda': return e.param === name ? 0 : countVarUses(e.body, name);
      case 'TrapError': return countVarUses(e.body, name) + countVarUses(e.handler, name);
      case 'PrimCall': case 'DirectCall': return e.args.reduce((s, a) => s + countVarUses(a, name), 0);
      case 'DynCall': return countVarUses(e.callee, name) + e.args.reduce((s, a) => s + countVarUses(a, name), 0);
      default: return 0;
    }
  };

  const substVar = (e: L2_Expr, name: string, rep: L2_Expr): L2_Expr => {
    switch (e.tag) {
      case 'VarRef': return e.name === name ? rep : e;
      case 'If': return { tag: 'If', test: substVar(e.test, name, rep), conseq: substVar(e.conseq, name, rep), alt: substVar(e.alt, name, rep) };
      case 'Let': return { tag: 'Let', name: e.name, init: substVar(e.init, name, rep), body: e.name === name ? e.body : substVar(e.body, name, rep) };
      case 'Lambda': return e.param === name ? e : { tag: 'Lambda', param: e.param, body: substVar(e.body, name, rep) };
      case 'TrapError': return { tag: 'TrapError', body: substVar(e.body, name, rep), handler: substVar(e.handler, name, rep) };
      case 'PrimCall': {
        const args = e.args.map((a) => substVar(a, name, rep));
        // (thaw (freeze E)) -> E when freeze was substituted directly
        if (e.prim === 'thaw' && args.length === 1 && args[0].tag === 'Lambda') {
          return { tag: 'Let', name: args[0].param, init: { tag: 'Nil' }, body: args[0].body };
        }
        return { tag: 'PrimCall', prim: e.prim, args };
      }
      case 'DirectCall': return { tag: 'DirectCall', fn: e.fn, args: e.args.map((a) => substVar(a, name, rep)) };
      case 'DynCall': {
        const callee = substVar(e.callee, name, rep);
        const args = e.args.map((a) => substVar(a, name, rep));
        if (callee.tag === 'Lambda' && args.length === 1) {
          return { tag: 'Let', name: callee.param, init: args[0], body: callee.body };
        }
        return { tag: 'DynCall', callee, args };
      }
      default: return e;
    }
  };

  const rewrite = (e: L2_Expr, depth: number, active: Set<string>): L2_Expr => {
    switch (e.tag) {
      case 'If':
        return { tag: 'If', test: rewrite(e.test, depth, active), conseq: rewrite(e.conseq, depth, active), alt: rewrite(e.alt, depth, active) };
      case 'Let': {
        const init = rewrite(e.init, depth, active);
        const body = rewrite(e.body, depth, active);
        // inline-frozen / let-lambda (from tizoc/shen-jit normalise.shen):
        // substitute small Lambda/freeze bindings used <= 3 times (alpha-cloning each copy)
        if (init.tag === 'Lambda') {
          const uses = countVarUses(body, e.name);
          if (uses === 1 || (uses > 1 && uses <= 3 && countNodes(init).nodes <= 25)) {
            const subAll = (node: L2_Expr): L2_Expr => {
              if (uses === 1) return substVar(node, e.name, init);
              // Alpha-clone init at each use site
              return substVar(node, e.name, alphaClone(init, new Map()));
            };
            return rewrite(subAll(body), depth, active);
          }
        }
        return { tag: 'Let', name: e.name, init, body };
      }
      case 'Lambda':
        return { tag: 'Lambda', param: e.param, body: rewrite(e.body, depth, active) };
      case 'TrapError':
        return { tag: 'TrapError', body: rewrite(e.body, depth, active), handler: rewrite(e.handler, depth, active) };
      case 'PrimCall': {
        const args = e.args.map((a) => rewrite(a, depth, active));
        if (e.prim === 'thaw' && args.length === 1 && args[0].tag === 'Lambda') {
          return { tag: 'Let', name: args[0].param, init: { tag: 'Nil' }, body: args[0].body };
        }
        // Prolog shallow deref (from tizoc/shen-jit normalise.shen):
        // (= (shen.deref X B) <atom>) -> (= (shen.lazyderef X B) <atom>)
        if (e.prim === '=' && args.length === 2) {
          const isAtomLit = (x: L2_Expr) =>
            x.tag === 'Num' || x.tag === 'Str' || x.tag === 'Bool' || x.tag === 'Nil' || x.tag === 'SymLit';
          if (args[0].tag === 'DirectCall' && args[0].fn === 'shen.deref' && isAtomLit(args[1])) {
            args[0] = { tag: 'DirectCall', fn: 'shen.lazyderef', args: args[0].args };
          } else if (args[1].tag === 'DirectCall' && args[1].fn === 'shen.deref' && isAtomLit(args[0])) {
            args[1] = { tag: 'DirectCall', fn: 'shen.lazyderef', args: args[1].args };
          }
        }
        return { tag: 'PrimCall', prim: e.prim, args };
      }
      case 'DynCall': {
        const callee = rewrite(e.callee, depth, active);
        const args = e.args.map((a) => rewrite(a, depth, active));
        if (callee.tag === 'Lambda' && args.length === 1) {
          return { tag: 'Let', name: callee.param, init: args[0], body: callee.body };
        }
        return { tag: 'DynCall', callee, args };
      }
      case 'DirectCall': {
        const args = e.args.map((a) => rewrite(a, depth, active));
        const target = inlinable.get(e.fn);
        if (target && depth < 2 && !active.has(e.fn) && args.length === target.params.length) {
          const ren = new Map<string, string>();
          const freshParams = target.params.map((p) => {
            const np = fresh(p);
            ren.set(p, np);
            return np;
          });
          let body = alphaClone(target.body, ren);
          const nextActive = new Set(active);
          nextActive.add(e.fn);
          body = rewrite(body, depth + 1, nextActive);
          for (let i = freshParams.length - 1; i >= 0; i--) {
            if (args[i].tag === 'Lambda' && countVarUses(body, freshParams[i]) === 1) {
              body = substVar(body, freshParams[i], args[i]);
            } else {
              body = { tag: 'Let', name: freshParams[i], init: args[i], body };
            }
          }
          return body;
        }
        return { tag: 'DirectCall', fn: e.fn, args };
      }
      default:
        return e;
    }
  };

  return {
    ...prog,
    defuns: prog.defuns.map((d) => ({
      ...d,
      body: rewrite(d.body, 0, new Set([d.name])),
    })),
    topExprs: prog.topExprs.map((e) => rewrite(e, 0, new Set())),
  };
}

export function makePass3ClosureConvert(optLevel: CompileOptLevel): Nanopass<L2_Program, L3_Program> {
  return {
    id: 'closure-convert',
    index: 3,
    name: 'Closure Conversion & Lambda Lifting',
    summary:
      optLevel === 'O2'
        ? 'Flattens lambda captures into WasmGC $Env arrays and keeps trap-error inline (zero thunk/handler closures) for native Wasm 3.0 try_table.'
        : 'Flattens captured environments into WasmGC $Env arrays and hoists all lambdas and trap-error thunks to top-level functions.',
    sourceLang: 'L2: KL-Alpha',
    targetLang: L3_SPEC,
    transform(rawProg) {
      const prog = optLevel === 'O2' ? inlineL2Program(normalizePrologL2(rawProg)) : rawProg;
      const lifted: L3_Function[] = [];
      let lamCounter = 0;

      function convert(e: L2_Expr, envMap: Map<string, number>): L3_Expr {
        const lookupVar = (name: string): L3_Expr => {
          const idx = envMap.get(name);
          if (idx !== undefined) {
            return { tag: 'EnvRef', index: idx, origName: name };
          }
          return { tag: 'VarRef', name };
        };

        switch (e.tag) {
          case 'Num': return { tag: 'Num', value: e.value };
          case 'Str': return { tag: 'Str', value: e.value };
          case 'Bool': return { tag: 'Bool', value: e.value };
          case 'Nil': return { tag: 'Nil' };
          case 'SymLit': return { tag: 'SymLit', name: e.name };
          case 'VarRef': return lookupVar(e.name);
          case 'FnRef': return { tag: 'SymLit', name: e.name };
          case 'If':
            return {
              tag: 'If',
              test: convert(e.test, envMap),
              conseq: convert(e.conseq, envMap),
              alt: convert(e.alt, envMap),
            };
          case 'Let':
            return {
              tag: 'Let',
              name: e.name,
              init: convert(e.init, envMap),
              body: convert(e.body, envMap),
            };
          case 'Lambda': {
            const fvs = new Set<string>();
            freeVarsL2(e.body, new Set([e.param]), fvs);
            const fvList = Array.from(fvs);
            const childEnvMap = new Map<string, number>();
            fvList.forEach((v, i) => childEnvMap.set(v, i));

            const fnId = `$lam_${++lamCounter}`;
            const body = convert(e.body, childEnvMap);
            lifted.push({
              tag: 'Fn',
              name: fnId,
              kind: 'lambda',
              hasEnv: true,
              params: [e.param],
              body,
            });
            return {
              tag: 'MakeClosure',
              fnId,
              captures: fvList.map(lookupVar),
            };
          }
          case 'TrapError': {
            if (optLevel === 'O2') {
              // Native Wasm 3.0 try_table! Keep body inline — ZERO thunk allocation & ZERO JS call!
              const body = convert(e.body, envMap);
              if (e.handler.tag === 'Lambda') {
                // Inline the handler lambda directly as catch(errVar) -> handlerBody (ZERO handler closure!)
                return {
                  tag: 'TryInline',
                  body,
                  errVar: e.handler.param,
                  handlerBody: convert(e.handler.body, envMap),
                };
              }
              return {
                tag: 'TryInline',
                body,
                errVar: null,
                handlerExpr: convert(e.handler, envMap),
              };
            }
            // O0 baseline: lift protected body into thunk closure across JS host.trap_call
            const fvs = new Set<string>();
            freeVarsL2(e.body, new Set(), fvs);
            const fvList = Array.from(fvs);
            const childEnvMap = new Map<string, number>();
            fvList.forEach((v, i) => childEnvMap.set(v, i));

            const thunkId = `$try_${++lamCounter}`;
            const thunkBody = convert(e.body, childEnvMap);
            lifted.push({
              tag: 'Fn',
              name: thunkId,
              kind: 'thunk',
              hasEnv: true,
              params: ['_ignored'],
              body: thunkBody,
            });
            const thunkClos: L3_Expr = {
              tag: 'MakeClosure',
              fnId: thunkId,
              captures: fvList.map(lookupVar),
            };
            return {
              tag: 'TrapCall',
              thunk: thunkClos,
              handler: convert(e.handler, envMap),
            };
          }
          case 'PrimCall':
            return { tag: 'PrimCall', prim: e.prim, args: e.args.map((a) => convert(a, envMap)) };
          case 'DirectCall':
            return { tag: 'DirectCall', fn: e.fn, args: e.args.map((a) => convert(a, envMap)) };
          case 'DynCall': {
            let acc = convert(e.callee, envMap);
            if (e.args.length === 0) {
              return { tag: 'ClosureCall', callee: acc, arg: { tag: 'Nil' } };
            }
            for (const a of e.args) {
              acc = { tag: 'ClosureCall', callee: acc, arg: convert(a, envMap) };
            }
            return acc;
          }
        }
      }

      const defunFns: L3_Function[] = prog.defuns.map((d) => ({
        tag: 'Fn',
        name: d.name,
        kind: 'defun',
        hasEnv: false,
        params: [...d.params],
        body: convert(d.body, new Map()),
      }));

      let entryBody: L3_Expr = { tag: 'Nil' };
      if (prog.topExprs.length > 0) {
        entryBody = convert(prog.topExprs[prog.topExprs.length - 1], new Map());
        for (let i = prog.topExprs.length - 2; i >= 0; i--) {
          entryBody = {
            tag: 'Let',
            name: `_top_${i}`,
            init: convert(prog.topExprs[i], new Map()),
            body: entryBody,
          };
        }
      }

      const entryFn: L3_Function = {
        tag: 'Fn',
        name: '$main',
        kind: 'entry',
        hasEnv: false,
        params: [],
        body: entryBody,
      };

      return {
        lang: 'L3: KL-Closed',
        functions: [...defunFns, ...lifted, entryFn],
        externalFns: { ...prog.externalFns },
      };
    },
    prettyPrint: ppL3Program,
    measure(p) {
      let nodes = 0, closures = 0;
      const walk = (e: L3_Expr) => {
        nodes++;
        if (e.tag === 'MakeClosure') { closures++; e.captures.forEach(walk); }
        else if (e.tag === 'If') { walk(e.test); walk(e.conseq); walk(e.alt); }
        else if (e.tag === 'Let') { walk(e.init); walk(e.body); }
        else if (e.tag === 'TrapCall') { walk(e.thunk); walk(e.handler); }
        else if (e.tag === 'TryInline') {
          walk(e.body);
          if (e.handlerBody) walk(e.handlerBody);
          if (e.handlerExpr) walk(e.handlerExpr);
        }
        else if (e.tag === 'PrimCall' || e.tag === 'DirectCall') { e.args.forEach(walk); }
        else if (e.tag === 'ClosureCall') { walk(e.callee); walk(e.arg); }
      };
      p.functions.forEach((f) => { nodes++; walk(f.body); });
      return { nodeCount: nodes, fnCount: p.functions.length, tailCalls: 0, closures, eqFastOps: 0 };
    },
  };
}

export const pass3ClosureConvert = makePass3ClosureConvert('O2');

// ============================================================================
// PASS 4: mark-tail-positions (L3: KL-Closed -> L4: KL-Tail)
// ============================================================================

const L4_SPEC: LanguageSpec<L4_Program> = {
  id: 'L4',
  name: 'KL-Tail',
  summary: 'Annotates every DirectCall and ClosureCall in tail position for native Wasm return_call / return_call_ref emission.',
  grammar: [
    'Expr ::= ... | (tail-call:fn Expr*) | (call:fn Expr*)',
    '       | (tail-apply1 Expr Expr) | (apply1 Expr Expr)',
  ],
  removedForms: [],
  addedForms: ['tail-call (return_call)', 'tail-apply1 (return_call_ref)'],
  verify(ir) {
    const check = (e: L4_Expr, allowTail: boolean) => {
      if ((e.tag === 'DirectCall' || e.tag === 'ClosureCall') && e.tail && !allowTail) {
        throw new Error(`L4 invariant violated: tail call in non-tail position`);
      }
      if (e.tag === 'If') {
        check(e.test, false);
        check(e.conseq, allowTail);
        check(e.alt, allowTail);
      } else if (e.tag === 'Let') {
        check(e.init, false);
        check(e.body, allowTail);
      } else if (e.tag === 'MakeClosure') {
        e.captures.forEach((c) => check(c, false));
      } else if (e.tag === 'TrapCall') {
        check(e.thunk, false);
        check(e.handler, false);
      } else if (e.tag === 'TryInline') {
        // Inside try_table body, calls must NOT be tail calls so exceptions are caught
        check(e.body, false);
        if (e.handlerBody) check(e.handlerBody, allowTail);
        if (e.handlerExpr) check(e.handlerExpr, false);
      } else if (e.tag === 'PrimCall' || e.tag === 'DirectCall') {
        e.args.forEach((a) => check(a, false));
      } else if (e.tag === 'ClosureCall') {
        check(e.callee, false);
        check(e.arg, false);
      }
    };
    ir.functions.forEach((f) => check(f.body, true));
  },
};

export const pass4MarkTails: Nanopass<L3_Program, L4_Program> = {
  id: 'mark-tails',
  index: 4,
  name: 'Tail-Position Analysis',
  summary: 'Identifies direct and closure calls in tail position (respecting try_table handler boundaries) for native return_call / return_call_ref.',
  sourceLang: 'L3: KL-Closed',
  targetLang: L4_SPEC,
  transform(prog) {
    const definedFns = new Set(prog.functions.map((f) => f.name));

    function mark(e: L3_Expr, inTail: boolean): L4_Expr {
      switch (e.tag) {
        case 'Num': return { tag: 'Num', value: e.value };
        case 'Str': return { tag: 'Str', value: e.value };
        case 'Bool': return { tag: 'Bool', value: e.value };
        case 'Nil': return { tag: 'Nil' };
        case 'SymLit': return { tag: 'SymLit', name: e.name };
        case 'VarRef': return { tag: 'VarRef', name: e.name };
        case 'EnvRef': return { tag: 'EnvRef', index: e.index, origName: e.origName };
        case 'MakeClosure':
          return { tag: 'MakeClosure', fnId: e.fnId, captures: e.captures.map((c) => mark(c, false)) };
        case 'If':
          return {
            tag: 'If',
            test: mark(e.test, false),
            conseq: mark(e.conseq, inTail),
            alt: mark(e.alt, inTail),
          };
        case 'Let':
          return {
            tag: 'Let',
            name: e.name,
            init: mark(e.init, false),
            body: mark(e.body, inTail),
          };
        case 'TrapCall':
          return {
            tag: 'TrapCall',
            thunk: mark(e.thunk, false),
            handler: mark(e.handler, false),
          };
        case 'TryInline':
          return {
            tag: 'TryInline',
            body: mark(e.body, false), // MUST remain inside try_table frame
            errVar: e.errVar,
            handlerBody: e.handlerBody ? mark(e.handlerBody, inTail) : undefined,
            handlerExpr: e.handlerExpr ? mark(e.handlerExpr, false) : undefined,
          };
        case 'PrimCall':
          return { tag: 'PrimCall', prim: e.prim, args: e.args.map((a) => mark(a, false)) };
        case 'DirectCall':
          return {
            tag: 'DirectCall',
            fn: e.fn,
            args: e.args.map((a) => mark(a, false)),
            tail: inTail && (definedFns.has(e.fn) || e.fn in prog.externalFns),
          };
        case 'ClosureCall':
          return {
            tag: 'ClosureCall',
            callee: mark(e.callee, false),
            arg: mark(e.arg, false),
            tail: inTail,
          };
      }
    }

    const functions: L4_Function[] = prog.functions.map((f) => ({
      ...f,
      body: mark(f.body, true),
    }));

    return {
      lang: 'L4: KL-Tail',
      functions,
      externalFns: { ...prog.externalFns },
    };
  },
  prettyPrint: ppL4Program,
  measure(p) {
    let nodes = 0, tailCalls = 0, closures = 0;
    const walk = (e: L4_Expr) => {
      nodes++;
      if (e.tag === 'MakeClosure') { closures++; e.captures.forEach(walk); }
      else if (e.tag === 'If') { walk(e.test); walk(e.conseq); walk(e.alt); }
      else if (e.tag === 'Let') { walk(e.init); walk(e.body); }
      else if (e.tag === 'TrapCall') { walk(e.thunk); walk(e.handler); }
      else if (e.tag === 'TryInline') {
        walk(e.body);
        if (e.handlerBody) walk(e.handlerBody);
        if (e.handlerExpr) walk(e.handlerExpr);
      }
      else if (e.tag === 'PrimCall') { e.args.forEach(walk); }
      else if (e.tag === 'DirectCall') { if (e.tail) tailCalls++; e.args.forEach(walk); }
      else if (e.tag === 'ClosureCall') { if (e.tail) tailCalls++; walk(e.callee); walk(e.arg); }
    };
    p.functions.forEach((f) => { nodes++; walk(f.body); });
    return { nodeCount: nodes, fnCount: p.functions.length, tailCalls, closures, eqFastOps: 0 };
  },
};

// ============================================================================
// PASS 5: anf-normalize (L4: KL-Tail -> L5: KL-ANF)
// ============================================================================

const L5_SPEC: LanguageSpec<L5_Program> = {
  id: 'L5',
  name: 'KL-ANF',
  summary: 'Administrative Normal Form: hoists every compound sub-expression into explicit left-to-right let-bindings so all call/branch operands are atomic.',
  grammar: [
    'Atom  ::= Num | Str | Bool | Nil | SymLit | VarRef | (env-ref idx)',
    'CExpr ::= Atom | (prim:op Atom*) | (call:fn Atom*) | (tail-call:fn Atom*)',
    '        | (apply1 Atom Atom) | (tail-apply1 Atom Atom)',
    '        | (make-closure FnId [Atom*]) | (try-table AExpr (catch Var AExpr))',
    '        | (if Atom AExpr AExpr)',
    'AExpr ::= CExpr | (let Var CExpr AExpr)',
  ],
  removedForms: ['Nested compound operands'],
  addedForms: ['Strict Atom / CExpr / AExpr stratification'],
  verify(ir) {
    const atomTags = new Set(['Num', 'Str', 'Bool', 'Nil', 'SymLit', 'VarRef', 'EnvRef']);
    const checkAtom = (a: L5_Atom) => {
      if (!atomTags.has(a.tag)) {
        throw new Error(`L5 invariant violated: non-atomic operand ${a.tag}`);
      }
    };
    const checkC = (c: L5_CExpr) => {
      switch (c.tag) {
        case 'Atom': checkAtom(c.atom); break;
        case 'MakeClosure': c.captures.forEach(checkAtom); break;
        case 'TrapCall': checkAtom(c.thunk); checkAtom(c.handler); break;
        case 'TryInline':
          checkA(c.body);
          if (c.handlerBody) checkA(c.handlerBody);
          if (c.handlerExpr) checkAtom(c.handlerExpr);
          break;
        case 'PrimCall': case 'DirectCall': c.args.forEach(checkAtom); break;
        case 'ClosureCall': checkAtom(c.callee); checkAtom(c.arg); break;
        case 'If': checkAtom(c.test); checkA(c.conseq); checkA(c.alt); break;
      }
    };
    const checkA = (a: L5_AExpr) => {
      if (a.tag === 'Halt') checkC(a.expr);
      else { checkC(a.init); checkA(a.body); }
    };
    ir.functions.forEach((f) => checkA(f.body));
  },
};

export const pass5AnfNormalize: Nanopass<L4_Program, L5_Program> = {
  id: 'anf-normalize',
  index: 5,
  name: 'ANF Normalization',
  summary: 'Normalizes nested expressions into strict Administrative Normal Form (Atom/CExpr/AExpr) preserving KLambda left-to-right evaluation order.',
  sourceLang: 'L4: KL-Tail',
  targetLang: L5_SPEC,
  transform(prog) {
    let tmp = 0;
    const fresh = () => `$t${++tmp}`;

    function isAtom(e: L4_Expr): e is L5_Atom {
      return (
        e.tag === 'Num' ||
        e.tag === 'Str' ||
        e.tag === 'Bool' ||
        e.tag === 'Nil' ||
        e.tag === 'SymLit' ||
        e.tag === 'VarRef' ||
        e.tag === 'EnvRef'
      );
    }

    function normList(exprs: L4_Expr[], k: (atoms: L5_Atom[]) => L5_AExpr): L5_AExpr {
      const acc: L5_Atom[] = [];
      function step(i: number): L5_AExpr {
        if (i >= exprs.length) return k(acc);
        return normAtom(exprs[i], (a) => {
          acc.push(a);
          return step(i + 1);
        });
      }
      return step(0);
    }

    function normAtom(e: L4_Expr, k: (a: L5_Atom) => L5_AExpr): L5_AExpr {
      if (isAtom(e)) return k(e);
      return normExpr(e, (c) => {
        if (c.tag === 'Atom') return k(c.atom);
        const name = fresh();
        return { tag: 'Let', name, init: c, body: k({ tag: 'VarRef', name }) };
      });
    }

    function normExpr(e: L4_Expr, k: (c: L5_CExpr) => L5_AExpr): L5_AExpr {
      if (isAtom(e)) {
        return k({ tag: 'Atom', atom: e });
      }
      switch (e.tag) {
        case 'Let':
          return normExpr(e.init, (initC) => ({
            tag: 'Let',
            name: e.name,
            init: initC,
            body: normExpr(e.body, k),
          }));
        case 'If':
          return normAtom(e.test, (testAtom) => {
            const conseq = normExpr(e.conseq, (c) => ({ tag: 'Halt', expr: c }));
            const alt = normExpr(e.alt, (c) => ({ tag: 'Halt', expr: c }));
            return k({ tag: 'If', test: testAtom, conseq, alt });
          });
        case 'MakeClosure':
          return normList(e.captures, (atoms) =>
            k({ tag: 'MakeClosure', fnId: e.fnId, captures: atoms })
          );
        case 'TrapCall':
          return normAtom(e.thunk, (thunk) =>
            normAtom(e.handler, (handler) => k({ tag: 'TrapCall', thunk, handler }))
          );
        case 'TryInline': {
          const bodyA = normExpr(e.body, (c) => ({ tag: 'Halt', expr: c }));
          if (e.errVar !== null && e.handlerBody) {
            const handlerA = normExpr(e.handlerBody, (c) => ({ tag: 'Halt', expr: c }));
            return k({ tag: 'TryInline', body: bodyA, errVar: e.errVar, handlerBody: handlerA });
          }
          if (e.handlerExpr) {
            return normAtom(e.handlerExpr, (hAtom) =>
              k({ tag: 'TryInline', body: bodyA, errVar: null, handlerExpr: hAtom })
            );
          }
          return k({ tag: 'TryInline', body: bodyA, errVar: null });
        }
        case 'PrimCall':
          return normList(e.args, (atoms) => k({ tag: 'PrimCall', prim: e.prim, args: atoms }));
        case 'DirectCall':
          return normList(e.args, (atoms) =>
            k({ tag: 'DirectCall', fn: e.fn, args: atoms, tail: e.tail })
          );
        case 'ClosureCall':
          return normAtom(e.callee, (callee) =>
            normAtom(e.arg, (arg) => k({ tag: 'ClosureCall', callee, arg, tail: e.tail }))
          );
      }
    }

    const functions: L5_Function[] = prog.functions.map((f) => ({
      ...f,
      body: normExpr(f.body, (c) => ({ tag: 'Halt', expr: c })),
    }));

    return {
      lang: 'L5: KL-ANF',
      functions,
      externalFns: { ...prog.externalFns },
    };
  },
  prettyPrint: ppL5Program,
  measure(p) {
    let nodes = 0, tailCalls = 0, closures = 0;
    const walkC = (c: L5_CExpr) => {
      nodes++;
      if (c.tag === 'MakeClosure') closures++;
      else if (c.tag === 'DirectCall' && c.tail) tailCalls++;
      else if (c.tag === 'ClosureCall' && c.tail) tailCalls++;
      else if (c.tag === 'If') { walkA(c.conseq); walkA(c.alt); }
      else if (c.tag === 'TryInline') { walkA(c.body); if (c.handlerBody) walkA(c.handlerBody); }
    };
    const walkA = (a: L5_AExpr) => {
      nodes++;
      if (a.tag === 'Halt') walkC(a.expr);
      else { walkC(a.init); walkA(a.body); }
    };
    p.functions.forEach((f) => { nodes++; walkA(f.body); });
    return { nodeCount: nodes, fnCount: p.functions.length, tailCalls, closures, eqFastOps: 0 };
  },
};

// ============================================================================
// PASS 6: optimize-peephole (L5: KL-ANF -> L6: KL-Opt)
// ============================================================================

const FUSABLE_BOOL_PRIMS = new Set([
  '<', '>', '<=', '>=', '=', 'cons?', 'absvector?', 'string?', 'symbol?', 'number?', 'empty?', 'not', 'integer?',
]);

const L6_SPEC: LanguageSpec<L6_Program> = {
  id: 'L6',
  name: 'KL-Opt',
  summary: 'Fuses boolean tests into unboxed i32 if-branches, specializes ref.eq, folds constants, and identifies unboxed i32 worker functions.',
  grammar: [
    'Test  ::= Atom | (ref.eq:i32 Atom Atom) | (prim:i32:cmp|pred Atom*)',
    'CExpr ::= ... | (if Test AExpr AExpr) | (ref.eq[nil|bool|sym|i31] Atom Atom)',
    '        | (try-table AExpr (catch Var AExpr)) | (return_call:fn Atom*)',
  ],
  removedForms: ['Boxed bool temps in if-tests', 'Dead pure lets', 'Constant prim calls'],
  addedForms: ['Unboxed IfTest (i32)', 'EqFast (ref.eq)', 'Sound i32 Worker Specs'],
  verify(ir) {
    const checkC = (c: L6_CExpr) => {
      if (c.tag === 'If') { checkA(c.conseq); checkA(c.alt); }
      else if (c.tag === 'TryInline') { checkA(c.body); if (c.handlerBody) checkA(c.handlerBody); }
    };
    const checkA = (a: L6_AExpr) => {
      if (a.tag === 'Halt') checkC(a.expr);
      else { checkC(a.init); checkA(a.body); }
    };
    ir.functions.forEach((f) => checkA(f.body));
  },
};

function isSmallInt(v: number): boolean {
  return Number.isInteger(v) && v >= -1073741824 && v <= 1073741823;
}

function atomEqKind(a: L6_Atom): 'nil' | 'bool' | 'sym' | 'i31' | null {
  if (a.tag === 'Nil') return 'nil';
  if (a.tag === 'Bool') return 'bool';
  if (a.tag === 'SymLit') return 'sym';
  if (a.tag === 'Num' && isSmallInt(a.value) && a.value !== 0) return 'i31';
  return null;
}

function isPureCExpr(c: L6_CExpr): boolean {
  if (c.tag === 'Atom' || c.tag === 'EqFast' || c.tag === 'MakeClosure') return true;
  if (c.tag === 'PrimCall') return Boolean(KL_PRIMITIVES[c.prim]?.pure);
  return false;
}

function usesVarInTest(t: L6_Test, name: string): boolean {
  const inAtom = (at: L6_Atom) => at.tag === 'VarRef' && at.name === name;
  if (t.kind === 'Atom') return inAtom(t.atom);
  if (t.kind === 'EqFast') return inAtom(t.left) || inAtom(t.right);
  return t.args.some(inAtom);
}

export function usesVarInAExpr(a: L6_AExpr, name: string): boolean {
  const inAtom = (at: L6_Atom) => at.tag === 'VarRef' && at.name === name;
  const inC = (c: L6_CExpr): boolean => {
    switch (c.tag) {
      case 'Atom': return inAtom(c.atom);
      case 'MakeClosure': return c.captures.some(inAtom);
      case 'TrapCall': return inAtom(c.thunk) || inAtom(c.handler);
      case 'TryInline':
        return (
          usesVarInAExpr(c.body, name) ||
          (c.handlerBody !== undefined && c.errVar !== name && usesVarInAExpr(c.handlerBody, name)) ||
          (c.handlerExpr !== undefined && inAtom(c.handlerExpr))
        );
      case 'EqFast': return inAtom(c.left) || inAtom(c.right);
      case 'PrimCall': case 'DirectCall': return c.args.some(inAtom);
      case 'ClosureCall': return inAtom(c.callee) || inAtom(c.arg);
      case 'If': return usesVarInTest(c.test, name) || usesVarInAExpr(c.conseq, name) || usesVarInAExpr(c.alt, name);
    }
  };
  if (a.tag === 'Halt') return inC(a.expr);
  return inC(a.init) || (a.name !== name && usesVarInAExpr(a.body, name));
}

// ============================================================================
// Sound Unboxed i32 Worker Eligibility Analysis (Fixed-Point over Defuns)
// ============================================================================

function analyzeI32Workers(functions: L6_Function[]): Record<string, I32WorkerSpec> {
  const defuns = functions.filter((f) => f.kind === 'defun' && !f.hasEnv && f.params.length > 0);
  const fnMap = new Map<string, L6_Function>();
  for (const f of defuns) fnMap.set(f.name, f);

  // 3-state lattice ('unknown' -> 'i32' | 'eqref') so mutually-recursive
  // eqref-returning functions (e.g. even? / odd?) converge cleanly without premature rejection.
  const candidates = new Map<string, 'unknown' | 'i32' | 'eqref'>();
  for (const f of defuns) candidates.set(f.name, 'unknown');

  const INT_OPS = new Set(['+', '-']);
  const INT_CMPS = new Set(['<', '>', '<=', '>=', '=']);

  let changed = true;
  while (changed) {
    changed = false;
    for (const [fnName, currentRet] of Array.from(candidates.entries())) {
      const f = fnMap.get(fnName)!;
      const i32Vars = new Set<string>(f.params);
      let ok = true;
      let sawEqrefReturn = false;
      let sawI32Return = false;
      let sawSelfOrPeerCall = false;

      const isI32Atom = (a: L6_Atom): boolean =>
        (a.tag === 'Num' && isSmallInt(a.value)) || (a.tag === 'VarRef' && i32Vars.has(a.name));

      const isBoxableReturnAtom = (a: L6_Atom): boolean =>
        a.tag === 'Bool' || a.tag === 'Nil' || a.tag === 'SymLit';

      const checkTest = (t: L6_Test): boolean => {
        if (t.kind === 'EqFast') {
          return isI32Atom(t.left) && isI32Atom(t.right);
        }
        if (t.kind === 'PrimTest') {
          return INT_CMPS.has(t.prim) && t.args.length === 2 && isI32Atom(t.args[0]) && isI32Atom(t.args[1]);
        }
        return false;
      };

      // Check a nested expression that MUST produce an i32 (e.g. inside TryInline body/handler)
      const checkPureI32A = (a: L6_AExpr): boolean => {
        if (a.tag === 'Let') {
          const c = a.init;
          if (c.tag === 'PrimCall' && INT_OPS.has(c.prim) && c.args.length === 2 && isI32Atom(c.args[0]) && isI32Atom(c.args[1])) {
            i32Vars.add(a.name);
            return checkPureI32A(a.body);
          }
          if (c.tag === 'Atom' && isI32Atom(c.atom)) {
            i32Vars.add(a.name);
            return checkPureI32A(a.body);
          }
          if (c.tag === 'DirectCall' && candidates.has(c.fn) && c.args.every(isI32Atom) && candidates.get(c.fn) !== 'eqref') {
            sawSelfOrPeerCall = true;
            i32Vars.add(a.name);
            return checkPureI32A(a.body);
          }
          return false;
        }
        const c = a.expr;
        if (c.tag === 'Atom') return isI32Atom(c.atom);
        if (c.tag === 'PrimCall' && INT_OPS.has(c.prim) && c.args.length === 2 && isI32Atom(c.args[0]) && isI32Atom(c.args[1])) {
          return true;
        }
        if (c.tag === 'DirectCall' && candidates.has(c.fn) && c.args.every(isI32Atom) && candidates.get(c.fn) !== 'eqref') {
          sawSelfOrPeerCall = true;
          return true;
        }
        if (c.tag === 'If') {
          return checkTest(c.test) && checkPureI32A(c.conseq) && checkPureI32A(c.alt);
        }
        if (c.tag === 'TryInline' && c.errVar !== null && c.handlerBody) {
          return checkPureI32A(c.body) && checkPureI32A(c.handlerBody);
        }
        return false;
      };

      const checkA = (a: L6_AExpr, inReturnPos: boolean): void => {
        if (!ok) return;
        if (a.tag === 'Let') {
          const c = a.init;
          if (c.tag === 'PrimCall' && INT_OPS.has(c.prim) && c.args.length === 2 && isI32Atom(c.args[0]) && isI32Atom(c.args[1])) {
            i32Vars.add(a.name);
            checkA(a.body, inReturnPos);
            return;
          }
          if (c.tag === 'DirectCall' && candidates.has(c.fn) && c.args.every(isI32Atom)) {
            sawSelfOrPeerCall = true;
            if (candidates.get(c.fn) !== 'eqref') {
              i32Vars.add(a.name);
              checkA(a.body, inReturnPos);
              return;
            }
          }
          if (c.tag === 'Atom' && isI32Atom(c.atom)) {
            i32Vars.add(a.name);
            checkA(a.body, inReturnPos);
            return;
          }
          if (c.tag === 'TryInline' && c.errVar !== null && c.handlerBody) {
            if (checkPureI32A(c.body) && checkPureI32A(c.handlerBody)) {
              i32Vars.add(a.name);
              checkA(a.body, inReturnPos);
              return;
            }
          }
          ok = false;
          return;
        }
        // Halt
        const c = a.expr;
        if (c.tag === 'If') {
          if (!checkTest(c.test)) { ok = false; return; }
          checkA(c.conseq, inReturnPos);
          checkA(c.alt, inReturnPos);
          return;
        }
        if (c.tag === 'Atom') {
          if (isI32Atom(c.atom)) { sawI32Return = true; return; }
          if (isBoxableReturnAtom(c.atom)) { sawEqrefReturn = true; return; }
          ok = false;
          return;
        }
        if (c.tag === 'PrimCall' && INT_OPS.has(c.prim) && c.args.length === 2 && isI32Atom(c.args[0]) && isI32Atom(c.args[1])) {
          sawI32Return = true;
          return;
        }
        if (c.tag === 'TryInline' && c.errVar !== null && c.handlerBody) {
          if (checkPureI32A(c.body) && checkPureI32A(c.handlerBody)) {
            sawI32Return = true;
            return;
          }
          ok = false;
          return;
        }
        if (c.tag === 'DirectCall' && candidates.has(c.fn) && c.args.every(isI32Atom)) {
          sawSelfOrPeerCall = true;
          const peerRet = candidates.get(c.fn)!;
          if (peerRet === 'i32') sawI32Return = true;
          else if (peerRet === 'eqref') sawEqrefReturn = true;
          return;
        }
        ok = false;
      };

      checkA(f.body, true);

      // Only specialize recursive / mutually-recursive numeric functions (where unboxing pays off hugely!)
      if (!ok || !sawSelfOrPeerCall || (sawI32Return && sawEqrefReturn)) {
        candidates.delete(fnName);
        changed = true;
      } else {
        const inferredRet: 'unknown' | 'i32' | 'eqref' = sawEqrefReturn
          ? 'eqref'
          : sawI32Return
            ? 'i32'
            : 'unknown';
        if (inferredRet !== currentRet) {
          candidates.set(fnName, inferredRet);
          changed = true;
        }
      }
    }
  }

  const workers: Record<string, I32WorkerSpec> = {};
  for (const [fnName, returnKind] of candidates.entries()) {
    if (returnKind === 'unknown') continue;
    const f = fnMap.get(fnName)!;
    workers[fnName] = { fnName, paramNames: [...f.params], returnKind };
  }
  return workers;
}

export function makePass6PeepholeOpt(optLevel: CompileOptLevel): Nanopass<L5_Program, L6_Program> {
  return {
    id: 'peephole-opt',
    index: 6,
    name: 'Peephole Optimization & Branch Fusion',
    summary:
      optLevel === 'O2'
        ? 'Fuses boolean tests into unboxed i32 branches, specializes ref.eq, folds constants, and identifies sound unboxed i32 worker functions.'
        : 'Baseline O0 mode: specializes static ref.eq and folds constant arithmetic without branch fusion or i32 worker unboxing.',
    sourceLang: 'L5: KL-ANF',
    targetLang: L6_SPEC,
    transform(prog) {
      let constFolded = 0;
      let eqSpecialized = 0;
      let branchesFused = 0;
      let inlineTryTables = 0;
      let deadLetsEliminated = 0;

      function optC(c: L5_CExpr): L6_CExpr {
        switch (c.tag) {
          case 'Atom':
          case 'MakeClosure':
          case 'TrapCall':
          case 'DirectCall':
          case 'ClosureCall':
            return c;
          case 'TryInline':
            inlineTryTables++;
            return {
              tag: 'TryInline',
              body: optA(c.body),
              errVar: c.errVar,
              handlerBody: c.handlerBody ? optA(c.handlerBody) : undefined,
              handlerExpr: c.handlerExpr,
            };
          case 'If':
            if (c.test.tag === 'Bool') {
              const chosen = c.test.value ? c.conseq : c.alt;
              if (chosen.tag === 'Halt') {
                constFolded++;
                return optC(chosen.expr);
              }
            }
            return {
              tag: 'If',
              test: { kind: 'Atom', atom: c.test },
              conseq: optA(c.conseq),
              alt: optA(c.alt),
            };
          case 'PrimCall': {
            if (c.args.length === 2 && c.args[0].tag === 'Num' && c.args[1].tag === 'Num') {
              const x = c.args[0].value;
              const y = c.args[1].value;
              if (c.prim === '+') { constFolded++; return { tag: 'Atom', atom: { tag: 'Num', value: x + y } }; }
              if (c.prim === '-') { constFolded++; return { tag: 'Atom', atom: { tag: 'Num', value: x - y } }; }
              if (c.prim === '*') { constFolded++; return { tag: 'Atom', atom: { tag: 'Num', value: x * y } }; }
              if (c.prim === '/' && y !== 0) { constFolded++; return { tag: 'Atom', atom: { tag: 'Num', value: x / y } }; }
              if (c.prim === '<') { constFolded++; return { tag: 'Atom', atom: { tag: 'Bool', value: x < y } }; }
              if (c.prim === '>') { constFolded++; return { tag: 'Atom', atom: { tag: 'Bool', value: x > y } }; }
              if (c.prim === '<=') { constFolded++; return { tag: 'Atom', atom: { tag: 'Bool', value: x <= y } }; }
              if (c.prim === '>=') { constFolded++; return { tag: 'Atom', atom: { tag: 'Bool', value: x >= y } }; }
              if (c.prim === '=') { constFolded++; return { tag: 'Atom', atom: { tag: 'Bool', value: x === y } }; }
            }
            if (c.prim === '=' && c.args.length === 2) {
              const k0 = atomEqKind(c.args[0]);
              const k1 = atomEqKind(c.args[1]);
              const reason = k0 ?? k1;
              if (reason) {
                eqSpecialized++;
                return { tag: 'EqFast', left: c.args[0], right: c.args[1], reason };
              }
            }
            if (c.prim === 'empty?' && c.args.length === 1) {
              eqSpecialized++;
              return { tag: 'EqFast', left: c.args[0], right: { tag: 'Nil' }, reason: 'nil' };
            }
            return c;
          }
        }
      }

      function optimizeLet(name: string, init: L6_CExpr, body: L6_AExpr): L6_AExpr {
        // O2 Optimization: Fuse unboxed boolean test directly into If!
        // Pattern: (let t <EqFast | BoolPrimCall> (Halt (If (Atom t) conseq alt)))
        //   where t is NOT used inside conseq or alt!
        if (
          optLevel === 'O2' &&
          body.tag === 'Halt' &&
          body.expr.tag === 'If' &&
          body.expr.test.kind === 'Atom' &&
          body.expr.test.atom.tag === 'VarRef' &&
          body.expr.test.atom.name === name &&
          !usesVarInAExpr(body.expr.conseq, name) &&
          !usesVarInAExpr(body.expr.alt, name)
        ) {
          if (init.tag === 'EqFast') {
            branchesFused++;
            return {
              tag: 'Halt',
              expr: {
                tag: 'If',
                test: { kind: 'EqFast', left: init.left, right: init.right, reason: init.reason },
                conseq: body.expr.conseq,
                alt: body.expr.alt,
              },
            };
          }
          if (init.tag === 'PrimCall' && FUSABLE_BOOL_PRIMS.has(init.prim)) {
            branchesFused++;
            return {
              tag: 'Halt',
              expr: {
                tag: 'If',
                test: { kind: 'PrimTest', prim: init.prim, args: init.args },
                conseq: body.expr.conseq,
                alt: body.expr.alt,
              },
            };
          }
        }

        // Dead pure let elimination
        if (isPureCExpr(init) && !usesVarInAExpr(body, name)) {
          deadLetsEliminated++;
          return body;
        }
        return { tag: 'Let', name, init, body };
      }

      function wouldCapture(chosen: L6_AExpr, cont: L6_AExpr): boolean {
        let cur = chosen;
        while (cur.tag === 'Let') {
          if (usesVarInAExpr(cont, cur.name)) return true;
          cur = cur.body;
        }
        return false;
      }

      function spliceLetContinuation(chosen: L6_AExpr, bindName: string, cont: L6_AExpr): L6_AExpr {
        if (chosen.tag === 'Halt') {
          return optimizeLet(bindName, chosen.expr, cont);
        }
        const splicedBody = spliceLetContinuation(chosen.body, bindName, cont);
        return optimizeLet(chosen.name, chosen.init, splicedBody);
      }

      function optA(a: L5_AExpr): L6_AExpr {
        if (a.tag === 'Halt') {
          // Fold constant-boolean (if true/false conseq alt) regardless of whether chosen branch is Halt or Let
          if (a.expr.tag === 'If' && a.expr.test.tag === 'Bool') {
            constFolded++;
            return optA(a.expr.test.value ? a.expr.conseq : a.expr.alt);
          }
          return { tag: 'Halt', expr: optC(a.expr) };
        }
        if (a.init.tag === 'If' && a.init.test.tag === 'Bool') {
          const chosen = optA(a.init.test.value ? a.init.conseq : a.init.alt);
          const rest = optA(a.body);
          if (!wouldCapture(chosen, rest)) {
            constFolded++;
            return spliceLetContinuation(chosen, a.name, rest);
          }
        }
        const init = optC(a.init);
        const body = optA(a.body);
        return optimizeLet(a.name, init, body);
      }

      interface FlowEnv {
        knownTrue: Set<string>;
        knownFalse: Set<string>;
        consHead: Map<string, string>;
        consTail: Map<string, string>;
        alias: Map<string, L6_Atom>;
      }

      const PURE_PRED_PRIMS = new Set(['cons?', 'number?', 'string?', 'symbol?', 'absvector?', 'empty?']);
      const PURE_CMP_PRIMS = new Set(['<', '>', '<=', '>=', '=']);

      function resolveAtom(a: L6_Atom, env: FlowEnv): L6_Atom {
        let cur = a;
        for (let i = 0; i < 8 && cur.tag === 'VarRef'; i++) {
          const next = env.alias.get(cur.name);
          if (!next) break;
          cur = next;
        }
        return cur;
      }

      function atomKey(a: L6_Atom): string {
        switch (a.tag) {
          case 'VarRef': return `V:${a.name}`;
          case 'EnvRef': return `E:${a.index}`;
          case 'Nil': return 'Nil';
          case 'Bool': return `B:${a.value}`;
          case 'Num': return `N:${a.value}`;
          case 'SymLit': return `S:${a.name}`;
          case 'Str': return `Str:${JSON.stringify(a.value)}`;
        }
      }

      function canonicalTestKey(t: L6_Test): string | null {
        if (t.kind === 'EqFast') {
          const k0 = atomKey(t.left);
          const k1 = atomKey(t.right);
          return k0 <= k1 ? `eq:${k0}:${k1}` : `eq:${k1}:${k0}`;
        }
        if (t.kind === 'PrimTest') {
          if (t.args.length === 1 && PURE_PRED_PRIMS.has(t.prim)) {
            return `${t.prim}:${atomKey(t.args[0])}`;
          }
          if (t.args.length === 2 && PURE_CMP_PRIMS.has(t.prim)) {
            const k0 = atomKey(t.args[0]);
            const k1 = atomKey(t.args[1]);
            if (t.prim === '=') return k0 <= k1 ? `eq:${k0}:${k1}` : `eq:${k1}:${k0}`;
            return `${t.prim}:${k0}:${k1}`;
          }
        }
        if (t.kind === 'Atom' && t.atom.tag === 'VarRef') {
          return `var:${t.atom.name}`;
        }
        return null;
      }

      function resolveTest(t: L6_Test, env: FlowEnv): L6_Test {
        if (t.kind === 'Atom') return { kind: 'Atom', atom: resolveAtom(t.atom, env) };
        if (t.kind === 'EqFast') {
          return { kind: 'EqFast', left: resolveAtom(t.left, env), right: resolveAtom(t.right, env), reason: t.reason };
        }
        return { kind: 'PrimTest', prim: t.prim, args: t.args.map((a) => resolveAtom(a, env)) };
      }

      function cloneEnv(env: FlowEnv): FlowEnv {
        return {
          knownTrue: new Set(env.knownTrue),
          knownFalse: new Set(env.knownFalse),
          consHead: new Map(env.consHead),
          consTail: new Map(env.consTail),
          alias: new Map(env.alias),
        };
      }

      function flowOptC(c: L6_CExpr, env: FlowEnv): L6_CExpr {
        switch (c.tag) {
          case 'Atom':
            return { tag: 'Atom', atom: resolveAtom(c.atom, env) };
          case 'MakeClosure':
            return { tag: 'MakeClosure', fnId: c.fnId, captures: c.captures.map((a) => resolveAtom(a, env)) };
          case 'TrapCall':
            return { tag: 'TrapCall', thunk: resolveAtom(c.thunk, env), handler: resolveAtom(c.handler, env) };
          case 'TryInline':
            return {
              tag: 'TryInline',
              body: flowOptA(c.body, cloneEnv(env)),
              errVar: c.errVar,
              handlerBody: c.handlerBody ? flowOptA(c.handlerBody, cloneEnv(env)) : undefined,
              handlerExpr: c.handlerExpr ? resolveAtom(c.handlerExpr, env) : undefined,
            };
          case 'EqFast':
            return { tag: 'EqFast', left: resolveAtom(c.left, env), right: resolveAtom(c.right, env), reason: c.reason };
          case 'PrimCall':
            return { tag: 'PrimCall', prim: c.prim, args: c.args.map((a) => resolveAtom(a, env)) };
          case 'DirectCall':
            return { tag: 'DirectCall', fn: c.fn, args: c.args.map((a) => resolveAtom(a, env)), tail: c.tail };
          case 'ClosureCall':
            return {
              tag: 'ClosureCall',
              callee: resolveAtom(c.callee, env),
              arg: resolveAtom(c.arg, env),
              tail: c.tail,
            };
          case 'If': {
            const test = resolveTest(c.test, env);
            const key = canonicalTestKey(test);
            const tEnv = cloneEnv(env);
            const fEnv = cloneEnv(env);
            if (key) {
              tEnv.knownTrue.add(key);
              fEnv.knownFalse.add(key);
              if (test.kind === 'PrimTest' && test.prim === 'cons?' && test.args.length === 1) {
                const ak = atomKey(test.args[0]);
                tEnv.knownFalse.add(ak <= 'Nil' ? `eq:${ak}:Nil` : `eq:Nil:${ak}`);
              } else if (test.kind === 'EqFast' && (test.left.tag === 'Nil' || test.right.tag === 'Nil')) {
                const other = test.left.tag === 'Nil' ? test.right : test.left;
                tEnv.knownFalse.add(`cons?:${atomKey(other)}`);
              }
            }
            return {
              tag: 'If',
              test,
              conseq: flowOptA(c.conseq, tEnv),
              alt: flowOptA(c.alt, fEnv),
            };
          }
        }
      }

      function flowOptA(a: L6_AExpr, env: FlowEnv): L6_AExpr {
        if (a.tag === 'Halt') {
          if (a.expr.tag === 'If') {
            const test = resolveTest(a.expr.test, env);
            const key = canonicalTestKey(test);
            if (key && env.knownTrue.has(key)) {
              constFolded++;
              return flowOptA(a.expr.conseq, env);
            }
            if (key && env.knownFalse.has(key)) {
              constFolded++;
              return flowOptA(a.expr.alt, env);
            }
          }
          return { tag: 'Halt', expr: flowOptC(a.expr, env) };
        }

        // Let binding
        if (a.init.tag === 'If') {
          const test = resolveTest(a.init.test, env);
          const key = canonicalTestKey(test);
          if (key && (env.knownTrue.has(key) || env.knownFalse.has(key))) {
            const chosen = flowOptA(env.knownTrue.has(key) ? a.init.conseq : a.init.alt, cloneEnv(env));
            const rest = flowOptA(a.body, cloneEnv(env));
            if (!wouldCapture(chosen, rest)) {
              constFolded++;
              return spliceLetContinuation(chosen, a.name, rest);
            }
          }
        }

        const init = flowOptC(a.init, env);

        // CSE for hd/tl on the same VarRef in a dominated region
        if (
          init.tag === 'PrimCall' &&
          (init.prim === 'hd' || init.prim === 'tl') &&
          init.args.length === 1 &&
          init.args[0].tag === 'VarRef'
        ) {
          const targetVar = init.args[0].name;
          const map = init.prim === 'hd' ? env.consHead : env.consTail;
          const existing = map.get(targetVar);
          if (existing) {
            deadLetsEliminated++;
            const nextEnv = cloneEnv(env);
            nextEnv.alias.set(a.name, { tag: 'VarRef', name: existing });
            return flowOptA(a.body, nextEnv);
          }
          const nextEnv = cloneEnv(env);
          (init.prim === 'hd' ? nextEnv.consHead : nextEnv.consTail).set(targetVar, a.name);
          return optimizeLet(a.name, init, flowOptA(a.body, nextEnv));
        }

        const body = flowOptA(a.body, env);
        return optimizeLet(a.name, init, body);
      }

      const emptyFlowEnv = (): FlowEnv => ({
        knownTrue: new Set(),
        knownFalse: new Set(),
        consHead: new Map(),
        consTail: new Map(),
        alias: new Map(),
      });

      const functions: L6_Function[] = prog.functions.map((f) => {
        const body1 = optA(f.body);
        const body2 = optLevel === 'O2' ? flowOptA(body1, emptyFlowEnv()) : body1;
        return { ...f, body: body2 };
      });

      // O2 Optimization: Tail-Recursion Modulo Cons (TRMC) is now lowered in-place
      // in lower.ts using mutable $Cons.tl (1x allocation, 0 revappend).
      if (false && optLevel === 'O2') {
        const TRMC_REVAPPEND = '$trmc_revappend';
        let trmcTmpId = 0;
        const trmcWorkers: L6_Function[] = [];

        const cExprContainsSelfOrTrap = (c: L6_CExpr, fnName: string): boolean => {
          if (c.tag === 'TryInline' || c.tag === 'TrapCall') return true;
          if (c.tag === 'DirectCall') return c.fn === fnName;
          if (c.tag === 'If') {
            return aExprContainsSelfOrTrap(c.conseq, fnName) || aExprContainsSelfOrTrap(c.alt, fnName);
          }
          return false;
        };

        const aExprContainsSelfOrTrap = (a: L6_AExpr, fnName: string): boolean => {
          if (a.tag === 'Halt') return cExprContainsSelfOrTrap(a.expr, fnName);
          return cExprContainsSelfOrTrap(a.init, fnName) || aExprContainsSelfOrTrap(a.body, fnName);
        };

        const checkTrmc = (a: L6_AExpr, fnName: string): { ok: boolean; sites: number } => {
          if (a.tag === 'Let') {
            if (a.init.tag === 'DirectCall' && a.init.fn === fnName) {
              if (
                !a.init.tail &&
                a.body.tag === 'Halt' &&
                a.body.expr.tag === 'PrimCall' &&
                a.body.expr.prim === 'cons' &&
                a.body.expr.args.length === 2 &&
                a.body.expr.args[1].tag === 'VarRef' &&
                a.body.expr.args[1].name === a.name &&
                !(a.body.expr.args[0].tag === 'VarRef' && a.body.expr.args[0].name === a.name)
              ) {
                return { ok: true, sites: 1 };
              }
              return { ok: false, sites: 0 };
            }
            if (cExprContainsSelfOrTrap(a.init, fnName)) return { ok: false, sites: 0 };
            return checkTrmc(a.body, fnName);
          }
          // Halt
          if (a.expr.tag === 'If') {
            const cRes = checkTrmc(a.expr.conseq, fnName);
            if (!cRes.ok) return { ok: false, sites: 0 };
            const aRes = checkTrmc(a.expr.alt, fnName);
            if (!aRes.ok) return { ok: false, sites: 0 };
            return { ok: true, sites: cRes.sites + aRes.sites };
          }
          if (a.expr.tag === 'DirectCall' && a.expr.fn === fnName) {
            return a.expr.tail ? { ok: true, sites: 0 } : { ok: false, sites: 0 };
          }
          if (cExprContainsSelfOrTrap(a.expr, fnName)) return { ok: false, sites: 0 };
          return { ok: true, sites: 0 };
        };

        const rewriteTrmc = (a: L6_AExpr, fnName: string, workerName: string, accName: string): L6_AExpr => {
          if (a.tag === 'Let') {
            if (
              a.init.tag === 'DirectCall' &&
              a.init.fn === fnName &&
              a.body.tag === 'Halt' &&
              a.body.expr.tag === 'PrimCall' &&
              a.body.expr.prim === 'cons'
            ) {
              const headAtom = a.body.expr.args[0];
              const nextAcc = `$trmc_acc_${trmcTmpId++}`;
              return {
                tag: 'Let',
                name: nextAcc,
                init: { tag: 'PrimCall', prim: 'cons', args: [headAtom, { tag: 'VarRef', name: accName }] },
                body: {
                  tag: 'Halt',
                  expr: {
                    tag: 'DirectCall',
                    fn: workerName,
                    args: [...a.init.args, { tag: 'VarRef', name: nextAcc }],
                    tail: true,
                  },
                },
              };
            }
            return {
              tag: 'Let',
              name: a.name,
              init: a.init,
              body: rewriteTrmc(a.body, fnName, workerName, accName),
            };
          }
          // Halt
          if (a.expr.tag === 'If') {
            return {
              tag: 'Halt',
              expr: {
                tag: 'If',
                test: a.expr.test,
                conseq: rewriteTrmc(a.expr.conseq, fnName, workerName, accName),
                alt: rewriteTrmc(a.expr.alt, fnName, workerName, accName),
              },
            };
          }
          if (a.expr.tag === 'DirectCall' && a.expr.fn === fnName) {
            return {
              tag: 'Halt',
              expr: {
                tag: 'DirectCall',
                fn: workerName,
                args: [...a.expr.args, { tag: 'VarRef', name: accName }],
                tail: true,
              },
            };
          }
          if (a.expr.tag === 'Atom') {
            return {
              tag: 'Halt',
              expr: {
                tag: 'DirectCall',
                fn: TRMC_REVAPPEND,
                args: [{ tag: 'VarRef', name: accName }, a.expr.atom],
                tail: true,
              },
            };
          }
          const baseVar = `$trmc_base_${trmcTmpId++}`;
          return {
            tag: 'Let',
            name: baseVar,
            init: a.expr,
            body: {
              tag: 'Halt',
              expr: {
                tag: 'DirectCall',
                fn: TRMC_REVAPPEND,
                args: [{ tag: 'VarRef', name: accName }, { tag: 'VarRef', name: baseVar }],
                tail: true,
              },
            },
          };
        };

        for (let i = 0; i < functions.length; i++) {
          const fn = functions[i];
          if (fn.kind !== 'defun' || fn.hasEnv || fn.name.startsWith('$')) continue;
          const res = checkTrmc(fn.body, fn.name);
          if (!res.ok || res.sites === 0) continue;

          const workerName = `${fn.name}$trmc`;
          const accName = '$trmc_acc';
          const workerBody = rewriteTrmc(fn.body, fn.name, workerName, accName);
          trmcWorkers.push({
            tag: 'Fn',
            name: workerName,
            kind: 'defun',
            hasEnv: false,
            params: [...fn.params, accName],
            body: workerBody,
          });
          functions[i] = {
            ...fn,
            body: {
              tag: 'Halt',
              expr: {
                tag: 'DirectCall',
                fn: workerName,
                args: [...fn.params.map((p): L6_Atom => ({ tag: 'VarRef', name: p })), { tag: 'Nil' }],
                tail: true,
              },
            },
          };
        }

        if (trmcWorkers.length > 0) {
          functions.push({
            tag: 'Fn',
            name: TRMC_REVAPPEND,
            kind: 'defun',
            hasEnv: false,
            params: ['$ra_acc', '$ra_tail'],
            body: {
              tag: 'Halt',
              expr: {
                tag: 'If',
                test: { kind: 'PrimTest', prim: 'cons?', args: [{ tag: 'VarRef', name: '$ra_acc' }] },
                conseq: {
                  tag: 'Let',
                  name: '$ra_h',
                  init: { tag: 'PrimCall', prim: 'hd', args: [{ tag: 'VarRef', name: '$ra_acc' }] },
                  body: {
                    tag: 'Let',
                    name: '$ra_t',
                    init: { tag: 'PrimCall', prim: 'tl', args: [{ tag: 'VarRef', name: '$ra_acc' }] },
                    body: {
                      tag: 'Let',
                      name: '$ra_next',
                      init: {
                        tag: 'PrimCall',
                        prim: 'cons',
                        args: [{ tag: 'VarRef', name: '$ra_h' }, { tag: 'VarRef', name: '$ra_tail' }],
                      },
                      body: {
                        tag: 'Halt',
                        expr: {
                          tag: 'DirectCall',
                          fn: TRMC_REVAPPEND,
                          args: [{ tag: 'VarRef', name: '$ra_t' }, { tag: 'VarRef', name: '$ra_next' }],
                          tail: true,
                        },
                      },
                    },
                  },
                },
                alt: { tag: 'Halt', expr: { tag: 'Atom', atom: { tag: 'VarRef', name: '$ra_tail' } } },
              },
            },
          });
          functions.push(...trmcWorkers);
        }
      }

      const i32Workers = optLevel === 'O2' ? analyzeI32Workers(functions) : {};

      return {
        lang: 'L6: KL-Opt',
        optLevel,
        functions,
        externalFns: { ...prog.externalFns },
        i32Workers,
        optStats: {
          constFolded,
          eqSpecialized,
          branchesFused,
          inlineTryTables,
          i32WorkersGenerated: Object.keys(i32Workers).length,
          deadLetsEliminated,
        },
      };
    },
    prettyPrint: ppL6Program,
    measure(p) {
      let nodes = 0, tailCalls = 0, closures = 0, eqFastOps = 0;
      const walkC = (c: L6_CExpr) => {
        nodes++;
        if (c.tag === 'MakeClosure') closures++;
        else if (c.tag === 'EqFast') eqFastOps++;
        else if (c.tag === 'DirectCall' && c.tail) tailCalls++;
        else if (c.tag === 'ClosureCall' && c.tail) tailCalls++;
        else if (c.tag === 'If') {
          if (c.test.kind === 'EqFast') eqFastOps++;
          walkA(c.conseq); walkA(c.alt);
        }
        else if (c.tag === 'TryInline') {
          walkA(c.body);
          if (c.handlerBody) walkA(c.handlerBody);
        }
      };
      const walkA = (a: L6_AExpr) => {
        nodes++;
        if (a.tag === 'Halt') walkC(a.expr);
        else { walkC(a.init); walkA(a.body); }
      };
      p.functions.forEach((f) => { nodes++; walkA(f.body); });
      return { nodeCount: nodes, fnCount: p.functions.length, tailCalls, closures, eqFastOps };
    },
  };
}

export const pass6PeepholeOpt = makePass6PeepholeOpt('O2');
