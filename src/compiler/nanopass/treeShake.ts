/**
 * Yggdrasil-style Dead-Function Tree Shaking on L0: KL-Src
 *
 * Performs reachability analysis starting from `topExprs` and keeps only
 * `defuns` transitively referenced by the entry expressions.
 * If `topExprs` is empty (a pure library module), all `defuns` are preserved.
 */

import type { L0_Defun, L0_Expr, L0_Program } from './ast';

export interface TreeShakeStats {
  enabled: boolean;
  totalDefuns: number;
  keptDefuns: number;
  removedDefuns: number;
  removedNames: string[];
}

function collectReferencedSymbols(
  expr: L0_Expr,
  bound: Set<string>,
  out: Set<string>
): void {
  switch (expr.tag) {
    case 'Num':
    case 'Str':
    case 'Bool':
    case 'Nil':
      return;
    case 'Sym':
      if (!bound.has(expr.name)) {
        out.add(expr.name);
      }
      return;
    case 'If':
      collectReferencedSymbols(expr.test, bound, out);
      collectReferencedSymbols(expr.conseq, bound, out);
      collectReferencedSymbols(expr.alt, bound, out);
      return;
    case 'Cond':
      for (const c of expr.clauses) {
        collectReferencedSymbols(c.test, bound, out);
        collectReferencedSymbols(c.body, bound, out);
      }
      return;
    case 'And':
    case 'Or':
      collectReferencedSymbols(expr.left, bound, out);
      collectReferencedSymbols(expr.right, bound, out);
      return;
    case 'Do':
      collectReferencedSymbols(expr.first, bound, out);
      collectReferencedSymbols(expr.second, bound, out);
      return;
    case 'Let': {
      collectReferencedSymbols(expr.init, bound, out);
      const nextBound = new Set(bound);
      nextBound.add(expr.name);
      collectReferencedSymbols(expr.body, nextBound, out);
      return;
    }
    case 'Lambda': {
      const nextBound = new Set(bound);
      nextBound.add(expr.param);
      collectReferencedSymbols(expr.body, nextBound, out);
      return;
    }
    case 'Freeze':
      collectReferencedSymbols(expr.body, bound, out);
      return;
    case 'TrapError':
      collectReferencedSymbols(expr.body, bound, out);
      collectReferencedSymbols(expr.handler, bound, out);
      return;
    case 'App':
      collectReferencedSymbols(expr.fn, bound, out);
      for (const arg of expr.args) {
        collectReferencedSymbols(arg, bound, out);
      }
      return;
  }
}

export function treeShakeL0(program: L0_Program): {
  program: L0_Program;
  stats: TreeShakeStats;
} {
  const totalDefuns = program.defuns.length;

  // Pure library modules (no top-level entry expressions) keep all defuns.
  if (program.topExprs.length === 0 || totalDefuns === 0) {
    return {
      program,
      stats: {
        enabled: true,
        totalDefuns,
        keptDefuns: totalDefuns,
        removedDefuns: 0,
        removedNames: [],
      },
    };
  }

  const defunMap = new Map<string, L0_Defun>();
  for (const d of program.defuns) {
    defunMap.set(d.name, d);
  }

  const reachable = new Set<string>();
  const worklist: string[] = [];

  const rootRefs = new Set<string>();
  const emptyBound = new Set<string>();
  for (const expr of program.topExprs) {
    collectReferencedSymbols(expr, emptyBound, rootRefs);
  }

  for (const sym of rootRefs) {
    if (defunMap.has(sym) && !reachable.has(sym)) {
      reachable.add(sym);
      worklist.push(sym);
    }
  }

  while (worklist.length > 0) {
    const fnName = worklist.pop()!;
    const defun = defunMap.get(fnName);
    if (!defun) continue;

    const refs = new Set<string>();
    const bound = new Set<string>(defun.params);
    collectReferencedSymbols(defun.body, bound, refs);

    for (const sym of refs) {
      if (defunMap.has(sym) && !reachable.has(sym)) {
        reachable.add(sym);
        worklist.push(sym);
      }
    }
  }

  const keptDefuns: L0_Defun[] = [];
  const removedNames: string[] = [];
  for (const d of program.defuns) {
    if (reachable.has(d.name)) {
      keptDefuns.push(d);
    } else {
      removedNames.push(d.name);
    }
  }

  return {
    program: {
      ...program,
      defuns: keptDefuns,
    },
    stats: {
      enabled: true,
      totalDefuns,
      keptDefuns: keptDefuns.length,
      removedDefuns: removedNames.length,
      removedNames,
    },
  };
}
