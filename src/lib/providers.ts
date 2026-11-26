
import { HttpError, extractError, httpJson, httpStream, isTauri, readAll, type HttpRes } from "./bridge";
import type { Message, ModelCaps, ModelInfo, Provider, ProviderKind, Stats, ToolCall } from "./types";
import { uid } from "./util";

export interface Preset {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  local: boolean;
  keyUrl?: string;
  blurb: string;
}

export const PRESETS: Preset[] = [
  { id: "ollama", name: "Ollama", kind: "ollama", baseUrl: "http://localhost:11434", local: true, blurb: "Runs open models on this computer. Recommended." },
  { id: "lmstudio", name: "LM Studio", kind: "openai", baseUrl: "http://localhost:1234/v1", local: true, blurb: "Start the local server in LM Studio's Developer tab." },
  { id: "llamacpp", name: "llama.cpp server", kind: "openai", baseUrl: "http://localhost:8080/v1", local: true, blurb: "Any GGUF served with llama-server." },
  { id: "jan", name: "Jan", kind: "openai", baseUrl: "http://localhost:1337/v1", local: true, blurb: "Enable the local API server in Jan's settings." },
  { id: "openai", name: "OpenAI", kind: "openai", baseUrl: "https://api.openai.com/v1", local: false, keyUrl: "https://platform.openai.com/api-keys", blurb: "GPT models through the OpenAI API." },
  { id: "anthropic", name: "Anthropic", kind: "anthropic", baseUrl: "https://api.anthropic.com", local: false, keyUrl: "https://console.anthropic.com/settings/keys", blurb: "Claude models through the Anthropic API." },
  { id: "gemini", name: "Google Gemini", kind: "openai", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", local: false, keyUrl: "https://aistudio.google.com/apikey", blurb: "Gemini models through Google AI Studio." },
  { id: "openrouter", name: "OpenRouter", kind: "openai", baseUrl: "https://openrouter.ai/api/v1", local: false, keyUrl: "https://openrouter.ai/keys", blurb: "Hundreds of models behind one key." },
  { id: "groq", name: "Groq", kind: "openai", baseUrl: "https://api.groq.com/openai/v1", local: false, keyUrl: "https://console.groq.com/keys", blurb: "Very fast hosted open models." },
  { id: "mistral", name: "Mistral", kind: "openai", baseUrl: "https://api.mistral.ai/v1", local: false, keyUrl: "https://console.mistral.ai/api-keys", blurb: "Mistral's hosted models." },
  { id: "deepseek", name: "DeepSeek", kind: "openai", baseUrl: "https://api.deepseek.com/v1", local: false, keyUrl: "https://platform.deepseek.com/api_keys", blurb: "DeepSeek chat and reasoning models." },
  { id: "xai", name: "xAI", kind: "openai", baseUrl: "https://api.x.ai/v1", local: false, keyUrl: "https://console.x.ai", blurb: "Grok models through the xAI API." },
  { id: "together", name: "Together AI", kind: "openai", baseUrl: "https://api.together.xyz/v1", local: false, keyUrl: "https://api.together.ai/settings/api-keys", blurb: "Hosted open models." },
  { id: "custom", name: "Custom (OpenAI-compatible)", kind: "openai", baseUrl: "http://localhost:8000/v1", local: true, blurb: "vLLM, text-generation-webui, KoboldCpp, a remote server — anything that speaks the OpenAI API." },
];

export function presetOf(p: Provider): Preset | undefined {
  return PRESETS.find((x) => x.id === p.presetId);
}

export function isLocal(p: Provider): boolean {
  try {
    const host = new URL(p.baseUrl).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "0.0.0.0";
  } catch {
    return presetOf(p)?.local ?? false;
  }
}

function base(p: Provider): string {
  return p.baseUrl.trim().replace(/\/+$/, "");
}

function authHeaders(p: Provider): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json" };
  const key = p.apiKey.trim();
  if (p.kind === "anthropic") {
    h["x-api-key"] = key;
    h["anthropic-version"] = "2023-06-01";
    if (!isTauri) h["anthropic-dangerous-direct-browser-access"] = "true";
  } else if (key) {
    h["Authorization"] = `Bearer ${key}`;
  }
  return h;
}

function friendly(p: Provider, e: unknown): Error {
  if (e instanceof HttpError) {
    if (e.status === 401 || e.status === 403) {
      return new HttpError(e.status, `${p.name} rejected the API key (${e.message}). Check it under Models → Providers.`, e.bodyText);
    }
    return new HttpError(e.status, `${p.name}: ${e.message}`, e.bodyText);
  }
  return e instanceof Error ? e : new Error(String(e));
}


