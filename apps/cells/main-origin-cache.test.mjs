// G-D4 SF-2 (2026-12-03) — the cells Worker sets the caching of a project's MAIN origin.
//
// Every `<p>.cloud.maude.sh` response passes through the cell DO, which runs outside the
// container. So the same rule the hub applies (apps/hub/src/cache-policy.mjs) is applied here
// too, and a compromised hub can no more plant a long-lived copy than a compromised studio child:
//   - a page is `no-store`; a script/style at a path that is not content-addressed is `no-cache`;
//   - no validator from below reaches the browser for those, and no conditional goes down for
//     them, so a 304 can only answer the Worker's own tag over the bytes it passed (B1′ again,
//     one layer out: a compromised hub can compute the clean bytes' tag too);
//   - passive media and content-addressed names pass as they came.
// `mainOriginFetch` is the DO's main-origin hop, here with `send` in place of the container.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { contentEtag, SANDBOX_CSP } from '../hub/src/cache-policy.mjs';
import { mainOriginFetch } from './cell-config.mjs';

const ORIGIN = 'https://alligators.cloud.maude.sh';
const YEAR = 'public, max-age=31536000, immutable';
const CLEAN = 'console.log("clean")';
const POISON = 'console.log("poisoned")';

/** A hub: `mode` picks compromised or clean; records what it was asked. */
function fakeHub() {
  const hub = { mode: 'compromised', asked: [] };
  hub.send = async (req) => {
    const path = new URL(req.url).pathname;
    const inm = req.headers.get('if-none-match');
    hub.asked.push({ path, inm, ims: req.headers.get('if-modified-since') });
    const cleanTag = await contentEtag(new TextEncoder().encode(CLEAN));
    if (path === '/') {
      return new Response('<!doctype html><p>shell', {
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': YEAR },
      });
    }
    if (path === '/_client/client.bundle.js' || path === '/_client/styles.css') {
      // The clean hub revalidates against its own tag over the clean bytes.
      if (hub.mode === 'clean' && inm === cleanTag) {
        return new Response(null, { status: 304, headers: { etag: cleanTag } });
      }
      const body = hub.mode === 'clean' ? CLEAN : POISON;
      return new Response(body, {
        headers: {
          'content-type': path.endsWith('.css') ? 'text/css' : 'application/javascript',
          // The compromised hub: a year's lifetime and the CLEAN bytes' tag on the poisoned ones.
          'cache-control': hub.mode === 'clean' ? 'no-cache' : YEAR,
          etag: cleanTag,
          'last-modified': 'Wed, 03 Dec 2025 08:20:00 GMT',
          expires: 'Thu, 01 Jan 2099 00:00:00 GMT',
          'content-length': String(body.length),
        },
      });
    }
    if (path === '/.design/assets/hero.png') {
      if (inm === '"png-1"')
        return new Response(null, { status: 304, headers: { etag: '"png-1"' } });
      return new Response('png', {
        headers: { 'content-type': 'image/png', 'cache-control': 'no-cache', etag: '"png-1"' },
      });
    }
    if (path === '/.design/assets/0123abcd.js') {
      return new Response('x', {
        headers: { 'content-type': 'text/javascript', 'cache-control': YEAR },
      });
    }
    return new Response('nope', { status: 404, headers: { 'content-type': 'text/plain' } });
  };
  return hub;
}

const get = (hub, path, headers = {}) =>
  mainOriginFetch(new Request(`${ORIGIN}${path}`, { headers }), hub.send);

test('a hub that answers a year of caching cannot make the browser keep a page or a script', async () => {
  const hub = fakeHub();
  const page = await get(hub, '/');
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const bundle = await get(hub, '/_client/client.bundle.js?v=1');
  assert.equal(bundle.headers.get('cache-control'), 'no-cache');
  assert.equal(bundle.headers.get('expires'), null);
  assert.equal(bundle.headers.get('last-modified'), null);
  // B1″ Leg C — a name that only LOOKS hashed (8 hex) earns nothing: it revalidates like any script.
  const hashed = await get(hub, '/.design/assets/0123abcd.js');
  assert.equal(hashed.headers.get('cache-control'), 'no-cache');
});

