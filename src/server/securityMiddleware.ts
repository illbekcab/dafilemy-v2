import type { Request, Response } from 'express';
import { sha256Hex } from './crypto.ts';
import {
  loadVault,
  saveVault,
  type RefreshTokenRecord,
  type SecureFolderSessionRecord,
  type VaultData,
} from './store.ts';

export const ACCESS_COOKIE_NAME = 'dafilemy_access';
export const REFRESH_COOKIE_NAME = 'dafilemy_refresh';
export const SECURE_FOLDER_COOKIE_NAME = 'dafilemy_sf_session';

export interface AuthedRequest extends Request {
  authUser?: {
    id: string;
    tokenVersion: number;
    sessionId: string | null;
  };
  secureFolderSession?: SecureFolderSessionRecord;
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        result[key] = decodeURIComponent(val);
      } catch {
        result[key] = val;
      }
    }
  }
  return result;
}

export function setAuthCookies(
  res: Response,
  accessToken: string,
  refreshToken: string,
  browserSessionOnly: boolean
): void {
  const baseAttrs = 'HttpOnly; Secure; SameSite=None; Partitioned; Path=/';
  const accessCookie = browserSessionOnly
    ? `${ACCESS_COOKIE_NAME}=${encodeURIComponent(accessToken)}; ${baseAttrs}`
    : `${ACCESS_COOKIE_NAME}=${encodeURIComponent(accessToken)}; ${baseAttrs}; Max-Age=900`;
  const refreshCookie = browserSessionOnly
    ? `${REFRESH_COOKIE_NAME}=${encodeURIComponent(refreshToken)}; ${baseAttrs}`
    : `${REFRESH_COOKIE_NAME}=${encodeURIComponent(refreshToken)}; ${baseAttrs}; Max-Age=${7 * 24 * 60 * 60}`;

  const existing = res.getHeader('Set-Cookie');
  const next = Array.isArray(existing)
    ? [...existing.map(String), accessCookie, refreshCookie]
    : existing
    ? [String(existing), accessCookie, refreshCookie]
    : [accessCookie, refreshCookie];
  res.setHeader('Set-Cookie', next);
}

export function clearAuthCookies(res: Response): void {
  const expiredAttrs = 'HttpOnly; Secure; SameSite=None; Partitioned; Path=/; Max-Age=0';
  const cookies = [
    `${ACCESS_COOKIE_NAME}=; ${expiredAttrs}`,
    `${REFRESH_COOKIE_NAME}=; ${expiredAttrs}`,
    `${SECURE_FOLDER_COOKIE_NAME}=; ${expiredAttrs}`,
  ];
  const existing = res.getHeader('Set-Cookie');
  const next = Array.isArray(existing)
    ? [...existing.map(String), ...cookies]
    : existing
    ? [String(existing), ...cookies]
    : cookies;
  res.setHeader('Set-Cookie', next);
}

export function setSecureFolderCookie(
  res: Response,
  token: string,
  timeoutMinutes: number
): void {
  const maxAge = Math.max(60, timeoutMinutes * 60);
  const cookie = `${SECURE_FOLDER_COOKIE_NAME}=${encodeURIComponent(
    token
  )}; HttpOnly; Secure; SameSite=None; Partitioned; Path=/; Max-Age=${maxAge}`;
  const existing = res.getHeader('Set-Cookie');
  const next = Array.isArray(existing)
    ? [...existing.map(String), cookie]
    : existing
    ? [String(existing), cookie]
    : [cookie];
  res.setHeader('Set-Cookie', next);
}

export function clearSecureFolderCookie(res: Response): void {
  const cookie = `${SECURE_FOLDER_COOKIE_NAME}=; HttpOnly; Secure; SameSite=None; Partitioned; Path=/; Max-Age=0`;
  const existing = res.getHeader('Set-Cookie');
  const next = Array.isArray(existing)
    ? [...existing.map(String), cookie]
    : existing
    ? [String(existing), cookie]
    : [cookie];
  res.setHeader('Set-Cookie', next);
}

/**
 * Verifies CSRF protection when cookie auth is used on mutating routes without an Authorization header.
 */
export function isCsrfSafeForMutation(req: Request): boolean {
  if (req.headers.authorization?.startsWith('Bearer ')) return true;
  if (req.headers['x-requested-with']) return true;
  const origin = req.headers.origin;
  const host = (req.headers['x-forwarded-host'] || req.headers.host || '').toString().split(',')[0].trim();
  if (!origin || !host) return false;
  try {
    const parsed = new URL(origin);
    return parsed.host === host;
  } catch {
    return false;
  }
}

export function findActiveMainSession(
  vault: VaultData,
  sessionId: string | null | undefined
): RefreshTokenRecord | null {
  if (!sessionId) return null;
  const record = vault.refreshTokens.find((t) => t.sessionId === sessionId && !t.revokedAt);
  return record || null;
}

export function revokeSessionAndSecureSessions(
  vault: VaultData,
  sessionId: string | null | undefined,
  revokeAllUserSessions = false
): void {
  const now = new Date().toISOString();
  let changed = false;

  for (const rt of vault.refreshTokens) {
    if (!rt.revokedAt && (revokeAllUserSessions || (sessionId && rt.sessionId === sessionId))) {
      rt.revokedAt = now;
      changed = true;
    }
  }

  for (const sf of vault.secureFolderSessions) {
    if (!sf.revokedAt && (revokeAllUserSessions || (sessionId && sf.parentSessionId === sessionId))) {
      sf.revokedAt = now;
      changed = true;
    }
  }

  if (changed) saveVault(vault);
}

