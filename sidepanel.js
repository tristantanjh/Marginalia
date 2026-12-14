const PREFIX = 'note:';
const SETTINGS_KEY = 'settings';
const local = chrome.storage.local;
const session = chrome.storage.session;

const $ = (id) => document.getElementById(id);

let windowId = null;
let tabId = null;
let editing = null;   // { id, info, chosen } of the paper shown in the editor
let chosen = null;    // a note picked from the list, shown whatever page the tab is on
let lastLink = '';    // tab + paper the current tab was last linked to
let notes = [];
let settings = { visible: true, autoPanel: true, detect: true };

const editorUrl = (id, info, layout, focus) =>
  chrome.runtime.getURL('editor.html') + '?' +
  new URLSearchParams({ id, layout, info: JSON.stringify(info || {}), ...(focus ? { focus } : {}) });

// ---------- Current tab's paper ----------
// A tab is linked to a paper (session key tab:<tabId>) either by background.js,
// when the tab was opened from a Scholar result, or by this panel, when it finds
// the paper on the page itself (link.detected; see "Finding the paper" below).

async function refreshTab() {
  const [tab] = await chrome.tabs.query({ active: true, windowId });
  tabId = tab?.id ?? null;
  const key = 'tab:' + tabId;
  const link = tabId != null ? (await session.get(key))[key] : null;
  const linked = link && !link.onScholar ? { id: link.paperId, info: link.info, link } : null;
  // Moving to a tab linked to another paper shows that paper instead of the picked note.
  const linkKey = linked ? tabId + ':' + linked.id : '';
  if (linked && linkKey !== lastLink) chosen = null;
  lastLink = linkKey;
  showPaper(chosen || linked);
  if (tab && !link) findPaper(tab);
  else showFinding(null);
}

function showPaper(p) {
  // Reload the editor only when the paper changes (it saves itself as you type),
  // or when its Scholar cluster becomes known, so its title links there.
  const changed = p?.id !== editing?.id || (!!p && (p.info?.cluster || '') !== (editing?.info?.cluster || ''));
  editing = p;
  $('paper').hidden = !p;
  $('split').hidden = !p;
  $('hint').hidden = !!p;
  const detected = !p?.chosen && p?.link?.detected;
  $('p-label').textContent = p?.chosen ? 'Note' : detected ? 'Note for the paper on this page' : 'Note for the paper in this tab';
  $('p-unlink').textContent = p?.chosen ? 'Close' : 'Not this paper';
  $('p-unlink').title = p?.chosen ? 'Close this note' : "Stop showing this paper's note in this tab";
  if (changed) $('p-editor').src = p ? editorUrl(p.id, p.info, 'panel', p.focus || 'none') : 'about:blank';
  renderMatch(detected ? p.link : null);
  renderList();
}

$('p-unlink').addEventListener('click', async () => {
  if (editing?.chosen) { chosen = null; return refreshTab(); }
  if (tabId == null) return;
  // Don't find a paper on this page again until the tab moves on.
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab?.url) await session.set({ ['nodetect:' + tabId]: tab.url });
  await session.remove('tab:' + tabId);
});

// ---------- Finding the paper on other pages ----------
// On a page not opened from Scholar, read which paper it shows (finder.js),
// search Scholar for it, and link the tab to its note: the note of that Scholar
// result (so it shows beside the result on Scholar), an existing note on the
// same paper, or else a new one keyed by DOI/title ("web-…") that Scholar
// pages still find by its title.

const attempts = new Map(); // tabId + ' ' + url -> { busy, view }: pages already looked at

async function findPaper(tab) {
  if (settings.detect === false) return showFinding(null);
  if (!(await Finder.hasAccess())) return showFinding({ state: 'noaccess' });
  if (!Finder.isWebPage(tab.url)) return showFinding(null);
  const nd = 'nodetect:' + tab.id;
  if ((await session.get(nd))[nd] === tab.url) return showFinding({ state: 'dismissed' });
  // Wait for the page to load (the panel looks again when it has).
  if (tab.status !== 'complete') return showFinding({ state: 'reading' }, tab.id);

  const k = tab.id + ' ' + tab.url;
  const prev = attempts.get(k);
  if (prev) return showFinding(prev.view, tab.id);
  const at = { busy: true, view: { state: 'reading' } };
  attempts.set(k, at);
  if (attempts.size > 300) attempts.delete(attempts.keys().next().value);
  showFinding(at.view, tab.id);
  try {
    const p = await Finder.paperOnTab(tab);
    if (!p) {
      at.view = { state: 'nothing' };
    } else {
      at.view = { state: 'searching', title: p.title };
      showFinding(at.view, tab.id);
      await linkPaper(tab, p);
      // Coming back to this address later looks again (cheap: the search is cached).
      attempts.delete(k);
      at.view = null;
    }
  } catch (err) {
    console.warn('[Marginalia] finding the paper failed', err);
    at.view = { state: 'nothing' };
  } finally {
    at.busy = false;
  }
  showFinding(at.view, tab.id);
}

// What the hint box says while no note is shown.
function showFinding(view, forTab = tabId) {
  if (forTab !== tabId) return;
  const s = view?.state;
  $('h-find').textContent =
    s === 'reading' ? 'Looking for a paper on this page…'
    : s === 'searching' ? `Searching Google Scholar for “${view.title}”…`
    : s === 'nothing' ? "No paper recognised on this page. If it is one (a PDF, say), type its title:"
    : s === 'dismissed' ? 'Not showing a note for this page. To find a paper by its title:'
    : '';
  $('h-find').hidden = !$('h-find').textContent;
  $('h-access').hidden = s !== 'noaccess';
  $('h-search').hidden = s !== 'nothing' && s !== 'dismissed';
  $('h-default').hidden = s === 'reading' || s === 'searching';
}

// Where Scholar is for this user: the domain of their most recent note.
function scholarOrigin() {
  for (const n of notes) {
    try {
      const o = new URL(n.scholarUrl).origin;
      if (Finder.isScholarUrl(o + '/')) return o;
    } catch {}
  }
  return 'https://scholar.google.com';
}

// "Smith, John A." / "John A. Smith" -> "JA Smith", as Scholar writes authors
// (so Scholar pages can match the note by title and first author).
function scholarName(name) {
  const n = (name || '').replace(/\s+/g, ' ').trim();
  let last, given;
  if (n.includes(',')) [last, given] = n.split(',').map((s) => s.trim());
  else { const parts = n.split(' '); last = parts.pop(); given = parts.join(' '); }
  const initials = (given || '').split(/[\s.\-]+/).filter(Boolean).map((w) => w[0].toUpperCase()).join('');
  return [initials, last].filter(Boolean).join(' ');
}
const scholarAuthors = (list) =>
  list.slice(0, 4).map(scholarName).join(', ') + (list.length > 4 ? '…' : '');

