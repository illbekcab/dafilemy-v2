import React, { useMemo, useState } from 'react';
import Prism from 'prismjs';
import DOMPurify from 'dompurify';
import 'prismjs/components/prism-javascript';
import 'prismjs/components/prism-typescript';
import 'prismjs/components/prism-jsx';
import 'prismjs/components/prism-tsx';
import 'prismjs/components/prism-python';
import 'prismjs/components/prism-c';
import 'prismjs/components/prism-cpp';
import 'prismjs/components/prism-java';
import 'prismjs/components/prism-go';
import 'prismjs/components/prism-rust';
import 'prismjs/components/prism-sql';
import 'prismjs/components/prism-bash';
import 'prismjs/components/prism-json';
import 'prismjs/components/prism-css';
import 'prismjs/components/prism-markup';
import 'prismjs/components/prism-yaml';
import { Copy, Check, Search } from 'lucide-react';
import { getPrismLanguage } from '../../shared/fileTypes';

interface CodeAndTextViewerProps {
  content: string;
  extension: string;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export const CodeAndTextViewer: React.FC<CodeAndTextViewerProps> = ({
  content,
  extension,
}) => {
  const [copied, setCopied] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');

  const language = getPrismLanguage(extension);
  const lines = useMemo(() => content.split(/\r?\n/), [content]);

  const matchingLineNumbers = useMemo(() => {
    if (!searchTerm.trim()) return new Set<number>();
    const lower = searchTerm.toLowerCase();
    const set = new Set<number>();
    lines.forEach((line, idx) => {
      if (line.toLowerCase().includes(lower)) set.add(idx + 1);
    });
    return set;
  }, [lines, searchTerm]);

  const highlightedLines = useMemo(() => {
    const grammar = Prism.languages[language] || Prism.languages.clike;
    return lines.map((line) => {
      if (!grammar) return escapeHtml(line || ' ');
      try {
        const raw = Prism.highlight(line || ' ', grammar, language);
        return DOMPurify.sanitize(raw, {
          ALLOWED_TAGS: ['span'],
          ALLOWED_ATTR: ['class'],
        });
      } catch {
        return escapeHtml(line || ' ');
      }
    });
  }, [lines, language]);

  const handleCopy = async () => {
    await navigator.clipboard.writeText(content);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="flex flex-col h-full bg-[#0B0F17] text-[#E6EDF3]">
      <div className="flex items-center justify-between px-4 py-2 bg-[#111722] border-b border-[#232D3F] text-xs">
        <div className="flex items-center gap-2 text-slate-400 font-mono tabular-nums">
          <span className="text-blue-400">{extension || 'txt'}</span>
          <span aria-hidden="true">·</span>
          <span>{lines.length} lines</span>
          <span aria-hidden="true">·</span>
          <span>Read-only</span>
          {matchingLineNumbers.size > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span className="text-amber-400">{matchingLineNumbers.size} matches</span>
            </>
          )}
        </div>

        <div className="flex items-center gap-3">
          <div className="relative">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-2 text-slate-500" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Find in file..."
              className="pl-8 pr-2.5 py-1 bg-[#0B0F17] border border-[#232D3F] rounded text-xs focus:outline-none focus:border-blue-500"
            />
          </div>
          <button
            onClick={handleCopy}
            className="flex items-center gap-1.5 px-3 py-1 rounded bg-[#171F2E] hover:bg-[#232D3F] text-slate-200 transition-colors whitespace-nowrap shrink-0"
          >
            {copied ? (
              <>
                <Check className="w-3.5 h-3.5 text-emerald-400" /> Copied
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" /> Copy
              </>
            )}
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-auto font-mono text-[13px] leading-6 py-3 select-text">
        <table className="w-full border-collapse">
          <tbody>
            {highlightedLines.map((htmlLine, idx) => {
              const lineNum = idx + 1;
              const isMatch = matchingLineNumbers.has(lineNum);
              return (
                <tr
                  key={lineNum}
                  className={
                    isMatch
                      ? 'bg-amber-500/15 hover:bg-amber-500/20'
                      : 'hover:bg-[#111722]/70'
                  }
                >
                  <td className="w-14 px-3 text-right select-none text-slate-500 tabular-nums border-r border-[#1E293B] align-top">
                    {lineNum}
                  </td>
                  <td
                    className="pl-4 pr-6 whitespace-pre"
                    dangerouslySetInnerHTML={{ __html: htmlLine }}
                  />
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
};
