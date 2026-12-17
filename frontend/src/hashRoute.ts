export type HashRoute =
  | { mode: 'chat'; sessionId?: string }
  | { mode: 'cron'; jobId?: string }
  | { mode: 'images'; imageFilename?: string }
  | { mode: 'workspace'; workspaceKind?: 'file' | 'folder'; workspacePath?: string }
  | { mode: 'skills'; skillName?: string }
  | { mode: 'insights' }
  | { mode: 'usage' }
  | { mode: 'memory' }
  | { mode: 'terminal'; cwd?: string }
  | { mode: 'settings' }
  | { mode: 'kanban'; projectId?: string };

const decodePart = (value = '') => {
  try { return decodeURIComponent(value); }
  catch { return value; }
};

const encodePart = (value: string) => encodeURIComponent(value);

export function parseHashRoute(hash: string): HashRoute {
  const raw = (hash || '').replace(/^#\/?/, '').replace(/^\//, '');
  const [mode, kind, rest] = raw.split('/');
  if (mode === 'chat') return { mode: 'chat', sessionId: kind ? decodePart(kind) : undefined };
  if (mode === 'cron') return { mode: 'cron', jobId: kind ? decodePart(kind) : undefined };
  if (mode === 'images') return { mode: 'images', imageFilename: kind ? decodePart(kind) : undefined };
  if (mode === 'workspace') {
    if (kind === 'file' || kind === 'folder') return { mode: 'workspace', workspaceKind: kind, workspacePath: rest ? decodePart(rest) : '' };
    return { mode: 'workspace' };
  }
  if (mode === 'memory') return { mode: 'memory' };
  if (mode === 'insights') return { mode: 'insights' };
  if (mode === 'usage') return { mode: 'usage' };
  if (mode === 'terminal') return { mode: 'terminal', cwd: kind ? decodePart(kind) : undefined };
  if (mode === 'skills') {
    if (kind) return { mode: 'skills', skillName: decodePart(kind) };
    return { mode: 'skills' };
  }
  if (mode === 'settings') return { mode: 'settings' };
  if (mode === 'kanban') return { mode: 'kanban', projectId: kind ? decodePart(kind) : undefined };
  return { mode: 'chat' };
}

export function getCurrentHashRoute(): HashRoute {
  return parseHashRoute(globalThis.location?.hash || '');
}

export function buildHashRoute(route: HashRoute): string {
  if (route.mode === 'chat') return route.sessionId ? `#/chat/${encodePart(route.sessionId)}` : '#/chat';
  if (route.mode === 'cron') return route.jobId ? `#/cron/${encodePart(route.jobId)}` : '#/cron';
  if (route.mode === 'images') return route.imageFilename ? `#/images/${encodePart(route.imageFilename)}` : '#/images';
  if (route.mode === 'workspace') {
    if (route.workspaceKind && route.workspacePath !== undefined) return `#/workspace/${route.workspaceKind}/${encodePart(route.workspacePath)}`;
    return '#/workspace';
  }
  if (route.mode === 'skills') return route.skillName ? `#/skills/${encodePart(route.skillName)}` : '#/skills';
  if (route.mode === 'terminal') return route.cwd ? `#/terminal/${encodePart(route.cwd)}` : '#/terminal';
  if (route.mode === 'kanban') return route.projectId ? `#/kanban/${encodePart(route.projectId)}` : '#/kanban';
  return `#/${route.mode}`;
}

type HashHistory = Pick<History, 'pushState' | 'replaceState'>;

export function pushHashRoute(history: HashHistory, currentHash: string, route: HashRoute): boolean {
  return writeHash(history, 'pushState', currentHash, route);
}

export function replaceHashRoute(history: HashHistory, currentHash: string, route: HashRoute): boolean {
  return writeHash(history, 'replaceState', currentHash, route);
}

function writeHash(history: HashHistory, method: 'pushState' | 'replaceState', currentHash: string, route: HashRoute) {
  const nextHash = buildHashRoute(route);
  if (currentHash === nextHash) return false;
  history[method]({ yahuRoute: route }, '', nextHash);
  return true;
}
