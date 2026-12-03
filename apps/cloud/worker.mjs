// Maude Cloud control-plane Worker — Cloud Phase 12, the effects layer.
//
// THIN ON PURPOSE (DDR-196 §1): every branch delegates to a tested decision
// module (reconcile.mjs, stripe-webhook.mjs, db.mjs). If a change adds an
// `if` about business state HERE instead of THERE, the split has failed.
//
// Three routes and a cron. Deliberately no framework: a router for three
// routes is a dependency with no cargo.
//
//   GET  /health           version + D1 reachability
//   POST /webhooks/stripe  verify signature → enqueue a reconcile job. The
//                          webhook NEVER carries an instruction — it names a
//                          project, the reconciler re-derives everything.
//   (cron, hourly)         drain pending jobs + sweep every project.
//
// Queues (Phase 11 unlock) will drain the same jobs table faster; the table —
// not the queue — is the durable record either way.

import { declaredAccessOf, peerTokenDoor } from '../studio/access/scope.ts';
import {
  cellSupportsRolesV2,
  handleAccessForward,
  loadClaim,
  SERVER_UPDATE,
} from './access-forward.mjs';
import { handleAgentStartPage } from './agent-start-page.mjs';
import { handleSessionTicket } from './ai-key-handout.mjs';
import { track } from './analytics.mjs';
import { currentAccount, handleAuth } from './auth-routes.mjs';
import { deriveCellSecret, mintProjectToken, secretsMatch } from './cell-token.mjs';
import { changesFromStats, changesRecord } from './changes.mjs';
import { handleCheckoutRoutes } from './checkout-routes.mjs';
import { legacySessionClears, sessionClearCookie, sessionCookieDuplicated } from './cookies.mjs';
import {
  audit,
  enqueueReconcile,
  finishJob,
  getProject,
  getProjectBySubscription,
  listProjects,
  pendingJobs,
  saveTenant,
  tenantFromRow,
} from './db.mjs';
import { handleDeviceAuth, personalTokenAccount } from './device-auth.mjs';
import { costOf, harden, isHtml, sameSiteGate, spend } from './edge.mjs';
import {
  deletionScheduledEmail,
  deletionWarningEmail,
  projectPausedEmail,
  promoEndingEmail,
  sendEmail,
} from './email.mjs';
import { normalizeRoute } from './events.mjs';
import { mintInstallationToken } from './github-app.mjs';
import { handleHandoff } from './handoff.mjs';
import { handleHomeApi } from './home-api.mjs';
import { handleInviteRoutes } from './invites.mjs';
import { handleLinkRoutes, sweepExpiredLinks } from './links.mjs';
import { handleMentionRoutes } from './mentions.mjs';
import { applySchema } from './migrate.mjs';
import { statsDatapoints } from './operator.mjs';
import { handleOperatorRoutes } from './operator-routes.mjs';
import { ACCESS_MESSAGES, planPausedAt, planState } from './project-access.mjs';
import { handleProjectAdminRoutes } from './project-admin.mjs';
import { handleProjectRoutes } from './project-routes.mjs';
import { promoView } from './promo.mjs';
import {
  ensureCanvasDomain,
  ensureCellDomain,
  ensureProjectCanvasDomain,
  probeCellBody,
  removeCellDomain,
  restartCell,
} from './provision.mjs';
import { purgeTenantObjects } from './purge.mjs';
import { mintingConfigured, mintTenantCredentials } from './r2-creds.mjs';
import { SUSPEND_RETENTION_DAYS, settle } from './reconcile.mjs';
import { handleReport } from './report.mjs';
import { SCHEMA_SQL } from './schema.mjs';
import { handleSearch } from './search.mjs';
import { projectRefFromEvent, verifyStripeSignature } from './stripe-webhook.mjs';

// Cloud agent entrypoints (DDR-253): named RPC classes bound only to apps/agent over service
// bindings, no fetch path. AgentUsage: Task 2.6 usage accounting. AiKeyHandout: Task 1.3 key handout.
export { AgentUsage } from './agent-usage.mjs';
export { AiKeyHandout } from './ai-key-handout.mjs';

// The main module exports only handlers (the default object, functions):
// workerd treats every named export as an entrypoint, and a current local
// workerd refuses the whole script on a number or string export ("Incorrect
// type for map entry"). worker-node-imports.test.mjs pins this.
const WORKER_VERSION = 'phase-13';

// Token minting + derived-secret helpers live in cell-token.mjs since the
// dashboard grew a second caller (the Phase-20 export trigger).

/**
 * Hand a signed-in person a token for one project.
 *
 * The signing key is the SAME per-cell secret the cell already holds
 * (DDR-199 §6), so no new secret has to exist or be distributed — and the cell
 * can verify without asking anyone.
 */
async function openProject(request, env, ctx) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'invalid request' }, 400);
  }
  const projectId = String(body?.project ?? '');
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(projectId)) {
    return json({ error: ACCESS_MESSAGES['no-access'] }, 404);
  }

  // A device's personal token and a browser's session are the same person
  // through two doors (Phase 23 C2).
  const account =
    (await personalTokenAccount(env, request)) ?? (await currentAccount(request, env));
  // The claim (role + canvas grants), from D1 — an unreadable row is no access.
  const { verdict, project } = await loadClaim(env.DB, projectId, account?.id ?? null);
  if (!verdict.ok) {
    // 404 for everything that is not "sign in", so the response never
    // distinguishes a project that exists from one that does not.
    const status = verdict.reason === 'not-signed-in' ? 401 : 404;
    return json({ error: ACCESS_MESSAGES[verdict.reason] }, status);
  }
  // PAUSED BY AN OPERATOR (D1 v21): no credential is minted, for the owner or
  // anyone. The workspace is stopped and its address is down, so a token
  // would open nothing — and handing one out says "go ahead" about a project
  // somebody deliberately stopped. Said in words, not as a missing project:
  // this caller is already known to be allowed to see it.
  if (project?.hold_since != null) {
    return json({ error: ACCESS_MESSAGES.held, reason: 'paused' }, 409);
  }
  // The mint door (V2-1.7 §5.4): owner / member / viewer without grants get
  // today's v1 token, declared or not. Can view or a canvas grant needs a
  // client that declares `X-Maude-Access: 2` (else 426), Can view goes to the
  // browser door (409), and a v2 credential needs a `roles-v2` cell.
  const door = peerTokenDoor(
    { v: 1, role: verdict.role, grants: verdict.grants },
    {
      declaredAccess: declaredAccessOf(request.headers.get('x-maude-access')),
      doorUrl: `https://${projectId}.${env.CELL_ZONE ?? 'cloud.maude.sh'}`,
    }
  );
  if (door.outcome === 'update' || door.outcome === 'browser-door') {
    return json(door.body, door.status);
  }
  if (door.outcome !== 'mint') return json({ error: ACCESS_MESSAGES['no-access'] }, 404);
  if (door.v2 && !(await cellSupportsRolesV2(env, projectId))) {
    return json(SERVER_UPDATE, 409);
  }

  if (!env.CELL_SECRET_MASTER) {
    console.error('[open] CELL_SECRET_MASTER is not configured');
    return json({ error: 'This project cannot be opened right now. Try again shortly.' }, 503);
  }
  // UTF-8-first signing lives in cell-token.mjs — `btoa` throws on any
  // character above U+00FF, so a name with a Czech "ě" would break sign-in
  // for that person and nobody else; the interop test pins this.
  const { token, claims } = await mintProjectToken({
    master: env.CELL_SECRET_MASTER ?? '',
    project: projectId,
    email: account.email,
    role: door.claim.role,
    grants: door.claim.grants,
  });

  // Which DOOR somebody came through is the one thing the open path knows that
  // nothing else does — a device token means the desktop app, a cookie means
  // the browser. Neither carries who they are beyond the account id.
  track(env, ctx, {
    name: 'project_opened',
    accountId: account.id,
    projectId,
    props: { surface: request.headers.get('authorization') ? 'desktop' : 'browser' },
  });

  return json({
    token,
    role: verdict.role,
    url: `https://${projectId}.${env.CELL_ZONE ?? 'cloud.maude.sh'}`,
    expiresAt: claims.exp,
  });
}

