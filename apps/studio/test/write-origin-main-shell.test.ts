// Task 2.8 — the door of a write reaches the hub as `by`.
//
// A cell studio child names every write it makes to its hub (`POST /api/journal/report`, paths + the
// door they came through). A request on the trusted MAIN origin is the person's own hands and is
// labelled `browser-shell` for the member the proxy vouched; a request on the canvas origin runs
// canvas code and stays `canvas-frame` for the frame's opener. Both go through the real server, with
// a fake hub that records what the child says.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Subprocess } from 'bun';

import { A_REL, type AclCell, asUser, frameCap, MEMBER, OWNER, withFc } from './_acl-cell.ts';
import { bootServer, killProc, makeSandbox, nextPort } from './_helpers.ts';

interface Report {
  paths: string[];
  by?: { channel: string; subject: string };
  auth: string | null;
}

const reports: Report[] = [];
let hub: ReturnType<typeof Bun.serve>;
let cell: AclCell;
let proc: Subprocess;
const TOKEN = 'loopback-token-test';

beforeAll(async () => {
  hub = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/api/journal/report' && req.method === 'POST') {
        const body = (await req.json()) as Omit<Report, 'auth'>;
        reports.push({ ...body, auth: req.headers.get('authorization') });
        return Response.json({ noted: body.paths.length });
      }
      return new Response('not here', { status: 404 });
    },
  });
  const { root, designRoot } = makeSandbox();
  mkdirSync(join(designRoot, 'ui'), { recursive: true });
  writeFileSync(join(designRoot, A_REL), 'export default function A() { return <div>a</div>; }\n');
  const port = nextPort();
  proc = await bootServer(root, port, {
    MAUDE_WORKSPACE_MODE: '1',
    MAUDE_WORKSPACE_ALLOW_DEV_MODULES: '1',
    HUB_DASHBOARD_URL: 'https://cloud.maude.sh',
    MAUDE_PROJECT_NAME: 'Canary',
    // A cell's recursive fs.watch misses the studio's atomic writes (that is why the container
    // bridge exists); an unlabelled watcher event here would be a different door than the one tested.
    MAUDE_NO_WATCH: '1',
    MAUDE_LOOPBACK_SYNC_URL: `http://127.0.0.1:${hub.port}`,
    MAUDE_LOOPBACK_SYNC_TOKEN: TOKEN,
  });
  const info = JSON.parse(await Bun.file(join(designRoot, '_server.json')).text()) as {
    canvasPort?: number;
  };
  cell = {
    proc,
    root,
    designRoot,
    base: `http://localhost:${port}`,
    port,
    canvasBase: `http://localhost:${info.canvasPort}`,
  };
}, 60000);

afterAll(async () => {
  hub?.stop(true);
  if (proc) await killProc(proc);
});

const META = 'ui/a.meta.json';
const layout = (id: string, x: number) => ({
  file: `.design/${A_REL}`,
  patch: { layout: { artboards: [{ id, x, y: 20 }] } },
});

async function waitFor(pred: () => Report | undefined, ms = 8000): Promise<Report | undefined> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const hit = pred();
    if (hit) return hit;
    await Bun.sleep(50);
  }
  return undefined;
}

describe('the cell child tells its hub which door a write came through', () => {
  test('a main-origin write is browser-shell for the vouched member', async () => {
    const ana = asUser(OWNER, 'ana@x.co');
    const before = reports.length;
    const res = await fetch(`${cell.base}/_api/canvas-meta`, {
      method: 'PATCH',
      headers: { ...ana, 'content-type': 'application/json' },
      body: JSON.stringify(layout('x', 10)),
    });
    expect(res.status).toBeLessThan(300);
    const hit = await waitFor(() => reports.slice(before).find((r) => r.paths.includes(META)));
    expect(hit, `no nudge for ${META}`).toBeTruthy();
    expect(hit?.by).toEqual({ channel: 'browser-shell', subject: 'ana@x.co' });
    expect(hit?.auth).toBe(`Bearer ${TOKEN}`);
  });

  test('a canvas-origin write stays canvas-frame for the frame opener', async () => {
    const bob = asUser(MEMBER, 'bob@x.co');
    const fc = await frameCap(cell, bob, A_REL);
    const before = reports.length;
    const res = await fetch(withFc(`${cell.canvasBase}/_api/canvas-meta`, fc), {
      method: 'PATCH',
      headers: { ...bob, 'content-type': 'application/json' },
      body: JSON.stringify(layout('y', 30)),
    });
    expect(res.status).toBeLessThan(300);
    const hit = await waitFor(() => reports.slice(before).find((r) => r.paths.includes(META)));
    expect(hit, `no nudge for ${META}`).toBeTruthy();
    expect(hit?.by).toEqual({ channel: 'canvas-frame', subject: 'bob@x.co' });
  });
});
