#!/usr/bin/env tsx
/**
 * shen-wasm CLI
 *
 * Usage:
 *   shen-wasm eval '<expr>'                         Evaluate a Shen expression on build/shen-stage2.wasm
 *   shen-wasm run <file.shen>                       Load and run a .shen file on build/shen-stage2.wasm
 *   shen-wasm compile <in.kl> -o <out.wasm> [--O0|--O2]
 *                                                   Compile KLambda to a validated WasmGC .wasm binary
 *   shen-wasm repl                                  Interactive Shen 43.7 REPL on build/shen-stage2.wasm
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { compileKLambdaToWasmGC } from '../src/compiler/pipeline.ts';
import { bootShenImage, instantiateStandaloneWasm } from './wasm-host-io.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DEFAULT_STAGE2_WASM = path.join(PROJECT_ROOT, 'build', 'shen-stage2.wasm');

function printHelp() {
  console.log(`shen-wasm — Shen 43.7 / KLambda WasmGC CLI

Usage:
  shen-wasm eval '<expr>'
      Boot build/shen-stage2.wasm and evaluate a Shen expression.

  shen-wasm run <file.shen>
      Boot build/shen-stage2.wasm and load/run a .shen file.

  shen-wasm compile <in.kl> -o <out.wasm> [--O0|--O2]
      Compile KLambda source to a validated WasmGC .wasm binary (default: --O2).

  shen-wasm compose [OPTIONS]
      Run shen-compose on stage 2. Use compose --help for options.

  shen-wasm repl
      Start an interactive Shen 43.7 REPL on build/shen-stage2.wasm.

Options:
  -h, --help      Show this help message
`);
}

function resolveStage2Wasm() {
  if (fs.existsSync(DEFAULT_STAGE2_WASM)) {
    return DEFAULT_STAGE2_WASM;
  }
  const cwdCandidate = path.resolve(process.cwd(), 'build', 'shen-stage2.wasm');
  if (fs.existsSync(cwdCandidate)) {
    return cwdCandidate;
  }
  throw new Error(
    `Missing build/shen-stage2.wasm (checked ${DEFAULT_STAGE2_WASM}). Run "npm run bootstrap:shen" first.`
  );
}

async function bootStage2(baseDir = process.cwd()) {
  const wasmPath = resolveStage2Wasm();
  const { instance } = await instantiateStandaloneWasm(wasmPath, baseDir);
  bootShenImage(instance);
  return instance;
}

function evalShen(instance, code) {
  instance.clearStdout();
  try {
    instance.callExport('shen-wasm.eval-input', instance.jsToWasm(code));
    return { ok: true, out: instance.getStdout().join('') };
  } catch (err) {
    return {
      ok: false,
      out: instance.getStdout().join(''),
      err: instance.formatError(err),
    };
  }
}

function escapeShenString(str) {
  return str.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * `eval` accepts either a bare expression (`shen-wasm eval '(+ 1 2)'`) or the
 * stage-1 host contract other Shen CLIs share and Yggdrasil drives:
 *   shen-wasm eval [-q] [-l FILE]... [-e EXPR]...
 * Steps run left to right; -l loads a .shen file (relative to the cwd) and -e
 * evaluates an expression. -q is accepted for compatibility (there is no banner).
 */
function parseEvalSteps(args) {
  if (!args.some((a) => a === '-q' || a === '-l' || a === '-e')) {
    return [{ kind: 'expr', text: args.join(' ') }];
  }
  const steps = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-q') continue;
    if (a === '-l' || a === '-e') {
      if (i + 1 >= args.length) throw new Error(`"eval ${a}" needs an argument`);
      const v = args[++i];
      steps.push(a === '-l' ? { kind: 'load', text: `(load "${escapeShenString(v)}")` } : { kind: 'expr', text: v });
      continue;
    }
    throw new Error(`"eval": unexpected argument ${JSON.stringify(a)} (use -l FILE / -e EXPR)`);
  }
  return steps;
}

