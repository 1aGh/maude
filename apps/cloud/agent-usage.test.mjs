// Cloud agent ceilings, control-plane half — feature-cloud-cell-agent-byok, Task 2.6.
//
// Real SQLite behind the D1 shape and the real schema, the real redeem and ticket route. Pins:
//   - the hour counter opens at redeem, closes on the agent Worker's report with OUR seconds, and
//     is one number per person across projects;
//   - the hidden fair-use soft stop refuses new starts with the outage word, never a quota, and
//     tells the owner once;
//   - the per-account switch refuses at the ticket route and at redeem, and ends a live session
//     through `keyStatus`;
//   - a wrong key cannot start sessions in a loop (A-N1);
//   - the analytics payload carries counts and enums only (a canary key, ticket and path never appear);
//   - `AgentUsage` is one method and no fetch, and `AiKeyHandout` is still two.

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { accountCsrf } from './account-pages.mjs';
import { createAccount, createSession } from './accounts.mjs';
import {
  AgentUsage,
  agentsEnabledFor,
  agentUsageReport,
  BAD_KEY,
  closeSession,
  FAIR_USE_SECONDS,
  MAX_SESSION_SECONDS,
  monthOf,
  outcomeOf,
  setAccountAgentsEnabled,
  startRefusal,
  usedSeconds,
} from './agent-usage.mjs';
import {
  AiKeyHandout,
  handleSessionTicket,
  issueTicket,
  keyStatus,
  redeemTicket,
} from './ai-key-handout.mjs';
import { putKey } from './ai-keys.mjs';
import { d1FromSqlite } from './db.mjs';
import { AGENT_OUTCOMES, EVENTS, validateEvent } from './events.mjs';
import { applySchema } from './migrate.mjs';
import { SCHEMA_SQL } from './schema.mjs';

const CANARY = 'sk-ant-api03-USAGECANARY0123456789abcdefghijklmnopqrstuvwx-ZZ9Q';
const ORIGIN = 'https://cloud.test';
const MASTER = 'a-test-master-secret';
const TICKET_SECRET = 't'.repeat(48);
const kek = (fill) => btoa(String.fromCharCode(...new Uint8Array(32).fill(fill)));
const NOW = Date.UTC(2026, 11, 10, 12, 0, 0); // 2026-12-10 12:00 UTC
const HOUR = 3_600_000;

let sqlite;
let env;
let written;
let eva; // Can-edit member of two projects, has an Anthropic key
let ana; // owns both

beforeEach(async () => {
  sqlite = new DatabaseSync(':memory:');
  const DB = d1FromSqlite(sqlite);
  await applySchema(DB, SCHEMA_SQL);
  written = [];
  env = {
    DB,
    AI_KEYS_KEK: kek(7),
    AI_AGENT_TICKET_SECRET: TICKET_SECRET,
    CELL_SECRET_MASTER: MASTER,
    EVENTS: { writeDataPoint: (dp) => written.push(dp) },
  };
  ana = await createAccount(DB, { email: 'ana@example.com', name: 'Ana' });
  eva = await createAccount(DB, { email: 'eva@example.com', name: 'Eva' });
  for (const id of ['alligators', 'beavers']) {
    sqlite
      .prepare(
        `INSERT INTO projects (id, account_id, name, state, state_since, created_at) VALUES (?, ?, ?, 'active', 1, 1)`
      )
      .run(id, ana.id, id);
    sqlite
      .prepare(
        "INSERT INTO project_members (project_id, account_id, role, added_at) VALUES (?, ?, 'member', 1)"
      )
      .run(id, eva.id);
  }
  await putKey(env, eva.id, 'anthropic', CANARY);
});

afterEach(() => sqlite.close());

const rows = (sql, ...args) => sqlite.prepare(sql).all(...args);
const auditActions = () => rows('SELECT action, detail FROM audit_log').map((r) => r.action);

/** Issue + redeem one session; returns `{ sessionId, out }`. */
async function begin({ project = 'alligators', at = NOW, who = eva } = {}) {
  const { ticket, sessionId } = await issueTicket(env, {
    accountId: who.id,
    projectId: project,
    provider: 'anthropic',
    now: at,
  });
  const out = await redeemTicket(env, ticket, { now: at + 1000 });
  return { sessionId, ticket, out, startedAt: at + 1000 };
}

const setUsed = (account, seconds, at = NOW) =>
  sqlite
    .prepare(
      `INSERT INTO agent_usage (account_id, month, seconds, sessions) VALUES (?, ?, ?, 1)
       ON CONFLICT (account_id, month) DO UPDATE SET seconds = excluded.seconds`
    )
    .run(account.id, monthOf(at), seconds);

