// The AI key handout — feature-cloud-cell-agent-byok, Task 1.3
// (DDR-253 §1 B0 amendment + §4; S1 D-B5, D-S4, A-S5).
//
// WHAT THIS IS. The one door through which a person's decrypted AI key leaves
// the control plane: a Worker RPC ENTRYPOINT (`AiKeyHandout`), reachable only
// through a service binding that names it (the `apps/agent` Worker's egress
// gate — see wrangler.toml). It is NEVER a URL path. The earlier shape, a
// public `/internal/ai-key?account=…` route, let anyone who reached it name an
// account (D-B5); an RPC method has no URL, no cookie and no caller-chosen
// account: the account is whatever a signed ticket says.
//
// THE TICKET. When a signed-in person starts an AI session, the control plane
// (`handleSessionTicket`, below) mints a ticket bound to
// (account, project, provider, sessionId): HMAC-signed, ≤ 2 minutes, and
// single-use (a row in `ai_session_tickets`, flipped by ONE conditional
// UPDATE). `redeem(ticket)` verifies signature + expiry, burns it, RE-CHECKS
// that the account is still a Can-edit member of the project, and only then
// decrypts. A ticket that leaks is therefore worth one redemption inside two
// minutes, to whoever holds the service binding — which is the agent Worker.
//
// WHO MAY START A SESSION (A-S5). Every tenant's canvas origin is same-site
// with the control plane, and the session cookie is `SameSite=Lax`, so a canvas
// in a project the victim merely OPENS could otherwise POST here and spend the
// victim's key. The issuing route accepts only a TOP-LEVEL, same-origin form
// navigation (`topLevelPostGate`, edge.mjs) that also carries the session-
// derived CSRF field. A canvas, an iframe, a fetch, a sibling subdomain and a
// request with no Fetch-Metadata are all refused.
//
// REVOCATION (D-S4). `redeem` returns `statusTtlSec: 60`: the gate may use the
// key for at most that long before it asks `keyStatus` again. A replaced key,
// a removed key, a lost editor role and the kill switch all answer something
// other than `active`, and the gate stops the session and drops the key.
// DDR-253 §4 and plan Decision 3 say the same: a replaced key stops live
// sessions (they restart on the new one).
//
// KILL SWITCH. `AI_AGENT_KILL` set to `1`/`true` (a Worker var; flipping it
// is a one-line redeploy of this Worker, or `wrangler secret put` for an
// instant one) makes `redeem` refuse and `keyStatus` answer `killed`, and the
// ticket route stop minting. Runbook: .ai/runbooks/cloud-agent-key-leak.md.
//
// NEVER in a log, an error, an audit row or a response (other than `redeem`'s
// own return value): the key. Audit rows carry provider + last4 + ids. Every
// failure is a fixed `reason` string; nothing derived from the key, the ticket
// or an exception message is put in a log.
//
// NODE-SAFE. `cloudflare:workers` exists only inside workerd, but the whole
// Worker (and its tests) imports this module under Node, so the base class is
// resolved at module load: the real `WorkerEntrypoint` on Cloudflare, a bare
// stand-in anywhere else. The logic lives in plain functions so a test drives
// it without either.

import { postAllowed } from './account-pages.mjs';
import { normalizeEmail } from './accounts.mjs';
import { hasCanvasAudience } from './agent-audience.mjs';
import { agentsEnabledFor, openSession, startRefusal, trackRefusal } from './agent-usage.mjs';
import { aiKeysAvailable, decryptKeyVersioned, keyVersionFor, PROVIDERS } from './ai-keys.mjs';
import { audit } from './db.mjs';
import { topLevelPostGate } from './edge.mjs';
import { can, decideAccess } from './project-access.mjs';

/** A ticket lives this long, at most (brief: ≤ 2 minutes). */
export const TICKET_TTL_MS = 2 * 60_000;

