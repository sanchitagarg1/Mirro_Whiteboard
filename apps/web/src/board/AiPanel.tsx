import {
  type AiBatch,
  type AiJobInfo,
  FINAL_AI_JOB_STATES,
  getObject,
  getObjects,
  type Summary,
  summaryToMarkdown,
} from '@mirro/shared';
import { useEffect, useState, useSyncExternalStore } from 'react';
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
  | { kind: 'summary'; objectIds?: string[] };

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
  onClose,
}: {
  jobs: AiJobs;
  session: BoardSession;
  canvas: CanvasHandle | null;
  canEdit: boolean;
  error: string | null;
  onStart: (request: AiRequest) => void;
  onShow: (job: AiJobInfo) => void;
  /** Shows one object (a summary's source). */
  onShowObject: (id: string) => void;
  onUndo: (job: AiJobInfo, action: 'undo' | 'redo') => void;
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
              {(['cluster', 'diagram', 'summary'] as const).map((kind) => (
                <button
                  key={kind}
                  type="button"
                  className="button compact"
                  aria-pressed={tab === kind}
                  data-testid={`ai-tab-${kind}`}
                  onClick={() => setTab(kind)}
                >
                  {{ cluster: 'Cluster', diagram: 'Diagram', summary: 'Summary' }[kind]}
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
}: {
  session: BoardSession;
  onShowObject: (id: string) => void;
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
}: {
  jobs: AiJobs;
  userId: string;
  canEdit: boolean;
  onShow: (job: AiJobInfo) => void;
  onUndo: (job: AiJobInfo) => void;
  onOpenPanel: () => void;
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
        {job.state === 'done' ? (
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
