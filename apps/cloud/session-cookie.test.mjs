// 2026-12-03 G-D2 S2 + defender S6 — the control-plane session cookie is `__Host-maude_session`,
// read byte-exactly.
//
//   - Hard cut-over: the legacy `maude_session` is never read (a sibling origin can toss one with
//     `Domain=cloud.maude.sh`; a `__Host-` cookie it cannot set) and is cleared on the response.
//   - The parser compares names byte-exactly. JS `trim()` strips U+00A0 and U+2000–200A, so a
//     tossed ` __Host-maude_session` (a leading Unicode space: the browser treats it as an
//     unprefixed, Domain-settable name) used to read back as the real one ("Cookie Chaos").
//   - A request carrying `__Host-maude_session` twice is refused 401 + clear. Duplicates of any
//     other name are ignored, so a toss of two legacy cookies is no sign-out lever (S6).

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { cookieValue, cookieValues, parseCookieHeader } from './cookies.mjs';
import { d1FromSqlite } from './db.mjs';
import { applySchema } from './migrate.mjs';
import { SCHEMA_SQL } from './schema.mjs';
import worker from './worker.mjs';

const PASSWORD = 'a-long-enough-password';

async function freshEnv() {
  const sqlite = new DatabaseSync(':memory:');
  const DB = d1FromSqlite(sqlite);
  await applySchema(DB, SCHEMA_SQL);
  return { DB, GRANT_SIGNING_SECRET: 'grant-secret' };
}

async function signup(env) {
  const res = await worker.fetch(
    new Request('https://cloud.test/auth/signup', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        email: 'alice@example.com',
        password: PASSWORD,
        disclosure: 'yes',
      }).toString(),
    }),
    env
  );
  return res;
}

const who = async (env, cookie) => {
  const res = await worker.fetch(
    new Request('https://cloud.test/auth/session', { headers: { cookie } }),
    env
  );
  const body = await res.json().catch(() => ({}));
  return { res, email: body?.account?.email ?? null };
};

test('sign-in sets __Host-maude_session: host-only, Path=/, Secure', async () => {
  const env = await freshEnv();
  const res = await signup(env);
  const set = res.headers.get('set-cookie') ?? '';
  assert.match(set, /(?:^|, )__Host-maude_session=[^;]+; Path=\/; /);
  assert.match(set, /; Secure/);
  assert.doesNotMatch(set, /Domain=/i);
  assert.doesNotMatch(set, /(?:^|, )maude_session=[^;]/, 'no legacy session is ever minted');
});

test('the legacy maude_session is not read, and the answer clears it', async () => {
  const env = await freshEnv();
  const token = /__Host-maude_session=([^;]+)/.exec(
    (await signup(env)).headers.get('set-cookie')
  )?.[1];
  assert.ok(token);
  assert.equal((await who(env, `__Host-maude_session=${token}`)).email, 'alice@example.com');
  const legacy = await who(env, `maude_session=${token}`);
  assert.equal(legacy.email, null, 'a legacy-named cookie is no session');
  const cleared = legacy.res.headers.get('set-cookie') ?? '';
  assert.match(cleared, /(?:^|, )maude_session=; Path=\/; Max-Age=0/);
});

test('two tossed legacy cookies do not sign the person out (S6)', async () => {
  const env = await freshEnv();
  const token = /__Host-maude_session=([^;]+)/.exec(
    (await signup(env)).headers.get('set-cookie')
  )?.[1];
  const r = await who(env, `maude_session=a; maude_session=b; __Host-maude_session=${token}`);
  assert.equal(r.res.status, 200);
  assert.equal(r.email, 'alice@example.com');
});

test('__Host-maude_session twice is refused 401 and cleared', async () => {
  const env = await freshEnv();
  const token = /__Host-maude_session=([^;]+)/.exec(
    (await signup(env)).headers.get('set-cookie')
  )?.[1];
  const r = await who(env, `__Host-maude_session=${token}; __Host-maude_session=${token}`);
  assert.equal(r.res.status, 401);
  assert.equal(r.email, null);
  assert.match(r.res.headers.get('set-cookie') ?? '', /__Host-maude_session=; Path=\/; Max-Age=0/);
});

test('a U+00A0-prefixed __Host-maude_session is a different, ignored cookie — not a duplicate', async () => {
  const env = await freshEnv();
  const token = /__Host-maude_session=([^;]+)/.exec(
    (await signup(env)).headers.get('set-cookie')
  )?.[1];
  // latin-1 survives a Request header (a ByteString), so the attack bytes reach the parser
  const r = await who(env, `\u00a0__Host-maude_session=evil; __Host-maude_session=${token}`);
  assert.equal(r.res.status, 200, 'no duplicate, no lockout');
  assert.equal(r.email, 'alice@example.com');
  const alone = await who(env, `\u00a0__Host-maude_session=${token}`);
  assert.equal(alone.email, null, 'the whitespace-named cookie is never read as the session');
});

test('parser: names compare byte-exactly; only SP/HTAB is stripped; non-token names are ignored', () => {
  const h = 'a=1;  b=2 ;\tc=3; \u00a0d=4; \u2000e=5; f g=6; =7; h; __Host-x=8';
  assert.deepEqual(parseCookieHeader(h), [
    ['a', '1'],
    ['b', '2'],
    ['c', '3'],
    ['__Host-x', '8'],
  ]);
  const req = new Request('https://cloud.test/', { headers: { cookie: 'n=1; n=2; \u00a0n=3' } });
  assert.deepEqual(cookieValues(req, 'n'), ['1', '2']);
  assert.equal(cookieValue(req, 'n'), '1');
  assert.equal(cookieValue(req, 'm'), null);
});
