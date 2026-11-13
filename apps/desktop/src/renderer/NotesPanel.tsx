import type { NoteSection } from "@notetaker/protocol";
import type { TranscriptState } from "./transcript-state.js";

interface Props {
  state: TranscriptState;
  notesOn: boolean;
  onOpenSettings: () => void;
  onRetrySummary: () => void;
  canRetry: boolean;
}

/** Scrolls the transcript to the line an item came from. */
function showSource(segmentId: string | undefined) {
  if (!segmentId) return;
  const line = document.getElementById(`line-${segmentId}`);
  line?.scrollIntoView({ block: "center", behavior: "smooth" });
  line?.classList.add("flash");
  setTimeout(() => line?.classList.remove("flash"), 1200);
}

function Sections({ sections }: { sections: readonly NoteSection[] }) {
  const filled = sections.filter((s) => s.items.length > 0);
  if (filled.length === 0) return <p className="muted">Nothing noted yet.</p>;
  return (
    <>
      {filled.map((s) => (
        <section key={s.key}>
          <h3>{s.title}</h3>
          <ul>
            {s.items.map((item, i) => (
              <li key={i}>
                {item.sourceSegmentIds.length > 0 ? (
                  <button className="note-item" title="Show in transcript" onClick={() => showSource(item.sourceSegmentIds[0])}>
                    {item.text}
                  </button>
                ) : (
                  item.text
                )}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}

/** Rolling notes during the session, the summary after it. */
export function NotesPanel({ state, notesOn, onOpenSettings, onRetrySummary, canRetry }: Props) {
  const { summary, notes, status } = state;
  return (
    <aside className="notes" aria-label="Notes">
      {summary ? (
        <>
          <h2>Summary</h2>
          <p className="overview">{summary.overview}</p>
          <Sections sections={summary.sections} />
        </>
      ) : (
        <>
          <h2>Notes{notes ? <span className="muted"> · update {notes.version}</span> : null}</h2>
          {!notesOn ? (
            <p className="muted">
              Notes are off.{" "}
              <button className="link" onClick={onOpenSettings}>
                Add a Claude API key
              </button>{" "}
              to get notes during the session and a summary at the end.
            </p>
          ) : notes ? (
            <Sections sections={notes.sections} />
          ) : (
            <p className="muted">
              {status === "recording" || status === "paused"
                ? "Notes appear every few minutes while you talk."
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
        </>
      )}
    </aside>
  );
}
