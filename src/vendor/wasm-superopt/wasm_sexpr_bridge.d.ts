/* tslint:disable */
/* eslint-disable */

export class OptimizeResult {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    readonly branches_folded: number;
    readonly bytes_after: number;
    readonly bytes_before: number;
    readonly functions: number;
    readonly functions_changed: number;
    readonly loops_collapsed: number;
    readonly module_bytes_after: number;
    readonly module_bytes_before: number;
    readonly rules_count: number;
    readonly wasm: Uint8Array;
    readonly windows: number;
    readonly windows_rejected: number;
    readonly windows_rewritten: number;
}

export function default_rules_count(): number;

export function optimize_wasm_bytes(bytes: Uint8Array | number[]): OptimizeResult;

export function optimize_wasm_with_rules(bytes: Uint8Array | number[], extra_rules: string): OptimizeResult;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_optimizeresult_free: (a: number, b: number) => void;
    readonly default_rules_count: () => number;
    readonly optimize_wasm_bytes: (a: number, b: number) => [number, number, number];
    readonly optimize_wasm_with_rules: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly optimizeresult_branches_folded: (a: number) => number;
    readonly optimizeresult_bytes_after: (a: number) => number;
    readonly optimizeresult_bytes_before: (a: number) => number;
    readonly optimizeresult_functions: (a: number) => number;
    readonly optimizeresult_functions_changed: (a: number) => number;
    readonly optimizeresult_loops_collapsed: (a: number) => number;
    readonly optimizeresult_module_bytes_after: (a: number) => number;
    readonly optimizeresult_module_bytes_before: (a: number) => number;
    readonly optimizeresult_rules_count: (a: number) => number;
    readonly optimizeresult_wasm: (a: number) => [number, number];
    readonly optimizeresult_windows: (a: number) => number;
    readonly optimizeresult_windows_rejected: (a: number) => number;
    readonly optimizeresult_windows_rewritten: (a: number) => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
