# Marginalia

A Chrome/Edge extension for writing quick notes on Google Scholar papers. A note shows as a card next to its result on Scholar, and in the browser's side panel when you open the paper itself (publisher page, PDF or library link), however you got there. Both places edit the same note.

## Install (developer mode)

1. Open `chrome://extensions` (or `edge://extensions`).
2. Turn on **Developer mode**.
3. Click **Load unpacked** and pick this folder.
4. Open Google Scholar and search for something.

After you change any file, click the reload icon on the extension card, then refresh the Scholar tab.

## Usage

**On Google Scholar**
- Click **✎ Add note** under any result, or click an existing note card, to open the full-note editor over the page.
- The editor is split in two:
  - **Summary** (top): a few lines with **bold**, *italic*, underline and bullet lists (buttons above the box, Ctrl+B/I/U, or type “- ” to start a list), shown on the small card beside the result.
  - **Full notes** (bottom): rich text with headings, bold, italic, underline, strikethrough, highlight, superscript/subscript, lists, quotes, code blocks, links, **tables**, **maths** and **sketches**.
- Drag the bar between the two parts to resize them. Everything saves as you type; Esc or clicking outside closes the editor.
- **⤢** opens the note in its own tab.
- Notes are linked to the paper's Scholar ID, so they show up again whenever the paper appears in any search. If Scholar lists the paper under another ID (a different version, its "All versions" page, or a search for its title), the note is still found: first by Scholar's cluster ID, then by exact title plus first author.
- On a card, **–** collapses it and **×** deletes the note.

**Writing full notes**
- **Typing shortcuts:** `# `, `## `, `### ` for headings; `- ` for a bulleted list; `1. ` for a numbered list; `> ` for a quote; ```` ``` ```` for a code block.
- **Maths:** type `$x^2$` for inline maths or `$$\sum_i x_i$$` for a formula on its own line, or click **∑**. Click a formula to edit it. Maths is rendered with KaTeX.
- **Tables:** click **▦**. With the cursor in a cell, a toolbar lets you add or remove rows and columns and toggle the header row. Tab moves to the next cell.
- **Sketches:** click **✏** to draw (mouse, pen or touch). Pick a pen colour (yellow is a see-through highlighter) and thickness; **⌫ Erase** removes whole strokes you drag over (a pen's eraser end works too); Ctrl+Z / Ctrl+Y undo and redo; the menu sets the canvas height. **Done** (or Enter) puts it in the note; click a sketch to edit or remove it. Only the pen strokes are stored, so a sketch is usually 1–5 KB and syncs with the note. The pad shows its size; one sketch can be at most 12 KB.
- **Images** (screenshots, pictures) aren't supported, because they're too big to sync. Use a sketch instead.
- **Links:** Ctrl+K. Ctrl+click a link to open it.
- **Pasting from Word, Google Docs or web pages** keeps the formatting; everything is cleaned so nothing unsafe gets in.

**On the paper itself**
- Open any of a result's links: the title, **[PDF]**, **Find it @ your library**, and so on. You can click, Ctrl/middle-click, or right-click → **Open link in new tab**. The tab that opens is linked to that paper, including through redirects and library logins.
- **Downloaded PDFs:** if a link downloads the PDF, the extension remembers which file belongs to which paper. This also covers PDFs you download from the publisher's page. Open the file in Chrome later (from the downloads list, or by dragging it into Chrome) and the side panel shows its note. One-time setup: in `chrome://extensions` → Marginalia → **Details**, turn on **Allow access to file URLs**.
- The side panel shows that paper's note, and edits appear on the Scholar page straight away.
- The panel opens when you click a paper (if Chrome allows it), or with the toolbar icon. Once open, it stays open and follows the tab you're on.
- **Not this paper** removes the link if the tab has moved on to something else. Typing a new address in the tab also removes it.

