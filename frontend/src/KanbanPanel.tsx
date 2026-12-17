import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Columns3, Plus, Trash2 } from 'lucide-react';
import { t } from './i18n';
import {
  KANBAN_SHEET_MAX,
  KANBAN_SHEET_MIN,
  KANBAN_STATUSES,
  applyKanbanDrop,
  kanbanAddTag,
  kanbanBoardTags,
  kanbanCardFace,
  kanbanCardKey,
  kanbanCardMatches,
  kanbanCardSaId,
  kanbanColumnFromRects,
  kanbanColumnsAfterPersist,
  kanbanCreatedProject,
  kanbanDragMoved,
  kanbanDragOpensEditor,
  kanbanDropTarget,
  kanbanEditorDraft,
  kanbanRemoveTag,
  kanbanSelectedProject,
  kanbanSheetWidthFromKey,
  kanbanSheetWidthFromPointer,
  kanbanStatusLabel,
  kanbanTagTone,
  readKanbanSheetWidth,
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

export function KanbanSidebar({ setStatus, closeMobileSidebar, requestConfirm, routeProjectId = '', onProjectRoute }: { setStatus: (value: string) => void; closeMobileSidebar: () => void; requestConfirm: (title: string, message: string, danger?: boolean) => Promise<boolean>; routeProjectId?: string; onProjectRoute: (id: string, replace?: boolean) => void }) {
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
        <span className="session-text"><span className="session-title">{project.name}</span><span className="session-preview kanban-project-counts"><span className="kanban-count-pair"><i className="kanban-count-dot" data-status="todo" /><b>{project.todo ?? 0}</b></span><span className="kanban-count-pair"><i className={`kanban-count-dot${(project.in_progress ?? 0) > 0 ? ' is-live' : ''}`} data-status="in_progress" /><b>{project.in_progress ?? 0}</b></span><span className="kanban-count-pair"><i className="kanban-count-dot" data-status="in_review" /><b>{project.in_review ?? 0}</b></span></span></span>
      </button>)}
    </div>
    {projectMenu && createPortal(<div className="session-context-menu" role="menu" style={{ left: projectMenu.x, top: projectMenu.y }} onContextMenu={event => event.preventDefault()}>
      <button type="button" role="menuitem" className="danger" onClick={() => deleteProject(projectMenu.id).catch(err => setStatus(err.message))}><Trash2 /> {t('kanban.delete')}</button>
    </div>, document.body)}
  </>;
}

export function KanbanPanel({ setStatus, requestConfirm, drawer }: { setStatus: (value: string) => void; requestConfirm: (title: string, message: string, danger?: boolean) => Promise<boolean>; drawer?: ReactNode }) {
  const { projectId } = useKanbanSelection();
  const [columns, setColumns] = useState<KanbanColumns>({});
  const [draft, setDraft] = useState<Draft | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });
  const [dropStatus, setDropStatus] = useState<string | null>(null);
  const [cardMenu, setCardMenu] = useState<{ x: number; y: number; id: string } | null>(null);
  const [titleQuery, setTitleQuery] = useState('');
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [tagMenuOpen, setTagMenuOpen] = useState(false);
  const [tagInput, setTagInput] = useState('');
  const [sheetWidth, setSheetWidth] = useState(() => readKanbanSheetWidth(localStorage.getItem('kanbanSheetWidth')));
  const tagMenuRef = useRef<HTMLDivElement>(null);
  const sheetWidthRef = useRef(sheetWidth);
  const resizeRef = useRef<{ pointerId: number; right: number } | null>(null);
  const dragOrigin = useRef({ x: 0, y: 0, moved: false });

  const loadBoard = (id: string) => kanbanJson(`/kanban/projects/${id}`).then(body => {
    const next: KanbanColumns = {};
    for (const column of (body.columns || []) as { status: KanbanStatus; cards: KanbanCard[] }[]) next[column.status] = column.cards;
    setColumns(next);
  });

  useEffect(() => {
    if (!projectId) { setColumns({}); return; }
    loadBoard(projectId).catch(err => setStatus(err.message));
  }, [projectId, setStatus]);
  useEffect(() => {
    if (!draft) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      setDraft(null);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [draft]);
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
    if (draft.id) await kanbanJson(`/kanban/cards/${draft.id}`, { method: 'PATCH', body: JSON.stringify(payload) });
    else await kanbanJson(`/kanban/projects/${projectId}/cards`, { method: 'POST', body: JSON.stringify(payload) });
    setDraft(null);
    await loadBoard(projectId);
    await loadKanbanProjects(projectId);
  };

  const deleteCard = async (id: string) => {
    setCardMenu(null);
    if (!await requestConfirm(t('kanban.delete'), t('kanban.deleteConfirm'), true)) return;
    await kanbanJson(`/kanban/cards/${id}`, { method: 'DELETE' });
    if (draft?.id === id) setDraft(null);
    if (projectId) {
      await loadBoard(projectId);
      await loadKanbanProjects(projectId);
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
    else await loadKanbanProjects(projectId);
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

  return <main className={`main-panel kanban-main${draft ? ' has-sheet' : ''}`} onPointerUp={onPointerUp}>
    <header className="chat-header">
      {drawer}
      <div><h1>{t('nav.kanban')}</h1></div>
      <div className="kanban-toolbar">
        <button type="button" onClick={() => { setTagInput(''); setDraft({ title: '', body: '', tags: [], status: 'todo' }); }}>{t('kanban.newCard')}</button>
      </div>
    </header>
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
              setDragging(card.id);
              setDragOffset({ x: 0, y: 0 });
              event.currentTarget.setPointerCapture(event.pointerId);
            }} onPointerMove={event => {
              if (dragging !== card.id) return;
              if (kanbanDragMoved(dragOrigin.current, { x: event.clientX, y: event.clientY })) dragOrigin.current.moved = true;
              if (!dragOrigin.current.moved) return;
              setDragOffset({ x: event.clientX - dragOrigin.current.x, y: event.clientY - dragOrigin.current.y });
              setDropStatus(kanbanColumnFromRects(event.clientX, event.clientY, columnRects()));
            }} onClick={() => { if (!kanbanDragOpensEditor(dragOrigin.current.moved)) { dragOrigin.current.moved = false; return; } setTagInput(''); setDraft({ ...kanbanEditorDraft(card), id: card.id }); }} onContextMenu={event => { event.preventDefault(); setCardMenu({ x: event.clientX, y: event.clientY, id: card.id }); }}>
              <span className="kanban-key">{kanbanCardKey(card.id)}</span>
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
          <strong>{draft.id ? kanbanCardKey(draft.id) : t('kanban.newCard')}</strong>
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
      </div>
    </div>
    {cardMenu && <div className="session-context-menu" role="menu" style={{ left: cardMenu.x, top: cardMenu.y }} onContextMenu={event => event.preventDefault()}>
      <button type="button" role="menuitem" className="danger" onClick={() => deleteCard(cardMenu.id).catch(err => setStatus(err.message))}><Trash2 /> {t('kanban.delete')}</button>
    </div>}
  </main>;
}
