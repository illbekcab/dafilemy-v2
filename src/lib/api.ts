import type { FileItem } from '../shared/types';

const API_BASE = ((import.meta.env?.VITE_API_BASE_URL as string | undefined) || '')
  .trim()
  .replace(/\/+$/, '');

export function resolveApiUrl(path: string): string {
  if (!path) return API_BASE || '/';
  if (/^https?:\/\//i.test(path)) return path;
  if (!API_BASE) return path;
  return `${API_BASE}${path.startsWith('/') ? path : `/${path}`}`;
}

export class ApiError extends Error {
  status: number;
  data?: unknown;
  code?: string;
  constructor(message: string, status: number, data?: unknown) {
    super(message);
    this.status = status;
    this.data = data;
    if (data && typeof data === 'object' && 'code' in data && typeof (data as { code?: unknown }).code === 'string') {
      this.code = (data as { code: string }).code;
    }
  }
}

// Tokens live strictly in JS memory (never localStorage or sessionStorage)
let inMemoryAccessToken: string | null = null;
let inMemoryRefreshToken: string | null = null;
let inMemorySecureFolderToken: string | null = null;

type SessionCallbacks = {
  onSessionExpired?: (message: string) => void;
  onSecureFolderLocked?: () => void;
};

let sessionCallbacks: SessionCallbacks = {};

export function registerSessionCallbacks(cbs: SessionCallbacks) {
  sessionCallbacks = cbs;
}

export function setSessionTokens(accessToken: string | null, refreshToken: string | null) {
  inMemoryAccessToken = accessToken;
  inMemoryRefreshToken = refreshToken;
}

export function getAccessToken(): string | null {
  return inMemoryAccessToken;
}

export function getRefreshToken(): string | null {
  return inMemoryRefreshToken;
}

export function setSecureFolderToken(token: string | null) {
  inMemorySecureFolderToken = token;
}

export function getSecureFolderToken(): string | null {
  return inMemorySecureFolderToken;
}

export function clearSecureFolderToken() {
  inMemorySecureFolderToken = null;
}

export function clearSessionTokens() {
  inMemoryAccessToken = null;
  inMemoryRefreshToken = null;
  inMemorySecureFolderToken = null;
}

// Multi-tab non-secret synchronization channel (never carries tokens or secrets)
let syncChannel: BroadcastChannel | null = null;
export type SyncEvent =
  | { type: 'logout'; reason?: string }
  | { type: 'activity'; timestamp: number }
  | { type: 'sf_lock' }
  | { type: 'sf_unlock' };

export function broadcastSessionEvent(event: SyncEvent) {
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      if (!syncChannel) syncChannel = new BroadcastChannel('dafilemy-session');
      syncChannel.postMessage(event);
    }
  } catch {
    // Ignore environments where BroadcastChannel is unavailable
  }
}

export function subscribeSessionEvents(handler: (event: SyncEvent) => void): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  const ch = new BroadcastChannel('dafilemy-session');
  ch.onmessage = (e) => {
    if (e.data && typeof e.data === 'object' && 'type' in e.data) {
      handler(e.data as SyncEvent);
    }
  };
  return () => ch.close();
}

let isRefreshing = false;
let refreshPromise: Promise<boolean> | null = null;

async function attemptTokenRefresh(): Promise<boolean> {
  if (isRefreshing && refreshPromise) return refreshPromise;
  isRefreshing = true;

  refreshPromise = fetch(resolveApiUrl('/api/auth/refresh'), {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'Dafilemy-SPA',
    },
    body: JSON.stringify(inMemoryRefreshToken ? { refreshToken: inMemoryRefreshToken } : {}),
  })
    .then(async (res) => {
      if (!res.ok) {
        let code: string | undefined;
        let msg = 'Your session has expired. Please log in again.';
        try {
          const data = (await res.json()) as { error?: string; code?: string };
          code = data.code;
          if (data.error) msg = data.error;
        } catch {
          // Ignore non-JSON error body
        }
        clearSessionTokens();
        if (code === 'SESSION_INACTIVE_TIMEOUT') {
          sessionCallbacks.onSessionExpired?.(msg);
        }
        return false;
      }
      const data = (await res.json()) as { accessToken?: string; refreshToken?: string };
      if (data.accessToken && data.refreshToken) {
        setSessionTokens(data.accessToken, data.refreshToken);
        return true;
      }
      return false;
    })
    .catch(() => false)
    .finally(() => {
      isRefreshing = false;
      refreshPromise = null;
    });

  return refreshPromise;
}

