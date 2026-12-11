// Marginalia — content script
// Adds an "Add note" button to every Google Scholar result and renders notes
// as cards in the empty right-hand margin, aligned with their paper.
(() => {
  'use strict';

  const PREFIX = 'note:';          // storage key prefix for notes
  const SETTINGS_KEY = 'settings';
  const GAP = 24;                  // px between results column and notes
  const MIN_W = 220;               // below this, fall back to inline notes
  const MAX_W = 520;
  const STACK_GAP = 10;            // min vertical gap between stacked cards
  const MIN_H = 90;                // a card is never capped shorter than this

  const store = chrome.storage.local;
  const settings = { visible: true };
  const notes = new Map();         // id -> note object
  const cards = new Map();         // id -> card element
  const Folders = self.MarginaliaFolders;
  const trees = {};                // labelId -> folder tree (folders.js)
  let lib = null;                  // My library, as recorded below (key `library`)

  const layer = document.createElement('div');
  layer.id = 'gsn-layer';

  // After the extension is reloaded or updated, this copy of the script stays on
  // open pages but can no longer reach the extension ("Extension context
  // invalidated"). Check before anything that needs it, and ask for a refresh.
  const alive = () => { try { return !!chrome.runtime?.id; } catch { return false; } };
  function orphaned() {
    if (alive()) return false;
    if (!document.getElementById('gsn-stale')) {
      const bar = document.createElement('div');
      bar.id = 'gsn-stale';
      bar.style.cssText = 'position:fixed;z-index:2147483647;right:16px;bottom:16px;max-width:340px;' +
        'padding:10px 12px;background:#fffbe6;border:1px solid #e6d06e;border-radius:8px;' +
        'box-shadow:0 4px 16px rgba(0,0,0,.15);font:13px/1.4 system-ui,Arial,sans-serif;color:#333';
      bar.textContent = 'Marginalia was updated. Refresh this page to keep using your notes. ';
      const b = document.createElement('button');
      b.textContent = 'Refresh';
      b.style.cssText = 'margin-left:6px;padding:3px 10px;border:1px solid #c9b45a;border-radius:4px;background:#fff1b8;cursor:pointer;font:inherit';
      b.addEventListener('click', () => location.reload());
      bar.appendChild(b);
      document.body.appendChild(bar);
    }
    return true;
  }

  // ---------- Scholar DOM helpers ----------

  const RESULT_SEL = '.gs_r.gs_or[data-cid]';
  const getResults = () => Array.from(document.querySelectorAll(RESULT_SEL));
  // The result on the page that shows note `id` (see noteIdOf).
  const findResult = (id) => getResults().find((r) => noteIdOf(r) === id) || null;

  // Scholar's cluster id (shared by every version of a paper), from its Cited by / Versions links.
  function clusterOf(r) {
    const link = r.querySelector('a[href*="cluster="], a[href*="cites="]');
    return link?.href.match(/(?:cluster|cites)=(\d+)/)?.[1] || '';
  }
  const noteCluster = (n) => n.cluster || (n.scholarUrl || '').match(/[?&]cluster=(\d+)/)?.[1] || '';

  // Comparable forms of a title and of the first author's name.
  const normTitle = (t) => (t || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '');
  const firstAuthor = (a) => normTitle((a || '').split(/[,\-–—…]/)[0]);

  // Which note belongs to result `r`. The same paper can appear with a different
  // data-cid (another version, a cluster page, a title search), so after the
  // exact id this falls back to the cluster id, then to the title (+ first author).
  function noteIdOf(r) {
    const cid = r.getAttribute('data-cid');
    // On My library pages data-cid is the library entry id and data-did the search id.
    for (const id of [cid, r.getAttribute('data-did'), r.getAttribute('data-lid')]) {
      if (id && hasContent(notes.get(id))) return id;
    }
    const cluster = clusterOf(r);
    if (cluster) {
      for (const [id, n] of notes) if (hasContent(n) && noteCluster(n) === cluster) return id;
    }
    const info = paperInfo(r);
    const t = normTitle(info.title);
    if (t.length >= 20) {
      const fa = firstAuthor(info.authors);
      const hits = [...notes].filter(([, n]) => hasContent(n) && normTitle(n.title) === t &&
        (!fa || !n.authors || firstAuthor(n.authors) === fa));
      if (hits.length === 1) return hits[0][0];
    }
    return cid;
  }

  function paperInfo(r) {
    const h3 = r.querySelector('h3.gs_rt');
    // Skip My library label chips (a.gs_lbn), which sit inside the title line.
    const a = h3 && h3.querySelector('a:not(.gs_lbn)');
    let raw = a?.textContent;
    if (!a && h3) {
      const copy = h3.cloneNode(true);
      copy.querySelectorAll('.gs_lbw').forEach((el) => el.remove());
      raw = copy.textContent;
    }
    const title = (raw || '').replace(/^(\s*\[[^\]]*\]\s*)+/, '').trim() || 'Untitled';
    const authors = r.querySelector('.gs_a')?.textContent.trim() || '';
    const cluster = clusterOf(r);
    return {
      title,
      authors,
      url: a ? a.href : '',
      cluster,
      scholarUrl: cluster
        ? `${location.origin}/scholar?cluster=${cluster}`
        : `${location.origin}/scholar?q=${encodeURIComponent('"' + title + '"')}`,
    };
  }

  // Right edge of the actual result content (not the full-width row).
  function resultsRightEdge(results) {
    let right = 0;
    for (const r of results) {
      for (const el of r.querySelectorAll('.gs_ri, .gs_ggs, h3.gs_rt')) {
        const rect = el.getBoundingClientRect();
        if (rect.width) right = Math.max(right, rect.right);
      }
    }
    return right;
  }

  const hasContent = (n) => !!(n && (n.text?.trim() || n.body));

  // ---------- Storage ----------

  // Read-modify-write so a stale copy here never overwrites the editor's newer text.
  async function patchNote(id, patch) {
    if (orphaned()) return;
    const key = PREFIX + id;
    const cur = (await store.get(key))[key];
    if (!cur) return;
    await store.set({ [key]: { ...cur, ...patch, updated: Date.now() } });
  }

  async function deleteNote(id) {
    if (orphaned()) return;
    notes.delete(id);
    removeCard(id);
    updateButtons();
    await store.remove(PREFIX + id);
  }

  // ---------- Cards (read-only preview; click to open the full editor) ----------

  function createCard(id) {
    const card = document.createElement('div');
    card.className = 'gsn-card';
    card.dataset.id = id;
    card.innerHTML = `
      <div class="gsn-head">
        <span class="gsn-title"></span>
        <button type="button" class="gsn-btn gsn-collapse" title="Collapse">&#8211;</button>
        <button type="button" class="gsn-btn gsn-del" title="Delete note">&times;</button>
      </div>
      <div class="gsn-body" title="Click to open the full note">
        <div class="gsn-path"></div>
        <div class="gsn-summary"></div>
        <div class="gsn-foot"><span class="gsn-full"></span><span class="gsn-date"></span></div>
      </div>`;

    card.querySelector('.gsn-body').addEventListener('click', () => openEditor(id));
    card.querySelector('.gsn-collapse').addEventListener('click', () => {
      const n = notes.get(id);
      setCollapsed(id, !n?.collapsed);
      patchNote(id, { collapsed: !!notes.get(id)?.collapsed });
    });
    card.querySelector('.gsn-del').addEventListener('click', () => {
      if (confirm('Delete this note, including its full notes?')) deleteNote(id);
    });
    card.querySelector('.gsn-title').addEventListener('click', () => {
      if (notes.get(id)?.collapsed) setCollapsed(id, false);
      else openEditor(id);
    });

    cards.set(id, card);
    layer.appendChild(card);
    resizeObs.observe(card);
    renderCard(id);
    return card;
  }

  function renderCard(id) {
    const card = cards.get(id);
    const n = notes.get(id);
    if (!card || !n) return;
    const title = card.querySelector('.gsn-title');
    title.textContent = n.title || 'Untitled';
    title.title = n.title || '';
    const summary = card.querySelector('.gsn-summary');
    const rich = summaryNodes(n);
    summary.classList.toggle('gsn-rich', !!rich);
    summary.classList.toggle('gsn-empty', !n.text?.trim());
    if (!n.text?.trim()) summary.textContent = 'No summary yet: click to add one.';
    else if (rich) summary.replaceChildren(rich);
    else summary.textContent = n.text.trim();
    renderPath(card, n);
    const words = n.bodyWords || 0;
    const sketches = (n.body?.match(/data-sketch=/g) || []).length;
    card.querySelector('.gsn-full').textContent = n.body
      ? '📄 Full notes' + (words ? ` · ${words} word${words === 1 ? '' : 's'}` : '') + (sketches ? ` · ${sketches} ✏` : '')
      : '＋ Full notes';
    applyCollapsed(id);
    updateDate(id);
    requestLayout(); // re-checks the size cap and the fade
  }

  // The formatted summary as DOM nodes (only bold, italic, underline, lists, paragraphs,
  // line breaks), or null to show the plain text: no formatting, or an older version
  // of the extension changed the text without it.
  const SUMMARY_TAGS = new Set(['B', 'I', 'U', 'UL', 'OL', 'LI', 'BR', 'P']);
  function summaryNodes(n) {
    if (!n.textHtml || !n.text?.trim()) return null;
    const doc = new DOMParser().parseFromString('<body>' + n.textHtml + '</body>', 'text/html');
    const norm = (s) => s.replace(/^\s*\d+\.\s/gm, '').replace(/[\s•]+/g, '');
    if (norm(doc.body.textContent || '') !== norm(n.text)) return null;
    const out = document.createDocumentFragment();
    (function copy(src, dest) {
      for (const node of src.childNodes) {
        if (node.nodeType === 3) { dest.appendChild(document.createTextNode(node.data)); continue; }
        if (node.nodeType !== 1) continue;
        if (!SUMMARY_TAGS.has(node.tagName)) { copy(node, dest); continue; }
        const el = document.createElement(node.tagName.toLowerCase());
        dest.appendChild(el);
        copy(node, el);
      }
    })(doc.body, out);
    return out;
  }

  // Which of your Marginalia folders (inside Scholar labels) the paper is in.
  function renderPath(card, n) {
    const el = card.querySelector('.gsn-path');
    const items = Object.values(lib?.items || {});
    const t = normTitle(n.title);
    const it = items.find((i) => i.saved && (i.did === n.id || i.lid === n.id)) ||
      items.find((i) => i.saved && noteCluster(n) && i.cluster === noteCluster(n)) ||
      (t.length >= 20 && items.find((i) => i.saved && normTitle(i.title) === t));
    const paths = it ? Folders.pathsOf(trees, lib.labels || {}, it.did, it.labels || []) : [];
    el.replaceChildren();
    el.hidden = !paths.length;
    for (const p of paths.slice(0, 2)) {
      el.appendChild(Object.assign(document.createElement('div'), { textContent: '📁 ' + p, title: p }));
    }
    if (paths.length > 2) {
      el.appendChild(Object.assign(document.createElement('div'), {
        className: 'gsn-path-more', textContent: `+${paths.length - 2} more`, title: paths.slice(2).join('\n'),
      }));
    }
  }

  function removeCard(id) {
    const card = cards.get(id);
    if (!card) return;
    resizeObs.unobserve(card);
    card.remove();
    cards.delete(id);
    requestLayout();
  }

  function setCollapsed(id, collapsed) {
    const note = notes.get(id);
    if (!note) return;
    note.collapsed = collapsed;
    applyCollapsed(id);
    requestLayout();
  }

  function applyCollapsed(id) {
    const card = cards.get(id);
    const note = notes.get(id);
    if (!card || !note) return;
    card.classList.toggle('gsn-collapsed', !!note.collapsed);
    const btn = card.querySelector('.gsn-collapse');
    btn.innerHTML = note.collapsed ? '&#9662;' : '&#8211;';
    btn.title = note.collapsed ? 'Expand' : 'Collapse';
  }

  function updateDate(id) {
    const d = cards.get(id)?.querySelector('.gsn-date');
    const note = notes.get(id);
    if (d && note?.updated) {
      d.textContent = new Date(note.updated).toLocaleDateString(undefined, {
        day: 'numeric', month: 'short', year: 'numeric',
      });
    }
  }

  // ---------- Full-note editor (extension page in an overlay) ----------

  const EXT_ORIGIN = chrome.runtime.getURL('').replace(/\/$/, ''); // chrome-extension://<id>
  let modal = null;

  function openEditor(id, r) {
    if (modal || orphaned()) return;
    if (!settings.visible) {
      settings.visible = true;
      store.set({ [SETTINGS_KEY]: { ...settings } });
      applyVisibility();
    }
    const result = r || findResult(id);
    const existing = notes.get(id);
    const { text, textHtml, body, bodyWords, images, collapsed, created, updated, ...meta } = existing || {};
    const info = { ...(result ? paperInfo(result) : {}), ...meta };
    const q = new URLSearchParams({ id, layout: 'modal', info: JSON.stringify(info), focus: existing ? 'auto' : 'summary' });

    modal = document.createElement('div');
    modal.id = 'gsn-modal';
    modal.innerHTML = '<div class="gsn-backdrop"></div><div class="gsn-dialog"><iframe class="gsn-frame" allow="clipboard-write"></iframe></div>';
    const frame = modal.querySelector('iframe');
    frame.src = chrome.runtime.getURL('editor.html') + '?' + q;
    modal.querySelector('.gsn-backdrop').addEventListener('click', requestEditorClose);
    document.body.appendChild(modal);
    document.documentElement.classList.add('gsn-modal-open');
    frame.addEventListener('load', () => frame.focus(), { once: true });
  }

  // Ask the editor to save and close (it replies with gsn-editor-close).
  function requestEditorClose() {
    const frame = modal?.querySelector('iframe');
    if (!frame) return;
    frame.contentWindow.postMessage({ type: 'gsn-request-close' }, EXT_ORIGIN);
    // Fallback in case the editor never answers.
    clearTimeout(requestEditorClose.t);
    requestEditorClose.t = setTimeout(closeEditor, 1500);
  }

  function closeEditor() {
    clearTimeout(requestEditorClose.t);
    modal?.remove();
    modal = null;
    document.documentElement.classList.remove('gsn-modal-open');
  }

  window.addEventListener('message', (e) => {
    if (e.origin !== EXT_ORIGIN || !modal) return;
    if (e.source !== modal.querySelector('iframe')?.contentWindow) return;
    if (e.data?.type === 'gsn-editor-close') closeEditor();
  });

  document.addEventListener('keydown', (e) => {
    if (modal && e.key === 'Escape') { e.preventDefault(); requestEditorClose(); }
  }, true);

  // ---------- Result buttons ----------

  function decorate(r) {
    if (r.querySelector('.gsn-add')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'gsn-add';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      openEditor(noteIdOf(r), r);
    });
    const row = r.querySelector('.gs_ri .gs_fl') || r.querySelector('.gs_ri') || r;
    // Put it before Scholar's "»" more-toggle so it isn't in the collapsed overflow.
    const more = row.querySelector(':scope > .gs_or_mor');
    row.insertBefore(btn, more);

    // Match the neighbouring links' text size (the row itself may use font-size: 0).
    const sibling = row.querySelector(':scope > a:not(.gs_or_mor)');
    if (sibling) {
      const cs = getComputedStyle(sibling);
      // Copy the links' own spacing so gaps match the rest of the row.
      for (const prop of ['font-size', 'margin-left', 'margin-right', 'padding-left', 'padding-right']) {
        btn.style.setProperty(prop, cs.getPropertyValue(prop), 'important');
      }
    }
    updateButtons();
  }

  // Refresh every result's button (a note change can also change which result it matches).
  function updateButtons() {
    for (const r of getResults()) {
      const btn = r.querySelector('.gsn-add');
      if (!btn) continue;
      const has = hasContent(notes.get(noteIdOf(r)));
      btn.textContent = has ? '✎ View note' : '✎ Add note';
      btn.classList.toggle('gsn-has', has);
    }
  }

  // ---------- Track clicks that open the paper ----------
  // Tells the background script which paper a link belongs to, so the tab it
  // opens (publisher page, PDF, library resolver…) gets linked to this note.

  function onResultLinkClick(e) {
    if (e.type === 'auxclick' && e.button !== 1) return; // middle-click only
    if (!alive()) return; // stale copy after an extension reload: let the link work normally
    // 'context' = right-click (the user may pick "Open link in new tab");
    // 'newtab'  = a click that opens a new tab; 'click' = navigates this tab.
    const kind =
      e.type === 'contextmenu' ? 'context'
      : e.button === 1 || e.ctrlKey || e.metaKey || e.shiftKey ? 'newtab'
      : 'click';
    const a = e.target.closest?.('a[href]');
    const r = a?.closest(RESULT_SEL);
    if (!r || a.closest('.gsn-card, .gs_lbw')) return; // (.gs_lbw: My library label chips)

    let u;
    try { u = new URL(a.href, location.href); } catch { return; }
    if (!/^https?:$/.test(u.protocol)) return;
    // Skip Scholar-internal links (Cited by, Related, Versions…) but keep links
    // that leave via Scholar: its redirector (/scholar_url), library "Find it @"
    // links (output=instlink), and anything in the title or right-hand link column.
    const outbound =
      u.hostname !== location.hostname ||
      u.pathname.startsWith('/scholar_url') ||
      u.searchParams.get('output') === 'instlink' ||
      !!a.closest('h3.gs_rt, .gs_ggs, .gs_or_ggsm');
    if (!outbound) return;

    const id = noteIdOf(r);
    const { text, textHtml, body, bodyWords, images, collapsed, created, updated, ...meta } = notes.get(id) || {};
    chrome.runtime
      .sendMessage({
        type: 'paper-click',
        id,
        href: u.href,
        kind: kind === 'click' && a.target && a.target !== '_self' ? 'newtab' : kind,
        info: { ...paperInfo(r), ...meta },
        // Chrome only lets the panel open right after a click, not from a menu choice.
        openPanel: kind !== 'context' && settings.autoPanel !== false,
      })
      .catch(() => {});
  }

  document.addEventListener('click', onResultLinkClick, true);
  document.addEventListener('auxclick', onResultLinkClick, true);
  document.addEventListener('contextmenu', onResultLinkClick, true);

  // ---------- My library: which papers are saved, and under which labels ----------
  // Read from Scholar's own pages and kept locally (key `library`, not synced) so
  // the side panel can group notes by label. Search results say whether a paper
  // is saved (data-lid); My library pages show each saved paper's labels.
  // Shape: { labels: {id: name}, items: {did: {did, lid, cluster, title, authors,
  //          labels: [ids], saved}}, fullSyncAt, fullSyncTry }
  // Label ids: 1 all, 5 trash, 6 reading list, 1024+ the user's own labels.

  const LIB_KEY = 'library';
  const FULL_SYNC_EVERY = 30 * 60 * 1000;
  const isLabelId = (v) => v === '6' || +v >= 1024;
  const scilibOf = (href) => (href || '').match(/[?&]scilib=(\d+)/)?.[1] || '';
  const startOf = (href) => +((href || '').match(/[?&]start=(\d+)/)?.[1] || 0);

  // Parse one My library page (the live one, or one fetched in the background).
  function readLibraryPage(doc, url) {
    const view = scilibOf(url);
    const start = startOf(url);
    const labels = {};
    const side = doc.querySelectorAll('#gs_bdy_sb a[href*="scilib="]');
    for (const a of [...side, ...doc.querySelectorAll('a.gs_lbn')]) {
      const id = scilibOf(a.getAttribute('href'));
      // Chips may be cut short ("predict-then-optimize..."): the full name is in title.
      const name = (a.getAttribute('title') || a.textContent).trim();
      if (isLabelId(id) && name && !(id in labels)) labels[id] = name;
    }
    const items = [...doc.querySelectorAll(RESULT_SEL)].map((r) => {
      const ls = [...r.querySelectorAll('a.gs_lbn')].map((a) => scilibOf(a.getAttribute('href'))).filter(isLabelId);
      // A label's own page leaves that label off its papers.
      if (isLabelId(view) && !ls.includes(view)) ls.push(view);
      const info = paperInfo(r);
      return {
        did: r.getAttribute('data-did') || r.getAttribute('data-cid'),
        lid: r.getAttribute('data-lid') || r.getAttribute('data-cid'),
        cluster: info.cluster,
        title: info.title,
        authors: info.authors,
        labels: [...new Set(ls)],
      };
    });
    // Page links: <a href> on desktop, buttons with onclick in some layouts.
    const pager = doc.querySelectorAll('#gs_n a[href], #gs_nm [href], #gs_nm [onclick], #gs_n [onclick], .gs_btnPR[onclick]');
    const next = [...pager].map((a) => startOf(a.getAttribute('href') || a.getAttribute('onclick')))
      .filter((s) => s > start);
    return {
      view, start, labels, items,
      hasSidebar: side.length > 0,
      nextStart: next.length ? Math.min(...next) : null,
      filtered: /[?&](q|as_ylo|as_yhi)=/.test(url),
    };
  }

  // Read-modify-write of the stored library, one change at a time.
  let libQueue = Promise.resolve();
  function updateLibrary(fn) {
    libQueue = libQueue.then(async () => {
      if (!alive()) return;
      const cur = (await store.get(LIB_KEY))[LIB_KEY] || null;
      const lib = { labels: {}, items: {}, ...JSON.parse(JSON.stringify(cur || {})) };
      fn(lib);
      if (JSON.stringify(lib) !== JSON.stringify(cur)) await store.set({ [LIB_KEY]: lib });
    }).catch(() => {});
    return libQueue;
  }

  // When each paper was added: My library ("All", view 1) lists the newest first,
  // so a complete read of it gives every paper's `rank` (0 = newest), as of
  // `lib.rankedAt`. A paper seen saved for the first time after that gets
  // `savedAt` (when we saw it), which puts it above all ranked papers.
  function noteNewlySaved(lib, old, it) {
    if (old?.saved) return;                       // already known as saved
    if (lib.rankedAt) it.savedAt = Date.now();    // else the next full read ranks it
  }
  function forgetSaved(it) { delete it.rank; delete it.savedAt; }

  // Saved papers seen on library page(s). `all`: these are every paper in view `view`.
  function applyLibraryItems(lib, view, items, all, readingList) {
    const seen = new Set();
    for (const it of items) {
      seen.add(it.did);
      const old = lib.items[it.did];
      const labels = new Set(it.labels);
      // The reading list isn't shown as a chip: keep what we know unless told.
      if (readingList ? readingList.has(it.did) : old?.labels?.includes('6') && view !== '6') labels.add('6');
      if (readingList && !readingList.has(it.did)) labels.delete('6');
      const next = { ...old, ...it, labels: [...labels], saved: true };
      noteNewlySaved(lib, old, next);
      lib.items[it.did] = next;
    }
    if (!all) return;
    if (view === '1') {
      items.forEach((it, i) => { const x = lib.items[it.did]; x.rank = i; delete x.savedAt; });
      lib.rankedAt = Date.now();
    }
    for (const [did, it] of Object.entries(lib.items)) {
      if (seen.has(did)) continue;
      if (view === '1') { it.saved = false; it.labels = []; forgetSaved(it); }
      else it.labels = (it.labels || []).filter((l) => l !== view);
    }
  }

  function captureLibrary() {
    if (!alive()) return;
    const view = scilibOf(location.href);
    if (view === '5') return; // Trash
    if (view) {
      const page = readLibraryPage(document, location.href);
      // Only a short first page with no pager is surely the whole view: treating a
      // page as complete marks every paper not on it as unsaved / unlabelled.
      const all = page.start === 0 && page.nextStart == null && !page.filtered && page.items.length < 10;
      updateLibrary((lib) => {
        if (page.hasSidebar) lib.labels = page.labels;
        else Object.assign(lib.labels, page.labels);
        applyLibraryItems(lib, view, page.items, all);
        // "All", newest first: this page's papers sit at start, start+1, …
        if (view === '1' && !page.filtered) {
          page.items.forEach((it, i) => { const x = lib.items[it.did]; if (x) x.rank = page.start + i; });
        }
        if (all && view === '1') lib.fullSyncAt = Date.now();
      }).then(maybeFullSync);
      return;
    }
    // Search results: data-lid is the library entry id when saved, "" when not.
    const seen = getResults().filter((r) => r.hasAttribute('data-lid'));
    if (!seen.length) return;
    updateLibrary((lib) => {
      for (const r of seen) {
        const did = r.getAttribute('data-did') || r.getAttribute('data-cid');
        const lid = r.getAttribute('data-lid');
        const old = lib.items[did];
        if (!lid && !old) continue; // only remember unsaved papers we knew as saved
        const info = paperInfo(r);
        const next = {
          labels: [], ...old, did,
          cluster: info.cluster || old?.cluster || '', title: info.title, authors: info.authors,
          saved: !!lid, ...(lid ? { lid } : { labels: [] }),
        };
        if (lid) noteNewlySaved(lib, old, next); else forgetSaved(next);
        lib.items[did] = next;
      }
    });
  }

  // Every so often, read the whole library in the background (one page at a
  // time, slowly) so papers never opened in My library still get their labels.
  let fullSyncing = false;
  async function maybeFullSync() {
    if (fullSyncing || !alive()) return;
    const lib = (await store.get(LIB_KEY))[LIB_KEY] || {};
    const now = Date.now();
    // Without the date-added order yet (rank), read now rather than in 30 minutes.
    const due = !lib.rankedAt || now - (lib.fullSyncAt || 0) >= FULL_SYNC_EVERY;
    // After a failed or cut-short read, wait 5 minutes: asking sooner invites more captchas.
    if (!due || now - (lib.fullSyncTry || 0) < 5 * 60 * 1000) return;
    fullSyncing = true;
    try {
      await updateLibrary((l) => { l.fullSyncTry = now; });
      const all = await fetchView('1');
      if (!all.complete) {
        // Cut short (captcha, offline…): keep what was read, but don't treat
        // papers it didn't reach as unsaved.
        if (all.items.length) await updateLibrary((l) => applyLibraryItems(l, '1', all.items, false));
        return;
      }
      const reading = await fetchView('6');
      await updateLibrary((l) => {
        if (all.labels) l.labels = all.labels;
        applyLibraryItems(l, '1', all.items, true, reading.complete ? new Set(reading.items.map((i) => i.did)) : undefined);
        l.fullSyncAt = Date.now();
      });
    } catch (e) {
      // Offline, signed out, or Scholar asked for a captcha: try again later.
      console.warn('[Marginalia] Reading My library failed:', e);
    } finally {
      fullSyncing = false;
    }
  }

  // Every paper in a view, page by page. Doesn't rely on finding Scholar's pager:
  // it keeps asking for the next page until one comes back empty or adds nothing new.
  // { items, labels, complete }: complete is false if the read was cut short.
  async function fetchView(view) {
    const items = [];
    const seen = new Set();
    let labels = null;
    let start = 0;
    const partial = (why) => {
      console.warn(`[Marginalia] Reading My library (view ${view}) stopped at start=${start}: ${why}. ` +
        `Got ${items.length} papers; will try again in 5 minutes.`);
      return { items, labels, complete: false };
    };
    for (let n = 0; n < 1000; n++) {
      if (n) await new Promise((res) => setTimeout(res, 1500));
      if (!alive()) return partial('extension was reloaded');
      const url = `${location.origin}/scholar?scilib=${view}&start=${start}`;
      const res = await fetch(url, { credentials: 'include' });
      if (!res.ok) return partial(`HTTP ${res.status}`);
      if (new URL(res.url).pathname !== '/scholar') return partial(`redirected to ${res.url}`);
      const html = await res.text();
      const doc = new DOMParser().parseFromString(html, 'text/html');
      if (isCaptcha(doc, html)) return partial('Scholar asked for a captcha');
      const page = readLibraryPage(doc, url);
      if (!page.hasSidebar && !page.items.length) {
        // Past the last page Scholar may show neither; on the first page that means
        // we can't tell what this is (signed out?), so don't trust it.
        if (n) break;
        return partial('page had neither results nor the label sidebar (signed out?)');
      }
      if (!labels && page.hasSidebar) labels = page.labels;
      const fresh = page.items.filter((it) => !seen.has(it.did));
      if (!fresh.length) break;
      for (const it of fresh) { seen.add(it.did); items.push(it); }
      start = Math.max(page.nextStart ?? 0, start + page.items.length);
      if (n === 999) return partial('more than 1000 pages');
    }
    console.info(`[Marginalia] Read My library (view ${view}): ${items.length} papers.`);
    return { items, labels, complete: true };
  }

  const isCaptcha = (doc, html) => !!doc.querySelector('#gs_captcha_ccl, #gs_captcha_f, #captcha-form, .g-recaptcha') ||
    /recaptcha|unusual traffic/i.test(html);

  // ---------- Looking up single papers in My library ----------
  // Labels picked in Scholar's Save dialog don't show on search pages, and a paper
  // saved elsewhere (another version, its cluster page, another computer) never
  // shows here at all. So ask My library directly: search it for the paper's title.

  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

  // p: { ids: [ids it may be listed under], cluster, title }
  async function lookupPaper(p) {
    if (!p.title || p.title === 'Untitled' || !alive()) return;
    const url = `${location.origin}/scholar?scilib=1&q=${encodeURIComponent(p.title)}`;
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok || new URL(res.url).pathname !== '/scholar') return;
    const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
    const page = readLibraryPage(doc, url);
    if (!page.hasSidebar && !page.items.length) return; // captcha or sign-in page
    const t = normTitle(p.title);
    const hits = page.items.filter((it) => p.ids.includes(it.did) || p.ids.includes(it.lid) ||
      (p.cluster && it.cluster === p.cluster) || (t.length >= 20 && normTitle(it.title) === t));
    await updateLibrary((lib) => {
      if (page.hasSidebar) lib.labels = page.labels;
      applyLibraryItems(lib, '1', hits, false);
      lib.looked = lib.looked || {};
      for (const id of p.ids) if (id) lib.looked[id] = Date.now();
    });
  }

  // Papers just saved on this page: look them up a moment after the save, and
  // again after clicks in the label dialog, for a few minutes.
  const justSaved = new Map(); // did -> { p, until }
  let savedTimer = 0;
  function paperOfResult(r) {
    const info = paperInfo(r);
    const ids = [r.getAttribute('data-did'), r.getAttribute('data-cid'), r.getAttribute('data-lid'), noteIdOf(r)];
    return { ids: [...new Set(ids.filter(Boolean))], cluster: info.cluster, title: info.title };
  }
  function markSaved(r) {
    justSaved.set(r.getAttribute('data-did') || r.getAttribute('data-cid'), { p: paperOfResult(r), until: Date.now() + 3 * 60 * 1000 });
    kickSaved();
  }
  function kickSaved() {
    clearTimeout(savedTimer);
    savedTimer = setTimeout(async () => {
      for (const [k, v] of justSaved) {
        if (Date.now() > v.until) { justSaved.delete(k); continue; }
        await lookupPaper(v.p).catch(() => {});
        await sleep(800);
      }
    }, 2000);
  }
  document.addEventListener('click', (e) => {
    const sav = e.target.closest?.('.gs_or_sav');
    const r = sav?.closest(RESULT_SEL);
    if (r) markSaved(r);
    else if (justSaved.size) kickSaved(); // e.g. ticking a label in the Save dialog
  }, true);

  // Notes whose paper isn't known as saved with a label: re-check now and then,
  // in case it was saved or labelled somewhere this page can't see.
  const RECHECK_EVERY = 6 * 60 * 60 * 1000;
  let rechecked = false;
  async function recheckNotes() {
    if (rechecked || !alive() || scilibOf(location.href) === '5') return;
    rechecked = true;
    const lib = (await store.get(LIB_KEY))[LIB_KEY] || {};
    const items = Object.values(lib.items || {});
    const known = (n) => items.find((it) => it.did === n.id || it.lid === n.id ||
      (noteCluster(n) && it.cluster === noteCluster(n)));
    const due = [...notes.values()].filter((n) => {
      if (!hasContent(n)) return false;
      const it = known(n);
      if (it?.saved && it.labels?.length) return false;
      return Date.now() - (lib.looked?.[n.id] || 0) > RECHECK_EVERY;
    }).sort((a, b) => (b.updated || 0) - (a.updated || 0)).slice(0, 3);
    for (const n of due) {
      await sleep(1500);
      await lookupPaper({ ids: [n.id], cluster: noteCluster(n), title: n.title }).catch(() => {});
    }
  }

  let captureTimer = 0;
  const scheduleCapture = () => { clearTimeout(captureTimer); captureTimer = setTimeout(captureLibrary, 400); };
  // Scholar sets data-lid when you click Save (☆) on a result.
  const saveObs = new MutationObserver((muts) => {
    scheduleCapture();
    for (const m of muts) {
      const r = m.target.closest?.(RESULT_SEL);
      if (r && r.getAttribute('data-lid') && !m.oldValue) markSaved(r);
    }
  });

  // ---------- Layout ----------

  let raf = 0;
  function requestLayout() {
    if (!raf) raf = requestAnimationFrame(() => { raf = 0; layout(); });
  }

  function layout() {
    const results = getResults();
    if (!results.length || !cards.size) return;

    const docW = document.documentElement.clientWidth;
    const left = resultsRightEdge(results) + window.scrollX + GAP;
    const width = Math.min(MAX_W, docW - left - GAP);
    const side = width >= MIN_W;
    let prevBottom = -Infinity;

    const placed = new Set(); // a note can match several results (versions): card goes by the first
    results.forEach((r, i) => {
      const id = noteIdOf(r);
      const card = cards.get(id);
      if (!card || placed.has(id)) return;
      placed.add(id);

      if (side) {
        if (card.parentNode !== layer) layer.appendChild(card);
        card.classList.remove('gsn-inline');
        const rect = r.getBoundingClientRect();
        const rTop = rect.top + window.scrollY;
        const top = Math.max(rTop, prevBottom + STACK_GAP);
        // Keep the card beside its own paper: no taller than the space down to
        // the next result, so it never pushes the next note down.
        const next = results[i + 1];
        const limit = next ? next.getBoundingClientRect().top + window.scrollY - STACK_GAP : rTop + rect.height;
        card.style.left = left + 'px';
        card.style.top = top + 'px';
        card.style.width = width + 'px';
        card.style.maxHeight = Math.max(MIN_H, limit - top) + 'px';
        prevBottom = top + card.offsetHeight;
      } else {
        if (card.parentNode !== r) r.appendChild(card);
        card.classList.add('gsn-inline');
        card.style.left = card.style.top = card.style.width = card.style.maxHeight = '';
      }
      markClipped(card);
    });
  }

  // Fade the bottom of the summary only when it doesn't all fit.
  function markClipped(card) {
    const s = card.querySelector('.gsn-summary');
    if (s) s.classList.toggle('gsn-clipped', s.scrollHeight > s.clientHeight + 1);
  }

  function applyVisibility() {
    document.documentElement.classList.toggle('gsn-hidden', !settings.visible);
    requestLayout();
  }

  // ---------- Page scanning / sync ----------

  function scan() {
    for (const r of getResults()) {
      decorate(r);
      const id = noteIdOf(r);
      if (hasContent(notes.get(id)) && !cards.has(id)) createCard(id);
    }
    // Drop cards whose paper is no longer matched on this page.
    for (const id of [...cards.keys()]) if (!hasContent(notes.get(id)) || !findResult(id)) removeCard(id);
    updateButtons();
    requestLayout();
    scheduleCapture();
  }

  const resizeObs = new ResizeObserver(requestLayout);

  let scanTimer = 0;
  const mutationObs = new MutationObserver((muts) => {
    // Ignore mutations caused by our own cards.
    if (muts.every((m) => m.target.closest?.('.gsn-card, #gsn-layer, #gsn-modal') ||
      [...m.addedNodes, ...m.removedNodes].every((n) => n.id === 'gsn-modal'))) return;
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scan, 150);
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    let noteChanged = false;
    for (const [key, { newValue }] of Object.entries(changes)) {
      if (key === SETTINGS_KEY) {
        Object.assign(settings, newValue || { visible: true });
        applyVisibility();
        continue;
      }
      if (key === LIB_KEY || key.startsWith(Folders.KEY)) {
        if (key === LIB_KEY) lib = newValue || null;
        else if (newValue) trees[key.slice(Folders.KEY.length)] = newValue;
        else delete trees[key.slice(Folders.KEY.length)];
        for (const id of cards.keys()) renderCard(id);
        requestLayout();
        continue;
      }
      if (!key.startsWith(PREFIX)) continue;
      const id = key.slice(PREFIX.length);

      if (!newValue) {
        // Deleted (editor, side panel, another tab or computer).
        notes.delete(id);
        removeCard(id);
      } else {
        notes.set(id, newValue);
        if (cards.has(id)) renderCard(id);
      }
      noteChanged = true;
    }
    // Which result a note matches can change too (see noteIdOf): re-check the page.
    if (noteChanged) scan();
  });

  async function init() {
    const all = await store.get(null);
    if (all[SETTINGS_KEY]) Object.assign(settings, all[SETTINGS_KEY]);
    for (const [k, v] of Object.entries(all)) {
      if (k.startsWith(PREFIX) && v) notes.set(k.slice(PREFIX.length), v);
      else if (k.startsWith(Folders.KEY) && v) trees[k.slice(Folders.KEY.length)] = v;
    }
    lib = all[LIB_KEY] || null;
    document.body.appendChild(layer);
    applyVisibility();
    scan();

    resizeObs.observe(document.body);
    window.addEventListener('resize', requestLayout);
    window.addEventListener('load', requestLayout);
    mutationObs.observe(document.body, { childList: true, subtree: true });
    saveObs.observe(document.body, { attributes: true, attributeFilter: ['data-lid'], attributeOldValue: true, subtree: true });
    setTimeout(recheckNotes, 3000);
  }

  init();
})();
