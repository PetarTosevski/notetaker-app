import type { Chapter } from "@notetaker/protocol";
import { Sections } from "./NotesPanel.js";
import type { Talker } from "./session-view.js";
import { formatDuration } from "./sessions.js";
import { formatOffset } from "./transcript-state.js";

interface Props {
  chapters: readonly Chapter[];
  starts: ReadonlyMap<string, number>;
  onShowSource: (segmentId: string) => void;
  /** The people who carry a chapter; nobody before the speakers are found. */
  talkers: (chapter: Chapter) => readonly Talker[];
  /** Plays the recording from a moment, when there is audio. */
  onPlay?: (ms: number) => void;
}

/** The session chapter by chapter: a line or two each, details on opening. */
export function Chapters({ chapters, starts, onShowSource, talkers, onPlay }: Props) {
  return (
    <section className="panel" aria-labelledby="chapters-h">
      <h2 id="chapters-h">Chapters</h2>
      {chapters.map((c) => (
        <details key={c.firstSeq} className="chapter">
          <summary>
            <time>{formatOffset(c.startMs)}</time>
            <strong>
              {c.title} <span className="count">{formatDuration(Math.max(0, c.endMs - c.startMs))}</span>
            </strong>
            <span className="brief">{c.brief}</span>
            <span className="chips">
              {talkers(c).map((t) => (
                <span key={t.speaker} className={`chip ${t.className}`}>
                  {t.label}
                </span>
              ))}
            </span>
          </summary>
          {onPlay && (
            <div className="buttons">
              <button onClick={() => onPlay(c.startMs)}>Play from here</button>
            </div>
          )}
          <Sections sections={[{ key: "details", title: "What happened", items: c.details }]} starts={starts} onShowSource={onShowSource} />
        </details>
      ))}
    </section>
  );
}
