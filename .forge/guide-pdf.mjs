// vault-kit/.forge/guide-pdf.mjs
/**
 * Makes `Name.pdf` next to every `Name.md` of the guides folder, and saves the new ones in the repository.
 *
 * The workflow starts it. It uses only Node, git and the Chrome that GitHub's computers have: no packages, because this vault is private and the job may write to it.
 * - Which notes: each PDF says in its keywords what it was made from (the note, its pictures, this kit). A note whose PDF says something else is made again. So nothing is forgotten when a run was skipped, stopped or failed.
 * - Names and texts of notes are never put into a shell command: programs are started directly, with their arguments as a list.
 *
 * node .forge/guide-pdf.mjs                  makes what is missing or old, commits it and pushes it
 *   --all                                    makes every PDF again
 *   --only "07 Workout/Clients/Name.md"      makes one PDF next to its note and commits nothing, to try something
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { guidePage, NoteError } from './guide-note.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** FORGE passes on nothing larger than 25 MB. */
const MAX_PDF = 25 * 1024 * 1024, MAX_NOTE = 2 * 1024 * 1024, MAX_PICTURE = 40 * 1024 * 1024, TURNS = 6;
const BOT = { name: 'github-actions[bot]', email: '41898282+github-actions[bot]@users.noreply.github.com' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (...parts) => { const h = createHash('sha256'); for (const p of parts) h.update(p).update('\0'); return h.digest('hex'); };
/** What other programs get to see: never the key of the repository. */
const quietEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_CONFIG_|TOKEN|SECRET|PASSWORD|_KEY$/i.test(k)));

// ---------------------------------------------------------------- The kit

