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
let settings = { visible: true, autoPanel: true };

const editorUrl = (id, info, layout, focus) =>
  chrome.runtime.getURL('editor.html') + '?' +
  new URLSearchParams({ id, layout, info: JSON.stringify(info || {}), ...(focus ? { focus } : {}) });

// ---------- Current tab's paper ----------

async function refreshTab() {
  const [tab] = await chrome.tabs.query({ active: true, windowId });
  tabId = tab?.id ?? null;
  const key = 'tab:' + tabId;
  const link = tabId != null ? (await session.get(key))[key] : null;
  const linked = link && !link.onScholar ? { id: link.paperId, info: link.info } : null;
  // Moving to a tab linked to another paper shows that paper instead of the picked note.
  const linkKey = linked ? tabId + ':' + linked.id : '';
  if (linked && linkKey !== lastLink) chosen = null;
  lastLink = linkKey;
  showPaper(chosen || linked);
}

function showPaper(p) {
  const changed = p?.id !== editing?.id;
  editing = p;
  $('paper').hidden = !p;
  $('hint').hidden = !!p;
  $('p-label').textContent = p?.chosen ? 'Note' : 'Note for the paper in this tab';
  $('p-unlink').textContent = p?.chosen ? 'Close' : 'Not this paper';
  $('p-unlink').title = p?.chosen ? 'Close this note' : "Stop showing this paper's note in this tab";
  // Only reload the editor when the paper changes (it saves itself as you type).
  if (changed) $('p-editor').src = p ? editorUrl(p.id, p.info, 'panel', 'none') : 'about:blank';
  renderList();
}

$('p-unlink').addEventListener('click', async () => {
  if (editing?.chosen) { chosen = null; return refreshTab(); }
  if (tabId != null) await session.remove('tab:' + tabId);
});

// Open a note from the list in the panel's editor, whatever page the tab is on.
function chooseNote(n) {
  const { _bodyText, text, body, ...info } = n;
  chosen = { id: n.id, info, chosen: true };
  showPaper(chosen);
  $('paper').scrollIntoView({ block: 'start' });
}

// Drag to resize the editor.
$('p-resize').addEventListener('pointerdown', (e) => {
  const frame = $('p-editor');
  const startY = e.clientY;
  const startH = frame.offsetHeight;
  $('p-resize').setPointerCapture(e.pointerId);
  frame.style.pointerEvents = 'none';
  const move = (ev) => { frame.style.height = Math.max(260, startH + ev.clientY - startY) + 'px'; };
  const up = () => {
    frame.style.pointerEvents = '';
    $('p-resize').removeEventListener('pointermove', move);
    $('p-resize').removeEventListener('pointerup', up);
  };
  $('p-resize').addEventListener('pointermove', move);
  $('p-resize').addEventListener('pointerup', up);
});

// ---------- All notes ----------

const plain = (html) => new DOMParser().parseFromString(html || '', 'text/html').body.textContent || '';
const hasContent = (n) => !!(n && (n.text?.trim() || n.body));

async function loadNotes() {
  const all = await local.get(null);
  notes = Object.entries(all)
    .filter(([k, v]) => k.startsWith(PREFIX) && hasContent(v))
    .map(([, v]) => ({ ...v, _bodyText: plain(v.body) }))
    .sort((a, b) => (b.updated || 0) - (a.updated || 0));
  library = { labels: {}, items: {}, ...(all[LIB_KEY] || {}) };
  settings = { visible: true, autoPanel: true, ...(all[SETTINGS_KEY] || {}) };
  $('visible').checked = settings.visible !== false;
  $('autoPanel').checked = settings.autoPanel !== false;
  renderList();
}

// ---------- Grouping by Google Scholar "My library" label ----------
// content.js records, from Scholar's pages, which papers are saved and under
// which labels (local key `library`). Groups start collapsed.

const LIB_KEY = 'library';
let library = { labels: {}, items: {} };
const groupOpen = new Map();   // group key -> open?, as toggled by the user
const searchOpen = new Map();  // the same while searching (groups start open then)

const normTitle = (t) => (t || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '');
const noteCluster = (n) => n.cluster || (n.scholarUrl || '').match(/[?&]cluster=(\d+)/)?.[1] || '';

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

function groupNotes(list) {
  const find = libraryLookup();
  const names = library.labels || {};
  const groups = new Map();
  const add = (key, name, order, n) => {
    if (!groups.has(key)) groups.set(key, { key, name, order, notes: [] });
    groups.get(key).notes.push(n);
  };
  for (const n of list) {
    const it = find(n);
    if (it?.saved) {
      const labels = (it.labels || []).filter((l) => l === '6' || names[l]);
      if (!labels.length) add('nolabel', 'In My library · no label', 2, n);
      for (const l of labels) {
        if (l === '6') add('l6', names['6'] || 'Reading list', 1, n);
        else add('l' + l, names[l], 0, n);
      }
    } else if (it || library.fullSyncAt) {
      add('unsaved', 'Not in My library', 3, n);
    } else {
      add('unknown', 'Not checked yet', 4, n);
    }
  }
  return [...groups.values()].sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
}