// A note this paper already has: by Scholar id, cluster, DOI, then exact title.
function existingNote(ids, cluster, p, found) {
  const byId = notes.find((n) => ids.includes(n.id));
  if (byId) return byId;
  if (cluster) {
    const c = notes.find((n) => noteCluster(n) === cluster);
    if (c) return c;
  }
  if (p.doi) {
    const d = notes.find((n) => n.doi && n.doi.toLowerCase() === p.doi.toLowerCase());
    if (d) return d;
  }
  const titles = [found?.title, p.title].map(normTitle).filter((t) => t.length >= 20);
  const hits = notes.filter((n) => titles.includes(normTitle(n.title)));
  return hits.length === 1 ? hits[0] : null;
}

async function patchNote(id, patch) {
  const key = PREFIX + id;
  const cur = (await local.get(key))[key];
  if (cur) await local.set({ [key]: { ...cur, ...patch, updated: Date.now() } });
}

// Search Scholar for paper p ({ title, authors[], doi, arxiv, pdfUrl }) and link
// the tab to its note. force: search again even if a recent search is cached.
// Returns false if the tab moved on meanwhile.
async function linkPaper(tab, p, { force = false } = {}) {
  const origin = scholarOrigin();
  const r = await Finder.lookup(p, origin, { force });
  const found = r.status === 'found' ? r.result : null;
  const prov = Finder.provisionalId(p);
  const extra = { ...(p.doi ? { doi: p.doi } : {}), ...(p.arxiv ? { arxiv: p.arxiv } : {}) };
  const ex = existingNote([found?.id, found?.did, prov].filter(Boolean), found?.cluster, p, found);

  let id, info;
  if (ex) {
    const { _bodyText, text, textHtml, body, bodyWords, collapsed, created, updated, ...meta } = ex;
    id = ex.id;
    info = meta;
    // A note made before Scholar was found: now it can link to the Scholar result.
    if (found?.cluster && !noteCluster(ex)) {
      info = { ...meta, cluster: found.cluster, scholarUrl: found.scholarUrl };
      await patchNote(id, { cluster: found.cluster, scholarUrl: found.scholarUrl, ...extra });
    }
  } else if (found) {
    id = found.id;
    info = {
      title: found.title, authors: found.authors, url: found.url || tab.url,
      cluster: found.cluster, scholarUrl: found.scholarUrl, ...extra,
    };
  } else {
    id = prov;
    info = {
      title: p.title, authors: scholarAuthors(p.authors || []), url: tab.url,
      scholarUrl: `${origin}/scholar?q=${encodeURIComponent('"' + p.title + '"')}`, ...extra,
    };
  }

  const now = await chrome.tabs.get(tab.id).catch(() => null);
  if (!now || now.url !== tab.url) return false;
  await session.set({
    ['tab:' + tab.id]: {
      paperId: id, info, url: tab.url, pdfUrl: p.pdfUrl || '', onScholar: false,
      detected: true, match: found ? 'found' : r.status,
      query: { title: p.title, authors: p.authors || [], doi: p.doi || '', arxiv: p.arxiv || '', pdfUrl: p.pdfUrl || '' },
      ts: Date.now(),
    },
  });
  return true;
}

// The line above the editor saying how the paper was matched on Scholar.
function renderMatch(link) {
  const el = $('p-status');
  el.replaceChildren();
  el.className = '';
  el.hidden = !link;
  if (!link) return;
  const add = (tag, label, props = {}) => {
    const x = Object.assign(document.createElement(tag), { textContent: label }, props);
    el.append(x);
    return x;
  };
  if (link.match === 'found' || link.info?.cluster) {
    el.append('✓ Found on Google Scholar. Click the title to open it there (to save it to My library).');
    return;
  }
  el.className = 'warn';
  const searchUrl = link.info?.scholarUrl || scholarOrigin() + '/scholar';
  if (link.match === 'blocked') {
    el.append("⚠ Google Scholar wants to check you're not a robot. ");
    add('a', 'Open Scholar', { href: searchUrl, target: '_blank' });
    el.append(', answer it, then');
  } else if (link.match === 'error') {
    el.append("⚠ Couldn't reach Google Scholar.");
  } else {
    el.append('⚠ Not found on Google Scholar automatically. The title opens a Scholar search instead.');
  }
  add('button', 'Try again', { type: 'button', className: 'ps-btn' }).addEventListener('click', retryMatch);
}

async function retryMatch() {
  const [tab] = await chrome.tabs.query({ active: true, windowId });
  const key = 'tab:' + tab?.id;
  const link = tab && (await session.get(key))[key];
  if (!link?.query?.title) return;
  $('p-status').className = '';
  $('p-status').textContent = 'Searching Google Scholar…';
  await linkPaper(tab, link.query, { force: true });
  refreshTab();
}

$('h-search').addEventListener('submit', async (e) => {
  e.preventDefault();
  const title = $('h-title').value.replace(/\s+/g, ' ').trim();
  const [tab] = await chrome.tabs.query({ active: true, windowId });
  if (!title || !tab) return;
  showFinding({ state: 'searching', title }, tab.id);
  await session.remove('nodetect:' + tab.id);
  if (await linkPaper(tab, { title, authors: [], doi: '', arxiv: '', pdfUrl: '' }, { force: true })) {
    $('h-title').value = '';
  } else {
    refreshTab();
  }
});

$('h-allow').addEventListener('click', async () => {
  if (!(await Finder.requestAccess())) return;
  settings.detect = true;
  saveSettings();
});

chrome.permissions.onAdded.addListener(() => { updateDetectBox(); refreshTab(); });
chrome.permissions.onRemoved.addListener(() => { updateDetectBox(); refreshTab(); });

async function updateDetectBox() {
  $('detect').checked = settings.detect !== false && (await Finder.hasAccess());
}

// Open a note from the tree in the panel's editor, whatever page the tab is on.
function chooseNote(n) {
  const { _bodyText, text, textHtml, body, bodyWords, collapsed, created, updated, ...info } = n;
  chosen = { id: n.id, info, chosen: true };
  showPaper(chosen);
}

// A saved paper without a note yet: open a new note for it, on its summary.
// Its id is the paper's Scholar id, so the note also shows beside it on Scholar.
function chooseItem(it) {
  const origin = scholarOrigin();
  const info = {
    title: it.title, authors: it.authors, cluster: it.cluster || '',
    scholarUrl: it.cluster ? `${origin}/scholar?cluster=${it.cluster}`
      : `${origin}/scholar?q=${encodeURIComponent('"' + it.title + '"')}`,
  };
  chosen = { id: it.did, info, chosen: true, focus: 'summary' };
  showPaper(chosen);
}

