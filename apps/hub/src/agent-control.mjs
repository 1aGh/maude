// The agent relay's door into the hub — cloud-cell agent, Task 2.4.
//
// WHY THIS EXISTS. The cell relay (`apps/studio/routes/agent-relay.ts`) runs in the studio CHILD, and
// the child is deliberately handed no `HUB_SECRET` (studio-child.mjs `childEnv`): it parses tenant
// source. But a relay has to mint an agent token, re-read the person's role per frame, revoke a session,
// ask for a confirmation nonce and write the audit log, and all four of those are the hub's own state
// (the hub secret, the token store, the durable revocation set, the audit log). So the child asks the
// hub, over the same kind of per-boot loopback hop the cell materializer uses (`_materialize`):
//
//   POST /_agent-control   Authorization: Bearer <per-boot token>   { op, ... }
//
// Two gates, both required: the per-boot token the hub minted for the child, and a loopback peer. Every
// refusal is a bare 404: the route does not exist for anyone else and sits in NEITHER canvas allowlist.
//
// WHAT A STOLEN CONTROL TOKEN BUYS (residual, written down). The studio child could ask for an agent
// token for any member who can edit. That token is still member-capped, short-lived, revocable and
// confined to `AGENT_ROUTES`: what the person's own agent could already do. It is not the hub secret and
// it never reaches a code module, a member list, an export or a setting.
//
// The ops (all answer `{ ok, ... }`; a refusal is `{ ok:false, reason }` with a fixed code):
//
//   role     { subject }                       → { role, canSummon }         the person's role NOW
//   mint     { sid, subject }                  → { token }                    refused unless they may edit, and
//                                                                              (`link-guests`, 403) while a canvas-only audience exists
//   revoke   { sid, reason }                   → {}                           ends the session at the gate
//   describe { sid, subject, rel }             → { description }              the cell's words for a delete
//   confirm  { sid, subject, rel, description }→ { nonce, description }       only for the SAME words
//     …both take `kind`: 'delete' (default) | 'instruction' { rel, sha256 } | 'cross-canvas'
//     { destinations, sources } (Task 2.8: a held instruction file, a held cross-canvas copy)
//   reads    { sid, subject }                  → { reads }                    what the session opened (audit)
//   turn     { sid, subject, phase }           → {}                           the relay's word on a turn:
//     'open' (the person's prompt reached the relay) | 'reported' (the sidecar's report for it landed).
//     While a turn is open the cross-canvas hold reads the session as WIDE; only this op closes it, never an
//     agent-bearer report (write-provenance.mjs, S2 run-2 R-B2).
//   audit    { kind, sid, subject, detail }    → {}                           kept activity log
//
// The role is read from the token store the browser sessions live in (`tokens.db`, opened read-only, a
// second handle on the same file): a removal deletes the person's rows (offboarding), a narrowing replaces
// them, so "what can this person do now" is the strongest live session they hold. No row, or only
// canvas-only rows, means no role, and no role means no agent. It fails CLOSED: an unreadable store
// answers "no role".

import { timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';

import {
  describeAgentAction,
  effectiveAgentRole,
  matchAgentRoute,
  mintAgentToken,
  mintConfirmNonce,
} from './agent-token.mjs';
import { can, projectRoleForAccount, rankOf } from './role-matrix.mjs';
import { tokensDbPath } from './tokens.mjs';
import {
  describeCrossCopy,
  describeInstructionLoad,
  validProvenanceRel,
} from './write-provenance.mjs';

const require = createRequire(import.meta.url);

/** The loopback hop the studio child takes for the relay (like `/_materialize`). */
export const AGENT_CONTROL_PATH = '/_agent-control';

/**
 * Its route-table row (routes-v2/index.mjs): no capability and scope `project`, like `/_materialize` — the gate
 * judges peer tokens, and this door answers for itself with the per-boot bearer + a loopback peer.
 */
export const AGENT_CONTROL_ROWS = Object.freeze([
  Object.freeze({
    path: AGENT_CONTROL_PATH,
    cap: Object.freeze({ safe: null, unsafe: null }),
    scope: 'project',
  }),
]);

const SID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const MAX_BODY_BYTES = 16 * 1024;
/** The audit kinds a relay may write. Anything else is dropped (the child names a kind, never a free label). */
export const AGENT_AUDIT_KINDS = Object.freeze([
  'agent-start',
  'agent-stop',
  'agent-write',
  'agent-delete',
  'agent-refused',
  'agent-held',
  'agent-reads',
]);

const sameSecret = (offered, expected) => {
  const a = Buffer.from(String(offered ?? ''));
  const b = Buffer.from(String(expected ?? ''));
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
};

/** `/api/file/<rel>` as the cell's client spells it. */
const fileDoorPath = (rel) =>
  `/api/file/${String(rel).split('/').map(encodeURIComponent).join('/')}`;

// ------------------------------------------------------------------- role

/**
 * `roleFor(subject)` over the token store: the strongest project role among the person's live
 * (unexpired) sessions, or null. Synchronous (the gate requires it), read-only, fail-closed.
 *
 * @param {{ dataDir: string, now?: () => number }} deps
 */
export function createRoleLookup({ dataDir, now = () => Date.now() }) {
  let handle = null;
  const open = () => {
    if (handle?.open) return handle;
    const path = tokensDbPath(dataDir);
    if (!existsSync(path)) return null;
    const Database = require('better-sqlite3');
    handle = new Database(path, { readonly: true, fileMustExist: true });
    return handle;
  };
  const rowRole = (row) => {
    if (row.access) {
      try {
        const claim = JSON.parse(row.access);
        return claim && typeof claim === 'object' && typeof claim.role === 'string'
          ? claim.role
          : null;
      } catch {
        return null; // an unreadable claim holds nothing
      }
    }
    return typeof row.role === 'string' && row.role ? row.role : null;
  };
  return {
    roleFor(subject) {
      if (typeof subject !== 'string' || !subject) return null;
      try {
        const db = open();
        if (!db) return null;
        const rows = db
          .prepare('SELECT role, access, expires_at FROM tokens WHERE owner = ?')
          .all(subject);
        const t = now();
        let best = null;
        for (const row of rows) {
          if (typeof row.expires_at === 'number' && row.expires_at <= t) continue;
          const role = projectRoleForAccount(rowRole(row));
          if (!role) continue;
          if (best === null || rankOf(role) > rankOf(best)) best = role;
        }
        return best;
      } catch {
        try {
          handle?.close();
        } catch {
          /* already closed */
        }
        handle = null;
        return null;
      }
    },
    close() {
      try {
        handle?.close();
      } catch {
        /* nothing to close */
      }
      handle = null;
    },
  };
}

// ----------------------------------------------------------------- control

/**
 * @param {{
 *   secret: string, project: string,
 *   revocations: { isRevoked(sid: string): boolean, revoke(sid: string, reason?: string): boolean, spend(jti: string, exp: number): boolean, floor: number },
 *   roleFor: (subject: string) => (string | null),
 *   audit?: (event: { kind: string, actor?: string, target?: string, detail?: string }) => void,
 *   now?: () => number,
 *   audiences?: { canvasOnlyAudiences(): { ok: boolean, audiences: object[] } } | null,
 *   dsGrantAudience?: (() => boolean) | null,   // true while a live design-library grant exists (S2 run 5, D5-4)
 * }} deps
 */
export function createAgentControl({
  secret,
  project,
  revocations,
  roleFor,
  audit = () => {},
  now = () => Date.now(),
  provenance = null,
  audiences = null,
  dsGrantAudience = null,
}) {
  if (!secret) throw new Error('agent control needs the hub secret');
  if (!project) throw new Error('agent control needs a project id');
  if (!revocations) throw new Error('agent control needs a revocation store');
  /** sid → subject, for every session this hub minted a token for (a kick revokes by person). */
  const sessions = new Map();
  const MAX_SESSIONS = 256;

  /**
   * DDR-253 amendment (2026-12-02): is there a canvas-only audience right now — an unexpired session whose
   * claim names canvases and no project role (the very list the cross-canvas copy hold reads)? Then no
   * agent starts and none keeps running. An unreadable store answers true (fail closed). No lookup wired
   * (agents off, a test rig) = no gate.
   */
  const audienceBlocked = () => {
    // S2 run 5, D5-4: a live design-library grant (`mdsg_…`) lets a non-member read one design system — an
    // audience narrower than the project that is not a session. Only this cell knows (ds-grants.db), so the
    // gate asks it here; a lookup that throws counts as an audience.
    if (dsGrantAudience) {
      try {
        if (dsGrantAudience() === true) return true;
      } catch {
        return true;
      }
    }
    if (!audiences) return false;
    const found = audiences.canvasOnlyAudiences();
    return found.ok !== true || found.audiences.length > 0;
  };

  /** What the gate (`hubAccessRefusal({ agent })`) and `withAgentVerify` take. */
  const gate = Object.freeze({
    secret,
    project,
    revocations,
    roleFor: (subject) => roleFor(subject),
    audienceBlocked,
  });

  const refuse = (status, reason) => ({ status, body: { ok: false, reason } });
  const ok = (extra = {}) => ({ status: 200, body: { ok: true, ...extra } });

  const validSid = (sid) => typeof sid === 'string' && SID_RE.test(sid);
  const validSubject = (s) => typeof s === 'string' && s.length > 0 && s.length <= 320;

  /** The cell's own words for deleting `rel`, or null when an agent may not delete it at all. */
  function describeDelete(rel) {
    if (typeof rel !== 'string' || !rel || rel.length > 512) return null;
    const path = fileDoorPath(rel);
    const entry = matchAgentRoute('DELETE', path);
    if (entry?.destructive !== true) return null;
    return describeAgentAction({ method: 'DELETE', path });
  }

  /**
   * The cell's words for a held thing, by kind. `null` = not something a person can confirm here.
   * Cross-canvas and instruction holds are NOT file-door requests, so their nonce is bound to the cell's
   * own sentence for them (write-provenance.mjs), spent by the proposals door / the relay respectively.
   */
  function describeHold(body) {
    const kind = typeof body.kind === 'string' ? body.kind : 'delete';
    if (kind === 'delete') return describeDelete(body.rel);
    if (kind === 'instruction') {
      if (!validProvenanceRel(body.rel) || typeof body.sha256 !== 'string') return null;
      if (!/^[0-9a-f]{64}$/.test(body.sha256)) return null;
      return describeInstructionLoad({ rel: body.rel, sha256: body.sha256 });
    }
    if (kind === 'cross-canvas') {
      const list = (v) =>
        Array.isArray(v) && v.length > 0 && v.length <= 200 && v.every(validProvenanceRel)
          ? v
          : null;
      const destinations = list(body.destinations);
      // `sources` may be empty: "who can read this is unknown" holds without naming a source.
      const sources =
        Array.isArray(body.sources) &&
        body.sources.length <= 200 &&
        body.sources.every(validProvenanceRel)
          ? body.sources
          : null;
      if (!destinations || !sources) return null;
      return describeCrossCopy({ destinations, sources });
    }
    return null;
  }

  function liveSession(sid, subject) {
    return sessions.get(sid) === subject && !revocations.isRevoked(sid);
  }

  const ops = {
    role({ subject }) {
      if (!validSubject(subject)) return refuse(400, 'bad-request');
      const role = roleFor(subject);
      const eff = effectiveAgentRole(role);
      const canSummon = Boolean(eff && can(eff, 'summon'));
      // A person who could summon but for the guests is told so, in a fixed word the relay and panel know.
      if (canSummon && audienceBlocked()) {
        return ok({ role: role ?? null, canSummon: false, blocked: 'link-guests' });
      }
      return ok({ role: role ?? null, canSummon });
    },

    mint({ sid, subject }) {
      if (!validSid(sid) || !validSubject(subject)) return refuse(400, 'bad-request');
      if (revocations.isRevoked(sid)) return refuse(403, 'revoked');
      const role = roleFor(subject);
      const eff = effectiveAgentRole(role);
      if (!eff || !can(eff, 'summon')) return refuse(403, 'role');
      // Before any token exists: a project with a canvas-only audience runs no agent (DDR-253 amendment).
      if (audienceBlocked()) return refuse(403, 'link-guests');
      const owner = sessions.get(sid);
      // A session id belongs to the person it was first minted for; no one else refreshes it.
      if (owner !== undefined && owner !== subject) return refuse(403, 'not-yours');
      if (owner === undefined && sessions.size >= MAX_SESSIONS) return refuse(429, 'busy');
      let token;
      try {
        token = mintAgentToken({
          secret,
          project,
          sid,
          subject,
          role,
          revocations,
          now: now(),
        });
      } catch {
        return refuse(403, 'role');
      }
      sessions.set(sid, subject);
      return ok({ token });
    },

    revoke({ sid, reason }) {
      if (!validSid(sid)) return refuse(400, 'bad-request');
      revocations.revoke(sid, typeof reason === 'string' && reason ? reason : 'stopped');
      sessions.delete(sid);
      return ok();
    },

    describe(body) {
      const { sid, subject } = body;
      if (!validSid(sid) || !validSubject(subject)) return refuse(400, 'bad-request');
      if (!liveSession(sid, subject)) return refuse(403, 'not-yours');
      const description = describeHold(body);
      if (!description) return refuse(400, 'not-confirmable');
      return ok({ description });
    },

    confirm(body) {
      const { sid, subject, description } = body;
      if (!validSid(sid) || !validSubject(subject)) return refuse(400, 'bad-request');
      if (!liveSession(sid, subject)) return refuse(403, 'not-yours');
      const action = describeHold(body);
      if (!action) return refuse(400, 'not-confirmable');
      // What the person clicked is what the cell will do: the browser echoes the words it SHOWED.
      if (description !== action) return refuse(409, 'description-changed');
      const role = effectiveAgentRole(roleFor(subject));
      if (!role || !can(role, 'edit')) return refuse(403, 'role');
      const nonce = mintConfirmNonce({ secret, project, sid, subject, action, now: now() });
      return ok({ nonce, description: action });
    },

    /** What the session reported opening, for the audit: the person who runs it sees only their own. */
    reads({ sid, subject }) {
      if (!validSid(sid) || !validSubject(subject)) return refuse(400, 'bad-request');
      if (sessions.get(sid) !== subject) return refuse(403, 'not-yours');
      return ok({ reads: provenance ? provenance.readsOf(sid).slice(0, 5_000) : [] });
    },

    /** The relay's turn boundaries (S2 run-2 R-B2): the one thing an agent's own shell cannot say. */
    turn({ sid, subject, phase }) {
      if (!validSid(sid) || !validSubject(subject)) return refuse(400, 'bad-request');
      if (phase !== 'open' && phase !== 'reported') return refuse(400, 'bad-request');
      if (!liveSession(sid, subject)) return refuse(403, 'not-yours');
      // No store to keep it in = no way to hold: the relay then refuses the prompt (fail closed).
      if (!provenance) return refuse(503, 'unavailable');
      const r = provenance.noteTurn({ sid, phase });
      return r.ok ? ok({ open: r.open }) : refuse(400, 'bad-request');
    },

    audit({ kind, sid, subject, detail }) {
      if (!AGENT_AUDIT_KINDS.includes(kind)) return refuse(400, 'bad-kind');
      audit({
        kind,
        actor: validSubject(subject) ? subject : '',
        target: validSid(sid) ? sid : '',
        detail: typeof detail === 'string' ? detail : '',
      });
      return ok();
    },
  };

  return {
    gate,
    /** Run one op. Pure over the body; the HTTP adapter below is the only caller in the hub. */
    handle(body) {
      const op = body && typeof body === 'object' ? body.op : null;
      if (typeof op !== 'string' || !Object.hasOwn(ops, op)) return refuse(400, 'bad-op');
      try {
        return ops[op](body);
      } catch {
        return refuse(500, 'internal');
      }
    },
    /**
     * A person's sessions end NOW (a kick, an offboarding, a narrowing that ended their window): revoke
     * every session this hub minted a token for them. Returns how many.
     */
    revokeSubject(subject, reason = 'role-changed') {
      let n = 0;
      for (const [sid, who] of [...sessions]) {
        if (who !== subject) continue;
        revocations.revoke(sid, reason);
        sessions.delete(sid);
        n += 1;
      }
      return n;
    },
    /** Test seam. */
    sessionCount: () => sessions.size,
  };
}

// ------------------------------------------------------------- HTTP adapter

/**
 * `POST /_agent-control` for the studio child ONLY. Two gates, both required: the per-boot bearer and
 * a loopback peer. Every refusal is a bare 404.
 */
export async function handleAgentControlRoute({ request, response, method, control, token }) {
  const send = (status, payload) => {
    const body = JSON.stringify(payload);
    response
      .writeHead(status, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body),
        'X-Content-Type-Options': 'nosniff',
      })
      .end(body);
    return true;
  };
  const bearer = String(request.headers?.authorization ?? '')
    .replace(/^Bearer\s+/i, '')
    .trim();
  if (
    !control ||
    !token ||
    !LOOPBACK_ADDRESSES.has(request.socket?.remoteAddress ?? '') ||
    !sameSecret(bearer, token)
  ) {
    return send(404, { error: 'not found' });
  }
  if (method !== 'POST') return send(405, { error: 'method not allowed' });
  let raw = '';
  let size = 0;
  try {
    for await (const chunk of request) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) return send(413, { ok: false, reason: 'too-large' });
      raw += chunk.toString('utf8');
    }
  } catch {
    return send(400, { ok: false, reason: 'bad-request' });
  }
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return send(400, { ok: false, reason: 'bad-request' });
  }
  const verdict = control.handle(body);
  return send(verdict.status, verdict.body);
}
