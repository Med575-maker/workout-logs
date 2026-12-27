// vault-kit/.forge/guide-note.mjs
/**
 * Reads a note the way Obsidian does and writes it as one HTML page. Only text goes in and out: no files, no network, no packages.
 * Two rules come first. What Obsidian hides (properties, %%comments%%) never reaches the page: when it is not clear where such a part ends, the note is refused.
 * And everything a note says is text: only the few tags in TAGS below are taken over as HTML.
 */

/** Something is wrong with a note. `line` is the line in the file. */
export class NoteError extends Error { constructor(line, message) { super(message); this.line = line; } }

const PICTURE = /\.(png|jpe?g|gif|webp|avif|svg|bmp)$/i, MAX_DEPTH = 12;
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** Text of a note: the same, but `&nbsp;` and `&times;` keep their meaning. */
const escText = (s) => s.replace(/&(?!(?:#\d{1,7}|#x[\da-f]{1,6}|[a-z][a-z\d]{1,30});)/gi, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** The words of a piece of HTML, still escaped. */
const words = (html) => html.replace(/<[^>]*>/g, '').trim();
const unescape = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');

// ---------------------------------------------------------------- Direction

const RTL = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]/gu, LETTER = /\p{L}/gu;
/** "3 x 8-10 @2", "80 kg x 6", "2:30": read from left to right, also inside an Arabic sentence. */
const UNIT = '(?:kg|lbs?|RIR|RPE|reps?|min|sec|s|cm|%)', AMOUNT = `\\d(?:[\\d.,]{0,9}\\d)?(?:\\s?${UNIT}(?![\\p{L}]))?`;
const SETS = new RegExp(`${AMOUNT}(?:\\s*(?:[x×/@:–—-]|&times;)\\s*${AMOUNT})+`, 'gu');
/** `dir="auto"` looks at the first letter only, so an Arabic sentence that starts with "RIR" comes out wrong. This looks at the first letter, then at most of them. '' when there are no words to tell. */
export function direction(html) {
  const text = html.replace(/<[^>]*>|&[^;\s]+;/g, ' ').replace(SETS, ' '), all = text.match(LETTER), rtl = text.match(RTL);
  if (!all) return '';
  if (!rtl) return 'ltr';
  return /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]/u.test(all[0]) || rtl.length * 2 > all.length ? 'rtl' : 'ltr';
}
const dirAttr = (html) => { const d = direction(html); return d ? ` dir="${d}"` : ''; };
const AMOUNTS = new RegExp(`(<code>[^<]*</code>|<[^>]*>)|(${SETS.source})|(\\d) (?=${UNIT}(?!\\p{L}))`, 'gu');
/** "8-10" and "3 min" stay on one line. In a sentence from right to left, "3 x 10" also stays "3 x 10". */
const amounts = (html, rtl = direction(html) === 'rtl') => html.replace(AMOUNTS, (all, tag, sets, number) => {
  if (tag) return tag;
  if (number) return `${number}&nbsp;`;
  const short = sets.length <= 16 ? ' class="n"' : '';
  return rtl ? `<bdi dir="ltr"${short}>${sets}</bdi>` : short ? `<span${short}>${sets}</span>` : all;
});
const hasArabic = (s) => /[\u0600-\u08FF\uFB50-\uFDFF\uFE70-\uFEFC]/u.test(s);

// ---------------------------------------------------------------- Lines: properties and comments go first

const looksLikeProperties = (lines) => { const first = lines.find((l) => l.trim() && !/^\s*#/.test(l)); return first === undefined ? lines.every((l) => !l.trim()) : /^["']?[\p{L}_][^:\n]{0,80}:(\s|$)/u.test(first); };

/** The lines a client may see, each with its number in the file, and the title from the properties. */
export function readLines(text) {
  const raw = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\0/g, '\uFFFD').split('\n'), props = {};
  let from = 0;
  const top = raw.findIndex((l) => l.trim());
  if (top >= 0 && /^---\s*$/.test(raw[top])) {
    const end = raw.findIndex((l, i) => i > top && /^(---|\.\.\.)\s*$/.test(l)), inside = raw.slice(top + 1, end < 0 ? top + 2 : end);
    if (looksLikeProperties(inside) && (end >= 0 || inside.some((l) => l.trim()))) {
      if (end < 0) throw new NoteError(top + 1, 'The properties at the top never end. Close them with a line of three dashes (---).');
      for (const l of inside) { const m = /^(title|lang):\s*(.+?)\s*$/i.exec(l); if (m) props[m[1].toLowerCase()] = m[2].replace(/^(["'])(.*)\1$/, '$2').trim(); }
      from = end + 1;
    }
  }
  const lines = [];
  /** The code block and the comment we are in now. */
  let fence = null, comment = null;
  for (let i = from; i < raw.length; i++) {
    const s = raw[i], n = i + 1;
    if (!comment && fence) {
      const end = /^[\s>]*(`{3,}|~{3,})\s*$/.exec(s);
      if (fence.quoted && !/^\s*>/.test(s)) fence = null;
      else { if (end && end[1][0] === fence.mark[0] && end[1].length >= fence.mark.length) fence = null; lines.push({ n, s }); continue; }
    }
    if (!comment) {
      const open = /^[\s>]*(?:(?:[-*+]|\d{1,9}[.)])\s+)?(`{3,}|~{3,})([^`]*)$/.exec(s);
      if (open) { fence = { mark: open[1], quoted: /^\s*>/.test(s) }; lines.push({ n, s }); continue; }
    }
    let out = '', k = 0, hid = !!comment;
    while (k < s.length) {
      if (comment) {
        const end = s.indexOf(comment.end, k);
        if (end < 0) { k = s.length; break; }
        k = end + comment.end.length; comment = null;
      } else if (s[k] === '\\') { out += s.slice(k, k + 2); k += 2; }
      else if (s[k] === '`') {
        const run = /`+/y; run.lastIndex = k; const mark = run.exec(s)[0], end = closing(s, mark, k + mark.length), to = end < 0 ? k + mark.length : end + mark.length;
        out += s.slice(k, to); k = to;
      } else if (s.startsWith('%%', k)) { comment = { end: '%%', n }; k += 2; hid = true; }
      else if (s.startsWith('<!--', k)) { comment = { end: '-->', n }; k += 4; hid = true; }
      else { const next = /[\\`%<]/g; next.lastIndex = k + 1; const m = next.exec(s), to = m ? m.index : s.length; out += s.slice(k, to); k = to; }
    }
    lines.push(hid && !out.trim() ? { n, s: '', hidden: true } : { n, s: out });
  }
  if (comment) throw new NoteError(comment.n, comment.end === '%%' ? 'This comment (%%) never ends. Close it with %%, or nobody can tell what is private.' : 'This comment (<!--) never ends. Close it with -->, or nobody can tell what is private.');
  // A comment on a line of its own inside a table or a list does not cut it in two.
  const kept = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].hidden) { kept.push(lines[i]); continue; }
    const before = kept.at(-1)?.s ?? '', gone = lines[i];
    while (lines[i + 1]?.hidden) i++;
    const after = lines[i + 1]?.s ?? '';
    if (!((before.includes('|') && after.includes('|')) || (before.trim() && item(after)))) kept.push(gone);
  }
  return { lines: kept.map(({ n, s }) => ({ n, s: tabs(s) })), props };
}
/** Where a run of backticks that long stands next, or -1. */
function closing(s, mark, from) {
  const run = /`+/g; run.lastIndex = from;
  for (let m = run.exec(s); m; m = run.exec(s)) if (m[0].length === mark.length) return m.index;
  return -1;
}
/** Tabs at the start of a line count as four spaces. */
function tabs(s) {
  const lead = /^[ \t]*/.exec(s)[0];
  if (!lead.includes('\t')) return s;
  let w = 0; for (const c of lead) w += c === '\t' ? 4 - (w % 4) : 1;
  return ' '.repeat(w) + s.slice(lead.length);
}

// ---------------------------------------------------------------- Blocks

const indent = (s) => s.length - s.trimStart().length, blank = (s) => !s.trim();
const isRule = (s) => /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(s);
const heading = (s) => { const m = /^ {0,3}(#{1,6})(?=[ \t]|$)/.exec(s); return m && { level: m[1].length, text: s.slice(m[0].length).trim().replace(/(^|[ \t])#+$/, '').trim() }; };
const fenceOf = (s) => { const m = /^ *(`{3,}|~{3,})([^`]*)$/.exec(s); return m && { mark: m[1], lang: m[2].trim().split(/[\s{]/)[0].toLowerCase() }; };
const isQuote = (s) => /^ {0,3}>/.test(s);
const pageBreak = (s) => /^\s*<div style="\s*(?:page-)?break-(?:after|before)\s*:\s*(?:always|page)\s*;?\s*"\s*>\s*<\/div>\s*$/i.test(s);
function item(s) {
  const m = isRule(s) ? null : /^( *)([-*+]|\d{1,9}[.)])(?:([ \t]+)(.*))?$/.exec(s);
  if (!m) return null;
  const space = tabs(m[3] ?? ' ').length;
  return { indent: m[1].length, ordered: m[2].length > 1, start: parseInt(m[2], 10) || 0, content: m[1].length + m[2].length + (space > 4 ? 1 : space), text: (m[4] ?? '').trimEnd() };
}
const starts = (s) => isRule(s) || !!heading(s) || !!fenceOf(s) || isQuote(s) || !!item(s) || pageBreak(s);
/** The cells of a table line. `\|` is a bar inside a cell. */
function cells(s) {
  const out = [''], t = s.trim();
  for (let i = t[0] === '|' ? 1 : 0; i < t.length; i++) {
    if (t[i] === '\\' && t[i + 1] === '|') { out[out.length - 1] += '|'; i++; }
    else if (t[i] === '|') { if (i < t.length - 1) out.push(''); }
    else out[out.length - 1] += t[i];
  }
  return out.map((c) => c.trim());
}
const isTable = (head, line) => !!line && head.s.includes('|') && /^ *\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/.test(line.s) && (line.s.includes('|') || head.s.trim().startsWith('|'));

function blocks(lines, doc, depth = 0, inList = false) {
  const out = [];
  if (depth > MAX_DEPTH) return lines.length ? [{ type: 'text', lines }] : out;
  let i = 0;
  while (i < lines.length) {
    const { n, s } = lines[i];
    if (blank(s)) { i++; continue; }
    if (pageBreak(s)) { out.push({ type: 'break' }); i++; continue; }
    const h = heading(s), f = fenceOf(s);
    if (h) { out.push({ type: 'heading', n, ...h }); i++; continue; }
    if (f && (inList || indent(s) < 4)) {
      const code = [], by = indent(s);
      for (i++; i < lines.length; i++) {
        const end = /^ *(`{3,}|~{3,})[ \t]*$/.exec(lines[i].s);
        if (end && end[1][0] === f.mark[0] && end[1].length >= f.mark.length) { i++; break; }
        code.push(lines[i].s.slice(Math.min(by, indent(lines[i].s))));
      }
      out.push({ type: 'code', n, lang: f.lang, text: code.join('\n') }); continue;
    }
    if (isRule(s)) { out.push({ type: 'rule' }); i++; continue; }
    if (isQuote(s)) {
      const inner = [];
      for (; i < lines.length; i++) {
        const l = lines[i], last = inner[inner.length - 1]?.s ?? '';
        if (isQuote(l.s)) inner.push({ n: l.n, s: tabs(l.s.replace(/^ {0,3}> ?/, '')) });
        // A line without its ">" still belongs to the sentence before it.
        else if (!blank(l.s) && !starts(l.s) && !blank(last) && !starts(last) && !last.includes('|')) inner.push(l);
        else break;
      }
      const call = /^\[!([^\]|]+)(?:\|[^\]]*)?\][+-]?[ \t]*(.*)$/.exec(inner[0].s.trim());
      if (call) out.push({ type: 'callout', n, kind: call[1].trim().toLowerCase(), title: call[2].trim(), body: blocks(inner.slice(1), doc, depth + 1) });
      else out.push({ type: 'quote', body: blocks(inner, doc, depth + 1) });
      continue;
    }
    if (item(s) && (inList || indent(s) < 4)) { const [node, next] = list(lines, i, doc, depth); out.push(node); i = next; continue; }
    if (isTable(lines[i], lines[i + 1])) {
      const head = cells(s), align = cells(lines[i + 1].s).map((c) => (/^:-*:$/.test(c) ? 'c' : /:$/.test(c) ? 'r' : '')), rows = [];
      for (i += 2; i < lines.length && lines[i].s.includes('|') && !starts(lines[i].s); i++) {
        const row = cells(lines[i].s);
        if (row.length > head.length) { doc.warn(lines[i].n, `This table row has ${row.length} cells and its heading has ${head.length}. What is too much is left out.`); row.length = head.length; }
        rows.push({ n: lines[i].n, cells: row });
      }
      out.push({ type: 'table', n, head, align, rows }); continue;
    }
    if (!inList && indent(s) >= 4) {
      const code = [];
      for (; i < lines.length && (blank(lines[i].s) || indent(lines[i].s) >= 4); i++) code.push(lines[i].s.slice(4));
      out.push({ type: 'code', n, lang: '', text: code.join('\n').trimEnd() }); continue;
    }
    const note = /^\s*\[\^([^\]\s]+)\]:[ \t]*(.*)$/.exec(s), ref = /^\s*\[([^\]^][^\]]*)\]:[ \t]+<?([^\s>]+)>?(?:[ \t]+["'(].*)?$/.exec(s);
    if (note) { doc.notes.set(note[1].toLowerCase(), { n, s: note[2] }); i++; continue; }
    if (ref) { doc.refs.set(ref[1].trim().toLowerCase(), ref[2]); i++; continue; }
    const text = [];
    for (; i < lines.length; i++) {
      const l = lines[i], under = text.length && /^ {0,3}(=+|-{2,})[ \t]*$/.exec(l.s);
      if (under) { out.push({ type: 'heading', n: text[0].n, level: under[1][0] === '=' ? 1 : 2, text: text.map((x) => x.s).join(' ') }); text.length = 0; i++; break; }
      if (blank(l.s) || (text.length && (starts(l.s) || isTable(l, lines[i + 1])))) break;
      text.push({ n: l.n, s: l.s.trim() });
    }
    if (text.length) out.push({ type: 'text', lines: text });
  }
  return out;
}

