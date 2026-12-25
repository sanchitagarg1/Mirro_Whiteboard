import { type AiJobInfo, FINAL_AI_JOB_STATES, getObjects } from '@mirro/shared';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useStore } from 'zustand';
import type { CanvasHandle } from '../canvas/BoardCanvas';
import { selectedStickyIds } from '../editor/Toolbar';
import { JOB_KIND_LABELS, PROGRESS_STATES, providerLabel, STATE_LABELS } from '../lib/ai';
import { friendlyError } from '../lib/errors';
import type { AiJobs } from './ai-jobs';
import type { BoardSession } from './board-session';

/** How often the open panel asks whether the worker is running (and which provider it uses). */
const WORKER_CHECK_MS = 15_000;

/**
 * The AI panel (section 6): start a clustering, follow every job on the board live (whoever started it), Cancel a
 * running one, Retry one that failed. Not modal: people keep working while the AI thinks. Viewers and commenters
 * see the jobs but cannot start, cancel or retry them.
 */
export function AiPanel({
  jobs,
  session,
  canvas,
  canEdit,
  error,
  onCluster,
  onShow,
  onClose,
}: {
  jobs: AiJobs;
  session: BoardSession;
  canvas: CanvasHandle | null;
  canEdit: boolean;
  error: string | null;
  onCluster: (stickyIds: string[]) => void;
  onShow: (job: AiJobInfo) => void;
  onClose: () => void;
}) {
  const { jobs: list, worker, error: loadError } = useSyncExternalStore(jobs.subscribe, jobs.getSnapshot);
  const [actionError, setActionError] = useState<string | null>(null);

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
        canvas && <ClusterAction session={session} canvas={canvas} onCluster={onCluster} />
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
              canEdit={canEdit}
              onCancel={() => act(() => jobs.cancel(job.id))}
              onRetry={() => act(() => jobs.retry(job.id))}
              onShow={() => onShow(job)}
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
  canEdit,
  onCancel,
  onRetry,
  onShow,
}: {
  job: AiJobInfo;
  canEdit: boolean;
  onCancel: () => void;
  onRetry: () => void;
  onShow: () => void;
}) {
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
      {job.state === 'failed' && <p className="error">{job.error ?? 'The AI request failed.'}</p>}
      {job.state === 'cancelled' && <p className="muted">Cancelled.</p>}
      <div className="ai-job-foot">
        {provider && <span className={`badge${job.provider === 'demo' ? ' badge-demo' : ''}`}>{provider}</span>}
        <span className="spacer" />
        {job.state === 'done' && (
          <button type="button" className="button compact" onClick={onShow}>
            Show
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
 * failures. "Show" moves the view to the result. (Step 27 adds "Undo AI change" here.)
 */
export function AiToast({
  jobs,
  userId,
  onShow,
  onOpenPanel,
}: {
  jobs: AiJobs;
  userId: string;
  onShow: (job: AiJobInfo) => void;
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
            <strong>{who} AI clustering is done:</strong> {job.outcome}.
          </>
        ) : (
          <>
            <strong>The AI clustering failed.</strong> {job.error}
          </>
        )}{' '}
        {provider && <span className={`badge${job.provider === 'demo' ? ' badge-demo' : ''}`}>{provider}</span>}
      </p>
      <div className="button-row">
        {job.state === 'done' ? (
          <button type="button" className="button compact" onClick={() => onShow(job)}>
            Show
          </button>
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
