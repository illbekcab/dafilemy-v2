import crypto from 'node:crypto';
import type { Express, NextFunction, Response } from 'express';
import { z } from 'zod';
import { hashPassword, sha256Hex, verifyPassword } from './crypto.ts';
import {
  ensureSecureFolderRoot,
  getSecureTreeFolderIds,
  isFolderInSecureTree,
  loadVault,
  saveVault,
} from './store.ts';
import {
  clearSecureFolderCookie,
  evaluateMainSessionInactivity,
  setSecureFolderCookie,
  verifySecureFolderSession,
  type AuthedRequest,
} from './securityMiddleware.ts';

type AuthMiddleware = (req: AuthedRequest, res: Response, next: NextFunction) => unknown;

const ALLOWED_TIMEOUT_OPTIONS = [5, 10, 15, 30, 45, 60] as const;
const MAX_SECURE_FOLDER_FAILED_ATTEMPTS = 5;
const SECURE_FOLDER_LOCKOUT_MS = 5 * 60 * 1000; // 5 minutes

function validateStrongSecurePassword(pw: string): string | null {
  if (pw.length < 8) return 'Secure Folder password must be at least 8 characters.';
  if (pw.length > 128) return 'Secure Folder password cannot exceed 128 characters.';
  if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) {
    return 'Secure Folder password must include at least one letter and one number.';
  }
  return null;
}