// Drag the divider to share the panel's height between the tree and the editor.
const PANE_KEY = 'marginalia.editorHeight';
if (localStorage.getItem(PANE_KEY)) $('paper').style.height = localStorage.getItem(PANE_KEY);
$('split').addEventListener('pointerdown', (e) => {
  const paper = $('paper');
  const frame = $('p-editor');
  const startY = e.clientY;
  const startH = paper.offsetHeight;
  $('split').setPointerCapture(e.pointerId);
  frame.style.pointerEvents = 'none';
  const move = (ev) => {
    const h = Math.min(window.innerHeight - 150, Math.max(120, startH - (ev.clientY - startY)));
    paper.style.height = h + 'px';
  };
  const up = () => {
    frame.style.pointerEvents = '';
    localStorage.setItem(PANE_KEY, paper.style.height);
    $('split').removeEventListener('pointermove', move);
    $('split').removeEventListener('pointerup', up);
  };
  $('split').addEventListener('pointermove', move);
  $('split').addEventListener('pointerup', up);
});

$('more-btn').addEventListener('click', () => {
  const open = $('more').hidden;
  $('more').hidden = !open;
  $('more-btn').setAttribute('aria-expanded', open);
});

// ---------- Papers ----------

const plain = (html) => new DOMParser().parseFromString(html || '', 'text/html').body.textContent || '';
const hasContent = (n) => !!(n && (n.text?.trim() || n.body));

async function loadNotes() {
  const all = await local.get(null);
  notes = Object.entries(all)
    .filter(([k, v]) => k.startsWith(PREFIX) && hasContent(v))
    .map(([, v]) => ({ ...v, _bodyText: plain(v.body) }))
    .sort((a, b) => (b.updated || 0) - (a.updated || 0));
  library = { labels: {}, items: {}, ...(all[LIB_KEY] || {}) };
  trees = {};
  for (const [k, v] of Object.entries(all)) if (k.startsWith(F.KEY)) trees[k.slice(F.KEY.length)] = F.normalize(v);
  openKeys = new Set(all[OPEN_KEY] || []);
  stars = all[STAR_KEY] || {};
  sort = { by: 'custom', dir: 'asc', notesOnly: false, ...(all[SORT_KEY] || {}) };
  updateSortBar();
  settings = { visible: true, autoPanel: true, detect: true, ...(all[SETTINGS_KEY] || {}) };
  $('visible').checked = settings.visible !== false;
  $('autoPanel').checked = settings.autoPanel !== false;
  updateDetectBox();
  renderList();
}

// ---------- The tree: Google Scholar labels, and your folders inside them ----------
// content.js records, from Scholar's pages, which papers are saved and under
// which labels (local key `library`). Each label shows all its papers; folders
// (folders.js) sort them further. Other groups (no label, not saved) are plain lists.

const F = MarginaliaFolders;
const LIB_KEY = 'library';
const OPEN_KEY = 'treeOpen';  // which labels and folders are expanded
let library = { labels: {}, items: {} };
let trees = {};               // labelId -> folder tree
let openKeys = new Set();

// Starred papers: local key `favorites` { paperKey: starredAt }, shown in a ★ Starred group on top.
// `favoritesOff` { paperKey: unstarredAt } remembers removals so sync.js can merge across computers.
const STAR_KEY = 'favorites';
const STAR_OFF_KEY = 'favoritesOff';
let stars = {};
const starKey = (p) => p.did || p.note?.id || '';
const isStarred = (p) => !!stars[starKey(p)];
async function toggleStar(p) {
  const k = starKey(p);
  if (!k) return;
  const next = { ...stars };
  const off = (await local.get(STAR_OFF_KEY))[STAR_OFF_KEY] || {};
  if (next[k]) { delete next[k]; off[k] = Date.now(); }
  else {
    next[k] = Date.now();
    delete off[k];
    if (!Object.keys(stars).length) { openKeys.add('G:starred'); local.set({ [OPEN_KEY]: [...openKeys] }); }
  }
  stars = next;
  local.set({ [STAR_KEY]: stars, [STAR_OFF_KEY]: off });
  renderList();
}

const normTitle = (t) => (t || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '');
const noteCluster = (n) => n.cluster || (n.scholarUrl || '').match(/[?&]cluster=(\d+)/)?.[1] || '';
const treeOf = (label) => trees[label] || F.empty();

// Find a note's paper in the library: by Scholar id, then cluster id, then exact title.
function libraryLookup() {
  const byId = new Map(), byCluster = new Map(), byTitle = new Map();
  const put = (m, k, it) => { if (k && (!m.has(k) || (it.saved && !m.get(k).saved))) m.set(k, it); };
  for (const it of Object.values(library.items || {})) {
    put(byId, it.did, it);
    put(byId, it.lid, it);
    put(byCluster, it.cluster, it);
    const t = normTitle(it.title);
    if (t.length >= 20) put(byTitle, t, it);
  }
  return (n) => byId.get(n.id) || byCluster.get(noteCluster(n)) ||
    (normTitle(n.title).length >= 20 && byTitle.get(normTitle(n.title))) || null;
}

// Groups to show: { key, name, label?, order, papers: [{ did, it, note }] }.
function buildGroups() {
  const find = libraryLookup();
  const names = library.labels || {};
  const noteOf = new Map();  // did -> note
  const groups = new Map();
  const group = (key, name, order, label) => {
    if (!groups.has(key)) groups.set(key, { key, name, order, label, papers: [] });
    return groups.get(key);
  };
  for (const n of notes) {
    const it = find(n);
    if (it?.saved) { if (!noteOf.has(it.did)) noteOf.set(it.did, n); }
    else if (it || library.fullSyncAt) group('unsaved', 'Not in My library', 3).papers.push({ note: n });
    else group('unknown', 'Not checked yet', 4).papers.push({ note: n });
  }
  for (const it of Object.values(library.items || {})) {
    if (!it.saved) continue;
    const p = { did: it.did, it, note: noteOf.get(it.did) || null };
    const labels = (it.labels || []).filter((l) => l === '6' || names[l]);
    if (!labels.length) group('nolabel', 'In My library · no label', 2).papers.push(p);
    for (const l of labels) {
      if (l === '6') group('L6', names['6'] || 'Reading list', 1, '6').papers.push(p);
      else group('L' + l, names[l], 0, l).papers.push(p);
    }
  }
  // ★ Starred: every starred paper once, whichever label or folder it sits in.
  const starred = new Map();
  for (const g of groups.values()) for (const p of g.papers) if (isStarred(p) && !starred.has(starKey(p))) starred.set(starKey(p), p);
  if (starred.size) group('starred', 'Starred', -1).papers.push(...starred.values());
  for (const g of groups.values()) g.papers = sortedPapers(g.papers);
  return [...groups.values()].sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
}

