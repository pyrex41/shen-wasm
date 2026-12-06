/**
 * Nanopass Compiler Framework Infrastructure
 *
 * Inspired by Keep & Dybvig's Nanopass Framework:
 * - Each intermediate language has an explicit grammar specification & structural verifier.
 * - Each pass performs a single, focused language-to-language transformation.
 * - The pipeline driver executes passes sequentially, asserts invariants, and captures
 *   pretty-printed IR snapshots and metrics at every stage.
 */

export interface LanguageSpec<T> {
  id: string;
  name: string;
  summary: string;
  grammar: string[];
  removedForms: string[];
  addedForms: string[];
  verify: (ir: T) => void;
}

export interface PassMetrics {
  nodeCount: number;
  fnCount: number;
  tailCalls: number;
  closures: number;
  eqFastOps: number;
}

export interface Nanopass<InIR, OutIR> {
  id: string;
  index: number;
  name: string;
  summary: string;
  sourceLang: string;
  targetLang: LanguageSpec<OutIR>;
  transform: (input: InIR) => OutIR;
  prettyPrint: (output: OutIR) => string;
  measure: (output: OutIR) => PassMetrics;
}

export interface PassSnapshot {
  id: string;
  index: number;
  name: string;
  summary: string;
  sourceLang: string;
  targetLangId: string;
  targetLangName: string;
  grammar: string[];
  removedForms: string[];
  addedForms: string[];
  durationMs: number;
  verified: boolean;
  metrics: PassMetrics;
  irText: string;
}

export function runNanopass<InIR, OutIR>(
  pass: Nanopass<InIR, OutIR>,
  input: InIR
): { output: OutIR; snapshot: PassSnapshot } {
  const t0 = performance.now();
  const output = pass.transform(input);
  pass.targetLang.verify(output);
  const durationMs = performance.now() - t0;
  const irText = pass.prettyPrint(output);
  const metrics = pass.measure(output);

  return {
    output,
    snapshot: {
      id: pass.id,
      index: pass.index,
      name: pass.name,
      summary: pass.summary,
      sourceLang: pass.sourceLang,
      targetLangId: pass.targetLang.id,
      targetLangName: pass.targetLang.name,
      grammar: pass.targetLang.grammar,
      removedForms: pass.targetLang.removedForms,
      addedForms: pass.targetLang.addedForms,
      durationMs,
      verified: true,
      metrics,
      irText,
    },
  };
}
