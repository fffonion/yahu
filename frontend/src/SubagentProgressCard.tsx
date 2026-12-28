import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Bot, CheckCircle2, CheckSquare, ChevronRight, Circle, LoaderCircle, Square, Target, XCircle } from 'lucide-react';
import { ChatTranscript, type ChatMessage } from './ChatTranscript';
import { t, tf } from './i18n';
import {
  buildSubagentTree,
  createSubagentSnapshotGuard,
  formatSubagentCompletionAge,
  formatSubagentDurationCompact,
  formatSubagentElapsed,
  formatSubagentFinalMessages,
  goalElapsedMinutes,
  isSubagentDetailNearBottom,
  latestSubagentRows,
  latestSubagentWindowStart,
  mergeSubagentMessages,
  normalizeSubagentMessages,
  normalizeSubagentSnapshot,
  parseSubagentFinalStructuredContent,
  previewSubagent,
  requestSubagentInterrupt,
  revealSubagentTranscriptScrollTop,
  shouldLoadHistoricalSubagentWindow,
  subagentDetailMessages,
  subagentElapsedSeconds,
  subagentMessagesUrl,
  subagentSnapshotUrl,
  subagentWebSocketUrl,
  type PersistentGoal,
  type PersistentGoalStatus,
  type SubagentProgress,
  type SubagentProgressSnapshot,
  type SubagentStatus,
  type SubagentTodo,
  type SubagentTreeNode,
} from './subagentProgress';
import { readCachedSubagentSnapshot, sameSubagentSnapshot, writeCachedSubagentSnapshot } from './subagentSnapshotCache';

type SubagentDetailCache = Record<string, { messages: ChatMessage[]; loadedMessageCount: number }>;
const EMPTY_CHAT_MESSAGES: ChatMessage[] = [];

type SubagentProgressTone = 'latest' | 'cursor';

type SubagentProgressCardProps = {
  sessionId: string;
  beforeTime: number | null | undefined;
  showReasoning: boolean;
  showToolCalls: boolean;
  compact: boolean;
  showGoal?: boolean;
  showTaskList?: boolean;
  standalone?: boolean;
  tone?: SubagentProgressTone;
  collapseToken?: number;
  onSnapshotChange?: (snapshot: SubagentProgressSnapshot | null) => void;
  focusSessionId?: string;
};

