import { Hono, type Context, type Next } from 'hono';
import { z } from 'zod';
import {
  determineCloudinaryResourceType,
  getCanonicalMimeType,
  normalizeExtension,
} from '../shared/fileTypes.ts';
import type { CoolingTier } from '../shared/types.ts';
import {
  deleteWorkerCloudinaryAsset,
  fetchWorkerCloudinaryUsage,
  generateWorkerSignedDeliveryUrl,
  generateWorkerUploadSignature,
  getWorkerCloudinaryConfig,
  verifyWorkerCloudinarySignature,
} from './cloudinary.ts';
import {
  fileMetadataSelect,
  getWorkerCoolingConfig,
  offloadPrismaFileToCloudinary,
  runPostgresCoolingOffloadPass,
  warmPrismaFileToPostgresHot,
} from './cooling.ts';
import {
  hashPassword,
  sha256Hex,
  signJwt,
  timingSafeEqualStrings,
  verifyJwt,
  verifyPassword,
} from './crypto.ts';
import { createWorkerPrismaClient } from './db.ts';
import { registerWorkerNotesRoutes } from './notesRoutes.ts';
import {
  ACCESS_COOKIE_NAME,
  REFRESH_COOKIE_NAME,
  WORKER_SECURE_FOLDER_NAME,
  clearWorkerAuthCookies,
  ensureWorkerSecureFolderRoot,
  evaluateWorkerMainSession,
  getWorkerSecureTreeFolderIds,
  getWorkerSecurityConfig,
  isWorkerFolderInSecureTree,
  parseWorkerCookies,
  registerWorkerSecurityRoutes,
  revokeWorkerSession,
  setWorkerAuthCookies,
  verifyWorkerSecureFolderSession,
  verifyWorkerSecureFolderSessionById,
} from './securityRoutes.ts';
import type {
  WorkerEnv,
  WorkerExecutionContext,
  WorkerScheduledController,
  WorkerVariables,
} from './types.ts';

const ACCESS_TOKEN_TTL = 15 * 60; // 15 minutes
const REFRESH_TOKEN_TTL = 7 * 24 * 60 * 60; // 7 days
const STREAM_TOKEN_TTL = 10 * 60; // 10 minutes

const app = new Hono<{ Bindings: WorkerEnv; Variables: WorkerVariables }>();

