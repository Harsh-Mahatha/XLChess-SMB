import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, inject } from 'vitest';
import { assessLicence, scoreCandidate, type ImageSubject } from '@smb/shared';
import { loadConfigSet } from '../../../apps/api/src/config/loader.js';
import { syncSources } from '../../../apps/api/src/config/sources-sync.js';
import { syncConfigs } from '../../../apps/api/src/config/sync.js';
import { loadTemplates, slotForTemplate } from '../../../apps/api/src/graphics/registry.js';
import {
  ImageDiscoveryError,
  ImageDownloadError,
  assertAssetsLicensed,
  createImageRuntimes,
  discoverImages,
  type ImageDownloader,
  type ImageSourceAdapter,
  type ImageSourceRuntime,
} from '../../../apps/api/src/images/index.js';
import { cropFor } from '../../../apps/api/src/graphics/render.js';
import { RateLimiter } from '../../../apps/api/src/sources/limiter.js';
import { InMemoryObjectStore, sha1Hex } from '../../../apps/api/src/storage/index.js';
import { syntheticPhoto } from '../../unit/images/pictures.js';
import { FaultyTransport } from '../../support/faults.js';
import { freshDb, rows } from '../../support/harness.js';

const WIKIMEDIA_FIXTURES = resolve(import.meta.dirname, '../../fixtures/sources/wikimedia');
const readWikiFixture = (name: string) =>
  JSON.parse(readFileSync(join(WIKIMEDIA_FIXTURES, name), 'utf8'));

let pgc: pg.Client;
let prisma: PrismaClient;
let configId: string;
let counter = 0;

beforeAll(async () => {
  pgc = await freshDb();
  prisma = new PrismaClient({ datasourceUrl: `${inject('dbUrl')}?schema=smb` });
  const set = loadConfigSet();
  await syncSources(prisma, set.sources);
  await syncConfigs(prisma, set);
  const [active] = await rows<{ id: string }>(
    pgc,
    "select id from smb.post_configs where post_type_id = '1.1' and is_active",
  );
  configId = active!.id;
});

afterAll(async () => {
  await prisma.$disconnect();
  await pgc.end();
});

async function createOppWithSubject(): Promise<string> {
  const n = ++counter;
  const [opp] = await rows<{ id: string }>(
    pgc,
    `insert into smb.post_opportunities (post_type_id, post_config_id, dedupe_key, trigger_kind, phase, status)
     values ('1.1', $1, $2, 'manual', 'tournament', 'generating') returning id`,
    [configId, `test:img-fail:${n}`],
  );
  const [pkg] = await rows<{ id: string }>(
    pgc,
    `insert into smb.research_packages (opportunity_id, version, status)
     values ($1, 1, 'complete') returning id`,
    [opp!.id],
  );
  await prisma.research_claims.createMany({
    data: [
      {
        package_id: pkg!.id,
        claim_key: 'participants',
        description: 'Participants',
        value: [
          { name: 'Gukesh D', fideId: '46616543' },
          { name: 'Sindarov J', fideId: '14204118' },
        ],
        verification: 'verified',
      },
      {
        package_id: pkg!.id,
        claim_key: 'event.name',
        description: 'Event',
        value: 'World Championship 2026',
        verification: 'verified',
      },
      {
        package_id: pkg!.id,
        claim_key: 'event.venue',
        description: 'Venue',
        value: 'Singapore',
        verification: 'verified',
      },
      {
        package_id: pkg!.id,
        claim_key: 'game.result',
        description: 'Result',
        value: {
          result: '1-0',
          white: 'Gukesh D',
          black: 'Sindarov J',
        },
        verification: 'verified',
      },
    ],
  });
  return opp!.id;
}

