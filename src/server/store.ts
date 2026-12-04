import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  CoolingTier,
  FileItem,
  FolderItem,
  NotebookItem,
  NoteAttachmentItem,
  NoteItem,
  NotePageItem,
  NoteRevisionItem,
  NoteTagItem,
  PdfAnnotationPageItem,
  SecurityConfig,
  StorageStatus,
} from '../shared/types.ts';
import { getCanonicalMimeType, normalizeExtension } from '../shared/fileTypes.ts';
import {
  deleteCloudinaryAsset,
  downloadCloudinaryBuffer,
  getCloudinaryConfig,
  uploadBufferToCloudinary,
} from './cloudinary.ts';
import { computeLogicalTier, type CoolingConfig } from './cooling.ts';
import { sha256Hex } from './crypto.ts';

export const SECURE_FOLDER_NAME = 'SECURE FOLDER';

export interface UserRecord {
  id: string;
  passwordHash: string;
  tokenVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface RefreshTokenRecord {
  id: string;
  userId: string;
  sessionId: string;
  tokenHash: string;
  expiresAt: string;
  lastActivityAt: string;
  inactivityExpiresAt: string | null;
  browserSessionOnly: boolean;
  revokedAt: string | null;
  createdAt: string;
}

export interface SecureFolderConfigRecord {
  id: string;
  userId: string;
  passwordHash: string;
  timeoutMinutes: number;
  failedAttempts: number;
  lockedUntil: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SecureFolderSessionRecord {
  id: string;
  userId: string;
  parentSessionId: string;
  tokenHash: string;
  lastActivityAt: string;
  expiresAt: string;
  revokedAt: string | null;
  createdAt: string;
}

export interface NoteTagRelationRecord {
  noteId: string;
  tagId: string;
}

export interface UploadJobRecord {
  id: string;
  fileId: string;
  status: 'INITIATED' | 'COMPLETED' | 'FAILED' | 'CLEANED';
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface VaultData {
  user: UserRecord | null;
  refreshTokens: RefreshTokenRecord[];
  folders: FolderItem[];
  files: FileItem[];
  notes: NoteItem[];
  notebooks: NotebookItem[];
  notePages: NotePageItem[];
  noteAttachments: NoteAttachmentItem[];
  noteTags: NoteTagItem[];
  noteTagRelations: NoteTagRelationRecord[];
  noteRevisions: NoteRevisionItem[];
  pdfAnnotations: PdfAnnotationPageItem[];
  uploadJobs: UploadJobRecord[];
  config: CoolingConfig;
  securityConfig: SecurityConfig;
  secureFolderConfig: SecureFolderConfigRecord | null;
  secureFolderSessions: SecureFolderSessionRecord[];
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const BLOBS_DIR = path.resolve(DATA_DIR, 'blobs');
const VAULT_FILE = path.resolve(DATA_DIR, 'vault.json');

function ensureStorageDirs() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(BLOBS_DIR)) {
    fs.mkdirSync(BLOBS_DIR, { recursive: true });
  }
}

export function defaultSecurityConfig(): SecurityConfig {
  return {
    autoLogoutEnabled: true,
    inactivityTimeoutMinutes: 15,
    warningEnabled: true,
    logoutOnBrowserClose: false,
    secureFolderTimeoutMinutes: 5,
  };
}

function defaultVault(): VaultData {
  return {
    user: null,
    refreshTokens: [],
    folders: [],
    files: [],
    notes: [],
    notebooks: [],
    notePages: [],
    noteAttachments: [],
    noteTags: [],
    noteTagRelations: [],
    noteRevisions: [],
    pdfAnnotations: [],
    uploadJobs: [],
    config: {
      coolingDays: Number(process.env.COOLING_DAYS) || 7,
      maxFileMb: Number(process.env.MAX_FILE_MB) || 40,
      hotCacheMaxMb: Number(process.env.HOT_CACHE_MAX_MB) || 10,
      autoClassify: true,
    },
    securityConfig: defaultSecurityConfig(),
    secureFolderConfig: null,
    secureFolderSessions: [],
  };
}

export function stripHtmlToExcerpt(html: string, plainFallback = ''): string {
  const source = plainFallback && plainFallback.trim().length > 0
    ? plainFallback
    : html.replace(/<[^>]+>/g, ' ');
  return source.replace(/\s+/g, ' ').trim().slice(0, 220);
}

/**
 * Ensures exactly one root SECURE FOLDER exists in the vault.
 */
export function ensureSecureFolderRoot(vault: VaultData): FolderItem {
  let root = vault.folders.find((f) => f.isSecureRoot === true);
  if (!root) {
    // Check if one already exists by exact reserved name at root level
    root = vault.folders.find(
      (f) => f.parentId === null && f.name.toUpperCase() === SECURE_FOLDER_NAME
    );
    if (root) {
      root.isSecureRoot = true;
      root.name = SECURE_FOLDER_NAME;
      saveVault(vault);
      return root;
    }
    const now = new Date().toISOString();
    root = {
      id: crypto.randomUUID(),
      name: SECURE_FOLDER_NAME,
      parentId: null,
      isSecureRoot: true,
      createdAt: now,
      updatedAt: now,
    };
    vault.folders.push(root);
    saveVault(vault);
  }
  return root;
}

/**
 * Walks parentId chain to determine whether a folderId is the Secure Folder root or any nested subfolder inside it.
 */
export function isFolderInSecureTree(vault: VaultData, folderId: string | null | undefined): boolean {
  if (!folderId) return false;
  let cursor: string | null = folderId;
  let guard = 0;
  while (cursor && guard < 100) {
    guard++;
    const folder = vault.folders.find((f) => f.id === cursor);
    if (!folder) return false;
    if (folder.isSecureRoot) return true;
    cursor = folder.parentId;
  }
  return false;
}

export function getSecureTreeFolderIds(vault: VaultData): Set<string> {
  const root = vault.folders.find((f) => f.isSecureRoot);
  if (!root) return new Set();
  const ids = new Set<string>([root.id]);
  let added = true;
  while (added) {
    added = false;
    for (const f of vault.folders) {
      if (f.parentId && ids.has(f.parentId) && !ids.has(f.id)) {
        ids.add(f.id);
        added = true;
      }
    }
  }
  return ids;
}

function normalizeLoadedVault(parsed: Partial<VaultData>): VaultData {
  const base = defaultVault();
  const now = new Date().toISOString();

  const normalizedNotes: NoteItem[] = (parsed.notes || []).map((n) => ({
    ...n,
    fileId: n.fileId ?? null,
    notebookId: n.notebookId ?? null,
    sourcePdfFileId: n.sourcePdfFileId ?? null,
    content: n.content ?? '',
    contentHtml: n.contentHtml ?? '',
    checklistJson: n.checklistJson ?? null,
    excerpt: n.excerpt ?? stripHtmlToExcerpt(n.contentHtml || '', n.content || ''),
    noteType: n.noteType ?? 'TEXT',
    color: n.color ?? '#111722',
    isPinned: Boolean(n.isPinned),
    isFavorite: Boolean(n.isFavorite),
    isArchived: Boolean(n.isArchived),
    isDeleted: Boolean(n.isDeleted),
    deletedAt: n.deletedAt ?? null,
    version: typeof n.version === 'number' && n.version >= 1 ? n.version : 1,
  }));

  const normalizedRefreshTokens: RefreshTokenRecord[] = (parsed.refreshTokens || []).map((rt) => ({
    ...rt,
    sessionId: rt.sessionId || rt.id,
    lastActivityAt: rt.lastActivityAt || rt.createdAt || now,
    inactivityExpiresAt: rt.inactivityExpiresAt ?? null,
    browserSessionOnly: Boolean(rt.browserSessionOnly),
  }));

  return {
    ...base,
    ...parsed,
    notes: normalizedNotes,
    refreshTokens: normalizedRefreshTokens,
    notebooks: parsed.notebooks || [],
    notePages: parsed.notePages || [],
    noteAttachments: parsed.noteAttachments || [],
    noteTags: parsed.noteTags || [],
    noteTagRelations: parsed.noteTagRelations || [],
    noteRevisions: parsed.noteRevisions || [],
    pdfAnnotations: parsed.pdfAnnotations || [],
    secureFolderConfig: parsed.secureFolderConfig || null,
    secureFolderSessions: parsed.secureFolderSessions || [],
    config: {
      ...base.config,
      ...(parsed.config || {}),
    },
    securityConfig: {
      ...base.securityConfig,
      ...(parsed.securityConfig || {}),
    },
  };
}

let cachedVault: VaultData | null = null;

export function loadVault(): VaultData {
  if (cachedVault) return cachedVault;
  ensureStorageDirs();
  if (!fs.existsSync(VAULT_FILE)) {
    cachedVault = defaultVault();
    ensureSecureFolderRoot(cachedVault);
    saveVault(cachedVault);
    return cachedVault;
  }
  try {
    const raw = fs.readFileSync(VAULT_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Partial<VaultData>;
    cachedVault = normalizeLoadedVault(parsed);
    ensureSecureFolderRoot(cachedVault);
    return cachedVault;
  } catch {
    cachedVault = defaultVault();
    ensureSecureFolderRoot(cachedVault);
    saveVault(cachedVault);
    return cachedVault;
  }
}

export function saveVault(vault: VaultData): void {
  ensureStorageDirs();
  cachedVault = vault;
  const tempPath = `${VAULT_FILE}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(vault, null, 2), 'utf8');
  fs.renameSync(tempPath, VAULT_FILE);
}

/**
 * Resolves a blob path strictly confined inside data/blobs/.
 * Prevents any directory traversal using path.resolve + trailing path.sep check.
 */
export function resolveSafeBlobPath(blobKey: string): string {
  ensureStorageDirs();
  const safeName = blobKey.replace(/[^a-zA-Z0-9._-]/g, '');
  if (!safeName || safeName === '.' || safeName === '..') {
    throw new Error('Invalid blob key');
  }
  const resolved = path.resolve(BLOBS_DIR, safeName);
  if (!resolved.startsWith(BLOBS_DIR + path.sep)) {
    throw new Error('Path traversal attempt blocked');
  }
  return resolved;
}

export function writeLocalBlob(blobKey: string, content: Buffer): string {
  const targetPath = resolveSafeBlobPath(blobKey);
  fs.writeFileSync(targetPath, content);
  return targetPath;
}

export function readLocalBlob(blobKey: string): Buffer {
  const targetPath = resolveSafeBlobPath(blobKey);
  if (!fs.existsSync(targetPath)) {
    throw new Error('Stored file binary not found');
  }
  return fs.readFileSync(targetPath);
}

export function deleteLocalBlob(blobKey: string): void {
  try {
    const targetPath = resolveSafeBlobPath(blobKey);
    if (fs.existsSync(targetPath)) {
      fs.unlinkSync(targetPath);
    }
  } catch {
    // Ignore missing blobs
  }
}

/**
 * Physically offloads a single file from fast Hot Storage to Cloudinary authenticated storage,
 * then frees its hot storage bytes.
 */
export async function offloadSingleFileToCloudinary(
  vault: VaultData,
  file: FileItem,
  targetTier: CoolingTier = 'COLD'
): Promise<FileItem> {
  const cloudCfg = getCloudinaryConfig();
  if (!cloudCfg) {
    throw new Error(
      'Cloudinary credentials (CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET) are required to offload cold files.'
    );
  }

  const now = new Date().toISOString();
  if (file.storageProvider === 'CLOUDINARY') {
    file.coolingTier = targetTier;
    if (targetTier === 'ARCHIVED') {
      file.storageStatus = 'ARCHIVED';
      file.archivedAt = file.archivedAt || now;
    }
    file.updatedAt = now;
    saveVault(vault);
    return file;
  }

  const localKey = file.cloudinaryPublicId;
  const bytes = readLocalBlob(localKey);
  const uploaded = await uploadBufferToCloudinary(
    cloudCfg,
    bytes,
    file.name,
    file.mimeType,
    file.cloudinaryResourceType,
    file.extension
  );

  // Update metadata to point to Cloudinary cold storage and free fast hot storage blob
  file.storageProvider = 'CLOUDINARY';
  file.cloudinaryPublicId = uploaded.publicId;
  file.cloudinaryResourceType = uploaded.resourceType;
  file.cloudinaryFormat = uploaded.format;
  file.coolingTier = targetTier;
  file.cooledAt = now;
  if (targetTier === 'ARCHIVED') {
    file.storageStatus = 'ARCHIVED';
    file.archivedAt = now;
  }
  file.updatedAt = now;
  saveVault(vault);

  // Reclaim hot storage space only after Cloudinary upload & vault metadata are persisted
  deleteLocalBlob(localKey);
  return file;
}

/**
 * Re-hydrates a cold/archived Cloudinary file back into fast Hot Storage
 * and removes the redundant Cloudinary cold copy.
 */
export async function warmSingleFileToHotStorage(
  vault: VaultData,
  file: FileItem
): Promise<FileItem> {
  const now = new Date().toISOString();

  if (file.storageProvider !== 'CLOUDINARY') {
    file.coolingTier = 'HOT';
    file.storageStatus = 'ACTIVE';
    file.archivedAt = null;
    file.lastAccessedAt = now;
    file.updatedAt = now;
    saveVault(vault);
    return file;
  }

  const maxHotBytes = vault.config.hotCacheMaxMb * 1024 * 1024;
  if (file.size > maxHotBytes) {
    file.coolingTier = 'HOT';
    file.storageStatus = 'ACTIVE';
    file.archivedAt = null;
    file.lastAccessedAt = now;
    file.updatedAt = now;
    saveVault(vault);
    return file;
  }

  const cloudCfg = getCloudinaryConfig();
  if (!cloudCfg) {
    throw new Error('Cloudinary credentials are not configured');
  }

  const oldPublicId = file.cloudinaryPublicId;
  const oldResourceType = file.cloudinaryResourceType;
  const bytes = await downloadCloudinaryBuffer(
    cloudCfg,
    oldPublicId,
    oldResourceType,
    file.cloudinaryFormat
  );

  const newHotKey = `blob_${crypto.randomUUID().replace(/-/g, '')}.${file.extension || 'bin'}`;
  writeLocalBlob(newHotKey, bytes);

  file.storageProvider = 'POSTGRES_HOT';
  file.cloudinaryPublicId = newHotKey;
  file.coolingTier = 'HOT';
  file.storageStatus = 'ACTIVE';
  file.archivedAt = null;
  file.cooledAt = null;
  file.lastAccessedAt = now;
  file.updatedAt = now;
  saveVault(vault);

  await deleteCloudinaryAsset(cloudCfg, oldPublicId, oldResourceType).catch(() => {});
  return file;
}

export async function runCoolingPass(vault: VaultData): Promise<{
  processed: number;
  updated: number;
  offloadedToCloudinary: number;
  offloadErrors: string[];
  counts: Record<CoolingTier, number>;
}> {
  const counts: Record<CoolingTier, number> = {
    HOT: 0,
    WARM: 0,
    COLD: 0,
    ARCHIVED: 0,
  };
  let processed = 0;
  let updated = 0;
  let offloadedToCloudinary = 0;
  const offloadErrors: string[] = [];
  const cloudConfigured = Boolean(getCloudinaryConfig());

  for (const file of vault.files) {
    if (file.storageStatus !== 'ACTIVE' && file.storageStatus !== 'ARCHIVED') {
      continue;
    }
    processed++;
    const nextTier = computeLogicalTier(
      new Date(file.lastAccessedAt),
      file.accessCount,
      file.coolingTier,
      file.archivedAt ? new Date(file.archivedAt) : null,
      vault.config.coolingDays
    );
    counts[nextTier]++;
    if (nextTier !== file.coolingTier) {
      file.coolingTier = nextTier;
      file.updatedAt = new Date().toISOString();
      updated++;
    }

    if (
      cloudConfigured &&
      (nextTier === 'COLD' || nextTier === 'ARCHIVED') &&
      file.storageProvider !== 'CLOUDINARY'
    ) {
      try {
        await offloadSingleFileToCloudinary(vault, file, nextTier);
        offloadedToCloudinary++;
      } catch (err) {
        offloadErrors.push(
          `${file.name}: ${err instanceof Error ? err.message : 'Offload failed'}`
        );
      }
    }
  }

  if (updated > 0 || offloadedToCloudinary > 0) {
    saveVault(vault);
  }
  return { processed, updated, offloadedToCloudinary, offloadErrors, counts };
}

/**
 * Seeds a clean, realistic developer starter workspace on first-time setup
 * (only when the user opts in during initialization).
 */
export function seedStarterWorkspace(vault: VaultData): void {
  ensureSecureFolderRoot(vault);
  const nonSecureFolders = vault.folders.filter((f) => !f.isSecureRoot);
  if (nonSecureFolders.length > 0 || vault.files.length > 0) return;

  const now = new Date();
  const daysAgo = (d: number) => new Date(now.getTime() - d * 24 * 60 * 60 * 1000).toISOString();

  const docsFolderId = crypto.randomUUID();
  const srcFolderId = crypto.randomUUID();
  const dataFolderId = crypto.randomUUID();
  const designFolderId = crypto.randomUUID();

  vault.folders.push(
    {
      id: docsFolderId,
      name: 'docs',
      parentId: null,
      createdAt: daysAgo(12),
      updatedAt: daysAgo(1),
    },
    {
      id: srcFolderId,
      name: 'src',
      parentId: null,
      createdAt: daysAgo(10),
      updatedAt: daysAgo(1),
    },
    {
      id: dataFolderId,
      name: 'datasets',
      parentId: null,
      createdAt: daysAgo(14),
      updatedAt: daysAgo(5),
    },
    {
      id: designFolderId,
      name: 'assets',
      parentId: docsFolderId,
      createdAt: daysAgo(9),
      updatedAt: daysAgo(2),
    }
  );

  const samples: Array<{
    name: string;
    folderId: string | null;
    content: string;
    lastAccessedDaysAgo: number;
    accessCount: number;
    tier: CoolingTier;
    status?: StorageStatus;
    note?: { title: string; content: string };
  }> = [
    {
      name: 'ARCHITECTURE.md',
      folderId: docsFolderId,
      lastAccessedDaysAgo: 0,
      accessCount: 9,
      tier: 'HOT',
      content: `# Dafilemy Vault Architecture

Welcome to **Dafilemy**, your personal developer cloud workspace.

## Core Design Principles
- **Zero-Download Native Preview**: Every supported format renders inline using \`Content-Disposition: inline\` with HTTP \`Range\` streaming support.
- **Logical Cooling Tiers**: Files transition cleanly across \`HOT\`, \`WARM\`, \`COLD\`, and \`ARCHIVED\` based on access recency and frequency.
- **Security First**: Untrusted HTML renders in a zero-privilege \`sandbox=""\` iframe, SVG and Markdown are sanitized via DOMPurify, and master passwords are salted and hashed with \`scrypt\`.

## Supported Preview Formats
| Category | Extensions | Native Renderer |
| --- | --- | --- |
| Documents | \`.pdf\`, \`.md\`, \`.txt\` | PDF.js Canvas / Sanitized GFM |
| Source Code | \`.ts\`, \`.tsx\`, \`.py\`, \`.go\`, \`.rs\`, \`.sql\` | Prism Syntax Viewer + Line Numbers |
| Data | \`.json\`, \`.csv\`, \`.xml\` | Collapsible Tree / Paginated Table |
| Media & Vector | \`.png\`, \`.webp\`, \`.svg\`, \`.mp3\`, \`.mp4\` | Zoom Canvas / Sanitized Vector / HTML5 |
`,
      note: {
        title: 'Deployment Checklist',
        content:
          'Configure CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET in Secrets to enable authenticated direct Cloudinary storage.',
      },
    },
    {
      name: 'cooling-engine.ts',
      folderId: srcFolderId,
      lastAccessedDaysAgo: 1,
      accessCount: 6,
      tier: 'HOT',
      content: `export type CoolingTier = 'HOT' | 'WARM' | 'COLD' | 'ARCHIVED';

export interface FileAccessSnapshot {
  id: string;
  lastAccessedAt: Date;
  accessCount: number;
  currentTier: CoolingTier;
  archivedAt: Date | null;
}

/**
 * Computes the logical lifecycle tier for a vault object.
 * Manually archived assets are never automatically reassigned.
 */
export function evaluateCoolingTier(
  file: FileAccessSnapshot,
  coolingDays = 7
): CoolingTier {
  if (file.currentTier === 'ARCHIVED' || file.archivedAt !== null) {
    return 'ARCHIVED';
  }

  const inactiveMs = Date.now() - file.lastAccessedAt.getTime();
  const coldThresholdMs = coolingDays * 24 * 60 * 60 * 1000;
  const warmThresholdMs = coldThresholdMs / 2;

  if (inactiveMs >= coldThresholdMs) return 'COLD';
  if (inactiveMs >= warmThresholdMs && file.accessCount < 5) return 'WARM';
  return 'HOT';
}
`,
      note: {
        title: 'Access Promotion Rule',
        content:
          'Opening a WARM or COLD file in the native preview automatically increments accessCount and warms it back to HOT.',
      },
    },
    {
      name: 'vault-policy.json',
      folderId: null,
      lastAccessedDaysAgo: 4,
      accessCount: 3,
      tier: 'WARM',
      content: JSON.stringify(
        {
          vault: 'dafilemy',
          version: '2.0.0',
          storage: {
            deduplication: 'sha256-per-folder',
            deliveryDisposition: 'inline',
            rangeStreaming: true,
          },
          coolingPolicy: {
            defaultThresholdDays: 7,
            hotPromotionOnPreview: true,
            preserveManualArchive: true,
          },
          security: {
            passwordKdf: 'scrypt-n16384',
            htmlPreviewSandbox: 'zero-privilege-iframe',
            svgSanitizer: 'dompurify-svg-profile',
          },
        },
        null,
        2
      ),
    },
    {
      name: 'storage-audit-2026.csv',
      folderId: dataFolderId,
      lastAccessedDaysAgo: 10,
      accessCount: 2,
      tier: 'COLD',
      content: `file_id,directory,extension,size_kb,access_count,cooling_tier
df-101,/docs,md,4.2,18,HOT
df-102,/src,ts,2.8,14,HOT
df-103,/datasets,csv,112.5,3,WARM
df-104,/docs/assets,svg,6.1,7,HOT
df-105,/archives,sql,480.0,1,COLD
df-106,/archives,json,215.4,1,COLD
df-107,/src,tsx,19.6,22,HOT
df-108,/datasets,json,64.9,4,WARM
df-109,/docs,pdf,1840.0,9,HOT
df-110,/archives,log,920.3,1,ARCHIVED
`,
    },
    {
      name: 'topology-diagram.svg',
      folderId: designFolderId,
      lastAccessedDaysAgo: 2,
      accessCount: 5,
      tier: 'HOT',
      content: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 240" width="640" height="240">
  <rect width="640" height="240" rx="12" fill="#0B0F17" />
  <rect x="28" y="76" width="150" height="88" rx="8" fill="#171F2E" stroke="#3B82F6" stroke-width="1.5" />
  <text x="103" y="114" fill="#E6EDF3" font-family="monospace" font-size="13" text-anchor="middle" font-weight="600">React 19 Client</text>
  <text x="103" y="136" fill="#94A3B8" font-family="monospace" font-size="11" text-anchor="middle">Native Viewer</text>

  <line x1="178" y1="120" x2="245" y2="120" stroke="#475569" stroke-width="2" />
  <polygon points="245,115 255,120 245,125" fill="#3B82F6" />

  <rect x="255" y="76" width="150" height="88" rx="8" fill="#171F2E" stroke="#10B981" stroke-width="1.5" />
  <text x="330" y="114" fill="#E6EDF3" font-family="monospace" font-size="13" text-anchor="middle" font-weight="600">Vault API</text>
  <text x="330" y="136" fill="#94A3B8" font-family="monospace" font-size="11" text-anchor="middle">Range Stream Proxy</text>

  <line x1="405" y1="120" x2="472" y2="120" stroke="#475569" stroke-width="2" />
  <polygon points="472,115 482,120 472,125" fill="#10B981" />

  <rect x="482" y="76" width="130" height="88" rx="8" fill="#171F2E" stroke="#A855F7" stroke-width="1.5" />
  <text x="547" y="114" fill="#E6EDF3" font-family="monospace" font-size="13" text-anchor="middle" font-weight="600">Object Vault</text>
  <text x="547" y="136" fill="#94A3B8" font-family="monospace" font-size="11" text-anchor="middle">Cooling Engine</text>
</svg>`,
    },
    {
      name: 'release-preview.html',
      folderId: docsFolderId,
      lastAccessedDaysAgo: 15,
      accessCount: 1,
      tier: 'ARCHIVED',
      status: 'ARCHIVED',
      content: `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <style>
    body { font-family: system-ui, sans-serif; padding: 32px; background: #0f172a; color: #e2e8f0; }
    .card { max-width: 560px; margin: 0 auto; padding: 24px; border: 1px solid #334155; border-radius: 10px; background: #1e293b; }
    h1 { margin-top: 0; font-size: 20px; color: #60a5fa; }
    p { line-height: 1.6; color: #cbd5e1; font-size: 14px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Sandboxed HTML Preview</h1>
    <p>This document is rendered inside an isolated iframe with an empty <code>sandbox=""</code> attribute and strict Content Security Policy. Scripts, cookies, and network calls are completely blocked.</p>
  </div>
</body>
</html>`,
    },
  ];

  for (const sample of samples) {
    const buf = Buffer.from(sample.content, 'utf8');
    const ext = normalizeExtension(sample.name);
    const id = crypto.randomUUID();
    const blobKey = `blob_${id.replace(/-/g, '')}.${ext || 'bin'}`;
    writeLocalBlob(blobKey, buf);

    const fileRecord: FileItem = {
      id,
      name: sample.name,
      originalName: sample.name,
      mimeType: getCanonicalMimeType(ext, 'text/plain'),
      extension: ext,
      size: buf.byteLength,
      checksum: sha256Hex(buf),
      folderId: sample.folderId,
      storageProvider: 'POSTGRES_HOT',
      storageStatus: sample.status || 'ACTIVE',
      coolingTier: sample.tier,
      accessCount: sample.accessCount,
      cloudinaryPublicId: blobKey,
      cloudinaryResourceType: 'raw',
      cloudinaryFormat: ext || null,
      cooledAt: null,
      createdAt: daysAgo(sample.lastAccessedDaysAgo + 2),
      updatedAt: daysAgo(sample.lastAccessedDaysAgo),
      lastAccessedAt: daysAgo(sample.lastAccessedDaysAgo),
      archivedAt: sample.tier === 'ARCHIVED' ? daysAgo(sample.lastAccessedDaysAgo) : null,
    };
    vault.files.push(fileRecord);

    if (sample.note) {
      vault.notes.push({
        id: crypto.randomUUID(),
        fileId: id,
        notebookId: null,
        sourcePdfFileId: null,
        title: sample.note.title,
        content: sample.note.content,
        contentHtml: `<p>${sample.note.content}</p>`,
        checklistJson: null,
        excerpt: stripHtmlToExcerpt('', sample.note.content),
        noteType: 'TEXT',
        color: '#111722',
        isPinned: false,
        isFavorite: false,
        isArchived: false,
        isDeleted: false,
        deletedAt: null,
        version: 1,
        createdAt: daysAgo(1),
        updatedAt: daysAgo(1),
      });
    }
  }

  // Seed starter notebooks & Samsung Notes-style developer notes
  if (vault.notebooks.length === 0) {
    const engNbId = crypto.randomUUID();
    const archNbId = crypto.randomUUID();
    const tagArchId = crypto.randomUUID();
    const tagSecId = crypto.randomUUID();
    const welcomeNoteId = crypto.randomUUID();
    const checklistNoteId = crypto.randomUUID();
    const sketchNoteId = crypto.randomUUID();

    vault.notebooks.push(
      {
        id: engNbId,
        name: 'Engineering Notes',
        color: '#3B82F6',
        icon: 'code',
        parentId: null,
        createdAt: daysAgo(5),
        updatedAt: daysAgo(0),
      },
      {
        id: archNbId,
        name: 'Architecture & Sketches',
        color: '#10B981',
        icon: 'pen',
        parentId: null,
        createdAt: daysAgo(4),
        updatedAt: daysAgo(0),
      }
    );

    vault.noteTags.push(
      { id: tagArchId, name: 'architecture', color: '#3B82F6', createdAt: daysAgo(5) },
      { id: tagSecId, name: 'security', color: '#10B981', createdAt: daysAgo(4) }
    );

    const welcomeHtml = `<h2>System Design Scratchpad</h2><p>Use <strong>Dafilemy Notes</strong> for rich technical documents, checklists, handwriting sketches, and non-destructive PDF annotations.</p><ul><li>Rich formatting with tables, code blocks, checklists, and find-and-replace</li><li>Pressure-sensitive multi-page drawing canvas with ruled, grid, and dot paper</li><li>Direct file attachments linked to your existing Cloudinary &amp; PostgreSQL vault</li></ul><pre><code>// Autosave protects against stale updates via optimistic versioning\nPATCH /api/notes/:id { expectedVersion, contentHtml, pages }</code></pre>`;
    const welcomePlain =
      'System Design Scratchpad. Use Dafilemy Notes for rich technical documents, checklists, handwriting sketches, and non-destructive PDF annotations.';

    vault.notes.push(
      {
        id: welcomeNoteId,
        fileId: null,
        notebookId: engNbId,
        sourcePdfFileId: null,
        title: 'Dafilemy Notes Workspace Guide',
        content: welcomePlain,
        contentHtml: welcomeHtml,
        checklistJson: null,
        excerpt: stripHtmlToExcerpt(welcomeHtml, welcomePlain),
        noteType: 'DOCUMENT',
        color: '#141D2E',
        isPinned: true,
        isFavorite: true,
        isArchived: false,
        isDeleted: false,
        deletedAt: null,
        version: 1,
        createdAt: daysAgo(2),
        updatedAt: daysAgo(0),
      },
      {
        id: checklistNoteId,
        fileId: null,
        notebookId: engNbId,
        sourcePdfFileId: null,
        title: 'Security Hardening Checklist',
        content: 'Configure Secure Folder password, verify session timeout, test Cloudinary cooling pass',
        contentHtml: '<p>Security rollout tasks for the personal vault.</p>',
        checklistJson: JSON.stringify([
          { id: crypto.randomUUID(), text: 'Set up Secure Folder password', checked: false },
          { id: crypto.randomUUID(), text: 'Configure 15-minute inactivity timeout', checked: true },
          { id: crypto.randomUUID(), text: 'Verify Cloudinary signed delivery URLs', checked: true },
          { id: crypto.randomUUID(), text: 'Test PDF annotation persistence', checked: false },
        ]),
        excerpt: 'Set up Secure Folder password · Configure 15-minute inactivity timeout · Verify Cloudinary signed delivery URLs',
        noteType: 'CHECKLIST',
        color: '#132226',
        isPinned: false,
        isFavorite: true,
        isArchived: false,
        isDeleted: false,
        deletedAt: null,
        version: 1,
        createdAt: daysAgo(1),
        updatedAt: daysAgo(0),
      },
      {
        id: sketchNoteId,
        fileId: null,
        notebookId: archNbId,
        sourcePdfFileId: null,
        title: 'Storage Pipeline Sketchpad',
        content: 'Handwritten whiteboard canvas for diagramming Hot PostgreSQL -> Cold Cloudinary cooling flow.',
        contentHtml: '<p>Draw architecture diagrams on the multi-page canvas below.</p>',
        checklistJson: null,
        excerpt: 'Handwritten whiteboard canvas for diagramming Hot PostgreSQL -> Cold Cloudinary cooling flow.',
        noteType: 'MIXED',
        color: '#1B1726',
        isPinned: false,
        isFavorite: false,
        isArchived: false,
        isDeleted: false,
        deletedAt: null,
        version: 1,
        createdAt: daysAgo(1),
        updatedAt: daysAgo(0),
      }
    );

    vault.notePages.push({
      id: crypto.randomUUID(),
      noteId: sketchNoteId,
      pageNumber: 1,
      background: 'GRID',
      width: 1200,
      height: 1500,
      strokesJson: '[]',
      thumbnailDataUrl: null,
      createdAt: daysAgo(1),
      updatedAt: daysAgo(0),
    });

    vault.noteTagRelations.push(
      { noteId: welcomeNoteId, tagId: tagArchId },
      { noteId: checklistNoteId, tagId: tagSecId },
      { noteId: sketchNoteId, tagId: tagArchId }
    );
  }

  saveVault(vault);
}
