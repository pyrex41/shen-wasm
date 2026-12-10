/**
 * Counterexample-Guided Inductive Synthesis (CEGIS) Superoptimization Loop
 *
 * Orchestrates:
 *   1. Server-side Gemini proposal of an idiosyncratic Wasm rewrite + proof obligations
 *   2. Direct Wasm binary assembly, L7 module patching, and WebAssembly.validate()
 *   3. Multi-layer differential & overflow-boundary equivalence verification
 *   4. Automatic counterexample feedback to Gemini for up to 3 repair rounds
 *   5. Live warmed-up native WasmGC benchmarking (O2 Baseline vs Verified Superopt)
 */

import { compileKLambdaToWasmGC } from '../pipeline';
import { isByokActive, proposeViaByok, type ByokConfig } from './byok';
import { verifyWithZ3Wasm } from './z3Wasm';
import type { L7_WasmGCModule, L8_WasmGCArtifact } from '../wasmgc/lower';
import { instantiateWasmGC } from '../wasmgc/runtime';
import { verifyWasmEquivalence, type VerificationReport } from './verifier';
import {
  extractSuperoptTargets,
  type ExtraLocalSpec,
  patchL7WithRewrittenFunction,
  type TargetFuncDescriptor,
} from './wasmAsm';

export interface SuperoptPreset {
  id: string;
  title: string;
  description: string;
  callsPerRun: number;
  source: string;
}

export const SUPEROPT_PRESETS: SuperoptPreset[] = [
  {
    id: 'fib-24',
    title: 'fib (24) — Recursive Fibonacci',
    description: '150,049 O2 recursive i32 worker calls. Ideal for iterative accumulator or loop-unrolled Wasm rewrite.',
    callsPerRun: 150049,
    source: `(defun fib (N)
  (if (< N 2)
      N
      (+ (fib (- N 1)) (fib (- N 2)))))
(fib 24)`,
  },
  {
    id: 'even-odd-2m',
    title: 'even?/odd? — 2M Mutual Tail Calls',
    description: '2,000,000 mutual tail calls in O2. Can collapse to O(1) bitvector parity with negative guard.',
    callsPerRun: 2000000,
    source: `(defun even? (N) (if (= N 0) true (odd? (- N 1))))
(defun odd? (N) (if (= N 0) false (even? (- N 1))))
(even? 2000000)`,
  },
  {
    id: 'trap-loop-25k',
    title: 'trap-error — 25K Native try_table Frames',
    description: '25,000 try_table iterations adding 1. Dead try_table elimination + closed-form overflow-checked sum.',
    callsPerRun: 25000,
    source: `(defun trap-loop (N Acc)
  (if (= N 0)
      Acc
      (trap-loop (- N 1)
                 (trap-error (+ Acc 1) (lambda E 0)))))
(trap-loop 25000 0)`,
  },
  {
    id: 'sum-to-1m',
    title: 'sum-to (45000) — Linear Accumulator Loop',
    description: '45,000-iteration self-TCO i32 loop summing 1..N (sum = 1,012,522,500, right near 2^30 - 1!).',
    callsPerRun: 45000,
    source: `(defun sum-to (N Acc)
  (if (< N 1)
      Acc
      (sum-to (- N 1) (+ Acc N))))
(sum-to 45000 0)`,
  },
  {
    id: 'tribonacci-22',
    title: 'tribonacci (22) — Triply Recursive Kernel',
    description: 'Triply recursive integer recurrence (~160K calls) with 31-bit overflow edge cases.',
    callsPerRun: 160000,
    source: `(defun trib (N)
  (if (< N 2)
      0
      (if (= N 2)
          1
          (+ (trib (- N 1)) (+ (trib (- N 2)) (trib (- N 3)))))))
(trib 22)`,
  },
];

export interface ProofObligations {
  domain: string;
  invariant: string;
  overflowPreservation: string;
  steps: string[];
}

export interface SuperoptProposal {
  strategy: string;
  explanation: string;
  extraLocals: ExtraLocalSpec[];
  instructions: string[];
  proofObligations: ProofObligations;
}

