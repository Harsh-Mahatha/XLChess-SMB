import { Router, type Request, type Response } from 'express';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { actorOf, authenticate, requireRole, type TokenVerifier } from '../../auth/index.js';

export interface OperatorEntryRouteDeps {
  verifier?: TokenVerifier;
  db: PrismaClient;
}

export const OperatorEntryBody = z
  .object({
    stream: z.string().regex(/^[a-z][a-z0-9_]{1,40}$/),
    title: z.string().trim().min(1).max(200),
    summary: z.string().trim().min(1).max(1500),
    version: z.string().trim().min(1).max(40).optional(),
    url: z.string().url().startsWith('https://'),
    releasedAt: z.string().datetime({ offset: true }),
  })
  .strict();

const ListQuery = z.object({
  stream: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const view = (r: {
  id: string;
  stream: string;
  title: string;
  summary: string;
  version: string | null;
  url: string;
  released_at: Date;
  attested_by: string;
  attested_at: Date;
}) => ({
  id: r.id,
  stream: r.stream,
  title: r.title,
  summary: r.summary,
  version: r.version,
  url: r.url,
  releasedAt: r.released_at.toISOString(),
  attestedBy: r.attested_by,
  attestedAt: r.attested_at.toISOString(),
});

/**
 * Official updates an administrator attests (module 1.22, source D7). Entries are append-only: a mistake is fixed
 * by adding a new entry, never by editing one, so what a post said is always traceable.
 */
export function operatorEntriesRouter(deps: OperatorEntryRouteDeps): Router {
  const router = Router();
  const auth = [authenticate(deps.verifier), requireRole('admin')];
  const { db } = deps;

  router.post('/v1/admin/operator-entries', ...auth, async (req: Request, res: Response) => {
    const body = OperatorEntryBody.parse(req.body);
    const actor = actorOf(res).userId;
    const row = await db.operator_entries.create({
      data: {
        stream: body.stream,
        title: body.title,
        summary: body.summary,
        version: body.version,
        url: body.url,
        released_at: new Date(body.releasedAt),
        attested_by: actor,
      },
    });
    await db.audit_log.create({
      data: {
        actor,
        action: 'operator_entry.add',
        target_type: 'operator_entry',
        target_id: row.id,
        details: { stream: body.stream, title: body.title },
      },
    });
    res.status(201).json(view(row));
  });

  router.get('/v1/admin/operator-entries', ...auth, async (req: Request, res: Response) => {
    const q = ListQuery.parse(req.query);
    const rows = await db.operator_entries.findMany({
      where: q.stream ? { stream: q.stream } : {},
      orderBy: { released_at: 'desc' },
      take: q.limit,
    });
    res.json({ entries: rows.map(view) });
  });

  return router;
}