/** How long the gate may keep using a handed-out key before `keyStatus`. */
export const STATUS_TTL_SEC = 60;

/** Per-account budgets. Starting a chat is rare; a tight number costs nothing. */
export const RATE = Object.freeze({
  redeem: { limit: 10, windowMs: 60_000 },
  ticket: { limit: 10, windowMs: 60_000 },
});

/** The cell's main origin for a project: the only place a ticket may be handed back to. */
export function cellOriginFor(env, projectId) {
  return `https://${projectId}.${env?.CELL_ZONE ?? 'cloud.maude.sh'}`;
}

/**
 * Hand-off mode: the form names where the ticket goes back to (`return`). It must be EXACTLY the
 * project's own cell origin (`https://<project>.<CELL_ZONE>`, no port, no userinfo, no path, query or
 * fragment); the value is checked and the Location is built from OUR string, never from the input.
 * Anything else (another project's cell, an attacker's host, a look-alike) is null.
 */
export function agentReturnOrigin(env, projectId, ret) {
  if (typeof projectId !== 'string' || !PROJECT_RE.test(projectId)) return null;
  if (typeof ret !== 'string' || ret.length > 300) return null;
  let u;
  try {
    u = new URL(ret);
  } catch {
    return null;
  }
  const want = cellOriginFor(env, projectId);
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  if (u.pathname !== '/' || u.search || u.hash) return null;
  return u.origin === want ? want : null;
}

const TICKET_RE = /^mat_([A-Za-z0-9_-]{1,2048})\.([A-Za-z0-9_-]{43})$/;
const PROJECT_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MIN_SECRET_CHARS = 32;

const enc = new TextEncoder();
const dec = new TextDecoder();

// ------------------------------------------------------------------ plumbing

function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(str) {
  const b = atob(str.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
}

const randomId = (prefix) => `${prefix}_${b64url(crypto.getRandomValues(new Uint8Array(18)))}`;

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function hmac(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
}

/** The ticket secret, or null when it is missing or too short to be one. */
function ticketSecret(env) {
  const s = env?.AI_AGENT_TICKET_SECRET;
  return typeof s === 'string' && s.length >= MIN_SECRET_CHARS ? s : null;
}

/** Is the kill switch thrown? */
export function agentKilled(env) {
  return ['1', 'true'].includes(String(env?.AI_AGENT_KILL ?? '').toLowerCase());
}

/**
 * Spend one unit of a per-account budget on the shared `rate_hits` table.
 * FAILS CLOSED, unlike the login budgets in edge.mjs: a key handout whose
 * limiter cannot be read is not a thing to keep serving.
 */
async function spendBudget(env, bucket, rule, now) {
  try {
    await env.DB.prepare('DELETE FROM rate_hits WHERE at < ?')
      .bind(now - 3_600_000)
      .run();
    const row = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM rate_hits WHERE bucket = ? AND at >= ?'
    )
      .bind(bucket, now - rule.windowMs)
      .first();
    if ((row?.n ?? 0) >= rule.limit) return false;
    await env.DB.prepare('INSERT INTO rate_hits (bucket, at) VALUES (?, ?)')
      .bind(bucket, now)
      .run();
    return true;
  } catch {
    return false;
  }
}

/**
 * Is this account a CURRENT Can-edit member of the project right now? Read from
 * D1 at the moment of asking; nothing here trusts a ticket's age. A paused
 * project (trial over, no plan) does not qualify: the cell refuses its writes.
 */
export async function canEditProject(env, accountId, projectId, { now = Date.now() } = {}) {
  if (typeof projectId !== 'string' || !PROJECT_RE.test(projectId)) return false;
  const project = await env.DB.prepare('SELECT * FROM projects WHERE id = ?')
    .bind(projectId)
    .first();
  if (!project) return false;
  const rows = await env.DB.prepare(
    'SELECT account_id, role FROM project_members WHERE project_id = ?'
  )
    .bind(projectId)
    .all();
  const verdict = decideAccess({ accountId, project, members: rows?.results ?? [], now });
  return Boolean(verdict.ok && !verdict.paused && can(verdict.role, 'edit'));
}