const NOT_CHAT = /embed|whisper|tts|dall-e|moderation|rerank|transcribe|text-to-speech|imagen|veo|aqa|babbage|davinci-00|realtime|audio|gpt-image|sora/i;

interface OllamaTag {
  name: string;
  size?: number;
  details?: { parameter_size?: string; quantization_level?: string };
  capabilities?: string[];
}

function ollamaCaps(list: string[] | undefined): ModelCaps {
  if (!list) return {};
  return { tools: list.includes("tools"), vision: list.includes("vision"), thinking: list.includes("thinking") };
}

export async function listModels(p: Provider, signal?: AbortSignal): Promise<ModelInfo[]> {
  try {
    if (p.kind === "ollama") {
      const data = await httpJson<{ models?: OllamaTag[] }>({ url: `${base(p)}/api/tags`, timeoutSecs: 15 }, signal);
      const tags = data.models ?? [];
      const out = await Promise.all(
        tags.map(async (t): Promise<ModelInfo | null> => {
          let caps = t.capabilities;
          if (!caps) {
            try {
              const show = await httpJson<{ capabilities?: string[] }>(
                { url: `${base(p)}/api/show`, method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: t.name }), timeoutSecs: 15 },
                signal,
              );
              caps = show.capabilities;
            } catch {
            }
          }
          if (caps && !caps.includes("completion")) return null;
          return {
            providerId: p.id,
            id: t.name,
            label: t.name,
            size: t.size,
            params: t.details?.parameter_size,
            quant: t.details?.quantization_level,
            caps: ollamaCaps(caps),
          };
        }),
      );
      return out.filter((m): m is ModelInfo => m !== null).sort((a, b) => a.id.localeCompare(b.id));
    }
    if (p.kind === "anthropic") {
      const data = await httpJson<{ data?: { id: string; display_name?: string }[] }>(
        { url: `${base(p)}/v1/models?limit=100`, headers: authHeaders(p), timeoutSecs: 20 },
        signal,
      );
      return (data.data ?? []).map((m) => ({
        providerId: p.id,
        id: m.id,
        label: m.display_name || m.id,
        caps: { tools: true, vision: true },
      }));
    }
    const data = await httpJson<{ data?: { id: string }[] } | { id: string }[]>(
      { url: `${base(p)}/models`, headers: authHeaders(p), timeoutSecs: 20 },
      signal,
    );
    const items = Array.isArray(data) ? data : (data.data ?? []);
    return items
      .filter((m) => m && typeof m.id === "string" && !NOT_CHAT.test(m.id))
      .map((m) => ({ providerId: p.id, id: m.id, label: m.id.replace(/^models\//, ""), caps: {} }))
      .sort((a, b) => a.label.localeCompare(b.label));
  } catch (e) {
    throw friendly(p, e);
  }
}


export type Delta =
  | { type: "text" | "thinking"; text: string }
  | { type: "tool_call"; call: ToolCall }
  | { type: "usage"; stats: Stats }
  | { type: "notice"; text: string };

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ChatRequest {
  provider: Provider;
  model: string;
  caps: ModelCaps;
  system: string;
  messages: Message[];
  tools?: ToolDef[];
  temperature: number | null;
  maxTokens: number | null;
  numCtx: number;
  keepAlive?: string;
  signal?: AbortSignal;
}

export class ThinkSplitter {
  private buf = "";
  private inThink = false;

  feed(text: string): Delta[] {
    this.buf += text;
    const out: Delta[] = [];
    for (;;) {
      const tag = this.inThink ? "</think>" : "<think>";
      const i = this.buf.indexOf(tag);
      if (i >= 0) {
        if (i > 0) out.push({ type: this.inThink ? "thinking" : "text", text: this.buf.slice(0, i) });
        this.buf = this.buf.slice(i + tag.length);
        this.inThink = !this.inThink;
        continue;
      }
      let keep = 0;
      for (let k = Math.min(tag.length - 1, this.buf.length); k > 0; k--) {
        if (tag.startsWith(this.buf.slice(-k))) {
          keep = k;
          break;
        }
      }
      const emit = this.buf.slice(0, this.buf.length - keep);
      if (emit) out.push({ type: this.inThink ? "thinking" : "text", text: emit });
      this.buf = this.buf.slice(this.buf.length - keep);
      return out;
    }
  }

  flush(): Delta[] {
    const rest = this.buf;
    this.buf = "";
    return rest ? [{ type: this.inThink ? "thinking" : "text", text: rest }] : [];
  }
}

async function* lines(body: AsyncGenerator<string, void, void>): AsyncGenerator<string> {
  let buf = "";
  for await (const chunk of body) {
    buf += chunk;
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, "");
      buf = buf.slice(i + 1);
      if (line) yield line;
    }
  }
  if (buf.trim()) yield buf;
}