function renderList() {
  const q = $('search').value.trim().toLowerCase();
  const shown = q
    ? notes.filter((n) => [n.title, n.authors, n.text, n._bodyText].some((s) => s?.toLowerCase().includes(q)))
    : notes;

  const list = $('list');
  list.replaceChildren();
  const state = q ? searchOpen : groupOpen;
  for (const g of groupNotes(shown)) {
    const open = state.get(g.key) ?? !!q;
    const li = document.createElement('li');
    li.className = 'group';
    li.dataset.group = g.key;

    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'g-head';
    head.setAttribute('aria-expanded', open);
    if (g.notes.some((n) => n.id === editing?.id)) head.classList.add('has-current');
    const arrow = document.createElement('span');
    arrow.className = 'g-arrow';
    arrow.textContent = open ? '▾' : '▸';
    const name = document.createElement('span');
    name.className = 'g-name';
    name.textContent = g.name;
    const count = document.createElement('span');
    count.className = 'g-count';
    count.textContent = g.notes.length;
    head.append(arrow, name, count);
    head.addEventListener('click', () => { state.set(g.key, !open); renderList(); });

    const ul = document.createElement('ul');
    ul.className = 'g-list';
    ul.hidden = !open;
    if (g.key === 'unknown') {
      const hint = document.createElement('li');
      hint.className = 'g-hint';
      hint.textContent = 'Open ☆ My library on Google Scholar once so Marginalia can read which papers you saved and their labels.';
      ul.append(hint);
    }
    for (const n of g.notes) ul.append(noteItem(n));
    li.append(head, ul);
    list.append(li);
  }

  $('empty').hidden = notes.length > 0;
  $('count').textContent = notes.length
    ? `${shown.length === notes.length ? '' : shown.length + ' of '}${notes.length} note${notes.length === 1 ? '' : 's'}`
    : '';
}

function noteItem(n) {
  const li = document.createElement('li');
  li.className = 'note' + (n.id === editing?.id ? ' current' : '');

  const a = document.createElement('a');
  a.className = 'n-title';
  a.textContent = n.title;
  a.href = scholarLink(n);
  a.target = '_blank';
  a.title = 'Open in Google Scholar';

  const meta = document.createElement('div');
  meta.className = 'n-meta';
  const date = n.updated ? new Date(n.updated).toLocaleDateString() : '';
  meta.textContent = [n.authors, date].filter(Boolean).join(' · ');

  const text = document.createElement('div');
  text.className = 'n-text';
  text.textContent = n.text?.trim() || n._bodyText.slice(0, 300);

  const foot = document.createElement('div');
  foot.className = 'n-foot';
  const words = n.bodyWords || 0;
  const full = document.createElement('span');
  const sketches = (n.body?.match(/data-sketch=/g) || []).length;
  full.textContent = n.body ? `📄 ${words} word${words === 1 ? '' : 's'}` + (sketches ? ` · ${sketches} ✏` : '') : '';
  const open = document.createElement('button');
  open.className = 'n-open';
  open.textContent = 'Edit ✎';
  open.title = 'Edit this note here in the panel';
  foot.append(full, open);

  // Clicking the note (anywhere but its title link or delete) opens it in the panel.
  li.title = 'Click to edit this note here';
  li.addEventListener('click', (e) => {
    if (e.target.closest('a, .n-del')) return;
    chooseNote(n);
  });

  const del = document.createElement('button');
  del.className = 'n-del';
  del.title = 'Delete note';
  del.textContent = '×';
  del.addEventListener('click', async () => {
    if (confirm(`Delete note for "${n.title}", including its full notes?`)) {
      await local.remove(PREFIX + n.id);
    }
  });

  li.append(a, meta, text, foot, del);
  return li;
}

$('search').addEventListener('input', () => { searchOpen.clear(); renderList(); });

function saveSettings() {
  settings.visible = $('visible').checked;
  settings.autoPanel = $('autoPanel').checked;
  local.set({ [SETTINGS_KEY]: { ...settings } });
}
$('visible').addEventListener('change', saveSettings);
$('autoPanel').addEventListener('change', saveSettings);

$('export').addEventListener('click', async () => {
  // Sketches are part of each note's body, so the notes are the whole backup.
  const out = notes.map(({ _bodyText, images, ...n }) => n);
  const blob = new Blob([JSON.stringify({ version: 3, notes: out }, null, 2)], { type: 'application/json' });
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
      if (!n?.id || typeof n.text !== 'string' || (n.body != null && typeof n.body !== 'string')) continue;
      const cur = existing[PREFIX + n.id];
      if (!cur || (n.updated || 0) > (cur.updated || 0)) { updates[PREFIX + n.id] = n; count++; }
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
      (long ? `${long} too long (max ~7,500 characters each)` : '') +
      (long && long < unsynced.length ? '; ' : '') +
      (long < unsynced.length ? 'Chrome sync storage is full' : '') +
      `. They're still saved on this computer.`;
  } else {
    el.textContent = `☁ Chrome sync · ${kb(used)} KB of ${kb(quota)} KB used`;
  }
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
  if (Object.keys(changes).some((k) => k.startsWith(PREFIX) || k === SETTINGS_KEY)) loadNotes();
  else if (LIB_KEY in changes) {
    library = { labels: {}, items: {}, ...(changes[LIB_KEY].newValue || {}) };
    renderList();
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
