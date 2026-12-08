// Marginalia — full-note editor
// One page, used three ways (?layout=):
//   modal  inside an overlay on the Scholar page
//   panel  inside the side panel
//   tab    in its own browser tab
// Top: plain-text summary (shown on the Scholar card). Bottom: rich notes.
//
// Stored note: { id, title, authors, url, scholarUrl, text (summary), body (clean HTML),
//                bodyWords, images, collapsed, created, updated }
// Images live separately as  img:<imageId> -> { data (data URL), note, ts }  and are
// referenced from the body as <img data-img="imageId">.
(() => {
  'use strict';

  const PREFIX = 'note:';
  const IMG = 'img:';
  const local = chrome.storage.local;

  const params = new URLSearchParams(location.search);
  const id = params.get('id');
  const layout = params.get('layout') || 'tab';
  let info = {};
  try { info = JSON.parse(params.get('info') || '{}'); } catch {}
  document.body.classList.add('layout-' + layout);

  const $ = (x) => document.getElementById(x);
  const bodyEl = $('body');
  const summaryEl = $('summary');

  let note = null;          // in-memory copy of the stored note (null = not saved yet)
  let dirty = false;
  let saveTimer = null;
  let savedRange = null;    // last selection inside the body
  const imgCache = new Map();

  // =====================================================================
  // Sanitising: everything that becomes HTML goes through here. Only an
  // allow-list of tags/attributes survives; scripts, handlers, styles etc. go.
  // =====================================================================

  const DROP = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'FRAME', 'OBJECT', 'EMBED', 'NOSCRIPT', 'TEMPLATE',
    'HEAD', 'TITLE', 'META', 'LINK', 'BASE', 'SVG', 'MATH', 'FORM', 'INPUT', 'BUTTON', 'SELECT',
    'TEXTAREA', 'OPTION', 'CANVAS', 'VIDEO', 'AUDIO', 'SOURCE', 'TRACK', 'PICTURE', 'MAP', 'AREA']);
  const MAP = {
    B: 'b', STRONG: 'b', I: 'i', EM: 'i', U: 'u', INS: 'u', S: 's', STRIKE: 's', DEL: 's',
    H1: 'h1', H2: 'h2', H3: 'h3', H4: 'h3', H5: 'h3', H6: 'h3',
    P: 'p', DIV: 'div', BR: 'br', HR: 'hr', UL: 'ul', OL: 'ol', LI: 'li',
    BLOCKQUOTE: 'blockquote', PRE: 'pre', CODE: 'code', KBD: 'code', A: 'a', MARK: 'mark',
    SPAN: 'span', SUB: 'sub', SUP: 'sup', IMG: 'img',
    TABLE: 'table', THEAD: 'thead', TBODY: 'tbody', TFOOT: 'tbody', TR: 'tr', TH: 'th', TD: 'td',
  };
  const COLOR = /^(#[0-9a-f]{3,8}|rgba?\(\s*[\d.]+%?\s*,\s*[\d.]+%?\s*,\s*[\d.]+%?\s*(,\s*[\d.]+\s*)?\)|[a-z]{3,20})$/i;

  function sanitize(html) {
    const doc = new DOMParser().parseFromString('<body>' + (html || '') + '</body>', 'text/html');
    const out = document.createElement('div');
    clean(doc.body, out);
    return out.innerHTML;
  }

  function clean(src, dest) {
    for (const node of src.childNodes) {
      if (node.nodeType === 3) {
        const t = node.data.replace(/​/g, '');
        if (t) dest.appendChild(document.createTextNode(t));
        continue;
      }
      if (node.nodeType !== 1) continue;
      const tag = node.tagName.toUpperCase();
      if (DROP.has(tag)) continue;

      // Maths: keep only the LaTeX source; it's re-rendered on load.
      if (node.hasAttribute('data-tex')) {
        const m = document.createElement('span');
        m.setAttribute('data-tex', node.getAttribute('data-tex').slice(0, 5000));
        if (node.getAttribute('data-display') === '1') m.setAttribute('data-display', '1');
        dest.appendChild(m);
        continue;
      }

      let name = MAP[tag];
      if (!name) { clean(node, dest); continue; } // unknown wrapper: keep its contents

      const style = (node.getAttribute('style') || '').toLowerCase();

      // Google Docs wraps whole pastes in <b style="font-weight:normal">.
      if (name === 'b' && /font-weight\s*:\s*(normal|[1-5]00)\b/.test(style)) { clean(node, dest); continue; }

      if (name === 'img') {
        const imgId = node.getAttribute('data-img') || '';
        if (!/^[a-z0-9]{4,40}$/i.test(imgId)) continue; // only our own stored images
        const img = document.createElement('img');
        img.setAttribute('data-img', imgId);
        const size = node.getAttribute('data-size');
        if (/^[sml]$/.test(size || '')) img.setAttribute('data-size', size);
        dest.appendChild(img);
        continue;
      }

      // Spans: keep highlight/colour; turn inline bold/italic/underline/strike styles into tags.
      let wrapTarget = dest;
      if (name === 'span' || name === 'mark') {
        const wrappers = [];
        if (/font-weight\s*:\s*(bold|[6-9]00)/.test(style)) wrappers.push('b');
        if (/font-style\s*:\s*italic/.test(style)) wrappers.push('i');
        if (/text-decoration[^;]*underline/.test(style)) wrappers.push('u');
        if (/text-decoration[^;]*line-through/.test(style)) wrappers.push('s');
        if (/vertical-align\s*:\s*super/.test(style)) wrappers.push('sup');
        if (/vertical-align\s*:\s*sub/.test(style)) wrappers.push('sub');
        for (const w of wrappers) {
          const el = document.createElement(w);
          wrapTarget.appendChild(el);
          wrapTarget = el;
        }
        const bg = (style.match(/background(?:-color)?\s*:\s*([^;]+)/) || [])[1]?.trim();
        const hasBg = bg && COLOR.test(bg) && !/^(transparent|initial|inherit|white|#fff(fff)?|rgba?\(\s*255\s*,\s*255\s*,\s*255)/.test(bg);
        if (name === 'mark' || hasBg) {
          const span = document.createElement('span');
          span.setAttribute('style', 'background-color: ' + (hasBg ? bg : '#fff59d'));
          wrapTarget.appendChild(span);
          clean(node, span);
        } else {
          clean(node, wrapTarget);
        }
        continue;
      }

      const el = document.createElement(name);
      if (name === 'a') {
        const href = (node.getAttribute('href') || '').trim();
        if (!/^(https?:|mailto:)/i.test(href)) { clean(node, dest); continue; }
        el.setAttribute('href', href);
      }
      if (name === 'td' || name === 'th') {
        for (const a of ['colspan', 'rowspan']) {
          const v = parseInt(node.getAttribute(a), 10);
          if (v > 1 && v <= 50) el.setAttribute(a, String(v));
        }
      }
      if (name === 'ol') {
        const v = parseInt(node.getAttribute('start'), 10);
        if (v > 1 && v < 100000) el.setAttribute('start', String(v));
      }
      clean(node, el);
      dest.appendChild(el);
    }
  }

  const escAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  function countWords(html) {
    // Space out block ends so "<p>a</p><p>b</p>" counts as two words.
    const spaced = (html || '').replace(/<\/(p|div|h[1-6]|li|blockquote|pre|td|th|tr)>|<br\s*\/?>/gi, ' $&');
    const text = new DOMParser().parseFromString(spaced, 'text/html').body.textContent || '';
    return (text.match(/\S+/g) || []).length;
  }

  // =====================================================================
  // Rendering stored HTML (maths + images)
  // =====================================================================

  function renderMath(el) {
    const tex = el.getAttribute('data-tex') || '';
    el.removeAttribute('data-new');
    el.contentEditable = 'false';
    el.classList.toggle('empty', !tex.trim());
    if (!tex.trim()) { el.replaceChildren(); return; }
    try {
      katex.render(tex, el, { displayMode: el.getAttribute('data-display') === '1', throwOnError: false });
    } catch {
      el.textContent = tex;
    }
  }

  const MISSING_IMG = 'data:image/svg+xml,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="80"><rect x="1" y="1" width="298" height="78" rx="6" ' +
    'fill="#f6f6f6" stroke="#ccc" stroke-dasharray="4"/><text x="150" y="44" font-family="Arial" font-size="12" ' +
    'fill="#888" text-anchor="middle">Image is on another computer (images don\'t sync)</text></svg>');

  async function loadImg(el) {
    const imgId = el.getAttribute('data-img');
    let data = imgCache.get(imgId);
    if (!data) {
      data = (await local.get(IMG + imgId))[IMG + imgId]?.data;
      if (data && /^data:image\/(png|jpeg|webp|gif);base64,/.test(data)) imgCache.set(imgId, data);
      else data = null;
    }
    el.src = data || MISSING_IMG;
    el.classList.toggle('missing', !data);
    el.alt = data ? 'Image' : 'Image not available on this computer';
  }

  function hydrate(root = bodyEl) {
    root.querySelectorAll('[data-tex]').forEach((m) => { if (!m.querySelector('.katex')) renderMath(m); });
    root.querySelectorAll('img[data-img]').forEach((i) => { if (!i.getAttribute('src')) loadImg(i); });
  }

  // =====================================================================
  // Load / save
  // =====================================================================

  const isBodyEmpty = () =>
    !bodyEl.textContent.replace(/​/g, '').trim() && !bodyEl.querySelector('img, [data-tex], table, hr');

  function setStatus(t) { $('status').textContent = t; }
  const fmtDate = (ts) => new Date(ts).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

  function showMeta() {
    const m = { ...info, ...(note || {}) };
    $('title').textContent = m.title || 'Untitled';
    $('title').href = scholarLink(m);
    $('authors').textContent = m.authors || '';
    document.title = (m.title || 'Note') + ' — Marginalia';
  }

  function updateFooter() {
    const words = isBodyEmpty() ? 0 : (bodyEl.innerText.match(/\S+/g) || []).length;
    $('words').textContent = words ? `${words} word${words === 1 ? '' : 's'}` : '';
    const imgs = bodyEl.querySelectorAll('img[data-img]').length;
    $('img-info').textContent = imgs ? `${imgs} image${imgs === 1 ? '' : 's'} · images stay on this computer` : '';
  }

  function fill(n) {
    summaryEl.value = n?.text || '';
    bodyEl.innerHTML = sanitize(n?.body || '');
    hydrate();
    showMeta();
    updateFooter();
    autoGrowSummary();
  }

  async function load() {
    const key = PREFIX + id;
    note = (await local.get(key))[key] || null;
    fill(note);
    setStatus(note?.updated ? 'Saved ' + fmtDate(note.updated) : '');
  }

  function scheduleSave() {
    dirty = true;
    setStatus('Saving…');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 500);
    updateFooter();
  }

  // Writes straight from memory (no read first), so it also works while the page is closing.
  function save() {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!dirty) return Promise.resolve();
    dirty = false;
    const key = PREFIX + id;
    const text = summaryEl.value;
    const body = isBodyEmpty() ? '' : sanitize(bodyEl.innerHTML).trim();

    if (!text.trim() && !body) {
      if (!note) { setStatus(''); return Promise.resolve(); }
      note = null;
      setStatus('');
      return local.remove(key);
    }
    const now = Date.now();
    const images = [...new Set([...body.matchAll(/data-img="([a-z0-9]+)"/gi)].map((m) => m[1]))];
    note = {
      ...info,
      ...(note || {}),
      id,
      text,
      body,
      bodyWords: countWords(body),
      images,
      collapsed: note?.collapsed || false,
      created: note?.created || now,
      updated: now,
    };
    const p = local.set({ [key]: note });
    p.then(() => { if (!dirty) setStatus('Saved'); });
    return p;
  }

  window.addEventListener('pagehide', () => { if (dirty) save(); });

  // Changes made elsewhere (Scholar card, side panel, another tab, sync).
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    const c = changes[PREFIX + id];
    if (c) {
      const typing = dirty || document.activeElement === summaryEl || document.activeElement === bodyEl;
      if (!c.newValue) {
        if (!typing) { note = null; fill(null); setStatus('Deleted'); }
      } else if (c.newValue.updated !== note?.updated) {
        if (typing) {
          note = { ...c.newValue, text: note?.text, body: note?.body }; // keep metadata fresh; our text wins
        } else {
          const scroll = bodyEl.scrollTop;
          note = c.newValue;
          fill(note);
          bodyEl.scrollTop = scroll;
          setStatus('Updated ' + fmtDate(note.updated));
        }
      }
    }
    // An image arrived (e.g. after Import) that the body was waiting for.
    for (const k of Object.keys(changes)) {
      if (!k.startsWith(IMG) || !changes[k].newValue) continue;
      imgCache.delete(k.slice(IMG.length));
      bodyEl.querySelectorAll(`img[data-img="${CSS.escape(k.slice(IMG.length))}"]`).forEach(loadImg);
    }
  });

  summaryEl.addEventListener('input', () => { autoGrowSummary(); scheduleSave(); });

  function autoGrowSummary() { /* the pane has a fixed height; the textarea scrolls inside it */ }

  // =====================================================================
  // Selection helpers
  // =====================================================================

  const sel = () => window.getSelection();
  const inBody = (n) => !!n && bodyEl.contains(n.nodeType === 3 ? n.parentNode : n);
  const closestIn = (n, s) => {
    const el = n && (n.nodeType === 3 ? n.parentElement : n);
    const hit = el?.closest?.(s);
    return hit && bodyEl.contains(hit) ? hit : null;
  };

  function ensureSel() {
    const s = sel();
    if (s.rangeCount && inBody(s.getRangeAt(0).commonAncestorContainer)) return;
    bodyEl.focus();
    const r = savedRange && inBody(savedRange.commonAncestorContainer) ? savedRange : (() => {
      const x = document.createRange();
      x.selectNodeContents(bodyEl);
      x.collapse(false);
      return x;
    })();
    s.removeAllRanges();
    s.addRange(r);
  }

  function caretAfter(node) {
    const r = document.createRange();
    r.setStartAfter(node);
    r.collapse(true);
    const s = sel();
    s.removeAllRanges();
    s.addRange(r);
  }

  // insertHTML keeps Ctrl+Z working; returns the inserted element marked data-new.
  function insertMarked(html, selector) {
    ensureSel();
    document.execCommand('insertHTML', false, html);
    let el = bodyEl.querySelector(selector);
    if (!el) {
      // Fallback if the browser dropped the element: insert it directly.
      const t = document.createElement('template');
      t.innerHTML = html;
      const frag = t.content;
      el = frag.querySelector(selector);
      const r = sel().getRangeAt(0);
      r.deleteContents();
      r.insertNode(frag);
    }
    el?.removeAttribute('data-new');
    return el;
  }

  // =====================================================================
  // Toolbar
  // =====================================================================

  try { document.execCommand('defaultParagraphSeparator', false, 'p'); } catch {}

  const toolbar = $('toolbar');
  toolbar.addEventListener('mousedown', (e) => {
    if (e.target.closest('button')) e.preventDefault(); // keep the selection in the body
  });
  toolbar.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-cmd]');
    if (b) run(b.dataset.cmd);
  });

  $('block').addEventListener('change', (e) => {
    ensureSel();
    document.execCommand('formatBlock', false, e.target.value);
    bodyEl.focus();
    updateToolbar();
  });

  function run(cmd) {
    ensureSel();
    switch (cmd) {
      case 'highlight': toggleHighlight(); break;
      case 'link': openLinkPop(); break;
      case 'math': insertMath(); break;
      case 'table': insertTable(); break;
      case 'image': $('img-file').click(); break;
      case 'removeFormat':
        document.execCommand('removeFormat');
        document.execCommand('unlink');
        break;
      default: document.execCommand(cmd);
    }
    updateToolbar();
  }

  function toggleHighlight() {
    const v = document.queryCommandValue('backColor') || '';
    const on = /255,\s*245,\s*157/.test(v);
    document.execCommand('styleWithCSS', false, true);
    document.execCommand('hiliteColor', false, on ? 'transparent' : '#fff59d');
    document.execCommand('styleWithCSS', false, false);
  }

  function updateToolbar() {
    if (!inBody(sel().anchorNode)) return;
    for (const b of toolbar.querySelectorAll('button[data-state]')) {
      let on = false;
      try { on = document.queryCommandState(b.dataset.cmd); } catch {}
      b.classList.toggle('on', on);
    }
    const v = (document.queryCommandValue('formatBlock') || 'p').toLowerCase();
    $('block').value = [...$('block').options].some((o) => o.value === v) ? v : 'p';
  }

  // =====================================================================
  // Typing shortcuts:  "# " "## " "### " "- " "* " "1. " "> " "``` "
  // =====================================================================

  const SHORTCUTS = { '#': 'h1', '##': 'h2', '###': 'h3', '-': 'ul', '*': 'ul', '1.': 'ol', '>': 'blockquote', '```': 'pre' };

  function blockOf(n) {
    let el = n.nodeType === 3 ? n.parentElement : n;
    while (el && el !== bodyEl && !/^(P|DIV|H[1-6]|BLOCKQUOTE|LI|PRE)$/.test(el.tagName)) el = el.parentElement;
    return el || bodyEl;
  }

  function tryShortcut(e) {
    const s = sel();
    if (!s.isCollapsed || closestIn(s.anchorNode, 'li, pre, td, th')) return;
    const block = blockOf(s.anchorNode);
    const r = document.createRange();
    r.setStart(block, 0);
    r.setEnd(s.anchorNode, s.anchorOffset);
    const act = SHORTCUTS[r.toString()];
    if (!act) return;
    e.preventDefault();
    s.removeAllRanges();
    s.addRange(r);
    document.execCommand('delete');
    if (act === 'ul') document.execCommand('insertUnorderedList');
    else if (act === 'ol') document.execCommand('insertOrderedList');
    else document.execCommand('formatBlock', false, act);
    updateToolbar();
  }

  // =====================================================================
  // Maths
  // =====================================================================

  const mathHTML = (tex, display) =>
    `<span data-tex="${escAttr(tex)}"${display ? ' data-display="1"' : ''} data-new="1">${escHtml(tex || '∑')}</span>​`;

  function insertMath() {
    const selected = sel().toString().trim();
    const el = insertMarked(mathHTML(selected, false), '[data-new]');
    if (!el) return;
    renderMath(el);
    openMathPop(el, true);
  }

  // Type $x^2$ or $$\sum x$$ and it becomes maths.
  function tryAutoMath() {
    const s = sel();
    if (!s.isCollapsed) return;
    const node = s.anchorNode;
    const off = s.anchorOffset;
    if (node?.nodeType !== 3 || closestIn(node, 'pre, code')) return;
    const before = node.data.slice(0, off);
    let display = true;
    let m = before.match(/\$\$([^$]+)\$\$$/);
    let full = m && m[0];
    if (!m) {
      display = false;
      m = before.match(/(?:^|[^\\$])\$([^$\s](?:[^$]*[^$\s])?)\$$/);
      full = m && m[0].slice(m[0].indexOf('$'));
    }
    if (!m) return;
    const r = document.createRange();
    r.setStart(node, off - full.length);
    r.setEnd(node, off);
    s.removeAllRanges();
    s.addRange(r);
    const el = insertMarked(mathHTML(m[1].trim(), display), '[data-new]');
    if (el) renderMath(el);
    scheduleSave();
  }

  let mathTarget = null;
  let mathIsNew = false;

  function openMathPop(el, isNew = false) {
    closePops();
    mathTarget = el;
    mathIsNew = isNew;
    el.classList.add('sel');
    $('math-src').value = el.getAttribute('data-tex') || '';
    $('math-display').checked = el.getAttribute('data-display') === '1';
    previewMath();
    const pop = $('math-pop');
    pop.hidden = false;
    place(pop, el.getBoundingClientRect());
    $('math-src').focus();
    $('math-src').select();
  }

  function previewMath() {
    const tex = $('math-src').value.trim();
    const out = $('math-preview');
    if (!tex) { out.innerHTML = '<span class="err">Type LaTeX above</span>'; return; }
    try {
      katex.render(tex, out, { displayMode: $('math-display').checked, throwOnError: true });
    } catch (err) {
      out.innerHTML = '';
      const e = document.createElement('span');
      e.className = 'err';
      e.textContent = String(err.message || err).replace(/^KaTeX parse error: /, '');
      out.appendChild(e);
    }
  }

  function finishMath(remove = false) {
    const el = mathTarget;
    if (!el) return;
    mathTarget = null;
    $('math-pop').hidden = true;
    el.classList.remove('sel');
    const tex = $('math-src').value.trim();
    if (remove || !tex) {
      const after = el.nextSibling;
      el.remove();
      if (after?.nodeType === 3 && after.data === '​') after.remove();
    } else {
      el.setAttribute('data-tex', tex);
      if ($('math-display').checked) el.setAttribute('data-display', '1');
      else el.removeAttribute('data-display');
      el.replaceChildren();
      renderMath(el);
      bodyEl.focus();
      caretAfter(el.nextSibling?.nodeType === 3 ? el.nextSibling : el);
    }
    scheduleSave();
  }

  $('math-src').addEventListener('input', previewMath);
  $('math-display').addEventListener('change', previewMath);
  $('math-src').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); finishMath(); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finishMath(mathIsNew && !$('math-src').value.trim()); }
  });
  $('math-done').addEventListener('click', () => finishMath());
  $('math-remove').addEventListener('click', () => finishMath(true));

  // =====================================================================
  // Links
  // =====================================================================

  const linkPop = document.createElement('div');
  linkPop.className = 'pop';
  linkPop.hidden = true;
  linkPop.innerHTML = `
    <input id="link-url" type="url" placeholder="https://…" style="width:100%;padding:6px 8px;border:1px solid #ddd;border-radius:5px;font:inherit;outline:none">
    <div class="pop-row" style="margin-top:8px">
      <span class="spacer"></span>
      <button id="link-remove" type="button">Remove link</button>
      <button id="link-done" type="button" class="primary">Apply</button>
    </div>`;
  document.body.appendChild(linkPop);
  let linkRange = null;

  function openLinkPop() {
    closePops();
    const s = sel();
    linkRange = s.getRangeAt(0).cloneRange();
    const a = closestIn(s.anchorNode, 'a');
    $('link-url').value = a ? a.getAttribute('href') : '';
    linkPop.hidden = false;
    const rect = linkRange.getBoundingClientRect();
    place(linkPop, rect.width || rect.height ? rect : bodyEl.getBoundingClientRect());
    $('link-url').focus();
  }

  function applyLink(remove) {
    linkPop.hidden = true;
    bodyEl.focus();
    const s = sel();
    s.removeAllRanges();
    if (linkRange) s.addRange(linkRange);
    let url = $('link-url').value.trim();
    if (remove || !url) {
      if (closestIn(s.anchorNode, 'a')) {
        const a = closestIn(s.anchorNode, 'a');
        const r = document.createRange();
        r.selectNode(a);
        s.removeAllRanges();
        s.addRange(r);
      }
      document.execCommand('unlink');
      return;
    }
    if (!/^(https?:|mailto:)/i.test(url)) url = 'https://' + url;
    if (s.isCollapsed && !closestIn(s.anchorNode, 'a')) {
      document.execCommand('insertHTML', false, `<a href="${escAttr(url)}">${escHtml($('link-url').value.trim())}</a>`);
    } else {
      document.execCommand('createLink', false, url);
    }
  }

  $('link-url').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); applyLink(false); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); linkPop.hidden = true; bodyEl.focus(); }
  });
  $('link-done').addEventListener('click', () => applyLink(false));
  $('link-remove').addEventListener('click', () => applyLink(true));

  // =====================================================================
  // Tables
  // =====================================================================

  function insertTable() {
    const cols = 3;
    let h = '<table data-new="1"><thead><tr>' + '<th><br></th>'.repeat(cols) + '</tr></thead><tbody>';
    for (let r = 0; r < 2; r++) h += '<tr>' + '<td><br></td>'.repeat(cols) + '</tr>';
    h += '</tbody></table><p><br></p>';
    const t = insertMarked(h, 'table[data-new]');
    const first = t?.querySelector('th, td');
    if (first) caretIn(first);
  }

  function caretIn(cell) {
    const r = document.createRange();
    r.selectNodeContents(cell);
    r.collapse(true);
    const s = sel();
    s.removeAllRanges();
    s.addRange(r);
    bodyEl.focus();
  }

  const newCell = (tag) => { const c = document.createElement(tag); c.appendChild(document.createElement('br')); return c; };
  let curCell = null;

  function tableOp(op) {
    const cell = curCell;
    if (!cell) return;
    const row = cell.parentElement;
    const table = cell.closest('table');
    const idx = [...row.children].indexOf(cell);
    let focus = cell;

    if (op === 'row-above' || op === 'row-below') {
      const inHead = row.parentElement.tagName === 'THEAD';
      const tag = inHead && op === 'row-above' ? 'th' : 'td';
      const nr = document.createElement('tr');
      for (let i = 0; i < row.children.length; i++) nr.appendChild(newCell(tag));
      if (inHead && op === 'row-below') {
        let tb = table.tBodies[0];
        if (!tb) { tb = document.createElement('tbody'); table.appendChild(tb); }
        tb.insertBefore(nr, tb.firstChild);
      } else {
        row.parentElement.insertBefore(nr, op === 'row-above' ? row : row.nextSibling);
      }
      focus = nr.children[idx] || nr.firstChild;
    } else if (op === 'col-left' || op === 'col-right') {
      for (const r of table.rows) {
        const ref = r.children[Math.min(idx, r.children.length - 1)];
        const c = newCell(r.parentElement.tagName === 'THEAD' ? 'th' : 'td');
        r.insertBefore(c, op === 'col-left' ? ref : ref?.nextSibling || null);
        if (r === row) focus = c;
      }
    } else if (op === 'del-row') {
      if (table.rows.length <= 1) { table.remove(); focus = null; } else {
        const rows = [...table.rows];
        const i = rows.indexOf(row);
        row.remove();
        const next = table.rows[Math.min(i, table.rows.length - 1)];
        focus = next?.children[Math.min(idx, next.children.length - 1)];
        if (table.tHead && !table.tHead.rows.length) table.tHead.remove();
      }
    } else if (op === 'del-col') {
      if (row.children.length <= 1) { table.remove(); focus = null; } else {
        for (const r of table.rows) r.children[Math.min(idx, r.children.length - 1)]?.remove();
        focus = row.children[Math.min(idx, row.children.length - 1)];
      }
    } else if (op === 'header') {
      if (table.tHead) {
        let tb = table.tBodies[0];
        if (!tb) { tb = document.createElement('tbody'); table.appendChild(tb); }
        for (const r of [...table.tHead.rows].reverse()) {
          for (const th of [...r.children]) {
            const td = document.createElement('td');
            td.append(...th.childNodes);
            th.replaceWith(td);
          }
          tb.insertBefore(r, tb.firstChild);
        }
        table.tHead.remove();
      } else {
        const first = table.rows[0];
        const thead = table.createTHead();
        for (const td of [...first.children]) {
          const th = document.createElement('th');
          th.append(...td.childNodes);
          td.replaceWith(th);
        }
        thead.appendChild(first);
      }
      focus = null;
    } else if (op === 'del-table') {
      table.remove();
      focus = null;
    }
    hideBars();
    scheduleSave();
    if (focus && focus.isConnected) caretIn(focus);
    else bodyEl.focus();
  }

  $('table-bar').addEventListener('mousedown', (e) => e.preventDefault());
  $('table-bar').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-t]');
    if (b) tableOp(b.dataset.t);
  });

  function moveCell(back) {
    const table = curCell.closest('table');
    const cells = [...table.querySelectorAll('th, td')];
    let i = cells.indexOf(curCell) + (back ? -1 : 1);
    if (i >= cells.length) { tableOp('row-below'); return; }
    if (i < 0) i = 0;
    caretIn(cells[i]);
  }

  // =====================================================================
  // Images
  // =====================================================================

  const newImgId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  function toDataURL(blob) {
    return new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(fr.result);
      fr.onerror = rej;
      fr.readAsDataURL(blob);
    });
  }

  // Shrink big screenshots and store them as WebP.
  async function compress(file) {
    const bmp = await createImageBitmap(file);
    const MAX = 1800;
    const scale = Math.min(1, MAX / Math.max(bmp.width, bmp.height));
    const w = Math.round(bmp.width * scale);
    const h = Math.round(bmp.height * scale);
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    c.getContext('2d').drawImage(bmp, 0, 0, w, h);
    const webp = await new Promise((r) => c.toBlob(r, 'image/webp', 0.9));
    const keepOriginal = scale === 1 && /^image\/(png|jpeg|webp)$/.test(file.type) && file.size <= (webp?.size || Infinity);
    return toDataURL(keepOriginal ? file : webp);
  }

  async function insertImages(files) {
    const imgs = [...files].filter((f) => f.type.startsWith('image/'));
    for (const f of imgs) {
      setStatus('Adding image…');
      try {
        const data = await compress(f);
        const imgId = newImgId();
        await local.set({ [IMG + imgId]: { data, note: id, ts: Date.now() } });
        imgCache.set(imgId, data);
        const el = insertMarked(`<img data-img="${imgId}" src="${data}" data-new="1">`, 'img[data-new]');
        if (el) el.src = data;
      } catch (err) {
        setStatus('Could not add image');
        console.error(err);
      }
    }
    if (imgs.length) scheduleSave();
  }

  $('img-file').addEventListener('change', (e) => {
    insertImages(e.target.files);
    e.target.value = '';
  });

  let curImg = null;
  function selectImg(img) {
    closePops();
    curImg = img;
    img.classList.add('sel');
    const r = document.createRange();
    r.selectNode(img);
    sel().removeAllRanges();
    sel().addRange(r);
    const bar = $('img-bar');
    bar.hidden = false;
    for (const b of bar.querySelectorAll('button')) b.classList.toggle('on', (img.getAttribute('data-size') || '') === b.dataset.size);
    place(bar, img.getBoundingClientRect(), true);
  }

  $('img-bar').addEventListener('mousedown', (e) => e.preventDefault());
  $('img-bar').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-size]');
    if (!b || !curImg) return;
    if (b.dataset.size === 'delete') curImg.remove();
    else if (b.dataset.size) curImg.setAttribute('data-size', b.dataset.size);
    else curImg.removeAttribute('data-size');
    hideBars();
    scheduleSave();
  });

  // =====================================================================
  // Body events
  // =====================================================================

  bodyEl.addEventListener('input', (e) => {
    if (e.inputType === 'insertText' && e.data === '$') tryAutoMath();
    // A table or image that was just deleted takes its tools with it.
    if ((curCell && !curCell.isConnected) || (curImg && !curImg.isConnected)) hideBars();
    scheduleSave();
  });

  bodyEl.addEventListener('keydown', (e) => {
    if (e.key === ' ' && !e.ctrlKey && !e.metaKey) tryShortcut(e);
    if (e.key === 'Tab' && curCell) { e.preventDefault(); moveCell(e.shiftKey); }
  });

  bodyEl.addEventListener('click', (e) => {
    const m = e.target.closest('[data-tex]');
    if (m && bodyEl.contains(m)) { openMathPop(m); return; }
    if (e.target.tagName === 'IMG' && !e.target.classList.contains('missing')) { selectImg(e.target); return; }
    const a = e.target.closest('a[href]');
    if (a && (e.ctrlKey || e.metaKey)) { e.preventDefault(); window.open(a.href, '_blank', 'noopener'); }
  });

  bodyEl.addEventListener('paste', (e) => {
    const dt = e.clipboardData;
    const files = [...(dt?.files || [])].filter((f) => f.type.startsWith('image/'));
    if (files.length) { e.preventDefault(); insertImages(files); return; }
    const html = dt?.getData('text/html');
    if (html && !closestIn(sel().anchorNode, 'pre')) {
      e.preventDefault();
      document.execCommand('insertHTML', false, sanitize(html));
      hydrate();
      scheduleSave();
    }
    // plain text: the browser's default paste is fine
  });

  bodyEl.addEventListener('dragover', (e) => {
    if ([...(e.dataTransfer?.items || [])].some((i) => i.kind === 'file')) e.preventDefault();
  });
  bodyEl.addEventListener('drop', (e) => {
    const files = [...(e.dataTransfer?.files || [])].filter((f) => f.type.startsWith('image/'));
    if (!files.length) return;
    e.preventDefault();
    const r = document.caretRangeFromPoint?.(e.clientX, e.clientY);
    if (r) { sel().removeAllRanges(); sel().addRange(r); }
    insertImages(files);
  });

  document.addEventListener('selectionchange', () => {
    const s = sel();
    if (!s.rangeCount || !inBody(s.anchorNode)) return;
    savedRange = s.getRangeAt(0).cloneRange();
    updateToolbar();

    // Table tools follow the caret.
    const cell = closestIn(s.anchorNode, 'td, th');
    if (cell !== curCell) {
      curCell?.classList.remove('cur');
      curCell = cell;
      if (cell) {
        cell.classList.add('cur');
        const bar = $('table-bar');
        bar.hidden = false;
        place(bar, cell.closest('table').getBoundingClientRect(), false, true);
      } else {
        $('table-bar').hidden = true;
      }
    }
    if (curImg && !(s.anchorNode === curImg.parentNode && s.getRangeAt(0).toString() === '')) {
      // keep the image bar only while the image itself is selected
      const r = s.getRangeAt(0);
      if (!(r.startContainer === curImg.parentNode && r.endOffset - r.startOffset === 1)) {
        curImg.classList.remove('sel');
        curImg = null;
        $('img-bar').hidden = true;
      }
    }
  });

  // =====================================================================
  // Floating UI helpers
  // =====================================================================

  // Position a floating element near `rect` (below by default; `above` for bars over tables).
  function place(el, rect, below = true, above = false) {
    const pad = 8;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    let top = above ? rect.top - h - 6 : rect.bottom + 6;
    if (above && top < pad) top = rect.bottom + 6;
    if (!above && top + h > innerHeight - pad) top = Math.max(pad, rect.top - h - 6);
    const left = Math.min(Math.max(pad, rect.left), innerWidth - w - pad);
    el.style.top = top + 'px';
    el.style.left = left + 'px';
  }

  function hideBars() {
    $('table-bar').hidden = true;
    $('img-bar').hidden = true;
    curImg?.classList.remove('sel');
    curImg = null;
    curCell?.classList.remove('cur');
    curCell = null;
  }

  function closePops() {
    if (mathTarget) finishMath(mathIsNew && !$('math-src').value.trim());
    linkPop.hidden = true;
  }

  document.addEventListener('mousedown', (e) => {
    if (mathTarget && !$('math-pop').contains(e.target) && !mathTarget.contains(e.target)) finishMath();
    if (!linkPop.hidden && !linkPop.contains(e.target)) linkPop.hidden = true;
  });
  bodyEl.addEventListener('scroll', hideBars);
  window.addEventListener('resize', hideBars);

  // =====================================================================
  // Split between summary and notes
  // =====================================================================

  const pane = $('summary-pane');
  const splitter = $('splitter');
  local.get('editorSplit').then(({ editorSplit }) => {
    const f = editorSplit?.[layout];
    if (f) pane.style.height = Math.round(f * 100) + '%';
  });
  splitter.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    splitter.setPointerCapture(e.pointerId);
    document.body.classList.add('dragging');
    const startY = e.clientY;
    const startH = pane.offsetHeight;
    const total = $('split').clientHeight;
    const move = (ev) => {
      const h = Math.min(Math.max(startH + ev.clientY - startY, 70), total - 160);
      pane.style.height = h + 'px';
    };
    const up = async () => {
      splitter.removeEventListener('pointermove', move);
      splitter.removeEventListener('pointerup', up);
      document.body.classList.remove('dragging');
      const { editorSplit = {} } = await local.get('editorSplit');
      editorSplit[layout] = pane.offsetHeight / total;
      pane.style.height = Math.round(editorSplit[layout] * 100) + '%';
      local.set({ editorSplit });
    };
    splitter.addEventListener('pointermove', move);
    splitter.addEventListener('pointerup', up);
  });

  // =====================================================================
  // Header actions, closing, keyboard
  // =====================================================================

  async function requestClose() {
    closePops();
    await save();
    parent.postMessage({ type: 'gsn-editor-close' }, '*');
  }

  window.addEventListener('message', (e) => {
    if (e.source === parent && e.data?.type === 'gsn-request-close') requestClose();
  });

  $('close').addEventListener('click', requestClose);

  $('open-tab').addEventListener('click', async () => {
    await save();
    const q = new URLSearchParams({ id, layout: 'tab', info: JSON.stringify(info) });
    chrome.tabs.create({ url: chrome.runtime.getURL('editor.html') + '?' + q });
    if (layout === 'modal') requestClose();
  });

  let delArmed = null;
  $('delete').addEventListener('click', async () => {
    const btn = $('delete');
    if (!note && !summaryEl.value.trim() && isBodyEmpty()) return;
    if (!delArmed) {
      btn.textContent = 'Delete?';
      btn.style.width = 'auto';
      delArmed = setTimeout(() => { delArmed = null; btn.textContent = '🗑'; btn.style.width = ''; }, 3000);
      return;
    }
    clearTimeout(delArmed);
    delArmed = null;
    btn.textContent = '🗑';
    btn.style.width = '';
    clearTimeout(saveTimer);
    dirty = false;
    const imgs = [...bodyEl.querySelectorAll('img[data-img]')].map((i) => IMG + i.getAttribute('data-img'));
    note = null;
    await local.remove([PREFIX + id, ...imgs]);
    if (layout === 'modal') parent.postMessage({ type: 'gsn-editor-close' }, '*');
    else { fill(null); setStatus('Deleted'); }
  });

  document.addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase();
    if (e.key === 'Escape') {
      if (mathTarget || !linkPop.hidden) { closePops(); return; }
      if (!$('table-bar').hidden || !$('img-bar').hidden) { hideBars(); return; }
      if (layout === 'modal') { e.preventDefault(); requestClose(); }
    }
    if ((e.ctrlKey || e.metaKey) && k === 's') { e.preventDefault(); save(); }
    if ((e.ctrlKey || e.metaKey) && k === 'k' && document.activeElement === bodyEl) { e.preventDefault(); run('link'); }
  });

  // =====================================================================
  // Start
  // =====================================================================

  if (!id) {
    document.body.textContent = 'No paper selected.';
    return;
  }

  load().then(() => {
    const focus = params.get('focus');
    if (focus === 'none') return;
    if (focus === 'summary' || (focus !== 'body' && !summaryEl.value.trim())) {
      summaryEl.focus();
      summaryEl.setSelectionRange(summaryEl.value.length, summaryEl.value.length);
    } else if (focus) {
      bodyEl.focus();
      const r = document.createRange();
      r.selectNodeContents(bodyEl);
      r.collapse(false);
      sel().removeAllRanges();
      sel().addRange(r);
    }
  });

  // Exposed for tests.
  self.__marginaliaEditor = { sanitize, countWords };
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