**Papers you find anywhere else**
- Open the side panel on any paper's page (a publisher's site, arXiv, PubMed, a repository…) and Marginalia recognises the paper, searches Google Scholar for it, and shows its note, ready to write in. Click the note's title to open the paper's Scholar page, where you can save it to My library or add labels.
- The note is the same one Scholar shows beside that result, so it appears there too. A paper that already has a note (from Scholar or another site) opens that note.
- **One-time setup:** the first time, the panel asks for permission to read the pages you open (**Allow finding papers on any page**). Chrome asks you to confirm. The setting **On other pages (publisher sites, arXiv…), find the paper on Google Scholar** turns this on and off.
- The paper is recognised from the details publishers put in their pages for Google Scholar (title, authors, DOI). For a PDF, an arXiv id or DOI in its address is looked up on arXiv or Crossref. Otherwise type the title in the panel and click **Find on Scholar**.
- Scholar is searched only for the page the panel is showing, once per paper per browser session (results are remembered). If Scholar asks to check you're not a robot, the panel says so: open Scholar, answer it, then click **Try again**. Marginalia doesn't ask Scholar again for 15 minutes on its own.
- If Scholar doesn't have the paper (or it can't be reached), you can still write the note: its title opens a Scholar search instead, and Scholar pages find it by its title and first author. **Try again** later links it to the Scholar result.
- The page's paper is shown while the tab stays on that page or opens its PDF. **Not this paper** stops it for that page.

**Side panel**: also lists all notes, with search, delete, export/import (JSON) and settings. Click a note in the list to edit it right there in the panel, on whatever page you're on (handy while reading other sources). **Close** puts the panel back to the current tab's paper; switching to a tab linked to another paper shows that paper instead. The editor's **⤢** still opens a note in its own tab.

