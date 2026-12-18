export const KANBAN_STATUSES = ['todo', 'in_progress', 'in_review', 'done', 'escalated', 'cancelled'] as const;
export type KanbanStatus = typeof KANBAN_STATUSES[number];

const STATUS_LABELS: Record<KanbanStatus, string> = {
  todo: 'TODO',
  in_progress: 'In Progress',
  in_review: 'In Review',
  done: 'Done',
  escalated: 'Escalated',
  cancelled: 'Cancelled',
};

export function kanbanStatusLabel(status: string) {
  return STATUS_LABELS[status as KanbanStatus] ?? status;
}

export type KanbanCard = {
  id: string;
  title: string;
  body: string;
  tags: string[];
  status: KanbanStatus;
  sa_id?: string | null;
};

export function kanbanCardFace(card: KanbanCard) {
  return { title: card.title, tags: card.tags };
}

export function kanbanCardSaId(card: { sa_id?: string | null }) {
  const id = card.sa_id?.trim() ?? '';
  return id.length > 0 ? id : null;
}

export function kanbanCardById(columns: KanbanColumns, id: string) {
  for (const cards of Object.values(columns)) {
    const card = cards?.find(item => item.id === id);
    if (card) return card;
  }
  return null;
}

export function kanbanDelegationUrl(id: string) {
  return `/kanban/delegations/${encodeURIComponent(id)}`;
}

export type KanbanColumns = Partial<Record<KanbanStatus, KanbanCard[]>>;

export type KanbanBoardDelta = {
  cards?: KanbanCard[];
  removed_ids?: string[];
  columns?: Partial<Record<KanbanStatus, string[]>>;
};

export function kanbanColumnsAfterDelta(board: KanbanColumns, delta: KanbanBoardDelta) {
  const next: KanbanColumns = Object.fromEntries(KANBAN_STATUSES.map(status => [status, [...(board[status] ?? [])]]));
  const removed = new Set(delta.removed_ids ?? []);
  for (const status of KANBAN_STATUSES) next[status] = (next[status] ?? []).filter(card => !removed.has(card.id));
  for (const card of delta.cards ?? []) {
    for (const status of KANBAN_STATUSES) next[status] = (next[status] ?? []).filter(item => item.id !== card.id);
    next[card.status] = [...(next[card.status] ?? []), card];
  }
  for (const status of KANBAN_STATUSES) {
    const ids = delta.columns?.[status];
    if (!ids) continue;
    const cards = next[status] ?? [];
    const byId = new Map(cards.map(card => [card.id, card]));
    const ordered = ids.flatMap(id => {
      const card = byId.get(id);
      return card ? [card] : [];
    });
    const seen = new Set(ordered.map(card => card.id));
    next[status] = [...ordered, ...cards.filter(card => !seen.has(card.id))];
  }
  return next;
}

export function applyKanbanDrop(board: KanbanColumns, drop: { cardId: string; status: KanbanStatus; beforeId?: string | null }) {
  const next: KanbanColumns = {};
  let moving: KanbanCard | undefined;
  for (const status of KANBAN_STATUSES) {
    const cards = (board[status] ?? []).filter(card => {
      if (card.id === drop.cardId) {
        moving = card;
        return false;
      }
      return true;
    });
    next[status] = cards;
  }
  if (!moving) return board;
  const destination = [...(next[drop.status] ?? [])];
  const index = drop.beforeId ? destination.findIndex(card => card.id === drop.beforeId) : -1;
  destination.splice(index < 0 ? destination.length : index, 0, { ...moving, status: drop.status });
  next[drop.status] = destination;
  return next;
}

export function kanbanDropTarget(pointerY: number, cards: { id: string; top: number; height: number }[]) {
  const hit = cards.find(card => pointerY < card.top + card.height / 2);
  return hit?.id ?? null;
}

export function kanbanColumnAtPointer(
  event: { clientX: number; clientY: number },
  elementFromPoint: (x: number, y: number) => { closest?: (selector: string) => { dataset?: { status?: string } } | null } | null,
) {
  const hit = elementFromPoint(event.clientX, event.clientY);
  return hit?.closest?.('[data-status]') ?? null;
}

export async function kanbanColumnsAfterPersist<T>(
  previous: T,
  next: T,
  persist: () => Promise<unknown>,
) {
  try {
    await persist();
    return { columns: next, error: null as string | null };
  } catch (error) {
    return { columns: previous, error: error instanceof Error ? error.message : String(error) };
  }
}

export function kanbanCreatedProject(body: { id?: string }) {
  const id = body.id ?? '';
  return { id, reload: id.length > 0 };
}

