// No cloud AI in a project with a canvas-only audience — the control plane's half (DDR-253 amendment,
// 2026-12-02, owner answer "Off with link guests"). The cell sees only guests who are signed in; this half
// sees the ones who COULD be: a canvas grant, a live canvas link, an open canvas invitation.
//
// Real SQLite behind the D1 shape and the real schema. Every refusal is a fixed word (`link-guests`).

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { accountCsrf } from './account-pages.mjs';
import { createAccount, createSession } from './accounts.mjs';
import { hasCanvasAudience } from './agent-audience.mjs';
import { handleAgentStartPage } from './agent-start-page.mjs';
import { handleSessionTicket, issueTicket, keyStatus, redeemTicket } from './ai-key-handout.mjs';
import { putKey } from './ai-keys.mjs';
import { d1FromSqlite } from './db.mjs';
import { applySchema } from './migrate.mjs';
import { SCHEMA_SQL } from './schema.mjs';

const ORIGIN = 'https://cloud.test';
const CELL = 'https://alligators.cloud.maude.sh';
const MASTER = 'a-test-master-secret';
const KEY = 'sk-ant-api03-LINKGUESTSCANARY0123456789abcdefghijklmnopqrstu-ZZ9Q';
const kek = (fill) => btoa(String.fromCharCode(...new Uint8Array(32).fill(fill)));
const NOW = 1_700_000_000_000;
const CANVAS = 'ui/Poster.tsx';

let sqlite;
let env;
let ana;
let eva;
let sam; // a guest, never a member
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
  ana = await createAccount(DB, { email: 'ana@example.com', name: 'Ana' });
  eva = await createAccount(DB, { email: 'eva@example.com', name: 'Eva' });
  sam = await createAccount(DB, { email: 'sam@example.com', name: 'Sam' });
  sqlite
    .prepare(
      "INSERT INTO projects (id, account_id, name, state, state_since, created_at) VALUES ('alligators', ?, 'Alligators', 'active', 1, 1)"
    )
    .run(ana.id);
  sqlite
    .prepare(
      "INSERT INTO project_members (project_id, account_id, role, added_at) VALUES ('alligators', ?, 'member', 1)"
    )
    .run(eva.id);
  await putKey(env, eva.id, 'anthropic', KEY);
  evaSession = (await createSession(env.DB, eva.id)).token;
});

afterEach(() => sqlite.close());

const grant = (account, canvas = CANVAS) =>
  sqlite
    .prepare(
      "INSERT INTO canvas_grants (project_id, account_id, canvas_path, role, source, granted_at) VALUES ('alligators', ?, ?, 'viewer', 'invite', 1)"
    )
    .run(account.id, canvas);
const link = (over = {}) => {
  const row = {
    id: 'lnk_0123456789abcdef',
    canvas: CANVAS,
    role: 'viewer',
    who: 'anyone',
    expires: null,
    revoked: null,
    ...over,
  };
  sqlite
    .prepare(
      `INSERT INTO share_links (id, project_id, canvas_path, role, who, secret_hash, created_by, created_at, expires_at, revoked_at)
       VALUES (?, 'alligators', ?, ?, ?, 'x', ?, 1, ?, ?)`
    )
    .run(row.id, row.canvas, row.role, row.who, ana.id, row.expires, row.revoked);
};
const invite = (over = {}) => {
  const row = {
    id: 'inv1',
    canvas: CANVAS,
    expires: NOW + 86_400_000,
    redeemed: null,
    revoked: null,
    ...over,
  };
  sqlite
    .prepare(
      `INSERT INTO project_invites (id, project_id, email, role, created_at, expires_at, redeemed_at, revoked_at, canvas_path)
       VALUES (?, 'alligators', 'new@example.com', 'viewer', 1, ?, ?, ?, ?)`
    )
    .run(row.id, row.expires, row.redeemed, row.revoked, row.canvas);
};
const audience = () => hasCanvasAudience(env, 'alligators', { now: NOW });

