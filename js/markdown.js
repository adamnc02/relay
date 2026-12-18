// A deliberately small markdown renderer for ticket briefs, descriptions and steps.
// Everything is HTML-escaped first; only the markup below is produced afterwards:
// #/##/### headings, paragraphs, - * + and 1. lists (an ordered list keeps its number after a
// code block), ``` fenced code with a Copy button, | pipe | tables |, `inline code`, **bold**,
// *italic*, and [text](url) links restricted to http(s) and mailto.
// With { copyInline: true }, inline code is a button that copies itself (the steps tab).
// The app wires .md-cp and .md-ci clicks with one delegated listener.
// emailHtml() renders the same subset as HTML for the clipboard (Outlook, Teams): inline styles,
// single line breaks kept, no Copy buttons.

export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const COPY_ICON = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>';

function inline(raw, opts) {
  // Pull code spans out first so nothing inside them is treated as markup.
  const codes = [];
  let s = esc(raw).replace(/`([^`]+)`/g, (_, c) => {
    codes.push(c);
    return `\u0000${codes.length - 1}\u0000`;
  });
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, text, url) => {
    // url is already escaped, so it cannot break out of the attribute.
    const u = url.replace(/&amp;/g, '&');
    if (!/^(https?:|mailto:)/i.test(u)) return m;
    return `<a href="${url}" target="_blank" rel="noopener noreferrer">${text}</a>`;
  });
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*\w])\*([^*\s][^*]*)\*(?!\w)/g, '$1<em>$2</em>');
  s = s.replace(/\u0000(\d+)\u0000/g, (_, i) =>
    opts.copyInline ? `<button type="button" class="md-ci" title="Copy">${codes[+i]}</button>` : `<code>${codes[+i]}</code>`);
  return s;
}

// Split a table row on | that is neither escaped (\|) nor inside a `code span`.
function cells(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const out = [];
  let cur = '';
  let inCode = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && s[i + 1] === '|') { cur += '|'; i++; continue; }
    if (c === '`') inCode = !inCode;
    if (c === '|' && !inCode) { out.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  out.push(cur.trim());
  return out;
}

const DELIM = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const hasPipe = (l) => /\|/.test(l.replace(/\\\|/g, ''));
const isTableStart = (lines, i) =>
  hasPipe(lines[i]) && i + 1 < lines.length && DELIM.test(lines[i + 1]) && hasPipe(lines[i + 1]) &&
  cells(lines[i]).length === cells(lines[i + 1]).length;

