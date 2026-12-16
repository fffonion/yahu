const PLACEHOLDER_OPEN = '\uE000';
const PLACEHOLDER_CLOSE = '\uE001';

export function escapeHtml(text: string) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function safeHref(value: string) {
  const href = value.trim();
  if (/^(https?:|mailto:|#|\/)/i.test(href)) return href.replace(/"/g, '&quot;');
  return '#';
}

function escapeAttr(text: string) {
  return escapeHtml(text).replace(/"/g, '&quot;');
}

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tiff', 'svg']);
const VIDEO_EXTS = new Set(['mp4', 'mov', 'avi', 'mkv', 'webm']);
const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'opus', 'm4a', 'flac']);
const HTML_EXTS = new Set(['html', 'htm']);

function basename(path: string) {
  const cleaned = path.replace(/\\/g, '/').replace(/\/+$/, '');
  return cleaned.split('/').pop() || cleaned || 'attachment';
}

function mediaExt(path: string) {
  const name = basename(path).toLowerCase();
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot + 1) : '';
}

function chatMediaUrl(path: string, download = false) {
  const base = `/chat/media?path=${encodeURIComponent(path)}`;
  return download ? `${base}&amp;download=1` : base;
}

function chatMediaUrlRaw(path: string, download = false) {
  const base = `/chat/media?path=${encodeURIComponent(path)}`;
  return download ? `${base}&download=1` : base;
}

function parseMediaDirectiveLine(line: string): { directive: 'MEDIA' | 'FILE'; path: string } | null {
  let candidate = line.trim();
  const wrapped = candidate.match(/^(\*\*|__|`)\s*(.*?)\s*\1$/);
  if (wrapped) candidate = wrapped[2].trim();
  const match = candidate.match(/^(MEDIA|FILE)\s*[:：]\s*(.+)$/i);
  if (!match) return null;
  let path = match[2].trim();
  if (path.length >= 2 && path[0] === path[path.length - 1] && '`"\''.includes(path[0])) {
    path = path.slice(1, -1).trim();
  }
  path = path.replace(/^[`"']+/, '').replace(/[`"',.;:)}\]]+$/, '').trim();
  if (!/^(?:~\/|\/|[A-Za-z]:[\\/])/.test(path)) return null;
  return { directive: match[1].toUpperCase() as 'MEDIA' | 'FILE', path };
}

function renderMediaDirective(line: string) {
  const parsed = parseMediaDirectiveLine(line);
  if (!parsed) return null;
  const name = escapeAttr(basename(parsed.path));
  const src = chatMediaUrl(parsed.path);
  const ext = mediaExt(parsed.path);
  if (parsed.directive === 'MEDIA' && HTML_EXTS.has(ext)) {
    return `<figure class="md-media md-media-html"><a class="md-media-html-open" href="${src}" data-chat-html-path="${escapeAttr(parsed.path)}" data-chat-html-src="${src}" data-chat-html-name="${name}" target="_blank" rel="noreferrer"><span class="md-media-html-icon">HTML</span><span class="md-media-html-copy"><strong>${name}</strong><span>Open rendered preview</span></span></a></figure>`;
  }
  if (parsed.directive === 'FILE' || (!IMAGE_EXTS.has(ext) && !VIDEO_EXTS.has(ext) && !AUDIO_EXTS.has(ext))) {
    const href = chatMediaUrl(parsed.path, true);
    return `<p><a class="md-media-file" href="${href}" target="_blank" rel="noreferrer">${name}</a></p>`;
  }
  if (IMAGE_EXTS.has(ext)) {
    return `<figure class="md-media md-media-image"><a class="md-media-open" href="${src}" data-chat-image-path="${escapeAttr(parsed.path)}" data-chat-image-src="${src}" data-chat-image-name="${name}" target="_blank" rel="noreferrer"><img src="${src}" alt="${name}" loading="lazy"/></a><figcaption>${name}</figcaption></figure>`;
  }
  if (VIDEO_EXTS.has(ext)) {
    return `<figure class="md-media md-media-video"><video controls preload="metadata" src="${src}"></video><figcaption>${name}</figcaption></figure>`;
  }
  return `<figure class="md-media md-media-audio"><audio controls src="${src}"></audio><figcaption>${name}</figcaption></figure>`;
}

export type ChatMarkdownImage = { path: string; name: string; src: string; downloadUrl: string };
export type ChatMarkdownHtml = { path: string; name: string; src: string; downloadUrl: string };

export function chatMediaImagesFromMarkdown(text: string): ChatMarkdownImage[] {
  return String(text || '').replace(/\r\n?/g, '\n').split('\n')
    .map((line) => parseMediaDirectiveLine(line))
    .filter((item): item is { directive: 'MEDIA' | 'FILE'; path: string } => !!item && item.directive === 'MEDIA' && IMAGE_EXTS.has(mediaExt(item.path)))
    .map((item) => ({ path: item.path, name: basename(item.path), src: chatMediaUrlRaw(item.path), downloadUrl: chatMediaUrlRaw(item.path, true) }));
}

export function chatMediaHtmlsFromMarkdown(text: string): ChatMarkdownHtml[] {
  return String(text || '').replace(/\r\n?/g, '\n').split('\n')
    .map((line) => parseMediaDirectiveLine(line))
    .filter((item): item is { directive: 'MEDIA' | 'FILE'; path: string } => !!item && item.directive === 'MEDIA' && HTML_EXTS.has(mediaExt(item.path)))
    .map((item) => ({ path: item.path, name: basename(item.path), src: chatMediaUrlRaw(item.path), downloadUrl: chatMediaUrlRaw(item.path, true) }));
}

function applyInlineFormatting(escaped: string) {
  return escaped
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_]+)__/g, '<strong>$1</strong>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>')
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
    .replace(/(^|[^_])_([^_\n]+)_(?!_)/g, '$1<em>$2</em>');
}