function safeContentDispositionFilename(name: string): string {
  const clean = name.replace(/[\r\n"\\]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()]/g, (c) => `%${c.charCodeAt(0).toString(16)}`);
  return `filename="${clean}"; filename*=UTF-8''${encoded}`;
}

function extractBearerToken(c: Context<{ Bindings: WorkerEnv; Variables: WorkerVariables }>): string | null {
  const header = c.req.header('authorization');
  if (header && header.startsWith('Bearer ')) {
    return header.slice(7).trim();
  }
  const cookies = parseWorkerCookies(c.req.header('cookie'));
  if (cookies[ACCESS_COOKIE_NAME]) {
    return cookies[ACCESS_COOKIE_NAME];
  }
  return null;
}

function parseAllowedOrigins(env: WorkerEnv): string[] {
  if (!env.ALLOWED_ORIGINS) return [];
  return env.ALLOWED_ORIGINS.split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

function isOriginAllowed(origin: string, reqUrl: string, allowedOrigins: string[]): boolean {
  const cleanOrigin = origin.trim().replace(/\/+$/, '');
  try {
    const reqOrigin = new URL(reqUrl).origin;
    if (cleanOrigin === reqOrigin) return true;
  } catch {
    // ignore
  }
  return allowedOrigins.includes(cleanOrigin);
}

function isWorkerCsrfSafeForMutation(
  c: Context<{ Bindings: WorkerEnv; Variables: WorkerVariables }>,
  allowedOrigins: string[]
): boolean {
  const authHeader = c.req.header('authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) return true;
  if (c.req.header('x-requested-with')) return true;
  const origin = c.req.header('origin');
  if (!origin) return false;
  return isOriginAllowed(origin, c.req.url, allowedOrigins);
}

// Security headers, allowlist-only CORS, CSRF protection & per-request Prisma Neon client initialization
app.use('/api/*', async (c, next) => {
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (c.req.url.startsWith('https://')) {
    c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  if (c.req.path.startsWith('/api/auth/') || c.req.path.startsWith('/api/secure-folder/')) {
    c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
    c.header('Pragma', 'no-cache');
  }

  const allowedOrigins = parseAllowedOrigins(c.env);
  const origin = c.req.header('origin');
  if (origin && isOriginAllowed(origin, c.req.url, allowedOrigins)) {
    c.header('Access-Control-Allow-Origin', origin);
    c.header('Access-Control-Allow-Credentials', 'true');
    c.header('Vary', 'Origin');
  }

  if (c.req.method === 'OPTIONS') {
    if (!origin || !isOriginAllowed(origin, c.req.url, allowedOrigins)) {
      return c.text('Forbidden origin', 403);
    }
    c.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    c.header(
      'Access-Control-Allow-Headers',
      'Authorization, Content-Type, X-Requested-With, X-Secure-Folder-Token'
    );
    c.header('Access-Control-Max-Age', '600');
    return c.body(null, 204);
  }

  const method = c.req.method.toUpperCase();
  if (
    (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') &&
    !isWorkerCsrfSafeForMutation(c, allowedOrigins)
  ) {
    return c.json({ error: 'Cross-site request blocked by CSRF protection' }, 403);
  }

  if (c.req.path === '/api/health') {
    return next();
  }

  if (!c.env.DATABASE_URL) {
    return c.json({ error: 'DATABASE_URL secret is not configured on this Worker' }, 503);
  }
  if (
    !c.env.JWT_SECRET ||
    c.env.JWT_SECRET.trim().length < 16 ||
    !c.env.JWT_REFRESH_SECRET ||
    c.env.JWT_REFRESH_SECRET.trim().length < 16
  ) {
    return c.json(
      { error: 'JWT_SECRET and JWT_REFRESH_SECRET Worker secrets must be configured (min 16 chars).' },
      503
    );
  }

  const prisma = createWorkerPrismaClient(c.env.DATABASE_URL);
  c.set('prisma', prisma);
  try {
    await next();
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
});

async function requireAuth(
  c: Context<{ Bindings: WorkerEnv; Variables: WorkerVariables }>,
  next: Next
) {
  const token = extractBearerToken(c);
  if (!token) return c.json({ error: 'Authentication required' }, 401);

  const payload = await verifyJwt(token, c.env.JWT_SECRET);
  if (!payload || payload.type !== 'access') {
    return c.json({ error: 'Invalid or expired access token' }, 401);
  }

  const prisma = c.get('prisma');
  const user = await prisma.user.findUnique({ where: { id: payload.sub } });
  if (!user || user.tokenVersion !== payload.tv) {
    return c.json({ error: 'Session has been revoked' }, 401);
  }

  const sessionId = typeof payload.sid === 'string' ? payload.sid : null;
  const evalRes = await evaluateWorkerMainSession(prisma, sessionId);
  if (!evalRes.valid) {
    clearWorkerAuthCookies(c);
    return c.json(
      {
        error: evalRes.expiredByInactivity
          ? 'Session expired due to inactivity. Please log in again.'
          : 'Session has expired or been revoked.',
        code: evalRes.expiredByInactivity ? 'SESSION_INACTIVE_TIMEOUT' : 'SESSION_REVOKED',
      },
      401
    );
  }

  c.set('authUser', { id: user.id, tokenVersion: user.tokenVersion, sessionId });
  await next();
}

async function requireAuthOrStreamToken(
  c: Context<{ Bindings: WorkerEnv; Variables: WorkerVariables }>,
  next: Next
) {
  const fileId = c.req.param('id');
  const token = extractBearerToken(c) || c.req.query('token') || null;
  if (!token) return c.json({ error: 'Authentication required' }, 401);

  const payload = await verifyJwt(token, c.env.JWT_SECRET);
  if (!payload) return c.json({ error: 'Invalid or expired token' }, 401);
  if (payload.type === 'stream' && payload.fid !== fileId) {
    return c.json({ error: 'Stream token does not match requested file' }, 403);
  }
  if (payload.type !== 'access' && payload.type !== 'stream') {
    return c.json({ error: 'Invalid token type' }, 401);
  }

  const prisma = c.get('prisma');
  const user = await prisma.user.findUnique({ where: { id: payload.sub } });
  if (!user || user.tokenVersion !== payload.tv) {
    return c.json({ error: 'Session has been revoked' }, 401);
  }

  const sessionId = typeof payload.sid === 'string' ? payload.sid : null;
  const evalRes = await evaluateWorkerMainSession(prisma, sessionId);
  if (!evalRes.valid) {
    clearWorkerAuthCookies(c);
    return c.json(
      {
        error: 'Session expired due to inactivity.',
        code: 'SESSION_INACTIVE_TIMEOUT',
      },
      401
    );
  }

  c.set('authUser', { id: user.id, tokenVersion: user.tokenVersion, sessionId });
  c.set('streamSfSessionId', typeof payload.sfSid === 'string' ? payload.sfSid : null);
  await next();
}

async function issueSessionTokens(
  c: Context<{ Bindings: WorkerEnv; Variables: WorkerVariables }>,
  userId: string,
  tokenVersion: number,
  existingSessionId?: string,
  preservedActivity?: { lastActivityAt: Date; inactivityExpiresAt: Date | null }
) {
  const prisma = c.get('prisma');
  const secCfg = await getWorkerSecurityConfig(prisma);
  const sessionId = existingSessionId || crypto.randomUUID();
  const nowMs = Date.now();
  const now = new Date(nowMs);
  const lastActivityAt = preservedActivity ? preservedActivity.lastActivityAt : now;
  const inactivityExpiresAt = preservedActivity
    ? preservedActivity.inactivityExpiresAt
    : secCfg.autoLogoutEnabled
      ? new Date(nowMs + secCfg.inactivityTimeoutMinutes * 60_000)
      : null;

  const accessToken = await signJwt(
    { sub: userId, tv: tokenVersion, type: 'access', sid: sessionId },
    c.env.JWT_SECRET,
    ACCESS_TOKEN_TTL
  );
  const refreshToken = await signJwt(
    { sub: userId, tv: tokenVersion, type: 'refresh', jti: crypto.randomUUID(), sid: sessionId },
    c.env.JWT_REFRESH_SECRET,
    REFRESH_TOKEN_TTL
  );

  await prisma.refreshToken.create({
    data: {
      userId,
      sessionId,
      tokenHash: await sha256Hex(refreshToken),
      expiresAt: new Date(nowMs + REFRESH_TOKEN_TTL * 1000),
      lastActivityAt,
      inactivityExpiresAt,
      browserSessionOnly: secCfg.logoutOnBrowserClose,
    },
  });

  setWorkerAuthCookies(c, accessToken, refreshToken, secCfg.logoutOnBrowserClose);
  return { accessToken, refreshToken, sessionId };
}

async function ensureEnvMasterUser(
  c: Context<{ Bindings: WorkerEnv; Variables: WorkerVariables }>
) {
  const envPw = c.env.MASTER_PASSWORD?.trim();
  if (!envPw) return;
  const prisma = c.get('prisma');
  const existing = await prisma.user.findFirst();
  if (!existing) {
    await prisma.user.create({
      data: { passwordHash: await hashPassword(envPw) },
    });
  }
}

// =========================================================================
// HEALTH
// =========================================================================
app.get('/api/health', async (c) => {
  const cloudCfg = getWorkerCloudinaryConfig(c.env);
  return c.json({
    status: 'healthy',
    runtime: 'cloudflare-workers',
    database: 'postgres-prisma',
    storage: cloudCfg ? 'postgres-hot+cloudinary-cold' : 'postgres-hot',
    timestamp: new Date().toISOString(),
  });
});

// =========================================================================
// AUTH ROUTES
// =========================================================================
app.get('/api/auth/status', async (c) => {
  await ensureEnvMasterUser(c);
  const prisma = c.get('prisma');
  const user = await prisma.user.findFirst();
  const initialized = Boolean(user);
  const envManaged = Boolean(c.env.MASTER_PASSWORD?.trim());

  let authenticated = false;
  const token = extractBearerToken(c);
  if (token && user) {
    const payload = await verifyJwt(token, c.env.JWT_SECRET);
    if (
      payload &&
      payload.type === 'access' &&
      payload.sub === user.id &&
      payload.tv === user.tokenVersion
    ) {
      const sid = typeof payload.sid === 'string' ? payload.sid : null;
      const evalRes = await evaluateWorkerMainSession(prisma, sid);
      authenticated = evalRes.valid;
    }
  }
  return c.json({ initialized, authenticated, envManaged });
});

app.post('/api/auth/initialize', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parsed = z
    .object({
      password: z.string().min(8, 'Master password must be at least 8 characters').max(128),
    })
    .safeParse(body);

  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || 'Invalid password' }, 400);
  }
  if (c.env.MASTER_PASSWORD?.trim()) {
    return c.json(
      { error: 'Master password is managed by MASTER_PASSWORD Worker secret.' },
      409
    );
  }

  const prisma = c.get('prisma');
  const existing = await prisma.user.findFirst();
  if (existing) return c.json({ error: 'Workspace is already initialized' }, 409);

  const user = await prisma.user.create({
    data: { passwordHash: await hashPassword(parsed.data.password) },
  });

  const tokens = await issueSessionTokens(c, user.id, user.tokenVersion);
  return c.json({ authenticated: true, ...tokens }, 201);
});

app.post('/api/auth/login', async (c) => {
  await ensureEnvMasterUser(c);
  const body = await c.req.json().catch(() => ({}));
  const parsed = z.object({ password: z.string().min(1).max(256) }).safeParse(body);
  if (!parsed.success) return c.json({ error: 'Password is required' }, 400);

  const prisma = c.get('prisma');
  const user = await prisma.user.findFirst();
  if (!user) return c.json({ error: 'Workspace not initialized yet' }, 400);

  // DB-backed brute-force protection across distributed Worker isolates
  const nowMs = Date.now();
  const throttleRows = await prisma.systemConfig.findMany({
    where: { key: { in: ['authLoginFailedAttempts', 'authLoginLockedUntil'] } },
  });
  const throttleMap = new Map(throttleRows.map((r) => [r.key, r.value]));
  const lockedUntilMs = Number(throttleMap.get('authLoginLockedUntil') || '0');
  if (lockedUntilMs > nowMs) {
    const waitSecs = Math.ceil((lockedUntilMs - nowMs) / 1000);
    return c.json(
      { error: `Too many failed login attempts. Try again in ${waitSecs} seconds.` },
      429
    );
  }

  const envPw = c.env.MASTER_PASSWORD?.trim();
  const valid = envPw
    ? timingSafeEqualStrings(parsed.data.password, envPw)
    : await verifyPassword(parsed.data.password, user.passwordHash);

  if (!valid) {
    const prevFails = lockedUntilMs > 0 ? 0 : Number(throttleMap.get('authLoginFailedAttempts') || '0');
    const nextFails = prevFails + 1;
    const nextLockUntil = nextFails >= 5 ? nowMs + 5 * 60_000 : 0;
    await prisma.systemConfig.upsert({
      where: { key: 'authLoginFailedAttempts' },
      update: { value: String(nextFails) },
      create: { key: 'authLoginFailedAttempts', value: String(nextFails) },
    });
    await prisma.systemConfig.upsert({
      where: { key: 'authLoginLockedUntil' },
      update: { value: String(nextLockUntil) },
      create: { key: 'authLoginLockedUntil', value: String(nextLockUntil) },
    });
    if (nextLockUntil > 0) {
      return c.json(
        { error: 'Too many failed login attempts. Vault login temporarily locked for 5 minutes.' },
        429
      );
    }
    return c.json({ error: 'Invalid master password' }, 401);
  }

  await prisma.systemConfig.deleteMany({
    where: { key: { in: ['authLoginFailedAttempts', 'authLoginLockedUntil'] } },
  });

  await ensureWorkerSecureFolderRoot(prisma);
  const tokens = await issueSessionTokens(c, user.id, user.tokenVersion);
  return c.json({ authenticated: true, ...tokens });
});

app.post('/api/auth/refresh', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { refreshToken?: string };
  const cookies = parseWorkerCookies(c.req.header('cookie'));
  const rawRefresh =
    typeof body.refreshToken === 'string' && body.refreshToken.length > 0
      ? body.refreshToken
      : cookies[REFRESH_COOKIE_NAME] || '';
  if (!rawRefresh) return c.json({ error: 'Refresh token missing' }, 401);

  const payload = await verifyJwt(rawRefresh, c.env.JWT_REFRESH_SECRET);
  if (!payload || payload.type !== 'refresh') {
    clearWorkerAuthCookies(c);
    return c.json({ error: 'Invalid refresh token' }, 401);
  }

  const prisma = c.get('prisma');
  const tokenHash = await sha256Hex(rawRefresh);
  const stored = await prisma.refreshToken.findUnique({
    where: { tokenHash },
    include: { user: true },
  });

  if (
    !stored ||
    stored.revokedAt !== null ||
    stored.expiresAt.getTime() < Date.now() ||
    stored.user.tokenVersion !== payload.tv
  ) {
    clearWorkerAuthCookies(c);
    return c.json({ error: 'Refresh token expired or revoked' }, 401);
  }

  const evalRes = await evaluateWorkerMainSession(prisma, stored.sessionId);
  if (!evalRes.valid) {
    clearWorkerAuthCookies(c);
    return c.json(
      {
        error: 'Session expired due to inactivity. Please log in again.',
        code: 'SESSION_INACTIVE_TIMEOUT',
      },
      401
    );
  }

  await prisma.refreshToken.update({
    where: { id: stored.id },
    data: { revokedAt: new Date() },
  });

  // Preserve original lastActivityAt so silent token refresh never extends an idle session
  const tokens = await issueSessionTokens(
    c,
    stored.user.id,
    stored.user.tokenVersion,
    stored.sessionId ?? undefined,
    {
      lastActivityAt: stored.lastActivityAt,
      inactivityExpiresAt: stored.inactivityExpiresAt,
    }
  );
  return c.json({ authenticated: true, ...tokens });
});

app.post('/api/auth/logout', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { refreshToken?: string };
  const cookies = parseWorkerCookies(c.req.header('cookie'));
  const rawRefresh =
    typeof body.refreshToken === 'string' && body.refreshToken.length > 0
      ? body.refreshToken
      : cookies[REFRESH_COOKIE_NAME] || '';
  const prisma = c.get('prisma');

  if (rawRefresh) {
    const tokenHash = await sha256Hex(rawRefresh);
    const stored = await prisma.refreshToken.findUnique({ where: { tokenHash } });
    if (stored) {
      await revokeWorkerSession(prisma, stored.sessionId);
    }
  } else {
    const accessTok = extractBearerToken(c);
    if (accessTok) {
      const payload = await verifyJwt(accessTok, c.env.JWT_SECRET);
      if (payload && typeof payload.sid === 'string') {
        await revokeWorkerSession(prisma, payload.sid);
      }
    }
  }
  clearWorkerAuthCookies(c);
  return c.json({ authenticated: false });
});

app.post('/api/auth/change-password', requireAuth, async (c) => {
  if (c.env.MASTER_PASSWORD?.trim()) {
    return c.json(
      { error: 'Master password is managed by MASTER_PASSWORD Worker secret.' },
      400
    );
  }
  const body = await c.req.json().catch(() => ({}));
  const parsed = z
    .object({
      currentPassword: z.string().min(1),
      newPassword: z.string().min(8).max(128),
    })
    .safeParse(body);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || 'Invalid password input' }, 400);
  }

  const prisma = c.get('prisma');
  const authUser = c.get('authUser')!;
  const user = await prisma.user.findUnique({ where: { id: authUser.id } });
  if (!user) return c.json({ error: 'User not found' }, 404);

  const ok = await verifyPassword(parsed.data.currentPassword, user.passwordHash);
  if (!ok) return c.json({ error: 'Current password is incorrect' }, 400);

  const updated = await prisma.user.update({
    where: { id: user.id },
    data: {
      passwordHash: await hashPassword(parsed.data.newPassword),
      tokenVersion: { increment: 1 },
    },
  });

  await revokeWorkerSession(prisma, null, user.id);

  const tokens = await issueSessionTokens(c, updated.id, updated.tokenVersion);
  return c.json({
    message: 'Master password updated and previous sessions revoked',
    ...tokens,
  });
});

