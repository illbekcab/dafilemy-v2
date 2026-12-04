import type { PrismaClient } from '@prisma/client';
import type { Context, Hono, Next } from 'hono';
import { z } from 'zod';
import type { SecurityConfig } from '../shared/types.ts';
import { hashPassword, sha256Hex, timingSafeEqualStrings, verifyPassword } from './crypto.ts';
import { fileMetadataSelect } from './cooling.ts';
import type { WorkerEnv, WorkerVariables } from './types.ts';

export const WORKER_SECURE_FOLDER_NAME = 'SECURE FOLDER';
export const ACCESS_COOKIE_NAME = 'dafilemy_access';
export const REFRESH_COOKIE_NAME = 'dafilemy_refresh';
export const SECURE_FOLDER_COOKIE_NAME = 'dafilemy_sf_session';

const ALLOWED_TIMEOUTS = [5, 10, 15, 30, 45, 60] as const;
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 5 * 60 * 1000;

type WorkerApp = Hono<{ Bindings: WorkerEnv; Variables: WorkerVariables }>;
type WorkerCtx = Context<{ Bindings: WorkerEnv; Variables: WorkerVariables }>;
type WorkerAuthMw = (c: WorkerCtx, next: Next) => Promise<Response | void>;

export function parseWorkerCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

export function appendWorkerCookie(c: WorkerCtx, cookieStr: string): void {
  c.header('Set-Cookie', cookieStr, { append: true });
}

export function setWorkerAuthCookies(
  c: WorkerCtx,
  accessToken: string,
  refreshToken: string,
  browserSessionOnly: boolean
): void {
  const attrs = 'HttpOnly; Secure; SameSite=None; Partitioned; Path=/';
  appendWorkerCookie(
    c,
    browserSessionOnly
      ? `${ACCESS_COOKIE_NAME}=${encodeURIComponent(accessToken)}; ${attrs}`
      : `${ACCESS_COOKIE_NAME}=${encodeURIComponent(accessToken)}; ${attrs}; Max-Age=900`
  );
  appendWorkerCookie(
    c,
    browserSessionOnly
      ? `${REFRESH_COOKIE_NAME}=${encodeURIComponent(refreshToken)}; ${attrs}`
      : `${REFRESH_COOKIE_NAME}=${encodeURIComponent(refreshToken)}; ${attrs}; Max-Age=${7 * 24 * 60 * 60}`
  );
}

export function clearWorkerAuthCookies(c: WorkerCtx): void {
  const attrs = 'HttpOnly; Secure; SameSite=None; Partitioned; Path=/; Max-Age=0';
  appendWorkerCookie(c, `${ACCESS_COOKIE_NAME}=; ${attrs}`);
  appendWorkerCookie(c, `${REFRESH_COOKIE_NAME}=; ${attrs}`);
  appendWorkerCookie(c, `${SECURE_FOLDER_COOKIE_NAME}=; ${attrs}`);
}

export function setWorkerSecureFolderCookie(
  c: WorkerCtx,
  token: string,
  timeoutMinutes: number
): void {
  const maxAge = Math.max(60, timeoutMinutes * 60);
  appendWorkerCookie(
    c,
    `${SECURE_FOLDER_COOKIE_NAME}=${encodeURIComponent(
      token
    )}; HttpOnly; Secure; SameSite=None; Partitioned; Path=/; Max-Age=${maxAge}`
  );
}

export function clearWorkerSecureFolderCookie(c: WorkerCtx): void {
  appendWorkerCookie(
    c,
    `${SECURE_FOLDER_COOKIE_NAME}=; HttpOnly; Secure; SameSite=None; Partitioned; Path=/; Max-Age=0`
  );
}

