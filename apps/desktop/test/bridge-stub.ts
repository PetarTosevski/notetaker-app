import type { NotetakerBridge } from "../src/shared/bridge.js";

/**
 * A `window.notetaker` for component tests: subscriptions deliver nothing,
 * and every request fails with INPUT_INVALID unless the test answers it.
 */
export function stubBridge(answers: Partial<NotetakerBridge> = {}): NotetakerBridge {
  const refused = { ok: false, code: "INPUT_INVALID", message: "" };
  const given: Record<string, unknown> = { ...answers };
  return new Proxy({} as NotetakerBridge, {
    get: (_, name: string) => given[name] ?? (name.startsWith("on") ? () => () => undefined : async () => refused),
  });
}