export function kanbanSelectedProject(current: string, projects: { id: string }[], createdId: string) {
  if (createdId && projects.some(project => project.id === createdId)) return createdId;
  if (current && projects.some(project => project.id === current)) return current;
  return projects[0]?.id ?? '';
}

export function kanbanDragMoved(start: { x: number; y: number }, point: { x: number; y: number }) {
  return Math.hypot(point.x - start.x, point.y - start.y) > 4;
}

export function kanbanPointerDrags(pointerType: string) {
  return pointerType !== 'touch';
}

export function kanbanDragOpensEditor(moved: boolean) {
  return !moved;
}

export function kanbanColumnFromRects(
  x: number,
  y: number,
  columns: { status: string; left: number; right: number; top: number; bottom: number }[],
) {
  return columns.find(column => x >= column.left && x < column.right && y >= column.top && y < column.bottom)?.status ?? null;
}

export function kanbanEditorDraft(card: KanbanCard) {
  return { title: card.title, body: card.body, tags: [...card.tags], status: card.status };
}

export function kanbanTagsFromDraft(value: string) {
  return value.split(',').map(tag => tag.trim()).filter(Boolean);
}

export const KANBAN_SHEET_MIN = 300;
export const KANBAN_SHEET_MAX = 760;
export const KANBAN_SHEET_DEFAULT = 420;
const KANBAN_SHEET_STEP = 16;
const KANBAN_TAG_TONES = 24;

export function kanbanSheetWidth(value: number) {
  if (!Number.isFinite(value)) return KANBAN_SHEET_DEFAULT;
  return Math.round(Math.min(KANBAN_SHEET_MAX, Math.max(KANBAN_SHEET_MIN, value)));
}

export function readKanbanSheetWidth(value: string | null) {
  if (value === null || value.trim() === '') return KANBAN_SHEET_DEFAULT;
  return kanbanSheetWidth(Number(value));
}

export function kanbanSheetWidthFromPointer(clientX: number, sheetRight: number) {
  return kanbanSheetWidth(sheetRight - clientX);
}

export function kanbanSheetWidthFromKey(current: number, key: string) {
  if (key === 'ArrowLeft') return kanbanSheetWidth(current + KANBAN_SHEET_STEP);
  if (key === 'ArrowRight') return kanbanSheetWidth(current - KANBAN_SHEET_STEP);
  if (key === 'Home') return KANBAN_SHEET_MIN;
  if (key === 'End') return KANBAN_SHEET_MAX;
  return current;
}

export function kanbanTagTone(tag: string) {
  let hash = 0;
  for (const char of tag.trim().toLowerCase()) hash = (hash * 33 + char.charCodeAt(0)) >>> 0;
  return hash % KANBAN_TAG_TONES;
}

export type KanbanLiveEvent = {
  kind?: string;
  project_id?: string;
  project_name?: string;
  card_id?: string;
  title?: string;
  status?: string;
};

export function kanbanLiveFrame(event: KanbanLiveEvent, watched: string) {
  if (event.kind === 'board') return event.project_id === watched ? 'board' : 'ignore';
  if (event.kind === 'alert' && (event.status === 'done' || event.status === 'escalated')) return 'alert';
  return 'ignore';
}

export function kanbanAlertText(event: KanbanLiveEvent) {
  const status = event.status === 'escalated' ? 'Escalated' : 'Done';
  const project = event.project_name?.trim();
  return { title: event.title?.trim() || status, body: project ? `${status} · ${project}` : status };
}

export const KANBAN_BROWSER_NOTIFY_KEY = 'kanbanBrowserNotify';

export function kanbanBrowserNotifyEnabled(read = () => localStorage.getItem(KANBAN_BROWSER_NOTIFY_KEY)) {
  try { return read() !== '0'; } catch { return true; }
}

export function notifyKanbanAlert(raw: string) {
  if (!kanbanBrowserNotifyEnabled()) return;
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  let event: KanbanLiveEvent;
  try { event = JSON.parse(raw); } catch { return; }
  if (kanbanLiveFrame(event, '') !== 'alert') return;
  const text = kanbanAlertText(event);
  new Notification(text.title, { body: text.body, tag: `kanban-${event.card_id || ''}-${event.status || ''}` });
}

export function kanbanHistoryPreviewBox(
  item: { top: number; left: number; height: number },
  viewport: { width: number; height: number },
  panel: { width: number; height: number },
) {
  const gap = 8;
  const margin = 8;
  let left = item.left - gap - panel.width;
  if (left < margin) left = margin;
  if (left + panel.width > viewport.width - margin) left = Math.max(margin, viewport.width - margin - panel.width);
  let top = item.top;
  if (top + panel.height > viewport.height - margin) top = Math.max(margin, viewport.height - margin - panel.height);
  return { left: Math.round(left), top: Math.round(top) };
}

