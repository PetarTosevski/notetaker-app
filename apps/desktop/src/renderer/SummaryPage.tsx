import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { GapLine } from "./GapLine.js";
import { NO_STT_ENGINE, speakerNames, speakerOf } from "@notetaker/core";
import type { SettingsView, SpeakersStatus, SummaryStatus, TranscriptionStatus } from "@notetaker/protocol";
import { channelLabel, placeGaps, segmentStarts } from "./live-view.js";
import { Items, Sections } from "./NotesPanel.js";
import { StepMark } from "./icons.js";
import { lineAt } from "./playback.js";
import { usePlayer } from "./usePlayer.js";
import { SpeakerNames } from "./SpeakerNames.js";
import { SpeakersPanel } from "./SpeakersPanel.js";
import { Chapters } from "./Chapters.js";
import { SharePanel } from "./SharePanel.js";
import { SummaryPanel } from "./SummaryPanel.js";
import { RepairPanel } from "./RepairPanel.js";
import { besideSummary, chaptersOf, chapterTalkers, currentStep, sessionSteps, speakerLabel, talkers, transcribedBy, voiceClass, wordsChanged, type StepKey } from "./session-view.js";
import { TranscriptionPanel } from "./TranscriptionPanel.js";
import { errorCopy } from "./errors.js";
import { durationMs, formatDuration, statusLabel } from "./sessions.js";
import { formatOffset, type TranscriptState } from "./transcript-state.js";
import { markFound, searchTranscript, stepMatch } from "./transcript-search.js";

interface Props {
  state: TranscriptState;
  settings: SettingsView | undefined;
  canRetry: boolean;
  onRetrySummary: () => void;
  /** The recording was turned into a transcript, or its speakers were found. */
  onTranscribed: () => void;
}

const TABS = [
  { id: "summary", title: "Summary" },
  { id: "notes", title: "Notes" },
  { id: "transcript", title: "Transcript" },
  { id: "speakers", title: "Speakers" },
  { id: "share", title: "Share" },
] as const;
type Tab = (typeof TABS)[number]["id"];

/** The tab where a step is done. */
const STEP_TAB: Record<StepKey, Tab> = { transcript: "transcript", speakers: "speakers", names: "speakers", summary: "summary" };

/** What the session's steps are doing now, for the Steps panel. The panels
 *  that start them keep their own copy. */
function useStepStatuses(sessionId: string | undefined) {
  const [transcription, setTranscription] = useState<TranscriptionStatus>();
  const [speakers, setSpeakers] = useState<SpeakersStatus>();
  const [summary, setSummary] = useState<SummaryStatus>();
  useEffect(() => {
    setTranscription(undefined);
    setSpeakers(undefined);
    setSummary(undefined);
    if (sessionId === undefined) return;
    const offs = [
      window.notetaker.onTranscription((s) => s.sessionId === sessionId && setTranscription(s)),
      window.notetaker.onSpeakers((s) => s.sessionId === sessionId && setSpeakers(s)),
      window.notetaker.onSummary((s) => s.sessionId === sessionId && setSummary(s)),
    ];
    let current = true;
    void window.notetaker.transcription({ type: "transcription.status", sessionId }).then((r) => current && r.ok && setTranscription(r.status));
    void window.notetaker.speakers({ type: "speakers.status", sessionId }).then((r) => current && r.ok && setSpeakers(r.status));
    void window.notetaker.summary({ type: "summary.status", sessionId }).then((r) => current && r.ok && setSummary(r.status));
    return () => {
      current = false;
      for (const off of offs) off();
    };
  }, [sessionId]);
  return { transcription, speakers, summary };
}

const STEP_LABEL = { done: "done", running: "running", todo: "not done yet", waiting: "waiting" } as const;

const time = (ms: number | undefined) => (ms === undefined ? "–" : new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }));

/** A finished session: its summary, notes, transcript and speakers, each on
 *  its own tab, and the ways to share it. */