/** A list from line `i` on. Obsidian is easy about how far a line is moved in, so two spaces are enough to belong to the line above. */
function list(lines, i, doc, depth) {
  const first = item(lines[i].s), base = first.indent, items = [];
  let loose = false;
  while (i < lines.length) {
    const m = item(lines[i].s);
    if (!m || m.ordered !== first.ordered || m.indent > base + 1) break;
    const inner = [{ n: lines[i].n, s: m.text }];
    let gap = [], shift = -1, code = fenceOf(m.text)?.mark ?? '';
    for (i++; i < lines.length; i++) {
      const l = lines[i], by = indent(l.s);
      if (blank(l.s)) { gap.push({ n: l.n, s: '' }); continue; }
      if (by >= base + 2) {
        if (shift < 0) shift = Math.min(m.content, by);
        inner.push(...gap, { n: l.n, s: l.s.slice(Math.min(by, shift)) });
        const f = fenceOf(l.s); if (f) code = !code ? f.mark : f.mark.startsWith(code) && !f.lang ? '' : code;
      } else if (code || gap.length || starts(l.s) || isTable(l, lines[i + 1])) break;
      else inner.push({ n: l.n, s: l.s.trim() });
      if (gap.length) { gap = []; }
    }
    const task = /^\[(.)\](?:[ \t]+(.*)|$)/u.exec(inner[0].s);
    if (task) inner[0] = { n: inner[0].n, s: task[2] ?? '' };
    items.push({ task: task?.[1] ?? null, body: blocks(inner, doc, depth + 1, true) });
    if (gap.length && i < lines.length && item(lines[i].s) && item(lines[i].s).ordered === first.ordered) loose = true;
  }
  return [{ type: 'list', ordered: first.ordered, start: first.start, loose, items }, i];
}

