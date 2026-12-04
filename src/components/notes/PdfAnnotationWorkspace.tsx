import React, { useCallback, useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import {
  ChevronLeft,
  ChevronRight,
  ZoomIn,
  ZoomOut,
  Pen,
  Highlighter,
  Type,
  Eraser,
  Undo2,
  Save,
  Loader2,
  AlertCircle,
  Trash2,
} from 'lucide-react';
import type {
  DrawingStroke,
  PdfAnnotationPageItem,
  PdfHighlightRect,
  PdfTextAnnotation,
} from '../../shared/types';
import { apiRequest, requestFileStreamUrls } from '../../lib/api';
import { drawStrokeList, safeParseJsonArray } from './noteExportUtils';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url
).toString();

type PdfTool = 'pen' | 'highlight' | 'text' | 'eraser';

interface PdfAnnotationWorkspaceProps {
  fileId: string;
  fileName: string;
  noteId?: string;
}

interface PageAnnotState {
  strokes: DrawingStroke[];
  highlights: PdfHighlightRect[];
  textNotes: PdfTextAnnotation[];
}

const COLORS = ['#EF4444', '#3B82F6', '#10B981', '#F59E0B', '#A855F7', '#111827'];

export const PdfAnnotationWorkspace: React.FC<PdfAnnotationWorkspaceProps> = ({
  fileId,
  fileName,
  noteId,
}) => {
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [pageNumber, setPageNumber] = useState(1);
  const [scale, setScale] = useState(1.25);
  const [loadingPdf, setLoadingPdf] = useState(true);
  const [pdfError, setPdfError] = useState<string | null>(null);

  const [tool, setTool] = useState<PdfTool>('pen');
  const [color, setColor] = useState('#EF4444');
  const [strokeSize, setStrokeSize] = useState(3);
  const [saveState, setSaveState] = useState<'saved' | 'saving' | 'unsaved' | 'error'>('saved');

  // Map of pageNumber -> annotation data
  const [annotationsByPage, setAnnotationsByPage] = useState<Record<number, PageAnnotState>>({});
  const [pageSize, setPageSize] = useState({ width: 800, height: 1050 });
  const [editingTextId, setEditingTextId] = useState<string | null>(null);

  const pdfCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const isDrawingRef = useRef(false);
  const liveStrokeRef = useRef<DrawingStroke | null>(null);
  const liveRectRef = useRef<{ startX: number; startY: number; curX: number; curY: number } | null>(
    null
  );
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const currentAnnot: PageAnnotState = annotationsByPage[pageNumber] || {
    strokes: [],
    highlights: [],
    textNotes: [],
  };

  // Load PDF via authenticated stream token + load persisted annotations separately
  useEffect(() => {
    let cancelled = false;
    setLoadingPdf(true);
    setPdfError(null);

    const init = async () => {
      try {
        const [{ previewUrl }, annotRes] = await Promise.all([
          requestFileStreamUrls(fileId),
          apiRequest<{ pages: PdfAnnotationPageItem[] }>(`/api/pdf-annotations/${fileId}`),
        ]);
        if (cancelled) return;

        const map: Record<number, PageAnnotState> = {};
        for (const a of annotRes.pages || []) {
          map[a.pageNumber] = {
            strokes: safeParseJsonArray<DrawingStroke>(a.strokesJson),
            highlights: safeParseJsonArray<PdfHighlightRect>(a.highlightsJson),
            textNotes: safeParseJsonArray<PdfTextAnnotation>(a.textBoxesJson),
          };
        }
        setAnnotationsByPage(map);

        const task = pdfjsLib.getDocument({ url: previewUrl, withCredentials: true });
        const doc = await task.promise;
        if (cancelled) {
          void doc.cleanup();
          return;
        }
        setPdfDoc(doc);
        setNumPages(doc.numPages);
        setPageNumber(1);
        setLoadingPdf(false);
      } catch (err) {
        if (!cancelled) {
          setPdfError(err instanceof Error ? err.message : 'Unable to load PDF for annotation');
          setLoadingPdf(false);
        }
      }
    };

    void init();
    return () => {
      cancelled = true;
    };
  }, [fileId]);

  // Render PDF page onto background canvas
  useEffect(() => {
    if (!pdfDoc || !pdfCanvasRef.current) return;
    let renderTask: pdfjsLib.RenderTask | null = null;
    let cancelled = false;

    const renderPage = async () => {
      try {
        const page = await pdfDoc.getPage(pageNumber);
        if (cancelled) return;
        const viewport = page.getViewport({ scale });
        const canvas = pdfCanvasRef.current!;
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        setPageSize({ width: canvas.width, height: canvas.height });

        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        renderTask = page.render({ canvasContext: ctx, viewport, canvas });
        await renderTask.promise;
      } catch {
        // Ignore cancelled renders
      }
    };

    void renderPage();
    return () => {
      cancelled = true;
      renderTask?.cancel();
    };
  }, [pdfDoc, pageNumber, scale]);

  // Persist current page annotations to backend (non-destructive, stored separately from PDF)
  const persistPageAnnotations = useCallback(
    async (pg: number, data: PageAnnotState) => {
      setSaveState('saving');
      try {
        await apiRequest(`/api/pdf-annotations/${fileId}/pages/${pg}`, {
          method: 'PUT',
          body: JSON.stringify({
            noteId: noteId || null,
            strokesJson: JSON.stringify(data.strokes),
            highlightsJson: JSON.stringify(data.highlights),
            textBoxesJson: JSON.stringify(data.textNotes),
          }),
        });
        setSaveState('saved');
      } catch {
        setSaveState('error');
      }
    },
    [fileId, noteId]
  );

  const scheduleSave = useCallback(
    (pg: number, data: PageAnnotState) => {
      setSaveState('unsaved');
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      saveTimerRef.current = setTimeout(() => {
        void persistPageAnnotations(pg, data);
      }, 900);
    },
    [persistPageAnnotations]
  );

  const updateCurrentPageAnnot = useCallback(
    (updater: (prev: PageAnnotState) => PageAnnotState) => {
      setAnnotationsByPage((prev) => {
        const existing = prev[pageNumber] || { strokes: [], highlights: [], textNotes: [] };
        const next = updater(existing);
        scheduleSave(pageNumber, next);
        return { ...prev, [pageNumber]: next };
      });
    },
    [pageNumber, scheduleSave]
  );

  // Redraw overlay canvas (strokes + highlights in normalized 0..1 coordinates scaled to current pageSize)
  const redrawOverlay = useCallback(() => {
    const canvas = overlayCanvasRef.current;
    if (!canvas) return;
    canvas.width = pageSize.width;
    canvas.height = pageSize.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    // Draw saved highlight rectangles
    for (const h of currentAnnot.highlights) {
      ctx.save();
      ctx.fillStyle = h.color;
      ctx.globalAlpha = 0.34;
      ctx.fillRect(
        h.x * canvas.width,
        h.y * canvas.height,
        h.w * canvas.width,
        h.h * canvas.height
      );
      ctx.restore();
    }

    // Draw live highlight preview
    if (liveRectRef.current) {
      const r = liveRectRef.current;
      ctx.save();
      ctx.fillStyle = color === '#111827' ? '#FACC15' : color;
      ctx.globalAlpha = 0.32;
      ctx.fillRect(
        Math.min(r.startX, r.curX) * canvas.width,
        Math.min(r.startY, r.curY) * canvas.height,
        Math.abs(r.curX - r.startX) * canvas.width,
        Math.abs(r.curY - r.startY) * canvas.height
      );
      ctx.restore();
    }

    // Convert normalized strokes back to pixel coordinates for rendering
    const denormalize = (s: DrawingStroke): DrawingStroke => ({
      ...s,
      points: s.points.map((p) => ({
        ...p,
        x: p.x * canvas.width,
        y: p.y * canvas.height,
      })),
    });

    drawStrokeList(ctx, currentAnnot.strokes.map(denormalize));
    if (liveStrokeRef.current) {
      drawStrokeList(ctx, [denormalize(liveStrokeRef.current)]);
    }
  }, [color, currentAnnot.highlights, currentAnnot.strokes, pageSize.height, pageSize.width]);

  useEffect(() => {
    redrawOverlay();
  }, [redrawOverlay]);

  const toNormalizedPoint = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = overlayCanvasRef.current!.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
      pressure: e.pointerType === 'pen' ? e.pressure || 0.5 : 0.5,
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    const pt = toNormalizedPoint(e);

    if (tool === 'text') {
      const newNote: PdfTextAnnotation = {
        id: crypto.randomUUID(),
        x: pt.x,
        y: pt.y,
        text: 'Annotation note',
        color,
        fontSize: 13,
      };
      updateCurrentPageAnnot((prev) => ({
        ...prev,
        textNotes: [...prev.textNotes, newNote],
      }));
      setEditingTextId(newNote.id);
      return;
    }

    if (tool === 'eraser') {
      isDrawingRef.current = true;
      const radius = 0.025;
      updateCurrentPageAnnot((prev) => ({
        ...prev,
        strokes: prev.strokes.filter(
          (s) => !s.points.some((p) => Math.hypot(p.x - pt.x, p.y - pt.y) < radius)
        ),
        highlights: prev.highlights.filter(
          (h) =>
            !(
              pt.x >= h.x &&
              pt.x <= h.x + h.w &&
              pt.y >= h.y &&
              pt.y <= h.y + h.h
            )
        ),
      }));
      return;
    }

    if (tool === 'highlight') {
      isDrawingRef.current = true;
      liveRectRef.current = { startX: pt.x, startY: pt.y, curX: pt.x, curY: pt.y };
      return;
    }

    isDrawingRef.current = true;
    liveStrokeRef.current = {
      id: crypto.randomUUID(),
      tool: 'pen',
      color,
      size: strokeSize,
      opacity: 1,
      points: [pt],
    };
    redrawOverlay();
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isDrawingRef.current) return;
    const pt = toNormalizedPoint(e);

    if (tool === 'highlight' && liveRectRef.current) {
      liveRectRef.current.curX = pt.x;
      liveRectRef.current.curY = pt.y;
      redrawOverlay();
      return;
    }

    if (tool === 'pen' && liveStrokeRef.current) {
      liveStrokeRef.current.points.push(pt);
      redrawOverlay();
    }
  };

  const handlePointerUp = () => {
    if (!isDrawingRef.current) return;
    isDrawingRef.current = false;

    if (tool === 'highlight' && liveRectRef.current) {
      const r = liveRectRef.current;
      liveRectRef.current = null;
      const w = Math.abs(r.curX - r.startX);
      const h = Math.abs(r.curY - r.startY);
      if (w > 0.008 && h > 0.005) {
        const rect: PdfHighlightRect = {
          id: crypto.randomUUID(),
          x: Math.min(r.startX, r.curX),
          y: Math.min(r.startY, r.curY),
          w,
          h,
          color: color === '#111827' ? '#FACC15' : color,
        };
        updateCurrentPageAnnot((prev) => ({
          ...prev,
          highlights: [...prev.highlights, rect],
        }));
      }
      return;
    }

    if (tool === 'pen' && liveStrokeRef.current) {
      const finished = liveStrokeRef.current;
      liveStrokeRef.current = null;
      updateCurrentPageAnnot((prev) => ({
        ...prev,
        strokes: [...prev.strokes, finished],
      }));
    }
  };

  const handleUndoLast = () => {
    updateCurrentPageAnnot((prev) => {
      if (prev.strokes.length > 0) {
        return { ...prev, strokes: prev.strokes.slice(0, -1) };
      }
      if (prev.highlights.length > 0) {
        return { ...prev, highlights: prev.highlights.slice(0, -1) };
      }
      return prev;
    });
  };

  if (loadingPdf) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-3 text-slate-400">
        <Loader2 className="w-6 h-6 animate-spin text-blue-400" />
        <span className="text-xs font-mono">Loading PDF & saved annotations...</span>
      </div>
    );
  }

  if (pdfError) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-2 text-red-400 p-6">
        <AlertCircle className="w-8 h-8" />
        <p className="text-xs">{pdfError}</p>
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-[#090D14]">
      {/* PDF Annotation Toolbar */}
      <div className="px-4 py-2 bg-[#111722] border-b border-[#232D3F] flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { id: 'pen', label: 'Draw', icon: Pen },
              { id: 'highlight', label: 'Highlight', icon: Highlighter },
              { id: 'text', label: 'Text Note', icon: Type },
              { id: 'eraser', label: 'Eraser', icon: Eraser },
            ] as const
          ).map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => setTool(id)}
              className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md transition-colors whitespace-nowrap ${
                tool === id
                  ? 'bg-blue-600 text-white font-medium'
                  : 'text-slate-300 hover:bg-[#171F2E]'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{label}</span>
            </button>
          ))}

          <div className="flex items-center gap-1 pl-2 border-l border-[#232D3F]">
            {COLORS.map((c) => (
              <button
                key={c}
                type="button"
                onClick={() => setColor(c)}
                className={`w-4 h-4 rounded-full border border-[#334155] ${
                  color === c ? 'ring-2 ring-white ring-offset-1 ring-offset-[#111722]' : ''
                }`}
                style={{ backgroundColor: c }}
              />
            ))}
          </div>

          <input
            type="range"
            min={1}
            max={10}
            value={strokeSize}
            onChange={(e) => setStrokeSize(Number(e.target.value))}
            aria-label="Pen thickness"
            className="w-16 accent-blue-500 ml-1"
          />

          <button
            type="button"
            onClick={handleUndoLast}
            title="Undo Last Mark"
            className="p-1.5 rounded bg-[#171F2E] hover:bg-[#232D3F] text-slate-300"
          >
            <Undo2 className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1 bg-[#0B0F17] border border-[#232D3F] rounded px-1">
            <button
              type="button"
              disabled={pageNumber <= 1}
              onClick={() => setPageNumber((p) => Math.max(1, p - 1))}
              className="p-1 text-slate-300 disabled:opacity-35"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <span className="font-mono tabular-nums text-[11px] px-1 text-slate-200">
              {pageNumber} / {numPages}
            </span>
            <button
              type="button"
              disabled={pageNumber >= numPages}
              onClick={() => setPageNumber((p) => Math.min(numPages, p + 1))}
              className="p-1 text-slate-300 disabled:opacity-35"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="flex items-center gap-0.5 bg-[#0B0F17] border border-[#232D3F] rounded px-1">
            <button
              type="button"
              onClick={() => setScale((s) => Math.max(0.7, +(s - 0.15).toFixed(2)))}
              className="p-1 text-slate-300"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <span className="font-mono tabular-nums text-[11px] px-1 text-slate-300">
              {Math.round(scale * 100)}%
            </span>
            <button
              type="button"
              onClick={() => setScale((s) => Math.min(2.2, +(s + 0.15).toFixed(2)))}
              className="p-1 text-slate-300"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => void persistPageAnnotations(pageNumber, currentAnnot)}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium whitespace-nowrap"
          >
            <Save className="w-3.5 h-3.5" />
            {saveState === 'saving'
              ? 'Saving...'
              : saveState === 'saved'
              ? 'Saved'
              : saveState === 'error'
              ? 'Retry Save'
              : 'Save'}
          </button>
        </div>
      </div>

      {/* Info strip */}
      <div className="px-4 py-1.5 bg-[#0F1522] border-b border-[#232D3F] flex items-center justify-between text-[11px] text-slate-400">
        <span className="truncate font-mono">Source PDF: {fileName}</span>
        <span className="shrink-0 text-emerald-400/90">
          Non-destructive layer · Original PDF untouched
        </span>
      </div>

      {/* PDF + Annotation Layer */}
      <div className="flex-1 overflow-auto p-6 flex justify-center items-start">
        <div
          className="relative shadow-2xl border border-[#232D3F] rounded-lg overflow-hidden bg-white"
          style={{ width: pageSize.width, height: pageSize.height }}
        >
          <canvas ref={pdfCanvasRef} className="block" />
          <canvas
            ref={overlayCanvasRef}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            style={{
              touchAction: 'none',
              cursor:
                tool === 'text' ? 'text' : tool === 'eraser' ? 'cell' : 'crosshair',
            }}
            className="absolute inset-0 w-full h-full"
          />

          {/* Draggable/Editable Text Annotations */}
          {currentAnnot.textNotes.map((note) => (
            <div
              key={note.id}
              style={{
                left: `${note.x * 100}%`,
                top: `${note.y * 100}%`,
                borderColor: note.color || '#3B82F6',
              }}
              className="absolute z-20 -translate-x-2 -translate-y-2 max-w-[220px] bg-[#111722]/95 border rounded-lg p-2 shadow-xl text-xs text-slate-100"
            >
              {editingTextId === note.id ? (
                <div className="space-y-1.5">
                  <textarea
                    autoFocus
                    rows={2}
                    value={note.text}
                    onChange={(e) => {
                      const val = e.target.value;
                      updateCurrentPageAnnot((prev) => ({
                        ...prev,
                        textNotes: prev.textNotes.map((t) =>
                          t.id === note.id ? { ...t, text: val } : t
                        ),
                      }));
                    }}
                    className="w-full bg-[#0B0F17] border border-[#232D3F] rounded p-1.5 text-xs text-slate-100 focus:outline-none"
                  />
                  <div className="flex items-center justify-between">
                    <button
                      type="button"
                      onClick={() => {
                        updateCurrentPageAnnot((prev) => ({
                          ...prev,
                          textNotes: prev.textNotes.filter((t) => t.id !== note.id),
                        }));
                        setEditingTextId(null);
                      }}
                      className="text-red-400 hover:text-red-300"
                      title="Delete annotation"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingTextId(null)}
                      className="px-2 py-0.5 rounded bg-blue-600 text-[11px] text-white"
                    >
                      Done
                    </button>
                  </div>
                </div>
              ) : (
                <div
                  onClick={() => setEditingTextId(note.id)}
                  className="cursor-pointer whitespace-pre-wrap leading-snug"
                >
                  {note.text}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
