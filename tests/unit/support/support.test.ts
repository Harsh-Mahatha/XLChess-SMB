import http from 'node:http';
import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { CandidateDraft, ResearchSubject } from '@smb/shared';
import { InMemoryObjectStore } from '../../../apps/api/src/storage/index.js';
import { createClock } from '../../support/clock.js';
import {
  FaultyTransport,
  SimulatedCrash,
  crashAfter,
  failNTimes,
  failOnce,
  flakyStore,
} from '../../support/faults.js';
import { createIdGenerator } from '../../support/ids.js';
import {
  buildApproval,
  buildCandidate,
  buildClaims,
  buildOpportunity,
  buildResearchPackage,
} from '../../support/builders.js';

describe('test support helpers', () => {
  it('virtual clock starts at fixed instant, advances by units, and jumps on set()', () => {
    const clock = createClock('2026-11-20T09:00:00.000Z');
    expect(clock.now().toISOString()).toBe('2026-11-20T09:00:00.000Z');

    clock.advance(500);
    expect(clock.now().toISOString()).toBe('2026-11-20T09:00:00.500Z');

    clock.advance({ minutes: 5, seconds: 10 });
    expect(clock.now().toISOString()).toBe('2026-11-20T09:05:10.500Z');

    clock.set('2026-11-25T12:00:00.000Z');
    expect(clock.now().toISOString()).toBe('2026-11-25T12:00:00.000Z');
  });

  it('no-network guard blocks external hosts across fetch, http.request, and net.connect while allowing localhost', async () => {
    expect(() => globalThis.fetch('https://example.com/api')).toThrow(
      /Network call blocked in tests: https:\/\/example\.com\/api/,
    );
    expect(() => http.request('http://api.lichess.org/broadcast')).toThrow(
      /Network call blocked in tests:/,
    );
    expect(() => net.connect({ host: '93.184.216.34', port: 443 })).toThrow(
      /Network call blocked in tests: 93\.184\.216\.34:443/,
    );

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = server.address() as { port: number };
      const res = await fetch(`http://127.0.0.1:${addr.port}/ping`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('FaultyTransport plays scripted responses in order and records requests', async () => {
    const transport = new FaultyTransport({ sleep: async () => {} });
    transport
      .status(429, 2)
      .status(500)
      .timeout()
      .reset()
      .badJson()
      .truncatedBody('{"x":', false)
      .slow(10, { kind: 'ok', status: 200, body: { done: true } });

    const r1 = await transport.fetch('http://127.0.0.1/1');
    expect(r1.status).toBe(429);
    expect(r1.headers.get('retry-after')).toBe('2');

    const r2 = await transport.fetch('http://127.0.0.1/2');
    expect(r2.status).toBe(500);

    await expect(transport.fetch('http://127.0.0.1/3')).rejects.toThrow(/timeout/i);
    await expect(transport.fetch('http://127.0.0.1/4')).rejects.toThrow(/ECONNRESET/);

    const r5 = await transport.fetch('http://127.0.0.1/5');
    await expect(r5.json()).rejects.toThrow();

    const r6 = await transport.fetch('http://127.0.0.1/6');
    expect(await r6.text()).toBe('{"x":');

    const r7 = await transport.fetch('http://127.0.0.1/7', { method: 'POST', body: '{"a":1}' });
    expect(r7.status).toBe(200);
    expect(await r7.json()).toEqual({ done: true });

    expect(transport.requests).toHaveLength(7);
    expect(transport.requests[6]?.method).toBe('POST');
    expect(transport.requests[6]?.body).toBe('{"a":1}');
  });

  it('failOnce, failNTimes, flakyStore, and crashAfter inject deterministic failures', async () => {
    let calls = 0;
    const fn = failOnce(async () => {
      calls++;
      return 'ok';
    });
    await expect(fn()).rejects.toThrow(/single failure/);
    expect(await fn()).toBe('ok');
    expect(calls).toBe(1);

    const fn2 = failNTimes(async () => 'done', 2, new Error('boom'));
    await expect(fn2()).rejects.toThrow('boom');
    await expect(fn2()).rejects.toThrow('boom');
    expect(await fn2()).toBe('done');

    const base = new InMemoryObjectStore();
    const store = flakyStore(base, { failPuts: 1, failGets: 1 });
    await expect(store.put('b', 'k', new Uint8Array([1]), 'text/plain')).rejects.toThrow(/unavailable/);
    await store.put('b', 'k', new Uint8Array([1]), 'text/plain');
    await expect(store.get('b', 'k')).rejects.toThrow(/unavailable/);
    expect(await store.get('b', 'k')).toEqual(new Uint8Array([1]));

    const hook = crashAfter('step-2', { armed: true });
    hook.onStep('step-1');
    expect(() => hook.onStep('step-2')).toThrow(SimulatedCrash);
    // Disarmed after firing once
    hook.onStep('step-2');
  });

  it('seeded id generator produces deterministic UUIDv4-shaped IDs and hex strings', () => {
    const g1 = createIdGenerator(99);
    const g2 = createIdGenerator(99);
    const u1 = g1.nextUuid();
    const u2 = g2.nextUuid();
    expect(u1).toBe(u2);
    expect(u1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(g1.nextHex(32)).toBe(g2.nextHex(32));
  });

  it('builders produce valid domain objects against shared Zod schemas', () => {
    const opp = buildOpportunity();
    expect(() => ResearchSubject.parse(opp.triggerRef)).not.toThrow();

    const pkg = buildResearchPackage({ opportunityId: opp.id });
    expect(pkg.claims.length).toBeGreaterThanOrEqual(4);
    expect(buildClaims().every((c) => c.evidenceRecordIds.length > 0)).toBe(true);

    const candidate = buildCandidate();
    expect(() => CandidateDraft.parse(candidate)).not.toThrow();

    const approval = buildApproval({ opportunityId: opp.id });
    expect(approval.channels).toEqual(['x']);
  });
});