export async function getWorkerSecurityConfig(prisma: PrismaClient): Promise<SecurityConfig> {
  const rows = await prisma.systemConfig.findMany({
    where: {
      key: {
        in: [
          'autoLogoutEnabled',
          'inactivityTimeoutMinutes',
          'warningEnabled',
          'logoutOnBrowserClose',
          'secureFolderTimeoutMinutes',
        ],
      },
    },
  });
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const rawTimeout = Number(map.get('inactivityTimeoutMinutes'));
  const timeout = (ALLOWED_TIMEOUTS as readonly number[]).includes(rawTimeout)
    ? (rawTimeout as 5 | 10 | 15 | 30 | 45 | 60)
    : 15;
  const rawSfTimeout = Number(map.get('secureFolderTimeoutMinutes'));
  return {
    autoLogoutEnabled: map.get('autoLogoutEnabled') !== 'false',
    inactivityTimeoutMinutes: timeout,
    warningEnabled: map.get('warningEnabled') !== 'false',
    logoutOnBrowserClose: map.get('logoutOnBrowserClose') === 'true',
    secureFolderTimeoutMinutes:
      Number.isInteger(rawSfTimeout) && rawSfTimeout >= 1 && rawSfTimeout <= 60 ? rawSfTimeout : 5,
  };
}

export async function ensureWorkerSecureFolderRoot(prisma: PrismaClient) {
  let root = await prisma.folder.findFirst({ where: { isSecureRoot: true } });
  if (!root) {
    const existingByName = await prisma.folder.findFirst({
      where: { parentId: null, name: { equals: WORKER_SECURE_FOLDER_NAME, mode: 'insensitive' } },
    });
    if (existingByName) {
      root = await prisma.folder.update({
        where: { id: existingByName.id },
        data: { name: WORKER_SECURE_FOLDER_NAME, isSecureRoot: true },
      });
    } else {
      root = await prisma.folder.create({
        data: { name: WORKER_SECURE_FOLDER_NAME, parentId: null, isSecureRoot: true },
      });
    }
  }
  return root;
}

export async function isWorkerFolderInSecureTree(
  prisma: PrismaClient,
  folderId: string | null | undefined
): Promise<boolean> {
  if (!folderId) return false;
  let cursor: string | null = folderId;
  let guard = 0;
  while (cursor && guard < 100) {
    guard++;
    const folder: { id: string; parentId: string | null; isSecureRoot: boolean } | null =
      await prisma.folder.findUnique({
        where: { id: cursor },
        select: { id: true, parentId: true, isSecureRoot: true },
      });
    if (!folder) return false;
    if (folder.isSecureRoot) return true;
    cursor = folder.parentId;
  }
  return false;
}

export async function getWorkerSecureTreeFolderIds(prisma: PrismaClient): Promise<Set<string>> {
  const allFolders = await prisma.folder.findMany({
    select: { id: true, parentId: true, isSecureRoot: true },
  });
  const root = allFolders.find((f) => f.isSecureRoot);
  if (!root) return new Set();
  const ids = new Set<string>([root.id]);
  let added = true;
  while (added) {
    added = false;
    for (const f of allFolders) {
      if (f.parentId && ids.has(f.parentId) && !ids.has(f.id)) {
        ids.add(f.id);
        added = true;
      }
    }
  }
  return ids;
}

export async function evaluateWorkerMainSession(
  prisma: PrismaClient,
  sessionId: string | null | undefined
): Promise<{
  valid: boolean;
  expiredByInactivity?: boolean;
  remainingSeconds: number | null;
  expiresAt: string | null;
  lastActivityAt: string | null;
  config: SecurityConfig;
}> {
  const config = await getWorkerSecurityConfig(prisma);
  if (!sessionId) {
    return {
      valid: true,
      remainingSeconds: null,
      expiresAt: null,
      lastActivityAt: null,
      config,
    };
  }

  const session = await prisma.refreshToken.findFirst({
    where: { sessionId, revokedAt: null },
    orderBy: { createdAt: 'desc' },
  });

  if (!session) {
    return { valid: false, remainingSeconds: 0, expiresAt: null, lastActivityAt: null, config };
  }

  const nowMs = Date.now();
  if (session.expiresAt.getTime() <= nowMs) {
    await revokeWorkerSession(prisma, sessionId);
    return { valid: false, remainingSeconds: 0, expiresAt: null, lastActivityAt: null, config };
  }

  if (!config.autoLogoutEnabled) {
    return {
      valid: true,
      remainingSeconds: null,
      expiresAt: null,
      lastActivityAt: session.lastActivityAt.toISOString(),
      config,
    };
  }

  const timeoutMs = config.inactivityTimeoutMinutes * 60 * 1000;
  const deadlineMs = session.lastActivityAt.getTime() + timeoutMs;
  if (nowMs >= deadlineMs) {
    await revokeWorkerSession(prisma, sessionId);
    return {
      valid: false,
      expiredByInactivity: true,
      remainingSeconds: 0,
      expiresAt: null,
      lastActivityAt: null,
      config,
    };
  }

  return {
    valid: true,
    remainingSeconds: Math.max(0, Math.floor((deadlineMs - nowMs) / 1000)),
    expiresAt: new Date(deadlineMs).toISOString(),
    lastActivityAt: session.lastActivityAt.toISOString(),
    config,
  };
}

