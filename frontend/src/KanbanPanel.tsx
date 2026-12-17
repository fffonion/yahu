import { useEffect, useRef, useState, useSyncExternalStore, type PointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Kanban, Plus, Trash2 } from 'lucide-react';
import { t } from './i18n';
import {
  KANBAN_STATUSES,
  applyKanbanDrop,
  kanbanCardFace,
  kanbanCardKey,
  kanbanColumnFromRects,
  kanbanColumnsAfterPersist,
  kanbanCreatedProject,
  kanbanDragMoved,
  kanbanDragOpensEditor,
  kanbanDropTarget,
  kanbanEditorDraft,
  kanbanSelectedProject,
  kanbanStatusLabel,
  kanbanTagsFromDraft,
  type KanbanCard,
  type KanbanColumns,
  type KanbanStatus,
} from './kanban';

type Project = { id: string; name: string };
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

export function KanbanSidebar({ setStatus, closeMobileSidebar, requestConfirm }: { setStatus: (value: string) => void; closeMobileSidebar: () => void; requestConfirm: (title: string, message: string, danger?: boolean) => Promise<boolean> }) {
  const { projects, projectId } = useKanbanSelection();
  const [projectMenu, setProjectMenu] = useState<{ x: number; y: number; id: string } | null>(null);
  useEffect(() => { loadKanbanProjects().catch(err => setStatus(err.message)); }, [setStatus]);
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
  };
  return <>
    <div className="cron-sidebar-head">
      <div><h2>{t('kanban.project')}</h2><p>{projects.length}</p></div>
      <button type="button" className="new-chat-btn" aria-label={t('kanban.newProject')} onClick={() => {
        const name = window.prompt(t('kanban.project'));
        if (!name) return;
        kanbanJson('/kanban/projects', { method: 'POST', body: JSON.stringify({ name }) }).then(body => {
          const created = kanbanCreatedProject(body);
          return created.reload ? loadKanbanProjects(created.id) : undefined;
        }).then(() => closeMobileSidebar()).catch(err => setStatus(err.message));
      }}><Plus size={16} /></button>
    </div>
    <div className="cron-sidebar-list" aria-label={t('kanban.project')}>
      {projects.map(project => <button type="button" key={project.id} className={`cron-sidebar-row ${project.id === projectId ? 'active' : ''}`} onClick={() => { publishSelection({ projects, projectId: project.id }); closeMobileSidebar(); }} onContextMenu={event => { event.preventDefault(); setProjectMenu({ x: event.clientX, y: event.clientY, id: project.id }); }}>
        <Kanban size={16} />
        <span className="session-text"><span className="session-title">{project.name}</span></span>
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

  const saveDraft = async () => {
    if (!draft || !projectId) return;
    const payload = { title: draft.title, body: draft.body, tags: kanbanTagsFromDraft(draft.tags), status: draft.status };
    if (draft.id) await kanbanJson(`/kanban/cards/${draft.id}`, { method: 'PATCH', body: JSON.stringify(payload) });
    else await kanbanJson(`/kanban/projects/${projectId}/cards`, { method: 'POST', body: JSON.stringify(payload) });
    setDraft(null);
    await loadBoard(projectId);
  };

  const deleteCard = async (id: string) => {
    setCardMenu(null);
    if (!await requestConfirm(t('kanban.delete'), t('kanban.deleteConfirm'), true)) return;
    await kanbanJson(`/kanban/cards/${id}`, { method: 'DELETE' });
    if (draft?.id === id) setDraft(null);
    if (projectId) await loadBoard(projectId);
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
  };

  return <main className={`main-panel kanban-main${draft ? ' has-sheet' : ''}`} onPointerUp={onPointerUp}>
    <header className="chat-header">
      {drawer}
      <div><h1>{t('nav.kanban')}</h1><span>{t('kanban.summary')}</span></div>
      <div className="kanban-toolbar">
        <button type="button" onClick={() => setDraft({ title: '', body: '', tags: '', status: 'todo' })}>{t('kanban.newCard')}</button>
      </div>
    </header>
    <div className="kanban-stage">
      <section className="kanban-board" aria-label={t('nav.kanban')}>
        {KANBAN_STATUSES.map(status => <div key={status} className={dropStatus === status ? 'kanban-column is-drop' : 'kanban-column'} data-status={status}>
          <div className="kanban-column-head">
            <span className="kanban-dot" data-status={status} />
            <h2>{kanbanStatusLabel(status)}</h2>
            <span className="kanban-count">{(columns[status] ?? []).length}</span>
            <button type="button" className="kanban-add" aria-label={t('kanban.newCard')} onClick={() => setDraft({ title: '', body: '', tags: '', status })}>+</button>
          </div>
          {(columns[status] ?? []).map(card => {
            const face = kanbanCardFace(card);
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
            }} onClick={() => { if (!kanbanDragOpensEditor(dragOrigin.current.moved)) { dragOrigin.current.moved = false; return; } setDraft({ ...kanbanEditorDraft(card), id: card.id }); }} onContextMenu={event => { event.preventDefault(); setCardMenu({ x: event.clientX, y: event.clientY, id: card.id }); }}>
              <span className="kanban-key">{kanbanCardKey(card.id)}</span>
              <strong>{face.title}</strong>
              {face.tags.length > 0 && <div className="kanban-tags">{face.tags.map(tag => <span key={tag}>{tag}</span>)}</div>}
            </article>;
          })}
        </div>)}
      </section>
      {draft && <form className="kanban-sheet" role="dialog" aria-modal="true" aria-label={t('kanban.editor')} onSubmit={event => { event.preventDefault(); saveDraft().catch(err => setStatus(err.message)); }}>
        <div className="kanban-sheet-head">
          <strong>{draft.id ? kanbanCardKey(draft.id) : t('kanban.newCard')}</strong>
          <button type="button" aria-label={t('dialog.cancel')} onClick={() => setDraft(null)}>×</button>
        </div>
        <label><span>{t('kanban.field.title')}</span><input value={draft.title} onChange={event => setDraft({ ...draft, title: event.target.value })} /></label>
        <label><span>{t('kanban.field.body')}</span><textarea value={draft.body} onChange={event => setDraft({ ...draft, body: event.target.value })} /></label>
        <label><span>{t('kanban.field.tags')}</span><input value={draft.tags} onChange={event => setDraft({ ...draft, tags: event.target.value })} /></label>
        <label><span>{t('kanban.field.status')}</span><select value={draft.status} onChange={event => setDraft({ ...draft, status: event.target.value as KanbanStatus })}>
          {KANBAN_STATUSES.map(status => <option key={status} value={status}>{kanbanStatusLabel(status)}</option>)}
        </select></label>
        <div className="kanban-sheet-actions">
          <button type="button" onClick={() => setDraft(null)}>{t('dialog.cancel')}</button>
          <button type="submit">{t('dialog.save')}</button>
        </div>
      </form>}
    </div>
    {cardMenu && <div className="session-context-menu" role="menu" style={{ left: cardMenu.x, top: cardMenu.y }} onContextMenu={event => event.preventDefault()}>
      <button type="button" role="menuitem" className="danger" onClick={() => deleteCard(cardMenu.id).catch(err => setStatus(err.message))}><Trash2 /> {t('kanban.delete')}</button>
    </div>}
  </main>;
}
