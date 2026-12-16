import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { isMarkdownPath, markdownText, chatMediaImagesFromMarkdown } from './markdown';

const css = () => readFileSync(new URL('./styles.css', import.meta.url), 'utf8');

describe('markdown helpers', () => {
  test('detects markdown file paths used by workspace and skills previews', () => {
    expect(isMarkdownPath('README.md')).toBe(true);
    expect(isMarkdownPath('docs/guide.markdown')).toBe(true);
    expect(isMarkdownPath('references/SKILL.MD')).toBe(true);
    expect(isMarkdownPath('src/App.tsx')).toBe(false);
    expect(isMarkdownPath('notes.md.bak')).toBe(false);
  });
});

describe('chat markdown rendering', () => {
  test('renders common markdown blocks and inline formatting safely', () => {
    const html = markdownText(`# Title

Hello **bold** and *italic* with ~~gone~~ plus \`code\` and [link](https://example.com).

- one
- two

> quoted

\`\`\`js
const x = "<tag>";
\`\`\``);

    expect(html).toContain('<h1>Title</h1>');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain('<em>italic</em>');
    expect(html).toContain('<del>gone</del>');
    expect(html).toContain('<code>code</code>');
    expect(html).toContain('<a href="https://example.com" target="_blank" rel="noreferrer">link</a>');
    expect(html).toContain('<ul><li>one</li><li>two</li></ul>');
    expect(html).toContain('<blockquote>quoted</blockquote>');
    expect(html).toContain('<pre><code>const x = "&lt;tag&gt;";</code></pre>');
  });

  test('nests three levels of bullets under their parent items and returns to the root list', () => {
    const html = markdownText('- 父项\n  - 子项\n    - 孙项\n  - 子项二\n- 同级项');
    expect(html).toBe('<ul><li>父项<ul><li>子项<ul><li>孙项</li></ul></li><li>子项二</li></ul></li><li>同级项</li></ul>');
  });

  test('preserves mixed list types, dedents, blank separators, and the starting number', () => {
    const html = markdownText('3. **父项**\n   - 子项\n     7) `编号`\n   - 子项二\n\n4. 同级项\n\n后续正文');
    expect(html).toBe('<ol start="3"><li><strong>父项</strong><ul><li>子项<ol start="7"><li><code>编号</code></li></ol></li><li>子项二</li></ul></li><li>同级项</li></ol><p>后续正文</p>');
  });

  test('handles tab indentation and keeps nested text escaped', () => {
    const html = markdownText('- 父项\n\t- <tag>\n\t\t- [链接](javascript:alert)\n- 同级项');
    expect(html).toBe('<ul><li>父项<ul><li>&lt;tag&gt;<ul><li><a href="#" target="_blank" rel="noreferrer">链接</a></li></ul></li></ul></li><li>同级项</li></ul>');
  });

  test('keeps an indented fence and its literal bullets inside a list item', () => {
    const html = markdownText('- 父项\n  - 子项\n\n    ```txt\n    - <literal>\n    ```\n- 同级项');
    expect(html).toBe('<ul><li>父项<ul><li>子项<pre><code>- &lt;literal&gt;</code></pre></li></ul></li><li>同级项</li></ul>');
  });

  test('escapes raw html and blocks unsafe links', () => {
    const html = markdownText('hello <script>alert(1)</script> [bad](javascript:alert(1))');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('<a href="#" target="_blank" rel="noreferrer">bad</a>');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('javascript:alert');
  });

  test('renders github-style markdown tables safely', () => {
    const html = markdownText(`Before

| Name | Value |
| --- | ---: |
| **Input** | 123 |
| <script> | [safe](https://example.com) |

After`);

    expect(html).toContain('<div class="md-table-wrap"><table>');
    expect(html).toContain('<thead><tr><th>Name</th><th>Value</th></tr></thead>');
    expect(html).toContain('<tbody><tr><td><strong>Input</strong></td><td>123</td></tr><tr><td>&lt;script&gt;</td><td><a href="https://example.com" target="_blank" rel="noreferrer">safe</a></td></tr></tbody>');
    expect(html).toContain('<p>Before</p>');
    expect(html).toContain('<p>After</p>');
    expect(html).not.toContain('<script>');
  });

  test('renders MEDIA and FILE directives as chat media cards outside code blocks', () => {
    const html = markdownText(`Before
MEDIA:/tmp/chart.png
MEDIA:'/tmp/demo clip.mp4'
MEDIA:/tmp/sound.ogg
FILE:/tmp/report.pdf

\`\`\`
MEDIA:/tmp/example.png
\`\`\`
After`);

    expect(html).toContain('<p>Before</p>');
    expect(html).toContain('<figure class="md-media md-media-image"><a class="md-media-open" href="/chat/media?path=%2Ftmp%2Fchart.png" data-chat-image-path="/tmp/chart.png" data-chat-image-src="/chat/media?path=%2Ftmp%2Fchart.png" data-chat-image-name="chart.png" target="_blank" rel="noreferrer"><img src="/chat/media?path=%2Ftmp%2Fchart.png" alt="chart.png" loading="lazy"/></a><figcaption>chart.png</figcaption></figure>');
    expect(html).toContain('<figure class="md-media md-media-video"><video controls preload="metadata" src="/chat/media?path=%2Ftmp%2Fdemo%20clip.mp4"></video><figcaption>demo clip.mp4</figcaption></figure>');
    expect(html).toContain('<figure class="md-media md-media-audio"><audio controls src="/chat/media?path=%2Ftmp%2Fsound.ogg"></audio><figcaption>sound.ogg</figcaption></figure>');
    expect(html).toContain('<p><a class="md-media-file" href="/chat/media?path=%2Ftmp%2Freport.pdf&amp;download=1" target="_blank" rel="noreferrer">report.pdf</a></p>');
    expect(html).toContain('<pre><code>MEDIA:/tmp/example.png</code></pre>');
    expect(html).toContain('<p>After</p>');
  });

  test('renders MEDIA html as a preview card without injecting the document inline', () => {
    const html = markdownText('Before\nMEDIA:/tmp/demo.html\nAfter');
    expect(html).toContain('<figure class="md-media md-media-html">');
    expect(html).toContain('class="md-media-html-open"');
    expect(html).toContain('data-chat-html-path="/tmp/demo.html"');
    expect(html).toContain('data-chat-html-src="/chat/media?path=%2Ftmp%2Fdemo.html"');
    expect(html).not.toContain('<iframe');
    expect(html).toContain('<p>Before</p>');
    expect(html).toContain('<p>After</p>');
  });

  test('keeps FILE html as a downloadable file instead of a rendered preview', () => {
    const html = markdownText('FILE:/tmp/demo.html');
    expect(html).toContain('class="md-media-file"');
    expect(html).not.toContain('md-media-html-open');
  });

  test('renders MEDIA wrapped in bold markdown as an image and extracts it for the lightbox', () => {
    const text = '**MEDIA:/tmp/demo.png**';
    const html = markdownText(text);
    expect(html).toContain('class="md-media md-media-image"');
    expect(html).toContain('data-chat-image-path="/tmp/demo.png"');
    expect(chatMediaImagesFromMarkdown(text)).toEqual([{
      path: '/tmp/demo.png',
      name: 'demo.png',
      src: '/chat/media?path=%2Ftmp%2Fdemo.png',
      downloadUrl: '/chat/media?path=%2Ftmp%2Fdemo.png&download=1',
    }]);
  });

  test('styles markdown tables and media without widening the chat viewport', () => {
    const styles = css();
    expect(styles).toContain('.msg-body .md-table-wrap{max-width:100%;overflow-x:auto;margin:8px 0 10px;border:1px solid var(--border);border-radius:12px}');
    expect(styles).toContain('.msg-body table{width:100%;border-collapse:collapse;font-size:13px}');
    expect(styles).toContain('.msg-body th,.msg-body td{padding:7px 9px;border-bottom:1px solid var(--border);text-align:left;vertical-align:top}');
    expect(styles).toContain('.msg-body .md-media{margin:10px 0;max-width:min(100%,560px);display:grid;gap:6px}');
    expect(styles).toContain('.msg-body .md-media img,.msg-body .md-media video{width:100%;height:auto;max-width:100%;border-radius:12px;border:1px solid var(--border);background:var(--surface);display:block}');
  });
});
