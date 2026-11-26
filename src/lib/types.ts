export type ProviderKind = "ollama" | "openai" | "anthropic";

export interface Provider {
  id: string;
  presetId: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  apiKey: string;
  enabled: boolean;
}

export interface ModelCaps {
  tools?: boolean;
  vision?: boolean;
  thinking?: boolean;
}

export interface ModelInfo {
  providerId: string;
  id: string;
  label: string;
  size?: number;
  params?: string;
  quant?: string;
  caps: ModelCaps;
}

export interface ModelRef {
  providerId: string;
  model: string;
}

export interface Attachment {
  id: string;
  name: string;
  kind: "image" | "text";
  mime: string;
  data: string;
  size: number;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  parseError?: string;
}

export interface Stats {
  promptTokens?: number;
  outputTokens?: number;
  tokensPerSec?: number;
}

export interface Message {
  id: string;
  role: "user" | "assistant" | "tool";
  content: string;
  createdAt: number;
  thinking?: string;
  thinkingMs?: number;
  attachments?: Attachment[];
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  denied?: boolean;
  model?: string;
  stats?: Stats;
  error?: string;
  notice?: string;
  stopped?: boolean;
}

export type Mode = "chat" | "agent";
export type Permission = "ask" | "edits" | "auto";

export interface ConvConfig {
  model?: ModelRef;
  mode: Mode;
  permission: Permission;
  workspace?: string;
  workspaceManaged?: boolean;
  systemPrompt?: string;
  webAccess: boolean;
}

export interface Conversation extends ConvConfig {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  pinned?: boolean;
  messages: Message[];
  allowedTools?: string[];
}

export interface MemoryItem {
  id: string;
  text: string;
  createdAt: number;
}

export interface Settings {
  theme: "system" | "light" | "dark";
  providers: Provider[];
  lastModel?: ModelRef;
  customInstructions: string;
  memoryEnabled: boolean;
  previewNetwork: boolean;
  memory: MemoryItem[];
  temperature: number | null;
  maxTokens: number | null;
  numCtx: number;
  sidebarCollapsed: boolean;
  keepAlive: string;
  memoryLimitPct: number;
}

export interface MemoryInfo {
  total: number;
  used: number;
  available: number;
}

export interface LoadedModel {
  name: string;
  size: number;
}

export interface VaultStatus {
  locked: boolean;
  mode: "keychain" | "file" | "password" | "browser";
  error?: string | null;
}

export interface PendingApproval {
  convId: string;
  call: ToolCall;
}

export interface DownloadState {
  name: string;
  kind: "pull" | "import";
  status: string;
  completed: number;
  total: number;
  error?: string;
  done?: boolean;
}

export interface FileEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
}

export interface Artifact {
  title: string;
  lang: string;
  code: string;
}

export interface SystemInfo {
  totalMemory: number;
  cpuCount: number;
  os: string;
  arch: string;
}
