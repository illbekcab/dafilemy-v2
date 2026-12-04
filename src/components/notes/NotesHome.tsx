import React, { useMemo, useRef, useState } from 'react';
import {
  Plus,
  Search,
  LayoutGrid,
  List as ListIcon,
  Pin,
  Star,
  Archive,
  Trash2,
  Clock,
  BookOpen,
  Tag as TagIcon,
  FileText,
  PenTool,
  Layers,
  CheckSquare,
  FileCode2,
  FileUp,
  ArrowUpDown,
  RotateCcw,
  FolderInput,
  Download,
  Edit3,
  Check,
  Paperclip,
  X,
} from 'lucide-react';
import type {
  FileItem,
  NoteItem,
  NoteTagItem,
  NoteType,
  NotebookItem,
} from '../../shared/types';

export type NotesFilterView =
  | 'all'
  | 'recent'
  | 'pinned'
  | 'favorites'
  | 'archived'
  | 'trash';

interface NotesHomeProps {
  notes: NoteItem[];
  notebooks: NotebookItem[];
  tags: NoteTagItem[];
  loading: boolean;
  filter: NotesFilterView;
  selectedNotebookId: string | null;
  selectedTagId: string | null;
  noteTypeFilter: NoteType | 'ALL';
  searchQuery: string;
  sortBy: 'updatedAt' | 'createdAt' | 'title';
  sortOrder: 'asc' | 'desc';
  viewMode: 'grid' | 'list';
  page: number;
  totalPages: number;
  totalCount: number;
  onFilterChange: (f: NotesFilterView) => void;
  onSelectNotebook: (id: string | null) => void;
  onSelectTag: (id: string | null) => void;
  onNoteTypeFilterChange: (t: NoteType | 'ALL') => void;
  onSearchChange: (q: string) => void;
  onSortByChange: (s: 'updatedAt' | 'createdAt' | 'title') => void;
  onToggleSortOrder: () => void;
  onViewModeChange: (m: 'grid' | 'list') => void;
  onPageChange: (p: number) => void;
  onOpenNote: (id: string) => void;
  onCreateNote: (type: NoteType, notebookId?: string | null) => Promise<void>;
  onOpenPdfPickerForAnnotation: () => void;
  onImportFile: (file: File) => Promise<void>;
  onCreateNotebook: (name: string, color: string) => Promise<void>;
  onRenameNotebook: (id: string, name: string, color: string) => Promise<void>;
  onDeleteNotebook: (id: string, name: string) => void;
  onCreateTag: (name: string, color: string) => Promise<void>;
  onDeleteTag: (id: string) => Promise<void>;
  onTogglePin: (note: NoteItem) => Promise<void>;
  onToggleFavorite: (note: NoteItem) => Promise<void>;
  onBulkAction: (
    action: 'delete' | 'permanentDelete' | 'restore' | 'archive' | 'unarchive' | 'move',
    ids: string[],
    notebookId?: string | null
  ) => Promise<void>;
  onBulkExport: (ids: string[]) => Promise<void>;
  pdfPickerOpen: boolean;
  pdfFiles: FileItem[];
  onClosePdfPicker: () => void;
  onSelectPdfForAnnotation: (file: FileItem) => Promise<void>;
}

const NOTEBOOK_COLORS = [
  '#3B82F6',
  '#10B981',
  '#F59E0B',
  '#EF4444',
  '#8B5CF6',
  '#EC4899',
  '#06B6D4',
];

const NOTE_TYPE_META: Record<
  NoteType,
  { label: string; short: string; icon: React.ComponentType<{ className?: string }> }
> = {
  TEXT: { label: 'Text Note', short: 'Text', icon: FileText },
  HANDWRITING: { label: 'Handwritten Note', short: 'Handwriting', icon: PenTool },
  MIXED: { label: 'Mixed Text & Ink', short: 'Mixed', icon: Layers },
  CHECKLIST: { label: 'Checklist Note', short: 'Checklist', icon: CheckSquare },
  DOCUMENT: { label: 'Document Note', short: 'Document', icon: FileCode2 },
  PDF_ANNOTATION: { label: 'PDF Annotation', short: 'PDF Ink', icon: BookOpen },
};

