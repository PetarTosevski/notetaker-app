import { NotetakerError } from "@notetaker/core";
import { z } from "zod";
import { SonioxToken } from "./lines.js";

export const SONIOX_URL = "https://api.soniox.com";

export interface SonioxClientOptions {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  delay?: (ms: number) => Promise<void>;
  warn?: (message: string) => void;
}

// What comes back over the network is checked before it is used (rule 6).
export const Created = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/) });
export const Job = z.object({ status: z.string(), error_type: z.string().nullish(), error_message: z.string().nullish() });
export const Transcript = z.object({ tokens: z.array(SonioxToken) });
const Failure = z.object({ error_type: z.string().optional() });

const BUSY_WAITS_MS = [2_000, 5_000, 15_000];
export const NO_CREDIT = /balance_exhausted|budget_exhausted/;

/** Asks Soniox whether it knows the key, with a request that sends nothing
 *  else and costs nothing. Rejects with STT_KEY_INVALID when it doesn't; any
 *  other failure (no network, Soniox down) says nothing about the key. */
export async function checkSonioxKey(o: Pick<SonioxClientOptions, "apiKey" | "baseUrl" | "fetch">): Promise<void> {
  await new SonioxClient({ ...o, delay: () => Promise.reject(new Error("soniox: busy")) }).call("GET", "/v1/files", undefined, AbortSignal.timeout(10_000));
}

/** Requests to api.soniox.com with the key, and what they have in common. */
export class SonioxClient {
  private readonly stop = new AbortController();
  private readonly fetch: typeof fetch;
  private readonly delay: (ms: number) => Promise<void>;

  constructor(private readonly o: SonioxClientOptions) {
    this.fetch = o.fetch ?? fetch;
    this.delay = o.delay ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Ends the requests that are on their way. */
  close(): void {
    this.stop.abort();
  }

  async wait(ms: number): Promise<void> {
    await this.delay(ms);
    this.stop.signal.throwIfAborted();
  }

  /** Deletes what is stored there. Not stopped by close(): nothing should
   *  stay behind because the user pressed Stop. Never rejects. */
  async remove(...paths: string[]): Promise<void> {
    for (const path of paths) {
      try {
        await this.call("DELETE", path, undefined, AbortSignal.timeout(20_000));
      } catch (e) {
        this.o.warn?.(`soniox: ${path.split("/")[2] ?? "something"} could not be deleted there (${e instanceof Error ? e.message : String(e)}); Soniox removes it after 30 days`);
      }
    }
  }

  async call(method: string, path: string, body?: FormData | object, signal: AbortSignal = this.stop.signal): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const response = await this.fetch((this.o.baseUrl ?? SONIOX_URL) + path, {
        method,
        signal,
        headers: { authorization: `Bearer ${this.o.apiKey}`, ...(body && !(body instanceof FormData) && { "content-type": "application/json" }) },
        ...(body && { body: body instanceof FormData ? body : JSON.stringify(body) }),
      });
      if (response.ok) return response.status === 204 ? undefined : ((await response.json()) as unknown);
      const failure = Failure.safeParse(await response.json().catch(() => undefined));
      const type = failure.success ? (failure.data.error_type ?? "") : "";
      if (response.status === 401 || response.status === 403) throw new NotetakerError("STT_KEY_INVALID");
      if (response.status === 402) throw new NotetakerError("STT_NO_CREDIT");
      const wait = BUSY_WAITS_MS[attempt];
      if ((response.status === 429 || response.status === 503) && wait !== undefined) {
        await this.delay(wait);
        signal.throwIfAborted();
        continue;
      }
      // The type is one of Soniox's fixed words; its message is not repeated.
      throw new Error(`soniox: ${method} ${path.split("/").slice(0, 3).join("/")} answered ${response.status}${/^[a-z_]{1,60}$/.test(type) ? ` (${type})` : ""}`);
    }
  }
}

/** What Soniox listed for transcribing a recording ("async (file)") on
 *  soniox.com/pricing the day somebody looked. Only a suggestion in
 *  Settings: costs are worked out from the price the user confirms. */
export const SONIOX_LISTED_PRICE = { usdPerHour: 0.1, asOf: "2027-01-02" } as const;
