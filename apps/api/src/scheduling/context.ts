import type { Prisma, PrismaClient } from '@prisma/client';
import type { PostTypeConfig, PostTypeSubject } from '@smb/shared';
import type { OpportunityContext } from './types.js';

export type ContextResult =
  { kind: 'ready'; context: OpportunityContext } | { kind: 'hold'; code: string; reason: string };

export interface ContextResolver {
  /**
   * True when resolving costs a provider request (module 1.22). The scheduler then resolves only when a slot is
   * actually due, instead of on every tick, and treats a `hold` as "nothing to post this time".
   */
  readonly deferred?: boolean;
  resolve(input: {
    postTypeId: string;
    config: PostTypeConfig;
    trigger: 'schedule' | 'manual';
    now: Date;
    db: PrismaClient | Prisma.TransactionClient;
  }): Promise<ContextResult>;
}

export const defaultResolver: ContextResolver = {
  async resolve(input) {
    const slug = input.postTypeId.replace(/\./g, '-');
    return {
      kind: 'ready',
      context: {
        phase: null,
        subject: { eventRefs: {} },
        eventKey: `pt${slug}`,
      },
    };
  },
};

const unresolvedResolver = (kind: string): ContextResolver => ({
  async resolve() {
    return {
      kind: 'hold',
      code: 'no_resolver',
      reason: `no resolver is registered for subject kind "${kind}"`,
    };
  },
});

export class ContextResolvers {
  private readonly map = new Map<string, ContextResolver>();
  private readonly kinds = new Map<string, ContextResolver>();

  /** A resolver for one post type id. It wins over a resolver for the post type's subject kind. */
  register(postTypeId: string, r: ContextResolver): void {
    this.map.set(postTypeId, r);
  }

  /** A resolver for every post type whose config says `subject: { kind }`. */
  registerKind(kind: PostTypeSubject['kind'], r: ContextResolver): void {
    this.kinds.set(kind, r);
  }

  for(postTypeId: string, config?: PostTypeConfig): ContextResolver {
    const byId = this.map.get(postTypeId);
    if (byId) return byId;
    const kind = config?.subject?.kind;
    if (!kind) return defaultResolver;
    // A post type that names a subject kind must never fall back to the empty default subject.
    return this.kinds.get(kind) ?? unresolvedResolver(kind);
  }
}
