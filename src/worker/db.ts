import { PrismaNeon } from '@prisma/adapter-neon';
import { PrismaClient } from '@prisma/client';

/**
 * Instantiates a PrismaClient backed by Neon's serverless driver adapter
 * for Cloudflare Workers HTTP/WebSocket edge execution.
 */
export function createWorkerPrismaClient(databaseUrl: string): PrismaClient {
  const adapter = new PrismaNeon({ connectionString: databaseUrl });
  return new PrismaClient({ adapter });
}
