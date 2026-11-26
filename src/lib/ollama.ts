
import { httpJson, httpStream, native, readAll, extractError } from "./bridge";
import { providerById, useStore } from "./store";
import type { LoadedModel } from "./types";
import { errorMessage, isAbort } from "./util";

export function fit(sizeGb: number, totalMemoryBytes: number | undefined): "good" | "tight" | "too-big" | "unknown" {
  if (!totalMemoryBytes) return "unknown";
  const ram = totalMemoryBytes / 1024 ** 3;
  const need = sizeGb * 1.25 + 1.5;
  if (need <= ram * 0.6) return "good";
  if (need <= ram * 0.9) return "tight";
  return "too-big";
}

function ollamaUrl(): string {
  const p = providerById(useStore.getState(), "ollama");
  return (p?.baseUrl ?? "http://localhost:11434").trim().replace(/\/+$/, "");
}

const jobs = new Map<string, AbortController>();

export function cancelDownload(name: string): void {
  jobs.get(name)?.abort();
}

export function dismissDownload(name: string): void {
  if (!jobs.has(name)) useStore.getState().setDownload(name, null);
}

export async function pullModel(name: string): Promise<void> {
  const model = name.trim();
  if (!model || jobs.has(model)) return;
  const store = useStore.getState();
  const controller = new AbortController();
  jobs.set(model, controller);
  const state = { name: model, kind: "pull" as const, status: "Starting…", completed: 0, total: 0 };
  store.setDownload(model, { ...state });
  const layers = new Map<string, { total: number; completed: number }>();
  let lastPaint = 0;
  try {
    const res = await httpStream(
      { url: `${ollamaUrl()}/api/pull`, method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model, stream: true }) },
      controller.signal,
    );
    if (res.status < 200 || res.status >= 300) {
      const text = await readAll(res, 20_000);
      throw new Error(extractError(text, res.status));
    }
    let buf = "";
    let success = false;
    const handle = (line: string) => {
      if (!line.trim()) return;
      let j: any;
      try {
        j = JSON.parse(line);
      } catch {
        return;
      }
      if (j.error) throw new Error(String(j.error));
      if (j.status === "success") success = true;
      if (j.digest && j.total) layers.set(j.digest, { total: j.total, completed: j.completed ?? 0 });
      let total = 0;
      let completed = 0;
      layers.forEach((l) => {
        total += l.total;
        completed += l.completed;
      });
      const status = /^pulling [0-9a-f]{6,}/.test(j.status ?? "") ? "Downloading" : String(j.status ?? "Working…");
      const now = Date.now();
      if (now - lastPaint > 150 || success) {
        lastPaint = now;
        useStore.getState().setDownload(model, { ...state, status: status.charAt(0).toUpperCase() + status.slice(1), completed, total });
      }
    };
    for await (const chunk of res.body) {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        handle(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    }
    handle(buf);
    if (!success) throw new Error("The download ended before it finished. Try again to resume.");
    useStore.getState().setDownload(model, { ...state, status: "Ready", completed: 1, total: 1, done: true });
    await useStore.getState().refreshModels("ollama");
  } catch (e) {
    if (isAbort(e)) useStore.getState().setDownload(model, null);
    else useStore.getState().setDownload(model, { ...state, status: "Failed", error: errorMessage(e) });
  } finally {
    jobs.delete(model);
  }
}

export async function deleteModel(name: string): Promise<void> {
  const res = await httpStream({
    url: `${ollamaUrl()}/api/delete`,
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: name }),
    timeoutSecs: 30,
  });
  const text = await readAll(res, 20_000);
  if (res.status < 200 || res.status >= 300) throw new Error(extractError(text, res.status));
  await useStore.getState().refreshModels("ollama");
}

export async function loadedModels(): Promise<LoadedModel[]> {
  const data = await httpJson<{ models?: { name: string; size?: number }[] }>({ url: `${ollamaUrl()}/api/ps`, timeoutSecs: 10 });
  return (data.models ?? []).map((m) => ({ name: m.name, size: m.size ?? 0 }));
}

export async function unloadModel(name: string): Promise<void> {
  await httpJson({
    url: `${ollamaUrl()}/api/generate`,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: name, keep_alive: 0 }),
    timeoutSecs: 30,
  });
}

export async function unloadAllModels(): Promise<void> {
  for (const m of await loadedModels()) await unloadModel(m.name);
}

