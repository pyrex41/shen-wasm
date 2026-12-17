// Read-only regression for the Yggdrasil source layer that exposed a leaked
// Wasm unwind marker. Both listing and checking the output must succeed.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
const root = path.resolve(process.env.YGGDRASIL_ROOT || '../yggdrasil');
const fixtures = {
  'yggdrasil.shen': '5f23fb42a62bc6b7443187f1b3e9c90211ac9f36d3d7581247903017d000a6df',
  'compose.shen': 'ea17b6efd32d9715a5fd2aaa0f53387e1fb45c8794682ed8e2082a76925447f9',
  'compose/layers/source/manifest.shen': '0283f95758eeaebcbdeca6ec63dc12895e7a598ec8a9e52e25587b9efad0de55',
  'compose/layers/source/bundle.shen': 'c3cf2534691ac0efb15467ed6ddf8dbfb4a101f087a8cdb12c95f6c4c6fac2e5',
};
for (const [file, expected] of Object.entries(fixtures)) {
  const actual = createHash('sha256').update(readFileSync(path.join(root, file))).digest('hex');
  if (actual !== expected) throw new Error(`Fixture checksum mismatch: ${file}`);
}
const run = (...args) => execFileSync(path.resolve('node_modules/.bin/tsx'), [
  path.resolve('scripts/shen-wasm-cli.mjs'), 'compose', '--config', 'compose.shen', ...args,
], { cwd: root, encoding: 'utf8', timeout: 120000 });
const edits = run('--list').trim().split(/\r?\n/);
assert.equal(edits.length, 3);
for (const [i, name] of ['ygg.source-body', 'ygg.source-file', 'yggdrasil.source'].entries()) {
  assert.ok(edits[i].endsWith(`[insert-before ${name} ygg.strip-loads]`), edits[i]);
}
assert.equal(run('--only-changed', '--check').trim(), 'check: 1 files');
console.log('Yggdrasil source edits and checked-in output match.');
