// The cloud-cell agent's credential — plan feature-cloud-cell-agent-byok, Task 1.4,
// with the S1 security-review amendments (D-S1, D-S2, A-S6).
//
// WHAT IT IS. The agent sidecar (Part 2) edits a project through the cell's own
// HTTP API, as a MEMBER of that project, on behalf of one person. It is handed
// this token, never the person's session, never the hub secret. Same HMAC shape
// as `render-token.mjs`, with the differences the review asked for:
//
//   1. ITS OWN KEY. Signed with a key derived from the hub secret under a
//      distinct label (`deriveAgentKey`), so a render token can never verify as
//      an agent token and the reverse. A prefix (`mxa1.`) makes the dispatch
//      unambiguous before any MAC is computed.
//   2. SHORT-LIVED AND REVOCABLE. TTL ≤ 15 min, re-minted by the cell while the
//      session lives; a per-session revocation set (`agent-revocations.mjs`,
//      durable) is consulted on EVERY use.
//   3. CAPPED AT MEMBER. An owner's session gets member rights (the C4
//      frame-cap precedent). The role claim is informational: the role is
//      RE-READ from the project's membership (`roleFor`) on every read and
//      every write, run through the one role matrix, and never trusted from the
//      token. A person who stops being able to edit loses the SESSION (it is
//      revoked on the spot), not just the request.
//   4. A ROUTE ALLOW-LIST. An agent token reaches the handful of routes the
//      checkout and the edit loop need (`AGENT_ROUTES`), and nothing else:
//      no members, grants, links, settings, export-as-zip, `/_config`, sync/git,
//      trash purge, history restore, project delete, upload sessions, or the
//      legacy asset aliases. Anything unlisted is refused, including routes
//      that did not exist when this file was written.
//   5. DESTRUCTIVE WRITES NEED A NONCE (D-S2, A-S6). The agent's own Bash tool
//      can `curl` the cell and skip any confirmation card in the sidecar, so
//      the CELL enforces it: a destructive request needs a one-time nonce the
//      person's BROWSER confirmed, bound to the cell's own canonical
//      description of the action. The agent supplies its own description to the
//      card, so the nonce is bound to the cell's, never the agent's, text.
//
// THE NONCE IS A PRIMITIVE HERE, NOT A FLOW. `mintConfirmNonce` /
// `verifyConfirmNonce` / `describeAgentAction` and the enforcement in
// `authorizeAgentRequest` are complete and tested; the browser card, the
// confirm endpoint that calls `mintConfirmNonce` after the person clicks, and
// the proposal-operation descriptions arrive with Tasks 2.4 / 2.5.
//
// WHAT IS NOT HERE: the sidecar, the relay that carries the token, the cell
// membership lookup (`roleFor` is injected), and the wiring in server.mjs
// (see the hand-back's patch requests).

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { classifyProjectFile, isProjectFileShape } from './file-membership.mjs';
import { can, projectRoleForAccount, rankOf } from './role-matrix.mjs';

/** The most an agent token may live. Short: the revocation set is the second line, not the first. */
export const AGENT_TOKEN_TTL_MS = 15 * 60 * 1000;
/** The highest role an agent ever acts as, whatever the person's own (S1 D-S1). */
export const AGENT_ROLE_CAP = 'member';
/** A confirmation is a click away; it expires quickly. */
export const CONFIRM_NONCE_TTL_MS = 2 * 60 * 1000;
/** Clock skew tolerated on `iat` (same process mints and verifies, so this is slack, not a feature). */
const IAT_SKEW_MS = 60 * 1000;

export const AGENT_TOKEN_PREFIX = 'mxa1.';
export const CONFIRM_NONCE_PREFIX = 'mxc1.';
/** The header the sidecar's request carries the browser-confirmed nonce in. */
export const CONFIRM_HEADER = 'x-maude-confirm';

const SID_RE = /^[A-Za-z0-9_-]{8,64}$/;

// -------------------------------------------------------------------- keys

/**
 * A key derived from the hub secret for ONE purpose and ONE project
 * (domain separation). The label never collides with the render token's key,
 * which is the raw secret, so no token minted for another surface verifies here.
 */
export function deriveAgentKey(secret, project, purpose = 'agent-token') {
  if (!secret) throw new Error('a hub secret is required to derive an agent key');
  return createHmac('sha256', String(secret))
    .update(`maude-agent:${purpose}:v1:${project}`)
    .digest();
}

