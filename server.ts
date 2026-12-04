import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { createServer as createViteServer } from 'vite';
import {
  determineCloudinaryResourceType,
  getCanonicalMimeType,
  normalizeExtension,
} from './src/shared/fileTypes.ts';
import type { CoolingTier, FileItem } from './src/shared/types.ts';
import {
  deleteCloudinaryAsset,
  fetchCloudinaryUsage,
  generateCloudinaryUploadSignature,
  generateSignedDeliveryUrl,
  getCloudinaryConfig,
  verifyCloudinaryUploadResponse,
} from './src/server/cloudinary.ts';
import { hashPassword, sha256Hex, signJwt, verifyJwt, verifyPassword } from './src/server/crypto.ts';
import { hasPostgresDatabase } from './src/server/prismaClient.ts';
import {
  deleteLocalBlob,
  ensureSecureFolderRoot,
  getSecureTreeFolderIds,
  isFolderInSecureTree,
  loadVault,
  offloadSingleFileToCloudinary,
  resolveSafeBlobPath,
  runCoolingPass,
  saveVault,
  SECURE_FOLDER_NAME,
  seedStarterWorkspace,
  stripHtmlToExcerpt,
  warmSingleFileToHotStorage,
  writeLocalBlob,
} from './src/server/store.ts';
import {
  ACCESS_COOKIE_NAME,
  clearAuthCookies,
  evaluateMainSessionInactivity,
  isCsrfSafeForMutation,
  parseCookies,
  REFRESH_COOKIE_NAME,
  revokeSessionAndSecureSessions,
  setAuthCookies,
  verifySecureFolderSession,
  verifySecureFolderSessionById,
  type AuthedRequest,
} from './src/server/securityMiddleware.ts';
import { registerNotesRoutes } from './src/server/notesRoutes.ts';
import { registerSecurityAndSecureFolderRoutes } from './src/server/secureFolderRoutes.ts';

function resolveServerPort(): number {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--port' && args[i + 1]) {
      const parsed = Number(args[i + 1]);
      if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) return parsed;
    } else if (arg.startsWith('--port=')) {
      const parsed = Number(arg.slice('--port='.length));
      if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) return parsed;
    }
  }
  if (process.env.NODE_ENV === 'production') {
    const envPort = Number(process.env.PORT);
    if (Number.isInteger(envPort) && envPort > 0 && envPort < 65536) return envPort;
  }
  return 3000;
}

const PORT = resolveServerPort();
const ACCESS_TOKEN_TTL = 15 * 60; // 15 minutes
const REFRESH_TOKEN_TTL = 7 * 24 * 60 * 60; // 7 days
const STREAM_TOKEN_TTL = 10 * 60; // 10 minutes

// Server-side ephemeral signing secrets fallback when env vars are not explicitly configured
const JWT_SECRET = process.env.JWT_SECRET?.trim() || crypto.randomBytes(32).toString('hex');
const JWT_REFRESH_SECRET =
  process.env.JWT_REFRESH_SECRET?.trim() || crypto.randomBytes(32).toString('hex');

// Simple per-IP sliding window rate limiter for auth endpoints
const rateLimitMap = new Map<string, { count: number; resetAt: number }>();

function rateLimit(maxRequests = 15, windowMs = 60_000) {
  return (req: Request, res: Response, next: NextFunction) => {
    const ip = req.ip || req.socket.remoteAddress || '127.0.0.1';
    const key = `${ip}:${req.path}`;
    const now = Date.now();
    const record = rateLimitMap.get(key);
    if (!record || record.resetAt < now) {
      rateLimitMap.set(key, { count: 1, resetAt: now + windowMs });
    } else {
      record.count++;
      if (record.count > maxRequests) {
        return res
          .status(429)
          .json({ error: 'Too many requests. Please wait a minute before retrying.' });
      }
    }
    return next();
  };
}

function getEnvMasterPassword(): string | null {
  const val = process.env.MASTER_PASSWORD?.trim();
  return val && val.length > 0 ? val : null;
}

function ensureEnvMasterUser(): void {
  const envPw = getEnvMasterPassword();
  if (!envPw) return;
  const vault = loadVault();
  if (!vault.user) {
    const now = new Date().toISOString();
    vault.user = {
      id: crypto.randomUUID(),
      passwordHash: hashPassword(envPw),
      tokenVersion: 1,
      createdAt: now,
      updatedAt: now,
    };
    saveVault(vault);
  }
}

function verifyCurrentPassword(password: string): boolean {
  const envPw = getEnvMasterPassword();
  if (envPw) {
    const a = Buffer.from(password, 'utf8');
    const b = Buffer.from(envPw, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  const vault = loadVault();
  if (!vault.user) return false;
  return verifyPassword(password, vault.user.passwordHash);
}

function issueSessionTokens(userId: string, tokenVersion: number, existingSessionId?: string) {
  const vault = loadVault();
  const sessionId = existingSessionId || crypto.randomUUID();
  const accessToken = signJwt(
    { sub: userId, tv: tokenVersion, type: 'access', sid: sessionId },
    JWT_SECRET,
    ACCESS_TOKEN_TTL
  );
  const refreshToken = signJwt(
    { sub: userId, tv: tokenVersion, type: 'refresh', sid: sessionId, jti: crypto.randomUUID() },
    JWT_REFRESH_SECRET,
    REFRESH_TOKEN_TTL
  );

  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const timeoutMs = vault.securityConfig.inactivityTimeoutMinutes * 60 * 1000;
  vault.refreshTokens.push({
    id: crypto.randomUUID(),
    userId,
    sessionId,
    tokenHash: sha256Hex(refreshToken),
    expiresAt: new Date(now + REFRESH_TOKEN_TTL * 1000).toISOString(),
    lastActivityAt: nowIso,
    inactivityExpiresAt: vault.securityConfig.autoLogoutEnabled
      ? new Date(now + timeoutMs).toISOString()
      : null,
    browserSessionOnly: vault.securityConfig.logoutOnBrowserClose,
    revokedAt: null,
    createdAt: nowIso,
  });
  saveVault(vault);

  return { accessToken, refreshToken, sessionId };
}

function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) {
    return header.slice(7).trim();
  }
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[ACCESS_COOKIE_NAME]) {
    return cookies[ACCESS_COOKIE_NAME];
  }
  return null;
}

function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !isCsrfSafeForMutation(req)) {
    return res.status(403).json({ error: 'Cross-origin request blocked' });
  }
  const token = extractBearerToken(req);
  if (!token) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  const payload = verifyJwt(token, JWT_SECRET);
  if (!payload || payload.type !== 'access') {
    return res.status(401).json({ error: 'Invalid or expired access token' });
  }
  const vault = loadVault();
  if (!vault.user || vault.user.id !== payload.sub || vault.user.tokenVersion !== payload.tv) {
    return res.status(401).json({ error: 'Session has been revoked' });
  }

  const sessionId = typeof payload.sid === 'string' ? payload.sid : null;
  const inactivityCheck = evaluateMainSessionInactivity(vault, sessionId);
  if (!inactivityCheck.valid) {
    clearAuthCookies(res);
    return res.status(401).json({
      error: inactivityCheck.expiredByInactivity
        ? 'Your session expired due to inactivity. Please log in again.'
        : 'Session has been revoked or expired',
      code: inactivityCheck.expiredByInactivity ? 'SESSION_INACTIVE_TIMEOUT' : 'SESSION_REVOKED',
    });
  }

  req.authUser = { id: vault.user.id, tokenVersion: vault.user.tokenVersion, sessionId };
  return next();
}