/**
 * Issue a repository-scoped push token to ONE cell.
 *
 * Two independent checks, and both must hold:
 *   1. the caller proves it is that tenant's cell (derived secret);
 *   2. the repository it asks for is the one THAT tenant has configured.
 *
 * The second is the one that matters. Without it, any cell could ask for a
 * token to any repository the App is installed on — including repositories
 * belonging to other customers — and the first check would happily pass.
 */
async function mintForCell(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'invalid request' }, 400);
  }
  const tenant = String(body?.tenant ?? '');
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(tenant)) return json({ error: 'unauthorized' }, 401);

  const offered = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  const expected = await deriveCellSecret(env.CELL_SECRET_MASTER ?? '', tenant);
  if (!env.CELL_SECRET_MASTER || !secretsMatch(offered, expected)) {
    return json({ error: 'unauthorized' }, 401);
  }

  let configured;
  try {
    const row = await env.DB.prepare('SELECT mirror_repo FROM projects WHERE id = ?')
      .bind(tenant)
      .first();
    configured = row?.mirror_repo ?? null;
  } catch {
    configured = null;
  }
  if (!configured) return json({ error: 'no mirror is configured for this project' }, 409);

  const asked = String(body?.repository ?? '');
  // Compare against the OWNER/NAME the customer configured, not against
  // whatever the cell sent. The cell may name only the repo half; the owner
  // is never the cell's to choose.
  const [, name] = configured.split('/');
  if (asked !== name && asked !== configured) {
    return json({ error: "that repository is not this project's mirror" }, 403);
  }

  try {
    const minted = await mintInstallationToken({
      privateKeyPem: env.GITHUB_APP_PRIVATE_KEY,
      appId: env.GITHUB_APP_ID,
      installationId: env.GITHUB_APP_INSTALLATION_ID,
      repository: name,
    });
    // Never logged, never stored — issued to one caller and forgotten.
    return json({ token: minted.token, expiresAt: minted.expiresAt });
  } catch (err) {
    console.error(`[mirror-token] ${tenant}: ${err.message}`);
    return json({ error: 'a push credential could not be issued' }, 502);
  }
}

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'x-content-type-options': 'nosniff',
      ...extraHeaders,
    },
  });
}

