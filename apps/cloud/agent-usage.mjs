// Cloud agent ceilings, the hidden fair-use counter and the per-account switch —
// feature-cloud-cell-agent-byok, Task 2.6 (DDR-253 §6; S1 D-S12, A-N1).
//
// WHAT LIVES HERE (the control plane's half of "ceilings"; the other half is
// `apps/agent/session-core.mjs`, which stops a session on its own clocks):
//
//   1. THE HOUR COUNTER. One row per person per month across every project
//      (`agent_usage`), fed by the session's own lifecycle: the row OPENS when
//      the key is handed out (`openSession`, called by `redeemTicket`, which is
//      by construction the one place a session starts) and CLOSES when the
//      agent Worker reports the end (`AgentUsage.sessionStop`). The seconds are
//      computed HERE from `started_at`, never taken from the reporter, and are
//      clamped to a session's maximum lifetime, so a lying or crashed reporter
//      can neither inflate nor erase a person's hours. A session whose end was
//      never reported (the Worker was redeployed, an object was lost) is swept
//      at its maximum lifetime the next time the account starts one.
//
//   2. THE SOFT STOP. At ~200 sidecar-hours a month a person's NEW starts are
//      refused with the neutral word `unavailable` (the same one an outage
//      says), never a quota: nothing in the UI counts hours down. A session
//      already running is left to its own ceilings. The owner is told once per
//      person per month (`alerted_at`): an audit row, one fixed line in the
//      Worker log, and a count event. The number is the owner's call
//      (2026-11-25); B0's measured cost per session-hour tunes it.
//
//   3. THE PER-ACCOUNT SWITCH (`agentsEnabled`). The global kill switch is
//      `AI_AGENT_KILL`; this is its per-account half: a row in
//      `agent_account_flags`, no row = on. It is checked at the ticket route,
//      at redeem, and by `keyStatus` (so a live session of a switched-off
//      account ends within the gate's 60 s re-check, like a replaced key).
//
//   4. THE BAD-KEY START LIMITER (A-N1). A session that ends because the
//      provider rejected the person's key (HTTP 401) is a strike; three
//      strikes in 15 minutes and new starts answer `rate-limited` until the
//      window clears. A wrong key otherwise buys an unbounded run of container
//      boots, each a few cents of compute and a request to the provider.
//
//   5. COUNTS. Sessions, seconds, turns and refusals by reason go to Analytics
//      Engine through the closed vocabulary in `events.mjs`: every property is
//      an enum, so no key, prompt or file name has a path into a datapoint.
//
// WHY A SIBLING ENTRYPOINT AND NOT A THIRD METHOD ON `AiKeyHandout`. That class
// is the one door a decrypted key leaves through, and its contract is "two RPC
// methods and no fetch" (ai-key-handout.mjs), pinned by a test: every public
// method of an entrypoint is callable by whoever holds the binding, so a
// helper added there is a door added to the key's. `AgentUsage` is its own
// binding (`AGENT_USAGE`): holding it lets a caller END a session it names
// and nothing else — it cannot read a key, a ticket, or another account's
// hours. The start side needs no RPC of its own: a session starts by
// redeeming a ticket, and that already runs here.
//
// NEVER in a row, a log line, an event or a response: a key, a ticket, a
// prompt, a path. Everything stored is an id, a provider or a fixed word.

import { track } from './analytics.mjs';
import { audit } from './db.mjs';
import { AGENT_OUTCOMES } from './events.mjs';

/** Hidden fair-use cap: about 200 sidecar-hours per person per month (owner, 2026-11-25). */
export const FAIR_USE_SECONDS = 200 * 3600;

/** A session's longest life (4 h) plus a little grace; every reported duration is clamped to it. */
export const MAX_SESSION_SECONDS = 4 * 3600 + 300;

/** Three provider-rejected keys in 15 minutes pause new starts (A-N1). */
export const BAD_KEY = Object.freeze({ limit: 3, windowMs: 15 * 60_000 });

const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const PROVIDERS = new Set(['anthropic', 'openai', 'gemini']);
const OUTCOMES = new Set(AGENT_OUTCOMES);

