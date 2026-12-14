// Marginalia — Chrome sync
// chrome.storage.local stays the working copy (the Scholar page, editor and side
// panel read and write it). This mirrors notes to chrome.storage.sync so they
// follow the user's Chrome profile to other computers, and applies changes coming back.
//
//   local  note:<id>     working copy of a note (summary `text`/`textHtml` + rich `body`)
//   sync   n:<id>        the note without its text, plus z: 1, bc (chunk count) and bh (hash)
//   sync   b:<id>:<i>    { text, textHtml, body } as JSON, gzipped and base64-encoded, split
//                        into chunks that fit sync's 8 KB-per-item limit. Sync holds only
//                        ~100 KB in all, so compressing fits about 3x more notes.
//                        (Older format, no z: n:<id> held the summary, b: chunks the raw body.
//                        Those are re-uploaded compressed on start.)
//   local  syncMeta      { <id>: { u: updated, c: chunks } } — last version exchanged with sync.
//                        Tells "deleted elsewhere" apart from "never synced yet".
//   local  syncStatus    { unsynced: { <id>: 'too-long' | 'full' | 'error' }, lastSync, state }
//
// Sketches are part of the body (stroke data, typically 1–5 KB), so they sync with it.
// Conflicts: the copy with the newer `updated` time wins.

