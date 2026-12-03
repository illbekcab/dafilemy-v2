import { sha1Base64Url, sha1Hex, timingSafeEqualStrings } from './crypto.ts';
import type { WorkerEnv } from './types.ts';

export interface WorkerCloudinaryConfig {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
}

export function getWorkerCloudinaryConfig(env: WorkerEnv): WorkerCloudinaryConfig | null {
  const cloudName = env.CLOUDINARY_CLOUD_NAME?.trim();
  const apiKey = env.CLOUDINARY_API_KEY?.trim();
  const apiSecret = env.CLOUDINARY_API_SECRET?.trim();
  if (!cloudName || !apiKey || !apiSecret) return null;
  return { cloudName, apiKey, apiSecret };
}

export async function generateWorkerUploadSignature(
  cfg: WorkerCloudinaryConfig,
  publicId: string,
  resourceType: 'image' | 'video' | 'raw'
) {
  const timestamp = Math.floor(Date.now() / 1000);
  const folder = 'dafilemy_vault';
  const type = 'authenticated' as const;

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

  const signature = await sha1Hex(`${serialized}${cfg.apiSecret}`);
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

export async function generateWorkerSignedDeliveryUrl(
  cfg: WorkerCloudinaryConfig,
  fullPublicId: string,
  resourceType: string,
  format?: string | null
): Promise<string> {
  let resourcePath = fullPublicId;
  if (resourceType !== 'raw' && format && !resourcePath.endsWith(`.${format}`)) {
    resourcePath = `${resourcePath}.${format}`;
  }
  const hash = await sha1Base64Url(`${resourcePath}${cfg.apiSecret}`);
  const shortSig = `s--${hash.substring(0, 8)}--`;
  return `https://res.cloudinary.com/${cfg.cloudName}/${resourceType}/authenticated/${shortSig}/v1/${resourcePath}`;
}

export async function verifyWorkerCloudinarySignature(
  cfg: WorkerCloudinaryConfig,
  publicId: string,
  version: number | string,
  receivedSignature: string
): Promise<boolean> {
  const expected = await sha1Hex(`public_id=${publicId}&version=${version}${cfg.apiSecret}`);
  return timingSafeEqualStrings(expected, receivedSignature);
}

export async function uploadBytesToCloudinary(
  cfg: WorkerCloudinaryConfig,
  bytes: Uint8Array,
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
  const signed = await generateWorkerUploadSignature(cfg, basePublicId, resourceType);

  const formData = new FormData();
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  formData.append('file', new Blob([copy], { type: mimeType || 'application/octet-stream' }), filename);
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
    throw new Error(`Cloudinary offload failed (${response.status}): ${errText.slice(0, 180)}`);
  }

  const payload = (await response.json()) as {
    public_id: string;
    version: number | string;
    signature: string;
    bytes: number;
    format?: string;
    resource_type: 'image' | 'video' | 'raw';
  };

  const valid = await verifyWorkerCloudinarySignature(
    cfg,
    payload.public_id,
    payload.version,
    payload.signature
  );
  if (!valid) {
    throw new Error('Cloudinary upload response signature verification failed');
  }

  return {
    publicId: payload.public_id,
    bytes: payload.bytes,
    format: payload.format || extension || null,
    resourceType: payload.resource_type || resourceType,
  };
}

export async function downloadCloudinaryBytes(
  cfg: WorkerCloudinaryConfig,
  fullPublicId: string,
  resourceType: string,
  format?: string | null
): Promise<Uint8Array> {
  const url = await generateWorkerSignedDeliveryUrl(cfg, fullPublicId, resourceType, format);
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch cold file from Cloudinary (${res.status})`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

export async function deleteWorkerCloudinaryAsset(
  cfg: WorkerCloudinaryConfig,
  fullPublicId: string,
  resourceType: string
): Promise<boolean> {
  const timestamp = Math.floor(Date.now() / 1000);
  const type = 'authenticated';
  const invalidate = 'true';
  const signature = await sha1Hex(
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

export async function fetchWorkerCloudinaryUsage(cfg: WorkerCloudinaryConfig): Promise<{
  available: boolean;
  plan: string;
  usedBytes: number | null;
  limitBytes: number | null;
  creditsUsedPercent: number | null;
} | null> {
  try {
    const auth = btoa(`${cfg.apiKey}:${cfg.apiSecret}`);
    const res = await fetch(`https://api.cloudinary.com/v1_1/${cfg.cloudName}/usage`, {
      headers: { Authorization: `Basic ${auth}` },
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
