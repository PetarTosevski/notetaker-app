import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { defaultThreads, WhisperServerClient, WhisperServerProcess } from "../src/index.js";

// A stand-in for whisper-server: answers GET / and POST /inference on the
// --port it is given. Exits with code 3 when the model is "missing".
const FAKE_SERVER = `#!${process.execPath}
const http = require("node:http");
const args = process.argv.slice(2);
const arg = (k) => args[args.indexOf(k) + 1];
if (arg("-m") === "missing") process.exit(3);
console.log("loading model " + arg("-m"));
http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(req.method === "POST" ? JSON.stringify({ text: " hi ", language_probabilities: { en: 1 } }) : "{}");
}).listen(Number(arg("--port")), arg("--host"));
`;

const dir = mkdtempSync(join(tmpdir(), "whisper-server-test-"));
const binary = join(dir, "whisper-server.cjs");
writeFileSync(binary, FAKE_SERVER);
chmodSync(binary, 0o755);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(process.platform === "win32")("WhisperServerProcess", () => {
  it("starts on a free localhost port, serves, and stops", async () => {
    const lines: string[] = [];
    const proc = new WhisperServerProcess({ binary, model: "tiny.bin", threads: 2, onLog: (l) => lines.push(l) });
    expect(() => proc.baseUrl).toThrow();
    const url = await proc.start();
    try {
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(proc.running).toBe(true);
      expect(await proc.start()).toBe(url);
      const result = await new WhisperServerClient({ baseUrl: proc.baseUrl }).transcribe({
        wav: new Uint8Array(44),
        durationMs: 1000,
        language: "auto",
      });
      expect(result).toMatchObject({ text: "hi", language: "en" });
      expect(lines).toContain("loading model tiny.bin");
    } finally {
      await proc.stop();
    }
    expect(proc.running).toBe(false);
    await proc.stop();
  });

  it("fails start() when the server exits", async () => {
    const proc = new WhisperServerProcess({ binary, model: "missing" });
    await expect(proc.start()).rejects.toThrow(/code 3/);
  });

  it("fails start() when the binary can't be run", async () => {
    const proc = new WhisperServerProcess({ binary: join(dir, "nope"), model: "x" });
    await expect(proc.start()).rejects.toThrow();
  });
});

describe("defaultThreads", () => {
  it("leaves two cores free, within 2..8", () => {
    expect(defaultThreads(2)).toBe(2);
    expect(defaultThreads(6)).toBe(4);
    expect(defaultThreads(32)).toBe(8);
    expect(defaultThreads()).toBeGreaterThanOrEqual(2);
  });
});
