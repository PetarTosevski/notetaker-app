import { describe, expect, it } from "vitest";
import { errorCode } from "@notetaker/core";
import { describeBatchTranscriberContract, describeJobTranscriberContract } from "@notetaker/core/testing";
import { checkSonioxKey, SonioxBatchTranscriber, SonioxJobTranscriber, toLines, toSpeakerLines, wav } from "../src/index.js";

const speech = Int16Array.from({ length: 16_000 * 5 }, (_, i) => Math.round(Math.sin(i / 10) * 8_000));
const t = (text: string, start_ms: number, end_ms: number, speaker = "1", language = "mk") => ({ text, start_ms, end_ms, speaker, language });
const tokens = [t("Доб", 200, 400), t("ар", 400, 500), t(" ден", 500, 900), t(".", 900, 910), t(" Let's", 950, 1_300, "1", "en"), t(" go", 1_300, 1_500, "1", "en"), t(" Ајде", 1_600, 2_000, "2"), t(" крај", 4_000, 9_999, "2")];

interface Call {
  method: string;
  path: string;
  auth: string | null;
  body: unknown;
}

/** A stand-in for api.soniox.com. `states` are the job's answers in turn. */
function service(o: { states?: object[]; fail?: Partial<Record<string, { status: number; error_type?: string }>>; tokens?: object[]; busy?: number } = {}) {
  const calls: Call[] = [];
  const states = [...(o.states ?? [{ status: "queued" }, { status: "processing" }, { status: "completed" }])];
  const waits: number[] = [];
  let busy = o.busy ?? 0;
  const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const path = new URL(typeof url === "string" ? url : url instanceof URL ? url.href : url.url).pathname;
    const method = init?.method ?? "GET";
    const body = init?.body instanceof FormData ? init.body : typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({ method, path, auth: new Headers(init?.headers).get("authorization"), body });
    if (busy-- > 0) return Response.json({ error_type: "limit_exceeded" }, { status: 429 });
    const failure = o.fail?.[`${method} ${path}`];
    if (failure) return Response.json({ status_code: failure.status, error_type: failure.error_type, message: "secret words" }, { status: failure.status });
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (path === "/v1/files") return Response.json({ id: "file-1", filename: "clip.wav" }, { status: 201 });
    if (path === "/v1/transcriptions") return Response.json({ id: "job-1", status: "queued" }, { status: 201 });
    if (path === "/v1/transcriptions/job-1") return Response.json({ id: "job-1", ...(states.length > 1 ? states.shift() : states[0]) });
    if (path === "/v1/transcriptions/job-1/transcript") return Response.json({ id: "job-1", text: "x", tokens: o.tokens ?? tokens });
    return Response.json({ error_type: "not_found" }, { status: 404 });
  };
  const make = (extra: object = {}) => new SonioxBatchTranscriber({ apiKey: "key-1", fetch, delay: async (ms) => void waits.push(ms), ...extra });
  const jobs = (extra: object = {}) => new SonioxJobTranscriber({ apiKey: "key-1", fetch, delay: async (ms) => void waits.push(ms), ...extra });
  return { calls, waits, make, jobs, sent: () => calls.map((c) => `${c.method} ${c.path}`) };
}

describeBatchTranscriberContract("soniox", {
  make: () => service().make(),
  makeFailing: () => service({ fail: { "POST /v1/files": { status: 500 } } }).make(),
  speech,
});

describe("checkSonioxKey", () => {
  const answering = (status: number) => {
    const seen: { url: string; method: string | undefined; auth: string | null; body: unknown }[] = [];
    const fake = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: typeof url === "string" ? url : url instanceof URL ? url.href : url.url, method: init?.method, auth: new Headers(init?.headers).get("authorization"), body: init?.body });
      return new Response(status === 200 ? JSON.stringify({ files: [] }) : JSON.stringify({ error_type: "x" }), { status });
    }) as typeof fetch;
    return { fake, seen };
  };

  it("asks with the key and nothing else, and tells an unknown key from other trouble", async () => {
    const ok = answering(200);
    await checkSonioxKey({ apiKey: "key-1", fetch: ok.fake });
    expect(ok.seen).toEqual([{ url: "https://api.soniox.com/v1/files", method: "GET", auth: "Bearer key-1", body: undefined }]);
    await expect(checkSonioxKey({ apiKey: "key-1", fetch: answering(401).fake })).rejects.toMatchObject({ code: "STT_KEY_INVALID" });
    // No credit, busy or broken: not the key's fault, and not waited for.
    for (const status of [402, 429, 500, 503]) {
      const error: unknown = await checkSonioxKey({ apiKey: "key-1", fetch: answering(status).fake }).catch((e: unknown) => e);
      expect(errorCode(error)).not.toBe("STT_KEY_INVALID");
      expect(error).toBeInstanceOf(Error);
    }
  });
});