// Mount additive Security / Session Timeout / Secure Folder routes
registerWorkerSecurityRoutes(app, requireAuth);

// =========================================================================
// FOLDER ROUTES
// =========================================================================
app.get('/api/folders', requireAuth, async (c) => {
  const prisma = c.get('prisma');
  const secureRoot = await ensureWorkerSecureFolderRoot(prisma);
  const secureTreeIds = await getWorkerSecureTreeFolderIds(prisma);
  const sfSession = await verifyWorkerSecureFolderSession(c, false);
  const isSecureUnlocked = Boolean(sfSession);

  const rawFolders = await prisma.folder.findMany({
    orderBy: { name: 'asc' },
    include: {
      _count: {
        select: {
          files: { where: { storageStatus: { in: ['ACTIVE', 'ARCHIVED'] } } },
          children: true,
        },
      },
    },
  });

  const folders = rawFolders
    .filter((f) => {
      if (f.id === secureRoot.id) return true;
      if (secureTreeIds.has(f.id) && !isSecureUnlocked) return false;
      return true;
    })
    .map((f) => ({
      ...f,
      _count:
        f.id === secureRoot.id && !isSecureUnlocked
          ? { files: 0, children: 0 }
          : f._count,
    }));

  return c.json({ folders });
});

app.post('/api/folders', requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parsed = z
    .object({
      name: z.string().trim().min(1, 'Folder name is required').max(100),
      parentId: z.string().uuid().nullable().optional(),
    })
    .safeParse(body);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || 'Invalid folder' }, 400);
  }

  const { name, parentId = null } = parsed.data;
  const prisma = c.get('prisma');
  await ensureWorkerSecureFolderRoot(prisma);

  if (parentId === null && name.toUpperCase() === WORKER_SECURE_FOLDER_NAME) {
    return c.json({ error: 'Only one SECURE FOLDER is allowed in Dafilemy.' }, 409);
  }

  if (parentId) {
    const parent = await prisma.folder.findUnique({ where: { id: parentId } });
    if (!parent) return c.json({ error: 'Parent folder does not exist' }, 404);
    if (await isWorkerFolderInSecureTree(prisma, parentId)) {
      const sf = await verifyWorkerSecureFolderSession(c, true);
      if (!sf) {
        return c.json(
          { error: 'Secure Folder is locked. Unlock it to create subfolders inside.', code: 'SECURE_FOLDER_LOCKED' },
          403
        );
      }
    }
  }

  const existing = await prisma.folder.findFirst({
    where: { parentId, name: { equals: name, mode: 'insensitive' } },
  });
  if (existing) {
    return c.json({ error: 'A folder with this name already exists in this location' }, 409);
  }

  const folder = await prisma.folder.create({
    data: { name, parentId },
    include: { _count: { select: { files: true, children: true } } },
  });
  return c.json({ folder }, 201);
});

app.get('/api/folders/:id', requireAuth, async (c) => {
  const prisma = c.get('prisma');
  const folder = await prisma.folder.findUnique({ where: { id: c.req.param('id') } });
  if (!folder) return c.json({ error: 'Folder not found' }, 404);

  if (await isWorkerFolderInSecureTree(prisma, folder.id)) {
    const sf = await verifyWorkerSecureFolderSession(c, true);
    if (!sf) {
      return c.json(
        { error: 'Secure Folder is locked. Enter your Secure Folder password to view contents.', code: 'SECURE_FOLDER_LOCKED' },
        403
      );
    }
  }

  const breadcrumbs: Array<{ id: string; name: string }> = [];
  let cursor = folder.parentId;
  let guard = 0;
  while (cursor && guard < 50) {
    guard++;
    const ancestor = await prisma.folder.findUnique({ where: { id: cursor } });
    if (!ancestor) break;
    breadcrumbs.unshift({ id: ancestor.id, name: ancestor.name });
    cursor = ancestor.parentId;
  }
  breadcrumbs.push({ id: folder.id, name: folder.name });

  const [children, files] = await Promise.all([
    prisma.folder.findMany({ where: { parentId: folder.id }, orderBy: { name: 'asc' } }),
    prisma.file.findMany({
      where: { folderId: folder.id, storageStatus: { in: ['ACTIVE', 'ARCHIVED'] } },
      orderBy: { createdAt: 'desc' },
      select: fileMetadataSelect,
    }),
  ]);

  return c.json({ folder: { ...folder, children, files }, breadcrumbs });
});

