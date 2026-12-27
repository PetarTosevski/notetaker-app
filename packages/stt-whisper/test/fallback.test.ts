import { describe, expect, it, vi } from "vitest";
import { FallbackTranscriber, type OpenTranscriber } from "../src/index.js";
import { FakeTranscriber } from "./helpers.js";

const req = { wav: new Uint8Array(), durationMs: 1_000, language: "mk" };
const engine = (...replies: ConstructorParameters<typeof FakeTranscriber>) => ({ transcriber: new FakeTranscriber(...replies), close: vi.fn() }) satisfies OpenTranscriber;

describe("FallbackTranscriber", () => {
  it("stays on the fast engine while it works, and never starts the other", async () => {
    const fast = engine([{ text: "брзо" }]);
    const sure = vi.fn(() => Promise.resolve(engine()));
    const t = new FallbackTranscriber(() => Promise.resolve(fast), sure, () => undefined);
    await t.ready();
    expect((await t.transcribe(req)).text).toBe("брзо");
    await t.close();
    expect(sure).not.toHaveBeenCalled();
    expect(fast.close).toHaveBeenCalledOnce();
  });

  it("goes over to the sure engine when the fast one doesn't start", async () => {
    const said = vi.fn();
    const t = new FallbackTranscriber(() => Promise.reject(new Error("no GPU")), () => Promise.resolve(engine([{ text: "сигурно" }])), said);
    await t.ready();
    expect((await t.transcribe(req)).text).toBe("сигурно");
    expect(said).toHaveBeenCalledOnce();
  });

  it("does the clip that failed again, and stays on the sure engine", async () => {
    const fast = engine([{ text: "1" }, new Error("driver reset")]);
    const sure = engine([{ text: "2" }, { text: "3" }]);
    const t = new FallbackTranscriber(() => Promise.resolve(fast), () => Promise.resolve(sure), () => undefined);
    const texts: string[] = [];
    for (let i = 0; i < 3; i++) texts.push((await t.transcribe(req)).text);
    expect(texts).toEqual(["1", "2", "3"]);
    expect(fast.close).toHaveBeenCalledOnce();
  });

  it("reports the sure engine's own failures", async () => {
    const t = new FallbackTranscriber(() => Promise.reject(new Error("no GPU")), () => Promise.resolve(engine([new Error("down")])), () => undefined);
    await expect(t.transcribe(req)).rejects.toThrow("down");
    const none = new FallbackTranscriber(() => Promise.reject(new Error("no GPU")), () => Promise.reject(new Error("no CPU")), () => undefined);
    await expect(none.ready()).rejects.toThrow("no CPU");
    await none.close();
  });

  it("doesn't start another engine because it was closed", async () => {
    let fail: (e: Error) => void = () => undefined;
    const fast: OpenTranscriber = { transcriber: { transcribe: () => new Promise((_, reject) => (fail = reject)) }, close: () => fail(new Error("killed")) };
    const sure = vi.fn(() => Promise.resolve(engine()));
    const t = new FallbackTranscriber(() => Promise.resolve(fast), sure, () => undefined);
    const pending = t.transcribe(req);
    await t.ready();
    const closing = t.close();
    await expect(pending).rejects.toThrow("killed");
    await closing;
    expect(sure).not.toHaveBeenCalled();
  });
});
