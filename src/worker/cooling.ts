import type { PrismaClient } from '@prisma/client';
import type { CoolingTier } from '../shared/types.ts';
import { computeLogicalTier } from '../server/cooling.ts';
import {
  deleteWorkerCloudinaryAsset,
  downloadCloudinaryBytes,
  getWorkerCloudinaryConfig,
  uploadBytesToCloudinary,
} from './cloudinary.ts';
import type { WorkerEnv } from './types.ts';

export interface WorkerCoolingConfig {
  coolingDays: number;
  maxFileMb: number;
  hotCacheMaxMb: number;
  autoClassify: boolean;
}

export async function getWorkerCoolingConfig(
  prisma: PrismaClient,
  env: WorkerEnv
): Promise<WorkerCoolingConfig> {
  const rows = await prisma.systemConfig.findMany({
    where: {
      key: { in: ['coolingDays', 'maxFileMb', 'hotCacheMaxMb', 'autoClassify'] },
    },
  });
  const map = new Map(rows.map((r) => [r.key, r.value]));
  return {
    coolingDays: Number(map.get('coolingDays')) || Number(env.COOLING_DAYS) || 7,
    maxFileMb: Number(map.get('maxFileMb')) || Number(env.MAX_FILE_MB) || 40,
    hotCacheMaxMb: Number(map.get('hotCacheMaxMb')) || Number(env.HOT_CACHE_MAX_MB) || 10,
    autoClassify: map.has('autoClassify') ? map.get('autoClassify') === 'true' : true,
  };
}

/**
 * Physically moves a file's binary bytes from PostgreSQL hotData (BYTEA) to
 * Cloudinary authenticated cold storage, verifies SHA-1 response signature,
 * and nulls out hotData in PostgreSQL to reclaim hot database space.
 */
export async function offloadPrismaFileToCloudinary(
  prisma: PrismaClient,
  env: WorkerEnv,
  fileId: string,
  targetTier: CoolingTier = 'COLD'
) {
  const cloudCfg = getWorkerCloudinaryConfig(env);
  if (!cloudCfg) {
    throw new Error(
      'Cloudinary credentials (CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET) are required to offload cold files.'
    );
  }

  const file = await prisma.file.findUnique({ where: { id: fileId } });
  if (!file) throw new Error('File not found');

  const now = new Date();
  if (file.storageProvider === 'CLOUDINARY' || !file.hotData) {
    return prisma.file.update({
      where: { id: file.id },
      data: {
        coolingTier: targetTier,
        storageStatus: targetTier === 'ARCHIVED' ? 'ARCHIVED' : file.storageStatus,
        archivedAt: targetTier === 'ARCHIVED' ? file.archivedAt || now : file.archivedAt,
      },
      select: fileMetadataSelect,
    });
  }

  const hotBytes = new Uint8Array(file.hotData);
  const resourceType =
    file.cloudinaryResourceType === 'image' || file.cloudinaryResourceType === 'video'
      ? file.cloudinaryResourceType
      : 'raw';

  const uploaded = await uploadBytesToCloudinary(
    cloudCfg,
    hotBytes,
    file.name,
    file.mimeType,
    resourceType,
    file.extension
  );

  return prisma.file.update({
    where: { id: file.id },
    data: {
      storageProvider: 'CLOUDINARY',
      cloudinaryPublicId: uploaded.publicId,
      cloudinaryResourceType: uploaded.resourceType,
      cloudinaryFormat: uploaded.format,
      coolingTier: targetTier,
      storageStatus: targetTier === 'ARCHIVED' ? 'ARCHIVED' : 'ACTIVE',
      archivedAt: targetTier === 'ARCHIVED' ? now : file.archivedAt,
      cooledAt: now,
      hotData: null, // Reclaim fast PostgreSQL storage space immediately
    },
    select: fileMetadataSelect,
  });
}

/**
 * Re-hydrates a cold/archived Cloudinary asset back into PostgreSQL hotData (BYTEA)
 * for instant low-latency edge access, then deletes the redundant Cloudinary cold copy.
 */
