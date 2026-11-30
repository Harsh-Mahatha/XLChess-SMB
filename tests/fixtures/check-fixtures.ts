import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { ChessEvent, ChessGame, ImageCandidate } from '@smb/shared';
import {
  mapConfirmedGame,
  mapCycleToEvent,
  type OfficialCycleRow,
  type OfficialGameRow,
} from '../../apps/api/src/sources/official/adapter.js';
import { normaliseBroadcast, normaliseGame } from '../../apps/api/src/sources/lichess/adapter.js';
import { parsePgnGames } from '../../apps/api/src/sources/lichess/pgn.js';

const ROOT = resolve(import.meta.dirname, 'sources');

function reviverCycle(raw: Record<string, unknown>): OfficialCycleRow {
  return {
    ...(raw as unknown as OfficialCycleRow),
    scheduled_start: new Date(String(raw.scheduled_start)),
    scheduled_end: new Date(String(raw.scheduled_end)),
    confirmed_start: raw.confirmed_start ? new Date(String(raw.confirmed_start)) : null,
    confirmed_end: raw.confirmed_end ? new Date(String(raw.confirmed_end)) : null,
    updated_at: new Date(String(raw.updated_at)),
  };
}

function reviverGame(raw: Record<string, unknown>): OfficialGameRow {
  return {
    ...(raw as unknown as OfficialGameRow),
    scheduled_at: raw.scheduled_at ? new Date(String(raw.scheduled_at)) : null,
    played_at: raw.played_at ? new Date(String(raw.played_at)) : null,
    confirmed_at: raw.confirmed_at ? new Date(String(raw.confirmed_at)) : null,
  };
}

const ImageInfoFixture = z.object({
  query: z.object({
    pages: z.array(
      z.object({
        title: z.string(),
        imageinfo: z.array(
          z.object({
            url: z.string().url(),
            descriptionurl: z.string().url(),
            width: z.number().int().positive(),
            height: z.number().int().positive(),
            mime: z.string(),
            extmetadata: z.record(
              z.string(),
              z.object({ value: z.unknown().optional() }).passthrough(),
            ),
          }),
        ),
      }),
    ),
  }),
});

const checked: string[] = [];

function checkReadme(dir: string): void {
  const p = join(ROOT, dir, 'README.md');
  if (!existsSync(p)) {
    throw new Error(`Missing provenance README.md in ${dir}`);
  }
  checked.push(`${dir}/README.md`);
}

function checkOfficial(): void {
  checkReadme('official');
  for (const name of ['game-finished.json', 'game-corrected.json']) {
    const raw = JSON.parse(readFileSync(join(ROOT, 'official', name), 'utf8')) as {
      cycle: Record<string, unknown>;
      games: Record<string, unknown>[];
    };
    if (!raw.cycle?.cycle_key || !raw.cycle?.title) {
      throw new Error(`official/${name}: missing cycle_key or title`);
    }
    const cycle = reviverCycle(raw.cycle);
    const games = raw.games.map(reviverGame);
    const ev = mapCycleToEvent(cycle, games);
    ChessEvent.parse(ev.data);
    for (const g of games) {
      const mapped = mapConfirmedGame(cycle, g);
      if (!mapped) throw new Error(`official/${name}: game not confirmed`);
      ChessGame.parse(mapped.data);
    }
    checked.push(`official/${name}`);
  }

  const invalid = JSON.parse(
    readFileSync(join(ROOT, 'official', 'missing-field.invalid.json'), 'utf8'),
  ) as { cycle?: Record<string, unknown> };
  if (invalid.cycle?.cycle_key && invalid.cycle?.title) {
    throw new Error('official/missing-field.invalid.json unexpectedly has required fields');
  }
  checked.push('official/missing-field.invalid.json (expected invalid)');
}

