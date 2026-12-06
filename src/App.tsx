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
