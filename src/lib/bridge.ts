
import { Channel, invoke } from "@tauri-apps/api/core";
import type { FileEntry, MemoryInfo, SystemInfo, VaultStatus } from "./types";
import { abortError, uid } from "./util";

export const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;


export interface HttpReq {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutSecs?: number;
}

export interface HttpRes {
  status: number;
  headers: Record<string, string>;
  body: AsyncGenerator<string, void, void>;
}

type HttpEvent =
  | { type: "head"; status: number; headers: Record<string, string> }
  | { type: "chunk"; data: string }
  | { type: "end" }
  | { type: "error"; message: string };

function toError(message: string): Error {
  return message === "cancelled" ? abortError() : new Error(message);
}

async function tauriHttp(req: HttpReq, signal?: AbortSignal): Promise<HttpRes> {
  if (signal?.aborted) throw abortError();
  const id = uid();
  const queue: HttpEvent[] = [];
  let wake: (() => void) | null = null;
  let finished = false;

  const push = (ev: HttpEvent) => {
    queue.push(ev);
    const w = wake;
    wake = null;
    w?.();
  };
  const channel = new Channel<HttpEvent>();
  channel.onmessage = push;

  const onAbort = () => void invoke("cancel", { id }).catch(() => {});
  signal?.addEventListener("abort", onAbort);
  const cleanup = () => {
    signal?.removeEventListener("abort", onAbort);
    if (!finished) {
      finished = true;
      void invoke("cancel", { id }).catch(() => {});
    }
  };

  invoke("http_stream", { id, request: req, onEvent: channel }).catch((e) =>
    push({ type: "error", message: String(e) }),
  );

  const next = async (): Promise<HttpEvent> => {
    while (queue.length === 0) await new Promise<void>((r) => (wake = r));
    return queue.shift()!;
  };

  const first = await next();
  if (first.type !== "head") {
    finished = true;
    cleanup();
    throw toError(first.type === "error" ? first.message : "Unexpected response");
  }

  async function* body(): AsyncGenerator<string, void, void> {
    try {
      for (;;) {
        const ev = await next();
        if (ev.type === "chunk") yield ev.data;
        else if (ev.type === "end") {
          finished = true;
          return;
        } else if (ev.type === "error") {
          finished = true;
          throw toError(ev.message);
        }
      }
    } finally {
      cleanup();
    }
  }
  return { status: first.status, headers: first.headers, body: body() };
}

async function browserHttp(req: HttpReq, signal?: AbortSignal): Promise<HttpRes> {
  let res: Response;
  try {
    res = await fetch(req.url, {
      method: req.method ?? "GET",
      headers: req.headers,
      body: req.body,
      signal,
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    let host = req.url;
    try {
      host = new URL(req.url).host;
    } catch {
    }
    throw new Error(`Could not connect to ${host}. Is it running?`);
  }
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => (headers[k] = v));
  async function* body(): AsyncGenerator<string, void, void> {
    if (!res.body) return;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        if (text) yield text;
      }
      const tail = decoder.decode();
      if (tail) yield tail;
    } finally {
      reader.cancel().catch(() => {});
    }
  }
  return { status: res.status, headers, body: body() };
}

export function httpStream(req: HttpReq, signal?: AbortSignal): Promise<HttpRes> {
  return isTauri ? tauriHttp(req, signal) : browserHttp(req, signal);
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public bodyText: string,
  ) {
    super(message);
  }
}

export async function readAll(res: HttpRes, maxChars = 5_000_000): Promise<string> {
  let text = "";
  for await (const chunk of res.body) {
    text += chunk;
    if (text.length > maxChars) break;
  }
  return text;
}

export function extractError(bodyText: string, status: number): string {
  try {
    const j = JSON.parse(bodyText);
    const e = j?.error;
    if (typeof e === "string") return e;
    if (e && typeof e.message === "string") return e.message;
    if (typeof j?.message === "string") return j.message;
    if (Array.isArray(j) && j[0]?.error?.message) return j[0].error.message;
  } catch {
  }
  const trimmed = bodyText.trim();
  if (trimmed && trimmed.length < 300 && !trimmed.startsWith("<")) return trimmed;
  return `Request failed with status ${status}`;
}

