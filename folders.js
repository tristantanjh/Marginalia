// Marginalia — folders inside Google Scholar labels
// Shared by the side panel (which edits them) and the Scholar page (which shows
// a paper's folder path on its note card).
//
// One tree per label, stored locally as  folders:<labelId>  (and synced, see sync.js):
//   { updated, names: { <fid>: 'Folder name' },
//     kids: { '': [entries], <fid>: [entries] } }
// '' is the label itself. An entry is 'f:<fid>' (a folder; each folder sits in
// exactly one place) or 'p:<did>' (a paper, by its Scholar library id; a paper
// may sit in several folders). Papers of the label that are in no folder are
// "loose" and shown at the label's top level. Entries for papers that no longer
// have the label stay in the tree, hidden, so they come back if it's re-added.

/* global self */
(() => {
  const KEY = 'folders:';

  const empty = () => ({ updated: 0, names: {}, kids: { '': [] } });

  function normalize(t) {
    const tree = { updated: t?.updated || 0, names: { ...(t?.names || {}) }, kids: {} };
    for (const [c, list] of Object.entries(t?.kids || {})) if (Array.isArray(list)) tree.kids[c] = list.slice();
    tree.kids[''] = tree.kids[''] || [];
    return tree;
  }

  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

  // The container holding folder fid ('' = label top level), or null.
  function parentOf(tree, fid) {
    for (const [c, list] of Object.entries(tree.kids)) if (list.includes('f:' + fid)) return c;
    return null;
  }

  // fid's chain of folder ids from the top, e.g. ['a', 'b', fid].
  function chain(tree, fid) {
    const out = [];
    for (let f = fid, n = 0; f && n < 100; n++) {
      out.unshift(f);
      f = parentOf(tree, f);
    }
    return out;
  }

  // Is folder fid the folder anc, or inside it?
  const within = (tree, fid, anc) => chain(tree, fid).includes(anc);

  // Containers (folder ids, '' for the top level) that hold paper did.
  function placesOf(tree, did) {
    return Object.entries(tree.kids).filter(([, list]) => list.includes('p:' + did)).map(([c]) => c);
  }

  function addFolder(tree, parent, name) {
    const fid = newId();
    tree.names[fid] = name;
    tree.kids[fid] = [];
    (tree.kids[parent] = tree.kids[parent] || []).push('f:' + fid);
    return fid;
  }

  // Delete a folder: what was in it moves up into its parent, where it was.
  function deleteFolder(tree, fid) {
    const parent = parentOf(tree, fid) ?? '';
    const list = tree.kids[parent] || [];
    const at = list.indexOf('f:' + fid);
    const moved = (tree.kids[fid] || []).filter((e) => !list.includes(e));
    if (at >= 0) list.splice(at, 1, ...moved);
    else list.push(...moved);
    delete tree.kids[fid];
    delete tree.names[fid];
  }

  // Put entry into container `to`, before entry `before` (or at the end). It's
  // taken out of container `from` unless copying; from = null if it wasn't placed.
  function place(tree, entry, from, to, before, copy) {
    if (entry === before) return;
    if (entry.startsWith('f:')) {
      const fid = entry.slice(2);
      if (to && within(tree, to, fid)) return; // not into itself
      from = parentOf(tree, fid);
      copy = false;
    }
    if (!copy && from != null && tree.kids[from]) tree.kids[from] = tree.kids[from].filter((e) => e !== entry);
    const list = (tree.kids[to] = (tree.kids[to] || []).filter((e) => e !== entry));
    const at = before ? list.indexOf(before) : -1;
    if (at >= 0) list.splice(at, 0, entry);
    else list.push(entry);
  }

  function removePaper(tree, did, from) {
    if (tree.kids[from]) tree.kids[from] = tree.kids[from].filter((e) => e !== 'p:' + did);
  }

  // Folder paths of paper did, for showing: ['Label › A › B', …]. Top level isn't a path.
  function pathsOf(trees, labelNames, did, labelsOfPaper) {
    const out = [];
    for (const [label, tree] of Object.entries(trees)) {
      if (labelsOfPaper && !labelsOfPaper.includes(label)) continue;
      for (const c of placesOf(tree, did)) {
        if (!c) continue;
        const names = chain(tree, c).map((f) => tree.names[f] || '?');
        out.push([labelNames[label] || 'Label', ...names].join(' › '));
      }
    }
    return out;
  }

  self.MarginaliaFolders = {
    KEY, empty, normalize, parentOf, chain, within, placesOf,
    addFolder, deleteFolder, place, removePaper, pathsOf,
  };
})();
