// The AI key handout — feature-cloud-cell-agent-byok, Task 1.3.
//
// Real SQLite behind the D1 shape, the real schema, the real router for the
// "no public path" proof, and a CANARY key that must never appear anywhere
// but in `redeem`'s own return value.
//
// Regression pins (each goes red against the bug it names — see the hand-back):
//   - "a ticket redeems once" goes red against a stub that skips the used check;
//   - "a lost editor role stops the handout" goes red without the membership
//     re-check;
//   - the A-S5 matrix goes red when `topLevelPostGate` waves a request through.

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { accountCsrf } from './account-pages.mjs';
import { createAccount, createSession } from './accounts.mjs';
import {
  AiKeyHandout,
  agentKilled,
  handleSessionTicket,
  issueTicket,
  keyStatus,
  RATE,
  redeemTicket,
  STATUS_TTL_SEC,
  TICKET_TTL_MS,
} from './ai-key-handout.mjs';
import { putKey, removeKey } from './ai-keys.mjs';
import { d1FromSqlite } from './db.mjs';
import { topLevelPostGate } from './edge.mjs';
import { applySchema } from './migrate.mjs';
import { SCHEMA_SQL } from './schema.mjs';
import worker from './worker.mjs';

const CANARY = 'sk-ant-api03-HANDOUTCANARY0123456789abcdefghijklmnopqrstu-ZZ9Q';
const CANARY2 = 'sk-ant-api03-HANDOUTCANARYTWO9876543210zyxwvutsrqponmlkjihg-QQ7R';
const ORIGIN = 'https://cloud.test';
const MASTER = 'a-test-master-secret';
const TICKET_SECRET = 't'.repeat(48);
const kek = (fill) => btoa(String.fromCharCode(...new Uint8Array(32).fill(fill)));

let sqlite;
let env;
let ana; // owns the project
let eva; // Can-edit member
let vik; // Can-view member
let sam; // nobody

function captureConsole() {
  const lines = [];
  const saved = {};
  for (const level of ['log', 'info', 'warn', 'error', 'debug', 'trace']) {
    saved[level] = console[level];
    console[level] = (...args) =>
      lines.push(args.map((a) => (a instanceof Error ? `${a.stack}` : String(a))).join(' '));
  }
  return {
    lines,
    restore() {
      for (const [level, fn] of Object.entries(saved)) console[level] = fn;
    },
  };
}

beforeEach(async () => {
  sqlite = new DatabaseSync(':memory:');
  const DB = d1FromSqlite(sqlite);
  await applySchema(DB, SCHEMA_SQL);
  env = {
    DB,
    AI_KEYS_KEK: kek(7),
    AI_AGENT_TICKET_SECRET: TICKET_SECRET,
    CELL_SECRET_MASTER: MASTER,
  };
  ana = await createAccount(DB, { email: 'ana@example.com', name: 'Ana' });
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
  await putKey(env, ana.id, 'anthropic', CANARY);
  await putKey(env, eva.id, 'anthropic', CANARY2);
});

afterEach(() => {
  sqlite.close();
});

const NOW = 1_700_000_000_000;
const ticketRows = () => sqlite.prepare('SELECT * FROM ai_session_tickets').all();
const auditRows = () => sqlite.prepare('SELECT * FROM audit_log ORDER BY at, id').all();
const ticketFor = (who, extra = {}) =>
  issueTicket(env, {
    accountId: who.id,
    projectId: 'alligators',
    provider: 'anthropic',
    now: NOW,
    ...extra,
  });

// ---------------------------------------------------------------- the ticket

