// Marginalia — full-note editor
// One page, used three ways (?layout=):
//   modal  inside an overlay on the Scholar page
//   panel  inside the side panel
//   tab    in its own browser tab
// Top: summary (shown on the Scholar card): bold, italic, underline, lists. Bottom: rich notes.
//
// Stored note: { id, title, authors, url, scholarUrl, text (summary as plain text),
//                textHtml (summary as clean HTML), body (clean HTML),
//                bodyWords, collapsed, created, updated }
// Sketches live inside the body as <span data-sketch="…">: only the pen strokes,
// packed small, so they sync with the rest of the note.
(() => {
  'use strict';

  const PREFIX = 'note:';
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

  // =====================================================================
  // Sketch format. data-sketch holds numbers written as base-64 varints
  // (5 bits per character, the 6th bit says "more follows"):
  //   header [version=1, width, height]
  //   then, after each '.', one stroke [colour, width, x0, y0, dx1, dy1, …]
  // in canvas units, with the deltas zigzag-coded so small moves take 1 character.
  // =====================================================================

  const SK_W = 600;
  const SK_COLORS = ['#222222', '#d32f2f', '#1e63d6', '#2e7d32', '#ef6c00', '#fdd835'];
  const SK_HILITE = 5;                  // the yellow is a see-through highlighter
  const SK_WIDTHS = [2, 4, 8];
  const SK_MAX = 12000;                 // characters (= bytes) per sketch
  const SK_ATTR_MAX = 20000;            // what the sanitizer accepts
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const zz = (n) => (n >= 0 ? n * 2 : -n * 2 - 1);
  const unzz = (z) => (z % 2 ? -(z + 1) / 2 : z / 2);

  function putNum(out, v) {
    do {
      const d = v % 32;
      v = Math.floor(v / 32);
      out.push(B64[d + (v > 0 ? 32 : 0)]);
    } while (v > 0);
  }

  function readNums(s) {
    const out = [];
    let v = 0;
    let mul = 1;
    for (const ch of s) {
      const i = B64.indexOf(ch);
      if (i < 0 || mul > 2 ** 30) throw new Error('bad sketch');
      v += (i % 32) * mul;
      if (i >= 32) mul *= 32;
      else { out.push(v); v = 0; mul = 1; }
    }
    if (mul !== 1) throw new Error('bad sketch');
    return out;
  }

  function encodeSketch(sk) {
    const head = [];
    [1, sk.w, sk.h].forEach((n) => putNum(head, n));
    let s = head.join('');
    for (const st of sk.strokes) {
      const o = [];
      let [px, py] = st.pts[0];
      [st.c, st.w, px, py].forEach((n) => putNum(o, n));
      for (let i = 1; i < st.pts.length; i++) {
        const [x, y] = st.pts[i];
        putNum(o, zz(x - px));
        putNum(o, zz(y - py));
        px = x;
        py = y;
      }
      s += '.' + o.join('');
    }
    return s;
  }

  // Returns { w, h, strokes: [{ c, w, pts: [[x, y], …] }] }, or null if it isn't a valid sketch.
  function decodeSketch(s) {
    if (typeof s !== 'string' || s.length > SK_ATTR_MAX || !/^[A-Za-z0-9_.-]+$/.test(s)) return null;
    try {
      const [head, ...parts] = s.split('.');
      const [v, w, h] = readNums(head);
      if (v !== 1 || !(w >= 50 && w <= 2000) || !(h >= 50 && h <= 2000)) return null;
      const strokes = parts.map((p) => {
        const n = readNums(p);
        if (n.length < 4 || n.length % 2 || n[0] >= SK_COLORS.length || n[1] < 1 || n[1] > 40) throw new Error('bad stroke');
        const pts = [[n[2], n[3]]];
        for (let i = 4; i < n.length; i += 2) {
          const [x, y] = pts[pts.length - 1];
          pts.push([x + unzz(n[i]), y + unzz(n[i + 1])]);
        }
        return { c: n[0], w: n[1], pts };
      });
      return { w, h, strokes };
    } catch {
      return null;
    }
  }

  const strokeWidth = (st) => (st.c === SK_HILITE ? st.w * 3 : st.w);

  // A smooth SVG path through the points (also used on the canvas via Path2D).
  function strokePath(pts) {
    const f = (n) => Math.round(n * 10) / 10;
    const [x0, y0] = pts[0];
    if (pts.length === 1) return `M${f(x0)} ${f(y0)}l0.01 0`; // a dot
    let d = `M${f(x0)} ${f(y0)}`;
    for (let i = 1; i < pts.length - 1; i++) {
      const [x, y] = pts[i];
      const [nx, ny] = pts[i + 1];
      d += `Q${f(x)} ${f(y)} ${f((x + nx) / 2)} ${f((y + ny) / 2)}`;
    }
    const [xl, yl] = pts[pts.length - 1];
    return d + `L${f(xl)} ${f(yl)}`;
  }

  // =====================================================================
  // Sanitising: everything that becomes HTML goes through here. Only an
  // allow-list of tags/attributes survives; scripts, handlers, styles etc. go.
  // =====================================================================

  const DROP = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'FRAME', 'OBJECT', 'EMBED', 'NOSCRIPT', 'TEMPLATE',
    'HEAD', 'TITLE', 'META', 'LINK', 'BASE', 'SVG', 'MATH', 'FORM', 'INPUT', 'BUTTON', 'SELECT',
    'TEXTAREA', 'OPTION', 'CANVAS', 'VIDEO', 'AUDIO', 'SOURCE', 'TRACK', 'PICTURE', 'MAP', 'AREA', 'IMG']);
  const MAP = {
    B: 'b', STRONG: 'b', I: 'i', EM: 'i', U: 'u', INS: 'u', S: 's', STRIKE: 's', DEL: 's',
    H1: 'h1', H2: 'h2', H3: 'h3', H4: 'h3', H5: 'h3', H6: 'h3',
    P: 'p', DIV: 'div', BR: 'br', HR: 'hr', UL: 'ul', OL: 'ol', LI: 'li',
    BLOCKQUOTE: 'blockquote', PRE: 'pre', CODE: 'code', KBD: 'code', A: 'a', MARK: 'mark',
    SPAN: 'span', SUB: 'sub', SUP: 'sup',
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

      // Sketch: keep only the stroke data (checked); it's redrawn on load.
      if (node.hasAttribute('data-sketch')) {
        const data = node.getAttribute('data-sketch');
        if (decodeSketch(data)) {
          const s = document.createElement('span');
          s.setAttribute('data-sketch', data);
          dest.appendChild(s);
        }
        continue;
      }

      let name = MAP[tag];
      if (!name) { clean(node, dest); continue; } // unknown wrapper: keep its contents

      const style = (node.getAttribute('style') || '').toLowerCase();

      // Google Docs wraps whole pastes in <b style="font-weight:normal">.
      if (name === 'b' && /font-weight\s*:\s*(normal|[1-5]00)\b/.test(style)) { clean(node, dest); continue; }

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

  // ---------- Summary: a small subset (bold, italic, underline, lists, line breaks) ----------

  const S_MAP = { B: 'b', STRONG: 'b', I: 'i', EM: 'i', U: 'u', INS: 'u', UL: 'ul', OL: 'ol', LI: 'li', BR: 'br', P: 'p', DIV: 'p' };
  const S_BLOCK = /^(P|DIV|H[1-6]|BLOCKQUOTE|PRE|TR|TABLE)$/;

  function sanitizeSummary(html) {
    const doc = new DOMParser().parseFromString('<body>' + (html || '') + '</body>', 'text/html');
    const out = document.createElement('div');
    cleanSummary(doc.body, out);
    return out.innerHTML;
  }

  function cleanSummary(src, dest) {
    for (const node of src.childNodes) {
      if (node.nodeType === 3) {
        const t = node.data.replace(/​/g, '');
        if (t) dest.appendChild(document.createTextNode(t));
        continue;
      }
      if (node.nodeType !== 1) continue;
      const tag = node.tagName.toUpperCase();
      if (DROP.has(tag)) continue;
      if (node.hasAttribute('data-tex')) { dest.appendChild(document.createTextNode(node.getAttribute('data-tex'))); continue; }
      if (node.hasAttribute('data-sketch')) continue;
      const style = (node.getAttribute('style') || '').toLowerCase();
      let name = S_MAP[tag] || (S_BLOCK.test(tag) ? 'p' : null);
      if (name === 'b' && /font-weight\s*:\s*(normal|[1-5]00)\b/.test(style)) name = null; // Google Docs wrapper
      // Inline styles (pasted from Docs/Word) become tags.
      let target = dest;
      const wraps = [];
      if (/font-weight\s*:\s*(bold|[6-9]00)/.test(style) && name !== 'b') wraps.push('b');
      if (/font-style\s*:\s*italic/.test(style) && name !== 'i') wraps.push('i');
      if (/text-decoration[^;]*underline/.test(style) && name !== 'u') wraps.push('u');
      if (name) wraps.unshift(name);
      for (const w of wraps) {
        const el = document.createElement(w);
        target.appendChild(el);
        target = el;
      }
      if (name !== 'br') cleanSummary(node, target);
    }
  }

  // Plain text of a summary (for search, and for older versions of the extension):
  // one line per paragraph or list item, list items starting with "• ".
  function summaryPlain(html) {
    const doc = new DOMParser().parseFromString('<body>' + (html || '') + '</body>', 'text/html');
    let out = '';
    const nl = () => { if (out && !out.endsWith('\n')) out += '\n'; };
    (function walk(el) {
      for (const n of el.childNodes) {
        if (n.nodeType === 3) { out += n.data; continue; }
        if (n.nodeType !== 1) continue;
        const t = n.tagName;
        if (t === 'BR') { out += '\n'; continue; }
        const block = /^(P|DIV|UL|OL|LI)$/.test(t);
        if (block) nl();
        if (t === 'LI') out += (n.parentElement?.tagName === 'OL' ? [...n.parentElement.children].indexOf(n) + 1 + '. ' : '• ');
        walk(n);
        if (block) nl();
      }
    })(doc.body);
    return out.replace(/[ \t]+\n/g, '\n').replace(/\n+$/, '');
  }

  const plainToHtml = (t) => escHtml(t || '').replace(/\n/g, '<br>');

  // The formatted summary, unless an older version of the extension (on another
  // computer) has since changed the plain text without it.
  function summaryHtmlOf(n) {
    if (!n?.textHtml) return plainToHtml(n?.text);
    const norm = (s) => s.replace(/^\s*\d+\.\s/gm, '').replace(/[\s•]+/g, '');
    const fromHtml = new DOMParser().parseFromString(n.textHtml, 'text/html').body.textContent || '';
    return norm(fromHtml) === norm(n.text || '') ? sanitizeSummary(n.textHtml) : plainToHtml(n.text);
  }

  function countWords(html) {
    // Space out block ends so "<p>a</p><p>b</p>" counts as two words.
    const spaced = (html || '').replace(/<\/(p|div|h[1-6]|li|blockquote|pre|td|th|tr)>|<br\s*\/?>/gi, ' $&');
    const text = new DOMParser().parseFromString(spaced, 'text/html').body.textContent || '';
    return (text.match(/\S+/g) || []).length;
  }

  // =====================================================================
  // Rendering stored HTML (maths + sketches)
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

  // Draw a sketch element's strokes as SVG (built from numbers only, never from markup).
  function renderSketch(el) {
    el.removeAttribute('data-new');
    el.contentEditable = 'false';
    const sk = decodeSketch(el.getAttribute('data-sketch'));
    el.replaceChildren();
    el.classList.toggle('broken', !sk);
    if (!sk) return;
    el.title = 'Click to edit the sketch';
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${sk.w} ${sk.h}`);
    for (const st of sk.strokes) {
      const p = document.createElementNS(NS, 'path');
      p.setAttribute('d', strokePath(st.pts));
      p.setAttribute('fill', 'none');
      p.setAttribute('stroke', SK_COLORS[st.c]);
      p.setAttribute('stroke-width', strokeWidth(st));
      p.setAttribute('stroke-linecap', 'round');
      p.setAttribute('stroke-linejoin', 'round');
      if (st.c === SK_HILITE) p.setAttribute('stroke-opacity', '0.4');
      svg.appendChild(p);
    }
    el.appendChild(svg);
  }

  function hydrate(root = bodyEl) {
    root.querySelectorAll('[data-tex]').forEach((m) => { if (!m.querySelector('.katex')) renderMath(m); });
    root.querySelectorAll('[data-sketch]').forEach((s) => { if (!s.querySelector('svg')) renderSketch(s); });
  }

  // =====================================================================
  // Load / save
  // =====================================================================

  const isBodyEmpty = () =>
    !bodyEl.textContent.replace(/​/g, '').trim() && !bodyEl.querySelector('[data-sketch], [data-tex], table, hr');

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
    const sketches = [...bodyEl.querySelectorAll('[data-sketch]')];
    const bytes = sketches.reduce((t, s) => t + (s.getAttribute('data-sketch')?.length || 0), 0);
    $('sketch-info').textContent = sketches.length
      ? `${sketches.length} sketch${sketches.length === 1 ? '' : 'es'} · ${(bytes / 1024).toFixed(1)} KB`
      : '';
  }

  function fill(n) {
    summaryEl.innerHTML = summaryHtmlOf(n);
    updateSummaryEmpty();
    updateSummaryCount();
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
    const textHtml = isSummaryEmpty() ? '' : sanitizeSummary(summaryEl.innerHTML).trim();
    const text = summaryPlain(textHtml);
    const body = isBodyEmpty() ? '' : sanitize(bodyEl.innerHTML).trim();

    if (!text.trim() && !body) {
      if (!note) { setStatus(''); return Promise.resolve(); }
      note = null;
      setStatus('');
      return local.remove(key);
    }
    const now = Date.now();
    note = {
      ...info,
      ...(note || {}),
      id,
      text,
      textHtml,
      body,
      bodyWords: countWords(body),
      collapsed: note?.collapsed || false,
      created: note?.created || now,
      updated: now,
    };
    delete note.images; // from versions that stored images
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
          note = { ...c.newValue, text: note?.text, textHtml: note?.textHtml, body: note?.body }; // keep metadata fresh; our text wins
        } else {
          const scroll = bodyEl.scrollTop;
          note = c.newValue;
          fill(note);
          bodyEl.scrollTop = scroll;
          setStatus('Updated ' + fmtDate(note.updated));
        }
      }
    }
  });

  // =====================================================================
  // Summary box
  // =====================================================================

  function isSummaryEmpty() { return !summaryEl.textContent.replace(/​/g, '').trim(); }

  // The summary sits beside the paper on the Scholar page, so keep it short
  // enough to fit beside one result: at most S_MAX_CHARS characters on
  // S_MAX_LINES lines (paragraphs, list items or line breaks).
  const S_MAX_CHARS = 300;
  const S_MAX_LINES = 4;
  const sCount = $('s-count');

  function summaryStats() {
    if (isSummaryEmpty()) return { chars: 0, lines: 0 };
    const plain = summaryPlain(sanitizeSummary(summaryEl.innerHTML));
    const lines = plain.split('\n');
    // Bullets and numbers are added by the list, not typed, so they don't count.
    const chars = lines.reduce((t, l) => t + l.replace(/^(• |\d+\. )/, '').length, 0);
    return { chars, lines: lines.length };
  }

  function updateSummaryCount() {
    const { chars, lines } = summaryStats();
    const over = chars > S_MAX_CHARS || lines > S_MAX_LINES;
    sCount.textContent = `${chars}/${S_MAX_CHARS}` + (lines > S_MAX_LINES ? ` · ${lines}/${S_MAX_LINES} lines` : '');
    sCount.title = over
      ? 'Too long to fit beside the paper on the Scholar page: shorten it, or put the rest in the notes below.'
      : `Up to ${S_MAX_CHARS} characters on ${S_MAX_LINES} lines, so it fits beside the paper.`;
    sCount.classList.toggle('over', over);
    sCount.classList.toggle('near', !over && (chars > S_MAX_CHARS - 30 || lines === S_MAX_LINES));
  }

  // Characters currently selected inside the summary (replaced by what is typed).
  function selectedChars() {
    const s = sel();
    return s.rangeCount && inSummary(s.anchorNode) ? s.toString().replace(/\n/g, '').length : 0;
  }

  // Refuse typing that would take the summary past the cap. Deleting always works.
  summaryEl.addEventListener('beforeinput', (e) => {
    const t = e.inputType;
    if (!t.startsWith('insert') || t === 'insertFromPaste' || e.isComposing) return;
    const { chars, lines } = summaryStats();
    const newLine = t === 'insertParagraph' || t === 'insertLineBreak' ||
      t === 'insertUnorderedList' || t === 'insertOrderedList';
    if (newLine && lines >= S_MAX_LINES) { e.preventDefault(); flashCount(); return; }
    const added = (e.data || e.dataTransfer?.getData('text/plain') || '').length;
    if (added && chars - selectedChars() + added > S_MAX_CHARS) { e.preventDefault(); flashCount(); }
  });

  let flashTimer = 0;
  function flashCount() {
    sCount.classList.add('over');
    clearTimeout(flashTimer);
    flashTimer = setTimeout(updateSummaryCount, 600);
  }

  function updateSummaryEmpty() {
    const empty = isSummaryEmpty() && !summaryEl.querySelector('li');
    // An emptied box can keep a stray <br>; clear it so the placeholder shows.
    if (empty && document.activeElement !== summaryEl && summaryEl.innerHTML) summaryEl.innerHTML = '';
    summaryEl.classList.toggle('empty', empty);
  }

  const inSummary = (n) => !!n && summaryEl.contains(n.nodeType === 3 ? n.parentNode : n);
  const sToolbar = $('s-toolbar');

  function updateSummaryToolbar() {
    if (!inSummary(sel().anchorNode)) return;
    for (const b of sToolbar.querySelectorAll('button[data-scmd]')) {
      let on = false;
      try { on = document.queryCommandState(b.dataset.scmd); } catch {}
      b.classList.toggle('on', on);
    }
  }

  sToolbar.addEventListener('mousedown', (e) => {
    if (e.target.closest('button')) e.preventDefault(); // keep the selection in the summary
  });
  sToolbar.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-scmd]');
    if (!b) return;
    if (!inSummary(sel().anchorNode)) {
      summaryEl.focus();
      const r = document.createRange();
      r.selectNodeContents(summaryEl);
      r.collapse(false);
      sel().removeAllRanges();
      sel().addRange(r);
    }
    document.execCommand(b.dataset.scmd);
    updateSummaryEmpty();
    updateSummaryCount();
    updateSummaryToolbar();
    scheduleSave();
  });

  summaryEl.addEventListener('input', () => { updateSummaryEmpty(); updateSummaryCount(); scheduleSave(); });
  summaryEl.addEventListener('blur', updateSummaryEmpty);
  document.addEventListener('selectionchange', updateSummaryToolbar);

  // "- " or "* " at the start of a line starts a bulleted list, "1. " a numbered one.
  summaryEl.addEventListener('keydown', (e) => {
    if (e.key !== ' ' || e.ctrlKey || e.metaKey) return;
    const s = sel();
    if (!s.isCollapsed || !inSummary(s.anchorNode)) return;
    let block = s.anchorNode.nodeType === 3 ? s.anchorNode.parentElement : s.anchorNode;
    if (block.closest('li')) return;
    while (block !== summaryEl && !/^(P|DIV)$/.test(block.tagName)) block = block.parentElement;
    const r = document.createRange();
    r.setStart(block, 0);
    r.setEnd(s.anchorNode, s.anchorOffset);
    // Lines split by <br>: only the text after the last break before the caret counts.
    const brs = [...block.querySelectorAll('br')].filter((b) => r.intersectsNode(b));
    if (brs.length) r.setStartAfter(brs[brs.length - 1]);
    const typed = r.toString();
    const act = typed === '-' || typed === '*' ? 'insertUnorderedList' : typed === '1.' ? 'insertOrderedList' : null;
    if (!act) return;
    e.preventDefault();
    s.removeAllRanges();
    s.addRange(r);
    document.execCommand('delete');
    document.execCommand(act);
    updateSummaryEmpty();
    updateSummaryCount();
    updateSummaryToolbar();
  });

  summaryEl.addEventListener('paste', (e) => {
    const dt = e.clipboardData;
    const html = dt?.getData('text/html');
    const text = dt?.getData('text/plain');
    e.preventDefault();
    const { chars, lines } = summaryStats();
    const roomChars = S_MAX_CHARS - chars + selectedChars();
    const roomLines = S_MAX_LINES - Math.max(lines, 1);
    const pasted = html ? summaryPlain(sanitizeSummary(html)) : (text || '').replace(/\r\n?/g, '\n');
    const fits = pasted.replace(/\n/g, '').length <= roomChars && (pasted.match(/\n/g) || []).length <= roomLines;
    if (html && fits) document.execCommand('insertHTML', false, sanitizeSummary(html));
    else if (pasted && fits) document.execCommand('insertHTML', false, plainToHtml(pasted));
    else if (pasted) {
      // Too long: paste the part that fits, as plain text.
      let out = '', used = 0, nl = 0;
      for (const ch of pasted) {
        if (ch === '\n') { if (nl >= roomLines) break; nl++; out += ch; continue; }
        if (used >= roomChars) break;
        used++; out += ch;
      }
      if (out.trim()) document.execCommand('insertHTML', false, plainToHtml(out.replace(/\s+$/, '')));
      flashCount();
      setStatus('Summary is capped at ' + S_MAX_CHARS + ' characters: put the rest in the notes below');
    }
    else if ([...(dt?.files || [])].length) setStatus('Images aren’t supported in the summary');
  });
  summaryEl.addEventListener('drop', (e) => {
    if ((e.dataTransfer?.files || []).length) e.preventDefault();
  });

  function autoGrowSummary() { /* the pane has a fixed height; the box scrolls inside it */ }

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
      case 'sketch': openSketch(null); break;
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
  // Sketch pad
  // =====================================================================

  const pad = $('sketch-pad');
  const cv = $('sk-canvas');
  const ctx = cv.getContext('2d');
  let sk = null;            // { w, h, strokes } being edited
  let skTarget = null;      // the sketch element being edited, or null for a new one
  let skRange = null;       // where a new sketch goes
  let skColor = 0;
  let skWidth = 1;          // index into SK_WIDTHS
  let skErase = false;
  let skUndo = [];
  let skRedo = [];
  let drawing = null;       // stroke in progress
  let erasing = false;
  let erasedThisDrag = false;

  SK_COLORS.forEach((c, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sk-color';
    b.style.background = c;
    b.dataset.c = i;
    b.title = i === SK_HILITE ? 'Highlighter' : 'Pen';
    $('sk-colors').appendChild(b);
  });
  SK_WIDTHS.forEach((w, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.w = i;
    b.title = ['Thin', 'Medium', 'Thick'][i];
    const dot = document.createElement('span');
    dot.className = 'sk-dot';
    dot.style.width = dot.style.height = w + 2 + 'px';
    b.appendChild(dot);
    $('sk-widths').appendChild(b);
  });

  function setTool() {
    for (const b of $('sk-colors').children) b.classList.toggle('on', !skErase && +b.dataset.c === skColor);
    for (const b of $('sk-widths').children) b.classList.toggle('on', +b.dataset.w === skWidth);
    $('sk-eraser').classList.toggle('on', skErase);
    cv.classList.toggle('erase', skErase);
  }

  $('sk-colors').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    skColor = +b.dataset.c;
    skErase = false;
    setTool();
  });
  $('sk-widths').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    skWidth = +b.dataset.w;
    skErase = false;
    setTool();
  });
  $('sk-eraser').addEventListener('click', () => { skErase = !skErase; setTool(); });

  function openSketch(el) {
    closePops();
    hideBars();
    skTarget = el;
    const s = sel();
    skRange = s.rangeCount && inBody(s.getRangeAt(0).commonAncestorContainer) ? s.getRangeAt(0).cloneRange()
      : savedRange?.cloneRange() || null;
    const old = el && decodeSketch(el.getAttribute('data-sketch'));
    sk = old ? { ...old, strokes: old.strokes.slice() } : { w: SK_W, h: 360, strokes: [] };
    skUndo = [];
    skRedo = [];
    drawing = null;
    const hSel = $('sk-height');
    if (![...hSel.options].some((o) => +o.value === sk.h)) hSel.add(new Option(sk.h + ' px', sk.h));
    hSel.value = String(sk.h);
    $('sk-remove').hidden = !el;
    pad.hidden = false;
    setTool();
    fitCanvas();
  }

  // Size the canvas to fit the window, keeping the sketch's proportions.
  function fitCanvas() {
    if (pad.hidden) return;
    const box = pad.querySelector('.sk-box');
    const stage = cv.parentElement;
    const others = box.offsetHeight - stage.offsetHeight;
    const availW = stage.clientWidth;
    const availH = Math.max(120, innerHeight - 16 - others);
    const cssW = Math.floor(Math.min(availW - 2, availH * sk.w / sk.h));
    const cssH = Math.round(cssW * sk.h / sk.w);
    const dpr = devicePixelRatio || 1;
    cv.style.width = cssW + 'px';
    cv.style.height = cssH + 'px';
    cv.width = Math.round(cssW * dpr);
    cv.height = Math.round(cssH * dpr);
    redraw();
  }

  function redraw() {
    const k = cv.width / sk.w;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cv.width, cv.height);
    ctx.setTransform(k, 0, 0, k, 0, 0);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const st of drawing ? [...sk.strokes, drawing] : sk.strokes) {
      ctx.strokeStyle = SK_COLORS[st.c];
      ctx.lineWidth = strokeWidth(st);
      ctx.globalAlpha = st.c === SK_HILITE ? 0.4 : 1;
      ctx.stroke(new Path2D(strokePath(st.pts)));
    }
    ctx.globalAlpha = 1;
    if (!drawing) updatePadState();
  }

  function updatePadState() {
    const n = sk.strokes.length ? encodeSketch(sk).length : 0;
    const over = n > SK_MAX;
    const size = $('sk-size');
    size.textContent = n ? `${(n / 1024).toFixed(1)} KB` + (over ? ` · too big to sync (max ${SK_MAX / 1000} KB): erase or undo some strokes` : '') : '';
    size.title = 'Sketches sync with your notes; Chrome sync holds about 100 KB in total.';
    size.classList.toggle('warn', n > SK_MAX * 0.8);
    $('sk-done').disabled = over;
    $('sk-undo').disabled = !skUndo.length;
    $('sk-redo').disabled = !skRedo.length;
    $('sk-clear').disabled = !sk.strokes.length;
  }

  function pushUndo() {
    skUndo.push(sk.strokes.slice());
    if (skUndo.length > 200) skUndo.shift();
    skRedo = [];
  }
  function undoSketch() {
    if (!skUndo.length) return;
    skRedo.push(sk.strokes);
    sk.strokes = skUndo.pop();
    redraw();
  }
  function redoSketch() {
    if (!skRedo.length) return;
    skUndo.push(sk.strokes);
    sk.strokes = skRedo.pop();
    redraw();
  }
  $('sk-undo').addEventListener('click', undoSketch);
  $('sk-redo').addEventListener('click', redoSketch);
  $('sk-clear').addEventListener('click', () => {
    if (!sk.strokes.length) return;
    pushUndo();
    sk.strokes = [];
    redraw();
  });

  $('sk-height').addEventListener('change', (e) => {
    const h = +e.target.value;
    let maxY = 0;
    for (const st of sk.strokes) for (const p of st.pts) maxY = Math.max(maxY, p[1]);
    if (maxY > h) {
      e.target.value = String(sk.h);
      $('sk-size').textContent = 'Erase the lower part of the sketch first';
      $('sk-size').classList.add('warn');
      return;
    }
    sk.h = h;
    fitCanvas();
  });

  // Pointer position in sketch units.
  function padPoint(e) {
    const r = cv.getBoundingClientRect();
    const x = ((e.clientX - r.left) / r.width) * sk.w;
    const y = ((e.clientY - r.top) / r.height) * sk.h;
    return [Math.min(Math.max(x, 0), sk.w), Math.min(Math.max(y, 0), sk.h)];
  }

  function segDist(p, a, b) {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = dx * dx + dy * dy;
    const t = len ? Math.min(1, Math.max(0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len)) : 0;
    return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
  }

  // Drop points that barely change the line's shape (Ramer–Douglas–Peucker).
  function simplify(pts, eps) {
    if (pts.length < 3) return pts;
    const keep = new Uint8Array(pts.length);
    keep[0] = keep[pts.length - 1] = 1;
    const stack = [[0, pts.length - 1]];
    while (stack.length) {
      const [a, b] = stack.pop();
      let max = 0;
      let at = -1;
      for (let i = a + 1; i < b; i++) {
        const d = segDist(pts[i], pts[a], pts[b]);
        if (d > max) { max = d; at = i; }
      }
      if (max > eps) { keep[at] = 1; stack.push([a, at], [at, b]); }
    }
    return pts.filter((_, i) => keep[i]);
  }

  function eraseAt(p) {
    const reach = 6 * (sk.w / cv.getBoundingClientRect().width); // 6 screen px
    for (let i = sk.strokes.length - 1; i >= 0; i--) {
      const st = sk.strokes[i];
      const r = reach + strokeWidth(st) / 2;
      const hit = st.pts.length === 1
        ? Math.hypot(st.pts[0][0] - p[0], st.pts[0][1] - p[1]) <= r
        : st.pts.some((q, j) => j > 0 && segDist(p, st.pts[j - 1], q) <= r);
      if (!hit) continue;
      if (!erasedThisDrag) { pushUndo(); erasedThisDrag = true; }
      sk.strokes = sk.strokes.filter((_, j) => j !== i);
      redraw();
      return;
    }
  }

  cv.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    cv.setPointerCapture(e.pointerId);
    if (skErase || e.button === 5) { // 5: a pen's eraser end
      erasing = true;
      erasedThisDrag = false;
      eraseAt(padPoint(e));
      return;
    }
    drawing = { c: skColor, w: SK_WIDTHS[skWidth], pts: [padPoint(e)] };
    redraw();
  });

  cv.addEventListener('pointermove', (e) => {
    if (!drawing && !erasing) return;
    const events = e.getCoalescedEvents?.() || [e];
    for (const ev of events.length ? events : [e]) {
      const p = padPoint(ev);
      if (erasing) { eraseAt(p); continue; }
      const last = drawing.pts[drawing.pts.length - 1];
      if (Math.hypot(p[0] - last[0], p[1] - last[1]) >= 0.5) drawing.pts.push(p);
    }
    if (drawing) redraw();
  });

  function endStroke() {
    erasing = false;
    if (!drawing) return;
    const pts = [];
    for (const [x, y] of simplify(drawing.pts, 0.8)) {
      const q = [Math.round(x), Math.round(y)];
      const prev = pts[pts.length - 1];
      if (!prev || prev[0] !== q[0] || prev[1] !== q[1]) pts.push(q);
    }
    const st = { c: drawing.c, w: drawing.w, pts };
    drawing = null;
    pushUndo();
    sk.strokes = [...sk.strokes, st];
    redraw();
  }
  cv.addEventListener('pointerup', endStroke);
  cv.addEventListener('pointercancel', endStroke);

  function removeSketch(el) {
    const after = el.nextSibling;
    el.remove();
    if (after?.nodeType === 3 && after.data === '​') after.remove();
  }

  // action: 'done' | 'cancel' | 'remove'
  function finishSketch(action) {
    if (pad.hidden) return;
    if (drawing) endStroke();
    pad.hidden = true;
    const el = skTarget;
    skTarget = null;
    bodyEl.focus();
    if (action === 'cancel') {
      if (!el && skRange && inBody(skRange.commonAncestorContainer)) { sel().removeAllRanges(); sel().addRange(skRange); }
      return;
    }
    if (action === 'remove' || !sk.strokes.length) {
      if (el) { removeSketch(el); scheduleSave(); }
      return;
    }
    const data = encodeSketch(sk);
    if (el) {
      el.setAttribute('data-sketch', data);
      renderSketch(el);
      caretAfter(el.nextSibling?.nodeType === 3 ? el.nextSibling : el);
    } else {
      if (skRange && inBody(skRange.commonAncestorContainer)) { sel().removeAllRanges(); sel().addRange(skRange); }
      // The ✏ is a placeholder so the browser doesn't drop an empty element; it's replaced by the drawing.
      const n = insertMarked(`<span data-sketch="${data}" data-new="1">✏</span>​`, '[data-sketch][data-new]');
      if (n) renderSketch(n);
    }
    scheduleSave();
  }

  $('sk-done').addEventListener('click', () => finishSketch('done'));
  $('sk-cancel').addEventListener('click', () => finishSketch('cancel'));
  $('sk-remove').addEventListener('click', () => finishSketch('remove'));
  // Clicking the dark backdrop counts as Done (nothing is lost).
  pad.addEventListener('mousedown', (e) => {
    if (e.target === pad && !$('sk-done').disabled) finishSketch('done');
  });
  window.addEventListener('resize', fitCanvas);

  // =====================================================================
  // Body events
  // =====================================================================

  bodyEl.addEventListener('input', (e) => {
    if (e.inputType === 'insertText' && e.data === '$') tryAutoMath();
    // A table that was just deleted takes its tools with it.
    if (curCell && !curCell.isConnected) hideBars();
    scheduleSave();
  });

  bodyEl.addEventListener('keydown', (e) => {
    if (e.key === ' ' && !e.ctrlKey && !e.metaKey) tryShortcut(e);
    if (e.key === 'Tab' && curCell) { e.preventDefault(); moveCell(e.shiftKey); }
  });

  bodyEl.addEventListener('click', (e) => {
    const m = e.target.closest('[data-tex]');
    if (m && bodyEl.contains(m)) { openMathPop(m); return; }
    const s = e.target.closest('[data-sketch]');
    if (s && bodyEl.contains(s) && !s.classList.contains('broken')) { openSketch(s); return; }
    const a = e.target.closest('a[href]');
    if (a && (e.ctrlKey || e.metaKey)) { e.preventDefault(); window.open(a.href, '_blank', 'noopener'); }
  });

  bodyEl.addEventListener('paste', (e) => {
    const dt = e.clipboardData;
    const html = dt?.getData('text/html');
    // Images aren't kept (they're too big to sync): don't let the browser paste one in.
    if (!html && !dt?.getData('text/plain') && [...(dt?.files || [])].length) {
      e.preventDefault();
      setStatus('Images aren’t supported: use ✏ to sketch');
      return;
    }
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
    if (!(e.dataTransfer?.files || []).length) return;
    e.preventDefault(); // dropped files (images included) aren't supported
    setStatus('Images aren’t supported: use ✏ to sketch');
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
    if (!note && isSummaryEmpty() && isBodyEmpty()) return;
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
    note = null;
    await local.remove(PREFIX + id);
    if (layout === 'modal') parent.postMessage({ type: 'gsn-editor-close' }, '*');
    else { fill(null); setStatus('Deleted'); }
  });

  document.addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase();
    // While the sketch pad is open, keys belong to it.
    if (!pad.hidden) {
      if (e.key === 'Escape') { e.preventDefault(); finishSketch('cancel'); }
      else if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); if (e.shiftKey) redoSketch(); else undoSketch(); }
      else if ((e.ctrlKey || e.metaKey) && k === 'y') { e.preventDefault(); redoSketch(); }
      else if (e.key === 'Enter' && !$('sk-done').disabled) { e.preventDefault(); finishSketch('done'); }
      return;
    }
    if (e.key === 'Escape') {
      if (mathTarget || !linkPop.hidden) { closePops(); return; }
      if (!$('table-bar').hidden) { hideBars(); return; }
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
    if (focus === 'summary' || (focus !== 'body' && isSummaryEmpty())) {
      summaryEl.focus();
      const r = document.createRange();
      r.selectNodeContents(summaryEl);
      r.collapse(false);
      sel().removeAllRanges();
      sel().addRange(r);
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
  self.__marginaliaEditor = { sanitize, countWords, sanitizeSummary, summaryPlain };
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
