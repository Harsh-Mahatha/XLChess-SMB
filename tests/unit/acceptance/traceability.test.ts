import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '../../..');
const ACCEPTANCE_MD = join(ROOT, 'docs/acceptance.md');
const TESTS_DIR = join(ROOT, 'tests');

function collectTestFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...collectTestFiles(full));
    } else if (entry.endsWith('.test.ts') && !full.endsWith('traceability.test.ts')) {
      out.push(full);
    }
  }
  return out;
}

function acceptanceConditionIds(): string[] {
  const md = readFileSync(ACCEPTANCE_MD, 'utf8');
  const ids: string[] = [];
  for (const line of md.split(/\r?\n/)) {
    const m = /^\|\s*(AC-\d{2})\s*\|/.exec(line);
    if (m) ids.push(m[1]!);
  }
  return ids;
}

describe('Acceptance condition traceability (docs/acceptance.md)', () => {
  it('defines AC-01 through AC-15 and backs every condition with tagged tests including integration or e2e', () => {
    const expectedIds = Array.from({ length: 15 }, (_, i) => `AC-${String(i + 1).padStart(2, '0')}`);
    const ids = acceptanceConditionIds();
    expect(ids).toEqual(expectedIds);

    const files = collectTestFiles(TESTS_DIR);
    const coverage = new Map<string, { total: number; integrationOrE2e: number; files: string[] }>();
    for (const id of ids) coverage.set(id, { total: 0, integrationOrE2e: 0, files: [] });

    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      const rel = relative(ROOT, file).replace(/\\/g, '/');
      const isDeepLayer =
        rel.startsWith('tests/integration/') || rel.startsWith('tests/end-to-end/');

      for (const id of ids) {
        if (content.includes(`[${id}]`)) {
          const entry = coverage.get(id)!;
          entry.total += 1;
          if (isDeepLayer) entry.integrationOrE2e += 1;
          entry.files.push(rel);
        }
      }
    }

    for (const id of ids) {
      const entry = coverage.get(id)!;
      expect(entry.total, `${id} must have at least one tagged test`).toBeGreaterThanOrEqual(1);
      expect(
        entry.integrationOrE2e,
        `${id} must have at least one tagged integration or e2e test (found: ${entry.files.join(', ')})`,
      ).toBeGreaterThanOrEqual(1);
    }
  });
});