// ---------------------------------------------------------------- Inside a line

/** Harmless tags that say something about text. They are written again without anything else that stood in them. */
const TAGS = /<(\/?)(br|b|i|em|strong|u|s|del|sub|sup|kbd|mark|small)[ \t]*\/?>/iy;
const ADDRESS = /(?:https?:\/\/|www\.)[^\s<>"`|]{1,2000}/iy, SPECIAL = /[\\`%!<[#&*_~=\nhHwW]/g;
const slug = (s) => { let t = s; try { t = decodeURIComponent(s); } catch { /* Not written as an address. */ } return t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim(); };

/** Only addresses that open a page, a mail or a call. Anything else (a note, a file, a script) gives null and stays plain words. */
export function safeAddress(raw) {
  const s = raw.replace(/&amp;/g, '&').trim(), full = /^www\./i.test(s) ? `https://${s}` : s;
  if (/[\u0000-\u0020\u007f]/.test(full) || !/^(?:https?:\/\/|mailto:|tel:)./i.test(full)) return null;
  try { return new URL(full).href; } catch { return null; }
}
const shortAddress = (url) => url.replace(/^(?:https?:\/\/)?(?:www\.)?/i, '').replace(/\/$/, '');
/** "https://a.b/c_(d)." without the full stop and a bracket that was opened before it. */
function trimAddress(s) {
  for (;;) {
    const c = s[s.length - 1];
    if (/[.,:;!?'*_~=…،؛؟]/.test(c)) s = s.slice(0, -1);
    else if (c === ')' && s.split(')').length > s.split('(').length) s = s.slice(0, -1);
    else return s;
  }
}
/** `(address "title")` after `[words]`: where it ends, and the address. */
function target(s, i) {
  const m = /\([ \t]*(?:<([^<>\n]*)>|((?:[^\s()\\]|\\.|\((?:[^\s()\\]|\\.)*\)){0,3000}))(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?[ \t]*\)/y;
  m.lastIndex = i; const r = m.exec(s);
  return r && { url: (r[1] ?? r[2]).replace(/\\([!-/:-@[-`{-~])/g, '$1'), end: m.lastIndex };
}
const SIZE = /^\s*(\d{1,4})(?:x(\d{1,4}))?\s*$/i;

function inline(src, n, doc, depth = 0, linked = false) {
  const out = [], marks = [], open = [], lineAt = (i) => n + (src.slice(0, i).match(/\n/g)?.length ?? 0);
  if (depth > MAX_DEPTH) return escText(src);
  let text = '', i = 0;
  const flush = () => { if (text) { out.push(escText(text)); text = ''; } }, html = (h) => { flush(); out.push(h); };
  // Which "]" belongs to which "[", found once for the whole text.
  const pair = new Map(), stack = [];
  for (let k = 0; k < src.length; k++) { const c = src[k]; if (c === '\\') k++; else if (c === '[') stack.push(k); else if (c === ']' && stack.length) pair.set(stack.pop(), k); }
  const noCode = new Set();

  while (i < src.length) {
    const c = src[i], rest = (s) => src.startsWith(s, i);
    if (c === '\\') {
      if (src[i + 1] === '\n') i++;
      else if (/[!-/:-@[-`{-~]/.test(src[i + 1] ?? '')) { flush(); out.push(esc(src[i + 1])); i += 2; }
      else { text += c; i++; }
    } else if (c === '`') {
      const run = /`+/y; run.lastIndex = i; const mark = run.exec(src)[0], end = noCode.has(mark.length) ? -1 : closing(src, mark, i + mark.length);
      if (end < 0) { noCode.add(mark.length); text += mark; i += mark.length; }
      else { const code = src.slice(i + mark.length, end).replace(/\n/g, ' '); html(`<code>${esc(/^ .*[^ ].* $/.test(code) ? code.slice(1, -1) : code)}</code>`); i = end + mark.length; }
    } else if (rest('%%') || rest('<!--')) throw new NoteError(lineAt(i), 'It is not clear where this comment starts and ends. Put it on lines of its own.');
    else if (rest('![[') || rest('[[')) {
      const at = i + (c === '!' ? 3 : 2), end = src.slice(at, at + 600).indexOf(']]'), inner = end < 0 ? null : src.slice(at, at + end);
      if (inner === null || inner.includes('\n') || !inner.trim()) { text += c; i++; continue; }
      const [to, ...more] = inner.split('|');
      if (c === '!') html(embed(to.trim(), more, lineAt(i), doc)); else html(wiki(to.trim(), more.join('|').trim(), doc, linked));
      i = at + end + 2;
    } else if (c === '!' && src[i + 1] === '[' && pair.has(i + 1)) {
      const close = pair.get(i + 1), t = target(src, close + 1), [alt, ...more] = src.slice(i + 2, close).split('|');
      if (!t) { text += c; i++; continue; }
      const web = safeAddress(t.url), line = lineAt(i);
      if (/^data:/i.test(t.url)) doc.warn(line, 'A picture inside the text itself is left out. Save it as a file in the vault.');
      else if (web) { if (!/^https:\/\/(?:www\.|m\.)?(?:youtube\.com|youtu\.be|vimeo\.com)\//i.test(web)) doc.warn(line, 'A picture from the internet is shown as a link. Save it in the vault to show it.'); html(link(web, alt.trim() ? escText(alt.trim()) : '', linked)); }
      else html(picture(t.url, SIZE.test(alt) && !more.length ? alt : more.at(-1), /[^|]/.test(alt) && !SIZE.test(alt) ? alt : '', line, doc));
      i = t.end;
    } else if (c === '[') {
      const foot = /\[\^([^\]\s]{1,100})\]/y; foot.lastIndex = i; const fm = foot.exec(src);
      if (fm && doc.notes.has(fm[1].toLowerCase())) {
        const id = fm[1].toLowerCase(); if (!doc.used.includes(id)) doc.used.push(id);
        const k = doc.used.indexOf(id) + 1; html(linked ? `<sup>${k}</sup>` : `<sup><a href="#fn${k}">${k}</a></sup>`); i = foot.lastIndex; continue;
      }
      const close = pair.get(i), t = close === undefined ? null : target(src, close + 1);
      if (close === undefined) { text += c; i++; continue; }
      let url = t?.url, end = t?.end;
      if (!t) {
        const full = /\[([^\]\n]*)\]/y; full.lastIndex = close + 1; const m = src[close + 1] === '[' ? full.exec(src) : null;
        url = doc.refs.get((m?.[1] || src.slice(i + 1, close)).trim().toLowerCase()); end = m ? full.lastIndex : close + 1;
        if (url === undefined) { text += c; i++; continue; }
      }
      const inside = inline(src.slice(i + 1, close), lineAt(i), doc, depth + 1, true), web = safeAddress(url), here = url.startsWith('#') ? doc.anchors.get(slug(url.split('#').at(-1))) : null;
      if (web) html(link(web, inside, linked));
      else if (here && !linked) html(`<a href="#${here}">${inside}</a>`);
      else { if (/^[a-z][a-z\d+.-]*:/i.test(url)) doc.warn(lineAt(i), 'This link is shown as plain words. Only web, mail and phone addresses work in a PDF.'); html(inside); }
      i = end;
    } else if (c === '<') {
      const auto = /<((?:https?:\/\/|mailto:)[^\s<>]+)>/iy; auto.lastIndex = i; const a = auto.exec(src); TAGS.lastIndex = i; const t = a ? null : TAGS.exec(src);
      if (a) { const web = safeAddress(a[1]); html(web ? link(web, '', linked) : escText(a[1])); i = auto.lastIndex; }
      else if (t) {
        const tag = t[2].toLowerCase();
        if (tag === 'br') html('<br>');
        else if (!t[1]) { html(`<${tag}>`); open.push(tag); }
        else if (open.includes(tag)) { let o; do { o = open.pop(); html(`</${o}>`); } while (o !== tag); }
        i = TAGS.lastIndex;
      } else {
        if (/^<\/?[a-z][^\n>]*>/i.test(src.slice(i, i + 300))) doc.warn(lineAt(i), 'HTML is shown as it is written. Only <br> and a few tags for bold, small or raised text work.');
        text += c; i++;
      }
    } else if (/[hw]/i.test(c)) {
      ADDRESS.lastIndex = i; const m = /[\p{L}\p{N}/]/u.test(src[i - 1] ?? '') ? null : ADDRESS.exec(src), url = m && trimAddress(m[0]), web = url && safeAddress(url);
      if (web) { html(link(web, '', linked)); i += url.length; } else { text += c; i++; }
    } else if (c === '#') {
      const tag = /#[\p{L}\p{N}_/-]+/uy; tag.lastIndex = i; const m = /\s/.test(src[i - 1] ?? ' ') ? tag.exec(src) : null;
      if (m && /[^\d#]/.test(m[0])) { html(`<span class="tag">${esc(m[0])}</span>`); i = tag.lastIndex; } else { text += c; i++; }
    } else if (c === '\n') { text = text.trimEnd(); html('<br>'); i++; }
    else if ('*_~='.includes(c)) {
      let len = 1; while (src[i + len] === c) len++;
      if (((c === '~' || c === '=') && len !== 2) || len > 20) { text += c.repeat(len); i += len; continue; }
      const before = /[\s\S]$/u.exec(src.slice(Math.max(0, i - 2), i))?.[0] ?? ' ', after = /^[\s\S]/u.exec(src.slice(i + len, i + len + 2))?.[0] ?? ' ';
      const sb = /\s/u.test(before), sa = /\s/u.test(after), pb = /[\p{P}\p{S}]/u.test(before), pa = /[\p{P}\p{S}]/u.test(after);
      const left = !sa && (!pa || sb || pb), right = !sb && (!pb || sa || pa);
      flush(); const m = { c, len, size: len, open: left && (c !== '_' || !right || pb), close: right && (c !== '_' || !left || pa), before: '', after: '' };
      marks.push(m); out.push(m); i += len;
    } else {
      SPECIAL.lastIndex = i + 1; const next = SPECIAL.exec(src), to = next ? next.index : src.length;
      text += src.slice(i, to); i = to;
    }
  }
  while (open.length) html(`</${open.pop()}>`);
  flush(); emphasis(marks);
  return out.map((o) => (typeof o === 'string' ? o : o.before + esc(o.c.repeat(o.len)) + o.after)).join('');
}

/** Finds which marks belong together, by the rules of CommonMark. A mark without a partner stays as it is written. */
function emphasis(marks) {
  const stack = [], bottom = new Map();
  for (const m of marks) {
    const single = m.c === '*' || m.c === '_', key = `${m.c}${m.open ? 1 : 0}${m.size % 3}`;
    while (m.close && m.len > 0) {
      let p = stack.length - 1; const low = Math.min(bottom.get(key) ?? 0, stack.length);
      for (; p >= low; p--) {
        const o = stack[p];
        if (o.c === m.c && !(single && (o.close || m.open) && (o.size + m.size) % 3 === 0 && !(o.size % 3 === 0 && m.size % 3 === 0))) break;
      }
      if (p < low) { bottom.set(key, stack.length); break; }
      const o = stack[p], use = Math.min(o.len, m.len) >= 2 ? 2 : 1, tag = m.c === '~' ? 'del' : m.c === '=' ? 'mark' : use === 2 ? 'strong' : 'em';
      stack.length = p + 1; for (const [k, v] of bottom) if (v > p) bottom.set(k, p);
      o.after = `<${tag}>${o.after}`; m.before += `</${tag}>`; o.len -= use; m.len -= use;
      if (!o.len) stack.pop();
    }
    if (m.open && m.len > 0) stack.push(m);
  }
}

const link = (url, inside, linked) => (linked ? inside || esc(shortAddress(url)) : inside ? `<a href="${esc(url)}">${inside}</a>` : `<a class="url" href="${esc(url)}">${esc(shortAddress(url))}</a>`);
/** `[[Folder/Note#Heading|words]]`: the words, else the name of the note. Never the folder. A heading of this very note becomes a link. */
function wiki(to, alias, doc, linked) {
  const [note, ...parts] = to.split('#'), head = parts.filter((p) => !p.startsWith('^')).at(-1)?.trim() ?? '', name = note.split('/').at(-1).replace(/\.md$/i, '').trim();
  const show = escText(alias || [name, head].filter(Boolean).join(' > ')), here = !name && head ? doc.anchors.get(slug(head)) : null;
  return here && !linked ? `<a href="#${here}">${show}</a>` : show;
}
function embed(to, more, line, doc) {
  const file = to.split('#')[0].trim();
  if (PICTURE.test(file)) return picture(file, more.at(-1), '', line, doc);
  if (/\.hei[cf]$/i.test(file)) doc.warn(line, `"${file}" is left out: this kind of iPhone photo cannot be shown. Save it as JPEG or PNG.`);
  else doc.warn(line, `"${file || to}" is left out: only pictures can be put into a PDF, not other notes or files.`);
  return '';
}
function picture(path, size, alt, line, doc) {
  const p = doc.picture(path, line); if (!p) return '';
  const [, w, h] = SIZE.exec(size ?? '') ?? [], width = w ? +w : p.width, attrs = [width ? `width:${width}px` : '', w && h ? `height:${+h}px` : ''].filter(Boolean).join(';');
  return `<img src="${esc(p.src)}" alt="${esc(alt.trim())}"${attrs ? ` style="${attrs}"` : ''}>`;
}

// ---------------------------------------------------------------- The page

/** Blocks that only work inside Obsidian. */
const LIVE = new Set(['dataview', 'dataviewjs', 'query', 'tasks', 'button', 'tracker', 'chart', 'meta-bind']);
const RED = new Set(['warning', 'caution', 'attention', 'danger', 'error', 'failure', 'fail', 'missing', 'bug']), MARKED = new Set(['tip', 'hint', 'important', 'success', 'check', 'done']);

function draw(nodes, doc) {
  return nodes.map((b, i) => {
    const next = nodes[i + 1];
    if (b.type === 'break') return '<div class="break"></div>';
    if (b.type === 'rule') return '<hr>';
    if (b.type === 'heading') { const h = b.html ?? inline(b.text, b.n, doc), level = Math.min(6, b.level + doc.lower); return `<h${level} id="${b.id}"${dirAttr(h)}>${amounts(h)}</h${level}>`; }
    if (b.type === 'code') {
      if (LIVE.has(b.lang)) {
        // Dynamic Obsidian blocks cannot be executed in a standalone PDF. Keep their source visible rather than silently dropping content.
        doc.warn(b.n, `This "${b.lang}" block is Obsidian-only; its source is shown because the PDF cannot evaluate it.`);
        return `<div class="obsidian-source"><p class="name">Obsidian-only block: ${esc(b.lang)}</p><pre dir="ltr"><code>${esc(b.text)}</code></pre></div>`;
      }
      return `<pre dir="ltr"><code>${esc(b.text)}</code></pre>`;
    }
    if (b.type === 'quote') { const inner = draw(b.body, doc); return `<blockquote${dirAttr(inner)}>${inner}</blockquote>`; }
    if (b.type === 'callout') {
      const inner = draw(b.body, doc), title = b.title ? inline(b.title, b.n, doc) : esc(b.kind[0].toUpperCase() + b.kind.slice(1)), look = RED.has(b.kind) ? ' red' : MARKED.has(b.kind) ? ' marked' : '';
      return `<div class="callout${look}${words(inner).length > 700 ? ' long' : ''}"${dirAttr(b.title ? title + inner : inner)}><p class="name">${amounts(title)}</p>${inner}</div>`;
    }
    if (b.type === 'list') {
      const items = b.items.map((it) => {
        const inner = draw(it.body, doc), own = it.body[0]?.type === 'text' ? inner.slice(0, inner.indexOf('</p>')) : inner;
        const box = it.task === null ? '' : `<span class="box${it.task === ' ' ? '' : it.task === '-' ? ' off' : ' on'}"></span>`;
        return `<li${it.task === null ? '' : ' class="task"'}${dirAttr(own)}>${box}${inner}</li>`;
      }).join(''), tag = b.ordered ? 'ol' : 'ul';
      return `<${tag}${b.ordered && b.start !== 1 ? ` start="${b.start}"` : ''}${b.loose ? ' class="loose"' : ''}${dirAttr(items)}>${items}</${tag}>`;
    }
    if (b.type === 'table') return table(b, doc);
    return paragraph(b, next, doc);
  }).join('\n');
}
function paragraph(b, next, doc) {
  // Names of blocks (^warmup) and lines with nothing but #tags are for the person who writes.
  const lines = b.lines.map((l, i) => (i === b.lines.length - 1 ? { n: l.n, s: l.s.replace(/(^|\s)\^[A-Za-z\d-]+$/, '') } : l)).filter((l) => l.s.trim() && !/^(?:#(?=[^\s#]*[^\d\s#])[^\s#]+\s*)+$/u.test(l.s));
  if (!lines.length) return '';
  const h = inline(lines.map((l) => l.s).join('\n'), lines[0].n, doc);
  if (!h.trim()) return '';
  if (!words(h) && h.includes('<img')) return `<p class="picture">${h}</p>`;
  // "Warm-up:" or a line in bold above a list or a table stays with it.
  const leads = next && ['list', 'table', 'code'].includes(next.type) && (/^<strong>(?:(?!<strong>).)*<\/strong>:?$/.test(h) || /[:：]\s*$/.test(words(h)));
  return `<p${leads ? ' class="leads"' : ''}${dirAttr(h)}>${amounts(h)}</p>`;
}

function table(b, doc) {
  const head = b.head.map((c) => inline(c, b.n, doc)), rows = b.rows.map((r) => r.cells.map((c) => inline(c, r.n, doc))), all = [head, ...rows].flat().join(' '), dir = direction(all) || doc.dir;
  const cls = (i, more = '') => { const c = [b.align[i] ?? '', more].filter(Boolean).join(' '); return c ? ` class="${c}"` : ''; }, cell = (h) => amounts(h, dir === 'rtl'), dirOf = (h) => { const d = direction(h); return d && d !== dir ? ` dir="${d}"` : ''; };
  const names = head.map((h) => esc(unescape(words(h))));
  const body = rows.map((r) => `<tr>${r.map((h, i) => `<td${cls(i, h ? '' : 'none')} data-name="${names[i]}"${dirOf(h)}>${cell(h)}</td>`).join('')}</tr>`).join('\n');
  return `<table dir="${dir}">${head.some((h) => h) ? `<thead><tr>${head.map((h, i) => `<th scope="col"${cls(i)}${dirOf(h)}>${cell(h)}</th>`).join('')}</tr></thead>` : ''}<tbody>${body}</tbody></table>`;
}

/**
 * A note as one HTML page.
 * `picture(path, line)` gives `{ src, width }` for a picture of the vault or null, `warn(line, text)` hears what the writer should know, `css` is the look.
 */
export function guidePage(note, { name, css = '', picture = () => null, warn = () => {} }) {
  const { lines, props } = readLines(note), doc = { picture, warn, notes: new Map(), refs: new Map(), used: [], anchors: new Map(), lower: 0, dir: 'ltr' };
  let nodes = blocks(lines, doc);
  const quiet = { ...doc, picture: () => null, warn: () => {}, used: [] };
  // The title: from the properties, else the heading the note starts with, else the name of the file. It is said once.
  let title = props.title ? escText(props.title) : '';
  const first = nodes[0]?.type === 'heading' && nodes[0].level === 1 ? nodes[0] : null, firstHtml = first ? inline(first.text, first.n, quiet, 0, true) : '';
  if (first && (!title || slug(words(title)) === slug(words(firstHtml)))) { nodes = nodes.slice(1); title ||= firstHtml; }
  if (!words(title)) title = esc(name);
  let count = 0;
  const heads = [], number = (list) => { for (const b of list) { if (b.type === 'heading') { b.id = `h${++count}`; heads.push(b); } else if (b.body) number(b.body); else if (b.items) b.items.forEach((it) => number(it.body)); } };
  number(nodes);
  for (const h of heads) { h.plain = words(inline(h.text, h.n, quiet, 0, true)); const key = slug(unescape(h.plain)); if (key && !doc.anchors.has(key)) doc.anchors.set(key, h.id); }
  doc.lower = nodes.some((b) => b.type === 'heading' && b.level === 1) ? 1 : 0;
  const all = lines.map((l) => l.s).join(' '), rtl = all.match(RTL)?.length ?? 0;
  doc.dir = rtl * 2 > (all.replace(/https?:\S+/g, '').match(LETTER)?.length ?? 0) ? 'rtl' : 'ltr';
  let body = draw(nodes, doc);
  if (!words(body) && !body.includes('<img')) throw new NoteError(1, 'There is nothing to read in this note yet.');
  if (doc.used.length) body += `\n<ol class="notes">${doc.used.map((id, k) => { const f = doc.notes.get(id), h = inline(f.s, f.n, doc); return `<li id="fn${k + 1}"${dirAttr(h)}>${amounts(h)}</li>`; }).join('')}</ol>`;
  // The parts of a longer guide, to tap on: a phone does not show the outline of a PDF.
  const top = heads.reduce((a, h) => Math.min(a, h.level), 6), parts = [top, top + 1].map((l) => heads.filter((h) => h.level === l && h.plain)).find((l) => l.length > 3) ?? [];
  const contents = parts.length ? `<ul class="contents">${parts.map((h) => `<li${dirAttr(h.plain)}><a href="#${h.id}">${amounts(h.plain)}</a></li>`).join('')}</ul>` : '';
  const lang = /^[a-z]{2,3}(?:-[a-z\d]{2,8})?$/i.test(props.lang ?? '') ? props.lang : doc.dir === 'rtl' && hasArabic(all) ? 'ar' : '';
  const html = `<!doctype html>
<html${lang ? ` lang="${lang}"` : ''} dir="${doc.dir}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${words(title)}</title><style>${css}</style></head>
<body><header><h1${dirAttr(title)}><span>${amounts(title)}</span></h1>${contents}</header>
<main>${body}</main></body></html>`;
  return { html, title: unescape(words(title)), arabic: hasArabic(all) || hasArabic(title) || hasArabic(name) };
}