export default {
  // `ctx` is threaded from here rather than reached for through a global
  // (Cloud Phase 26): the operator surface's audit writes and the analytics
  // datapoints both belong in `waitUntil`, so that recording what happened
  // never delays answering.
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // Every answer leaves through the same door (edge.mjs) — the gates run
    // before the router, the header floor is stamped after it. A route can
    // tighten either; none can forget them.
    if (!sameSiteGate(request, url)) {
      return harden(json({ error: 'That request did not come from Maude Cloud.' }, 403), { url });
    }
    // G-D2 S2 / defender S6 — `__Host-maude_session` twice is no session at all: refused and
    // cleared. No sibling can set a `__Host-` cookie, so this is a broken or tampered jar, never a
    // lever (duplicates of the legacy name, which siblings CAN toss, are ignored, cookies.mjs).
    if (sessionCookieDuplicated(request)) {
      const refused = harden(json({ error: 'Your sign-in is unreadable. Sign in again.' }, 401), {
        url,
      });
      refused.headers.append('set-cookie', sessionClearCookie());
      return refused;
    }
    const rule = costOf(url.pathname, request.method);
    if (rule) {
      const budget = await spend(env, request, rule);
      if (!budget.ok) {
        return harden(json({ error: 'Too many attempts. Wait a minute and try again.' }, 429), {
          url,
        });
      }
    }

    const response = await this.route(request, env, url, ctx);
    const out = harden(response, { url, html: isHtml(response) });
    // G-D2 S2 — the hard cut-over: a legacy `maude_session` is never read, and every answer to a
    // browser that still carries one clears it (the host-only cookie, plus a same-host Domain toss).
    for (const clear of legacySessionClears(request, url.hostname)) {
      out.headers.append('set-cookie', clear);
    }
    return out;
  },

  async route(request, env, url, ctx) {
    // The session, read ONCE for every surface below — including the identity
    // surface, which used to read it again for the three of its pages that
    // need it. Above the router rather than inside it, because the page-view
    // lane has to see the same answer every route sees.
    const account = await currentAccount(request, env);

    // Page views, at the ONE place the session is known — no per-route edits,
    // which is what keeps this from decaying into fourteen call sites that
    // disagree (Cloud Phase 26).
    //
    // `Accept: text/html` is the honest "this was a navigation" signal: the
    // Bearer client API and the cell's `/internal/*` calls carry no cookie and
    // ask for JSON, so neither becomes a page view. The route is a TEMPLATE
    // (`/projects/:id`), never a URL — a pathname is where a token or a search
    // term eventually turns up (events.mjs).
    if (
      request.method === 'GET' &&
      account &&
      (request.headers.get('accept') ?? '').includes('text/html')
    ) {
      track(env, ctx, {
        name: 'page_view',
        accountId: account.id,
        props: { route: normalizeRoute(url.pathname) },
      });
    }

    // Mention e-mails (Maude v2 S9.18): the cell's `/internal/mentions`
    // forward, the per-account switch, and the unsubscribe link.
    const mentionSurface = await handleMentionRoutes(request, env, { account });
    if (mentionSurface) return mentionSurface;

    // Search (the nav's field): a page of what this person may already open.
    const searchSurface = await handleSearch(request, env, { account });
    if (searchSurface) return searchSurface;

    // Cloud agent session ticket (Task 1.3): top-level, CSRF-checked form post only.
    const agentSurface =
      (await handleAgentStartPage(request, env, { account })) ??
      (await handleSessionTicket(request, env, { account }));
    if (agentSurface) return agentSurface;

    // Identity surface (pages, signup/login, Google, grant mint) — Phase 13.
    const auth = await handleAuth(request, env, { ctx, account });
    if (auth) return auth;

    // The desktop's lane (Phase 23 C): device sign-in, the Account page, and
    // the Bearer client API.
    const deviceSurface = await handleDeviceAuth(request, env, { account, ctx });
    if (deviceSurface) return deviceSurface;

    // Home's cloud source (Maude v2 S6.14, V2-1.1 §5.7): the caller's own
    // projects and "Shared with you" — Bearer device token or the session.
    const homeSurface = await handleHomeApi(request, env, { account });
    if (homeSurface) return homeSurface;

    // The one-time browser→app handoff (Phase 23 B3 / Phase 17): a code in a
    // maude:// URL, a project token only ever in a POST body.
    const handoffSurface = await handleHandoff(request, env, { account });
    if (handoffSurface) return handoffSurface;

    // Per-project control surfaces (Cloud Phase 22 / DDR-204). Before the
    // control-plane routes, because `/projects/...` is theirs.
    const projectSurface = await handleProjectRoutes(request, env, { account, ctx });
    if (projectSurface) return projectSurface;

    // Self-administration (Cloud Phase 20 + the Phase 19 settings half):
    // download everything, delete-through-export, the customer-visible
    // activity record, and where the history mirrors to.
    const adminSurface = await handleProjectAdminRoutes(request, env, { account, ctx });
    if (adminSurface) return adminSurface;

    // The fleet, for the one person allowed to see all of it (Cloud Phase 26).
    //
    // AFTER the single session read at the top of this function and reached
    // with the COOKIE-derived account only — never the two-door
    // `personalTokenAccount(...) ?? currentAccount(...)` shape openProject
    // uses, because a leaked device token must not become a fleet key. The
    // module itself does not import device-auth, and a test asserts it.
    // `reconcileNow` is handed in rather than imported by the operator module:
    // a pause or a wake goes through the SAME `runOne` the hourly sweep runs
    // (settle → save → effects), now instead of within the hour.
    const operatorSurface = await handleOperatorRoutes(request, env, {
      account,
      ctx,
      reconcileNow: (projectId) => runOne(env, projectId, { now: Date.now() }),
    });
    if (operatorSurface) return operatorSurface;

    // Accepting an invitation (Cloud Phase 22). The invite is the account:
    // one link signs somebody up AND lands them in the project.
    const inviteSurface = await handleInviteRoutes(request, env, { account, ctx });
    if (inviteSurface) return inviteSurface;

    // Share links (Maude v2 S9.8): the redeem lives on the control plane,
    // where sign-in is, at /l/<id>.<secret>.
    const linkSurface = await handleLinkRoutes(request, env, { account, ctx });
    if (linkSurface) return linkSurface;

    // The access authority (Maude v2 S9.8, V2-1.7 §5.6): a cloud cell
    // forwards /api/access/* here with its derived secret and the vouched
    // actor; the actor's role is re-decided from D1.
    const accessSurface = await handleAccessForward(request, env, { ctx });
    if (accessSurface) return accessSurface;

    // Starting a project + billing (Cloud Phase 14 / DDR-203): the wizard,
    // the Checkout return, the waiting room that settles provision-first,
    // and the Stripe-hosted billing portal handoff.
    const checkoutSurface = await handleCheckoutRoutes(request, env, { account, ctx });
    if (checkoutSurface) return checkoutSurface;

    // Opening a project (Cloud Phase 22 / DDR-204).
    //
    // The control plane is the identity provider: it decides whether this
    // person may open this project, and hands them a short-lived token the
    // cell can verify OFFLINE. The cell never decides access, and a
    // control-plane outage never locks anyone out of a token they already
    // hold — only out of getting a new one.
    if (request.method === 'POST' && url.pathname === '/projects/open') {
      return openProject(request, env, ctx);
    }

    // The mirror credential boundary (Cloud Phase 19).
    //
    // The App private key can mint for EVERY repository the App is installed
    // on. It lives here and only here; a cell asks, presenting its own derived
    // secret, and receives a token scoped to one repository for about an hour.
    // A compromised cell is then worth exactly its own mirror.
    if (request.method === 'POST' && url.pathname === '/internal/mirror-token') {
      return mintForCell(request, env);
    }

    // A cell asking who IT is (Cloud Phase 24 B1).
    //
    // THE MOST DANGEROUS THING THIS PHASE FIXED. `cellEnv()` used to read
    // `MAUDE_SEED_REPO`, `PROJECT_NAME` and `PILOT_ADMIN_EMAIL` from the
    // cells-Worker's own environment — values shared by every tenant on the
    // platform. A second customer's FIRST boot could therefore clone the
    // first customer's repository, and their workspace could be seeded with
    // somebody else's admin address. It was survivable only because there has
    // never been a second customer.
    //
    // Same derived-secret gate as the mirror endpoints: a cell can ask about
    // itself and about nothing else, because the secret it must present is
    // computed from the tenant id in the query.
    if (request.method === 'GET' && url.pathname === '/internal/cell-config') {
      const tenant = String(url.searchParams.get('tenant') ?? '');
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(tenant)) return json({ error: 'unauthorized' }, 401);
      const offered = (request.headers.get('authorization') ?? '')
        .replace(/^Bearer\s+/i, '')
        .trim();
      const expected = await deriveCellSecret(env.CELL_SECRET_MASTER ?? '', tenant);
      if (!env.CELL_SECRET_MASTER || !secretsMatch(offered, expected)) {
        return json({ error: 'unauthorized' }, 401);
      }
      let row = null;
      try {
        row = await env.DB.prepare(
          `SELECT p.name, p.seed_repo, p.state, a.email AS owner_email
             FROM projects p JOIN accounts a ON a.id = p.account_id
            WHERE p.id = ?`
        )
          .bind(tenant)
          .first();
      } catch {
        /* an unreadable row is "no per-tenant config", never another tenant's */
      }
      // The plan (A3, Maude v2 S9.15b) — its OWN query, so a D1 that has not
      // run v19 yet (no `trial_ends_at`) still hands the cell its seed repo.
      // The cell starts with MAUDE_PLAN_STATE=paused exactly when this says
      // `paused`; anything else, including "could not tell", is not paused.
      let plan = null;
      if (row && row.state !== 'purged') {
        try {
          // v21 adds Promo to the same question; a D1 that has not met v21 yet
          // answers the v19 shape below, where nothing is Promo.
          plan = await env.DB.prepare(
            'SELECT subscription_id, trial_ends_at, promo_since, promo_ends_at FROM projects WHERE id = ?'
          )
            .bind(tenant)
            .first();
        } catch {
          try {
            plan = await env.DB.prepare(
              'SELECT subscription_id, trial_ends_at FROM projects WHERE id = ?'
            )
              .bind(tenant)
              .first();
          } catch {
            /* pre-v19: no trial column, so no trial — and nothing to pause */
          }
        }
      }
      // Absent is a real answer, and the cell's fail-closed default. It must
      // never be filled in from a shared value — that is the bug this exists
      // to close.
      //
      // A PURGED tenant is described to nobody. "Everything is erased from our
      // computers" is the sentence on the delete screen; continuing to hand
      // out that project's name, seed repository and owner address afterwards
      // makes it not quite true (attacker review, 2026-08-01).
      if (row?.state === 'purged') {
        return json({ projectName: null, seedRepo: null, adminEmail: null, planState: 'none' });
      }
      return json({
        projectName: row?.name ?? null,
        seedRepo: row?.seed_repo ?? null,
        adminEmail: row?.owner_email ?? null,
        planState: planState(plan),
      });
    }

    // A cell asking for ITS OWN object-storage credentials (Cloud Phase 25
    // A-1). The bucket-wide R2 key never enters a container: the control plane
    // mints TEMPORARY credentials scoped to `tenants/<id>/`, TTL-bounded, per
    // request. Same gate as /internal/cell-config — the secret a cell offers
    // is derived from the tenant it asks about, so it can ask about itself and
    // about nothing else. Called by the cells Worker at container start and by
    // the hub itself to refresh before expiry.
    if (request.method === 'GET' && url.pathname === '/internal/cell-r2-credentials') {
      const tenant = String(url.searchParams.get('tenant') ?? '');
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(tenant)) return json({ error: 'unauthorized' }, 401);
      const offered = (request.headers.get('authorization') ?? '')
        .replace(/^Bearer\s+/i, '')
        .trim();
      const expected = await deriveCellSecret(env.CELL_SECRET_MASTER ?? '', tenant);
      if (!env.CELL_SECRET_MASTER || !secretsMatch(offered, expected)) {
        return json({ error: 'unauthorized' }, 401);
      }
      // A purged or unknown tenant gets no credentials — same posture as
      // cell-config describing purged tenants to nobody.
      let state = null;
      try {
        const row = await env.DB.prepare('SELECT state FROM projects WHERE id = ?')
          .bind(tenant)
          .first();
        state = row?.state ?? null;
      } catch {
        /* unreadable row ⇒ unknown ⇒ refuse below */
      }
      if (!state || state === 'purged') return json({ error: 'unknown tenant' }, 404);
      const minted = await mintTenantCredentials({ env, tenantId: tenant });
      if (!minted.ok) {
        // A REFUSAL THE CALLER CAN ACT ON. `retryable` + `Retry-After` are what
        // let the cell tell "come back in a minute" from "this deployment is
        // broken" — without them it fail-closes and re-mints immediately,
        // which is the restart loop an account rate limit produced on
        // 2026-09-03. The message itself stays the bounded string `r2-creds`
        // built; a cell log is not an operator console.
        return json(
          { error: minted.error, retryable: minted.retryable === true },
          minted.status ?? 502,
          minted.retryable && minted.retryAfterMs
            ? { 'retry-after': String(Math.ceil(minted.retryAfterMs / 1000)) }
            : {}
        );
      }
      return json(minted.credentials);
    }

    // A cell asking which repository it mirrors to (Cloud Phase 19). The cell
    // holds no config of its own — connecting a mirror in the dashboard needs
    // no cell restart, because the clock asks this on every tick.
    if (request.method === 'GET' && url.pathname === '/internal/mirror-config') {
      const tenant = String(url.searchParams.get('tenant') ?? '');
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(tenant)) return json({ error: 'unauthorized' }, 401);
      const offered = (request.headers.get('authorization') ?? '')
        .replace(/^Bearer\s+/i, '')
        .trim();
      const expected = await deriveCellSecret(env.CELL_SECRET_MASTER ?? '', tenant);
      if (!env.CELL_SECRET_MASTER || !secretsMatch(offered, expected)) {
        return json({ error: 'unauthorized' }, 401);
      }
      let row = null;
      try {
        row = await env.DB.prepare(
          'SELECT mirror_repo, mirror_branch, mirror_mode, mirror_folder, seed_repo, name FROM projects WHERE id = ?'
        )
          .bind(tenant)
          .first();
      } catch {
        /* an unreadable row is "no mirror", not an error the clock can act on */
      }
      // Cloud Phase 25 D1/D2 — the MODE travels with the config, because the
      // two modes are different shapes rather than two flags on one push, and
      // the cell must not have to infer which one it was asked for. NULL is
      // 'backup': every mirror that existed before this is one.
      return json({
        repository: row?.mirror_repo ?? null,
        branch: row?.mirror_branch ?? 'main',
        mode: row?.mirror_mode === 'design-sync' ? 'design-sync' : 'backup',
        folder: row?.mirror_folder ?? null,
        projectName: row?.name ?? null,
        // D3 — what the BACKUP actually contains depends on how the project
        // started, and the settings page has no other way to know.
        seededFrom: row?.seed_repo ?? null,
      });
    }

    // A cell asking whose live sessions must die (Phase 23 B2). Same derived-
    // secret gate as the mirror endpoints; the answer is emails + timestamps,
    // never tokens. `since` bounds the read — the sweep asks for a window a
    // little wider than the longest token it could have minted.
    if (request.method === 'GET' && url.pathname === '/internal/revocations') {
      const tenant = String(url.searchParams.get('tenant') ?? '');
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(tenant)) return json({ error: 'unauthorized' }, 401);
      const offered = (request.headers.get('authorization') ?? '')
        .replace(/^Bearer\s+/i, '')
        .trim();
      const expected = await deriveCellSecret(env.CELL_SECRET_MASTER ?? '', tenant);
      if (!env.CELL_SECRET_MASTER || !secretsMatch(offered, expected)) {
        return json({ error: 'unauthorized' }, 401);
      }
      const since = Number(url.searchParams.get('since') ?? 0) || 0;
      let rows = [];
      try {
        const res = await env.DB.prepare(
          'SELECT email, revoked_at FROM member_revocations WHERE project_id = ? AND revoked_at >= ? ORDER BY revoked_at'
        )
          .bind(tenant, since)
          .all();
        rows = res?.results ?? [];
      } catch {
        /* an unreadable table is an empty sweep, not an error the clock can act on */
      }
      return json({ revocations: rows.map((r) => ({ email: r.email, at: r.revoked_at })) });
    }

    // Bug-report intake (feature-bug-report-button). Deliberately BEFORE any
    // signed-in surface check — reporters need no account. report.mjs owns
    // validation, quotas, and the kill switch; the issue lands in the private
    // intake repo, never here.
    const reportSurface = await handleReport(request, env, { ctx });
    if (reportSurface) return reportSurface;

    if (request.method === 'GET' && url.pathname === '/health') {
      let d1 = 'unreachable';
      try {
        await env.DB.prepare('SELECT version FROM schema_migrations LIMIT 1').first();
        d1 = 'ok';
      } catch {
        /* reported below — health never throws */
      }
      // Cloud Phase 25 A-1 — WHICH STORAGE POSTURE THE FLEET IS ACTUALLY IN.
      //
      // Shipping the per-tenant credential path is not the same as being in
      // it: without the two secrets, minting refuses and every cell falls back
      // to the fleet-wide key it already has. That is the intended migration
      // path (fail to legacy, never to no storage) and it is also exactly how
      // a security improvement stays un-deployed for weeks with nothing to
      // show for it — the same failure the identity posture was made visible
      // to end (2026-07-30). So the posture is a fact you can read.
      return json({
        ok: d1 === 'ok',
        version: WORKER_VERSION,
        d1,
        r2Creds: mintingConfigured(env) ? 'per-tenant' : 'legacy-shared',
      });
    }

    if (request.method === 'POST' && url.pathname === '/webhooks/stripe') {
      const rawBody = await request.text();
      const verdict = await verifyStripeSignature(
        rawBody,
        request.headers.get('stripe-signature'),
        env.STRIPE_WEBHOOK_SECRET
      );
      if (!verdict.ok) {
        // One bare 400 for every failure mode; the reason goes to logs only.
        console.warn(`[webhook] rejected: ${verdict.reason}`);
        return json({ ok: false }, 400);
      }

      let event;
      try {
        event = JSON.parse(rawBody);
      } catch {
        return json({ ok: false }, 400);
      }

      const ref = projectRefFromEvent(event);
      if (!ref) return json({ ok: true, handled: false }); // acked, not acted on

      const row = ref.projectId
        ? await getProject(env.DB, ref.projectId)
        : await getProjectBySubscription(env.DB, ref.subscriptionId);
      if (!row) {
        // An event for a project we don't know is worth an alert, not a retry
        // loop — 200-ack it and record it.
        await audit(env.DB, {
          actor: 'system',
          action: 'webhook-unknown-project',
          detail: JSON.stringify({ type: event.type, ref }),
        });
        return json({ ok: true, handled: false });
      }

      await enqueueReconcile(env.DB, { projectId: row.id, reason: 'webhook' });
      return json({ ok: true, handled: true });
    }

    return json({ ok: false, error: 'not found' }, 404);
  },

  async scheduled(_event, env) {
    // Pending migrations run BEFORE the sweep. Workers have no boot hook, so
    // the hourly cron is the only place a deploy can reliably meet its own
    // schema. Phase 13 shipped without this and the live D1 stayed on v1 while
    // the code expected v2 — every signup 400'd on a missing column, and the
    // friendly error message hid it.
    try {
      await applySchema(env.DB, SCHEMA_SQL);
    } catch (err) {
      console.error(`[migrate] failed: ${err.message}`);
      return; // never reconcile against a schema we could not establish
    }
    // Share links that expired lose the grants they made (V2-1.7 §5.6) — on
    // the same clock, and never in the way of the sweep below.
    try {
      await sweepExpiredLinks(env);
    } catch (err) {
      console.error(`[links] expiry sweep: ${err.message}`);
    }
    // Cloud Phase 25 A4 — the segregated canvas origin's hostname, ensured
    // hourly rather than at deploy time. It is idempotent and it self-heals:
    // an operator never has to remember it exists, and a route deleted by
    // accident is back within the hour instead of on the next release.
    try {
      const canvas = await ensureCanvasDomain(env);
      if (!canvas.ok && canvas.error !== 'provisioning is not configured') {
        console.error(`[provision] canvas origin: ${canvas.error}`);
      }
    } catch (err) {
      // Never let the address of one surface stop the sweep that keeps
      // everybody's subscription honest.
      console.error(`[provision] canvas origin: ${err.message}`);
    }
    await reconcileSweep(env);
  },
};

