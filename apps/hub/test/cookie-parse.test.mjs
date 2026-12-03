// G-D2 S2 (2026-12-03) — the hub reads cookie names byte-exactly. Every reader used to `.trim()`
// the name, and JS `trim()` strips U+00A0, U+2000–200A, U+FEFF… A sibling origin can set a cookie
// whose name is `\u00a0maude_studio` (or, once the studio cookie is `__Host-`, `\u00a0__Host-…`:
// an unprefixed name to the browser, so `Domain=` is allowed), and the trimming parser read it
// back as the real one ("Cookie Chaos"). Only SP/HTAB is stripped; a non-token name is ignored.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { cookieValue } from '../src/browser-auth.mjs';
import { RETURN_COOKIE, takeReturnTo } from '../src/return-to.mjs';

const req = (cookie) => ({ headers: { cookie }, method: 'GET', url: '/' });

test('a Unicode-whitespace-prefixed name is a different, unread cookie', () => {
  assert.equal(cookieValue(req('\u00a0maude_studio=evil'), 'maude_studio'), null);
  assert.equal(cookieValue(req('\ufeffmaude_studio=evil'), 'maude_studio'), null);
  assert.equal(
    cookieValue(req('\u00a0maude_studio=evil; maude_studio=good'), 'maude_studio'),
    'good'
  );
  // latin-1 bytes reach a Node request as these code points; the same for the multi-byte ones
  assert.equal(cookieValue(req('â\u0080\u0080maude_studio=evil'), 'maude_studio'), null);
});

test('SP/HTAB around a pair is still the separator; values are still decoded', () => {
  assert.equal(cookieValue(req('a=1;  maude_studio=x%20y ;\tb=2'), 'maude_studio'), 'x y');
  assert.equal(cookieValue(req('maude_studio=%E0'), 'maude_studio'), null);
  assert.equal(cookieValue(req('f g=1'), 'f g'), null);
});

test('the return cookie: a whitespace-named copy is no duplicate', () => {
  const encoded = Buffer.from('ui/A.tsx', 'utf8').toString('base64url');
  const headers = {};
  const response = {
    getHeader: (k) => headers[k.toLowerCase()],
    setHeader: (k, v) => {
      headers[k.toLowerCase()] = v;
    },
  };
  const target = takeReturnTo(
    req(`\u00a0${RETURN_COOKIE}=${encoded}; ${RETURN_COOKIE}=${encoded}`),
    response
  );
  assert.equal(target, '/?open=ui/A.tsx', 'the one real return cookie is read');
  // alone, the whitespace-named copy is no return address (the default `/`)
  assert.equal(takeReturnTo(req(`\u00a0${RETURN_COOKIE}=${encoded}`), response), '/');
});
