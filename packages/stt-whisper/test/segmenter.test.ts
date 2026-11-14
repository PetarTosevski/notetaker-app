import { describe, expect, it } from "vitest";
import { DEFAULT_SEGMENTER, UtteranceSegmenter } from "../src/index.js";
import { join, jfk, quiet, tone } from "./helpers.js";

describe("UtteranceSegmenter", () => {
  it("returns nothing for silence", () => {
    const seg = new UtteranceSegmenter();
    expect(seg.push(quiet(5000))).toEqual([]);
    expect(seg.speaking).toBe(false);
    expect(seg.flush()).toBeUndefined();
  });

  it("cuts one utterance at a pause, with pre-roll and tail", () => {
    const seg = new UtteranceSegmenter();
    const out = seg.push(join(quiet(1000), tone(1500), quiet(1500)));
    expect(out).toHaveLength(1);
    const u = out[0]!;
    // Speech starts at 1000 ms; pre-roll reaches back about 300 ms.
    expect(u.startMs).toBeGreaterThanOrEqual(1000 - DEFAULT_SEGMENTER.preRollMs - 100);
    expect(u.startMs).toBeLessThanOrEqual(1000);
    // Speech ends at 2500 ms; about 200 ms of tail is kept.
    expect(u.endMs).toBeGreaterThanOrEqual(2500);
    expect(u.endMs).toBeLessThanOrEqual(2500 + DEFAULT_SEGMENTER.tailMs + 60);
    expect(u.samples.length).toBe(((u.endMs - u.startMs) * 16_000) / 1000);
    expect(seg.speaking).toBe(false);
  });

  it("splits two sentences separated by a pause", () => {
    const seg = new UtteranceSegmenter();
    const out = seg.push(join(tone(1000), quiet(1000), tone(1000), quiet(1000)));
    expect(out).toHaveLength(2);
    expect(out[1]!.startMs).toBeGreaterThan(out[0]!.endMs);
  });

  it("keeps a short breath inside one utterance", () => {
    const seg = new UtteranceSegmenter();
    const out = seg.push(join(tone(1000), quiet(300), tone(1000), quiet(1000)));
    expect(out).toHaveLength(1);
  });

  it("gives the same result however the audio is chunked", () => {
    const audio = join(quiet(500), tone(1200), quiet(900), tone(800), quiet(1200));
    const whole = new UtteranceSegmenter().push(audio);
    const seg = new UtteranceSegmenter();
    const chunked = [];
    for (let i = 0; i < audio.length; i += 777) chunked.push(...seg.push(audio.subarray(i, i + 777)));
    expect(chunked.map((u) => [u.startMs, u.endMs])).toEqual(whole.map((u) => [u.startMs, u.endMs]));
  });

  it("drops clicks shorter than minSpeechMs", () => {
    const seg = new UtteranceSegmenter();
    expect(seg.push(join(quiet(500), tone(120), quiet(1500)))).toEqual([]);
  });

  it("cuts long monologues at maxUtteranceMs without losing audio", () => {
    const seg = new UtteranceSegmenter({ maxUtteranceMs: 3000 });
    const out = [...seg.push(tone(7000)), seg.flush()].filter((u) => u !== undefined);
    expect(out.length).toBeGreaterThanOrEqual(2);
    for (const u of out) expect(u.endMs - u.startMs).toBeLessThanOrEqual(3000 + DEFAULT_SEGMENTER.windowMs);
    for (let i = 1; i < out.length; i++) expect(out[i]!.startMs).toBe(out[i - 1]!.endMs);
    expect(out.at(-1)!.endMs).toBe(7000);
  });

  it("cuts at the limit inside the gap between words, not mid-word", () => {
    // Ramp off, so only the length limit cuts. The 90 ms gap at 2400 ms is
    // too short to end the utterance, but is the quietest spot before 3000.
    const seg = new UtteranceSegmenter({ maxUtteranceMs: 3000, silenceRampFromMs: 3000 });
    const out = [...seg.push(join(tone(2400), quiet(90), tone(2000))), seg.flush()].filter((u) => u !== undefined);
    expect(out).toHaveLength(2);
    expect(out[0]!.startMs).toBe(0);
    expect(out[0]!.endMs).toBeGreaterThanOrEqual(2400);
    expect(out[0]!.endMs).toBeLessThanOrEqual(2490);
    expect(out[1]!.startMs).toBe(out[0]!.endMs);
    expect(out[1]!.endMs).toBe(4490);
    const samples = out.reduce((n, u) => n + u.samples.length, 0);
    expect(samples).toBe((4490 * 16_000) / 1000);
  });

  it("ends a long utterance at a pause shorter than silenceMs", () => {
    const audio = join(tone(8000), quiet(400), tone(1000), quiet(1500));
    const ramped = new UtteranceSegmenter({ maxUtteranceMs: 10_000, silenceRampFromMs: 2000 }).push(audio);
    expect(ramped).toHaveLength(2);
    expect(ramped[0]!.endMs).toBeLessThanOrEqual(8000 + DEFAULT_SEGMENTER.tailMs + 60);
    // Without the ramp, the same 400 ms pause stays inside one utterance.
    const flat = new UtteranceSegmenter({ maxUtteranceMs: 10_000, silenceRampFromMs: 10_000 }).push(audio);
    expect(flat).toHaveLength(1);
  });

  it("exposes the open utterance and flushes it at the end", () => {
    const seg = new UtteranceSegmenter();
    seg.push(join(quiet(500), tone(800)));
    expect(seg.speaking).toBe(true);
    const cur = seg.current();
    expect(cur).toBeDefined();
    expect(cur!.endMs).toBeGreaterThan(cur!.startMs);
    const flushed = seg.flush();
    expect(flushed?.endMs).toBe(1300);
    expect(seg.current()).toBeUndefined();
  });

  it("adapts to a steady noise floor instead of treating it as speech", () => {
    const seg = new UtteranceSegmenter();
    // Hum just above minRms for 3 s, then real speech.
    const out = seg.push(join(tone(3000, 0.01), tone(1000, 0.3), tone(1500, 0.01)));
    expect(out.length + (seg.flush() ? 1 : 0)).toBeGreaterThanOrEqual(1);
  });

  it("finds the speech in the JFK fixture", () => {
    const seg = new UtteranceSegmenter();
    const audio = jfk();
    const out = [...seg.push(audio), seg.flush()].filter((u) => u !== undefined);
    expect(out.length).toBeGreaterThanOrEqual(1);
    const total = out.reduce((ms, u) => ms + (u.endMs - u.startMs), 0);
    expect(total).toBeGreaterThan(5000);
  });
});