**Papers by My library label, with your own folders**
- The side panel shows a tree, like a file explorer: your Google Scholar **My library** labels (for example "SMU", "Reading list") at the top, with every paper saved under each label inside, whether or not it has a note yet (✎ has a note, ＋ doesn't: click it to write one). A paper with two labels shows under both. Click a label or folder to open or close it.
- **Folders:** right-click a label (or click **＋📁**) to add a folder, and right-click a folder (or click **⋯**) to add a folder inside it, rename it or delete it. Folders can be nested as deep as you like. Deleting a folder moves what's inside up a level; no papers or notes are lost.
- **Sorting papers:** drag papers and folders to move them. Drop on a folder to put it inside (hovering on a closed folder opens it), or near a row's top or bottom edge to place it before or after. Hold **Ctrl** while dropping to also keep the paper where it was: a paper can sit in several folders, shown as **⧉2**, **⧉3**… (hover to see where else). Papers in no folder sit loose at the label's top level. To take a paper out of a folder, right-click it → **Remove from…**.
- Folders live inside labels and only sort papers that already have that label. Marginalia never changes your Scholar library: to bring a paper into a project, save it with the label on Scholar and it appears in the tree. If a paper loses the label, it leaves the tree; if it gets it back, it returns to the same folders.
- On Scholar, a note card shows the paper's folders above its summary, e.g. 📁 SGH@Home › Two-stage prediction › Observable after visit.
- Folders sync across your computers through Chrome sync, and are included in **Export** / **Import** (under ⚙).
- The note editor sits below the tree; drag the bar between them to resize. Search filters the tree and opens the folders that hold matches.
- **Search Google Scholar from the panel:** type in the search box and press **Enter** (or click **Search Google Scholar for “…”** below your papers). Scholar's results are listed in the panel; click one to write its note right there, whatever tab you're on. The note is linked to that Scholar result, so it also shows beside it on Scholar. Papers that already have a note open that note. This needs the same "read pages" permission as finding papers on other sites; the panel asks the first time.
- **Sort** (under the search box) orders the papers inside each label and folder: **Your order** (where you dragged them), **Date added to My library**, **Year published**, **Note last edited**, **Note created**, **Title** or **First author**; the button next to it reverses the order. Folders stay on top in your order. Papers with nothing to sort by (no year in Scholar's listing, no note yet) go last. **With notes** hides papers that don't have a note yet. The choice is remembered.
- **Date added** comes from My library, which lists the newest papers first: Marginalia records each paper's place there when it reads your whole library (see below). Papers saved after that read go above the rest, newest first, and show the date they were saved.
- Saved papers without a label go under **In My library · no label**. Papers you haven't saved (or have unsaved) go under **Not in My library**.
- Marginalia learns this from Scholar's pages: search results show whether a paper is saved, and My library pages show its labels. Open **☆ My library** on Scholar once. Marginalia then reads the rest of your library in the background, one page every 1.5 seconds, at most every 30 minutes, while a My library page is open. Until then, notes sit under **Not checked yet**.
- Saving or unsaving a paper on a search page updates its group straight away. When you save a paper, Marginalia then looks it up in My library (a title search) to learn its labels, and looks again after each click in Scholar's Save dialog for the next few minutes, so labels you pick there show up too.
- Notes whose paper isn't known to be saved with a label are re-checked the same way now and then (up to 3 per Scholar page you open, each at most every 6 hours). This catches papers saved or labelled elsewhere, for example on another computer.
- This information stays on each computer. It isn't synced, because Scholar provides it again on each computer.

## Sync between computers

Notes, folders and starred papers sync through your Chrome profile (`chrome.storage.sync`). For this to work:

- Be signed in to Chrome with sync on, including **Extensions** (Settings → You and Google → Sync → Manage what you sync).
- Load the extension from this same folder on each computer (copy it or clone it). `manifest.json` contains a fixed `key`, so the extension ID (`fcibdchbcaaagkccieeifkedoaklejcd`) is the same everywhere, and sync only works between copies with the same ID.

Notes on sync:

- **Limits:** Chrome sync holds about 100 KB in total, a fixed limit. Notes are compressed (gzip) before they go to sync, which fits roughly 3–5 times more than plain text; sketches compress less. Notes that don't fit stay on that computer (nothing is lost), and the side panel says so. Every computer needs this version of the extension to read compressed notes.
- **Sketches sync** as part of their note, and count towards the 100 KB like text does.
- **Update every computer:** an older copy of Marginalia doesn't know about sketches and drops them if you edit that note there.
- **Timing:** changes upload a few seconds after you stop typing. If a note was edited on two computers, the most recent edit wins.
- **Not synced:** the record of which downloaded PDF file belongs to which paper stays on each computer.

The private key behind the extension ID is kept **outside** this folder, at `..\marginalia-key.pem`, so it's never packaged with the extension. Keep it private and backed up; it's needed to keep the same ID if you publish to the Chrome Web Store. You don't need it on other computers.

## Limitations

- On other sites, only pages that describe their paper (as almost every publisher, arXiv and PubMed page does for Google Scholar) are recognised. A PDF is recognised only by an arXiv id or DOI in its address; for others, type the title.
- If the page's title differs a lot from Scholar's (a different version or a translated title), Scholar's result isn't matched. The note is then linked by title only.
- Downloaded PDFs are recognised by file name. A renamed file isn't, and a PDF opened in another app (Adobe Reader, Edge's viewer when Chrome isn't the default…) can't show the panel.
- The side panel can't open itself after a right-click or when you open a local file. Open it with the toolbar icon; it then stays open.
- Removing the extension deletes its notes. Export a backup first.

## Files

| File | Purpose |
|---|---|
| `manifest.json` | Extension config (MV3), permissions, Scholar domains |
| `content.js` / `content.css` | On Scholar: buttons, note cards, click tracking, reading My library labels |
| `background.js` | Links the tab a paper opens in (and downloaded PDFs) to that paper |
| `finder.js` / `pageinfo.js` | Side panel: recognises the paper on other pages (`pageinfo.js` is run in the page) and finds it on Scholar |
| `sync.js` | Mirrors notes and folders to Chrome sync (in chunks where needed) and merges changes from other computers |
| `editor.html` / `.js` / `.css` | Full-note editor (summary + rich notes), used in the overlay, side panel and its own tab |
| `lib/katex/` | KaTeX 0.16 maths renderer (MIT licence) |
| `sidepanel.html` / `.js` / `.css` | Side panel: the label and folder tree, current paper's note, export/import, settings |
| `folders.js` | Folders inside labels: the stored tree and the moves on it (used by the side panel and the Scholar page) |
