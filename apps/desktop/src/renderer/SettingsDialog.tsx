import type { SettingsView, WhisperStatus } from "@notetaker/protocol";
import { useEffect, useState } from "react";
import { errorCopy } from "./errors.js";
import { WhisperPanel } from "./WhisperPanel.js";

interface Props {
  settings: SettingsView | undefined;
  onChange: (settings: SettingsView) => void;
  onClose: () => void;
  whisper: WhisperStatus | undefined;
  onWhisper: (status: WhisperStatus) => void;
}

/** The Claude API key goes to the main process and is never read back
 *  (rule S1); this dialog only learns whether one is set. */
export function SettingsDialog({ settings, onChange, onClose, whisper, onWhisper }: Props) {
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
      setMessage(done || undefined);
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

        <h3>Speech recognition</h3>
        {whisper && (
          <>
            <p className="muted">{whisper.ready ? `Using ${whisper.options.find((o) => o.selected)?.label.split(":")[0] ?? "a custom model"}.` : "Not installed yet."}</p>
            <WhisperPanel status={whisper} onStatus={onWhisper} />
          </>
        )}

        <h3>Connected apps</h3>
        {settings?.localApi.port == null ? (
          <p className="muted">The local API isn't running (another program may be using its port).</p>
        ) : (
          <>
            <p className="muted">
              Apps on this computer, like dualityheart in your browser, can start and stop recording and read sessions after
              you pair them. Listening on 127.0.0.1:{settings.localApi.port}.
            </p>
            {settings.localApi.pairing && <PairingCode {...settings.localApi.pairing} />}
            <button disabled={busy} onClick={() => void run({ type: "settings.createPairingCode" }, "")}>
              Pair an app
            </button>
            <ul className="clients">
              {settings.localApi.clients.map((c) => (
                <li key={c.id}>
                  <span>
                    <strong>{c.name}</strong> <span className="muted">{c.origin ?? "local program"}</span>
                  </span>
                  <button className="link" disabled={busy} onClick={() => void run({ type: "settings.revokeApiClient", clientId: c.id }, `${c.name} disconnected.`)}>
                    Disconnect
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
        <div className="dialog-actions">
          <button onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}

/** The one-time code, with how long it stays valid. */
function PairingCode({ code, expiresAt }: { code: string; expiresAt: number }) {
  const [now, setNow] = useState(() => performance.timeOrigin + performance.now());
  useEffect(() => {
    const t = setInterval(() => setNow(performance.timeOrigin + performance.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const left = Math.max(0, Math.round((expiresAt - now) / 1000));
  return (
    <p className="pairing" role="status">
      {left > 0 ? (
        <>
          Enter <strong className="code">{code}</strong> in the app you're connecting. Valid for {left} s.
        </>
      ) : (
        "The code expired. Press Pair an app for a new one."
      )}
    </p>
  );
}