app.patch('/api/folders/:id', requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parsed = z.object({ name: z.string().trim().min(1).max(100) }).safeParse(body);
  if (!parsed.success) return c.json({ error: 'Valid folder name is required' }, 400);

  const prisma = c.get('prisma');
  const folder = await prisma.folder.findUnique({ where: { id: c.req.param('id') } });
  if (!folder) return c.json({ error: 'Folder not found' }, 404);
  if (folder.isSecureRoot) {
    return c.json({ error: 'SECURE FOLDER cannot be renamed.' }, 403);
  }
  if (folder.parentId === null && parsed.data.name.toUpperCase() === WORKER_SECURE_FOLDER_NAME) {
    return c.json({ error: 'The name SECURE FOLDER is reserved.' }, 409);
  }
  if (await isWorkerFolderInSecureTree(prisma, folder.id)) {
    const sf = await verifyWorkerSecureFolderSession(c, true);
    if (!sf) {
      return c.json({ error: 'Secure Folder is locked.', code: 'SECURE_FOLDER_LOCKED' }, 403);
    }
  }

  const conflict = await prisma.folder.findFirst({
    where: {
      id: { not: folder.id },
      parentId: folder.parentId,
      name: { equals: parsed.data.name, mode: 'insensitive' },
    },
  });
  if (conflict) return c.json({ error: 'A sibling folder already has this name' }, 409);

  const updated = await prisma.folder.update({
    where: { id: folder.id },
    data: { name: parsed.data.name },
  });
  return c.json({ folder: updated });
});

app.post('/api/folders/:id/move', requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parsed = z.object({ targetParentId: z.string().uuid().nullable() }).safeParse(body);
  if (!parsed.success) return c.json({ error: 'Invalid targetParentId' }, 400);

  const id = c.req.param('id');
  const { targetParentId } = parsed.data;
  if (id === targetParentId) return c.json({ error: 'Cannot move a folder into itself' }, 400);

  const prisma = c.get('prisma');
  const folder = await prisma.folder.findUnique({ where: { id } });
  if (!folder) return c.json({ error: 'Folder not found' }, 404);
  if (folder.isSecureRoot) {
    return c.json({ error: 'SECURE FOLDER cannot be moved.' }, 403);
  }

  if (
    (await isWorkerFolderInSecureTree(prisma, folder.id)) ||
    (await isWorkerFolderInSecureTree(prisma, targetParentId))
  ) {
    const sf = await verifyWorkerSecureFolderSession(c, true);
    if (!sf) {
      return c.json(
        { error: 'Unlock Secure Folder to move folders into or out of it.', code: 'SECURE_FOLDER_LOCKED' },
        403
      );
    }
  }

  if (targetParentId) {
    const target = await prisma.folder.findUnique({ where: { id: targetParentId } });
    if (!target) return c.json({ error: 'Target folder does not exist' }, 404);

    let cursor = target.parentId;
    let depth = 0;
    while (cursor && depth < 100) {
      depth++;
      if (cursor === id) {
        return c.json(
          { error: 'Circular folder move detected: cannot move into a subfolder' },
          400
        );
      }
      const ancestor = await prisma.folder.findUnique({ where: { id: cursor } });
      cursor = ancestor?.parentId ?? null;
    }
  }

  const conflict = await prisma.folder.findFirst({
    where: {
      id: { not: id },
      parentId: targetParentId,
      name: { equals: folder.name, mode: 'insensitive' },
    },
  });
  if (conflict) {
    return c.json({ error: 'Target folder already contains a folder with this name' }, 409);
  }

  const updated = await prisma.folder.update({
    where: { id },
    data: { parentId: targetParentId },
  });
  return c.json({ folder: updated });
});

app.delete('/api/folders/:id', requireAuth, async (c) => {
  const id = c.req.param('id');
  if (!id) return c.json({ error: 'Folder ID required' }, 400);
  const prisma = c.get('prisma');
  const rootFolder = await prisma.folder.findUnique({ where: { id } });
  if (!rootFolder) return c.json({ error: 'Folder not found' }, 404);
  if (rootFolder.isSecureRoot) {
    return c.json({ error: 'SECURE FOLDER cannot be deleted.' }, 403);
  }
  if (await isWorkerFolderInSecureTree(prisma, rootFolder.id)) {
    const sf = await verifyWorkerSecureFolderSession(c, true);
    if (!sf) {
      return c.json({ error: 'Secure Folder is locked.', code: 'SECURE_FOLDER_LOCKED' }, 403);
    }
  }

  const allFolders = await prisma.folder.findMany({ select: { id: true, parentId: true } });
  const toDelete = new Set<string>([id]);
  let added = true;
  while (added) {
    added = false;
    for (const f of allFolders) {
      if (f.parentId && toDelete.has(f.parentId) && !toDelete.has(f.id)) {
        toDelete.add(f.id);
        added = true;
      }
    }
  }

  const files = await prisma.file.findMany({
    where: { folderId: { in: Array.from(toDelete) } },
    select: {
      id: true,
      storageProvider: true,
      cloudinaryPublicId: true,
      cloudinaryResourceType: true,
    },
  });

  const cloudCfg = getWorkerCloudinaryConfig(c.env);
  if (cloudCfg) {
    for (const f of files) {
      if (f.storageProvider === 'CLOUDINARY') {
        await deleteWorkerCloudinaryAsset(cloudCfg, f.cloudinaryPublicId, f.cloudinaryResourceType);
      }
    }
  }

  await prisma.folder.delete({ where: { id } });
  return c.json({
    deletedFolderId: id,
    deletedSubfoldersCount: toDelete.size - 1,
    deletedFilesCount: files.length,
  });
});

// =========================================================================
// FILE ROUTES — FAST POSTGRES HOT STORAGE + CLOUDINARY COOLING STREAMING
// =========================================================================
app.get('/api/files', requireAuth, async (c) => {
  const prisma = c.get('prisma');
  const page = Math.max(1, Number(c.req.query('page')) || 1);
  const limit = Math.min(100, Math.max(1, Number(c.req.query('limit')) || 50));
  const folderId = c.req.query('folderId');
  const search = (c.req.query('search') || '').trim();
  const extension = (c.req.query('extension') || '').trim().toLowerCase();
  const coolingTier = c.req.query('coolingTier');
  const category = (c.req.query('category') || '').trim();
  const sortBy = c.req.query('sortBy') || 'createdAt';
  const sortOrder = c.req.query('sortOrder') === 'asc' ? 'asc' : 'desc';

  const secureTreeIds = await getWorkerSecureTreeFolderIds(prisma);
  const where: Record<string, unknown> = {
    storageStatus: { in: ['ACTIVE', 'ARCHIVED'] },
  };
  const andConditions: Record<string, unknown>[] = [];

  if (folderId === 'root') {
    where.folderId = null;
  } else if (folderId && folderId !== 'all') {
    if (secureTreeIds.has(folderId)) {
      const sf = await verifyWorkerSecureFolderSession(c, true);
      if (!sf) {
        return c.json(
          { error: 'Secure Folder is locked. Unlock it to view these files.', code: 'SECURE_FOLDER_LOCKED' },
          403
        );
      }
    }
    where.folderId = folderId;
  } else if (secureTreeIds.size > 0) {
    andConditions.push({
      OR: [{ folderId: null }, { folderId: { notIn: Array.from(secureTreeIds) } }],
    });
  }

  if (extension) where.extension = extension;
  if (coolingTier && ['HOT', 'WARM', 'COLD', 'ARCHIVED'].includes(coolingTier)) {
    where.coolingTier = coolingTier;
  }

  if (category === 'image') {
    where.mimeType = { startsWith: 'image/' };
  } else if (category === 'document') {
    where.extension = { in: ['pdf', 'md', 'mdx', 'txt', 'csv', 'json', 'xml'] };
  } else if (category === 'code') {
    where.extension = {
      in: ['js', 'ts', 'jsx', 'tsx', 'py', 'c', 'cpp', 'java', 'go', 'rs', 'php', 'sql', 'sh', 'bash', 'html', 'css'],
    };
  } else if (category === 'media') {
    andConditions.push({
      OR: [{ mimeType: { startsWith: 'audio/' } }, { mimeType: { startsWith: 'video/' } }],
    });
  }

  if (search) {
    andConditions.push({
      OR: [
        { name: { contains: search, mode: 'insensitive' } },
        { extension: { contains: search, mode: 'insensitive' } },
        {
          notes: {
            some: {
              OR: [
                { title: { contains: search, mode: 'insensitive' } },
                { content: { contains: search, mode: 'insensitive' } },
              ],
            },
          },
        },
      ],
    });
  }

  if (andConditions.length > 0) {
    where.AND = andConditions;
  }

  const allowedSorts = new Set(['createdAt', 'name', 'size', 'lastAccessedAt', 'extension']);
  const orderField = allowedSorts.has(sortBy) ? sortBy : 'createdAt';

  const [total, files] = await Promise.all([
    prisma.file.count({ where }),
    prisma.file.findMany({
      where,
      orderBy: { [orderField]: sortOrder },
      skip: (page - 1) * limit,
      take: limit,
      select: fileMetadataSelect,
    }),
  ]);

  return c.json({
    files,
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
  });
});

