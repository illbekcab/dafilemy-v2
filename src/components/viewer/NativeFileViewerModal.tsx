import React, { useEffect, useState } from 'react';
import {
  X,
  ChevronLeft,
  ChevronRight,
  Download,
  Maximize2,
  Minimize2,
  FileQuestion,
  Loader2,
  AlertCircle,
  PenTool,
} from 'lucide-react';
import type { FileItem } from '../../shared/types';
import { resolveViewerCategory } from '../../shared/fileTypes';
import { fetchAuthorizedText, formatBytes, requestFileStreamUrls } from '../../lib/api';
import { PdfViewer } from './PdfViewer';
import { CodeAndTextViewer } from './CodeAndTextViewer';
import { MarkdownViewer, JsonViewer, CsvViewer } from './DataAndMarkdownViewer';
import {
  ImageViewer,
  SanitizedSvgViewer,
  SandboxedHtmlViewer,
  AudioVideoViewer,
} from './MediaAndSandboxedViewers';

interface NativeFileViewerModalProps {
  file: FileItem;
  visibleFiles: FileItem[];
  onClose: () => void;
  onSelectFile: (file: FileItem) => void;
  onFileAccessed?: () => void;
  onAnnotatePdf?: (file: FileItem) => void;
}

export const NativeFileViewerModal: React.FC<NativeFileViewerModalProps> = ({
  file,
  visibleFiles,
  onClose,
  onSelectFile,
  onFileAccessed,
  onAnnotatePdf,
}) => {
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [textContent, setTextContent] = useState<string | null>(null);
  const [streamUrls, setStreamUrls] = useState<{
    previewUrl: string;
    downloadUrl: string;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const category = resolveViewerCategory(file.extension, file.mimeType);
  const currentIndex = visibleFiles.findIndex((f) => f.id === file.id);
  const hasPrev = currentIndex > 0;
  const hasNext = currentIndex >= 0 && currentIndex < visibleFiles.length - 1;

  const needsTextFetch = [
    'code',
    'text',
    'markdown',
    'json',
    'csv',
    'xml',
    'html',
    'svg',
  ].includes(category);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setTextContent(null);
    setStreamUrls(null);

    const load = async () => {
      try {
        const urls = await requestFileStreamUrls(file.id);
        if (controller.signal.aborted) return;
        setStreamUrls({ previewUrl: urls.previewUrl, downloadUrl: urls.downloadUrl });

        if (needsTextFetch) {
          const text = await fetchAuthorizedText(
            `/api/files/${file.id}/preview`,
            controller.signal
          );
          if (controller.signal.aborted) return;
          setTextContent(text);
        }
        setLoading(false);
        onFileAccessed?.();
      } catch (err) {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : 'Unable to load file preview');
          setLoading(false);
        }
      }
    };

    void load();

    return () => {
      controller.abort();
    };
  }, [file.id, needsTextFetch, onFileAccessed]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;

      if (e.key === 'Escape') {
        onClose();
      } else if (e.key === 'ArrowLeft' && hasPrev) {
        onSelectFile(visibleFiles[currentIndex - 1]);
      } else if (e.key === 'ArrowRight' && hasNext) {
        onSelectFile(visibleFiles[currentIndex + 1]);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose, hasPrev, hasNext, currentIndex, visibleFiles, onSelectFile]);

  const handleExplicitDownload = () => {
    if (!streamUrls) return;
    const link = document.createElement('a');
    link.href = streamUrls.downloadUrl;
    link.download = file.name;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-0 md:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Previewing ${file.name}`}
    >
      <div
        className={`flex flex-col bg-[#0B0F17] border border-[#232D3F] shadow-2xl overflow-hidden transition-all ${
          isFullscreen
            ? 'w-screen h-screen rounded-none'
            : 'w-full max-w-7xl h-full md:h-[90vh] md:rounded-xl'
        }`}
      >
        {/* Top Viewer Bar */}
        <div className="flex items-center justify-between gap-4 px-5 py-3 bg-[#111722] border-b border-[#232D3F]">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-slate-100 truncate">{file.name}</h3>
            <div className="flex items-center gap-2 text-xs text-slate-400 font-mono tabular-nums mt-0.5 truncate">
              <span>{formatBytes(file.size)}</span>
              <span aria-hidden="true">·</span>
              <span className="truncate">{file.mimeType}</span>
              <span aria-hidden="true">·</span>
              <span>{file.coolingTier} tier</span>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <div className="flex items-center gap-1 mr-1">
              <button
                onClick={() => hasPrev && onSelectFile(visibleFiles[currentIndex - 1])}
                disabled={!hasPrev}
                className="p-1.5 rounded bg-[#171F2E] hover:bg-[#232D3F] disabled:opacity-30 text-slate-200 transition-colors"
                title="Previous File (Left Arrow)"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <span className="text-xs font-mono tabular-nums text-slate-400 px-1.5">
                {currentIndex >= 0 ? `${currentIndex + 1} / ${visibleFiles.length}` : '—'}
              </span>
              <button
                onClick={() => hasNext && onSelectFile(visibleFiles[currentIndex + 1])}
                disabled={!hasNext}
                className="p-1.5 rounded bg-[#171F2E] hover:bg-[#232D3F] disabled:opacity-30 text-slate-200 transition-colors"
                title="Next File (Right Arrow)"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>

            {category === 'pdf' && onAnnotatePdf && (
              <button
                onClick={() => onAnnotatePdf(file)}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-blue-600 hover:bg-blue-500 text-xs font-medium text-white whitespace-nowrap shrink-0 transition-colors"
                title="Open non-destructive PDF annotation workspace in Notes"
              >
                <PenTool className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Annotate PDF</span>
              </button>
            )}

            <button
              onClick={handleExplicitDownload}
              disabled={!streamUrls}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-[#171F2E] hover:bg-[#232D3F] text-xs font-medium text-slate-200 border border-[#232D3F] whitespace-nowrap shrink-0 transition-colors"
              title="Download file to device"
            >
              <Download className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Download</span>
            </button>

            <button
              onClick={() => setIsFullscreen(!isFullscreen)}
              className="p-1.5 rounded bg-[#171F2E] hover:bg-[#232D3F] text-slate-300 transition-colors"
              title="Toggle Fullscreen"
            >
              {isFullscreen ? (
                <Minimize2 className="w-4 h-4" />
              ) : (
                <Maximize2 className="w-4 h-4" />
              )}
            </button>

            <button
              onClick={onClose}
              className="p-1.5 rounded bg-[#171F2E] hover:bg-red-500/20 hover:text-red-400 text-slate-300 transition-colors"
              title="Close Viewer (Esc)"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Main Viewer Body */}
        <div className="flex-1 overflow-hidden relative">
          {loading && (
            <div className="flex flex-col items-center justify-center h-full gap-3 text-slate-400">
              <Loader2 className="w-7 h-7 animate-spin text-blue-400" />
              <span className="text-xs font-mono">Streaming inline preview...</span>
            </div>
          )}

          {error && (
            <div className="flex flex-col items-center justify-center h-full gap-3 text-red-400 p-6">
              <AlertCircle className="w-9 h-9" />
              <p className="text-sm">{error}</p>
            </div>
          )}

          {!loading && !error && streamUrls && (
            <>
              {category === 'pdf' && <PdfViewer previewUrl={streamUrls.previewUrl} />}
              {category === 'image' && (
                <ImageViewer previewUrl={streamUrls.previewUrl} name={file.name} />
              )}
              {category === 'svg' && textContent !== null && (
                <SanitizedSvgViewer content={textContent} />
              )}
              {(category === 'code' || category === 'text' || category === 'xml') &&
                textContent !== null && (
                  <CodeAndTextViewer content={textContent} extension={file.extension} />
                )}
              {category === 'markdown' && textContent !== null && (
                <MarkdownViewer content={textContent} />
              )}
              {category === 'json' && textContent !== null && (
                <JsonViewer content={textContent} />
              )}
              {category === 'csv' && textContent !== null && (
                <CsvViewer content={textContent} />
              )}
              {category === 'html' && textContent !== null && (
                <SandboxedHtmlViewer content={textContent} />
              )}
              {(category === 'audio' || category === 'video') && (
                <AudioVideoViewer
                  previewUrl={streamUrls.previewUrl}
                  type={category}
                  name={file.name}
                  mimeType={file.mimeType}
                />
              )}
              {category === 'unsupported' && (
                <div className="flex flex-col items-center justify-center h-full p-8 text-center">
                  <div className="w-14 h-14 rounded-xl bg-[#111722] border border-[#232D3F] flex items-center justify-center mb-4">
                    <FileQuestion className="w-7 h-7 text-slate-400" />
                  </div>
                  <h4 className="text-base font-semibold text-slate-100 mb-1">
                    In-app preview unavailable for .{file.extension || 'binary'}
                  </h4>
                  <p className="text-xs text-slate-400 max-w-md mb-6 leading-relaxed">
                    This format ({file.mimeType}) cannot be rendered natively in the browser.
                    Dafilemy never initiates automatic downloads—you can explicitly download it below.
                  </p>
                  <button
                    onClick={handleExplicitDownload}
                    className="flex items-center gap-2 px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium transition-colors"
                  >
                    <Download className="w-4 h-4" /> Download ({formatBytes(file.size)})
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
