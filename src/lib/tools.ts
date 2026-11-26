
import { httpStream, native, readAll } from "./bridge";
import type { ToolDef } from "./providers";
import { useStore } from "./store";
import type { ConvConfig, Permission, ToolCall } from "./types";
import { errorMessage, isAbort, truncate } from "./util";

export type ToolKind = "read" | "write" | "exec" | "web" | "memory";

interface ToolSpec extends ToolDef {
  kind: ToolKind;
}

const str = (description: string) => ({ type: "string", description });

const SPECS: ToolSpec[] = [
  {
    kind: "read",
    name: "list_directory",
    description: "List the files and folders inside a folder of the workspace.",
    parameters: { type: "object", properties: { path: str("Folder path relative to the workspace. Use \".\" for the workspace root.") }, required: ["path"] },
  },
  {
    kind: "read",
    name: "read_file",
    description: "Read a file from the workspace. Works for text and code, and also returns the text of PDF, Word, Excel, PowerPoint and OpenDocument files. Always read a file before editing it.",
    parameters: {
      type: "object",
      properties: {
        path: str("File path relative to the workspace."),
        offset: { type: "integer", description: "Line number to start from (1-based). Optional." },
        limit: { type: "integer", description: "Maximum number of lines to read. Optional." },
      },
      required: ["path"],
    },
  },
  {
    kind: "read",
    name: "search_files",
    description: "Search the workspace. Give a regex `pattern` to find lines of text, a `glob` (like *.py) to find files by name, or both.",
    parameters: {
      type: "object",
      properties: {
        pattern: str("Text or regular expression to look for inside files. Optional if glob is given."),
        glob: str("File name pattern such as *.ts or src/**/*.py. Optional."),
        path: str("Folder to search in, relative to the workspace. Optional."),
      },
    },
  },
  {
    kind: "write",
    name: "write_file",
    description: "Create a new file or completely replace an existing file with the given content.",
    parameters: { type: "object", properties: { path: str("File path relative to the workspace."), content: str("The full new content of the file.") }, required: ["path", "content"] },
  },
  {
    kind: "write",
    name: "edit_file",
    description: "Edit a file by replacing an exact piece of text with new text. old_string must match the file exactly and be unique unless replace_all is true.",
    parameters: {
      type: "object",
      properties: {
        path: str("File path relative to the workspace."),
        old_string: str("The exact text to replace."),
        new_string: str("The text to put in its place."),
        replace_all: { type: "boolean", description: "Replace every occurrence. Default false." },
      },
      required: ["path", "old_string", "new_string"],
    },
  },
  {
    kind: "exec",
    name: "run_command",
    description: "Run a shell command in the workspace folder and return its output. Use for running tests, builds, git, and scripts. Do not start long-running servers.",
    parameters: {
      type: "object",
      properties: {
        command: str("The shell command to run."),
        timeout_seconds: { type: "integer", description: "Stop the command after this many seconds. Default 120, maximum 600." },
      },
      required: ["command"],
    },
  },
  {
    kind: "web",
    name: "web_search",
    description: "Search the web and return the top results with titles, links and snippets.",
    parameters: { type: "object", properties: { query: str("The search query.") }, required: ["query"] },
  },
  {
    kind: "web",
    name: "web_fetch",
    description: "Download a web page and return its readable text.",
    parameters: { type: "object", properties: { url: str("The full http(s) URL to read.") }, required: ["url"] },
  },
  {
    kind: "memory",
    name: "remember",
    description: "Save a short fact about the user or their preferences so it is available in future conversations. Only use when the user asks you to remember something or shares a lasting preference.",
    parameters: { type: "object", properties: { fact: str("One short sentence to remember.") }, required: ["fact"] },
  },
];

export function toolKind(name: string): ToolKind | undefined {
  return SPECS.find((s) => s.name === name)?.kind;
}

export function toolsFor(cfg: ConvConfig, memoryEnabled: boolean): ToolDef[] {
  const agent = cfg.mode === "agent";
  return SPECS.filter((s) => {
    if (s.kind === "web") return cfg.webAccess;
    if (s.kind === "memory") return agent && memoryEnabled;
    return agent && !!cfg.workspace;
  }).map(({ kind: _kind, ...def }) => def);
}