function highlightMatch(text: string, query: string): React.ReactNode {
  const q = query.trim();
  if (!q) return text;
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const parts = text.split(new RegExp(`(${escaped})`, 'gi'));
  return parts.map((part, idx) =>
    part.toLowerCase() === q.toLowerCase() ? (
      <mark key={idx} className="bg-amber-400/25 text-amber-200 rounded px-0.5">
        {part}
      </mark>
    ) : (
      part
    )
  );
}

export const NotesHome: React.FC<NotesHomeProps> = ({
  notes,
  notebooks,
  tags,
  loading,
  filter,
  selectedNotebookId,
  selectedTagId,
  noteTypeFilter,
  searchQuery,
  sortBy,
  sortOrder,
  viewMode,
  page,
  totalPages,
  totalCount,
  onFilterChange,
  onSelectNotebook,
  onSelectTag,
  onNoteTypeFilterChange,
  onSearchChange,
  onSortByChange,
  onToggleSortOrder,
  onViewModeChange,
  onPageChange,
  onOpenNote,
  onCreateNote,
  onOpenPdfPickerForAnnotation,
  onImportFile,
  onCreateNotebook,
  onRenameNotebook,
  onDeleteNotebook,
  onCreateTag,
  onDeleteTag,
  onTogglePin,
  onToggleFavorite,
  onBulkAction,
  onBulkExport,
  pdfPickerOpen,
  pdfFiles,
  onClosePdfPicker,
  onSelectPdfForAnnotation,
}) => {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [showNewMenu, setShowNewMenu] = useState(false);
  const [showBulkMoveModal, setShowBulkMoveModal] = useState(false);

  const [creatingNotebook, setCreatingNotebook] = useState(false);
  const [nbName, setNbName] = useState('');
  const [nbColor, setNbColor] = useState(NOTEBOOK_COLORS[0]);
  const [editingNotebook, setEditingNotebook] = useState<NotebookItem | null>(null);

  const [creatingTag, setCreatingTag] = useState(false);
  const [tagName, setTagName] = useState('');

  const importInputRef = useRef<HTMLInputElement | null>(null);

  const activeHeading = useMemo(() => {
    if (selectedNotebookId) {
      return notebooks.find((n) => n.id === selectedNotebookId)?.name || 'Notebook';
    }
    if (selectedTagId) {
      const t = tags.find((x) => x.id === selectedTagId);
      return t ? `#${t.name}` : 'Tagged Notes';
    }
    const labels: Record<NotesFilterView, string> = {
      all: 'All Notes',
      recent: 'Recent Notes',
      pinned: 'Pinned Notes',
      favorites: 'Favorite Notes',
      archived: 'Archived Notes',
      trash: 'Trash',
    };
    return labels[filter];
  }, [filter, notebooks, selectedNotebookId, selectedTagId, tags]);

  const toggleSelect = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const handleSaveNotebook = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!nbName.trim()) return;
    if (editingNotebook) {
      await onRenameNotebook(editingNotebook.id, nbName.trim(), nbColor);
      setEditingNotebook(null);
    } else {
      await onCreateNotebook(nbName.trim(), nbColor);
      setCreatingNotebook(false);
    }
    setNbName('');
  };

  const handleSaveTag = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tagName.trim()) return;
    await onCreateTag(tagName.trim(), NOTEBOOK_COLORS[Math.floor(Math.random() * NOTEBOOK_COLORS.length)]);
    setTagName('');
    setCreatingTag(false);
  };

  return (
    <div className="flex-1 flex min-h-0 overflow-hidden bg-[#0B0F17]">
      {/* Notes Left Navigation Sidebar */}
      <aside className="w-56 bg-[#0F1522] border-r border-[#232D3F] flex flex-col shrink-0 overflow-y-auto select-none">
        <div className="p-3 space-y-0.5 text-xs border-b border-[#232D3F]">
          {(
            [
              { key: 'all', label: 'All Notes', icon: BookOpen },
              { key: 'recent', label: 'Recent', icon: Clock },
              { key: 'pinned', label: 'Pinned', icon: Pin },
              { key: 'favorites', label: 'Favorites', icon: Star },
              { key: 'archived', label: 'Archived', icon: Archive },
              { key: 'trash', label: 'Trash', icon: Trash2 },
            ] as const
          ).map(({ key, label, icon: Icon }) => {
            const active = !selectedNotebookId && !selectedTagId && filter === key;
            return (
              <button
                key={key}
                type="button"
                onClick={() => {
                  onSelectNotebook(null);
                  onSelectTag(null);
                  onFilterChange(key);
                  setSelectedIds([]);
                }}
                className={`w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-md transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-blue-600/15 text-blue-300 font-medium'
                    : 'text-slate-300 hover:bg-[#171F2E]'
                }`}
              >
                <Icon className="w-3.5 h-3.5 shrink-0" />
                <span>{label}</span>
              </button>
            );
          })}
        </div>

        {/* Notebooks Section */}
        <div className="p-3 border-b border-[#232D3F]">
          <div className="flex items-center justify-between mb-2">
            <span className="text-[11px] font-medium text-slate-400">Notebooks</span>
            <button
              type="button"
              onClick={() => {
                setEditingNotebook(null);
                setNbName('');
                setNbColor(NOTEBOOK_COLORS[0]);
                setCreatingNotebook((v) => !v);
              }}
              className="p-1 rounded hover:bg-[#171F2E] text-slate-400 hover:text-white"
              title="New Notebook"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>

          {(creatingNotebook || editingNotebook) && (
            <form onSubmit={handleSaveNotebook} className="mb-2.5 p-2 rounded-lg bg-[#0B0F17] border border-[#232D3F] space-y-2">
              <input
                autoFocus
                placeholder="Notebook name..."
                value={nbName}
                onChange={(e) => setNbName(e.target.value)}
                className="w-full bg-[#111722] border border-[#232D3F] rounded px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-blue-500"
              />
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1">
                  {NOTEBOOK_COLORS.map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setNbColor(c)}
                      className={`w-3.5 h-3.5 rounded-full ${
                        nbColor === c ? 'ring-2 ring-white ring-offset-1 ring-offset-[#0B0F17]' : ''
                      }`}
                      style={{ backgroundColor: c }}
                    />
                  ))}
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => {
                      setCreatingNotebook(false);
                      setEditingNotebook(null);
                    }}
                    className="p-1 text-slate-400 hover:text-white"
                  >
                    <X className="w-3 h-3" />
                  </button>
                  <button
                    type="submit"
                    className="p-1 text-blue-400 hover:text-blue-300"
                    title="Save Notebook"
                  >
                    <Check className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </form>
          )}

          <div className="space-y-0.5 text-xs">
            {notebooks.map((nb) => {
              const active = selectedNotebookId === nb.id;
              return (
                <div
                  key={nb.id}
                  onClick={() => {
                    onSelectTag(null);
                    onSelectNotebook(nb.id);
                    onFilterChange('all');
                    setSelectedIds([]);
                  }}
                  className={`group flex items-center justify-between px-2.5 py-1.5 rounded-md cursor-pointer transition-colors ${
                    active
                      ? 'bg-blue-600/15 text-blue-300 font-medium'
                      : 'text-slate-300 hover:bg-[#171F2E]'
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className="w-2.5 h-2.5 rounded-sm shrink-0"
                      style={{ backgroundColor: nb.color || '#3B82F6' }}
                    />
                    <span className="truncate">{nb.name}</span>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <span className="text-[10px] font-mono tabular-nums text-slate-500 group-hover:hidden">
                      {nb._count?.notes ?? 0}
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setCreatingNotebook(false);
                        setEditingNotebook(nb);
                        setNbName(nb.name);
                        setNbColor(nb.color || '#3B82F6');
                      }}
                      className="hidden group-hover:block p-0.5 text-slate-400 hover:text-white"
                      title="Rename Notebook"
                    >
                      <Edit3 className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteNotebook(nb.id, nb.name);
                      }}
                      className="hidden group-hover:block p-0.5 text-slate-400 hover:text-red-400"
                      title="Delete Notebook"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              );
            })}
            {notebooks.length === 0 && (
              <p className="text-[11px] text-slate-500 px-2 py-1">No notebooks yet</p>
            )}
          </div>
        </div>

        {/* Tags Section */}
        <div className="p-3">
          <div className="flex items-center justify-between mb-2">
            <span className="text-[11px] font-medium text-slate-400">Tags</span>
            <button
              type="button"
              onClick={() => setCreatingTag((v) => !v)}
              className="p-1 rounded hover:bg-[#171F2E] text-slate-400 hover:text-white"
              title="New Tag"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>

          {creatingTag && (
            <form onSubmit={handleSaveTag} className="mb-2 flex items-center gap-1">
              <input
                autoFocus
                placeholder="tag-name"
                value={tagName}
                onChange={(e) => setTagName(e.target.value)}
                className="flex-1 min-w-0 bg-[#0B0F17] border border-[#232D3F] rounded px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-blue-500"
              />
              <button
                type="submit"
                className="p-1 text-blue-400 hover:text-blue-300"
                title="Add Tag"
              >
                <Check className="w-3.5 h-3.5" />
              </button>
            </form>
          )}

          <div className="space-y-0.5 text-xs">
            {tags.map((tag) => {
              const active = selectedTagId === tag.id;
              return (
                <div
                  key={tag.id}
                  onClick={() => {
                    onSelectNotebook(null);
                    onSelectTag(active ? null : tag.id);
                    onFilterChange('all');
                  }}
                  className={`group flex items-center justify-between px-2.5 py-1 rounded-md cursor-pointer transition-colors ${
                    active
                      ? 'bg-blue-600/15 text-blue-300 font-medium'
                      : 'text-slate-400 hover:bg-[#171F2E] hover:text-slate-200'
                  }`}
                >
                  <span className="flex items-center gap-1.5 truncate">
                    <TagIcon className="w-3 h-3 shrink-0" />
                    <span className="truncate">#{tag.name}</span>
                  </span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void onDeleteTag(tag.id);
                    }}
                    className="hidden group-hover:block p-0.5 text-slate-500 hover:text-red-400"
                    title="Delete Tag"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      </aside>

      {/* Main Notes Home Area */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Action & Search Bar */}
        <div className="px-5 py-3 bg-[#111722] border-b border-[#232D3F] flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">{activeHeading}</h2>
            <p className="text-[11px] font-mono tabular-nums text-slate-400">
              {totalCount} {totalCount === 1 ? 'note' : 'notes'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-52 sm:w-64">
              <Search className="w-3.5 h-3.5 absolute left-2.5 top-2.5 text-slate-500" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => onSearchChange(e.target.value)}
                placeholder="Search notes, notebooks, tags..."
                className="w-full pl-8 pr-6 py-1.5 bg-[#0B0F17] border border-[#232D3F] rounded-md text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => onSearchChange('')}
                  className="absolute right-2 top-1.5 text-slate-500 hover:text-white"
                  aria-label="Clear search"
                >
                  ×
                </button>
              )}
            </div>

            <input
              ref={importInputRef}
              type="file"
              accept=".md,.markdown,.txt"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void onImportFile(file);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              onClick={() => importInputRef.current?.click()}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-[#171F2E] hover:bg-[#232D3F] border border-[#232D3F] text-xs font-medium text-slate-200 whitespace-nowrap transition-colors"
              title="Import Markdown or TXT file as a note"
            >
              <FileUp className="w-3.5 h-3.5" />
              Import
            </button>

            <div className="relative">
              <button
                type="button"
                onClick={() => setShowNewMenu((v) => !v)}
                className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-md bg-blue-600 hover:bg-blue-500 text-xs font-medium text-white whitespace-nowrap transition-colors"
              >
                <Plus className="w-3.5 h-3.5" />
                New Note
              </button>

              {showNewMenu && (
                <div className="absolute right-0 top-9 z-30 w-56 bg-[#111722] border border-[#232D3F] rounded-xl shadow-2xl p-1.5 space-y-0.5 text-xs">
                  {(
                    [
                      'TEXT',
                      'HANDWRITING',
                      'MIXED',
                      'CHECKLIST',
                      'DOCUMENT',
                      'PDF_ANNOTATION',
                    ] as NoteType[]
                  ).map((t) => {
                    const meta = NOTE_TYPE_META[t];
                    const Icon = meta.icon;
                    return (
                      <button
                        key={t}
                        type="button"
                        onClick={() => {
                          setShowNewMenu(false);
                          if (t === 'PDF_ANNOTATION') {
                            onOpenPdfPickerForAnnotation();
                          } else {
                            void onCreateNote(t, selectedNotebookId);
                          }
                        }}
                        className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg hover:bg-[#171F2E] text-slate-200 text-left transition-colors"
                      >
                        <Icon className="w-4 h-4 text-blue-400 shrink-0" />
                        <span>{meta.label}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Filter, Sort & Bulk Toolbar */}
        <div className="px-5 py-2 bg-[#0B0F17] border-b border-[#232D3F] flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Filter note type"
              value={noteTypeFilter}
              onChange={(e) => onNoteTypeFilterChange(e.target.value as NoteType | 'ALL')}
              className="bg-[#111722] border border-[#232D3F] rounded-md px-2.5 py-1 text-xs text-slate-200 focus:outline-none focus:border-blue-500"
            >
              <option value="ALL">All Types</option>
              <option value="TEXT">Text</option>
              <option value="HANDWRITING">Handwriting</option>
              <option value="MIXED">Mixed Text & Ink</option>
              <option value="CHECKLIST">Checklist</option>
              <option value="DOCUMENT">Document</option>
              <option value="PDF_ANNOTATION">PDF Annotation</option>
            </select>

            {selectedIds.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pl-2.5 border-l border-[#232D3F]">
                <span className="font-mono tabular-nums text-blue-400">
                  {selectedIds.length} selected
                </span>
                {filter === 'trash' ? (
                  <>
                    <button
                      type="button"
                      onClick={async () => {
                        await onBulkAction('restore', selectedIds);
                        setSelectedIds([]);
                      }}
                      className="px-2 py-1 rounded bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25 flex items-center gap-1 whitespace-nowrap"
                    >
                      <RotateCcw className="w-3 h-3" /> Restore
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        await onBulkAction('permanentDelete', selectedIds);
                        setSelectedIds([]);
                      }}
                      className="px-2 py-1 rounded bg-red-500/15 text-red-300 hover:bg-red-500/25 flex items-center gap-1 whitespace-nowrap"
                    >
                      <Trash2 className="w-3 h-3" /> Delete Permanently
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => setShowBulkMoveModal(true)}
                      className="px-2 py-1 rounded bg-[#171F2E] hover:bg-[#232D3F] text-slate-200 flex items-center gap-1 whitespace-nowrap"
                    >
                      <FolderInput className="w-3 h-3" /> Move
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        await onBulkAction(
                          filter === 'archived' ? 'unarchive' : 'archive',
                          selectedIds
                        );
                        setSelectedIds([]);
                      }}
                      className="px-2 py-1 rounded bg-[#171F2E] hover:bg-[#232D3F] text-slate-200 flex items-center gap-1 whitespace-nowrap"
                    >
                      <Archive className="w-3 h-3" />
                      {filter === 'archived' ? 'Unarchive' : 'Archive'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void onBulkExport(selectedIds)}
                      className="px-2 py-1 rounded bg-[#171F2E] hover:bg-[#232D3F] text-slate-200 flex items-center gap-1 whitespace-nowrap"
                    >
                      <Download className="w-3 h-3" /> Export
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        await onBulkAction('delete', selectedIds);
                        setSelectedIds([]);
                      }}
                      className="px-2 py-1 rounded bg-red-500/15 text-red-300 hover:bg-red-500/25 flex items-center gap-1 whitespace-nowrap"
                    >
                      <Trash2 className="w-3 h-3" /> Trash
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => setSelectedIds([])}
                  className="text-slate-400 hover:text-white px-1"
                >
                  Clear
                </button>
              </div>
            )}
          </div>

          <div className="flex items-center gap-2">
            <select
              aria-label="Sort notes"
              value={sortBy}
              onChange={(e) =>
                onSortByChange(e.target.value as 'updatedAt' | 'createdAt' | 'title')
              }
              className="bg-[#111722] border border-[#232D3F] rounded-md px-2.5 py-1 text-xs text-slate-200 focus:outline-none focus:border-blue-500"
            >
              <option value="updatedAt">Last Modified</option>
              <option value="createdAt">Date Created</option>
              <option value="title">Alphabetical</option>
            </select>
            <button
              type="button"
              onClick={onToggleSortOrder}
              className="p-1.5 rounded-md bg-[#111722] border border-[#232D3F] hover:bg-[#171F2E] text-slate-300"
              title={`Sort Order: ${sortOrder.toUpperCase()}`}
            >
              <ArrowUpDown className="w-3.5 h-3.5" />
            </button>
            <div className="flex items-center bg-[#111722] border border-[#232D3F] rounded-md p-0.5">
              <button
                type="button"
                onClick={() => onViewModeChange('grid')}
                className={`p-1 rounded ${
                  viewMode === 'grid' ? 'bg-blue-600 text-white' : 'text-slate-400'
                }`}
                title="Grid View"
              >
                <LayoutGrid className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => onViewModeChange('list')}
                className={`p-1 rounded ${
                  viewMode === 'list' ? 'bg-blue-600 text-white' : 'text-slate-400'
                }`}
                title="List View"
              >
                <ListIcon className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>

        {/* Notes Collection */}
        <div className="flex-1 overflow-y-auto p-5">
          {loading ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
              {[1, 2, 3, 4, 5, 6].map((n) => (
                <div
                  key={n}
                  className="h-36 rounded-xl bg-[#111722] border border-[#232D3F] animate-pulse"
                />
              ))}
            </div>
          ) : notes.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center p-8">
              <div className="w-12 h-12 rounded-xl bg-[#111722] border border-[#232D3F] flex items-center justify-center mb-3">
                <PenTool className="w-5 h-5 text-blue-400" />
              </div>
              <h3 className="text-sm font-semibold text-slate-200">No notes in this view</h3>
              <p className="text-xs text-slate-400 max-w-sm mt-1 mb-5 leading-relaxed">
                Create a rich-text note, handwritten sketch, checklist, long-form document, or
                annotate an existing Dafilemy PDF.
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() => void onCreateNote('TEXT', selectedNotebookId)}
                  className="px-3.5 py-2 rounded-md bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium transition-colors"
                >
                  New Text Note
                </button>
                <button
                  type="button"
                  onClick={() => void onCreateNote('HANDWRITING', selectedNotebookId)}
                  className="px-3.5 py-2 rounded-md bg-[#171F2E] hover:bg-[#232D3F] border border-[#232D3F] text-slate-200 text-xs font-medium transition-colors"
                >
                  New Handwritten Note
                </button>
              </div>
            </div>
          ) : viewMode === 'grid' ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3.5">
              {notes.map((note) => {
                const isSelected = selectedIds.includes(note.id);
                const meta = NOTE_TYPE_META[note.noteType || 'TEXT'] || NOTE_TYPE_META.TEXT;
                const TypeIcon = meta.icon;
                const pageCount = note._count?.pages ?? 0;
                const attachmentCount = note._count?.attachments ?? 0;
                const noteTags = note.tags || [];
                return (
                  <div
                    key={note.id}
                    onClick={() => onOpenNote(note.id)}
                    className={`group rounded-xl border transition-colors cursor-pointer flex flex-col justify-between p-4 min-h-[168px] ${
                      isSelected
                        ? 'bg-blue-600/10 border-blue-500/70'
                        : 'bg-[#111722] border-[#232D3F] hover:border-[#334155]'
                    }`}
                  >
                    <div className="space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onClick={(e) => toggleSelect(note.id, e)}
                            onChange={() => {}}
                            aria-label={`Select ${note.title}`}
                            className="rounded border-[#334155] bg-[#0B0F17] text-blue-600 focus:ring-blue-500 shrink-0"
                          />
                          {note.color && (
                            <span
                              className="w-2.5 h-2.5 rounded-full shrink-0"
                              style={{ backgroundColor: note.color }}
                            />
                          )}
                          <h4 className="text-xs font-semibold text-slate-100 truncate">
                            {highlightMatch(note.title || 'Untitled Note', searchQuery)}
                          </h4>
                        </div>
                        <div
                          onClick={(e) => e.stopPropagation()}
                          className="flex items-center gap-0.5 shrink-0"
                        >
                          <button
                            type="button"
                            onClick={() => void onTogglePin(note)}
                            title={note.isPinned ? 'Unpin' : 'Pin'}
                            className={`p-1 rounded hover:bg-[#171F2E] ${
                              note.isPinned ? 'text-blue-400' : 'text-slate-500 opacity-0 group-hover:opacity-100'
                            }`}
                          >
                            <Pin className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => void onToggleFavorite(note)}
                            title={note.isFavorite ? 'Remove favorite' : 'Favorite'}
                            className={`p-1 rounded hover:bg-[#171F2E] ${
                              note.isFavorite ? 'text-amber-400' : 'text-slate-500 opacity-0 group-hover:opacity-100'
                            }`}
                          >
                            <Star className="w-3 h-3" />
                          </button>
                        </div>
                      </div>

                      <p className="text-xs text-slate-400 line-clamp-3 leading-relaxed">
                        {note.excerpt
                          ? highlightMatch(note.excerpt, searchQuery)
                          : note.noteType === 'HANDWRITING'
                          ? `${pageCount} drawing ${pageCount === 1 ? 'page' : 'pages'}`
                          : 'Empty note'}
                      </p>
                    </div>

                    <div className="pt-3 mt-2 border-t border-[#1E293B] space-y-1.5">
                      {noteTags.length > 0 && (
                        <div className="text-[11px] text-slate-400 truncate">
                          {noteTags.map((t) => `#${t.name}`).join(' · ')}
                        </div>
                      )}
                      <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-500">
                        <span className="flex items-center gap-1.5 truncate">
                          <TypeIcon className="w-3 h-3 text-slate-400 shrink-0" />
                          <span>{meta.short}</span>
                          {attachmentCount > 0 && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="flex items-center gap-0.5 text-slate-400">
                                <Paperclip className="w-3 h-3" />
                                {attachmentCount}
                              </span>
                            </>
                          )}
                        </span>
                        <span className="shrink-0">
                          {new Date(note.updatedAt).toLocaleDateString()}
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="border border-[#232D3F] rounded-xl overflow-hidden bg-[#111722] divide-y divide-[#1E293B]">
              {notes.map((note) => {
                const isSelected = selectedIds.includes(note.id);
                const meta = NOTE_TYPE_META[note.noteType || 'TEXT'] || NOTE_TYPE_META.TEXT;
                const TypeIcon = meta.icon;
                const attachmentCount = note._count?.attachments ?? 0;
                return (
                  <div
                    key={note.id}
                    onClick={() => onOpenNote(note.id)}
                    className={`flex items-center justify-between gap-4 px-4 py-3 cursor-pointer transition-colors ${
                      isSelected ? 'bg-blue-600/10' : 'hover:bg-[#171F2E]/70'
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onClick={(e) => toggleSelect(note.id, e)}
                        onChange={() => {}}
                        className="rounded border-[#334155] bg-[#0B0F17] text-blue-600 shrink-0"
                      />
                      <TypeIcon className="w-4 h-4 text-blue-400 shrink-0" />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          {note.color && (
                            <span
                              className="w-2 h-2 rounded-full shrink-0"
                              style={{ backgroundColor: note.color }}
                            />
                          )}
                          <span className="text-xs font-semibold text-slate-100 truncate">
                            {highlightMatch(note.title || 'Untitled Note', searchQuery)}
                          </span>
                          {note.isPinned && <Pin className="w-3 h-3 text-blue-400 shrink-0" />}
                          {note.isFavorite && <Star className="w-3 h-3 text-amber-400 shrink-0" />}
                        </div>
                        <p className="text-[11px] text-slate-400 truncate mt-0.5">
                          {highlightMatch(note.excerpt || 'No text preview', searchQuery)}
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center gap-3 text-[11px] font-mono tabular-nums text-slate-400 shrink-0">
                      {note.notebook?.name && (
                        <span className="hidden md:inline text-slate-300">
                          {note.notebook.name}
                        </span>
                      )}
                      <span className="hidden sm:inline">{meta.short}</span>
                      {attachmentCount > 0 && (
                        <span className="flex items-center gap-0.5">
                          <Paperclip className="w-3 h-3" />
                          {attachmentCount}
                        </span>
                      )}
                      <span className="text-slate-500">
                        {new Date(note.updatedAt).toLocaleDateString()}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Pagination */}
          {totalPages > 1 && (
            <div className="mt-5 flex items-center justify-center gap-2 text-xs font-mono tabular-nums">
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => onPageChange(page - 1)}
                className="px-3 py-1 rounded bg-[#111722] border border-[#232D3F] disabled:opacity-40 text-slate-300 hover:bg-[#171F2E]"
              >
                Prev
              </button>
              <span className="text-slate-400">
                Page {page} / {totalPages}
              </span>
              <button
                type="button"
                disabled={page >= totalPages}
                onClick={() => onPageChange(page + 1)}
                className="px-3 py-1 rounded bg-[#111722] border border-[#232D3F] disabled:opacity-40 text-slate-300 hover:bg-[#171F2E]"
              >
                Next
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Bulk Move Modal */}
      {showBulkMoveModal && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <div className="bg-[#111722] border border-[#232D3F] rounded-xl max-w-sm w-full p-5 space-y-4 shadow-2xl">
            <h4 className="text-sm font-semibold text-slate-100">
              Move {selectedIds.length} note{selectedIds.length === 1 ? '' : 's'} to Notebook
            </h4>
            <div className="max-h-56 overflow-y-auto divide-y divide-[#1E293B] border border-[#232D3F] rounded-lg bg-[#0B0F17] text-xs">
              <button
                type="button"
                onClick={async () => {
                  await onBulkAction('move', selectedIds, null);
                  setSelectedIds([]);
                  setShowBulkMoveModal(false);
                }}
                className="w-full text-left px-3 py-2 hover:bg-[#171F2E] text-slate-300"
              >
                Unfiled (No Notebook)
              </button>
              {notebooks.map((nb) => (
                <button
                  key={nb.id}
                  type="button"
                  onClick={async () => {
                    await onBulkAction('move', selectedIds, nb.id);
                    setSelectedIds([]);
                    setShowBulkMoveModal(false);
                  }}
                  className="w-full text-left px-3 py-2 hover:bg-[#171F2E] text-slate-200 flex items-center gap-2"
                >
                  <span
                    className="w-2.5 h-2.5 rounded-sm shrink-0"
                    style={{ backgroundColor: nb.color || '#3B82F6' }}
                  />
                  <span className="truncate">{nb.name}</span>
                </button>
              ))}
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setShowBulkMoveModal(false)}
                className="px-3.5 py-1.5 rounded bg-[#171F2E] text-xs text-slate-300"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Existing PDF Picker for Non-Destructive PDF Annotation */}
      {pdfPickerOpen && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <div className="bg-[#111722] border border-[#232D3F] rounded-xl max-w-md w-full p-5 space-y-4 shadow-2xl">
            <div className="flex items-start justify-between">
              <div>
                <h4 className="text-sm font-semibold text-slate-100">
                  Select a PDF from Dafilemy to Annotate
                </h4>
                <p className="text-xs text-slate-400 mt-1">
                  Annotations are saved separately in PostgreSQL—your original PDF binary is never
                  modified.
                </p>
              </div>
              <button
                type="button"
                onClick={onClosePdfPicker}
                className="p-1 text-slate-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="max-h-64 overflow-y-auto divide-y divide-[#1E293B] border border-[#232D3F] rounded-lg bg-[#0B0F17] text-xs">
              {pdfFiles.length === 0 ? (
                <div className="p-5 text-center text-slate-400">
                  No PDF files found in your unlocked Dafilemy folders. Upload a PDF first in the
                  File Explorer.
                </div>
              ) : (
                pdfFiles.map((pdf) => (
                  <button
                    key={pdf.id}
                    type="button"
                    onClick={() => void onSelectPdfForAnnotation(pdf)}
                    className="w-full text-left px-3.5 py-2.5 hover:bg-[#171F2E] flex items-center justify-between gap-2 transition-colors"
                  >
                    <span className="flex items-center gap-2 min-w-0 text-slate-200">
                      <FileText className="w-4 h-4 text-blue-400 shrink-0" />
                      <span className="truncate">{pdf.name}</span>
                    </span>
                    <span className="text-[11px] font-mono text-slate-500 shrink-0">
                      Annotate
                    </span>
                  </button>
                ))
              )}
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={onClosePdfPicker}
                className="px-3.5 py-1.5 rounded bg-[#171F2E] text-xs text-slate-300"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