export async function revokeWorkerSession(
  prisma: PrismaClient,
  sessionId: string | null,
  revokeAllUserId?: string
): Promise<void> {
  const now = new Date();
  if (revokeAllUserId) {
    await prisma.refreshToken.updateMany({
      where: { userId: revokeAllUserId, revokedAt: null },
      data: { revokedAt: now },
    });
    await prisma.secureFolderSession.updateMany({
      where: { userId: revokeAllUserId, revokedAt: null },
      data: { revokedAt: now },
    });
    return;
  }
  if (!sessionId) return;
  await prisma.refreshToken.updateMany({
    where: { sessionId, revokedAt: null },
    data: { revokedAt: now },
  });
  await prisma.secureFolderSession.updateMany({
    where: { parentSessionId: sessionId, revokedAt: null },
    data: { revokedAt: now },
  });
}

export async function verifyWorkerSecureFolderSession(
  c: WorkerCtx,
  touchActivity = false
) {
  const authUser = c.get('authUser');
  if (!authUser) return null;

  const headerTok = c.req.header('x-secure-folder-token')?.trim();
  const cookies = parseWorkerCookies(c.req.header('cookie'));
  const rawToken = headerTok || cookies[SECURE_FOLDER_COOKIE_NAME] || null;
  if (!rawToken) return null;

  const prisma = c.get('prisma');
  const tokenHash = await sha256Hex(rawToken);
  const sfSession = await prisma.secureFolderSession.findUnique({ where: { tokenHash } });
  if (!sfSession || sfSession.revokedAt || sfSession.userId !== authUser.id) return null;
  if (authUser.sessionId && sfSession.parentSessionId !== authUser.sessionId) return null;

  const secCfg = await getWorkerSecurityConfig(prisma);
  const sfCfg = await prisma.secureFolderConfig.findUnique({ where: { userId: authUser.id } });
  const timeoutMinutes = sfCfg?.timeoutMinutes || secCfg.secureFolderTimeoutMinutes || 5;
  const timeoutMs = timeoutMinutes * 60_000;

  const nowMs = Date.now();
  const deadlineMs = Math.min(
    sfSession.expiresAt.getTime(),
    sfSession.lastActivityAt.getTime() + timeoutMs
  );
  if (nowMs >= deadlineMs) {
    await prisma.secureFolderSession.update({
      where: { id: sfSession.id },
      data: { revokedAt: new Date(nowMs) },
    });
    return null;
  }

  if (touchActivity) {
    await prisma.secureFolderSession.update({
      where: { id: sfSession.id },
      data: {
        lastActivityAt: new Date(nowMs),
        expiresAt: new Date(nowMs + timeoutMs),
      },
    });
  }

  return sfSession;
}

export async function verifyWorkerSecureFolderSessionById(
  prisma: PrismaClient,
  userId: string,
  sfSessionId: string
) {
  const sfSession = await prisma.secureFolderSession.findUnique({
    where: { id: sfSessionId },
  });
  if (!sfSession || sfSession.revokedAt || sfSession.userId !== userId) return null;
  const secCfg = await getWorkerSecurityConfig(prisma);
  const sfCfg = await prisma.secureFolderConfig.findUnique({ where: { userId } });
  const timeoutMinutes = sfCfg?.timeoutMinutes || secCfg.secureFolderTimeoutMinutes || 5;
  const deadlineMs = Math.min(
    sfSession.expiresAt.getTime(),
    sfSession.lastActivityAt.getTime() + timeoutMinutes * 60_000
  );
  if (Date.now() >= deadlineMs) {
    await prisma.secureFolderSession.update({
      where: { id: sfSession.id },
      data: { revokedAt: new Date() },
    });
    return null;
  }
  return sfSession;
}

