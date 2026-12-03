import { PrismaClient } from '@prisma/client';

let prismaSingleton: PrismaClient | null = null;

export function hasPostgresDatabase(): boolean {
  const url = process.env.DATABASE_URL?.trim();
  return Boolean(url && (url.startsWith('postgres://') || url.startsWith('postgresql://')));
}

export function getNodePrismaClient(): PrismaClient | null {
  if (!hasPostgresDatabase()) return null;
  if (!prismaSingleton) {
    prismaSingleton = new PrismaClient();
  }
  return prismaSingleton;
}