export function registerSecurityAndSecureFolderRoutes(
  app: Express,
  requireAuth: AuthMiddleware
): void {
  // =========================================================================
  // SESSION MANAGEMENT & ACTIVITY HEARTBEAT
  // =========================================================================

  // Read-only session inspection (NEVER counts as user activity)
  app.get('/api/auth/session', requireAuth, (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const evalRes = evaluateMainSessionInactivity(vault, req.authUser?.sessionId);
    if (!evalRes.valid) {
      return res.status(401).json({
        authenticated: false,
        error: evalRes.expiredByInactivity
          ? 'Session expired due to inactivity'
          : 'Session expired',
        code: evalRes.expiredByInactivity ? 'SESSION_INACTIVE_TIMEOUT' : 'SESSION_EXPIRED',
      });
    }

    return res.json({
      authenticated: true,
      sessionId: req.authUser?.sessionId || null,
      autoLogoutEnabled: vault.securityConfig.autoLogoutEnabled,
      timeoutMinutes: vault.securityConfig.inactivityTimeoutMinutes,
      warningEnabled: vault.securityConfig.warningEnabled,
      logoutOnBrowserClose: vault.securityConfig.logoutOnBrowserClose,
      lastActivityAt: evalRes.session?.lastActivityAt || null,
      expiresAt: evalRes.expiresAt,
      remainingSeconds: evalRes.remainingSeconds,
    });
  });

  // Explicit user-driven activity ping (extends backend inactivity deadline)
  app.post('/api/auth/activity', requireAuth, (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const evalRes = evaluateMainSessionInactivity(vault, req.authUser?.sessionId);
    if (!evalRes.valid) {
      return res.status(401).json({
        authenticated: false,
        error: 'Session expired due to inactivity',
        code: 'SESSION_INACTIVE_TIMEOUT',
      });
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const timeoutMs = vault.securityConfig.inactivityTimeoutMinutes * 60 * 1000;
    let expiresAt: string | null = null;
    let remainingSeconds: number | null = null;

    if (evalRes.session) {
      evalRes.session.lastActivityAt = nowIso;
      if (vault.securityConfig.autoLogoutEnabled) {
        expiresAt = new Date(nowMs + timeoutMs).toISOString();
        evalRes.session.inactivityExpiresAt = expiresAt;
        remainingSeconds = Math.floor(timeoutMs / 1000);
      } else {
        evalRes.session.inactivityExpiresAt = null;
      }
      saveVault(vault);
    }

    // Optionally extend Secure Folder inactivity timer ONLY when user is actively inside Secure Folder
    if (req.body?.touchSecureFolder === true) {
      verifySecureFolderSession(req, vault, true);
    }

    return res.json({
      authenticated: true,
      sessionId: req.authUser?.sessionId || null,
      autoLogoutEnabled: vault.securityConfig.autoLogoutEnabled,
      timeoutMinutes: vault.securityConfig.inactivityTimeoutMinutes,
      warningEnabled: vault.securityConfig.warningEnabled,
      logoutOnBrowserClose: vault.securityConfig.logoutOnBrowserClose,
      lastActivityAt: nowIso,
      expiresAt,
      remainingSeconds,
    });
  });

  // =========================================================================
  // SECURITY CONFIGURATION (Session Timeout + Secure Folder Timeout)
  // =========================================================================
  app.get('/api/security/config', requireAuth, (_req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    return res.json({ config: vault.securityConfig });
  });

  app.patch('/api/security/config', requireAuth, (req: AuthedRequest, res: Response) => {
    const parsed = z
      .object({
        autoLogoutEnabled: z.boolean().optional(),
        inactivityTimeoutMinutes: z
          .number()
          .int()
          .refine((n) => (ALLOWED_TIMEOUT_OPTIONS as readonly number[]).includes(n), {
            message: 'Timeout must be 5, 10, 15, 30, 45, or 60 minutes',
          })
          .optional(),
        warningEnabled: z.boolean().optional(),
        logoutOnBrowserClose: z.boolean().optional(),
        secureFolderTimeoutMinutes: z.number().int().min(1).max(60).optional(),
      })
      .safeParse(req.body);

    if (!parsed.success) {
      return res
        .status(400)
        .json({ error: parsed.error.issues[0]?.message || 'Invalid security configuration' });
    }

    const vault = loadVault();
    const d = parsed.data;
    if (d.autoLogoutEnabled !== undefined) {
      vault.securityConfig.autoLogoutEnabled = d.autoLogoutEnabled;
    }
    if (d.inactivityTimeoutMinutes !== undefined) {
      vault.securityConfig.inactivityTimeoutMinutes =
        d.inactivityTimeoutMinutes as 5 | 10 | 15 | 30 | 45 | 60;
    }
    if (d.warningEnabled !== undefined) {
      vault.securityConfig.warningEnabled = d.warningEnabled;
    }
    if (d.logoutOnBrowserClose !== undefined) {
      vault.securityConfig.logoutOnBrowserClose = d.logoutOnBrowserClose;
    }
    if (d.secureFolderTimeoutMinutes !== undefined) {
      vault.securityConfig.secureFolderTimeoutMinutes = d.secureFolderTimeoutMinutes;
      if (vault.secureFolderConfig) {
        vault.secureFolderConfig.timeoutMinutes = d.secureFolderTimeoutMinutes;
        vault.secureFolderConfig.updatedAt = new Date().toISOString();
      }
    }

    // Refresh current session deadline under the new timeout
    const nowMs = Date.now();
    if (req.authUser?.sessionId) {
      const sess = vault.refreshTokens.find(
        (t) => t.sessionId === req.authUser!.sessionId && !t.revokedAt
      );
      if (sess) {
        sess.lastActivityAt = new Date(nowMs).toISOString();
        sess.inactivityExpiresAt = vault.securityConfig.autoLogoutEnabled
          ? new Date(nowMs + vault.securityConfig.inactivityTimeoutMinutes * 60_000).toISOString()
          : null;
        sess.browserSessionOnly = vault.securityConfig.logoutOnBrowserClose;
      }
    }

    saveVault(vault);
    return res.json({ config: vault.securityConfig });
  });

  // =========================================================================
  // PASSWORD-PROTECTED SECURE FOLDER ENDPOINTS
  // =========================================================================
  app.get('/api/secure-folder/status', requireAuth, (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const root = ensureSecureFolderRoot(vault);
    const cfg = vault.secureFolderConfig;
    const sfSession = verifySecureFolderSession(req, vault, false);

    const timeoutMinutes =
      cfg?.timeoutMinutes || vault.securityConfig.secureFolderTimeoutMinutes || 5;
    let remainingSeconds: number | null = null;
    let expiresAt: string | null = null;

    if (sfSession) {
      const deadlineMs = Math.min(
        new Date(sfSession.expiresAt).getTime(),
        new Date(sfSession.lastActivityAt).getTime() + timeoutMinutes * 60_000
      );
      remainingSeconds = Math.max(0, Math.floor((deadlineMs - Date.now()) / 1000));
      expiresAt = new Date(deadlineMs).toISOString();
    }

    const lockedOutUntil =
      cfg?.lockedUntil && new Date(cfg.lockedUntil).getTime() > Date.now()
        ? cfg.lockedUntil
        : null;

    return res.json({
      folderId: root.id,
      configured: Boolean(cfg),
      unlocked: Boolean(sfSession),
      timeoutMinutes,
      remainingSeconds,
      expiresAt,
      lockedOutUntil,
      failedAttempts: lockedOutUntil ? cfg?.failedAttempts || 0 : 0,
    });
  });

  app.post('/api/secure-folder/setup', requireAuth, (req: AuthedRequest, res: Response) => {
    const parsed = z
      .object({
        password: z.string().min(1),
        confirmPassword: z.string().min(1),
      })
      .safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({ error: 'Password and confirmation are required' });
    }

    if (parsed.data.password !== parsed.data.confirmPassword) {
      return res.status(400).json({ error: 'Passwords do not match' });
    }

    const strengthError = validateStrongSecurePassword(parsed.data.password);
    if (strengthError) {
      return res.status(400).json({ error: strengthError });
    }

    const vault = loadVault();
    if (vault.secureFolderConfig) {
      return res.status(409).json({
        error: 'Secure Folder password is already configured. Use Change Password instead.',
      });
    }

    // Ensure Secure Folder password is distinct from the main vault password
    if (vault.user && verifyPassword(parsed.data.password, vault.user.passwordHash)) {
      return res.status(400).json({
        error: 'Secure Folder password must be different from your main Dafilemy login password.',
      });
    }

    const root = ensureSecureFolderRoot(vault);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const timeoutMinutes = vault.securityConfig.secureFolderTimeoutMinutes || 5;

    vault.secureFolderConfig = {
      id: crypto.randomUUID(),
      userId: req.authUser!.id,
      passwordHash: hashPassword(parsed.data.password),
      timeoutMinutes,
      failedAttempts: 0,
      lockedUntil: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    // Immediately grant an active session-bound unlock after initial setup
    const rawToken = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(nowMs + timeoutMinutes * 60_000).toISOString();
    vault.secureFolderSessions.push({
      id: crypto.randomUUID(),
      userId: req.authUser!.id,
      parentSessionId: req.authUser!.sessionId || crypto.randomUUID(),
      tokenHash: sha256Hex(rawToken),
      lastActivityAt: nowIso,
      expiresAt,
      revokedAt: null,
      createdAt: nowIso,
    });

    saveVault(vault);
    setSecureFolderCookie(res, rawToken, timeoutMinutes);

    return res.status(201).json({
      configured: true,
      unlocked: true,
      folderId: root.id,
      secureFolderToken: rawToken,
      timeoutMinutes,
      expiresAt,
      remainingSeconds: timeoutMinutes * 60,
    });
  });

  app.post('/api/secure-folder/unlock', requireAuth, (req: AuthedRequest, res: Response) => {
    const parsed = z.object({ password: z.string().min(1) }).safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Secure Folder password is required' });
    }

    const vault = loadVault();
    const root = ensureSecureFolderRoot(vault);
    const cfg = vault.secureFolderConfig;

    if (!cfg) {
      return res.status(400).json({
        error: 'Secure Folder password has not been set up yet.',
        code: 'SECURE_FOLDER_NOT_CONFIGURED',
      });
    }

    const nowMs = Date.now();
    if (cfg.lockedUntil && new Date(cfg.lockedUntil).getTime() > nowMs) {
      const waitSecs = Math.ceil((new Date(cfg.lockedUntil).getTime() - nowMs) / 1000);
      return res.status(429).json({
        error: `Too many failed attempts. Try again in ${waitSecs} seconds.`,
        code: 'SECURE_FOLDER_RATE_LIMITED',
        lockedOutUntil: cfg.lockedUntil,
      });
    }

    const valid = verifyPassword(parsed.data.password, cfg.passwordHash);
    if (!valid) {
      cfg.failedAttempts = (cfg.failedAttempts || 0) + 1;
      cfg.updatedAt = new Date(nowMs).toISOString();

      if (cfg.failedAttempts >= MAX_SECURE_FOLDER_FAILED_ATTEMPTS) {
        cfg.lockedUntil = new Date(nowMs + SECURE_FOLDER_LOCKOUT_MS).toISOString();
        saveVault(vault);
        return res.status(429).json({
          error: 'Too many incorrect password attempts. Secure Folder locked for 5 minutes.',
          code: 'SECURE_FOLDER_RATE_LIMITED',
          lockedOutUntil: cfg.lockedUntil,
          failedAttempts: cfg.failedAttempts,
        });
      }

      saveVault(vault);
      const remainingTries = MAX_SECURE_FOLDER_FAILED_ATTEMPTS - cfg.failedAttempts;
      return res.status(401).json({
        error: `Incorrect Secure Folder password (${remainingTries} ${
          remainingTries === 1 ? 'attempt' : 'attempts'
        } remaining).`,
        failedAttempts: cfg.failedAttempts,
      });
    }

    // Reset failed counters and issue fresh single-use session-bound Secure Folder token
    const nowIso = new Date(nowMs).toISOString();
    cfg.failedAttempts = 0;
    cfg.lockedUntil = null;
    cfg.updatedAt = nowIso;

    const timeoutMinutes = cfg.timeoutMinutes || vault.securityConfig.secureFolderTimeoutMinutes || 5;
    const rawToken = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(nowMs + timeoutMinutes * 60_000).toISOString();

    // Revoke previous Secure Folder tokens for this main session to prevent replay
    for (const s of vault.secureFolderSessions) {
      if (
        !s.revokedAt &&
        req.authUser?.sessionId &&
        s.parentSessionId === req.authUser.sessionId
      ) {
        s.revokedAt = nowIso;
      }
    }

    vault.secureFolderSessions.push({
      id: crypto.randomUUID(),
      userId: req.authUser!.id,
      parentSessionId: req.authUser!.sessionId || crypto.randomUUID(),
      tokenHash: sha256Hex(rawToken),
      lastActivityAt: nowIso,
      expiresAt,
      revokedAt: null,
      createdAt: nowIso,
    });

    saveVault(vault);
    setSecureFolderCookie(res, rawToken, timeoutMinutes);

    return res.json({
      unlocked: true,
      folderId: root.id,
      secureFolderToken: rawToken,
      timeoutMinutes,
      expiresAt,
      remainingSeconds: timeoutMinutes * 60,
    });
  });

  app.post('/api/secure-folder/lock', requireAuth, (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const nowIso = new Date().toISOString();
    const sfSession = verifySecureFolderSession(req, vault, false);
    if (sfSession) {
      sfSession.revokedAt = nowIso;
    }
    if (req.authUser?.sessionId) {
      for (const s of vault.secureFolderSessions) {
        if (!s.revokedAt && s.parentSessionId === req.authUser.sessionId) {
          s.revokedAt = nowIso;
        }
      }
    }
    saveVault(vault);
    clearSecureFolderCookie(res);
    return res.json({ unlocked: false });
  });

  app.post(
    '/api/secure-folder/change-password',
    requireAuth,
    (req: AuthedRequest, res: Response) => {
      const parsed = z
        .object({
          currentPassword: z.string().min(1),
          newPassword: z.string().min(1),
          confirmPassword: z.string().min(1),
        })
        .safeParse(req.body);

      if (!parsed.success) {
        return res.status(400).json({ error: 'All password fields are required' });
      }
      if (parsed.data.newPassword !== parsed.data.confirmPassword) {
        return res.status(400).json({ error: 'New passwords do not match' });
      }

      const strengthError = validateStrongSecurePassword(parsed.data.newPassword);
      if (strengthError) {
        return res.status(400).json({ error: strengthError });
      }

      const vault = loadVault();
      const cfg = vault.secureFolderConfig;
      if (!cfg) {
        return res.status(400).json({ error: 'Secure Folder password is not configured yet' });
      }

      if (!verifyPassword(parsed.data.currentPassword, cfg.passwordHash)) {
        return res.status(400).json({ error: 'Current Secure Folder password is incorrect' });
      }

      if (vault.user && verifyPassword(parsed.data.newPassword, vault.user.passwordHash)) {
        return res.status(400).json({
          error: 'Secure Folder password must be different from your main Dafilemy password.',
        });
      }

      const nowIso = new Date().toISOString();
      cfg.passwordHash = hashPassword(parsed.data.newPassword);
      cfg.failedAttempts = 0;
      cfg.lockedUntil = null;
      cfg.updatedAt = nowIso;

      // Revoke all existing Secure Folder sessions so user must re-unlock with new password
      for (const s of vault.secureFolderSessions) {
        if (!s.revokedAt) s.revokedAt = nowIso;
      }

      saveVault(vault);
      clearSecureFolderCookie(res);
      return res.json({
        message: 'Secure Folder password updated. Please unlock Secure Folder with your new password.',
        unlocked: false,
      });
    }
  );

  app.get('/api/secure-folder/files', requireAuth, (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const sfSession = verifySecureFolderSession(req, vault, true);
    if (!sfSession) {
      return res.status(403).json({
        error: 'Secure Folder is locked. Password verification required.',
        code: 'SECURE_FOLDER_LOCKED',
      });
    }

    const root = ensureSecureFolderRoot(vault);
    const secureFolderIds = getSecureTreeFolderIds(vault);
    const folderId = typeof req.query.folderId === 'string' ? req.query.folderId : root.id;
    const search = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';
    const category = typeof req.query.category === 'string' ? req.query.category.trim() : '';
    const sortBy = typeof req.query.sortBy === 'string' ? req.query.sortBy : 'createdAt';
    const sortOrder = req.query.sortOrder === 'asc' ? 'asc' : 'desc';

    if (folderId !== 'all-secure' && !isFolderInSecureTree(vault, folderId)) {
      return res.status(400).json({ error: 'Requested folder is not inside Secure Folder' });
    }

    const docExts = new Set(['pdf', 'md', 'mdx', 'txt', 'csv', 'json', 'xml']);
    const codeExts = new Set([
      'js', 'ts', 'jsx', 'tsx', 'py', 'c', 'cpp', 'java', 'go', 'rs', 'php', 'sql', 'sh', 'bash', 'html', 'css',
    ]);

    let files = vault.files.filter(
      (f) =>
        (f.storageStatus === 'ACTIVE' || f.storageStatus === 'ARCHIVED') &&
        f.folderId !== null &&
        (folderId === 'all-secure' ? secureFolderIds.has(f.folderId) : f.folderId === folderId)
    );

    if (category === 'image') {
      files = files.filter((f) => f.mimeType.startsWith('image/'));
    } else if (category === 'document') {
      files = files.filter((f) => docExts.has(f.extension.toLowerCase()));
    } else if (category === 'code') {
      files = files.filter((f) => codeExts.has(f.extension.toLowerCase()));
    } else if (category === 'media') {
      files = files.filter(
        (f) => f.mimeType.startsWith('audio/') || f.mimeType.startsWith('video/')
      );
    }

    if (search) {
      files = files.filter(
        (f) =>
          f.name.toLowerCase().includes(search) ||
          f.extension.toLowerCase().includes(search)
      );
    }

    const dir = sortOrder === 'asc' ? 1 : -1;
    files.sort((a, b) => {
      if (sortBy === 'name') return a.name.localeCompare(b.name) * dir;
      if (sortBy === 'size') return (a.size - b.size) * dir;
      if (sortBy === 'lastAccessedAt') return a.lastAccessedAt.localeCompare(b.lastAccessedAt) * dir;
      return a.createdAt.localeCompare(b.createdAt) * dir;
    });

    const subfolders = vault.folders
      .filter((f) => secureFolderIds.has(f.id))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((f) => ({
        ...f,
        isInsideSecure: true,
        locked: false,
        _count: {
          files: vault.files.filter(
            (file) =>
              file.folderId === f.id &&
              (file.storageStatus === 'ACTIVE' || file.storageStatus === 'ARCHIVED')
          ).length,
          children: vault.folders.filter((c) => c.parentId === f.id).length,
        },
      }));

    return res.json({
      folderId: folderId === 'all-secure' ? root.id : folderId,
      rootFolderId: root.id,
      subfolders,
      files: files.map((f) => ({
        ...f,
        _count: { notes: vault.notes.filter((n) => n.fileId === f.id).length },
      })),
    });
  });
}