export function SubagentProgressCard({ sessionId, beforeTime, showReasoning, showToolCalls, compact, showGoal = true, showTaskList = true, standalone = false, tone = 'latest', collapseToken, onSnapshotChange, focusSessionId }: SubagentProgressCardProps) {
  const [snapshot, setSnapshot] = useState<SubagentProgressSnapshot | null>(null);
  const [projectionPending, setProjectionPending] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [openNodeIds, setOpenNodeIds] = useState<Set<string>>(() => new Set());
  const [detailCache, setDetailCache] = useState<SubagentDetailCache>({});
  const [nowSeconds, setNowSeconds] = useState(() => Date.now() / 1000);
  const useSessionCache = tone === 'latest' && beforeTime === undefined;
  const detailTreeRef = useRef<HTMLDivElement>(null);
  const followLatestDetailRef = useRef(true);

  const scrollToLatestDetail = useCallback((force: boolean) => {
    if (force) followLatestDetailRef.current = true;
    if (!followLatestDetailRef.current) return;
    window.requestAnimationFrame(() => {
      const tree = detailTreeRef.current;
      if (!tree || (!force && !followLatestDetailRef.current)) return;
      tree.scrollTop = tree.scrollHeight;
    });
  }, []);
  const startFollowingLatestDetail = useCallback(() => scrollToLatestDetail(true), [scrollToLatestDetail]);
  const followLatestDetail = useCallback(() => scrollToLatestDetail(false), [scrollToLatestDetail]);
  const setNodeOpen = useCallback((nodeSessionId: string, open: boolean) => {
    setOpenNodeIds((current) => {
      if (open) return new Set([nodeSessionId]);
      const next = new Set(current);
      next.delete(nodeSessionId);
      return next;
    });
    setDetailCache((current) => {
      if (!open) return {};
      const existing = current[nodeSessionId];
      return existing ? { [nodeSessionId]: existing } : {};
    });
    setSelectedNodeId((current) => open || current !== nodeSessionId ? (open ? nodeSessionId : current) : null);
  }, []);
  const cacheNodeMessages = useCallback((nodeSessionId: string, messageCount: number, items: ChatMessage[]) => {
    setDetailCache((current) => {
      const existing = current[nodeSessionId];
      const messages = mergeSubagentMessages(existing?.messages || [], items);
      if (existing && messages === existing.messages && existing.loadedMessageCount === messageCount) return current;
      return { ...current, [nodeSessionId]: { messages, loadedMessageCount: messageCount } };
    });
  }, []);

  const publishSnapshot = useCallback((next: SubagentProgressSnapshot) => {
    const cached = useSessionCache ? readCachedSubagentSnapshot(sessionId) : null;
    if (useSessionCache) writeCachedSubagentSnapshot(next);
    setSnapshot((current) => {
      const currentForSession = current?.sessionId === sessionId ? current : cached;
      return currentForSession && sameSubagentSnapshot(currentForSession, next) ? currentForSession : next;
    });
  }, [sessionId, useSessionCache]);

  useEffect(() => {
    setSnapshot(useSessionCache ? readCachedSubagentSnapshot(sessionId) : null);
    setProjectionPending(false);
    setExpanded(false);
    setSelectedNodeId(null);
    setOpenNodeIds(new Set());
    setDetailCache({});
    followLatestDetailRef.current = true;
  }, [sessionId, useSessionCache]);

  useEffect(() => {
    if (collapseToken === undefined) return;
    setExpanded(false);
    setSelectedNodeId(null);
    setOpenNodeIds(new Set());
    setDetailCache({});
    followLatestDetailRef.current = true;
  }, [collapseToken]);

  useEffect(() => {
    if (!sessionId || sessionId === '__webui_draft_session__') return;
    let stopped = false;
    const cached = useSessionCache ? readCachedSubagentSnapshot(sessionId) : null;
    const placeholder: SubagentProgressSnapshot = {
      sessionId,
      generatedAt: Date.now() / 1000,
      subagents: [],
    };
    if (beforeTime === null) {
      setProjectionPending(false);
      return;
    }
    if (typeof beforeTime === 'number') {
      const controller = new AbortController();
      const requestGuard = createSubagentSnapshotGuard();
      if (!cached) {
        setProjectionPending(true);
        setSnapshot((current) => current?.sessionId === sessionId ? current : placeholder);
      }
      fetch(subagentSnapshotUrl(sessionId, beforeTime, showTaskList), { signal: controller.signal })
        .then((response) => {
          if (!response.ok) throw new Error(`subagent snapshot failed (${response.status})`);
          return response.json();
        })
        .then((payload) => {
          if (!requestGuard.isActive(controller.signal)) return;
          const next = normalizeSubagentSnapshot(payload, sessionId);
          if (next) publishSnapshot(next);
          setProjectionPending(false);
        })
        .catch((error) => {
          if (!requestGuard.isActive(controller.signal)) return;
          setProjectionPending(false);
          setSnapshot((current) => {
            const currentForSession = current?.sessionId === sessionId ? current : cached;
            return currentForSession ? { ...currentForSession, error: String(error) } : { ...placeholder, error: String(error) };
          });
        });
      return () => { requestGuard.stop(); controller.abort(); };
    }
    let socket: WebSocket | null = null;
    let reconnectTimer = 0;
    let reconnectDelay = 750;
    if (!cached) {
      setProjectionPending(true);
      setSnapshot((current) => current?.sessionId === sessionId ? current : placeholder);
    }

    const connect = () => {
      if (stopped) return;
      socket = new WebSocket(subagentWebSocketUrl(window.location, sessionId, showTaskList));
      socket.onopen = () => { reconnectDelay = 750; };
      socket.onmessage = (event) => {
        if (stopped) return;
        try {
          const next = normalizeSubagentSnapshot(JSON.parse(String(event.data)), sessionId);
          if (next) {
            publishSnapshot(next);
            setProjectionPending(false);
          }
        } catch {
          // Ignore malformed frames and keep the last valid projection.
        }
      };
      socket.onclose = () => {
        if (stopped) return;
        reconnectTimer = window.setTimeout(connect, reconnectDelay);
        reconnectDelay = Math.min(8_000, reconnectDelay * 2);
      };
    };

    connect();
    return () => {
      stopped = true;
      window.clearTimeout(reconnectTimer);
      socket?.close();
    };
  }, [beforeTime, publishSnapshot, sessionId, showTaskList]);

  const cachedSnapshot = useSessionCache ? readCachedSubagentSnapshot(sessionId) : null;
  const visibleSnapshot = snapshot?.sessionId === sessionId ? snapshot : cachedSnapshot;
  useEffect(() => {
    onSnapshotChange?.(visibleSnapshot?.sessionId === sessionId ? visibleSnapshot : null);
  }, [onSnapshotChange, sessionId, visibleSnapshot]);
  const runningCount = visibleSnapshot?.subagents.filter((item) => item.status === 'running').length || 0;
  const running = runningCount > 0;
  const liveGoal = visibleSnapshot?.goal?.status === 'active';
  useEffect(() => {
    if (!running && !liveGoal) return;
    setNowSeconds(Date.now() / 1000);
    const timer = window.setInterval(() => setNowSeconds(Date.now() / 1000), 1_000);
    return () => window.clearInterval(timer);
  }, [liveGoal, running]);

  const openedFocusRef = useRef('');
  const tree = useMemo(() => buildSubagentTree(visibleSnapshot?.subagents || [], sessionId), [visibleSnapshot?.subagents, sessionId]);
  useEffect(() => {
    if (!focusSessionId || openedFocusRef.current === focusSessionId) return;
    if (!visibleSnapshot?.subagents.some((item) => item.sessionId === focusSessionId)) return;
    openedFocusRef.current = focusSessionId;
    setExpanded(true);
    setNodeOpen(focusSessionId, true);
  }, [focusSessionId, setNodeOpen, visibleSnapshot?.subagents]);
  const displayTree = useMemo(() => latestSubagentRows(tree), [tree]);
  const selectedNode = useMemo(() => findSubagentTreeNode(displayTree, selectedNodeId), [displayTree, selectedNodeId]);
  const visibleTree = selectedNode ? [selectedNode] : displayTree;
  const sessionTodos = visibleSnapshot?.goal?.todos ?? visibleSnapshot?.todos ?? [];
  if (!visibleSnapshot || visibleSnapshot.sessionId !== sessionId || (!visibleSnapshot.goal && !visibleSnapshot.subagents.length && !visibleSnapshot.error && !sessionTodos.length)) return null;

  const goal = visibleSnapshot.goal;
  const preview = previewSubagent(visibleSnapshot.subagents);
  const finished = visibleSnapshot.subagents.filter((item) => item.status !== 'running').length;
  const total = visibleSnapshot.subagents.length;
  const completion = total ? Math.round((finished / total) * 100) : 0;
  const statusCard = (visibleSnapshot.subagents.length > 0 || visibleSnapshot.error) && <section className={`subagent-progress-card subagent-card-${tone} ${expanded ? 'expanded' : 'collapsed'}${preview?.status === 'completed' ? ' completed-preview' : ''}`} aria-label={t('subagents.title')}>
    <button type="button" className="subagent-progress-panel-toggle subagent-progress-header" aria-expanded={expanded} onClick={() => {
      if (selectedNodeId) {
        setSelectedNodeId(null);
        setOpenNodeIds(new Set());
        setDetailCache({});
        return;
      }
      setExpanded((value) => {
        const next = !value;
        if (!next) {
          setOpenNodeIds(new Set());
          setDetailCache({});
        }
        return next;
      });
    }}>
      {preview ? <SubagentProgressPreview node={preview} runningCount={runningCount} nowSeconds={nowSeconds} /> : <>
        <span className="subagent-progress-mark"><Bot aria-hidden="true" /></span>
        <span className="subagent-progress-heading"><strong>{t('subagents.title')}</strong><small>{t('subagents.refreshing')}</small></span>
      </>}
      <span className="subagent-progress-count" aria-hidden={projectionPending || total === 0}>{!projectionPending && total > 0 ? `${finished}/${total}` : ''}</span>
      <ChevronRight className={`subagent-progress-panel-chevron${preview?.status === 'completed' ? ' is-hidden' : ''}`} aria-hidden="true" />
    </button>
    {expanded && <div className="subagent-progress-panel-body">
      <div className="subagent-progress-track" aria-hidden="true"><span style={{ width: `${completion}%` }} /></div>
      {visibleSnapshot?.error && <p className="subagent-progress-error">{t('subagents.unavailable')}</p>}
      <div className="subagent-progress-tree" ref={detailTreeRef} onScroll={(event) => { followLatestDetailRef.current = isSubagentDetailNearBottom(event.currentTarget); }}>{visibleTree.map((node) => <SubagentProgressNode key={node.sessionId} node={node} openNodeIds={openNodeIds} onOpenChange={setNodeOpen} detailCache={detailCache} onMessagesLoaded={cacheNodeMessages} nowSeconds={nowSeconds} depth={0} showReasoning={showReasoning} showToolCalls={showToolCalls} compact={compact} onDetailOpen={(runningNode) => { if (runningNode) startFollowingLatestDetail(); }} onDetailContentChange={followLatestDetail} />)}</div>
    </div>}
  </section>;
  if (standalone) return statusCard;
  return <div className="subagent-progress-stack">
    {showGoal && goal && <SubagentGoalPanel goal={goal} nowSeconds={nowSeconds} collapseToken={collapseToken} />}
    {showGoal && sessionTodos.length > 0 && <SubagentPlanPanel todos={sessionTodos} collapseToken={collapseToken} />}
    {statusCard}
  </div>;
}

