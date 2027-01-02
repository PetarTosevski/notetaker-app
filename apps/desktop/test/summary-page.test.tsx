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

    fireEvent.click(tab(/Notes/));
    expect(pane("pane-notes").hidden).toBe(false);
    expect(pane("pane-summary").hidden).toBe(true);
    expect(within(pane("pane-notes")).getByRole("heading", { name: /Loot/ })).toBeTruthy();

    fireEvent.click(tab(/Transcript/));
    expect(tab(/Transcript/).getAttribute("aria-selected")).toBe("true");
    expect(shownLines()).toHaveLength(4);
  });

  it("opens on the transcript when there is no summary yet, and says the notes come with it", () => {
    open({ summary: undefined });
    expect(tab(/Transcript/).getAttribute("aria-selected")).toBe("true");
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["Summary", "Notes", "Transcript4", "Speakers", "Share"]);
    fireEvent.click(tab(/Notes/));
    expect(within(pane("pane-notes")).getByText(/No notes yet/)).toBeTruthy();
  });

  it("puts the list people look for first beside the summary", () => {
    const threads = { key: "threads", title: "Open plot threads", items: [{ text: "Whose key is it?", sourceSegmentIds: ["seg_2"] }] };
    open({ summary: { ...summary, sections: [...summary.sections, threads] } });
    const beside = screen.getByRole("heading", { name: "Open plot threads", level: 2 }).closest("section")!;
    expect(within(beside).getByText("Whose key is it?")).toBeTruthy();
    fireEvent.click(within(beside).getByRole("button", { name: "Show in transcript at 00:20" }));
    expect(tab(/Transcript/).getAttribute("aria-selected")).toBe("true");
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
    // No audio: the time is only a time, and there is no player.
    expect(within(screen.getByRole("article", { name: "The chest" })).queryByRole("button", { name: /Play from/ })).toBeNull();
    expect(screen.queryByRole("group", { name: "Player" })).toBeNull();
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
    await screen.findByRole("group", { name: "Player" });
    fireEvent.click(tab(/Transcript/));
    fireEvent.click(within(screen.getByRole("list", { name: "Show one speaker" })).getByRole("button", { name: "Speaker 2" }));
    expect(shownLines()).toHaveLength(1);

    fireEvent.click(tab(/Notes/));
    fireEvent.click(within(pane("pane-notes")).getByRole("button", { name: "Show in transcript at 00:20" }));
    expect(tab(/Transcript/).getAttribute("aria-selected")).toBe("true");
    expect(shownLines()).toHaveLength(4);
    // Half a second before the line, so its first word is heard.
    expect(played).toEqual([19.5]);
  });

  it("plays from a chapter's start when the session has audio", async () => {
    open({}, withAudio);
    const chapter = screen.getByRole("article", { name: "To the mire" });
    fireEvent.click(await within(chapter).findByRole("button", { name: "Play from 00:30" }));
    expect(played).toEqual([29.5]);
  });

  it("has a player under every tab that plays from the start, pauses, and jumps", async () => {
    const paused = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
    open({}, withAudio);
    const bar = within(await screen.findByRole("group", { name: "Player" }));
    expect(bar.getByText("/ 02:00")).toBeTruthy();
    fireEvent.click(bar.getByRole("button", { name: "Play" }));
    expect(played).toEqual([0]);

    const audio = document.querySelector("audio")!;
    fireEvent.play(audio);
    Object.defineProperty(audio, "paused", { value: false, configurable: true });
    fireEvent.click(bar.getByRole("button", { name: "Pause" }));
    expect(paused).toHaveBeenCalledTimes(1);
    fireEvent.pause(audio);
    expect(bar.getByRole("button", { name: "Play" })).toBeTruthy();

    fireEvent.change(bar.getByRole("slider", { name: "Position in the recording" }), { target: { value: "60000" } });
    expect(played).toEqual([0, 59.5]);
    fireEvent.click(tab(/Share/));
    expect(screen.getByRole("group", { name: "Player" })).toBeTruthy();
  });

  it("shows who spoke when in the player, names who is heard, and plays faster on request", async () => {
    open({}, withAudio);
    const bar = within(await screen.findByRole("group", { name: "Player" }));
    const strip = bar.getByRole("img", { name: "Who spoke when, over the whole session" });
    // Ана, the second speaker, then Ана's two lines, in two colours.
    expect([...strip.querySelectorAll("rect")].map((r) => r.getAttribute("class"))).toEqual(["voice-1", "voice-2", "voice-1", "voice-1"]);
    // One tick per chapter, at its start.
    expect([...document.querySelectorAll<HTMLElement>(".player .tick")].map((t) => t.style.left)).toEqual(["0%", "25%"]);

    fireEvent.click(bar.getByRole("button", { name: "Play" }));
    const audio = document.querySelector("audio")!;
    expect(bar.queryByLabelText(/^Speaking:/)).toBeNull();
    Object.defineProperty(audio, "currentTime", { value: 12, configurable: true });
    fireEvent.timeUpdate(audio);
    expect(bar.getByLabelText("Speaking: Speaker 2")).toBeTruthy();
    Object.defineProperty(audio, "currentTime", { value: 21, configurable: true });
    fireEvent.timeUpdate(audio);
    expect(bar.getByLabelText("Speaking: Ана").className).toContain("voice-1");

    fireEvent.click(bar.getByRole("button", { name: "Playback speed, 1.0x" }));
    expect(bar.getByRole("button", { name: "Playback speed, 1.25x" })).toBeTruthy();
    expect(audio.playbackRate).toBe(1.25);
  });

  it("keeps the player a plain slider until the speakers are found", async () => {
    open({ speakers: undefined }, withAudio);
    const bar = within(await screen.findByRole("group", { name: "Player" }));
    expect(bar.queryByRole("img")).toBeNull();
    expect(bar.getByRole("slider", { name: "Position in the recording" })).toBeTruthy();
  });

  it("lists the steps with what is done, and a bar for the one that runs", async () => {
    const running: TranscriptionStatus = { sessionId: "ses_1", state: "running", again: true, progress: 0.4, model: "m", languages: ["mk"] };
    open({}, { transcription: async () => ({ ok: true, status: running }) });
    const steps = within(screen.getByRole("list", { name: "Steps" }));
    const step = await steps.findByRole("button", { name: "Transcript: running" });
    // The step that runs is the one to look at, and says how far it is.
    expect(step.closest("li")!.getAttribute("aria-current")).toBe("step");
    expect(within(step.closest("li")!).getByText("40%")).toBeTruthy();
    expect(steps.getByText("Recording").closest("li")!.textContent).toContain("2 min");
    expect(steps.getByRole("button", { name: "Speakers: done" })).toBeTruthy();
    expect(steps.getByText("1 of 2 named")).toBeTruthy();
    expect(steps.getByRole("button", { name: "Summary: done" })).toBeTruthy();

    fireEvent.click(steps.getByRole("button", { name: "Names: not done yet" }));
    expect(tab(/Speakers/).getAttribute("aria-selected")).toBe("true");
  });

  it("leaves the steps out once all of them are done", () => {
    open({ speakers: { ...speakers, renames: [...speakers.renames, { speaker: 2, name: "Боро", at: 6 }] } });
    expect(screen.queryByRole("list", { name: "Steps" })).toBeNull();
    expect(screen.getByText("2 people")).toBeTruthy();
  });

  it("names the speakers on their own tab: hear one, type a name, see who is still missing", async () => {
    const sent: unknown[] = [];
    const done = { sessionId: "ses_1", state: "done" as const, progress: 1 };
    open({}, { ...withAudio, speakers: async (c) => (sent.push(c), { ok: true, status: done }) });
    fireEvent.click(tab(/Speakers/));
    const who = within(pane("pane-speakers"));
    expect(await who.findByText("1 of 2 named")).toBeTruthy();
    expect(who.getByRole<HTMLInputElement>("textbox", { name: "Name of speaker 1" }).value).toBe("Ана");
    expect(who.getByText("Named")).toBeTruthy();
    expect(who.getByText("No name")).toBeTruthy();
    // Grouping the voices again stands beside the names.
    expect(who.getByRole("button", { name: "Group again" })).toBeTruthy();

    // Speaker 1's longest turn starts the session.
    fireEvent.click(await who.findByRole("button", { name: "Hear speaker 1" }));
    expect(played).toEqual([0]);

    fireEvent.change(who.getByRole("textbox", { name: "Name of speaker 2" }), { target: { value: "Боро" } });
    fireEvent.click(who.getByRole("button", { name: "Save" }));
    expect(sent.at(-1)).toEqual({ type: "speakers.rename", sessionId: "ses_1", speaker: 2, name: "Боро" });
  });

  it("offers to find the speakers before they are known", async () => {
    const sent: unknown[] = [];
    open({ speakers: undefined }, { speakers: async (c) => (sent.push(c), { ok: true, status: { sessionId: "ses_1", state: "ready", progress: 0 } }) });
    fireEvent.click(tab(/Speakers/));
    const who = within(pane("pane-speakers"));
    fireEvent.change(await who.findByRole("spinbutton", { name: "People talking" }), { target: { value: "3" } });
    fireEvent.click(who.getByRole("button", { name: "Find speakers" }));
    expect(sent.at(-1)).toEqual({ type: "speakers.start", sessionId: "ses_1", expected: 3 });
  });

  it("saves copies and sends to a connected app from the Share tab", async () => {
    const asked: unknown[] = [];
    window.notetaker = stubBridge({
      exportSession: async (c) => (asked.push(c), { ok: true, saved: true }),
      share: async (c) => (asked.push(c), { ok: true, sent: asked.some((x) => (x as { type?: string }).type === "share.send") ? [{ integrationId: "dualityheart", sentAt: 5, title: "Session 12", state: "sending" as const, changed: [] }] : [] }),
    });
    const settings = { claudeKeySet: false, profiles: [], integrations: [{ id: "dualityheart", title: "dualityheart", connectable: true, connectedTo: { name: "Witherwild" } }], deliveries: [] };
    render(<SummaryPage state={state()} settings={settings as never} canRetry={false} onRetrySummary={() => undefined} onTranscribed={() => undefined} />);
    fireEvent.click(tab(/Share/));
    const share = within(pane("pane-share"));
    fireEvent.click(share.getByRole("button", { name: "Save .md" }));
    expect(await share.findByText("Markdown file saved.")).toBeTruthy();
    expect(asked.at(-1)).toEqual({ sessionId: "ses_1", format: "markdown" });
    fireEvent.click(share.getByRole("button", { name: /Send to dualityheart/ }));
    expect(await share.findByText(/On its way to dualityheart/)).toBeTruthy();
    expect(asked).toContainEqual({ type: "share.send", sessionId: "ses_1", integrationId: "dualityheart" });
    expect(share.getByRole("heading", { name: "Sent to dualityheart" })).toBeTruthy();
    const about = share.getByRole("heading", { name: "About this session" }).parentElement!;
    expect([...about.querySelectorAll("dt")].map((dt) => `${dt.textContent}: ${dt.nextElementSibling?.textContent}`).slice(2)).toEqual([
      "Audio: Room",
      "Length: 2 min",
      "Transcribed by: This laptop",
      "Language: mk",
      "Speakers: 2, 1 named",
      "Summary by: Claude",
    ]);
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

  it("searches the transcript's words and speakers, and walks through the lines found", () => {
    open();
    fireEvent.click(tab(/Transcript/));
    const box = screen.getByRole<HTMLInputElement>("searchbox", { name: "Search the transcript" });
    const found = () => [...pane("pane-transcript").querySelectorAll(".line.found .text")].map((e) => e.textContent);
    const current = () => pane("pane-transcript").querySelector(".line[aria-current]")?.querySelector(".text")?.textContent;
    const count = () => within(screen.getByRole("search")).getByRole("status").textContent;
    // Nothing is searched for yet.
    expect(found()).toEqual([]);
    expect(screen.queryByRole("button", { name: "Next line found" })).toBeNull();

    // Capitals don't matter; the words are marked; all lines stay.
    fireEvent.change(box, { target: { value: "КОВЧЕГ" } });
    expect(found()).toEqual(["Го отворам ковчегот."]);
    expect([...pane("pane-transcript").querySelectorAll("mark")].map((m) => m.textContent)).toEqual(["ковчег"]);
    expect(count()).toBe("1 of 1 line");
    expect(shownLines()).toHaveLength(4);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Next line found" }).disabled).toBe(true);

    // A speaker's name finds their lines; Enter and the buttons go round.
    fireEvent.change(box, { target: { value: "ана" } });
    expect(found()).toEqual(["Добредојдовте назад.", "Наоѓаш сребрен клуч.", "Одиме кон мочуриштето."]);
    expect(count()).toBe("1 of 3 lines");
    expect(current()).toBe("Добредојдовте назад.");
    fireEvent.keyDown(box, { key: "Enter" });
    expect(current()).toBe("Наоѓаш сребрен клуч.");
    fireEvent.click(screen.getByRole("button", { name: "Next line found" }));
    fireEvent.click(screen.getByRole("button", { name: "Next line found" }));
    expect(count()).toBe("1 of 3 lines");
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(current()).toBe("Одиме кон мочуриштето.");
    fireEvent.click(screen.getByRole("button", { name: "Previous line found" }));
    expect(count()).toBe("2 of 3 lines");

    fireEvent.change(box, { target: { value: "змеј" } });
    expect(count()).toBe("No line has “змеј”.");
    expect(current()).toBeUndefined();

    fireEvent.keyDown(box, { key: "Escape" });
    expect(box.value).toBe("");
    expect(found()).toEqual([]);
  });

  it("searches what is shown: one speaker's lines, and the corrected or the heard text", () => {
    const repair = { sessionId: "ses_1", model: "m", createdAt: 9, lines: [{ id: "seg_3", text: "Одиме кон Мочуриштето, anyway." }] };
    open({ repair });
    fireEvent.click(tab(/Transcript/));
    const box = screen.getByRole("searchbox", { name: "Search the transcript" });
    const count = () => within(screen.getByRole("search")).getByRole("status").textContent;
    fireEvent.change(box, { target: { value: "anyway" } });
    expect(count()).toBe("1 of 1 line");
    fireEvent.click(screen.getByRole("checkbox", { name: "Show the text as it was heard" }));
    expect(count()).toBe("No line has “anyway”.");

    fireEvent.change(box, { target: { value: "клуч" } });
    expect(count()).toBe("1 of 1 line");
    fireEvent.click(within(screen.getByRole("list", { name: "Show one speaker" })).getByRole("button", { name: /Speaker 2/ }));
    expect(count()).toBe("No line of Speaker 2 has “клуч”.");
  });

  it("goes to the search with Ctrl+F from any tab", () => {
    vi.useFakeTimers();
    try {
      open();
      expect(tab(/Summary/).getAttribute("aria-selected")).toBe("true");
      fireEvent.keyDown(window, { code: "KeyF", ctrlKey: true });
      vi.runAllTimers();
      expect(tab(/Transcript/).getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "Search the transcript" }));
      // Other keys with F are left alone.
      fireEvent.click(tab(/Summary/));
      fireEvent.keyDown(window, { code: "KeyF", ctrlKey: true, shiftKey: true });
      expect(tab(/Summary/).getAttribute("aria-selected")).toBe("true");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows where the live transcript has nothing, and that the recording can fill it in", () => {
    open({ summary: undefined, gaps: [{ channel: "mic", startMs: 12_000, endMs: 28_000 }, { channel: "mic", startMs: 40_000, endMs: 400_000 }] });
    const notes = within(pane("pane-transcript")).getAllByRole("note");
    expect(notes.map((n) => n.querySelector("time")?.textContent)).toEqual(["00:12 to 00:28", "00:40 to 06:40"]);
    expect(notes[0]!.textContent).toContain("No live text for 16 s.");
    expect(notes[1]!.textContent).toContain("transcribe it again to fill it in.");
    // The first stands where the text went on (the line at 00:20), the other after the last line.
    expect(notes[0]!.nextElementSibling?.textContent).toContain("Наоѓаш сребрен клуч.");
    expect(notes[1]!.nextElementSibling).toBeNull();
    // They are no lines: the count and one speaker's lines leave them out.
    expect(pane("pane-transcript").querySelectorAll(".line:not(.gap)")).toHaveLength(4);
    expect(tab(/Transcript/).textContent).toBe("Transcript4");
    fireEvent.click(within(screen.getByRole("list", { name: "Show one speaker" })).getByRole("button", { name: /Speaker 2/ }));
    expect(within(pane("pane-transcript")).queryAllByRole("note")).toEqual([]);
  });

  it("offers the repair with a key, and says what it needs without one", async () => {
    const asked: unknown[] = [];
    open({}, { repair: async (c) => (asked.push(c), { ok: true, status: { sessionId: "ses_1", state: "ready", progress: 0 } }) });
    expect(screen.getByText(/Add an Anthropic API key in Settings to have mis-heard words corrected/)).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: "Show the text as it was heard" })).toBeNull();
    cleanup();

    window.notetaker = stubBridge({ repair: async (c) => (asked.push(c), { ok: true, status: { sessionId: "ses_1", state: "ready", progress: 0 } }) });
    render(<SummaryPage state={state()} settings={{ claudeKeySet: true, secretsAvailable: true, systemAudio: false, micProcessing: true, profiles: [], integrations: [], deliveries: [] } as never} canRetry={false} onRetrySummary={() => undefined} onTranscribed={() => undefined} />);
    fireEvent.click(tab(/Transcript/));
    fireEvent.click(await screen.findByRole("button", { name: "Repair mis-heard words" }));
    expect(asked.at(-1)).toEqual({ type: "repair.start", sessionId: "ses_1" });
  });
});
