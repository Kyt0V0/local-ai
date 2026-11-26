import { create } from "zustand";
import { native, storage } from "./bridge";
import { PRESETS, isLocal, listModels } from "./providers";
import type {
  Artifact,
  Attachment,
  VaultStatus,
  ConvConfig,
  Conversation,
  DownloadState,
  LoadedModel,
  MemoryInfo,
  Message,
  ModelInfo,
  PendingApproval,
  Provider,
  Settings,
  SystemInfo,
} from "./types";
import { errorMessage, uid } from "./util";

export type View = "chat" | "models" | "settings";
export type ModelsTab = "installed" | "import" | "providers";

export interface ProviderStatus {
  state: "loading" | "ok" | "error";
  error?: string;
}

function providerFromPreset(presetId: string): Provider {
  const p = PRESETS.find((x) => x.id === presetId)!;
  return { id: presetId === "ollama" ? "ollama" : uid(), presetId, name: p.name, kind: p.kind, baseUrl: p.baseUrl, apiKey: "", enabled: true };
}

const DEFAULT_SETTINGS: Settings = {
  theme: "system",
  providers: [providerFromPreset("ollama")],
  customInstructions: "",
  memoryEnabled: true,
  previewNetwork: false,
  memory: [],
  temperature: null,
  maxTokens: null,
  numCtx: 8192,
  sidebarCollapsed: false,
  keepAlive: "5m",
  memoryLimitPct: 80,
};

const DEFAULT_DRAFT: ConvConfig = { mode: "chat", permission: "ask", webAccess: false };

interface State {
  ready: boolean;
  vault: VaultStatus | null;
  loadError: string | null;
  settings: Settings;
  conversations: Record<string, Conversation>;
  activeId: string | null;
  draft: ConvConfig;
  view: View;
  modelsTab: ModelsTab;
  models: ModelInfo[];
  providerStatus: Record<string, ProviderStatus>;
  running: Record<string, boolean>;
  streaming: Record<string, string>;
  approvals: PendingApproval[];
  toolRunning: Record<string, boolean>;
  downloads: Record<string, DownloadState>;
  artifact: Artifact | null;
  filesOpen: boolean;
  pendingAttachments: Attachment[];
  sysInfo: SystemInfo | null;
  mem: MemoryInfo | null;
  loaded: LoadedModel[];
  toast: { text: string; kind: "info" | "error" } | null;

  init(): Promise<void>;
  unlockVault(password?: string): Promise<void>;
  setVault(vault: VaultStatus): void;
  retryLoad(): Promise<void>;
  startFresh(): Promise<void>;
  setView(view: View, tab?: ModelsTab): void;
  showToast(text: string, kind?: "info" | "error"): void;
  updateSettings(patch: Partial<Settings>): void;
  addProvider(presetId: string): Provider;
  updateProvider(id: string, patch: Partial<Provider>): void;
  removeProvider(id: string): void;
  refreshModels(providerId?: string): Promise<void>;

  newChat(): void;
  selectConversation(id: string): void;
  createConversation(title: string): Conversation;
  patchConversation(id: string, patch: Partial<Conversation>): void;
  deleteConversation(id: string): void;
  deleteAllConversations(): void;
  patchConfig(patch: Partial<ConvConfig>): void;
  setMessages(convId: string, fn: (messages: Message[]) => Message[]): void;
  appendMessage(convId: string, message: Message): void;
  patchMessage(convId: string, msgId: string, patch: Partial<Message>): void;

  setRunning(convId: string, on: boolean): void;
  setStreaming(convId: string, msgId: string | null): void;
  setToolRunning(callId: string, on: boolean): void;
  addApproval(a: PendingApproval): void;
  removeApproval(callId: string): void;
  setDownload(name: string, d: DownloadState | null): void;
  setArtifact(a: Artifact | null): void;
  setFilesOpen(on: boolean): void;
  queueAttachments(list: Attachment[]): void;
  takeAttachments(): Attachment[];
  addMemory(text: string): void;
  setMemoryState(mem: MemoryInfo | null, loaded: LoadedModel[]): void;
}


const convTimers = new Map<string, ReturnType<typeof setTimeout>>();
let settingsTimer: ReturnType<typeof setTimeout> | null = null;

