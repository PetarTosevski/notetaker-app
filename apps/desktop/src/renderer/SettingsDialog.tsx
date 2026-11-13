import type { SettingsView } from "@notetaker/protocol";
import { useState } from "react";
import { errorCopy } from "./errors.js";

interface Props {
  settings: SettingsView | undefined;
  onChange: (settings: SettingsView) => void;
  onClose: () => void;
}

/** The Claude API key goes to the main process and is never read back
 *  (rule S1); this dialog only learns whether one is set. */
export function SettingsDialog({ settings, onChange, onClose }: Props) {
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();

  async function run(command: object, done: string) {
    setBusy(true);
    setMessage(undefined);
    try {
      const result = await window.notetaker.settings(command);
      if (!result.ok) return setMessage(errorCopy(result.code));
      onChange(result.settings);
      setKey("");
      setMessage(done);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="settings-title">
      <div className="dialog-body">
        <h2 id="settings-title">Settings</h2>
        <h3>Claude API key</h3>
        <p className="muted">
          Used for notes and summaries. It is stored encrypted on this computer and only sent to Anthropic.{" "}
          {settings?.claudeKeySet ? "A key is set." : "No key is set."}
        </p>
        {settings && !settings.secretsAvailable && <p className="warn">This computer can't store secrets securely.</p>}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run({ type: "settings.setClaudeKey", key }, "Saved. Notes start with the next session.");
          }}
        >
          <input
            type="password"
            aria-label="Claude API key"
            placeholder="sk-ant-…"
            autoComplete="off"
            value={key}
            onChange={(e) => setKey(e.target.value)}
          />
          <button className="primary" disabled={busy || key.trim() === ""} type="submit">
            Save
          </button>
          {settings?.claudeKeySet && (
            <button type="button" disabled={busy} onClick={() => void run({ type: "settings.clearClaudeKey" }, "Key removed.")}>
              Remove
            </button>
          )}
        </form>
        {message && <p role="status">{message}</p>}
        <div className="dialog-actions">
          <button onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}