describe('redeem', () => {
  test('hands the key over once, with its version and the status TTL', async () => {
    const { ticket } = await ticketFor(ana);
    const out = await redeemTicket(env, ticket, { now: NOW + 1000 });
    assert.equal(out.ok, true);
    assert.equal(out.key, CANARY);
    assert.equal(out.provider, 'anthropic');
    assert.match(out.keyVersion, /^[0-9a-f]{16}$/);
    assert.equal(out.statusTtlSec, 60);
    assert.equal(STATUS_TTL_SEC, 60);
  });

  test('a ticket redeems ONCE: the second redemption is refused and gets no key', async () => {
    const { ticket } = await ticketFor(ana);
    assert.equal((await redeemTicket(env, ticket, { now: NOW + 1000 })).ok, true);
    const again = await redeemTicket(env, ticket, { now: NOW + 2000 });
    assert.deepEqual(again, { ok: false, reason: 'used' });
    assert.ok(!JSON.stringify(again).includes(CANARY));
  });

  test('two concurrent redemptions: exactly one gets the key', async () => {
    const { ticket } = await ticketFor(ana);
    const [a, b] = await Promise.all([
      redeemTicket(env, ticket, { now: NOW + 1000 }),
      redeemTicket(env, ticket, { now: NOW + 1000 }),
    ]);
    assert.equal([a, b].filter((r) => r.ok).length, 1);
  });

  test('a ticket lives at most two minutes, and not a millisecond longer', async () => {
    const issued = await ticketFor(ana);
    assert.ok(TICKET_TTL_MS <= 120_000);
    assert.ok(issued.expiresAt - NOW <= 120_000);
    const late = await redeemTicket(env, issued.ticket, { now: issued.expiresAt });
    assert.deepEqual(late, { ok: false, reason: 'expired' });
    // …and it was not burned by the late attempt: it is simply dead.
    assert.equal(ticketRows()[0].used_at, null);
  });

  test('a forged, tampered or foreign-signed ticket is refused', async () => {
    const { ticket } = await ticketFor(ana);
    const [head, sig] = ticket.split('.');
    // Flip the payload to name a different account (Eva): signature no longer matches.
    const body = JSON.parse(atob(head.slice(4).replace(/-/g, '+').replace(/_/g, '/')));
    body.a = eva.id;
    const forged = `mat_${btoa(JSON.stringify(body)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}.${sig}`;
    assert.equal((await redeemTicket(env, forged, { now: NOW })).reason, 'bad-signature');
    // Signed with another secret.
    const other = { ...env, AI_AGENT_TICKET_SECRET: 'x'.repeat(48) };
    assert.equal((await redeemTicket(other, ticket, { now: NOW })).reason, 'bad-signature');
    // Junk of every shape.
    for (const junk of [undefined, null, '', 'mat_', 'mat_a.b', `mat_${head.slice(4)}`, 42, {}]) {
      assert.equal((await redeemTicket(env, junk, { now: NOW })).ok, false);
    }
    // And no ticket secret at all: nothing verifies.
    const bare = { ...env, AI_AGENT_TICKET_SECRET: undefined };
    assert.equal((await redeemTicket(bare, ticket, { now: NOW })).reason, 'unavailable');
    assert.equal(
      (await redeemTicket({ ...env, AI_AGENT_TICKET_SECRET: 'short' }, ticket)).ok,
      false
    );
  });

  test('a validly signed id with no row behind it is worth nothing', async () => {
    const { ticket } = await ticketFor(ana);
    sqlite.prepare('DELETE FROM ai_session_tickets').run();
    assert.deepEqual(await redeemTicket(env, ticket, { now: NOW }), {
      ok: false,
      reason: 'unknown',
    });
  });

  test("the ticket binds the account: it never opens another account's key", async () => {
    // Eva's ticket yields Eva's key, never Ana's, whatever the project's owner holds.
    const { ticket } = await ticketFor(eva);
    const out = await redeemTicket(env, ticket, { now: NOW });
    assert.equal(out.key, CANARY2);
  });
});