const titleOf = (p) => p.note?.title || p.it?.title || 'Untitled';

// ---------- Sorting and filtering the tree ----------
// "Your order" keeps folders and papers where you dragged them (loose papers by
// title). Any other order sorts the papers inside each label and folder; folders
// stay on top in your order.

const SORT_KEY = 'treeSort';
const SORTS = {
  custom: { dir: 'asc' },
  added: { dir: 'desc', names: ['Newest first', 'Oldest first'] },
  year: { dir: 'desc', names: ['Newest first', 'Oldest first'] },
  edited: { dir: 'desc', names: ['Recent first', 'Oldest first'] },
  created: { dir: 'desc', names: ['Recent first', 'Oldest first'] },
  title: { dir: 'asc', names: ['A–Z', 'Z–A'] },
  author: { dir: 'asc', names: ['A–Z', 'Z–A'] },
};
let sort = { by: 'custom', dir: 'asc', notesOnly: false };

const authorsOf = (p) => p.note?.authors || p.it?.authors || '';
// Scholar's line: "E Irani, KB Hirschman… - Home health care …, 2018 - Taylor & Francis".
function yearOf(p) {
  const parts = authorsOf(p).split(/\s[-–]\s/);
  const ys = (parts.length > 1 ? parts.slice(1).join(' ') : parts[0]).match(/\b(1[5-9]\d\d|20\d\d)\b/g);
  return ys ? +ys[ys.length - 1] : null;
}
const firstAuthorOf = (p) => {
  const a = authorsOf(p).split(/\s[-–]\s/)[0].split(',')[0].replace(/…|\.\.\./g, '').trim();
  return a ? (a.split(/\s+/).pop() + ' ' + a).toLowerCase() : null; // by surname
};
// How recently the paper was added to My library (bigger = newer), from content.js:
// `savedAt` for papers saved since the last full read, else `rank` in that read.
function addedScore(p) {
  const it = p.it;
  if (!it?.saved) return null;
  if (it.savedAt) return 1e13 + it.savedAt;
  return it.rank != null ? 1e12 - it.rank : null;
}

function sortKey(p) {
  switch (sort.by) {
    case 'added': return addedScore(p);
    case 'year': return yearOf(p);
    case 'edited': return p.note?.updated || null;
    case 'created': return p.note?.created || null;
    case 'author': return firstAuthorOf(p);
    default: return titleOf(p).toLowerCase();
  }
}

// Papers with no value (no year found, no note…) always go last.
function comparePapers(a, b) {
  const ka = sortKey(a), kb = sortKey(b);
  if (ka == null || kb == null) {
    if (ka != null) return -1;
    if (kb != null) return 1;
  } else {
    const c = typeof ka === 'string' ? ka.localeCompare(kb) : ka - kb;
    if (c) return sort.dir === 'desc' ? -c : c;
  }
  return titleOf(a).localeCompare(titleOf(b));
}
const sortedPapers = (ps) => [...ps].sort(sort.by === 'custom'
  ? (a, b) => titleOf(a).localeCompare(titleOf(b)) : comparePapers);

const fmtDay = (ts) => new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
// A short note on the row about the value it is sorted by.
function sortMeta(p) {
  switch (sort.by) {
    case 'year': return yearOf(p) ? String(yearOf(p)) : '';
    case 'added': return p.it?.savedAt ? 'Added ' + fmtDay(p.it.savedAt) : '';
    case 'edited': return p.note?.updated ? 'Edited ' + fmtDay(p.note.updated) : '';
    case 'created': return p.note?.created ? 'Created ' + fmtDay(p.note.created) : '';
    default: return '';
  }
}

function updateSortBar() {
  $('sort').value = SORTS[sort.by] ? sort.by : 'custom';
  const s = SORTS[sort.by] || SORTS.custom;
  const btn = $('sort-dir');
  btn.hidden = !s.names;
  if (s.names) {
    btn.textContent = (sort.dir === 'desc' ? '↓ ' : '↑ ') + s.names[sort.dir === s.dir ? 0 : 1];
    btn.title = 'Reverse the order';
  }
  $('notes-only').checked = !!sort.notesOnly;
}

function setSort(patch) {
  sort = { ...sort, ...patch };
  local.set({ [SORT_KEY]: sort });
  updateSortBar();
  renderList();
}

$('sort').addEventListener('change', (e) => {
  const by = SORTS[e.target.value] ? e.target.value : 'custom';
  setSort({ by, dir: SORTS[by].dir });
});
$('sort-dir').addEventListener('click', () => setSort({ dir: sort.dir === 'asc' ? 'desc' : 'asc' }));
$('notes-only').addEventListener('change', (e) => setSort({ notesOnly: e.target.checked }));
const isCurrent = (p) => !!editing && (p.note ? p.note.id === editing.id : p.did === editing.id);
const matches = (p, q) => [titleOf(p), p.note?.authors || p.it?.authors, p.note?.text, p.note?._bodyText]
  .some((s) => s?.toLowerCase().includes(q));

let renaming = null;     // { label, fid } while a folder name is being edited
let renderPending = false;

function renderList() {
  if (renaming) { renderPending = true; return; }
  const q = $('search').value.trim().toLowerCase();
  const list = $('list');
  const scroll = $('tree-wrap').scrollTop;
  list.replaceChildren();
  let total = 0, shown = 0, anyFolders = false, anyLabels = false;

  for (const g of buildGroups()) {
    if (g.key !== 'starred') total += g.papers.length;
    const filtering = !!q || !!sort.notesOnly;
    const vis = g.papers.filter((p) => (!sort.notesOnly || p.note) && (!q || matches(p, q)));
    if (filtering && !vis.length) continue;
    shown += vis.length;
    const key = 'G:' + g.key;
    const open = !!q || openKeys.has(key);
    const head = rowEl({
      kind: g.label ? 'label' : 'group', depth: 0, open, icon: g.key === 'starred' ? '⭐' : g.label === '6' ? '📚' : g.label ? '🏷' : '•',
      name: g.name, count: vis.length, cls: (g.label ? 'label' : 'label plain') + (vis.some(isCurrent) ? ' has-current' : ''),
      data: { label: g.label || '', toggle: key },
      action: g.label ? { text: '＋📁', title: 'New folder', fn: () => newFolder(g.label, '') } : null,
    });
    list.append(head);
    if (!open) continue;

    if (!g.label) {
      if (g.key === 'unknown') list.append(rowEl({ kind: 'hint', depth: 1, cls: 'hint',
        name: 'Open ☆ My library on Google Scholar once so Marginalia can read which papers you saved and their labels.' }));
      for (const p of vis) list.append(paperEl(p, { depth: 1 }));
      continue;
    }
    anyLabels = true;
    const tree = treeOf(g.label);
    if (Object.keys(tree.names).length) anyFolders = true;
    const inLabel = new Map(g.papers.map((p) => [p.did, p]));
    const visible = filtering ? new Set(vis.map((p) => p.did)) : null;
    renderContainer(list, g.label, tree, '', 1, inLabel, visible, !!q);
  }

  const raw = $('search').value.replace(/\s+/g, ' ').trim();
  if (raw) renderWeb(list, raw);

  $('sort-tip').hidden = sort.by !== 'added' ||
    Object.values(library.items || {}).some((it) => it.saved && (it.rank != null || it.savedAt));
  $('tree-wrap').scrollTop = scroll;
  $('empty').hidden = total > 0;
  $('tree-tip').hidden = !anyLabels || anyFolders;
  $('count').textContent = notes.length ? `${notes.length} note${notes.length === 1 ? '' : 's'}` : '';
}