// ------------------------------------------------------------------- migration

describe('the schema', () => {
  test('the three tables exist and the migration is idempotent', async () => {
    await applySchema(env.DB, SCHEMA_SQL);
    for (const t of ['agent_sessions', 'agent_usage', 'agent_account_flags']) {
      assert.equal(rows(`SELECT name FROM sqlite_master WHERE name = ?`, t).length, 1, t);
    }
    assert.equal(rows('SELECT version FROM schema_migrations WHERE version = 27').length, 1);
  });
});

// ------------------------------------------------------------------- the counter

describe('the hour counter', () => {
  test('a redeem opens a session row and counts a session; the hour count is one number across projects', async () => {
    const a = await begin({ project: 'alligators' });
    const b = await begin({ project: 'beavers', at: NOW + 10_000 });
    assert.equal(a.out.ok, true);
    assert.equal(b.out.ok, true);
    const usage = rows('SELECT * FROM agent_usage WHERE account_id = ?', eva.id);
    assert.equal(usage.length, 1, 'one bucket per person per month, not per project');
    assert.equal(usage[0].sessions, 2);
    await closeSession(
      env,
      { sessionId: a.sessionId, reason: 'stopped' },
      { now: a.startedAt + HOUR }
    );
    await closeSession(
      env,
      { sessionId: b.sessionId, reason: 'idle' },
      { now: b.startedAt + 2 * HOUR }
    );
    assert.equal(rows('SELECT seconds FROM agent_usage')[0].seconds, 3 * 3600);
  });

  test('the seconds are OURS: a report cannot claim fewer, and a long one is clamped to a session lifetime', async () => {
    const a = await begin();
    const r = await closeSession(
      env,
      { sessionId: a.sessionId, reason: 'stopped', seconds: 1, turns: 3 },
      { now: NOW + 40 * HOUR }
    );
    assert.equal(
      r.seconds,
      MAX_SESSION_SECONDS,
      'clamped to 4 h + grace, not 40 h, not the claimed 1 s'
    );
  });

  test('a second report of the same session changes nothing', async () => {
    const a = await begin();
    await closeSession(
      env,
      { sessionId: a.sessionId, reason: 'stopped' },
      { now: a.startedAt + HOUR }
    );
    await closeSession(
      env,
      { sessionId: a.sessionId, reason: 'idle' },
      { now: a.startedAt + 3 * HOUR }
    );
    assert.equal(rows('SELECT seconds FROM agent_usage')[0].seconds, 3600);
    assert.equal(rows('SELECT end_reason FROM agent_sessions')[0].end_reason, 'stopped');
  });

  test('unknown or malformed reports are refused with a fixed word', async () => {
    assert.deepEqual(await closeSession(env, { sessionId: 'ses_neverissued0000' }), {
      ok: false,
      reason: 'unknown',
    });
    assert.deepEqual(await closeSession(env, { sessionId: "x'; DROP TABLE accounts;--" }), {
      ok: false,
      reason: 'bad-request',
    });
    assert.equal(rows('SELECT name FROM sqlite_master WHERE name = ?', 'accounts').length, 1);
  });

  test('sessions still open count toward the month (two at once are two sessions of hours)', async () => {
    await begin({ project: 'alligators' });
    await begin({ project: 'beavers' });
    const used = await usedSeconds(env, eva.id, { now: NOW + 2 * HOUR });
    assert.ok(used >= 2 * 2 * 3600 - 10, `two sessions open for ~2 h each: ${used}`);
  });

  test('an end report that never came is swept at the lifetime ceiling, not held against the person forever', async () => {
    const a = await begin();
    // 3 days later the Worker never reported. The next start for this account sweeps it.
    const later = NOW + 72 * HOUR;
    assert.equal(await startRefusal(env, eva.id, { now: later }), null);
    const row = rows('SELECT * FROM agent_sessions WHERE session_id = ?', a.sessionId)[0];
    assert.equal(row.end_reason, 'swept');
    assert.equal(row.seconds, MAX_SESSION_SECONDS);
  });
});

// ----------------------------------------------------------------- the soft stop