function persistConversation(id: string, delay = 600): void {
  const prev = convTimers.get(id);
  if (prev) clearTimeout(prev);
  convTimers.set(
    id,
    setTimeout(() => {
      convTimers.delete(id);
      const conv = useStore.getState().conversations[id];
      if (conv) void storage.write(`conv-${id}`, conv).catch((e) => console.error("save failed", e));
    }, delay),
  );
}

export function flushConversation(id: string): void {
  persistConversation(id, 0);
}

function persistSettings(): void {
  if (!useStore.getState().ready) return;
  if (settingsTimer) clearTimeout(settingsTimer);
  settingsTimer = setTimeout(() => {
    void storage.write("settings", useStore.getState().settings).catch((e) => console.error("save failed", e));
  }, 300);
}

export async function flushSaves(): Promise<void> {
  const writes: Promise<void>[] = [];
  for (const [id, timer] of convTimers) {
    clearTimeout(timer);
    const conv = useStore.getState().conversations[id];
    if (conv) writes.push(storage.write(`conv-${id}`, conv));
  }
  convTimers.clear();
  if (settingsTimer) {
    clearTimeout(settingsTimer);
    settingsTimer = null;
    writes.push(storage.write("settings", useStore.getState().settings));
  }
  await Promise.all(writes);
}

async function loadSaved(set: (patch: Partial<State>) => void): Promise<void> {
  let saved: Partial<Settings> | null;
  try {
    saved = await storage.readChecked<Partial<Settings>>("settings");
  } catch (e) {
    set({ loadError: errorMessage(e) });
    return;
  }
  const settings: Settings = { ...DEFAULT_SETTINGS, ...(saved ?? {}) };
  if (!Array.isArray(settings.providers) || !settings.providers.some((p) => p.id === "ollama")) {
    settings.providers = [providerFromPreset("ollama"), ...(Array.isArray(settings.providers) ? settings.providers : [])];
  }
  if (!Array.isArray(settings.memory)) settings.memory = [];

  const conversations: Record<string, Conversation> = {};
  const names = await storage.list().catch(() => [] as string[]);
  await Promise.all(
    names
      .filter((n) => n.startsWith("conv-"))
      .map(async (n) => {
        const c = await storage.read<Conversation>(n).catch(() => null);
        if (c && c.id && Array.isArray(c.messages)) conversations[c.id] = c;
      }),
  );
  set({ settings, conversations, ready: true, loadError: null });
  void native.systemInfo().then((sysInfo) => set({ sysInfo })).catch(() => {});
  void useStore.getState().refreshModels();
}

let initStarted = false;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
const refreshSeq: Record<string, number> = {};