function validateStrongPassword(pw: string): string | null {
  if (pw.length < 8) return 'Secure Folder password must be at least 8 characters.';
  if (pw.length > 128) return 'Secure Folder password cannot exceed 128 characters.';
  if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) {
    return 'Secure Folder password must include at least one letter and one number.';
  }
  return null;
}

function randomHexToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function registerWorkerSecurityRoutes(app: WorkerApp, requireAuth: WorkerAuthMw): void {
  // Read-only session inspection (does NOT count as user activity)
  app.get('/api/auth/session', requireAuth, async (c) => {
    const prisma = c.get('prisma');
    const authUser = c.get('authUser')!;
    const evalRes = await evaluateWorkerMainSession(prisma, authUser.sessionId);
    if (!evalRes.valid) {
      clearWorkerAuthCookies(c);
      return c.json(
        {
          authenticated: false,
          error: 'Session expired due to inactivity',
          code: 'SESSION_INACTIVE_TIMEOUT',
        },
        401
      );
    }

    return c.json({
      authenticated: true,
      sessionId: authUser.sessionId,
      autoLogoutEnabled: evalRes.config.autoLogoutEnabled,
      timeoutMinutes: evalRes.config.inactivityTimeoutMinutes,
      warningEnabled: evalRes.config.warningEnabled,
      logoutOnBrowserClose: evalRes.config.logoutOnBrowserClose,
      lastActivityAt: evalRes.lastActivityAt,
      expiresAt: evalRes.expiresAt,
      remainingSeconds: evalRes.remainingSeconds,
    });
  });

  // Explicit activity heartbeat
  app.post('/api/auth/activity', requireAuth, async (c) => {
    const prisma = c.get('prisma');
    const authUser = c.get('authUser')!;
    const body = (await c.req.json().catch(() => ({}))) as { touchSecureFolder?: boolean };
    const evalRes = await evaluateWorkerMainSession(prisma, authUser.sessionId);
    if (!evalRes.valid) {
      clearWorkerAuthCookies(c);
      return c.json(
        {
          authenticated: false,
          error: 'Session expired due to inactivity',
          code: 'SESSION_INACTIVE_TIMEOUT',
        },
        401
      );
    }

    const nowMs = Date.now();
    const now = new Date(nowMs);
    const timeoutMs = evalRes.config.inactivityTimeoutMinutes * 60_000;
    const expiresAt = evalRes.config.autoLogoutEnabled ? new Date(nowMs + timeoutMs) : null;

    if (authUser.sessionId) {
      await prisma.refreshToken.updateMany({
        where: { sessionId: authUser.sessionId, revokedAt: null },
        data: { lastActivityAt: now, inactivityExpiresAt: expiresAt },
      });
    }

    if (body.touchSecureFolder === true) {
      await verifyWorkerSecureFolderSession(c, true);
    }

    return c.json({
      authenticated: true,
      sessionId: authUser.sessionId,
      autoLogoutEnabled: evalRes.config.autoLogoutEnabled,
      timeoutMinutes: evalRes.config.inactivityTimeoutMinutes,
      warningEnabled: evalRes.config.warningEnabled,
      logoutOnBrowserClose: evalRes.config.logoutOnBrowserClose,
      lastActivityAt: now.toISOString(),
      expiresAt: expiresAt ? expiresAt.toISOString() : null,
      remainingSeconds: expiresAt ? Math.floor(timeoutMs / 1000) : null,
    });
  });

  // Security configuration
  app.get('/api/security/config', requireAuth, async (c) => {
    const config = await getWorkerSecurityConfig(c.get('prisma'));
    return c.json({ config });
  });

  app.patch('/api/security/config', requireAuth, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = z
      .object({
        autoLogoutEnabled: z.boolean().optional(),
        inactivityTimeoutMinutes: z
          .number()
          .int()
          .refine((n) => (ALLOWED_TIMEOUTS as readonly number[]).includes(n))
          .optional(),
        warningEnabled: z.boolean().optional(),
        logoutOnBrowserClose: z.boolean().optional(),
        secureFolderTimeoutMinutes: z.number().int().min(1).max(60).optional(),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'Invalid security configuration' }, 400);

    const prisma = c.get('prisma');
    const authUser = c.get('authUser')!;
    for (const [key, val] of Object.entries(parsed.data)) {
      if (val === undefined) continue;
      await prisma.systemConfig.upsert({
        where: { key },
        update: { value: String(val) },
        create: { key, value: String(val) },
      });
    }

    if (parsed.data.secureFolderTimeoutMinutes !== undefined) {
      await prisma.secureFolderConfig
        .updateMany({
          where: { userId: authUser.id },
          data: { timeoutMinutes: parsed.data.secureFolderTimeoutMinutes },
        })
        .catch(() => {});
    }

    const config = await getWorkerSecurityConfig(prisma);
    return c.json({ config });
  });

  // Secure Folder endpoints
  app.get('/api/secure-folder/status', requireAuth, async (c) => {
    const prisma = c.get('prisma');
    const authUser = c.get('authUser')!;
    const root = await ensureWorkerSecureFolderRoot(prisma);
    const cfg = await prisma.secureFolderConfig.findUnique({ where: { userId: authUser.id } });
    const secCfg = await getWorkerSecurityConfig(prisma);
    const sfSession = await verifyWorkerSecureFolderSession(c, false);

    const timeoutMinutes = cfg?.timeoutMinutes || secCfg.secureFolderTimeoutMinutes || 5;
    let remainingSeconds: number | null = null;
    let expiresAt: string | null = null;
    if (sfSession) {
      const deadlineMs = Math.min(
        sfSession.expiresAt.getTime(),
        sfSession.lastActivityAt.getTime() + timeoutMinutes * 60_000
      );
      remainingSeconds = Math.max(0, Math.floor((deadlineMs - Date.now()) / 1000));
      expiresAt = new Date(deadlineMs).toISOString();
    }

    const lockedOutUntil =
      cfg?.lockedUntil && cfg.lockedUntil.getTime() > Date.now()
        ? cfg.lockedUntil.toISOString()
        : null;

    return c.json({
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

  app.post('/api/secure-folder/setup', requireAuth, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = z
      .object({ password: z.string().min(1), confirmPassword: z.string().min(1) })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'Password and confirmation are required' }, 400);
    if (parsed.data.password !== parsed.data.confirmPassword) {
      return c.json({ error: 'Passwords do not match' }, 400);
    }
    const err = validateStrongPassword(parsed.data.password);
    if (err) return c.json({ error: err }, 400);

    const prisma = c.get('prisma');
    const authUser = c.get('authUser')!;
    const existing = await prisma.secureFolderConfig.findUnique({ where: { userId: authUser.id } });
    if (existing) return c.json({ error: 'Secure Folder password is already configured' }, 409);

    const envMasterPw = c.env.MASTER_PASSWORD?.trim();
    const user = await prisma.user.findUnique({ where: { id: authUser.id } });
    const matchesMain =
      (envMasterPw && timingSafeEqualStrings(parsed.data.password, envMasterPw)) ||
      (user && (await verifyPassword(parsed.data.password, user.passwordHash)));
    if (matchesMain) {
      return c.json(
        { error: 'Secure Folder password must be different from your main Dafilemy password.' },
        400
      );
    }

    const root = await ensureWorkerSecureFolderRoot(prisma);
    const secCfg = await getWorkerSecurityConfig(prisma);
    const timeoutMinutes = secCfg.secureFolderTimeoutMinutes || 5;

    await prisma.secureFolderConfig.create({
      data: {
        userId: authUser.id,
        passwordHash: await hashPassword(parsed.data.password),
        timeoutMinutes,
      },
    });

    const rawToken = randomHexToken();
    const expiresAt = new Date(Date.now() + timeoutMinutes * 60_000);
    await prisma.secureFolderSession.create({
      data: {
        userId: authUser.id,
        parentSessionId: authUser.sessionId || crypto.randomUUID(),
        tokenHash: await sha256Hex(rawToken),
        expiresAt,
      },
    });

    setWorkerSecureFolderCookie(c, rawToken, timeoutMinutes);
    return c.json(
      {
        configured: true,
        unlocked: true,
        folderId: root.id,
        secureFolderToken: rawToken,
        timeoutMinutes,
        expiresAt: expiresAt.toISOString(),
        remainingSeconds: timeoutMinutes * 60,
      },
      201
    );
  });

  app.post('/api/secure-folder/unlock', requireAuth, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = z.object({ password: z.string().min(1) }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'Password is required' }, 400);

    const prisma = c.get('prisma');
    const authUser = c.get('authUser')!;
    const root = await ensureWorkerSecureFolderRoot(prisma);
    const cfg = await prisma.secureFolderConfig.findUnique({ where: { userId: authUser.id } });
    if (!cfg) {
      return c.json(
        { error: 'Secure Folder password has not been set up yet.', code: 'SECURE_FOLDER_NOT_CONFIGURED' },
        400
      );
    }

    const nowMs = Date.now();
    if (cfg.lockedUntil && cfg.lockedUntil.getTime() > nowMs) {
      const waitSecs = Math.ceil((cfg.lockedUntil.getTime() - nowMs) / 1000);
      return c.json(
        {
          error: `Too many failed attempts. Try again in ${waitSecs} seconds.`,
          code: 'SECURE_FOLDER_RATE_LIMITED',
          lockedOutUntil: cfg.lockedUntil.toISOString(),
        },
        429
      );
    }

    const valid = await verifyPassword(parsed.data.password, cfg.passwordHash);
    if (!valid) {
      const nextFails = cfg.failedAttempts + 1;
      const lockedUntil = nextFails >= MAX_FAILED_ATTEMPTS ? new Date(nowMs + LOCKOUT_MS) : null;
      await prisma.secureFolderConfig.update({
        where: { id: cfg.id },
        data: { failedAttempts: nextFails, lockedUntil },
      });
      if (lockedUntil) {
        return c.json(
          {
            error: 'Too many incorrect password attempts. Secure Folder locked for 5 minutes.',
            code: 'SECURE_FOLDER_RATE_LIMITED',
            lockedOutUntil: lockedUntil.toISOString(),
            failedAttempts: nextFails,
          },
          429
        );
      }
      return c.json(
        {
          error: `Incorrect Secure Folder password (${MAX_FAILED_ATTEMPTS - nextFails} attempts remaining).`,
          failedAttempts: nextFails,
        },
        401
      );
    }

    await prisma.secureFolderConfig.update({
      where: { id: cfg.id },
      data: { failedAttempts: 0, lockedUntil: null },
    });

    if (authUser.sessionId) {
      await prisma.secureFolderSession.updateMany({
        where: { parentSessionId: authUser.sessionId, revokedAt: null },
        data: { revokedAt: new Date(nowMs) },
      });
    }

    const timeoutMinutes = cfg.timeoutMinutes || 5;
    const rawToken = randomHexToken();
    const expiresAt = new Date(nowMs + timeoutMinutes * 60_000);
    await prisma.secureFolderSession.create({
      data: {
        userId: authUser.id,
        parentSessionId: authUser.sessionId || crypto.randomUUID(),
        tokenHash: await sha256Hex(rawToken),
        expiresAt,
      },
    });

    setWorkerSecureFolderCookie(c, rawToken, timeoutMinutes);
    return c.json({
      unlocked: true,
      folderId: root.id,
      secureFolderToken: rawToken,
      timeoutMinutes,
      expiresAt: expiresAt.toISOString(),
      remainingSeconds: timeoutMinutes * 60,
    });
  });

  app.post('/api/secure-folder/lock', requireAuth, async (c) => {
    const prisma = c.get('prisma');
    const authUser = c.get('authUser')!;
    const now = new Date();
    if (authUser.sessionId) {
      await prisma.secureFolderSession.updateMany({
        where: { parentSessionId: authUser.sessionId, revokedAt: null },
        data: { revokedAt: now },
      });
    } else {
      await prisma.secureFolderSession.updateMany({
        where: { userId: authUser.id, revokedAt: null },
        data: { revokedAt: now },
      });
    }
    clearWorkerSecureFolderCookie(c);
    return c.json({ unlocked: false });
  });

  app.post('/api/secure-folder/change-password', requireAuth, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = z
      .object({
        currentPassword: z.string().min(1),
        newPassword: z.string().min(1),
        confirmPassword: z.string().min(1),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'All password fields are required' }, 400);
    if (parsed.data.newPassword !== parsed.data.confirmPassword) {
      return c.json({ error: 'New passwords do not match' }, 400);
    }
    const err = validateStrongPassword(parsed.data.newPassword);
    if (err) return c.json({ error: err }, 400);

    const prisma = c.get('prisma');
    const authUser = c.get('authUser')!;
    const cfg = await prisma.secureFolderConfig.findUnique({ where: { userId: authUser.id } });
    if (!cfg) return c.json({ error: 'Secure Folder password is not configured yet' }, 400);
    if (!(await verifyPassword(parsed.data.currentPassword, cfg.passwordHash))) {
      return c.json({ error: 'Current Secure Folder password is incorrect' }, 400);
    }
    const envMasterPw = c.env.MASTER_PASSWORD?.trim();
    const user = await prisma.user.findUnique({ where: { id: authUser.id } });
    const matchesMain =
      (envMasterPw && timingSafeEqualStrings(parsed.data.newPassword, envMasterPw)) ||
      (user && (await verifyPassword(parsed.data.newPassword, user.passwordHash)));
    if (matchesMain) {
      return c.json(
        { error: 'Secure Folder password must be different from your main Dafilemy password.' },
        400
      );
    }

    await prisma.secureFolderConfig.update({
      where: { id: cfg.id },
      data: {
        passwordHash: await hashPassword(parsed.data.newPassword),
        failedAttempts: 0,
        lockedUntil: null,
      },
    });
    await prisma.secureFolderSession.updateMany({
      where: { userId: authUser.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    clearWorkerSecureFolderCookie(c);
    return c.json({
      message: 'Secure Folder password updated. Please unlock Secure Folder with your new password.',
      unlocked: false,
    });
  });

  app.get('/api/secure-folder/files', requireAuth, async (c) => {
    const sfSession = await verifyWorkerSecureFolderSession(c, true);
    if (!sfSession) {
      return c.json(
        { error: 'Secure Folder is locked. Password verification required.', code: 'SECURE_FOLDER_LOCKED' },
        403
      );
    }

    const prisma = c.get('prisma');
    const root = await ensureWorkerSecureFolderRoot(prisma);
    const secureIds = await getWorkerSecureTreeFolderIds(prisma);
    const folderId = c.req.query('folderId') || root.id;
    if (folderId !== 'all-secure' && !secureIds.has(folderId)) {
      return c.json({ error: 'Requested folder is not inside Secure Folder' }, 400);
    }

    const search = (c.req.query('search') || '').trim();
    const sortBy = c.req.query('sortBy') || 'createdAt';
    const sortOrder = c.req.query('sortOrder') === 'asc' ? 'asc' : 'desc';

    const whereClause: Record<string, unknown> = {
      storageStatus: { in: ['ACTIVE', 'ARCHIVED'] },
      folderId: folderId === 'all-secure' ? { in: Array.from(secureIds) } : folderId,
    };
    if (search) {
      whereClause.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { extension: { contains: search, mode: 'insensitive' } },
      ];
    }

    const orderByMap: Record<string, unknown> = {
      name: { name: sortOrder },
      size: { size: sortOrder },
      lastAccessedAt: { lastAccessedAt: sortOrder },
      createdAt: { createdAt: sortOrder },
    };

    const [files, subfolders] = await Promise.all([
      prisma.file.findMany({
        where: whereClause,
        select: fileMetadataSelect,
        orderBy: (orderByMap[sortBy] || { createdAt: sortOrder }) as Record<string, 'asc' | 'desc'>,
      }),
      prisma.folder.findMany({
        where: { id: { in: Array.from(secureIds) } },
        orderBy: { name: 'asc' },
        include: {
          _count: {
            select: {
              files: { where: { storageStatus: { in: ['ACTIVE', 'ARCHIVED'] } } },
              children: true,
            },
          },
        },
      }),
    ]);

    return c.json({
      folderId: folderId === 'all-secure' ? root.id : folderId,
      rootFolderId: root.id,
      subfolders: subfolders.map((f) => ({ ...f, isInsideSecure: true, locked: false })),
      files,
    });
  });
}
