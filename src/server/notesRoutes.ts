import crypto from 'node:crypto';
import type { Express, NextFunction, Response } from 'express';
import { z } from 'zod';
import type {
  NotebookItem,
  NoteAttachmentItem,
  NoteItem,
  NotePageItem,
  NoteTagItem,
  NoteType,
  PaperBackground,
} from '../shared/types.ts';
import {
  isFolderInSecureTree,
  loadVault,
  saveVault,
  stripHtmlToExcerpt,
  type VaultData,
} from './store.ts';
import { verifySecureFolderSession, type AuthedRequest } from './securityMiddleware.ts';

type AuthMiddleware = (req: AuthedRequest, res: Response, next: NextFunction) => unknown;

const NOTE_TYPES = [
  'TEXT',
  'HANDWRITING',
  'MIXED',
  'CHECKLIST',
  'DOCUMENT',
  'PDF_ANNOTATION',
] as const;

const PAPER_BACKGROUNDS = ['BLANK', 'RULED', 'GRID', 'DOT'] as const;

function hydrateNoteSummary(vault: VaultData, note: NoteItem): NoteItem {
  const notebook = note.notebookId
    ? vault.notebooks.find((nb) => nb.id === note.notebookId) || null
    : null;
  const tagIds = new Set(
    vault.noteTagRelations.filter((r) => r.noteId === note.id).map((r) => r.tagId)
  );
  const tags = vault.noteTags.filter((t) => tagIds.has(t.id));
  const pagesCount = vault.notePages.filter((p) => p.noteId === note.id).length;
  const attachmentsCount = vault.noteAttachments.filter((a) => a.noteId === note.id).length;
  const revisionsCount = vault.noteRevisions.filter((r) => r.noteId === note.id).length;
  const sourcePdfFile = note.sourcePdfFileId
    ? vault.files.find((f) => f.id === note.sourcePdfFileId) || null
    : null;

  return {
    id: note.id,
    fileId: note.fileId ?? null,
    notebookId: note.notebookId ?? null,
    sourcePdfFileId: note.sourcePdfFileId ?? null,
    title: note.title,
    content: note.excerpt || stripHtmlToExcerpt(note.contentHtml || '', note.content || ''),
    excerpt: note.excerpt || stripHtmlToExcerpt(note.contentHtml || '', note.content || ''),
    noteType: note.noteType || 'TEXT',
    color: note.color || '#111722',
    isPinned: Boolean(note.isPinned),
    isFavorite: Boolean(note.isFavorite),
    isArchived: Boolean(note.isArchived),
    isDeleted: Boolean(note.isDeleted),
    deletedAt: note.deletedAt ?? null,
    version: note.version ?? 1,
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
    notebook,
    tags,
    sourcePdfFile: sourcePdfFile
      ? {
          ...sourcePdfFile,
        }
      : null,
    _count: {
      pages: pagesCount,
      attachments: attachmentsCount,
      revisions: revisionsCount,
    },
  };
}

function hydrateNoteFull(vault: VaultData, note: NoteItem): NoteItem {
  const summary = hydrateNoteSummary(vault, note);
  const pages = vault.notePages
    .filter((p) => p.noteId === note.id)
    .sort((a, b) => a.pageNumber - b.pageNumber);
  const attachments: NoteAttachmentItem[] = vault.noteAttachments
    .filter((a) => a.noteId === note.id)
    .map((a) => ({
      ...a,
      file: vault.files.find((f) => f.id === a.fileId) || null,
    }));

  return {
    ...summary,
    content: note.content || '',
    contentHtml: note.contentHtml || '',
    checklistJson: note.checklistJson ?? null,
    pages,
    attachments,
  };
}

