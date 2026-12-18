import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type PointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Bot, ChevronLeft, Columns3, MessageSquare, Pencil, Plus, Trash2, X } from 'lucide-react';
import { t, tf } from './i18n';
import { pushHashRoute } from './hashRoute';
import { SubagentProgressStack } from './SubagentProgressCard';
import {
  KANBAN_SHEET_MAX,
  KANBAN_SHEET_MIN,
  KANBAN_STATUSES,
  applyKanbanDrop,
  kanbanAddTag,
  kanbanBoardTags,
  kanbanCardById,
  kanbanCardFace,
  kanbanCardMatches,
  kanbanCardSaId,
  kanbanDelegationUrl,
  kanbanColumnFromRects,
  kanbanColumnsAfterDelta,
  kanbanColumnsAfterPersist,
  kanbanCreatedProject,
  kanbanDragMoved,
  kanbanPointerDrags,
  kanbanDragOpensEditor,
  kanbanDropTarget,
  kanbanEditorDraft,
  kanbanHistoryRailRatio,
  kanbanHistoryRatio,
  kanbanHistoryShowsAgent,
  kanbanHistoryHourLabels,
  kanbanHistoryAgo,
  kanbanHistoryHourStep,
  kanbanHistoryItemTop,
  kanbanHistoryNearestIndex,
  kanbanHistoryPreviewBox,
  kanbanHistoryScrollForTime,
  kanbanHistoryTimeAt,
  kanbanHistoryVisibleIndex,
  kanbanHistoryWidthFromKey,
  kanbanHistoryWidthFromPointer,
  KANBAN_HISTORY_WIDTH_MAX,
  KANBAN_HISTORY_WIDTH_MIN,
  KANBAN_HISTORY_WINDOW,
  readKanbanHistoryWidth,
  shouldCloseKanbanHistoryAfterSelection,
  kanbanRemoveTag,
  kanbanSelectedProject,
  kanbanSheetWidthFromKey,
  kanbanSheetWidthFromPointer,
  kanbanStatusLabel,
  kanbanTagTone,
  readKanbanSheetWidth,
  type KanbanBoardDelta,
  type KanbanCard,
  type KanbanColumns,
  type KanbanStatus,
} from './kanban';

type Project = { id: string; name: string; in_progress?: number; in_review?: number; todo?: number };
type Draft = ReturnType<typeof kanbanEditorDraft> & { id?: string };
type Selection = { projects: Project[]; projectId: string };

let selection: Selection = { projects: [], projectId: '' };
const selectionListeners = new Set<() => void>();

function publishSelection(next: Selection) {
  selection = next;
  selectionListeners.forEach(listener => listener());
}

function useKanbanSelection() {
  return useSyncExternalStore(
    listener => {
      selectionListeners.add(listener);
      return () => selectionListeners.delete(listener);
    },
    () => selection,
  );
}

async function kanbanJson(url: string, init?: RequestInit) {
  const res = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...init });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error?.message || res.statusText);
  return body;
}

type KanbanHistoryEvent = {
  id: string;
  card_id: string;
  title: string;
  status: string;
  created_at: number;
  seq: number;
  source?: string;
};

type KanbanHistorySnapshot = { events: KanbanHistoryEvent[]; hasOlder: boolean; hasNewer: boolean };
const kanbanHistorySnapshots = new Map<string, KanbanHistorySnapshot>();

function updateKanbanHistorySnapshot(projectId: string, patch: Partial<KanbanHistorySnapshot>) {
  const previous = kanbanHistorySnapshots.get(projectId) ?? { events: [], hasOlder: false, hasNewer: false };
  kanbanHistorySnapshots.set(projectId, { ...previous, ...patch });
}

const HISTORY_COLLAPSED_KEY = 'kanbanHistoryCollapsed';
const HISTORY_WIDTH_KEY = 'kanbanHistoryWidth';
type HistoryChrome = { collapsed: boolean; width: number; revision: number };
let historyChrome: HistoryChrome = { collapsed: false, width: 320, revision: 0 };
let historyChromeReady = false;
const historyListeners = new Set<() => void>();

function readHistoryCollapsed() {
  try {
    const stored = localStorage.getItem(HISTORY_COLLAPSED_KEY);
    if (stored === '1') return true;
    if (stored === '0') return false;
  } catch { /* keep the viewport default */ }
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 760px)').matches;
}

function ensureHistoryChrome() {
  if (historyChromeReady) return;
  historyChromeReady = true;
  let width = 320;
  try { width = readKanbanHistoryWidth(localStorage.getItem(HISTORY_WIDTH_KEY)); } catch { /* keep the default width */ }
  historyChrome = { collapsed: readHistoryCollapsed(), width, revision: 0 };
}

function publishHistory(next: Partial<HistoryChrome>) {
  ensureHistoryChrome();
  const merged = { ...historyChrome, ...next };
  if (merged.collapsed === historyChrome.collapsed && merged.width === historyChrome.width && merged.revision === historyChrome.revision) return;
  historyChrome = merged;
  historyListeners.forEach(listener => listener());
}

export function useKanbanHistoryChrome() {
  return useSyncExternalStore(
    listener => {
      historyListeners.add(listener);
      return () => historyListeners.delete(listener);
    },
    () => {
      ensureHistoryChrome();
      return historyChrome;
    },
  );
}

export function setKanbanHistoryCollapsed(collapsed: boolean) {
  try { localStorage.setItem(HISTORY_COLLAPSED_KEY, collapsed ? '1' : '0'); } catch { /* the in-memory toggle still applies */ }
  publishHistory({ collapsed });
}

export function setKanbanHistoryWidth(width: number) {
  const next = readKanbanHistoryWidth(String(width));
  try { localStorage.setItem(HISTORY_WIDTH_KEY, String(next)); } catch { /* keep the dragged width in memory */ }
  publishHistory({ width: next });
}

export function bumpKanbanHistory() {
  ensureHistoryChrome();
  publishHistory({ revision: historyChrome.revision + 1 });
}

type CardRequest = { id: string; token: number };
let cardRequest: CardRequest | null = null;
let cardRequestToken = 0;
const cardRequestListeners = new Set<() => void>();

export function requestKanbanCard(id: string) {
  cardRequestToken += 1;
  cardRequest = { id, token: cardRequestToken };
  cardRequestListeners.forEach(listener => listener());
}

function useKanbanCardRequest() {
  return useSyncExternalStore(
    listener => {
      cardRequestListeners.add(listener);
      return () => cardRequestListeners.delete(listener);
    },
    () => cardRequest,
  );
}

function kanbanHistoryTickText(createdAt: number, now: number) {
  return tf('kanban.ago', kanbanHistoryAgo(createdAt, now, 1));
}

