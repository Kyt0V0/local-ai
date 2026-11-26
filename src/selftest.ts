
import { invoke } from "@tauri-apps/api/core";
import { httpJson, httpStream, isTauri, native, storage } from "./lib/bridge";
import { deleteModel, loadedModels, unloadModel } from "./lib/ollama";
import { buildSystemPrompt, resolveApproval, sendMessage } from "./lib/agent";
import { streamChat } from "./lib/providers";
import { useStore } from "./lib/store";
import { isAbort } from "./lib/util";

interface Config {
  model?: string;
  fakeGgufUrl?: string;
  mockUrl?: string;
  realGguf?: string;
  realDocs?: string[];
}

export async function maybeRunSelfTest(): Promise<void> {
  if (!isTauri) return;
  const ws = await invoke<string | null>("selftest_config").catch(() => null);
  if (!ws) return;

  const results: Record<string, { ok: boolean; value?: unknown; error?: string }> = {};
  const save = (finished: boolean) => {
    const failed = Object.entries(results).filter(([, r]) => !r.ok).map(([k]) => k);
    return invoke("selftest_report", { report: JSON.stringify({ finished, passed: finished && failed.length === 0, failed, results }, null, 2) }).catch(() => {});
  };
  const step = async (name: string, fn: () => Promise<unknown>) => {
    try {
      results[name] = { ok: true, value: await fn() };
    } catch (e) {
      results[name] = { ok: false, error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
    }
    await save(false);
  };
  const expectError = async (name: string, pattern: RegExp, fn: () => Promise<unknown>) => {
    try {
      const value = await fn();
      results[name] = { ok: false, error: `expected an error, got ${JSON.stringify(value)}` };
    } catch (e) {
      const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      results[name] = { ok: pattern.test(msg), value: msg };
    }
    await save(false);
  };

  let cfg: Config = {};
  let dataDir = "";
  for (let i = 0; i < 100 && !useStore.getState().ready; i++) await new Promise((r) => setTimeout(r, 100));
  await step("config", async () => (cfg = JSON.parse(await native.fsRead(ws, "selftest.json"))));

  await step("store", async () => {
    await storage.write("selftest", { a: 1, text: "héllo 🌊" });
    const read = await storage.read("selftest");
    const listed = (await storage.list()).includes("selftest");
    await storage.remove("selftest");
    const after = await storage.read("selftest");
    if (JSON.stringify(read) !== JSON.stringify({ a: 1, text: "héllo 🌊" }) || !listed || after !== null) throw new Error("store mismatch");
    return "roundtrip ok";
  });

  await step("fsWrite", () => native.fsWrite(ws, "notes/hello.txt", "hello world\nsecond line\n"));
  await step("fsRead", () => native.fsRead(ws, "notes/hello.txt"));
  await step("fsReadRange", () => native.fsRead(ws, "notes/hello.txt", 2, 1));
  await step("fsEdit", () => native.fsEdit(ws, "notes/hello.txt", "world", "there", false));
  await step("fsEditCheck", async () => {
    const text = await native.fsRead(ws, "notes/hello.txt");
    if (!text.startsWith("hello there")) throw new Error(text);
    return text;
  });
  await step("fsList", () => native.fsList(ws, "."));
  await step("fsListDefault", () => native.fsList(ws));
  await step("fsSearch", () => native.fsSearch(ws, "there"));
  await step("fsSearchGlob", () => native.fsSearch(ws, undefined, undefined, "*.txt"));
  await expectError("fsOutside", /outside the workspace/, () => native.fsRead(ws, "/etc/passwd"));
  await expectError("fsTraversal", /outside the workspace/, () => native.fsWrite(ws, "../escape.txt", "x"));

  await step("extractPdf", async () => {
    const stream = "BT /F1 12 Tf 72 720 Td (Hello PDF world) Tj ET";
    const objects = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    ];
    let pdf = "%PDF-1.4\n";
    const offsets: number[] = [];
    objects.forEach((body, i) => {
      offsets.push(pdf.length);
      pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    });
    const xref = pdf.length;
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (const off of offsets) pdf += `${String(off).padStart(10, "0")} 00000 n \n`;
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    const out = await native.extractDocument("paper.PDF", new TextEncoder().encode(pdf));
    if (!out.text.includes("Hello PDF world") || out.truncated) throw new Error(JSON.stringify(out));
    return out.text;
  });
  await expectError("extractBroken", /Could not read report\.docx/, () => native.extractDocument("report.docx", new TextEncoder().encode("not a document")));

  await step("chatWorkspace", async () => {
    const folder = await native.workspaceFor("selftest-chat");
    dataDir = folder.replace(/[\\/]workspaces[\\/]selftest-chat$/, "");
    const added = await native.fsImport(folder, ".", [`${ws}/notes/hello.txt`, `${ws}/notes/hello.txt`]);
    const listed = await native.fsEntries(folder);
    const text = await native.fsRead(folder, "hello (2).txt");
    const kept = await native.discardWorkspace("selftest-chat");
    await native.runCommand(folder, "rm 'hello.txt' 'hello (2).txt'", 30);
    const removed = await native.discardWorkspace("selftest-chat");
    if (added.length !== 2 || listed.length !== 2 || !text.startsWith("hello there") || kept || !removed) {
      throw new Error(JSON.stringify({ added, listed, text, kept, removed }));
    }
    return { folder, added };
  });
  await expectError("chatWorkspaceBadId", /Invalid chat id/, () => native.workspaceFor("../x"));

  for (const doc of cfg.realDocs ?? []) {
    await step(`realDocument:${doc}`, async () => {
      const text = await native.fsRead(ws, doc);
      if (!text.includes("purple-elephant-42") || !text.includes("Revenue grew by 12 percent")) throw new Error(text.slice(0, 300));
      return text.slice(0, 120);
    });
  }

  await step("chatSystemPrompt", async () => {
    const st = useStore.getState;
    st().newChat();
    st().patchConfig({ systemPrompt: "Always answer like a pirate." });
    const conv = st().createConversation("Prompt test");
    const model = { id: "m", label: "m", providerId: "ollama", caps: {} } as Parameters<typeof buildSystemPrompt>[1];
    const withPrompt = buildSystemPrompt(st().conversations[conv.id], model, []);
    st().patchConfig({ systemPrompt: "" });
    const cleared = buildSystemPrompt(st().conversations[conv.id], model, []);
    st().patchConfig({ systemPrompt: "Always answer like a pirate." });
    st().newChat();
    const carried = st().draft.systemPrompt;
    st().deleteConversation(conv.id);
    if (!withPrompt.includes("Always answer like a pirate.") || cleared.includes("pirate") || carried) {
      throw new Error(JSON.stringify({ withPrompt, cleared, carried }));
    }
    return "ok";
  });

  await step("vaultEncryptsOnDisk", async () => {
    await storage.write("selftest-secret", { key: "sk-plain-marker" });
    const magic = await native.runCommand(dataDir, "head -c 4 store/selftest-secret.json", 30);
    const leak = await native.runCommand(dataDir, "grep -c sk-plain-marker store/selftest-secret.json", 30);
    const back = await storage.read<{ key: string }>("selftest-secret");
    if (magic.output.trim() !== "LAI1" || leak.exitCode === 0 || back?.key !== "sk-plain-marker") {
      throw new Error(JSON.stringify({ magic, leak, back }));
    }
    return (await native.vaultStatus()).mode;
  });
  await step("vaultPasswordLock", async () => {
    const before = await native.vaultStatus();
    if (before.locked || before.mode === "password") throw new Error(JSON.stringify(before));
    const set = await native.vaultSetPassword(null, "selftest password");
    await native.vaultLock();
    const locked = await native.vaultStatus();
    const readWhileLocked = await storage.read("selftest-secret").then(
      () => "readable",
      (e) => String(e),
    );
    const writeWhileLocked = await storage.write("selftest-locked", { a: 1 }).then(
      () => "writable",
      (e) => String(e),
    );
    const wrong = await native.vaultUnlock("not the password").then(
      () => "accepted",
      (e) => String(e),
    );
    const opened = await native.vaultUnlock("selftest password");
    const back = await storage.read<{ key: string }>("selftest-secret");
    const restored = await native.vaultSetPassword("selftest password", null);
    await storage.remove("selftest-secret");
    const ok =
      set.mode === "password" &&
      locked.locked &&
      /locked/i.test(readWhileLocked) &&
      /locked/i.test(writeWhileLocked) &&
      /Wrong password/.test(wrong) &&
      !opened.locked &&
      back?.key === "sk-plain-marker" &&
      restored.mode === before.mode;
    if (!ok) throw new Error(JSON.stringify({ set, locked, readWhileLocked, writeWhileLocked, wrong, opened, back, restored }));
    return { mode: restored.mode };
  });
  await step("damagedFileIsKept", async () => {
    await native.runCommand(dataDir, "printf 'LAI1damaged-damaged-damaged-damaged' > store/selftest-bad.json", 30);
    const unreadable = await storage.readChecked("selftest-bad").then(
      () => "readable",
      (e) => String(e),
    );
    const before = await native.runCommand(dataDir, "cat store/selftest-bad.json", 30);
    await storage.setAside("selftest-bad");
    const after = await storage.readChecked("selftest-bad");
    const kept = await native.runCommand(dataDir, "cat store/selftest-bad.damaged && rm store/selftest-bad.damaged", 30);
    if (!/could not be decrypted/.test(unreadable) || after !== null || kept.output !== before.output || !kept.output.startsWith("LAI1damaged")) {
      throw new Error(JSON.stringify({ unreadable, after, before, kept }));
    }
    return unreadable;
  });
  await expectError("vaultShortPassword", /at least 8/, () => native.vaultSetPassword(null, "short"));

  await step("runCommand", async () => {
    const out = await native.runCommand(ws, "echo hi && ls notes", 30);
    if (out.exitCode !== 0 || !out.output.includes("hello.txt")) throw new Error(JSON.stringify(out));
    return out;
  });
  await step("runCommandCancel", async () => {
    const c = new AbortController();
    setTimeout(() => c.abort(), 400);
    const started = Date.now();
    const out = await native.runCommand(ws, "sleep 15", 30, c.signal);
    if (!out.cancelled || Date.now() - started > 5000) throw new Error(JSON.stringify(out));
    return out;
  });

  await step("systemInfo", () => native.systemInfo());
  await step("scanLocalGguf", async () => (await native.scanLocalGguf()).length);

  await step("httpJson", async () => {
    const r = await httpJson<{ models: unknown[] }>({ url: "http://localhost:11434/api/tags" });
    return `${r.models.length} models`;
  });
  await expectError("httpConnectError", /Could not connect/, () => httpJson({ url: "http://127.0.0.1:9/nothing", timeoutSecs: 5 }));

  if (cfg.model) {
    const provider = { id: "ollama", presetId: "ollama", name: "Ollama", kind: "ollama" as const, baseUrl: "http://localhost:11434", apiKey: "", enabled: true };
    const request = (signal?: AbortSignal) => ({
      provider,
      model: cfg.model!,
      caps: {},
      system: "Reply briefly.",
      messages: [{ id: "1", role: "user" as const, content: "Count from 1 to 40, separated by spaces.", createdAt: 0 }],
      temperature: 0,
      maxTokens: null,
      numCtx: 4096,
      keepAlive: "5m",
      signal,
    });
    await step("chatStream", async () => {
      let text = "";
      let deltas = 0;
      for await (const d of streamChat(request())) {
        if (d.type === "text") text += d.text;
        deltas++;
      }
      if (deltas < 3 || !text.trim()) throw new Error(`deltas=${deltas} text=${text}`);
      return { deltas, text: text.slice(0, 120) };
    });
    await step("chatCancel", async () => {
      const c = new AbortController();
      let deltas = 0;
      try {
        for await (const _ of streamChat(request(c.signal))) {
          if (++deltas === 2) c.abort();
          if (deltas > 500) break;
        }
      } catch (e) {
        if (isAbort(e)) return `aborted after ${deltas} deltas`;
        throw e;
      }
      throw new Error(`stream was not cancelled (deltas=${deltas})`);
    });
  }

  await step("memoryInfo", async () => {
    const m = await native.memoryInfo();
    if (!m || !(m.total > 0) || !(m.used > 0) || m.used > m.total) throw new Error(JSON.stringify(m));
    return m;
  });
  if (cfg.model) {
    await step("unloadModel", async () => {
      const before = (await loadedModels()).map((m) => m.name);
      if (!before.includes(cfg.model!)) throw new Error(`expected ${cfg.model} to be loaded, got ${before.join(",")}`);
      await unloadModel(cfg.model!);
      for (let i = 0; i < 20; i++) {
        const now = (await loadedModels()).map((m) => m.name);
        if (!now.includes(cfg.model!)) return { before, after: now };
        await new Promise((r) => setTimeout(r, 500));
      }
      throw new Error("model is still loaded after unloading");
    });
  }

  await step("httpEarlyReturn", async () => {
    const res = await httpStream({ url: "http://localhost:11434/api/tags" });
    for await (const _ of res.body) break;
    return res.status;
  });

  if (cfg.mockUrl) {
    const st = useStore.getState;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const runAgent = async (permission: "auto" | "ask", own = false) => {
      for (let i = 0; i < 50 && !st().ready; i++) await sleep(100);
      const p = st().addProvider("custom");
      try {
        st().updateProvider(p.id, { name: "Selftest mock", baseUrl: cfg.mockUrl! });
        await st().refreshModels(p.id);
        st().newChat();
        st().patchConfig({ mode: "agent", permission, workspace: own ? undefined : ws, workspaceManaged: undefined, webAccess: false, model: { providerId: p.id, model: "mock-agent" } });
        if (!own) await native.fsWrite(ws, "agent/out.txt", "stale");
        if (!sendMessage("Create a file for me")) throw new Error("send was refused");
        const id = st().activeId!;
        let approved = 0;
        for (let i = 0; i < 300 && st().running[id]; i++) {
          const pending = st().approvals.find((a) => a.convId === id);
          if (pending) {
            approved++;
            resolveApproval(pending.call.id, "allow");
          }
          await sleep(100);
        }
        const conv = st().conversations[id];
        const folder = own ? (conv.workspace ?? "") : ws;
        const file = await native.fsRead(folder, "agent/out.txt");
        const tools = conv.messages.filter((m) => m.role === "tool");
        const last = conv.messages[conv.messages.length - 1];
        const summary = conv.messages.map((m) => `${m.role}${m.isError ? "!" : ""}: ${m.content.slice(0, 60)}`);
        const ok =
          !st().running[id] &&
          file.trim() === "written by the agent" &&
          tools.length === 2 &&
          tools.every((t) => !t.isError) &&
          tools[1].content.includes("written by the agent") &&
          last.role === "assistant" &&
          last.content.includes("Done") &&
          approved === (permission === "ask" ? 2 : 0) &&
          (!own || (conv.workspaceManaged === true && folder !== ws));
        if (own && ok) {
          await native.runCommand(folder, "rm -r agent", 30);
          st().deleteConversation(id);
          await sleep(300);
          await expectError("ownWorkspaceRemoved", /not found/i, () => native.fsEntries(folder));
        }
        st().deleteConversation(id);
        if (!ok) throw new Error(JSON.stringify({ approved, file, summary }));
        return { approved, summary };
      } finally {
        st().removeProvider(p.id);
        st().updateSettings({ lastModel: undefined });
        useStore.setState({ activeId: null, draft: { mode: "chat", permission: "ask", webAccess: false } });
      }
    };
    await step("agentLoopAuto", () => runAgent("auto"));
    await step("agentLoopWithApprovals", () => runAgent("ask"));
    await step("agentLoopOwnWorkspace", () => runAgent("auto", true));
  }

  await native.fsWrite(ws, "not-a-model.gguf", "this is plain text").catch(() => {});
  await expectError("importRejectsNonGguf", /not a GGUF/, () =>
    native.importGguf(`${ws}/not-a-model.gguf`, "localai-selftest-bad", "http://localhost:11434", () => {}),
  );
  if (cfg.fakeGgufUrl) {
    const stages: string[] = [];
    await expectError("importFromUrl", /could not create the model/i, () =>
      native.importGguf(cfg.fakeGgufUrl!, "localai-selftest-fake", "http://localhost:11434", (stage) => {
        if (!stages.includes(stage)) stages.push(stage);
      }),
    );
    results["importFromUrlStages"] = { ok: ["download", "verify", "upload", "create"].every((s) => stages.includes(s)), value: stages };
  }
  if (cfg.realGguf) {
    const stages: string[] = [];
    await step("importRealGguf", async () => {
      await native.importGguf(cfg.realGguf!, "localai-selftest", "http://localhost:11434", (stage) => {
        if (!stages.includes(stage)) stages.push(stage);
      });
      const tags = await httpJson<{ models: { name: string }[] }>({ url: "http://localhost:11434/api/tags" });
      const present = tags.models.some((m) => m.name.startsWith("localai-selftest"));
      if (!present) throw new Error("imported model not listed");
      return stages;
    });
    await step("deleteImported", async () => {
      await deleteModel("localai-selftest");
      const tags = await httpJson<{ models: { name: string }[] }>({ url: "http://localhost:11434/api/tags" });
      if (tags.models.some((m) => m.name.startsWith("localai-selftest"))) throw new Error("model still listed");
      return tags.models.map((m) => m.name);
    });
  }

  await save(true);
}