/* global self */
(() => {
  const SYNC = chrome.storage.sync;
  const LOCAL = chrome.storage.local;
  const NOTE = 'note:';
  const SNOTE = 'n:';
  const SBODY = 'b:';
  const PUSH_DELAY = 3000;    // wait for typing to pause; sync allows ~120 writes/min
  const RATE_RETRY = 65000;
  const ITEM_MAX = 8000;      // bytes, under sync's 8192 per-item limit

  let meta = {};
  const dirty = new Set();
  let pushTimer = null;
  let pushing = Promise.resolve();

  const log = (...a) => (self.marginaliaLog ? self.marginaliaLog(...a) : console.log(...a));
  const saveMeta = () => LOCAL.set({ syncMeta: meta });
  const newer = (a, b) => (a?.updated || 0) > (b?.updated || 0);
  const enc = new TextEncoder();
  const itemBytes = (k, v) => k.length + enc.encode(JSON.stringify(v)).length;

  function hash(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return (h >>> 0).toString(36) + ':' + s.length;
  }

  // ---------- compression (gzip + base64) ----------

  async function gzip(str) {
    const stream = new Blob([str]).stream().pipeThrough(new CompressionStream('gzip'));
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }

  async function gunzip(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Response(stream).text();
  }

  // ---------- note <-> sync items ----------

  async function toSyncItems(note) {
    const { text = '', textHtml = '', body = '', ...rest } = note;
    const data = await gzip(JSON.stringify({ text, textHtml, body }));
    const chunks = [];
    for (let pos = 0; pos < data.length;) {
      let len = Math.min(7800, data.length - pos);
      const key = SBODY + note.id + ':' + chunks.length;
      while (len > 1 && itemBytes(key, data.slice(pos, pos + len)) > ITEM_MAX) len = Math.floor(len * 0.8);
      chunks.push(data.slice(pos, pos + len));
      pos += len;
    }
    const items = { [SNOTE + note.id]: { ...rest, z: 1, bc: chunks.length, bh: hash(data) } };
    chunks.forEach((c, i) => { items[SBODY + note.id + ':' + i] = c; });
    return items;
  }

  // Rebuild a note from sync. Returns null if absent, 'partial' if chunks are still arriving.
  async function fromSync(S, id) {
    const s = S[SNOTE + id];
    if (!s) return null;
    const { bc, bh, z, ...rest } = s;
    if (bc == null) return { ...rest, body: rest.body || '' }; // oldest format
    let data = '';
    for (let i = 0; i < bc; i++) {
      const c = S[SBODY + id + ':' + i];
      if (typeof c !== 'string') return 'partial';
      data += c;
    }
    if (hash(data) !== bh) return 'partial';
    if (!z) return { ...rest, body: data }; // uncompressed format
    try {
      const { text = '', textHtml = '', body = '' } = JSON.parse(await gunzip(data));
      return { ...rest, text, ...(textHtml ? { textHtml } : {}), body };
    } catch (err) {
      log('Sync: could not read a note from sync:', String(err?.message || err));
      return 'partial';
    }
  }

  const metaOf = (id) => (typeof meta[id] === 'number' ? { u: meta[id], c: 0 } : meta[id]);
  const chunkKeys = (id, from, to) => Array.from({ length: Math.max(0, to - from) }, (_, i) => SBODY + id + ':' + (from + i));

  function schedule(ms = PUSH_DELAY) {
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => { pushing = pushing.then(push, push); }, ms);
  }

  async function updateStatus(ok, failed, extra = {}) {
    const st = (await LOCAL.get('syncStatus')).syncStatus || {};
    st.unsynced = st.unsynced || {};
    for (const id of ok) delete st.unsynced[id];
    for (const [id, reason] of Object.entries(failed)) st.unsynced[id] = reason;
    Object.assign(st, { lastSync: Date.now(), state: 'ok' }, extra);
    await LOCAL.set({ syncStatus: st });
  }

  const reasonOf = (err) => {
    const m = String(err?.message || err);
    if (/QUOTA_BYTES_PER_ITEM/.test(m)) return 'too-long';
    if (/QUOTA_BYTES|MAX_ITEMS/.test(m)) return 'full';
    if (/MAX_WRITE_OPERATIONS/.test(m)) return 'rate';
    return 'error';
  };

  // ---------- upload ----------

  async function push() {
    clearTimeout(pushTimer);
    pushTimer = null;
    if (!dirty.size) return;
    const ids = [...dirty];
    dirty.clear();

    const L = await LOCAL.get(ids.map((id) => NOTE + id));
    const perNote = {};
    for (const id of ids) if (L[NOTE + id]) perNote[id] = await toSyncItems(L[NOTE + id]);
    const all = Object.assign({}, ...Object.values(perNote));
    if (!Object.keys(all).length) return;

    const ok = [];
    const failed = {};
    try {
      await SYNC.set(all);
      ok.push(...Object.keys(perNote));
    } catch (err) {
      if (reasonOf(err) === 'rate') {
        ids.forEach((id) => dirty.add(id));
        log('Sync: too many saves, retrying in a minute');
        return schedule(RATE_RETRY);
      }
      // Something didn't fit: save note by note, newest first, so as much as possible syncs.
      // Each saved note's leftover chunks go at once, which may free room for the rest
      // (e.g. when older notes are re-uploaded compressed): so retry what was full once.
      const order = Object.keys(perNote).sort((a, b) => (L[NOTE + b].updated || 0) - (L[NOTE + a].updated || 0));
      const trySet = async (id) => {
        try {
          await SYNC.set(perNote[id]);
          ok.push(id);
          delete failed[id];
          const c = perNote[id][SNOTE + id].bc;
          const old = metaOf(id)?.c || 0;
          if (old > c) await SYNC.remove(chunkKeys(id, c, old)).catch(() => {});
          meta[id] = { u: L[NOTE + id].updated, c };
          return true;
        } catch (e) {
          const r = reasonOf(e);
          if (r === 'rate') { dirty.add(id); schedule(RATE_RETRY); return false; }
          failed[id] = r;
          return false;
        }
      };
      let progress = false;
      for (const id of order) if (await trySet(id)) progress = true;
      if (progress) for (const id of order) if (failed[id] === 'full') await trySet(id);
      if (Object.keys(failed).length) {
        log('Sync: could not sync', Object.keys(failed).length, 'note(s):', Object.values(failed).join(', '));
      }
    }

    // Drop chunks left over from a longer previous version.
    const stale = [];
    for (const id of ok) {
      const c = perNote[id][SNOTE + id].bc;
      const old = metaOf(id)?.c || 0;
      if (old > c) stale.push(...chunkKeys(id, c, old));
      meta[id] = { u: L[NOTE + id].updated, c };
    }
    await saveMeta();
    if (stale.length) await SYNC.remove(stale).catch(() => {});
    await updateStatus(ok, failed);
  }

  async function removeFromSync(id) {
    const S = await SYNC.get(null);
    const keys = Object.keys(S).filter((k) => k === SNOTE + id || k.startsWith(SBODY + id + ':'));
    if (keys.length) await SYNC.remove(keys);
  }

  // ---------- merge on start ----------

  async function reconcile() {
    meta = (await LOCAL.get('syncMeta')).syncMeta || {};
    const [L, S] = await Promise.all([LOCAL.get(null), SYNC.get(null)]);
    const ids = new Set([
      ...Object.keys(L).filter((k) => k.startsWith(NOTE)).map((k) => k.slice(NOTE.length)),
      ...Object.keys(S).filter((k) => k.startsWith(SNOTE)).map((k) => k.slice(SNOTE.length)),
    ]);
    const toLocal = {};
    const localRemove = [];
    const syncRemove = [];

    for (const id of ids) {
      const l = L[NOTE + id];
      const s = await fromSync(S, id);
      if (s === 'partial') continue; // still arriving; the change listener will pick it up
      const m = metaOf(id);
      const sc = S[SNOTE + id]?.bc || 0;
      if (l && s) {
        if (newer(l, s)) dirty.add(id);
        else if (newer(s, l)) { toLocal[NOTE + id] = s; meta[id] = { u: s.updated, c: sc }; }
        else {
          meta[id] = { u: s.updated, c: sc };
          if (!S[SNOTE + id].z) dirty.add(id); // stored uncompressed: re-upload smaller
        }
      } else if (l) {
        // Synced before and unchanged since -> it was deleted on another computer.
        if (m && (l.updated || 0) <= m.u) { localRemove.push(NOTE + id); delete meta[id]; }
        else dirty.add(id);
      } else if (s) {
        // Synced before but gone here -> deleted on this computer.
        if (m && !newer(s, { updated: m.u })) {
          syncRemove.push(SNOTE + id, ...chunkKeys(id, 0, sc));
          delete meta[id];
        } else { toLocal[NOTE + id] = s; meta[id] = { u: s.updated, c: sc }; }
      }
    }

    await saveMeta(); // before writing local, so those writes aren't echoed back
    if (Object.keys(toLocal).length) await LOCAL.set(toLocal);
    if (localRemove.length) await LOCAL.remove(localRemove);
    if (syncRemove.length) await SYNC.remove(syncRemove);
    const changed = Object.keys(toLocal).length + localRemove.length + syncRemove.length + dirty.size;
    if (changed) {
      log(`Sync: merged — ${Object.keys(toLocal).length} in, ${dirty.size} out, ` +
        `${localRemove.length + syncRemove.length ? 'some' : 'no'} deletions`);
    }
    if (dirty.size) await push();
    else await updateStatus([], {});
  }

  // ---------- folders (folders.js): one tree per Scholar label ----------
  //   local  folders:<label>      the tree
  //   sync   fh:<label>           { updated, c (chunk count), h (hash) }
  //   sync   fc:<label>:<i>       the tree as JSON, in chunks under the 8 KB item limit
  // Newer `updated` wins, per label.

  const FLOCAL = 'folders:';
  const FHEAD = 'fh:';
  const FCHUNK = 'fc:';
  const fdirty = new Set();
  let fTimer = null;

  function folderItems(label, tree) {
    const s = JSON.stringify(tree);
    const chunks = [];
    for (let pos = 0; pos < s.length;) {
      let len = Math.min(7000, s.length - pos);
      const key = FCHUNK + label + ':' + chunks.length;
      while (len > 1 && itemBytes(key, s.slice(pos, pos + len)) > ITEM_MAX) len = Math.floor(len * 0.8);
      chunks.push(s.slice(pos, pos + len));
      pos += len;
    }
    const items = { [FHEAD + label]: { updated: tree.updated || 0, c: chunks.length, h: hash(s) } };
    chunks.forEach((c, i) => { items[FCHUNK + label + ':' + i] = c; });
    return items;
  }

  // The tree in sync, null if none, 'partial' while chunks are still arriving.
  function folderFrom(S, label) {
    const head = S[FHEAD + label];
    if (!head) return null;
    let s = '';
    for (let i = 0; i < head.c; i++) {
      const c = S[FCHUNK + label + ':' + i];
      if (typeof c !== 'string') return 'partial';
      s += c;
    }
    if (hash(s) !== head.h) return 'partial';
    try { return JSON.parse(s); } catch { return null; }
  }

  async function pushFolders() {
    fTimer = null;
    const labels = [...fdirty];
    fdirty.clear();
    if (!labels.length) return;
    const [L, S] = await Promise.all([LOCAL.get(labels.map((l) => FLOCAL + l)), SYNC.get(null)]);
    for (const label of labels) {
      const tree = L[FLOCAL + label];
      if (!tree || (S[FHEAD + label]?.updated || 0) >= (tree.updated || 0)) continue;
      const items = folderItems(label, tree);
      try {
        await SYNC.set(items);
        const old = S[FHEAD + label]?.c || 0;
        const c = items[FHEAD + label].c;
        if (old > c) await SYNC.remove(Array.from({ length: old - c }, (_, i) => FCHUNK + label + ':' + (c + i)));
      } catch (err) {
        if (reasonOf(err) === 'rate') { fdirty.add(label); scheduleFolders(RATE_RETRY); continue; }
        log('Sync: could not sync folders of a label:', String(err?.message || err));
      }
    }
  }

  function scheduleFolders(ms = PUSH_DELAY) {
    clearTimeout(fTimer);
    fTimer = setTimeout(() => { pushing = pushing.then(pushFolders, pushFolders); }, ms);
  }

  async function reconcileFolders() {
    const [L, S] = await Promise.all([LOCAL.get(null), SYNC.get(null)]);
    const labels = new Set([
      ...Object.keys(L).filter((k) => k.startsWith(FLOCAL)).map((k) => k.slice(FLOCAL.length)),
      ...Object.keys(S).filter((k) => k.startsWith(FHEAD)).map((k) => k.slice(FHEAD.length)),
    ]);
    const toLocal = {};
    for (const label of labels) {
      const l = L[FLOCAL + label];
      const s = folderFrom(S, label);
      if (s === 'partial') continue;
      if (s && newer(s, l)) toLocal[FLOCAL + label] = s;
      else if (l && newer(l, s)) fdirty.add(label);
    }
    if (Object.keys(toLocal).length) await LOCAL.set(toLocal);
    if (fdirty.size) scheduleFolders(0);
  }

  // ---------- starred papers ----------
  //   local  favorites      { paperKey: starredAt }   (side panel's working copy)
  //   local  favoritesOff   { paperKey: unstarredAt } removals, so they spread instead of being re-added
  //   sync   fvh            { c (chunk count), h (hash) }
  //   sync   fvc:<i>        { on, off } as JSON, in chunks under the 8 KB item limit
  // Merged per paper: the later of starredAt / unstarredAt wins. Removals older than 180 days are dropped.

  const FAV = 'favorites';
  const FAV_OFF = 'favoritesOff';
  const FVHEAD = 'fvh';
  const FVCHUNK = 'fvc:';
  const OFF_KEEP = 180 * 24 * 3600 * 1000;
  let favTimer = null;

  const time = (v) => (typeof v === 'number' ? v : v ? 1 : 0); // older entries were `true`
  const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));
  const same = (a, b) => JSON.stringify(sorted(a || {})) === JSON.stringify(sorted(b || {}));

  function favFrom(S) {
    const head = S[FVHEAD];
    if (!head) return null;
    let s = '';
    for (let i = 0; i < head.c; i++) {
      const c = S[FVCHUNK + i];
      if (typeof c !== 'string') return 'partial';
      s += c;
    }
    if (hash(s) !== head.h) return 'partial';
    try { return JSON.parse(s); } catch { return null; }
  }

  function favItems(data) {
    const s = JSON.stringify(data);
    const chunks = [];
    for (let pos = 0; pos < s.length;) {
      let len = Math.min(7000, s.length - pos);
      const key = FVCHUNK + chunks.length;
      while (len > 1 && itemBytes(key, s.slice(pos, pos + len)) > ITEM_MAX) len = Math.floor(len * 0.8);
      chunks.push(s.slice(pos, pos + len));
      pos += len;
    }
    const items = { [FVHEAD]: { c: chunks.length, h: hash(s) } };
    chunks.forEach((c, i) => { items[FVCHUNK + i] = c; });
    return items;
  }

  // Merge local and sync both ways; writes only what differs, so it settles after one round.
  async function syncFavorites() {
    favTimer = null;
    const [L, S] = await Promise.all([LOCAL.get([FAV, FAV_OFF]), SYNC.get(null)]);
    const remote = favFrom(S);
    if (remote === 'partial') return; // the change listener calls again once all chunks arrive
    const lOn = L[FAV] || {}, lOff = L[FAV_OFF] || {};
    const rOn = remote?.on || {}, rOff = remote?.off || {};
    const cutoff = Date.now() - OFF_KEEP;
    const on = {}, off = {};
    for (const k of new Set([...Object.keys(lOn), ...Object.keys(lOff), ...Object.keys(rOn), ...Object.keys(rOff)])) {
      const tOn = Math.max(time(lOn[k]), time(rOn[k]));
      const tOff = Math.max(time(lOff[k]), time(rOff[k]));
      if (tOn > tOff) on[k] = tOn;
      else if (tOff > cutoff) off[k] = tOff;
    }
    if (!same(on, lOn) || !same(off, lOff)) await LOCAL.set({ [FAV]: on, [FAV_OFF]: off });
    if (!remote || !same(on, rOn) || !same(off, rOff)) {
      const items = favItems({ on: sorted(on), off: sorted(off) });
      try {
        await SYNC.set(items);
        const old = S[FVHEAD]?.c || 0;
        const c = items[FVHEAD].c;
        if (old > c) await SYNC.remove(Array.from({ length: old - c }, (_, i) => FVCHUNK + (c + i)));
      } catch (err) {
        if (reasonOf(err) === 'rate') return scheduleFavorites(RATE_RETRY);
        log('Sync: could not sync starred papers:', String(err?.message || err));
      }
    }
  }

  function scheduleFavorites(ms = PUSH_DELAY) {
    clearTimeout(favTimer);
    favTimer = setTimeout(() => { pushing = pushing.then(syncFavorites, syncFavorites); }, ms);
  }

  const ready = syncFavorites().catch((err) => log('Sync error (starred):', String(err?.message || err))).then(() => reconcileFolders()).catch((err) => log('Sync error (folders):', String(err?.message || err))).then(() => reconcile()).catch(async (err) => {
    log('Sync error:', String(err?.message || err));
    await LOCAL.set({ syncStatus: { state: 'error', message: String(err?.message || err), unsynced: {} } });
  });

  // ---------- live changes ----------

  chrome.storage.onChanged.addListener(async (changes, area) => {
    await ready;

    if (area === 'local') {
      let retryUnsynced = false;
      for (const [k, { newValue }] of Object.entries(changes)) {
        if (k === FAV || k === FAV_OFF) { scheduleFavorites(); continue; }
        if (k.startsWith(FLOCAL)) {
          if (newValue) { fdirty.add(k.slice(FLOCAL.length)); scheduleFolders(); }
          continue;
        }
        if (!k.startsWith(NOTE)) continue;
        const id = k.slice(NOTE.length);
        if (newValue) {
          if (metaOf(id)?.u !== newValue.updated) { dirty.add(id); schedule(); }
        } else {
          dirty.delete(id);
          await updateStatus([id], {});
          if (meta[id] !== undefined) {
            delete meta[id];
            await saveMeta();
            await removeFromSync(id).catch((e) => log('Sync: delete failed', String(e?.message || e)));
            retryUnsynced = true; // space freed up
          }
        }
      }
      if (retryUnsynced) {
        const st = (await LOCAL.get('syncStatus')).syncStatus;
        const waiting = Object.keys(st?.unsynced || {}).filter((id) => st.unsynced[id] === 'full');
        if (waiting.length) { waiting.forEach((id) => dirty.add(id)); schedule(); }
      }
      return;
    }

    if (area === 'sync') {
      if (Object.keys(changes).some((k) => k === FVHEAD || k.startsWith(FVCHUNK))) scheduleFavorites(0);
      const flabels = new Set();
      for (const k of Object.keys(changes)) {
        if (k.startsWith(FHEAD)) flabels.add(k.slice(FHEAD.length));
        else if (k.startsWith(FCHUNK)) flabels.add(k.slice(FCHUNK.length, k.lastIndexOf(':')));
      }
      if (flabels.size) {
        const S = await SYNC.get(null);
        const toLocal = {};
        for (const label of flabels) {
          const s = folderFrom(S, label);
          if (!s || s === 'partial') continue;
          const cur = (await LOCAL.get(FLOCAL + label))[FLOCAL + label];
          if (newer(s, cur)) toLocal[FLOCAL + label] = s;
        }
        if (Object.keys(toLocal).length) {
          await LOCAL.set(toLocal);
          log(`Sync: received folders for ${Object.keys(toLocal).length} label(s)`);
        }
      }
      const ids = new Set();
      const removed = new Set();
      for (const [k, { newValue }] of Object.entries(changes)) {
        if (k.startsWith(SNOTE)) {
          const id = k.slice(SNOTE.length);
          if (newValue) ids.add(id); else removed.add(id);
        } else if (k.startsWith(SBODY) && newValue !== undefined) {
          ids.add(k.slice(SBODY.length, k.lastIndexOf(':')));
        }
      }
      if (!ids.size && !removed.size) return;

      const S = ids.size ? await SYNC.get(null) : {};
      const toLocal = {};
      const rm = [];
      for (const id of ids) {
        const s = await fromSync(S, id);
        if (!s || s === 'partial') continue;           // wait for the rest of the chunks
        if (metaOf(id)?.u === s.updated) continue;     // our own upload
        const cur = (await LOCAL.get(NOTE + id))[NOTE + id];
        if (cur && !newer(s, cur)) continue;           // ours is as new or newer
        meta[id] = { u: s.updated, c: S[SNOTE + id]?.bc || 0 };
        toLocal[NOTE + id] = s;
      }
      for (const id of removed) {
        if (ids.has(id) || meta[id] === undefined) continue;
        delete meta[id];                               // deleted on another computer
        rm.push(NOTE + id);
      }
      if (!Object.keys(toLocal).length && !rm.length) return;
      await saveMeta();
      if (Object.keys(toLocal).length) await LOCAL.set(toLocal);
      if (rm.length) await LOCAL.remove(rm);
      log(`Sync: received ${Object.keys(toLocal).length} update(s), ${rm.length} deletion(s)`);
    }
  });
})();