// Step 1: Route files <= hotCacheMaxMb to PostgreSQL hotData (fast access); larger files direct to Cloudinary
app.post('/api/files/upload/signature', requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parsed = z
    .object({
      filename: z.string().trim().min(1).max(255),
      mimeType: z.string().trim().min(1).max(128),
      size: z.number().int().nonnegative(),
      checksum: z.string().trim().min(16).max(128),
      folderId: z.string().uuid().nullable().optional(),
      allowDuplicate: z.boolean().optional(),
    })
    .safeParse(body);

  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || 'Invalid upload metadata' }, 400);
  }

  const { filename, mimeType, size, checksum, folderId = null, allowDuplicate = false } =
    parsed.data;
  const prisma = c.get('prisma');
  const cfg = await getWorkerCoolingConfig(prisma, c.env);

  if (size > cfg.maxFileMb * 1024 * 1024) {
    return c.json(
      {
        error: `File size (${(size / (1024 * 1024)).toFixed(2)} MB) exceeds configured limit of ${cfg.maxFileMb} MB.`,
      },
      413
    );
  }

  if (folderId) {
    const folder = await prisma.folder.findUnique({ where: { id: folderId } });
    if (!folder) return c.json({ error: 'Target folder not found' }, 404);
    if (await isWorkerFolderInSecureTree(prisma, folderId)) {
      const sf = await verifyWorkerSecureFolderSession(c, true);
      if (!sf) {
        return c.json(
          { error: 'Unlock Secure Folder before uploading files inside it.', code: 'SECURE_FOLDER_LOCKED' },
          403
        );
      }
    }
  }

  if (!allowDuplicate) {
    const duplicate = await prisma.file.findFirst({
      where: {
        checksum,
        folderId,
        storageStatus: { in: ['ACTIVE', 'ARCHIVED'] },
      },
      select: { id: true, name: true },
    });
    if (duplicate) {
      return c.json(
        {
          error: `Duplicate file detected ("${duplicate.name}" has identical SHA-256 checksum in this folder).`,
          duplicateFileId: duplicate.id,
        },
        409
      );
    }
  }

  const ext = normalizeExtension(filename);
  const resourceType = determineCloudinaryResourceType(ext, mimeType);
  const canonicalMime = getCanonicalMimeType(ext, mimeType);
  const cloudCfg = getWorkerCloudinaryConfig(c.env);
  const uniqueToken = crypto.randomUUID().replace(/-/g, '');
  const hotCacheMaxBytes = cfg.hotCacheMaxMb * 1024 * 1024;

  // Large files (> hotCacheMaxMb) upload directly to Cloudinary; hot files go into PostgreSQL hotData
  if (cloudCfg && size > hotCacheMaxBytes) {
    const publicId =
      resourceType === 'raw' && ext ? `file_${uniqueToken}.${ext}` : `file_${uniqueToken}`;
    const fullPublicId = `dafilemy_vault/${publicId}`;
    const signed = await generateWorkerUploadSignature(cloudCfg, publicId, resourceType);

    const file = await prisma.file.create({
      data: {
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
        cloudinaryPublicId: fullPublicId,
        cloudinaryResourceType: resourceType,
        cloudinaryFormat: ext || null,
      },
      select: { id: true },
    });

    const job = await prisma.uploadJob.create({
      data: { fileId: file.id, status: 'INITIATED' },
    });

    return c.json({
      mode: 'cloudinary',
      fileId: file.id,
      uploadJobId: job.id,
      cloudinary: signed,
    });
  }

  const pgHotKey = `pg_hot_${uniqueToken}.${ext || 'bin'}`;
  const file = await prisma.file.create({
    data: {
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
      cloudinaryPublicId: pgHotKey,
      cloudinaryResourceType: resourceType,
      cloudinaryFormat: ext || null,
    },
    select: { id: true },
  });

  const job = await prisma.uploadJob.create({
    data: { fileId: file.id, status: 'INITIATED' },
  });

  return c.json({
    mode: 'local',
    fileId: file.id,
    uploadJobId: job.id,
    uploadUrl: `/api/files/upload/local/${file.id}`,
  });
});

// Step 2 (PostgreSQL Hot Storage): Persist raw binary into PostgreSQL BYTEA with SHA-256 verification
app.put('/api/files/upload/local/:fileId', requireAuth, async (c) => {
  const fileId = c.req.param('fileId');
  const prisma = c.get('prisma');
  const file = await prisma.file.findUnique({ where: { id: fileId } });
  if (!file || file.storageStatus !== 'PENDING') {
    return c.json({ error: 'Pending upload record not found' }, 404);
  }
  if (await isWorkerFolderInSecureTree(prisma, file.folderId)) {
    const sf = await verifyWorkerSecureFolderSession(c, true);
    if (!sf) {
      return c.json({ error: 'Secure Folder is locked.', code: 'SECURE_FOLDER_LOCKED' }, 403);
    }
  }

  const cfg = await getWorkerCoolingConfig(prisma, c.env);
  const rawBytes = new Uint8Array(await c.req.arrayBuffer());
  if (rawBytes.byteLength > cfg.maxFileMb * 1024 * 1024) {
    await prisma.file.update({ where: { id: file.id }, data: { storageStatus: 'FAILED' } });
    return c.json({ error: `Uploaded payload exceeds ${cfg.maxFileMb} MB limit.` }, 413);
  }

  const actualChecksum = await sha256Hex(rawBytes);
  if (file.checksum && actualChecksum !== file.checksum) {
    await prisma.file.update({ where: { id: file.id }, data: { storageStatus: 'FAILED' } });
    await prisma.uploadJob.updateMany({
      where: { fileId: file.id },
      data: { status: 'FAILED', errorMessage: 'SHA-256 integrity checksum mismatch' },
    });
    return c.json({ error: 'File integrity checksum mismatch' }, 400);
  }

  const updated = await prisma.file.update({
    where: { id: file.id },
    data: {
      hotData: Buffer.from(rawBytes),
      storageProvider: 'POSTGRES_HOT',
      storageStatus: 'ACTIVE',
      size: rawBytes.byteLength,
      lastAccessedAt: new Date(),
    },
    select: fileMetadataSelect,
  });

  await prisma.uploadJob.updateMany({
    where: { fileId: file.id },
    data: { status: 'COMPLETED' },
  });

  return c.json({ file: updated });
});

