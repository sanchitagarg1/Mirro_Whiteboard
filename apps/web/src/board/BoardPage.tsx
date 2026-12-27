import {
  type AiJobInfo,
  addIdeaStickies,
  applyTemplate,
  asOneUndoStep,
  COOKIE_SESSION_TOKEN,
  describeKept,
  getAiBatch,
  getObject,
  getObjects,
  type NotificationInfo,
  sessionStickies,
  type TemplateId,
  type ThreadInfo,
  unionBounds,
} from '@mirro/shared';
import { type FormEvent, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { BoardCanvas, type CanvasHandle } from '../canvas/BoardCanvas';
import { logOut } from '../lib/account';
import { ApiError, api, type Me } from '../lib/api';
import { friendlyError } from '../lib/errors';
import { navigate } from '../lib/router';
import { tabStorage } from '../lib/storage';
import { boardToken, forgetBoardToken, setBoardToken, urlToken } from '../lib/url-token';
import { updateBoard } from '../lib/workspaces';
import {
  CommentIcon,
  ExportIcon,
  GatherIcon,
  HistoryIcon,
  LogoMark,
  MoreIcon,
  SessionIcon,
  ShareIcon,
  SparklesIcon,
  TemplateIcon,
} from '../ui/icons';
import { ThemeToggle } from '../ui/ThemeToggle';
import { AgendaBar, PrivateNotes, StartSessionDialog, VoteChips } from './AgendaBar';
import { AiNotice, AiPanel, type AiRequest, AiToast } from './AiPanel';
import { mountAccessibleList } from './accessible-list';
import { AiJobs } from './ai-jobs';
import { BoardSession, type ConnectionState, type Participant } from './board-session';
import { CatchUpPanel, CatchUpToast, useCatchUp } from './CatchUp';
import { CommentPins, CommentsPanel, NotificationsBell, NotificationsPanel, NotificationToast } from './CommentsPanel';
import { CommentsStore } from './comments-store';
import { ExportDialog } from './ExportDialog';
import { GuidedSession } from './guided-session';
import { HistoryPanel } from './HistoryPanel';
import { JoinView } from './JoinView';
import { PresenceOverlay } from './PresenceUI';
import { PresenceFeatures } from './presence-features';
import { SharePanel } from './SharePanel';
import { Sidebar } from './Sidebar';
import { TemplatesDialog } from './TemplatesDialog';

/** `switchAccount`: signed in, but this account cannot see the board; offer to sign in as someone else. */
type Problem = { title: string; detail: string; switchAccount?: boolean };

/**
 * `/board/{id}`. The tab's own link token wins (section 3: tabs opened from links are separate people); without one
 * the board opens with the browser's sign-in, and someone signed out is sent to log in first.
 */
export function BoardPage({ boardId }: { boardId: string }) {
  const [tabToken, setTabToken] = useState(() => boardToken(boardId));
  /** A share link's token is not an identity: the person joins first (as themselves, or as a guest). */
  const joining = tabToken?.startsWith('msh_') === true;
  const [me, setMe] = useState<Me | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  /** Bumped to start a fresh connection and document (after the server ended ours because access changed). */
  const [generation, setGeneration] = useState(0);

  const loadMe = useCallback(async (): Promise<Me | null> => {
    try {
      const result = await api<Me>(`/api/boards/${boardId}/me`, { token: tabToken });
      tabStorage.set(meKey(boardId), JSON.stringify(result)); // for opening the board offline in this tab
      return result;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401 && tabToken) {
        forgetBoardToken(boardId);
        setProblem({
          title: 'This link no longer works',
          detail: 'Its token is invalid or has expired. Ask for a new link.',
        });
      } else if (error instanceof ApiError && error.status === 401 && urlToken.rejected) {
        setProblem({
          title: 'This link cannot be used',
          detail:
            'It carried a kind of token that is not allowed in links, so it was ignored. Sign in, or open a board link you were given.',
        });
      } else if (error instanceof ApiError && error.status === 401) {
        navigate(`/login?next=${encodeURIComponent(`/board/${boardId}`)}`);
      } else if (error instanceof ApiError && error.status === 404 && tabToken?.startsWith('mgu_')) {
        setProblem({
          title: 'You no longer have access to this board',
          detail: 'The link you joined with was revoked or has expired. Ask for a new link.',
        });
      } else if (error instanceof ApiError && error.status === 404) {
        setProblem({
          title: 'Board not found',
          detail: tabToken
            ? 'It may have been deleted (test boards are removed after 7 days).'
            : 'It does not exist, or the account you are signed in with does not have access. Ask one of its owners to add you, or sign in with another account.',
          switchAccount: !tabToken,
        });
      } else {
        // Offline (or the server is away): open with what this tab knew, from the copy on this device (section 5).
        const known = cachedMe(boardId);
        if (known) return known;
        setProblem({ title: 'Could not reach the server', detail: 'Check your connection and reload the page.' });
      }
      return null;
    }
  }, [boardId, tabToken]);

  useEffect(() => {
    if (joining) return;
    let cancelled = false;
    void loadMe().then((result) => !cancelled && result && setMe(result));
    return () => {
      cancelled = true;
    };
  }, [loadMe, joining]);

  const onJoined = useCallback(
    (guestToken: string | undefined) => {
      if (guestToken) setBoardToken(boardId, guestToken);
      else forgetBoardToken(boardId); // the account joined: its sign-in opens the board from now on
      setTabToken(guestToken ?? null);
    },
    [boardId],
  );
  const onInvalidLink = useCallback(() => {
    forgetBoardToken(boardId);
    setProblem({ title: 'This link no longer works', detail: 'It was revoked or has expired. Ask for a new link.' });
  }, [boardId]);

  /** The server changed our access (section 5): re-check, then carry on, reconnect fresh, or say it is gone. */
  const onAccessChange = useCallback(
    async (change: 'closed' | 'updated') => {
      const next = await loadMe().catch(() => null);
      if (!next) {
        setMe(null);
        setProblem({
          title: 'You no longer have access to this board',
          detail: 'One of its owners changed who can open it, or it was deleted.',
        });
        return;
      }
      setMe((previous) => {
        if (change === 'closed' || previous?.canEdit !== next.canEdit) setGeneration((n) => n + 1);
        return next;
      });
    },
    [loadMe],
  );

  if (problem)
    return (
      <Message
        title={problem.title}
        action={
          problem.switchAccount && (
            <button
              type="button"
              className="button primary"
              data-testid="switch-account"
              onClick={async () => {
                await logOut().catch(() => undefined); // signed out either way: the cookie may already be gone
                navigate(`/login?next=${encodeURIComponent(`/board/${boardId}`)}`);
              }}
            >
              Sign in with another account
            </button>
          )
        }
      >
        {problem.detail}
      </Message>
    );
  if (joining && tabToken) {
    return <JoinView boardId={boardId} token={tabToken} onJoined={onJoined} onInvalid={onInvalidLink} />;
  }
  if (!me) {
    return <Message title="Opening the board…">Checking your access.</Message>;
  }
  return (
    <BoardView
      key={generation}
      boardId={boardId}
      token={tabToken ?? COOKIE_SESSION_TOKEN}
      me={me}
      onMeChange={setMe}
      onAccessChange={onAccessChange}
    />
  );
}

