// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RecordingPart, Session, SessionSpeakers, Summary, TranscriptSegment, TranscriptionStatus } from "@notetaker/protocol";
import { SummaryPage } from "../src/renderer/SummaryPage.js";
import { initialTranscript, type TranscriptState } from "../src/renderer/transcript-state.js";
import type { NotetakerBridge } from "../src/shared/bridge.js";
import { stubBridge } from "./bridge-stub.js";

const session: Session = { id: "ses_1", title: "The Black Mire", profile: "ttrpg-session", status: "done", channels: ["mic"], sttEngine: "whisper-local", languages: ["mk"], createdAt: 1_000, startedAt: 1_000, endedAt: 121_000 };
const line = (seq: number, text: string): TranscriptSegment => ({ id: `seg_${seq}`, sessionId: "ses_1", seq, channel: "mic", text, startMs: seq * 10_000, endMs: seq * 10_000 + 8_000 });
// Ана says three lines, the second speaker one.
const segments = [line(0, "Добредојдовте назад."), line(1, "Го отворам ковчегот."), line(2, "Наоѓаш сребрен клуч."), line(3, "Одиме кон мочуриштето.")];
const turn = (seq: number, speaker: number) => ({ channel: "mic" as const, startMs: seq * 10_000, endMs: seq * 10_000 + 8_000, speaker });
const speakers: SessionSpeakers = { sessionId: "ses_1", turns: [turn(0, 1), turn(1, 2), turn(2, 1), turn(3, 1)], renames: [{ speaker: 1, name: "Ана", at: 5 }], createdAt: 5 };
const summary: Summary = {
  sessionId: "ses_1",
  keynote: "The party finds a silver key.",
  overview: "First paragraph.\n\nSecond paragraph.",
  sections: [{ key: "loot", title: "Loot", items: [{ text: "A silver key", sourceSegmentIds: ["seg_2"] }] }],
  chapters: [
    { title: "The chest", firstSeq: 0, lastSeq: 2, startMs: 0, endMs: 28_000, brief: "They open it.", details: [{ text: "The key was inside.", sourceSegmentIds: ["seg_2"] }] },
    { title: "To the mire", firstSeq: 3, lastSeq: 3, startMs: 30_000, endMs: 38_000, brief: "They leave.", details: [] },
  ],
  createdAt: 9,
};
const part: RecordingPart = { id: "part_1", channel: "mic", file: "mic-001.webm", startedAt: 1_000, status: "ready", durationMs: 120_000 };

const state = (over: Partial<TranscriptState> = {}): TranscriptState => ({ ...initialTranscript, session, status: "done", segments, speakers, summary, ...over });
const open = (over: Partial<TranscriptState> = {}, bridge: Partial<NotetakerBridge> = {}) => {
  window.notetaker = stubBridge(bridge);
  return render(<SummaryPage state={state(over)} settings={undefined} canRetry={false} onRetrySummary={() => undefined} onTranscribed={() => undefined} />);
};
const withAudio: Partial<NotetakerBridge> = { recordingParts: async () => ({ ok: true, parts: [part] }) };
const tab = (name: RegExp) => screen.getByRole("tab", { name });
const pane = (id: string) => document.getElementById(id)!;
const shownLines = () => [...pane("pane-transcript").querySelectorAll(".line .text")].map((e) => e.textContent);

