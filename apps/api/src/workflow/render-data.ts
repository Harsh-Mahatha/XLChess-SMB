import { longDate, type RenderDataInput, type TemplateManifest } from '@smb/shared';
import type { ChosenPhoto } from '../images/index.js';

export interface ClaimForRender {
  claimKey: string;
  value: unknown;
}

export type RenderDataResult =
  { mapped: true; data: RenderDataInput; photoSlots: string[] } | { mapped: false; reason: string };

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const asText = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined;

const initials = (name: string): string =>
  name
    .split(/[\s,.-]+/)
    .filter(Boolean)
    .map((p) => p[0]!.toUpperCase())
    .slice(0, 2)
    .join('');

/** Name parts long enough to be a surname: "Sindarov J", "Sindarov, J." and "Jonas Sindarov" all share "sindarov". */
const nameParts = (name: string): Set<string> =>
  new Set(
    name
      .toLowerCase()
      .split(/[^\p{L}]+/u)
      .filter((p) => p.length >= 3),
  );

function photoFor(name: string, photos: ChosenPhoto[]): ChosenPhoto | undefined {
  const parts = nameParts(name);
  return photos.find(
    (p) =>
      p.subject.role === 'player' && [...nameParts(p.subject.name)].some((part) => parts.has(part)),
  );
}

/**
 * Turns verified research into the words, flags and photographs a template draws (module 1.10 hand-off). Only
 * claim values and stored photographs go in: nothing comes from the model, so a graphic can never show a fact the
 * research package does not hold.
 *
 * V1 maps `player-vs-player` (a game result). Flags and ratings are left out until the research package carries a
 * verified federation and rating for each player. A template without a mapping returns `mapped: false`, and the
 * candidate goes to review without a graphic instead of with a guessed one.
 */
function mapGameResult(
  claims: ClaimForRender[],
  photos: ChosenPhoto[],
  /**
   * The revision's headline. Approval refuses a graphic made for a different headline, so it is part of the data
   * (and so of the render key) even for a template that does not draw it: a new headline gets its own render record.
   */
  headline?: string,
): RenderDataResult {
  const byKey = new Map(claims.map((c) => [c.claimKey, c.value]));
  const game = asRecord(byKey.get('game.result'));
  const white = asText(game?.white);
  const black = asText(game?.black);
  if (!game || !white || !black) {
    return { mapped: false, reason: 'the research has no verified game result with both players' };
  }
  const eventValue = byKey.get('event.name');
  const eventName = asText(eventValue) ?? asText(asRecord(eventValue)?.name);
  const round = asText(game.round);
  const subtitle = [eventName, round ? `Round ${round}` : undefined].filter(Boolean).join(' · ');
  const result = asText(game.result);

  const texts: Record<string, string> = {
    player_a: white,
    player_b: black,
    subtitle: subtitle || 'Chess',
    initials_a: initials(white),
    initials_b: initials(black),
    ...(result ? { result } : {}),
    ...(headline ? { headline: headline.slice(0, 1000) } : {}),
  };
  const photoData: NonNullable<RenderDataInput['photos']> = {};
  for (const [slot, name] of [
    ['photo_a', white],
    ['photo_b', black],
  ] as const) {
    const p = photoFor(name, photos);
    if (p)
      photoData[slot] = {
        assetId: p.assetId,
        credit: p.attributionText ? p.attributionText.slice(0, 300) : undefined,
      };
  }
  return {
    mapped: true,
    data: { texts, photos: photoData },
    photoSlots: Object.keys(photoData),
  };
}

// ---------------------------------------------------------------------------------------------
// Other templates (module 1.22)
// ---------------------------------------------------------------------------------------------

const MONTHS_SHORT = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

/** "12-22 April 2027" when both dates share a month, otherwise each date in full. */
export function dateRange(start: unknown, end: unknown): string | undefined {
  const a = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(start ?? ''));
  if (!a) return undefined;
  const b = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(end ?? ''));
  if (!b || (a[1] === b[1] && a[2] === b[2] && a[3] === b[3])) return longDate(start);
  if (a[1] === b[1] && a[2] === b[2]) {
    return `${Number(a[3])}–${Number(b[3])} ${MONTHS_SHORT[Number(a[2]) - 1]} ${a[1]}`;
  }
  return `${longDate(start)} – ${longDate(end)}`;
}

/** "kingsideAttack" becomes "kingside attack". */
const humanTheme = (t: string): string => t.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();

