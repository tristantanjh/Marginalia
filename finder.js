// Marginalia — finding the paper in a tab that wasn't opened from Google Scholar
// Used by the side panel. It reads the page (pageinfo.js), fills in a missing
// title from Crossref (DOI) or arXiv, then searches Google Scholar for it and
// picks the result with the same title (and first author).
//
// Session storage:
//   lookup:<key>          -> { status: 'found'|'none', result, ts }  cached Scholar searches
//   scholarBlockedUntil   -> ms; Scholar showed a robot check, so don't ask it again until then
const Finder = (() => {
  'use strict';

  const session = chrome.storage.session;
  const ACCESS = { origins: ['<all_urls>'] };
  const HOUR = 3600000;

  const hasAccess = () => chrome.permissions.contains(ACCESS).catch(() => false);
  const requestAccess = () => chrome.permissions.request(ACCESS).catch(() => false);

  const isScholarUrl = (u) => /^https:\/\/scholar\.google\.[a-z.]+\//.test(u || '');
  const isWebPage = (u) => /^https?:\/\//.test(u || '') && !isScholarUrl(u) &&
    !/^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore|microsoftedge\.microsoft\.com\/addons)/.test(u);

  const normTitle = (t) => (t || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '');
  const plainText = (html) =>
    (new DOMParser().parseFromString(String(html || ''), 'text/html').body.textContent || '').replace(/\s+/g, ' ').trim();

  // ---------- What paper is in the tab ----------

  // arXiv id or DOI in the address (useful for PDFs, which can't be read).
  function idsFromUrl(url) {
    let u = url || '';
    try { u = decodeURIComponent(u); } catch {}
    const arxiv = u.match(/arxiv\.org\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})/i)?.[1] || '';
    const doi = (u.match(/\b(10\.\d{4,9}\/[^\s?#&]+)/)?.[1] || '')
      .replace(/\/(full|abstract|pdf|epdf|html|meta)$/i, '')
      .replace(/\.pdf$/i, '')
      .replace(/[.,;)\]]+$/, '');
    return { arxiv, doi };
  }

  async function readPage(tabId) {
    try {
      const [r] = await chrome.scripting.executeScript({ target: { tabId }, files: ['pageinfo.js'] });
      return r?.result || null;
    } catch {
      return null; // PDF viewer, error page, a page Chrome doesn't let extensions read…
    }
  }

  async function fromCrossref(doi) {
    const res = await fetch('https://api.crossref.org/works/' + encodeURIComponent(doi));
    if (!res.ok) return null;
    const m = (await res.json())?.message || {};
    const title = plainText((m.title || [])[0]);
    if (!title) return null;
    return {
      title,
      authors: (m.author || []).map((a) => [a.given, a.family].filter(Boolean).join(' ') || a.name || '').filter(Boolean),
      year: String(m.issued?.['date-parts']?.[0]?.[0] || ''),
    };
  }

  async function fromArxiv(id) {
    const res = await fetch('https://export.arxiv.org/api/query?id_list=' + encodeURIComponent(id));
    if (!res.ok) return null;
    const xml = new DOMParser().parseFromString(await res.text(), 'application/xml');
    const e = xml.getElementsByTagName('entry')[0];
    const tag = (el, name) => el?.getElementsByTagName(name)[0]?.textContent.replace(/\s+/g, ' ').trim() || '';
    const title = tag(e, 'title');
    if (!title || /^error$/i.test(title)) return null;
    return {
      title,
      authors: [...e.getElementsByTagName('author')].map((a) => tag(a, 'name')).filter(Boolean),
      year: tag(e, 'published').slice(0, 4),
    };
  }

  // { title, authors[], doi, arxiv, pdfUrl, year } or null.
  async function paperOnTab(tab) {
    const page = (await readPage(tab.id)) || {};
    const ids = idsFromUrl(tab.url);
    const p = {
      title: page.title || '',
      authors: page.authors || [],
      doi: page.doi || ids.doi,
      arxiv: page.arxiv || ids.arxiv,
      pdfUrl: page.pdfUrl || '',
      year: page.year || '',
    };
    if (!p.title) {
      const extra = (p.arxiv && (await fromArxiv(p.arxiv).catch(() => null))) ||
        (p.doi && (await fromCrossref(p.doi).catch(() => null)));
      if (extra) {
        p.title = extra.title;
        if (!p.authors.length) p.authors = extra.authors;
        p.year = p.year || extra.year;
      }
    }
    return p.title ? p : null;
  }

  // ---------- Matching titles and authors ----------

  function dice(a, b) {
    if (a.length < 2 || b.length < 2) return 0;
    const grams = new Map();
    for (let i = 0; i < a.length - 1; i++) { const g = a.slice(i, i + 2); grams.set(g, (grams.get(g) || 0) + 1); }
    let hits = 0;
    for (let i = 0; i < b.length - 1; i++) {
      const g = b.slice(i, i + 2);
      if (grams.get(g) > 0) { hits++; grams.set(g, grams.get(g) - 1); }
    }
    return (2 * hits) / (a.length + b.length - 2);
  }

  // Same title, allowing small differences (punctuation, maths markup, a
  // subtitle one side leaves out).
  function sameTitle(x, y) {
    const a = normTitle(x), b = normTitle(y);
    if (!a || !b) return false;
    if (a === b) return true;
    const [s, l] = a.length < b.length ? [a, b] : [b, a];
    if (s.length >= 20 && l.startsWith(s) && s.length / l.length >= 0.5) return true;
    return s.length >= 12 && dice(a, b) >= 0.9;
  }

  // "Smith, John" or "John Smith" -> "smith"
  const surname = (name) => {
    const n = (name || '').trim();
    return normTitle(n.includes(',') ? n.split(',')[0] : n.split(/\s+/).pop());
  };
  // Scholar's author line: "J Smith, A Doe… - Journal, 2020 - site.org"
  const scholarFirstAuthor = (line) => normTitle((line || '').split(/\s[-–]\s/)[0].split(',')[0]);
  function sameFirstAuthor(p, line) {
    const s = surname(p.authors?.[0]);
    return s.length < 2 || scholarFirstAuthor(line).includes(s);
  }

  // ---------- Google Scholar search ----------

  function parseResult(r, origin) {
    const h3 = r.querySelector('h3.gs_rt');
    const a = h3?.querySelector('a:not(.gs_lbn)');
    let raw = a?.textContent;
    if (!a && h3) {
      const copy = h3.cloneNode(true);
      copy.querySelectorAll('.gs_lbw').forEach((el) => el.remove());
      raw = copy.textContent;
    }
    const title = (raw || '').replace(/^(\s*\[[^\]]*\]\s*)+/, '').replace(/\s+/g, ' ').trim();
    const cluster = r.querySelector('a[href*="cluster="], a[href*="cites="]')
      ?.getAttribute('href').match(/(?:cluster|cites)=(\d+)/)?.[1] || '';
    let url = '';
    try { url = a ? new URL(a.getAttribute('href'), origin).href : ''; } catch {}
    return {
      id: r.getAttribute('data-cid'),
      did: r.getAttribute('data-did') || '',
      title,
      authors: r.querySelector('.gs_a')?.textContent.replace(/\s+/g, ' ').trim() || '',
      url,
      cluster,
      scholarUrl: cluster
        ? `${origin}/scholar?cluster=${cluster}`
        : `${origin}/scholar?q=${encodeURIComponent('"' + title + '"')}`,
    };
  }

  function pickMatch(p, results) {
    const same = results.filter((r) => r.id && r.title && sameTitle(p.title, r.title));
    // A short, common title needs the first author to agree too.
    return same.find((r) => sameFirstAuthor(p, r.authors)) ||
      (normTitle(p.title).length >= 30 ? same[0] : null) || null;
  }

  // Scholar's first page of results for a query.
  // { status: 'ok', results } | { status: 'blocked' } | { status: 'error' }
  async function search(q, origin) {
    let res;
    try {
      res = await fetch(`${origin}/scholar?q=${encodeURIComponent(q)}`, { credentials: 'include' });
    } catch {
      return { status: 'error' };
    }
    if (res.status === 429 || res.status === 403) return { status: 'blocked' };
    if (!res.ok) return { status: 'error' };
    if (new URL(res.url).pathname !== '/scholar') return { status: 'blocked' }; // e.g. /sorry/ robot check
    const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
    if (doc.querySelector('#gs_captcha_ccl, #gs_captcha_f, .g-recaptcha') ||
      !doc.querySelector('#gs_res_ccl, #gs_bdy_sb, #gs_ab')) return { status: 'blocked' };
    const results = [...doc.querySelectorAll('.gs_r.gs_or[data-cid]')].map((r) => parseResult(r, origin));
    return { status: 'ok', results: results.filter((r) => r.id && r.title) };
  }

  // Run a search the user asked for, unless Scholar recently showed a robot check.
  async function searchNow(q, origin) {
    const { scholarBlockedUntil } = await session.get('scholarBlockedUntil');
    if (scholarBlockedUntil > Date.now()) return { status: 'blocked' };
    const r = await search(q, origin);
    if (r.status === 'ok') await session.remove('scholarBlockedUntil');
    else if (r.status === 'blocked') await session.set({ scholarBlockedUntil: Date.now() + 15 * 60000 });
    return r;
  }

  // { status: 'found', result } | { status: 'none' } | { status: 'blocked' } | { status: 'error' }
  async function searchScholar(p, origin) {
    const r = await search(p.title, origin);
    if (r.status !== 'ok') return r;
    const result = pickMatch(p, r.results);
    return result ? { status: 'found', result } : { status: 'none' };
  }

  const inflight = new Map();
  const cacheKey = (p) => 'lookup:' + (p.doi ? 'doi ' + p.doi.toLowerCase()
    : p.arxiv ? 'arxiv ' + p.arxiv : 't ' + normTitle(p.title)).slice(0, 200);

  // Search Scholar for paper p, at most once per paper per browser session
  // (a paper not found is asked again after an hour). force: ask again now.
  async function lookup(p, origin, { force = false } = {}) {
    const key = cacheKey(p);
    if (!force) {
      const got = await session.get([key, 'scholarBlockedUntil']);
      const c = got[key];
      if (c && (c.status === 'found' || Date.now() - c.ts < HOUR)) return c;
      if (got.scholarBlockedUntil > Date.now()) return { status: 'blocked' };
    }
    if (inflight.has(key)) return inflight.get(key);
    const pr = searchScholar(p, origin).then(async (r) => {
      if (r.status === 'found' || r.status === 'none') {
        await session.set({ [key]: { ...r, ts: Date.now() } });
        await session.remove('scholarBlockedUntil');
      } else if (r.status === 'blocked') {
        await session.set({ scholarBlockedUntil: Date.now() + 15 * 60000 });
      }
      return r;
    }).finally(() => inflight.delete(key));
    inflight.set(key, pr);
    return pr;
  }

  // An id for a note on a paper Scholar didn't give us, the same wherever the
  // paper is found (so two sites showing it share the note).
  function provisionalId(p) {
    const s = p.doi ? 'doi ' + p.doi.toLowerCase() : 't ' + normTitle(p.title);
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
    return 'web-' + h.toString(36);
  }

  return {
    hasAccess, requestAccess, isWebPage, isScholarUrl,
    paperOnTab, lookup, searchNow, provisionalId, sameTitle, surname, scholarFirstAuthor, normTitle,
  };
})();
