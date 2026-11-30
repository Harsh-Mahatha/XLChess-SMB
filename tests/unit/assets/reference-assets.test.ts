import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { PhotoTransform } from '@smb/shared';
import {
  applyTransform,
  comparePixels,
  decodeRgb,
  judgeComparison,
} from '../../../apps/api/src/assets/pixels.js';
import { sha256Hex } from '../../../apps/api/src/storage/index.js';

const REF_DIR = resolve(import.meta.dirname, '../../fixtures/images/reference');

interface HashManifest {
  [filename: string]: { sha256: string; width: number; height: number; mime: string };
}

describe('[AC-07] Synthetic World Championship reference assets', () => {
  const manifest = JSON.parse(readFileSync(join(REF_DIR, 'hashes.json'), 'utf8')) as HashManifest;

  it('matches the committed SHA-256 hashes and dimensions', async () => {
    for (const [name, expected] of Object.entries(manifest)) {
      const bytes = new Uint8Array(readFileSync(join(REF_DIR, name)));
      expect(sha256Hex(bytes)).toBe(expected.sha256);
      const meta = await sharp(bytes).metadata();
      expect(meta.width).toBe(expected.width);
      expect(meta.height).toBe(expected.height);
    }
  });

  it('independently rebuilds a permitted crop+scale+encode and rejects unauthorized edits or swapped gradients', async () => {
    const srcA = new Uint8Array(readFileSync(join(REF_DIR, 'player-a.png')));
    const transform = PhotoTransform.parse({
      spec: 1,
      crop: { left: 200, top: 0, width: 1200, height: 1000 },
      resize: { width: 470, height: 392, fit: 'cover' },
      encode: { format: 'png' },
    });

    const derived = await applyTransform(srcA, transform);
    const derived2 = await applyTransform(srcA, transform);
    expect(sha256Hex(derived.bytes)).toBe(sha256Hex(derived2.bytes));

    // Independent rebuild directly with Sharp using only the documented crop + resize
    const independent = new Uint8Array(
      await sharp(srcA)
        .extract({ left: 200, top: 0, width: 1200, height: 1000 })
        .resize(470, 392, { fit: 'cover', kernel: 'lanczos3' })
        .png()
        .toBuffer(),
    );

    const cmpOk = comparePixels(await decodeRgb(derived.bytes), await decodeRgb(independent));
    expect(judgeComparison(cmpOk)).toEqual([]);

    // Unauthorized operation (blur) fails integrity comparison
    const blurred = new Uint8Array(await sharp(independent).blur(8).png().toBuffer());
    const cmpBlur = comparePixels(await decodeRgb(derived.bytes), await decodeRgb(blurred));
    expect(judgeComparison(cmpBlur).length).toBeGreaterThan(0);

    // Completely different gradient image fails integrity comparison
    const gradient = await sharp({
      create: { width: 470, height: 392, channels: 3, background: { r: 20, g: 120, b: 220 } },
    })
      .png()
      .toBuffer();
    const cmpGrad = comparePixels(
      await decodeRgb(derived.bytes),
      await decodeRgb(new Uint8Array(gradient)),
    );
    expect(judgeComparison(cmpGrad)).toContain('pixel_mismatch');
  });
});