export const useStore = create<State>((set, get) => ({
  ready: false,
  vault: null,
  loadError: null,
  settings: DEFAULT_SETTINGS,
  conversations: {},
  activeId: null,
  draft: DEFAULT_DRAFT,
  view: "chat",
  modelsTab: "installed",
  models: [],
  providerStatus: {},
  running: {},
  streaming: {},
  approvals: [],
  toolRunning: {},
  downloads: {},
  artifact: null,
  filesOpen: false,
  pendingAttachments: [],
  sysInfo: null,
  mem: null,
  loaded: [],
  toast: null,

  async init() {
    if (initStarted) return;
    initStarted = true;
    const vault = await native.vaultStatus().catch((e): VaultStatus => ({ locked: true, mode: "file", error: errorMessage(e) }));
    set({ vault });
    if (!vault.locked) await loadSaved(set);
  },

  async unlockVault(password) {
    const vault = password === undefined ? await native.vaultStatus() : await native.vaultUnlock(password);
    set({ vault });
    if (!vault.locked && !get().ready) await loadSaved(set);
  },

  setVault(vault) {
    set({ vault });
  },

  async retryLoad() {
    if (!get().ready) await loadSaved(set);
  },

  async startFresh() {
    if (get().ready) return;
    await storage.setAside("settings");
    await loadSaved(set);
  },

  setView(view, tab) {
    set(tab ? { view, modelsTab: tab } : { view });
  },

  showToast(text, kind = "info") {
    if (toastTimer) clearTimeout(toastTimer);
    set({ toast: { text, kind } });
    toastTimer = setTimeout(() => set({ toast: null }), kind === "error" ? 7000 : 3500);
  },

  updateSettings(patch) {
    set((s) => ({ settings: { ...s.settings, ...patch } }));
    persistSettings();
  },

  addProvider(presetId) {
    const provider = providerFromPreset(presetId);
    set((s) => ({ settings: { ...s.settings, providers: [...s.settings.providers, provider] } }));
    persistSettings();
    return provider;
  },

  updateProvider(id, patch) {
    set((s) => ({
      settings: { ...s.settings, providers: s.settings.providers.map((p) => (p.id === id ? { ...p, ...patch } : p)) },
    }));
    persistSettings();
  },

  removeProvider(id) {
    if (id === "ollama") return;
    set((s) => {
      const providerStatus = { ...s.providerStatus };
      delete providerStatus[id];
      return {
        settings: { ...s.settings, providers: s.settings.providers.filter((p) => p.id !== id) },
        models: s.models.filter((m) => m.providerId !== id),
        providerStatus,
      };
    });
    persistSettings();
  },

  async refreshModels(providerId) {
    const targets = get().settings.providers.filter((p) => (providerId ? p.id === providerId : true));
    await Promise.all(
      targets.map(async (p) => {
        const seq = (refreshSeq[p.id] = (refreshSeq[p.id] ?? 0) + 1);
        if (!p.enabled) {
          set((s) => {
            const providerStatus = { ...s.providerStatus };
            delete providerStatus[p.id];
            return { models: s.models.filter((m) => m.providerId !== p.id), providerStatus };
          });
          return;
        }
        set((s) => ({ providerStatus: { ...s.providerStatus, [p.id]: { state: "loading" } } }));
        try {
          if (p.kind !== "ollama" && !isLocal(p) && !p.apiKey.trim()) throw new Error("Add an API key to use this provider.");
          const found = await listModels(p);
          if (refreshSeq[p.id] !== seq) return;
          set((s) => ({
            models: [...s.models.filter((m) => m.providerId !== p.id), ...found],
            providerStatus: { ...s.providerStatus, [p.id]: { state: "ok" } },
          }));
        } catch (e) {
          if (refreshSeq[p.id] !== seq) return;
          set((s) => ({
            models: s.models.filter((m) => m.providerId !== p.id),
            providerStatus: { ...s.providerStatus, [p.id]: { state: "error", error: errorMessage(e) } },
          }));
        }
      }),
    );
  },

  newChat() {
    const prev = get().activeId ? get().conversations[get().activeId!] : null;
    set((s) => ({
      activeId: null,
      view: "chat",
      artifact: null,
      draft: prev
        ? {
            model: prev.model,
            mode: prev.mode,
            permission: prev.permission,
            webAccess: prev.webAccess,
            ...(prev.workspace && !prev.workspaceManaged ? { workspace: prev.workspace } : {}),
          }
        : s.draft,
    }));
  },

  selectConversation(id) {
    if (get().conversations[id]) set({ activeId: id, view: "chat", artifact: null });
  },

  createConversation(title) {
    const now = Date.now();
    const conv: Conversation = { ...get().draft, id: uid(), title, createdAt: now, updatedAt: now, messages: [] };
    set((s) => ({ conversations: { ...s.conversations, [conv.id]: conv }, activeId: conv.id, draft: { ...s.draft, systemPrompt: undefined } }));
    persistConversation(conv.id);
    return conv;
  },

  patchConversation(id, patch) {
    set((s) => {
      const conv = s.conversations[id];
      if (!conv) return s;
      return { conversations: { ...s.conversations, [id]: { ...conv, ...patch } } };
    });
    persistConversation(id);
  },

  deleteConversation(id) {
    const gone = get().conversations[id];
    if (gone?.workspaceManaged && gone.workspace) {
      const folder = gone.workspace;
      void native
        .discardWorkspace(id)
        .then((removed) => {
          if (!removed) get().showToast(`That chat's files were kept in ${folder}`);
        })
        .catch(() => {});
    }
    const timer = convTimers.get(id);
    if (timer) clearTimeout(timer);
    convTimers.delete(id);
    set((s) => {
      const conversations = { ...s.conversations };
      delete conversations[id];
      return { conversations, activeId: s.activeId === id ? null : s.activeId };
    });
    void storage.remove(`conv-${id}`).catch(() => {});
  },

  deleteAllConversations() {
    const ids = Object.keys(get().conversations).filter((id) => !get().running[id]);
    for (const id of ids) get().deleteConversation(id);
  },

  patchConfig(patch) {
    const { activeId } = get();
    if (activeId) get().patchConversation(activeId, patch);
    else set((s) => ({ draft: { ...s.draft, ...patch } }));
    if (patch.model) get().updateSettings({ lastModel: patch.model });
  },

  setMessages(convId, fn) {
    set((s) => {
      const conv = s.conversations[convId];
      if (!conv) return s;
      return { conversations: { ...s.conversations, [convId]: { ...conv, messages: fn(conv.messages), updatedAt: Date.now() } } };
    });
    persistConversation(convId);
  },

  appendMessage(convId, message) {
    get().setMessages(convId, (ms) => [...ms, message]);
  },

  patchMessage(convId, msgId, patch) {
    set((s) => {
      const conv = s.conversations[convId];
      if (!conv) return s;
      return {
        conversations: {
          ...s.conversations,
          [convId]: { ...conv, messages: conv.messages.map((m) => (m.id === msgId ? { ...m, ...patch } : m)) },
        },
      };
    });
    persistConversation(convId, 1500);
  },

  setRunning(convId, on) {
    set((s) => {
      const running = { ...s.running };
      if (on) running[convId] = true;
      else delete running[convId];
      return { running };
    });
  },

  setStreaming(convId, msgId) {
    set((s) => {
      const streaming = { ...s.streaming };
      if (msgId) streaming[convId] = msgId;
      else delete streaming[convId];
      return { streaming };
    });
  },

  setToolRunning(callId, on) {
    set((s) => {
      const toolRunning = { ...s.toolRunning };
      if (on) toolRunning[callId] = true;
      else delete toolRunning[callId];
      return { toolRunning };
    });
  },

  addApproval(a) {
    set((s) => ({ approvals: [...s.approvals, a] }));
  },

  removeApproval(callId) {
    set((s) => ({ approvals: s.approvals.filter((a) => a.call.id !== callId) }));
  },

  setDownload(name, d) {
    set((s) => {
      const downloads = { ...s.downloads };
      if (d) downloads[name] = d;
      else delete downloads[name];
      return { downloads };
    });
  },

  setArtifact(artifact) {
    set(artifact ? { artifact, filesOpen: false } : { artifact });
  },

  setFilesOpen(on) {
    set(on ? { filesOpen: true, artifact: null } : { filesOpen: false });
  },

  queueAttachments(list) {
    set((s) => ({ pendingAttachments: [...s.pendingAttachments, ...list] }));
  },

  takeAttachments() {
    const list = get().pendingAttachments;
    if (list.length) set({ pendingAttachments: [] });
    return list;
  },

  setMemoryState(mem, loaded) {
    set({ mem, loaded });
  },

  addMemory(text) {
    const clean = text.trim();
    if (!clean) return;
    const { memory } = get().settings;
    if (memory.some((m) => m.text.toLowerCase() === clean.toLowerCase())) return;
    get().updateSettings({ memory: [...memory, { id: uid(), text: clean, createdAt: Date.now() }] });
  },
}));


export function currentConfig(s: State): ConvConfig {
  return (s.activeId && s.conversations[s.activeId]) || s.draft;
}

export function resolveModel(s: Pick<State, "models" | "settings">, cfg: ConvConfig): ModelInfo | undefined {
  const find = (ref?: { providerId: string; model: string }) =>
    ref ? s.models.find((m) => m.providerId === ref.providerId && m.id === ref.model) : undefined;
  return find(cfg.model) ?? find(s.settings.lastModel) ?? s.models.find((m) => m.providerId === "ollama") ?? s.models[0];
}

export function providerById(s: Pick<State, "settings">, id: string): Provider | undefined {
  return s.settings.providers.find((p) => p.id === id);
}
