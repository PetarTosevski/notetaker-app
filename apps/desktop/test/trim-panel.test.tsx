// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Trim, TrimOption } from "@notetaker/protocol";
import { TrimPanel } from "../src/renderer/TrimPanel.js";
import { clockTime } from "../src/renderer/transcript-state.js";
import type { TrimResult } from "../src/shared/bridge.js";
import { stubBridge } from "./bridge-stub.js";

afterEach(cleanup);

const STARTED = new Date(2026, 11, 27, 18, 0).getTime();
const HOUR = 3_600_000;
const untilBreak: TrimOption = { trim: { startMs: 0, endMs: 2 * HOUR }, audioMs: 2 * HOUR, quietMs: 20 * 60_000, recommended: true };
const untilEnd: TrimOption = { trim: { startMs: 0, endMs: 3 * HOUR }, audioMs: 3 * HOUR, quietMs: 40 * 60_000, recommended: false };
const whole: TrimOption = { trim: null, audioMs: 4 * HOUR, recommended: false };
const options = [untilBreak, untilEnd, whole];

function open(first: TrimResult, set: (trim: Trim | null) => TrimResult = (trim) => ({ ok: true, trim, options })) {
  const seen = { played: [] as number[], chosen: [] as number[], set: [] as (Trim | null)[] };
  window.notetaker = stubBridge({ trimOptions: async () => first, setTrim: async (_, trim) => (seen.set.push(trim), set(trim)) });
  render(<TrimPanel sessionId="ses_1" startedAt={STARTED} onPlay={(ms) => seen.played.push(ms)} onChosen={(ms) => seen.chosen.push(ms)} />);
  return seen;
}
const radio = (name: RegExp) => screen.getByRole<HTMLInputElement>("radio", { name });

describe("how much of a recording to transcribe", () => {
  it("listens first, then offers the stretches with the recommended one chosen", async () => {
    const seen = open({ ok: true, trim: untilBreak.trim, options });
    expect(screen.getByRole("progressbar", { name: "Listening for dead time" })).toBeTruthy();
    const first = await screen.findByRole<HTMLInputElement>("radio", { name: /Until 20:00 · 2 h/ });
    expect(first.checked).toBe(true);
    expect(first.closest("label")?.textContent).toContain("Recommended");
    expect(screen.getByText("Nobody talks for 20 min after that.")).toBeTruthy();
    expect(radio(/The whole recording · 4 h/).checked).toBe(false);
    // The panel tells how much audio the choice is.
    expect(seen.chosen).toEqual([2 * HOUR]);
  });

  it("takes another stretch, and plays the end of one on request", async () => {
    const seen = open({ ok: true, trim: untilBreak.trim, options });
    fireEvent.click(await screen.findByRole("radio", { name: /Until 21:00/ }));
    await waitFor(() => expect(radio(/Until 21:00/).checked).toBe(true));
    expect(seen.set).toEqual([untilEnd.trim]);
    expect(seen.chosen.at(-1)).toBe(3 * HOUR);

    fireEvent.click(radio(/The whole recording/));
    await waitFor(() => expect(seen.set.at(-1)).toBeNull());

    // A bit before the last words, which are a minute before the stretch ends.
    fireEvent.click(screen.getAllByRole("button", { name: "Hear the end" })[0]!);
    expect(seen.played).toEqual([2 * HOUR - 70_000]);
  });

  it("takes a start and an end typed as times of day", async () => {
    const seen = open({ ok: true, trim: untilBreak.trim, options });
    fireEvent.click(await screen.findByRole("radio", { name: /Another time/ }));
    const use = screen.getByRole<HTMLButtonElement>("button", { name: "Use" });
    fireEvent.change(screen.getByLabelText("From"), { target: { value: clockTime(STARTED, HOUR / 2) } });
    fireEvent.change(screen.getByLabelText("until"), { target: { value: "nonsense" } });
    expect(use.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("until"), { target: { value: clockTime(STARTED, HOUR) } });
    expect(screen.getByText("30 min")).toBeTruthy();
    fireEvent.click(use);
    await waitFor(() => expect(seen.set).toEqual([{ startMs: HOUR / 2, endMs: HOUR }]));
    // No offered stretch matches, so the typed one stays chosen.
    await waitFor(() => expect(seen.chosen.at(-1)).toBe(HOUR / 2));
    expect(radio(/Another time/).checked).toBe(true);
  });

  it("opens on the typed stretch when the stored one matches no offer, and names a later start", async () => {
    open({ ok: true, trim: { startMs: HOUR, endMs: 2.5 * HOUR }, options: [{ ...untilBreak, trim: { startMs: HOUR / 2, endMs: 2 * HOUR } }, whole] });
    expect((await screen.findByRole<HTMLInputElement>("radio", { name: /Another time/ })).checked).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>("From").value).toBe(clockTime(STARTED, HOUR));
    expect(radio(/18:30 – 20:00/)).toBeTruthy();
  });

  it("asks nothing when there is only one way", async () => {
    const seen = open({ ok: true, trim: null, options: [whole] });
    await waitFor(() => expect(seen.chosen).toEqual([4 * HOUR]));
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("says so when the recording can't be listened to, or a choice can't be stored", async () => {
    open({ ok: false, code: "SESSION_NOT_FOUND", message: "" });
    expect((await screen.findByRole("alert")).textContent).not.toBe("");
    expect(screen.queryByRole("radio")).toBeNull();
    cleanup();

    open({ ok: true, trim: untilBreak.trim, options }, () => ({ ok: false, code: "INPUT_INVALID", message: "" }));
    fireEvent.click(await screen.findByRole("radio", { name: /Until 21:00/ }));
    expect((await screen.findByRole("alert")).textContent).not.toBe("");
    expect(radio(/Until 20:00/).checked).toBe(true);
  });
});