export async function httpText(req: HttpReq, signal?: AbortSignal): Promise<string> {
  const res = await httpStream(req, signal);
  const text = await readAll(res);
  if (res.status < 200 || res.status >= 300) {
    throw new HttpError(res.status, extractError(text, res.status), text);
  }
  return text;
}

export async function httpJson<T = unknown>(req: HttpReq, signal?: AbortSignal): Promise<T> {
  const text = await httpText(req, signal);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error("The server sent a response that was not valid JSON.");
  }
}


const LS_PREFIX = "localai:";

export const storage = {
  async read<T>(name: string): Promise<T | null> {
    const raw = isTauri
      ? await invoke<string | null>("store_read", { name })
      : localStorage.getItem(LS_PREFIX + name);
    if (raw == null) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  },
  async readChecked<T>(name: string): Promise<T | null> {
    const raw = isTauri ? await invoke<string | null>("store_read", { name }) : localStorage.getItem(LS_PREFIX + name);
    if (raw == null) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      throw new Error("The saved file is damaged and could not be read.");
    }
  },
  async setAside(name: string): Promise<void> {
    if (isTauri) await invoke("store_set_aside", { name });
    else {
      const raw = localStorage.getItem(LS_PREFIX + name);
      if (raw != null) localStorage.setItem(`${LS_PREFIX}${name}.damaged`, raw);
      localStorage.removeItem(LS_PREFIX + name);
    }
  },
  async write(name: string, value: unknown): Promise<void> {
    const content = JSON.stringify(value);
    if (isTauri) await invoke("store_write", { name, content });
    else localStorage.setItem(LS_PREFIX + name, content);
  },
  async remove(name: string): Promise<void> {
    if (isTauri) await invoke("store_delete", { name });
    else localStorage.removeItem(LS_PREFIX + name);
  },
  async list(): Promise<string[]> {
    if (isTauri) return invoke<string[]>("store_list");
    const names: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith(LS_PREFIX)) names.push(k.slice(LS_PREFIX.length));
    }
    return names;
  },
};


export interface CommandOutput {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  cancelled: boolean;
}

function requireDesktop(): void {
  if (!isTauri) throw new Error("This needs the Local AI desktop app (it is not available in a browser preview).");
}