function BoardView({
  boardId,
  token,
  me,
  onMeChange,
  onAccessChange,
}: {
  boardId: string;
  token: string;
  me: Me;
  onMeChange: (me: Me) => void;
  onAccessChange: (change: 'closed' | 'updated') => void;
}) {
  const [session, setSession] = useState<BoardSession | null>(null);
  const [sharing, setSharing] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [presence, setPresence] = useState<PresenceFeatures | null>(null);
  const [guided, setGuided] = useState<GuidedSession | null>(null);
  /** The session whose private notes this person hid (they open again for the next one). */
  const [notesHiddenFor, setNotesHiddenFor] = useState<string | null>(null);
  const [panel, setPanel] = useState<Panel | null>(null);
  const togglePanel = useCallback((next: Panel) => setPanel((open) => (open === next ? null : next)), []);
  const [comments, setComments] = useState<CommentsStore | null>(null);
  const [focusThreadId, setFocusThreadId] = useState<string | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiJobs, setAiJobs] = useState<AiJobs | null>(null);
  const [canvas, setCanvas] = useState<CanvasHandle | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const clearNotice = useCallback(() => setNotice(null), []);
  /** For API calls: the tab's own token (guests, eval links), or none so the sign-in cookie is used. */
  const apiToken = token === COOKIE_SESSION_TOKEN ? null : token;
  const listRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    const created = new BoardSession(boardId, token, me.user.id);
    created.history.identity = { id: me.user.id, name: me.user.name };
    setSession(created);
    return () => created.destroy();
  }, [boardId, token, me.user.id, me.user.name]);

  useEffect(() => {
    if (!session) return;
    const created = new AiJobs(session, apiToken);
    setAiJobs(created);
    return () => created.destroy();
  }, [session, apiToken]);

  useEffect(() => {
    if (!session || !canvas) return;
    const created = new PresenceFeatures(session, canvas.view);
    setPresence(created);
    return () => created.destroy();
  }, [session, canvas]);

  useEffect(() => {
    if (!session) return;
    const created = new CommentsStore(session, apiToken);
    setComments(created);
    return () => created.destroy();
  }, [session, apiToken]);

  useEffect(() => {
    if (!session) return;
    const created = new GuidedSession(session, apiToken, me.user.id);
    setGuided(created);
    return () => created.destroy();
  }, [session, apiToken, me.user.id]);
  const guidedState = useSyncExternalStore(
    guided?.subscribe ?? noSubscription,
    () => guided?.getSnapshot().session ?? null,
  );
  const notesOpen = !!guidedState && notesHiddenFor !== guidedState.id;

  const catchUp = useCatchUp(session, boardId, apiToken);
  const [catchUpSeen, setCatchUpSeen] = useState(false);
  const openCatchUp = useCallback(() => {
    setCatchUpSeen(true);
    setPanel('catch-up');
    void catchUp.refresh();
  }, [catchUp.refresh]);

  // The reveal and the vote: every tab watching moves to the notes, so everyone reads them together.
  useEffect(
    () =>
      guided?.onStep((state) => {
        if (!session || !canvas || (state.step !== 'group' && state.step !== 'vote')) return;
        const bounds = unionBounds(
          (state.step === 'group'
            ? state.frameIds
            : withFrames(session.doc, sessionStickies(session.doc, state))
          ).flatMap((id) => {
            const object = getObject(session.doc, id);
            return object
              ? [{ minX: object.x, minY: object.y, maxX: object.x + object.w, maxY: object.y + object.h }]
              : [];
          }),
        );
        if (bounds) canvas.view.showBounds(bounds, coveredByPanel());
      }),
    [guided, session, canvas],
  );

  /** Moves the view to an AI result: the frames it made, which land next to everything else on the board. */
  const showAiResult = useCallback(
    (job: AiJobInfo) => {
      if (!session || !canvas) return;
      const ids = getAiBatch(session.doc, job.id)?.created ?? [];
      const bounds = unionBounds(
        ids.flatMap((id) => {
          const object = getObject(session.doc, id);
          return object
            ? [{ minX: object.x, minY: object.y, maxX: object.x + object.w, maxY: object.y + object.h }]
            : [];
        }),
      );
      if (bounds) canvas.view.showBounds(bounds, coveredByPanel());
    },
    [session, canvas],
  );

  // Your own request finished: it joins your undo history (Ctrl+Z, section 6) and the view moves to its result.
  useEffect(
    () =>
      aiJobs?.onFinished((job) => {
        if (job.state !== 'done' || !aiJobs.wasStartedHere(job.id)) return;
        if (session && getAiBatch(session.doc, job.id)) session.history.addAiBatch(job.id);
        showAiResult(job);
      }),
    [aiJobs, session, showAiResult],
  );

  // After an AI change is undone or redone from here (button or Ctrl+Z): say what happened, and what was kept.
  useEffect(
    () =>
      session?.history.onAiStep(({ action, report }) => {
        const kept = describeKept(report);
        setNotice(`AI change ${action === 'undo' ? 'undone' : 'redone'} for everyone.${kept ? ` ${kept}` : ''}`);
      }),
    [session],
  );

  const undoAiChange = useCallback(
    (job: AiJobInfo, action: 'undo' | 'redo' = 'undo') => {
      if (!session) return;
      const report = action === 'undo' ? session.history.undoAi(job.id) : session.history.redoAi(job.id);
      if (!report)
        setNotice(action === 'undo' ? 'That AI change was already undone.' : 'That AI change is already applied.');
    },
    [session],
  );

  /** Starts an AI job; a diagram or summary lands near the part of the board in view (section 6). */
  const startAi = useCallback(
    (request: AiRequest) => {
      if (!aiJobs || !canvas) return;
      setPanel('ai');
      setAiError(null);
      const viewport = canvas.view.visibleWorld();
      if (request.kind === 'voice') {
        // The recorder shows a failure itself, next to where the person is recording.
        return aiJobs.startVoice(request.audio).then(() => undefined);
      }
      const job =
        request.kind === 'cluster'
          ? aiJobs.start({ kind: 'cluster', input: { stickyIds: request.stickyIds } })
          : request.kind === 'diagram'
            ? aiJobs.start({ kind: 'diagram', input: { prompt: request.prompt, viewport } })
            : aiJobs.start({
                kind: request.kind,
                input: { viewport, ...(request.objectIds ? { objectIds: request.objectIds } : {}) },
              } as Parameters<AiJobs['start']>[0]);
      job.catch((caught: unknown) => setAiError(friendlyError(caught)));
    },
    [aiJobs, canvas],
  );
  const clusterWithAi = useCallback((stickyIds: string[]) => startAi({ kind: 'cluster', stickyIds }), [startAi]);

  /** Shows one object (a summary's source, section 6 (c): "Clicking a source zooms to that object"). */
  const showObject = useCallback(
    (id: string) => {
      const object = session && getObject(session.doc, id);
      if (!object || !canvas) return;
      const bounds = { minX: object.x, minY: object.y, maxX: object.x + object.w, maxY: object.y + object.h };
      canvas.view.showBounds(bounds, coveredByPanel());
      canvas.ui.setState({ selection: [id] });
    },
    [session, canvas],
  );

  /** Shows what a thread is about: its object, or its spot on the board. */
  const showThread = useCallback(
    (thread: Pick<ThreadInfo, 'objectId' | 'x' | 'y'>) => {
      if (thread.objectId && session && getObject(session.doc, thread.objectId)) showObject(thread.objectId);
      else
        canvas?.view.showBounds({
          minX: thread.x - 200,
          minY: thread.y - 150,
          maxX: thread.x + 200,
          maxY: thread.y + 150,
        });
    },
    [session, canvas, showObject],
  );

  const openThread = useCallback(
    (threadId: string) => {
      setPanel('comments');
      setFocusThreadId(threadId);
      const thread = comments?.getSnapshot().threads.find((candidate) => candidate.id === threadId);
      if (thread) requestAnimationFrame(() => showThread(thread));
    },
    [comments, showThread],
  );

  /** A notification: its thread here, or the board it is on. */
  const openNotification = useCallback(
    (notification: NotificationInfo) => {
      if (notification.boardId === boardId) openThread(notification.threadId);
      else navigate(`/board/${notification.boardId}`);
    },
    [boardId, openThread],
  );

  /** Adds a template next to the view as one change of this person's (Ctrl+Z removes it), and shows it. */
  const addTemplate = useCallback(
    (id: TemplateId) => {
      if (!session || !canvas) return;
      const ids = asOneUndoStep(session.undo, () =>
        applyTemplate(session.doc, id, canvas.view.visibleWorld(), {
          origin: session.localOrigin,
          createdBy: me.user.id,
        }),
      );
      const added = ids.flatMap((objectId) => getObject(session.doc, objectId) ?? []);
      const bounds = unionBounds(added.map((o) => ({ minX: o.x, minY: o.y, maxX: o.x + o.w, maxY: o.y + o.h })));
      if (bounds) canvas.view.showBounds(bounds, coveredByPanel());
      setNotice('Template added. Ctrl+Z removes it.');
    },
    [session, canvas, me.user.id],
  );

  const snapshot = useSyncExternalStore(session?.subscribe ?? noSubscription, session?.getSnapshot ?? noSnapshot);
  // With changes the server refused (edit access lost while offline), the page waits for the person to download or
  // let go of them before it moves on; nothing made offline disappears silently.
  useEffect(
    () =>
      session?.onAccessChange((change) => {
        if (!session.getSnapshot().rejected) onAccessChange(change);
      }),
    [session, onAccessChange],
  );

  useEffect(() => {
    if (!session || !listRef.current) return;
    return mountAccessibleList(session.doc, listRef.current);
  }, [session]);

  const name = me.board?.name ?? `Board ${boardId.slice(0, 8)}`;
  const rename = async (next: string) => {
    await updateBoard(boardId, { name: next }).catch(() => undefined);
    if (me.board) onMeChange({ ...me, board: { ...me.board, name: next } });
  };

  /** What the side panel shows, if anything (one panel at a time; its button in the top bar shows it is open). */
  const sidePanel = (() => {
    switch (panel) {
      case 'ai':
        return session && aiJobs ? (
          <AiPanel
            jobs={aiJobs}
            session={session}
            canvas={canvas}
            canEdit={me.canEdit}
            error={aiError}
            onStart={startAi}
            onShow={showAiResult}
            onShowObject={showObject}
            onUndo={undoAiChange}
            onShowFindings={() => setPanel('comments')}
            onAddIdeas={(job, ideas) => {
              if (!canvas) return;
              // The person's own edit, as one step: Ctrl+Z removes all the stickies at once.
              const ids = asOneUndoStep(session.undo, () =>
                addIdeaStickies(session.doc, ideas, canvas.view.visibleWorld(), {
                  origin: session.localOrigin,
                  createdBy: me.user.id,
                }),
              );
              aiJobs.markIdeasAdded(job.id, ids.length);
              const added = ids.flatMap((id) => getObject(session.doc, id) ?? []);
              const bounds = unionBounds(
                added.map((o) => ({ minX: o.x, minY: o.y, maxX: o.x + o.w, maxY: o.y + o.h })),
              );
              if (bounds) canvas.view.showBounds(bounds, coveredByPanel());
              setNotice(`Added ${ids.length} ${ids.length === 1 ? 'sticky' : 'stickies'}. Ctrl+Z removes them.`);
            }}
            onResolveFindings={(job) => {
              comments
                ?.resolveAll(job.id)
                .then((n) => setNotice(`Resolved ${n} ${n === 1 ? 'finding' : 'findings'}.`))
                .catch((caught: unknown) => setAiError(friendlyError(caught)));
            }}
            onClose={() => setPanel(null)}
          />
        ) : null;
      case 'comments':
        return session && comments ? (
          <CommentsPanel
            store={comments}
            session={session}
            canvas={canvas}
            me={me.user}
            canComment={me.canComment}
            canModerate={me.canManage}
            canEdit={me.canEdit}
            focusThreadId={focusThreadId}
            onShowThread={showThread}
            onFixApplied={(batchId, label) => {
              // Applied from here: it is this person's latest action, so Ctrl+Z undoes it (section 6).
              session.history.addAiBatch(batchId);
              setNotice(`Added “${label}”. Undo it with Undo fix, Ctrl+Z or the AI panel.`);
            }}
            onUndoFix={(batchId) => {
              if (!session.history.undoAi(batchId)) setNotice('That fix was already undone.');
            }}
            onClose={() => setPanel(null)}
          />
        ) : null;
      case 'notifications':
        return comments ? (
          <NotificationsPanel
            store={comments}
            boardId={boardId}
            onOpen={openNotification}
            onClose={() => setPanel(null)}
          />
        ) : null;
      case 'catch-up':
        return (
          <CatchUpPanel
            info={catchUp.info}
            onShowObject={showObject}
            onShowArea={(item) =>
              canvas?.view.showBounds(
                { minX: item.x, minY: item.y, maxX: item.x + item.w, maxY: item.y + item.h },
                coveredByPanel(),
              )
            }
            onClose={() => setPanel(null)}
          />
        );
      case 'templates':
        return <TemplatesDialog onApply={addTemplate} onClose={() => setPanel(null)} />;
      case 'session':
        return guided ? (
          <StartSessionDialog onStart={(kind, votes) => guided.start(kind, votes)} onClose={() => setPanel(null)} />
        ) : null;
      case 'history':
        return (
          <HistoryPanel
            boardId={boardId}
            token={apiToken}
            canEdit={me.canEdit}
            onCatchUp={openCatchUp}
            onClose={() => setPanel(null)}
          />
        );
      default:
        return null;
    }
  })();

  /** A button in the floating panel dock: opens its side panel, closes it when it is the one open (step 47). */
  const panelButton = (
    id: Panel,
    label: string,
    icon: React.ReactNode,
    extra: { tooltip?: string; testId?: string; disabled?: boolean; ai?: boolean } = {},
  ) => (
    <button
      type="button"
      className={`dock-button${extra.ai ? ' ai-accent' : ''}`}
      aria-pressed={panel === id}
      onClick={() => togglePanel(id)}
      disabled={extra.disabled}
      data-testid={extra.testId}
      data-tooltip={extra.tooltip}
      data-tooltip-side={extra.tooltip ? 'left' : undefined}
    >
      {icon}
      <span className="dock-label">{label}</span>
    </button>
  );

  return (
    <div className="board-page">
      <header className="board-bar">
        <div className="bar-start">
          <a className="brand" href="/">
            <LogoMark />
            <span className="brand-name">Mirro</span>
          </a>
          <BoardTitle name={name} canRename={me.canEdit && token === COOKIE_SESSION_TOKEN} onRename={rename} />
          {session && <ConnectionBadge session={session} />}
          {!me.canEdit && <span className="badge">Read-only</span>}
        </div>
        <div className="bar-end">
          {session && <Participants session={session} presence={presence} />}
          {session && presence && <BringEveryone session={session} presence={presence} />}
          <span className="you" title="You">
            {/* Your own pill is ochre (step 46); others keep their presence colour, which matches their cursor. */}
            <Avatar name={me.user.name} color="var(--accent-warm)" />
            <span className="you-name">
              {me.user.name} <span className="muted you-role">· {me.role}</span>
            </span>
          </span>
          {comments && (
            <NotificationsBell
              store={comments}
              open={panel === 'notifications'}
              onToggle={() => togglePanel('notifications')}
            />
          )}
          <button
            type="button"
            className="icon-button bar-more-toggle"
            aria-expanded={moreOpen}
            aria-controls="bar-secondary"
            aria-label="More"
            onClick={() => setMoreOpen((open) => !open)}
          >
            <MoreIcon />
          </button>
          {/* On phones these fold behind "More"; elsewhere they sit in the bar like the rest. */}
          <div id="bar-secondary" className={`bar-secondary${moreOpen ? ' open' : ''}`}>
            <span className="bar-divider bar-actions-divider" aria-hidden="true" />
            <button
              type="button"
              className="button compact bar-button bar-action"
              onClick={() => setExporting(true)}
              disabled={!canvas}
              data-testid="export-button"
              data-tooltip="Export as PNG, SVG or PDF"
              data-tooltip-align="end"
            >
              <ExportIcon />
              <span className="bar-label wide-only">Export</span>
            </button>
            {me.canManage && !me.board?.isEval && (
              <button
                type="button"
                className="button primary compact bar-button bar-action"
                onClick={() => setSharing(true)}
                data-tooltip="Share links and members"
                data-tooltip-align="end"
              >
                <ShareIcon />
                <span className="bar-label wide-only">Share</span>
              </button>
            )}
          </div>
          <span className="bar-theme">
            <ThemeToggle />
          </span>
        </div>
      </header>
      {guided && session && canvas && (
        <AgendaBar
          store={guided}
          session={session}
          canEdit={me.canEdit}
          notesOpen={notesOpen}
          onToggleNotes={() => setNotesHiddenFor(notesOpen ? (guidedState?.id ?? null) : null)}
          revealViewport={() => canvas.view.visibleWorld()}
          onGroup={clusterWithAi}
          onSummary={(objectIds) => startAi({ kind: 'summary', objectIds })}
        />
      )}

      <div className="board-body">
        <main className="board-stage">
          <h1 className="visually-hidden">{name}</h1>
          {session && (
            <BoardCanvas
              session={session}
              canEdit={me.canEdit}
              userId={me.user.id}
              onReady={setCanvas}
              onCluster={me.canEdit ? clusterWithAi : undefined}
              onTemplates={me.canEdit ? () => setPanel('templates') : undefined}
            />
          )}
          <nav className={`panel-dock${sidePanel ? ' beside-panel' : ''}`} aria-label="Panels" data-testid="panel-dock">
            {panelButton('ai', 'AI', <SparklesIcon />, { tooltip: 'AI facilitator', testId: 'ai-button', ai: true })}
            {panelButton('comments', 'Comments', <CommentIcon />, { testId: 'comments-button' })}
            {me.canEdit &&
              panelButton('templates', 'Templates', <TemplateIcon />, {
                testId: 'templates-button',
                disabled: !canvas,
              })}
            {me.canEdit &&
              !guidedState &&
              panelButton('session', 'Session', <SessionIcon />, {
                tooltip: 'Guided session: retro, brainstorm or design review',
                testId: 'session-button',
                disabled: !guided,
              })}
            {panelButton('history', 'History', <HistoryIcon />, { tooltip: 'Version history' })}
          </nav>
          {presence && canvas && <PresenceOverlay features={presence} canvas={canvas} />}
          {guided && session && canvas && (
            <VoteChips store={guided} session={session} canvas={canvas} canVote={me.canEdit} />
          )}
          {guided && me.canEdit && notesOpen && guidedState?.step === 'write' && (
            <PrivateNotes store={guided} onClose={() => setNotesHiddenFor(guidedState.id)} />
          )}
          {session && comments && canvas && (
            <CommentPins store={comments} session={session} canvas={canvas} onOpen={openThread} />
          )}
          <div className="toast-stack">
            {comments && <NotificationToast store={comments} boardId={boardId} onOpen={openNotification} />}
            {aiJobs && (
              <AiToast
                jobs={aiJobs}
                userId={me.user.id}
                canEdit={me.canEdit}
                onShow={showAiResult}
                onUndo={undoAiChange}
                onOpenPanel={() => setPanel('ai')}
                onShowFindings={() => setPanel('comments')}
              />
            )}
            {notice && <AiNotice text={notice} onDone={clearNotice} />}
            {catchUp.info && !catchUpSeen && (
              <CatchUpToast info={catchUp.info} onOpen={openCatchUp} onDismiss={() => setCatchUpSeen(true)} />
            )}
          </div>
        </main>
        {sidePanel && <Sidebar>{sidePanel}</Sidebar>}
      </div>

      <ul ref={listRef} className="visually-hidden" aria-label="Objects on this board" data-testid="board-objects" />
      {sharing && <SharePanel boardId={boardId} onClose={() => setSharing(false)} />}
      {exporting && session && canvas && (
        <ExportDialog session={session} canvas={canvas} boardName={name} onClose={() => setExporting(false)} />
      )}
      {session && snapshot?.rejected && (
        <RefusedChanges
          kind={snapshot.rejected}
          count={snapshot.pending}
          onDownload={() => downloadUnsaved(boardId, session)}
          onDiscard={async () => {
            await session.discardDeviceCopy();
            onAccessChange('closed'); // re-check the role and start fresh from the server's board
          }}
        />
      )}
    </div>
  );
}

