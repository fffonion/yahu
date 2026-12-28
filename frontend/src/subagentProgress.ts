import type { ChatMessage } from './ChatTranscript';
import { normalizeChatMessage } from './chatMessage';

export type SubagentStatus = 'running' | 'completed' | 'failed' | 'interrupted' | 'timeout';
export type SubagentTodoStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled';
export type PersistentGoalStatus = 'active' | 'paused' | 'done';

export type GoalMilestone = {
  turn: number;
  timestamp?: number;
  verdict: string;
  reason: string;
};

export type PersistentGoal = {
  text: string;
  status: PersistentGoalStatus;
  createdAt?: number;
  lastTurnAt?: number;
  turnsUsed: number;
  maxTurns: number;
  subgoals: string[];
  todos: SubagentTodo[];
  milestones: GoalMilestone[];
  lastReason?: string;
  pausedReason?: string;
};

export type SubagentTodo = {
  id: string;
  content: string;
  status: SubagentTodoStatus;
};

export type SubagentActivity = {
  tool: string;
  timestamp?: number;
};

export type SubagentMessage = ChatMessage;

export type SubagentProgress = {
  sessionId: string;
  parentSessionId: string;
  ancestryOmitted: boolean;
  task: string;
  context?: string;
  model?: string;
  status: SubagentStatus;
  startedAt?: number;
  endedAt?: number;
  messageCount: number;
  toolCount: number;
  apiCalls: number;
  currentTool?: string;
  todos: SubagentTodo[];
  activity: SubagentActivity[];
  summary?: string;
};

export type SubagentProgressSnapshot = {
  sessionId: string;
  generatedAt?: number;
  goal?: PersistentGoal;
  /** Main-session plan when no persistent goal owns it. */
  todos?: SubagentTodo[];
  subagents: SubagentProgress[];
  error?: string;
};

export type SubagentTreeNode = SubagentProgress & { children: SubagentTreeNode[] };

export const SUBAGENT_DISPLAY_LIMIT = 10;

type WebSocketLocation = Pick<Location, 'protocol' | 'host'>;

export function createSubagentSnapshotGuard() {
  let stopped = false;
  return {
    stop: () => { stopped = true; },
    isActive: (signal: Pick<AbortSignal, 'aborted'>) => !stopped && !signal.aborted,
  };
}

