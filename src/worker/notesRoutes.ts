import type { Context, Hono, Next } from 'hono';
import { z } from 'zod';
import { fileMetadataSelect } from './cooling.ts';
import {
  isWorkerFolderInSecureTree,
  verifyWorkerSecureFolderSession,
} from './securityRoutes.ts';
import type { WorkerEnv, WorkerVariables } from './types.ts';

type WorkerApp = Hono<{ Bindings: WorkerEnv; Variables: WorkerVariables }>;
type WorkerCtx = Context<{ Bindings: WorkerEnv; Variables: WorkerVariables }>;
type WorkerAuthMw = (c: WorkerCtx, next: Next) => Promise<Response | void>;

const NOTE_TYPES = [
  'TEXT',
  'HANDWRITING',
  'MIXED',
  'CHECKLIST',
  'DOCUMENT',
  'PDF_ANNOTATION',
] as const;

const PAPER_BACKGROUNDS = ['BLANK', 'RULED', 'GRID', 'DOT'] as const;

function stripHtmlToExcerpt(html: string, plain = ''): string {
  const src = plain.trim().length > 0 ? plain : html.replace(/<[^>]+>/g, ' ');
  return src.replace(/\s+/g, ' ').trim().slice(0, 220);
}

export function registerWorkerNotesRoutes(app: WorkerApp, requireAuth: WorkerAuthMw): void {
  // Paginated lightweight note listing with PostgreSQL case-insensitive search across title/content/notebook/tags
  app.get('/api/notes', requireAuth, async (c) => {
    const prisma = c.get('prisma');
    const filter = c.req.query('filter') || 'all';
    const notebookId = c.req.query('notebookId');
    const tagId = c.req.query('tagId');
    const noteType = c.req.query('noteType');
    const search = (c.req.query('search') || '').trim();
    const sortBy = c.req.query('sortBy') || 'updatedAt';
    const sortOrder = c.req.query('sortOrder') === 'asc' ? 'asc' : 'desc';
    const page = Math.max(1, Number(c.req.query('page')) || 1);
    const limit = Math.min(100, Math.max(1, Number(c.req.query('limit')) || 40));

    const where: Record<string, unknown> = {};
    if (filter === 'trash') {
      where.isDeleted = true;
    } else if (filter === 'archived') {
      where.isDeleted = false;
      where.isArchived = true;
    } else if (filter === 'pinned') {
      where.isDeleted = false;
      where.isArchived = false;
      where.isPinned = true;
    } else if (filter === 'favorites') {
      where.isDeleted = false;
      where.isArchived = false;
      where.isFavorite = true;
    } else {
      where.isDeleted = false;
      where.isArchived = false;
    }

    if (notebookId) {
      where.notebookId = notebookId === 'unfiled' ? null : notebookId;
    }
    if (tagId) {
      where.tags = { some: { tagId } };
    }
    if (noteType && (NOTE_TYPES as readonly string[]).includes(noteType)) {
      where.noteType = noteType;
    }
    if (search) {
      where.OR = [
        { title: { contains: search, mode: 'insensitive' } },
        { content: { contains: search, mode: 'insensitive' } },
        { excerpt: { contains: search, mode: 'insensitive' } },
        { notebook: { name: { contains: search, mode: 'insensitive' } } },
        { tags: { some: { tag: { name: { contains: search, mode: 'insensitive' } } } } },
      ];
    }

    const orderBy: Array<Record<string, 'asc' | 'desc'>> = [];
    if (filter !== 'recent' && filter !== 'trash') {
      orderBy.push({ isPinned: 'desc' });
    }
    if (sortBy === 'title') orderBy.push({ title: sortOrder });
    else if (sortBy === 'createdAt') orderBy.push({ createdAt: sortOrder });
    else orderBy.push({ updatedAt: sortOrder });

    const [total, rows, allCount, pinnedCount, favCount, archivedCount, trashCount] =
      await Promise.all([
        prisma.note.count({ where }),
        prisma.note.findMany({
          where,
          orderBy,
          skip: (page - 1) * limit,
          take: limit,
          select: {
            id: true,
            fileId: true,
            notebookId: true,
            sourcePdfFileId: true,
            title: true,
            excerpt: true,
            noteType: true,
            color: true,
            isPinned: true,
            isFavorite: true,
            isArchived: true,
            isDeleted: true,
            deletedAt: true,
            version: true,
            createdAt: true,
            updatedAt: true,
            notebook: true,
            tags: { include: { tag: true } },
            _count: { select: { pages: true, attachments: true, revisions: true } },
          },
        }),
        prisma.note.count({ where: { isDeleted: false, isArchived: false } }),
        prisma.note.count({ where: { isDeleted: false, isArchived: false, isPinned: true } }),
        prisma.note.count({ where: { isDeleted: false, isArchived: false, isFavorite: true } }),
        prisma.note.count({ where: { isDeleted: false, isArchived: true } }),
        prisma.note.count({ where: { isDeleted: true } }),
      ]);

    const notes = rows.map((r) => ({
      ...r,
      content: r.excerpt,
      tags: r.tags.map((rel) => rel.tag),
    }));

    return c.json({
      notes,
      counts: {
        all: allCount,
        pinned: pinnedCount,
        favorites: favCount,
        archived: archivedCount,
        trash: trashCount,
      },
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  });

  app.post('/api/notes', requireAuth, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = z
      .object({
        title: z.string().trim().max(200).optional().default('Untitled Note'),
        content: z.string().max(500000).optional().default(''),
        contentHtml: z.string().max(1000000).optional().default(''),
        checklistJson: z.string().max(200000).nullable().optional(),
        noteType: z.enum(NOTE_TYPES).optional().default('TEXT'),
        color: z.string().trim().max(32).optional().default('#111722'),
        notebookId: z.string().uuid().nullable().optional(),
        fileId: z.string().uuid().nullable().optional(),
        sourcePdfFileId: z.string().uuid().nullable().optional(),
        tagIds: z.array(z.string().uuid()).optional(),
        paperBackground: z.enum(PAPER_BACKGROUNDS).optional().default('BLANK'),
      })
      .safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || 'Invalid note payload' }, 400);
    }

    const prisma = c.get('prisma');
    const data = parsed.data;

    if (data.sourcePdfFileId) {
      const pdf = await prisma.file.findUnique({
        where: { id: data.sourcePdfFileId },
        select: { id: true, folderId: true },
      });
      if (!pdf) return c.json({ error: 'Source PDF not found' }, 404);
      if (
        (await isWorkerFolderInSecureTree(prisma, pdf.folderId)) &&
        !(await verifyWorkerSecureFolderSession(c, false))
      ) {
        return c.json({ error: 'Secure Folder is locked', code: 'SECURE_FOLDER_LOCKED' }, 403);
      }
    }

    const created = await prisma.note.create({
      data: {
        title: data.title.trim() || 'Untitled Note',
        content: data.content,
        contentHtml: data.contentHtml,
        checklistJson:
          data.checklistJson ??
          (data.noteType === 'CHECKLIST'
            ? JSON.stringify([{ id: crypto.randomUUID(), text: '', checked: false }])
            : null),
        excerpt: stripHtmlToExcerpt(data.contentHtml, data.content),
        noteType: data.noteType,
        color: data.color,
        notebookId: data.notebookId ?? null,
        fileId: data.fileId ?? null,
        sourcePdfFileId: data.sourcePdfFileId ?? null,
        pages:
          data.noteType === 'HANDWRITING' || data.noteType === 'MIXED'
            ? {
                create: {
                  pageNumber: 1,
                  background: data.paperBackground,
                  width: 1200,
                  height: 1500,
                  strokesJson: '[]',
                },
              }
            : undefined,
        tags:
          data.tagIds && data.tagIds.length > 0
            ? { create: Array.from(new Set(data.tagIds)).map((tagId) => ({ tagId })) }
            : undefined,
      },
      include: {
        notebook: true,
        pages: { orderBy: { pageNumber: 'asc' } },
        attachments: { include: { file: { select: fileMetadataSelect } } },
        tags: { include: { tag: true } },
        sourcePdfFile: { select: fileMetadataSelect },
        _count: { select: { pages: true, attachments: true, revisions: true } },
      },
    });

    return c.json({ note: { ...created, tags: created.tags.map((r) => r.tag) } }, 201);
  });

  app.get('/api/notes/:id', requireAuth, async (c) => {
    const prisma = c.get('prisma');
    const note = await prisma.note.findUnique({
      where: { id: c.req.param('id') },
      include: {
        notebook: true,
        pages: { orderBy: { pageNumber: 'asc' } },
        attachments: { include: { file: { select: fileMetadataSelect } } },
        tags: { include: { tag: true } },
        sourcePdfFile: { select: fileMetadataSelect },
        _count: { select: { pages: true, attachments: true, revisions: true } },
      },
    });
    if (!note) return c.json({ error: 'Note not found' }, 404);
    if (
      note.sourcePdfFile &&
      (await isWorkerFolderInSecureTree(prisma, note.sourcePdfFile.folderId)) &&
      !(await verifyWorkerSecureFolderSession(c, false))
    ) {
      return c.json({ error: 'Secure Folder is locked', code: 'SECURE_FOLDER_LOCKED' }, 403);
    }

    return c.json({ note: { ...note, tags: note.tags.map((r) => r.tag) } });
  });

  app.patch('/api/notes/:id', requireAuth, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = z
      .object({
        title: z.string().trim().min(1).max(200).optional(),
        content: z.string().max(500000).optional(),
        contentHtml: z.string().max(1000000).optional(),
        checklistJson: z.string().max(200000).nullable().optional(),
        noteType: z.enum(NOTE_TYPES).optional(),
        color: z.string().trim().max(32).optional(),
        notebookId: z.string().uuid().nullable().optional(),
        isPinned: z.boolean().optional(),
        isFavorite: z.boolean().optional(),
        isArchived: z.boolean().optional(),
        tagIds: z.array(z.string().uuid()).optional(),
        expectedVersion: z.number().int().positive().optional(),
        createRevision: z.boolean().optional(),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'Invalid note update' }, 400);

    const prisma = c.get('prisma');
    const existing = await prisma.note.findUnique({
      where: { id: c.req.param('id') },
      include: { sourcePdfFile: { select: { folderId: true } } },
    });
    if (!existing) return c.json({ error: 'Note not found' }, 404);
    if (
      existing.sourcePdfFile &&
      (await isWorkerFolderInSecureTree(prisma, existing.sourcePdfFile.folderId)) &&
      !(await verifyWorkerSecureFolderSession(c, false))
    ) {
      return c.json({ error: 'Secure Folder is locked', code: 'SECURE_FOLDER_LOCKED' }, 403);
    }

    if (
      parsed.data.expectedVersion !== undefined &&
      parsed.data.expectedVersion < existing.version
    ) {
      return c.json(
        {
          error: 'Note was modified elsewhere. Resolve version conflict before saving.',
          code: 'VERSION_CONFLICT',
          serverVersion: existing.version,
        },
        409
      );
    }

    const d = parsed.data;
    if (d.createRevision) {
      await prisma.noteRevision.create({
        data: {
          noteId: existing.id,
          version: existing.version,
          title: existing.title,
          content: existing.content,
          contentHtml: existing.contentHtml,
          summary: existing.excerpt.slice(0, 100),
        },
      });
    }

    const nextContent = d.content ?? existing.content;
    const nextHtml = d.contentHtml ?? existing.contentHtml;

    const updated = await prisma.$transaction(async (tx) => {
      if (d.tagIds !== undefined) {
        await tx.noteTagRelation.deleteMany({ where: { noteId: existing.id } });
        if (d.tagIds.length > 0) {
          await tx.noteTagRelation.createMany({
            data: Array.from(new Set(d.tagIds)).map((tagId) => ({ noteId: existing.id, tagId })),
            skipDuplicates: true,
          });
        }
      }

      return tx.note.update({
        where: { id: existing.id },
        data: {
          title: d.title,
          content: d.content,
          contentHtml: d.contentHtml,
          checklistJson: d.checklistJson,
          noteType: d.noteType,
          color: d.color,
          notebookId: d.notebookId,
          isPinned: d.isPinned,
          isFavorite: d.isFavorite,
          isArchived: d.isArchived,
          excerpt: stripHtmlToExcerpt(nextHtml, nextContent),
          version: { increment: 1 },
        },
        include: {
          notebook: true,
          pages: { orderBy: { pageNumber: 'asc' } },
          attachments: { include: { file: { select: fileMetadataSelect } } },
          tags: { include: { tag: true } },
          sourcePdfFile: { select: fileMetadataSelect },
          _count: { select: { pages: true, attachments: true, revisions: true } },
        },
      });
    });

    return c.json({ note: { ...updated, tags: updated.tags.map((r) => r.tag) } });
  });

  app.delete('/api/notes/:id', requireAuth, async (c) => {
    const prisma = c.get('prisma');
    const id = c.req.param('id');
    const existing = await prisma.note.findUnique({
      where: { id },
      include: { sourcePdfFile: { select: { folderId: true } } },
    });
    if (!existing) return c.json({ error: 'Note not found' }, 404);
    if (
      existing.sourcePdfFile &&
      (await isWorkerFolderInSecureTree(prisma, existing.sourcePdfFile.folderId)) &&
      !(await verifyWorkerSecureFolderSession(c, false))
    ) {
      return c.json({ error: 'Secure Folder is locked', code: 'SECURE_FOLDER_LOCKED' }, 403);
    }

    const permanent = c.req.query('permanent') === 'true' || existing.isDeleted;
    if (permanent) {
      await prisma.note.delete({ where: { id } });
      return c.json({ deletedId: id, permanent: true });
    }

    const note = await prisma.note.update({
      where: { id },
      data: { isDeleted: true, isPinned: false, deletedAt: new Date() },
    });
    return c.json({ deletedId: id, permanent: false, note });
  });

  app.post('/api/notes/:id/restore', requireAuth, async (c) => {
    const prisma = c.get('prisma');
    const note = await prisma.note.update({
      where: { id: c.req.param('id') },
      data: { isDeleted: false, deletedAt: null, isArchived: false },
    });
    return c.json({ note });
  });

  app.post('/api/notes/:id/archive', requireAuth, async (c) => {
    const prisma = c.get('prisma');
    const existing = await prisma.note.findUnique({ where: { id: c.req.param('id') } });
    if (!existing) return c.json({ error: 'Note not found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { archived?: boolean };
    const nextArchived = typeof body.archived === 'boolean' ? body.archived : !existing.isArchived;
    const note = await prisma.note.update({
      where: { id: existing.id },
      data: { isArchived: nextArchived, isPinned: nextArchived ? false : existing.isPinned },
    });
    return c.json({ note });
  });

  app.post('/api/notes/:id/pin', requireAuth, async (c) => {
    const prisma = c.get('prisma');
    const existing = await prisma.note.findUnique({ where: { id: c.req.param('id') } });
    if (!existing) return c.json({ error: 'Note not found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { pinned?: boolean };
    const note = await prisma.note.update({
      where: { id: existing.id },
      data: { isPinned: typeof body.pinned === 'boolean' ? body.pinned : !existing.isPinned },
    });
    return c.json({ note });
  });

  app.post('/api/notes/:id/favorite', requireAuth, async (c) => {
    const prisma = c.get('prisma');
    const existing = await prisma.note.findUnique({ where: { id: c.req.param('id') } });
    if (!existing) return c.json({ error: 'Note not found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { favorite?: boolean };
    const note = await prisma.note.update({
      where: { id: existing.id },
      data: {
        isFavorite: typeof body.favorite === 'boolean' ? body.favorite : !existing.isFavorite,
      },
    });
    return c.json({ note });
  });

  app.post('/api/notes/bulk', requireAuth, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = z
      .object({
        ids: z.array(z.string().uuid()).min(1).max(200),
        action: z.enum(['delete', 'permanent_delete', 'restore', 'archive', 'unarchive', 'move']),
        notebookId: z.string().uuid().nullable().optional(),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'Invalid bulk action' }, 400);

    const prisma = c.get('prisma');
    const { ids, action, notebookId } = parsed.data;
    if (action === 'permanent_delete') {
      const res = await prisma.note.deleteMany({ where: { id: { in: ids } } });
      return c.json({ affected: res.count, action });
    }
    const dataMap = {
      delete: { isDeleted: true, isPinned: false, deletedAt: new Date() },
      restore: { isDeleted: false, deletedAt: null, isArchived: false },
      archive: { isArchived: true, isPinned: false },
      unarchive: { isArchived: false },
      move: { notebookId: notebookId ?? null },
    };
    const res = await prisma.note.updateMany({ where: { id: { in: ids } }, data: dataMap[action] });
    return c.json({ affected: res.count, action });
  });

  // Notebooks
  app.get('/api/notebooks', requireAuth, async (c) => {
    const notebooks = await c.get('prisma').notebook.findMany({
      orderBy: { name: 'asc' },
      include: {
        _count: { select: { notes: { where: { isDeleted: false, isArchived: false } } } },
      },
    });
    return c.json({ notebooks });
  });

  app.post('/api/notebooks', requireAuth, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = z
      .object({
        name: z.string().trim().min(1).max(100),
        color: z.string().trim().max(32).optional().default('#3B82F6'),
        icon: z.string().trim().max(32).optional().default('book'),
        parentId: z.string().uuid().nullable().optional(),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'Invalid notebook' }, 400);
    const notebook = await c.get('prisma').notebook.create({
      data: {
        name: parsed.data.name,
        color: parsed.data.color,
        icon: parsed.data.icon,
        parentId: parsed.data.parentId ?? null,
      },
    });
    return c.json({ notebook: { ...notebook, _count: { notes: 0 } } }, 201);
  });

  app.patch('/api/notebooks/:id', requireAuth, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = z
      .object({
        name: z.string().trim().min(1).max(100).optional(),
        color: z.string().trim().max(32).optional(),
        icon: z.string().trim().max(32).optional(),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'Invalid notebook update' }, 400);
    const notebook = await c.get('prisma').notebook.update({
      where: { id: c.req.param('id') },
      data: parsed.data,
    });
    return c.json({ notebook });
  });

  app.delete('/api/notebooks/:id', requireAuth, async (c) => {
    const id = c.req.param('id');
    await c.get('prisma').notebook.delete({ where: { id } });
    return c.json({ deletedId: id });
  });

  // Tags
  app.get('/api/note-tags', requireAuth, async (c) => {
    const tags = await c.get('prisma').noteTag.findMany({
      orderBy: { name: 'asc' },
      include: { _count: { select: { notes: true } } },
    });
    return c.json({ tags });
  });

  app.post('/api/note-tags', requireAuth, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = z
      .object({
        name: z.string().trim().min(1).max(40),
        color: z.string().trim().max(32).optional().default('#3B82F6'),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'Valid tag name required' }, 400);
    const clean = parsed.data.name.toLowerCase().replace(/^#+/, '');
    const prisma = c.get('prisma');
    const tag = await prisma.noteTag.upsert({
      where: { name: clean },
      update: {},
      create: { name: clean, color: parsed.data.color },
    });
    return c.json({ tag }, 201);
  });

  app.delete('/api/note-tags/:id', requireAuth, async (c) => {
    const id = c.req.param('id');
    await c.get('prisma').noteTag.delete({ where: { id } });
    return c.json({ deletedId: id });
  });

  // Handwriting pages
  app.get('/api/notes/:id/pages', requireAuth, async (c) => {
    const pages = await c.get('prisma').notePage.findMany({
      where: { noteId: c.req.param('id') },
      orderBy: { pageNumber: 'asc' },
    });
    return c.json({ pages });
  });

  app.post('/api/notes/:id/pages', requireAuth, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = z
      .object({
        background: z.enum(PAPER_BACKGROUNDS).optional().default('BLANK'),
        width: z.number().int().min(400).max(4000).optional().default(1200),
        height: z.number().int().min(400).max(4000).optional().default(1500),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'Invalid page config' }, 400);

    const prisma = c.get('prisma');
    const noteId = c.req.param('id');
    if (!noteId) return c.json({ error: 'Note ID is required' }, 400);
    const last = await prisma.notePage.findFirst({
      where: { noteId },
      orderBy: { pageNumber: 'desc' },
    });
    const page = await prisma.notePage.create({
      data: {
        noteId,
        pageNumber: (last?.pageNumber || 0) + 1,
        background: parsed.data.background,
        width: parsed.data.width,
        height: parsed.data.height,
        strokesJson: '[]',
      },
    });
    return c.json({ page }, 201);
  });

  app.patch('/api/notes/:id/pages/:pageId', requireAuth, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = z
      .object({
        background: z.enum(PAPER_BACKGROUNDS).optional(),
        strokesJson: z.string().max(4000000).optional(),
        thumbnailDataUrl: z.string().max(250000).nullable().optional(),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'Invalid page update' }, 400);

    const prisma = c.get('prisma');
    const noteId = c.req.param('id');
    const pageId = c.req.param('pageId');
    const existingPage = await prisma.notePage.findUnique({ where: { id: pageId } });
    if (!existingPage || existingPage.noteId !== noteId) {
      return c.json({ error: 'Page not found' }, 404);
    }

    const page = await prisma.notePage.update({
      where: { id: pageId },
      data: parsed.data,
    });
    return c.json({ page });
  });

  app.delete('/api/notes/:id/pages/:pageId', requireAuth, async (c) => {
    const prisma = c.get('prisma');
    const noteId = c.req.param('id');
    const pageId = c.req.param('pageId');
    const existingPage = await prisma.notePage.findUnique({ where: { id: pageId } });
    if (!existingPage || existingPage.noteId !== noteId) {
      return c.json({ error: 'Page not found' }, 404);
    }
    await prisma.notePage.delete({ where: { id: pageId } });
    const pages = await prisma.notePage.findMany({
      where: { noteId },
      orderBy: { pageNumber: 'asc' },
    });
    return c.json({ deletedPageId: pageId, pages });
  });

  // Attachments (links to existing File records)
  app.post('/api/notes/:id/attachments', requireAuth, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = z
      .object({
        fileId: z.string().uuid(),
        displayName: z.string().trim().min(1).max(255).optional(),
        attachmentType: z.enum(['file', 'image', 'pdf', 'document', 'link']).optional(),
        positionJson: z.string().max(10000).nullable().optional(),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'Invalid attachment payload' }, 400);

    const prisma = c.get('prisma');
    const file = await prisma.file.findUnique({ where: { id: parsed.data.fileId } });
    if (!file) return c.json({ error: 'Referenced file not found' }, 404);
    if (
      (await isWorkerFolderInSecureTree(prisma, file.folderId)) &&
      !(await verifyWorkerSecureFolderSession(c, false))
    ) {
      return c.json({ error: 'Secure Folder is locked', code: 'SECURE_FOLDER_LOCKED' }, 403);
    }

    const noteId = c.req.param('id');
    if (!noteId) return c.json({ error: 'Note ID is required' }, 400);

    const attachment = await prisma.noteAttachment.create({
      data: {
        noteId,
        fileId: file.id,
        displayName: parsed.data.displayName || file.name,
        attachmentType:
          parsed.data.attachmentType ||
          (file.mimeType.startsWith('image/')
            ? 'image'
            : file.extension === 'pdf'
            ? 'pdf'
            : 'file'),
        positionJson: parsed.data.positionJson ?? null,
      },
      include: { file: { select: fileMetadataSelect } },
    });
    return c.json({ attachment }, 201);
  });

  app.delete('/api/notes/:id/attachments/:attachmentId', requireAuth, async (c) => {
    const prisma = c.get('prisma');
    const noteId = c.req.param('id');
    const attachmentId = c.req.param('attachmentId');
    const existingAtt = await prisma.noteAttachment.findUnique({ where: { id: attachmentId } });
    if (!existingAtt || existingAtt.noteId !== noteId) {
      return c.json({ error: 'Attachment not found' }, 404);
    }
    await prisma.noteAttachment.delete({ where: { id: attachmentId } });
    return c.json({ deletedAttachmentId: attachmentId });
  });

  // Revisions
  app.get('/api/notes/:id/revisions', requireAuth, async (c) => {
    const revisions = await c.get('prisma').noteRevision.findMany({
      where: { noteId: c.req.param('id') },
      orderBy: { version: 'desc' },
      take: 30,
    });
    return c.json({ revisions });
  });

  app.post('/api/notes/:id/revisions', requireAuth, async (c) => {
    const prisma = c.get('prisma');
    const note = await prisma.note.findUnique({ where: { id: c.req.param('id') } });
    if (!note) return c.json({ error: 'Note not found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { summary?: string };
    const revision = await prisma.noteRevision.create({
      data: {
        noteId: note.id,
        version: note.version,
        title: note.title,
        content: note.content,
        contentHtml: note.contentHtml,
        summary: body.summary?.trim().slice(0, 120) || note.excerpt.slice(0, 100),
      },
    });
    return c.json({ revision }, 201);
  });

  app.post('/api/notes/:id/revisions/:revisionId/restore', requireAuth, async (c) => {
    const prisma = c.get('prisma');
    const rev = await prisma.noteRevision.findUnique({ where: { id: c.req.param('revisionId') } });
    if (!rev || rev.noteId !== c.req.param('id')) {
      return c.json({ error: 'Revision not found' }, 404);
    }
    const note = await prisma.note.update({
      where: { id: rev.noteId },
      data: {
        title: rev.title,
        content: rev.content,
        contentHtml: rev.contentHtml,
        excerpt: stripHtmlToExcerpt(rev.contentHtml, rev.content),
        version: { increment: 1 },
      },
      include: {
        notebook: true,
        pages: { orderBy: { pageNumber: 'asc' } },
        attachments: { include: { file: { select: fileMetadataSelect } } },
        tags: { include: { tag: true } },
        sourcePdfFile: { select: fileMetadataSelect },
      },
    });
    return c.json({ note: { ...note, tags: note.tags.map((r) => r.tag) } });
  });

  // Non-destructive PDF Annotations (stored in PostgreSQL separately from original stored PDF)
  app.get('/api/pdf-annotations/:fileId', requireAuth, async (c) => {
    const prisma = c.get('prisma');
    const file = await prisma.file.findUnique({
      where: { id: c.req.param('fileId') },
      select: { id: true, folderId: true },
    });
    if (!file) return c.json({ error: 'PDF file not found' }, 404);
    if (
      (await isWorkerFolderInSecureTree(prisma, file.folderId)) &&
      !(await verifyWorkerSecureFolderSession(c, false))
    ) {
      return c.json({ error: 'Secure Folder is locked', code: 'SECURE_FOLDER_LOCKED' }, 403);
    }

    const pages = await prisma.noteAnnotation.findMany({
      where: { fileId: file.id },
      orderBy: { pageNumber: 'asc' },
    });
    return c.json({ fileId: file.id, pages });
  });

  app.put('/api/pdf-annotations/:fileId/pages/:pageNumber', requireAuth, async (c) => {
    const pageNum = Number(c.req.param('pageNumber'));
    if (!Number.isInteger(pageNum) || pageNum < 1 || pageNum > 5000) {
      return c.json({ error: 'Invalid PDF page number' }, 400);
    }
    const body = await c.req.json().catch(() => ({}));
    const parsed = z
      .object({
        noteId: z.string().uuid().nullable().optional(),
        strokesJson: z.string().max(4000000).optional().default('[]'),
        highlightsJson: z.string().max(1000000).optional().default('[]'),
        textBoxesJson: z.string().max(1000000).optional().default('[]'),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'Invalid annotation payload' }, 400);

    const prisma = c.get('prisma');
    const file = await prisma.file.findUnique({
      where: { id: c.req.param('fileId') },
      select: { id: true, folderId: true },
    });
    if (!file) return c.json({ error: 'PDF file not found' }, 404);
    if (
      (await isWorkerFolderInSecureTree(prisma, file.folderId)) &&
      !(await verifyWorkerSecureFolderSession(c, false))
    ) {
      return c.json({ error: 'Secure Folder is locked', code: 'SECURE_FOLDER_LOCKED' }, 403);
    }

    const annotation = await prisma.noteAnnotation.upsert({
      where: { fileId_pageNumber: { fileId: file.id, pageNumber: pageNum } },
      update: {
        strokesJson: parsed.data.strokesJson,
        highlightsJson: parsed.data.highlightsJson,
        textBoxesJson: parsed.data.textBoxesJson,
        noteId: parsed.data.noteId ?? undefined,
      },
      create: {
        fileId: file.id,
        noteId: parsed.data.noteId ?? null,
        pageNumber: pageNum,
        strokesJson: parsed.data.strokesJson,
        highlightsJson: parsed.data.highlightsJson,
        textBoxesJson: parsed.data.textBoxesJson,
      },
    });
    return c.json({ annotation });
  });
}
