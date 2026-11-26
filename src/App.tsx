import { useEffect, useRef } from "react";
import { stop } from "./lib/agent";
import { isTauri } from "./lib/bridge";
import { useStore } from "./lib/store";
import { cx, isMac } from "./lib/util";
import { ArtifactPanel } from "./components/ArtifactPanel";
import { ChatView } from "./components/ChatView";
import { FilesPanel } from "./components/FilesPanel";
import { LoadErrorScreen, LockScreen } from "./components/LockScreen";
import { ModelsView } from "./components/ModelsView";
import { SettingsView } from "./components/SettingsView";
import { Sidebar } from "./components/Sidebar";

export default function App() {
  const ready = useStore((s) => s.ready);
  const locked = useStore((s) => s.vault?.locked ?? false);
  const loadError = useStore((s) => s.loadError);
  const view = useStore((s) => s.view);
  const theme = useStore((s) => s.settings.theme);
  const collapsed = useStore((s) => s.settings.sidebarCollapsed);
  const artifact = useStore((s) => s.artifact);
  const filesOpen = useStore((s) => s.filesOpen);
  const toast = useStore((s) => s.toast);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void useStore.getState().init();
  }, []);

  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      document.documentElement.dataset.theme = theme === "system" ? (media.matches ? "dark" : "light") : theme;
    };
    apply();
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [theme]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = useStore.getState();
      if (e.key === "Escape" && s.view === "chat" && s.activeId && s.running[s.activeId]) {
        stop(s.activeId);
        return;
      }
      if (!(isMac ? e.metaKey : e.ctrlKey) || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key === "n") {
        e.preventDefault();
        s.newChat();
      } else if (key === "k") {
        e.preventDefault();
        if (s.settings.sidebarCollapsed) s.updateSettings({ sidebarCollapsed: false });
        setTimeout(() => searchRef.current?.focus(), 0);
      } else if (key === "b") {
        e.preventDefault();
        s.updateSettings({ sidebarCollapsed: !s.settings.sidebarCollapsed });
      } else if (key === ",") {
        e.preventDefault();
        s.setView("settings");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (!ready) return locked ? <LockScreen /> : loadError ? <LoadErrorScreen /> : <div className="boot" />;

  return (
    <div className={cx("app", isTauri && isMac && "mac-overlay", collapsed && "sidebar-collapsed")}>
      {!collapsed && <Sidebar searchRef={searchRef} />}
      <main className="main">{view === "chat" ? <ChatView /> : view === "models" ? <ModelsView /> : <SettingsView />}</main>
      {artifact && view === "chat" && <ArtifactPanel />}
      {filesOpen && !artifact && view === "chat" && <FilesPanel />}
      {toast && (
        <div className={cx("toast", toast.kind)} role="status">
          {toast.text}
        </div>
      )}
    </div>
  );
}