/** `YYYY-MM`, UTC. The fair-use bucket. */
export function monthOf(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** A free-form end reason from the Worker -> one word of the closed vocabulary. */
export function outcomeOf(reason) {
  const r = String(reason ?? '');
  if (OUTCOMES.has(r)) return r;
  // `key-replaced`, `key-removed`, `key-revoked`, `key-killed`, `key-disabled` are all in the set;
  // anything the Worker invents later is `other` until somebody lists it.
  return 'other';
}

const count = (v, max = 1_000_000_000) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), max) : 0;
};

// ------------------------------------------------------------ per-account switch

/** Is the agent on for this account? No row = on. A read that fails is `false`: fail closed. */
export async function agentsEnabledFor(env, accountId) {
  try {
    const row = await env.DB.prepare(
      'SELECT agents_enabled AS on_ FROM agent_account_flags WHERE account_id = ?'
    )
      .bind(accountId)
      .first();
    return row ? row.on_ === 1 : true;
  } catch {
    return false;
  }
}

/**
 * Switch the agent on or off for one account (an operator's act). Audited; never silent.
 * Returns `{ ok: true, enabled }`.
 */
export async function setAccountAgentsEnabled(
  env,
  accountId,
  enabled,
  { actor, now = Date.now() } = {}
) {
  if (typeof accountId !== 'string' || !accountId) throw new Error('account id required');
  if (typeof actor !== 'string' || !actor) throw new Error('an operator must be named');
  const flag = enabled ? 1 : 0;
  await env.DB.prepare(
    `INSERT INTO agent_account_flags (account_id, agents_enabled, updated_at, updated_by)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (account_id) DO UPDATE SET agents_enabled = excluded.agents_enabled,
       updated_at = excluded.updated_at, updated_by = excluded.updated_by`
  )
    .bind(accountId, flag, now, actor)
    .run();
  await audit(
    env.DB,
    {
      accountId,
      actor,
      action: enabled ? 'ai-agent.account-enabled' : 'ai-agent.account-disabled',
    },
    { now }
  );
  return { ok: true, enabled: Boolean(flag) };
}

// ------------------------------------------------------------------- the counter

/** Seconds of agent time this account has used in `month`: closed buckets plus sessions still open. */
export async function usedSeconds(env, accountId, { now = Date.now() } = {}) {
  const month = monthOf(now);
  const bucket = await env.DB.prepare(
    'SELECT seconds FROM agent_usage WHERE account_id = ? AND month = ?'
  )
    .bind(accountId, month)
    .first();
  const open = await env.DB.prepare(
    'SELECT started_at FROM agent_sessions WHERE account_id = ? AND month = ? AND ended_at IS NULL'
  )
    .bind(accountId, month)
    .all();
  let total = bucket?.seconds ?? 0;
  for (const row of open?.results ?? []) {
    total += clampSeconds((now - row.started_at) / 1000);
  }
  return total;
}

const clampSeconds = (s) => Math.max(0, Math.min(MAX_SESSION_SECONDS, Math.floor(Number(s) || 0)));

/** Tell the owner, once per person per month, that the soft stop is on. */
async function alertOnce(env, ctx, accountId, { now, seconds }) {
  const month = monthOf(now);
  const claimed = await env.DB.prepare(
    'UPDATE agent_usage SET alerted_at = ? WHERE account_id = ? AND month = ? AND alerted_at IS NULL'
  )
    .bind(now, accountId, month)
    .run();
  if (claimed?.meta?.changes !== 1) return;
  await audit(
    env.DB,
    {
      accountId,
      actor: 'system',
      action: 'ai-agent.fair-use-cap',
      detail: JSON.stringify({ month, hours: Math.round(seconds / 360) / 10 }),
    },
    { now }
  ).catch(() => {});
  // The Worker log is the existing ops channel (observability is on): one fixed line, ids only.
  console.warn(`[agent-usage] fair-use cap reached month=${month} account=${accountId}`);
  track(env, ctx, { name: 'agent_fair_use_cap', accountId });
}

/**
 * May this account START a session right now? `null`, or `{ reason, kind }`:
 *   `disabled`     the per-account switch is off
 *   `rate-limited` three provider-rejected keys inside 15 minutes (A-N1)
 *   `unavailable`  the hidden fair-use cap (kind `fair-use`); deliberately the outage word
 * Sweeps this account's abandoned sessions first, so a lost end report cannot hold a person over the cap.
 */