describe('the hidden fair-use cap', () => {
  test('at the cap a new start is refused with the OUTAGE word at redeem, and the ticket stays unburnt', async () => {
    setUsed(eva, FAIR_USE_SECONDS);
    const { ticket, out } = await begin();
    assert.deepEqual(out, { ok: false, reason: 'unavailable' });
    assert.equal(rows('SELECT used_at FROM ai_session_tickets')[0].used_at, null);
    assert.ok(!JSON.stringify(out).includes(CANARY));
    assert.equal(
      rows('SELECT * FROM agent_sessions').length,
      0,
      'no row opens for a refused start'
    );
    // the person is not told a number: nothing in the answer says hours, quota, limit or cap
    assert.doesNotMatch(JSON.stringify(out), /hour|quota|limit|cap/i);
    assert.ok(ticket);
  });

  test('just under the cap still starts', async () => {
    setUsed(eva, FAIR_USE_SECONDS - 1);
    assert.equal((await begin()).out.ok, true);
  });

  test('the ticket route answers 503 `unavailable`, same as an outage, and mints nothing', async () => {
    setUsed(eva, FAIR_USE_SECONDS);
    const res = await ticketRoute();
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: 'unavailable' });
    assert.equal(rows('SELECT * FROM ai_session_tickets').length, 0);
  });

  test('a session already running is not cut by the cap (a SOFT stop): keyStatus stays active', async () => {
    const a = await begin();
    setUsed(eva, FAIR_USE_SECONDS + 5);
    const q = {
      account: eva.id,
      provider: 'anthropic',
      keyVersion: a.out.keyVersion,
      project: 'alligators',
    };
    assert.deepEqual(await keyStatus(env, q, { now: NOW + 5000 }), { status: 'active' });
  });

  test('the owner is alerted ONCE per person per month: an audit row, one log line, one count', async () => {
    setUsed(eva, FAIR_USE_SECONDS + 100);
    const warns = [];
    const saved = console.warn;
    console.warn = (...a) => warns.push(a.join(' '));
    try {
      await begin();
      await begin({ at: NOW + 60_000 });
    } finally {
      console.warn = saved;
    }
    assert.equal(auditActions().filter((a) => a === 'ai-agent.fair-use-cap').length, 1);
    assert.equal(warns.filter((w) => w.includes('fair-use cap')).length, 1);
    assert.equal(written.filter((d) => d.indexes[0] === 'agent_fair_use_cap').length, 1);
    assert.ok(!warns.join('\n').includes(CANARY));
    // next month: counted afresh, starts again
    assert.equal(await startRefusal(env, eva.id, { now: NOW + 40 * 24 * HOUR }), null);
  });

  test('a session that ends over the cap raises the alert too', async () => {
    const a = await begin();
    setUsed(eva, FAIR_USE_SECONDS - 60);
    await closeSession(env, { sessionId: a.sessionId, reason: 'stopped' }, { now: NOW + HOUR });
    assert.equal(auditActions().filter((x) => x === 'ai-agent.fair-use-cap').length, 1);
  });

  test('it is per person: another account is unaffected', async () => {
    setUsed(eva, FAIR_USE_SECONDS);
    assert.equal(await startRefusal(env, ana.id, { now: NOW }), null);
  });
});

// ----------------------------------------------------------- per-account switch

describe('agentsEnabled per account', () => {
  test('default on; a switched-off account is refused at redeem (`disabled`), unburnt, and the switch is audited', async () => {
    assert.equal(await agentsEnabledFor(env, eva.id), true);
    await setAccountAgentsEnabled(env, eva.id, false, { actor: 'operator:michal', now: NOW });
    assert.equal(await agentsEnabledFor(env, eva.id), false);
    assert.ok(auditActions().includes('ai-agent.account-disabled'));
    const { ticket, out } = await begin();
    assert.deepEqual(out, { ok: false, reason: 'disabled' });
    assert.equal(rows('SELECT used_at FROM ai_session_tickets')[0].used_at, null);
    // switching back on makes the SAME ticket work: nothing was spent
    await setAccountAgentsEnabled(env, eva.id, true, { actor: 'operator:michal', now: NOW });
    assert.equal((await redeemTicket(env, ticket, { now: NOW + 2000 })).ok, true);
  });

  test('the ticket route refuses a switched-off account with 403 `disabled`', async () => {
    await setAccountAgentsEnabled(env, eva.id, false, { actor: 'operator:michal', now: NOW });
    const res = await ticketRoute();
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), { error: 'disabled' });
  });

  test('a LIVE session of a switched-off account is ended by keyStatus (`disabled`)', async () => {
    const a = await begin();
    const q = {
      account: eva.id,
      provider: 'anthropic',
      keyVersion: a.out.keyVersion,
      project: 'alligators',
    };
    assert.equal((await keyStatus(env, q, { now: NOW + 2000 })).status, 'active');
    await setAccountAgentsEnabled(env, eva.id, false, {
      actor: 'operator:michal',
      now: NOW + 3000,
    });
    assert.deepEqual(await keyStatus(env, q, { now: NOW + 4000 }), { status: 'disabled' });
  });

  test('turning one account off leaves another on; the global kill switch still wins over a switched-on account', async () => {
    await setAccountAgentsEnabled(env, ana.id, false, { actor: 'operator:michal', now: NOW });
    assert.equal(await agentsEnabledFor(env, eva.id), true);
    env.AI_AGENT_KILL = '1';
    assert.deepEqual(await keyStatus(env, { account: eva.id, provider: 'anthropic' }), {
      status: 'killed',
    });
  });

  test('an unreadable switch fails closed', async () => {
    const broken = {
      DB: {
        prepare: () => {
          throw new Error('d1 down');
        },
      },
    };
    assert.equal(await agentsEnabledFor(broken, eva.id), false);
  });

  test('an operator must be named', async () => {
    await assert.rejects(() => setAccountAgentsEnabled(env, eva.id, false, {}), /operator/);
  });
});