function requireAuthOrStreamToken(req: AuthedRequest, res: Response, next: NextFunction) {
  const fileId = req.params.id;
  const bearer = extractBearerToken(req);
  const queryToken = typeof req.query.token === 'string' ? req.query.token : null;
  const token = bearer || queryToken;

  if (!token) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  const payload = verifyJwt(token, JWT_SECRET);
  if (!payload) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
  if (payload.type === 'stream' && payload.fid !== fileId) {
    return res.status(403).json({ error: 'Stream token does not match requested file' });
  }
  if (payload.type !== 'access' && payload.type !== 'stream') {
    return res.status(401).json({ error: 'Invalid token type' });
  }

  const vault = loadVault();
  if (!vault.user || vault.user.id !== payload.sub || vault.user.tokenVersion !== payload.tv) {
    return res.status(401).json({ error: 'Session has been revoked' });
  }

  const sessionId = typeof payload.sid === 'string' ? payload.sid : null;
  const inactivityCheck = evaluateMainSessionInactivity(vault, sessionId);
  if (!inactivityCheck.valid) {
    clearAuthCookies(res);
    return res.status(401).json({
      error: 'Session expired due to inactivity',
      code: 'SESSION_INACTIVE_TIMEOUT',
    });
  }

  // Enforce Secure Folder authorization even for stream tokens!
  const file = vault.files.find((f) => f.id === fileId);
  if (file && isFolderInSecureTree(vault, file.folderId)) {
    const sfSid = typeof payload.sfSid === 'string' ? payload.sfSid : null;
    const okByStreamClaim = sfSid
      ? verifySecureFolderSessionById(vault, sfSid, vault.user.id, sessionId)
      : false;
    req.authUser = { id: vault.user.id, tokenVersion: vault.user.tokenVersion, sessionId };
    const okByHeaderOrCookie = Boolean(verifySecureFolderSession(req, vault, false));
    if (!okByStreamClaim && !okByHeaderOrCookie) {
      return res.status(403).json({
        error: 'Secure Folder is locked. Unlock Secure Folder to access this file.',
        code: 'SECURE_FOLDER_LOCKED',
      });
    }
    return next();
  }

  req.authUser = { id: vault.user.id, tokenVersion: vault.user.tokenVersion, sessionId };
  return next();
}