describe('the membership re-check at redemption', () => {
  test('a lost editor role between issue and redeem stops the handout', async () => {
    const { ticket } = await ticketFor(eva);
    sqlite.prepare('DELETE FROM project_members WHERE account_id = ?').run(eva.id);
    const out = await redeemTicket(env, ticket, { now: NOW + 1000 });
    assert.deepEqual(out, { ok: false, reason: 'no-access' });
    assert.ok(!JSON.stringify(out).includes(CANARY2));
    const refused = auditRows().find((r) => r.action === 'ai-key.handout-refused');
    assert.equal(refused.reason, 'no-access');
  });

  test('a downgrade to Can view stops it; a Can-view member never gets a key', async () => {
    const { ticket } = await ticketFor(eva);
    sqlite.prepare("UPDATE project_members SET role = 'viewer' WHERE account_id = ?").run(eva.id);
    assert.equal((await redeemTicket(env, ticket, { now: NOW })).reason, 'no-access');
    // A ticket minted for a viewer by some bug in the issuer is still refused here.
    await putKey(env, vik.id, 'anthropic', CANARY2);
    const forgedForViewer = await ticketFor(vik);
    assert.equal(
      (await redeemTicket(env, forgedForViewer.ticket, { now: NOW })).reason,
      'no-access'
    );
  });

  test('a stranger, an unknown project and a purged project are all refused alike', async () => {
    await putKey(env, sam.id, 'anthropic', CANARY2);
    const stranger = await ticketFor(sam);
    assert.equal((await redeemTicket(env, stranger.ticket, { now: NOW })).reason, 'no-access');
    const ghost = await ticketFor(ana, { projectId: 'no-such-project' });
    assert.equal((await redeemTicket(env, ghost.ticket, { now: NOW })).reason, 'no-access');
    const live = await ticketFor(ana);
    sqlite.prepare("UPDATE projects SET state = 'purged' WHERE id = 'alligators'").run();
    assert.equal((await redeemTicket(env, live.ticket, { now: NOW })).reason, 'no-access');
  });

  test('a refused redemption still burns the ticket (no second try on a spent one)', async () => {
    const { ticket } = await ticketFor(eva);
    sqlite.prepare('DELETE FROM project_members WHERE account_id = ?').run(eva.id);
    await redeemTicket(env, ticket, { now: NOW });
    sqlite
      .prepare(
        "INSERT INTO project_members (project_id, account_id, role, added_at) VALUES ('alligators', ?, 'member', 1)"
      )
      .run(eva.id);
    assert.equal((await redeemTicket(env, ticket, { now: NOW })).reason, 'used');
  });

  test('no key on file: refused, not an empty string', async () => {
    await removeKey(env, eva.id, 'anthropic');
    const { ticket } = await ticketFor(eva);
    assert.deepEqual(await redeemTicket(env, ticket, { now: NOW }), {
      ok: false,
      reason: 'no-key',
    });
  });
});

describe('rate limit', () => {
  test('per account: the budget runs out for one person and not for another', async () => {
    let ok = 0;
    let limited = 0;
    for (let i = 0; i < RATE.redeem.limit + 3; i++) {
      const { ticket } = await ticketFor(ana);
      const out = await redeemTicket(env, ticket, { now: NOW + i });
      if (out.ok) ok++;
      else if (out.reason === 'rate-limited') limited++;
    }
    assert.equal(ok, RATE.redeem.limit);
    assert.equal(limited, 3);
    const { ticket } = await ticketFor(eva);
    assert.equal((await redeemTicket(env, ticket, { now: NOW + 50 })).ok, true);
    // …and the window rolls.
    const later = await ticketFor(ana, { now: NOW + 70_000 });
    assert.equal((await redeemTicket(env, later.ticket, { now: NOW + 70_001 })).ok, true);
  });

  test('a limiter that cannot be read refuses (fails closed)', async () => {
    const { ticket } = await ticketFor(ana);
    sqlite.exec('DROP TABLE rate_hits');
    assert.equal((await redeemTicket(env, ticket, { now: NOW })).ok, false);
  });
});

describe('kill switch', () => {
  test('redeem refuses, keyStatus says killed, and the ticket is left unspent', async () => {
    const { ticket } = await ticketFor(ana);
    const kv = (await redeemTicket(env, (await ticketFor(eva)).ticket, { now: NOW })).keyVersion;
    for (const flag of ['1', 'true', 'TRUE']) {
      const killed = { ...env, AI_AGENT_KILL: flag };
      assert.equal(agentKilled(killed), true);
      assert.deepEqual(await redeemTicket(killed, ticket, { now: NOW }), {
        ok: false,
        reason: 'killed',
      });
      assert.deepEqual(
        await keyStatus(killed, { account: eva.id, provider: 'anthropic', keyVersion: kv }),
        { status: 'killed' }
      );
    }
    for (const off of [undefined, '', '0', 'false', 'no']) {
      assert.equal(agentKilled({ ...env, AI_AGENT_KILL: off }), false);
    }
    assert.equal(ticketRows().find((r) => r.account_id === ana.id).used_at, null);
  });
});

