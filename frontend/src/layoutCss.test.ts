import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

describe('sidebar session list css', () => {
  const app = () => readFileSync(new URL('./App.tsx', import.meta.url), 'utf8');

  test('session list is the shrinking scroll container inside the fixed sidebar', () => {
    const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
    expect(css).toContain('.sidebar{position:relative;display:grid;grid-template-columns:72px minmax(0,1fr);grid-template-rows:minmax(0,1fr) auto;border-width:0;border-right-width:1px;min-width:0;min-height:0;height:var(--app-viewport-height,100dvh);overflow:hidden');
    expect(css).toContain('.sessions{min-height:0;flex:1 1 auto;overflow:auto');
    expect(css).toContain('.left-body{min-height:0;min-width:0;overflow:hidden');
  });

  test('insights period switches keep a reserved scroll gutter', () => {
    const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
    expect(css).toContain('.insights-content{min-height:0;overflow-x:hidden;overflow-y:scroll;scrollbar-gutter:stable;');
    expect(css).toContain('.insights-content{padding:10px 10px calc(86px + env(safe-area-inset-bottom,0px));gap:10px;grid-template-rows:auto auto auto auto;overflow-x:hidden;overflow-y:auto;scrollbar-gutter:stable;');
  });

  test('desktop composer uses a rounded large card with an inset footer', () => {
    const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
    expect(css).toContain('.composer-wrap{position:relative;z-index:150;padding:10px 12px 12px;background:var(--surface);box-shadow:0 -8px 22px rgba(0,0,0,.08)}');
    expect(css).toContain('.composer-box{position:relative;z-index:150;overflow:visible;width:100%;border:1px solid var(--border);border-radius:var(--radius-lg);background:var(--surface);box-shadow:var(--shadow)}');
    expect(css).toContain('.composer-box textarea{display:block;width:100%;height:48px;min-height:48px;max-height:20dvh;padding:14px 18px;line-height:1.5;border:0;border-radius:var(--radius-lg) var(--radius-lg) 0 0;background:var(--surface);box-shadow:none;resize:none;overflow-y:hidden}');
    expect(css).toContain('.composer-box textarea{padding:5px 18px}');
    expect(css).toContain('.composer-box textarea:focus{border:0;box-shadow:none}');
    expect(css).toContain('.composer-footer{position:static;display:flex;width:100%;gap:8px;padding:10px 18px;background:transparent;border-top:0;border-radius:0 0 var(--radius-lg) var(--radius-lg)}');
    expect(css).toContain('.composer-wrap.composer-compact .composer-box{border-radius:var(--radius-md)}');
    expect(css).toContain('.composer-wrap.composer-compact .composer-box textarea{border-radius:var(--radius-md)}');
  });

  test('composer textarea grows to 20 percent of the viewport before scrolling', () => {
    const source = app();
    const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
    expect(source).toContain('const resizeComposerTextarea = useCallback(() =>');
    expect(source).toContain('const maxHeight = Math.max(minHeight, Math.floor(visibleViewportHeight(window) * 0.2));');
    expect(source).toContain("textarea.style.overflowY = textarea.scrollHeight > maxHeight ? 'auto' : 'hidden'");
    expect(source).toContain("textarea.style.setProperty('--composer-textarea-pad-bottom'");
    expect(source).toContain("const footer = props.composerRef.current?.querySelector('.composer-footer') as HTMLElement | null;");
    expect(source).toContain('basePaddingBottom + footer.offsetHeight + 8');
    expect(source).toContain('ref={textareaRef}');
    expect(source).toContain('const contentHeight = textarea.value.trim() ? textarea.scrollHeight : minHeight;');
    expect(source).toContain('const nextHeight = Math.min(Math.max(contentHeight, minHeight), maxHeight);');
    expect(css).toContain('max-height:20dvh');
    expect(css).toContain('padding:14px 18px');
    expect(css).toContain('.composer-wrap:not(.composer-compact){--composer-textarea-pad-bottom:5px}');
    expect(css).toContain('.composer-wrap:not(.composer-compact) .composer-box textarea{box-sizing:border-box;padding-bottom:var(--composer-textarea-pad-bottom)}');
    expect(css).toContain('@media (max-width:760px){.mobile-chat-context{display:block;min-width:0;flex:1 1 auto}.desktop-chat-context{display:none}');
    expect(css).toContain('.composer-wrap:not(.composer-compact) .composer-footer .send-btn{margin-left:auto}.composer-wrap:not(.composer-compact){--composer-textarea-pad-bottom:12px}}');
  });

  test('tablet layout follows the live visual viewport height', () => {
    const source = app();
    const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
    expect(source).toContain("import { isTextEntryElement, resumedViewportHeight, visibleViewportHeight } from './viewport';");
    expect(source).toContain("document.documentElement.style.setProperty('--app-viewport-height', `${nextHeight}px`)");
    expect(source).toContain("window.visualViewport?.addEventListener('resize', syncAfterViewportChange)");
    expect(source).toContain("window.visualViewport?.addEventListener('scroll', syncAfterViewportChange)");
    expect(source).toContain('const nextHeight = afterResume ? resumedViewportHeight(source) : visibleViewportHeight(source);');
    expect(source).toContain('if (isTextEntryElement(document.activeElement) && nextHeight < stableHeight.current) return;');
    expect(source).toContain("document.addEventListener('focusout', syncAfterFocusChange)");
    expect(source).toContain('const maxHeight = Math.max(minHeight, Math.floor(visibleViewportHeight(window) * 0.2));');
    expect(css).toContain('.app-shell{--sidebar-width:360px;display:grid;grid-template-columns:var(--sidebar-width) minmax(520px,1fr) 320px;height:var(--app-viewport-height,100dvh);');
    expect(css).toContain('.main-panel{min-width:0;height:var(--app-viewport-height,100dvh);');
    expect(css).toContain('.workspace{border-left-width:1px;border-top-width:0;border-bottom-width:0;border-right-width:0;height:var(--app-viewport-height,100dvh);');
    expect(css).toContain('.image-browser{grid-column:2 / -1;background:var(--bg);color:var(--text);min-width:0;height:var(--app-viewport-height,100dvh);');
  });

  test('mobile page resume re-syncs the viewport height even without a resize event', () => {
    const source = app();
    expect(source).toContain('const syncAfterPageResume = () => {');
    expect(source).toContain("document.querySelector<HTMLElement>('.app-shell')");
    expect(source).not.toContain("root.style.display = 'none'");
    expect(source).not.toContain('root.style.display = previousDisplay');
    expect(source).toContain('void root.offsetHeight');
    expect(source).toContain('const healAndSyncViewport = () => {');
    expect(source).toContain('healAndSyncViewport();');
    expect(source).toContain("document.addEventListener('visibilitychange', syncAfterPageResume)");
    expect(source).toContain("window.addEventListener('pageshow', syncAfterPageResume)");
    expect(source).toContain("document.removeEventListener('visibilitychange', syncAfterPageResume)");
    expect(source).toContain("window.removeEventListener('pageshow', syncAfterPageResume)");
  });

  test('kanban mobile sheet clears the bottom nav and the title does not shrink', () => {
    const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
    expect(css).toContain('.kanban-main .chat-header{flex-wrap:wrap;align-items:center;justify-content:flex-start;row-gap:8px;height:auto}');
    expect(css).toContain('.kanban-sheet{position:absolute;inset:auto 0 calc(var(--mobile-bottom-nav-height) + 16px + env(safe-area-inset-bottom, 0px)) 0;width:auto;max-height:72%');
    expect(css).toContain('.kanban-sheet textarea{min-height:140px}');
    expect(css).toContain('.kanban-sheet-resize{display:none}');
    // The subagent sheet reuses the card sheet chrome; it stacks its head and scrolling stack.
    expect(css).toContain('.kanban-subagent-sheet{display:flex;flex-direction:column;align-content:stretch;overflow:hidden;padding:0}');
    expect(css).toContain('.kanban-sheet{position:absolute;top:0;right:0;bottom:0;width:var(--kanban-sheet-width,420px);max-width:100%;z-index:4;border-left:1px solid var(--border);background:var(--surface);padding:16px;display:grid;align-content:start;gap:10px;overflow:auto;box-shadow:var(--shadow)}');
    expect(css).not.toContain('box-shadow:-12px 0 28px color-mix(in srgb,var(--text) 8%,transparent)');
    expect(css).toContain('.kanban-dot[data-status="in_progress"],.kanban-count-dot[data-status="in_progress"]{background:var(--kanban-progress)}');
    expect(css).toContain('.kanban-dot[data-status="in_review"],.kanban-count-dot[data-status="in_review"]{background:var(--accent-2)}');
    expect(css).toContain('.kanban-count-dot.is-live::after{content:"";position:absolute;inset:-3px;border-radius:99px;background:var(--kanban-progress);animation:kanban-live-pulse 2.2s ease-out infinite}');
    expect(css).toContain('.kanban-count-dot[data-status="in_review"].is-live::after{background:var(--accent-2)}');
    expect(css).toContain('.kanban-project-counts{display:flex;align-items:center;gap:16px;color:var(--muted);min-height:calc(17 / 12 * 1em);overflow:visible;padding-left:14px}.kanban-count-pair{display:inline-flex;align-items:center;gap:4px;overflow:visible}');
    expect(css).toContain('.kanban-project-counts b{display:inline-block;width:2ch;flex:0 0 2ch;font-variant-numeric:tabular-nums;font-weight:500;text-align:right;color:var(--text)}');
    expect(css).toContain('.kanban-count-dot{position:relative;width:7px;height:7px;border-radius:99px;flex:0 0 auto;background:var(--muted)}');
    expect(css).not.toContain('.kanban-count-dot.live.is-live::after');
    expect(css).toContain('.rail-btn.nav-kanban.active{--rail-accent:var(--kanban-accent)!important}');
    expect(css).not.toContain('.rail-btn.nav-kanban{color:var(--kanban-accent)}');
    expect(css).not.toContain('.kanban-main .chat-header{min-height:52px');
    expect(css).toContain('.kanban-filters input,.kanban-tag-trigger{height:36px;padding:0 12px;border:1px solid var(--border);border-radius:var(--radius-md);background:var(--surface-2);color:var(--text);font-size:13px}');
    expect(css).toContain('.kanban-filters input:focus,.kanban-tag-trigger:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px var(--focus-ring)}');
    expect(css).not.toContain('border-radius:999px;background:var(--surface);color:var(--text);font-size:12px}');
  });
});
