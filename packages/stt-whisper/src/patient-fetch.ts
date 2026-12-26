import { request } from "node:http";

/**
 * fetch for a local server that may take many minutes to answer. Node's own
 * fetch gives up when no answer has started after 5 minutes, whatever the
 * AbortSignal says; on a busy laptop one clip can take longer. Only the
 * signal ends a request here.
 */
export const patientFetch: typeof fetch = async (input, init) => {
  const outgoing = new Request(input, init);
  const body = Buffer.from(await outgoing.arrayBuffer());
  const headers: Record<string, string> = { "content-length": String(body.length) };
  outgoing.headers.forEach((value, name) => (headers[name] = value));
  const signal = init?.signal ?? undefined;
  return new Promise<Response>((resolve, reject) => {
    const req = request(
      outgoing.url,
      { method: outgoing.method, headers, ...(signal && { signal }) },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("error", reject);
        res.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 500, headers: { "content-type": res.headers["content-type"] ?? "" } })));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
};