const kanbanCards = new Map<string, KanbanCard>();
const emptyKanbanColumns: KanbanColumns = Object.freeze({});
const kanbanBoardSnapshots = new Map<string, KanbanColumns>();
const kanbanBoardListeners = new Map<string, Set<() => void>>();
const kanbanBoardRefreshes = new Map<string, Promise<KanbanColumns>>();

function rememberKanbanCards(columns: KanbanColumns) {
  kanbanCards.clear();
  for (const cards of Object.values(columns)) {
    for (const card of cards ?? []) kanbanCards.set(card.id, card);
  }
}

function kanbanColumnsFromResponse(body: { columns?: { status: KanbanStatus; cards: KanbanCard[] }[] }) {
  const next: KanbanColumns = {};
  for (const column of body.columns || []) next[column.status] = column.cards;
  return next;
}

function kanbanBoardSnapshot(projectId: string) {
  return kanbanBoardSnapshots.get(projectId) ?? emptyKanbanColumns;
}

function publishKanbanBoard(projectId: string, columns: KanbanColumns) {
  kanbanBoardSnapshots.set(projectId, columns);
  rememberKanbanCards(columns);
  kanbanBoardListeners.get(projectId)?.forEach(listener => listener());
}

function useKanbanBoard(projectId: string) {
  return useSyncExternalStore(
    listener => {
      if (!projectId) return () => {};
      let listeners = kanbanBoardListeners.get(projectId);
      if (!listeners) {
        listeners = new Set();
        kanbanBoardListeners.set(projectId, listeners);
      }
      listeners.add(listener);
      return () => {
        listeners?.delete(listener);
        if (listeners?.size === 0) kanbanBoardListeners.delete(projectId);
      };
    },
    () => projectId ? kanbanBoardSnapshot(projectId) : emptyKanbanColumns,
    () => emptyKanbanColumns,
  );
}

export function applyKanbanBoardEvent(data: string) {
  let event: KanbanBoardDelta & { kind?: string; project_id?: string };
  try { event = JSON.parse(data); } catch { return null; }
  const projectId = event.project_id;
  if (event.kind !== 'board') return null;
  if (!projectId) return { projectIds: [...kanbanBoardSnapshots.keys()], refresh: true };
  const snapshot = kanbanBoardSnapshots.get(projectId);
  if (!snapshot) return { projectIds: [projectId], refresh: kanbanBoardRefreshes.has(projectId) };
  const hasDelta = Array.isArray(event.cards) || Array.isArray(event.removed_ids) || Boolean(event.columns);
  if (!hasDelta) return { projectIds: [projectId], refresh: true };
  publishKanbanBoard(projectId, kanbanColumnsAfterDelta(snapshot, event));
  return { projectIds: [projectId], refresh: false };
}

function fetchKanbanBoard(projectId: string) {
  const existing = kanbanBoardRefreshes.get(projectId);
  if (existing) return existing;
  const pending = kanbanJson(`/kanban/projects/${encodeURIComponent(projectId)}`)
    .then(body => {
      const columns = kanbanColumnsFromResponse(body);
      publishKanbanBoard(projectId, columns);
      return columns;
    })
    .finally(() => kanbanBoardRefreshes.delete(projectId));
  kanbanBoardRefreshes.set(projectId, pending);
  return pending;
}

export function refreshKanbanBoard(projectId: string) {
  if (!kanbanBoardSnapshots.has(projectId)) {
    const pending = kanbanBoardRefreshes.get(projectId);
    return pending ? pending.then(() => fetchKanbanBoard(projectId)).then(() => undefined) : Promise.resolve();
  }
  return fetchKanbanBoard(projectId).then(() => undefined);
}

async function kanbanCardForHistory(projectId: string, cardId: string) {
  const cached = kanbanCards.get(cardId);
  if (cached) return cached;
  if (kanbanBoardSnapshots.has(projectId)) return kanbanCardById(kanbanBoardSnapshot(projectId), cardId);
  const next = await fetchKanbanBoard(projectId);
  return kanbanCardById(next, cardId);
}

type HistoryPreview = { id: string; title: string; body: string; tags: string[]; top: number; left: number };