// Papers (distinct, shown) inside folder fid, at any depth.
function papersIn(tree, fid, inLabel, visible, out = new Set(), seen = new Set()) {
  if (seen.has(fid)) return out;
  seen.add(fid);
  for (const e of tree.kids[fid] || []) {
    const id = e.slice(2);
    if (e.startsWith('f:')) papersIn(tree, id, inLabel, visible, out, seen);
    else if (inLabel.has(id) && (!visible || visible.has(id))) out.add(id);
  }
  return out;
}

function renderContainer(list, label, tree, cid, depth, inLabel, visible, searching) {
  // What this level holds, in your order: { fid } or { p, container }.
  const items = [];
  for (const e of tree.kids[cid] || []) {
    const id = e.slice(2);
    if (e.startsWith('f:')) { items.push({ fid: id }); continue; }
    const p = inLabel.get(id);
    if (p && (!visible || visible.has(id))) items.push({ p, container: cid });
  }
  if (cid === '') {
    // Loose: papers of the label in no folder (and not placed at the top level either).
    const placed = new Set();
    for (const l of Object.values(tree.kids)) for (const e of l) if (e.startsWith('p:')) placed.add(e.slice(2));
    for (const p of inLabel.values()) {
      if (!placed.has(p.did) && (!visible || visible.has(p.did))) items.push({ p, container: null });
    }
  }
  const ordered = sort.by === 'custom' ? items
    : [...items.filter((x) => x.fid), ...items.filter((x) => x.p).sort((a, b) => comparePapers(a.p, b.p))];

  for (const x of ordered) {
    if (x.p) { list.append(paperEl(x.p, { depth, label, container: x.container, tree })); continue; }
    const id = x.fid;
    const count = papersIn(tree, id, inLabel, visible).size;
    if (visible && !count) continue;
    const key = 'F:' + label + ':' + id;
    const open = searching || openKeys.has(key);
    list.append(rowEl({
      kind: 'folder', depth, open, icon: open ? '📂' : '📁', name: tree.names[id] || 'Folder', count, cls: 'folder',
      data: { label, fid: id, entry: 'f:' + id, container: cid, toggle: key }, draggable: true,
      action: { text: '⋯', title: 'Folder options', fn: (ev) => folderMenu(label, id, ev) },
    }));
    if (open) renderContainer(list, label, tree, id, depth + 1, inLabel, visible, searching);
  }
}

function rowEl({ kind, depth, open, icon, name, count, cls, data = {}, draggable, action }) {
  const li = document.createElement('li');
  li.className = 'row ' + (cls || '');
  li.style.setProperty('--depth', depth);
  li.dataset.kind = kind;
  for (const [k, v] of Object.entries(data)) if (v != null) li.dataset[k] = v;
  if (kind === 'hint') { li.textContent = name; return li; }
  li.setAttribute('role', 'treeitem');
  if (open != null) li.setAttribute('aria-expanded', open);
  if (draggable) li.draggable = true;
  const tw = Object.assign(document.createElement('span'), { className: 'tw', textContent: open == null ? '' : open ? '▾' : '▸' });
  const ic = Object.assign(document.createElement('span'), { className: 'ic', textContent: icon || '' });
  const nm = Object.assign(document.createElement('span'), { className: 'nm', textContent: name, title: name });
  li.append(tw, ic, nm);
  if (count != null) li.append(Object.assign(document.createElement('span'), { className: 'ct', textContent: count }));
  if (action) {
    const b = Object.assign(document.createElement('button'), { type: 'button', className: 'act', textContent: action.text, title: action.title });
    b.addEventListener('click', (ev) => { ev.stopPropagation(); action.fn(ev); });
    li.append(b);
  }
  return li;
}

function paperEl(p, { depth, label, container, tree }) {
  const li = document.createElement('li');
  li.className = 'row paper' + (p.note ? '' : ' nonote') + (isCurrent(p) ? ' current' : '');
  li.style.setProperty('--depth', depth);
  li.dataset.kind = 'paper';
  li.setAttribute('role', 'treeitem');
  if (label) {
    li.dataset.label = label;
    li.dataset.did = p.did;
    li.dataset.container = container ?? 'none';
    li.dataset.entry = 'p:' + p.did;
    li.draggable = true;
  }
  const tw = Object.assign(document.createElement('span'), { className: 'tw' });
  const ic = Object.assign(document.createElement('span'), { className: 'ic', textContent: '📄' });
  const txt = Object.assign(document.createElement('span'), { className: 'txt' });
  const title = titleOf(p);
  txt.append(Object.assign(document.createElement('span'), { className: 'nm', textContent: title }));
  const summary = p.note?.text?.trim().split('\n')[0] || '';
  const sub = Object.assign(document.createElement('span'), { className: 'sub' });
  const meta = sortMeta(p);
  if (meta) sub.append(Object.assign(document.createElement('span'), { className: 'meta', textContent: meta + ' · ' }));
  sub.append(summary || p.note?.authors || p.it?.authors || '');
  txt.append(sub);
  li.append(tw, ic, txt);
  li.title = title + (p.note ? '\nClick to open its note' : '\nNo note yet: click to write one');

  if (label && tree) {
    const places = F.placesOf(tree, p.did);
    if (places.length > 1) {
      const others = places.filter((c) => c !== container)
        .map((c) => (c ? F.chain(tree, c).map((f) => tree.names[f]).join(' › ') : 'top level'));
      li.append(Object.assign(document.createElement('span'), {
        className: 'dup', textContent: '⧉' + places.length, title: 'Also in: ' + others.join('; '),
      }));
    }
  }
  li.append(Object.assign(document.createElement('span'), { className: 'st', textContent: p.note ? '✎' : '＋' }));
  if (starKey(p)) {
    const on = isStarred(p);
    const star = Object.assign(document.createElement('button'), {
      type: 'button', className: 'star' + (on ? ' on' : ''), textContent: on ? '★' : '☆',
      title: on ? 'Remove from Starred' : 'Star this paper',
    });
    star.addEventListener('click', (ev) => { ev.stopPropagation(); toggleStar(p); });
    li.append(star);
  }
  const more = Object.assign(document.createElement('button'), { type: 'button', className: 'act', textContent: '⋯', title: 'Paper options' });
  more.addEventListener('click', (ev) => { ev.stopPropagation(); paperMenu(p, label, container, ev); });
  li.append(more);
  li.addEventListener('click', () => openPaper(p));
  li._menu = (ev) => paperMenu(p, label, container, ev);
  return li;
}

