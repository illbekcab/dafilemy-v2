import crypto from 'node:crypto';
import { sha1Hex } from './crypto.ts';

export interface CloudinaryConfig {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
}

export function getCloudinaryConfig(): CloudinaryConfig | null {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME?.trim();
  const apiKey = process.env.CLOUDINARY_API_KEY?.trim();
  const apiSecret = process.env.CLOUDINARY_API_SECRET?.trim();
  if (!cloudName || !apiKey || !apiSecret) return null;
  return { cloudName, apiKey, apiSecret };
}

export interface SignedUploadParams {
  cloudName: string;
  apiKey: string;
  timestamp: number;
  signature: string;
  publicId: string;
  resourceType: 'image' | 'video' | 'raw';
  folder: string;
  type: 'authenticated';
}

export function generateCloudinaryUploadSignature(
  cfg: CloudinaryConfig,
  publicId: string,
  resourceType: 'image' | 'video' | 'raw'
): SignedUploadParams {
  const timestamp = Math.floor(Date.now() / 1000);
  const folder = 'dafilemy_vault';
  const type = 'authenticated';

  const paramsToSign: Record<string, string | number> = {
    folder,
    public_id: publicId,
    timestamp,
    type,
  };

  const serialized = Object.keys(paramsToSign)
    .sort()
    .map((key) => `${key}=${paramsToSign[key]}`)
    .join('&');

  const signature = sha1Hex(`${serialized}${cfg.apiSecret}`);

  return {
    cloudName: cfg.cloudName,
    apiKey: cfg.apiKey,
    timestamp,
    signature,
    publicId,
    resourceType,
    folder,
    type,
  };
}

export function generateSignedDeliveryUrl(
  cfg: CloudinaryConfig,
  fullPublicId: string,
  resourceType: string,
  format?: string | null
): string {
  const deliveryType = 'authenticated';
  let resourcePath = fullPublicId;

  if (resourceType !== 'raw' && format && !resourcePath.endsWith(`.${format}`)) {
    resourcePath = `${resourcePath}.${format}`;
  }

  const hash = crypto
    .createHash('sha1')
    .update(`${resourcePath}${cfg.apiSecret}`)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

  const shortSig = `s--${hash.substring(0, 8)}--`;
  return `https://res.cloudinary.com/${cfg.cloudName}/${resourceType}/${deliveryType}/${shortSig}/v1/${resourcePath}`;
}

export function verifyCloudinaryUploadResponse(
  cfg: CloudinaryConfig,
  publicId: string,
  version: number | string,
  receivedSignature: string
): boolean {
  const expected = sha1Hex(`public_id=${publicId}&version=${version}${cfg.apiSecret}`);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(receivedSignature, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Physically uploads a binary buffer from Hot Storage (PostgreSQL / local fast cache)
 * into Cloudinary authenticated cold storage and verifies the returned signature.
 */
export async function uploadBufferToCloudinary(
  cfg: CloudinaryConfig,
  data: Buffer | Uint8Array,
  filename: string,
  mimeType: string,
  resourceType: 'image' | 'video' | 'raw',
  extension: string
): Promise<{
  publicId: string;
  bytes: number;
  format: string | null;
  resourceType: 'image' | 'video' | 'raw';
}> {
  const uniqueToken = crypto.randomUUID().replace(/-/g, '');
  const basePublicId =
    resourceType === 'raw' && extension ? `cold_${uniqueToken}.${extension}` : `cold_${uniqueToken}`;
  const signed = generateCloudinaryUploadSignature(cfg, basePublicId, resourceType);

  const formData = new FormData();
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const blob = new Blob([copy], { type: mimeType || 'application/octet-stream' });
  formData.append('file', blob, filename);
  formData.append('api_key', signed.apiKey);
  formData.append('timestamp', String(signed.timestamp));
  formData.append('signature', signed.signature);
  formData.append('public_id', signed.publicId);
  formData.append('folder', signed.folder);
  formData.append('type', signed.type);

  const response = await fetch(
    `https://api.cloudinary.com/v1_1/${cfg.cloudName}/${resourceType}/upload`,
    { method: 'POST', body: formData }
  );

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`Cloudinary cooling upload failed (${response.status}): ${errText.slice(0, 180)}`);
  }

  const payload = (await response.json()) as {
    public_id: string;
    version: number | string;
    signature: string;
    bytes: number;
    format?: string;
    resource_type: 'image' | 'video' | 'raw';
  };

  if (!verifyCloudinaryUploadResponse(cfg, payload.public_id, payload.version, payload.signature)) {
    throw new Error('Cloudinary upload response signature verification failed');
  }

  return {
    publicId: payload.public_id,
    bytes: payload.bytes,
    format: payload.format || extension || null,
    resourceType: payload.resource_type || resourceType,
  };
}

/**
 * Downloads a file's binary bytes from Cloudinary authenticated storage
 * so it can be re-hydrated back into fast PostgreSQL hot storage.
 */
export async function downloadCloudinaryBuffer(
  cfg: CloudinaryConfig,
  fullPublicId: string,
  resourceType: string,
  format?: string | null
): Promise<Buffer> {
  const signedUrl = generateSignedDeliveryUrl(cfg, fullPublicId, resourceType, format);
  const res = await fetch(signedUrl);
  if (!res.ok) {
    throw new Error(`Failed to fetch file from Cloudinary (${res.status})`);
  }
  return Buffer.from(await res.arrayBuffer());
}

export async function deleteCloudinaryAsset(
  cfg: CloudinaryConfig,
  fullPublicId: string,
  resourceType: string
): Promise<boolean> {
  const timestamp = Math.floor(Date.now() / 1000);
  const type = 'authenticated';
  const invalidate = 'true';
  const signature = sha1Hex(
    `invalidate=${invalidate}&public_id=${fullPublicId}&timestamp=${timestamp}&type=${type}${cfg.apiSecret}`
  );

  const formData = new FormData();
  formData.append('public_id', fullPublicId);
  formData.append('type', type);
  formData.append('invalidate', invalidate);
  formData.append('api_key', cfg.apiKey);
  formData.append('timestamp', String(timestamp));
  formData.append('signature', signature);

  const response = await fetch(
    `https://api.cloudinary.com/v1_1/${cfg.cloudName}/${resourceType}/destroy`,
    { method: 'POST', body: formData }
  );

  if (!response.ok) return false;
  const result = (await response.json()) as { result?: string };
  return result.result === 'ok' || result.result === 'not found';
}

export async function fetchCloudinaryUsage(cfg: CloudinaryConfig): Promise<{
  available: boolean;
  plan: string;
  usedBytes: number | null;
  limitBytes: number | null;
  creditsUsedPercent: number | null;
} | null> {
  try {
    const credentials = Buffer.from(`${cfg.apiKey}:${cfg.apiSecret}`).toString('base64');
    const res = await fetch(`https://api.cloudinary.com/v1_1/${cfg.cloudName}/usage`, {
      headers: { Authorization: `Basic ${credentials}` },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      plan?: string;
      storage?: { usage?: number };
      credits?: { limit?: number; used_percent?: number };
    };
    return {
      available: true,
      plan: data.plan || 'Free',
      usedBytes: typeof data.storage?.usage === 'number' ? data.storage.usage : null,
      limitBytes:
        typeof data.credits?.limit === 'number'
          ? data.credits.limit * 1024 * 1024 * 1024
          : null,
      creditsUsedPercent:
        typeof data.credits?.used_percent === 'number' ? data.credits.used_percent : null,
    };
  } catch {
    return null;
  }
}