/** The board's name; editors rename it by clicking it. */
function BoardTitle({
  name,
  canRename,
  onRename,
}: {
  name: string;
  canRename: boolean;
  onRename: (name: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!canRename) return <span className="board-title">{name}</span>;
  if (!editing) {
    return (
      <button type="button" className="board-title as-text" title="Rename the board" onClick={() => setEditing(true)}>
        {name}
      </button>
    );
  }
  return (
    <form
      className="board-title-form"
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const next = String(new FormData(event.currentTarget).get('name') ?? '').trim();
        if (!next) return setError('Enter a name.');
        onRename(next);
        setEditing(false);
      }}
    >
      <RenameInput
        label="Board name"
        defaultValue={name}
        onCancel={() => setEditing(false)}
        onBlur={(input) => input.form?.requestSubmit()}
      />
      {error && <span className="error">{error}</span>}
    </form>
  );
}

/** A name field that takes focus when it appears (the user just asked to rename); Escape cancels. */
export function RenameInput({
  label,
  defaultValue,
  onCancel,
  onBlur,
}: {
  label: string;
  defaultValue: string;
  onCancel: () => void;
  onBlur?: (input: HTMLInputElement) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  return (
    <input
      ref={ref}
      name="name"
      aria-label={label}
      defaultValue={defaultValue}
      required
      maxLength={80}
      onKeyDown={(event) => event.key === 'Escape' && onCancel()}
      onBlur={(event) => onBlur?.(event.currentTarget)}
    />
  );
}

/** How much of the canvas the open AI panel hides: on the right (beside it), or at the bottom (phone sheet). */
/** How much of the canvas the side panel covers (only as a phone's bottom sheet), so what is shown stays in sight. */
function coveredByPanel(): { right?: number; bottom?: number } {
  const panel = document.querySelector('[data-testid="sidebar"]')?.getBoundingClientRect();
  const canvas = document.querySelector('[data-testid="canvas"]')?.getBoundingClientRect();
  if (!panel || !canvas) return {};
  const overlapX = Math.min(panel.right, canvas.right) - Math.max(panel.left, canvas.left);
  const overlapY = Math.min(panel.bottom, canvas.bottom) - Math.max(panel.top, canvas.top);
  if (overlapX <= 0 || overlapY <= 0) return {}; // docked beside the canvas
  const sheet = panel.left - canvas.left < canvas.width / 4;
  return sheet ? { bottom: canvas.bottom - panel.top + 16 } : { right: canvas.right - panel.left + 16 };
}

const meKey = (boardId: string) => `mirro.board-me.${boardId}`;

/** What this tab last knew about its access to the board, for opening it while offline. */
function cachedMe(boardId: string): Me | null {
  try {
    const stored = tabStorage.get(meKey(boardId));
    return stored ? (JSON.parse(stored) as Me) : null;
  } catch {
    return null;
  }
}

const noSubscription = () => () => undefined;

/** The side panels; one is open at a time. */
type Panel = 'ai' | 'comments' | 'notifications' | 'catch-up' | 'templates' | 'session' | 'history';

/** These objects and the frames they are in (to show notes with their column titles). */
function withFrames(doc: BoardSession['doc'], ids: string[]): string[] {
  const parents = ids.flatMap((id) => getObject(doc, id)?.parentId ?? []);
  return [...new Set([...ids, ...parents])];
}
const noSnapshot = () => null;

/** The board as this device has it (including the refused changes), as a JSON file the person can keep. */
function downloadUnsaved(boardId: string, session: BoardSession): void {
  const content = JSON.stringify(
    {
      board: boardId,
      exportedAt: new Date().toISOString(),
      note: 'The board as it was on this device, including changes made offline that the server did not accept.',
      objects: getObjects(session.doc),
    },
    null,
    2,
  );
  const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `mirro-board-${boardId}-unsaved.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function RefusedChanges({
  kind,
  count,
  onDownload,
  onDiscard,
}: {
  kind: 'read-only' | 'no-access';
  count: number;
  onDownload: () => void;
  onDiscard: () => void;
}) {
  const changes = `${count} change${count === 1 ? '' : 's'}`;
  return (
    <div className="refused-banner" role="alert">
      <p>
        <strong>
          {kind === 'read-only' ? 'You can no longer edit this board.' : 'You no longer have access to this board.'}
        </strong>{' '}
        The {changes} you made offline could not be saved. Download them to keep a copy.
      </p>
      <div className="button-row">
        <button type="button" className="button primary" onClick={onDownload}>
          Download my changes
        </button>
        <button type="button" className="button" onClick={onDiscard}>
          {kind === 'read-only' ? 'Discard them and continue' : 'Discard them'}
        </button>
      </div>
    </div>
  );
}

const STATE_LABEL: Record<ConnectionState, string> = {
  connecting: 'Connecting…',
  live: 'Live',
  reconnecting: 'Reconnecting…',
  offline: 'Offline',
  synced: 'Synced',
  refused: 'Access refused',
};

function ConnectionBadge({ session }: { session: BoardSession }) {
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  return (
    <span
      className={`pill pill-${snapshot.state}`}
      role="status"
      data-testid="connection"
      data-state={snapshot.state}
      data-unsynced={snapshot.unsynced}
      data-pending={snapshot.pending}
    >
      {snapshot.state === 'offline' && snapshot.pending > 0
        ? `Offline · ${snapshot.pending} change${snapshot.pending === 1 ? '' : 's'} saved on this device`
        : STATE_LABEL[snapshot.state]}
    </span>
  );
}

/** Who else is here. Each avatar follows that person (section 6, extra). */
function Participants({ session, presence }: { session: BoardSession; presence: PresenceFeatures | null }) {
  const people: Participant[] = useSyncExternalStore(session.subscribeParticipants, session.getParticipants);
  const following = useSyncExternalStore(
    presence?.subscribe ?? noSubscription,
    () => presence?.getSnapshot().following?.clientId ?? null,
  );
  if (people.length === 0) return <span className="muted here-now">Only you here</span>;
  return (
    <ul className="here-now" aria-label="Also here" data-testid="participants">
      {people.map(({ clientId, user }) => (
        <li key={clientId}>
          <button
            type="button"
            className="avatar-button"
            aria-pressed={following === clientId}
            aria-label={following === clientId ? `Stop following ${user.name}` : `Follow ${user.name}`}
            title={following === clientId ? `Stop following ${user.name}` : `Follow ${user.name}`}
            disabled={!presence}
            onClick={() => presence?.follow(following === clientId ? null : clientId)}
          >
            <Avatar name={user.name} color={user.color} />
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Everyone else here follows this person's view until they move (section 6, extra). Shown when others are here. */
function BringEveryone({ session, presence }: { session: BoardSession; presence: PresenceFeatures }) {
  const people: Participant[] = useSyncExternalStore(session.subscribeParticipants, session.getParticipants);
  if (people.length === 0) return null;
  return (
    <button
      type="button"
      className="button compact bar-button"
      onClick={() => presence.bringEveryone()}
      data-testid="bring-everyone"
      data-tooltip="Everyone else here follows this view until they move"
    >
      <GatherIcon />
      <span className="bar-label wide-only">Bring everyone</span>
    </button>
  );
}

export function Avatar({ name, color }: { name: string; color: string }) {
  const initials = name
    .split(/\s+/)
    .map((part) => part[0] ?? '')
    .join('')
    .slice(0, 2)
    .toUpperCase();
  return (
    <span className="avatar" style={{ background: color }} title={name} data-name={name}>
      {initials}
    </span>
  );
}

function Message({ title, children, action }: { title: string; children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <main className="shell">
      <h1>{title}</h1>
      <p>{children}</p>
      {action && <p>{action}</p>}
      <p>
        <a href="/">Back to the start page</a>
      </p>
    </main>
  );
}
