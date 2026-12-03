// The control-plane hand-off for the cloud cell's AI — feature-cloud-cell-agent-byok, Task 2.5.
//
// Real SQLite behind the D1 shape and the real schema. What each test pins:
//   - the ticket goes back to the cell in the URL FRAGMENT, never the query (goes red if the Location is
//     built with `?`);
//   - `return` must be exactly the project's own cell origin (goes red against a prefix/suffix match or one
//     that trusts the string);
//   - the gate of `POST /agent/session` is unchanged: a non-top-level or CSRF-less post gets no redirect.

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { accountCsrf } from './account-pages.mjs';
import { createAccount, createSession } from './accounts.mjs';
import { handleAgentStartPage } from './agent-start-page.mjs';
import { agentReturnOrigin, handleSessionTicket, redeemTicket } from './ai-key-handout.mjs';
import { putKey } from './ai-keys.mjs';
import { d1FromSqlite } from './db.mjs';
import { applySchema } from './migrate.mjs';
import { SCHEMA_SQL } from './schema.mjs';
import worker from './worker.mjs';

const ORIGIN = 'https://cloud.test';
const CELL = 'https://alligators.cloud.maude.sh';
const MASTER = 'a-test-master-secret';
const KEY = 'sk-ant-api03-STARTPAGECANARY0123456789abcdefghijklmnopqrstu-ZZ9Q';
const kek = (fill) => btoa(String.fromCharCode(...new Uint8Array(32).fill(fill)));
const NOW = 1_700_000_000_000;

let sqlite;
let env;
let eva; // Can-edit member
let vik; // Can-view member
let sam; // no key
let evaSession;

beforeEach(async () => {
  sqlite = new DatabaseSync(':memory:');
  const DB = d1FromSqlite(sqlite);
  await applySchema(DB, SCHEMA_SQL);
  env = {
    DB,
    AI_KEYS_KEK: kek(7),
    AI_AGENT_TICKET_SECRET: 't'.repeat(48),
    CELL_SECRET_MASTER: MASTER,
  };
  const ana = await createAccount(DB, { email: 'ana@example.com', name: 'Ana' });
  eva = await createAccount(DB, { email: 'eva@example.com', name: 'Eva' });
  vik = await createAccount(DB, { email: 'vik@example.com', name: 'Vik' });
  sam = await createAccount(DB, { email: 'sam@example.com', name: 'Sam' });
  sqlite
    .prepare(
      "INSERT INTO projects (id, account_id, name, state, state_since, created_at) VALUES ('alligators', ?, 'Alligators', 'active', 1, 1)"
    )
    .run(ana.id);
  const member = sqlite.prepare(
    "INSERT INTO project_members (project_id, account_id, role, added_at) VALUES ('alligators', ?, ?, 1)"
  );
  member.run(eva.id, 'member');
  member.run(vik.id, 'viewer');
  member.run(sam.id, 'member');
  await putKey(env, eva.id, 'anthropic', KEY);
  await putKey(env, vik.id, 'anthropic', KEY);
  evaSession = (await createSession(env.DB, eva.id)).token;
});

afterEach(() => sqlite.close());

const who = (a) => ({ id: a.id, email: a.email });
const startUrl = (q = {}) =>
  `${ORIGIN}/agent/start?${new URLSearchParams({ project: 'alligators', provider: 'anthropic', return: CELL, ...q })}`;
const get = (url, account, e = env) =>
  handleAgentStartPage(
    new Request(url, { headers: { cookie: `__Host-maude_session=${evaSession}` } }),
    e,
    {
      account,
      now: NOW,
    }
  );