describe('keyStatus', () => {
  async function handed(who, key) {
    const out = await redeemTicket(env, (await ticketFor(who)).ticket, { now: NOW });
    assert.equal(out.key, key);
    return out.keyVersion;
  }

  test('active while the key is the one that was handed out', async () => {
    const keyVersion = await handed(eva, CANARY2);
    assert.deepEqual(await keyStatus(env, { account: eva.id, provider: 'anthropic', keyVersion }), {
      status: 'active',
    });
    // With the project named, the editor role is re-checked too.
    assert.deepEqual(
      await keyStatus(env, {
        account: eva.id,
        provider: 'anthropic',
        keyVersion,
        project: 'alligators',
      }),
      { status: 'active' }
    );
  });

  test('replaced: a new key, even the same text, stops the old session', async () => {
    const keyVersion = await handed(eva, CANARY2);
    await putKey(env, eva.id, 'anthropic', CANARY2, { now: NOW }); // same text, new write
    assert.deepEqual(await keyStatus(env, { account: eva.id, provider: 'anthropic', keyVersion }), {
      status: 'replaced',
    });
  });

  test('removed: the row is gone; re-adding it is a NEW key, not the old one back', async () => {
    const keyVersion = await handed(eva, CANARY2);
    await removeKey(env, eva.id, 'anthropic');
    assert.deepEqual(await keyStatus(env, { account: eva.id, provider: 'anthropic', keyVersion }), {
      status: 'removed',
    });
    await putKey(env, eva.id, 'anthropic', CANARY2);
    assert.equal(
      (await keyStatus(env, { account: eva.id, provider: 'anthropic', keyVersion })).status,
      'replaced'
    );
  });

  test('revoked: the editor role went away (only when the project is named)', async () => {
    const keyVersion = await handed(eva, CANARY2);
    sqlite.prepare('DELETE FROM project_members WHERE account_id = ?').run(eva.id);
    assert.equal(
      (
        await keyStatus(env, {
          account: eva.id,
          provider: 'anthropic',
          keyVersion,
          project: 'alligators',
        })
      ).status,
      'revoked'
    );
  });

  test('never active by default: bad input and a broken store say unavailable', async () => {
    assert.equal((await keyStatus(env, {})).status, 'unavailable');
    assert.equal(
      (await keyStatus(env, { account: eva.id, provider: 'nope', keyVersion: 'x' })).status,
      'unavailable'
    );
    assert.equal((await keyStatus(env, undefined)).status, 'unavailable');
    sqlite.exec('DROP TABLE ai_keys');
    assert.equal(
      (await keyStatus(env, { account: eva.id, provider: 'anthropic', keyVersion: 'x' })).status,
      'unavailable'
    );
  });
});

// -------------------------------------------------------------- the canary

describe("the plaintext key appears nowhere but redeem()'s return value", () => {
  test('console, audit rows, tickets, rate rows, errors, HTTP bodies', async () => {
    const cap = captureConsole();
    const seen = [];
    try {
      const okTicket = await ticketFor(ana);
      const ok = await redeemTicket(env, okTicket.ticket, { now: NOW });
      assert.equal(ok.key, CANARY);
      seen.push(await redeemTicket(env, okTicket.ticket, { now: NOW })); // used
      seen.push(await redeemTicket(env, 'mat_junk.junk', { now: NOW }));
      seen.push(
        await keyStatus(env, { account: ana.id, provider: 'anthropic', keyVersion: ok.keyVersion })
      );
      // A refusal after the key was decryptable.
      const gone = await ticketFor(eva);
      sqlite.prepare('DELETE FROM project_members WHERE account_id = ?').run(eva.id);
      seen.push(await redeemTicket(env, gone.ticket, { now: NOW }));
      // A KEK that no longer opens the row: the error path closest to the key.
      const t3 = await ticketFor(ana);
      seen.push(
        await redeemTicket({ ...env, AI_KEYS_KEK: kek(9) }, t3.ticket, { now: NOW + 70_000 })
      );
      // The real router, every public door it has for this path.
      for (const path of ['/internal/ai-key', '/internal/ai-keys/redeem']) {
        const res = await worker.fetch(
          new Request(`${ORIGIN}${path}`, { method: 'POST', body: okTicket.ticket }),
          env
        );
        seen.push(await res.text());
      }
    } finally {
      cap.restore();
    }
    const everything = JSON.stringify({
      seen,
      logs: cap.lines,
      audit: auditRows(),
      tickets: ticketRows(),
      rate: sqlite.prepare('SELECT * FROM rate_hits').all(),
    });
    for (const needle of [CANARY, CANARY2, btoa(CANARY), CANARY.slice(10, 40), 'HANDOUTCANARY']) {
      assert.ok(!everything.includes(needle), `leaked: ${needle.slice(0, 12)}…`);
    }
    // The audit rows DO say provider + last4 — the part that is allowed.
    const handout = auditRows().find((r) => r.action === 'ai-key.handout');
    assert.deepEqual(JSON.parse(handout.detail).provider, 'anthropic');
    assert.equal(JSON.parse(handout.detail).last4, 'ZZ9Q');
    assert.equal(handout.actor, 'agent-worker');
  });
});