function mapUpcomingTournament(claims: ClaimForRender[], headline?: string): RenderDataResult {
  const byKey = new Map(claims.map((c) => [c.claimKey, c.value]));
  const name = asText(byKey.get('event.name'));
  const dates = asRecord(byKey.get('event.dates'));
  const range = dateRange(dates?.start, dates?.end);
  if (!name || !range) {
    return { mapped: false, reason: 'the research has no event name and dates' };
  }
  const venue = asText(byKey.get('event.venue'));
  const format = asRecord(byKey.get('format'));
  const formatText = [asText(format?.format), asText(format?.timeControl)]
    .filter(Boolean)
    .join(' · ');
  return {
    mapped: true,
    data: {
      texts: {
        event_name: name,
        dates: range,
        ...(venue ? { venue } : {}),
        ...(formatText ? { format: formatText } : {}),
        ...(headline ? { headline: headline.slice(0, 1000) } : {}),
      },
    },
    photoSlots: [],
  };
}

function mapPuzzle(claims: ClaimForRender[], headline?: string): RenderDataResult {
  const byKey = new Map(claims.map((c) => [c.claimKey, c.value]));
  const position = asRecord(byKey.get('puzzle.position'));
  const fen = asText(position?.fen);
  const side = position?.sideToMove === 'black' ? 'Black' : 'White';
  if (!position || !fen) return { mapped: false, reason: 'the research has no puzzle position' };
  const mateIn = Number(byKey.get('puzzle.mate_in'));
  const isMate = Number.isInteger(mateIn) && mateIn > 0;
  const themes = byKey.get('puzzle.themes');
  const theme = Array.isArray(themes) && !isMate ? asText(themes[0]) : undefined;
  const id = asText(position.puzzleId);
  // Never the solution: only who is to move, and how many moves the mate takes.
  return {
    mapped: true,
    data: {
      texts: {
        puzzle_title: isMate ? `Mate in ${mateIn}` : `${side} to move`,
        prompt: isMate
          ? `${side} to play and mate in ${mateIn}`
          : `${side} to play. Find the best move.`,
        ...(theme ? { hint: `Theme: ${humanTheme(theme)}` } : {}),
        source_line: `Puzzle${id ? ` ${id}` : ''} · lichess.org · CC0`,
        ...(headline ? { headline: headline.slice(0, 1000) } : {}),
      },
      boards: { position: fen },
      blackToBottom: position.sideToMove === 'black',
    },
    photoSlots: [],
  };
}

function mapXlchessUpdate(claims: ClaimForRender[], headline?: string): RenderDataResult {
  const byKey = new Map(claims.map((c) => [c.claimKey, c.value]));
  const title = asText(byKey.get('entry.title'));
  if (!title) return { mapped: false, reason: 'the research has no update title' };
  const summary = asText(byKey.get('entry.summary'));
  const version = asText(byKey.get('entry.version'));
  const url = asText(byKey.get('entry.url'));
  return {
    mapped: true,
    data: {
      texts: {
        headline: (headline ?? title).slice(0, 1000),
        // A summary that will not fit the graphic is left off rather than cut mid-sentence.
        ...(summary && summary.length <= 240 ? { body: summary } : {}),
        ...(version ? { version_tag: version } : {}),
        ...(url ? { cta: url.replace(/^https?:\/\//, '').replace(/\/$/, '') } : {}),
      },
    },
    photoSlots: [],
  };
}

type Mapper = (
  claims: ClaimForRender[],
  photos: ChosenPhoto[],
  headline?: string,
) => RenderDataResult;

/** Template id -> how its words, boards and photographs are taken from verified claims. */
const MAPPERS: Record<string, Mapper> = {
  'player-vs-player': mapGameResult,
  'upcoming-tournament': (claims, _photos, headline) => mapUpcomingTournament(claims, headline),
  'chess-puzzle': (claims, _photos, headline) => mapPuzzle(claims, headline),
  'xlchess-update': (claims, _photos, headline) => mapXlchessUpdate(claims, headline),
};

export function buildRenderData(
  template: TemplateManifest,
  claims: ClaimForRender[],
  photos: ChosenPhoto[],
  headline?: string,
): RenderDataResult {
  const mapper = MAPPERS[template.id];
  if (!mapper) return { mapped: false, reason: `no data mapping for template ${template.id}` };
  return mapper(claims, photos, headline);
}
