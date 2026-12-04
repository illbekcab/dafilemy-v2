import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Pin,
  Star,
  Archive,
  Trash2,
  RotateCcw,
  Maximize2,
  Minimize2,
  EyeOff,
  History,
  Paperclip,
  Download,
  Check,
  AlertCircle,
  Loader2,
  Plus,
  X,
  Upload,
  FileText,
  ExternalLink,
  PenTool,
  Type,
  Columns2,
  RefreshCw,
} from 'lucide-react';
import type {
  ChecklistItem,
  DrawingStroke,
  FileItem,
  NoteAttachmentItem,
  NoteItem,
  NotePageItem,
  NoteRevisionItem,
  NoteTagItem,
  NotebookItem,
  PaperBackground,
} from '../../shared/types';
import {
  apiRequest,
  ApiError,
  formatBytes,
  requestFileStreamUrls,
  uploadFileThroughVaultPipeline,
} from '../../lib/api';
import { RichTextEditor } from './RichTextEditor';
import {
  downloadBlob,
  exportNoteToPdfBlob,
  htmlToPlainText,
  noteToMarkdown,
  noteToPlainTxt,
  renderPageToPngDataUrl,
  safeParseJsonArray,
  sanitizeFilename,
} from './noteExportUtils';

const HandwritingCanvas = React.lazy(() =>
  import('./HandwritingCanvas').then((m) => ({ default: m.HandwritingCanvas }))
);
const PdfAnnotationWorkspace = React.lazy(() =>
  import('./PdfAnnotationWorkspace').then((m) => ({ default: m.PdfAnnotationWorkspace }))
);

interface NoteEditorViewProps {
  noteId: string;
  notebooks: NotebookItem[];
  allTags: NoteTagItem[];
  onBack: () => void;
  onNoteUpdated: () => void;
  onOpenFileInViewer: (file: FileItem) => void;
  onToast: (message: string, type?: 'success' | 'error' | 'info') => void;
}

const NOTE_COLORS = [
  { label: 'Default', value: null as string | null },
  { label: 'Blue', value: '#3B82F6' },
  { label: 'Emerald', value: '#10B981' },
  { label: 'Amber', value: '#F59E0B' },
  { label: 'Rose', value: '#F43F5E' },
  { label: 'Violet', value: '#8B5CF6' },
  { label: 'Cyan', value: '#06B6D4' },
];

type SaveState = 'saved' | 'unsaved' | 'saving' | 'failed';

