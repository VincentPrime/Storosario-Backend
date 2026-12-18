import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { AppError } from './AppError';

/** Pictures live in <backend>/uploads/<kind>/<random>.<ext> (same folder whether running src or dist). */
export const UPLOAD_ROOT = path.resolve(__dirname, '..', '..', 'uploads');
export const IMAGE_KINDS = ['profile', 'signature'] as const;
export type ImageKind = (typeof IMAGE_KINDS)[number];
const MAX_BYTES = 2 * 1024 * 1024;
const NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/;

export function ensureUploadDirs() {
  for (const k of IMAGE_KINDS) fs.mkdirSync(path.join(UPLOAD_ROOT, k), { recursive: true });
}

/** Identifies the image by its first bytes, so a renamed .exe cannot pass as a picture. */
function sniff(b: Buffer): 'jpg' | 'png' | 'webp' | null {
  if (b.length > 12 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.length > 12 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (b.length > 12 && b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  return null;
}

/** Saves a data-URL image and returns the relative path to store in the database, e.g. "profile/<uuid>.jpg". */
export async function saveImage(kind: ImageKind, dataUrl: string): Promise<string> {
  const m = /^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) throw new AppError(400, 'Upload a PNG, JPEG or WebP image');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > MAX_BYTES) throw new AppError(413, 'The image is larger than 2 MB');
  const ext = sniff(buf);
  if (!ext) throw new AppError(400, 'That file is not a valid PNG, JPEG or WebP image');
  ensureUploadDirs();
  const name = `${crypto.randomUUID()}.${ext}`;
  await fs.promises.writeFile(path.join(UPLOAD_ROOT, kind, name), buf);
  return `${kind}/${name}`;
}

/** Absolute path of a stored picture, or null if the kind/name is not valid or the file is missing. */
export function resolveImage(kind: string, name: string): string | null {
  if (!(IMAGE_KINDS as readonly string[]).includes(kind) || !NAME.test(name)) return null;
  const full = path.join(UPLOAD_ROOT, kind, name);
  return fs.existsSync(full) ? full : null;
}

export async function deleteImage(rel?: string | null) {
  if (!rel) return;
  const [kind, name] = rel.split('/');
  const full = resolveImage(kind, name ?? '');
  if (full) await fs.promises.unlink(full).catch(() => undefined);
}
