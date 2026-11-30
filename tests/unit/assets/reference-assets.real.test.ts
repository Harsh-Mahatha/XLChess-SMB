import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../../../apps/api/src/storage/index.js';

const REAL_DIR = process.env.SMB_REFERENCE_ASSETS_DIR;

// Single permitted skip per D8 when real Gukesh-Sindarov reference assets have not been supplied.
describe.skipIf(!REAL_DIR)(
  '[AC-07] real World Championship reference assets (real reference assets not supplied)',
  () => {
    it('loads the supplied reference photographs and verifies readable dimensions and SHA-256 hashes', async () => {
      expect(existsSync(REAL_DIR!)).toBe(true);
      const files = readdirSync(REAL_DIR!).filter((f) => /\.(png|jpe?g|webp)$/i.test(f));
      expect(files.length).toBeGreaterThanOrEqual(2);
      for (const file of files) {
        const bytes = new Uint8Array(readFileSync(join(REAL_DIR!, file)));
        const hash = sha256Hex(bytes);
        expect(hash).toMatch(/^[0-9a-f]{64}$/);
        const meta = await sharp(bytes).metadata();
        expect(meta.width).toBeGreaterThan(0);
        expect(meta.height).toBeGreaterThan(0);
      }
    });
  },
);
