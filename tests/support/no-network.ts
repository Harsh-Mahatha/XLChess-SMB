import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '::ffff:127.0.0.1']);

function normaliseHost(host: string): string {
  const trimmed = host.trim().toLowerCase();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function isAllowedTestHost(host: string | undefined | null): boolean {
  if (!host || host.trim() === '') return true;
  return ALLOWED_HOSTS.has(normaliseHost(host));
}

function hostFromUrl(input: string | URL): { host: string; label: string } {
  const s = typeof input === 'string' ? input : input.toString();
  try {
    const parsed = new URL(s);
    return { host: parsed.hostname, label: s };
  } catch {
    return { host: '', label: s };
  }
}

function extractHttpTarget(input: string | URL | http.RequestOptions | https.RequestOptions): {
  host: string;
  label: string;
} {
  if (typeof input === 'string' || input instanceof URL) {
    return hostFromUrl(input);
  }
  const host = input.hostname ?? input.host ?? '';
  const cleanHost = host.includes(':') && !host.startsWith('[') ? host.split(':')[0]! : host;
  const proto = input.protocol ?? 'http:';
  const port = input.port ? `:${input.port}` : '';
  const path = input.path ?? '/';
  return {
    host: cleanHost,
    label: `${proto}//${cleanHost || 'localhost'}${port}${path}`,
  };
}

function extractNetTarget(args: unknown[]): {
  host: string | undefined;
  isPipe: boolean;
  label: string;
} {
  // Node's net.connect/Socket.connect normalises arguments into [[options, cb]].
  const unwrapped = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
  const first = unwrapped[0];
  if (typeof first === 'string') {
    // Unix domain socket or Windows named pipe (e.g. \\.\pipe\...)
    if (first.startsWith('\\\\') || first.startsWith('/') || first.includes('.sock')) {
      return { host: undefined, isPipe: true, label: first };
    }
    return { host: undefined, isPipe: true, label: first };
  }
  if (typeof first === 'number') {
    const second = typeof unwrapped[1] === 'string' ? unwrapped[1] : 'localhost';
    return { host: second, isPipe: false, label: `${second}:${first}` };
  }
  if (first && typeof first === 'object') {
    const opts = first as net.NetConnectOpts & { path?: string; host?: string; port?: number };
    if (opts.path) {
      return { host: undefined, isPipe: true, label: opts.path };
    }
    const host = opts.host ?? 'localhost';
    const port = opts.port ?? 0;
    return { host, isPipe: false, label: `${host}:${port}` };
  }
  return { host: undefined, isPipe: false, label: 'unknown' };
}

const GUARD_KEY = Symbol.for('smb.tests.noNetworkGuardInstalled');

export function installNoNetworkGuard(): void {
  if (process.env.SMB_LIVE_SOURCE_TESTS === '1') return;
  const g = globalThis as Record<symbol, boolean | undefined>;
  if (g[GUARD_KEY]) return;
  g[GUARD_KEY] = true;

  const origFetch = globalThis.fetch;
  globalThis.fetch = function guardedFetch(
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): ReturnType<typeof fetch> {
    const urlStr =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const { host, label } = hostFromUrl(urlStr);
    if (!isAllowedTestHost(host)) {
      throw new Error(`Network call blocked in tests: ${label}`);
    }
    return origFetch.call(globalThis, input, init);
  };

  const origHttpRequest = http.request;
  const origHttpGet = http.get;
  http.request = function guardedHttpRequest(...args: unknown[]) {
    const first = args[0] as string | URL | http.RequestOptions;
    const { host, label } = extractHttpTarget(first);
    if (!isAllowedTestHost(host)) {
      throw new Error(`Network call blocked in tests: ${label}`);
    }
    return (origHttpRequest as (...a: unknown[]) => http.ClientRequest).apply(http, args);
  } as typeof http.request;

  http.get = function guardedHttpGet(...args: unknown[]) {
    const first = args[0] as string | URL | http.RequestOptions;
    const { host, label } = extractHttpTarget(first);
    if (!isAllowedTestHost(host)) {
      throw new Error(`Network call blocked in tests: ${label}`);
    }
    return (origHttpGet as (...a: unknown[]) => http.ClientRequest).apply(http, args);
  } as typeof http.get;

  const origHttpsRequest = https.request;
  const origHttpsGet = https.get;
  https.request = function guardedHttpsRequest(...args: unknown[]) {
    const first = args[0] as string | URL | https.RequestOptions;
    const { host, label } = extractHttpTarget(first);
    if (!isAllowedTestHost(host)) {
      throw new Error(`Network call blocked in tests: ${label}`);
    }
    return (origHttpsRequest as (...a: unknown[]) => http.ClientRequest).apply(https, args);
  } as typeof https.request;

  https.get = function guardedHttpsGet(...args: unknown[]) {
    const first = args[0] as string | URL | https.RequestOptions;
    const { host, label } = extractHttpTarget(first);
    if (!isAllowedTestHost(host)) {
      throw new Error(`Network call blocked in tests: ${label}`);
    }
    return (origHttpsGet as (...a: unknown[]) => http.ClientRequest).apply(https, args);
  } as typeof https.get;

  const origSocketConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedSocketConnect(...args: unknown[]) {
    const target = extractNetTarget(args);
    if (!target.isPipe && !isAllowedTestHost(target.host)) {
      throw new Error(`Network call blocked in tests: ${target.label}`);
    }
    return (origSocketConnect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof net.Socket.prototype.connect;
}

installNoNetworkGuard();