export function SubagentProgressStack({ sessionId, beforeTime, showReasoning, showToolCalls, compact, collapseToken, focusSessionId, showGoal = true, showTaskList = true }: { sessionId: string; beforeTime: number | null | undefined; showReasoning: boolean; showToolCalls: boolean; compact: boolean; collapseToken: number; focusSessionId?: string; showGoal?: boolean; showTaskList?: boolean }) {
  const [latestSnapshot, setLatestSnapshot] = useState<SubagentProgressSnapshot | null>(null);
  const [latestReady, setLatestReady] = useState(false);
  const [nowSeconds, setNowSeconds] = useState(() => Date.now() / 1000);
  const handleLatestSnapshot = useCallback((next: SubagentProgressSnapshot | null) => {
    setLatestSnapshot(next);
    if (next) setLatestReady(true);
  }, []);
  useEffect(() => {
    setLatestSnapshot(null);
    setLatestReady(false);
  }, [sessionId]);
  const latestWindowStart = latestSnapshot ? latestSubagentWindowStart(latestSnapshot.subagents) : undefined;
  const showCursorBar = latestReady && shouldLoadHistoricalSubagentWindow(beforeTime, latestWindowStart);
  const goal = latestSnapshot?.goal;
  const sessionTodos = goal?.todos ?? latestSnapshot?.todos ?? [];
  const latestRunning = latestSnapshot?.subagents.some((item) => item.status === 'running') || false;
  const liveGoal = goal?.status === 'active';
  useEffect(() => {
    if (!latestRunning && !liveGoal) return;
    setNowSeconds(Date.now() / 1000);
    const timer = window.setInterval(() => setNowSeconds(Date.now() / 1000), 1_000);
    return () => window.clearInterval(timer);
  }, [latestRunning, liveGoal]);
  return <div className="subagent-progress-stack">
    {showGoal && goal && <SubagentGoalPanel goal={goal} nowSeconds={nowSeconds} collapseToken={collapseToken} />}
    {showTaskList && sessionTodos.length > 0 && <SubagentPlanPanel todos={sessionTodos} collapseToken={collapseToken} />}
    {showCursorBar && <SubagentProgressCard sessionId={sessionId} beforeTime={beforeTime} showReasoning={showReasoning} showToolCalls={showToolCalls} compact={compact} showGoal={false} showTaskList={showTaskList} standalone tone="cursor" collapseToken={collapseToken} />}
    <SubagentProgressCard sessionId={sessionId} beforeTime={undefined} showReasoning={showReasoning} showToolCalls={showToolCalls} compact={compact} showGoal={false} showTaskList={showTaskList} standalone tone="latest" collapseToken={collapseToken} onSnapshotChange={handleLatestSnapshot} focusSessionId={focusSessionId} />
  </div>;
}

