// 2026-12-03 G-D2 C1 — the hub installs no service worker. A cell's hub answers on the project's
// MAIN origin (`<p>.cloud.maude.sh`): its own pages (landing, admin, sign-in) and, through the
// studio proxy, the studio. A worker registered there from one script execution would control
// every later visit and outlive the fix. The browser marks the worker script fetch (and every
// update) with a `Service-Worker` header; the hub refuses it before any route runs, so the hub's
// own pages and everything it proxies are covered at one place.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { createHub } from '../src/server.mjs';

let built;
let base;
let dataDir;

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'maude-hub-no-sw-'));
  built = createHub({ port: 0, dataDir, secret: 'test-secret', verbose: false });
  await built.server.listen();
  base = built.server.httpURL.replace('0.0.0.0', '127.0.0.1');
});

after(async () => {
  await built?.stopJournal?.();
  await built?.server.destroy();
  built?.projectStore?.close?.();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

const PAGES = ['/', '/admin', '/admin/app.js', '/health', '/studio/signin', '/x/sw.js'];

// G-D3 SF5 — not a refusal but the kill switch: a refusal leaves a worker installed before the
// fix in place (a failed update keeps the old one); this body replaces it on its next update
// check and unregisters it. No Clear-Site-Data: the person's own storage is untouched.
test('every worker-script fetch on a hub page gets the self-unregistering kill switch', async () => {
  const bodies = new Set();
  for (const p of PAGES) {
    const r = await fetch(`${base}${p}`, {
      headers: { 'service-worker': 'script', 'sec-fetch-dest': 'serviceworker' },
    });
    assert.equal(
      `${p} ${r.status} ${r.headers.get('content-type')}`,
      `${p} 200 text/javascript; charset=utf-8`
    );
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(r.headers.get('clear-site-data'), null);
    bodies.add(await r.text());
  }
  assert.equal(bodies.size, 1, 'one body for every path');
  const [body] = [...bodies];
  assert.match(body, /self\.registration\.unregister\(\)/);
  assert.match(body, /skipWaiting/);
  assert.doesNotMatch(body, /respondWith|fetch\(/);
});

test('the same pages without the marker are not refused for it', async () => {
  for (const p of ['/', '/admin', '/health']) {
    const r = await fetch(`${base}${p}`);
    assert.notEqual(`${p} ${r.status}`, `${p} 403`);
  }
});
