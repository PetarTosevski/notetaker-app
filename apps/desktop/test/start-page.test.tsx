// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { NotetakerBridge } from "../src/shared/bridge.js";
import type { Session, SettingsView } from "@notetaker/protocol";
import { StartPage, type StartForm } from "../src/renderer/StartPage.js";
import { stubBridge } from "./bridge-stub.js";

afterEach(cleanup);

const settings = (over: Partial<SettingsView> = {}) => ({ claudeKeySet: false, sonioxKeySet: false, secretsAvailable: true, systemAudio: false, micProcessing: true, profiles: [{ id: "meeting", title: "Meeting" }], integrations: [], deliveries: [], ...over }) as SettingsView;

function open(o: { whisperReady?: boolean; sonioxKeySet?: boolean } = {}) {
  window.notetaker = stubBridge();
  let latest: StartForm = { title: "", profile: "meeting", callAudio: false, liveTranscript: false, liveEngine: "local", languages: "", shareWith: [] };
  function Page() {
    const [form, setForm] = useState(latest);
    latest = form;
    return <StartPage form={form} onChange={setForm} onStart={() => undefined} busy={false} settings={settings({ sonioxKeySet: o.sonioxKeySet ?? false })} whisperReady={o.whisperReady ?? false} onOpenSession={() => undefined} onShowHistory={() => undefined} onOpenSettings={() => undefined} onSettings={() => undefined} />;
  }
  render(<Page />);
  return () => latest;
}
const radio = (name: RegExp) => screen.getByRole<HTMLInputElement>("radio", { name });

/** The "Where this session goes" table, as rows of text. */
const where = () => [...document.querySelectorAll(".where dt")].map((dt) => `${dt.textContent}: ${dt.nextElementSibling?.querySelector("strong")?.textContent}`);

describe("StartPage: what happens while recording", () => {
  it("records only by default, and offers a live transcript on this laptop or with Soniox", () => {
    const form = open({ whisperReady: true, sonioxKeySet: true });
    expect(radio(/Only record/).checked).toBe(true);
    expect(where()).toEqual(["Audio: This laptop", "Transcript: Later", "Notes: Later", "Other apps: None"]);

    fireEvent.click(radio(/Live transcript with Soniox/));
    expect(form()).toMatchObject({ liveTranscript: true, liveEngine: "soniox" });
    // Said before recording starts: this choice sends audio away.
    expect(where()).toEqual(["Audio: This laptop", "Live words: Soniox", "Notes: Off", "Other apps: None"]);
    expect(screen.getByText("Gets the audio as you speak.")).toBeTruthy();
    expect(document.querySelector(".where strong.send")?.textContent).toBe("Soniox");

    fireEvent.click(radio(/Live transcript on this laptop/));
    expect(form()).toMatchObject({ liveTranscript: true, liveEngine: "local" });
    expect(where()[1]).toBe("Live words: This laptop");
    expect(document.querySelector(".where strong.send")).toBeNull();

    fireEvent.click(radio(/Only record/));
    expect(form().liveTranscript).toBe(false);
  });

  it("says what each way costs", () => {
    open({ whisperReady: true, sonioxKeySet: true });
    expect([...document.querySelectorAll(".card .price")].map((e) => e.textContent)).toEqual(["Free", "Free", "About $0.12 per hour"]);
  });

  it("can't choose a way that isn't set up, and says what it needs", () => {
    open();
    expect(radio(/Live transcript with Soniox/).disabled).toBe(true);
    expect(radio(/Live transcript on this laptop/).disabled).toBe(true);
    expect(screen.getByText("Needs a Soniox key. Add it in Settings.")).toBeTruthy();
    expect(screen.getByText("Needs a speech model. Download one in Settings.")).toBeTruthy();
    expect(radio(/Only record/).disabled).toBe(false);
  });
});

describe("StartPage: before there is anything to show", () => {
  const form: StartForm = { title: "", profile: "meeting", callAudio: false, liveTranscript: false, liveEngine: "local", languages: "", shareWith: [] };
  function show(view: SettingsView | undefined, sessions: Session[]) {
    const went: string[] = [];
    window.notetaker = stubBridge({ query: async () => ({ ok: true, sessions }) });
    render(<StartPage form={form} onChange={() => undefined} onStart={() => undefined} busy={false} settings={view} whisperReady={false} onOpenSession={(id) => went.push(id)} onShowHistory={() => undefined} onOpenSettings={() => went.push("settings")} onSettings={() => undefined} />);
    return went;
  }

  it("can start while the settings are still being read", () => {
    show(undefined, []);
    expect(screen.getByRole("status").textContent).toBe("Reading your settings. You can already press Start.");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /Start recording/ }).disabled).toBe(false);
  });

  it("on the first run, says recording works right away and leads to the keys that are missing", async () => {
    const went = show(settings({ claudeKeySet: true }), []);
    const first = within(await screen.findByRole("region", { name: "Record your first session" }));
    // Claude has a key already; only Soniox is offered.
    expect(first.getByText("Key saved")).toBeTruthy();
    expect(first.queryByRole("button", { name: "Add an Anthropic key" })).toBeNull();
    fireEvent.click(first.getByRole("button", { name: "Add a Soniox key" }));
    expect(went).toEqual(["settings"]);
  });

  it("says when the sessions folder can't be used, and leads to Settings", () => {
    const went = show(settings({ sessionsFolder: { path: "/app/sessions", chosen: true, problem: { code: "SESSIONS_FOLDER_UNUSABLE", folder: "E:\\Notes" } } }), []);
    const alert = within(screen.getByRole("alert"));
    expect(screen.getByRole("alert").textContent).toMatch(/^Notetaker can't write to your sessions folder, E:\\Notes\. This session will be kept in the app's own folder instead\./);
    fireEvent.click(alert.getByRole("button", { name: "Open Settings" }));
    expect(went).toEqual(["settings"]);
    cleanup();
    show(settings({ sessionsFolder: { path: "/docs/Notetaker", chosen: false } }), []);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("lists the last sessions once there are some", async () => {
    const went = show(settings(), [{ id: "ses_1", title: "Weekly sync", profile: "meeting", status: "done", channels: ["mic"], sttEngine: "none", languages: [], createdAt: 1_000 }]);
    fireEvent.click(await screen.findByRole("button", { name: /Weekly sync/ }));
    expect(went).toEqual(["ses_1"]);
    expect(screen.queryByRole("region", { name: "Record your first session" })).toBeNull();
  });
});

