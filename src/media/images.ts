/**
 * Images for agy (T15, docs/02 §6.8). stream-json input only takes text (spike S0 run 2: an image block makes
 * agy exit 1), but in plan mode agy can look at an image file in its working directory with `read_file`. So
 * images from the conversation (user messages, view_image tool results) are saved into the isolated dir and
 * the transcript points at the file.
 *
 * Only the last `maxImages` distinct images are kept; older ones become a short text note, to bound the
 * context and quota each turn costs.
 */
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { CanonicalRequest, ContentPart } from '../types/index.js';

export type ImagePart = Extract<ContentPart, { type: 'image' }>;

export const DEFAULT_MAX_IMAGES = 3;
/** Larger images are not saved (Codex screenshots are a few MB at most). */
export const DEFAULT_MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const IMAGE_DIR = 'img';

const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

export interface MediaOptions {
  maxImages?: number;
  maxImageBytes?: number;
}

export interface SavedImage {
  /** Relative to the isolated dir, with forward slashes, e.g. img/3f2a….png */
  relPath: string;
  absPath: string;
  bytes: number;
  sha256: string;
}

export interface PreparedImages {
  /** For renderPrompt's `renderImage` option. */
  renderImage(part: ImagePart): string;
  saved: SavedImage[];
  /** Image parts replaced by a note: older than the last maxImages, too big, or not a supported type. */
  skipped: number;
}

type Disposition = { kind: 'saved'; image: SavedImage } | { kind: 'skipped'; note: string };

function imageParts(req: CanonicalRequest): ImagePart[] {
  const out: ImagePart[] = [];
  for (const t of req.turns) {
    if (t.kind !== 'user' && t.kind !== 'tool_result') continue;
    for (const p of t.parts) if (p.type === 'image') out.push(p);
  }
  return out;
}

export function imageReference(img: SavedImage): string {
  return `[image: saved as ${img.relPath} in your working directory (${img.absPath}). Open that file to look at it.]`;
}

/**
 * Saves the images of `req` into `<dir>/img/` (deduplicated by content) and returns how to render each image
 * part in the transcript. Writing is skipped for files that already exist.
 */
export async function prepareImages(
  req: CanonicalRequest,
  dir: string,
  opts: MediaOptions = {},
): Promise<PreparedImages> {
  const maxImages = opts.maxImages ?? DEFAULT_MAX_IMAGES;
  const maxBytes = opts.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  const parts = imageParts(req);

  // Newest first, so the last N distinct images win.
  const byData = new Map<string, Disposition>();
  const byHash = new Map<string, SavedImage>();
  let kept = 0;
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]!;
    if (byData.has(part.dataBase64)) continue;
    const ext = EXTENSIONS[part.mime.toLowerCase()];
    if (!ext) {
      byData.set(part.dataBase64, {
        kind: 'skipped',
        note: `[image omitted: ${part.mime} is not supported]`,
      });
      continue;
    }
    const data = Buffer.from(part.dataBase64, 'base64');
    if (data.length === 0) {
      byData.set(part.dataBase64, { kind: 'skipped', note: '[image omitted: empty or invalid image data]' });
      continue;
    }
    if (data.length > maxBytes) {
      byData.set(part.dataBase64, {
        kind: 'skipped',
        note: `[image omitted: ${Math.round(data.length / 1024 / 1024)} MB is over the relay's limit]`,
      });
      continue;
    }
    const sha256 = createHash('sha256').update(data).digest('hex');
    const existing = byHash.get(sha256);
    if (existing) {
      byData.set(part.dataBase64, { kind: 'saved', image: existing });
      continue;
    }
    if (kept >= maxImages) {
      byData.set(part.dataBase64, {
        kind: 'skipped',
        note: `[earlier image omitted: only the last ${maxImages} images are passed to the model]`,
      });
      continue;
    }
    const relPath = `${IMAGE_DIR}/${sha256.slice(0, 32)}.${ext}`;
    const image: SavedImage = {
      relPath,
      absPath: path.join(dir, IMAGE_DIR, `${sha256.slice(0, 32)}.${ext}`),
      bytes: data.length,
      sha256,
    };
    await mkdir(path.dirname(image.absPath), { recursive: true });
    await writeFile(image.absPath, data);
    byHash.set(sha256, image);
    byData.set(part.dataBase64, { kind: 'saved', image });
    kept++;
  }

  let skipped = 0;
  for (const p of parts) if (byData.get(p.dataBase64)?.kind === 'skipped') skipped++;

  return {
    saved: [...byHash.values()].reverse(),
    skipped,
    renderImage(part) {
      const d = byData.get(part.dataBase64);
      if (!d) return '[image omitted]';
      return d.kind === 'saved' ? imageReference(d.image) : d.note;
    },
  };
}
