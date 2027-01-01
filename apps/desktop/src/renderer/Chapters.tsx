import type { Chapter } from "@notetaker/protocol";
import { Items } from "./NotesPanel.js";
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
    <section className="chapters" aria-labelledby="chapters-h">
      <h2 id="chapters-h">Chapters</h2>
      {chapters.map((c) => (
        <article key={c.firstSeq} className="chapter" aria-label={c.title}>
          <span className="chapter-at">
            {onPlay ? (
              <button className="at" aria-label={`Play from ${formatOffset(c.startMs)}`} onClick={() => onPlay(c.startMs)}>
                {formatOffset(c.startMs)}
              </button>
            ) : (
              <time>{formatOffset(c.startMs)}</time>
            )}
          </span>
          <details>
            <summary>
              <strong>
                <span className="chapter-title">{c.title}</span> <span className="count">{formatDuration(Math.max(0, c.endMs - c.startMs))}</span>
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
            {c.details.length === 0 ? <p className="muted small">Nothing more was noted here.</p> : <Items items={c.details} starts={starts} onShowSource={onShowSource} />}
          </details>
        </article>
      ))}
    </section>
  );
}
