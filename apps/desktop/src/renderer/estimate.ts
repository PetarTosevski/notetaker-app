import type { TranscriptionStatus } from "@notetaker/protocol";

type Way = NonNullable<TranscriptionStatus["engines"]>[number];

/** "about 4 minutes", "about 3 h 10 min": an estimate is never to the second. */
export function about(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min === 1) return "about a minute";
  if (min < 90) return `about ${min} minutes`;
  return `about ${Math.floor(min / 60)} h ${min % 60} min`;
}

export function dollars(usd: number): string {
  return usd < 0.01 ? "less than $0.01" : `$${usd.toFixed(2)}`;
}

/**
 * What a way to transcribe would take for this recording, in sentences for
 * its card. Time comes from this computer's own earlier transcriptions, and
 * cost from the price the user gave; without them it says so, and never
 * guesses. `audioMs` is the stretch to transcribe, `recordingMs` the whole
 * recording, which is what a service is sent.
 */
export function estimateCopy(way: Way, audioMs: number | undefined, recordingMs: number | undefined): string[] {
  const out: string[] = [];
  const heard = way.cloud ? (recordingMs ?? audioMs) : audioMs;
  if (way.speed !== undefined && heard !== undefined && heard > 0) {
    out.push(way.speed === null ? "No time estimate yet: nothing has been transcribed this way on this laptop." : `Takes ${about(way.speed * heard)}, going by earlier transcriptions here.`);
  }
  if (way.usdPerHour !== undefined) {
    if (way.usdPerHour === null) out.push("Set its price per hour in Settings to see what this recording would cost.");
    else if (heard !== undefined && heard > 0) out.push(`Costs about ${dollars((heard / 3_600_000) * way.usdPerHour)} at $${way.usdPerHour.toFixed(2)} per hour (an estimate).`);
  }
  return out;
}