export function kanbanBoardTags(cards: { tags: string[] }[]) {
  const seen = new Map<string, string>();
  for (const card of cards) {
    for (const raw of card.tags) {
      const tag = raw.trim();
      const key = tag.toLowerCase();
      if (key && !seen.has(key)) seen.set(key, tag);
    }
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

export function kanbanCardMatches(card: { title: string; tags: string[] }, query: { title?: string; tag?: string; tags?: string[] }) {
  const title = (query.title ?? '').trim().toLowerCase();
  const titleOk = !title || card.title.toLowerCase().includes(title);
  const selected = (query.tags ?? []).map(item => item.trim().toLowerCase()).filter(Boolean);
  const tagOk = selected.length
    ? selected.some(tag => card.tags.some(item => item.toLowerCase() === tag))
    : !(query.tag ?? '').trim() || card.tags.some(item => item.toLowerCase().includes((query.tag ?? '').trim().toLowerCase()));
  return titleOk && tagOk;
}

export function kanbanAddTag(tags: string[], raw: string) {
  const next = [...tags];
  for (const part of raw.split(',')) {
    const tag = part.trim();
    if (tag && !next.some(item => item.toLowerCase() === tag.toLowerCase())) next.push(tag);
  }
  return next;
}

export function kanbanRemoveTag(tags: string[], tag: string) {
  return tags.filter(item => item !== tag);
}

export function kanbanHistoryTimeAt(oldest: number, newest: number, ratio: number) {
  const span = newest - oldest;
  if (!Number.isFinite(span) || span <= 0) return newest;
  const clamped = Math.min(1, Math.max(0, ratio));
  return Math.round(newest - clamped * span);
}

export function kanbanHistoryRatio(oldest: number, newest: number, time: number) {
  const span = newest - oldest;
  if (!Number.isFinite(span) || span <= 0) return 0;
  return Math.min(1, Math.max(0, (newest - time) / span));
}

export const KANBAN_HISTORY_WIDTH_DEFAULT = 320;
export const KANBAN_HISTORY_WIDTH_MIN = 240;
export const KANBAN_HISTORY_WIDTH_MAX = 560;
const KANBAN_HISTORY_WIDTH_STEP = 16;

export function clampKanbanHistoryWidth(value: number) {
  if (!Number.isFinite(value)) return KANBAN_HISTORY_WIDTH_DEFAULT;
  return Math.round(Math.max(KANBAN_HISTORY_WIDTH_MIN, Math.min(KANBAN_HISTORY_WIDTH_MAX, value)));
}

export function readKanbanHistoryWidth(value: string | null) {
  if (value === null || value.trim() === '') return KANBAN_HISTORY_WIDTH_DEFAULT;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? clampKanbanHistoryWidth(parsed) : KANBAN_HISTORY_WIDTH_DEFAULT;
}

export function kanbanHistoryWidthFromPointer(clientX: number, shellRight: number) {
  return clampKanbanHistoryWidth(shellRight - clientX);
}

export function kanbanHistoryWidthFromKey(currentWidth: number, key: string) {
  if (key === 'ArrowLeft') return clampKanbanHistoryWidth(currentWidth + KANBAN_HISTORY_WIDTH_STEP);
  if (key === 'ArrowRight') return clampKanbanHistoryWidth(currentWidth - KANBAN_HISTORY_WIDTH_STEP);
  if (key === 'Home') return KANBAN_HISTORY_WIDTH_MIN;
  if (key === 'End') return KANBAN_HISTORY_WIDTH_MAX;
  return currentWidth;
}

export function kanbanHistoryRailRatio(clientY: number, top: number, height: number, inset = 16) {
  const span = Math.max(1, height - inset * 2);
  return Math.min(1, Math.max(0, (clientY - top - inset) / span));
}

export function kanbanHistoryHourStart(time: number) {
  return Math.floor(time / 3600) * 3600;
}

export function kanbanHistoryAgo(createdAt: number, now = Date.now() / 1000, units: 1 | 2 = 2) {
  const elapsed = Math.max(0, Math.floor(now - createdAt));
  const minutes = Math.floor(elapsed / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const hourPart = hours % 24;
  const minutePart = minutes % 60;
  if (units === 1) {
    if (days > 0) return `${days}d`;
    if (hours > 0) return `${hours}h`;
    return `${minutes}m`;
  }
  if (days > 0) return hourPart > 0 ? `${days}d ${hourPart}h` : `${days}d`;
  if (hours > 0) return minutePart > 0 ? `${hours}h ${minutePart}m` : `${hours}h`;
  return `${minutes}m`;
}

export const KANBAN_HISTORY_WINDOW = 3 * 86400;

export function shouldCloseKanbanHistoryAfterSelection(viewportWidth: number) {
  return viewportWidth <= 900;
}

export function kanbanHistoryNearestIndex(times: number[], time: number) {
  if (times.length === 0 || !Number.isFinite(time)) return -1;
  let best = 0;
  let bestDelta = Math.abs(times[0] - time);
  for (let index = 1; index < times.length; index += 1) {
    const delta = Math.abs(times[index] - time);
    if (delta < bestDelta) {
      best = index;
      bestDelta = delta;
    }
  }
  return best;
}

export function kanbanHistoryScrollForTime(items: { time: number; top: number }[], time: number) {
  const ordered = items.filter(item => Number.isFinite(item.time) && Number.isFinite(item.top)).sort((a, b) => b.time - a.time || a.top - b.top);
  if (ordered.length === 0 || !Number.isFinite(time)) return 0;
  if (time >= ordered[0].time) return ordered[0].top;
  const last = ordered[ordered.length - 1];
  if (time <= last.time) return last.top;
  for (let index = 0; index < ordered.length - 1; index += 1) {
    const newer = ordered[index];
    const older = ordered[index + 1];
    if (time <= newer.time && time >= older.time) {
      const span = newer.time - older.time;
      if (span <= 0) return newer.top;
      return newer.top + ((newer.time - time) / span) * (older.top - newer.top);
    }
  }
  return last.top;
}

export function kanbanHistoryHourAt(oldest: number, newest: number, ratio: number) {
  const start = kanbanHistoryHourStart(Math.min(oldest, newest));
  const end = kanbanHistoryHourStart(Math.max(oldest, newest));
  const snapped = kanbanHistoryHourStart(kanbanHistoryTimeAt(oldest, newest, ratio));
  return Math.min(end, Math.max(start, snapped));
}

export function kanbanHistoryHourStep(oldest: number, newest: number, time: number, key: string) {
  const start = kanbanHistoryHourStart(Math.min(oldest, newest));
  const end = kanbanHistoryHourStart(Math.max(oldest, newest));
  if (key === 'Home') return end;
  if (key === 'End') return start;
  if (key === 'ArrowUp') return Math.min(end, kanbanHistoryHourStart(time) + 3600);
  if (key === 'ArrowDown') return Math.max(start, kanbanHistoryHourStart(time) - 3600);
  return null;
}

export function kanbanHistoryHourLabels(oldest: number, newest: number, maxLabels = 18) {
  const start = kanbanHistoryHourStart(Math.min(oldest, newest));
  const end = kanbanHistoryHourStart(Math.max(oldest, newest));
  const count = Math.round((end - start) / 3600) + 1;
  if (count <= 1) return [{ time: end, ratio: kanbanHistoryRatio(oldest, newest, end) }];
  const cap = Math.max(2, maxLabels);
  const stepHours = count <= cap ? 1 : Math.ceil((count - 1) / (cap - 1));
  const labels = [];
  for (let time = end; time >= start; time -= stepHours * 3600) {
    labels.push({ time, ratio: kanbanHistoryRatio(oldest, newest, time) });
  }
  if (labels[labels.length - 1].time !== start) labels.push({ time: start, ratio: kanbanHistoryRatio(oldest, newest, start) });
  return labels;
}

export function kanbanHistoryItemTop(itemTop: number, containerTop: number, scrollTop: number) {
  return itemTop - containerTop + scrollTop;
}

export function kanbanHistoryVisibleIndex(items: { top: number; height: number }[], scrollTop: number) {
  if (items.length === 0) return -1;
  const line = scrollTop + 1;
  const index = items.findIndex(item => item.top + item.height > line);
  return index >= 0 ? index : items.length - 1;
}

export function kanbanHistoryHourIndex(times: number[], hour: number) {
  if (times.length === 0) return -1;
  const end = hour + 3599;
  const inHour = times.findIndex(time => time >= hour && time <= end);
  if (inHour >= 0) return inHour;
  const oldest = times[times.length - 1];
  if (hour > times[0] || end < oldest) return -1;
  return times.findIndex(time => time < hour);
}

export function kanbanHistoryTicks(oldest: number, newest: number, count = 4) {
  if (!Number.isFinite(oldest) || !Number.isFinite(newest) || newest < oldest) return [];
  const steps = Math.max(2, count);
  return Array.from({ length: steps }, (_, index) => {
    const ratio = index / (steps - 1);
    return { ratio, time: kanbanHistoryTimeAt(oldest, newest, ratio) };
  });
}

export function kanbanHistoryShowsAgent(source: string | null | undefined) {
  return source === 'Agent';
}
