import {
  type AiBatch,
  type AiJobInfo,
  FINAL_AI_JOB_STATES,
  getObject,
  getObjects,
  type Summary,
  summaryToMarkdown,
  VOICE_LIMITS,
  type VoiceResult,
} from '@mirro/shared';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useStore } from 'zustand';
import type { CanvasHandle } from '../canvas/BoardCanvas';
import { selectedStickyIds } from '../editor/Toolbar';
import { JOB_KIND_LABELS, JOB_KIND_NOUNS, PROGRESS_STATES, providerLabel, STATE_LABELS } from '../lib/ai';
import { copyText } from '../lib/clipboard';
import { friendlyError } from '../lib/errors';
import type { AiJobs } from './ai-jobs';
import type { BoardSession } from './board-session';

/** How often the open panel asks whether the worker is running (and which provider it uses). */
const WORKER_CHECK_MS = 15_000;

/** What the panel asks for; the page adds the part of the board in view, where a diagram or summary lands. */
export type AiRequest =
  | { kind: 'cluster'; stickyIds: string[] }
  | { kind: 'diagram'; prompt: string }
  | { kind: 'summary'; objectIds?: string[] }
  | { kind: 'critique'; objectIds?: string[] }
  | { kind: 'voice'; audio: Blob };

type Tab = AiRequest['kind'];

/**
 * The AI panel (section 6): cluster stickies, draw a diagram from a description, summarise the board; follow every
 * job on the board live (whoever started it), Cancel a
 * running one, Retry one that failed. Not modal: people keep working while the AI thinks. Viewers and commenters
 * see the jobs but cannot start, cancel or retry them.
 */