export async function refreshMemory(): Promise<void> {
  const store = useStore.getState();
  const ollamaUp = store.providerStatus["ollama"]?.state === "ok";
  const [mem, loaded] = await Promise.all([
    native.memoryInfo().catch(() => null),
    ollamaUp ? loadedModels().catch(() => [] as LoadedModel[]) : Promise.resolve([] as LoadedModel[]),
  ]);
  useStore.getState().setMemoryState(mem, loaded);
}

export function estimateMemory(sizeBytes: number, numCtx: number): number {
  const sizeGb = sizeBytes / 1024 ** 3;
  const scale = Math.min(3, Math.max(0.5, sizeGb / 5));
  return sizeBytes * 1.1 + numCtx * 120 * 1024 * scale;
}
const STAGE_LABEL: Record<string, string> = {
  download: "Downloading",
  verify: "Checking file",
  upload: "Copying into Ollama",
  create: "Finishing up",
};
export function modelNameFrom(fileOrUrl: string): string {
  const file = fileOrUrl.split(/[?#]/)[0].split(/[\\/]/).pop() ?? "";
  const clean = file
    .replace(/\.gguf$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
  return clean || "imported-model";
}
export function validModelName(name: string): boolean {
  return /^[a-z0-9][a-z0-9._-]*(:[a-z0-9][a-z0-9._-]*)?$/i.test(name) && name.length <= 100;
}

export async function importGguf(source: string, name: string): Promise<void> {
  if (jobs.has(name)) return;
  const controller = new AbortController();
  jobs.set(name, controller);
  const state = { name, kind: "import" as const, status: "Starting…", completed: 0, total: 0 };
  useStore.getState().setDownload(name, { ...state });
  try {
    await native.importGguf(
      source.trim(),
      name,
      ollamaUrl(),
      (stage, completed, total) =>
        useStore.getState().setDownload(name, { ...state, status: STAGE_LABEL[stage] ?? stage, completed, total }),
      controller.signal,
    );
    useStore.getState().setDownload(name, { ...state, status: "Ready", completed: 1, total: 1, done: true });
    await useStore.getState().refreshModels("ollama");
  } catch (e) {
    if (isAbort(e)) useStore.getState().setDownload(name, null);
    else useStore.getState().setDownload(name, { ...state, status: "Failed", error: errorMessage(e) });
  } finally {
    jobs.delete(name);
  }
}
export interface HfModel {
  id: string;
  downloads: number;
  likes: number;
}
export interface HfFile {
  name: string;
  size?: number;
  quant?: string;
  pullName: string;
}
export async function hfSearch(query: string, signal?: AbortSignal): Promise<HfModel[]> {
  const url = `https://huggingface.co/api/models?search=${encodeURIComponent(query)}&filter=gguf&sort=downloads&direction=-1&limit=24`;
  const data = await httpJson<{ id: string; downloads?: number; likes?: number }[]>({ url, timeoutSecs: 20 }, signal);
  return data.map((m) => ({ id: m.id, downloads: m.downloads ?? 0, likes: m.likes ?? 0 }));
}
export function quantOf(file: string): string | undefined {
  const m = file.match(/(?:^|[.\-_])((?:IQ|Q)\d+(?:_[A-Z0-9]+)*|F16|F32|BF16)(?=\.gguf$|[.\-_])/i);
  return m?.[1].toUpperCase();
}
export async function hfFiles(repo: string, signal?: AbortSignal): Promise<HfFile[]> {
  const data = await httpJson<{ siblings?: { rfilename: string; size?: number }[] }>(
    { url: `https://huggingface.co/api/models/${repo}?blobs=true`, timeoutSecs: 20 },
    signal,
  );
  const seen = new Set<string>();
  const files: HfFile[] = [];
  for (const s of data.siblings ?? []) {
    const name = s.rfilename;
    if (!/\.gguf$/i.test(name) || /mmproj/i.test(name) || /-\d{5}-of-\d{5}/.test(name)) continue;
    const quant = quantOf(name);
    const pullName = quant ? `hf.co/${repo}:${quant}` : `hf.co/${repo}`;
    if (seen.has(pullName)) continue;
    seen.add(pullName);
    files.push({ name, size: s.size, quant, pullName });
  }
  return files.sort((a, b) => (a.size ?? 0) - (b.size ?? 0));
}