async function* sseData(body: AsyncGenerator<string, void, void>): AsyncGenerator<string> {
  for await (const line of lines(body)) {
    if (line.startsWith("data:")) yield line.slice(5).trim();
  }
}

async function open(p: Provider, url: string, body: unknown, signal?: AbortSignal): Promise<HttpRes> {
  const res = await httpStream({ url, method: "POST", headers: authHeaders(p), body: JSON.stringify(body) }, signal);
  if (res.status < 200 || res.status >= 300) {
    const text = await readAll(res, 20_000);
    throw friendly(p, new HttpError(res.status, extractError(text, res.status), text));
  }
  return res;
}

export function normalizeHistory(messages: Message[]): Message[] {
  const out: Message[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === "tool") continue;
    if (m.role === "assistant") {
      const calls = m.toolCalls ?? [];
      if (!m.content.trim() && calls.length === 0) continue;
      out.push(m);
      if (calls.length) {
        const results = new Map<string, Message>();
        for (let j = i + 1; j < messages.length && messages[j].role === "tool"; j++) {
          const t = messages[j];
          if (t.toolCallId) results.set(t.toolCallId, t);
        }
        for (const c of calls) {
          out.push(
            results.get(c.id) ?? {
              id: uid(),
              role: "tool",
              content: "The tool call was cancelled before it finished.",
              createdAt: m.createdAt,
              toolCallId: c.id,
              toolName: c.name,
              isError: true,
            },
          );
        }
      }
      continue;
    }
    out.push(m);
  }
  return out;
}
function userText(m: Message): string {
  const files = (m.attachments ?? []).filter((a) => a.kind === "text");
  if (!files.length) return m.content;
  const blocks = files.map((f) => `<file name="${f.name}">\n${f.data}\n</file>`).join("\n\n");
  return `${blocks}\n\n${m.content}`;
}
function images(m: Message) {
  return (m.attachments ?? []).filter((a) => a.kind === "image");
}
async function* ollamaChat(req: ChatRequest, tools?: ToolDef[]): AsyncGenerator<Delta> {
  const messages: Record<string, unknown>[] = [];
  if (req.system) messages.push({ role: "system", content: req.system });
  for (const m of normalizeHistory(req.messages)) {
    if (m.role === "user") {
      const imgs = images(m).map((a) => a.data);
      messages.push({ role: "user", content: userText(m), ...(imgs.length ? { images: imgs } : {}) });
    } else if (m.role === "assistant") {
      messages.push({
        role: "assistant",
        content: m.content,
        ...(m.toolCalls?.length
          ? { tool_calls: m.toolCalls.map((c) => ({ function: { name: c.name, arguments: c.args } })) }
          : {}),
      });
    } else {
      messages.push({ role: "tool", content: m.content, tool_name: m.toolName });
    }
  }
  const options: Record<string, unknown> = { num_ctx: req.numCtx };
  if (req.temperature != null) options.temperature = req.temperature;
  if (req.maxTokens != null) options.num_predict = req.maxTokens;
  const body: Record<string, unknown> = { model: req.model, messages, stream: true, options };
  if (tools?.length) body.tools = tools.map((t) => ({ type: "function", function: t }));
  if (req.caps.thinking) body.think = true;
  if (req.keepAlive) body.keep_alive = /^-?\d+$/.test(req.keepAlive) ? Number(req.keepAlive) : req.keepAlive;
  const res = await open(req.provider, `${base(req.provider)}/api/chat`, body, req.signal);
  const splitter = new ThinkSplitter();
  for await (const line of lines(res.body)) {
    let j: any;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    if (j.error) throw new Error(`${req.provider.name}: ${j.error}`);
    const msg = j.message;
    if (msg?.thinking) yield { type: "thinking", text: msg.thinking };
    if (msg?.content) yield* splitter.feed(msg.content);
    for (const tc of msg?.tool_calls ?? []) {
      const fn = tc.function ?? {};
      let args = fn.arguments ?? {};
      let parseError: string | undefined;
      if (typeof args === "string") {
        try {
          args = args.trim() ? JSON.parse(args) : {};
        } catch {
          parseError = args;
          args = {};
        }
      }
      yield { type: "tool_call", call: { id: uid(), name: String(fn.name ?? ""), args, parseError } };
    }
    if (j.done) {
      yield* splitter.flush();
      const stats: Stats = { promptTokens: j.prompt_eval_count, outputTokens: j.eval_count };
      if (j.eval_count && j.eval_duration) stats.tokensPerSec = j.eval_count / (j.eval_duration / 1e9);
      yield { type: "usage", stats };
    }
  }
  yield* splitter.flush();
}
async function* openaiChat(req: ChatRequest, tools?: ToolDef[]): AsyncGenerator<Delta> {
  const messages: Record<string, unknown>[] = [];
  if (req.system) messages.push({ role: "system", content: req.system });
  for (const m of normalizeHistory(req.messages)) {
    if (m.role === "user") {
      const imgs = images(m);
      messages.push({
        role: "user",
        content: imgs.length
          ? [
              { type: "text", text: userText(m) },
              ...imgs.map((a) => ({ type: "image_url", image_url: { url: `data:${a.mime};base64,${a.data}` } })),
            ]
          : userText(m),
      });
    } else if (m.role === "assistant") {
      messages.push({
        role: "assistant",
        content: m.content || null,
        ...(m.toolCalls?.length
          ? {
              tool_calls: m.toolCalls.map((c) => ({
                id: c.id,
                type: "function",
                function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
              })),
            }
          : {}),
      });
    } else {
      messages.push({ role: "tool", tool_call_id: m.toolCallId, content: m.content });
    }
  }
  const body: Record<string, unknown> = { model: req.model, messages, stream: true };
  if (tools?.length) body.tools = tools.map((t) => ({ type: "function", function: t }));
  if (req.temperature != null) body.temperature = req.temperature;
  if (req.maxTokens != null) {
    const key = /api\.openai\.com/.test(req.provider.baseUrl) ? "max_completion_tokens" : "max_tokens";
    body[key] = req.maxTokens;
  }
  const res = await open(req.provider, `${base(req.provider)}/chat/completions`, body, req.signal);
  const splitter = new ThinkSplitter();
  const calls: { id: string; name: string; args: string }[] = [];
  const slotByIndex = new Map<number, number>();
  for await (const data of sseData(res.body)) {
    if (data === "[DONE]") break;
    let j: any;
    try {
      j = JSON.parse(data);
    } catch {
      continue;
    }
    if (j.error) throw new Error(`${req.provider.name}: ${j.error.message ?? JSON.stringify(j.error)}`);
    const delta = j.choices?.[0]?.delta;
    if (delta) {
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (typeof reasoning === "string" && reasoning) yield { type: "thinking", text: reasoning };
      if (typeof delta.content === "string" && delta.content) yield* splitter.feed(delta.content);
      const tcs: any[] = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
      tcs.forEach((tc, i) => {
        const index: number = typeof tc.index === "number" ? tc.index : i;
        let slot = slotByIndex.get(index);
        if (slot !== undefined && tc.id && calls[slot].id && calls[slot].id !== tc.id) slot = undefined;
        if (slot === undefined) {
          slot = calls.length;
          calls.push({ id: "", name: "", args: "" });
          slotByIndex.set(index, slot);
        }
        const c = calls[slot];
        if (tc.id) c.id = tc.id;
        if (tc.function?.name && !c.name) c.name = tc.function.name;
        const a = tc.function?.arguments;
        if (typeof a === "string") c.args += a;
        else if (a && typeof a === "object") c.args = JSON.stringify(a);
      });
    }
    if (j.usage) {
      const stats: Stats = { promptTokens: j.usage.prompt_tokens, outputTokens: j.usage.completion_tokens };
      if (j.timings?.predicted_per_second) stats.tokensPerSec = j.timings.predicted_per_second;
      yield { type: "usage", stats };
    }
  }
  yield* splitter.flush();
  for (const c of calls) {
    if (!c.name) continue;
    let args: Record<string, unknown> = {};
    let parseError: string | undefined;
    if (c.args.trim()) {
      try {
        const parsed = JSON.parse(c.args);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed;
        else parseError = c.args;
      } catch {
        parseError = c.args;
      }
    }
    yield { type: "tool_call", call: { id: c.id || uid(), name: c.name, args, parseError } };
  }
}
const ANTHROPIC_IMAGE = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const safeId = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, "_");

