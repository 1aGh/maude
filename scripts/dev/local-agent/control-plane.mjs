// DEV ONLY — never shipped. The control plane's three agent surfaces, faked for a laptop:
//
//   mintTicket()        the REAL `issueTicket` of apps/cloud/ai-key-handout.mjs (same `mat_<b64url claims>.
//                       <HMAC-SHA256>` format, same claims j/a/e/p/r/s/x, same 2-minute TTL), over an
//                       in-memory stand-in for its one D1 table. The HMAC secret is random per boot.
//   AI_KEY_HANDOUT      `redeem(ticket)` verifies that signature the way `verifyTicket` does, checks the row,
//                       burns it ONCE, and hands out the key; `keyStatus` answers `active` (or `killed`).
//   AGENT_USAGE         `sessionStop(report)` records hours and counts (never content).
//
// WHAT IS NOT FAITHFUL: no accounts, no D1, no per-account switch, no fair-use cap, no bad-key strikes, no
// "can this account edit this project" re-check, no canvas-audience check. The key is whatever the harness
// was started with, held in this process's memory and nowhere else.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { issueTicket, TICKET_TTL_MS } from '../../../apps/cloud/ai-key-handout.mjs';

const TICKET_RE = /^mat_([A-Za-z0-9_-]{1,2048})\.([A-Za-z0-9_-]{43})$/;
const PROVIDERS = new Set(['anthropic', 'openai', 'gemini']);

const b64urlDecode = (s) => Buffer.from(s, 'base64url');

/**
 * @param {object} o
 * @param {string|null} o.key       the provider key to hand out (memory only)
 * @param {string} [o.accountId]    the one fake account
 * @param {() => boolean} [o.killed] the kill switch
 * @param {() => number} [o.now]
 */
export function createControlPlane({
  key,
  accountId = 'acc_local_dev',
  killed = () => false,
  now = Date.now,
}) {
  const secret = randomBytes(32).toString('base64url');
  /** id -> { account, project, provider, session, expires, used } */
  const rows = new Map();
  const stops = [];
  const handouts = [];

  // The one table `issueTicket` writes, as far as it writes it.
  const DB = {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async run() {
              if (/^\s*INSERT INTO ai_session_tickets/i.test(sql)) {
                const [id, account, project, provider, session, , expires] = args;
                rows.set(id, { account, project, provider, session, expires, used: false });
              } else if (/^\s*DELETE FROM ai_session_tickets/i.test(sql)) {
                const [before] = args;
                for (const [id, r] of rows) if (r.expires < before) rows.delete(id);
              }
              return { meta: { changes: 1 } };
            },
          };
        },
      };
    },
  };

  /** A fresh single-use ticket for (project, provider, email): `{ ticket, sessionId, expiresAt }`. */
  async function mintTicket({ projectId, provider = 'anthropic', email }) {
    return issueTicket(
      { DB, AI_AGENT_TICKET_SECRET: secret },
      { accountId, projectId, provider, email, now: now() }
    );
  }

  function verify(ticket) {
    const m = TICKET_RE.exec(String(ticket ?? ''));
    if (!m) return { ok: false, reason: 'malformed' };
    const want = createHmac('sha256', secret).update(m[1]).digest();
    let got;
    try {
      got = b64urlDecode(m[2]);
    } catch {
      return { ok: false, reason: 'malformed' };
    }
    if (got.length !== want.length || !timingSafeEqual(got, want)) {
      return { ok: false, reason: 'bad-signature' };
    }
    let c;
    try {
      c = JSON.parse(b64urlDecode(m[1]).toString('utf8'));
    } catch {
      return { ok: false, reason: 'malformed' };
    }
    const claims = { id: c?.j, account: c?.a, project: c?.p, provider: c?.r, session: c?.s };
    if (
      typeof c?.x !== 'number' ||
      Object.values(claims).some((v) => typeof v !== 'string' || !v) ||
      !PROVIDERS.has(claims.provider)
    ) {
      return { ok: false, reason: 'malformed' };
    }
    const t = now();
    if (c.x <= t || c.x - t > TICKET_TTL_MS) return { ok: false, reason: 'expired' };
    return { ok: true, claims };
  }

  const AI_KEY_HANDOUT = {
    async redeem(ticket) {
      if (killed()) return { ok: false, reason: 'killed' };
      const v = verify(ticket);
      if (!v.ok) return v;
      const { id, account, project, provider, session } = v.claims;
      const row = rows.get(id);
      if (
        !row ||
        row.account !== account ||
        row.project !== project ||
        row.provider !== provider ||
        row.session !== session
      ) {
        return { ok: false, reason: 'unknown' };
      }
      if (row.used || row.expires <= now()) return { ok: false, reason: 'used' };
      row.used = true; // burnt before anything else can fail
      if (typeof key !== 'string' || !key) return { ok: false, reason: 'no-key' };
      handouts.push({ session, provider, at: now() });
      return { ok: true, key, provider, keyVersion: 1, statusTtlSec: 60 };
    },
    async keyStatus({ account } = {}) {
      if (killed()) return { status: 'killed' };
      if (account !== accountId) return { status: 'unavailable' };
      return { status: typeof key === 'string' && key ? 'active' : 'removed' };
    },
  };

  const AGENT_USAGE = {
    async sessionStop(report) {
      stops.push({ ...report, at: now() });
      return { ok: true };
    },
  };

  return { mintTicket, AI_KEY_HANDOUT, AGENT_USAGE, stops, handouts, accountId };
}
