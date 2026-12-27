import { describe, expect, it } from "vitest";
import { audioContextFor, cleanText, toWords, WhisperServerClient } from "../src/index.js";

function server(status: number, body: unknown) {
  const calls: { url: string; form: FormData }[] = [];
  const fetch = (async (url: URL, init?: RequestInit) => {
    calls.push({ url: url.href, form: init?.body as FormData });
    return new Response(JSON.stringify(body), { status });
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

const req = { wav: new Uint8Array(44), durationMs: 4000, language: "auto" };

describe("WhisperServerClient", () => {
  it("posts the clip as verbose_json with a sized audio context", async () => {
    const s = server(200, { text: " Hello there. ", language_probabilities: { en: 0.9, de: 0.1 } });
    const client = new WhisperServerClient({ baseUrl: "http://127.0.0.1:1234", fetch: s.fetch });
    const result = await client.transcribe({ ...req, prompt: "earlier words" });

    expect(result).toEqual({ text: "Hello there.", language: "en", languageProbabilities: { en: 0.9, de: 0.1 } });
    const { url, form } = s.calls[0]!;
    expect(url).toBe("http://127.0.0.1:1234/inference");
    expect(form.get("response_format")).toBe("verbose_json");
    expect(form.get("language")).toBe("auto");
    expect(form.get("audio_ctx")).toBe(String(audioContextFor(4000)));
    expect(form.get("prompt")).toBe("earlier words");
    expect(form.get("file")).toBeInstanceOf(Blob);
  });

  it("asks for the whole window when told to", async () => {
    const s = server(200, { text: "а" });
    await new WhisperServerClient({ baseUrl: "http://127.0.0.1:1234", fetch: s.fetch }).transcribe({ ...req, fullWindow: true });
    expect(s.calls[0]!.form.get("audio_ctx")).toBe("0");
  });

  it("reports the requested language when one is forced", async () => {
    const s = server(200, { text: "Здраво" });
    const client = new WhisperServerClient({ baseUrl: "http://x", fetch: s.fetch });
    const result = await client.transcribe({ ...req, language: "mk" });
    expect(result.language).toBe("mk");
    expect(s.calls[0]!.form.get("prompt")).toBeNull();
  });

  it("has no language when auto and the server sent no probabilities", async () => {
    const client = new WhisperServerClient({ baseUrl: "http://x", fetch: server(200, { text: "hi" }).fetch });
    expect((await client.transcribe(req)).language).toBeUndefined();
  });

  it("throws on HTTP errors and malformed bodies", async () => {
    const down = new WhisperServerClient({ baseUrl: "http://x", fetch: server(500, {}).fetch });
    await expect(down.transcribe(req)).rejects.toThrow();
    const odd = new WhisperServerClient({ baseUrl: "http://x", fetch: server(200, { txt: 1 }).fetch });
    await expect(odd.transcribe(req)).rejects.toThrow();
  });
});

describe("word timings", () => {
  it("are read from verbose_json segments", async () => {
    const s = server(200, {
      text: " Fellow Americans,",
      segments: [{ words: [{ word: " Fellow", start: 0.1, end: 0.4 }, { word: " Amer", start: 0.5, end: 0.7 }, { word: "icans", start: 0.7, end: 1.0 }, { word: ",", start: 1.0, end: 1.05 }] }],
    });
    const client = new WhisperServerClient({ baseUrl: "http://127.0.0.1:1234", fetch: s.fetch });
    const result = await client.transcribe(req);
    expect(result.words).toEqual([
      { text: "Fellow", startMs: 100, endMs: 400 },
      { text: "Americans,", startMs: 500, endMs: 1050 },
    ]);
  });

  it("drop special tokens and non-speech marks", () => {
    const words = toWords([
      { word: "[_BEG_]", start: 0, end: 0 },
      { word: " [Music]", start: 0, end: 1 },
      { word: " Hi", start: 1, end: 1.2 },
    ]);
    expect(words).toEqual([{ text: "Hi", startMs: 1000, endMs: 1200 }]);
  });
});

describe("audioContextFor", () => {
  it("scales with the clip, in multiples of 64, within 256..1500", () => {
    expect(audioContextFor(0)).toBe(256);
    expect(audioContextFor(4000)).toBe(256);
    expect(audioContextFor(10_000)).toBe(576);
    expect(audioContextFor(10_000) % 64).toBe(0);
    expect(audioContextFor(60_000)).toBe(1500);
  });
});

describe("cleanText", () => {
  it("removes Whisper's non-speech markers and squeezes whitespace", () => {
    expect(cleanText(" [BLANK_AUDIO] ")).toBe("");
    expect(cleanText("(music) Hello  *laughs*  world [Music]")).toBe("Hello world");
  });
});

describe("words across segments", () => {
  it("are whole in words, and cut but marked in pieces", async () => {
    const s = server(200, {
      text: " баџани или песни",
      segments: [{ words: [{ word: " или", start: 6, end: 6.3 }, { word: " пес", start: 6.3, end: 6.7 }] }, { words: [{ word: "ни", start: 6.7, end: 7 }, { word: " со", start: 7, end: 7.2 }] }],
    });
    const { words, pieces } = await new WhisperServerClient({ baseUrl: "http://x", fetch: s.fetch }).transcribe(req);
    expect(words?.map((w) => w.text)).toEqual(["или", "песни", "со"]);
    expect(pieces?.map((w) => [w.text, w.glued])).toEqual([["или", undefined], ["пес", undefined], ["ни", true], ["со", undefined]]);
  });
});
