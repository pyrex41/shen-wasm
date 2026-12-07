/**
 * 3-Layer Equivalence Verifier for Direct WebAssembly Superoptimization
 *
 * Gates every LLM-proposed WebAssembly rewrite before benchmarking or export:
 *   Layer 1: Native WebAssembly.validate() type, stack, and structured-CF verification (in wasmAsm.ts).
 *   Layer 2: Fuel-Bounded & Memoized Small-Step Wasm Stack-Machine Operational Semantics
 *            (smallStep.ts) — safely checks negative/diverging corner cases without browser hangs,
 *            and evaluates exponential recursive originals (e.g., fib(44), fib(45), trib(35)) to
 *            exact ground truth & exact $i31_overflow boundaries via pure-call memoization.
 *   Layer 3: Native WasmGC Differential & Overflow-Boundary Oracle — executes both original and
 *            patched .wasm binaries live across base, constant-seeded boundary, 31-bit overflow,
 *            stratified random, and full main() entrypoint vectors.
 */

import type { L7_WasmGCModule, L8_WasmGCArtifact } from '../wasmgc/lower';
import { instantiateWasmGC } from '../wasmgc/runtime';
import {
  buildSmallStepProgram,
  formatSmallOutcome,
  runSmallStepWasm,
  type SmallStepOutcome,
} from './smallStep';
import type { TargetFuncDescriptor } from './wasmAsm';

export interface VerificationCaseResult {
  category: 'base' | 'negative' | 'boundary' | 'overflow' | 'small-step' | 'random' | 'entrypoint';
  inputs: number[];
  origOutcome: string;
  optOutcome: string;
  match: boolean;
}

export interface VerificationReport {
  verified: boolean;
  totalCasesTested: number;
  passedCases: number;
  smallStepCasesPassed: number;
  categoriesSummary: Record<string, { passed: number; total: number }>;
  sampleCases: VerificationCaseResult[];
  counterexample?: {
    stage:
      | 'Small-Step Operational Semantics'
      | 'Native Execution'
      | 'Boundary & Overflow Oracle'
      | 'Entrypoint Equivalence'
      | 'Overflow Guard Audit';
    inputs: number[];
    origOutcome: string;
    optOutcome: string;
    detail: string;
  };
  durationMs: number;
}

const I31_MIN = -1073741824; // -2^30
const I31_MAX = 1073741823;  // 2^30 - 1

function isSmallI31(n: number): boolean {
  return Number.isInteger(n) && n >= I31_MIN && n <= I31_MAX;
}

/**
 * Extract integer constants from WAT to guide adversarial boundary testing.
 */
function extractConstantsFromWat(wat: string): number[] {
  const found = new Set<number>();
  const re = /(?:i32|i64)\.const\s+(-?\d+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(wat)) !== null) {
    const n = Number(m[1]);
    if (Number.isSafeInteger(n) && Math.abs(n) <= I31_MAX) {
      found.add(n);
      if (isSmallI31(n - 1)) found.add(n - 1);
      if (isSmallI31(n + 1)) found.add(n + 1);
    }
  }
  return Array.from(found);
}

/**
 * Detect doubly/triply recursive functions so native differential tests stay fast
 * while Layer 2 memoized small-step checks large N (23..50) to exact ground truth.
 */
function isLikelyExponential(origWat: string, fnWatName: string): boolean {
  const escaped = fnWatName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const calls = origWat.match(new RegExp(`\\bcall\\s+${escaped}\\b`, 'g'));
  return (calls?.length ?? 0) >= 2;
}

function smallStepOutcomesMatch(orig: SmallStepOutcome, opt: SmallStepOutcome): boolean {
  if (orig.status === 'ok' && opt.status === 'ok') {
    if (orig.value.kind !== opt.value.kind) return false;
    return orig.value.v === opt.value.v;
  }
  if (orig.status === 'overflow' && opt.status === 'overflow') {
    return true;
  }
  if (orig.status === 'trap' && opt.status === 'trap') {
    return true;
  }
  // If original exhausts fuel (e.g. even?(-1) counting down 2^30 steps to $i31_overflow),
  // then an optimized worker MUST ALSO either exhaust fuel OR bail out via $i31_overflow
  // (never silently return a concrete value like `true` or `false`!).
  if (orig.status === 'out_of_fuel') {
    return opt.status === 'out_of_fuel' || opt.status === 'overflow';
  }
  return false;
}

