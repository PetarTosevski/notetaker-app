// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SentView } from "@notetaker/protocol";
import { SharePanel, stillHas } from "../src/renderer/SharePanel.js";
import { stubBridge } from "./bridge-stub.js";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const targets = [{ id: "dualityheart", title: "dualityheart", connectedTo: { name: "Witherwild" } }];
const view = (over: Partial<SentView> = {}): SentView => ({ integrationId: "dualityheart", sentAt: Date.UTC(2027, 0, 2, 14, 5), title: "Session 12", state: "arrived", changed: [], ...over });

function open(answers: SentView[][], props: Partial<Parameters<typeof SharePanel>[0]> = {}) {
  const asked: unknown[] = [];
  let n = 0;
  window.notetaker = stubBridge({ share: async (c) => (asked.push(c), { ok: true, sent: answers[Math.min(n++, answers.length - 1)]! }) });
  const all = { sessionId: "ses_1", sentLive: [], targets, hasTranscript: true, hasSummary: true, unnamed: false, ...props };
  const made = render(<SharePanel {...all} />);
  return { asked, again: (more: Partial<Parameters<typeof SharePanel>[0]>) => made.rerender(<SharePanel {...all} {...more} />) };
}

describe("SharePanel", () => {
  it("offers to send while nothing was sent", async () => {
    const { asked } = open([[]]);
    expect(screen.getByRole("heading", { name: "Send to an app" })).toBeTruthy();
    await waitFor(() => expect(asked).toEqual([{ type: "share.status", sessionId: "ses_1" }]));
    expect(screen.getByRole("button", { name: "Send to dualityheart · Witherwild" })).toBeTruthy();
    expect(screen.queryByText(/still has/)).toBeNull();
  });

  it("says what the app has and under which title, in the heading too", async () => {
    open([[view()]]);
    expect(await screen.findByRole("heading", { name: "Sent to dualityheart" })).toBeTruthy();
    expect(screen.getByText(/dualityheart has it as “Session 12”, sent /)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send again to dualityheart · Witherwild" })).toBeTruthy();
    expect(screen.getByText(/Sending again replaces what the app has of this session\./)).toBeTruthy();
    expect(screen.queryByText(/still has/)).toBeNull();
  });

  it("says the app still has the old names after a rename, and sends again when asked", async () => {
    const { asked } = open([[view({ changed: ["title", "names"] })], [view({ state: "sending" })]]);
    expect(await screen.findByText("dualityheart still has the old title and the old speaker names. It changed here after it was sent.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Send again" }));
    await waitFor(() => expect(asked).toContainEqual({ type: "share.send", sessionId: "ses_1", integrationId: "dualityheart" }));
    expect(await screen.findByText(/On its way to dualityheart as “Session 12”/)).toBeTruthy();
    expect(screen.queryByText(/still has/)).toBeNull();
  });

  it("looks again when the session reads differently, and while something is on its way", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { asked, again } = open([[view({ state: "sending" })], [view({ state: "sending" })], [view()], [view({ changed: ["names"] })]]);
    await screen.findByText(/On its way to dualityheart/);
    await vi.advanceTimersByTimeAsync(3_100);
    await vi.advanceTimersByTimeAsync(3_100);
    expect(await screen.findByText(/dualityheart has it as/)).toBeTruthy();
    const before = asked.length;
    // Arrived: nothing to wait for any more.
    await vi.advanceTimersByTimeAsync(7_000);
    expect(asked).toHaveLength(before);
    again({ version: "renamed" });
    expect(await screen.findByText(/still has the old speaker names/)).toBeTruthy();
  });

  it("says when it did not arrive, without calling the other app out of date", async () => {
    open([[view({ state: "failed", changed: ["title"] })]]);
    const alert = await screen.findByText(/did not arrive\. Settings says why; you can send it again\./);
    expect(alert.className).toContain("err");
    expect(screen.queryByText(/still has/)).toBeNull();
  });

  it("names the old things the way a sentence lists them", () => {
    expect(stillHas([])).toBe("");
    expect(stillHas(["names"])).toBe("the old speaker names");
    expect(stillHas(["title", "transcript", "summary"])).toBe("the old title, the earlier transcript and the earlier summary");
  });

  it("offers no 'Send again' to an app that is no longer connected, and shows a refusal", async () => {
    window.notetaker = stubBridge({ share: async (c) => ((c as { type: string }).type === "share.status" ? { ok: true, sent: [view({ integrationId: "gone", changed: ["title"] })] } : { ok: false, code: "INTEGRATION_UNKNOWN", message: "" }) });
    render(<SharePanel sessionId="ses_1" sentLive={["dualityheart"]} targets={targets} hasTranscript hasSummary={false} unnamed />);
    expect(await screen.findByText(/gone still has the old title/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();
    expect(screen.getByText(/Went to dualityheart while it was recorded/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Send to dualityheart/ }));
    expect(await screen.findByRole("alert")).toBeTruthy();
  });
});
