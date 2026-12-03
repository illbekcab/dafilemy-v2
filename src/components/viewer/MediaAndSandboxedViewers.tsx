import React, { useState, useMemo, useRef } from 'react';
import DOMPurify from 'dompurify';
import {
  ZoomIn,
  ZoomOut,
  RotateCcw,
  ShieldAlert,
  Code2,
  Eye,
  Volume2,
  ImageOff,
} from 'lucide-react';
import { CodeAndTextViewer } from './CodeAndTextViewer';

export const ImageViewer: React.FC<{ previewUrl: string; name: string }> = ({
  previewUrl,
  name,
}) => {
  const [scale, setScale] = useState(1);
  const [dimensions, setDimensions] = useState<{ w: number; h: number } | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  return (
    <div className="flex flex-col h-full bg-[#0B0F17]">
      <div className="flex items-center justify-between px-4 py-2 bg-[#111722] border-b border-[#232D3F] text-xs">
        <span className="text-slate-400 font-mono tabular-nums">
          {dimensions ? `${dimensions.w} × ${dimensions.h} px` : 'Inspecting image...'}
        </span>
        <div className="flex items-center gap-2">
          <button
            onClick={() => setScale((s) => Math.max(0.25, Number((s - 0.25).toFixed(2))))}
            className="p-1.5 rounded bg-[#171F2E] hover:bg-[#232D3F] transition-colors"
            title="Zoom Out"
          >
            <ZoomOut className="w-4 h-4" />
          </button>
          <span className="font-mono tabular-nums w-12 text-center text-slate-300">
            {Math.round(scale * 100)}%
          </span>
          <button
            onClick={() => setScale((s) => Math.min(4, Number((s + 0.25).toFixed(2))))}
            className="p-1.5 rounded bg-[#171F2E] hover:bg-[#232D3F] transition-colors"
            title="Zoom In"
          >
            <ZoomIn className="w-4 h-4" />
          </button>
          <button
            onClick={() => setScale(1)}
            className="px-2.5 py-1 rounded bg-[#171F2E] hover:bg-[#232D3F] flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors"
          >
            <RotateCcw className="w-3.5 h-3.5" /> Reset
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-auto flex items-center justify-center p-8 bg-[radial-gradient(#1E293B_1px,transparent_1px)] [background-size:16px_16px]">
        {loadFailed ? (
          <div className="flex flex-col items-center gap-2 text-slate-400 p-8 border border-[#232D3F] rounded-lg bg-[#111722]">
            <ImageOff className="w-8 h-8 text-slate-500" />
            <p className="text-sm font-medium text-slate-300">{name}</p>
            <p className="text-xs text-slate-500">Unable to render image preview.</p>
          </div>
        ) : (
          <img
            src={previewUrl}
            alt={name}
            referrerPolicy="no-referrer"
            onLoad={(e) => {
              const img = e.currentTarget;
              setDimensions({ w: img.naturalWidth, h: img.naturalHeight });
            }}
            onError={() => setLoadFailed(true)}
            style={{
              transform: `scale(${scale})`,
              transformOrigin: 'center center',
            }}
            className="max-w-full max-h-full object-contain transition-transform duration-150 shadow-2xl border border-[#232D3F]"
          />
        )}
      </div>
    </div>
  );
};

export const SanitizedSvgViewer: React.FC<{ content: string }> = ({ content }) => {
  const [mode, setMode] = useState<'preview' | 'code'>('preview');

  const safeSvgDataUri = useMemo(() => {
    const cleanSvg = DOMPurify.sanitize(content, {
      USE_PROFILES: { svg: true, svgFilters: true },
      FORBID_TAGS: ['script', 'foreignObject', 'iframe', 'use'],
      FORBID_ATTR: [
        'onload',
        'onerror',
        'onclick',
        'onmouseover',
        'xlink:href',
        'href',
      ],
    });
    return `data:image/svg+xml;utf8,${encodeURIComponent(cleanSvg)}`;
  }, [content]);

  return (
    <div className="flex flex-col h-full bg-[#0B0F17]">
      <div className="flex items-center justify-between px-4 py-2 bg-[#111722] border-b border-[#232D3F] text-xs">
        <span className="text-emerald-400 font-mono">
          Sanitized Vector Preview (DOMPurify SVG Profile)
        </span>
        <div className="flex items-center gap-1 bg-[#0B0F17] p-0.5 rounded-md border border-[#232D3F]">
          <button
            onClick={() => setMode('preview')}
            className={`px-2.5 py-1 rounded flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors ${
              mode === 'preview' ? 'bg-blue-600 text-white' : 'text-slate-400 hover:text-white'
            }`}
          >
            <Eye className="w-3.5 h-3.5" /> Vector
          </button>
          <button
            onClick={() => setMode('code')}
            className={`px-2.5 py-1 rounded flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors ${
              mode === 'code' ? 'bg-blue-600 text-white' : 'text-slate-400 hover:text-white'
            }`}
          >
            <Code2 className="w-3.5 h-3.5" /> XML Source
          </button>
        </div>
      </div>

      {mode === 'code' ? (
        <CodeAndTextViewer content={content} extension="svg" />
      ) : (
        <div className="flex-1 overflow-auto flex items-center justify-center p-8 bg-[radial-gradient(#1E293B_1px,transparent_1px)] [background-size:16px_16px]">
          <img
            src={safeSvgDataUri}
            alt="Sanitized SVG Preview"
            referrerPolicy="no-referrer"
            className="max-w-full max-h-full object-contain p-4 bg-[#111722]/60 rounded border border-[#232D3F]"
          />
        </div>
      )}
    </div>
  );
};

export const SandboxedHtmlViewer: React.FC<{ content: string }> = ({ content }) => {
  const [mode, setMode] = useState<'code' | 'sandbox'>('code');

  const cspProtectedSrcDoc = useMemo(() => {
    const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;">`;
    return `${cspMeta}\n${content}`;
  }, [content]);

  return (
    <div className="flex flex-col h-full bg-[#0B0F17]">
      <div className="flex items-center justify-between px-4 py-2 bg-[#111722] border-b border-[#232D3F] text-xs gap-4">
        <div className="flex items-center gap-2 text-amber-400 truncate">
          <ShieldAlert className="w-4 h-4 shrink-0" />
          <span className="truncate">
            Isolated HTML Sandbox (Scripts, cookies, network, and parent-origin access blocked)
          </span>
        </div>
        <div className="flex items-center gap-1 bg-[#0B0F17] p-0.5 rounded-md border border-[#232D3F] shrink-0">
          <button
            onClick={() => setMode('code')}
            className={`px-2.5 py-1 rounded flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors ${
              mode === 'code' ? 'bg-blue-600 text-white' : 'text-slate-400 hover:text-white'
            }`}
          >
            <Code2 className="w-3.5 h-3.5" /> HTML Source
          </button>
          <button
            onClick={() => setMode('sandbox')}
            className={`px-2.5 py-1 rounded flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors ${
              mode === 'sandbox' ? 'bg-blue-600 text-white' : 'text-slate-400 hover:text-white'
            }`}
          >
            <Eye className="w-3.5 h-3.5" /> Sandboxed Render
          </button>
        </div>
      </div>

      {mode === 'code' ? (
        <CodeAndTextViewer content={content} extension="html" />
      ) : (
        <div className="flex-1 bg-white">
          <iframe
            title="Isolated HTML Preview"
            sandbox=""
            referrerPolicy="no-referrer"
            srcDoc={cspProtectedSrcDoc}
            className="w-full h-full border-0"
          />
        </div>
      )}
    </div>
  );
};

export const AudioVideoViewer: React.FC<{
  previewUrl: string;
  type: 'audio' | 'video';
  name: string;
  mimeType: string;
}> = ({ previewUrl, type, name, mimeType }) => {
  const [playbackRate, setPlaybackRate] = useState(1);
  const mediaRef = useRef<HTMLAudioElement | HTMLVideoElement | null>(null);

  const handleSpeedChange = (rate: number) => {
    setPlaybackRate(rate);
    if (mediaRef.current) {
      mediaRef.current.playbackRate = rate;
    }
  };

  return (
    <div className="flex flex-col items-center justify-center h-full bg-[#0B0F17] p-8">
      <div className="w-full max-w-3xl bg-[#111722] border border-[#232D3F] rounded-xl p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#232D3F] pb-4">
          <div className="flex items-center gap-3 min-w-0">
            <Volume2 className="w-5 h-5 text-blue-400 shrink-0" />
            <div className="min-w-0">
              <h4 className="text-sm font-semibold text-slate-100 truncate">{name}</h4>
              <p className="text-xs text-slate-400 font-mono">{mimeType}</p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 text-xs">
            <span className="text-slate-400 mr-1">Speed</span>
            {[0.75, 1, 1.25, 1.5, 2].map((rate) => (
              <button
                key={rate}
                onClick={() => handleSpeedChange(rate)}
                className={`px-2 py-1 rounded font-mono tabular-nums transition-colors ${
                  playbackRate === rate
                    ? 'bg-blue-600 text-white'
                    : 'bg-[#171F2E] text-slate-400 hover:text-white'
                }`}
              >
                {rate}x
              </button>
            ))}
          </div>
        </div>

        {type === 'audio' ? (
          <div className="py-6 flex justify-center">
            <audio
              ref={mediaRef as React.RefObject<HTMLAudioElement>}
              controls
              preload="metadata"
              src={previewUrl}
              className="w-full"
            />
          </div>
        ) : (
          <div className="bg-black rounded-lg overflow-hidden flex justify-center max-h-[65vh]">
            <video
              ref={mediaRef as React.RefObject<HTMLVideoElement>}
              controls
              preload="metadata"
              src={previewUrl}
              className="max-h-[65vh] w-auto"
            />
          </div>
        )}
      </div>
    </div>
  );
};