export function AiPanel({
  jobs,
  session,
  canvas,
  canEdit,
  error,
  onStart,
  onShow,
  onShowObject,
  onUndo,
  onShowFindings,
  onResolveFindings,
  onAddIdeas,
  onClose,
}: {
  jobs: AiJobs;
  session: BoardSession;
  canvas: CanvasHandle | null;
  canEdit: boolean;
  error: string | null;
  onStart: (request: AiRequest) => Promise<void> | void;
  onShow: (job: AiJobInfo) => void;
  /** Shows one object (a summary's source). */
  onShowObject: (id: string) => void;
  onUndo: (job: AiJobInfo, action: 'undo' | 'redo') => void;
  /** A critique's findings: open them in the comments, or resolve them all. */
  onShowFindings: (job: AiJobInfo) => void;
  onResolveFindings: (job: AiJobInfo) => void;
  /** Voice to stickies: the person who recorded adds the ideas they kept. */
  onAddIdeas: (job: AiJobInfo, ideas: string[]) => void;
  onClose: () => void;
}) {
  const { jobs: list, worker, error: loadError, batches } = useSyncExternalStore(jobs.subscribe, jobs.getSnapshot);
  const [actionError, setActionError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('cluster');

  useEffect(() => {
    void jobs.refresh();
    const timer = setInterval(() => void jobs.refresh(), WORKER_CHECK_MS);
    return () => clearInterval(timer);
  }, [jobs]);

  const act = (action: () => Promise<void>) => {
    setActionError(null);
    action().catch((caught: unknown) => setActionError(friendlyError(caught)));
  };
  const provider = providerLabel(worker?.provider ?? null);
  const problem = error ?? actionError ?? loadError;

  return (
    <aside className="side-panel ai-panel" aria-labelledby="ai-heading" data-testid="ai-panel">
      <div className="dialog-head">
        <h2 id="ai-heading">AI facilitator</h2>
        <button type="button" className="button subtle" aria-label="Close the AI panel" onClick={onClose}>
          ✕
        </button>
      </div>

      {worker && !worker.online && (
        <p className="ai-worker-warning" role="status" data-testid="ai-worker-offline">
          The AI worker is not running, so requests wait in the queue. <code>npm run dev</code> and{' '}
          <code>npm start</code> start it.
        </p>
      )}
      {provider && (
        <p className="ai-provider" data-testid="ai-provider" data-provider={worker?.provider}>
          <span className={`badge${worker?.provider === 'demo' ? ' badge-demo' : ''}`}>{provider}</span>
          {worker?.provider === 'demo' && (
            <span className="muted">
              {' '}
              A simple built-in grouping answers, so every AI feature can be tried without a key. With a Gemini or Groq
              key in <code>.env</code>, a real model answers.
            </span>
          )}
        </p>
      )}

      {canEdit ? (
        canvas && (
          <>
            <fieldset className="ai-tabs">
              <legend className="visually-hidden">What the AI should do</legend>
              {(['cluster', 'diagram', 'summary', 'critique', 'voice'] as const).map((kind) => (
                <button
                  key={kind}
                  type="button"
                  className="button compact"
                  aria-pressed={tab === kind}
                  data-testid={`ai-tab-${kind}`}
                  onClick={() => setTab(kind)}
                >
                  {
                    {
                      cluster: 'Cluster',
                      diagram: 'Diagram',
                      summary: 'Summary',
                      critique: 'Critique',
                      voice: 'Voice',
                    }[kind]
                  }
                </button>
              ))}
            </fieldset>
            {tab === 'cluster' && (
              <ClusterAction
                session={session}
                canvas={canvas}
                onCluster={(stickyIds) => onStart({ kind: 'cluster', stickyIds })}
              />
            )}
            {tab === 'diagram' && <DiagramAction onDiagram={(prompt) => onStart({ kind: 'diagram', prompt })} />}
            {tab === 'voice' && <VoiceAction onRecorded={(audio) => onStart({ kind: 'voice', audio })} />}
            {tab === 'critique' && (
              <CritiqueAction
                session={session}
                canvas={canvas}
                onCritique={(objectIds) => onStart({ kind: 'critique', objectIds })}
              />
            )}
            {tab === 'summary' && (
              <SummaryAction
                session={session}
                canvas={canvas}
                onSummary={(objectIds) => onStart({ kind: 'summary', objectIds })}
              />
            )}
          </>
        )
      ) : (
        <p className="muted">Only editors and owners can use the AI. You can follow what it does here.</p>
      )}

      {problem && (
        <p className="error" role="alert">
          {problem}
        </p>
      )}

      <h3>On this board</h3>
      {list.length === 0 ? (
        <p className="muted">No AI requests yet.</p>
      ) : (
        <ul className="ai-jobs" aria-label="AI requests">
          {list.map((job) => (
            <JobItem
              key={job.id}
              job={job}
              batch={batches[job.id]}
              canEdit={canEdit}
              onCancel={() => act(() => jobs.cancel(job.id))}
              onRetry={() => act(() => jobs.retry(job.id))}
              onShow={() => onShow(job)}
              onUndo={(action) => onUndo(job, action)}
              session={session}
              onShowObject={onShowObject}
              onShowFindings={() => onShowFindings(job)}
              onResolveFindings={() => onResolveFindings(job)}
              mine={jobs.wasStartedHere(job.id)}
              ideasAdded={jobs.addedIdeas(job.id)}
              onAddIdeas={(ideas) => onAddIdeas(job, ideas)}
            />
          ))}
        </ul>
      )}
    </aside>
  );
}

/** Cluster the selected stickies, or every sticky when fewer than two are selected. */
function ClusterAction({
  session,
  canvas,
  onCluster,
}: {
  session: BoardSession;
  canvas: CanvasHandle;
  onCluster: (stickyIds: string[]) => void;
}) {
  const selected = useStore(canvas.ui, (state) => selectedStickyIds(session, state.selection).length);
  // Re-reads the stickies whenever the number of objects on the board changes.
  useSyncExternalStore(canvas.view.subscribeObjectCount, canvas.view.getObjectCount);
  const all = getObjects(session.doc).filter((object) => object.type === 'sticky');
  const useSelection = selected >= 2;
  const count = useSelection ? selected : all.length;

  return (
    <section className="ai-action" aria-label="Cluster stickies">
      <p className="muted">Groups sticky notes into themes and moves them into labelled frames, next to the board.</p>
      <button
        type="button"
        className="button primary"
        disabled={count < 2}
        data-testid="ai-cluster"
        onClick={() =>
          onCluster(
            useSelection ? selectedStickyIds(session, canvas.ui.getState().selection) : all.map((object) => object.id),
          )
        }
      >
        {useSelection ? `Cluster the ${count} selected stickies` : `Cluster all ${count} stickies`}
      </button>
      {count < 2 && <p className="muted">Add at least two sticky notes first.</p>}
      {!useSelection && count >= 2 && <p className="muted">Or select the ones to cluster first.</p>}
    </section>
  );
}

function JobItem({
  job,
  batch,
  canEdit,
  onCancel,
  onRetry,
  onShow,
  onUndo,
  session,
  onShowObject,
  onShowFindings,
  onResolveFindings,
  mine,
  ideasAdded,
  onAddIdeas,
}: {
  /** Started in this tab (a voice job's ideas are previewed only here). */
  mine: boolean;
  ideasAdded: number | undefined;
  onAddIdeas: (ideas: string[]) => void;
  session: BoardSession;
  onShowObject: (id: string) => void;
  onShowFindings: () => void;
  onResolveFindings: () => void;
  job: AiJobInfo;
  /** The applied result on the board (absent until it arrives, or for a job that never applied anything). */
  batch: AiBatch | undefined;
  canEdit: boolean;
  onCancel: () => void;
  onRetry: () => void;
  onShow: () => void;
  onUndo: (action: 'undo' | 'redo') => void;
}) {
  const undone = batch?.status === 'undone';
  const final = FINAL_AI_JOB_STATES.includes(job.state);
  const step = PROGRESS_STATES.indexOf(job.state);
  const provider = providerLabel(job.provider);
  return (
    <li
      className="ai-job"
      data-testid="ai-job"
      data-job-id={job.id}
      data-state={job.state}
      data-provider={job.provider ?? ''}
      data-batch={batch?.status ?? ''}
    >
      <div className="ai-job-head">
        <strong>{JOB_KIND_LABELS[job.kind]}</strong>
        <span className="muted">
          {job.requestedByName ?? 'Someone'} · {new Date(job.createdAt).toLocaleTimeString()}
        </span>
      </div>
      {!final && (
        <>
          <p className="ai-job-state" role="status">
            {STATE_LABELS[job.state]}…
          </p>
          <ol className="ai-steps" aria-hidden="true">
            {PROGRESS_STATES.map((state, index) => (
              <li key={state} className={`ai-step${index < step ? ' done' : index === step ? ' current' : ''}`} />
            ))}
          </ol>
        </>
      )}
      {job.state === 'done' && <p className="ai-job-outcome">{job.outcome}</p>}
      {job.kind === 'voice' && job.state === 'done' && mine && isVoiceResult(job.result) && (
        <VoicePreview result={job.result} added={ideasAdded} canEdit={canEdit} onAdd={onAddIdeas} />
      )}
      {job.kind === 'summary' && batch && !undone && isSummary(batch.result) && (
        <SummaryView summary={batch.result} session={session} onShowObject={onShowObject} />
      )}
      {undone && (
        <p className="muted" data-testid="ai-undone">
          Undone{batch?.undoneByName ? ` by ${batch.undoneByName}` : ''}.
        </p>
      )}
      {job.state === 'failed' && <p className="error">{job.error ?? 'The AI request failed.'}</p>}
      {job.state === 'cancelled' && <p className="muted">Cancelled.</p>}
      <div className="ai-job-foot">
        {provider && <span className={`badge${job.provider === 'demo' ? ' badge-demo' : ''}`}>{provider}</span>}
        <span className="spacer" />
        {job.state === 'done' && batch && !undone && (
          <button type="button" className="button compact" onClick={onShow}>
            Show
          </button>
        )}
        {job.kind === 'critique' && job.state === 'done' && job.outcome !== 'no problems found' && (
          <>
            <button type="button" className="button compact" onClick={onShowFindings}>
              Show findings
            </button>
            {canEdit && (
              <button type="button" className="button compact" onClick={onResolveFindings}>
                Resolve all
              </button>
            )}
          </>
        )}
        {canEdit && batch && (
          <button type="button" className="button compact" onClick={() => onUndo(undone ? 'redo' : 'undo')}>
            {undone ? 'Redo AI change' : 'Undo AI change'}
          </button>
        )}
        {canEdit && !final && job.state !== 'applying' && (
          <button type="button" className="button compact" onClick={onCancel}>
            Cancel
          </button>
        )}
        {canEdit && (job.state === 'failed' || job.state === 'cancelled') && (
          <button type="button" className="button compact" onClick={onRetry}>
            Retry
          </button>
        )}
      </div>
    </li>
  );
}

/**
 * A short note when an AI request finishes while you are on the board: anyone's finished clustering, and your own
 * failures. "Show" moves the view to the result; "Undo AI change" undoes it for everyone.
 */
export function AiToast({
  jobs,
  userId,
  canEdit,
  onShow,
  onUndo,
  onOpenPanel,
  onShowFindings,
}: {
  jobs: AiJobs;
  userId: string;
  canEdit: boolean;
  onShow: (job: AiJobInfo) => void;
  onUndo: (job: AiJobInfo) => void;
  onOpenPanel: () => void;
  /** A design review is done: open its findings (comment threads). */
  onShowFindings: () => void;
}) {
  const [job, setJob] = useState<AiJobInfo | null>(null);

  useEffect(
    () =>
      jobs.onFinished((finished) => {
        if (finished.state === 'done' || (finished.state === 'failed' && jobs.wasStartedHere(finished.id))) {
          setJob(finished);
        }
      }),
    [jobs],
  );
  useEffect(() => {
    if (!job) return;
    const timer = setTimeout(() => setJob(null), job.state === 'failed' ? 20_000 : 12_000);
    return () => clearTimeout(timer);
  }, [job]);

  if (!job) return null;
  const who = job.requestedBy === userId ? 'Your' : `${job.requestedByName ?? 'Someone'}'s`;
  const provider = providerLabel(job.provider);
  return (
    <div className="ai-toast" role="status" data-testid="ai-toast" data-state={job.state}>
      <p>
        {job.state === 'done' ? (
          <>
            <strong>
              {who} AI {JOB_KIND_NOUNS[job.kind]} is done:
            </strong>{' '}
            {job.outcome}.
          </>
        ) : (
          <>
            <strong>The AI {JOB_KIND_NOUNS[job.kind]} failed.</strong> {job.error}
          </>
        )}{' '}
        {provider && <span className={`badge${job.provider === 'demo' ? ' badge-demo' : ''}`}>{provider}</span>}
      </p>
      <div className="button-row">
        {job.state === 'done' && job.kind === 'critique' ? (
          // A review posts comments, not a board edit: nothing to show on the canvas or to undo.
          <button
            type="button"
            className="button compact"
            onClick={() => {
              onShowFindings();
              setJob(null);
            }}
          >
            Show findings
          </button>
        ) : job.state === 'done' ? (
          <>
            <button type="button" className="button compact" onClick={() => onShow(job)}>
              Show
            </button>
            {canEdit && (
              <button
                type="button"
                className="button compact"
                onClick={() => {
                  onUndo(job);
                  setJob(null);
                }}
              >
                Undo AI change
              </button>
            )}
          </>
        ) : (
          <button type="button" className="button compact" onClick={onOpenPanel}>
            Open the AI panel
          </button>
        )}
        <button type="button" className="button subtle compact" aria-label="Dismiss" onClick={() => setJob(null)}>
          ✕
        </button>
      </div>
    </div>
  );
}

/** A short message after an AI change was undone or redone here ("1 item kept because people edited it."). */
export function AiNotice({ text, onDone }: { text: string; onDone: () => void }) {
  useEffect(() => {
    const timer = setTimeout(onDone, 10_000);
    return () => clearTimeout(timer);
  }, [onDone]);
  return (
    <div className="ai-toast" role="status" data-testid="ai-notice">
      <p>{text}</p>
      <button type="button" className="button subtle compact" aria-label="Dismiss" onClick={onDone}>
        ✕
      </button>
    </div>
  );
}

/** Draw a diagram from a description (section 6 (b)). */
function DiagramAction({ onDiagram }: { onDiagram: (prompt: string) => void }) {
  const [prompt, setPrompt] = useState('');
  return (
    <form
      className="ai-action"
      aria-label="Draw a diagram"
      onSubmit={(event) => {
        event.preventDefault();
        if (prompt.trim().length >= 3) onDiagram(prompt.trim());
      }}
    >
      <label className="ai-field">
        Describe the diagram
        <textarea
          rows={3}
          maxLength={1000}
          value={prompt}
          placeholder="The architecture of a URL shortener"
          data-testid="ai-diagram-prompt"
          onChange={(event) => setPrompt(event.target.value)}
        />
      </label>
      <button type="submit" className="button primary" disabled={prompt.trim().length < 3} data-testid="ai-diagram">
        Draw diagram
      </button>
      <p className="muted">Boxes, groups and connectors, laid out in the free space nearest your view.</p>
    </form>
  );
}

/** Summarise the selected objects, or the whole board (section 6 (c)). */
function SummaryAction({
  session,
  canvas,
  onSummary,
}: {
  session: BoardSession;
  canvas: CanvasHandle;
  onSummary: (objectIds: string[] | undefined) => void;
}) {
  const selection = useStore(canvas.ui, (state) => state.selection);
  useSyncExternalStore(canvas.view.subscribeObjectCount, canvas.view.getObjectCount);
  const written = (ids: Iterable<string>) => [...ids].filter((id) => getObject(session.doc, id)?.text.trim());
  const selected = written(selection);
  const all = getObjects(session.doc).filter((object) => object.text.trim() !== '').length;
  return (
    <section className="ai-action" aria-label="Summarize">
      <p className="muted">
        Overview, themes, decisions, open questions and action items, each with its sources, as a frame you can edit.
      </p>
      <button
        type="button"
        className="button primary"
        disabled={selected.length === 0 && all === 0}
        data-testid="ai-summary"
        onClick={() => onSummary(selected.length > 0 ? selected : undefined)}
      >
        {selected.length > 0
          ? `Summarize the ${selected.length} selected ${selected.length === 1 ? 'object' : 'objects'}`
          : 'Summarize the board'}
      </button>
      {all === 0 && <p className="muted">Nothing is written on the board yet.</p>}
    </section>
  );
}

function isSummary(value: unknown): value is Summary {
  return !!value && typeof value === 'object' && 'overview' in value && 'actionItems' in value;
}

/**
 * A summary's content in the panel: every point with its sources. Clicking a source shows that object on the board
 * (section 6 (c)); "Copy as Markdown" copies it all, sources included.
 */
function SummaryView({
  summary,
  session,
  onShowObject,
}: {
  summary: Summary;
  session: BoardSession;
  onShowObject: (id: string) => void;
}) {
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null);
  const sections: Array<[string, Summary['themes']]> = [
    ['Themes', summary.themes],
    ['Decisions', summary.decisions],
    ['Open questions', summary.openQuestions],
  ];
  const sources = (ids: string[]) => (
    <span className="ai-sources">
      {ids.map((id) => {
        const text = getObject(session.doc, id)?.text.trim();
        return (
          <button
            key={id}
            type="button"
            className="ai-source"
            disabled={text === undefined}
            title={text === undefined ? 'Deleted since' : `Show: ${text}`}
            data-testid="ai-source"
            data-source-id={id}
            onClick={() => onShowObject(id)}
          >
            {text === undefined ? 'deleted' : text.length > 24 ? `${text.slice(0, 23)}…` : text || '(no text)'}
          </button>
        );
      })}
    </span>
  );
  return (
    <div className="ai-summary" data-testid="ai-summary-view">
      <p>{summary.overview}</p>
      {sections.map(([title, points]) =>
        points.length === 0 ? null : (
          <div key={title}>
            <h4>{title}</h4>
            <ul>
              {points.map((point) => (
                <li key={point.text}>
                  {point.text} {sources(point.sources)}
                </li>
              ))}
            </ul>
          </div>
        ),
      )}
      {summary.actionItems.length > 0 && (
        <div>
          <h4>Action items</h4>
          <ul>
            {summary.actionItems.map((item) => (
              <li key={item.text}>
                {item.text}{' '}
                <span className="muted">
                  ({item.owner}
                  {item.due ? `, due ${item.due}` : ''})
                </span>{' '}
                {sources(item.sources)}
              </li>
            ))}
          </ul>
        </div>
      )}
      <button
        type="button"
        className="button compact"
        data-testid="ai-copy-markdown"
        onClick={async () => setCopied((await copyText(summaryToMarkdown(summary))) ? 'yes' : 'failed')}
      >
        {copied === 'yes'
          ? 'Copied'
          : copied === 'failed'
            ? 'Copy failed: select the text instead'
            : 'Copy as Markdown'}
      </button>
    </div>
  );
}