// ----------------------------------------------------------- the entrypoint

describe('the entrypoint class', () => {
  test('exactly redeem + keyStatus: no fetch, no helper to be reached over the binding', () => {
    assert.equal(typeof AiKeyHandout, 'function');
    assert.deepEqual(Object.getOwnPropertyNames(AiKeyHandout.prototype).sort(), [
      'constructor',
      'keyStatus',
      'redeem',
    ]);
    assert.equal(typeof AiKeyHandout.prototype.fetch, 'undefined');
  });

  test('works end to end through the class, as the binding would call it', async () => {
    const door = new AiKeyHandout({}, env);
    const { ticket } = await ticketFor(eva, { now: Date.now() });
    const out = await door.redeem(ticket);
    assert.equal(out.key, CANARY2);
    assert.equal((await door.redeem(ticket)).reason, 'used');
    assert.equal(
      (await door.keyStatus({ account: eva.id, provider: 'anthropic', keyVersion: out.keyVersion }))
        .status,
      'active'
    );
    assert.equal((await door.keyStatus()).status, 'unavailable');
  });
});

describe('no public path', () => {
  test('any /internal/ai-key* or similar path, any method, any credential: 404', async () => {
    const paths = [
      '/internal/ai-key',
      '/internal/ai-key/redeem',
      '/internal/ai-keys',
      `/internal/ai-keys?account=${ana.id}`,
      '/internal/ai-key/anthropic',
      '/internal/key-handout',
      '/internal/agent-key',
      '/ai-key',
      '/agent/key',
      '/agent/redeem',
    ];
    const cellSecret = await (await import('./cell-token.mjs')).deriveCellSecret(
      MASTER,
      'alligators'
    );
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
      for (const path of paths) {
        for (const headers of [
          {},
          { authorization: `Bearer ${cellSecret}` },
          { authorization: `Bearer ${MASTER}` },
        ]) {
          const res = await worker.fetch(
            new Request(`${ORIGIN}${path}`, {
              method,
              headers,
              body: method === 'GET' ? undefined : 'x',
            }),
            env
          );
          assert.equal(res.status, 404, `${method} ${path} -> ${res.status}`);
          assert.ok(!(await res.text()).includes(CANARY));
        }
      }
    }
  });
});

// --------------------------------------------- the ticket-issuing route (A-S5)

