export class ApiError extends Error {
  status: number;
  data?: unknown;
  constructor(message: string, status: number, data?: unknown) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

// Tokens live strictly in JS memory (never localStorage or sessionStorage)
let inMemoryAccessToken: string | null = null;
let inMemoryRefreshToken: string | null = null;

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

export function clearSessionTokens() {
  inMemoryAccessToken = null;
  inMemoryRefreshToken = null;
}

let isRefreshing = false;
let refreshPromise: Promise<boolean> | null = null;

async function attemptTokenRefresh(): Promise<boolean> {
  if (!inMemoryRefreshToken) return false;
  if (isRefreshing && refreshPromise) return refreshPromise;
  isRefreshing = true;

  refreshPromise = fetch('/api/auth/refresh', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refreshToken: inMemoryRefreshToken }),
  })
    .then(async (res) => {
      if (!res.ok) {
        clearSessionTokens();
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
  if (options.body && typeof options.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (inMemoryAccessToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${inMemoryAccessToken}`);
  }

  const response = await fetch(path, {
    ...options,
    headers,
  });

  if (response.status === 401 && retry && !path.includes('/api/auth/')) {
    const refreshed = await attemptTokenRefresh();
    if (refreshed) {
      return apiRequest<T>(path, options, false);
    }
  }

  if (!response.ok) {
    let errorMessage = `Request failed (${response.status})`;
    let errorData: { error?: string } | null = null;
    try {
      errorData = (await response.json()) as { error?: string };
      if (errorData?.error) errorMessage = errorData.error;
    } catch {
      // Ignore non-JSON error body
    }
    throw new ApiError(errorMessage, response.status, errorData);
  }

  return response.json() as Promise<T>;
}

export async function fetchAuthorizedText(path: string, signal?: AbortSignal): Promise<string> {
  const headers = new Headers();
  if (inMemoryAccessToken) {
    headers.set('Authorization', `Bearer ${inMemoryAccessToken}`);
  }

  const res = await fetch(path, { headers, signal });
  if (res.status === 401) {
    const refreshed = await attemptTokenRefresh();
    if (refreshed && inMemoryAccessToken) {
      const retryHeaders = new Headers({ Authorization: `Bearer ${inMemoryAccessToken}` });
      const retryRes = await fetch(path, { headers: retryHeaders, signal });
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
  return apiRequest<{ token: string; previewUrl: string; downloadUrl: string }>(
    `/api/files/${fileId}/stream-token`,
    { method: 'POST' }
  );
}

export async function computeFileSha256(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}