export async function startRefusal(env, accountId, { now = Date.now(), ctx = null } = {}) {
  try {
    if (!(await agentsEnabledFor(env, accountId))) return { reason: 'disabled', kind: 'disabled' };
    await sweepStale(env, accountId, { now, ctx });
    const strikes = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM rate_hits WHERE bucket = ? AND at >= ?'
    )
      .bind(`ai-badkey:${accountId}`, now - BAD_KEY.windowMs)
      .first();
    if ((strikes?.n ?? 0) >= BAD_KEY.limit) return { reason: 'rate-limited', kind: 'bad-key' };
    const used = await usedSeconds(env, accountId, { now });
    if (used >= FAIR_USE_SECONDS) {
      await alertOnce(env, ctx, accountId, { now, seconds: used });
      return { reason: 'unavailable', kind: 'fair-use' };
    }
    return null;
  } catch {
    // A counter that cannot be read is not a reason to hand out a key.
    return { reason: 'unavailable', kind: 'error' };
  }
}

/** Count a refused start (by reason only). */
export function trackRefusal(env, ctx, { accountId, projectId, kind }) {
  const reason = { disabled: 'disabled', 'fair-use': 'fair-use', 'bad-key': 'bad-key' }[kind];
  if (!reason) return;
  track(env, ctx, {
    name: 'agent_refused',
    accountId,
    projectId: projectId ?? null,
    props: { reason },
  });
}

/**
 * Open a session's row: called by `redeemTicket` after the key is audited and before it leaves.
 * Throws on a database failure, which `redeemTicket` turns into `unavailable` (no key goes out).
 */
