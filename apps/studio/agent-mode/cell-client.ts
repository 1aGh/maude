// agent-mode/cell-client.ts — the sidecar's whole view of the cell, over an injectable `fetch`.
//
// The sidecar reaches the cell at `MAUDE_AGENT_CELL_URL` (an internal host). It sends NO
// `Authorization` header and holds no token: the egress gate adds the session's agent token on the
// way out (B0 decision 1), so a leak of this process leaks nothing. The routes it uses are exactly
// the agent allow-list in apps/hub/src/agent-token.mjs `AGENT_ROUTES`; anything else the cell
// refuses, whatever this file asked.
//
//   reads    GET /api/provenance                  who last wrote what, through which channel (Task 2.8)
//            GET /api/files                       the plane-B manifest (assets, design-system files)
//            GET /_project-file/<rel>             one manifest entry's bytes
//            GET /api/project-config              the sanitized project config
//            GET /api/projects/current/v1/bootstrap   the canvas documents and their lane hashes
//            GET /api/projects/current/v1/blobs/<hash> a lane's body
//   writes   POST /api/agent/reads                what the agent opened this turn (Task 2.8)
//            POST /api/projects/current/v1/proposals  canvas source / .meta.json / board / new canvas
//            PUT  /api/file/<rel>                 an asset (compare-and-swap on x-maude-expect-hash)
//            DELETE /api/file/<rel>               an asset — needs the browser-confirmed nonce
//
// Everything the cell returns is TENANT CONTENT (DDR-054): paths are checked before they touch the
// disk, bytes are checked against the manifest's hash, sizes are capped, redirects are refused.

import { createHash } from 'node:crypto';

import type { ProvenanceReply } from './provenance.ts';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export const PROJECT = 'current';
export const MAX_JSON_BYTES = 32 * 1024 * 1024;
export const MAX_FILE_BYTES = 256 * 1024 * 1024;
export const MAX_BLOB_BYTES = 16 * 1024 * 1024;

/** The egress gate's own refusal (apps/agent session-core `refused()`), as opposed to the cell's answer. */
export const GATE_HEADER = 'x-maude-gate';

export class CellError extends Error {
  constructor(
    readonly status: number,
    readonly what: string,
    readonly body: unknown = null,
    /** True when the gate refused the request itself (`x-maude-gate: refused`): the cell never saw it. */
    readonly gateRefused = false
  ) {
    super(`cell ${what}: HTTP ${status}`);
    this.name = 'CellError';
  }
}

export interface ManifestEntry {
  path: string;
  sha256: string;
  size: number;
  class?: string;
}

export interface BootstrapDoc {
  doc: string;
  entry?: string;
  generation: number;
  path: string | null;
  retired?: boolean;
  lanes: Record<string, { hash: string; effect?: string }>;
}

export interface Bootstrap {
  projectId: string;
  epoch: number;
  revision?: number;
  formatVersion?: number;
  docs: BootstrapDoc[];
  dirs?: string[];
}

export interface CellReply<T = unknown> {
  status: number;
  body: T;
}

export const sha256 = (data: Uint8Array | string): string =>
  createHash('sha256').update(data).digest('hex');

