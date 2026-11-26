import {
  AlertTriangle,
  ArrowDown,
  Brain,
  ChevronRight,
  Cloud,
  Download,
  FileText,
  Info,
  PanelLeft,
  Pencil,
  Play,
  RefreshCw,
  Share,
} from "lucide-react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { editAndResend, regenerate } from "../lib/agent";
import { isTauri, native } from "../lib/bridge";
import { resolveModel, currentConfig, useStore } from "../lib/store";
import type { Conversation, Message } from "../lib/types";
import { cx, errorMessage } from "../lib/util";
import { Composer } from "./Composer";
import { CopyButton, Markdown } from "./Markdown";
import { ToolCard } from "./ToolCard";
import { IconButton, Spinner } from "./ui";

function Thinking({ text, ms, active }: { text: string; ms?: number; active: boolean }) {
  const [open, setOpen] = useState(false);
  const label = active ? "Thinking…" : ms ? `Thought for ${Math.max(1, Math.round(ms / 1000))}s` : "Thought process";
  return (
    <div className={cx("thinking", active && "active")}>
      <button type="button" className="thinking-head" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <Brain size={14} />
        <span>{label}</span>
        <ChevronRight size={14} className={cx("chev", open && "open")} />
      </button>
      {open && <div className="thinking-body">{text.trim()}</div>}
    </div>
  );
}

const UserMessage = memo(function UserMessage({ convId, message, canEdit }: { convId: string; message: Message; canEdit: boolean }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(message.content);
  if (editing) {
    return (
      <div className="msg user editing">
        <textarea autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} rows={Math.min(12, draft.split("\n").length + 1)} />
        <div className="edit-actions">
          <button type="button" className="btn ghost" onClick={() => setEditing(false)}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={!draft.trim()}
            onClick={() => {
              setEditing(false);
              editAndResend(convId, message.id, draft.trim());
            }}
          >
            Send
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="msg user">
      {message.attachments && message.attachments.length > 0 && (
        <div className="msg-attachments">
          {message.attachments.map((a) =>
            a.kind === "image" ? (
              <img key={a.id} src={`data:${a.mime};base64,${a.data}`} alt={a.name} />
            ) : (
              <span key={a.id} className="file-pill">
                <FileText size={13} />
                {a.name}
              </span>
            ),
          )}
        </div>
      )}
      {message.content && <div className="bubble">{message.content}</div>}
      <div className="msg-actions">
        <CopyButton text={message.content} />
        {canEdit && (
          <button
            type="button"
            className="mini-btn"
            onClick={() => {
              setDraft(message.content);
              setEditing(true);
            }}
          >
            <Pencil size={13} />
            Edit
          </button>
        )}
      </div>
    </div>
  );
});

const AssistantMessage = memo(function AssistantMessage({
  convId,
  message,
  results,
  streaming,
  convRunning,
  showHeader,
  isLastOfTurn,
  canRegenerate,
  turnText,
}: {
  convId: string;
  message: Message;
  results: Map<string, Message>;
  streaming: boolean;
  convRunning: boolean;
  showHeader: boolean;
  isLastOfTurn: boolean;
  canRegenerate: boolean;
  turnText: string;
}) {
  const approvals = useStore((s) => s.approvals);
  const toolRunning = useStore((s) => s.toolRunning);
  const waiting = streaming && !message.content && !message.thinking && !message.toolCalls?.length;
  const stats = message.stats;
  return (
    <div className="msg assistant">
      {showHeader && message.model && <div className="msg-model">{message.model}</div>}
      {message.thinking && <Thinking text={message.thinking} ms={message.thinkingMs} active={streaming && message.thinkingMs === undefined} />}
      {waiting && (
        <div className="waiting">
          <span className="dot" />
          <span className="dot" />
          <span className="dot" />
        </div>
      )}
      {message.content && <Markdown text={message.content} />}
      {message.toolCalls?.map((call) => (
        <ToolCard
          key={call.id}
          call={call}
          result={results.get(call.id)}
          running={!!toolRunning[call.id]}
          awaitingApproval={approvals.some((a) => a.call.id === call.id)}
          convRunning={convRunning}
        />
      ))}
      {message.notice && (
        <div className="note">
          <Info size={14} />
          <span>{message.notice}</span>
        </div>
      )}
      {message.error && (
        <div className="note error">
          <AlertTriangle size={14} />
          <span>{message.error}</span>
        </div>
      )}
      {message.stopped && <div className="stopped">Stopped</div>}
      {isLastOfTurn && !convRunning && (
        <div className="msg-actions">
          {turnText && <CopyButton text={turnText} />}
          {canRegenerate && (
            <button type="button" className="mini-btn" onClick={() => regenerate(convId)}>
              <RefreshCw size={13} />
              Retry
            </button>
          )}
          {stats?.outputTokens ? (
            <span className="stats">
              {stats.outputTokens} tokens{stats.tokensPerSec ? ` · ${stats.tokensPerSec.toFixed(1)}/s` : ""}
            </span>
          ) : null}
        </div>
      )}
    </div>
  );
});

