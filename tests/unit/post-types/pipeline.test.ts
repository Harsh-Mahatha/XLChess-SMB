import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ANGLE_CATALOGUE,
  FACT_CATALOGUE,
  StubProvider,
  buildGenerationInput,
  isKnownFact,
  meetsMinimum,
  runGeneration,
  validateCandidate,
  type ChessEvent,
  type ChessPuzzle,
  type ClaimView,
  type GenerationInput,
  type OperatorEntry,
  type Sourced,
} from '@smb/shared';
import { loadConfigSet } from '../../../apps/api/src/config/loader.js';
import { loadTemplates } from '../../../apps/api/src/graphics/registry.js';
import { researchFromGathered } from '../../../apps/api/src/research/package.js';
import { rankStories } from '../../../apps/api/src/story/select.js';
import { normalisePuzzle } from '../../../apps/api/src/sources/lichess/puzzles.js';
import { buildRenderData, dateRange } from '../../../apps/api/src/workflow/render-data.js';
import { CHANNELS } from '../generation/helpers.js';
import { event, gathered, reliabilityOf } from '../research/helpers.js';

/**
 * Module 1.22: every new post type goes through research, story selection, generation and validation with the
 * same gates as the World Championship. Nothing here touches a network or a database.
 */

const NOW = new Date('2026-12-01T10:00:00Z');
const set = loadConfigSet();
const configOf = (id: string) => set.configs.find((c) => c.config.id === id)!.config;
const templates = loadTemplates();
const RELIABILITY = { ...{ D6: 'structured_feed', D7: 'official' } } as const;
const reliability = (id: string) =>
  (RELIABILITY as Record<string, 'structured_feed' | 'official'>)[id] ?? reliabilityOf(id);

const prov = (sourceId: string, seed: string) => ({
  sourceId,
  recordId: randomUUID(),
  url: 'https://example.org/evidence',
  retrievedAt: NOW.toISOString(),
  adapterVersion: 'test/1',
  payloadHash: createHash('sha256').update(`${sourceId}:${seed}`).digest('hex'),
});

const puzzleOf = (name: string): Sourced<ChessPuzzle> => {
  const body = JSON.parse(
    readFileSync(
      resolve(import.meta.dirname, '../../fixtures/sources/lichess-puzzles', `${name}.json`),
      'utf8',
    ),
  );
  return { data: normalisePuzzle(body, name).data, provenance: prov('D6', name) };
};

const entry: Sourced<OperatorEntry> = {
  data: {
    sourceId: 'D7',
    externalId: 'entry-1',
    stream: 'xlchess_updates',
    title: 'Opening explorer is live',
    summary: 'Browse popular lines and win rates for any position.',
    version: 'v2.4',
    url: 'https://xlchess.org/updates/opening-explorer',
    releasedAt: '2026-11-28T09:00:00.000Z',
  },
  provenance: prov('D7', 'entry-1'),
};

function claimsFor(
  postTypeId: string,
  g: Parameters<typeof gathered>[0],
  subject = { eventRefs: {} } as Parameters<typeof researchFromGathered>[1]['subject'],
) {
  const config = configOf(postTypeId);
  const pkg = researchFromGathered(gathered(g), {
    subject,
    requiredFacts: config.contentRules.requiredFacts,
    phase: null,
    reliabilityOf: reliability,
  });
  const views: ClaimView[] = pkg.claims.map((c) => ({
    claimKey: c.claimKey,
    value: c.value,
    verification: c.verification,
    confidence: c.confidence,
    eventTime: c.eventTime,
  }));
  return { config, pkg, views };
}

function select(postTypeId: string, views: ClaimView[]) {
  const config = configOf(postTypeId);
  return rankStories({
    phase: null,
    claims: views,
    history: [],
    channels: ['x'],
    staleAfterMinutes: config.retryPolicy.staleAfterMinutes,
    deduplication: config.deduplication,
    storySelection: config.storySelection,
    now: NOW,
  });
}

function inputFor(postTypeId: string, views: ClaimView[], angleId: string): GenerationInput {
  const config = configOf(postTypeId);
  return buildGenerationInput({
    postType: postTypeId,
    opportunityId: 'opp',
    packageId: 'pkg',
    phase: null,
    angleId,
    claims: views,
    contentRules: config.contentRules,
    channelIds: ['x'],
    channels: CHANNELS,
    imageRules: config.imageRules,
  });
}

/** Research, selection, generation and validation, as the pipeline does them. */
async function throughGeneration(
  postTypeId: string,
  g: Parameters<typeof gathered>[0],
  subject?: never,
) {
  const { pkg, views } = claimsFor(postTypeId, g, subject);
  expect(pkg.status, JSON.stringify(pkg.summary.missing)).toBe('complete');
  const picked = select(postTypeId, views);
  expect(picked.outcome, picked.reason).toBe('selected');
  const input = inputFor(postTypeId, views, picked.selected!.angleId);
  const generation = await runGeneration(new StubProvider(), input);
  return { views, picked, input, generation };
}