export function KanbanHistoryAside() {
  const { projectId } = useKanbanSelection();
  const chrome = useKanbanHistoryChrome();
  const initialHistory = projectId ? kanbanHistorySnapshots.get(projectId) : undefined;
  const [events, setEvents] = useState<KanbanHistoryEvent[]>(initialHistory?.events ?? []);
  const [hasOlder, setHasOlder] = useState(initialHistory?.hasOlder ?? false);
  const [hasNewer, setHasNewer] = useState(initialHistory?.hasNewer ?? false);
  const [anchor, setAnchor] = useState<number | null>(null);
  const [tip, setTip] = useState(false);
  const [tipAt, setTipAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now() / 1000);
  const [preview, setPreview] = useState<HistoryPreview | null>(null);
  const [railHeight, setRailHeight] = useState(0);
  const loading = useRef(false);
  const initialLoading = useRef(false);
  const pendingNewer = useRef(false);
  const stick = useRef(true);
  const scrubbingRef = useRef(false);
  const holdScroll = useRef(false);
  const listRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const previewAnchor = useRef<HTMLElement | null>(null);
  const previewToken = useRef(0);
  const previewClose = useRef(0);
  const railRef = useRef<HTMLDivElement>(null);
  const resizeRef = useRef<{ pointerId: number; right: number } | null>(null);

  useEffect(() => {
    const tick = () => setNow(Date.now() / 1000);
    const timer = window.setInterval(tick, 60_000);
    const onVisible = () => { if (document.visibilityState === 'visible') tick(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  const applyPage = (body: { events?: KanbanHistoryEvent[]; has_older?: boolean; has_newer?: boolean }, mode: 'replace' | 'older' | 'newer') => {
    const cutoff = Date.now() / 1000 - KANBAN_HISTORY_WINDOW;
    const raw = body.events || [];
    const page = raw.filter(item => item.created_at >= cutoff);
    const previous = kanbanHistorySnapshots.get(projectId)?.events ?? [];
    const seen = new Set((mode === 'replace' ? [] : previous).map(item => item.id));
    const extra = page.filter(item => !seen.has(item.id));
    const next = mode === 'replace' ? page : mode === 'older' ? [...previous, ...extra] : [...extra, ...previous];
    const retained = next.filter(item => item.created_at >= cutoff).sort((a, b) => b.seq - a.seq);
    updateKanbanHistorySnapshot(projectId, { events: retained });
    const isActiveProject = currentKanbanProjectId() === projectId;
    if (isActiveProject) setEvents(retained);
    const crossed = raw.some(item => item.created_at < cutoff);
    if (mode !== 'newer') {
      const nextHasOlder = !crossed && Boolean(body.has_older);
      if (isActiveProject) setHasOlder(nextHasOlder);
      updateKanbanHistorySnapshot(projectId, { hasOlder: nextHasOlder });
    }
    if (mode !== 'older') {
      const nextHasNewer = Boolean(body.has_newer);
      if (isActiveProject) setHasNewer(nextHasNewer);
      updateKanbanHistorySnapshot(projectId, { hasNewer: nextHasNewer });
    }
  };

  const load = async (query: string, mode: 'replace' | 'older' | 'newer') => {
    if (!projectId) return;
    if (loading.current) {
      if (mode !== 'older') pendingNewer.current = true;
      return;
    }
    loading.current = true;
    try {
      applyPage(await kanbanJson(`/kanban/projects/${encodeURIComponent(projectId)}/history${query}`), mode);
      if (mode === 'replace' && currentKanbanProjectId() === projectId) stick.current = !query.includes('at=');
    } finally {
      loading.current = false;
      if (pendingNewer.current && !initialLoading.current) {
        pendingNewer.current = false;
        queueMicrotask(syncNewer);
      }
    }
  };

  const syncNewer = () => {
    if (!projectId || currentKanbanProjectId() !== projectId) return;
    if (initialLoading.current || loading.current) {
      pendingNewer.current = true;
      return;
    }
    const newest = kanbanHistorySnapshots.get(projectId)?.events[0] ?? events[0];
    if (newest) void load(`?after_seq=${newest.seq}&limit=100`, 'newer').catch(() => {});
    else void load('?limit=100', 'replace').catch(() => {});
  };

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    stick.current = true;
    setAnchor(null);
    setTipAt(null);
    const cached = kanbanHistorySnapshots.get(projectId);
    if (cached) {
      setEvents(cached.events);
      setHasOlder(cached.hasOlder);
      setHasNewer(cached.hasNewer);
      return () => {
        cancelled = true;
        loading.current = false;
        pendingNewer.current = false;
      };
    }
    setEvents([]);
    setHasOlder(false);
    setHasNewer(false);
    const run = async () => {
      initialLoading.current = true;
      const cutoff = Date.now() / 1000 - KANBAN_HISTORY_WINDOW;
      let before: number | null = null;
      let mode: 'replace' | 'older' = 'replace';
      for (let page = 0; page < 30 && !cancelled; page += 1) {
        loading.current = true;
        try {
          const query = before == null ? '?limit=100' : `?before_seq=${before}&limit=100`;
          const body = await kanbanJson(`/kanban/projects/${encodeURIComponent(projectId)}/history${query}`) as { events?: KanbanHistoryEvent[]; has_older?: boolean; has_newer?: boolean };
          if (cancelled) return;
          const raw = body.events || [];
          applyPage(body, mode);
          const oldestPage = raw[raw.length - 1];
          const crossed = raw.length === 0 || !oldestPage || raw.some(item => item.created_at < cutoff) || !body.has_older;
          if (crossed) {
            setHasOlder(false);
            updateKanbanHistorySnapshot(projectId, { hasOlder: false });
            break;
          }
          before = oldestPage.seq;
          mode = 'older';
        } finally {
          loading.current = false;
        }
      }
      if (!cancelled) {
        stick.current = true;
        const newest = kanbanHistorySnapshots.get(projectId)?.events[0];
        const syncNeeded = Boolean(newest) || pendingNewer.current;
        pendingNewer.current = false;
        initialLoading.current = false;
        if (syncNeeded) {
          const query = newest ? `?after_seq=${newest.seq}&limit=100` : '?limit=100';
          await load(query, newest ? 'newer' : 'replace').catch(() => {});
        }
      } else {
        initialLoading.current = false;
        pendingNewer.current = false;
      }
    };
    void run().finally(() => {
      initialLoading.current = false;
      if (cancelled) pendingNewer.current = false;
    });
    return () => {
      cancelled = true;
      loading.current = false;
      initialLoading.current = false;
      pendingNewer.current = false;
    };
  }, [projectId]);

  useEffect(() => {
    if (!projectId || !kanbanHistorySnapshots.has(projectId)) return;
    syncNewer();
  }, [projectId, chrome.revision]);

  useEffect(() => {
    if (chrome.collapsed || !projectId) return;
    const timer = window.setInterval(() => {
      if (!stick.current || loading.current || scrubbingRef.current) return;
      const newest = kanbanHistorySnapshots.get(projectId)?.events[0] ?? events[0];
      if (newest) void load(`?after_seq=${newest.seq}&limit=100`, 'newer').catch(() => {});
    }, 4000);
    return () => window.clearInterval(timer);
  }, [chrome.collapsed, projectId, chrome.revision]);

  const onScroll = () => {
    setPreview(current => current ? null : current);
    const node = listRef.current;
    if (!node) return;
    if (holdScroll.current || scrubbingRef.current) {
      holdScroll.current = false;
      return;
    }
    const box = node.getBoundingClientRect();
    const buttons = [...node.querySelectorAll<HTMLElement>('[data-at]')];
    const offsets = buttons.map(child => {
      const item = child.getBoundingClientRect();
      return { top: kanbanHistoryItemTop(item.top, box.top, node.scrollTop), height: item.height };
    });
    const index = kanbanHistoryVisibleIndex(offsets, node.scrollTop);
    const time = Number(buttons[index]?.dataset.at);
    if (Number.isFinite(time)) setAnchor(time);
    if (node.scrollTop > 24) stick.current = false;
    if (loading.current) return;
    if (hasOlder && node.scrollTop + node.clientHeight >= node.scrollHeight - 80) {
      const oldest = events[events.length - 1];
      if (oldest && oldest.created_at > now - KANBAN_HISTORY_WINDOW) void load(`?before_seq=${oldest.seq}&limit=100`, 'older');
    }
    if (hasNewer && node.scrollTop < 24) {
      const newest = events[0];
      if (newest) void load(`?after_seq=${newest.seq}&limit=40`, 'newer');
    }
  };

  const measuredItems = () => {
    const node = listRef.current;
    if (!node) return [];
    const box = node.getBoundingClientRect();
    return [...node.querySelectorAll<HTMLElement>('[data-at]')].map(el => ({
      time: Number(el.dataset.at),
      top: kanbanHistoryItemTop(el.getBoundingClientRect().top, box.top, node.scrollTop),
    })).filter(item => Number.isFinite(item.time));
  };
  const followTime = (time: number) => {
    const node = listRef.current;
    if (!node) return;
    holdScroll.current = true;
    node.scrollTop = kanbanHistoryScrollForTime(measuredItems(), time);
    setAnchor(time);
    if (node.scrollTop > 24) stick.current = false;
  };
  const settleTime = (time: number) => {
    const node = listRef.current;
    const items = measuredItems();
    const index = kanbanHistoryNearestIndex(items.map(item => item.time), time);
    if (!node || index < 0) return;
    holdScroll.current = true;
    node.scrollTo({ top: items[index].top, behavior: 'smooth' });
    setAnchor(items[index].time);
    if (items[index].top > 24) stick.current = false;
  };

  useEffect(() => {
    const node = railRef.current;
    if (!node) return;
    const measure = () => setRailHeight(node.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [chrome.collapsed, projectId]);

  const beginResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (window.matchMedia('(max-width: 900px)').matches) return;
    const shell = event.currentTarget.closest('.app-shell');
    if (!(shell instanceof HTMLElement)) return;
    event.preventDefault();
    resizeRef.current = { pointerId: event.pointerId, right: shell.getBoundingClientRect().right };
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* continue without pointer capture */ }
  };
  const moveResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const active = resizeRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    setKanbanHistoryWidth(kanbanHistoryWidthFromPointer(event.clientX, active.right));
  };
  const endResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const active = resizeRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    resizeRef.current = null;
  };

  useLayoutEffect(() => {
    const node = previewRef.current;
    const anchor = previewAnchor.current;
    if (!preview || !node || !anchor) return;
    const rect = anchor.getBoundingClientRect();
    const panel = node.getBoundingClientRect();
    const box = kanbanHistoryPreviewBox(
      { top: rect.top, left: rect.left, height: rect.height },
      { width: window.innerWidth, height: window.innerHeight },
      { width: panel.width, height: panel.height },
    );
    if (Math.abs(box.top - preview.top) <= 1 && Math.abs(box.left - preview.left) <= 1) return;
    setPreview(current => current && current.id === preview.id ? { ...current, top: box.top, left: box.left } : current);
  }, [preview]);

  if (chrome.collapsed) {
    return <aside className="workspace workspace-collapsed kanban-history" aria-label={t('kanban.history')}><div className="workspace-collapsed-actions"><button type="button" className="workspace-rail-btn" title={t('kanban.historyExpand')} aria-label={t('kanban.historyExpand')} onClick={() => setKanbanHistoryCollapsed(false)}><ChevronLeft /></button></div></aside>;
  }

  const shownEvents = events.filter(item => item.created_at >= now - KANBAN_HISTORY_WINDOW);
  const oldest = shownEvents.reduce<number | null>((min, item) => min == null || item.created_at < min ? item.created_at : min, null);
  const newest = shownEvents.reduce<number | null>((max, item) => max == null || item.created_at > max ? item.created_at : max, null);
  const shown = anchor ?? shownEvents[0]?.created_at ?? null;
  const markerTop = oldest == null || newest == null || shown == null ? 0 : kanbanHistoryRatio(oldest, newest, shown);
  const tipTime = tipAt ?? shown;
  const tipTop = oldest == null || newest == null || tipTime == null ? markerTop : kanbanHistoryRatio(oldest, newest, tipTime);
  const tipText = tipTime == null ? '' : kanbanHistoryTickText(tipTime, now);
  const hourLabel = tipText;
  const maxLabels = Math.max(4, Math.floor((railHeight - 32) / 28) || 8);
  const ticks = oldest == null || newest == null ? [] : kanbanHistoryHourLabels(oldest, newest, maxLabels);
  const timeFromPointer = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (oldest == null || newest == null) return null;
    const rect = event.currentTarget.getBoundingClientRect();
    return kanbanHistoryTimeAt(oldest, newest, kanbanHistoryRailRatio(event.clientY, rect.top, rect.height));
  };
  const onRailDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    scrubbingRef.current = true;
    setTip(true);
    stick.current = false;
    const time = timeFromPointer(event);
    if (time != null) setTipAt(time);
  };
  const onRailMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!scrubbingRef.current) return;
    setTip(true);
    const time = timeFromPointer(event);
    if (time == null) return;
    setTipAt(time);
    followTime(time);
  };
  const onRailUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const time = timeFromPointer(event);
    scrubbingRef.current = false;
    setTip(false);
    setTipAt(null);
    if (time != null) settleTime(time);
  };
  const onRailKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (oldest == null || newest == null) return;
    const next = kanbanHistoryHourStep(oldest, newest, shown ?? newest, event.key);
    if (next == null) return;
    event.preventDefault();
    scrubbingRef.current = false;
    setTip(false);
    setTipAt(null);
    settleTime(next);
  };
  const closeHistoryPreview = () => {
    window.clearTimeout(previewClose.current);
    previewClose.current = window.setTimeout(() => {
      previewToken.current += 1;
      previewAnchor.current = null;
      setPreview(null);
    }, 80);
  };
  const keepHistoryPreview = () => window.clearTimeout(previewClose.current);
  const openHistoryPreview = (item: KanbanHistoryEvent, target: HTMLElement) => {
    window.clearTimeout(previewClose.current);
    const token = previewToken.current + 1;
    previewToken.current = token;
    previewAnchor.current = target;
    const rect = target.getBoundingClientRect();
    const place = (card: KanbanCard | null) => {
      if (previewToken.current !== token) return;
      const box = kanbanHistoryPreviewBox(
        { top: rect.top, left: rect.left, height: rect.height },
        { width: window.innerWidth, height: window.innerHeight },
        { width: 360, height: 120 },
      );
      setPreview({
        id: item.id,
        title: card?.title || item.title,
        body: card?.body || '',
        tags: card?.tags || [],
        top: box.top,
        left: box.left,
      });
    };
    const cached = kanbanCards.get(item.card_id);
    if (cached || !projectId) {
      place(cached ?? null);
      return;
    }
    void kanbanCardForHistory(projectId, item.card_id).then(place).catch(() => place(null));
  };
  return <>
    <div className="sidebar-resize-handle workspace-resize-handle" role="separator" aria-label={t('kanban.historyResize')} aria-orientation="vertical" aria-valuemin={KANBAN_HISTORY_WIDTH_MIN} aria-valuemax={KANBAN_HISTORY_WIDTH_MAX} aria-valuenow={chrome.width} tabIndex={0} onPointerDown={beginResize} onPointerMove={moveResize} onPointerUp={endResize} onPointerCancel={endResize} onKeyDown={event => {
      const next = kanbanHistoryWidthFromKey(chrome.width, event.key);
      if (next === chrome.width) return;
      event.preventDefault();
      setKanbanHistoryWidth(next);
    }} />
    <aside className="workspace kanban-history" aria-label={t('kanban.history')}>
      <header className="workspace-head"><span className="panel-title">{t('kanban.history')}</span><span /><button type="button" aria-label={t('kanban.historyCollapse')} onClick={() => setKanbanHistoryCollapsed(true)}><X /></button></header>
      <div className="kanban-history-body">
        <div className="kanban-history-list" ref={listRef} onScroll={onScroll}>
          {shownEvents.map(item => <button type="button" key={item.id} data-at={item.created_at} className="kanban-history-item" onMouseEnter={event => openHistoryPreview(item, event.currentTarget)} onMouseLeave={closeHistoryPreview} onClick={() => { closeHistoryPreview(); if (shouldCloseKanbanHistoryAfterSelection(window.innerWidth)) setKanbanHistoryCollapsed(true); requestKanbanCard(item.card_id); }}>
            <span className="kanban-dot" data-status={item.status} />
            <div className="kanban-history-copy">
              <div className="kanban-history-title"><span>{item.title}</span>{kanbanHistoryShowsAgent(item.source) ? <em className="kanban-history-agent">Agent</em> : null}</div>
              <time className="kanban-history-time" dateTime={new Date(item.created_at * 1000).toISOString()}>{tf('kanban.ago', kanbanHistoryAgo(item.created_at, now))}</time>
            </div>
          </button>)}
          <div className="kanban-history-pad" />
        </div>
        <div className="kanban-history-rail" ref={railRef} role="slider" tabIndex={0} aria-label={t('kanban.historyTimeline')} aria-orientation="vertical" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(markerTop * 100)} aria-valuetext={hourLabel || undefined} onPointerDown={onRailDown} onPointerMove={onRailMove} onPointerUp={onRailUp} onPointerCancel={onRailUp} onKeyDown={onRailKey}>
          <i />
          <b style={{ top: `calc(16px + ${markerTop} * (100% - 32px))` }} />
          {tip && hourLabel ? <span className="kanban-history-tip" role="tooltip" style={{ top: `calc(16px + ${tipTop} * (100% - 32px))` }}>{hourLabel}</span> : null}
          {ticks.map(tick => <span key={tick.time} className="kanban-history-tick" style={{ top: `calc(16px + ${tick.ratio} * (100% - 32px))` }}>{kanbanHistoryTickText(tick.time, now)}</span>)}
        </div>
      </div>
    </aside>
    {preview ? createPortal(
      <div ref={previewRef} className="kanban-history-card" role="note" style={{ top: preview.top, left: preview.left }} onMouseEnter={keepHistoryPreview} onMouseLeave={closeHistoryPreview}>
        <strong>{preview.title}</strong>
        <p>{preview.body}</p>
        {preview.tags.length > 0 ? <div className="kanban-tags">{preview.tags.map(tag => <span key={tag} className="kanban-tag" data-tone={kanbanTagTone(tag)}>{tag}</span>)}</div> : null}
      </div>,
      document.body,
    ) : null}
  </>;
}