// Step 2 (Direct Cloudinary mode for large files): Cryptographic SHA-1 verification
app.post('/api/files/upload/complete', requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}));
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
    .safeParse(body);

  if (!parsed.success) return c.json({ error: 'Invalid upload completion payload' }, 400);

  const cloudCfg = getWorkerCloudinaryConfig(c.env);
  if (!cloudCfg) return c.json({ error: 'Cloudinary storage is not configured' }, 400);

  const prisma = c.get('prisma');
  const file = await prisma.file.findUnique({ where: { id: parsed.data.fileId } });
  if (!file) return c.json({ error: 'Pending file record not found' }, 404);
  if (await isWorkerFolderInSecureTree(prisma, file.folderId)) {
    const sf = await verifyWorkerSecureFolderSession(c, true);
    if (!sf) {
      return c.json({ error: 'Secure Folder is locked.', code: 'SECURE_FOLDER_LOCKED' }, 403);
    }
  }
  if (file.cloudinaryPublicId !== parsed.data.publicId) {
    return c.json({ error: 'Public ID mismatch' }, 400);
  }

  const authentic = await verifyWorkerCloudinarySignature(
    cloudCfg,
    parsed.data.publicId,
    parsed.data.version,
    parsed.data.signature
  );

  if (!authentic) {
    await prisma.file.update({ where: { id: file.id }, data: { storageStatus: 'FAILED' } });
    await prisma.uploadJob.update({
      where: { id: parsed.data.uploadJobId },
      data: { status: 'FAILED', errorMessage: 'Cloudinary signature verification failed' },
    });
    return c.json({ error: 'Invalid Cloudinary response signature' }, 400);
  }

  const updated = await prisma.file.update({
    where: { id: file.id },
    data: {
      storageStatus: 'ACTIVE',
      size: parsed.data.bytes || file.size,
      cloudinaryFormat: parsed.data.format || file.extension || null,
      lastAccessedAt: new Date(),
    },
    select: fileMetadataSelect,
  });

  await prisma.uploadJob.update({
    where: { id: parsed.data.uploadJobId },
    data: { status: 'COMPLETED' },
  });

  return c.json({ file: updated });
});

app.post('/api/files/:id/stream-token', requireAuth, async (c) => {
  const prisma = c.get('prisma');
  const file = await prisma.file.findUnique({
    where: { id: c.req.param('id') },
    select: { id: true, folderId: true, storageStatus: true },
  });
  if (!file || (file.storageStatus !== 'ACTIVE' && file.storageStatus !== 'ARCHIVED')) {
    return c.json({ error: 'File not found' }, 404);
  }

  let sfSid: string | undefined;
  if (await isWorkerFolderInSecureTree(prisma, file.folderId)) {
    const sf = await verifyWorkerSecureFolderSession(c, true);
    if (!sf) {
      return c.json({ error: 'Secure Folder is locked.', code: 'SECURE_FOLDER_LOCKED' }, 403);
    }
    sfSid = sf.id;
  }

  const authUser = c.get('authUser')!;
  const token = await signJwt(
    {
      sub: authUser.id,
      tv: authUser.tokenVersion,
      type: 'stream',
      fid: file.id,
      ...(authUser.sessionId ? { sid: authUser.sessionId } : {}),
      ...(sfSid ? { sfSid } : {}),
    },
    c.env.JWT_SECRET,
    STREAM_TOKEN_TTL
  );

  return c.json({
    token,
    previewUrl: `/api/files/${file.id}/preview?token=${encodeURIComponent(token)}`,
    downloadUrl: `/api/files/${file.id}/download?token=${encodeURIComponent(token)}`,
  });
});

app.get('/api/files/:id', requireAuth, async (c) => {
  const prisma = c.get('prisma');
  const file = await prisma.file.findUnique({
    where: { id: c.req.param('id') },
    select: {
      ...fileMetadataSelect,
      notes: { where: { isDeleted: false }, orderBy: { updatedAt: 'desc' } },
      folder: { select: { id: true, name: true } },
    },
  });
  if (!file || file.storageStatus === 'FAILED' || file.storageStatus === 'DELETING') {
    return c.json({ error: 'File not found' }, 404);
  }
  if (await isWorkerFolderInSecureTree(prisma, file.folderId)) {
    const sf = await verifyWorkerSecureFolderSession(c, true);
    if (!sf) {
      return c.json({ error: 'Secure Folder is locked.', code: 'SECURE_FOLDER_LOCKED' }, 403);
    }
  }
  return c.json({ file });
});

// Zero-Download Native Inline Preview (serves instant bytes from Postgres hotData OR streams from Cloudinary)
app.get('/api/files/:id/preview', requireAuthOrStreamToken, async (c) => {
  const prisma = c.get('prisma');
  const file = await prisma.file.findUnique({ where: { id: c.req.param('id') } });
  if (!file || (file.storageStatus !== 'ACTIVE' && file.storageStatus !== 'ARCHIVED')) {
    return c.json({ error: 'File not found or unavailable for preview' }, 404);
  }
  if (await isWorkerFolderInSecureTree(prisma, file.folderId)) {
    const sfHeader = await verifyWorkerSecureFolderSession(c, true);
    const sfClaimId = c.get('streamSfSessionId');
    const authUser = c.get('authUser')!;
    const sfClaim =
      !sfHeader && sfClaimId
        ? await verifyWorkerSecureFolderSessionById(prisma, authUser.id, sfClaimId)
        : null;
    if (!sfHeader && !sfClaim) {
      return c.json({ error: 'Secure Folder is locked.', code: 'SECURE_FOLDER_LOCKED' }, 403);
    }
  }

  await prisma.file.update({
    where: { id: file.id },
    data: {
      lastAccessedAt: new Date(),
      accessCount: { increment: 1 },
      coolingTier: file.coolingTier === 'ARCHIVED' ? 'ARCHIVED' : 'HOT',
    },
  });

  const headers = new Headers({
    'Content-Type': getCanonicalMimeType(file.extension, file.mimeType),
    'Content-Disposition': `inline; ${safeContentDispositionFilename(file.name)}`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=300',
    'Accept-Ranges': 'bytes',
    'Content-Security-Policy':
      "default-src 'none'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'unsafe-inline'; sandbox",
  });

  if (file.storageProvider === 'POSTGRES_HOT' && file.hotData) {
    const data = new Uint8Array(file.hotData);
    const totalSize = data.byteLength;
    const rangeHeader = c.req.header('range');

    if (rangeHeader && totalSize > 0) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (!match) {
        headers.set('Content-Range', `bytes */${totalSize}`);
        return new Response(null, { status: 416, headers });
      }
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Math.min(Number(match[2]), totalSize - 1) : totalSize - 1;
      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= totalSize) {
        headers.set('Content-Range', `bytes */${totalSize}`);
        return new Response(null, { status: 416, headers });
      }
      const slice = data.subarray(start, end + 1);
      headers.set('Content-Range', `bytes ${start}-${end}/${totalSize}`);
      headers.set('Content-Length', String(slice.byteLength));
      return new Response(slice, { status: 206, headers });
    }

    headers.set('Content-Length', String(totalSize));
    return new Response(data, { status: 200, headers });
  }

  const cloudCfg = getWorkerCloudinaryConfig(c.env);
  if (!cloudCfg) return c.json({ error: 'Cloudinary credentials are not configured' }, 503);

  const signedUrl = await generateWorkerSignedDeliveryUrl(
    cloudCfg,
    file.cloudinaryPublicId,
    file.cloudinaryResourceType,
    file.cloudinaryFormat
  );
  const upstreamHeaders: Record<string, string> = {};
  const range = c.req.header('range');
  if (range) upstreamHeaders.Range = range;

  const upstream = await fetch(signedUrl, { headers: upstreamHeaders });
  if (!upstream.ok && upstream.status !== 206) {
    return c.json({ error: `Cloudinary upstream error (${upstream.status})` }, 502);
  }
  const contentRange = upstream.headers.get('content-range');
  const contentLength = upstream.headers.get('content-length');
  if (contentRange) headers.set('Content-Range', contentRange);
  if (contentLength) headers.set('Content-Length', contentLength);
  return new Response(upstream.body, { status: upstream.status, headers });
});

