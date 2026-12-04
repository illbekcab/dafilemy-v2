import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { jsPDF } from 'jspdf';
import type {
  ChecklistItem,
  DrawingStroke,
  NoteItem,
  NotePageItem,
  PaperBackground,
} from '../../shared/types';

export function safeParseJsonArray<T>(raw: string | T[] | null | undefined): T[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function sanitizeFilename(name: string, ext: string): string {
  const base = (name || 'untitled-note')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return `${base || 'note'}.${ext}`;
}

export function htmlToPlainText(html: string): string {
  const div = document.createElement('div');
  div.innerHTML = DOMPurify.sanitize(html);
  return (div.innerText || div.textContent || '').trim();
}

export function noteToMarkdown(note: NoteItem): string {
  const lines: string[] = [];
  lines.push(`# ${note.title || 'Untitled Note'}`);
  lines.push('');
  const meta: string[] = [
    `Type: ${note.noteType || 'TEXT'}`,
    `Updated: ${new Date(note.updatedAt).toLocaleString()}`,
  ];
  if (note.notebook?.name) meta.push(`Notebook: ${note.notebook.name}`);
  if (note.tags?.length) meta.push(`Tags: ${note.tags.map((t) => `#${t.name}`).join(', ')}`);
  lines.push(`> ${meta.join(' · ')}`);
  lines.push('');

  const bodyText = note.content?.trim() || htmlToPlainText(note.contentHtml || '');
  if (bodyText) {
    lines.push(bodyText);
    lines.push('');
  }

  const checklist = safeParseJsonArray<ChecklistItem>(note.checklistJson);
  if (checklist.length > 0) {
    lines.push('## Checklist');
    lines.push('');
    for (const item of checklist) {
      lines.push(`- [${item.checked ? 'x' : ' '}] ${item.text}`);
    }
    lines.push('');
  }

  if (note.attachments && note.attachments.length > 0) {
    lines.push('## Attachments');
    lines.push('');
    for (const att of note.attachments) {
      lines.push(`- ${att.displayName || att.file?.name || att.fileId}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

export function noteToPlainTxt(note: NoteItem): string {
  const lines: string[] = [];
  lines.push(note.title || 'Untitled Note');
  lines.push('='.repeat(Math.min(60, (note.title || 'Untitled Note').length)));
  lines.push('');
  const bodyText = note.content?.trim() || htmlToPlainText(note.contentHtml || '');
  if (bodyText) {
    lines.push(bodyText);
    lines.push('');
  }
  const checklist = safeParseJsonArray<ChecklistItem>(note.checklistJson);
  if (checklist.length > 0) {
    lines.push('CHECKLIST:');
    for (const item of checklist) {
      lines.push(`  [${item.checked ? 'X' : ' '}] ${item.text}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export function drawPaperBackground(
  ctx: CanvasRenderingContext2D,
  background: PaperBackground,
  width: number,
  height: number,
  darkTheme = false
): void {
  ctx.save();
  ctx.fillStyle = darkTheme ? '#0F1522' : '#FFFFFF';
  ctx.fillRect(0, 0, width, height);

  const lineColor = darkTheme ? 'rgba(148, 163, 184, 0.14)' : 'rgba(148, 163, 184, 0.35)';
  const marginColor = darkTheme ? 'rgba(239, 68, 68, 0.22)' : 'rgba(239, 68, 68, 0.35)';

  if (background === 'RULED') {
    ctx.strokeStyle = lineColor;
    ctx.lineWidth = 1;
    const spacing = 36;
    for (let y = spacing; y < height; y += spacing) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
      ctx.stroke();
    }
    ctx.strokeStyle = marginColor;
    ctx.beginPath();
    ctx.moveTo(72, 0);
    ctx.lineTo(72, height);
    ctx.stroke();
  } else if (background === 'GRID') {
    ctx.strokeStyle = lineColor;
    ctx.lineWidth = 1;
    const step = 32;
    for (let x = step; x < width; x += step) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
      ctx.stroke();
    }
    for (let y = step; y < height; y += step) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
      ctx.stroke();
    }
  } else if (background === 'DOT') {
    ctx.fillStyle = darkTheme ? 'rgba(148, 163, 184, 0.28)' : 'rgba(100, 116, 139, 0.4)';
    const step = 28;
    for (let x = step; x < width; x += step) {
      for (let y = step; y < height; y += step) {
        ctx.beginPath();
        ctx.arc(x, y, 1.35, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
  ctx.restore();
}

export function drawStrokeList(
  ctx: CanvasRenderingContext2D,
  strokes: DrawingStroke[]
): void {
  for (const stroke of strokes) {
    if (!stroke.points || stroke.points.length === 0) continue;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = stroke.color;
    ctx.fillStyle = stroke.color;

    if (stroke.tool === 'highlighter') {
      ctx.globalAlpha = Math.min(0.38, stroke.opacity || 0.35);
      ctx.lineCap = 'butt';
    } else if (stroke.tool === 'pencil') {
      ctx.globalAlpha = Math.min(0.75, stroke.opacity || 0.72);
    } else {
      ctx.globalAlpha = stroke.opacity ?? 1;
    }

    if (stroke.points.length === 1) {
      const p = stroke.points[0];
      const radius = Math.max(1, (stroke.size * (0.65 + (p.pressure ?? 0.5) * 0.7)) / 2);
      ctx.beginPath();
      ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      continue;
    }

    // Smooth quadratic curve interpolation with pressure-sensitive width modulation
    for (let i = 1; i < stroke.points.length; i++) {
      const prev = stroke.points[i - 1];
      const curr = stroke.points[i];
      const next = stroke.points[i + 1];
      const pressure = curr.pressure ?? 0.5;
      const pressureFactor =
        stroke.tool === 'highlighter' ? 1 : 0.65 + Math.max(0.1, Math.min(1, pressure)) * 0.75;
      ctx.lineWidth = Math.max(1, stroke.size * pressureFactor);

      ctx.beginPath();
      const midPrevX = i === 1 ? prev.x : (stroke.points[i - 2].x + prev.x) / 2;
      const midPrevY = i === 1 ? prev.y : (stroke.points[i - 2].y + prev.y) / 2;
      const midCurrX = next ? (prev.x + curr.x) / 2 : curr.x;
      const midCurrY = next ? (prev.y + curr.y) / 2 : curr.y;
      ctx.moveTo(midPrevX, midPrevY);
      ctx.quadraticCurveTo(prev.x, prev.y, midCurrX, midCurrY);
      ctx.stroke();
    }

    ctx.restore();
  }
}

export function renderPageToPngDataUrl(
  page: NotePageItem,
  darkTheme = false
): string {
  const width = page.width || 1200;
  const height = page.height || 1600;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  drawPaperBackground(ctx, page.background, width, height, darkTheme);
  drawStrokeList(ctx, safeParseJsonArray<DrawingStroke>(page.strokesJson));
  return canvas.toDataURL('image/png');
}

export async function exportNoteToPdfBlob(
  note: NoteItem,
  pages: NotePageItem[]
): Promise<Blob> {
  const doc = new jsPDF({ unit: 'pt', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 44;
  const maxWidth = pageWidth - margin * 2;
  let y = 52;

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(18);
  doc.setTextColor(17, 23, 34);
  const titleLines = doc.splitTextToSize(note.title || 'Untitled Note', maxWidth) as string[];
  doc.text(titleLines, margin, y);
  y += titleLines.length * 22 + 6;

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(100, 116, 139);
  const metaParts = [
    `Type: ${note.noteType || 'TEXT'}`,
    `Updated: ${new Date(note.updatedAt).toLocaleString()}`,
  ];
  if (note.notebook?.name) metaParts.push(`Notebook: ${note.notebook.name}`);
  doc.text(metaParts.join('  ·  '), margin, y);
  y += 18;

  doc.setDrawColor(203, 213, 225);
  doc.line(margin, y, pageWidth - margin, y);
  y += 20;

  const plainBody = note.content?.trim() || htmlToPlainText(note.contentHtml || '');
  if (plainBody) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(11);
    doc.setTextColor(30, 41, 59);
    const bodyLines = doc.splitTextToSize(plainBody, maxWidth) as string[];
    for (const line of bodyLines) {
      if (y > pageHeight - 50) {
        doc.addPage();
        y = 52;
      }
      doc.text(line, margin, y);
      y += 16;
    }
    y += 12;
  }

  const checklist: ChecklistItem[] = safeParseJsonArray<ChecklistItem>(note.checklistJson);
  if (checklist.length > 0) {
    if (y > pageHeight - 80) {
      doc.addPage();
      y = 52;
    }
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(12);
    doc.setTextColor(15, 23, 42);
    doc.text('Checklist', margin, y);
    y += 18;

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(10.5);
    for (const item of checklist) {
      if (y > pageHeight - 50) {
        doc.addPage();
        y = 52;
      }
      const prefix = item.checked ? '[x] ' : '[ ] ';
      const itemLines = doc.splitTextToSize(`${prefix}${item.text}`, maxWidth) as string[];
      doc.text(itemLines, margin, y);
      y += itemLines.length * 15 + 4;
    }
  }

  // Append handwriting / drawing pages as high-resolution rendered pages
  const nonEmptyPages = pages.filter((p) => safeParseJsonArray<DrawingStroke>(p.strokesJson).length > 0);
  const pagesToInclude =
    note.noteType === 'HANDWRITING' && pages.length > 0 ? pages : nonEmptyPages;

  for (let i = 0; i < pagesToInclude.length; i++) {
    const p = pagesToInclude[i];
    if (i > 0 || plainBody || checklist.length > 0) {
      doc.addPage();
    }
    const dataUrl = renderPageToPngDataUrl(p, false);
    if (dataUrl) {
      const availW = pageWidth - margin * 2;
      const availH = pageHeight - margin * 2 - 20;
      const aspect = (p.width || 1200) / (p.height || 1600);
      let drawW = availW;
      let drawH = drawW / aspect;
      if (drawH > availH) {
        drawH = availH;
        drawW = drawH * aspect;
      }
      const offsetX = (pageWidth - drawW) / 2;
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9);
      doc.setTextColor(100, 116, 139);
      doc.text(`Handwriting Page ${p.pageNumber}`, margin, margin - 10);
      doc.addImage(dataUrl, 'PNG', offsetX, margin, drawW, drawH);
    }
  }

  return doc.output('blob');
}

export async function parseImportedNoteFile(
  file: File
): Promise<{ title: string; content: string; contentHtml: string; noteType: 'TEXT' | 'DOCUMENT' }> {
  const raw = await file.text();
  const ext = file.name.split('.').pop()?.toLowerCase() || 'txt';
  const baseTitle = file.name.replace(/\.(md|markdown|txt)$/i, '').trim() || 'Imported Note';

  if (ext === 'md' || ext === 'markdown') {
    const firstHeading = raw.match(/^#\s+(.+)$/m);
    const title = firstHeading?.[1]?.trim() || baseTitle;
    const rawHtml = await marked.parse(raw);
    const safeHtml = DOMPurify.sanitize(typeof rawHtml === 'string' ? rawHtml : '');
    return {
      title,
      content: raw,
      contentHtml: safeHtml,
      noteType: 'DOCUMENT',
    };
  }

  // Plain TXT -> safe paragraph HTML
  const escaped = raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const html = escaped
    .split(/\n{2,}/)
    .map((p) => `<p>${p.replace(/\n/g, '<br />')}</p>`)
    .join('');

  return {
    title: baseTitle,
    content: raw,
    contentHtml: DOMPurify.sanitize(html),
    noteType: 'TEXT',
  };
}
