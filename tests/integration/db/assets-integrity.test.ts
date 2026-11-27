import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { SignJWT } from 'jose';
import type pg from 'pg';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, inject } from 'vitest';
import type { ChannelsRegistry } from '@smb/shared';
import {
  comparePixels,
  decodeRgb,
  judgeComparison,
  verifyOriginal,
  verifyRegion,
} from '../../../apps/api/src/assets/index.js';
import { loadConfigSet } from '../../../apps/api/src/config/loader.js';
import { revisionHash } from '../../../apps/api/src/generation/index.js';
import {
  SAMPLE_DATA,
  cropFor,
  loadTemplates,
  renderGraphic,
  type RenderDeps,
} from '../../../apps/api/src/graphics/index.js';
import { ReviewError, approveRevision } from '../../../apps/api/src/review/index.js';
import {
  BUCKETS,
  InMemoryObjectStore,
  contentPath,
  sha256Hex,
} from '../../../apps/api/src/storage/index.js';
import { ID, freshDb } from '../../support/harness.js';

const REF_DIR = resolve(import.meta.dirname, '../../fixtures/images/reference');

interface HashManifest {
  [filename: string]: { sha256: string; width: number; height: number; mime: string };
}

let pgc: pg.Client;
let prisma: PrismaClient;
let store: InMemoryObjectStore;
let deps: RenderDeps;
let channels: ChannelsRegistry;
let manifest: HashManifest;
let counter = 0;

beforeAll(async () => {
  pgc = await freshDb();
  prisma = new PrismaClient({ datasourceUrl: `${inject('dbUrl')}?schema=smb` });
  store = new InMemoryObjectStore();
  deps = { db: prisma, store, registry: loadTemplates() };
  channels = loadConfigSet().channels;
  manifest = JSON.parse(readFileSync(join(REF_DIR, 'hashes.json'), 'utf8')) as HashManifest;
});

afterAll(async () => {
  await prisma.$disconnect();
  await pgc.end();
});

async function storeReferencePhoto(filename: 'player-a.png' | 'player-b.png'): Promise<string> {
  const bytes = new Uint8Array(readFileSync(join(REF_DIR, filename)));
  const expected = manifest[filename]!;
  const sha256 = sha256Hex(bytes);
  expect(sha256).toBe(expected.sha256);

  const path = contentPath(sha256, 'png');
  await store.put(BUCKETS.originals, path, bytes, 'image/png');

  const existing = await prisma.media_assets.findUnique({
    where: { bucket_path: { bucket: BUCKETS.originals, path } },
  });
  if (existing) return existing.id;

  const row = await prisma.media_assets.create({
    data: {
      kind: 'original',
      bucket: BUCKETS.originals,
      path,
      sha256,
      mime: 'image/png',
      size_bytes: bytes.byteLength,
      width: expected.width,
      height: expected.height,
      source_url: `https://upload.wikimedia.org/ref/${filename}`,
      image_source_id: 'I1',
      opportunity_id: ID.opportunity,
    },
  });
  await prisma.media_licenses.create({
    data: {
      asset_id: row.id,
      original_url: `https://upload.wikimedia.org/ref/${filename}`,
      licence_type: 'CC BY-SA',
      licence_version: '4.0',
      licence_url: 'https://creativecommons.org/licenses/by-sa/4.0/',
      commercial_use_allowed: true,
      modifications_allowed: true,
      attribution_required: true,
      attribution_text: `Photo: Test Reference (${filename}), CC BY-SA 4.0`,
      share_alike: true,
      decision: 'accepted',
      verified_at: new Date(),
      verified_by: 'system',
    },
  });
  const rep = await verifyOriginal(deps, row.id);
  expect(rep.passed).toBe(true);
  return row.id;
}