// ------------------------------------------------------------ bad-key limiter

describe('A-N1: repeated starts with a bad key are rate-limited', () => {
  async function badKeySession(at) {
    const a = await begin({ at });
    assert.equal(a.out.ok, true, `session at ${at} should have started`);
    await closeSession(env, { sessionId: a.sessionId, reason: 'key-rejected' }, { now: at + 5000 });
  }

  test('three provider-rejected keys inside the window pause new starts; the answer is `rate-limited`', async () => {
    for (let i = 0; i < BAD_KEY.limit; i++) await badKeySession(NOW + i * 60_000);
    const at = NOW + BAD_KEY.limit * 60_000 + 10_000;
    const { out } = await begin({ at });
    assert.deepEqual(out, { ok: false, reason: 'rate-limited' });
    const res = await ticketRoute({ at });
    assert.equal(res.status, 429);
    assert.deepEqual(await res.json(), { error: 'rate-limited' });
  });

  test('two bad keys do not pause anything', async () => {
    for (let i = 0; i < BAD_KEY.limit - 1; i++) await badKeySession(NOW + i * 60_000);
    assert.equal((await begin({ at: NOW + 5 * 60_000 })).out.ok, true);
  });

  test('the pause lifts when the window passes', async () => {
    for (let i = 0; i < BAD_KEY.limit; i++) await badKeySession(NOW + i * 60_000);
    const later = NOW + BAD_KEY.windowMs + BAD_KEY.limit * 60_000 + 60_000;
    assert.equal((await begin({ at: later })).out.ok, true);
  });

  test('an ordinary session end is never a strike', async () => {
    for (let i = 0; i < 6; i++) {
      const a = await begin({ at: NOW + i * 60_000 });
      await closeSession(
        env,
        { sessionId: a.sessionId, reason: 'idle' },
        { now: NOW + i * 60_000 + 5000 }
      );
    }
    assert.equal(await startRefusal(env, eva.id, { now: NOW + 10 * 60_000 }), null);
  });

  test('strikes are per account', async () => {
    for (let i = 0; i < BAD_KEY.limit; i++) await badKeySession(NOW + i * 60_000);
    assert.equal(await startRefusal(env, ana.id, { now: NOW + 5 * 60_000 }), null);
  });
});

// ----------------------------------------------------------------- analytics

