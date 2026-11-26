import { Asterisk, Lock, RefreshCw } from "lucide-react";
import { useState, type FormEvent } from "react";
import { native } from "../lib/bridge";
import { useStore } from "../lib/store";
import { errorMessage } from "../lib/util";
import { ConfirmButton, Spinner } from "./ui";

export function LockScreen() {
  const vault = useStore((s) => s.vault);
  const unlockVault = useStore((s) => s.unlockVault);
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const needsPassword = vault?.mode === "password";

  const attempt = async (value?: string) => {
    setBusy(true);
    setError(null);
    try {
      await unlockVault(value);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (password && !busy) void attempt(password);
  };

  const erase = async () => {
    try {
      await native.vaultReset();
      window.location.reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  return (
    <div className="lock" data-tauri-drag-region>
      <div className="lock-card">
        <span className="brand-mark lock-mark" aria-hidden>
          <Asterisk size={22} strokeWidth={3} />
        </span>
        {needsPassword ? (
          <form onSubmit={submit} className="lock-form">
            <h1>Local AI is locked</h1>
            <p className="muted">Enter your password to open your chats and settings.</p>
            <input type="password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Password" aria-label="Password" />
            <button type="submit" className="btn primary" disabled={!password || busy}>
              {busy ? <Spinner /> : <Lock size={14} />} Unlock
            </button>
          </form>
        ) : (
          <div className="lock-form">
            <h1>Local AI can't open your saved data</h1>
            <p className="muted">
              Your chats and settings are encrypted, and the key {vault?.mode === "keychain" ? "kept in your system keychain" : "kept on this computer"} could not be read.
              {vault?.mode === "keychain" && " If your computer asked for permission, choose Allow and try again."}
            </p>
            <button type="button" className="btn primary" onClick={() => void attempt()} disabled={busy}>
              {busy ? <Spinner /> : <RefreshCw size={14} />} Try again
            </button>
          </div>
        )}
        {(error ?? (!needsPassword && vault?.error)) && <div className="card-error">{error ?? vault?.error}</div>}
        <div className="lock-reset">
          <span className="muted">{needsPassword ? "Forgot your password? It can't be recovered." : "If the key is gone, the saved data can't be recovered."}</span>
          <ConfirmButton className="mini-btn" confirmLabel="Erase all chats and settings?" onConfirm={() => void erase()}>
            Erase everything and start over
          </ConfirmButton>
        </div>
      </div>
    </div>
  );
}

export function LoadErrorScreen() {
  const loadError = useStore((s) => s.loadError);
  const { retryLoad, startFresh } = useStore.getState();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="lock" data-tauri-drag-region>
      <div className="lock-card">
        <span className="brand-mark lock-mark" aria-hidden>
          <Asterisk size={22} strokeWidth={3} />
        </span>
        <div className="lock-form">
          <h1>Local AI couldn't read your saved settings</h1>
          <p className="muted">Nothing has been changed or overwritten. Your settings file, which holds your API keys, is still on this computer.</p>
          <button type="button" className="btn primary" onClick={() => void run(retryLoad)} disabled={busy}>
            {busy ? <Spinner /> : <RefreshCw size={14} />} Try again
          </button>
        </div>
        <div className="card-error">{error ?? loadError}</div>
        <div className="lock-reset">
          <span className="muted">Starting fresh keeps your chats and sets the unreadable file aside as "settings.damaged". You will need to add your API keys again.</span>
          <ConfirmButton className="mini-btn" confirmLabel="Start with new settings?" onConfirm={() => void run(startFresh)}>
            Start with new settings
          </ConfirmButton>
        </div>
      </div>
    </div>
  );
}