/** Total time one sweep may spend on cell-reported telemetry. */
const TELEMETRY_BUDGET_MS = 60_000;

/**
 * The hourly truth pass: drain named jobs first, then sweep every project —
 * so a missed webhook costs at most one hour, never correctness (DDR-196).
 *
 * Exported for tests; contains NO decisions — fetch subscription, settle,
 * save, record. Cell side-effects (provision/suspend) become real in Phase 15;
 * until then the settled actions land in the job detail so the record shows
 * what WOULD have been done — visible, never silently dropped.
 */
export async function reconcileSweep(env, { now = Date.now() } = {}) {
  const outcomes = [];
  const seen = new Set();
  // How long this pass may spend asking cells about themselves, in total.
  // Telemetry is the sweep's least important job and the only one whose cost
  // is set by somebody else.
  const telemetryDeadline = Date.now() + TELEMETRY_BUDGET_MS;

  const jobs = await pendingJobs(env.DB);
  for (const job of jobs) {
    outcomes.push(await runOne(env, job.project_id, { jobId: job.id, now }));
    seen.add(job.project_id);
  }
  for (const row of await listProjects(env.DB)) {
    // Cloud Phase 27 — every live project's OWN canvas origin, self-healed on
    // the same clock as its hostname. A project provisioned before this address
    // existed has none, and the symptom is the confusing kind: the studio
    // opens, the file tree is right, and every canvas is empty.
    //
    // On the sweep's EXISTING iteration rather than a query of its own —
    // the sweep already knows every project, and a second `SELECT` here bought
    // nothing but a different answer for anyone counting round trips.
    if (row.state === 'active' || row.state === 'pending') {
      try {
        const r = await ensureProjectCanvasDomain(env, row.id);
        if (!r.ok && r.error !== 'provisioning is not configured') {
          console.error(`[provision] canvas origin for ${row.id}: ${r.error}`);
        }
      } catch (err) {
        // Never let one project's address stop the sweep that keeps
        // everybody's subscription honest.
        console.error(`[provision] canvas origin for ${row.id}: ${err.message}`);
      }
      // Cloud Phase 26 Stage 3/4 — what this cell HOLDS and how hard its
      // canvases are to build, straight from its own `/health`. One extra
      // fetch per live project per hour, and it is the only place the control
      // plane can learn either figure without storing design content in D1.
      //
      // Best-effort in every direction: a cell that does not answer, answers
      // badly, or runs an image that predates the counters simply contributes
      // nothing, and `statsDatapoints` emits an empty array. Unknown stays
      // unknown; the board renders an em-dash rather than a zero.
      //
      // BUDGETED FOR THE WHOLE PASS, not per cell. The latency of each probe is
      // chosen by the cell being probed, and this loop is the pass that applies
      // suspensions and sends deletion warnings — a handful of deliberately
      // slow cells must not be able to push the honest work off the end of the
      // cron. When the budget is gone the telemetry simply stops for this
      // hour; it is the most expendable thing the sweep does.
      if (Date.now() < telemetryDeadline) {
        try {
          const secret = env.CELL_SECRET_MASTER
            ? await deriveCellSecret(env.CELL_SECRET_MASTER, row.id)
            : null;
          const probed = await probeCellBody(env, row.id, {
            timeoutMs: 5000,
            secret,
            wake: false,
          });
          for (const event of statsDatapoints(row.id, probed.body)) track(env, null, event);
          // What the workspace says it can do, kept on its row (D1 v22) so the
          // People pages can offer only roles it holds without asking it. A
          // sleeping cell answers no list and the last known one stays.
          const said = probed.body?.capabilities;
          if (Array.isArray(said)) {
            const next = JSON.stringify(said.filter((c) => typeof c === 'string').slice(0, 32));
            if (next !== (row.capabilities ?? null)) {
              await env.DB.prepare('UPDATE projects SET capabilities = ? WHERE id = ?')
                .bind(next, row.id)
                .run();
            }
          }
          // How much the project was changed, per day (D1 v24) — the cell's
          // own count, kept only as far as it is believable (changes.mjs).
          // A cell that reports none of it (older image, asleep) leaves the
          // last report where it is; it ages out of the page by itself.
          const changes = changesFromStats(probed.body?.stats);
          if (changes) {
            await env.DB.prepare('UPDATE projects SET changes = ? WHERE id = ?')
              .bind(changesRecord(changes), row.id)
              .run();
          }
        } catch (err) {
          console.warn(`[stats] ${row.id}: ${err.message}`);
        }
      }
    }
    if (!seen.has(row.id)) outcomes.push(await runOne(env, row.id, { now }));
  }
  return outcomes;
}