function Messages({ conv }: { conv: Conversation }) {
  const running = useStore((s) => !!s.running[conv.id]);
  const streamingId = useStore((s) => s.streaming[conv.id]);
  const { messages } = conv;

  const results = useMemo(() => {
    const map = new Map<string, Message>();
    for (const m of messages) if (m.role === "tool" && m.toolCallId) map.set(m.toolCallId, m);
    return map;
  }, [messages]);

  const lastUserIndex = useMemo(() => {
    let last = -1;
    messages.forEach((m, i) => {
      if (m.role === "user") last = i;
    });
    return last;
  }, [messages]);

  return (
    <>
      {messages.map((m, i) => {
        if (m.role === "tool") return null;
        if (m.role === "user") return <UserMessage key={m.id} convId={conv.id} message={m} canEdit={!running} />;
        let prev = i - 1;
        while (prev >= 0 && messages[prev].role === "tool") prev--;
        const showHeader = prev < 0 || messages[prev].role === "user";
        let next = i + 1;
        while (next < messages.length && messages[next].role === "tool") next++;
        const isLastOfTurn = next >= messages.length || messages[next].role === "user";
        let turnText = "";
        if (isLastOfTurn) {
          let start = i;
          while (start > 0 && messages[start - 1].role !== "user") start--;
          turnText = messages
            .slice(start, i + 1)
            .filter((x) => x.role === "assistant" && x.content)
            .map((x) => x.content)
            .join("\n\n");
        }
        return (
          <AssistantMessage
            key={m.id}
            convId={conv.id}
            message={m}
            results={results}
            streaming={streamingId === m.id}
            convRunning={running}
            showHeader={showHeader}
            isLastOfTurn={isLastOfTurn}
            canRegenerate={i > lastUserIndex && lastUserIndex >= 0}
            turnText={turnText}
          />
        );
      })}
    </>
  );
}

