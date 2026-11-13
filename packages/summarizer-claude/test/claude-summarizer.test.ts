import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { errorCode, meetingProfile, type NotesRequest } from "@notetaker/core";
import { describeSummarizerContract, sampleMeetingSegments } from "@notetaker/core/testing";
import { ClaudeSummarizer, SourceRefs, systemPrompt, userPrompt } from "../src/index.js";

interface SentRequest {
  url: string;
  headers: Headers;
  body: {
    model: string;
    fallbacks?: unknown;
    output_config?: { effort?: string; format?: { type: string } };
    system: { text: string; cache_control?: unknown }[];
    messages: { content: string }[];
  };
}

/** A stand-in for the Messages API: answers with `reply(request)` as the
 *  model's JSON text, or with an HTTP error. No network. */
function stubClaude(reply: (req: SentRequest) => unknown, opts: { status?: number; stopReason?: string } = {}) {
  const sent: SentRequest[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const href = url instanceof Request ? url.url : url.toString();
    const raw = typeof init?.body === "string" ? init.body : "{}";
    const req: SentRequest = { url: href, headers: new Headers(init?.headers), body: JSON.parse(raw) as SentRequest["body"] };
    sent.push(req);
    if (opts.status) {
      return new Response(JSON.stringify({ type: "error", error: { type: "error", message: "nope" } }), { status: opts.status, headers: { "content-type": "application/json" } });
    }
    const message = {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: req.body.model,
      content: [{ type: "text", text: JSON.stringify(reply(req)) }],
      stop_reason: opts.stopReason ?? "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 10 },
    };
    return new Response(JSON.stringify(message), { status: 200, headers: { "content-type": "application/json" } });
  };
  const client = new Anthropic({ apiKey: "sk-ant-test", fetch, maxRetries: 0 });
  return { client, sent };
}

/** Echoes every transcript line into the first section, citing it. */
function echoNotes(req: SentRequest) {
  const user = req.body.messages[0]?.content ?? "";
  const lines = [...user.matchAll(/^(S\d+) \[[^\]]+\] [^:]+: (.*)$/gm)];
  const carried = [...user.matchAll(/^- (.*) \[(S\d+)\]$/gm)].map((m) => ({ text: m[1], sources: [m[2]] }));
  const sections = [{ key: "topics", items: [...carried, ...lines.map((m) => ({ text: m[2], sources: [m[1], "S999"] }))] }];
  return user.includes("overview") ? { overview: "They set a launch date.", sections } : { sections };
}

describeSummarizerContract("claude (stubbed API)", {
  makeSummarizer: () => new ClaudeSummarizer(stubClaude(echoNotes).client),
});

const request = (partial: Partial<NotesRequest> = {}): NotesRequest => ({
  profile: meetingProfile,
  previous: [],
  segments: sampleMeetingSegments,
  ...partial,
});

describe("ClaudeSummarizer", () => {
  it("sends the cached profile prompt, structured output, effort and fallbacks", async () => {
    const { client, sent } = stubClaude(echoNotes);
    await new ClaudeSummarizer(client).updateNotes(request());
    const body = sent[0]?.body;
    expect(sent[0]?.url).toMatch(/\/v1\/messages/);
    expect(sent[0]?.headers.get("anthropic-beta")).toContain("server-side-fallback-2026-07-01");
    expect(body).toMatchObject({ model: "claude-opus-5-5", fallbacks: "default", output_config: { effort: "low", format: { type: "json_schema" } } });
    expect(body?.system[0]).toMatchObject({ text: systemPrompt(meetingProfile), cache_control: { type: "ephemeral" } });
  });

  it("uses the summary model and effort for the final summary", async () => {
    const { client, sent } = stubClaude(echoNotes);
    const draft = await new ClaudeSummarizer(client, { summaryModel: "claude-sonnet-5-5", summaryEffort: "high" }).summarize(request());
    expect(sent[0]?.body).toMatchObject({ model: "claude-sonnet-5-5", output_config: { effort: "high" } });
    expect(draft.overview).toBe("They set a launch date.");
  });

  it("maps short source refs back to segment ids and drops unknown ones", async () => {
    const { client } = stubClaude(echoNotes);
    const sections = await new ClaudeSummarizer(client).updateNotes(request());
    expect(sections[0]?.title).toBe("Topics discussed");
    expect(sections[0]?.items.map((i) => i.sourceSegmentIds)).toEqual(sampleMeetingSegments.map((s) => [s.id]));
  });

  it("reports a rejected key as SUMMARY_KEY_INVALID and other API errors as SUMMARY_FAILED", async () => {
    const codeOf = async (status: number) =>
      new ClaudeSummarizer(stubClaude(echoNotes, { status }).client).updateNotes(request()).then(
        () => "resolved",
        (e: unknown) => errorCode(e),
      );
    expect(await codeOf(401)).toBe("SUMMARY_KEY_INVALID");
    expect(await codeOf(403)).toBe("SUMMARY_KEY_INVALID");
    expect(await codeOf(429)).toBe("SUMMARY_FAILED");
    expect(await codeOf(500)).toBe("SUMMARY_FAILED");
  });

  it("treats a refusal or a cut-off answer as SUMMARY_FAILED", async () => {
    for (const stopReason of ["refusal", "max_tokens"]) {
      const { client } = stubClaude(echoNotes, { stopReason });
      const code = await new ClaudeSummarizer(client).updateNotes(request()).then(() => "resolved", (e: unknown) => errorCode(e));
      expect(code).toBe("SUMMARY_FAILED");
    }
  });
});

describe("prompt", () => {
  it("renders previous notes and new transcript with short refs", () => {
    const refs = new SourceRefs();
    const text = userPrompt(
      request({
        previous: [{ key: "decisions", title: "Decisions", items: [{ text: "Ship March 3.", sourceSegmentIds: ["seg_old"] }] }, { key: "topics", title: "T", items: [] }],
        segments: [{ ...sampleMeetingSegments[0]!, speaker: "Ana" }, { ...sampleMeetingSegments[1]!, channel: "system" }],
      }),
      refs,
      "notes",
    );
    expect(text).toContain("## decisions\n- Ship March 3. [S1]");
    expect(text).not.toContain("## topics");
    expect(text).toContain("S2 [00:00] Ana: Let's decide");
    expect(text).toContain("S3 [00:05] remote: I propose");
    expect(refs.ids(["S1", " S3 ", "S9"])).toEqual(["seg_old", "seg_2"]);
  });

  it("says when there is nothing yet", () => {
    const text = userPrompt(request({ segments: [] }), new SourceRefs(), "summary");
    expect(text).toContain("(no notes yet)");
    expect(text).toContain("(no new transcript)");
    expect(text).toContain(meetingProfile.overviewHint);
  });
});

describe("createClaudeSummarizer", () => {
  it("builds a summarizer for a key", async () => {
    const { createClaudeSummarizer } = await import("../src/index.js");
    expect(createClaudeSummarizer("sk-ant-test").id).toBe("claude");
  });
});
