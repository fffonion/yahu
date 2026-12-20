import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { applyKanbanDrop, kanbanAddTag, kanbanAlertText, kanbanBoardTags, kanbanCardById, kanbanCardFace, kanbanCardMatches, kanbanCardSaId, kanbanColumnAtPointer, kanbanColumnFromRects, kanbanColumnsAfterDelta, kanbanColumnsAfterPersist, kanbanCreatedProject, kanbanDragOpensEditor, kanbanEditorDraft, kanbanHistoryHourAt, kanbanHistoryHourIndex, kanbanHistoryHourLabels, kanbanHistoryHourStart, kanbanHistoryAgo, kanbanHistoryHourStep, kanbanHistoryItemTop, kanbanHistoryNearestIndex, kanbanHistoryPreviewBox, kanbanHistoryRailRatio, kanbanHistoryRatio, kanbanHistoryScrollForTime, kanbanHistoryShowsAgent, shouldCloseKanbanHistoryAfterSelection, kanbanHistoryTicks, kanbanHistoryTimeAt, kanbanHistoryVisibleIndex, kanbanHistoryWidthFromKey, kanbanHistoryWidthFromPointer, kanbanLiveFrame, kanbanRemoveTag, kanbanSelectedProject, kanbanSheetWidthFromKey, kanbanSheetWidthFromPointer, kanbanStatusLabel, kanbanTagTone, notifyKanbanAlert, kanbanBrowserNotifyEnabled, readKanbanHistoryWidth, readKanbanSheetWidth, KANBAN_BROWSER_NOTIFY_KEY, KANBAN_HISTORY_WINDOW, type KanbanColumns } from './kanban';

