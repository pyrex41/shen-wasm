/**
 * Complete Nanopass KLambda -> WasmGC Compilation Pipeline
 *
 * Supports optimization levels:
 * - 'O0': Baseline lowering (boxed booleans, JS trap-error bridge, out-of-line arithmetic)
 * - 'O2': Profile-guided WasmGC optimizations (native Wasm 3.0 try_table + throw,
 *         unboxed i32 branch fusion, inline i31 fast-path arithmetic, cons-cast CSE,
 *         and sound unboxed i32 worker specialization)
 */

import type { CompileOptLevel } from './nanopass/ast';
import { type PassSnapshot, runNanopass } from './nanopass/framework';
import {
  makePass3ClosureConvert,
  makePass6PeepholeOpt,
  measureL0,
  pass1DesugarControl,
  pass2AlphaResolve,
  pass4MarkTails,
  pass5AnfNormalize,
  ppL0Program,
} from './nanopass/passes';
import { readKLambda } from './nanopass/reader';
import { treeShakeL0, type TreeShakeStats } from './nanopass/treeShake';
import { formatHexDump } from './wasmgc/binary';
import {
  type L7_WasmGCModule,
  type L8_WasmGCArtifact,
  makePass7LowerToWasmGC,
  pass8EmitWasmGC,
} from './wasmgc/lower';

export interface CompileOptions {
  optLevel?: CompileOptLevel;
  deepCalls?: boolean;
  redefinable?: boolean;
  dynamicModule?: boolean;
  treeShake?: boolean;
  resolveSymId?: (name: string) => number;
}

export interface CompilationResult {
  ok: boolean;
  optLevel: CompileOptLevel;
  error?: string;
  failedStage?: string;
  totalCompileMs: number;
  snapshots: PassSnapshot[];
  treeShakeStats?: TreeShakeStats;
  l7Module?: L7_WasmGCModule;
  artifact?: L8_WasmGCArtifact;
  hexDump?: string;
}

export function compileKLambdaToWasmGC(
  source: string,
  options: CompileOptions = {}
): CompilationResult {
  const optLevel: CompileOptLevel = options.optLevel ?? 'O2';
  const deepCalls = Boolean(options.deepCalls);
  const redefinable = Boolean(options.redefinable);
  const treeShake = options.treeShake ?? true;
  const snapshots: PassSnapshot[] = [];
  const tStart = performance.now();
  let stage = 'L0: Reader';
  let shaken: ReturnType<typeof treeShakeL0> | null = null;

  try {
    const t0 = performance.now();
    const parsedL0 = readKLambda(source);
    shaken = treeShake ? treeShakeL0(parsedL0) : null;
    const l0 = shaken ? shaken.program : parsedL0;
    const readMs = performance.now() - t0;
    snapshots.push({
      id: 'read-kl',
      index: 0,
      name: 'Parse KLambda / Shen Reader',
      summary: 'Tokenizes and parses Shen/KLambda S-expressions (including multi-line strings and Shen bracket lists) into L0: KL-Src.',
      sourceLang: 'Source Text',
      targetLangId: 'L0',
      targetLangName: 'KL-Src',
      grammar: [
        'Prog ::= (defun Name (Param*) Expr)* Expr*',
        'Expr ::= Num | Str | Bool | () | Sym | (if ...) | (cond ...)',
        '       | (and ...) | (or ...) | (do ...) | (let ...) | (lambda ...)',
        '       | (freeze ...) | (trap-error ...) | (Expr Expr*)',
      ],
      removedForms: ['Raw characters', 'Bracket sugar [a | b]', 'Multi-arg /.'],
      addedForms: ['Typed L0 AST'],
      durationMs: readMs,
      verified: true,
      metrics: measureL0(l0),
      irText: ppL0Program(l0),
    });

    stage = 'Pass 1: Desugar Control & Forms';
    const r1 = runNanopass(pass1DesugarControl, l0);
    snapshots.push(r1.snapshot);

    stage = 'Pass 2: Alpha-Rename & Dual-Namespace Resolve';
    const r2 = runNanopass(pass2AlphaResolve, r1.output);
    snapshots.push(r2.snapshot);

    stage = 'Pass 3: Closure Conversion & Lambda Lifting';
    const r3 = runNanopass(makePass3ClosureConvert(optLevel), r2.output);
    snapshots.push(r3.snapshot);

    stage = 'Pass 4: Tail-Position Analysis';
    const r4 = runNanopass(pass4MarkTails, r3.output);
    snapshots.push(r4.snapshot);

    stage = 'Pass 5: ANF Normalization';
    const r5 = runNanopass(pass5AnfNormalize, r4.output);
    snapshots.push(r5.snapshot);

    stage = 'Pass 6: Peephole Optimization & Branch Fusion';
    const r6 = runNanopass(makePass6PeepholeOpt(optLevel), r5.output);
    snapshots.push(r6.snapshot);

    stage = 'Pass 7: Lower to WasmGC IR';
    const r7 = runNanopass(
      makePass7LowerToWasmGC({
        deepCalls,
        redefinable,
        dynamicModule: options.dynamicModule,
        resolveSymId: options.resolveSymId,
      }),
      r6.output
    );
    snapshots.push(r7.snapshot);

    stage = 'Pass 8: Emit WasmGC Binary & WAT';
    const r8 = runNanopass(pass8EmitWasmGC, r7.output);
    snapshots.push(r8.snapshot);

    const totalCompileMs = performance.now() - tStart;
    return {
      ok: true,
      optLevel,
      totalCompileMs,
      snapshots,
      l7Module: r7.output,
      artifact: r8.output,
      hexDump: formatHexDump(r8.output.binary, 512),
    };
  } catch (e) {
    return {
      ok: false,
      optLevel,
      error: e instanceof Error ? e.message : String(e),
      failedStage: stage,
      totalCompileMs: performance.now() - tStart,
      snapshots,
      treeShakeStats: shaken?.stats,
    };
  }
}
