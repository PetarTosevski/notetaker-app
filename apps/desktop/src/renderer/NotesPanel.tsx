import type { NoteSection } from "@notetaker/protocol";
import { useId, useMemo } from "react";
import { segmentStarts } from "./live-view.js";
import { formatOffset, type TranscriptState } from "./transcript-state.js";

interface Props {
  state: TranscriptState;
  notesOn: boolean;
  onOpenSettings: () => void;
  onRetrySummary: () => void;
  canRetry: boolean;
  /** Called before jumping to a line, so the transcript is visible (narrow windows). */
  onShowSource: () => void;
}

/** Scrolls the transcript to the line an item came from and flashes it. */
function showSource(segmentId: string) {
  const line = document.getElementById(`line-${segmentId}`);
  line?.scrollIntoView({ block: "center", behavior: "smooth" });
  line?.classList.add("flash");
  setTimeout(() => line?.classList.remove("flash"), 1200);
}

type Cite = { starts: ReadonlyMap<string, number>; onShowSource: (segmentId: string) => void };

/** Noted items, each with the moment of the transcript it rests on. */
export function Items({ items, starts, onShowSource }: Cite & { items: NoteSection["items"] }) {
  return (
    <ul className="items">
      {items.map((item, i) => {
        const source = item.sourceSegmentIds[0];
        const at = source === undefined ? undefined : starts.get(source);
        return (
          <li key={i}>
            <span className="item">{item.text}</span>
            {source !== undefined && at !== undefined && (
              <button
                className="at"
                aria-label={`Show in transcript at ${formatOffset(at)}`}
                onClick={() => {
                  onShowSource(source);
                  // After a tab switch the line has to be laid out first.
                  requestAnimationFrame(() => showSource(source));
                }}
              >
                {formatOffset(at)}
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function Sections({ sections, starts, onShowSource }: Cite & { sections: readonly NoteSection[] }) {
  const id = useId(); // several lists can be on one page
  const filled = sections.filter((s) => s.items.length > 0);
  if (filled.length === 0) return <p className="muted">Nothing noted yet.</p>;
  return (
    <>
      {filled.map((s) => (
        <section key={s.key} className="note-section" aria-labelledby={`${id}-${s.key}`}>
          <h3 id={`${id}-${s.key}`}>
            {s.title}
            <span className="count" aria-label={`${s.items.length} items`}>
              {s.items.length}
            </span>
          </h3>
          <Items items={s.items} starts={starts} onShowSource={onShowSource} />
        </section>
      ))}
    </>
  );
}

/** Rolling notes during the session, the summary after it. */
export function NotesPanel({ state, notesOn, onOpenSettings, onRetrySummary, canRetry, onShowSource }: Props) {
  const { summary, notes, status, segments, session } = state;
  const starts = useMemo(() => segmentStarts(segments), [segments]);
  const story = session?.profile === "ttrpg-session";
  return (
    <aside className={`notes ${story ? "story" : ""}`} aria-label="Notes">
      <div className="pane-head">
        <h2>{summary ? "Summary" : "Session notes"}</h2>
        {!summary && notes && <span className="badge">Update {notes.version}</span>}
      </div>
      <div className="notes-body">
        {summary ? (
          <>
            <p className="overview">{summary.overview}</p>
            <Sections sections={summary.sections} starts={starts} onShowSource={onShowSource} />
          </>
        ) : !notesOn ? (
          <p className="muted">
            Notes are off.{" "}
            <button className="link" onClick={onOpenSettings}>
              Add an Anthropic API key
            </button>{" "}
            to get notes during the session and a summary at the end.
          </p>
        ) : notes ? (
          <Sections sections={notes.sections} starts={starts} onShowSource={onShowSource} />
        ) : (
          <p className="muted">
            {status === "recording" || status === "paused"
              ? "Notes appear every few minutes while people talk."
              : status === "finalizing" || status === "done"
                ? "Writing the summary…"
                : "Notes and a summary appear here."}
          </p>
        )}
        {canRetry && (
          <button onClick={onRetrySummary} className="retry">
            Retry summary
          </button>
        )}
      </div>
    </aside>
  );
}
