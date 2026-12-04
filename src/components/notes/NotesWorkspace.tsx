import React, { useCallback, useEffect, useState } from 'react';
import type {
  FileItem,
  NoteItem,
  NoteTagItem,
  NoteType,
  NotebookItem,
} from '../../shared/types';
import { apiRequest } from '../../lib/api';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { NotesHome, type NotesFilterView } from './NotesHome';
import { NoteEditorView } from './NoteEditorView';
import {
  downloadBlob,
  noteToMarkdown,
  parseImportedNoteFile,
  sanitizeFilename,
} from './noteExportUtils';

interface NotesWorkspaceProps {
  onOpenFileInViewer: (file: FileItem) => void;
}

export const NotesWorkspace: React.FC<NotesWorkspaceProps> = ({ onOpenFileInViewer }) => {
  const {
    activeNoteId,
    setActiveNoteId,
    pendingPdfAnnotateFile,
    clearPendingPdfAnnotateFile,
    showToast,
    openConfirm,
  } = useWorkspaceStore();

  const [notes, setNotes] = useState<NoteItem[]>([]);
  const [notebooks, setNotebooks] = useState<NotebookItem[]>([]);
  const [tags, setTags] = useState<NoteTagItem[]>([]);
  const [loading, setLoading] = useState(true);

  const [filter, setFilter] = useState<NotesFilterView>('all');
  const [selectedNotebookId, setSelectedNotebookId] = useState<string | null>(null);
  const [selectedTagId, setSelectedTagId] = useState<string | null>(null);
  const [noteTypeFilter, setNoteTypeFilter] = useState<NoteType | 'ALL'>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [sortBy, setSortBy] = useState<'updatedAt' | 'createdAt' | 'title'>('updatedAt');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc');
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [totalCount, setTotalCount] = useState(0);

  const [pdfPickerOpen, setPdfPickerOpen] = useState(false);
  const [pdfFiles, setPdfFiles] = useState<FileItem[]>([]);

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(searchQuery);
      setPage(1);
    }, 280);
    return () => clearTimeout(t);
  }, [searchQuery]);

  const fetchNotebooksAndTags = useCallback(async () => {
    try {
      const [nbRes, tagRes] = await Promise.all([
        apiRequest<{ notebooks: NotebookItem[] }>('/api/notebooks'),
        apiRequest<{ tags: NoteTagItem[] }>('/api/note-tags'),
      ]);
      setNotebooks(nbRes.notebooks);
      setTags(tagRes.tags);
    } catch {
      // Handled gracefully
    }
  }, []);

  const fetchNotes = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      params.set('filter', filter);
      if (selectedNotebookId) params.set('notebookId', selectedNotebookId);
      if (selectedTagId) params.set('tagId', selectedTagId);
      if (noteTypeFilter !== 'ALL') params.set('noteType', noteTypeFilter);
      if (debouncedSearch) params.set('search', debouncedSearch);
      params.set('sortBy', sortBy);
      params.set('sortOrder', sortOrder);
      params.set('page', String(page));
      params.set('limit', '36');

      const res = await apiRequest<{
        notes: NoteItem[];
        pagination: { page: number; totalPages: number; total: number };
      }>(`/api/notes?${params.toString()}`);

      setNotes(res.notes);
      setTotalPages(res.pagination.totalPages);
      setTotalCount(res.pagination.total);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to load notes', 'error');
    } finally {
      setLoading(false);
    }
  }, [
    debouncedSearch,
    filter,
    noteTypeFilter,
    page,
    selectedNotebookId,
    selectedTagId,
    showToast,
    sortBy,
    sortOrder,
  ]);

  useEffect(() => {
    void fetchNotebooksAndTags();
  }, [fetchNotebooksAndTags]);

  useEffect(() => {
    void fetchNotes();
  }, [fetchNotes]);

  const openOrCreatePdfAnnotationNote = useCallback(
    async (pdfFile: FileItem) => {
      try {
        // Check if a PDF annotation note already exists for this file
        const existingRes = await apiRequest<{ notes: NoteItem[] }>(
          `/api/notes?noteType=PDF_ANNOTATION&limit=100`
        );
        const match = existingRes.notes.find((n) => n.sourcePdfFileId === pdfFile.id);
        if (match) {
          setActiveNoteId(match.id);
          return;
        }
        const created = await apiRequest<{ note: NoteItem }>('/api/notes', {
          method: 'POST',
          body: JSON.stringify({
            title: `PDF Notes: ${pdfFile.name}`,
            noteType: 'PDF_ANNOTATION',
            sourcePdfFileId: pdfFile.id,
            content: `Non-destructive annotations linked to ${pdfFile.name}`,
          }),
        });
        await fetchNotes();
        setActiveNoteId(created.note.id);
        showToast(`Opened PDF annotation workspace for ${pdfFile.name}`, 'success');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to open PDF annotation', 'error');
      }
    },
    [fetchNotes, setActiveNoteId, showToast]
  );

  // Handle "Annotate PDF" jump from NativeFileViewerModal
  useEffect(() => {
    if (!pendingPdfAnnotateFile) return;
    const file = pendingPdfAnnotateFile;
    clearPendingPdfAnnotateFile();
    void openOrCreatePdfAnnotationNote(file);
  }, [clearPendingPdfAnnotateFile, openOrCreatePdfAnnotationNote, pendingPdfAnnotateFile]);

  const handleCreateNote = async (noteType: NoteType, notebookId?: string | null) => {
    try {
      const defaults: Record<NoteType, { title: string; contentHtml: string }> = {
        TEXT: { title: 'Untitled Note', contentHtml: '<p></p>' },
        HANDWRITING: { title: 'Untitled Sketch', contentHtml: '' },
        MIXED: { title: 'Untitled Mixed Note', contentHtml: '<p></p>' },
        CHECKLIST: { title: 'Untitled Checklist', contentHtml: '' },
        DOCUMENT: {
          title: 'Untitled Document',
          contentHtml: '<h1>Untitled Document</h1><p>Start writing your structured document...</p>',
        },
        PDF_ANNOTATION: { title: 'PDF Annotation', contentHtml: '' },
      };
      const res = await apiRequest<{ note: NoteItem }>('/api/notes', {
        method: 'POST',
        body: JSON.stringify({
          title: defaults[noteType].title,
          noteType,
          notebookId: notebookId || null,
          contentHtml: defaults[noteType].contentHtml,
          checklistJson:
            noteType === 'CHECKLIST'
              ? JSON.stringify([{ id: crypto.randomUUID(), text: 'First task', checked: false }])
              : null,
        }),
      });
      await Promise.all([fetchNotes(), fetchNotebooksAndTags()]);
      setActiveNoteId(res.note.id);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to create note', 'error');
    }
  };

  const handleImportFile = async (file: File) => {
    try {
      const parsed = await parseImportedNoteFile(file);
      const res = await apiRequest<{ note: NoteItem }>('/api/notes', {
        method: 'POST',
        body: JSON.stringify({
          title: parsed.title,
          content: parsed.content,
          contentHtml: parsed.contentHtml,
          noteType: parsed.noteType,
          notebookId: selectedNotebookId,
        }),
      });
      await Promise.all([fetchNotes(), fetchNotebooksAndTags()]);
      setActiveNoteId(res.note.id);
      showToast(`Imported "${file.name}"`, 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Import failed', 'error');
    }
  };

  const handleBulkExport = async (ids: string[]) => {
    try {
      const chunks: string[] = [];
      for (const id of ids) {
        const res = await apiRequest<{ note: NoteItem }>(`/api/notes/${id}`);
        chunks.push(noteToMarkdown(res.note));
      }
      const combined = chunks.join('\n\n---\n\n');
      downloadBlob(
        new Blob([combined], { type: 'text/markdown;charset=utf-8' }),
        sanitizeFilename(`dafilemy-notes-export-${ids.length}`, 'md')
      );
      showToast(`Exported ${ids.length} note${ids.length === 1 ? '' : 's'} as Markdown`, 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Bulk export failed', 'error');
    }
  };

  if (activeNoteId) {
    return (
      <NoteEditorView
        noteId={activeNoteId}
        notebooks={notebooks}
        allTags={tags}
        onBack={() => {
          setActiveNoteId(null);
          void fetchNotes();
          void fetchNotebooksAndTags();
        }}
        onNoteUpdated={() => {
          void fetchNotes();
          void fetchNotebooksAndTags();
        }}
        onOpenFileInViewer={onOpenFileInViewer}
        onToast={showToast}
      />
    );
  }

  return (
    <NotesHome
      notes={notes}
      notebooks={notebooks}
      tags={tags}
      loading={loading}
      filter={filter}
      selectedNotebookId={selectedNotebookId}
      selectedTagId={selectedTagId}
      noteTypeFilter={noteTypeFilter}
      searchQuery={searchQuery}
      sortBy={sortBy}
      sortOrder={sortOrder}
      viewMode={viewMode}
      page={page}
      totalPages={totalPages}
      totalCount={totalCount}
      onFilterChange={(f) => {
        setFilter(f);
        setPage(1);
      }}
      onSelectNotebook={(id) => {
        setSelectedNotebookId(id);
        setPage(1);
      }}
      onSelectTag={(id) => {
        setSelectedTagId(id);
        setPage(1);
      }}
      onNoteTypeFilterChange={(t) => {
        setNoteTypeFilter(t);
        setPage(1);
      }}
      onSearchChange={setSearchQuery}
      onSortByChange={setSortBy}
      onToggleSortOrder={() => setSortOrder((o) => (o === 'asc' ? 'desc' : 'asc'))}
      onViewModeChange={setViewMode}
      onPageChange={setPage}
      onOpenNote={setActiveNoteId}
      onCreateNote={handleCreateNote}
      onOpenPdfPickerForAnnotation={async () => {
        setPdfPickerOpen(true);
        try {
          const res = await apiRequest<{ files: FileItem[] }>(
            '/api/files?folderId=all&extension=pdf&limit=100'
          );
          setPdfFiles(res.files);
        } catch {
          setPdfFiles([]);
        }
      }}
      onImportFile={handleImportFile}
      onCreateNotebook={async (name, color) => {
        try {
          await apiRequest('/api/notebooks', {
            method: 'POST',
            body: JSON.stringify({ name, color }),
          });
          await fetchNotebooksAndTags();
          showToast(`Created notebook "${name}"`, 'success');
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Failed to create notebook', 'error');
        }
      }}
      onRenameNotebook={async (id, name, color) => {
        try {
          await apiRequest(`/api/notebooks/${id}`, {
            method: 'PATCH',
            body: JSON.stringify({ name, color }),
          });
          await fetchNotebooksAndTags();
          showToast(`Updated notebook "${name}"`, 'success');
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Failed to update notebook', 'error');
        }
      }}
      onDeleteNotebook={(id, name) => {
        openConfirm({
          title: `Delete notebook "${name}"?`,
          description:
            'Notes inside this notebook will remain safe in All Notes—only the notebook grouping is removed.',
          confirmLabel: 'Delete Notebook',
          destructive: true,
          onConfirm: async () => {
            await apiRequest(`/api/notebooks/${id}`, { method: 'DELETE' });
            if (selectedNotebookId === id) setSelectedNotebookId(null);
            await Promise.all([fetchNotebooksAndTags(), fetchNotes()]);
            showToast(`Deleted notebook "${name}"`, 'info');
          },
        });
      }}
      onCreateTag={async (name, color) => {
        try {
          await apiRequest('/api/note-tags', {
            method: 'POST',
            body: JSON.stringify({ name, color }),
          });
          await fetchNotebooksAndTags();
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Failed to create tag', 'error');
        }
      }}
      onDeleteTag={async (id) => {
        try {
          await apiRequest(`/api/note-tags/${id}`, { method: 'DELETE' });
          if (selectedTagId === id) setSelectedTagId(null);
          await Promise.all([fetchNotebooksAndTags(), fetchNotes()]);
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Failed to delete tag', 'error');
        }
      }}
      onTogglePin={async (note) => {
        try {
          await apiRequest(`/api/notes/${note.id}/pin`, {
            method: 'POST',
            body: JSON.stringify({ pinned: !note.isPinned }),
          });
          await fetchNotes();
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Failed to pin note', 'error');
        }
      }}
      onToggleFavorite={async (note) => {
        try {
          await apiRequest(`/api/notes/${note.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ isFavorite: !note.isFavorite }),
          });
          await fetchNotes();
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Failed to update favorite', 'error');
        }
      }}
      onBulkAction={async (action, ids, notebookId) => {
        try {
          await apiRequest('/api/notes/bulk', {
            method: 'POST',
            body: JSON.stringify({ action, ids, notebookId }),
          });
          await Promise.all([fetchNotes(), fetchNotebooksAndTags()]);
          showToast(`Updated ${ids.length} note${ids.length === 1 ? '' : 's'}`, 'success');
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Bulk action failed', 'error');
        }
      }}
      onBulkExport={handleBulkExport}
      pdfPickerOpen={pdfPickerOpen}
      pdfFiles={pdfFiles}
      onClosePdfPicker={() => setPdfPickerOpen(false)}
      onSelectPdfForAnnotation={async (pdf) => {
        setPdfPickerOpen(false);
        await openOrCreatePdfAnnotationNote(pdf);
      }}
    />
  );
};