export const NoteEditorView: React.FC<NoteEditorViewProps> = ({
  noteId,
  notebooks,
  allTags,
  onBack,
  onNoteUpdated,
  onOpenFileInViewer,
  onToast,
}) => {
  const [note, setNote] = useState<NoteItem | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Editable local fields
  const [title, setTitle] = useState('');
  const [contentHtml, setContentHtml] = useState('');
  const [contentPlain, setContentPlain] = useState('');
  const [checklist, setChecklist] = useState<ChecklistItem[]>([]);
  const [newTaskText, setNewTaskText] = useState('');
  const [pages, setPages] = useState<NotePageItem[]>([]);
  const [attachments, setAttachments] = useState<NoteAttachmentItem[]>([]);

  // UI modes
  const [mixedPane, setMixedPane] = useState<'text' | 'ink' | 'split'>('split');
  const [distractionFree, setDistractionFree] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showExportMenu, setShowExportMenu] = useState(false);
  const [showColorMenu, setShowColorMenu] = useState(false);
  const [showTagsPopover, setShowTagsPopover] = useState(false);
  const [showAttachments, setShowAttachments] = useState(false);
  const [showRevisions, setShowRevisions] = useState(false);
  const [revisions, setRevisions] = useState<NoteRevisionItem[]>([]);
  const [loadingRevisions, setLoadingRevisions] = useState(false);

  // Existing Dafilemy file attachment picker
  const [showFilePicker, setShowFilePicker] = useState(false);
  const [vaultFiles, setVaultFiles] = useState<FileItem[]>([]);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  const [imageInsertWidth, setImageInsertWidth] = useState<'35%' | '65%' | '100%'>('65%');
  const [exportingPdf, setExportingPdf] = useState(false);

  // Autosave & optimistic conflict control
  const [saveState, setSaveState] = useState<SaveState>('saved');
  const [conflictVersion, setConflictVersion] = useState<number | null>(null);
  const versionRef = useRef<number>(1);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pageSaveTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const latestSaveSeqRef = useRef<number>(0);
  const dirtyPayloadRef = useRef<{
    title: string;
    content: string;
    contentHtml: string;
    checklistJson: string | null;
  } | null>(null);
  const titleTouchedByUserRef = useRef(false);
  const richEditorDivRef = useRef<HTMLDivElement | null>(null);
  const imageUploadInputRef = useRef<HTMLInputElement | null>(null);
  const fileUploadInputRef = useRef<HTMLInputElement | null>(null);

  const loadNote = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await apiRequest<{ note: NoteItem }>(`/api/notes/${noteId}`);
      const n = res.note;
      setNote(n);
      setTitle(n.title);
      setContentHtml(n.contentHtml || (n.content ? `<p>${n.content.replace(/\n/g, '<br />')}</p>` : ''));
      setContentPlain(n.content || '');
      setChecklist(safeParseJsonArray<ChecklistItem>(n.checklistJson));
      setPages(n.pages || []);
      setAttachments(n.attachments || []);
      versionRef.current = n.version || 1;
      titleTouchedByUserRef.current =
        Boolean(n.title) && !/^Untitled\b/i.test(n.title.trim());
      setSaveState('saved');
      setConflictVersion(null);
      dirtyPayloadRef.current = null;
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to load note');
    } finally {
      setLoading(false);
    }
  }, [noteId]);

  useEffect(() => {
    void loadNote();
  }, [loadNote]);

  // Flush pending autosave cleanly to PostgreSQL with stale-request & revision-conflict guards
  const flushSave = useCallback(
    async (forceOverwrite = false) => {
      const payload = dirtyPayloadRef.current;
      if (!payload || !note) return;

      const seq = ++latestSaveSeqRef.current;
      setSaveState('saving');
      try {
        const res = await apiRequest<{ note: NoteItem }>(`/api/notes/${note.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            title: payload.title.trim() || 'Untitled Note',
            content: payload.content,
            contentHtml: payload.contentHtml,
            checklistJson: payload.checklistJson,
            ...(forceOverwrite ? {} : { expectedVersion: versionRef.current }),
          }),
        });
        // Guard against stale out-of-order responses
        if (seq !== latestSaveSeqRef.current) return;
        versionRef.current = res.note.version ?? versionRef.current + 1;
        setNote((prev) => (prev ? { ...prev, ...res.note } : res.note));
        dirtyPayloadRef.current = null;
        setConflictVersion(null);
        setSaveState('saved');
        onNoteUpdated();
      } catch (err) {
        if (seq !== latestSaveSeqRef.current) return;
        if (err instanceof ApiError && err.status === 409) {
          const serverVer =
            err.data && typeof err.data === 'object' && 'currentVersion' in err.data
              ? Number((err.data as { currentVersion?: number }).currentVersion)
              : versionRef.current + 1;
          setConflictVersion(serverVer);
          setSaveState('failed');
          return;
        }
        setSaveState('failed');
      }
    },
    [note, onNoteUpdated]
  );

  const scheduleAutosave = useCallback(
    (nextPayload: {
      title: string;
      content: string;
      contentHtml: string;
      checklistJson: string | null;
    }) => {
      dirtyPayloadRef.current = nextPayload;
      setSaveState('unsaved');
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      saveTimerRef.current = setTimeout(() => {
        void flushSave(false);
      }, 1100);
    },
    [flushSave]
  );

  // Protect against accidental browser refresh with unsaved edits
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (dirtyPayloadRef.current || saveState === 'unsaved' || saveState === 'saving') {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    };
  }, [saveState]);

  const handleBack = async () => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (dirtyPayloadRef.current) {
      await flushSave(false);
    }
    onBack();
  };

  const handleRichTextChange = useCallback(
    (nextHtml: string, nextPlain: string) => {
      setContentHtml(nextHtml);
      setContentPlain(nextPlain);

      // Automatic title generation from first meaningful line when untitled
      let nextTitle = title;
      if (!titleTouchedByUserRef.current && nextPlain.trim().length > 0) {
        const firstLine = nextPlain
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.length > 0);
        if (firstLine) {
          nextTitle = firstLine.slice(0, 72);
          setTitle(nextTitle);
        }
      }

      scheduleAutosave({
        title: nextTitle,
        content: nextPlain,
        contentHtml: nextHtml,
        checklistJson:
          checklist.length > 0 ? JSON.stringify(checklist) : note?.checklistJson ?? null,
      });
    },
    [checklist, note?.checklistJson, scheduleAutosave, title]
  );

  const handleTitleChange = (val: string) => {
    titleTouchedByUserRef.current = true;
    setTitle(val);
    scheduleAutosave({
      title: val,
      content: contentPlain,
      contentHtml,
      checklistJson:
        checklist.length > 0 ? JSON.stringify(checklist) : note?.checklistJson ?? null,
    });
  };

  const updateChecklist = (nextList: ChecklistItem[]) => {
    setChecklist(nextList);
    scheduleAutosave({
      title,
      content: contentPlain,
      contentHtml,
      checklistJson: JSON.stringify(nextList),
    });
  };

  // Handwriting page autosave (debounced per page)
  const handleSaveCanvasPage = useCallback(
    (pageId: string, strokes: DrawingStroke[], background: PaperBackground) => {
      if (!note) return;
      const serialized = JSON.stringify(strokes);
      setPages((prev) =>
        prev.map((p) =>
          p.id === pageId ? { ...p, strokesJson: serialized, background } : p
        )
      );
      setSaveState('unsaved');
      const existingTimer = pageSaveTimersRef.current.get(pageId);
      if (existingTimer) clearTimeout(existingTimer);
      const timer = setTimeout(async () => {
        setSaveState('saving');
        try {
          if (pageId === 'virtual-page-1') {
            const created = await apiRequest<{ page: NotePageItem }>(
              `/api/notes/${note.id}/pages`,
              { method: 'POST', body: JSON.stringify({ background }) }
            );
            await apiRequest(`/api/notes/${note.id}/pages/${created.page.id}`, {
              method: 'PATCH',
              body: JSON.stringify({ strokesJson: serialized, background }),
            });
            setPages([{ ...created.page, strokesJson: serialized, background }]);
          } else {
            await apiRequest(`/api/notes/${note.id}/pages/${pageId}`, {
              method: 'PATCH',
              body: JSON.stringify({ strokesJson: serialized, background }),
            });
          }
          setSaveState('saved');
          onNoteUpdated();
        } catch {
          setSaveState('failed');
        }
      }, 900);
      pageSaveTimersRef.current.set(pageId, timer);
    },
    [note, onNoteUpdated]
  );

  const handleAddCanvasPage = async (background: PaperBackground) => {
    if (!note) return;
    try {
      const res = await apiRequest<{ page: NotePageItem }>(`/api/notes/${note.id}/pages`, {
        method: 'POST',
        body: JSON.stringify({ background }),
      });
      setPages((prev) => [...prev, res.page]);
      onNoteUpdated();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to add page', 'error');
    }
  };

  const handleDeleteCanvasPage = async (pageId: string) => {
    if (!note) return;
    try {
      const res = await apiRequest<{ pages?: NotePageItem[] }>(
        `/api/notes/${note.id}/pages/${pageId}`,
        { method: 'DELETE' }
      );
      if (res.pages) {
        setPages(res.pages);
      } else {
        setPages((prev) =>
          prev
            .filter((p) => p.id !== pageId)
            .map((p, i) => ({ ...p, pageNumber: i + 1 }))
        );
      }
      onNoteUpdated();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to delete page', 'error');
    }
  };

  const patchNoteMeta = async (patch: Record<string, unknown>, successMsg?: string) => {
    if (!note) return;
    try {
      const res = await apiRequest<{ note: NoteItem }>(`/api/notes/${note.id}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      versionRef.current = res.note.version ?? versionRef.current + 1;
      setNote((prev) => (prev ? { ...prev, ...res.note } : res.note));
      onNoteUpdated();
      if (successMsg) onToast(successMsg, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Update failed', 'error');
    }
  };

  // Upload image/file via existing Dafilemy Cloudinary / vault pipeline & attach to note
  const handleUploadAndAttach = async (file: File, insertInlineImage: boolean) => {
    if (!note) return;
    setUploadingAttachment(true);
    try {
      const uploaded = await uploadFileThroughVaultPipeline(file, null, { allowDuplicate: true });
      const attRes = await apiRequest<{ attachment: NoteAttachmentItem }>(
        `/api/notes/${note.id}/attachments`,
        {
          method: 'POST',
          body: JSON.stringify({
            fileId: uploaded.id,
            attachmentType: file.type.startsWith('image/') ? 'image' : 'file',
            displayName: uploaded.name,
            positionJson: insertInlineImage ? JSON.stringify({ width: imageInsertWidth }) : null,
          }),
        }
      );
      setAttachments((prev) => [attRes.attachment, ...prev]);

      if (insertInlineImage && file.type.startsWith('image/')) {
        const { previewUrl } = await requestFileStreamUrls(uploaded.id);
        const safeName = uploaded.name.replace(/"/g, '&quot;');
        const imgHtml = `<figure style="margin:12px 0;"><img src="${previewUrl}" alt="${safeName}" style="width:${imageInsertWidth};max-width:100%;border-radius:8px;border:1px solid #232D3F;" /><figcaption style="font-size:11px;color:#94A3B8;margin-top:4px;">${safeName}</figcaption></figure><p><br></p>`;
        const nextHtml = `${contentHtml}${imgHtml}`;
        handleRichTextChange(nextHtml, htmlToPlainText(nextHtml));
      }
      onToast(`Attached ${uploaded.name} via Dafilemy storage`, 'success');
      onNoteUpdated();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Attachment upload failed', 'error');
    } finally {
      setUploadingAttachment(false);
    }
  };

  const handleOpenExistingFilePicker = async () => {
    setShowFilePicker(true);
    try {
      const res = await apiRequest<{ files: FileItem[] }>('/api/files?folderId=all&limit=100');
      setVaultFiles(res.files);
    } catch {
      setVaultFiles([]);
    }
  };

  const handleAttachExistingFile = async (file: FileItem, insertAsLink: boolean) => {
    if (!note) return;
    try {
      const res = await apiRequest<{ attachment: NoteAttachmentItem }>(
        `/api/notes/${note.id}/attachments`,
        {
          method: 'POST',
          body: JSON.stringify({
            fileId: file.id,
            attachmentType: file.mimeType.startsWith('image/')
              ? 'image'
              : file.extension === 'pdf'
              ? 'pdf'
              : 'file',
            displayName: file.name,
          }),
        }
      );
      setAttachments((prev) => [res.attachment, ...prev]);
      if (insertAsLink) {
        const safeName = file.name.replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const linkBlock = `<p><span style="color:#60A5FA;font-family:'JetBrains Mono',monospace;">[Attached File: ${safeName}]</span></p>`;
        const nextHtml = `${contentHtml}${linkBlock}`;
        handleRichTextChange(nextHtml, htmlToPlainText(nextHtml));
      }
      setShowFilePicker(false);
      onToast(`Linked "${file.name}" without duplicating binary`, 'success');
      onNoteUpdated();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to attach file', 'error');
    }
  };

  const handleRemoveAttachment = async (attachmentId: string) => {
    if (!note) return;
    try {
      await apiRequest(`/api/notes/${note.id}/attachments/${attachmentId}`, { method: 'DELETE' });
      setAttachments((prev) => prev.filter((a) => a.id !== attachmentId));
      onNoteUpdated();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to remove attachment', 'error');
    }
  };

  const handleLoadRevisions = async () => {
    if (!note) return;
    setShowRevisions(true);
    setLoadingRevisions(true);
    try {
      const res = await apiRequest<{ revisions: NoteRevisionItem[] }>(
        `/api/notes/${note.id}/revisions`
      );
      setRevisions(res.revisions);
    } catch {
      setRevisions([]);
    } finally {
      setLoadingRevisions(false);
    }
  };

  const handleCreateSnapshot = async () => {
    if (!note) return;
    await flushSave(false);
    try {
      const res = await apiRequest<{ revision: NoteRevisionItem }>(
        `/api/notes/${note.id}/revisions`,
        { method: 'POST', body: JSON.stringify({ summary: 'Manual checkpoint' }) }
      );
      setRevisions((prev) => [res.revision, ...prev]);
      onToast('Revision snapshot saved', 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Snapshot failed', 'error');
    }
  };

  const handleRestoreRevision = async (rev: NoteRevisionItem) => {
    if (!note) return;
    try {
      const res = await apiRequest<{ note: NoteItem }>(
        `/api/notes/${note.id}/revisions/${rev.id}/restore`,
        { method: 'POST' }
      );
      setNote(res.note);
      setTitle(res.note.title);
      setContentHtml(res.note.contentHtml || '');
      setContentPlain(res.note.content || '');
      setChecklist(safeParseJsonArray<ChecklistItem>(res.note.checklistJson));
      versionRef.current = res.note.version ?? versionRef.current + 1;
      setSaveState('saved');
      onNoteUpdated();
      onToast(`Restored revision v${rev.version}`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Restore failed', 'error');
    }
  };

  const handleExportPdf = async (saveToDafilemy: boolean) => {
    if (!note) return;
    setShowExportMenu(false);
    setExportingPdf(true);
    try {
      const merged: NoteItem = {
        ...note,
        title,
        content: contentPlain,
        contentHtml,
        checklistJson: checklist.length > 0 ? JSON.stringify(checklist) : note.checklistJson,
      };
      const blob = await exportNoteToPdfBlob(merged, pages);
      const filename = sanitizeFilename(title, 'pdf');
      if (saveToDafilemy) {
        const pdfFile = new File([blob], filename, { type: 'application/pdf' });
        await uploadFileThroughVaultPipeline(pdfFile, null, { allowDuplicate: true });
        onToast(`Saved "${filename}" to Dafilemy vault`, 'success');
      } else {
        downloadBlob(blob, filename);
        onToast(`Exported ${filename}`, 'success');
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'PDF export failed', 'error');
    } finally {
      setExportingPdf(false);
    }
  };

  if (loading) {
    return (
      <div className="flex-1 flex items-center justify-center bg-[#0B0F17] text-slate-400 gap-2 text-xs">
        <Loader2 className="w-4 h-4 animate-spin text-blue-500" />
        <span>Opening note...</span>
      </div>
    );
  }

  if (loadError || !note) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center bg-[#0B0F17] text-red-400 gap-3 p-6">
        <AlertCircle className="w-8 h-8" />
        <p className="text-sm">{loadError || 'Note not found'}</p>
        <button
          type="button"
          onClick={onBack}
          className="px-3.5 py-1.5 rounded bg-[#171F2E] text-slate-200 text-xs"
        >
          Back to Notes
        </button>
      </div>
    );
  }

  const noteTagIds = new Set((note.tags || []).map((t) => t.id));

  return (
    <div
      className={`flex flex-col bg-[#0B0F17] ${
        isFullscreen ? 'fixed inset-0 z-50' : 'flex-1 min-h-0'
      }`}
    >
      {/* Hidden upload inputs */}
      <input
        ref={imageUploadInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void handleUploadAndAttach(f, true);
          e.target.value = '';
        }}
      />
      <input
        ref={fileUploadInputRef}
        type="file"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void handleUploadAndAttach(f, false);
          e.target.value = '';
        }}
      />

      {/* Top Editor Header */}
      <div className="px-4 py-2.5 bg-[#111722] border-b border-[#232D3F] flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <button
            type="button"
            onClick={() => void handleBack()}
            className="p-1.5 rounded-md bg-[#171F2E] hover:bg-[#232D3F] text-slate-300 hover:text-white shrink-0 transition-colors"
            title="Back to Notes Home"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>

          {/* Note Color Dot Picker */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setShowColorMenu((v) => !v)}
              title="Note Color"
              className="w-5 h-5 rounded-full border border-[#334155] shrink-0"
              style={{ backgroundColor: note.color || '#334155' }}
            />
            {showColorMenu && (
              <div className="absolute left-0 top-7 z-30 p-2 bg-[#111722] border border-[#232D3F] rounded-lg shadow-xl flex items-center gap-1.5">
                {NOTE_COLORS.map((c) => (
                  <button
                    key={c.label}
                    type="button"
                    onClick={() => {
                      setShowColorMenu(false);
                      void patchNoteMeta({ color: c.value });
                    }}
                    title={c.label}
                    className="w-5 h-5 rounded-full border border-[#475569]"
                    style={{ backgroundColor: c.value || '#1E293B' }}
                  />
                ))}
              </div>
            )}
          </div>

          <input
            type="text"
            value={title}
            onChange={(e) => handleTitleChange(e.target.value)}
            placeholder="Untitled Note"
            className="flex-1 min-w-[140px] bg-transparent text-sm font-semibold text-slate-100 focus:outline-none placeholder:text-slate-500"
          />
        </div>

        {/* Save Status + Editor Controls */}
        <div className="flex flex-wrap items-center gap-1.5 text-xs shrink-0">
          {/* Save-status indicator */}
          <div className="flex items-center gap-1.5 px-2.5 py-1 rounded bg-[#0B0F17] border border-[#232D3F] font-mono text-[11px] whitespace-nowrap">
            {saveState === 'saving' && (
              <>
                <Loader2 className="w-3 h-3 animate-spin text-blue-400" />
                <span className="text-blue-300">Saving...</span>
              </>
            )}
            {saveState === 'saved' && (
              <>
                <Check className="w-3 h-3 text-emerald-400" />
                <span className="text-slate-400">Saved</span>
              </>
            )}
            {saveState === 'unsaved' && (
              <span className="text-amber-300">Unsaved changes</span>
            )}
            {saveState === 'failed' && (
              <button
                type="button"
                onClick={() => void flushSave(false)}
                className="flex items-center gap-1 text-red-400 hover:text-red-300"
              >
                <RefreshCw className="w-3 h-3" /> Save failed · Retry
              </button>
            )}
          </div>

          {!distractionFree && (
            <>
              <select
                aria-label="Notebook"
                value={note.notebookId || ''}
                onChange={(e) => void patchNoteMeta({ notebookId: e.target.value || null })}
                className="bg-[#0B0F17] border border-[#232D3F] rounded px-2 py-1 text-xs text-slate-200 max-w-[130px] focus:outline-none focus:border-blue-500"
              >
                <option value="">No Notebook</option>
                {notebooks.map((nb) => (
                  <option key={nb.id} value={nb.id}>
                    {nb.name}
                  </option>
                ))}
              </select>

              {/* Tags Popover */}
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setShowTagsPopover((v) => !v)}
                  className="px-2 py-1 rounded bg-[#171F2E] hover:bg-[#232D3F] text-slate-300 whitespace-nowrap"
                >
                  Tags ({note.tags?.length || 0})
                </button>
                {showTagsPopover && (
                  <div className="absolute right-0 top-8 z-30 w-52 bg-[#111722] border border-[#232D3F] rounded-xl shadow-2xl p-2 space-y-1">
                    <div className="text-[11px] font-medium text-slate-400 px-1 pb-1 border-b border-[#1E293B]">
                      Assign Tags
                    </div>
                    {allTags.length === 0 ? (
                      <p className="text-[11px] text-slate-500 p-2">
                        Create tags in Notes sidebar first.
                      </p>
                    ) : (
                      allTags.map((tag) => {
                        const checked = noteTagIds.has(tag.id);
                        return (
                          <label
                            key={tag.id}
                            className="flex items-center gap-2 px-1.5 py-1 rounded hover:bg-[#171F2E] cursor-pointer text-xs text-slate-200"
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => {
                                const nextIds = checked
                                  ? Array.from(noteTagIds).filter((id) => id !== tag.id)
                                  : [...Array.from(noteTagIds), tag.id];
                                void patchNoteMeta({ tagIds: nextIds });
                              }}
                              className="rounded border-[#334155] bg-[#0B0F17] text-blue-600"
                            />
                            <span className="truncate">#{tag.name}</span>
                          </label>
                        );
                      })
                    )}
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={() => void patchNoteMeta({ isPinned: !note.isPinned })}
                title={note.isPinned ? 'Unpin' : 'Pin Note'}
                className={`p-1.5 rounded ${
                  note.isPinned
                    ? 'bg-blue-600/20 text-blue-400'
                    : 'bg-[#171F2E] text-slate-400 hover:text-white'
                }`}
              >
                <Pin className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => void patchNoteMeta({ isFavorite: !note.isFavorite })}
                title={note.isFavorite ? 'Remove Favorite' : 'Favorite Note'}
                className={`p-1.5 rounded ${
                  note.isFavorite
                    ? 'bg-amber-500/20 text-amber-400'
                    : 'bg-[#171F2E] text-slate-400 hover:text-white'
                }`}
              >
                <Star className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setShowAttachments((v) => !v)}
                title="Attachments"
                className={`flex items-center gap-1 px-2 py-1.5 rounded whitespace-nowrap ${
                  showAttachments
                    ? 'bg-blue-600/20 text-blue-300'
                    : 'bg-[#171F2E] text-slate-300 hover:text-white'
                }`}
              >
                <Paperclip className="w-3.5 h-3.5" />
                <span className="font-mono tabular-nums text-[11px]">{attachments.length}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleLoadRevisions()}
                title="Revision History"
                className="p-1.5 rounded bg-[#171F2E] hover:bg-[#232D3F] text-slate-300"
              >
                <History className="w-3.5 h-3.5" />
              </button>

              {/* Export Menu */}
              <div className="relative">
                <button
                  type="button"
                  disabled={exportingPdf}
                  onClick={() => setShowExportMenu((v) => !v)}
                  className="flex items-center gap-1 px-2.5 py-1.5 rounded bg-[#171F2E] hover:bg-[#232D3F] text-slate-200 whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>{exportingPdf ? 'Exporting...' : 'Export'}</span>
                </button>
                {showExportMenu && (
                  <div className="absolute right-0 top-8 z-30 w-56 bg-[#111722] border border-[#232D3F] rounded-xl shadow-2xl p-1.5 space-y-0.5 text-xs">
                    <button
                      type="button"
                      onClick={() => void handleExportPdf(false)}
                      className="w-full text-left px-2.5 py-1.5 rounded hover:bg-[#171F2E] text-slate-200"
                    >
                      Export as PDF (Download)
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleExportPdf(true)}
                      className="w-full text-left px-2.5 py-1.5 rounded hover:bg-[#171F2E] text-blue-300"
                    >
                      Export PDF & Save to Dafilemy
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setShowExportMenu(false);
                        const md = noteToMarkdown({
                          ...note,
                          title,
                          content: contentPlain,
                          contentHtml,
                          checklistJson: JSON.stringify(checklist),
                        });
                        downloadBlob(
                          new Blob([md], { type: 'text/markdown;charset=utf-8' }),
                          sanitizeFilename(title, 'md')
                        );
                      }}
                      className="w-full text-left px-2.5 py-1.5 rounded hover:bg-[#171F2E] text-slate-200"
                    >
                      Export as Markdown (.md)
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setShowExportMenu(false);
                        const txt = noteToPlainTxt({
                          ...note,
                          title,
                          content: contentPlain,
                          contentHtml,
                          checklistJson: JSON.stringify(checklist),
                        });
                        downloadBlob(
                          new Blob([txt], { type: 'text/plain;charset=utf-8' }),
                          sanitizeFilename(title, 'txt')
                        );
                      }}
                      className="w-full text-left px-2.5 py-1.5 rounded hover:bg-[#171F2E] text-slate-200"
                    >
                      Export as Plain Text (.txt)
                    </button>
                    {pages.length > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setShowExportMenu(false);
                          const url = renderPageToPngDataUrl(pages[0], false);
                          if (url) {
                            fetch(url)
                              .then((r) => r.blob())
                              .then((b) => downloadBlob(b, sanitizeFilename(title, 'png')))
                              .catch(() => {});
                          }
                        }}
                        className="w-full text-left px-2.5 py-1.5 rounded hover:bg-[#171F2E] text-slate-200"
                      >
                        Export Drawing Page 1 (.png)
                      </button>
                    )}
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={async () => {
                  await apiRequest(`/api/notes/${note.id}/archive`, {
                    method: 'POST',
                    body: JSON.stringify({ archived: !note.isArchived }),
                  });
                  setNote((prev) => (prev ? { ...prev, isArchived: !prev.isArchived } : prev));
                  onNoteUpdated();
                  onToast(note.isArchived ? 'Note unarchived' : 'Note archived', 'info');
                }}
                title={note.isArchived ? 'Unarchive' : 'Archive'}
                className="p-1.5 rounded bg-[#171F2E] hover:bg-[#232D3F] text-slate-300"
              >
                <Archive className="w-3.5 h-3.5" />
              </button>

              {note.isDeleted ? (
                <button
                  type="button"
                  onClick={async () => {
                    await apiRequest(`/api/notes/${note.id}/restore`, { method: 'POST' });
                    setNote((prev) => (prev ? { ...prev, isDeleted: false } : prev));
                    onNoteUpdated();
                    onToast('Note restored from Trash', 'success');
                  }}
                  className="flex items-center gap-1 px-2.5 py-1.5 rounded bg-emerald-600/20 text-emerald-300 hover:bg-emerald-600/30 whitespace-nowrap"
                >
                  <RotateCcw className="w-3.5 h-3.5" /> Restore
                </button>
              ) : (
                <button
                  type="button"
                  onClick={async () => {
                    await apiRequest(`/api/notes/${note.id}`, { method: 'DELETE' });
                    onNoteUpdated();
                    onToast('Note moved to Trash', 'info');
                    onBack();
                  }}
                  title="Move to Trash"
                  className="p-1.5 rounded bg-[#171F2E] hover:bg-red-500/20 text-slate-300 hover:text-red-400"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              )}
            </>
          )}

          <button
            type="button"
            onClick={() => setDistractionFree((v) => !v)}
            title="Distraction-Free Writing Mode"
            className={`p-1.5 rounded ${
              distractionFree
                ? 'bg-blue-600 text-white'
                : 'bg-[#171F2E] hover:bg-[#232D3F] text-slate-300'
            }`}
          >
            <EyeOff className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setIsFullscreen((v) => !v)}
            title={isFullscreen ? 'Exit Fullscreen' : 'Fullscreen Editor'}
            className="p-1.5 rounded bg-[#171F2E] hover:bg-[#232D3F] text-slate-300"
          >
            {isFullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>

      {/* Optimistic Version Conflict Banner */}
      {conflictVersion !== null && (
        <div className="px-5 py-2.5 bg-amber-500/15 border-b border-amber-500/35 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-200">
          <span>
            Conflict detected: a newer revision (v{conflictVersion}) exists on the server. Choose
            whether to reload server content or keep your local edits.
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void loadNote()}
              className="px-2.5 py-1 rounded bg-[#171F2E] hover:bg-[#232D3F] text-slate-200"
            >
              Reload Latest
            </button>
            <button
              type="button"
              onClick={() => void flushSave(true)}
              className="px-2.5 py-1 rounded bg-amber-600 hover:bg-amber-500 text-white font-medium"
            >
              Overwrite with My Edits
            </button>
          </div>
        </div>
      )}

      {/* Mixed Mode View Switcher */}
      {note.noteType === 'MIXED' && (
        <div className="px-4 py-1.5 bg-[#0F1522] border-b border-[#232D3F] flex items-center gap-1.5 text-xs">
          <span className="text-slate-400 mr-2">Mixed Mode Layout:</span>
          {(
            [
              { id: 'text', label: 'Rich Text', icon: Type },
              { id: 'ink', label: 'Handwriting', icon: PenTool },
              { id: 'split', label: 'Split View', icon: Columns2 },
            ] as const
          ).map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => setMixedPane(id)}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded transition-colors ${
                mixedPane === id
                  ? 'bg-blue-600 text-white font-medium'
                  : 'text-slate-300 hover:bg-[#171F2E]'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              {label}
            </button>
          ))}
        </div>
      )}

      {/* Main Editor Body + Optional Attachments / Revisions Side Panel */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden">
          {note.noteType === 'HANDWRITING' ? (
            <Suspense
              fallback={
                <div className="flex-1 flex items-center justify-center text-xs text-slate-400 gap-2">
                  <Loader2 className="w-4 h-4 animate-spin text-blue-400" />
                  Loading Handwriting Canvas...
                </div>
              }
            >
              <HandwritingCanvas
                pages={pages}
                onSavePage={handleSaveCanvasPage}
                onAddPage={handleAddCanvasPage}
                onDeletePage={handleDeleteCanvasPage}
                noteTitle={title}
              />
            </Suspense>
          ) : note.noteType === 'PDF_ANNOTATION' && note.sourcePdfFileId ? (
            <Suspense
              fallback={
                <div className="flex-1 flex items-center justify-center text-xs text-slate-400 gap-2">
                  <Loader2 className="w-4 h-4 animate-spin text-blue-400" />
                  Loading PDF Annotation Workspace...
                </div>
              }
            >
              <PdfAnnotationWorkspace
                fileId={note.sourcePdfFileId}
                fileName={note.title.replace(/^PDF Notes:\s*/i, '')}
                noteId={note.id}
              />
            </Suspense>
          ) : note.noteType === 'MIXED' ? (
            <div className="flex-1 flex min-h-0 overflow-hidden">
              {(mixedPane === 'text' || mixedPane === 'split') && (
                <div
                  className={`flex flex-col min-w-0 min-h-0 ${
                    mixedPane === 'split' ? 'w-1/2 border-r border-[#232D3F]' : 'flex-1'
                  }`}
                >
                  <RichTextEditor
                    html={contentHtml}
                    onChange={handleRichTextChange}
                    onRequestInsertImage={() => imageUploadInputRef.current?.click()}
                    distractionFree={distractionFree}
                    editorRefExternal={richEditorDivRef}
                  />
                </div>
              )}
              {(mixedPane === 'ink' || mixedPane === 'split') && (
                <div
                  className={`flex flex-col min-w-0 min-h-0 ${
                    mixedPane === 'split' ? 'w-1/2' : 'flex-1'
                  }`}
                >
                  <Suspense
                    fallback={
                      <div className="flex-1 flex items-center justify-center text-xs text-slate-400 gap-2">
                        <Loader2 className="w-4 h-4 animate-spin text-blue-400" />
                        Loading Handwriting Canvas...
                      </div>
                    }
                  >
                    <HandwritingCanvas
                      pages={pages}
                      onSavePage={handleSaveCanvasPage}
                      onAddPage={handleAddCanvasPage}
                      onDeletePage={handleDeleteCanvasPage}
                      noteTitle={title}
                    />
                  </Suspense>
                </div>
              )}
            </div>
          ) : note.noteType === 'CHECKLIST' ? (
            <div className="flex-1 overflow-y-auto p-6">
              <div className="max-w-2xl mx-auto space-y-5">
                <div className="bg-[#111722] border border-[#232D3F] rounded-xl p-5 space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-semibold text-slate-300 uppercase tracking-wider">
                      Checklist Items
                    </h3>
                    <span className="text-xs font-mono tabular-nums text-slate-400">
                      {checklist.filter((c) => c.checked).length} / {checklist.length} done
                    </span>
                  </div>

                  <div className="space-y-2">
                    {checklist.map((item) => (
                      <div
                        key={item.id}
                        className="flex items-center gap-2.5 p-2 rounded-lg bg-[#0B0F17] border border-[#232D3F]"
                      >
                        <input
                          type="checkbox"
                          checked={item.checked}
                          onChange={() =>
                            updateChecklist(
                              checklist.map((c) =>
                                c.id === item.id ? { ...c, checked: !c.checked } : c
                              )
                            )
                          }
                          className="w-4 h-4 rounded border-[#334155] bg-[#111722] text-blue-600"
                        />
                        <input
                          type="text"
                          value={item.text}
                          onChange={(e) =>
                            updateChecklist(
                              checklist.map((c) =>
                                c.id === item.id ? { ...c, text: e.target.value } : c
                              )
                            )
                          }
                          className={`flex-1 bg-transparent text-xs focus:outline-none ${
                            item.checked ? 'line-through text-slate-500' : 'text-slate-100'
                          }`}
                        />
                        <button
                          type="button"
                          onClick={() =>
                            updateChecklist(checklist.filter((c) => c.id !== item.id))
                          }
                          className="p-1 text-slate-500 hover:text-red-400"
                          title="Remove item"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>

                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (!newTaskText.trim()) return;
                      updateChecklist([
                        ...checklist,
                        { id: crypto.randomUUID(), text: newTaskText.trim(), checked: false },
                      ]);
                      setNewTaskText('');
                    }}
                    className="flex items-center gap-2 pt-1"
                  >
                    <input
                      type="text"
                      value={newTaskText}
                      onChange={(e) => setNewTaskText(e.target.value)}
                      placeholder="Add a checklist item and press Enter..."
                      className="flex-1 bg-[#0B0F17] border border-[#232D3F] rounded-md px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-blue-500"
                    />
                    <button
                      type="submit"
                      className="flex items-center gap-1 px-3 py-2 rounded-md bg-blue-600 hover:bg-blue-500 text-xs font-medium text-white whitespace-nowrap"
                    >
                      <Plus className="w-3.5 h-3.5" /> Add
                    </button>
                  </form>
                </div>

                <div className="border border-[#232D3F] rounded-xl overflow-hidden min-h-[260px] flex flex-col">
                  <div className="px-4 py-2 bg-[#111722] border-b border-[#232D3F] text-xs font-medium text-slate-400">
                    Additional Notes
                  </div>
                  <RichTextEditor
                    html={contentHtml}
                    onChange={handleRichTextChange}
                    onRequestInsertImage={() => imageUploadInputRef.current?.click()}
                    distractionFree={distractionFree}
                    editorRefExternal={richEditorDivRef}
                  />
                </div>
              </div>
            </div>
          ) : (
            <RichTextEditor
              html={contentHtml}
              onChange={handleRichTextChange}
              onRequestInsertImage={() => imageUploadInputRef.current?.click()}
              distractionFree={distractionFree}
              documentStyle={note.noteType === 'DOCUMENT'}
              editorRefExternal={richEditorDivRef}
            />
          )}
        </div>

        {/* Collapsible Attachments Sidebar */}
        {showAttachments && (
          <aside className="w-72 bg-[#111722] border-l border-[#232D3F] flex flex-col shrink-0">
            <div className="px-4 py-3 border-b border-[#232D3F] flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-100">Attachments & Media</span>
              <button
                type="button"
                onClick={() => setShowAttachments(false)}
                className="p-1 text-slate-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3 border-b border-[#232D3F] space-y-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-400 text-[11px]">Inline Image Size</span>
                <div className="flex items-center gap-1">
                  {(['35%', '65%', '100%'] as const).map((w) => (
                    <button
                      key={w}
                      type="button"
                      onClick={() => setImageInsertWidth(w)}
                      className={`px-1.5 py-0.5 rounded font-mono text-[10px] ${
                        imageInsertWidth === w
                          ? 'bg-blue-600 text-white'
                          : 'bg-[#0B0F17] text-slate-400'
                      }`}
                    >
                      {w}
                    </button>
                  ))}
                </div>
              </div>

              <button
                type="button"
                disabled={uploadingAttachment}
                onClick={() => imageUploadInputRef.current?.click()}
                className="w-full flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-md bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white font-medium"
              >
                <Upload className="w-3.5 h-3.5" />
                {uploadingAttachment ? 'Uploading...' : 'Insert Image (Vault/Cloudinary)'}
              </button>

              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  disabled={uploadingAttachment}
                  onClick={() => fileUploadInputRef.current?.click()}
                  className="px-2 py-1.5 rounded-md bg-[#171F2E] hover:bg-[#232D3F] text-slate-200 text-[11px] whitespace-nowrap"
                >
                  Upload File
                </button>
                <button
                  type="button"
                  onClick={() => void handleOpenExistingFilePicker()}
                  className="px-2 py-1.5 rounded-md bg-[#171F2E] hover:bg-[#232D3F] text-slate-200 text-[11px] whitespace-nowrap"
                >
                  Attach Existing
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-3 space-y-2">
              {attachments.length === 0 ? (
                <p className="text-xs text-slate-500 text-center py-6">
                  No attached files yet. Uploaded binaries use Dafilemy&apos;s existing Cloudinary /
                  vault storage.
                </p>
              ) : (
                attachments.map((att) => (
                  <div
                    key={att.id}
                    className="p-2.5 rounded-lg bg-[#0B0F17] border border-[#232D3F] space-y-1.5 text-xs"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-slate-200 font-medium truncate">
                          {att.displayName || att.file?.name || 'Attached file'}
                        </div>
                        {att.file && (
                          <div className="text-[11px] font-mono text-slate-500">
                            {formatBytes(att.file.size)} · .{att.file.extension || 'bin'}
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleRemoveAttachment(att.id)}
                        className="p-1 text-slate-500 hover:text-red-400 shrink-0"
                        title="Unlink attachment"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    {att.file && (
                      <button
                        type="button"
                        onClick={() => onOpenFileInViewer(att.file!)}
                        className="flex items-center gap-1 text-[11px] text-blue-400 hover:underline"
                      >
                        <ExternalLink className="w-3 h-3" /> Open in Native Viewer
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
          </aside>
        )}

        {/* Collapsible Revisions Drawer */}
        {showRevisions && (
          <aside className="w-72 bg-[#111722] border-l border-[#232D3F] flex flex-col shrink-0">
            <div className="px-4 py-3 border-b border-[#232D3F] flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-100">Revision History</span>
              <button
                type="button"
                onClick={() => setShowRevisions(false)}
                className="p-1 text-slate-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-3 border-b border-[#232D3F]">
              <button
                type="button"
                onClick={() => void handleCreateSnapshot()}
                className="w-full py-1.5 rounded-md bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium"
              >
                Save Snapshot Now
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-3 space-y-2 text-xs">
              {loadingRevisions ? (
                <div className="py-6 text-center text-slate-400">Loading revisions...</div>
              ) : revisions.length === 0 ? (
                <div className="py-6 text-center text-slate-500">
                  No snapshots yet. Snapshots are captured automatically on edits or manually above.
                </div>
              ) : (
                revisions.map((rev) => (
                  <div
                    key={rev.id}
                    className="p-2.5 rounded-lg bg-[#0B0F17] border border-[#232D3F] space-y-1.5"
                  >
                    <div className="flex items-center justify-between font-mono text-[11px]">
                      <span className="text-blue-400">v{rev.version}</span>
                      <span className="text-slate-500">
                        {new Date(rev.createdAt).toLocaleString()}
                      </span>
                    </div>
                    <div className="text-slate-200 font-medium truncate">{rev.title}</div>
                    {rev.summary && <div className="text-[11px] text-slate-400">{rev.summary}</div>}
                    <button
                      type="button"
                      onClick={() => void handleRestoreRevision(rev)}
                      className="text-[11px] text-emerald-400 hover:underline"
                    >
                      Restore this version
                    </button>
                  </div>
                ))
              )}
            </div>
          </aside>
        )}
      </div>

      {/* Attach Existing Dafilemy File Modal */}
      {showFilePicker && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <div className="bg-[#111722] border border-[#232D3F] rounded-xl max-w-md w-full p-5 space-y-4 shadow-2xl">
            <div className="flex items-start justify-between">
              <div>
                <h4 className="text-sm font-semibold text-slate-100">
                  Attach Existing Dafilemy File
                </h4>
                <p className="text-xs text-slate-400 mt-1">
                  Links directly to the existing PostgreSQL file record without duplicating
                  binaries.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowFilePicker(false)}
                className="p-1 text-slate-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="max-h-64 overflow-y-auto divide-y divide-[#1E293B] border border-[#232D3F] rounded-lg bg-[#0B0F17] text-xs">
              {vaultFiles.length === 0 ? (
                <div className="p-5 text-center text-slate-500">No files available.</div>
              ) : (
                vaultFiles.map((f) => (
                  <div
                    key={f.id}
                    className="px-3 py-2 flex items-center justify-between gap-2 hover:bg-[#171F2E]"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <FileText className="w-3.5 h-3.5 text-blue-400 shrink-0" />
                      <div className="min-w-0">
                        <div className="text-slate-200 truncate">{f.name}</div>
                        <div className="text-[10px] font-mono text-slate-500">
                          {formatBytes(f.size)}
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => void handleAttachExistingFile(f, false)}
                        className="px-2 py-1 rounded bg-blue-600 hover:bg-blue-500 text-white text-[11px]"
                      >
                        Attach
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleAttachExistingFile(f, true)}
                        className="px-2 py-1 rounded bg-[#171F2E] hover:bg-[#232D3F] text-slate-200 text-[11px]"
                      >
                        + Link
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
