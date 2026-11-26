import { Asterisk, Boxes, MessageSquarePlus, PanelLeft, Pin, PinOff, Search, Settings as SettingsIcon, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { useStore } from "../lib/store";
import type { Conversation } from "../lib/types";
import { cx, dateGroup, formatBytes } from "../lib/util";
import { useMemoryMonitor } from "./MemoryPanel";
import { ConfirmButton, IconButton, ProgressBar, Spinner } from "./ui";

const GROUP_ORDER = ["Pinned", "Today", "Yesterday", "Previous 7 days", "Previous 30 days", "Older"];

export function Sidebar({ searchRef }: { searchRef: React.RefObject<HTMLInputElement> }) {
  const conversations = useStore((s) => s.conversations);
  const activeId = useStore((s) => s.activeId);
  const view = useStore((s) => s.view);
  const running = useStore((s) => s.running);
  const approvals = useStore((s) => s.approvals);
  const downloads = useStore((s) => s.downloads);
  const ollama = useStore((s) => s.providerStatus["ollama"]);
  const modelCount = useStore((s) => s.models.length);
  const loadedBytes = useStore((s) => s.loaded.reduce((n, m) => n + m.size, 0));
  useMemoryMonitor();
  const { newChat, selectConversation, deleteConversation, patchConversation, setView, updateSettings } = useStore.getState();
  const [query, setQuery] = useState("");

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = Object.values(conversations)
      .filter((c) => !q || c.title.toLowerCase().includes(q) || c.messages.some((m) => m.role !== "tool" && m.content.toLowerCase().includes(q)))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const map = new Map<string, Conversation[]>();
    for (const c of list) {
      const g = c.pinned ? "Pinned" : dateGroup(c.updatedAt);
      map.set(g, [...(map.get(g) ?? []), c]);
    }
    return GROUP_ORDER.filter((g) => map.has(g)).map((g) => ({ name: g, items: map.get(g)! }));
  }, [conversations, query]);

  const activeDownloads = Object.values(downloads).filter((d) => !d.done && !d.error);

  return (
    <aside className="sidebar">
      <div className="sidebar-top" data-tauri-drag-region>
        <span className="brand" data-tauri-drag-region>
          <span className="brand-mark" aria-hidden>
            <Asterisk size={16} strokeWidth={3} />
          </span>
          Local AI
        </span>
        <IconButton label="Hide sidebar" onClick={() => updateSettings({ sidebarCollapsed: true })}>
          <PanelLeft size={17} />
        </IconButton>
      </div>

      <button type="button" className="new-chat" onClick={newChat}>
        <MessageSquarePlus size={16} />
        New chat
      </button>

      <nav className="nav">
        <button type="button" className={cx("nav-item", view === "models" && "active")} onClick={() => setView("models")}>
          <Boxes size={16} />
          Models
          {activeDownloads.length > 0 && <span className="nav-badge">{activeDownloads.length}</span>}
        </button>
        <button type="button" className={cx("nav-item", view === "settings" && "active")} onClick={() => setView("settings")}>
          <SettingsIcon size={16} />
          Settings
        </button>
      </nav>

      <div className="search">
        <Search size={14} />
        <input ref={searchRef} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search chats" aria-label="Search chats" />
      </div>

      <div className="conv-list">
        {groups.length === 0 && <div className="conv-empty">{query ? "No chats match your search." : "Your chats will appear here."}</div>}
        {groups.map((g) => (
          <div key={g.name}>
            <div className="conv-group">{g.name}</div>
            {g.items.map((c) => (
              <div
                key={c.id}
                role="button"
                tabIndex={0}
                className={cx("conv-item", view === "chat" && c.id === activeId && "active")}
                onClick={() => selectConversation(c.id)}
                onKeyDown={(e) => e.key === "Enter" && selectConversation(c.id)}
              >
                <span className="conv-title">{c.title || "Untitled chat"}</span>
                {approvals.some((a) => a.convId === c.id) ? (
                  <span className="conv-flag" title="Waiting for your approval" />
                ) : (
                  running[c.id] && <Spinner size={12} />
                )}
                <span className="conv-actions">
                  <button
                    type="button"
                    title={c.pinned ? "Unpin" : "Pin"}
                    onClick={(e) => {
                      e.stopPropagation();
                      patchConversation(c.id, { pinned: !c.pinned });
                    }}
                  >
                    {c.pinned ? <PinOff size={13} /> : <Pin size={13} />}
                  </button>
                  {!running[c.id] && (
                    <ConfirmButton onConfirm={() => deleteConversation(c.id)} confirmLabel="Delete?" title="Delete chat">
                      <Trash2 size={13} />
                    </ConfirmButton>
                  )}
                </span>
              </div>
            ))}
          </div>
        ))}
      </div>

      {activeDownloads.length > 0 && (
        <button type="button" className="sidebar-downloads" onClick={() => setView("models", "installed")}>
          {activeDownloads.slice(0, 2).map((d) => (
            <div key={d.name} className="mini-download">
              <span className="mini-download-name">{d.name}</span>
              <ProgressBar completed={d.completed} total={d.total} />
            </div>
          ))}
        </button>
      )}

      <button type="button" className="sidebar-status" onClick={() => setView("models", "installed")}>
        <span className={cx("status-dot", ollama?.state === "ok" ? "ok" : ollama?.state === "loading" ? "loading" : "off")} />
        {ollama?.state === "ok" ? "Ollama running" : ollama?.state === "loading" ? "Checking Ollama…" : "Ollama not running"}
        <span className="spacer" />
        {loadedBytes > 0 ? `${formatBytes(loadedBytes)} loaded` : `${modelCount} model${modelCount === 1 ? "" : "s"}`}
      </button>
    </aside>
  );
}