function EmptyState() {
  const models = useStore((s) => s.models);
  const ollama = useStore((s) => s.providerStatus["ollama"]);
  const ollamaEnabled = useStore((s) => s.settings.providers.find((p) => p.id === "ollama")?.enabled ?? false);
  const setView = useStore((s) => s.setView);
  const refreshModels = useStore((s) => s.refreshModels);
  const showToast = useStore((s) => s.showToast);
  const [starting, setStarting] = useState(false);
  const anyLoading = useStore((s) => Object.values(s.providerStatus).some((p) => p.state === "loading"));

  const startOllama = async () => {
    setStarting(true);
    try {
      await native.startOllama();
      for (let i = 0; i < 12; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        await refreshModels("ollama");
        if (useStore.getState().providerStatus["ollama"]?.state === "ok") break;
      }
      if (useStore.getState().providerStatus["ollama"]?.state !== "ok") showToast("Ollama did not start in time. Try opening it yourself.", "error");
    } catch (e) {
      showToast(errorMessage(e), "error");
    } finally {
      setStarting(false);
    }
  };

  if (models.length === 0) {
    const down = ollamaEnabled && ollama?.state === "error";
    return (
      <div className="empty">
        <h1>Welcome to Local AI</h1>
        <p className="empty-sub">A private workspace for AI models that run on your own computer — or any API you connect.</p>
        {anyLoading && !down ? (
          <div className="setup-card">
            <Spinner /> Looking for models on this computer…
          </div>
        ) : (
          <div className="setup-grid">
            {down ? (
              <div className="setup-card col">
                <strong>Ollama isn't running</strong>
                <span>Local AI uses Ollama to run models locally. Start it, or install it if you haven't yet.</span>
                <div className="setup-actions">
                  {isTauri && (
                    <button type="button" className="btn primary" onClick={startOllama} disabled={starting}>
                      {starting ? <Spinner /> : <Play size={14} />} Start Ollama
                    </button>
                  )}
                  <button type="button" className="btn" onClick={() => void native.openExternal("https://ollama.com/download")}>
                    Get Ollama
                  </button>
                  <button type="button" className="btn ghost" onClick={() => void refreshModels()}>
                    <RefreshCw size={14} /> Check again
                  </button>
                </div>
              </div>
            ) : (
              <div className="setup-card col">
                <strong>Download your first model</strong>
                <span>Download one by name or from Hugging Face. It downloads once and then works offline.</span>
                <div className="setup-actions">
                  <button type="button" className="btn primary" onClick={() => setView("models", "import")}>
                    <Download size={14} /> Get a model
                  </button>
                </div>
              </div>
            )}
            <div className="setup-card col">
              <strong>Or connect an API</strong>
              <span>Use OpenAI, Anthropic, Gemini, OpenRouter, LM Studio and more with your own key or local server.</span>
              <div className="setup-actions">
                <button type="button" className="btn" onClick={() => setView("models", "providers")}>
                  <Cloud size={14} /> Add a provider
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="empty">
      <h1>Type Something</h1>
    </div>
  );
}

function conversationMarkdown(conv: Conversation): string {
  const lines: string[] = [`# ${conv.title}`, ""];
  for (const m of conv.messages) {
    if (m.role === "user") lines.push("## You", "", m.content, "");
    else if (m.role === "assistant") {
      if (m.content) lines.push(`## ${m.model ?? "Assistant"}`, "", m.content, "");
      for (const c of m.toolCalls ?? []) lines.push(`> Tool: \`${c.name}\` ${JSON.stringify(c.args)}`, "");
    }
  }
  return lines.join("\n");
}

export function ChatView() {
  const conv = useStore((s) => (s.activeId ? s.conversations[s.activeId] : null));
  const collapsed = useStore((s) => s.settings.sidebarCollapsed);
  const updateSettings = useStore((s) => s.updateSettings);
  const patchConversation = useStore((s) => s.patchConversation);
  const showToast = useStore((s) => s.showToast);
  const model = useStore((s) => resolveModel(s, currentConfig(s)));
  const [text, setText] = useState("");
  const [atBottom, setAtBottom] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const convId = conv?.id ?? null;

  useEffect(() => {
    setText("");
    stick.current = true;
    setAtBottom(true);
  }, [convId]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  });

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    stick.current = near;
    setAtBottom(near);
  };

  const exportChat = async () => {
    if (!conv) return;
    try {
      const safe = conv.title.replace(/[^\w\- ]+/g, "").trim() || "chat";
      if (await native.saveText(`${safe}.md`, conversationMarkdown(conv))) showToast("Chat exported.");
    } catch (e) {
      showToast(errorMessage(e), "error");
    }
  };

  return (
    <div className="chat">
      <header className="topbar" data-tauri-drag-region>
        {collapsed && (
          <IconButton label="Show sidebar" onClick={() => updateSettings({ sidebarCollapsed: false })}>
            <PanelLeft size={17} />
          </IconButton>
        )}
        {conv ? (
          <input
            className="title-input"
            value={conv.title}
            aria-label="Chat title"
            onChange={(e) => patchConversation(conv.id, { title: e.target.value })}
            onBlur={(e) => !e.target.value.trim() && patchConversation(conv.id, { title: "Untitled chat" })}
          />
        ) : (
          <span className="title-static" data-tauri-drag-region>
            New chat
          </span>
        )}
        <span className="spacer" data-tauri-drag-region />
        {model && <span className="topbar-model">{model.label}</span>}
        {conv && conv.messages.length > 0 && (
          <IconButton label="Export chat as Markdown" onClick={exportChat}>
            <Share size={16} />
          </IconButton>
        )}
      </header>
      <div className="scroll" ref={scrollRef} onScroll={onScroll}>
        <div className="column">{conv && conv.messages.length > 0 ? <Messages conv={conv} /> : <EmptyState />}</div>
      </div>
      <div className="composer-dock">
        {!atBottom && (
          <button
            type="button"
            className="to-bottom"
            aria-label="Scroll to latest"
            onClick={() => {
              const el = scrollRef.current;
              if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
              stick.current = true;
            }}
          >
            <ArrowDown size={16} />
          </button>
        )}
        <div className="column">
          <Composer text={text} setText={setText} />
        </div>
      </div>
    </div>
  );
}
