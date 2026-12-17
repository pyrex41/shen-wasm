// Verify both checked-in source compositions and their KLambda translations.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const cli = path.resolve('scripts/shen-wasm-cli.mjs');
const tsx = path.resolve('node_modules/.bin/tsx');
const write = process.argv.includes('--write');
const scratch = mkdtempSync(path.join(tmpdir(), 'shen-evaluator-'));
try {
  const outputs = {};
  const version = JSON.parse(readFileSync("shen-kernel.json", "utf8")).version;
  const profile = JSON.parse(readFileSync('bifrost-port.json', 'utf8'));
  const upstream = profile.groups.flatMap(group => {
    const dir = 'port/evaluator/generated';
    const supplied = process.env.BIFROST_COMPOSED;
    if (!supplied) {
      execFileSync(tsx, [cli, 'compose', '--source', `vendor/shen-${version}/${group.source}`,
        ...group.files.flatMap(file => ['--file', file]),
        ...group.layers.flatMap(layer => ['--layer', layer]),
        ...(group.only_changed ? ['--only-changed'] : []),
        ...(group.reindent ? ['--reindent'] : []),
        '--output', dir, ...(write ? [] : ['--check'])], { stdio: 'inherit' });
    }
    return group.files.map(file => {
      const target = path.join(dir, file);
      if (supplied) {
        const input = readFileSync(path.join(supplied, file));
        if (write) writeFileSync(target, input);
        else if (!input.equals(readFileSync(target))) throw new Error(target + ' is stale');
      }
      return target;
    });
  });
  for (const host of ['node', 'browser']) {
    const source = `port/evaluator/generated/${host}/evaluator.shen`;
    execFileSync(tsx, [cli, 'compose', '--source', 'port/evaluator/base', '--file', 'evaluator.shen', '--layer', `port/evaluator/${host}`, '--output', `port/evaluator/generated/${host}`, ...(write ? [] : ['--check'])], { stdio: 'inherit' });
    if (!readFileSync(source, "utf8").includes(`(set *release* "${version}")`)) throw new Error(`${host} kernel release pin is stale`);
    const out = path.join(scratch, `${host}.kl`);
    const forms = [...upstream, source].reduceRight((tail, file) => `(append (read-file ${JSON.stringify(file)}) ${tail})`, "[]");
    const expression = `(do (set *maximum-print-sequence-size* 1000000) (let F ${forms} O (open ${JSON.stringify(out)} out) (do (shen.write-kl (map (/. Z (shen.partial (shen.shen->kl-h Z))) F) O) true)))`;
    execFileSync(tsx, [cli, 'eval', '-e', expression], { stdio: 'inherit' });
    outputs[host] = readFileSync(out, 'utf8').replace(/\n+$/, '\n');
    if (write) writeFileSync(`port/evaluator/generated/${host}/evaluator.kl`, outputs[host]);
    else if (outputs[host] !== readFileSync(`port/evaluator/generated/${host}/evaluator.kl`, 'utf8')) throw new Error(`${host} KLambda is stale`);
  }
  const module = '// Generated from port/evaluator; see port/evaluator/README.md.\n' +
    `export const NODE_EVALUATOR_KL = ${JSON.stringify(outputs.node)};\n` +
    `export const BROWSER_EVALUATOR_KL = ${JSON.stringify(outputs.browser)};\n`;
  if (write) writeFileSync('src/data/evaluatorGenerated.ts', module);
  else if (module !== readFileSync('src/data/evaluatorGenerated.ts', 'utf8')) throw new Error('evaluatorGenerated.ts is stale');
  console.log(write ? 'Evaluator compositions regenerated.' : 'Evaluator compositions and translations match.');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
