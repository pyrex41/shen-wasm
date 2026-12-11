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
  deepCalls: boolean;
  onChangeDeepCalls: (next: boolean) => void;
  treeShake: boolean;
  onChangeTreeShake: (next: boolean) => void;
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
  deepCalls,
  onChangeDeepCalls,
  treeShake,
  onChangeTreeShake,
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

          <button
            type="button"
            onClick={() => onChangeDeepCalls(!deepCalls)}
            title="Enable Fuel + $UNWIND lazy GC continuation spilling for unbounded non-tail recursion"
            className={`px-2.5 py-1.5 text-xs font-medium rounded-md border transition-colors whitespace-nowrap shrink-0 ${
              deepCalls
                ? 'bg-blue-50 border-blue-300 text-blue-800'
                : 'bg-white border-slate-300 text-slate-600 hover:text-slate-900 hover:bg-slate-50'
            }`}
          >
            Deep Calls: {deepCalls ? 'ON' : 'OFF'}
          </button>

          <button
            type="button"
            onClick={() => onChangeTreeShake(!treeShake)}
            title="Yggdrasil dead-function tree shaking on L0 KLambda AST"
            className={`px-2.5 py-1.5 text-xs font-medium rounded-md border transition-colors whitespace-nowrap shrink-0 ${
              treeShake
                ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                : 'bg-white border-slate-300 text-slate-600 hover:text-slate-900 hover:bg-slate-50'
            }`}
          >
            Yggdrasil Shake: {treeShake ? 'ON' : 'OFF'}
            {compilation?.treeShakeStats && compilation.treeShakeStats.removedDefuns > 0
              ? ` (-${compilation.treeShakeStats.removedDefuns})`
              : ''}
          </button>

          {compilation && (
            <div className="hidden xl:flex items-center gap-2 text-xs text-slate-500 tabular-nums pl-1">
              {compilation.ok && artifact ? (
                <>
                  <span className="text-emerald-700 font-medium">WasmGC Valid</span>
                  <span aria-hidden="true">·</span>
                  <span>{artifact.stats.binaryBytes.toLocaleString()} B</span>
                  <span aria-hidden="true">·</span>
                  <span>{artifact.stats.tailCalls} tail calls</span>
                  {artifact.stats.unwindPoints > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-blue-700 font-medium">{artifact.stats.unwindPoints} unwind</span>
                    </>
                  )}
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