describe('agentReturnOrigin', () => {
  test('accepts exactly the project cell origin', () => {
    assert.equal(agentReturnOrigin({}, 'alligators', CELL), CELL);
    assert.equal(agentReturnOrigin({}, 'alligators', `${CELL}/`), CELL);
    assert.equal(
      agentReturnOrigin({ CELL_ZONE: 'cells.test' }, 'alligators', 'https://alligators.cells.test'),
      'https://alligators.cells.test'
    );
  });

  test('refuses everything else', () => {
    const bad = [
      'https://evil.example',
      'https://evil.example/',
      'http://alligators.cloud.maude.sh',
      'https://other.cloud.maude.sh', // another project's cell
      'https://alligators.cloud.maude.sh.evil.example',
      'https://evilalligators.cloud.maude.sh',
      'https://alligators.cloud.maude.sh:8443',
      'https://alligators.cloud.maude.sh/c/board',
      'https://alligators.cloud.maude.sh/?x=1',
      'https://alligators.cloud.maude.sh/#x',
      'https://user@alligators.cloud.maude.sh',
      'https://evil.example\\@alligators.cloud.maude.sh',
      'https://canvas-alligators.cloud.maude.sh',
      '//alligators.cloud.maude.sh',
      'alligators.cloud.maude.sh',
      '',
      'javascript:alert(1)',
    ];
    for (const ret of bad) assert.equal(agentReturnOrigin({}, 'alligators', ret), null, ret);
    assert.equal(agentReturnOrigin({}, 'Bad/Id', CELL), null);
    assert.equal(agentReturnOrigin({}, 'alligators', undefined), null);
  });
});

describe('GET /agent/start', () => {
  test('is not ours for any other path', async () => {
    assert.equal(
      await handleAgentStartPage(new Request(`${ORIGIN}/agent/other`), env, { account: who(eva) }),
      null
    );
  });

  test('signed out: sent to sign in and back', async () => {
    const res = await get(startUrl(), null);
    assert.equal(res.status, 303);
    const next = new URL(res.headers.get('location'), ORIGIN).searchParams.get('next');
    assert.ok(next.startsWith('/agent/start?'));
  });

  test('renders one Start button: a top-level CSRF form to /agent/session, with a CSP that names only this cell', async () => {
    const res = await get(startUrl(), who(eva));
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /<form method="post" action="\/agent\/session"/);
    assert.equal(html.match(/<button type="submit"/g).length, 1);
    const csrf = await accountCsrf(evaSession, MASTER);
    assert.ok(html.includes(`name="csrf" value="${csrf}"`));
    assert.ok(html.includes(`name="return" value="${CELL}"`));
    const csp = res.headers.get('content-security-policy');
    assert.match(csp, new RegExp(`form-action 'self' ${CELL.replace(/\./g, '\\.')};`));
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.ok(!html.includes(KEY));
  });

  test('a return that is not the project cell is a dead link, not a redirect target', async () => {
    for (const ret of ['https://evil.example', 'https://other.cloud.maude.sh', '']) {
      const res = await get(startUrl({ return: ret }), who(eva));
      assert.equal(res.status, 400, ret);
      assert.ok(!(await res.text()).includes('name="return"'));
    }
    assert.equal((await get(startUrl({ project: 'A/../b' }), who(eva))).status, 400);
    assert.equal((await get(startUrl({ provider: 'mistral' }), who(eva))).status, 400);
  });

  test('no key saved: says so and links to AI keys, with no Start button', async () => {
    const res = await get(startUrl(), who(sam));
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Add your Anthropic key first/);
    assert.match(html, /href="\/account\/ai-keys"/);
    assert.ok(!html.includes('action="/agent/session"'));
  });

  test('a viewer cannot start; the kill switch and a missing KEK say unavailable', async () => {
    assert.equal((await get(startUrl(), who(vik))).status, 403);
    assert.equal((await get(startUrl(), who(eva), { ...env, AI_AGENT_KILL: '1' })).status, 503);
    assert.equal((await get(startUrl(), who(eva), { ...env, AI_KEYS_KEK: undefined })).status, 503);
  });

  test('a notice code is shown as our own words; unknown codes are ignored', async () => {
    const html = await (await get(startUrl({ notice: 'rate-limited' }), who(eva))).text();
    assert.match(html, /a lot of starts/);
    const other = await (
      await get(startUrl({ notice: '<script>alert(1)</script>' }), who(eva))
    ).text();
    assert.ok(!other.includes('<script>alert'));
    assert.ok(!other.includes('role="alert"'));
  });

  test('is reachable through the worker', async () => {
    const res = await worker.fetch(
      new Request(startUrl(), { headers: { cookie: `__Host-maude_session=${evaSession}` } }),
      env
    );
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Start the AI/);
  });
});