describe('hasCanvasAudience', () => {
  test('a project with only its owner and members has none', async () => {
    assert.equal(await audience(), false);
  });

  test('a canvas grant held by somebody off the project is one; a member’s own grant is not', async () => {
    grant(eva);
    assert.equal(await audience(), false, 'a member reads the whole project already');
    grant(sam);
    assert.equal(await audience(), true);
  });

  test('a live canvas link is one, a team link, a project-wide link, an off link and an expired one are not', async () => {
    link({ who: 'team' });
    assert.equal(await audience(), false, 'a team link grants nothing');
    sqlite.prepare('DELETE FROM share_links').run();
    link({ canvas: null });
    assert.equal(await audience(), false, 'a project-wide link gives a project role, not a canvas');
    sqlite.prepare('DELETE FROM share_links').run();
    link({ revoked: NOW - 1 });
    assert.equal(await audience(), false);
    sqlite.prepare('DELETE FROM share_links').run();
    link({ expires: NOW - 1 });
    assert.equal(await audience(), false);
    sqlite.prepare('DELETE FROM share_links').run();
    link({ expires: NOW + 1000 });
    assert.equal(await audience(), true);
  });

  test('an open canvas invitation is one; used, revoked, expired and project-wide ones are not', async () => {
    invite({ redeemed: NOW - 5 });
    invite({ id: 'inv2', revoked: NOW - 5 });
    invite({ id: 'inv3', expires: NOW - 1 });
    invite({ id: 'inv4', canvas: null });
    assert.equal(await audience(), false);
    invite({ id: 'inv5' });
    assert.equal(await audience(), true);
  });

  test('fail closed: a database that cannot answer, or a bad project id, counts as an audience', async () => {
    sqlite.exec('DROP TABLE share_links');
    assert.equal(await audience(), true);
    assert.equal(await hasCanvasAudience(env, 'Bad/Id'), true);
    assert.equal(await hasCanvasAudience({ DB: null }, 'alligators'), true);
  });
});

describe('the AI start is refused while there is a canvas audience', () => {
  const GOOD = {
    'sec-fetch-site': 'same-origin',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document',
    'content-type': 'application/x-www-form-urlencoded',
  };
  async function post(fields = {}) {
    const csrf = await accountCsrf(evaSession, MASTER);
    const body = new URLSearchParams({
      csrf,
      project: 'alligators',
      provider: 'anthropic',
      ...fields,
    });
    return handleSessionTicket(
      new Request(`${ORIGIN}/agent/session`, {
        method: 'POST',
        headers: { ...GOOD, cookie: `__Host-maude_session=${evaSession}` },
        body: body.toString(),
      }),
      env,
      { account: { id: eva.id, email: eva.email }, now: NOW }
    );
  }
  const tickets = () => sqlite.prepare('SELECT * FROM ai_session_tickets').all();

  test('with none, a ticket is issued (the baseline this test breaks)', async () => {
    assert.equal((await post()).status, 200);
  });

  test('with a guest, no ticket is minted: 409 `link-guests`', async () => {
    grant(sam);
    const res = await post();
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { error: 'link-guests' });
    assert.equal(tickets().length, 0);
  });

  test('from the Start page the person goes back to it with the fixed notice', async () => {
    link();
    const res = await post({ return: CELL });
    assert.equal(res.status, 303);
    const to = new URL(res.headers.get('location'), ORIGIN);
    assert.equal(to.pathname, '/agent/start');
    assert.equal(to.searchParams.get('notice'), 'link-guests');
    assert.equal(tickets().length, 0);
  });

  test('a ticket issued before the guest came is not redeemable: the key never leaves', async () => {
    const { ticket } = await issueTicket(env, {
      accountId: eva.id,
      projectId: 'alligators',
      provider: 'anthropic',
      email: eva.email,
      now: NOW,
    });
    grant(sam);
    const out = await redeemTicket(env, ticket, { now: NOW + 1000 });
    assert.deepEqual(out, { ok: false, reason: 'link-guests' });
    assert.ok(!JSON.stringify(out).includes(KEY));
  });

  test('a session that is running is told to stop at its next status check', async () => {
    const out = await redeemTicket(
      env,
      (
        await issueTicket(env, {
          accountId: eva.id,
          projectId: 'alligators',
          provider: 'anthropic',
          now: NOW,
        })
      ).ticket,
      { now: NOW }
    );
    const q = {
      account: eva.id,
      provider: 'anthropic',
      keyVersion: out.keyVersion,
      project: 'alligators',
    };
    assert.deepEqual(await keyStatus(env, q, { now: NOW }), { status: 'active' });
    link();
    assert.deepEqual(await keyStatus(env, q, { now: NOW }), { status: 'link-guests' });
  });
});

describe('the Start page says it before the person presses anything', () => {
  const url = `${ORIGIN}/agent/start?${new URLSearchParams({ project: 'alligators', provider: 'anthropic', return: CELL })}`;
  const get = (u) =>
    handleAgentStartPage(
      new Request(u, { headers: { cookie: `__Host-maude_session=${evaSession}` } }),
      env,
      {
        account: { id: eva.id, email: eva.email },
        now: NOW,
      }
    );

  test('a notice code from a refusal reads in plain words', async () => {
    const html = await (await get(`${url}&notice=link-guests`)).text();
    assert.match(html, /shared by link/);
  });

  test('with a guest in the project, no Start button is offered at all', async () => {
    assert.match(await (await get(url)).text(), /agent-start-form/);
    grant(sam);
    const res = await get(url);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.doesNotMatch(html, /agent-start-form/);
    assert.match(html, /shared by link/);
    assert.match(html, /desktop app/);
  });
});
