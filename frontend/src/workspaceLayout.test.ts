import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const app = () => readFileSync(new URL('./App.tsx', import.meta.url), 'utf8');
const css = () => readFileSync(new URL('./styles.css', import.meta.url), 'utf8');

describe('workspace page file tree layout', () => {
  test('workspace mode reuses the left sidebar for an expandable file tree', () => {
    const source = app();
    expect(source).toContain('WorkspaceSidebar');
    expect(source).toContain("mode === 'workspace' ? <WorkspaceSidebar");
    expect(source).toContain('workspace-tree');
    expect(source).toContain('expandedWorkspacePaths');
    expect(source).toContain('toggleWorkspaceFolder');

  });

  test('workspace main pane is dedicated to editor or preview', () => {
    const source = app();
    expect(source).toContain('WorkspaceEditorPreview');
    expect(source).toContain('workspace-editor-preview');
    expect(source).toContain('workspace-code-highlight');
    expect(source).toContain("import { highlightSourceText } from './syntaxHighlight';");
    expect(source).toContain("highlightSourceText(preview.content || '', preview.path)");
    expect(source).toContain('preview.kind === \'image\'');
  });

  test('text preview shows highlighted pane and an edit-mode textarea', () => {
    const source = app();
    const component = source.slice(source.indexOf('function WorkspaceEditorPreview'), source.indexOf('function WorkspaceBrowser'));
    expect(component).toContain('workspace-code-highlight');
    expect(component).toContain('workspace-editor-textarea');
    expect(component).toContain('editMode');
  });

  test('edit mode copies the current unsaved file content beside the close control', () => {
    const source = app();
    const component = source.slice(source.indexOf('function WorkspaceEditorPreview'), source.indexOf('function WorkspaceBrowser'));
    expect(source).toContain('Copy,');
    expect(component).toContain('navigator.clipboard.writeText(editContent)');
    expect(component).toContain("aria-label={t('workspace.copyContent')}");
    expect(component.indexOf("aria-label={t('workspace.copyContent')}")).toBeLessThan(component.indexOf("aria-label={t('workspace.cancelEdit')}"));
  });

  test('Cap’n Proto files enter the text preview path, including when attached', () => {
    const source = app();
    expect(source.match(/const isWorkspaceTextFile = .*\|capnp\)/)?.[0]).toBeDefined();
    expect(source.match(/const isText = .*\|capnp\)/)?.[0]).toBeDefined();
    expect(source).toContain("blob.type.startsWith('text/') || isWorkspaceTextFile(entry.name)");
    expect(source).toContain("highlightSourceText(preview.content || '', preview.path)");
  });

  test('binary files render a capped read-only hex and ASCII preview', () => {
    const source = app();
    const styles = css();
    const opener = source.slice(source.indexOf('const openWorkspaceEntry'), source.indexOf('const openWorkspacePathFile'));
    const component = source.slice(source.indexOf('function WorkspaceEditorPreview'), source.indexOf('function WorkspaceBrowser'));
    expect(source).toContain("import { formatHexDump } from './hexViewer';");
    expect(source).toContain("kind: 'text' | 'image' | 'hex' | 'none'");
    expect(opener).toContain('&preview=1');
    expect(opener).toContain("kind: 'hex'");
    expect(opener).toContain('formatHexDump(new Uint8Array(await blob.arrayBuffer()))');

    expect(component).toContain("preview.kind === 'hex'");
    expect(component).toContain('workspace-hex-viewer');
    expect(styles).toContain('.workspace-hex-viewer{');
  });

  test('markdown files render as formatted markdown outside edit mode', () => {
    const source = app();
    const styles = css();
    const component = source.slice(source.indexOf('function WorkspaceEditorPreview'), source.indexOf('function WorkspaceBrowser'));
    const browser = source.slice(source.indexOf('function WorkspaceBrowser'), source.indexOf('function AdminMain'));
    expect(source).toContain("import { isMarkdownPath, markdownText, chatMediaImagesFromMarkdown, chatMediaHtmlsFromMarkdown, type ChatMarkdownImage, type ChatMarkdownHtml } from './markdown';");
    expect(component).toContain('isMarkdownPath(preview.path)');
    expect(component).toContain('className="workspace-markdown-preview md-content"');
    expect(component).toContain('markdownText(preview.content || \'\')');
    expect(browser).toContain('className="workspace-markdown-preview compact md-content"');
    expect(styles).toContain('.workspace-markdown-preview{width:100%;max-width:100%;min-width:0;min-height:0;overflow:auto;padding:18px 20px;background:var(--editor-bg);border:1px solid var(--border);border-radius:var(--radius-md);color:var(--editor-text);line-height:1.6;overflow-wrap:anywhere}');
    expect(styles).toContain('.workspace-markdown-preview .md-table-wrap{max-width:100%;overflow-x:auto;margin:10px 0 12px;border:1px solid var(--border);border-radius:12px}');
  });

  test('collapsed right workspace rail only exposes the expand control', () => {
    const source = app();
    const styles = css();
    expect(source).toContain('workspace-collapsed-actions');
    expect(source).toContain("aria-label={t('workspace.expand')}");

    expect(styles).toContain('.workspace-collapsed-actions');
    expect(styles).toContain('.workspace-rail-btn');
  });

  test('expanded session workspace uses the header X as its only collapse control', () => {
    const source = app();
    const styles = css();
    const browser = source.slice(source.indexOf('function WorkspaceBrowser'), source.indexOf('function AdminMain'));
    expect(browser).toContain("aria-label={compact ? t('workspace.collapse') : t('workspace.closePreview')}");
    expect(browser).toContain('onClick={() => compact ? setCollapsed(true) : setPreview');

  });

  test('chat right workspace reserves scrollable middle row and visible bottom preview', () => {
    const source = app();
    const styles = css();
    const browser = source.slice(source.indexOf('function WorkspaceBrowser'), source.indexOf('function AdminMain'));
    expect(browser).toContain("{preview.kind !== 'none' && <div className=\"preview\"");
    expect(styles).toContain('.workspace{border-left-width:1px;border-top-width:0;border-bottom-width:0;border-right-width:0;height:var(--app-viewport-height,100dvh);display:grid;grid-template-rows:auto minmax(0,1fr) auto;overflow:hidden}');
    expect(styles).toContain('.workspace-tree.file-list{min-height:0}');
  });

  test('chat right workspace preview can jump to full workspace preview', () => {
    const source = app();
    const browser = source.slice(source.indexOf('function WorkspaceBrowser'), source.indexOf('function AdminMain'));
    expect(source).toContain('Maximize2');
    expect(source).toContain("'workspace.openFullPreview'");
    expect(browser).toContain('aria-label={t(\'workspace.openFullPreview\')}');
    expect(browser).toContain('onClick={() => openFullPreview(preview.path)}');
    expect(browser).toContain("aria-label={t('workspace.closePreview')}");
  });

  test('chat right workspace previews files in place without changing to workspace route', () => {
    const source = app();
    const browser = source.slice(source.indexOf('function WorkspaceBrowser'), source.indexOf('function AdminMain'));
    expect(source).toContain('options?: { edit?: boolean; route?: boolean }');
    expect(browser).toContain("openWorkspaceEntry(entry, compact ? { route: false } : undefined)");
    expect(source).toContain("if (options?.route !== false) writeHashRoute({ mode: 'workspace', workspaceKind: 'file', workspacePath: entry.path });");
  });

  test('mobile drawer remains enabled on the workspace route so the file tree is reachable', () => {
    const source = app();
    expect(source).toContain("const hasMobileDrawer = (mode: Mode) => mode === 'chat' || mode === 'cron' || mode === 'workspace' || mode === 'skills' || mode === 'kanban';");
    expect(source).toContain('MobileHeaderDrawerButton');
    expect(source).toContain('workspace-drawer-content');
    expect(source).toContain('workspace-mobile-close');
    expect(source).toContain('closeMobileSidebar?.();');
  });

  test('workspace mobile page reserves the bottom navigation and closes the drawer after opening a file', () => {
    const source = app();
    const styles = css();
    expect(source).toContain('data-mobile-workspace="true"');
    expect(source).toContain('const openFile = async (entry: WorkspaceEntry) =>');
    expect(source).toContain('await openWorkspaceEntry(entry);');
    expect(styles).toContain('.workspace-main{grid-column:2 / -1}');
    expect(styles).toContain('.workspace-main{grid-column:1/-1;height:var(--app-viewport-height,100dvh);padding-bottom:var(--mobile-bottom-nav-height)}');
    expect(styles).toContain('.workspace-drawer-content{display:flex;flex-direction:column;min-height:0;flex:1}');
  });
});