async function runOne(env, projectId, { jobId = null, now }) {
  const row = await getProject(env.DB, projectId);
  if (!row) {
    if (jobId) await finishJob(env.DB, jobId, 'failed', 'project not found', { now });
    return { projectId, outcome: 'failed', detail: 'project not found' };
  }

  let subscription = null;
  if (row.subscription_id) {
    try {
      subscription = await fetchSubscription(env, row.subscription_id);
    } catch (err) {
      // Stripe unreachable → HALT this project, touch nothing. An outage must
      // not read as "subscription gone" (which would start the export clock).
      if (jobId) await finishJob(env.DB, jobId, 'halted', `stripe: ${err.message}`, { now });
      return { projectId, outcome: 'halted', detail: `stripe: ${err.message}` };
    }
  }

  try {
    const before = tenantFromRow(row);
    const { tenant, actions } = settle(before, subscription, { now });
    await saveTenant(env.DB, tenant, { now });
    // A scheduled deletion that the reconciler cancelled because the project is
    // being paid for: the column goes, and the log says why (never silently).
    if (before.deleteSince != null && tenant.deleteSince == null) {
      await env.DB.prepare('UPDATE projects SET delete_since = NULL WHERE id = ?')
        .bind(projectId)
        .run();
      await audit(
        env.DB,
        {
          projectId,
          actor: 'system',
          action: 'reconcile.delete-cancelled',
          detail: 'a live subscription is on the project',
        },
        { now }
      ).catch(() => {});
    }
    // The debounce clock starting or stopping is not an action, so the
    // `reconcile` row below would not record it — and "we started counting
    // toward a pause" is exactly what an owner (and an operator) should be
    // able to read BEFORE anything is paused. One row when a non-active
    // reading is first seen on a running project, one when it clears.
    if (
      before.state === 'active' &&
      tenant.state === 'active' &&
      (before.adverseSince === null) !== (tenant.adverseSince === null)
    ) {
      await audit(
        env.DB,
        {
          projectId,
          actor: 'system',
          action:
            tenant.adverseSince === null ? 'reconcile.adverse-cleared' : 'reconcile.adverse-noted',
          detail: JSON.stringify({ status: subscription?.status ?? null }),
        },
        { now }
      ).catch(() => {});
    }
    // Cloud Phase 24 B3. Until this line the settled actions were RECORDED and
    // nothing else — "become real in Phase 15" said the comment, through Phase
    // 23. So a tenant who stopped paying kept a serving cell, and the
    // export-before-teardown guarantee (DDR-193 §3) never sent itself.
    //
    // Effects run AFTER the row is saved, deliberately: an effect that fails
    // must leave a state we can re-derive on the next sweep, not a state we
    // never wrote down.
    const performed = await performActions(env, projectId, row, actions, { now });
    await applyPlanPause(env, projectId, row, { now });
    await applyPromoNotice(env, projectId, row, { now });
    const detail = actions.length ? JSON.stringify({ actions, performed }) : null;
    if (jobId) await finishJob(env.DB, jobId, 'ok', detail, { now });
    if (actions.length) {
      await audit(env.DB, {
        projectId,
        actor: 'system',
        action: 'reconcile',
        detail,
      });
    }
    return { projectId, outcome: 'ok', actions, performed };
  } catch (err) {
    // settle() throwing means a flapping loop — the one thing that must page.
    if (jobId) await finishJob(env.DB, jobId, 'failed', err.message, { now });
    await audit(env.DB, {
      projectId,
      actor: 'system',
      action: 'reconcile-failed',
      detail: err.message,
    });
    return { projectId, outcome: 'failed', detail: err.message };
  }
}

