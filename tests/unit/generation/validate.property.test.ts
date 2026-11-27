import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { validateCandidate, type CandidateDraft, type GenerationInput } from '@smb/shared';

function sampleInput(): GenerationInput {
  return {
    schemaVersion: 1,
    postType: '1.1',
    opportunityId: '00000000-0000-4000-8000-000000000001',
    packageId: '00000000-0000-4000-8000-000000000002',
    phase: 'tournament',
    angle: {
      id: 'result_story',
      label: 'Match result',
      requiredFacts: ['game.result'],
      optionalFacts: ['match.situation'],
      suggestedTemplates: ['game-result'],
    },
    facts: [
      {
        key: 'game.result',
        description: 'Game result',
        value: { result: '1-0', white: 'Gukesh D', black: 'Sindarov J' },
        verification: 'verified',
        confidence: 0.99,
      },
    ],
    contentRules: { tone: 'neutral', structure: 'short', restrictions: [] },
    channels: [{ id: 'x', name: 'X', maxTextLength: 280, maxImages: 4, mediaRequired: false, altTextRequired: true }],
    imageRules: { need: 'preferred', maxPhotos: 2 },
  };
}

describe('[AC-05] validateCandidate property tests', () => {
  it('always rejects drafts referencing any unknown claim id', () => {
    const input = sampleInput();
    const knownKeys = new Set(input.facts.map((f) => f.key));

    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9._-]{2,24}$/).filter((k) => !knownKeys.has(k)),
        (unknownKey) => {
          const draft: CandidateDraft = {
            headline: 'Gukesh wins 1-0',
            caption: 'Gukesh D defeated Sindarov J with White pieces (1-0).',
            channelTexts: { x: 'Gukesh D beat Sindarov J 1-0.' },
            claimKeys: ['game.result', unknownKey],
            hashtags: [],
          };

          const result = validateCandidate(draft, input);
          expect(result.passed).toBe(false);
          expect(result.issues.some((i) => i.code === 'unknown_claim')).toBe(true);
        },
      ),
      { numRuns: 200 },
    );
  });
});