app.get('/api/files/:id/download', requireAuthOrStreamToken, async (c) => {
  const prisma = c.get('prisma');
  const file = await prisma.file.findUnique({ where: { id: c.req.param('id') } });
  if (!file || (file.storageStatus !== 'ACTIVE' && file.storageStatus !== 'ARCHIVED')) {
    return c.json({ error: 'File not found' }, 404);
  }
  if (await isWorkerFolderInSecureTree(prisma, file.folderId)) {
    const sfHeader = await verifyWorkerSecureFolderSession(c, true);
    const sfClaimId = c.get('streamSfSessionId');
    const authUser = c.get('authUser')!;
    const sfClaim =
      !sfHeader && sfClaimId
        ? await verifyWorkerSecureFolderSessionById(prisma, authUser.id, sfClaimId)
        : null;
    if (!sfHeader && !sfClaim) {
      return c.json({ error: 'Secure Folder is locked.', code: 'SECURE_FOLDER_LOCKED' }, 403);
    }
  }

  await prisma.file.update({
    where: { id: file.id },
    data: {
      lastAccessedAt: new Date(),
      accessCount: { increment: 1 },
      coolingTier: file.coolingTier === 'ARCHIVED' ? 'ARCHIVED' : 'HOT',
    },
  });

  const headers = new Headers({
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; ${safeContentDispositionFilename(file.name)}`,
    'X-Content-Type-Options': 'nosniff',
  });

  if (file.storageProvider === 'POSTGRES_HOT' && file.hotData) {
    const data = new Uint8Array(file.hotData);
    headers.set('Content-Length', String(data.byteLength));
    return new Response(data, { status: 200, headers });
  }

  const cloudCfg = getWorkerCloudinaryConfig(c.env);
  if (!cloudCfg) return c.json({ error: 'Cloudinary credentials are not configured' }, 503);

  const signedUrl = await generateWorkerSignedDeliveryUrl(
    cloudCfg,
    file.cloudinaryPublicId,
    file.cloudinaryResourceType,
    file.cloudinaryFormat
  );
  const upstream = await fetch(signedUrl);
  if (!upstream.ok) return c.json({ error: 'Failed to retrieve file from Cloudinary' }, 502);
  const len = upstream.headers.get('content-length');
  if (len) headers.set('Content-Length', len);
  return new Response(upstream.body, { status: 200, headers });
});

app.patch('/api/files/:id', requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parsed = z.object({ name: z.string().trim().min(1).max(255) }).safeParse(body);
  if (!parsed.success) return c.json({ error: 'Valid file name is required' }, 400);

  const prisma = c.get('prisma');
  const existing = await prisma.file.findUnique({
    where: { id: c.req.param('id') },
    select: { id: true, folderId: true, extension: true, mimeType: true },
  });
  if (!existing) return c.json({ error: 'File not found' }, 404);
  if (await isWorkerFolderInSecureTree(prisma, existing.folderId)) {
    const sf = await verifyWorkerSecureFolderSession(c, true);
    if (!sf) return c.json({ error: 'Secure Folder is locked.', code: 'SECURE_FOLDER_LOCKED' }, 403);
  }

  const ext = normalizeExtension(parsed.data.name) || existing.extension;
  const file = await prisma.file.update({
    where: { id: existing.id },
    data: {
      name: parsed.data.name,
      extension: ext,
      mimeType: getCanonicalMimeType(ext, existing.mimeType),
    },
    select: fileMetadataSelect,
  });
  return c.json({ file });
});

app.post('/api/files/:id/move', requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parsed = z.object({ folderId: z.string().uuid().nullable() }).safeParse(body);
  if (!parsed.success) return c.json({ error: 'Invalid folderId' }, 400);

  const prisma = c.get('prisma');
  const existing = await prisma.file.findUnique({
    where: { id: c.req.param('id') },
    select: { id: true, folderId: true },
  });
  if (!existing) return c.json({ error: 'File not found' }, 404);

  if (parsed.data.folderId) {
    const folder = await prisma.folder.findUnique({ where: { id: parsed.data.folderId } });
    if (!folder) return c.json({ error: 'Destination folder not found' }, 404);
  }

  if (
    (await isWorkerFolderInSecureTree(prisma, existing.folderId)) ||
    (await isWorkerFolderInSecureTree(prisma, parsed.data.folderId))
  ) {
    const sf = await verifyWorkerSecureFolderSession(c, true);
    if (!sf) {
      return c.json(
        { error: 'Unlock Secure Folder to move files into or out of it.', code: 'SECURE_FOLDER_LOCKED' },
        403
      );
    }
  }

  const file = await prisma.file.update({
    where: { id: existing.id },
    data: { folderId: parsed.data.folderId },
    select: fileMetadataSelect,
  });
  return c.json({ file });
});

app.delete('/api/files/:id', requireAuth, async (c) => {
  const prisma = c.get('prisma');
  const file = await prisma.file.findUnique({
    where: { id: c.req.param('id') },
    select: {
      id: true,
      folderId: true,
      storageProvider: true,
      cloudinaryPublicId: true,
      cloudinaryResourceType: true,
    },
  });
  if (!file) return c.json({ error: 'File not found' }, 404);
  if (await isWorkerFolderInSecureTree(prisma, file.folderId)) {
    const sf = await verifyWorkerSecureFolderSession(c, true);
    if (!sf) return c.json({ error: 'Secure Folder is locked.', code: 'SECURE_FOLDER_LOCKED' }, 403);
  }

  if (file.storageProvider === 'CLOUDINARY') {
    const cloudCfg = getWorkerCloudinaryConfig(c.env);
    if (cloudCfg) {
      const ok = await deleteWorkerCloudinaryAsset(
        cloudCfg,
        file.cloudinaryPublicId,
        file.cloudinaryResourceType
      );
      if (!ok) {
        return c.json(
          { error: 'Could not verify deletion with Cloudinary. File record preserved.' },
          502
        );
      }
    }
  }

  await prisma.file.delete({ where: { id: file.id } });
  return c.json({ deletedId: file.id });
});

// =========================================================================
// NOTES ROUTES (Existing file-attached notes + Samsung Notes-style module)
// =========================================================================
app.get('/api/files/:id/notes', requireAuth, async (c) => {
  const prisma = c.get('prisma');
  const file = await prisma.file.findUnique({
    where: { id: c.req.param('id') },
    select: { id: true, folderId: true },
  });
  if (!file) return c.json({ error: 'File not found' }, 404);
  if (await isWorkerFolderInSecureTree(prisma, file.folderId)) {
    const sf = await verifyWorkerSecureFolderSession(c, true);
    if (!sf) return c.json({ error: 'Secure Folder is locked.', code: 'SECURE_FOLDER_LOCKED' }, 403);
  }
  const notes = await prisma.note.findMany({
    where: { fileId: file.id, isDeleted: false },
    orderBy: { updatedAt: 'desc' },
  });
  return c.json({ notes });
});

app.post('/api/files/:id/notes', requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parsed = z
    .object({
      title: z.string().trim().min(1, 'Title is required').max(150),
      content: z.string().max(50000),
    })
    .safeParse(body);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || 'Invalid note' }, 400);
  }

  const prisma = c.get('prisma');
  const file = await prisma.file.findUnique({
    where: { id: c.req.param('id') },
    select: { id: true, folderId: true },
  });
  if (!file) return c.json({ error: 'File not found' }, 404);
  if (await isWorkerFolderInSecureTree(prisma, file.folderId)) {
    const sf = await verifyWorkerSecureFolderSession(c, true);
    if (!sf) return c.json({ error: 'Secure Folder is locked.', code: 'SECURE_FOLDER_LOCKED' }, 403);
  }

  const note = await prisma.note.create({
    data: {
      fileId: file.id,
      title: parsed.data.title,
      content: parsed.data.content,
      excerpt: parsed.data.content.replace(/\s+/g, ' ').trim().slice(0, 220),
    },
  });
  return c.json({ note }, 201);
});

registerWorkerNotesRoutes(app, requireAuth);

// =========================================================================
// STORAGE ANALYTICS & PHYSICAL POSTGRES -> CLOUDINARY COOLING CONTROLS
// =========================================================================
app.get('/api/storage/stats', requireAuth, async (c) => {
  const prisma = c.get('prisma');
  const cfg = await getWorkerCoolingConfig(prisma, c.env);
  const includeProvider = c.req.query('refreshProvider') === 'true';

  const activeFiles = await prisma.file.findMany({
    where: { storageStatus: { in: ['ACTIVE', 'ARCHIVED'] } },
    select: fileMetadataSelect,
  });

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
    classifications[f.coolingTier as CoolingTier]++;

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

  const secureTreeIds = await getWorkerSecureTreeFolderIds(prisma);
  const sfSession = await verifyWorkerSecureFolderSession(c, false);
  const visibleFiles = sfSession
    ? activeFiles
    : activeFiles.filter((f) => !f.folderId || !secureTreeIds.has(f.folderId));

  const recentUploads = [...visibleFiles]
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .slice(0, 6);
  const recentAccessed = [...visibleFiles]
    .sort((a, b) => b.lastAccessedAt.getTime() - a.lastAccessedAt.getTime())
    .slice(0, 6);
  const largestFiles = [...visibleFiles].sort((a, b) => b.size - a.size).slice(0, 6);

  const cloudCfg = getWorkerCloudinaryConfig(c.env);
  let providerQuota = {
    available: false,
    source: (cloudCfg ? 'cloudinary_api' : 'local_vault') as 'cloudinary_api' | 'local_vault',
    plan: cloudCfg ? 'Cloudinary Cold Storage (Connected)' : 'PostgreSQL Hot Storage Only',
    usedBytes: (cloudCfg ? coldCloudinaryBytes : totalBytes) as number | null,
    limitBytes: null as number | null,
    creditsUsedPercent: null as number | null,
    disclaimer: cloudCfg
      ? `Files up to ${cfg.hotCacheMaxMb} MB stay in PostgreSQL Fast Hot Storage for low-latency access. Cooling moves COLD & ARCHIVED binaries to Cloudinary authenticated storage and frees PostgreSQL space.`
      : 'Configure CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET Worker secrets to enable physical cooling offload to Cloudinary.',
  };

  if (includeProvider && cloudCfg) {
    const cloudUsage = await fetchWorkerCloudinaryUsage(cloudCfg);
    if (cloudUsage) {
      providerQuota = {
        ...cloudUsage,
        source: 'cloudinary_api',
        disclaimer:
          'Verified live from Cloudinary Admin Usage API. Cooled and archived files physically reside in Cloudinary authenticated storage.',
      };
    }
  }

  return c.json({
    databaseEngine: 'postgres-prisma',
    hotCacheMaxMb: cfg.hotCacheMaxMb,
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

app.get('/api/storage/config', requireAuth, async (c) => {
  const prisma = c.get('prisma');
  const config = await getWorkerCoolingConfig(prisma, c.env);
  return c.json({ config });
});

app.patch('/api/storage/config', requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parsed = z
    .object({
      coolingDays: z.number().int().min(1).max(365).optional(),
      maxFileMb: z.number().int().min(1).max(100).optional(),
      hotCacheMaxMb: z.number().int().min(1).max(25).optional(),
      autoClassify: z.boolean().optional(),
    })
    .safeParse(body);
  if (!parsed.success) return c.json({ error: 'Invalid configuration values' }, 400);

  const prisma = c.get('prisma');
  const entries = Object.entries(parsed.data).filter(([, v]) => v !== undefined);
  for (const [key, val] of entries) {
    await prisma.systemConfig.upsert({
      where: { key },
      update: { value: String(val) },
      create: { key, value: String(val) },
    });
  }
  const config = await getWorkerCoolingConfig(prisma, c.env);
  return c.json({ config });
});

app.post('/api/storage/classify', requireAuth, async (c) => {
  const prisma = c.get('prisma');
  const result = await runPostgresCoolingOffloadPass(prisma, c.env);
  return c.json(result);
});

app.post('/api/storage/files/:id/cool', requireAuth, async (c) => {
  const id = c.req.param('id');
  if (!id) return c.json({ error: 'File ID required' }, 400);
  const prisma = c.get('prisma');
  const target = await prisma.file.findUnique({ where: { id }, select: { folderId: true } });
  if (target && (await isWorkerFolderInSecureTree(prisma, target.folderId))) {
    const sf = await verifyWorkerSecureFolderSession(c, true);
    if (!sf) return c.json({ error: 'Secure Folder is locked.', code: 'SECURE_FOLDER_LOCKED' }, 403);
  }
  try {
    const file = await offloadPrismaFileToCloudinary(prisma, c.env, id, 'COLD');
    return c.json({ file });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : 'Failed to cool file to Cloudinary' },
      502
    );
  }
});

app.post('/api/storage/files/:id/warm', requireAuth, async (c) => {
  const id = c.req.param('id');
  if (!id) return c.json({ error: 'File ID required' }, 400);
  const prisma = c.get('prisma');
  const target = await prisma.file.findUnique({ where: { id }, select: { folderId: true } });
  if (target && (await isWorkerFolderInSecureTree(prisma, target.folderId))) {
    const sf = await verifyWorkerSecureFolderSession(c, true);
    if (!sf) return c.json({ error: 'Secure Folder is locked.', code: 'SECURE_FOLDER_LOCKED' }, 403);
  }
  try {
    const file = await warmPrismaFileToPostgresHot(prisma, c.env, id);
    return c.json({ file });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : 'Failed to warm file back to PostgreSQL' },
      502
    );
  }
});

app.post('/api/storage/files/:id/archive', requireAuth, async (c) => {
  const id = c.req.param('id');
  if (!id) return c.json({ error: 'File ID required' }, 400);
  const prisma = c.get('prisma');
  const target = await prisma.file.findUnique({ where: { id }, select: { folderId: true } });
  if (target && (await isWorkerFolderInSecureTree(prisma, target.folderId))) {
    const sf = await verifyWorkerSecureFolderSession(c, true);
    if (!sf) return c.json({ error: 'Secure Folder is locked.', code: 'SECURE_FOLDER_LOCKED' }, 403);
  }
  const cloudCfg = getWorkerCloudinaryConfig(c.env);
  if (cloudCfg) {
    try {
      const file = await offloadPrismaFileToCloudinary(prisma, c.env, id, 'ARCHIVED');
      return c.json({ file });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : 'Failed to archive file to Cloudinary' },
        502
      );
    }
  }
  const file = await prisma.file.update({
    where: { id },
    data: { coolingTier: 'ARCHIVED', storageStatus: 'ARCHIVED', archivedAt: new Date() },
    select: fileMetadataSelect,
  });
  return c.json({ file });
});

app.post('/api/storage/files/:id/unarchive', requireAuth, async (c) => {
  const id = c.req.param('id');
  if (!id) return c.json({ error: 'File ID required' }, 400);
  const prisma = c.get('prisma');
  const target = await prisma.file.findUnique({ where: { id }, select: { folderId: true } });
  if (target && (await isWorkerFolderInSecureTree(prisma, target.folderId))) {
    const sf = await verifyWorkerSecureFolderSession(c, true);
    if (!sf) return c.json({ error: 'Secure Folder is locked.', code: 'SECURE_FOLDER_LOCKED' }, 403);
  }
  try {
    const file = await warmPrismaFileToPostgresHot(prisma, c.env, id);
    return c.json({ file });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : 'Failed to restore file from archive' },
      502
    );
  }
});

// Serve built React SPA via Cloudflare Workers Static Assets
app.all('*', async (c) => {
  if (c.env.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.text('Static assets binding unavailable', 404);
});

export default {
  fetch: app.fetch,

  // Cloudflare Cron Trigger ("0 2 * * *" daily): physically offload COLD/ARCHIVED files from Postgres -> Cloudinary
  async scheduled(
    _controller: WorkerScheduledController,
    env: WorkerEnv,
    ctx: WorkerExecutionContext
  ) {
    if (!env.DATABASE_URL) return;
    const task = (async () => {
      const prisma = createWorkerPrismaClient(env.DATABASE_URL);
      try {
        const cfg = await getWorkerCoolingConfig(prisma, env);
        if (cfg.autoClassify) {
          await runPostgresCoolingOffloadPass(prisma, env);
        }

        const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
        const staleJobs = await prisma.uploadJob.findMany({
          where: { status: 'INITIATED', createdAt: { lt: twoHoursAgo } },
          select: { id: true, fileId: true },
        });
        if (staleJobs.length > 0) {
          await prisma.uploadJob.updateMany({
            where: { id: { in: staleJobs.map((j) => j.id) } },
            data: { status: 'CLEANED', errorMessage: 'Timed out waiting for upload completion' },
          });
          await prisma.file.deleteMany({
            where: { id: { in: staleJobs.map((j) => j.fileId) }, storageStatus: 'PENDING' },
          });
        }

        await prisma.refreshToken.deleteMany({
          where: {
            OR: [{ expiresAt: { lt: new Date() } }, { revokedAt: { lt: twoHoursAgo } }],
          },
        });
        await prisma.secureFolderSession.deleteMany({
          where: {
            OR: [{ expiresAt: { lt: new Date() } }, { revokedAt: { lt: twoHoursAgo } }],
          },
        });
      } finally {
        await prisma.$disconnect().catch(() => {});
      }
    })();
    ctx.waitUntil(task);
  },
};