/**
 * Turn the reconciler's ACTIONS into effects — Cloud Phase 24 B3.
 *
 * THE ORDER IS NOT THE ARRAY'S ORDER, and that is the point. `reconcile()`
 * emits `suspend-cell` before `send-export` because it computes compute before
 * guarantees; performing them in that order would take the workspace away and
 * only then try to build the copy we promised — from a workspace that is no
 * longer reachable. So the export goes FIRST, always, and the teardown steps
 * go last. DDR-193 §3 is an ordering, and orderings belong in one place.
 *
 * Every effect is best-effort and reported. A sweep that throws stops the rest
 * of the fleet; a sweep that records what failed gets re-derived next hour,
 * which is the whole reason the reconciler is a fixed point.
 */
async function performActions(env, projectId, row, actions, { now }) {
  const kinds = new Set(actions.map((a) => a.kind));
  const performed = [];
  // The sweep's clock, not the wall clock. `audit()` defaults to `Date.now()`,
  // and the "have we already warned" guard below compares an audit row's `at`
  // against `state_since` — which the sweep wrote with THIS `now`. Let the two
  // diverge and the guard silently stops matching, re-sending a "two days
  // left" email on every hourly tick. Production never noticed because both
  // clocks are the wall clock there; a Stripe test-clock run is where it shows
  // up, which is also the only place anybody would try to prove the guard.
  const record = async (action, outcome, detail = null) => {
    performed.push({ action, outcome });
    await audit(env.DB, { projectId, actor: 'system', action: `do.${action}`, detail }, { now });
  };

  // 1. The guarantee, before anything that could make it impossible.
  if (kinds.has('send-export')) {
    const built = await prepareExportFor(env, projectId, row);
    if (built.ok) {
      await env.DB.prepare('UPDATE projects SET export_sent_at = ? WHERE id = ?')
        .bind(now, projectId)
        .run();
    }
    const told = built.ok
      ? await notifyOwner(env, projectId, row, 'paused', {
          deletesAt: now + SUSPEND_RETENTION_DAYS * 24 * 3600_000,
        })
      : { ok: false, error: 'no export to send' };
    await record('send-export', built.ok && told.ok ? 'ok' : 'failed', built.reason ?? told.error);
  }

  // 2. The last-chance notice. Once — the cron runs hourly and the action
  //    recurs for two days, so the audit log is the idempotence.
  if (kinds.has('warn-deletion')) {
    const warning = actions.find((a) => a.kind === 'warn-deletion');
    const already = await env.DB.prepare(
      `SELECT 1 AS x FROM audit_log
        WHERE project_id = ? AND action = 'do.warn-deletion' AND at >= ?`
    )
      .bind(projectId, Number(row.state_since ?? 0))
      .first()
      .catch(() => null);
    if (!already) {
      const told = await notifyOwner(env, projectId, row, 'warning', {
        deletesAt: warning.deletesAt,
      });
      await record('warn-deletion', told.ok ? 'ok' : 'failed', told.error);
    }
  }

  // 3. Compute. `resume` and `provision` both mean "this address must answer".
  if (kinds.has('resume-cell') || kinds.has('provision-cell')) {
    const wokeAt = Date.now();
    const routed = await ensureCellDomain(env, projectId);
    await record('resume-cell', routed.ok ? 'ok' : 'failed', routed.error);
    // Cloud Phase 26 Stage 4 — COLD START AS A NUMBER RATHER THAN AN ANECDOTE.
    //
    // The sweep is the one place that knows it just woke a sleeping cell, so
    // it is the only place that can time the wake honestly. Worth capturing
    // even if nothing else in Stage 4 ships: the studio runtime makes the cell
    // image bigger, and today the only figure anyone has for a cold start is a
    // single ~8 s observation. Baselining it BEFORE the image grows is what
    // gives the eventual regression something to be a regression against.
    //
    // A cell that never comes up records NOTHING. A timeout is not a slow cold
    // start, and folding one into the p95 would quietly turn an outage into a
    // performance figure.
    if (routed.ok) {
      const woke = await awaitCellHealthy(env, projectId, {
        since: wokeAt,
        // Same reasoning as the telemetry budget: several cells resuming in
        // one sweep would otherwise serialize into minutes of waiting, on the
        // pass that keeps everybody's subscription honest. A measurement must
        // never be able to cost the thing it measures.
        budgetMs: Math.min(30_000, Math.max(0, now + TELEMETRY_BUDGET_MS - Date.now())),
      });
      if (woke !== null) {
        track(env, null, {
          name: 'tenant_wake',
          projectId,
          measures: { coldStartMs: woke },
        });
      }
    }
    // Cloud Phase 27 — the project's own canvas origin. Its own step, and its
    // own record: a project whose shell answers but whose canvases do not is a
    // distinct, and much more confusing, kind of broken than one that is down.
    const canvasDomain = await ensureProjectCanvasDomain(env, projectId);
    await record('provision-canvas-origin', canvasDomain.ok ? 'ok' : 'failed', canvasDomain.error);
  }

  // 4. Teardown, last.
  //
  // Suspension detaches the ADDRESS and stops the container. It deliberately
  // does not touch storage: the customer's prepared copy is served by the
  // control plane straight out of object storage (`/projects/<id>/download`),
  // so "one-click export, always — including while suspended" stays true even
  // though the workspace itself is gone.
  if (kinds.has('suspend-cell')) {
    await stopCell(env, projectId);
    const detached = await removeCellDomain(env, projectId);
    await record('suspend-cell', detached.ok ? 'ok' : 'failed', detached.error);
  }

  // 5. The promised deletion. B4's purge, on the automatic path.
  //
  // ASSERTED, NOT ASSUMED. `reconcile()` decides this from a flag; here we
  // check the artefact. DDR-193 §3 makes `purged` reachable only through a
  // delivered export, and the gap between "the state machine believes one went
  // out" and "one is sitting in storage" is the gap between a guarantee and a
  // comment. A missing generation stops the destruction and says so; the next
  // sweep re-derives, and an operator can see why in the audit log.
  if (kinds.has('purge-data')) {
    const held = await listExportGenerations(env, projectId);
    if (held === null) {
      await record('purge-data', 'failed', 'could not confirm an export — refusing to purge');
    } else if (held === 0) {
      await record('purge-data', 'failed', 'no export in storage — refusing to purge');
    } else {
      const purged = await purgeTenantObjects(env.EXPORTS, projectId);
      await record(
        'purge-data',
        purged.ok ? 'ok' : 'failed',
        purged.reason ?? `${purged.deleted} objects`
      );
      if (purged.ok) await removeCellDomain(env, projectId);
    }
  }

  return performed;
}

