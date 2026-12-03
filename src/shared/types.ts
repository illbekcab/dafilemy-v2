export type StorageStatus = 'PENDING' | 'ACTIVE' | 'ARCHIVED' | 'FAILED' | 'DELETING';
export type CoolingTier = 'HOT' | 'WARM' | 'COLD' | 'ARCHIVED';
export type StorageProvider = 'POSTGRES_HOT' | 'CLOUDINARY' | 'LOCAL_VAULT';

export interface FolderItem {
  id: string;
  name: string;
  parentId: string | null;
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

export interface NoteItem {
  id: string;
  fileId: string;
  title: string;
  content: string;
  createdAt: string;
  updatedAt: string;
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