describe("StartPage: which microphone records", () => {
  const form: StartForm = { title: "", profile: "meeting", callAudio: false, liveTranscript: false, liveEngine: "local", languages: "", shareWith: [] };
  const device = (kind: string, deviceId: string, label: string) => ({ kind, deviceId, label });
  const CONNECTED = [device("audioinput", "default", "Default - Table mic"), device("audioinput", "communications", "Communications - Headset"), device("audioinput", "mic-table", "Table mic"), device("audioinput", "mic-head", "Headset"), device("audiooutput", "out-1", "Speakers")];

  /** The page with these devices connected; the saved choice is kept as main would keep it. */
  function show(devices: ReturnType<typeof device>[], chosen: SettingsView["microphone"] = null) {
    const sent: unknown[] = [];
    let plug = () => undefined as void;
    const state = { devices };
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { enumerateDevices: async () => state.devices, addEventListener: (_: string, l: () => void) => void (plug = l), removeEventListener: () => undefined },
    });
    const bridge: Partial<NotetakerBridge> = {
      settings: async (command) => {
        sent.push(command);
        return { ok: true, settings: settings({ microphone: (command as { microphone: SettingsView["microphone"] }).microphone }) };
      },
    };
    window.notetaker = stubBridge(bridge);
    function Page() {
      const [view, setView] = useState(settings({ microphone: chosen }));
      return <StartPage form={form} onChange={() => undefined} onStart={() => undefined} busy={false} settings={view} whisperReady={false} onOpenSession={() => undefined} onShowHistory={() => undefined} onOpenSettings={() => undefined} onSettings={setView} />;
    }
    render(<Page />);
    return { sent, replug: (next: ReturnType<typeof device>[]) => ((state.devices = next), plug()) };
  }
  afterEach(() => void Reflect.deleteProperty(navigator, "mediaDevices"));
  const picker = () => screen.getByRole<HTMLSelectElement>("combobox", { name: "Microphone" });
  const offered = () => [...picker().options].map((o) => o.textContent);

  it("offers the connected microphones and remembers the one that is picked", async () => {
    const { sent } = show(CONNECTED);
    await screen.findByRole("option", { name: "Headset" });
    // "default" and "communications" stand for one of the others, and speakers are no microphone.
    expect(offered()).toEqual(["The computer's default", "Table mic", "Headset"]);
    expect(picker().value).toBe("");

    fireEvent.change(picker(), { target: { value: "mic-head" } });
    await screen.findByDisplayValue("Headset");
    expect(sent).toEqual([{ type: "settings.setMicrophone", microphone: { deviceId: "mic-head", label: "Headset" } }]);

    fireEvent.change(picker(), { target: { value: "" } });
    await screen.findByDisplayValue("The computer's default");
    expect(sent[1]).toEqual({ type: "settings.setMicrophone", microphone: null });
  });

  it("says when the chosen microphone isn't connected, and sees it come back", async () => {
    const { replug } = show([CONNECTED[2]!], { deviceId: "mic-head", label: "Headset" });
    await screen.findByRole("option", { name: "Table mic" });
    expect(offered()).toEqual(["The computer's default", "Table mic", "Headset (not connected)"]);
    expect(picker().value).toBe("mic-head");
    expect(document.getElementById("mic-hint")?.textContent).toBe("Headset isn't connected. If it still isn't when you start, the computer's default microphone records.");

    replug(CONNECTED);
    await screen.findByRole("option", { name: "Headset" });
    expect(offered()).toEqual(["The computer's default", "Table mic", "Headset"]);
    expect(document.getElementById("mic-hint")?.className).toBe("muted small");
  });

  it("finds the chosen microphone by its name when its id changed", async () => {
    show(CONNECTED, { deviceId: "old-id", label: "Table mic" });
    await screen.findByRole("option", { name: "Headset" });
    expect(picker().value).toBe("mic-table");
    expect(offered()).toHaveLength(3);
  });

  it("offers only the default where no microphone can be listed", () => {
    show([]);
    expect(offered()).toEqual(["The computer's default"]);
  });
});