/** Bonus 1: review the selected diagram (a selected frame stands for its contents), or the whole board. */
function CritiqueAction({
  session,
  canvas,
  onCritique,
}: {
  session: BoardSession;
  canvas: CanvasHandle;
  onCritique: (objectIds: string[] | undefined) => void;
}) {
  const selection = useStore(canvas.ui, (state) => state.selection);
  useSyncExternalStore(canvas.view.subscribeObjectCount, canvas.view.getObjectCount);
  const all = getObjects(session.doc);
  const chosen = new Set(selection);
  for (const object of all) if (object.parentId && chosen.has(object.parentId)) chosen.add(object.id);
  const shapes = (list: typeof all) =>
    list.filter((o) => o.type !== 'connector' && o.type !== 'frame' && o.text.trim());
  const selected = shapes(all.filter((o) => chosen.has(o.id))).length;
  const everything = shapes(all).length;
  const useSelection = selected >= 2;
  return (
    <section className="ai-action" aria-label="Review the design">
      <p className="muted">
        Reviews a diagram for single points of failure, scaling, consistency, security, caching, observability and cost.
        Each finding is posted as a comment on the shapes it concerns, with a fix you can apply.
      </p>
      <button
        type="button"
        className="button primary"
        disabled={(useSelection ? selected : everything) < 2}
        data-testid="ai-critique"
        onClick={() => onCritique(useSelection ? selection : undefined)}
      >
        {useSelection ? `Review the ${selected} selected shapes` : 'Review the whole board'}
      </button>
      {everything < 2 && <p className="muted">Draw or select a diagram first (at least two labelled shapes).</p>}
    </section>
  );
}

