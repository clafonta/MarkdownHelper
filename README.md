# Markdown Helper

A lightweight two-pane Markdown editor for macOS, built with Electron. It also edits plain text,
HTML, CSV/TSV, JSON, SVG and common code and config files.

## Run

```sh
npm install
npm start
```

`npm start` runs inside Electron's stock `Electron.app`. macOS takes the menu-bar name, the Dock's
hover label (the bundle's file name) and the Dock icon from that bundle, so
`scripts/brand-dev-electron.js` renames it to `Markdown Helper.app` and gives it our name and icon.
It runs automatically after `npm install` and before `npm start`.

## Layout

- `src/main.js` – Electron main process (window, menus, file I/O, theme sync, external links)
- `src/file-types.js` – which extensions can be opened and how each kind is previewed
- `src/folder-scan.js` – builds the sidebar's file tree for an opened folder
- `src/preload.js` – minimal bridge exposed to the UI
- `src/renderer/` – UI: `index.html`, `styles.css`, `renderer.js`

Fonts: [Inter](https://rsms.me/inter/), [Space Grotesk](https://github.com/floriankarsten/space-grotesk) and [JetBrains Mono](https://www.jetbrains.com/lp/mono/) (SIL Open Font License, bundled in `src/renderer/fonts/`); icons from [Lucide](https://lucide.dev) (ISC).

Markdown is rendered with [marked](https://github.com/markedjs/marked) and sanitized with [DOMPurify](https://github.com/cure53/DOMPurify).
Diagrams are drawn with [Mermaid](https://mermaid.js.org/); code blocks are colored with
[highlight.js](https://highlightjs.org/) (BSD-3-Clause).

## Files

| Shortcut        | Action   |
| --------------- | -------- |
| Cmd + T         | New Tab  |
| Cmd + N         | New Window |
| Cmd + O         | Open     |
| Cmd + Shift + O | Open Folder |
| Cmd + S         | Save     |
| Cmd + Shift + S | Save As  |
| Cmd + P         | Print… |
| Cmd + Option + P | Export as PDF (portrait); Cmd + Shift + P: landscape |
| Cmd + R         | Reload from Disk (also the ⟳ button in the header) |
| Cmd + W         | Close Tab |
| Cmd + Shift + W | Close Window |
| Ctrl + Tab, Cmd + Shift + ] | Next Tab (with Shift / `[`: previous) |

You can also drag files onto the window to open them. **Each document opens in its own tab**
(the tab row appears once two are open), so you can leave changes unsaved in one and open
another. Unsaved changes are flagged in the header and with a dot on the tab; you're asked to
save before closing a tab, the window, or quitting. Clicking or arrowing through files in the
folder sidebar reuses one *browsing* tab (shown in italics) until you edit it, double-click it,
or open the file with Enter.

**Export as PDF** (File ▸ Export as PDF ▸ Portrait… / Landscape…, Option+Cmd+P / Shift+Cmd+P) saves what the preview shows
as a PDF: always the light look, with the app's fonts, colored code and diagrams, page numbers,
and a clickable outline of the headings. Paper is Letter in the US and Canada, A4 elsewhere.
HTML files print as the page itself (scripts off); code and JSON files print as text.
**Print…** (Cmd+P, or the Print button in the preview header) sends the same pages to the macOS print dialog (printer, orientation,
paper, copies). With no printer set up, it says so and offers Export as PDF instead.

**Reload from Disk** (the ⟳ button in the header, or Cmd+R) reads the open file again, for when
another program changed it, and refreshes the folder sidebar. If the document has unsaved changes
you're asked first; either way Cmd+Z brings back what was in the editor.

You don't have to remember to: when another program changes or deletes the open file, a notice
bar appears above the panes with **Reload** or **Ignore** (**Keep My Changes** if you have unsaved
edits). Saving after keeping your changes overwrites the file.

**Unsaved text is recoverable.** While a document has unsaved changes, Markdown Helper keeps a
copy of its text (in `~/Library/Application Support/Markdown Helper/Recovery`). If you choose
**Don't Save**, or the app or Mac crashes, the next launch shows a bar listing what was
recovered: **Open** brings the text back as the file it belonged to (marked Edited, so Save
writes to that file, and Cmd+Z goes back to what's on disk), **Delete** throws it away. Saving
removes the copy; copies older than 7 days are deleted.

### Folders

Open a folder (File → Open Folder…, drag a folder onto the window, or `mdh somefolder` from the
terminal) to get a **file sidebar** on the left listing everything in the folder, including
subfolders. Click a file to open it in the editor. Files Markdown Helper can't open are shown
greyed out; hidden files and `node_modules` are left out. The list refreshes when you
switch back to the app or save a file into the folder (or click ↻), and × closes the sidebar.
After a click the focus stays in the list, so **↑ / ↓** step through the files, opening each
one as you land on it (while the open file has unsaved changes they only move the selection;
**Enter** opens it and asks about saving). Enter also jumps into the editor; Left/Right collapse
and expand folders.

**Right-click** in the sidebar for file and folder actions:

- **New File…** / **New Folder…** – in the folder you clicked (or next to the file). Type the
  name in the list and press Enter (Escape cancels). A file name without an extension gets
  `.md`; a new file opens right away.
- **Rename…** – edit the name in place (the name is selected without its extension). Renaming
  the open file, or a folder it's in, keeps it open under its new name.
- **Duplicate** – makes "name copy.md" (then "name copy 2.md", …) next to it.
- **Move to Trash** – asks first. If it was the open file, its text stays in the editor as an
  unsaved "Untitled" document, so nothing is lost.
- **Reveal in Finder**, **Copy Path**, **Copy Relative Path** (from the open folder), **Open**.
- On empty space: New File / New Folder at the top level, Reveal, Copy Path, Refresh, Close Folder.

These only ever act inside the open folder.

### Links between notes

With a folder open, `[[wikilinks]]` work the way they do in Obsidian, so an Obsidian vault opens
as is:

- `[[Note]]` links to `Note.md` anywhere in the folder (case doesn't matter). If several notes
  have that name, the one in the same folder wins, else the one closest to the top.
- `[[folder/Note]]` picks one by path, `[[Note#Heading]]` jumps to a heading, `[[Note|text]]`
  shows *text* instead, and `[[#Heading]]` is a heading in the same note. `![[image.png]]`
  (an embed in Obsidian) is shown as a link. Files other than notes need their extension.
- In the preview, links are underlined with dots; links to notes that don't exist yet are grey.
  **Cmd+click** follows a link; following a grey one offers to create the note.
- Ordinary Markdown links to other files (`[text](other.md#Heading)`) open with Cmd+click too.
- The folder is watched: when another program (Git, another editor, an AI agent …) adds, changes,
  renames or deletes files, the sidebar and the links update by themselves.
- **Linked mentions** (under the preview) lists the other notes that link to the open note, with
  each line that does. Click a note to open it, or a line to open the note at that line. Click
  the heading to show or hide the list (remembered).
- **Renaming** a note or folder in the sidebar offers to update the links pointing at it
  (**Update Links** / **Don't Update** / **Cancel**). Wikilinks get the shortest name that still
  finds the note, Markdown links a new relative path; headings and aliases are kept. Notes open
  with unsaved changes are updated in their tab and stay unsaved; the rest are saved on disk.
- Links inside code, and in front matter, are ignored. Editing a link's text in the preview
  keeps the link and makes the new text its alias.

### Graph

**View ▸ Graph of Linked Notes** (**Option+Cmd+G**) draws every note in the open folder as a dot
and every link as a line; the open note is blue, and notes with more links are bigger. Drag the
background to move around, scroll or pinch to zoom, **Fit** (or **0**) to see everything. Point
at a note to see its links and name; click it to open it. Drag a dot to move it.

- **This Note** shows only the open note and the notes up to two links away; **All Notes** the
  whole folder.
- **Missing notes** adds hollow dots for links to notes that don't exist yet; clicking one offers
  to create it.
- **Esc** closes the graph. It updates when files change on disk.

### Search Folder

**Shift+Cmd+F** (Edit ▸ Find ▸ Search Folder…, or the field at the top of the sidebar) searches
every note in the open folder. Results replace the file list, grouped by note (notes whose name
matches come first), with each matching line. **Aa** matches case, **ab** only whole words.
Click a line, or arrow down to it and press Enter, to open the note with the match selected. Notes
open with unsaved changes are searched as they are in the editor. **Esc** clears the search and
brings the file list back. Results update when files change on disk.

### Git sync

When the open folder is in a Git repository, the bottom of the sidebar shows its branch, how many
files changed, and commits not yet pushed (↑) or pulled (↓). **Sync** (or File ▸ Sync Folder with
Git, **Ctrl+Cmd+S**) commits the folder's changes, pulls (rebasing your commits on top) and pushes.
It uses the Git installed on your Mac (`xcode-select --install` if you don't have it) and your
existing credentials (SSH keys or the macOS keychain); it never asks for a password.

- Only the open folder's files are committed, even when it's part of a bigger repository.
- Notes with unsaved changes aren't included; you're asked before syncing without them.
- The first Sync of a new branch pushes it to `origin` and sets it as the upstream. Without a
  remote, Sync only commits.
- If a pull conflicts (the same lines changed here and on the remote), it's undone: your commit
  stays local, nothing is lost, and the conflicting files are listed so you can merge them in a
  Git client or the terminal.

### Command line

`scripts/mdh` opens files and folders from the terminal. Install it without admin rights:

```sh
mkdir -p ~/.local/bin && ln -s "$PWD/scripts/mdh" ~/.local/bin/mdh
```

```sh
mdh                 # launch / focus Markdown Helper
mdh notes.md        # open notes.md (created empty if it doesn't exist; also .txt/.html/.css)
mdh docs            # open the docs folder in the file sidebar
mdh .               # same, for the current folder
```

### File types

| Files | Editor | Preview |
| --- | --- | --- |
| `.md` (also `.markdown`, `.mdown`, `.mkd`, `.mdx`) | ✓ | Rendered Markdown |
| `.txt`, `README`, `LICENSE`, `CHANGELOG` | ✓ | Rendered as Markdown |
| `.html`, `.htm` | ✓ | The page itself, as a browser shows it. Scripts don't run; stylesheets and images next to the file load. Links open in your browser. |
| `.csv`, `.tsv` | ✓ | An editable table (first row as the header), with row and column counts. Copy pastes it as a real table. See below. |
| `.json` | ✓ | A collapsible tree (see below); if it's invalid, the line and column of the problem (**Show in editor** jumps there) |
| `.svg` | ✓ | The image |
| `.mmd`, `.mermaid` | ✓ | The diagram |
| Code and config: `.css`, `.js`, `.mjs`, `.cjs`, `.jsx`, `.ts`, `.tsx`, `.py`, `.rb`, `.go`, `.java`, `.swift`, `.sh`, `.bash`, `.zsh`, `.sql`, `.yaml`, `.yml`, `.toml`, `.ini`, `.cfg`, `.conf`, `.env`, `.xml`, `.log`, `Makefile`, `Dockerfile`, `.gitignore`, `.gitattributes`, `.editorconfig` | ✓ | None |

Other files (images, PDFs, …) can't be opened, and neither can files over 20 MB. The Markdown
tools below only apply to Markdown and text files.

- **CSV / TSV tables:** click a cell in the preview and type; the CSV text updates as you go
  (only that row is rewritten, quoted where needed). **Tab** / **Shift+Tab** move across,
  **Enter** / **Shift+Enter** down / up; Tab in the last cell adds a row. Right-click a cell to
  insert or delete rows and columns, or to **Copy as Markdown Table** / **Save as Markdown…**
  (also in the Edit menu). The other way round, a Markdown table's right-click **Table** menu
  has **Copy Table as CSV** / **Save Table as CSV…** (cell text without Markdown markup), for
  Excel, Numbers or Google Sheets.
- **JSON tree:** click an arrow to open or close one object/array; **Option-click** opens or closes
  it and everything inside it; **Expand all** / **Collapse all** do the whole file. Closed items
  show a count ("12 items", "3 keys"). What's open is kept while you edit. Values are shown exactly
  as written (big numbers aren't rounded). Very large files start with two levels open. **Copy**
  copies the JSON text (pretty-printed), not the tree.
- **Tab** inserts two spaces, or a real tab in Makefiles, Go and TSV files and in files that are
  already indented with tabs. With several lines selected, Tab / **Shift+Tab** indent / outdent
  them all; Shift+Tab alone outdents the current line.
- **Lists and quotes** (Markdown and text files):
  - **Enter** in a list item starts the next one with the same bullet (`-`, `*`, `+`); numbers
    count up (`1.` → `2.`), and after a task item (`- [x]`) the new one is unticked. Text after
    the cursor moves to the new item.
  - **Numbered lists stay numbered 1, 2, 3…**: adding an item, or nesting / un-nesting one
    with Tab / Shift+Tab, renumbers the items after it (a list that starts at 5 keeps its start;
    a new sub-list starts at 1).
  - **Enter on an empty item** removes the bullet: the list ends there.
  - **Enter in a quote** continues it with `> `; an empty quote line ends it.
  - **Tab / Shift+Tab** on a list item (cursor anywhere on it) nest it under the item above /
    bring it back up a level.
  - **Shift+Enter** is always a plain new line. Code blocks are left alone.
- **Find & Replace** (Edit ▸ Find in the menu bar): **Cmd+F** opens a find bar above the editor
  (filled in with the selected text); every match is highlighted and the count shows where you
  are ("3 of 12"). **Enter** / **Cmd+G** go to the next match, **Shift+Enter** / **Shift+Cmd+G**
  to the previous one; **Aa** matches case, **ab** only whole words. **Option+Cmd+F** (or the
  arrow at the left) adds a Replace field: **Replace** changes the current match and moves on,
  **Replace All** changes every match (one Cmd+Z undoes it). **Esc** closes the bar and leaves
  the current match selected. Find searches the Markdown text, also while you edit in the preview.
- **Line endings are kept:** a file with Windows (CRLF) line endings is saved with CRLF again.

### Diagrams

Fenced code blocks marked `mermaid` are drawn as diagrams in the preview: flowcharts, sequence,
class and state diagrams, pie charts, mind maps, Gantt charts and the rest of what
[Mermaid](https://mermaid.js.org/intro/) supports.

````markdown
```mermaid
flowchart LR
  A[Paste text] --> B[Clean Up] --> C[Copy]
```
````

- A diagram with a mistake shows Mermaid's error message instead of the drawing.
- While you edit a diagram, the previous drawing stays (faded) until you pause typing.
- **Click a diagram to zoom.** It opens over the panes, fitted to the window. Pinch, ⌘-scroll or
  **+** / **−** zoom; scroll, drag or the arrow keys pan; **0** fits, **1** is actual size,
  double-click switches between the two, and **Esc** closes.
- **Hover a diagram** for **Copy PNG** (an image, for documents and e-mail) and **Copy SVG** (for
  design apps like Figma or Keynote; code editors get the SVG markup). Both use the light theme.
- Diagrams use the app's colors (Signal blue, Amber, Paper) in both light and dark mode, and its
  fonts (Inter for labels, Space Grotesk for titles), also in copied PNGs and SVGs. To style
  one diagram differently, give it its own Mermaid config, e.g. a front-matter block with
  `config: { theme: forest }` or `themeVariables`, or use `classDef` / `style` lines.
- Diagrams follow dark mode. **Copy** puts them on the clipboard as light-theme PNG images on
  white, so they paste into Google Docs, Word and e-mail.
- Diagrams are shown as images, so nothing in a diagram can run code; links inside diagrams
  aren't clickable.

## Editing in the preview

The preview of Markdown and text files is editable too: click into it and type, and the Markdown
on the left updates as you go.

- **Right-click** for a formatting menu: Bold, Italic, Strikethrough, Inline Code, and for the
  paragraph Normal Text, Heading 1–3, Bulleted / Numbered List, Quote and Code Block. Each item
  shows the Markdown it writes (`**text**`, `# Heading`, `> text` …), a checkmark shows what's
  already applied (pick it again to remove it), and right-clicking a word with nothing selected
  selects that word.
- **Tables:** the menu's **Table ▸** submenu has **Insert Table…**: a grid opens where the menu
  was; point to the size you want (the top row is the header row, e.g. 3 × 4 = a header and
  three rows) and click, or use the arrow keys and Enter (Esc cancels). "Column 1" is then
  selected so you can type over it. Right-clicking
  **in a table** gives Bold, Italic & co. for the cell text, and the Table submenu becomes:
  Insert Row Above / Below, Insert Column Left / Right, Align Left / Center / Right (`:---`,
  `:-:`, `---:`), Delete Row / Column / Table.
  Inserting a row above the header makes a new header (the old one becomes a row); deleting the
  header row makes the next row the header. **Tab** / **Shift+Tab** move between cells, and Tab
  in the last cell adds a row. **Enter** moves to the cell below; in the last row it leaves the
  table with a new paragraph under it (**↓** in the last row does the same). Clicking in the empty
  space below the last block also starts a new paragraph there. The Markdown table is kept aligned.
- After a format is applied, the Markdown it added **lights up** in the editor for a moment
  (just the `**` of a bold word, even when the table around it is re-padded), so you can see
  how it's written in Markdown.
- Shortcuts in the preview: **Cmd+B** bold, **Cmd+I** italic, **Shift+Cmd+X** strikethrough,
  **Cmd+E** inline code. Cmd+B / Cmd+I also work in the Markdown editor itself.
- Enter starts a new paragraph or list item; task-list checkboxes can be ticked.
- Only the paragraph, list, table … you edit is rewritten. Everything else keeps its exact
  source text, and the edited block keeps your style where it can (`_italic_`, `*` bullets).
  Tables you edit come out aligned.
- What you type shows up literally: typing `*` or `#` in the preview writes `\*` / `\#`.
- Pasting into the preview pastes plain text. Diagrams and raw HTML can't be edited there
  (only deleted). Cmd+click opens a link.
- **Undo / Redo** (Cmd+Z / Shift+Cmd+Z) is one history for both panes.
- Chromium sometimes turns the line break of a hard-wrapped paragraph into a space when you edit
  right next to it. The result renders the same.

## Tools

The **Edit** button in the editor header, and **right-click** in the editor, open the same menu.

**Formatting** (Markdown and text files): the same items as the preview's right-click menu —
Bold, Italic, Strikethrough, Inline Code, and Normal Text, Heading 1–3, Bulleted / Numbered
List, Quote, Code Block for the line(s) you're on (a paragraph as a whole if nothing is
selected), and the Table submenu (Insert Table… with a size grid; in a table: insert / delete rows and columns,
column alignment). Checkmarks show what's already applied; picking it again removes it. What
changed lights up for a moment. **Code Block** is a submenu: No Language, or a language (CSS,
JavaScript, Python, SQL, …) written after the fence (```` ```css ````); inside a code block it
changes that block's language (Normal Text turns it back into text). The preview colors code
blocks by their language, in light and dark mode; blocks without one stay plain. Shortcuts: Cmd+B, Cmd+I, Shift+Cmd+X, Cmd+E.

**Text tools:**

- **Clean Up Pasted Text** – fixes the usual mess from PDFs, Word and e-mail:
  - rejoins words split across lines (`exam-` / `ple` → `example`); note that a real hyphenated
    word that happens to break at a line end (`well-` / `known`) is joined too
  - turns `•`, `◦`, `▪`, `–` … bullets into Markdown list items
  - replaces no-break and thin spaces with normal spaces and removes invisible characters
  - collapses runs of spaces inside text, removes trailing spaces (keeping a two-space Markdown
    line break) and squeezes multiple blank lines into one

  Code and tables are left alone.
- **Quick Scrub** (selected text only; greyed out with nothing selected) – cleans up text copied
  from a terminal, a PDF or an e-mail: removes vertical pipes (`|`, `│`), indentation and
  trailing padding, collapses double spaces into one, and rejoins wrapped lines into whole
  paragraphs and bullets. A line is joined onto the one above when it's indented further than
  the line that started its bullet or paragraph, when it starts with a lowercase letter and the
  line above doesn't end in a period (even across blank lines, which are then removed), or
  when both are plain paragraph lines. List items (unless they continue in lowercase) and blank
  lines otherwise start a new line, and table rows (two or more pipes, at least one after any
  leading ones) always stay on their own lines. Pipes at the start of a line used as a quote
  marker (`| quoted text`) are removed and the quoted lines rejoined. Unlike the other tools it doesn't protect Markdown
  structure, so tables lose their pipes and nested lists lose their indentation.
- **Format Tables** – repairs tables whose rows were merged onto one line and aligns every column.
  It also turns tables drawn for a terminal into Markdown tables: box drawing (`┌─┬─┐ │ ├─┼─┤`,
  also double `╔═╗`, heavy and rounded borders), ASCII `+----+----+` tables (MySQL) and psql's
  `---+---` tables. The first row becomes the header; a cell wrapped onto several lines is joined
  back together when the table has a divider between every row.
- **Convert Aligned Columns to Table** – for terminal output lined up with spaces (`docker ps`,
  `kubectl get pods`, `df -h`, `ps`, `pip list` …): finds the columns by position, so empty cells,
  cells with spaces in them and right-aligned numbers come out right. First row = header. Like
  Convert to Table, it works on the selection or the paragraph the cursor is in.
- **Convert to Table** – turns rows pasted from a spreadsheet, a CSV or a PDF (separated by tabs,
  commas, semicolons or runs of spaces) into an aligned Markdown table, first row as the header.
  With nothing selected it converts the block of lines around the cursor.
- **UPPERCASE** / **lowercase** / **Title Case** / **Sentence case** – change the case of the text.
  - Title Case keeps short words lowercase (*a, of, the, and, from, with…*) except at the start,
    the end, or after a colon.
  - Sentence case capitalizes the start of each sentence, including across wrapped lines, and
    fixes a lone "i". It can't recognize names, so "Ada Lovelace" becomes "Ada lovelace".
  - Both keep acronyms (NASA) and brand casing (iPhone). Three or more capitalized words in a
    row, or an all-caps line, count as shouting and are re-cased.
  - In Markdown and text files, things whose case matters are left alone: code (inline and
    blocks), link and image URLs, bare URLs and e-mail addresses, HTML tags, entities like
    `&nbsp;`, reference link definitions, and front matter at the top. In other files (code,
    JSON, CSV, …) every word is changed.

All of them except Quick Scrub apply to the selection, or to the whole document when nothing is
selected. Cmd+Z undoes them. Clean Up, Quick Scrub, Format Tables and the Convert … to Table tools are only available
for Markdown and text files.

In the preview header:

- **Sync scroll** – keeps the editor and preview on the same content as you scroll either one
  (on by default, remembered between launches).
- **Copy** (also Edit → Copy Formatted, Shift+Cmd+C) – copies the rendered preview as clean rich
  text: headings, bold/italic, lists, links, code and tables, but no fonts, sizes or colors, so it
  takes on the style of wherever you paste it (Google Docs headings, your email font, etc.). Plain text is
  included for apps that don't accept formatting.
**View:** the three buttons at the top right (next to Dark mode), or View ▸ in the menu bar,
show **Markdown only** (⌘1), **Markdown and Preview** (⌘2) or **Preview only** (⌘3). The
choice is remembered. Preview only keeps lines to a comfortable reading width; Cmd+F there
switches back to both panes, since the find bar is above the Markdown.

Drag the divider between the panes to resize them (double-click it to reset to 50/50). It can
also be focused with Tab and moved with the arrow keys (Shift for bigger steps). The split is
remembered between launches.

The transforms live in `src/renderer/tools.js` and the scroll-sync math in `src/renderer/scroll-map.js`;
run their unit tests with `npm test`.

## Web version (phones, tablets, any browser)

`npm run build:web` builds an installable web app (a PWA) into `dist-web/`: the same editor,
preview, tools, links, backlinks, search and graph, with a phone layout. `npm run web` builds it
and serves it at http://localhost:8080 to try it on the computer.

To use it on an iPhone or iPad, put `dist-web/` on any HTTPS host (GitHub Pages, Netlify, your own
server), open it in Safari, then **Share ▸ Add to Home Screen**. It works offline after the first
visit.

How it differs from the Mac app:

- **Notes are stored in the browser** (IndexedDB), in one folder called *Notes*. Safari can't open
  a folder of files on an iPhone, so notes arrive by typing, File ▸ Open (imports a file), or sync.
- **Sync with GitHub** (the Sync button at the bottom of the sidebar; ⚙ next to it for settings):
  notes are synced two-way with a folder of a GitHub repository through GitHub's API, so the same
  repository can be the desktop app's folder (synced there with Git sync). Use a fine-grained
  personal access token limited to that repository with *Contents: Read and write*; it is stored
  in the browser's local storage on that device only. A note changed on both sides keeps your
  version and saves GitHub's next to it as "… (GitHub copy).md".
- Browsers can clear a site's storage (Safari: after weeks without use, unless added to the Home
  Screen). Sync regularly; GitHub is the safe copy.
- On a phone one pane shows at a time (the code / eye buttons switch), and the file list is a
  drawer (☰). Menus are drawn by the page; Cmd/Ctrl shortcuts work with a keyboard.
- Print and Export as PDF use the browser's print dialog (which can save a PDF).

## Building the app

```sh
npm run dist          # Apple silicon + Intel
npm run dist:arm64    # Apple silicon only
npm run dist:x64      # Intel only
npm run assets        # regenerate icon / DMG background from build/*.svg
```

Output in `dist/`, per architecture:

- `Markdown-Helper-<version>-<arch>.dmg` – drag-to-install disk image
- `Markdown-Helper-<version>-<arch>.zip` – the bare `.app`, for unzipping anywhere

The app registers itself for Markdown, CSV, TSV, text, JSON, HTML, SVG and Mermaid files, so
it's listed under Finder's **Open With** for them (and can be made the default app there).

Pick `arm64` for Apple silicon (M-series) Macs and `x64` for Intel Macs
( → About This Mac shows "Chip: Apple M…" or "Processor: Intel").

## Installing

**With admin rights:** open the `.dmg` and drag **Markdown Helper** onto the **Applications** shortcut.

**Without admin rights (e.g. a managed work laptop):** the app needs no installer and no admin
rights. It runs from anywhere you can write to. The usual place is `~/Applications`, which
Launchpad and Spotlight also index:

1. In Finder, press Cmd+Shift+H to open your Home folder. Create a folder named `Applications` if it isn't there.
2. Open the `.dmg` and drag **Markdown Helper** into that folder. Or unzip the `.zip` there:
   ```sh
   mkdir -p ~/Applications
   ditto -x -k ~/Downloads/Markdown-Helper-0.1.0-arm64.zip ~/Applications
   ```

### First launch (unsigned build)

The build is ad-hoc signed, not signed with an Apple Developer ID. If the file was downloaded
(email, browser, chat), macOS will refuse to open it the first time. Either:

- open **System Settings → Privacy & Security**, scroll down, and click **Open Anyway**, or
- clear the download flag (no `sudo` needed for apps in your own folders):
  ```sh
  xattr -dr com.apple.quarantine ~/Applications/Markdown\ Helper.app
  ```

Some corporate device-management policies block all apps that aren't notarized. In that case
the app has to be signed with an Apple Developer ID and notarized ($99/year Apple Developer
Program). electron-builder does this when `CSC_LINK`/`CSC_KEY_PASSWORD` and the notarization
credentials are set. Also set `build.mac.hardenedRuntime` back to `true`.
