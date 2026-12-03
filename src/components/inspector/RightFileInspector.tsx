import React, { useEffect, useState, useRef } from 'react';
import {
  X,
  Eye,
  Download,
  Trash2,
  Edit3,
  Archive,
  RotateCcw,
  Copy,
  Check,
  Plus,
  StickyNote,
  Flame,
  Thermometer,
  Snowflake,
  Loader2,
  FolderInput,
  CloudUpload,
  Database,
} from 'lucide-react';
import type { FileItem, FolderItem, NoteItem } from '../../shared/types';
import { apiRequest, formatBytes, requestFileStreamUrls } from '../../lib/api';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';

interface RightFileInspectorProps {
  file: FileItem;
  folders: FolderItem[];
  onClose: () => void;
  onRenameFile: (id: string, newName: string) => Promise<void>;
  onMoveFile: (id: string, folderId: string | null) => Promise<void>;
  onDeleteFile: (id: string, name: string) => void;
  onArchiveToggle: (file: FileItem) => Promise<void>;
  onCoolToCloudinary: (file: FileItem) => Promise<void>;
  onWarmToHot: (file: FileItem) => Promise<void>;
}

export const RightFileInspector: React.FC<RightFileInspectorProps> = ({
  file,
  folders,
  onClose,
  onRenameFile,
  onMoveFile,
  onDeleteFile,
  onArchiveToggle,
  onCoolToCloudinary,
  onWarmToHot,
}) => {
  const { openViewer, showToast } = useWorkspaceStore();

  const [notes, setNotes] = useState<NoteItem[]>([]);
  const [loadingNotes, setLoadingNotes] = useState(false);
  const [activeNote, setActiveNote] = useState<NoteItem | null>(null);
  const [noteTitle, setNoteTitle] = useState('');
  const [noteContent, setNoteContent] = useState('');
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [copiedId, setCopiedId] = useState(false);
  const [isRenaming, setIsRenaming] = useState(false);
  const [renameVal, setRenameVal] = useState(file.name);
  const [movingFile, setMovingFile] = useState(false);
  const [tierActionBusy, setTierActionBusy] = useState(false);

  const debounceTimer = useRef<number | null>(null);

  useEffect(() => {
    setRenameVal(file.name);
    setActiveNote(null);
    setMovingFile(false);
    setLoadingNotes(true);
    apiRequest<{ notes: NoteItem[] }>(`/api/files/${file.id}/notes`)
      .then((res) => setNotes(res.notes))
      .catch(() => {})
      .finally(() => setLoadingNotes(false));

    return () => {
      if (debounceTimer.current) window.clearTimeout(debounceTimer.current);
    };
  }, [file.id, file.name]);

  const handleExplicitDownload = async () => {
    try {
      const { downloadUrl } = await requestFileStreamUrls(file.id);
      const link = document.createElement('a');
      link.href = downloadUrl;
      link.download = file.name;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Download failed', 'error');
    }
  };

  const handleCreateNote = async () => {
    try {
      const res = await apiRequest<{ note: NoteItem }>(`/api/files/${file.id}/notes`, {
        method: 'POST',
        body: JSON.stringify({
          title: 'Untitled Developer Note',
          content: '',
        }),
      });
      setNotes((prev) => [res.note, ...prev]);
      setActiveNote(res.note);
      setNoteTitle(res.note.title);
      setNoteContent(res.note.content);
      setSaveState('idle');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not create note', 'error');
    }
  };

  const triggerAutosave = (id: string, title: string, content: string) => {
    setSaveState('saving');
    if (debounceTimer.current) window.clearTimeout(debounceTimer.current);

    debounceTimer.current = window.setTimeout(async () => {
      try {
        const res = await apiRequest<{ note: NoteItem }>(`/api/notes/${id}`, {
          method: 'PATCH',
          body: JSON.stringify({ title: title.trim() || 'Untitled', content }),
        });
        setNotes((prev) => prev.map((n) => (n.id === id ? res.note : n)));
        setSaveState('saved');
      } catch {
        setSaveState('idle');
      }
    }, 650);
  };

  const handleDeleteNote = async (id: string) => {
    try {
      await apiRequest(`/api/notes/${id}`, { method: 'DELETE' });
      setNotes((prev) => prev.filter((n) => n.id !== id));
      if (activeNote?.id === id) setActiveNote(null);
      showToast('Note deleted', 'info');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not delete note', 'error');
    }
  };

  const handleCopyFileId = async () => {
    await navigator.clipboard.writeText(file.id);
    setCopiedId(true);
    setTimeout(() => setCopiedId(false), 2000);
  };

  const tierColor =
    file.coolingTier === 'HOT'
      ? 'text-orange-400'
      : file.coolingTier === 'WARM'
      ? 'text-amber-400'
      : file.coolingTier === 'COLD'
      ? 'text-cyan-400'
      : 'text-violet-400';

  return (
    <aside className="w-80 bg-[#111722] border-l border-[#232D3F] flex flex-col h-full shrink-0">
      <div className="h-14 px-4 border-b border-[#232D3F] flex items-center justify-between">
        <span className="text-xs font-semibold text-slate-300">File Inspector</span>
        <button
          onClick={onClose}
          className="p-1.5 rounded hover:bg-[#171F2E] text-slate-400 hover:text-white transition-colors"
          title="Close Inspector"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto divide-y divide-[#232D3F]">
        {/* Section 1: Title & Primary Actions */}
        <div className="p-4 space-y-3">
          {isRenaming ? (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (renameVal.trim()) {
                  await onRenameFile(file.id, renameVal.trim());
                  setIsRenaming(false);
                }
              }}
              className="space-y-2"
            >
              <input
                autoFocus
                value={renameVal}
                onChange={(e) => setRenameVal(e.target.value)}
                className="w-full bg-[#0B0F17] border border-blue-500 rounded-md px-2.5 py-1.5 text-xs focus:outline-none"
              />
              <div className="flex gap-2">
                <button
                  type="submit"
                  className="px-3 py-1 bg-blue-600 hover:bg-blue-500 rounded-md text-xs font-medium text-white transition-colors"
                >
                  Save
                </button>
                <button
                  type="button"
                  onClick={() => setIsRenaming(false)}
                  className="px-3 py-1 bg-[#171F2E] hover:bg-[#232D3F] rounded-md text-xs text-slate-300 transition-colors"
                >
                  Cancel
                </button>
              </div>
            </form>
          ) : (
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-slate-100 break-all">{file.name}</h3>
                <div className="flex items-center gap-1.5 text-xs text-slate-400 font-mono tabular-nums mt-1">
                  <span>{formatBytes(file.size)}</span>
                  <span aria-hidden="true">·</span>
                  <span>.{file.extension || 'bin'}</span>
                </div>
              </div>
              <button
                onClick={() => setIsRenaming(true)}
                className="p-1.5 rounded hover:bg-[#171F2E] text-slate-400 hover:text-white shrink-0 transition-colors"
                title="Rename File"
              >
                <Edit3 className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          <div className="grid grid-cols-2 gap-2">
            <button
              onClick={() => openViewer(file)}
              className="flex items-center justify-center gap-1.5 px-3 py-2 rounded-md bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium transition-colors whitespace-nowrap"
            >
              <Eye className="w-3.5 h-3.5" /> Preview
            </button>
            <button
              onClick={handleExplicitDownload}
              className="flex items-center justify-center gap-1.5 px-3 py-2 rounded-md bg-[#171F2E] hover:bg-[#232D3F] text-slate-200 text-xs font-medium border border-[#232D3F] transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" /> Download
            </button>
          </div>

          {/* Move File Selector */}
          {movingFile ? (
            <div className="pt-1 space-y-2">
              <label className="block text-xs text-slate-400">Move to folder</label>
              <select
                defaultValue={file.folderId || ''}
                onChange={async (e) => {
                  const dest = e.target.value === '' ? null : e.target.value;
                  await onMoveFile(file.id, dest);
                  setMovingFile(false);
                }}
                className="w-full bg-[#0B0F17] border border-[#232D3F] rounded-md px-2.5 py-1.5 text-xs focus:outline-none focus:border-blue-500"
              >
                <option value="">/ (Root Directory)</option>
                {folders.map((folder) => (
                  <option key={folder.id} value={folder.id}>
                    {folder.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => setMovingFile(false)}
                className="text-xs text-slate-400 hover:text-slate-200"
              >
                Cancel move
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setMovingFile(true)}
              className="flex items-center gap-1.5 text-xs text-slate-400 hover:text-slate-200 transition-colors pt-0.5"
            >
              <FolderInput className="w-3.5 h-3.5" /> Move to another folder
            </button>
          )}
        </div>

        {/* Section 2: Hot/Cold Storage & Cooling Lifecycle Controls */}
        <div className="p-4 space-y-3">
          <div className="flex items-center justify-between text-xs">
            <span className="text-slate-400">Cooling Tier</span>
            <span className={`font-mono font-medium flex items-center gap-1.5 ${tierColor}`}>
              {file.coolingTier === 'HOT' && <Flame className="w-3.5 h-3.5" />}
              {file.coolingTier === 'WARM' && <Thermometer className="w-3.5 h-3.5" />}
              {file.coolingTier === 'COLD' && <Snowflake className="w-3.5 h-3.5" />}
              {file.coolingTier === 'ARCHIVED' && <Archive className="w-3.5 h-3.5" />}
              {file.coolingTier}
            </span>
          </div>

          <div className="flex items-center justify-between text-xs">
            <span className="text-slate-400">Storage Location</span>
            <span className="font-mono text-slate-200 flex items-center gap-1.5">
              {file.storageProvider === 'CLOUDINARY' ? (
                <>
                  <CloudUpload className="w-3.5 h-3.5 text-cyan-400" />
                  Cloudinary Cold
                </>
              ) : (
                <>
                  <Database className="w-3.5 h-3.5 text-emerald-400" />
                  PostgreSQL Hot
                </>
              )}
            </span>
          </div>

          <button
            type="button"
            disabled={tierActionBusy}
            onClick={async () => {
              setTierActionBusy(true);
              try {
                if (file.storageProvider === 'CLOUDINARY') {
                  await onWarmToHot(file);
                } else {
                  await onCoolToCloudinary(file);
                }
              } finally {
                setTierActionBusy(false);
              }
            }}
            className="w-full flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-md bg-[#171F2E] hover:bg-[#232D3F] disabled:opacity-60 border border-[#232D3F] text-xs font-medium text-slate-200 transition-colors"
          >
            {tierActionBusy ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" /> Moving storage...
              </>
            ) : file.storageProvider === 'CLOUDINARY' ? (
              <>
                <Flame className="w-3.5 h-3.5 text-orange-400" /> Warm to PostgreSQL Hot
              </>
            ) : (
              <>
                <Snowflake className="w-3.5 h-3.5 text-cyan-400" /> Cool to Cloudinary
              </>
            )}
          </button>

          <div className="flex items-center justify-between text-xs pt-0.5">
            <button
              disabled={tierActionBusy}
              onClick={async () => {
                setTierActionBusy(true);
                try {
                  await onArchiveToggle(file);
                } finally {
                  setTierActionBusy(false);
                }
              }}
              className="text-blue-400 hover:text-blue-300 disabled:opacity-50 flex items-center gap-1.5 transition-colors"
            >
              {file.coolingTier === 'ARCHIVED' ? (
                <>
                  <RotateCcw className="w-3.5 h-3.5" /> Restore to Hot
                </>
              ) : (
                <>
                  <Archive className="w-3.5 h-3.5" /> Archive to Cold
                </>
              )}
            </button>
            <button
              onClick={() => onDeleteFile(file.id, file.name)}
              className="text-red-400 hover:text-red-300 flex items-center gap-1.5 transition-colors"
            >
              <Trash2 className="w-3.5 h-3.5" /> Delete
            </button>
          </div>
        </div>

        {/* Section 3: Technical Metadata */}
        <div className="p-4 space-y-2.5 text-xs">
          <div className="font-medium text-slate-300">Details</div>
          <dl className="space-y-2 font-mono tabular-nums text-[11px]">
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">MIME Type</dt>
              <dd className="text-slate-300 truncate max-w-[175px]" title={file.mimeType}>
                {file.mimeType}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Provider</dt>
              <dd className="text-slate-300">
                {file.storageProvider === 'CLOUDINARY' ? 'Cloudinary Cold' : 'PostgreSQL Hot'}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Access Count</dt>
              <dd className="text-slate-300">{file.accessCount}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Last Accessed</dt>
              <dd className="text-slate-300">
                {new Date(file.lastAccessedAt).toLocaleDateString()}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">SHA-256</dt>
              <dd className="text-slate-400 truncate max-w-[140px]" title={file.checksum}>
                {file.checksum.slice(0, 12)}…
              </dd>
            </div>
            <div className="flex justify-between items-center pt-1.5 border-t border-[#1E293B]">
              <dt className="text-slate-500">File UUID</dt>
              <dd>
                <button
                  onClick={handleCopyFileId}
                  className="flex items-center gap-1 text-blue-400 hover:text-blue-300 transition-colors"
                >
                  {copiedId ? (
                    <>
                      <Check className="w-3 h-3" /> Copied
                    </>
                  ) : (
                    <>
                      <Copy className="w-3 h-3" /> Copy ID
                    </>
                  )}
                </button>
              </dd>
            </div>
          </dl>
        </div>

        {/* Section 4: Multi-Notes Inspector with Autosave */}
        <div className="p-4 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-300 flex items-center gap-1.5">
              <StickyNote className="w-3.5 h-3.5 text-amber-400" />
              Notes ({notes.length})
            </span>
            <button
              onClick={handleCreateNote}
              className="flex items-center gap-1 px-2.5 py-1 rounded-md bg-[#171F2E] hover:bg-[#232D3F] text-blue-400 text-xs font-medium transition-colors"
            >
              <Plus className="w-3 h-3" /> Add Note
            </button>
          </div>

          {activeNote ? (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between text-[11px]">
                <button
                  onClick={() => setActiveNote(null)}
                  className="text-blue-400 hover:underline"
                >
                  ← All Notes
                </button>
                <span className="font-mono text-slate-400">
                  {saveState === 'saving'
                    ? 'Saving...'
                    : saveState === 'saved'
                    ? 'Saved'
                    : ''}
                </span>
              </div>
              <input
                value={noteTitle}
                onChange={(e) => {
                  setNoteTitle(e.target.value);
                  triggerAutosave(activeNote.id, e.target.value, noteContent);
                }}
                placeholder="Note title..."
                className="w-full bg-[#0B0F17] border border-[#232D3F] rounded-md px-2.5 py-1.5 text-xs font-semibold focus:outline-none focus:border-blue-500"
              />
              <textarea
                rows={7}
                value={noteContent}
                onChange={(e) => {
                  setNoteContent(e.target.value);
                  triggerAutosave(activeNote.id, noteTitle, e.target.value);
                }}
                placeholder="Write annotations, snippets, or technical remarks..."
                className="w-full bg-[#0B0F17] border border-[#232D3F] rounded-md p-2.5 text-xs font-mono focus:outline-none focus:border-blue-500"
              />
              <div className="flex justify-between text-xs">
                <button
                  onClick={async () => {
                    await navigator.clipboard.writeText(noteContent);
                    showToast('Note content copied', 'success');
                  }}
                  className="text-slate-400 hover:text-white flex items-center gap-1 transition-colors"
                >
                  <Copy className="w-3 h-3" /> Copy
                </button>
                <button
                  onClick={() => handleDeleteNote(activeNote.id)}
                  className="text-red-400 hover:text-red-300 transition-colors"
                >
                  Delete Note
                </button>
              </div>
            </div>
          ) : loadingNotes ? (
            <div className="flex justify-center py-4">
              <Loader2 className="w-4 h-4 animate-spin text-slate-500" />
            </div>
          ) : notes.length === 0 ? (
            <p className="text-xs text-slate-500 py-1">
              No notes attached to this file yet.
            </p>
          ) : (
            <div className="divide-y divide-[#1E293B] border-t border-b border-[#1E293B]">
              {notes.map((n) => (
                <div
                  key={n.id}
                  onClick={() => {
                    setActiveNote(n);
                    setNoteTitle(n.title);
                    setNoteContent(n.content);
                    setSaveState('idle');
                  }}
                  className="py-2.5 hover:bg-[#171F2E]/60 px-2 -mx-2 rounded cursor-pointer transition-colors"
                >
                  <div className="flex items-center justify-between gap-2">
                    <h5 className="text-xs font-medium text-slate-200 truncate">{n.title}</h5>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleDeleteNote(n.id);
                      }}
                      className="text-slate-500 hover:text-red-400 p-0.5"
                      title="Delete Note"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                  <p className="text-[11px] text-slate-400 line-clamp-2 mt-1 font-mono">
                    {n.content || 'Empty note'}
                  </p>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </aside>
  );
};