function placeholder(index: number) {
  return `${PLACEHOLDER_OPEN}${index}${PLACEHOLDER_CLOSE}`;
}

function splitTableRow(line: string) {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return null;
  let body = trimmed;
  if (body.startsWith('|')) body = body.slice(1);
  if (body.endsWith('|')) body = body.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i];
    if (char === '\\' && body[i + 1] === '|') {
      current += '|';
      i += 1;
    } else if (char === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  cells.push(current.trim());
  return cells;
}

function isTableSeparator(line: string) {
  const cells = splitTableRow(line);
  return !!cells?.length && cells.every((cell) => /^:?-{3,}:?$/.test(cell.replace(/\s+/g, '')));
}

function renderTable(headers: string[], rows: string[][]) {
  const width = headers.length;
  const normalizedRows = rows.map((row) => Array.from({ length: width }, (_value, index) => row[index] || ''));
  return `<div class="md-table-wrap"><table><thead><tr>${headers.map((cell) => `<th>${markdownInline(cell)}</th>`).join('')}</tr></thead><tbody>${normalizedRows.map((row) => `<tr>${row.map((cell) => `<td>${markdownInline(cell)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}

export function markdownInline(text: string) {
  const tokens: string[] = [];
  const withCode = text.replace(/`([^`\n]+)`/g, (_match, code) => {
    const id = tokens.push(`<code>${escapeHtml(code)}</code>`) - 1;
    return placeholder(id);
  });
  const withLinks = withCode.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_match, label, href) => {
    const id = tokens.push(`<a href="${safeHref(href)}" target="_blank" rel="noreferrer">${applyInlineFormatting(escapeHtml(label))}</a>`) - 1;
    return placeholder(id);
  });
  let html = applyInlineFormatting(escapeHtml(withLinks));
  tokens.forEach((token, index) => {
    html = html.split(placeholder(index)).join(token);
  });
  return html;
}

export function isMarkdownPath(path: string) {
  return /(?:^|\/)[^/]+\.(?:md|markdown)$/i.test(path || '');
}

function columns(text: string) {
  let width = 0;
  for (const char of text) width += char === '\t' ? 4 - width % 4 : 1;
  return width;
}

const leadingWhitespace = (line: string) => line.match(/^[ \t]*/)?.[0] || '';

function stripIndent(line: string, indent: number) {
  let width = 0;
  let index = 0;
  while (width < indent && (line[index] === ' ' || line[index] === '\t')) {
    width += line[index] === '\t' ? 4 - width % 4 : 1;
    index += 1;
  }
  return ' '.repeat(Math.max(0, width - indent)) + line.slice(index);
}

const LIST_MARKER = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)(\S.*)$/;
type ListFrame = { type: 'ul' | 'ol'; indent: number; contentIndent: number };

