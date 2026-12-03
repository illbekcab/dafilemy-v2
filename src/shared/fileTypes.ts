import type { ViewerCategory } from './types';

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif']);
const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'ogg', 'm4a', 'aac']);
const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mov']);
const CODE_EXTENSIONS = new Set([
  'js', 'ts', 'jsx', 'tsx', 'c', 'cpp', 'h', 'hpp', 'java', 'py', 'go',
  'rs', 'php', 'sql', 'sh', 'bash', 'zsh', 'css', 'scss', 'yaml', 'yml', 'toml', 'dockerfile',
]);
const TEXT_EXTENSIONS = new Set(['txt', 'log', 'env', 'ini', 'conf']);
const MARKDOWN_EXTENSIONS = new Set(['md', 'mdx', 'markdown']);

export function normalizeExtension(filename: string): string {
  const parts = filename.toLowerCase().trim().split('.');
  if (parts.length <= 1) return '';
  return parts[parts.length - 1];
}

export function resolveViewerCategory(extension: string, mimeType: string): ViewerCategory {
  const ext = extension.toLowerCase().replace(/^\./, '');
  const mime = mimeType.toLowerCase();

  if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
  if (ext === 'svg' || mime === 'image/svg+xml') return 'svg';
  if (IMAGE_EXTENSIONS.has(ext) || (mime.startsWith('image/') && !mime.includes('svg'))) return 'image';
  if (ext === 'json' || mime === 'application/json') return 'json';
  if (ext === 'csv' || mime === 'text/csv') return 'csv';
  if (ext === 'xml' || mime === 'application/xml' || mime === 'text/xml') return 'xml';
  if (ext === 'html' || ext === 'htm' || mime === 'text/html') return 'html';
  if (MARKDOWN_EXTENSIONS.has(ext) || mime === 'text/markdown') return 'markdown';
  if (CODE_EXTENSIONS.has(ext)) return 'code';
  if (TEXT_EXTENSIONS.has(ext) || mime === 'text/plain') return 'text';
  if (AUDIO_EXTENSIONS.has(ext) || mime.startsWith('audio/')) return 'audio';
  if (VIDEO_EXTENSIONS.has(ext) || mime.startsWith('video/')) return 'video';

  return 'unsupported';
}

export function determineCloudinaryResourceType(extension: string, mimeType: string): 'image' | 'video' | 'raw' {
  const ext = extension.toLowerCase().replace(/^\./, '');
  const mime = mimeType.toLowerCase();

  if (IMAGE_EXTENSIONS.has(ext) && mime.startsWith('image/') && ext !== 'svg') {
    return 'image';
  }
  if ((VIDEO_EXTENSIONS.has(ext) || AUDIO_EXTENSIONS.has(ext)) && (mime.startsWith('video/') || mime.startsWith('audio/'))) {
    return 'video';
  }
  return 'raw';
}

export function getCanonicalMimeType(extension: string, fallbackMime: string): string {
  const ext = extension.toLowerCase().replace(/^\./, '');
  const map: Record<string, string> = {
    pdf: 'application/pdf',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    avif: 'image/avif',
    svg: 'image/svg+xml',
    txt: 'text/plain; charset=utf-8',
    log: 'text/plain; charset=utf-8',
    md: 'text/markdown; charset=utf-8',
    mdx: 'text/markdown; charset=utf-8',
    json: 'application/json; charset=utf-8',
    csv: 'text/csv; charset=utf-8',
    xml: 'application/xml; charset=utf-8',
    html: 'text/html; charset=utf-8',
    htm: 'text/html; charset=utf-8',
    css: 'text/css; charset=utf-8',
    js: 'text/javascript; charset=utf-8',
    ts: 'text/plain; charset=utf-8',
    jsx: 'text/plain; charset=utf-8',
    tsx: 'text/plain; charset=utf-8',
    py: 'text/plain; charset=utf-8',
    c: 'text/plain; charset=utf-8',
    cpp: 'text/plain; charset=utf-8',
    java: 'text/plain; charset=utf-8',
    go: 'text/plain; charset=utf-8',
    rs: 'text/plain; charset=utf-8',
    php: 'text/plain; charset=utf-8',
    sql: 'text/plain; charset=utf-8',
    sh: 'text/plain; charset=utf-8',
    bash: 'text/plain; charset=utf-8',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    m4a: 'audio/mp4',
    aac: 'audio/aac',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
  };
  return map[ext] || fallbackMime || 'application/octet-stream';
}

export function getPrismLanguage(extension: string): string {
  const ext = extension.toLowerCase().replace(/^\./, '');
  const map: Record<string, string> = {
    js: 'javascript',
    jsx: 'jsx',
    ts: 'typescript',
    tsx: 'tsx',
    py: 'python',
    rb: 'ruby',
    java: 'java',
    c: 'c',
    cpp: 'cpp',
    h: 'c',
    hpp: 'cpp',
    cs: 'csharp',
    go: 'go',
    rs: 'rust',
    php: 'php',
    sql: 'sql',
    sh: 'bash',
    bash: 'bash',
    zsh: 'bash',
    html: 'markup',
    xml: 'markup',
    svg: 'markup',
    css: 'css',
    json: 'json',
    md: 'markdown',
    yaml: 'yaml',
    yml: 'yaml',
  };
  return map[ext] || 'clike';
}
