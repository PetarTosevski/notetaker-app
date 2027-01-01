// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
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
    return <StartPage form={form} onChange={setForm} onStart={() => undefined} busy={false} settings={settings({ sonioxKeySet: o.sonioxKeySet ?? false })} whisperReady={o.whisperReady ?? false} onOpenSession={() => undefined} onShowHistory={() => undefined} onOpenSettings={() => undefined} />;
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
    render(<StartPage form={form} onChange={() => undefined} onStart={() => undefined} busy={false} settings={view} whisperReady={false} onOpenSession={(id) => went.push(id)} onShowHistory={() => undefined} onOpenSettings={() => went.push("settings")} />);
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
    expect(first.queryByRole("button", { name: "Add a Claude key" })).toBeNull();
    fireEvent.click(first.getByRole("button", { name: "Add a Soniox key" }));
    expect(went).toEqual(["settings"]);
  });

  it("lists the last sessions once there are some", async () => {
    const went = show(settings(), [{ id: "ses_1", title: "Weekly sync", profile: "meeting", status: "done", channels: ["mic"], sttEngine: "none", languages: [], createdAt: 1_000 }]);
    fireEvent.click(await screen.findByRole("button", { name: /Weekly sync/ }));
    expect(went).toEqual(["ses_1"]);
    expect(screen.queryByRole("region", { name: "Record your first session" })).toBeNull();
  });
});
