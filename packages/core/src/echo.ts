import type { Channel } from "@notetaker/protocol";

interface Line {
  channel: Channel;
  text: string;
  startMs: number;
  endMs: number;
}

/** The room hears the call a moment after the call channel does, and
 *  Whisper's times are not exact: look this far around a mic line. */
const AROUND_MS = 3_000;
/** A mic line is an echo when this part of its words is in the call's text
 *  around it, in the same order. Provisional: not measured on a real call
 *  yet (mnt-u2c.5). */
const ECHO_SHARE = 0.7;
/** A single short word ("да", "okay") is said by both sides all the time. */
const MIN_WORDS = 2;

/**
 * Without the echo of a call played through speakers: mic lines that repeat
 * what the call channel says at the same time. A mic line with other words
 * in it (someone in the room talking over the call) is kept whole. Lines
 * must be in time order; the call's own lines are never dropped.
 */
export function withoutEcho<L extends Line>(lines: readonly L[]): L[] {
  const call = lines.filter((l) => l.channel === "system");
  if (call.length === 0) return [...lines];
  const callWords = call.map((l) => words(l.text));
  let from = 0;
  return lines.filter((line) => {
    if (line.channel !== "mic") return true;
    const said = words(line.text);
    if (said.length < MIN_WORDS) return true;
    // Call lines are in time order: skip the ones that ended before this line began.
    while (from < call.length && call[from]!.endMs < line.startMs - AROUND_MS) from++;
    const heard: string[] = [];
    for (let i = from; i < call.length && call[i]!.startMs <= line.endMs + AROUND_MS; i++) {
      if (call[i]!.endMs >= line.startMs - AROUND_MS) heard.push(...callWords[i]!);
    }
    return heard.length === 0 || inOrder(said, heard) / said.length < ECHO_SHARE;
  });
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w !== "");
}

/** How many words of `a` are in `b` in the same order (longest common
 *  subsequence), counting near-identical words as the same. */
function inOrder(a: readonly string[], b: readonly string[]): number {
  let row = new Array<number>(b.length + 1).fill(0);
  for (const x of a) {
    const next = [0];
    for (let j = 1; j <= b.length; j++) next.push(alike(x, b[j - 1]!) ? row[j - 1]! + 1 : Math.max(row[j]!, next[j - 1]!));
    row = next;
  }
  return row[b.length]!;
}

/** The same word, or a long word heard one letter off (the echo is quieter
 *  and Whisper spells it a little differently). */
function alike(x: string, y: string): boolean {
  if (x === y) return true;
  if (Math.min(x.length, y.length) < 5 || Math.abs(x.length - y.length) > 1) return false;
  let i = 0;
  while (i < x.length && i < y.length && x[i] === y[i]) i++;
  let j = 0;
  while (j < x.length - i && j < y.length - i && x[x.length - 1 - j] === y[y.length - 1 - j]) j++;
  return Math.max(x.length, y.length) - i - j <= 1;
}