describe('POST /agent/session', () => {
  let session;
  let acct;

  beforeEach(async () => {
    session = (await createSession(env.DB, eva.id)).token;
    acct = { id: eva.id, email: eva.email };
  });

  const GOOD = {
    'sec-fetch-site': 'same-origin',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document',
    'content-type': 'application/x-www-form-urlencoded',
  };

  async function start({
    headers = {},
    fields = {},
    cookie = session,
    csrfOf = cookie,
    who = acct,
    method = 'POST',
  } = {}) {
    const csrf = await accountCsrf(csrfOf, MASTER);
    const body = new URLSearchParams({
      csrf,
      project: 'alligators',
      provider: 'anthropic',
      ...fields,
    });
    for (const k of Object.keys(fields)) if (fields[k] === null) body.delete(k);
    const req = new Request(`${ORIGIN}/agent/session`, {
      method,
      headers: {
        ...GOOD,
        ...(cookie ? { cookie: `__Host-maude_session=${cookie}` } : {}),
        ...headers,
      },
      body: method === 'GET' ? undefined : body.toString(),
    });
    return handleSessionTicket(req, env, { account: who, now: NOW });
  }

  test('a top-level, same-origin, CSRF-checked form post gets a ticket that redeems once', async () => {
    const res = await start();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const out = await res.json();
    assert.equal(out.project, 'alligators');
    assert.equal(out.provider, 'anthropic');
    assert.match(out.sessionId, /^ses_/);
    assert.ok(out.expiresAt - NOW <= 120_000);
    const row = ticketRows()[0];
    assert.equal(row.session_id, out.sessionId);
    assert.equal(row.account_id, eva.id);
    const issued = auditRows().find((r) => r.action === 'ai-session.ticket');
    assert.equal(issued.account_id, eva.id);
    assert.ok(!issued.detail.includes(out.ticket), 'the ticket itself is never an audit row');
    const redeemed = await redeemTicket(env, out.ticket, { now: NOW + 1000 });
    assert.equal(redeemed.key, CANARY2);
    assert.equal((await redeemTicket(env, out.ticket, { now: NOW + 2000 })).reason, 'used');
  });

  test('B-1: the signed ticket names the account e-mail, so the cell can bind it to the person signed in', async () => {
    const claimsOf = (t) =>
      JSON.parse(Buffer.from(t.slice(4, t.indexOf('.')), 'base64url').toString());
    const out = await (await start()).json();
    assert.equal(claimsOf(out.ticket).e, eva.email.trim().toLowerCase());
    // the e-mail is part of the SIGNED payload: swapping it breaks the signature
    const [payload, sig] = out.ticket.slice(4).split('.');
    const forged = Buffer.from(
      JSON.stringify({ ...claimsOf(out.ticket), e: 'mallory@example.com' })
    ).toString('base64url');
    assert.notEqual(forged, payload);
    const swapped = await redeemTicket(env, `mat_${forged}.${sig}`, { now: NOW + 1000 });
    assert.equal(swapped.ok, false);
    assert.equal(swapped.reason, 'bad-signature');
    // an account with no usable address cannot get a ticket the cell could bind
    const noMail = await start({ who: { ...eva, email: '' } });
    assert.equal(noMail.status, 503);
    assert.equal((await noMail.json()).ticket, undefined);
  });

  test('A-S5: nothing but a top-level same-origin navigation can start a session', async () => {
    const refused = [
      // a canvas on ANY tenant's origin: same-site, never same-origin
      ['sibling tenant canvas (same-site)', { 'sec-fetch-site': 'same-site' }],
      ['another site', { 'sec-fetch-site': 'cross-site' }],
      ['typed URL / bookmark', { 'sec-fetch-site': 'none' }],
      [
        'canvas posting as a tenant origin',
        { origin: 'https://alligators.cloud.maude.sh', 'sec-fetch-site': 'same-site' },
      ],
      ['iframe, even from our own origin', { 'sec-fetch-dest': 'iframe' }],
      ['embed / object', { 'sec-fetch-dest': 'embed' }],
      ['fetch / XHR from a script', { 'sec-fetch-mode': 'cors' }],
      ['same-origin fetch', { 'sec-fetch-mode': 'same-origin' }],
      ['a tenant Origin on an otherwise clean request', { origin: 'https://evil.cloud.maude.sh' }],
      ['text/plain (no preflight) body', { 'content-type': 'text/plain' }],
      ['multipart body', { 'content-type': 'multipart/form-data; boundary=x' }],
    ];
    for (const [name, headers] of refused) {
      const res = await start({ headers });
      assert.ok([400, 403].includes(res.status), `${name}: ${res.status}`);
      assert.equal((await res.json()).ticket, undefined, name);
    }
    // No Fetch-Metadata at all (a non-browser client): refused, unlike sameSiteGate.
    const bare = await handleSessionTicket(
      new Request(`${ORIGIN}/agent/session`, {
        method: 'POST',
        headers: { 'content-type': GOOD['content-type'] },
        body: new URLSearchParams({
          csrf: await accountCsrf(session, MASTER),
          project: 'alligators',
          provider: 'anthropic',
        }).toString(),
      }),
      env,
      { account: acct, now: NOW }
    );
    assert.equal(bare.status, 403);
    for (const drop of ['sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest']) {
      const headers = { ...GOOD };
      delete headers[drop];
      const res = await handleSessionTicket(
        new Request(`${ORIGIN}/agent/session`, {
          method: 'POST',
          headers,
          body: new URLSearchParams({
            csrf: await accountCsrf(session, MASTER),
            project: 'alligators',
            provider: 'anthropic',
          }).toString(),
        }),
        env,
        { account: acct, now: NOW }
      );
      assert.equal(res.status, 403, `missing ${drop}`);
    }
    assert.equal(ticketRows().length, 0, 'a refused request must not leave a ticket behind');
  });

  test('A-S5: a missing, empty or foreign-session CSRF field is refused', async () => {
    assert.equal((await start({ fields: { csrf: null } })).status, 403);
    assert.equal((await start({ fields: { csrf: '' } })).status, 403);
    assert.equal((await start({ fields: { csrf: 'x'.repeat(32) } })).status, 403);
    // Another session's token (e.g. a victim's token read cross-origin is impossible, but guess-proof anyway).
    const other = (await createSession(env.DB, ana.id)).token;
    assert.equal((await start({ csrfOf: other })).status, 403);
    // No session secret configured: fails closed.
    const noMaster = { ...env, CELL_SECRET_MASTER: undefined };
    const req = new Request(`${ORIGIN}/agent/session`, {
      method: 'POST',
      headers: { ...GOOD, cookie: `__Host-maude_session=${session}` },
      body: new URLSearchParams({
        csrf: await accountCsrf(session, MASTER),
        project: 'alligators',
        provider: 'anthropic',
      }).toString(),
    });
    assert.equal(
      (await handleSessionTicket(req, noMaster, { account: acct, now: NOW })).status,
      403
    );
    assert.equal(ticketRows().length, 0);
  });

  test('refuses GET, signed-out, a non-editor, an unknown project, a missing key; not our path is null', async () => {
    assert.equal((await start({ method: 'GET' })).status, 405);
    assert.equal((await start({ who: null })).status, 401);
    const viewer = (await createSession(env.DB, vik.id)).token;
    await putKey(env, vik.id, 'anthropic', CANARY2);
    assert.equal(
      (await start({ cookie: viewer, who: { id: vik.id, email: vik.email } })).status,
      403
    );
    assert.equal((await start({ fields: { project: 'no-such' } })).status, 403);
    assert.equal((await start({ fields: { project: 'A/../b' } })).status, 400);
    assert.equal((await start({ fields: { provider: 'openai' } })).status, 409); // no OpenAI key on file
    assert.equal((await start({ fields: { provider: 'mistral' } })).status, 400);
    const nokey = (await createSession(env.DB, sam.id)).token;
    assert.equal(
      (await start({ cookie: nokey, who: { id: sam.id, email: sam.email } })).status,
      403
    );
    assert.equal(
      await handleSessionTicket(new Request(`${ORIGIN}/agent/other`, { method: 'POST' }), env, {
        account: acct,
      }),
      null
    );
    assert.equal(ticketRows().length, 0);
  });

  test('unavailable without the ticket secret, the KEK, or with the kill switch thrown', async () => {
    for (const broken of [
      { ...env, AI_AGENT_TICKET_SECRET: undefined },
      { ...env, AI_KEYS_KEK: undefined },
      { ...env, AI_AGENT_KILL: '1' },
    ]) {
      const saved = env;
      env = broken;
      const res = await start();
      env = saved;
      assert.equal(res.status, 503);
    }
    assert.equal(ticketRows().length, 0);
  });

  test('rate limited per account', async () => {
    let last;
    for (let i = 0; i < RATE.ticket.limit + 1; i++) last = await start();
    assert.equal(last.status, 429);
    assert.equal(ticketRows().length, RATE.ticket.limit);
  });
});