describe('1.8 Tata Steel (upcoming tournament)', () => {
  const upcoming = (): Sourced<ChessEvent> =>
    event({
      name: 'Tata Steel Chess Masters 2027',
      status: 'upcoming',
      location: 'Wijk aan Zee',
      rounds: ['upcoming'],
    });

  it('produces three validated candidates from an upcoming broadcast', async () => {
    const { picked, generation } = await throughGeneration('1.8', {
      events: [upcoming()],
      games: [],
    });
    expect(picked.selected!.angleId).toBe('event_intro');
    expect(generation.candidates).toHaveLength(3);
    for (const c of generation.candidates)
      expect(c.validation.passed, JSON.stringify(c.validation)).toBe(true);
  });

  it('is not researchable without a venue: the package is partial, so generation is blocked', () => {
    const e = upcoming();
    const noVenue = { ...e, data: { ...e.data, location: undefined } };
    const { pkg } = claimsFor('1.8', { events: [noVenue], games: [] });
    expect(pkg.status).toBe('partial');
    expect(pkg.summary.missing.map((m) => m.fact)).toContain('event.venue');
  });

  it('maps research to the upcoming-tournament graphic, and formats the dates', () => {
    const { views } = claimsFor('1.8', { events: [upcoming()], games: [] });
    const r = buildRenderData(
      templates.get('upcoming-tournament'),
      views.map((v) => ({ claimKey: v.claimKey, value: v.value })),
      [],
      'Tata Steel is coming',
    );
    expect(r.mapped && r.data.texts).toMatchObject({
      event_name: 'Tata Steel Chess Masters 2027',
      venue: 'Wijk aan Zee',
    });
    expect(dateRange('2027-01-16T00:00:00Z', '2027-01-31T00:00:00Z')).toBe('16–31 January 2027');
    expect(dateRange('2027-01-30T00:00:00Z', '2027-02-02T00:00:00Z')).toBe(
      '30 January 2027 – 2 February 2027',
    );
  });
});

