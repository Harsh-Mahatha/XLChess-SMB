import type { ObjectStore } from '../../apps/api/src/storage/index.js';

export interface RecordedTransportRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

export type FaultyStep =
  | { kind: 'ok'; status?: number; body: unknown; headers?: Record<string, string> }
  | { kind: 'status'; status: number; body?: unknown; headers?: Record<string, string> }
  | { kind: 'timeout'; message?: string }
  | { kind: 'reset'; message?: string }
  | { kind: 'badJson'; raw?: string }
  | { kind: 'truncatedBody'; partial?: string; failOnRead?: boolean }
  | { kind: 'slow'; ms: number; then: FaultyStep };

function headersToRecord(h: HeadersInit | undefined): Record<string, string> {
  if (!h) return {};
  const out: Record<string, string> = {};
  new Headers(h).forEach((v, k) => {
    out[k.toLowerCase()] = v;
  });
  return out;
}

function makeResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  const isString = typeof body === 'string';
  const payload = body === undefined ? '' : isString ? body : JSON.stringify(body);
  const finalHeaders = new Headers(headers);
  if (!finalHeaders.has('content-type')) {
    finalHeaders.set('content-type', isString ? 'text/plain; charset=utf-8' : 'application/json');
  }
  return new Response(payload, { status, headers: finalHeaders });
}

/**
 * Scriptable HTTP-level fake transport implementing `typeof fetch`.
 * Plays queued responses in order and records every request.
 */
export class FaultyTransport {
  private readonly queue: FaultyStep[] = [];
  public readonly requests: RecordedTransportRequest[] = [];
  private readonly sleepImpl: (ms: number) => Promise<void>;

  constructor(opts: { sleep?: (ms: number) => Promise<void> } = {}) {
    this.sleepImpl = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  }

  ok(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): this {
    this.queue.push({ kind: 'ok', status: init.status ?? 200, body, headers: init.headers });
    return this;
  }

  status(
    statusCode: number,
    retryAfterOrOpts?:
      | string
      | number
      | { body?: unknown; headers?: Record<string, string>; retryAfter?: string | number },
  ): this {
    let body: unknown = { error: `HTTP ${statusCode}` };
    const headers: Record<string, string> = {};
    if (typeof retryAfterOrOpts === 'string' || typeof retryAfterOrOpts === 'number') {
      headers['retry-after'] = String(retryAfterOrOpts);
    } else if (retryAfterOrOpts) {
      if (retryAfterOrOpts.body !== undefined) body = retryAfterOrOpts.body;
      if (retryAfterOrOpts.headers) Object.assign(headers, retryAfterOrOpts.headers);
      if (retryAfterOrOpts.retryAfter !== undefined) {
        headers['retry-after'] = String(retryAfterOrOpts.retryAfter);
      }
    }
    this.queue.push({ kind: 'status', status: statusCode, body, headers });
    return this;
  }

  timeout(message = 'The operation was aborted due to timeout'): this {
    this.queue.push({ kind: 'timeout', message });
    return this;
  }

  reset(message = 'ECONNRESET: socket hang up'): this {
    this.queue.push({ kind: 'reset', message });
    return this;
  }

  badJson(raw = '{invalid-json'): this {
    this.queue.push({ kind: 'badJson', raw });
    return this;
  }

  truncatedBody(partial = '{"truncated":', failOnRead = false): this {
    this.queue.push({ kind: 'truncatedBody', partial, failOnRead });
    return this;
  }

  slow(ms: number, then: FaultyStep = { kind: 'ok', status: 200, body: {} }): this {
    this.queue.push({ kind: 'slow', ms, then });
    return this;
  }

  enqueue(...steps: FaultyStep[]): this {
    this.queue.push(...steps);
    return this;
  }

  remaining(): number {
    return this.queue.length;
  }

  resetAll(): void {
    this.queue.length = 0;
    this.requests.length = 0;
  }

