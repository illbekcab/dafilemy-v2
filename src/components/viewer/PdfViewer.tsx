import React, { useEffect, useRef, useState, useCallback } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  ZoomIn,
  ZoomOut,
  Maximize2,
  Search,
  Loader2,
  AlertTriangle,
} from 'lucide-react';
import * as pdfjsLib from 'pdfjs-dist';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url
).toString();

interface PdfViewerProps {
  previewUrl: string;
}

export const PdfViewer: React.FC<PdfViewerProps> = ({ previewUrl }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [pageNumber, setPageNumber] = useState(1);
  const [numPages, setNumPages] = useState(0);
  const [scale, setScale] = useState(1.25);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchMatches, setSearchMatches] = useState<number[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    let isCancelled = false;
    setLoading(true);
    setError(null);

    const loadingTask = pdfjsLib.getDocument({
      url: previewUrl,
      rangeChunkSize: 65536,
    });

    loadingTask.promise
      .then((doc) => {
        if (isCancelled) {
          void doc.cleanup();
          return;
        }
        setPdfDoc(doc);
        setNumPages(doc.numPages);
        setPageNumber(1);
        setLoading(false);
      })
      .catch((err: Error) => {
        if (!isCancelled) {
          setError(err.message || 'Failed to render PDF document');
          setLoading(false);
        }
      });

    return () => {
      isCancelled = true;
      loadingTask.destroy();
    };
  }, [previewUrl]);

  const renderPage = useCallback(
    async (pageNum: number, currentScale: number) => {
      if (!pdfDoc || !canvasRef.current) return;
      try {
        const page = await pdfDoc.getPage(pageNum);
        const viewport = page.getViewport({ scale: currentScale });
        const canvas = canvasRef.current;
        const context = canvas.getContext('2d');
        if (!context) return;

        canvas.height = viewport.height;
        canvas.width = viewport.width;

        const renderParams = {
          canvasContext: context,
          canvas,
          viewport,
        };
        await page.render(renderParams as Parameters<typeof page.render>[0]).promise;
      } catch {
        // Ignore cancelled render pass
      }
    },
    [pdfDoc]
  );

  useEffect(() => {
    renderPage(pageNumber, scale);
  }, [pageNumber, scale, renderPage]);

  const handleFitWidth = async () => {
    if (!pdfDoc || !containerRef.current) return;
    const page = await pdfDoc.getPage(pageNumber);
    const unscaled = page.getViewport({ scale: 1 });
    const containerWidth = containerRef.current.clientWidth - 48;
    if (containerWidth > 100) {
      setScale(Number((containerWidth / unscaled.width).toFixed(2)));
    }
  };

  const handleSearchInPdf = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pdfDoc || !searchQuery.trim()) return;
    setSearching(true);
    const matches: number[] = [];
    const q = searchQuery.toLowerCase();

    for (let i = 1; i <= pdfDoc.numPages; i++) {
      const page = await pdfDoc.getPage(i);
      const textContent = await page.getTextContent();
      const pageText = textContent.items
        .map((item) => ('str' in item ? item.str : ''))
        .join(' ')
        .toLowerCase();
      if (pageText.includes(q)) {
        matches.push(i);
      }
    }
    setSearchMatches(matches);
    if (matches.length > 0) {
      setPageNumber(matches[0]);
    }
    setSearching(false);
  };

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-3 text-slate-400">
        <Loader2 className="w-7 h-7 animate-spin text-blue-400" />
        <span className="text-xs font-mono">Rendering PDF inside Dafilemy...</span>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-3 text-red-400 p-6">
        <AlertTriangle className="w-9 h-9" />
        <p className="text-sm font-medium">{error}</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full bg-[#0B0F17]">
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2 bg-[#111722] border-b border-[#232D3F] text-xs">
        <div className="flex items-center gap-2">
          <button
            onClick={() => setPageNumber((p) => Math.max(1, p - 1))}
            disabled={pageNumber <= 1}
            className="p-1.5 rounded bg-[#171F2E] hover:bg-[#232D3F] disabled:opacity-40 transition-colors"
            title="Previous Page"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>
          <span className="font-mono tabular-nums text-slate-300">
            Page {pageNumber} / {numPages}
          </span>
          <button
            onClick={() => setPageNumber((p) => Math.min(numPages, p + 1))}
            disabled={pageNumber >= numPages}
            className="p-1.5 rounded bg-[#171F2E] hover:bg-[#232D3F] disabled:opacity-40 transition-colors"
            title="Next Page"
          >
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => setScale((s) => Math.max(0.5, Number((s - 0.25).toFixed(2))))}
            className="p-1.5 rounded bg-[#171F2E] hover:bg-[#232D3F] transition-colors"
            title="Zoom Out"
          >
            <ZoomOut className="w-4 h-4" />
          </button>
          <span className="font-mono tabular-nums w-12 text-center text-slate-300">
            {Math.round(scale * 100)}%
          </span>
          <button
            onClick={() => setScale((s) => Math.min(3, Number((s + 0.25).toFixed(2))))}
            className="p-1.5 rounded bg-[#171F2E] hover:bg-[#232D3F] transition-colors"
            title="Zoom In"
          >
            <ZoomIn className="w-4 h-4" />
          </button>
          <button
            onClick={handleFitWidth}
            className="px-2.5 py-1 rounded bg-[#171F2E] hover:bg-[#232D3F] flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors"
          >
            <Maximize2 className="w-3.5 h-3.5" /> Fit Width
          </button>
        </div>

        <form onSubmit={handleSearchInPdf} className="flex items-center gap-2">
          <div className="relative">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-2 text-slate-500" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search in PDF..."
              className="pl-8 pr-2.5 py-1 bg-[#0B0F17] border border-[#232D3F] rounded text-xs focus:outline-none focus:border-blue-500"
            />
          </div>
          <button
            type="submit"
            disabled={searching}
            className="px-3 py-1 bg-blue-600 hover:bg-blue-500 text-white rounded text-xs font-medium whitespace-nowrap shrink-0 transition-colors"
          >
            {searching ? 'Searching...' : 'Find'}
          </button>
          {searchMatches.length > 0 && (
            <span className="text-blue-400 font-mono tabular-nums">
              p.{searchMatches.join(', ')}
            </span>
          )}
        </form>
      </div>

      <div
        ref={containerRef}
        className="flex-1 overflow-auto flex justify-center p-6 bg-[#070A10]"
      >
        <canvas
          ref={canvasRef}
          className="shadow-2xl border border-[#232D3F] bg-white max-w-none"
        />
      </div>
    </div>
  );
};
