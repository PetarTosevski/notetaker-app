// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { TranscriptionStatus } from "@notetaker/protocol";
import { TranscriptionPanel } from "../src/renderer/TranscriptionPanel.js";
import { stubBridge } from "./bridge-stub.js";

afterEach(cleanup);

const local = { id: "local", title: "On this laptop", cloud: false, model: "BuzzASR" };
const soniox = { id: "soniox", title: "Soniox", cloud: true, model: "stt-async-v6" };
const ready = (over: Partial<TranscriptionStatus> = {}): TranscriptionStatus => ({ sessionId: "ses_1", state: "ready", progress: 0, model: "BuzzASR", engine: "local", engines: [local, soniox], languages: ["mk"], glossary: [], ...over });

function open(status: TranscriptionStatus) {
  const sent: unknown[] = [];
  window.notetaker = stubBridge({ transcription: async (c) => (sent.push(c), { ok: true, status }) });
  // `again` leaves the trim choice out; the form is the same.
  render(<TranscriptionPanel sessionId="ses_1" startedAt={0} onPlay={() => undefined} onDone={() => undefined} again />);
  return sent;
}
const radio = (name: RegExp) => screen.getByRole<HTMLInputElement>("radio", { name });

describe("TranscriptionPanel", () => {
  it("offers this laptop and Soniox, says what Soniox uploads, and starts with the one picked", async () => {
    const sent = open(ready({ state: "done" }));
    fireEvent.click(await screen.findByRole("button", { name: "Transcribe again…" }));
    expect(radio(/On this laptop/).checked).toBe(true);
    expect(screen.getByText(/Runs on this laptop/)).toBeTruthy();

    fireEvent.click(radio(/Soniox/));
    expect(radio(/Soniox/).checked).toBe(true);
    expect(screen.getByText(/The recording is sent to Soniox whole and deleted there/)).toBeTruthy();
    expect(screen.queryByText(/Runs on this laptop/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Transcribe again" }));
    expect(sent.at(-1)).toMatchObject({ type: "transcription.start", sessionId: "ses_1", engine: "soniox", again: true });
  });

  it("can't pick Soniox without a key, and says where to add one", async () => {
    open(ready({ state: "done", engines: [local, { ...soniox, model: null }] }));
    fireEvent.click(await screen.findByRole("button", { name: "Transcribe again…" }));
    expect(radio(/Soniox/).disabled).toBe(true);
    expect(screen.getByText("Add a Soniox API key in Settings to use it.")).toBeTruthy();
  });

  it("warns that changing the way of a started transcript starts it over", async () => {
    open(ready({ state: "partial", again: true, progress: 0.4, engine: "soniox", model: "stt-async-v6" }));
    expect(await screen.findByRole("button", { name: "Continue transcribing (40%)" })).toBeTruthy();
    expect(radio(/Soniox/).checked).toBe(true);
    fireEvent.click(radio(/On this laptop/));
    expect(screen.getByText(/was made the other way and will be done again/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Transcribe again" })).toBeTruthy();
  });

  it("says what Soniox is doing while it runs, and when it had to go in pieces", async () => {
    const running = { sessionId: "ses_1", state: "running" as const, progress: 0, model: "stt-async-v6", engine: "soniox", languages: ["mk"] };
    open({ ...running, phase: "upload" });
    expect(await screen.findByText(/Uploading the recording to Soniox/)).toBeTruthy();
    expect(screen.getByText(/Keep the laptop online/)).toBeTruthy();
    cleanup();
    open({ ...running, phase: "wait" });
    expect(await screen.findByText(/Soniox is transcribing it/)).toBeTruthy();
    cleanup();
    open({ ...running, phase: "transcribe", progress: 0.1, inPieces: true });
    expect(await screen.findByText(/could not take the recording whole/)).toBeTruthy();
    expect(screen.getByText(/Uploading and waiting for the first result/)).toBeTruthy();
  });
});

describe("TranscriptionPanel, time and cost before it starts", () => {
  const card = (name: RegExp) => radio(name).closest("label")!.textContent;
  const hour = 3_600_000;

  it("says how long each way takes from earlier transcriptions here, and what Soniox would cost", async () => {
    open(ready({ state: "done", audioMs: 2 * hour, recordingMs: 4 * hour, engines: [{ ...local, speed: 1.5 }, { ...soniox, speed: 0.05, usdPerHour: 0.1 }] }));
    fireEvent.click(await screen.findByRole("button", { name: "Transcribe again…" }));
    // This laptop hears the chosen stretch; Soniox is sent the whole recording.
    expect(card(/On this laptop/)).toContain("Private and free. Takes about 3 h 0 min, going by earlier transcriptions here.");
    expect(card(/Soniox/)).toContain("Takes about 12 minutes, going by earlier transcriptions here. Costs about $0.40 at $0.10 per hour (an estimate).");
  });

  it("says there is no estimate yet instead of inventing one, and where to give the price", async () => {
    open(ready({ state: "done", audioMs: hour, recordingMs: hour, engines: [{ ...local, speed: null }, { ...soniox, speed: null, usdPerHour: null }] }));
    fireEvent.click(await screen.findByRole("button", { name: "Transcribe again…" }));
    expect(card(/On this laptop/)).toContain("No time estimate yet: nothing has been transcribed this way on this laptop.");
    expect(card(/Soniox/)).toContain("Set its price per hour in Settings to see what this recording would cost.");
    expect(card(/Soniox/)).not.toContain("$0");
  });

  it("estimates only what is left of a started transcript", async () => {
    open(ready({ state: "partial", again: true, progress: 0.5, audioMs: 2 * hour, recordingMs: 2 * hour, engines: [{ ...local, speed: 1 }, { ...soniox, speed: 0.1, usdPerHour: 0.1 }] }));
    await screen.findByRole("button", { name: "Continue transcribing (50%)" });
    expect(card(/On this laptop/)).toContain("Takes about 60 minutes");
    expect(card(/Soniox/)).toContain("Takes about 12 minutes");
  });

  it("says nothing about time or cost when the app gives none", async () => {
    open(ready({ state: "done" }));
    fireEvent.click(await screen.findByRole("button", { name: "Transcribe again…" }));
    expect(card(/On this laptop/)).toBe("On this laptopPrivate and free.");
    expect(card(/Soniox/)).toBe("SonioxUploads this recording's audio to Soniox.");
  });
});