describe('kanban board', () => {
  test('labels escalated without the misspelling', () => {
    expect(kanbanStatusLabel('escalated')).toBe('Escalated');
    expect(kanbanStatusLabel('escalated')).not.toContain('Esclated');
  });

  test('todo column label is TODO', () => {
    expect(kanbanStatusLabel('todo')).toBe('TODO');
    expect(kanbanStatusLabel('todo')).not.toBe('Todo');
  });

  test('live frames follow the open project and alert every done or escalated card', () => {
    expect(kanbanLiveFrame({ kind: 'board', project_id: 'alpha' }, 'alpha')).toBe('board');
    expect(kanbanLiveFrame({ kind: 'board', project_id: 'beta' }, 'alpha')).toBe('ignore');
    expect(kanbanLiveFrame({ kind: 'alert', status: 'done', project_id: 'beta' }, 'alpha')).toBe('alert');
    expect(kanbanLiveFrame({ kind: 'alert', status: 'escalated', project_id: 'beta' }, 'alpha')).toBe('alert');
    expect(kanbanLiveFrame({ kind: 'alert', status: 'todo' }, 'alpha')).toBe('ignore');
    expect(kanbanAlertText({ title: 'Ship it', status: 'escalated', project_name: 'Ops' })).toEqual({ title: 'Ship it', body: 'Escalated · Ops' });
    const panel = readFileSync(new URL('./KanbanPanel.tsx', import.meta.url), 'utf8');
    expect(panel).not.toContain('new EventSource(`/kanban/events?project=${encodeURIComponent(watched)}`)');
    expect(panel).toContain('const cached = kanbanHistorySnapshots.get(projectId);');
    expect(panel).toContain('`?after_seq=${newest.seq}&limit=100`');
    expect(panel).not.toContain('notifyKanbanAlert');
    const app = readFileSync(new URL('./App.tsx', import.meta.url), 'utf8');
    expect(app).toContain("new EventSource('/kanban/events?project=')");
    expect(app).toContain("source.addEventListener('board'");
    expect(app).toContain('applyKanbanBoardEvent((event as MessageEvent).data)');
    expect(app).toContain("if (kanbanNotify) notifyKanbanAlert((event as MessageEvent).data)");
    expect(app).toContain("t('settings.kanbanNotify')");
  });

  test('browser notifications default on and stop when the setting is off', () => {
    expect(kanbanBrowserNotifyEnabled(() => null)).toBe(true);
    expect(kanbanBrowserNotifyEnabled(() => '0')).toBe(false);
    const created: string[] = [];
    const previous = globalThis.Notification;
    const previousStorage = globalThis.localStorage;
    const values = new Map<string, string>();
    globalThis.localStorage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); }, clear() { values.clear(); }, key: () => null, length: 0 } as Storage;
    globalThis.Notification = class { static permission = 'granted'; constructor(title: string) { created.push(title); } } as unknown as typeof Notification;
    try {
      values.set(KANBAN_BROWSER_NOTIFY_KEY, '0');
      notifyKanbanAlert(JSON.stringify({ kind: 'alert', status: 'done', title: 'Ship', project_name: 'Ops' }));
      expect(created).toEqual([]);
      values.delete(KANBAN_BROWSER_NOTIFY_KEY);
      notifyKanbanAlert(JSON.stringify({ kind: 'alert', status: 'escalated', title: 'Wait', project_name: 'Ops' }));
      expect(created).toEqual(['Wait']);
    } finally {
      globalThis.Notification = previous;
      globalThis.localStorage = previousStorage;
    }
  });

  test('cross-column pointer drop uses coordinates, not the captured event.target', () => {
    const source = {
      dataset: { status: 'todo' },
      closest(selector: string) {
        return selector === '[data-status]' ? source : null;
      },
    };
    const card = {
      closest(selector: string) {
        return selector === '[data-status]' ? source : null;
      },
    };
    const destination = {
      dataset: { status: 'in_progress' },
      closest(selector: string) {
        return selector === '[data-status]' ? destination : null;
      },
    };
    const event = { clientX: 480, clientY: 90, target: card };
    expect(event.target.closest('[data-status]')?.dataset?.status).toBe('todo');
    expect(kanbanColumnAtPointer(event, (x, y) => (x === 480 && y === 90 ? destination : card))?.dataset?.status).toBe('in_progress');
  });

  test('board cards expose title and tags only', () => {
    const face = kanbanCardFace({ id: 'c1', title: 'Ship', body: 'secret', tags: ['alpha'], status: 'todo' });
    expect(face).toEqual({ title: 'Ship', tags: ['alpha'] });
    expect(face).not.toHaveProperty('body');
    expect(kanbanCardSaId({ sa_id: ' sa-1 ' })).toBe('sa-1');
    expect(kanbanCardSaId({ sa_id: '  ' })).toBeNull();
    expect(kanbanCardSaId({})).toBeNull();
    const panel = readFileSync(new URL('./KanbanPanel.tsx', import.meta.url), 'utf8');
    expect(panel).toContain('<span className="kanban-key">{card.id}</span>');
    expect(panel).toContain("{draft.id ? draft.id : t('kanban.newCard')}");
    expect(panel).not.toContain('kanbanCardKey');
  });

  test('board deltas update changed cards, removals, and lane order while preserving other data', () => {
    const current: KanbanColumns = {
      todo: [
        { id: 'keep', title: 'Keep', body: '', tags: [], status: 'todo' },
        { id: 'move', title: 'Old title', body: '', tags: [], status: 'todo' },
      ],
      in_progress: [{ id: 'active', title: 'Active', body: '', tags: [], status: 'in_progress' }],
      done: [{ id: 'gone', title: 'Gone', body: '', tags: [], status: 'done' }],
    };
    const next = kanbanColumnsAfterDelta(current, {
      cards: [
        { id: 'move', title: 'Updated', body: 'notes', tags: ['new'], status: 'in_progress' },
        { id: 'created', title: 'Created', body: '', tags: [], status: 'todo' },
      ],
      removed_ids: ['gone'],
      columns: {
        todo: ['created', 'keep'],
        in_progress: ['move', 'active'],
        done: [],
      },
    });
    expect(next.todo?.map(card => card.id)).toEqual(['created', 'keep']);
    expect(next.in_progress?.map(card => card.id)).toEqual(['move', 'active']);
    expect(next.in_progress?.[0]).toMatchObject({ title: 'Updated', body: 'notes', tags: ['new'] });
    expect(next.done).toEqual([]);
    expect(current.todo?.map(card => card.id)).toEqual(['keep', 'move']);
  });

  test('pointer drop moves a card without a drag library', () => {
    const board = {
      todo: [{ id: 'a', title: 'A', body: '', tags: [], status: 'todo' as const }],
      in_progress: [{ id: 'b', title: 'B', body: '', tags: [], status: 'in_progress' as const }],
    };
    const next = applyKanbanDrop(board, { cardId: 'a', status: 'in_progress', beforeId: 'b' });
    const moved = next.in_progress ?? [];
    expect(moved.map(card => card.id)).toEqual(['a', 'b']);
    expect(next.todo).toEqual([]);
    expect(moved[0].status).toBe('in_progress');
  });

  test('failed drop persist restores the previous columns', async () => {
    const previous: KanbanColumns = {
      todo: [{ id: 'a', title: 'A', body: '', tags: [], status: 'todo' }],
      in_progress: [{ id: 'b', title: 'B', body: '', tags: [], status: 'in_progress' }],
    };
    const next = applyKanbanDrop(previous, { cardId: 'a', status: 'in_progress', beforeId: 'b' });
    const restored = await kanbanColumnsAfterPersist(previous, next, async () => {
      throw new Error('save failed');
    });
    expect(restored.columns).toBe(previous);
    expect(restored.error).toBe('save failed');
    expect(next.in_progress?.map(card => card.id)).toEqual(['a', 'b']);
    const saved = await kanbanColumnsAfterPersist(previous, next, async () => undefined);
    expect(saved.columns).toBe(next);
    expect(saved.error).toBeNull();
  });

  test('a drop in an empty lane uses the column rect, not the captured card', () => {
    expect(kanbanColumnFromRects(210, 400, [
      { status: 'todo', left: 0, right: 180, top: 40, bottom: 600 },
      { status: 'in_progress', left: 190, right: 370, top: 40, bottom: 600 },
    ])).toBe('in_progress');
    expect(kanbanColumnFromRects(10, 10, [
      { status: 'todo', left: 0, right: 180, top: 40, bottom: 600 },
    ])).toBeNull();
  });

  test('a drag does not open the editor', () => {
    expect(kanbanDragOpensEditor(false)).toBe(true);
    expect(kanbanDragOpensEditor(true)).toBe(false);
  });

  test('creating a project selects the top-level id and reloads the list', () => {
    const response = { id: 'created', name: 'Roadmap' };
    expect('project' in response).toBe(false);
    const created = kanbanCreatedProject(response);
    expect(created).toEqual({ id: 'created', reload: true });
    const projects = [{ id: 'old', name: 'Old' }, { id: 'created', name: 'Roadmap' }];
    expect(kanbanSelectedProject('old', projects, created.id)).toBe('created');
    expect(kanbanSelectedProject('', projects, created.id)).toBe('created');
  });

  test('editor draft keeps title body tags and status', () => {
    expect(kanbanEditorDraft({ id: 'c1', title: 'Ship', body: 'notes', tags: ['alpha'], status: 'escalated' })).toEqual({
      title: 'Ship',
      body: 'notes',
      tags: ['alpha'],
      status: 'escalated',
    });
  });

  test('title and tag filters apply together', () => {
    const card = { title: 'Ship the board', tags: ['alpha', 'beta'] };
    expect(kanbanCardMatches(card, { title: 'ship', tags: ['alpha', 'missing'] })).toBe(true);
    expect(kanbanCardMatches(card, { title: 'ship', tags: ['missing'] })).toBe(false);
    expect(kanbanCardMatches(card, {})).toBe(true);
    expect(kanbanBoardTags([card, { tags: [' Alpha ', 'gamma'] }, { tags: [] }])).toEqual(['alpha', 'beta', 'gamma']);
  });

  test('sheet width follows the left edge and stays clamped', () => {
    expect(kanbanSheetWidthFromPointer(200, 700)).toBe(500);
    expect(kanbanSheetWidthFromPointer(0, 100)).toBe(300);
    expect(kanbanSheetWidthFromKey(420, 'ArrowLeft')).toBe(436);
    expect(kanbanSheetWidthFromKey(420, 'Home')).toBe(300);
    expect(readKanbanSheetWidth(null)).toBe(420);
  });

  test('a tag keeps one tone and edits one chip at a time', () => {
    expect(kanbanTagTone('Alpha')).toBe(kanbanTagTone(' alpha '));
    expect(kanbanTagTone('Alpha')).toBeGreaterThanOrEqual(0);
    expect(kanbanTagTone('Alpha')).toBeLessThan(24);
    const tones = new Set(['red', 'blue', 'ops', 'docs', 'bug', 'feat', 'ui', 'api', 'infra', 'data', 'ml', 'qa', 'ios', 'web', 'sec', 'perf', 'a11y', 'i18n', 'ci', 'db'].map(kanbanTagTone));
    expect(tones.size).toBeGreaterThan(8);
    expect(kanbanAddTag(['alpha'], 'beta, alpha')).toEqual(['alpha', 'beta']);
    expect(kanbanRemoveTag(['alpha', 'beta'], 'alpha')).toEqual(['beta']);
  });

  test('history jumps from the top of the rail and only marks Agent', () => {
    expect(kanbanHistoryTimeAt(100, 500, 0)).toBe(500);
    expect(kanbanHistoryTimeAt(100, 500, 1)).toBe(100);
    expect(kanbanHistoryTimeAt(100, 500, 0.25)).toBe(400);
    expect(kanbanHistoryRatio(100, 500, 400)).toBeCloseTo(0.25);
    expect(kanbanHistoryShowsAgent('Agent')).toBe(true);
    expect(kanbanHistoryShowsAgent(undefined)).toBe(false);
    expect(kanbanHistoryShowsAgent('api')).toBe(false);
    expect(kanbanHistoryRailRatio(16, 0, 116)).toBe(0);
    expect(kanbanHistoryRailRatio(100, 0, 116)).toBe(1);
    expect(kanbanHistoryTicks(100, 500).map(tick => tick.time)).toEqual([500, 367, 233, 100]);
    expect(kanbanHistoryWidthFromPointer(700, 1000)).toBe(300);
    expect(kanbanHistoryWidthFromKey(320, 'ArrowLeft')).toBe(336);
    expect(readKanbanHistoryWidth('nope')).toBe(320);
    const panel = readFileSync(new URL('./KanbanPanel.tsx', import.meta.url), 'utf8');
    const styles = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
    expect(panel).toContain('workspace workspace-collapsed kanban-history');
    expect(panel).toContain('workspace-rail-btn');
    expect(panel).toContain('workspace-head');
    expect(panel).toContain('workspace-resize-handle');
    expect(panel).toContain('kanban-history-tick');
    expect(panel).not.toContain('kanban-history-toggle');
    expect(styles).toContain('.app-shell.kanban-mode{grid-template-columns:var(--sidebar-width) minmax(0,1fr) var(--workspace-width,320px)}');
    expect(kanbanCardById({ todo: [{ id: 'YRX-1', title: 'Ship', body: 'notes', tags: [], status: 'todo' }] }, 'YRX-1')?.title).toBe('Ship');
    expect(kanbanCardById({ done: [{ id: 'YRX-2', title: 'Done', body: '', tags: [], status: 'done' }] }, 'YRX-1')).toBeNull();
    expect(styles).toContain('.kanban-history-title>span{min-width:0;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;line-clamp:2;overflow:hidden;white-space:normal}');
    expect(styles).not.toContain('.kanban-history-title>span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}');
    expect(styles).toContain('.kanban-board{display:grid;grid-template-columns:repeat(6,280px);');
    expect(styles).not.toContain('grid-template-columns:repeat(6,minmax(180px,1fr))');
    expect(styles).toContain('.kanban-board{grid-template-columns:1fr;grid-auto-rows:max-content;align-items:start;');
    expect(styles).toContain('.kanban-column{min-width:0;min-height:0;height:auto;overflow:hidden}.kanban-column[data-status="in_progress"]{order:1}.kanban-column[data-status="in_review"]{order:2}.kanban-column[data-status="todo"]{order:3}.kanban-column[data-status="escalated"]{order:4}.kanban-column[data-status="done"]{order:5}.kanban-column{order:6}.kanban-card{touch-action:pan-y}');
    expect(panel).toContain('if (!kanbanPointerDrags(event.pointerType)) return;');
    expect(panel).toContain('onClick={() => { closeHistoryPreview(); if (shouldCloseKanbanHistoryAfterSelection(window.innerWidth)) setKanbanHistoryCollapsed(true); requestKanbanCard(item.card_id); }}');
    expect(panel).toContain('kanbanCardById');
  });

  test('selecting a history item closes the mobile overlay before opening the card editor', () => {
    const panel = readFileSync(new URL('./KanbanPanel.tsx', import.meta.url), 'utf8');
    expect(shouldCloseKanbanHistoryAfterSelection(390)).toBe(true);
    expect(shouldCloseKanbanHistoryAfterSelection(900)).toBe(true);
    expect(shouldCloseKanbanHistoryAfterSelection(901)).toBe(false);
    expect(panel).toContain("if (shouldCloseKanbanHistoryAfterSelection(window.innerWidth)) setKanbanHistoryCollapsed(true);");
    expect(panel).toContain('requestKanbanCard(item.card_id);');
  });

  test('keeps history preview hooks stable when the drawer collapses', () => {
    const panel = readFileSync(new URL('./KanbanPanel.tsx', import.meta.url), 'utf8');
    const historyStart = panel.indexOf('export function KanbanHistoryAside()');
    const collapsedReturn = panel.indexOf('if (chrome.collapsed)', historyStart);
    const previewLayoutEffect = panel.indexOf('useLayoutEffect(() => {', historyStart);
    expect(previewLayoutEffect).toBeGreaterThan(historyStart);
    expect(previewLayoutEffect).toBeLessThan(collapsedReturn);
  });

  test('history thumb follows the visible item and seeks whole hours', () => {
    const base = Math.floor(1_700_000_000 / 3600) * 3600;
    const oldest = base + 51 * 60;
    const newest = base + 5 * 3600 + 60;
    expect(kanbanHistoryHourStart(newest)).toBe(base + 5 * 3600);
    expect(kanbanHistoryHourAt(oldest, newest, 0)).toBe(base + 5 * 3600);
    expect(kanbanHistoryHourAt(oldest, newest, 1)).toBe(base);
    expect(kanbanHistoryHourAt(oldest, newest, 0.5)).toBe(base + 2 * 3600);
    expect(kanbanHistoryHourStep(oldest, newest, newest, 'ArrowDown')).toBe(base + 4 * 3600);
    expect(kanbanHistoryHourStep(oldest, newest, base + 4 * 3600, 'ArrowUp')).toBe(base + 5 * 3600);
    expect(kanbanHistoryHourStep(oldest, newest, newest, 'Home')).toBe(base + 5 * 3600);
    expect(kanbanHistoryHourStep(oldest, newest, newest, 'End')).toBe(base);
    expect(kanbanHistoryHourLabels(oldest, newest, 18).map(tick => tick.time % 3600)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(kanbanHistoryHourLabels(oldest, newest, 4).map(tick => tick.time)).toEqual([base + 5 * 3600, base + 3 * 3600, base + 3600, base]);
    expect(kanbanHistoryVisibleIndex([{ top: 0, height: 40 }, { top: 40, height: 40 }], 0)).toBe(0);
    expect(kanbanHistoryVisibleIndex([{ top: 0, height: 40 }, { top: 40, height: 40 }], 40)).toBe(1);
    expect(kanbanHistoryItemTop(280, 50, 700)).toBe(930);
    expect(kanbanHistoryAgo(1_700_000_000, 1_700_000_060)).toBe('1m');
    expect(kanbanHistoryAgo(1_700_000_000, 1_700_000_000 + 83 * 60)).toBe('1h 23m');
    expect(kanbanHistoryAgo(1_700_000_000, 1_700_000_000 + (24 + 23) * 3600)).toBe('1d 23h');
    expect(kanbanHistoryAgo(1_700_000_000, 1_700_000_030)).toBe('0m');
    expect(kanbanHistoryAgo(1_700_000_000, 1_700_000_000 + 2 * 3600)).toBe('2h');
    expect(kanbanHistoryAgo(1_700_000_000, 1_700_000_000 + 3 * 86400 + 40 * 60)).toBe('3d');
    expect(kanbanHistoryAgo(1_700_000_000, 1_700_000_000 + 83 * 60, 1)).toBe('1h');
    expect(kanbanHistoryAgo(1_700_000_000, 1_700_000_000 + (24 + 23) * 3600, 1)).toBe('1d');
    expect(kanbanHistoryAgo(1_700_000_000, 1_700_000_060, 1)).toBe('1m');
    expect(kanbanHistoryNearestIndex([500, 400, 100], 390)).toBe(1);
    expect(kanbanHistoryNearestIndex([], 10)).toBe(-1);
    expect(kanbanHistoryScrollForTime([{ time: 300, top: 0 }, { time: 100, top: 200 }], 200)).toBe(100);
    expect(kanbanHistoryScrollForTime([{ time: 300, top: 0 }], 10)).toBe(0);
    expect(KANBAN_HISTORY_WINDOW).toBe(3 * 86400);
    expect(kanbanHistoryHourIndex([newest, base + 4 * 3600 + 20, base + 3600], base + 4 * 3600)).toBe(1);
    expect(kanbanHistoryHourIndex([newest], base)).toBe(-1);
    const panel = readFileSync(new URL('./KanbanPanel.tsx', import.meta.url), 'utf8');
    const styles = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
    expect(panel).toContain("tf('kanban.ago', kanbanHistoryAgo(item.created_at, now))");
    expect(panel).toContain('kanbanHistoryAgo(createdAt, now, 1)');
    expect(styles).toContain('grid-template-columns:minmax(0,1fr) 64px');
    expect(styles).toContain('.kanban-history-list{min-height:0;overflow:auto;padding:0 8px 16px;scrollbar-width:none}');
    expect(styles).toContain('.kanban-history-list::-webkit-scrollbar{display:none}');
    expect(panel).toContain('node.scrollTo({ top: items[index].top, behavior: \'smooth\' })');
    expect(panel).toContain('created_at >= now - KANBAN_HISTORY_WINDOW');
    expect(panel).not.toContain('?at=${hour + 3599}');
    expect(styles).toContain('.kanban-history-item{display:grid;grid-template-columns:14px minmax(0,1fr);gap:8px;align-items:start;width:100%;padding:14px 4px;');
    expect(styles).toContain('.kanban-history-pad{height:calc(100% - 72px)}');
    expect(styles).not.toContain('height:259200');
    expect(panel).toContain('kanbanHistoryScrollForTime');
    expect(panel).toContain('kanban-history-tip');
    expect(panel).not.toContain('kanbanHistoryRatio(range.oldest, range.newest, events[0].created_at)');
    expect(styles).toContain('.kanban-history-tip{position:absolute;right:calc(100% + 8px);');
    expect(kanbanHistoryPreviewBox({ top: 200, left: 900, height: 40 }, { width: 1280, height: 800 }, { width: 360, height: 180 })).toEqual({ left: 532, top: 200 });
    expect(kanbanHistoryPreviewBox({ top: 700, left: 200, height: 40 }, { width: 1280, height: 800 }, { width: 360, height: 180 })).toEqual({ left: 8, top: 612 });
    expect(panel).toContain('className="kanban-history-card" role="note"');
    expect(panel).toContain('<p>{preview.body}</p>');
    expect(panel).not.toContain('kanban-history-card" role="note" style={{ top: preview.top, left: preview.left }}><textarea');
    expect(styles).toContain('.kanban-history-card strong{font-size:16px;font-weight:650;line-height:1.35;padding-bottom:8px;border-bottom:1px solid color-mix(in srgb,var(--text) 35%,transparent)}');
    expect(styles).toContain('.kanban-history-card p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;line-height:1.45;color:color-mix(in srgb,var(--text) 70%,transparent)}');
    expect(styles).not.toContain('.kanban-history-card p{height:');
    expect(styles).not.toContain('.kanban-history-card textarea');
  });

  test('project menu renames before delete', () => {
    const source = readFileSync(new URL('./KanbanPanel.tsx', import.meta.url), 'utf8');
    const menu = source.slice(source.indexOf('projectMenu &&'), source.indexOf('export function KanbanPanel'));
    const rename = menu.indexOf("t('kanban.rename')");
    const remove = menu.indexOf("t('kanban.delete')");
    expect(rename).toBeGreaterThan(-1);
    expect(remove).toBeGreaterThan(rename);
    expect(source).toContain('renameProject');
    expect(source).toContain("kanbanJson(`/kanban/projects/${id}`, { method: 'PATCH', body: JSON.stringify({ name }) })");
  });

  test('card menu keeps its session and subagent actions', () => {
    const source = readFileSync(new URL('./KanbanPanel.tsx', import.meta.url), 'utf8');
    const menu = source.slice(source.indexOf('cardMenu &&'), source.indexOf('cardNotice &&'));
    const viewSession = menu.indexOf("t('kanban.viewSession')");
    const viewSubagent = menu.indexOf("t('kanban.viewSubagent')");
    const remove = menu.indexOf("t('kanban.delete')");
    expect(viewSession).toBeGreaterThan(-1);
    expect(viewSubagent).toBeGreaterThan(viewSession);
    expect(remove).toBeGreaterThan(viewSubagent);
    expect(source).toContain('kanbanDelegationUrl(saId)');
    expect(source).toContain("pushHashRoute(window.history, window.location.hash, { mode: 'chat', sessionId: link.session_id })");
    expect(source).toContain('setCardNotice');
  });

  test('review count dots pulse when the count is positive', () => {
    const source = readFileSync(new URL('./KanbanPanel.tsx', import.meta.url), 'utf8');
    expect(source).toContain('kanban-count-dot${(project.in_review ?? 0) > 0 ? \' is-live\' : \'\'}`} data-status="in_review"');
  });

  test('the last card keeps the same bottom gap as the space between cards', () => {
    const styles = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
    expect(styles).toContain('.kanban-column{display:flex;flex-direction:column;gap:8px;');
    expect(styles).toContain('.kanban-column::after{content:"";flex:0 0 8px;height:8px;margin-top:-8px}');
  });

  test('card sheet actions use the dialog button scale', () => {
    const styles = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
    const actions = styles.slice(styles.indexOf('.kanban-sheet-actions{'), styles.indexOf('@media (max-width:760px){.kanban-main .chat-header'));
    expect(actions).toContain('border-radius:var(--radius-md)');
    expect(actions).toContain('height:38px');
    expect(actions).toContain('font-size:13px');
    expect(actions).toContain('background:var(--surface-2)');
    expect(actions).not.toContain('border-radius:999px');
    expect(actions).not.toContain('button[type="submit"]');
  });

  test('the sheet aligns with the stage and reserves filter space without growing controls', () => {
    const styles = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
    const source = readFileSync(new URL('./KanbanPanel.tsx', import.meta.url), 'utf8');
    expect(styles).toContain('@media (min-width:761px){.kanban-board-wrap{position:static}.kanban-main.has-sheet .kanban-filters{width:100%;max-width:100%;min-width:0;box-sizing:border-box;padding-right:calc(var(--kanban-sheet-width, 420px) + 12px);flex-wrap:wrap}.kanban-main.has-sheet .kanban-filters input{flex:0 1 220px;width:220px}.kanban-main.has-sheet .kanban-tag-filter{flex:0 1 220px;min-width:160px}}');
    expect(source).toContain("return <main className={`main-panel kanban-main${draft || subagentView ? ' has-sheet' : ''}`} style={{ '--kanban-sheet-width': `${sheetWidth}px` } as CSSProperties}");
  });

  test('right-click subagent view reuses the shared chat transcript without progress or task chrome', () => {
    const source = readFileSync(new URL('./KanbanPanel.tsx', import.meta.url), 'utf8');
    expect(source).toContain("import { KanbanSubagentTranscriptPanel } from './KanbanSubagentTranscript'");
    expect(source).toContain('<KanbanSubagentTranscriptPanel sessionId={subagentView.sessionId} />');
    expect(source).not.toContain('SubagentProgressStack');
    expect(source).not.toContain('dialog-card kanban-subagent-dialog');
    expect(source).toContain("<strong>{t('kanban.subagentTranscript')}</strong>");
  });

  test('the shared transcript renderer shows child messages without progress or task rows', async () => {
    const module = await import('./KanbanSubagentTranscript').catch(() => null);
    expect(module).not.toBeNull();
    if (!module) return;
    const markup = renderToStaticMarkup(createElement(module.KanbanSubagentTranscript, {
      messages: [
        { id: 'fixture-user', role: 'user', content: 'Synthetic child prompt' },
        { id: 'fixture-assistant', role: 'assistant', content: 'Synthetic child reply', model: 'fixture-model' },
      ],
      loading: false,
      error: false,
    }));
    expect(markup).toContain('Synthetic child prompt');
    expect(markup).toContain('Synthetic child reply');
    expect(markup).toContain('msg-row user');
    expect(markup).toContain('msg-row assistant');
    expect(markup).not.toContain('subagent-progress');
    expect(markup).not.toContain('subagent-plan');
  });
});
