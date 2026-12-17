import { useCallback, useEffect, useRef, useState, type PointerEvent } from 'react';
import { t } from './i18n';
import {
  KANBAN_STATUSES,
  applyKanbanDrop,
  kanbanCardFace,
  kanbanCardKey,
  kanbanColumnAtPointer,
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

async function kanbanJson(url: string, init?: RequestInit) {
  const res = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...init });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error?.message || res.statusText);
  return body;
}

export function KanbanPanel({ setStatus }: { setStatus: (value: string) => void }) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState('');
  const [columns, setColumns] = useState<KanbanColumns>({});
  const [draft, setDraft] = useState<Draft | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const dragOrigin = useRef({ x: 0, y: 0, moved: false });

  const loadProjects = useCallback(async (prefer = '') => {
    const body = await kanbanJson('/kanban/projects');
    const next = body.projects as Project[];
    setProjects(next);
    setProjectId(current => kanbanSelectedProject(current, next, prefer));
  }, []);

  const loadBoard = useCallback(async (id: string) => {
    if (!id) return;
    const body = await kanbanJson(`/kanban/projects/${id}`);
    const next: KanbanColumns = {};
    for (const column of body.columns as { status: KanbanStatus; cards: KanbanCard[] }[]) next[column.status] = column.cards;
    setColumns(next);
  }, []);

  useEffect(() => { loadProjects().catch(err => setStatus(err.message)); }, [loadProjects, setStatus]);
  useEffect(() => { if (projectId) loadBoard(projectId).catch(err => setStatus(err.message)); }, [projectId, loadBoard, setStatus]);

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

  const saveDraft = async () => {
    if (!draft || !projectId) return;
    const payload = { title: draft.title, body: draft.body, tags: kanbanTagsFromDraft(draft.tags), status: draft.status };
    if (draft.id) await kanbanJson(`/kanban/cards/${draft.id}`, { method: 'PATCH', body: JSON.stringify(payload) });
    else await kanbanJson(`/kanban/projects/${projectId}/cards`, { method: 'POST', body: JSON.stringify(payload) });
    setDraft(null);
    await loadBoard(projectId);
  };

  const onPointerUp = async (event: PointerEvent) => {
    if (!dragging) return;
    const cardId = dragging;
    setDragging(null);
    const column = kanbanColumnAtPointer(event, (x, y) => document.elementFromPoint(x, y)) as HTMLElement | null;
    const status = column?.dataset.status as KanbanStatus | undefined;
    if (!status) return;
    const rects = [...column!.querySelectorAll<HTMLElement>('[data-card-id]')].map(node => {
      const rect = node.getBoundingClientRect();
      return { id: node.dataset.cardId || '', top: rect.top, height: rect.height };
    }).filter(item => item.id && item.id !== cardId);
    const beforeId = kanbanDropTarget(event.clientY, rects);
    const previous = columns;
    const next = applyKanbanDrop(columns, { cardId, status, beforeId });
    setColumns(next);
    const ids = (next[status] ?? []).map(card => card.id);
    const persisted = await kanbanColumnsAfterPersist(previous, next, () => kanbanJson(`/kanban/cards/${cardId}`, { method: 'PATCH', body: JSON.stringify({ status, ids }) }));
    setColumns(persisted.columns);
    if (persisted.error) setStatus(persisted.error);
  };

  return <main className={`main-panel kanban-main${draft ? ' has-sheet' : ''}`} onPointerUp={onPointerUp}>
    <header className="chat-header header-no-drawer">
      <div><h1>{t('nav.kanban')}</h1><span>{t('kanban.summary')}</span></div>
      <div className="kanban-toolbar">
        <select className="kanban-project" aria-label={t('kanban.project')} value={projectId} onChange={event => setProjectId(event.target.value)}>
          {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
        <button type="button" onClick={() => setDraft({ title: '', body: '', tags: '', status: 'todo' })}>{t('kanban.newCard')}</button>
        <button type="button" onClick={() => {
          const name = window.prompt(t('kanban.project'));
          if (!name) return;
          kanbanJson('/kanban/projects', { method: 'POST', body: JSON.stringify({ name }) }).then(body => {
            const created = kanbanCreatedProject(body);
            return created.reload ? loadProjects(created.id) : undefined;
          }).catch(err => setStatus(err.message));
        }}>{t('kanban.newProject')}</button>
      </div>
    </header>
    <div className="kanban-stage">
      <section className="kanban-board" aria-label={t('nav.kanban')}>
        {KANBAN_STATUSES.map(status => <div key={status} className="kanban-column" data-status={status}>
          <div className="kanban-column-head">
            <span className="kanban-dot" data-status={status} />
            <h2>{kanbanStatusLabel(status)}</h2>
            <span className="kanban-count">{(columns[status] ?? []).length}</span>
            <button type="button" className="kanban-add" aria-label={t('kanban.newCard')} onClick={() => setDraft({ title: '', body: '', tags: '', status })}>+</button>
          </div>
          {(columns[status] ?? []).map(card => {
            const face = kanbanCardFace(card);
            return <article key={card.id} className={dragging === card.id ? 'kanban-card is-dragging' : 'kanban-card'} data-card-id={card.id} onPointerDown={event => { dragOrigin.current = { x: event.clientX, y: event.clientY, moved: false }; setDragging(card.id); event.currentTarget.setPointerCapture(event.pointerId); }} onPointerMove={event => { if (kanbanDragMoved(dragOrigin.current, { x: event.clientX, y: event.clientY })) dragOrigin.current.moved = true; }} onClick={() => { if (!kanbanDragOpensEditor(dragOrigin.current.moved)) { dragOrigin.current.moved = false; return; } setDraft({ ...kanbanEditorDraft(card), id: card.id }); }}>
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
  </main>;
}
