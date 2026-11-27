import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OllamaProvider, WORKER_PROTOCOL_VERSION, promptVersions } from '@smb/shared';
import { WorkerApiClient } from '../../apps/worker/src/api-client.js';
import { readCheckpoint, writeCheckpoint } from '../../apps/worker/src/checkpoint.js';
import type { GpuMonitor } from '../../apps/worker/src/gpu.js';
import {
  createWorkerRuntimeState,
  recoverCheckpoint,
  startJobLoop,
  type JobLoopDeps,
} from '../../apps/worker/src/jobs.js';
import { pairWithServer } from '../../apps/worker/src/pairing.js';
import type { ImageRuntime } from '../../apps/worker/src/runtimes/comfy.js';
import type { LlmRuntime } from '../../apps/worker/src/runtimes/ollama.js';
import type { Workflow } from '../../apps/worker/src/runtimes/workflow.js';
import { GpuStageRunner } from '../../apps/worker/src/stages.js';
import { FakeOllamaServer } from '../support/fake-ollama.js';
import { E2E_SECRETS, createE2eHarness, type E2eHarness } from './support.js';

let h: E2eHarness;
const fakeOllama = new FakeOllamaServer();
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const nullGpu: GpuMonitor = {
  async sample() {
    return null;
  },
};

function makeFakeWorkflow(): Workflow {
  return { templateVersion: '1.0.0', render: () => ({}) } as unknown as Workflow;
}

function makeFakeImageRuntime(): ImageRuntime {
  return {
    baseUrl: 'http://127.0.0.1:8188',
    async isUp() {
      return true;
    },
    async ensureRunning() {},
    async freeMemory() {},
    async runWorkflow() {
      return [];
    },
    async stop() {},
  } as unknown as ImageRuntime;
}

