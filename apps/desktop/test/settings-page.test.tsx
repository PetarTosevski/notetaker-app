// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SettingsView, WhisperStatus } from "@notetaker/protocol";
import { SettingsPage } from "../src/renderer/SettingsPage.js";
import { stubBridge } from "./bridge-stub.js";

beforeEach(() => {
  // jsdom lays nothing out.
  Element.prototype.scrollIntoView = () => undefined;
});
afterEach(cleanup);

const view = (over: Partial<SettingsView> = {}): SettingsView => ({
  claudeKeySet: true,
  microphone: null,
  soundSettings: false,
  sonioxKeySet: false,
  secretsAvailable: true,
  systemAudio: false,
  micProcessing: true,
  profiles: [],
  integrations: [{ id: "dualityheart", title: "dualityheart", connectable: true, connectedTo: { kind: "campaign", name: "Witherwild" } }],
  deliveries: [{ id: 7, integrationId: "dualityheart", integrationTitle: "dualityheart", sessionId: "ses_1", sessionTitle: "Session 11", kind: "summary", status: "failed", attempts: 30, nextAttemptAt: 0, createdAt: 0 }],
  voices: [{ id: "per_1", name: "Goran", sessions: 3 }],
  theme: "system",
  backgroundShortcuts: { enabled: false, unavailable: [] },
  localApi: { port: 47913, clients: [{ id: "cli_1", name: "dualityheart in Chrome", origin: "https://dualityheart.com", createdAt: 0 }] },
  ...over,
});
const whisper: WhisperStatus = {
  ready: true,
  models: ["ggml-base.bin"],
  canDownloadServer: true,
  serverInstalled: true,
  options: [
    { id: "large-v3-turbo-q5_0", label: "Large turbo", sizeBytes: 574_000_000, installed: false, selected: false },
    { id: "base", label: "Base", sizeBytes: 148_000_000, installed: true, selected: true },
  ],
  overridden: false,
};

function open(settings: SettingsView) {
  const sent: unknown[] = [];
  window.notetaker = stubBridge({ settings: async (c) => (sent.push(c), { ok: true, settings }), whisper: async (c) => (sent.push(c), { ok: true, status: whisper }) });
  render(<SettingsPage settings={settings} onChange={() => undefined} whisper={whisper} onWhisper={() => undefined} />);
  return sent;
}
const section = (name: string) => within(screen.getByRole("region", { name }));

