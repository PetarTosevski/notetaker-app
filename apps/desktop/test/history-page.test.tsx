// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Session, SettingsView } from "@notetaker/protocol";
import { HistoryPage } from "../src/renderer/HistoryPage.js";
import type { NotetakerBridge } from "../src/shared/bridge.js";
import { stubBridge } from "./bridge-stub.js";

afterEach(cleanup);

const session = (over: Partial<Session>): Session => ({ id: "ses_1", title: "Weekly sync", profile: "meeting", status: "done", channels: ["mic"], sttEngine: "whisper-local", languages: [], createdAt: 1_000, startedAt: 1_000, endedAt: 1_000 + 31 * 60_000, ...over });
const stored = [session({}), session({ id: "ses_2", title: "The Black Mire", profile: "ttrpg-session", sttEngine: "none" }), session({ id: "ses_3", title: "Call with the client", status: "recording", endedAt: undefined })];
const settings = { profiles: [{ id: "meeting", title: "Meeting" }, { id: "ttrpg-session", title: "RPG session" }] } as SettingsView;

function open(query: NotetakerBridge["query"]) {
  const opened: string[] = [];
  window.notetaker = stubBridge({ query });
  render(<HistoryPage settings={settings} onOpen={(id) => opened.push(id)} onNew={() => opened.push("new")} />);
  return opened;
}
const rows = () => screen.getAllByRole("rowheader").map((r) => r.closest("tr")!);

describe("the History page", () => {
  it("lists the sessions with their profile, length and status, and opens one from its title", async () => {
    const opened = open(async () => ({ ok: true, sessions: stored }));
    await screen.findByRole("table");
    expect(screen.getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["Session", "Profile", "Date", "Length", "Status"]);
    expect(rows().map((r) => within(r).getAllByRole("cell").map((c) => c.textContent).filter((_, i) => i !== 1))).toEqual([
      ["Meeting", "31 min", "Done"],
      ["RPG session", "31 min", "Recorded"],
      ["Meeting", "–", "Interrupted"],
    ]);
    // A session the app closed on says what is left of it.
    expect(within(rows()[2]!).getByText(/The app closed mid-session/)).toBeTruthy();
    expect(screen.getByText("3 sessions, kept on this laptop.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "The Black Mire" }));
    expect(opened).toEqual(["ses_2"]);
  });

  it("narrows the list by profile and by title", async () => {
    open(async () => ({ ok: true, sessions: stored }));
    const filters = within(await screen.findByRole("group", { name: "Filter sessions" }));
    expect(filters.getAllByRole("button").map((b) => [b.textContent, b.getAttribute("aria-pressed")])).toEqual([
      ["All 3", "true"],
      ["Meeting 2", "false"],
      ["RPG session 1", "false"],
    ]);
    fireEvent.click(filters.getByRole("button", { name: /RPG session/ }));
    expect(rows()).toHaveLength(1);

    fireEvent.click(filters.getByRole("button", { name: /All/ }));
    fireEvent.change(screen.getByRole("searchbox", { name: "Search sessions" }), { target: { value: "client" } });
    expect(screen.getAllByRole("rowheader").map((r) => r.textContent)).toEqual([expect.stringContaining("Call with the client")]);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search sessions" }), { target: { value: "dragon" } });
    expect(screen.getByText("No title has “dragon” in it.")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Clear the search" }));
    expect(rows()).toHaveLength(3);
  });

  it("shows that it is reading, then invites a first session when there are none", async () => {
    const opened = open(async () => ({ ok: true, sessions: [] }));
    expect(screen.getByRole("status").textContent).toBe("Reading your sessions.");
    const empty = within(await screen.findByRole("region", { name: "No sessions yet" }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByText(/kept on this laptop/)).toBeNull();
    fireEvent.click(empty.getByRole("button", { name: "New session" }));
    expect(opened).toEqual(["new"]);
  });

  it("says so when the sessions can't be read, and that they are still there", async () => {
    open(async () => ({ ok: false, code: "SESSION_NOT_FOUND", message: "" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/Your sessions are still on this laptop\.$/);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("region", { name: "No sessions yet" })).toBeNull();
  });
});