function generateNativeTestVectors(
  arity: number,
  origWat: string,
  rewrittenWat: string,
  fnWatName: string
): Array<{ category: VerificationCaseResult['category']; inputs: number[] }> {
  const cases: Array<{ category: VerificationCaseResult['category']; inputs: number[] }> = [];
  const seen = new Set<string>();
  const add = (category: VerificationCaseResult['category'], inputs: number[]) => {
    const key = inputs.join(',');
    if (seen.has(key)) return;
    seen.add(key);
    cases.push({ category, inputs });
  };

  const exp = isLikelyExponential(origWat, fnWatName);
  const maxSafeN = exp ? 22 : 1200;

  if (arity === 1) {
    const smallLimit = exp ? 20 : 40;
    for (let n = 0; n <= smallLimit; n++) {
      add('base', [n]);
    }
    for (const c of [...extractConstantsFromWat(origWat), ...extractConstantsFromWat(rewrittenWat)]) {
      if (c >= 0 && c <= maxSafeN) add('boundary', [c]);
    }
    if (!exp) {
      for (const n of [45, 46, 50, 100, 255, 256, 511, 512, 1000, 1023, 1024, 2000]) {
        add('boundary', [n]);
      }
      let seed = 0x5f3759df;
      const nextRand = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed;
      };
      for (let i = 0; i < 60; i++) {
        add('random', [nextRand() % 2500]);
      }
    } else {
      add('boundary', [21]);
      add('boundary', [22]);
    }
  } else if (arity === 2) {
    for (let a = 0; a <= 8; a++) {
      for (let b = -3; b <= 8; b++) {
        add('base', [a, b]);
      }
    }
    const overflowBValues = [
      I31_MAX,
      I31_MAX - 1,
      I31_MAX - 5,
      I31_MAX - 10,
      I31_MIN,
      I31_MIN + 1,
      I31_MIN + 5,
      0,
      -1,
      1000000,
    ];
    for (const a of [0, 1, 2, 5, 10, 20]) {
      for (const b of overflowBValues) {
        add('overflow', [a, b]);
      }
    }
    let seed = 0x1337c0de;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    for (let i = 0; i < 80; i++) {
      const a = nextRand() % 400;
      const b = (nextRand() % 2000000) - 1000000;
      add('random', [a, b]);
    }
    for (let i = 0; i < 20; i++) {
      const a = 1 + (nextRand() % 50);
      const b = I31_MAX - (nextRand() % 80);
      add('overflow', [a, b]);
    }
  } else {
    const vals = [0, 1, 2, 3, 5];
    for (const v0 of vals) {
      for (const v1 of [0, 1, 2]) {
        const rest = Array.from({ length: arity - 2 }, () => 1);
        add('base', [v0, v1, ...rest]);
      }
    }
  }

  return cases;
}

