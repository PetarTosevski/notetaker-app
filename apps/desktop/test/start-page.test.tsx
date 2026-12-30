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

describe("StartPage: what happens while recording", () => {
  it("records only by default, and offers a live transcript on this laptop or with Soniox", () => {
    const form = open({ whisperReady: true, sonioxKeySet: true });
    expect(radio(/Record only/).checked).toBe(true);
    expect(screen.getByText(/Audio stays on this laptop/)).toBeTruthy();

    fireEvent.click(radio(/Live transcript with Soniox/));
    expect(form()).toMatchObject({ liveTranscript: true, liveEngine: "soniox" });
    // Said before recording starts: this choice sends audio away.
    expect(screen.getByText(/The audio goes to Soniox as you speak/)).toBeTruthy();
    expect(screen.queryByText(/Audio stays on this laptop/)).toBeNull();
    expect(screen.queryByText("Private by default")).toBeNull();

    fireEvent.click(radio(/Live transcript on this laptop/));
    expect(form()).toMatchObject({ liveTranscript: true, liveEngine: "local" });
    expect(screen.getByText(/Audio stays on this laptop/)).toBeTruthy();

    fireEvent.click(radio(/Record only/));
    expect(form().liveTranscript).toBe(false);
  });

  it("can't choose a way that isn't set up, and says what it needs", () => {
    open();
    expect(radio(/Live transcript with Soniox/).disabled).toBe(true);
    expect(radio(/Live transcript on this laptop/).disabled).toBe(true);
    expect(screen.getByText("Add a Soniox API key in Settings to use it.")).toBeTruthy();
    expect(screen.getByText("Needs a speech model: download one in Settings.")).toBeTruthy();
    expect(radio(/Record only/).disabled).toBe(false);
  });
});