export interface SmtVerificationResult {
  verified: boolean;
  status: 'unsat' | 'sat' | 'unknown' | 'unavailable' | 'error';
  proofKind: 'total' | 'bounded' | 'counterexample' | 'fuel-exceeded' | 'unavailable';
  domain?: string;
  boundLo?: number;
  boundHi?: number;
  method?: string;
  solverMs?: number;
  counterexample?: {
    inputs: number[];
    origOutcome: { kind: string; value: unknown };
    optOutcome: { kind: string; value: unknown };
    detail: string;
  } | null;
  error?: string;
}

export interface CegisAttemptRecord {
  attempt: number;
  status: 'passed' | 'rejected';
  strategy: string;
  explanation: string;
  instructions: string[];
  extraLocals: ExtraLocalSpec[];
  rewrittenWat?: string;
  opCount?: number;
  failureStage?: string;
  failureDetail?: string;
  verification?: VerificationReport;
  smtVerification?: SmtVerificationResult;
  proofObligations: ProofObligations;
  llmMs: number;
}

export interface LiveSpeedupBenchmark {
  o2BestMs: number;
  superoptBestMs: number;
  speedup: number;
  o2Bytes: number;
  superoptBytes: number;
  o2Ops: number;
  superoptOps: number;
  resultValue: string;
}

export interface SuperoptSessionResult {
  ok: boolean;
  verified: boolean;
  model?: string;
  target: TargetFuncDescriptor;
  attempts: CegisAttemptRecord[];
  winningAttempt?: CegisAttemptRecord;
  winningArtifact?: L8_WasmGCArtifact;
  benchmark?: LiveSpeedupBenchmark;
  error?: string;
}

export async function benchmarkArtifacts(
  o2Artifact: L8_WasmGCArtifact,
  superoptArtifact: L8_WasmGCArtifact,
  o2Ops: number,
  superoptOps: number
): Promise<LiveSpeedupBenchmark> {
  const o2Inst = await instantiateWasmGC(o2Artifact);
  const optInst = await instantiateWasmGC(superoptArtifact);

  // Warmup
  for (let i = 0; i < 3; i++) {
    o2Inst.runMain();
    optInst.runMain();
  }

  // Adaptive batching so sub-microsecond O(1) superoptimized functions measure accurately!
  const probe = optInst.runMain();
  const optBatch = probe.durationMs < 0.05 ? 2000 : probe.durationMs < 0.5 ? 200 : 1;

  const probeO2 = o2Inst.runMain();
  const o2Batch = probeO2.durationMs < 0.05 ? 2000 : probeO2.durationMs < 0.5 ? 50 : 1;

  let o2BestMs = Infinity;
  let lastVal = '';
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    for (let b = 0; b < o2Batch; b++) {
      const res = o2Inst.runMain();
      lastVal = res.valueText;
    }
    const perRun = (performance.now() - t0) / o2Batch;
    if (perRun < o2BestMs) o2BestMs = perRun;
  }

  let optBestMs = Infinity;
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    for (let b = 0; b < optBatch; b++) {
      optInst.runMain();
    }
    const perRun = (performance.now() - t0) / optBatch;
    if (perRun < optBestMs) optBestMs = perRun;
  }

  return {
    o2BestMs,
    superoptBestMs: optBestMs,
    speedup: optBestMs > 0 ? o2BestMs / optBestMs : 1,
    o2Bytes: o2Artifact.binary.length,
    superoptBytes: superoptArtifact.binary.length,
    o2Ops,
    superoptOps,
    resultValue: lastVal,
  };
}

function extractHelperWatsForTarget(l7: L7_WasmGCModule, excludeName: string): string[] {
  return extractSuperoptTargets(l7)
    .filter((t) => t.name !== excludeName)
    .map((t) => t.originalWat);
}

