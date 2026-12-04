import type { PrismaClient } from '@prisma/client';

export interface WorkerFetcher {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export interface WorkerScheduledController {
  readonly scheduledTime: number;
  readonly cron: string;
  noRetry(): void;
}

export interface WorkerEnv {
  DATABASE_URL: string;
  DIRECT_URL?: string;
  JWT_SECRET: string;
  JWT_REFRESH_SECRET: string;
  CLOUDINARY_CLOUD_NAME: string;
  CLOUDINARY_API_KEY: string;
  CLOUDINARY_API_SECRET: string;
  MAX_FILE_MB?: string;
  HOT_CACHE_MAX_MB?: string;
  COOLING_DAYS?: string;
  MASTER_PASSWORD?: string;
  ALLOWED_ORIGINS?: string;
  ASSETS?: WorkerFetcher;
}

export interface WorkerVariables {
  prisma: PrismaClient;
  authUser?: {
    id: string;
    tokenVersion: number;
    sessionId: string | null;
  };
  streamSfSessionId?: string | null;
}
