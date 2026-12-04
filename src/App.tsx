import React, { Suspense, useEffect, useState, useCallback, useMemo } from 'react';
import { useDropzone } from 'react-dropzone';
import {
  Search,
  Upload,
  LayoutGrid,
  List as ListIcon,
  LogOut,
  FileText,
  Image as ImageIcon,
  FileCode,
  Film,
  File as FileIcon,
  Trash2,
  Eye,
  Download,
  CheckSquare,
  Square,
  ArrowUpDown,
  Lock,
  Shield,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import type {
  FolderItem,
  FileItem,
  SecureFolderStatusResponse,
} from './shared/types';
import {
  apiRequest,
  broadcastSessionEvent,
  clearSecureFolderToken,
  clearSessionTokens,
  computeFileSha256,
  formatBytes,
  getAccessToken,
  getRefreshToken,
  getSecureFolderToken,
  registerSessionCallbacks,
  requestFileStreamUrls,
  setSessionTokens,
} from './lib/api';
import { useWorkspaceStore, type UploadTask } from './store/useWorkspaceStore';
import { FolderTreeSidebar } from './components/sidebar/FolderTreeSidebar';
import { RightFileInspector } from './components/inspector/RightFileInspector';
import { NativeFileViewerModal } from './components/viewer/NativeFileViewerModal';
import { StorageAnalyticsView } from './components/analytics/StorageAnalyticsView';
import { SessionTimeoutManager } from './components/security/SessionTimeoutManager';
import {
  SecureFolderModals,
  SecureFolderStatusBanner,
} from './components/security/SecureFolderModals';
import { SecuritySettingsSection } from './components/security/SecuritySettingsSection';

const NotesWorkspace = React.lazy(() =>
  import('./components/notes/NotesWorkspace').then((m) => ({ default: m.NotesWorkspace }))
);

export default function App() {
  const {
    currentFolderId,
    setCurrentFolderId,
    selectedFile,
    setSelectedFile,
    selectedFileIds,
    toggleFileSelection,
    clearSelection,
    viewerFile,
    openViewer,
    closeViewer,
    viewMode,
    setViewMode,
    searchQuery,
    setSearchQuery,
    activeTierFilter,
    activeCategoryFilter,
    setActiveCategoryFilter,
    sortBy,
    setSortBy,
    sortOrder,
    toggleSortOrder,
    rightPanelOpen,
    setRightPanelOpen,
    activeTab,
    setActiveTab,
    uploads,
    upsertUpload,
    removeUpload,
    toast,
    showToast,
    confirmDialog,
    openConfirm,
    closeConfirm,
    sessionExpiredMessage,
    setSessionExpiredMessage,
    secureFolderStatus,
    setSecureFolderStatus,
    secureFolderModalMode,
    pendingSecureFolderId,
    openSecureFolderModal,
    closeSecureFolderModal,
    openPdfAnnotationForFile,
  } = useWorkspaceStore();

  const [authStatus, setAuthStatus] = useState<{
    checking: boolean;
    initialized: boolean;
    authenticated: boolean;
    envManaged: boolean;
  }>({ checking: true, initialized: false, authenticated: false, envManaged: false });

  const [passwordInput, setPasswordInput] = useState('');
  const [confirmPasswordInput, setConfirmPasswordInput] = useState('');
  const [seedSamples, setSeedSamples] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authSubmitting, setAuthSubmitting] = useState(false);

  const [folders, setFolders] = useState<FolderItem[]>([]);
  const [files, setFiles] = useState<FileItem[]>([]);
  const [breadcrumbs, setBreadcrumbs] = useState<Array<{ id: string; name: string }>>([]);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [debouncedSearch, setDebouncedSearch] = useState('');

  // Settings Tab State
  const [coolingDaysInput, setCoolingDaysInput] = useState(7);
  const [maxFileMbInput, setMaxFileMbInput] = useState(40);
  const [hotCacheMaxMbInput, setHotCacheMaxMbInput] = useState(10);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmBusy, setConfirmBusy] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchQuery), 300);
    return () => clearTimeout(t);
  }, [searchQuery]);

  useEffect(() => {
    apiRequest<{ initialized: boolean; authenticated: boolean; envManaged?: boolean }>(
      '/api/auth/status'
    )
      .then((res) =>
        setAuthStatus({
          checking: false,
          initialized: res.initialized,
          authenticated: res.authenticated,
          envManaged: Boolean(res.envManaged),
        })
      )
      .catch(() =>
        setAuthStatus({
          checking: false,
          initialized: false,
          authenticated: false,
          envManaged: false,
        })
      );
  }, []);

  const fetchFolders = useCallback(async () => {
    const res = await apiRequest<{ folders: FolderItem[] }>('/api/folders');
    setFolders(res.folders);
  }, []);

  const fetchSecureFolderStatus = useCallback(async () => {
    try {
      const res = await apiRequest<SecureFolderStatusResponse>('/api/secure-folder/status');
      setSecureFolderStatus(res);
    } catch {
      // Ignore if unauthenticated
    }
  }, [setSecureFolderStatus]);

  const handleForceLogout = useCallback(
    (reason?: string) => {
      clearSessionTokens();
      setSelectedFile(null);
      closeViewer();
      setSecureFolderStatus(null);
      closeSecureFolderModal();
      setSessionExpiredMessage(
        reason || 'You were logged out due to inactivity. Please log in again.'
      );
      setAuthStatus((prev) => ({
        ...prev,
        checking: false,
        initialized: true,
        authenticated: false,
      }));
    },
    [closeSecureFolderModal, closeViewer, setSecureFolderStatus, setSelectedFile, setSessionExpiredMessage]
  );

  // Determine if currently viewing SECURE FOLDER or any nested subfolder inside it
  const isInsideSecureFolder = useMemo(() => {
    if (!currentFolderId || currentFolderId === 'all') return false;
    const map = new Map(folders.map((f) => [f.id, f]));
    let cur: string | null = currentFolderId;
    let guard = 0;
    while (cur && guard < 100) {
      guard++;
      const node = map.get(cur);
      if (!node) return false;
      if (node.isSecureRoot) return true;
      cur = node.parentId;
    }
    return false;
  }, [currentFolderId, folders]);

  const handleSecureFolderLockedCleanup = useCallback(() => {
    clearSecureFolderToken();
    void fetchSecureFolderStatus();
    void fetchFolders();
    if (isInsideSecureFolder) {
      setCurrentFolderId('all');
      setSelectedFile(null);
      closeViewer();
    }
  }, [
    closeViewer,
    fetchFolders,
    fetchSecureFolderStatus,
    isInsideSecureFolder,
    setCurrentFolderId,
    setSelectedFile,
  ]);

  useEffect(() => {
    registerSessionCallbacks({
      onSessionExpired: (msg) => handleForceLogout(msg),
      onSecureFolderLocked: () => {
        handleSecureFolderLockedCleanup();
      },
    });
  }, [handleForceLogout, handleSecureFolderLockedCleanup]);

  const fetchFiles = useCallback(async () => {
    setLoadingFiles(true);
    try {
      const params = new URLSearchParams();
      if (currentFolderId === null) params.set('folderId', 'root');
      else if (currentFolderId === 'all') params.set('folderId', 'all');
      else params.set('folderId', currentFolderId);

      if (debouncedSearch) params.set('search', debouncedSearch);
      if (activeTierFilter !== 'ALL') params.set('coolingTier', activeTierFilter);
      if (activeCategoryFilter !== 'all') params.set('category', activeCategoryFilter);
      params.set('sortBy', sortBy);
      params.set('sortOrder', sortOrder);

      const res = await apiRequest<{ files: FileItem[] }>(`/api/files?${params.toString()}`);
      setFiles(res.files);

      if (currentFolderId && currentFolderId !== 'all') {
        const folderRes = await apiRequest<{
          breadcrumbs: Array<{ id: string; name: string }>;
        }>(`/api/folders/${currentFolderId}`);
        setBreadcrumbs(folderRes.breadcrumbs);
      } else {
        setBreadcrumbs([]);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to load files', 'error');
    } finally {
      setLoadingFiles(false);
    }
  }, [
    currentFolderId,
    debouncedSearch,
    activeTierFilter,
    activeCategoryFilter,
    sortBy,
    sortOrder,
    showToast,
  ]);

  useEffect(() => {
    if (authStatus.authenticated) {
      void fetchSecureFolderStatus();
      void fetchFolders();
      void fetchFiles();
      apiRequest<{
        config: { coolingDays: number; maxFileMb: number; hotCacheMaxMb?: number };
      }>('/api/storage/config')
        .then((res) => {
          setCoolingDaysInput(res.config.coolingDays);
          setMaxFileMbInput(res.config.maxFileMb);
          if (typeof res.config.hotCacheMaxMb === 'number') {
            setHotCacheMaxMbInput(res.config.hotCacheMaxMb);
          }
        })
        .catch(() => {});
    }
  }, [authStatus.authenticated, fetchFolders, fetchFiles, fetchSecureFolderStatus]);

  // Signed Upload Workflow (supports both Cloudinary Direct Signed Upload and Local Vault PUT)
  const executeSignedUpload = useCallback(
    async (file: File, targetFolderId: string | null) => {
      const taskId = crypto.randomUUID();
      const baseTask: UploadTask = {
        id: taskId,
        filename: file.name,
        size: file.size,
        progress: 5,
        status: 'hashing',
        fileObj: file,
        folderId: targetFolderId,
      };
      upsertUpload(baseTask);

      try {
        const checksum = await computeFileSha256(file);
        upsertUpload({ ...baseTask, status: 'uploading', progress: 15 });

        const sigRes = await apiRequest<
          | {
              mode: 'cloudinary';
              fileId: string;
              uploadJobId: string;
              cloudinary: {
                cloudName: string;
                apiKey: string;
                timestamp: number;
                signature: string;
                publicId: string;
                resourceType: 'image' | 'video' | 'raw';
                folder: string;
                type: 'authenticated';
              };
            }
          | {
              mode: 'local';
              fileId: string;
              uploadJobId: string;
              uploadUrl: string;
            }
        >('/api/files/upload/signature', {
          method: 'POST',
          body: JSON.stringify({
            filename: file.name,
            mimeType: file.type || 'application/octet-stream',
            size: file.size,
            checksum,
            folderId: targetFolderId,
          }),
        });

        if (sigRes.mode === 'cloudinary') {
          const { cloudinary, fileId, uploadJobId } = sigRes;

          const cloudResponse = await new Promise<{
            public_id: string;
            version: number | string;
            signature: string;
            bytes: number;
            format?: string;
            resource_type: string;
          }>((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open(
              'POST',
              `https://api.cloudinary.com/v1_1/${cloudinary.cloudName}/${cloudinary.resourceType}/upload`
            );
            xhr.upload.onprogress = (event) => {
              if (event.lengthComputable) {
                const pct = Math.round((event.loaded / event.total) * 75) + 15;
                upsertUpload({ ...baseTask, status: 'uploading', progress: pct });
              }
            };
            xhr.onload = () => {
              if (xhr.status >= 200 && xhr.status < 300) {
                resolve(JSON.parse(xhr.responseText));
              } else {
                reject(new Error(`Cloudinary upload failed (${xhr.status})`));
              }
            };
            xhr.onerror = () => reject(new Error('Network error during Cloudinary upload'));

            const formData = new FormData();
            formData.append('file', file);
            formData.append('api_key', cloudinary.apiKey);
            formData.append('timestamp', String(cloudinary.timestamp));
            formData.append('signature', cloudinary.signature);
            formData.append('public_id', cloudinary.publicId);
            formData.append('folder', cloudinary.folder);
            formData.append('type', cloudinary.type);
            xhr.send(formData);
          });

          upsertUpload({ ...baseTask, status: 'verifying', progress: 95 });
          await apiRequest('/api/files/upload/complete', {
            method: 'POST',
            body: JSON.stringify({
              fileId,
              uploadJobId,
              publicId: cloudResponse.public_id,
              version: cloudResponse.version,
              signature: cloudResponse.signature,
              bytes: cloudResponse.bytes,
              format: cloudResponse.format || null,
              resourceType: cloudResponse.resource_type,
            }),
          });
        } else {
          // Local vault binary PUT with progress & SHA-256 verification
          await new Promise<void>((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open('PUT', sigRes.uploadUrl);
            xhr.withCredentials = true;
            xhr.setRequestHeader('X-Requested-With', 'Dafilemy-SPA');
            const token = getAccessToken();
            if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
            const sfTok = getSecureFolderToken();
            if (sfTok) xhr.setRequestHeader('X-Secure-Folder-Token', sfTok);
            xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');

            xhr.upload.onprogress = (event) => {
              if (event.lengthComputable) {
                const pct = Math.round((event.loaded / event.total) * 80) + 15;
                upsertUpload({ ...baseTask, status: 'uploading', progress: pct });
              }
            };
            xhr.onload = () => {
              if (xhr.status >= 200 && xhr.status < 300) {
                resolve();
              } else {
                let msg = `Upload failed (${xhr.status})`;
                try {
                  const parsed = JSON.parse(xhr.responseText) as { error?: string };
                  if (parsed.error) msg = parsed.error;
                } catch {
                  // Ignore parse errors
                }
                reject(new Error(msg));
              }
            };
            xhr.onerror = () => reject(new Error('Network error during vault upload'));
            xhr.send(file);
          });
        }

        upsertUpload({ ...baseTask, status: 'completed', progress: 100 });
        showToast(`Uploaded ${file.name}`, 'success');
        void fetchFiles();
        void fetchFolders();
        setTimeout(() => removeUpload(taskId), 2800);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Upload failed';
        upsertUpload({
          ...baseTask,
          status: 'error',
          error: message,
        });
        showToast(message, 'error');
      }
    },
    [fetchFiles, fetchFolders, removeUpload, showToast, upsertUpload]
  );

  const onDrop = useCallback(
    (acceptedFiles: File[]) => {
      const targetFolder = currentFolderId === 'all' ? null : currentFolderId;
      acceptedFiles.forEach((f) => void executeSignedUpload(f, targetFolder));
    },
    [currentFolderId, executeSignedUpload]
  );

  const { getRootProps, getInputProps, isDragActive, open: openFileDialog } = useDropzone({
    onDrop,
    noClick: true,
    noKeyboard: true,
  });

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);

    if (!authStatus.initialized && passwordInput !== confirmPasswordInput) {
      setAuthError('Passwords do not match');
      return;
    }

    setAuthSubmitting(true);
    try {
      const endpoint = authStatus.initialized ? '/api/auth/login' : '/api/auth/initialize';
      const body = authStatus.initialized
        ? { password: passwordInput }
        : { password: passwordInput, seedSamples };

      const res = await apiRequest<{
        authenticated: boolean;
        accessToken: string;
        refreshToken: string;
      }>(endpoint, {
        method: 'POST',
        body: JSON.stringify(body),
      });

      setSessionTokens(res.accessToken, res.refreshToken);
      setSessionExpiredMessage(null);
      setPasswordInput('');
      setConfirmPasswordInput('');
      setAuthStatus((prev) => ({
        ...prev,
        checking: false,
        initialized: true,
        authenticated: true,
      }));
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Authentication failed');
    } finally {
      setAuthSubmitting(false);
    }
  };

  const handleQuickDownload = async (file: FileItem) => {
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

  const handleDeleteFolder = (id: string, name: string) => {
    openConfirm({
      title: `Delete folder "${name}"?`,
      description:
        'This permanently deletes this folder along with all nested subfolders, files, and attached developer notes.',
      confirmLabel: 'Delete Folder',
      destructive: true,
      onConfirm: async () => {
        try {
          await apiRequest(`/api/folders/${id}`, { method: 'DELETE' });
          if (currentFolderId === id) setCurrentFolderId('all');
          showToast(`Deleted folder "${name}"`, 'info');
          await Promise.all([fetchFolders(), fetchFiles()]);
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Delete failed', 'error');
        }
      },
    });
  };

  const handleDeleteFile = (id: string, name: string) => {
    openConfirm({
      title: `Delete "${name}"?`,
      description: 'This permanently removes the file binary and all attached notes from the vault.',
      confirmLabel: 'Delete File',
      destructive: true,
      onConfirm: async () => {
        try {
          await apiRequest(`/api/files/${id}`, { method: 'DELETE' });
          if (selectedFile?.id === id) setSelectedFile(null);
          showToast(`Deleted "${name}"`, 'info');
          await Promise.all([fetchFiles(), fetchFolders()]);
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Delete failed', 'error');
        }
      },
    });
  };

  if (authStatus.checking) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-[#0B0F17] text-slate-400 text-sm gap-2.5">
        <Loader2 className="w-4 h-4 animate-spin text-blue-500" />
        <span>Loading Dafilemy Vault...</span>
      </div>
    );
  }

  if (!authStatus.authenticated) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-[#0B0F17] p-6">
        <div className="w-full max-w-md bg-[#111722] border border-[#232D3F] rounded-xl p-8 space-y-6">
          <div className="space-y-1.5">
            <h1 className="text-xl font-bold tracking-tight text-slate-100">Dafilemy</h1>
            <p className="text-xs text-slate-400 leading-relaxed">
              {authStatus.initialized
                ? 'Enter your master password to unlock your personal developer vault.'
                : 'Create your master password to initialize this single-owner vault.'}
            </p>
          </div>

          {sessionExpiredMessage && (
            <div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs leading-relaxed">
              {sessionExpiredMessage}
            </div>
          )}

          <form onSubmit={handleAuthSubmit} className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Master Password
              </label>
              <div className="relative">
                <Lock className="w-4 h-4 absolute left-3 top-2.5 text-slate-500" />
                <input
                  type="password"
                  required
                  minLength={authStatus.initialized ? 1 : 8}
                  value={passwordInput}
                  onChange={(e) => setPasswordInput(e.target.value)}
                  placeholder={
                    authStatus.initialized
                      ? 'Enter master password'
                      : 'Create password (min 8 characters)'
                  }
                  className="w-full pl-9 pr-3 py-2 bg-[#0B0F17] border border-[#232D3F] rounded-lg text-sm text-slate-100 focus:outline-none focus:border-blue-500"
                />
              </div>
            </div>

            {!authStatus.initialized && (
              <>
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1.5">
                    Confirm Master Password
                  </label>
                  <div className="relative">
                    <Shield className="w-4 h-4 absolute left-3 top-2.5 text-slate-500" />
                    <input
                      type="password"
                      required
                      minLength={8}
                      value={confirmPasswordInput}
                      onChange={(e) => setConfirmPasswordInput(e.target.value)}
                      placeholder="Re-enter master password"
                      className="w-full pl-9 pr-3 py-2 bg-[#0B0F17] border border-[#232D3F] rounded-lg text-sm text-slate-100 focus:outline-none focus:border-blue-500"
                    />
                  </div>
                </div>

                <label className="flex items-start gap-2.5 text-xs text-slate-400 cursor-pointer pt-1">
                  <input
                    type="checkbox"
                    checked={seedSamples}
                    onChange={(e) => setSeedSamples(e.target.checked)}
                    className="mt-0.5 rounded border-[#232D3F] bg-[#0B0F17] text-blue-600 focus:ring-blue-500"
                  />
                  <span>
                    Include starter developer files (Markdown, TypeScript, JSON, CSV, SVG, and
                    sandboxed HTML) to test native inline previews right away.
                  </span>
                </label>
              </>
            )}

            {authError && (
              <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/30 text-red-300 text-xs">
                {authError}
              </div>
            )}

            <button
              type="submit"
              disabled={authSubmitting}
              className="w-full py-2.5 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-60 text-white font-medium text-sm transition-colors"
            >
              {authSubmitting
                ? 'Authenticating...'
                : authStatus.initialized
                ? 'Unlock Vault'
                : 'Initialize Vault'}
            </button>
          </form>
        </div>
      </div>
    );
  }

  const getFileIcon = (file: FileItem) => {
    if (file.mimeType.startsWith('image/'))
      return <ImageIcon className="w-4 h-4 text-emerald-400 shrink-0" />;
    if (file.mimeType.startsWith('video/') || file.mimeType.startsWith('audio/'))
      return <Film className="w-4 h-4 text-violet-400 shrink-0" />;
    if (
      [
        'js',
        'ts',
        'jsx',
        'tsx',
        'py',
        'go',
        'rs',
        'c',
        'cpp',
        'sql',
        'sh',
        'json',
        'html',
        'css',
      ].includes(file.extension)
    )
      return <FileCode className="w-4 h-4 text-amber-400 shrink-0" />;
    if (['pdf', 'md', 'txt', 'csv'].includes(file.extension))
      return <FileText className="w-4 h-4 text-blue-400 shrink-0" />;
    return <FileIcon className="w-4 h-4 text-slate-400 shrink-0" />;
  };

  const getTierTextClass = (tier: FileItem['coolingTier']) => {
    if (tier === 'HOT') return 'text-orange-400';
    if (tier === 'WARM') return 'text-amber-400';
    if (tier === 'COLD') return 'text-cyan-400';
    return 'text-violet-400';
  };

  return (
    <div
      {...getRootProps()}
      className="h-screen w-screen flex bg-[#0B0F17] text-[#E6EDF3] overflow-hidden relative"
    >
      <input {...getInputProps()} />

      {/* Global Drag-and-Drop Overlay */}
      {isDragActive && (
        <div className="fixed inset-0 z-50 bg-blue-600/15 backdrop-blur-xs border-2 border-dashed border-blue-400 flex items-center justify-center">
          <div className="bg-[#111722] border border-[#232D3F] px-8 py-6 rounded-xl shadow-2xl text-center">
            <Upload className="w-9 h-9 text-blue-400 mx-auto mb-2" />
            <h3 className="text-sm font-semibold text-slate-100">
              Drop files to upload into Dafilemy
            </h3>
            <p className="text-xs text-slate-400 mt-1">
              SHA-256 verified upload into{' '}
              {currentFolderId && currentFolderId !== 'all'
                ? breadcrumbs[breadcrumbs.length - 1]?.name || 'selected folder'
                : 'Root Directory'}
            </p>
          </div>
        </div>
      )}

      {/* Toast Notification */}
      {toast && (
        <div
          className={`fixed bottom-5 right-5 z-50 px-4 py-2.5 rounded-lg border text-xs font-medium shadow-xl ${
            toast.type === 'error'
              ? 'bg-red-950/95 border-red-500/40 text-red-200'
              : toast.type === 'success'
              ? 'bg-emerald-950/95 border-emerald-500/40 text-emerald-200'
              : 'bg-[#111722] border-[#232D3F] text-slate-200'
          }`}
        >
          {toast.message}
        </div>
      )}

      {/* In-App Confirmation Modal (replaces window.confirm) */}
      {confirmDialog && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <div className="bg-[#111722] border border-[#232D3F] rounded-xl max-w-sm w-full p-5 space-y-4 shadow-2xl">
            <div className="space-y-1.5">
              <h4 className="text-sm font-semibold text-slate-100">{confirmDialog.title}</h4>
              <p className="text-xs text-slate-400 leading-relaxed">
                {confirmDialog.description}
              </p>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={confirmBusy}
                onClick={closeConfirm}
                className="px-3.5 py-1.5 rounded-md bg-[#171F2E] hover:bg-[#232D3F] text-xs font-medium text-slate-300 transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={confirmBusy}
                onClick={async () => {
                  setConfirmBusy(true);
                  try {
                    await confirmDialog.onConfirm();
                  } finally {
                    setConfirmBusy(false);
                    closeConfirm();
                  }
                }}
                className={`px-3.5 py-1.5 rounded-md text-xs font-medium text-white transition-colors ${
                  confirmDialog.destructive
                    ? 'bg-red-600 hover:bg-red-500'
                    : 'bg-blue-600 hover:bg-blue-500'
                }`}
              >
                {confirmBusy ? 'Working...' : confirmDialog.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Backend-Enforced Automatic Session Timeout Controller */}
      <SessionTimeoutManager
        authenticated={authStatus.authenticated}
        onForceLogout={handleForceLogout}
        onSecureFolderRemoteLock={handleSecureFolderLockedCleanup}
      />

      {/* Secure Folder First-Use Setup & Unlock Modals */}
      <SecureFolderModals
        mode={secureFolderModalMode}
        status={secureFolderStatus}
        onClose={closeSecureFolderModal}
        onUnlocked={async (nextStatus) => {
          const targetId = pendingSecureFolderId || nextStatus.folderId;
          setSecureFolderStatus(nextStatus);
          closeSecureFolderModal();
          await fetchFolders();
          if (targetId) {
            setCurrentFolderId(targetId);
          }
          showToast('SECURE FOLDER unlocked', 'success');
        }}
      />

      {/* Left Sidebar Explorer */}
      <FolderTreeSidebar
        folders={folders}
        secureFolderStatus={secureFolderStatus}
        onSecureFolderClick={(folderId) => {
          const mode = secureFolderStatus?.configured ? 'unlock' : 'setup';
          openSecureFolderModal(mode, folderId);
        }}
        onLockSecureFolder={async () => {
          await apiRequest('/api/secure-folder/lock', { method: 'POST' }).catch(() => {});
          clearSecureFolderToken();
          broadcastSessionEvent({ type: 'sf_lock' });
          handleSecureFolderLockedCleanup();
          showToast('SECURE FOLDER locked', 'info');
        }}
        onCreateFolder={async (name, parentId) => {
          try {
            await apiRequest('/api/folders', {
              method: 'POST',
              body: JSON.stringify({ name, parentId }),
            });
            showToast(`Created folder "${name}"`, 'success');
            await fetchFolders();
          } catch (err) {
            showToast(err instanceof Error ? err.message : 'Failed to create folder', 'error');
          }
        }}
        onRenameFolder={async (id, name) => {
          try {
            await apiRequest(`/api/folders/${id}`, {
              method: 'PATCH',
              body: JSON.stringify({ name }),
            });
            await fetchFolders();
          } catch (err) {
            showToast(err instanceof Error ? err.message : 'Failed to rename folder', 'error');
          }
        }}
        onDeleteFolder={handleDeleteFolder}
        onMoveFolder={async (id, targetParentId) => {
          try {
            await apiRequest(`/api/folders/${id}/move`, {
              method: 'POST',
              body: JSON.stringify({ targetParentId }),
            });
            showToast('Folder moved', 'success');
            await fetchFolders();
          } catch (err) {
            showToast(err instanceof Error ? err.message : 'Failed to move folder', 'error');
          }
        }}
      />

      {/* Center Column */}
      <div className="flex-1 flex flex-col min-w-0 h-full">
        {/* Top Bar: Breadcrumbs on left, Search + Primary Upload + Lock on right */}
        <header className="h-14 px-5 bg-[#111722] border-b border-[#232D3F] flex items-center justify-between gap-6 shrink-0">
          <div className="flex items-center gap-1.5 text-xs font-mono overflow-x-auto min-w-0">
            {activeTab === 'notes' ? (
              <span className="text-slate-200 font-sans font-medium">Notes</span>
            ) : activeTab === 'analytics' ? (
              <span className="text-slate-200 font-sans font-medium">Storage Analytics</span>
            ) : activeTab === 'settings' ? (
              <span className="text-slate-200 font-sans font-medium">Settings</span>
            ) : (
              <>
                <button
                  onClick={() => setCurrentFolderId('all')}
                  className="text-slate-400 hover:text-blue-400 whitespace-nowrap transition-colors"
                >
                  vault
                </button>
                {currentFolderId === null && (
                  <>
                    <span className="text-slate-600">/</span>
                    <span className="text-slate-200 whitespace-nowrap">root</span>
                  </>
                )}
                {currentFolderId === 'all' && (
                  <>
                    <span className="text-slate-600">/</span>
                    <span className="text-slate-200 whitespace-nowrap">
                      {activeTierFilter === 'ALL'
                        ? 'all-files'
                        : `tier:${activeTierFilter.toLowerCase()}`}
                    </span>
                  </>
                )}
                {breadcrumbs.map((b) => (
                  <React.Fragment key={b.id}>
                    <span className="text-slate-600">/</span>
                    <button
                      onClick={() => setCurrentFolderId(b.id)}
                      className="text-slate-200 hover:text-blue-400 truncate max-w-[160px] transition-colors"
                    >
                      {b.name}
                    </button>
                  </React.Fragment>
                ))}
              </>
            )}
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <div className="relative w-56 lg:w-72">
              <Search className="w-3.5 h-3.5 absolute left-3 top-2.5 text-slate-500" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  if (activeTab !== 'explorer') setActiveTab('explorer');
                }}
                placeholder="Search files, extensions, notes..."
                className="w-full pl-8 pr-6 py-1.5 bg-[#0B0F17] border border-[#232D3F] rounded-md text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
              />
              {searchQuery && (
                <button
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2 top-1.5 text-sm text-slate-500 hover:text-white"
                  aria-label="Clear search"
                >
                  ×
                </button>
              )}
            </div>

            <button
              onClick={openFileDialog}
              className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-md bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium whitespace-nowrap shrink-0 transition-colors"
            >
              <Upload className="w-3.5 h-3.5" /> Upload
            </button>

            <button
              onClick={async () => {
                const rt = getRefreshToken();
                await apiRequest('/api/auth/logout', {
                  method: 'POST',
                  body: JSON.stringify({ refreshToken: rt }),
                }).catch(() => {});
                broadcastSessionEvent({ type: 'logout', reason: 'You locked your Dafilemy vault.' });
                clearSessionTokens();
                setSelectedFile(null);
                setSecureFolderStatus(null);
                closeViewer();
                setAuthStatus((prev) => ({
                  ...prev,
                  checking: false,
                  initialized: true,
                  authenticated: false,
                }));
              }}
              title="Lock Vault"
              className="p-2 rounded-md bg-[#171F2E] hover:bg-red-500/20 text-slate-300 hover:text-red-400 transition-colors shrink-0"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </header>

        {/* Active Upload Progress Drawer */}
        {uploads.length > 0 && (
          <div className="bg-[#111722] border-b border-[#232D3F] px-5 py-2.5 space-y-2 max-h-36 overflow-y-auto">
            {uploads.map((u) => (
              <div key={u.id} className="flex items-center justify-between text-xs gap-4">
                <span className="truncate font-mono max-w-xs text-slate-200">{u.filename}</span>
                <div className="flex items-center gap-3 flex-1 max-w-md">
                  <div className="w-full bg-[#0B0F17] h-1.5 rounded-full overflow-hidden">
                    <div
                      className={`h-full transition-all ${
                        u.status === 'error'
                          ? 'bg-red-500'
                          : u.status === 'completed'
                          ? 'bg-emerald-500'
                          : 'bg-blue-500'
                      }`}
                      style={{ width: `${u.progress}%` }}
                    />
                  </div>
                  <span className="font-mono tabular-nums text-[11px] text-slate-400 w-28 text-right shrink-0">
                    {u.status === 'error' ? 'Failed' : `${u.progress}% · ${u.status}`}
                  </span>
                  {u.status === 'error' && u.fileObj && (
                    <button
                      onClick={() => {
                        removeUpload(u.id);
                        void executeSignedUpload(u.fileObj!, u.folderId);
                      }}
                      className="text-blue-400 hover:underline flex items-center gap-1 whitespace-nowrap"
                    >
                      <RefreshCw className="w-3 h-3" /> Retry
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Main Content Switcher */}
        {activeTab === 'notes' ? (
          <Suspense
            fallback={
              <div className="flex-1 flex items-center justify-center bg-[#0B0F17] text-slate-400 gap-2 text-xs">
                <Loader2 className="w-4 h-4 animate-spin text-blue-500" />
                <span>Loading Notes Workspace...</span>
              </div>
            }
          >
            <NotesWorkspace onOpenFileInViewer={(file) => openViewer(file)} />
          </Suspense>
        ) : activeTab === 'analytics' ? (
          <StorageAnalyticsView />
        ) : activeTab === 'settings' ? (
          <div className="flex-1 overflow-y-auto p-6 max-w-2xl space-y-8">
            <div className="border-b border-[#232D3F] pb-4">
              <h2 className="text-lg font-semibold text-slate-100">
                System Configuration & Security
              </h2>
              <p className="text-xs text-slate-400 mt-1">
                Configure cooling lifecycle thresholds, upload limits, and master vault password.
              </p>
            </div>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                try {
                  await apiRequest('/api/storage/config', {
                    method: 'PATCH',
                    body: JSON.stringify({
                      coolingDays: Number(coolingDaysInput),
                      maxFileMb: Number(maxFileMbInput),
                      hotCacheMaxMb: Number(hotCacheMaxMbInput),
                    }),
                  });
                  showToast('Storage configuration saved', 'success');
                } catch (err) {
                  showToast(err instanceof Error ? err.message : 'Save failed', 'error');
                }
              }}
              className="bg-[#111722] border border-[#232D3F] rounded-xl p-5 space-y-4"
            >
              <h3 className="text-sm font-semibold text-slate-100">
                PostgreSQL Hot Cache & Cooling Offload Policy
              </h3>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
                <div>
                  <label className="block text-slate-400 mb-1.5">
                    Cooling Period (Days before Cloudinary)
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={365}
                    value={coolingDaysInput}
                    onChange={(e) => setCoolingDaysInput(Number(e.target.value))}
                    className="w-full bg-[#0B0F17] border border-[#232D3F] rounded-md px-3 py-2 font-mono tabular-nums focus:outline-none focus:border-blue-500"
                  />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1.5">
                    Hot Cache Max Size (MB)
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={25}
                    value={hotCacheMaxMbInput}
                    onChange={(e) => setHotCacheMaxMbInput(Number(e.target.value))}
                    className="w-full bg-[#0B0F17] border border-[#232D3F] rounded-md px-3 py-2 font-mono tabular-nums focus:outline-none focus:border-blue-500"
                  />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1.5">Max Upload Size (MB)</label>
                  <input
                    type="number"
                    min={1}
                    max={100}
                    value={maxFileMbInput}
                    onChange={(e) => setMaxFileMbInput(Number(e.target.value))}
                    className="w-full bg-[#0B0F17] border border-[#232D3F] rounded-md px-3 py-2 font-mono tabular-nums focus:outline-none focus:border-blue-500"
                  />
                </div>
              </div>
              <button
                type="submit"
                className="px-4 py-2 rounded-md bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium transition-colors"
              >
                Save Limits
              </button>
            </form>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                try {
                  const res = await apiRequest<{
                    message: string;
                    accessToken: string;
                    refreshToken: string;
                  }>('/api/auth/change-password', {
                    method: 'POST',
                    body: JSON.stringify({ currentPassword, newPassword }),
                  });
                  setSessionTokens(res.accessToken, res.refreshToken);
                  setCurrentPassword('');
                  setNewPassword('');
                  showToast('Master password updated and old sessions revoked', 'success');
                } catch (err) {
                  showToast(err instanceof Error ? err.message : 'Password update failed', 'error');
                }
              }}
              className="bg-[#111722] border border-[#232D3F] rounded-xl p-5 space-y-4"
            >
              <div>
                <h3 className="text-sm font-semibold text-slate-100">Change Master Password</h3>
                {authStatus.envManaged && (
                  <p className="text-xs text-amber-400 mt-1">
                    Master password is controlled via the MASTER_PASSWORD environment secret.
                  </p>
                )}
              </div>
              <div className="space-y-3 text-xs">
                <input
                  type="password"
                  required
                  disabled={authStatus.envManaged}
                  placeholder="Current master password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  className="w-full bg-[#0B0F17] border border-[#232D3F] rounded-md px-3 py-2 disabled:opacity-50 focus:outline-none focus:border-blue-500"
                />
                <input
                  type="password"
                  required
                  minLength={8}
                  disabled={authStatus.envManaged}
                  placeholder="New master password (min 8 characters)"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  className="w-full bg-[#0B0F17] border border-[#232D3F] rounded-md px-3 py-2 disabled:opacity-50 focus:outline-none focus:border-blue-500"
                />
              </div>
              <button
                type="submit"
                disabled={authStatus.envManaged}
                className="px-4 py-2 rounded-md bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-xs font-medium transition-colors"
              >
                Update Password
              </button>
            </form>

            {/* Additive Security: Automatic Session Timeout & SECURE FOLDER Settings */}
            <SecuritySettingsSection
              secureFolderStatus={secureFolderStatus}
              onRefreshSecureFolderStatus={fetchSecureFolderStatus}
              onOpenSecureFolderSetup={() => openSecureFolderModal('setup')}
              onToast={showToast}
            />
          </div>
        ) : (
          <div className="flex-1 flex flex-col min-h-0">
            {/* Secure Folder Active Unlock Banner */}
            {isInsideSecureFolder && secureFolderStatus?.unlocked && (
              <SecureFolderStatusBanner
                status={secureFolderStatus}
                onLocked={() => {
                  handleSecureFolderLockedCleanup();
                  showToast('SECURE FOLDER locked', 'info');
                }}
              />
            )}

            {/* Explorer Filter & Sort Toolbar */}
            <div className="px-5 py-2.5 bg-[#0B0F17] border-b border-[#232D3F] flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-2">
                <div className="flex items-center gap-0.5 p-0.5 bg-[#111722] border border-[#232D3F] rounded-md">
                  {(['all', 'image', 'document', 'code', 'media'] as const).map((cat) => (
                    <button
                      key={cat}
                      onClick={() => setActiveCategoryFilter(cat)}
                      className={`px-2.5 py-1 rounded capitalize whitespace-nowrap shrink-0 transition-colors ${
                        activeCategoryFilter === cat
                          ? 'bg-blue-600 text-white font-medium'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {cat}
                    </button>
                  ))}
                </div>

                {selectedFileIds.length > 0 && (
                  <div className="flex items-center gap-2.5 ml-2 pl-3 border-l border-[#232D3F]">
                    <span className="text-blue-400 font-mono tabular-nums">
                      {selectedFileIds.length} selected
                    </span>
                    <button
                      onClick={() =>
                        openConfirm({
                          title: `Delete ${selectedFileIds.length} files?`,
                          description:
                            'Selected files and their attached notes will be permanently removed.',
                          confirmLabel: 'Delete Selected',
                          destructive: true,
                          onConfirm: async () => {
                            for (const id of selectedFileIds) {
                              await apiRequest(`/api/files/${id}`, { method: 'DELETE' });
                            }
                            clearSelection();
                            setSelectedFile(null);
                            await Promise.all([fetchFiles(), fetchFolders()]);
                            showToast('Selected files deleted', 'info');
                          },
                        })
                      }
                      className="px-2.5 py-1 rounded bg-red-500/15 text-red-400 hover:bg-red-500/25 flex items-center gap-1 whitespace-nowrap transition-colors"
                    >
                      <Trash2 className="w-3 h-3" /> Delete Selected
                    </button>
                    <button
                      onClick={clearSelection}
                      className="text-slate-400 hover:text-white transition-colors"
                    >
                      Clear
                    </button>
                  </div>
                )}
              </div>

              <div className="flex items-center gap-2">
                <select
                  value={sortBy}
                  onChange={(e) =>
                    setSortBy(
                      e.target.value as 'createdAt' | 'name' | 'size' | 'lastAccessedAt'
                    )
                  }
                  className="bg-[#111722] border border-[#232D3F] rounded-md px-2.5 py-1 text-xs text-slate-200 focus:outline-none focus:border-blue-500"
                >
                  <option value="createdAt">Date Uploaded</option>
                  <option value="lastAccessedAt">Last Accessed</option>
                  <option value="name">Name</option>
                  <option value="size">File Size</option>
                </select>
                <button
                  onClick={toggleSortOrder}
                  className="p-1.5 rounded-md bg-[#111722] border border-[#232D3F] hover:bg-[#171F2E] text-slate-300 transition-colors"
                  title={`Sort Order: ${sortOrder.toUpperCase()}`}
                >
                  <ArrowUpDown className="w-3.5 h-3.5" />
                </button>

                <div className="flex items-center bg-[#111722] border border-[#232D3F] rounded-md p-0.5">
                  <button
                    onClick={() => setViewMode('list')}
                    className={`p-1 rounded transition-colors ${
                      viewMode === 'list' ? 'bg-blue-600 text-white' : 'text-slate-400'
                    }`}
                    title="List View"
                  >
                    <ListIcon className="w-3.5 h-3.5" />
                  </button>
                  <button
                    onClick={() => setViewMode('grid')}
                    className={`p-1 rounded transition-colors ${
                      viewMode === 'grid' ? 'bg-blue-600 text-white' : 'text-slate-400'
                    }`}
                    title="Grid View"
                  >
                    <LayoutGrid className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>

            {/* File Collection Area */}
            <div className="flex-1 overflow-y-auto p-5">
              {loadingFiles ? (
                <div className="space-y-2">
                  {[1, 2, 3, 4, 5].map((n) => (
                    <div
                      key={n}
                      className="h-10 rounded-md bg-[#111722] border border-[#232D3F] animate-pulse"
                    />
                  ))}
                </div>
              ) : files.length === 0 ? (
                <div className="h-full flex flex-col items-center justify-center text-center p-8">
                  <div className="w-12 h-12 rounded-xl bg-[#111722] border border-[#232D3F] flex items-center justify-center mb-3">
                    <Upload className="w-5 h-5 text-slate-400" />
                  </div>
                  <h4 className="text-sm font-semibold text-slate-200">No files in this view</h4>
                  <p className="text-xs text-slate-400 max-w-sm mt-1 mb-5 leading-relaxed">
                    Drag and drop files anywhere in the window or choose files from your device to
                    store and inspect them natively without downloading.
                  </p>
                  <button
                    onClick={openFileDialog}
                    className="px-4 py-2 rounded-md bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium transition-colors"
                  >
                    Upload Files
                  </button>
                </div>
              ) : viewMode === 'grid' ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3.5">
                  {files.map((file) => {
                    const isSelected = selectedFile?.id === file.id;
                    const isChecked = selectedFileIds.includes(file.id);
                    return (
                      <div
                        key={file.id}
                        onClick={() => {
                          setSelectedFile(file);
                          setRightPanelOpen(true);
                        }}
                        onDoubleClick={() => openViewer(file)}
                        className={`group p-4 rounded-xl border transition-colors cursor-pointer select-none flex flex-col justify-between h-32 ${
                          isSelected
                            ? 'bg-blue-600/10 border-blue-500/70'
                            : 'bg-[#111722] border-[#232D3F] hover:border-[#334155]'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleFileSelection(file.id);
                              }}
                              className="text-slate-500 hover:text-blue-400"
                              aria-label={`Select ${file.name}`}
                            >
                              {isChecked ? (
                                <CheckSquare className="w-4 h-4 text-blue-400" />
                              ) : (
                                <Square className="w-4 h-4 opacity-0 group-hover:opacity-100 transition-opacity" />
                              )}
                            </button>
                            {getFileIcon(file)}
                          </div>

                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              openViewer(file);
                            }}
                            title="Open Zero-Download Preview"
                            className="p-1.5 rounded-md bg-[#171F2E] hover:bg-blue-600 text-slate-300 hover:text-white transition-colors"
                          >
                            <Eye className="w-3.5 h-3.5" />
                          </button>
                        </div>

                        <div>
                          <h5
                            className="text-xs font-semibold text-slate-100 truncate"
                            title={file.name}
                          >
                            {file.name}
                          </h5>
                          <div className="flex items-center gap-1.5 text-[11px] text-slate-400 font-mono tabular-nums mt-1.5 truncate">
                            <span>{formatBytes(file.size)}</span>
                            <span aria-hidden="true">·</span>
                            <span className={getTierTextClass(file.coolingTier)}>
                              {file.coolingTier}
                            </span>
                            <span aria-hidden="true">·</span>
                            <span className="text-slate-500">
                              {file.storageProvider === 'CLOUDINARY' ? 'CLD' : 'PG'}
                            </span>
                            {file._count && file._count.notes > 0 && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span>{file._count.notes} notes</span>
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                /* High-Density List View Table */
                <div className="bg-[#111722] border border-[#232D3F] rounded-xl overflow-hidden">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="bg-[#0B0F17] border-b border-[#232D3F] text-slate-400 font-medium">
                      <tr>
                        <th className="py-2.5 pl-4 pr-2 w-9"></th>
                        <th className="py-2.5 px-3">Name</th>
                        <th className="py-2.5 px-3">Tier</th>
                        <th className="py-2.5 px-3 text-right">Size</th>
                        <th className="py-2.5 px-3 text-right">Last Accessed</th>
                        <th className="py-2.5 pl-3 pr-4 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#1E293B]">
                      {files.map((file) => {
                        const isSelected = selectedFile?.id === file.id;
                        const isChecked = selectedFileIds.includes(file.id);
                        return (
                          <tr
                            key={file.id}
                            onClick={() => {
                              setSelectedFile(file);
                              setRightPanelOpen(true);
                            }}
                            onDoubleClick={() => openViewer(file)}
                            className={`cursor-pointer transition-colors ${
                              isSelected ? 'bg-blue-600/12' : 'hover:bg-[#171F2E]/70'
                            }`}
                          >
                            <td
                              className="py-2.5 pl-4 pr-2"
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleFileSelection(file.id);
                              }}
                            >
                              {isChecked ? (
                                <CheckSquare className="w-4 h-4 text-blue-400" />
                              ) : (
                                <Square className="w-4 h-4 text-slate-600 hover:text-slate-400" />
                              )}
                            </td>
                            <td className="py-2.5 px-3">
                              <div className="flex items-center gap-2.5 min-w-0">
                                {getFileIcon(file)}
                                <span className="font-medium text-slate-100 truncate max-w-xs lg:max-w-md">
                                  {file.name}
                                </span>
                                {file._count && file._count.notes > 0 && (
                                  <span className="text-[11px] font-mono text-slate-500 whitespace-nowrap">
                                    · {file._count.notes} {file._count.notes === 1 ? 'note' : 'notes'}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="py-2.5 px-3 font-mono text-[11px] whitespace-nowrap">
                              <span className={getTierTextClass(file.coolingTier)}>
                                {file.coolingTier}
                              </span>
                              <span className="text-slate-600 mx-1.5" aria-hidden="true">·</span>
                              <span className="text-slate-400">
                                {file.storageProvider === 'CLOUDINARY' ? 'Cloudinary' : 'Postgres'}
                              </span>
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-400">
                              {formatBytes(file.size)}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-400">
                              {new Date(file.lastAccessedAt).toLocaleDateString()}
                            </td>
                            <td
                              className="py-2.5 pl-3 pr-4 text-right whitespace-nowrap"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  onClick={() => openViewer(file)}
                                  className="px-2.5 py-1 rounded bg-[#171F2E] hover:bg-blue-600 text-slate-200 hover:text-white text-[11px] font-medium transition-colors"
                                >
                                  Preview
                                </button>
                                <button
                                  onClick={() => void handleQuickDownload(file)}
                                  title="Download File"
                                  className="p-1.5 rounded bg-[#171F2E] hover:bg-[#232D3F] text-slate-300 hover:text-white transition-colors"
                                >
                                  <Download className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Right File Inspector & Multi-Notes Panel */}
      {rightPanelOpen && selectedFile && activeTab === 'explorer' && (
        <RightFileInspector
          file={selectedFile}
          folders={folders}
          onClose={() => setRightPanelOpen(false)}
          onRenameFile={async (id, newName) => {
            try {
              const res = await apiRequest<{ file: FileItem }>(`/api/files/${id}`, {
                method: 'PATCH',
                body: JSON.stringify({ name: newName }),
              });
              setSelectedFile(res.file);
              await fetchFiles();
              showToast('File renamed', 'success');
            } catch (err) {
              showToast(err instanceof Error ? err.message : 'Rename failed', 'error');
            }
          }}
          onMoveFile={async (id, folderId) => {
            try {
              const res = await apiRequest<{ file: FileItem }>(`/api/files/${id}/move`, {
                method: 'POST',
                body: JSON.stringify({ folderId }),
              });
              setSelectedFile(res.file);
              await Promise.all([fetchFiles(), fetchFolders()]);
              showToast('File moved', 'success');
            } catch (err) {
              showToast(err instanceof Error ? err.message : 'Move failed', 'error');
            }
          }}
          onDeleteFile={handleDeleteFile}
          onArchiveToggle={async (file) => {
            try {
              const action = file.coolingTier === 'ARCHIVED' ? 'unarchive' : 'archive';
              const res = await apiRequest<{ file: FileItem }>(
                `/api/storage/files/${file.id}/${action}`,
                { method: 'POST' }
              );
              setSelectedFile(res.file);
              await fetchFiles();
              showToast(
                action === 'archive'
                  ? 'File archived and offloaded to Cloudinary cold storage'
                  : 'File warmed back to fast PostgreSQL hot storage',
                'success'
              );
            } catch (err) {
              showToast(err instanceof Error ? err.message : 'Action failed', 'error');
            }
          }}
          onCoolToCloudinary={async (file) => {
            try {
              const res = await apiRequest<{ file: FileItem }>(
                `/api/storage/files/${file.id}/cool`,
                { method: 'POST' }
              );
              setSelectedFile(res.file);
              await fetchFiles();
              showToast(`Moved "${file.name}" to Cloudinary cold storage`, 'success');
            } catch (err) {
              showToast(err instanceof Error ? err.message : 'Cooling offload failed', 'error');
            }
          }}
          onWarmToHot={async (file) => {
            try {
              const res = await apiRequest<{ file: FileItem }>(
                `/api/storage/files/${file.id}/warm`,
                { method: 'POST' }
              );
              setSelectedFile(res.file);
              await fetchFiles();
              showToast(`Re-hydrated "${file.name}" to fast PostgreSQL hot storage`, 'success');
            } catch (err) {
              showToast(err instanceof Error ? err.message : 'Warm hydration failed', 'error');
            }
          }}
        />
      )}

      {/* Native Zero-Download File Viewer Modal */}
      {viewerFile && (
        <NativeFileViewerModal
          file={viewerFile}
          visibleFiles={files}
          onClose={closeViewer}
          onSelectFile={(next) => openViewer(next)}
          onFileAccessed={() => {
            void fetchFiles();
          }}
          onAnnotatePdf={(pdfFile) => openPdfAnnotationForFile(pdfFile)}
        />
      )}
    </div>
  );
}