async function callSmtVerify(
  apiBaseUrl: string,
  origWat: string,
  optWat: string,
  helperFunctions: string[]
): Promise<SmtVerificationResult> {
  try {
    const res = await fetch(`${apiBaseUrl}/api/superopt/verify-smt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orig: origWat, opt: optWat, helperFunctions }),
    });
    const raw = await res.text();
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return { verified: false, status: 'unavailable', proofKind: 'unavailable', error: `Non-JSON response (HTTP ${res.status})` };
    }
    if (!res.ok || data.ok === false) {
      return {
        verified: false,
        status: data.upstreamStatus === 503 ? 'unavailable' : 'error',
        proofKind: 'unavailable',
        error: typeof data.error === 'string' ? data.error : `HTTP ${res.status}`,
      };
    }
    return {
      verified: Boolean(data.verified),
      status:
        data.status === 'unsat'
          ? 'unsat'
          : data.status === 'sat'
            ? 'sat'
            : data.status === 'unknown'
              ? 'unknown'
              : 'error',
      proofKind:
        data.proofKind === 'total' ||
        data.proofKind === 'bounded' ||
        data.proofKind === 'counterexample' ||
        data.proofKind === 'fuel-exceeded'
          ? data.proofKind
          : 'unavailable',
      domain: typeof data.domain === 'string' ? data.domain : undefined,
      boundLo: typeof data.boundLo === 'number' ? data.boundLo : undefined,
      boundHi: typeof data.boundHi === 'number' ? data.boundHi : undefined,
      method: typeof data.method === 'string' ? data.method : undefined,
      solverMs: typeof data.solverMs === 'number' ? data.solverMs : undefined,
      counterexample: (data.counterexample as SmtVerificationResult['counterexample']) ?? null,
    };
  } catch (e) {
    return {
      verified: false,
      status: 'unavailable',
      proofKind: 'unavailable',
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

export async function runCegisSuperopt(params: {
  programName: string;
  klambdaSource: string;
  targetFnName?: string;
  model?: string;
  maxAttempts?: number;
  apiBaseUrl?: string;
  useRosetteSmt?: boolean;
  useBrowserZ3?: boolean;
  byok?: ByokConfig;
  onProgress?: (statusText: string, attemptsSoFar: CegisAttemptRecord[]) => void;
}): Promise<SuperoptSessionResult> {
  const envProxy = (
    (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_SUPEROPT_PROXY_URL ?? ''
  )
    .trim()
    .replace(/\/+$/, '');
  const {
    programName,
    klambdaSource,
    targetFnName,
    model,
    maxAttempts = 3,
    apiBaseUrl = envProxy,
    useRosetteSmt = false,
    useBrowserZ3 = false,
    byok,
    onProgress,
  } = params;

  const compiled = compileKLambdaToWasmGC(klambdaSource, { optLevel: 'O2' });
  if (!compiled.ok || !compiled.artifact || !compiled.l7Module) {
    throw new Error(`O2 compilation failed: ${compiled.error ?? 'unknown error'}`);
  }

  const targets = extractSuperoptTargets(compiled.l7Module);
  if (targets.length === 0) {
    throw new Error(
      'No unboxed i32-worker hot paths found in this program. Try a numeric or recursive KLambda program (e.g. fib, even?/odd?, trap-loop, sum-to).'
    );
  }

  const target = (targetFnName ? targets.find((t) => t.name === targetFnName) : undefined) ?? targets[0];
  const attempts: CegisAttemptRecord[] = [];
  let modelUsed = model?.trim() || 'gemini-4-hydrogen';

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    onProgress?.(
      attempt === 1
        ? `Round 1/${maxAttempts}: Requesting Wasm rewrite & proof sketch from ${modelUsed}...`
        : `Round ${attempt}/${maxAttempts}: Sending verifier counterexample back to ${modelUsed} (CEGIS repair)...`,
      [...attempts]
    );

    const tLlm = performance.now();
    let payload: {
      ok: boolean;
      model?: string;
      proposal?: SuperoptProposal;
      error?: string;
    };
    let httpOk = true;
    let httpStatus = 200;

    if (isByokActive(byok)) {
      const byokRes = await proposeViaByok({
        config: byok!,
        programName,
        klambdaSource,
        targetFn: target,
        modelOverride: model?.trim() || undefined,
        previousAttempts: attempts.map((a) => ({
          attempt: a.attempt,
          strategy: a.strategy,
          instructions: a.instructions,
          failureStage: a.failureStage ?? 'Verification',
          failureDetail: a.failureDetail ?? 'Unknown failure',
        })),
      });
      payload = byokRes.ok
        ? { ok: true, model: byokRes.model, proposal: byokRes.proposal }
        : { ok: false, error: byokRes.error };
    } else {
      const res = await fetch(`${apiBaseUrl}/api/superopt/propose`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          programName,
          klambdaSource,
          ...(model?.trim() ? { model: model.trim() } : {}),
          targetFn: target,
          previousAttempts: attempts.map((a) => ({
            attempt: a.attempt,
            strategy: a.strategy,
            instructions: a.instructions,
            failureStage: a.failureStage ?? 'Verification',
            failureDetail: a.failureDetail ?? 'Unknown failure',
          })),
        }),
      });
      httpOk = res.ok;
      httpStatus = res.status;

      const rawBody = await res.text();
      const contentType = res.headers.get('content-type') ?? '';
      try {
        payload = JSON.parse(rawBody) as {
          ok: boolean;
          model?: string;
          proposal?: SuperoptProposal;
          error?: string;
        };
      } catch {
        const looksHtml = /^\s*</.test(rawBody) || contentType.includes('text/html');
        payload = {
          ok: false,
          error: looksHtml
            ? `No AI backend is configured on this static deployment. Open "AI Compute (BYOK)" to use your own Gemini / OpenAI-compatible / Ollama key, or switch Model to "Skip AI (Manual Wasm)".`
            : `Unexpected non-JSON response from /api/superopt/propose (HTTP ${res.status}${contentType ? `, ${contentType}` : ''}): ${rawBody.slice(0, 160) || '(empty body)'}`,
        };
      }
    }
    const llmMs = performance.now() - tLlm;

    if (!httpOk || !payload.ok || !payload.proposal) {
      return {
        ok: false,
        verified: false,
        target,
        attempts,
        error: payload.error ?? `Superopt API request failed with HTTP ${httpStatus}`,
      };
    }

    if (payload.model) modelUsed = payload.model;
    const prop = payload.proposal;

    onProgress?.(`Round ${attempt}/${maxAttempts}: Assembling Wasm binary & running WebAssembly.validate()...`, [
      ...attempts,
    ]);

    const patched = patchL7WithRewrittenFunction(
      compiled.l7Module,
      target.name,
      prop.extraLocals ?? [],
      prop.instructions ?? []
    );

    if (!patched.ok || !patched.artifact || !patched.rewrittenWat) {
      attempts.push({
        attempt,
        status: 'rejected',
        strategy: prop.strategy,
        explanation: prop.explanation,
        instructions: prop.instructions ?? [],
        extraLocals: prop.extraLocals ?? [],
        failureStage: patched.stage === 'validate' ? 'Layer 1: WebAssembly.validate()' : 'Layer 1: Wasm Assembler',
        failureDetail: patched.error ?? 'Failed to assemble or validate Wasm bytecode.',
        proofObligations: prop.proofObligations,
        llmMs,
      });
      continue;
    }

    onProgress?.(
      `Round ${attempt}/${maxAttempts}: Running small-step semantics, overflow boundary & differential oracle...`,
      [...attempts]
    );

    const verification = await verifyWasmEquivalence(
      compiled.artifact,
      patched.artifact,
      target,
      patched.rewrittenWat,
      compiled.l7Module,
      patched.patchedL7
    );

    if (!verification.verified) {
      const ceStage = verification.counterexample?.stage ?? 'Equivalence Oracle';
      const layerPrefix =
        ceStage === 'Small-Step Operational Semantics' || ceStage === 'Overflow Guard Audit'
          ? 'Layer 2'
          : 'Layer 3';
      attempts.push({
        attempt,
        status: 'rejected',
        strategy: prop.strategy,
        explanation: prop.explanation,
        instructions: prop.instructions ?? [],
        extraLocals: prop.extraLocals ?? [],
        rewrittenWat: patched.rewrittenWat,
        opCount: patched.opCount,
        failureStage: `${layerPrefix}: ${ceStage}`,
        failureDetail: verification.counterexample?.detail ?? 'Equivalence mismatch detected.',
        verification,
        proofObligations: prop.proofObligations,
        llmMs,
      });
      continue;
    }

    let smtVerification: SmtVerificationResult | undefined;
    if (useRosetteSmt || useBrowserZ3) {
      onProgress?.(
        useRosetteSmt
          ? `Round ${attempt}/${maxAttempts}: Running Layer 2.5 Z3 SMT equivalence proof (Rosette)...`
          : `Round ${attempt}/${maxAttempts}: Running Layer 2.5 Z3 Wasm equivalence proof in browser...`,
        [...attempts]
      );
      if (useRosetteSmt) {
        const helperWats = extractHelperWatsForTarget(compiled.l7Module, target.name);
        smtVerification = await callSmtVerify(apiBaseUrl, target.originalWat, patched.rewrittenWat, helperWats);
      } else {
        smtVerification = await verifyWithZ3Wasm({
          origWat: target.originalWat,
          optInstructions: prop.instructions ?? [],
          paramNames: target.params.map((p) => p.name),
          extraLocals: prop.extraLocals ?? [],
        });
      }
      if (smtVerification.status === 'sat' && !smtVerification.verified) {
        attempts.push({
          attempt,
          status: 'rejected',
          strategy: prop.strategy,
          explanation: prop.explanation,
          instructions: prop.instructions ?? [],
          extraLocals: prop.extraLocals ?? [],
          rewrittenWat: patched.rewrittenWat,
          opCount: patched.opCount,
          failureStage: 'Layer 2.5: Z3 SMT Proof Gate',
          failureDetail:
            smtVerification.counterexample?.detail ??
            `Z3 SMT solver found a counterexample over ${smtVerification.domain ?? 'i31'}.`,
          verification,
          smtVerification,
          proofObligations: prop.proofObligations,
          llmMs,
        });
        continue;
      }
    }

    const winner: CegisAttemptRecord = {
      attempt,
      status: 'passed',
      strategy: prop.strategy,
      explanation: prop.explanation,
      instructions: prop.instructions ?? [],
      extraLocals: prop.extraLocals ?? [],
      rewrittenWat: patched.rewrittenWat,
      opCount: patched.opCount,
      verification,
      smtVerification,
      proofObligations: prop.proofObligations,
      llmMs,
    };
    attempts.push(winner);

    onProgress?.(`Verified (${verification.passedCases} checks passed)! Benchmarking O2 vs Superopt live...`, [
      ...attempts,
    ]);

    const benchmark = await benchmarkArtifacts(
      compiled.artifact,
      patched.artifact,
      target.originalOpCount,
      patched.opCount ?? prop.instructions.length
    );

    return {
      ok: true,
      verified: true,
      model: modelUsed,
      target,
      attempts,
      winningAttempt: winner,
      winningArtifact: patched.artifact,
      benchmark,
    };
  }

  return {
    ok: true,
    verified: false,
    model: modelUsed,
    target,
    attempts,
    error: `All ${maxAttempts} CEGIS attempts were rejected by the equivalence verifier — original O2 binary preserved safely.`,
  };
}

/**
 * Offline/Manual verification path (Skip AI):
 * Parses user-written flat Wasm instructions (including optional `(local $name i32|i64)` lines),
 * splices them into the L7 binary, runs all 3 verification layers, and benchmarks live against O2.
 */
export async function runManualWasmVerifyAndBenchmark(params: {
  klambdaSource: string;
  targetFnName?: string;
  rawBodyText: string;
  useRosetteSmt?: boolean;
  useBrowserZ3?: boolean;
  apiBaseUrl?: string;
  onProgress?: (statusText: string, attemptsSoFar: CegisAttemptRecord[]) => void;
}): Promise<SuperoptSessionResult> {
  const {
    klambdaSource,
    targetFnName,
    rawBodyText,
    useRosetteSmt = false,
    useBrowserZ3 = false,
    apiBaseUrl = '',
  } = params;
  const compiled = compileKLambdaToWasmGC(klambdaSource, { optLevel: 'O2' });
  if (!compiled.ok || !compiled.artifact || !compiled.l7Module) {
    throw new Error(`O2 compilation failed: ${compiled.error ?? 'unknown error'}`);
  }
  const targets = extractSuperoptTargets(compiled.l7Module);
  if (targets.length === 0) {
    throw new Error('No unboxed i32-worker hot paths found in this program.');
  }
  const target = (targetFnName ? targets.find((t) => t.name === targetFnName) : undefined) ?? targets[0];

  const extraLocals: ExtraLocalSpec[] = [];
  const instructions: string[] = [];
  for (const rawLine of rawBodyText.split('\n')) {
    const clean = rawLine.replace(/;;.*$/, '').trim();
    if (!clean) continue;
    const locMatch = clean.match(/^\(local\s+(\$[^\s()]+)\s+(i32|i64)\)$/);
    if (locMatch) {
      extraLocals.push({ name: locMatch[1], type: locMatch[2] as 'i32' | 'i64' });
    } else {
      instructions.push(clean);
    }
  }

  const t0 = performance.now();
  const emptyProof: ProofObligations = {
    domain: `∀ args ∈ [-2^30, 2^30 - 1]^${target.params.length}`,
    invariant: 'Manual user-provided Wasm rewrite (verified locally without AI).',
    overflowPreservation: 'Checked directly by Layer 2 small-step semantics, Layer 2.5 Z3 SMT (when available), & Layer 3 differential oracle.',
    steps: [
      'Assembled flat Wasm instructions and validated via WebAssembly.validate().',
      'Checked negative/diverging and large-N overflow semantics in small-step interpreter.',
      'Verified live differential equivalence and main() output against O2.',
    ],
  };

  const patched = patchL7WithRewrittenFunction(compiled.l7Module, target.name, extraLocals, instructions);
  if (!patched.ok || !patched.artifact || !patched.rewrittenWat) {
    const attempt: CegisAttemptRecord = {
      attempt: 1,
      status: 'rejected',
      strategy: 'Manual Wasm Rewrite',
      explanation: 'User-edited Wasm instructions evaluated locally (AI skipped).',
      instructions,
      extraLocals,
      failureStage: patched.stage === 'validate' ? 'Layer 1: WebAssembly.validate()' : 'Layer 1: Wasm Assembler',
      failureDetail: patched.error ?? 'Failed to assemble or validate Wasm bytecode.',
      proofObligations: emptyProof,
      llmMs: performance.now() - t0,
    };
    return { ok: true, verified: false, model: 'manual (offline)', target, attempts: [attempt] };
  }

  const verification = await verifyWasmEquivalence(
    compiled.artifact,
    patched.artifact,
    target,
    patched.rewrittenWat,
    compiled.l7Module,
    patched.patchedL7
  );

  if (!verification.verified) {
    const ceStage = verification.counterexample?.stage ?? 'Equivalence Oracle';
    const layerPrefix =
      ceStage === 'Small-Step Operational Semantics' || ceStage === 'Overflow Guard Audit'
        ? 'Layer 2'
        : 'Layer 3';
    const attempt: CegisAttemptRecord = {
      attempt: 1,
      status: 'rejected',
      strategy: 'Manual Wasm Rewrite',
      explanation: 'User-edited Wasm instructions evaluated locally (AI skipped).',
      instructions,
      extraLocals,
      rewrittenWat: patched.rewrittenWat,
      opCount: patched.opCount,
      failureStage: `${layerPrefix}: ${ceStage}`,
      failureDetail: verification.counterexample?.detail ?? 'Equivalence mismatch detected.',
      verification,
      proofObligations: emptyProof,
      llmMs: performance.now() - t0,
    };
    return { ok: true, verified: false, model: 'manual (offline)', target, attempts: [attempt] };
  }

  let smtVerification: SmtVerificationResult | undefined;
  if (useRosetteSmt || useBrowserZ3) {
    if (useRosetteSmt) {
      const helperWats = extractHelperWatsForTarget(compiled.l7Module, target.name);
      smtVerification = await callSmtVerify(apiBaseUrl, target.originalWat, patched.rewrittenWat, helperWats);
    } else {
      smtVerification = await verifyWithZ3Wasm({
        origWat: target.originalWat,
        optInstructions: instructions,
        paramNames: target.params.map((p) => p.name),
        extraLocals,
      });
    }
    if (smtVerification.status === 'sat' && !smtVerification.verified) {
      const attempt: CegisAttemptRecord = {
        attempt: 1,
        status: 'rejected',
        strategy: 'Manual Wasm Rewrite',
        explanation: 'User-edited Wasm instructions evaluated locally (AI skipped).',
        instructions,
        extraLocals,
        rewrittenWat: patched.rewrittenWat,
        opCount: patched.opCount,
        failureStage: 'Layer 2.5: Z3 SMT Proof Gate',
        failureDetail: smtVerification.counterexample?.detail ?? 'Z3 SMT found a counterexample.',
        verification,
        smtVerification,
        proofObligations: emptyProof,
        llmMs: performance.now() - t0,
      };
      return { ok: true, verified: false, model: 'manual (offline)', target, attempts: [attempt] };
    }
  }

  const winner: CegisAttemptRecord = {
    attempt: 1,
    status: 'passed',
    strategy: 'Manual Wasm Rewrite',
    explanation: 'User-edited Wasm instructions verified locally (AI skipped).',
    instructions,
    extraLocals,
    rewrittenWat: patched.rewrittenWat,
    opCount: patched.opCount,
    verification,
    smtVerification,
    proofObligations: emptyProof,
    llmMs: performance.now() - t0,
  };

  const benchmark = await benchmarkArtifacts(
    compiled.artifact,
    patched.artifact,
    target.originalOpCount,
    patched.opCount ?? instructions.length
  );

  return {
    ok: true,
    verified: true,
    model: 'manual (offline)',
    target,
    attempts: [winner],
    winningAttempt: winner,
    winningArtifact: patched.artifact,
    benchmark,
  };
}

/**
 * Offline Rosette + Z3 SMT Synthesis Path (Zero LLM required):
 * Synthesizes an equivalent Wasm rewrite via Racket/Rosette + Z3 SMT on the backend,
 * splices it into L7, validates with WebAssembly.validate(), small-step + differential oracle,
 * and benchmarks live speedup against O2.
 */
export async function runRosetteSmtSuperopt(params: {
  klambdaSource: string;
  targetFnName?: string;
  sketch?: 'auto' | 'parity' | 'closed-form' | 'peephole' | 'fib-loop';
  apiBaseUrl?: string;
  onProgress?: (statusText: string, attemptsSoFar: CegisAttemptRecord[]) => void;
}): Promise<SuperoptSessionResult> {
  const { klambdaSource, targetFnName, sketch = 'auto', apiBaseUrl = '', onProgress } = params;
  const compiled = compileKLambdaToWasmGC(klambdaSource, { optLevel: 'O2' });
  if (!compiled.ok || !compiled.artifact || !compiled.l7Module) {
    throw new Error(`O2 compilation failed: ${compiled.error ?? 'unknown error'}`);
  }
  const targets = extractSuperoptTargets(compiled.l7Module);
  if (targets.length === 0) {
    throw new Error('No unboxed i32-worker hot paths found in this program.');
  }
  const target = (targetFnName ? targets.find((t) => t.name === targetFnName) : undefined) ?? targets[0];
  const helperWats = extractHelperWatsForTarget(compiled.l7Module, target.name);

  onProgress?.('Synthesizing equivalent Wasm via Racket + Rosette (Z3 SMT)...', []);
  const t0 = performance.now();
  const res = await fetch(`${apiBaseUrl}/api/superopt/synthesize-smt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orig: target.originalWat, helperFunctions: helperWats, sketch }),
  });

  const rawBody = await res.text();
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return {
      ok: false,
      verified: false,
      model: 'rosette+z3 (offline SMT)',
      target,
      attempts: [],
      error: `Rosette SMT endpoint returned non-JSON (HTTP ${res.status}): ${rawBody.slice(0, 160)}`,
    };
  }
  const synthMs = performance.now() - t0;

  if (!res.ok || data.ok !== true || !Array.isArray(data.instructions)) {
    return {
      ok: false,
      verified: false,
      model: 'rosette+z3 (offline SMT)',
      target,
      attempts: [],
      error: typeof data.error === 'string' ? data.error : `Rosette + Z3 synthesis failed (HTTP ${res.status}).`,
    };
  }

  const extraLocals = (Array.isArray(data.extraLocals) ? data.extraLocals : []) as ExtraLocalSpec[];
  const instructions = data.instructions as string[];
  const strategy = typeof data.strategy === 'string' ? data.strategy : 'Rosette + Z3 SMT Synthesis';
  const explanation = typeof data.explanation === 'string' ? data.explanation : 'Synthesized offline by Rosette + Z3.';
  const proofObligations = (data.proofObligations as ProofObligations) ?? {
    domain: `∀ args ∈ [-2^30, 2^30 - 1]^${target.params.length}`,
    invariant: explanation,
    overflowPreservation: 'Verified by Z3 SMT bitvector semantics.',
    steps: ['Synthesized via Rosette + Z3 SMT.', 'Verified against original Wasm semantics.'],
  };
  const smtRaw = (data.verification as Record<string, unknown> | undefined) ?? undefined;
  const smtVerification: SmtVerificationResult | undefined = smtRaw
    ? {
        verified: Boolean(smtRaw.verified),
        status:
          smtRaw.status === 'unsat'
            ? 'unsat'
            : smtRaw.status === 'sat'
              ? 'sat'
              : smtRaw.status === 'unknown'
                ? 'unknown'
                : 'error',
        proofKind:
          smtRaw.proofKind === 'total' ||
          smtRaw.proofKind === 'bounded' ||
          smtRaw.proofKind === 'counterexample' ||
          smtRaw.proofKind === 'fuel-exceeded'
            ? smtRaw.proofKind
            : 'unavailable',
        domain: typeof smtRaw.domain === 'string' ? smtRaw.domain : undefined,
        boundLo: typeof smtRaw.boundLo === 'number' ? smtRaw.boundLo : undefined,
        boundHi: typeof smtRaw.boundHi === 'number' ? smtRaw.boundHi : undefined,
        method: typeof smtRaw.method === 'string' ? smtRaw.method : undefined,
        solverMs: typeof smtRaw.solverMs === 'number' ? smtRaw.solverMs : undefined,
        counterexample: (smtRaw.counterexample as SmtVerificationResult['counterexample']) ?? null,
      }
    : undefined;

  onProgress?.('Assembling Rosette-synthesized Wasm & running WebAssembly.validate() + differential oracle...', []);
  const patched = patchL7WithRewrittenFunction(compiled.l7Module, target.name, extraLocals, instructions);
  if (!patched.ok || !patched.artifact || !patched.rewrittenWat) {
    const attempt: CegisAttemptRecord = {
      attempt: 1,
      status: 'rejected',
      strategy,
      explanation,
      instructions,
      extraLocals,
      failureStage: patched.stage === 'validate' ? 'Layer 1: WebAssembly.validate()' : 'Layer 1: Wasm Assembler',
      failureDetail: patched.error ?? 'Failed to assemble Rosette-synthesized Wasm.',
      smtVerification,
      proofObligations,
      llmMs: synthMs,
    };
    return { ok: true, verified: false, model: 'rosette+z3 (offline SMT)', target, attempts: [attempt] };
  }

  const verification = await verifyWasmEquivalence(
    compiled.artifact,
    patched.artifact,
    target,
    patched.rewrittenWat,
    compiled.l7Module,
    patched.patchedL7
  );

  if (!verification.verified) {
    const attempt: CegisAttemptRecord = {
      attempt: 1,
      status: 'rejected',
      strategy,
      explanation,
      instructions,
      extraLocals,
      rewrittenWat: patched.rewrittenWat,
      opCount: patched.opCount,
      failureStage: `Layer 3: ${verification.counterexample?.stage ?? 'Differential Oracle'}`,
      failureDetail: verification.counterexample?.detail ?? 'Differential mismatch.',
      verification,
      smtVerification,
      proofObligations,
      llmMs: synthMs,
    };
    return { ok: true, verified: false, model: 'rosette+z3 (offline SMT)', target, attempts: [attempt] };
  }

  const winner: CegisAttemptRecord = {
    attempt: 1,
    status: 'passed',
    strategy,
    explanation,
    instructions,
    extraLocals,
    rewrittenWat: patched.rewrittenWat,
    opCount: patched.opCount,
    verification,
    smtVerification,
    proofObligations,
    llmMs: synthMs,
  };

  onProgress?.('Z3 SMT + Differential Verified! Benchmarking O2 vs Superopt live...', [winner]);
  const benchmark = await benchmarkArtifacts(
    compiled.artifact,
    patched.artifact,
    target.originalOpCount,
    patched.opCount ?? instructions.length
  );

  return {
    ok: true,
    verified: true,
    model: 'rosette+z3 (offline SMT)',
    target,
    attempts: [winner],
    winningAttempt: winner,
    winningArtifact: patched.artifact,
    benchmark,
  };
}
