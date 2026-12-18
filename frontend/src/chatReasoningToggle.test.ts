import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const app = () => [readFileSync(new URL('./App.tsx', import.meta.url), 'utf8'), readFileSync(new URL('./ChatTranscript.tsx', import.meta.url), 'utf8'), readFileSync(new URL('./chatMessage.ts', import.meta.url), 'utf8')].join('\n');
const css = () => readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
function cssRule(styles: string, selector: string) {
  const start = styles.indexOf(`${selector}{`);
  if (start < 0) return '';
  const end = styles.indexOf('}', start);
  return end >= 0 ? styles.slice(start, end + 1) : '';
}

describe('chat reasoning display toggle', () => {
  test('history shows reasoning by default and the toggle remains session-only', () => {
    const source = app();
    expect(source).toContain('const [showReasoning, setShowReasoning] = useState(true);');

  });

  test('composer has one details control for reasoning, tool calls, and compact mode', () => {
    const source = app();
    expect(source).toContain("showReasoning={showReasoning}");
    expect(source).toContain("showToolCalls={showToolCalls}");
    expect(source).toContain('function ComposerDetailsControl');
    expect(source).toContain('onToggleReasoning={toggleReasoningVisibility}');
    expect(source).toContain('onToggleToolCalls={toggleToolCallVisibility}');
    expect(source).toContain('onToggleCompact={() => props.setDesktopCompactMessages(!props.desktopCompactMessages)}');
    expect(source).toContain('className="composer-details-options"');
    expect(source).toContain('role="menuitemcheckbox"');
  });

  test('assistant messages render reasoning only when the toggle is enabled', () => {
    const source = app();
    expect(source).toContain("<MessageView message={item.message} showReasoning={showReasoning} assistantName={assistantName} />");
    expect(source).toContain("message.reasoning && showReasoning");
    expect(source).toContain("<details className=\"msg-reasoning msg-reasoning-collapsed\"");

  });

  test('assistant reasoning is rendered before the response body', () => {
    const source = app();
    const reasoningIndex = source.indexOf('{message.reasoning && showReasoning && <details className="msg-reasoning msg-reasoning-collapsed"');
    const responseBodyIndex = source.indexOf('<div className="msg-body">', reasoningIndex);
    expect(reasoningIndex).toBeGreaterThan(-1);
    expect(responseBodyIndex).toBeGreaterThan(reasoningIndex);
  });

  test('desktop reasoning disclosure leaves space before the following response body', () => {
    const styles = css();
    expect(styles).toContain('@media(min-width:761px){.msg-reasoning{margin-bottom:8px}}');

  });

  test('pre-tool assistant text stays visible but its thinking block summary says completed thinking with elapsed time', () => {
    const source = app();
    const styles = css();
    const i18n = readFileSync(new URL('./i18n.ts', import.meta.url), 'utf8');
    expect(source).toContain('function reasoningSummaryLabel(message: ChatMessage): string');
    expect(source).toContain("const reasoningSummary = reasoningSummaryLabel(message);");
    // Reasoning is Markdown: the body is an md-content node, never a <pre>.
    expect(source).toContain("<details className=\"msg-reasoning msg-reasoning-collapsed\" aria-label={reasoningSummary}><summary><span className=\"reasoning-chevron\"><ChevronRight /></span> <span>{reasoningSummary}</span></summary><div className=\"md-content msg-reasoning-body\" dangerouslySetInnerHTML={{ __html: markdownText(message.reasoning) }} /></details>");
    expect(source).not.toContain("<pre>{message.reasoning}</pre>");

    expect(i18n).toContain("'chat.reasoned'");
    expect(i18n).toContain("'zh-CN': '已思考'");
    expect(styles).toContain('.msg-reasoning>summary');
    expect(styles).toContain('.reasoning-chevron{display:inline-grid;place-items:center;width:15px;height:15px;color:var(--muted);transition:transform .15s ease;flex:0 0 auto}');
    expect(styles).toContain('.reasoning-chevron svg{width:15px;height:15px}');
    expect(styles).toContain('.msg-reasoning[open] .reasoning-chevron{transform:rotate(90deg)}');
    expect(styles).toContain('.msg-reasoning-collapsed:not([open]) .msg-reasoning-body{display:none}');
  });

  test('composer has a session-only tool-call visibility toggle that defaults visible', () => {
    const source = app();
    const i18n = readFileSync(new URL('./i18n.ts', import.meta.url), 'utf8');
    expect(source).toContain('const [showToolCalls, setShowToolCalls] = useState(true);');

    expect(source).toContain("showToolCalls={showToolCalls}");
    expect(source).toContain("setShowToolCalls={setShowToolCalls}");
    expect(source).toContain('function ComposerDetailsControl');
    expect(source).toContain('onToggleToolCalls={toggleToolCallVisibility}');
    expect(source).toContain('role="menuitemcheckbox"');
    expect(source).toContain('className="composer-details-options"');
    expect(i18n).toContain("'chat.showToolCalls'");
    expect(i18n).toContain("'chat.hideToolCalls'");
  });

  test('assistant message title uses the responding model name instead of generic Hermes Agent', () => {
    const source = app();
    expect(source).toContain('structuredContent?: { value: unknown }');
    expect(source).toContain('model?: string; provider?: string;');
    expect(source).toContain("function messageRoleName(message: ChatMessage, assistantName?: string) { return message.role === 'assistant' ? (message.model || assistantName || 'Hermes Agent') : roleName(message.role); }");
    expect(source).toContain("const assistantMsg: ChatMessage = { id: assistantId, role: 'assistant', content: '', pending: true, timestamp: Date.now() / 1000, model: sessionModel, provider: sessionProvider };");
    expect(source).toContain('const senderLabel = messageSenderLabel(message, assistantName);');
    expect(source).toContain('className="msg-sender-name"');
  });

  test('assistant reasoning fold matches the turn detail bar and indent', () => {
    const styles = css();
    const radius = styles.lastIndexOf('.msg-reasoning{border-radius:var(--radius-sm)}');
    const aligned = styles.lastIndexOf('.chat-main-panel .msg-row.assistant>.msg-content>.msg-reasoning{');
    expect(aligned).toBeGreaterThan(radius);
    expect(styles).toContain('.chat-main-panel .msg-row.assistant>.msg-content>.msg-reasoning{box-sizing:border-box;border:0;border-radius:var(--radius-md);background:transparent;padding:0;margin-top:2px}');
    expect(styles).toContain('.chat-main-panel .msg-row.assistant>.msg-content>.msg-reasoning>.msg-reasoning-body{padding:8px 10px 10px}');
    expect(styles).toContain('@media(min-width:761px){.chat-main-panel:not(.desktop-compact-chat) .turn-detail-group{box-sizing:border-box;width:calc(100% - 30px);margin-left:15px;margin-right:15px}}');
    expect(styles).toContain('.chat-main-panel .turn-detail-body .msg-reasoning{border:0;background:transparent}');
    expect(styles).toContain('.chat-main-panel .msg-row.assistant>.msg-content>.msg-reasoning>summary{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:10px;min-height:32px;padding:7px 12px;cursor:pointer;color:var(--muted);font-size:12px;font-weight:500;letter-spacing:0;text-transform:none;line-height:1.3;border:0;border-radius:var(--radius-md);background:color-mix(in srgb,var(--tool-surface) 78%,transparent)}');
    expect(styles).toContain('.chat-main-panel .msg-row.assistant>.msg-content>.msg-reasoning>summary>.reasoning-chevron{grid-column:2;grid-row:1;justify-self:end}');
    expect(styles).toContain('.chat-main-panel .msg-row.assistant>.msg-content>.msg-reasoning>summary>span:last-child{grid-column:1;grid-row:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}');
    expect(styles).toContain('.chat-main-panel .msg-row.assistant>.msg-content>.msg-reasoning[open]>summary{color:var(--info);background:color-mix(in srgb,var(--info) 10%,var(--tool-surface));border-radius:var(--radius-md) var(--radius-md) 0 0}');
  });

  test('reasoning frame uses the small interface radius', () => {
    const styles = css();
    const originalRadius = styles.lastIndexOf('.msg-reasoning{margin-top:10px;');
    const reducedRadius = styles.lastIndexOf('.msg-reasoning{border-radius:var(--radius-sm)}');
    expect(originalRadius).toBeGreaterThan(-1);
    expect(reducedRadius).toBeGreaterThan(originalRadius);
  });

  test('reasoning block and toggle have compact themed styles', () => {
    const styles = css();
    expect(styles).toContain('.composer-view-toggle{box-sizing:border-box;width:38px;height:38px;min-width:38px;max-width:38px;justify-content:center;padding:0;flex:0 0 38px}');
    expect(styles).toContain('.reasoning-view-toggle.active,.tool-call-view-toggle.active');
    expect(styles).toContain('.msg-reasoning');
    expect(styles).toContain('.msg-reasoning-body');

    expect(cssRule(styles, '.msg-reasoning')).toContain('var(--surface-2)');
  });
});