export function needsApproval(name: string, permission: Permission, allowed: string[] | undefined): boolean {
  if (allowed?.includes(name)) return false;
  const kind = toolKind(name);
  if (kind === "write") return permission === "ask";
  if (kind === "exec") return permission !== "auto";
  return false;
}

export interface ToolOutcome {
  content: string;
  isError: boolean;
}

const argStr = (args: Record<string, unknown>, key: string): string => {
  const v = args[key];
  return typeof v === "string" ? v : v == null ? "" : String(v);
};
const argInt = (args: Record<string, unknown>, key: string): number | undefined => {
  const v = Number(args[key]);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
};


const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15";

export function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (h.includes(":")) return h === "::1" || h === "::" || /^(fe80|fc|fd)/.test(h) || h.startsWith("::ffff:");
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || a === 0 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

const BLOCK_TAGS = new Set(["P", "DIV", "LI", "H1", "H2", "H3", "H4", "H5", "H6", "BR", "TR", "SECTION", "ARTICLE", "PRE", "BLOCKQUOTE", "UL", "OL", "TABLE", "DT", "DD"]);

export function htmlToText(html: string): { title: string; text: string } {
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("script,style,noscript,svg,iframe,nav,footer,form,aside,template").forEach((n) => n.remove());
  const root = doc.querySelector("main, article, [role=main]") ?? doc.body;
  let out = "";
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += node.textContent ?? "";
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    const block = BLOCK_TAGS.has(el.tagName);
    if (block) out += "\n";
    el.childNodes.forEach(walk);
    if (block) out += "\n";
  };
  if (root) walk(root);
  const text = out
    .replace(/[ \t ]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title: doc.title.trim(), text };
}