let played: number[];
beforeEach(() => {
  played = [];
  // jsdom has no audio output and lays nothing out.
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async function (this: HTMLMediaElement) {
    played.push(this.currentTime);
  });
  Element.prototype.scrollIntoView = () => undefined;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("a session's page", () => {
  it("opens on the summary and shows one part at a time", () => {
    open();
    expect(tab(/Summary/).getAttribute("aria-selected")).toBe("true");
    expect(pane("pane-summary").hidden).toBe(false);
    expect(pane("pane-transcript").hidden).toBe(true);
    expect(screen.getByText("The party finds a silver key.")).toBeTruthy();
    expect(screen.getByText("Second paragraph.")).toBeTruthy();

    fireEvent.click(tab(/Key points/));
    expect(pane("pane-points").hidden).toBe(false);
    expect(pane("pane-summary").hidden).toBe(true);

    fireEvent.click(tab(/Transcript/));
    expect(tab(/Transcript/).getAttribute("aria-selected")).toBe("true");
    expect(shownLines()).toHaveLength(4);
  });

  it("opens on the transcript when there is no summary yet, and has no key points tab", () => {
    open({ summary: undefined });
    expect(tab(/Transcript/).getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByRole("tab", { name: /Key points|Notes/ })).toBeNull();
  });

  it("keeps a chapter's details closed until it is opened", () => {
    open();
    const chapter = screen.getByText("The chest").closest("details")!;
    expect(chapter.open).toBe(false);
    expect(within(chapter).getByText("They open it.")).toBeTruthy();
    expect(within(chapter).getByText("Ана")).toBeTruthy();
    chapter.open = true;
    fireEvent(chapter, new Event("toggle"));
    expect(within(chapter).getByText("The key was inside.")).toBeTruthy();
    // No audio: nothing to play from.
    expect(within(chapter).queryByRole("button", { name: "Play from here" })).toBeNull();
  });

  it("shows one speaker's lines from a chip, and everyone again", () => {
    open();
    const chips = within(screen.getByRole("list", { name: "Who talked" }));
    expect(chips.getAllByRole("button").map((b) => b.textContent)).toEqual(["Ана 75%", "Speaker 2 25%"]);
    fireEvent.click(chips.getByRole("button", { name: /Speaker 2/ }));
    expect(tab(/Transcript/).getAttribute("aria-selected")).toBe("true");
    expect(shownLines()).toEqual(["Го отворам ковчегот."]);
    expect(screen.getByText("1 of 4 lines")).toBeTruthy();
    expect(within(screen.getByRole("list", { name: "Chapters Speaker 2 talks in" })).getByText(/The chest/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Show everyone" }));
    expect(shownLines()).toHaveLength(4);
  });

  it("goes from a citation to the transcript, to everyone's lines, and plays the line", async () => {
    open({}, withAudio);
    // The recording's parts arrive after the first render.
    await screen.findByRole("button", { name: "Play from the start" });
    fireEvent.click(tab(/Transcript/));
    fireEvent.click(within(screen.getByRole("list", { name: "Show one speaker" })).getByRole("button", { name: "Speaker 2" }));
    expect(shownLines()).toHaveLength(1);

    fireEvent.click(tab(/Key points/));
    fireEvent.click(within(pane("pane-points")).getByRole("button", { name: "Show in transcript at 00:20" }));
    expect(tab(/Transcript/).getAttribute("aria-selected")).toBe("true");
    expect(shownLines()).toHaveLength(4);
    // Half a second before the line, so its first word is heard.
    expect(played).toEqual([19.5]);
  });

  it("plays from a chapter's start when the session has audio", async () => {
    open({}, withAudio);
    const chapter = screen.getByText("To the mire").closest("details")!;
    fireEvent.click(await within(chapter).findByRole("button", { name: "Play from here" }));
    expect(played).toEqual([29.5]);
    expect(screen.getByRole("group", { name: "Recording" })).toBeTruthy();
  });

  it("lists the steps with what is done, and a bar for the one that runs", async () => {
    const running: TranscriptionStatus = { sessionId: "ses_1", state: "running", again: true, progress: 0.4, model: "m", languages: ["mk"] };
    open({}, { transcription: async () => ({ ok: true, status: running }) });
    const steps = within(screen.getByRole("list", { name: "Steps" }));
    expect(await steps.findByRole("button", { name: "Transcript: running" })).toBeTruthy();
    expect(steps.getByRole<HTMLProgressElement>("progressbar", { name: "Transcript progress" }).value).toBeCloseTo(0.4);
    expect(steps.getByRole("button", { name: "Speakers: done" })).toBeTruthy();
    expect(steps.getByRole("button", { name: "Names: not done yet" })).toBeTruthy();
    expect(steps.getByText("1 of 2 named")).toBeTruthy();
    expect(steps.getByRole("button", { name: "Summary: done" })).toBeTruthy();
  });

  it("shows the repaired text, marks lines with other words, and the text as heard on request", () => {
    const repair = { sessionId: "ses_1", model: "m", createdAt: 9, lines: [{ id: "seg_1", text: "Го отворам ковчегот!" }, { id: "seg_2", text: "Наоѓаш сребрен клуч." }, { id: "seg_3", text: "Одиме кон Мочуриштето, anyway." }] };
    open({ repair });
    fireEvent.click(tab(/Transcript/));
    expect(shownLines()).toEqual(["Добредојдовте назад.", "Го отворам ковчегот!", "Наоѓаш сребрен клуч.", "Одиме кон Мочуриштето, anyway."]);
    // Only the last one says other words; the others got punctuation at most.
    expect([...pane("pane-transcript").querySelectorAll(".line.reworded .text")].map((e) => e.textContent)).toEqual(["Одиме кон Мочуриштето, anyway."]);
    expect(screen.getByText(/1 of 4 lines have other words/)).toBeTruthy();
    expect(pane("pane-transcript").querySelector(".line.reworded .text")!.getAttribute("title")).toBe("Heard: Одиме кон мочуриштето.");

    fireEvent.click(screen.getByRole("checkbox", { name: "Show the text as it was heard" }));
    expect(shownLines()).toEqual(segments.map((s) => s.text));
  });

  it("offers the repair with a key, and says what it needs without one", async () => {
    const asked: unknown[] = [];
    open({}, { repair: async (c) => (asked.push(c), { ok: true, status: { sessionId: "ses_1", state: "ready", progress: 0 } }) });
    expect(screen.getByText(/Add a Claude API key in Settings to have mis-heard words corrected/)).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: "Show the text as it was heard" })).toBeNull();
    cleanup();

    window.notetaker = stubBridge({ repair: async (c) => (asked.push(c), { ok: true, status: { sessionId: "ses_1", state: "ready", progress: 0 } }) });
    render(<SummaryPage state={state()} settings={{ claudeKeySet: true, secretsAvailable: true, systemAudio: false, micProcessing: true, profiles: [], integrations: [], deliveries: [] } as never} canRetry={false} onRetrySummary={() => undefined} onTranscribed={() => undefined} />);
    fireEvent.click(tab(/Transcript/));
    fireEvent.click(await screen.findByRole("button", { name: "Repair mis-heard words" }));
    expect(asked.at(-1)).toEqual({ type: "repair.start", sessionId: "ses_1" });
  });
});
