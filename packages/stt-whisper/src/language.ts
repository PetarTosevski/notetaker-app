/**
 * How a session's language choice maps onto Whisper requests.
 *
 *   []          → "auto": Whisper detects, any language is accepted
 *   ["mk"]      → "mk": always transcribe as Macedonian
 *   ["mk","en"] → "auto", then if Whisper detected a language outside the
 *                 list, transcribe again as the most likely listed language
 */

export const AUTO = "auto";

export function initialLanguage(allowed: readonly string[]): string {
  return allowed.length === 1 ? allowed[0]! : AUTO;
}

export type LanguageDecision =
  | { kind: "accept"; language: string | undefined }
  | { kind: "retry"; language: string };

/**
 * Decide whether a result transcribed with `requested` can be kept.
 * `detected` and `probabilities` come from Whisper's verbose_json output.
 */
export function decideLanguage(
  allowed: readonly string[],
  requested: string,
  detected: string | undefined,
  probabilities: Readonly<Record<string, number>> | undefined,
): LanguageDecision {
  if (requested !== AUTO) return { kind: "accept", language: requested };
  if (allowed.length === 0) return { kind: "accept", language: detected };
  if (detected !== undefined && allowed.includes(detected)) return { kind: "accept", language: detected };

  // Outside the list: pick the listed language Whisper found most likely.
  // Without probabilities, the first listed language is the user's primary.
  let best = allowed[0]!;
  let bestP = -1;
  for (const code of allowed) {
    const p = probabilities?.[code] ?? -1;
    if (p > bestP) {
      best = code;
      bestP = p;
    }
  }
  return { kind: "retry", language: best };
}