type Recording =
  | { kind: 'idle' }
  | { kind: 'asking' }
  | { kind: 'recording'; started: number }
  | { kind: 'sending' }
  | { kind: 'problem'; message: string };

/** The formats tried, best first; Chrome and Edge record WebM/Opus, Safari MP4. */
const RECORDING_TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];

/** Why the microphone could not be used, in words that say what to do (Bonus 2: "handle a denied microphone clearly"). */
function microphoneProblem(error: unknown): string {
  const name = (error as { name?: string } | null)?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Microphone access was blocked. Allow the microphone for this site (the icon at the left of the address bar), then try again.';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError')
    return 'No microphone was found. Connect one and try again.';
  if (name === 'NotReadableError') return 'The microphone is in use by another app. Close it and try again.';
  return 'The microphone could not be started. Try again.';
}

/**
 * Bonus 2: record in the browser (at most a minute), then the recording goes to the server to be transcribed and
 * split into ideas. Works only on a secure page (https or localhost); on a LAN address it explains that instead of
 * failing (CLAUDE.md: never crash outside a secure context).
 */
function VoiceAction({ onRecorded }: { onRecorded: (audio: Blob) => Promise<void> | void }) {
  const [state, setState] = useState<Recording>({ kind: 'idle' });
  const [, tick] = useState(0);
  const recorder = useRef<MediaRecorder | null>(null);
  const discard = useRef(false);

  useEffect(() => {
    if (state.kind !== 'recording') return;
    const timer = setInterval(() => {
      tick((n) => n + 1);
      if (Date.now() - state.started >= VOICE_LIMITS.seconds * 1000) recorder.current?.stop();
    }, 250);
    return () => clearInterval(timer);
  }, [state]);
  useEffect(
    () => () => {
      for (const track of recorder.current?.stream.getTracks() ?? []) track.stop();
    },
    [],
  );

  const start = async () => {
    if (typeof window !== 'undefined' && !window.isSecureContext) {
      setState({
        kind: 'problem',
        message:
          'The microphone only works on a secure page. Open the board through its https link (npm run share) or on http://localhost.',
      });
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setState({
        kind: 'problem',
        message: 'This browser cannot record audio. Try a current Chrome, Edge, Firefox or Safari.',
      });
      return;
    }
    setState({ kind: 'asking' });
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (error) {
      setState({ kind: 'problem', message: microphoneProblem(error) });
      return;
    }
    const type = RECORDING_TYPES.find((candidate) => MediaRecorder.isTypeSupported(candidate));
    const media = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
    const chunks: Blob[] = [];
    media.ondataavailable = (event) => event.data.size > 0 && chunks.push(event.data);
    media.onstop = async () => {
      for (const track of stream.getTracks()) track.stop();
      recorder.current = null;
      if (discard.current) {
        discard.current = false;
        setState({ kind: 'idle' });
        return;
      }
      const audio = new Blob(chunks, { type: (media.mimeType || type || 'audio/webm').split(';')[0] });
      if (audio.size === 0) {
        setState({ kind: 'problem', message: 'Nothing was recorded. Try again, and speak for a few seconds.' });
        return;
      }
      setState({ kind: 'sending' });
      try {
        await onRecorded(audio);
        setState({ kind: 'idle' });
      } catch (caught) {
        setState({ kind: 'problem', message: friendlyError(caught) });
      }
    };
    recorder.current = media;
    media.start(250);
    setState({ kind: 'recording', started: Date.now() });
  };

  const seconds = state.kind === 'recording' ? Math.floor((Date.now() - state.started) / 1000) : 0;
  const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  return (
    <section className="ai-action" aria-label="Voice to stickies">
      <p className="muted">
        Say your ideas aloud. They are transcribed, split into separate ideas, and you choose which to add as stickies.
      </p>
      {state.kind === 'recording' ? (
        <div className="voice-recording">
          <span className="recording-dot" aria-hidden="true" />
          <span role="timer" data-testid="voice-clock">
            {clock(seconds)} / {clock(VOICE_LIMITS.seconds)}
          </span>
          <button
            type="button"
            className="button primary compact"
            data-testid="voice-stop"
            onClick={() => recorder.current?.stop()}
          >
            Stop and transcribe
          </button>
          <button
            type="button"
            className="button compact"
            onClick={() => {
              discard.current = true;
              recorder.current?.stop();
            }}
          >
            Discard
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="button primary"
          data-testid="voice-record"
          disabled={state.kind === 'asking' || state.kind === 'sending'}
          onClick={() => void start()}
        >
          {state.kind === 'asking'
            ? 'Waiting for the microphone…'
            : state.kind === 'sending'
              ? 'Sending…'
              : 'Start recording'}
        </button>
      )}
      {state.kind === 'problem' && (
        <p className="error" role="alert" data-testid="voice-problem">
          {state.message}
        </p>
      )}
    </section>
  );
}