export function markdownText(text: string) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let paragraph: string[] = [];
  const lists: ListFrame[] = [];
  let quoteLines: string[] = [];
  const currentList = () => lists[lists.length - 1];

  const flushParagraph = () => {
    if (!paragraph.length) return;
    out.push(`<p>${paragraph.map(markdownInline).join('<br/>')}</p>`);
    paragraph = [];
  };
  // Leave the current <li> open until a sibling or dedent so its children stay inside it.
  const closeList = () => {
    const frame = lists.pop();
    if (frame) out.push(`</li></${frame.type}>`);
  };
  const flushList = () => { while (lists.length) closeList(); };
  const moveToListContent = (indent: number) => {
    while (lists.length && indent < currentList().contentIndent) closeList();
    return lists.length > 0;
  };
  const flushQuote = () => {
    if (!quoteLines.length) return;
    out.push(`<blockquote>${quoteLines.map(markdownInline).join('<br/>')}</blockquote>`);
    quoteLines = [];
  };
  const flushLoose = () => { flushParagraph(); flushList(); flushQuote(); };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    const indent = columns(leadingWhitespace(line));

    if (/^```/.test(trimmed)) {
      const inList = moveToListContent(indent);
      if (!inList) flushLoose();
      const fence = trimmed.match(/^`+/)?.[0] || '```';
      const codeLines: string[] = [];
      while (i + 1 < lines.length) {
        const next = lines[i + 1];
        const nextTrimmed = next.trim();
        if (inList && nextTrimmed && columns(leadingWhitespace(next)) < currentList().contentIndent) break;
        i += 1;
        if (nextTrimmed.startsWith(fence) && /^`+$/.test(nextTrimmed)) break;
        codeLines.push(inList ? stripIndent(next, indent) : next);
      }
      out.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
      continue;
    }

    if (!trimmed) {
      while (i + 1 < lines.length && !lines[i + 1].trim()) i += 1;
      const next = lines[i + 1] || '';
      if (lists.length && (LIST_MARKER.test(next) || lists.some((frame) => columns(leadingWhitespace(next)) >= frame.contentIndent))) continue;
      flushLoose();
      continue;
    }

    const mediaHtml = renderMediaDirective(trimmed);
    if (mediaHtml) {
      flushLoose();
      out.push(mediaHtml);
      continue;
    }

    const tableHeader = splitTableRow(line);
    if (tableHeader && tableHeader.length > 1 && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      flushLoose();
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const row = splitTableRow(lines[i]);
        if (!row || row.length < 2 || !lines[i].trim() || isTableSeparator(lines[i])) break;
        rows.push(row);
        i += 1;
      }
      i -= 1;
      out.push(renderTable(tableHeader, rows));
      continue;
    }

    const heading = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      flushLoose();
      const level = heading[1].length;
      out.push(`<h${level}>${markdownInline(heading[2].trim())}</h${level}>`);
      continue;
    }

    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flushLoose();
      out.push('<hr/>');
      continue;
    }

    const quote = line.match(/^>\s?(.*)$/);
    if (quote) {
      flushParagraph();
      flushList();
      quoteLines.push(quote[1]);
      continue;
    }

    const item = line.match(LIST_MARKER);
    if (item) {
      flushParagraph();
      flushQuote();
      const [, prefix, marker, gap, content] = item;
      const type = marker.length === 1 ? 'ul' : 'ol';
      const contentIndent = columns(prefix + marker + gap);
      while (lists.length && indent < currentList().indent) closeList();
      if (currentList()?.indent === indent && currentList().type !== type) closeList();
      if (currentList()?.indent === indent) {
        out.push('</li>');
        currentList().contentIndent = contentIndent;
      } else {
        const start = type === 'ol' ? Number(marker.slice(0, -1)) : 1;
        out.push(start === 1 ? `<${type}>` : `<${type} start="${start}">`);
        lists.push({ type, indent, contentIndent });
      }
      out.push(`<li>${markdownInline(content)}`);
      continue;
    }

    if (moveToListContent(indent)) {
      out.push(`<br/>${markdownInline(trimmed)}`);
      continue;
    }
    flushQuote();
    paragraph.push(line);
  }

  flushLoose();
  return out.join('');
}