/**
 * Backend-enforced inactivity check for a main session.
 * Returns { valid: true, session, remainingSeconds } or { valid: false, reason }.
 */
export function evaluateMainSessionInactivity(
  vault: VaultData,
  sessionId: string | null | undefined
): {
  valid: boolean;
  expiredByInactivity?: boolean;
  session: RefreshTokenRecord | null;
  remainingSeconds: number | null;
  expiresAt: string | null;
} {
  if (!sessionId) {
    // Legacy token without sid — still valid until token TTL expires
    return { valid: true, session: null, remainingSeconds: null, expiresAt: null };
  }

  const session = findActiveMainSession(vault, sessionId);
  if (!session) {
    return { valid: false, expiredByInactivity: false, session: null, remainingSeconds: 0, expiresAt: null };
  }

  const nowMs = Date.now();
  if (new Date(session.expiresAt).getTime() <= nowMs) {
    revokeSessionAndSecureSessions(vault, sessionId);
    return { valid: false, expiredByInactivity: false, session: null, remainingSeconds: 0, expiresAt: null };
  }

  if (!vault.securityConfig.autoLogoutEnabled) {
    return { valid: true, session, remainingSeconds: null, expiresAt: null };
  }

  const timeoutMs = vault.securityConfig.inactivityTimeoutMinutes * 60 * 1000;
  const lastActivityMs = new Date(session.lastActivityAt).getTime();
  const inactivityDeadlineMs = lastActivityMs + timeoutMs;

  if (nowMs >= inactivityDeadlineMs) {
    // Backend-enforced automatic logout & revocation
    revokeSessionAndSecureSessions(vault, sessionId);
    return { valid: false, expiredByInactivity: true, session: null, remainingSeconds: 0, expiresAt: null };
  }

  const remainingSeconds = Math.max(0, Math.floor((inactivityDeadlineMs - nowMs) / 1000));
  return {
    valid: true,
    session,
    remainingSeconds,
    expiresAt: new Date(inactivityDeadlineMs).toISOString(),
  };
}

export function extractSecureFolderToken(req: Request): string | null {
  const headerToken = req.headers['x-secure-folder-token'];
  if (typeof headerToken === 'string' && headerToken.trim().length > 0) {
    return headerToken.trim();
  }
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[SECURE_FOLDER_COOKIE_NAME]) {
    return cookies[SECURE_FOLDER_COOKIE_NAME];
  }
  return null;
}

/**
 * Verifies that the caller holds a valid, non-expired, non-revoked Secure Folder session
 * bound to their active main session.
 */
export function verifySecureFolderSession(
  req: AuthedRequest,
  vaultInput?: VaultData,
  touchActivity = false
): SecureFolderSessionRecord | null {
  if (!req.authUser) return null;
  const vault = vaultInput || loadVault();
  const rawToken = extractSecureFolderToken(req);
  if (!rawToken) return null;

  const tokenHash = sha256Hex(rawToken);
  const sfSession = vault.secureFolderSessions.find(
    (s) => s.tokenHash === tokenHash && s.userId === req.authUser!.id && !s.revokedAt
  );
  if (!sfSession) return null;

  // Must remain bound to active main session
  if (req.authUser.sessionId && sfSession.parentSessionId !== req.authUser.sessionId) {
    return null;
  }

  const nowMs = Date.now();
  const timeoutMinutes =
    vault.secureFolderConfig?.timeoutMinutes || vault.securityConfig.secureFolderTimeoutMinutes || 5;
  const timeoutMs = timeoutMinutes * 60 * 1000;
  const lastActMs = new Date(sfSession.lastActivityAt).getTime();
  const expiresMs = Math.min(new Date(sfSession.expiresAt).getTime(), lastActMs + timeoutMs);

  if (nowMs >= expiresMs) {
    sfSession.revokedAt = new Date(nowMs).toISOString();
    saveVault(vault);
    return null;
  }

  if (touchActivity) {
    sfSession.lastActivityAt = new Date(nowMs).toISOString();
    sfSession.expiresAt = new Date(nowMs + timeoutMs).toISOString();
    saveVault(vault);
  }

  req.secureFolderSession = sfSession;
  return sfSession;
}

/**
 * Verifies a Secure Folder session directly by ID (used for stream tokens scoped to Secure Folder files).
 */
export function verifySecureFolderSessionById(
  vault: VaultData,
  sfSessionId: string,
  userId: string,
  parentSessionId: string | null
): boolean {
  const sfSession = vault.secureFolderSessions.find(
    (s) => s.id === sfSessionId && s.userId === userId && !s.revokedAt
  );
  if (!sfSession) return false;
  if (parentSessionId && sfSession.parentSessionId !== parentSessionId) return false;

  const nowMs = Date.now();
  const timeoutMinutes =
    vault.secureFolderConfig?.timeoutMinutes || vault.securityConfig.secureFolderTimeoutMinutes || 5;
  const expiresMs = Math.min(
    new Date(sfSession.expiresAt).getTime(),
    new Date(sfSession.lastActivityAt).getTime() + timeoutMinutes * 60 * 1000
  );
  if (nowMs >= expiresMs) {
    sfSession.revokedAt = new Date(nowMs).toISOString();
    saveVault(vault);
    return false;
  }
  return true;
}
