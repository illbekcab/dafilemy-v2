export type StorageStatus = 'PENDING' | 'ACTIVE' | 'ARCHIVED' | 'FAILED' | 'DELETING';
export type CoolingTier = 'HOT' | 'WARM' | 'COLD' | 'ARCHIVED';
export type StorageProvider = 'POSTGRES_HOT' | 'CLOUDINARY' | 'LOCAL_VAULT';

export interface FolderItem {
  id: string;
  name: string;
  parentId: string | null;
  isSecureRoot?: boolean;
  isInsideSecure?: boolean;
  locked?: boolean;
  createdAt: string;
  updatedAt: string;
  _count?: {
    files: number;
    children: number;
  };
}

export interface FileItem {
  id: string;
  name: string;
  originalName: string;
  mimeType: string;
  extension: string;
  size: number;
  checksum: string;
  folderId: string | null;
  storageProvider: StorageProvider;
  storageStatus: StorageStatus;
  coolingTier: CoolingTier;
  accessCount: number;
  cloudinaryPublicId: string;
  cloudinaryResourceType: 'image' | 'video' | 'raw';
  cloudinaryFormat: string | null;
  cooledAt?: string | null;
  createdAt: string;
  updatedAt: string;
  lastAccessedAt: string;
  archivedAt: string | null;
  _count?: {
    notes: number;
  };
}

export type NoteType =
  | 'TEXT'
  | 'HANDWRITING'
  | 'MIXED'
  | 'CHECKLIST'
  | 'DOCUMENT'
  | 'PDF_ANNOTATION';

export type PaperBackground = 'BLANK' | 'RULED' | 'GRID' | 'DOT';

export interface StrokePoint {
  x: number;
  y: number;
  pressure: number;
}

export interface DrawingStroke {
  id: string;
  tool: 'pen' | 'pencil' | 'highlighter' | 'eraser';
  color: string;
  size: number;
  opacity: number;
  points: StrokePoint[];
}

export interface PdfHighlightRect {
  id: string;
  x: number; // normalized 0..1
  y: number;
  w: number;
  h: number;
  color: string;
}

export interface PdfTextAnnotation {
  id: string;
  x: number; // normalized 0..1
  y: number;
  text: string;
  color: string;
  fontSize: number;
}

export interface ChecklistItem {
  id: string;
  text: string;
  checked: boolean;
}

export interface NotebookItem {
  id: string;
  name: string;
  color: string;
  icon: string;
  parentId: string | null;
  createdAt: string;
  updatedAt: string;
  _count?: {
    notes: number;
  };
}

export interface NoteTagItem {
  id: string;
  name: string;
  color: string;
  createdAt: string;
  _count?: {
    notes: number;
  };
}

export interface NotePageItem {
  id: string;
  noteId: string;
  pageNumber: number;
  background: PaperBackground;
  width: number;
  height: number;
  strokesJson: string;
  thumbnailDataUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface NoteAttachmentItem {
  id: string;
  noteId: string;
  fileId: string;
  displayName: string;
  attachmentType: 'file' | 'image' | 'pdf' | 'document' | 'link';
  positionJson: string | null;
  createdAt: string;
  file?: FileItem | null;
}

export interface NoteRevisionItem {
  id: string;
  noteId: string;
  version: number;
  title: string;
  content: string;
  contentHtml: string;
  summary: string;
  createdAt: string;
}

export interface PdfAnnotationPageItem {
  id: string;
  fileId: string;
  noteId: string | null;
  pageNumber: number;
  strokesJson: string;
  highlightsJson: string;
  textBoxesJson: string;
  createdAt: string;
  updatedAt: string;
}

export interface NoteItem {
  id: string;
  fileId: string | null;
  notebookId?: string | null;
  sourcePdfFileId?: string | null;
  title: string;
  content: string;
  contentHtml?: string;
  checklistJson?: string | null;
  excerpt?: string;
  noteType?: NoteType;
  color?: string;
  isPinned?: boolean;
  isFavorite?: boolean;
  isArchived?: boolean;
  isDeleted?: boolean;
  deletedAt?: string | null;
  version?: number;
  createdAt: string;
  updatedAt: string;
  notebook?: NotebookItem | null;
  tags?: NoteTagItem[];
  pages?: NotePageItem[];
  attachments?: NoteAttachmentItem[];
  sourcePdfFile?: FileItem | null;
  _count?: {
    pages: number;
    attachments: number;
    revisions: number;
  };
}

export interface SecurityConfig {
  autoLogoutEnabled: boolean;
  inactivityTimeoutMinutes: 5 | 10 | 15 | 30 | 45 | 60;
  warningEnabled: boolean;
  logoutOnBrowserClose: boolean;
  secureFolderTimeoutMinutes: number;
}

export interface SessionStatusResponse {
  authenticated: boolean;
  sessionId: string | null;
  autoLogoutEnabled: boolean;
  timeoutMinutes: number;
  warningEnabled: boolean;
  logoutOnBrowserClose: boolean;
  lastActivityAt: string | null;
  expiresAt: string | null;
  remainingSeconds: number | null;
}

export interface SecureFolderStatusResponse {
  folderId: string;
  configured: boolean;
  unlocked: boolean;
  timeoutMinutes: number;
  remainingSeconds: number | null;
  expiresAt: string | null;
  lockedOutUntil: string | null;
  failedAttempts: number;
}

export interface StorageStatsResponse {
  databaseEngine: 'postgres-prisma' | 'local-vault';
  hotCacheMaxMb: number;
  recordedUsage: {
    totalFiles: number;
    totalBytes: number;
    imageCount: number;
    documentCount: number;
    codeCount: number;
    mediaCount: number;
    otherCount: number;
  };
  tierStorage: {
    hotPostgresFiles: number;
    hotPostgresBytes: number;
    coldCloudinaryFiles: number;
    coldCloudinaryBytes: number;
  };
  classifications: {
    HOT: number;
    WARM: number;
    COLD: number;
    ARCHIVED: number;
  };
  providerQuota: {
    available: boolean;
    source: 'cloudinary_api' | 'local_vault';
    plan: string;
    usedBytes: number | null;
    limitBytes: number | null;
    creditsUsedPercent: number | null;
    disclaimer: string;
  };
  recentUploads: FileItem[];
  recentAccessed: FileItem[];
  largestFiles: FileItem[];
}

export type ViewerCategory =
  | 'pdf'
  | 'image'
  | 'svg'
  | 'code'
  | 'text'
  | 'markdown'
  | 'json'
  | 'csv'
  | 'xml'
  | 'html'
  | 'audio'
  | 'video'
  | 'unsupported';