export function parseSearchResults(html: string): { title: string; url: string; snippet: string }[] {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const results: { title: string; url: string; snippet: string }[] = [];
  doc.querySelectorAll(".result").forEach((r) => {
    const a = r.querySelector("a.result__a");
    if (!a || r.classList.contains("result--ad")) return;
    let url = a.getAttribute("href") ?? "";
    const m = url.match(/[?&]uddg=([^&]+)/);
    if (m) {
      try {
        url = decodeURIComponent(m[1]);
      } catch {
      }
    }
    if (url.startsWith("//")) url = "https:" + url;
    if (!/^https?:\/\//.test(url) || /duckduckgo\.com\/y\.js/.test(url)) return;
    results.push({
      title: (a.textContent ?? "").trim(),
      url,
      snippet: (r.querySelector(".result__snippet")?.textContent ?? "").trim(),
    });
  });
  return results.slice(0, 8);
}

async function webSearch(query: string, signal?: AbortSignal): Promise<string> {
  if (!query.trim()) throw new Error("No search query given.");
  const res = await httpStream(
    {
      url: `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
      headers: { "User-Agent": BROWSER_UA, Accept: "text/html" },
      timeoutSecs: 20,
    },
    signal,
  );
  const html = await readAll(res, 1_000_000);
  const results = parseSearchResults(html);
  if (!results.length) {
    throw new Error("The search returned no results (the search service may be rate-limiting). Try different words, or use web_fetch with a specific URL.");
  }
  return results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`).join("\n\n");
}

async function webFetch(url: string, signal?: AbortSignal): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Not a valid URL: ${url}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("Only http and https URLs can be fetched.");
  if (isPrivateHost(parsed.hostname)) throw new Error("web_fetch cannot read addresses on this computer or the local network.");
  const res = await httpStream({ url: parsed.toString(), headers: { "User-Agent": BROWSER_UA, Accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.5" }, timeoutSecs: 30 }, signal);
  const body = await readAll(res, 2_000_000);
  if (res.status < 200 || res.status >= 300) throw new Error(`The page answered with status ${res.status}.`);
  const type = res.headers["content-type"] ?? "";
  if (/html/i.test(type) || /^\s*<(!doctype|html)/i.test(body)) {
    const { title, text } = htmlToText(body);
    if (!text) throw new Error("The page has no readable text (it may need JavaScript to load).");
    return truncate(`${title ? `# ${title}\n\n` : ""}${text}`, 20_000);
  }
  if (/^(image|audio|video|font)\/|octet-stream|pdf|zip/i.test(type)) throw new Error(`This URL is a ${type} file, not a readable page.`);
  return truncate(body, 20_000);
}


export async function executeTool(call: ToolCall, cfg: ConvConfig, signal?: AbortSignal): Promise<ToolOutcome> {
  if (call.parseError !== undefined) {
    return { content: `The arguments for ${call.name} were not valid JSON. Call the tool again with a valid JSON object.`, isError: true };
  }
  const a = call.args ?? {};
  const kind = toolKind(call.name);
  try {
    if (!kind) throw new Error(`Unknown tool "${call.name}". Available tools: ${toolsFor(cfg, true).map((t) => t.name).join(", ") || "none"}.`);
    if (kind === "web" && !cfg.webAccess) throw new Error("Web access is turned off for this chat.");
    const ws = cfg.workspace ?? "";
    if ((kind === "read" || kind === "write" || kind === "exec") && !ws) throw new Error("No workspace folder is selected.");

    switch (call.name) {
      case "list_directory":
        return { content: await native.fsList(ws, argStr(a, "path") || "."), isError: false };
      case "read_file":
        return { content: await native.fsRead(ws, argStr(a, "path"), argInt(a, "offset"), argInt(a, "limit")), isError: false };
      case "search_files":
        return { content: await native.fsSearch(ws, argStr(a, "pattern"), argStr(a, "path") || undefined, argStr(a, "glob") || undefined), isError: false };
      case "write_file":
        if (!argStr(a, "path")) throw new Error("path is required.");
        return { content: await native.fsWrite(ws, argStr(a, "path"), argStr(a, "content")), isError: false };
      case "edit_file":
        return {
          content: await native.fsEdit(ws, argStr(a, "path"), argStr(a, "old_string"), argStr(a, "new_string"), a.replace_all === true || a.replace_all === "true"),
          isError: false,
        };
      case "run_command": {
        const out = await native.runCommand(ws, argStr(a, "command"), Math.min(argInt(a, "timeout_seconds") ?? 120, 600), signal);
        if (out.cancelled) return { content: out.output, isError: true };
        const body = out.output.trim() || "(no output)";
        if (out.timedOut) return { content: body, isError: true };
        return { content: out.exitCode === 0 ? body : `${body}\n\n[exit code ${out.exitCode ?? "unknown"}]`, isError: out.exitCode !== 0 };
      }
      case "web_search":
        return { content: await webSearch(argStr(a, "query"), signal), isError: false };
      case "web_fetch":
        return { content: await webFetch(argStr(a, "url"), signal), isError: false };
      case "remember": {
        const fact = argStr(a, "fact").trim();
        if (!fact) throw new Error("fact is required.");
        useStore.getState().addMemory(fact);
        return { content: "Saved to memory.", isError: false };
      }
    }
    throw new Error(`Unknown tool "${call.name}".`);
  } catch (e) {
    if (isAbort(e)) throw e;
    return { content: errorMessage(e), isError: true };
  }
}

export function describeCall(call: ToolCall): { verb: string; target: string } {
  const a = call.args ?? {};
  switch (call.name) {
    case "list_directory":
      return { verb: "List", target: argStr(a, "path") || "." };
    case "read_file":
      return { verb: "Read", target: argStr(a, "path") };
    case "search_files":
      return { verb: "Search", target: [argStr(a, "pattern"), argStr(a, "glob")].filter(Boolean).join("  in  ") };
    case "write_file":
      return { verb: "Write", target: argStr(a, "path") };
    case "edit_file":
      return { verb: "Edit", target: argStr(a, "path") };
    case "run_command":
      return { verb: "Run", target: argStr(a, "command") };
    case "web_search":
      return { verb: "Search the web", target: argStr(a, "query") };
    case "web_fetch":
      return { verb: "Read page", target: argStr(a, "url") };
    case "remember":
      return { verb: "Remember", target: argStr(a, "fact") };
    default:
      return { verb: call.name, target: "" };
  }
}