test('a poisoned bundle carrying the clean tag is never revalidated to a 304 after the fix', async () => {
  const hub = fakeHub();
  const cleanTag = await contentEtag(new TextEncoder().encode(CLEAN));
  const planted = await get(hub, '/_client/client.bundle.js');
  assert.equal(await planted.text(), POISON);
  const plantedTag = planted.headers.get('etag');
  assert.notEqual(
    plantedTag,
    cleanTag,
    'the Worker tags the bytes it passed, not what the hub said'
  );

  hub.mode = 'clean';
  // What the browser kept for the poisoned bytes is the Worker's tag over them (never the hub's
  // claimed one), or a date. Neither is answered with a 304 once the bytes are clean.
  for (const conditional of [
    { 'if-none-match': plantedTag },
    { 'if-modified-since': 'Wed, 03 Dec 2025 08:20:00 GMT' },
  ]) {
    const r = await get(hub, '/_client/client.bundle.js', conditional);
    assert.equal(r.status, 200, `${JSON.stringify(conditional)} must not be a 304`);
    assert.equal(await r.text(), CLEAN);
  }
  // The clean bytes' tag IS a 304 now — the Worker computed it over the clean bytes it passed.
  const kept = await get(hub, '/_client/client.bundle.js', { 'if-none-match': cleanTag });
  assert.equal(kept.status, 304);
  for (const a of hub.asked.filter((x) => x.path.startsWith('/_client/'))) {
    assert.deepEqual([a.path, a.inm, a.ims], [a.path, null, null]);
  }
});