function checkLichess(): void {
  checkReadme('lichess');
  const tourRaw = JSON.parse(readFileSync(join(ROOT, 'lichess', 'tour.json'), 'utf8'));
  ChessEvent.parse(normaliseBroadcast(tourRaw));
  checked.push('lichess/tour.json');

  const emptyTourRaw = JSON.parse(
    readFileSync(join(ROOT, 'lichess', 'broadcast-empty.json'), 'utf8'),
  );
  ChessEvent.parse(normaliseBroadcast(emptyTourRaw));
  checked.push('lichess/broadcast-empty.json');

  const ndjson = readFileSync(join(ROOT, 'lichess', 'broadcasts.ndjson'), 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '');
  for (const line of ndjson) {
    ChessEvent.parse(normaliseBroadcast(JSON.parse(line)));
  }
  checked.push('lichess/broadcasts.ndjson');

  for (const pgnFile of ['round.pgn', 'round-in-progress.pgn', 'round-abandoned.pgn']) {
    const games = parsePgnGames(readFileSync(join(ROOT, 'lichess', pgnFile), 'utf8'));
    if (games.length === 0) throw new Error(`lichess/${pgnFile}: expected at least 1 game`);
    for (const g of games) {
      ChessGame.parse(
        normaliseGame(g, {
          url: 'https://lichess.org/broadcast/test/round-1/R1',
          roundExternalId: 'R1',
        }).data,
      );
    }
    checked.push(`lichess/${pgnFile}`);
  }

  // Negative fixtures must fail parsing
  let pgnFailed = false;
  try {
    parsePgnGames(readFileSync(join(ROOT, 'lichess', 'malformed.invalid.pgn'), 'utf8'));
  } catch {
    pgnFailed = true;
  }
  if (!pgnFailed) throw new Error('lichess/malformed.invalid.pgn unexpectedly parsed');
  checked.push('lichess/malformed.invalid.pgn (expected invalid)');

  const truncLines = readFileSync(join(ROOT, 'lichess', 'truncated.invalid.ndjson'), 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '');
  let ndjsonFailed = false;
  try {
    for (const l of truncLines) JSON.parse(l);
  } catch {
    ndjsonFailed = true;
  }
  if (!ndjsonFailed) throw new Error('lichess/truncated.invalid.ndjson unexpectedly parsed');
  checked.push('lichess/truncated.invalid.ndjson (expected invalid)');
}

function checkWikimedia(): void {
  checkReadme('wikimedia');
  for (const name of [
    'accepted-licences.json',
    'rejected-licences.json',
    'missing-attribution.json',
  ]) {
    const parsed = ImageInfoFixture.parse(
      JSON.parse(readFileSync(join(ROOT, 'wikimedia', name), 'utf8')),
    );
    for (const p of parsed.query.pages) {
      const info = p.imageinfo[0]!;
      ImageCandidate.parse({
        sourceId: 'I1',
        externalId: p.title,
        title: p.title.replace(/^File:/, ''),
        pageUrl: info.descriptionurl,
        imageUrl: info.url,
        mime: info.mime,
        width: info.width,
        height: info.height,
        match: 'search',
        subject: { role: 'generic', keywords: 'Test' },
        evidence: {
          sourceId: 'I1',
          sourceName: 'Wikimedia Commons',
          originalUrl: info.url,
          sourcePageUrl: info.descriptionurl,
          licenceShortName: String(info.extmetadata.LicenseShortName?.value ?? ''),
          restrictions: [],
          nonFree: false,
          raw: { extmetadata: info.extmetadata },
        },
      });
    }
    checked.push(`wikimedia/${name}`);
  }

  const changed = JSON.parse(
    readFileSync(join(ROOT, 'wikimedia', 'licence-url-changed.json'), 'utf8'),
  ) as { initial: unknown; changed: unknown };
  ImageInfoFixture.parse(changed.initial);
  ImageInfoFixture.parse(changed.changed);
  checked.push('wikimedia/licence-url-changed.json');

  for (const w of ['wikidata-with-fide.json', 'wikidata-without-fide.json']) {
    const data = JSON.parse(readFileSync(join(ROOT, 'wikimedia', w), 'utf8')) as {
      search: { query: { search: unknown[] } };
      entities: { entities: Record<string, unknown> };
    };
    if (!data.search?.query || !data.entities?.entities) {
      throw new Error(`wikimedia/${w}: invalid Wikidata shape`);
    }
    checked.push(`wikimedia/${w}`);
  }
}

function checkConflicts(): void {
  checkReadme('conflicts');
  const raw = JSON.parse(readFileSync(join(ROOT, 'conflicts', 'game-conflict.json'), 'utf8')) as {
    claimKey: string;
    sources: Array<{ sourceId: string; game: unknown }>;
  };
  if (raw.sources.length < 2) throw new Error('conflicts/game-conflict.json needs 2 sources');
  for (const s of raw.sources) {
    ChessGame.parse(s.game);
  }
  checked.push('conflicts/game-conflict.json');
}

checkOfficial();
checkLichess();
checkWikimedia();
checkConflicts();
// eslint-disable-next-line no-console
console.log(`Checked ${checked.length} source fixtures successfully.`);