export const native = {
  fsRead(workspace: string, path: string, offset?: number, limit?: number): Promise<string> {
    requireDesktop();
    return invoke("fs_read", { workspace, path, offset, limit });
  },
  fsWrite(workspace: string, path: string, content: string): Promise<string> {
    requireDesktop();
    return invoke("fs_write", { workspace, path, content });
  },
  fsEdit(workspace: string, path: string, oldString: string, newString: string, replaceAll?: boolean): Promise<string> {
    requireDesktop();
    return invoke("fs_edit", { workspace, path, oldString, newString, replaceAll });
  },
  async vaultStatus(): Promise<VaultStatus> {
    if (!isTauri) return { locked: false, mode: "browser" };
    return invoke("vault_status");
  },
  vaultUnlock(password: string): Promise<VaultStatus> {
    requireDesktop();
    return invoke("vault_unlock", { password });
  },
  vaultSetPassword(current: string | null, next: string | null): Promise<VaultStatus> {
    requireDesktop();
    return invoke("vault_set_password", { current, new: next });
  },
  vaultLock(): Promise<void> {
    requireDesktop();
    return invoke("vault_lock");
  },
  vaultReset(): Promise<void> {
    requireDesktop();
    return invoke("vault_reset");
  },
  fsEntries(workspace: string, path?: string): Promise<FileEntry[]> {
    requireDesktop();
    return invoke("fs_entries", { workspace, path });
  },
  fsImport(workspace: string, path: string, sources: string[]): Promise<string[]> {
    requireDesktop();
    return invoke("fs_import", { workspace, path, sources });
  },
  workspaceFor(id: string): Promise<string> {
    requireDesktop();
    return invoke("workspace_for", { id });
  },
  async discardWorkspace(id: string): Promise<boolean> {
    if (!isTauri) return true;
    return invoke("workspace_discard", { id });
  },
  async extractDocument(fileName: string, bytes: Uint8Array): Promise<{ text: string; truncated: boolean }> {
    if (!isTauri) throw new Error("Reading PDF and Office documents needs the Local AI desktop app.");
    const ext = (/\.([A-Za-z0-9]+)$/.exec(fileName)?.[1] ?? "").toLowerCase();
    try {
      return await invoke("extract_document", bytes, { headers: { "x-file-name": `file.${ext}` } });
    } catch (e) {
      throw new Error(String(e).replace(`file.${ext}`, fileName));
    }
  },
  async pickFiles(): Promise<string[]> {
    requireDesktop();
    const { open } = await import("@tauri-apps/plugin-dialog");
    const picked = await open({ multiple: true, title: "Add files to this chat" });
    if (!picked) return [];
    return Array.isArray(picked) ? picked : [picked];
  },
  async reveal(path: string): Promise<void> {
    requireDesktop();
    const { revealItemInDir } = await import("@tauri-apps/plugin-opener");
    await revealItemInDir(path);
  },
  fsList(workspace: string, path?: string): Promise<string> {
    requireDesktop();
    return invoke("fs_list", { workspace, path });
  },
  fsSearch(workspace: string, pattern?: string, path?: string, glob?: string): Promise<string> {
    requireDesktop();
    return invoke("fs_search", { workspace, pattern, path, glob });
  },
  async runCommand(workspace: string, command: string, timeoutSecs: number, signal?: AbortSignal): Promise<CommandOutput> {
    requireDesktop();
    if (signal?.aborted) throw abortError();
    const id = uid();
    const onAbort = () => void invoke("cancel", { id }).catch(() => {});
    signal?.addEventListener("abort", onAbort);
    try {
      return await invoke<CommandOutput>("run_command", { id, workspace, command, timeoutSecs });
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  },
  async systemInfo(): Promise<SystemInfo | null> {
    if (!isTauri) return null;
    return invoke<SystemInfo>("system_info");
  },
  async memoryInfo(): Promise<MemoryInfo | null> {
    if (!isTauri) return null;
    return invoke<MemoryInfo>("memory_info");
  },
  startOllama(): Promise<string> {
    requireDesktop();
    return invoke("start_ollama");
  },
  async scanLocalGguf(): Promise<{ path: string; name: string; size: number; source: string }[]> {
    if (!isTauri) return [];
    return invoke("scan_local_gguf");
  },
  importGguf(
    source: string,
    name: string,
    ollamaUrl: string,
    onProgress: (stage: string, completed: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    requireDesktop();
    type Ev =
      | { type: "progress"; stage: string; completed: number; total: number }
      | { type: "done" }
      | { type: "error"; message: string };
    return new Promise<void>((resolve, reject) => {
      const id = uid();
      const onAbort = () => void invoke("cancel", { id }).catch(() => {});
      signal?.addEventListener("abort", onAbort);
      const finish = (fn: () => void) => {
        signal?.removeEventListener("abort", onAbort);
        fn();
      };
      const channel = new Channel<Ev>();
      channel.onmessage = (ev) => {
        if (ev.type === "progress") onProgress(ev.stage, ev.completed, ev.total);
        else if (ev.type === "done") finish(resolve);
        else finish(() => reject(toError(ev.message)));
      };
      invoke("import_gguf", { id, source, name, ollamaUrl, onEvent: channel }).catch((e) =>
        finish(() => reject(new Error(String(e)))),
      );
    });
  },
  async pickFolder(): Promise<string | null> {
    requireDesktop();
    const { open } = await import("@tauri-apps/plugin-dialog");
    const picked = await open({ directory: true, multiple: false, title: "Choose a workspace folder" });
    return typeof picked === "string" ? picked : null;
  },
  async pickGguf(): Promise<string | null> {
    requireDesktop();
    const { open } = await import("@tauri-apps/plugin-dialog");
    const picked = await open({
      multiple: false,
      title: "Choose a GGUF model file",
      filters: [{ name: "GGUF model", extensions: ["gguf"] }],
    });
    return typeof picked === "string" ? picked : null;
  },
  async saveText(defaultName: string, content: string): Promise<boolean> {
    if (!isTauri) {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([content], { type: "text/plain" }));
      a.download = defaultName;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      return true;
    }
    const { save } = await import("@tauri-apps/plugin-dialog");
    const path = await save({ defaultPath: defaultName });
    if (!path) return false;
    await invoke("save_text_file", { path, content });
    return true;
  },
  async openExternal(url: string): Promise<void> {
    if (!/^https?:\/\//i.test(url)) return;
    if (!isTauri) {
      window.open(url, "_blank", "noopener");
      return;
    }
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url);
  },
};
