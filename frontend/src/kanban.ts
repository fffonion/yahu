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
};

export function kanbanCardFace(card: KanbanCard) {
  return { title: card.title, tags: card.tags };
}

export function kanbanCardKey(id: string) {
  const compact = id.replace(/[^a-zA-Z0-9]/g, '');
  return compact.slice(-4).toUpperCase();
}

export type KanbanColumns = Partial<Record<KanbanStatus, KanbanCard[]>>;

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
  return { title: card.title, body: card.body, tags: card.tags.join(', '), status: card.status };
}

export function kanbanTagsFromDraft(value: string) {
  return value.split(',').map(tag => tag.trim()).filter(Boolean);
}