describe('topLevelPostGate', () => {
  const req = (h) => new Request(`${ORIGIN}/x`, { method: 'POST', headers: h });
  test('names the header that failed, or null', () => {
    assert.equal(
      topLevelPostGate(
        req({
          'sec-fetch-site': 'same-origin',
          'sec-fetch-mode': 'navigate',
          'sec-fetch-dest': 'document',
        })
      ),
      null
    );
    assert.equal(topLevelPostGate(req({})), 'sec-fetch-site');
    assert.equal(topLevelPostGate(req({ 'sec-fetch-site': 'same-site' })), 'sec-fetch-site');
    assert.equal(
      topLevelPostGate(req({ 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' })),
      'sec-fetch-mode'
    );
    assert.equal(
      topLevelPostGate(
        req({
          'sec-fetch-site': 'same-origin',
          'sec-fetch-mode': 'navigate',
          'sec-fetch-dest': 'iframe',
        })
      ),
      'sec-fetch-dest'
    );
  });
});

describe('migration', () => {
  test('ai_session_tickets exists and only admits a known provider', () => {
    assert.throws(() =>
      sqlite
        .prepare(
          "INSERT INTO ai_session_tickets (id, account_id, project_id, provider, session_id, issued_at, expires_at) VALUES ('t', ?, 'p', 'mistral', 's', 1, 2)"
        )
        .run(ana.id)
    );
  });
});
