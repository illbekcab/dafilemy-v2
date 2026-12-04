import { create } from 'zustand';
import type {
  CoolingTier,
  FileItem,
  SecureFolderStatusResponse,
} from '../shared/types';

export interface UploadTask {
  id: string;
  filename: string;
  size: number;
  progress: number;
  status: 'hashing' | 'uploading' | 'verifying' | 'completed' | 'error';
  error?: string;
  fileObj?: File;
  folderId: string | null;
}

export interface ConfirmDialogState {
  title: string;
  description: string;
  confirmLabel: string;
  destructive?: boolean;
  onConfirm: () => Promise<void> | void;
}

interface WorkspaceState {
  currentFolderId: string | null; // null = Root, 'all' = All Files
  selectedFile: FileItem | null;
  selectedFileIds: string[];
  viewerFile: FileItem | null;
  viewMode: 'grid' | 'list';
  searchQuery: string;
  activeTierFilter: CoolingTier | 'ALL';
  activeCategoryFilter: 'all' | 'image' | 'document' | 'code' | 'media';
  sortBy: 'createdAt' | 'name' | 'size' | 'lastAccessedAt';
  sortOrder: 'asc' | 'desc';
  rightPanelOpen: boolean;
  activeTab: 'explorer' | 'notes' | 'analytics' | 'settings';
  uploads: UploadTask[];
  toast: { message: string; type: 'success' | 'error' | 'info' } | null;
  confirmDialog: ConfirmDialogState | null;

  // Additive Notes, Session Timeout & Secure Folder state
  activeNoteId: string | null;
  pendingPdfAnnotateFile: FileItem | null;
  sessionExpiredMessage: string | null;
  secureFolderStatus: SecureFolderStatusResponse | null;
  secureFolderModalMode: 'none' | 'setup' | 'unlock';
  pendingSecureFolderId: string | null;

  setCurrentFolderId: (id: string | null) => void;
  setSelectedFile: (file: FileItem | null) => void;
  toggleFileSelection: (id: string) => void;
  clearSelection: () => void;
  openViewer: (file: FileItem) => void;
  closeViewer: () => void;
  setViewMode: (mode: 'grid' | 'list') => void;
  setSearchQuery: (q: string) => void;
  setActiveTierFilter: (tier: CoolingTier | 'ALL') => void;
  setActiveCategoryFilter: (cat: 'all' | 'image' | 'document' | 'code' | 'media') => void;
  setSortBy: (sort: 'createdAt' | 'name' | 'size' | 'lastAccessedAt') => void;
  toggleSortOrder: () => void;
  setRightPanelOpen: (open: boolean) => void;
  setActiveTab: (tab: 'explorer' | 'notes' | 'analytics' | 'settings') => void;
  upsertUpload: (task: UploadTask) => void;
  removeUpload: (id: string) => void;
  showToast: (message: string, type?: 'success' | 'error' | 'info') => void;
  openConfirm: (dialog: ConfirmDialogState) => void;
  closeConfirm: () => void;

  setActiveNoteId: (id: string | null) => void;
  openPdfAnnotationForFile: (file: FileItem) => void;
  clearPendingPdfAnnotateFile: () => void;
  setSessionExpiredMessage: (msg: string | null) => void;
  setSecureFolderStatus: (status: SecureFolderStatusResponse | null) => void;
  openSecureFolderModal: (mode: 'setup' | 'unlock', targetFolderId?: string | null) => void;
  closeSecureFolderModal: () => void;
}

export const useWorkspaceStore = create<WorkspaceState>((set) => ({
  currentFolderId: 'all',
  selectedFile: null,
  selectedFileIds: [],
  viewerFile: null,
  viewMode: 'list',
  searchQuery: '',
  activeTierFilter: 'ALL',
  activeCategoryFilter: 'all',
  sortBy: 'createdAt',
  sortOrder: 'desc',
  rightPanelOpen: true,
  activeTab: 'explorer',
  uploads: [],
  toast: null,
  confirmDialog: null,

  activeNoteId: null,
  pendingPdfAnnotateFile: null,
  sessionExpiredMessage: null,
  secureFolderStatus: null,
  secureFolderModalMode: 'none',
  pendingSecureFolderId: null,

  setCurrentFolderId: (id) =>
    set({ currentFolderId: id, selectedFileIds: [], activeTab: 'explorer' }),
  setSelectedFile: (file) =>
    set((state) => ({
      selectedFile: file,
      rightPanelOpen: file ? true : state.rightPanelOpen,
    })),
  toggleFileSelection: (id) =>
    set((state) => ({
      selectedFileIds: state.selectedFileIds.includes(id)
        ? state.selectedFileIds.filter((item) => item !== id)
        : [...state.selectedFileIds, id],
    })),
  clearSelection: () => set({ selectedFileIds: [] }),
  openViewer: (file) => set({ viewerFile: file, selectedFile: file }),
  closeViewer: () => set({ viewerFile: null }),
  setViewMode: (viewMode) => set({ viewMode }),
  setSearchQuery: (searchQuery) => set({ searchQuery }),
  setActiveTierFilter: (activeTierFilter) => set({ activeTierFilter }),
  setActiveCategoryFilter: (activeCategoryFilter) => set({ activeCategoryFilter }),
  setSortBy: (sortBy) => set({ sortBy }),
  toggleSortOrder: () =>
    set((s) => ({ sortOrder: s.sortOrder === 'asc' ? 'desc' : 'asc' })),
  setRightPanelOpen: (rightPanelOpen) => set({ rightPanelOpen }),
  setActiveTab: (activeTab) => set({ activeTab }),
  upsertUpload: (task) =>
    set((state) => {
      const exists = state.uploads.some((u) => u.id === task.id);
      return {
        uploads: exists
          ? state.uploads.map((u) => (u.id === task.id ? task : u))
          : [task, ...state.uploads],
      };
    }),
  removeUpload: (id) =>
    set((state) => ({ uploads: state.uploads.filter((u) => u.id !== id) })),
  showToast: (message, type = 'info') => {
    set({ toast: { message, type } });
    setTimeout(() => {
      set((s) => (s.toast?.message === message ? { toast: null } : s));
    }, 4000);
  },
  openConfirm: (confirmDialog) => set({ confirmDialog }),
  closeConfirm: () => set({ confirmDialog: null }),

  setActiveNoteId: (activeNoteId) => set({ activeNoteId }),
  openPdfAnnotationForFile: (file) =>
    set({
      viewerFile: null,
      activeTab: 'notes',
      pendingPdfAnnotateFile: file,
    }),
  clearPendingPdfAnnotateFile: () => set({ pendingPdfAnnotateFile: null }),
  setSessionExpiredMessage: (sessionExpiredMessage) => set({ sessionExpiredMessage }),
  setSecureFolderStatus: (secureFolderStatus) => set({ secureFolderStatus }),
  openSecureFolderModal: (mode, targetFolderId = null) =>
    set({ secureFolderModalMode: mode, pendingSecureFolderId: targetFolderId }),
  closeSecureFolderModal: () =>
    set({ secureFolderModalMode: 'none', pendingSecureFolderId: null }),
}));
