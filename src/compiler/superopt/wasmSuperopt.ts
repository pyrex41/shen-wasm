import initBridge, {
  default_rules_count,
  optimize_wasm_bytes,
} from '../../vendor/wasm-superopt/wasm_sexpr_bridge.js';
import bridgeWasmUrl from '../../vendor/wasm-superopt/wasm_sexpr_bridge_bg.wasm?url';

let initPromise: Promise<void> | null = null;

async function ensureBridgeInitialized(): Promise<void> {
  if (!initPromise) {
    initPromise = initBridge({ module_or_path: bridgeWasmUrl }).then(() => undefined);
  }
  await initPromise;
}

export interface BrowserWasmSuperoptResult {
  wasm: Uint8Array;
  rulesCount: number;
  functions: number;
  functionsChanged: number;
  windows: number;
  windowsRewritten: number;
  windowsRejected: number;
  loopsCollapsed: number;
  branchesFolded: number;
  bytesBefore: number;
  bytesAfter: number;
  moduleBytesBefore: number;
  moduleBytesAfter: number;
  elapsedMs: number;
}

export async function runInBrowserWasmSuperopt(
  wasmBytes: Uint8Array,
): Promise<BrowserWasmSuperoptResult> {
  await ensureBridgeInitialized();
  const t0 = performance.now();
  const res = optimize_wasm_bytes(wasmBytes);
  const elapsedMs = performance.now() - t0;
  try {
    return {
      wasm: new Uint8Array(res.wasm),
      rulesCount: res.rules_count,
      functions: res.functions,
      functionsChanged: res.functions_changed,
      windows: res.windows,
      windowsRewritten: res.windows_rewritten,
      windowsRejected: res.windows_rejected,
      loopsCollapsed: res.loops_collapsed,
      branchesFolded: res.branches_folded,
      bytesBefore: res.bytes_before,
      bytesAfter: res.bytes_after,
      moduleBytesBefore: res.module_bytes_before,
      moduleBytesAfter: res.module_bytes_after,
      elapsedMs,
    };
  } finally {
    res.free();
  }
}

export async function getBrowserSuperoptRulesCount(): Promise<number> {
  await ensureBridgeInitialized();
  return default_rules_count();
}
