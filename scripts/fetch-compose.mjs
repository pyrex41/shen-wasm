// Reuse the installed kernel reader and fetch compose only on demand.
import { createHash } from 'node:crypto';
import { mkdir, writeFile, readFile, copyFile } from 'node:fs/promises';

const pin = JSON.parse(await readFile(new URL('../shen-kernel.json', import.meta.url), 'utf8'));
const compose = 'tizoc/shen-compose/7299e94082d873f31de7e4ff901abd37a18f62ef';
const files = {
  'src/reindent.shen': 'a858a34ed47f88adf9365850b75551e90acb32277b556ae7ba5a5e0423bda56a',
  'src/compose.shen': '471205bbac3cf92679273012eef05b8657bdcb942486e47704b7db98eb4f28a9',
  'src/cli.shen': 'c7ec4782d2fb0de6a3a854b795aebd63d798fad4278dda0e261a11a863d38eca',
  'tests/cli.py': '28b612e700822794528a1b979259b4630d7f08191199d3b10f40a4bc258bbf1c',
  'tests/test-composition.shen': 'b37b35987f832549debc00220c30afbf5e7cb9c12809029793aa8b6458110c6b',
};
const dir = new URL('../build/shen-compose/', import.meta.url);
await mkdir(dir, { recursive: true });
await copyFile(
  new URL(`../vendor/shen-${pin.version}/extensions/source-positions.shen`, import.meta.url),
  new URL('source-positions.shen', dir)
);
await Promise.all(Object.entries(files).map(async ([file, expected]) => {
  const url = `https://raw.githubusercontent.com/${compose}/${file}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash('sha256').update(bytes).digest('hex') !== expected) {
    throw new Error(`SHA-256 mismatch for ${file}`);
  }
  const dest = new URL(file, dir);
  await mkdir(new URL('.', dest), { recursive: true });
  await writeFile(dest, bytes);
  console.log('Verified', file);
}));
