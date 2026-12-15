import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';

const app = () => [readFileSync(new URL('./App.tsx', import.meta.url), 'utf8'), readFileSync(new URL('./ChatTranscript.tsx', import.meta.url), 'utf8'), readFileSync(new URL('./chatMessage.ts', import.meta.url), 'utf8')].join('\n');
const css = () => readFileSync(new URL('./styles.css', import.meta.url), 'utf8');

describe('chat context window meter', () => {
  test('desktop and mobile render only the measured last prompt for the current session', () => {
    const source = app();
    expect(source).toContain('body.last_prompt_tokens');
    expect(source).toContain('props.contextWindowSnapshot?.sessionId === props.activeSessionId');
    expect(source).toContain('<div className="mobile-chat-context"><ContextWindowMeter usage={contextWindowUsage} /></div>');
    expect(source).toContain('<div className="desktop-chat-context"><ContextWindowMeter usage={contextWindowUsage} /></div>');
    expect(source).not.toMatch(/estimate(?:DraftContext|ContextWindow)Tokens|roughTokenCount|exactContextWindowTokens|fallbackContextWindowForModel|body\.used/);
  });

  test('does not substitute estimates or a default limit for missing measurements', () => {
    const source = app();
    expect(source).toContain("typeof body.last_prompt_tokens === 'number'");
    expect(source).toContain("typeof body.context_length === 'number'");
    expect(source).toContain("tf('chat.lastPromptTokens',");
    expect(source).toContain("t('chat.lastPromptUnavailable')");
    expect(source).not.toContain('Estimated context window');
  });

  test('context window meter parses model context and has compact layout styling', () => {
    const source = app();
    expect(source).toContain('const contextLength = readContextLength(modelRow);');
    expect(source).toContain('contextLength ? { id: modelId, label: String(label || (providerName ? `${providerName} · ${modelId}` : modelId)), provider: providerName || undefined, contextLength }');
    const styles = css();
    expect(styles).toContain('.chat-header-actions .context-window-meter{margin-left:0');
    expect(styles).toContain('.context-window-fill{height:100%;border-radius:999px;background:var(--accent)');

    expect(styles).toContain('.composer-wrap:not(.composer-compact) .composer-footer .send-btn{margin-left:auto}');
    expect(styles).toContain('@media (max-width:760px){.mobile-chat-context{display:block;min-width:0;flex:1 1 auto}.desktop-chat-context{display:none}');
    expect(styles).toContain('.chat-header-meta .context-window-meter{width:116px;min-width:116px;max-width:116px;flex:0 0 116px}');
    expect(styles).toContain('.chat-header-actions .header-theme-control{margin-left:0}');
    expect(styles).toContain('.composer-wrap:not(.composer-compact) .composer-footer .send-btn{margin-left:auto}');
  });
});