/**
 * Time from waking a cell to its first healthy answer, or `null`.
 *
 * `null` means it never answered inside the budget — which is an OUTAGE, not a
 * slow start, and must not be recorded as one. The budget is deliberately
 * shorter than the sweep's own patience: this is a measurement, and a
 * measurement is never allowed to hold up the pass that keeps everybody's
 * subscription honest.
 */
async function awaitCellHealthy(env, projectId, { since, budgetMs = 30_000, everyMs = 1500 }) {
  const deadline = since + budgetMs;
  while (Date.now() < deadline) {
    const probed = await probeCellBody(env, projectId, { timeoutMs: 4000 });
    if (probed.state === 'healthy') return Date.now() - since;
    await new Promise((r) => setTimeout(r, everyMs));
  }
  return null;
}

/**
 * How many export generations this tenant actually has in storage.
 *
 * `null` means WE COULD NOT TELL (no binding, or the listing failed) — which
 * the caller must treat as "do not destroy anything", not as zero.
 */
async function listExportGenerations(env, projectId) {
  if (!env.EXPORTS) return null;
  try {
    const listed = await env.EXPORTS.list({
      prefix: `tenants/${projectId}/exports/`,
      limit: 1,
    });
    return (listed?.objects ?? []).length;
  } catch (err) {
    console.error(`[reconcile] ${projectId}: export listing failed — ${err.message}`);
    return null;
  }
}