describe('POST /agent/session in hand-off mode', () => {
  const GOOD = {
    'sec-fetch-site': 'same-origin',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document',
    'content-type': 'application/x-www-form-urlencoded',
  };

  async function post({ fields = {}, headers = {}, who: a = eva, cookie } = {}) {
    const token = cookie ?? evaSession;
    const body = new URLSearchParams({
      csrf: await accountCsrf(token, MASTER),
      project: 'alligators',
      provider: 'anthropic',
      return: CELL,
      ...fields,
    });
    for (const k of Object.keys(fields)) if (fields[k] === null) body.delete(k);
    return handleSessionTicket(
      new Request(`${ORIGIN}/agent/session`, {
        method: 'POST',
        headers: { ...GOOD, cookie: `__Host-maude_session=${token}`, ...headers },
        body: body.toString(),
      }),
      env,
      { account: who(a), now: NOW }
    );
  }

  test('a good post is a 303 to the cell with the ticket in the FRAGMENT, never the query', async () => {
    const res = await post();
    assert.equal(res.status, 303);
    const loc = res.headers.get('location');
    const u = new URL(loc);
    assert.equal(u.origin, CELL);
    assert.equal(u.pathname, '/');
    assert.equal(u.search, '', 'nothing in the query');
    const frag = new URLSearchParams(u.hash.slice(1));
    const ticket = frag.get('agent-ticket');
    assert.match(ticket, /^mat_/);
    assert.equal(frag.get('agent-provider'), 'anthropic');
    assert.ok(!loc.split('#')[0].includes(ticket), 'the ticket is not before the #');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    // and it is a real, single-use ticket for Eva
    const redeemed = await redeemTicket(env, ticket, { now: NOW + 1000 });
    assert.equal(redeemed.ok, true);
    assert.equal(redeemed.key, KEY);
    assert.equal((await redeemTicket(env, ticket, { now: NOW + 2000 })).reason, 'used');
  });

  test('a return that is not this project cell is refused: no ticket, no redirect', async () => {
    for (const ret of ['https://evil.example', 'https://other.cloud.maude.sh', `${CELL}/x`, '']) {
      const res = await post({ fields: { return: ret } });
      assert.equal(res.status, 400, ret);
      assert.equal(res.headers.get('location'), null);
    }
    assert.equal(sqlite.prepare('SELECT * FROM ai_session_tickets').all().length, 0);
  });

  test('the gate is unchanged: a non-top-level or CSRF-less post gets no redirect', async () => {
    for (const headers of [
      { 'sec-fetch-site': 'same-site' },
      { 'sec-fetch-dest': 'iframe' },
      { 'sec-fetch-mode': 'cors' },
    ]) {
      const res = await post({ headers });
      assert.equal(res.status, 403);
      assert.equal(res.headers.get('location'), null);
    }
    assert.equal((await post({ fields: { csrf: null } })).status, 403);
    assert.equal((await post({ fields: { csrf: 'x'.repeat(32) } })).status, 403);
    assert.equal(sqlite.prepare('SELECT * FROM ai_session_tickets').all().length, 0);
  });

  test('a refusal after the gate goes back to the Start page with a fixed code', async () => {
    const noKey = (await createSession(env.DB, sam.id)).token;
    const res = await post({ who: sam, cookie: noKey });
    assert.equal(res.status, 303);
    const loc = new URL(res.headers.get('location'), ORIGIN);
    assert.equal(loc.pathname, '/agent/start');
    assert.equal(loc.searchParams.get('notice'), 'no-key');
    assert.equal(loc.searchParams.get('return'), CELL);
    assert.equal(loc.origin, ORIGIN);
    const viewer = (await createSession(env.DB, vik.id)).token;
    const v = await post({ who: vik, cookie: viewer });
    assert.equal(
      new URL(v.headers.get('location'), ORIGIN).searchParams.get('notice'),
      'no-access'
    );
  });

  test('without `return` the JSON answer of Task 1.3 is unchanged', async () => {
    const res = await post({ fields: { return: null } });
    assert.equal(res.status, 200);
    assert.match((await res.json()).ticket, /^mat_/);
  });
});