describe('analytics: counts only', () => {
  test('a closed session writes ONE datapoint of enums and numbers; no key, ticket, token or path anywhere', async () => {
    const a = await begin();
    // the Worker could be hostile or confused: free text in every field it sends
    await closeSession(
      env,
      {
        sessionId: a.sessionId,
        reason: `idle ${CANARY} /home/eva/secret.tsx`,
        turns: 4,
        refusals: { 'rate-limited': 2, 'token-ceiling': 1, [CANARY]: 9, '../../etc/passwd': 3 },
        tokensEst: 123456,
        prompt: 'draw my secret client logo',
        ticket: a.ticket,
      },
      { now: a.startedAt + HOUR }
    );
    const dps = written.filter((d) => d.indexes[0] === 'agent_session');
    assert.equal(dps.length, 1);
    const dp = dps[0];
    const text = JSON.stringify(dp);
    for (const secret of [CANARY, a.ticket, 'secret', 'passwd', 'client logo', '/home/']) {
      assert.ok(!text.includes(secret), `leaked ${secret}`);
    }
    assert.deepEqual(dp.blobs, [eva.id, 'alligators', 'anthropic', 'other']);
    assert.deepEqual(dp.doubles, [3600, 4, 2, 1, 123456]);
    // every datapoint of every agent event validates against the closed vocabulary
    for (const name of ['agent_session', 'agent_refused', 'agent_fair_use_cap']) {
      assert.ok(EVENTS[name], name);
      for (const [k, allowed] of Object.entries(EVENTS[name].props)) {
        assert.ok(Array.isArray(allowed) && allowed.length > 0, `${name}.${k} is not a closed set`);
      }
    }
  });

  test('refusals by reason are counted when a start is refused', async () => {
    setUsed(eva, FAIR_USE_SECONDS);
    await begin();
    await setAccountAgentsEnabled(env, ana.id, false, { actor: 'operator:michal', now: NOW });
    const refused = written.filter((d) => d.indexes[0] === 'agent_refused').map((d) => d.blobs[2]);
    assert.deepEqual(refused, ['fair-use']);
    await begin({ who: ana }).catch(() => {});
  });

  test('outcomes are a closed set: an unknown reason is `other`, a known one passes', () => {
    assert.equal(outcomeOf('idle'), 'idle');
    assert.equal(outcomeOf('turn-timeout'), 'turn-timeout');
    assert.equal(outcomeOf('key-disabled'), 'key-disabled');
    assert.equal(outcomeOf('whatever-new'), 'other');
    assert.equal(outcomeOf(undefined), 'other');
    assert.equal(outcomeOf({ x: 1 }), 'other');
    assert.ok(AGENT_OUTCOMES.includes('other'));
    assert.equal(
      validateEvent({
        name: 'agent_session',
        accountId: 'acct_abc',
        props: { provider: 'anthropic', outcome: 'idle' },
      }).ok,
      true
    );
    assert.equal(
      validateEvent({
        name: 'agent_session',
        accountId: 'acct_abc',
        props: { provider: 'anthropic', outcome: 'free text from a person' },
      }).ok,
      false
    );
  });
});

// --------------------------------------------------------------------- the view

describe('the owner view', () => {
  test('lists who used how many agent-hours this month, who is over the cap, and who is switched off', async () => {
    setUsed(eva, FAIR_USE_SECONDS + 3600);
    await setAccountAgentsEnabled(env, eva.id, false, { actor: 'operator:michal', now: NOW });
    const report = await agentUsageReport(env, { now: NOW });
    assert.equal(report.month, '2026-12');
    assert.equal(report.capHours, 200);
    const row = report.accounts.find((r) => r.accountId === eva.id);
    assert.equal(row.hours, 201);
    assert.equal(row.overCap, true);
    assert.equal(row.enabled, false);
    assert.equal(row.email, 'eva@example.com');
    assert.ok(!JSON.stringify(report).includes(CANARY));
  });
});

// ----------------------------------------------------------------- entrypoints

describe('the service-binding surfaces', () => {
  const methods = (cls) =>
    Object.getOwnPropertyNames(cls.prototype).filter((n) => n !== 'constructor');

  test('AgentUsage is ONE method and no fetch; AiKeyHandout is still exactly two and no fetch', () => {
    assert.deepEqual(methods(AgentUsage), ['sessionStop']);
    assert.deepEqual(methods(AiKeyHandout).sort(), ['keyStatus', 'redeem']);
  });

  test('sessionStop closes through the same path', async () => {
    const a = await begin();
    const ep = new AgentUsage({ waitUntil: () => {} }, env);
    const r = await ep.sessionStop({ sessionId: a.sessionId, reason: 'lifetime' });
    assert.equal(r.ok, true);
    assert.equal(rows('SELECT end_reason FROM agent_sessions')[0].end_reason, 'lifetime');
    assert.deepEqual(await ep.sessionStop(undefined), { ok: false, reason: 'bad-request' });
  });
});

// ---------------------------------------------------------------- the route

async function ticketRoute({ at = NOW } = {}) {
  const cookie = (await createSession(env.DB, eva.id)).token;
  const csrf = await accountCsrf(cookie, MASTER);
  const req = new Request(`${ORIGIN}/agent/session`, {
    method: 'POST',
    headers: {
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'document',
      'content-type': 'application/x-www-form-urlencoded',
      cookie: `__Host-maude_session=${cookie}`,
    },
    body: new URLSearchParams({ csrf, project: 'alligators', provider: 'anthropic' }).toString(),
  });
  return handleSessionTicket(req, env, { account: { id: eva.id, email: eva.email }, now: at });
}
