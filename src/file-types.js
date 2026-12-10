/**
 * Which files Markdown Helper can open, and how each kind is previewed.
 * Shared by the main process (require) and the renderer (classic <script>, window.FileTypes).
 * scripts/mdh mirrors the extension and name lists (test/file-types.test.js keeps them in sync).
 *
 * Preview kinds:
 *   markdown – rendered Markdown (also an unsaved, untitled document)
 *   text     – plain text, also rendered as Markdown (notes are often Markdown-ish)
 *   html     – the page itself in a sandboxed frame (no scripts)
 *   csv, tsv – a table
 *   json     – pretty-printed, or where it's invalid
 *   svg      – the image
 *   mermaid  – the diagram (```mermaid blocks in Markdown are drawn too)
 *   code     – editable, no preview
 * `tabs: true` makes the Tab key insert a real tab (the format needs them).
 *
 * Any other file opens too if its contents are text (`looksLikeText` in text-format.js): it's
 * "Plain Text" (PLAIN_TEXT, edited as-is, no preview). BINARY_EXTENSIONS are refused without
 * reading them (images, PDFs, archives…).
 */
(function (root) {
  const TYPES = [
    { kind: 'markdown', label: 'Markdown', ext: ['md', 'markdown', 'mdown', 'mkd'] },
    { kind: 'markdown', label: 'MDX', ext: ['mdx'] },
    { kind: 'text', label: 'Text', ext: ['txt'], names: ['README', 'LICENSE', 'CHANGELOG'] },
    { kind: 'html', label: 'HTML', ext: ['html', 'htm'] },
    { kind: 'csv', label: 'CSV', ext: ['csv'] },
    { kind: 'tsv', label: 'TSV', ext: ['tsv'], tabs: true },
    { kind: 'json', label: 'JSON', ext: ['json'] },
    { kind: 'svg', label: 'SVG', ext: ['svg'] },
    { kind: 'mermaid', label: 'Mermaid', ext: ['mmd', 'mermaid'] },
    { kind: 'code', label: 'CSS', ext: ['css'] },
    { kind: 'code', label: 'JavaScript', ext: ['js', 'mjs', 'cjs', 'jsx'] },
    { kind: 'code', label: 'TypeScript', ext: ['ts', 'mts', 'cts', 'tsx'] },
    { kind: 'code', label: 'Python', ext: ['py'] },
    { kind: 'code', label: 'Ruby', ext: ['rb'] },
    { kind: 'code', label: 'Go', ext: ['go'], tabs: true },
    { kind: 'code', label: 'Java', ext: ['java'] },
    { kind: 'code', label: 'Swift', ext: ['swift'] },
    { kind: 'code', label: 'Shell', ext: ['sh', 'bash', 'zsh'] },
    { kind: 'code', label: 'SQL', ext: ['sql'] },
    { kind: 'code', label: 'YAML', ext: ['yaml', 'yml'] },
    { kind: 'code', label: 'TOML', ext: ['toml'] },
    { kind: 'code', label: 'Config', ext: ['ini', 'cfg', 'conf', 'env'], names: ['.env', '.editorconfig'] },
    { kind: 'code', label: 'XML', ext: ['xml'] },
    { kind: 'code', label: 'Log', ext: ['log'] },
    { kind: 'code', label: 'Makefile', names: ['Makefile', 'makefile', 'GNUmakefile'], tabs: true },
    { kind: 'code', label: 'Dockerfile', names: ['Dockerfile'] },
    { kind: 'code', label: 'Git', names: ['.gitignore', '.gitattributes'] },
  ];

  const BY_EXT = new Map();
  const BY_NAME = new Map();
  for (const type of TYPES) {
    const info = { kind: type.kind, label: type.label, tabs: !!type.tabs };
    for (const ext of type.ext || []) BY_EXT.set(ext, info);
    for (const name of type.names || []) BY_NAME.set(name, info);
  }
  const UNTITLED = { kind: 'markdown', label: 'Markdown', tabs: false };
  const PLAIN_TEXT = { kind: 'code', label: 'Plain Text', tabs: false };

  // Never text: refused by name, without sniffing (also keeps them greyed out in the sidebar).
  const BINARY_EXTENSIONS = [
    'png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'heif', 'tif', 'tiff', 'bmp', 'ico', 'icns', 'psd', 'ai',
    'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'pages', 'numbers', 'key', 'odt', 'ods', 'odp', 'rtfd',
    'zip', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'tar', 'dmg', 'iso', 'pkg', 'jar',
    'mp3', 'm4a', 'wav', 'aac', 'flac', 'ogg', 'mp4', 'm4v', 'mov', 'avi', 'mkv', 'webm',
    'woff', 'woff2', 'ttf', 'otf', 'eot', 'exe', 'dll', 'so', 'dylib', 'o', 'a', 'class', 'pyc', 'wasm',
    'sqlite', 'db', 'bin', 'dat',
  ];
  const BINARY = new Set(BINARY_EXTENSIONS);

  const baseName = (filePath) => String(filePath || '').split(/[\\/]/).pop();

  /** Lower-case extension without the dot ('' if none). Works with / and \ separators. */
  function extensionOf(filePath) {
    const name = baseName(filePath);
    const dot = name.lastIndexOf('.');
    return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  }

  /** { kind, label, tabs } for a supported file, null otherwise. No path = untitled Markdown. */
  function fileInfo(filePath) {
    if (!filePath) return UNTITLED;
    return BY_NAME.get(baseName(filePath)) || BY_EXT.get(extensionOf(filePath)) || null;
  }

  /**
   * fileInfo, with any other file as Plain Text: for a file that's open (or about to be saved), whose
   * contents were already found to be text. No path = untitled Markdown.
   */
  const openedInfo = (filePath) => fileInfo(filePath) || PLAIN_TEXT;

  const fileKind = (filePath) => fileInfo(filePath)?.kind ?? null;
  /** A known type (opens without looking inside). Others may still open: see `looksLikeText`. */
  const isSupported = (filePath) => !!filePath && fileInfo(filePath) !== null;
  /** A type that's never text (by extension), so not worth reading to find out. */
  const isBinary = (filePath) => !!filePath && !fileInfo(filePath) && BINARY.has(extensionOf(filePath));

  const EXTENSIONS = [...BY_EXT.keys()];
  const NAMES = [...BY_NAME.keys()];

  const exts = (...labels) => TYPES.filter((t) => labels.includes(t.label)).flatMap((t) => t.ext || []);
  /**
   * Filters for Electron's open/save dialogs. "All Files" comes first: any text file opens, and a
   * new file can be saved under any name (the '*' also stops macOS adding an extension).
   */
  const DIALOG_FILTERS = [
    { name: 'All Files', extensions: ['*'] },
    { name: 'Supported Files', extensions: EXTENSIONS },
    { name: 'Markdown', extensions: exts('Markdown', 'MDX') },
    { name: 'Text', extensions: exts('Text') },
    { name: 'HTML', extensions: exts('HTML') },
    { name: 'Data (CSV, TSV, JSON)', extensions: exts('CSV', 'TSV', 'JSON') },
    { name: 'SVG Image', extensions: exts('SVG') },
    { name: 'Mermaid Diagram', extensions: exts('Mermaid') },
  ];

  const api = {
    fileInfo, openedInfo, fileKind, isSupported, isBinary, extensionOf,
    DIALOG_FILTERS, EXTENSIONS, NAMES, BINARY_EXTENSIONS, PLAIN_TEXT,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.FileTypes = api;
})(typeof window !== 'undefined' ? window : globalThis);
