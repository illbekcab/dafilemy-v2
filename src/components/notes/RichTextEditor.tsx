import React, { useCallback, useEffect, useRef, useState } from 'react';
import DOMPurify from 'dompurify';
import {
  Bold,
  Italic,
  Underline,
  Strikethrough,
  AlignLeft,
  AlignCenter,
  AlignRight,
  AlignJustify,
  List,
  ListOrdered,
  CheckSquare,
  IndentIncrease,
  IndentDecrease,
  Link2,
  Code,
  Table as TableIcon,
  Undo2,
  Redo2,
  Search,
  Image as ImageIcon,
  X,
  Highlighter,
  Palette,
} from 'lucide-react';

interface RichTextEditorProps {
  html: string;
  onChange: (nextHtml: string, plainText: string) => void;
  onRequestInsertImage?: () => void;
  placeholder?: string;
  distractionFree?: boolean;
  documentStyle?: boolean;
  editorRefExternal?: React.MutableRefObject<HTMLDivElement | null>;
}

const TEXT_COLORS = [
  '#E6EDF3',
  '#94A3B8',
  '#60A5FA',
  '#34D399',
  '#FBBF24',
  '#F87171',
  '#C084FC',
  '#FB923C',
];

const HIGHLIGHT_COLORS = [
  'transparent',
  'rgba(250, 204, 21, 0.28)',
  'rgba(52, 211, 153, 0.25)',
  'rgba(96, 165, 250, 0.28)',
  'rgba(244, 114, 182, 0.28)',
  'rgba(251, 146, 60, 0.28)',
];

const FONT_FAMILIES = [
  { label: 'Default Sans', value: '"Plus Jakarta Sans", system-ui, sans-serif' },
  { label: 'Monospace', value: '"JetBrains Mono", ui-monospace, monospace' },
  { label: 'Serif', value: 'Georgia, Cambria, serif' },
];

const FONT_SIZES = [
  { label: 'Small', value: '2' },
  { label: 'Normal', value: '3' },
  { label: 'Medium', value: '4' },
  { label: 'Large', value: '5' },
  { label: 'XL', value: '6' },
];

function isSafeUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'mailto:';
  } catch {
    return false;
  }
}

