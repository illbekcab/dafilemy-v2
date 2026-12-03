import type { CoolingTier } from '../shared/types.ts';

export interface CoolingConfig {
  coolingDays: number;
  maxFileMb: number;
  hotCacheMaxMb: number;
  autoClassify: boolean;
}

/**
 * Logical Cooling Classification Formula:
 * - ARCHIVED: Manually archived by user (never overridden automatically).
 * - HOT: Accessed within the last (coolingDays / 2) days OR accessed >= 5 times within coolingDays.
 * - WARM: Inactive between (coolingDays / 2) and coolingDays.
 * - COLD: Inactive for >= coolingDays.
 */
export function computeLogicalTier(
  lastAccessedAt: Date,
  accessCount: number,
  currentTier: CoolingTier,
  archivedAt: Date | null,
  coolingDays: number
): CoolingTier {
  if (currentTier === 'ARCHIVED' || archivedAt !== null) {
    return 'ARCHIVED';
  }

  const now = Date.now();
  const inactiveMs = now - lastAccessedAt.getTime();
  const coldThresholdMs = coolingDays * 24 * 60 * 60 * 1000;
  const warmThresholdMs = coldThresholdMs / 2;

  if (inactiveMs >= coldThresholdMs) {
    return 'COLD';
  }
  if (inactiveMs >= warmThresholdMs && accessCount < 5) {
    return 'WARM';
  }
  return 'HOT';
}