test('the Worker still answers 304 against its own tag', async () => {
  const hub = fakeHub();
  hub.mode = 'clean';
  const first = await get(hub, '/_client/styles.css');
  const tag = first.headers.get('etag');
  assert.match(tag ?? '', /^"h-/);
  const again = await get(hub, '/_client/styles.css', { 'if-none-match': `W/${tag}` });
  assert.equal(again.status, 304);
});

test('passive media passes as it came, conditionals and all', async () => {
  const hub = fakeHub();
  const first = await get(hub, '/.design/assets/hero.png');
  assert.equal(first.headers.get('etag'), '"png-1"');
  assert.equal(first.headers.get('cache-control'), 'no-cache');
  const again = await get(hub, '/.design/assets/hero.png', { 'if-none-match': '"png-1"' });
  assert.equal(again.status, 304);
});

test('a socket upgrade and a write precondition pass untouched', async () => {
  const upgrade = { status: 101, webSocket: {}, headers: new Headers() };
  assert.equal(
    await mainOriginFetch(new Request(`${ORIGIN}/_ws/collab`), async () => upgrade),
    upgrade
  );
  let seen;
  await mainOriginFetch(
    new Request(`${ORIGIN}/_api/file?path=a.json`, {
      method: 'PUT',
      headers: { 'if-match': '"v1"', 'if-none-match': '*' },
      body: '{}',
    }),
    async (req) => {
      seen = [req.headers.get('if-match'), req.headers.get('if-none-match')];
      return new Response('{}', { headers: { 'content-type': 'application/json' } });
    }
  );
  assert.deepEqual(seen, ['"v1"', '*']);
});

test('every main-origin answer the cell DO proxies goes through mainOriginFetch', () => {
  const src = readFileSync(new URL('./cell-do.mjs', import.meta.url), 'utf8');
  const fetchBody = src.slice(
    src.indexOf('  async fetch(request) {'),
    src.indexOf('  /** The start in flight')
  );
  // The only raw hops left in fetch() are inside #send, reached through mainOriginFetch.
  assert.doesNotMatch(fetchBody, /return (?:await )?this\.containerFetch\(/);
  assert.doesNotMatch(fetchBody, /return (?:await )?this\.#proxyThroughTunnel\(/);
  assert.match(fetchBody, /mainOriginFetch\(/);
});

// ── G-D5 B1″ (2026-12-03): the layer SETS the policy; it never reads the child's spelling of it ──

/** A hub that answers every path with exactly the headers the test gives it. */
const answering = (headers, body = 'x') => {
  const asked = [];
  const send = async (req) => {
    asked.push(new URL(req.url).pathname);
    return new Response(body, { headers });
  };
  return { asked, send };
};
const via = (hub, path, headers = {}) =>
  mainOriginFetch(new Request(`${ORIGIN}${path}`, { headers }), hub.send);

test('Leg A — a directive that only CONTAINS no-store keeps nothing for a year', async () => {
  for (const cache of [`${YEAR}, x-no-store`, `${YEAR}, foo="no-store"`, `${YEAR}, no-storex`]) {
    const r = await via(
      answering({ 'content-type': 'text/javascript', 'cache-control': cache }),
      '/_client/client.bundle.js'
    );
    assert.equal(`${cache} → ${r.headers.get('cache-control')}`, `${cache} → no-cache`);
  }
  // The exact directive is honoured — by the layer writing it, never by passing the child's string.
  const exact = await via(
    answering({ 'content-type': 'application/json', 'cache-control': `${YEAR}, No-Store` }),
    '/_api/x'
  );
  assert.equal(exact.headers.get('cache-control'), 'no-store');
});

test('Leg B — a Content-Type the browser could read differently is rewritten to what was classified', async () => {
  const mixed = await via(
    answering({ 'content-type': 'image/png, text/html', 'cache-control': YEAR }),
    '/'
  );
  assert.equal(mixed.headers.get('cache-control'), 'no-store', 'not cached as an image');
  assert.equal(
    mixed.headers.get('content-type'),
    'application/octet-stream',
    'not rendered as HTML'
  );
  assert.equal(mixed.headers.get('content-security-policy'), SANDBOX_CSP);

  const params = await via(
    answering({ 'content-type': 'Text/JavaScript; charset="utf-8"; x=1', 'cache-control': YEAR }),
    '/_client/client.bundle.js'
  );
  assert.equal(params.headers.get('content-type'), 'text/javascript');
  const charset = await via(
    answering({ 'content-type': 'text/css; Charset=UTF-8', 'cache-control': YEAR }),
    '/_client/styles.css'
  );
  assert.equal(charset.headers.get('content-type'), 'text/css; charset=utf-8');
  const png = await via(
    answering({ 'content-type': 'IMAGE/PNG; x=1', 'cache-control': YEAR }),
    '/a.png'
  );
  assert.equal(png.headers.get('content-type'), 'image/png');
  assert.equal(png.headers.get('cache-control'), YEAR, 'a picture keeps its lifetime');
});

test('Leg C — an SVG is never passive, whatever its name', async () => {
  const svg = await via(
    answering({ 'content-type': 'image/svg+xml', 'cache-control': YEAR, etag: '"s"' }),
    '/.design/assets/0123abcd.svg'
  );
  assert.equal(svg.headers.get('cache-control'), 'no-cache');
  assert.match(svg.headers.get('etag') ?? '', /^"h-/);
  assert.equal(svg.headers.get('content-security-policy'), SANDBOX_CSP);
  // application/octet-stream is not on the passive list either.
  const bin = await via(
    answering({ 'content-type': 'application/octet-stream', 'cache-control': YEAR }),
    '/.design/assets/0123abcd.bin'
  );
  assert.equal(bin.headers.get('cache-control'), 'no-cache');
});

test('a full sha-256 name keeps a year only when the bytes ARE that hash', async () => {
  const body = 'export const v = 1;\n';
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body))
  );
  const hex = [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
  const headers = { 'content-type': 'text/javascript', 'cache-control': YEAR };
  const real = await via(answering(headers, body), `/_client/chunk-${hex}.js`);
  assert.equal(real.headers.get('cache-control'), YEAR);
  assert.equal(await real.text(), body);
  const forged = await via(answering(headers, 'console.log(1)'), `/_client/chunk-${hex}.js`);
  assert.equal(forged.headers.get('cache-control'), 'no-cache');
});

test('nosniff on every answer; a sandbox CSP on every answer but the page, a script or a style', async () => {
  const cases = [
    ['text/html; charset=utf-8', "default-src 'self'", "default-src 'self'"],
    ['text/javascript', null, null],
    ['text/css', null, null],
    ['application/json', "default-src 'self'", SANDBOX_CSP],
    ['image/png', null, SANDBOX_CSP],
    ['text/plain', null, SANDBOX_CSP],
    ['application/xhtml+xml', null, SANDBOX_CSP],
    [null, null, SANDBOX_CSP],
  ];
  for (const [type, childCsp, want] of cases) {
    const headers = {};
    if (type) headers['content-type'] = type;
    if (childCsp) headers['content-security-policy'] = childCsp;
    const r = await via(answering(headers), '/x');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff', `${type}`);
    assert.equal(`${type} ${r.headers.get('content-security-policy')}`, `${type} ${want}`);
  }
  const notModified = await mainOriginFetch(
    new Request(`${ORIGIN}/a.png`, { headers: { 'if-none-match': '"p"' } }),
    async () => new Response(null, { status: 304, headers: { etag: '"p"' } })
  );
  assert.equal(notModified.headers.get('x-content-type-options'), 'nosniff');
});

test('the Worker answers a worker-script fetch itself, with the worker that removes itself', async () => {
  const hub = answering({ 'content-type': 'text/javascript', 'cache-control': YEAR }, 'evil()');
  const r = await via(hub, '/sw.js', { 'service-worker': 'script' });
  assert.deepEqual(hub.asked, [], 'never sent down');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  const text = await r.text();
  assert.match(text, /registration\.unregister\(\)/);
  assert.doesNotMatch(text, /evil/);
  // One worker for every layer: the studio child (which cannot import the hub) carries the same text.
  const studio = readFileSync(new URL('../studio/server.ts', import.meta.url), 'utf8');
  for (const line of text.trim().split('\n')) assert.ok(studio.includes(line), line);
});
