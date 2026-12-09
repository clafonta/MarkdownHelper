/**
 * The Edit / preview / folder menus as plain menu templates (Electron's format: label, sublabel,
 * type, checked, enabled, accelerator, click, submenu, role). Shared by the main process (native
 * menus, Menu.buildFromTemplate) and the web build (web/web-menu.js draws them as HTML), so
 * both offer the same items. `send(command)` is called with the picked item's command.
 *
 * Formatting menus: two menus share their items:
 *  - Markdown pane: the Edit button and right-click (formatMenuTemplate) → 'format' commands,
 *    applied to the Markdown text (FORMAT_COMMANDS in renderer.js);
 *  - preview: right-click (previewMenuTemplate) → 'preview-format' commands, applied to the
 *    preview (applyPreviewFormat).
 * Each formatting item shows the Markdown it writes (sublabel), so the menus double as a cheat
 * sheet; checkmarks show the formatting at the cursor. Accelerators are display-only: the panes
 * handle those keys themselves.
 */
(function (root) {
  // checked: true/false for a format that can be on or off, undefined for a plain action.
  function menuItem(send, enabled, label, syntax, command, checked, accelerator) {
    return {
      label,
      ...(syntax ? { sublabel: syntax } : {}),
      ...(checked === undefined ? {} : { type: 'checkbox', checked: !!checked }),
      enabled,
      ...(accelerator ? { accelerator, registerAccelerator: false } : {}),
      click: () => send(command),
    };
  }
  const menuHeading = (label) => ({ label, enabled: false });
  const SEPARATOR = { type: 'separator' };
  const CLIPBOARD = [SEPARATOR, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }]; // (the web build's menus do these itself)

  // Code Block ▸ languages: [menu label, what goes after the ``` fence].
  const CODE_LANGUAGES = [
    ['Bash', 'bash'], ['C', 'c'], ['C#', 'csharp'], ['C++', 'cpp'], ['CSS', 'css'], ['Diff', 'diff'],
    ['Go', 'go'], ['HTML', 'html'], ['Java', 'java'], ['JavaScript', 'javascript'], ['JSON', 'json'],
    ['Kotlin', 'kotlin'], ['Markdown', 'markdown'], ['Mermaid', 'mermaid'], ['PHP', 'php'],
    ['PowerShell', 'powershell'], ['Python', 'python'], ['Ruby', 'ruby'], ['Rust', 'rust'],
    ['SQL', 'sql'], ['Swift', 'swift'], ['TypeScript', 'typescript'], ['XML', 'xml'], ['YAML', 'yaml'],
  ];

  /**
   * The Code Block submenu: no language, or one of CODE_LANGUAGES (command 'pre-lang:<id>').
   * `language`: the block at the cursor's own ('' = none; null = not in a code block). One that
   * isn't in the list (```js) is shown checked at the top, so the menu says what's there.
   */
  function codeBlockMenu(item, language, enabled) {
    const current = typeof language === 'string' ? language.slice(0, 40) : null;
    const known = CODE_LANGUAGES.some(([, id]) => id === current?.toLowerCase());
    const own = current && !known ? [item(current, '```' + current, `pre-lang:${current}`, true), SEPARATOR] : [];
    return {
      label: 'Code Block',
      sublabel: current ? '```' + current : '```lang code ```',
      enabled,
      submenu: [
        ...own,
        item('No Language', '```', 'pre-lang:', current === ''),
        SEPARATOR,
        ...CODE_LANGUAGES.map(([label, id]) => item(label, '```' + id, `pre-lang:${id}`, current?.toLowerCase() === id)),
      ],
    };
  }

  /**
   * Text styles; then the paragraph types (not in a table: a cell can't hold them); then a Table
   * submenu, so the top level stays short: in a table, its rows / columns / alignment, elsewhere
   * Insert Table.
   */
  function formattingItems(item, state) {
    const { block, table } = state;
    const text = [
      menuHeading('Text'),
      item('Bold', '**text**', 'bold', state.bold, 'CmdOrCtrl+B'),
      item('Italic', '*text*', 'italic', state.italic, 'CmdOrCtrl+I'),
      item('Strikethrough', '~~text~~', 'strike', state.strike, 'CmdOrCtrl+Shift+X'),
      item('Inline Code', '`text`', 'code', state.code, 'CmdOrCtrl+E'),
    ];
    const paragraph = [
      menuHeading('Paragraph'),
      item('Normal Text', 'just text', 'p', block === 'p'),
      item('Heading 1', '# Heading', 'h1', block === 'h1'),
      item('Heading 2', '## Heading', 'h2', block === 'h2'),
      item('Heading 3', '### Heading', 'h3', block === 'h3'),
      item('Bulleted List', '- item', 'ul', block === 'ul'),
      item('Numbered List', '1. item', 'ol', block === 'ol'),
      item('Quote', '> text', 'blockquote', block === 'blockquote'),
      codeBlockMenu(item, block === 'pre' ? (state.codeLanguage ?? '') : null, item('', '', '').enabled),
    ];
    const tableItems = table
      ? [
        item('Insert Row Above', '| … | … |', 'table-row-above'),
        item('Insert Row Below', '| … | … |', 'table-row-below'),
        item('Insert Column Left', 'a cell in every row', 'table-col-left'),
        item('Insert Column Right', 'a cell in every row', 'table-col-right'),
        SEPARATOR,
        item('Align Left', '| :--- |', 'table-align-left', table.align === 'left'),
        item('Align Center', '| :---: |', 'table-align-center', table.align === 'center'),
        item('Align Right', '| ---: |', 'table-align-right', table.align === 'right'),
        SEPARATOR,
        item('Delete Row', table.header ? 'the next row becomes the header' : '', 'table-delete-row'),
        item('Delete Column', '', 'table-delete-col'),
        item('Delete Table', '', 'table-delete'),
        SEPARATOR,
        item('Copy Table as CSV', 'for Excel, Numbers, Sheets', 'table-copy-csv'),
        item('Save Table as CSV…', '', 'table-save-csv'),
      ]
      : [item('Insert Table…', 'pick columns × rows', 'table-insert')]; // opens the size grid (renderer.js "Table size picker")
    const tableMenu = { label: 'Table', submenu: tableItems, enabled: tableItems[0].enabled };
    return [...text, SEPARATOR, ...(table ? [] : [...paragraph, SEPARATOR]), tableMenu];
  }

  /**
   * The Markdown pane's menu (Edit button, right-click): formatting (Markdown & text files only),
   * then the text tools. state: { markdownTools, bold, italic, strike, code, block, table }.
   */
  function formatMenuTemplate(send, state, { context = false } = {}) {
    const { markdownTools } = state;
    const markdownOnly = markdownTools ? {} : { enabled: false };
    const item = (...args) => menuItem(send, true, ...args);
    return [
      ...(markdownTools ? [...formattingItems(item, state), SEPARATOR] : []),
      ...(state.dataTable ? [...convertItems(item), SEPARATOR] : []),
      menuHeading('Clean Up'),
      { label: 'Clean Up Pasted Text', click: () => send('clean-up'), ...markdownOnly },
      // Selection only: it rewrites structure too bluntly to run on a whole document.
      { label: 'Quick Scrub', click: () => send('quick-scrub'), enabled: markdownTools && !!state.hasSelection },
      { label: 'Format Tables', click: () => send('format-tables'), ...markdownOnly },
      { label: 'Convert to Table', click: () => send('convert-table'), ...markdownOnly },
      // Terminal output (docker ps, df -h …): columns found by position, not by separators.
      { label: 'Convert Aligned Columns to Table', click: () => send('convert-aligned-table'), ...markdownOnly },
      SEPARATOR,
      menuHeading('Change Case'),
      { label: 'UPPERCASE', click: () => send('uppercase') },
      { label: 'lowercase', click: () => send('lowercase') },
      { label: 'Title Case', click: () => send('title-case') },
      { label: 'Sentence case', click: () => send('sentence-case') },
      ...(context ? CLIPBOARD : []),
    ];
  }

  /** A CSV / TSV document as Markdown. */
  function convertItems(item) {
    return [
      menuHeading('Convert'),
      item('Copy as Markdown Table', '| a | b |', 'copy-markdown'),
      item('Save as Markdown…', '', 'save-markdown'),
    ];
  }

  function previewMenuTemplate(send, state) {
    const item = (...args) => menuItem(send, state.editable !== false, ...args);
    if (state.dataTable) {
      // A CSV / TSV table: its rows and columns (no text styles or alignment in a CSV).
      return [
        menuHeading('Table'),
        item('Insert Row Above', '', 'table-row-above'),
        item('Insert Row Below', '', 'table-row-below'),
        item('Insert Column Left', '', 'table-col-left'),
        item('Insert Column Right', '', 'table-col-right'),
        SEPARATOR,
        item('Delete Row', state.header ? 'the next row becomes the header' : '', 'table-delete-row'),
        item('Delete Column', '', 'table-delete-col'),
        SEPARATOR,
        ...convertItems(item),
        ...CLIPBOARD,
      ];
    }
    return [...formattingItems(item, state), ...CLIPBOARD];
  }

  /**
   * Folder sidebar right-click menu. target: { path, type: 'file' | 'dir', root, supported }
   * (root: the open folder itself, from a right-click on empty space). Picks come back to the
   * renderer as 'folder-action' commands ({ action, path, type }); it asks for names inline.
   */
  function folderMenuTemplate(send, target) {
    const act = (label, action, extra = {}) => ({ label, click: () => send(action), ...extra });
    const fileOrFolder = target.type === 'dir' ? 'Folder' : 'File';
    const locate = [
      ...(target.noReveal ? [] : [act('Reveal in Finder', 'reveal')]),
      act('Copy Path', 'copy-path'),
      ...(target.root ? [] : [act('Copy Relative Path', 'copy-relative-path')]),
    ];
    const create = [act('New File…', 'new-file'), act('New Folder…', 'new-folder')];
    if (target.root) {
      return [...create, SEPARATOR, ...locate, SEPARATOR, act('Refresh', 'refresh'), act('Close Folder', 'close-folder')];
    }
    return [
      ...(target.type === 'file' ? [act('Open', 'open', { enabled: !!target.supported }), SEPARATOR] : []),
      ...create,
      SEPARATOR,
      act('Rename…', 'rename'),
      act(`Duplicate ${fileOrFolder}`, 'duplicate'),
      act('Move to Trash', 'trash'),
      SEPARATOR,
      ...locate,
    ];
  }

  const api = { formatMenuTemplate, previewMenuTemplate, folderMenuTemplate, CODE_LANGUAGES };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Menus = api;
})(typeof window !== 'undefined' ? window : globalThis);
