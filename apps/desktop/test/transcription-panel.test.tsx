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
