import { describe, expect, it } from "vitest";
import { TranscriptionSpeedFile } from "@notetaker/protocol";
import { addSpeedRun, speedOf } from "../src/transcription-speed.js";

const run = { engine: "local", model: "large", audioMs: 600_000, workMs: 1_200_000 };

describe("transcription speed", () => {
  it("knows nothing before the first run", () => {
    expect(speedOf(undefined, "local", "large")).toBeUndefined();
    expect(speedOf(addSpeedRun(undefined, run, 5), "local", "small")).toBeUndefined();
    expect(speedOf(addSpeedRun(undefined, run, 5), "soniox", "large")).toBeUndefined();
  });

  it("measures work per audio, per way and model", () => {
    let file = addSpeedRun(undefined, run, 5);
    file = addSpeedRun(file, { engine: "soniox", model: "stt", audioMs: 3_600_000, workMs: 180_000 }, 6);
    expect(speedOf(file, "local", "large")).toBe(2);
    expect(speedOf(file, "soniox", "stt")).toBe(0.05);
    expect(TranscriptionSpeedFile.parse(file).speeds.map((s) => [s.engine, s.measuredAt])).toEqual([["soniox", 6], ["local", 5]]);
  });

  it("lets a new run count more than the ones before", () => {
    const file = addSpeedRun(addSpeedRun(undefined, run, 5), { ...run, workMs: 600_000 }, 9);
    // (1 200 000 / 2 + 600 000) / (600 000 / 2 + 600 000)
    expect(speedOf(file, "local", "large")).toBeCloseTo(4 / 3);
    expect(file.speeds).toHaveLength(1);
  });

  it("ignores a run too short to say anything", () => {
    const file = addSpeedRun(undefined, { ...run, audioMs: 30_000 }, 5);
    expect(file).toEqual({ schemaVersion: 1, speeds: [] });
    expect(addSpeedRun(addSpeedRun(undefined, run, 5), { ...run, workMs: 0 }, 6).speeds[0]).toMatchObject({ measuredAt: 5 });
  });

  it("keeps the newest 64", () => {
    let file: TranscriptionSpeedFile | undefined;
    for (let n = 0; n < 70; n++) file = addSpeedRun(file, { ...run, model: `m${n}` }, n);
    expect(file!.speeds).toHaveLength(64);
    expect(file!.speeds[0]!.model).toBe("m69");
    expect(speedOf(file, "local", "m0")).toBeUndefined();
  });
});