describe("SonioxBatchTranscriber", () => {
  it("uploads the clip, asks for a transcript, waits for it, and deletes both there", async () => {
    const s = service();
    const lines = await s.make().transcribe({ samples: speech, languages: ["mk", "en"], glossary: ["Никта", "Endless Spring"] });
    expect(s.sent()).toEqual([
      "POST /v1/files",
      "POST /v1/transcriptions",
      "GET /v1/transcriptions/job-1",
      "GET /v1/transcriptions/job-1",
      "GET /v1/transcriptions/job-1",
      "GET /v1/transcriptions/job-1/transcript",
      "DELETE /v1/transcriptions/job-1",
      "DELETE /v1/files/file-1",
    ]);
    expect(s.calls.every((c) => c.auth === "Bearer key-1")).toBe(true);
    const upload = (s.calls[0]!.body as FormData).get("file") as File;
    expect(upload.name).toBe("clip.wav");
    expect(upload.size).toBe(44 + speech.length * 2);
    expect(s.calls[1]!.body).toEqual({ model: "stt-async-v6", file_id: "file-1", language_hints: ["mk", "en"], enable_language_identification: true, enable_speaker_diarization: true, context: { terms: ["Никта", "Endless Spring"] } });
    expect(lines).toEqual([
      { text: "Добар ден.", startMs: 200, endMs: 910, language: "mk" },
      { text: "Let's go", startMs: 950, endMs: 1_500, language: "en" },
      { text: "Ајде", startMs: 1_600, endMs: 2_000, language: "mk" },
      { text: "крај", startMs: 4_000, endMs: 5_000, language: "mk" },
    ]);
  });

  it("asks for longer clips than Whisper, and lets the service find the language when none is given", async () => {
    const s = service();
    const transcriber = s.make();
    expect(transcriber.maxClipMs).toBe(300_000);
    await transcriber.transcribe({ samples: speech, languages: [] });
    expect(s.calls[1]!.body).toEqual({ model: "stt-async-v6", file_id: "file-1", enable_language_identification: true, enable_speaker_diarization: true });
  });

  it("names a rejected key and an empty account by code, without trying again", async () => {
    const key = service({ fail: { "POST /v1/files": { status: 401, error_type: "unauthenticated" } } });
    expect(errorCode(await key.make().transcribe({ samples: speech, languages: [] }).catch((e: unknown) => e))).toBe("STT_KEY_INVALID");
    expect(key.sent()).toEqual(["POST /v1/files"]);

    const credit = service({ fail: { "POST /v1/transcriptions": { status: 402, error_type: "organization_balance_exhausted" } } });
    expect(errorCode(await credit.make().transcribe({ samples: speech, languages: [] }).catch((e: unknown) => e))).toBe("STT_NO_CREDIT");
    // The upload doesn't stay there.
    expect(credit.sent().at(-1)).toBe("DELETE /v1/files/file-1");

    const later = service({ states: [{ status: "error", error_type: "organization_balance_exhausted", error_message: "x" }] });
    expect(errorCode(await later.make().transcribe({ samples: speech, languages: [] }).catch((e: unknown) => e))).toBe("STT_NO_CREDIT");
  });

  it("fails when the job fails or never ends, and still deletes what it stored", async () => {
    for (const status of ["error", "failed"]) {
      const s = service({ states: [{ status, error_type: "invalid_audio_file", error_message: "secret words" }] });
      const e = await s.make().transcribe({ samples: speech, languages: [] }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(Error);
      expect(errorCode(e)).toBeUndefined();
      expect((e as Error).message).toContain("invalid_audio_file");
      expect((e as Error).message).not.toContain("secret");
      expect(s.sent().slice(-2)).toEqual(["DELETE /v1/transcriptions/job-1", "DELETE /v1/files/file-1"]);
    }
    const slow = service({ states: [{ status: "processing" }] });
    await expect(slow.make({ timeoutMs: 5_000 }).transcribe({ samples: speech, languages: [] })).rejects.toThrow(/too long/);
    expect(slow.waits).toHaveLength(5);
    expect(slow.sent().at(-1)).toBe("DELETE /v1/files/file-1");
  });

  it("waits and tries again when the service is busy", async () => {
    const s = service({ busy: 2 });
    expect(await s.make().transcribe({ samples: speech, languages: [] })).toHaveLength(4);
    expect(s.waits.slice(0, 2)).toEqual([2_000, 5_000]);
    expect(s.sent().slice(0, 3)).toEqual(["POST /v1/files", "POST /v1/files", "POST /v1/files"]);
  });

  it("stops the clip on its way when closed, and warns when it can't clean up", async () => {
    const warned: string[] = [];
    const s = service({ states: [{ status: "processing" }], fail: { "DELETE /v1/transcriptions/job-1": { status: 409, error_type: "transcription_invalid_state" } } });
    const transcriber = s.make({ warn: (m: string) => warned.push(m) });
    const running = transcriber.transcribe({ samples: speech, languages: [] });
    await transcriber.close();
    await expect(running).rejects.toThrow();
    expect(s.sent().slice(-2)).toEqual(["DELETE /v1/transcriptions/job-1", "DELETE /v1/files/file-1"]);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain("30 days");
    expect(warned[0]).not.toContain("key-1");
  });
});

describeJobTranscriberContract("soniox", {
  make: () => service().jobs(),
  makeFailing: () => service({ states: [{ status: "error", error_type: "invalid_audio_file" }] }).jobs(),
  audio: new Blob(["webm bytes"]),
  audioMs: 10_000,
});

describe("SonioxJobTranscriber", () => {
  const audio = { file: new Blob(["webm bytes"], { type: "audio/webm" }), name: "p1.webm" };

  it("uploads the file as it is, asks for speakers, and names the job by both ids", async () => {
    const s = service();
    const t = s.jobs();
    expect(t.maxJobMs).toBe(295 * 60_000);
    const job = await t.submit(audio, { languages: ["mk"], glossary: ["Никта"] });
    expect(job).toBe("file-1/job-1");
    expect(s.sent()).toEqual(["POST /v1/files", "POST /v1/transcriptions"]);
    const upload = (s.calls[0]!.body as FormData).get("file") as File;
    expect([upload.name, upload.size]).toEqual(["p1.webm", 10]);
    expect(s.calls[1]!.body).toEqual({ model: "stt-async-v6", file_id: "file-1", language_hints: ["mk"], enable_language_identification: true, enable_speaker_diarization: true, context: { terms: ["Никта"] } });
  });

  it("answers 'not yet' until the job is done, then the lines with who says them, from any instance", async () => {
    const s = service();
    const job = await s.jobs().submit(audio, { languages: [] });
    const later = s.jobs();
    expect(await later.result(job)).toBeUndefined();
    expect(await later.result(job)).toBeUndefined();
    expect(await later.result(job)).toEqual([
      { text: "Добар ден.", startMs: 200, endMs: 910, language: "mk", speaker: "1" },
      { text: "Let's go", startMs: 950, endMs: 1_500, language: "en", speaker: "1" },
      { text: "Ајде", startMs: 1_600, endMs: 2_000, language: "mk", speaker: "2" },
      { text: "крај", startMs: 4_000, endMs: 9_999, language: "mk", speaker: "2" },
    ]);
    // Nothing is deleted until it is told to.
    expect(s.sent().filter((x) => x.startsWith("DELETE"))).toEqual([]);
    await later.discard(job);
    expect(s.sent().slice(-2)).toEqual(["DELETE /v1/transcriptions/job-1", "DELETE /v1/files/file-1"]);
  });

  it("tells a job the service gave up on from an empty account and from a lost connection", async () => {
    for (const status of ["error", "failed"]) {
      const t = service({ states: [{ status, error_type: "transcription_output_too_long" }] }).jobs();
      expect(errorCode(await t.result("file-1/job-1").catch((e: unknown) => e))).toBe("STT_JOB_FAILED");
    }
    const credit = service({ states: [{ status: "error", error_type: "organization_balance_exhausted" }] }).jobs();
    expect(errorCode(await credit.result("file-1/job-1").catch((e: unknown) => e))).toBe("STT_NO_CREDIT");
    const down = service({ fail: { "GET /v1/transcriptions/job-1": { status: 500 } } }).jobs();
    const e = await down.result("file-1/job-1").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(Error);
    expect(errorCode(e)).toBeUndefined();
    await expect(down.result("../etc")).rejects.toThrow(/not the name of a job/);
  });

  it("removes the upload when no job could be made, and only warns when it can't delete", async () => {
    const s = service({ fail: { "POST /v1/transcriptions": { status: 402, error_type: "organization_balance_exhausted" } } });
    expect(errorCode(await s.jobs().submit(audio, { languages: [] }).catch((e: unknown) => e))).toBe("STT_NO_CREDIT");
    expect(s.sent().at(-1)).toBe("DELETE /v1/files/file-1");

    const warned: string[] = [];
    const busy = service({ fail: { "DELETE /v1/transcriptions/job-1": { status: 409, error_type: "transcription_invalid_state" } } });
    await expect(busy.jobs({ warn: (m: string) => warned.push(m) }).discard("file-1/job-1")).resolves.toBeUndefined();
    expect(warned).toHaveLength(1);
    expect(busy.sent().at(-1)).toBe("DELETE /v1/files/file-1");
  });
});

describe("toLines", () => {
  it("keeps the speaker's label only where it is asked for", () => {
    expect(toSpeakerLines([t("Здраво", 0, 300, "7")], 1_000)).toEqual([{ text: "Здраво", startMs: 0, endMs: 300, language: "mk", speaker: "7" }]);
    expect(toLines([t("Здраво", 0, 300, "7")], 1_000)).toEqual([{ text: "Здраво", startMs: 0, endMs: 300, language: "mk" }]);
  });

  it("starts a line after a sentence, a pause, another speaker, and when one gets long", () => {
    expect(toLines([t("Здраво", 0, 300), t(" пак", 2_000, 2_300)], 5_000).map((l) => l.text)).toEqual(["Здраво", "пак"]);
    const long = Array.from({ length: 80 }, (_, i) => t(` збор${i}`, i * 100, i * 100 + 90));
    const lines = toLines(long, 10_000);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.every((l) => l.text.length < 260)).toBe(true);
    expect(lines.map((l) => l.text).join(" ")).toBe(long.map((x) => x.text.trim()).join(" "));
  });

  it("keeps times whole, in order and inside the clip, and drops empty text", () => {
    expect(toLines([{ text: " " }, { text: "" }], 1_000)).toEqual([]);
    expect(toLines([{ text: "без", start_ms: 10.4 }, { text: " време" }], 1_000)).toEqual([{ text: "без време", startMs: 10, endMs: 10 }]);
    expect(toLines([t("Прв.", 900, 1_200), t(" Втор", 100, 5_000)], 1_000)).toEqual([
      { text: "Прв.", startMs: 900, endMs: 1_000, language: "mk" },
      { text: "Втор", startMs: 900, endMs: 1_000, language: "mk" },
    ]);
  });
});

describe("wav", () => {
  it("writes a 16 kHz mono 16-bit header before the samples", () => {
    const view = new DataView(wav(Int16Array.of(1, -2)));
    expect(String.fromCharCode(...new Uint8Array(view.buffer, 0, 4))).toBe("RIFF");
    expect([view.getUint32(24, true), view.getUint16(22, true), view.getUint16(34, true), view.getUint32(40, true)]).toEqual([16_000, 1, 16, 4]);
    expect([view.getInt16(44, true), view.getInt16(46, true)]).toEqual([1, -2]);
  });
});
