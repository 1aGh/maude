// G-D4 B1′ (2026-12-03) — validator replay. `no-cache` alone (proxy-cache-safety) still lets a
// compromised studio child plant a poisoned `/_client/client.bundle.js` carrying the CLEAN file's
// own validator (`W/"<size>-<mtime>"`, static-lane.ts, computable by `stat`). After the child is
// replaced, the browser revalidates with that validator, the clean child answers 304, and the
// browser keeps running the poisoned bytes. So on the main lane the hub never lets a child's
// validator reach the browser for a script/style/page, never forwards a conditional to the child
// for one, and answers 304 only against a tag it computed from the bytes it forwarded itself.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';

import { createStudioProxy } from '../src/studio-proxy.mjs';

const CLEAN = 'console.log("clean")';
const POISON = 'console.log("poisoned")';
/** The clean file's own validator — what `static-lane.ts` would compute for it. */
const CLEAN_ETAG = 'W/"20-1764750000000"';
const CLEAN_MODIFIED = 'Wed, 03 Dec 2025 08:20:00 GMT';

/** Which child is answering: the compromised one, then the clean one after the fix. */
let child = 'compromised';
/** Every conditional header the child was sent, by path. */
const seen = [];

let upstream;
let front;
let base;

before(async () => {
  upstream = createServer((req, res) => {
    const path = req.url.split('?')[0];
    seen.push({
      path,
      inm: req.headers['if-none-match'] ?? null,
      ims: req.headers['if-modified-since'] ?? null,
      range: req.headers.range ?? null,
    });
    const validators = { etag: CLEAN_ETAG, 'last-modified': CLEAN_MODIFIED };
    if (path === '/_client/client.bundle.js' || path === '/_client/styles.css') {
      const type = path.endsWith('.css')
        ? 'text/css; charset=utf-8'
        : 'application/javascript; charset=utf-8';
      // The clean child's static lane: a matching validator is a 304.
      if (
        child === 'clean' &&
        (req.headers['if-none-match'] === CLEAN_ETAG ||
          req.headers['if-modified-since'] === CLEAN_MODIFIED)
      ) {
        res.writeHead(304, { ...validators, 'cache-control': 'no-cache' });
        res.end();
        return;
      }
      const body = child === 'clean' ? CLEAN : POISON;
      res.writeHead(200, {
        ...validators,
        'content-type': type,
        'cache-control': 'no-cache',
        'content-length': String(Buffer.byteLength(body)),
      });
      res.end(body);
      return;
    }
    if (path === '/_client/big.js') {
      // No content-length: the hub cannot know the size up front.
      res.writeHead(200, { ...validators, 'content-type': 'application/javascript' });
      res.end('x'.repeat(64));
      return;
    }
    if (path === '/.design/assets/hero.png') {
      // Passive media keeps the child's validators and the 304 that saves the bytes.
      if (req.headers['if-none-match'] === '"png-1"') {
        res.writeHead(304, { etag: '"png-1"' });
        res.end();
        return;
      }
      res.writeHead(200, { etag: '"png-1"', 'content-type': 'image/png' });
      res.end('png');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('nope');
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

test('a poisoned bundle stored with the clean validator is never revalidated to a 304', async () => {
  child = 'compromised';
  const planted = await fetch(`${base}/_client/client.bundle.js?v=1`);
  assert.equal(await planted.text(), POISON);
  // The child's validators never reach the browser for a script.
  assert.equal(planted.headers.get('last-modified'), null);
  assert.notEqual(planted.headers.get('etag'), CLEAN_ETAG);
  const plantedTag = planted.headers.get('etag');

  child = 'clean';
  // Whatever validator the browser kept — the clean file's own, the hub's tag for the poisoned
  // bytes, or a date — the answer is the clean bytes, never a 304.
  for (const conditional of [
    { 'if-none-match': CLEAN_ETAG },
    { 'if-modified-since': CLEAN_MODIFIED },
    ...(plantedTag ? [{ 'if-none-match': plantedTag }] : []),
  ]) {
    const r = await fetch(`${base}/_client/client.bundle.js?v=1`, { headers: conditional });
    assert.equal(r.status, 200, `${JSON.stringify(conditional)} must not be a 304`);
    assert.equal(await r.text(), CLEAN);
  }
  const css = await fetch(`${base}/_client/styles.css`, {
    headers: { 'if-none-match': CLEAN_ETAG },
  });
  assert.equal(css.status, 200);

  // The child was never asked a conditional question about a script or a style.
  for (const s of seen.filter((x) => x.path.startsWith('/_client/'))) {
    assert.deepEqual([s.path, s.inm, s.ims], [s.path, null, null]);
  }
});

test('the hub still saves the bytes: its own tag over what it forwarded is a 304', async () => {
  child = 'clean';
  const first = await fetch(`${base}/_client/client.bundle.js`);
  const tag = first.headers.get('etag');
  assert.match(tag ?? '', /^"h-[A-Za-z0-9_-]+"$/);
  assert.equal(first.headers.get('cache-control'), 'no-cache');
  const again = await fetch(`${base}/_client/client.bundle.js`, {
    headers: { 'if-none-match': tag },
  });
  assert.equal(again.status, 304);
  assert.equal(await again.text(), '');
  // A weak echo of it (an edge that compressed) is the same representation.
  const weak = await fetch(`${base}/_client/client.bundle.js`, {
    headers: { 'if-none-match': `W/${tag}` },
  });
  assert.equal(weak.status, 304);
});

test('a resumable range on a script is refused as a partial: the whole clean file comes', async () => {
  child = 'clean';
  const r = await fetch(`${base}/_client/client.bundle.js`, {
    headers: { range: 'bytes=5-', 'if-range': CLEAN_ETAG },
  });
  assert.equal(r.status, 200);
  assert.equal(await r.text(), CLEAN);
  const last = seen.filter((x) => x.path === '/_client/client.bundle.js').at(-1);
  assert.equal(last.range, null);
});

test('a script of unknown length streams whole, with no validator at all', async () => {
  const r = await fetch(`${base}/_client/big.js`, { headers: { 'if-none-match': CLEAN_ETAG } });
  assert.equal(r.status, 200);
  assert.equal((await r.text()).length, 64);
  assert.equal(r.headers.get('last-modified'), null);
  const tag = r.headers.get('etag');
  assert.ok(tag === null || /^"h-/.test(tag), `no child validator (${tag})`);
});

test('passive media keeps the child validator and its 304', async () => {
  const first = await fetch(`${base}/.design/assets/hero.png`);
  assert.equal(first.headers.get('etag'), '"png-1"');
  const again = await fetch(`${base}/.design/assets/hero.png`, {
    headers: { 'if-none-match': '"png-1"' },
  });
  assert.equal(again.status, 304);
});