/** The look with its letters inside, and a mark that changes whenever something that makes the PDF changes. */
export function readKit(dir = HERE) {
  const read = (f) => fs.readFileSync(path.join(dir, f)), parts = ['guide-pdf.mjs', 'guide-note.mjs', 'guide.css'].map((f) => read(f).toString('utf8').replace(/\r\n/g, '\n'));
  const css = parts[2].replace(/\/\*[\s\S]*?\*\//g, '').replace(/url\((fonts\/[\w-]+\.woff2)\)/g, (_all, f) => { const font = read(f); parts.push(sha(font)); return `url(data:font/woff2;base64,${font.toString('base64')})`; });
  return { css, mark: sha(...parts).slice(0, 16) };
}

// ---------------------------------------------------------------- Chrome

const CHROMES = ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'];
export const findChrome = () => [process.env.CHROME_PATH, ...CHROMES].find((p) => p && fs.existsSync(p));

/** One browser for one note, spoken to over a pipe (Chrome's DevTools protocol). It has no network, and it is gone afterwards. */
class Chrome {
  constructor(exe, more = []) {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guide-')); this.id = 0; this.waiting = new Map(); this.said = '';
    this.child = spawn(exe, ['--headless=new', '--remote-debugging-pipe', `--user-data-dir=${this.dir}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync', '--disable-background-networking',
      '--disable-component-update', '--disable-dev-shm-usage', '--disable-gpu', '--host-resolver-rules=MAP * ~NOTFOUND', '--proxy-server=127.0.0.1:9', '--font-render-hinting=none', '--force-color-profile=srgb', '--lang=en-US', ...more, 'about:blank'],
    { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], env: quietEnv() });
    this.child.stderr.on('data', (d) => { this.said = (this.said + d).slice(-20_000); });
    this.gone = new Promise((r) => { this.child.once('exit', r); this.child.once('error', r); }).then((why) => {
      const lines = this.said.trim().split('\n'), clue = lines.find((l) => /sandbox/i.test(l)) ?? lines.at(-1);
      this.over = new Error(this.late ? 'Chrome needed more than two minutes for this note. Make it shorter.' : `Chrome stopped (${why instanceof Error ? why.message : why}). ${clue}`);
      for (const w of this.waiting.values()) w.no(this.over);
      this.waiting.clear();
    });
    this.timer = setTimeout(() => { this.late = true; this.child.kill('SIGKILL'); }, 120_000);
    this.child.stdio[3].on('error', () => {});
    let parts = [];
    this.child.stdio[4].on('error', () => {}).on('data', (d) => {
      for (let z = d.indexOf(0); z >= 0; z = d.indexOf(0)) { parts.push(d.subarray(0, z)); this.hear(JSON.parse(Buffer.concat(parts).toString('utf8'))); parts = []; d = d.subarray(z + 1); }
      parts.push(d);
    });
  }
  hear(m) { const w = this.waiting.get(m.id); if (!w) return; this.waiting.delete(m.id); if (m.error) w.no(new Error(`Chrome: ${m.error.message}`)); else w.ok(m.result); }
  send(method, params = {}) {
    if (this.over) return Promise.reject(this.over);
    const id = ++this.id;
    return new Promise((ok, no) => { this.waiting.set(id, { ok, no }); this.child.stdio[3].write(`${JSON.stringify({ id, method, params, sessionId: this.session })}\0`); });
  }
  /** Runs one of our own functions in the page. The page itself cannot run any. */
  async run(fn, ...args) {
    const r = await this.send('Runtime.evaluate', { expression: `(${fn})(${args.map((a) => JSON.stringify(a)).join(',')})`, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }
  async open() {
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' });
    this.session = (await this.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
    this.frame = (await this.send('Page.getFrameTree')).frameTree.frame.id;
  }
  async close() {
    clearTimeout(this.timer);
    if (!this.over) { this.child.stdio[3].write('{"id":0,"method":"Browser.close"}\0'); await Promise.race([this.gone, sleep(5000)]); if (!this.over) this.child.kill('SIGKILL'); }
    try { fs.rmSync(this.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* It is in the temp folder and can stay. */ }
  }
}

/** Runs in the browser. A picture as small as the page needs. Drawing it again also drops what a phone hides in a photo, such as the place where it was taken. */
const shrink = async (src, vector) => {
  const img = new Image(); img.src = src;
  try { await img.decode(); } catch { return null; }
  const w = img.naturalWidth, h = img.naturalHeight;
  if (vector) return { src, width: w };
  if (!w || !h) return null;
  const k = Math.min(1, 1200 / w, 1800 / h), c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
  const g = c.getContext('2d', { willReadFrequently: true }); g.imageSmoothingQuality = 'high'; g.drawImage(img, 0, 0, c.width, c.height);
  const d = g.getImageData(0, 0, c.width, c.height).data; let clear = false; for (let i = 3; i < d.length && !clear; i += 4) clear = d[i] < 255;
  const png = c.toDataURL('image/png'), jpeg = clear ? png : c.toDataURL('image/jpeg', 0.86);
  return { src: jpeg.length < png.length * 0.8 ? jpeg : png, width: w };
};
/** Runs in the browser. Letters and pictures ready, and every table as large as fits: normal, smaller, or each row as a card. */
const settle = async () => {
  await document.fonts.ready; await Promise.all([...document.images].map((i) => i.decode().catch(() => {})));
  for (const t of document.querySelectorAll('table')) {
    const room = t.parentElement.getBoundingClientRect().width, rows = [...t.tBodies[0].rows].slice(0, 400), range = document.createRange();
    // Not good: wider than the page, or a column so narrow that a sentence stands in it word by word.
    const good = () => t.getBoundingClientRect().width <= room + 1 && !rows.some((r) => [...r.cells].some((c) => {
      range.selectNodeContents(c); const lines = Math.round(range.getBoundingClientRect().height / parseFloat(getComputedStyle(c).lineHeight)); return lines > 5 && c.textContent.length / lines < 14;
    }));
    if (!['', 'small', 'smaller'].some((size) => { t.className = size; return good(); })) {
      t.className = 'cards';
      for (const c of t.querySelectorAll('td')) { const s = document.createElement('span'); s.append(...c.childNodes); c.append(s); if (!c.cellIndex || s.textContent.length > 8 || s.querySelector('img')) c.classList.add('wide'); }
    }
    // A small table is not spread over two pages.
    if (t.getBoundingClientRect().height < 340) t.classList.add('whole');
  }
};

const KINDS = [['png', (b) => b.readUInt32BE(0) === 0x89504e47], ['jpeg', (b) => b.readUInt16BE(0) === 0xffd8], ['gif', (b) => b.toString('latin1', 0, 4) === 'GIF8'], ['webp', (b) => b.toString('latin1', 8, 12) === 'WEBP'],
  ['avif', (b) => /^ftypavi[fs]/.test(b.toString('latin1', 4, 12))], ['bmp', (b) => b.toString('latin1', 0, 2) === 'BM'], ['svg+xml', (b) => /^\s*(?:<\?xml|<!--|<!doctype svg|<svg)/i.test(b.toString('utf8', 0, 400).replace(/^\uFEFF/, ''))]];
const kindOf = (b) => (b.length < 16 ? undefined : KINDS.find(([, is]) => is(b))?.[0]);

/** Prints a page. `page(ready)` gives its HTML once the pictures are ready. Gives the PDF, and the numbers of the pictures that could not be read. */
async function print(page, pictures, exe, more) {
  const chrome = new Chrome(exe, more);
  try {
    await chrome.open();
    const ready = [], broken = [];
    for (const [i, b] of pictures.entries()) { const kind = kindOf(b); ready.push(kind ? await chrome.run(shrink, `data:image/${kind};base64,${b.toString('base64')}`, kind === 'svg+xml') : null); if (!ready[i]) broken.push(i); }
    await chrome.send('Page.setDocumentContent', { frameId: chrome.frame, html: page((i) => ready[i]) });
    await chrome.send('Emulation.setEmulatedMedia', { media: 'print' });
    await chrome.run(settle);
    const { stream } = await chrome.send('Page.printToPDF', { preferCSSPageSize: true, printBackground: true, generateTaggedPDF: true, generateDocumentOutline: true, transferMode: 'ReturnAsStream' }), parts = [];
    for (;;) { const r = await chrome.send('IO.read', { handle: stream, size: 4_000_000 }); parts.push(Buffer.from(r.data, r.base64Encoded ? 'base64' : 'latin1')); if (r.eof) break; }
    return { pdf: Buffer.concat(parts), broken };
  } finally { await chrome.close(); }
}

/**
 * Chrome writes its own name and the time into a PDF. The same number of letters is put in their place (so nothing moves): what the PDF was made from, and a fixed date.
 * Then the same note always gives the same file, and another note never does.
 */
export function sign(pdf, stamp) {
  const text = pdf.toString('latin1'), at = text.indexOf('/Creator ('), creator = /\/Creator \((?:\\[\s\S]|[^\\)])*\)/y; creator.lastIndex = Math.max(at, 0);
  const room = (at < 0 ? 0 : creator.exec(text)?.[0].length ?? 0) - '/Keywords ()'.length;
  if (room < stamp.length) throw new Error('This Chrome writes its PDFs in another way. Get the newest vault-kit from FORGE.');
  const out = Buffer.from(pdf); out.write(`/Keywords (${stamp.padEnd(room)})`, at, 'latin1');
  for (const d of text.slice(0, at + 2000).matchAll(/\/(?:Creation|Mod)Date \(D:\d{14}/g)) out.write('20260101000000', d.index + d[0].length - 14, 'latin1');
  return out;
}
/** What a PDF says it was made from, or null when this kit did not make it. */
export const stampOf = (pdf) => /\/Keywords \((FORGE guide,[^)]*?) *\)/.exec(pdf.toString('latin1', 0, 8000))?.[1] ?? null;
const pagesOf = (pdf) => Math.max(0, ...[...pdf.toString('latin1').matchAll(/\/Type \/Pages\s*\/Count (\d+)/g)].map((m) => +m[1]));

// ---------------------------------------------------------------- One guide

const fold = (s) => s.normalize('NFC').toLowerCase(), folder = path.posix.dirname;
/** Finds a picture as Obsidian does: by its place in the vault, next to the note, or only by its name. `files` are the files git knows, so nothing outside the vault can be found. */
export function findPicture(files, note, wanted) {
  let w = wanted.trim().replace(/\\/g, '/');
  if (!files.has(w)) try { w = decodeURIComponent(w); } catch { /* A name with a real percent sign. */ }
  const dir = folder(note), clean = (p) => fold(path.posix.normalize(p)).replace(/^\/+/, ''), all = [...files.keys()];
  for (const place of [clean(w), clean(path.posix.join(dir, w))]) { const hit = all.find((f) => fold(f) === place); if (hit) return { file: hit, others: 0 }; }
  const name = clean(w).replace(/^(?:\.\.?\/)+/, ''), near = (f) => Number(folder(f) !== dir);
  const hits = all.filter((f) => fold(f).endsWith(`/${name}`)).sort((a, b) => near(a) - near(b) || a.length - b.length || (a < b ? -1 : 1));
  return hits[0] ? { file: hits[0], others: near(hits[0]) ? hits.length - 1 : 0 } : null;
}

/** Everything about a note that needs no browser: its page, its pictures, what the writer should know, and what its PDF is made from. */
export function readGuide({ note, text, blob, commit = '', files, kit }) {
  if (text.length > MAX_NOTE) throw new NoteError(1, 'This note is larger than 2 MB. Split it into several guides.');
  let source; try { source = new TextDecoder('utf-8', { fatal: true }).decode(text); } catch { throw new NoteError(1, 'This note is not saved as UTF-8 text. Open it in Obsidian, change something and save it.'); }
  const warnings = [], pictures = [], name = path.posix.basename(note).replace(/\.md$/i, ''), place = (hit) => pictures.findIndex((p) => p.file === hit?.file);
  const warn = (line, message) => { if (!warnings.some((w) => w.line === line && w.message === message)) warnings.push({ line, message }); };
  const picture = (wanted, line) => {
    const hit = findPicture(files, note, wanted);
    if (!hit) { warn(line, `The picture "${wanted}" is not in the vault. The guide is made without it.`); return null; }
    if (files.get(hit.file).size > MAX_PICTURE) { warn(line, `The picture "${wanted}" is larger than 40 MB and is left out.`); return null; }
    if (hit.others) warn(line, `${hit.others + 1} pictures are called "${wanted}". This one is used: ${hit.file}`);
    if (place(hit) < 0) pictures.push({ file: hit.file, line });
    return { src: `picture:${place(hit)}` };
  };
  const seen = guidePage(source, { name, picture, warn });
  const from = sha(kit.mark, commit, ...pictures.map((p) => `${p.file}:${files.get(p.file).blob}`)).slice(0, 16);
  const page = (ready) => guidePage(source, { name, css: kit.css, picture: (wanted) => { const i = place(findPicture(files, note, wanted)); return i < 0 ? null : ready(i); } }).html;
  return { note, title: seen.title, arabic: seen.arabic, stamp: `FORGE guide, note ${blob}, kit ${from}`, warnings, pictures, page };
}

/** The PDF of a note that was read. */
export async function makePdf(guide, { read, exe = findChrome() }) {
  if (!exe) throw new Error('There is no Chrome on this computer. Set CHROME_PATH to one.');
  const pictures = guide.pictures.map((p) => read(p.file));
  const { pdf, broken } = await print(guide.page, pictures, exe, []).catch((e) => {
    // Some computers do not let Chrome lock itself in. The page has no scripts and no network, so it may do without.
    if (!/sandbox/i.test(e.message)) throw e;
    return print(guide.page, pictures, exe, ['--no-sandbox']);
  });
  for (const i of broken) guide.warnings.push({ line: guide.pictures[i].line, message: `The picture "${path.posix.basename(guide.pictures[i].file)}" cannot be read and is left out. Save it as JPEG or PNG.` });
  if (pdf.toString('latin1', 0, 5) !== '%PDF-') throw new Error('Chrome did not give a PDF.');
  if (pdf.length > MAX_PDF) throw new NoteError(1, `The PDF is ${Math.ceil(pdf.length / 1048576)} MB. FORGE passes on 25 MB at most: use fewer pictures.`);
  return sign(pdf, guide.stamp);
}

// ---------------------------------------------------------------- The repository

const git = (root, args, { env = {}, input = '' } = {}) => execFileSync('git', args, { cwd: root, input, maxBuffer: 1 << 30, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', ...env } });
/** One line for the log. GitHub reads `::` as an order, so a name or a text cannot give one. */
const say = (s) => console.log(String(s).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/::/g, ': :'));
/** A line that GitHub shows at the note itself. */
function tell(kind, file, line, message) {
  const data = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A'), prop = (s) => data(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
  if (process.env.GITHUB_ACTIONS) console.log(`::${kind} ${file ? `file=${prop(file)},line=${line},` : ''}title=Program guides::${data(message)}`);
  else say(`${kind}: ${file ? `${file}, line ${line}: ` : ''}${message}`);
}

/** The folders with guides are written down once: the lines of the workflow that end in `.md`. */
export function foldersOf(workflow) {
  return [...workflow.matchAll(/^[ \t]*-[ \t]*(['"]?)([^!'"\s].*?)\/\*\*\/\*\.md\1[ \t]*(?:#.*)?\r?$/gm)].map((m) => m[2].replace(/''/g, "'").replace(/\/+$/, ''));
}
function readFolders(root) {
  const own = /^[^/]+\/[^/]+\/(\.github\/workflows\/[^@]+)@/.exec(process.env.GITHUB_WORKFLOW_REF ?? '')?.[1] ?? '.github/workflows/program-guides.yml', file = path.join(root, own);
  const folders = fs.existsSync(file) ? foldersOf(fs.readFileSync(file, 'utf8')) : [];
  if (!folders.length) throw new Error(`${own} does not say which folder has the guides. It needs a line like  - '07 Workout/Clients/**/*.md'`);
  return folders;
}

/** Every file of the last commit. Links to other places are not files. */
function tree(root) {
  const files = new Map();
  for (const l of git(root, ['ls-tree', '-r', '-z', '-l', 'HEAD']).toString('utf8').split('\0')) { const m = /^100\d{3} blob ([0-9a-f]+) +(\d+|-)\t([\s\S]+)$/.exec(l); if (m) files.set(m[3], { blob: m[1], size: +m[2] || 0 }); }
  return files;
}
/** The last commit that touched each file. FORGE asks that a PDF is not older than its note, so a note that was changed and changed back needs a new PDF too. */
function lastCommits(root, folders) {
  const last = new Map(); let commit = '';
  for (const p of git(root, ['--literal-pathspecs', 'log', '--first-parent', '-m', '--name-only', '-z', '--format=%x01%H', 'HEAD', '--', ...folders]).toString('utf8').split(/[\0\n]/)) { if (p.startsWith('\x01')) commit = p.slice(1); else if (p && !last.has(p)) last.set(p, commit); }
  return last;
}

/** Arabic needs letters that GitHub's computers do not have. They come from Ubuntu's own packages, and only when a note needs them. */
function arabicLetters() {
  const has = () => { try { return /Noto (?:Sans|Naskh) Arabic/.test(execFileSync('fc-list', [':lang=ar', 'family'], { env: quietEnv() }).toString()); } catch { return false; } };
  if (process.platform !== 'linux' || has()) return;
  if (process.env.GITHUB_ACTIONS) {
    say('Getting the Arabic letters (fonts-noto-core)');
    for (const args of [['update', '-qq'], ['install', '-y', '-qq', '--no-install-recommends', 'fonts-noto-core']]) try { execFileSync('sudo', ['apt-get', ...args], { stdio: 'ignore', env: quietEnv(), timeout: 240_000 }); } catch { /* Looked at below. */ }
  }
  if (!has()) throw new Error('This guide has Arabic text and the Arabic letters could not be installed. Start the job again later.');
}

/** Reads the notes of the last commit and makes what is missing. `done` keeps what this run already made, for when it has to start over. */
async function makeAll({ root, all, kit, folders, make, done }) {
  const files = tree(root), commits = lastCommits(root, folders), read = (f) => fs.readFileSync(path.join(root, f)), result = { made: [], same: 0, failed: [], warnings: [], alone: [] };
  // FORGE does not show files whose folder or name starts with a dot.
  const inside = [...files.keys()].filter((f) => folders.some((d) => f.startsWith(`${d}/`)) && !f.split('/').some((p) => p.startsWith('.'))).sort(), targets = new Set();
  for (const note of inside.filter((f) => /\.md$/i.test(f))) {
    const target = note.replace(/\.md$/i, '.pdf'); targets.add(target);
    try {
      const guide = readGuide({ note, text: read(note), blob: files.get(note).blob, commit: commits.get(note), files, kit }), old = files.has(target) ? stampOf(read(target)) : undefined;
      if (old === guide.stamp && !all) { result.same++; continue; }
      if (done.get(note)?.stamp !== guide.stamp) {
        if (guide.arabic) arabicLetters();
        const pdf = await make(guide, { read });
        done.set(note, { stamp: guide.stamp, pdf, warnings: guide.warnings }); say(`Made ${target}`);
      }
      const { pdf, warnings } = done.get(note);
      result.made.push({ note, target, pdf, replaced: old === null }); for (const w of warnings) result.warnings.push({ note, ...w });
    } catch (e) { result.failed.push({ note, line: e instanceof NoteError ? e.line : 1, message: e.message }); say(`Failed ${note}`); }
  }
  result.alone = inside.filter((f) => /\.pdf$/i.test(f) && !targets.has(f) && stampOf(read(f)));
  return result;
}

/** Commits the PDFs and nothing else. They are stored as they are, whatever the vault says about PDFs in .gitignore or .gitattributes. Gives false when nothing is new. */
function commit(root, made) {
  if (!made.length) return false;
  const lines = made.map((m) => { fs.writeFileSync(path.join(root, m.target), m.pdf); return `100644 ${git(root, ['hash-object', '-w', '--no-filters', '--stdin'], { input: m.pdf }).toString().trim()}\t${m.target}\0`; });
  git(root, ['update-index', '--add', '-z', '--index-info'], { input: lines.join('') });
  const next = git(root, ['write-tree']).toString().trim(); if (next === git(root, ['rev-parse', 'HEAD^{tree}']).toString().trim()) return false;
  // Later than the last commit, also when the clock of the computer that wrote the note runs ahead.
  const date = `${Math.max(Math.floor(Date.now() / 1000), +git(root, ['log', '-1', '--format=%ct', 'HEAD']).toString() + 1)} +0000`;
  const env = { GIT_AUTHOR_NAME: BOT.name, GIT_AUTHOR_EMAIL: BOT.email, GIT_AUTHOR_DATE: date, GIT_COMMITTER_NAME: BOT.name, GIT_COMMITTER_EMAIL: BOT.email, GIT_COMMITTER_DATE: date };
  const id = git(root, ['commit-tree', next, '-p', 'HEAD', '-F', '-'], { env, input: made.length === 1 ? 'Make the PDF of 1 program guide\n' : `Make the PDFs of ${made.length} program guides\n` }).toString().trim();
  git(root, ['update-ref', 'HEAD', id]); return true;
}

/** The table on the page of the run. */
function summary(r, saved) {
  const file = process.env.GITHUB_STEP_SUMMARY, count = `${r.made.length} made, ${r.same} already up to date, ${r.failed.length} failed`;
  const cell = (s) => String(s).replace(/[\r\n]+/g, ' ').replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`).replace(/[\\`*_[\]|~@]/g, '\\$&');
  say(count); if (!file) return;
  const rows = [...r.failed.map((f) => [f.note, `**Failed**, line ${f.line}: ${cell(f.message)}`]),
    ...r.made.map((m) => [m.note, `${saved ? 'PDF made' : 'PDF made but not saved'}, ${pagesOf(m.pdf)} pages, ${Math.max(1, Math.round(m.pdf.length / 1024))} KB${m.replaced ? '. It replaced a PDF that this job had not made. The old one is in the history of the vault' : ''}`]),
    ...r.warnings.map((w) => [w.note, `Look at line ${w.line}: ${cell(w.message)}`]), ...r.alone.map((f) => [f, 'This PDF has no note any more. Delete it when no program uses it'])];
  fs.appendFileSync(file, `### Program guides\n\n${count}.\n\n${rows.length ? `| Note | |\n| --- | --- |\n${rows.map(([n, t]) => `| ${cell(n)} | ${t} |`).join('\n')}\n` : ''}`);
}

/** The whole job. Gives the exit code: 1 when a note failed or the PDFs could not be saved. */
export async function job({ root, all = false, kit = readKit(path.join(root, '.forge')), make = makePdf, wait = sleep }) {
  const folders = readFolders(root), branch = git(root, ['symbolic-ref', '--short', 'HEAD']).toString().trim(), here = `refs/remotes/origin/${branch}`, done = new Map();
  for (let turn = 1; ; turn++) {
    const r = await makeAll({ root, all, kit, folders, make, done });
    const finish = (saved) => { for (const w of r.warnings) tell('warning', w.note, w.line, w.message); for (const f of r.failed) tell('error', f.note, f.line, f.message); summary(r, saved); return r.failed.length || !saved ? 1 : 0; };
    if (!commit(root, r.made)) return finish(true);
    let why;
    try { git(root, ['push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`]); return finish(true); } catch (e) { why = String(e.stderr ?? e.message).trim(); }
    const refused = /\b403\b|permission.*denied|not permitted/i.test(why);
    if (turn === TURNS || refused || /protected branch|GH0\d\d|rule violations/i.test(why)) {
      for (const l of why.split('\n')) say(l);
      tell('error', '', 1, refused ? 'GitHub did not let this job save the PDFs. In the vault on GitHub: Settings, Actions, General, Workflow permissions, choose Read and write.' : 'The PDFs could not be saved in the vault. The log of this run says why.');
      return finish(false);
    }
    // Somebody saved in the meantime. Start again from what is there now: a note that changed gets a new PDF, the others keep the one just made.
    say('The vault changed while the PDFs were made. Starting again from the newest notes.');
    await wait(Math.round(turn * 1500 + Math.random() * 1500));
    git(root, ['fetch', '--quiet', 'origin', `+refs/heads/${branch}:${here}`]); git(root, ['reset', '--quiet', '--hard', here]);
    if (readKit(path.join(root, '.forge')).mark !== kit.mark) { say('The kit itself changed. The run that started with that change makes the PDFs.'); return 0; }
  }
}

async function main(args) {
  const root = git(process.cwd(), ['rev-parse', '--show-toplevel']).toString().trim(), only = args.indexOf('--only');
  if (only < 0) return job({ root, all: args.includes('--all') || process.env.MAKE_ALL === 'true' });
  const note = (args[only + 1] ?? '').replace(/\\/g, '/').replace(/^\.\//, ''), target = note.replace(/\.md$/i, '.pdf'), read = (f) => fs.readFileSync(path.join(root, f));
  if (note === target) throw new Error('Say which note, for example: --only "07 Workout/Clients/Name.md"');
  const text = read(note), guide = readGuide({ note, text, blob: git(root, ['hash-object', '--no-filters', '--stdin'], { input: text }).toString().trim(), files: tree(root), kit: readKit() });
  const pdf = await makePdf(guide, { read }); fs.writeFileSync(path.join(root, target), pdf);
  for (const w of guide.warnings) tell('warning', note, w.line, w.message);
  say(`Made ${target}, ${pagesOf(pdf)} pages`); return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { tell('error', '', 1, `${e instanceof NoteError ? `Line ${e.line}: ` : ''}${e.message}`); process.exitCode = 1; });
}
