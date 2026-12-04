import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Pen,
  Pencil,
  Highlighter,
  Eraser,
  Lasso,
  Hand,
  Undo2,
  Redo2,
  Trash2,
  ZoomIn,
  ZoomOut,
  Plus,
  ChevronLeft,
  ChevronRight,
  Download,
  Maximize2,
  X,
} from 'lucide-react';
import type {
  DrawingStroke,
  NotePageItem,
  PaperBackground,
  StrokePoint,
} from '../../shared/types';
import {
  downloadBlob,
  drawPaperBackground,
  drawStrokeList,
  renderPageToPngDataUrl,
  safeParseJsonArray,
} from './noteExportUtils';

type CanvasTool = 'pen' | 'pencil' | 'highlighter' | 'eraser' | 'lasso' | 'pan';

interface HandwritingCanvasProps {
  pages: NotePageItem[];
  onSavePage: (pageId: string, strokes: DrawingStroke[], background: PaperBackground) => void;
  onAddPage: (background: PaperBackground) => Promise<void>;
  onDeletePage: (pageId: string) => Promise<void>;
  noteTitle?: string;
}

const PEN_COLORS = [
  '#E6EDF3',
  '#60A5FA',
  '#34D399',
  '#FBBF24',
  '#F87171',
  '#C084FC',
  '#FB923C',
  '#111827',
];

const BACKGROUNDS: Array<{ value: PaperBackground; label: string }> = [
  { value: 'BLANK', label: 'Blank' },
  { value: 'RULED', label: 'Ruled' },
  { value: 'GRID', label: 'Grid' },
  { value: 'DOT', label: 'Dot' },
];

function pointInPolygon(x: number, y: number, polygon: StrokePoint[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].x;
    const yi = polygon[i].y;
    const xj = polygon[j].x;
    const yj = polygon[j].y;
    const intersect =
      yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 0.0001) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function getBounds(strokes: DrawingStroke[]): {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
} | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const s of strokes) {
    for (const p of s.points) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
  }
  if (!Number.isFinite(minX)) return null;
  return { minX: minX - 10, minY: minY - 10, maxX: maxX + 10, maxY: maxY + 10 };
}