async function loadKanbanProjects(prefer = '') {
  const body = await kanbanJson('/kanban/projects');
  const projects = (body.projects || []) as Project[];
  publishSelection({
    projects,
    projectId: kanbanSelectedProject(prefer || selection.projectId, projects, prefer),
  });
}

function columnRects() {
  return [...document.querySelectorAll<HTMLElement>('.kanban-column')].map(node => {
    const rect = node.getBoundingClientRect();
    return { status: node.dataset.status || '', left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, node };
  });
}

export function currentKanbanProjectId() {
  return selection.projectId;
}

export function KanbanSidebar({ setStatus, closeMobileSidebar, requestConfirm, requestPrompt, routeProjectId = '', onProjectRoute }: { setStatus: (value: string) => void; closeMobileSidebar: () => void; requestConfirm: (title: string, message: string, danger?: boolean) => Promise<boolean>; requestPrompt: (title: string, message: string, value?: string) => Promise<string | null>; routeProjectId?: string; onProjectRoute: (id: string, replace?: boolean) => void }) {
  const { projects, projectId } = useKanbanSelection();
  const [projectMenu, setProjectMenu] = useState<{ x: number; y: number; id: string } | null>(null);
  useEffect(() => {
    let cancelled = false;
    loadKanbanProjects(routeProjectId).then(() => {
      if (cancelled) return;
      if (selection.projectId && selection.projectId !== routeProjectId) onProjectRoute(selection.projectId, true);
    }).catch(err => setStatus(err.message));
    return () => { cancelled = true; };
  }, [onProjectRoute, routeProjectId, setStatus]);
  useEffect(() => {
    if (!projectMenu) return;
    const close = (event: Event) => {
      const target = event.target as Element | null;
      if (target?.closest('.session-context-menu')) return;
      setProjectMenu(null);
    };
    window.addEventListener('pointerdown', close);
    return () => window.removeEventListener('pointerdown', close);
  }, [projectMenu]);
  const deleteProject = async (id: string) => {
    setProjectMenu(null);
    if (!await requestConfirm(t('kanban.deleteProject'), t('kanban.deleteProjectConfirm'), true)) return;
    await kanbanJson(`/kanban/projects/${id}`, { method: 'DELETE' });
    await loadKanbanProjects();
    if (selection.projectId) onProjectRoute(selection.projectId, true);
  };
  const renameProject = async (id: string) => {
    const current = projects.find(project => project.id === id)?.name || '';
    setProjectMenu(null);
    const name = (await requestPrompt(t('kanban.renameProject'), t('kanban.renameProjectMessage'), current))?.trim();
    if (!name || name === current) return;
    await kanbanJson(`/kanban/projects/${id}`, { method: 'PATCH', body: JSON.stringify({ name }) });
    await loadKanbanProjects(id);
  };
  return <>
    <div className="cron-sidebar-head">
      <div><h2>{t('kanban.project')}</h2></div>
      <button type="button" className="new-chat-btn" aria-label={t('kanban.newProject')} onClick={() => {
        const name = window.prompt(t('kanban.project'));
        if (!name) return;
        kanbanJson('/kanban/projects', { method: 'POST', body: JSON.stringify({ name }) }).then(body => {
          const created = kanbanCreatedProject(body);
          return created.reload ? loadKanbanProjects(created.id).then(() => onProjectRoute(created.id)) : undefined;
        }).then(() => closeMobileSidebar()).catch(err => setStatus(err.message));
      }}><Plus size={16} /></button>
    </div>
    <div className="cron-sidebar-list" aria-label={t('kanban.project')}>
      {projects.map(project => <button type="button" key={project.id} className={`cron-sidebar-row kanban-project-row ${project.id === projectId ? 'active' : ''}`} onClick={() => { publishSelection({ projects, projectId: project.id }); onProjectRoute(project.id); closeMobileSidebar(); }} onContextMenu={event => { event.preventDefault(); setProjectMenu({ x: event.clientX, y: event.clientY, id: project.id }); }}>
        <Columns3 className="kanban-project-icon" size={16} />
        <span className="session-text"><span className="session-title">{project.name}</span><span className="session-preview kanban-project-counts"><span className="kanban-count-pair"><i className="kanban-count-dot" data-status="todo" /><b>{project.todo ?? 0}</b></span><span className="kanban-count-pair"><i className={`kanban-count-dot${(project.in_progress ?? 0) > 0 ? ' is-live' : ''}`} data-status="in_progress" /><b>{project.in_progress ?? 0}</b></span><span className="kanban-count-pair"><i className={`kanban-count-dot${(project.in_review ?? 0) > 0 ? ' is-live' : ''}`} data-status="in_review" /><b>{project.in_review ?? 0}</b></span></span></span>
      </button>)}
    </div>
    {projectMenu && createPortal(<div className="session-context-menu" role="menu" style={{ left: projectMenu.x, top: projectMenu.y }} onContextMenu={event => event.preventDefault()}>
      <button type="button" role="menuitem" onClick={() => renameProject(projectMenu.id).catch(err => setStatus(err.message))}><Pencil /> {t('kanban.rename')}</button>
      <button type="button" role="menuitem" className="danger" onClick={() => deleteProject(projectMenu.id).catch(err => setStatus(err.message))}><Trash2 /> {t('kanban.delete')}</button>
    </div>, document.body)}
  </>;
}

