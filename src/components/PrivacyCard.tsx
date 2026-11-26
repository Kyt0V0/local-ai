import { KeyRound, Lock, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { isTauri, native } from "../lib/bridge";
import { flushSaves, useStore } from "../lib/store";
import { errorMessage } from "../lib/util";
import { ConfirmButton } from "./ui";

const MIN_PASSWORD = 8;

export function PrivacyCard() {
  const vault = useStore((s) => s.vault);
  const previewNetwork = useStore((s) => s.settings.previewNetwork);
  const { updateSettings, setVault, showToast } = useStore.getState();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const hasPassword = vault?.mode === "password";

  const clear = () => {
    setCurrent("");
    setNext("");
    setConfirm("");
    setError(null);
  };

  const apply = async (password: string | null, done: string) => {
    try {
      setVault(await native.vaultSetPassword(hasPassword ? current : null, password));
      clear();
      showToast(done);
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const save = () => {
    if (next.length < MIN_PASSWORD) return setError(`Use a password of at least ${MIN_PASSWORD} characters.`);
    if (next !== confirm) return setError("The two passwords don't match.");
    void apply(next, hasPassword ? "Password changed." : "Password set. Local AI will ask for it when it opens.");
  };

  const lockNow = async () => {
    try {
      await flushSaves();
      await native.vaultLock();
      window.location.reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const where =
    vault?.mode === "password"
      ? "The encryption key is protected by your password."
      : vault?.mode === "keychain"
        ? "The encryption key is kept in your system keychain, so only your user account can open them."
        : vault?.mode === "file"
          ? "No system keychain was available, so the encryption key is kept in a private file on this computer. Set a password for stronger protection."
          : "";

  return (
    <section className="card">
      <div className="card-head">
        <ShieldCheck size={16} className="ok-text" />
        <strong>Privacy and security</strong>
      </div>
      {isTauri ? (
        <p className="muted">Your chats, settings, memory and API keys are encrypted on this computer. {where}</p>
      ) : (
        <p className="muted">Encryption and the app password are available in the Local AI desktop app.</p>
      )}

      {isTauri && (
        <>
          <div className="field privacy-field">
            <span>
              {hasPassword ? "Change your password" : "Lock Local AI with a password"}
              <small>
                {hasPassword
                  ? "Local AI asks for this password every time it opens."
                  : "Local AI will ask for it every time it opens. If you forget it, your chats and settings cannot be recovered."}
              </small>
            </span>
            <div className="password-row">
              {hasPassword && <input type="password" value={current} onChange={(e) => setCurrent(e.target.value)} placeholder="Current password" aria-label="Current password" />}
              <input type="password" value={next} onChange={(e) => setNext(e.target.value)} placeholder="New password" aria-label="New password" />
              <input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} placeholder="Repeat new password" aria-label="Repeat new password" />
              <button type="button" className="btn" onClick={save} disabled={!next || !confirm || (hasPassword && !current)}>
                <KeyRound size={14} /> {hasPassword ? "Change password" : "Set password"}
              </button>
            </div>
          </div>
          {error && <div className="card-error">{error}</div>}
          {hasPassword && (
            <div className="card-foot">
              <button type="button" className="btn" onClick={() => void lockNow()}>
                <Lock size={14} /> Lock now
              </button>
              <ConfirmButton className="btn ghost" confirmLabel="Remove the password?" onConfirm={() => void apply(null, "Password removed.")} title="Needs your current password in the box above">
                Remove password
              </ConfirmButton>
            </div>
          )}
        </>
      )}

      <label className="field inline">
        <span>
          Let previews use the internet
          <small>Off keeps web pages a model writes fully offline. Turn on if a preview needs online libraries or images.</small>
        </span>
        <span className="switch">
          <input type="checkbox" checked={previewNetwork} onChange={(e) => updateSettings({ previewNetwork: e.target.checked })} />
          <span />
        </span>
      </label>
    </section>
  );
}
