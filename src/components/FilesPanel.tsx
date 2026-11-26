import { ArrowLeft, CornerLeftUp, File as FileIcon, Folder, FolderInput, FolderSearch, Paperclip, Plus, RefreshCw, Undo2, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { isTauri, native } from "../lib/bridge";
import { currentConfig, useStore } from "../lib/store";
import type { FileEntry } from "../lib/types";
import { ensureWorkspace } from "../lib/workspace";
import { baseName, errorMessage, formatBytes, uid } from "../lib/util";
import { CopyButton } from "./Markdown";
import { IconButton, Spinner } from "./ui";

function parentOf(dir: string): string {
  const cut = dir.lastIndexOf("/");
  return cut < 0 ? "." : dir.slice(0, cut);
}

export function FilesPanel() {
  const workspace = useStore((s) => currentConfig(s).workspace);
  const managed = useStore((s) => currentConfig(s).workspaceManaged);
  const messageCount = useStore((s) => (s.activeId ? (s.conversations[s.activeId]?.messages.length ?? 0) : 0));
  const toolsBusy = useStore((s) => Object.keys(s.toolRunning).length);
  const patchConfig = useStore((s) => s.patchConfig);
  const setFilesOpen = useStore((s) => s.setFilesOpen);
  const queueAttachments = useStore((s) => s.queueAttachments);
  const showToast = useStore((s) => s.showToast);
  const [dir, setDir] = useState(".");
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ path: string; text: string } | null>(null);

  useEffect(() => {
    setDir(".");
    setPreview(null);
  }, [workspace]);

  const load = useCallback(async () => {
    if (!workspace || !isTauri) {
      setEntries([]);
      setError(null);
      return;
    }
    try {
      setEntries(await native.fsEntries(workspace, dir));
      setError(null);
    } catch (e) {
      setEntries([]);
      setError(errorMessage(e));
    }
  }, [workspace, dir]);

  useEffect(() => {
    void load();
  }, [load, messageCount, toolsBusy]);

  const guard = async (fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      showToast(errorMessage(e), "error");
    }
  };

  const addFiles = () =>
    guard(async () => {
      const picked = await native.pickFiles();
      if (!picked.length) return;
      const folder = workspace ?? (await ensureWorkspace());
      const added = await native.fsImport(folder, workspace ? dir : ".", picked);
      showToast(added.length === 1 ? `Added ${baseName(added[0])}` : `Added ${added.length} files`);
      await load();
    });

  const chooseFolder = () =>
    guard(async () => {
      const folder = await native.pickFolder();
      if (folder) patchConfig({ workspace: folder, workspaceManaged: false });
    });

  const openFile = (entry: FileEntry) =>
    guard(async () => {
      if (!workspace) return;
      setBusy(entry.path);
      try {
        setPreview({ path: entry.path, text: await native.fsRead(workspace, entry.path) });
      } finally {
        setBusy(null);
      }
    });

  const attach = (entry: FileEntry) =>
    guard(async () => {
      if (!workspace) return;
      setBusy(entry.path);
      try {
        const text = await native.fsRead(workspace, entry.path);
        queueAttachments([{ id: uid(), name: entry.name, kind: "text", mime: "text/plain", data: text, size: entry.size }]);
        showToast(`Attached ${entry.name} to your message`);
      } finally {
        setBusy(null);
      }
    });

  const title = !workspace || managed ? "Chat files" : baseName(workspace);

  return (
    <aside className="artifact files">
      <header className="artifact-head">
        {preview ? (
          <IconButton label="Back to files" onClick={() => setPreview(null)}>
            <ArrowLeft size={16} />
          </IconButton>
        ) : (
          <Folder size={16} className="muted" />
        )}
        <strong className="files-title" title={preview ? preview.path : (workspace ?? undefined)}>
          {preview ? baseName(preview.path) : title}
        </strong>
        <span className="spacer" />
        {preview ? (
          <CopyButton text={preview.text} />
        ) : (
          <>
            <IconButton label="Add files" onClick={addFiles}>
              <Plus size={16} />
            </IconButton>
            {workspace && (
              <>
                <IconButton label="Refresh" onClick={() => void load()}>
                  <RefreshCw size={15} />
                </IconButton>
                <IconButton label="Show this folder on your computer" onClick={() => guard(() => native.reveal(workspace))}>
                  <FolderSearch size={16} />
                </IconButton>
              </>
            )}
          </>
        )}
        <IconButton label="Close files" onClick={() => setFilesOpen(false)}>
          <X size={16} />
        </IconButton>
      </header>

      {preview ? (
        <pre className="artifact-code files-preview">{preview.text}</pre>
      ) : (
        <>
          <div className="files-body">
            {!isTauri ? (
              <p className="files-empty">Chat files need the Local AI desktop app.</p>
            ) : !workspace ? (
              <div className="files-empty">
                <p>
                  <strong>No files in this chat yet.</strong>
                </p>
                <p>Add files to give this chat its own folder. In agent mode the assistant can read, create and edit files there, including PDFs and Office documents.</p>
                <button type="button" className="btn" onClick={addFiles}>
                  <Plus size={14} /> Add files
                </button>
              </div>
            ) : error ? (
              <p className="files-empty">{error}</p>
            ) : (
              <>
                {dir !== "." && (
                  <button type="button" className="file-row" onClick={() => setDir(parentOf(dir))}>
                    <CornerLeftUp size={15} className="muted" />
                    <span className="file-name muted">{dir}</span>
                  </button>
                )}
                {entries.length === 0 && <p className="files-empty">This folder is empty.</p>}
                {entries.map((entry) => (
                  <div key={entry.path} className="file-row">
                    <button type="button" className="file-main" onClick={() => (entry.isDir ? setDir(entry.path) : void openFile(entry))} title={entry.isDir ? "Open folder" : "Preview"}>
                      {busy === entry.path ? <Spinner size={15} /> : entry.isDir ? <Folder size={15} className="muted" /> : <FileIcon size={15} className="muted" />}
                      <span className="file-name">{entry.name}</span>
                      {!entry.isDir && <span className="file-size">{formatBytes(entry.size)}</span>}
                    </button>
                    {!entry.isDir && (
                      <IconButton label="Attach to your message" onClick={() => void attach(entry)}>
                        <Paperclip size={14} />
                      </IconButton>
                    )}
                  </div>
                ))}
              </>
            )}
          </div>
          {isTauri && (
            <footer className="files-foot">
              <button type="button" className="mini-btn" onClick={chooseFolder} title="Work in a folder that already exists on your computer">
                <FolderInput size={13} /> {workspace && !managed ? "Change folder" : "Use a folder on my computer"}
              </button>
              {workspace && !managed && (
                <button type="button" className="mini-btn" onClick={() => patchConfig({ workspace: undefined, workspaceManaged: undefined })} title="Go back to a private folder for this chat only">
                  <Undo2 size={13} /> Use this chat's own folder
                </button>
              )}
            </footer>
          )}
        </>
      )}
    </aside>
  );
}