export function KanbanPanel({ setStatus, requestConfirm, drawer }: { setStatus: (value: string) => void; requestConfirm: (title: string, message: string, danger?: boolean) => Promise<boolean>; drawer?: ReactNode }) {
  const { projectId } = useKanbanSelection();
  const columns = useKanbanBoard(projectId);
  const setColumns = (next: KanbanColumns) => { if (projectId) publishKanbanBoard(projectId, next); };
  const [draft, setDraft] = useState<Draft | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });
  const [dropStatus, setDropStatus] = useState<string | null>(null);
  const [cardMenu, setCardMenu] = useState<{ x: number; y: number; id: string; saId: string } | null>(null);
  const [subagentView, setSubagentView] = useState<{ sessionId: string; focusSessionId?: string } | null>(null);
  const [cardNotice, setCardNotice] = useState('');
  const [titleQuery, setTitleQuery] = useState('');
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [tagMenuOpen, setTagMenuOpen] = useState(false);
  const [tagInput, setTagInput] = useState('');
  const [sheetWidth, setSheetWidth] = useState(() => readKanbanSheetWidth(localStorage.getItem('kanbanSheetWidth')));
  const historyChrome = useKanbanHistoryChrome();
  const tagMenuRef = useRef<HTMLDivElement>(null);
  const sheetWidthRef = useRef(sheetWidth);
  const resizeRef = useRef<{ pointerId: number; right: number } | null>(null);
  const dragOrigin = useRef({ x: 0, y: 0, moved: false });

  const loadBoard = (id: string) => fetchKanbanBoard(id).then(() => {});

  useEffect(() => {
    if (!projectId || kanbanBoardSnapshots.has(projectId)) return;
    loadBoard(projectId).catch(err => setStatus(err.message));
  }, [projectId, setStatus]);
  const cardRequest = useKanbanCardRequest();
  const openedCardToken = useRef(0);
  useEffect(() => {
    if (!cardRequest || !projectId || openedCardToken.current === cardRequest.token) return;
    const token = cardRequest.token;
    const id = cardRequest.id;
    let cancelled = false;
    const openCard = (card: KanbanCard | null) => {
      if (cancelled) return;
      openedCardToken.current = token;
      if (!card) {
        setStatus(t('kanban.cardMissing'));
        return;
      }
      setTagInput('');
      setCardMenu(null);
      setDraft({ ...kanbanEditorDraft(card), id: card.id });
    };
    if (kanbanBoardSnapshots.has(projectId)) {
      openCard(kanbanCardById(kanbanBoardSnapshot(projectId), id));
      return () => { cancelled = true; };
    }
    fetchKanbanBoard(projectId).then(next => {
      openCard(kanbanCardById(next, id));
    }).catch(err => { if (!cancelled) setStatus(err.message); });
    return () => { cancelled = true; };
  }, [cardRequest, projectId, setStatus]);
  useEffect(() => {
    if (!draft && !subagentView) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      setDraft(null);
      setSubagentView(null);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [draft, subagentView]);
  useEffect(() => {
    if (!cardMenu) return;
    const close = (event: Event) => {
      const target = event.target as Element | null;
      if (target?.closest('.session-context-menu')) return;
      setCardMenu(null);
    };
    window.addEventListener('pointerdown', close);
    return () => window.removeEventListener('pointerdown', close);
  }, [cardMenu]);
  useEffect(() => {
    if (!tagMenuOpen) return;
    const close = (event: Event) => {
      const target = event.target as Node | null;
      if (target && tagMenuRef.current?.contains(target)) return;
      setTagMenuOpen(false);
    };
    window.addEventListener('pointerdown', close);
    return () => window.removeEventListener('pointerdown', close);
  }, [tagMenuOpen]);
  useEffect(() => { setSelectedTags([]); setTagMenuOpen(false); }, [projectId]);

  const saveDraft = async () => {
    if (!draft || !projectId) return;
    const payload = { title: draft.title, body: draft.body, tags: kanbanAddTag(draft.tags, tagInput), status: draft.status };
    const saved = draft.id
      ? await kanbanJson(`/kanban/cards/${draft.id}`, { method: 'PATCH', body: JSON.stringify(payload) })
      : await kanbanJson(`/kanban/projects/${projectId}/cards`, { method: 'POST', body: JSON.stringify(payload) });
    if (saved?.id) {
      const previous = kanbanCardById(kanbanBoardSnapshot(projectId), saved.id);
      const card = { ...previous, ...saved, id: saved.id, title: draft.title, body: draft.body, tags: payload.tags, status: draft.status } as KanbanCard;
      applyKanbanBoardEvent(JSON.stringify({ kind: 'board', project_id: projectId, cards: [card], removed_ids: [], columns: {} }));
    }
    setDraft(null);
    await loadKanbanProjects(projectId);
    bumpKanbanHistory();
  };

  const deleteCard = async (id: string) => {
    setCardMenu(null);
    if (!await requestConfirm(t('kanban.delete'), t('kanban.deleteConfirm'), true)) return;
    await kanbanJson(`/kanban/cards/${id}`, { method: 'DELETE' });
    applyKanbanBoardEvent(JSON.stringify({ kind: 'board', project_id: projectId, cards: [], removed_ids: [id], columns: {} }));
    if (draft?.id === id) setDraft(null);
    if (projectId) {
      await loadKanbanProjects(projectId);
      bumpKanbanHistory();
    }
  };
  const loadCardDelegation = async (saId: string) => {
    setCardMenu(null);
    setCardNotice('');
    if (!saId) throw new Error(t('kanban.delegationMissing'));
    return kanbanJson(kanbanDelegationUrl(saId)) as Promise<{ session_id?: string; subagent_session_id?: string; subagent_running?: boolean }>;
  };
  const openCardSession = async (saId: string) => {
    try {
      const link = await loadCardDelegation(saId);
      if (!link.session_id) throw new Error(t('kanban.delegationMissing'));
      if (pushHashRoute(window.history, window.location.hash, { mode: 'chat', sessionId: link.session_id })) {
        window.dispatchEvent(new PopStateEvent('popstate'));
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : '';
      setCardNotice(!message || message === 'delegation not found' ? t('kanban.delegationMissing') : message);
    }
  };
  const openCardSubagent = async (saId: string) => {
    try {
      const link = await loadCardDelegation(saId);
      if (!link.session_id) throw new Error(t('kanban.delegationMissing'));
      setSubagentView({ sessionId: link.session_id, focusSessionId: link.subagent_session_id || undefined });
    } catch (err) {
      const message = err instanceof Error ? err.message : '';
      setCardNotice(!message || message === 'delegation not found' ? t('kanban.delegationMissing') : message);
    }
  };

  const onPointerUp = async (event: PointerEvent) => {
    if (!dragging) return;
    const cardId = dragging;
    const moved = dragOrigin.current.moved;
    setDragging(null);
    setDragOffset({ x: 0, y: 0 });
    setDropStatus(null);
    if (!moved) return;
    const rects = columnRects();
    const status = kanbanColumnFromRects(event.clientX, event.clientY, rects) as KanbanStatus | null;
    const column = rects.find(item => item.status === status)?.node;
    if (!status || !column) return;
    const cards = [...column.querySelectorAll<HTMLElement>('[data-card-id]')].map(node => {
      const rect = node.getBoundingClientRect();
      return { id: node.dataset.cardId || '', top: rect.top, height: rect.height };
    }).filter(item => item.id && item.id !== cardId);
    const beforeId = kanbanDropTarget(event.clientY, cards);
    const previous = columns;
    const next = applyKanbanDrop(columns, { cardId, status, beforeId });
    setColumns(next);
    const ids = (next[status] ?? []).map(card => card.id);
    const persisted = await kanbanColumnsAfterPersist(previous, next, () => kanbanJson(`/kanban/cards/${cardId}`, { method: 'PATCH', body: JSON.stringify({ status, ids }) }));
    setColumns(persisted.columns);
    if (persisted.error) setStatus(persisted.error);
    else {
      await loadKanbanProjects(projectId);
      bumpKanbanHistory();
    }
  };
  const onResizeDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    const sheet = event.currentTarget.parentElement?.getBoundingClientRect();
    if (!sheet) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    resizeRef.current = { pointerId: event.pointerId, right: sheet.right };
  };
  const onResizeMove = (event: PointerEvent<HTMLButtonElement>) => {
    const active = resizeRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const next = kanbanSheetWidthFromPointer(event.clientX, active.right);
    sheetWidthRef.current = next;
    setSheetWidth(next);
  };
  const onResizeUp = (event: PointerEvent<HTMLButtonElement>) => {
    if (resizeRef.current?.pointerId !== event.pointerId) return;
    resizeRef.current = null;
    localStorage.setItem('kanbanSheetWidth', String(sheetWidthRef.current));
  };
  const onResizeKey = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    const next = kanbanSheetWidthFromKey(sheetWidth, event.key);
    if (next === sheetWidth) return;
    event.preventDefault();
    sheetWidthRef.current = next;
    setSheetWidth(next);
    localStorage.setItem('kanbanSheetWidth', String(next));
  };
  const toggleTag = (tag: string) => {
    const key = tag.toLowerCase();
    setSelectedTags(current => current.some(item => item.toLowerCase() === key) ? current.filter(item => item.toLowerCase() !== key) : [...current, tag]);
  };
  const boardTags = kanbanBoardTags(Object.values(columns).flat());
  const cardQuery = { title: titleQuery, tags: selectedTags };
  const addDraftTag = () => {
    if (!draft) return;
    setDraft({ ...draft, tags: kanbanAddTag(draft.tags, tagInput) });
    setTagInput('');
  };

  return <main className={`main-panel kanban-main${draft || subagentView ? ' has-sheet' : ''}`} style={{ '--kanban-sheet-width': `${sheetWidth}px` } as CSSProperties} onPointerUp={onPointerUp}>
    <header className="chat-header">
      {drawer}
      <div><h1>{t('nav.kanban')}</h1></div>
      <div className="kanban-toolbar">
        <button type="button" aria-pressed={!historyChrome.collapsed} onClick={() => setKanbanHistoryCollapsed(!historyChrome.collapsed)}>{t('kanban.history')}</button>
        <button type="button" onClick={() => { setTagInput(''); setDraft({ title: '', body: '', tags: [], status: 'todo' }); }}>{t('kanban.newCard')}</button>
      </div>
    </header>
    <div className="kanban-workspace">
    <div className="kanban-stage">
      <div className="kanban-filters">
        <input aria-label={t('kanban.searchTitle')} placeholder={t('kanban.searchTitle')} value={titleQuery} onChange={event => setTitleQuery(event.target.value)} />
        <div className="kanban-tag-filter" ref={tagMenuRef}>
          <button type="button" className="kanban-tag-trigger" aria-haspopup="listbox" aria-expanded={tagMenuOpen} onClick={() => setTagMenuOpen(open => !open)}>{selectedTags.length ? selectedTags.join('、') : t('kanban.searchTag')}</button>
          {tagMenuOpen && <div className="kanban-tag-menu" role="listbox" aria-multiselectable="true" aria-label={t('kanban.searchTag')}>
            {boardTags.length === 0 ? <span className="kanban-tag-empty">{t('kanban.noTags')}</span> : boardTags.map(tag => <button type="button" role="option" key={tag} aria-selected={selectedTags.some(item => item.toLowerCase() === tag.toLowerCase())} aria-pressed={selectedTags.some(item => item.toLowerCase() === tag.toLowerCase())} onClick={() => toggleTag(tag)}>{tag}</button>)}
          </div>}
        </div>
      </div>
      <div className="kanban-board-wrap">
      <section className="kanban-board" aria-label={t('nav.kanban')}>
        {KANBAN_STATUSES.map(status => <div key={status} className={dropStatus === status ? 'kanban-column is-drop' : 'kanban-column'} data-status={status}>
          <div className="kanban-column-head">
            <span className="kanban-dot" data-status={status} />
            <h2>{kanbanStatusLabel(status)}</h2>
            <span className="kanban-count">{(columns[status] ?? []).filter(card => kanbanCardMatches(card, cardQuery)).length}</span>
            <button type="button" className="kanban-add" aria-label={t('kanban.newCard')} onClick={() => { setTagInput(''); setDraft({ title: '', body: '', tags: [], status }); }}>+</button>
          </div>
          {(columns[status] ?? []).filter(card => kanbanCardMatches(card, cardQuery)).map(card => {
            const face = kanbanCardFace(card);
            const saId = kanbanCardSaId(card);
            return <article key={card.id} className={dragging === card.id ? 'kanban-card is-dragging' : 'kanban-card'} data-card-id={card.id} style={dragging === card.id ? { transform: `translate(${dragOffset.x}px, ${dragOffset.y}px)` } : undefined} onPointerDown={event => {
              if (event.button !== 0) return;
              dragOrigin.current = { x: event.clientX, y: event.clientY, moved: false };
              if (!kanbanPointerDrags(event.pointerType)) return;
              setDragging(card.id);
              setDragOffset({ x: 0, y: 0 });
              event.currentTarget.setPointerCapture(event.pointerId);
            }} onPointerMove={event => {
              if (!kanbanPointerDrags(event.pointerType)) {
                if (kanbanDragMoved(dragOrigin.current, { x: event.clientX, y: event.clientY })) dragOrigin.current.moved = true;
                return;
              }
              if (dragging !== card.id) return;
              if (kanbanDragMoved(dragOrigin.current, { x: event.clientX, y: event.clientY })) dragOrigin.current.moved = true;
              if (!dragOrigin.current.moved) return;
              setDragOffset({ x: event.clientX - dragOrigin.current.x, y: event.clientY - dragOrigin.current.y });
              setDropStatus(kanbanColumnFromRects(event.clientX, event.clientY, columnRects()));
            }} onClick={() => { if (!kanbanDragOpensEditor(dragOrigin.current.moved)) { dragOrigin.current.moved = false; return; } setTagInput(''); setDraft({ ...kanbanEditorDraft(card), id: card.id }); }} onContextMenu={event => { event.preventDefault(); setCardMenu({ x: event.clientX, y: event.clientY, id: card.id, saId: kanbanCardSaId(card) || '' }); }}>
              <span className="kanban-key">{card.id}</span>
              <strong>{face.title}</strong>
              {saId ? <span className="kanban-sa">{saId}</span> : null}
              {face.tags.length > 0 && <div className="kanban-tags">{face.tags.map(tag => <button type="button" key={tag} className="kanban-tag" data-tone={kanbanTagTone(tag)} onPointerDown={event => event.stopPropagation()} onClick={event => { event.stopPropagation(); toggleTag(tag); }}>{tag}</button>)}</div>}
            </article>;
          })}
        </div>)}
      </section>
      {draft && <form className="kanban-sheet" role="dialog" aria-modal="true" aria-label={t('kanban.editor')} style={{ '--kanban-sheet-width': `${sheetWidth}px` } as CSSProperties} onSubmit={event => { event.preventDefault(); saveDraft().catch(err => setStatus(err.message)); }}>
        <button type="button" className="kanban-sheet-resize" role="separator" aria-orientation="vertical" aria-label={t('kanban.resize')} aria-valuemin={KANBAN_SHEET_MIN} aria-valuemax={KANBAN_SHEET_MAX} aria-valuenow={sheetWidth} onPointerDown={onResizeDown} onPointerMove={onResizeMove} onPointerUp={onResizeUp} onKeyDown={onResizeKey} />
        <div className="kanban-sheet-head">
          <strong>{draft.id ? draft.id : t('kanban.newCard')}</strong>
          <button type="button" aria-label={t('dialog.cancel')} onClick={() => setDraft(null)}>×</button>
        </div>
        <label><span>{t('kanban.field.title')}</span><input value={draft.title} onChange={event => setDraft({ ...draft, title: event.target.value })} /></label>
        <label><span>{t('kanban.field.body')}</span><textarea value={draft.body} onChange={event => setDraft({ ...draft, body: event.target.value })} /></label>
        <div className="kanban-tag-field"><span>{t('kanban.field.tags')}</span><div className="kanban-tag-editor">{draft.tags.map(tag => <span key={tag} className="kanban-tag" data-tone={kanbanTagTone(tag)}>{tag}<button type="button" aria-label={t('kanban.removeTag')} onClick={() => setDraft({ ...draft, tags: kanbanRemoveTag(draft.tags, tag) })}>×</button></span>)}<input aria-label={t('kanban.addTag')} placeholder={t('kanban.addTag')} value={tagInput} onChange={event => setTagInput(event.target.value)} onKeyDown={event => { if (event.key !== 'Enter' && event.key !== ',') return; event.preventDefault(); addDraftTag(); }} /></div></div>
        <label><span>{t('kanban.field.status')}</span><select value={draft.status} onChange={event => setDraft({ ...draft, status: event.target.value as KanbanStatus })}>
          {KANBAN_STATUSES.map(status => <option key={status} value={status}>{kanbanStatusLabel(status)}</option>)}
        </select></label>
        <div className="kanban-sheet-actions">
          <button type="button" onClick={() => setDraft(null)}>{t('dialog.cancel')}</button>
          <button type="submit">{t('dialog.save')}</button>
        </div>
      </form>}
      {subagentView && <aside className="kanban-sheet kanban-subagent-sheet" role="dialog" aria-label={t('subagents.title')} style={{ '--kanban-sheet-width': `${sheetWidth}px` } as CSSProperties}>
        <button type="button" className="kanban-sheet-resize" role="separator" aria-orientation="vertical" aria-label={t('kanban.resize')} aria-valuemin={KANBAN_SHEET_MIN} aria-valuemax={KANBAN_SHEET_MAX} aria-valuenow={sheetWidth} onPointerDown={onResizeDown} onPointerMove={onResizeMove} onPointerUp={onResizeUp} onKeyDown={onResizeKey} />
        <div className="kanban-sheet-head">
          <strong>{t('subagents.title')}</strong>
          <button type="button" aria-label={t('dialog.cancel')} onClick={() => setSubagentView(null)}>×</button>
        </div>
        <SubagentProgressStack sessionId={subagentView.sessionId} beforeTime={undefined} showReasoning showToolCalls compact={false} collapseToken={0} focusSessionId={subagentView.focusSessionId} showGoal={false} />
      </aside>}
      </div>
    </div>
    </div>
    {cardMenu && <div className="session-context-menu" role="menu" style={{ left: cardMenu.x, top: cardMenu.y }} onContextMenu={event => event.preventDefault()}>
      <button type="button" role="menuitem" onClick={() => { void openCardSession(cardMenu.saId); }}><MessageSquare /> {t('kanban.viewSession')}</button>
      <button type="button" role="menuitem" onClick={() => { void openCardSubagent(cardMenu.saId); }}><Bot /> {t('kanban.viewSubagent')}</button>
      <button type="button" role="menuitem" className="danger" onClick={() => deleteCard(cardMenu.id).catch(err => setStatus(err.message))}><Trash2 /> {t('kanban.delete')}</button>
    </div>}
    {cardNotice && createPortal(<div className="dialog-backdrop" onClick={() => setCardNotice('')}>
      <div className="dialog-card" role="alertdialog" aria-label={cardNotice} onClick={event => event.stopPropagation()}>
        <p>{cardNotice}</p>
        <div className="dialog-actions"><button type="button" onClick={() => setCardNotice('')}>{t('dialog.cancel')}</button></div>
      </div>
    </div>, document.body)}
  </main>;
}