// ----------------------------------------------------------------- the ticket

/**
 * Mint and store a ticket. Caller has already decided the person may.
 * Returns `{ ticket, sessionId, expiresAt }`.
 */
export async function issueTicket(
  env,
  { accountId, projectId, provider, email = null, now = Date.now() }
) {
  const secret = ticketSecret(env);
  if (!secret) throw new Error('ticket secret is not configured');
  const id = randomId('tk');
  const sessionId = randomId('ses');
  const expiresAt = now + TICKET_TTL_MS;
  // Housekeeping rides the write: no sweep job to forget.
  await env.DB.prepare('DELETE FROM ai_session_tickets WHERE expires_at < ?')
    .bind(now - 3_600_000)
    .run();
  await env.DB.prepare(
    `INSERT INTO ai_session_tickets (id, account_id, project_id, provider, session_id, issued_at, expires_at, used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`
  )
    .bind(id, accountId, projectId, provider, sessionId, now, expiresAt)
    .run();
  const payload = b64url(
    enc.encode(
      // `e` (B-1): the account's e-mail, the one name the cell also knows the person by. The cell's
      // relay refuses a start unless it equals the person signed in there, so a ticket handed to
      // another member starts nothing. Signed with the rest: it cannot be swapped.
      JSON.stringify({
        j: id,
        a: accountId,
        ...(email ? { e: email } : {}),
        p: projectId,
        r: provider,
        s: sessionId,
        x: expiresAt,
      })
    )
  );
  const sig = b64url(await hmac(secret, payload));
  return { ticket: `mat_${payload}.${sig}`, sessionId, expiresAt };
}

