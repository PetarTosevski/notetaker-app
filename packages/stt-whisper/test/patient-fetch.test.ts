import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { patientFetch, WhisperServerClient } from "../src/index.js";

let server: Server | undefined;
afterEach(() => server?.close());
function serve(answer: (body: string, type: string) => string | undefined): Promise<string> {
  return new Promise((resolve) => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const text = answer(Buffer.concat(chunks).toString("latin1"), req.headers["content-type"] ?? "");
        if (text !== undefined) res.writeHead(200, { "content-type": "application/json" }).end(text);
      });
    }).listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server!.address() as AddressInfo).port}`));
  });
}

describe("patientFetch", () => {
  it("sends a clip the way whisper-server expects and reads the answer", async () => {
    let seen = "";
    const baseUrl = await serve((body, type) => {
      seen = `${type}\n${body}`;
      return JSON.stringify({ text: " Здраво " });
    });
    const client = new WhisperServerClient({ baseUrl, fetch: patientFetch });
    const r = await client.transcribe({ wav: new Uint8Array([1, 2, 3]), durationMs: 1_000, language: "mk" });
    expect(r).toMatchObject({ text: "Здраво", language: "mk" });
    expect(seen).toMatch(/^multipart\/form-data; boundary=/);
    expect(seen).toContain('name="file"; filename="clip.wav"');
  });

  it("ends when the time limit is reached, or nobody answers", async () => {
    const baseUrl = await serve(() => undefined);
    const client = new WhisperServerClient({ baseUrl, fetch: patientFetch, timeoutMs: 50 });
    await expect(client.transcribe({ wav: new Uint8Array([1]), durationMs: 1, language: "mk" })).rejects.toThrow();
    await expect(patientFetch("http://127.0.0.1:1/")).rejects.toThrow();
  });
});
