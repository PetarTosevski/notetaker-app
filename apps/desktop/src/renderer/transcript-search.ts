/** A line of the transcript as it is shown: its words and who says it. */
export interface ShownLine {
  id: string;
  text: string;
  speaker: string;
}

/** A line that has what was searched for. */
export interface FoundLine {
  id: string;
  /** Where the words are in the text, as [from, to) pairs in order; empty
   *  when only the speaker's name has them. */
  ranges: readonly (readonly [number, number])[];
}

/** Capital letters don't matter. (A few letters change length when
 *  lower-cased; those are compared as they are, so positions stay true.) */
function fold(text: string): string {
  const lower = text.toLocaleLowerCase();
  return lower.length === text.length ? lower : text;
}

/** Every place `query` stands in `text`, without overlaps. */
function placesOf(text: string, query: string): [number, number][] {
  const places: [number, number][] = [];
  for (let at = text.indexOf(query); at !== -1; at = text.indexOf(query, at + query.length)) places.push([at, at + query.length]);
  return places;
}

/**
 * The lines that have `query` in their words or in their speaker's name,
 * in the order they are shown. Spaces around the query don't count; an
 * empty query finds nothing.
 */
export function searchTranscript(lines: readonly ShownLine[], query: string): FoundLine[] {
  const q = fold(query.trim());
  if (q === "") return [];
  const found: FoundLine[] = [];
  for (const line of lines) {
    const ranges = placesOf(fold(line.text), q);
    if (ranges.length > 0 || fold(line.speaker).includes(q)) found.push({ id: line.id, ranges });
  }
  return found;
}

/** The text cut into pieces, the found ones marked. */
export function markFound(text: string, ranges: readonly (readonly [number, number])[]): { text: string; found: boolean }[] {
  const pieces: { text: string; found: boolean }[] = [];
  let at = 0;
  for (const [from, to] of ranges) {
    if (from > at) pieces.push({ text: text.slice(at, from), found: false });
    pieces.push({ text: text.slice(from, to), found: true });
    at = to;
  }
  if (at < text.length || pieces.length === 0) pieces.push({ text: text.slice(at), found: false });
  return pieces;
}

/** The match after (+1) or before (-1) this one, going round at the ends. */
export function stepMatch(current: number, count: number, by: 1 | -1): number {
  return count === 0 ? 0 : (current + by + count) % count;
}
