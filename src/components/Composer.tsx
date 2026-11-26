import {
  ArrowUp,
  Bot,
  Check,
  ChevronDown,
  FileText,
  FolderOpen,
  Globe,
  MessageSquare,
  Paperclip,
  ScrollText,
  Search,
  ShieldCheck,
  Square,
  X,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import { sendMessage, stop } from "../lib/agent";
import { native } from "../lib/bridge";
import { estimateMemory } from "../lib/ollama";
import { currentConfig, resolveModel, useStore } from "../lib/store";
import type { Attachment, Permission } from "../lib/types";
import { baseName, cx, errorMessage, formatBytes, uid } from "../lib/util";
import { CapBadges, IconButton, usePopover } from "./ui";

const MAX_TEXT_FILE = 400_000;
const MAX_IMAGE_FILE = 12 * 1024 * 1024;
const MAX_DOC_FILE = 50 * 1024 * 1024;
const DOCUMENT = /\.(pdf|docx|docm|dotx|pptx|pptm|ppsx|xlsx|xlsm|xlsb|xls|ods|odt|odp|doc|ppt)$/i;

function readAs(file: File, how: "text" | "dataURL"): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result ?? ""));
    r.onerror = () => reject(r.error ?? new Error("Could not read file"));
    if (how === "text") r.readAsText(file);
    else r.readAsDataURL(file);
  });
}

async function toAttachment(file: File): Promise<{ attachment: Attachment; note?: string }> {
  if (file.type.startsWith("image/")) {
    if (file.size > MAX_IMAGE_FILE) throw new Error(`${file.name} is too large (max 12 MB per image).`);
    const url = await readAs(file, "dataURL");
    return { attachment: { id: uid(), name: file.name || "image", kind: "image", mime: file.type, data: url.slice(url.indexOf(",") + 1), size: file.size } };
  }
  if (DOCUMENT.test(file.name)) {
    if (file.size > MAX_DOC_FILE) throw new Error(`${file.name} is too large (max 50 MB per document).`);
    const { text, truncated } = await native.extractDocument(file.name, new Uint8Array(await file.arrayBuffer()));
    return {
      attachment: { id: uid(), name: file.name, kind: "text", mime: file.type || "application/octet-stream", data: text, size: file.size },
      note: truncated ? `${file.name} is long, so only the first part was attached.` : undefined,
    };
  }
  if (file.size > MAX_TEXT_FILE) throw new Error(`${file.name} is too large to attach as text (max 400 KB). Use agent mode to work with big files.`);
  const text = await readAs(file, "text");
  if (text.slice(0, 4000).includes("\u0000")) throw new Error(`${file.name} can't be read. You can attach images, text or code files, PDFs, and Word, Excel or PowerPoint documents.`);
  return { attachment: { id: uid(), name: file.name, kind: "text", mime: file.type || "text/plain", data: text, size: file.size } };
}

