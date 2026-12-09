// Marginalia — page reader
// Injected by the side panel (chrome.scripting) into the tab it's showing, to
// find which paper the page is about. Reads the tags publishers add for Google
// Scholar's indexer (citation_*), Dublin Core / PRISM tags, and schema.org
// ScholarlyArticle data. Returns { title, authors[], doi, arxiv, pdfUrl, year }
// or null; the value of this file's last expression is the injection result.
(() => {
  const metas = (...names) => {
    const out = [];
    for (const n of names) {
      for (const el of document.querySelectorAll(`meta[name="${n}" i], meta[property="${n}" i]`)) {
        const c = (el.getAttribute('content') || '').replace(/\s+/g, ' ').trim();
        if (c) out.push(c);
      }
    }
    return out;
  };
  const first = (...names) => metas(...names)[0] || '';
  const DOI_RE = /\b(10\.\d{4,9}\/[^\s"<>]+)/;
  const cleanDoi = (s) => (s || '').match(DOI_RE)?.[1].replace(/[.,;)\]]+$/, '') || '';

  let title = first('citation_title', 'eprints.title', 'bepress_citation_title');
  let authors = metas('citation_author', 'eprints.creators_name', 'bepress_citation_author');
  if (!authors.length) {
    const list = first('citation_authors');
    if (list) authors = list.split(';').map((a) => a.trim()).filter(Boolean);
  }
  let doi = cleanDoi(first('citation_doi', 'prism.doi', 'bepress_citation_doi')) ||
    cleanDoi(metas('dc.identifier', 'dcterms.identifier').find((v) => DOI_RE.test(v)));
  const arxiv = first('citation_arxiv_id');
  const pdfUrl = first('citation_pdf_url', 'bepress_citation_pdf_url');
  let year = (first('citation_publication_date', 'citation_date', 'citation_online_date',
    'prism.publicationdate', 'dc.date').match(/\b(1[89]|20)\d\d\b/) || [''])[0];

  // Dublin Core alone is also used by ordinary websites, so trust its title
  // only when the page also names a DOI.
  if (!title && doi) {
    title = first('dc.title', 'dcterms.title', 'prism.title');
    if (!authors.length) authors = metas('dc.creator', 'dcterms.creator');
  }

  // schema.org JSON-LD: ScholarlyArticle (not plain Article: that's news too).
  if (!title) {
    const isPaper = (o) => [].concat(o?.['@type'] || []).some((t) => /ScholarlyArticle$/i.test(t));
    const walk = (o, depth = 0) => {
      if (!o || typeof o !== 'object' || depth > 6) return null;
      if (Array.isArray(o)) { for (const x of o) { const r = walk(x, depth + 1); if (r) return r; } return null; }
      if (isPaper(o)) return o;
      return walk(o['@graph'], depth + 1) || walk(o.mainEntity, depth + 1);
    };
    for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
      let art = null;
      try { art = walk(JSON.parse(s.textContent)); } catch { continue; }
      if (!art) continue;
      title = String(art.headline || art.name || '').replace(/\s+/g, ' ').trim();
      authors = [].concat(art.author || []).map((a) => (typeof a === 'string' ? a : a?.name || '')).filter(Boolean);
      doi = doi || cleanDoi(JSON.stringify(art.identifier || art.sameAs || art['@id'] || ''));
      year = year || (String(art.datePublished || '').match(/\b(1[89]|20)\d\d\b/) || [''])[0];
      if (title) break;
    }
  }

  if (!title && !doi && !arxiv) return null;
  return { title, authors: authors.slice(0, 30), doi, arxiv, pdfUrl, year };
})();
