import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import type { NoteSection } from "@notetaker/protocol";
import { NotetakerError, type NotesRequest, type Summarizer, type SummaryDraft, type SummaryProfile } from "@notetaker/core";
import { SourceRefs, systemPrompt, userPrompt } from "./prompt.js";

type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface ClaudeSummarizerOptions {
  /** Model for rolling notes during the session. */
  notesModel?: string;
  notesEffort?: Effort;
  /** Model for the final summary. */
  summaryModel?: string;
  summaryEffort?: Effort;
}

export const CLAUDE_DEFAULTS = {
  notesModel: "claude-opus-5-5",
  notesEffort: "low",
  summaryModel: "claude-opus-5-5",
  summaryEffort: "medium",
} as const satisfies Required<ClaudeSummarizerOptions>;

/** Server-side fallback: a declined request is re-run on Anthropic's
 *  recommended model for that refusal category, inside the same call. */
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const MAX_TOKENS = 16_000;

function sectionsSchema(profile: SummaryProfile) {
  const keys = profile.sections.map((s) => s.key);
  const section = z.object({
    key: z.enum(keys as [string, ...string[]]),
    items: z.array(z.object({ text: z.string(), sources: z.array(z.string()) })),
  });
  return z.array(section);
}

/**
 * Summarizer backed by the Claude API (Messages, structured outputs). Each
 * pass sends the fixed profile prompt (cached) plus the previous notes and
 * only the new transcript.
 */
export class ClaudeSummarizer implements Summarizer {
  readonly id = "claude";
  private readonly options: Required<ClaudeSummarizerOptions>;

  constructor(
    private readonly client: Anthropic,
    options: ClaudeSummarizerOptions = {},
  ) {
    this.options = { ...CLAUDE_DEFAULTS, ...options };
  }

  async updateNotes(request: NotesRequest): Promise<NoteSection[]> {
    const refs = new SourceRefs();
    const schema = z.object({ sections: sectionsSchema(request.profile) });
    const out = await this.call(request, refs, "notes", schema);
    return this.toSections(request.profile, out.sections, refs);
  }

  async summarize(request: NotesRequest): Promise<SummaryDraft> {
    const refs = new SourceRefs();
    const schema = z.object({ overview: z.string(), sections: sectionsSchema(request.profile) });
    const out = await this.call(request, refs, "summary", schema);
    return { overview: out.overview, sections: this.toSections(request.profile, out.sections, refs) };
  }

  private async call<T extends z.ZodType>(
    request: NotesRequest,
    refs: SourceRefs,
    task: "notes" | "summary",
    schema: T,
  ): Promise<z.infer<T>> {
    const user = userPrompt(request, refs, task);
    let message;
    try {
      message = await this.client.beta.messages.parse({
        model: task === "notes" ? this.options.notesModel : this.options.summaryModel,
        max_tokens: MAX_TOKENS,
        betas: [FALLBACK_BETA],
        fallbacks: "default",
        output_config: {
          effort: task === "notes" ? this.options.notesEffort : this.options.summaryEffort,
          format: betaZodOutputFormat(schema),
        },
        system: [{ type: "text", text: systemPrompt(request.profile), cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: user }],
      });
    } catch (cause) {
      if (cause instanceof Anthropic.AuthenticationError || cause instanceof Anthropic.PermissionDeniedError) {
        throw new NotetakerError("SUMMARY_KEY_INVALID", undefined, { cause });
      }
      if (cause instanceof Anthropic.APIError) throw new NotetakerError("SUMMARY_FAILED", undefined, { cause });
      throw cause;
    }
    // A refusal (after fallbacks) or a cut-off answer has no usable notes.
    if (message.stop_reason === "refusal" || message.stop_reason === "max_tokens" || !message.parsed_output) {
      throw new NotetakerError("SUMMARY_FAILED", `Claude stopped: ${message.stop_reason ?? "no output"}`);
    }
    return message.parsed_output;
  }

  private toSections(
    profile: SummaryProfile,
    sections: readonly { key: string; items: readonly { text: string; sources: readonly string[] }[] }[],
    refs: SourceRefs,
  ): NoteSection[] {
    const titles = new Map(profile.sections.map((s) => [s.key, s.title]));
    return sections.map((s) => ({
      key: s.key,
      title: titles.get(s.key) ?? s.key,
      items: s.items.map((i) => ({ text: i.text, sourceSegmentIds: refs.ids(i.sources) })),
    }));
  }
}

/** Builds the summarizer for an API key (the composition root's entry point;
 *  the key stays in the main process). */
export function createClaudeSummarizer(apiKey: string, options: ClaudeSummarizerOptions = {}): ClaudeSummarizer {
  return new ClaudeSummarizer(new Anthropic({ apiKey }), options);
}
