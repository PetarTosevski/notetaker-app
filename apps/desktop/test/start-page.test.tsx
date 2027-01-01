// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { SettingsView } from "@notetaker/protocol";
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
    return <StartPage form={form} onChange={setForm} onStart={() => undefined} busy={false} settings={settings({ sonioxKeySet: o.sonioxKeySet ?? false })} whisperReady={o.whisperReady ?? false} onOpenSession={() => undefined} onShowHistory={() => undefined} />;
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
