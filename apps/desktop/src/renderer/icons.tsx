/** Small drawings from the design canvas. All are decoration: the text beside
 *  them, or the button's own label, says what they mean. */

/** A step's mark: a tick when done, a dot for the one to do now, a ring otherwise. */
export function StepMark({ state }: { state: "done" | "current" | "later" }) {
  return (
    <svg className="step-mark" width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
      {state === "done" ? (
        <>
          <circle cx="10" cy="10" r="9" fill="var(--accent)" />
          <path d="M6 10.4l2.7 2.7 5.3-5.8" fill="none" stroke="var(--on-accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </>
      ) : state === "current" ? (
        <>
          <circle cx="10" cy="10" r="8" fill="none" stroke="var(--accent)" strokeWidth="2.5" />
          <circle cx="10" cy="10" r="3.5" fill="var(--accent)" />
        </>
      ) : (
        <circle cx="10" cy="10" r="8" fill="none" stroke="var(--line-strong)" strokeWidth="2" />
      )}
    </svg>
  );
}

/** Grey lines where content is still being read. */
export function Skeleton({ lines = 3 }: { lines?: number }) {
  return (
    <div className="skeleton" aria-hidden>
      {Array.from({ length: lines }, (_, i) => (
        <span key={i} />
      ))}
    </div>
  );
}

export function PlayIcon({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={(size * 10) / 9} viewBox="0 0 18 20" aria-hidden="true">
      <path d="M3 2 16 10 3 18Z" fill="currentColor" />
    </svg>
  );
}

export function PauseIcon() {
  return (
    <svg width="18" height="20" viewBox="0 0 18 20" aria-hidden="true">
      <path d="M3 2h4v16H3zM11 2h4v16h-4z" fill="currentColor" />
    </svg>
  );
}