export function findSubagentTreeNode(nodes: SubagentTreeNode[], sessionId: string | null): SubagentTreeNode | null {
  if (!sessionId) return null;
  for (const node of nodes) {
    if (node.sessionId === sessionId) return node;
    const child = findSubagentTreeNode(node.children, sessionId);
    if (child) return child;
  }
  return null;
}

export function SubagentGoalPanel({ goal, nowSeconds, collapseToken }: { goal: PersistentGoal; nowSeconds: number; collapseToken?: number }) {
  const [goalExpanded, setGoalExpanded] = useState(false);
  useEffect(() => setGoalExpanded(false), [collapseToken, goal.createdAt, goal.text]);
  const goalElapsed = goalElapsedMinutes(goal, nowSeconds);
  const goalElapsedLabel = goalElapsed === undefined
    ? ''
    : goalElapsed >= 60
      ? tf('goals.elapsedHoursMinutes', Math.floor(goalElapsed / 60), goalElapsed % 60)
      : tf('goals.elapsedMinutes', goalElapsed);
  const subgoalCount = goal.subgoals.length;
  const goalMetadata = [
    persistentGoalStatusLabel(goal.status),
    subgoalCount ? tf(subgoalCount === 1 ? 'goals.subgoalCountOne' : 'goals.subgoalCount', subgoalCount) : '',
    goalElapsedLabel,
    tf('goals.turnProgress', goal.turnsUsed, goal.maxTurns),
  ].filter(Boolean).join(' · ');
  return <details className="subagent-goal-panel" open={goalExpanded} data-status={goal.status}>
    <summary className="subagent-goal-summary" aria-label={t('goals.title')} onClick={(event) => { event.preventDefault(); setGoalExpanded((open) => !open); }}>
      <span className="subagent-status-icon subagent-goal-icon">{goal.status === 'done' ? <CheckCircle2 aria-hidden="true" /> : <Target aria-hidden="true" />}</span>
      <span className="subagent-goal-copy">
        <span className="subagent-goal-preview">{goal.text}</span>
        <small className="subagent-goal-meta">{goalMetadata}</small>
      </span>
      <ChevronRight className="subagent-goal-chevron" aria-hidden="true" />
    </summary>
    <div className="subagent-goal-body">
      {goal.subgoals.length > 0 && <ul className="subagent-goal-subgoals">{goal.subgoals.map((item, index) => <li className="subagent-list-item" key={index}>{item}</li>)}</ul>}
      <GoalMilestones goal={goal} />
    </div>
    <footer className="subagent-goal-footer">{goalMetadata}</footer>
  </details>;
}

