// Marginalia — background service worker
// Links a browser tab to the Scholar paper whose link opened it, so the side
// panel can show that paper's note on the publisher / PDF / library page.
// Also remembers which downloaded file belongs to which paper, so opening the
// local PDF in Chrome shows the note too.
//
// Session storage (cleared when the browser closes):
//   pending:<sourceTabId> -> [{ paperId, info, href, kind, ts }]  recent result-link clicks
//   tab:<tabId>           -> { paperId, info, url, onScholar, ts } tab is linked to a paper
//                            (detected: true, pdfUrl, match, query when the side panel
//                            found the paper on the page itself; see sidepanel.js)
//   nodetect:<tabId>      -> url  "Not this paper" was clicked on this page
//   dl:<downloadId>       -> { paperId, info }                     download in progress
// Local storage (persistent):
//   file:<path>           -> { paperId, info, name, ts }           downloaded file -> paper

const session = chrome.storage.session;
const local = chrome.storage.local;

const EXPIRY = { click: 20000, newtab: 20000, context: 120000 }; // ms a click stays matchable
const USER_NAV = new Set(['typed', 'generated', 'auto_bookmark', 'keyword', 'keyword_generated']);

// Scholar pages proper. Its outbound redirector (/scholar_url) and library
// "Find it @" links (output=instlink) count as "leaving".
const isScholarPage = (url) =>
  /^https:\/\/scholar\.google\.[a-z.]+\//.test(url) &&
  !/\/scholar_url\b/.test(url) &&
  !/[?&]output=instlink\b/.test(url);

// Toolbar icon opens the side panel.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// ---------- Pending clicks ----------
// Each Scholar tab keeps a short queue of recent clicks, so several papers
// opened quickly are each matched to the right tab. Kept in memory (fast) and
// mirrored to session storage (survives service-worker restarts).

const pendingMem = new Map(); // sourceTabId -> array

async function getQueue(tabId) {
  if (!pendingMem.has(tabId)) {
    const key = 'pending:' + tabId;
    const stored = (await session.get(key))[key] || [];
    if (!pendingMem.has(tabId)) pendingMem.set(tabId, stored); // may have been set meanwhile
  }
  const q = pendingMem.get(tabId);
  const now = Date.now();
  const fresh = q.filter((p) => now - p.ts <= (EXPIRY[p.kind] || EXPIRY.click));
  if (fresh.length !== q.length) q.splice(0, q.length, ...fresh);
  return q;
}

const persistQueue = (tabId, q) =>
  q.length ? session.set({ ['pending:' + tabId]: q }) : session.remove('pending:' + tabId);

function clearQueue(tabId) {
  pendingMem.delete(tabId);
  return session.remove('pending:' + tabId);
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type !== 'paper-click' || !sender.tab) return;
  const tab = sender.tab;
  // Must be called synchronously, while Chrome still counts this as a user action.
  if (msg.openPanel) chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  const p = { paperId: msg.id, info: msg.info, href: msg.href, kind: msg.kind || 'click', ts: Date.now() };
  log(p.kind === 'context' ? 'Right-clicked' : 'Clicked', title(p), 'link', short(p.href));
  if (!pendingMem.has(tab.id)) pendingMem.set(tab.id, []);
  getQueue(tab.id).then((q) => {
    // A newer action on the same link replaces the older one (e.g. right-click, then click).
    const i = q.findIndex((x) => x.href === p.href);
    if (i >= 0) q.splice(i, 1);
    q.push(p);
    persistQueue(tab.id, q);
  });
});

// Clicks already matched to a tab, kept briefly: a [PDF] link that opens a tab
// which then turns into a download needs the same click again for the download.
const RECENT_MS = 120000;
let recentMem = null;

async function getRecent() {
  if (!recentMem) recentMem = (await session.get('recent')).recent || [];
  const now = Date.now();
  recentMem = recentMem.filter((r) => now - r.ts <= RECENT_MS).slice(-30);
  return recentMem;
}

async function rememberTaken(p, urls) {
  const recent = await getRecent();
  recent.push({ paperId: p.paperId, info: p.info, urls: [p.href, ...urls], ts: Date.now() });
  await session.set({ recent });
}

// ---------- Troubleshooting log (shown in the side panel) ----------

let logBuf = null;
async function log(...parts) {
  const line = new Date().toLocaleTimeString() + '  ' + parts.join(' ');
  console.log('[Marginalia]', line);
  if (!logBuf) logBuf = (await session.get('debug')).debug || [];
  logBuf.push(line);
  if (logBuf.length > 80) logBuf.splice(0, logBuf.length - 80);
  await session.set({ debug: logBuf });
}
const short = (u) => (u && u.length > 90 ? u.slice(0, 87) + '…' : u || '');
const title = (p) => '"' + short(p?.info?.title || p?.paperId || '?').slice(0, 40) + '"';