describe.each([
  ['7.1', 'mate-in-2', 'mate_challenge'],
  ['7.3', 'best-move', 'puzzle_challenge'],
])('%s puzzle post type (%s)', (postTypeId, fixtureName, angle) => {
  const subject = { eventRefs: {}, puzzleRef: { sourceId: 'D6', externalId: 'x' } } as never;
  const run = () =>
    throughGeneration(
      postTypeId,
      { events: [], games: [], puzzles: [puzzleOf(fixtureName)] },
      subject,
    );

  it('selects the puzzle angle and produces three validated candidates', async () => {
    const { picked, generation } = await run();
    expect(picked.selected!.angleId).toBe(angle);
    expect(generation.candidates).toHaveLength(3);
    for (const c of generation.candidates)
      expect(c.validation.passed, JSON.stringify(c.validation)).toBe(true);
  });

  it('never shows the model the solution, and no candidate text gives it away', async () => {
    const { input, generation } = await run();
    expect(JSON.stringify(generation.keyPoints ?? {})).not.toMatch(/solution/i);
    const solution = (
      input.facts.find((f) => f.key === 'puzzle.solution')!.value as { san: string[] }
    ).san;
    for (const c of generation.candidates) {
      const text = [c.draft.headline, c.draft.caption, ...Object.values(c.draft.channelTexts)].join(
        ' ',
      );
      for (const move of solution) {
        expect(text.includes(move.replace(/[+#]$/, '')), move).toBe(false);
      }
    }
  });

  it('rejects a candidate that states the answer or cites the solution', async () => {
    const { input } = await run();
    const solution = (
      input.facts.find((f) => f.key === 'puzzle.solution')!.value as { san: string[] }
    ).san;
    const first = solution[0]!;
    const base = {
      headline: 'Can you find it?',
      caption: 'White to play.',
      channelTexts: { x: 'White to play.' },
      claimKeys: ['puzzle.position'],
      hashtags: [],
    };
    const codes = (over: object) =>
      validateCandidate({ ...base, ...over }, input)
        .issues.filter((i) => i.severity === 'error')
        .map((i) => i.code);
    expect(
      codes({ caption: `Play ${first} and win.`, channelTexts: { x: `Play ${first} and win.` } }),
    ).toContain('solution_revealed');
    expect(codes({ claimKeys: ['puzzle.position', 'puzzle.solution'] })).toContain(
      'solution_cited',
    );
    expect(codes({})).not.toContain('solution_revealed');
  });

  it('maps research to the puzzle graphic with the board and never the solution', () => {
    const { views } = claimsFor(
      postTypeId,
      { events: [], games: [], puzzles: [puzzleOf(fixtureName)] },
      subject,
    );
    const r = buildRenderData(
      templates.get('chess-puzzle'),
      views.map((v) => ({ claimKey: v.claimKey, value: v.value })),
      [],
    );
    expect(r.mapped).toBe(true);
    if (!r.mapped) return;
    expect(r.data.boards?.position).toMatch(/ [wb] /);
    const solution = (
      views.find((v) => v.claimKey === 'puzzle.solution')!.value as { san: string[] }
    ).san;
    const drawn = JSON.stringify(r.data.texts);
    for (const move of solution) expect(drawn).not.toContain(move);
  });
});

describe('7.1 puzzle that fails its checks', () => {
  it('produces no puzzle claims and reports the problem', () => {
    const bad = puzzleOf('mate-in-2');
    bad.data = { ...bad.data, solution: ['a1a8', 'g7g6', 'e8h8'] };
    const { pkg } = claimsFor('7.1', { events: [], games: [], puzzles: [bad] });
    expect(pkg.status).not.toBe('complete');
    expect(pkg.claims).toHaveLength(0);
    expect(pkg.summary.issues[0]?.code).toBe('puzzle_invalid');
  });
});

describe('18.1 XLChess update', () => {
  const subject = { eventRefs: {}, entryRef: { sourceId: 'D7', externalId: 'entry-1' } } as never;

  it('produces three validated candidates from an operator entry', async () => {
    const { picked, generation } = await throughGeneration(
      '18.1',
      { events: [], games: [], entries: [entry] },
      subject,
    );
    expect(picked.selected!.angleId).toBe('release_note');
    for (const c of generation.candidates)
      expect(c.validation.passed, JSON.stringify(c.validation)).toBe(true);
  });

  it('treats the entry as official, and maps it to the update graphic', () => {
    const { pkg, views } = claimsFor('18.1', { events: [], games: [], entries: [entry] }, subject);
    expect(pkg.claims.every((c) => c.verification === 'verified')).toBe(true);
    const r = buildRenderData(
      templates.get('xlchess-update'),
      views.map((v) => ({ claimKey: v.claimKey, value: v.value })),
      [],
    );
    expect(r.mapped && r.data.texts).toMatchObject({
      headline: 'Opening explorer is live',
      cta: 'xlchess.org/updates/opening-explorer',
    });
  });

  it('is incomplete without a link, so it cannot be posted', () => {
    const noUrl = { ...entry, data: { ...entry.data, url: undefined as never } };
    const { pkg } = claimsFor('18.1', { events: [], games: [], entries: [noUrl] }, subject);
    expect(pkg.status).toBe('partial');
  });
});

describe('every enabled post type keeps the same gates (module 1.22 done-when)', () => {
  const enabled = set.configs.filter((c) => c.config.enabled).map((c) => c.config);

  it('lists the post types shipped so far', () => {
    expect(enabled.map((c) => c.id).sort()).toEqual(
      ['1.1', '1.14', '1.2', '1.8', '1.9', '18.1', '7.1', '7.3'].sort(),
    );
  });

  it.each(enabled.map((c) => [c.id, c] as const))(
    '%s: approval, candidates, evidence and sources',
    (_id, config) => {
      // Human approval and three candidates cannot be configured away.
      expect(config.approvalRequired).toBe(true);
      expect(config.contentRules.candidateCount).toBe(3);

      // Every required fact exists in the catalogue (so it is verified by code, never trusted from a model).
      for (const f of config.contentRules.requiredFacts) expect(isKnownFact(f), f).toBe(true);

      // A source that can supply data is approved for automated retrieval, and at least one such source is listed.
      const live = config.sources
        .map((id) => set.sources.sources.find((x) => x.id === id)!)
        .filter((s) => s.kind === 'data' && s.capabilities.length > 0);
      expect(live.length).toBeGreaterThan(0);
      for (const s of live) {
        expect(s.kind === 'data' && s.policy.status, s.id).toBe('approved');
        expect(s.kind === 'data' && s.policy.automatedRetrieval, s.id).toBe(true);
      }

      // Every angle it allows needs only facts the post type actually researches.
      for (const id of config.storySelection?.angles ?? []) {
        const angle = ANGLE_CATALOGUE.find((x) => x.id === id)!;
        for (const fact of angle.requiredFacts) {
          expect(config.contentRules.requiredFacts, `${id} needs ${fact}`).toContain(fact);
        }
      }

      // The graphic template it names exists.
      if (config.imageRules.template) expect(templates.has(config.imageRules.template)).toBe(true);

      // Anything that needs a photograph still goes through the licence-checked image sources.
      if (config.imageRules.need !== 'none') expect(config.imageSources).toContain('I1');
    },
  );

  it('keeps results and scores at the strict verification level', () => {
    for (const k of ['game.result', 'match.score', 'match.situation', 'event.outcome'] as const) {
      expect(FACT_CATALOGUE[k].minVerification).toBe('verified');
    }
    expect(meetsMinimum('single_source', FACT_CATALOGUE['game.result'].minVerification)).toBe(
      false,
    );
  });
});