/**
 * The session Todo list, shown as its own sheet even when the Goal owns
 * its data. Reuses Goal chrome without mixing their content or toggles.
 */
export function SubagentPlanPanel({ todos, collapseToken }: { todos: SubagentTodo[]; collapseToken?: number }) {
  // Folded like the goal panel: the summary shows the plan progress and one
  // click reveals the rows. A new collapse token folds it again.
  const [planExpanded, setPlanExpanded] = useState(false);
  useEffect(() => setPlanExpanded(false), [collapseToken]);
  const completed = todos.filter((item) => item.status === 'completed').length;
  return <details className="subagent-goal-panel subagent-plan-panel" open={planExpanded} data-status="active">
    <summary className="subagent-goal-summary" aria-label={t('subagents.plan')} onClick={(event) => { event.preventDefault(); setPlanExpanded((open) => !open); }}>
      <span className="subagent-status-icon subagent-goal-icon"><CheckSquare aria-hidden="true" /></span>
      <span className="subagent-goal-copy">
        <span className="subagent-goal-preview">{t('subagents.plan')}</span>
        <small className="subagent-goal-meta">{tf('subagents.todoProgress', completed, todos.length)}</small>
      </span>
      <ChevronRight className="subagent-goal-chevron" aria-hidden="true" />
    </summary>
    <div className="subagent-goal-body">
      <SubagentTodoList todos={todos} className="subagent-goal-todos" />
    </div>
  </details>;
}

