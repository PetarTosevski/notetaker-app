import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { jsonFile } from "../src/main/json-file.js";

const dirs: string[] = [];
afterAll(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));
const Doc = z.object({ schemaVersion: z.literal(1), n: z.number() });

describe("jsonFile", () => {
  it("round-trips, reads missing as undefined, and ignores invalid files with a warning", async () => {
    const dir = await mkdtemp(join(tmpdir(), "notetaker-json-"));
    dirs.push(dir);
    const warnings: string[] = [];
    const file = jsonFile(join(dir, "sub", "doc.json"), Doc, (m) => warnings.push(m));
    expect(await file.load()).toBeUndefined();
    await file.save({ schemaVersion: 1, n: 3 });
    expect(await file.load()).toEqual({ schemaVersion: 1, n: 3 });
    await writeFile(join(dir, "sub", "doc.json"), '{"schemaVersion":2}');
    expect(await file.load()).toBeUndefined();
    await writeFile(join(dir, "sub", "doc.json"), "{nope");
    expect(await file.load()).toBeUndefined();
    expect(warnings).toHaveLength(2);
  });
});
