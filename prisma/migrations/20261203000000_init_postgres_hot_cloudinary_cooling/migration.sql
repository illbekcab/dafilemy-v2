-- CreateEnum
CREATE TYPE "StorageProvider" AS ENUM ('POSTGRES_HOT', 'CLOUDINARY');
CREATE TYPE "StorageStatus" AS ENUM ('PENDING', 'ACTIVE', 'ARCHIVED', 'FAILED', 'DELETING');
CREATE TYPE "CoolingTier" AS ENUM ('HOT', 'WARM', 'COLD', 'ARCHIVED');
CREATE TYPE "UploadJobStatus" AS ENUM ('INITIATED', 'COMPLETED', 'FAILED', 'CLEANED');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "tokenVersion" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "refresh_tokens" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "refresh_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "folders" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "parentId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "folders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "files" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "originalName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "extension" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "checksum" TEXT NOT NULL,
    "folderId" UUID,
    "storageProvider" "StorageProvider" NOT NULL DEFAULT 'POSTGRES_HOT',
    "storageStatus" "StorageStatus" NOT NULL DEFAULT 'PENDING',
    "coolingTier" "CoolingTier" NOT NULL DEFAULT 'HOT',
    "accessCount" INTEGER NOT NULL DEFAULT 1,
    "hotData" BYTEA,
    "cloudinaryPublicId" TEXT NOT NULL,
    "cloudinaryResourceType" TEXT NOT NULL,
    "cloudinaryFormat" TEXT,
    "cooledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "lastAccessedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "archivedAt" TIMESTAMP(3),
    CONSTRAINT "files_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notes" (
    "id" UUID NOT NULL,
    "fileId" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "system_configs" (
    "id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "system_configs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "upload_jobs" (
    "id" UUID NOT NULL,
    "fileId" UUID NOT NULL,
    "status" "UploadJobStatus" NOT NULL DEFAULT 'INITIATED',
    "errorMessage" TEXT,
    "retryCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "upload_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "refresh_tokens_tokenHash_key" ON "refresh_tokens"("tokenHash");
CREATE INDEX "refresh_tokens_userId_idx" ON "refresh_tokens"("userId");
CREATE INDEX "refresh_tokens_expiresAt_idx" ON "refresh_tokens"("expiresAt");
CREATE INDEX "folders_parentId_idx" ON "folders"("parentId");
CREATE INDEX "folders_name_idx" ON "folders"("name");
CREATE UNIQUE INDEX "folders_parentId_name_key" ON "folders"("parentId", "name");
CREATE UNIQUE INDEX "files_cloudinaryPublicId_key" ON "files"("cloudinaryPublicId");
CREATE INDEX "files_folderId_idx" ON "files"("folderId");
CREATE INDEX "files_name_idx" ON "files"("name");
CREATE INDEX "files_extension_idx" ON "files"("extension");
CREATE INDEX "files_storageProvider_idx" ON "files"("storageProvider");
CREATE INDEX "files_storageStatus_idx" ON "files"("storageStatus");
CREATE INDEX "files_coolingTier_idx" ON "files"("coolingTier");
CREATE INDEX "files_checksum_idx" ON "files"("checksum");
CREATE INDEX "files_lastAccessedAt_idx" ON "files"("lastAccessedAt");
CREATE INDEX "files_createdAt_idx" ON "files"("createdAt");
CREATE INDEX "notes_fileId_idx" ON "notes"("fileId");
CREATE UNIQUE INDEX "system_configs_key_key" ON "system_configs"("key");
CREATE INDEX "upload_jobs_fileId_idx" ON "upload_jobs"("fileId");
CREATE INDEX "upload_jobs_status_createdAt_idx" ON "upload_jobs"("status", "createdAt");

-- AddForeignKey
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "folders" ADD CONSTRAINT "folders_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "folders"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "files" ADD CONSTRAINT "files_folderId_fkey" FOREIGN KEY ("folderId") REFERENCES "folders"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "notes" ADD CONSTRAINT "notes_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "files"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "upload_jobs" ADD CONSTRAINT "upload_jobs_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "files"("id") ON DELETE CASCADE ON UPDATE CASCADE;
