-- Backward-compatible additive migration for Notes Module, Automatic Session Timeout, and Secure Folder

-- CreateEnums
CREATE TYPE "NoteType" AS ENUM ('TEXT', 'HANDWRITING', 'MIXED', 'CHECKLIST', 'DOCUMENT', 'PDF_ANNOTATION');
CREATE TYPE "PaperBackground" AS ENUM ('BLANK', 'RULED', 'GRID', 'DOT');

-- Extend refresh_tokens for backend-enforced inactivity timeout
ALTER TABLE "refresh_tokens"
  ADD COLUMN IF NOT EXISTS "sessionId" UUID,
  ADD COLUMN IF NOT EXISTS "lastActivityAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN IF NOT EXISTS "inactivityExpiresAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "browserSessionOnly" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS "refresh_tokens_sessionId_idx" ON "refresh_tokens"("sessionId");
CREATE INDEX IF NOT EXISTS "refresh_tokens_inactivityExpiresAt_idx" ON "refresh_tokens"("inactivityExpiresAt");

-- Extend folders for single Secure Folder root
ALTER TABLE "folders"
  ADD COLUMN IF NOT EXISTS "isSecureRoot" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS "folders_isSecureRoot_idx" ON "folders"("isSecureRoot");

-- Create SecureFolderConfig & SecureFolderSession
CREATE TABLE IF NOT EXISTS "secure_folder_configs" (
  "id" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "passwordHash" TEXT NOT NULL,
  "timeoutMinutes" INTEGER NOT NULL DEFAULT 5,
  "failedAttempts" INTEGER NOT NULL DEFAULT 0,
  "lockedUntil" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "secure_folder_configs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "secure_folder_configs_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "secure_folder_configs_userId_key" ON "secure_folder_configs"("userId");

CREATE TABLE IF NOT EXISTS "secure_folder_sessions" (
  "id" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "parentSessionId" UUID NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "lastActivityAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "revokedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "secure_folder_sessions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "secure_folder_sessions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "secure_folder_sessions_tokenHash_key" ON "secure_folder_sessions"("tokenHash");
CREATE INDEX IF NOT EXISTS "secure_folder_sessions_userId_idx" ON "secure_folder_sessions"("userId");
CREATE INDEX IF NOT EXISTS "secure_folder_sessions_parentSessionId_idx" ON "secure_folder_sessions"("parentSessionId");
CREATE INDEX IF NOT EXISTS "secure_folder_sessions_expiresAt_idx" ON "secure_folder_sessions"("expiresAt");

-- Create notebooks
CREATE TABLE IF NOT EXISTS "notebooks" (
  "id" UUID NOT NULL,
  "name" TEXT NOT NULL,
  "color" TEXT NOT NULL DEFAULT '#3B82F6',
  "icon" TEXT NOT NULL DEFAULT 'book',
  "parentId" UUID,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "notebooks_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "notebooks_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "notebooks"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "notebooks_parentId_idx" ON "notebooks"("parentId");
CREATE INDEX IF NOT EXISTS "notebooks_name_idx" ON "notebooks"("name");

-- Extend notes additively (preserve existing fileId values while making standalone notes nullable)
ALTER TABLE "notes" ALTER COLUMN "fileId" DROP NOT NULL;
ALTER TABLE "notes" ALTER COLUMN "content" SET DEFAULT '';

ALTER TABLE "notes"
  ADD COLUMN IF NOT EXISTS "notebookId" UUID,
  ADD COLUMN IF NOT EXISTS "sourcePdfFileId" UUID,
  ADD COLUMN IF NOT EXISTS "contentHtml" TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS "checklistJson" TEXT,
  ADD COLUMN IF NOT EXISTS "excerpt" TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS "noteType" "NoteType" NOT NULL DEFAULT 'TEXT',
  ADD COLUMN IF NOT EXISTS "color" TEXT NOT NULL DEFAULT '#111722',
  ADD COLUMN IF NOT EXISTS "isPinned" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "isFavorite" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "isArchived" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "isDeleted" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "version" INTEGER NOT NULL DEFAULT 1;

DO $$ BEGIN
  ALTER TABLE "notes" ADD CONSTRAINT "notes_notebookId_fkey" FOREIGN KEY ("notebookId") REFERENCES "notebooks"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "notes" ADD CONSTRAINT "notes_sourcePdfFileId_fkey" FOREIGN KEY ("sourcePdfFileId") REFERENCES "files"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS "notes_notebookId_idx" ON "notes"("notebookId");
CREATE INDEX IF NOT EXISTS "notes_sourcePdfFileId_idx" ON "notes"("sourcePdfFileId");
CREATE INDEX IF NOT EXISTS "notes_isDeleted_isArchived_isPinned_updatedAt_idx" ON "notes"("isDeleted", "isArchived", "isPinned", "updatedAt");
CREATE INDEX IF NOT EXISTS "notes_isFavorite_idx" ON "notes"("isFavorite");
CREATE INDEX IF NOT EXISTS "notes_noteType_idx" ON "notes"("noteType");
CREATE INDEX IF NOT EXISTS "notes_title_idx" ON "notes"("title");

-- Create note_pages
CREATE TABLE IF NOT EXISTS "note_pages" (
  "id" UUID NOT NULL,
  "noteId" UUID NOT NULL,
  "pageNumber" INTEGER NOT NULL,
  "background" "PaperBackground" NOT NULL DEFAULT 'BLANK',
  "width" INTEGER NOT NULL DEFAULT 1200,
  "height" INTEGER NOT NULL DEFAULT 1600,
  "strokesJson" TEXT NOT NULL DEFAULT '[]',
  "thumbnailDataUrl" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "note_pages_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "note_pages_noteId_fkey" FOREIGN KEY ("noteId") REFERENCES "notes"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "note_pages_noteId_pageNumber_key" ON "note_pages"("noteId", "pageNumber");
CREATE INDEX IF NOT EXISTS "note_pages_noteId_idx" ON "note_pages"("noteId");

-- Create note_attachments
CREATE TABLE IF NOT EXISTS "note_attachments" (
  "id" UUID NOT NULL,
  "noteId" UUID NOT NULL,
  "fileId" UUID NOT NULL,
  "displayName" TEXT NOT NULL,
  "attachmentType" TEXT NOT NULL DEFAULT 'file',
  "positionJson" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "note_attachments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "note_attachments_noteId_fkey" FOREIGN KEY ("noteId") REFERENCES "notes"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "note_attachments_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "files"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "note_attachments_noteId_idx" ON "note_attachments"("noteId");
CREATE INDEX IF NOT EXISTS "note_attachments_fileId_idx" ON "note_attachments"("fileId");

-- Create note_tags & note_tag_relations
CREATE TABLE IF NOT EXISTS "note_tags" (
  "id" UUID NOT NULL,
  "name" TEXT NOT NULL,
  "color" TEXT NOT NULL DEFAULT '#3B82F6',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "note_tags_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "note_tags_name_key" ON "note_tags"("name");

CREATE TABLE IF NOT EXISTS "note_tag_relations" (
  "noteId" UUID NOT NULL,
  "tagId" UUID NOT NULL,
  CONSTRAINT "note_tag_relations_pkey" PRIMARY KEY ("noteId", "tagId"),
  CONSTRAINT "note_tag_relations_noteId_fkey" FOREIGN KEY ("noteId") REFERENCES "notes"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "note_tag_relations_tagId_fkey" FOREIGN KEY ("tagId") REFERENCES "note_tags"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "note_tag_relations_tagId_idx" ON "note_tag_relations"("tagId");

-- Create note_revisions
CREATE TABLE IF NOT EXISTS "note_revisions" (
  "id" UUID NOT NULL,
  "noteId" UUID NOT NULL,
  "version" INTEGER NOT NULL,
  "title" TEXT NOT NULL,
  "content" TEXT NOT NULL,
  "contentHtml" TEXT NOT NULL DEFAULT '',
  "summary" TEXT NOT NULL DEFAULT '',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "note_revisions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "note_revisions_noteId_fkey" FOREIGN KEY ("noteId") REFERENCES "notes"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "note_revisions_noteId_version_idx" ON "note_revisions"("noteId", "version");

-- Create note_annotations (PDF annotations persisted separately from original PDFs)
CREATE TABLE IF NOT EXISTS "note_annotations" (
  "id" UUID NOT NULL,
  "fileId" UUID NOT NULL,
  "noteId" UUID,
  "pageNumber" INTEGER NOT NULL,
  "strokesJson" TEXT NOT NULL DEFAULT '[]',
  "highlightsJson" TEXT NOT NULL DEFAULT '[]',
  "textBoxesJson" TEXT NOT NULL DEFAULT '[]',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "note_annotations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "note_annotations_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "files"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "note_annotations_noteId_fkey" FOREIGN KEY ("noteId") REFERENCES "notes"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "note_annotations_fileId_pageNumber_key" ON "note_annotations"("fileId", "pageNumber");
CREATE INDEX IF NOT EXISTS "note_annotations_fileId_idx" ON "note_annotations"("fileId");
CREATE INDEX IF NOT EXISTS "note_annotations_noteId_idx" ON "note_annotations"("noteId");