export async function openSession(
  env,
  { sessionId, accountId, projectId, provider },
  { now = Date.now() } = {}
) {
  const month = monthOf(now);
  await env.DB.prepare(
    `INSERT INTO agent_sessions (session_id, account_id, project_id, provider, month, started_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  )
    .bind(sessionId, accountId, projectId, provider, month, now)
    .run();
  await env.DB.prepare(
    `INSERT INTO agent_usage (account_id, month, seconds, sessions) VALUES (?, ?, 0, 1)
     ON CONFLICT (account_id, month) DO UPDATE SET sessions = sessions + 1`
  )
    .bind(accountId, month)
    .run();
}

/** Close sessions of this account whose end report never came, at their maximum lifetime. */
async function sweepStale(env, accountId, { now, ctx }) {
  const stale = await env.DB.prepare(
    'SELECT session_id FROM agent_sessions WHERE account_id = ? AND ended_at IS NULL AND started_at < ?'
  )
    .bind(accountId, now - MAX_SESSION_SECONDS * 1000)
    .all();
  for (const row of stale?.results ?? []) {
    await closeSession(env, { sessionId: row.session_id, reason: 'swept' }, { now, ctx });
  }
}

/**
 * The agent Worker reports a session's end. Idempotent: a second report of the same session
 * changes nothing. The duration is OURS (`now - started_at`, clamped).
 *
 * @param {{ sessionId: string, reason?: string, turns?: number, refusals?: object, tokensEst?: number }} report
 * @returns `{ ok: true, seconds }` or `{ ok: false, reason }` (fixed words)
 */
export async function closeSession(env, report, { now = Date.now(), ctx = null } = {}) {
  const sessionId = report?.sessionId;
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
    return { ok: false, reason: 'bad-request' };
  }
  try {
    const row = await env.DB.prepare('SELECT * FROM agent_sessions WHERE session_id = ?')
      .bind(sessionId)
      .first();
    if (!row) return { ok: false, reason: 'unknown' };
    if (row.ended_at !== null) return { ok: true, seconds: row.seconds ?? 0 };
    const outcome = report.reason === 'swept' ? 'swept' : outcomeOf(report.reason);
    const seconds = clampSeconds((now - row.started_at) / 1000);
    const done = await env.DB.prepare(
      'UPDATE agent_sessions SET ended_at = ?, seconds = ?, end_reason = ? WHERE session_id = ? AND ended_at IS NULL'
    )
      .bind(now, seconds, outcome, sessionId)
      .run();
    if (done?.meta?.changes !== 1) return { ok: true, seconds };
    await env.DB.prepare(
      `INSERT INTO agent_usage (account_id, month, seconds, sessions) VALUES (?, ?, ?, 0)
       ON CONFLICT (account_id, month) DO UPDATE SET seconds = seconds + excluded.seconds`
    )
      .bind(row.account_id, row.month, seconds)
      .run();
    if (outcome === 'key-rejected') {
      await env.DB.prepare('INSERT INTO rate_hits (bucket, at) VALUES (?, ?)')
        .bind(`ai-badkey:${row.account_id}`, now)
        .run();
    }
    const refusals = report.refusals && typeof report.refusals === 'object' ? report.refusals : {};
    track(env, ctx, {
      name: 'agent_session',
      accountId: row.account_id,
      projectId: row.project_id,
      props: {
        provider: PROVIDERS.has(row.provider) ? row.provider : 'anthropic',
        outcome: outcome === 'swept' ? 'other' : outcome,
      },
      measures: {
        seconds,
        turns: count(report.turns, 100_000),
        rateRefused: count(refusals['rate-limited'], 10_000_000),
        tokenRefused: count(refusals['token-ceiling'], 10_000_000),
        tokensEst: count(report.tokensEst),
      },
    });
    const month = monthOf(now);
    if (month === row.month) {
      const used = await usedSeconds(env, row.account_id, { now });
      if (used >= FAIR_USE_SECONDS)
        await alertOnce(env, ctx, row.account_id, { now, seconds: used });
    }
    return { ok: true, seconds };
  } catch (err) {
    console.error(`[agent-usage] close failed: ${err?.name ?? 'Error'}`);
    return { ok: false, reason: 'unavailable' };
  }
}

// -------------------------------------------------------------- the owner's view

/**
 * Per-account usage for one month, read-only: who used how many agent-hours, and who is over the
 * soft cap. For an operator page or `wrangler d1`; carries no content, only ids and counts.
 */
export async function agentUsageReport(
  env,
  { now = Date.now(), month = monthOf(now), limit = 50 } = {}
) {
  const rows = await env.DB.prepare(
    `SELECT u.account_id, a.email, u.seconds, u.sessions, u.alerted_at,
            (SELECT COUNT(*) FROM agent_sessions s
              WHERE s.account_id = u.account_id AND s.ended_at IS NULL) AS open_sessions,
            (SELECT f.agents_enabled FROM agent_account_flags f WHERE f.account_id = u.account_id) AS flag
       FROM agent_usage u LEFT JOIN accounts a ON a.id = u.account_id
      WHERE u.month = ?
      ORDER BY u.seconds DESC
      LIMIT ?`
  )
    .bind(month, Math.max(1, Math.min(200, limit)))
    .all();
  return {
    month,
    capHours: FAIR_USE_SECONDS / 3600,
    accounts: (rows?.results ?? []).map((r) => ({
      accountId: r.account_id,
      email: r.email ?? null,
      hours: Math.round(((r.seconds ?? 0) / 3600) * 10) / 10,
      sessions: r.sessions ?? 0,
      openSessions: r.open_sessions ?? 0,
      overCap: (r.seconds ?? 0) >= FAIR_USE_SECONDS,
      alerted: r.alerted_at !== null && r.alerted_at !== undefined,
      enabled: r.flag === null || r.flag === undefined ? true : r.flag === 1,
    })),
  };
}

// ---------------------------------------------------------------- the entrypoint

// Same Node-safe stand-in as ai-key-handout.mjs: the real base on workerd, a bare class elsewhere.
const { WorkerEntrypoint } =
  globalThis.navigator?.userAgent === 'Cloudflare-Workers'
    ? await import('cloudflare:workers')
    : {
        WorkerEntrypoint: class {
          constructor(ctx, env) {
            this.ctx = ctx;
            this.env = env;
          }
        },
      };

/**
 * The service-binding surface of the agent Worker's usage reports: ONE RPC method and no `fetch`.
 * Keep helpers module-level (every public method here is a door).
 */
export class AgentUsage extends WorkerEntrypoint {
  /** `{ sessionId, reason, turns, refusals, tokensEst }` in; `{ ok, seconds? | reason }` out. */
  async sessionStop(report) {
    return closeSession(this.env, report ?? {}, { ctx: this.ctx });
  }
}