const mac = (key, payload) => createHmac('sha256', key).update(payload).digest('base64url');

function macMatches(key, payload, presented) {
  const a = Buffer.from(String(presented));
  const b = Buffer.from(mac(key, payload));
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Split `<prefix><b64 payload>.<mac>` and check the MAC. Returns the parsed claims or a reason. */
function open(prefix, key, token) {
  if (typeof token !== 'string' || !token.startsWith(prefix)) return { reason: 'missing' };
  const rest = token.slice(prefix.length);
  const cut = rest.lastIndexOf('.');
  if (cut <= 0) return { reason: 'malformed' };
  const payload = Buffer.from(rest.slice(0, cut), 'base64url').toString('utf8');
  if (!macMatches(key, payload, rest.slice(cut + 1))) return { reason: 'bad-signature' };
  try {
    const claims = JSON.parse(payload);
    if (!claims || typeof claims !== 'object') return { reason: 'malformed' };
    return { claims };
  } catch {
    return { reason: 'malformed' };
  }
}

const seal = (prefix, key, claims) => {
  const payload = JSON.stringify(claims);
  return `${prefix}${Buffer.from(payload).toString('base64url')}.${mac(key, payload)}`;
};

// ------------------------------------------------------------------- roles

/**
 * The role an agent acts as for a person holding `role`: the project role,
 * capped at member. `null` when the person holds no project role (or one the
 * matrix does not know) — an unknown role gets nothing.
 */
export function effectiveAgentRole(role) {
  const r = projectRoleForAccount(role);
  if (!r) return null;
  return rankOf(r) > rankOf(AGENT_ROLE_CAP) ? AGENT_ROLE_CAP : r;
}

// ------------------------------------------------------------------- token

/** Whether a bearer is shaped like an agent token (a cheap dispatch — NOT a verification). */
export function isAgentToken(token) {
  return typeof token === 'string' && token.startsWith(AGENT_TOKEN_PREFIX);
}

/**
 * Mint a token for one agent session.
 *
 * `role` is the person's current project role; it is capped here and must still
 * hold `summon` (Can edit) afterwards, or nothing is minted. Pass `revocations`
 * to refuse a re-mint for a session that has been ended.
 */
export function mintAgentToken({
  secret,
  project,
  sid,
  subject,
  role,
  revocations = null,
  now = Date.now(),
  ttlMs = AGENT_TOKEN_TTL_MS,
}) {
  if (!secret) throw new Error('a hub secret is required to mint an agent token');
  if (!project || typeof project !== 'string') throw new Error('an agent token names a project');
  if (typeof sid !== 'string' || !SID_RE.test(sid))
    throw new Error('an agent token names a session');
  if (typeof subject !== 'string' || !subject || subject.length > 320) {
    throw new Error('an agent token names the person it acts for');
  }
  const eff = effectiveAgentRole(role);
  if (!eff || !can(eff, 'summon')) throw new Error('only a person who can edit may run an agent');
  if (revocations?.isRevoked(sid)) throw new Error('this agent session has ended');
  const ttl = Math.min(AGENT_TOKEN_TTL_MS, Math.max(1_000, Math.floor(Number(ttlMs) || 0)));
  return seal(AGENT_TOKEN_PREFIX, deriveAgentKey(secret, project), {
    k: 'agent',
    v: 1,
    sid,
    sub: subject,
    p: project,
    r: eff,
    iat: now,
    e: now + ttl,
  });
}

/**
 * Verify a token's signature, shape, project, lifetime and revocation. It says
 * nothing about what the person may do NOW — that is `resolveAgentSession`.
 *
 * `revocations` is REQUIRED: a verifier that cannot consult the set must not
 * answer ok (an omitted store is a refusal, never a pass).
 *
 * @returns {{ ok: true, sid: string, subject: string, project: string, mintedRole: string, issuedAt: number, expiresAt: number } | { ok: false, reason: string }}
 */
export function verifyAgentToken({ secret, token, project, revocations, now = Date.now() }) {
  if (!secret || !project) return { ok: false, reason: 'missing' };
  if (!revocations) return { ok: false, reason: 'no-revocation-store' };
  const opened = open(AGENT_TOKEN_PREFIX, deriveAgentKey(secret, project), token);
  if (!opened.claims) return { ok: false, reason: opened.reason };
  const c = opened.claims;
  if (c.k !== 'agent' || c.v !== 1) return { ok: false, reason: 'malformed' };
  if (typeof c.sid !== 'string' || !SID_RE.test(c.sid)) return { ok: false, reason: 'malformed' };
  if (typeof c.sub !== 'string' || !c.sub) return { ok: false, reason: 'malformed' };
  const iat = Number(c.iat);
  const exp = Number(c.e);
  if (!Number.isFinite(iat) || !Number.isFinite(exp)) return { ok: false, reason: 'malformed' };
  // A lifetime beyond the cap is not one this module minted.
  if (exp - iat > AGENT_TOKEN_TTL_MS || exp <= iat) return { ok: false, reason: 'malformed' };
  if (iat > now + IAT_SKEW_MS) return { ok: false, reason: 'malformed' };
  if (c.p !== project) return { ok: false, reason: 'wrong-project' };
  if (exp < now) return { ok: false, reason: 'expired' };
  if (iat <= revocations.floor) return { ok: false, reason: 'revoked' };
  if (revocations.isRevoked(c.sid)) return { ok: false, reason: 'revoked' };
  return {
    ok: true,
    sid: c.sid,
    subject: c.sub,
    project: c.p,
    mintedRole: c.r,
    issuedAt: iat,
    expiresAt: exp,
  };
}

/** The body a hub answers an agent bearer with when agents are not wired in (or on the canvas origin). */
export const AGENT_REFUSAL_DISABLED = Object.freeze({
  error: 'Agent access is not enabled on this project.',
  reason: 'agent-disabled',
});

const REFUSE = {
  invalid: (reason) => ({
    ok: false,
    status: 401,
    body: { error: 'This agent session is not valid.', reason: 'agent-token', detail: reason },
  }),
  revoked: () => ({
    ok: false,
    status: 403,
    body: { error: 'This agent session has ended.', reason: 'agent-revoked' },
  }),
  role: () => ({
    ok: false,
    status: 403,
    body: {
      error: 'The person this agent works for can no longer edit this project.',
      reason: 'agent-role',
    },
  }),
  // DDR-253 amendment (2026-12-02): no cloud agent in a project with a canvas-only audience.
  linkGuests: () => ({
    ok: false,
    status: 403,
    body: { error: 'The AI is off while this project is shared by link.', reason: 'link-guests' },
  }),
  route: () => ({
    ok: false,
    status: 403,
    body: { error: 'An agent may not use this route.', reason: 'agent-route' },
  }),
  capability: () => ({
    ok: false,
    status: 403,
    body: { error: 'An agent may not do this here.', reason: 'agent-capability' },
  }),
};

/**
 * Turn a token into a live session, re-reading the person's role NOW.
 *
 *  - invalid / expired / wrong project → 401;
 *  - revoked → 403;
 *  - the person no longer holds a role that can edit → the session is REVOKED
 *    (it stays dead if the role comes back) and 403;
 *  - otherwise `{ ok, match }` where `match` is shaped like a verified peer
 *    token (`claimForMatch` reads `access`), carrying the CAPPED role.
 *
 * `roleFor(subject, project)` is the cell's membership lookup: the person's
 * CURRENT project role, or null when they are not a member. It must be
 * synchronous. A throw, a promise, or an unknown role refuses (fail closed).
 *
 * @param {{ secret: string, token: string, project: string, revocations: object, roleFor: (subject: string, project: string) => (string|null), audienceBlocked?: (() => boolean)|null, now?: number }} ctx
 */
export function resolveAgentSession({
  secret,
  token,
  project,
  revocations,
  roleFor,
  audienceBlocked = null,
  now = Date.now(),
}) {
  let v;
  try {
    v = verifyAgentToken({ secret, token, project, revocations, now });
  } catch {
    return REFUSE.invalid('unreadable');
  }
  if (!v.ok) return v.reason === 'revoked' ? REFUSE.revoked() : REFUSE.invalid(v.reason);

  // DDR-253 amendment (2026-12-02): while the project has a canvas-only audience (a link guest, a canvas
  // grant), no agent session lives — on ANY door, reads included, because this resolver is the one every
  // door asks. The session is revoked (it stays dead when the guest leaves); a lookup that throws counts as
  // an audience (fail closed). The cross-canvas copy hold stays behind this as defence in depth.
  let blocked = false;
  try {
    blocked = typeof audienceBlocked === 'function' ? audienceBlocked() === true : false;
  } catch {
    blocked = true;
  }
  if (blocked) {
    try {
      revocations.revoke(v.sid, 'link-guests');
    } catch {
      /* the request is refused either way */
    }
    return REFUSE.linkGuests();
  }

  let current;
  try {
    current = typeof roleFor === 'function' ? roleFor(v.subject, project) : null;
  } catch {
    return REFUSE.role();
  }
  if (current && typeof current.then === 'function') return REFUSE.role();
  const role = effectiveAgentRole(current);
  if (!role || !can(role, 'summon')) {
    try {
      revocations.revoke(v.sid, 'role-changed');
    } catch {
      /* the request is refused either way; a store that cannot write is loud elsewhere */
    }
    return REFUSE.role();
  }
  return {
    ok: true,
    sid: v.sid,
    subject: v.subject,
    role,
    match: {
      source: 'agent',
      label: `${v.subject}'s AI`,
      role,
      scope: '*',
      readOnly: false,
      access: { v: 1, role },
      agent: { sid: v.sid, sub: v.subject },
    },
  };
}

/**
 * Wrap a hub `verify(token)` so an agent token resolves to its (re-read,
 * capped) peer match and every other token goes through unchanged. A handler
 * that authenticates its own bearer then sees the same member the gate did.
 * The ROUTE allow-list is the gate's job (`authorizeAgentRequest`), run once in
 * front of every handler.
 */
export function withAgentVerify(verify, agent) {
  return (token) => {
    if (!isAgentToken(token)) return verify(token);
    if (!agent) return null;
    const r = resolveAgentSession({ ...agent, token });
    return r.ok ? r.match : null;
  };
}

// ------------------------------------------------------------- route list

const ACCEPTED_RE = (route) =>
  new RegExp(`^/api/projects/[A-Za-z0-9._-]{1,128}/v1/${route}(?:/[A-Za-z0-9_-]{1,128})?$`);

const READ = new Set(['GET', 'HEAD']);

/** The file door's rel for `/api/file/<rel>`; same rules as `file-door.mjs parseFileDoorPath` (pinned by test). */
export function relFromFileDoorPath(pathname) {
  const prefix = '/api/file/';
  if (typeof pathname !== 'string' || !pathname.startsWith(prefix)) return null;
  const raw = pathname.slice(prefix.length);
  if (!raw) return null;
  let rel;
  try {
    rel = raw
      .split('/')
      .map((s) => decodeURIComponent(s))
      .join('/');
  } catch {
    return null;
  }
  if (rel.length === 0 || rel.length > 512) return null;
  if (rel.startsWith('/') || rel.includes('\\') || rel.includes('\0')) return null;
  if (rel.split('/').includes('..') || rel.split('/').includes('.')) return null;
  return rel;
}

/** `<prefix><something>` with no empty, `.` or `..` segment in the something (the handler re-checks; this is the cheap fence). */
function hasCleanTail(pathname, prefix) {
  if (!pathname.startsWith(prefix) || pathname.length === prefix.length) return false;
  return !pathname
    .slice(prefix.length)
    .split('/')
    .some(
      (s) =>
        s === '' ||
        s === '.' ||
        s === '..' ||
        s.includes('\\') ||
        s.includes('%2e') ||
        s.includes('%2E') ||
        s.includes('%2f') ||
        s.includes('%2F')
    );
}

/** A file an agent may put or delete at the file door: an asset (inert media), nothing else. */
const isAssetRel = (rel) =>
  rel !== null && isProjectFileShape(rel) && classifyProjectFile(rel) === 'inert-media';

/**
 * THE ALLOW-LIST. Each entry: which methods, which path, and the capability the
 * person's CURRENT role must hold. `destructive` entries also need the
 * browser-confirmed nonce. A request matching no entry is refused.
 *
 * Canvas source, `.meta.json` and the board are the DOCUMENT lane's, written
 * through the accepted-revisions proposals door (the kernel judges every
 * operation per canvas); the file door carries only assets for an agent. Canvas
 * deletion is an operation INSIDE a proposal, so it is the proposal handler's
 * to describe and confirm (Task 2.4) — this list cannot see a body.
 */
export const AGENT_ROUTES = Object.freeze([
  // ---- reads the checkout and the edit loop need ------------------------------
  { id: 'files-manifest', methods: READ, cap: 'read', match: (p) => p === '/api/files' },
  { id: 'journal', methods: READ, cap: 'read', match: (p) => p === '/api/journal' },
  {
    id: 'file-read',
    methods: READ,
    cap: 'read',
    match: (p) => relFromFileDoorPath(p) !== null,
  },
  { id: 'file-limits', methods: READ, cap: 'read', match: (p) => p === '/api/file-limits' },
  { id: 'project-config', methods: READ, cap: 'read', match: (p) => p === '/api/project-config' },
  { id: 'project-format', methods: READ, cap: 'read', match: (p) => p === '/api/project-format' },
  { id: 'comments-read', methods: READ, cap: 'read', match: (p) => p === '/api/comments' },
  {
    id: 'project-file-bytes',
    methods: READ,
    cap: 'export',
    match: (p) => hasCleanTail(p, '/_project-file/'),
  },
  { id: 'asset-read', methods: READ, cap: 'export', match: (p) => hasCleanTail(p, '/assets/') },
  {
    id: 'accepted-bootstrap',
    methods: READ,
    cap: 'export',
    match: (p) => ACCEPTED_RE('bootstrap').test(p),
  },
  { id: 'accepted-lane', methods: READ, cap: 'export', match: (p) => ACCEPTED_RE('lane').test(p) },
  {
    id: 'accepted-blobs',
    methods: READ,
    cap: 'export',
    match: (p) => ACCEPTED_RE('blobs').test(p),
  },
  {
    id: 'proposals-read',
    methods: READ,
    cap: 'read',
    match: (p) => ACCEPTED_RE('proposals').test(p),
  },

  // Task 2.8 — who last wrote what and through which channel (agent bearer only: agent-provenance-door.mjs).
  { id: 'provenance-read', methods: READ, cap: 'read', match: (p) => p === '/api/provenance' },

  // ---- writes ---------------------------------------------------------------
  // The sidecar reports what the agent opened this turn (the session and person come from the token).
  {
    id: 'reads-report',
    methods: new Set(['POST']),
    cap: 'edit',
    match: (p) => p === '/api/agent/reads',
  },
  // Canvas source, `.meta.json`, the board: a proposal (the kernel judges each operation).
  {
    id: 'proposal-write',
    methods: new Set(['POST']),
    cap: 'edit',
    match: (p) => ACCEPTED_RE('proposals').test(p),
  },
  // An asset at the file door.
  {
    id: 'asset-write',
    methods: new Set(['PUT']),
    cap: 'edit',
    match: (p) => isAssetRel(relFromFileDoorPath(p)),
  },
  // Deleting an asset: destructive, needs the browser-confirmed nonce.
  {
    id: 'asset-delete',
    methods: new Set(['DELETE']),
    cap: 'edit',
    destructive: true,
    match: (p) => isAssetRel(relFromFileDoorPath(p)),
  },
]);

/** The allow-list entry for a request, or null. HEAD is a GET. */
export function matchAgentRoute(method, pathname) {
  const m = String(method ?? '').toUpperCase();
  if (typeof pathname !== 'string' || !pathname.startsWith('/')) return null;
  for (const entry of AGENT_ROUTES) {
    if (entry.methods.has(m) && entry.match(pathname)) return entry;
  }
  return null;
}

// ----------------------------------------------------------------- nonce

/**
 * The CELL's canonical description of a request, the only text a confirmation
 * binds to. Callers that know more than the path (a proposal's operations, a
 * content hash, the author of the last edit) pass it as `detail`; the browser
 * card renders this same string, so what the person approves is what the cell
 * will do. Deterministic: the same request describes identically every time.
 */
export function describeAgentAction({ method, path, detail = null }) {
  const m = String(method ?? '').toUpperCase();
  const rel = relFromFileDoorPath(path);
  const target = rel !== null ? `file:${rel}` : `path:${path}`;
  const text = `${m} ${target}`;
  return detail === null || detail === undefined ? text : `${text} ${JSON.stringify(detail)}`;
}

const digest = (action) => createHash('sha256').update(String(action), 'utf8').digest('hex');

/**
 * The cell mints this AFTER the person's browser confirmed `action` (a string
 * the cell itself produced with `describeAgentAction`). It is good for exactly
 * that action, for this session and person, once, for two minutes.
 */
export function mintConfirmNonce({
  secret,
  project,
  sid,
  subject,
  action,
  now = Date.now(),
  ttlMs = CONFIRM_NONCE_TTL_MS,
}) {
  if (!secret) throw new Error('a hub secret is required to mint a confirmation');
  if (typeof action !== 'string' || !action) throw new Error('a confirmation binds to an action');
  if (typeof sid !== 'string' || !SID_RE.test(sid))
    throw new Error('a confirmation names a session');
  const ttl = Math.min(CONFIRM_NONCE_TTL_MS, Math.max(1_000, Math.floor(Number(ttlMs) || 0)));
  return seal(CONFIRM_NONCE_PREFIX, deriveAgentKey(secret, project, 'agent-confirm'), {
    k: 'agent-confirm',
    v: 1,
    sid,
    sub: subject,
    p: project,
    a: digest(action),
    j: randomBytes(16).toString('base64url'),
    e: now + ttl,
  });
}

/**
 * Check a nonce against the action the cell computed for the request in hand,
 * and SPEND it. A nonce for a different action, session, person or project, an
 * expired one, one signed with another key (the token key included), and a
 * replay are all refused.
 *
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function verifyConfirmNonce({
  secret,
  nonce,
  project,
  sid,
  subject,
  action,
  revocations,
  now = Date.now(),
}) {
  if (!secret || !revocations) return { ok: false, reason: 'missing' };
  const opened = open(
    CONFIRM_NONCE_PREFIX,
    deriveAgentKey(secret, project, 'agent-confirm'),
    nonce
  );
  if (!opened.claims) return { ok: false, reason: opened.reason };
  const c = opened.claims;
  if (c.k !== 'agent-confirm' || c.v !== 1 || typeof c.j !== 'string') {
    return { ok: false, reason: 'malformed' };
  }
  const exp = Number(c.e);
  if (!Number.isFinite(exp) || exp < now) return { ok: false, reason: 'expired' };
  if (c.p !== project || c.sid !== sid || c.sub !== subject) {
    return { ok: false, reason: 'wrong-session' };
  }
  if (typeof c.a !== 'string' || c.a !== digest(action)) {
    return { ok: false, reason: 'wrong-action' };
  }
  if (revocations.isRevoked(sid)) return { ok: false, reason: 'revoked' };
  // The spend is the LAST check: a refused request must not burn the nonce.
  if (!revocations.spend(c.j, exp)) return { ok: false, reason: 'replayed' };
  return { ok: true };
}

// -------------------------------------------------------------- the gate

/**
 * Everything the access gate asks of an agent request, in one place.
 *
 * Order: token + role (re-read NOW) → allow-list → capability → destructive
 * nonce. The route check runs for EVERY agent request, including paths the
 * route table classifies as "no capability check": an agent token must never
 * pass a route merely because the table says that route authenticates itself.
 *
 * @param {{
 *   secret: string, token: string, project: string, revocations: object,
 *   roleFor: (subject: string, project: string) => (string|null),
 *   method: string, path: string, confirm?: string|null, detail?: unknown,
 *   now?: number,
 * }} ctx
 * @returns {{ ok: true, capability: string, role: string, match: object, route: string }
 *         | { ok: false, status: number, body: object }}
 */
export function authorizeAgentRequest(ctx) {
  const { method, path, confirm = null, detail = null, now = Date.now() } = ctx;
  const session = resolveAgentSession({ ...ctx, now });
  if (!session.ok) return session;
  const entry = matchAgentRoute(method, path);
  if (!entry) return REFUSE.route();
  if (!can(session.role, entry.cap)) return REFUSE.capability();
  if (entry.destructive) {
    const action = describeAgentAction({ method, path, detail });
    const verdict = confirm
      ? verifyConfirmNonce({
          secret: ctx.secret,
          nonce: confirm,
          project: ctx.project,
          sid: session.sid,
          subject: session.subject,
          action,
          revocations: ctx.revocations,
          now,
        })
      : { ok: false, reason: 'missing' };
    if (!verdict.ok) {
      return {
        ok: false,
        status: 403,
        body: {
          error: 'This needs the person to confirm it first.',
          reason: 'confirm-required',
          action,
          detail: verdict.reason,
        },
      };
    }
  }
  return {
    ok: true,
    capability: entry.cap,
    role: session.role,
    match: session.match,
    route: entry.id,
  };
}
