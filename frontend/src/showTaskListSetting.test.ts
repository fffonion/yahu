import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const app = () => readFileSync(new URL('./App.tsx', import.meta.url), 'utf8');
const card = () => readFileSync(new URL('./SubagentProgressCard.tsx', import.meta.url), 'utf8');
const progress = () => readFileSync(new URL('./subagentProgress.ts', import.meta.url), 'utf8');
const i18n = () => readFileSync(new URL('./i18n.ts', import.meta.url), 'utf8');

describe('show task list setting', () => {
  test('defaults on, persists, and is exposed in settings', () => {
    const source = app();
    const translations = i18n();
    expect(source).toContain("const SHOW_TASK_LIST_KEY = 'showTaskList'");
    expect(source).toContain("function readShowTaskList() { return localStorage.getItem(SHOW_TASK_LIST_KEY) !== '0'; }");
    expect(source).toContain('const [showTaskList, setShowTaskList] = useState(readShowTaskList);');
    expect(source).toContain("localStorage.setItem(SHOW_TASK_LIST_KEY, showTaskList ? '1' : '0')");
    expect(source).toContain('showTaskList={showTaskList}');
    expect(source).toContain('setShowTaskList={setShowTaskList}');
    expect(source).toContain("<span>{t('settings.showTaskList')}</span>");
    expect(source).toContain("value={props.showTaskList ? 'on' : 'off'}");
    expect(source).toContain("props.setShowTaskList(e.target.value === 'on')");
    expect(translations).toContain("'settings.showTaskList'");
  });

  test('chat passes the switch into the stack and hides only the task list when off', () => {
    const source = app();
    const cardSource = card();
    expect(source).toContain('showTaskList={props.showTaskList}');
    expect(source).toContain('showTaskList={showTaskList}');
    expect(cardSource).toContain('{showGoal && goal && <SubagentGoalPanel');
    expect(cardSource).not.toContain('showTaskList && goal && <SubagentGoalPanel');
    expect(cardSource).toContain('{showTaskList && sessionTodos.length > 0 && <SubagentPlanPanel');
  });

  test('urls carry the todos flag so the backend can skip todo queries', () => {
    const cardSource = card();
    const progressSource = progress();
    expect(progressSource).toContain('subagentWebSocketUrl(location: WebSocketLocation, sessionId: string, includeTodos = true)');
    expect(progressSource).toContain("todos=${includeTodos ? '1' : '0'}");
    expect(progressSource).toContain('subagentSnapshotUrl(sessionId: string, beforeTime: number, includeTodos = true)');
    expect(cardSource).toContain('subagentWebSocketUrl(window.location, sessionId, showTaskList)');
    expect(cardSource).toContain('fetch(subagentSnapshotUrl(sessionId, beforeTime, showTaskList)');
  });
});