function makeLlmRuntime(ollamaUrl: string, timeoutMs = 500): LlmRuntime {
  const model = 'qwen3.5:9b';
  return {
    model,
    async ensureRunning() {},
    async loadedModels() {
      return [];
    },
    async unload() {
      await fetch(`${ollamaUrl}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, keep_alive: 0 }),
      });
    },
    async stop() {},
    provider() {
      return new OllamaProvider({ baseUrl: ollamaUrl, model, timeoutMs });
    },
  };
}

beforeAll(async () => {
  h = await createE2eHarness({ providerMode: 'worker' });
  await fakeOllama.start();
}, 180_000);

afterAll(async () => {
  await fakeOllama.stop();
  await h.stop();
  for (const d of tempDirs) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe('[AC-13][AC-14] E2E Real Worker Protocol + Fake Ollama', () => {
  it('pairs, fetches config, claims GPU job, runs Ollama generation, completes, and advances to awaiting_review', async () => {
    fakeOllama.reset();
    const capturedWorkerPayloads: string[] = [];
    const loggedFetch: typeof fetch = async (input, init) => {
      if (init?.body) capturedWorkerPayloads.push(String(init.body));
      const res = await globalThis.fetch(input, init);
      const clone = res.clone();
      capturedWorkerPayloads.push(await clone.text());
      return res;
    };

    const admToken = await h.mintJwt('admin', 'wrk-adm-1');
    const codeRes = await request(h.app)
      .post('/v1/admin/workers/pairing-codes')
      .set('Authorization', `Bearer ${admToken}`)
      .send({ label: 'e2e-home-gpu' })
      .expect(201);
    const code = codeRes.body.code as string;

    const paired = await pairWithServer({
      apiUrl: h.serverUrl,
      pairingCode: code,
      version: '0.2.0',
      gpu: nullGpu,
      fetchImpl: loggedFetch,
    });
    expect(paired.ok).toBe(true);
    expect(paired.deviceToken).toBeTruthy();

    // Clear auto-queued selftest job so the GPU job for our match is claimed directly
    await h.prisma.jobs.updateMany({
      where: { kind: 'worker_selftest', status: 'queued' },
      data: { status: 'cancelled' },
    });

    const client = new WorkerApiClient({
      baseUrl: h.serverUrl,
      deviceToken: paired.deviceToken!,
      fetchImpl: loggedFetch,
    });
    const cfg = await client.config();
    expect(cfg.protocolVersion).toBe(WORKER_PROTOCOL_VERSION);
    expect(cfg.promptVersions).toEqual(promptVersions());

    const cycleId = await h.registerAndStartMatch('wcc-worker-e2e-2026');
    await h.confirmGame(cycleId, 1, '1-0');

    // Run server lane steps until candidates_generate is queued in the GPU lane
    await h.driveUntil(
      async () => {
        const queuedGpu = await h.prisma.jobs.count({
          where: { kind: 'candidates_generate', status: 'queued' },
        });
        return queuedGpu > 0;
      },
      { withPublish: false },
    );

    const checkpointsDir = makeTempDir('smb-worker-cp-');
    const runner = new GpuStageRunner({
      llm: makeLlmRuntime(fakeOllama.baseUrl),
      image: makeFakeImageRuntime(),
      gpu: nullGpu,
      requireGpu: false,
    });
    const state = createWorkerRuntimeState();
    state.pollSeconds = 0.01;

    const loopDeps: JobLoopDeps = {
      client,
      workerVersion: '0.2.0',
      checkpointsDir,
      state,
      runner,
      gpu: nullGpu,
      template: makeFakeWorkflow(),
      comfyModelsDir: makeTempDir('smb-comfy-'),
      sleep: async () => {},
    };

    const handle = startJobLoop(loopDeps);
    await h.driveUntil(
      async () => {
        const o = await h.prisma.post_opportunities.findFirst({
          where: { post_type_id: '1.1', status: 'awaiting_review' },
        });
        return o !== null;
      },
      { maxSteps: 60, stepSeconds: 5, withPublish: false },
    );
    await handle.stop();

    expect(fakeOllama.calls.some((c) => c.path === '/api/chat')).toBe(true);
    expect(readCheckpoint(checkpointsDir)).toBeNull();

    const opp = await h.prisma.post_opportunities.findFirstOrThrow({
      where: { status: 'awaiting_review' },
    });
    const cands = await h.prisma.post_candidates.findMany({ where: { opportunity_id: opp.id } });
    expect(cands).toHaveLength(3);

    // Ensure zero social or admin secrets appeared in worker HTTP payloads
    const allWorkerTraffic = capturedWorkerPayloads.join('\n');
    for (const secret of [
      E2E_SECRETS.jwtSecret,
      E2E_SECRETS.xApiKey,
      E2E_SECRETS.xApiSecret,
      E2E_SECRETS.xAccessToken,
      E2E_SECRETS.xAccessTokenSecret,
    ]) {
      expect(allWorkerTraffic).not.toContain(secret);
    }
  });

  it('recovers interrupted checkpoint on worker restart, opens and clears worker_offline alert, and rejects outdated prompts', async () => {
    fakeOllama.reset();
    const admToken = await h.mintJwt('admin', 'wrk-adm-2');
    const code = (
      await request(h.app)
        .post('/v1/admin/workers/pairing-codes')
        .set('Authorization', `Bearer ${admToken}`)
        .send({ label: 'e2e-recover-worker' })
        .expect(201)
    ).body.code as string;

    const paired = await pairWithServer({
      apiUrl: h.serverUrl,
      pairingCode: code,
      version: '0.2.0',
      gpu: nullGpu,
    });
    expect(paired.ok).toBe(true);
    const client = new WorkerApiClient({
      baseUrl: h.serverUrl,
      deviceToken: paired.deviceToken!,
    });
    await h.prisma.jobs.updateMany({
      where: { kind: 'worker_selftest', leased_by: null, status: 'queued' },
      data: { status: 'cancelled' },
    });

    // Queue another GPU job via manual opportunity
    const oppRes = await request(h.app)
      .post('/v1/opportunities/manual')
      .set('Authorization', `Bearer ${admToken}`)
      .send({
        postTypeId: '1.1',
        reason: 'Manual post for worker recovery checks',
        phase: 'tournament',
        eventRefs: { D1: 'wcc-worker-e2e-2026', D3: 'XtrsoyoQ' },
      })
      .expect(201);
    const oppId = oppRes.body.opportunityId as string;

    await h.driveUntil(
      async () =>
        (await h.prisma.jobs.count({
          where: { opportunity_id: oppId, kind: 'candidates_generate', status: 'queued' },
        })) > 0,
      { withPublish: false },
    );

    // 1. Simulate worker offline alert while GPU job waits
    await h.prisma.workers.updateMany({
      where: { revoked_at: null },
      data: { last_seen_at: new Date(h.clock.now().getTime() - 25 * 60_000) },
    });
    await h.prisma.jobs.updateMany({
      where: { opportunity_id: oppId, kind: 'candidates_generate' },
      data: { run_after: new Date(h.clock.now().getTime() - 20 * 60_000) },
    });
    const healthOffline = await request(h.app)
      .get('/v1/admin/metrics/health')
      .set('Authorization', `Bearer ${admToken}`)
      .expect(200);
    expect(
      (healthOffline.body.alerts as { key: string }[]).some((a) => a.key === 'worker_offline'),
    ).toBe(true);

    // Worker sends status heartbeat -> worker_offline clears
    await client.status({
      workerVersion: '0.2.0',
      protocolVersion: WORKER_PROTOCOL_VERSION,
      promptVersions: promptVersions(),
      paused: false,
    });
    const healthOnline = await request(h.app)
      .get('/v1/admin/metrics/health')
      .set('Authorization', `Bearer ${admToken}`)
      .expect(200);
    expect(
      (healthOnline.body.alerts as { key: string }[]).some((a) => a.key === 'worker_offline'),
    ).toBe(false);

    // 2. Outdated prompt version on claim sets worker.updateRequired = true (409 worker_outdated)
    await expect(
      client.claim({
        protocolVersion: WORKER_PROTOCOL_VERSION,
        workerVersion: '0.2.0',
        promptVersions: { ...promptVersions(), candidate: '0.0.0-outdated' },
      }),
    ).rejects.toMatchObject({ status: 409, code: 'worker_outdated' });

    // 3. Interrupted job leaves local checkpoint -> restart calls recoverCheckpoint() -> reports worker_restarted
    const claimed = await client.claim({
      protocolVersion: WORKER_PROTOCOL_VERSION,
      workerVersion: '0.2.0',
      promptVersions: promptVersions(),
    });
    expect(claimed?.kind).toBe('candidates_generate');
    const cpDir = makeTempDir('smb-cp-restart-');
    writeCheckpoint(cpDir, {
      jobId: claimed!.jobId,
      leaseId: claimed!.leaseId,
      kind: claimed!.kind,
      startedAt: new Date().toISOString(),
    });
    await recoverCheckpoint(client, cpDir);
    expect(readCheckpoint(cpDir)).toBeNull();

    const jobAfterRestart = await h.prisma.jobs.findUniqueOrThrow({ where: { id: claimed!.jobId } });
    expect(jobAfterRestart.status).toBe('queued');
    expect(jobAfterRestart.error_code).toBe('worker_restarted');

    // 4. Test fake Ollama failure modes (model_missing, oom, hang timeout, bad_json, crash_mid_stream)
    const faultModes: Array<Parameters<typeof fakeOllama['mode']['toString']> extends never ? never : 'model_missing' | 'oom' | 'hang' | 'bad_json' | 'crash_mid_stream'> = [
      'model_missing',
      'oom',
      'hang',
      'bad_json',
      'crash_mid_stream',
    ];
    for (const m of faultModes) {
      fakeOllama.mode = m;
      const p = new OllamaProvider({
        baseUrl: fakeOllama.baseUrl,
        model: 'qwen3.5:9b',
        timeoutMs: 100,
      });
      await expect(
        p.complete({
          name: 'fault-check',
          messages: [{ role: 'user', content: 'generate candidate slot "A"' }],
          schema: (await import('@smb/shared')).CandidateDraft,
        }),
      ).rejects.toThrow();
    }

    // 5. Revoke worker token -> subsequent claim returns 401 and job loop exits cleanly
    await request(h.app)
      .post(`/v1/admin/workers/${paired.workerId}/revoke`)
      .set('Authorization', `Bearer ${admToken}`)
      .send({ reason: 'E2E revocation test' })
      .expect(200);

    const revokedState = createWorkerRuntimeState();
    revokedState.pollSeconds = 0.01;
    const revokedLoop = startJobLoop({
      client,
      workerVersion: '0.2.0',
      checkpointsDir: makeTempDir('smb-revoked-cp-'),
      state: revokedState,
      runner: new GpuStageRunner({
        llm: makeLlmRuntime(fakeOllama.baseUrl),
        image: makeFakeImageRuntime(),
        gpu: nullGpu,
        requireGpu: false,
      }),
      gpu: nullGpu,
      template: makeFakeWorkflow(),
      comfyModelsDir: makeTempDir('smb-revoked-comfy-'),
      sleep: async () => {},
    });
    await revokedLoop.done;
  });

  it('rejects wrong, reused, expired, and rate-limited pairing attempts', async () => {
    const admToken = await h.mintJwt('admin', 'wrk-adm-3');

    // Wrong code
    const bad = await pairWithServer({
      apiUrl: h.serverUrl,
      pairingCode: 'INVALID-CODE-9999',
      version: '0.2.0',
      gpu: nullGpu,
    });
    expect(bad.ok).toBe(false);

    // Valid code paired once -> reuse fails
    const c1 = (
      await request(h.app)
        .post('/v1/admin/workers/pairing-codes')
        .set('Authorization', `Bearer ${admToken}`)
        .send({ label: 'reuse-test' })
        .expect(201)
    ).body.code as string;

    const first = await pairWithServer({
      apiUrl: h.serverUrl,
      pairingCode: c1,
      version: '0.2.0',
      gpu: nullGpu,
    });
    expect(first.ok).toBe(true);

    const reuse = await pairWithServer({
      apiUrl: h.serverUrl,
      pairingCode: c1,
      version: '0.2.0',
      gpu: nullGpu,
    });
    expect(reuse.ok).toBe(false);

    // Expired code
    const c2 = (
      await request(h.app)
        .post('/v1/admin/workers/pairing-codes')
        .set('Authorization', `Bearer ${admToken}`)
        .send({ label: 'expired-test' })
        .expect(201)
    ).body.code as string;
    await h.prisma.worker_pairing_codes.updateMany({
      where: { used_at: null },
      data: { expires_at: new Date(h.clock.now().getTime() - 60_000) },
    });
    const expired = await pairWithServer({
      apiUrl: h.serverUrl,
      pairingCode: c2,
      version: '0.2.0',
      gpu: nullGpu,
    });
    expect(expired.ok).toBe(false);

    // Rate limit excessive pairing attempts from localhost
    let sawRateLimit = false;
    for (let i = 0; i < 20; i++) {
      const r = await request(h.app).post('/worker/v1/pair').send({
        pairingCode: `WRONG-${i}`,
        workerVersion: '0.2.0',
        hostname: 'flood',
        os: 'Linux',
        gpu: null,
      });
      if (r.status === 429) {
        sawRateLimit = true;
        break;
      }
    }
    expect(sawRateLimit).toBe(true);
  });
});