export function renderMarkdown(src, opts = {}) {
  const lines = String(src ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let para = [];
  let list = null; // { tag, start, items }
  let olNext = null; // the number a "1." continues from after a code block or blank line
  const flushPara = () => {
    if (para.length) out.push(`<p>${opts.breaks ? inline(para.join('\n'), opts).replace(/\n/g, '<br>') : inline(para.join(' '), opts)}</p>`);
    para = [];
  };
  const flushList = () => {
    if (list) {
      const start = list.tag === 'ol' && list.start !== 1 ? ` start="${list.start}"` : '';
      out.push(`<${list.tag}${start}>${list.items.map((i) => `<li>${inline(i, opts)}</li>`).join('')}</${list.tag}>`);
      olNext = list.tag === 'ol' ? list.start + list.items.length : null;
    }
    list = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      flushPara(); flushList();
      const buf = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) buf.push(lines[i++]);
      // Strip the indent every line shares (a fence nested under a list item).
      const pads = buf.filter((l) => l.trim()).map((l) => l.match(/^ */)[0].length);
      const pad = pads.length ? Math.min(...pads) : 0;
      const body = buf.map((l) => l.slice(Math.min(pad, l.match(/^ */)[0].length))).join('\n');
      out.push(`<div class="md-code"><pre class="md-pre"><code>${esc(body)}</code></pre><button type="button" class="md-cp" aria-label="Copy code">${COPY_ICON}<span>Copy</span></button></div>`);
      continue;
    }
    if (isTableStart(lines, i)) {
      flushPara(); flushList(); olNext = null;
      const head = cells(lines[i]);
      const align = cells(lines[i + 1]).map((d) => (/^:-+:$/.test(d) ? 'c' : /-:$/.test(d) ? 'r' : ''));
      const cls = (k) => (align[k] ? ` class="al-${align[k]}"` : '');
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && hasPipe(lines[i])) {
        const r = cells(lines[i++]);
        rows.push(head.map((_, k) => r[k] ?? ''));
      }
      i--;
      out.push(`<div class="md-tw"><table class="md-t"><thead><tr>${head.map((c, k) => `<th${cls(k)}>${inline(c, opts)}</th>`).join('')}</tr></thead>` +
        `<tbody>${rows.map((r) => `<tr>${r.map((c, k) => `<td${cls(k)}>${inline(c, opts)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
      continue;
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      flushPara(); flushList(); olNext = null;
      const tag = h[1].length <= 2 ? 'h3' : 'h4';
      out.push(`<${tag} class="md-h">${inline(h[2].replace(/\s*#+\s*$/, ''), opts)}</${tag}>`);
      continue;
    }
    const ul = line.match(/^\s*[-*+]\s+(.*)$/);
    const ol = line.match(/^\s*(\d+)[.)]\s+(.*)$/);
    if (ul || ol) {
      flushPara();
      const tag = ul ? 'ul' : 'ol';
      if (list && list.tag !== tag) flushList();
      if (!list) {
        const n = ol ? +ol[1] : 1;
        // "1." straight after a code block carries on the count; any other number is taken as written.
        list = { tag, start: ol && n === 1 && olNext ? olNext : n, items: [] };
      }
      list.items.push(ul ? ul[1] : ol[2]);
      continue;
    }
    if (!line.trim()) { flushPara(); flushList(); continue; }
    if (list && /^\s{2,}\S/.test(line)) { list.items[list.items.length - 1] += ' ' + line.trim(); continue; }
    flushList(); olNext = null;
    para.push(line.trim());
  }
  flushPara(); flushList();
  return out.join('');
}

export function hasTable(src) {
  const lines = String(src ?? '').replace(/\r\n?/g, '\n').split('\n');
  return lines.some((_, i) => isTableStart(lines, i));
}

// Mail clients drop stylesheets and class names, so every style is inline.
const FONT = 'font-family:Calibri,Aptos,Arial,sans-serif;font-size:11pt';
const MONO = 'font-family:Consolas,Menlo,monospace;font-size:10pt';
const CELL = 'border:1px solid #BFBFBF;padding:4px 8px;vertical-align:top';
const ALIGN = { c: 'center', r: 'right' };
export function emailHtml(src) {
  const h = renderMarkdown(src, { breaks: true })
    .replace(/<button type="button" class="md-cp"[\s\S]*?<\/button>/g, '')
    .replace(/<div class="md-code"><pre class="md-pre"><code>([\s\S]*?)<\/code><\/pre><\/div>/g, `<pre style="${MONO};background:#F5F5F5;padding:8px 10px;margin:8px 0;white-space:pre-wrap">$1</pre>`)
    .replace(/<div class="md-tw"><table class="md-t">/g, `<table cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin:8px 0;${FONT}">`)
    .replace(/<\/table><\/div>/g, '</table>')
    .replace(/<th(?: class="al-(\w)")?>/g, (_, a) => `<th style="${CELL};background:#F2F2F2;font-weight:bold;text-align:${ALIGN[a] || 'left'}">`)
    .replace(/<td(?: class="al-(\w)")?>/g, (_, a) => `<td style="${CELL};text-align:${ALIGN[a] || 'left'}">`)
    .replace(/<code>/g, `<code style="${MONO}">`)
    .replace(/ class="md-h"/g, '')
    .replace(/<p>/g, '<p style="margin:0 0 10px">');
  return `<div style="${FONT}">${h}</div>`;
}
