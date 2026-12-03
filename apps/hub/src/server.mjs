#!/usr/bin/env node
import { rememberReturnTo } from './return-to.mjs';
import { unloadByIdentity } from './unload-by-identity.mjs';

// Maude Hub — self-hostable Yjs sync backend.
//
// Phase 9 (v1.1). Hocuspocus over PartyKit — see
// .ai/archive/decisions/DDR-052-hocuspocus-over-partykit-for-hub.md.
// Admin auth architecture — see DDR-053-hub-admin-auth-architecture.md.
//
// Environment (consumed only when run as a CLI / main module):
//   PORT                    listen port (default 1234)
//   DATA_DIR                tokens.db + hub.db dir (default ./data)
//   HUB_SECRET              escape-hatch token; the token store is primary
//   HUB_INSECURE_HTTP       if '1', allow plaintext HTTP to a public host (testing)
//   HUB_PUBLIC_URL          base URL printed in admin / bootstrap logs
//   HUB_ADMIN_RATE_LIMIT    'off' disables the per-IP rate limiter (dev only)
//   HUB_CONN_RATE_LIMIT     valid-token WS auths per label per minute (default 600)
//   HUB_ASSET_WRITE_RATE_LIMIT  authenticated asset writes per label per minute (default 600)
//   HUB_FILE_READ_RATE_LIMIT  authenticated file-plane reads per label per minute (default 1800)
//
// Auth: the SQLite token store (tokens.db, HMAC-SHA256 at rest — Task 6) is
// checked first; HUB_SECRET is a fallback for headless / scripted setups. With
// NEITHER configured the hub runs in permissive dev mode and warns on every
// connect. Connections are rate-limited to 100 auths/min per token; the hub
// refuses to boot over plaintext HTTP to a non-loopback host (TLS upstream).
//
// Admin: /admin serves a vanilla-JS single-page UI (src/admin/). /admin/api/*
// JSON routes mint tokens, rotate them, list peers, and report hub status.
// Bootstrap key (single-use, 24h TTL, no reissue post-consume per DDR-053)
// lets the first admin claim the hub without typing HUB_SECRET.
//
// Per DDR-053 hardening:
//   - Bearer-only admin auth (no ?secret= query).
//   - Atomic single-use bootstrap (POSIX rename-to-consume).
//   - Scope-bound tokens (default scope = label; documentName must match).
//   - Rotate kicks active WS sessions for the rotated label.
//   - CSP + X-Frame-Options + Referrer-Policy on /admin*.
//   - Per-IP rate limit (5/60s) on /admin/api/bootstrap + 401s.
//   - readJsonBody enforces Content-Type, body timeout, proto-pollution guard.
//   - All log lines that interpolate user data go through sanitizeForLog.

import { Buffer } from 'node:buffer';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

import { SQLite } from '@hocuspocus/extension-sqlite';
import { Server } from '@hocuspocus/server';
import { legacyClaim, resolveAccess } from '../../studio/access/scope.ts';
import { canvasSlugFromRel } from '../../studio/canvas-slug.ts';
import {
  DOC_REFUSAL_REASON,
  docContextFields,
  docDoor,
  PRESENCE_ROLE_CAPABILITY,
  peerAccess,
  stampHubRole,
  stripSummon,
} from './access-docs.mjs';
import { createPokeVisibility, registerKnownCanvases } from './access-files.mjs';
import { claimForMatch, isProjectOwnerMatch, planPausedFromEnv } from './access-gate.mjs';
import { ADMIN_CSS, ADMIN_HTML, ADMIN_JS, adminAssetsLoaded } from './admin-assets.mjs';
import {
  generateAdminSecret,
  readAdminSecret,
  rotateAdminSecret,
  writeAdminSecret,
} from './admin-auth.mjs';
import {
  adminActorFor,
  describeMe,
  handleTeamAdminRoutes,
  selfServicePeople,
  sessionAdminAllowed,
} from './admin-people.mjs';
import {
  AGENT_CONTROL_PATH,
  createAgentControl,
  createRoleLookup,
  handleAgentControlRoute,
} from './agent-control.mjs';
import {
  AGENT_READS_PATH,
  handleAgentProvenanceRoutes,
  PROVENANCE_PATH,
} from './agent-provenance-door.mjs';
import { openAgentRevocations } from './agent-revocations.mjs';
import { withAgentVerify } from './agent-token.mjs';
import { assetPrefixFromEnv } from './asset-key.mjs';
import {
  createHydrateBudget,
  createWriteBehind,
  hydrateAssets,
  hydrateFiles,
  transientFailures,
  writeBehindKey,
} from './asset-lane.mjs';
import { createAssetPresence } from './asset-presence.mjs';
import {
  handleAssetProbeRoute,
  handleAssetRoute,
  handleCheckoutAssetRoute,
  parseAssetPath,
  parseCheckoutAssetPath,
} from './assets.mjs';
import { countSyncedChange, recordAudit } from './audit-log.mjs';
import {
  handleAuthRoutes,
  handleUserAdminRoutes,
  permissiveDevAuthDisabled,
} from './auth-routes.mjs';
import {
  backupSummary,
  fileTarget,
  IDENTITY_CONFLICT,
  prefixedTarget,
  runBackup,
  scheduleBackups,
  sweepStaleSnapshots,
  targetFromConfig,
  targetFromEnv,
} from './backup.mjs';
import { readBackupStatus, sizeWords, writeBackupStatus } from './backup-status.mjs';
import { maybeIssueOnBoot, verifyAndConsume } from './bootstrap.mjs';
import {
  BROWSER_SESSION_COOKIE,
  cookieValue,
  handleBrowserAuth,
  handleOidc,
} from './browser-auth.mjs';
import {
  checkBundleIdentity,
  formatIdentityFailure,
  identityForHealth,
  readStudioReleaseVersion,
} from './bundle-identity.mjs';
import { createCellChangeSignal } from './cell-change-signal.mjs';
import {
  answerRevocationNudge,
  handleExportRoute,
  scheduleMirror,
  scheduleRevocationSweep,
} from './cell-ops.mjs';
import {
  changeStats,
  createAcceptedChanges,
  mergeChangeStats,
  syncedChangeStats,
  withChanges,
} from './change-stats.mjs';
import { clientIpFor, parseTrustedProxies } from './client-ip.mjs';
import { projectTokenKey, verifyAccessToken } from './cloud-identity.mjs';
import { designRootFor } from './design-root.mjs';
import { DESKTOP_SIGNIN_CAPABILITY } from './desktop-signin.mjs';
import { diskReportSync, installCrashHandlers } from './disk.mjs';
import { groupCanvases } from './doc-namespace.mjs';
import { createDocsTail } from './docs-tail.mjs';
import { createDocumentEvents } from './document-events.mjs';
import {
  DOCUMENT_PATH_PREFIX,
  DOCUMENTS_PATH,
  handleDocumentItemRoute,
  handleDocumentsRoute,
} from './documents.mjs';
import { createDsGrantRoutes, createDsGrantStore, DS_GRANTS_CAPABILITY } from './ds-grants.mjs';
import {
  createDsLibraryRoutes,
  createDsLibraryUsage,
  DS_LIBRARY_CAPABILITY,
} from './ds-library.mjs';
import { embedSignInPage, isEmbedPageRequest, parseEmbedOrigins } from './embed-page.mjs';
import { endedSessionReason } from './ended-sessions.mjs';
import {
  ASSET_ADDED_CAPABILITY,
  FILE_CLASSES_V2_CAPABILITY,
  FILE_DEPTH_V2_CAPABILITY,
  FILE_DOOR_PREFIX,
  FILE_LIMITS_PATH,
  handleFileDoor,
  handleFileLimits,
} from './file-door.mjs';
import {
  FILES_PATH,
  handleFilesRoute,
  handleProjectFileRoute,
  listProjectFiles,
  PROJECT_FILE_PREFIX,
  readCanvasGroups,
  registerClassHolds,
} from './file-manifest.mjs';
import {
  createFilesPoke,
  createSocketKeepalive,
  dropCtlAwareness,
  isFilesCtlDoc,
  withoutCtlPersistence,
} from './files-ctl.mjs';
import { seedFirstUserOnBoot } from './first-user.mjs';
import { createGitRunner } from './git-runner.mjs';
import { HISTORY_FILE_PATH, HISTORY_PATH, handleHistoryRoutes } from './history.mjs';
import {
  createJournalTail,
  handleJournalRoutes,
  JOURNAL_ADOPT_PATH,
  JOURNAL_PATH,
  JOURNAL_REPORT_PATH,
  OWNER_DELETE_SOURCE,
  OWNER_PURGE_SOURCE,
  openJournal,
  quarantineFlatCanvasTwins,
  quarantineStaleInert,
  reportLostFiles,
  walkImport,
  walkIntervalFromEnv,
} from './journal.mjs';
import { createKnownCanvasesFile, storedGrantCanvases } from './known-canvases.mjs';
import { LOOPBACK_HOSTS, sanitizeForLog } from './log-safety.mjs';
import {
  cacheBudgetFor,
  createMaterializer,
  handleMaterializeRoute,
  MATERIALIZE_PATH,
} from './materializer.mjs';
import { assertStrictIsSurvivable, oidcConfig } from './oidc-routes.mjs';
import { stripPresent } from './present-strip.mjs';
import {
  handleProjectConfigDoor,
  PROJECT_CONFIG_PATH,
  restoreProjectConfigAtBoot,
} from './project-config-door.mjs';
import {
  createAcceptedRevisions,
  declaredFormatFromRequest,
  declaredFormatFromUrl,
  FORMAT_REFUSAL,
  FORMAT_ROUTE,
} from './project-transactions/hub-integration.mjs';
import { openRemoteProjectStore } from './project-transactions/store-remote.mjs';
import { openSqliteProjectStore } from './project-transactions/store-sqlite.mjs';
import { createRateStore } from './rate-store.mjs';
import { canvasTokenTtlMs, mintRenderToken, verifyRenderToken } from './render-token.mjs';
import { isRevoked } from './revocations.mjs';
import { isReadOnlyRole, ROLES } from './role-matrix.mjs';
import { createAccessService, withRolesV2 } from './routes-v2/access.mjs';
import { COMMENTS_PATH, createMentionForwarder } from './routes-v2/comments.mjs';
import { runHubRoutes } from './routes-v2/index.mjs';
import {
  createRenderJobsRoutes,
  RENDER_JOBS_CAPABILITY,
  renderDoorEnabled,
} from './routes-v2/render-jobs.mjs';
import {
  createVotesPoke,
  createVotesRoutes,
  stripVoteAwareness,
  VOTES_CAPABILITY,
} from './routes-v2/votes.mjs';
import { RUNS_CAPABILITY, sanitizeHoldingAwareness } from './runs-routes.mjs';
import { defaultS3Source } from './s3-creds.mjs';
import { seedRepo } from './seed-repo.mjs';
import { DEFAULT_HUB_NAME, readSettings, writeSettings } from './settings.mjs';
import { createStudioChild } from './studio-child.mjs';
import {
  doorVerdict,
  isCanvasHost,
  isHubOwned,
  PAUSED_MESSAGE,
  servicePage,
  signInRefusal,
  signInUrl,
} from './studio-door.mjs';
import { createStudioProxy, sessionKeyFor } from './studio-proxy.mjs';
import { tenantStats } from './tenant-stats.mjs';
import {
  addToken,
  assertValidLabel,
  listTokenLabels,
  matchesScope,
  readTokens,
  recordTokenUse,
  removeToken,
  revokeTokensForOwner,
  rotateToken,
  setAgentVerifier,
  tokensDbPath,
  verifyToken,
} from './tokens.mjs';
import { clearTombstone, isTombstoned, listTombstones, recordTombstone } from './tombstones.mjs';
import { handleUploadSessions, UPLOADS_PREFIX } from './upload-sessions.mjs';
import { countLinkedOidc } from './users.mjs';
import { BACKUP_PREFIX, conversionGate, createV2Conversion } from './v2-convert.mjs';
import { createWorkspaceAgent, slugFromDocName } from './workspace-agent.mjs';
import { checkoutCanvasPathsIn } from './workspace-files.mjs';
import { ensureWorkspaceId } from './workspace-identity.mjs';
import { channelOfMatch, createAudienceLookup, openWriteProvenance } from './write-provenance.mjs';

const HUB_VERSION = readOwnVersion();

/**
 * What the workspace half did at boot, as facts a human can read.
 *
 * A CELL HAS NO CONSOLE — its stdout reaches nobody an operator can ask, and
 * `wrangler tail` shows the Worker, not the container. During Cloud Phase 15
 * the only way to answer "did the seed clone work?" was to watch a bucket for
 * ten minutes and infer from what appeared. That is a guess, not a diagnosis.
 *
 * Facts only: states and counts, never a URL (a seed URL carries a token) and
 * never a path. Safe on the unauthenticated /health, which is the point — when
 * you need this, authentication is usually the thing that is broken.
 */
