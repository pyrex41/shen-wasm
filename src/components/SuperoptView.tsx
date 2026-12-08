import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Copy,
  Download,
  KeyRound,
  Play,
  ShieldCheck,
  Upload,
  XCircle,
} from 'lucide-react';
import { compileKLambdaToWasmGC } from '../compiler/pipeline';
import {
  type ByokConfig,
  type ByokProvider,
  isByokActive,
  loadByokConfig,
  saveByokConfig,
} from '../compiler/superopt/byok';
import {
  type CegisAttemptRecord,
  runCegisSuperopt,
  runManualWasmVerifyAndBenchmark,
  runRosetteSmtSuperopt,
  type SmtVerificationResult,
  SUPEROPT_PRESETS,
  type SuperoptSessionResult,
} from '../compiler/superopt/cegis';
import { extractSuperoptTargets } from '../compiler/superopt/wasmAsm';
import {
  type BrowserWasmSuperoptResult,
  runInBrowserWasmSuperopt,
} from '../compiler/superopt/wasmSuperopt';
import {
  scanModuleForPatterns,
} from '../compiler/superopt/patternSynthesizer';

interface SuperoptViewProps {
  workbenchSource: string;
  workbenchLabel: string;
  onUploadProgram: (filename: string, code: string) => void;
}

type OptimizerMode = 'wasm' | 'ai' | 'manual' | 'rosette';

type ModelMode =
  | '__default__'
  | 'gemini-4-hydrogen'
  | 'gemini-3.1-flash-lite'
  | '__custom__';

function formatProofBadge(smt?: SmtVerificationResult): { label: string; isTotal: boolean; isBounded: boolean } {
  if (smt?.verified && smt.proofKind === 'total') {
    return {
      label: `Z3 SMT Proved (Total over ${smt.domain ?? '[-2^30, 2^30 - 1]'})`,
      isTotal: true,
      isBounded: false,
    };
  }
  if (smt?.verified && smt.proofKind === 'bounded') {
    const range =
      typeof smt.boundLo === 'number' && typeof smt.boundHi === 'number'
        ? `[${smt.boundLo}, ${smt.boundHi}]`
        : smt.domain ?? 'bounded domain';
    return {
      label: `Z3 SMT Verified (Bounded ${range})`,
      isTotal: false,
      isBounded: true,
    };
  }
  return {
    label: 'Differential + Small-Step Checked',
    isTotal: false,
    isBounded: false,
  };
}

function extractEditableBodyFromWat(originalWat: string): string {
  const lines = originalWat.split('\n');
  // Strip outer (func ...) header and closing )
  return lines
    .slice(1, lines[lines.length - 1]?.trim() === ')' ? -1 : undefined)
    .map((l) => l.replace(/^  /, ''))
    .join('\n');
}