async function* anthropicChat(req: ChatRequest, tools?: ToolDef[]): AsyncGenerator<Delta> {
  type Block = Record<string, unknown>;
  const messages: { role: "user" | "assistant"; content: Block[] }[] = [];
  const add = (role: "user" | "assistant", blocks: Block[]) => {
    if (!blocks.length) return;
    const last = messages[messages.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else messages.push({ role, content: blocks });
  };
  for (const m of normalizeHistory(req.messages)) {
    if (m.role === "user") {
      const blocks: Block[] = images(m)
        .filter((a) => ANTHROPIC_IMAGE.has(a.mime))
        .map((a) => ({ type: "image", source: { type: "base64", media_type: a.mime, data: a.data } }));
      const text = userText(m);
      if (text.trim()) blocks.push({ type: "text", text });
      else if (!blocks.length) blocks.push({ type: "text", text: "(empty message)" });
      add("user", blocks);
    } else if (m.role === "assistant") {
      const blocks: Block[] = [];
      if (m.content.trim()) blocks.push({ type: "text", text: m.content });
      for (const c of m.toolCalls ?? []) blocks.push({ type: "tool_use", id: safeId(c.id), name: c.name, input: c.args ?? {} });
      add("assistant", blocks);
    } else {
      add("user", [
        { type: "tool_result", tool_use_id: safeId(m.toolCallId ?? ""), content: m.content || "(no output)", is_error: !!m.isError },
      ]);
    }
  }
  const body: Record<string, unknown> = {
    model: req.model,
    max_tokens: req.maxTokens ?? 8192,
    messages,
    stream: true,
  };
  if (req.system) body.system = req.system;
  if (tools?.length) body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
  if (req.temperature != null) body.temperature = Math.min(req.temperature, 1);
  const res = await open(req.provider, `${base(req.provider)}/v1/messages`, body, req.signal);
  const pending = new Map<number, { id: string; name: string; json: string }>();
  const stats: Stats = {};
  for await (const data of sseData(res.body)) {
    let j: any;
    try {
      j = JSON.parse(data);
    } catch {
      continue;
    }
    switch (j.type) {
      case "error":
        throw new Error(`${req.provider.name}: ${j.error?.message ?? "stream error"}`);
      case "message_start":
        stats.promptTokens = j.message?.usage?.input_tokens;
        break;
      case "content_block_start":
        if (j.content_block?.type === "tool_use") {
          pending.set(j.index, { id: j.content_block.id, name: j.content_block.name, json: "" });
        }
        break;
      case "content_block_delta": {
        const d = j.delta ?? {};
        if (d.type === "text_delta" && d.text) yield { type: "text", text: d.text };
        else if (d.type === "thinking_delta" && d.thinking) yield { type: "thinking", text: d.thinking };
        else if (d.type === "input_json_delta") {
          const p = pending.get(j.index);
          if (p) p.json += d.partial_json ?? "";
        }
        break;
      }
      case "content_block_stop": {
        const p = pending.get(j.index);
        if (p) {
          pending.delete(j.index);
          let args: Record<string, unknown> = {};
          let parseError: string | undefined;
          if (p.json.trim()) {
            try {
              args = JSON.parse(p.json);
            } catch {
              parseError = p.json;
            }
          }
          yield { type: "tool_call", call: { id: p.id, name: p.name, args, parseError } };
        }
        break;
      }
      case "message_delta":
        if (j.usage?.output_tokens != null) stats.outputTokens = j.usage.output_tokens;
        break;
    }
  }
  yield { type: "usage", stats };
}
function toolsUnsupported(e: unknown): boolean {
  if (!(e instanceof HttpError)) return false;
  if (![400, 404, 422, 501].includes(e.status)) return false;
  const text = `${e.message} ${e.bodyText}`;
  return /(tool|function)/i.test(text) && /(support|not available|unsupported|no endpoints)/i.test(text);
}
export async function* streamChat(req: ChatRequest): AsyncGenerator<Delta> {
  const run = (tools?: ToolDef[]) =>
    req.provider.kind === "ollama"
      ? ollamaChat(req, tools)
      : req.provider.kind === "anthropic"
        ? anthropicChat(req, tools)
        : openaiChat(req, tools);
  const tools = req.tools?.length ? req.tools : undefined;
  if (!tools) {
    yield* run();
    return;
  }
  const first = run(tools);
  let head: IteratorResult<Delta>;
  try {
    head = await first.next();
  } catch (e) {
    if (!toolsUnsupported(e)) throw e;
    yield { type: "notice", text: `${req.model} can't use tools, so it answered without them. Pick a tool-capable model for agent work.` };
    yield* run();
    return;
  }
  if (head.done) return;
  yield head.value;
  yield* first;
}