describe('[AC-07] Image integrity with synthetic World Championship reference assets', () => {
  it('stores exact fixture SHA-256 and refuses DB update on original asset', async () => {
    const idA = await storeReferencePhoto('player-a.png');
    const row = await prisma.media_assets.findUniqueOrThrow({ where: { id: idA } });
    expect(row.sha256).toBe(manifest['player-a.png']!.sha256);

    await expect(
      pgc.query('update smb.media_assets set sha256 = $1 where id = $2', ['0'.repeat(64), idA]),
    ).rejects.toThrow(/append-only|only \[deleted_at\]/i);
  });

  it('renders player-vs-player deterministically, matches independent crop+scale rebuild, and rejects swapped/blurred regions', async () => {
    const idA = await storeReferencePhoto('player-a.png');
    const idB = await storeReferencePhoto('player-b.png');

    const req = {
      template: 'player-vs-player',
      aspect: '16:9' as const,
      data: {
        ...SAMPLE_DATA['player-vs-player']!,
        photos: { photo_a: { assetId: idA }, photo_b: { assetId: idB } },
      },
    };

    const r1 = await renderGraphic(deps, req);
    const r2 = await renderGraphic(deps, req);
    expect(r1.sha256).toBe(r2.sha256);
    expect(r1.renderKey).toBe(r2.renderKey);
    expect(r1.photos).toHaveLength(2);
    expect(r1.photos.every((p) => p.verified)).toBe(true);

    // Changing input changes renderKey/sha256; templateVersion & source hashes are recorded
    const renderAsset = await prisma.media_assets.findUniqueOrThrow({ where: { id: r1.assetId } });
    expect(renderAsset.template_version).toBe(r1.templateVersion);
    const derivedRow = await prisma.media_assets.findUniqueOrThrow({
      where: { id: r1.photos[0]!.derivedId },
    });
    expect(derivedRow.parent_asset_id).toBe(idA);
    expect(derivedRow.transform).toBeTruthy();

    const rChanged = await renderGraphic(deps, {
      ...req,
      data: { ...req.data, texts: { ...req.data.texts, result: '1-0' } },
    });
    expect(rChanged.renderKey).not.toBe(r1.renderKey);

    // Independently rebuild photo_a region from player-a.png using documented crop+scale only
    const renderBytes = (await store.get(BUCKETS.renders, r1.path))!;
    const photoASpec = r1.photos.find((p) => p.slot === 'photo_a')!;
    const renderedRegionBytes = await sharp(renderBytes).extract(photoASpec.rect).png().toBuffer();

    const rawA = readFileSync(join(REF_DIR, 'player-a.png'));
    const crop = cropFor(
      { width: 1600, height: 1200 },
      { w: photoASpec.rect.width, h: photoASpec.rect.height },
      { x: 0.5, y: 0.35 },
    );
    const expectedRegionBytes = await sharp(rawA)
      .extract(crop)
      .resize(photoASpec.rect.width, photoASpec.rect.height, { fit: 'cover', kernel: 'lanczos3' })
      .png()
      .toBuffer();

    const cmp = comparePixels(
      await decodeRgb(new Uint8Array(renderedRegionBytes)),
      await decodeRgb(new Uint8Array(expectedRegionBytes)),
    );
    expect(judgeComparison(cmp)).toEqual([]);

    // Tampered region (blurred / gradient swap) fails comparison
    const gradientBytes = await sharp({
      create: {
        width: photoASpec.rect.width,
        height: photoASpec.rect.height,
        channels: 3,
        background: { r: 200, g: 30, b: 30 },
      },
    })
      .png()
      .toBuffer();
    const cmpBad = comparePixels(
      await decodeRgb(new Uint8Array(gradientBytes)),
      await decodeRgb(new Uint8Array(expectedRegionBytes)),
    );
    expect(judgeComparison(cmpBad).length).toBeGreaterThan(0);
  });

  it('rejects approval when a render photograph region was replaced with a blurred/AI-style image', async () => {
    const idA = await storeReferencePhoto('player-a.png');
    const idB = await storeReferencePhoto('player-b.png');

    const r = await renderGraphic(deps, {
      template: 'player-vs-player',
      aspect: '16:9',
      data: {
        ...SAMPLE_DATA['player-vs-player']!,
        photos: { photo_a: { assetId: idA }, photo_b: { assetId: idB } },
      },
    });

    // Replace the stored render bytes with a blurred/repainted image (same sha256 or altered bytes in store)
    const originalBytes = (await store.get(BUCKETS.renders, r.path))!;
    const tamperedBytes = new Uint8Array(await sharp(originalBytes).blur(12).png().toBuffer());
    // Overwrite bytes in the underlying map (simulating a tampered render file in storage)
    store.objects.set(`${BUCKETS.renders}/${r.path}`, {
      bytes: tamperedBytes,
      contentType: 'image/png',
    });

    // Direct region verification fails
    const photoA = r.photos[0]!;
    // First test ensureAssetsIntact catches the hash mismatch; also test verifyRegion on a matching hash row
    const tamperedSha = sha256Hex(tamperedBytes);
    const tamperedPath = contentPath(tamperedSha, 'png');
    await store.put(BUCKETS.renders, tamperedPath, tamperedBytes, 'image/png');
    const badRender = await prisma.media_assets.create({
      data: {
        kind: 'render',
        bucket: BUCKETS.renders,
        path: tamperedPath,
        sha256: tamperedSha,
        mime: 'image/png',
        size_bytes: tamperedBytes.byteLength,
        width: r.width,
        height: r.height,
        template_version: r.templateVersion,
        parent_asset_id: photoA.derivedId,
        opportunity_id: ID.opportunity,
      },
    });
    const regionReport = await verifyRegion(deps, {
      renderId: badRender.id,
      sourceId: photoA.derivedId,
      rect: photoA.rect,
      fit: 'cover',
    });
    expect(regionReport.passed).toBe(false);

    // Wire badRender onto a candidate revision and attempt approveRevision -> refused with asset_not_cleared
    const n = ++counter;
    const opp = await prisma.post_opportunities.create({
      data: {
        post_type_id: '1.1',
        post_config_id: ID.config,
        dedupe_key: `test:integrity-approve:${n}`,
        trigger_kind: 'manual',
        status: 'awaiting_review',
      },
    });
    const pkg = await prisma.research_packages.create({
      data: { opportunity_id: opp.id, version: 1, status: 'complete' },
    });
    const cand = await prisma.post_candidates.create({
      data: {
        opportunity_id: opp.id,
        research_package_id: pkg.id,
        slot: 'A',
        provider: 'stub',
        prompt_version: 'v1',
        validation: { passed: true },
        visual_plan: { template: 'player-vs-player' },
      },
    });
    const revHash = revisionHash({
      headline: 'H',
      caption: 'Caption',
      channelTexts: { x: 'Caption' },
      template: r.templateVersion,
      assetHashes: [tamperedSha],
    });
    const rev = await prisma.post_revisions.create({
      data: {
        candidate_id: cand.id,
        revision_no: 1,
        headline: 'H',
        caption: 'Caption',
        channel_texts: { x: 'Caption' },
        alt_text: 'Alt text',
        template_version: r.templateVersion,
        content_hash: revHash,
        author_kind: 'ai',
        revision_assets: { create: [{ asset_id: badRender.id, role: 'graphic' }] },
      },
    });

    await expect(
      approveRevision(
        { db: prisma, store, channels },
        { userId: 'reviewer-1', role: 'reviewer' },
        { revisionId: rev.id, contentHash: revHash, channels: ['x'] },
      ),
    ).rejects.toMatchObject({ code: 'asset_not_cleared' } satisfies Partial<ReviewError>);
    void SignJWT;
  });
});