async function cmdEval(args) {
  if (args.length === 0) {
    console.error('Error: "eval" requires a Shen expression.\nUsage: shen-wasm eval \'<expr>\' | shen-wasm eval [-q] [-l FILE]... [-e EXPR]...');
    process.exit(1);
  }
  let steps;
  try {
    steps = parseEvalSteps(args);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
  const instance = await bootStage2(process.cwd());
  for (const step of steps) {
    const res = evalShen(instance, step.text);
    if (res.out) {
      process.stdout.write(res.out.endsWith('\n') ? res.out : `${res.out}\n`);
    }
    if (!res.ok) {
      console.error(res.err);
      process.exit(1);
    }
  }
}

async function cmdRun(args) {
  if (args.length === 0) {
    console.error('Error: "run" requires a .shen file path.\nUsage: shen-wasm run <file.shen>');
    process.exit(1);
  }
  const filePath = path.resolve(process.cwd(), args[0]);
  if (!fs.existsSync(filePath)) {
    console.error(`Error: File not found: ${filePath}`);
    process.exit(1);
  }

  const instance = await bootStage2(process.cwd());
  const res = evalShen(instance, `(load "${escapeShenString(filePath)}")`);
  if (res.out) {
    process.stdout.write(res.out.endsWith('\n') ? res.out : `${res.out}\n`);
  }
  if (!res.ok) {
    console.error(res.err);
    process.exit(1);
  }
}

function cmdCompile(args) {
  let inputPath = null;
  let outputPath = null;
  let optLevel = 'O2';

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-o' || arg === '--output') {
      if (i + 1 >= args.length) {
        console.error(`Error: Missing value for ${arg}`);
        process.exit(1);
      }
      outputPath = args[++i];
    } else if (arg === '--O0' || arg === '-O0') {
      optLevel = 'O0';
    } else if (arg === '--O2' || arg === '-O2') {
      optLevel = 'O2';
    } else if (arg.startsWith('-')) {
      console.error(`Error: Unknown option "${arg}"`);
      process.exit(1);
    } else if (!inputPath) {
      inputPath = arg;
    } else {
      console.error(`Error: Unexpected argument "${arg}"`);
      process.exit(1);
    }
  }

  if (!inputPath || !outputPath) {
    console.error('Error: "compile" requires <in.kl> and -o <out.wasm>.');
    console.error('Usage: shen-wasm compile <in.kl> -o <out.wasm> [--O0|--O2]');
    process.exit(1);
  }

  const resolvedIn = path.resolve(process.cwd(), inputPath);
  if (!fs.existsSync(resolvedIn)) {
    console.error(`Error: Input file not found: ${resolvedIn}`);
    process.exit(1);
  }

  const source = fs.readFileSync(resolvedIn, 'utf8');
  const result = compileKLambdaToWasmGC(source, { optLevel });

  if (!result.ok || !result.artifact) {
    console.error(`Compilation failed at ${result.failedStage ?? 'unknown stage'}: ${result.error ?? 'unknown error'}`);
    process.exit(1);
  }

  const { binary, valid } = result.artifact;
  if (!valid || !WebAssembly.validate(binary)) {
    console.error('Error: Emitted WasmGC binary failed WebAssembly.validate()');
    process.exit(1);
  }

  const resolvedOut = path.resolve(process.cwd(), outputPath);
  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
  fs.writeFileSync(resolvedOut, binary);

  console.log(
    `Compiled ${inputPath} -> ${outputPath} (${binary.length} bytes, ${optLevel}, ${result.totalCompileMs.toFixed(1)}ms, valid WasmGC)`
  );
}

/**
 * Returns true if the accumulated input has balanced parentheses/brackets
 * outside of double-quoted strings.
 */
function isBalanced(input) {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inString) {
      if (ch === '\\' && i + 1 < input.length) {
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '(' || ch === '[') {
      depth++;
    } else if (ch === ')' || ch === ']') {
      depth--;
    }
  }
  return !inString && depth <= 0;
}

async function cmdRepl() {
  const t0 = performance.now();
  const instance = await bootStage2(process.cwd());
  console.log(`Shen 43.7 (WasmGC) ready in ${(performance.now() - t0).toFixed(0)}ms. Type :quit or Ctrl-D to exit.`);

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: 'shen> ',
  });

  let buffer = '';
  rl.prompt();

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!buffer && (trimmed === ':quit' || trimmed === ':exit' || trimmed === '(quit)')) {
      rl.close();
      return;
    }
    if (!buffer && trimmed === '') {
      rl.prompt();
      return;
    }

    buffer = buffer ? `${buffer}\n${line}` : line;
    if (!isBalanced(buffer)) {
      rl.setPrompt('...   ');
      rl.prompt();
      return;
    }

    const expr = buffer;
    buffer = '';
    rl.setPrompt('shen> ');

    const res = evalShen(instance, expr);
    if (res.out) {
      process.stdout.write(res.out.endsWith('\n') ? res.out : `${res.out}\n`);
    }
    if (!res.ok) {
      console.error(res.err);
    }
    rl.prompt();
  });

  rl.on('close', () => {
    process.stdout.write('\n');
    process.exit(0);
  });
}

async function cmdCompose(args) {
  const dir = path.join(PROJECT_ROOT, 'build', 'shen-compose');
  const files = ['source-positions.shen', 'src/reindent.shen', 'src/compose.shen', 'src/cli.shen'];
  if (!files.every(file => fs.existsSync(path.join(dir, file)))) {
    throw new Error('Missing shen-compose sources. Run "npm run compose:fetch" first.');
  }
  const vm = await bootStage2();
  // Construct Shen forms directly so paths and arguments never become reader input.
  const list = (...items) => items.reduceRight((tail, x) => vm.exports.$make_cons(x, tail), vm.jsToWasm(null));
  const symbol = name => vm.exports.$cons_hd(vm.callExport('read-from-string', vm.jsToWasm(name)));
  const evaluate = (...items) => vm.callExport('eval', list(...items));
  try {
    evaluate(symbol('set'), symbol('*hush*'), vm.jsToWasm(true));
    for (const file of files) evaluate(symbol('load'), vm.jsToWasm(path.join(dir, file)));
    const cons = symbol('cons');
    const argv = ['shen-compose', ...args].reduceRight(
      (tail, arg) => list(cons, vm.jsToWasm(arg), tail), list());
    evaluate(symbol('set'), symbol('*argv*'), argv);
    vm.clearStdout();
    evaluate(symbol('compose.cli.main'));
  } catch (err) {
    throw new Error(vm.formatError(err));
  } finally {
    process.stdout.write(vm.getStdout().join(''));
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args[0] === '-h' || args[0] === '--help') {
    printHelp();
    process.exit(0);
  }

  const [subcmd, ...rest] = args;
  switch (subcmd) {
    case 'compose':
      await cmdCompose(rest);
      break;
    case 'eval':
      await cmdEval(rest);
      break;
    case 'run':
      await cmdRun(rest);
      break;
    case 'compile':
      cmdCompile(rest);
      break;
    case 'repl':
      await cmdRepl();
      break;
    default:
      console.error(`Error: Unknown subcommand "${subcmd}"\n`);
      printHelp();
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