/** Ask a tenant's own cell to build the take-your-work-home copy. */
async function prepareExportFor(env, projectId, row) {
  if (!env.CELL_SECRET_MASTER) return { ok: false, reason: 'no cell secret configured' };
  const owner = await ownerEmail(env, row);
  const { token } = await mintProjectToken({
    master: env.CELL_SECRET_MASTER,
    project: projectId,
    email: owner ?? 'system@maude.sh',
    role: 'owner',
    ttlMs: 10 * 60 * 1000,
  });
  try {
    const res = await fetch(
      `https://${projectId}.${env.CELL_ZONE ?? 'cloud.maude.sh'}/api/export`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(120_000),
      }
    );
    if (!res.ok) return { ok: false, reason: `export HTTP ${res.status}` };
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

async function ownerEmail(env, row) {
  try {
    const found = await env.DB.prepare('SELECT email FROM accounts WHERE id = ?')
      .bind(row.account_id)
      .first();
    return found?.email ?? null;
  } catch {
    return null;
  }
}

/** One of the two lifecycle emails (canvas board E0). */
async function notifyOwner(env, projectId, row, which, { deletesAt }) {
  const to = await ownerEmail(env, row);
  if (!to) return { ok: false, error: 'no owner address' };
  const dashboard = env.DASHBOARD_URL ?? 'https://cloud.maude.sh';
  const body = {
    projectName: row.name || projectId,
    downloadUrl: `${dashboard}/projects/${projectId}/download`,
    deletesAt,
  };
  // A deletion an operator scheduled (D1 v23) walks the same ladder but is
  // not "your subscription ended" — it says who decided and how to stop it.
  const message =
    which === 'paused'
      ? row.delete_since != null
        ? deletionScheduledEmail({ ...body, copyReady: true })
        : projectPausedEmail(body)
      : deletionWarningEmail(body);
  return sendEmail(env, { to, ...message });
}

/**
 * Stop the container so a non-paying tenant is not billed compute.
 *
 * `/_cell/restart` destroys the running container; with the address detached
 * nothing wakes it again. Best-effort: a cell that was already asleep, or a
 * data plane that is briefly unreachable, must not fail the sweep.
 */
async function stopCell(env, projectId) {
  if (!env.CELL_SECRET_MASTER) return;
  const stopped = await restartCell(env, projectId);
  if (!stopped.ok) {
    console.warn(
      `[reconcile] ${projectId}: could not stop the cell — ${stopped.reason ?? `HTTP ${stopped.status}`}`
    );
  }
}

/**
 * A trial that just ran out (A3, Maude v2 S9.15b): restart the cell ONCE, so
 * its next start reads `planState: paused` from `/internal/cell-config` and
 * the hub refuses writes with 402 plan. Env applies only at container start,
 * so without this a running cell keeps editing until it next sleeps.
 *
 * Once per expiry, and the audit log is the idempotence — the same device the
 * deletion warning uses: a `do.plan-paused` row at or after `trial_ends_at`
 * means this flip was already applied. Recorded only when the restart LANDED,
 * so an unreachable data plane is retried next hour (one call an hour, never a
 * storm). Only an `active` project: a suspended or purged one has no cell to
 * pause. Best-effort — never fails the sweep.
 */
async function applyPlanPause(env, projectId, row, { now }) {
  if (row.state !== 'active' || planState(row, { now }) !== 'paused') return;
  try {
    const already = await env.DB.prepare(
      `SELECT 1 AS x FROM audit_log
        WHERE project_id = ? AND action = 'do.plan-paused' AND at >= ?`
    )
      // Measured from the clock that ran out — the trial's end, or a Promo's.
      // Free time moves `trial_ends_at` LATER, so a pause recorded for the old
      // date no longer matches and the new expiry is applied in its turn.
      .bind(projectId, Number(planPausedAt(row)))
      .first();
    if (already) return;
    const restarted = await restartCell(env, projectId);
    if (!restarted.ok) {
      console.warn(
        `[plan] ${projectId}: restart for the pause did not land — ${restarted.reason ?? `HTTP ${restarted.status}`}`
      );
      return;
    }
    await audit(
      env.DB,
      {
        projectId,
        actor: 'system',
        action: 'do.plan-paused',
        detail: row.promo_since != null ? 'promo ended' : 'trial ended',
      },
      { now }
    );
  } catch (err) {
    console.error(`[plan] ${projectId}: ${err.message}`);
  }
}

/**
 * "Promo ends on <date>" — once, PROMO_NOTICE_DAYS before a Promo's end date
 * (canvas 16, cl-promo-owner: "the owner hears 30 days before").
 *
 * The audit log is the idempotence, keyed by the END DATE itself: a row
 * `do.promo-ending` carrying this date means this date was announced. An
 * operator who moves the date gets a new announcement for the new one. Sent
 * only when the mail went out, so a provider outage is retried next hour.
 * Best-effort — never fails the sweep.
 */
async function applyPromoNotice(env, projectId, row, { now }) {
  const promo = promoView(row, { now });
  if (!promo?.endingSoon || row.state !== 'active') return;
  try {
    const already = await env.DB.prepare(
      `SELECT 1 AS x FROM audit_log
        WHERE project_id = ? AND action = 'do.promo-ending' AND detail = ?`
    )
      .bind(projectId, String(promo.endsAt))
      .first();
    if (already) return;
    const to = await ownerEmail(env, row);
    if (!to) return;
    const dashboard = env.DASHBOARD_URL ?? 'https://cloud.maude.sh';
    const told = await sendEmail(env, {
      to,
      ...promoEndingEmail({
        projectName: row.name || projectId,
        endsAt: promo.endsAt,
        billingUrl: `${dashboard}/account/billing`,
      }),
    });
    if (!told.ok) return;
    await audit(
      env.DB,
      { projectId, actor: 'system', action: 'do.promo-ending', detail: String(promo.endsAt) },
      { now }
    );
  } catch (err) {
    console.error(`[promo] ${projectId}: ${err.message}`);
  }
}

async function fetchSubscription(env, subscriptionId) {
  const res = await fetch(`https://api.stripe.com/v1/subscriptions/${subscriptionId}`, {
    headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
  });
  if (res.status === 404) return null; // deleted at Stripe — a real answer
  if (!res.ok) throw new Error(`subscription fetch ${res.status}`);
  return res.json();
}
