// 2026-12-03 G-D2 C1 — the studio MAIN origin installs no service worker either. Script that ran
// once on the main origin (a DOM-XSS, a brief child compromise) could otherwise register a repo
// file as a worker for scope `/`: it would then answer every later navigation to the project and
// survive the fix, a rebuild and a new cell image (its update check re-fetches the still-present
// repo file). The browser marks the worker script fetch (and every update) with
// `Service-Worker: script`; the main listener refuses it through the route table AND the fetch
// fall-through (Bun matches `routes` first), as the canvas and capture listeners already do.
import { afterAll, describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bootServer, killProc, makeSandbox, nextPort } from './_helpers.ts';

const SW = { 'service-worker': 'script', 'sec-fetch-dest': 'serviceworker' };

describe('the main listener installs no service workers (boot)', () => {
  const procs: Array<ReturnType<typeof Bun.spawn>> = [];
  afterAll(async () => {
    for (const p of procs) await killProc(p);
  });

  test('a worker script fetch is 403 on a repo file, a route and the page; plain requests still serve', async () => {
    const { root, designRoot } = makeSandbox();
    writeFileSync(join(designRoot, 'sw-cache.js'), 'self.addEventListener("fetch", () => {});\n');
    writeFileSync(join(root, 'sw.mjs'), 'self.addEventListener("fetch", () => {});\n');
    const port = nextPort();
    const proc = await bootServer(root, port, { MAUDE_NO_AUTOBUILD: '1' });
    procs.push(proc);
    const main = `http://localhost:${port}`;

    // the fetch fall-through (repo files), the route table (`/_health`, `/`) and the client lane
    for (const p of [
      '/.design/sw-cache.js',
      '/sw.mjs',
      '/_health',
      '/',
      '/_client/client.bundle.js',
    ]) {
      const r = await fetch(`${main}${p}`, { headers: SW });
      expect(`${p} ${r.status}`).toBe(`${p} 403`);
      expect(await r.text()).toContain('service worker');
    }
    // `Service-Worker` with any value is the marker (the spec sends `script`)
    expect((await fetch(`${main}/_health`, { headers: { 'service-worker': 'x' } })).status).toBe(
      403
    );
    // the same requests without the marker still serve
    for (const p of ['/.design/sw-cache.js', '/_health', '/']) {
      const r = await fetch(`${main}${p}`);
      expect(`${p} ${r.status}`).toBe(`${p} 200`);
    }
  }, 30_000);
});
