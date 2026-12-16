import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prepareImages } from '../../src/media/index.js';
import { renderPrompt } from '../../src/prompt/index.js';
import type { CanonicalRequest, ContentPart } from '../../src/types/index.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'agy-relay-media-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const png = (seed: string): ContentPart => ({
  type: 'image',
  mime: 'image/png',
  dataBase64: Buffer.from(`\x89PNG fake ${seed}`).toString('base64'),
});
const sha = (p: ContentPart) =>
  createHash('sha256')
    .update(Buffer.from((p as { dataBase64: string }).dataBase64, 'base64'))
    .digest('hex');

function req(images: ContentPart[][]): CanonicalRequest {
  return {
    sessionKey: 's',
    model: 'm',
    systemTexts: [],
    turns: images.map((parts, i) =>
      i % 2 === 0
        ? { kind: 'user' as const, parts: [{ type: 'text' as const, text: `turn ${i}` }, ...parts] }
        : { kind: 'tool_result' as const, callId: `c${i}`, parts },
    ),
    tools: [],
    allowParallel: true,
  };
}

describe('prepareImages', () => {
  it('saves images under img/ by content hash and references them by path', async () => {
    const a = png('a');
    const r = await prepareImages(req([[a]]), dir);
    expect(r.saved).toHaveLength(1);
    const saved = r.saved[0]!;
    expect(saved.relPath).toBe(`img/${sha(a).slice(0, 32)}.png`);
    expect(readFileSync(saved.absPath)).toEqual(
      Buffer.from((a as { dataBase64: string }).dataBase64, 'base64'),
    );
    const ref = r.renderImage(a as never);
    expect(ref).toContain(saved.relPath);
    expect(ref).toContain(saved.absPath);
  });

  it('dedupes identical images and keeps only the last N distinct ones', async () => {
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(png) as ContentPart[];
    const r = await prepareImages(req([[a!], [b!], [c!, a!], [d!]]), dir, { maxImages: 3 });
    expect(r.saved.map((s) => s.sha256).sort()).toEqual([sha(a!), sha(c!), sha(d!)].sort());
    expect(r.renderImage(b as never)).toContain('earlier image omitted');
    expect(r.skipped).toBe(1);
    expect(readdirSync(path.join(dir, 'img'))).toHaveLength(3);
  });

  it('replaces unsupported or oversized images with a note', async () => {
    const svg: ContentPart = {
      type: 'image',
      mime: 'image/svg+xml',
      dataBase64: Buffer.from('<svg/>').toString('base64'),
    };
    const big = png('big'.repeat(100));
    const r = await prepareImages(req([[svg, big]]), dir, { maxImageBytes: 50 });
    expect(r.saved).toHaveLength(0);
    expect(r.renderImage(svg as never)).toContain('not supported');
    expect(r.renderImage(big as never)).toContain("over the relay's limit");
    expect(existsSync(path.join(dir, 'img'))).toBe(false);
  });

  it('renderPrompt allows opening the saved image files only when images were saved', async () => {
    const a = png('a');
    const request = req([[a]]);
    const r = await prepareImages(request, dir);
    const withFiles = renderPrompt(request, { renderImage: r.renderImage, imagesAsFiles: true }).text;
    expect(withFiles).toContain(r.saved[0]!.relPath);
    expect(withFiles).toContain('You may open those image files, and only those');
    const without = renderPrompt(req([[]])).text;
    expect(without).not.toContain('You may open those image files');
  });
});