export const HandwritingCanvas: React.FC<HandwritingCanvasProps> = ({
  pages,
  onSavePage,
  onAddPage,
  onDeletePage,
  noteTitle = 'handwriting',
}) => {
  const [activePageIndex, setActivePageIndex] = useState(0);
  const [tool, setTool] = useState<CanvasTool>('pen');
  const [color, setColor] = useState('#E6EDF3');
  const [strokeSize, setStrokeSize] = useState(3);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [addingPage, setAddingPage] = useState(false);

  const safeIndex = Math.min(activePageIndex, Math.max(0, pages.length - 1));
  const activePage: NotePageItem = pages[safeIndex] || {
    id: 'virtual-page-1',
    noteId: '',
    pageNumber: 1,
    background: 'RULED' as PaperBackground,
    width: 1200,
    height: 1500,
    strokesJson: '[]',
    thumbnailDataUrl: null,
    createdAt: '',
    updatedAt: '',
  };

  const [strokes, setStrokes] = useState<DrawingStroke[]>(
    safeParseJsonArray<DrawingStroke>(activePage.strokesJson)
  );
  const [background, setBackground] = useState<PaperBackground>(activePage.background || 'RULED');
  const [undoStack, setUndoStack] = useState<DrawingStroke[][]>([]);
  const [redoStack, setRedoStack] = useState<DrawingStroke[][]>([]);

  // Lasso selection state
  const [lassoPath, setLassoPath] = useState<StrokePoint[]>([]);
  const [selectedStrokeIds, setSelectedStrokeIds] = useState<Set<string>>(new Set());

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const activeStrokeRef = useRef<DrawingStroke | null>(null);
  const isDrawingRef = useRef(false);
  const panStartRef = useRef<{ x: number; y: number; origX: number; origY: number } | null>(null);
  const dragModeRef = useRef<'none' | 'move' | 'resize'>('none');
  const dragStartRef = useRef<{
    x: number;
    y: number;
    origStrokes: DrawingStroke[];
    bounds: { minX: number; minY: number; maxX: number; maxY: number };
  } | null>(null);
  const lastPageKeyRef = useRef<string>('');

  // Sync local state when switching pages
  useEffect(() => {
    const key = `${activePage.id}:${activePage.pageNumber}`;
    if (key !== lastPageKeyRef.current) {
      lastPageKeyRef.current = key;
      setStrokes(safeParseJsonArray<DrawingStroke>(activePage.strokesJson));
      setBackground(activePage.background || 'RULED');
      setUndoStack([]);
      setRedoStack([]);
      setSelectedStrokeIds(new Set());
      setLassoPath([]);
    }
  }, [activePage]);

  const selectedBounds = useMemo(() => {
    if (selectedStrokeIds.size === 0) return null;
    const chosen = strokes.filter((s) => selectedStrokeIds.has(s.id));
    return getBounds(chosen);
  }, [selectedStrokeIds, strokes]);

  const commitStrokes = useCallback(
    (next: DrawingStroke[], pushUndo = true) => {
      if (pushUndo) {
        setUndoStack((prev) => [...prev.slice(-49), strokes]);
        setRedoStack([]);
      }
      setStrokes(next);
      onSavePage(activePage.id, next, background);
    },
    [activePage.id, background, onSavePage, strokes]
  );

  // Render canvas cleanly
  const redrawCanvas = useCallback(
    (overrideStrokes?: DrawingStroke[], liveStroke?: DrawingStroke | null) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const width = activePage.width || 1200;
      const height = activePage.height || 1500;
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }

      drawPaperBackground(ctx, background, width, height, true);
      const list = overrideStrokes ?? strokes;
      drawStrokeList(ctx, list);
      if (liveStroke) {
        drawStrokeList(ctx, [liveStroke]);
      }

      // Draw active lasso polygon
      if (lassoPath.length > 1) {
        ctx.save();
        ctx.strokeStyle = '#60A5FA';
        ctx.fillStyle = 'rgba(59, 130, 246, 0.12)';
        ctx.lineWidth = 2;
        ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.moveTo(lassoPath[0].x, lassoPath[0].y);
        for (let i = 1; i < lassoPath.length; i++) {
          ctx.lineTo(lassoPath[i].x, lassoPath[i].y);
        }
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }

      // Draw selection bounding box + resize handle
      const selBounds =
        selectedStrokeIds.size > 0
          ? getBounds(list.filter((s) => selectedStrokeIds.has(s.id)))
          : null;
      if (selBounds) {
        ctx.save();
        ctx.strokeStyle = '#3B82F6';
        ctx.lineWidth = 1.8;
        ctx.setLineDash([5, 4]);
        ctx.strokeRect(
          selBounds.minX,
          selBounds.minY,
          selBounds.maxX - selBounds.minX,
          selBounds.maxY - selBounds.minY
        );
        ctx.setLineDash([]);
        ctx.fillStyle = '#3B82F6';
        ctx.fillRect(selBounds.maxX - 7, selBounds.maxY - 7, 14, 14);
        ctx.strokeStyle = '#FFFFFF';
        ctx.lineWidth = 1.5;
        ctx.strokeRect(selBounds.maxX - 7, selBounds.maxY - 7, 14, 14);
        ctx.restore();
      }
    },
    [activePage.height, activePage.width, background, lassoPath, selectedStrokeIds, strokes]
  );

  useEffect(() => {
    redrawCanvas();
  }, [redrawCanvas]);

  const toCanvasPoint = (e: React.PointerEvent<HTMLCanvasElement>): StrokePoint => {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY,
      pressure: e.pointerType === 'pen' ? e.pressure || 0.5 : 0.5,
    };
  };

  const eraseAtPoint = (pt: StrokePoint, list: DrawingStroke[]): DrawingStroke[] => {
    const threshold = Math.max(14, strokeSize * 3.5);
    const threshSq = threshold * threshold;
    return list.filter((s) => {
      for (const p of s.points) {
        const dx = p.x - pt.x;
        const dy = p.y - pt.y;
        if (dx * dx + dy * dy <= threshSq) return false;
      }
      return true;
    });
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);

    if (tool === 'pan') {
      panStartRef.current = { x: e.clientX, y: e.clientY, origX: pan.x, origY: pan.y };
      return;
    }

    const pt = toCanvasPoint(e);

    if (tool === 'lasso') {
      if (selectedBounds) {
        // Check resize handle (bottom-right)
        if (
          Math.abs(pt.x - selectedBounds.maxX) <= 16 &&
          Math.abs(pt.y - selectedBounds.maxY) <= 16
        ) {
          dragModeRef.current = 'resize';
          dragStartRef.current = {
            x: pt.x,
            y: pt.y,
            origStrokes: strokes,
            bounds: selectedBounds,
          };
          return;
        }
        // Check inside selection box -> move
        if (
          pt.x >= selectedBounds.minX &&
          pt.x <= selectedBounds.maxX &&
          pt.y >= selectedBounds.minY &&
          pt.y <= selectedBounds.maxY
        ) {
          dragModeRef.current = 'move';
          dragStartRef.current = {
            x: pt.x,
            y: pt.y,
            origStrokes: strokes,
            bounds: selectedBounds,
          };
          return;
        }
      }

      // Start a new lasso polygon
      setSelectedStrokeIds(new Set());
      setLassoPath([pt]);
      isDrawingRef.current = true;
      return;
    }

    if (tool === 'eraser') {
      isDrawingRef.current = true;
      const remaining = eraseAtPoint(pt, strokes);
      if (remaining.length !== strokes.length) {
        commitStrokes(remaining, true);
      }
      return;
    }

    // Pen, Pencil, Highlighter
    isDrawingRef.current = true;
    const width = tool === 'highlighter' ? Math.max(14, strokeSize * 4) : strokeSize;
    const opacity = tool === 'highlighter' ? 0.35 : tool === 'pencil' ? 0.72 : 1;
    const stroke: DrawingStroke = {
      id: crypto.randomUUID(),
      tool,
      color,
      size: width,
      opacity,
      points: [pt],
    };
    activeStrokeRef.current = stroke;
    redrawCanvas(strokes, stroke);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (tool === 'pan' && panStartRef.current) {
      const dx = e.clientX - panStartRef.current.x;
      const dy = e.clientY - panStartRef.current.y;
      setPan({ x: panStartRef.current.origX + dx, y: panStartRef.current.origY + dy });
      return;
    }

    const pt = toCanvasPoint(e);

    if (tool === 'lasso' && dragStartRef.current && dragModeRef.current !== 'none') {
      const { x: startX, y: startY, origStrokes, bounds } = dragStartRef.current;
      if (dragModeRef.current === 'move') {
        const dx = pt.x - startX;
        const dy = pt.y - startY;
        const moved = origStrokes.map((s) =>
          selectedStrokeIds.has(s.id)
            ? { ...s, points: s.points.map((p) => ({ ...p, x: p.x + dx, y: p.y + dy })) }
            : s
        );
        setStrokes(moved);
      } else if (dragModeRef.current === 'resize') {
        const origW = Math.max(20, bounds.maxX - bounds.minX);
        const origH = Math.max(20, bounds.maxY - bounds.minY);
        const scaleX = Math.max(0.25, Math.min(4, (pt.x - bounds.minX) / origW));
        const scaleY = Math.max(0.25, Math.min(4, (pt.y - bounds.minY) / origH));
        const resized = origStrokes.map((s) =>
          selectedStrokeIds.has(s.id)
            ? {
                ...s,
                points: s.points.map((p) => ({
                  ...p,
                  x: bounds.minX + (p.x - bounds.minX) * scaleX,
                  y: bounds.minY + (p.y - bounds.minY) * scaleY,
                })),
              }
            : s
        );
        setStrokes(resized);
      }
      return;
    }

    if (!isDrawingRef.current) return;

    if (tool === 'lasso') {
      setLassoPath((prev) => [...prev, pt]);
      return;
    }

    if (tool === 'eraser') {
      const remaining = eraseAtPoint(pt, strokes);
      if (remaining.length !== strokes.length) {
        setStrokes(remaining);
      }
      return;
    }

    if (activeStrokeRef.current) {
      activeStrokeRef.current.points.push(pt);
      redrawCanvas(strokes, activeStrokeRef.current);
    }
  };

  const handlePointerUp = () => {
    if (tool === 'pan') {
      panStartRef.current = null;
      return;
    }

    if (tool === 'lasso' && dragStartRef.current && dragModeRef.current !== 'none') {
      setUndoStack((prev) => [...prev.slice(-49), dragStartRef.current!.origStrokes]);
      setRedoStack([]);
      onSavePage(activePage.id, strokes, background);
      dragModeRef.current = 'none';
      dragStartRef.current = null;
      return;
    }

    if (!isDrawingRef.current) return;
    isDrawingRef.current = false;

    if (tool === 'lasso') {
      if (lassoPath.length >= 3) {
        const hitIds = new Set<string>();
        for (const s of strokes) {
          if (s.points.some((p) => pointInPolygon(p.x, p.y, lassoPath))) {
            hitIds.add(s.id);
          }
        }
        setSelectedStrokeIds(hitIds);
      }
      setLassoPath([]);
      return;
    }

    if (tool === 'eraser') {
      onSavePage(activePage.id, strokes, background);
      return;
    }

    if (activeStrokeRef.current) {
      const finished = activeStrokeRef.current;
      activeStrokeRef.current = null;
      commitStrokes([...strokes, finished], true);
    }
  };

  const handleUndo = () => {
    if (undoStack.length === 0) return;
    const prev = undoStack[undoStack.length - 1];
    setUndoStack((s) => s.slice(0, -1));
    setRedoStack((r) => [...r, strokes]);
    setStrokes(prev);
    setSelectedStrokeIds(new Set());
    onSavePage(activePage.id, prev, background);
  };

  const handleRedo = () => {
    if (redoStack.length === 0) return;
    const next = redoStack[redoStack.length - 1];
    setRedoStack((r) => r.slice(0, -1));
    setUndoStack((s) => [...s, strokes]);
    setStrokes(next);
    setSelectedStrokeIds(new Set());
    onSavePage(activePage.id, next, background);
  };

  const handleClearPage = () => {
    if (strokes.length === 0) return;
    commitStrokes([], true);
    setSelectedStrokeIds(new Set());
  };

  const handleDeleteSelected = () => {
    if (selectedStrokeIds.size === 0) return;
    const next = strokes.filter((s) => !selectedStrokeIds.has(s.id));
    setSelectedStrokeIds(new Set());
    commitStrokes(next, true);
  };

  const handleChangeBackground = (bg: PaperBackground) => {
    setBackground(bg);
    onSavePage(activePage.id, strokes, bg);
  };

  const handleExportPng = () => {
    const dataUrl = renderPageToPngDataUrl(
      { ...activePage, strokesJson: JSON.stringify(strokes), background },
      false
    );
    if (!dataUrl) return;
    fetch(dataUrl)
      .then((r) => r.blob())
      .then((blob) =>
        downloadBlob(blob, `${noteTitle.replace(/[^a-zA-Z0-9_-]+/g, '_')}_p${activePage.pageNumber}.png`)
      )
      .catch(() => {});
  };

  return (
    <div className="flex flex-col flex-1 min-h-0 bg-[#090D14]">
      {/* Samsung Notes-Inspired Drawing Toolbar */}
      <div className="px-3 py-2 bg-[#111722] border-b border-[#232D3F] flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-1">
          {/* Tools */}
          {(
            [
              { id: 'pen', label: 'Pen', icon: Pen },
              { id: 'pencil', label: 'Pencil', icon: Pencil },
              { id: 'highlighter', label: 'Highlighter', icon: Highlighter },
              { id: 'eraser', label: 'Eraser', icon: Eraser },
              { id: 'lasso', label: 'Lasso Select', icon: Lasso },
              { id: 'pan', label: 'Pan', icon: Hand },
            ] as const
          ).map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => setTool(id)}
              title={label}
              className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md transition-colors whitespace-nowrap ${
                tool === id
                  ? 'bg-blue-600 text-white font-medium'
                  : 'text-slate-300 hover:bg-[#171F2E]'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span className="hidden xl:inline">{label}</span>
            </button>
          ))}

          {/* Stroke Width */}
          <div className="flex items-center gap-2 px-2.5 border-x border-[#232D3F]">
            <span className="text-[11px] text-slate-400 font-mono tabular-nums w-8">
              {strokeSize}px
            </span>
            <input
              type="range"
              min={1}
              max={16}
              value={strokeSize}
              onChange={(e) => setStrokeSize(Number(e.target.value))}
              aria-label="Stroke thickness"
              className="w-20 accent-blue-500"
            />
          </div>

          {/* Colors */}
          <div className="flex items-center gap-1 px-1.5">
            {PEN_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                onClick={() => {
                  setColor(c);
                  if (tool === 'eraser' || tool === 'lasso' || tool === 'pan') setTool('pen');
                }}
                title={c}
                className={`w-5 h-5 rounded-full border border-[#334155] transition-transform ${
                  color === c ? 'scale-110 ring-2 ring-blue-400 ring-offset-1 ring-offset-[#111722]' : ''
                }`}
                style={{ backgroundColor: c }}
              />
            ))}
            <input
              type="color"
              value={color}
              onChange={(e) => setColor(e.target.value)}
              title="Custom pen color"
              className="w-5 h-5 rounded cursor-pointer bg-transparent border-0 p-0"
            />
          </div>

          {selectedStrokeIds.size > 0 && (
            <div className="flex items-center gap-1 pl-2 border-l border-[#232D3F]">
              <span className="text-[11px] text-blue-300 font-mono">
                {selectedStrokeIds.size} selected
              </span>
              <button
                type="button"
                onClick={handleDeleteSelected}
                className="px-2 py-1 rounded bg-red-500/20 text-red-300 hover:bg-red-500/30 text-[11px]"
              >
                Delete
              </button>
              <button
                type="button"
                onClick={() => setSelectedStrokeIds(new Set())}
                className="p-1 text-slate-400 hover:text-white"
                title="Clear selection"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>

        {/* Right Controls: Undo/Redo, Paper, Zoom, Export */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={undoStack.length === 0}
            onClick={handleUndo}
            title="Undo"
            className="p-1.5 rounded bg-[#171F2E] hover:bg-[#232D3F] disabled:opacity-35 text-slate-200"
          >
            <Undo2 className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            disabled={redoStack.length === 0}
            onClick={handleRedo}
            title="Redo"
            className="p-1.5 rounded bg-[#171F2E] hover:bg-[#232D3F] disabled:opacity-35 text-slate-200"
          >
            <Redo2 className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={handleClearPage}
            title="Clear Current Page"
            className="p-1.5 rounded bg-[#171F2E] hover:bg-red-500/20 text-slate-300 hover:text-red-300"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>

          <select
            aria-label="Paper background"
            value={background}
            onChange={(e) => handleChangeBackground(e.target.value as PaperBackground)}
            className="bg-[#0B0F17] border border-[#232D3F] rounded px-2 py-1 text-xs text-slate-200 focus:outline-none focus:border-blue-500"
          >
            {BACKGROUNDS.map((b) => (
              <option key={b.value} value={b.value}>
                {b.label} Paper
              </option>
            ))}
          </select>

          <div className="flex items-center gap-0.5 bg-[#0B0F17] border border-[#232D3F] rounded px-1">
            <button
              type="button"
              onClick={() => setZoom((z) => Math.max(0.5, +(z - 0.15).toFixed(2)))}
              className="p-1 text-slate-300 hover:text-white"
              title="Zoom Out"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <span className="text-[11px] font-mono tabular-nums text-slate-300 px-1">
              {Math.round(zoom * 100)}%
            </span>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.min(2.5, +(z + 0.15).toFixed(2)))}
              className="p-1 text-slate-300 hover:text-white"
              title="Zoom In"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                setZoom(1);
                setPan({ x: 0, y: 0 });
              }}
              className="p-1 text-slate-400 hover:text-white"
              title="Reset Zoom & Pan"
            >
              <Maximize2 className="w-3 h-3" />
            </button>
          </div>

          <button
            type="button"
            onClick={handleExportPng}
            title="Export Current Drawing Page as PNG"
            className="flex items-center gap-1 px-2.5 py-1 rounded bg-[#171F2E] hover:bg-[#232D3F] text-slate-200 whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            <span className="hidden md:inline">PNG</span>
          </button>
        </div>
      </div>

      {/* Canvas Viewport */}
      <div className="flex-1 overflow-auto flex items-start justify-center p-6 relative">
        <div
          style={{
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
            transformOrigin: 'top center',
          }}
          className="transition-transform duration-75"
        >
          <canvas
            ref={canvasRef}
            width={activePage.width || 1200}
            height={activePage.height || 1500}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            style={{
              width: 'min(860px, 88vw)',
              height: 'auto',
              touchAction: 'none',
              cursor:
                tool === 'pan'
                  ? 'grab'
                  : tool === 'lasso'
                  ? 'crosshair'
                  : tool === 'eraser'
                  ? 'cell'
                  : 'crosshair',
            }}
            className="rounded-xl border border-[#232D3F] shadow-2xl block"
          />
        </div>
      </div>

      {/* Multi-Page Navigation Footer */}
      <div className="px-4 py-2 bg-[#111722] border-t border-[#232D3F] flex items-center justify-between text-xs">
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={safeIndex <= 0}
            onClick={() => setActivePageIndex((i) => Math.max(0, i - 1))}
            className="p-1 rounded bg-[#171F2E] hover:bg-[#232D3F] disabled:opacity-35 text-slate-200"
            title="Previous Page"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>
          <span className="font-mono tabular-nums text-slate-300">
            Page {activePage.pageNumber} of {Math.max(1, pages.length)}
          </span>
          <button
            type="button"
            disabled={safeIndex >= pages.length - 1}
            onClick={() => setActivePageIndex((i) => Math.min(pages.length - 1, i + 1))}
            className="p-1 rounded bg-[#171F2E] hover:bg-[#232D3F] disabled:opacity-35 text-slate-200"
            title="Next Page"
          >
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>

        <div className="flex items-center gap-2">
          <span className="text-[11px] text-slate-500 hidden sm:inline">
            Pointer Events (mouse, touch & pressure-sensitive stylus)
          </span>
          {pages.length > 1 && (
            <button
              type="button"
              onClick={async () => {
                await onDeletePage(activePage.id);
                setActivePageIndex((i) => Math.max(0, i - 1));
              }}
              className="px-2.5 py-1 rounded bg-red-500/15 hover:bg-red-500/25 text-red-300 text-xs whitespace-nowrap"
            >
              Delete Page
            </button>
          )}
          <button
            type="button"
            disabled={addingPage}
            onClick={async () => {
              setAddingPage(true);
              try {
                await onAddPage(background);
                setActivePageIndex(pages.length);
              } finally {
                setAddingPage(false);
              }
            }}
            className="flex items-center gap-1 px-3 py-1 rounded bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-xs font-medium whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" />
            Add Page
          </button>
        </div>
      </div>
    </div>
  );
};