// Take the click that led to `urls` from `sourceTabId`'s queue.
//   kinds:    which click kinds may match
//   retry:    wait for a click message that hasn't arrived yet
//   fallback: if no address matches, take the most recent click of those kinds
async function takePending(sourceTabId, urls, { kinds, retry = false, fallback = true }) {
  urls = [].concat(urls).filter(Boolean);
  const attempts = retry ? 4 : 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const q = await getQueue(sourceTabId);
    const ok = (p) => !kinds || kinds.includes(p.kind);
    let i = q.findIndex((p) => ok(p) && urls.includes(p.href));
    if (i < 0 && fallback && attempt === attempts - 1) {
      for (let j = q.length - 1; j >= 0; j--) if (ok(q[j])) { i = j; break; }
    }
    if (i >= 0) {
      const [p] = q.splice(i, 1);
      await persistQueue(sourceTabId, q);
      await rememberTaken(p, urls);
      return p;
    }
    if (attempt < attempts - 1) await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

const linkTab = (tabId, p, url) =>
  session.set({
    ['tab:' + tabId]: { paperId: p.paperId, info: p.info, url, onScholar: false, ts: Date.now() },
  });

// ---------- Navigation ----------

// Link opened in a new tab / window: Ctrl/middle-click, target=_blank,
// or right-click -> "Open link in new tab / window".
chrome.webNavigation.onCreatedNavigationTarget.addListener(async (d) => {
  const p = await takePending(d.sourceTabId, d.url, { retry: true });
  if (p) {
    log('New tab', d.tabId, 'opened', short(d.url), '→', title(p));
    await linkTab(d.tabId, p, d.url);
  }
});

chrome.webNavigation.onCommitted.addListener(async (d) => {
  if (d.frameId !== 0) return;
  const key = 'tab:' + d.tabId;

  // A local file: is it a PDF we saw downloaded for a paper?
  if (d.url.startsWith('file:')) {
    const f = await findFile(d.url);
    log('Opened local file:', decodeURIComponent(d.url), f ? '→ ' + title(f) : '→ not a downloaded paper');
    if (f) return linkTab(d.tabId, f, d.url);
    return session.remove(key); // some other local file
  }

  const scholar = isScholarPage(d.url);

  // Plain left-click on a result that navigated this same tab. On a Scholar
  // URL only an exact match counts (a paper link that hops through Scholar).
  if (d.transitionType === 'link') {
    const p = await takePending(d.tabId, d.url, { kinds: ['click'], fallback: !scholar });
    if (p) {
      log('Tab', d.tabId, 'went to', short(d.url), '→', title(p));
      // The Scholar page is gone from this tab, so other queued clicks are stale.
      await clearQueue(d.tabId);
      return linkTab(d.tabId, p, d.url);
    }
  }

  const link = (await session.get(key))[key];
  if (!link) return;

  // Found on the page by the side panel: it holds only while the tab stays on
  // that page or opens its PDF. Elsewhere the panel looks at the new page.
  if (link.detected) {
    if (d.url === link.url) return; // reload
    if (d.transitionType === 'link' && isPdfOf(link, d.url)) {
      return session.set({ [key]: { ...link, url: d.url } });
    }
    return session.remove(key);
  }

  if (scholar) {
    await session.set({ [key]: { ...link, url: d.url, onScholar: true } });
  } else if (USER_NAV.has(d.transitionType)) {
    await session.remove(key); // user went somewhere unrelated
  } else {
    // Redirects, links within the paper's site, Back/Forward to the paper.
    await session.set({ [key]: { ...link, url: d.url, onScholar: false } });
  }
});

// A page that changes its address without loading (single-page sites).
chrome.webNavigation.onHistoryStateUpdated.addListener(async (d) => {
  if (d.frameId !== 0) return;
  const key = 'tab:' + d.tabId;
  const link = (await session.get(key))[key];
  if (link?.detected && d.url !== link.url) await session.remove(key);
});

// The paper's PDF, opened from its page: the address its page named
// (citation_pdf_url), or a PDF-looking address on the same site.
function isPdfOf(link, url) {
  if (link.pdfUrl && url === link.pdfUrl) return true;
  try {
    const host = (u) => new URL(u).hostname.replace(/^www\./, '');
    return host(url) === host(link.url) && /pdf/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

chrome.tabs.onRemoved.addListener((tabId) => {
  pendingMem.delete(tabId);
  session.remove(['tab:' + tabId, 'pending:' + tabId, 'nodetect:' + tabId]);
});

// Prerendered pages swap in under a new tab id.
chrome.tabs.onReplaced.addListener(async (added, removed) => {
  const key = 'tab:' + removed;
  const link = (await session.get(key))[key];
  if (link) await session.set({ ['tab:' + added]: link });
  await session.remove(key);
});

// ---------- Downloads ----------

// Normalise a filesystem path or file:// URL for comparison.
function normPath(pathOrUrl) {
  let p = pathOrUrl;
  if (p.startsWith('file:')) {
    try { p = decodeURIComponent(new URL(p).pathname); } catch { return ''; }
    if (/^\/[a-zA-Z]:/.test(p)) p = p.slice(1); // /C:/Users/... -> C:/Users/...
  }
  return p.replace(/\\/g, '/').toLowerCase();
}
const baseName = (p) => p.split('/').pop();

const dlMem = new Map(); // downloadId -> { paperId, info }

async function paperForDownload(item) {
  const urls = [item.url, item.finalUrl];

  // 1. A result link on Scholar that pointed straight at this file.
  const all = await session.get(null);
  const sources = new Set([
    ...pendingMem.keys(),
    ...Object.keys(all).filter((k) => k.startsWith('pending:')).map((k) => Number(k.slice(8))),
  ]);
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const tabId of sources) {
      const p = await takePending(tabId, urls, { fallback: false });
      if (p) return p;
    }
    // 2. A click already used for a tab that then turned into this download.
    const recent = (await getRecent()).filter((r) => r.urls.some((u) => urls.includes(u)));
    if (recent.length) return recent[recent.length - 1];
    if (attempt === 0) await new Promise((r) => setTimeout(r, 300));
  }

  // 3. A linked tab showing this URL, or the page it was downloaded from
  //    (e.g. the publisher's "Download PDF" button).
  const links = Object.entries(await session.get(null))
    .filter(([k, l]) => k.startsWith('tab:') && !l.onScholar)
    .map(([, l]) => l);
  return (
    links.find((l) => urls.includes(l.url) || (l.pdfUrl && urls.includes(l.pdfUrl))) ||
    (item.referrer && links.find((l) => l.url === item.referrer)) ||
    null
  );
}

async function rememberFile(path, p) {
  const norm = normPath(path);
  if (!norm) return;
  log('Saved as file:', path, '→', title(p));
  await local.set({
    ['file:' + norm]: { paperId: p.paperId, info: p.info, name: baseName(norm), ts: Date.now() },
  });
}

async function findFile(url) {
  const norm = normPath(url);
  if (!norm) return null;
  const exact = (await local.get('file:' + norm))['file:' + norm];
  if (exact) return exact;
  // Moved to another folder: match by file name, most recent first.
  const name = baseName(norm);
  const all = await local.get(null);
  return (
    Object.entries(all)
      .filter(([k, v]) => k.startsWith('file:') && v?.name === name)
      .map(([, v]) => v)
      .sort((a, b) => b.ts - a.ts)[0] || null
  );
}

chrome.downloads.onCreated.addListener(async (item) => {
  const p = await paperForDownload(item);
  log('Download started:', short(item.finalUrl || item.url), p ? '→ paper ' + title(p) : '→ no matching paper',
    item.referrer ? '(from ' + short(item.referrer) + ')' : '');
  if (!p) return;
  const entry = { paperId: p.paperId, info: p.info };
  dlMem.set(item.id, entry);
  await session.set({ ['dl:' + item.id]: entry });
  if (item.filename) await rememberFile(item.filename, entry);
});

chrome.downloads.onChanged.addListener(async (delta) => {
  const key = 'dl:' + delta.id;
  const entry = dlMem.get(delta.id) || (await session.get(key))[key];
  if (!entry) return;
  if (delta.filename?.current) await rememberFile(delta.filename.current, entry);
  const state = delta.state?.current;
  if (state === 'complete' || state === 'interrupted') {
    if (state === 'complete' && !delta.filename) {
      const [item] = await chrome.downloads.search({ id: delta.id });
      if (item?.filename) await rememberFile(item.filename, entry);
    }
    dlMem.delete(delta.id);
    await session.remove(key);
  }
});

// ---------- Image clean-up ----------
// Images are no longer supported (sketches replaced them), but older versions
// stored them separately as img:<id>. A note's images drop out of its body the
// next time it's saved; then remove the stored data once a day has passed.

async function cleanImages() {
  const all = await local.get(null);
  const used = new Set();
  for (const [k, v] of Object.entries(all)) {
    if (!k.startsWith('note:') || !v?.body) continue;
    for (const m of v.body.matchAll(/data-img="([a-z0-9]+)"/gi)) used.add(m[1]);
  }
  const DAY = 86400000;
  const orphans = Object.entries(all)
    .filter(([k, v]) => k.startsWith('img:') && !used.has(k.slice(4)) && Date.now() - (v?.ts || 0) > DAY)
    .map(([k]) => k);
  if (orphans.length) {
    await local.remove(orphans);
    log('Removed', orphans.length, 'unused image(s)');
  }
}
setTimeout(() => cleanImages().catch(() => {}), 30000);

// ---------- Chrome sync ----------
self.marginaliaLog = log;
importScripts('sync.js');