const openPaper = (p) => (p.open ? p.open() : p.note ? chooseNote(p.note) : chooseItem(p.it));

// Expand / collapse
$('list').addEventListener('click', (e) => {
  const row = e.target.closest('.row[data-toggle]');
  if (!row || e.target.closest('.act')) return;
  if ($('search').value.trim()) return; // everything is open while searching
  const k = row.dataset.toggle;
  if (openKeys.has(k)) openKeys.delete(k); else openKeys.add(k);
  local.set({ [OPEN_KEY]: [...openKeys] });
  renderList();
});

$('search').addEventListener('input', () => renderList());
$('search').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  const q = $('search').value.replace(/\s+/g, ' ').trim();
  if (q) searchWeb(q);
});

// ---------- Searching Google Scholar from the panel ----------
// Below your own papers, the search box offers a Scholar search: pick any result
// to write its note here, whatever page the tab is on. The note is keyed like a
// note written on Scholar, so it shows beside that result there too.

let web = null; // { q, status: 'busy'|'ok'|'blocked'|'error'|'noaccess', results }

async function searchWeb(q) {
  // Ask for access first, while the click/Enter still counts as the user's gesture.
  if (!(await Finder.requestAccess())) { web = { q, status: 'noaccess' }; return renderList(); }
  web = { q, status: 'busy' };
  renderList();
  const r = await Finder.searchNow(q, scholarOrigin());
  if (web?.q !== q) return; // a newer search started meanwhile
  web = { q, ...r };
  renderList();
}

function renderWeb(list, q) {
  const cur = web?.q === q ? web : null;
  list.append(rowEl({ kind: 'group', depth: 0, open: true, icon: '🔍', name: 'Google Scholar', cls: 'label plain web' }));
  const hint = (name) => list.append(rowEl({ kind: 'hint', depth: 1, cls: 'hint', name }));
  if (!cur) {
    const go = rowEl({ kind: 'web', depth: 1, icon: '↵', name: `Search Google Scholar for “${q}”`, cls: 'web-go' });
    go.addEventListener('click', () => searchWeb(q));
    list.append(go);
    return;
  }
  if (cur.status === 'busy') return hint('Searching…');
  if (cur.status === 'noaccess') return hint('Searching Scholar from here needs permission to read web pages. Press Enter to ask again.');
  if (cur.status === 'blocked') {
    const li = rowEl({ kind: 'hint', depth: 1, cls: 'hint', name: "Google Scholar wants to check you're not a robot. " });
    li.append(Object.assign(document.createElement('a'), {
      href: `${scholarOrigin()}/scholar?q=${encodeURIComponent(q)}`, target: '_blank', textContent: 'Open Scholar',
    }), ', answer it, then press Enter again (or wait 15 minutes).');
    return list.append(li);
  }
  if (cur.status !== 'ok') return hint("Couldn't reach Google Scholar. Press Enter to try again.");
  if (!cur.results.length) return hint('No results on Google Scholar.');
  for (const r of cur.results) {
    const note = existingNote([r.id, r.did].filter(Boolean), r.cluster, { title: r.title }, r);
    const p = note ? { note } : { it: { did: r.id, title: r.title, authors: r.authors, cluster: r.cluster } };
    p.open = () => chooseResult(r, note);
    list.append(paperEl(p, { depth: 1 }));
  }
}

function chooseResult(r, note) {
  if (note) return chooseNote(note);
  chosen = {
    id: r.id, chosen: true, focus: 'summary',
    info: { title: r.title, authors: r.authors, url: r.url, cluster: r.cluster, scholarUrl: r.scholarUrl },
  };
  showPaper(chosen);
}

// ---------- Changing folders ----------

async function saveTree(label, tree) {
  tree.updated = Date.now();
  trees[label] = tree;
  renderList();
  await local.set({ [F.KEY + label]: tree });
}

const editTree = (label, fn) => {
  const tree = F.normalize(treeOf(label));
  if (fn(tree) === false) return;
  return saveTree(label, tree);
};

function openKey(label, cid) {
  const k = cid ? 'F:' + label + ':' + cid : 'G:L' + label;
  if (!openKeys.has(k)) { openKeys.add(k); local.set({ [OPEN_KEY]: [...openKeys] }); }
}

async function newFolder(label, parent) {
  let fid;
  openKey(label, '');
  if (parent) openKey(label, parent);
  $('search').value = '';
  await editTree(label, (t) => { fid = F.addFolder(t, parent, 'New folder'); });
  startRename(label, fid);
}