const bootReport = {
  seed: null,
  history: null,
  assets: null,
  assetsRestored: null,
  // Phase 0 (cell materializer) — the boot hydrate's progress, and whether a
  // disk error escaped somewhere and the hub chose to stay up rather than exit.
  hydrate: null,
  degraded: null,
};
const DOCUMENT_NAME_REGEX = /^[A-Za-z0-9._/-]{1,256}$/;
const PUBLIC_URL_REGEX = /^https?:\/\/[^\s;'"<>`]+$/;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 5;
// DDR-102 rate-limit redesign. The original single 100/min-per-label bucket
// was an anti-brute-force control, but it throttled VALID tokens: under WS
// multiplexing the hub still authenticates once per DOCUMENT, so two peers
// booting an 83-canvas project burst ~166 valid auths and pinned the bucket
// forever (the 2026-06-11 permission-denied storm). Brute force is about
// INVALID attempts — so the buckets split:
//   - valid-token auths: per label, generous (default 600/min, env
//     HUB_CONN_RATE_LIMIT) — legitimate peers can't starve sync.
//   - invalid-token attempts: per IP, tight (100/min) — the brute-force
//     control the old bucket was meant to be.
export const CONN_RATE_LIMIT_MAX = 600;
export const INVALID_CONN_RATE_LIMIT_MAX = 100;
/**
 * Documents one socket may have mid-authentication at once. Hocuspocus 4.3
 * defaults this to 100 and CLOSES the socket past it — and the studio carries
 * a whole project on one socket (DDR-102), authenticating every document the
 * moment it opens. A 123-canvas copy was cut off, reconnected, re-sent all 123
 * and was cut off again, 4 618 times in one session: it never synced, and each
 * lap spent the designer's whole per-label allowance (the 2026-09-16
 * certification run). The limit guards an unauthenticated socket's memory,
 * which the queue caps below still bound in bytes, so size it for the largest
 * project a hub serves rather than for a stranger.
 */
export const MAX_PENDING_DOCUMENTS = 4096;
// The same split, one lane over: AUTHENTICATED asset writes (DDR-217 desktop
// push). The 2026-08-10 security review correctly demanded metering the valid
// PUT, but wired it to the 5/min per-IP admin bucket — so a first link of a
// real project (alligators: 182 assets, HEAD-first) 429'd after ~5 files and
// the persisted window meant rebooting did not help (RCA 2026-08-11). Per
// LABEL, generous: a peer must be able to finish its own sweep in one boot.
// Byte volume is bounded elsewhere (MAX_PUT_BYTES + PUT_SESSION_BUDGET in
// assets.mjs) — this bucket bounds REQUEST RATE, nothing else.
export const ASSET_WRITE_RATE_LIMIT_MAX = 600;
// Issue #204 — AUTHENTICATED FILE-PLANE READS (`/_project-file/` GETs, the journal cursor, the
// presence report), per label per minute. These borrowed the WRITE ceiling (600) when they got their
// own bucket, and on a first sync that is the wall: a new Mac pulling its own 5 000-file project at
// 10 requests a second needs ≥ 8.5 minutes before a single byte of bandwidth matters, and the 2.0.x
// client (200 files per 20 s tick + its cursor reads) already ran into it (`HTTP 429` in the field).
// 1 800 (30/s) lets a member's first sync run at the speed of the link. Still a ceiling — this bucket
// bounds REQUEST RATE per credential, and what a request costs is bounded elsewhere: bytes by the
// per-file cap, bucket work by the materializer's 4 fill slots and its 15 s deadline (a cold miss
// beyond those is a cheap 503, not more R2 traffic), and the credential reads only what its own
// scope already lets it read. The value is advertised in `/api/file-limits` (`readsPerMinute`) so a
// client paces itself under it instead of discovering it as a 429; an older client never asks.
export const FILE_READ_RATE_LIMIT_MAX = 1800;
// Activity feed (admin console): bounded in-memory ring buffer. Ephemeral —
// lost on restart, NOT a persisted audit trail (DDR-097). Caps memory.
export const ACTIVITY_CAP = 200;

/**
 * @typedef {Object} HubConfig
 * @property {number} [port]
 * @property {string} [dataDir]
 * @property {string} [secret]
 * @property {string} [publicUrl]
 * @property {boolean} [insecureHttp]  allow plaintext HTTP to a public host (testing only)
 * @property {boolean} [verbose]
 * @property {boolean} [rateLimit]  default true; set false in tests/dev
 * @property {number} [connRateLimit]  valid-token auths per label per minute (default CONN_RATE_LIMIT_MAX; env HUB_CONN_RATE_LIMIT)
 * @property {number} [invalidConnRateLimit]  invalid-token attempts per IP per minute (default INVALID_CONN_RATE_LIMIT_MAX; tests only)
 * @property {number} [assetWriteRateLimit]  authenticated asset writes per label per minute (default ASSET_WRITE_RATE_LIMIT_MAX; env HUB_ASSET_WRITE_RATE_LIMIT)
 * @property {number} [fileReadRateLimit]  authenticated file-plane reads per label per minute (default FILE_READ_RATE_LIMIT_MAX; env HUB_FILE_READ_RATE_LIMIT)
 * @property {number} [maxPendingDocuments]  documents one socket may have mid-authentication (default MAX_PENDING_DOCUMENTS; tests emulate older hubs with 100)
 */

/**
 * DDR-102 — build an auth-rejection error whose REASON crosses the wire.
 * Hocuspocus' connection handler propagates `error.reason ?? 'permission-denied'`
 * to the peer's onAuthenticationFailed — a plain `new Error(message)` carries
 * no `.reason`, so peers used to see only the generic fallback (the incident's
 * RC4: the client hint pointed at scopes while the real cause was the rate
 * limit). Old peers ignore the richer reason — interop-safe.
 *
 * @param {string} reason
 * @returns {Error & { reason: string }}
 */
function authError(reason) {
  const err = /** @type {Error & { reason: string }} */ (new Error(reason));
  err.reason = reason;
  return err;
}

/**
 * Build (but don't yet start) a Hocuspocus instance against the given config.
 * Callers run `await instance.listen()` and `await instance.destroy()`.
 *
 * @param {HubConfig} [config]
 */
/** Methods that cannot change anything, so a read-only session may use them. */
const READ_ONLY_SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// The writes a READ-ONLY session may still make (Cloud Phase 25 C1) are no longer
// a path allowlist here: each route's row in `routes-v2/` names its capability
// (`/auth/logout` + `/auth/browser/signout` → session, `/api/export` → export),
// and `access-gate.mjs` asks the one matrix (S9.3). The handler-less
// `/api/studio/comments` string went with it; the comment door is
// `POST /api/comments` (S9.7), whose row says `comment` (routes-v2/comments.mjs).

/**
 * The HTTP write doors a writer of the wrong FILE FORMAT is refused at
 * (V2-1.12 §5.4 / §5.11 F2): the file plane (single PUT/DELETE door, upload
 * sessions, the legacy asset aliases), the project config, document deletion
 * and revival, and comments. Proposals answer for themselves (a final
 * rejection, hub-integration.mjs); `/api/project-format` is how the format
 * changes and is never gated by it; `/_asset-probe` is a read sent as POST.
 * Reads, sign-in/out and export stay open.
 */
export function formatGatedWritePath(path, prefixes) {
  if (path === prefixes.projectConfig) return true;
  if (path === COMMENTS_PATH) return true;
  return (
    path.startsWith(prefixes.fileDoor) ||
    path.startsWith(prefixes.uploads) ||
    path.startsWith(prefixes.document) ||
    path.startsWith('/assets/') ||
    path.startsWith('/_asset-file/')
  );
}

export function createHub(config = {}) {
  const port = config.port ?? 1234;
  const dataDir = config.dataDir ?? resolve(process.cwd(), 'data');
  const secret = config.secret ?? '';
  const publicUrl = config.publicUrl ?? `http://localhost:${port}`;
  const verbose = config.verbose ?? true;
  const rateLimit = config.rateLimit ?? true;
  const insecureHttp = config.insecureHttp ?? false;
  // DDR-102 — valid-token auth ceiling (per label per minute).
  const connRateLimitMax = config.connRateLimit ?? CONN_RATE_LIMIT_MAX;
  const invalidConnRateLimitMax = config.invalidConnRateLimit ?? INVALID_CONN_RATE_LIMIT_MAX;
  // RCA 2026-08-11 — authenticated asset-write ceiling (per label per minute).
  const assetWriteRateLimitMax = config.assetWriteRateLimit ?? ASSET_WRITE_RATE_LIMIT_MAX;
  // Issue #204 — authenticated file-plane read ceiling (per label per minute).
  const fileReadRateLimitMax = config.fileReadRateLimit ?? FILE_READ_RATE_LIMIT_MAX;
  const startedAt = Date.now();
  // The sign-in doors' environment and the provider transport. Config only —
  // never read from env themselves: a test or the local smoke hands the hub an
  // in-memory issuer here, because the real transport refuses loopback and
  // plain http by design (oidc-egress.mjs) and that guard is not to be loosened.
  const doorEnv = config.env ?? process.env;
  const oidcFetch = config.oidcFetch ?? undefined;
  /** One event into the kept activity log (audit-log.mjs). Never throws. */
  const audit = (event) => recordAudit(dataDir, event);
  /**
   * The in-memory feed AND the kept log, from the event shape the feed has
   * always had. `join` / `leave` stay in memory only: one per document per
   * connection is presence, not history.
   */
  const note = (evt) => {
    pushActivity(activity, evt);
    if (evt.type === 'join' || evt.type === 'leave') return;
    const self = evt.type === 'login' || evt.type === 'logout' || evt.type === 'invite-redeem';
    audit({
      kind: evt.kind ?? evt.type,
      actor: evt.actor ?? (self ? evt.user : ''),
      target: evt.user,
      detail: evt.doc,
    });
  };

  // DDR-053 §5: refuse to boot if publicUrl can be weaponized into shell
  // injection on operators who copy-paste from the admin UI.
  if (!PUBLIC_URL_REGEX.test(publicUrl)) {
    throw new Error(
      `invalid publicUrl: ${JSON.stringify(publicUrl)} — must match ${PUBLIC_URL_REGEX}`
    );
  }

  // Task 6 (transport hardening): refuse to serve a PUBLIC hub over plaintext
  // HTTP. TLS terminates upstream (Fly auto-cert / Caddy ACME / Cloudflare /
  // Tailscale Funnel) so the hub itself sees http://, but HUB_PUBLIC_URL must
  // declare https:// for any non-loopback host. Loopback (local dev) is exempt;
  // HUB_INSECURE_HTTP=1 overrides for explicit non-TLS testing.
  if (!insecureHttp) {
    const u = new URL(publicUrl);
    if (u.protocol === 'http:' && !LOOPBACK_HOSTS.has(u.hostname)) {
      throw new Error(
        `refusing to serve a public hub over plaintext HTTP (publicUrl=${publicUrl}). Set HUB_PUBLIC_URL to an https:// URL (TLS terminates at your proxy), or set HUB_INSECURE_HTTP=1 for local-only testing.`
      );
    }
  }

  // ---- OIDC boot gate (Track C) --------------------------------------------
  //
  // Refuse to start on a broken or dangerous identity config, rather than
  // discovering it at the first sign-in. Two cases: an incomplete config (a
  // mode set with a missing issuer/secret/allowlist), and `strict` with nobody
  // linked — which locks the operator out of their own box with no way back but
  // editing env on the host.
  {
    const oidc = oidcConfig(doorEnv);
    if (oidc.enabled && oidc.errors.length) {
      throw new Error(`refusing to start: HUB_OIDC_MODE is set but ${oidc.errors[0]}`);
    }
    if (oidc.enabled) {
      assertStrictIsSurvivable(oidc, { linkedAccounts: countLinkedOidc(dataDir) });
    }
  }

  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
  const sqlitePath = join(dataDir, 'hub.db');
  // F2 (wave B) — a live, not-yet-stored document is advertised only once it
  // holds content (`liveDocHasContent`). Read at request time: `server` is
  // declared below.
  const liveHasContent = (name) => liveDocHasContent(server?.hocuspocus?.documents?.get?.(name));
  const listDocs = () => listCanvases(sqlitePath, peers, { liveHasContent });

  /** @type {Map<string, { socketId: string, documentName: string, user: string, connectedAt: number, connection: any }>} */
  const peers = new Map();

  // Cloud Phase 2 Task 2 — trusted proxies. Empty by default, which keeps the
  // DDR-053 §6 stance ("X-Forwarded-For is not trusted") byte-for-byte intact
  // for anyone who does not opt in.
  const trustedProxies = parseTrustedProxies(process.env.HUB_TRUSTED_PROXIES);
  if (trustedProxies.length > 0 && verbose) {
    console.warn(
      `[hub] trusting X-Forwarded-For from ${trustedProxies.length} configured proxy range(s)`
    );
  }
  /** The address a rate-limit bucket is keyed by (see client-ip.mjs). */
  const clientIp = (request) => clientIpFor(request, trustedProxies);

  // Persistent sliding-window limiter. In-memory buckets reset on restart,
  // which made "crash the hub, keep guessing" a free counter reset.
  const rateStore = createRateStore(dataDir);

  // Cloud Phase 2 Task 3 — scheduled doc-store backups. No destination
  // configured ⇒ no backups, and that is a quiet no-op rather than a boot
  // failure: a laptop hub genuinely does not need one. Verify with
  // `maude hub restore-drill` — a backup nobody has restored is a hypothesis.
  // The bucket the asset proxy reads from. Same env set as backups — one
  // storage configuration per hub, not two.
  // A-1: in a platform cell the credentials are TEMPORARY and self-refresh
  // through the control plane; on a self-hosted hub the source is the same
  // static env config as ever. Everything below asks the source per
  // operation instead of pinning boot-time values.
  const s3Source = defaultS3Source();
  // Boot-time snapshot — answers "is a backup destination configured" and
  // provides the describe string. In BOTH credential modes the env carries a
  // valid initial config at boot (static keys, or the fresh mint the DO
  // injected), so this is safe to resolve once.
  const bootTarget = targetFromEnv();
  // G3b — legacy documents survive a HARD kill: every stored document is also
  // written behind to object storage, and a wake replays it over the restored
  // generation (docs-tail.mjs). Nothing is written in accepted mode, where the
  // project store is durable before it acknowledges.
  const docsTail = createDocsTail({
    // Resolved per write against the credentials valid NOW (a cell's are
    // temporary), exactly like the backup schedule's target.
    target: bootTarget ? async () => targetFromConfig(process.env, await s3Source.config()) : null,
    // Whose entries these are at a shared bucket root (review A4); under a
    // dedicated prefix the keyspace is ours by construction.
    workspaceId: () => ensureWorkspaceId(dataDir),
    shared: !process.env.MAUDE_BACKUP_PREFIX,
    writing: () => !accepted?.acceptedMode?.(),
    isGone: (name) => isTombstoned(dataDir, name),
  });
  const backupTarget = bootTarget
    ? async () => targetFromConfig(process.env, await s3Source.config())
    : null;
  const backupIntervalMs = Number(process.env.MAUDE_BACKUP_INTERVAL_MS ?? 6 * 3600_000);
  // Phase 0 F5 — durability as STATE, not as a log line. A hub that refuses to
  // write because another workspace owns the keyspace is protecting its peer
  // and protecting nothing of its own; that has to be visible where an
  // operator looks, or we have swapped a loud data-loss for a silent
  // no-durability. Never `/health` (liveness, unauthenticated, and a restart
  // policy would cycle a hub that is up and serving).
  const durability = {
    configured: Boolean(bootTarget),
    target: bootTarget?.describe ?? null,
    prefix: process.env.MAUDE_BACKUP_PREFIX || null,
    state: bootTarget ? 'pending' : 'not-configured',
    lastGeneration: null,
    lastOkAt: null,
    // How many generations the target holds — from its own listing, or null
    // until that has been read.
    kept: null,
    conflictWith: null,
    message: null,
    at: null,
  };
  // ── THE TRUTH ABOUT BACKUPS IS NOT THIS PROCESS'S MEMORY (backup-status.mjs).
  // The schedule's first tick is a whole interval after boot, so everything
  // above is "pending" for six hours after every restart unless it is seeded:
  // from the status file now (the last attempt and the last success, as this
  // hub recorded them), and from the target's own listing just below.
  {
    const known = readBackupStatus(dataDir);
    if (bootTarget && known.lastOk) {
      durability.state = 'ok';
      durability.lastOkAt = known.lastOk.at;
      durability.lastGeneration = known.lastOk.prefix ?? null;
    }
    if (
      bootTarget &&
      known.lastAttempt?.ok === false &&
      known.lastAttempt.at >= (known.lastOk?.at ?? 0)
    ) {
      durability.state =
        known.lastAttempt.code === IDENTITY_CONFLICT ? 'identity-conflict' : 'failed';
      durability.message = known.lastAttempt.message ?? null;
      durability.conflictWith = known.lastAttempt.conflictWith ?? null;
      durability.at = known.lastAttempt.at;
    }
  }
  // A process stopped mid-snapshot leaves its scratch copy of the database
  // behind (hundreds of MB each, on the disk the documents live on). Nothing of
  // THIS process exists yet, so everything with the prefix is stale.
  {
    const swept = sweepStaleSnapshots(dataDir);
    if (swept.removed) {
      console.log(
        `[hub] removed ${swept.removed} unfinished backup snapshot(s) left in the data folder (${sizeWords(swept.bytes)})`
      );
    }
  }
  durability.intervalMs = bootTarget ? backupIntervalMs : null;
  let backupSummaryAt = 0;
  let backupSummaryInFlight = null;
  /** How long the target's listing is trusted between backups. */
  const BACKUP_SUMMARY_TTL_MS = 5 * 60_000;
  /**
   * Every backup attempt ends here — `runBackup`'s `onAttempt` — whichever
   * kind it was: on the schedule, the last one on shutdown, the one before a
   * conversion. One row in Activity (made, with its size; or failed, with the
   * reason), and for the regular keyspace the status file.
   */
  const noteBackup = (kind) => (a) => {
    // Not attempted at all (too big for the stop window): said, not counted as a failure.
    if (a.skipped) {
      audit({ kind: 'backup', actor: 'Server', detail: `Shutdown backup skipped: ${a.message}` });
      return;
    }
    const before = kind === 'before-conversion';
    audit({
      kind: 'backup',
      actor: 'Server',
      detail: a.ok
        ? `${before ? 'Backup before moving to Maude 2 made' : 'Backup made'} · ${sizeWords(a.bytes)}`
        : `Backup failed: ${a.message}`,
    });
    if (before) return; // its own keyspace; not "the last backup" of the schedule
    writeBackupStatus(dataDir, {
      lastAttempt: {
        at: Date.now(),
        ok: a.ok,
        ...(a.ok ? {} : { message: a.message, code: a.code, conflictWith: a.conflictWith }),
      },
      ...(a.ok ? { lastOk: { at: a.at, prefix: a.prefix, bytes: a.bytes } } : {}),
    });
    if (a.ok) {
      durability.state = 'ok';
      durability.lastOkAt = a.at;
      durability.lastGeneration = a.prefix;
      durability.message = null;
    } else {
      durability.state = a.code === IDENTITY_CONFLICT ? 'identity-conflict' : 'failed';
      durability.message = a.message;
      durability.conflictWith = a.conflictWith ?? null;
      durability.at = Date.now();
    }
    // The listing changed (or should have): read it again — and a read that
    // is in flight right now started before this, so it must not count as fresh.
    backupEpoch += 1;
    backupSummaryAt = 0;
  };
  let backupEpoch = 0;
  /**
   * Read what the target itself holds and fold it into `durability`: how many
   * generations, the newest one's time. A generation this hub has no record of
   * (it was stopped between the upload and its own bookkeeping, or its disk is
   * new) is adopted — and logged once, so Activity is not missing a backup
   * that exists. Cached; an attempt invalidates it. Never throws.
   */
  const refreshBackupSummary = async () => {
    if (!backupTarget) return;
    // Wait out a read in flight, then check again: it may predate the last backup.
    for (let round = 0; round < 3; round++) {
      if (backupSummaryInFlight) {
        await backupSummaryInFlight;
        continue;
      }
      if (Date.now() - backupSummaryAt < BACKUP_SUMMARY_TTL_MS) return;
      backupSummaryInFlight = readBackupSummary();
    }
  };
  const readBackupSummary = async () => {
    const epoch = backupEpoch;
    try {
      const s = await backupSummary(await backupTarget());
      durability.kept = s.count;
      durability.listError = null;
      const known = readBackupStatus(dataDir);
      if (s.lastAt && s.lastPrefix !== known.lastOk?.prefix && s.lastAt > (known.lastOk?.at ?? 0)) {
        audit({
          kind: 'backup',
          actor: 'Server',
          at: s.lastAt,
          detail: `Backup made${s.lastBytes ? ` · ${sizeWords(s.lastBytes)}` : ''} · found in the backup place at startup`,
        });
        writeBackupStatus(dataDir, {
          lastOk: { at: s.lastAt, prefix: s.lastPrefix, bytes: s.lastBytes },
        });
      }
      if (s.lastAt && s.lastAt >= (durability.lastOkAt ?? 0)) {
        durability.lastOkAt = s.lastAt;
        durability.lastGeneration = s.lastPrefix;
      }
      // A generation newer than the failure on record means the failure is over.
      const failedAt = durability.state === 'failed' ? (durability.at ?? 0) : 0;
      if (durability.state === 'pending' || (failedAt && (s.lastAt ?? 0) > failedAt)) {
        durability.state = s.count > 0 ? 'ok' : 'pending';
      }
    } catch (err) {
      durability.listError = String(err?.message ?? err).slice(0, 200);
    } finally {
      backupSummaryAt = epoch === backupEpoch ? Date.now() : 0;
      backupSummaryInFlight = null;
    }
  };
  void refreshBackupSummary();
  const stopBackups = scheduleBackups({
    dataDir,
    target: backupTarget,
    intervalMs: backupTarget ? backupIntervalMs : 0,
    // Activity + the status file: one place, for every kind of attempt.
    onAttempt: noteBackup('regular'),
    // The first backup comes minutes after boot — unless a good one is recent
    // enough that the regular schedule will do (a restart is not a reason to
    // upload everything again).
    skipFirst: () => {
      const at = readBackupStatus(dataDir).lastOk?.at ?? durability.lastOkAt ?? 0;
      return Date.now() - at < backupIntervalMs / 2;
    },
    onStatus: (s) => {
      durability.state = s.state;
      durability.at = s.at;
      durability.message = s.message ?? null;
      durability.conflictWith = s.conflictWith ?? null;
      // `lastOkAt` is the GENERATION's own time, set by `noteBackup` — not the
      // moment this callback ran, which a restart could never read back.
      if (s.state === 'ok') durability.lastGeneration = s.generation;
    },
    // Cloud Phase 15 — the checkout rides in the same generation as the
    // databases. A cell's disk is ephemeral, so a history that is not in the
    // backup is a history that lasts until the next migration.
    repoDir: process.env.MAUDE_REPO_DIR || null,
    run: process.env.MAUDE_REPO_DIR ? createGitRunner() : null,
    // The generation now carries `journal.db` up to this head, so the R2 tail
    // can start again from here (DDR-226 §3). Guarded on both sides: replay
    // skips rows at or below the restored head, so a missed rotation is a
    // longer tail, never a wrong journal.
    beforeGeneration: () => docsTail.beginGeneration(),
    onGeneration: async (_generation, covered) => {
      if (journal && journalTail) await journalTail.rotate(journal.head());
      await docsTail.endGeneration(covered);
    },
  });
  if (backupTarget) {
    // Seconds below a minute: `every 0 min` (what a 15 s test interval printed)
    // reads as "never", which is the opposite of the truth.
    const every =
      backupIntervalMs < 60_000
        ? `${Math.round(backupIntervalMs / 1000)} s`
        : `${Math.round(backupIntervalMs / 60000)} min`;
    console.log(`[hub] backups → ${bootTarget.describe} every ${every}`);
  }

  /** Per-IP rate limit buckets (admin API): ip → { count, windowStart } */
  const rateBuckets = new Map();

  /** Per-IP buckets for `GET /api/file-limits` alone: ip → { count, windowStart }. Its OWN map
   *  (and its own `file-limits:` keyspace in the rate store): every linked desktop asks once per sync
   *  start WITH a valid token, and on the shared map above those reads spent the address's
   *  sign-in allowance — the next `/auth/login` from that Mac was a 429 (p8-cloud-attach-regress). */
  const fileLimitsBuckets = new Map();

  /** Per-token rate limit buckets (valid WS auth): label → { count, windowStart } */
  const connBuckets = new Map();

  /** Per-token rate limit buckets (authenticated asset writes): label → { count, windowStart } */
  const assetWriteBuckets = new Map();

  /** Per-token rate limit buckets (authenticated file-plane reads): label → { count, windowStart }.
   *  Its OWN map, deliberately: a fresh link pulls a whole design system in one
   *  pass (the RCA-2026-08-11 lesson), and that burst must not eat the asset
   *  WRITE budget of the same label. Same generous per-label ceiling. */
  const fileReadBuckets = new Map();

  /** Activity feed ring buffer (newest last). Bounded to ACTIVITY_CAP. */
  const activity = [];

  // Cloud Phase 16 — the headless workspace agent (server-owned git history).
  //
  // Workspace mode ONLY, and that restriction is the point. A laptop hub sits
  // beside a developer who has their own git and commits when they mean to; a
  // second committer writing into their working tree would be a hostile
  // surprise, not a feature. In a cell there is nobody at the keyboard, so an
  // uncommitted history is no history at all.
  const workspaceMode =
    process.env.HUB_WORKSPACE_MODE === '1' || process.env.MAUDE_WORKSPACE_MODE === '1';
  const repoDir = config.repoDir ?? process.env.MAUDE_REPO_DIR ?? '';
  /** @type {ReturnType<typeof createWorkspaceAgent>|null} */
  let workspace = null;

  // Cloud Phase 27 A1/A2 (DDR-209) — THE STUDIO IS A CHILD, THE HUB IS A DOOR.
  //
  // A cell runs the real `apps/studio` server on loopback and proxies to it, so
  // a member's browser loads the byte-identical client the desktop loads. A
  // self-hosted hub sits beside somebody's desktop and has no studio to
  // supervise, so this is workspace-mode-only — the same restriction, and the
  // same reason, as the autosave agent above.
  // Cloud Phase 27 B3 — built once the storage credentials resolve (below), and
  // read by the proxy's post-upload hook. Null until then, and null forever on
  // a hub with no object storage, which is every self-hosted one.
  let writeBehind = null;
  /** One line, not one per request, when render tokens cannot be minted. */
  let warnedNoCanvasToken = false;

  // ── The file journal (Sync v2 Increment 1, DDR-226 §2) ───────────────────
  //
  // Workspace-mode only: the journal describes a CHECKOUT's file plane, and a
  // self-hosted sync hub beside somebody's desktop has none. Absent ⇒ every
  // journal surface answers the empty case, which is exactly what an
  // un-upgraded hub looks like to a capability-gated client.
  //
  // DARK IN THIS INCREMENT. The table fills, the routes answer, the tail is
  // written — and no client consumes any of it yet. That is deliberate: the
  // durability half has to have soaked before anything depends on the seqs.
  const journalDesignRoot = workspaceMode && repoDir ? designRootFor() : null;
  // The owner's project config a cold start lost (project-config-door.mjs):
  // put back HERE, before the classifier below, the studio child and the first
  // request can read the checkout's config.json — every one of them would
  // otherwise run on the defaults until the owner's desktop reconnected.
  if (journalDesignRoot) {
    const r = restoreProjectConfigAtBoot({ dataDir, designRoot: journalDesignRoot });
    if (r.restored) console.log('[hub] project config restored from the last owner push');
  }
  const journal = journalDesignRoot ? openJournal(dataDir) : null;
  // "A config change never promotes a path into code-module" (p8-boundary-
  // harden): the checkout's classifier reads its holds from this journal.
  if (journal) registerClassHolds(journalDesignRoot, journal);
  // p8-c4b — a canvas any stored grant names is a canvas for the file plane's closure.
  if (journalDesignRoot)
    registerKnownCanvases(journalDesignRoot, () => storedGrantCanvases(dataDir));
  // CELL MATERIALIZER (Phase 1). On a cell with object storage the disk is a
  // cache: the journal says what exists, the bucket holds the bytes, and inert
  // media is materialized into `<designRoot>/_cache/` on demand. Off — exactly
  // DDR-226 §6 — on a desktop or a self-hosted hub with a persistent disk.
  const materializer =
    process.env.MAUDE_CELL_MATERIALIZE === '1' && journal && s3Source.configured
      ? createMaterializer({
          designRoot: journalDesignRoot,
          // HUB-OWNED, outside the tenant's git clone: a committed symlink at
          // `.design/_cache` must not be able to aim the cache's create /
          // delete / rename anywhere (Phase 1 security review H1).
          cacheDir: join(dataDir, 'cache'),
          indexPath: join(dataDir, 'materializer.json'),
          journal,
          s3: () => s3Source.config(),
          // Asked per fill: free space plus what the cache already holds, less
          // two floors — a full cache must never shut the write doors.
          budgetBytes: () =>
            cacheBudgetFor({ dir: journalDesignRoot, cacheBytes: materializer?.bytes() ?? 0 }),
        })
      : null;
  // The studio child's credential for the loopback hop — random per boot,
  // handed to that one process, accepted by `/_materialize` and nothing else.
  const materializeToken = materializer ? randomBytes(32).toString('hex') : null;
  // …and the journal stops reading the checkout's media as evidence: absent is
  // not deleted, present is not written (Task 13 — the tombstone guard).
  if (materializer) journal.setInertCached(true);
  /** @type {ReturnType<typeof createJournalTail>|null} */
  let journalTail = null;
  /** @type {ReturnType<typeof setInterval>|null} */
  let walkImportTimer = null;

  /**
   * Every accepted write to the checkout, in ONE place.
   *
   * Two subscribers, and the ORDER matters only in that neither may fail the
   * other: the journal append is synchronous and local (it is what makes the
   * write knowable), the bucket mirror is fire-and-forget (the bytes are
   * already durable in the checkout). A write door calls this with a PATH; what
   * is at that path is read here, from disk.
   */
  const noteCheckoutWrite = (info) => {
    const rel = typeof info?.path === 'string' ? info.path : null;
    if (journal && journalDesignRoot && rel) {
      try {
        const row = journal.recordWrite({
          designRoot: journalDesignRoot,
          path: rel,
          source: 'peer-put',
        });
        // Which peer wrote it (2.1.1 T9) — forensics only, never on the wire.
        if (row && !row.noop && typeof info.label === 'string')
          journal.notePeer(row.seq, info.label);
      } catch (err) {
        // A journal failure must never un-succeed a write that landed. It is
        // loud, and the walk-import reconciler is the backstop that makes it
        // recoverable rather than permanent.
        console.error(`[journal] append failed for ${sanitizeForLog(rel)}: ${err.message}`);
      }
    }
    // No mirror call here — the write-behind subscribes to `journal.onAppend`,
    // so the row this append just produced IS the mirror trigger (Sync v2
    // Increment 5: journal-driven, covering every file-plane class).
  };

  /**
   * A write door PINNED an upload into the cell blob cache (cell materializer
   * Task 12) — inert media whose checkout path stays empty by design. There is
   * no disk file for `recordWrite` to read, so the row carries the digest the
   * DOOR computed of the bytes it received (`recordVerifiedWrite`). The
   * write-behind subscribes to the append, as for every other write.
   */
  const notePinnedWrite = (info) => {
    const rel = typeof info?.path === 'string' ? info.path : null;
    if (!journal || !journalDesignRoot || !rel) return;
    try {
      journal.recordVerifiedWrite({
        designRoot: journalDesignRoot,
        path: rel,
        sha256: info.sha256,
        size: info.bytes,
        source: 'peer-put',
      });
    } catch (err) {
      console.error(`[journal] pinned append failed for ${sanitizeForLog(rel)}: ${err.message}`);
    }
  };

  /**
   * A peer deleted a file — Increment 6. The mirror image of the write hook.
   *
   * The tombstone is a journal ROW, so peers receive "deleted at seq N" in the
   * same order they receive writes. Nothing is removed from object storage: a
   * CAS blob is content-addressed, so a delete leaves it unreferenced rather
   * than destroyed, and the generation backups keep their own copy regardless.
   */
  const noteCheckoutDelete = (info) => {
    const rel = typeof info?.path === 'string' ? info.path : null;
    if (!journal || !journalDesignRoot || !rel) return null;
    try {
      // F-7 (post-1.0 burn-down) — the append result flows BACK to the door.
      // This used to be fire-and-forget with the throw swallowed, while the
      // door answered `200 {deleted: true}` and reported `latestFor`'s seq —
      // after a failed append, the previous WRITE's seq. The door now refuses
      // the delete (and restores the quarantined copy) when this returns null.
      return (
        journal.recordWrite({
          designRoot: journalDesignRoot,
          path: rel,
          // A confirmed purge (owner-purge.mjs) is its own source: outside both
          // door windows, inside the replay count like every tombstone.
          source:
            info?.purge === true
              ? OWNER_PURGE_SOURCE
              : info?.owner === true
                ? OWNER_DELETE_SOURCE
                : 'peer-put',
          deleted: true,
        }) ?? null
      );
    } catch (err) {
      console.error(`[journal] tombstone failed for ${sanitizeForLog(rel)}: ${err.message}`);
      return null;
    }
  };

  // CLOUD-CELL AGENT (plan feature-cloud-cell-agent-byok, Tasks 1.4 + 2.4). OFF unless the cell says
  // `MAUDE_AGENTS_ENABLED=1` (the cells Worker sets it per cell): then an agent-shaped bearer is judged by
  // `hubAccessRefusal({ agent })` and `withAgentVerify`, and the studio child's relay is handed ONE thing,
  // a per-boot loopback token for `/_agent-control` (agent-control.mjs). Off, an agent bearer is refused
  // outright (`AGENT_REFUSAL_DISABLED`) and the child gets nothing.
  const agentsEnabled =
    workspaceMode && process.env.MAUDE_AGENTS_ENABLED === '1' && Boolean(secret);
  const agentRevocations = agentsEnabled ? openAgentRevocations({ dataDir }) : null;
  const agentRoles = agentsEnabled ? createRoleLookup({ dataDir }) : null;
  // Task 2.8 — provenance by channel + the agent sessions' read records. Recorded only where agents are on
  // (the one place the answer is read); a file with no record is "unknown", and unknown is untrusted.
  const writeProvenance = agentsEnabled ? openWriteProvenance({ dataDir }) : null;
  // The canvas-only sessions the token store holds: the cross-canvas copy hold reads them, and so does the
  // "no agent while there is a canvas-only audience" gate (DDR-253 amendment, 2026-12-02).
  const audienceLookup = agentsEnabled ? createAudienceLookup({ dataDir, tokensDbPath }) : null;
  const agentControl = agentsEnabled
    ? createAgentControl({
        secret,
        project: process.env.MAUDE_TENANT_ID || 'local',
        revocations: agentRevocations,
        roleFor: (subject) => agentRoles.roleFor(subject),
        audit,
        provenance: writeProvenance,
        audiences: audienceLookup,
        // S2 run 5, D5-4: a live design-library grant (a non-member reading one design system, dark unless
        // MAUDE_DS_LIBRARY_GRANTS=1) is an audience narrower than the project. `dsGrants` is built further
        // down; the thunk runs per request, long after. Only this cell holds these grants.
        dsGrantAudience: () => dsGrants.enabled() && dsGrants.list().length > 0,
      })
    : null;
  const agentControlToken = agentControl ? randomBytes(32).toString('hex') : null;
  /** An agent line in the kept activity log: the PERSON is the actor, the session the target. */
  const agentAudit = ({ kind, sid, subject, detail }) =>
    audit({ kind, actor: subject ?? '', target: sid ?? '', detail: detail ?? '' });
  /** `{ secret, project, revocations, roleFor }` for the gate; null = agents off. */
  const agentGate = agentControl?.gate ?? null;
  /** The peer verifier every handler below uses: a store token, or an agent token re-resolved NOW. */
  const verifyPeer = withAgentVerify((token) => verifyToken(dataDir, token, secret), agentGate);
  // The doors that verify a peer token THEMSELVES (assets, file door, project config, uploads, manifest) call
  // `verifyToken` directly: one registered resolver covers them all, so an agent bearer reaches no door by
  // accident of which module checked it. Cleared (null) when agents are off.
  setAgentVerifier(agentGate ? withAgentVerify(() => null, agentGate) : null);

  const studioEnabled = workspaceMode && process.env.MAUDE_STUDIO_CHILD !== '0';
  // DESKTOP ↔ CLOUD LIVE PAIRING (variant C2) — mint the child's credential.
  //
  // Off unless asked for: this is the pilot switch, so a fleet that has not been
  // rolled to it behaves exactly as before.
  const studioPairingToken = studioEnabled ? mintLoopbackSyncToken(dataDir) : null;
  // The child dials the hub it is already inside. `port` is this server's own
  // listener, so there is no configuration to get wrong and no address that
  // could ever leave the container. `undefined` when no token was minted, so
  // `createStudioChild` falls through to its own `env = process.env` default —
  // the LIVE object, not a snapshot copy — exactly as it did before pairing
  // existed. Only pairing's own two variables justify a copy at all.
  const studioEnvExtra = {
    ...(studioPairingToken
      ? {
          MAUDE_LOOPBACK_SYNC_URL: `http://127.0.0.1:${port}`,
          MAUDE_LOOPBACK_SYNC_TOKEN: studioPairingToken,
        }
      : {}),
    ...(agentControlToken
      ? {
          MAUDE_AGENTS_ENABLED: '1',
          MAUDE_AGENT_CONTROL_URL: `http://127.0.0.1:${port}`,
          MAUDE_AGENT_CONTROL_TOKEN: agentControlToken,
        }
      : {}),
    ...(materializeToken
      ? {
          MAUDE_CELL_MATERIALIZE: '1',
          MAUDE_MATERIALIZE_URL: `http://127.0.0.1:${port}`,
          MAUDE_MATERIALIZE_TOKEN: materializeToken,
          // Where a materialized path must resolve — the child checks the
          // hub's answer against this, not against anything in the checkout.
          MAUDE_MATERIALIZE_CACHE_DIR: materializer.cacheDir,
        }
      : {}),
  };
  const studioEnv =
    Object.keys(studioEnvExtra).length > 0 ? { ...process.env, ...studioEnvExtra } : undefined;
  /** The project format, handed to the studio child (hub-owned path). */
  const studioFormatFile = studioEnabled ? join(dataDir, 'project-format.json') : null;
  // p8-c4b — the canvases the stored grants name, handed to the child the same way; rewritten
  // (only on a change) before every forward below, so a new grant counts on the next request.
  const knownCanvasesFile = studioEnabled
    ? createKnownCanvasesFile({ dataDir, file: join(dataDir, 'known-canvases.json') })
    : null;
  knownCanvasesFile?.refresh();
  const studio = studioEnabled
    ? createStudioChild({
        ...(studioEnv ? { env: studioEnv } : {}),
        formatFile: studioFormatFile,
        knownCanvasesFile: knownCanvasesFile?.file ?? null,
      })
    : null;
  const studioProxy = studioEnabled
    ? createStudioProxy({
        upstream: () => studio.status(),
        canvasUpstream: () => canvasUpstreamStatus(studio),
        publicUrl: process.env.HUB_PUBLIC_URL ?? null,
        hash: (input) => createHash('sha256').update(input).digest('hex'),
        // B3 — a browser upload reaches object storage now, not at the next
        // boot. The browser-upload door is PROXIED — the bytes stream through
        // to the studio child, so the hub never learns which path landed and
        // cannot name one to the journal. The child reports its own writes
        // over `POST /api/journal/report` (a nudge; the hub still reads its
        // own disk), whose append the write-behind subscribes to; this hook is
        // only a flush nudge for rows that landed just before, and
        // walk-import stays the backstop. Payload-free, as before.
        onAssetWritten: () => {
          writeBehind?.note();
        },
        // Update project in a cell (lead, Michal 2A): the owner's migrate landed in the checkout —
        // the hub's own project format rises to its marker NOW (raise-only, the owner's flip), not
        // at the next boot's one-time seed. Awaited before the browser hears it.
        onProjectMigrated: async ({ session }) => {
          if (!accepted) return;
          await accepted.raiseFormatToCheckout(checkoutFormatVersion(), {
            by: session?.email || 'owner',
          });
        },
        // NEVER LET THIS THROW INTO THE REQUEST LOOP.
        //
        // `mintRenderToken` refuses without a hub secret — correctly; a
        // capability nobody can verify is not a capability. But this is called
        // from the shell door on an ordinary signed-in page load, and an
        // unhandled throw there does not produce a 500: it takes the whole hub
        // process down. A hub started without HUB_SECRET therefore accepted a
        // sign-in and then died on the very first page the person opened.
        //
        // The canvas token is OPTIONAL by construction — `?? null` at the call
        // site, and the canvas origin simply stays unauthenticated without it.
        // So a mint that cannot happen degrades to "no token", loudly, once.
        mintCanvasToken: (session, { readOnly = false, follow = null } = {}) => {
          try {
            return mintRenderToken({
              secret,
              project: process.env.MAUDE_TENANT_ID ?? 'local',
              subject: session.email,
              // The member's real role rides the capability so the canvas
              // origin's collab socket opens at it (annotations need an editor).
              // The HTTP canvas lane keeps the viewer floor regardless — see
              // render-token.mjs for why this widens nothing over HTTP.
              // DDR-247 — the `?embed=1` view gets a read-only capability at
              // the viewer floor instead, enforced by the canvas door.
              role: readOnly ? 'viewer' : session.role,
              readOnly,
              // S3.7c — a presentation follower's capability: ONE canvas,
              // receive-only, no project role (render-token.mjs drops `r`).
              follow,
              ttlMs: canvasTokenTtlMs(),
            });
          } catch (err) {
            if (!warnedNoCanvasToken) {
              warnedNoCanvasToken = true;
              console.error(
                `[hub] cannot mint canvas render tokens (${err.message}). The studio will load, but canvas-origin surfaces that need a capability (live collab, annotations) stay unauthenticated. Set HUB_SECRET to enable them.`
              );
            }
            return null;
          }
        },
        // DDR-230 §c — the token the cell forwards to the maude-render service.
        // ALWAYS viewer role, whatever the member is: the worker only reads the
        // canvas, and a read-only capability is all a browser-bearing process
        // that evaluates tenant TSX may hold. Never the write-capable canvas
        // token above.
        // S8.5b-2 — the render door's capability for a canvas-only session carries its grants
        // (`g`), so the canvas origin holds the worker to that closure.
        mintRenderToken: (session, { grants = [] } = {}) => {
          try {
            return mintRenderToken({
              secret,
              project: process.env.MAUDE_TENANT_ID ?? 'local',
              subject: session.email,
              role: 'viewer',
              grants,
            });
          } catch {
            // Same failure mode as the canvas token — a hub without a secret
            // just can't mint one; the render lane then dispatches tokenless
            // and the canvas origin refuses it, which fails the export cleanly.
            return null;
          }
        },
      })
    : null;
  // S9.12b (V2-1.16 U6) — a token's kick also closes the studio sockets its session opened
  // through the proxy (raw splices the Hocuspocus kick never reaches).
  const kickLabel = (label) =>
    kickSessionsForLabel(peers, label) + (studioProxy?.closeUpgrades({ label }) ?? 0);
  /** @type {ReturnType<typeof scheduleMirror>|null} */
  let mirror = null;
  /** @type {ReturnType<typeof scheduleRevocationSweep>|null} */
  let revocationSweep = null;

  // V2-1.7 §5.6 (S9.6) — the access API's hub half: the self-hosted authority,
  // the cloud forwarder, and the `maude.access` / `maude.access-request`
  // notices. `rolesV2` is the Q13 flip (default: `ROLES_V2_ADVERTISED`).
  const accessService = createAccessService({
    dataDir,
    secret,
    publicUrl,
    ...(config.rolesV2 !== undefined ? { rolesV2: config.rolesV2 } : {}),
    graceMs: config.switchGraceMs ?? 1500,
    connections: () => [...peers.values()].map((p) => p.connection).filter(Boolean),
    kickLabel,
    // A person whose sessions end (offboarding, a narrowing) loses their agent sessions with them: the
    // agent token is revoked on the spot, not at its next re-read (Decision 5: role changes).
    kickEmail: (email) => {
      agentControl?.revokeSubject(email, 'role-changed');
      return studioProxy?.closeUpgrades({ email }) ?? 0;
    },
    sweepNow: () => (revocationSweep?.enabled ? revocationSweep.tick() : null),
  });

  // S8.19 — who holds which asset, and whose sweep finished (hub runtime in the
  // data dir, never a project file). Fed by `/_asset-probe`, read by the
  // routes-v2 `asset-presence` row.
  const assetPresence = createAssetPresence({ dataDir, salt: secret ?? '' });
  const presenceDeps = () => ({
    store: assetPresence,
    dataDir,
    designRoot:
      workspaceMode && repoDir ? join(repoDir, process.env.MAUDE_DESIGN_ROOT ?? '.design') : null,
    journal,
    materializer,
    checkReadRateLimit: rateLimit
      ? (label) => checkConnRateLimit(fileReadBuckets, label, fileReadRateLimitMax)
      : undefined,
  });

  /**
   * Who is asking an accepted-revisions or project-format route — the ONE
   * owner predicate both share (`admin`: an owner/admin bearer, a legacy
   * role-less machine token, the operator, the cell secret, or a cloud owner's
   * control-plane token). `{ actor, readOnly, scope, admin }` or null.
   */
  function acceptedAuth(req) {
    const presented = (req.headers?.authorization ?? '').replace(/^Bearer\s+/i, '').trim();
    const m = presented ? verifyToken(dataDir, presented, secret) : null;
    if (m) {
      return {
        actor: m.owner || m.label,
        // Task 2.8 — the channel is read from the credential (an agent token, a person's sign-in token,
        // the studio child's loopback label); the child's one hint is honoured for its own label only.
        channel: channelOfMatch(m, {
          hint: String(req.headers?.['x-maude-write-channel'] ?? '') || null,
          loopbackSyncLabel: LOOPBACK_SYNC_TOKEN_LABEL,
        }),
        subject: m.agent?.sub ?? m.owner ?? m.label,
        agent: m.agent ?? null,
        readOnly: !!m.readOnly,
        scope: m.scope ?? '*',
        // V2-1.16 L4 (S9.5): the claim, so the routes can scope a canvas-only session.
        access: peerAccess(m).access,
        admin: !m.readOnly && (m.role === 'owner' || m.role === 'admin' || (!m.role && !m.owner)),
        // THE PROJECT OWNER, strictly (V2-1.12 §5.5 — the format flip): an
        // owner/admin-role token over the WHOLE project, or the operator's env
        // secret. Not `admin`'s role-less case — the admin console's invites
        // are role-less (and may be scoped to one canvas), and an invitee must
        // not be able to make every Maude 1 peer read-only. The one reading
        // every owner-only door shares (`isProjectOwnerMatch`).
        owner: isProjectOwnerMatch(m),
      };
    }
    if (presentsCellSecret(req, secret))
      return {
        actor: 'operator',
        channel: 'hub-api',
        subject: 'operator',
        readOnly: false,
        admin: true,
        owner: true,
      };
    // A cloud cell's project OWNER, on a token the control plane minted
    // for them (the dashboard's "switch how the project saves"): the
    // same offline-verified token the export route takes, owner role
    // only, never a token issued before the person was removed.
    const tenant = process.env.MAUDE_TENANT_ID ?? '';
    const tokenKey = projectTokenKey(process.env);
    if (tenant && tokenKey && presented.includes('.')) {
      const v = verifyAccessToken(presented, tokenKey, { tenantId: tenant });
      if (v.ok && v.user.role === 'owner' && !isRevoked(dataDir, v.user.email, v.issuedAt))
        return { actor: v.user.email, readOnly: false, scope: '*', admin: true, owner: true };
    }
    const { tokens } = readTokens(dataDir);
    if (tokens.length === 0 && secret === '' && !permissiveDevAuthDisabled(dataDir)) {
      return { actor: 'anon', readOnly: false, admin: true, owner: true };
    }
    return null;
  }

  // Accepted revisions (DDR-241). Assigned right after the Server exists;
  // the hooks below read it lazily, so `null` simply means "legacy".
  /** @type {ReturnType<typeof createAcceptedRevisions>|null} */
  let accepted = null;
  /** Per-day counts of accepted actions (change-stats.mjs) — set once the store is open. */
  let acceptedChanges = null;
  /**
   * "Changes", from the three places a canvas edit can be recorded — the file
   * journal, the accepted-revisions store, the synced-document counter — each
   * edit in exactly one of them (change-stats.mjs). Null when none can tell.
   */
  const changesNow = async () =>
    mergeChangeStats(
      mergeChangeStats(changeStats(journal), (await acceptedChanges?.stats()) ?? null),
      syncedChangeStats(dataDir)
    );
  // Gate 0 A18 (S4.6 / S9.13) — formal votes; assigned once the store is open.
  /** @type {ReturnType<typeof createVotesRoutes>|null} */
  let votesRoutes = null;
  // S8.5b-2 — the cloud render door (`routes-v2/render-jobs.mjs`): dark unless this hub runs a
  // studio child, a render service and `MAUDE_RENDER_DOOR=1` (M1 — off in the fleet).
  const renderJobsRoutes = createRenderJobsRoutes({
    projectId: process.env.MAUDE_TENANT_ID || 'local',
    tenant: process.env.MAUDE_TENANT_ID ?? 'local',
    auth: (req) => acceptedAuth(req),
    enabled: () => renderDoorEnabled({ studio }),
    proxy: () => studioProxy,
    designRoot: () => (studioProxy ? designRootFor() : null),
    journal: () => journal,
    ...(rateLimit ? {} : { limits: null }),
  });
  // S10.18a — team libraries (`ds-library.mjs`): a system's head + revisions, to members and
  // to a non-member's library read grant. S10.18a-2 — the grant is a token this hub mints
  // (`ds-grants.mjs`), dark until MAUDE_DS_LIBRARY_GRANTS=1: until then verifyGrant is null
  // and a non-member is refused — fail closed.
  const dsGrants = createDsGrantStore({
    dataDir,
    projectId: process.env.MAUDE_TENANT_ID || 'local',
  });
  const dsLibraryRoutes = createDsLibraryRoutes({
    projectId: process.env.MAUDE_TENANT_ID || 'local',
    designRoot: () => (studioProxy ? designRootFor() : null),
    systems: () => acceptedProjectConfig()?.designSystems ?? [],
    auth: (req) => acceptedAuth(req),
    verifyGrant: dsGrants.verifyGrant,
    usage: createDsLibraryUsage({ file: join(dataDir, 'ds-library-usage.json') }),
    clientIp: (req) => clientIp(req),
    ...(rateLimit ? {} : { limits: null }),
  });
  const dsGrantRoutes = createDsGrantRoutes({
    store: dsGrants,
    projectId: process.env.MAUDE_TENANT_ID || 'local',
    systems: () => acceptedProjectConfig()?.designSystems ?? [],
    auth: (req) => acceptedAuth(req),
  });

  // S9.7 — what the comment door (`routes-v2/comments.mjs`) needs from this hub.
  const commentsDeps = {
    designRel: process.env.MAUDE_DESIGN_REL || '.design',
    projectId: process.env.MAUDE_TENANT_ID || 'local',
    personKey: secret || dataDir,
    accepted: () => accepted,
    matchesScope,
    async docExists(name) {
      if (accepted?.acceptedMode()) {
        const { docs = [] } = (await accepted.kernel.bootstrap()) ?? {};
        return docs.some((d) => d.doc === name && !d.retired);
      }
      return listDocs().some((d) => d.name === name) && !isTombstoned(dataDir, name);
    },
    async withDoc(name, context, fn) {
      const conn = await server.hocuspocus.openDirectConnection(name, context);
      try {
        await conn.transact(fn);
      } finally {
        await conn.disconnect();
      }
    },
    async formatRefusal(request) {
      if (!accepted) return null;
      if (!accepted.isReady()) await accepted.refreshOnce().catch(() => {});
      const fmt = accepted.projectFormat();
      if (declaredFormatFromRequest(request) === fmt) return null;
      return { error: FORMAT_REFUSAL, reason: 'format', formatVersion: fmt };
    },
    *connections() {
      for (const document of server.hocuspocus?.documents?.values?.() ?? [])
        yield* document.getConnections?.() ?? [];
    },
    // S9.18 — a cloud cell forwards a mention nobody heard live; self-hosted: null.
    forwardMentions: createMentionForwarder({ env: process.env, secret }),
  };

  const server = new Server({
    port,

    // Hocuspocus installs its own SIGINT/SIGQUIT/SIGTERM handler that calls
    // `destroy()` and then `process.exit(0)` — racing ours. Since Cloud Phase
    // 16 that race is destructive: our handler flushes the pending commit
    // first, and Hocuspocus' exit fires in the middle of it. The observed
    // result was a workspace left staged-but-uncommitted on every shutdown —
    // `git add` had run, `git commit` never did — which silently loses the
    // last edits of every session the platform migrates, and migration is the
    // NORMAL path for a cell. Shutdown is ours; see `shutdown()` in runAsMain.
    stopOnSignals: false,

    // A whole project authenticates on one socket — see MAX_PENDING_DOCUMENTS.
    // The message queue behind those authentications grows with it: every
    // document sends a sync step alongside its token, and awareness after
    // (Hocuspocus default 1000 across the socket).
    maxPendingDocuments: config.maxPendingDocuments ?? MAX_PENDING_DOCUMENTS,
    maxUnauthenticatedQueueMessages: 4 * (config.maxPendingDocuments ?? MAX_PENDING_DOCUMENTS),

    // The control document (`maude.files`) carries no Y content and must never
    // reach the document store — an empty row there would show up in listings,
    // in the restore drill's document count, and in the operator's canvas
    // count. See files-ctl.mjs.
    extensions: [
      withoutCtlPersistence(new SQLite({ database: sqlitePath })),
      // After the SQLite extension: what is written behind is what hub.db holds.
      {
        async onStoreDocument({ documentName, document }) {
          docsTail.store(documentName, document);
        },
      },
    ],

    async onAuthenticate({ token, documentName, request, connectionConfig }) {
      // DDR-053 §5: defend against log forging + future XSS regression by
      // rejecting documentNames with HTML / log metacharacters at source.
      // DDR-102: every rejection goes through authError() so the SPECIFIC
      // reason reaches the peer's onAuthenticationFailed (Hocuspocus sends
      // `error.reason ?? 'permission-denied'` — a bare Error message is lost).
      if (!DOCUMENT_NAME_REGEX.test(documentName ?? '')) {
        throw authError('invalid documentName');
      }
      const match = verifyToken(dataDir, token, secret);
      // V2-1.12 §5.4 — the writer's declared file format (`maude-format` on the
      // upgrade URL; absent = 1, every pre-compat client). Carried on the
      // connection context; the per-message fence compares it to the project's.
      const format = declaredFormatFromUrl(request?.url);
      if (match) {
        // Sync v2 (DDR-226 §4) — the file-plane CONTROL channel.
        //
        // SCOPE-MAPPED rather than scope-checked: `maude.files` is not a
        // document any token is scoped to, so the ordinary check would refuse
        // every narrow credential and the poke would reach only wildcard
        // peers. Admitting it is safe precisely because of what it is — a
        // channel with no Y content, carrying `{t:'files', head}` and nothing
        // else. A peer learns that the journal moved; it learns WHAT moved
        // only by asking `GET /api/journal`, which IS scope-filtered.
        //
        // ADMITTED READ-ONLY, unconditionally. Hocuspocus enforces that for
        // SyncStep2 and Update, so no peer — patched, scripted or merely out
        // of date — can put Y CONTENT into the control document even though
        // the persistence layer would refuse to store it anyway.
        //
        // `readOnly` does NOT cover AWARENESS, which is applied and fanned out
        // to every connection on the document regardless. Since every valid
        // token of every scope is admitted here by design, that made the ctl
        // channel an authenticated cross-scope broadcast bus and a fan-out
        // amplifier — peers scoped to disjoint canvases could exchange
        // arbitrary payloads on it, quietly undoing the isolation the scope
        // check buys everywhere else. `beforeHandleAwareness` below drops
        // awareness on this document outright; presence has no meaning on a
        // channel whose entire vocabulary is one integer.
        //
        // Viewer (`match.readOnly`) tokens are admitted here too, deliberately:
        // knowing the journal moved tells you nothing you could not learn by
        // asking, and the ask is scope-filtered.
        // The access claim (V2-1.7 §5.3) — carried on every context so the
        // ctl poke (S9.4, L3), the fence and the awareness hook can read it.
        const peer = peerAccess(match);
        if (isFilesCtlDoc(documentName)) {
          if (connectionConfig) connectionConfig.readOnly = true;
          return {
            user: {
              name: match.label,
              source: match.source,
              scope: match.scope ?? '*',
              readOnly: true,
              ctl: true,
              format,
              // The CLAIM (serializable), not the resolved Access: the ctl
              // poke (S9.4 access-files) resolves it per connection.
              access: claimForMatch(match),
            },
          };
        }
        // DDR-053 §3: scope binding gates Chain B (token leak → full hub).
        if (!matchesScope(match.scope, documentName)) {
          throw authError(DOC_REFUSAL_REASON);
        }
        // V2-1.16 L2 (S9.5) — AFTER the machine scope: a canvas-only session
        // opens its granted canvases' documents only, and nobody below
        // `export` opens one at all (the document IS the canvas's source —
        // Can view's browser cookie is refused here, A19). The SAME reason as
        // out of scope, so invisible answers exactly as missing (U1).
        const door = docDoor(peer, documentName);
        if (!door.ok) throw authError(DOC_REFUSAL_REASON);
        // DDR-102 — valid-token ceiling: generous (default 600/min per label),
        // sized so multi-peer boot bursts of large projects (auth fires once
        // per DOCUMENT even on a multiplexed socket) never starve sync. The
        // anti-brute-force control moved to the invalid-attempt bucket below.
        if (rateLimit && !checkConnRateLimit(connBuckets, match.label, connRateLimitMax)) {
          if (verbose) {
            const bucket = connBuckets.get(match.label);
            console.warn(
              `[hub] rate limit exceeded for token label=${sanitizeForLog(match.label)} ` +
                `(valid bucket: ${bucket?.count ?? '?'}/${connRateLimitMax} per 60s)`
            );
          }
          throw authError('rate limit exceeded for this token — retry in up to 60s');
        }
        if (match.source === 'file') recordTokenUse(dataDir, match.label);
        // Cloud Phase 25 C1 — read-only is enforced by the PROTOCOL, not by
        // the UI. Hocuspocus drops this connection's SyncStep2 and Update
        // messages, so a viewer whose client is patched, scripted, or simply
        // out of date still cannot mutate the document. Hiding the buttons is
        // the last layer, never the only one.
        // Per connection, per document (L2): `!can('edit', canvas)`.
        if (connectionConfig && door.readOnly) connectionConfig.readOnly = true;
        // A3 (S9.15b) — a paused project syncs read-only: same protocol gate,
        // so its documents stay readable live and nothing writes to them. On
        // the context too (`readOnly` below), because the per-message fence
        // (`accepted.fence`) re-derives `connection.readOnly` from it.
        const paused = planPausedFromEnv();
        if (connectionConfig && paused) connectionConfig.readOnly = true;
        // DDR-241 §7 — in accepted-revisions mode every content connection is
        // read-only: changes arrive as proposals, only the kernel writes.
        if (connectionConfig && accepted?.acceptedMode()) connectionConfig.readOnly = true;
        // A brand-new project takes the format of the writer that founds it
        // (hub-integration foundNewProject) — before the fence below reads it.
        // Never a viewer, a paused project, or the hub's own paired studio.
        if (connectionConfig)
          await accepted?.foundNewProject?.(format, {
            writer: !door.readOnly && !paused && match.label !== LOOPBACK_SYNC_TOKEN_LABEL,
          });
        // V2-1.12 §5.4 — a writer of another format is a reader (handshake
        // scope `readonly`, so a patched client knows from the first message).
        if (connectionConfig && accepted?.isReady() && format !== accepted.projectFormat())
          connectionConfig.readOnly = true;
        return {
          user: {
            name: match.label,
            source: match.source,
            dev: !!match.dev,
            scope: match.scope ?? '*',
            readOnly: door.readOnly || paused,
            format,
            ...docContextFields(match, door),
            // The address the token was minted for. Carried so the server-side
            // workspace agent can attribute a commit to the PERSON rather than
            // to their machine's token label — `git blame` on a design should
            // answer "who designed this" (Cloud Phase 16 / autocommit rule 2).
            ...(match.owner ? { email: match.owner } : {}),
          },
        };
      }
      // No tokens configured and no HUB_SECRET → permissive dev mode.
      //
      // Cloud Phase 2 — this path is off the moment the hub has ANY user, or
      // when the operator declares workspace mode. On a scratch hub it is a
      // convenience; on a hub with real accounts it would let an
      // unauthenticated stranger read and write every document, which is
      // strictly worse than refusing to start.
      const { tokens } = readTokens(dataDir);
      if (tokens.length === 0 && secret === '' && !permissiveDevAuthDisabled(dataDir)) {
        if (verbose) {
          console.warn(
            `[hub] no tokens configured; accepting any token for documentName=${sanitizeForLog(documentName)}`
          );
        }
        // DDR-241 §7 — accepted revisions: no client writes content, ever.
        if (connectionConfig && accepted?.acceptedMode()) connectionConfig.readOnly = true;
        if (connectionConfig) await accepted?.foundNewProject?.(format);
        if (connectionConfig && accepted?.isReady() && format !== accepted.projectFormat())
          connectionConfig.readOnly = true;
        return { user: { name: 'anon', anon: true, format } };
      }
      // DDR-102 — invalid-token attempts are the brute-force surface: tight
      // per-IP bucket (100/min). The old design never rate-limited these at
      // all (the label bucket only ever counted VALID tokens).
      // Resolve through the trusted-proxy chain so a hub behind Caddy buckets
      // attackers individually instead of collapsing them into the proxy's IP.
      const ip = clientIp(request);
      if (
        rateLimit &&
        !rateStore.check(`auth:${ip}`, invalidConnRateLimitMax, RATE_LIMIT_WINDOW_MS)
      ) {
        if (verbose) {
          console.warn(
            `[hub] invalid-token attempt rate limit exceeded for ip=${sanitizeForLog(ip)} ` +
              `(ceiling ${invalidConnRateLimitMax} per 60s, persisted across restarts)`
          );
        }
        // The reason must still SAY "invalid token". This bucket only fills
        // with invalid credentials, and the generic wording made a peer with
        // an expired token classify the refusal as transient and keep
        // retrying into the very bucket refusing it — masking the one cause
        // that needed a person (the alligators incident: 1840 rate-limit
        // lines hiding 138 invalid-token ones).
        throw authError('invalid token — rate limited, retry in up to 60s');
      }
      throw authError('invalid token');
    },

    async onRequest({ request, response }) {
      if (!request.url) return;
      const url = request.url;
      const method = request.method ?? 'GET';

      // G-D2 C1 + G-D3 SF5 (2026-12-03) — no service worker on this origin. A cell's hub IS the
      // project's main origin (its own pages, and the studio through the proxy): a worker
      // registered there from one script execution would answer every later visit and outlive
      // the fix. The browser marks a worker script fetch (and every update check) with
      // `Service-Worker`; nothing Maude serves registers one. The answer is the kill switch, not
      // a refusal: a failed update keeps an installed worker, this body replaces it and
      // unregisters it. Narrow: no Clear-Site-Data. Before every route, so the proxied studio is
      // covered too (the studio child answers the same, server.ts serviceWorkerKillSwitch).
      if (request.headers['service-worker'] !== undefined) {
        response.writeHead(200, {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        response.end(SERVICE_WORKER_KILL_SWITCH);
        bailFromOnRequest();
      }

      if (method === 'GET' && (url === '/health' || url.startsWith('/health?'))) {
        // /health is UNAUTHENTICATED and internet-reachable on a deploy (the
        // fly.toml + compose health check + `maude hub status` all hit it).
        // Omit `dataDir` (a server filesystem path) from the public payload —
        // it's a recon over-share. The authenticated /admin/api/status keeps
        // the full payload (operator already has admin access there).
        // Cloud Phase 26 Stage 3/4 — what this cell HOLDS and how hard its
        // canvases are to build, for the control plane's hourly reconcile.
        //
        // GATED, and that gate is the whole design. `/health` is
        // UNAUTHENTICATED and internet-reachable — every cell is a Worker
        // CUSTOM DOMAIN, so `<project>.cloud.maude.sh` is in Certificate
        // Transparency and the ids are not secret. Publishing a customer's
        // canvas count, asset bytes and live build counters there would be a
        // far larger over-share than the `dataDir` this same handler already
        // drops for being "a recon over-share" — and computing them would put
        // a recursive filesystem walk on an endpoint anyone can poll, on the
        // single loop that also serves collab sync.
        //
        // So the counts require the tenant's own derived secret — the one the
        // control plane already holds and already presents to `/internal/*`
        // (cell-ops.mjs uses HUB_SECRET as the bearer for exactly this
        // relationship). Public callers get the posture payload unchanged, and
        // pay nothing for it.
        const privileged = presentsCellSecret(request, secret);
        const health = buildStatusPayload({
          dataDir,
          secret,
          port,
          startedAt,
          peersCount: peers.size,
          exposeDataDir: false,
          studio,
          // + `changesByDay` / `changesWeek` from the file journal (change-stats.mjs).
          stats: privileged
            ? withChanges(tenantStats({ designRoot: designRootFor() }), await changesNow())
            : null,
          render: privileged && studio ? await studio.renderStats() : null,
          // Sync v2 capability advertisement (DDR-226 §5/§10 — the compat
          // matrix is BINDING). A client never attaches the control channel or
          // relaxes its polling against a hub that does not say `ledger` here.
          // A protocol marker, not customer data, so it rides the public half.
          // `annotations-v2`: boards are the DDR-242 element model (kernel lane,
          // replica, checkout `.annotations.json`).
          // `format-v2` (V2-1.12 §5.5): this hub stores and advertises the
          // project format, fences writers by their declared format, keeps
          // extension fields through its validators, and serves
          // `POST /api/project-format`.
          // `runs-v1` (V2-1.15 §5.3): AI runs + per-artboard leases at
          // `/api/projects/:p/v1/runs*`, the proposal `fence`, `{t:'runs'}`.
          // `roles-v2` (V2-1.7 §5.8 step 4): this cell honours observer and
          // canvas-scoped credentials — the control plane mints `m2.` only
          // when it is here. Added by the lead's Q13 flip, never before.
          // `votes-v1` (Gate 0 A18, S9.13): hub-held ballots at
          // `/api/projects/:p/v1/votes*`.
          // `render-jobs-v1` (S8.5b §4.4): the cloud render door, only while it is on here.
          // `ds-library` (V2-1.6 §5.14, S10.18a): team-library head + revisions at
          // `/api/projects/:p/v1/ds/*`, only where a checkout's design root is served.
          // `ds-library-grants` (S10.18a-2): this hub mints library grants at
          // `/api/projects/:p/v1/ds-grants*` and admits them at the ds door — only while
          // MAUDE_DS_LIBRARY_GRANTS=1 AND it serves a library.
          // `file-classes-v2` (issue #175): this hub's file door takes the 2.0 file
          // classes — `.transcript.json`, `.beats.json`, `.gen.json` and the design-system
          // manifests. Every 1.x door answers those `400 invalid path`, so a 2.0 desktop
          // offers them only where this word is.
          capabilities: withRolesV2(
            [
              ...(journal
                ? ['ledger', 'annotations-v2', 'format-v2', RUNS_CAPABILITY, VOTES_CAPABILITY]
                : ['annotations-v2', 'format-v2', RUNS_CAPABILITY, VOTES_CAPABILITY]),
              FILE_CLASSES_V2_CAPABILITY,
              // fix/205: the doors take paths up to 32 segments (an older one stops at 8).
              FILE_DEPTH_V2_CAPABILITY,
              // #172: the door takes the who-added sidecar `assets/<stem>.added.json`.
              ASSET_ADDED_CAPABILITY,
              // T5.2 (#165): presence roles are stamped here (stampHubRole) — a studio trusts a relayed role only then.
              PRESENCE_ROLE_CAPABILITY,
              // Issue #204: `/studio/signin?client=desktop` + `/auth/desktop/exchange`. The
              // desktop request rides a cookie signed with HUB_SECRET — none, no word.
              ...(secret ? [DESKTOP_SIGNIN_CAPABILITY] : []),
              ...(renderDoorEnabled({ studio }) ? [RENDER_JOBS_CAPABILITY] : []),
              ...(dsLibraryRoutes.enabled() ? [DS_LIBRARY_CAPABILITY] : []),
              ...(dsLibraryRoutes.enabled() && dsGrants.enabled() ? [DS_GRANTS_CAPABILITY] : []),
            ],
            accessService.rolesV2Options
          ),
          // The project's file format — null while the store is unread.
          formatVersion: accepted?.isReady() ? accepted.projectFormat() : null,
          // T19/T29 — the project coordinator (accepted revisions) apart from
          // the renderer: posture publicly, counters to the cell secret only.
          coordinator: accepted?.health?.({ privileged }) ?? null,
          privileged,
        });
        // V2-1.7 §5.6 — what this project's server can hold (authority,
        // roles, scopes, links, requests): the Share sheet's posture. A
        // protocol marker, not customer data, so it rides the public half.
        health.access = accessService.posture();
        // The boot conversion's counts (v2-convert.mjs) — collected by the deploy repo (1aGh/maude-deploy).
        const converted = v2Conversion?.health();
        if (converted) health.v2Convert = converted;
        // 503, not 200-with-ok-false. A router reads the STATUS; a payload it
        // has to parse to learn the truth is a payload it will not parse.
        respondJson(response, health.ok ? 200 : 503, health);
        bailFromOnRequest();
      }
      // IMMEDIATE REVOCATION. The control plane asks right after it records a
      // removal, so a removed member's open sessions end now rather than at
      // the next sweep (up to MAUDE_REVOCATION_INTERVAL_MS). Only the tenant's
      // own derived secret may ask; the sweep then reads the list itself, so
      // the request carries no names and grants nothing but "look now".
      if (method === 'POST' && url === '/internal/revocation-sweep') {
        const answer = await answerRevocationNudge({
          authorized: presentsCellSecret(request, secret),
          sweep: revocationSweep,
        });
        respondJson(response, answer.status, answer.body);
        bailFromOnRequest();
      }
      if (!studioProxy && method === 'GET' && (url === '/' || url === '' || url.startsWith('/?'))) {
        // Cloud Phase 25 B8 — the cell's front door IS the project. Cloud Phase
        // 27 finishes the thought: it no longer REDIRECTS to a studio, it IS
        // one. `/` falls through to the proxy whenever a studio child exists,
        // and this landing is what a hub with no project to serve shows —
        // a self-hosted sync hub, or a cell whose checkout has not arrived.
        // Minimal landing — replaces Hocuspocus' default "Welcome to Hocuspocus!"
        // with a sensible signpost into the admin console. Self-hosted operator
        // surface, deliberately NOT a marketing page (DDR-097). Server-rendered
        // with the hub name; links the admin stylesheet (no inline styles — the
        // admin CSP `style-src 'self'` would drop them).
        respondAsset(response, renderLanding(readSettings(dataDir)), 'text/html; charset=utf-8', {
          hardenAdminOrigin: true,
        });
        bailFromOnRequest();
      }
      // Cloud Phase 2 — human sign-in. /auth/login is unauthenticated (and
      // rate-limited on the same bucket as /admin/api/bootstrap); /auth/logout
      // and /auth/session authenticate with the peer token they concern.
      // Match on the pathname, not the raw URL: an exact-equality check would
      // silently fall through on `/auth/login?next=…` and land the request in
      // the Hocuspocus catch-all.
      const authPath = url.split('?')[0];

      // ---- THE ACCESS GATE + THE v2 ROUTE TABLE (Cloud Phase 25 C1 → S9.3) -
      //
      // ONE gate, at the single HTTP entry point, rather than a branch inside
      // each mutating handler — a capability check that has to be remembered
      // sixteen times is eventually forgotten once, and the once is the hole.
      //
      // Every hub route is a row in `routes-v2/` naming the capability each
      // method half needs (V2-1.7 §5.2): a write needs `edit` unless its row
      // says `session` or `export`, and a byte route needs `export` on a GET
      // too — Can view is refused every download (A19). New v2 routes are rows
      // with handlers, answered here; never another branch below.
      if (
        await runHubRoutes({
          request,
          response,
          method,
          path: authPath,
          canvasHost: Boolean(studioProxy && isCanvasHost(request)),
          verify: verifyPeer,
          agent: agentGate,
          respondJson: (status, payload) => respondJson(response, status, payload),
          // The v2 handlers' doors into the project (S1.7 routes-v2/trash.mjs, S9.6 access,
          // S9.7 comments, S4.6 votes) and S3.7b `/present/<canvas>`'s collaborators.
          deps: {
            access: accessService,
            accepted: () => accepted,
            auth: acceptedAuth,
            comments: commentsDeps,
            browserSession: (req) => browserSession(dataDir, secret, req),
            designRoot: () => (studioProxy ? designRootFor() : null),
            signInUrl: (req) => signInUrl({ request: req }),
            // Gate 0 A18 (S9.13) — the votes runtime, null until the store is open.
            votes: votesRoutes,
            presence: presenceDeps(), // S8.19
            renderJobs: renderJobsRoutes, // S8.5b-2
            dsLibrary: dsLibraryRoutes, // S10.18a
            dsGrants: dsGrantRoutes, // S10.18a-2
            // P8 — `/_api/share/*` for a cloud tab (routes-v2/share.mjs): only where a studio is served.
            share: studioProxy ? { publicUrl } : null,
            // 2.0.7 #8 — the owner's confirmed bulk purge (owner-purge.mjs): the
            // same checkout doors the file door's DELETE uses.
            purge: () =>
              journal && journalDesignRoot
                ? {
                    journal,
                    designRoot: journalDesignRoot,
                    dataDir,
                    materializer,
                    onDeleted: noteCheckoutDelete,
                  }
                : null,
          },
        })
      ) {
        bailFromOnRequest();
      }

      // ---- THE FORMAT GATE (V2-1.12 §5.4 / §5.11 F2) ----------------------
      //
      // Beside the read-only gate, and as narrow as the doors it names: a
      // writer whose DECLARED file format (`X-Maude-Format`, absent = 1) is
      // not the project's is refused at every write door — no journal row,
      // nothing materialized. 426, never 401/403: a pre-compat file plane
      // renews its credential on those, and nothing is wrong with it.
      // Before the store has been read the format is unknown, and an unknown
      // format is not assumed (the same fail-closed rule as the WS fence).
      if (
        !READ_ONLY_SAFE_METHODS.has(method) &&
        formatGatedWritePath(authPath, {
          projectConfig: PROJECT_CONFIG_PATH,
          fileDoor: FILE_DOOR_PREFIX,
          uploads: UPLOADS_PREFIX,
          document: DOCUMENT_PATH_PREFIX,
        }) &&
        accepted
      ) {
        if (!accepted.isReady()) {
          try {
            await accepted.refreshOnce();
          } catch {
            respondJson(response, 503, {
              error: 'the project store is not reachable yet',
              code: 'retryable',
            });
            bailFromOnRequest();
          }
        }
        const projectFmt = accepted.projectFormat();
        if (declaredFormatFromRequest(request) !== projectFmt) {
          respondJson(response, 426, {
            error: FORMAT_REFUSAL,
            reason: 'format',
            formatVersion: projectFmt,
          });
          bailFromOnRequest();
        }
      }

      // ---- THE BROWSER DOOR (Cloud Phase 25 B1–B4, A1/A3/A4) --------------
      //
      // A member who has installed nothing opens the project here. The session
      // is a COOKIE over the same peer token the desktop holds as a bearer:
      // one token store, one expiry, one read-only capability (C1) — a second
      // session type would be a second place for the role model to drift.
      if (
        authPath === '/auth/browser' ||
        authPath === '/auth/browser/signout' ||
        authPath === '/studio/signin'
      ) {
        const handled = await handleBrowserAuth({
          request,
          response,
          path: authPath,
          method,
          dataDir,
          secret,
          publicUrl,
          env: doorEnv,
          audit,
          // OIDC AppSec pass — the self-hosted /studio/signin POST is a real
          // password check and must ride the same throttle /auth/login does.
          checkRateLimit: rateLimit
            ? (req) => checkRateLimit(rateBuckets, req, { store: rateStore, ip: clientIp(req) })
            : undefined,
          respondRateLimited: () => respondRateLimited(response),
        });
        if (handled) bailFromOnRequest();
      }
      // ---- THE OIDC DOOR (Track C) ---------------------------------------
      //
      // Same ending as the password door — a peer-token session cookie — with
      // the "who are you?" answered by the operator's identity provider. The
      // decision (linked ⇒ in, everyone else ⇒ pending) lives in
      // `resolveSubject`; this is only the HTTP.
      if (authPath === '/auth/oidc/start' || authPath === '/auth/oidc/callback') {
        const handled = await handleOidc({
          request,
          response,
          path: authPath,
          method,
          dataDir,
          secret,
          publicUrl,
          env: doorEnv,
          fetchImpl: oidcFetch,
          audit,
          // What happens to a verified subject nobody invited (settings.json).
          joinPolicy: () => readSettings(dataDir).whoCanJoin,
          // "Link my sign-in" needs to know who is signed in on this request,
          // and ends that account's OTHER sessions when it links.
          sessionOf: (req) => browserSession(dataDir, secret, req),
          kickLabel,
          // OIDC AppSec pass — the callback drives outbound egress + a verify;
          // throttle it on the same bucket as the password doors.
          checkRateLimit: rateLimit
            ? (req) => checkRateLimit(rateBuckets, req, { store: rateStore, ip: clientIp(req) })
            : undefined,
          respondRateLimited: () => respondRateLimited(response),
        });
        if (handled) bailFromOnRequest();
      }
      // ---- THE CANVAS ORIGIN (DDR-054) ------------------------------------
      //
      // A different hostname, no cookie, and that is the point: a cookie scoped
      // widely enough to cover it would be readable by the untrusted canvas
      // origin. The capability lives in the URL and the lane is read-only.
      if (studioProxy && isCanvasHost(request)) {
        knownCanvasesFile?.refresh();
        const handled = await studioProxy.handleCanvas({
          request,
          response,
          pathname: authPath,
          method,
          // NO PREFIX — the data plane already stripped it.
          //
          // `apps/cells/worker.mjs` routes `canvas.<zone>/<tenant>/…` and
          // rewrites the request WITHOUT the tenant segment, precisely so that
          // "a cell serving a self-hoster and a cell serving a Cloud tenant
          // handle byte-identical requests". Stripping it a second time here
          // would 404 the shell, the module, the runtime and every asset — the
          // grey boxes, again, from the opposite direction. The prefix belongs
          // to the URL the CLIENT builds (MAUDE_PUBLIC_CANVAS_ORIGIN), not to
          // the path this process parses.
          pathPrefix: '',
          verifyToken: (token) =>
            verifyRenderToken({ secret, token, project: process.env.MAUDE_TENANT_ID ?? null }),
        });
        if (handled) bailFromOnRequest();
      }

      // Cloud Phase 3 — authenticated asset proxy. Peer-token gated, GET/HEAD
      // proxy plus the DDR-217 desktop asset PUSH (PUT, workspace-mode only),
      // and reachable ONLY for validated keys. Never a presigned URL: the
      // canvas CSP is `img-src 'self'` and a presigned URL would be a bearer
      // credential living inside tenant-authored content.
      // Sync v2 Increment 5 — ONE door. The legacy write routes
      // (`PUT /assets/<key>`, `PUT /_asset-file/<rel>`) delegate to the file
      // door, so admission, CAS, quota, the owner gate and the journal have a
      // single home; the URLs stay answerable for the legacy client window
      // (≥2 releases, Open decision 4). A legacy client sends no
      // `x-maude-expect-hash`, which the door reads as "no precondition" —
      // exactly the semantics the old routes had. A path neither parser
      // accepts falls through to the legacy handlers' own refusals.
      //
      // CONTAINMENT AUTHORITY, post-consolidation. The pre-door `/assets/`
      // writer carried its OWN `isContainedReal(assetsRoot, …)` gate confining
      // a write to the `assets/` subtree. That is deliberately gone: `/assets/`
      // is now a thin alias for the one door, and the door's classifier +
      // symlink-resolved `resolveCheckoutFileWrite` is the sole containment
      // authority for every write URL. A committed `assets/link -> ../system`
      // therefore lands `system/x.css` as `companion-text` — but that is a
      // first-class file-plane class already reachable via `/_asset-file/`, so
      // there is NO net-new reach here, and the code-module owner gate is
      // unchanged. Re-adding an `assets/`-only guard would reintroduce exactly
      // the per-URL divergence this consolidation removed (attacker review
      // finding 3, 2026-08-18 — accepted as documented, not a fix).
      if (
        method === 'PUT' &&
        (authPath.startsWith('/assets/') || authPath.startsWith('/_asset-file/')) &&
        // Same canvas-origin exclusion the canonical file-door route carries
        // (DDR-088 — a privileged write belongs to NEITHER canvas allowlist).
        // The peer token already gates this, but the alias must mirror the
        // door's guard so a canvas realm can never reach the write door under
        // any URL (defender parity finding L-1, 2026-08-18).
        !(studioProxy && isCanvasHost(request))
      ) {
        const key = authPath.startsWith('/assets/') ? parseAssetPath(authPath) : null;
        const rel = key !== null ? `assets/${key}` : parseCheckoutAssetPath(authPath);
        if (rel !== null) {
          const handled = await handleFileDoor({
            request,
            response,
            pathname: `/api/file/${rel.split('/').map(encodeURIComponent).join('/')}`,
            method,
            dataDir,
            secret,
            designRoot: journalDesignRoot,
            journal,
            provenance: writeProvenance,
            loopbackSyncLabel: LOOPBACK_SYNC_TOKEN_LABEL,
            onWritten: noteCheckoutWrite,
            onPinned: notePinnedWrite,
            onDeleted: noteCheckoutDelete,
            materializer,
            checkRateLimit: rateLimit
              ? (req) => checkRateLimit(rateBuckets, req, { store: rateStore, ip: clientIp(req) })
              : undefined,
            checkWriteRateLimit: rateLimit
              ? (label) => checkConnRateLimit(assetWriteBuckets, label, assetWriteRateLimitMax)
              : undefined,
          });
          if (handled) bailFromOnRequest();
        }
      }
      if (authPath.startsWith('/assets/')) {
        const handled = await handleAssetRoute({
          request,
          response,
          pathname: authPath,
          method,
          dataDir,
          secret,
          s3: await s3Source.config(),
          // Cell materializer — null off-cell, where the bucket fallback below
          // keeps its DDR-226 §6 shape.
          materializer,
          // DDR-217 — where a pushed asset lands (the checkout the studio
          // child serves). Null on a hub with no checkout → PUT keeps its 405.
          designRoot:
            workspaceMode && repoDir
              ? join(repoDir, process.env.MAUDE_DESIGN_ROOT ?? '.design')
              : null,
          // Mirror a pushed asset to the bucket now — the same fire-and-forget
          // hook a browser upload uses (B3); the checkout stays the backstop.
          // Arg-carrying since Sync v2: the same hook appends the journal row.
          onWritten: noteCheckoutWrite,
          checkRateLimit: rateLimit
            ? (req) => checkRateLimit(rateBuckets, req, { store: rateStore, ip: clientIp(req) })
            : undefined,
          // The authenticated write lane gets its OWN, generous per-label
          // bucket — see ASSET_WRITE_RATE_LIMIT_MAX.
          checkWriteRateLimit: rateLimit
            ? (label) => checkConnRateLimit(assetWriteBuckets, label, assetWriteRateLimitMax)
            : undefined,
        });
        if (handled) bailFromOnRequest();
      }
      // DDR-217 addendum (2026-08-11) — the CHECKOUT half of the desktop asset
      // push. Brand/DS assets under `system/<ds>/assets/…` are referenced by
      // their full designRoot path and served from the checkout by the studio
      // child, NOT the bucket `/assets/` proxy — so they land on the checkout
      // at their real relative path (which the bucket-keyed route can't
      // address). Same peer-token + rate-limit + workspace gate; top-level
      // `assets/…` writes here mirror to the bucket via onWritten (2026-08-15
      // RCA — this door used to skip the B3 hook). See handleCheckoutAssetRoute.
      if (authPath.startsWith('/_asset-file/')) {
        const handled = await handleCheckoutAssetRoute({
          request,
          response,
          pathname: authPath,
          method,
          dataDir,
          secret,
          designRoot:
            workspaceMode && repoDir
              ? join(repoDir, process.env.MAUDE_DESIGN_ROOT ?? '.design')
              : null,
          // 2026-08-15 RCA — this was the ONE write surface without the B3
          // mirror hook; a top-level `assets/…` file pushed here stayed
          // checkout-only until the next boot.
          onWritten: noteCheckoutWrite,
          checkRateLimit: rateLimit
            ? (req) => checkRateLimit(rateBuckets, req, { store: rateStore, ip: clientIp(req) })
            : undefined,
          checkWriteRateLimit: rateLimit
            ? (label) => checkConnRateLimit(assetWriteBuckets, label, assetWriteRateLimitMax)
            : undefined,
        });
        if (handled) bailFromOnRequest();
      }
      // The batch presence probe (RCA 2026-08-11 part 2). A HEAD does not reach
      // a cell as a HEAD — it arrives as GET — so the sweep's per-file
      // skip-probe could never say "already there" for DS assets, and pulled
      // whole objects out of R2 for the bucket ones. This asks about the whole
      // set in ONE request, with the method that survives. Same gates as the
      // writes it replaces. See handleAssetProbeRoute.
      if (authPath === '/_asset-probe') {
        const handled = await handleAssetProbeRoute({
          request,
          response,
          pathname: authPath,
          method,
          dataDir,
          secret,
          s3: await s3Source.config(),
          // Cell materializer — presence is the journal's, not the cache's.
          materializer,
          journal,
          designRoot:
            workspaceMode && repoDir
              ? join(repoDir, process.env.MAUDE_DESIGN_ROOT ?? '.design')
              : null,
          presence: assetPresence,
          checkRateLimit: rateLimit
            ? (req) => checkRateLimit(rateBuckets, req, { store: rateStore, ip: clientIp(req) })
            : undefined,
          checkWriteRateLimit: rateLimit
            ? (label) => checkConnRateLimit(assetWriteBuckets, label, assetWriteRateLimitMax)
            : undefined,
        });
        if (handled) bailFromOnRequest();
      }
      // A syncing peer asking what the PROJECT contains — see documents.mjs for
      // why Yjs cannot answer this and why a peer must not need the admin
      // secret to ask. Scope-bound to exactly the documents this token could
      // already open over the wire.
      if (authPath === DOCUMENTS_PATH) {
        const handled = handleDocumentsRoute({
          path: authPath,
          method,
          bearer: (request.headers?.authorization ?? '').replace(/^Bearer\s+/i, '').trim() || null,
          verify: verifyPeer,
          matchesScope,
          listDocuments: listDocs,
          listTombstones: () => listTombstones(dataDir),
          respondJson: (status, payload) => respondAdminJson(response, status, payload),
        });
        if (handled) bailFromOnRequest();
      }
      // The absence half — a peer stating that a canvas is gone, so the other
      // side stops treating "the hub has it" as authority to write the file
      // back. See tombstones.mjs.
      if (
        authPath.startsWith(DOCUMENT_PATH_PREFIX) &&
        accepted?.acceptedMode() &&
        method !== 'GET'
      ) {
        // Fenced (DDR-241 §7): deletion and revival are accepted actions now.
        respondAdminJson(response, 409, {
          error: 'This project saves through accepted revisions — delete through a proposal.',
          code: 'accepted-mode',
        });
        bailFromOnRequest();
      }
      if (authPath.startsWith(DOCUMENT_PATH_PREFIX)) {
        const handled = handleDocumentItemRoute({
          path: authPath,
          method,
          bearer: (request.headers?.authorization ?? '').replace(/^Bearer\s+/i, '').trim() || null,
          verify: verifyPeer,
          matchesScope,
          deleteDocument: (name) => {
            deleteDocument({ name, server, sqlitePath, dataDir, docsTail });
            documentEvents.changed({ documentName: name });
          },
          reviveDocument: (name) => {
            try {
              clearTombstone(dataDir, name);
              documentEvents.changed({ documentName: name });
            } catch {
              /* an unwritable store degrades to today's behaviour */
            }
          },
          respondJson: (status, payload) => respondAdminJson(response, status, payload),
        });
        if (handled) bailFromOnRequest();
      }
      // The file plane's manifest (feature-sync-file-plane) — what plane-B
      // files this project offers, classified by the shared positive
      // classifier. Scope-bound to the same peer token the sync uses, like
      // the documents listing above; canvas-owned files are absent at the
      // SOURCE so the CRDT lanes can never be shadowed by a second transport.
      if (authPath === FILES_PATH) {
        const handled = handleFilesRoute({
          path: authPath,
          method,
          bearer: (request.headers?.authorization ?? '').replace(/^Bearer\s+/i, '').trim() || null,
          verify: verifyPeer,
          matchesScope,
          designRoot:
            workspaceMode && repoDir
              ? join(repoDir, process.env.MAUDE_DESIGN_ROOT ?? '.design')
              : null,
          respondJson: (status, payload) => respondAdminJson(response, status, payload),
          // Cell materializer — inert media is the journal's word, not the cache's.
          inertFromJournal: materializer ? journal : null,
        });
        if (handled) bailFromOnRequest();
      }
      // The SINGLE file write door (Sync v2, DDR-226 §5). Unlike the two older
      // asset doors it carries a compare-and-swap precondition and an
      // owner-role gate on code modules, and it answers with the journal seq —
      // the receipt that moves a file to `on-hub` in the doručenka.
      //
      // Main origin only, like every other privileged route: the canvas origin
      // is untrusted content and has no business writing project files
      // (DDR-088 — a privileged route belongs to NEITHER allowlist).
      // WHAT THIS DOOR WILL ACCEPT, as data. A client that has to guess the
      // ceiling guesses wrong: the push side used the 512 MB PULL cap while
      // this door refuses anything over 95 MB, so oversized files retried
      // forever against a wall neither side named (2026-09-03).
      // Cell materializer — the studio child's loopback hop. Hub-internal: in
      // NEITHER canvas allowlist, never proxied, a bare 404 to anyone without
      // the per-boot child token (see handleMaterializeRoute).
      // Cloud-cell agent relay — the studio child's loopback hop for tokens, roles, nonces and the audit
      // log (agent-control.mjs). Hub-internal like `/_materialize`: in NEITHER canvas allowlist, never
      // proxied, a bare 404 to anyone without the per-boot child token.
      if (authPath === AGENT_CONTROL_PATH && !(studioProxy && isCanvasHost(request))) {
        try {
          await handleAgentControlRoute({
            request,
            response,
            method,
            control: agentControl,
            token: agentControlToken,
          });
        } catch (err) {
          console.error(`[agent-control] route failed: ${sanitizeForLog(err.message)}`);
          if (!response.headersSent) response.writeHead(500).end();
        }
        bailFromOnRequest();
      }
      if (authPath === MATERIALIZE_PATH && !(studioProxy && isCanvasHost(request))) {
        try {
          await handleMaterializeRoute({
            request,
            response,
            method,
            materializer,
            token: materializeToken,
            designRoot: journalDesignRoot,
          });
        } catch (err) {
          console.error(`[materializer] route failed: ${err.message}`);
          if (!response.headersSent) response.writeHead(500).end();
        }
        bailFromOnRequest();
      }
      if (authPath === FILE_LIMITS_PATH && !(studioProxy && isCanvasHost(request))) {
        if (
          handleFileLimits({
            request,
            response,
            pathname: authPath,
            method,
            dataDir,
            secret,
            // Issue #204 — the read ceiling a client paces itself under; absent when off.
            readsPerMinute: rateLimit ? fileReadRateLimitMax : null,
            // METERED like every sibling route. The handler verifies a token
            // when one is offered — HMAC-SHA256 plus a SQLite lookup — and
            // answers observably differently for a valid one, so an
            // unauthenticated caller must not be able to drive that path at
            // will. Every neighbouring route threads this; the first version of
            // this one did not (found in the security review of this change).
            // ITS OWN per-IP bucket (`fileLimitsBuckets`), never the sign-in one: a valid
            // desktop's reads must not leave its next `/auth/login` refused.
            checkRateLimit: rateLimit
              ? (req) =>
                  checkRateLimit(fileLimitsBuckets, req, {
                    store: rateStore,
                    ip: clientIp(req),
                    keyspace: 'file-limits',
                  })
              : undefined,
          })
        ) {
          bailFromOnRequest();
          return;
        }
      }
      // Task 2.8 — an agent session's provenance doors (agent-provenance-door.mjs). Never from the canvas
      // origin; a bare 404 to every credential that is not an agent token.
      if (
        (authPath === PROVENANCE_PATH || authPath === AGENT_READS_PATH) &&
        !(studioProxy && isCanvasHost(request))
      ) {
        let readsBody = null;
        if (method === 'POST') {
          try {
            readsBody = await readJsonBody(request, { maxBytes: 512 * 1024 });
          } catch {
            readsBody = null;
          }
        }
        const handled = handleAgentProvenanceRoutes({
          path: authPath,
          method,
          bearer: (request.headers?.authorization ?? '').replace(/^Bearer\s+/i, '').trim() || null,
          verify: verifyPeer,
          body: readsBody,
          provenance: writeProvenance,
          audit: agentAudit,
          respondJson: (status, payload) => respondAdminJson(response, status, payload),
        });
        if (handled) {
          bailFromOnRequest();
          return;
        }
      }
      // The owner's project config (name, groups, design systems) for a cell
      // whose checkout has none — see project-config-door.mjs.
      if (authPath === PROJECT_CONFIG_PATH && !(studioProxy && isCanvasHost(request))) {
        const handled = await handleProjectConfigDoor({
          request,
          response,
          pathname: authPath,
          method,
          dataDir,
          secret,
          designRoot: journalDesignRoot,
          // THE FLIP MOMENT. Before the owner's declaration lands, walk the
          // checkout under the config it replaces, so every path that is a
          // canvas only by the folder boundary is noted (and so held) before
          // anything can read it as code (p8-boundary-harden, attacker L1).
          beforeChange: () => {
            if (journal && journalDesignRoot) listProjectFiles(journalDesignRoot);
          },
          onChanged: () => {
            projectConfigCache = { at: 0, value: null };
          },
          checkRateLimit: rateLimit
            ? (req) => checkRateLimit(rateBuckets, req, { store: rateStore, ip: clientIp(req) })
            : undefined,
          checkWriteRateLimit: rateLimit
            ? (label) => checkConnRateLimit(assetWriteBuckets, label, assetWriteRateLimitMax)
            : undefined,
        });
        if (handled) bailFromOnRequest();
      }
      if (authPath.startsWith(FILE_DOOR_PREFIX) && !(studioProxy && isCanvasHost(request))) {
        const handled = await handleFileDoor({
          request,
          response,
          pathname: authPath,
          method,
          dataDir,
          secret,
          designRoot: journalDesignRoot,
          journal,
          provenance: writeProvenance,
          loopbackSyncLabel: LOOPBACK_SYNC_TOKEN_LABEL,
          onWritten: noteCheckoutWrite,
          onPinned: notePinnedWrite,
          onDeleted: noteCheckoutDelete,
          materializer,
          checkRateLimit: rateLimit
            ? (req) => checkRateLimit(rateBuckets, req, { store: rateStore, ip: clientIp(req) })
            : undefined,
          checkWriteRateLimit: rateLimit
            ? (label) => checkConnRateLimit(assetWriteBuckets, label, assetWriteRateLimitMax)
            : undefined,
        });
        if (handled) bailFromOnRequest();
      }
      // T18 — resumable upload sessions for files past one PUT.
      if (authPath.startsWith(UPLOADS_PREFIX) && !(studioProxy && isCanvasHost(request))) {
        const handled = await handleUploadSessions({
          request,
          response,
          pathname: authPath,
          method,
          dataDir,
          secret,
          // Sessions survive a fresh disk through the project's object store
          // (a cloud cell's container disk goes with every restart).
          s3: s3Source.configured ? await s3Source.config() : null,
          designRoot: journalDesignRoot,
          journal,
          onWritten: noteCheckoutWrite,
          onPinned: notePinnedWrite,
          materializer,
          checkWriteRateLimit: rateLimit
            ? (label) => checkConnRateLimit(assetWriteBuckets, label, assetWriteRateLimitMax)
            : undefined,
        });
        if (handled) bailFromOnRequest();
      }
      // V2-1.12 §5.5 — the owner's format flip. Main origin only (in NEITHER
      // canvas allowlist); the same owner predicate as the save-mode switch.
      if (authPath === FORMAT_ROUTE && !(studioProxy && isCanvasHost(request))) {
        const handled = await accepted.handleFormatRoute({
          path: authPath,
          method,
          request,
          auth: acceptedAuth,
          respondJson: (status, payload) => respondAdminJson(response, status, payload),
        });
        if (handled) bailFromOnRequest();
      }
      // Accepted revisions (DDR-241): proposals, bootstrap, replay, history.
      // In NEITHER canvas allowlist — the canvas origin never proposes.
      if (authPath.startsWith('/api/projects/') && !(studioProxy && isCanvasHost(request))) {
        const handled = await accepted.handleRoutes({
          path: authPath,
          method,
          query: Object.fromEntries(new URL(url, 'http://x').searchParams),
          request,
          auth: acceptedAuth,
          respondJson: (status, payload) => respondAdminJson(response, status, payload),
        });
        if (handled) bailFromOnRequest();
      }
      // The journal (Sync v2 Increment 1, DDR-226 §5). `GET /api/journal` is
      // the cursor read — the manifest becomes its `since=0` case — and
      // `POST /api/journal/report` is the studio child's loopback nudge.
      //
      // In NEITHER canvas allowlist (DDR-088): the canvas origin is untrusted
      // content and has no business reading a project's write history, let
      // alone asking the hub to stat paths.
      if (
        (authPath === JOURNAL_PATH ||
          authPath === JOURNAL_REPORT_PATH ||
          // #167 T5.3 — the owner's "Adopt as code" for one held file.
          authPath === JOURNAL_ADOPT_PATH) &&
        // Never from the canvas origin, structurally — not merely because that
        // origin holds a render capability rather than a peer token. DDR-088's
        // rule is that a privileged route is reachable from NEITHER allowlist,
        // and "it would 401 anyway" is the kind of reasoning that stops being
        // true one refactor later.
        !(studioProxy && isCanvasHost(request))
      ) {
        let journalBody = null;
        if (
          (authPath === JOURNAL_REPORT_PATH || authPath === JOURNAL_ADOPT_PATH) &&
          method === 'POST'
        ) {
          try {
            journalBody = await readJsonBody(request);
          } catch {
            journalBody = null;
          }
        }
        const handled = handleJournalRoutes({
          path: authPath,
          method,
          query: Object.fromEntries(new URL(url, 'http://x').searchParams),
          bearer: (request.headers?.authorization ?? '').replace(/^Bearer\s+/i, '').trim() || null,
          verify: verifyPeer,
          matchesScope,
          designRoot: journalDesignRoot,
          journal,
          provenance: writeProvenance,
          loopbackSyncLabel: LOOPBACK_SYNC_TOKEN_LABEL,
          body: journalBody,
          // The nudge is for the process sharing this disk. `clientIp` already
          // resolves the trusted-proxy chain, so a forwarded request from the
          // internet cannot claim to be loopback here.
          isLoopback: LOOPBACK_HOSTS.has(clientIp(request)),
          // The same per-label bucket the file-plane READS use — a cursor poll
          // is the same shape of traffic, and `GET /api/files` having no rate
          // limit at all is a named below-floor finding this route does not
          // repeat.
          checkRateLimit: rateLimit
            ? (label) => checkConnRateLimit(fileReadBuckets, label, fileReadRateLimitMax)
            : undefined,
          respondJson: (status, payload) => respondAdminJson(response, status, payload),
        });
        if (handled) bailFromOnRequest();
      }
      // The cell's own git history, readable by the linked desktop
      // (feature-cloud-managed-git-posture). In cloud-managed posture the cell
      // is the sole committer, so this is the ONLY history that describes the
      // project — the desktop's local repo has none, which is what made its
      // History tab say "No saved versions yet" under a "Cloud is saving" note.
      //
      // In NEITHER canvas allowlist (DDR-088): the canvas origin is untrusted
      // content and has no business reading a project's commit history, let
      // alone asking the cell to hand back a file at an arbitrary object name.
      if (
        (authPath === HISTORY_PATH || authPath === HISTORY_FILE_PATH) &&
        !(studioProxy && isCanvasHost(request))
      ) {
        const handled = await handleHistoryRoutes({
          path: authPath,
          method,
          query: Object.fromEntries(new URL(url, 'http://x').searchParams),
          bearer: (request.headers?.authorization ?? '').replace(/^Bearer\s+/i, '').trim() || null,
          verify: verifyPeer,
          matchesScope,
          repoDir: workspaceMode ? repoDir : null,
          designRoot: journalDesignRoot,
          // A capture ceiling above the blob cap, so a legitimate canvas body
          // is never SILENTLY truncated into a plausible-looking wrong file.
          // The route still checks `cat-file -s` before reading anything.
          run: workspaceMode && repoDir ? createGitRunner({ maxCapture: 4 * 1024 * 1024 }) : null,
          projectName: process.env.MAUDE_PROJECT_NAME ?? null,
          // The same per-label bucket the file-plane READS use — a History poll
          // is the same shape of traffic.
          checkRateLimit: rateLimit
            ? (label) => checkConnRateLimit(fileReadBuckets, label, fileReadRateLimitMax)
            : undefined,
          respondJson: (status, payload) => respondAdminJson(response, status, payload),
          response,
        });
        if (handled) bailFromOnRequest();
      }
      // The file plane's read half — one manifest entry's bytes. A NEW route,
      // deliberately NOT a widening of `/_asset-file/` (its GET-is-presence-
      // only posture is a recorded review decision). Read-only by
      // construction; every post-auth refusal is 404 — no oracle.
      if (authPath.startsWith(PROJECT_FILE_PREFIX)) {
        const handled = await handleProjectFileRoute({
          request,
          response,
          pathname: authPath,
          method,
          dataDir,
          secret,
          matchesScope,
          designRoot:
            workspaceMode && repoDir
              ? join(repoDir, process.env.MAUDE_DESIGN_ROOT ?? '.design')
              : null,
          // Cell materializer — a disk miss on a cell is a cache miss.
          materializer,
          checkRateLimit: rateLimit
            ? (req) => checkRateLimit(rateBuckets, req, { store: rateStore, ip: clientIp(req) })
            : undefined,
          // The GENEROUS per-label bucket, its own map — a fresh link pulls a
          // whole design system in one pass and must not starve (or be
          // starved by) the asset write budget.
          checkReadRateLimit: rateLimit
            ? (label) => checkConnRateLimit(fileReadBuckets, label, fileReadRateLimitMax)
            : undefined,
        });
        if (handled) bailFromOnRequest();
      }
      // Cloud Phase 20 — the take-your-work-home export, started by the owner
      // (or the dashboard on the owner's behalf) with a project access token.
      if (authPath === '/api/export') {
        const handled = await handleExportRoute({
          request,
          path: authPath,
          method,
          repoDir: workspaceMode ? repoDir : null,
          run: workspaceMode && repoDir ? createGitRunner() : null,
          respondJson: (status, payload) => respondAdminJson(response, status, payload),
        });
        if (handled) bailFromOnRequest();
      }
      if (
        authPath === '/auth/login' ||
        authPath === '/auth/logout' ||
        authPath === '/auth/session' ||
        // Issue #204 — the Maude app trades the hub sign-in page's one-time code.
        authPath === '/auth/desktop/exchange' ||
        // Cloud Phase 6 — magic-link invites. `/join/<token>` only LOOKS
        // (a link preview must not burn an invite); `/join` POST redeems.
        authPath === '/join' ||
        authPath.startsWith('/join/')
      ) {
        // NEVER LET THIS THROW INTO THE REQUEST LOOP (same rule as
        // `mintCanvasToken` above): a non-null throw out of `onRequest` is not
        // a 500, it is the hub process exiting — and these are the UNAUTHENTICATED
        // human doors, the ones a mangled link or a hostile body reaches first.
        // A handler bug answers 500 to one request; it does not drop every
        // collab socket (security review 2026-08-21, F1).
        let handled = false;
        try {
          handled = await handleAuthRoutes({
            request,
            response,
            path: authPath,
            method,
            dataDir,
            secret,
            publicUrl,
            env: doorEnv,
            checkRateLimit: rateLimit
              ? (req) => checkRateLimit(rateBuckets, req, { store: rateStore, ip: clientIp(req) })
              : undefined,
            respondRateLimited: () => respondRateLimited(response),
            respondJson: (status, payload) => respondAdminJson(response, status, payload),
            readJsonBody,
            kickLabel,
            pushActivity: note,
          });
        } catch (err) {
          console.error(`[hub] auth route ${authPath} failed: ${err?.message ?? err}`);
          if (!response.headersSent) respondAdminJson(response, 500, { error: 'internal error' });
          else response.end();
          handled = true;
        }
        if (handled) bailFromOnRequest();
      }

      if (url === '/admin' || url.startsWith('/admin?')) {
        respondAsset(response, ADMIN_HTML, 'text/html; charset=utf-8', { hardenAdminOrigin: true });
        bailFromOnRequest();
      }
      if (url === '/admin/') {
        // RELATIVE redirect (not '/admin') so it survives a path-stripping
        // reverse proxy: the browser is at <prefix>/admin/ and resolves
        // '../admin' against it → <prefix>/admin, preserving the mount prefix.
        // An absolute '/admin' would drop the prefix and 404 on the proxy.
        response.writeHead(301, { Location: '../admin' });
        response.end();
        bailFromOnRequest();
      }
      if (url === '/admin/style.css' || url.startsWith('/admin/style.css?')) {
        respondAsset(response, ADMIN_CSS, 'text/css; charset=utf-8', { hardenAdminOrigin: true });
        bailFromOnRequest();
      }
      if (url === '/admin/app.js' || url.startsWith('/admin/app.js?')) {
        respondAsset(response, ADMIN_JS, 'application/javascript; charset=utf-8', {
          hardenAdminOrigin: true,
        });
        bailFromOnRequest();
      }
      if (url.startsWith('/admin/api/')) {
        await handleAdminApi({
          request,
          response,
          dataDir,
          secret,
          port,
          startedAt,
          peers,
          liveHasContent,
          kickLabel,
          publicUrl,
          rateBuckets,
          rateStore,
          clientIp,
          rateLimit,
          activity,
          sqlitePath,
          insecureHttp,
          durability,
          accepted,
          env: doorEnv,
          note,
          audit,
          changesNow,
          refreshBackupSummary,
          // "Back up now": joins a backup in flight, never starts a second.
          backupNow: backupTarget ? () => stopBackups.now() : null,
          backupRunning: () => stopBackups.running?.() ?? false,
        });
        bailFromOnRequest();
      }
      // ---- THE STUDIO (Cloud Phase 27 A2 / DDR-209) -----------------------
      //
      // Everything the hub does not own itself belongs to the real studio. The
      // direction is deliberate: the studio's route table grows every phase and
      // the hub's does not, so an allowlist of HUB paths keeps new studio
      // features working in the cloud without anyone remembering this file.
      if (studioProxy && !isHubOwned(authPath)) {
        const verdict = doorVerdict({
          request,
          pathname: authPath,
          session: browserSession(dataDir, secret, request),
        });
        if (verdict?.kind === 'paused') {
          respondAsset(
            response,
            servicePage('Paused', PAUSED_MESSAGE),
            'text/html; charset=utf-8',
            {
              hardenAdminOrigin: true,
            }
          );
          bailFromOnRequest();
        }
        if (verdict?.kind === 'no-project') {
          respondJson(response, 503, { error: 'this workspace has no design project yet' });
          bailFromOnRequest();
        }
        if (verdict?.kind === 'sign-in') {
          // DDR-247 — an EMBEDDED studio (`/?open=…&embed=1`, framed by an app
          // on MAUDE_EMBED_ORIGINS) cannot follow that redirect: the sign-in
          // page refuses to be framed. It gets a frameable page that says so,
          // links to the normal sign-in in a new tab, and tells the embedder
          // `auth-required`. Only when embedders are configured at all.
          if (
            isEmbedPageRequest(request, authPath) &&
            parseEmbedOrigins(process.env.MAUDE_EMBED_ORIGINS).length > 0
          ) {
            const page = embedSignInPage({ request });
            response.writeHead(401, page.headers);
            response.end(request.method === 'HEAD' ? undefined : page.html);
            bailFromOnRequest();
          }
          // An HTML navigation gets a redirect it can follow; an API call gets
          // a 401 it can read. Sending a fetch() to the control plane's sign-in
          // page produces a CORS error in the console and nothing on screen.
          if ((request.headers?.accept ?? '').includes('text/html')) {
            rememberReturnTo(request, response, authPath);
            response.writeHead(302, { location: verdict.to, 'cache-control': 'no-store' });
            response.end();
          } else {
            // S9.21d — a cookie whose session an access notice ENDED hears why
            // (link-off / access-withdrawn); any other cookie, today's answer.
            respondJson(
              response,
              401,
              signInRefusal(
                endedSessionReason(dataDir, cookieValue(request, BROWSER_SESSION_COOKIE))
              )
            );
          }
          bailFromOnRequest();
        }
        knownCanvasesFile?.refresh();
        const handled = await studioProxy.handle({
          request,
          response,
          pathname: authPath,
          method,
          session: browserSession(dataDir, secret, request),
        });
        if (handled) bailFromOnRequest();
      }

      // Fall through — Hocuspocus' default handler responds to unknown routes.
    },

    async onConnect({ documentName, socketId, context }) {
      // Pre-init peers entry without the `connection` reference — that field
      // isn't on the onConnect payload in @hocuspocus/server 4.x; we patch it
      // in via the `connected` hook below. Keeping the entry available here
      // so /admin/api/peers shows pending connections during auth.
      const user = context?.user?.name ?? 'anon';
      peers.set(socketId, {
        socketId,
        documentName,
        user,
        scope: null,
        connectedAt: Date.now(),
        connection: null,
      });
      if (verbose) {
        console.log(
          `[hub] connect documentName=${sanitizeForLog(documentName)} user=${sanitizeForLog(user)}`
        );
      }
    },
    // Note: the join activity event is emitted from the `connected` hook below,
    // not here — onConnect fires BEFORE onAuthenticate, so context.user is still
    // 'anon'. By `connected` the real label is known (same reason peers.user is
    // patched there for kickSessionsForLabel — DDR-053 §4).
    async connected({ socketId, connection, context }) {
      // Per @hocuspocus/server 4.x types: `connection` is delivered on the
      // `connected` hook (post-auth, post-document-load), NOT onConnect.
      // The context.user is ALSO only populated here — onConnect fires BEFORE
      // onAuthenticate, so the Map entry recorded `user: 'anon'` there.
      // Patch BOTH fields so kickSessionsForLabel matches correctly (DDR-053 §4).
      const entry = peers.get(socketId);
      if (!entry) return;
      entry.connection = connection;
      const realUser = context?.user?.name;
      if (realUser) entry.user = realUser;
      if (context?.user?.scope) entry.scope = context.user.scope;
      pushActivity(activity, {
        type: 'join',
        user: entry.user,
        doc: entry.documentName,
      });
    },
    async onDisconnect({ documentName, socketId, context }) {
      const user = context?.user?.name ?? 'anon';
      peers.delete(socketId);
      pushActivity(activity, { type: 'leave', user, doc: documentName });
      if (verbose) {
        console.log(
          `[hub] disconnect documentName=${sanitizeForLog(documentName)} user=${sanitizeForLog(user)}`
        );
      }
    },
    async onLoadDocument({ documentName }) {
      if (verbose) console.log(`[hub] load documentName=${sanitizeForLog(documentName)}`);
    },

    /**
     * The control document carries no presence — DDR-226 §4.
     *
     * `connectionConfig.readOnly` gates Y content and not awareness, and every
     * valid token of every scope is admitted to `maude.files` by design. That
     * combination made it an authenticated cross-scope broadcast bus: a peer
     * could publish arbitrary state, for as many synthetic clientIDs as it
     * liked, to every other peer on the hub. Emptying the state map here is
     * what the re-encode downstream sees, so nothing is stored and nothing
     * fans out. Every other document keeps presence untouched.
     */
    async beforeHandleAwareness({ document, states, context, connection }) {
      if (dropCtlAwareness({ document, states })) return;
      // V2-1.15 §5.3 (A10) — a person's `holding` is stamped with the bearer's
      // identity, and dropped from a read-only connection.
      sanitizeHoldingAwareness({ context, connection, states });
      // V2-1.7 §5.5 / L11 (S9.5): Bring everyone here needs `summon` on this
      // document — the field is stripped from any connection lacking it.
      stripSummon({ states, context });
      // V2-8.9 round B L1 — the presence role word is the hub's, from this connection's access.
      stampHubRole({ states, context });
      // Gate 0 A18 (S9.13): picks never ride presence, whoever sends them.
      stripVoteAwareness({ states });
      // S3.7b (S3-present-session §2, D11): `present` + the presenter's `pointer`
      // need `edit` on this document; `watching` is never stripped.
      stripPresent({ states, context });
    },

    // A content change tells the cell's DO, so a parked desktop's
    // `/_cell/state` probe can see it without waking anything. Throttled and
    // fire-and-forget; a no-op on a self-hosted hub. See cell-change-signal.mjs.
    async onChange({ documentName }) {
      if (!isFilesCtlDoc(documentName)) cellChange.note();
    },

    // DDR-241 §7 / T7 — a permission cached on a connection is not a boundary.
    // Re-assert read-only on EVERY message in accepted-revisions mode, so an
    // already-open socket (or one whose flag was loosened) cannot write either.
    async beforeHandleMessage(payload) {
      accepted?.fence(payload);
    },

    // Cloud Phase 16 Task 1 — server-owned history.
    //
    // `afterStoreDocument`, not `onChange`: by the time this fires the SQLite
    // extension has already persisted, and Hocuspocus has applied its own
    // debounce. Committing on every change event would produce one commit per
    // keystroke; committing before the store would let a crash leave a commit
    // describing a state the hub does not have.
    //
    // Wrapped so a projection failure can never propagate into the store hook
    // — an exception here aborts storage for every OTHER document too.
    // `lastContext`, NOT `context` — the store payload names it that (it is the
    // context of the connection whose change triggered the store, which is
    // exactly the person to attribute the commit to). Reading `context` here
    // silently yields undefined, and the only symptom is every server commit
    // authored by "Unknown editor" — a lie that git blame repeats forever.
    async afterStoreDocument({ documentName, document, lastContext }) {
      documentEvents.stored({ documentName, document });
      // "Changes" (change-stats.mjs): one debounced store of a canvas document
      // that a PERSON's connection caused is one change. Not the control
      // document, not a store with nobody behind it (the hub's own loads and
      // conversions), and not in accepted revisions — there the documents are
      // read-only and the edit is an action in the project store, counted there.
      if (
        lastContext?.user &&
        !isFilesCtlDoc(documentName) &&
        slugFromDocName(documentName) &&
        accepted?.health?.({ privileged: true })?.mode !== 'transactions'
      ) {
        countSyncedChange(dataDir);
      }
      if (!workspace) return;
      try {
        await workspace.onDocumentStored({ documentName, document, user: lastContext?.user });
      } catch (err) {
        console.error(`[hub] workspace projection failed: ${err.message}`);
      }
    },
  });

  // Hocuspocus unloads by NAME: a direct connection's second unload could delete the
  // document a peer had just loaded. See unload-by-identity.mjs.
  unloadByIdentity(server.hocuspocus);

  // Sync v2 Increment 2 — the poke. Built here because it needs the running
  // instance's document map; subscribed to the journal in
  // `startJournalReconciler`, so a hub with no checkout never emits one.
  //
  // `server` is a `Server` — the HTTP/WS host — and its documents live one
  // level down on `.hocuspocus`. `createFilesPoke` resolves either shape and
  // says so loudly if it can find neither; passing the wrong one used to be a
  // silent no-op, because "no document" is also what an unattached project
  // legitimately looks like. See `documentMap` in files-ctl.mjs.
  // V2-1.16 L3 (S9.4): a canvas-only ctl connection is told only what it sees.
  const pokeVisibility = createPokeVisibility({ designRoot: journalDesignRoot, journal });
  const filesPoke = createFilesPoke({ instance: server, visibility: pokeVisibility });
  const documentsPoke = createFilesPoke({
    instance: server,
    documentsOnly: true,
    coalesceMs: 50,
    visibility: pokeVisibility,
  });
  const documentEvents = createDocumentEvents({ poke: documentsPoke });
  // Keeps an idle peer's sockets — control AND canvas — from recycling every
  // ~33 s (and re-running discovery each time). See `createSocketKeepalive`.
  const ctlKeepalive = createSocketKeepalive({ instance: server });
  ctlKeepalive.start();
  const cellChange = createCellChangeSignal({
    url: process.env.MAUDE_PROJECT_STORE_URL || null,
    token: process.env.MAUDE_PROJECT_STORE_TOKEN || null,
  });

  // ---- accepted revisions (DDR-241) ---------------------------------------
  // The store's durable home (DDR-241 §2): a cell's Durable Object through
  // the container's outbound route, or this hub's own data volume.
  const projectStore = process.env.MAUDE_PROJECT_STORE_URL
    ? openRemoteProjectStore({
        url: process.env.MAUDE_PROJECT_STORE_URL,
        token: process.env.MAUDE_PROJECT_STORE_TOKEN || null,
      })
    : openSqliteProjectStore(dataDir);
  acceptedChanges = createAcceptedChanges(projectStore);
  // Gate 0 A18 (S4.6 / S9.13) — the hub holds a linked project's ballots and
  // the timer; the routes are rows in `routes-v2/votes.mjs`.
  votesRoutes = createVotesRoutes({
    store: projectStore,
    projectId: process.env.MAUDE_TENANT_ID || 'local',
    auth: (req) => acceptedAuth(req),
    poke: createVotesPoke({ instance: server, visibility: pokeVisibility }),
    // Per-person write budget (`VOTES_WRITE_LIMIT`); off with the hub's other limits.
    ...(rateLimit ? {} : { writeLimit: null }),
  });
  // A disposable data directory (a cloud container) cannot back an
  // acknowledgement — the mode switch refuses rather than promise saves it
  // could lose on the next rollout (T11: no weakened "saved" semantics).
  const storeDurable = projectStore.kind === 'remote' || process.env.MAUDE_DATA_EPHEMERAL !== '1';
  // The checkout's declared group PATHS, or null when the owner has declared
  // none (the kernel's `allowUndeclaredGroup`). Re-read on every call through
  // the one shared predicate (`readCanvasGroups` → `declaredCanvasGroups`) —
  // the 5 s cache let the kernel call a project undeclared for seconds after
  // the owner declared it while its paired studio already refused (final-3
  // attacker I2). One small file read per proposal path check.
  const acceptedCanvasGroups = () => {
    const root = designRootFor();
    const groups = root ? readCanvasGroups(root) : null;
    return groups ? groups.map((g) => (typeof g === 'string' ? g : g.path)) : null;
  };
  // The project's labels and design systems, read from the checkout's config
  // — only names and contained relative paths travel (a copy re-checks them).
  let projectConfigCache = { at: 0, value: null };
  const containedRel = (p) =>
    typeof p === 'string' &&
    p.length > 0 &&
    p.length <= 256 &&
    !p.startsWith('/') &&
    !/(^|\/)\.\.(\/|$)/.test(p) &&
    !/[\\\0]/.test(p);
  const acceptedProjectConfig = () => {
    if (Date.now() - projectConfigCache.at < 5000) return projectConfigCache.value;
    let value = null;
    try {
      const root = designRootFor();
      const cfg = root ? JSON.parse(readFileSync(join(root, 'config.json'), 'utf8')) : null;
      if (cfg && typeof cfg === 'object') {
        const canvasGroups = (Array.isArray(cfg.canvasGroups) ? cfg.canvasGroups : [])
          .filter((g) => g && typeof g === 'object' && containedRel(g.path))
          .filter((g) => typeof g.label === 'string' && g.label.length <= 64)
          .slice(0, 32)
          .map((g) => ({ label: g.label, path: g.path }));
        const designSystems = (Array.isArray(cfg.designSystems) ? cfg.designSystems : [])
          .filter((d) => d && typeof d.name === 'string' && /^[\w .-]{1,64}$/.test(d.name))
          .filter((d) => containedRel(d.path))
          .filter((d) => d.tokensCssRel == null || containedRel(d.tokensCssRel))
          .slice(0, 16)
          .map((d) => ({
            name: d.name,
            path: d.path,
            ...(typeof d.tokensCssRel === 'string' ? { tokensCssRel: d.tokensCssRel } : {}),
          }));
        value = { canvasGroups, designSystems };
      }
    } catch {
      value = null;
    }
    projectConfigCache = { at: Date.now(), value };
    return value;
  };
  /** slug → design-root-relative `.tsx` path, from the checkout (workspace mode). */
  const checkoutCanvasPaths = () => {
    const root = designRootFor();
    if (!root) return new Map();
    // fix/207 — a `_` module in a folder is a document the studio syncs; only
    // `_` folders (and `_` names at the design root) are runtime state.
    return checkoutCanvasPathsIn(root, (rel) =>
      canvasSlugFromRel(rel, process.env.MAUDE_DESIGN_ROOT ?? '.design')
    );
  };
  /** Folders under the declared canvas groups (runtime `_*` and dot-dirs excluded). */
  const checkoutFolders = () => {
    const root = designRootFor();
    const groups = acceptedCanvasGroups() ?? [];
    if (!root || groups.length === 0) return [];
    const out = [];
    const walk = (abs, rel, depth) => {
      if (depth > 16) return;
      let entries;
      try {
        entries = readdirSync(abs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('_') || e.name.startsWith('.')) continue;
        if (e.name === 'node_modules') continue;
        const childRel = `${rel}/${e.name}`;
        out.push(childRel);
        walk(join(abs, e.name), childRel, depth + 1);
      }
    };
    for (const g of groups) walk(join(root, ...g.split('/')), g, 1);
    return out;
  };
  accepted = createAcceptedRevisions({
    server,
    store: projectStore,
    // Task 2.8 — provenance by channel, and the cross-canvas copy hold for an agent's writes.
    provenance: writeProvenance,
    audiences: audienceLookup,
    agentGate,
    agentAudit,
    // "Changes" is exact: a commit here opens the count's one-minute cache.
    onRevision: () => acceptedChanges?.touch(),
    projectId: process.env.MAUDE_TENANT_ID || 'local',
    canvasGroups: acceptedCanvasGroups,
    projectConfig: acceptedProjectConfig,
    designRel: '.design',
    deleteDocument: (name) => {
      deleteDocument({ name, server, sqlitePath, dataDir, docsTail });
    },
    reviveDocument: (name) => {
      try {
        clearTombstone(dataDir, name);
      } catch {
        /* the revived document is recreated either way */
      }
    },
    // Each accepted document named, so the poke can be scoped (L3); a
    // structure-only action (dirs) names none and reaches project sessions.
    onAccepted: ({ changes } = {}) => {
      const names = (changes ?? []).map((ch) => ch?.doc).filter((d) => typeof d === 'string');
      if (names.length === 0) documentEvents.changed();
      for (const documentName of names) documentEvents.changed({ documentName });
    },
    // Baseline import (T30): the storage listing, the project's deletions,
    // and — in workspace mode — the checkout as the path/folder authority.
    listDocuments: listDocs,
    tombstoned: () => new Set(listTombstones(dataDir).map((t) => t.name)),
    checkoutPath: (slug) => checkoutCanvasPaths().get(slug) ?? null,
    checkoutBody: (rel) => {
      const root = designRootFor();
      if (!root) return null;
      try {
        return readFileSync(join(root, ...rel.split('/')), 'utf8');
      } catch {
        return null;
      }
    },
    checkoutDirs: () => checkoutFolders(),
    storeDurable,
    // V2-1.12 §5.2 — a hub with a checkout tells ITS OWN studio child the
    // project format: the child gates (view only, the banner) from
    // `_state/hub-format.json` under the `cell:self` key, paired or not.
    // V2-1.12 §5.2 — a hub that supervises a studio child tells IT the
    // project format, through a file in the HUB's own data dir (never the
    // tenant's checkout, DDR-054) that the child is pointed at by env.
    onFormat: (formatVersion, epoch) => {
      if (!studioFormatFile) return;
      const tmp = `${studioFormatFile}.${randomBytes(8).toString('hex')}.tmp`;
      try {
        writeFileSync(
          tmp,
          `${JSON.stringify({ hub: 'cell:self', formatVersion, epoch, seenAt: new Date().toISOString() })}\n`,
          { flag: 'wx', mode: 0o644 }
        );
        renameSync(tmp, studioFormatFile);
      } catch (err) {
        console.warn(`[hub] could not hand the project format to the studio: ${err.message}`);
      }
    },
    browserUnpaired: studioEnabled && !studioPairingToken,
    checkoutHasCanvases: () => checkoutCanvasPaths().size > 0,
  });
  // The persistent mode decides the fence, and the reconcile then makes every
  // accepted document match its store head.
  //
  // This comment used to claim the read "resolves long before the caller's
  // `listen()`", so no peer could connect before the mode was known. True of a
  // local SQLite file; not of a cloud cell, whose store is a Durable Object
  // across the network on a container that cold-starts constantly — and the
  // production caller below does not await this promise, only the tests do. So
  // the fence no longer relies on the timing: an unread mode fences
  // (`hub-integration.mjs`), and this is an optimisation, not a guarantee.
  /** The checkout's declared `formatVersion` (absent, unreadable or no checkout = 1). */
  const checkoutFormatVersion = () => {
    if (!journalDesignRoot) return 1;
    // The checkout is TENANT content: never follow a link, never block on a
    // FIFO or a device (a boot that hangs), never read more than a config is.
    let fd = -1;
    try {
      fd = openSync(
        join(journalDesignRoot, 'config.json'),
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK
      );
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > 1024 * 1024) return 1;
      const v = JSON.parse(readFileSync(fd, 'utf8'))?.formatVersion;
      return Number.isSafeInteger(v) && v >= 1 ? v : 1;
    } catch {
      return 1;
    } finally {
      if (fd >= 0) closeSync(fd);
    }
  };
  // p8-v1-drop-cloud — the boot conversion's gate, its backup and its handle. A test may hand in
  // the two versions, or `v2Convert: false` (createHub is never configured from env, so nothing
  // in a fleet can). p8-selfhost-convert: a cell OR a self-hosted workspace hub converts, and the
  // env's `CELL_V2_CONVERT=0` (the operator's kill switch, for both) stops it.
  const v2Conversion = createV2Conversion({
    gate:
      config.v2Convert === false
        ? { run: false, reason: 'off' }
        : conversionGate({
            hubVersion: config.v2Convert?.versions?.hub ?? HUB_VERSION,
            releaseVersion: config.v2Convert?.versions?.release ?? releaseVersion(),
            workspaceMode,
          }),
    projects: () => [
      {
        // A self-hosted hub has no tenant: its one project is `local`, as everywhere else here.
        id: process.env.MAUDE_TENANT_ID || 'local',
        coordinator: accepted,
        backup: config.v2Convert?.backup ?? (() => backupBeforeConversion()),
      },
    ],
  });
  // The pre-conversion generation: the documents AND the checkout, in the hub's configured backup
  // target (a cell's bucket prefix, a self-hosted hub's MAUDE_BACKUP_TARGET / MAUDE_S3_*) under
  // `v2-convert/` (its own keyspace, so the regular schedule never prunes it). A hub with no
  // backup target keeps it in `<dataDir>/v2-convert/` — unless that disk is disposable, when
  // there is nowhere durable to put it and the project is not converted.
  async function backupBeforeConversion() {
    let target;
    if (bootTarget) target = prefixedTarget(await backupTarget(), BACKUP_PREFIX);
    else if (process.env.MAUDE_DATA_EPHEMERAL !== '1')
      target = fileTarget(join(dataDir, BACKUP_PREFIX));
    else throw Object.assign(new Error('no durable backup target'), { code: 'no-durable-backup' });
    const out = await runBackup({
      dataDir,
      target,
      onAttempt: noteBackup('before-conversion'),
      repoDir: process.env.MAUDE_REPO_DIR || null,
      run: process.env.MAUDE_REPO_DIR ? createGitRunner() : null,
    });
    return `${target.describe} ${out.prefix}`;
  }
  const acceptedReady = accepted
    .refresh()
    // V2-1.12 §5.2 — a hub with a checkout (a cell, a workspace hub) seeds the
    // project format from that checkout's config.json, RAISE-ONLY: a checkout
    // can raise the project, never lower it (only the owner's flip does).
    .then(() => {
      const fmt = checkoutFormatVersion();
      return fmt > 1
        ? accepted.seedFormat(fmt).catch((err) => {
            console.error(`[transactions] format seed failed: ${err.message}`);
          })
        : null;
    })
    // A switch that died mid-import is finished before anything reconciles.
    .then(() => accepted.resumeImport())
    // A brand-new project may start in accepted revisions (G3a).
    .then(() => accepted.adoptNewProjectMode(process.env.MAUDE_NEW_PROJECT_MODE))
    .then(() => accepted.reconcile())
    .catch((err) => console.error(`[transactions] startup reconcile failed: ${err.message}`))
    // The stable 2.0.0 cloud converts every project (decision maude/v2-michal-drop-v1-auto-convert,
    // v2-convert.mjs) — after the store was read, never on an rc or a 1.x image, never throwing.
    .then(() => v2Conversion.run());

  return {
    server,
    sqlitePath,
    port,
    secret,
    dataDir,
    publicUrl,
    startedAt,
    version: HUB_VERSION,
    peers,
    activity,
    backupTarget,
    s3Source,
    workspaceMode,
    repoDir,
    /** The supervised studio child. Null outside workspace mode. */
    studio,
    /** The cell blob cache (MAUDE_CELL_MATERIALIZE). Null everywhere else. */
    materializer,
    /** The live agent, once started. Null outside workspace mode. */
    get workspace() {
      return workspace;
    },

    /**
     * Take over WebSocket upgrades for the studio's live surfaces.
     *
     * The studio's panels are WebSockets — the inspector feed and the
     * per-canvas collab rooms — so a proxy that only speaks HTTP delivers a
     * studio whose Layers panel never updates and whose presence cursors never
     * appear. That is precisely the class of "it looks like the desktop but
     * behaves worse" this phase exists to end.
     *
     * Hocuspocus installs its own `upgrade` listener and treats the path as a
     * document name, so both cannot simply co-exist: an unclaimed `/_ws` would
     * become a Yjs document called `_ws`. We take the listeners off, put ours in
     * front, and delegate everything that is not the studio's back to them —
     * rather than `prependListener`, which would leave Hocuspocus running on the
     * same socket after we had already spliced it.
     */
    attachStudioUpgrades() {
      if (!studioProxy) return;
      const httpServer = server.httpServer;
      if (!httpServer) return;
      const existing = httpServer.listeners('upgrade');
      httpServer.removeAllListeners('upgrade');
      httpServer.on('upgrade', (request, socket, head) => {
        // The CANVAS origin's live sockets — collab rooms + HMR — first, and by
        // capability, not by session: the canvas origin is cookieless by design
        // (DDR-054), so `browserSession` can never say yes there, and routing
        // these through the session gate is exactly the 401 that kept cloud
        // collaboration dead (RCA issue-cloud-live-collaboration-dead). Checked
        // before the `/_ws` prefix test because the HMR socket's path IS `/_ws`.
        knownCanvasesFile?.refresh();
        if (isCanvasHost(request)) {
          studioProxy.handleCanvasUpgrade({
            request,
            socket,
            head,
            // NO PREFIX — the data plane already stripped it (same contract as
            // the HTTP canvas lane above).
            pathPrefix: '',
            verifyToken: (token) =>
              verifyRenderToken({ secret, token, project: process.env.MAUDE_TENANT_ID ?? null }),
          });
          return;
        }
        const path = (request.url ?? '').split('?')[0];
        if (!path.startsWith('/_ws')) {
          for (const listener of existing) listener.call(httpServer, request, socket, head);
          return;
        }
        studioProxy.handleUpgrade({
          request,
          socket,
          head,
          session: browserSession(dataDir, secret, request),
        });
      });
    },
    /**
     * Boot the server-side history agent. Separate from createHub() because it
     * clones, shells out to git and touches a disk — none of which a test that
     * only wants a Hocuspocus instance should pay for.
     *
     * Reports rather than throws: a cell that cannot keep history must still
     * serve the tenant's work.
     */
    async startWorkspaceAgent(deps = {}) {
      if (!workspaceMode) return { state: 'skipped', reason: 'not a workspace hub' };
      if (!repoDir) return { state: 'skipped', reason: 'MAUDE_REPO_DIR is not set' };
      const make = deps.createWorkspaceAgent ?? createWorkspaceAgent;
      const seed = deps.seedRepo ?? seedRepo;
      const runner = deps.run ?? createGitRunner();

      const seeded = await seed(repoDir, runner, {
        url: process.env.MAUDE_SEED_REPO ?? '',
        branch: process.env.MAUDE_SEED_BRANCH ?? '',
      });
      // Recorded, not only logged — see bootReport. The reason is kept because
      // "the clone failed" without it sends the next person back to guessing.
      bootReport.seed = { state: seeded.state, reason: seeded.reason ?? null };
      if (seeded.state === 'failed') {
        // Loud, but not fatal. A cell that refuses to start on a bad seed URL
        // is a cell the operator cannot reach to fix the seed URL.
        console.error(`[hub] seed repo failed: ${seeded.reason}`);
      } else if (seeded.state === 'cloned') {
        console.log(`[hub] seeded workspace from ${seeded.url}`);
      }

      const agent = make({
        repoDir,
        designRel: process.env.MAUDE_DESIGN_ROOT ?? '.design',
        // Under accepted revisions a paired studio child is THE projector of
        // this checkout (T14); the agent then only commits.
        writesCheckout: () => !(studioPairingToken && accepted?.acceptedMode()),
        ...deps.options,
      });
      const started = await agent.start();
      bootReport.history = { state: started.state, reason: started.reason ?? null };
      if (started.state !== 'failed') workspace = agent;

      // Cloud Phase 19 — the mirror clock. Enabled only when this cell knows
      // its control plane; a self-hosted hub never ticks. The schedule asks
      // "is a mirror configured" each tick, so connecting one needs no restart.
      if (!mirror) {
        mirror = scheduleMirror({ repoDir, run: runner });
        if (mirror.enabled) console.log('[mirror] schedule armed');
      }
      // Phase 23 B2 — removals reach LIVE sessions. Same enablement rule as
      // the mirror clock: only a cell that knows its control plane ticks.
      if (!revocationSweep) {
        revocationSweep = scheduleRevocationSweep({
          dataDir,
          revokeForOwner: revokeTokensForOwner,
          kickLabel,
        });
        if (revocationSweep.enabled) console.log('[revocation] sweep armed');
      }
      return { ...started, seed: seeded.state };
    },
    /** Record the asset sweep's result for /health (see bootReport). */
    recordAssetSweep(summary) {
      bootReport.assets = summary;
    },
    /**
     * Record the bucket → checkout restore for /health.
     *
     * Kept SEPARATE from `assets` rather than folded into it: the two lanes
     * fail for different reasons and the operator question is different. A
     * non-zero `restored` is the visible symptom of an ephemeral checkout, and
     * it is the number that says how close this cell came to serving a project
     * full of grey boxes.
     */
    recordAssetHydrate(summary) {
      bootReport.assetsRestored = summary;
    },
    /**
     * Hand the boot sequence's sweeper to the proxy's post-upload hook (B3).
     *
     * It is built in `runAsMain()`, where the storage credentials resolve, and
     * consumed by a closure created here in `createHub()` — two different
     * function scopes, so this crosses the boundary explicitly. The first
     * attempt assigned straight across it, which in an ES module is not a
     * closure write but a `ReferenceError` on every cell boot with storage
     * configured. Caught by the linter, not by a test, and worth the sentence.
     */
    setWriteBehind(wb) {
      writeBehind = wb;
    },
    /** The file journal, or null on a hub with no checkout. Tests read it. */
    journal,
    /**
     * Arm the journal's durability + reconciliation, AFTER the port is bound.
     *
     * POST-BIND is not a detail. The first walk of a rehydrated checkout
     * re-hashes every file — the restore reset every mtime, so the sha cache
     * misses across the board — and `portReadyTimeoutMS` is already 30 minutes
     * because rehydrate runs before the hub binds. Putting a full hash pass in
     * front of the listener would make availability a function of project size
     * all over again. So the cell SERVES STALE UNTIL REPAIRED: the manifest
     * answers from whatever the journal already knows, and the walk corrects it
     * moments later.
     *
     * Two things start here:
     *   1. the R2 tail write-behind, subscribed to every append;
     *   2. the walk-import reconciler — once now, then on a slow belt.
     */
    async startJournalReconciler({ target, intervalMs = walkIntervalFromEnv() } = {}) {
      if (!journal || !journalDesignRoot) return { state: 'off', reason: 'no checkout' };
      journalTail = createJournalTail({ journal, target });
      // ONE append, two subscribers — durability and delivery. Neither may
      // fail the other, and neither may fail the write that already landed.
      journal.onAppend(() => {
        journalTail?.schedule();
        // Increment 2: tell every attached peer the journal moved. A cell's
        // own studio child is one of those peers, which is what closes the
        // container watcher gap — structurally, and for the WHOLE fleet rather
        // than for the one pilot tenant.
        filesPoke.schedule(journal.head());
        cellChange.note();
      });

      // The reconciler is the TRUTH and the hooks are the optimization: a
      // git-level restore, a write site nobody hooked, or a class flip all
      // land here rather than being lost.
      //
      // The flat-twin quarantine runs FIRST (2.0.4), on the same belt: a twin it
      // parks is tombstoned rather than walked, and at boot this happens before
      // the workspace agent indexes the checkout (startWorkspaceAgent is called
      // after this one), so the agent never adopts the debris as the canvas.
      // A later pass tells a running agent to let go of what it moved.
      const parkFlatTwins = () =>
        quarantineFlatCanvasTwins({
          journal,
          designRoot: journalDesignRoot,
          onMoved: (rels) => workspace?.releasePaths?.(rels),
        });
      parkFlatTwins();
      const first = walkImport({ journal, designRoot: journalDesignRoot });
      if (first.appended > 0) await journalTail.flush();
      walkImportTimer = setInterval(() => {
        try {
          parkFlatTwins();
          walkImport({ journal, designRoot: journalDesignRoot });
          // Bodies the agent held for want of a config (2.0.4) land once it is back.
          workspace?.retryHeld?.().catch?.(() => {});
        } catch (err) {
          console.error(`[journal] walk-import pass failed: ${err.message}`);
        }
      }, intervalMs);
      walkImportTimer.unref?.();
      console.log(
        `[journal] armed — head ${journal.head()}, epoch ${journal.epoch().slice(0, 8)}, ` +
          `walk-import every ${intervalMs < 60_000 ? `${Math.round(intervalMs / 1000)} s` : `${Math.round(intervalMs / 60_000)} min`}${target ? ' + R2 tail' : ' (no object storage — no tail)'}`
      );
      return { state: 'on', head: journal.head(), imported: first.appended };
    },
    /** Land the tail inside the debounce window. The SIGTERM path needs this. */
    async stopJournal() {
      if (walkImportTimer !== null) {
        clearInterval(walkImportTimer);
        walkImportTimer = null;
      }
      filesPoke.stop();
      documentsPoke.stop();
      ctlKeepalive.stop();
      cellChange.stop();
      await journalTail?.stop();
      journalTail = null;
    },
    /** The poke emitter — tests assert its coalescing; /health counts frames. */
    filesPoke,
    /** Accepted revisions (DDR-241): kernel, fence, routes. */
    accepted,
    acceptedReady,
    projectStore,
    assetPresence,
    /** Flush the pending commit and detach. The SIGTERM path depends on this. */
    async stopWorkspaceAgent() {
      if (!workspace) return;
      const agent = workspace;
      workspace = null;
      const outcome = await agent.stop();
      if (outcome?.ok) console.log(`[workspace] flushed ${outcome.sha.slice(0, 8)} on shutdown`);
      else if (outcome && !outcome.ok) {
        console.error(`[workspace] shutdown flush did NOT commit: ${outcome.reason}`);
      }
    },
    /**
     * The graceful-shutdown generation: every document the store still has
     * pending is written to `hub.db` first, then one last backup is taken.
     * Without it a cell that is stopped (platform migration, sleep after
     * inactivity) comes back from the previous generation and loses whatever
     * was written in between (F3 S17 on the cloud cell, 2026-09-24).
     */
    async finalBackup() {
      assetPresence.flush();
      try {
        server.hocuspocus?.flushPendingStores?.();
        const debouncer = server.hocuspocus?.debouncer;
        const end = Date.now() + 5000;
        while (
          debouncer &&
          Date.now() < end &&
          [...(server.hocuspocus?.documents?.keys?.() ?? [])].some((n) =>
            debouncer.isCurrentlyExecuting?.(`onStoreDocument-${n}`)
          )
        ) {
          await new Promise((r) => setTimeout(r, 50));
        }
        await docsTail.flush({ timeoutMs: 10_000 });
      } catch (err) {
        console.error(`[hub] document flush before the final backup failed: ${err.message}`);
      }
      const r = await stopBackups.final();
      if (r) console.log(`[hub] final backup ${r.prefix} on shutdown`);
      return r;
    },
    /** Stop the backup schedule + close the rate store. Tests call this; the
     *  process exiting does the same thing in production. */
    stopBackgroundWork() {
      stopBackups();
      mirror?.stop();
      rateStore.close();
      agentRoles?.close();
      agentRevocations?.close();
      writeProvenance?.close();
      audienceLookup?.close();
      if (walkImportTimer !== null) {
        clearInterval(walkImportTimer);
        walkImportTimer = null;
      }
    },
  };
}

// ----------------------------------------------------------------- /admin API

async function handleAdminApi(ctx) {
  const { request, response, dataDir, secret, peers, publicUrl, rateBuckets, rateLimit } = ctx;
  const kickLabel = ctx.kickLabel ?? ((label) => kickSessionsForLabel(peers, label));
  const { rateStore, clientIp } = ctx;
  const rateOpts = { store: rateStore, ip: clientIp?.(request) };
  const { activity, sqlitePath } = ctx;
  const env = ctx.env ?? process.env;
  /** The feed and the kept log (createHub's `note`); a bare ctx falls back to the feed alone. */
  const note = ctx.note ?? ((evt) => pushActivity(activity, evt));
  const url = new URL(request.url, 'http://x');
  const path = url.pathname.slice('/admin/api'.length); // '/status', '/tokens', …
  const method = request.method ?? 'GET';

  // /identity is unauthenticated — surfaces the hub's public URL + a stable
  // fingerprint so a claim-link victim can verify they're claiming the
  // expected hub (DDR-053 §7).
  if (method === 'GET' && path === '/identity') {
    respondAdminJson(response, 200, {
      publicUrl,
      version: HUB_VERSION,
      hostFingerprint: createHash('sha256').update(publicUrl).digest('hex').slice(0, 16),
    });
    return;
  }

  // /bootstrap is the only state-changing unauthenticated admin route — the
  // bootstrap key in the JSON body validates instead.
  if (method === 'POST' && path === '/bootstrap') {
    if (rateLimit && !checkRateLimit(rateBuckets, request, rateOpts)) {
      respondRateLimited(response);
      return;
    }
    return handleBootstrap({ request, response, dataDir });
  }

  // WHO IS ASKING (admin-people.mjs): the admin key, a signed-in admin
  // ACCOUNT (same-origin only), a signed-in member, or nobody.
  const actor = adminActorFor({
    request,
    dataDir,
    secret,
    publicUrl,
    env,
    sessionOf: (req) => browserSession(dataDir, secret, req),
  });

  // `/me` is what the page asks first: "who am I here". With NO credential it
  // answers `signedIn: false` (the hub's name is already on its landing page);
  // a presented-and-wrong credential gets the same 401 as everywhere else.
  // ON A CLOUD CELL NOTHING CHANGED: there is no session way in there, so an
  // unauthenticated `/me` is the 401 every unauthenticated admin route always
  // was — no new answer, no name.
  if (
    method === 'GET' &&
    path === '/me' &&
    (actor.kind !== 'none' || (!actor.credential && selfServicePeople(env)))
  ) {
    respondAdminJson(response, 200, describeMe(dataDir, actor, { env, peers }));
    return;
  }

  if (actor.kind === 'none') {
    // Consume budget on 401s — burst of wrong-auth → 429 (limits brute force).
    if (rateLimit && !checkRateLimit(rateBuckets, request, rateOpts)) {
      respondRateLimited(response);
      return;
    }
    respondAdminJson(response, actor.status, { error: actor.error });
    return;
  }
  // A signed-in MEMBER gets their own page (`/me`) and nothing of the admin's.
  if (actor.kind === 'member') {
    respondAdminJson(response, 403, { error: 'Only an admin can do this.', reason: 'not-admin' });
    return;
  }
  // A signed-in ADMIN ACCOUNT gets the day-to-day routes. The admin key, peer
  // tokens and connected sessions stay key-only.
  if (actor.kind === 'session' && !sessionAdminAllowed(method, path)) {
    respondAdminJson(response, 403, {
      error: 'This needs the admin key. Open Settings › Advanced and enter it.',
      reason: 'admin-key-required',
    });
    return;
  }

  // ---- everything below is the ADMIN KEY or a SIGNED-IN ADMIN ACCOUNT ----

  // "Back up now" — a person asks for one. Answered at once (a backup of a
  // large project takes minutes); how it ended is the Activity row and the
  // Overview line, like every other backup.
  if (method === 'POST' && path === '/backup/run') {
    try {
      await readJsonBody(request);
    } catch (err) {
      respondAdminJson(response, 400, { error: err.message });
      return;
    }
    if (!ctx.backupNow) {
      respondAdminJson(response, 409, { error: 'Backups are not set up on this team server.' });
      return;
    }
    const already = ctx.backupRunning?.() ?? false;
    ctx.audit?.({
      kind: 'backup',
      actor: actor.name,
      detail: already ? 'Asked for a backup — one was already running' : 'Asked for a backup now',
    });
    // Not awaited, and never an unhandled rejection: the schedule's own catch reports it.
    void Promise.resolve(ctx.backupNow()).catch(() => {});
    respondAdminJson(response, 202, { ok: true, started: !already, running: true });
    return;
  }
  // The backup line comes from the target's own listing (cached), not from memory since boot.
  if (path === '/overview' || path === '/status') await ctx.refreshBackupSummary?.();
  if (
    path === '/overview' ||
    path === '/people' ||
    path.startsWith('/people/') ||
    path === '/activity' ||
    path === '/activity.csv'
  ) {
    const repoDir = process.env.MAUDE_REPO_DIR || null;
    const handled = await handleTeamAdminRoutes({
      request,
      path,
      method,
      query: url.searchParams,
      dataDir,
      publicUrl,
      env,
      actor,
      peers,
      activity,
      kickLabel,
      audit: ctx.audit,
      readJsonBody,
      respondJson: (status, payload) => respondAdminJson(response, status, payload),
      respondCsv: (text, filename) =>
        respondAsset(response, text, 'text/csv; charset=utf-8', {
          hardenAdminOrigin: true,
          extraHeaders: { 'Content-Disposition': `attachment; filename="${filename}"` },
        }),
      version: releaseVersion(),
      changes: (await ctx.changesNow?.()) ?? null,
      durability: ctx.durability
        ? { ...ctx.durability, running: ctx.backupRunning?.() ?? false }
        : null,
      repoDir,
      gitLock: repoDir ? gitLockState(repoDir) : null,
      canvasCount: () =>
        listCanvases(sqlitePath, peers, { liveHasContent: ctx.liveHasContent }).length,
    });
    if (handled) return;
    respondAdminJson(response, 404, { error: 'not found' });
    return;
  }

  // Cloud Phase 2 — user administration. Reached only past the Bearer gate
  // above; there is deliberately no path from a user password to this surface.
  if (
    path === '/users' ||
    path.startsWith('/users/') ||
    path === '/invites' ||
    path.startsWith('/invites/') ||
    // OIDC linking (Track C) — the admin control-plane for the pending queue.
    // Without this the /oidc/* routes 404, linking is unreachable, every
    // OIDC user stays pending forever, countLinkedOidc stays 0, and strict can
    // never boot. The whole feature authenticates people it can never admit.
    path === '/oidc/pending' ||
    path === '/oidc/link' ||
    path === '/oidc/approve' ||
    path === '/oidc/unlink' ||
    path === '/oidc/pending/dismiss'
  ) {
    const handled = await handleUserAdminRoutes({
      request,
      response,
      path,
      method,
      dataDir,
      publicUrl,
      env,
      actor,
      respondJson: (status, payload) => respondAdminJson(response, status, payload),
      readJsonBody,
      kickLabel,
      // Who did it rides every event from here: the admin key, or the admin's address.
      pushActivity: (evt) => note({ actor: actor.name, ...evt }),
    });
    if (handled) return;
    respondAdminJson(response, 404, { error: 'not found' });
    return;
  }

  if (method === 'GET' && path === '/status') {
    respondAdminJson(response, 200, {
      ...buildStatusPayload({
        dataDir,
        secret,
        port: ctx.port,
        startedAt: ctx.startedAt,
        peersCount: peers.size,
        privileged: true,
        coordinator: ctx.accepted?.health?.({ privileged: true }) ?? null,
      }),
      // Phase 0 F5. The console's Overview reads this: an identity conflict
      // means backups are DISABLED for this hub, which is the one thing an
      // operator must not learn from a log six hours later.
      durability: ctx.durability ?? null,
    });
    return;
  }
  if (method === 'GET' && path === '/tokens') {
    respondAdminJson(response, 200, { tokens: listTokenLabels(dataDir) });
    return;
  }
  if (method === 'GET' && path === '/peers') {
    respondAdminJson(response, 200, {
      peers: Array.from(peers.values()).map((p) => ({
        socketId: p.socketId,
        documentName: p.documentName,
        user: p.user,
        scope: p.scope ?? null,
        connectedAt: p.connectedAt,
      })),
    });
    return;
  }
  // Kick a single live peer by socketId (per-connection disconnect). Distinct
  // from rotate (which kicks every session for a token label). DDR-053 §4.
  if (method === 'POST' && path === '/peers/kick') {
    try {
      const body = await readJsonBody(request);
      const socketId = String(body?.socketId ?? '');
      const peer = peers.get(socketId);
      if (!peer) {
        respondAdminJson(response, 404, { error: 'no such peer' });
        return;
      }
      try {
        peer.connection?.close?.();
      } catch {
        /* best-effort */
      }
      peers.delete(socketId);
      note({
        type: 'warn',
        kind: 'kick',
        actor: actor.name,
        user: peer.user,
        doc: `kicked from ${peer.documentName}`,
      });
      respondAdminJson(response, 200, { ok: true });
    } catch (err) {
      respondAdminJson(response, 400, { error: err.message });
    }
    return;
  }
  // Canvases browser — read the Hocuspocus SQLite `documents` table read-only.
  // `canvases` stays a flat list (unchanged wire shape for existing admin
  // clients); `groups` adds the DDR-192 §5 workspace/branch grouping. Legacy
  // flat slugs are not hidden — they collect in one `legacy: true` group, so a
  // hub mid-rollout shows both kinds at once instead of appearing to lose docs.
  if (method === 'GET' && path === '/canvases') {
    const canvases = listCanvases(sqlitePath, peers, { liveHasContent: ctx.liveHasContent });
    respondAdminJson(response, 200, { canvases, groups: groupCanvases(canvases) });
    return;
  }
  // Activity feed — newest-first slice of the in-memory ring buffer.
  if (method === 'GET' && path === '/activity') {
    respondAdminJson(response, 200, { activity: (activity ?? []).slice().reverse() });
    return;
  }
  // Settings — GET reads identity + persisted name/description; POST persists
  // the editable bits (name/description) atomically.
  if (method === 'GET' && path === '/settings') {
    const stored = readSettings(dataDir);
    const { tokens } = readTokens(dataDir);
    const oidc = oidcConfig(env);
    respondAdminJson(response, 200, {
      name: stored.name,
      description: stored.description,
      // Who may come in without an invitation, and what the choices mean here.
      whoCanJoin: stored.whoCanJoin,
      signIn: oidc.enabled
        ? { provider: oidc.label, domains: oidc.allowedDomains, passwords: oidc.mode !== 'strict' }
        : { provider: null, domains: [], passwords: true },
      publicUrl,
      transport: ctx.insecureHttp ? 'plaintext HTTP (dev)' : 'TLS upstream',
      dataDir,
      authMode: tokens.length > 0 ? 'tokens' : secret ? 'env-secret' : 'dev',
      // WHICH IDENTITY MODE THIS CELL IS ACTUALLY IN.
      //
      // `authMode` above describes the token STORE and says nothing about
      // whether local passwords are still a door. The 2026-07-30 validate
      // found every retirement gated on `strict` while the whole fleet ran
      // hybrid — the code was shipped, the behaviour was not, and there was
      // no way to see that from outside. A mode nobody is in is not shipped,
      // so the mode is now a fact you can read.
      identity: identityPosture(),
      version: HUB_VERSION,
    });
    return;
  }
  if (method === 'POST' && path === '/settings') {
    try {
      const body = await readJsonBody(request);
      // "Who can join" is a team server's rule about its OWN people. On a
      // cloud cell people come from the control plane, so it is not this hub's
      // to set — refused whole (nothing in the request is saved), never
      // silently dropped. Name and description are untouched by this.
      if (body?.whoCanJoin !== undefined && body.whoCanJoin !== null && !selfServicePeople(env)) {
        respondAdminJson(response, 409, {
          error:
            'This project takes its people from Maude Cloud. Who can join is set on the project’s People page there.',
        });
        return;
      }
      const before = readSettings(dataDir);
      const saved = writeSettings(dataDir, {
        name: body?.name,
        description: body?.description,
        whoCanJoin: body?.whoCanJoin,
      });
      const changed = [];
      if (saved.name !== before.name) changed.push(`name: ${saved.name}`);
      if (saved.description !== before.description) changed.push('description');
      if (saved.whoCanJoin !== before.whoCanJoin) {
        changed.push(`who can join: ${before.whoCanJoin} → ${saved.whoCanJoin}`);
      }
      if (changed.length) {
        ctx.audit?.({ kind: 'settings', actor: actor.name, detail: changed.join(' · ') });
      }
      respondAdminJson(response, 200, { ok: true, ...saved });
    } catch (err) {
      respondAdminJson(response, 400, { error: err.message });
    }
    return;
  }
  // Danger zone — rotate the admin secret (signs every device out). High blast
  // radius: the new value is NOT returned (operator re-claims via bootstrap /
  // HUB_SECRET). DDR-097.
  if (method === 'POST' && path === '/admin-secret/rotate') {
    try {
      // Body is unused, but route it through readJsonBody for the same
      // Content-Type + proto-pollution guard the other POST routes get
      // (defense-in-depth consistency — DDR-053 §5).
      await readJsonBody(request);
    } catch (err) {
      respondAdminJson(response, 400, { error: err.message });
      return;
    }
    rotateAdminSecret(dataDir);
    note({
      type: 'warn',
      kind: 'secret-rotate',
      actor: actor.name,
      user: 'admin',
      doc: 'admin key changed',
    });
    respondAdminJson(response, 200, { ok: true, reauth: true });
    return;
  }
  if (method === 'POST' && path === '/token') {
    try {
      const body = await readJsonBody(request);
      const label = String(body?.label ?? '').trim();
      assertValidLabel(label);
      // scope optional; default = label (DDR-053 §3). '*' = wildcard opt-in.
      const scope = body?.scope === undefined ? undefined : String(body.scope).trim();
      const record = addToken(dataDir, { label, scope });
      note({
        type: 'token',
        actor: actor.name,
        user: label,
        doc: `invite issued · scope ${record.scope ?? '*'}`,
      });
      respondAdminJson(response, 201, formatInviteResponse(record, publicUrl));
    } catch (err) {
      respondAdminJson(response, 400, { error: err.message });
    }
    return;
  }
  if (method === 'POST' && path === '/token/rotate') {
    try {
      const body = await readJsonBody(request);
      const label = String(body?.label ?? '').trim();
      assertValidLabel(label);
      const record = rotateToken(dataDir, label);
      // DDR-053 §4: kick existing WS sessions for the rotated label so dwell
      // time on a compromised token is bounded by rotate latency, not by the
      // attacker's choice to never disconnect.
      const disconnected = kickLabel(label);
      note({
        type: 'warn',
        kind: 'token-rotate',
        actor: actor.name,
        user: label,
        doc: `token rotated — ${disconnected} session${disconnected === 1 ? '' : 's'} kicked`,
      });
      respondAdminJson(response, 200, { ...formatInviteResponse(record, publicUrl), disconnected });
    } catch (err) {
      const status = err.message.startsWith('no token') ? 404 : 400;
      respondAdminJson(response, status, { error: err.message });
    }
    return;
  }
  if (method === 'POST' && path === '/token/delete') {
    try {
      const body = await readJsonBody(request);
      const label = String(body?.label ?? '').trim();
      assertValidLabel(label);
      removeToken(dataDir, label);
      // Kick live sessions that authenticated with the deleted token (DDR-053 §4).
      const disconnected = kickLabel(label);
      note({
        type: 'warn',
        kind: 'token-delete',
        actor: actor.name,
        user: label,
        doc: `token deleted — ${disconnected} session${disconnected === 1 ? '' : 's'} kicked`,
      });
      respondAdminJson(response, 200, { ok: true, disconnected });
    } catch (err) {
      const status = err.message.startsWith('no token') ? 404 : 400;
      respondAdminJson(response, status, { error: err.message });
    }
    return;
  }

  respondAdminJson(response, 404, { error: 'not found' });
}

async function handleBootstrap({ request, response, dataDir }) {
  try {
    const body = await readJsonBody(request);
    const key = String(body?.key ?? '').trim();
    if (!key) {
      respondAdminJson(response, 400, { error: 'key required' });
      return;
    }
    if (!verifyAndConsume(dataDir, key)) {
      respondAdminJson(response, 401, { error: 'invalid or expired bootstrap key' });
      return;
    }
    let adminSecret = readAdminSecret(dataDir);
    if (!adminSecret) {
      adminSecret = generateAdminSecret();
      writeAdminSecret(dataDir, adminSecret);
    }
    respondAdminJson(response, 200, { secret: adminSecret });
  } catch (err) {
    respondAdminJson(response, 400, { error: err.message });
  }
}

/** Escape HTML metacharacters for safe interpolation into server-rendered HTML. */
function escapeHtmlAttr(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );
}

/**
 * Minimal landing page served at `/`. Links the admin stylesheet + reuses its
 * classes (no inline styles — the CSP `style-src 'self'` drops those). The
 * sparkle uses presentation attributes (fill=), which the CSP allows.
 */
/**
 * Prettify a tenant slug for display: `brno-alligators` → `Brno Alligators`.
 * Only ever a FALLBACK — a real name always wins.
 */
/**
 * The cell's identity posture, as a fact rather than a claim.
 *
 * `mode`      off | hybrid | strict — what the door actually accepts.
 * `localDoor` whether a password on THIS cell can still sign somebody in.
 * `seeded`    whether an initial admin password was planted at provision.
 *
 * Read by a fleet sweep, so "is anybody actually in strict yet" stops being
 * a question you answer by reading deployment scripts.
 */
function identityPosture() {
  const raw = process.env.MAUDE_CLOUD_IDENTITY ?? '';
  const mode = raw === 'strict' ? 'strict' : raw === '1' ? 'hybrid' : 'off';
  return {
    mode,
    localDoor: mode !== 'strict',
    seeded: Boolean(process.env.MAUDE_ADMIN_EMAIL),
  };
}

function nameFromSlug(slug) {
  return String(slug)
    .split('-')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function renderLanding(
  settings,
  {
    dashboardUrl = process.env.HUB_DASHBOARD_URL,
    tenantId = process.env.MAUDE_TENANT_ID,
    projectName = process.env.MAUDE_PROJECT_NAME,
  } = {}
) {
  // Precedence, most-specific first. The bug this replaces was a defaulting
  // one, not a rendering one: the caller passed `readSettings().name`, which
  // ALREADY substitutes "Studio Hub" when no settings file exists — and a
  // truthy default meant the tenant could never win. A customer opening their
  // own project was greeted by a generic placeholder. `settings` now arrives
  // whole so this function, which is the one that knows about tenants, gets
  // to decide.
  const operatorNamed = settings?.name && settings.name !== DEFAULT_HUB_NAME ? settings.name : null;
  const display =
    operatorNamed ?? projectName ?? (tenantId ? nameFromSlug(tenantId) : null) ?? DEFAULT_HUB_NAME;
  const name = escapeHtmlAttr(display);
  // Two audiences, one page (Phase 23 B5). A PLATFORM cell speaks to the
  // customer: their project's name, the way back to their dashboard, and the
  // operator console demoted to a footnote — "self-hosted sync · Yjs +
  // Hocuspocus" is infrastructure vocabulary a paying customer was promised
  // never to see. A self-hosted hub (no dashboard URL) keeps the operator
  // landing unchanged.
  const isPlatform = Boolean(dashboardUrl && tenantId);
  const sub = isPlatform ? 'your Maude Cloud project' : 'self-hosted sync · Yjs + Hocuspocus';
  const cta = isPlatform
    ? `<a class="btn btn--primary btn--lg" href="${escapeHtmlAttr(dashboardUrl)}">Open your dashboard →</a>
    <p class="landing-footnote"><a class="landing-footnote-link" href="admin">operator console</a></p>`
    : `<a class="btn btn--primary btn--lg" href="admin">Open admin console →</a>`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${name}</title>
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAzMiAzMiI+PHBhdGggZD0iTTcgMEgyNUE3IDcgMCAwIDEgMzIgN1YzMkg3QTcgNyAwIDAgMSAwIDI1VjdBNyA3IDAgMCAxIDcgMFoiIGZpbGw9IiM2ZDVlZjUiLz48cGF0aCBkPSJNMTYgNWwyLjggOC4yTDI3IDE2bC04LjIgMi44TDE2IDI3bC0yLjgtOC4yTDUgMTZsOC4yLTIuOHoiIGZpbGw9IiNmZmYiLz48L3N2Zz4=">
  <link rel="stylesheet" href="admin/style.css">
</head>
<body>
<div class="maude landing dotted">
  <div class="landing-card">
    <span class="mark mark--lg" aria-hidden="true"><svg class="mark-ic" viewBox="0 0 32 32" fill="currentColor"><path d="M16 5l2.8 8.2L27 16l-8.2 2.8L16 27l-2.8-8.2L5 16l8.2-2.8z"/></svg></span>
    <h1>${name}</h1>
    <p class="landing-sub">${sub}</p>
    <p class="landing-status"><span class="presence-dot presence-dot--online" aria-hidden="true"></span> online</p>
    ${cta}
  </div>
</div>
</body>
</html>`;
}

function formatInviteResponse(record, publicUrl) {
  return {
    label: record.label,
    token: record.value,
    scope: record.scope ?? '*',
    createdAt: record.createdAt,
    command: `maude design link ${publicUrl} --token=${record.value}`,
  };
}

/**
 * What the workspace half of this hub actually did at boot.
 *
 * A CELL HAS NO CONSOLE. Its stdout goes nowhere an operator can reach —
 * `wrangler tail` shows the Worker's logs, not the container's — so during
 * Cloud Phase 15 the only way to answer "did the seed clone work?" was to
 * infer it from whether objects appeared in a bucket ten minutes later. That
 * is not a diagnosis, it is a guess.
 *
 * Deliberately FACTS, not internals: counts and states, no paths, no URLs, no
 * credentials. Safe on the unauthenticated /health, which is the whole point —
 * the moment you need it, authenticating is the thing that is broken.
 */
/** Past this, a lock is not an operation in flight — it is a corpse. */
export const STALE_GIT_LOCK_MS = 60_000;

/**
 * Is a git operation in flight, stuck, or absent — as a fact, not a guess.
 *
 * `mtime` rather than `ctime` because git touches the lock as it works, so a
 * long-but-live operation keeps looking live; and the age is reported next to
 * the verdict so a reader can disagree with the threshold.
 */
export function gitLockState(repoDir, { now = Date.now, stat = statSync } = {}) {
  try {
    const st = stat(join(repoDir, '.git', 'index.lock'));
    const ageMs = Math.max(0, Math.round(now() - st.mtimeMs));
    return { present: true, ageMs, stale: ageMs > STALE_GIT_LOCK_MS };
  } catch {
    return { present: false };
  }
}

/** The full value for a privileged caller; `pick(value)` for the public one. */
function publicOr(privileged, value, pick) {
  if (value == null) return value ?? null;
  return privileged ? value : pick(value);
}

function workspaceStatus({ privileged = false } = {}) {
  const repoDir = process.env.MAUDE_REPO_DIR;
  if (!repoDir) return null;
  const designRoot = join(repoDir, process.env.MAUDE_DESIGN_ROOT ?? '.design');
  const out = {
    checkout: existsSync(join(repoDir, '.git')) ? 'present' : 'absent',
    seedConfigured: Boolean(process.env.MAUDE_SEED_REPO),
    storageConfigured: Boolean(process.env.MAUDE_S3_BUCKET),
    // What each stage of the boot actually DID. `seedConfigured` says a seed
    // was asked for; `seed` says whether it happened, and why not when it did
    // not. Distinguishing those two is the whole point — a cell whose seed was
    // configured and silently skipped looks identical to one that worked.
    ...(bootReport.seed ? { seed: bootReport.seed } : {}),
    ...(bootReport.history ? { history: bootReport.history } : {}),
    ...(bootReport.assets ? { assets: bootReport.assets } : {}),
    // Present only when this boot actually had to refill the checkout from the
    // bucket — i.e. when the instance came up with assets missing. Absent is
    // the healthy steady state; a non-zero `restored` is the operator's signal
    // that the checkout is being lost across migrations and how badly.
    ...(bootReport.assetsRestored ? { assetsRestored: bootReport.assetsRestored } : {}),
    // D5 — A STUCK GIT LOCK IS INVISIBLE UNTIL THE HISTORY IS ALREADY GONE.
    // `index.lock` is how git says "an operation is in flight"; left behind by
    // a killed process it means every subsequent commit fails, so the cell
    // keeps serving, the customer keeps working, and nothing is being SAVED.
    // The tell is age: a lock a second old is a commit happening, a lock ten
    // minutes old is a commit that never will.
    //
    // Reported, and deliberately NOT part of `ok`. Failing health here would
    // take the cell out of rotation and make an unreachable project out of one
    // whose history is merely stuck — worse for the tenant on every axis. This
    // is for whoever is looking, and for the alert that should page rather than
    // reroute.
    gitLock: gitLockState(repoDir),
    // Cell materializer Phase 0 — ALWAYS present, not only on non-zero counts:
    // the 2026-10-01 restart loop was invisible until the disk was already
    // full. `disk` is read now (cached ≤ 2 s); `hydrate` is the boot restore's
    // progress (`running` → `done` | `budget` | `failed`), null on a hub with
    // no object storage. `degraded` appears once a disk error was survived.
    //
    // The public probe gets the STATE — `pressure` and the hydrate `state` are
    // what a monitor and the Task 6 watch need. Exact bytes and counts stay
    // behind the cell secret with `stats`: free space vs. floor, polled from
    // the internet, is a dial for how much more to push to shut the doors
    // (Phase 0 attacker review, finding 5).
    disk: publicOr(privileged, diskReportSync(designRoot), (d) => ({ pressure: d.pressure })),
    hydrate: publicOr(privileged, bootReport.hydrate, (h) => ({ state: h.state })),
    ...(bootReport.degraded ? { degraded: bootReport.degraded } : {}),
  };
  try {
    const walk = (dir, depth = 0) => {
      if (depth > 3) return 0;
      let n = 0;
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name.startsWith('_') || e.name === '.git') continue;
        if (e.isDirectory()) n += walk(join(dir, e.name), depth + 1);
        else if (e.name.endsWith('.tsx')) n += 1;
      }
      return n;
    };
    out.canvases = walk(designRoot);
  } catch {
    out.canvases = 0;
  }
  return out;
}

/** The token label the loopback pairing credential is stored under. */
export const LOOPBACK_SYNC_TOKEN_LABEL = 'cell-loopback-sync';

/**
 * Mint the credential the studio child uses to sync to THIS hub over loopback —
 * desktop ↔ cloud live pairing (variant C2).
 *
 * Returns null (pairing simply does not engage) unless `MAUDE_CELL_PAIRING` is
 * set. That is the pilot switch: it is a cell-config variable, so a fleet that
 * has not been rolled to pairing behaves exactly as it did before, and rolling
 * back is deleting a variable rather than shipping code.
 *
 * WHY A STORE TOKEN AND NOT `HUB_SECRET`. The child's environment is deliberately
 * minimal (see `childEnv`) precisely so that a process which handles tenant-shaped
 * requests does not hold the hub's admin bearer. `HUB_SECRET` unlocks `/internal/*`,
 * the admin API and every document; this unlocks documents only. Handing over the
 * admin secret to buy a Yjs connection would trade away the reason the minimal
 * environment exists.
 *
 * WHY SCOPE `*`. Document scopes bind a token to one project (DDR-053 §3), and a
 * cell hub holds exactly one tenant's project — the container boundary already
 * IS the scope. Narrowing further would mean guessing the wire namespace
 * (`ws/<workspace-id>/<branch>/…`, which depends on the tenant's own config and
 * their current branch) and silently failing to sync whenever the guess was
 * wrong, which is the failure this whole feature is fixing.
 *
 * Minted fresh on every boot: `addToken` is `INSERT OR REPLACE` by label, so the
 * previous value is invalidated rather than accumulated, and the raw value exists
 * only long enough to be handed to the child we are about to spawn.
 */
export function mintLoopbackSyncToken(dataDir, env = process.env) {
  if (!/^(1|true|on|yes)$/i.test(env.MAUDE_CELL_PAIRING ?? '')) return null;
  try {
    const record = addToken(dataDir, {
      label: LOOPBACK_SYNC_TOKEN_LABEL,
      scope: '*',
      // A MEMBER, not the unroled machine token that reads as admin: the child
      // edits documents and proposes, it never switches the save mode or
      // deletes as the owner (security review A8 — pairing is on by default
      // for self-host now).
      role: 'member',
      // No `owner`. An owner address is what `afterStoreDocument` attributes a
      // commit to, and inventing one here would sign the tenant's git history
      // with a machine identity dressed up as a person.
    });
    console.log('[hub] live pairing ON — minted the studio child a loopback sync credential.');
    return record.value;
  } catch (err) {
    // A cell that cannot mint still serves; it just does not pair. Failing the
    // boot over a collaboration feature would trade a degraded cell for a dead one.
    console.error(`[hub] could not mint the loopback sync token — pairing off: ${err.message}`);
    return null;
  }
}

/**
 * Does this caller hold the cell's own secret?
 *
 * Constant-time, and false whenever no secret is configured — a self-hosted
 * hub with no HUB_SECRET must not accidentally treat every caller as the
 * control plane. The same value `cell-ops.mjs` presents OUTBOUND to
 * `/internal/*`, used inbound here.
 */
function presentsCellSecret(request, secret) {
  if (!secret) return false;
  const offered = String(request?.headers?.authorization ?? '')
    .replace(/^Bearer\s+/i, '')
    .trim();
  if (offered.length === 0 || offered.length !== secret.length) return false;
  try {
    return timingSafeEqual(Buffer.from(offered), Buffer.from(secret));
  } catch {
    return false;
  }
}

function buildStatusPayload({
  dataDir,
  secret,
  port,
  startedAt,
  peersCount,
  exposeDataDir = true,
  studio = null,
  stats = null,
  render = null,
  capabilities = null,
  coordinator = null,
  formatVersion,
  privileged = false,
}) {
  const { tokens } = readTokens(dataDir);
  const workspace = workspaceStatus({ privileged });
  // Cloud Phase 27 A1/D5 — A CONTAINER THAT ANSWERS 200 WHILE HALF-DEAD IS
  // WORSE THAN ONE THAT IS DOWN. The hub process being fine says nothing about
  // the studio the customer actually opens, so `ok` is the AND of both. The
  // router then stops sending here, which is the entire point of a health probe
  // and exactly what the last outage's monitor failed to do.
  const studioStatus = studio ? studio.status() : null;
  // D5 — DEEP, CONTENT-ADDRESSED HEALTH. "Something answered 200" is what the
  // last outage's monitor checked, and the rollback that followed went to a tag
  // whose contents CI had overwritten. So health names the BYTES: is the client
  // this cell would serve the client this image was built with.
  const identity = studioStatus ? identityForHealth(studioIdentityPaths()) : null;
  // A project in accepted revisions whose coordinator cannot reach its store
  // cannot save anything, however well the renderer is doing.
  const coordinatorOk = !coordinator || coordinator.mode !== 'transactions' || coordinator.ready;
  return {
    ok: (studioStatus ? studioStatus.ok && identity?.ok !== false : true) && coordinatorOk,
    version: HUB_VERSION,
    // WHICH RELEASE THIS IMAGE IS, beside the hash that says which BYTES it is.
    // They are not redundant — see the header of bundle-identity.mjs. The hash
    // catches "same tag, different bytes"; only the version catches "the layer
    // underneath was built from the previous release", which is how a cell
    // image tagged v0.57.0 shipped a v0.56.0 hub with every workflow green.
    //
    // Read from the studio manifest the client is served from, falling back to
    // the hub's own — one release line, two layers, and a disagreement between
    // them is itself the signal.
    releaseVersion: releaseVersion(),
    uptimeMs: Date.now() - startedAt,
    port,
    // `dataDir` is a server filesystem path — only included for authenticated
    // callers (/admin/api/status). The unauthenticated /health omits it.
    ...(exposeDataDir ? { dataDir } : {}),
    tokenCount: tokens.length,
    authMode: tokens.length > 0 ? 'tokens' : secret ? 'env-secret' : 'dev',
    identity: identityPosture(),
    // What protocol features this hub HAS. Omitted (not empty-arrayed) when the
    // caller did not compute it, so "this hub predates capabilities" stays
    // distinguishable from "this hub has none" — the same
    // omitted-when-unknown rule the stats block follows.
    ...(capabilities ? { capabilities } : {}),
    // V2-1.12 §5.5 — a protocol marker like `capabilities` (null = unread).
    ...(formatVersion !== undefined ? { formatVersion } : {}),
    ...(coordinator ? { coordinator } : {}),
    peersCount: peersCount ?? 0,
    // OMITTED when unknown, never zeroed. A cell on an older image, or one
    // whose studio is not up, must stay distinguishable from a project with no
    // canvases in it — the operator board renders `—` for the first and `0`
    // for the second (Cloud Phase 26).
    ...(stats || render ? { stats: { ...(stats ?? {}), ...(render ? { render } : {}) } } : {}),
    ...(workspace ? { workspace } : {}),
    ...(studioStatus
      ? {
          studio: {
            ok: studioStatus.ok,
            state: studioStatus.state,
            port: studioStatus.port,
            restarts: studioStatus.restarts,
            // The exit code is what an operator reads first, and omitting it
            // turns "why did it die" into a log hunt.
            lastExit: studioStatus.lastExit,
          },
          ...(identity ? { client: identity } : {}),
        }
      : {}),
  };
}

/**
 * Where the client artifacts and the image's record of them live.
 *
 * `MAUDE_STUDIO_SRC` is what the image sets when it stages the studio;
 * `MAUDE_IMAGE_MANIFEST_DIR` is where it wrote the seal. Both default to
 * layouts a dev checkout has, so this is inspectable locally.
 */
/**
 * The release line this image was cut from.
 *
 * `/health` is DELIBERATELY UNAUTHENTICATED — it is what an operator reads when
 * auth is the thing that is broken. A release version is not a secret (the git
 * tag is public, the npm package is public), so it belongs here. Nothing else
 * was added while in there.
 */
function releaseVersion() {
  return readStudioReleaseVersion(studioIdentityPaths().studioRoot) ?? HUB_VERSION;
}

function studioIdentityPaths(env = process.env) {
  const studioRoot = env.MAUDE_STUDIO_SRC ?? resolve(process.cwd(), '..', 'studio');
  return { studioRoot, manifestDir: env.MAUDE_IMAGE_MANIFEST_DIR ?? '/app' };
}

// --------------------------------------------------------- the browser session

/**
 * Who is asking, and what they may do — Cloud Phase 27 A3.
 *
 * The session is a COOKIE over the same peer token the desktop holds as a
 * bearer: one token store, one expiry, one read-only capability, because a
 * second session type would be a second place for the role model to drift.
 *
 * The ROLE is derived here and travels with every proxied request. That is the
 * change Phase 27 makes: the studio's own gate reads a per-PROCESS file, which
 * is one role per hub URL — correct for a desktop with one user, wrong for one
 * cell serving an owner and a viewer at the same time.
 *
 * Returns `null` for anything it cannot positively verify. Every branch here
 * fails closed on purpose (A4): the local gate this replaces returns `false`
 * (i.e. writable) from its own `catch`, which is correct for a local tool and is
 * the whole ballgame on the internet.
 *
 * Exported for its test (`test/access-browser-lane.test.mjs`); the hub calls it per request.
 */
export function browserSession(dataDir, secret, request) {
  const cookieToken = cookieValue(request, BROWSER_SESSION_COOKIE);
  if (!cookieToken) return null;
  let match;
  try {
    match = verifyToken(dataDir, cookieToken, secret);
  } catch {
    return null;
  }
  if (!match?.owner) return null;
  // TWO ROLE VOCABULARIES MEET HERE, AND THEY ARE NOT THE SAME ONE.
  //
  // A token can carry an ACCOUNT role (`admin`) while this function must
  // produce a PROJECT role (`owner` / `member` / `viewer`, the role matrix's).
  // The translation happens at the DOOR (`browser-auth.mjs`), which is the only
  // place that knows which vocabulary it was handed; what is stored on the
  // token is therefore already a project role, and anything else is not one.
  //
  // A SESSION WITHOUT A STORED ROLE IS STALE, NOT A GUESS TO BE MADE.
  //
  // The role column shipped after these cookies did, so an older session has
  // only the one-bit `read_only` projection — and if that bit was computed by
  // the buggy translation it says `viewer` for a project's owner, permanently:
  // the capability was frozen at mint, the cookie lives 12 hours, `/data` is a
  // volume that survives every deploy, and the studio offers no way out. That
  // is exactly what happened, and re-deriving `member` from `read_only = 0`
  // would ALSO have been a guess — a quieter one, in the escalating direction.
  //
  // So an unrecognised role on a browser session is treated as no session at
  // all. The person is sent back through the door they came in by and gets a
  // correctly-minted one. Refusing costs a sign-in; guessing costs either the
  // owner's own project or somebody else's write access.
  const role = ROLES.includes(match.role) ? match.role : null;
  // S3.7b — a CANVAS-ONLY cookie (no project role, a stored claim with canvas
  // grants: V2-1.7 §5.3, minted by the S9.2 door) is a canvas-scoped session,
  // not a stale one. It carries its claim and the fail-closed read-only
  // projection; every project-scope door still refuses it (the S9.3 gate and
  // the `canvasDoor` rows decide; the studio proxy forwards it with its claim
  // and the studio's per-request reader decides — S3.7c). A role-null cookie
  // WITHOUT such a claim is still no session at all.
  if (!role) return canvasOnlyBrowserSession(match);
  return {
    email: match.owner,
    role,
    // S9.12b (U6) — the token this cookie is, so its kick closes the sockets it opened.
    label: match.label ?? null,
    // S9.3 — the stored access claim travels with the session (the proxy's `x-maude-access`),
    // so Can view reaches the studio as Can view; a v1 session gets its role's legacy claim.
    access: match.access ?? legacyClaim(role),
    readOnly: isReadOnlyRole(role),
    sessionKey: sessionKeyFor(process.env.MAUDE_TENANT_ID ?? 'local', match.owner, (input) =>
      createHash('sha256').update(input).digest('hex')
    ),
  };
}

/** S3.7b — a role-null cookie as a canvas-scoped session, or null (see `browserSession`). */
function canvasOnlyBrowserSession(match) {
  const claim = match.access;
  if (!claim || claim.role !== null || !Array.isArray(claim.grants) || claim.grants.length === 0) {
    return null;
  }
  if (!resolveAccess(claim).canvasOnly) return null;
  return {
    email: match.owner,
    role: null,
    label: match.label ?? null,
    access: claim,
    readOnly: true,
    canvasOnly: true,
    sessionKey: sessionKeyFor(process.env.MAUDE_TENANT_ID ?? 'local', match.owner, (input) =>
      createHash('sha256').update(input).digest('hex')
    ),
  };
}

/**
 * The studio's SEGREGATED canvas listener, which binds an OS-assigned port and
 * publishes it in `_server.json`. Read per call rather than cached: the child
 * restarts, and a cached port after a restart is a proxy pointing at nothing.
 */
function canvasUpstreamStatus(studio) {
  const status = studio?.status();
  if (!status?.ok) return { ok: false, port: null };
  const designRoot = designRootFor();
  if (!designRoot) return { ok: false, port: null };
  try {
    const info = JSON.parse(readFileSync(join(designRoot, '_server.json'), 'utf8'));
    return info?.canvasPort ? { ok: true, port: info.canvasPort } : { ok: false, port: null };
  } catch {
    return { ok: false, port: null };
  }
}

// ------------------------------------------------------------ session kicker

/**
 * Force-close every connection whose context.user.name matches `label`.
 * Returns the count of closed sessions.
 */
function kickSessionsForLabel(peers, label) {
  let count = 0;
  for (const [socketId, peer] of peers.entries()) {
    if (peer.user !== label) continue;
    try {
      peer.connection?.close?.();
    } catch {
      /* best-effort */
    }
    peers.delete(socketId);
    count++;
  }
  return count;
}

// --------------------------------------------------------- activity feed

/**
 * Append an event to the bounded ring buffer (DDR-097). Fields are run through
 * the log sanitizer + clamped so a hostile documentName / label can't inflate
 * the buffer or smuggle control chars into the console feed. NEVER pass a token
 * VALUE here — only labels / doc names / human-readable summaries.
 */
function pushActivity(activity, { type, user, doc }) {
  if (!Array.isArray(activity)) return;
  activity.push({
    type: String(type),
    user: sanitizeForLog(user).slice(0, 120),
    doc: sanitizeForLog(doc).slice(0, 200),
    at: Date.now(),
  });
  while (activity.length > ACTIVITY_CAP) activity.shift();
}

// --------------------------------------------------------- canvases browser

const sqliteRequire = createRequire(import.meta.url);
/** Lazily resolve better-sqlite3 (a runtime-external native binding). */
let BetterSqlite3 = null;
function loadSqlite() {
  if (BetterSqlite3 === null) {
    try {
      BetterSqlite3 = sqliteRequire('better-sqlite3');
    } catch {
      BetterSqlite3 = false;
    }
  }
  return BetterSqlite3 || null;
}

/** Build the peer-count-per-document map from the live peers Map. */
function peerCountsByDoc(peers) {
  const counts = new Map();
  for (const p of peers.values()) {
    counts.set(p.documentName, (counts.get(p.documentName) ?? 0) + 1);
  }
  return counts;
}

function docsFromPeers(peerCounts, liveHasContent) {
  return Array.from(peerCounts.entries())
    .filter(([name]) => liveHasContent(name))
    .map(([name, count]) => ({ name, bytes: 0, peers: count }));
}

/**
 * F2 (wave B) — does a live Hocuspocus document hold any content?
 *
 * The peer-derived half of the listing ("a live-but-unsaved canvas") used to
 * advertise every document a peer had OPEN. A read-only session that makes a
 * canvas locally opens a name the hub never stored; Hocuspocus drops its
 * SyncStep2/Update, so the document stays empty — but the listing named it,
 * every writable peer pulled it (the cell's own studio first) and stamped
 * `syncMeta.path` from where it would land on ITS disk, and the hub stored
 * that: a stub nobody wrote, then advertised to every desktop (1.9.1 pulls
 * every listed name as a canvas). Content is the only proof a WRITER put the
 * document there, whatever the door decided — read-only, paused, accepted
 * mode, a format fence or a refused handshake all leave it empty.
 *
 * `store.clients` is Yjs's struct store: empty until some update integrated,
 * and never empty again (a deletion keeps its items) — so a writer's canvas
 * that is not stored yet stays listed.
 */
export function liveDocHasContent(doc) {
  return !!doc && doc.store?.clients?.size > 0;
}

/**
 * Read the Hocuspocus SQLite `documents` table READ-ONLY and join the live peer
 * count per document. The extension schema is:
 *   CREATE TABLE "documents" ("name" varchar, "data" blob, UNIQUE(name))
 * There are NO timestamp columns — size is `length(data)`; activity is the
 * joined live peer count (DDR-097). Defensive: never mutates, never 500s — a
 * missing table (no syncs yet) / lock / schema drift falls back to the
 * peer-derived view.
 */
function listCanvases(sqlitePath, peers, { liveHasContent = () => false } = {}) {
  const peerCounts = peerCountsByDoc(peers);
  if (!sqlitePath || !existsSync(sqlitePath)) return docsFromPeers(peerCounts, liveHasContent);
  const Database = loadSqlite();
  if (!Database) return docsFromPeers(peerCounts, liveHasContent);

  let db;
  try {
    db = new Database(sqlitePath, { readonly: true, fileMustExist: true });
    const rows = db.prepare('SELECT name, length(data) AS bytes FROM "documents"').all();
    // Union persisted docs (with size) with currently-active peer docs that
    // may not be persisted yet (size 0 until the extension stores them). This
    // keeps a live-but-unsaved canvas visible. Keyed by name; sorted by name.
    const byName = new Map();
    for (const r of rows) {
      const name = String(r.name);
      // Enforce the documentName charset at the READ boundary too — onAuthenticate
      // gates live WS auth, but rows could predate that guard (upgrade) or arrive
      // via another write path. Don't surface a name that isn't regex-clean into
      // the admin DOM (defense-in-depth alongside client escaping).
      if (!DOCUMENT_NAME_REGEX.test(name)) continue;
      byName.set(name, {
        name,
        bytes: typeof r.bytes === 'number' ? r.bytes : 0,
        peers: peerCounts.get(name) ?? 0,
      });
    }
    // F2 — only a live document a writer put content into (`liveDocHasContent`).
    for (const [name, count] of peerCounts) {
      if (!byName.has(name) && liveHasContent(name))
        byName.set(name, { name, bytes: 0, peers: count });
    }
    return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return docsFromPeers(peerCounts, liveHasContent);
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

/**
 * Delete one document: tombstone it, drop the live copy, drop the persisted row.
 *
 * ORDER IS LOAD-BEARING. The tombstone is written FIRST, because it is the only
 * step that survives a crash halfway through. A hub that recorded the tombstone
 * and then died leaves a row in `documents` that peers already know to ignore
 * and re-delete; a hub that dropped the row first and then died has forgotten
 * the deletion entirely, and the next peer to connect uploads the canvas again
 * from its own disk. One of those converges and one resurrects.
 *
 * CLOSE THE LIVE DOCUMENT BEFORE DELETING THE ROW. A connected peer holds the
 * canvas in memory, and the Hocuspocus store hook writes it back on the next
 * update or on unload — so deleting the row underneath a live document just
 * re-creates it moments later. `closeConnections` drops the peers and
 * `unloadDocument` releases the in-memory copy; both are best-effort, since a
 * document nobody has open is the normal case and must not error.
 *
 * Every step is independently guarded: this route's promise to the caller is
 * "the tombstone is recorded", which is what actually stops the resurrection.
 * A locked SQLite file costs a stale row, not a failed delete.
 */
function deleteDocument({ name, server, sqlitePath, dataDir, docsTail = null }) {
  try {
    recordTombstone(dataDir, name);
  } catch {
    /* a store we cannot write is reported by the absent tombstone, not a 500 */
  }
  // …and a wake after a hard kill must not bring it back (docs-tail.mjs).
  docsTail?.remove(name);
  try {
    server?.closeConnections?.(name);
  } catch {
    /* nobody connected */
  }
  try {
    server?.unloadDocument?.(server?.documents?.get?.(name));
  } catch {
    /* not loaded */
  }
  deleteDocumentRow(sqlitePath, name);
}

/**
 * Remove one row from the Hocuspocus `documents` table.
 *
 * The read path (`listCanvases`) opens this file read-only and documents the
 * schema; this is the one place that writes to it. Defensive in the same shape:
 * a missing file / absent native binding / lock never throws, because the
 * tombstone is what the caller was promised.
 */
function deleteDocumentRow(sqlitePath, name) {
  if (!sqlitePath || !existsSync(sqlitePath)) return;
  const Database = loadSqlite();
  if (!Database) return;
  let db;
  try {
    db = new Database(sqlitePath, { fileMustExist: true });
    db.prepare('DELETE FROM "documents" WHERE name = ?').run(name);
  } catch {
    /* stale row is recoverable; a thrown delete is not */
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

// ----------------------------------------------------------- rate limiter

/**
 * Per-IP token bucket. Returns true when the request is within budget.
 * Per DDR-053 §6 — in-memory only (single-process hub), 5 req / 60s.
 *
 * X-Forwarded-For intentionally not trusted in v1.1 — operators behind a
 * proper reverse proxy get accurate buckets in Task 6 when trustProxy lands.
 */
function checkRateLimit(
  buckets,
  request,
  { store = null, ip: resolvedIp, keyspace = 'http' } = {}
) {
  const ip = resolvedIp ?? request.socket?.remoteAddress ?? '0.0.0.0';
  // When a persistent store is wired, it IS the limiter — the in-memory bucket
  // below stays only as the fallback path (and for the pure-unit tests that
  // call this without a store).
  if (store) return store.check(`${keyspace}:${ip}`, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS);
  const now = Date.now();
  // Opportunistic eviction (~1% of calls) so a long-running hub doesn't
  // accumulate entries for one-shot IPs (botnet / IPv6 rotation). Cheap.
  if (Math.random() < 0.01) {
    for (const [key, b] of buckets) {
      if (now - b.windowStart >= RATE_LIMIT_WINDOW_MS) buckets.delete(key);
    }
  }
  const bucket = buckets.get(ip);
  if (!bucket || now - bucket.windowStart >= RATE_LIMIT_WINDOW_MS) {
    buckets.set(ip, { count: 1, windowStart: now });
    return true;
  }
  bucket.count += 1;
  return bucket.count <= RATE_LIMIT_MAX;
}

/**
 * Connection-auth rate limit (Task 6, redesigned in DDR-102). Returns true
 * when the key is within budget (`max` auths per 60s window). Keyed by token
 * LABEL for valid auths (default ceiling CONN_RATE_LIMIT_MAX, generous) and
 * by IP for invalid attempts (INVALID_CONN_RATE_LIMIT_MAX, tight).
 * Exported for unit testing — the production caller is onAuthenticate.
 */
export function checkConnRateLimit(buckets, key, max = CONN_RATE_LIMIT_MAX) {
  const now = Date.now();
  const bucket = buckets.get(key);
  if (!bucket || now - bucket.windowStart >= RATE_LIMIT_WINDOW_MS) {
    buckets.set(key, { count: 1, windowStart: now });
    return true;
  }
  bucket.count += 1;
  return bucket.count <= max;
}

function respondRateLimited(response) {
  const body = JSON.stringify({ error: 'rate limit exceeded' });
  response.writeHead(429, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Retry-After': '60',
    'Content-Length': Buffer.byteLength(body),
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  response.end(body);
}

/** Sugar — admin-API JSON responses always opt into the hardened header set. */
function respondAdminJson(response, status, payload) {
  return respondJson(response, status, payload, { hardenAdminOrigin: true });
}

// ------------------------------------------------------------- HTTP helpers

const ADMIN_HARDENED_HEADERS = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

function respondJson(response, status, payload, { hardenAdminOrigin = false } = {}) {
  const body = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  };
  if (hardenAdminOrigin) {
    for (const [k, v] of Object.entries(ADMIN_HARDENED_HEADERS)) {
      // Don't let the bundle clobber Content-Type / Cache-Control on a JSON
      // response (it currently shares Cache-Control with us — both 'no-store').
      if (k !== 'Content-Type' && k !== 'Cache-Control') headers[k] = v;
    }
  }
  response.writeHead(status, headers);
  response.end(body);
}

function respondAsset(
  response,
  body,
  contentType,
  { hardenAdminOrigin = false, extraHeaders = null } = {}
) {
  const headers = {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...(hardenAdminOrigin ? ADMIN_HARDENED_HEADERS : {}),
    ...(extraHeaders ?? {}),
  };
  // Avoid duplicate Content-Type from spread above
  headers['Content-Type'] = contentType;
  response.writeHead(200, headers);
  response.end(body);
}

/**
 * Read + parse a JSON body. Per DDR-053 §5:
 *   - Enforces Content-Type: application/json (rejects text/plain etc.).
 *   - 64 KB max payload.
 *   - 15 s request timeout (defeats slow-POST DoS).
 *   - Rejects bodies containing __proto__ / constructor / prototype keys
 *     (proto-pollution defense-in-depth).
 */
async function readJsonBody(request, { maxBytes = 64 * 1024, timeoutMs = 15_000 } = {}) {
  const contentType = (request.headers?.['content-type'] ?? '').toString().toLowerCase();
  if (!contentType.startsWith('application/json')) {
    throw new Error('Content-Type must be application/json');
  }
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let total = 0;
    const onTimeout = () => {
      try {
        request.destroy();
      } catch {
        /* ignore */
      }
      reject(new Error('request body timeout'));
    };
    try {
      request.setTimeout?.(timeoutMs, onTimeout);
    } catch {
      /* best-effort */
    }
    request.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        request.destroy();
        reject(new Error('body too large'));
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (total === 0) return resolveBody({});
      const raw = Buffer.concat(chunks).toString('utf8');
      if (/"\s*(?:__proto__|constructor|prototype)\s*"\s*:/.test(raw)) {
        reject(new Error('reserved property name in body'));
        return;
      }
      try {
        resolveBody(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`invalid JSON body: ${err.message}`));
      }
    });
    request.on('error', reject);
  });
}

/** Strip CR/LF/control chars and clamp length. Use for any user-controlled
 * value that lands in console.log lines (defends against log forging). */
/**
 * Short-circuit Hocuspocus' default `200 Welcome to Hocuspocus!` writer.
 * Its requestHandler swallows falsy throws (`if (error) throw error;`) — this
 * is the framework's documented bail-from-onRequest contract.
 */
/** G-D3 SF5 — the worker every worker-script fetch gets here: it takes over, then removes itself. */
const SERVICE_WORKER_KILL_SWITCH =
  '// Maude: this origin keeps no service workers. This one removes itself.\n' +
  "self.addEventListener('install', () => self.skipWaiting());\n" +
  "self.addEventListener('activate', (event) => event.waitUntil(self.registration.unregister()));\n";

function bailFromOnRequest() {
  // eslint-disable-next-line no-throw-literal
  throw null;
}

// ------------------------------------------------------------------- main

/**
 * Run the hub as a CLI process.
 *
 * Exported for ONE caller besides the entry point: the local smoke fixture
 * (`test/fixtures/serve-team-server.mjs`), which needs the real boot sequence
 * — the seeded first user, the workspace agent, backups — with an in-memory
 * identity provider. `oidcFetch` is the only thing it can hand over, and it is
 * not readable from env: the provider transport refuses loopback and plain
 * http by design (oidc-egress.mjs), and no variable switches that off.
 */
export async function runAsMain({ oidcFetch } = {}) {
  // Before anything can reject: a disk error escaping a fire-and-forget promise
  // used to exit the process, which on a cell is a cold start into the same
  // full disk (the 2026-10-01 Alligators restart loop). See disk.mjs.
  installCrashHandlers({
    onDiskError: (err) => {
      bootReport.degraded = { disk: { code: err.code, at: new Date().toISOString() } };
    },
  });
  const port = Number.parseInt(process.env.PORT ?? '1234', 10);
  const dataDir = process.env.DATA_DIR ?? resolve(process.cwd(), 'data');
  const secret = process.env.HUB_SECRET ?? '';
  const insecureHttp = process.env.HUB_INSECURE_HTTP === '1';
  const publicUrl =
    process.env.HUB_PUBLIC_URL ?? `http${insecureHttp ? '' : 's'}://localhost:${port}`;
  const rateLimit = process.env.HUB_ADMIN_RATE_LIMIT !== 'off';
  // DDR-102 — valid-token auth ceiling override (per label per minute).
  const connRateLimitEnv = Number.parseInt(process.env.HUB_CONN_RATE_LIMIT ?? '', 10);
  const connRateLimit = Number.isFinite(connRateLimitEnv) ? connRateLimitEnv : undefined;
  // RCA 2026-08-11 — authenticated asset-write ceiling override (per label).
  const assetWriteRateLimitEnv = Number.parseInt(process.env.HUB_ASSET_WRITE_RATE_LIMIT ?? '', 10);
  const assetWriteRateLimit = Number.isFinite(assetWriteRateLimitEnv)
    ? assetWriteRateLimitEnv
    : undefined;
  // Issue #204 — authenticated file-plane read ceiling override (per label).
  const fileReadRateLimitEnv = Number.parseInt(process.env.HUB_FILE_READ_RATE_LIMIT ?? '', 10);
  const fileReadRateLimit = Number.isFinite(fileReadRateLimitEnv)
    ? fileReadRateLimitEnv
    : undefined;

  let built;
  try {
    built = createHub({
      port,
      dataDir,
      secret,
      publicUrl,
      rateLimit,
      insecureHttp,
      connRateLimit,
      assetWriteRateLimit,
      ...(fileReadRateLimit !== undefined ? { fileReadRateLimit } : {}),
      ...(oidcFetch ? { oidcFetch } : {}),
    });
  } catch (err) {
    console.error('[hub] config error:', err.message);
    process.exit(1);
  }
  const { server, sqlitePath, workspaceMode, repoDir, s3Source, studio } = built;

  try {
    await server.listen();
  } catch (err) {
    console.error('[hub] failed to listen:', err);
    process.exit(1);
  }

  const scheme = insecureHttp ? 'http' : 'ws';
  console.log(`[hub] Maude Hub v${HUB_VERSION} listening on ${scheme}://0.0.0.0:${port}`);
  console.log(`[hub] data dir: ${dataDir}`);
  console.log(`[hub] SQLite at ${sqlitePath}`);
  console.log(`[hub] admin UI: ${publicUrl}/admin`);
  if (!adminAssetsLoaded()) {
    console.warn(
      '[hub] admin assets missing — /admin will serve empty page. Run `bun run build` in apps/hub.'
    );
  }

  // Cloud Phase 27 A1 — the studio child, and the upgrade splice that makes its
  // live panels work. Started BEFORE the workspace agent so the two are racing
  // for the same working tree for as short a time as possible (D2's residue —
  // see the plan's preserved dissent).
  if (studio) {
    // E1 — THE BYTE-IDENTITY GATE, before anything is served.
    //
    // Sealed only when the image says it sealed something; a dev checkout has no
    // manifest and is deliberately allowed through, because a guard that makes
    // the cloud path untestable locally is a guard that gets disabled.
    const identity = checkBundleIdentity({
      ...studioIdentityPaths(),
      required: process.env.MAUDE_IMAGE_SEALED === '1',
    });
    if (!identity.ok) {
      console.error(`\n${formatIdentityFailure(identity)}\n`);
      process.exit(1);
    }
    built.attachStudioUpgrades();
    studio.start();
    console.log(`[hub] studio child supervised on 127.0.0.1:${studio.port}`);
  }

  seedFirstUserOnBoot(dataDir);

  // Sync v2 Increment 1 — the journal's durability and its reconciler, armed
  // once the port is bound (see startJournalReconciler for why the order is
  // load-bearing). Fire-and-forget: a hub whose journal cannot arm still
  // serves, and says so.
  built
    .startJournalReconciler({
      // A resolver, not a boot snapshot: a cell's credentials are temporary
      // (s3-creds.mjs), same as the docs tail and the backup schedule.
      target: targetFromEnv()
        ? async () => targetFromConfig(process.env, await s3Source.config())
        : null,
    })
    .catch((err) => console.error(`[journal] could not arm: ${err.message}`));

  // Cloud Phase 16 — server-owned history + the server-side asset lane.
  // Both are workspace-mode-only and both report rather than throw.
  if (workspaceMode) {
    const started = await built.startWorkspaceAgent();
    if (started.state === 'failed') {
      console.warn(
        `[hub] server-side history is OFF (${started.reason}). Edits will sync and persist, ` +
          'but this workspace will keep no git history and cannot mirror to GitHub.'
      );
    }
    if (s3Source.configured && repoDir) {
      // Flush at boot: the journal's unstamped `mirrored_at_ms` rows are the
      // write-behind's whole work queue, so a crash or teardown between an
      // append and its mirror costs nothing — this pass settles the backlog.
      const designRoot = join(repoDir, process.env.MAUDE_DESIGN_ROOT ?? '.design');
      s3Source
        .config()
        .then(async (s3) => {
          // HYDRATE FIRST, THEN MIRROR — the order is the whole point.
          //
          // A cell's checkout is ephemeral and `rehydrate.mjs` restores it from
          // the newest BACKUP GENERATION, so every asset that reached the bucket
          // after that generation is simply gone from disk on the next wake. The
          // sweep below only ever went checkout → bucket, so it had nothing to
          // say about that: it would find the file absent, upload nothing, and
          // report success while the studio served 404s for it. Measured at
          // 53–58 of ~95 assets missing immediately after a rollout, three times
          // in one afternoon, with a ~388 MB re-upload from a laptop as the only
          // repair anyone had.
          //
          // Hydrating first also makes the sweep that follows cheap and correct:
          // the gaps are filled, so it HEADs them, finds them present, and skips
          // — instead of racing a restore it cannot see.
          //
          // Phase 0 (cell materializer): ONE budget across the restore, in
          // BUILD order — so a project bigger than the disk boots with every
          // canvas buildable and the rest waiting in the bucket, instead of
          // filling the disk and dying (2026-10-01):
          //
          //   1. `files/` code modules + companion text — what Bun.build needs;
          //   2. `assets/` — the content-addressed media canvases REFERENCE;
          //   3. `files/` inert media — on Alligators, 6.9 GB of mostly
          //      unreferenced raw photo libraries. Restoring these before (2)
          //      spent the budget on photos no canvas shows and left the 0.9 GB
          //      every canvas does show in the bucket (attacker review, #2).
          bootReport.hydrate = { state: 'running', restored: 0, skipped: 0, failed: 0 };
          // CELL MODE (Task 13): a git-bundle restore can put back media the
          // journal has since replaced — and the static route serves the
          // checkout first. Move those aside before anything is served from it.
          if (built.materializer && built.journal) {
            quarantineStaleInert({ journal: built.journal, designRoot });
          }
          const budget = await createHydrateBudget({ designRoot });
          const recordHydrated = (rel) => {
            // `built.journal`, not a bare `journal`: the latter is a const
            // inside `createHub` and this callback runs in `runAsMain`, so
            // every call threw a ReferenceError. The hydrators catch per file,
            // so the only symptom was a log line each — and a woken cell that
            // refilled dozens of files and told no peer about any of them
            // until the next walk-import, the exact gap this lane closes.
            //
            // `hydrate` rather than `peer-put`: the row's source is forensics,
            // and "this came back from the bucket after a wake" is a different
            // fact from "a desktop pushed it". A bucket→checkout refill IS an
            // arrival, and peers have to be able to see it.
            if (built.journal) {
              built.journal.recordWrite({ designRoot, path: rel, source: 'hydrate' });
            }
          };
          // A path the journal holds as DELETED stays deleted: a delete never
          // removes the bucket copy, so without this every boot put purged
          // files back as new live rows, peers that kept the deletion deleted
          // them again, and the next boot restored them again.
          const isDeleted = (rel) => built.journal?.latestFor(rel)?.deleted === true;
          // `files/` is the same restore for every file-plane class beyond
          // `assets/` — the prefix the write-behind fills. Durability without a
          // way back is a receipt, not a backup (F-6/B2).
          const buildFiles = await hydrateFiles({
            designRoot,
            s3,
            budget,
            classes: ['code-module', 'companion-text'],
            isDeleted,
            onWritten: ({ path: rel }) => recordHydrated(rel),
          });
          const restored = await hydrateAssets({
            designRoot,
            s3,
            budget,
            isDeleted,
            onWritten: ({ path: rel }) => recordHydrated(rel),
          });
          // On a cell, files/ media is never restored to its checkout path —
          // the materializer serves it from the bucket on demand (Task 13).
          // `assets/` above stays the warm second tier while it fits.
          const mediaFiles = built.materializer
            ? { restored: [], present: 0, failed: [], listed: 0, skippedForBudget: 0 }
            : await hydrateFiles({
                designRoot,
                s3,
                budget,
                classes: ['inert-media'],
                isDeleted,
                onWritten: ({ path: rel }) => recordHydrated(rel),
              });
          const lanes = [buildFiles, restored, mediaFiles];
          const sum = (f) => lanes.reduce((n, r) => n + f(r), 0);
          const restoredFiles = {
            restored: [...buildFiles.restored, ...mediaFiles.restored],
            present: buildFiles.present + mediaFiles.present,
            failed: [...buildFiles.failed, ...mediaFiles.failed],
          };
          const totals = {
            restored: sum((r) => r.restored.length),
            skipped: sum((r) => r.skippedForBudget),
            // Only failures a later boot could avoid count as "partial": a key
            // refused on every boot would otherwise switch the lost-file pass
            // off for good (defender W4). Permanent ones stay in `failed` below.
            failed: sum(transientFailures),
          };
          bootReport.hydrate = {
            state: totals.failed ? 'failed' : totals.skipped ? 'budget' : 'done',
            ...totals,
          };
          if (
            restored.restored.length ||
            restored.failed.length ||
            restoredFiles.restored.length ||
            restoredFiles.failed.length
          ) {
            built.recordAssetHydrate({
              restored: restored.restored.length + restoredFiles.restored.length,
              present: restored.present + restoredFiles.present,
              failed: restored.failed.length + restoredFiles.failed.length,
            });
          }
          // What the bucket could not give back is LOST, not deleted: say so
          // in the journal so every peer that still holds it pushes it back.
          //
          // Asked of the BUCKET, and never after a partial hydrate: v1.5.2
          // marked every row missing from a half-filled disk, and every desktop
          // re-pushed gigabytes the bucket already held (2026-10-01).
          if (built.journal) {
            await reportLostFiles({
              journal: built.journal,
              designRoot,
              hydrate: { failed: totals.failed, skippedForBudget: totals.skipped },
              s3: () => s3Source.config(),
              keyFor: (rel) => writeBehindKey(rel, assetPrefixFromEnv()),
              isPinned: built.materializer ? (sha) => built.materializer.isPinned(sha) : null,
            });
          }
          // The journal-driven write-behind (Sync v2 Increment 5). Every
          // accepted file-plane write already lands a journal row — through
          // the door, the studio child's report, walk-import or a hydrate —
          // so subscribing to the append IS subscribing to every write
          // surface at once, with no per-door hook to forget.
          // `s3Source.config` — not the boot `s3` above — so the mirror keeps
          // working past the cell credentials' 12 h expiry.
          const wb = createWriteBehind({
            designRoot,
            s3: () => s3Source.config(),
            journal: built.journal,
            // Cell materializer — pinned uploads are mirrored from the cache.
            materializer: built.materializer,
          });
          built.setWriteBehind(wb);
          built.journal?.onAppend(() => wb.note());
          return wb.flush();
        })
        .then((r) => {
          built.recordAssetSweep({
            uploaded: r.mirrored ?? 0,
            failed: r.failed ?? 0,
          });
        })
        .catch((err) => {
          if (bootReport.hydrate?.state === 'running') {
            bootReport.hydrate = { ...bootReport.hydrate, state: 'failed' };
          }
          built.recordAssetSweep({ error: err.message.slice(0, 120) });
          console.error(`[hub] asset write-behind failed: ${err.message}`);
        });
    }
  }

  const bootstrap = maybeIssueOnBoot(dataDir, { secret });
  if (bootstrap) {
    console.log('');
    console.log(
      '[hub] First-run setup link (single-use, expires in 24h, NO regeneration after consumption):'
    );
    console.log(`      ${publicUrl}/admin?key=${bootstrap.key}`);
    console.log('');
  } else {
    // Tell the operator why no link was printed when one might be expected.
    const { tokens } = readTokens(dataDir);
    if (tokens.length === 0 && secret === '') {
      console.warn(
        '[hub] Hub unclaimed window closed (prior bootstrap consumed or expired). Restart with HUB_SECRET=<value> to set admin.'
      );
    }
  }

  const { tokens } = readTokens(dataDir);
  if (tokens.length === 0 && secret === '') {
    console.warn(
      '[hub] no tokens configured — running in permissive dev mode. Do NOT expose to the internet.'
    );
  } else if (tokens.length > 0) {
    console.log(`[hub] token store contains ${tokens.length} token(s).`);
  } else {
    console.log('[hub] HUB_SECRET is set — accepting that single token.');
  }

  const shutdown = (signal) => {
    console.log(`[hub] ${signal} received, shutting down`);
    // Flush the pending commit FIRST. A cell is migrated mid-session as the
    // normal path, and destroying the server before the queue drains would
    // silently drop the last few seconds of every moved session.
    built
      .stopWorkspaceAgent()
      .catch((err) => console.error('[hub] workspace flush error:', err))
      // Land the journal tail BEFORE anything else tears down. A cell is
      // migrated mid-session as the NORMAL path, and a tail stuck inside its
      // debounce window is exactly the rewind the tail exists to prevent.
      .then(() => built.stopJournal())
      .catch((err) => console.error('[hub] journal tail flush error:', err))
      // After the commit and the tail: the last generation carries both, and
      // every document still pending in the store (a cell's disk goes with it).
      .then(() => built.finalBackup())
      .catch((err) => console.error('[hub] final backup error:', err))
      // The studio owns `_server.json` and a couple of pending writes; stopping
      // it politely is what keeps the next boot from reading stale state as a
      // live instance.
      .then(() => studio?.stop())
      .catch((err) => console.error('[hub] studio stop error:', err))
      .then(() => server.destroy())
      .catch((err) => {
        console.error('[hub] shutdown error:', err);
      })
      .finally(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

function readOwnVersion() {
  try {
    const require = createRequire(import.meta.url);
    const pkg = require('../package.json');
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

// Auto-start only when invoked directly (`node src/server.mjs` or the bundled
// dist/hub.bundle.mjs). Tests import { createHub } and drive the lifecycle
// themselves.
const invokedAsMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (invokedAsMain) {
  await runAsMain();
}