describe("the Settings page", () => {
  it("shows where sessions are kept and lets the folder be changed", async () => {
    const sent = open(view({ sessionsFolder: { path: "C:\\Users\\Ana\\Documents\\Notetaker", chosen: false } }));
    const folder = section("Sessions folder");
    expect(folder.getByText("C:\\Users\\Ana\\Documents\\Notetaker")).toBeTruthy();
    expect(folder.getByText("Default")).toBeTruthy();
    expect(folder.queryByRole("button", { name: "Use the default" })).toBeNull();
    expect(folder.queryByRole("alert")).toBeNull();
    fireEvent.click(folder.getByRole("button", { name: "Choose a folder" }));
    fireEvent.click(await folder.findByRole("button", { name: "Open" }));
    await waitFor(() => expect(sent).toEqual([{ type: "settings.chooseSessionsFolder" }, { type: "settings.openSessionsFolder" }]));
  });

  it("says when the chosen sessions folder can't be used, and when a folder is refused", async () => {
    const settings = view({ sessionsFolder: { path: "/app/sessions", chosen: true, problem: { code: "SESSIONS_FOLDER_UNUSABLE", folder: "E:\\Notes" } } });
    window.notetaker = stubBridge({ settings: async (c) => ((c as { type: string }).type === "settings.chooseSessionsFolder" ? { ok: false, code: "SESSIONS_FOLDER_UNUSABLE", message: "" } : { ok: true, settings }) });
    render(<SettingsPage settings={settings} onChange={() => undefined} whisper={whisper} onWhisper={() => undefined} />);
    const folder = section("Sessions folder");
    expect(folder.getByRole("alert").textContent).toMatch(/^Notetaker can't write to E:\\Notes, so new sessions are kept in the app's own folder for now\./);
    expect(folder.queryByText("Default")).toBeNull();
    fireEvent.click(folder.getByRole("button", { name: "Choose a folder" }));
    await waitFor(() => expect(folder.getAllByRole("alert").at(-1)!.textContent).toBe("Notetaker can't write to that folder, so nothing changed. Choose another one."));
    fireEvent.click(folder.getByRole("button", { name: "Use the default" }));
    await waitFor(() => expect(folder.getAllByRole("alert")).toHaveLength(1));
  });

  it("has no sessions folder section on a host without the choice", () => {
    open(view());
    expect(screen.queryByRole("region", { name: "Sessions folder" })).toBeNull();
  });

  it("has a menu of its sections, and marks the one that was chosen", () => {
    open(view());
    const menu = within(screen.getByRole("navigation", { name: "Settings sections" }));
    expect(menu.getAllByRole("button").map((b) => b.textContent)).toEqual(["Keys", "Speech on this laptop", "Send sessions to", "Apps on this computer", "Remembered voices", "Look and shortcuts"]);
    expect(menu.getByRole("button", { name: "Keys" }).getAttribute("aria-current")).toBe("true");
    fireEvent.click(menu.getByRole("button", { name: "Remembered voices" }));
    expect(menu.getByRole("button", { name: "Remembered voices" }).getAttribute("aria-current")).toBe("true");
    expect(menu.getByRole("button", { name: "Keys" }).getAttribute("aria-current")).toBeNull();
  });

  it("leaves out the sections that have nothing in them", () => {
    open(view({ integrations: [], deliveries: [], voices: [] }));
    const menu = within(screen.getByRole("navigation", { name: "Settings sections" }));
    expect(menu.getAllByRole("button").map((b) => b.textContent)).toEqual(["Keys", "Speech on this laptop", "Apps on this computer", "Look and shortcuts"]);
    expect(screen.queryByRole("region", { name: "Remembered voices" })).toBeNull();
  });

  it("keeps both keys in one section: a saved one can be replaced or removed, a missing one typed in", () => {
    const sent = open(view());
    const keys = section("Keys");
    expect(keys.getByText("Key saved")).toBeTruthy();
    expect(keys.getByText("No key")).toBeTruthy();
    // Claude has a key: no field until Replace is pressed.
    expect(keys.queryByLabelText("Anthropic API key")).toBeNull();
    fireEvent.click(keys.getByRole("button", { name: "Replace" }));
    expect(keys.getByLabelText("Anthropic API key")).toBeTruthy();

    fireEvent.change(keys.getByLabelText("Soniox API key"), { target: { value: "abc" } });
    fireEvent.click(keys.getAllByRole("button", { name: "Save key" }).at(-1)!);
    expect(sent.at(-1)).toEqual({ type: "settings.setSonioxKey", key: "abc" });
  });

  it("can't take a key when the computer can't keep secrets, and says why", () => {
    open(view({ secretsAvailable: false, claudeKeySet: false }));
    const keys = section("Keys");
    expect(keys.getByText(/can't store secrets securely.*still work/)).toBeTruthy();
    expect(keys.getByLabelText<HTMLInputElement>("Anthropic API key").disabled).toBe(true);
    expect(keys.getByLabelText<HTMLInputElement>("Soniox API key").disabled).toBe(true);
  });

  it("says it is asking Soniox about a key, and marks the field when the key is refused", async () => {
    let answer: (r: { ok: false; code: "STT_KEY_INVALID"; message: string }) => void = () => undefined;
    window.notetaker = stubBridge({ settings: () => new Promise((resolve) => (answer = resolve)) });
    render(<SettingsPage settings={view()} onChange={() => undefined} whisper={whisper} onWhisper={() => undefined} />);
    const keys = section("Keys");
    fireEvent.change(keys.getByLabelText("Soniox API key"), { target: { value: "abc" } });
    fireEvent.click(keys.getByRole("button", { name: "Save key" }));
    expect(keys.getByRole("status").textContent).toBe("Asking Soniox if the key works.");
    expect(keys.getByRole<HTMLButtonElement>("button", { name: "Checking…" }).disabled).toBe(true);

    answer({ ok: false, code: "STT_KEY_INVALID", message: "" });
    expect((await keys.findByRole("alert")).textContent).not.toBe("");
    expect(keys.getByLabelText("Soniox API key").getAttribute("aria-invalid")).toBe("true");
    expect(keys.queryByRole("status")).toBeNull();
    // The other key's field is not blamed.
    expect(keys.queryByLabelText("Anthropic API key")).toBeNull();
  });

  it("shows the download of a speech model as work in progress that can be cancelled", () => {
    const sent: unknown[] = [];
    window.notetaker = stubBridge({ whisper: async (c) => (sent.push(c), { ok: true, status: whisper }) });
    render(<SettingsPage settings={view()} onChange={() => undefined} whisper={{ ...whisper, installing: { phase: "model", receivedBytes: 310_000_000, totalBytes: 574_000_000 } }} onWhisper={() => undefined} />);
    const speech = section("Speech on this laptop");
    expect(speech.getByRole<HTMLProgressElement>("progressbar", { name: "Download progress" }).value).toBe(54);
    expect(speech.getByText("310 of 574 MB. If it stops, it continues from there.")).toBeTruthy();
    fireEvent.click(speech.getByRole("button", { name: "Cancel" }));
    expect(sent).toEqual([{ type: "whisper.cancel" }]);
  });

  it("says it is looking for speech models until it knows", () => {
    window.notetaker = stubBridge();
    render(<SettingsPage settings={view()} onChange={() => undefined} whisper={undefined} onWhisper={() => undefined} />);
    expect(section("Speech on this laptop").getByRole("status").textContent).toBe("Looking for speech models on this laptop.");
  });

  it("shows what was not delivered with the app it was for, and sends it again", () => {
    const sent = open(view());
    const send = section("Send sessions to");
    expect(send.getByText("Connected")).toBeTruthy();
    expect(send.getByText("Campaign: Witherwild")).toBeTruthy();
    expect(send.getByText("Not delivered")).toBeTruthy();
    expect(send.getByText(/could not be reached, 30 times/)).toBeTruthy();
    fireEvent.click(send.getByRole("button", { name: "Send again" }));
    expect(sent.at(-1)).toEqual({ type: "settings.retryDelivery", deliveryId: 7 });
  });

  it("asks for a connection code while an app is not connected", () => {
    const sent = open(view({ integrations: [{ id: "dualityheart", title: "dualityheart", connectable: true, connectedTo: null }], deliveries: [] }));
    const send = section("Send sessions to");
    expect(send.getByText("Not connected")).toBeTruthy();
    expect(send.getByText("Everything was delivered.")).toBeTruthy();
    fireEvent.change(send.getByLabelText("dualityheart connection code"), { target: { value: "code-1" } });
    fireEvent.click(send.getByRole("button", { name: "Connect" }));
    expect(sent.at(-1)).toEqual({ type: "settings.connectIntegration", integrationId: "dualityheart", code: "code-1" });
  });

  it("lists paired apps and remembered voices, each with its own way out", () => {
    const sent = open(view());
    const apps = section("Apps on this computer");
    expect(apps.getByText("dualityheart in Chrome")).toBeTruthy();
    fireEvent.click(apps.getByRole("button", { name: "Pair an app" }));
    expect(sent.at(-1)).toEqual({ type: "settings.createPairingCode" });
    fireEvent.click(section("Remembered voices").getByRole("button", { name: "Forget Goran" }));
    expect(sent.at(-1)).toEqual({ type: "settings.forgetVoice", personId: "per_1" });
  });

  it("shows the pairing code where the app is paired, and says when the local API is off", () => {
    const settings = view();
    open({ ...settings, localApi: { ...settings.localApi, pairing: { code: "482913", expiresAt: performance.timeOrigin + performance.now() + 90_000 } } });
    const apps = section("Apps on this computer");
    expect(apps.getByText("482913")).toBeTruthy();
    expect(apps.getByRole("button", { name: "New code" })).toBeTruthy();
    cleanup();
    open(view({ localApi: { port: null, clients: [] } }));
    expect(section("Apps on this computer").getByRole("alert").textContent).toBe("Other apps can't reach Notetaker: its local API did not start.");
    cleanup();
    open(view({ localApi: { port: null, problem: "API_PORTS_TAKEN", clients: [] } }));
    expect(section("Apps on this computer").getByRole("alert").textContent).toMatch(/other programs are using every port it can listen on/);
    expect(screen.queryByRole("button", { name: "Pair an app" })).toBeNull();
  });

  it("offers the speech models as cards, says which is in use, and downloads another", () => {
    const sent = open(view());
    const speech = section("Speech on this laptop");
    expect(speech.getByRole<HTMLInputElement>("radio", { name: /Base, 148 MB/ }).checked).toBe(true);
    expect(speech.getByText("In use", { selector: ".badge" })).toBeTruthy();
    fireEvent.click(speech.getByRole("radio", { name: /Large turbo, 574 MB/ }));
    fireEvent.click(speech.getByRole("button", { name: /Download and use/ }));
    expect(sent.at(-1)).toEqual({ type: "whisper.install", model: "large-v3-turbo-q5_0" });
  });

  it("changes the theme and the background shortcuts", async () => {
    const sent = open(view());
    const look = section("Look and shortcuts");
    fireEvent.click(within(look.getByRole("group", { name: "Theme" })).getByRole("button", { name: "Dark" }));
    expect(sent.at(-1)).toEqual({ type: "settings.setTheme", theme: "dark" });
    // Nothing else can be changed while a change is on its way.
    const keys = look.getByRole<HTMLButtonElement>("switch", { name: "Shortcuts in the background" });
    await waitFor(() => expect(keys.disabled).toBe(false));
    fireEvent.click(keys);
    expect(sent.at(-1)).toEqual({ type: "settings.setBackgroundShortcuts", enabled: true });
  });

  it("saves, replaces and removes the Anthropic key, and says what happened", async () => {
    const sent = open(view({ claudeKeySet: false }));
    const keys = section("Keys");
    const save = keys.getAllByRole<HTMLButtonElement>("button", { name: "Save key" })[0]!;
    expect(save.disabled).toBe(true);
    fireEvent.change(keys.getByLabelText("Anthropic API key"), { target: { value: "sk-ant-1" } });
    fireEvent.click(save);
    expect(sent.at(-1)).toEqual({ type: "settings.setClaudeKey", key: "sk-ant-1" });
    expect((await keys.findByRole("status")).textContent).toBe("Saved. Notes start with the next session.");
    cleanup();

    const again = open(view({ sonioxKeySet: true }));
    const saved = section("Keys");
    fireEvent.click(saved.getAllByRole("button", { name: "Replace" })[1]!);
    fireEvent.click(saved.getByRole("button", { name: "Cancel" }));
    expect(saved.queryByLabelText("Soniox API key")).toBeNull();
    fireEvent.click(saved.getAllByRole("button", { name: "Replace" })[0]!);
    fireEvent.click(saved.getByRole("button", { name: "Cancel" }));
    expect(saved.queryByLabelText("Anthropic API key")).toBeNull();
    fireEvent.click(saved.getAllByRole("button", { name: "Remove" })[0]!);
    expect(again.at(-1)).toEqual({ type: "settings.clearClaudeKey" });
    await saved.findByText("Key removed. Notes are off.");
    fireEvent.click(saved.getAllByRole("button", { name: "Remove" })[1]!);
    expect(again.at(-1)).toEqual({ type: "settings.clearSonioxKey" });
  });

  it("disconnects an app on the internet and one on this computer", async () => {
    const sent = open(view());
    fireEvent.click(section("Send sessions to").getByRole("button", { name: "Disconnect" }));
    expect(sent.at(-1)).toEqual({ type: "settings.disconnectIntegration", integrationId: "dualityheart" });
    await section("Send sessions to").findByText("dualityheart disconnected. New sessions stay private.");
    fireEvent.click(section("Apps on this computer").getByRole("button", { name: "Disconnect" }));
    expect(sent.at(-1)).toEqual({ type: "settings.revokeApiClient", clientId: "cli_1" });
  });

  it("says a refused connection code in the section it belongs to", async () => {
    window.notetaker = stubBridge({ settings: async () => ({ ok: false, code: "INPUT_INVALID", message: "" }) });
    render(<SettingsPage settings={view({ integrations: [{ id: "dualityheart", title: "dualityheart", connectable: true, connectedTo: null }] })} onChange={() => undefined} whisper={whisper} onWhisper={() => undefined} />);
    const send = section("Send sessions to");
    fireEvent.change(send.getByLabelText("dualityheart connection code"), { target: { value: "wrong" } });
    fireEvent.click(send.getByRole("button", { name: "Connect" }));
    expect((await send.findByRole("alert")).textContent).not.toBe("");
    expect(send.getByLabelText("dualityheart connection code").getAttribute("aria-invalid")).toBe("true");
    expect(section("Keys").queryByRole("alert")).toBeNull();
  });

  it("tells a delivery that is tried again from one that waits, and a program without a web origin", () => {
    const base = view();
    open(view({
      deliveries: [
        { ...base.deliveries[0]!, id: 8, status: "retrying", attempts: 3, sessionTitle: "" },
        { ...base.deliveries[0]!, id: 9, status: "waiting", attempts: 0, kind: "notes" },
        { ...base.deliveries[0]!, id: 10, status: "failed", attempts: 1 },
      ],
      localApi: { port: 47913, clients: [{ id: "cli_2", name: "A script", origin: null, createdAt: 0 }] },
      backgroundShortcuts: { enabled: true, unavailable: ["Ctrl+Shift+S"] },
    }));
    const send = section("Send sessions to");
    expect(send.getByText("Untitled session, summary")).toBeTruthy();
    expect(send.getByText("Retrying")).toBeTruthy();
    expect(send.getByText(/attempt 3, next at/)).toBeTruthy();
    expect(send.getByText("Waiting")).toBeTruthy();
    expect(send.getByText(/could not be reached, 1 time\./)).toBeTruthy();
    expect(section("Apps on this computer").getByText(/^Local program, paired on/)).toBeTruthy();
    const look = section("Look and shortcuts");
    expect(look.getByText(/Another program already uses Ctrl\+Shift\+S/)).toBeTruthy();
    expect(look.getByRole("switch", { name: "Shortcuts in the background" }).getAttribute("aria-checked")).toBe("true");
  });

  it("says when the pairing code ran out", () => {
    const settings = view();
    open({ ...settings, localApi: { ...settings.localApi, pairing: { code: "482913", expiresAt: 0 } } });
    expect(section("Apps on this computer").getByText(/The pairing code expired before it was used/)).toBeTruthy();
  });

  it("switches to a downloaded speech model, and says what stands in the way", async () => {
    const both: WhisperStatus = { ...whisper, options: whisper.options.map((o) => ({ ...o, installed: true })) };
    const sent: unknown[] = [];
    const show = (status: WhisperStatus, answer: object = { ok: true, status }) => {
      cleanup();
      window.notetaker = stubBridge({ whisper: async (c) => (sent.push(c), answer as never) });
      render(<SettingsPage settings={view()} onChange={() => undefined} whisper={status} onWhisper={() => undefined} />);
      return section("Speech on this laptop");
    };
    let speech = show(both);
    expect(speech.getByRole<HTMLButtonElement>("button", { name: "In use" }).disabled).toBe(true);
    expect(speech.getByText("Downloaded")).toBeTruthy();
    fireEvent.click(speech.getByRole("radio", { name: /Large turbo/ }));
    fireEvent.click(speech.getByRole("button", { name: "Use this model" }));
    expect(sent.at(-1)).toEqual({ type: "whisper.select", model: "large-v3-turbo-q5_0" });

    // A model file set from outside wins over the choice.
    speech = show({ ...both, overridden: true });
    expect(speech.getByText(/NOTETAKER_WHISPER_MODEL is set/)).toBeTruthy();

    speech = show({ ...whisper, lastError: "WHISPER_DOWNLOAD_FAILED" }, { ok: false, code: "WHISPER_DOWNLOAD_FAILED", message: "" });
    expect(speech.getAllByRole("alert")).toHaveLength(1);
    fireEvent.click(speech.getByRole("radio", { name: /Large turbo/ }));
    fireEvent.click(speech.getByRole("button", { name: /Download and use/ }));
    await waitFor(() => expect(speech.getAllByRole("alert")).toHaveLength(2));

    speech = show({ ...whisper, ready: false, serverInstalled: false, installing: { phase: "binary", receivedBytes: 0, totalBytes: 0 } });
    expect(speech.getByText("Whisper program")).toBeTruthy();
    speech = show({ ...whisper, ready: false, serverInstalled: false });
    fireEvent.click(speech.getByRole("radio", { name: /Large turbo/ }));
    expect(speech.getByRole("button", { name: "Download Whisper (583 MB)" })).toBeTruthy();
    speech = show({ ...whisper, ready: false, serverInstalled: false, canDownloadServer: false });
    expect(speech.queryByRole("radio")).toBeNull();
    expect(speech.getByText(/README/)).toBeTruthy();
  });
});

describe("the Settings page, the Soniox price", () => {
  const listed = { usdPerHour: 0.1, asOf: "2027-01-02" };

  it("shows what Soniox listed and when, and saves that price only when asked", async () => {
    const sent = open(view({ sonioxPrice: { usdPerHour: null, listed } }));
    const keys = section("Keys");
    expect(keys.getByText(/On 2 January 2027 Soniox listed \$0\.10 per hour for recordings\. Until a price is saved, no cost is shown\./)).toBeTruthy();
    expect(keys.getByRole<HTMLButtonElement>("button", { name: "Save price" }).disabled).toBe(true);
    fireEvent.click(keys.getByRole("button", { name: "Use $0.10" }));
    await waitFor(() => expect(sent).toContainEqual({ type: "settings.setSonioxPrice", usdPerHour: 0.1 }));
  });

  it("saves a typed price, refuses what is no price, and removes a saved one", async () => {
    const sent = open(view({ sonioxPrice: { usdPerHour: 0.1, listed } }));
    const keys = section("Keys");
    const field = keys.getByLabelText<HTMLInputElement>("Price per hour of a recording, in US dollars");
    expect(field.value).toBe("0.1");
    expect(keys.getByRole<HTMLButtonElement>("button", { name: "Save price" }).disabled).toBe(true);
    fireEvent.change(field, { target: { value: "free" } });
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(keys.getByRole<HTMLButtonElement>("button", { name: "Save price" }).disabled).toBe(true);
    fireEvent.change(field, { target: { value: "0,15" } });
    fireEvent.click(keys.getByRole("button", { name: "Save price" }));
    await waitFor(() => expect(sent).toContainEqual({ type: "settings.setSonioxPrice", usdPerHour: 0.15 }));
    fireEvent.click(keys.getByRole("button", { name: "Remove price" }));
    await waitFor(() => expect(sent).toContainEqual({ type: "settings.setSonioxPrice", usdPerHour: null }));
  });

  it("has no price field where the host offers none", () => {
    open(view());
    expect(section("Keys").queryByLabelText("Price per hour of a recording, in US dollars")).toBeNull();
  });
});

describe("the Settings page, Markdown copies", () => {
  it("is off until a folder is chosen", async () => {
    const sent = open(view({ autoExport: { folder: null } }));
    const copies = section("Markdown copies");
    expect(copies.getByText("Off")).toBeTruthy();
    expect(copies.getByText("No folder is chosen, so no copies are written.")).toBeTruthy();
    expect(copies.queryByRole("button", { name: "Turn off" })).toBeNull();
    fireEvent.click(copies.getByRole("button", { name: "Choose a folder" }));
    await waitFor(() => expect(sent).toContainEqual({ type: "settings.chooseExportFolder" }));
  });

  it("shows the folder, and can change it or turn the copies off", async () => {
    const sent = open(view({ autoExport: { folder: "C:\\Users\\Ana\\Notes" } }));
    const copies = section("Markdown copies");
    expect(copies.getByText("On")).toBeTruthy();
    expect(copies.getByText("C:\\Users\\Ana\\Notes")).toBeTruthy();
    expect(copies.getByRole("button", { name: "Change folder" })).toBeTruthy();
    fireEvent.click(copies.getByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(sent).toContainEqual({ type: "settings.clearExportFolder" }));
    expect(await copies.findByText("Turned off. The files already written stay.")).toBeTruthy();
  });

  it("has no such section where the host offers none", () => {
    open(view());
    expect(screen.queryByRole("region", { name: "Markdown copies" })).toBeNull();
  });
});