  private async executeStep(step: FaultyStep): Promise<Response> {
    switch (step.kind) {
      case 'ok':
        return makeResponse(step.status ?? 200, step.body, step.headers);
      case 'status':
        return makeResponse(step.status, step.body, step.headers);
      case 'timeout': {
        const err = new DOMException(step.message ?? 'Timed out', 'TimeoutError');
        throw err;
      }
      case 'reset': {
        const err = new Error(step.message ?? 'ECONNRESET: socket hang up') as Error & {
          code?: string;
        };
        err.code = 'ECONNRESET';
        throw err;
      }
      case 'badJson':
        return makeResponse(200, step.raw ?? '{invalid-json', {
          'content-type': 'application/json',
        });
      case 'truncatedBody': {
        if (!step.failOnRead) {
          return makeResponse(200, step.partial ?? '{"truncated":', {
            'content-type': 'application/json',
          });
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(step.partial ?? '{"truncated":'));
            controller.error(new Error('Premature close: truncated response body'));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      case 'slow': {
        await this.sleepImpl(step.ms);
        return this.executeStep(step.then);
      }
    }
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const headers = headersToRecord(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    let body: string | undefined;
    if (typeof init?.body === 'string') body = init.body;
    else if (init?.body instanceof Uint8Array) body = Buffer.from(init.body).toString('utf8');

    this.requests.push({ url, method, headers, body });

    const step = this.queue.shift();
    if (!step) {
      throw new Error(`FaultyTransport queue empty on ${method} ${url}`);
    }
    return this.executeStep(step);
  };
}

/** Wraps an async function so the first `n` calls reject with `error`. */
export function failNTimes<Args extends unknown[], R>(
  fn: (...args: Args) => Promise<R>,
  n: number,
  error: Error | (() => Error) = new Error('injected failure'),
): (...args: Args) => Promise<R> {
  let remaining = n;
  return async (...args: Args) => {
    if (remaining > 0) {
      remaining--;
      throw typeof error === 'function' ? error() : error;
    }
    return fn(...args);
  };
}

/** Wraps an async function so the first call rejects with `error`. */
export function failOnce<Args extends unknown[], R>(
  fn: (...args: Args) => Promise<R>,
  error: Error | (() => Error) = new Error('injected single failure'),
): (...args: Args) => Promise<R> {
  return failNTimes(fn, 1, error);
}

export interface FlakyStoreOptions {
  failPuts?: number;
  failGets?: number;
  error?: Error;
}

/** Wraps an ObjectStore so `put` and/or `get` fail for the configured number of calls. */
export function flakyStore<T extends ObjectStore>(
  store: T,
  opts: FlakyStoreOptions = {},
): T & { remainingFailures: () => { puts: number; gets: number } } {
  let failPuts = opts.failPuts ?? 0;
  let failGets = opts.failGets ?? 0;
  const err = opts.error ?? new Error('storage is unavailable');

  const proxy = Object.create(store) as T & {
    remainingFailures: () => { puts: number; gets: number };
  };
  proxy.put = async (...args: Parameters<ObjectStore['put']>) => {
    if (failPuts > 0) {
      failPuts--;
      throw err;
    }
    return store.put(...args);
  };
  proxy.get = async (...args: Parameters<ObjectStore['get']>) => {
    if (failGets > 0) {
      failGets--;
      throw err;
    }
    return store.get(...args);
  };
  proxy.remainingFailures = () => ({ puts: failPuts, gets: failGets });
  return proxy;
}

export class SimulatedCrash extends Error {
  constructor(readonly label: string) {
    super(`Simulated crash after: ${label}`);
    this.name = 'SimulatedCrash';
  }
}

/**
 * Returns a step hook that throws `SimulatedCrash` when `onStep(targetLabel)` is invoked.
 * Can also be invoked directly as `crashAfter('label')` to throw immediately.
 */
export function crashAfter(label: string): never;
export function crashAfter(
  targetLabel: string,
  opts: {armed?: boolean},
): { onStep: (currentLabel: string) => void; disarm: () => void };
export function crashAfter(
  targetLabel: string,
  opts?: { armed?: boolean },
): never | { onStep: (currentLabel: string) => void; disarm: () => void } {
  if (!opts) {
    throw new SimulatedCrash(targetLabel);
  }
  let armed = opts.armed ?? true;
  return {
    onStep(currentLabel: string) {
      if (armed && currentLabel === targetLabel) {
        armed = false;
        throw new SimulatedCrash(targetLabel);
      }
    },
    disarm() {
      armed = false;
    },
  };
}