/** Read a body but stop at `max` bytes — a hostile or runaway cell cannot fill the disk or the heap. */
async function readCapped(res: Response, max: number, what: string): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > max) throw new CellError(413, `${what} too large`);
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new CellError(413, `${what} too large`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

const encodeRel = (rel: string) => rel.split('/').map(encodeURIComponent).join('/');

export interface CellClientOptions {
  baseUrl: string;
  fetch?: FetchLike;
  /** Per-request timeout; the container hops cut one HTTP stream at ~5 minutes (B0), so stay far under. */
  timeoutMs?: number;
  /**
   * Waits between the tries of the FIRST read (`bootstrap`), which retries on a gate refusal or a
   * connect error: the sidecar boots before the session object has seen the container come up, and
   * its gate refuses until then. Default: four tries over ~10 s. `[]` = one try.
   */
  retryDelaysMs?: number[];
  /** Test seam for the wait between tries. */
  sleep?: (ms: number) => Promise<void>;
}

const FIRST_READ_RETRY_MS = [1_000, 2_500, 6_000];

export function createCellClient(opts: CellClientOptions) {
  const base = opts.baseUrl.replace(/\/+$/, '');
  const doFetch: FetchLike = opts.fetch ?? ((u, i) => fetch(u, i));
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const retryDelays = opts.retryDelaysMs ?? FIRST_READ_RETRY_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  /** Run a read; retry it (bounded) only when the gate refused it or the connection never happened. */
  async function retrying<T>(read: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await read();
      } catch (err) {
        const notReady = err instanceof CellError ? err.gateRefused : true;
        if (!notReady || attempt >= retryDelays.length) throw err;
        await sleep(retryDelays[attempt] as number);
      }
    }
  }

  async function call(
    path: string,
    init: RequestInit & { headers?: Record<string, string> } = {}
  ): Promise<Response> {
    // The gate adds the agent token. Nothing here may carry a credential, ever.
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(init.headers ?? {})) {
      if (/^(authorization|cookie|x-api-key)$/i.test(k)) continue;
      headers[k] = v;
    }
    const res = await doFetch(`${base}${path}`, {
      ...init,
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status >= 300 && res.status < 400)
      throw new CellError(res.status, `${path} redirected`);
    return res;
  }

  async function json<T>(path: string, what: string, max = MAX_JSON_BYTES): Promise<T> {
    const res = await call(path, { headers: { accept: 'application/json' } });
    const bytes = await readCapped(res, max, what);
    if (!res.ok)
      throw new CellError(res.status, what, null, res.headers.get(GATE_HEADER) === 'refused');
    try {
      return JSON.parse(new TextDecoder().decode(bytes)) as T;
    } catch {
      throw new CellError(res.status, `${what} was not JSON`);
    }
  }

  async function reply(res: Response): Promise<CellReply> {
    const bytes = await readCapped(res, MAX_JSON_BYTES, 'reply');
    const text = new TextDecoder().decode(bytes);
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      /* a plain-text refusal */
    }
    return { status: res.status, body };
  }

  return {
    async manifest(): Promise<{ files: ManifestEntry[]; truncated: boolean }> {
      const r = await json<{ files?: ManifestEntry[]; truncated?: boolean }>(
        '/api/files',
        'manifest'
      );
      return { files: Array.isArray(r.files) ? r.files : [], truncated: r.truncated === true };
    },
    async fileBytes(rel: string): Promise<Uint8Array> {
      const res = await call(`/_project-file/${encodeRel(rel)}`);
      if (!res.ok) throw new CellError(res.status, `file ${rel}`);
      return readCapped(res, MAX_FILE_BYTES, `file ${rel}`);
    },
    async projectConfig(): Promise<unknown | null> {
      try {
        return await json<unknown>('/api/project-config', 'project config', 1024 * 1024);
      } catch {
        return null;
      }
    },
    /** Who last wrote what. `null` = the cell could not say (everything is then untrusted). */
    async provenance(): Promise<ProvenanceReply | null> {
      try {
        return await json<ProvenanceReply>('/api/provenance', 'provenance', 8 * 1024 * 1024);
      } catch {
        return null;
      }
    },
    /**
     * Report the design-root files the agent opened since the last report. No turn number: the cell
     * numbers its own reports (the agent's shell can reach this door too). Never throws.
     */
    async reportReads(report: { rels: string[]; wide: boolean }): Promise<boolean> {
      try {
        const res = await call('/api/agent/reads', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(report),
        });
        await readCapped(res, 64 * 1024, 'reads reply');
        return res.ok;
      } catch {
        return false;
      }
    },
    bootstrap: () =>
      retrying(() => json<Bootstrap>(`/api/projects/${PROJECT}/v1/bootstrap`, 'bootstrap')),
    async blob(hash: string): Promise<string | null> {
      if (!/^[0-9a-f]{64}$/.test(hash)) return null;
      const res = await call(`/api/projects/${PROJECT}/v1/blobs/${hash}`, {
        headers: { accept: 'application/json' },
      });
      const bytes = await readCapped(res, MAX_BLOB_BYTES, 'blob');
      if (res.status === 404) return null;
      if (!res.ok) throw new CellError(res.status, 'blob');
      const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { body?: unknown };
      return typeof parsed.body === 'string' ? parsed.body : null;
    },
    /** `confirm` is the person's browser-confirmed nonce for a held write (`x-maude-confirm`). */
    async propose(envelope: unknown, format: number, confirm?: string): Promise<CellReply> {
      return reply(
        await call(`/api/projects/${PROJECT}/v1/proposals`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-maude-format': String(format),
            ...(confirm ? { 'x-maude-confirm': confirm } : {}),
          },
          body: JSON.stringify(envelope),
        })
      );
    },
    async putAsset(rel: string, bytes: Uint8Array, expect: string): Promise<CellReply> {
      return reply(
        await call(`/api/file/${encodeRel(rel)}`, {
          method: 'PUT',
          headers: {
            'content-type': 'application/octet-stream',
            'x-maude-expect-hash': expect,
            'x-maude-content-sha256': sha256(bytes),
          },
          body: bytes as unknown as BodyInit,
        })
      );
    },
    /** Delete an asset. `nonce` is the browser-confirmed one-time token (`x-maude-confirm`). */
    async deleteAsset(rel: string, expect: string, nonce: string): Promise<CellReply> {
      return reply(
        await call(`/api/file/${encodeRel(rel)}`, {
          method: 'DELETE',
          headers: { 'x-maude-expect-hash': expect, 'x-maude-confirm': nonce },
        })
      );
    },
  };
}

export type CellClient = ReturnType<typeof createCellClient>;
