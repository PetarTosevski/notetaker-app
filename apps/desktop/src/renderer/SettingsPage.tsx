import type { DeliveryView, SettingsView, WhisperStatus } from "@notetaker/protocol";
import { useEffect, useRef, useState } from "react";
import { connectErrorCopy, folderErrorCopy, keyErrorCopy } from "./errors.js";
import { SHORTCUTS } from "../shared/shortcuts.js";
import { Skeleton } from "./icons.js";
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

const SECTIONS = [
  { id: "keys", title: "Keys" },
  { id: "speech", title: "Speech on this laptop" },
  { id: "folder", title: "Sessions folder" },
  { id: "copies", title: "Markdown copies" },
  { id: "send", title: "Send sessions to" },
  { id: "apps", title: "Apps on this computer" },
  { id: "voices", title: "Remembered voices" },
  { id: "look", title: "Look and shortcuts" },
] as const;
type SectionId = (typeof SECTIONS)[number]["id"];

/** Settings as a page, with a menu of its sections. The Anthropic API key goes to the main process and is
 *  never read back (rule S1); the page only learns whether one is set. */
export function SettingsPage({ settings, onChange, whisper, onWhisper }: Props) {
  const [key, setKey] = useState("");
  const [sonioxKey, setSonioxKey] = useState("");
  const [replacingSoniox, setReplacingSoniox] = useState(false);
  /** The price as typed; undefined = showing the saved one. */
  const [price, setPrice] = useState<string>();
  const [codes, setCodes] = useState<Record<string, string>>({});
  const [replacing, setReplacing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ section: string; text: string; failed?: boolean }>();
  /** The section a change is on its way for. */
  const [sending, setSending] = useState<string>();

  async function run(section: string, command: object, done = "") {
    setBusy(true);
    setSending(section);
    setMessage(undefined);
    try {
      const result = await window.notetaker.settings(command);
      if (!result.ok) return setMessage({ section, failed: true, text: section === "send" ? connectErrorCopy(result.code) : section === "folder" ? folderErrorCopy(result.code) : keyErrorCopy(result.code) });
      onChange(result.settings);
      setKey("");
      setSonioxKey("");
      setReplacingSoniox(false);
      setPrice(undefined);
      setCodes({});
      setReplacing(false);
      if (done) setMessage({ section, text: done });
    } finally {
      setBusy(false);
      setSending(undefined);
    }
  }
  const note = (section: string) =>
    message?.section === section &&
    (message.failed ? (
      <p role="alert" className="notice err">
        {message.text}
      </p>
    ) : (
      <p role="status" className="notice ok">
        {message.text}
      </p>
    ));
  const failed = (section: string) => (message?.section === section && message.failed ? true : undefined);
  const noSecrets = settings?.secretsAvailable === false;

  const keySet = settings?.claudeKeySet ?? false;
  const sonioxSet = settings?.sonioxKeySet ?? false;
  const api = settings?.localApi;
  const deliveries = settings?.deliveries ?? [];
  const connectable = (settings?.integrations ?? []).filter((a) => a.connectable);
  const voices = settings?.voices ?? [];
  const folder = settings?.sessionsFolder;
  const copies = settings?.autoExport;
  const sections = SECTIONS.filter((s) => (s.id !== "send" || connectable.length > 0 || deliveries.length > 0) && (s.id !== "voices" || voices.length > 0) && (s.id !== "folder" || folder !== undefined) && (s.id !== "copies" || copies !== undefined));

  const page = useRef<HTMLDivElement>(null);
  const [current, setCurrent] = useState<SectionId>("keys");
  /** The menu marks the section that is at the top of the page. */
  function onScroll() {
    const top = (page.current?.getBoundingClientRect().top ?? 0) + 120;
    const passed = sections.filter((s) => (document.getElementById(`s-${s.id}`)?.getBoundingClientRect().top ?? Infinity) <= top);
    setCurrent(passed.at(-1)?.id ?? sections[0]?.id ?? "keys");
  }
  function show(id: SectionId) {
    document.getElementById(`s-${id}`)?.scrollIntoView({ block: "start", behavior: "smooth" });
    setCurrent(id);
  }

  return (
    <div className="page" ref={page} onScroll={onScroll}>
      <div className="settings">
        <div className="settings-menu">
          <h1>Settings</h1>
          <nav aria-label="Settings sections">
            {sections.map((s) => (
              <button key={s.id} aria-current={current === s.id ? "true" : undefined} onClick={() => show(s.id)}>
                {s.title}
              </button>
            ))}
          </nav>
        </div>

        <div className="settings-body">
          <section className="panel" id="s-keys" aria-labelledby="h-keys">
            <div className="panel-intro">
              <h2 id="h-keys">Keys</h2>
              <p className="muted">You pay Soniox and Anthropic directly, with your own keys. They are encrypted on this laptop, only sent to the service they belong to, and never shown again.</p>
            </div>
            {noSecrets && <p className="notice warn">This computer can't store secrets securely, so a key can't be saved. Recording and transcribing on this laptop still work.</p>}

            <div className="set-row">
              <div className="grow">
                <strong>Anthropic</strong> <span className={`badge ${keySet ? "ok" : ""}`}>{keySet ? "Key saved" : "No key"}</span>
                <p className="muted small">Writes notes and summaries, and repairs mis-heard words. Gets transcript text, never audio.</p>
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
              {(!keySet || replacing) && (
                <form
                  className="inline-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void run("key", { type: "settings.setClaudeKey", key }, "Saved. Notes start with the next session.");
                  }}
                >
                  <input type="password" aria-label="Anthropic API key" placeholder="sk-ant-…" autoComplete="off" disabled={noSecrets} aria-invalid={failed("key")} value={key} onChange={(e) => setKey(e.target.value)} />
                  <button className="primary" disabled={busy || noSecrets || key.trim() === ""} type="submit">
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
            </div>

            <div className="set-row">
              <div className="grow">
                <strong>Soniox</strong> <span className={`badge ${sonioxSet ? "ok" : ""}`}>{sonioxSet ? "Key saved" : "No key"}</span>
                <p className="muted small">
                  Optional. A paid service that turns speech into text, live or from a recording, in minutes. Gets the audio only when you choose it. The key comes from console.soniox.com.
                </p>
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
              {(!sonioxSet || replacingSoniox) && (
                <form
                  className="inline-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void run("soniox", { type: "settings.setSonioxKey", key: sonioxKey }, "Saved. Choose Soniox when you transcribe a recording.");
                  }}
                >
                  <input type="password" aria-label="Soniox API key" autoComplete="off" disabled={noSecrets} aria-invalid={failed("soniox")} value={sonioxKey} onChange={(e) => setSonioxKey(e.target.value)} />
                  <button className="primary" disabled={busy || noSecrets || sonioxKey.trim() === ""} type="submit">
                    {sending === "soniox" ? "Checking…" : "Save key"}
                  </button>
                  {replacingSoniox && (
                    <button type="button" onClick={() => setReplacingSoniox(false)}>
                      Cancel
                    </button>
                  )}
                </form>
              )}
              {sending === "soniox" && sonioxKey !== "" && (
                <p role="status" className="muted small">
                  Asking Soniox if the key works.
                </p>
              )}
              {note("soniox")}
              {settings?.sonioxPrice && <SonioxPrice price={settings.sonioxPrice} typed={price} onType={setPrice} busy={busy} onSave={(usdPerHour, done) => void run("price", { type: "settings.setSonioxPrice", usdPerHour }, done)} />}
              {note("price")}
            </div>
          </section>

          <section className="panel" id="s-speech" aria-labelledby="h-speech">
            <div className="panel-intro">
              <h2 id="h-speech">Speech on this laptop</h2>
              <p className="muted">For transcripts without uploading anything.</p>
            </div>
            {whisper ? (
              <WhisperPanel status={whisper} onStatus={onWhisper} />
            ) : (
              <div className="stack" aria-busy>
                <Skeleton />
                <p role="status" className="muted small">
                  Looking for speech models on this laptop.
                </p>
              </div>
            )}
          </section>

          {sections.some((s) => s.id === "send") && (
            <section className="panel" id="s-send" aria-labelledby="h-send">
              <div className="panel-intro">
                <h2 id="h-send">Send sessions to</h2>
                <p className="muted">
                  Apps on the internet that receive the sessions you share with them: transcript, live notes and the summary, never audio. Paste the connection code the app shows you. It is stored
                  encrypted on this laptop.
                </p>
              </div>
              {connectable.map((a) => (
                <div className="set-row" key={a.id}>
                  <div className="grow">
                    <strong>{a.title}</strong> <span className={`badge ${a.connectedTo ? "ok" : ""}`}>{a.connectedTo ? "Connected" : "Not connected"}</span>
                    {a.connectedTo && (
                      <p className="muted small">
                        {a.connectedTo.kind[0]?.toUpperCase()}
                        {a.connectedTo.kind.slice(1)}: {a.connectedTo.name}
                      </p>
                    )}
                  </div>
                  {a.connectedTo ? (
                    <button
                      className="danger"
                      disabled={busy}
                      onClick={() => void run("send", { type: "settings.disconnectIntegration", integrationId: a.id }, `${a.title} disconnected. New sessions stay private.`)}
                    >
                      Disconnect
                    </button>
                  ) : (
                    <form
                      className="inline-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void run("send", { type: "settings.connectIntegration", integrationId: a.id, code: codes[a.id] ?? "" }, `Connected to ${a.title}.`);
                      }}
                    >
                      <input
                        type="password"
                        aria-label={`${a.title} connection code`}
                        aria-invalid={failed("send")}
                        placeholder={`${a.title} connection code`}
                        autoComplete="off"
                        value={codes[a.id] ?? ""}
                        onChange={(e) => setCodes({ ...codes, [a.id]: e.target.value })}
                      />
                      <button className="primary" disabled={busy || (codes[a.id] ?? "").trim() === ""} type="submit">
                        Connect
                      </button>
                    </form>
                  )}
                </div>
              ))}
              {note("send")}

              <div className="set-row">
                <div className="grow">
                  <h3 id="h-delivery">Delivery status</h3>
                  <p className="muted small">{deliveries.length === 0 ? "Everything was delivered." : "Updates that haven't gone through yet. Delivered ones leave this list."}</p>
                </div>
              </div>
              {deliveries.length > 0 && (
                <ul className="rows" aria-labelledby="h-delivery">
                  {deliveries.map((d) => (
                    <li key={d.id} className="set-row">
                      <div className="grow">
                        <strong>
                          {d.sessionTitle || "Untitled session"}, {KIND[d.kind]}
                        </strong>{" "}
                        <span className={`badge ${d.status === "failed" ? "err" : d.status === "retrying" ? "warn" : ""}`}>
                          {d.status === "failed" ? "Not delivered" : d.status === "retrying" ? "Retrying" : "Waiting"}
                        </span>
                        <p className="muted small">
                          <span className="send">{d.integrationTitle}</span>
                          {d.status === "retrying" && `: attempt ${d.attempts}, next at ${new Date(d.nextAttemptAt).toLocaleTimeString()}`}
                          {d.status === "failed" && ` could not be reached, ${d.attempts} ${d.attempts === 1 ? "time" : "times"}. Nothing is lost.`}
                        </p>
                      </div>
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
          )}

          <section className="panel" id="s-apps" aria-labelledby="h-apps">
            <div className="panel-intro">
              <h2 id="h-apps">Apps on this computer</h2>
              {api?.port == null ? (
                <p role="alert" className="notice err">
                  {api?.problem === "API_PORTS_TAKEN"
                    ? "Other apps can't reach Notetaker: other programs are using every port it can listen on. Close the program that holds them and start Notetaker again."
                    : "Other apps can't reach Notetaker: its local API did not start."}
                </p>
              ) : (
                <p className="muted">
                  Apps on this computer, like dualityheart in your browser, can start and stop recording and read sessions after you pair them. They only receive the sessions you share with them.
                  Listening on 127.0.0.1:{api.port}.
                </p>
              )}
            </div>
            {api?.port != null && (
              <>
                {api.clients.length > 0 && (
                  <ul className="rows" aria-label="Paired apps">
                    {api.clients.map((c) => (
                      <li key={c.id} className="set-row">
                        <div className="grow">
                          <strong>{c.name}</strong>
                          <p className="muted small">
                            {c.origin ?? "Local program"}, paired on {new Date(c.createdAt).toLocaleDateString(undefined, { day: "numeric", month: "short" })}
                          </p>
                        </div>
                        <button className="danger" disabled={busy} onClick={() => void run("apps", { type: "settings.revokeApiClient", clientId: c.id }, `${c.name} disconnected.`)}>
                          Disconnect
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="set-row">
                  <div className="grow">
                    <strong>{api.clients.length === 0 ? "No apps are paired" : "Pair another app"}</strong>
                    {api.pairing ? <PairingCode {...api.pairing} /> : <p className="muted small">Shows a 6-digit code that is valid for 2 minutes.</p>}
                  </div>
                  <button className={api.pairing ? undefined : "primary"} disabled={busy} onClick={() => void run("apps", { type: "settings.createPairingCode" })}>
                    {api.pairing ? "New code" : "Pair an app"}
                  </button>
                </div>
              </>
            )}
            {note("apps")}
          </section>

          {voices.length > 0 && (
            <section className="panel" id="s-voices" aria-labelledby="h-voices">
              <div className="panel-intro">
                <h2 id="h-voices">Remembered voices</h2>
                <p className="muted">Used to suggest names in new sessions. They are kept only on this laptop. Forgetting somebody deletes their voice.</p>
              </div>
              <ul className="rows" aria-labelledby="h-voices">
                {voices.map((v) => (
                  <li key={v.id} className="set-row">
                    <div className="grow">
                      <strong>{v.name}</strong>
                      <p className="muted small">
                        {v.sessions} {v.sessions === 1 ? "session" : "sessions"}
                      </p>
                    </div>
                    <button
                      aria-label={`Forget ${v.name}`}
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

          {folder && (
            <section className="panel" id="s-folder" aria-labelledby="h-folder">
              <div className="panel-intro">
                <h2 id="h-folder">Sessions folder</h2>
                <p className="muted">Each session is a folder with its recording, transcript and summary. Keys and settings are not kept here.</p>
              </div>
              {folder.problem && (
                <p role="alert" className="notice warn">
                  Notetaker can't write to <span className="path">{folder.problem.folder}</span>, so new sessions are kept in the app's own folder for now. Connect that drive and start Notetaker again, or choose another folder.
                </p>
              )}
              <div className="set-row">
                <div className="grow">
                  <strong>New sessions go to</strong> {!folder.chosen && <span className="badge">Default</span>}
                  <p className="path">{folder.path}</p>
                  <p className="muted small">Sessions you already have stay where they are and still show in History. Nothing is moved or deleted.</p>
                </div>
                <div className="buttons">
                  <button disabled={busy} onClick={() => void run("folder", { type: "settings.openSessionsFolder" })}>
                    Open
                  </button>
                  <button disabled={busy} onClick={() => void run("folder", { type: "settings.chooseSessionsFolder" })}>
                    Choose a folder
                  </button>
                  {folder.chosen && (
                    <button disabled={busy} onClick={() => void run("folder", { type: "settings.resetSessionsFolder" })}>
                      Use the default
                    </button>
                  )}
                </div>
              </div>
              {note("folder")}
            </section>
          )}

          {copies && (
            <section className="panel" id="s-copies" aria-labelledby="h-copies">
              <div className="panel-intro">
                <h2 id="h-copies">Markdown copies</h2>
                <p className="muted">
                  Writes each session as a Markdown file into a folder you choose, when its summary is finished, with no click. Summarizing again or renaming speakers rewrites the same file. Never the audio.
                </p>
              </div>
              <div className="set-row">
                <div className="grow">
                  <strong>Copies go to</strong> <span className={`badge ${copies.folder === null ? "" : "ok"}`}>{copies.folder === null ? "Off" : "On"}</span>
                  {copies.folder === null ? <p className="muted small">No folder is chosen, so no copies are written.</p> : <p className="path">{copies.folder}</p>}
                  {copies.folder !== null && <p className="muted small">If the folder can't be written to, the copy is tried again later; Delivery status shows it meanwhile.</p>}
                </div>
                <div className="buttons">
                  <button disabled={busy} onClick={() => void run("copies", { type: "settings.chooseExportFolder" })}>
                    {copies.folder === null ? "Choose a folder" : "Change folder"}
                  </button>
                  {copies.folder !== null && (
                    <button disabled={busy} onClick={() => void run("copies", { type: "settings.clearExportFolder" }, "Turned off. The files already written stay.")}>
                      Turn off
                    </button>
                  )}
                </div>
              </div>
              {note("copies")}
            </section>
          )}

          <section className="panel" id="s-look" aria-labelledby="h-look">
            <div className="panel-intro">
              <h2 id="h-look">Look and shortcuts</h2>
            </div>
            <div className="set-row plain">
              <div className="grow">
                <strong>Theme</strong>
                <p className="muted small">System follows Windows.</p>
              </div>
              <div role="group" aria-label="Theme" className="segmented">
                {(["system", "light", "dark"] as const).map((t) => (
                  <button key={t} aria-pressed={(settings?.theme ?? "system") === t} disabled={busy} onClick={() => void run("look", { type: "settings.setTheme", theme: t })}>
                    {t === "system" ? "System" : t === "light" ? "Light" : "Dark"}
                  </button>
                ))}
              </div>
            </div>
            <div className="switch-line">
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
              <div>
                <strong id="bg-keys">Shortcuts in the background</strong>
                <p className="muted small">Off by default. When on, these keys work while Notetaker is in the background and stop working in every other app, for example Ctrl+Shift+P in VS Code or Firefox.</p>
              </div>
            </div>
            {settings && settings.backgroundShortcuts.unavailable.length > 0 && (
              <p className="notice warn">Another program already uses {settings.backgroundShortcuts.unavailable.join(", ")}, so in the background those keys stay with it.</p>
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
    <p className="pairing muted small" role="status">
      {left > 0 ? (
        <>
          Type <strong className="code">{code}</strong> in that app. Valid for {left} seconds.
        </>
      ) : (
        "The pairing code expired before it was used. Press New code for another one."
      )}
    </p>
  );
}

const DAY = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** The price cost estimates are worked out from. It is the user's to give:
 *  the app only says what Soniox listed on the day somebody looked. */
function SonioxPrice(p: { price: NonNullable<SettingsView["sonioxPrice"]>; typed: string | undefined; onType: (text: string | undefined) => void; busy: boolean; onSave: (usdPerHour: number | null, done: string) => void }) {
  const saved = p.price.usdPerHour;
  const text = p.typed ?? (saved === null ? "" : String(saved));
  const value = Number(text.replace(",", "."));
  const valid = text.trim() !== "" && Number.isFinite(value) && value > 0 && value <= 1000;
  const { listed } = p.price;
  const listedText = "$" + listed.usdPerHour.toFixed(2);
  return (
    <form
      className="inline-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) p.onSave(value, "Saved. Cost estimates use this price.");
      }}
    >
      <label htmlFor="soniox-price">Price per hour of a recording, in US dollars</label>
      <input id="soniox-price" className="mono short" inputMode="decimal" autoComplete="off" aria-describedby="soniox-price-hint" aria-invalid={p.typed !== undefined && text.trim() !== "" && !valid ? true : undefined} value={text} onChange={(e) => p.onType(e.target.value)} />
      <button disabled={p.busy || !valid || value === saved} type="submit">
        Save price
      </button>
      {saved === null ? (
        <button type="button" disabled={p.busy} onClick={() => p.onSave(listed.usdPerHour, "Saved. Cost estimates use this price.")}>
          Use {listedText}
        </button>
      ) : (
        <button type="button" disabled={p.busy} onClick={() => p.onSave(null, "Removed. No cost is shown.")}>
          Remove price
        </button>
      )}
      <p id="soniox-price-hint" className="muted small">
        Used only to estimate what a recording costs before it is sent; Soniox bills what it measures. On {DAY.format(new Date(listed.asOf + "T00:00:00Z"))} Soniox listed {listedText} per hour for recordings.
        {saved === null && " Until a price is saved, no cost is shown."}
      </p>
    </form>
  );
}