function startRename(label, fid) {
  const row = $('list').querySelector(`.row[data-kind="folder"][data-label="${CSS.escape(label)}"][data-fid="${CSS.escape(fid)}"]`);
  if (!row) return;
  const nm = row.querySelector('.nm');
  const old = treeOf(label).names[fid] || '';
  const input = Object.assign(document.createElement('input'), { className: 'rename', value: old });
  nm.replaceWith(input);
  row.draggable = false;
  renaming = { label, fid };
  input.focus();
  input.select();
  let done = false;
  const finish = (keep) => {
    if (done) return;
    done = true;
    renaming = null;
    const name = input.value.replace(/\s+/g, ' ').trim();
    if (keep && name && name !== old) editTree(label, (t) => { t.names[fid] = name; });
    else renderList();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('click', (e) => e.stopPropagation());
}

// ---------- Menus ----------

function showMenu(ev, items) {
  const m = $('menu');
  m.replaceChildren();
  for (const it of items) {
    if (it === '-') { m.append(document.createElement('hr')); continue; }
    if (it.note) { m.append(Object.assign(document.createElement('div'), { className: 'm-note', textContent: it.note })); continue; }
    const b = Object.assign(document.createElement('button'), { type: 'button', textContent: it.text, className: it.danger ? 'danger' : '' });
    b.addEventListener('click', () => { hideMenu(); it.fn(); });
    m.append(b);
  }
  m.hidden = false;
  const x = Math.min(ev.clientX, window.innerWidth - m.offsetWidth - 4);
  const y = ev.clientY + m.offsetHeight > window.innerHeight ? Math.max(4, ev.clientY - m.offsetHeight) : ev.clientY;
  m.style.left = Math.max(4, x) + 'px';
  m.style.top = y + 'px';
}
const hideMenu = () => { $('menu').hidden = true; };
document.addEventListener('mousedown', (e) => { if (!e.target.closest('#menu')) hideMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideMenu(); });
window.addEventListener('blur', hideMenu);
$('tree-wrap').addEventListener('scroll', hideMenu);

function labelMenu(label, ev) {
  showMenu(ev, [{ text: '📁 New folder', fn: () => newFolder(label, '') }]);
}

function folderMenu(label, fid, ev) {
  showMenu(ev, [
    { text: '📁 New folder inside', fn: () => newFolder(label, fid) },
    { text: '✏️ Rename', fn: () => startRename(label, fid) },
    '-',
    { text: '🗑 Delete folder', danger: true, fn: () => editTree(label, (t) => F.deleteFolder(t, fid)) },
    { note: 'What’s inside moves up a level. Papers and notes are kept.' },
  ]);
}

function paperMenu(p, label, container, ev) {
  const items = [
    { text: p.note ? '✎ Open note' : '＋ Write a note', fn: () => openPaper(p) },
    { text: isStarred(p) ? '☆ Remove star' : '★ Star this paper', fn: () => toggleStar(p) },
    { text: '↗ Open on Google Scholar', fn: () => window.open(scholarLink(p.note || { ...p.it, scholarUrl: scholarOrigin() }), '_blank') },
  ];
  if (label && container != null) {
    const where = container ? '“' + (treeOf(label).names[container] || 'folder') + '”' : 'the top level';
    items.push('-', { text: '⤴ Remove from ' + where, fn: () => editTree(label, (t) => F.removePaper(t, p.did, container)) });
  }
  if (p.note) {
    items.push('-', {
      text: '🗑 Delete note…', danger: true,
      fn: async () => { if (confirm(`Delete the note for "${p.note.title}", including its full notes?`)) await local.remove(PREFIX + p.note.id); },
    });
  }
  showMenu(ev, items);
}

$('list').addEventListener('contextmenu', (e) => {
  const row = e.target.closest('.row');
  if (!row || row.querySelector('.rename')) return;
  const d = row.dataset;
  if (d.kind === 'label' && d.label) { e.preventDefault(); labelMenu(d.label, e); }
  else if (d.kind === 'folder') { e.preventDefault(); folderMenu(d.label, d.fid, e); }
  else if (d.kind === 'paper' && row._menu) { e.preventDefault(); row._menu(e); }
});

// ---------- Drag and drop ----------
// Drag papers and folders within a label. Dropping on a folder puts it inside;
// near a row's top or bottom edge, before or after it. Ctrl keeps a paper where
// it was too (a paper can be in several folders); folders always move.

let drag = null;   // { label, entry, from }
let hover = { el: null, since: 0 };

$('list').addEventListener('dragstart', (e) => {
  const row = e.target.closest?.('.row[draggable="true"]');
  if (!row) return;
  const d = row.dataset;
  drag = { label: d.label, entry: d.entry, from: d.container === 'none' ? null : d.container };
  e.dataTransfer.effectAllowed = 'copyMove';
  e.dataTransfer.setData('text/plain', row.querySelector('.nm')?.textContent || '');
  row.classList.add('dragging');
  hideMenu();
});

$('list').addEventListener('dragend', () => {
  drag = null;
  clearDrop();
  $('list').querySelectorAll('.dragging').forEach((r) => r.classList.remove('dragging'));
});

function clearDrop() {
  $('list').querySelectorAll('.drop-into, .drop-before, .drop-after').forEach((r) => r.classList.remove('drop-into', 'drop-before', 'drop-after'));
}

// Where a drop on `row` at this pointer position would put the dragged item.
function dropTarget(row, e) {
  if (!drag || !row || row.dataset.label !== drag.label) return null;
  const d = row.dataset;
  const tree = treeOf(drag.label);
  const draggedFolder = drag.entry.startsWith('f:') ? drag.entry.slice(2) : null;
  const r = row.getBoundingClientRect();
  const y = (e.clientY - r.top) / r.height;
  const after = (c, entry) => {
    const l = tree.kids[c] || [];
    return l[l.indexOf(entry) + 1] ?? null;
  };
  let t;
  if (d.kind === 'label') t = { to: '', before: null, el: row, cls: 'drop-into' };
  else if (d.kind === 'folder') {
    if (y > 0.25 && y < 0.75) t = { to: d.fid, before: null, el: row, cls: 'drop-into' };
    else t = { to: d.container, before: y <= 0.25 ? d.entry : after(d.container, d.entry), el: row, cls: y <= 0.25 ? 'drop-before' : 'drop-after' };
  } else if (d.kind === 'paper') {
    if (d.container === 'none') {
      const head = $('list').querySelector(`.row[data-kind="label"][data-label="${CSS.escape(d.label)}"]`);
      t = { to: '', before: null, el: head, cls: 'drop-into' };
    } else {
      t = { to: d.container, before: y < 0.5 ? d.entry : after(d.container, d.entry), el: row, cls: y < 0.5 ? 'drop-before' : 'drop-after' };
    }
  }
  if (!t) return null;
  if (draggedFolder && t.to && F.within(tree, t.to, draggedFolder)) return null;
  return t;
}

$('list').addEventListener('dragover', (e) => {
  const row = e.target.closest?.('.row');
  const t = dropTarget(row, e);
  clearDrop();
  if (!t) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = e.ctrlKey && drag.entry.startsWith('p:') ? 'copy' : 'move';
  t.el?.classList.add(t.cls);
  // Hovering on a closed folder opens it.
  if (row !== hover.el) hover = { el: row, since: Date.now() };
  else if (t.cls === 'drop-into' && row.dataset.kind === 'folder' && row.getAttribute('aria-expanded') === 'false' &&
    Date.now() - hover.since > 700) {
    hover.since = Infinity;
    openKey(row.dataset.label, row.dataset.fid);
    renderList();
  }
});

$('list').addEventListener('dragleave', (e) => {
  if (!$('list').contains(e.relatedTarget)) clearDrop();
});

$('list').addEventListener('drop', (e) => {
  const t = dropTarget(e.target.closest?.('.row'), e);
  clearDrop();
  if (!t) return;
  e.preventDefault();
  const { label, entry, from } = drag;
  const copy = e.ctrlKey && entry.startsWith('p:');
  if (t.to) openKey(label, t.to);
  editTree(label, (tree) => F.place(tree, entry, from, t.to, t.before, copy));
});

function saveSettings() {
  settings.visible = $('visible').checked;
  settings.autoPanel = $('autoPanel').checked;
  local.set({ [SETTINGS_KEY]: { ...settings } });
}
$('visible').addEventListener('change', saveSettings);
$('autoPanel').addEventListener('change', saveSettings);
$('detect').addEventListener('change', async () => {
  // Turning it on asks for permission to read pages (once).
  if ($('detect').checked && !(await Finder.requestAccess())) $('detect').checked = false;
  settings.detect = $('detect').checked;
  saveSettings();
  refreshTab();
});

$('export').addEventListener('click', async () => {
  // Sketches are part of each note's body, so the notes are the whole backup.
  const out = notes.map(({ _bodyText, images, ...n }) => n);
  const blob = new Blob([JSON.stringify({ version: 4, notes: out, folders: trees }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `marginalia-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

$('import').addEventListener('click', () => $('file').click());

$('file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    const incoming = Array.isArray(data) ? data : data.notes;
    if (!Array.isArray(incoming)) throw new Error('No notes found in file');
    const existing = await local.get(null);
    const updates = {};
    let count = 0;
    for (const n of incoming) {
      if (!n?.id || typeof n.text !== 'string' || (n.body != null && typeof n.body !== 'string') ||
        (n.textHtml != null && typeof n.textHtml !== 'string')) continue;
      const cur = existing[PREFIX + n.id];
      if (!cur || (n.updated || 0) > (cur.updated || 0)) { updates[PREFIX + n.id] = n; count++; }
    }
    // Folders: per label, the newer tree wins.
    if (data.folders && typeof data.folders === 'object' && !Array.isArray(data.folders)) {
      for (const [label, t] of Object.entries(data.folders)) {
        if (!/^\d+$/.test(label) || !t || typeof t !== 'object') continue;
        const cur = existing[F.KEY + label];
        if (!cur || (t.updated || 0) > (cur.updated || 0)) updates[F.KEY + label] = F.normalize(t);
      }
    }
    // (Images in older backups are skipped: they're no longer supported.)
    await local.set(updates);
    alert(`Imported ${count} note(s).`);
  } catch (err) {
    alert('Import failed: ' + err.message);
  }
  e.target.value = '';
});

// ---------- Sync status ----------

async function renderSync() {
  const el = $('sync-status');
  const { syncStatus: st } = await local.get('syncStatus');
  let used = 0;
  try { used = await chrome.storage.sync.getBytesInUse(null); } catch {}
  const quota = chrome.storage.sync.QUOTA_BYTES || 102400;
  const kb = (b) => Math.round(b / 1024);
  const unsynced = Object.entries(st?.unsynced || {}).filter(([id]) => notes.some((n) => n.id === id));

  el.className = '';
  if (st?.state === 'error') {
    el.className = 'warn';
    el.textContent = '⚠ Sync error: ' + (st.message || 'unknown');
  } else if (unsynced.length) {
    const long = unsynced.filter(([, r]) => r === 'too-long').length;
    el.className = 'warn';
    el.textContent = `⚠ ${unsynced.length} note(s) not synced — ` +
      (long ? `${long} too large to sync` : '') +
      (long && long < unsynced.length ? '; ' : '') +
      (long < unsynced.length ? 'Chrome sync storage is full' : '') +
      `. They're still saved on this computer.`;
  } else {
    el.textContent = `☁ Chrome sync · ${kb(used)} KB of ${kb(quota)} KB used`;
  }
  $('more-btn').classList.toggle('warn', el.className === 'warn');
  el.title = 'Notes sync through your Chrome profile when Chrome sync is on ' +
    '(Settings → You and Google → Sync → Extensions).';
}

// ---------- Troubleshooting ----------

async function renderLog() {
  const { debug } = await session.get('debug');
  const pre = $('log');
  pre.textContent = debug?.length ? debug.join('\n') : '(nothing yet)';
  pre.scrollTop = pre.scrollHeight;
}

$('copy-log').addEventListener('click', async () => {
  await navigator.clipboard.writeText($('log').textContent);
  $('copy-log').textContent = 'Copied';
  setTimeout(() => ($('copy-log').textContent = 'Copy log'), 1500);
});

chrome.extension.isAllowedFileSchemeAccess().then((ok) => ($('file-warn').hidden = ok));

// ---------- Live updates ----------

chrome.tabs.onActivated.addListener((info) => {
  if (info.windowId === windowId) refreshTab();
});

// The tab finished loading or moved to another address: look for its paper.
chrome.tabs.onUpdated.addListener((id, change, tab) => {
  if (id === tabId && tab.windowId === windowId && (change.status === 'complete' || change.url)) refreshTab();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session') {
    if (('tab:' + tabId) in changes) refreshTab();
    if ('debug' in changes) renderLog();
    return;
  }
  if (area === 'sync') return renderSync();
  if (area !== 'local') return;
  // The picked note was deleted (here, on Scholar, or on another computer).
  if (chosen && (PREFIX + chosen.id) in changes && !changes[PREFIX + chosen.id].newValue) {
    chosen = null;
    refreshTab();
  }
  if (STAR_KEY in changes) { stars = changes[STAR_KEY].newValue || {}; renderList(); }
  if (Object.keys(changes).some((k) => k.startsWith(PREFIX) || k === SETTINGS_KEY)) loadNotes();
  else {
    let tree = false;
    for (const [k, { newValue }] of Object.entries(changes)) {
      if (!k.startsWith(F.KEY)) continue;
      const label = k.slice(F.KEY.length);
      if (newValue) trees[label] = F.normalize(newValue); else delete trees[label];
      tree = true;
    }
    if (LIB_KEY in changes) library = { labels: {}, items: {}, ...(changes[LIB_KEY].newValue || {}) };
    if (tree || LIB_KEY in changes) renderList();
  }
  if ('syncStatus' in changes) renderSync();
  // (The embedded editor watches its own note for changes.)
});

(async () => {
  windowId = (await chrome.windows.getCurrent()).id;
  await loadNotes();
  await refreshTab();
  renderLog();
  renderSync();
})();

// Where to find a paper on Scholar: its cluster page if known, otherwise a search for its exact title.
function scholarLink(n) {
  const cluster = n.cluster || (n.scholarUrl || '').match(/[?&]cluster=(\d+)/)?.[1];
  let origin = 'https://scholar.google.com';
  try { origin = new URL(n.scholarUrl).origin; } catch {}
  if (cluster) return origin + '/scholar?cluster=' + cluster;
  if (n.title) return origin + '/scholar?q=' + encodeURIComponent('"' + n.title + '"');
  return n.url || '#';
}