export function subagentWebSocketUrl(location: WebSocketLocation, sessionId: string, includeTodos = true): string {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${location.host}/chat/subagents/${encodeURIComponent(sessionId)}/ws?todos=${includeTodos ? '1' : '0'}`;
}

export function subagentSnapshotUrl(sessionId: string, beforeTime: number, includeTodos = true): string {
  return `/chat/subagents/${encodeURIComponent(sessionId)}/snapshot?before=${encodeURIComponent(String(beforeTime))}&todos=${includeTodos ? '1' : '0'}`;
}

type SubagentInterruptFetch = (
  input: string,
  init?: RequestInit,
) => Promise<Pick<Response, 'ok' | 'status'>>;

export async function requestSubagentInterrupt(
  sessionId: string,
  fetchImpl: SubagentInterruptFetch = fetch,
): Promise<void> {
  const response = await fetchImpl(
    `/hermes/api/subagents/${encodeURIComponent(sessionId)}/interrupt`,
    { method: 'POST' },
  );
  if (!response.ok) throw new Error(`subagent interrupt failed (${response.status})`);
}

export function subagentViewportIsLive(viewport: Pick<HTMLElement, 'scrollHeight' | 'scrollTop' | 'clientHeight'>, hasNewer: boolean): boolean {
  return !hasNewer && viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 1;
}

export function subagentPrecedingFallbackIds(
  rows: Array<{ id: string; top: number; bottom: number; rendered: boolean }>,
  viewportTop: number,
): string[] {
  return rows
    .filter((row) => row.id && row.rendered && row.top <= viewportTop)
    .sort((left, right) => Math.max(0, viewportTop - left.bottom) - Math.max(0, viewportTop - right.bottom))
    .map((row) => row.id);
}

export function subagentBeforeTimeForMessages(messages: Pick<ChatMessage, 'id' | 'timestamp'>[], visibleIds: ReadonlySet<string>): number | undefined {
  let latest: number | undefined;
  for (const message of messages) {
    if (!visibleIds.has(String(message.id || ''))) continue;
    const seconds = timestampSeconds(message.timestamp);
    if (seconds !== undefined && (latest === undefined || seconds > latest)) latest = seconds;
  }
  return latest;
}

function timestampSeconds(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return undefined;
    return value >= 1e12 ? value / 1000 : value;
  }
  const text = String(value).trim();
  if (!text) return undefined;
  const numeric = Number(text);
  if (Number.isFinite(numeric) && numeric > 0) return numeric >= 1e12 ? numeric / 1000 : numeric;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) && parsed > 0 ? parsed / 1000 : undefined;
}

export function subagentMessagesUrl(sessionId: string): string {
  return `/chat/subagents/${encodeURIComponent(sessionId)}/messages`;
}

export function normalizeSubagentMessages(value: unknown, context?: string): SubagentMessage[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const data = (value as Record<string, unknown>).data;
  if (!Array.isArray(data)) return [];
  const messages = data.map((item, index) => normalizeSubagentMessage(item, index)).filter((item): item is SubagentMessage => !!item);
  return subagentDetailMessages(messages, context);
}

export function subagentDetailMessages(messages: SubagentMessage[], context?: string): SubagentMessage[] {
  if (!context) return messages;
  let replaced = false;
  return messages.map((message) => {
    if (replaced || message.role !== 'user') return message;
    replaced = true;
    return { ...message, content: context };
  });
}

export function mergeSubagentMessages(previous: SubagentMessage[], incoming: SubagentMessage[]): SubagentMessage[] {
  if (!previous.length) return incoming;
  const previousById = new Map(previous.map((message) => [message.id, message]));
  let changed = previous.length !== incoming.length;
  const merged = incoming.map((message, index) => {
    const current = previousById.get(message.id);
    if (!current || !sameSubagentMessage(current, message)) {
      changed = true;
      return message;
    }
    if (previous[index] !== current) changed = true;
    return current;
  });
  return changed ? merged : previous;
}

function sameSubagentMessage(previous: SubagentMessage, incoming: SubagentMessage): boolean {
  return previous.id === incoming.id
    && previous.role === incoming.role
    && previous.content === incoming.content
    && previous.reasoning === incoming.reasoning
    && previous.timestamp === incoming.timestamp
    && previous.pending === incoming.pending
    && previous.toolName === incoming.toolName
    && previous.toolCallId === incoming.toolCallId
    && previous.tokenCount === incoming.tokenCount
    && previous.model === incoming.model
    && previous.provider === incoming.provider
    && previous.interrupted === incoming.interrupted
    && previous.platformSenderName === incoming.platformSenderName
    && previous.platformSenderId === incoming.platformSenderId
    && sameSubagentMessageField(previous.structuredContent, incoming.structuredContent)
    && sameSubagentMessageField(previous.toolInput, incoming.toolInput)
    && sameSubagentMessageField(previous.toolCalls, incoming.toolCalls)
    && sameSubagentMessageField(previous.turnMetrics, incoming.turnMetrics)
    && sameSubagentMessageField(previous.turnDetails, incoming.turnDetails);
}

function sameSubagentMessageField(previous: unknown, incoming: unknown): boolean {
  return previous === incoming || JSON.stringify(previous) === JSON.stringify(incoming);
}

export function parseSubagentFinalStructuredContent(content: string): SubagentMessage['structuredContent'] | undefined {
  const trimmed = content.trim();
  if (!trimmed) return undefined;
  try {
    return { value: JSON.parse(trimmed) };
  } catch {
    return undefined;
  }
}

export function formatSubagentFinalMessages(messages: SubagentMessage[]): SubagentMessage[] {
  let finalAssistantIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'assistant' && message.content.trim()) {
      finalAssistantIndex = index;
      break;
    }
  }
  if (finalAssistantIndex < 0) return messages;
  const message = messages[finalAssistantIndex];
  const structuredContent = parseSubagentFinalStructuredContent(message.content);
  if (!structuredContent) return messages;
  return messages.map((item, index) => index === finalAssistantIndex ? { ...item, structuredContent } : item);
}

export function normalizeSubagentSnapshot(value: unknown, expectedSessionId: string): SubagentProgressSnapshot | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (raw.type !== 'subagents.snapshot' || stringValue(raw.session_id) !== expectedSessionId || !Array.isArray(raw.subagents)) return null;

  const subagents = raw.subagents.map(normalizeSubagent).filter((item): item is SubagentProgress => !!item);
  return {
    sessionId: expectedSessionId,
    generatedAt: numberValue(raw.generated_at),
    goal: normalizePersistentGoal(raw.goal),
    todos: Array.isArray(raw.todos) ? raw.todos.map(normalizeTodo).filter((item): item is SubagentTodo => !!item) : [],
    subagents,
    error: stringValue(raw.error) || undefined,
  };
}

export function latestSubagent(subagents: SubagentProgress[]): SubagentProgress | undefined {
  return subagents.reduce<SubagentProgress | undefined>((latest, item) => !latest || (item.startedAt || 0) >= (latest.startedAt || 0) ? item : latest, undefined);
}

export function previewSubagent(subagents: SubagentProgress[]): SubagentProgress | undefined {
  const running = subagents.filter((item) => item.status === 'running');
  return latestSubagent(running.length > 0 ? running : subagents);
}

export function subagentIteration(subagent: Pick<SubagentProgress, 'status' | 'apiCalls'>): number {
  return Math.max(subagent.status === 'running' ? 1 : 0, subagent.apiCalls);
}

export function isSubagentDetailNearBottom(metrics: Pick<HTMLElement, 'scrollTop' | 'scrollHeight' | 'clientHeight'>, thresholdPx = 96): boolean {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <= thresholdPx;
}

export function revealSubagentTranscriptScrollTop(
  tree: { scrollTop: number; top: number; bottom: number },
  target: { top: number; bottom: number },
): number {
  const visiblePadding = 24;
  const alreadyVisible = target.top < tree.bottom - visiblePadding && target.bottom > tree.top + visiblePadding;
  if (alreadyVisible) return tree.scrollTop;
  return Math.max(0, tree.scrollTop + target.top - tree.top);
}

export function shouldForwardSubagentWheel(
  metrics: Pick<HTMLElement, 'scrollTop' | 'scrollHeight' | 'clientHeight'>,
  deltaY: number,
  thresholdPx = 1,
): boolean {
  if (!Number.isFinite(deltaY) || deltaY === 0) return false;
  const atTop = metrics.scrollTop <= thresholdPx;
  const remaining = metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight;
  const atBottom = remaining <= thresholdPx;
  return deltaY < 0 ? atTop : atBottom;
}


export function buildSubagentTree(subagents: SubagentProgress[], _parentSessionId: string): SubagentTreeNode[] {
  return subagents
    .map((subagent) => ({ ...subagent, children: [] }))
    .sort((a, b) =>
      Number(b.status === 'running') - Number(a.status === 'running')
      || (b.endedAt || 0) - (a.endedAt || 0)
      || (b.startedAt || 0) - (a.startedAt || 0));
}

/** Cap the display after putting running rows first and sorting each group by recency. */
export function latestSubagentRows(nodes: SubagentTreeNode[], limit = SUBAGENT_DISPLAY_LIMIT): SubagentTreeNode[] {
  return nodes.slice(0, Math.max(0, limit));
}

export function latestSubagentWindowStart(subagents: Pick<SubagentProgress, 'startedAt' | 'status'>[], limit = SUBAGENT_DISPLAY_LIMIT): number | undefined {
  // Use exactly the displayed live rows, including long-running jobs. Older
  // rows beyond the display cap must not affect the historical cutoff.
  return subagents
    .slice()
    .sort((left, right) => Number(right.status === 'running') - Number(left.status === 'running') || (right.startedAt || 0) - (left.startedAt || 0))
    .slice(0, Math.max(0, limit))
    .map((item) => item.startedAt)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
    .reduce<number | undefined>((earliest, value) => earliest === undefined ? value : Math.min(earliest, value), undefined);
}

export function shouldLoadHistoricalSubagentWindow(beforeTime: number | null | undefined, latestWindowStart: number | undefined): boolean {
  return typeof beforeTime === 'number' && (latestWindowStart === undefined || beforeTime < latestWindowStart);
}

export function subagentElapsedSeconds(subagent: SubagentProgress, nowSeconds: number): number {
  if (!subagent.startedAt) return 0;
  return Math.max(0, Math.round((subagent.endedAt || nowSeconds) - subagent.startedAt));
}

export function goalElapsedMinutes(goal: Pick<PersistentGoal, 'status' | 'createdAt' | 'lastTurnAt'>, nowSeconds: number): number | undefined {
  if (!goal.createdAt || goal.createdAt <= 0) return undefined;
  const end = goal.status === 'active' ? nowSeconds : goal.lastTurnAt || goal.createdAt;
  return Math.max(0, Math.floor((end - goal.createdAt) / 60));
}

export function formatSubagentElapsed(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const rest = whole % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${rest}s`;
  if (minutes > 0) return `${minutes}m ${rest}s`;
  return `${rest}s`;
}