export async function warmPrismaFileToPostgresHot(
  prisma: PrismaClient,
  env: WorkerEnv,
  fileId: string
) {
  const file = await prisma.file.findUnique({ where: { id: fileId } });
  if (!file) throw new Error('File not found');

  const now = new Date();
  const cfg = await getWorkerCoolingConfig(prisma, env);
  const maxHotBytes = cfg.hotCacheMaxMb * 1024 * 1024;

  if (file.storageProvider === 'POSTGRES_HOT' || file.size > maxHotBytes) {
    return prisma.file.update({
      where: { id: file.id },
      data: {
        coolingTier: 'HOT',
        storageStatus: 'ACTIVE',
        archivedAt: null,
        lastAccessedAt: now,
      },
      select: fileMetadataSelect,
    });
  }

  const cloudCfg = getWorkerCloudinaryConfig(env);
  if (!cloudCfg) {
    throw new Error('Cloudinary credentials are not configured');
  }

  const oldPublicId = file.cloudinaryPublicId;
  const oldResourceType = file.cloudinaryResourceType;
  const bytes = await downloadCloudinaryBytes(
    cloudCfg,
    oldPublicId,
    oldResourceType,
    file.cloudinaryFormat
  );

  const newHotKey = `pg_hot_${crypto.randomUUID().replace(/-/g, '')}.${file.extension || 'bin'}`;
  const updated = await prisma.file.update({
    where: { id: file.id },
    data: {
      storageProvider: 'POSTGRES_HOT',
      cloudinaryPublicId: newHotKey,
      hotData: Buffer.from(bytes),
      coolingTier: 'HOT',
      storageStatus: 'ACTIVE',
      archivedAt: null,
      cooledAt: null,
      lastAccessedAt: now,
    },
    select: fileMetadataSelect,
  });

  await deleteWorkerCloudinaryAsset(cloudCfg, oldPublicId, oldResourceType).catch(() => {});
  return updated;
}

/**
 * Daily Cloudflare Cron & manual cooling pass:
 * 1. Evaluates recency/frequency cooling tiers across all active/archived files.
 * 2. Physically offloads COLD and ARCHIVED files from PostgreSQL hotData -> Cloudinary.
 */
export async function runPostgresCoolingOffloadPass(prisma: PrismaClient, env: WorkerEnv) {
  const cfg = await getWorkerCoolingConfig(prisma, env);
  const cloudConfigured = Boolean(getWorkerCloudinaryConfig(env));

  const files = await prisma.file.findMany({
    where: { storageStatus: { in: ['ACTIVE', 'ARCHIVED'] } },
    select: {
      id: true,
      name: true,
      storageProvider: true,
      coolingTier: true,
      accessCount: true,
      lastAccessedAt: true,
      archivedAt: true,
    },
  });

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

  for (const file of files) {
    processed++;
    const nextTier = computeLogicalTier(
      file.lastAccessedAt,
      file.accessCount,
      file.coolingTier as CoolingTier,
      file.archivedAt,
      cfg.coolingDays
    );
    counts[nextTier]++;

    const shouldOffload =
      cloudConfigured &&
      (nextTier === 'COLD' || nextTier === 'ARCHIVED') &&
      file.storageProvider === 'POSTGRES_HOT';

    if (shouldOffload) {
      try {
        await offloadPrismaFileToCloudinary(prisma, env, file.id, nextTier);
        offloadedToCloudinary++;
        if (nextTier !== file.coolingTier) updated++;
      } catch (err) {
        offloadErrors.push(
          `${file.name}: ${err instanceof Error ? err.message : 'Offload failed'}`
        );
      }
    } else if (nextTier !== file.coolingTier) {
      await prisma.file.update({
        where: { id: file.id },
        data: { coolingTier: nextTier },
      });
      updated++;
    }
  }

  return { processed, updated, offloadedToCloudinary, offloadErrors, counts };
}

export const fileMetadataSelect = {
  id: true,
  name: true,
  originalName: true,
  mimeType: true,
  extension: true,
  size: true,
  checksum: true,
  folderId: true,
  storageProvider: true,
  storageStatus: true,
  coolingTier: true,
  accessCount: true,
  cloudinaryPublicId: true,
  cloudinaryResourceType: true,
  cloudinaryFormat: true,
  cooledAt: true,
  createdAt: true,
  updatedAt: true,
  lastAccessedAt: true,
  archivedAt: true,
  _count: { select: { notes: true } },
} as const;