export function SummaryPage({ state, settings, canRetry, onRetrySummary, onTranscribed }: Props) {
  const { session, summary, notes, segments } = state;
  const starts = useMemo(() => segmentStarts(segments), [segments]);
  const speakers = state.speakers;
  const names = useMemo(() => (speakers ? speakerNames(speakers) : new Map<number, string>()), [speakers]);
  const voices = useMemo(() => segments.map((s) => speakers && speakerOf(s, speakers.turns)), [segments, speakers]);
  const [recordingMessage, setRecordingMessage] = useState<string>();
  const [exportMessage, setExportMessage] = useState<string>();
  const track = useMemo(() => ({ turns: speakers?.turns ?? [], names, chapters: summary?.chapters ?? [] }), [speakers, names, summary]);
  const player = usePlayer(session, track);
  const statuses = useStepStatuses(session?.id);
  const people = useMemo(() => talkers(segments, voices, names), [segments, voices, names]);
  const [chosenTab, setTab] = useState<Tab>();
  /** The speaker whose lines are shown alone. */
  const [only, setOnly] = useState<number>();
  /** Show the lines as they were heard, not as they were corrected. */
  const [asHeard, setAsHeard] = useState(false);
  const corrected = useMemo(() => new Map(state.repair?.lines.map((l) => [l.id, l.text])), [state.repair]);
  const rewordedCount = useMemo(() => segments.filter((s) => corrected.has(s.id) && wordsChanged(s.text, corrected.get(s.id)!)).length, [segments, corrected]);
  /** What is searched for in the transcript, and which of the lines found is shown. */
  const [query, setQuery] = useState("");
  const [match, setMatch] = useState(0);
  const searchBox = useRef<HTMLInputElement>(null);
  useEffect(() => {
    setTab(undefined);
    setOnly(undefined);
    setAsHeard(false);
    setQuery("");
  }, [session?.id]);
  // The transcript as it is shown now: one speaker or all, corrected or as heard.
  const shown = useMemo(
    () =>
      segments.flatMap((s, i) => {
        const speaker = voices[i];
        if (only !== undefined && speaker !== only) return [];
        return [{ id: s.id, text: asHeard ? s.text : (corrected.get(s.id) ?? s.text), speaker: speaker === undefined ? channelLabel(s.channel).label : speakerLabel(speaker, names) }];
      }),
    [segments, voices, only, asHeard, corrected, names],
  );
  const gaps = useMemo(() => placeGaps(segments, state.gaps), [segments, state.gaps]);
  const found = useMemo(() => searchTranscript(shown, query), [shown, query]);
  const foundAt = useMemo(() => new Map(found.map((f) => [f.id, f.ranges])), [found]);
  const searching = query.trim() !== "";
  const currentMatch = found[Math.min(match, found.length - 1)]?.id;
  // A new search starts at its first line.
  useEffect(() => setMatch(0), [found]);
  useEffect(() => {
    if (currentMatch !== undefined) document.getElementById(`line-${currentMatch}`)?.scrollIntoView({ block: "center" });
  }, [currentMatch]);
  // Ctrl+F searches the transcript, from any tab.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.code !== "KeyF" || !searchBox.current) return;
      e.preventDefault();
      setTab("transcript");
      const box = searchBox.current;
      // After the tab is shown: a hidden field can't take the focus.
      setTimeout(() => {
        box.focus();
        box.select();
      });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const playing = player.now && lineAt(segments, player.now.channel, player.now.ms);
  if (!session) return null;

  const points = summary?.sections.some((s) => s.items.length > 0) ? summary.sections : !summary && notes ? notes.sections : undefined;
  const tab: Tab = chosenTab ?? (summary ? "summary" : "transcript");
  const person = only === undefined ? undefined : people.find((p) => p.speaker === only);
  const showSpeaker = (speaker: number) => {
    setOnly(speaker);
    setTab("transcript");
  };

  /** A citation: show the line, and play it when there is audio. */
  const showSource = (segmentId: string) => {
    setTab("transcript");
    setOnly(undefined);
    const line = segments.find((l) => l.id === segmentId);
    if (line && player.available) player.playFrom(line.channel, line.startMs);
  };
  const status = statusLabel(session);
  const ms = durationMs(session);
  const story = session.profile === "ttrpg-session";
  const profileTitle = settings?.profiles.find((p) => p.id === session.profile)?.title ?? session.profile;
  const peopleFound = speakers ? new Set(speakers.turns.map((t) => t.speaker)).size : undefined;
  const steps = sessionSteps({
    lines: segments.length,
    people: peopleFound,
    named: names.size,
    hasSummary: summary !== undefined,
    keySet: settings?.claudeKeySet ?? false,
    ...statuses,
  });
  const doNow = currentStep(steps);
  const sharedWith = settings?.integrations.filter((a) => session.shareWith?.includes(a.id)).map((a) => a.title) ?? session.shareWith ?? [];
  const beside = summary && besideSummary(session.profile, summary.sections);
  const recordedOnly = session.sttEngine === NO_STT_ENGINE;

  async function exportAs(format: "markdown" | "json") {
    setExportMessage(undefined);
    const r = await window.notetaker.exportSession({ sessionId: session!.id, format });
    if (!r.ok) setExportMessage(errorCopy(r.code));
    else if (r.saved) setExportMessage(format === "markdown" ? "Markdown file saved." : "JSON file saved.");
  }

  async function showRecording() {
    setRecordingMessage(undefined);
    const r = await window.notetaker.recording({ type: "recording.reveal", sessionId: session!.id });
    if (!r.ok) setRecordingMessage(errorCopy(r.code));
  }

  /** Writing the summary, or why it can't be written yet. */
  const writing = canRetry ? (
    <div className="failed">
      <p>The summary couldn't be written. The transcript and notes are safe.</p>
      <button className="primary" onClick={onRetrySummary}>
        Retry summary
      </button>
    </div>
  ) : state.status === "finalizing" ? (
    <p className="muted">Writing the summary…</p>
  ) : recordedOnly ? (
    <p className="muted">Recorded only: no transcript or summary yet.</p>
  ) : segments.length > 0 ? (
    <SummaryPanel key={session.id} sessionId={session.id} written={summary} keySet={settings?.claudeKeySet ?? false} onDone={onTranscribed} />
  ) : (
    !summary && <p className="muted">This session has no summary.</p>
  );

  return (
    <div className={`session-page ${story ? "story" : ""}`}>
      <div className="session-scroll">
        <header className="session-head">
          <div className="session-head-in">
            <div className="title-row">
              <h1>{session.title || "Untitled session"}</h1>
              <span className={`badge ${story ? "gold" : ""}`}>{profileTitle}</span>
              <span className={`badge ${status.tone}`}>{status.label}</span>
            </div>
            <div className="meta">
              <span>{new Date(session.startedAt ?? session.createdAt).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" })}</span>
              {session.startedAt !== undefined && session.endedAt !== undefined && (
                <span>
                  {time(session.startedAt)} to {time(session.endedAt)}
                </span>
              )}
              {ms !== undefined && <span>{formatDuration(ms)}</span>}
              {peopleFound !== undefined && <span>{peopleFound === 1 ? "1 person" : `${peopleFound} people`}</span>}
              {session.languages.length > 0 && <span>Language: {session.languages.join(", ")}</span>}
              <span>{session.channels.map((c) => channelLabel(c).label).join(" + ")}</span>
            </div>
            {steps.some((step) => step.state !== "done") && (
              <ol className="steps" aria-label="Steps">
                {ms !== undefined && (
                  <li className="step done">
                    <StepMark state="done" />
                    <span>Recording</span>
                    <span className="note">{formatDuration(ms)}</span>
                  </li>
                )}
                {steps.map((step) => (
                  <li key={step.key} className={`step ${step.state}`} aria-current={step.key === doNow ? "step" : undefined} title={step.state === "waiting" ? step.note : undefined}>
                    <StepMark state={step.state === "done" ? "done" : step.key === doNow ? "current" : "later"} />
                    <button className="step-link" onClick={() => setTab(STEP_TAB[step.key])} aria-label={`${step.title}: ${STEP_LABEL[step.state]}`}>
                      {step.title}
                    </button>
                    {/* A step whose turn has not come only says why when asked. */}
                    {step.state !== "waiting" && <span className="note">{step.note}</span>}
                  </li>
                ))}
              </ol>
            )}
            <div className="doc-tabs" role="tablist" aria-label="Parts of the session">
              {TABS.map((t) => (
                <button key={t.id} role="tab" id={`tab-${t.id}`} aria-selected={tab === t.id} aria-controls={`pane-${t.id}`} onClick={() => setTab(t.id)}>
                  {t.title}
                  {t.id === "transcript" && segments.length > 0 && <span className="count">{segments.length}</span>}
                </button>
              ))}
            </div>
          </div>
        </header>

        <div role="tabpanel" id="pane-summary" aria-labelledby="tab-summary" hidden={tab !== "summary"} className="tab-pane">
          <div className="doc">
            {summary?.keynote !== undefined && <p className="keynote">{summary.keynote}</p>}
            {summary && people.length > 0 && (
              <ul className="chips" aria-label="Who talked">
                {people.map((p) => (
                  <li key={p.speaker}>
                    <button className={`chip ${p.className}`} onClick={() => showSpeaker(p.speaker)} title={`Show what ${p.label} said`}>
                      <span className="mark" aria-hidden="true" />
                      {p.label} <span className="count">{Math.round(p.share * 100)}%</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {summary && (
              <div className="overview">
                {summary.overview
                  .split(/\n{2,}/)
                  .filter((p) => p.trim() !== "")
                  .map((p, i) => (
                    <p key={i}>{p}</p>
                  ))}
              </div>
            )}
            {!summary && (
              <section className="panel stack" aria-labelledby="summary-h">
                <h2 id="summary-h">No summary yet</h2>
                {writing}
              </section>
            )}
            {summary?.chapters && summary.chapters.length > 0 && (
              <Chapters
                chapters={summary.chapters}
                starts={starts}
                onShowSource={showSource}
                talkers={(c) => chapterTalkers(c, segments, voices, names)}
                {...(player.available && { onPlay: (at: number) => player.playFrom(segments[0]?.channel ?? "mic", at) })}
              />
            )}
          </div>
          {summary && (
            <aside className="side">
              {beside && (
                <section className="panel beside" aria-labelledby="beside-h">
                  <h2 id="beside-h">{beside.title}</h2>
                  <Items items={beside.items} starts={starts} onShowSource={showSource} />
                </section>
              )}
              <section className="written" aria-label="Write the summary again">
                {writing}
              </section>
            </aside>
          )}
        </div>

        <div role="tabpanel" id="pane-notes" aria-labelledby="tab-notes" hidden={tab !== "notes"} className="tab-pane">
          {points ? (
            <div className="notes-columns">
              <Sections sections={points} starts={starts} onShowSource={showSource} />
            </div>
          ) : (
            <p className="muted">No notes yet. They are written with the summary.</p>
          )}
        </div>

        <div role="tabpanel" id="pane-transcript" aria-labelledby="tab-transcript" hidden={tab !== "transcript"} className="tab-pane">
          {segments.length === 0 ? (
            recordedOnly ? (
              <>
                <TranscriptionPanel key={session.id} sessionId={session.id} startedAt={session.startedAt ?? session.createdAt} onPlay={(at) => player.playFrom("mic", at)} onDone={onTranscribed} />
                <aside className="side">
                  <section className="panel stack" aria-labelledby="safe-h">
                    <h2 id="safe-h">Your recording is safe</h2>
                    <p className="muted small">It stays on this laptop. Transcribing never changes it, and you can do it again with other settings.</p>
                  </section>
                </aside>
              </>
            ) : (
              <p className="muted">Nothing was transcribed.</p>
            )
          ) : (
            <div className="transcript-col">
              <div className="transcript-head">
                <h2 id="transcript-h">{person ? person.label : "Transcript"}</h2>
                <span className="muted small">
                  {person ? `${person.lines} of ${segments.length} lines` : `${segments.length} ${segments.length === 1 ? "line" : "lines"}`}
                </span>
              </div>
              <div className="find-row" role="search">
                <input
                  ref={searchBox}
                  type="search"
                  value={query}
                  placeholder="Search the transcript"
                  aria-label="Search the transcript"
                  aria-keyshortcuts="Control+F"
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") setMatch((m) => stepMatch(m, found.length, e.shiftKey ? -1 : 1));
                    else if (e.key === "Escape") setQuery("");
                  }}
                />
                {searching && (
                  <>
                    <button aria-label="Previous line found" disabled={found.length < 2} onClick={() => setMatch((m) => stepMatch(m, found.length, -1))}>
                      Previous
                    </button>
                    <button aria-label="Next line found" disabled={found.length < 2} onClick={() => setMatch((m) => stepMatch(m, found.length, 1))}>
                      Next
                    </button>
                    <span role="status" className="muted small">
                      {found.length === 0
                        ? `No line${person ? ` of ${person.label}` : ""} has “${query.trim()}”.`
                        : `${Math.min(match, found.length - 1) + 1} of ${found.length} ${found.length === 1 ? "line" : "lines"}`}
                    </span>
                  </>
                )}
              </div>
              {person && (
                <div className="speaker-page">
                  <p>
                    Talked for {formatDuration(person.ms)}, {Math.round(person.share * 100)}% of the session's talk.
                  </p>
                  {summary?.chapters && (
                    <ul className="chips" aria-label={`Chapters ${person.label} talks in`}>
                      {chaptersOf(person.speaker, summary.chapters, segments, voices)
                        .slice(0, 6)
                        .map(({ chapter, ms: talk }) => (
                          <li key={chapter.firstSeq}>
                            <span className="chip">
                              {chapter.title} <span className="count">{formatDuration(talk)}</span>
                            </span>
                          </li>
                        ))}
                    </ul>
                  )}
                  <div className="buttons">
                    <button onClick={() => setOnly(undefined)}>Show everyone</button>
                  </div>
                </div>
              )}
              {!person && people.length > 1 && (
                <ul className="chips" aria-label="Show one speaker">
                  {people.map((p) => (
                    <li key={p.speaker}>
                      <button className={`chip ${p.className}`} onClick={() => showSpeaker(p.speaker)}>
                        <span className="mark" aria-hidden="true" />
                        {p.label}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <div className="tools">
                <RepairPanel key={`repair-${session.id}`} sessionId={session.id} keySet={settings?.claudeKeySet ?? false} onDone={onTranscribed} />
                {player.available && <TranscriptionPanel key={session.id} again sessionId={session.id} startedAt={session.startedAt ?? session.createdAt} onPlay={(at) => player.playFrom("mic", at)} onDone={onTranscribed} />}
              </div>
              {state.repair && (
                <p className="repair-note">
                  <label>
                    <input type="checkbox" checked={asHeard} onChange={(e) => setAsHeard(e.target.checked)} /> Show the text as it was heard
                  </label>
                  <span className="muted small">
                    Corrected by Claude: {rewordedCount} of {segments.length} lines have other words (marked), {corrected.size - rewordedCount} only got punctuation.
                  </span>
                </p>
              )}
              <div className="transcript-doc" aria-labelledby="transcript-h">
                {segments.map((s, i) => {
                  const speaker = voices[i];
                  if (only !== undefined && speaker !== only) return null;
                  const who = speaker === undefined ? channelLabel(s.channel) : { label: speakerLabel(speaker, names), className: voiceClass(speaker) };
                  // The name is shown when the speaker changes.
                  const same = speaker !== undefined && i > 0 && voices[i - 1] === speaker;
                  const fixed = corrected.get(s.id);
                  const reworded = fixed !== undefined && wordsChanged(s.text, fixed);
                  const text = asHeard ? s.text : (fixed ?? s.text);
                  const hits = foundAt.get(s.id);
                  return (
                    <Fragment key={s.id}>
                    {gaps.before.get(s.id)?.map((gap) => <GapLine key={`${gap.channel}-${gap.startMs}`} gap={gap} ended />)}
                    <p id={`line-${s.id}`} className={`line ${playing === s ? "playing" : ""} ${reworded ? "reworded" : ""} ${hits ? "found" : ""}`} aria-current={currentMatch === s.id ? "true" : undefined}>
                      {player.available ? (
                        <button className="at" aria-label={`Play from ${formatOffset(s.startMs)}`} onClick={() => player.playFrom(s.channel, s.startMs)}>
                          {formatOffset(s.startMs)}
                        </button>
                      ) : (
                        <time>{formatOffset(s.startMs)}</time>
                      )}
                      <span className={`who ${who.className}`}>{same ? "" : who.label}</span>
                      <span className="text" title={reworded ? (asHeard ? `Corrected: ${fixed}` : `Heard: ${s.text}`) : undefined}>
                        {hits && hits.length > 0 ? markFound(text, hits).map((piece, n) => (piece.found ? <mark key={n}>{piece.text}</mark> : piece.text)) : text}
                      </span>
                    </p>
                    </Fragment>
                  );
                })}
                {only === undefined && gaps.atEnd.map((gap) => <GapLine key={`${gap.channel}-${gap.startMs}`} gap={gap} ended />)}
              </div>
            </div>
          )}
        </div>

        <div role="tabpanel" id="pane-speakers" aria-labelledby="tab-speakers" hidden={tab !== "speakers"} className="tab-pane">
          {segments.length === 0 ? (
            <p className="muted">The speakers are told apart once there is a transcript.</p>
          ) : (
            <SpeakersPanel
              key={session.id}
              sessionId={session.id}
              speakers={speakers}
              onDone={onTranscribed}
              {...(speakers && {
                names: (regroup: React.ReactNode) => (
                  <SpeakerNames
                    sessionId={session.id}
                    speakers={speakers}
                    segments={segments}
                    keySet={settings?.claudeKeySet ?? false}
                    {...(player.available && { onPlay: player.playFrom })}
                    onChanged={onTranscribed}
                  >
                    {regroup}
                  </SpeakerNames>
                ),
              })}
            />
          )}
        </div>

        <div role="tabpanel" id="pane-share" aria-labelledby="tab-share" hidden={tab !== "share"} className="tab-pane">
          <div className="doc">
            <SharePanel
              key={session.id}
              sessionId={session.id}
              // Shared live: the other app already has it.
              sentLive={notes !== undefined ? sharedWith : []}
              targets={settings?.integrations.filter((i) => !i.connectable || i.connectedTo !== null) ?? []}
              hasTranscript={segments.length > 0}
              hasSummary={summary !== undefined}
              unnamed={speakers !== undefined && names.size === 0}
              version={[session.title, ...[...names].flat(), segments.length, segments[0]?.id, summary?.createdAt].join("|")}
            />
            <section className="copies" aria-labelledby="copies-h">
              <h2 id="copies-h">Save a copy</h2>
              <div className="copy">
                <div>
                  <strong>Markdown</strong>
                  <p className="muted small">Summary, notes and transcript, to read or paste.</p>
                </div>
                <button onClick={() => void exportAs("markdown")}>Save .md</button>
              </div>
              <div className="copy">
                <div>
                  <strong>JSON</strong>
                  <p className="muted small">Everything, with times and speakers, for other programs.</p>
                </div>
                <button onClick={() => void exportAs("json")}>Save .json</button>
              </div>
              {exportMessage && (
                <p role="status" className="muted small">
                  {exportMessage}
                </p>
              )}
              <div className="copy">
                <div>
                  <strong>Audio files</strong>
                  <p className="muted small">The original recording, in its own folder.</p>
                </div>
                <button onClick={() => void showRecording()}>Show in folder</button>
              </div>
              {recordingMessage && (
                <p role="status" className="muted small">
                  {recordingMessage}
                </p>
              )}
            </section>
          </div>
          <aside className="side">
            <section className="panel" aria-labelledby="about-h">
              <h2 id="about-h">About this session</h2>
              <dl className="facts-list">
                <dt>Started</dt>
                <dd>{time(session.startedAt)}</dd>
                <dt>Ended</dt>
                <dd>{time(session.endedAt)}</dd>
                <dt>Audio</dt>
                <dd>{session.channels.map((c) => channelLabel(c).label).join(" and ")}</dd>
                {ms !== undefined && (
                  <>
                    <dt>Length</dt>
                    <dd>{formatDuration(ms)}</dd>
                  </>
                )}
                {player.files > 0 && (
                  <>
                    <dt>Recording</dt>
                    <dd>{player.files === 1 ? "1 file" : `${player.files} files`}, on this laptop</dd>
                  </>
                )}
                <dt>Transcribed by</dt>
                <dd>{transcribedBy(session.sttEngine, session.sttModel)}</dd>
                {session.languages.length > 0 && (
                  <>
                    <dt>{session.languages.length === 1 ? "Language" : "Languages"}</dt>
                    <dd>{session.languages.join(", ")}</dd>
                  </>
                )}
                <dt>Speakers</dt>
                <dd>{peopleFound === undefined ? "Not found yet" : `${peopleFound}, ${names.size} named`}</dd>
                <dt>Summary by</dt>
                <dd>{summary ? (summary.model ?? "Claude") : "Not written"}</dd>
              </dl>
            </section>
          </aside>
        </div>
      </div>
      {player.bar}
    </div>
  );
}