export function formatSubagentCompletionAge(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const days = Math.floor(whole / 86_400);
  if (days > 0) return `${days}d`;
  const hours = Math.floor(whole / 3_600);
  if (hours > 0) return `${hours}h`;
  const minutes = Math.floor(whole / 60);
  if (minutes > 0) return `${minutes}m`;
  return `${whole}s`;
}

export function formatSubagentDurationCompact(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(whole / 3_600);
  const minutes = Math.floor((whole % 3_600) / 60);
  const rest = whole % 60;
  if (hours > 0) return `${hours}h${minutes}m${rest}s`;
  if (minutes > 0) return `${minutes}m${rest}s`;
  return `${rest}s`;
}

function normalizeGoalMilestone(value: unknown): GoalMilestone | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const reason = stringValue(raw.reason);
  if (!reason) return null;
  return {
    turn: integerValue(raw.turn),
    timestamp: numberValue(raw.timestamp),
    verdict: stringValue(raw.verdict) || 'continue',
    reason,
  };
}

function normalizePersistentGoal(value: unknown): PersistentGoal | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const text = stringValue(raw.text);
  if (!text) return undefined;
  const rawStatus = stringValue(raw.status);
  const status: PersistentGoalStatus = rawStatus === 'paused' || rawStatus === 'done' ? rawStatus : 'active';
  return {
    text,
    status,
    createdAt: numberValue(raw.created_at),
    lastTurnAt: numberValue(raw.last_turn_at),
    turnsUsed: integerValue(raw.turns_used),
    maxTurns: integerValue(raw.max_turns),
    subgoals: Array.isArray(raw.subgoals) ? raw.subgoals.map(stringValue).filter(Boolean) : [],
    todos: Array.isArray(raw.todos) ? raw.todos.map(normalizeTodo).filter((item): item is SubagentTodo => !!item) : [],
    milestones: Array.isArray(raw.milestones)
      ? raw.milestones
        .map(normalizeGoalMilestone)
        .filter((item): item is GoalMilestone => !!item)
        .sort((left, right) => (right.timestamp || 0) - (left.timestamp || 0) || right.turn - left.turn)
      : [],
    lastReason: stringValue(raw.last_reason) || undefined,
    pausedReason: stringValue(raw.paused_reason) || undefined,
  };
}

