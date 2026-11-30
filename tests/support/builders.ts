import type {
  BriefFact,
  CandidateDraft,
  ClaimDraft,
  ClaimVerification,
  PackageStatus,
  PackageSummary,
  ResearchSubject,
} from '@smb/shared';
import { createIdGenerator } from './ids.js';

const ids = createIdGenerator(42);

export interface BuiltOpportunity {
  id: string;
  postTypeId: string;
  postConfigId: string;
  dedupeKey: string;
  triggerKind: 'schedule' | 'event' | 'manual';
  triggerRef: ResearchSubject;
  phase: string | null;
  status: string;
  priority: number;
  scheduledFor: Date | null;
  notAfter: Date | null;
}

export function buildOpportunity(overrides: Partial<BuiltOpportunity> = {}): BuiltOpportunity {
  const id = overrides.id ?? ids.nextUuid();
  return {
    id,
    postTypeId: '1.1',
    postConfigId: ids.nextUuid(),
    dedupeKey: `1.1:wcc-2026:${id.slice(0, 8)}`,
    triggerKind: 'event',
    triggerRef: {
      eventRefs: { D1: 'wcc-2026', D3: 'XtrsoyoQ' },
      gameRef: { sourceId: 'D3', externalId: 'game-7' },
    },
    phase: 'tournament',
    status: 'pending',
    priority: 5,
    scheduledFor: new Date('2026-11-20T14:00:00.000Z'),
    notAfter: new Date('2026-11-21T14:00:00.000Z'),
    ...overrides,
  };
}

export function buildClaims(
  overrides: Partial<Record<string, Partial<ClaimDraft> & Partial<BriefFact>>> = {},
): ClaimDraft[] {
  const recordId = ids.nextUuid();
  const payloadHash = ids.nextHex(32);

  const defaults: ClaimDraft[] = [
    {
      claimKey: 'game.result',
      description: 'Result of game 7',
      value: { result: '1-0', white: 'Gukesh D', black: 'Sindarov J', game: 7 },
      computed: false,
      verification: 'verified' as ClaimVerification,
      confidence: 0.99,
      eventTime: '2026-11-20T14:00:00.000Z',
      evidenceRecordIds: [recordId],
      evidencePayloadHashes: [payloadHash],
    },
    {
      claimKey: 'match.score',
      description: 'Match score after game 7',
      value: { playerA: 'Gukesh D', playerB: 'Sindarov J', scoreA: 4, scoreB: 3 },
      computed: true,
      computation: 'sum(game_points)',
      verification: 'verified' as ClaimVerification,
      confidence: 0.99,
      eventTime: '2026-11-20T14:00:00.000Z',
      evidenceRecordIds: [recordId],
      evidencePayloadHashes: [payloadHash],
    },
    {
      claimKey: 'match.situation',
      description: 'Championship match situation',
      value: { leader: 'Gukesh D', lead: 1, gamesPlayed: 7, totalGames: 14 },
      computed: true,
      computation: 'lead_and_remaining',
      verification: 'verified' as ClaimVerification,
      confidence: 0.99,
      eventTime: '2026-11-20T14:00:00.000Z',
      evidenceRecordIds: [recordId],
      evidencePayloadHashes: [payloadHash],
    },
    {
      claimKey: 'game.key_moments',
      description: 'Key moments in game 7',
      value: ['White converted a rook endgame on move 54.'],
      computed: true,
      computation: 'eval_swing',
      verification: 'single_source' as ClaimVerification,
      confidence: 0.8,
      eventTime: '2026-11-20T14:00:00.000Z',
      evidenceRecordIds: [recordId],
      evidencePayloadHashes: [payloadHash],
    },
    {
      claimKey: 'next_game',
      description: 'Next scheduled game',
      value: { game: 8, scheduledAt: '2026-11-21T10:00:00.000Z' },
      computed: false,
      verification: 'single_source' as ClaimVerification,
      confidence: 0.8,
      eventTime: '2026-11-20T14:00:00.000Z',
      evidenceRecordIds: [recordId],
      evidencePayloadHashes: [payloadHash],
    },
  ];

  return defaults.map((c) => {
    const patch = overrides[c.claimKey];
    return patch ? { ...c, ...patch } : c;
  });
}

export interface BuiltResearchPackage {
  id: string;
  opportunityId: string;
  version: number;
  status: PackageStatus;
  contentHash: string;
  claims: ClaimDraft[];
  summary: PackageSummary;
}

export function buildResearchPackage(
  overrides: Partial<BuiltResearchPackage> = {},
): BuiltResearchPackage {
  const claims = overrides.claims ?? buildClaims();
  return {
    id: overrides.id ?? ids.nextUuid(),
    opportunityId: overrides.opportunityId ?? ids.nextUuid(),
    version: overrides.version ?? 1,
    status: overrides.status ?? 'complete',
    contentHash: overrides.contentHash ?? ids.nextHex(32),
    claims,
    summary: overrides.summary ?? {
      requiredFacts: claims.map((c) => c.claimKey),
      phase: 'tournament',
      missing: [],
      blocked: [],
      conflicts: [],
      sourceErrors: [],
      skippedSources: [],
      issues: [],
      retrievedAt: {
        from: '2026-11-20T14:00:00.000Z',
        to: '2026-11-20T14:00:05.000Z',
      },
    },
  };
}

export function buildCandidate(overrides: Partial<CandidateDraft> = {}): CandidateDraft {
  return {
    headline: 'Gukesh D takes Game 7 to lead 4-3',
    caption:
      'Gukesh D defeated Sindarov J in Game 7 (1-0) to take a 4-3 lead in the 14-game World Championship match. Game 8 follows tomorrow.',
    channelTexts: {
      x: 'Gukesh D wins Game 7 (1-0) vs Sindarov J and leads the World Championship 4-3 after 7 games. #Chess',
    },
    claimKeys: ['game.result', 'match.score', 'match.situation', 'next_game'],
    hashtags: ['#Chess', '#WorldChampionship'],
    visualTemplate: 'player-vs-player',
    ...overrides,
  };
}

export interface BuiltApproval {
  id: string;
  opportunityId: string;
  candidateId: string;
  revisionId: string;
  action: 'approve';
  contentHash: string;
  reviewerId: string;
  actorRole: 'reviewer' | 'admin';
  channels: ('x' | 'facebook' | 'instagram' | 'discord')[];
  scheduledFor: Date | null;
  activeSeconds: number;
}

export function buildApproval(overrides: Partial<BuiltApproval> = {}): BuiltApproval {
  return {
    id: overrides.id ?? ids.nextUuid(),
    opportunityId: overrides.opportunityId ?? ids.nextUuid(),
    candidateId: overrides.candidateId ?? ids.nextUuid(),
    revisionId: overrides.revisionId ?? ids.nextUuid(),
    action: 'approve',
    contentHash: overrides.contentHash ?? ids.nextHex(32),
    reviewerId: overrides.reviewerId ?? 'xlchess-reviewer-1',
    actorRole: overrides.actorRole ?? 'reviewer',
    channels: overrides.channels ?? ['x'],
    scheduledFor: overrides.scheduledFor ?? null,
    activeSeconds: overrides.activeSeconds ?? 42,
  };
}
