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
      ["Not finished 1", "false"],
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

  it("says what is left of each session, and lists the unfinished ones alone", async () => {
    const list = [
      session({ id: "a", title: "Summarized" }),
      session({ id: "b", title: "Only recorded", sttEngine: "none" }),
      session({ id: "c", title: "No speakers yet" }),
      session({ id: "d", title: "Two unnamed" }),
      session({ id: "e", title: "Named" }),
      session({ id: "f", title: "In the works", sttEngine: "none" }),
      session({ id: "g", title: "Broke", status: "failed" }),
    ];
    const progress = [
      { sessionId: "a", transcribed: true, people: 3, named: 3, summarized: true, keynote: "The release moves to March." },
      { sessionId: "b", transcribed: false, summarized: false },
      { sessionId: "c", transcribed: true, summarized: false },
      { sessionId: "d", transcribed: true, people: 5, named: 3, summarized: false },
      { sessionId: "e", transcribed: true, people: 2, named: 2, summarized: false },
      { sessionId: "f", transcribed: false, summarized: false, running: { step: "transcript" as const, progress: 0.627 } },
      { sessionId: "g", transcribed: true, summarized: false },
    ];
    open(async () => ({ ok: true, sessions: list, progress }));
    await screen.findByRole("table");
    const said = () => rows().map((r) => [within(r).getByRole("rowheader").querySelector(".under-title")?.textContent, within(r).getAllByRole("cell").at(-1)!.textContent]);
    expect(said()).toEqual([
      ["The release moves to March.", "Summary ready"],
      ["Recorded. Not transcribed yet.", "Recorded"],
      ["Transcribed. The speakers aren't told apart yet.", "Find the speakers"],
      ["Transcribed. 2 voices have no name yet.", "Name the speakers"],
      ["Transcribed and named. No summary yet.", "Write the summary"],
      ["Being worked on now. You can go on using the app.", "Transcribing, 62%"],
      [undefined, "Failed"],
    ]);

    const filters = within(screen.getByRole("group", { name: "Filter sessions" }));
    fireEvent.click(filters.getByRole("button", { name: "Not finished 5" }));
    expect(screen.getAllByRole("rowheader").map((r) => r.querySelector("button")!.textContent)).toEqual(["Only recorded", "No speakers yet", "Two unnamed", "Named", "In the works"]);
    // The title search works inside it.
    fireEvent.change(screen.getByRole("searchbox", { name: "Search sessions" }), { target: { value: "named" } });
    expect(rows()).toHaveLength(2);
  });

  it("says that nothing is left when every session is finished", async () => {
    open(async () => ({ ok: true, sessions: [session({})], progress: [{ sessionId: "ses_1", transcribed: true, summarized: true }] }));
    fireEvent.click(within(await screen.findByRole("group", { name: "Filter sessions" })).getByRole("button", { name: "Not finished 0" }));
    expect(screen.getByText("Every session is finished: transcribed, named and summarized.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show all sessions" }));
    expect(rows()).toHaveLength(1);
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