function normalizeSubagent(value: unknown): SubagentProgress | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const sessionId = stringValue(raw.session_id);
  if (!sessionId) return null;
  return {
    sessionId,
    parentSessionId: stringValue(raw.parent_session_id),
    ancestryOmitted: raw.ancestry_omitted === true,
    task: stringValue(raw.task) || stringValue(raw.goal) || 'Subagent',
    context: stringValue(raw.context) || undefined,
    model: stringValue(raw.model) || undefined,
    status: normalizeStatus(raw.status),
    startedAt: numberValue(raw.started_at),
    endedAt: numberValue(raw.ended_at),
    messageCount: integerValue(raw.message_count),
    toolCount: integerValue(raw.tool_count),
    apiCalls: integerValue(raw.api_calls),
    currentTool: stringValue(raw.current_tool) || undefined,
    todos: Array.isArray(raw.todos) ? raw.todos.map(normalizeTodo).filter((item): item is SubagentTodo => !!item) : [],
    activity: Array.isArray(raw.activity) ? raw.activity.map(normalizeActivity).filter((item): item is SubagentActivity => !!item) : [],
    summary: stringValue(raw.summary) || undefined,
  };
}

function normalizeTodo(value: unknown): SubagentTodo | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const content = stringValue(raw.content);
  if (!content) return null;
  const status = stringValue(raw.status);
  return {
    id: stringValue(raw.id),
    content,
    status: status === 'completed' || status === 'in_progress' || status === 'cancelled' ? status : 'pending',
  };
}

function normalizeActivity(value: unknown): SubagentActivity | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const tool = stringValue(raw.tool);
  if (!tool) return null;
  return { tool, timestamp: numberValue(raw.timestamp) };
}

function normalizeSubagentMessage(value: unknown, index: number): SubagentMessage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return normalizeChatMessage(value, String(index));
}

function normalizeStatus(value: unknown): SubagentStatus {
  const status = stringValue(value);
  return status === 'completed' || status === 'failed' || status === 'interrupted' || status === 'timeout' ? status : 'running';
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function numberValue(value: unknown): number | undefined {
  const number = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(number) ? number : undefined;
}

function integerValue(value: unknown): number {
  return Math.max(0, Math.trunc(numberValue(value) || 0));
}
