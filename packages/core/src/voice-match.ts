import type { KnownPerson, VoiceMatch } from "@notetaker/protocol";
import { dot, type BlockVoice } from "./speakers.js";

/** Less alike than this is somebody else. Another room, microphone or a
 *  cold changes a voice, so it is lower than inside one recording. */
const ALIKE = 0.45;
/** From here on, and clearly ahead of everybody else, it is hardly in doubt. */
const SURE = 0.6;
const AHEAD = 0.1;
/** Too little speech to recognise anybody by. */
const ENOUGH_MS = 10_000;

/** Which speakers sound like somebody remembered: the best pairs first, and
 *  nobody twice. A wrong name is worse than none, so doubtful ones are left
 *  out, and the user confirms the rest. */
export function matchVoices(voices: ReadonlyMap<number, BlockVoice>, people: readonly KnownPerson[]): VoiceMatch[] {
  const pairs = [...voices]
    .filter(([, v]) => v.speechMs >= ENOUGH_MS)
    .flatMap(([speaker, v]) => people.filter((p) => p.embedding.length === v.embedding.length).map((person) => ({ speaker, person, alike: dot(v.embedding, person.embedding) })))
    .sort((a, b) => b.alike - a.alike);
  const out: VoiceMatch[] = [];
  const taken = new Set<string>();
  for (const { speaker, person, alike } of pairs) {
    if (alike < ALIKE) break;
    if (taken.has(person.id) || out.some((m) => m.speaker === speaker)) continue;
    const rival = Math.max(-1, ...pairs.filter((p) => (p.speaker === speaker) !== (p.person.id === person.id)).map((p) => p.alike));
    taken.add(person.id);
    out.push({ speaker, personId: person.id, name: person.name, confident: alike >= SURE && alike - rival >= AHEAD });
  }
  return out.sort((a, b) => a.speaker - b.speaker);
}