function ModelPicker() {
  const models = useStore((s) => s.models);
  const providers = useStore((s) => s.settings.providers);
  const providerStatus = useStore((s) => s.providerStatus);
  const current = useStore((s) => resolveModel(s, currentConfig(s)));
  const patchConfig = useStore((s) => s.patchConfig);
  const setView = useStore((s) => s.setView);
  const { open, setOpen, ref } = usePopover();
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery("");
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [open]);

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    return providers
      .filter((p) => p.enabled)
      .map((p) => ({
        provider: p,
        models: models.filter((m) => m.providerId === p.id && (!q || m.label.toLowerCase().includes(q) || p.name.toLowerCase().includes(q))),
      }))
      .filter((g) => g.models.length > 0);
  }, [models, providers, query]);

  const loading = Object.values(providerStatus).some((s) => s.state === "loading");

  return (
    <div className="popover-anchor" ref={ref}>
      <button type="button" className={cx("chip model-chip", !current && "warn")} onClick={() => setOpen(!open)} title="Choose a model">
        <span className="chip-text">{current ? current.label : loading ? "Looking for models…" : "No model"}</span>
        <ChevronDown size={14} />
      </button>
      {open && (
        <div className="popover model-popover">
          <div className="popover-search">
            <Search size={14} />
            <input ref={inputRef} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search models" />
          </div>
          <div className="popover-list">
            {groups.length === 0 && (
              <div className="popover-empty">{models.length ? "No models match." : "No models yet. Download one or connect a provider."}</div>
            )}
            {groups.map((g) => (
              <div key={g.provider.id}>
                <div className="popover-group">{g.provider.name}</div>
                {g.models.map((m) => {
                  const selected = current?.providerId === m.providerId && current.id === m.id;
                  return (
                    <button
                      type="button"
                      key={m.id}
                      className={cx("popover-item", selected && "selected")}
                      onClick={() => {
                        patchConfig({ model: { providerId: m.providerId, model: m.id } });
                        setOpen(false);
                      }}
                    >
                      <span className="item-main">{m.label}</span>
                      <span className="item-meta">
                        {[m.params, formatBytes(m.size)].filter(Boolean).join(" · ")}
                        <CapBadges caps={m.caps} />
                      </span>
                      {selected && <Check size={14} />}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
          <button
            type="button"
            className="popover-footer"
            onClick={() => {
              setOpen(false);
              setView("models");
            }}
          >
            Get more models…
          </button>
        </div>
      )}
    </div>
  );
}

const PERMISSIONS: { value: Permission; short: string; label: string; hint: string }[] = [
  { value: "ask", short: "Ask first", label: "Ask before changes", hint: "Approve every file edit and command" },
  { value: "edits", short: "Auto-edit", label: "Auto-accept edits", hint: "Edits files freely, still asks before running commands" },
  { value: "auto", short: "Full auto", label: "Full auto", hint: "Edits files and runs commands without asking" },
];

function SystemPromptEditor() {
  const systemPrompt = useStore((s) => currentConfig(s).systemPrompt ?? "");
  const patchConfig = useStore((s) => s.patchConfig);
  const { open, setOpen, ref } = usePopover();
  const active = systemPrompt.trim().length > 0;
  return (
    <div className="popover-anchor" ref={ref}>
      <button
        type="button"
        className={cx("chip toggle", active && "on")}
        onClick={() => setOpen(!open)}
        title={active ? "This chat has its own system prompt" : "Set a system prompt for this chat"}
      >
        <ScrollText size={14} />
        <span className="chip-text">Prompt</span>
      </button>
      {open && (
        <div className="popover prompt-popover">
          <div className="prompt-head">
            <strong>System prompt for this chat</strong>
            <span className="muted">Tells the model how to behave in this chat only. It is sent with every message.</span>
          </div>
          <textarea
            className="textarea"
            rows={7}
            autoFocus
            value={systemPrompt}
            onChange={(e) => patchConfig({ systemPrompt: e.target.value })}
            placeholder="e.g. You are a patient maths tutor. Explain each step and end with a practice question."
            aria-label="System prompt for this chat"
          />
          <div className="prompt-foot">
            <button type="button" className="mini-btn" onClick={() => patchConfig({ systemPrompt: "" })} disabled={!systemPrompt}>
              Clear
            </button>
            <button type="button" className="btn small primary" onClick={() => setOpen(false)}>
              Done
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function PermissionPicker() {
  const permission = useStore((s) => currentConfig(s).permission);
  const patchConfig = useStore((s) => s.patchConfig);
  const { open, setOpen, ref } = usePopover();
  const current = PERMISSIONS.find((p) => p.value === permission) ?? PERMISSIONS[0];
  return (
    <div className="popover-anchor" ref={ref}>
      <button type="button" className={cx("chip", permission === "auto" && "warn")} onClick={() => setOpen(!open)} title="What the agent may do without asking">
        <ShieldCheck size={14} />
        <span className="chip-text">{current.short}</span>
        <ChevronDown size={14} />
      </button>
      {open && (
        <div className="popover">
          <div className="popover-list">
            {PERMISSIONS.map((p) => (
              <button
                type="button"
                key={p.value}
                className={cx("popover-item tall", p.value === permission && "selected")}
                onClick={() => {
                  patchConfig({ permission: p.value });
                  setOpen(false);
                }}
              >
                <span className="item-main">
                  {p.label}
                  <span className="item-hint">{p.hint}</span>
                </span>
                {p.value === permission && <Check size={14} />}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function Composer({ text, setText }: { text: string; setText: (t: string) => void }) {
  const activeId = useStore((s) => s.activeId);
  const running = useStore((s) => (s.activeId ? !!s.running[s.activeId] : false));
  const cfg = useStore(currentConfig);
  const model = useStore((s) => resolveModel(s, currentConfig(s)));
  const patchConfig = useStore((s) => s.patchConfig);
  const showToast = useStore((s) => s.showToast);
  const totalMemory = useStore((s) => s.sysInfo?.totalMemory);
  const numCtx = useStore((s) => s.settings.numCtx);
  const limitPct = useStore((s) => s.settings.memoryLimitPct);
  const filesOpen = useStore((s) => s.filesOpen);
  const setFilesOpen = useStore((s) => s.setFilesOpen);
  const pending = useStore((s) => s.pendingAttachments);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [dragging, setDragging] = useState(false);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    const fit = () => {
      ta.style.height = "auto";
      if (ta.value) ta.style.height = `${Math.min(ta.scrollHeight, 260)}px`;
    };
    fit();
    const observer = new ResizeObserver(fit);
    if (ta.parentElement) observer.observe(ta.parentElement);
    return () => observer.disconnect();
  }, [text]);

  useEffect(() => {
    taRef.current?.focus();
    setAttachments([]);
  }, [activeId]);

  const addFiles = async (files: File[]) => {
    for (const f of files) {
      try {
        const { attachment, note } = await toAttachment(f);
        setAttachments((prev) => (prev.length >= 10 ? prev : [...prev, attachment]));
        if (note) showToast(note);
      } catch (e) {
        showToast(errorMessage(e), "error");
      }
    }
  };

  const submit = () => {
    const value = text.trim();
    if (running || (!value && !attachments.length)) return;
    if (sendMessage(value, attachments)) {
      setText("");
      setAttachments([]);
    }
  };

  const onPaste = (e: ClipboardEvent) => {
    const files = Array.from(e.clipboardData.files);
    if (files.length) {
      e.preventDefault();
      void addFiles(files);
    }
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    void addFiles(Array.from(e.dataTransfer.files));
  };

  useEffect(() => {
    if (!pending.length) return;
    const taken = useStore.getState().takeAttachments();
    if (taken.length) setAttachments((prev) => [...prev, ...taken].slice(0, 10));
  }, [pending]);

  const agent = cfg.mode === "agent";
  const hasImages = attachments.some((a) => a.kind === "image");
  const hints: string[] = [];
  if (model && agent && model.caps.tools === false) hints.push(`${model.label} can't use tools, so agent mode won't work with it. Pick a model with the wrench icon.`);
  if (model && hasImages && model.caps.vision === false) hints.push(`${model.label} can't see images. Pick a model with the eye icon.`);
  if (model?.providerId === "ollama" && model.size && totalMemory) {
    const need = estimateMemory(model.size, numCtx);
    if (limitPct > 0 && need > (totalMemory * limitPct) / 100) {
      hints.push(`${model.label} needs about ${formatBytes(need)} of memory, over your ${limitPct}% limit (${formatBytes((totalMemory * limitPct) / 100)}). It won't be loaded — choose a smaller model or adjust Settings → Memory use.`);
    } else if (need > totalMemory * 0.9) {
      hints.push(`${model.label} needs about ${formatBytes(need)} of memory — nearly all this computer has (${formatBytes(totalMemory)}). It may be very slow.`);
    }
  }

  return (
    <div className="composer-wrap">
      {hints.length > 0 && (
        <div className="composer-hints">
          {hints.map((h) => (
            <div key={h}>{h}</div>
          ))}
        </div>
      )}
      <div
        className={cx("composer", dragging && "dragging")}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
      >
        {attachments.length > 0 && (
          <div className="attachments">
            {attachments.map((a) => (
              <div key={a.id} className="attachment">
                {a.kind === "image" ? <img src={`data:${a.mime};base64,${a.data}`} alt={a.name} /> : <FileText size={16} />}
                <span className="attachment-name">{a.name}</span>
                <button type="button" className="attachment-x" aria-label={`Remove ${a.name}`} onClick={() => setAttachments((p) => p.filter((x) => x.id !== a.id))}>
                  <X size={12} />
                </button>
              </div>
            ))}
          </div>
        )}
        <textarea
          ref={taRef}
          value={text}
          rows={1}
          placeholder={agent ? "Describe a task for the agent…" : "Ask anything…"}
          onChange={(e) => setText(e.target.value)}
          onPaste={onPaste}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <div className="composer-row">
          <input
            ref={fileRef}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              void addFiles(Array.from(e.target.files ?? []));
              e.target.value = "";
            }}
          />
          <IconButton label="Attach images, documents or text files" onClick={() => fileRef.current?.click()}>
            <Paperclip size={16} />
          </IconButton>
          <ModelPicker />
          <div className="segmented small" role="tablist" aria-label="Mode">
            <button type="button" role="tab" aria-selected={!agent} className={cx("segment", !agent && "active")} onClick={() => patchConfig({ mode: "chat" })} title="Just talk">
              <MessageSquare size={13} /> Chat
            </button>
            <button type="button" role="tab" aria-selected={agent} className={cx("segment", agent && "active")} onClick={() => patchConfig({ mode: "agent" })} title="Let the model read and edit files and run commands in this chat's files">
              <Bot size={13} /> Agent
            </button>
          </div>
          <SystemPromptEditor />
          <button
            type="button"
            className={cx("chip toggle", filesOpen && "on")}
            aria-pressed={filesOpen}
            onClick={() => setFilesOpen(!filesOpen)}
            title={cfg.workspace && !cfg.workspaceManaged ? `Files in ${cfg.workspace}` : "This chat's files"}
          >
            <FolderOpen size={14} />
            <span className="chip-text">{cfg.workspace && !cfg.workspaceManaged ? baseName(cfg.workspace) : "Files"}</span>
          </button>
          {agent && <PermissionPicker />}
          <button
            type="button"
            className={cx("chip toggle", cfg.webAccess && "on")}
            aria-pressed={cfg.webAccess}
            onClick={() => patchConfig({ webAccess: !cfg.webAccess })}
            title={cfg.webAccess ? "Web search is on: the model may send search queries to the internet" : "Let the model search the web and read pages"}
          >
            <Globe size={14} />
            <span className="chip-text">Web</span>
          </button>
          <span className="spacer" />
          {running ? (
            <button type="button" className="send-btn stop" onClick={() => activeId && stop(activeId)} title="Stop" aria-label="Stop">
              <Square size={14} fill="currentColor" />
            </button>
          ) : (
            <button type="button" className="send-btn" onClick={submit} disabled={!text.trim() && !attachments.length} title="Send (Enter)" aria-label="Send">
              <ArrowUp size={17} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