export function GoalMilestones({ goal }: { goal: PersistentGoal }) {
  const milestones = [...goal.milestones].sort((left, right) => (right.timestamp || 0) - (left.timestamp || 0) || right.turn - left.turn);
  if (goal.pausedReason && !milestones.some((item) => item.reason === goal.pausedReason)) {
    milestones.unshift({ turn: goal.turnsUsed, verdict: 'paused', reason: goal.pausedReason });
  }
  if (milestones.length === 0 && goal.lastReason) {
    milestones.push({ turn: goal.turnsUsed, verdict: goal.status, reason: goal.lastReason });
  }
  if (milestones.length === 0) return null;
  return <section className="subagent-goal-milestones">
    <header><span>{t('goals.milestones')}</span><small>{milestones.length}</small></header>
    <ol>{milestones.map((item, index) => {
      const date = item.timestamp ? new Date(item.timestamp * 1000) : null;
      return <li className="subagent-list-item" key={`${item.turn}:${item.timestamp || 0}:${index}`} data-verdict={item.verdict}>
        <div className="subagent-goal-milestone-meta">
          <span>{tf('goals.round', item.turn)}</span>
          {date && <time dateTime={date.toISOString()}>{date.toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</time>}
        </div>
        <p>{item.reason}</p>
      </li>;
    })}</ol>
  </section>;
}

function completedSubagentSubtitle(node: SubagentProgress, nowSeconds: number): string {
  if (node.status !== 'completed') return '';
  const parts = node.endedAt === undefined
    ? []
    : [tf('subagents.completedAgo', formatSubagentCompletionAge(Math.max(0, nowSeconds - node.endedAt)))];
  parts.push(formatSubagentDurationCompact(subagentElapsedSeconds(node, nowSeconds)));
  if (node.model) parts.push(node.model);
  return parts.join(' · ');
}

function SubagentProgressPreview({ node, runningCount, nowSeconds }: { node: SubagentProgress; runningCount: number; nowSeconds: number }) {
  const elapsed = formatSubagentElapsed(subagentElapsedSeconds(node, nowSeconds));
  const completed = node.status === 'completed';
  const previewStatus = runningCount > 1 ? tf('subagents.runningCount', runningCount) : statusLabel(node.status);
  const subtitle = completed
    ? completedSubagentSubtitle(node, nowSeconds)
    : `${previewStatus} · ${elapsed}${node.currentTool ? ` · ${node.currentTool}` : ''}${node.model ? ` · ${node.model}` : ''}`;
  return <>
    <span className="subagent-progress-mark"><span className={`subagent-status-icon ${node.status}`}>{statusIcon(node.status)}</span></span>
    <span className="subagent-progress-heading" aria-label={`${completed ? node.task : t('subagents.title')}: ${statusLabel(node.status)}`}>
      <strong>{completed ? node.task : t('subagents.title')}</strong>
      {subtitle && <small className="subagent-progress-model" title={node.model || undefined}>{subtitle}</small>}
    </span>
  </>;
}

export function SubagentProgressNode({ node, openNodeIds, onOpenChange, detailCache, onMessagesLoaded, nowSeconds, depth, showReasoning, showToolCalls, compact, onDetailOpen, onDetailContentChange }: { node: SubagentTreeNode; openNodeIds: ReadonlySet<string>; onOpenChange: (sessionId: string, open: boolean) => void; detailCache: Readonly<SubagentDetailCache>; onMessagesLoaded: (sessionId: string, messageCount: number, messages: ChatMessage[]) => void; nowSeconds: number; depth: number; showReasoning: boolean; showToolCalls: boolean; compact: boolean; onDetailOpen: (running: boolean) => void; onDetailContentChange: () => void }) {
  const elapsed = formatSubagentElapsed(subagentElapsedSeconds(node, nowSeconds));
  const completed = node.status === 'completed';
  const subtitle = completed
    ? completedSubagentSubtitle(node, nowSeconds)
    : `${statusLabel(node.status)} · ${elapsed}${node.currentTool ? ` · ${node.currentTool}` : ''}${node.model ? ` · ${node.model}` : ''}`;
  const open = openNodeIds.has(node.sessionId);
  const cachedDetail = detailCache[node.sessionId];
  const messages = cachedDetail?.messages || EMPTY_CHAT_MESSAGES;
  const loadedMessageCount = cachedDetail?.loadedMessageCount ?? -1;
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [detailsError, setDetailsError] = useState(false);
  const [interruptPending, setInterruptPending] = useState(false);
  const [interruptError, setInterruptError] = useState(false);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const interrupt = async () => {
    setInterruptPending(true);
    setInterruptError(false);
    try {
      await requestSubagentInterrupt(node.sessionId);
    } catch {
      setInterruptPending(false);
      setInterruptError(true);
    }
  };
  const detailMessages = useMemo(() => {
    const formatted = formatSubagentFinalMessages(subagentDetailMessages(messages, node.context));
    if (node.status === 'running' || !node.summary) return formatted;
    const lastContentMessage = [...formatted].reverse().find((message) => message.content.trim());
    if (lastContentMessage?.role === 'assistant') return formatted;
    return [...formatted, {
      id: `${node.sessionId}:summary`,
      role: 'assistant' as const,
      content: node.summary,
      structuredContent: parseSubagentFinalStructuredContent(node.summary),
      timestamp: node.endedAt,
    }];
  }, [messages, node.context, node.endedAt, node.sessionId, node.status, node.summary]);

  useEffect(() => {
    if (!open || loadedMessageCount === node.messageCount) return;
    const controller = new AbortController();
    setDetailsLoading(true);
    setDetailsError(false);
    fetch(subagentMessagesUrl(node.sessionId), { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return normalizeSubagentMessages(await response.json());
      })
      .then((items) => {
        if (!controller.signal.aborted) onMessagesLoaded(node.sessionId, node.messageCount, items);
      })
      .catch((error) => {
        if (error?.name !== 'AbortError') setDetailsError(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setDetailsLoading(false);
      });
    return () => controller.abort();
  }, [loadedMessageCount, node.messageCount, node.sessionId, onMessagesLoaded, open]);

  useLayoutEffect(() => {
    if (open && node.status === 'running' && detailMessages.length > 0) onDetailContentChange();
  }, [detailMessages, node.status, onDetailContentChange, open]);

  useLayoutEffect(() => {
    if (!open || node.status === 'running' || detailMessages.length === 0) return;
    const transcript = transcriptRef.current;
    if (!transcript) return;
    let observer: ResizeObserver | null = null;
    const reveal = () => {
      const tree = transcript.closest('.subagent-progress-tree');
      const target = transcript.querySelector('.turn-detail-body') || transcript.querySelector('.msg-row');
      if (!(tree instanceof HTMLElement) || !(target instanceof HTMLElement)) return;
      const treeRect = tree.getBoundingClientRect();
      const next = revealSubagentTranscriptScrollTop(
        { scrollTop: tree.scrollTop, top: treeRect.top, bottom: treeRect.bottom },
        target.getBoundingClientRect(),
      );
      if (next !== tree.scrollTop) tree.scrollTop = next;
      const revealed = target.getBoundingClientRect();
      if (revealed.top < treeRect.bottom - 24 && revealed.bottom > treeRect.top + 24) observer?.disconnect();
    };
    reveal();
    observer = new ResizeObserver(reveal);
    observer.observe(transcript);
    const timers = [50, 250].map((delay) => window.setTimeout(reveal, delay));
    return () => {
      observer?.disconnect();
      timers.forEach((timer) => window.clearTimeout(timer));
    };
  }, [detailMessages, node.status, open]);

  return <div className={`subagent-progress-node subagent-list-item depth-${Math.min(depth, 3)}`}>
    <details open={open}>
      <summary className={completed ? 'completed' : undefined} onClick={(event) => { event.preventDefault(); const nextOpen = !open; onOpenChange(node.sessionId, nextOpen); if (nextOpen) onDetailOpen(node.status === 'running'); }}>
        <span className={`subagent-status-icon ${node.status}`}>{statusIcon(node.status)}</span>
        <span className="subagent-progress-goal">
          <strong>{node.task}</strong>
          {subtitle && <small className="subagent-progress-model" title={node.model || undefined}>{subtitle}</small>}
        </span>
        {!completed && <ChevronRight className="subagent-progress-chevron" aria-hidden="true" />}
      </summary>
      <div className="subagent-progress-detail">
        {completed && <p className="subagent-progress-detail-meta">{statusLabel(node.status)} · {elapsed}</p>}
        {node.status === 'running' && <div className="subagent-progress-actions"><button type="button" className="subagent-progress-stop" disabled={interruptPending} onClick={interrupt}><Square aria-hidden="true" />{interruptPending ? t('subagents.stopping') : t('subagents.stop')}</button></div>}
        {interruptError && <p className="subagent-progress-detail-state error">{t('subagents.stopFailed')}</p>}
        <SubagentTodoList todos={node.todos} />
        {detailsLoading && <p className="subagent-progress-detail-state">{t('subagents.loadingDetails')}</p>}
        {detailsError && <p className="subagent-progress-detail-state error">{t('subagents.detailsUnavailable')}</p>}
        {detailMessages.length > 0 && <div className="subagent-progress-messages" ref={transcriptRef}><ChatTranscript messages={detailMessages} showReasoning={showReasoning} showToolCalls={showToolCalls} compact={compact} assistantName={node.model} revealDetails /></div>}
      </div>
    </details>
  </div>;
}

function SubagentTodoList({ todos, className = '' }: { todos: SubagentTodo[]; className?: string }) {
  if (!todos.length) return null;
  return <ul className={`subagent-progress-todos${className ? ` ${className}` : ''}`}>{todos.map((todo, index) => <li className={`subagent-list-item ${todo.status}`} key={`${todo.id}:${index}`}><span className="subagent-todo-box" aria-hidden="true">{todo.status === 'completed' ? '✓' : todo.status === 'in_progress' ? '–' : ''}</span><span>{todo.content}</span></li>)}</ul>;
}

function statusIcon(status: SubagentStatus) {
  if (status === 'running') return <LoaderCircle aria-hidden="true" />;
  if (status === 'completed') return <CheckCircle2 aria-hidden="true" />;
  if (status === 'failed' || status === 'timeout') return <XCircle aria-hidden="true" />;
  return <Circle aria-hidden="true" />;
}

function statusLabel(status: SubagentStatus): string {
  if (status === 'completed') return t('subagents.completed');
  if (status === 'failed') return t('subagents.failed');
  if (status === 'interrupted') return t('subagents.interrupted');
  if (status === 'timeout') return t('subagents.timeout');
  return t('subagents.running');
}

function persistentGoalStatusLabel(status: PersistentGoalStatus): string {
  if (status === 'paused') return t('goals.paused');
  if (status === 'done') return t('goals.done');
  return t('goals.active');
}
