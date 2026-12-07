/**
 * Fuel-Bounded & Memoized Small-Step WebAssembly Stack-Machine Operational Semantics Interpreter
 *
 * Directly parses and executes Wasm 3.0 `i32-worker` WAT functions (both original O2-compiled
 * functions and LLM-rewritten candidates) with:
 *   - Exact 32-bit (`i32`) and 64-bit (`i64` via BigInt) Wasm arithmetic, shifts, rotations, and traps
 *   - Exact structured control flow (`block`, `loop`, `if`/`else`/`end`, `try_table`, `br`, `br_if`, `return`)
 *   - Proper tail calls (`return_call`) with O(1) frame reuse
 *   - Deterministic step budget (`maxSteps`) so diverging inputs (e.g. `even?(-1)`) terminate safely
 *   - Optional pure-function call memoization so exponential original functions (e.g. `fib(44)`, `fib(45)`)
 *     can be evaluated to exact ground truth in milliseconds without exponential blowup.
 */

import type { L7_WasmGCModule } from '../wasmgc/lower';

export type WasmSmallVal =
  | { kind: 'i32'; v: number }
  | { kind: 'i64'; v: bigint }
  | { kind: 'eqref'; v: string };

export type SmallStepOutcome =
  | { status: 'ok'; value: WasmSmallVal; steps: number }
  | { status: 'overflow'; steps: number }
  | { status: 'trap'; reason: string; steps: number }
  | { status: 'out_of_fuel'; steps: number };

interface TryTableCatch {
  kind: 'catch' | 'catch_ref' | 'catch_all' | 'catch_all_ref';
  tag?: string;
  depth: number;
}

interface ParsedInstr {
  op: string;
  arg?: string;
  argInt?: number;
  argBigInt?: bigint;
  label?: string;
  arity?: number; // block/loop/if/try_table result arity (0 or 1)
  catches?: TryTableCatch[]; // for 'try_table'
  elsePc?: number; // for 'if'
  endPc?: number;  // for 'block' | 'loop' | 'if' | 'try_table'
  startPc?: number; // for 'end' or 'loop'
}

export interface ParsedSmallStepFunc {
  watName: string;
  paramCount: number;
  localTypes: Array<'i32' | 'i64' | 'eqref'>;
  resultType: 'i32' | 'eqref';
  instrs: ParsedInstr[];
}

export interface SmallStepProgram {
  funcs: Map<string, ParsedSmallStepFunc>;
}

const I32_MIN = -2147483648;
const I64_MIN = -(1n << 63n);

function toI32(n: number): number {
  return n | 0;
}

function toU32(n: number): number {
  return n >>> 0;
}

function toI64(n: bigint): bigint {
  return BigInt.asIntN(64, n);
}

function toU64(n: bigint): bigint {
  return BigInt.asUintN(64, n);
}

function popcnt32(x: number): number {
  let u = x >>> 0;
  let c = 0;
  while (u !== 0) {
    u &= u - 1;
    c++;
  }
  return c;
}

function ctz32(x: number): number {
  const u = x >>> 0;
  if (u === 0) return 32;
  return 31 - Math.clz32(u & -u);
}

function clz64(x: bigint): bigint {
  let u = toU64(x);
  if (u === 0n) return 64n;
  let n = 0n;
  for (let bit = 63n; bit >= 0n; bit--) {
    if (((u >> bit) & 1n) !== 0n) break;
    n++;
  }
  return n;
}

function ctz64(x: bigint): bigint {
  let u = toU64(x);
  if (u === 0n) return 64n;
  let n = 0n;
  while ((u & 1n) === 0n) {
    u >>= 1n;
    n++;
  }
  return n;
}

function popcnt64(x: bigint): bigint {
  let u = toU64(x);
  let c = 0n;
  while (u !== 0n) {
    u &= u - 1n;
    c++;
  }
  return c;
}

function stripComment(line: string): string {
  const idx = line.indexOf(';;');
  return (idx >= 0 ? line.slice(0, idx) : line).trim();
}

