// A fake cell for the agent-mode tests: the routes the sidecar uses, answered from memory, with the
// two guarantees the real cell gives that the tests rely on —
//   • every request must match the hub's real agent allow-list (`matchAgentRoute`), so a sidecar that
//     reaches for a route the agent token cannot use fails here, not in production;
//   • no request may carry `Authorization` (the egress gate adds the token, never the sidecar).
import { createHash } from 'node:crypto';

import { matchAgentRoute } from '../../hub/src/agent-token.mjs';

export const sha = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');

export interface FakeDoc {
  doc: string;
  path: string;
  generation?: number;
  lanes: Partial<Record<'html' | 'css' | 'meta' | 'annotations', string>>;
}
export interface FakeCellInit {
  projectId?: string;
  epoch?: number;
  docs?: FakeDoc[];
  /** design-root-relative path → bytes */
  files?: Record<string, string | Uint8Array>;
  /** override one manifest entry's hash (a corrupted transfer) */
  badHash?: Record<string, string>;
  extraManifest?: { path: string; sha256: string; size: number }[];
  /** Task 2.8 — what `GET /api/provenance` answers; absent = the cell cannot say (404). */
  provenance?: {
    you: { subject: string; sid?: string };
    writes: Record<string, { channel: string; subject: string; at?: number }>;
  };
}

export interface Seen {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string | Uint8Array | null;
}

export function fakeCell(init: FakeCellInit = {}) {
  const projectId = init.projectId ?? 'p1';
  const epoch = init.epoch ?? 3;
  const blobs = new Map<string, string>();
  const docs = (init.docs ?? []).map((d) => {
    const lanes: Record<string, { hash: string }> = {};
    for (const [lane, body] of Object.entries(d.lanes)) {
      if (body === undefined || body === '') continue;
      blobs.set(sha(body), body);
      lanes[lane] = { hash: sha(body) };
    }
    return {
      doc: d.doc,
      entry: `n_${d.doc}`,
      generation: d.generation ?? 1,
      path: d.path,
      retired: false,
      lanes,
    };
  });
  const files = new Map<string, Uint8Array>();
  for (const [rel, v] of Object.entries(init.files ?? {})) {
    files.set(rel, typeof v === 'string' ? new TextEncoder().encode(v) : v);
  }
  const seen: Seen[] = [];
  const proposals: any[] = [];
  const puts: { rel: string; expect: string; bytes: Uint8Array }[] = [];
  const deletes: { rel: string; expect: string; confirm: string | undefined }[] = [];
  const reads: { turn: number; rels: string[]; wide: boolean }[] = [];
  let proposalReply: (env: any) => { status: number; body: unknown } = () => ({
    status: 200,
    body: { protocol: 1, status: 'accepted', revision: 4 },
  });

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  const fetch = async (input: string, initReq: RequestInit = {}): Promise<Response> => {
    const url = new URL(input);
    const method = String(initReq.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((initReq.headers ?? {}) as Record<string, string>))
      headers[k.toLowerCase()] = v;
    seen.push({
      method,
      path: url.pathname,
      headers,
      body: (initReq.body as string | Uint8Array | null) ?? null,
    });
    if (headers.authorization) throw new Error('the sidecar sent an Authorization header');
    if (initReq.redirect !== 'manual') throw new Error('the sidecar must not follow redirects');
    if (!matchAgentRoute(method, url.pathname))
      return json(403, { error: `agent route not allowed: ${method} ${url.pathname}` });

    if (url.pathname === '/api/files') {
      const list = [...files.entries()].map(([path, bytes]) => ({
        path,
        sha256: init.badHash?.[path] ?? sha(bytes),
        size: bytes.byteLength,
        class: 'inert-media',
      }));
      return json(200, { files: [...list, ...(init.extraManifest ?? [])], count: list.length });
    }
    if (url.pathname.startsWith('/_project-file/')) {
      const rel = decodeURIComponent(url.pathname.slice('/_project-file/'.length));
      const b = files.get(rel);
      return b
        ? new Response(b as unknown as BodyInit, { status: 200 })
        : new Response('not found', { status: 404 });
    }
    if (url.pathname === '/api/provenance')
      return init.provenance
        ? json(200, { protocol: 1, ...init.provenance })
        : json(404, { error: 'not found' });
    if (url.pathname === '/api/agent/reads' && method === 'POST') {
      reads.push(JSON.parse(String(initReq.body)));
      return json(200, { ok: true });
    }
    if (url.pathname === '/api/project-config')
      return json(200, { name: 'Test project', canvasGroups: [] });
    if (url.pathname === '/api/projects/current/v1/bootstrap')
      return json(200, {
        protocol: 1,
        projectId,
        epoch,
        revision: 3,
        formatVersion: 2,
        docs,
        dirs: [],
      });
    const blob = /\/v1\/blobs\/([0-9a-f]{64})$/.exec(url.pathname);
    if (blob) {
      const body = blobs.get(blob[1] as string);
      return body === undefined
        ? json(404, { code: 'absent' })
        : json(200, { hash: blob[1], body });
    }
    if (url.pathname === '/api/projects/current/v1/proposals' && method === 'POST') {
      const env = JSON.parse(String(initReq.body));
      proposals.push(env);
      const r = proposalReply(env);
      return json(r.status, r.body);
    }
    if (url.pathname.startsWith('/api/file/')) {
      const rel = decodeURIComponent(url.pathname.slice('/api/file/'.length));
      if (method === 'PUT') {
        const expect = headers['x-maude-expect-hash'] ?? '';
        const have = files.get(rel);
        if (expect === 'none' ? have !== undefined : have === undefined || sha(have) !== expect)
          return json(409, { error: 'hash moved' });
        const bytes = initReq.body as Uint8Array;
        files.set(rel, bytes);
        puts.push({ rel, expect, bytes });
        return json(200, { seq: 9, sha256: sha(bytes) });
      }
      if (method === 'DELETE') {
        deletes.push({
          rel,
          expect: headers['x-maude-expect-hash'] ?? '',
          confirm: headers['x-maude-confirm'],
        });
        if (!headers['x-maude-confirm']) return json(403, { error: 'confirmation required' });
        files.delete(rel);
        return json(200, { ok: true });
      }
    }
    return json(404, { error: 'unrouted in the fake cell' });
  };

  return {
    fetch,
    seen,
    proposals,
    puts,
    deletes,
    reads,
    files,
    blobs,
    onProposal(fn: typeof proposalReply) {
      proposalReply = fn;
    },
  };
}
