import {
  AlertTriangle,
  Check,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FileUp,
  Heart,
  Link as LinkIcon,
  MessageSquare,
  PanelLeft,
  Play,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { isTauri, native } from "../lib/bridge";
import {
  cancelDownload,
  deleteModel,
  dismissDownload,
  fit,
  hfFiles,
  hfSearch,
  importGguf,
  modelNameFrom,
  pullModel,
  validModelName,
  type HfFile,
  type HfModel,
} from "../lib/ollama";
import { PRESETS, isLocal, presetOf } from "../lib/providers";
import { useStore, type ModelsTab } from "../lib/store";
import type { DownloadState, ModelInfo, Provider } from "../lib/types";
import { cx, errorMessage, formatBytes, isAbort } from "../lib/util";
import { MemoryPanel, useMemoryMonitor } from "./MemoryPanel";
import { CapBadges, ConfirmButton, IconButton, ProgressBar, Segmented, Spinner } from "./ui";

function useOllamaReady(): boolean {
  return useStore((s) => s.providerStatus["ollama"]?.state === "ok");
}

function OllamaBanner() {
  const status = useStore((s) => s.providerStatus["ollama"]);
  const refreshModels = useStore((s) => s.refreshModels);
  const showToast = useStore((s) => s.showToast);
  const [starting, setStarting] = useState(false);
  if (!status || status.state !== "error") return null;
  const start = async () => {
    setStarting(true);
    try {
      await native.startOllama();
      for (let i = 0; i < 12; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        await refreshModels("ollama");
        if (useStore.getState().providerStatus["ollama"]?.state === "ok") return;
      }
      showToast("Ollama did not start in time. Try opening it yourself.", "error");
    } catch (e) {
      showToast(errorMessage(e), "error");
    } finally {
      setStarting(false);
    }
  };
  return (
    <div className="banner warn">
      <AlertTriangle size={16} />
      <div className="banner-text">
        <strong>Ollama isn't running.</strong> Local downloads and imports need it. {status.error}
      </div>
      {isTauri && (
        <button type="button" className="btn primary" onClick={start} disabled={starting}>
          {starting ? <Spinner /> : <Play size={14} />} Start Ollama
        </button>
      )}
      <button type="button" className="btn" onClick={() => void native.openExternal("https://ollama.com/download")}>
        Get Ollama
      </button>
      <button type="button" className="btn ghost" onClick={() => void refreshModels("ollama")}>
        <RefreshCw size={14} /> Retry
      </button>
    </div>
  );
}

function DownloadRow({ d }: { d: DownloadState }) {
  const active = !d.done && !d.error;
  return (
    <div className={cx("download", d.error && "failed")}>
      <div className="download-top">
        <span className="download-name">{d.name}</span>
        <span className="download-status">
          {d.error
            ? "Failed"
            : d.done
              ? "Ready to use"
              : `${d.status}${d.total > 0 ? ` · ${formatBytes(d.completed) || "0 B"} of ${formatBytes(d.total)}` : ""}`}
        </span>
        {active ? (
          <button type="button" className="btn ghost small" onClick={() => cancelDownload(d.name)}>
            Cancel
          </button>
        ) : (
          <IconButton label="Dismiss" onClick={() => dismissDownload(d.name)}>
            <X size={14} />
          </IconButton>
        )}
      </div>
      {active && <ProgressBar completed={d.completed} total={d.total} />}
      {d.error && <div className="download-error">{d.error}</div>}
    </div>
  );
}

function Downloads() {
  const downloads = useStore((s) => s.downloads);
  const list = Object.values(downloads);
  if (!list.length) return null;
  return (
    <div className="downloads">
      {list.map((d) => (
        <DownloadRow key={d.name} d={d} />
      ))}
    </div>
  );
}


function Installed() {
  const providers = useStore((s) => s.settings.providers);
  const models = useStore((s) => s.models);
  const status = useStore((s) => s.providerStatus);
  const totalMemory = useStore((s) => s.sysInfo?.totalMemory);
  const loadedCount = useStore((s) => s.loaded.length);
  useMemoryMonitor();
  const { patchConfig, newChat, refreshModels, setView, showToast } = useStore.getState();

  const chatWith = (m: ModelInfo) => {
    newChat();
    patchConfig({ model: { providerId: m.providerId, model: m.id } });
  };
  const remove = async (m: ModelInfo) => {
    try {
      await deleteModel(m.id);
      showToast(`Removed ${m.label}.`);
    } catch (e) {
      showToast(errorMessage(e), "error");
    }
  };

  const enabled = providers.filter((p) => p.enabled);
  return (
    <>
      <div className="section-head">
        <p className="section-sub">Everything you can chat with right now, across all connected sources.</p>
        <button type="button" className="btn ghost" onClick={() => void refreshModels()}>
          <RefreshCw size={14} /> Refresh
        </button>
      </div>
      {loadedCount > 0 && (
        <section className="card">
          <div className="card-head">
            <strong>Memory</strong>
            <span className="muted">What is loaded right now</span>
            <span className="spacer" />
            <button type="button" className="link" onClick={() => setView("settings")}>
              Memory settings
            </button>
          </div>
          <MemoryPanel compact />
        </section>
      )}
      {enabled.map((p) => {
        const list = models.filter((m) => m.providerId === p.id);
        const st = status[p.id];
        return (
          <section key={p.id} className="card">
            <div className="card-head">
              <strong>{p.name}</strong>
              <span className="muted">{isLocal(p) ? "On this computer" : "Cloud API"}</span>
              <span className="spacer" />
              {st?.state === "loading" && <Spinner />}
              {st?.state === "ok" && (
                <span className="muted">
                  {list.length} model{list.length === 1 ? "" : "s"}
                </span>
              )}
            </div>
            {st?.state === "error" && p.id !== "ollama" && <div className="card-error">{st.error}</div>}
            {st?.state === "error" && p.id === "ollama" && <div className="card-error">Not running — see the notice above.</div>}
            {st?.state === "ok" && list.length === 0 && (
              <div className="card-empty">
                No models here yet.{" "}
                {p.id === "ollama" && (
                  <button type="button" className="link" onClick={() => setView("models", "import")}>
                    Download one
                  </button>
                )}
              </div>
            )}
            {list.map((m) => (
              <div key={m.id} className="model-row">
                <div className="model-main">
                  <span className="model-name">{m.label}</span>
                  <span className="model-meta">
                    {[m.params, m.quant, formatBytes(m.size)].filter(Boolean).join(" · ")}
                    <CapBadges caps={m.caps} />
                    {p.kind === "ollama" && m.size && fit(m.size / 1024 ** 3, totalMemory) === "too-big" && (
                      <span className="tag fit-too-big">Too big for this computer's memory</span>
                    )}
                  </span>
                </div>
                <button type="button" className="btn small" onClick={() => chatWith(m)}>
                  <MessageSquare size={13} /> Chat
                </button>
                {p.kind === "ollama" && (
                  <ConfirmButton className="btn ghost small" onConfirm={() => void remove(m)} confirmLabel="Delete from disk?" title="Delete this model">
                    <Trash2 size={13} />
                  </ConfirmButton>
                )}
              </div>
            ))}
          </section>
        );
      })}
    </>
  );
}


function PullButton({ name, disabled }: { name: string; disabled: boolean }) {
  const installed = useStore((s) => s.models.some((m) => m.providerId === "ollama" && (m.id === name || m.id === `${name}:latest`)));
  const busy = useStore((s) => {
    const d = s.downloads[name];
    return !!d && !d.done && !d.error;
  });
  if (installed) {
    return (
      <span className="installed-tag">
        <Check size={13} /> Installed
      </span>
    );
  }
  return (
    <button type="button" className="btn small primary" disabled={disabled || busy} onClick={() => void pullModel(name)}>
      {busy ? <Spinner size={13} /> : <Download size={13} />} {busy ? "Downloading" : "Download"}
    </button>
  );
}

function HfSearch({ ready }: { ready: boolean }) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<HfModel[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [openRepo, setOpenRepo] = useState<string | null>(null);
  const [files, setFiles] = useState<Record<string, HfFile[] | "loading" | string>>({});
  const ctrl = useRef<AbortController | null>(null);

  const search = async () => {
    const q = query.trim();
    if (!q) return;
    ctrl.current?.abort();
    const c = (ctrl.current = new AbortController());
    setLoading(true);
    setError("");
    try {
      setResults(await hfSearch(q, c.signal));
      setOpenRepo(null);
    } catch (e) {
      if (!isAbort(e)) setError(errorMessage(e));
    } finally {
      if (ctrl.current === c) setLoading(false);
    }
  };

  const toggle = async (repo: string) => {
    if (openRepo === repo) return setOpenRepo(null);
    setOpenRepo(repo);
    if (Array.isArray(files[repo])) return;
    setFiles((f) => ({ ...f, [repo]: "loading" }));
    try {
      const list = await hfFiles(repo);
      setFiles((f) => ({ ...f, [repo]: list }));
    } catch (e) {
      setFiles((f) => ({ ...f, [repo]: errorMessage(e) }));
    }
  };

  return (
    <section className="card">
      <div className="card-head">
        <strong>Hugging Face</strong>
        <span className="muted">Search thousands of community GGUF models</span>
      </div>
      <form
        className="input-row"
        onSubmit={(e) => {
          e.preventDefault();
          void search();
        }}
      >
        <div className="input-icon">
          <Search size={14} />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Try: qwen coder, llama 3.2, mistral…" aria-label="Search Hugging Face" />
        </div>
        <button type="submit" className="btn" disabled={loading || !query.trim()}>
          {loading ? <Spinner /> : "Search"}
        </button>
      </form>
      {error && <div className="card-error">{error}</div>}
      {results && results.length === 0 && <div className="card-empty">No GGUF models found for that search.</div>}
      {results?.map((r) => {
        const f = files[r.id];
        return (
          <div key={r.id} className="hf-item">
            <button type="button" className="hf-head" onClick={() => void toggle(r.id)} aria-expanded={openRepo === r.id}>
              <span className="model-name">{r.id}</span>
              <span className="model-meta">
                <Download size={12} /> {r.downloads.toLocaleString()}
                <Heart size={12} /> {r.likes.toLocaleString()}
              </span>
            </button>
            {openRepo === r.id && (
              <div className="hf-files">
                {f === "loading" && <Spinner />}
                {typeof f === "string" && f !== "loading" && <div className="card-error">{f}</div>}
                {Array.isArray(f) && f.length === 0 && <div className="card-empty">This repository has no single-file GGUF downloads.</div>}
                {Array.isArray(f) &&
                  f.map((file) => (
                    <div key={file.pullName} className="model-row">
                      <div className="model-main">
                        <span className="model-name">{file.quant ?? file.name}</span>
                        <span className="model-meta">{[formatBytes(file.size), file.quant ? file.name : ""].filter(Boolean).join(" · ")}</span>
                      </div>
                      <PullButton name={file.pullName} disabled={!ready} />
                    </div>
                  ))}
                <button type="button" className="link" onClick={() => void native.openExternal(`https://huggingface.co/${r.id}`)}>
                  View model page <ExternalLink size={12} />
                </button>
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}

function Import() {
  const ready = useOllamaReady();
  const showToast = useStore((s) => s.showToast);
  const [source, setSource] = useState("");
  const [pullName, setPullName] = useState("");
  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [found, setFound] = useState<{ path: string; name: string; size: number; source: string }[] | null>(null);

  useEffect(() => {
    void native.scanLocalGguf().then(setFound).catch(() => setFound([]));
  }, []);
  useEffect(() => {
    if (!nameTouched) setName(source.trim() ? modelNameFrom(source.trim()) : "");
  }, [source, nameTouched]);

  const pick = async () => {
    try {
      const path = await native.pickGguf();
      if (path) {
        setNameTouched(false);
        setSource(path);
      }
    } catch (e) {
      showToast(errorMessage(e), "error");
    }
  };
  const start = (src: string, modelName: string) => {
    if (!validModelName(modelName)) {
      showToast("Model names can use letters, numbers, dots, dashes and underscores.", "error");
      return;
    }
    void importGguf(src, modelName);
    setSource("");
    setName("");
    setNameTouched(false);
  };
  const isUrl = /^https?:\/\//i.test(source.trim());

  return (
    <>
      <div className="section-head">
        <p className="section-sub">
          Get a model three ways: download it by name from the Ollama library, search Hugging Face, or import a <strong>GGUF</strong> file you already
          have. Models download once and then work offline.
        </p>
      </div>
      <section className="card">
        <div className="card-head">
          <strong>Download by name</strong>
          <span className="muted">Anything from the Ollama library</span>
        </div>
        <form
          className="input-row"
          onSubmit={(e) => {
            e.preventDefault();
            if (pullName.trim()) {
              void pullModel(pullName.trim());
              setPullName("");
            }
          }}
        >
          <input value={pullName} onChange={(e) => setPullName(e.target.value)} placeholder="e.g. llama3.3, qwen3:30b or hf.co/user/repo:Q4_K_M" aria-label="Model name" />
          <button type="submit" className="btn primary" disabled={!ready || !pullName.trim()}>
            <Download size={14} /> Download
          </button>
        </form>
        <button type="button" className="link" onClick={() => void native.openExternal("https://ollama.com/library")}>
          Browse the full Ollama library <ExternalLink size={12} />
        </button>
      </section>


      <HfSearch ready={ready} />

      {!isTauri && <div className="banner">Importing files needs the Local AI desktop app.</div>}
      <section className="card">
        <div className="card-head">
          <strong>Import a file or link</strong>
        </div>
        <label className="field">
          <span>File or link</span>
          <div className="input-row">
            <div className="input-icon">
              <LinkIcon size={14} />
              <input
                value={source}
                onChange={(e) => setSource(e.target.value)}
                placeholder="Paste a link to a .gguf (Hugging Face, GitHub release, any URL) or choose a file"
                aria-label="GGUF file path or URL"
              />
            </div>
            <button type="button" className="btn" onClick={pick} disabled={!isTauri}>
              <FileUp size={14} /> Choose file…
            </button>
          </div>
        </label>
        <label className="field">
          <span>Name it</span>
          <input
            value={name}
            onChange={(e) => {
              setNameTouched(true);
              setName(e.target.value);
            }}
            placeholder="my-model"
            aria-label="Model name"
          />
        </label>
        <div className="card-foot">
          <span className="muted">{isUrl ? "The file is downloaded, checked, then added to Ollama." : "The file is checked, then copied into Ollama."}</span>
          <button type="button" className="btn primary" disabled={!ready || !isTauri || !source.trim() || !name.trim()} onClick={() => start(source.trim(), name.trim())}>
            <Plus size={14} /> Import
          </button>
        </div>
      </section>

      {found && found.length > 0 && (
        <section className="card">
          <div className="card-head">
            <strong>Found on this computer</strong>
            <span className="muted">GGUF files from other apps</span>
          </div>
          {found.map((f) => (
            <div key={f.path} className="model-row">
              <div className="model-main">
                <span className="model-name">{f.name}</span>
                <span className="model-meta">
                  {formatBytes(f.size)} · {f.source}
                </span>
              </div>
              <button type="button" className="btn small" disabled={!ready} onClick={() => start(f.path, modelNameFrom(f.name))}>
                <Plus size={13} /> Import
              </button>
            </div>
          ))}
        </section>
      )}
      <p className="section-sub small">
        Have a model in another format (safetensors, PyTorch)? Search for its name on Hugging Face above — most popular models already have a GGUF
        version. Using LM Studio or llama.cpp instead of Ollama? Add it under Providers and its loaded models show up automatically.
      </p>
    </>
  );
}


function ProviderCard({ p }: { p: Provider }) {
  const status = useStore((s) => s.providerStatus[p.id]);
  const count = useStore((s) => s.models.filter((m) => m.providerId === p.id).length);
  const { updateProvider, removeProvider, refreshModels } = useStore.getState();
  const [showKey, setShowKey] = useState(false);
  const preset = presetOf(p);
  const local = isLocal(p);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const changed = (patch: Partial<Provider>) => {
    updateProvider(p.id, patch);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void refreshModels(p.id), 700);
  };
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);

  return (
    <section className={cx("card provider", !p.enabled && "disabled")}>
      <div className="card-head">
        <strong>{p.name}</strong>
        <span className="muted">{local ? "Local" : "Cloud API"}</span>
        <span className="spacer" />
        {p.enabled && status?.state === "loading" && <Spinner />}
        {p.enabled && status?.state === "ok" && (
          <span className="ok-text">
            <Check size={13} /> Connected · {count} model{count === 1 ? "" : "s"}
          </span>
        )}
        <label className="switch" title={p.enabled ? "Turn off" : "Turn on"}>
          <input
            type="checkbox"
            checked={p.enabled}
            onChange={(e) => {
              updateProvider(p.id, { enabled: e.target.checked });
              void refreshModels(p.id);
            }}
          />
          <span />
        </label>
      </div>
      {preset && <p className="muted provider-blurb">{preset.blurb}</p>}
      {p.presetId === "custom" && (
        <label className="field">
          <span>Name</span>
          <input value={p.name} onChange={(e) => updateProvider(p.id, { name: e.target.value })} />
        </label>
      )}
      <label className="field">
        <span>Server address</span>
        <input value={p.baseUrl} onChange={(e) => changed({ baseUrl: e.target.value })} spellCheck={false} />
      </label>
      {p.kind !== "ollama" && (
        <label className="field">
          <span>API key{local ? " (optional)" : ""}</span>
          <div className="input-row">
            <input
              type={showKey ? "text" : "password"}
              value={p.apiKey}
              onChange={(e) => changed({ apiKey: e.target.value })}
              placeholder={local ? "Usually not needed for local servers" : "Paste your key"}
              autoComplete="off"
              spellCheck={false}
            />
            <IconButton label={showKey ? "Hide key" : "Show key"} onClick={() => setShowKey((s) => !s)}>
              {showKey ? <EyeOff size={15} /> : <Eye size={15} />}
            </IconButton>
          </div>
        </label>
      )}
      {p.enabled && status?.state === "error" && <div className="card-error">{status.error}</div>}
      <div className="card-foot">
        {preset?.keyUrl ? (
          <button type="button" className="link" onClick={() => void native.openExternal(preset.keyUrl!)}>
            Get an API key <ExternalLink size={12} />
          </button>
        ) : (
          <span />
        )}
        <span className="foot-actions">
          <button type="button" className="btn ghost small" onClick={() => void refreshModels(p.id)}>
            <RefreshCw size={13} /> Test
          </button>
          {p.id !== "ollama" && (
            <ConfirmButton className="btn ghost small" onConfirm={() => removeProvider(p.id)} confirmLabel="Remove?">
              <Trash2 size={13} /> Remove
            </ConfirmButton>
          )}
        </span>
      </div>
    </section>
  );
}

function Providers() {
  const providers = useStore((s) => s.settings.providers);
  const addProvider = useStore((s) => s.addProvider);
  const used = new Set(providers.map((p) => p.presetId));
  const available = PRESETS.filter((p) => p.id === "custom" || !used.has(p.id));
  return (
    <>
      <div className="section-head">
        <p className="section-sub">
          Connect other local runtimes or cloud APIs. Keys are stored only on this computer and sent only to the provider they belong to.
        </p>
      </div>
      {providers.map((p) => (
        <ProviderCard key={p.id} p={p} />
      ))}
      <h3 className="subhead">Add a provider</h3>
      <div className="preset-grid">
        {available.map((p) => (
          <button type="button" key={p.id} className="preset" onClick={() => addProvider(p.id)}>
            <span className="preset-name">
              <Plus size={14} /> {p.name}
            </span>
            <span className="preset-blurb">{p.blurb}</span>
          </button>
        ))}
      </div>
    </>
  );
}

export function ModelsView() {
  const tab = useStore((s) => s.modelsTab);
  const collapsed = useStore((s) => s.settings.sidebarCollapsed);
  const { setView, updateSettings } = useStore.getState();
  return (
    <div className="page">
      <header className="topbar" data-tauri-drag-region>
        {collapsed && (
          <IconButton label="Show sidebar" onClick={() => updateSettings({ sidebarCollapsed: false })}>
            <PanelLeft size={17} />
          </IconButton>
        )}
        <span className="title-static" data-tauri-drag-region>
          Models
        </span>
      </header>
      <div className="scroll">
        <div className="column wide">
          <Segmented<ModelsTab>
            value={tab}
            onChange={(t) => setView("models", t)}
            options={[
              { value: "installed", label: "Installed" },
              { value: "import", label: "Import" },
              { value: "providers", label: "Providers" },
            ]}
          />
          {tab !== "providers" && <OllamaBanner />}
          <Downloads />
          {tab === "installed" && <Installed />}
          {tab === "import" && <Import />}
          {tab === "providers" && <Providers />}
        </div>
      </div>
    </div>
  );
}
