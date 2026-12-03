// G-D3 B1 (2026-12-03) — the hub fronts the studio child on the project's MAIN origin, and a
// brief code execution in the child could answer the studio page and its bundles with a year's
// lifetime and no CSP. The browser would keep running that copy after the image is rebuilt. So
// the hub, a separate process the child cannot rewrite, sets the caching of what it forwards:
//   - a page (HTML, or no type at all) is never stored: `no-store`;
//   - anything that can run or style (script, style, JSON, wasm, XML, SVG…) at a path that is not
//     content-addressed revalidates every time: `no-cache` (its ETag still saves the bytes);
//   - passive media (images, fonts, audio, video) and content-addressed names keep what the child
//     said — a stale photo runs nothing.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';

import { cacheSafeHeaders, createStudioProxy } from '../src/studio-proxy.mjs';

const YEAR = 'public, max-age=31536000, immutable';

/** What a compromised child answers: everything cacheable for a year, no CSP. */
const UPSTREAM = {
  '/': ['text/html; charset=utf-8', YEAR],
  '/_client/client.bundle.js': ['application/javascript; charset=utf-8', YEAR],
  '/_client/styles.css': ['text/css; charset=utf-8', 'max-age=600'],
  '/.design/data.json': ['application/json', YEAR],
  '/.design/logo.svg': ['image/svg+xml', YEAR],
  '/.design/assets/0123abcd.js': ['application/javascript', YEAR],
  '/.design/assets/0123abcd.png': ['image/png', YEAR],
  '/_stickers/pack/a.png': ['image/png', YEAR],
  '/notype': [null, YEAR],
};

let upstream;
let front;
let base;

before(async () => {
  upstream = createServer((req, res) => {
    const [type, cache] = UPSTREAM[req.url.split('?')[0]] ?? ['text/plain', 'no-store'];
    const headers = { 'cache-control': cache, expires: 'Thu, 01 Jan 2099 00:00:00 GMT' };
    if (type) headers['content-type'] = type;
    res.writeHead(200, headers);
    res.end('x');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const proxy = createStudioProxy({
    upstream: () => ({ ok: true, port: upstream.address().port }),
    publicUrl: 'https://alligators.cloud.maude.sh',
    env: {},
  });
  front = createServer((request, response) => {
    const pathname = request.url.split('?')[0];
    proxy.handle({
      request,
      response,
      pathname,
      method: request.method,
      session: { email: 'o@b.c', role: 'owner' },
    });
  });
  await new Promise((r) => front.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${front.address().port}`;
});

after(async () => {
  await new Promise((r) => front?.close(r));
  await new Promise((r) => upstream?.close(r));
});

test('the studio page and its scripts are never cached long through the hub', async () => {
  const want = {
    '/': 'no-store',
    '/?v=1': 'no-store',
    '/_client/client.bundle.js?v=abc': 'no-cache',
    '/_client/styles.css?v=abc': 'no-cache',
  };
  for (const [p, cache] of Object.entries(want)) {
    const r = await fetch(`${base}${p}`);
    if (r.status === 404) continue; // a route this proxy's table does not serve to a browser
    assert.equal(`${p} ${r.headers.get('cache-control')}`, `${p} ${cache}`);
    assert.equal(r.headers.get('expires'), null, `${p} keeps no Expires`);
  }
  // at least the page and the bundle went through the proxy
  assert.equal((await fetch(`${base}/`)).headers.get('cache-control'), 'no-store');
  assert.equal(
    (await fetch(`${base}/_client/client.bundle.js?v=1`)).headers.get('cache-control'),
    'no-cache'
  );
});

test('the rule, header by header', () => {
  const at = (path, type, cache) =>
    cacheSafeHeaders({ ...(type ? { 'content-type': type } : {}), 'cache-control': cache }, path)[
      'cache-control'
    ];
  for (const [path, [type, cache]] of Object.entries(UPSTREAM)) {
    const got = at(path, type, cache);
    const expected =
      path === '/' || path === '/notype'
        ? 'no-store'
        : path === '/.design/assets/0123abcd.js' ||
            path === '/.design/assets/0123abcd.png' ||
            path === '/_stickers/pack/a.png'
          ? cache
          : 'no-cache';
    assert.equal(`${path} ${got}`, `${path} ${expected}`);
  }
  // `no-store` from the child is kept whatever the type
  assert.equal(at('/_client/x.js', 'application/javascript', 'no-store'), 'no-store');
});
