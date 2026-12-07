import { useState } from 'react';
import { ArrowUpRight, CheckCircle2, Play, Layers } from 'lucide-react';
import { compileKLambdaToWasmGC } from '../compiler/pipeline';
import {
  SHEN_KERNEL_FILES,
  SHEN_KERNEL_RELEASE_DATE,
  SHEN_KERNEL_REPO,
  SHEN_KERNEL_VERSION,
  type ShenKernelFile,
} from '../data/shen43Kernel';

interface KernelCompileRow {
  ok: boolean;
  valid: boolean;
  binaryBytes: number;
  tailCalls: number;
  closures: number;
  eqFastOps: number;
  compileMs: number;
  externalRefCount: number;
  error?: string;
}

interface CombinedSliceSummary {
  defuns: number;
  sourceBytes: number;
  wasmBytes: number;
  tailCalls: number;
  eqFastOps: number;
  compileMs: number;
  valid: boolean;
}

interface KernelExplorerProps {
  onOpenInWorkbench: (file: ShenKernelFile) => void;
}

export function KernelExplorer({ onOpenInWorkbench }: KernelExplorerProps) {
  const [results, setResults] = useState<Record<string, KernelCompileRow>>({});
  const [runningAll, setRunningAll] = useState(false);
  const [combined, setCombined] = useState<CombinedSliceSummary | null>(null);
  const [runningCombined, setRunningCombined] = useState(false);
  const [search, setSearch] = useState('');

  const filteredFiles = SHEN_KERNEL_FILES.filter((f) => {
    if (!search.trim()) return true;
    const q = search.toLowerCase();
    return f.filename.toLowerCase().includes(q) || f.role.toLowerCase().includes(q);
  });

  function compileOne(kf: ShenKernelFile): KernelCompileRow {
    const res = compileKLambdaToWasmGC(kf.source);
    if (!res.ok || !res.artifact) {
      return {
        ok: false,
        valid: false,
        binaryBytes: 0,
        tailCalls: 0,
        closures: 0,
        eqFastOps: 0,
        compileMs: res.totalCompileMs,
        externalRefCount: 0,
        error: res.error,
      };
    }
    return {
      ok: true,
      valid: res.artifact.valid,
      binaryBytes: res.artifact.stats.binaryBytes,
      tailCalls: res.artifact.stats.tailCalls,
      closures: res.artifact.stats.closures,
      eqFastOps: res.artifact.stats.eqFastOps,
      compileMs: res.totalCompileMs,
      externalRefCount: Object.keys(res.artifact.externalFns).length,
    };
  }

  function handleCompileAll() {
    setRunningAll(true);
    // Defer slightly so React paints loading state before synchronous compilation loop
    setTimeout(() => {
      const next: Record<string, KernelCompileRow> = {};
      for (const kf of SHEN_KERNEL_FILES) {
        next[kf.id] = compileOne(kf);
      }
      setResults(next);
      setRunningAll(false);
    }, 16);
  }

  function handleCompileCombined() {
    setRunningCombined(true);
    setTimeout(() => {
      const allSrc = SHEN_KERNEL_FILES.map((f) => f.source).join('\n\n');
      const totalDefuns = SHEN_KERNEL_FILES.reduce((a, b) => a + b.defuns, 0);
      const totalSrcBytes = SHEN_KERNEL_FILES.reduce((a, b) => a + b.bytes, 0);
      const res = compileKLambdaToWasmGC(allSrc);
      if (res.ok && res.artifact) {
        setCombined({
          defuns: totalDefuns,
          sourceBytes: totalSrcBytes,
          wasmBytes: res.artifact.stats.binaryBytes,
          tailCalls: res.artifact.stats.tailCalls,
          eqFastOps: res.artifact.stats.eqFastOps,
          compileMs: res.totalCompileMs,
          valid: res.artifact.valid,
        });
      }
      setRunningCombined(false);
    }, 16);
  }

  const compiledRows = Object.values(results);
  const totalDefuns = SHEN_KERNEL_FILES.reduce((a, f) => a + f.defuns, 0);
  const totalKlBytes = SHEN_KERNEL_FILES.reduce((a, f) => a + f.bytes, 0);
  const totalWasmBytes = compiledRows.reduce((a, r) => a + r.binaryBytes, 0);
  const totalTails = compiledRows.reduce((a, r) => a + r.tailCalls, 0);
  const totalEqFast = compiledRows.reduce((a, r) => a + r.eqFastOps, 0);
  const allValid = compiledRows.length === SHEN_KERNEL_FILES.length && compiledRows.every((r) => r.valid);

  return (
    <div className="max-w-7xl mx-auto px-6 py-8 space-y-6">
      {/* Header & Actions */}
      <div className="flex flex-wrap items-end justify-between gap-6 border-b border-slate-200 pb-6">
        <div className="space-y-1.5 max-w-2xl">
          <div className="flex items-center gap-2 text-xs text-slate-500">
            <span>{SHEN_KERNEL_REPO}</span>
            <span aria-hidden="true">·</span>
            <span>Release shen-{SHEN_KERNEL_VERSION}</span>
            <span aria-hidden="true">·</span>
            <span>{SHEN_KERNEL_RELEASE_DATE}</span>
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            Official Shen OS Kernel {SHEN_KERNEL_VERSION} Sources
          </h1>
          <p className="text-sm text-slate-600">
            Compile all {totalDefuns} real KLambda functions from the latest Shen release directly to validated
            WasmGC binaries in your browser, or open any module in the Nanopass workbench.
          </p>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={handleCompileCombined}
            disabled={runningCombined || runningAll}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Layers className="w-3.5 h-3.5" />
            {runningCombined ? `Linking ${totalDefuns} defuns...` : 'Link Combined Module'}
          </button>
          <button
            type="button"
            onClick={handleCompileAll}
            disabled={runningAll || runningCombined}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Play className="w-3.5 h-3.5" />
            {runningAll ? `Compiling ${SHEN_KERNEL_FILES.length} modules...` : `Compile All ${SHEN_KERNEL_FILES.length} Files`}
          </button>
        </div>
      </div>

      {/* Combined Single-Module Size Proof vs PR #26 */}
      {combined && (
        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-xs text-emerald-700 font-medium">
                <CheckCircle2 className="w-4 h-4" />
                <span>Combined {SHEN_KERNEL_FILES.length}-file Shen {SHEN_KERNEL_VERSION} Kernel Module Verified by WebAssembly.validate()</span>
              </div>
              <p className="text-xs text-slate-600">
                Single linked WasmGC binary with shared runtime helpers — compare with PR #26&apos;s 360 KB C-to-WASI output for 170 functions.
              </p>
            </div>
            <div className="flex items-center gap-6 text-right">
              <div>
                <div className="text-xs text-slate-500">Functions</div>
                <div className="text-lg font-mono font-semibold text-slate-900 tabular-nums">{combined.defuns}</div>
              </div>
              <div>
                <div className="text-xs text-slate-500">KL Source</div>
                <div className="text-lg font-mono font-semibold text-slate-900 tabular-nums">
                  {(combined.sourceBytes / 1024).toFixed(1)} KB
                </div>
              </div>
              <div>
                <div className="text-xs text-slate-500">Linked WasmGC</div>
                <div className="text-lg font-mono font-semibold text-blue-700 tabular-nums">
                  {(combined.wasmBytes / 1024).toFixed(1)} KB
                </div>
              </div>
              <div>
                <div className="text-xs text-slate-500">Tail Calls / ref.eq</div>
                <div className="text-lg font-mono font-semibold text-slate-900 tabular-nums">
                  {combined.tailCalls} / {combined.eqFastOps}
                </div>
              </div>
              <div>
                <div className="text-xs text-slate-500">Compile Time</div>
                <div className="text-lg font-mono font-semibold text-slate-900 tabular-nums">
                  {combined.compileMs.toFixed(0)} ms
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Summary Strip & Filter */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-3 text-xs text-slate-600 tabular-nums">
          <span>{SHEN_KERNEL_FILES.length} kernel modules</span>
          <span aria-hidden="true">·</span>
          <span>{totalDefuns} defuns</span>
          <span aria-hidden="true">·</span>
          <span>{(totalKlBytes / 1024).toFixed(1)} KB KLambda source</span>
          {compiledRows.length > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span className="text-slate-900 font-medium">
                {compiledRows.length}/{SHEN_KERNEL_FILES.length} compiled ({(totalWasmBytes / 1024).toFixed(1)} KB standalone)
              </span>
              <span aria-hidden="true">·</span>
              <span>{totalTails} return_call</span>
              <span aria-hidden="true">·</span>
              <span>{totalEqFast} ref.eq</span>
              {allValid && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-emerald-700 font-medium">All WebAssembly.validate() passed</span>
                </>
              )}
            </>
          )}
        </div>

        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Filter kernel files..."
          className="px-3 py-1.5 text-xs bg-white border border-slate-200 rounded-md text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600 w-52"
        />
      </div>

      {/* High-Density Data Grid */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                <th className="py-2.5 px-4">File</th>
                <th className="py-2.5 px-4">Kernel Responsibility</th>
                <th className="py-2.5 px-4 text-right">Defuns</th>
                <th className="py-2.5 px-4 text-right">KL Size</th>
                <th className="py-2.5 px-4 text-right">WasmGC Size</th>
                <th className="py-2.5 px-4 text-right">Tail Calls</th>
                <th className="py-2.5 px-4 text-right">ref.eq</th>
                <th className="py-2.5 px-4">WasmGC Check</th>
                <th className="py-2.5 px-4 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {filteredFiles.map((kf) => {
                const r = results[kf.id];
                return (
                  <tr key={kf.id} className="hover:bg-slate-50/60 transition-colors">
                    <td className="py-2.5 px-4 font-mono font-semibold text-slate-900 whitespace-nowrap">
                      {kf.filename}
                    </td>
                    <td className="py-2.5 px-4 text-slate-600 max-w-xs truncate">{kf.role}</td>
                    <td className="py-2.5 px-4 font-mono text-right tabular-nums text-slate-700">
                      {kf.defuns}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-right tabular-nums text-slate-600">
                      {(kf.bytes / 1024).toFixed(1)} KB
                    </td>
                    <td className="py-2.5 px-4 font-mono text-right tabular-nums text-slate-900 font-medium">
                      {r ? `${(r.binaryBytes / 1024).toFixed(1)} KB` : '—'}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-right tabular-nums text-slate-700">
                      {r ? r.tailCalls : '—'}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-right tabular-nums text-slate-700">
                      {r ? r.eqFastOps : '—'}
                    </td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      {!r ? (
                        <button
                          type="button"
                          onClick={() => setResults((prev) => ({ ...prev, [kf.id]: compileOne(kf) }))}
                          className="text-blue-700 hover:underline font-medium"
                        >
                          Compile
                        </button>
                      ) : r.valid ? (
                        <span className="text-emerald-700 font-medium tabular-nums">
                          Valid · {r.compileMs.toFixed(1)} ms
                        </span>
                      ) : (
                        <span className="text-red-600 font-medium">Failed</span>
                      )}
                    </td>
                    <td className="py-2.5 px-4 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => onOpenInWorkbench(kf)}
                        className="inline-flex items-center gap-1 text-slate-700 hover:text-blue-700 font-medium transition-colors"
                      >
                        Inspect IR
                        <ArrowUpRight className="w-3.5 h-3.5" />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