/** Verify signature + shape + expiry. `{ ok, claims?, reason? }`; no DB. */
async function verifyTicket(env, ticket, now) {
  const secret = ticketSecret(env);
  if (!secret) return { ok: false, reason: 'unavailable' };
  const m = TICKET_RE.exec(String(ticket ?? ''));
  if (!m) return { ok: false, reason: 'malformed' };
  let expected;
  let offered;
  try {
    expected = await hmac(secret, m[1]);
    offered = fromB64url(m[2]);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!constantTimeEqual(offered, expected)) return { ok: false, reason: 'bad-signature' };
  let c;
  try {
    c = JSON.parse(dec.decode(fromB64url(m[1])));
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  const claims = { id: c?.j, accountId: c?.a, projectId: c?.p, provider: c?.r, sessionId: c?.s };
  if (
    typeof c?.x !== 'number' ||
    Object.values(claims).some((v) => typeof v !== 'string' || !v) ||
    !PROVIDERS.includes(claims.provider)
  ) {
    return { ok: false, reason: 'malformed' };
  }
  if (c.x <= now || c.x - now > TICKET_TTL_MS) return { ok: false, reason: 'expired' };
  return { ok: true, claims: { ...claims, expiresAt: c.x } };
}

// -------------------------------------------------------------------- redeem

const refuse = (reason) => ({ ok: false, reason });

/**
 * Redeem a ticket for the key. Used by `AiKeyHandout.redeem`; exported so the
 * tests drive it directly.
 *
 * @returns `{ ok: true, key, provider, keyVersion, statusTtlSec }` once, or
 *   `{ ok: false, reason }`.
 */
export async function redeemTicket(env, ticket, { now = Date.now(), ctx = null } = {}) {
  if (agentKilled(env)) return refuse('killed');
  const verdict = await verifyTicket(env, ticket, now);
  if (!verdict.ok) return refuse(verdict.reason);
  const { id, accountId, projectId, provider, sessionId } = verdict.claims;

  try {
    if (!(await spendBudget(env, `ai-redeem:${accountId}`, RATE.redeem, now))) {
      return refuse('rate-limited');
    }

    // The row must exist and say what the signature says. A validly signed id
    // with no row (or a different row) is worth nothing.
    const row = await env.DB.prepare('SELECT * FROM ai_session_tickets WHERE id = ?')
      .bind(id)
      .first();
    if (
      !row ||
      row.account_id !== accountId ||
      row.project_id !== projectId ||
      row.provider !== provider ||
      row.session_id !== sessionId
    ) {
      return refuse('unknown');
    }
    // Task 2.6: the per-account switch, the bad-key limiter (A-N1) and the hidden fair-use cap, read
    // BEFORE the burn so a refused start costs the person nothing but the wait. The reason is a fixed
    // word; the cap answers the outage word on purpose, never a quota.
    const blocked = await startRefusal(env, accountId, { now, ctx });
    if (blocked) {
      trackRefusal(env, ctx, { accountId, projectId, kind: blocked.kind });
      await auditRefusal(env, { accountId, projectId, provider, reason: blocked.kind, now });
      return refuse(blocked.reason);
    }
    // Burn it FIRST, by one conditional UPDATE: of two concurrent redemptions
    // exactly one changes a row. Everything after this is on a spent ticket, so
    // a refusal below costs the person a restart, never a second use.
    const burn = await env.DB.prepare(
      'UPDATE ai_session_tickets SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?'
    )
      .bind(now, id, now)
      .run();
    if (burn?.meta?.changes !== 1) return refuse('used');

    if (!(await canEditProject(env, accountId, projectId, { now }))) {
      await auditRefusal(env, { accountId, projectId, provider, reason: 'no-access', now });
      return refuse('no-access');
    }
    // DDR-253 amendment (2026-12-02): no AI in a project with a canvas-only audience. Before the key leaves.
    if (await hasCanvasAudience(env, projectId, { now })) {
      await auditRefusal(env, { accountId, projectId, provider, reason: 'link-guests', now });
      return refuse('link-guests');
    }

    const found = await decryptKeyVersioned(env, accountId, provider);
    if (!found) {
      await auditRefusal(env, { accountId, projectId, provider, reason: 'no-key', now });
      return refuse('no-key');
    }

    // Audited BEFORE the key leaves: if the row cannot be written, no key.
    await audit(
      env.DB,
      {
        accountId,
        projectId,
        actor: 'agent-worker',
        action: 'ai-key.handout',
        detail: JSON.stringify({ provider, last4: found.last4, sessionId }),
      },
      { now }
    );
    // The hour counter opens with the session (Task 2.6); if it cannot, no key leaves.
    await openSession(env, { sessionId, accountId, projectId, provider }, { now });
    return {
      ok: true,
      key: found.key,
      provider,
      keyVersion: found.keyVersion,
      statusTtlSec: STATUS_TTL_SEC,
    };
  } catch (err) {
    // Fixed words only: an exception here may have been raised next to the key.
    console.error(`[ai-key-handout] redeem failed: ${err?.name ?? 'Error'}`);
    return refuse('unavailable');
  }
}

async function auditRefusal(env, { accountId, projectId, provider, reason, now }) {
  await audit(
    env.DB,
    {
      accountId,
      projectId,
      actor: 'agent-worker',
      action: 'ai-key.handout-refused',
      reason,
      detail: JSON.stringify({ provider }),
    },
    { now }
  ).catch(() => {});
}

// ----------------------------------------------------------------- keyStatus

/**
 * Is a handed-out key still good? The gate asks at least every `statusTtlSec`.
 *
 *   active   — same key, switch off, (when `project` is given) still an editor
 *   replaced — the account saved a different key since `keyVersion`
 *   removed  — the account has no key for the provider any more
 *   revoked  — `project` was given and the account is no longer a Can-edit member
 *   killed   — the kill switch is thrown
 *   disabled — the account's own `agentsEnabled` switch is off (Task 2.6)
 *
 * Anything else the gate receives (`unavailable`, an exception) is treated as
 * "stop" by the gate; this function never answers `active` by default.
 */
export async function keyStatus(
  env,
  { account, provider, keyVersion, project } = {},
  { now = Date.now() } = {}
) {
  if (agentKilled(env)) return { status: 'killed' };
  try {
    if (typeof account !== 'string' || !PROVIDERS.includes(provider)) {
      return { status: 'unavailable' };
    }
    // The per-account switch ends a live session within the gate's re-check, like a replaced key.
    if (!(await agentsEnabledFor(env, account))) return { status: 'disabled' };
    if (project !== undefined && !(await canEditProject(env, account, project, { now }))) {
      return { status: 'revoked' };
    }
    // A guest who appears while a session runs ends it at the gate's next re-check (DDR-253 amendment).
    if (project !== undefined && (await hasCanvasAudience(env, project, { now }))) {
      return { status: 'link-guests' };
    }
    const current = await keyVersionFor(env, account, provider);
    if (!current) return { status: 'removed' };
    if (current.keyVersion !== keyVersion) return { status: 'replaced' };
    return { status: 'active' };
  } catch {
    return { status: 'unavailable' };
  }
}

// ---------------------------------------------------------------- the entrypoint

// `cloudflare:workers` is a workerd built-in; Node cannot import it. The
// user-agent below is Cloudflare's documented marker, so on the platform an
// import failure stays a loud boot failure rather than a silent stand-in.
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
 * The service-binding surface. Exactly two RPC methods and NO `fetch`: every
 * public method of this class is callable by whoever holds the binding, so a
 * helper added here is an exposed door. Keep helpers module-level.
 */
export class AiKeyHandout extends WorkerEntrypoint {
  /** Ticket in; `{ ok, key, provider, keyVersion, statusTtlSec }` or `{ ok:false, reason }` out. */
  async redeem(ticket) {
    return redeemTicket(this.env, ticket, { ctx: this.ctx });
  }

  /** `{ account, provider, keyVersion, project? }` in; `{ status }` out. */
  async keyStatus(query) {
    return keyStatus(this.env, query ?? {});
  }
}

// ------------------------------------------------------- the ticket-issuing route

const NO_STORE = { 'cache-control': 'no-store' };
const reply = (body, status = 200) => Response.json(body, { status, headers: NO_STORE });

/** Hand-off mode's refusal: back to the Start page with one fixed code (never text from the request). */
function backToStart(cellOrigin, { projectId, provider, notice }) {
  const q = new URLSearchParams({ project: projectId, provider, return: cellOrigin, notice });
  return new Response(null, {
    status: 303,
    headers: { location: `/agent/start?${q.toString()}`, ...NO_STORE },
  });
}

/**
 * `POST /agent/session` — start an AI session: provider + project in a form,
 * a ticket out. Returns a Response, or `null` when the path is not ours.
 * `account` is the COOKIE session's (a device token never starts one).
 *
 * Refusals are deliberately uniform in the body (the status carries the kind):
 * a canvas probing this route learns nothing about which projects or keys exist.
 */
export async function handleSessionTicket(request, env, { account, now = Date.now() } = {}) {
  const url = new URL(request.url);
  if (url.pathname !== '/agent/session') return null;
  if (request.method !== 'POST') return reply({ error: 'method' }, 405);

  // Browser-provenance first: a cross-site / framed / scripted request is
  // refused before anything about the account or the form is read or revealed.
  if (topLevelPostGate(request) !== null) return reply({ error: 'refused' }, 403);
  if (!account) return reply({ error: 'sign-in' }, 401);
  if (agentKilled(env)) return reply({ error: 'unavailable' }, 503);
  if (!ticketSecret(env) || !(await aiKeysAvailable(env))) {
    return reply({ error: 'unavailable' }, 503);
  }

  if (
    !(request.headers.get('content-type') ?? '').startsWith('application/x-www-form-urlencoded')
  ) {
    return reply({ error: 'refused' }, 403);
  }
  let form;
  try {
    form = await request.formData();
  } catch {
    return reply({ error: 'refused' }, 400);
  }
  if (!(await postAllowed(request, env, url, form))) return reply({ error: 'refused' }, 403);

  const provider = String(form.get('provider') ?? '');
  const projectId = String(form.get('project') ?? '');
  if (!PROVIDERS.includes(provider) || !PROJECT_RE.test(projectId)) {
    return reply({ error: 'bad-request' }, 400);
  }
  // HAND-OFF MODE (owner, 2026-12-01). A form that carries `return` is the control-plane Start page
  // (agent-start-page.mjs): the person leaves with a redirect, not a JSON body. The target is the
  // project's own cell origin or the request is refused; a refusal after this point goes BACK to the
  // Start page with a fixed notice code instead of a blank JSON page.
  const handOff = form.has('return');
  const cellOrigin = handOff ? agentReturnOrigin(env, projectId, String(form.get('return'))) : null;
  if (handOff && !cellOrigin) return reply({ error: 'bad-request' }, 400);
  const refuse = (error, status) =>
    cellOrigin
      ? backToStart(cellOrigin, { projectId, provider, notice: error })
      : reply({ error }, status);

  if (!(await canEditProject(env, account.id, projectId, { now }))) {
    return refuse('no-access', 403);
  }
  // DDR-253 amendment: a project with a canvas-only audience runs no AI. No ticket is minted.
  if (await hasCanvasAudience(env, projectId, { now })) return refuse('link-guests', 409);
  if (!(await keyVersionFor(env, account.id, provider))) return refuse('no-key', 409);
  // Task 2.6: per-account switch, bad-key limiter (A-N1), hidden fair-use cap. After the access and
  // key checks, so none of it reveals anything to someone who is not a member with a key.
  const blocked = await startRefusal(env, account.id, { now });
  if (blocked) {
    trackRefusal(env, null, { accountId: account.id, projectId, kind: blocked.kind });
    if (blocked.reason === 'disabled') return refuse('disabled', 403);
    if (blocked.reason === 'rate-limited') return refuse('rate-limited', 429);
    return refuse('unavailable', 503);
  }
  if (!(await spendBudget(env, `ai-ticket:${account.id}`, RATE.ticket, now))) {
    return refuse('rate-limited', 429);
  }

  // B-1: the ticket names the person by the e-mail the cell knows them by. An account with no usable
  // address cannot be bound to a cell identity, so it gets no ticket rather than an unbound one.
  const email = normalizeEmail(account.email);
  if (!email) return refuse('unavailable', 503);

  let issued;
  try {
    issued = await issueTicket(env, { accountId: account.id, projectId, provider, email, now });
    await audit(
      env.DB,
      {
        accountId: account.id,
        projectId,
        actor: `customer:${account.email ?? account.id}`,
        action: 'ai-session.ticket',
        detail: JSON.stringify({ provider, sessionId: issued.sessionId }),
      },
      { now }
    );
  } catch (err) {
    console.error(`[ai-key-handout] ticket failed: ${err?.name ?? 'Error'}`);
    return refuse('unavailable', 503);
  }
  if (cellOrigin) {
    // The ticket rides the URL FRAGMENT: it never reaches a server log, a Referer or a cache. The
    // cell's shell reads it, clears it from the address bar and posts it to /_api/agent/start.
    return new Response(null, {
      status: 303,
      headers: {
        location: `${cellOrigin}/#agent-ticket=${encodeURIComponent(issued.ticket)}&agent-provider=${encodeURIComponent(provider)}`,
        ...NO_STORE,
        'referrer-policy': 'no-referrer',
      },
    });
  }
  return reply({
    ticket: issued.ticket,
    sessionId: issued.sessionId,
    project: projectId,
    provider,
    expiresAt: issued.expiresAt,
  });
}