export const RichTextEditor: React.FC<RichTextEditorProps> = ({
  html,
  onChange,
  onRequestInsertImage,
  placeholder = 'Start writing your note...',
  distractionFree = false,
  documentStyle = false,
  editorRefExternal,
}) => {
  const internalRef = useRef<HTMLDivElement | null>(null);
  const lastExternalHtmlRef = useRef<string>('');
  const savedSelectionRef = useRef<Range | null>(null);

  const [showTextColor, setShowTextColor] = useState(false);
  const [showHighlightColor, setShowHighlightColor] = useState(false);
  const [showLinkModal, setShowLinkModal] = useState(false);
  const [linkUrl, setLinkUrl] = useState('https://');
  const [linkLabel, setLinkLabel] = useState('');
  const [linkError, setLinkError] = useState<string | null>(null);

  const [showTableModal, setShowTableModal] = useState(false);
  const [tableRows, setTableRows] = useState(3);
  const [tableCols, setTableCols] = useState(3);

  const [showFindBar, setShowFindBar] = useState(false);
  const [findTerm, setFindTerm] = useState('');
  const [replaceTerm, setReplaceTerm] = useState('');
  const [findMessage, setFindMessage] = useState<string | null>(null);

  const [wordCount, setWordCount] = useState(0);
  const [charCount, setCharCount] = useState(0);

  const setRef = useCallback(
    (node: HTMLDivElement | null) => {
      internalRef.current = node;
      if (editorRefExternal) editorRefExternal.current = node;
    },
    [editorRefExternal]
  );

  const updateCounts = useCallback((plain: string) => {
    const trimmed = plain.trim();
    setCharCount(trimmed.length);
    setWordCount(trimmed ? trimmed.split(/\s+/).filter(Boolean).length : 0);
  }, []);

  // Sync external html into contentEditable only when switching notes or applying external updates
  useEffect(() => {
    const el = internalRef.current;
    if (!el) return;
    if (html !== lastExternalHtmlRef.current) {
      const sanitized = DOMPurify.sanitize(html || '', {
        ADD_ATTR: ['target', 'rel', 'data-checklist', 'style'],
      });
      el.innerHTML = sanitized;
      lastExternalHtmlRef.current = sanitized;
      updateCounts(el.innerText || '');
    }
  }, [html, updateCounts]);

  const emitChange = useCallback(() => {
    const el = internalRef.current;
    if (!el) return;
    const safe = DOMPurify.sanitize(el.innerHTML, {
      ADD_ATTR: ['target', 'rel', 'data-checklist', 'style'],
    });
    const plain = el.innerText || '';
    lastExternalHtmlRef.current = safe;
    updateCounts(plain);
    onChange(safe, plain);
  }, [onChange, updateCounts]);

  const saveSelection = () => {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      savedSelectionRef.current = sel.getRangeAt(0).cloneRange();
    }
  };

  const restoreSelection = () => {
    const el = internalRef.current;
    if (el) el.focus();
    const sel = window.getSelection();
    if (sel && savedSelectionRef.current) {
      sel.removeAllRanges();
      sel.addRange(savedSelectionRef.current);
    }
  };

  const exec = (command: string, value?: string) => {
    internalRef.current?.focus();
    document.execCommand(command, false, value);
    emitChange();
  };

  const insertHtmlAtCursor = (snippet: string) => {
    restoreSelection();
    document.execCommand('insertHTML', false, DOMPurify.sanitize(snippet, { ADD_ATTR: ['target', 'rel', 'style'] }));
    emitChange();
  };

  const handleInsertCodeBlock = () => {
    saveSelection();
    const selText = window.getSelection()?.toString() || '// code snippet';
    const escaped = selText
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    insertHtmlAtCursor(
      `<pre style="background:#0B0F17;border:1px solid #232D3F;border-radius:8px;padding:12px 14px;font-family:'JetBrains Mono',monospace;font-size:12px;overflow-x:auto;margin:10px 0;"><code>${escaped}</code></pre><p><br></p>`
    );
  };

  const handleInsertInlineChecklist = () => {
    saveSelection();
    insertHtmlAtCursor(
      `<div style="display:flex;align-items:center;gap:8px;margin:4px 0;"><input type="checkbox" style="accent-color:#3B82F6;" /><span>Checklist task</span></div>`
    );
  };

  const handleInsertLink = (e: React.FormEvent) => {
    e.preventDefault();
    setLinkError(null);
    if (!isSafeUrl(linkUrl)) {
      setLinkError('Enter a valid http://, https://, or mailto: URL.');
      return;
    }
    const label = (linkLabel.trim() || linkUrl.trim())
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    const safeHref = linkUrl.trim().replace(/"/g, '&quot;');
    insertHtmlAtCursor(
      `<a href="${safeHref}" target="_blank" rel="noopener noreferrer" style="color:#60A5FA;text-decoration:underline;">${label}</a>`
    );
    setShowLinkModal(false);
    setLinkUrl('https://');
    setLinkLabel('');
  };

  const handleInsertTable = (e: React.FormEvent) => {
    e.preventDefault();
    const r = Math.max(1, Math.min(12, tableRows));
    const c = Math.max(1, Math.min(8, tableCols));
    let htmlTable =
      '<table style="width:100%;border-collapse:collapse;margin:12px 0;font-size:13px;"><tbody>';
    for (let i = 0; i < r; i++) {
      htmlTable += '<tr>';
      for (let j = 0; j < c; j++) {
        const tag = i === 0 ? 'th' : 'td';
        const bg = i === 0 ? 'background:#171F2E;font-weight:600;' : '';
        htmlTable += `<${tag} style="border:1px solid #232D3F;padding:6px 10px;text-align:left;${bg}">${
          i === 0 ? `Header ${j + 1}` : '&nbsp;'
        }</${tag}>`;
      }
      htmlTable += '</tr>';
    }
    htmlTable += '</tbody></table><p><br></p>';
    insertHtmlAtCursor(htmlTable);
    setShowTableModal(false);
  };

  const handleReplaceAll = () => {
    const el = internalRef.current;
    if (!el || !findTerm) return;
    const escapedTerm = findTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escapedTerm, 'gi');
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const textNodes: Text[] = [];
    let current = walker.nextNode();
    while (current) {
      textNodes.push(current as Text);
      current = walker.nextNode();
    }
    let replaced = 0;
    for (const node of textNodes) {
      const val = node.nodeValue || '';
      const matches = val.match(regex);
      if (matches) {
        replaced += matches.length;
        node.nodeValue = val.replace(regex, replaceTerm);
      }
    }
    setFindMessage(
      replaced > 0 ? `Replaced ${replaced} occurrence${replaced === 1 ? '' : 's'}` : 'No matches found'
    );
    if (replaced > 0) emitChange();
  };

  const handleCountMatches = () => {
    const el = internalRef.current;
    if (!el || !findTerm) {
      setFindMessage(null);
      return;
    }
    const text = el.innerText || '';
    const escaped = findTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const matches = text.match(new RegExp(escaped, 'gi'));
    const count = matches ? matches.length : 0;
    setFindMessage(count > 0 ? `${count} match${count === 1 ? '' : 'es'} found` : 'No matches found');
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      setShowFindBar((v) => !v);
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      saveSelection();
      setLinkLabel(window.getSelection()?.toString() || '');
      setShowLinkModal(true);
    }
  };

  // Handle clicking checkboxes inside rich text cleanly
  const handleContentClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.tagName === 'INPUT' && (target as HTMLInputElement).type === 'checkbox') {
      const input = target as HTMLInputElement;
      if (input.checked) input.setAttribute('checked', 'checked');
      else input.removeAttribute('checked');
      emitChange();
    }
  };

  return (
    <div className="flex flex-col flex-1 min-h-0">
      {/* Rich-Text Formatting Toolbar */}
      {!distractionFree && (
        <div className="px-3 py-2 bg-[#111722] border-b border-[#232D3F] flex flex-wrap items-center gap-1 text-xs relative">
          <div className="flex items-center gap-0.5 pr-2 border-r border-[#232D3F]">
            <button
              type="button"
              onClick={() => exec('undo')}
              title="Undo (Ctrl+Z)"
              className="p-1.5 rounded hover:bg-[#171F2E] text-slate-300"
            >
              <Undo2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => exec('redo')}
              title="Redo (Ctrl+Y)"
              className="p-1.5 rounded hover:bg-[#171F2E] text-slate-300"
            >
              <Redo2 className="w-3.5 h-3.5" />
            </button>
          </div>

          <select
            aria-label="Block format"
            defaultValue="P"
            onChange={(e) => exec('formatBlock', e.target.value)}
            className="bg-[#0B0F17] border border-[#232D3F] rounded px-2 py-1 text-xs text-slate-200 focus:outline-none focus:border-blue-500"
          >
            <option value="P">Paragraph</option>
            <option value="H1">Heading 1</option>
            <option value="H2">Heading 2</option>
            <option value="H3">Heading 3</option>
            <option value="BLOCKQUOTE">Quote</option>
          </select>

          <select
            aria-label="Font family"
            defaultValue={FONT_FAMILIES[0].value}
            onChange={(e) => exec('fontName', e.target.value)}
            className="bg-[#0B0F17] border border-[#232D3F] rounded px-2 py-1 text-xs text-slate-200 focus:outline-none focus:border-blue-500 max-w-[115px]"
          >
            {FONT_FAMILIES.map((f) => (
              <option key={f.label} value={f.value}>
                {f.label}
              </option>
            ))}
          </select>

          <select
            aria-label="Font size"
            defaultValue="3"
            onChange={(e) => exec('fontSize', e.target.value)}
            className="bg-[#0B0F17] border border-[#232D3F] rounded px-2 py-1 text-xs text-slate-200 focus:outline-none focus:border-blue-500"
          >
            {FONT_SIZES.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>

          <div className="flex items-center gap-0.5 px-1.5 border-x border-[#232D3F]">
            <button
              type="button"
              onClick={() => exec('bold')}
              title="Bold (Ctrl+B)"
              className="p-1.5 rounded hover:bg-[#171F2E] text-slate-200"
            >
              <Bold className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => exec('italic')}
              title="Italic (Ctrl+I)"
              className="p-1.5 rounded hover:bg-[#171F2E] text-slate-200"
            >
              <Italic className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => exec('underline')}
              title="Underline (Ctrl+U)"
              className="p-1.5 rounded hover:bg-[#171F2E] text-slate-200"
            >
              <Underline className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => exec('strikeThrough')}
              title="Strikethrough"
              className="p-1.5 rounded hover:bg-[#171F2E] text-slate-200"
            >
              <Strikethrough className="w-3.5 h-3.5" />
            </button>

            {/* Text color */}
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setShowTextColor((v) => !v);
                  setShowHighlightColor(false);
                }}
                title="Text Color"
                className="p-1.5 rounded hover:bg-[#171F2E] text-slate-200"
              >
                <Palette className="w-3.5 h-3.5" />
              </button>
              {showTextColor && (
                <div className="absolute left-0 top-8 z-30 p-2 bg-[#111722] border border-[#232D3F] rounded-lg shadow-xl flex items-center gap-1.5">
                  {TEXT_COLORS.map((color) => (
                    <button
                      key={color}
                      type="button"
                      onClick={() => {
                        exec('foreColor', color);
                        setShowTextColor(false);
                      }}
                      className="w-5 h-5 rounded-full border border-[#334155]"
                      style={{ backgroundColor: color }}
                      title={color}
                    />
                  ))}
                </div>
              )}
            </div>

            {/* Highlight color */}
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setShowHighlightColor((v) => !v);
                  setShowTextColor(false);
                }}
                title="Highlight Color"
                className="p-1.5 rounded hover:bg-[#171F2E] text-slate-200"
              >
                <Highlighter className="w-3.5 h-3.5" />
              </button>
              {showHighlightColor && (
                <div className="absolute left-0 top-8 z-30 p-2 bg-[#111722] border border-[#232D3F] rounded-lg shadow-xl flex items-center gap-1.5">
                  {HIGHLIGHT_COLORS.map((color) => (
                    <button
                      key={color}
                      type="button"
                      onClick={() => {
                        exec('hiliteColor', color);
                        setShowHighlightColor(false);
                      }}
                      className="w-5 h-5 rounded border border-[#334155]"
                      style={{
                        backgroundColor: color === 'transparent' ? '#0B0F17' : color,
                      }}
                      title={color === 'transparent' ? 'Clear highlight' : color}
                    />
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-0.5 pr-1.5 border-r border-[#232D3F]">
            <button
              type="button"
              onClick={() => exec('justifyLeft')}
              title="Align Left"
              className="p-1.5 rounded hover:bg-[#171F2E] text-slate-300"
            >
              <AlignLeft className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => exec('justifyCenter')}
              title="Align Center"
              className="p-1.5 rounded hover:bg-[#171F2E] text-slate-300"
            >
              <AlignCenter className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => exec('justifyRight')}
              title="Align Right"
              className="p-1.5 rounded hover:bg-[#171F2E] text-slate-300"
            >
              <AlignRight className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => exec('justifyFull')}
              title="Justify"
              className="p-1.5 rounded hover:bg-[#171F2E] text-slate-300"
            >
              <AlignJustify className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="flex items-center gap-0.5 pr-1.5 border-r border-[#232D3F]">
            <button
              type="button"
              onClick={() => exec('insertUnorderedList')}
              title="Bullet List"
              className="p-1.5 rounded hover:bg-[#171F2E] text-slate-300"
            >
              <List className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => exec('insertOrderedList')}
              title="Numbered List"
              className="p-1.5 rounded hover:bg-[#171F2E] text-slate-300"
            >
              <ListOrdered className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={handleInsertInlineChecklist}
              title="Insert Inline Checkbox"
              className="p-1.5 rounded hover:bg-[#171F2E] text-slate-300"
            >
              <CheckSquare className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => exec('outdent')}
              title="Decrease Indent"
              className="p-1.5 rounded hover:bg-[#171F2E] text-slate-300"
            >
              <IndentDecrease className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => exec('indent')}
              title="Increase Indent"
              className="p-1.5 rounded hover:bg-[#171F2E] text-slate-300"
            >
              <IndentIncrease className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="flex items-center gap-0.5">
            <button
              type="button"
              onClick={() => {
                saveSelection();
                setLinkLabel(window.getSelection()?.toString() || '');
                setLinkError(null);
                setShowLinkModal(true);
              }}
              title="Insert Hyperlink (Ctrl+K)"
              className="p-1.5 rounded hover:bg-[#171F2E] text-slate-300"
            >
              <Link2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={handleInsertCodeBlock}
              title="Insert Code Block"
              className="p-1.5 rounded hover:bg-[#171F2E] text-slate-300"
            >
              <Code className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                saveSelection();
                setShowTableModal(true);
              }}
              title="Insert Table"
              className="p-1.5 rounded hover:bg-[#171F2E] text-slate-300"
            >
              <TableIcon className="w-3.5 h-3.5" />
            </button>
            {onRequestInsertImage && (
              <button
                type="button"
                onClick={onRequestInsertImage}
                title="Insert Image (Uploaded via Vault/Cloudinary)"
                className="p-1.5 rounded hover:bg-[#171F2E] text-slate-300"
              >
                <ImageIcon className="w-3.5 h-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowFindBar((v) => !v)}
              title="Find & Replace (Ctrl+F)"
              className={`p-1.5 rounded transition-colors ${
                showFindBar
                  ? 'bg-blue-600/20 text-blue-300'
                  : 'hover:bg-[#171F2E] text-slate-300'
              }`}
            >
              <Search className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Find & Replace Bar */}
      {showFindBar && (
        <div className="px-4 py-2 bg-[#0F1522] border-b border-[#232D3F] flex flex-wrap items-center gap-2 text-xs">
          <input
            type="text"
            value={findTerm}
            onChange={(e) => setFindTerm(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && handleCountMatches()}
            placeholder="Find in note..."
            className="bg-[#0B0F17] border border-[#232D3F] rounded px-2.5 py-1 text-slate-100 focus:outline-none focus:border-blue-500 w-40"
          />
          <input
            type="text"
            value={replaceTerm}
            onChange={(e) => setReplaceTerm(e.target.value)}
            placeholder="Replace with..."
            className="bg-[#0B0F17] border border-[#232D3F] rounded px-2.5 py-1 text-slate-100 focus:outline-none focus:border-blue-500 w-40"
          />
          <button
            type="button"
            onClick={handleCountMatches}
            className="px-2.5 py-1 rounded bg-[#171F2E] hover:bg-[#232D3F] text-slate-200 whitespace-nowrap"
          >
            Find
          </button>
          <button
            type="button"
            onClick={handleReplaceAll}
            className="px-2.5 py-1 rounded bg-blue-600 hover:bg-blue-500 text-white whitespace-nowrap"
          >
            Replace All
          </button>
          {findMessage && (
            <span className="text-slate-400 font-mono text-[11px]">{findMessage}</span>
          )}
          <button
            type="button"
            onClick={() => {
              setShowFindBar(false);
              setFindMessage(null);
            }}
            className="ml-auto p-1 text-slate-400 hover:text-white"
            aria-label="Close find bar"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Editable Document Canvas */}
      <div
        className={`flex-1 overflow-y-auto ${
          documentStyle ? 'bg-[#090D14] py-8 px-4' : 'bg-[#0B0F17] p-6'
        }`}
      >
        <div
          ref={setRef}
          contentEditable
          suppressContentEditableWarning
          onInput={emitChange}
          onKeyDown={handleKeyDown}
          onClick={handleContentClick}
          data-placeholder={placeholder}
          className={`outline-none text-sm leading-relaxed text-[#E6EDF3] [&_h1]:text-2xl [&_h1]:font-bold [&_h1]:my-3 [&_h2]:text-xl [&_h2]:font-semibold [&_h2]:my-2.5 [&_h3]:text-base [&_h3]:font-semibold [&_h3]:my-2 [&_ul]:list-disc [&_ul]:pl-6 [&_ul]:my-2 [&_ol]:list-decimal [&_ol]:pl-6 [&_ol]:my-2 [&_blockquote]:border-l-2 [&_blockquote]:border-blue-500/60 [&_blockquote]:pl-3.5 [&_blockquote]:text-slate-300 [&_blockquote]:italic [&_blockquote]:my-2 [&_img]:max-w-full [&_img]:rounded-lg [&_img]:my-3 ${
            documentStyle
              ? 'max-w-3xl mx-auto min-h-[760px] bg-[#111722] border border-[#232D3F] rounded-xl px-10 py-10 shadow-xl'
              : 'max-w-4xl mx-auto min-h-[360px]'
          }`}
        />
      </div>

      {/* Editor Metrics Footer */}
      <div className="px-4 py-1.5 bg-[#111722] border-t border-[#232D3F] flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-400">
        <span>
          {wordCount} {wordCount === 1 ? 'word' : 'words'} · {charCount} chars
        </span>
        <span className="hidden sm:inline text-slate-500">
          Ctrl+B Bold · Ctrl+I Italic · Ctrl+K Link · Ctrl+F Find
        </span>
      </div>

      {/* Hyperlink Modal */}
      {showLinkModal && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <form
            onSubmit={handleInsertLink}
            className="bg-[#111722] border border-[#232D3F] rounded-xl max-w-sm w-full p-5 space-y-4 shadow-2xl"
          >
            <h4 className="text-sm font-semibold text-slate-100">Insert Hyperlink</h4>
            <div className="space-y-3 text-xs">
              <div>
                <label className="block text-slate-400 mb-1">Display Text</label>
                <input
                  type="text"
                  value={linkLabel}
                  onChange={(e) => setLinkLabel(e.target.value)}
                  placeholder="Optional label"
                  className="w-full bg-[#0B0F17] border border-[#232D3F] rounded px-3 py-2 text-slate-100 focus:outline-none focus:border-blue-500"
                />
              </div>
              <div>
                <label className="block text-slate-400 mb-1">URL (https://, http://, or mailto:)</label>
                <input
                  type="text"
                  required
                  autoFocus
                  value={linkUrl}
                  onChange={(e) => setLinkUrl(e.target.value)}
                  className="w-full bg-[#0B0F17] border border-[#232D3F] rounded px-3 py-2 text-slate-100 focus:outline-none focus:border-blue-500"
                />
              </div>
              {linkError && <p className="text-red-400">{linkError}</p>}
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowLinkModal(false)}
                className="px-3 py-1.5 rounded bg-[#171F2E] text-xs text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-3.5 py-1.5 rounded bg-blue-600 hover:bg-blue-500 text-xs font-medium text-white"
              >
                Insert Link
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Table Modal */}
      {showTableModal && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <form
            onSubmit={handleInsertTable}
            className="bg-[#111722] border border-[#232D3F] rounded-xl max-w-xs w-full p-5 space-y-4 shadow-2xl"
          >
            <h4 className="text-sm font-semibold text-slate-100">Insert Table</h4>
            <div className="grid grid-cols-2 gap-3 text-xs">
              <div>
                <label className="block text-slate-400 mb-1">Rows</label>
                <input
                  type="number"
                  min={1}
                  max={12}
                  value={tableRows}
                  onChange={(e) => setTableRows(Number(e.target.value))}
                  className="w-full bg-[#0B0F17] border border-[#232D3F] rounded px-2.5 py-1.5 font-mono text-slate-100"
                />
              </div>
              <div>
                <label className="block text-slate-400 mb-1">Columns</label>
                <input
                  type="number"
                  min={1}
                  max={8}
                  value={tableCols}
                  onChange={(e) => setTableCols(Number(e.target.value))}
                  className="w-full bg-[#0B0F17] border border-[#232D3F] rounded px-2.5 py-1.5 font-mono text-slate-100"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowTableModal(false)}
                className="px-3 py-1.5 rounded bg-[#171F2E] text-xs text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-3.5 py-1.5 rounded bg-blue-600 hover:bg-blue-500 text-xs font-medium text-white"
              >
                Insert
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
