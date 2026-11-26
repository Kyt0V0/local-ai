import { Monitor, Moon, PanelLeft, Plus, Sun, Trash2 } from "lucide-react";
import { useState } from "react";
import { useStore } from "../lib/store";
import { formatBytes, isMac } from "../lib/util";
import { MemoryPanel } from "./MemoryPanel";
import { PrivacyCard } from "./PrivacyCard";
import { ConfirmButton, IconButton, Segmented } from "./ui";

const CTX_OPTIONS = [4096, 8192, 16384, 32768, 65536, 131072];

export function SettingsView() {
  const settings = useStore((s) => s.settings);
  const totalMemory = useStore((s) => s.sysInfo?.totalMemory);
  const chatCount = useStore((s) => Object.keys(s.conversations).length);
  const { updateSettings, deleteAllConversations, addMemory, showToast } = useStore.getState();
  const [fact, setFact] = useState("");
  const mod = isMac ? "⌘" : "Ctrl+";

  return (
    <div className="page">
      <header className="topbar" data-tauri-drag-region>
        {settings.sidebarCollapsed && (
          <IconButton label="Show sidebar" onClick={() => updateSettings({ sidebarCollapsed: false })}>
            <PanelLeft size={17} />
          </IconButton>
        )}
        <span className="title-static" data-tauri-drag-region>
          Settings
        </span>
      </header>
      <div className="scroll">
        <div className="column wide">
          <section className="card">
            <div className="card-head">
              <strong>Appearance</strong>
            </div>
            <Segmented
              value={settings.theme}
              onChange={(theme) => updateSettings({ theme })}
              options={[
                { value: "system", label: (<><Monitor size={14} /> System</>) },
                { value: "light", label: (<><Sun size={14} /> Light</>) },
                { value: "dark", label: (<><Moon size={14} /> Dark</>) },
              ]}
            />
          </section>

          <section className="card">
            <div className="card-head">
              <strong>Custom instructions</strong>
              <span className="muted">Sent to every model at the start of each chat</span>
            </div>
            <textarea
              className="textarea"
              rows={4}
              value={settings.customInstructions}
              onChange={(e) => updateSettings({ customInstructions: e.target.value })}
              placeholder="e.g. I'm a student learning Rust. Keep explanations short and show examples."
            />
          </section>

          <section className="card">
            <div className="card-head">
              <strong>What the assistant remembers</strong>
              <span className="muted">Facts kept across chats</span>
              <span className="spacer" />
              <label className="switch" title="Use memory">
                <input type="checkbox" checked={settings.memoryEnabled} onChange={(e) => updateSettings({ memoryEnabled: e.target.checked })} />
                <span />
              </label>
            </div>
            {settings.memory.length === 0 && (
              <div className="card-empty">Nothing saved yet. Add a fact below, or in agent mode ask the assistant to “remember” something.</div>
            )}
            {settings.memory.map((m) => (
              <div key={m.id} className="model-row">
                <div className="model-main">
                  <span className="memory-text">{m.text}</span>
                </div>
                <IconButton label="Forget this" onClick={() => updateSettings({ memory: settings.memory.filter((x) => x.id !== m.id) })}>
                  <Trash2 size={14} />
                </IconButton>
              </div>
            ))}
            <form
              className="input-row"
              onSubmit={(e) => {
                e.preventDefault();
                addMemory(fact);
                setFact("");
              }}
            >
              <input value={fact} onChange={(e) => setFact(e.target.value)} placeholder="Add something to remember…" aria-label="New memory" />
              <button type="submit" className="btn" disabled={!fact.trim()}>
                <Plus size={14} /> Add
              </button>
            </form>
          </section>

          <section className="card">
            <div className="card-head">
              <strong>Memory use</strong>
              <span className="muted">Keep local models from overloading this computer</span>
            </div>
            <MemoryPanel />
            <label className="field inline">
              <span>
                Memory limit for models
                <small>
                  A local model is not loaded if it is estimated to need more than this share of the computer's memory
                  {totalMemory && settings.memoryLimitPct > 0 ? ` (${formatBytes((totalMemory * settings.memoryLimitPct) / 100)} of ${formatBytes(totalMemory)})` : ""}.
                </small>
              </span>
              <select value={settings.memoryLimitPct} onChange={(e) => updateSettings({ memoryLimitPct: Number(e.target.value) })}>
                <option value={50}>50% — leave plenty for other apps</option>
                <option value={65}>65%</option>
                <option value={80}>80% — recommended</option>
                <option value={90}>90%</option>
                <option value={0}>No limit</option>
              </select>
            </label>
            <label className="field inline">
              <span>
                Keep models loaded
                <small>How long a model stays in memory after it replies. Shorter frees memory sooner; longer makes the next reply start faster.</small>
              </span>
              <select value={settings.keepAlive} onChange={(e) => updateSettings({ keepAlive: e.target.value })}>
                <option value="0">Unload right after each reply</option>
                <option value="5m">5 minutes</option>
                <option value="30m">30 minutes</option>
                <option value="-1">Until I unload it</option>
              </select>
            </label>
            <label className="field inline">
              <span>
                Context length
                <small>How much conversation a local model can see at once. This is the biggest memory setting after model size: doubling it can add gigabytes. Agents work best with 8K or more.</small>
              </span>
              <select value={settings.numCtx} onChange={(e) => updateSettings({ numCtx: Number(e.target.value) })}>
                {CTX_OPTIONS.map((n) => (
                  <option key={n} value={n}>
                    {n / 1024}K tokens
                  </option>
                ))}
              </select>
            </label>
          </section>

          <section className="card">
            <div className="card-head">
              <strong>Generation</strong>
            </div>
            <label className="field inline">
              <span>
                Temperature
                <small>Lower is more focused, higher is more creative. Leave on “Default” unless you have a reason.</small>
              </span>
              <span className="temp">
                <label className="check">
                  <input
                    type="checkbox"
                    checked={settings.temperature === null}
                    onChange={(e) => updateSettings({ temperature: e.target.checked ? null : 0.7 })}
                  />
                  Default
                </label>
                {settings.temperature !== null && (
                  <>
                    <input
                      type="range"
                      min={0}
                      max={2}
                      step={0.1}
                      value={settings.temperature}
                      onChange={(e) => updateSettings({ temperature: Number(e.target.value) })}
                      aria-label="Temperature"
                    />
                    <span className="temp-value">{settings.temperature.toFixed(1)}</span>
                  </>
                )}
              </span>
            </label>
            <label className="field inline">
              <span>
                Maximum reply length
                <small>In tokens. Leave empty for no limit.</small>
              </span>
              <input
                type="number"
                min={64}
                step={64}
                className="narrow"
                value={settings.maxTokens ?? ""}
                placeholder="No limit"
                onChange={(e) => {
                  const n = Math.floor(Number(e.target.value));
                  updateSettings({ maxTokens: e.target.value && n > 0 ? n : null });
                }}
              />
            </label>
          </section>

          <PrivacyCard />

          <section className="card">
            <div className="card-head">
              <strong>Your data</strong>
            </div>
            <p className="muted">
              Chats, settings and API keys are saved on this computer only, in encrypted form. With a local model nothing leaves your machine; with a cloud provider or web
              search turned on, your messages or search queries are sent to that service.
            </p>
            <div className="card-foot">
              <span className="muted">
                {chatCount} saved chat{chatCount === 1 ? "" : "s"}
              </span>
              <ConfirmButton
                className="btn ghost"
                confirmLabel="Delete every chat?"
                onConfirm={() => {
                  deleteAllConversations();
                  showToast("All chats deleted.");
                }}
              >
                <Trash2 size={14} /> Delete all chats
              </ConfirmButton>
            </div>
          </section>

          <section className="card">
            <div className="card-head">
              <strong>Keyboard shortcuts</strong>
            </div>
            <div className="shortcuts">
              <kbd>{mod}N</kbd> <span>New chat</span>
              <kbd>{mod}K</kbd> <span>Search chats</span>
              <kbd>{mod}B</kbd> <span>Show or hide the sidebar</span>
              <kbd>{mod},</kbd> <span>Settings</span>
              <kbd>Enter</kbd> <span>Send message</span>
              <kbd>Shift+Enter</kbd> <span>New line</span>
              <kbd>Esc</kbd> <span>Stop the reply</span>
            </div>
          </section>
          <p className="section-sub small">Local AI 2.0</p>
        </div>
      </div>
    </div>
  );
}
