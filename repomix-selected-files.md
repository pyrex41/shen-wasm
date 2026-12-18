This file is a merged representation of a subset of the codebase, containing specifically included files, combined into a single document by Repomix.

# File Summary

## Purpose
This file contains a packed representation of a subset of the repository's contents that is considered the most important context.
It is designed to be easily consumable by AI systems for analysis, code review,
or other automated processes.

## File Format
The content is organized as follows:
1. This summary section
2. Repository information
3. Directory structure
4. Repository files (if enabled)
5. Multiple file entries, each consisting of:
  a. A header with the file path (## File: path/to/file)
  b. The full contents of the file in a code block

## Usage Guidelines
- This file should be treated as read-only. Any changes should be made to the
  original repository files, not this packed version.
- When processing this file, use the file path to distinguish
  between different files in the repository.
- Be aware that this file may contain sensitive information. Handle it with
  the same level of security as you would the original repository.

## Notes
- Some files may have been excluded based on .gitignore rules and Repomix's configuration
- Binary files are not included in this packed representation. Please refer to the Repository Structure section for a complete list of file paths, including binary files
- Only files matching these patterns are included: .env.example, server.ts, src/App.tsx, src/compiler/nanopass/ast.ts, src/compiler/nanopass/passes.ts, src/compiler/nanopass/reader.ts, src/compiler/superopt/cegis.ts, src/compiler/superopt/smallStep.ts, src/compiler/superopt/verifier.ts, src/compiler/wasmgc/binary.ts, src/compiler/wasmgc/lower.ts, src/compiler/wasmgc/runtime.ts, src/components/CompilerWorkbench.tsx, src/components/SuperoptView.tsx
- Files matching patterns in .gitignore are excluded
- Files matching default ignore patterns are excluded
- Files are sorted by Git change count (files with more changes are at the bottom)

# Directory Structure
```
src/
  compiler/
    nanopass/
      ast.ts
      passes.ts
      reader.ts
    superopt/
      cegis.ts
      smallStep.ts
      verifier.ts
    wasmgc/
      binary.ts
      lower.ts
      runtime.ts
  components/
    CompilerWorkbench.tsx
    SuperoptView.tsx
  App.tsx
.env.example
server.ts
```

# Files

## File: src/compiler/superopt/smallStep.ts
```typescript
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

interface ParsedInstr {
  op: string;
  arg?: string;
  argInt?: number;
  argBigInt?: bigint;
  label?: string;
  arity?: number; // block/loop/if/try_table result arity (0 or 1)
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

    if (op === 'block' || op === 'loop' || op === 'if' || op === 'try_table') {
      const lblMatch = rest.match(/^(\$[^\s()]+)/);
      const label = lblMatch ? lblMatch[1] : undefined;
      const arity = /\(\s*result\s+(?:i32|i64|eqref)\s*\)/.test(rest) ? 1 : 0;
      const startPc = instrs.length;
      instrs.push({ op, label, arity, startPc });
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

    if (op === 'global.get' || op === 'call' || op === 'return_call' || op === 'throw') {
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
  const memoize = options?.memoize ?? false;
  const memoCache = options?.memoCache ?? (memoize ? new Map<string, SmallStepOutcome>() : undefined);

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
              // Propagate overflow upward and memoize caller frames too
              if (memoCache && frame.memoKey) memoCache.set(frame.memoKey, { status: 'overflow', steps: 1 });
              return { status: 'overflow', steps };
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
          if (ins.arg === '$i31_overflow') {
            if (memoCache) {
              for (const f of callStack) {
                if (f.memoKey) memoCache.set(f.memoKey, { status: 'overflow', steps: 1 });
              }
            }
            return { status: 'overflow', steps };
          }
          return { status: 'trap', reason: `throw ${ins.arg}`, steps };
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
```

## File: .env.example
```
# GEMINI_API_KEY: Required for Gemini AI API calls.
# AI Studio automatically injects this at runtime from user secrets.
# Users configure this via the Secrets panel in the AI Studio UI.
GEMINI_API_KEY="MY_GEMINI_API_KEY"

# APP_URL: The URL where this applet is hosted.
# AI Studio automatically injects this at runtime with the Cloud Run service URL.
# Used for self-referential links, OAuth callbacks, and API endpoints.
APP_URL="MY_APP_URL"
```

## File: src/compiler/nanopass/ast.ts
```typescript
/**
 * Nanopass IR AST Definitions for Shen / KLambda -> WasmGC
 *
 * Each language level (L0 through L6) is a distinct, strictly typed AST
 * enforcing structural invariants verified at every pass boundary.
 */

export interface PrimMeta {
  name: string;
  arity: number;
  pure: boolean;
  category:
    | 'arithmetic'
    | 'comparison'
    | 'cons'
    | 'vector'
    | 'string'
    | 'symbol'
    | 'global'
    | 'error'
    | 'predicate'
    | 'io-eval';
  wasmgcLowering: string;
}

export const KL_PRIMITIVES: Record<string, PrimMeta> = {
  // Arithmetic
  '+': { name: '+', arity: 2, pure: true, category: 'arithmetic', wasmgcLowering: 'i31 fast-path i32.add / $Float f64.add' },
  '-': { name: '-', arity: 2, pure: true, category: 'arithmetic', wasmgcLowering: 'i31 fast-path i32.sub / $Float f64.sub' },
  '*': { name: '*', arity: 2, pure: true, category: 'arithmetic', wasmgcLowering: 'f64.mul -> i31ref if exact int else $Float (overflow-safe)' },
  '/': { name: '/', arity: 2, pure: true, category: 'arithmetic', wasmgcLowering: 'f64.div -> i31ref if exact int else $Float' },

  // Comparisons
  '=': { name: '=', arity: 2, pure: true, category: 'comparison', wasmgcLowering: 'ref.eq fast-path / recursive structural $rt_eq' },
  '<': { name: '<', arity: 2, pure: true, category: 'comparison', wasmgcLowering: 'i31 fast-path i32.lt_s / f64.lt' },
  '>': { name: '>', arity: 2, pure: true, category: 'comparison', wasmgcLowering: 'i31 fast-path i32.gt_s / f64.gt' },
  '<=': { name: '<=', arity: 2, pure: true, category: 'comparison', wasmgcLowering: 'i31 fast-path i32.le_s / f64.le' },
  '>=': { name: '>=', arity: 2, pure: true, category: 'comparison', wasmgcLowering: 'i31 fast-path i32.ge_s / f64.ge' },

  // Cons cells (WasmGC $Cons struct)
  cons: { name: 'cons', arity: 2, pure: true, category: 'cons', wasmgcLowering: 'struct.new $Cons' },
  hd: { name: 'hd', arity: 1, pure: false, category: 'cons', wasmgcLowering: 'ref.cast (ref $Cons); struct.get $Cons 0' },
  tl: { name: 'tl', arity: 1, pure: false, category: 'cons', wasmgcLowering: 'ref.cast (ref $Cons); struct.get $Cons 1' },
  'cons?': { name: 'cons?', arity: 1, pure: true, category: 'predicate', wasmgcLowering: 'ref.test (ref $Cons)' },

  // Absvectors (WasmGC $Vec mutable array)
  absvector: { name: 'absvector', arity: 1, pure: false, category: 'vector', wasmgcLowering: 'array.new $Vec ($g_nil, len)' },
  '<-address': { name: '<-address', arity: 2, pure: false, category: 'vector', wasmgcLowering: 'ref.cast (ref $Vec); array.get $Vec' },
  'address->': { name: 'address->', arity: 3, pure: false, category: 'vector', wasmgcLowering: 'ref.cast (ref $Vec); array.set $Vec; return vec' },
  'absvector?': { name: 'absvector?', arity: 1, pure: true, category: 'predicate', wasmgcLowering: 'ref.test (ref $Vec)' },

  // Type predicates
  'number?': { name: 'number?', arity: 1, pure: true, category: 'predicate', wasmgcLowering: 'ref.test (ref i31) | ref.test (ref $Float)' },
  'string?': { name: 'string?', arity: 1, pure: true, category: 'predicate', wasmgcLowering: 'ref.test (ref $Str)' },
  'symbol?': { name: 'symbol?', arity: 1, pure: true, category: 'predicate', wasmgcLowering: 'ref.test (ref $Sym)' },
  'empty?': { name: 'empty?', arity: 1, pure: true, category: 'predicate', wasmgcLowering: 'ref.eq $g_nil' },

  // Strings (WasmGC $Str wrapping JS externref)
  cn: { name: 'cn', arity: 2, pure: true, category: 'string', wasmgcLowering: 'host.str_cn (externref)' },
  pos: { name: 'pos', arity: 2, pure: false, category: 'string', wasmgcLowering: 'host.str_pos (externref, i32)' },
  tlstr: { name: 'tlstr', arity: 1, pure: false, category: 'string', wasmgcLowering: 'host.str_tlstr (externref)' },
  hdstr: { name: 'hdstr', arity: 1, pure: false, category: 'string', wasmgcLowering: 'host.str_pos (externref, 0)' },
  str: { name: 'str', arity: 1, pure: true, category: 'string', wasmgcLowering: 'host.val_to_str' },
  'string->n': { name: 'string->n', arity: 1, pure: false, category: 'string', wasmgcLowering: 'host.str_to_n -> ref.i31' },
  'n->string': { name: 'n->string', arity: 1, pure: false, category: 'string', wasmgcLowering: 'host.n_to_str -> $Str' },

  // Symbols & Dual-Namespace Globals
  intern: { name: 'intern', arity: 1, pure: true, category: 'symbol', wasmgcLowering: 'host.intern -> struct.new $Sym' },
  set: { name: 'set', arity: 2, pure: false, category: 'global', wasmgcLowering: 'host.global_set (dual namespace)' },
  value: { name: 'value', arity: 1, pure: false, category: 'global', wasmgcLowering: 'host.global_get (dual namespace)' },

  // Error handling
  'simple-error': { name: 'simple-error', arity: 1, pure: false, category: 'error', wasmgcLowering: 'host.simple_error (throw)' },
  'error-to-string': { name: 'error-to-string', arity: 1, pure: true, category: 'error', wasmgcLowering: 'ref.cast (ref $Err); struct.get $Err 0 -> $Str' },

  // Thunk / eval / time / streams
  thaw: { name: 'thaw', arity: 1, pure: false, category: 'io-eval', wasmgcLowering: 'call_ref $Fn1 (thunk, $g_nil)' },
  'eval-kl': { name: 'eval-kl', arity: 1, pure: false, category: 'io-eval', wasmgcLowering: 'host.eval_kl (hybrid interpreter)' },
  'get-time': { name: 'get-time', arity: 1, pure: false, category: 'io-eval', wasmgcLowering: 'host.get_time -> $Float' },
  'write-byte': { name: 'write-byte', arity: 2, pure: false, category: 'io-eval', wasmgcLowering: 'host.write_byte' },
  'read-byte': { name: 'read-byte', arity: 1, pure: false, category: 'io-eval', wasmgcLowering: 'host.read_byte' },
  open: { name: 'open', arity: 2, pure: false, category: 'io-eval', wasmgcLowering: 'host.open_stream' },
  close: { name: 'close', arity: 1, pure: false, category: 'io-eval', wasmgcLowering: 'host.close_stream' },
  'pr': { name: 'pr', arity: 2, pure: false, category: 'io-eval', wasmgcLowering: 'host.pr' },
};

// ============================================================================
// L0: KL-Src (Full KLambda Surface Syntax)
// ============================================================================

export type L0_Expr =
  | { tag: 'Num'; value: number }
  | { tag: 'Str'; value: string }
  | { tag: 'Bool'; value: boolean }
  | { tag: 'Nil' }
  | { tag: 'Sym'; name: string }
  | { tag: 'If'; test: L0_Expr; conseq: L0_Expr; alt: L0_Expr }
  | { tag: 'Cond'; clauses: Array<{ test: L0_Expr; body: L0_Expr }> }
  | { tag: 'And'; left: L0_Expr; right: L0_Expr }
  | { tag: 'Or'; left: L0_Expr; right: L0_Expr }
  | { tag: 'Do'; first: L0_Expr; second: L0_Expr }
  | { tag: 'Let'; name: string; init: L0_Expr; body: L0_Expr }
  | { tag: 'Lambda'; param: string; body: L0_Expr }
  | { tag: 'Freeze'; body: L0_Expr }
  | { tag: 'TrapError'; body: L0_Expr; handler: L0_Expr }
  | { tag: 'App'; fn: L0_Expr; args: L0_Expr[] };

export interface L0_Defun {
  tag: 'Defun';
  name: string;
  params: string[];
  body: L0_Expr;
}

export interface L0_Program {
  lang: 'L0: KL-Src';
  defuns: L0_Defun[];
  topExprs: L0_Expr[];
}

// ============================================================================
// L1: KL-Core (Control & Sugar Eliminated: no cond, and, or, freeze, do)
// ============================================================================

export type L1_Expr =
  | { tag: 'Num'; value: number }
  | { tag: 'Str'; value: string }
  | { tag: 'Bool'; value: boolean }
  | { tag: 'Nil' }
  | { tag: 'Sym'; name: string }
  | { tag: 'If'; test: L1_Expr; conseq: L1_Expr; alt: L1_Expr }
  | { tag: 'Let'; name: string; init: L1_Expr; body: L1_Expr }
  | { tag: 'Lambda'; param: string; body: L1_Expr }
  | { tag: 'TrapError'; body: L1_Expr; handler: L1_Expr }
  | { tag: 'App'; fn: L1_Expr; args: L1_Expr[] };

export interface L1_Defun {
  tag: 'Defun';
  name: string;
  params: string[];
  body: L1_Expr;
}

export interface L1_Program {
  lang: 'L1: KL-Core';
  defuns: L1_Defun[];
  topExprs: L1_Expr[];
}

// ============================================================================
// L2: KL-Alpha (Dual-Namespace Resolved & Alpha-Renamed)
// ============================================================================

export type L2_Expr =
  | { tag: 'Num'; value: number }
  | { tag: 'Str'; value: string }
  | { tag: 'Bool'; value: boolean }
  | { tag: 'Nil' }
  | { tag: 'SymLit'; name: string }
  | { tag: 'VarRef'; name: string }
  | { tag: 'FnRef'; name: string; arity: number }
  | { tag: 'If'; test: L2_Expr; conseq: L2_Expr; alt: L2_Expr }
  | { tag: 'Let'; name: string; init: L2_Expr; body: L2_Expr }
  | { tag: 'Lambda'; param: string; body: L2_Expr }
  | { tag: 'TrapError'; body: L2_Expr; handler: L2_Expr }
  | { tag: 'PrimCall'; prim: string; args: L2_Expr[] }
  | { tag: 'DirectCall'; fn: string; args: L2_Expr[] }
  | { tag: 'DynCall'; callee: L2_Expr; args: L2_Expr[] };

export interface L2_Defun {
  tag: 'Defun';
  name: string;
  params: string[];
  body: L2_Expr;
}

export interface L2_Program {
  lang: 'L2: KL-Alpha';
  defuns: L2_Defun[];
  topExprs: L2_Expr[];
  externalFns: Record<string, number>; // Unresolved defuns (e.g. compiling single kernel .kl file)
}

export type CompileOptLevel = 'O0' | 'O2';

// ============================================================================
// L3: KL-Closed (Closure-Converted & Lambda-Lifted: ZERO nested lambdas)
// ============================================================================

export type L3_Expr =
  | { tag: 'Num'; value: number }
  | { tag: 'Str'; value: string }
  | { tag: 'Bool'; value: boolean }
  | { tag: 'Nil' }
  | { tag: 'SymLit'; name: string }
  | { tag: 'VarRef'; name: string }
  | { tag: 'EnvRef'; index: number; origName: string }
  | { tag: 'MakeClosure'; fnId: string; captures: L3_Expr[] }
  | { tag: 'If'; test: L3_Expr; conseq: L3_Expr; alt: L3_Expr }
  | { tag: 'Let'; name: string; init: L3_Expr; body: L3_Expr }
  | { tag: 'TrapCall'; thunk: L3_Expr; handler: L3_Expr }
  | { tag: 'TryInline'; body: L3_Expr; errVar: string | null; handlerBody?: L3_Expr; handlerExpr?: L3_Expr }
  | { tag: 'PrimCall'; prim: string; args: L3_Expr[] }
  | { tag: 'DirectCall'; fn: string; args: L3_Expr[] }
  | { tag: 'ClosureCall'; callee: L3_Expr; arg: L3_Expr };

export interface L3_Function {
  tag: 'Fn';
  name: string;
  kind: 'defun' | 'lambda' | 'thunk' | 'curry-adapter' | 'entry';
  hasEnv: boolean;
  params: string[];
  body: L3_Expr;
}

export interface L3_Program {
  lang: 'L3: KL-Closed';
  functions: L3_Function[];
  externalFns: Record<string, number>;
}

// ============================================================================
// L4: KL-Tail (Tail-Call Annotated for return_call / return_call_ref)
// ============================================================================

export type L4_Expr =
  | { tag: 'Num'; value: number }
  | { tag: 'Str'; value: string }
  | { tag: 'Bool'; value: boolean }
  | { tag: 'Nil' }
  | { tag: 'SymLit'; name: string }
  | { tag: 'VarRef'; name: string }
  | { tag: 'EnvRef'; index: number; origName: string }
  | { tag: 'MakeClosure'; fnId: string; captures: L4_Expr[] }
  | { tag: 'If'; test: L4_Expr; conseq: L4_Expr; alt: L4_Expr }
  | { tag: 'Let'; name: string; init: L4_Expr; body: L4_Expr }
  | { tag: 'TrapCall'; thunk: L4_Expr; handler: L4_Expr }
  | { tag: 'TryInline'; body: L4_Expr; errVar: string | null; handlerBody?: L4_Expr; handlerExpr?: L4_Expr }
  | { tag: 'PrimCall'; prim: string; args: L4_Expr[] }
  | { tag: 'DirectCall'; fn: string; args: L4_Expr[]; tail: boolean }
  | { tag: 'ClosureCall'; callee: L4_Expr; arg: L4_Expr; tail: boolean };

export interface L4_Function {
  tag: 'Fn';
  name: string;
  kind: 'defun' | 'lambda' | 'thunk' | 'curry-adapter' | 'entry';
  hasEnv: boolean;
  params: string[];
  body: L4_Expr;
}

export interface L4_Program {
  lang: 'L4: KL-Tail';
  functions: L4_Function[];
  externalFns: Record<string, number>;
}

// ============================================================================
// L5: KL-ANF (Administrative Normal Form: every operand is an Atom)
// ============================================================================

export type L5_Atom =
  | { tag: 'Num'; value: number }
  | { tag: 'Str'; value: string }
  | { tag: 'Bool'; value: boolean }
  | { tag: 'Nil' }
  | { tag: 'SymLit'; name: string }
  | { tag: 'VarRef'; name: string }
  | { tag: 'EnvRef'; index: number; origName: string };

export type L5_CExpr =
  | { tag: 'Atom'; atom: L5_Atom }
  | { tag: 'MakeClosure'; fnId: string; captures: L5_Atom[] }
  | { tag: 'TrapCall'; thunk: L5_Atom; handler: L5_Atom }
  | { tag: 'TryInline'; body: L5_AExpr; errVar: string | null; handlerBody?: L5_AExpr; handlerExpr?: L5_Atom }
  | { tag: 'PrimCall'; prim: string; args: L5_Atom[] }
  | { tag: 'DirectCall'; fn: string; args: L5_Atom[]; tail: boolean }
  | { tag: 'ClosureCall'; callee: L5_Atom; arg: L5_Atom; tail: boolean }
  | { tag: 'If'; test: L5_Atom; conseq: L5_AExpr; alt: L5_AExpr };

export type L5_AExpr =
  | { tag: 'Halt'; expr: L5_CExpr }
  | { tag: 'Let'; name: string; init: L5_CExpr; body: L5_AExpr };

export interface L5_Function {
  tag: 'Fn';
  name: string;
  kind: 'defun' | 'lambda' | 'thunk' | 'curry-adapter' | 'entry';
  hasEnv: boolean;
  params: string[];
  body: L5_AExpr;
}

export interface L5_Program {
  lang: 'L5: KL-ANF';
  functions: L5_Function[];
  externalFns: Record<string, number>;
}

// ============================================================================
// L6: KL-Opt (Peephole Optimized: EqFast, Unboxed IfTest, TryInline, i32 Workers)
// ============================================================================

export type L6_Atom = L5_Atom;

export type L6_Test =
  | { kind: 'Atom'; atom: L6_Atom }
  | { kind: 'EqFast'; left: L6_Atom; right: L6_Atom; reason: 'nil' | 'bool' | 'sym' | 'i31' }
  | { kind: 'PrimTest'; prim: string; args: L6_Atom[] };

export type L6_CExpr =
  | { tag: 'Atom'; atom: L6_Atom }
  | { tag: 'MakeClosure'; fnId: string; captures: L6_Atom[] }
  | { tag: 'TrapCall'; thunk: L6_Atom; handler: L6_Atom }
  | { tag: 'TryInline'; body: L6_AExpr; errVar: string | null; handlerBody?: L6_AExpr; handlerExpr?: L6_Atom }
  | { tag: 'EqFast'; left: L6_Atom; right: L6_Atom; reason: 'nil' | 'bool' | 'sym' | 'i31' }
  | { tag: 'PrimCall'; prim: string; args: L6_Atom[] }
  | { tag: 'DirectCall'; fn: string; args: L6_Atom[]; tail: boolean }
  | { tag: 'ClosureCall'; callee: L6_Atom; arg: L6_Atom; tail: boolean }
  | { tag: 'If'; test: L6_Test; conseq: L6_AExpr; alt: L6_AExpr };

export type L6_AExpr =
  | { tag: 'Halt'; expr: L6_CExpr }
  | { tag: 'Let'; name: string; init: L6_CExpr; body: L6_AExpr };

export interface I32WorkerSpec {
  fnName: string;
  paramNames: string[];
  returnKind: 'i32' | 'eqref';
}

export interface L6_Function {
  tag: 'Fn';
  name: string;
  kind: 'defun' | 'lambda' | 'thunk' | 'curry-adapter' | 'entry';
  hasEnv: boolean;
  params: string[];
  body: L6_AExpr;
}

export interface L6_Program {
  lang: 'L6: KL-Opt';
  optLevel: CompileOptLevel;
  functions: L6_Function[];
  externalFns: Record<string, number>;
  i32Workers: Record<string, I32WorkerSpec>;
  optStats: {
    constFolded: number;
    eqSpecialized: number;
    branchesFused: number;
    inlineTryTables: number;
    i32WorkersGenerated: number;
    deadLetsEliminated: number;
  };
}
```

## File: src/compiler/nanopass/passes.ts
```typescript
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
        case 'App':
          return { tag: 'App', fn: desugar(e.fn), args: e.args.map(desugar) };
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
          const resolvedArgs = e.args.map((a) => resolve(a, env));
          if (e.fn.tag === 'Sym') {
            const symName = e.fn.name;
            const boundVar = env.get(symName);
            if (boundVar !== undefined) {
              return { tag: 'DynCall', callee: { tag: 'VarRef', name: boundVar }, args: resolvedArgs };
            }
            // Explicit (defun ...) definitions in the program take precedence over standalone
            // KL_PRIMITIVES fallbacks (e.g., Shen 43.7 kernel definitions of symbol?, empty?, hdstr, pr).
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

    const defuns = prog.defuns.map((d) => {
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
        body: resolve(d.body, env),
      };
    });

    const topExprs = prog.topExprs.map((e) => resolve(e, new Map()));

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
    transform(prog) {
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
  '<', '>', '<=', '>=', '=', 'cons?', 'absvector?', 'string?', 'symbol?', 'number?', 'empty?',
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
  if (a.tag === 'Num' && isSmallInt(a.value)) return 'i31';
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

function usesVarInAExpr(a: L6_AExpr, name: string): boolean {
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

      function spliceLetContinuation(chosen: L6_AExpr, bindName: string, cont: L6_AExpr): L6_AExpr {
        if (chosen.tag === 'Halt') {
          return { tag: 'Let', name: bindName, init: chosen.expr, body: cont };
        }
        return {
          tag: 'Let',
          name: chosen.name,
          init: chosen.init,
          body: spliceLetContinuation(chosen.body, bindName, cont),
        };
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
          constFolded++;
          const chosen = optA(a.init.test.value ? a.init.conseq : a.init.alt);
          const rest = optA(a.body);
          return spliceLetContinuation(chosen, a.name, rest);
        }
        const init = optC(a.init);
        const body = optA(a.body);

        // O2 Optimization: Fuse unboxed boolean test directly into If!
        // Pattern: (let t <EqFast | BoolPrimCall> (Halt (If (Atom t) conseq alt)))
        //   where t is NOT used inside conseq or alt!
        if (
          optLevel === 'O2' &&
          body.tag === 'Halt' &&
          body.expr.tag === 'If' &&
          body.expr.test.kind === 'Atom' &&
          body.expr.test.atom.tag === 'VarRef' &&
          body.expr.test.atom.name === a.name &&
          !usesVarInAExpr(body.expr.conseq, a.name) &&
          !usesVarInAExpr(body.expr.alt, a.name)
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
        if (isPureCExpr(init) && !usesVarInAExpr(body, a.name)) {
          deadLetsEliminated++;
          return body;
        }
        return { tag: 'Let', name: a.name, init, body };
      }

      const functions: L6_Function[] = prog.functions.map((f) => ({
        ...f,
        body: optA(f.body),
      }));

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
```

## File: src/compiler/nanopass/reader.ts
```typescript
/**
 * KLambda (and Shen Surface Subset) Reader -> L0: KL-Src
 *
 * Faithfully parses official Shen 43.7 `.kl` files, including:
 * - Multi-line string literals (as emitted by Shen's KLambda generator in dict.kl, declarations.kl, etc.)
 * - Escaped quotes inside strings
 * - Full Shen symbol identifier character set (<-address, address->, shen.dict->, *property-vector*, #type)
 * - Shen surface sugar when present: [a b c], [a | b], (/. x y body)
 */

import type { L0_Defun, L0_Expr, L0_Program } from './ast';

export type SExpr =
  | { type: 'num'; value: number }
  | { type: 'str'; value: string }
  | { type: 'sym'; name: string }
  | { type: 'list'; items: SExpr[] }
  | { type: 'bracket'; items: SExpr[] };

type Token =
  | { kind: 'lparen' | 'rparen' | 'lbrack' | 'rbrack'; pos: number }
  | { kind: 'str'; value: string; pos: number }
  | { kind: 'atom'; text: string; pos: number };

const DELIM = new Set(['(', ')', '[', ']', ' ', '\t', '\r', '\n', '"']);

export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = source.length;
  let atLineStart = true;

  while (i < n) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '\n') {
      i++;
      atLineStart = true;
      continue;
    }
    // Line comments: start-of-line `;`, `;;`, or Shen `\\`
    if (
      (ch === ';' && (atLineStart || (i + 1 < n && source[i + 1] === ';'))) ||
      (ch === '\\' && i + 1 < n && source[i + 1] === '\\')
    ) {
      while (i < n && source[i] !== '\n') i++;
      continue;
    }
    // Shen block comments \* ... *\
    if (ch === '\\' && i + 1 < n && source[i + 1] === '*') {
      i += 2;
      while (i + 1 < n && !(source[i] === '*' && source[i + 1] === '\\')) {
        if (source[i] === '\n') atLineStart = true;
        i++;
      }
      i += 2;
      continue;
    }
    atLineStart = false;
    if (ch === '(') {
      tokens.push({ kind: 'lparen', pos: i++ });
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen', pos: i++ });
      continue;
    }
    if (ch === '[') {
      tokens.push({ kind: 'lbrack', pos: i++ });
      continue;
    }
    if (ch === ']') {
      tokens.push({ kind: 'rbrack', pos: i++ });
      continue;
    }
    if (ch === '"') {
      const start = i++;
      let val = '';
      let closed = false;
      while (i < n) {
        const c = source[i];
        if (c === '"') {
          i++;
          closed = true;
          break;
        }
        // Per the official Shen KLambda spec, string literals contain raw characters
        // (including literal newlines and backslashes) until the next double quote.
        val += c;
        i++;
      }
      if (!closed) {
        throw new Error(`Unterminated string literal at offset ${start}`);
      }
      tokens.push({ kind: 'str', value: val, pos: start });
      continue;
    }

    const start = i;
    while (i < n && !DELIM.has(source[i])) {
      i++;
    }
    tokens.push({ kind: 'atom', text: source.slice(start, i), pos: start });
  }

  return tokens;
}

function isNumberLiteral(text: string): boolean {
  return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text);
}

export function parseSExprs(source: string): SExpr[] {
  const tokens = tokenize(source);
  let idx = 0;

  function parseOne(): SExpr {
    if (idx >= tokens.length) {
      throw new Error('Unexpected end of input while parsing S-expression');
    }
    const tok = tokens[idx++];
    if (tok.kind === 'lparen') {
      const items: SExpr[] = [];
      while (idx < tokens.length && tokens[idx].kind !== 'rparen') {
        items.push(parseOne());
      }
      if (idx >= tokens.length) {
        throw new Error(`Unclosed '(' starting at offset ${tok.pos}`);
      }
      idx++; // consume ')'
      return { type: 'list', items };
    }
    if (tok.kind === 'lbrack') {
      const items: SExpr[] = [];
      while (idx < tokens.length && tokens[idx].kind !== 'rbrack') {
        items.push(parseOne());
      }
      if (idx >= tokens.length) {
        throw new Error(`Unclosed '[' starting at offset ${tok.pos}`);
      }
      idx++; // consume ']'
      return { type: 'bracket', items };
    }
    if (tok.kind === 'rparen' || tok.kind === 'rbrack') {
      throw new Error(`Unexpected closing delimiter at offset ${tok.pos}`);
    }
    if (tok.kind === 'str') {
      return { type: 'str', value: tok.value };
    }
    if (tok.kind === 'atom') {
      if (isNumberLiteral(tok.text)) {
        return { type: 'num', value: Number(tok.text) };
      }
      return { type: 'sym', name: tok.text };
    }
    throw new Error(`Unexpected token kind at offset ${tok.pos}`);
  }

  const exprs: SExpr[] = [];
  while (idx < tokens.length) {
    exprs.push(parseOne());
  }
  return exprs;
}

function parseBracketList(items: SExpr[]): L0_Expr {
  if (items.length === 0) return { tag: 'Nil' };
  // Support Shen cons-bar notation: [a b | rest]
  const barIdx = items.findIndex((x) => x.type === 'sym' && x.name === '|');
  if (barIdx !== -1) {
    if (barIdx !== items.length - 2) {
      throw new Error('Invalid list bar syntax: expected exactly one tail expression after |');
    }
    let acc = sexprToL0(items[items.length - 1]);
    for (let i = barIdx - 1; i >= 0; i--) {
      acc = { tag: 'App', fn: { tag: 'Sym', name: 'cons' }, args: [sexprToL0(items[i]), acc] };
    }
    return acc;
  }
  let acc: L0_Expr = { tag: 'Nil' };
  for (let i = items.length - 1; i >= 0; i--) {
    acc = { tag: 'App', fn: { tag: 'Sym', name: 'cons' }, args: [sexprToL0(items[i]), acc] };
  }
  return acc;
}

export function sexprToL0(s: SExpr): L0_Expr {
  switch (s.type) {
    case 'num':
      return { tag: 'Num', value: s.value };
    case 'str':
      return { tag: 'Str', value: s.value };
    case 'bracket':
      return parseBracketList(s.items);
    case 'sym':
      if (s.name === 'true') return { tag: 'Bool', value: true };
      if (s.name === 'false') return { tag: 'Bool', value: false };
      return { tag: 'Sym', name: s.name };
    case 'list': {
      const items = s.items;
      if (items.length === 0) return { tag: 'Nil' };
      const head = items[0];
      if (head.type === 'sym') {
        switch (head.name) {
          case 'if': {
            if (items.length !== 4) {
              throw new Error(`'if' expects 3 arguments, got ${items.length - 1}`);
            }
            return {
              tag: 'If',
              test: sexprToL0(items[1]),
              conseq: sexprToL0(items[2]),
              alt: sexprToL0(items[3]),
            };
          }
          case 'cond': {
            const clauses = items.slice(1).map((c) => {
              if (c.type !== 'list' || c.items.length !== 2) {
                throw new Error('Each cond clause must be a 2-element list (test body)');
              }
              return { test: sexprToL0(c.items[0]), body: sexprToL0(c.items[1]) };
            });
            return { tag: 'Cond', clauses };
          }
          case 'and': {
            if (items.length !== 3) {
              throw new Error(`'and' expects 2 arguments, got ${items.length - 1}`);
            }
            return { tag: 'And', left: sexprToL0(items[1]), right: sexprToL0(items[2]) };
          }
          case 'or': {
            if (items.length !== 3) {
              throw new Error(`'or' expects 2 arguments, got ${items.length - 1}`);
            }
            return { tag: 'Or', left: sexprToL0(items[1]), right: sexprToL0(items[2]) };
          }
          case 'do': {
            if (items.length < 3) {
              throw new Error(`'do' expects at least 2 arguments`);
            }
            let acc = sexprToL0(items[items.length - 1]);
            for (let i = items.length - 2; i >= 1; i--) {
              acc = { tag: 'Do', first: sexprToL0(items[i]), second: acc };
            }
            return acc;
          }
          case 'let': {
            if (items.length !== 4 || items[1].type !== 'sym') {
              throw new Error(`'let' expects (let var init body)`);
            }
            return {
              tag: 'Let',
              name: items[1].name,
              init: sexprToL0(items[2]),
              body: sexprToL0(items[3]),
            };
          }
          case 'lambda':
          case '/.': {
            if (items.length < 3) {
              throw new Error(`'${head.name}' expects parameter(s) and body`);
            }
            // Support multi-param Shen /. sugar: (/. x y body) -> (lambda x (lambda y body))
            let body = sexprToL0(items[items.length - 1]);
            for (let i = items.length - 2; i >= 1; i--) {
              const p = items[i];
              if (p.type !== 'sym') {
                throw new Error(`Lambda parameter must be a symbol`);
              }
              body = { tag: 'Lambda', param: p.name, body };
            }
            return body;
          }
          case 'freeze': {
            if (items.length !== 2) {
              throw new Error(`'freeze' expects 1 argument`);
            }
            return { tag: 'Freeze', body: sexprToL0(items[1]) };
          }
          case 'trap-error': {
            if (items.length !== 3) {
              throw new Error(`'trap-error' expects 2 arguments`);
            }
            return {
              tag: 'TrapError',
              body: sexprToL0(items[1]),
              handler: sexprToL0(items[2]),
            };
          }
          case 'protect': {
            // Shen 43.7 (protect X) evaluates to X (used for quoting symbols)
            if (items.length !== 2) {
              throw new Error(`'protect' expects 1 argument`);
            }
            return sexprToL0(items[1]);
          }
        }
      }
      return {
        tag: 'App',
        fn: sexprToL0(head),
        args: items.slice(1).map(sexprToL0),
      };
    }
  }
}

export function readKLambda(source: string): L0_Program {
  const forms = parseSExprs(source);
  const defuns: L0_Defun[] = [];
  const topExprs: L0_Expr[] = [];

  for (const form of forms) {
    if (
      form.type === 'list' &&
      form.items.length === 4 &&
      form.items[0].type === 'sym' &&
      form.items[0].name === 'defun'
    ) {
      const nameNode = form.items[1];
      const paramsNode = form.items[2];
      if (nameNode.type !== 'sym') {
        throw new Error('defun name must be a symbol');
      }
      if (paramsNode.type !== 'list') {
        throw new Error(`defun ${nameNode.name} parameters must be a list`);
      }
      const params = paramsNode.items.map((p) => {
        if (p.type !== 'sym') {
          throw new Error(`defun ${nameNode.name} parameter must be a symbol`);
        }
        return p.name;
      });
      defuns.push({
        tag: 'Defun',
        name: nameNode.name,
        params,
        body: sexprToL0(form.items[3]),
      });
    } else {
      topExprs.push(sexprToL0(form));
    }
  }

  return {
    lang: 'L0: KL-Src',
    defuns,
    topExprs,
  };
}
```

## File: src/compiler/superopt/cegis.ts
```typescript
/**
 * Counterexample-Guided Inductive Synthesis (CEGIS) Superoptimization Loop
 *
 * Orchestrates:
 *   1. Server-side Gemini proposal of an idiosyncratic Wasm rewrite + Lean 4 proof obligations
 *   2. Direct Wasm binary assembly, L7 module patching, and WebAssembly.validate()
 *   3. Multi-layer differential & overflow-boundary equivalence verification
 *   4. Automatic counterexample feedback to Gemini for up to 3 repair rounds
 *   5. Live warmed-up native WasmGC benchmarking (O2 Baseline vs Verified Superopt)
 */

import { compileKLambdaToWasmGC } from '../pipeline';
import type { L8_WasmGCArtifact } from '../wasmgc/lower';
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
  lean4Theorem: string;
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
  proofObligations: ProofObligations;
  lean4Theorem: string;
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

export async function runCegisSuperopt(params: {
  programName: string;
  klambdaSource: string;
  targetFnName?: string;
  model?: string;
  maxAttempts?: number;
  apiBaseUrl?: string;
  onProgress?: (statusText: string, attemptsSoFar: CegisAttemptRecord[]) => void;
}): Promise<SuperoptSessionResult> {
  const {
    programName,
    klambdaSource,
    targetFnName,
    model,
    maxAttempts = 3,
    apiBaseUrl = '',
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

    const payload = (await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))) as {
      ok: boolean;
      model?: string;
      proposal?: SuperoptProposal;
      error?: string;
    };
    const llmMs = performance.now() - tLlm;

    if (!res.ok || !payload.ok || !payload.proposal) {
      return {
        ok: false,
        verified: false,
        target,
        attempts,
        error: payload.error ?? `Superopt API request failed with HTTP ${res.status}`,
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
        lean4Theorem: prop.lean4Theorem,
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
        lean4Theorem: prop.lean4Theorem,
        llmMs,
      });
      continue;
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
      proofObligations: prop.proofObligations,
      lean4Theorem: prop.lean4Theorem,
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
}): Promise<SuperoptSessionResult> {
  const { klambdaSource, targetFnName, rawBodyText } = params;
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
    overflowPreservation: 'Checked directly by Layer 2 small-step semantics & Layer 3 differential oracle.',
    steps: ['Assembled flat Wasm instructions and validated via WebAssembly.validate().', 'Checked negative/diverging and large-N overflow semantics in small-step interpreter.', 'Verified live differential equivalence and main() output against O2.'],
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
      lean4Theorem: '-- Skipped AI generation; manual rewrite checked locally by 3-layer verifier.',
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
      lean4Theorem: '-- Skipped AI generation; manual rewrite checked locally by 3-layer verifier.',
      llmMs: performance.now() - t0,
    };
    return { ok: true, verified: false, model: 'manual (offline)', target, attempts: [attempt] };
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
    proofObligations: emptyProof,
    lean4Theorem: '-- Skipped AI generation; manual rewrite verified locally by 3-layer verifier.',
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
```

## File: src/compiler/superopt/verifier.ts
```typescript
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

          const o1 = runSmallStepWasm(optProg, target.watName, [n], {
            maxSteps: 120_000,
            memoize: false,
          });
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
```

## File: src/compiler/wasmgc/binary.ts
```typescript
/**
 * Low-level WebAssembly GC (Wasm 3.0) Binary Encoder & Opcode Constants
 *
 * Zero-dependency binary serializer targeting V8 / SpiderMonkey / Wasmtime WasmGC + Tail Calls.
 */

export const VAL = {
  I32: 0x7f,
  I64: 0x7e,
  F32: 0x7d,
  F64: 0x7c,
  FUNCREF: 0x70,
  EXTERNREF: 0x6f,
  ANYREF: 0x6e,
  EQREF: 0x6d,
  I31REF: 0x6c,
  STRUCTREF: 0x6b,
  ARRAYREF: 0x6a,
  REF_NULL: 0x63,
  REF: 0x64,
} as const;

export const HEAP = {
  FUNC: 0x70,
  EXTERN: 0x6f,
  ANY: 0x6e,
  EQ: 0x6d,
  I31: 0x6c,
  STRUCT: 0x6b,
  ARRAY: 0x6a,
} as const;

export const OP = {
  UNREACHABLE: 0x00,
  NOP: 0x01,
  BLOCK: 0x02,
  LOOP: 0x03,
  IF: 0x04,
  ELSE: 0x05,
  THROW: 0x08,
  END: 0x0b,
  BR: 0x0c,
  BR_IF: 0x0d,
  RETURN: 0x0f,
  CALL: 0x10,
  RETURN_CALL: 0x12,
  CALL_REF: 0x14,
  RETURN_CALL_REF: 0x15,
  DROP: 0x1a,
  TRY_TABLE: 0x1f,
  LOCAL_GET: 0x20,
  LOCAL_SET: 0x21,
  LOCAL_TEE: 0x22,
  GLOBAL_GET: 0x23,
  GLOBAL_SET: 0x24,
  I32_CONST: 0x41,
  F64_CONST: 0x44,
  I32_EQZ: 0x45,
  I32_EQ: 0x46,
  I32_NE: 0x47,
  I32_LT_S: 0x48,
  I32_LT_U: 0x49,
  I32_GT_S: 0x4a,
  I32_LE_S: 0x4c,
  I32_GE_S: 0x4e,
  F64_EQ: 0x61,
  F64_NE: 0x62,
  F64_LT: 0x63,
  F64_GT: 0x64,
  F64_LE: 0x65,
  F64_GE: 0x66,
  I32_ADD: 0x6a,
  I32_SUB: 0x6b,
  I32_MUL: 0x6c,
  I32_AND: 0x71,
  I32_OR: 0x72,
  I32_SHL: 0x74,
  I32_SHR_S: 0x75,
  F64_TRUNC: 0x9d,
  F64_ADD: 0xa0,
  F64_SUB: 0xa1,
  F64_MUL: 0xa2,
  F64_DIV: 0xa3,
  I32_TRUNC_F64_S: 0xaa,
  F64_CONVERT_I32_S: 0xb7,
  REF_NULL: 0xd0,
  REF_IS_NULL: 0xd1,
  REF_FUNC: 0xd2,
  REF_EQ: 0xd3,
  GC_PREFIX: 0xfb,
} as const;

export const GC = {
  STRUCT_NEW: 0x00,
  STRUCT_NEW_DEFAULT: 0x01,
  STRUCT_GET: 0x02,
  STRUCT_SET: 0x05,
  ARRAY_NEW: 0x06,
  ARRAY_NEW_DEFAULT: 0x07,
  ARRAY_NEW_FIXED: 0x08,
  ARRAY_GET: 0x0b,
  ARRAY_SET: 0x0e,
  ARRAY_LEN: 0x0f,
  REF_TEST: 0x14,
  REF_TEST_NULL: 0x15,
  REF_CAST: 0x16,
  REF_CAST_NULL: 0x17,
  ANY_CONVERT_EXTERN: 0x1a,
  EXTERN_CONVERT_ANY: 0x1b,
  REF_I31: 0x1c,
  I31_GET_S: 0x1d,
  I31_GET_U: 0x1e,
} as const;

export function uleb128(value: number): number[] {
  let v = value >>> 0;
  const out: number[] = [];
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

export function sleb128(value: number): number[] {
  let v = Math.trunc(value);
  const out: number[] = [];
  let more = true;
  while (more) {
    let byte = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0)) {
      more = false;
    } else {
      byte |= 0x80;
    }
    out.push(byte);
  }
  return out;
}

export function encodeF64(value: number): number[] {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, value, true);
  return Array.from(new Uint8Array(buf));
}

const utf8Encoder = new TextEncoder();

export function encodeName(str: string): number[] {
  const bytes = Array.from(utf8Encoder.encode(str));
  return [...uleb128(bytes.length), ...bytes];
}

export function encodeSection(id: number, payload: number[]): number[] {
  if (payload.length === 0) return [];
  return [id, ...uleb128(payload.length), ...payload];
}

export function encodeVec(items: number[][]): number[] {
  const out: number[] = [...uleb128(items.length)];
  for (const item of items) {
    out.push(...item);
  }
  return out;
}

export function refNullType(typeIdx: number): number[] {
  return [VAL.REF_NULL, ...sleb128(typeIdx)];
}

export function refType(typeIdx: number): number[] {
  return [VAL.REF, ...sleb128(typeIdx)];
}

export function formatHexDump(bytes: Uint8Array, maxBytes = 512): string {
  const limit = Math.min(bytes.length, maxBytes);
  const lines: string[] = [];
  for (let offset = 0; offset < limit; offset += 16) {
    const slice = bytes.slice(offset, Math.min(offset + 16, limit));
    const hex = Array.from(slice)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(' ')
      .padEnd(47, ' ');
    const ascii = Array.from(slice)
      .map((b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : '.'))
      .join('');
    lines.push(`${offset.toString(16).padStart(6, '0')}  ${hex}  |${ascii}|`);
  }
  if (bytes.length > maxBytes) {
    lines.push(`... (${bytes.length - maxBytes} more bytes; total ${bytes.length} bytes)`);
  }
  return lines.join('\n');
}
```

## File: src/compiler/wasmgc/lower.ts
```typescript
/**
 * Passes 7 & 8: WasmGC Lowering & Binary + WAT Emission (O0 Baseline & O2 Optimized)
 *
 * O2 Profile-Guided Optimizations:
 * 1. Native Wasm 3.0 Exception Handling (Tag section 0x0D, try_table 0x1F, throw 0x08)
 *    — eliminates JS boundary crossing & closure thunk allocation on trap-error.
 * 2. Unboxed Boolean Branch Fusion — emits raw i32 comparisons / ref.eq / ref.test
 *    directly into `if` with zero $js_get_bool / $rt_is_true boxing round-trips.
 * 3. Inline i31ref Fast-Path Arithmetic (+, -) with 2-shift overflow guards.
 * 4. Scoped Cons-Cell Cast Sharing (hd/tl CSE) — eliminates duplicate ref.cast (ref $Cons).
 * 5. Sound Unboxed i32 Worker Specialization — pure register i32 recursion for numeric
 *    SCCs (fib, even?/odd?, etc.) with zero-cost entry guard & overflow bailout to eqref.
 */

import type {
  CompileOptLevel,
  I32WorkerSpec,
  L6_AExpr,
  L6_Atom,
  L6_CExpr,
  L6_Function,
  L6_Program,
  L6_Test,
} from '../nanopass/ast';
import type { LanguageSpec, Nanopass, PassMetrics } from '../nanopass/framework';
import {
  encodeF64,
  encodeName,
  encodeSection,
  encodeVec,
  GC,
  HEAP,
  OP,
  refNullType,
  sleb128,
  uleb128,
  VAL,
} from './binary';

export const TYPE_IDX = {
  NIL: 0,      // (struct)
  BOOL: 1,     // (struct (field i32))
  FLOAT: 2,    // (struct (field f64))
  SYM: 3,      // (struct (field i32))
  STR: 4,      // (struct (field externref))
  CONS: 5,     // (struct (field (mut eqref)) (field (mut eqref)))
  VEC: 6,      // (array (mut eqref))
  ENV: 7,      // (array (mut eqref))
  FN1: 8,      // (func (param (ref null $Env) eqref) (result eqref))
  CLOSURE: 9,  // (struct (field (ref null $Fn1)) (field (ref null $Env)))
  ERR: 10,     // (struct (field externref))
} as const;

export const TAG_IDX = {
  SHEN_ERR: 0,     // (tag $shen_err (param eqref))
  I31_OVERFLOW: 1, // (tag $i31_overflow)
} as const;

export interface WasmImport {
  module: string;
  name: string;
  sigKey: string;
  params: number[][];
  results: number[][];
  watParams: string[];
  watResults: string[];
}

export interface WasmFuncDef {
  name: string;
  watName: string;
  exportName?: string;
  kind: 'runtime' | 'bridge' | 'defun' | 'lambda' | 'thunk' | 'curry-adapter' | 'entry' | 'i32-worker';
  params: number[][];
  results: number[][];
  watParams: string[];
  watResults: string[];
  locals: Array<{ type: number[]; watType: string; name: string }>;
  bodyBytes: number[];
  watLines: string[];
  referencedAsFuncref: boolean;
}

export interface L7_WasmGCModule {
  lang: 'L7: WasmGC-IR';
  optLevel: CompileOptLevel;
  symbols: string[];
  strings: string[];
  imports: WasmImport[];
  functions: WasmFuncDef[];
  externalFns: Record<string, number>;
  stats: {
    structTypes: number;
    arrayTypes: number;
    tailCallInstructions: number;
    closureAllocations: number;
    eqFastInstructions: number;
    tryTableCount: number;
    i32WorkerCount: number;
    consCastsEliminated: number;
    instructionCount: number;
  };
}

export interface L8_WasmGCArtifact {
  lang: 'L8: WasmGC Binary';
  optLevel: CompileOptLevel;
  binary: Uint8Array;
  wat: string;
  valid: boolean;
  validationError: string | null;
  symbols: string[];
  strings: string[];
  exports: string[];
  externalFns: Record<string, number>;
  stats: {
    binaryBytes: number;
    watLines: number;
    fnCount: number;
    tailCalls: number;
    closures: number;
    eqFastOps: number;
    tryTables: number;
    i32Workers: number;
    consCastsEliminated: number;
  };
}

function sanitizeWatName(s: string): string {
  return '$' + s.replace(/[^a-zA-Z0-9_.-]/g, (c) => '_' + c.charCodeAt(0).toString(16));
}

function isI31Int(v: number): boolean {
  return Number.isInteger(v) && v >= -1073741824 && v <= 1073741823;
}

// ============================================================================
// PASS 7: lower-to-wasmgc-ir (L6: KL-Opt -> L7: WasmGC-IR)
// ============================================================================

const L7_SPEC: LanguageSpec<L7_WasmGCModule> = {
  id: 'L7',
  name: 'WasmGC-IR',
  summary: 'Typed WebAssembly 3.0 GC instructions with native try_table exceptions, fused i32 branches, inline i31 fast-paths, and unboxed i32 workers.',
  grammar: [
    'HeapTypes ::= $Nil | $Bool | $Float | $Sym | $Str | $Cons | $Vec | $Env | $Fn1 | $Closure | $Err',
    'Tags      ::= (tag $shen_err (param eqref)) | (tag $i31_overflow)',
    'Instr     ::= ref.i31 | i31.get_s | struct.new | struct.get | array.new | array.get | array.set',
    '            | ref.test | ref.cast | ref.eq | return_call | return_call_ref | try_table | throw',
  ],
  removedForms: ['Lisp/ANF AST nodes'],
  addedForms: ['Typed WasmGC Heap Structs/Arrays', 'Wasm 3.0 try_table / throw', 'Unboxed i32 Workers'],
  verify(ir) {
    if (ir.functions.length === 0) {
      throw new Error('L7 invariant violated: module has no functions');
    }
    if (!ir.functions.some((f) => f.exportName === 'main')) {
      throw new Error('L7 invariant violated: missing exported main entry function');
    }
  },
};

export const pass7LowerToWasmGC: Nanopass<L6_Program, L7_WasmGCModule> = {
  id: 'lower-wasmgc',
  index: 7,
  name: 'Lower to WasmGC IR',
  summary: 'Maps Shen values onto WasmGC structs/arrays/i31ref, emitting native try_table exceptions, fused i32 branches, inline i31 arithmetic, cons-cast CSE, and unboxed i32 workers.',
  sourceLang: 'L6: KL-Opt',
  targetLang: L7_SPEC,
  transform(prog) {
    const isO2 = prog.optLevel === 'O2';
    const symbols: string[] = [];
    const symIdx = new Map<string, number>();
    const internSym = (name: string): number => {
      let id = symIdx.get(name);
      if (id === undefined) {
        id = symbols.length;
        symbols.push(name);
        symIdx.set(name, id);
      }
      return id;
    };

    const strings: string[] = [];
    const strIdx = new Map<string, number>();
    const internStr = (val: string): number => {
      let id = strIdx.get(val);
      if (id === undefined) {
        id = strings.length;
        strings.push(val);
        strIdx.set(val, id);
      }
      return id;
    };

    const scanAtom = (a: L6_Atom) => {
      if (a.tag === 'SymLit') internSym(a.name);
      else if (a.tag === 'Str') internStr(a.value);
    };
    const scanTest = (t: L6_Test) => {
      if (t.kind === 'Atom') scanAtom(t.atom);
      else if (t.kind === 'EqFast') { scanAtom(t.left); scanAtom(t.right); }
      else t.args.forEach(scanAtom);
    };
    const scanC = (c: L6_CExpr) => {
      switch (c.tag) {
        case 'Atom': scanAtom(c.atom); break;
        case 'MakeClosure': c.captures.forEach(scanAtom); break;
        case 'TrapCall': scanAtom(c.thunk); scanAtom(c.handler); break;
        case 'TryInline':
          scanA(c.body);
          if (c.handlerBody) scanA(c.handlerBody);
          if (c.handlerExpr) scanAtom(c.handlerExpr);
          break;
        case 'EqFast': scanAtom(c.left); scanAtom(c.right); break;
        case 'PrimCall': case 'DirectCall': c.args.forEach(scanAtom); break;
        case 'ClosureCall': scanAtom(c.callee); scanAtom(c.arg); break;
        case 'If': scanTest(c.test); scanA(c.conseq); scanA(c.alt); break;
      }
    };
    const scanA = (a: L6_AExpr) => {
      if (a.tag === 'Halt') scanC(a.expr);
      else { scanC(a.init); scanA(a.body); }
    };
    prog.functions.forEach((f) => scanA(f.body));

    const G_NIL = 0;
    const G_TRUE = 1;
    const G_FALSE = 2;
    const symGlobalIdx = (name: string) => 3 + internSym(name);

    const EQ = [VAL.EQREF];
    const I32 = [VAL.I32];
    const EXT = [VAL.EXTERNREF];

    const imports: WasmImport[] = [
      { module: 'host', name: 'const_str', sigKey: 'i32->eq', params: [I32], results: [EQ], watParams: ['i32'], watResults: ['eqref'] },
      { module: 'host', name: 'str_cn', sigKey: 'eq,eq->eq', params: [EQ, EQ], results: [EQ], watParams: ['eqref', 'eqref'], watResults: ['eqref'] },
      { module: 'host', name: 'str_pos', sigKey: 'eq,eq->eq', params: [EQ, EQ], results: [EQ], watParams: ['eqref', 'eqref'], watResults: ['eqref'] },
      { module: 'host', name: 'str_tlstr', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
      { module: 'host', name: 'val_to_str', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
      { module: 'host', name: 'str_to_n', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
      { module: 'host', name: 'n_to_str', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
      { module: 'host', name: 'str_eq', sigKey: 'ext,ext->i32', params: [EXT, EXT], results: [I32], watParams: ['externref', 'externref'], watResults: ['i32'] },
      { module: 'host', name: 'intern', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
      { module: 'host', name: 'global_set', sigKey: 'eq,eq->eq', params: [EQ, EQ], results: [EQ], watParams: ['eqref', 'eqref'], watResults: ['eqref'] },
      { module: 'host', name: 'global_get', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
      { module: 'host', name: 'simple_error', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
      { module: 'host', name: 'trap_call', sigKey: 'eq,eq->eq', params: [EQ, EQ], results: [EQ], watParams: ['eqref', 'eqref'], watResults: ['eqref'] },
      { module: 'host', name: 'eval_kl', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
      { module: 'host', name: 'get_time', sigKey: 'eq->eq', params: [EQ], results: [EQ], watParams: ['eqref'], watResults: ['eqref'] },
      { module: 'host', name: 'io_op', sigKey: 'i32,eq,eq->eq', params: [I32, EQ, EQ], results: [EQ], watParams: ['i32', 'eqref', 'eqref'], watResults: ['eqref'] },
    ];

    const IMP = {
      CONST_STR: 0, STR_CN: 1, STR_POS: 2, STR_TLSTR: 3, VAL_TO_STR: 4,
      STR_TO_N: 5, N_TO_STR: 6, STR_EQ: 7, INTERN: 8, GLOBAL_SET: 9,
      GLOBAL_GET: 10, SIMPLE_ERROR: 11, TRAP_CALL: 12, EVAL_KL: 13,
      GET_TIME: 14, IO_OP: 15,
    };

    const extFnIdx = new Map<string, number>();
    for (const [extName, arity] of Object.entries(prog.externalFns)) {
      const idx = imports.length;
      extFnIdx.set(extName, idx);
      imports.push({
        module: 'kernel',
        name: extName,
        sigKey: `ext_${arity}`,
        params: Array.from({ length: arity }, () => EQ),
        results: [EQ],
        watParams: Array.from({ length: arity }, () => 'eqref'),
        watResults: ['eqref'],
      });
    }

    const importCount = imports.length;

    // Pre-intern static error messages so checked WasmGC guards throw $shen_err instead of trapping
    const ERR_STR = {
      NOT_NUM: internStr('expected a number'),
      DIV_ZERO: internStr('division by zero'),
      NOT_CONS: internStr('hd/tl: argument is not a non-empty list'),
      VEC_BOUNDS: internStr('vector access: invalid vector or index out of bounds'),
      VEC_SIZE: internStr('absvector: expected a non-negative integer size'),
      NOT_CLOSURE: internStr('cannot apply non-function value'),
      NOT_ERR: internStr('error-to-string: expected an error object'),
    };

    const RT = {
      TO_F64: importCount + 0,
      FROM_F64: importCount + 1,
      ADD: importCount + 2,
      SUB: importCount + 3,
      MUL: importCount + 4,
      DIV: importCount + 5,
      CMP_I32: importCount + 6,
      CMP: importCount + 7,
      EQ: importCount + 8,
      EQ_BOOL: importCount + 9,
      APPLY1: importCount + 10,
      IS_TRUE: importCount + 11,
      THROW_ERR: importCount + 12,
      THROW_STR_ID: importCount + 13,
      VEC_NEW: importCount + 14,
      VEC_GET: importCount + 15,
      VEC_SET: importCount + 16,
      ERR_TO_STR: importCount + 17,
      JS_GET_NIL: importCount + 18,
      JS_GET_BOOL: importCount + 19,
      JS_MAKE_STR: importCount + 20,
      JS_GET_STR: importCount + 21,
      JS_MAKE_SYM: importCount + 22,
      JS_GET_SYM_ID: importCount + 23,
      JS_MAKE_FLOAT: importCount + 24,
      JS_GET_FLOAT: importCount + 25,
      JS_MAKE_CONS: importCount + 26,
      JS_CONS_HD: importCount + 27,
      JS_CONS_TL: importCount + 28,
      JS_MAKE_VEC: importCount + 29,
      JS_VEC_LEN: importCount + 30,
      JS_VEC_GET: importCount + 31,
      JS_VEC_SET: importCount + 32,
      JS_MAKE_ERR: importCount + 33,
      JS_GET_ERR: importCount + 34,
      JS_TAG: importCount + 35,
      JS_STATIC_SYM: importCount + 36,
    };

    const RT_COUNT = 37;
    const userFnBase = importCount + RT_COUNT;
    const userFnIdx = new Map<string, number>();
    prog.functions.forEach((f, i) => {
      userFnIdx.set(f.name, userFnBase + i);
    });

    // Reserve indices for O2 unboxed i32 worker functions right after user functions!
    const workerSpecs: I32WorkerSpec[] = isO2 ? Object.values(prog.i32Workers) : [];
    const workerBase = userFnBase + prog.functions.length;
    const workerIdx = new Map<string, number>();
    workerSpecs.forEach((w, i) => {
      workerIdx.set(w.fnName, workerBase + i);
    });

    const rtFuncs = buildRuntimeFunctions(RT, G_NIL, G_TRUE, G_FALSE, IMP, symbols.length, ERR_STR);

    let tailCallInstructions = 0;
    let closureAllocations = 0;
    let eqFastInstructions = 0;
    let tryTableCount = 0;
    let consCastsEliminated = 0;
    let totalInstrs = 0;

    // Helper: emit a single user/lifted polymorphic eqref function
    const userFuncs: WasmFuncDef[] = prog.functions.map((fn) => {
      const localMap = new Map<string, number>();
      const params: number[][] = [];
      const watParams: string[] = [];

      let paramIdx = 0;
      if (fn.hasEnv) {
        params.push(refNullType(TYPE_IDX.ENV));
        watParams.push('(param $env (ref null $Env))');
        localMap.set('$env', paramIdx++);
      }
      for (const p of fn.params) {
        params.push(EQ);
        watParams.push(`(param ${sanitizeWatName(p)} eqref)`);
        localMap.set(p, paramIdx++);
      }

      const locals: Array<{ type: number[]; watType: string; name: string }> = [];
      const allocLocal = (name: string, type: number[] = EQ, watType = 'eqref'): number => {
        const idx = paramIdx + locals.length;
        locals.push({ type, watType, name });
        localMap.set(name, idx);
        return idx;
      };

      let tmpClosLocal = -1;
      const getTmpClos = () => {
        if (tmpClosLocal === -1) tmpClosLocal = allocLocal('$tmp_clos', refNullType(TYPE_IDX.CLOSURE), '(ref null $Closure)');
        return tmpClosLocal;
      };
      let tmpVecLocal = -1;
      const getTmpVec = () => {
        if (tmpVecLocal === -1) tmpVecLocal = allocLocal('$tmp_vec', refNullType(TYPE_IDX.VEC), '(ref null $Vec)');
        return tmpVecLocal;
      };
      let tmpI32Local = -1;
      const getTmpI32 = () => {
        if (tmpI32Local === -1) tmpI32Local = allocLocal('$tmp_i32', I32, 'i32');
        return tmpI32Local;
      };
      let tmpErrLocal = -1;
      const getTmpErr = () => {
        if (tmpErrLocal === -1) tmpErrLocal = allocLocal('$tmp_err', EQ, 'eqref');
        return tmpErrLocal;
      };

      // Scoped cons-cast CSE cache stack
      const consCacheStack: Array<Map<string, number>> = [new Map()];
      const lookupConsCache = (varName: string): number | undefined => {
        for (let i = consCacheStack.length - 1; i >= 0; i--) {
          const hit = consCacheStack[i].get(varName);
          if (hit !== undefined) return hit;
        }
        return undefined;
      };

      const bytes: number[] = [];
      const wat: string[] = [];

      const emit = (b: number[], w: string) => {
        bytes.push(...b);
        if (w) wat.push(w);
        totalInstrs++;
      };

      // O2 Fast Entry Dispatch into unboxed $fn$i32 worker if this defun has one!
      const workerSpec = isO2 && fn.kind === 'defun' ? prog.i32Workers[fn.name] : undefined;
      if (workerSpec) {
        const wIdx = workerIdx.get(fn.name)!;
        // Check all params are i31
        for (let pi = 0; pi < fn.params.length; pi++) {
          emit([OP.LOCAL_GET, ...uleb128(pi)], `local.get ${sanitizeWatName(fn.params[pi])}`);
          emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
          if (pi > 0) emit([OP.I32_AND], 'i32.and');
        }
        emit([OP.IF, 0x40], 'if ;; fast-path dispatch to unboxed i32 worker');
        emit([OP.BLOCK, 0x40], '  block $bail_overflow');
        emit(
          [OP.TRY_TABLE, VAL.EQREF, 0x01, 0x00, ...uleb128(TAG_IDX.I31_OVERFLOW), 0x00],
          '    try_table (result eqref) (catch $i31_overflow $bail_overflow)'
        );
        for (let pi = 0; pi < fn.params.length; pi++) {
          emit([OP.LOCAL_GET, ...uleb128(pi)], `      local.get ${sanitizeWatName(fn.params[pi])}`);
          emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], '      ref.cast (ref i31)');
          emit([OP.GC_PREFIX, GC.I31_GET_S], '      i31.get_s');
        }
        emit([OP.CALL, ...uleb128(wIdx)], `      call ${sanitizeWatName(fn.name + '$i32')}`);
        if (workerSpec.returnKind === 'i32') {
          emit([OP.GC_PREFIX, GC.REF_I31], '      ref.i31');
        }
        emit([OP.END], '    end');
        emit([OP.RETURN], '    return');
        emit([OP.END], '  end ;; $bail_overflow -> fall through to generic eqref path');
        emit([OP.END], 'end');
      }

      const emitAtom = (a: L6_Atom) => {
        switch (a.tag) {
          case 'Nil':
            emit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
            break;
          case 'Bool':
            emit(
              [OP.GLOBAL_GET, ...uleb128(a.value ? G_TRUE : G_FALSE)],
              `global.get ${a.value ? '$g_true' : '$g_false'}`
            );
            break;
          case 'Num':
            if (isI31Int(a.value)) {
              emit([OP.I32_CONST, ...sleb128(a.value)], `i32.const ${a.value}`);
              emit([OP.GC_PREFIX, GC.REF_I31], 'ref.i31');
            } else {
              emit([OP.F64_CONST, ...encodeF64(a.value)], `f64.const ${a.value}`);
              emit([OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.FLOAT)], 'struct.new $Float');
            }
            break;
          case 'Str': {
            const id = internStr(a.value);
            emit([OP.I32_CONST, ...sleb128(id)], `i32.const ${id}`);
            emit([OP.CALL, ...uleb128(IMP.CONST_STR)], `call $host.const_str ;; ${JSON.stringify(a.value.slice(0, 24))}`);
            break;
          }
          case 'SymLit': {
            const gIdx = symGlobalIdx(a.name);
            emit([OP.GLOBAL_GET, ...uleb128(gIdx)], `global.get $sym_${internSym(a.name)} ;; '${a.name}`);
            break;
          }
          case 'VarRef': {
            const idx = localMap.get(a.name);
            if (idx === undefined) throw new Error(`Codegen error: unknown local ${a.name} in ${fn.name}`);
            emit([OP.LOCAL_GET, ...uleb128(idx)], `local.get ${sanitizeWatName(a.name)}`);
            break;
          }
          case 'EnvRef': {
            emit([OP.LOCAL_GET, 0], 'local.get $env');
            emit([OP.I32_CONST, ...sleb128(a.index)], `i32.const ${a.index}`);
            emit([OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.ENV)], `array.get $Env ;; ${a.origName}`);
            break;
          }
        }
      };

      const emitInlineI31AddSub = (isAdd: boolean, a: L6_Atom, b: L6_Atom) => {
        const i32Op = isAdd ? OP.I32_ADD : OP.I32_SUB;
        const i32OpName = isAdd ? 'i32.add' : 'i32.sub';
        const fallbackFn = isAdd ? RT.ADD : RT.SUB;
        const fallbackName = isAdd ? '$rt_add' : '$rt_sub';
        const rLoc = getTmpI32();

        // Cache EnvRef operands once in a local to avoid duplicate array.get $Env loads
        let aCached = -1;
        let bCached = -1;
        const emitA = () => {
          if (aCached !== -1) {
            emit([OP.LOCAL_GET, ...uleb128(aCached)], 'local.get $env_op_a');
          } else {
            emitAtom(a);
          }
        };
        const emitB = () => {
          if (bCached !== -1) {
            emit([OP.LOCAL_GET, ...uleb128(bCached)], 'local.get $env_op_b');
          } else {
            emitAtom(b);
          }
        };

        // Fast path when b is small i31 constant (e.g. (- N 1), (+ Acc 1))
        if (b.tag === 'Num' && isI31Int(b.value) && a.tag !== 'Num') {
          if (a.tag === 'EnvRef') {
            aCached = allocLocal(`$env_a_${locals.length}`);
            emitAtom(a);
            emit([OP.LOCAL_TEE, ...uleb128(aCached)], 'local.tee $env_op_a');
          } else {
            emitAtom(a);
          }
          emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
          emit([OP.IF, VAL.EQREF], 'if (result eqref) ;; inline i31 fast-path');
          emitA();
          emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], '  ref.cast (ref i31)');
          emit([OP.GC_PREFIX, GC.I31_GET_S], '  i31.get_s');
          emit([OP.I32_CONST, ...sleb128(b.value)], `  i32.const ${b.value}`);
          emit([i32Op], `  ${i32OpName}`);
          emit([OP.LOCAL_TEE, ...uleb128(rLoc)], '  local.tee $tmp_i32');
          emit([OP.I32_CONST, 1], '  i32.const 1');
          emit([OP.I32_SHL], '  i32.shl');
          emit([OP.I32_CONST, 1], '  i32.const 1');
          emit([OP.I32_SHR_S], '  i32.shr_s');
          emit([OP.LOCAL_GET, ...uleb128(rLoc)], '  local.get $tmp_i32');
          emit([OP.I32_EQ], '  i32.eq');
          emit([OP.IF, VAL.EQREF], '  if (result eqref)');
          emit([OP.LOCAL_GET, ...uleb128(rLoc)], '    local.get $tmp_i32');
          emit([OP.GC_PREFIX, GC.REF_I31], '    ref.i31');
          emit([OP.ELSE], '  else');
          emitA(); emitAtom(b);
          emit([OP.CALL, ...uleb128(fallbackFn)], `    call ${fallbackName}`);
          emit([OP.END], '  end');
          emit([OP.ELSE], 'else');
          emitA(); emitAtom(b);
          emit([OP.CALL, ...uleb128(fallbackFn)], `  call ${fallbackName}`);
          emit([OP.END], 'end');
          return;
        }

        // Fast path for two dynamic operands (e.g. (+ X k) inside closure-calls!)
        if (a.tag === 'EnvRef') {
          aCached = allocLocal(`$env_a_${locals.length}`);
          emitAtom(a);
          emit([OP.LOCAL_TEE, ...uleb128(aCached)], 'local.tee $env_op_a');
        } else {
          emitAtom(a);
        }
        emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
        if (b.tag === 'EnvRef') {
          bCached = allocLocal(`$env_b_${locals.length}`);
          emitAtom(b);
          emit([OP.LOCAL_TEE, ...uleb128(bCached)], 'local.tee $env_op_b');
        } else {
          emitAtom(b);
        }
        emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
        emit([OP.I32_AND], 'i32.and');
        emit([OP.IF, VAL.EQREF], 'if (result eqref) ;; inline i31 fast-path');
        emitA();
        emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], '  ref.cast (ref i31)');
        emit([OP.GC_PREFIX, GC.I31_GET_S], '  i31.get_s');
        emitB();
        emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], '  ref.cast (ref i31)');
        emit([OP.GC_PREFIX, GC.I31_GET_S], '  i31.get_s');
        emit([i32Op], `  ${i32OpName}`);
        emit([OP.LOCAL_TEE, ...uleb128(rLoc)], '  local.tee $tmp_i32');
        emit([OP.I32_CONST, 1], '  i32.const 1');
        emit([OP.I32_SHL], '  i32.shl');
        emit([OP.I32_CONST, 1], '  i32.const 1');
        emit([OP.I32_SHR_S], '  i32.shr_s');
        emit([OP.LOCAL_GET, ...uleb128(rLoc)], '  local.get $tmp_i32');
        emit([OP.I32_EQ], '  i32.eq');
        emit([OP.IF, VAL.EQREF], '  if (result eqref)');
        emit([OP.LOCAL_GET, ...uleb128(rLoc)], '    local.get $tmp_i32');
        emit([OP.GC_PREFIX, GC.REF_I31], '    ref.i31');
        emit([OP.ELSE], '  else');
        emitA(); emitB();
        emit([OP.CALL, ...uleb128(fallbackFn)], `    call ${fallbackName}`);
        emit([OP.END], '  end');
        emit([OP.ELSE], 'else');
        emitA(); emitB();
        emit([OP.CALL, ...uleb128(fallbackFn)], `  call ${fallbackName}`);
        emit([OP.END], 'end');
      };

      const emitConsAccess = (arg: L6_Atom, fieldIdx: 0 | 1) => {
        if (isO2 && arg.tag === 'VarRef') {
          const cached = lookupConsCache(arg.name);
          if (cached !== undefined) {
            consCastsEliminated++;
            emit([OP.LOCAL_GET, ...uleb128(cached)], `local.get $cons_${sanitizeWatName(arg.name).slice(1)} ;; CSE cast hit`);
            emit([OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), fieldIdx], `struct.get $Cons ${fieldIdx}`);
            return;
          }
          const cLoc = allocLocal(`$cons_${arg.name}_${locals.length}`, refNullType(TYPE_IDX.CONS), '(ref null $Cons)');
          consCacheStack[consCacheStack.length - 1].set(arg.name, cLoc);
          emitAtom(arg);
          emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CONS)], 'ref.test (ref $Cons)');
          emit([OP.I32_EQZ], 'i32.eqz');
          emit([OP.IF, 0x40], 'if ;; trap-free Shen error check');
          emit([OP.I32_CONST, ...sleb128(ERR_STR.NOT_CONS)], `  i32.const ${ERR_STR.NOT_CONS}`);
          emit([OP.CALL, ...uleb128(RT.THROW_STR_ID)], '  call $rt_throw_str_id');
          emit([OP.DROP], '  drop');
          emit([OP.END], 'end');
          emitAtom(arg);
          emit([OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS)], 'ref.cast (ref $Cons)');
          emit([OP.LOCAL_TEE, ...uleb128(cLoc)], `local.tee $cons_${sanitizeWatName(arg.name).slice(1)}`);
          emit([OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), fieldIdx], `struct.get $Cons ${fieldIdx}`);
          return;
        }
        const tmpLoc = allocLocal(`$cons_chk_${locals.length}`);
        emitAtom(arg);
        emit([OP.LOCAL_TEE, ...uleb128(tmpLoc)], 'local.tee $cons_chk');
        emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CONS)], 'ref.test (ref $Cons)');
        emit([OP.I32_EQZ], 'i32.eqz');
        emit([OP.IF, 0x40], 'if ;; trap-free Shen error check');
        emit([OP.I32_CONST, ...sleb128(ERR_STR.NOT_CONS)], `  i32.const ${ERR_STR.NOT_CONS}`);
        emit([OP.CALL, ...uleb128(RT.THROW_STR_ID)], '  call $rt_throw_str_id');
        emit([OP.DROP], '  drop');
        emit([OP.END], 'end');
        emit([OP.LOCAL_GET, ...uleb128(tmpLoc)], 'local.get $cons_chk');
        emit([OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS)], 'ref.cast (ref $Cons)');
        emit([OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), fieldIdx], `struct.get $Cons ${fieldIdx}`);
      };

      // Emit raw i32 condition directly onto stack for fused `if` branches (ZERO bool boxing!)
      const emitTestI32 = (t: L6_Test) => {
        if (t.kind === 'Atom') {
          emitAtom(t.atom);
          if (isO2) {
            emit([OP.GLOBAL_GET, ...uleb128(G_TRUE)], 'global.get $g_true');
            emit([OP.REF_EQ], 'ref.eq ;; inlined is_true');
          } else {
            emit([OP.CALL, ...uleb128(RT.IS_TRUE)], 'call $rt_is_true');
          }
          return;
        }
        if (t.kind === 'EqFast') {
          eqFastInstructions++;
          emitAtom(t.left);
          emitAtom(t.right);
          emit([OP.REF_EQ], `ref.eq ;; fused[${t.reason}] -> i32`);
          return;
        }
        // PrimTest -> raw i32
        const { prim, args } = t;
        if (prim === '<' || prim === '>' || prim === '<=' || prim === '>=') {
          const cmpOpCode = prim === '<' ? 0 : prim === '>' ? 1 : prim === '<=' ? 2 : 3;
          const i32Cmp = prim === '<' ? OP.I32_LT_S : prim === '>' ? OP.I32_GT_S : prim === '<=' ? OP.I32_LE_S : OP.I32_GE_S;
          const i32CmpName = prim === '<' ? 'i32.lt_s' : prim === '>' ? 'i32.gt_s' : prim === '<=' ? 'i32.le_s' : 'i32.ge_s';
          const [a, b] = args;
          if (b.tag === 'Num' && isI31Int(b.value) && a.tag !== 'Num') {
            emitAtom(a);
            emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
            emit([OP.IF, VAL.I32], 'if (result i32) ;; inline i31 cmp');
            emitAtom(a);
            emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], '  ref.cast (ref i31)');
            emit([OP.GC_PREFIX, GC.I31_GET_S], '  i31.get_s');
            emit([OP.I32_CONST, ...sleb128(b.value)], `  i32.const ${b.value}`);
            emit([i32Cmp], `  ${i32CmpName}`);
            emit([OP.ELSE], 'else');
            emitAtom(a); emitAtom(b);
            emit([OP.I32_CONST, cmpOpCode], `  i32.const ${cmpOpCode}`);
            emit([OP.CALL, ...uleb128(RT.CMP_I32)], '  call $rt_cmp_i32');
            emit([OP.END], 'end');
            return;
          }
          emitAtom(a); emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
          emitAtom(b); emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
          emit([OP.I32_AND], 'i32.and');
          emit([OP.IF, VAL.I32], 'if (result i32) ;; inline i31 cmp');
          emitAtom(a); emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], '  ref.cast (ref i31)'); emit([OP.GC_PREFIX, GC.I31_GET_S], '  i31.get_s');
          emitAtom(b); emit([OP.GC_PREFIX, GC.REF_CAST, HEAP.I31], '  ref.cast (ref i31)'); emit([OP.GC_PREFIX, GC.I31_GET_S], '  i31.get_s');
          emit([i32Cmp], `  ${i32CmpName}`);
          emit([OP.ELSE], 'else');
          emitAtom(a); emitAtom(b);
          emit([OP.I32_CONST, cmpOpCode], `  i32.const ${cmpOpCode}`);
          emit([OP.CALL, ...uleb128(RT.CMP_I32)], '  call $rt_cmp_i32');
          emit([OP.END], 'end');
          return;
        }
        if (prim === '=') {
          emitAtom(args[0]); emitAtom(args[1]);
          emit([OP.CALL, ...uleb128(RT.EQ_BOOL)], 'call $rt_eq_bool');
          return;
        }
        if (prim === 'cons?') {
          emitAtom(args[0]);
          emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CONS)], 'ref.test (ref $Cons) ;; fused');
          return;
        }
        if (prim === 'absvector?') {
          emitAtom(args[0]);
          emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.VEC)], 'ref.test (ref $Vec) ;; fused');
          return;
        }
        if (prim === 'string?') {
          emitAtom(args[0]);
          emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.STR)], 'ref.test (ref $Str) ;; fused');
          return;
        }
        if (prim === 'symbol?') {
          emitAtom(args[0]);
          emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.SYM)], 'ref.test (ref $Sym) ;; fused');
          return;
        }
        if (prim === 'empty?') {
          emitAtom(args[0]);
          emit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
          emit([OP.REF_EQ], 'ref.eq ;; fused empty?');
          return;
        }
        if (prim === 'number?') {
          const tLoc = allocLocal(`$numchk_${locals.length}`);
          emitAtom(args[0]);
          emit([OP.LOCAL_TEE, ...uleb128(tLoc)], 'local.tee $numchk');
          emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
          emit([OP.LOCAL_GET, ...uleb128(tLoc)], 'local.get $numchk');
          emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.FLOAT)], 'ref.test (ref $Float)');
          emit([OP.I32_OR], 'i32.or ;; fused number?');
          return;
        }
        emitPrim(prim, args);
        emit([OP.GLOBAL_GET, ...uleb128(G_TRUE)], 'global.get $g_true');
        emit([OP.REF_EQ], 'ref.eq');
      };

      const emitPrim = (prim: string, args: L6_Atom[]) => {
        switch (prim) {
          case '+':
            if (isO2) { emitInlineI31AddSub(true, args[0], args[1]); return; }
            emitAtom(args[0]); emitAtom(args[1]);
            emit([OP.CALL, ...uleb128(RT.ADD)], 'call $rt_add');
            return;
          case '-':
            if (isO2) { emitInlineI31AddSub(false, args[0], args[1]); return; }
            emitAtom(args[0]); emitAtom(args[1]);
            emit([OP.CALL, ...uleb128(RT.SUB)], 'call $rt_sub');
            return;
          case '*':
            emitAtom(args[0]); emitAtom(args[1]);
            emit([OP.CALL, ...uleb128(RT.MUL)], 'call $rt_mul');
            return;
          case '/':
            emitAtom(args[0]); emitAtom(args[1]);
            emit([OP.CALL, ...uleb128(RT.DIV)], 'call $rt_div');
            return;
          case '<':
            emitAtom(args[0]); emitAtom(args[1]);
            emit([OP.I32_CONST, 0], 'i32.const 0');
            emit([OP.CALL, ...uleb128(RT.CMP)], 'call $rt_cmp ;; <');
            return;
          case '>':
            emitAtom(args[0]); emitAtom(args[1]);
            emit([OP.I32_CONST, 1], 'i32.const 1');
            emit([OP.CALL, ...uleb128(RT.CMP)], 'call $rt_cmp ;; >');
            return;
          case '<=':
            emitAtom(args[0]); emitAtom(args[1]);
            emit([OP.I32_CONST, 2], 'i32.const 2');
            emit([OP.CALL, ...uleb128(RT.CMP)], 'call $rt_cmp ;; <=');
            return;
          case '>=':
            emitAtom(args[0]); emitAtom(args[1]);
            emit([OP.I32_CONST, 3], 'i32.const 3');
            emit([OP.CALL, ...uleb128(RT.CMP)], 'call $rt_cmp ;; >=');
            return;
          case '=':
            emitAtom(args[0]); emitAtom(args[1]);
            emit([OP.CALL, ...uleb128(RT.EQ)], 'call $rt_eq');
            return;
          case 'cons':
            emitAtom(args[0]); emitAtom(args[1]);
            emit([OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.CONS)], 'struct.new $Cons');
            return;
          case 'hd':
            emitConsAccess(args[0], 0);
            return;
          case 'tl':
            emitConsAccess(args[0], 1);
            return;
          case 'cons?':
            emitAtom(args[0]);
            emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CONS)], 'ref.test (ref $Cons)');
            emit([OP.CALL, ...uleb128(RT.JS_GET_BOOL)], 'call $js_get_bool');
            return;
          case 'absvector':
            emitAtom(args[0]);
            emit([OP.CALL, ...uleb128(RT.VEC_NEW)], 'call $rt_vec_new ;; checked');
            return;
          case '<-address':
            emitAtom(args[0]); emitAtom(args[1]);
            emit([OP.CALL, ...uleb128(RT.VEC_GET)], 'call $rt_vec_get ;; bounds-checked');
            return;
          case 'address->':
            emitAtom(args[0]); emitAtom(args[1]); emitAtom(args[2]);
            emit([OP.CALL, ...uleb128(RT.VEC_SET)], 'call $rt_vec_set ;; bounds-checked');
            return;
          case 'absvector?':
            emitAtom(args[0]);
            emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.VEC)], 'ref.test (ref $Vec)');
            emit([OP.CALL, ...uleb128(RT.JS_GET_BOOL)], 'call $js_get_bool');
            return;
          case 'number?': {
            const tLoc = allocLocal(`$numchk_${locals.length}`);
            emitAtom(args[0]);
            emit([OP.LOCAL_TEE, ...uleb128(tLoc)], 'local.tee $numchk');
            emit([OP.GC_PREFIX, GC.REF_TEST, HEAP.I31], 'ref.test (ref i31)');
            emit([OP.LOCAL_GET, ...uleb128(tLoc)], 'local.get $numchk');
            emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.FLOAT)], 'ref.test (ref $Float)');
            emit([OP.I32_OR], 'i32.or');
            emit([OP.CALL, ...uleb128(RT.JS_GET_BOOL)], 'call $js_get_bool');
            return;
          }
          case 'string?':
            emitAtom(args[0]);
            emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.STR)], 'ref.test (ref $Str)');
            emit([OP.CALL, ...uleb128(RT.JS_GET_BOOL)], 'call $js_get_bool');
            return;
          case 'symbol?':
            emitAtom(args[0]);
            emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.SYM)], 'ref.test (ref $Sym)');
            emit([OP.CALL, ...uleb128(RT.JS_GET_BOOL)], 'call $js_get_bool');
            return;
          case 'empty?':
            emitAtom(args[0]);
            emit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
            emit([OP.REF_EQ], 'ref.eq');
            emit([OP.CALL, ...uleb128(RT.JS_GET_BOOL)], 'call $js_get_bool');
            return;
          case 'cn':
            emitAtom(args[0]); emitAtom(args[1]);
            emit([OP.CALL, ...uleb128(IMP.STR_CN)], 'call $host.str_cn');
            return;
          case 'pos':
            emitAtom(args[0]); emitAtom(args[1]);
            emit([OP.CALL, ...uleb128(IMP.STR_POS)], 'call $host.str_pos');
            return;
          case 'hdstr':
            emitAtom(args[0]);
            emit([OP.I32_CONST, 0], 'i32.const 0');
            emit([OP.GC_PREFIX, GC.REF_I31], 'ref.i31');
            emit([OP.CALL, ...uleb128(IMP.STR_POS)], 'call $host.str_pos');
            return;
          case 'tlstr':
            emitAtom(args[0]);
            emit([OP.CALL, ...uleb128(IMP.STR_TLSTR)], 'call $host.str_tlstr');
            return;
          case 'str':
            emitAtom(args[0]);
            emit([OP.CALL, ...uleb128(IMP.VAL_TO_STR)], 'call $host.val_to_str');
            return;
          case 'string->n':
            emitAtom(args[0]);
            emit([OP.CALL, ...uleb128(IMP.STR_TO_N)], 'call $host.str_to_n');
            return;
          case 'n->string':
            emitAtom(args[0]);
            emit([OP.CALL, ...uleb128(IMP.N_TO_STR)], 'call $host.n_to_str');
            return;
          case 'intern':
            emitAtom(args[0]);
            emit([OP.CALL, ...uleb128(IMP.INTERN)], 'call $host.intern');
            return;
          case 'set':
            emitAtom(args[0]); emitAtom(args[1]);
            emit([OP.CALL, ...uleb128(IMP.GLOBAL_SET)], 'call $host.global_set');
            return;
          case 'value':
            emitAtom(args[0]);
            emit([OP.CALL, ...uleb128(IMP.GLOBAL_GET)], 'call $host.global_get');
            return;
          case 'simple-error':
            emitAtom(args[0]);
            if (isO2) {
              emit([OP.CALL, ...uleb128(RT.THROW_ERR)], 'call $rt_throw_err ;; native Wasm throw $shen_err');
            } else {
              emit([OP.CALL, ...uleb128(IMP.SIMPLE_ERROR)], 'call $host.simple_error');
            }
            return;
          case 'error-to-string':
            emitAtom(args[0]);
            emit([OP.CALL, ...uleb128(RT.ERR_TO_STR)], 'call $rt_err_to_str ;; checked');
            return;
          case 'thaw':
            emitAtom(args[0]);
            emit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
            emit([OP.CALL, ...uleb128(RT.APPLY1)], 'call $rt_apply1 ;; thaw');
            return;
          case 'eval-kl':
            emitAtom(args[0]);
            emit([OP.CALL, ...uleb128(IMP.EVAL_KL)], 'call $host.eval_kl');
            return;
          case 'get-time':
            emitAtom(args[0]);
            emit([OP.CALL, ...uleb128(IMP.GET_TIME)], 'call $host.get_time');
            return;
          default: {
            const ioOp = prim === 'pr' ? 1 : prim === 'write-byte' ? 2 : prim === 'read-byte' ? 3 : prim === 'open' ? 4 : 5;
            emit([OP.I32_CONST, ioOp], `i32.const ${ioOp}`);
            if (args[0]) emitAtom(args[0]); else emit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
            if (args[1]) emitAtom(args[1]); else emit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
            emit([OP.CALL, ...uleb128(IMP.IO_OP)], `call $host.io_op ;; ${prim}`);
          }
        }
      };

      const hasSelfTail = (a: L6_AExpr): boolean => {
        if (a.tag === 'Let') return hasSelfTail(a.body);
        const c = a.expr;
        if (c.tag === 'DirectCall') return c.tail && c.fn === fn.name;
        if (c.tag === 'If') return hasSelfTail(c.conseq) || hasSelfTail(c.alt);
        if (c.tag === 'TryInline') return c.handlerBody ? hasSelfTail(c.handlerBody) : false;
        return false;
      };
      const useSelfLoop = isO2 && !fn.hasEnv && fn.params.length > 0 && hasSelfTail(fn.body);
      let loopDepth = 0;

      const emitCExpr = (c: L6_CExpr) => {
        switch (c.tag) {
          case 'Atom':
            emitAtom(c.atom);
            break;
          case 'EqFast':
            eqFastInstructions++;
            emitAtom(c.left);
            emitAtom(c.right);
            emit([OP.REF_EQ], `ref.eq ;; specialized[${c.reason}]`);
            emit([OP.CALL, ...uleb128(RT.JS_GET_BOOL)], 'call $js_get_bool');
            break;
          case 'MakeClosure': {
            closureAllocations++;
            const targetIdx = userFnIdx.get(c.fnId);
            if (targetIdx === undefined) throw new Error(`Codegen error: missing closure fn ${c.fnId}`);
            emit([OP.REF_FUNC, ...uleb128(targetIdx)], `ref.func ${sanitizeWatName(c.fnId)}`);
            if (c.captures.length === 0) {
              emit([OP.REF_NULL, ...sleb128(TYPE_IDX.ENV)], 'ref.null $Env');
            } else {
              for (const cap of c.captures) emitAtom(cap);
              emit(
                [OP.GC_PREFIX, GC.ARRAY_NEW_FIXED, ...uleb128(TYPE_IDX.ENV), ...uleb128(c.captures.length)],
                `array.new_fixed $Env ${c.captures.length}`
              );
            }
            emit([OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.CLOSURE)], 'struct.new $Closure');
            break;
          }
          case 'TrapCall':
            emitAtom(c.thunk);
            emitAtom(c.handler);
            emit([OP.CALL, ...uleb128(IMP.TRAP_CALL)], 'call $host.trap_call');
            break;
          case 'TryInline': {
            tryTableCount++;
            emit([OP.BLOCK, VAL.EQREF], 'block $try_done (result eqref)');
            emit([OP.BLOCK, VAL.EQREF], '  block $try_catch (result eqref)');
            emit(
              [OP.TRY_TABLE, VAL.EQREF, 0x01, 0x00, ...uleb128(TAG_IDX.SHEN_ERR), 0x00],
              '    try_table (result eqref) (catch $shen_err $try_catch)'
            );
            loopDepth += 3;
            consCacheStack.push(new Map());
            emitAExpr(c.body);
            consCacheStack.pop();
            loopDepth -= 2;
            emit([OP.END], '    end ;; try_table');
            emit([OP.BR, 1], '    br $try_done');
            emit([OP.END], '  end ;; $try_catch (caught $Err on stack)');
            if (c.errVar !== null && c.handlerBody) {
              const eLoc = allocLocal(c.errVar);
              emit([OP.LOCAL_SET, ...uleb128(eLoc)], `  local.set ${sanitizeWatName(c.errVar)}`);
              consCacheStack.push(new Map());
              emitAExpr(c.handlerBody);
              consCacheStack.pop();
            } else if (c.handlerExpr) {
              const eLoc = getTmpErr();
              emit([OP.LOCAL_SET, ...uleb128(eLoc)], '  local.set $tmp_err');
              emitAtom(c.handlerExpr);
              emit([OP.LOCAL_GET, ...uleb128(eLoc)], '  local.get $tmp_err');
              emit([OP.CALL, ...uleb128(RT.APPLY1)], '  call $rt_apply1');
            }
            loopDepth -= 1;
            emit([OP.END], 'end ;; $try_done');
            break;
          }
          case 'PrimCall':
            emitPrim(c.prim, c.args);
            break;
          case 'DirectCall': {
            if (useSelfLoop && c.tail && c.fn === fn.name) {
              tailCallInstructions++;
              // Push only non-invariant args so unchanged params (e.g. closure F) stay loop-invariant for LICM!
              const updates: number[] = [];
              for (let i = 0; i < c.args.length; i++) {
                const a = c.args[i];
                if (a.tag === 'VarRef' && localMap.get(a.name) === i) continue;
                emitAtom(a);
                updates.push(i);
              }
              for (let k = updates.length - 1; k >= 0; k--) {
                const pIdx = updates[k];
                emit([OP.LOCAL_SET, ...uleb128(pIdx)], `local.set ${sanitizeWatName(fn.params[pIdx])}`);
              }
              emit([OP.BR, ...uleb128(loopDepth)], 'br $self ;; self-TCO loop');
              break;
            }
            for (const a of c.args) emitAtom(a);
            const targetIdx = userFnIdx.get(c.fn) ?? extFnIdx.get(c.fn);
            if (targetIdx === undefined) throw new Error(`Codegen error: unresolved direct call target ${c.fn}`);
            if (c.tail) {
              tailCallInstructions++;
              emit([OP.RETURN_CALL, ...uleb128(targetIdx)], `return_call ${sanitizeWatName(c.fn)}`);
            } else {
              emit([OP.CALL, ...uleb128(targetIdx)], `call ${sanitizeWatName(c.fn)}`);
            }
            break;
          }
          case 'ClosureCall': {
            const cLoc = getTmpClos();
            if (c.callee.tag === 'VarRef') {
              emitAtom(c.callee);
              emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CLOSURE)], 'ref.test (ref $Closure)');
              emit([OP.I32_EQZ], 'i32.eqz');
              emit([OP.IF, 0x40], 'if ;; trap-free closure check');
              emit([OP.I32_CONST, ...sleb128(ERR_STR.NOT_CLOSURE)], `  i32.const ${ERR_STR.NOT_CLOSURE}`);
              emit([OP.CALL, ...uleb128(RT.THROW_STR_ID)], '  call $rt_throw_str_id');
              emit([OP.DROP], '  drop');
              emit([OP.END], 'end');
              emitAtom(c.callee);
            } else {
              const chkLoc = allocLocal(`$clos_chk_${locals.length}`);
              emitAtom(c.callee);
              emit([OP.LOCAL_TEE, ...uleb128(chkLoc)], 'local.tee $clos_chk');
              emit([OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CLOSURE)], 'ref.test (ref $Closure)');
              emit([OP.I32_EQZ], 'i32.eqz');
              emit([OP.IF, 0x40], 'if ;; trap-free closure check');
              emit([OP.I32_CONST, ...sleb128(ERR_STR.NOT_CLOSURE)], `  i32.const ${ERR_STR.NOT_CLOSURE}`);
              emit([OP.CALL, ...uleb128(RT.THROW_STR_ID)], '  call $rt_throw_str_id');
              emit([OP.DROP], '  drop');
              emit([OP.END], 'end');
              emit([OP.LOCAL_GET, ...uleb128(chkLoc)], 'local.get $clos_chk');
            }
            emit([OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CLOSURE)], 'ref.cast (ref $Closure)');
            emit([OP.LOCAL_TEE, ...uleb128(cLoc)], 'local.tee $tmp_clos');
            emit([OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CLOSURE), 1], 'struct.get $Closure 1 ;; env');
            emitAtom(c.arg);
            emit([OP.LOCAL_GET, ...uleb128(cLoc)], 'local.get $tmp_clos');
            emit([OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CLOSURE), 0], 'struct.get $Closure 0 ;; fn');
            if (c.tail) {
              tailCallInstructions++;
              emit([OP.RETURN_CALL_REF, ...uleb128(TYPE_IDX.FN1)], 'return_call_ref $Fn1');
            } else {
              emit([OP.CALL_REF, ...uleb128(TYPE_IDX.FN1)], 'call_ref $Fn1');
            }
            break;
          }
          case 'If':
            emitTestI32(c.test);
            emit([OP.IF, VAL.EQREF], 'if (result eqref)');
            loopDepth++;
            consCacheStack.push(new Map());
            emitAExpr(c.conseq);
            consCacheStack.pop();
            emit([OP.ELSE], 'else');
            consCacheStack.push(new Map());
            emitAExpr(c.alt);
            consCacheStack.pop();
            loopDepth--;
            emit([OP.END], 'end');
            break;
        }
      };

      const emitAExpr = (a: L6_AExpr) => {
        if (a.tag === 'Halt') {
          emitCExpr(a.expr);
        } else {
          emitCExpr(a.init);
          const lIdx = allocLocal(a.name);
          emit([OP.LOCAL_SET, ...uleb128(lIdx)], `local.set ${sanitizeWatName(a.name)}`);
          emitAExpr(a.body);
        }
      };

      if (useSelfLoop) {
        emit([OP.LOOP, VAL.EQREF], 'loop $self (result eqref)');
        emitAExpr(fn.body);
        emit([OP.END], 'end ;; $self');
      } else {
        emitAExpr(fn.body);
      }
      emit([OP.END], '');

      return {
        name: fn.name,
        watName: sanitizeWatName(fn.name),
        exportName: fn.kind === 'entry' ? 'main' : fn.kind === 'defun' ? `fn:${fn.name}` : undefined,
        kind: fn.kind,
        params,
        results: [EQ],
        watParams,
        watResults: ['(result eqref)'],
        locals,
        bodyBytes: bytes,
        watLines: wat.filter((l) => l.length > 0),
        referencedAsFuncref: fn.hasEnv,
      };
    });

    // Emit O2 Sound Unboxed i32 Worker Functions ($fn$i32)
    const fnMap = new Map<string, L6_Function>();
    prog.functions.forEach((f) => fnMap.set(f.name, f));

    const workerFuncs: WasmFuncDef[] = workerSpecs.map((spec) => {
      const fn = fnMap.get(spec.fnName)!;
      const localMap = new Map<string, number>();
      const params: number[][] = [];
      const watParams: string[] = [];
      fn.params.forEach((p, idx) => {
        params.push(I32);
        watParams.push(`(param ${sanitizeWatName(p)} i32)`);
        localMap.set(p, idx);
      });

      const locals: Array<{ type: number[]; watType: string; name: string }> = [];
      const allocI32 = (name: string): number => {
        const idx = fn.params.length + locals.length;
        locals.push({ type: I32, watType: 'i32', name: name === '$ov' ? '$ov' : sanitizeWatName(name) });
        localMap.set(name, idx);
        return idx;
      };
      let ovTmp = -1;
      const getOvTmp = () => {
        if (ovTmp === -1) ovTmp = allocI32('$ov');
        return ovTmp;
      };

      const bytes: number[] = [];
      const wat: string[] = [];
      const emit = (b: number[], w: string) => {
        bytes.push(...b);
        if (w) wat.push(w);
        totalInstrs++;
      };

      const emitI32Atom = (a: L6_Atom) => {
        if (a.tag === 'Num') {
          emit([OP.I32_CONST, ...sleb128(a.value)], `i32.const ${a.value}`);
        } else if (a.tag === 'VarRef') {
          const idx = localMap.get(a.name)!;
          emit([OP.LOCAL_GET, ...uleb128(idx)], `local.get ${sanitizeWatName(a.name)}`);
        } else {
          throw new Error(`Unexpected non-i32 atom ${a.tag} in i32 worker ${spec.fnName}`);
        }
      };

      const emitBoxedAtom = (a: L6_Atom) => {
        if (a.tag === 'Bool') {
          emit([OP.GLOBAL_GET, ...uleb128(a.value ? G_TRUE : G_FALSE)], `global.get ${a.value ? '$g_true' : '$g_false'}`);
        } else if (a.tag === 'Nil') {
          emit([OP.GLOBAL_GET, ...uleb128(G_NIL)], 'global.get $g_nil');
        } else if (a.tag === 'SymLit') {
          emit([OP.GLOBAL_GET, ...uleb128(symGlobalIdx(a.name))], `global.get $sym_${internSym(a.name)}`);
        } else {
          throw new Error(`Unexpected atom ${a.tag} in eqref-returning i32 worker`);
        }
      };

      const emitI32Test = (t: L6_Test) => {
        if (t.kind === 'EqFast') {
          emitI32Atom(t.left);
          emitI32Atom(t.right);
          emit([OP.I32_EQ], 'i32.eq');
          return;
        }
        if (t.kind === 'PrimTest') {
          emitI32Atom(t.args[0]);
          emitI32Atom(t.args[1]);
          const op =
            t.prim === '<' ? OP.I32_LT_S :
            t.prim === '>' ? OP.I32_GT_S :
            t.prim === '<=' ? OP.I32_LE_S :
            t.prim === '>=' ? OP.I32_GE_S : OP.I32_EQ;
          const opName =
            t.prim === '<' ? 'i32.lt_s' :
            t.prim === '>' ? 'i32.gt_s' :
            t.prim === '<=' ? 'i32.le_s' :
            t.prim === '>=' ? 'i32.ge_s' : 'i32.eq';
          emit([op], opName);
          return;
        }
        throw new Error(`Unexpected test kind ${t.kind} in i32 worker`);
      };

      const emitCheckedAddSub = (isAdd: boolean, a: L6_Atom, b: L6_Atom) => {
        const tmp = getOvTmp();
        emitI32Atom(a);
        emitI32Atom(b);
        emit([isAdd ? OP.I32_ADD : OP.I32_SUB], isAdd ? 'i32.add' : 'i32.sub');
        emit([OP.LOCAL_TEE, ...uleb128(tmp)], 'local.tee $ov');
        emit([OP.I32_CONST, 1], 'i32.const 1');
        emit([OP.I32_SHL], 'i32.shl');
        emit([OP.I32_CONST, 1], 'i32.const 1');
        emit([OP.I32_SHR_S], 'i32.shr_s');
        emit([OP.LOCAL_GET, ...uleb128(tmp)], 'local.get $ov');
        emit([OP.I32_NE], 'i32.ne');
        emit([OP.IF, 0x40], 'if');
        emit([OP.THROW, ...uleb128(TAG_IDX.I31_OVERFLOW)], '  throw $i31_overflow');
        emit([OP.END], 'end');
        emit([OP.LOCAL_GET, ...uleb128(tmp)], 'local.get $ov');
      };

      const retValByte = spec.returnKind === 'i32' ? VAL.I32 : VAL.EQREF;
      const retWatStr = spec.returnKind === 'i32' ? 'i32' : 'eqref';

      const hasWorkerSelfTail = (a: L6_AExpr): boolean => {
        if (a.tag === 'Let') return hasWorkerSelfTail(a.body);
        const c = a.expr;
        if (c.tag === 'DirectCall') return c.tail && c.fn === fn.name;
        if (c.tag === 'If') return hasWorkerSelfTail(c.conseq) || hasWorkerSelfTail(c.alt);
        return false;
      };
      const useWorkerSelfLoop = hasWorkerSelfTail(fn.body);
      let wLoopDepth = 0;

      const emitWorkerC = (c: L6_CExpr, needI32: boolean) => {
        if (c.tag === 'Atom') {
          if (needI32) emitI32Atom(c.atom);
          else emitBoxedAtom(c.atom);
          return;
        }
        if (c.tag === 'PrimCall') {
          emitCheckedAddSub(c.prim === '+', c.args[0], c.args[1]);
          return;
        }
        if (c.tag === 'TryInline' && c.handlerBody) {
          tryTableCount++;
          emit([OP.BLOCK, VAL.I32], 'block $try_done (result i32)');
          emit([OP.BLOCK, VAL.EQREF], '  block $try_catch (result eqref)');
          emit(
            [OP.TRY_TABLE, VAL.I32, 0x01, 0x00, ...uleb128(TAG_IDX.SHEN_ERR), 0x00],
            '    try_table (result i32) (catch $shen_err $try_catch)'
          );
          wLoopDepth += 3;
          emitWorkerA(c.body, true);
          wLoopDepth -= 2;
          emit([OP.END], '    end ;; try_table');
          emit([OP.BR, 1], '    br $try_done');
          emit([OP.END], '  end ;; $try_catch');
          emit([OP.DROP], '  drop ;; unused $Err');
          emitWorkerA(c.handlerBody, true);
          wLoopDepth -= 1;
          emit([OP.END], 'end ;; $try_done');
          return;
        }
        if (c.tag === 'DirectCall') {
          if (useWorkerSelfLoop && c.tail && c.fn === fn.name) {
            tailCallInstructions++;
            const updates: number[] = [];
            for (let i = 0; i < c.args.length; i++) {
              const a = c.args[i];
              if (a.tag === 'VarRef' && localMap.get(a.name) === i) continue;
              emitI32Atom(a);
              updates.push(i);
            }
            for (let k = updates.length - 1; k >= 0; k--) {
              const pIdx = updates[k];
              emit([OP.LOCAL_SET, ...uleb128(pIdx)], `local.set ${sanitizeWatName(fn.params[pIdx])}`);
            }
            emit([OP.BR, ...uleb128(wLoopDepth)], 'br $self ;; unboxed i32 self-TCO loop');
            return;
          }
          for (const a of c.args) emitI32Atom(a);
          const targetIdx = workerIdx.get(c.fn)!;
          if (c.tail) {
            tailCallInstructions++;
            emit([OP.RETURN_CALL, ...uleb128(targetIdx)], `return_call ${sanitizeWatName(c.fn + '$i32')}`);
          } else {
            emit([OP.CALL, ...uleb128(targetIdx)], `call ${sanitizeWatName(c.fn + '$i32')}`);
          }
          return;
        }
        if (c.tag === 'If') {
          const branchVal = needI32 ? VAL.I32 : retValByte;
          const branchWat = needI32 ? 'i32' : retWatStr;
          emitI32Test(c.test);
          emit([OP.IF, branchVal], `if (result ${branchWat})`);
          wLoopDepth++;
          emitWorkerA(c.conseq, needI32);
          emit([OP.ELSE], 'else');
          emitWorkerA(c.alt, needI32);
          wLoopDepth--;
          emit([OP.END], 'end');
          return;
        }
        throw new Error(`Unsupported CExpr ${c.tag} in i32 worker`);
      };

      const emitWorkerA = (a: L6_AExpr, forceI32 = false) => {
        if (a.tag === 'Halt') {
          emitWorkerC(a.expr, forceI32 || spec.returnKind === 'i32');
        } else {
          emitWorkerC(a.init, true);
          const lIdx = allocI32(a.name);
          emit([OP.LOCAL_SET, ...uleb128(lIdx)], `local.set ${sanitizeWatName(a.name)}`);
          emitWorkerA(a.body, forceI32);
        }
      };

      if (useWorkerSelfLoop) {
        emit([OP.LOOP, retValByte], `loop $self (result ${retWatStr})`);
        emitWorkerA(fn.body);
        emit([OP.END], 'end ;; $self');
      } else {
        emitWorkerA(fn.body);
      }
      emit([OP.END], '');

      return {
        name: `${fn.name}$i32`,
        watName: sanitizeWatName(`${fn.name}$i32`),
        kind: 'i32-worker',
        params,
        results: [spec.returnKind === 'i32' ? I32 : EQ],
        watParams,
        watResults: [`(result ${retWatStr})`],
        locals,
        bodyBytes: bytes,
        watLines: wat.filter((l) => l.length > 0),
        referencedAsFuncref: false,
      };
    });

    return {
      lang: 'L7: WasmGC-IR',
      optLevel: prog.optLevel,
      symbols,
      strings,
      imports,
      functions: [...rtFuncs, ...userFuncs, ...workerFuncs],
      externalFns: { ...prog.externalFns },
      stats: {
        structTypes: 8,
        arrayTypes: 2,
        tailCallInstructions,
        closureAllocations,
        eqFastInstructions,
        tryTableCount,
        i32WorkerCount: workerFuncs.length,
        consCastsEliminated,
        instructionCount: totalInstrs,
      },
    };
  },
  prettyPrint(ir) {
    const userOnly = ir.functions.filter((f) => f.kind !== 'runtime' && f.kind !== 'bridge');
    const header = [
      `; L7 WasmGC-IR (${ir.optLevel})`,
      `; Heap types: 8 structs + 2 arrays | Tags: $shen_err, $i31_overflow`,
      `; Tail calls: ${ir.stats.tailCallInstructions} | Fast ref.eq: ${ir.stats.eqFastInstructions} | Native try_table: ${ir.stats.tryTableCount} | Unboxed i32 workers: ${ir.stats.i32WorkerCount} | Cons casts CSE: ${ir.stats.consCastsEliminated}`,
      '',
    ].join('\n');
    return (
      header +
      userOnly
        .map(
          (f) =>
            `(func ${f.watName} ${f.watParams.join(' ')} ${f.watResults.join(' ')}\n` +
            (f.locals.length
              ? f.locals.map((l) => `  (local ${sanitizeWatName(l.name)} ${l.watType})`).join('\n') + '\n'
              : '') +
            f.watLines.map((l) => `  ${l}`).join('\n') +
            '\n)'
        )
        .join('\n\n')
    );
  },
  measure(ir): PassMetrics {
    const userOnly = ir.functions.filter((f) => f.kind !== 'runtime' && f.kind !== 'bridge');
    return {
      nodeCount: ir.stats.instructionCount,
      fnCount: userOnly.length,
      tailCalls: ir.stats.tailCallInstructions,
      closures: ir.stats.closureAllocations,
      eqFastOps: ir.stats.eqFastInstructions,
    };
  },
};

