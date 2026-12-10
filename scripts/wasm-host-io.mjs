/**
 * Node.js Host File-Stream I/O Adapter & Standalone .wasm Instantiator
 *
 * Reads the embedded "shen-wasm-meta" Wasm Custom Section directly from any
 * .wasm binary emitted by our self-hosted Shen compiler, instantiates it via
 * runtime.ts with real buffered Node fs file streams, and boots Shen 43.7.
 */

import fs from 'node:fs';
import path from 'node:path';
import { instantiateWasmGC } from '../src/compiler/wasmgc/runtime.ts';

export function createNodeHostIo(baseDir = process.cwd()) {
  return {
    open(filePath, mode) {
      const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(baseDir, filePath);
      if (mode === 'in') {
        const data = fs.readFileSync(resolved);
        return { mode: 'in', data, pos: 0 };
      }
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      return { mode: 'out', path: resolved, chunks: [], buf: Buffer.allocUnsafe(65536), len: 0 };
    },
    readByte(handle) {
      if (handle.mode !== 'in') throw new Error('Cannot read-byte from an output stream');
      if (handle.pos >= handle.data.length) return -1;
      return handle.data[handle.pos++];
    },
    writeByte(handle, byte) {
      if (handle.mode !== 'out') throw new Error('Cannot write-byte to an input stream');
      if (handle.len >= handle.buf.length) {
        handle.chunks.push(Buffer.from(handle.buf.subarray(0, handle.len)));
        handle.len = 0;
      }
      handle.buf[handle.len++] = byte & 0xff;
    },
    writeString(handle, text) {
      if (handle.mode !== 'out') throw new Error('Cannot write-string to an input stream');
      if (handle.len > 0) {
        handle.chunks.push(Buffer.from(handle.buf.subarray(0, handle.len)));
        handle.len = 0;
      }
      handle.chunks.push(Buffer.from(text, 'utf8'));
    },
    close(handle) {
      if (handle.mode === 'out') {
        if (handle.len > 0) {
          handle.chunks.push(Buffer.from(handle.buf.subarray(0, handle.len)));
          handle.len = 0;
        }
        fs.writeFileSync(handle.path, Buffer.concat(handle.chunks));
      }
    },
  };
}

export function loadWasmMeta(wasmBytes) {
  const mod = new WebAssembly.Module(wasmBytes);
  const secs = WebAssembly.Module.customSections(mod, 'shen-wasm-meta');
  if (secs.length === 0) {
    throw new Error('Wasm binary is missing the "shen-wasm-meta" custom section');
  }
  const jsonText = new TextDecoder('utf-8').decode(new Uint8Array(secs[0]));
  return JSON.parse(jsonText);
}

export async function instantiateStandaloneWasm(wasmPath, baseDir = process.cwd()) {
  const bytes = new Uint8Array(fs.readFileSync(wasmPath));
  if (!WebAssembly.validate(bytes)) {
    throw new Error(`WebAssembly.validate() failed for ${wasmPath}`);
  }
  const meta = loadWasmMeta(bytes);
  const artifact = {
    binary: bytes,
    wat: '',
    valid: true,
    symbols: meta.symbols ?? [],
    strings: meta.strings ?? [],
    externalFns: meta.externalFns ?? {},
    deepCalls: Boolean(meta.deepCalls),
    redefinable: Boolean(meta.redefinable),
    redefinableFnNames: meta.redefinableFnNames ?? [],
    stats: {
      binaryBytes: bytes.length,
      typeCount: 0,
      importCount: 0,
      fnCount: 0,
      exportCount: 0,
      tailCalls: 0,
      closures: 0,
      eqFastOps: 0,
      tryTables: 0,
      i32Workers: 0,
      unwindPoints: 0,
      redefinableFns: (meta.redefinableFnNames ?? []).length,
    },
  };
  const instance = await instantiateWasmGC(artifact, { hostIo: createNodeHostIo(baseDir) });
  return { instance, meta, bytes };
}

export function bootShenImage(instance) {
  instance.clearStdout();
  instance.callExport('shen-wasm.boot-globals');
  instance.callExport('shen.initialise');
  instance.callExport(
    'shen-wasm.eval-input',
    instance.jsToWasm('(shen.execute-store-arity shen-wasm.str-scan 3)')
  );
  instance.clearStdout();
}

export function makeWasmStringList(instance, strings) {
  let list = instance.exports.$get_nil();
  for (let i = strings.length - 1; i >= 0; i--) {
    list = instance.exports.$make_cons(instance.jsToWasm(strings[i]), list);
  }
  return list;
}
