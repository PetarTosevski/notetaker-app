import type { DeliveryView, SettingsView, WhisperStatus } from "@notetaker/protocol";
import { useEffect, useState } from "react";
import { connectErrorCopy, keyErrorCopy } from "./errors.js";
import { SHORTCUTS } from "../shared/shortcuts.js";
import { WhisperPanel } from "./WhisperPanel.js";

interface Props {
  settings: SettingsView | undefined;
  onChange: (settings: SettingsView) => void;
  whisper: WhisperStatus | undefined;
  onWhisper: (status: WhisperStatus) => void;
}

const KIND: Record<DeliveryView["kind"], string> = {
  "session.start": "session started",
  segments: "transcript",
  notes: "notes",
  summary: "summary",
  "session.end": "session ended",
};

/** Settings as a page. The Claude API key goes to the main process and is
 *  never read back (rule S1); the page only learns whether one is set. */
export function SettingsPage({ settings, onChange, whisper, onWhisper }: Props) {
  const [key, setKey] = useState("");
  const [sonioxKey, setSonioxKey] = useState("");
  const [replacingSoniox, setReplacingSoniox] = useState(false);
  const [codes, setCodes] = useState<Record<string, string>>({});
  const [replacing, setReplacing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ section: string; text: string }>();

  async function run(section: string, command: object, done = "") {
    setBusy(true);
    setMessage(undefined);
    try {
      const result = await window.notetaker.settings(command);
      if (!result.ok) return setMessage({ section, text: section === "send" ? connectErrorCopy(result.code) : keyErrorCopy(result.code) });
      onChange(result.settings);
      setKey("");
      setSonioxKey("");
      setReplacingSoniox(false);
      setCodes({});
      setReplacing(false);
      if (done) setMessage({ section, text: done });
    } finally {
      setBusy(false);
    }
  }
  const note = (section: string) =>
    message?.section === section && (
      <p role="status" className="muted small">
        {message.text}
      </p>
    );

  const keySet = settings?.claudeKeySet ?? false;
  const sonioxSet = settings?.sonioxKeySet ?? false;
  const api = settings?.localApi;
  const deliveries = settings?.deliveries ?? [];
  const connectable = (settings?.integrations ?? []).filter((a) => a.connectable);

  return (
    <div className="page">
      <div className="settings">
        <h1>Settings</h1>

        <section className="panel" aria-labelledby="s-key">
          <h2 id="s-key">Claude API key</h2>
          <p className="muted">Notes and summaries are written by Claude, using your own key. It is stored encrypted on this laptop and only sent to Anthropic.</p>
          {settings && !settings.secretsAvailable && <p className="warn">This computer can't store secrets securely, so a key can't be saved.</p>}
          <div className="row">
            <div className="grow">
              <strong>Personal API key</strong> <span className={`badge ${keySet ? "ok" : ""}`}>{keySet ? "Key set" : "Not set"}</span>
              {keySet && <div className="muted small">Never shown again. Replace it to change it.</div>}
            </div>
            {keySet && !replacing && (
              <div className="buttons">
                <button disabled={busy} onClick={() => setReplacing(true)}>
                  Replace
                </button>
                <button className="danger" disabled={busy} onClick={() => void run("key", { type: "settings.clearClaudeKey" }, "Key removed. Notes are off.")}>
                  Remove
                </button>
              </div>
            )}
          </div>
          {(!keySet || replacing) && (
            <form
              className="inline-form"
              onSubmit={(e) => {
                e.preventDefault();
                void run("key", { type: "settings.setClaudeKey", key }, "Saved. Notes start with the next session.");
              }}
            >
              <input type="password" aria-label="Claude API key" placeholder="sk-ant-…" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} />
              <button className="primary" disabled={busy || key.trim() === ""} type="submit">
                Save key
              </button>
              {replacing && (
                <button type="button" onClick={() => setReplacing(false)}>
                  Cancel
                </button>
              )}
            </form>
          )}
          {note("key")}
        </section>

        <section className="panel" aria-labelledby="s-speech">
          <h2 id="s-speech">Speech recognition</h2>
          <p className="muted">Runs on this laptop. Audio is not uploaded.</p>
          {whisper ? <WhisperPanel status={whisper} onStatus={onWhisper} /> : <p className="muted">Loading…</p>}
        </section>

        <section className="panel" aria-labelledby="s-soniox">
          <h2 id="s-soniox">Soniox (optional)</h2>
          <p className="muted">
            A paid service that can transcribe a recording instead of this laptop, in minutes. You choose it per recording, and only then is that recording's audio uploaded to Soniox. Uses your own
            key from console.soniox.com, stored encrypted on this laptop.
          </p>
          <div className="row">
            <div className="grow">
              <strong>Soniox API key</strong> <span className={`badge ${sonioxSet ? "ok" : ""}`}>{sonioxSet ? "Key set" : "Not set"}</span>
              {sonioxSet && <div className="muted small">Never shown again. Replace it to change it.</div>}
            </div>
            {sonioxSet && !replacingSoniox && (
              <div className="buttons">
                <button disabled={busy} onClick={() => setReplacingSoniox(true)}>
                  Replace
                </button>
                <button className="danger" disabled={busy} onClick={() => void run("soniox", { type: "settings.clearSonioxKey" }, "Key removed. Recordings are transcribed on this laptop.")}>
                  Remove
                </button>
              </div>
            )}
          </div>
          {(!sonioxSet || replacingSoniox) && (
            <form
              className="inline-form"
              onSubmit={(e) => {
                e.preventDefault();
                void run("soniox", { type: "settings.setSonioxKey", key: sonioxKey }, "Saved. Choose Soniox when you transcribe a recording.");
              }}
            >
              <input type="password" aria-label="Soniox API key" autoComplete="off" value={sonioxKey} onChange={(e) => setSonioxKey(e.target.value)} />
              <button className="primary" disabled={busy || settings?.secretsAvailable === false || sonioxKey.trim() === ""} type="submit">
                Save key
              </button>
              {replacingSoniox && (
                <button type="button" onClick={() => setReplacingSoniox(false)}>
                  Cancel
                </button>
              )}
            </form>
          )}
          {note("soniox")}
        </section>

        {connectable.length > 0 && (
          <section className="panel" aria-labelledby="s-send">
            <h2 id="s-send">Send sessions to</h2>
            <p className="muted">
              Apps on the internet that receive the sessions you share with them: transcript, live notes and the summary, never audio. Paste the connection code
              the app shows you. It is stored encrypted on this laptop.
            </p>
            {connectable.map((a) =>
              a.connectedTo ? (
                <div className="row" key={a.id}>
                  <div className="grow">
                    <strong>{a.title}</strong> <span className="badge ok">Connected</span>
                    <div className="muted small">
                      {a.connectedTo.kind[0]?.toUpperCase()}
                      {a.connectedTo.kind.slice(1)}: {a.connectedTo.name}
                    </div>
                  </div>
                  <button
                    className="danger"
                    disabled={busy}
                    onClick={() => void run("send", { type: "settings.disconnectIntegration", integrationId: a.id }, `${a.title} disconnected. New sessions stay private.`)}
                  >
                    Disconnect
                  </button>
                </div>
              ) : (
                <form
                  key={a.id}
                  className="inline-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void run("send", { type: "settings.connectIntegration", integrationId: a.id, code: codes[a.id] ?? "" }, `Connected to ${a.title}.`);
                  }}
                >
                  <input
                    type="password"
                    aria-label={`${a.title} connection code`}
                    placeholder={`${a.title} connection code`}
                    autoComplete="off"
                    value={codes[a.id] ?? ""}
                    onChange={(e) => setCodes({ ...codes, [a.id]: e.target.value })}
                  />
                  <button className="primary" disabled={busy || (codes[a.id] ?? "").trim() === ""} type="submit">
                    Connect
                  </button>
                </form>
              ),
            )}
            {note("send")}
          </section>
        )}

        <section className="panel" aria-labelledby="s-apps">
          <h2 id="s-apps">Connected apps</h2>
          {api?.port == null ? (
            <p className="muted">The local API isn't running (another program may be using its port).</p>
          ) : (
            <>
              <p className="muted">
                Apps on this computer, like dualityheart in your browser, can start and stop recording and read sessions after you pair them. They only receive the
                sessions you share with them. Listening on 127.0.0.1:{api.port}.
              </p>
              {api.clients.length === 0 ? (
                <p className="muted small">No apps are paired.</p>
              ) : (
                <ul className="clients">
                  {api.clients.map((c) => (
                    <li key={c.id}>
                      <span>
                        <strong>{c.name}</strong> <span className="muted small">{c.origin ?? "local program"}</span>
                      </span>
                      <button className="danger" disabled={busy} onClick={() => void run("apps", { type: "settings.revokeApiClient", clientId: c.id }, `${c.name} disconnected.`)}>
                        Disconnect
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <div className="row">
                <button className="primary" disabled={busy} onClick={() => void run("apps", { type: "settings.createPairingCode" })}>
                  Pair an app
                </button>
                <span className="muted small">Shows a 6-digit code that is valid for 2 minutes.</span>
              </div>
              {api.pairing && <PairingCode {...api.pairing} />}
            </>
          )}
          {note("apps")}
        </section>

        <section className="panel" aria-labelledby="s-delivery">
          <h2 id="s-delivery">Delivery status</h2>
          <p className="muted">Updates for connected apps that haven't gone through yet. Delivered ones leave this list.</p>
          {deliveries.length === 0 ? (
            <p className="muted small">Everything was delivered.</p>
          ) : (
            <ul className="deliveries">
              {deliveries.map((d) => (
                <li key={d.id}>
                  <div className="grow">
                    <strong>
                      {d.sessionTitle || "Untitled session"} · {KIND[d.kind]}
                    </strong>
                    <div className="muted small send">
                      {d.integrationTitle}
                      {d.status === "retrying" && ` · attempt ${d.attempts}, next at ${new Date(d.nextAttemptAt).toLocaleTimeString()}`}
                      {d.status === "failed" && ` · gave up after ${d.attempts} ${d.attempts === 1 ? "attempt" : "attempts"}`}
                    </div>
                  </div>
                  <span className={`badge ${d.status === "failed" ? "err" : d.status === "retrying" ? "warn" : ""}`}>
                    {d.status === "failed" ? "Failed" : d.status === "retrying" ? "Retrying" : "Waiting"}
                  </span>
                  {d.status === "failed" && (
                    <button disabled={busy} onClick={() => void run("delivery", { type: "settings.retryDelivery", deliveryId: d.id }, "Sending again.")}>
                      Send again
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {note("delivery")}
        </section>

        {settings && settings.voices.length > 0 && (
          <section className="panel" aria-labelledby="s-voices">
            <h2 id="s-voices">Remembered voices</h2>
            <p className="muted">Used to suggest names in new sessions. They are kept only on this laptop. Forgetting somebody deletes their voice.</p>
            <ul className="clients">
              {settings.voices.map((v) => (
                <li key={v.id}>
                  <span>
                    {v.name}{" "}
                    <span className="muted small">
                      {v.sessions} {v.sessions === 1 ? "session" : "sessions"}
                    </span>
                  </span>
                  <button
                    onClick={() =>
                      void window.notetaker.settings({ type: "settings.forgetVoice", personId: v.id }).then((r) => {
                        if (r.ok) onChange(r.settings);
                      })
                    }
                  >
                    Forget
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className="panel" aria-labelledby="s-look">
          <h2 id="s-look">Appearance and shortcuts</h2>
          <div className="row">
            <div className="grow">
              <strong>Theme</strong>
              <div className="muted small">System follows Windows.</div>
            </div>
            <div role="group" aria-label="Theme" className="segmented">
              {(["system", "light", "dark"] as const).map((t) => (
                <button key={t} aria-pressed={(settings?.theme ?? "system") === t} disabled={busy} onClick={() => void run("look", { type: "settings.setTheme", theme: t })}>
                  {t === "system" ? "System" : t === "light" ? "Light" : "Dark"}
                </button>
              ))}
            </div>
          </div>
          <div className="row">
            <div className="grow">
              <strong id="bg-keys">Shortcuts in the background</strong>
              <div className="muted small">Off by default. When on, these keys work while Notetaker is in the background and stop working in every other app, for example Ctrl+Shift+P in VS Code or Firefox.</div>
            </div>
            <button
              type="button"
              role="switch"
              className="switch"
              aria-labelledby="bg-keys"
              aria-checked={settings?.backgroundShortcuts.enabled ?? false}
              disabled={busy}
              onClick={() => void run("look", { type: "settings.setBackgroundShortcuts", enabled: !(settings?.backgroundShortcuts.enabled ?? false) })}
            >
              <span />
            </button>
          </div>
          {settings && settings.backgroundShortcuts.unavailable.length > 0 && (
            <p className="warn small">Another program already uses {settings.backgroundShortcuts.unavailable.join(", ")}, so in the background those keys stay with it.</p>
          )}
          <dl className="shortcuts">
            {SHORTCUTS.map((s) => (
              <div key={s.action}>
                <dt>{s.label}</dt>
                <dd>
                  <kbd>{s.keys}</kbd>
                </dd>
              </div>
            ))}
          </dl>
          <p className="muted small">Shortcuts always work while the Notetaker window is focused.</p>
          {note("look")}
        </section>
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