describe('[AC-06] Licence & image discovery failures', () => {
  it('assesses D7 Wikimedia fixtures: accepts CC BY-SA/BY/CC0 and rejects NC/ND/unknown/missing attribution', () => {
    const accepted = readWikiFixture('accepted-licences.json') as {
      query: { pages: Array<{ title: string; imageinfo: Array<{ extmetadata: Record<string, { value?: string }> }> }> };
    };
    for (const p of accepted.query.pages) {
      const m = p.imageinfo[0]!.extmetadata;
      const res = assessLicence({
        sourceId: 'I1',
        sourceName: 'Wikimedia Commons',
        originalUrl: 'https://upload.wikimedia.org/test.jpg',
        sourcePageUrl: 'https://commons.wikimedia.org/wiki/File:Test.jpg',
        licenceShortName: m.LicenseShortName?.value,
        licenceUrl: m.LicenseUrl?.value,
        author: m.Artist?.value,
        attributionRequired: m.AttributionRequired?.value === 'true',
        restrictions: [],
        nonFree: false,
      });
      expect(res.decision, p.title).toBe('accepted');
    }

    const rejected = readWikiFixture('rejected-licences.json') as {
      query: { pages: Array<{ title: string; imageinfo: Array<{ extmetadata: Record<string, { value?: string }> }> }> };
    };
    for (const p of rejected.query.pages) {
      const m = p.imageinfo[0]!.extmetadata;
      const res = assessLicence({
        sourceId: 'I1',
        sourceName: 'Wikimedia Commons',
        originalUrl: 'https://upload.wikimedia.org/test.jpg',
        sourcePageUrl: 'https://commons.wikimedia.org/wiki/File:Test.jpg',
        licenceShortName: m.LicenseShortName?.value,
        licenceUrl: m.LicenseUrl?.value,
        author: m.Artist?.value,
        attributionRequired: true,
        restrictions: [],
        nonFree: false,
      });
      expect(res.decision, p.title).toBe('rejected');
    }

    const missingAttr = readWikiFixture('missing-attribution.json') as {
      query: { pages: Array<{ title: string; imageinfo: Array<{ extmetadata: Record<string, { value?: string }> }> }> };
    };
    const mAttr = missingAttr.query.pages[0]!.imageinfo[0]!.extmetadata;
    const missingRes = assessLicence({
      sourceId: 'I1',
      sourceName: 'Wikimedia Commons',
      originalUrl: 'https://upload.wikimedia.org/test.jpg',
      sourcePageUrl: 'https://commons.wikimedia.org/wiki/File:Test.jpg',
      licenceShortName: mAttr.LicenseShortName?.value,
      licenceUrl: mAttr.LicenseUrl?.value,
      attributionRequired: true,
      restrictions: [],
      nonFree: false,
    });
    expect(missingRes.decision).toBe('rejected');
    expect(missingRes.reasons.join(' ')).toMatch(/attribution|author/i);
  });

  it('never assumes a photo is fine when the Wikimedia API is unreachable (HTTP 500)', async () => {
    const transport = new FaultyTransport();
    for (let i = 0; i < 6; i++) transport.status(500);

    const registry = structuredClone(loadConfigSet().sources);
    for (const s of registry.sources) {
      if (s.kind === 'image') s.limits.minIntervalMs = 0;
    }
    const runtimes = createImageRuntimes(registry, {
      userAgent: 'test-agent',
      fetchImpl: transport.fetch,
      sleep: async () => {},
    });

    const oppId = await createOppWithSubject();
    await expect(
      discoverImages(
        {
          db: prisma,
          runtimes,
          store: new InMemoryObjectStore(),
          downloader: { download: async () => ({ bytes: new Uint8Array(), mime: 'image/jpeg', byteLength: 0 }) },
          allowShareAlike: true,
        },
        oppId,
      ),
    ).rejects.toBeInstanceOf(ImageDiscoveryError);
  });

  it('handles 404 download, small photo rejection, and falls back to none_found when no licensable image exists', async () => {
    const oppId = await createOppWithSubject();
    const bytesSmall = await syntheticPhoto(200, 150, 'jpeg');
    const registry = structuredClone(loadConfigSet().sources);
    const entry = registry.sources.find((s) => s.id === 'I1' && s.kind === 'image')!;

    const adapter: ImageSourceAdapter = {
      id: 'I1',
      adapterVersion: 'fake/1',
      downloadHosts: ['upload.wikimedia.org'],
      async search({ subject }: { subject: ImageSubject }) {
        return [
          {
            sourceId: 'I1',
            externalId: `File:${subject.name}_404.jpg`,
            title: `${subject.name}_404.jpg`,
            pageUrl: `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(subject.name)}_404.jpg`,
            imageUrl: `https://upload.wikimedia.org/404_${encodeURIComponent(subject.name)}.jpg`,
            mime: 'image/jpeg',
            width: 1600,
            height: 1200,
            match: 'wikidata_image',
            subject,
            evidence: {
              sourceId: 'I1',
              sourceName: 'Wikimedia Commons',
              originalUrl: `https://upload.wikimedia.org/404_${encodeURIComponent(subject.name)}.jpg`,
              sourcePageUrl: `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(subject.name)}_404.jpg`,
              licenceShortName: 'CC BY 4.0',
              licenceUrl: 'https://creativecommons.org/licenses/by/4.0/',
              author: 'Photographer',
              restrictions: [],
              nonFree: false,
            },
          },
          {
            sourceId: 'I1',
            externalId: `File:${subject.name}_small.jpg`,
            title: `${subject.name}_small.jpg`,
            pageUrl: `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(subject.name)}_small.jpg`,
            imageUrl: `https://upload.wikimedia.org/small_${encodeURIComponent(subject.name)}.jpg`,
            mime: 'image/jpeg',
            width: 200,
            height: 150,
            match: 'wikidata_image',
            subject,
            evidence: {
              sourceId: 'I1',
              sourceName: 'Wikimedia Commons',
              originalUrl: `https://upload.wikimedia.org/small_${encodeURIComponent(subject.name)}.jpg`,
              sourcePageUrl: `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(subject.name)}_small.jpg`,
              licenceShortName: 'CC BY 4.0',
              licenceUrl: 'https://creativecommons.org/licenses/by/4.0/',
              author: 'Photographer',
              restrictions: [],
              nonFree: false,
              raw: { imageinfo: { sha1: sha1Hex(bytesSmall) } },
            },
          },
        ];
      },
    };

    const runtime: ImageSourceRuntime = {
      entry: entry as ImageSourceRuntime['entry'],
      adapter,
      ctx: { http: undefined as never, limits: entry.limits, baseUrl: entry.access.baseUrl ?? '' },
      limiter: new RateLimiter({ maxConcurrent: 1, minIntervalMs: 0 }),
    };

    const downloader: ImageDownloader = {
      async download(url) {
        if (url.includes('404_')) {
          throw new ImageDownloadError('http_status', 'HTTP 404 not found');
        }
        return { bytes: bytesSmall, mime: 'image/jpeg', byteLength: bytesSmall.byteLength };
      },
    };

    const result = await discoverImages(
      {
        db: prisma,
        runtimes: new Map([['I1', runtime]]),
        store: new InMemoryObjectStore(),
        downloader,
        allowShareAlike: true,
        slotForTemplate: slotForTemplate(loadTemplates()),
      },
      oppId,
    );

    expect(result.status).toBe('none_found');
    expect(result.chosen).toEqual([]);
    expect(result.errors.some((e) => e.includes('404'))).toBe(true);
  });

  it('rejects licence when a newer rejected licence row is recorded (licence change) and keeps crops in bounds', async () => {
    const oppId = await createOppWithSubject();
    const asset = await prisma.media_assets.create({
      data: {
        kind: 'original',
        bucket: 'originals',
        path: `lic-change/${++counter}.jpg`,
        sha256: counter.toString(16).padStart(64, '0'),
        mime: 'image/jpeg',
        width: 800,
        height: 2000,
        source_url: 'https://upload.wikimedia.org/changed.jpg',
        image_source_id: 'I1',
        opportunity_id: oppId,
      },
    });
    await prisma.media_licenses.create({
      data: {
        asset_id: asset.id,
        original_url: 'https://upload.wikimedia.org/changed.jpg',
        licence_type: 'CC BY-SA',
        licence_version: '4.0',
        licence_url: 'https://creativecommons.org/licenses/by-sa/4.0/',
        commercial_use_allowed: true,
        modifications_allowed: true,
        attribution_required: true,
        attribution_text: 'Photo: Test, CC BY-SA 4.0',
        share_alike: true,
        decision: 'accepted',
        verified_at: new Date('2026-11-20T10:00:00Z'),
        verified_by: 'system',
      },
    });
    await expect(assertAssetsLicensed(prisma, [asset.id])).resolves.toBeUndefined();

    // Licence changes to CC BY-NC-ND -> newer rejected licence row blocks use
    await prisma.media_licenses.create({
      data: {
        asset_id: asset.id,
        original_url: 'https://upload.wikimedia.org/changed.jpg',
        licence_type: 'CC BY-NC-ND',
        licence_version: '4.0',
        licence_url: 'https://creativecommons.org/licenses/by-nc-nd/4.0/',
        commercial_use_allowed: false,
        modifications_allowed: false,
        attribution_required: true,
        attribution_text: 'Photo: Test, CC BY-NC-ND 4.0',
        share_alike: false,
        decision: 'rejected',
        decision_reason: 'non-commercial',
        verified_at: new Date('2026-11-20T11:00:00Z'),
        verified_by: 'system',
      },
    });
    await expect(assertAssetsLicensed(prisma, [asset.id])).rejects.toThrow();

    // Wrong-aspect crop stays inside image
    const crop = cropFor({ width: 800, height: 2000 }, { w: 470, h: 392 }, { x: 0.5, y: 0.35 });
    expect(crop.left).toBeGreaterThanOrEqual(0);
    expect(crop.top).toBeGreaterThanOrEqual(0);
    expect(crop.left + crop.width).toBeLessThanOrEqual(800);
    expect(crop.top + crop.height).toBeLessThanOrEqual(2000);

    // scoreCandidate rejects unsupported MIME & weak player identity
    const scoreBad = scoreCandidate({
      sourceId: 'I1',
      externalId: 'File:x.jpg',
      title: 'x.jpg',
      pageUrl: 'https://commons.wikimedia.org/wiki/File:x.jpg',
      imageUrl: 'https://upload.wikimedia.org/x.jpg',
      mime: 'image/gif',
      width: 2000,
      height: 1500,
      match: 'search',
      subject: { role: 'player', name: 'Gukesh D' },
      evidence: {
        sourceId: 'I1',
        sourceName: 'Wikimedia Commons',
        originalUrl: 'https://upload.wikimedia.org/x.jpg',
        sourcePageUrl: 'https://commons.wikimedia.org/wiki/File:x.jpg',
      },
    });
    expect(scoreBad.eligible).toBe(false);
    expect(scoreBad.rejections).toEqual(expect.arrayContaining(['unsupported_type', 'weak_identity']));
  });
});
