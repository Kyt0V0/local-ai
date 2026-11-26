import { Cpu } from "lucide-react";
import { useEffect, useState } from "react";
import { refreshMemory, unloadAllModels, unloadModel } from "../lib/ollama";
import { useStore } from "../lib/store";
import { cx, errorMessage, formatBytes } from "../lib/util";
import { Spinner } from "./ui";

let watchers = 0;
let timer: ReturnType<typeof setInterval> | null = null;

export function useMemoryMonitor(): void {
  useEffect(() => {
    watchers++;
    void refreshMemory().catch(() => {});
    if (!timer) {
      timer = setInterval(() => {
        if (!document.hidden) void refreshMemory().catch(() => {});
      }, 4000);
    }
    return () => {
      watchers--;
      if (watchers === 0 && timer) {
        clearInterval(timer);
        timer = null;
      }
    };
  }, []);
}

export function MemoryPanel({ compact = false }: { compact?: boolean }) {
  useMemoryMonitor();
  const mem = useStore((s) => s.mem);
  const loaded = useStore((s) => s.loaded);
  const limitPct = useStore((s) => s.settings.memoryLimitPct);
  const anyRunning = useStore((s) => Object.keys(s.running).length > 0);
  const showToast = useStore((s) => s.showToast);
  const [busy, setBusy] = useState<string | null>(null);

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    try {
      await fn();
      await refreshMemory();
      showToast("Memory freed.");
    } catch (e) {
      showToast(errorMessage(e), "error");
    } finally {
      setBusy(null);
    }
  };

  if (compact && loaded.length === 0) return null;
  const modelBytes = loaded.reduce((n, m) => n + m.size, 0);
  const usedPct = mem ? Math.min(100, (mem.used / mem.total) * 100) : 0;
  const modelPct = mem ? Math.min(usedPct, (modelBytes / mem.total) * 100) : 0;
  const level = usedPct >= 90 ? "high" : usedPct >= 75 ? "mid" : "low";
  const disabledWhy = anyRunning ? "A chat is still generating" : undefined;

  return (
    <div className="memory-panel">
      {mem && (
        <>
          <div className="memory-line">
            <span>
              <Cpu size={14} /> <strong>{formatBytes(mem.used)}</strong> of {formatBytes(mem.total)} in use
            </span>
            <span className="muted">{formatBytes(mem.available)} available</span>
          </div>
          <div className={cx("meter", `meter-${level}`)} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(usedPct)} aria-label="System memory in use">
            <div className="meter-other" style={{ width: `${usedPct - modelPct}%` }} />
            <div className="meter-models" style={{ width: `${modelPct}%` }} />
            {limitPct > 0 && limitPct < 100 && <div className="meter-limit" style={{ left: `${limitPct}%` }} title={`Model memory limit: ${limitPct}%`} />}
          </div>
          <div className="meter-legend">
            <span>
              <i className="swatch other" /> Other apps and system
            </span>
            <span>
              <i className="swatch models" /> AI models{modelBytes ? ` · ${formatBytes(modelBytes)}` : ""}
            </span>
            {usedPct >= 90 && <span className="danger">Memory is nearly full — unload a model or close other apps.</span>}
          </div>
        </>
      )}
      {loaded.length === 0 ? (
        !compact && <div className="card-empty">No models are loaded right now. A model loads when you send it a message.</div>
      ) : (
        <>
          {loaded.map((m) => (
            <div key={m.name} className="model-row">
              <div className="model-main">
                <span className="model-name">{m.name}</span>
                <span className="model-meta">Loaded · using {formatBytes(m.size)}</span>
              </div>
              <button type="button" className="btn small" disabled={!!busy || anyRunning} title={disabledWhy} onClick={() => void run(m.name, () => unloadModel(m.name))}>
                {busy === m.name && <Spinner size={13} />} Unload
              </button>
            </div>
          ))}
          {loaded.length > 1 && (
            <div className="card-foot">
              <span />
              <button type="button" className="btn small" disabled={!!busy || anyRunning} title={disabledWhy} onClick={() => void run("*", unloadAllModels)}>
                {busy === "*" && <Spinner size={13} />} Unload all
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