export async function apiRequest<T>(
  path: string,
  options: RequestInit = {},
  retry = true
): Promise<T> {
  const headers = new Headers(options.headers || {});
  headers.set('X-Requested-With', 'Dafilemy-SPA');
  if (options.body && typeof options.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (inMemoryAccessToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${inMemoryAccessToken}`);
  }
  if (inMemorySecureFolderToken && !headers.has('X-Secure-Folder-Token')) {
    headers.set('X-Secure-Folder-Token', inMemorySecureFolderToken);
  }

  const response = await fetch(resolveApiUrl(path), {
    ...options,
    credentials: 'include',
    headers,
  });

  if (response.status === 401 && retry && !path.includes('/api/auth/')) {
    // Check if already expired due to inactivity before trying refresh
    let clonedCode: string | undefined;
    let clonedMsg = 'Session expired due to inactivity. Please log in again.';
    try {
      const cloneData = (await response.clone().json()) as { code?: string; error?: string };
      clonedCode = cloneData.code;
      if (cloneData.error) clonedMsg = cloneData.error;
    } catch {
      // Ignore parse errors
    }

    if (clonedCode === 'SESSION_INACTIVE_TIMEOUT') {
      clearSessionTokens();
      sessionCallbacks.onSessionExpired?.(clonedMsg);
      throw new ApiError(clonedMsg, 401, { code: clonedCode, error: clonedMsg });
    }

    const refreshed = await attemptTokenRefresh();
    if (refreshed) {
      return apiRequest<T>(path, options, false);
    }
  }

  if (!response.ok) {
    let errorMessage = `Request failed (${response.status})`;
    let errorData: { error?: string; code?: string } | null = null;
    try {
      errorData = (await response.json()) as { error?: string; code?: string };
      if (errorData?.error) errorMessage = errorData.error;
    } catch {
      // Ignore non-JSON error body
    }

    if (response.status === 401 && errorData?.code === 'SESSION_INACTIVE_TIMEOUT') {
      clearSessionTokens();
      sessionCallbacks.onSessionExpired?.(errorMessage);
    } else if (response.status === 403 && errorData?.code === 'SECURE_FOLDER_LOCKED') {
      clearSecureFolderToken();
      sessionCallbacks.onSecureFolderLocked?.();
    }

    throw new ApiError(errorMessage, response.status, errorData);
  }

  return response.json() as Promise<T>;
}

export async function fetchAuthorizedText(path: string, signal?: AbortSignal): Promise<string> {
  const headers = new Headers({ 'X-Requested-With': 'Dafilemy-SPA' });
  if (inMemoryAccessToken) {
    headers.set('Authorization', `Bearer ${inMemoryAccessToken}`);
  }
  if (inMemorySecureFolderToken) {
    headers.set('X-Secure-Folder-Token', inMemorySecureFolderToken);
  }

  const resolvedPath = resolveApiUrl(path);
  const res = await fetch(resolvedPath, { headers, credentials: 'include', signal });
  if (res.status === 401) {
    const refreshed = await attemptTokenRefresh();
    if (refreshed && inMemoryAccessToken) {
      const retryHeaders = new Headers({
        Authorization: `Bearer ${inMemoryAccessToken}`,
        'X-Requested-With': 'Dafilemy-SPA',
      });
      if (inMemorySecureFolderToken) {
        retryHeaders.set('X-Secure-Folder-Token', inMemorySecureFolderToken);
      }
      const retryRes = await fetch(resolvedPath, { headers: retryHeaders, credentials: 'include', signal });
      if (!retryRes.ok) throw new ApiError(`Preview failed (${retryRes.status})`, retryRes.status);
      return retryRes.text();
    }
  }
  if (!res.ok) {
    throw new ApiError(`Preview request failed (${res.status})`, res.status);
  }
  return res.text();
}

export async function requestFileStreamUrls(
  fileId: string
): Promise<{ token: string; previewUrl: string; downloadUrl: string }> {
  const res = await apiRequest<{ token: string; previewUrl: string; downloadUrl: string }>(
    `/api/files/${fileId}/stream-token`,
    { method: 'POST' }
  );
  return {
    token: res.token,
    previewUrl: resolveApiUrl(res.previewUrl),
    downloadUrl: resolveApiUrl(res.downloadUrl),
  };
}

export async function computeFileSha256(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Reuses the exact existing Dafilemy signed upload pipeline (Cloudinary authenticated upload
 * or PostgreSQL/local hot cache PUT with SHA-256 verification) for Notes attachments and exports.
 */
export async function uploadFileThroughVaultPipeline(
  file: File,
  targetFolderId: string | null = null,
  options?: { allowDuplicate?: boolean; onProgress?: (pct: number) => void }
): Promise<FileItem> {
  options?.onProgress?.(5);
  const checksum = await computeFileSha256(file);
  options?.onProgress?.(15);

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
      allowDuplicate: options?.allowDuplicate ?? true,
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
          options?.onProgress?.(Math.round((event.loaded / event.total) * 75) + 15);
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

    options?.onProgress?.(95);
    const completeRes = await apiRequest<{ file: FileItem }>('/api/files/upload/complete', {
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
    options?.onProgress?.(100);
    return completeRes.file;
  }

  const localRes = await new Promise<{ file: FileItem }>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', resolveApiUrl(sigRes.uploadUrl));
    xhr.withCredentials = true;
    xhr.setRequestHeader('X-Requested-With', 'Dafilemy-SPA');
    const token = getAccessToken();
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    const sfTok = getSecureFolderToken();
    if (sfTok) xhr.setRequestHeader('X-Secure-Folder-Token', sfTok);
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        options?.onProgress?.(Math.round((event.loaded / event.total) * 80) + 15);
      }
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as { file: FileItem });
        } catch {
          reject(new Error('Invalid server response after upload'));
        }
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

  options?.onProgress?.(100);
  return localRes.file;
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}
