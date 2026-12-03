import React, { useMemo, useState } from 'react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import Papa from 'papaparse';
import {
  Search,
  Copy,
  Check,
  ChevronRight,
  ChevronDown,
  Eye,
  Code2,
} from 'lucide-react';
import { CodeAndTextViewer } from './CodeAndTextViewer';

export const MarkdownViewer: React.FC<{ content: string }> = ({ content }) => {
  const [mode, setMode] = useState<'rendered' | 'raw'>('rendered');

  const sanitizedHtml = useMemo(() => {
    const rawHtml = marked.parse(content, { async: false, gfm: true }) as string;
    return DOMPurify.sanitize(rawHtml, {
      USE_PROFILES: { html: true },
      FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form'],
      FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover'],
    });
  }, [content]);

  return (
    <div className="flex flex-col h-full bg-[#0B0F17]">
      <div className="flex items-center justify-between px-4 py-2 bg-[#111722] border-b border-[#232D3F] text-xs">
        <span className="text-slate-400 font-mono">Sanitized Markdown Preview</span>
        <div className="flex items-center gap-1 bg-[#0B0F17] p-0.5 rounded-md border border-[#232D3F]">
          <button
            onClick={() => setMode('rendered')}
            className={`px-2.5 py-1 rounded flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors ${
              mode === 'rendered'
                ? 'bg-blue-600 text-white'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            <Eye className="w-3.5 h-3.5" /> Rendered
          </button>
          <button
            onClick={() => setMode('raw')}
            className={`px-2.5 py-1 rounded flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors ${
              mode === 'raw'
                ? 'bg-blue-600 text-white'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            <Code2 className="w-3.5 h-3.5" /> Raw Source
          </button>
        </div>
      </div>

      {mode === 'raw' ? (
        <CodeAndTextViewer content={content} extension="md" />
      ) : (
        <div className="flex-1 overflow-auto px-8 py-8">
          <article
            className="max-w-3xl mx-auto dafilemy-markdown"
            dangerouslySetInnerHTML={{ __html: sanitizedHtml }}
          />
        </div>
      )}
    </div>
  );
};

const JsonNode: React.FC<{
  name?: string;
  value: unknown;
  depth?: number;
  search: string;
}> = ({ name, value, depth = 0, search }) => {
  const [expanded, setExpanded] = useState(depth < 2);
  const isObject = value !== null && typeof value === 'object';
  const isArray = Array.isArray(value);

  const matchesSearch =
    Boolean(search) &&
    ((name && name.toLowerCase().includes(search.toLowerCase())) ||
      (!isObject && String(value).toLowerCase().includes(search.toLowerCase())));

  if (!isObject) {
    const valColor =
      typeof value === 'string'
        ? 'text-emerald-400'
        : typeof value === 'number'
        ? 'text-blue-400'
        : typeof value === 'boolean'
        ? 'text-amber-400'
        : 'text-slate-500';

    return (
      <div
        className={`font-mono text-xs py-0.5 pl-4 ${
          matchesSearch ? 'bg-amber-500/20 rounded' : ''
        }`}
      >
        {name !== undefined && <span className="text-violet-300">"{name}": </span>}
        <span className={valColor}>
          {typeof value === 'string' ? `"${value}"` : String(value)}
        </span>
      </div>
    );
  }

  const entries = Object.entries(value as Record<string, unknown>);

  return (
    <div className="font-mono text-xs py-0.5 pl-3">
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        className="flex items-center gap-1 cursor-pointer hover:bg-[#111722] rounded px-1 py-0.5 select-none text-left"
      >
        {expanded ? (
          <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 text-slate-400" />
        )}
        {name !== undefined && <span className="text-violet-300">"{name}": </span>}
        <span className="text-slate-400">
          {isArray ? `Array(${entries.length}) [` : `Object(${entries.length}) {`}
        </span>
        {!expanded && <span className="text-slate-500">...{isArray ? ']' : '}'}</span>}
      </button>
      {expanded && (
        <div className="border-l border-[#232D3F] ml-2 pl-2">
          {entries.map(([k, v]) => (
            <JsonNode
              key={k}
              name={isArray ? undefined : k}
              value={v}
              depth={depth + 1}
              search={search}
            />
          ))}
          <div className="text-slate-400 pl-2">{isArray ? ']' : '}'}</div>
        </div>
      )}
    </div>
  );
};

export const JsonViewer: React.FC<{ content: string }> = ({ content }) => {
  const [search, setSearch] = useState('');
  const [copied, setCopied] = useState(false);
  const [rawMode, setRawMode] = useState(false);

  const parsed = useMemo(() => {
    try {
      return { data: JSON.parse(content) as unknown, error: null as string | null };
    } catch (e) {
      return { data: null, error: e instanceof Error ? e.message : 'Invalid JSON' };
    }
  }, [content]);

  const handleCopy = async () => {
    const formatted = parsed.data ? JSON.stringify(parsed.data, null, 2) : content;
    await navigator.clipboard.writeText(formatted);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  if (parsed.error || rawMode) {
    return (
      <div className="flex flex-col h-full">
        <div className="flex items-center justify-between px-4 py-1.5 bg-[#111722] border-b border-[#232D3F] text-xs">
          <span className="text-amber-300">
            {parsed.error
              ? `Invalid JSON syntax (${parsed.error}) — showing raw source.`
              : 'Raw JSON source view'}
          </span>
          {!parsed.error && (
            <button
              onClick={() => setRawMode(false)}
              className="text-blue-400 hover:underline whitespace-nowrap"
            >
              Switch to Tree View
            </button>
          )}
        </div>
        <div className="flex-1 overflow-hidden">
          <CodeAndTextViewer content={content} extension="json" />
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full bg-[#0B0F17]">
      <div className="flex items-center justify-between px-4 py-2 bg-[#111722] border-b border-[#232D3F] text-xs">
        <div className="flex items-center gap-3">
          <span className="text-emerald-400 font-mono">JSON Tree</span>
          <span className="text-slate-600" aria-hidden="true">·</span>
          <button
            onClick={() => setRawMode(true)}
            className="text-slate-400 hover:text-white transition-colors whitespace-nowrap"
          >
            View Raw Source
          </button>
        </div>

        <div className="flex items-center gap-3">
          <div className="relative">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-2 text-slate-500" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search keys or values..."
              className="pl-8 pr-2.5 py-1 bg-[#0B0F17] border border-[#232D3F] rounded text-xs focus:outline-none focus:border-blue-500"
            />
          </div>
          <button
            onClick={handleCopy}
            className="flex items-center gap-1.5 px-3 py-1 rounded bg-[#171F2E] hover:bg-[#232D3F] whitespace-nowrap shrink-0 transition-colors"
          >
            {copied ? (
              <>
                <Check className="w-3.5 h-3.5 text-emerald-400" /> Copied
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" /> Copy JSON
              </>
            )}
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-auto p-4">
        <JsonNode value={parsed.data} search={search} />
      </div>
    </div>
  );
};

export const CsvViewer: React.FC<{ content: string }> = ({ content }) => {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const pageSize = 100;

  const { headers, rows } = useMemo(() => {
    const parsed = Papa.parse<string[]>(content.trim(), {
      skipEmptyLines: true,
    });
    const allRows = parsed.data || [];
    if (allRows.length === 0) return { headers: [], rows: [] };
    return {
      headers: allRows[0],
      rows: allRows.slice(1),
    };
  }, [content]);

  const filteredRows = useMemo(() => {
    if (!search.trim()) return rows;
    const q = search.toLowerCase();
    return rows.filter((r) => r.some((cell) => String(cell).toLowerCase().includes(q)));
  }, [rows, search]);

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / pageSize));
  const visibleRows = filteredRows.slice((page - 1) * pageSize, page * pageSize);

  return (
    <div className="flex flex-col h-full bg-[#0B0F17]">
      <div className="flex items-center justify-between px-4 py-2 bg-[#111722] border-b border-[#232D3F] text-xs">
        <div className="flex items-center gap-2 text-slate-400 font-mono tabular-nums">
          <span className="text-blue-400">CSV Table</span>
          <span aria-hidden="true">·</span>
          <span>
            {filteredRows.length} rows × {headers.length} columns
          </span>
        </div>

        <div className="flex items-center gap-3">
          <div className="relative">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-2 text-slate-500" />
            <input
              type="text"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder="Filter rows..."
              className="pl-8 pr-2.5 py-1 bg-[#0B0F17] border border-[#232D3F] rounded text-xs focus:outline-none focus:border-blue-500"
            />
          </div>
          <div className="flex items-center gap-1.5">
            <button
              disabled={page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="px-2.5 py-1 rounded bg-[#171F2E] hover:bg-[#232D3F] disabled:opacity-40 transition-colors"
            >
              Prev
            </button>
            <span className="font-mono tabular-nums text-slate-300 px-1">
              {page} / {totalPages}
            </span>
            <button
              disabled={page >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              className="px-2.5 py-1 rounded bg-[#171F2E] hover:bg-[#232D3F] disabled:opacity-40 transition-colors"
            >
              Next
            </button>
          </div>
        </div>
      </div>

      <div className="flex-1 overflow-auto">
        <table className="w-full text-left border-collapse text-xs font-mono tabular-nums">
          <thead className="bg-[#111722] sticky top-0 z-10 border-b border-[#232D3F]">
            <tr>
              <th className="px-3 py-2.5 text-slate-500 border-r border-[#232D3F] w-14 text-right">
                #
              </th>
              {headers.map((h, i) => (
                <th
                  key={i}
                  className="px-3 py-2.5 font-semibold text-slate-200 border-r border-[#232D3F] whitespace-nowrap"
                >
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-[#1E293B]">
            {visibleRows.map((row, rIdx) => (
              <tr key={rIdx} className="hover:bg-[#111722]/70">
                <td className="px-3 py-2 text-slate-500 border-r border-[#1E293B] text-right">
                  {(page - 1) * pageSize + rIdx + 1}
                </td>
                {headers.map((_, cIdx) => (
                  <td
                    key={cIdx}
                    className="px-3 py-2 text-slate-300 border-r border-[#1E293B] whitespace-nowrap max-w-xs truncate"
                    title={row[cIdx]}
                  >
                    {row[cIdx] ?? ''}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};