export function registerNotesRoutes(app: Express, requireAuth: AuthMiddleware): void {
  // =========================================================================
  // NOTES LIST, SEARCH & FILTER (Paginated lightweight summaries)
  // =========================================================================
  app.get('/api/notes', requireAuth, (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const filter = typeof req.query.filter === 'string' ? req.query.filter : 'all';
    const notebookId = typeof req.query.notebookId === 'string' ? req.query.notebookId : undefined;
    const tagId = typeof req.query.tagId === 'string' ? req.query.tagId : undefined;
    const noteType = typeof req.query.noteType === 'string' ? req.query.noteType : undefined;
    const search = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';
    const sortBy = typeof req.query.sortBy === 'string' ? req.query.sortBy : 'updatedAt';
    const sortOrder = req.query.sortOrder === 'asc' ? 'asc' : 'desc';
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 40));

    // Exclude notes linked to files inside a locked Secure Folder
    const sfUnlocked = Boolean(verifySecureFolderSession(req, vault));

    let items = vault.notes.filter((n) => {
      if (n.fileId) {
        const linkedFile = vault.files.find((f) => f.id === n.fileId);
        if (linkedFile && isFolderInSecureTree(vault, linkedFile.folderId) && !sfUnlocked) {
          return false;
        }
      }
      if (n.sourcePdfFileId) {
        const pdfFile = vault.files.find((f) => f.id === n.sourcePdfFileId);
        if (pdfFile && isFolderInSecureTree(vault, pdfFile.folderId) && !sfUnlocked) {
          return false;
        }
      }
      return true;
    });

    if (filter === 'trash') {
      items = items.filter((n) => n.isDeleted);
    } else if (filter === 'archived') {
      items = items.filter((n) => !n.isDeleted && n.isArchived);
    } else if (filter === 'pinned') {
      items = items.filter((n) => !n.isDeleted && !n.isArchived && n.isPinned);
    } else if (filter === 'favorites') {
      items = items.filter((n) => !n.isDeleted && !n.isArchived && n.isFavorite);
    } else if (filter === 'recent') {
      items = items.filter((n) => !n.isDeleted && !n.isArchived);
    } else {
      items = items.filter((n) => !n.isDeleted && !n.isArchived);
    }

    if (notebookId) {
      if (notebookId === 'unfiled') {
        items = items.filter((n) => !n.notebookId);
      } else {
        items = items.filter((n) => n.notebookId === notebookId);
      }
    }

    if (tagId) {
      const noteIdsWithTag = new Set(
        vault.noteTagRelations.filter((r) => r.tagId === tagId).map((r) => r.noteId)
      );
      items = items.filter((n) => noteIdsWithTag.has(n.id));
    }

    if (noteType && (NOTE_TYPES as readonly string[]).includes(noteType)) {
      items = items.filter((n) => (n.noteType || 'TEXT') === noteType);
    }

    if (search) {
      items = items.filter((n) => {
        if (n.title.toLowerCase().includes(search)) return true;
        if ((n.content || '').toLowerCase().includes(search)) return true;
        if ((n.excerpt || '').toLowerCase().includes(search)) return true;
        if (n.notebookId) {
          const nb = vault.notebooks.find((b) => b.id === n.notebookId);
          if (nb && nb.name.toLowerCase().includes(search)) return true;
        }
        const tagIds = vault.noteTagRelations
          .filter((r) => r.noteId === n.id)
          .map((r) => r.tagId);
        return vault.noteTags.some(
          (t) => tagIds.includes(t.id) && t.name.toLowerCase().includes(search)
        );
      });
    }

    const dir = sortOrder === 'asc' ? 1 : -1;
    items.sort((a, b) => {
      if (filter !== 'recent' && filter !== 'trash') {
        const pinDiff = Number(Boolean(b.isPinned)) - Number(Boolean(a.isPinned));
        if (pinDiff !== 0) return pinDiff;
      }
      if (sortBy === 'title') return a.title.localeCompare(b.title) * dir;
      if (sortBy === 'createdAt') return a.createdAt.localeCompare(b.createdAt) * dir;
      return a.updatedAt.localeCompare(b.updatedAt) * dir;
    });

    const total = items.length;
    const paged = items
      .slice((page - 1) * limit, page * limit)
      .map((n) => hydrateNoteSummary(vault, n));

    const counts = {
      all: vault.notes.filter((n) => !n.isDeleted && !n.isArchived).length,
      pinned: vault.notes.filter((n) => !n.isDeleted && !n.isArchived && n.isPinned).length,
      favorites: vault.notes.filter((n) => !n.isDeleted && !n.isArchived && n.isFavorite).length,
      archived: vault.notes.filter((n) => !n.isDeleted && n.isArchived).length,
      trash: vault.notes.filter((n) => n.isDeleted).length,
    };

    return res.json({
      notes: paged,
      counts,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  });

  // =========================================================================
  // CREATE NOTE
  // =========================================================================
  app.post('/api/notes', requireAuth, (req: AuthedRequest, res: Response) => {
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
      .safeParse(req.body);

    if (!parsed.success) {
      return res
        .status(400)
        .json({ error: parsed.error.issues[0]?.message || 'Invalid note payload' });
    }

    const vault = loadVault();
    const data = parsed.data;

    if (data.notebookId && !vault.notebooks.some((nb) => nb.id === data.notebookId)) {
      return res.status(404).json({ error: 'Notebook not found' });
    }

    if (data.sourcePdfFileId) {
      const pdfFile = vault.files.find((f) => f.id === data.sourcePdfFileId);
      if (!pdfFile) return res.status(404).json({ error: 'Source PDF file not found' });
      if (isFolderInSecureTree(vault, pdfFile.folderId) && !verifySecureFolderSession(req, vault)) {
        return res.status(403).json({
          error: 'Secure Folder must be unlocked to annotate protected PDFs',
          code: 'SECURE_FOLDER_LOCKED',
        });
      }
    }

    const now = new Date().toISOString();
    const noteId = crypto.randomUUID();
    const title = data.title.trim() || 'Untitled Note';
    const note: NoteItem = {
      id: noteId,
      fileId: data.fileId ?? null,
      notebookId: data.notebookId ?? null,
      sourcePdfFileId: data.sourcePdfFileId ?? null,
      title,
      content: data.content,
      contentHtml: data.contentHtml,
      checklistJson:
        data.checklistJson ??
        (data.noteType === 'CHECKLIST'
          ? JSON.stringify([{ id: crypto.randomUUID(), text: '', checked: false }])
          : null),
      excerpt: stripHtmlToExcerpt(data.contentHtml, data.content),
      noteType: data.noteType as NoteType,
      color: data.color,
      isPinned: false,
      isFavorite: false,
      isArchived: false,
      isDeleted: false,
      deletedAt: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };

    vault.notes.push(note);

    // Automatically create page 1 for handwriting & mixed notes
    if (data.noteType === 'HANDWRITING' || data.noteType === 'MIXED') {
      const firstPage: NotePageItem = {
        id: crypto.randomUUID(),
        noteId,
        pageNumber: 1,
        background: data.paperBackground as PaperBackground,
        width: 1200,
        height: 1500,
        strokesJson: '[]',
        thumbnailDataUrl: null,
        createdAt: now,
        updatedAt: now,
      };
      vault.notePages.push(firstPage);
    }

    if (data.tagIds && data.tagIds.length > 0) {
      const validTagIds = new Set(vault.noteTags.map((t) => t.id));
      for (const tid of new Set(data.tagIds)) {
        if (validTagIds.has(tid)) {
          vault.noteTagRelations.push({ noteId, tagId: tid });
        }
      }
    }

    saveVault(vault);
    return res.status(201).json({ note: hydrateNoteFull(vault, note) });
  });

  // =========================================================================
  // GET FULL NOTE BY ID
  // =========================================================================
  app.get('/api/notes/:id', requireAuth, (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const note = vault.notes.find((n) => n.id === req.params.id);
    if (!note) return res.status(404).json({ error: 'Note not found' });

    if (note.sourcePdfFileId) {
      const pdfFile = vault.files.find((f) => f.id === note.sourcePdfFileId);
      if (pdfFile && isFolderInSecureTree(vault, pdfFile.folderId) && !verifySecureFolderSession(req, vault)) {
        return res.status(403).json({
          error: 'Unlock Secure Folder to access notes linked to protected PDFs',
          code: 'SECURE_FOLDER_LOCKED',
        });
      }
    }

    return res.json({ note: hydrateNoteFull(vault, note) });
  });

  // =========================================================================
  // UPDATE NOTE (With Optimistic Concurrency / Stale Save Protection)
  // =========================================================================
  app.patch('/api/notes/:id', requireAuth, (req: AuthedRequest, res: Response) => {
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
      .safeParse(req.body);

    if (!parsed.success) {
      return res
        .status(400)
        .json({ error: parsed.error.issues[0]?.message || 'Invalid note update' });
    }

    const vault = loadVault();
    const note = vault.notes.find((n) => n.id === req.params.id);
    if (!note) return res.status(404).json({ error: 'Note not found' });

    const data = parsed.data;
    const currentVersion = note.version ?? 1;

    // Prevent stale saves from overwriting newer revisions
    if (data.expectedVersion !== undefined && data.expectedVersion < currentVersion) {
      return res.status(409).json({
        error: 'Note has been modified in another session or tab. Resolve conflict before saving.',
        code: 'VERSION_CONFLICT',
        serverVersion: currentVersion,
        serverNote: hydrateNoteFull(vault, note),
      });
    }

    if (data.notebookId !== undefined && data.notebookId !== null) {
      if (!vault.notebooks.some((nb) => nb.id === data.notebookId)) {
        return res.status(404).json({ error: 'Notebook not found' });
      }
    }

    const now = new Date().toISOString();

    // Optionally snapshot previous revision
    if (data.createRevision) {
      vault.noteRevisions.push({
        id: crypto.randomUUID(),
        noteId: note.id,
        version: currentVersion,
        title: note.title,
        content: note.content || '',
        contentHtml: note.contentHtml || '',
        summary: stripHtmlToExcerpt(note.contentHtml || '', note.content || '').slice(0, 100),
        createdAt: now,
      });
      // Keep last 30 revisions per note
      const revs = vault.noteRevisions
        .filter((r) => r.noteId === note.id)
        .sort((a, b) => b.version - a.version);
      if (revs.length > 30) {
        const dropIds = new Set(revs.slice(30).map((r) => r.id));
        vault.noteRevisions = vault.noteRevisions.filter((r) => !dropIds.has(r.id));
      }
    }

    if (data.title !== undefined) note.title = data.title;
    if (data.content !== undefined) note.content = data.content;
    if (data.contentHtml !== undefined) note.contentHtml = data.contentHtml;
    if (data.checklistJson !== undefined) note.checklistJson = data.checklistJson;
    if (data.noteType !== undefined) note.noteType = data.noteType;
    if (data.color !== undefined) note.color = data.color;
    if (data.notebookId !== undefined) note.notebookId = data.notebookId;
    if (data.isPinned !== undefined) note.isPinned = data.isPinned;
    if (data.isFavorite !== undefined) note.isFavorite = data.isFavorite;
    if (data.isArchived !== undefined) note.isArchived = data.isArchived;

    if (data.tagIds !== undefined) {
      vault.noteTagRelations = vault.noteTagRelations.filter((r) => r.noteId !== note.id);
      const validTagIds = new Set(vault.noteTags.map((t) => t.id));
      for (const tid of new Set(data.tagIds)) {
        if (validTagIds.has(tid)) {
          vault.noteTagRelations.push({ noteId: note.id, tagId: tid });
        }
      }
    }

    note.excerpt = stripHtmlToExcerpt(note.contentHtml || '', note.content || '');
    note.version = currentVersion + 1;
    note.updatedAt = now;
    saveVault(vault);

    return res.json({ note: hydrateNoteFull(vault, note) });
  });

  // =========================================================================
  // DELETE (Soft delete -> Trash, or permanent delete)
  // =========================================================================
  app.delete('/api/notes/:id', requireAuth, (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const idx = vault.notes.findIndex((n) => n.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: 'Note not found' });

    const note = vault.notes[idx];
    const permanent = req.query.permanent === 'true' || Boolean(note.isDeleted);

    if (permanent) {
      vault.notes.splice(idx, 1);
      vault.notePages = vault.notePages.filter((p) => p.noteId !== note.id);
      vault.noteAttachments = vault.noteAttachments.filter((a) => a.noteId !== note.id);
      vault.noteTagRelations = vault.noteTagRelations.filter((r) => r.noteId !== note.id);
      vault.noteRevisions = vault.noteRevisions.filter((r) => r.noteId !== note.id);
      saveVault(vault);
      return res.json({ deletedId: note.id, permanent: true });
    }

    const now = new Date().toISOString();
    note.isDeleted = true;
    note.isPinned = false;
    note.deletedAt = now;
    note.updatedAt = now;
    saveVault(vault);
    return res.json({ deletedId: note.id, permanent: false, note: hydrateNoteSummary(vault, note) });
  });

  app.post('/api/notes/:id/restore', requireAuth, (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const note = vault.notes.find((n) => n.id === req.params.id);
    if (!note) return res.status(404).json({ error: 'Note not found' });

    note.isDeleted = false;
    note.deletedAt = null;
    note.isArchived = false;
    note.updatedAt = new Date().toISOString();
    saveVault(vault);
    return res.json({ note: hydrateNoteSummary(vault, note) });
  });

  app.post('/api/notes/:id/archive', requireAuth, (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const note = vault.notes.find((n) => n.id === req.params.id);
    if (!note) return res.status(404).json({ error: 'Note not found' });

    const nextArchived =
      typeof req.body?.archived === 'boolean' ? req.body.archived : !note.isArchived;
    note.isArchived = nextArchived;
    if (nextArchived) note.isPinned = false;
    note.updatedAt = new Date().toISOString();
    saveVault(vault);
    return res.json({ note: hydrateNoteSummary(vault, note) });
  });

  app.post('/api/notes/:id/pin', requireAuth, (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const note = vault.notes.find((n) => n.id === req.params.id);
    if (!note) return res.status(404).json({ error: 'Note not found' });

    note.isPinned = typeof req.body?.pinned === 'boolean' ? req.body.pinned : !note.isPinned;
    note.updatedAt = new Date().toISOString();
    saveVault(vault);
    return res.json({ note: hydrateNoteSummary(vault, note) });
  });

  app.post('/api/notes/:id/favorite', requireAuth, (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const note = vault.notes.find((n) => n.id === req.params.id);
    if (!note) return res.status(404).json({ error: 'Note not found' });

    note.isFavorite =
      typeof req.body?.favorite === 'boolean' ? req.body.favorite : !note.isFavorite;
    note.updatedAt = new Date().toISOString();
    saveVault(vault);
    return res.json({ note: hydrateNoteSummary(vault, note) });
  });

  // =========================================================================
  // BULK ACTIONS
  // =========================================================================
  app.post('/api/notes/bulk', requireAuth, (req: AuthedRequest, res: Response) => {
    const parsed = z
      .object({
        ids: z.array(z.string().uuid()).min(1).max(200),
        action: z.enum(['delete', 'permanent_delete', 'restore', 'archive', 'unarchive', 'move']),
        notebookId: z.string().uuid().nullable().optional(),
      })
      .safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid bulk action payload' });
    }

    const vault = loadVault();
    const idSet = new Set(parsed.data.ids);
    const now = new Date().toISOString();
    let affected = 0;

    if (parsed.data.action === 'move' && parsed.data.notebookId) {
      if (!vault.notebooks.some((nb) => nb.id === parsed.data.notebookId)) {
        return res.status(404).json({ error: 'Destination notebook not found' });
      }
    }

    if (parsed.data.action === 'permanent_delete') {
      const before = vault.notes.length;
      vault.notes = vault.notes.filter((n) => !idSet.has(n.id));
      vault.notePages = vault.notePages.filter((p) => !idSet.has(p.noteId));
      vault.noteAttachments = vault.noteAttachments.filter((a) => !idSet.has(a.noteId));
      vault.noteTagRelations = vault.noteTagRelations.filter((r) => !idSet.has(r.noteId));
      vault.noteRevisions = vault.noteRevisions.filter((r) => !idSet.has(r.noteId));
      affected = before - vault.notes.length;
    } else {
      for (const note of vault.notes) {
        if (!idSet.has(note.id)) continue;
        affected++;
        if (parsed.data.action === 'delete') {
          note.isDeleted = true;
          note.isPinned = false;
          note.deletedAt = now;
        } else if (parsed.data.action === 'restore') {
          note.isDeleted = false;
          note.deletedAt = null;
          note.isArchived = false;
        } else if (parsed.data.action === 'archive') {
          note.isArchived = true;
          note.isPinned = false;
        } else if (parsed.data.action === 'unarchive') {
          note.isArchived = false;
        } else if (parsed.data.action === 'move') {
          note.notebookId = parsed.data.notebookId ?? null;
        }
        note.updatedAt = now;
      }
    }

    saveVault(vault);
    return res.json({ affected, action: parsed.data.action });
  });

  // =========================================================================
  // NOTEBOOKS
  // =========================================================================
  app.get('/api/notebooks', requireAuth, (_req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const notebooks: NotebookItem[] = [...vault.notebooks]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((nb) => ({
        ...nb,
        _count: {
          notes: vault.notes.filter(
            (n) => n.notebookId === nb.id && !n.isDeleted && !n.isArchived
          ).length,
        },
      }));
    return res.json({ notebooks });
  });

  app.post('/api/notebooks', requireAuth, (req: AuthedRequest, res: Response) => {
    const parsed = z
      .object({
        name: z.string().trim().min(1, 'Notebook name is required').max(100),
        color: z.string().trim().max(32).optional().default('#3B82F6'),
        icon: z.string().trim().max(32).optional().default('book'),
        parentId: z.string().uuid().nullable().optional(),
      })
      .safeParse(req.body);

    if (!parsed.success) {
      return res
        .status(400)
        .json({ error: parsed.error.issues[0]?.message || 'Invalid notebook' });
    }

    const vault = loadVault();
    const now = new Date().toISOString();
    const notebook: NotebookItem = {
      id: crypto.randomUUID(),
      name: parsed.data.name,
      color: parsed.data.color,
      icon: parsed.data.icon,
      parentId: parsed.data.parentId ?? null,
      createdAt: now,
      updatedAt: now,
    };
    vault.notebooks.push(notebook);
    saveVault(vault);
    return res.status(201).json({ notebook: { ...notebook, _count: { notes: 0 } } });
  });

  app.patch('/api/notebooks/:id', requireAuth, (req: AuthedRequest, res: Response) => {
    const parsed = z
      .object({
        name: z.string().trim().min(1).max(100).optional(),
        color: z.string().trim().max(32).optional(),
        icon: z.string().trim().max(32).optional(),
      })
      .safeParse(req.body);

    if (!parsed.success) return res.status(400).json({ error: 'Invalid notebook update' });

    const vault = loadVault();
    const nb = vault.notebooks.find((item) => item.id === req.params.id);
    if (!nb) return res.status(404).json({ error: 'Notebook not found' });

    if (parsed.data.name !== undefined) nb.name = parsed.data.name;
    if (parsed.data.color !== undefined) nb.color = parsed.data.color;
    if (parsed.data.icon !== undefined) nb.icon = parsed.data.icon;
    nb.updatedAt = new Date().toISOString();
    saveVault(vault);

    return res.json({ notebook: nb });
  });

  app.delete('/api/notebooks/:id', requireAuth, (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const idx = vault.notebooks.findIndex((nb) => nb.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: 'Notebook not found' });

    const [removed] = vault.notebooks.splice(idx, 1);
    for (const note of vault.notes) {
      if (note.notebookId === removed.id) note.notebookId = null;
    }
    for (const child of vault.notebooks) {
      if (child.parentId === removed.id) child.parentId = null;
    }
    saveVault(vault);
    return res.json({ deletedId: removed.id });
  });

  // =========================================================================
  // TAGS
  // =========================================================================
  app.get('/api/note-tags', requireAuth, (_req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const tags: NoteTagItem[] = [...vault.noteTags]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((t) => ({
        ...t,
        _count: {
          notes: vault.noteTagRelations.filter((r) => r.tagId === t.id).length,
        },
      }));
    return res.json({ tags });
  });

  app.post('/api/note-tags', requireAuth, (req: AuthedRequest, res: Response) => {
    const parsed = z
      .object({
        name: z.string().trim().min(1).max(40),
        color: z.string().trim().max(32).optional().default('#3B82F6'),
      })
      .safeParse(req.body);

    if (!parsed.success) return res.status(400).json({ error: 'Valid tag name required' });

    const vault = loadVault();
    const cleanName = parsed.data.name.toLowerCase().replace(/^#+/, '');
    const existing = vault.noteTags.find((t) => t.name.toLowerCase() === cleanName);
    if (existing) {
      return res.json({ tag: existing });
    }

    const tag: NoteTagItem = {
      id: crypto.randomUUID(),
      name: cleanName,
      color: parsed.data.color,
      createdAt: new Date().toISOString(),
    };
    vault.noteTags.push(tag);
    saveVault(vault);
    return res.status(201).json({ tag: { ...tag, _count: { notes: 0 } } });
  });

  app.delete('/api/note-tags/:id', requireAuth, (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const idx = vault.noteTags.findIndex((t) => t.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: 'Tag not found' });

    const [removed] = vault.noteTags.splice(idx, 1);
    vault.noteTagRelations = vault.noteTagRelations.filter((r) => r.tagId !== removed.id);
    saveVault(vault);
    return res.json({ deletedId: removed.id });
  });

  // =========================================================================
  // HANDWRITING & DRAWING PAGES
  // =========================================================================
  app.get('/api/notes/:id/pages', requireAuth, (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    if (!vault.notes.some((n) => n.id === req.params.id)) {
      return res.status(404).json({ error: 'Note not found' });
    }
    const pages = vault.notePages
      .filter((p) => p.noteId === req.params.id)
      .sort((a, b) => a.pageNumber - b.pageNumber);
    return res.json({ pages });
  });

  app.post('/api/notes/:id/pages', requireAuth, (req: AuthedRequest, res: Response) => {
    const parsed = z
      .object({
        background: z.enum(PAPER_BACKGROUNDS).optional().default('BLANK'),
        width: z.number().int().min(400).max(4000).optional().default(1200),
        height: z.number().int().min(400).max(4000).optional().default(1500),
      })
      .safeParse(req.body || {});

    if (!parsed.success) return res.status(400).json({ error: 'Invalid page configuration' });

    const vault = loadVault();
    const note = vault.notes.find((n) => n.id === req.params.id);
    if (!note) return res.status(404).json({ error: 'Note not found' });

    const existingPages = vault.notePages.filter((p) => p.noteId === note.id);
    const nextPageNumber =
      existingPages.length > 0 ? Math.max(...existingPages.map((p) => p.pageNumber)) + 1 : 1;

    const now = new Date().toISOString();
    const page: NotePageItem = {
      id: crypto.randomUUID(),
      noteId: note.id,
      pageNumber: nextPageNumber,
      background: parsed.data.background,
      width: parsed.data.width,
      height: parsed.data.height,
      strokesJson: '[]',
      thumbnailDataUrl: null,
      createdAt: now,
      updatedAt: now,
    };
    vault.notePages.push(page);
    note.updatedAt = now;
    saveVault(vault);
    return res.status(201).json({ page });
  });

  app.patch('/api/notes/:id/pages/:pageId', requireAuth, (req: AuthedRequest, res: Response) => {
    const parsed = z
      .object({
        background: z.enum(PAPER_BACKGROUNDS).optional(),
        strokesJson: z.string().max(4000000).optional(),
        thumbnailDataUrl: z.string().max(250000).nullable().optional(),
      })
      .safeParse(req.body);

    if (!parsed.success) return res.status(400).json({ error: 'Invalid drawing page payload' });

    const vault = loadVault();
    const note = vault.notes.find((n) => n.id === req.params.id);
    if (!note) return res.status(404).json({ error: 'Note not found' });

    const page = vault.notePages.find((p) => p.id === req.params.pageId && p.noteId === note.id);
    if (!page) return res.status(404).json({ error: 'Drawing page not found' });

    if (parsed.data.strokesJson !== undefined) {
      try {
        const parsedStrokes = JSON.parse(parsed.data.strokesJson);
        if (!Array.isArray(parsedStrokes)) {
          return res.status(400).json({ error: 'strokesJson must be a JSON array' });
        }
      } catch {
        return res.status(400).json({ error: 'Malformed strokesJson' });
      }
      page.strokesJson = parsed.data.strokesJson;
    }

    if (parsed.data.background !== undefined) page.background = parsed.data.background;
    if (parsed.data.thumbnailDataUrl !== undefined) {
      page.thumbnailDataUrl = parsed.data.thumbnailDataUrl;
    }

    const now = new Date().toISOString();
    page.updatedAt = now;
    note.updatedAt = now;
    saveVault(vault);
    return res.json({ page });
  });

  app.delete('/api/notes/:id/pages/:pageId', requireAuth, (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const idx = vault.notePages.findIndex(
      (p) => p.id === req.params.pageId && p.noteId === req.params.id
    );
    if (idx === -1) return res.status(404).json({ error: 'Drawing page not found' });

    vault.notePages.splice(idx, 1);
    // Re-number remaining pages cleanly
    const remaining = vault.notePages
      .filter((p) => p.noteId === req.params.id)
      .sort((a, b) => a.pageNumber - b.pageNumber);
    remaining.forEach((p, i) => {
      p.pageNumber = i + 1;
    });
    saveVault(vault);
    return res.json({ deletedPageId: req.params.pageId, pages: remaining });
  });

  // =========================================================================
  // ATTACHMENTS (Links to existing Dafilemy File records - ZERO duplication)
  // =========================================================================
  app.post('/api/notes/:id/attachments', requireAuth, (req: AuthedRequest, res: Response) => {
    const parsed = z
      .object({
        fileId: z.string().uuid(),
        displayName: z.string().trim().min(1).max(255).optional(),
        attachmentType: z.enum(['file', 'image', 'pdf', 'document', 'link']).optional(),
        positionJson: z.string().max(10000).nullable().optional(),
      })
      .safeParse(req.body);

    if (!parsed.success) return res.status(400).json({ error: 'Invalid attachment payload' });

    const vault = loadVault();
    const note = vault.notes.find((n) => n.id === req.params.id);
    if (!note) return res.status(404).json({ error: 'Note not found' });

    const file = vault.files.find((f) => f.id === parsed.data.fileId);
    if (!file) return res.status(404).json({ error: 'Referenced Dafilemy file not found' });

    if (isFolderInSecureTree(vault, file.folderId) && !verifySecureFolderSession(req, vault)) {
      return res.status(403).json({
        error: 'Unlock Secure Folder before attaching protected files',
        code: 'SECURE_FOLDER_LOCKED',
      });
    }

    const inferredType: NoteAttachmentItem['attachmentType'] =
      parsed.data.attachmentType ||
      (file.mimeType.startsWith('image/')
        ? 'image'
        : file.extension === 'pdf'
        ? 'pdf'
        : ['md', 'txt', 'csv', 'json', 'xml'].includes(file.extension)
        ? 'document'
        : 'file');

    const now = new Date().toISOString();
    const attachment: NoteAttachmentItem = {
      id: crypto.randomUUID(),
      noteId: note.id,
      fileId: file.id,
      displayName: parsed.data.displayName || file.name,
      attachmentType: inferredType,
      positionJson: parsed.data.positionJson ?? null,
      createdAt: now,
    };

    vault.noteAttachments.push(attachment);
    note.updatedAt = now;
    saveVault(vault);
    return res.status(201).json({ attachment: { ...attachment, file } });
  });

  app.delete(
    '/api/notes/:id/attachments/:attachmentId',
    requireAuth,
    (req: AuthedRequest, res: Response) => {
      const vault = loadVault();
      const idx = vault.noteAttachments.findIndex(
        (a) => a.id === req.params.attachmentId && a.noteId === req.params.id
      );
      if (idx === -1) return res.status(404).json({ error: 'Attachment not found' });
      vault.noteAttachments.splice(idx, 1);
      saveVault(vault);
      return res.json({ deletedAttachmentId: req.params.attachmentId });
    }
  );

  // =========================================================================
  // REVISIONS
  // =========================================================================
  app.get('/api/notes/:id/revisions', requireAuth, (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    if (!vault.notes.some((n) => n.id === req.params.id)) {
      return res.status(404).json({ error: 'Note not found' });
    }
    const revisions = vault.noteRevisions
      .filter((r) => r.noteId === req.params.id)
      .sort((a, b) => b.version - a.version);
    return res.json({ revisions });
  });

  app.post('/api/notes/:id/revisions', requireAuth, (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const note = vault.notes.find((n) => n.id === req.params.id);
    if (!note) return res.status(404).json({ error: 'Note not found' });

    const rev = {
      id: crypto.randomUUID(),
      noteId: note.id,
      version: note.version ?? 1,
      title: note.title,
      content: note.content || '',
      contentHtml: note.contentHtml || '',
      summary:
        typeof req.body?.summary === 'string' && req.body.summary.trim()
          ? req.body.summary.trim().slice(0, 120)
          : stripHtmlToExcerpt(note.contentHtml || '', note.content || '').slice(0, 100),
      createdAt: new Date().toISOString(),
    };
    vault.noteRevisions.push(rev);
    saveVault(vault);
    return res.status(201).json({ revision: rev });
  });

  app.post(
    '/api/notes/:id/revisions/:revisionId/restore',
    requireAuth,
    (req: AuthedRequest, res: Response) => {
      const vault = loadVault();
      const note = vault.notes.find((n) => n.id === req.params.id);
      if (!note) return res.status(404).json({ error: 'Note not found' });

      const rev = vault.noteRevisions.find(
        (r) => r.id === req.params.revisionId && r.noteId === note.id
      );
      if (!rev) return res.status(404).json({ error: 'Revision not found' });

      const now = new Date().toISOString();
      note.title = rev.title;
      note.content = rev.content;
      note.contentHtml = rev.contentHtml;
      note.excerpt = stripHtmlToExcerpt(rev.contentHtml, rev.content);
      note.version = (note.version ?? 1) + 1;
      note.updatedAt = now;
      saveVault(vault);
      return res.json({ note: hydrateNoteFull(vault, note) });
    }
  );

  // =========================================================================
  // NON-DESTRUCTIVE PDF ANNOTATIONS (Stored separately from original PDF)
  // =========================================================================
  app.get('/api/pdf-annotations/:fileId', requireAuth, (req: AuthedRequest, res: Response) => {
    const vault = loadVault();
    const file = vault.files.find((f) => f.id === req.params.fileId);
    if (!file) return res.status(404).json({ error: 'PDF file not found' });

    if (isFolderInSecureTree(vault, file.folderId) && !verifySecureFolderSession(req, vault)) {
      return res.status(403).json({
        error: 'Secure Folder must be unlocked to view annotations on protected PDFs',
        code: 'SECURE_FOLDER_LOCKED',
      });
    }

    const pages = vault.pdfAnnotations
      .filter((a) => a.fileId === file.id)
      .sort((a, b) => a.pageNumber - b.pageNumber);
    return res.json({ fileId: file.id, pages });
  });

  app.put(
    '/api/pdf-annotations/:fileId/pages/:pageNumber',
    requireAuth,
    (req: AuthedRequest, res: Response) => {
      const pageNum = Number(req.params.pageNumber);
      if (!Number.isInteger(pageNum) || pageNum < 1 || pageNum > 5000) {
        return res.status(400).json({ error: 'Invalid PDF page number' });
      }

      const parsed = z
        .object({
          noteId: z.string().uuid().nullable().optional(),
          strokesJson: z.string().max(4000000).optional().default('[]'),
          highlightsJson: z.string().max(1000000).optional().default('[]'),
          textBoxesJson: z.string().max(1000000).optional().default('[]'),
        })
        .safeParse(req.body);

      if (!parsed.success) {
        return res.status(400).json({ error: 'Invalid PDF annotation payload' });
      }

      const vault = loadVault();
      const file = vault.files.find((f) => f.id === req.params.fileId);
      if (!file) return res.status(404).json({ error: 'PDF file not found' });

      if (isFolderInSecureTree(vault, file.folderId) && !verifySecureFolderSession(req, vault)) {
        return res.status(403).json({
          error: 'Secure Folder must be unlocked to annotate protected PDFs',
          code: 'SECURE_FOLDER_LOCKED',
        });
      }

      // Validate JSON arrays safely
      for (const field of [
        parsed.data.strokesJson,
        parsed.data.highlightsJson,
        parsed.data.textBoxesJson,
      ]) {
        try {
          if (!Array.isArray(JSON.parse(field))) {
            return res.status(400).json({ error: 'Annotation layers must be JSON arrays' });
          }
        } catch {
          return res.status(400).json({ error: 'Malformed annotation JSON' });
        }
      }

      const now = new Date().toISOString();
      let record = vault.pdfAnnotations.find(
        (a) => a.fileId === file.id && a.pageNumber === pageNum
      );

      if (record) {
        record.strokesJson = parsed.data.strokesJson;
        record.highlightsJson = parsed.data.highlightsJson;
        record.textBoxesJson = parsed.data.textBoxesJson;
        if (parsed.data.noteId !== undefined) record.noteId = parsed.data.noteId;
        record.updatedAt = now;
      } else {
        record = {
          id: crypto.randomUUID(),
          fileId: file.id,
          noteId: parsed.data.noteId ?? null,
          pageNumber: pageNum,
          strokesJson: parsed.data.strokesJson,
          highlightsJson: parsed.data.highlightsJson,
          textBoxesJson: parsed.data.textBoxesJson,
          createdAt: now,
          updatedAt: now,
        };
        vault.pdfAnnotations.push(record);
      }

      saveVault(vault);
      return res.json({ annotation: record });
    }
  );
}