export async function verifyWasmEquivalence(
  origArtifact: L8_WasmGCArtifact,
  optArtifact: L8_WasmGCArtifact,
  target: TargetFuncDescriptor,
  rewrittenWat: string,
  origL7?: L7_WasmGCModule,
  optL7?: L7_WasmGCModule
): Promise<VerificationReport> {
  const t0 = performance.now();

  const fnExport = target.exportWrapperName;
  const arity = target.params.length;
  const categoriesSummary: Record<string, { passed: number; total: number }> = {};
  const sampleCases: VerificationCaseResult[] = [];
  let passedCases = 0;
  let smallStepCasesPassed = 0;

  const bumpCategory = (cat: string, passed: boolean) => {
    if (!categoriesSummary[cat]) categoriesSummary[cat] = { passed: 0, total: 0 };
    categoriesSummary[cat].total++;
    if (passed) categoriesSummary[cat].passed++;
  };

  // =========================================================================
  // LAYER 2: Fuel-Bounded & Memoized Small-Step Wasm Operational Semantics
  // =========================================================================
  if (origL7 && optL7) {
    const origProg = buildSmallStepProgram(origL7);
    const optProg = buildSmallStepProgram(optL7, { watName: target.watName, fullWat: rewrittenWat });

    if (origProg && optProg) {
      const negativeVectors: number[][] =
        arity === 1
          ? [[-1], [-2], [-3], [-5], [-17], [-100], [I31_MIN], [I31_MIN + 1]]
          : arity === 2
            ? [
                [-1, 0],
                [-1, 42],
                [-2, 5],
                [-5, 0],
                [-100, 1],
                [I31_MIN, 0],
                [0, I31_MIN],
                [1, I31_MIN],
              ]
            : [
                Array.from({ length: arity }, (_, i) => (i === 0 ? -1 : 0)),
                Array.from({ length: arity }, (_, i) => (i === 0 ? -5 : 1)),
              ];

      // 2a: Safe negative / diverging corner-case audit under bounded fuel (zero browser hangs!)
      for (const inputs of negativeVectors) {
        const o0 = runSmallStepWasm(origProg, target.watName, inputs, { maxSteps: 12_000, memoize: false });
        const o1 = runSmallStepWasm(optProg, target.watName, inputs, { maxSteps: 12_000, memoize: false });
        const match = smallStepOutcomesMatch(o0, o1);
        const origStr = formatSmallOutcome(o0);
        const optStr = formatSmallOutcome(o1);

        bumpCategory('negative', match);
        if (sampleCases.length < 18 || !match) {
          sampleCases.push({
            category: 'negative',
            inputs,
            origOutcome: origStr,
            optOutcome: optStr,
            match,
          });
        }

        if (!match) {
          return {
            verified: false,
            totalCasesTested: passedCases + 1,
            passedCases,
            smallStepCasesPassed,
            categoriesSummary,
            sampleCases,
            counterexample: {
              stage: 'Small-Step Operational Semantics',
              inputs,
              origOutcome: origStr,
              optOutcome: optStr,
              detail:
                `Small-step operational semantics mismatch on negative/corner input (${target.name.replace(/\$i32$/, '')} ${inputs.join(' ')}): ` +
                `original Wasm produced ${origStr}, but rewritten Wasm produced ${optStr}. ` +
                (o0.status === 'out_of_fuel'
                  ? 'Because the original worker counts down toward 31-bit underflow on negative inputs, your rewrite must guard negative inputs (throw $i31_overflow or preserve recursion) instead of returning a concrete value.'
                  : 'Check base/negative branch conditions so negative inputs match the original worker exactly.'),
            },
            durationMs: performance.now() - t0,
          };
        }

        passedCases++;
        smallStepCasesPassed++;
      }

      // 2b: Memoized exact ground-truth check for exponential / large-N overflow boundaries!
      // Computes exact fib(25), fib(30), fib(44)=701408733, fib(45)=THROW($i31_overflow), trib(35), etc. in <2ms!
      const exp = isLikelyExponential(target.originalWat, target.watName);
      if (arity === 1 && (exp || target.originalWat.includes('throw $i31_overflow'))) {
        const origMemo = new Map<string, SmallStepOutcome>();
        const optMemo = new Map<string, SmallStepOutcome>();
        const largeInputs = exp
          ? [23, 25, 30, 35, 36, 37, 40, 43, 44, 45, 46, 50]
          : [44, 45, 46, 50, 100];

        for (const n of largeInputs) {
          const o0 = runSmallStepWasm(origProg, target.watName, [n], {
            maxSteps: 120_000,
            memoize: true,
            memoCache: origMemo,
          });
          // Skip only if original itself couldn't finish even with memoization
          if (o0.status === 'out_of_fuel' || o0.status === 'trap') continue;

          let o1 = runSmallStepWasm(optProg, target.watName, [n], {
            maxSteps: 120_000,
            memoize: false,
          });
          // Preserve self-equivalence for exponential recursive candidates (e.g. unmodified fib
          // in manual Wasm mode): if unmemoized execution runs out of fuel, retry with pure-call
          // memoization (infinite loops still exhaust fuel and fail).
          if (o1.status === 'out_of_fuel') {
            o1 = runSmallStepWasm(optProg, target.watName, [n], {
              maxSteps: 120_000,
              memoize: true,
              memoCache: optMemo,
            });
          }
          const match = smallStepOutcomesMatch(o0, o1);
          const origStr = formatSmallOutcome(o0);
          const optStr = formatSmallOutcome(o1);

          bumpCategory('small-step', match);
          if (sampleCases.length < 18 || !match) {
            sampleCases.push({
              category: 'small-step',
              inputs: [n],
              origOutcome: origStr,
              optOutcome: optStr,
              match,
            });
          }

          if (!match) {
            return {
              verified: false,
              totalCasesTested: passedCases + 1,
              passedCases,
              smallStepCasesPassed,
              categoriesSummary,
              sampleCases,
              counterexample: {
                stage: o0.status === 'overflow' ? 'Overflow Guard Audit' : 'Small-Step Operational Semantics',
                inputs: [n],
                origOutcome: origStr,
                optOutcome: optStr,
                detail:
                  `Exact small-step semantics mismatch on (${target.name.replace(/\$i32$/, '')} ${n}): ` +
                  `original worker evaluates to ${origStr}, but rewritten Wasm evaluates to ${optStr}. ` +
                  (o0.status === 'overflow'
                    ? 'Every intermediate or final integer leaving [-1073741824, 1073741823] must execute `throw $i31_overflow` so the wrapper bails out cleanly to $Float.'
                    : 'Fix the recurrence, loop termination bound, or arithmetic precision so exact values match for large N.'),
              },
              durationMs: performance.now() - t0,
            };
          }

          passedCases++;
          smallStepCasesPassed++;
        }
      }
    }
  }

  // =========================================================================
  // LAYER 3: Native WasmGC Differential & Overflow-Boundary Oracle
  // =========================================================================
  const origInst = await instantiateWasmGC(origArtifact);
  const optInst = await instantiateWasmGC(optArtifact);

  const vectors = generateNativeTestVectors(arity, target.originalWat, rewrittenWat, target.watName);

  const invoke = (inst: Awaited<ReturnType<typeof instantiateWasmGC>>, args: number[]): { ok: boolean; text: string } => {
    try {
      const wasmArgs = args.map((n) => inst.jsToWasm(n));
      const res = inst.callExport(fnExport, ...wasmArgs);
      return { ok: true, text: inst.formatValue(res) };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { ok: false, text: `ERR(${msg})` };
    }
  };

  for (const vec of vectors) {
    const o0 = invoke(origInst, vec.inputs);
    const o1 = invoke(optInst, vec.inputs);
    const match = o0.ok === o1.ok && o0.text === o1.text;

    bumpCategory(vec.category, match);

    const record: VerificationCaseResult = {
      category: vec.category,
      inputs: vec.inputs,
      origOutcome: o0.text,
      optOutcome: o1.text,
      match,
    };

    if (sampleCases.length < 22 || !match) {
      sampleCases.push(record);
    }

    if (!match) {
      return {
        verified: false,
        totalCasesTested: passedCases + 1,
        passedCases,
        smallStepCasesPassed,
        categoriesSummary,
        sampleCases,
        counterexample: {
          stage: vec.category === 'overflow' ? 'Boundary & Overflow Oracle' : 'Native Execution',
          inputs: vec.inputs,
          origOutcome: o0.text,
          optOutcome: o1.text,
          detail: `Mismatch on (${target.name.replace(/\$i32$/, '')} ${vec.inputs.join(' ')}): original produced ${o0.text}, but rewritten Wasm produced ${o1.text}. Make sure 31-bit signed integer overflow (outside [-1073741824, 1073741823]) executes \`throw $i31_overflow\` so the caller bails out cleanly to $Float, and check base/negative cases.`,
        },
        durationMs: performance.now() - t0,
      };
    }

    passedCases++;
  }

  // Layer 3c: Full program main() entrypoint differential equivalence
  const mainOrig = origInst.runMain();
  const mainOpt = optInst.runMain();
  const mainMatch =
    mainOrig.ok === mainOpt.ok &&
    mainOrig.valueText === mainOpt.valueText &&
    mainOrig.stdout.join('') === mainOpt.stdout.join('');

  bumpCategory('entrypoint', mainMatch);

  sampleCases.push({
    category: 'entrypoint',
    inputs: [],
    origOutcome: mainOrig.ok ? mainOrig.valueText : `ERR(${mainOrig.error})`,
    optOutcome: mainOpt.ok ? mainOpt.valueText : `ERR(${mainOpt.error})`,
    match: mainMatch,
  });

  if (!mainMatch) {
    return {
      verified: false,
      totalCasesTested: passedCases + 1,
      passedCases,
      smallStepCasesPassed,
      categoriesSummary,
      sampleCases,
      counterexample: {
        stage: 'Entrypoint Equivalence',
        inputs: [],
        origOutcome: mainOrig.ok ? mainOrig.valueText : `ERR(${mainOrig.error})`,
        optOutcome: mainOpt.ok ? mainOpt.valueText : `ERR(${mainOpt.error})`,
        detail: `Program entrypoint main() diverged: original returned ${mainOrig.valueText}, rewritten returned ${mainOpt.valueText}.`,
      },
      durationMs: performance.now() - t0,
    };
  }

  passedCases++;

  return {
    verified: true,
    totalCasesTested: passedCases,
    passedCases,
    smallStepCasesPassed,
    categoriesSummary,
    sampleCases,
    durationMs: performance.now() - t0,
  };
}