function safeContentDispositionFilename(name: string): string {
  const clean = name.replace(/[\r\n"\\]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()]/g, (c) => `%${c.charCodeAt(0).toString(16)}`);
  return `filename="${clean}"; filename*=UTF-8''${encoded}`;
}

async function createApp() {
  ensureEnvMasterUser();
  const app = express();
  app.set('trust proxy', 1);

  // Security headers on API responses
  app.use('/api', (_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // Raw binary upload route MUST be mounted before express.json()
  app.put(
    '/api/files/upload/local/:fileId',
    requireAuth,
    express.raw({ type: '*/*', limit: '105mb' }),
    (req: AuthedRequest, res: Response) => {
      const { fileId } = req.params;
      const vault = loadVault();
      const file = vault.files.find((f) => f.id === fileId);
      if (!file || file.storageStatus !== 'PENDING') {
        return res.status(404).json({ error: 'Pending upload record not found' });
      }
      if (isFolderInSecureTree(vault, file.folderId) && !verifySecureFolderSession(req, vault, true)) {
        return res.status(403).json({
          error: 'Secure Folder must be unlocked to upload files into it',
          code: 'SECURE_FOLDER_LOCKED',
        });
      }

      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const maxBytes = vault.config.maxFileMb * 1024 * 1024;
      if (body.byteLength > maxBytes) {
        file.storageStatus = 'FAILED';
        saveVault(vault);
        return res
          .status(413)
          .json({ error: `Uploaded payload exceeds ${vault.config.maxFileMb} MB limit.` });
      }

      const actualChecksum = sha256Hex(body);
      if (file.checksum && actualChecksum !== file.checksum) {
        file.storageStatus = 'FAILED';
        const job = vault.uploadJobs.find((j) => j.fileId === file.id);
        if (job) {
          job.status = 'FAILED';
          job.errorMessage = 'SHA-256 integrity checksum mismatch';
          job.updatedAt = new Date().toISOString();
        }
        saveVault(vault);
        return res.status(400).json({ error: 'File integrity checksum mismatch' });
      }

      writeLocalBlob(file.cloudinaryPublicId, body);
      const now = new Date().toISOString();
      file.storageStatus = 'ACTIVE';
      file.size = body.byteLength;
      file.lastAccessedAt = now;
      file.updatedAt = now;

      const job = vault.uploadJobs.find((j) => j.fileId === file.id);
      if (job) {
        job.status = 'COMPLETED';
        job.updatedAt = now;
      }

      saveVault(vault);
      return res.json({
        file: {
          ...file,
          _count: { notes: vault.notes.filter((n) => n.fileId === file.id).length },
        },
      });
    }
  );

  app.use(express.json({ limit: '6mb' }));

  // =========================================================================
  // HEALTH & SYSTEM
  // =========================================================================
  app.get('/api/health', (_req, res) => {
    const cloudCfg = getCloudinaryConfig();
    res.json({
      status: 'healthy',
      storage: cloudCfg ? 'postgres-hot+cloudinary-cold' : 'local-vault',
      database: hasPostgresDatabase() ? 'postgres-prisma' : 'local-vault',
      timestamp: new Date().toISOString(),
    });
  });

  // =========================================================================
  // AUTH ROUTES
  // =========================================================================
  app.get('/api/auth/status', (req, res) => {
    ensureEnvMasterUser();
    const vault = loadVault();
    const initialized = Boolean(vault.user);
    const envManaged = Boolean(getEnvMasterPassword());

    let authenticated = false;
    const token = extractBearerToken(req);
    if (token && vault.user) {
      const payload = verifyJwt(token, JWT_SECRET);
      if (
        payload &&
        payload.type === 'access' &&
        payload.sub === vault.user.id &&
        payload.tv === vault.user.tokenVersion
      ) {
        const sid = typeof payload.sid === 'string' ? payload.sid : null;
        const evalRes = evaluateMainSessionInactivity(vault, sid);
        if (evalRes.valid) {
          authenticated = true;
        } else {
          clearAuthCookies(res);
        }
      }
    }

    res.json({ initialized, authenticated, envManaged });
  });

  app.post('/api/auth/initialize', rateLimit(10, 60_000), (req, res) => {
    const parsed = z
      .object({
        password: z
          .string()
          .min(8, 'Master password must be at least 8 characters')
          .max(128),
        seedSamples: z.boolean().optional().default(true),
      })
      .safeParse(req.body);

    if (!parsed.success) {
      return res
        .status(400)
        .json({ error: parsed.error.issues[0]?.message || 'Invalid password' });
    }

    if (getEnvMasterPassword()) {
      return res
        .status(409)
        .json({ error: 'Workspace master password is managed by server environment configuration.' });
    }

    const vault = loadVault();
    if (vault.user) {
      return res.status(409).json({ error: 'Workspace is already initialized' });
    }

    const now = new Date().toISOString();
    const userId = crypto.randomUUID();
    vault.user = {
      id: userId,
      passwordHash: hashPassword(parsed.data.password),
      tokenVersion: 1,
      createdAt: now,
      updatedAt: now,
    };

    ensureSecureFolderRoot(vault);
    if (parsed.data.seedSamples) {
      seedStarterWorkspace(vault);
    } else {
      saveVault(vault);
    }

    const tokens = issueSessionTokens(userId, 1);
    setAuthCookies(res, tokens.accessToken, tokens.refreshToken, vault.securityConfig.logoutOnBrowserClose);
    return res.status(201).json({
      authenticated: true,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      sessionId: tokens.sessionId,
    });
  });

  app.post('/api/auth/login', rateLimit(10, 60_000), (req, res) => {
    ensureEnvMasterUser();
    const parsed = z.object({ password: z.string().min(1) }).safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Password is required' });
    }

    const vault = loadVault();
    if (!vault.user) {
      return res.status(400).json({ error: 'Workspace not initialized yet' });
    }

    if (!verifyCurrentPassword(parsed.data.password)) {
      return res.status(401).json({ error: 'Invalid master password' });
    }

    ensureSecureFolderRoot(vault);
    const tokens = issueSessionTokens(vault.user.id, vault.user.tokenVersion);
    setAuthCookies(res, tokens.accessToken, tokens.refreshToken, vault.securityConfig.logoutOnBrowserClose);
    return res.json({
      authenticated: true,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      sessionId: tokens.sessionId,
    });
  });

  app.post('/api/auth/refresh', (req, res) => {
    const cookies = parseCookies(req.headers.cookie);
    const rawRefresh =
      typeof req.body?.refreshToken === 'string' && req.body.refreshToken.length > 0
        ? req.body.refreshToken
        : cookies[REFRESH_COOKIE_NAME] || '';
    if (!rawRefresh) {
      return res.status(401).json({ error: 'Refresh token missing' });
    }

    const payload = verifyJwt(rawRefresh, JWT_REFRESH_SECRET);
    if (!payload || payload.type !== 'refresh') {
      clearAuthCookies(res);
      return res.status(401).json({ error: 'Invalid refresh token' });
    }

    const vault = loadVault();
    const tokenHash = sha256Hex(rawRefresh);
    const stored = vault.refreshTokens.find((t) => t.tokenHash === tokenHash);

    if (
      !stored ||
      stored.revokedAt !== null ||
      new Date(stored.expiresAt).getTime() < Date.now() ||
      !vault.user ||
      vault.user.id !== stored.userId ||
      vault.user.tokenVersion !== payload.tv
    ) {
      clearAuthCookies(res);
      return res.status(401).json({ error: 'Refresh token expired or revoked' });
    }

    // Enforce backend inactivity timeout on refresh too!
    const evalRes = evaluateMainSessionInactivity(vault, stored.sessionId);
    if (!evalRes.valid) {
      clearAuthCookies(res);
      return res.status(401).json({
        error: 'Session expired due to inactivity',
        code: 'SESSION_INACTIVE_TIMEOUT',
      });
    }

    // Preserve previous lastActivityAt across silent token refresh so token rotation never cheats inactivity timeout
    const preservedLastActivity = stored.lastActivityAt;
    const preservedInactivityExpires = stored.inactivityExpiresAt;
    stored.revokedAt = new Date().toISOString();
    saveVault(vault);

    const tokens = issueSessionTokens(vault.user.id, vault.user.tokenVersion, stored.sessionId);
    const newest = vault.refreshTokens.find((t) => t.tokenHash === sha256Hex(tokens.refreshToken));
    if (newest) {
      newest.lastActivityAt = preservedLastActivity;
      newest.inactivityExpiresAt = preservedInactivityExpires;
      saveVault(vault);
    }

    setAuthCookies(res, tokens.accessToken, tokens.refreshToken, vault.securityConfig.logoutOnBrowserClose);
    return res.json({
      authenticated: true,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      sessionId: tokens.sessionId,
    });
  });

  app.post('/api/auth/logout', (req, res) => {
    const vault = loadVault();
    const cookies = parseCookies(req.headers.cookie);
    const refreshToken =
      typeof req.body?.refreshToken === 'string' && req.body.refreshToken.length > 0
        ? req.body.refreshToken
        : cookies[REFRESH_COOKIE_NAME] || null;
    const accessToken = extractBearerToken(req);

    let sessionIdToRevoke: string | null = null;
    if (refreshToken) {
      const tokenHash = sha256Hex(refreshToken);
      const record = vault.refreshTokens.find((t) => t.tokenHash === tokenHash && !t.revokedAt);
      if (record) {
        sessionIdToRevoke = record.sessionId;
        record.revokedAt = new Date().toISOString();
      }
    }
    if (!sessionIdToRevoke && accessToken) {
      const payload = verifyJwt(accessToken, JWT_SECRET);
      if (payload && typeof payload.sid === 'string') {
        sessionIdToRevoke = payload.sid;
      }
    }

    if (sessionIdToRevoke) {
      revokeSessionAndSecureSessions(vault, sessionIdToRevoke, false);
    } else {
      // Fallback: revoke any active Secure Folder sessions on explicit logout
      revokeSessionAndSecureSessions(vault, null, true);
    }

    clearAuthCookies(res);
    res.json({ authenticated: false });
  });

  app.post('/api/auth/change-password', requireAuth, (req: AuthedRequest, res: Response) => {
    if (getEnvMasterPassword()) {
      return res
        .status(400)
        .json({ error: 'Master password is managed by MASTER_PASSWORD environment secret.' });
    }

    const parsed = z
      .object({
        currentPassword: z.string().min(1),
        newPassword: z.string().min(8, 'New password must be at least 8 characters').max(128),
      })
      .safeParse(req.body);

    if (!parsed.success) {
      return res
        .status(400)
        .json({ error: parsed.error.issues[0]?.message || 'Invalid password input' });
    }

    const vault = loadVault();
    if (!vault.user) return res.status(404).json({ error: 'User not found' });

    if (!verifyPassword(parsed.data.currentPassword, vault.user.passwordHash)) {
      return res.status(400).json({ error: 'Current password is incorrect' });
    }

    const now = new Date().toISOString();
    vault.user.passwordHash = hashPassword(parsed.data.newPassword);
    vault.user.tokenVersion += 1;
    vault.user.updatedAt = now;

    revokeSessionAndSecureSessions(vault, null, true);

    const tokens = issueSessionTokens(vault.user.id, vault.user.tokenVersion);
    setAuthCookies(res, tokens.accessToken, tokens.refreshToken, vault.securityConfig.logoutOnBrowserClose);
    return res.json({
      message: 'Master password updated and previous sessions revoked',
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      sessionId: tokens.sessionId,
    });
  });

  // =========================================================================
  // FOLDER ROUTES
  // =========================================================================
  app.get('/api/folders', requireAuth, (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    ensureSecureFolderRoot(vault);
    const sfUnlocked = Boolean(verifySecureFolderSession(req, vault, false));
    const secureTreeIds = getSecureTreeFolderIds(vault);

    const visibleFolders = vault.folders.filter((f) => {
      if (f.isSecureRoot) return true;
      if (secureTreeIds.has(f.id) && !sfUnlocked) return false;
      return true;
    });

    const folders = [...visibleFolders]
      .sort((a, b) => {
        if (a.isSecureRoot && !b.isSecureRoot) return 1;
        if (!a.isSecureRoot && b.isSecureRoot) return -1;
        return a.name.localeCompare(b.name);
      })
      .map((f) => {
        const isSecure = secureTreeIds.has(f.id);
        const isLockedRoot = Boolean(f.isSecureRoot && !sfUnlocked);
        return {
          ...f,
          isInsideSecure: isSecure,
          locked: isLockedRoot,
          _count: isLockedRoot
            ? { files: 0, children: 0 }
            : {
                files: vault.files.filter(
                  (file) =>
                    file.folderId === f.id &&
                    (file.storageStatus === 'ACTIVE' || file.storageStatus === 'ARCHIVED')
                ).length,
                children: vault.folders.filter((child) => child.parentId === f.id).length,
              },
        };
      });
    res.json({ folders });
  });

  app.post('/api/folders', requireAuth, (req: AuthedRequest, res: Response) => {
    const parsed = z
      .object({
        name: z.string().trim().min(1, 'Folder name is required').max(100),
        parentId: z.string().uuid().nullable().optional(),
      })
      .safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid folder' });
    }

    const { name, parentId = null } = parsed.data;
    const vault = loadVault();

    if (parentId === null && name.toUpperCase() === SECURE_FOLDER_NAME) {
      return res.status(409).json({
        error: 'SECURE FOLDER is a reserved system folder and only one Secure Folder may exist.',
      });
    }

    if (parentId) {
      if (!vault.folders.some((f) => f.id === parentId)) {
        return res.status(404).json({ error: 'Parent folder does not exist' });
      }
      if (isFolderInSecureTree(vault, parentId) && !verifySecureFolderSession(req, vault, true)) {
        return res.status(403).json({
          error: 'Unlock Secure Folder before creating subfolders inside it.',
          code: 'SECURE_FOLDER_LOCKED',
        });
      }
    }

    const conflict = vault.folders.find(
      (f) => f.parentId === parentId && f.name.toLowerCase() === name.toLowerCase()
    );
    if (conflict) {
      return res
        .status(409)
        .json({ error: 'A folder with this name already exists in this location' });
    }

    const now = new Date().toISOString();
    const folder = {
      id: crypto.randomUUID(),
      name,
      parentId,
      isSecureRoot: false,
      createdAt: now,
      updatedAt: now,
    };
    vault.folders.push(folder);
    saveVault(vault);

    return res.status(201).json({
      folder: {
        ...folder,
        isInsideSecure: isFolderInSecureTree(vault, folder.id),
        locked: false,
        _count: { files: 0, children: 0 },
      },
    });
  });

  app.get('/api/folders/:id', requireAuth, (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const folder = vault.folders.find((f) => f.id === req.params.id);
    if (!folder) return res.status(404).json({ error: 'Folder not found' });

    if (isFolderInSecureTree(vault, folder.id) && !verifySecureFolderSession(req, vault, true)) {
      return res.status(403).json({
        error: 'Secure Folder is locked. Password verification required.',
        code: 'SECURE_FOLDER_LOCKED',
      });
    }

    const breadcrumbs: Array<{ id: string; name: string }> = [];
    let currentParentId = folder.parentId;
    let guard = 0;

    while (currentParentId && guard < 50) {
      guard++;
      const ancestor = vault.folders.find((f) => f.id === currentParentId);
      if (!ancestor) break;
      breadcrumbs.unshift({ id: ancestor.id, name: ancestor.name });
      currentParentId = ancestor.parentId;
    }
    breadcrumbs.push({ id: folder.id, name: folder.name });

    const children = vault.folders
      .filter((f) => f.parentId === folder.id)
      .sort((a, b) => a.name.localeCompare(b.name));
    const files = vault.files
      .filter(
        (f) =>
          f.folderId === folder.id &&
          (f.storageStatus === 'ACTIVE' || f.storageStatus === 'ARCHIVED')
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    return res.json({ folder: { ...folder, children, files }, breadcrumbs });
  });

  app.patch('/api/folders/:id', requireAuth, (req: AuthedRequest, res: Response) => {
    const parsed = z.object({ name: z.string().trim().min(1).max(100) }).safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Valid folder name is required' });
    }

    const vault = loadVault();
    const folder = vault.folders.find((f) => f.id === req.params.id);
    if (!folder) return res.status(404).json({ error: 'Folder not found' });

    if (folder.isSecureRoot) {
      return res.status(403).json({ error: 'SECURE FOLDER cannot be renamed.' });
    }
    if (isFolderInSecureTree(vault, folder.id) && !verifySecureFolderSession(req, vault, true)) {
      return res.status(403).json({
        error: 'Unlock Secure Folder before renaming protected subfolders.',
        code: 'SECURE_FOLDER_LOCKED',
      });
    }
    if (folder.parentId === null && parsed.data.name.toUpperCase() === SECURE_FOLDER_NAME) {
      return res.status(409).json({ error: 'SECURE FOLDER is a reserved system folder name.' });
    }

    const conflict = vault.folders.find(
      (f) =>
        f.id !== folder.id &&
        f.parentId === folder.parentId &&
        f.name.toLowerCase() === parsed.data.name.toLowerCase()
    );
    if (conflict) {
      return res.status(409).json({ error: 'A sibling folder already has this name' });
    }

    folder.name = parsed.data.name;
    folder.updatedAt = new Date().toISOString();
    saveVault(vault);
    return res.json({ folder });
  });

  app.post('/api/folders/:id/move', requireAuth, (req: AuthedRequest, res: Response) => {
    const parsed = z
      .object({ targetParentId: z.string().uuid().nullable() })
      .safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid targetParentId' });
    }

    const { id } = req.params;
    const { targetParentId } = parsed.data;
    if (id === targetParentId) {
      return res.status(400).json({ error: 'Cannot move a folder into itself' });
    }

    const vault = loadVault();
    const folder = vault.folders.find((f) => f.id === id);
    if (!folder) return res.status(404).json({ error: 'Folder not found' });

    if (folder.isSecureRoot) {
      return res.status(403).json({ error: 'SECURE FOLDER root cannot be moved.' });
    }

    const touchesSecure =
      isFolderInSecureTree(vault, folder.id) || isFolderInSecureTree(vault, targetParentId);
    if (touchesSecure && !verifySecureFolderSession(req, vault, true)) {
      return res.status(403).json({
        error: 'Unlock Secure Folder before moving folders into or out of Secure Folder.',
        code: 'SECURE_FOLDER_LOCKED',
      });
    }

    if (targetParentId) {
      const target = vault.folders.find((f) => f.id === targetParentId);
      if (!target) return res.status(404).json({ error: 'Target folder does not exist' });

      // Walk ancestors to prevent circular folder hierarchy
      let cursor: string | null = target.parentId;
      let depth = 0;
      while (cursor && depth < 100) {
        depth++;
        if (cursor === id) {
          return res
            .status(400)
            .json({ error: 'Circular folder move detected: cannot move into a subfolder' });
        }
        const ancestor = vault.folders.find((f) => f.id === cursor);
        cursor = ancestor?.parentId ?? null;
      }
    }

    const conflict = vault.folders.find(
      (f) =>
        f.id !== id &&
        f.parentId === targetParentId &&
        f.name.toLowerCase() === folder.name.toLowerCase()
    );
    if (conflict) {
      return res
        .status(409)
        .json({ error: 'Target folder already contains a folder with this name' });
    }

    folder.parentId = targetParentId;
    folder.updatedAt = new Date().toISOString();
    saveVault(vault);
    return res.json({ folder });
  });

  app.delete('/api/folders/:id', requireAuth, async (req: AuthedRequest, res: Response) => {
    const { id } = req.params;
    const vault = loadVault();
    const rootFolder = vault.folders.find((f) => f.id === id);
    if (!rootFolder) return res.status(404).json({ error: 'Folder not found' });

    if (rootFolder.isSecureRoot) {
      return res.status(403).json({ error: 'SECURE FOLDER cannot be deleted.' });
    }
    if (isFolderInSecureTree(vault, rootFolder.id) && !verifySecureFolderSession(req, vault, true)) {
      return res.status(403).json({
        error: 'Unlock Secure Folder before deleting protected subfolders.',
        code: 'SECURE_FOLDER_LOCKED',
      });
    }

    const folderIdsToDelete = new Set<string>([id]);
    let added = true;
    while (added) {
      added = false;
      for (const f of vault.folders) {
        if (f.parentId && folderIdsToDelete.has(f.parentId) && !folderIdsToDelete.has(f.id)) {
          folderIdsToDelete.add(f.id);
          added = true;
        }
      }
    }

    const filesToDelete = vault.files.filter(
      (f) => f.folderId !== null && folderIdsToDelete.has(f.folderId)
    );
    const cloudCfg = getCloudinaryConfig();

    for (const file of filesToDelete) {
      if (file.storageProvider === 'CLOUDINARY' && cloudCfg) {
        await deleteCloudinaryAsset(cloudCfg, file.cloudinaryPublicId, file.cloudinaryResourceType);
      } else {
        deleteLocalBlob(file.cloudinaryPublicId);
      }
    }

    const deletedFileIds = new Set(filesToDelete.map((f) => f.id));
    vault.folders = vault.folders.filter((f) => !folderIdsToDelete.has(f.id));
    vault.files = vault.files.filter((f) => !deletedFileIds.has(f.id));
    vault.notes = vault.notes.filter((n) => !n.fileId || !deletedFileIds.has(n.fileId));
    vault.uploadJobs = vault.uploadJobs.filter((j) => !deletedFileIds.has(j.fileId));
    saveVault(vault);

    return res.json({
      deletedFolderId: id,
      deletedSubfoldersCount: folderIdsToDelete.size - 1,
      deletedFilesCount: filesToDelete.length,
    });
  });

  // =========================================================================
  // FILE ROUTES & ZERO-DOWNLOAD PREVIEW STREAMING
  // =========================================================================
  app.get('/api/files', requireAuth, (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const folderId = typeof req.query.folderId === 'string' ? req.query.folderId : undefined;
    const search = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';
    const extension =
      typeof req.query.extension === 'string' ? req.query.extension.trim().toLowerCase() : '';
    const coolingTier =
      typeof req.query.coolingTier === 'string' ? req.query.coolingTier : undefined;
    const category = typeof req.query.category === 'string' ? req.query.category.trim() : '';
    const sortBy = typeof req.query.sortBy === 'string' ? req.query.sortBy : 'createdAt';
    const sortOrder = req.query.sortOrder === 'asc' ? 'asc' : 'desc';

    const secureTreeIds = getSecureTreeFolderIds(vault);
    const requestingSecureFolder = Boolean(
      folderId && folderId !== 'root' && folderId !== 'all' && secureTreeIds.has(folderId)
    );

    if (requestingSecureFolder && !verifySecureFolderSession(req, vault, true)) {
      return res.status(403).json({
        error: 'Secure Folder is locked. Password verification required.',
        code: 'SECURE_FOLDER_LOCKED',
      });
    }

    const docExts = new Set(['pdf', 'md', 'mdx', 'txt', 'csv', 'json', 'xml']);
    const codeExts = new Set([
      'js', 'ts', 'jsx', 'tsx', 'py', 'c', 'cpp', 'java', 'go', 'rs', 'php', 'sql', 'sh', 'bash', 'html', 'css',
    ]);

    let filtered = vault.files.filter(
      (f) => f.storageStatus === 'ACTIVE' || f.storageStatus === 'ARCHIVED'
    );

    if (folderId === 'root') {
      filtered = filtered.filter((f) => f.folderId === null);
    } else if (folderId && folderId !== 'all') {
      filtered = filtered.filter((f) => f.folderId === folderId);
    } else {
      // Never leak Secure Folder files into general 'All Files' listing
      filtered = filtered.filter((f) => !f.folderId || !secureTreeIds.has(f.folderId));
    }

    if (extension) {
      filtered = filtered.filter((f) => f.extension.toLowerCase() === extension);
    }

    if (coolingTier && ['HOT', 'WARM', 'COLD', 'ARCHIVED'].includes(coolingTier)) {
      filtered = filtered.filter((f) => f.coolingTier === coolingTier);
    }

    if (category === 'image') {
      filtered = filtered.filter((f) => f.mimeType.startsWith('image/'));
    } else if (category === 'document') {
      filtered = filtered.filter((f) => docExts.has(f.extension.toLowerCase()));
    } else if (category === 'code') {
      filtered = filtered.filter((f) => codeExts.has(f.extension.toLowerCase()));
    } else if (category === 'media') {
      filtered = filtered.filter(
        (f) => f.mimeType.startsWith('audio/') || f.mimeType.startsWith('video/')
      );
    }

    if (search) {
      filtered = filtered.filter((f) => {
        if (f.name.toLowerCase().includes(search)) return true;
        if (f.extension.toLowerCase().includes(search)) return true;
        return vault.notes.some(
          (n) =>
            n.fileId === f.id &&
            (n.title.toLowerCase().includes(search) || n.content.toLowerCase().includes(search))
        );
      });
    }

    const dir = sortOrder === 'asc' ? 1 : -1;
    filtered.sort((a, b) => {
      if (sortBy === 'name') return a.name.localeCompare(b.name) * dir;
      if (sortBy === 'size') return (a.size - b.size) * dir;
      if (sortBy === 'lastAccessedAt') return a.lastAccessedAt.localeCompare(b.lastAccessedAt) * dir;
      if (sortBy === 'extension') return a.extension.localeCompare(b.extension) * dir;
      return a.createdAt.localeCompare(b.createdAt) * dir;
    });

    const total = filtered.length;
    const paged = filtered.slice((page - 1) * limit, page * limit).map((f) => ({
      ...f,
      _count: { notes: vault.notes.filter((n) => n.fileId === f.id).length },
    }));

    return res.json({
      files: paged,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  });

  // Step 1 of Upload Flow: Validate size & SHA-256 duplicates, return Cloudinary signature OR local upload target
  app.post('/api/files/upload/signature', requireAuth, (req, res) => {
    const parsed = z
      .object({
        filename: z.string().trim().min(1).max(255),
        mimeType: z.string().trim().min(1).max(128),
        size: z.number().int().nonnegative(),
        checksum: z.string().trim().min(16).max(128),
        folderId: z.string().uuid().nullable().optional(),
        allowDuplicate: z.boolean().optional(),
      })
      .safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid upload metadata' });
    }

    const { filename, mimeType, size, checksum, folderId = null, allowDuplicate = false } =
      parsed.data;
    const vault = loadVault();
    const maxBytes = vault.config.maxFileMb * 1024 * 1024;

    if (size > maxBytes) {
      return res.status(413).json({
        error: `File size (${(size / (1024 * 1024)).toFixed(2)} MB) exceeds configured limit of ${vault.config.maxFileMb} MB.`,
      });
    }

    if (folderId) {
      if (!vault.folders.some((f) => f.id === folderId)) {
        return res.status(404).json({ error: 'Target folder not found' });
      }
      if (isFolderInSecureTree(vault, folderId) && !verifySecureFolderSession(req as AuthedRequest, vault, true)) {
        return res.status(403).json({
          error: 'Unlock Secure Folder before uploading files into it.',
          code: 'SECURE_FOLDER_LOCKED',
        });
      }
    }

    if (!allowDuplicate) {
      const duplicate = vault.files.find(
        (f) =>
          f.checksum === checksum &&
          f.folderId === folderId &&
          (f.storageStatus === 'ACTIVE' || f.storageStatus === 'ARCHIVED')
      );
      if (duplicate) {
        return res.status(409).json({
          error: `Duplicate file detected ("${duplicate.name}" has identical SHA-256 checksum in this folder).`,
          duplicateFileId: duplicate.id,
        });
      }
    }

    const ext = normalizeExtension(filename);
    const resourceType = determineCloudinaryResourceType(ext, mimeType);
    const canonicalMime = getCanonicalMimeType(ext, mimeType);
    const cloudCfg = getCloudinaryConfig();

    const fileId = crypto.randomUUID();
    const uploadJobId = crypto.randomUUID();
    const uniqueToken = crypto.randomUUID().replace(/-/g, '');
    const now = new Date().toISOString();

    const hotCacheMaxBytes = vault.config.hotCacheMaxMb * 1024 * 1024;
    const shouldUseDirectCloudinary = Boolean(cloudCfg && size > hotCacheMaxBytes);

    if (shouldUseDirectCloudinary && cloudCfg) {
      const publicId =
        resourceType === 'raw' && ext ? `file_${uniqueToken}.${ext}` : `file_${uniqueToken}`;
      const fullPublicId = `dafilemy_vault/${publicId}`;
      const signed = generateCloudinaryUploadSignature(cloudCfg, publicId, resourceType);

      const pendingFile: FileItem = {
        id: fileId,
        name: filename,
        originalName: filename,
        mimeType: canonicalMime,
        extension: ext,
        size,
        checksum,
        folderId,
        storageProvider: 'CLOUDINARY',
        storageStatus: 'PENDING',
        coolingTier: 'HOT',
        accessCount: 1,
        cloudinaryPublicId: fullPublicId,
        cloudinaryResourceType: resourceType,
        cloudinaryFormat: ext || null,
        cooledAt: null,
        createdAt: now,
        updatedAt: now,
        lastAccessedAt: now,
        archivedAt: null,
      };

      vault.files.push(pendingFile);
      vault.uploadJobs.push({
        id: uploadJobId,
        fileId,
        status: 'INITIATED',
        errorMessage: null,
        createdAt: now,
        updatedAt: now,
      });
      saveVault(vault);

      return res.json({
        mode: 'cloudinary',
        fileId,
        uploadJobId,
        cloudinary: signed,
      });
    }

    // Fast Hot Storage mode (PostgreSQL hot cache / fast local vault) — offloaded to Cloudinary when cooled
    const blobKey = `blob_${uniqueToken}.${ext || 'bin'}`;
    const pendingFile: FileItem = {
      id: fileId,
      name: filename,
      originalName: filename,
      mimeType: canonicalMime,
      extension: ext,
      size,
      checksum,
      folderId,
      storageProvider: 'POSTGRES_HOT',
      storageStatus: 'PENDING',
      coolingTier: 'HOT',
      accessCount: 1,
      cloudinaryPublicId: blobKey,
      cloudinaryResourceType: resourceType,
      cloudinaryFormat: ext || null,
      cooledAt: null,
      createdAt: now,
      updatedAt: now,
      lastAccessedAt: now,
      archivedAt: null,
    };

    vault.files.push(pendingFile);
    vault.uploadJobs.push({
      id: uploadJobId,
      fileId,
      status: 'INITIATED',
      errorMessage: null,
      createdAt: now,
      updatedAt: now,
    });
    saveVault(vault);

    return res.json({
      mode: 'local',
      fileId,
      uploadJobId,
      uploadUrl: `/api/files/upload/local/${fileId}`,
    });
  });

  // Step 2 (Cloudinary mode): Cryptographic signature verification
  app.post('/api/files/upload/complete', requireAuth, (req, res) => {
    const parsed = z
      .object({
        fileId: z.string().uuid(),
        uploadJobId: z.string().uuid(),
        publicId: z.string().min(1),
        version: z.union([z.number(), z.string()]),
        signature: z.string().min(1),
        bytes: z.number().int().nonnegative(),
        format: z.string().nullable().optional(),
        resourceType: z.string(),
      })
      .safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid upload completion payload' });
    }

    const cloudCfg = getCloudinaryConfig();
    if (!cloudCfg) {
      return res.status(400).json({ error: 'Cloudinary storage is not configured' });
    }

    const payload = parsed.data;
    const vault = loadVault();
    const file = vault.files.find((f) => f.id === payload.fileId);
    if (!file) return res.status(404).json({ error: 'Pending file record not found' });

    if (file.cloudinaryPublicId !== payload.publicId) {
      return res.status(400).json({ error: 'Public ID mismatch' });
    }

    const isAuthentic = verifyCloudinaryUploadResponse(
      cloudCfg,
      payload.publicId,
      payload.version,
      payload.signature
    );

    const now = new Date().toISOString();
    const job = vault.uploadJobs.find((j) => j.id === payload.uploadJobId);

    if (!isAuthentic) {
      file.storageStatus = 'FAILED';
      file.updatedAt = now;
      if (job) {
        job.status = 'FAILED';
        job.errorMessage = 'Cloudinary cryptographic response signature mismatch';
        job.updatedAt = now;
      }
      saveVault(vault);
      return res.status(400).json({ error: 'Invalid Cloudinary response signature' });
    }

    file.storageStatus = 'ACTIVE';
    file.size = payload.bytes || file.size;
    file.cloudinaryFormat = payload.format || file.extension || null;
    file.lastAccessedAt = now;
    file.updatedAt = now;
    if (job) {
      job.status = 'COMPLETED';
      job.updatedAt = now;
    }
    saveVault(vault);

    return res.json({
      file: {
        ...file,
        _count: { notes: vault.notes.filter((n) => n.fileId === file.id).length },
      },
    });
  });

  // Short-lived file-scoped stream token for <img>, <audio>, <video>, PDF.js, and download links
  app.post('/api/files/:id/stream-token', requireAuth, (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const file = vault.files.find((f) => f.id === req.params.id);
    if (!file || (file.storageStatus !== 'ACTIVE' && file.storageStatus !== 'ARCHIVED')) {
      return res.status(404).json({ error: 'File not found' });
    }

    let sfSessionId: string | undefined;
    if (isFolderInSecureTree(vault, file.folderId)) {
      const sfSession = verifySecureFolderSession(req, vault, true);
      if (!sfSession) {
        return res.status(403).json({
          error: 'Secure Folder is locked. Password verification required to access this file.',
          code: 'SECURE_FOLDER_LOCKED',
        });
      }
      sfSessionId = sfSession.id;
    }

    const token = signJwt(
      {
        sub: req.authUser!.id,
        tv: req.authUser!.tokenVersion,
        sid: req.authUser!.sessionId ?? undefined,
        sfSid: sfSessionId,
        type: 'stream',
        fid: file.id,
      },
      JWT_SECRET,
      STREAM_TOKEN_TTL
    );
    return res.json({
      token,
      previewUrl: `/api/files/${file.id}/preview?token=${encodeURIComponent(token)}`,
      downloadUrl: `/api/files/${file.id}/download?token=${encodeURIComponent(token)}`,
    });
  });

  app.get('/api/files/:id', requireAuth, (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const file = vault.files.find((f) => f.id === req.params.id);
    if (!file || file.storageStatus === 'FAILED' || file.storageStatus === 'DELETING') {
      return res.status(404).json({ error: 'File not found' });
    }
    if (isFolderInSecureTree(vault, file.folderId) && !verifySecureFolderSession(req, vault, true)) {
      return res.status(403).json({
        error: 'Secure Folder is locked. Unlock Secure Folder to inspect this file.',
        code: 'SECURE_FOLDER_LOCKED',
      });
    }
    const notes = vault.notes
      .filter((n) => n.fileId === file.id)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const folder = file.folderId
      ? vault.folders.find((f) => f.id === file.folderId) || null
      : null;

    return res.json({
      file: {
        ...file,
        notes,
        folder: folder ? { id: folder.id, name: folder.name } : null,
      },
    });
  });

  // Zero-Download Native Inline Stream Endpoint (supports HTTP Range requests)
  app.get('/api/files/:id/preview', requireAuthOrStreamToken, async (req, res) => {
    const vault = loadVault();
    const file = vault.files.find((f) => f.id === req.params.id);
    if (!file || (file.storageStatus !== 'ACTIVE' && file.storageStatus !== 'ARCHIVED')) {
      return res.status(404).json({ error: 'File not found or unavailable for preview' });
    }

    // Record access & warm non-archived files back to HOT
    file.lastAccessedAt = new Date().toISOString();
    file.accessCount += 1;
    if (file.coolingTier !== 'ARCHIVED') {
      file.coolingTier = 'HOT';
    }
    saveVault(vault);

    const canonicalMime = getCanonicalMimeType(file.extension, file.mimeType);
    res.setHeader('Content-Type', canonicalMime);
    res.setHeader(
      'Content-Disposition',
      `inline; ${safeContentDispositionFilename(file.name)}`
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'unsafe-inline'; sandbox"
    );

    if (file.storageProvider === 'CLOUDINARY') {
      const cloudCfg = getCloudinaryConfig();
      if (!cloudCfg) {
        return res.status(503).json({ error: 'Cloudinary credentials are not configured' });
      }
      const signedUrl = generateSignedDeliveryUrl(
        cloudCfg,
        file.cloudinaryPublicId,
        file.cloudinaryResourceType,
        file.cloudinaryFormat
      );
      const upstreamHeaders: Record<string, string> = {};
      if (req.headers.range) upstreamHeaders.Range = req.headers.range;

      const upstream = await fetch(signedUrl, { headers: upstreamHeaders });
      if (!upstream.ok && upstream.status !== 206) {
        return res.status(502).json({ error: `Storage upstream error (${upstream.status})` });
      }
      const contentRange = upstream.headers.get('content-range');
      const contentLength = upstream.headers.get('content-length');
      if (contentRange) res.setHeader('Content-Range', contentRange);
      if (contentLength) res.setHeader('Content-Length', contentLength);
      res.status(upstream.status);
      const arr = Buffer.from(await upstream.arrayBuffer());
      return res.end(arr);
    }

    // Local Vault streaming with full HTTP Range support (PDF.js / Audio / Video scrubbing)
    const blobPath = resolveSafeBlobPath(file.cloudinaryPublicId);
    if (!fs.existsSync(blobPath)) {
      return res.status(404).json({ error: 'Stored file binary not found' });
    }

    const stat = fs.statSync(blobPath);
    const totalSize = stat.size;
    const rangeHeader = req.headers.range;

    if (rangeHeader && totalSize > 0) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (!match) {
        res.setHeader('Content-Range', `bytes */${totalSize}`);
        return res.status(416).end();
      }
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Math.min(Number(match[2]), totalSize - 1) : totalSize - 1;
      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= totalSize) {
        res.setHeader('Content-Range', `bytes */${totalSize}`);
        return res.status(416).end();
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
      res.setHeader('Content-Length', String(end - start + 1));
      return fs.createReadStream(blobPath, { start, end }).pipe(res);
    }

    res.status(200);
    res.setHeader('Content-Length', String(totalSize));
    return fs.createReadStream(blobPath).pipe(res);
  });

  // Explicit User-Initiated Download Endpoint
  app.get('/api/files/:id/download', requireAuthOrStreamToken, async (req, res) => {
    const vault = loadVault();
    const file = vault.files.find((f) => f.id === req.params.id);
    if (!file || (file.storageStatus !== 'ACTIVE' && file.storageStatus !== 'ARCHIVED')) {
      return res.status(404).json({ error: 'File not found' });
    }

    file.lastAccessedAt = new Date().toISOString();
    file.accessCount += 1;
    if (file.coolingTier !== 'ARCHIVED') {
      file.coolingTier = 'HOT';
    }
    saveVault(vault);

    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader(
      'Content-Disposition',
      `attachment; ${safeContentDispositionFilename(file.name)}`
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (file.storageProvider === 'CLOUDINARY') {
      const cloudCfg = getCloudinaryConfig();
      if (!cloudCfg) {
        return res.status(503).json({ error: 'Cloudinary credentials are not configured' });
      }
      const signedUrl = generateSignedDeliveryUrl(
        cloudCfg,
        file.cloudinaryPublicId,
        file.cloudinaryResourceType,
        file.cloudinaryFormat
      );
      const upstream = await fetch(signedUrl);
      if (!upstream.ok) {
        return res.status(502).json({ error: 'Failed to retrieve file from Cloudinary' });
      }
      const len = upstream.headers.get('content-length');
      if (len) res.setHeader('Content-Length', len);
      const arr = Buffer.from(await upstream.arrayBuffer());
      return res.status(200).end(arr);
    }

    const blobPath = resolveSafeBlobPath(file.cloudinaryPublicId);
    if (!fs.existsSync(blobPath)) {
      return res.status(404).json({ error: 'Stored file binary not found' });
    }
    const stat = fs.statSync(blobPath);
    res.setHeader('Content-Length', String(stat.size));
    return fs.createReadStream(blobPath).pipe(res);
  });

  app.patch('/api/files/:id', requireAuth, (req: AuthedRequest, res: Response) => {
    const parsed = z.object({ name: z.string().trim().min(1).max(255) }).safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Valid file name is required' });
    }

    const vault = loadVault();
    const file = vault.files.find((f) => f.id === req.params.id);
    if (!file) return res.status(404).json({ error: 'File not found' });

    if (isFolderInSecureTree(vault, file.folderId) && !verifySecureFolderSession(req, vault, true)) {
      return res.status(403).json({
        error: 'Unlock Secure Folder before renaming protected files.',
        code: 'SECURE_FOLDER_LOCKED',
      });
    }

    const ext = normalizeExtension(parsed.data.name) || file.extension;
    file.name = parsed.data.name;
    file.extension = ext;
    file.mimeType = getCanonicalMimeType(ext, file.mimeType);
    file.updatedAt = new Date().toISOString();
    saveVault(vault);

    return res.json({
      file: {
        ...file,
        _count: { notes: vault.notes.filter((n) => n.fileId === file.id).length },
      },
    });
  });

  app.post('/api/files/:id/move', requireAuth, (req: AuthedRequest, res: Response) => {
    const parsed = z.object({ folderId: z.string().uuid().nullable() }).safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid folderId' });
    }

    const vault = loadVault();
    const file = vault.files.find((f) => f.id === req.params.id);
    if (!file) return res.status(404).json({ error: 'File not found' });

    if (parsed.data.folderId && !vault.folders.some((f) => f.id === parsed.data.folderId)) {
      return res.status(404).json({ error: 'Destination folder not found' });
    }

    const touchesSecure =
      isFolderInSecureTree(vault, file.folderId) ||
      isFolderInSecureTree(vault, parsed.data.folderId);
    if (touchesSecure && !verifySecureFolderSession(req, vault, true)) {
      return res.status(403).json({
        error: 'Unlock Secure Folder before moving files into or out of Secure Folder.',
        code: 'SECURE_FOLDER_LOCKED',
      });
    }

    file.folderId = parsed.data.folderId;
    file.updatedAt = new Date().toISOString();
    saveVault(vault);

    return res.json({
      file: {
        ...file,
        _count: { notes: vault.notes.filter((n) => n.fileId === file.id).length },
      },
    });
  });

  app.delete('/api/files/:id', requireAuth, async (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const idx = vault.files.findIndex((f) => f.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: 'File not found' });

    const file = vault.files[idx];
    if (isFolderInSecureTree(vault, file.folderId) && !verifySecureFolderSession(req, vault, true)) {
      return res.status(403).json({
        error: 'Unlock Secure Folder before deleting protected files.',
        code: 'SECURE_FOLDER_LOCKED',
      });
    }

    if (file.storageProvider === 'CLOUDINARY') {
      const cloudCfg = getCloudinaryConfig();
      if (cloudCfg) {
        const deleted = await deleteCloudinaryAsset(
          cloudCfg,
          file.cloudinaryPublicId,
          file.cloudinaryResourceType
        );
        if (!deleted) {
          return res.status(502).json({
            error: 'Could not verify deletion with Cloudinary. File record preserved.',
          });
        }
      }
    } else {
      deleteLocalBlob(file.cloudinaryPublicId);
    }

    vault.files.splice(idx, 1);
    vault.notes = vault.notes.filter((n) => n.fileId !== file.id);
    vault.noteAttachments = vault.noteAttachments.filter((a) => a.fileId !== file.id);
    vault.pdfAnnotations = vault.pdfAnnotations.filter((a) => a.fileId !== file.id);
    vault.uploadJobs = vault.uploadJobs.filter((j) => j.fileId !== file.id);
    saveVault(vault);

    return res.json({ deletedId: file.id });
  });

  // =========================================================================
  // FILE-ATTACHED NOTES ROUTES (Preserved + Secure Folder protected)
  // =========================================================================
  app.get('/api/files/:id/notes', requireAuth, (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const file = vault.files.find((f) => f.id === req.params.id);
    if (file && isFolderInSecureTree(vault, file.folderId) && !verifySecureFolderSession(req, vault, true)) {
      return res.status(403).json({
        error: 'Unlock Secure Folder to view notes for this protected file.',
        code: 'SECURE_FOLDER_LOCKED',
      });
    }
    const notes = vault.notes
      .filter((n) => n.fileId === req.params.id && !n.isDeleted)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    res.json({ notes });
  });

  app.post('/api/files/:id/notes', requireAuth, (req: AuthedRequest, res: Response) => {
    const parsed = z
      .object({
        title: z.string().trim().min(1, 'Title is required').max(150),
        content: z.string().max(50000),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid note' });
    }

    const vault = loadVault();
    const file = vault.files.find((f) => f.id === req.params.id);
    if (!file) {
      return res.status(404).json({ error: 'File not found' });
    }
    if (isFolderInSecureTree(vault, file.folderId) && !verifySecureFolderSession(req, vault, true)) {
      return res.status(403).json({
        error: 'Unlock Secure Folder to add notes to this protected file.',
        code: 'SECURE_FOLDER_LOCKED',
      });
    }

    const now = new Date().toISOString();
    const note = {
      id: crypto.randomUUID(),
      fileId: req.params.id,
      notebookId: null,
      sourcePdfFileId: null,
      title: parsed.data.title,
      content: parsed.data.content,
      contentHtml: parsed.data.content ? `<p>${parsed.data.content.replace(/</g, '&lt;')}</p>` : '',
      checklistJson: null,
      excerpt: stripHtmlToExcerpt('', parsed.data.content),
      noteType: 'TEXT' as const,
      color: '#111722',
      isPinned: false,
      isFavorite: false,
      isArchived: false,
      isDeleted: false,
      deletedAt: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    vault.notes.push(note);
    saveVault(vault);
    return res.status(201).json({ note });
  });

  // Mount additive Samsung Notes module routes & Security/Secure Folder routes
  registerNotesRoutes(app, requireAuth);
  registerSecurityAndSecureFolderRoutes(app, requireAuth);

  // =========================================================================
  // STORAGE ANALYTICS & LOGICAL COOLING ENGINE
  // =========================================================================
  app.get('/api/storage/stats', requireAuth, async (req, res) => {
    const vault = loadVault();
    const includeProvider = req.query.refreshProvider === 'true';

    const activeFiles = vault.files.filter(
      (f) => f.storageStatus === 'ACTIVE' || f.storageStatus === 'ARCHIVED'
    );

    let totalBytes = 0;
    let imageCount = 0;
    let documentCount = 0;
    let codeCount = 0;
    let mediaCount = 0;
    let otherCount = 0;
    let hotPostgresFiles = 0;
    let hotPostgresBytes = 0;
    let coldCloudinaryFiles = 0;
    let coldCloudinaryBytes = 0;

    const classifications: Record<CoolingTier, number> = {
      HOT: 0,
      WARM: 0,
      COLD: 0,
      ARCHIVED: 0,
    };

    const docExts = new Set(['pdf', 'md', 'mdx', 'txt', 'csv', 'json', 'xml']);
    const codeExts = new Set([
      'js', 'ts', 'jsx', 'tsx', 'py', 'c', 'cpp', 'java', 'go', 'rs', 'php', 'sql', 'sh', 'bash', 'html', 'css',
    ]);

    for (const f of activeFiles) {
      totalBytes += f.size;
      classifications[f.coolingTier]++;

      if (f.storageProvider === 'CLOUDINARY') {
        coldCloudinaryFiles++;
        coldCloudinaryBytes += f.size;
      } else {
        hotPostgresFiles++;
        hotPostgresBytes += f.size;
      }

      if (f.mimeType.startsWith('image/')) imageCount++;
      else if (f.mimeType.startsWith('audio/') || f.mimeType.startsWith('video/')) mediaCount++;
      else if (codeExts.has(f.extension.toLowerCase())) codeCount++;
      else if (docExts.has(f.extension.toLowerCase())) documentCount++;
      else otherCount++;
    }

    const sfUnlocked = Boolean(verifySecureFolderSession(req as AuthedRequest, vault, false));
    const secureTreeIds = getSecureTreeFolderIds(vault);
    const listableFiles = sfUnlocked
      ? activeFiles
      : activeFiles.filter((f) => !f.folderId || !secureTreeIds.has(f.folderId));

    const recentUploads = [...listableFiles]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 6);
    const recentAccessed = [...listableFiles]
      .sort((a, b) => b.lastAccessedAt.localeCompare(a.lastAccessedAt))
      .slice(0, 6);
    const largestFiles = [...listableFiles].sort((a, b) => b.size - a.size).slice(0, 6);

    const cloudCfg = getCloudinaryConfig();
    let providerQuota = {
      available: !cloudCfg,
      source: (cloudCfg ? 'cloudinary_api' : 'local_vault') as 'cloudinary_api' | 'local_vault',
      plan: cloudCfg ? 'Cloudinary Cold Storage (Connected)' : 'Local Hot Vault Only',
      usedBytes: (cloudCfg ? coldCloudinaryBytes : totalBytes) as number | null,
      limitBytes: cloudCfg ? null : 5 * 1024 * 1024 * 1024,
      creditsUsedPercent: null as number | null,
      disclaimer: cloudCfg
        ? `Files up to ${vault.config.hotCacheMaxMb} MB stay in Fast Hot Storage for instant preview. When cooled (COLD / ARCHIVED), bytes physically move to Cloudinary authenticated storage and free hot space. Click "Sync Provider Usage" for live Cloudinary quota.`
        : 'Add CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET to enable automatic physical offload of COLD & ARCHIVED files to Cloudinary.',
    };

    if (includeProvider && cloudCfg) {
      const cloudUsage = await fetchCloudinaryUsage(cloudCfg);
      if (cloudUsage) {
        providerQuota = {
          ...cloudUsage,
          source: 'cloudinary_api',
          disclaimer:
            'Verified live from Cloudinary Admin Usage API. Files cooled to COLD or ARCHIVED are physically offloaded to Cloudinary authenticated storage.',
        };
      }
    }

    return res.json({
      databaseEngine: hasPostgresDatabase() ? 'postgres-prisma' : 'local-vault',
      hotCacheMaxMb: vault.config.hotCacheMaxMb,
      recordedUsage: {
        totalFiles: activeFiles.length,
        totalBytes,
        imageCount,
        documentCount,
        codeCount,
        mediaCount,
        otherCount,
      },
      tierStorage: {
        hotPostgresFiles,
        hotPostgresBytes,
        coldCloudinaryFiles,
        coldCloudinaryBytes,
      },
      classifications,
      providerQuota,
      recentUploads,
      recentAccessed,
      largestFiles,
    });
  });

  app.get('/api/storage/config', requireAuth, (_req, res) => {
    const vault = loadVault();
    res.json({ config: vault.config });
  });

  app.patch('/api/storage/config', requireAuth, (req, res) => {
    const parsed = z
      .object({
        coolingDays: z.number().int().min(1).max(365).optional(),
        maxFileMb: z.number().int().min(1).max(100).optional(),
        hotCacheMaxMb: z.number().int().min(1).max(25).optional(),
        autoClassify: z.boolean().optional(),
      })
      .safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid configuration values' });
    }

    const vault = loadVault();
    if (parsed.data.coolingDays !== undefined) vault.config.coolingDays = parsed.data.coolingDays;
    if (parsed.data.maxFileMb !== undefined) vault.config.maxFileMb = parsed.data.maxFileMb;
    if (parsed.data.hotCacheMaxMb !== undefined) {
      vault.config.hotCacheMaxMb = parsed.data.hotCacheMaxMb;
    }
    if (parsed.data.autoClassify !== undefined) vault.config.autoClassify = parsed.data.autoClassify;
    saveVault(vault);
    return res.json({ config: vault.config });
  });

  app.post('/api/storage/classify', requireAuth, async (_req, res) => {
    try {
      const vault = loadVault();
      const result = await runCoolingPass(vault);
      return res.json(result);
    } catch (err) {
      return res.status(500).json({
        error: err instanceof Error ? err.message : 'Cooling pass failed',
      });
    }
  });

  app.post('/api/storage/files/:id/cool', requireAuth, async (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const file = vault.files.find((f) => f.id === req.params.id);
    if (!file) return res.status(404).json({ error: 'File not found' });
    if (isFolderInSecureTree(vault, file.folderId) && !verifySecureFolderSession(req, vault, true)) {
      return res.status(403).json({
        error: 'Unlock Secure Folder to change storage tier for protected files.',
        code: 'SECURE_FOLDER_LOCKED',
      });
    }

    try {
      const updated = await offloadSingleFileToCloudinary(vault, file, 'COLD');
      return res.json({
        file: {
          ...updated,
          _count: { notes: vault.notes.filter((n) => n.fileId === updated.id).length },
        },
      });
    } catch (err) {
      return res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to cool file to Cloudinary',
      });
    }
  });

  app.post('/api/storage/files/:id/warm', requireAuth, async (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const file = vault.files.find((f) => f.id === req.params.id);
    if (!file) return res.status(404).json({ error: 'File not found' });
    if (isFolderInSecureTree(vault, file.folderId) && !verifySecureFolderSession(req, vault, true)) {
      return res.status(403).json({
        error: 'Unlock Secure Folder to change storage tier for protected files.',
        code: 'SECURE_FOLDER_LOCKED',
      });
    }

    try {
      const updated = await warmSingleFileToHotStorage(vault, file);
      return res.json({
        file: {
          ...updated,
          _count: { notes: vault.notes.filter((n) => n.fileId === updated.id).length },
        },
      });
    } catch (err) {
      return res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to warm file back to hot storage',
      });
    }
  });

  app.post('/api/storage/files/:id/archive', requireAuth, async (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const file = vault.files.find((f) => f.id === req.params.id);
    if (!file) return res.status(404).json({ error: 'File not found' });
    if (isFolderInSecureTree(vault, file.folderId) && !verifySecureFolderSession(req, vault, true)) {
      return res.status(403).json({
        error: 'Unlock Secure Folder to archive protected files.',
        code: 'SECURE_FOLDER_LOCKED',
      });
    }

    const cloudCfg = getCloudinaryConfig();
    if (cloudCfg && file.storageProvider !== 'CLOUDINARY') {
      try {
        const offloaded = await offloadSingleFileToCloudinary(vault, file, 'ARCHIVED');
        return res.json({
          file: {
            ...offloaded,
            _count: { notes: vault.notes.filter((n) => n.fileId === offloaded.id).length },
          },
        });
      } catch (err) {
        return res.status(502).json({
          error: err instanceof Error ? err.message : 'Failed to archive file to Cloudinary',
        });
      }
    }

    const now = new Date().toISOString();
    file.coolingTier = 'ARCHIVED';
    file.storageStatus = 'ARCHIVED';
    file.archivedAt = now;
    file.updatedAt = now;
    saveVault(vault);
    return res.json({
      file: {
        ...file,
        _count: { notes: vault.notes.filter((n) => n.fileId === file.id).length },
      },
    });
  });

  app.post('/api/storage/files/:id/unarchive', requireAuth, async (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const file = vault.files.find((f) => f.id === req.params.id);
    if (!file) return res.status(404).json({ error: 'File not found' });
    if (isFolderInSecureTree(vault, file.folderId) && !verifySecureFolderSession(req, vault, true)) {
      return res.status(403).json({
        error: 'Unlock Secure Folder to restore protected files.',
        code: 'SECURE_FOLDER_LOCKED',
      });
    }

    try {
      const warmed = await warmSingleFileToHotStorage(vault, file);
      return res.json({
        file: {
          ...warmed,
          _count: { notes: vault.notes.filter((n) => n.fileId === warmed.id).length },
        },
      });
    } catch (err) {
      return res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to restore file from archive',
      });
    }
  });

  // Periodic maintenance: clean stale INITIATED uploads (>2h), expired refresh tokens, and auto-cool cold files to Cloudinary
  const runMaintenance = async () => {
    try {
      const vault = loadVault();
      if (vault.config.autoClassify) {
        await runCoolingPass(vault);
      }
      const now = Date.now();
      const twoHoursAgo = now - 2 * 60 * 60 * 1000;
      const staleFileIds = new Set<string>();

      for (const job of vault.uploadJobs) {
        if (job.status === 'INITIATED' && new Date(job.createdAt).getTime() < twoHoursAgo) {
          job.status = 'CLEANED';
          job.errorMessage = 'Timed out waiting for client upload completion';
          job.updatedAt = new Date().toISOString();
          staleFileIds.add(job.fileId);
        }
      }

      if (staleFileIds.size > 0) {
        for (const f of vault.files) {
          if (staleFileIds.has(f.id) && f.storageStatus === 'PENDING' && f.storageProvider !== 'CLOUDINARY') {
            deleteLocalBlob(f.cloudinaryPublicId);
          }
        }
        vault.files = vault.files.filter(
          (f) => !(staleFileIds.has(f.id) && f.storageStatus === 'PENDING')
        );
      }

      vault.refreshTokens = vault.refreshTokens.filter(
        (rt) =>
          new Date(rt.expiresAt).getTime() > now &&
          (!rt.revokedAt || new Date(rt.revokedAt).getTime() > twoHoursAgo)
      );
      saveVault(vault);
    } catch (err) {
      console.error('Vault maintenance cycle error:', err);
    }
  };
  setInterval(() => {
    void runMaintenance();
  }, 60 * 60 * 1000).unref();

  const httpServer = http.createServer(app);

  // Mount Vite dev middleware in development or serve built dist/ in production
  if (process.env.NODE_ENV !== 'production') {
    const hmrDisabled = process.env.DISABLE_HMR === 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: hmrDisabled ? false : true,
        ws: hmrDisabled ? false : { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Dafilemy vault server listening on http://0.0.0.0:${PORT}`);
  });
}

createApp().catch((err) => {
  console.error('Failed to start Dafilemy server:', err);
  process.exit(1);
});
