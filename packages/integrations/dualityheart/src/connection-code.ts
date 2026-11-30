import { NotetakerError } from "@notetaker/core";
import { PushConnection } from "@notetaker/protocol";

/**
 * dualityheart shows the GM one string to paste into the notetaker:
 * `dh1.` + base64url(JSON {url, token}). One paste carries both the
 * deployment's HTTP actions URL and the campaign-scoped token.
 */
export const CONNECTION_CODE_PREFIX = "dh1.";

export function parseConnectionCode(code: string): PushConnection {
  const trimmed = code.trim();
  if (!trimmed.startsWith(CONNECTION_CODE_PREFIX)) throw new NotetakerError("INTEGRATION_CODE_INVALID");
  let json: unknown;
  try {
    json = JSON.parse(fromBase64Url(trimmed.slice(CONNECTION_CODE_PREFIX.length)));
  } catch (cause) {
    throw new NotetakerError("INTEGRATION_CODE_INVALID", undefined, { cause });
  }
  const parsed = PushConnection.safeParse(json);
  if (!parsed.success) throw new NotetakerError("INTEGRATION_CODE_INVALID");
  return parsed.data;
}

/** The inverse, for tests and for the dualityheart side's reference. */
export function formatConnectionCode(conn: PushConnection): string {
  return CONNECTION_CODE_PREFIX + toBase64Url(JSON.stringify({ url: conn.url, token: conn.token }));
}

function fromBase64Url(s: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(s)) throw new Error("not base64url");
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

function toBase64Url(s: string): string {
  const bytes = new TextEncoder().encode(s);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