// ============================================================================
// Inline WasmGC Runtime Helpers
// ============================================================================

function buildRuntimeFunctions(
  RT: Record<string, number>,
  G_NIL: number,
  G_TRUE: number,
  G_FALSE: number,
  IMP: Record<string, number>,
  symbolCount: number,
  ERR_STR: Record<string, number>
): WasmFuncDef[] {
  const EQ = [VAL.EQREF];
  const I32 = [VAL.I32];
  const F64 = [VAL.F64];
  const EXT = [VAL.EXTERNREF];

  const mk = (
    name: string,
    kind: 'runtime' | 'bridge',
    exportName: string | undefined,
    params: number[][],
    results: number[][],
    watParams: string[],
    watResults: string[],
    locals: Array<{ type: number[]; watType: string; name: string }>,
    bodyBytes: number[],
    watLines: string[]
  ): WasmFuncDef => ({
    name,
    watName: name,
    exportName,
    kind,
    params,
    results,
    watParams,
    watResults,
    locals,
    bodyBytes: [...bodyBytes, OP.END],
    watLines,
    referencedAsFuncref: false,
  });

  const rtToF64 = mk(
    '$rt_to_f64', 'runtime', undefined, [EQ], [F64], ['(param $v eqref)'], ['(result f64)'], [],
    [
      OP.LOCAL_GET, 0,
      OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
      OP.IF, VAL.F64,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S, OP.F64_CONVERT_I32_S,
      OP.ELSE,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.FLOAT),
        OP.IF, VAL.F64,
          OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.FLOAT), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.FLOAT), 0,
        OP.ELSE,
          OP.I32_CONST, ...sleb128(ERR_STR.NOT_NUM),
          OP.CALL, ...uleb128(RT.THROW_STR_ID),
          OP.DROP,
          OP.F64_CONST, ...encodeF64(0),
        OP.END,
      OP.END,
    ],
    [';; unboxes i31 or $Float to f64, throwing $shen_err on non-numbers']
  );

  const rtFromF64 = mk(
    '$rt_from_f64', 'runtime', undefined, [F64], [EQ], ['(param $x f64)'], ['(result eqref)'], [],
    [
      OP.LOCAL_GET, 0, OP.LOCAL_GET, 0, OP.F64_TRUNC, OP.F64_EQ,
      OP.LOCAL_GET, 0, OP.F64_CONST, ...encodeF64(-1073741824), OP.F64_GE, OP.I32_AND,
      OP.LOCAL_GET, 0, OP.F64_CONST, ...encodeF64(1073741823), OP.F64_LE, OP.I32_AND,
      OP.IF, VAL.EQREF,
        OP.LOCAL_GET, 0, OP.I32_TRUNC_F64_S, OP.GC_PREFIX, GC.REF_I31,
      OP.ELSE,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.FLOAT),
      OP.END,
    ],
    [';; canonicalizes exact i31-range integers to ref.i31, else $Float']
  );

  const mkArith = (name: string, i32Op: number, f64Op: number, checkOverflow: boolean) => {
    const fastBody = checkOverflow
      ? [
          OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
          OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
          i32Op,
          OP.LOCAL_TEE, 2,
          OP.I32_CONST, 1, OP.I32_SHL, OP.I32_CONST, 1, OP.I32_SHR_S,
          OP.LOCAL_GET, 2, OP.I32_EQ,
          OP.IF, VAL.EQREF,
            OP.LOCAL_GET, 2, OP.GC_PREFIX, GC.REF_I31,
          OP.ELSE,
            OP.LOCAL_GET, 0, OP.CALL, ...uleb128(RT.TO_F64),
            OP.LOCAL_GET, 1, OP.CALL, ...uleb128(RT.TO_F64),
            f64Op,
            OP.CALL, ...uleb128(RT.FROM_F64),
          OP.END,
        ]
      : [
          OP.LOCAL_GET, 0, OP.CALL, ...uleb128(RT.TO_F64),
          OP.LOCAL_GET, 1, OP.CALL, ...uleb128(RT.TO_F64),
          f64Op,
          OP.CALL, ...uleb128(RT.FROM_F64),
        ];

    return mk(
      name, 'runtime', undefined, [EQ, EQ], [EQ], ['(param $a eqref)', '(param $b eqref)'], ['(result eqref)'],
      checkOverflow ? [{ type: I32, watType: 'i32', name: '$r' }] : [],
      checkOverflow
        ? [
            OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
            OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
            OP.I32_AND,
            OP.IF, VAL.EQREF,
              ...fastBody,
            OP.ELSE,
              OP.LOCAL_GET, 0, OP.CALL, ...uleb128(RT.TO_F64),
              OP.LOCAL_GET, 1, OP.CALL, ...uleb128(RT.TO_F64),
              f64Op,
              OP.CALL, ...uleb128(RT.FROM_F64),
            OP.END,
          ]
        : fastBody,
      [';; unboxed i31 fast-path with automatic $Float fallback']
    );
  };

  const rtAdd = mkArith('$rt_add', OP.I32_ADD, OP.F64_ADD, true);
  const rtSub = mkArith('$rt_sub', OP.I32_SUB, OP.F64_SUB, true);
  const rtMul = mkArith('$rt_mul', OP.I32_MUL, OP.F64_MUL, false);
  const rtDiv = mk(
    '$rt_div', 'runtime', undefined, [EQ, EQ], [EQ], ['(param $a eqref)', '(param $b eqref)'], ['(result eqref)'],
    [{ type: F64, watType: 'f64', name: '$fa' }, { type: F64, watType: 'f64', name: '$fb' }],
    [
      OP.LOCAL_GET, 0, OP.CALL, ...uleb128(RT.TO_F64), OP.LOCAL_SET, 2,
      OP.LOCAL_GET, 1, OP.CALL, ...uleb128(RT.TO_F64), OP.LOCAL_TEE, 3,
      OP.F64_CONST, ...encodeF64(0), OP.F64_EQ,
      OP.IF, VAL.EQREF,
        OP.I32_CONST, ...sleb128(ERR_STR.DIV_ZERO),
        OP.CALL, ...uleb128(RT.THROW_STR_ID),
      OP.ELSE,
        OP.LOCAL_GET, 2, OP.LOCAL_GET, 3, OP.F64_DIV,
        OP.CALL, ...uleb128(RT.FROM_F64),
      OP.END,
    ],
    [';; checked division throwing $shen_err on division by zero']
  );

  // Raw i32 comparison helper (used directly by O2 fused branches & wrapped by $rt_cmp)
  const rtCmpI32 = mk(
    '$rt_cmp_i32', 'runtime', undefined, [EQ, EQ, I32], [I32],
    ['(param $a eqref)', '(param $b eqref)', '(param $op i32)'], ['(result i32)'],
    [{ type: F64, watType: 'f64', name: '$fa' }, { type: F64, watType: 'f64', name: '$fb' }],
    [
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
      OP.I32_AND,
      OP.IF, VAL.I32,
        OP.LOCAL_GET, 2, OP.I32_EQZ,
        OP.IF, VAL.I32,
          OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
          OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
          OP.I32_LT_S,
        OP.ELSE,
          OP.LOCAL_GET, 2, OP.I32_CONST, 1, OP.I32_EQ,
          OP.IF, VAL.I32,
            OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
            OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
            OP.I32_GT_S,
          OP.ELSE,
            OP.LOCAL_GET, 2, OP.I32_CONST, 2, OP.I32_EQ,
            OP.IF, VAL.I32,
              OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
              OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
              OP.I32_LE_S,
            OP.ELSE,
              OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
              OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S,
              OP.I32_GE_S,
            OP.END,
          OP.END,
        OP.END,
      OP.ELSE,
        OP.LOCAL_GET, 0, OP.CALL, ...uleb128(RT.TO_F64), OP.LOCAL_SET, 3,
        OP.LOCAL_GET, 1, OP.CALL, ...uleb128(RT.TO_F64), OP.LOCAL_SET, 4,
        OP.LOCAL_GET, 2, OP.I32_EQZ,
        OP.IF, VAL.I32,
          OP.LOCAL_GET, 3, OP.LOCAL_GET, 4, OP.F64_LT,
        OP.ELSE,
          OP.LOCAL_GET, 2, OP.I32_CONST, 1, OP.I32_EQ,
          OP.IF, VAL.I32,
            OP.LOCAL_GET, 3, OP.LOCAL_GET, 4, OP.F64_GT,
          OP.ELSE,
            OP.LOCAL_GET, 2, OP.I32_CONST, 2, OP.I32_EQ,
            OP.IF, VAL.I32,
              OP.LOCAL_GET, 3, OP.LOCAL_GET, 4, OP.F64_LE,
            OP.ELSE,
              OP.LOCAL_GET, 3, OP.LOCAL_GET, 4, OP.F64_GE,
            OP.END,
          OP.END,
        OP.END,
      OP.END,
    ],
    [';; raw i32 comparison helper']
  );

  const rtCmp = mk(
    '$rt_cmp', 'runtime', undefined, [EQ, EQ, I32], [EQ],
    ['(param $a eqref)', '(param $b eqref)', '(param $op i32)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.LOCAL_GET, 1, OP.LOCAL_GET, 2, OP.CALL, ...uleb128(RT.CMP_I32), OP.CALL, ...uleb128(RT.JS_GET_BOOL)],
    ['(call $js_get_bool (call $rt_cmp_i32 (local.get $a) (local.get $b) (local.get $op)))']
  );

  const rtEq = mk(
    '$rt_eq', 'runtime', undefined, [EQ, EQ], [EQ], ['(param $a eqref)', '(param $b eqref)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.LOCAL_GET, 1, OP.CALL, ...uleb128(RT.EQ_BOOL), OP.CALL, ...uleb128(RT.JS_GET_BOOL)],
    ['(call $js_get_bool (call $rt_eq_bool (local.get $a) (local.get $b)))']
  );

  const rtEqBool = mk(
    '$rt_eq_bool', 'runtime', undefined, [EQ, EQ], [I32],
    ['(param $a eqref)', '(param $b eqref)'], ['(result i32)'],
    [
      { type: I32, watType: 'i32', name: '$i' },
      { type: I32, watType: 'i32', name: '$len' },
      { type: refNullType(TYPE_IDX.VEC), watType: '(ref null $Vec)', name: '$va' },
      { type: refNullType(TYPE_IDX.VEC), watType: '(ref null $Vec)', name: '$vb' },
    ],
    [
      OP.LOCAL_GET, 0, OP.LOCAL_GET, 1, OP.REF_EQ,
      OP.IF, 0x40, OP.I32_CONST, 1, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.SYM),
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.SYM),
      OP.I32_AND,
      OP.IF, 0x40,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.SYM), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.SYM), 0,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.SYM), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.SYM), 0,
        OP.I32_EQ, OP.RETURN,
      OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.FLOAT),
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.FLOAT),
      OP.I32_AND,
      OP.IF, 0x40,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.FLOAT), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.FLOAT), 0,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.FLOAT), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.FLOAT), 0,
        OP.F64_EQ, OP.RETURN,
      OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.STR),
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.STR),
      OP.I32_AND,
      OP.IF, 0x40,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.STR), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.STR), 0,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.STR), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.STR), 0,
        OP.CALL, ...uleb128(IMP.STR_EQ), OP.RETURN,
      OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CONS),
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CONS),
      OP.I32_AND,
      OP.IF, 0x40,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), 0,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), 0,
        OP.CALL, ...uleb128(RT.EQ_BOOL), OP.I32_EQZ,
        OP.IF, 0x40, OP.I32_CONST, 0, OP.RETURN, OP.END,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), 1,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), 1,
        OP.RETURN_CALL, ...uleb128(RT.EQ_BOOL),
      OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.VEC),
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.VEC),
      OP.I32_AND,
      OP.IF, 0x40,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.VEC), OP.LOCAL_TEE, 4,
        OP.GC_PREFIX, GC.ARRAY_LEN, OP.LOCAL_TEE, 3,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.VEC), OP.LOCAL_TEE, 5,
        OP.GC_PREFIX, GC.ARRAY_LEN, OP.I32_NE,
        OP.IF, 0x40, OP.I32_CONST, 0, OP.RETURN, OP.END,
        OP.I32_CONST, 0, OP.LOCAL_SET, 2,
        OP.BLOCK, 0x40,
          OP.LOOP, 0x40,
            OP.LOCAL_GET, 2, OP.LOCAL_GET, 3, OP.I32_GE_S, OP.BR_IF, 1,
            OP.LOCAL_GET, 4, OP.LOCAL_GET, 2, OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.VEC),
            OP.LOCAL_GET, 5, OP.LOCAL_GET, 2, OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.VEC),
            OP.CALL, ...uleb128(RT.EQ_BOOL), OP.I32_EQZ,
            OP.IF, 0x40, OP.I32_CONST, 0, OP.RETURN, OP.END,
            OP.LOCAL_GET, 2, OP.I32_CONST, 1, OP.I32_ADD, OP.LOCAL_SET, 2,
            OP.BR, 0,
          OP.END,
        OP.END,
        OP.I32_CONST, 1, OP.RETURN,
      OP.END,
      OP.I32_CONST, 0,
    ],
    [';; structural equality']
  );

  const rtApply1 = mk(
    '$rt_apply1', 'runtime', 'apply1', [EQ, EQ], [EQ],
    ['(param $callee eqref)', '(param $arg eqref)'], ['(result eqref)'],
    [{ type: refNullType(TYPE_IDX.CLOSURE), watType: '(ref null $Closure)', name: '$c' }],
    [
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CLOSURE), OP.I32_EQZ,
      OP.IF, 0x40,
        OP.I32_CONST, ...sleb128(ERR_STR.NOT_CLOSURE),
        OP.CALL, ...uleb128(RT.THROW_STR_ID),
        OP.RETURN,
      OP.END,
      OP.LOCAL_GET, 0,
      OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CLOSURE),
      OP.LOCAL_TEE, 2,
      OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CLOSURE), 1,
      OP.LOCAL_GET, 1,
      OP.LOCAL_GET, 2,
      OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CLOSURE), 0,
      OP.RETURN_CALL_REF, ...uleb128(TYPE_IDX.FN1),
    ],
    [';; checked closure application via return_call_ref $Fn1']
  );

  const rtIsTrue = mk(
    '$rt_is_true', 'runtime', undefined, [EQ], [I32], ['(param $v eqref)'], ['(result i32)'], [],
    [OP.LOCAL_GET, 0, OP.GLOBAL_GET, ...uleb128(G_TRUE), OP.REF_EQ],
    ['(ref.eq (local.get $v) (global.get $g_true))']
  );

  // Native Wasm 3.0 throw helper for simple-error (zero JS call when msg is $Str!)
  const rtThrowErr = mk(
    '$rt_throw_err', 'runtime', undefined, [EQ], [EQ], ['(param $msg eqref)'], ['(result eqref)'], [],
    [
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.STR),
      OP.IF, VAL.EXTERNREF,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.STR), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.STR), 0,
      OP.ELSE,
        OP.LOCAL_GET, 0, OP.CALL, ...uleb128(IMP.VAL_TO_STR),
        OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.STR), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.STR), 0,
      OP.END,
      OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.ERR),
      OP.THROW, ...uleb128(TAG_IDX.SHEN_ERR),
    ],
    [';; wraps message in $Err and throws native Wasm tag $shen_err']
  );

  const rtThrowStrId = mk(
    '$rt_throw_str_id', 'runtime', undefined, [I32], [EQ], ['(param $id i32)'], ['(result eqref)'], [],
    [
      OP.LOCAL_GET, 0,
      OP.CALL, ...uleb128(IMP.CONST_STR),
      OP.CALL, ...uleb128(RT.THROW_ERR),
    ],
    [';; throws static runtime error string as catchable $shen_err']
  );

  const rtVecNew = mk(
    '$rt_vec_new', 'runtime', undefined, [EQ], [EQ], ['(param $n eqref)'], ['(result eqref)'],
    [{ type: I32, watType: 'i32', name: '$len' }],
    [
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
      OP.IF, VAL.EQREF,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S, OP.LOCAL_TEE, 1,
        OP.I32_CONST, 0, OP.I32_GE_S,
        OP.IF, VAL.EQREF,
          OP.GLOBAL_GET, ...uleb128(G_NIL), OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.ARRAY_NEW, ...uleb128(TYPE_IDX.VEC),
        OP.ELSE,
          OP.I32_CONST, ...sleb128(ERR_STR.VEC_SIZE), OP.CALL, ...uleb128(RT.THROW_STR_ID),
        OP.END,
      OP.ELSE,
        OP.I32_CONST, ...sleb128(ERR_STR.VEC_SIZE), OP.CALL, ...uleb128(RT.THROW_STR_ID),
      OP.END,
    ],
    [';; checked absvector allocation throwing $shen_err on invalid size']
  );

  const rtVecGet = mk(
    '$rt_vec_get', 'runtime', undefined, [EQ, EQ], [EQ], ['(param $v eqref)', '(param $i eqref)'], ['(result eqref)'],
    [
      { type: refNullType(TYPE_IDX.VEC), watType: '(ref null $Vec)', name: '$vec' },
      { type: I32, watType: 'i32', name: '$idx' },
    ],
    [
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.VEC),
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
      OP.I32_AND,
      OP.IF, VAL.EQREF,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.VEC), OP.LOCAL_SET, 2,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S, OP.LOCAL_TEE, 3,
        // Check: idx <_u len (single unsigned compare catches both idx < 0 and idx >= len!)
        OP.LOCAL_GET, 2, OP.GC_PREFIX, GC.ARRAY_LEN, OP.I32_LT_U,
        OP.IF, VAL.EQREF,
          OP.LOCAL_GET, 2, OP.LOCAL_GET, 3, OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.VEC),
        OP.ELSE,
          OP.I32_CONST, ...sleb128(ERR_STR.VEC_BOUNDS), OP.CALL, ...uleb128(RT.THROW_STR_ID),
        OP.END,
      OP.ELSE,
        OP.I32_CONST, ...sleb128(ERR_STR.VEC_BOUNDS), OP.CALL, ...uleb128(RT.THROW_STR_ID),
      OP.END,
    ],
    [';; bounds-checked <-address throwing catchable $shen_err (never Wasm trap)']
  );

  const rtVecSet = mk(
    '$rt_vec_set', 'runtime', undefined, [EQ, EQ, EQ], [EQ],
    ['(param $v eqref)', '(param $i eqref)', '(param $x eqref)'], ['(result eqref)'],
    [
      { type: refNullType(TYPE_IDX.VEC), watType: '(ref null $Vec)', name: '$vec' },
      { type: I32, watType: 'i32', name: '$idx' },
    ],
    [
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.VEC),
      OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31,
      OP.I32_AND,
      OP.IF, VAL.EQREF,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.VEC), OP.LOCAL_SET, 3,
        OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.REF_CAST, HEAP.I31, OP.GC_PREFIX, GC.I31_GET_S, OP.LOCAL_TEE, 4,
        OP.LOCAL_GET, 3, OP.GC_PREFIX, GC.ARRAY_LEN, OP.I32_LT_U,
        OP.IF, VAL.EQREF,
          OP.LOCAL_GET, 3, OP.LOCAL_GET, 4, OP.LOCAL_GET, 2, OP.GC_PREFIX, GC.ARRAY_SET, ...uleb128(TYPE_IDX.VEC),
          OP.LOCAL_GET, 0,
        OP.ELSE,
          OP.I32_CONST, ...sleb128(ERR_STR.VEC_BOUNDS), OP.CALL, ...uleb128(RT.THROW_STR_ID),
        OP.END,
      OP.ELSE,
        OP.I32_CONST, ...sleb128(ERR_STR.VEC_BOUNDS), OP.CALL, ...uleb128(RT.THROW_STR_ID),
      OP.END,
    ],
    [';; bounds-checked address-> throwing catchable $shen_err (never Wasm trap)']
  );

  const rtErrToStr = mk(
    '$rt_err_to_str', 'runtime', undefined, [EQ], [EQ], ['(param $e eqref)'], ['(result eqref)'], [],
    [
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.ERR),
      OP.IF, VAL.EQREF,
        OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.ERR),
        OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.ERR), 0,
        OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.STR),
      OP.ELSE,
        OP.I32_CONST, ...sleb128(ERR_STR.NOT_ERR), OP.CALL, ...uleb128(RT.THROW_STR_ID),
      OP.END,
    ],
    [';; checked error-to-string throwing $shen_err on non-error']
  );

  const jsGetNil = mk('$js_get_nil', 'bridge', '$get_nil', [], [EQ], [], ['(result eqref)'], [],
    [OP.GLOBAL_GET, ...uleb128(G_NIL)], ['global.get $g_nil']);

  const jsGetBool = mk('$js_get_bool', 'bridge', '$get_bool', [I32], [EQ], ['(param $b i32)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.IF, VAL.EQREF, OP.GLOBAL_GET, ...uleb128(G_TRUE), OP.ELSE, OP.GLOBAL_GET, ...uleb128(G_FALSE), OP.END],
    [';; boxes i32 to $g_true / $g_false']);

  const jsMakeStr = mk('$js_make_str', 'bridge', '$make_str', [EXT], [EQ], ['(param $s externref)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.STR)], ['struct.new $Str']);

  const jsGetStr = mk('$js_get_str', 'bridge', '$get_str', [EQ], [EXT], ['(param $v eqref)'], ['(result externref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.STR), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.STR), 0], ['struct.get $Str 0']);

  const jsMakeSym = mk('$js_make_sym', 'bridge', '$make_sym', [I32], [EQ], ['(param $id i32)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.SYM)], ['struct.new $Sym']);

  const jsGetSymId = mk('$js_get_sym_id', 'bridge', '$get_sym_id', [EQ], [I32], ['(param $v eqref)'], ['(result i32)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.SYM), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.SYM), 0], ['struct.get $Sym 0']);

  const jsMakeFloat = mk('$js_make_float', 'bridge', '$make_float', [F64], [EQ], ['(param $x f64)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.CALL, ...uleb128(RT.FROM_F64)], ['call $rt_from_f64']);

  const jsGetFloat = mk('$js_get_float', 'bridge', '$get_float', [EQ], [F64], ['(param $v eqref)'], ['(result f64)'], [],
    [OP.LOCAL_GET, 0, OP.CALL, ...uleb128(RT.TO_F64)], ['call $rt_to_f64']);

  const jsMakeCons = mk('$js_make_cons', 'bridge', '$make_cons', [EQ, EQ], [EQ], ['(param $h eqref)', '(param $t eqref)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.CONS)], ['struct.new $Cons']);

  const jsConsHd = mk('$js_cons_hd', 'bridge', '$cons_hd', [EQ], [EQ], ['(param $v eqref)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), 0], ['struct.get $Cons 0']);

  const jsConsTl = mk('$js_cons_tl', 'bridge', '$cons_tl', [EQ], [EQ], ['(param $v eqref)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.CONS), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.CONS), 1], ['struct.get $Cons 1']);

  const jsMakeVec = mk('$js_make_vec', 'bridge', '$make_vec', [I32], [EQ], ['(param $n i32)'], ['(result eqref)'], [],
    [OP.GLOBAL_GET, ...uleb128(G_NIL), OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.ARRAY_NEW, ...uleb128(TYPE_IDX.VEC)], ['array.new $Vec']);

  const jsVecLen = mk('$js_vec_len', 'bridge', '$vec_len', [EQ], [I32], ['(param $v eqref)'], ['(result i32)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.VEC), OP.GC_PREFIX, GC.ARRAY_LEN], ['array.len']);

  const jsVecGet = mk('$js_vec_get', 'bridge', '$vec_get', [EQ, I32], [EQ], ['(param $v eqref)', '(param $i i32)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.VEC), OP.LOCAL_GET, 1, OP.GC_PREFIX, GC.ARRAY_GET, ...uleb128(TYPE_IDX.VEC)], ['array.get $Vec']);

  const jsVecSet = mk('$js_vec_set', 'bridge', '$vec_set', [EQ, I32, EQ], [EQ], ['(param $v eqref)', '(param $i i32)', '(param $x eqref)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.VEC), OP.LOCAL_GET, 1, OP.LOCAL_GET, 2, OP.GC_PREFIX, GC.ARRAY_SET, ...uleb128(TYPE_IDX.VEC), OP.LOCAL_GET, 0], ['array.set $Vec']);

  const jsMakeErr = mk('$js_make_err', 'bridge', '$make_err', [EXT], [EQ], ['(param $m externref)'], ['(result eqref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.ERR)], ['struct.new $Err']);

  const jsGetErr = mk('$js_get_err', 'bridge', '$get_err', [EQ], [EXT], ['(param $v eqref)'], ['(result externref)'], [],
    [OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_CAST, ...sleb128(TYPE_IDX.ERR), OP.GC_PREFIX, GC.STRUCT_GET, ...uleb128(TYPE_IDX.ERR), 0], ['struct.get $Err 0']);

  const jsTag = mk('$js_tag', 'bridge', '$tag', [EQ], [I32], ['(param $v eqref)'], ['(result i32)'], [],
    [
      OP.LOCAL_GET, 0, OP.GLOBAL_GET, ...uleb128(G_NIL), OP.REF_EQ, OP.IF, 0x40, OP.I32_CONST, 0, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GLOBAL_GET, ...uleb128(G_TRUE), OP.REF_EQ, OP.IF, 0x40, OP.I32_CONST, 1, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GLOBAL_GET, ...uleb128(G_FALSE), OP.REF_EQ, OP.IF, 0x40, OP.I32_CONST, 2, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, HEAP.I31, OP.IF, 0x40, OP.I32_CONST, 3, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.FLOAT), OP.IF, 0x40, OP.I32_CONST, 4, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.SYM), OP.IF, 0x40, OP.I32_CONST, 5, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.STR), OP.IF, 0x40, OP.I32_CONST, 6, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CONS), OP.IF, 0x40, OP.I32_CONST, 7, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.VEC), OP.IF, 0x40, OP.I32_CONST, 8, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.CLOSURE), OP.IF, 0x40, OP.I32_CONST, 9, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.GC_PREFIX, GC.REF_TEST, ...sleb128(TYPE_IDX.ERR), OP.IF, 0x40, OP.I32_CONST, 10, OP.RETURN, OP.END,
      OP.I32_CONST, ...sleb128(-1),
    ],
    [';; runtime type discriminator']
  );

  const symSwitchBytes: number[] = [];
  for (let i = 0; i < symbolCount; i++) {
    symSwitchBytes.push(
      OP.LOCAL_GET, 0, OP.I32_CONST, ...sleb128(i), OP.I32_EQ,
      OP.IF, 0x40, OP.GLOBAL_GET, ...uleb128(3 + i), OP.RETURN, OP.END
    );
  }
  symSwitchBytes.push(OP.GLOBAL_GET, ...uleb128(G_NIL));

  const jsStaticSym = mk('$js_static_sym', 'bridge', '$static_sym', [I32], [EQ], ['(param $idx i32)'], ['(result eqref)'], [],
    symSwitchBytes, [`;; returns canonical static $Sym global`]);

  return [
    rtToF64, rtFromF64, rtAdd, rtSub, rtMul, rtDiv, rtCmpI32, rtCmp, rtEq, rtEqBool, rtApply1, rtIsTrue, rtThrowErr,
    rtThrowStrId, rtVecNew, rtVecGet, rtVecSet, rtErrToStr,
    jsGetNil, jsGetBool, jsMakeStr, jsGetStr, jsMakeSym, jsGetSymId, jsMakeFloat, jsGetFloat,
    jsMakeCons, jsConsHd, jsConsTl, jsMakeVec, jsVecLen, jsVecGet, jsVecSet, jsMakeErr, jsGetErr, jsTag, jsStaticSym,
  ];
}

// ============================================================================
// PASS 8: emit-wasmgc-binary-and-wat (L7: WasmGC-IR -> L8: WasmGC Binary + WAT)
// ============================================================================

const L8_SPEC: LanguageSpec<L8_WasmGCArtifact> = {
  id: 'L8',
  name: 'WasmGC Binary',
  summary: 'Executable WebAssembly 3.0 GC + Exception Handling binary bytes verified by WebAssembly.validate() alongside full WAT text.',
  grammar: [
    'Module ::= 0x00 0x61 0x73 0x6D 0x01 0x00 0x00 0x00',
    '         | TypeSec(0x01) ImportSec(0x02) FuncSec(0x03) TagSec(0x0D)',
    '         | GlobalSec(0x06) ExportSec(0x07) ElemSec(0x09) CodeSec(0x0A)',
  ],
  removedForms: ['Symbolic WasmGC-IR'],
  addedForms: ['Executable .wasm binary (Uint8Array)', 'Human-readable .wat text'],
  verify(ir) {
    if (!ir.valid) {
      throw new Error(`L8 WasmGC binary validation failed: ${ir.validationError ?? 'invalid bytecode'}`);
    }
  },
};

export const pass8EmitWasmGC: Nanopass<L7_WasmGCModule, L8_WasmGCArtifact> = {
  id: 'emit-wasmgc',
  index: 8,
  name: 'Emit WasmGC Binary & WAT',
  summary: 'Serializes the WasmGC module into executable WebAssembly 3.0 binary bytes (GC + Tail Calls + Exception Handling) and validates via WebAssembly.validate().',
  sourceLang: 'L7: WasmGC-IR',
  targetLang: L8_SPEC,
  transform(mod) {
    const coreTypes: number[][] = [
      [0x5f, 0x00],
      [0x5f, 0x01, VAL.I32, 0x00],
      [0x5f, 0x01, VAL.F64, 0x00],
      [0x5f, 0x01, VAL.I32, 0x00],
      [0x5f, 0x01, VAL.EXTERNREF, 0x00],
      [0x5f, 0x02, VAL.EQREF, 0x01, VAL.EQREF, 0x01],
      [0x5e, VAL.EQREF, 0x01],
      [0x5e, VAL.EQREF, 0x01],
      [0x60, 0x02, ...refNullType(TYPE_IDX.ENV), VAL.EQREF, 0x01, VAL.EQREF],
      [0x5f, 0x02, ...refNullType(TYPE_IDX.FN1), 0x00, ...refNullType(TYPE_IDX.ENV), 0x00],
      [0x5f, 0x01, VAL.EXTERNREF, 0x00],
    ];

    const funcTypeCache = new Map<string, number>();
    const fn1Key = JSON.stringify({ p: [refNullType(TYPE_IDX.ENV), [VAL.EQREF]], r: [[VAL.EQREF]] });
    funcTypeCache.set(fn1Key, TYPE_IDX.FN1);

    const extraTypes: number[][] = [];
    const getFuncTypeIdx = (params: number[][], results: number[][]): number => {
      const key = JSON.stringify({ p: params, r: results });
      const existing = funcTypeCache.get(key);
      if (existing !== undefined) return existing;
      const idx = coreTypes.length + extraTypes.length;
      extraTypes.push([0x60, ...encodeVec(params), ...encodeVec(results)]);
      funcTypeCache.set(key, idx);
      return idx;
    };

    const errTagTypeIdx = getFuncTypeIdx([[VAL.EQREF]], []);
    const ovTagTypeIdx = getFuncTypeIdx([], []);

    const importTypeIdxs = mod.imports.map((imp) => getFuncTypeIdx(imp.params, imp.results));
    const funcTypeIdxs = mod.functions.map((f) => getFuncTypeIdx(f.params, f.results));

    const allRecTypes = [...coreTypes, ...extraTypes];
    const typeSecPayload = [0x01, 0x4e, ...encodeVec(allRecTypes)];

    // Import Section (id = 2)
    const importEntries = mod.imports.map((imp, i) => [
      ...encodeName(imp.module),
      ...encodeName(imp.name),
      0x00,
      ...uleb128(importTypeIdxs[i]),
    ]);
    const importSecPayload = encodeVec(importEntries);

    // Function Section (id = 3)
    const funcSecPayload = encodeVec(funcTypeIdxs.map((t) => uleb128(t)));

    // Tag Section (id = 13 / 0x0D) — must appear before Global Section (6)!
    const tagSecPayload = encodeVec([
      [0x00, ...uleb128(errTagTypeIdx)], // tag 0: $shen_err (param eqref)
      [0x00, ...uleb128(ovTagTypeIdx)],  // tag 1: $i31_overflow ()
    ]);

    // Global Section (id = 6)
    const globalEntries: number[][] = [
      [VAL.REF, ...sleb128(TYPE_IDX.NIL), 0x00, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.NIL), OP.END],
      [VAL.REF, ...sleb128(TYPE_IDX.BOOL), 0x00, OP.I32_CONST, 1, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.BOOL), OP.END],
      [VAL.REF, ...sleb128(TYPE_IDX.BOOL), 0x00, OP.I32_CONST, 0, OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.BOOL), OP.END],
    ];
    for (let i = 0; i < mod.symbols.length; i++) {
      globalEntries.push([
        VAL.REF, ...sleb128(TYPE_IDX.SYM), 0x00,
        OP.I32_CONST, ...sleb128(i),
        OP.GC_PREFIX, GC.STRUCT_NEW, ...uleb128(TYPE_IDX.SYM),
        OP.END,
      ]);
    }
    const globalSecPayload = encodeVec(globalEntries);

    // Export Section (id = 7) — export functions AND $err_tag (kind = 0x04) for JS host interop!
    const exportNames: string[] = [];
    const exportEntries: number[][] = [];
    const importOffset = mod.imports.length;
    mod.functions.forEach((f, i) => {
      if (f.exportName) {
        exportNames.push(f.exportName);
        exportEntries.push([...encodeName(f.exportName), 0x00, ...uleb128(importOffset + i)]);
      }
    });
    exportNames.push('$err_tag');
    exportEntries.push([...encodeName('$err_tag'), 0x04, ...uleb128(TAG_IDX.SHEN_ERR)]);
    const exportSecPayload = encodeVec(exportEntries);

    // Declarative Element Section (id = 9)
    const refFuncIdxs: number[] = [];
    mod.functions.forEach((f, i) => {
      if (f.referencedAsFuncref) refFuncIdxs.push(importOffset + i);
    });
    const elemSecPayload =
      refFuncIdxs.length > 0
        ? [0x01, 0x03, 0x00, ...encodeVec(refFuncIdxs.map((idx) => uleb128(idx)))]
        : [];

    // Code Section (id = 10)
    const codeEntries = mod.functions.map((f) => {
      const localGroups: Array<{ count: number; type: number[] }> = [];
      for (const loc of f.locals) {
        const last = localGroups[localGroups.length - 1];
        if (last && last.type.length === loc.type.length && last.type.every((b, k) => b === loc.type[k])) {
          last.count++;
        } else {
          localGroups.push({ count: 1, type: loc.type });
        }
      }
      const localsBytes = encodeVec(localGroups.map((g) => [...uleb128(g.count), ...g.type]));
      const body = [...localsBytes, ...f.bodyBytes];
      return [...uleb128(body.length), ...body];
    });
    const codeSecPayload = encodeVec(codeEntries);

    const binary = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d,
      0x01, 0x00, 0x00, 0x00,
      ...encodeSection(1, typeSecPayload),
      ...encodeSection(2, importSecPayload),
      ...encodeSection(3, funcSecPayload),
      ...encodeSection(13, tagSecPayload),
      ...encodeSection(6, globalSecPayload),
      ...encodeSection(7, exportSecPayload),
      ...encodeSection(9, elemSecPayload),
      ...encodeSection(10, codeSecPayload),
    ]);

    let valid = false;
    let validationError: string | null = null;
    try {
      valid = WebAssembly.validate(binary);
      if (!valid) {
        new WebAssembly.Module(binary);
      }
    } catch (e) {
      valid = false;
      validationError = e instanceof Error ? e.message : String(e);
    }

    const wat = renderWAT(mod);
    const userCount = mod.functions.filter((f) => f.kind !== 'runtime' && f.kind !== 'bridge').length;

    return {
      lang: 'L8: WasmGC Binary',
      optLevel: mod.optLevel,
      binary,
      wat,
      valid,
      validationError,
      symbols: mod.symbols,
      strings: mod.strings,
      exports: exportNames,
      externalFns: mod.externalFns,
      stats: {
        binaryBytes: binary.length,
        watLines: wat.split('\n').length,
        fnCount: userCount,
        tailCalls: mod.stats.tailCallInstructions,
        closures: mod.stats.closureAllocations,
        eqFastOps: mod.stats.eqFastInstructions,
        tryTables: mod.stats.tryTableCount,
        i32Workers: mod.stats.i32WorkerCount,
        consCastsEliminated: mod.stats.consCastsEliminated,
      },
    };
  },
  prettyPrint(ir) {
    return ir.wat;
  },
  measure(ir): PassMetrics {
    return {
      nodeCount: ir.stats.binaryBytes,
      fnCount: ir.stats.fnCount,
      tailCalls: ir.stats.tailCalls,
      closures: ir.stats.closures,
      eqFastOps: ir.stats.eqFastOps,
    };
  },
};

function renderWAT(mod: L7_WasmGCModule): string {
  const lines: string[] = [
    `(module ;; optLevel=${mod.optLevel}`,
    '  ;; ── WasmGC Recursive Type Group (Zero linear memory, GC-managed Shen heap) ──',
    '  (rec',
    '    (type $Nil     (struct))',
    '    (type $Bool    (struct (field i32)))',
    '    (type $Float   (struct (field f64)))',
    '    (type $Sym     (struct (field i32)))',
    '    (type $Str     (struct (field externref)))',
    '    (type $Cons    (struct (field (mut eqref)) (field (mut eqref))))',
    '    (type $Vec     (array (mut eqref)))',
    '    (type $Env     (array (mut eqref)))',
    '    (type $Fn1     (func (param (ref null $Env) eqref) (result eqref)))',
    '    (type $Closure (struct (field (ref null $Fn1)) (field (ref null $Env))))',
    '    (type $Err     (struct (field externref)))',
    '  )',
    '',
    '  ;; ── Native Wasm 3.0 Exception Tags ──',
    '  (tag $shen_err (export "$err_tag") (param eqref))',
    '  (tag $i31_overflow)',
    '',
    '  ;; ── Minimal JS Host Interop Imports ──',
  ];

  for (const imp of mod.imports) {
    const ps = imp.watParams.length ? ' ' + imp.watParams.map((t) => `(param ${t})`).join(' ') : '';
    const rs = imp.watResults.length ? ' ' + imp.watResults.map((t) => `(result ${t})`).join(' ') : '';
    lines.push(`  (import "${imp.module}" "${imp.name}" (func $${imp.module}.${imp.name}${ps}${rs}))`);
  }

  lines.push('');
  lines.push('  ;; ── Canonical Singletons & Interned Symbols ──');
  lines.push('  (global $g_nil   (ref $Nil)  (struct.new $Nil))');
  lines.push('  (global $g_true  (ref $Bool) (struct.new $Bool (i32.const 1)))');
  lines.push('  (global $g_false (ref $Bool) (struct.new $Bool (i32.const 0)))');
  mod.symbols.forEach((sym, i) => {
    lines.push(`  (global $sym_${i} (ref $Sym) (struct.new $Sym (i32.const ${i}))) ;; '${sym}`);
  });

  const declFuncs = mod.functions.filter((f) => f.referencedAsFuncref);
  if (declFuncs.length > 0) {
    lines.push('');
    lines.push(`  (elem declare func ${declFuncs.map((f) => f.watName).join(' ')})`);
  }

  lines.push('');
  lines.push('  ;; ── Compiled Shen / KLambda Functions & Specialized i32 Workers ──');
  for (const f of mod.functions) {
    if (f.kind === 'runtime' || f.kind === 'bridge') continue;
    const exp = f.exportName ? ` (export "${f.exportName}")` : '';
    const ps = f.watParams.length ? ' ' + f.watParams.join(' ') : '';
    const rs = f.watResults.length ? ' ' + f.watResults.join(' ') : '';
    lines.push(`  (func ${f.watName}${exp}${ps}${rs}`);
    for (const loc of f.locals) {
      lines.push(`    (local ${sanitizeWatName(loc.name)} ${loc.watType})`);
    }
    for (const l of f.watLines) {
      lines.push(`    ${l}`);
    }
    lines.push('  )');
    lines.push('');
  }

  lines.push('  ;; (+ 13 inline WasmGC runtime helpers & 19 JS interop bridge exports compiled into binary)');
  lines.push(')');
  return lines.join('\n');
}
```

## File: src/compiler/wasmgc/runtime.ts
```typescript
/**
 * Minimal WasmGC + JS Host Interop Runtime & Hybrid eval-kl Interpreter
 *
 * Bridges both O0 (JS try/catch trap_call) and O2 (native Wasm 3.0 WebAssembly.Exception
 * using the module's exported $err_tag so host errors are caught natively by Wasm try_table).
 */

import type { L8_WasmGCArtifact } from './lower';

export type WasmVal = unknown;

interface WasmExceptionConstructor {
  new (tag: unknown, payload: unknown[]): Error & {
    is: (tag: unknown) => boolean;
    getArg: (tag: unknown, index: number) => WasmVal;
  };
}

interface BridgeExports {
  main: () => WasmVal;
  apply1: (callee: WasmVal, arg: WasmVal) => WasmVal;
  $err_tag?: unknown;
  $get_nil: () => WasmVal;
  $get_bool: (b: number) => WasmVal;
  $make_str: (s: string) => WasmVal;
  $get_str: (v: WasmVal) => string;
  $make_sym: (id: number) => WasmVal;
  $get_sym_id: (v: WasmVal) => number;
  $make_float: (x: number) => WasmVal;
  $get_float: (v: WasmVal) => number;
  $make_cons: (h: WasmVal, t: WasmVal) => WasmVal;
  $cons_hd: (v: WasmVal) => WasmVal;
  $cons_tl: (v: WasmVal) => WasmVal;
  $make_vec: (n: number) => WasmVal;
  $vec_len: (v: WasmVal) => number;
  $vec_get: (v: WasmVal, i: number) => WasmVal;
  $vec_set: (v: WasmVal, i: number, x: WasmVal) => WasmVal;
  $make_err: (m: string) => WasmVal;
  $get_err: (v: WasmVal) => string;
  $tag: (v: WasmVal) => number;
  $static_sym: (idx: number) => WasmVal;
  [key: string]: unknown;
}

class ShenRuntimeError extends Error {
  wasmErr: WasmVal;
  constructor(message: string, wasmErr: WasmVal) {
    super(message);
    this.name = 'ShenRuntimeError';
    this.wasmErr = wasmErr;
  }
}

export interface ExecutionResult {
  ok: boolean;
  valueText: string;
  valueType: string;
  stdout: string[];
  durationMs: number;
  error?: string;
}

export interface WasmGCInstance {
  exports: BridgeExports;
  runMain: () => ExecutionResult;
  callExport: (fnName: string, ...args: WasmVal[]) => WasmVal;
  formatValue: (v: WasmVal) => string;
  describeType: (v: WasmVal) => string;
  jsToWasm: (v: unknown) => WasmVal;
  getStdout: () => string[];
  clearStdout: () => void;
}

function getWasmExceptionCtor(): WasmExceptionConstructor | null {
  const WA = WebAssembly as unknown as { Exception?: WasmExceptionConstructor };
  return typeof WA.Exception === 'function' ? WA.Exception : null;
}

export async function instantiateWasmGC(artifact: L8_WasmGCArtifact): Promise<WasmGCInstance> {
  if (!artifact.valid) {
    throw new Error(`Cannot instantiate invalid WasmGC binary: ${artifact.validationError}`);
  }

  let exp!: BridgeExports;
  const stdout: string[] = [];
  const globals = new Map<string, WasmVal>();
  const symNameById: string[] = [...artifact.symbols];
  const symRefByName = new Map<string, WasmVal>();
  const constStrCache: WasmVal[] = new Array(artifact.strings.length);
  const startMs = performance.now();
  const WasmExn = getWasmExceptionCtor();

  // Throw a native WebAssembly.Exception($err_tag, [wasmErr]) when supported so Wasm try_table catches host errors!
  function raiseShenError(msg: string): never {
    const wasmErr = exp.$make_err(msg);
    if (WasmExn && exp.$err_tag) {
      throw new WasmExn(exp.$err_tag, [wasmErr]);
    }
    throw new ShenRuntimeError(msg, wasmErr);
  }

  function extractCaughtWasmErr(e: unknown): { msg: string; wasmErr: WasmVal } {
    if (
      e &&
      typeof e === 'object' &&
      'is' in e &&
      'getArg' in e &&
      typeof (e as { is: unknown }).is === 'function' &&
      typeof (e as { getArg: unknown }).getArg === 'function' &&
      exp.$err_tag &&
      (e as { is: (t: unknown) => boolean }).is(exp.$err_tag)
    ) {
      const wasmErr = (e as { getArg: (t: unknown, i: number) => WasmVal }).getArg(exp.$err_tag, 0);
      return { msg: exp.$get_err(wasmErr), wasmErr };
    }
    if (e instanceof ShenRuntimeError) {
      return { msg: e.message, wasmErr: e.wasmErr };
    }
    const msg = e instanceof Error ? e.message : String(e);
    return { msg, wasmErr: exp.$make_err(msg) };
  }

  function internSymbol(name: string): WasmVal {
    const existing = symRefByName.get(name);
    if (existing !== undefined) return existing;
    const id = symNameById.length;
    symNameById.push(name);
    const ref = exp.$make_sym(id);
    symRefByName.set(name, ref);
    return ref;
  }

  function getSymName(v: WasmVal): string {
    const tag = exp.$tag(v);
    if (tag === 5) {
      const id = exp.$get_sym_id(v);
      return symNameById[id] ?? `#sym:${id}`;
    }
    if (tag === 6) return exp.$get_str(v);
    raiseShenError(`Expected symbol, got ${formatValue(v)}`);
  }

  function formatValue(v: WasmVal, depth = 0): string {
    if (depth > 24) return '...';
    const tag = exp.$tag(v);
    switch (tag) {
      case 0: return '()';
      case 1: return 'true';
      case 2: return 'false';
      case 3:
      case 4: {
        const n = exp.$get_float(v);
        return Object.is(n, -0) ? '0' : String(n);
      }
      case 5: {
        const id = exp.$get_sym_id(v);
        return symNameById[id] ?? `#sym:${id}`;
      }
      case 6:
        return JSON.stringify(exp.$get_str(v));
      case 7: {
        const elems: string[] = [];
        let cur: WasmVal = v;
        let steps = 0;
        while (exp.$tag(cur) === 7 && steps < 64) {
          elems.push(formatValue(exp.$cons_hd(cur), depth + 1));
          cur = exp.$cons_tl(cur);
          steps++;
        }
        if (exp.$tag(cur) === 0) return `[${elems.join(' ')}]`;
        if (steps >= 64) return `[${elems.join(' ')} ...]`;
        return `[${elems.join(' ')} | ${formatValue(cur, depth + 1)}]`;
      }
      case 8: {
        const len = exp.$vec_len(v);
        const preview: string[] = [];
        const lim = Math.min(len, 12);
        for (let i = 0; i < lim; i++) preview.push(formatValue(exp.$vec_get(v, i), depth + 1));
        if (len > lim) preview.push(`...(${len - lim} more)`);
        return `#<absvector:${len} [${preview.join(' ')}]>`;
      }
      case 9: return '#<closure>';
      case 10: return `#<error ${JSON.stringify(exp.$get_err(v))}>`;
      default: return String(v);
    }
  }

  function describeType(v: WasmVal): string {
    const tag = exp.$tag(v);
    switch (tag) {
      case 0: return '$Nil (empty list)';
      case 1:
      case 2: return '$Bool (singleton struct)';
      case 3: return 'i31ref (unboxed 31-bit int)';
      case 4: return '$Float (boxed f64 struct)';
      case 5: return '$Sym (interned symbol struct)';
      case 6: return '$Str (JS externref struct)';
      case 7: return '$Cons (GC cons list)';
      case 8: return '$Vec (GC mutable array)';
      case 9: return '$Closure (GC fn1 + $Env)';
      case 10: return '$Err (error struct)';
      default: return 'eqref';
    }
  }

  function atomToStr(v: WasmVal): string {
    const tag = exp.$tag(v);
    if (tag === 6) return exp.$get_str(v);
    if (tag === 5) return symNameById[exp.$get_sym_id(v)] ?? '';
    return formatValue(v);
  }

  const EVAL_CLOSURE_SYM = Symbol('EvalKlClosure');
  interface EvalKlClosure {
    [EVAL_CLOSURE_SYM]: true;
    call: (arg: WasmVal) => WasmVal;
  }
  const dynamicFns = new Map<string, { params: string[]; body: WasmVal }>();

  function isEvalClosure(v: unknown): v is EvalKlClosure {
    return Boolean(v && typeof v === 'object' && EVAL_CLOSURE_SYM in (v as object));
  }

  function applyCallable(callee: WasmVal, arg: WasmVal): WasmVal {
    if (isEvalClosure(callee)) return callee.call(arg);
    return exp.apply1(callee, arg);
  }

  function wasmEq(a: WasmVal, b: WasmVal): boolean {
    const ta = exp.$tag(a);
    const tb = exp.$tag(b);
    if ((ta === 3 || ta === 4) && (tb === 3 || tb === 4)) {
      return exp.$get_float(a) === exp.$get_float(b);
    }
    if (ta !== tb) return false;
    switch (ta) {
      case 0: return true;
      case 1: case 2: return true;
      case 5: return exp.$get_sym_id(a) === exp.$get_sym_id(b);
      case 6: return exp.$get_str(a) === exp.$get_str(b);
      case 7: return wasmEq(exp.$cons_hd(a), exp.$cons_hd(b)) && wasmEq(exp.$cons_tl(a), exp.$cons_tl(b));
      case 8: {
        const len = exp.$vec_len(a);
        if (len !== exp.$vec_len(b)) return false;
        for (let i = 0; i < len; i++) {
          if (!wasmEq(exp.$vec_get(a, i), exp.$vec_get(b, i))) return false;
        }
        return true;
      }
      default: return a === b;
    }
  }

  function requireNum(v: WasmVal, op: string): number {
    const t = exp.$tag(v);
    if (t !== 3 && t !== 4) raiseShenError(`${op}: expected number, got ${formatValue(v)}`);
    return exp.$get_float(v);
  }

  function requireStr(v: WasmVal, op: string): string {
    if (exp.$tag(v) !== 6) raiseShenError(`${op}: expected string, got ${formatValue(v)}`);
    return exp.$get_str(v);
  }

  function listToArray(node: WasmVal): WasmVal[] {
    const out: WasmVal[] = [];
    let cur = node;
    while (exp.$tag(cur) === 7) {
      out.push(exp.$cons_hd(cur));
      cur = exp.$cons_tl(cur);
    }
    return out;
  }

  function evalKlValue(node: WasmVal, lexEnv: Map<string, WasmVal>): WasmVal {
    if (isEvalClosure(node)) return node;
    const tag = exp.$tag(node);
    if (tag === 0 || tag === 1 || tag === 2 || tag === 3 || tag === 4 || tag === 6 || tag === 8 || tag === 9 || tag === 10) {
      return node;
    }
    if (tag === 5) {
      const name = getSymName(node);
      if (lexEnv.has(name)) return lexEnv.get(name);
      return node;
    }
    if (tag === 7) {
      const list = listToArray(node);
      if (list.length === 0) return exp.$get_nil();
      const head = list[0];
      if (exp.$tag(head) === 5) {
        const op = getSymName(head);
        if (op === 'defun') {
          const fnName = getSymName(list[1]);
          const params = listToArray(list[2]).map((p) => getSymName(p));
          dynamicFns.set(fnName, { params, body: list[3] });
          return internSymbol(fnName);
        }
        if (op === 'lambda') {
          const param = getSymName(list[1]);
          const bodyExpr = list[2];
          const capturedEnv = new Map(lexEnv);
          const closure: EvalKlClosure = {
            [EVAL_CLOSURE_SYM]: true,
            call: (arg: WasmVal) => {
              const next = new Map(capturedEnv);
              next.set(param, arg);
              return evalKlValue(bodyExpr, next);
            },
          };
          return closure;
        }
        if (op === 'freeze') {
          const bodyExpr = list[1];
          const capturedEnv = new Map(lexEnv);
          const thunk: EvalKlClosure = {
            [EVAL_CLOSURE_SYM]: true,
            call: () => evalKlValue(bodyExpr, new Map(capturedEnv)),
          };
          return thunk;
        }
        if (op === 'if') {
          const cond = evalKlValue(list[1], lexEnv);
          return exp.$tag(cond) === 1 ? evalKlValue(list[2], lexEnv) : evalKlValue(list[3], lexEnv);
        }
        if (op === 'cond') {
          for (let i = 1; i < list.length; i++) {
            const clause = listToArray(list[i]);
            if (clause.length >= 2) {
              const test = evalKlValue(clause[0], lexEnv);
              if (exp.$tag(test) === 1) return evalKlValue(clause[1], lexEnv);
            }
          }
          raiseShenError('cond: no matching clause');
        }
        if (op === 'let') {
          const varName = getSymName(list[1]);
          const val = evalKlValue(list[2], lexEnv);
          const next = new Map(lexEnv);
          next.set(varName, val);
          return evalKlValue(list[3], next);
        }
        if (op === 'do') {
          evalKlValue(list[1], lexEnv);
          return evalKlValue(list[2], lexEnv);
        }
        if (op === 'and') {
          const l = evalKlValue(list[1], lexEnv);
          return exp.$tag(l) === 1 ? evalKlValue(list[2], lexEnv) : exp.$get_bool(0);
        }
        if (op === 'or') {
          const l = evalKlValue(list[1], lexEnv);
          return exp.$tag(l) === 1 ? exp.$get_bool(1) : evalKlValue(list[2], lexEnv);
        }
        if (op === 'trap-error') {
          try {
            return evalKlValue(list[1], lexEnv);
          } catch (e) {
            const { wasmErr } = extractCaughtWasmErr(e);
            const handler = evalKlValue(list[2], lexEnv);
            return applyCallable(handler, wasmErr);
          }
        }

        const evalArgs = list.slice(1).map((a) => evalKlValue(a, lexEnv));

        // Dynamic eval-kl defuns take precedence over static fallbacks
        const dynFn = dynamicFns.get(op);
        if (dynFn) {
          const invokeDyn = (args: WasmVal[]): WasmVal => {
            if (args.length < dynFn.params.length) {
              const closure: EvalKlClosure = {
                [EVAL_CLOSURE_SYM]: true,
                call: (nextArg: WasmVal) => invokeDyn([...args, nextArg]),
              };
              return closure;
            }
            const nextEnv = new Map<string, WasmVal>();
            for (let i = 0; i < dynFn.params.length; i++) nextEnv.set(dynFn.params[i], args[i]);
            let res = evalKlValue(dynFn.body, nextEnv);
            for (let i = dynFn.params.length; i < args.length; i++) {
              res = applyCallable(res, args[i]);
            }
            return res;
          };
          return invokeDyn(evalArgs);
        }

        // Compiled module defuns take precedence over standalone primitives
        const compiledFn = exp[`fn:${op}`];
        if (typeof compiledFn === 'function') {
          return (compiledFn as (...args: WasmVal[]) => WasmVal)(...evalArgs);
        }

        if (lexEnv.has(op)) {
          let acc: WasmVal = lexEnv.get(op);
          for (const a of evalArgs) acc = applyCallable(acc, a);
          return acc;
        }

        // Core KLambda primitives
        if (op === '+') return exp.$make_float(requireNum(evalArgs[0], '+') + requireNum(evalArgs[1], '+'));
        if (op === '-') return exp.$make_float(requireNum(evalArgs[0], '-') - requireNum(evalArgs[1], '-'));
        if (op === '*') return exp.$make_float(requireNum(evalArgs[0], '*') * requireNum(evalArgs[1], '*'));
        if (op === '/') {
          const d = requireNum(evalArgs[1], '/');
          if (d === 0) raiseShenError('division by zero');
          return exp.$make_float(requireNum(evalArgs[0], '/') / d);
        }
        if (op === '=') return exp.$get_bool(wasmEq(evalArgs[0], evalArgs[1]) ? 1 : 0);
        if (op === '<') return exp.$get_bool(requireNum(evalArgs[0], '<') < requireNum(evalArgs[1], '<') ? 1 : 0);
        if (op === '>') return exp.$get_bool(requireNum(evalArgs[0], '>') > requireNum(evalArgs[1], '>') ? 1 : 0);
        if (op === '<=') return exp.$get_bool(requireNum(evalArgs[0], '<=') <= requireNum(evalArgs[1], '<=') ? 1 : 0);
        if (op === '>=') return exp.$get_bool(requireNum(evalArgs[0], '>=') >= requireNum(evalArgs[1], '>=') ? 1 : 0);
        if (op === 'cons') return exp.$make_cons(evalArgs[0], evalArgs[1]);
        if (op === 'hd') {
          if (exp.$tag(evalArgs[0]) !== 7) raiseShenError('hd: expected non-empty list');
          return exp.$cons_hd(evalArgs[0]);
        }
        if (op === 'tl') {
          if (exp.$tag(evalArgs[0]) !== 7) raiseShenError('tl: expected non-empty list');
          return exp.$cons_tl(evalArgs[0]);
        }
        if (op === 'cons?') return exp.$get_bool(exp.$tag(evalArgs[0]) === 7 ? 1 : 0);
        if (op === 'empty?') return exp.$get_bool(exp.$tag(evalArgs[0]) === 0 ? 1 : 0);
        if (op === 'number?') {
          const t = exp.$tag(evalArgs[0]);
          return exp.$get_bool(t === 3 || t === 4 ? 1 : 0);
        }
        if (op === 'string?') return exp.$get_bool(exp.$tag(evalArgs[0]) === 6 ? 1 : 0);
        if (op === 'symbol?') return exp.$get_bool(exp.$tag(evalArgs[0]) === 5 ? 1 : 0);
        if (op === 'absvector?') return exp.$get_bool(exp.$tag(evalArgs[0]) === 8 ? 1 : 0);
        if (op === 'absvector') {
          const n = Math.trunc(requireNum(evalArgs[0], 'absvector'));
          if (n < 0) raiseShenError('absvector: size must be a non-negative integer');
          return exp.$make_vec(n);
        }
        if (op === '<-address') {
          if (exp.$tag(evalArgs[0]) !== 8) raiseShenError('<-address: expected absvector');
          const idx = Math.trunc(requireNum(evalArgs[1], '<-address'));
          if (idx < 0 || idx >= exp.$vec_len(evalArgs[0])) raiseShenError('absvector index out of bounds');
          return exp.$vec_get(evalArgs[0], idx);
        }
        if (op === 'address->') {
          if (exp.$tag(evalArgs[0]) !== 8) raiseShenError('address->: expected absvector');
          const idx = Math.trunc(requireNum(evalArgs[1], 'address->'));
          if (idx < 0 || idx >= exp.$vec_len(evalArgs[0])) raiseShenError('absvector index out of bounds');
          return exp.$vec_set(evalArgs[0], idx, evalArgs[2]);
        }
        if (op === 'cn') return exp.$make_str(requireStr(evalArgs[0], 'cn') + requireStr(evalArgs[1], 'cn'));
        if (op === 'pos') {
          const s = requireStr(evalArgs[0], 'pos');
          const i = Math.trunc(requireNum(evalArgs[1], 'pos'));
          if (i < 0 || i >= s.length) raiseShenError(`pos: index ${i} out of bounds`);
          return exp.$make_str(s[i]);
        }
        if (op === 'hdstr') {
          const s = requireStr(evalArgs[0], 'hdstr');
          if (s.length === 0) raiseShenError('hdstr: empty string');
          return exp.$make_str(s[0]);
        }
        if (op === 'tlstr') {
          const s = requireStr(evalArgs[0], 'tlstr');
          if (s.length === 0) raiseShenError('tlstr: empty string');
          return exp.$make_str(s.slice(1));
        }
        if (op === 'str') return exp.$make_str(atomToStr(evalArgs[0]));
        if (op === 'string->n') {
          const s = requireStr(evalArgs[0], 'string->n');
          return exp.$make_float(s.length > 0 ? s.charCodeAt(0) : 0);
        }
        if (op === 'n->string') {
          return exp.$make_str(String.fromCharCode(Math.trunc(requireNum(evalArgs[0], 'n->string'))));
        }
        if (op === 'intern') return internSymbol(requireStr(evalArgs[0], 'intern'));
        if (op === 'set') { globals.set(getSymName(evalArgs[0]), evalArgs[1]); return evalArgs[1]; }
        if (op === 'value') {
          const k = getSymName(evalArgs[0]);
          if (!globals.has(k)) raiseShenError(`global ${k} has no value`);
          return globals.get(k);
        }
        if (op === 'thaw') return applyCallable(evalArgs[0], exp.$get_nil());
        if (op === 'simple-error') {
          const msg = exp.$tag(evalArgs[0]) === 6 ? exp.$get_str(evalArgs[0]) : formatValue(evalArgs[0]);
          raiseShenError(msg);
        }
        if (op === 'error-to-string') {
          if (exp.$tag(evalArgs[0]) !== 10) raiseShenError('error-to-string: expected error');
          return exp.$make_str(exp.$get_err(evalArgs[0]));
        }
        if (op === 'get-time') {
          const m = exp.$tag(evalArgs[0]) === 5 ? getSymName(evalArgs[0]) : 'run';
          return exp.$make_float(m === 'unix' ? Date.now() / 1000 : (performance.now() - startMs) / 1000);
        }
        if (op === 'pr') {
          const text = exp.$tag(evalArgs[0]) === 6 ? exp.$get_str(evalArgs[0]) : formatValue(evalArgs[0]);
          stdout.push(text);
          return evalArgs[0];
        }
        raiseShenError(`eval-kl: undefined function ${op}`);
      }
      let callee = evalKlValue(head, lexEnv);
      for (let i = 1; i < list.length; i++) {
        callee = applyCallable(callee, evalKlValue(list[i], lexEnv));
      }
      return callee;
    }
    return node;
  }

  const kernelStubs: Record<string, (...args: WasmVal[]) => WasmVal> = {};
  for (const extName of Object.keys(artifact.externalFns)) {
    kernelStubs[extName] = () => {
      raiseShenError(`External kernel function '${extName}' not linked in standalone module`);
    };
  }

  const hostImports = {
    host: {
      const_str: (idx: number) => {
        if (constStrCache[idx] === undefined) {
          constStrCache[idx] = exp.$make_str(artifact.strings[idx] ?? '');
        }
        return constStrCache[idx];
      },
      str_cn: (a: WasmVal, b: WasmVal) => exp.$make_str(exp.$get_str(a) + exp.$get_str(b)),
      str_pos: (s: WasmVal, idx: WasmVal) => {
        const str = exp.$get_str(s);
        const i = Math.trunc(exp.$get_float(idx));
        if (i < 0 || i >= str.length) {
          raiseShenError(`pos: index ${i} out of bounds for string of length ${str.length}`);
        }
        return exp.$make_str(str[i]);
      },
      str_tlstr: (s: WasmVal) => {
        const str = exp.$get_str(s);
        if (str.length === 0) raiseShenError('tlstr: empty string');
        return exp.$make_str(str.slice(1));
      },
      val_to_str: (v: WasmVal) => exp.$make_str(atomToStr(v)),
      str_to_n: (s: WasmVal) => {
        const str = exp.$get_str(s);
        return exp.$make_float(str.length > 0 ? str.charCodeAt(0) : 0);
      },
      n_to_str: (n: WasmVal) => exp.$make_str(String.fromCharCode(Math.trunc(exp.$get_float(n)))),
      str_eq: (a: string, b: string) => (a === b ? 1 : 0),
      intern: (s: WasmVal) => internSymbol(exp.$get_str(s)),
      global_set: (sym: WasmVal, val: WasmVal) => {
        const name = getSymName(sym);
        globals.set(name, val);
        return val;
      },
      global_get: (sym: WasmVal) => {
        const name = getSymName(sym);
        if (!globals.has(name)) raiseShenError(`global variable ${name} has no value`);
        return globals.get(name);
      },
      simple_error: (msgVal: WasmVal) => {
        const msg = exp.$tag(msgVal) === 6 ? exp.$get_str(msgVal) : formatValue(msgVal);
        raiseShenError(msg);
      },
      trap_call: (thunk: WasmVal, handler: WasmVal) => {
        try {
          return exp.apply1(thunk, exp.$get_nil());
        } catch (e) {
          const { wasmErr } = extractCaughtWasmErr(e);
          return exp.apply1(handler, wasmErr);
        }
      },
      eval_kl: (expr: WasmVal) => evalKlValue(expr, new Map()),
      get_time: (mode: WasmVal) => {
        const m = exp.$tag(mode) === 5 ? getSymName(mode) : 'run';
        if (m === 'unix') return exp.$make_float(Date.now() / 1000);
        return exp.$make_float((performance.now() - startMs) / 1000);
      },
      io_op: (op: number, a: WasmVal, _b: WasmVal) => {
        if (op === 1) {
          const text = exp.$tag(a) === 6 ? exp.$get_str(a) : formatValue(a);
          stdout.push(text);
          return a;
        }
        return exp.$get_nil();
      },
    },
    ...(Object.keys(kernelStubs).length > 0 ? { kernel: kernelStubs } : {}),
  };

  const wasmModule = await WebAssembly.compile(artifact.binary as BufferSource);
  const instance = await WebAssembly.instantiate(wasmModule, hostImports as WebAssembly.Imports);
  exp = instance.exports as unknown as BridgeExports;

  artifact.symbols.forEach((name, idx) => {
    symRefByName.set(name, exp.$static_sym(idx));
  });

  function jsToWasm(v: unknown): WasmVal {
    if (v === null || v === undefined) return exp.$get_nil();
    if (typeof v === 'boolean') return exp.$get_bool(v ? 1 : 0);
    if (typeof v === 'number') return exp.$make_float(v);
    if (typeof v === 'string') return exp.$make_str(v);
    return v;
  }

  return {
    exports: exp,
    runMain() {
      stdout.length = 0;
      const t0 = performance.now();
      try {
        const res = exp.main();
        const durationMs = performance.now() - t0;
        return {
          ok: true,
          valueText: formatValue(res),
          valueType: describeType(res),
          stdout: [...stdout],
          durationMs,
        };
      } catch (e) {
        const durationMs = performance.now() - t0;
        const { msg } = extractCaughtWasmErr(e);
        return {
          ok: false,
          valueText: '',
          valueType: 'Error',
          stdout: [...stdout],
          durationMs,
          error: msg,
        };
      }
    },
    callExport(fnName: string, ...args: WasmVal[]) {
      const fn = exp[`fn:${fnName}`] ?? exp[fnName];
      if (typeof fn !== 'function') {
        throw new Error(`Exported WasmGC function '${fnName}' not found`);
      }
      return (fn as (...a: WasmVal[]) => WasmVal)(...args);
    },
    formatValue,
    describeType,
    jsToWasm,
    getStdout: () => [...stdout],
    clearStdout: () => { stdout.length = 0; },
  };
}
```

## File: src/components/CompilerWorkbench.tsx
```typescript
import { useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Columns2,
  Copy,
  Download,
  FileCode2,
  Play,
  Terminal,
  Upload,
} from 'lucide-react';
import type { CompileOptLevel } from '../compiler/nanopass/ast';
import type { CompilationResult } from '../compiler/pipeline';
import type { ExecutionResult } from '../compiler/wasmgc/runtime';
import { CODE_PRESETS } from '../data/presets';

interface CompilerWorkbenchProps {
  source: string;
  activeLabel: string;
  optLevel: CompileOptLevel;
  onChangeOptLevel: (next: CompileOptLevel) => void;
  onChangeSource: (next: string) => void;
  onSelectPreset: (id: string) => void;
  onUploadProgram: (filename: string, code: string) => void;
  onCompileAndRun: () => void;
  compilation: CompilationResult | null;
  execution: ExecutionResult | null;
  isExecuting: boolean;
}

const PASS_SHORT_LABELS: Record<string, string> = {
  L0: 'KL-Src',
  L1: 'KL-Core',
  L2: 'KL-Alpha',
  L3: 'KL-Closed',
  L4: 'KL-Tail',
  L5: 'KL-ANF',
  L6: 'KL-Opt',
  L7: 'WasmGC-IR',
  L8: 'WasmGC',
};

export function CompilerWorkbench({
  source,
  activeLabel,
  optLevel,
  onChangeOptLevel,
  onChangeSource,
  onSelectPreset,
  onUploadProgram,
  onCompileAndRun,
  compilation,
  execution,
  isExecuting,
}: CompilerWorkbenchProps) {
  const [selectedPassIdx, setSelectedPassIdx] = useState<number>(8);
  const [l8SubTab, setL8SubTab] = useState<'wat' | 'hex' | 'exports'>('wat');
  const [showGrammar, setShowGrammar] = useState(false);
  const [comparePrev, setComparePrev] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const MAX_UPLOAD_BYTES = 2 * 1024 * 1024; // 2 MB limit for KLambda/Shen source files

  async function loadUploadedFile(file: File | null | undefined) {
    if (!file) return;
    setUploadError(null);
    if (file.size > MAX_UPLOAD_BYTES) {
      setUploadError(`File "${file.name}" exceeds the 2 MB source limit.`);
      return;
    }
    try {
      const text = await file.text();
      if (!text.trim()) {
        setUploadError(`File "${file.name}" is empty.`);
        return;
      }
      onUploadProgram(file.name, text);
    } catch (e) {
      setUploadError(e instanceof Error ? e.message : 'Failed to read uploaded file.');
    }
  }

  const snapshots = compilation?.snapshots ?? [];
  const safeIdx = Math.min(selectedPassIdx, Math.max(0, snapshots.length - 1));
  const activeSnap = snapshots[safeIdx] ?? null;
  const prevSnap = safeIdx > 0 ? snapshots[safeIdx - 1] : null;
  const artifact = compilation?.artifact ?? null;

  const lineCount = useMemo(() => source.split('\n').length, [source]);

  function handleCopy(key: string, text: string) {
    navigator.clipboard?.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1400);
  }

  function handleDownloadWasm() {
    if (!artifact) return;
    const copy = new Uint8Array(artifact.binary.length);
    copy.set(artifact.binary);
    const blob = new Blob([copy.buffer], { type: 'application/wasm' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activeLabel.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.wasm`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function handleDownloadWat() {
    if (!artifact) return;
    const blob = new Blob([artifact.wat], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activeLabel.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.wat`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const externalRefCount = artifact ? Object.keys(artifact.externalFns).length : 0;

  return (
    <div className="max-w-[1440px] mx-auto px-6 py-5 space-y-4">
      {/* Contextual Workspace Toolbar (below top bar) */}
      <div className="flex flex-wrap items-center justify-between gap-4 pb-3 border-b border-slate-200">
        <div className="flex flex-wrap items-center gap-3">
          <label htmlFor="preset-select" className="text-xs font-medium text-slate-600 whitespace-nowrap">
            Program
          </label>
          <select
            id="preset-select"
            value={CODE_PRESETS.some((p) => p.title === activeLabel) ? CODE_PRESETS.find((p) => p.title === activeLabel)!.id : '__custom__'}
            onChange={(e) => {
              if (e.target.value !== '__custom__') onSelectPreset(e.target.value);
            }}
            className="px-3 py-1.5 text-xs font-medium bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
          >
            {!CODE_PRESETS.some((p) => p.title === activeLabel) && (
              <option value="__custom__">{activeLabel}</option>
            )}
            {CODE_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title} ({p.category})
              </option>
            ))}
          </select>

          <input
            ref={fileInputRef}
            type="file"
            accept=".kl,.shen,.lisp,.lsp,.scm,.txt"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              void loadUploadedFile(file);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
          >
            <Upload className="w-3.5 h-3.5" />
            Upload .kl
          </button>

          <div
            role="group"
            aria-label="Optimization level"
            className="inline-flex items-center p-0.5 bg-slate-100 border border-slate-200 rounded-md"
          >
            {(['O0', 'O2'] as const).map((lvl) => (
              <button
                key={lvl}
                type="button"
                onClick={() => onChangeOptLevel(lvl)}
                className={`px-2.5 py-1 text-xs rounded transition-colors whitespace-nowrap ${
                  optLevel === lvl
                    ? 'bg-white text-slate-900 font-semibold shadow-xs'
                    : 'text-slate-600 hover:text-slate-900 font-medium'
                }`}
              >
                {lvl === 'O0' ? 'O0 Baseline' : 'O2 Optimized'}
              </button>
            ))}
          </div>

          {compilation && (
            <div className="hidden xl:flex items-center gap-2 text-xs text-slate-500 tabular-nums pl-1">
              {compilation.ok && artifact ? (
                <>
                  <span className="text-emerald-700 font-medium">WasmGC Valid</span>
                  <span aria-hidden="true">·</span>
                  <span>{artifact.stats.binaryBytes.toLocaleString()} B</span>
                  <span aria-hidden="true">·</span>
                  <span>{artifact.stats.tailCalls} tail calls</span>
                  {artifact.stats.i32Workers > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-blue-700 font-medium">{artifact.stats.i32Workers} i32 workers</span>
                    </>
                  )}
                  {artifact.stats.tryTables > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-blue-700 font-medium">{artifact.stats.tryTables} try_table</span>
                    </>
                  )}
                  {artifact.stats.consCastsEliminated > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{artifact.stats.consCastsEliminated} cons CSE</span>
                    </>
                  )}
                  <span aria-hidden="true">·</span>
                  <span>{compilation.totalCompileMs.toFixed(1)} ms</span>
                </>
              ) : (
                <span className="text-red-600 font-medium">
                  Compile failed at {compilation.failedStage}
                </span>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleDownloadWat}
            disabled={!artifact}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-50 transition-colors disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            <FileCode2 className="w-3.5 h-3.5" />
            Export .wat
          </button>
          <button
            type="button"
            onClick={handleDownloadWasm}
            disabled={!artifact}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-50 transition-colors disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            Export .wasm
          </button>
        </div>
      </div>

      {/* Main 2-Column Compiler Split */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* LEFT PANE: KLambda / Shen Source Editor + Live WasmGC Runtime Output */}
        <div className="lg:col-span-5 flex flex-col gap-4">
          {/* Source Editor Container (supports drag-and-drop file upload) */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              if (!isDraggingFile) setIsDraggingFile(true);
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setIsDraggingFile(false);
              }
            }}
            onDrop={(e) => {
              e.preventDefault();
              setIsDraggingFile(false);
              const file = e.dataTransfer.files?.[0];
              void loadUploadedFile(file);
            }}
            className={`bg-white border rounded-lg overflow-hidden transition-colors ${
              isDraggingFile ? 'border-blue-600 ring-2 ring-blue-600/20' : 'border-slate-200'
            }`}
          >
            <div className="flex items-center justify-between px-4 py-2.5 border-b border-slate-200 bg-slate-50/70">
              <div className="flex items-center gap-2 text-xs">
                <span className="font-semibold text-slate-900">KLambda / Shen Source</span>
                <span aria-hidden="true" className="text-slate-300">·</span>
                <span className="text-slate-500 tabular-nums">{lineCount} lines</span>
                {isDraggingFile && (
                  <>
                    <span aria-hidden="true" className="text-slate-300">·</span>
                    <span className="font-medium text-blue-700">Drop file to load</span>
                  </>
                )}
              </div>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-900 transition-colors"
                >
                  <Upload className="w-3.5 h-3.5" />
                  Upload
                </button>
                <button
                  type="button"
                  onClick={() => handleCopy('src', source)}
                  className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-900 transition-colors"
                >
                  <Copy className="w-3.5 h-3.5" />
                  {copiedKey === 'src' ? 'Copied' : 'Copy'}
                </button>
                <button
                  type="button"
                  onClick={onCompileAndRun}
                  className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 hover:text-blue-800 transition-colors"
                >
                  <Play className="w-3.5 h-3.5" />
                  Run
                </button>
              </div>
            </div>

            {uploadError && (
              <div className="px-4 py-2 bg-red-50 border-b border-red-200 text-xs text-red-700 flex items-center justify-between gap-2">
                <span>{uploadError}</span>
                <button
                  type="button"
                  onClick={() => setUploadError(null)}
                  className="text-red-600 hover:text-red-900 font-medium"
                >
                  Dismiss
                </button>
              </div>
            )}

            <textarea
              aria-label="KLambda or Shen source code"
              value={source}
              onChange={(e) => onChangeSource(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  onCompileAndRun();
                }
              }}
              spellCheck={false}
              className="code-editor w-full h-[380px] p-4 text-[12.5px] leading-relaxed text-slate-900 bg-white resize-y focus:outline-none code-scroll"
            />
          </div>

          {/* Live WasmGC Execution Console */}
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="flex items-center justify-between px-4 py-2.5 border-b border-slate-200 bg-slate-50/70">
              <div className="flex items-center gap-2 text-xs">
                <Terminal className="w-3.5 h-3.5 text-slate-500" />
                <span className="font-semibold text-slate-900">Live WasmGC Runtime Output</span>
              </div>
              {execution && (
                <span className="text-xs font-mono text-slate-500 tabular-nums">
                  {execution.durationMs.toFixed(2)} ms
                </span>
              )}
            </div>

            <div className="p-4 space-y-3 text-xs">
              {compilation && !compilation.ok ? (
                <div className="space-y-1.5 text-red-700">
                  <div className="flex items-center gap-1.5 font-semibold">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>Compilation Error ({compilation.failedStage})</span>
                  </div>
                  <pre className="font-mono text-xs whitespace-pre-wrap text-red-600 bg-red-50/60 p-3 rounded-md border border-red-200">
                    {compilation.error}
                  </pre>
                </div>
              ) : isExecuting ? (
                <div className="text-slate-500 py-2">Instantiating and running WasmGC module...</div>
              ) : externalRefCount > 0 && execution && !execution.ok ? (
                <div className="space-y-2 text-slate-700">
                  <div className="flex items-center gap-1.5 text-emerald-700 font-medium">
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                    <span>Standalone Kernel Module Validated ({artifact?.stats.fnCount} functions exported)</span>
                  </div>
                  <p className="text-slate-600 leading-relaxed">
                    This Shen 43.7 kernel module compiled and passed <code className="font-mono">WebAssembly.validate()</code>,
                    and imports {externalRefCount} functions from other kernel files ({Object.keys(artifact?.externalFns ?? {}).slice(0, 6).join(', ')}
                    {externalRefCount > 6 ? ', ...' : ''}). Inspect all 9 Nanopass stages and the emitted WAT/binary on the right.
                  </p>
                </div>
              ) : execution ? (
                execution.ok ? (
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-4">
                      <div className="flex items-center gap-1.5 text-emerald-700 font-medium">
                        <CheckCircle2 className="w-4 h-4 shrink-0" />
                        <span>Executed via native WebAssembly.instantiate()</span>
                      </div>
                      <span className="font-mono text-slate-500">{execution.valueType}</span>
                    </div>
                    <div className="p-3 bg-slate-50 border border-slate-200 rounded-md font-mono text-sm text-slate-900 break-all">
                      {execution.valueText}
                    </div>
                    {externalRefCount > 0 && (
                      <p className="text-slate-500">
                        Library module loaded ({artifact?.stats.fnCount} compiled functions · {externalRefCount} external kernel imports).
                      </p>
                    )}
                    {execution.stdout.length > 0 && (
                      <div className="space-y-1">
                        <div className="text-slate-500 font-medium">Standard Output</div>
                        <pre className="p-2.5 bg-slate-50 border border-slate-200 rounded-md font-mono text-xs text-slate-700 whitespace-pre-wrap">
                          {execution.stdout.join('')}
                        </pre>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="space-y-1.5 text-red-700">
                    <div className="flex items-center gap-1.5 font-semibold">
                      <AlertCircle className="w-4 h-4 shrink-0" />
                      <span>Runtime Exception</span>
                    </div>
                    <pre className="font-mono text-xs whitespace-pre-wrap text-red-600 bg-red-50/60 p-3 rounded-md border border-red-200">
                      {execution.error}
                    </pre>
                  </div>
                )
              ) : (
                <div className="text-slate-500 py-2">
                  Click Compile &amp; Run (or press Ctrl+Enter) to compile through all 9 Nanopass stages and execute in WasmGC.
                </div>
              )}
            </div>
          </div>
        </div>

        {/* RIGHT PANE: Interactive Nanopass IR & WasmGC Output Inspector */}
        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-lg overflow-hidden flex flex-col">
          {/* Nanopass Stage Selector Rail (L0 -> L8) */}
          <div className="px-4 pt-3 pb-2.5 border-b border-slate-200 bg-slate-50/70 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-900">
                Nanopass Pipeline Inspector
              </span>
              <span className="text-xs text-slate-500 tabular-nums">
                Select any IR stage (L0–L8)
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg">
              {snapshots.map((snap, i) => {
                const isActive = i === safeIdx;
                return (
                  <button
                    key={snap.id}
                    type="button"
                    onClick={() => setSelectedPassIdx(i)}
                    className={`px-2.5 py-1.5 text-xs rounded-md transition-colors whitespace-nowrap shrink-0 flex items-center gap-1.5 ${
                      isActive
                        ? 'bg-white text-slate-900 font-semibold shadow-xs'
                        : 'text-slate-600 hover:text-slate-900 font-medium'
                    }`}
                  >
                    <span className={`font-mono text-[11px] ${isActive ? 'text-blue-700' : 'text-slate-400'}`}>
                      {snap.targetLangId}
                    </span>
                    <span>{PASS_SHORT_LABELS[snap.targetLangId] ?? snap.targetLangName}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Selected Stage Metadata & Controls */}
          {activeSnap ? (
            <>
              <div className="px-4 py-3 border-b border-slate-200 space-y-2">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                      <span>
                        {activeSnap.targetLangId}: {activeSnap.name}
                      </span>
                    </div>
                    <p className="text-xs text-slate-600">{activeSnap.summary}</p>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {activeSnap.targetLangId === 'L8' ? (
                      <div className="flex items-center gap-1 p-0.5 bg-slate-100 rounded-md">
                        {(['wat', 'hex', 'exports'] as const).map((tab) => (
                          <button
                            key={tab}
                            type="button"
                            onClick={() => setL8SubTab(tab)}
                            className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                              l8SubTab === tab
                                ? 'bg-white text-slate-900 shadow-xs'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            {tab === 'wat' ? 'WAT' : tab === 'hex' ? 'Hex Dump' : 'Symbols & Exports'}
                          </button>
                        ))}
                      </div>
                    ) : (
                      <>
                        {prevSnap && (
                          <button
                            type="button"
                            onClick={() => setComparePrev((v) => !v)}
                            className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-md border transition-colors whitespace-nowrap shrink-0 ${
                              comparePrev
                                ? 'bg-blue-50 border-blue-200 text-blue-700'
                                : 'bg-white border-slate-200 text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            <Columns2 className="w-3.5 h-3.5" />
                            Compare {prevSnap.targetLangId}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setShowGrammar((v) => !v)}
                          className={`px-2.5 py-1 text-xs font-medium rounded-md border transition-colors whitespace-nowrap shrink-0 ${
                            showGrammar
                              ? 'bg-slate-900 border-slate-900 text-white'
                              : 'bg-white border-slate-200 text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          {showGrammar ? 'Hide Grammar' : 'Grammar Spec'}
                        </button>
                      </>
                    )}

                    <button
                      type="button"
                      onClick={() =>
                        handleCopy(
                          'ir',
                          activeSnap.targetLangId === 'L8' && l8SubTab === 'hex'
                            ? compilation?.hexDump ?? ''
                            : activeSnap.irText
                        )
                      }
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-600 bg-white border border-slate-200 rounded-md hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
                    >
                      <Copy className="w-3.5 h-3.5" />
                      {copiedKey === 'ir' ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                </div>

                {/* Unboxed Stage Metrics & Delta */}
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-500 tabular-nums">
                  <span className="text-emerald-700 font-medium">Verifier passed</span>
                  <span aria-hidden="true">·</span>
                  <span>{activeSnap.durationMs.toFixed(2)} ms</span>
                  <span aria-hidden="true">·</span>
                  <span>{activeSnap.metrics.fnCount} fns</span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {activeSnap.targetLangId === 'L8'
                      ? `${activeSnap.metrics.nodeCount.toLocaleString()} bytes`
                      : `${activeSnap.metrics.nodeCount.toLocaleString()} nodes`}
                  </span>
                  {activeSnap.metrics.tailCalls > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-blue-700 font-medium">{activeSnap.metrics.tailCalls} tail calls</span>
                    </>
                  )}
                  {activeSnap.metrics.closures > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{activeSnap.metrics.closures} closures</span>
                    </>
                  )}
                  {activeSnap.metrics.eqFastOps > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-blue-700 font-medium">{activeSnap.metrics.eqFastOps} ref.eq</span>
                    </>
                  )}
                </div>

                {showGrammar && activeSnap.targetLangId !== 'L8' && (
                  <div className="mt-2 p-3 bg-slate-50 border border-slate-200 rounded-md space-y-2 text-xs">
                    <div className="font-semibold text-slate-800">
                      Formal Language Specification — {activeSnap.targetLangId}: {activeSnap.targetLangName}
                    </div>
                    <pre className="font-mono text-[11.5px] leading-relaxed text-slate-700 overflow-x-auto">
                      {activeSnap.grammar.join('\n')}
                    </pre>
                    {(activeSnap.removedForms.length > 0 || activeSnap.addedForms.length > 0) && (
                      <div className="flex flex-wrap gap-x-6 gap-y-1 pt-1 text-[11.5px] text-slate-600 border-t border-slate-200">
                        {activeSnap.removedForms.length > 0 && (
                          <span>
                            <strong className="text-slate-800">Eliminated:</strong> {activeSnap.removedForms.join(', ')}
                          </span>
                        )}
                        {activeSnap.addedForms.length > 0 && (
                          <span>
                            <strong className="text-slate-800">Introduced:</strong> {activeSnap.addedForms.join(', ')}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* IR / WAT / Hex / Exports Viewport */}
              {activeSnap.targetLangId === 'L8' && l8SubTab === 'exports' && artifact ? (
                <div className="p-4 h-[500px] overflow-y-auto code-scroll space-y-5 text-xs">
                  <div className="space-y-2">
                    <h3 className="font-semibold text-slate-900">
                      Compiled WasmGC Function Exports ({artifact.exports.filter((e) => !e.startsWith('$')).length})
                    </h3>
                    <div className="flex flex-wrap gap-x-4 gap-y-1.5 font-mono text-slate-700">
                      {artifact.exports
                        .filter((e) => !e.startsWith('$'))
                        .map((exp) => (
                          <span key={exp}>{exp}</span>
                        ))}
                    </div>
                  </div>

                  <div className="space-y-2 border-t border-slate-100 pt-4">
                    <h3 className="font-semibold text-slate-900">
                      Interned Canonical Symbol Globals ({artifact.symbols.length})
                    </h3>
                    {artifact.symbols.length === 0 ? (
                      <p className="text-slate-500">No static innocent symbols in this module.</p>
                    ) : (
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 font-mono text-slate-700">
                        {artifact.symbols.map((sym, idx) => (
                          <div key={sym} className="truncate">
                            <span className="text-slate-400">$sym_{idx}</span> {sym}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="space-y-2 border-t border-slate-100 pt-4">
                    <h3 className="font-semibold text-slate-900">
                      Static JS String Pool ({artifact.strings.length})
                    </h3>
                    {artifact.strings.length === 0 ? (
                      <p className="text-slate-500">No static string literals in this module.</p>
                    ) : (
                      <div className="space-y-1 font-mono text-slate-700">
                        {artifact.strings.map((s, idx) => (
                          <div key={idx} className="truncate">
                            <span className="text-slate-400">#{idx}</span> {JSON.stringify(s)}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {Object.keys(artifact.externalFns).length > 0 && (
                    <div className="space-y-2 border-t border-slate-100 pt-4">
                      <h3 className="font-semibold text-slate-900">
                        External Kernel Imports ({Object.keys(artifact.externalFns).length})
                      </h3>
                      <div className="flex flex-wrap gap-x-4 gap-y-1.5 font-mono text-slate-600">
                        {Object.entries(artifact.externalFns).map(([k, a]) => (
                          <span key={k}>
                            {k}/{a}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ) : activeSnap.targetLangId === 'L8' && l8SubTab === 'hex' ? (
                <pre className="p-4 h-[500px] overflow-auto font-mono text-[12px] leading-relaxed text-slate-800 bg-white code-scroll">
                  {compilation?.hexDump ?? ''}
                </pre>
              ) : comparePrev && prevSnap && activeSnap.targetLangId !== 'L8' ? (
                <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-slate-200 h-[500px]">
                  <div className="flex flex-col min-h-0">
                    <div className="px-3 py-1.5 text-[11px] font-mono text-slate-500 bg-slate-50 border-b border-slate-200">
                      Before — {prevSnap.targetLangId}: {prevSnap.targetLangName}
                    </div>
                    <pre className="p-3.5 flex-1 overflow-auto font-mono text-[12px] leading-relaxed text-slate-700 code-scroll">
                      {prevSnap.irText}
                    </pre>
                  </div>
                  <div className="flex flex-col min-h-0">
                    <div className="px-3 py-1.5 text-[11px] font-mono text-blue-700 bg-blue-50/40 border-b border-slate-200">
                      After — {activeSnap.targetLangId}: {activeSnap.targetLangName}
                    </div>
                    <pre className="p-3.5 flex-1 overflow-auto font-mono text-[12px] leading-relaxed text-slate-900 code-scroll">
                      {activeSnap.irText}
                    </pre>
                  </div>
                </div>
              ) : (
                <pre className="p-4 h-[500px] overflow-auto font-mono text-[12px] leading-relaxed text-slate-800 bg-white code-scroll">
                  {activeSnap.irText}
                </pre>
              )}
            </>
          ) : (
            <div className="p-8 text-center text-xs text-slate-500">
              Compile a KLambda or Shen program to inspect its Nanopass IR stages and WasmGC output.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
```

## File: src/components/SuperoptView.tsx
```typescript
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Copy,
  Download,
  FileCode2,
  Play,
  ShieldCheck,
  Upload,
  XCircle,
} from 'lucide-react';
import { compileKLambdaToWasmGC } from '../compiler/pipeline';
import {
  type CegisAttemptRecord,
  runCegisSuperopt,
  runManualWasmVerifyAndBenchmark,
  SUPEROPT_PRESETS,
  type SuperoptSessionResult,
} from '../compiler/superopt/cegis';
import { extractSuperoptTargets } from '../compiler/superopt/wasmAsm';

interface SuperoptViewProps {
  workbenchSource: string;
  workbenchLabel: string;
  onUploadProgram: (filename: string, code: string) => void;
}

type ModelMode = '__default__' | 'gemini-4-hydrogen' | 'gemini-3.1-flash-lite' | '__custom__' | '__skip__';

function extractEditableBodyFromWat(originalWat: string): string {
  const lines = originalWat.split('\n');
  // Strip outer (func ...) header and closing )
  return lines
    .slice(1, lines[lines.length - 1]?.trim() === ')' ? -1 : undefined)
    .map((l) => l.replace(/^  /, ''))
    .join('\n');
}

export function SuperoptView({ workbenchSource, workbenchLabel, onUploadProgram }: SuperoptViewProps) {
  const [selectedPresetId, setSelectedPresetId] = useState<string>(SUPEROPT_PRESETS[0].id);
  const [selectedTargetFn, setSelectedTargetFn] = useState<string>('');
  const [modelMode, setModelMode] = useState<ModelMode>('__default__');
  const [customModelId, setCustomModelId] = useState<string>('');
  const [serverDefaultModel, setServerDefaultModel] = useState<string>('gemini-4-hydrogen');
  const [manualWasmBody, setManualWasmBody] = useState<string>('');
  const [isRunning, setIsRunning] = useState(false);
  const [progressText, setProgressText] = useState<string>('');
  const [liveAttempts, setLiveAttempts] = useState<CegisAttemptRecord[]>([]);
  const [session, setSession] = useState<SuperoptSessionResult | null>(null);
  const [fatalError, setFatalError] = useState<string | null>(null);
  const [rightTab, setRightTab] = useState<'cegis' | 'proof' | 'lean4'>('cegis');
  const [showSource, setShowSource] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let active = true;
    fetch('/api/health')
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { model?: string } | null) => {
        if (active && data?.model) setServerDefaultModel(data.model);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  async function handleFileUpload(file: File | null | undefined) {
    if (!file) return;
    if (file.size > 512 * 1024) {
      setFatalError(`File "${file.name}" exceeds the 512 KB superoptimizer source limit.`);
      return;
    }
    try {
      const text = await file.text();
      if (!text.trim()) {
        setFatalError(`File "${file.name}" is empty.`);
        return;
      }
      onUploadProgram(file.name, text);
      setSelectedPresetId('__workbench__');
      setSelectedTargetFn('');
      setSession(null);
      setLiveAttempts([]);
      setFatalError(null);
      setProgressText('');
    } catch (e) {
      setFatalError(e instanceof Error ? e.message : 'Failed to read uploaded file.');
    }
  }

  const activeProgram = useMemo(() => {
    if (selectedPresetId === '__workbench__') {
      return {
        title: `Workbench — ${workbenchLabel}`,
        description: 'Current KLambda source loaded in the Compiler Workbench.',
        source: workbenchSource,
      };
    }
    const found = SUPEROPT_PRESETS.find((p) => p.id === selectedPresetId) ?? SUPEROPT_PRESETS[0];
    return {
      title: found.title,
      description: found.description,
      source: found.source,
    };
  }, [selectedPresetId, workbenchSource, workbenchLabel]);

  const compiledBaseline = useMemo(() => {
    const res = compileKLambdaToWasmGC(activeProgram.source, { optLevel: 'O2' });
    const targets = res.ok && res.l7Module ? extractSuperoptTargets(res.l7Module) : [];
    return { res, targets };
  }, [activeProgram.source]);

  const activeTarget = useMemo(() => {
    if (compiledBaseline.targets.length === 0) return null;
    return (
      compiledBaseline.targets.find((t) => t.name === selectedTargetFn) ??
      compiledBaseline.targets[0]
    );
  }, [compiledBaseline.targets, selectedTargetFn]);

  // Seed manual Wasm editor whenever the selected target changes
  useEffect(() => {
    if (activeTarget) {
      setManualWasmBody(extractEditableBodyFromWat(activeTarget.originalWat));
    }
  }, [activeTarget]);

  const effectiveModel = useMemo(() => {
    if (modelMode === '__skip__') return undefined;
    if (modelMode === '__default__') return undefined;
    if (modelMode === '__custom__') return customModelId.trim() || undefined;
    return modelMode;
  }, [modelMode, customModelId]);

  const isSkipAi = modelMode === '__skip__';

  function handleSelectProgram(id: string) {
    setSelectedPresetId(id);
    setSelectedTargetFn('');
    setSession(null);
    setLiveAttempts([]);
    setFatalError(null);
    setProgressText('');
  }

  async function handleRunSuperopt() {
    if (!activeTarget) return;
    setIsRunning(true);
    setSession(null);
    setLiveAttempts([]);
    setFatalError(null);

    if (isSkipAi) {
      setProgressText('Assembling manual Wasm & running 3-layer verifier...');
      try {
        const result = await runManualWasmVerifyAndBenchmark({
          klambdaSource: activeProgram.source,
          targetFnName: activeTarget.name,
          rawBodyText: manualWasmBody,
        });
        setSession(result);
        setLiveAttempts(result.attempts);
      } catch (e) {
        setFatalError(e instanceof Error ? e.message : String(e));
      } finally {
        setIsRunning(false);
        setProgressText('');
      }
      return;
    }

    setProgressText('Initializing CEGIS loop...');

    try {
      const result = await runCegisSuperopt({
        programName: activeProgram.title,
        klambdaSource: activeProgram.source,
        targetFnName: activeTarget.name,
        model: effectiveModel,
        maxAttempts: 3,
        onProgress: (status, attemptsSoFar) => {
          setProgressText(status);
          setLiveAttempts(attemptsSoFar);
        },
      });
      setSession(result);
      setLiveAttempts(result.attempts);
      if (!result.ok && result.error) {
        setFatalError(result.error);
      }
    } catch (e) {
      setFatalError(e instanceof Error ? e.message : String(e));
    } finally {
      setIsRunning(false);
      setProgressText('');
    }
  }

  function handleCopy(key: string, text: string) {
    navigator.clipboard?.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1400);
  }

  function handleDownloadWasm() {
    const art = session?.winningArtifact;
    if (!art || !activeTarget) return;
    const copy = new Uint8Array(art.binary.length);
    copy.set(art.binary);
    const blob = new Blob([copy.buffer], { type: 'application/wasm' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activeTarget.name.replace(/[^a-z0-9]+/gi, '-')}-superopt.wasm`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function handleDownloadLean() {
    const lean = activeAttempt?.lean4Theorem;
    if (!lean || !activeTarget) return;
    const blob = new Blob([lean], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activeTarget.name.replace(/[^a-z0-9]+/gi, '-')}-equiv.lean`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const attemptsToShow = session ? session.attempts : liveAttempts;
  const activeAttempt =
    session?.winningAttempt ??
    (attemptsToShow.length > 0 ? attemptsToShow[attemptsToShow.length - 1] : null);

  return (
    <div className="max-w-[1440px] mx-auto px-6 py-6 space-y-5">
      {/* Header & Controls */}
      <div className="flex flex-wrap items-end justify-between gap-6 border-b border-slate-200 pb-5">
        <div className="space-y-1.5 max-w-2xl">
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
            <span>Direct WebAssembly 3.0 superoptimization</span>
            <span aria-hidden="true">·</span>
            <span>CEGIS repair loop (up to 3 rounds)</span>
            <span aria-hidden="true">·</span>
            <span>Small-step semantics + differential oracle + Lean 4 sketch</span>
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            Wasm Superoptimizer &amp; Equivalence Verifier
          </h1>
          <p className="text-sm text-slate-600">
            Rewrites hot <code className="font-mono">O2</code>-compiled WebAssembly functions directly for a single
            program, gating every candidate through <code className="font-mono">WebAssembly.validate()</code>, a
            fuel-bounded &amp; memoized small-step Wasm interpreter, and native differential + 31-bit overflow testing
            before benchmarking live speedups.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          {session?.winningArtifact && (
            <>
              <button
                type="button"
                onClick={handleDownloadLean}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
              >
                <FileCode2 className="w-3.5 h-3.5" />
                Export .lean
              </button>
              <button
                type="button"
                onClick={handleDownloadWasm}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
              >
                <Download className="w-3.5 h-3.5" />
                Export .wasm
              </button>
            </>
          )}
          <button
            type="button"
            onClick={handleRunSuperopt}
            disabled={isRunning || !activeTarget}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Play className="w-3.5 h-3.5" />
            {isRunning
              ? isSkipAi
                ? 'Verifying Wasm...'
                : 'Running CEGIS Loop...'
              : isSkipAi
                ? 'Verify & Benchmark Manual Wasm'
                : 'Run Verified Superopt'}
          </button>
        </div>
      </div>

      {/* Contextual Target Selector Bar */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <label htmlFor="superopt-program" className="text-xs font-medium text-slate-600">
            Program
          </label>
          <select
            id="superopt-program"
            value={selectedPresetId}
            onChange={(e) => handleSelectProgram(e.target.value)}
            disabled={isRunning}
            className="px-3 py-1.5 text-xs font-medium bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
          >
            {SUPEROPT_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title}
              </option>
            ))}
            <option value="__workbench__">Current Workbench ({workbenchLabel})</option>
          </select>

          <input
            ref={fileInputRef}
            type="file"
            accept=".kl,.shen,.lisp,.lsp,.scm,.txt"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              void handleFileUpload(file);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={isRunning}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Upload className="w-3.5 h-3.5" />
            Upload .kl
          </button>

          {compiledBaseline.targets.length > 0 && activeTarget && (
            <>
              <label htmlFor="superopt-fn" className="text-xs font-medium text-slate-600 pl-2">
                Target Wasm Function
              </label>
              <select
                id="superopt-fn"
                value={activeTarget.name}
                onChange={(e) => {
                  setSelectedTargetFn(e.target.value);
                  setSession(null);
                  setLiveAttempts([]);
                }}
                disabled={isRunning}
                className="px-3 py-1.5 text-xs font-mono font-medium bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
              >
                {compiledBaseline.targets.map((t) => (
                  <option key={t.name} value={t.name}>
                    {t.watName} ({t.params.map((p) => p.type).join(', ')}) → {t.resultType} [{t.originalOpCount} ops]
                  </option>
                ))}
              </select>
            </>
          )}

          <label htmlFor="superopt-model" className="text-xs font-medium text-slate-600 pl-2">
            Model
          </label>
          <select
            id="superopt-model"
            value={modelMode}
            onChange={(e) => {
              setModelMode(e.target.value as ModelMode);
              setFatalError(null);
            }}
            disabled={isRunning}
            className="px-3 py-1.5 text-xs font-mono font-medium bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
          >
            <option value="__default__">Default ({serverDefaultModel})</option>
            <option value="gemini-4-hydrogen">gemini-4-hydrogen</option>
            <option value="gemini-3.1-flash-lite">gemini-3.1-flash-lite</option>
            <option value="__custom__">Custom model ID...</option>
            <option value="__skip__">Skip AI (Manual Wasm)</option>
          </select>

          {modelMode === '__custom__' && (
            <input
              type="text"
              aria-label="Custom Gemini model ID"
              placeholder="e.g. gemini-4-hydrogen"
              value={customModelId}
              onChange={(e) => setCustomModelId(e.target.value)}
              disabled={isRunning}
              className="px-2.5 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded-md text-slate-900 w-48 focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
            />
          )}

          <button
            type="button"
            onClick={() => setShowSource((v) => !v)}
            className="text-xs font-medium text-slate-600 hover:text-slate-900 pl-1"
          >
            {showSource ? 'Hide KLambda Source' : 'View KLambda Source'}
          </button>
        </div>

        {/* Unboxed Verified Speedup Strip */}
        {session?.verified && session.benchmark && session.winningAttempt?.verification && (
          <div className="flex flex-wrap items-center gap-2 text-xs tabular-nums">
            <span className="inline-flex items-center gap-1 font-semibold text-emerald-700">
              <ShieldCheck className="w-4 h-4" />
              Verified ({session.winningAttempt.verification.passedCases} checks)
            </span>
            <span aria-hidden="true" className="text-slate-300">·</span>
            <span className="text-slate-600 font-mono">
              O2: {session.benchmark.o2BestMs < 0.01 ? `${(session.benchmark.o2BestMs * 1000).toFixed(2)} µs` : `${session.benchmark.o2BestMs.toFixed(3)} ms`}
            </span>
            <span aria-hidden="true" className="text-slate-300">→</span>
            <span className="text-blue-700 font-mono font-semibold">
              Superopt: {session.benchmark.superoptBestMs < 0.01 ? `${(session.benchmark.superoptBestMs * 1000).toFixed(2)} µs` : `${session.benchmark.superoptBestMs.toFixed(3)} ms`}
            </span>
            <span aria-hidden="true" className="text-slate-300">·</span>
            <span className="font-mono font-bold text-emerald-700">
              {session.benchmark.speedup >= 10
                ? `${session.benchmark.speedup.toFixed(0)}× faster`
                : `${session.benchmark.speedup.toFixed(2)}× faster`}
            </span>
            <span aria-hidden="true" className="text-slate-300">·</span>
            <span className="text-slate-500 font-mono">
              {session.benchmark.o2Ops} → {session.benchmark.superoptOps} ops
            </span>
            <span aria-hidden="true" className="text-slate-300">·</span>
            <span className="text-slate-500 font-mono">
              result = {session.benchmark.resultValue}
            </span>
          </div>
        )}
      </div>

      {showSource && (
        <pre className="p-3.5 bg-white border border-slate-200 rounded-lg font-mono text-xs text-slate-800 overflow-x-auto">
          {activeProgram.source}
        </pre>
      )}

      {/* Status / Error Banner */}
      {isRunning && progressText && (
        <div className="px-4 py-3 bg-blue-50/70 border border-blue-200 rounded-lg text-xs text-blue-900 flex items-center justify-between gap-4">
          <span className="font-medium">{progressText}</span>
          <span className="font-mono text-blue-700 tabular-nums">
            {liveAttempts.length} attempt{liveAttempts.length === 1 ? '' : 's'} evaluated
          </span>
        </div>
      )}

      {!activeTarget && (
        <div className="px-4 py-4 bg-white border border-slate-200 rounded-lg text-xs text-slate-600">
          This program has no unboxed <code className="font-mono">i32</code>-worker functions to superoptimize directly.
          Select one of the benchmark kernels above or write a recursive numeric <code className="font-mono">defun</code> in the Compiler Workbench.
        </div>
      )}

      {fatalError && (
        <div className="px-4 py-3 bg-red-50/70 border border-red-200 rounded-lg text-xs text-red-800 flex items-start gap-2">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
          <div className="space-y-1">
            <div className="font-semibold">Superoptimization Stopped</div>
            <div className="font-mono whitespace-pre-wrap">{fatalError}</div>
          </div>
        </div>
      )}

      {session && !session.verified && !fatalError && (
        <div className="px-4 py-3 bg-amber-50/70 border border-amber-200 rounded-lg text-xs text-amber-900 flex items-start gap-2">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-700" />
          <div>
            <span className="font-semibold">All candidate rewrites rejected by verifier.</span>{' '}
            The original <code className="font-mono">O2</code> binary was preserved unchanged — inspect the caught counterexamples on the right.
          </div>
        </div>
      )}

      {/* Main 2-Column Superopt Workspace */}
      {activeTarget && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* LEFT (7 cols): Side-by-Side Wasm Bytecode Diff */}
          <div className="lg:col-span-7 bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-4 py-2.5 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2">
                <span className="font-semibold text-slate-900">Direct WebAssembly Bytecode Diff</span>
                <span aria-hidden="true" className="text-slate-300">·</span>
                <span className="font-mono text-slate-500">{activeTarget.watName}</span>
              </div>
              {activeAttempt && (
                <span className="font-medium text-blue-700">{activeAttempt.strategy}</span>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-slate-200">
              {/* Original O2 WAT */}
              <div className="flex flex-col min-w-0">
                <div className="px-3.5 py-2 border-b border-slate-100 bg-slate-50/40 flex items-center justify-between text-[11px] font-mono text-slate-500">
                  <span>Original O2 ({activeTarget.originalOpCount} ops)</span>
                  <button
                    type="button"
                    onClick={() => handleCopy('orig', activeTarget.originalWat)}
                    className="inline-flex items-center gap-1 text-slate-500 hover:text-slate-900"
                  >
                    <Copy className="w-3 h-3" />
                    {copiedKey === 'orig' ? 'Copied' : 'Copy'}
                  </button>
                </div>
                <pre className="p-3.5 h-[480px] overflow-auto font-mono text-[11.5px] leading-relaxed text-slate-700 code-scroll">
                  {activeTarget.originalWat}
                </pre>
              </div>

              {/* Superoptimized Wasm (or Manual Wasm Editor when Skip AI is selected) */}
              <div className="flex flex-col min-w-0">
                <div className="px-3.5 py-2 border-b border-slate-100 bg-blue-50/30 flex items-center justify-between text-[11px] font-mono">
                  <span className={session?.verified ? 'text-emerald-700 font-semibold' : 'text-blue-700'}>
                    {isSkipAi
                      ? session?.verified
                        ? `Verified Manual Wasm (${activeAttempt?.opCount ?? 0} ops)`
                        : 'Manual Wasm Body (Skip AI — Editable)'
                      : session?.verified
                        ? `Verified Superopt (${activeAttempt?.opCount ?? 0} ops)`
                        : activeAttempt
                          ? `Candidate #${activeAttempt.attempt} (${activeAttempt.status})`
                          : 'Awaiting Model Proposal'}
                  </span>
                  {isSkipAi ? (
                    <button
                      type="button"
                      onClick={() => setManualWasmBody(extractEditableBodyFromWat(activeTarget.originalWat))}
                      className="text-slate-500 hover:text-slate-900"
                    >
                      Reset
                    </button>
                  ) : (
                    activeAttempt?.rewrittenWat && (
                      <button
                        type="button"
                        onClick={() => handleCopy('opt', activeAttempt.rewrittenWat!)}
                        className="inline-flex items-center gap-1 text-slate-500 hover:text-slate-900"
                      >
                        <Copy className="w-3 h-3" />
                        {copiedKey === 'opt' ? 'Copied' : 'Copy'}
                      </button>
                    )
                  )}
                </div>
                {isSkipAi ? (
                  <textarea
                    aria-label="Manual WebAssembly function body"
                    value={manualWasmBody}
                    onChange={(e) => setManualWasmBody(e.target.value)}
                    spellCheck={false}
                    className="w-full p-3.5 h-[480px] resize-none font-mono text-[11.5px] leading-relaxed text-slate-900 bg-white focus:outline-none code-scroll"
                  />
                ) : activeAttempt?.rewrittenWat ? (
                  <pre className="p-3.5 h-[480px] overflow-auto font-mono text-[11.5px] leading-relaxed text-slate-900 code-scroll">
                    {activeAttempt.rewrittenWat}
                  </pre>
                ) : activeAttempt?.instructions?.length ? (
                  <pre className="p-3.5 h-[480px] overflow-auto font-mono text-[11.5px] leading-relaxed text-red-700 code-scroll">
                    {activeAttempt.instructions.join('\n')}
                  </pre>
                ) : (
                  <div className="p-6 h-[480px] flex flex-col justify-center text-xs text-slate-500 space-y-2">
                    <p className="font-medium text-slate-700">
                      Click <span className="text-blue-700">Run Verified Superopt</span> to optimize{' '}
                      <code className="font-mono">{activeTarget.watName}</code> beyond <code className="font-mono">O2</code>,
                      or switch <span className="font-medium text-slate-800">Model</span> to{' '}
                      <code className="font-mono">Skip AI (Manual Wasm)</code> to edit and verify locally.
                    </p>
                    <p className="leading-relaxed">
                      Every candidate rewrite is assembled directly into the WasmGC binary and gated through{' '}
                      <code className="font-mono">WebAssembly.validate()</code>, the small-step Wasm operational
                      semantics interpreter, and native differential + 31-bit overflow tests.
                    </p>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* RIGHT (5 cols): CEGIS Verification Trace, Proof Obligations & Lean 4 Certificate */}
          <div className="lg:col-span-5 bg-white border border-slate-200 rounded-lg overflow-hidden flex flex-col">
            <div className="px-4 py-2.5 border-b border-slate-200 bg-slate-50/70 flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-900">Equivalence Verifier &amp; Proof</span>
              <div className="flex items-center gap-1 p-0.5 bg-slate-100 rounded-md">
                {([
                  ['cegis', 'CEGIS Trace'],
                  ['proof', 'Proof Obligations'],
                  ['lean4', 'Lean 4'],
                ] as const).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setRightTab(id)}
                    className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                      rightTab === id
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="h-[513px] overflow-y-auto code-scroll p-4 text-xs space-y-4">
              {rightTab === 'cegis' && (
                <>
                  {attemptsToShow.length === 0 ? (
                    <div className="space-y-3 text-slate-600">
                      <p className="font-medium text-slate-800">3-Layer Verification Gate</p>
                      <div className="space-y-2.5 leading-relaxed">
                        <div>
                          <span className="font-semibold text-slate-900">1. Binary Assembly &amp; Validation:</span>{' '}
                          Assembles proposed flat Wasm instructions directly to raw bytes, splices into the{' '}
                          <code className="font-mono">L7</code> module, and verifies with native{' '}
                          <code className="font-mono">WebAssembly.validate()</code>.
                        </div>
                        <div>
                          <span className="font-semibold text-slate-900">2. Small-Step Wasm Operational Semantics:</span>{' '}
                          Runs both original and rewritten functions on a fuel-bounded stack-machine interpreter to test
                          negative/diverging inputs safely without hangs, plus pure-call memoization to verify exact
                          exponential values and <code className="font-mono">$i31_overflow</code> boundaries (e.g.{' '}
                          <code className="font-mono">fib(44)</code>, <code className="font-mono">fib(45)</code>).
                        </div>
                        <div>
                          <span className="font-semibold text-slate-900">3. Native Differential Oracle &amp; CEGIS:</span>{' '}
                          Runs both compiled <code className="font-mono">.wasm</code> binaries natively across boundary,
                          overflow, stratified random, and <code className="font-mono">main()</code> cases, feeding any
                          counterexample back to Gemini for repair (up to 3 rounds).
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {attemptsToShow.map((att) => (
                        <div
                          key={att.attempt}
                          className={`p-3 rounded-lg border space-y-2 ${
                            att.status === 'passed'
                              ? 'border-emerald-200 bg-emerald-50/40'
                              : 'border-red-200 bg-red-50/40'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5 font-semibold text-slate-900">
                              {att.status === 'passed' ? (
                                <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
                              ) : (
                                <XCircle className="w-4 h-4 text-red-600 shrink-0" />
                              )}
                              <span>
                                Round #{att.attempt}: {att.strategy}
                              </span>
                            </div>
                            <span className="font-mono text-[11px] text-slate-500 tabular-nums">
                              {(att.llmMs / 1000).toFixed(1)}s
                            </span>
                          </div>

                          <p className="text-slate-600 leading-relaxed">{att.explanation}</p>

                          {att.status === 'rejected' && (
                            <div className="p-2.5 bg-white/80 border border-red-200 rounded font-mono text-[11px] text-red-700 space-y-1">
                              <div className="font-semibold">{att.failureStage}</div>
                              <div className="whitespace-pre-wrap">{att.failureDetail}</div>
                            </div>
                          )}

                          {att.status === 'passed' && att.verification && (
                            <div className="space-y-2 pt-1">
                              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] font-mono text-emerald-800">
                                <span>WebAssembly.validate(): PASS</span>
                                <span aria-hidden="true">·</span>
                                <span>
                                  {att.verification.passedCases}/{att.verification.totalCasesTested} differential cases PASS
                                </span>
                                <span aria-hidden="true">·</span>
                                <span>{att.verification.durationMs.toFixed(1)} ms verify</span>
                              </div>

                              <div className="bg-white border border-slate-200 rounded overflow-hidden">
                                <table className="w-full text-left border-collapse font-mono text-[11px]">
                                  <thead>
                                    <tr className="border-b border-slate-100 bg-slate-50 text-slate-500">
                                      <th className="py-1.5 px-2.5">Category</th>
                                      <th className="py-1.5 px-2.5">Inputs</th>
                                      <th className="py-1.5 px-2.5">O2 = Superopt</th>
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y divide-slate-100">
                                    {att.verification.sampleCases.slice(0, 8).map((sc, i) => (
                                      <tr key={i}>
                                        <td className="py-1 px-2.5 text-slate-500">{sc.category}</td>
                                        <td className="py-1 px-2.5 text-slate-700">
                                          {sc.inputs.length > 0 ? `(${sc.inputs.join(', ')})` : 'main()'}
                                        </td>
                                        <td className="py-1 px-2.5 text-emerald-700 truncate max-w-[140px]">
                                          {sc.optOutcome}
                                        </td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}

              {rightTab === 'proof' && (
                activeAttempt?.proofObligations ? (
                  <div className="space-y-4">
                    <div className="space-y-1">
                      <div className="font-semibold text-slate-900">Equivalence Domain</div>
                      <div className="p-2.5 bg-slate-50 border border-slate-200 rounded font-mono text-slate-800">
                        {activeAttempt.proofObligations.domain}
                      </div>
                    </div>
                    <div className="space-y-1">
                      <div className="font-semibold text-slate-900">Loop / Relational Invariant</div>
                      <div className="p-2.5 bg-slate-50 border border-slate-200 rounded font-mono text-slate-800 whitespace-pre-wrap">
                        {activeAttempt.proofObligations.invariant}
                      </div>
                    </div>
                    <div className="space-y-1">
                      <div className="font-semibold text-slate-900">31-Bit Overflow Preservation</div>
                      <p className="text-slate-600 leading-relaxed">
                        {activeAttempt.proofObligations.overflowPreservation}
                      </p>
                    </div>
                    <div className="space-y-1.5">
                      <div className="font-semibold text-slate-900">Equational Proof Steps</div>
                      <ol className="list-decimal list-inside space-y-1.5 text-slate-700 leading-relaxed">
                        {activeAttempt.proofObligations.steps.map((s, idx) => (
                          <li key={idx}>{s}</li>
                        ))}
                      </ol>
                    </div>
                  </div>
                ) : (
                  <div className="text-slate-500">
                    Run the superoptimizer to inspect structured formal proof obligations.
                  </div>
                )
              )}

              {rightTab === 'lean4' && (
                activeAttempt?.lean4Theorem ? (
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-slate-900">Draft Lean 4 Proof Sketch (Unchecked)</span>
                      <button
                        type="button"
                        onClick={() => handleCopy('lean4', activeAttempt.lean4Theorem)}
                        className="inline-flex items-center gap-1 text-xs text-slate-600 hover:text-slate-900"
                      >
                        <Copy className="w-3.5 h-3.5" />
                        {copiedKey === 'lean4' ? 'Copied' : 'Copy'}
                      </button>
                    </div>
                    <p className="text-[11px] text-slate-500 leading-relaxed">
                      Generated by the LLM as an accompanying formalization sketch and not kernel-checked in-browser.
                      Equivalence gating above is enforced by <code className="font-mono">WebAssembly.validate()</code>,
                      the small-step Wasm interpreter, and native differential testing; export{' '}
                      <code className="font-mono">.lean</code> to check externally with Lean 4.
                    </p>
                    <pre className="p-3 bg-slate-50 border border-slate-200 rounded-md font-mono text-[11.5px] leading-relaxed text-slate-800 overflow-x-auto whitespace-pre-wrap">
                      {activeAttempt.lean4Theorem}
                    </pre>
                  </div>
                ) : (
                  <div className="text-slate-500">
                    Run the superoptimizer to generate an accompanying Lean 4 proof sketch (exportable as{' '}
                    <code className="font-mono">.lean</code>).
                  </div>
                )
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
```

## File: src/App.tsx
```typescript
import { useCallback, useEffect, useState } from 'react';
import type { CompileOptLevel } from './compiler/nanopass/ast';
import { compileKLambdaToWasmGC, type CompilationResult } from './compiler/pipeline';
import { instantiateWasmGC, type ExecutionResult } from './compiler/wasmgc/runtime';
import { ArchitectureView } from './components/ArchitectureView';
import { BenchmarkSuite } from './components/BenchmarkSuite';
import { CompilerWorkbench } from './components/CompilerWorkbench';
import { KernelExplorer } from './components/KernelExplorer';
import { SuperoptView } from './components/SuperoptView';
import { CODE_PRESETS } from './data/presets';
import type { ShenKernelFile } from './data/shen43Kernel';

type AppTab = 'compiler' | 'kernel' | 'benchmarks' | 'superopt' | 'architecture';

export default function App() {
  const [activeTab, setActiveTab] = useState<AppTab>('compiler');
  const [source, setSource] = useState<string>(CODE_PRESETS[0].source);
  const [activeLabel, setActiveLabel] = useState<string>(CODE_PRESETS[0].title);
  const [optLevel, setOptLevel] = useState<CompileOptLevel>('O2');
  const [compilation, setCompilation] = useState<CompilationResult | null>(null);
  const [execution, setExecution] = useState<ExecutionResult | null>(null);
  const [isExecuting, setIsExecuting] = useState<boolean>(false);

  const runCompileAndExecute = useCallback(async (codeToRun: string, level: CompileOptLevel) => {
    const comp = compileKLambdaToWasmGC(codeToRun, { optLevel: level });
    setCompilation(comp);

    if (!comp.ok || !comp.artifact) {
      setExecution(null);
      return;
    }

    setIsExecuting(true);
    try {
      const instance = await instantiateWasmGC(comp.artifact);
      const result = instance.runMain();
      setExecution(result);
    } catch (e) {
      setExecution({
        ok: false,
        valueText: '',
        valueType: 'Error',
        stdout: [],
        durationMs: 0,
        error: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setIsExecuting(false);
    }
  }, []);

  // Compile and execute the default preset on initial load
  useEffect(() => {
    runCompileAndExecute(CODE_PRESETS[0].source, 'O2');
  }, [runCompileAndExecute]);

  function handleSelectPreset(presetId: string) {
    const preset = CODE_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    setSource(preset.source);
    setActiveLabel(preset.title);
    runCompileAndExecute(preset.source, optLevel);
  }

  function handleChangeOptLevel(next: CompileOptLevel) {
    setOptLevel(next);
    runCompileAndExecute(source, next);
  }

  function handleOpenKernelFile(file: ShenKernelFile) {
    setSource(file.source);
    setActiveLabel(`Shen 43.7 — ${file.filename}`);
    setActiveTab('compiler');
    runCompileAndExecute(file.source, optLevel);
  }

  function handleLoadBenchmarkCode(title: string, code: string) {
    setSource(code);
    setActiveLabel(`Benchmark — ${title}`);
    setActiveTab('compiler');
    runCompileAndExecute(code, optLevel);
  }

  function handleUploadProgram(filename: string, code: string, options?: { switchToCompiler?: boolean }) {
    setSource(code);
    setActiveLabel(`Uploaded — ${filename}`);
    if (options?.switchToCompiler) {
      setActiveTab('compiler');
    }
    runCompileAndExecute(code, optLevel);
  }

  const navItems: Array<{ id: AppTab; label: string }> = [
    { id: 'compiler', label: 'Compiler' },
    { id: 'kernel', label: 'Shen 43.7 Kernel' },
    { id: 'benchmarks', label: 'Benchmarks' },
    { id: 'superopt', label: 'Superopt' },
    { id: 'architecture', label: 'Architecture' },
  ];

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 text-slate-900">
      {/* Strict 3-Zone Top Bar Contract: Brand — Nav Links — 1 Primary Action */}
      <header className="sticky top-0 z-20 bg-white border-b border-slate-200">
        <div className="max-w-[1440px] mx-auto px-6 h-14 flex items-center justify-between gap-8">
          {/* Zone 1: Single text element wordmark */}
          <button
            type="button"
            onClick={() => setActiveTab('compiler')}
            className="font-display text-base font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 rounded"
          >
            Shen WasmGC
          </button>

          {/* Zone 2: 5 clean single-line text navigation links */}
          <nav aria-label="Primary navigation" className="flex items-center gap-6 overflow-x-auto">
            {navItems.map((item) => {
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`relative py-4 text-sm font-medium transition-colors whitespace-nowrap shrink-0 ${
                    active ? 'text-slate-900' : 'text-slate-500 hover:text-slate-900'
                  }`}
                >
                  {item.label}
                  {active && (
                    <span
                      aria-hidden="true"
                      className="absolute inset-x-0 bottom-0 h-0.5 bg-blue-700"
                    />
                  )}
                </button>
              );
            })}
          </nav>

          {/* Zone 3: 1 primary action */}
          <div className="shrink-0">
            <button
              type="button"
              onClick={() => {
                setActiveTab('compiler');
                runCompileAndExecute(source, optLevel);
              }}
              className="px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 transition-colors whitespace-nowrap shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2"
            >
              Compile &amp; Run
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1">
        {activeTab === 'compiler' && (
          <CompilerWorkbench
            source={source}
            activeLabel={activeLabel}
            optLevel={optLevel}
            onChangeOptLevel={handleChangeOptLevel}
            onChangeSource={setSource}
            onSelectPreset={handleSelectPreset}
            onUploadProgram={(filename, code) => handleUploadProgram(filename, code)}
            onCompileAndRun={() => runCompileAndExecute(source, optLevel)}
            compilation={compilation}
            execution={execution}
            isExecuting={isExecuting}
          />
        )}
        {activeTab === 'kernel' && (
          <KernelExplorer onOpenInWorkbench={handleOpenKernelFile} />
        )}
        {activeTab === 'benchmarks' && (
          <BenchmarkSuite onLoadBenchmarkCode={handleLoadBenchmarkCode} />
        )}
        {activeTab === 'superopt' && (
          <SuperoptView
            workbenchSource={source}
            workbenchLabel={activeLabel}
            onUploadProgram={(filename, code) => handleUploadProgram(filename, code)}
          />
        )}
        {activeTab === 'architecture' && <ArchitectureView />}
      </main>
    </div>
  );
}
```

## File: server.ts
```typescript
import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';
const SUPEROPT_MODEL = 'gemini-4-hydrogen';
const DEPRECATED_MODELS = new Set([
  'gemini-1.5-flash',
  'gemini-1.5-pro',
  'gemini-pro',
  'gemini-2.0-flash',
  'gemini-2.0-pro',
  'gemini-2.0-flash-thinking',
]);

function supportsMediumThinking(model: string): boolean {
  return (
    model === 'gemini-4-hydrogen' ||
    model === 'gemini-4-neon' ||
    model === 'gemini-4-argon' ||
    model === 'gemini-4-carbon'
  );
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

interface PreviousAttempt {
  attempt: number;
  strategy: string;
  instructions: string[];
  failureStage: string;
  failureDetail: string;
}

interface ProposeRequestBody {
  programName: string;
  klambdaSource: string;
  model?: string;
  targetFn: {
    name: string;
    watName: string;
    kind: string;
    params: Array<{ name: string; type: 'i32' | 'eqref' }>;
    resultType: 'i32' | 'eqref';
    originalWat: string;
    availableGlobals: string[];
    availableFunctions: Array<{ name: string; params: string[]; result: string }>;
  };
  previousAttempts?: PreviousAttempt[];
}

const SUPEROPT_SYSTEM_INSTRUCTION = `You are a formal-methods WebAssembly superoptimizer.
Your goal is to optimize a SINGLE compiled WebAssembly function beyond what a general-purpose O2 compiler can do, while guaranteeing 100% bit-for-bit behavioral equivalence with the original function on ALL valid inputs (including negative integers, zero, and 31-bit signed integer overflow boundaries [-1073741824, 1073741823]).

CRITICAL SEMANTIC RULES FOR SHEN WASMGC i32 WORKERS:
1. Input parameters of type i32 are guaranteed to be in the 31-bit signed integer range [-1073741824, 1073741823] (i31ref range).
2. If the original function throws \`throw $i31_overflow\` when an intermediate or final result leaves [-1073741824, 1073741823], your rewritten Wasm MUST ALSO execute \`throw $i31_overflow\` on the exact same inputs! That lets the caller wrapper bail out safely to IEEE 754 float ($Float).
   - How to check 31-bit signed overflow on an i32 value in local $tmp:
     \`local.get $tmp\`, \`i32.const 1\`, \`i32.shl\`, \`i32.const 1\`, \`i32.shr_s\`, \`local.get $tmp\`, \`i32.ne\`, \`if\`, \`throw $i31_overflow\`, \`end\`
   - Or check 64-bit arithmetic in i64 (\`i64.extend_i32_s\`, compute in i64, check \`< -1073741824 || > 1073741823\`, throw \`$i31_overflow\`, else \`i32.wrap_i64\`) — which is often faster and cleaner!
3. If the original function diverges (loops forever, e.g. \`even?(-1)\` or \`trap-loop(-1, 0)\`) OR overflows on negative inputs:
   - Check carefully! For example, in \`even?(N)\` where \`N < 0\`, \`(- N 1)\` counts DOWN toward \`-1073741824\` and throws \`$i31_overflow\` (which bails out to float recursion or stops). If you use a fast O(1) parity formula for \`N >= 0\`, guard it with \`N >= 0\`: for \`N < 0\`, explicitly \`throw $i31_overflow\` OR execute the original loop/recursion so negative inputs match the original behavior! Wait: if the original function on \`N = -1\` throws \`$i31_overflow\` (after counting down to \`-1073741825\`), throwing \`$i31_overflow\` immediately for \`N < 0\` produces the EXACT SAME bailout to the generic \`eqref\` path, EXCEPT if the original returns immediately for \`N < 2\` (like \`fib(N)\`: for \`N < 2\`, \`fib(N) = N\`, so \`fib(-5) = -5\`!). Always read the original WAT carefully!
4. NEVER introduce undefined behavior (no division by zero, no unguarded negative shifts).

ALLOWED FLAT WASM INSTRUCTION SET (one instruction per array item in \`instructions\`):
- Constants: \`i32.const <int>\`, \`i64.const <int>\`
- Locals (reference parameters by their exact name or index, and declare any new locals in \`extraLocals\`):
  \`local.get <name>\`, \`local.set <name>\`, \`local.tee <name>\`
- Globals (only those listed in \`availableGlobals\`):
  \`global.get $g_true\`, \`global.get $g_false\`, \`global.get $g_nil\`
- i32 ops: \`i32.add\`, \`i32.sub\`, \`i32.mul\`, \`i32.div_s\`, \`i32.div_u\`, \`i32.rem_s\`, \`i32.rem_u\`, \`i32.and\`, \`i32.or\`, \`i32.xor\`, \`i32.shl\`, \`i32.shr_s\`, \`i32.shr_u\`, \`i32.eqz\`, \`i32.eq\`, \`i32.ne\`, \`i32.lt_s\`, \`i32.lt_u\`, \`i32.gt_s\`, \`i32.gt_u\`, \`i32.le_s\`, \`i32.le_u\`, \`i32.ge_s\`, \`i32.ge_u\`, \`i32.clz\`, \`i32.ctz\`, \`i32.popcnt\`
- i64 ops (great for exact overflow-safe closed forms and intermediate math!):
  \`i64.extend_i32_s\`, \`i64.extend_i32_u\`, \`i32.wrap_i64\`,
  \`i64.add\`, \`i64.sub\`, \`i64.mul\`, \`i64.div_s\`, \`i64.rem_s\`, \`i64.and\`, \`i64.or\`, \`i64.xor\`, \`i64.shl\`, \`i64.shr_s\`, \`i64.shr_u\`, \`i64.eqz\`, \`i64.eq\`, \`i64.ne\`, \`i64.lt_s\`, \`i64.gt_s\`, \`i64.le_s\`, \`i64.ge_s\`
- Control flow:
  \`block\`, \`block (result i32)\`, \`block (result eqref)\`,
  \`loop\`, \`loop (result i32)\`, \`loop (result eqref)\`,
  \`if\`, \`if (result i32)\`, \`if (result eqref)\`, \`else\`, \`end\`,
  \`br <depth>\`, \`br_if <depth>\`, \`return\`, \`drop\`, \`select\`, \`nop\`, \`unreachable\`
- Calls & Exceptions:
  \`call <fnName>\`, \`return_call <fnName>\` (only functions in \`availableFunctions\`),
  \`throw $i31_overflow\`
- Stack discipline: The final stack at function end MUST have exactly one value matching \`resultType\` (\`i32\` or \`eqref\`). Do NOT include the function's final closing \`end\` — the assembler appends it automatically. Every \`block\`, \`loop\`, and \`if\` you open MUST be closed with a matching \`end\`.

Provide a genuine, aggressive, idiosyncratic Wasm optimization (e.g., recursive-to-iterative register loop, O(1) closed-form recurrence with i64 overflow check, bitvector parity reduction, dead try_table elimination, loop unrolling, or overflow-check hoisting) along with structured formal proof obligations and a clean Lean 4 equivalence theorem.`;

const RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    strategy: {
      type: Type.STRING,
      description: 'Short title (4-8 words) of the idiosyncratic Wasm optimization applied.',
    },
    explanation: {
      type: Type.STRING,
      description: 'Concise technical explanation of why this rewrite is faster than O2 and preserves exact semantics including overflow/edge cases.',
    },
    extraLocals: {
      type: Type.ARRAY,
      description: 'Additional typed local variables needed beyond function parameters.',
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING, description: 'Local name starting with $, e.g. $a, $b, $i, $acc64' },
          type: { type: Type.STRING, description: 'Must be "i32" or "i64"' },
        },
        required: ['name', 'type'],
      },
    },
    instructions: {
      type: Type.ARRAY,
      description: 'Flat sequence of valid Wasm instructions forming the rewritten function body (without the implicit function-closing end).',
      items: { type: Type.STRING },
    },
    proofObligations: {
      type: Type.OBJECT,
      properties: {
        domain: { type: Type.STRING, description: 'Input domain over which equivalence holds, e.g. "∀ N ∈ [-2^30, 2^30 - 1]"' },
        invariant: { type: Type.STRING, description: 'Loop or relational invariant connecting original and rewritten Wasm states.' },
        overflowPreservation: { type: Type.STRING, description: 'Argument proving identical $i31_overflow behavior on all boundary inputs.' },
        steps: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '3 to 5 concise equational/inductive proof steps.',
        },
      },
      required: ['domain', 'invariant', 'overflowPreservation', 'steps'],
    },
    lean4Theorem: {
      type: Type.STRING,
      description: 'Clean Lean 4 formalization modeling the Wasm small-step semantics equivalence theorem between origFn and optFn.',
    },
  },
  required: ['strategy', 'explanation', 'extraLocals', 'instructions', 'proofObligations', 'lean4Theorem'],
};

function validateProposeBody(body: unknown): { ok: true; data: ProposeRequestBody } | { ok: false; error: string } {
  if (!body || typeof body !== 'object') {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }
  const b = body as Record<string, unknown>;
  if (typeof b.programName !== 'string' || b.programName.length > 200) {
    return { ok: false, error: 'Invalid programName.' };
  }
  if (typeof b.klambdaSource !== 'string' || b.klambdaSource.length > 40_000) {
    return { ok: false, error: 'Invalid or oversized klambdaSource.' };
  }
  if (!b.targetFn || typeof b.targetFn !== 'object') {
    return { ok: false, error: 'Missing targetFn descriptor.' };
  }
  const tf = b.targetFn as Record<string, unknown>;
  if (
    typeof tf.name !== 'string' ||
    typeof tf.watName !== 'string' ||
    typeof tf.originalWat !== 'string' ||
    tf.originalWat.length > 40_000 ||
    !Array.isArray(tf.params) ||
    (tf.resultType !== 'i32' && tf.resultType !== 'eqref')
  ) {
    return { ok: false, error: 'Invalid targetFn specification.' };
  }
  if (b.model !== undefined && b.model !== '') {
    if (typeof b.model !== 'string' || !/^[a-zA-Z0-9._-]{1,80}$/.test(b.model.trim())) {
      return { ok: false, error: 'Invalid model identifier.' };
    }
    if (DEPRECATED_MODELS.has(b.model.trim())) {
      return { ok: false, error: `Model "${b.model.trim()}" is deprecated and unsupported.` };
    }
  }
  if (b.previousAttempts !== undefined) {
    if (!Array.isArray(b.previousAttempts) || b.previousAttempts.length > 6) {
      return { ok: false, error: 'Invalid previousAttempts array.' };
    }
  }
  return { ok: true, data: body as ProposeRequestBody };
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '256kb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      model: SUPEROPT_MODEL,
      hasGeminiKey: Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'),
    });
  });

  app.post('/api/superopt/propose', async (req: Request, res: Response) => {
    const parsed = validateProposeBody(req.body);
    if (!parsed.ok) {
      res.status(400).json({ ok: false, error: parsed.error });
      return;
    }

    const { programName, klambdaSource, targetFn, previousAttempts = [], model } = parsed.data;
    const requestedModel = model?.trim() || SUPEROPT_MODEL;

    let ai: GoogleGenAI;
    try {
      ai = getGeminiClient();
    } catch (e) {
      res.status(503).json({
        ok: false,
        error: e instanceof Error ? e.message : 'Gemini API key unavailable.',
      });
      return;
    }

    const feedbackBlock =
      previousAttempts.length > 0
        ? `\n\nPREVIOUS REJECTED ATTEMPTS (CEGIS COUNTEREXAMPLE FEEDBACK — YOU MUST FIX EVERY ISSUE BELOW):\n${previousAttempts
            .map(
              (a) =>
                `Attempt #${a.attempt} (${a.strategy}):\n  Failed at: ${a.failureStage}\n  Exact verifier counterexample / error: ${a.failureDetail}\n  Rejected Wasm:\n    ${a.instructions.slice(0, 60).join('\n    ')}`
            )
            .join('\n\n')}`
        : '';

    const userPrompt = [
      `Program: ${programName}`,
      `Original KLambda Source:\n${klambdaSource}`,
      ``,
      `Target Wasm Function to Superoptimize Directly:`,
      `- Name: ${targetFn.name} (${targetFn.watName})`,
      `- Kind: ${targetFn.kind}`,
      `- Parameters: ${targetFn.params.map((p) => `${p.name}: ${p.type}`).join(', ')}`,
      `- Return Type: ${targetFn.resultType}`,
      `- Available Globals: ${targetFn.availableGlobals.join(', ')}`,
      `- Available Callable Functions: ${targetFn.availableFunctions.map((f) => `${f.name}(${f.params.join(', ')}) -> ${f.result}`).join(', ')}`,
      ``,
      `Current O2-Compiled Wasm Body:`,
      targetFn.originalWat,
      feedbackBlock,
      ``,
      `Propose a faster, provably equivalent Wasm instruction body for ${targetFn.watName}. Double-check stack heights, block/if/loop matching \`end\`s, and exact behavior on negative inputs, 0, 1, and 31-bit signed overflow boundaries [-1073741824, 1073741823].`,
    ].join('\n');

    try {
      const response = await ai.models.generateContent({
        model: requestedModel,
        contents: userPrompt,
        config: {
          systemInstruction: SUPEROPT_SYSTEM_INSTRUCTION,
          responseMimeType: 'application/json',
          responseSchema: RESPONSE_SCHEMA,
          ...(supportsMediumThinking(requestedModel)
            ? { thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM } }
            : {}),
        },
      });

      const rawText = (response.text ?? '').trim();
      if (!rawText) {
        res.status(502).json({ ok: false, error: 'Model returned an empty response.' });
        return;
      }

      const proposal = JSON.parse(rawText);
      res.json({ ok: true, model: requestedModel, proposal });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      const statusMatch = msg.match(/\b(400|403|404|429|500|503)\b/);
      const status = statusMatch ? Number(statusMatch[1]) : 502;
      res.status(status >= 400 && status < 600 ? status : 502).json({
        ok: false,
        error: msg,
      });
    }
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      const indexPath = path.join(distDir, 'index.html');
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(404).send('Build output not found. Run npm run build.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Shen WasmGC server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
```
