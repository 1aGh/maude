// 2026-12-03 G-D2 C1 (+ G-D3 SF5) — the studio MAIN origin keeps no service worker. Script that
// ran once on the main origin (a DOM-XSS, a brief child compromise) could otherwise register a
// repo file as a worker for scope `/`: it would answer every later navigation to the project and
// survive the fix, a rebuild and a new cell image (its update check re-fetches the still-present
// repo file). A refusal alone stops NEW workers but leaves an installed one in place (a failed
// update keeps the old worker), so every worker-script fetch — the browser marks it, and every
// update check, with `Service-Worker: script` — gets the KILL SWITCH: a worker that takes over and
// unregisters itself. Narrow on purpose: no `Clear-Site-Data`, so the person's own per-viewer
// state (prefs, drafts) is untouched. Through the route table AND the fetch fall-through (Bun
// matches `routes` first).
import { afterAll, describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bootServer, killProc, makeSandbox, nextPort } from './_helpers.ts';

const SW = { 'service-worker': 'script', 'sec-fetch-dest': 'serviceworker' };
const PERSISTENT_SW = 'self.addEventListener("fetch", (e) => e.respondWith(fetch(e.request)));\n';

describe('the main listener keeps no service workers (boot)', () => {
  const procs: Array<ReturnType<typeof Bun.spawn>> = [];
  afterAll(async () => {
    for (const p of procs) await killProc(p);
  });

  test('every worker-script fetch gets the self-unregistering kill switch; plain requests still serve', async () => {
    const { root, designRoot } = makeSandbox();
    writeFileSync(join(designRoot, 'sw-cache.js'), PERSISTENT_SW);
    writeFileSync(join(root, 'sw.mjs'), PERSISTENT_SW);
    const port = nextPort();
    const proc = await bootServer(root, port, { MAUDE_NO_AUTOBUILD: '1' });
    procs.push(proc);
    const main = `http://localhost:${port}`;

    // the fetch fall-through (repo files), the route table (`/_health`, `/`) and the client lane
    const bodies = new Set<string>();
    for (const p of [
      '/.design/sw-cache.js',
      '/sw.mjs',
      '/_health',
      '/',
      '/_client/client.bundle.js',
    ]) {
      const r = await fetch(`${main}${p}`, { headers: SW });
      expect(`${p} ${r.status} ${r.headers.get('content-type')}`).toBe(
        `${p} 200 text/javascript; charset=utf-8`
      );
      expect(r.headers.get('cache-control')).toBe('no-store');
      bodies.add(await r.text());
    }
    // one body for every path: never the repo file, never the page
    expect(bodies.size).toBe(1);
    const [body] = [...bodies];
    expect(body).toContain('self.registration.unregister()');
    expect(body).toContain('skipWaiting');
    expect(body).not.toContain('respondWith');
    // `Service-Worker` with any value is the marker (the spec sends `script`)
    expect(
      await (await fetch(`${main}/_health`, { headers: { 'service-worker': 'x' } })).text()
    ).toBe(body);
    // the same requests without the marker still serve
    for (const p of ['/.design/sw-cache.js', '/_health', '/']) {
      const r = await fetch(`${main}${p}`);
      expect(`${p} ${r.status}`).toBe(`${p} 200`);
    }
  }, 30_000);

  test('THE CLEANUP: a worker installed before the fix is gone after its next update check', async () => {
    const { root } = makeSandbox();
    // a root-level repo file: its default scope is `/`, the whole project
    writeFileSync(join(root, 'sw.js'), PERSISTENT_SW);
    const port = nextPort();
    const proc = await bootServer(root, port, { MAUDE_NO_AUTOBUILD: '1' });
    procs.push(proc);
    const main = `http://localhost:${port}`;
    const { launchChromium } = (await import('../bin/_pw-launch.mjs')) as {
      // biome-ignore lint/suspicious/noExplicitAny: playwright surface
      launchChromium: () => Promise<any>;
    };
    const browser = await launchChromium();
    try {
      const context = await browser.newContext({ serviceWorkers: 'allow' });
      const page = await context.newPage();
      // A main-origin document with no script policy: where the one-time script ran.
      await page.goto(`${main}/_health`);
      // The world before the fix: the worker script came back as a real, persistent worker.
      const scriptUrl = `${main}/sw.js`;
      // biome-ignore lint/suspicious/noExplicitAny: playwright route surface
      await context.route(scriptUrl, (route: any) =>
        route.fulfill({
          status: 200,
          contentType: 'text/javascript',
          headers: { 'cache-control': 'no-store' },
          body: PERSISTENT_SW,
        })
      );
      const installed = await page.evaluate(async () => {
        const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
        await navigator.serviceWorker.ready;
        return Boolean(reg.active);
      });
      expect(installed).toBe(true);
      // The fix ships; the browser's update check now reaches the server.
      await context.unroute(scriptUrl);
      const left = await page.evaluate(async () => {
        const reg = await navigator.serviceWorker.getRegistration('/');
        await reg?.update().catch(() => {});
        for (let i = 0; i < 50; i++) {
          if ((await navigator.serviceWorker.getRegistrations()).length === 0) return 0;
          await new Promise((r) => setTimeout(r, 100));
        }
        return (await navigator.serviceWorker.getRegistrations()).length;
      });
      expect(left).toBe(0);
    } finally {
      await browser.close();
    }
  }, 60_000);
});