function isVoiceResult(value: unknown): value is VoiceResult {
  return !!value && typeof value === 'object' && Array.isArray((value as VoiceResult).ideas);
}

/** The ideas heard, to edit, untick and add as stickies (Bonus 2: "preview, then add"). */
function VoicePreview({
  result,
  added,
  canEdit,
  onAdd,
}: {
  result: VoiceResult;
  added: number | undefined;
  canEdit: boolean;
  onAdd: (ideas: string[]) => void;
}) {
  const [ideas, setIdeas] = useState(() => result.ideas.map((text) => ({ text, keep: true })));
  const kept = ideas.filter((idea) => idea.keep && idea.text.trim()).map((idea) => idea.text.trim());
  return (
    <div className="voice-preview" data-testid="voice-preview">
      <details>
        <summary>Transcript</summary>
        <p>{result.transcript || '(nothing heard)'}</p>
        {result.transcribedBy === 'demo' && (
          <p className="muted">Demo AI, no key set: this is a sample transcript, not your recording.</p>
        )}
      </details>
      {added !== undefined ? (
        <p className="notice">
          Added {added} {added === 1 ? 'sticky' : 'stickies'}.
        </p>
      ) : (
        <>
          <ul className="voice-ideas" aria-label="Ideas heard">
            {ideas.map((idea, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the list is fixed once heard; only its texts change
              <li key={index} className="voice-idea">
                <input
                  type="checkbox"
                  checked={idea.keep}
                  aria-label={`Add idea ${index + 1}`}
                  onChange={(event) =>
                    setIdeas((list) =>
                      list.map((item, i) => (i === index ? { ...item, keep: event.target.checked } : item)),
                    )
                  }
                />
                <input
                  type="text"
                  value={idea.text}
                  maxLength={200}
                  aria-label={`Idea ${index + 1}`}
                  data-testid="voice-idea"
                  onChange={(event) =>
                    setIdeas((list) =>
                      list.map((item, i) => (i === index ? { ...item, text: event.target.value } : item)),
                    )
                  }
                />
              </li>
            ))}
          </ul>
          {canEdit && (
            <button
              type="button"
              className="button primary compact"
              data-testid="voice-add"
              disabled={kept.length === 0}
              onClick={() => onAdd(kept)}
            >
              Add {kept.length} {kept.length === 1 ? 'sticky' : 'stickies'}
            </button>
          )}
        </>
      )}
    </div>
  );
}