export function SuperoptView({ workbenchSource, workbenchLabel, onUploadProgram }: SuperoptViewProps) {
  const [selectedPresetId, setSelectedPresetId] = useState<string>(SUPEROPT_PRESETS[0].id);
  const [selectedTargetFn, setSelectedTargetFn] = useState<string>('');
  const [optimizerMode, setOptimizerMode] = useState<OptimizerMode>('wasm');
  const [modelMode, setModelMode] = useState<ModelMode>('__default__');
  const [useManualZ3, setUseManualZ3] = useState<boolean>(false);
  const [customModelId, setCustomModelId] = useState<string>('');
  const [serverDefaultModel, setServerDefaultModel] = useState<string>('gemini-4-hydrogen');
  const [hasServerKey, setHasServerKey] = useState<boolean>(false);
  const [hasRosette, setHasRosette] = useState<boolean>(false);
  const [byokConfig, setByokConfig] = useState<ByokConfig>(() => loadByokConfig());
  const [showByokPanel, setShowByokPanel] = useState<boolean>(false);
  const [manualWasmBody, setManualWasmBody] = useState<string>('');
  const [isRunning, setIsRunning] = useState(false);
  const [progressText, setProgressText] = useState<string>('');
  const [liveAttempts, setLiveAttempts] = useState<CegisAttemptRecord[]>([]);
  const [session, setSession] = useState<SuperoptSessionResult | null>(null);
  const [wasmSuperoptResult, setWasmSuperoptResult] = useState<BrowserWasmSuperoptResult | null>(null);
  const [fatalError, setFatalError] = useState<string | null>(null);
  const [rightTab, setRightTab] = useState<'cegis' | 'proof'>('cegis');
  const [showSource, setShowSource] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const proxyBase = (
    (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_SUPEROPT_PROXY_URL ?? ''
  )
    .trim()
    .replace(/\/+$/, '');

  useEffect(() => {
    let active = true;
    fetch(`${proxyBase}/api/health`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { model?: string; hasRosette?: boolean; hasGeminiKey?: boolean } | null) => {
        if (!active || !data) return;
        if (data.model) setServerDefaultModel(data.model);
        if (typeof data.hasRosette === 'boolean') setHasRosette(data.hasRosette);
        if (typeof data.hasGeminiKey === 'boolean') setHasServerKey(data.hasGeminiKey);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [proxyBase]);

  function updateByok(patch: Partial<ByokConfig>) {
    setByokConfig((prev) => {
      const next = { ...prev, ...patch };
      saveByokConfig(next);
      return next;
    });
  }

  async function handleFileUpload(file: File | null | undefined) {
    if (!file) return;
    if (file.size > 512 * 1024) {
      setFatalError(`File "${file.name}" exceeds the 512 KB superoptimizer source limit.`);
      return;
    }
    try {
      const text = await file.text();
      if (!text.trim()) {
        setFatalError(`File "${file.name}" is empty.`);
        return;
      }
      onUploadProgram(file.name, text);
      setSelectedPresetId('__workbench__');
      setSelectedTargetFn('');
      setSession(null);
      setLiveAttempts([]);
      setFatalError(null);
      setProgressText('');
    } catch (e) {
      setFatalError(e instanceof Error ? e.message : 'Failed to read uploaded file.');
    }
  }

  const activeProgram = useMemo(() => {
    if (selectedPresetId === '__workbench__') {
      return {
        title: `Workbench — ${workbenchLabel}`,
        description: 'Current KLambda source loaded in the Compiler Workbench.',
        source: workbenchSource,
      };
    }
    const found = SUPEROPT_PRESETS.find((p) => p.id === selectedPresetId) ?? SUPEROPT_PRESETS[0];
    return {
      title: found.title,
      description: found.description,
      source: found.source,
    };
  }, [selectedPresetId, workbenchSource, workbenchLabel]);

  const compiledBaseline = useMemo(() => {
    const res = compileKLambdaToWasmGC(activeProgram.source, { optLevel: 'O2' });
    const targets = res.ok && res.l7Module ? extractSuperoptTargets(res.l7Module) : [];
    return { res, targets };
  }, [activeProgram.source]);

  const activeTarget = useMemo(() => {
    if (compiledBaseline.targets.length === 0) return null;
    return (
      compiledBaseline.targets.find((t) => t.name === selectedTargetFn) ??
      compiledBaseline.targets[0]
    );
  }, [compiledBaseline.targets, selectedTargetFn]);

  // Seed manual Wasm editor whenever the selected target changes
  useEffect(() => {
    if (activeTarget) {
      setManualWasmBody(extractEditableBodyFromWat(activeTarget.originalWat));
    }
  }, [activeTarget]);

  const effectiveModel = useMemo(() => {
    if (optimizerMode !== 'ai') return undefined;
    if (modelMode === '__default__') return undefined;
    if (modelMode === '__custom__') return customModelId.trim() || undefined;
    return modelMode;
  }, [optimizerMode, modelMode, customModelId]);

  const isWasmSuperoptMode = optimizerMode === 'wasm';
  const isSkipAi = optimizerMode === 'manual';
  const isZ3WasmMode = optimizerMode === 'manual' && useManualZ3;
  const isRosetteMode = optimizerMode === 'rosette';

  function handleSelectProgram(id: string) {
    setSelectedPresetId(id);
    setSelectedTargetFn('');
    setSession(null);
    setLiveAttempts([]);
    setFatalError(null);
    setProgressText('');
  }

  async function handleRunSuperopt() {
    if (!activeTarget) return;
    setIsRunning(true);
    setSession(null);
    setWasmSuperoptResult(null);
    setLiveAttempts([]);
    setFatalError(null);

    if (isWasmSuperoptMode) {
      setProgressText('Auto-scanning whole module for algorithmic patterns & 134 Z3-certified rules...');
      try {
        const hits = scanModuleForPatterns(compiledBaseline.targets);
        let binaryToOptimize = compiledBaseline.res.artifact?.binary;

        if (hits.length > 0) {
          const { target: hitTarget, proposal } = hits[0];
          setSelectedTargetFn(hitTarget.name);
          setProgressText(`Matched ${hitTarget.watName}: ${proposal.strategy} — verifying & benchmarking...`);
          const localDecls = proposal.extraLocals
            .map((l) => `(local ${l.name} ${l.type})`)
            .join('\n');
          const manualBody = [localDecls, ...proposal.instructions].filter(Boolean).join('\n');
          const result = await runManualWasmVerifyAndBenchmark({
            klambdaSource: activeProgram.source,
            targetFnName: hitTarget.name,
            rawBodyText: manualBody,
            useBrowserZ3: false,
            onProgress: (status, attemptsSoFar) => {
              setProgressText(status);
              setLiveAttempts(attemptsSoFar);
            },
          });
          setSession(result);
          setLiveAttempts(result.attempts);
          if (result.winningArtifact?.binary) {
            binaryToOptimize = result.winningArtifact.binary;
          }
          if (!result.ok && result.error) setFatalError(result.error);
        }

        if (binaryToOptimize) {
          const res = await runInBrowserWasmSuperopt(binaryToOptimize);
          setWasmSuperoptResult(res);
        }
      } catch (e) {
        setFatalError(e instanceof Error ? e.message : String(e));
      } finally {
        setIsRunning(false);
        setProgressText('');
      }
      return;
    }

    if (isRosetteMode) {
      setProgressText('Synthesizing equivalent Wasm via Rosette + Z3 SMT...');
      try {
        const result = await runRosetteSmtSuperopt({
          klambdaSource: activeProgram.source,
          targetFnName: activeTarget.name,
          sketch: 'auto',
          onProgress: (status, attemptsSoFar) => {
            setProgressText(status);
            setLiveAttempts(attemptsSoFar);
          },
        });
        setSession(result);
        setLiveAttempts(result.attempts);
        if (!result.ok && result.error) setFatalError(result.error);
      } catch (e) {
        setFatalError(e instanceof Error ? e.message : String(e));
      } finally {
        setIsRunning(false);
        setProgressText('');
      }
      return;
    }

    if (isSkipAi) {
      const runZ3Browser = !hasRosette && isZ3WasmMode;
      setProgressText(
        hasRosette
          ? 'Assembling manual Wasm & running small-step + Z3 SMT + differential verifier...'
          : runZ3Browser
            ? 'Assembling manual Wasm & running Z3 Wasm (Browser SMT) + differential verifier...'
            : 'Assembling manual Wasm & running 3-layer verifier...'
      );
      try {
        const result = await runManualWasmVerifyAndBenchmark({
          klambdaSource: activeProgram.source,
          targetFnName: activeTarget.name,
          rawBodyText: manualWasmBody,
          useRosetteSmt: hasRosette,
          useBrowserZ3: runZ3Browser,
        });
        setSession(result);
        setLiveAttempts(result.attempts);
      } catch (e) {
        setFatalError(e instanceof Error ? e.message : String(e));
      } finally {
        setIsRunning(false);
        setProgressText('');
      }
      return;
    }

    setProgressText('Initializing CEGIS loop...');

    try {
      const result = await runCegisSuperopt({
        programName: activeProgram.title,
        klambdaSource: activeProgram.source,
        targetFnName: activeTarget.name,
        model: effectiveModel,
        maxAttempts: 3,
        apiBaseUrl: proxyBase,
        useRosetteSmt: hasRosette,
        useBrowserZ3: false,
        byok: byokConfig,
        onProgress: (status, attemptsSoFar) => {
          setProgressText(status);
          setLiveAttempts(attemptsSoFar);
        },
      });
      setSession(result);
      setLiveAttempts(result.attempts);
      if (!result.ok && result.error) {
        setFatalError(result.error);
      }
    } catch (e) {
      setFatalError(e instanceof Error ? e.message : String(e));
    } finally {
      setIsRunning(false);
      setProgressText('');
    }
  }

  function handleCopy(key: string, text: string) {
    navigator.clipboard?.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1400);
  }

  function handleDownloadWasm() {
    const art = session?.winningArtifact;
    if (!art || !activeTarget) return;
    const copy = new Uint8Array(art.binary.length);
    copy.set(art.binary);
    const blob = new Blob([copy.buffer], { type: 'application/wasm' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activeTarget.name.replace(/[^a-z0-9]+/gi, '-')}-superopt.wasm`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const attemptsToShow = session ? session.attempts : liveAttempts;
  const activeAttempt =
    session?.winningAttempt ??
    (attemptsToShow.length > 0 ? attemptsToShow[attemptsToShow.length - 1] : null);

  return (
    <div className="max-w-[1440px] mx-auto px-6 py-6 space-y-5">
      {/* Header & Controls */}
      <div className="flex flex-wrap items-end justify-between gap-6 border-b border-slate-200 pb-5">
        <div className="space-y-1.5 max-w-2xl">
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
            <span className="font-semibold uppercase tracking-wide text-amber-700">Experimental</span>
            <span aria-hidden="true">·</span>
            <span>Direct WebAssembly 3.0 superoptimization</span>
            <span aria-hidden="true">·</span>
            <span>CEGIS repair loop (up to 3 rounds)</span>
            <span aria-hidden="true">·</span>
            <span>Small-step semantics + Z3 SMT + differential oracle</span>
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            Wasm Superoptimizer &amp; Equivalence Verifier
          </h1>
          <p className="text-sm text-slate-600">
            Experimental post-<code className="font-mono">O2</code> optimizer for standalone unboxed{' '}
            <code className="font-mono">i32</code>-worker functions. Gates every candidate through{' '}
            <code className="font-mono">WebAssembly.validate()</code>, a fuel-bounded small-step Wasm interpreter,
            optional Z3 SMT verification, and native differential + 31-bit overflow testing before benchmarking live
            speedups.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          {optimizerMode === 'ai' && (
            <button
              type="button"
              onClick={() => setShowByokPanel((v) => !v)}
              className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 ${
                isByokActive(byokConfig)
                  ? 'text-emerald-800 bg-emerald-50 border-emerald-200 hover:bg-emerald-100'
                  : 'text-slate-700 bg-white border-slate-200 hover:bg-slate-50'
              }`}
            >
              <KeyRound className="w-3.5 h-3.5" />
              {isByokActive(byokConfig) ? `BYOK (${byokConfig.provider})` : 'AI Compute (BYOK)'}
            </button>
          )}
          {session?.winningArtifact && (
            <button
              type="button"
              onClick={handleDownloadWasm}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              Export .wasm
            </button>
          )}
          <button
            type="button"
            onClick={handleRunSuperopt}
            disabled={isRunning || !activeTarget || (isRosetteMode && !hasRosette)}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Play className="w-3.5 h-3.5" />
            {isRunning
              ? isWasmSuperoptMode
                ? 'Running Wasm Superopt...'
                : isRosetteMode
                  ? 'Running Rosette + Z3...'
                  : isSkipAi
                    ? 'Verifying Wasm...'
                    : 'Running CEGIS Loop...'
              : isWasmSuperoptMode
                ? 'Run Wasm Superopt (In-Browser)'
                : isRosetteMode
                  ? 'Synthesize with Rosette + Z3'
                  : isSkipAi
                    ? 'Verify & Benchmark Manual Wasm'
                    : 'Run Verified Superopt'}
          </button>
        </div>
      </div>

      {/* Collapsible BYOK / AI Compute Settings */}
      {showByokPanel && (
        <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="font-semibold text-slate-900">Bring Your Own AI Compute (Stored Locally in Browser)</div>
              <div className="text-slate-600">
                Calls your chosen provider directly from the browser — keys never touch any third-party server.
                {hasServerKey
                  ? ' A server/free-tier proxy is also available when set to None.'
                  : ' No server proxy is configured on this deployment; use BYOK or "Skip AI (Manual Wasm)".'}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowByokPanel(false)}
              className="px-2.5 py-1 text-slate-600 hover:text-slate-900 bg-white border border-slate-200 rounded-md"
            >
              Done
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <label className="space-y-1">
              <span className="block font-medium text-slate-700">Provider</span>
              <select
                value={byokConfig.provider}
                onChange={(e) => updateByok({ provider: e.target.value as ByokProvider })}
                className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-md text-slate-900"
              >
                <option value="none">{hasServerKey ? 'None (Use Server / Free Proxy)' : 'None (Manual Wasm Only)'}</option>
                <option value="gemini">Google Gemini API (AI Studio)</option>
                <option value="openai-compat">OpenAI-Compatible / OpenRouter / Ollama</option>
              </select>
            </label>

            {byokConfig.provider !== 'none' && (
              <>
                <label className="space-y-1">
                  <span className="block font-medium text-slate-700">
                    API Key {byokConfig.provider === 'openai-compat' ? '(optional for Ollama)' : ''}
                  </span>
                  <input
                    type="password"
                    value={byokConfig.apiKey}
                    onChange={(e) => updateByok({ apiKey: e.target.value })}
                    placeholder={byokConfig.provider === 'gemini' ? 'AIza...' : 'sk-...'}
                    className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-md font-mono text-slate-900"
                  />
                </label>

                {byokConfig.provider === 'openai-compat' && (
                  <label className="space-y-1">
                    <span className="block font-medium text-slate-700">Base URL</span>
                    <input
                      type="text"
                      value={byokConfig.baseUrl ?? ''}
                      onChange={(e) => updateByok({ baseUrl: e.target.value })}
                      placeholder="https://openrouter.ai/api/v1 or http://localhost:11434/v1"
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-md font-mono text-slate-900"
                    />
                  </label>
                )}

                <label className="space-y-1">
                  <span className="block font-medium text-slate-700">Model</span>
                  <input
                    type="text"
                    value={byokConfig.model ?? ''}
                    onChange={(e) => updateByok({ model: e.target.value })}
                    placeholder={byokConfig.provider === 'gemini' ? 'gemini-3.5-flash-lite' : 'gpt-4o-mini / qwen2.5-coder'}
                    className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-md font-mono text-slate-900"
                  />
                </label>
              </>
            )}
          </div>
        </div>
      )}

      {/* Contextual Target Selector Bar */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <label htmlFor="superopt-program" className="text-xs font-medium text-slate-600">
            Program
          </label>
          <select
            id="superopt-program"
            value={selectedPresetId}
            onChange={(e) => handleSelectProgram(e.target.value)}
            disabled={isRunning}
            className="px-3 py-1.5 text-xs font-medium bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
          >
            {SUPEROPT_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title}
              </option>
            ))}
            <option value="__workbench__">Current Workbench ({workbenchLabel})</option>
          </select>

          <input
            ref={fileInputRef}
            type="file"
            accept=".kl,.shen,.lisp,.lsp,.scm,.txt"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              void handleFileUpload(file);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={isRunning}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Upload className="w-3.5 h-3.5" />
            Upload .kl
          </button>

          {optimizerMode !== 'wasm' && compiledBaseline.targets.length > 0 && activeTarget && (
            <>
              <label htmlFor="superopt-fn" className="text-xs font-medium text-slate-600 pl-2">
                Target
              </label>
              <select
                id="superopt-fn"
                value={activeTarget.name}
                onChange={(e) => {
                  setSelectedTargetFn(e.target.value);
                  setSession(null);
                  setLiveAttempts([]);
                }}
                disabled={isRunning}
                className="px-3 py-1.5 text-xs font-mono font-medium bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
              >
                {compiledBaseline.targets.map((t) => (
                  <option key={t.name} value={t.name}>
                    {t.watName} ({t.params.map((p) => p.type).join(', ')}) → {t.resultType} [{t.originalOpCount} ops]
                  </option>
                ))}
              </select>
            </>
          )}

          <label htmlFor="superopt-optimizer" className="text-xs font-medium text-slate-600 pl-2">
            Optimizer
          </label>
          <select
            id="superopt-optimizer"
            value={optimizerMode}
            onChange={(e) => {
              setOptimizerMode(e.target.value as OptimizerMode);
              setFatalError(null);
            }}
            disabled={isRunning}
            className="px-3 py-1.5 text-xs font-medium bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
          >
            <option value="wasm">Wasm Superopt (In-Browser — Auto-Scan)</option>
            <option value="ai">AI CEGIS (LLM)</option>
            <option value="manual">Manual Wasm</option>
            {hasRosette && <option value="rosette">Rosette + Z3 (Local Server)</option>}
          </select>

          {optimizerMode === 'ai' && (
            <>
              <label htmlFor="superopt-model" className="text-xs font-medium text-slate-600 pl-1">
                Model
              </label>
              <select
                id="superopt-model"
                value={modelMode}
                onChange={(e) => {
                  setModelMode(e.target.value as ModelMode);
                  setFatalError(null);
                }}
                disabled={isRunning}
                className="px-3 py-1.5 text-xs font-mono font-medium bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
              >
                <option value="__default__" disabled={!hasServerKey && !isByokActive(byokConfig)}>
                  Default ({serverDefaultModel}){!hasServerKey && !isByokActive(byokConfig) ? ' — set BYOK' : ''}
                </option>
                <option value="gemini-4-hydrogen" disabled={!hasServerKey && !isByokActive(byokConfig)}>
                  gemini-4-hydrogen
                </option>
                <option value="gemini-3.1-flash-lite" disabled={!hasServerKey && !isByokActive(byokConfig)}>
                  gemini-3.1-flash-lite
                </option>
                <option value="__custom__" disabled={!hasServerKey && !isByokActive(byokConfig)}>
                  Custom model ID...
                </option>
              </select>

              {modelMode === '__custom__' && (
                <input
                  type="text"
                  aria-label="Custom model ID"
                  placeholder="e.g. gemini-3.5-flash-lite"
                  value={customModelId}
                  onChange={(e) => setCustomModelId(e.target.value)}
                  disabled={isRunning}
                  className="px-2.5 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded-md text-slate-900 w-44 focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                />
              )}
            </>
          )}

          {optimizerMode === 'manual' && !hasRosette && (
            <label className="inline-flex items-center gap-1.5 text-xs text-slate-700 pl-1 cursor-pointer">
              <input
                type="checkbox"
                checked={useManualZ3}
                onChange={(e) => setUseManualZ3(e.target.checked)}
                className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
              />
              Z3 Wasm SMT
            </label>
          )}

          <button
            type="button"
            onClick={() => setShowSource((v) => !v)}
            className="text-xs font-medium text-slate-600 hover:text-slate-900 pl-1"
          >
            {showSource ? 'Hide KLambda Source' : 'View KLambda Source'}
          </button>
        </div>

        {/* In-Browser Wasm Superopt Result Strip */}
        {wasmSuperoptResult && (
          <div className="flex flex-wrap items-center gap-2 text-xs tabular-nums">
            <span className="inline-flex items-center gap-1 font-semibold text-emerald-700">
              <ShieldCheck className="w-4 h-4" />
              {wasmSuperoptResult.rulesCount} Z3-certified rules ({wasmSuperoptResult.elapsedMs.toFixed(1)} ms)
            </span>
            <span aria-hidden="true" className="text-slate-300">·</span>
            <span className="text-slate-600 font-mono">
              {wasmSuperoptResult.functionsChanged}/{wasmSuperoptResult.functions} fns changed
            </span>
            <span aria-hidden="true" className="text-slate-300">·</span>
            <span className="text-slate-600 font-mono">
              {wasmSuperoptResult.windowsRewritten} windows rewritten
              {wasmSuperoptResult.loopsCollapsed > 0 ? `, ${wasmSuperoptResult.loopsCollapsed} loops collapsed` : ''}
              {wasmSuperoptResult.branchesFolded > 0 ? `, ${wasmSuperoptResult.branchesFolded} branches folded` : ''}
            </span>
            <span aria-hidden="true" className="text-slate-300">·</span>
            <span className={`font-mono font-semibold ${wasmSuperoptResult.moduleBytesAfter < wasmSuperoptResult.moduleBytesBefore ? 'text-emerald-700' : 'text-slate-500'}`}>
              {wasmSuperoptResult.moduleBytesBefore} → {wasmSuperoptResult.moduleBytesAfter} B
              {wasmSuperoptResult.moduleBytesAfter === wasmSuperoptResult.moduleBytesBefore ? ' (unchanged)' : ''}
            </span>
            <button
              type="button"
              onClick={() => {
                const copy = new Uint8Array(wasmSuperoptResult.wasm.length);
                copy.set(wasmSuperoptResult.wasm);
                const blob = new Blob([copy.buffer], { type: 'application/wasm' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `${(activeTarget?.name ?? 'module').replace(/[^a-z0-9]+/gi, '-')}-superopt.wasm`;
                a.click();
                URL.revokeObjectURL(url);
              }}
              className="inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded hover:bg-slate-50"
            >
              <Download className="w-3 h-3" />
              Export .wasm
            </button>
          </div>
        )}

        {/* Unboxed Verified Speedup Strip */}
        {session?.verified && session.benchmark && session.winningAttempt?.verification && (() => {
          const badge = formatProofBadge(session.winningAttempt.smtVerification);
          const isUnchanged =
            session.benchmark.o2Ops === session.benchmark.superoptOps &&
            Math.abs(session.benchmark.speedup - 1) < 0.05;
          return (
          <div className="flex flex-wrap items-center gap-2 text-xs tabular-nums">
            <span className={`inline-flex items-center gap-1 font-semibold ${badge.isTotal ? 'text-emerald-700' : badge.isBounded ? 'text-blue-700' : 'text-emerald-700'}`}>
              <ShieldCheck className="w-4 h-4" />
              {badge.label}
            </span>
            <span aria-hidden="true" className="text-slate-300">·</span>
            <span className="text-slate-600 font-mono">
              {session.winningAttempt.verification.passedCases} checks
            </span>
            <span aria-hidden="true" className="text-slate-300">·</span>
            <span className="text-slate-600 font-mono">
              O2: {session.benchmark.o2BestMs < 0.01 ? `${(session.benchmark.o2BestMs * 1000).toFixed(2)} µs` : `${session.benchmark.o2BestMs.toFixed(3)} ms`}
            </span>
            <span aria-hidden="true" className="text-slate-300">→</span>
            <span className="text-blue-700 font-mono font-semibold">
              Superopt: {session.benchmark.superoptBestMs < 0.01 ? `${(session.benchmark.superoptBestMs * 1000).toFixed(2)} µs` : `${session.benchmark.superoptBestMs.toFixed(3)} ms`}
            </span>
            <span aria-hidden="true" className="text-slate-300">·</span>
            <span className={`font-mono font-bold ${isUnchanged ? 'text-slate-500' : 'text-emerald-700'}`}>
              {isUnchanged
                ? 'unchanged (1.00×)'
                : session.benchmark.speedup >= 10
                  ? `${session.benchmark.speedup.toFixed(0)}× faster`
                  : `${session.benchmark.speedup.toFixed(2)}× faster`}
            </span>
            <span aria-hidden="true" className="text-slate-300">·</span>
            <span className="text-slate-500 font-mono">
              {session.benchmark.o2Ops} → {session.benchmark.superoptOps} ops
            </span>
            <span aria-hidden="true" className="text-slate-300">·</span>
            <span className="text-slate-500 font-mono">
              result = {session.benchmark.resultValue}
            </span>
          </div>
          );
        })()}
      </div>

      {showSource && (
        <pre className="p-3.5 bg-white border border-slate-200 rounded-lg font-mono text-xs text-slate-800 overflow-x-auto">
          {activeProgram.source}
        </pre>
      )}

      {/* Status / Error Banner */}
      {isRunning && progressText && (
        <div className="px-4 py-3 bg-blue-50/70 border border-blue-200 rounded-lg text-xs text-blue-900 flex items-center justify-between gap-4">
          <span className="font-medium">{progressText}</span>
          <span className="font-mono text-blue-700 tabular-nums">
            {liveAttempts.length} attempt{liveAttempts.length === 1 ? '' : 's'} evaluated
          </span>
        </div>
      )}

      {!activeTarget && (
        <div className="px-4 py-4 bg-white border border-slate-200 rounded-lg text-xs text-slate-600">
          This program has no unboxed <code className="font-mono">i32</code>-worker functions to superoptimize directly.
          Select one of the benchmark kernels above or write a recursive numeric <code className="font-mono">defun</code> in the Compiler Workbench.
        </div>
      )}

      {fatalError && (
        <div className="px-4 py-3 bg-red-50/70 border border-red-200 rounded-lg text-xs text-red-800 flex items-start gap-2">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
          <div className="space-y-1">
            <div className="font-semibold">Superoptimization Stopped</div>
            <div className="font-mono whitespace-pre-wrap">{fatalError}</div>
          </div>
        </div>
      )}

      {session && !session.verified && !fatalError && (
        <div className="px-4 py-3 bg-amber-50/70 border border-amber-200 rounded-lg text-xs text-amber-900 flex items-start gap-2">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-700" />
          <div>
            <span className="font-semibold">All candidate rewrites rejected by verifier.</span>{' '}
            The original <code className="font-mono">O2</code> binary was preserved unchanged — inspect the caught counterexamples on the right.
          </div>
        </div>
      )}

      {/* Main 2-Column Superopt Workspace */}
      {activeTarget && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* LEFT (7 cols): Side-by-Side Wasm Bytecode Diff */}
          <div className="lg:col-span-7 bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-4 py-2.5 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2">
                <span className="font-semibold text-slate-900">Direct WebAssembly Bytecode Diff</span>
                <span aria-hidden="true" className="text-slate-300">·</span>
                <span className="font-mono text-slate-500">{activeTarget.watName}</span>
              </div>
              {activeAttempt && (
                <span className="font-medium text-blue-700">{activeAttempt.strategy}</span>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-slate-200">
              {/* Original O2 WAT */}
              <div className="flex flex-col min-w-0">
                <div className="px-3.5 py-2 border-b border-slate-100 bg-slate-50/40 flex items-center justify-between text-[11px] font-mono text-slate-500">
                  <span>Original O2 ({activeTarget.originalOpCount} ops)</span>
                  <button
                    type="button"
                    onClick={() => handleCopy('orig', activeTarget.originalWat)}
                    className="inline-flex items-center gap-1 text-slate-500 hover:text-slate-900"
                  >
                    <Copy className="w-3 h-3" />
                    {copiedKey === 'orig' ? 'Copied' : 'Copy'}
                  </button>
                </div>
                <pre className="p-3.5 h-[480px] overflow-auto font-mono text-[11.5px] leading-relaxed text-slate-700 code-scroll">
                  {activeTarget.originalWat}
                </pre>
              </div>

              {/* Superoptimized Wasm (or Manual Wasm Editor when Skip AI is selected) */}
              <div className="flex flex-col min-w-0">
                <div className="px-3.5 py-2 border-b border-slate-100 bg-blue-50/30 flex items-center justify-between text-[11px] font-mono">
                  <span className={session?.verified ? 'text-emerald-700 font-semibold' : 'text-blue-700'}>
                    {isSkipAi
                      ? session?.verified
                        ? `Verified Manual Wasm (${activeAttempt?.opCount ?? 0} ops)`
                        : 'Manual Wasm Body (Skip AI — Editable)'
                      : session?.verified
                        ? `Verified Superopt (${activeAttempt?.opCount ?? 0} ops)`
                        : activeAttempt
                          ? `Candidate #${activeAttempt.attempt} (${activeAttempt.status})`
                          : 'Awaiting Model Proposal'}
                  </span>
                  {isSkipAi ? (
                    <button
                      type="button"
                      onClick={() => setManualWasmBody(extractEditableBodyFromWat(activeTarget.originalWat))}
                      className="text-slate-500 hover:text-slate-900"
                    >
                      Reset
                    </button>
                  ) : (
                    activeAttempt?.rewrittenWat && (
                      <button
                        type="button"
                        onClick={() => handleCopy('opt', activeAttempt.rewrittenWat!)}
                        className="inline-flex items-center gap-1 text-slate-500 hover:text-slate-900"
                      >
                        <Copy className="w-3 h-3" />
                        {copiedKey === 'opt' ? 'Copied' : 'Copy'}
                      </button>
                    )
                  )}
                </div>
                {isSkipAi ? (
                  <textarea
                    aria-label="Manual WebAssembly function body"
                    value={manualWasmBody}
                    onChange={(e) => setManualWasmBody(e.target.value)}
                    spellCheck={false}
                    className="w-full p-3.5 h-[480px] resize-none font-mono text-[11.5px] leading-relaxed text-slate-900 bg-white focus:outline-none code-scroll"
                  />
                ) : activeAttempt?.rewrittenWat ? (
                  <pre className="p-3.5 h-[480px] overflow-auto font-mono text-[11.5px] leading-relaxed text-slate-900 code-scroll">
                    {activeAttempt.rewrittenWat}
                  </pre>
                ) : activeAttempt?.instructions?.length ? (
                  <pre className="p-3.5 h-[480px] overflow-auto font-mono text-[11.5px] leading-relaxed text-red-700 code-scroll">
                    {activeAttempt.instructions.join('\n')}
                  </pre>
                ) : (
                  <div className="p-6 h-[480px] flex flex-col justify-center text-xs text-slate-500 space-y-2">
                    <p className="font-medium text-slate-700">
                      Click <span className="text-blue-700">Run Verified Superopt</span> to optimize{' '}
                      <code className="font-mono">{activeTarget.watName}</code> beyond <code className="font-mono">O2</code>,
                      or switch <span className="font-medium text-slate-800">Model</span> to{' '}
                      <code className="font-mono">Skip AI (Manual Wasm)</code> to edit and verify locally.
                    </p>
                    <p className="leading-relaxed">
                      Every candidate rewrite is assembled directly into the WasmGC binary and gated through{' '}
                      <code className="font-mono">WebAssembly.validate()</code>, the small-step Wasm operational
                      semantics interpreter, and native differential + 31-bit overflow tests.
                    </p>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* RIGHT (5 cols): CEGIS Verification Trace & Proof Obligations */}
          <div className="lg:col-span-5 bg-white border border-slate-200 rounded-lg overflow-hidden flex flex-col">
            <div className="px-4 py-2.5 border-b border-slate-200 bg-slate-50/70 flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-900">Equivalence Verifier &amp; Proof</span>
              <div className="flex items-center gap-1 p-0.5 bg-slate-100 rounded-md">
                {([
                  ['cegis', 'CEGIS Trace'],
                  ['proof', 'Proof Obligations'],
                ] as const).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setRightTab(id)}
                    className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                      rightTab === id
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="h-[513px] overflow-y-auto code-scroll p-4 text-xs space-y-4">
              {rightTab === 'cegis' && (
                <>
                  {attemptsToShow.length === 0 ? (
                    <div className="space-y-3 text-slate-600">
                      <p className="font-medium text-slate-800">3-Layer Verification Gate</p>
                      <div className="space-y-2.5 leading-relaxed">
                        <div>
                          <span className="font-semibold text-slate-900">1. Binary Assembly &amp; Validation:</span>{' '}
                          Assembles proposed flat Wasm instructions directly to raw bytes, splices into the{' '}
                          <code className="font-mono">L7</code> module, and verifies with native{' '}
                          <code className="font-mono">WebAssembly.validate()</code>.
                        </div>
                        <div>
                          <span className="font-semibold text-slate-900">2. Small-Step Wasm Operational Semantics:</span>{' '}
                          Runs both original and rewritten functions on a fuel-bounded stack-machine interpreter to test
                          negative/diverging inputs safely without hangs, plus pure-call memoization to verify exact
                          exponential values and <code className="font-mono">$i31_overflow</code> boundaries (e.g.{' '}
                          <code className="font-mono">fib(44)</code>, <code className="font-mono">fib(45)</code>).
                        </div>
                        <div>
                          <span className="font-semibold text-slate-900">3. Native Differential Oracle &amp; CEGIS:</span>{' '}
                          Runs both compiled <code className="font-mono">.wasm</code> binaries natively across boundary,
                          overflow, stratified random, and <code className="font-mono">main()</code> cases, feeding any
                          counterexample back to Gemini for repair (up to 3 rounds).
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {attemptsToShow.map((att) => (
                        <div
                          key={att.attempt}
                          className={`p-3 rounded-lg border space-y-2 ${
                            att.status === 'passed'
                              ? 'border-emerald-200 bg-emerald-50/40'
                              : 'border-red-200 bg-red-50/40'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5 font-semibold text-slate-900">
                              {att.status === 'passed' ? (
                                <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
                              ) : (
                                <XCircle className="w-4 h-4 text-red-600 shrink-0" />
                              )}
                              <span>
                                Round #{att.attempt}: {att.strategy}
                              </span>
                            </div>
                            <span className="font-mono text-[11px] text-slate-500 tabular-nums">
                              {(att.llmMs / 1000).toFixed(1)}s
                            </span>
                          </div>

                          <p className="text-slate-600 leading-relaxed">{att.explanation}</p>

                          {att.status === 'rejected' && (
                            <div className="p-2.5 bg-white/80 border border-red-200 rounded font-mono text-[11px] text-red-700 space-y-1">
                              <div className="font-semibold">{att.failureStage}</div>
                              <div className="whitespace-pre-wrap">{att.failureDetail}</div>
                            </div>
                          )}

                          {att.status === 'passed' && att.verification && (
                            <div className="space-y-2 pt-1">
                              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] font-mono text-emerald-800">
                                <span>WebAssembly.validate(): PASS</span>
                                <span aria-hidden="true">·</span>
                                <span>{formatProofBadge(att.smtVerification).label}</span>
                                {att.smtVerification?.solverMs !== undefined && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span>Z3 {att.smtVerification.solverMs.toFixed(0)} ms</span>
                                  </>
                                )}
                                <span aria-hidden="true">·</span>
                                <span>
                                  {att.verification.passedCases}/{att.verification.totalCasesTested} differential cases PASS
                                </span>
                                <span aria-hidden="true">·</span>
                                <span>{att.verification.durationMs.toFixed(1)} ms verify</span>
                              </div>

                              <div className="bg-white border border-slate-200 rounded overflow-hidden">
                                <table className="w-full text-left border-collapse font-mono text-[11px]">
                                  <thead>
                                    <tr className="border-b border-slate-100 bg-slate-50 text-slate-500">
                                      <th className="py-1.5 px-2.5">Category</th>
                                      <th className="py-1.5 px-2.5">Inputs</th>
                                      <th className="py-1.5 px-2.5">O2 = Superopt</th>
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y divide-slate-100">
                                    {att.verification.sampleCases.slice(0, 8).map((sc, i) => (
                                      <tr key={i}>
                                        <td className="py-1 px-2.5 text-slate-500">{sc.category}</td>
                                        <td className="py-1 px-2.5 text-slate-700">
                                          {sc.inputs.length > 0 ? `(${sc.inputs.join(', ')})` : 'main()'}
                                        </td>
                                        <td className="py-1 px-2.5 text-emerald-700 truncate max-w-[140px]">
                                          {sc.optOutcome}
                                        </td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}

              {rightTab === 'proof' && (
                activeAttempt?.proofObligations ? (
                  <div className="space-y-4">
                    <div className="space-y-1">
                      <div className="font-semibold text-slate-900">Equivalence Domain</div>
                      <div className="p-2.5 bg-slate-50 border border-slate-200 rounded font-mono text-slate-800">
                        {activeAttempt.proofObligations.domain}
                      </div>
                    </div>
                    <div className="space-y-1">
                      <div className="font-semibold text-slate-900">Loop / Relational Invariant</div>
                      <div className="p-2.5 bg-slate-50 border border-slate-200 rounded font-mono text-slate-800 whitespace-pre-wrap">
                        {activeAttempt.proofObligations.invariant}
                      </div>
                    </div>
                    <div className="space-y-1">
                      <div className="font-semibold text-slate-900">31-Bit Overflow Preservation</div>
                      <p className="text-slate-600 leading-relaxed">
                        {activeAttempt.proofObligations.overflowPreservation}
                      </p>
                    </div>
                    <div className="space-y-1.5">
                      <div className="font-semibold text-slate-900">Equational Proof Steps</div>
                      <ol className="list-decimal list-inside space-y-1.5 text-slate-700 leading-relaxed">
                        {activeAttempt.proofObligations.steps.map((s, idx) => (
                          <li key={idx}>{s}</li>
                        ))}
                      </ol>
                    </div>
                  </div>
                ) : (
                  <div className="text-slate-500">
                    Run the superoptimizer to inspect structured formal proof obligations.
                  </div>
                )
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