export function parseWatFunctionForSmallStep(fullWat: string): ParsedSmallStepFunc | null {
  const lines = fullWat.split('\n').map(stripComment).filter((l) => l.length > 0);
  if (lines.length === 0) return null;

  const header = lines[0];
  const nameMatch = header.match(/^\(func\s+(\$[^\s()]+)/);
  if (!nameMatch) return null;
  const watName = nameMatch[1];

  const localIndex = new Map<string, number>();
  const localTypes: Array<'i32' | 'i64' | 'eqref'> = [];

  // Parse (param $name type) from header
  const paramRe = /\(param\s+(?:(\$[^\s()]+)\s+)?(i32|i64|eqref)\)/g;
  let pm: RegExpExecArray | null;
  let paramIdx = 0;
  while ((pm = paramRe.exec(header)) !== null) {
    const pName = pm[1] ?? `$p${paramIdx}`;
    const pType = pm[2] as 'i32' | 'i64' | 'eqref';
    localIndex.set(pName, paramIdx);
    localIndex.set(pName.replace(/^\$/, ''), paramIdx);
    const stripped = pName.replace(/_\d+$/, '');
    if (!localIndex.has(stripped)) localIndex.set(stripped, paramIdx);
    localTypes.push(pType);
    paramIdx++;
  }
  const paramCount = paramIdx;

  const resultMatch = header.match(/\(result\s+(i32|eqref)\)/);
  const resultType: 'i32' | 'eqref' = (resultMatch?.[1] as 'i32' | 'eqref') ?? 'i32';

  // Parse body lines: (local ...) declarations + flat instructions
  const rawBodyLines: string[] = [];
  for (let i = 1; i < lines.length; i++) {
    let line = lines[i];
    if (line === ')') continue;
    // Strip trailing ')' on last line if attached
    if (i === lines.length - 1 && line.endsWith(')') && !line.startsWith('(')) {
      line = line.slice(0, -1).trim();
      if (!line) continue;
    }
    const locMatch = line.match(/^\(local\s+(?:(\$[^\s()]+)\s+)?(i32|i64|eqref)\)$/);
    if (locMatch) {
      const idx = localTypes.length;
      const lName = locMatch[1] ?? `$l${idx}`;
      const lType = locMatch[2] as 'i32' | 'i64' | 'eqref';
      localIndex.set(lName, idx);
      localIndex.set(lName.replace(/^\$/, ''), idx);
      localTypes.push(lType);
      continue;
    }
    rawBodyLines.push(line);
  }

  // Parse instructions and resolve labels / structured control flow
  const instrs: ParsedInstr[] = [];
  interface BlockFrame {
    op: 'block' | 'loop' | 'if' | 'try_table';
    startPc: number;
    label?: string;
    elsePc?: number;
  }
  const cfStack: BlockFrame[] = [];

  const resolveLocal = (tok: string): number | null => {
    if (/^\d+$/.test(tok)) return Number(tok);
    const exact = localIndex.get(tok);
    if (exact !== undefined) return exact;
    const withDollar = tok.startsWith('$') ? tok : `$${tok}`;
    return localIndex.get(withDollar) ?? null;
  };

  for (const line of rawBodyLines) {
    const sp = line.search(/\s/);
    const op = sp === -1 ? line : line.slice(0, sp);
    const rest = sp === -1 ? '' : line.slice(sp + 1).trim();

    const resolveLabelDepth = (target: string): number | null => {
      if (/^\d+$/.test(target)) return Number(target);
      for (let k = cfStack.length - 1; k >= 0; k--) {
        if (cfStack[k].label === target) {
          return cfStack.length - 1 - k;
        }
      }
      return null;
    };

    if (op === 'block' || op === 'loop' || op === 'if' || op === 'try_table') {
      const lblMatch = rest.match(/^(\$[^\s()]+)/);
      const label = lblMatch ? lblMatch[1] : undefined;
      const arity = /\(\s*result\s+(?:i32|i64|eqref)\s*\)/.test(rest) ? 1 : 0;
      let catches: TryTableCatch[] | undefined;
      if (op === 'try_table') {
        // Wasm 3.0: catch target depths resolve against the ENCLOSING cfStack (before pushing try_table)
        catches = [];
        const catchRe = /\(\s*(catch_all_ref|catch_all|catch_ref|catch)\s+([^()]+)\)/g;
        let cm: RegExpExecArray | null;
        while ((cm = catchRe.exec(rest)) !== null) {
          const kind = cm[1] as TryTableCatch['kind'];
          const toks = cm[2].trim().split(/\s+/);
          if (kind === 'catch_all' || kind === 'catch_all_ref') {
            if (toks.length !== 1) return null;
            const depth = resolveLabelDepth(toks[0]);
            if (depth === null) return null;
            catches.push({ kind, depth });
          } else {
            if (toks.length !== 2) return null;
            const depth = resolveLabelDepth(toks[1]);
            if (depth === null) return null;
            catches.push({ kind, tag: toks[0], depth });
          }
        }
      }
      const startPc = instrs.length;
      instrs.push({ op, label, arity, catches, startPc });
      cfStack.push({ op, startPc, label });
      continue;
    }

    if (op === 'else') {
      const top = cfStack[cfStack.length - 1];
      if (!top || top.op !== 'if') return null;
      const elsePc = instrs.length;
      top.elsePc = elsePc;
      instrs[top.startPc].elsePc = elsePc;
      instrs.push({ op: 'else', startPc: top.startPc });
      continue;
    }

    if (op === 'end') {
      const top = cfStack.pop();
      if (!top) return null;
      const endPc = instrs.length;
      instrs[top.startPc].endPc = endPc;
      if (top.elsePc !== undefined) {
        instrs[top.elsePc].endPc = endPc;
      }
      instrs.push({ op: 'end', startPc: top.startPc });
      continue;
    }

    if (op === 'br' || op === 'br_if') {
      let depth: number;
      if (/^\d+$/.test(rest)) {
        depth = Number(rest);
      } else {
        // Resolve named label against cfStack from innermost outward
        let foundDepth = -1;
        for (let k = cfStack.length - 1; k >= 0; k--) {
          if (cfStack[k].label === rest) {
            foundDepth = cfStack.length - 1 - k;
            break;
          }
        }
        if (foundDepth < 0) return null;
        depth = foundDepth;
      }
      instrs.push({ op, argInt: depth });
      continue;
    }

    if (op === 'i32.const') {
      const n = Number(rest);
      if (!Number.isFinite(n)) return null;
      instrs.push({ op, argInt: toI32(n) });
      continue;
    }

    if (op === 'i64.const') {
      try {
        instrs.push({ op, argBigInt: toI64(BigInt(rest)) });
      } catch {
        return null;
      }
      continue;
    }

    if (op === 'local.get' || op === 'local.set' || op === 'local.tee') {
      const idx = resolveLocal(rest);
      if (idx === null) return null;
      instrs.push({ op, argInt: idx });
      continue;
    }

    if (op === 'global.get' || op === 'global.set' || op === 'call' || op === 'return_call' || op === 'throw') {
      instrs.push({ op, arg: rest });
      continue;
    }

    // Zero-arg Wasm instruction
    instrs.push({ op });
  }

  if (cfStack.length !== 0) return null;

  return {
    watName,
    paramCount,
    localTypes,
    resultType,
    instrs,
  };
}

export function buildSmallStepProgram(
  l7: L7_WasmGCModule,
  overrideWat?: { watName: string; fullWat: string }
): SmallStepProgram | null {
  const funcs = new Map<string, ParsedSmallStepFunc>();

  for (const f of l7.functions) {
    if (f.kind !== 'i32-worker') continue;
    const header = `(func ${f.watName} ${f.watParams.join(' ')} ${f.watResults.join(' ')}`;
    const locLines = f.locals.map((l) => `  (local ${l.name.startsWith('$') ? l.name : '$' + l.name} ${l.watType})`);
    const bodyLines = f.watLines.map((l) => `  ${l}`);
    const fullWat = [header, ...locLines, ...bodyLines, ')'].join('\n');
    const parsed = parseWatFunctionForSmallStep(fullWat);
    if (parsed) {
      funcs.set(parsed.watName, parsed);
    }
  }

  if (overrideWat) {
    const parsedOverride = parseWatFunctionForSmallStep(overrideWat.fullWat);
    if (!parsedOverride) return null;
    funcs.set(overrideWat.watName, parsedOverride);
  }

  return { funcs };
}

export function formatSmallVal(v: WasmSmallVal): string {
  if (v.kind === 'i32') return String(v.v);
  if (v.kind === 'i64') return `${v.v}n`;
  if (v.v === '$g_true') return 'true';
  if (v.v === '$g_false') return 'false';
  if (v.v === '$g_nil') return '()';
  return v.v;
}

export function formatSmallOutcome(out: SmallStepOutcome): string {
  switch (out.status) {
    case 'ok':
      return formatSmallVal(out.value);
    case 'overflow':
      return 'THROW($i31_overflow)';
    case 'trap':
      return `TRAP(${out.reason})`;
    case 'out_of_fuel':
      return 'OUT_OF_FUEL';
  }
}

interface LabelEntry {
  kind: 'block' | 'loop' | 'if' | 'try_table';
  arity: number;
  stackHeight: number;
  targetPc: number; // jump pc on branch (startPc + 1 for loop, endPc + 1 for block/if/try_table)
  endPc: number;
  catches?: TryTableCatch[];
}

function programHasSideEffects(program: SmallStepProgram): boolean {
  for (const fn of program.funcs.values()) {
    for (const ins of fn.instrs) {
      if (ins.op === 'global.set') return true;
    }
  }
  return false;
}

interface CallFrame {
  fn: ParsedSmallStepFunc;
  pc: number;
  locals: WasmSmallVal[];
  stack: WasmSmallVal[];
  labels: LabelEntry[];
  memoKey?: string;
}

function makeDefaultLocal(t: 'i32' | 'i64' | 'eqref'): WasmSmallVal {
  if (t === 'i32') return { kind: 'i32', v: 0 };
  if (t === 'i64') return { kind: 'i64', v: 0n };
  return { kind: 'eqref', v: '$g_nil' };
}

function createFrame(
  fn: ParsedSmallStepFunc,
  args: number[],
  memoize: boolean
): CallFrame {
  const locals: WasmSmallVal[] = fn.localTypes.map((t, i) =>
    i < args.length ? { kind: 'i32', v: toI32(args[i]) } : makeDefaultLocal(t)
  );
  return {
    fn,
    pc: 0,
    locals,
    stack: [],
    labels: [],
    memoKey: memoize ? `${fn.watName}:${args.join(',')}` : undefined,
  };
}

/**
 * Execute a parsed Wasm `i32-worker` function under exact fuel-bounded small-step semantics.
 */
export function runSmallStepWasm(
  program: SmallStepProgram,
  entryWatName: string,
  args: number[],
  options?: { maxSteps?: number; memoize?: boolean; memoCache?: Map<string, SmallStepOutcome> }
): SmallStepOutcome {
  const maxSteps = options?.maxSteps ?? 40_000;
  const memoize = Boolean(options?.memoize) && !programHasSideEffects(program);
  const memoCache = memoize ? (options?.memoCache ?? new Map<string, SmallStepOutcome>()) : undefined;

  const entryFn = program.funcs.get(entryWatName);
  if (!entryFn) {
    return { status: 'trap', reason: `missing function ${entryWatName}`, steps: 0 };
  }

  const rootKey = `${entryWatName}:${args.join(',')}`;
  if (memoCache && memoCache.has(rootKey)) {
    return memoCache.get(rootKey)!;
  }

  const callStack: CallFrame[] = [createFrame(entryFn, args, memoize)];
  let steps = 0;

  const popI32 = (st: WasmSmallVal[]): number => {
    const top = st.pop();
    if (!top || top.kind !== 'i32') throw new Error('stack type error: expected i32');
    return top.v;
  };

  const popI64 = (st: WasmSmallVal[]): bigint => {
    const top = st.pop();
    if (!top || top.kind !== 'i64') throw new Error('stack type error: expected i64');
    return top.v;
  };

  const doBranch = (frame: CallFrame, depth: number) => {
    if (depth >= frame.labels.length) {
      // Branching out of the function itself = return
      frame.pc = frame.fn.instrs.length;
      return;
    }
    const targetIdx = frame.labels.length - 1 - depth;
    const lbl = frame.labels[targetIdx];
    const preserveCount = lbl.kind === 'loop' ? 0 : lbl.arity;
    const preserved = preserveCount > 0 ? frame.stack.slice(frame.stack.length - preserveCount) : [];
    frame.stack.length = lbl.stackHeight;
    for (const v of preserved) frame.stack.push(v);

    if (lbl.kind === 'loop') {
      // Keep the loop label active and jump back to first instruction inside loop
      frame.labels.length = targetIdx + 1;
      frame.pc = lbl.targetPc;
    } else {
      // Exit block/if/try_table and pop its label
      frame.labels.length = targetIdx;
      frame.pc = lbl.targetPc;
    }
  };

  /**
   * Unwind callStack & labels to the innermost enclosing `try_table` matching `tag`.
   * Returns `null` if caught (control transferred to catch target), or a terminal
   * `SmallStepOutcome` if the exception escapes the entire call stack uncaught.
   */
  const dispatchThrow = (tag: string, payload?: WasmSmallVal): SmallStepOutcome | null => {
    for (let fi = callStack.length - 1; fi >= 0; fi--) {
      const f = callStack[fi];
      for (let li = f.labels.length - 1; li >= 0; li--) {
        const lbl = f.labels[li];
        if (lbl.kind !== 'try_table' || !lbl.catches || lbl.catches.length === 0) continue;
        for (const c of lbl.catches) {
          const matches =
            c.kind === 'catch_all' ||
            c.kind === 'catch_all_ref' ||
            c.tag === tag;
          if (!matches) continue;

          // Unwind to this frame and pop try_table + any inner labels
          callStack.length = fi + 1;
          f.labels.length = li;
          f.stack.length = lbl.stackHeight;
          if ((c.kind === 'catch' || c.kind === 'catch_ref') && payload !== undefined) {
            f.stack.push(payload);
          }
          doBranch(f, c.depth);
          return null;
        }
      }
    }

    // Uncaught exception escapes top-level call
    if (tag === '$i31_overflow') {
      if (memoCache) {
        for (const f of callStack) {
          if (f.memoKey) memoCache.set(f.memoKey, { status: 'overflow', steps: 1 });
        }
      }
      return { status: 'overflow', steps };
    }
    return { status: 'trap', reason: `throw ${tag}`, steps };
  };

  try {
    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1];

      // Function finished?
      if (frame.pc >= frame.fn.instrs.length) {
        const retVal = frame.stack.pop() ?? makeDefaultLocal(frame.fn.resultType);
        callStack.pop();
        if (memoCache && frame.memoKey) {
          memoCache.set(frame.memoKey, { status: 'ok', value: retVal, steps: 1 });
        }
        if (callStack.length === 0) {
          return { status: 'ok', value: retVal, steps };
        }
        callStack[callStack.length - 1].stack.push(retVal);
        continue;
      }

      if (++steps > maxSteps) {
        return { status: 'out_of_fuel', steps };
      }

      const ins = frame.fn.instrs[frame.pc];
      const st = frame.stack;

      switch (ins.op) {
        case 'nop':
          frame.pc++;
          break;
        case 'unreachable':
          return { status: 'trap', reason: 'unreachable', steps };
        case 'drop':
          st.pop();
          frame.pc++;
          break;
        case 'select': {
          const cond = popI32(st);
          const v2 = st.pop()!;
          const v1 = st.pop()!;
          st.push(cond !== 0 ? v1 : v2);
          frame.pc++;
          break;
        }
        case 'i32.const':
          st.push({ kind: 'i32', v: ins.argInt! });
          frame.pc++;
          break;
        case 'i64.const':
          st.push({ kind: 'i64', v: ins.argBigInt! });
          frame.pc++;
          break;
        case 'local.get':
          st.push(frame.locals[ins.argInt!]);
          frame.pc++;
          break;
        case 'local.set':
          frame.locals[ins.argInt!] = st.pop()!;
          frame.pc++;
          break;
        case 'local.tee':
          frame.locals[ins.argInt!] = st[st.length - 1];
          frame.pc++;
          break;
        case 'global.get':
          st.push({ kind: 'eqref', v: ins.arg! });
          frame.pc++;
          break;

        // Structured control flow
        case 'block':
        case 'try_table':
          frame.labels.push({
            kind: ins.op,
            arity: ins.arity ?? 0,
            stackHeight: st.length,
            targetPc: ins.endPc! + 1,
            endPc: ins.endPc!,
            catches: ins.catches,
          });
          frame.pc++;
          break;
        case 'loop':
          frame.labels.push({
            kind: 'loop',
            arity: ins.arity ?? 0,
            stackHeight: st.length,
            targetPc: frame.pc + 1,
            endPc: ins.endPc!,
          });
          frame.pc++;
          break;
        case 'if': {
          const cond = popI32(st);
          if (cond !== 0) {
            frame.labels.push({
              kind: 'if',
              arity: ins.arity ?? 0,
              stackHeight: st.length,
              targetPc: ins.endPc! + 1,
              endPc: ins.endPc!,
            });
            frame.pc++;
          } else if (ins.elsePc !== undefined) {
            frame.labels.push({
              kind: 'if',
              arity: ins.arity ?? 0,
              stackHeight: st.length,
              targetPc: ins.endPc! + 1,
              endPc: ins.endPc!,
            });
            frame.pc = ins.elsePc + 1;
          } else {
            frame.pc = ins.endPc! + 1;
          }
          break;
        }
        case 'else': {
          // Reached end of true-branch of `if`: pop label and jump past `end`
          frame.labels.pop();
          frame.pc = ins.endPc! + 1;
          break;
        }
        case 'end': {
          frame.labels.pop();
          frame.pc++;
          break;
        }
        case 'br':
          doBranch(frame, ins.argInt!);
          break;
        case 'br_if': {
          const cond = popI32(st);
          if (cond !== 0) {
            doBranch(frame, ins.argInt!);
          } else {
            frame.pc++;
          }
          break;
        }
        case 'return':
          frame.pc = frame.fn.instrs.length;
          break;

        // Calls & Tail Calls
        case 'call':
        case 'return_call': {
          const callee = program.funcs.get(ins.arg!);
          if (!callee) {
            return { status: 'trap', reason: `unsupported call target ${ins.arg}`, steps };
          }
          const callArgs = new Array<number>(callee.paramCount);
          for (let i = callee.paramCount - 1; i >= 0; i--) {
            callArgs[i] = popI32(st);
          }
          const cKey = `${callee.watName}:${callArgs.join(',')}`;
          if (memoCache && memoCache.has(cKey)) {
            const cached = memoCache.get(cKey)!;
            if (cached.status === 'overflow') {
              const uncaught = dispatchThrow('$i31_overflow');
              if (uncaught) return uncaught;
              break;
            }
            if (cached.status === 'ok') {
              if (ins.op === 'return_call') {
                st.push(cached.value);
                frame.pc = frame.fn.instrs.length;
              } else {
                st.push(cached.value);
                frame.pc++;
              }
              break;
            }
          }

          if (ins.op === 'return_call') {
            // Tail call reuses the current stack frame (preserving memoKey only on non-tail or updating cleanly)
            const nextFrame = createFrame(callee, callArgs, memoize);
            callStack[callStack.length - 1] = nextFrame;
          } else {
            frame.pc++;
            if (callStack.length > 4096) {
              return { status: 'out_of_fuel', steps };
            }
            callStack.push(createFrame(callee, callArgs, memoize));
          }
          break;
        }

        case 'throw': {
          const tag = ins.arg!;
          // `$shen_err` carries 1 eqref payload; `$i31_overflow` carries 0 params
          const payload = tag === '$shen_err' ? (st.pop() ?? { kind: 'eqref', v: '$shen_err' }) : undefined;
          const uncaught = dispatchThrow(tag, payload);
          if (uncaught) return uncaught;
          break;
        }

        // i32 comparisons
        case 'i32.eqz': st.push({ kind: 'i32', v: popI32(st) === 0 ? 1 : 0 }); frame.pc++; break;
        case 'i32.eq': { const b = popI32(st), a = popI32(st); st.push({ kind: 'i32', v: a === b ? 1 : 0 }); frame.pc++; break; }
        case 'i32.ne': { const b = popI32(st), a = popI32(st); st.push({ kind: 'i32', v: a !== b ? 1 : 0 }); frame.pc++; break; }
        case 'i32.lt_s': { const b = popI32(st), a = popI32(st); st.push({ kind: 'i32', v: a < b ? 1 : 0 }); frame.pc++; break; }
        case 'i32.lt_u': { const b = popI32(st), a = popI32(st); st.push({ kind: 'i32', v: toU32(a) < toU32(b) ? 1 : 0 }); frame.pc++; break; }
        case 'i32.gt_s': { const b = popI32(st), a = popI32(st); st.push({ kind: 'i32', v: a > b ? 1 : 0 }); frame.pc++; break; }
        case 'i32.gt_u': { const b = popI32(st), a = popI32(st); st.push({ kind: 'i32', v: toU32(a) > toU32(b) ? 1 : 0 }); frame.pc++; break; }
        case 'i32.le_s': { const b = popI32(st), a = popI32(st); st.push({ kind: 'i32', v: a <= b ? 1 : 0 }); frame.pc++; break; }
        case 'i32.le_u': { const b = popI32(st), a = popI32(st); st.push({ kind: 'i32', v: toU32(a) <= toU32(b) ? 1 : 0 }); frame.pc++; break; }
        case 'i32.ge_s': { const b = popI32(st), a = popI32(st); st.push({ kind: 'i32', v: a >= b ? 1 : 0 }); frame.pc++; break; }
        case 'i32.ge_u': { const b = popI32(st), a = popI32(st); st.push({ kind: 'i32', v: toU32(a) >= toU32(b) ? 1 : 0 }); frame.pc++; break; }

        // i32 arithmetic & bitops
        case 'i32.clz': st.push({ kind: 'i32', v: Math.clz32(popI32(st)) }); frame.pc++; break;
        case 'i32.ctz': st.push({ kind: 'i32', v: ctz32(popI32(st)) }); frame.pc++; break;
        case 'i32.popcnt': st.push({ kind: 'i32', v: popcnt32(popI32(st)) }); frame.pc++; break;
        case 'i32.add': { const b = popI32(st), a = popI32(st); st.push({ kind: 'i32', v: toI32(a + b) }); frame.pc++; break; }
        case 'i32.sub': { const b = popI32(st), a = popI32(st); st.push({ kind: 'i32', v: toI32(a - b) }); frame.pc++; break; }
        case 'i32.mul': { const b = popI32(st), a = popI32(st); st.push({ kind: 'i32', v: Math.imul(a, b) }); frame.pc++; break; }
        case 'i32.div_s': {
          const b = popI32(st), a = popI32(st);
          if (b === 0) return { status: 'trap', reason: 'integer divide by zero', steps };
          if (a === I32_MIN && b === -1) return { status: 'trap', reason: 'integer overflow', steps };
          st.push({ kind: 'i32', v: toI32(Math.trunc(a / b)) });
          frame.pc++;
          break;
        }
        case 'i32.div_u': {
          const b = toU32(popI32(st)), a = toU32(popI32(st));
          if (b === 0) return { status: 'trap', reason: 'integer divide by zero', steps };
          st.push({ kind: 'i32', v: toI32(Math.trunc(a / b)) });
          frame.pc++;
          break;
        }
        case 'i32.rem_s': {
          const b = popI32(st), a = popI32(st);
          if (b === 0) return { status: 'trap', reason: 'integer divide by zero', steps };
          st.push({ kind: 'i32', v: toI32(a % b) });
          frame.pc++;
          break;
        }
        case 'i32.rem_u': {
          const b = toU32(popI32(st)), a = toU32(popI32(st));
          if (b === 0) return { status: 'trap', reason: 'integer divide by zero', steps };
          st.push({ kind: 'i32', v: toI32(a % b) });
          frame.pc++;
          break;
        }
        case 'i32.and': { const b = popI32(st), a = popI32(st); st.push({ kind: 'i32', v: a & b }); frame.pc++; break; }
        case 'i32.or': { const b = popI32(st), a = popI32(st); st.push({ kind: 'i32', v: a | b }); frame.pc++; break; }
        case 'i32.xor': { const b = popI32(st), a = popI32(st); st.push({ kind: 'i32', v: a ^ b }); frame.pc++; break; }
        case 'i32.shl': { const b = popI32(st), a = popI32(st); st.push({ kind: 'i32', v: a << (b & 31) }); frame.pc++; break; }
        case 'i32.shr_s': { const b = popI32(st), a = popI32(st); st.push({ kind: 'i32', v: a >> (b & 31) }); frame.pc++; break; }
        case 'i32.shr_u': { const b = popI32(st), a = popI32(st); st.push({ kind: 'i32', v: toI32(a >>> (b & 31)) }); frame.pc++; break; }
        case 'i32.rotl': { const b = popI32(st) & 31, a = toU32(popI32(st)); st.push({ kind: 'i32', v: toI32((a << b) | (a >>> ((32 - b) & 31))) }); frame.pc++; break; }
        case 'i32.rotr': { const b = popI32(st) & 31, a = toU32(popI32(st)); st.push({ kind: 'i32', v: toI32((a >>> b) | (a << ((32 - b) & 31))) }); frame.pc++; break; }

        // i64 comparisons
        case 'i64.eqz': st.push({ kind: 'i32', v: popI64(st) === 0n ? 1 : 0 }); frame.pc++; break;
        case 'i64.eq': { const b = popI64(st), a = popI64(st); st.push({ kind: 'i32', v: a === b ? 1 : 0 }); frame.pc++; break; }
        case 'i64.ne': { const b = popI64(st), a = popI64(st); st.push({ kind: 'i32', v: a !== b ? 1 : 0 }); frame.pc++; break; }
        case 'i64.lt_s': { const b = popI64(st), a = popI64(st); st.push({ kind: 'i32', v: a < b ? 1 : 0 }); frame.pc++; break; }
        case 'i64.lt_u': { const b = popI64(st), a = popI64(st); st.push({ kind: 'i32', v: toU64(a) < toU64(b) ? 1 : 0 }); frame.pc++; break; }
        case 'i64.gt_s': { const b = popI64(st), a = popI64(st); st.push({ kind: 'i32', v: a > b ? 1 : 0 }); frame.pc++; break; }
        case 'i64.gt_u': { const b = popI64(st), a = popI64(st); st.push({ kind: 'i32', v: toU64(a) > toU64(b) ? 1 : 0 }); frame.pc++; break; }
        case 'i64.le_s': { const b = popI64(st), a = popI64(st); st.push({ kind: 'i32', v: a <= b ? 1 : 0 }); frame.pc++; break; }
        case 'i64.le_u': { const b = popI64(st), a = popI64(st); st.push({ kind: 'i32', v: toU64(a) <= toU64(b) ? 1 : 0 }); frame.pc++; break; }
        case 'i64.ge_s': { const b = popI64(st), a = popI64(st); st.push({ kind: 'i32', v: a >= b ? 1 : 0 }); frame.pc++; break; }
        case 'i64.ge_u': { const b = popI64(st), a = popI64(st); st.push({ kind: 'i32', v: toU64(a) >= toU64(b) ? 1 : 0 }); frame.pc++; break; }

        // i64 arithmetic & bitops
        case 'i64.clz': st.push({ kind: 'i64', v: clz64(popI64(st)) }); frame.pc++; break;
        case 'i64.ctz': st.push({ kind: 'i64', v: ctz64(popI64(st)) }); frame.pc++; break;
        case 'i64.popcnt': st.push({ kind: 'i64', v: popcnt64(popI64(st)) }); frame.pc++; break;
        case 'i64.add': { const b = popI64(st), a = popI64(st); st.push({ kind: 'i64', v: toI64(a + b) }); frame.pc++; break; }
        case 'i64.sub': { const b = popI64(st), a = popI64(st); st.push({ kind: 'i64', v: toI64(a - b) }); frame.pc++; break; }
        case 'i64.mul': { const b = popI64(st), a = popI64(st); st.push({ kind: 'i64', v: toI64(a * b) }); frame.pc++; break; }
        case 'i64.div_s': {
          const b = popI64(st), a = popI64(st);
          if (b === 0n) return { status: 'trap', reason: 'integer divide by zero', steps };
          if (a === I64_MIN && b === -1n) return { status: 'trap', reason: 'integer overflow', steps };
          st.push({ kind: 'i64', v: toI64(a / b) });
          frame.pc++;
          break;
        }
        case 'i64.div_u': {
          const b = toU64(popI64(st)), a = toU64(popI64(st));
          if (b === 0n) return { status: 'trap', reason: 'integer divide by zero', steps };
          st.push({ kind: 'i64', v: toI64(a / b) });
          frame.pc++;
          break;
        }
        case 'i64.rem_s': {
          const b = popI64(st), a = popI64(st);
          if (b === 0n) return { status: 'trap', reason: 'integer divide by zero', steps };
          st.push({ kind: 'i64', v: toI64(a % b) });
          frame.pc++;
          break;
        }
        case 'i64.rem_u': {
          const b = toU64(popI64(st)), a = toU64(popI64(st));
          if (b === 0n) return { status: 'trap', reason: 'integer divide by zero', steps };
          st.push({ kind: 'i64', v: toI64(a % b) });
          frame.pc++;
          break;
        }
        case 'i64.and': { const b = popI64(st), a = popI64(st); st.push({ kind: 'i64', v: toI64(a & b) }); frame.pc++; break; }
        case 'i64.or': { const b = popI64(st), a = popI64(st); st.push({ kind: 'i64', v: toI64(a | b) }); frame.pc++; break; }
        case 'i64.xor': { const b = popI64(st), a = popI64(st); st.push({ kind: 'i64', v: toI64(a ^ b) }); frame.pc++; break; }
        case 'i64.shl': { const b = popI64(st) & 63n, a = popI64(st); st.push({ kind: 'i64', v: toI64(a << b) }); frame.pc++; break; }
        case 'i64.shr_s': { const b = popI64(st) & 63n, a = popI64(st); st.push({ kind: 'i64', v: toI64(a >> b) }); frame.pc++; break; }
        case 'i64.shr_u': { const b = popI64(st) & 63n, a = toU64(popI64(st)); st.push({ kind: 'i64', v: toI64(a >> b) }); frame.pc++; break; }
        case 'i64.rotl': { const b = popI64(st) & 63n, a = toU64(popI64(st)); st.push({ kind: 'i64', v: toI64((a << b) | (a >> ((64n - b) & 63n))) }); frame.pc++; break; }
        case 'i64.rotr': { const b = popI64(st) & 63n, a = toU64(popI64(st)); st.push({ kind: 'i64', v: toI64((a >> b) | (a << ((64n - b) & 63n))) }); frame.pc++; break; }

        // Conversions
        case 'i32.wrap_i64': st.push({ kind: 'i32', v: toI32(Number(BigInt.asIntN(32, popI64(st)))) }); frame.pc++; break;
        case 'i64.extend_i32_s': st.push({ kind: 'i64', v: BigInt(popI32(st)) }); frame.pc++; break;
        case 'i64.extend_i32_u': st.push({ kind: 'i64', v: BigInt(toU32(popI32(st))) }); frame.pc++; break;

        default:
          return { status: 'trap', reason: `unhandled small-step op "${ins.op}"`, steps };
      }
    }

    return { status: 'trap', reason: 'empty call stack', steps };
  } catch (e) {
    return { status: 'trap', reason: e instanceof Error ? e.message : String(e), steps };
  }
}
