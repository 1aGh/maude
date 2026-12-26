// Sync runtime entry point — Phase 9 Task 4 wiring.
//
// Public surface for the dev-server boot:
//
//   const runtime = createSyncRuntime(ctx);
//   if (runtime) await runtime.start();
//   // ... later ...
//   await runtime.stop();
//
// Returns null when the project is unlinked (`.design/config.json` has no
// `linkedHub` field) — preserves solo mode behavior bit-for-bit. When linked:
// resolves the per-machine token, opens one HocuspocusProvider + sync agent
// per canvas, and wires the existing ctx.bus 'fs:any' events through the
// agent's echo guard.
//
// HocuspocusProvider import is dynamic so a misconfigured project (linked but
// the provider lib didn't install for some reason) prints a useful error
// instead of crashing the dev-server boot.

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { readdir } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import type { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { currentWriteOrigin } from '../access/frame.ts';
import { resolveAccess } from '../access/scope.ts';
import { claimHashOf, currentWriteClaim, recordClaim } from '../ai/write-claim.ts';
import { migrateAnnotationsV2 } from '../annotations/migrate-boot.ts';
import { REPLICA_TYPE, replicaBoardText } from '../annotations/replica.ts';
import { attributeArtboards } from '../attribute-artboards.ts';
import { renewHubCredential } from '../cloud/renew.ts';
import { Y_TYPES } from '../collab/persistence.ts';
import type { Context, LinkedHub } from '../context.ts';
import { PROJECT_CONFIG_CACHE_REL, reloadConfig, sanitizeProjectConfig } from '../context.ts';
import { persistableFormat, projectFormat, SUPPORTED_FORMAT } from '../format.ts';
import type { TrashListing, TrashOutcome } from '../history/trash.ts';
import { createHistory } from '../history.ts';
import { SYNTHETIC_FS_DELAY_MS } from '../hmr-broadcast.ts';
import { rekeyUserState } from '../home/user-state.ts';
import { isWorkspaceMode } from '../workspace-mode.ts';
import { acceptedColdStart, localCreateLanes, setAsideNotice } from './accepted-cold-start.ts';
import { type AcceptedLink, createAcceptedLink, type StructuralOutcome } from './accepted-link.ts';
import { createAccessRelay } from './access-notices.ts';
import { type RunFence, shellClaimLane } from './action-stage.ts';
import { type AdoptHeldControl, createAdoptHeld } from './adopt-held.ts';
import { type CanvasSyncAgent, createCanvasSyncAgent } from './agent.ts';
import { isPushableAssetRel, pushAssets } from './asset-push.ts';
import {
  askHubPresence,
  createHeldReporter,
  reportHeld,
  uploadingFromRows,
} from './asset-state.ts';
import { atomicWrite } from './atomic-write.ts';
import {
  declaredCanvasGroups,
  isUndeclaredGroupName,
  resolveCanvasBodyRel,
} from './canvas-path.ts';
import { type CellPairing, resolveCellPairing, sanitizeForLog } from './cell-pairing.ts';
import { createCloudAgentMarker } from './cloud-agent-marks.ts';
import { type CodeConsentControl, createCodeConsentControl } from './code-module-consent.ts';
import {
  canvasPathFromDoc,
  clearMovedTo,
  laneValueFromFile,
  movedToFromDoc,
  stampCanvasPath,
  stampMovedTo,
} from './codec.ts';
import { type CommentDoor, createCommentDoor } from './comment-door.ts';
import { commentLedgerFor } from './comment-ledger.ts';
import {
  type ConnectionMonitor,
  createConnectionMonitor,
  type ProviderStatus,
} from './connection-state.ts';
import { createCollisionRenamer, createRenamedText } from './create-collision.ts';
import { createCtlProvider } from './ctl-provider.ts';
import { createRescanScheduler, diffCanvasSet, type RescanScheduler } from './discovery.ts';
import { createDocNameResolver } from './doc-name.ts';
import { createDocumentDiscovery } from './document-discovery.ts';
import { createEchoGuard, hashBytes } from './echo-guard.ts';
import { createFileLedger } from './file-ledger.ts';
import {
  createFilePlane,
  DELETE_BUDGET_WINDOW_MS,
  MAX_DORUCEKA_ROWS,
  normalizeIgnoreFolders,
} from './file-plane.ts';
import {
  createLegacyPullGate,
  createPullFailureMemory,
  type FilePullResult,
  pullFiles,
} from './file-pull.ts';
import {
  declaredFormat,
  formatFromHub,
  formatGated,
  isFormatFirstSight,
  learnHubFormat,
  withFormatHeader,
  withFormatParam,
} from './format-sync.ts';
import { createFsReader, type FsReader } from './fs-mirror.ts';
import {
  createHeldDeletes,
  type HeldDeletesControl,
  heldDeleteDetail,
  heldIncomingDetail,
} from './held-deletes.ts';
import { canvasLanes, namedField, type RowNamed } from './history-fields.ts';
import { type HubDocRow, hubHolds, indexHubDocs } from './hub-listing.ts';
import { HUB_UNDO_READ_MAX_BYTES, hubTextUndoConflict } from './hub-text-undo.ts';
import { accessFor, getHubRecord, watchHubsConfig } from './hubs-config.ts';
import { loadJournal, type SyncJournal } from './journal.ts';
import {
  hasAnnotationsV2,
  hasAssetAddedV1,
  hasFileClassesV2,
  hasFileDepthV2,
  hasLedger,
  hasPresenceRoleV1,
  probeFileLane,
} from './journal-client.ts';
import type { RestoreOptions } from './local-kernel.ts';
import { isLoopbackHost } from './loopback.ts';
import { createMediaGate, MEDIA_STAYS_LINE, readServerSignature } from './media-gate.ts';
import { migrateFlatFallback } from './migrate-flat-fallback.ts';
import { migrateSeed } from './migrate-seed.ts';
import { ORIGINS } from './origins.ts';
import {
  fileLaneBusy,
  initialParkState,
  isLocalWorkRel,
  PARK_TIMINGS,
  type ParkEffect,
  type ParkEvent,
  type ParkState,
  type ParkTimings,
  parkReducer,
  parseCellState,
} from './park.ts';
import { takePendingDeletes } from './pending-deletes.ts';
import { hasSelfRetryingWork } from './presentation.ts';
import { createProjectConfigPusher } from './project-config-push.ts';
import { createDocProjection, type DocProjection } from './projection.ts';
import { followUpDelayMs } from './pull-pacer.ts';
import {
  acceptedListing,
  describeRemoteDiff,
  diffRemoteDocs,
  fetchRemoteListing,
  pullTargets,
  type RemoteTombstone,
  resolvePulledTarget,
  slugFromDocName,
  stateDocumentGone,
  tombstonedSlugs,
} from './remote-docs.ts';
import { createRevisionBarrier } from './revision-barrier.ts';
import {
  codeConsentHeldDetail,
  codeConsentHeldPaths,
  computeSeedProgress,
  heldWords,
} from './seed-progress.ts';
import { livePropagateDeletes, readSyncSettings } from './settings.ts';
import { mergeSource } from './source-merge.ts';
import { replaySourceOp, type SourceOp } from './source-ops.ts';
import { createSyncStatusStore, type FilePlaneStatus, type SyncStatusStore } from './status.ts';
import { quarantineCanvas } from './tombstone-apply.ts';
import { createTrashWatch } from './trash-watch.ts';
import {
  asTarget,
  chatActionIds,
  originFields,
  type UndoTarget,
  undoLabel,
} from './undo-target.ts';
import { writeUntrustedMarkers } from './untrusted.ts';

/** A minimum-surface stand-in for the HocuspocusProvider's runtime API. */
export interface SyncProvider {
  readonly document: Y.Doc;
  /**
   * The provider's hub-synced Awareness, when it exposes one. Phase 9 Task 5
   * bridges this to the collab Room's Awareness so cursors relay through the
   * hub. Optional — a provider without awareness (or a test stub) just skips
   * the bridge.
   */
  readonly awareness?: Awareness;
  /**
   * Did this transaction origin come off the wire from the hub? Accepted
   * revisions use it as a tripwire: under a fenced (read-only) connection any
   * OTHER origin is a local write the hub will drop — a replica diverging.
   * Optional: a test stub without it is simply not checked.
   */
  isRemoteOrigin?(origin: unknown): boolean;
  /**
   * May a local write to this document reach the hub right now? False before
   * the handshake authenticates and whenever the hub admitted this connection
   * read-only — a write made then is dropped by the hub while the local
   * replica keeps it, which is a divergence nothing would ever repair.
   * Optional: a provider without it is treated as writable.
   */
  isWritable?(): boolean;
  /**
   * The hub's own word on this connection's write right, carried by a save-mode
   * notice (`maude.mode` with `writable`). It outranks the scope the handshake
   * returned: a connection admitted read-only while the project took proposals
   * is writable again the moment the project returns to legacy — the hub fences
   * per message, not per handshake — and nothing re-authenticates it.
   */
  noteWritable?(writable: boolean): void;
  /** The hub authenticated this connection (again) — scope may have changed. */
  onAuthenticated?(cb: (scope: string) => void): () => void;
  /** Out-of-band messages from the hub on this document's socket. */
  onStateless?(cb: (payload: string) => void): () => void;
  /**
   * Resolves when the first hub sync handshake completes.
   *
   * `signal` lets a caller that gives up ALSO detach the underlying listener.
   * Without it, every abandoned wait leaks a `synced` listener plus its closure
   * for the life of the provider — bounded at one per slug while a wedged
   * single-flight latch kept the caller from retrying, and UNBOUNDED the moment
   * that latch was correctly fixed to release (verification review 2026-09-03,
   * N2): one per slug per settle window per flap, all firing at once if a sync
   * ever lands. Optional, so a test stub or a provider without the plumbing is
   * unaffected.
   */
  onceSynced(signal?: AbortSignal): Promise<void>;
  /**
   * Subscribe to WS connection-status transitions (Phase 9 Task 8 offline
   * mode). Returns an unsubscribe fn. Optional — a test stub or a provider
   * without status events just isn't monitored (treated as always-online).
   */
  onStatus?(cb: (status: ProviderStatus) => void): () => void;
  /**
   * DDR-102 — subscribe to hub auth rejections for this document. Returns an
   * unsubscribe fn. Optional — a stub without it just isn't classified.
   */
  onAuthFailed?(cb: (info: { reason: string }) => void): () => void;
  destroy(): void;
}

/* ------------------------------------------------- auth-failure classification */

/** DDR-102 — rejection classes the runtime distinguishes. `rate-limit` and
 *  `generic` are transient (the runtime re-authenticates the refused document
 *  after one hub window, paced and backed off — see `AUTH_TRANSIENT_RETRY_MS`);
 *  `not-authorized` and `invalid-token` are permanent (retrying spams the hub
 *  bucket — destroy the provider and re-probe on a slow timer instead). */
export type AuthFailureClass = 'rate-limit' | 'not-authorized' | 'invalid-token' | 'generic';

/** Map a raw hub rejection reason to a class. New hubs send distinct reasons
 *  (DDR-102 hub fix); old hubs send the Hocuspocus default `permission-denied`
 *  → `generic` (interop-safe degradation). */
export function classifyAuthFailure(raw: string): AuthFailureClass {
  const s = raw.toLowerCase();
  // Permanent classes FIRST. The hub's invalid-token bucket refuses with
  // "invalid token — rate limited, retry in up to 60s": both substrings are
  // present, and testing 'rate limit' first filed an expired credential under
  // the transient class — so the runtime retried into the very bucket
  // refusing it, and the one cause that needed a person never surfaced.
  if (s.includes('invalid token')) return 'invalid-token';
  if (s.includes('not authorized')) return 'not-authorized';
  if (s.includes('rate limit')) return 'rate-limit';
  return 'generic';
}

export const AUTH_WARN_DEBOUNCE_MS = 2_000;
export const AUTH_REPROBE_MS = 5 * 60 * 1000;
/**
 * How long a transiently-refused document (`rate-limit` / `generic`) waits
 * before the runtime asks the hub again — one full hub window, since the
 * refusal itself says "retry in up to 60s".
 *
 * The runtime owns this retry because nothing else will do it. These classes
 * used to be left to "the provider's built-in backoff", which does not exist
 * per document under DDR-102 multiplexing: a provider re-sends its token only
 * when the SHARED socket opens, and a partial refusal never closes a socket
 * that the documents which did authenticate keep busy. 16 of 112 canvases sat
 * `auth-rejected` for the life of the process that way (RCA
 * issue-sync-rate-limited-docs-never-retried, 2026-09-11).
 *
 * Repeat refusals of the same document double this, capped at the re-probe
 * interval; a handshake that lands resets it.
 */
export const AUTH_TRANSIENT_RETRY_MS = 60_000;
/** Random spread added to each transient retry, so peers refused in the same
 *  burst do not all come back on the window boundary together. */
export const AUTH_TRANSIENT_JITTER_MS = 15_000;
/**
 * Most transient re-authentications inside any `AUTH_TRANSIENT_RETRY_MS` span.
 * A quarter of the hub's default valid-token ceiling (600/min): a 16-document
 * retry never notices it, and a 1 000-canvas project cannot turn its own
 * recovery into the next burst (the F1 lesson, applied to this lane).
 */
export const AUTH_TRANSIENT_BATCH = 150;
export const BOOT_SETTLE_TIMEOUT_MS = 15_000;
/** F1 — minimum wall-clock between renewal attempts. A burst of rejections
 *  collapses to one renewal (single-flight); the NEXT burst waits this out. */
export const RENEW_MIN_INTERVAL_MS = 60_000;
/**
 * F1 — consecutive successful renewals with NO PROGRESS in between before the
 * runtime stops renewing and lets the link surface as refused/stalled.
 *
 * The cap itself is load-bearing: it is what stopped a reproduced 2 342
 * renewals/s storm (2026-08-10 security review). What changed on 2026-09-03 is
 * the definition of "progress".
 *
 * It used to mean ONLY a completed doc handshake, on the reasoning that "a
 * renewal that fixed the credential clears at least one doc". That is true
 * exactly when the doc lane is the lane with work. During a long file seed
 * against an already-converged doc lane (85/87 synced, no handshakes left to
 * land) there is nothing to clear — so every legitimate pre-expiry renewal
 * burned a slot, three of them exhausted the cap, and the runtime stopped
 * renewing while the file plane was still transferring. A delivered FILE now
 * counts too (`onProgress` on the file plane).
 */
export const RENEW_MAX_WITHOUT_PROGRESS = 3;
/** F2 — setTimeout clamps delays above this (2^31-1) to 1 ms, turning a
 *  far-future expiry into a tight renewal loop. Clamp before we hand it over. */
/**
 * Quiet window before a canvas-set change triggers a rescan.
 *
 * Slightly longer than `canvas-list-watch.ts`'s own 150 ms, on purpose: a create
 * writes the `.tsx` and then the `.meta.json`, and attaching in the gap would
 * sync a canvas whose sidecar is about to say `syncable: false`. Letting the
 * cheaper watcher settle first means the rescan sees a finished canvas.
 */
export const DISCOVERY_DEBOUNCE_MS = 400;

/**
 * How often a peer re-asks the hub what the project contains.
 *
 * The floor is set by what a person would call "immediately" for a canvas
 * somebody else just made, and the ceiling by the fact that this runs per peer,
 * per project, forever. 20 s is a name-and-size listing — a few hundred bytes —
 * and it is the ONLY discovery lane a hub of any version can serve.
 */
export const REMOTE_POLL_MS = 20_000;

/** 2.0.5 — how soon an unanswered lane probe asks the hub again. */
const LANE_REPROBE_MS = 60_000;

/**
 * Does this studio run the FILE plane (Plane B) against its linked hub?
 *
 * NEVER inside a cell. The child shares the checkout with the hub it pairs
 * with, so there is nothing to carry: the hub journals what the child writes
 * (createCellWriteNudge + the walk), and it serves what the child is missing.
 * This used to be left to an invariant — "every manifest entry is hash-equal
 * by construction, so the pass skips itself" — which the cell materializer
 * (DDR-243) ended: the disk is a cache, the bucket holds media the disk does
 * not. A paired child then saw thousands of files "this peer is missing",
 * pulled 200 a pass through its own hub onto the very disk the materializer
 * keeps budgeted (most failing), and re-decided the whole set every 20 s — a
 * multi-second event-loop stall on every poll that showed up as a file tree
 * stuck at 0/0 and canvases slow to open (2026-10-02, alligators).
 *
 * Elsewhere `linkedHub.syncFiles: false` is the per-project opt-out and stays
 * the documented rollback: a config key, not a terminal command (DDR-177).
 */
export function fileSyncEnabled({
  linkedHub,
  cellPairing,
  env = process.env,
}: {
  linkedHub: { syncFiles?: boolean };
  cellPairing: boolean;
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (cellPairing) return false;
  return (
    linkedHub.syncFiles !== false && (env.MAUDE_SYNC_FILES !== '0' || linkedHub.syncFiles === true)
  );
}

/** Floor between two serve-log seed-progress lines. Long enough not to become
 *  the next thing that buries the log. */
export const SEED_PROGRESS_LOG_MS = 15_000;
/** How often the stall watchdog looks (issue #118). Cheap — one snapshot. */
export const STALL_CHECK_MS = 30_000;
/**
 * "Socket connected, not one document synced" for this long is a stall, not a
 * slow handshake. Comfortably above a cold cell's worst observed wake (a
 * measured `/health` on a sleeping cell answered in 14 s) and above the boot
 * settle ceiling, so a healthy-but-slow link is never interrupted.
 */
export const STALL_RECONNECT_AFTER_MS = 3 * 60 * 1000;
/** Floor between watchdog-forced reconnects — a hub that is simply down must
 *  not be turned into a reconnect storm by its own silence. */
export const STALL_RECONNECT_MIN_MS = 5 * 60 * 1000;
/**
 * Per-ATTEMPT deadline for the shared hub socket.
 *
 * The provider defaults to `timeout: 0` — no deadline at all — and its retry
 * attempt resolves only on the first MESSAGE. A DO holding an upgrade open
 * while a container boots therefore parks one attempt indefinitely, and
 * `onClose` refuses to re-arm while a retry chain is live
 * (`if (!this.cancelWebsocketRetry …)`), so the whole socket goes deaf. A
 * finite attempt is what turns that into a retry.
 */
/**
 * Random spread added ONCE per runtime to the stall threshold.
 *
 * A cell sleeping (or a hub restarting) drops every peer's socket in the same
 * instant, so without this every peer's threshold expires inside one
 * `STALL_CHECK_MS` tick of every other and they all re-authenticate N documents
 * at once — the DDR-102 2026-06-11 retry storm, re-armed automatically every
 * few minutes (attacker review 2026-09-03, F6). The floor below backs off on
 * repeat for the same reason.
 */
export const STALL_JITTER_MS = 120 * 1000;
/** Ceiling for the backed-off floor between forced reconnects. */
export const STALL_RECONNECT_MAX_MS = 30 * 60 * 1000;

/**
 * Settle window before a local write triggers a file-plane pass.
 *
 * Long enough that saving a file (which many editors do as several writes)
 * costs one pass, short enough that "I dropped a picture in" still feels
 * immediate.
 */
export const FILE_PASS_DEBOUNCE_MS = 400;

/**
 * The floor between two file-plane passes — issue #109.
 *
 * The debounce coalesces a burst of local writes; it does nothing about a
 * steady drip, and a hub's file-event channel is a steady drip by design
 * ("cloud changes now arrive in seconds"). 400 ms of spacing times 200
 * requests a pass is 30k requests a minute at a door that opens 600 times.
 * Two seconds is still well inside "arrives in seconds" and puts the client's
 * ceiling an order of magnitude below the server's instead of above it.
 */
export const MIN_PASS_INTERVAL_MS = 2_000;

/**
 * Settling delay for an OFF-SCHEDULE poll (reconnect).
 *
 * Not zero: a reconnect is a burst — every provider re-handshakes — and asking
 * the hub for the listing in the middle of that buys a slower answer and a
 * needless second one. Short enough that a person does not experience it.
 */
export const REMOTE_POLL_SOON_MS = 1_500;

/**
 * The floor between two POKE-DRIVEN passes — DDR-226 §9's promised cooldown.
 *
 * `pollRemoteSoon` coalesces a burst, which is a debounce, not a cooldown: it
 * caps how many passes a burst collapses into and says nothing about sustained
 * rate. A hub emitting a poke every 1.5 s therefore drove a full document poll
 * + asset pass + `.design/` tree walk at roughly 13x the intended cadence,
 * indefinitely, with no counter that tripped — sustained CPU, disk and battery
 * on the victim, from the component DDR-054 calls untrusted, and the multiplier
 * that made the conflict-copy amplification practical.
 *
 * Half the scheduled poll: fast enough that a poke is still the reason cloud
 * edits arrive in seconds, bounded enough that spam buys almost nothing.
 */
export const POKE_COOLDOWN_MS = REMOTE_POLL_MS / 2;
/** Accepted revisions: how soon, and how often at most, a poke pulls. */
export const ACCEPTED_POKE_DELAY_MS = 60;
/** T16 — how long the last tool write of an AI action gets to reach the stage. */
export const AI_ACTION_SETTLE_MS = 250;
export const ACCEPTED_POKE_COOLDOWN_MS = 1_000;

/**
 * How many previously-unknown canvases one listing may land.
 *
 * A ceiling on the TOTAL is not enough on its own: a hub that answers with
 * thousands of names would still create thousands of files, providers and
 * `_untrusted` entries inside a single tick before anything else got to run.
 * A real project gains canvases a few at a time; a burst larger than this is a
 * hub behaving unlike any project, and the rest simply arrive on later polls.
 */
export const MAX_PULLS_PER_POLL = 25;

export const MAX_TIMER_DELAY_MS = 2_147_483_647;
/** F2 — a hub-reported `expiresAt` further out than this is not believed for
 *  scheduling (cloud cells issue ≤ 12 h; a month is already implausible). */
export const MAX_CREDENTIAL_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * A hub-reported `expiresAt` sane enough to schedule against, or null.
 *
 * F2: the value crosses the DDR-054 trust boundary (a hub picks it) and is fed
 * to `setTimeout`. A non-integer, a past stamp, or one absurdly far out (skew,
 * or a hostile hub planting a far-future value to arm a tight loop) must not
 * schedule a renewal — null means "no timer", the safe pre-existing behaviour.
 * A credential already expired simply falls to the invalid-token path instead.
 */
export function validExpiry(raw: unknown, nowMs: number = Date.now()): number | null {
  if (typeof raw !== 'number' || !Number.isInteger(raw)) return null;
  if (raw <= nowMs) return null;
  if (raw - nowMs > MAX_CREDENTIAL_LIFETIME_MS) return null;
  return raw;
}

const AUTH_CLASS_HINT: Record<AuthFailureClass, string> = {
  'rate-limit':
    'refused on volume — retrying these in ~60 s, in paced batches (no restart needed). If this repeats every boot, the hub’s HUB_CONN_RATE_LIMIT is below this project’s size (DDR-102 hubs default to 600/min for valid tokens; every canvas authenticates separately).',
  'not-authorized':
    "the token's scope does not cover these canvases — mint a hub-wide token (`maude hub token generate --scope '*'` or an admin-UI invite) and re-link. Retries stopped; re-probing in 5 min.",
  'invalid-token':
    'the stored token was rejected — re-run `maude design link <url> --token …` on this machine. Retries stopped; re-probing in 5 min.',
  generic:
    'the hub refused auth without a specific reason (older hub?) — retrying these in ~60 s; if it keeps refusing, check `maude design status` and the hub logs.',
};

/**
 * Structural surface of the collab registry the runtime needs for Task 5.
 * Defined here (rather than imported from collab/) to avoid a dev-server
 * module cycle — the real `Registry` satisfies it.
 */
export interface AwarenessRegistry {
  /** T5.2 — `rolesVouched`: does the hub stamp presence roles (collab/awareness-bridge.ts). */
  attachHubAwareness(
    slug: string,
    awareness: Awareness,
    opts?: { rolesVouched?: () => boolean }
  ): () => void;
  /** Phase 9.1 — relay a hub-pushed comment/annotation snapshot into a live
   *  room (wholesale, in-process) so the peer's canvas reflects it immediately
   *  and the room's own debounced persist can't clobber the synced state back.
   *  Optional so file-sync-only tests can pass a minimal registry. */
  syncRoomFromComments?(slug: string, comments: readonly unknown[]): void;
  syncRoomFromAnnotations?(slug: string, svg: string): void;
  /**
   * Phase 9.2 (DDR-064) — the single cached `Y.Doc` for a slug. When present
   * AND `ctx.sharedDoc` is set, the runtime attaches the HocuspocusProvider to
   * THIS doc instead of a fresh one (the convergence: one doc, both providers).
   * Optional so file-sync-only tests can pass a minimal registry.
   */
  getDoc?(slug: string): Y.Doc;
  /** Keep a shared-doc room alive while its provider is attached (drop guard). */
  pin?(slug: string): void;
  /** Release the shared-doc pin on runtime stop. */
  unpin?(slug: string): void;
  /**
   * fix/205 — throw away an unpinned room with no browser in it (no flush); with
   * `forgetCache` its persisted cache too. See `collab/registry.ts` `discard`.
   */
  discard?(slug: string, opts?: { forgetCache?: boolean }): Promise<boolean>;
}

/** Factory the runtime calls per discovered canvas. Default uses Hocuspocus. */
export type ProviderFactory = (args: {
  url: string;
  token: string;
  documentName: string;
  /**
   * Phase 9.2 (DDR-064) — when set, the provider MUST attach to this existing
   * `Y.Doc` (the shared room doc) instead of creating its own. The runtime
   * passes it only when `ctx.sharedDoc` is on and the registry exposes
   * `getDoc`. Default factory: `args.document ?? new Y.Doc()`.
   */
  document?: Y.Doc;
  /** V2-1.12 §5.4 — the file format this studio writes (`maude-format`). */
  format?: number;
}) => SyncProvider | Promise<SyncProvider>;

export interface SyncRuntime {
  start(): Promise<void>;
  stop(): Promise<void>;
  /**
   * Take ownership of canvases discovered AFTER `start()` — the incremental
   * half of `start()`'s boot set. Returns how many were newly attached
   * (already-attached slugs are skipped, not re-opened).
   *
   * Deliberately NOT a restart: a restart re-links every canvas in the project
   * and costs a full handshake fan-out, which is why the Resync button is
   * rate-limited. Adoption is per-canvas and cheap, so it can run on every
   * discovery without the user authorising anything.
   */
  adopt(canvases: readonly CanvasDescriptor[]): Promise<number>;
  /**
   * Give up canvases that left the project. Returns how many were released.
   *
   * NOT A DELETION, and the distinction is the whole delete lane: this says
   * "this machine stopped carrying it", which the project is right to ignore.
   * Stating that a canvas is GONE travels on the `canvas-deleted` bus event that
   * `api.ts` emits from its privileged delete route — the one signal that
   * carries intent rather than a filesystem observation.
   */
  release(slugs: readonly string[]): Promise<number>;
  /**
   * Run the local canvas rescan immediately instead of waiting for the debounce.
   *
   * The discovery loop is event-driven (`canvas-list-update`); this is the seam
   * tests use to make it deterministic, and the hook a caller can use to force a
   * check without paying for a full runtime cycle the way Resync does.
   */
  rescanNow(): Promise<void>;
  /**
   * Ask the hub what the project contains right now, and pull down anything
   * this peer does not have — the remote half of `rescanNow`, off the poll's
   * schedule. Test seam, and the hook behind a manual "check now".
   */
  pullRemoteNow(): Promise<void>;
  /** fix/207 — this runtime's live shared-code consent (the in-app sheet's control). */
  codeConsent?(): CodeConsentControl | null;
  /** Issue #207 (7b) — the held local deletes and the person's answer (Sync details). */
  heldDeletes?(): HeldDeletesControl | null;
  /** #167 T5.3 — Adopt as code for one file the hub holds back (Sync details, the owner). */
  adoptHeld?(): AdoptHeldControl | null;
  /** Number of active per-canvas agents. */
  size(): number;
  /** Test inspection — get the agent for a slug if one was created. */
  agentFor(slug: string): CanvasSyncAgent | undefined;
  /** Current offline/sync status payload (Task 8), or null when unlinked. */
  status(): import('./status.ts').SyncStatusPayload | null;
  /** S11.4 — what the availability read model folds (listed ∖ on disk); a read, never a fetch. */
  availability?(): import('./availability.ts').AvailabilitySource;
  /**
   * S8.19 — ask the linked hub "who holds these" (contract S8-S9-asset-presence §5.4). Null in a
   * cell (a cell IS the hub: there is no peer hub to ask) and once stopped.
   */
  assetPresenceAsker?(): import('./asset-state.ts').AssetPresenceAsker | null;
  /**
   * S8.19 — this Mac's own pending pushes (the file plane's `local-only` / `pushing` rows, or the
   * legacy sweep's file on the wire): what reads as `uploading`. Null when nothing is known.
   */
  assetUploading?(): ReadonlyMap<string, { progress?: number }> | null;
  /**
   * Stop the asset sweep child, if one is running. `false` means there was
   * nothing to cancel — the caller reports that, rather than pretending.
   * Scoped to the sweep on purpose: killing a reconnect mid-handshake is not a
   * meaningful gesture, killing a multi-hundred-megabyte upload is.
   */
  cancelAssetSweep(): boolean;
  /**
   * The MOVE protocol's first half (codec `stampMovedTo`): stamp this slug's
   * document retired-by-move to `toRel`, push the stamp to the hub, then
   * release the canvas. Called by `moveCanvas` BEFORE it renames the file —
   * which is also why this must not quarantine anything: the file at the old
   * path is about to be renamed by the caller, not thrown away.
   *
   * Returns false when this runtime does not carry the slug (not synced, or
   * flag-off) — the caller then proceeds with the plain local move.
   */
  retireForMove(fromSlug: string, toRel: string): Promise<boolean>;
  /**
   * Accepted-revisions mode (DDR-241): propose one lane value of a synced
   * canvas that a privileged API route produced (comments, annotations).
   * `null` when the project is not in that mode or this runtime does not carry
   * the canvas — the caller then writes the shared document as before.
   */
  /**
   * P8 G1a — a comment op from a session that may not edit the canvas, sent to the hub's
   * comment door (`sync/comment-door.ts`). `null` for an editor, or a canvas this runtime
   * does not carry — the caller then writes the comment as before.
   */
  commentDoor?: CommentDoor;
  proposeLane?(
    slug: string,
    lane: 'comments' | 'annotations' | 'meta',
    text: string,
    /**
     * T-S4.5b — `stageable`: a run-tagged annotation batch joins its run's stage (claimed by hash).
     * `contested` (T5.2): texts a collaborator changed during this stroke — read by the local home
     * only; a hub-linked runtime judges a ⌘Z from the hub's history instead.
     */
    opts?: {
      baseText?: string;
      writeId?: string;
      stageable?: boolean;
      contested?: readonly string[];
      /** T7.3b (#113) — the person's gesture in words (untrusted; the receiver cleans it). Annotations only. */
      label?: string;
    }
  ): Promise<{ status: 'accepted' | 'rejected'; code?: string }> | null;
  /**
   * S4.7 — several lanes of one synced canvas as ONE proposal (a sticky ↔
   * comment conversion). `null` when the project is not in accepted mode or
   * this runtime does not carry the canvas.
   */
  proposeLanes?(
    slug: string,
    lanes: Array<{
      /** S2.10b — `html`: an edit-op's source with its layout lane (one action) */
      lane: 'comments' | 'annotations' | 'meta' | 'html';
      text: string;
      baseText: string;
    }>,
    opts: {
      kind: string;
      label: string;
      writeId?: string;
      /** S2.10b — an artboard-trash action's `origin.trashed` (S1-trash.md §2) */
      origin?: { trashed?: Array<{ artboard: string; label?: string }> };
    }
  ): Promise<{ status: 'accepted' | 'rejected'; code?: string; actionId?: string }> | null;
  /**
   * S10.3b — the linked-hub twin of the local kernel's `proposeFiles` (S10.2): several canvas
   * files (design-root-relative `rel`: a body, its `.meta.json` or its board) as ONE action.
   * Each file's lane value is proposed against what this Mac and the accepted replica agreed on;
   * a file already holding the value adds nothing (none left → accepted, no action). Nothing is
   * written here: on acceptance the hub publishes and the projections write the files, which
   * this waits for, so the answer means "on disk". `null` when the project is not in accepted
   * mode — the DS engine then refuses `ds-kernel-unavailable`.
   */
  proposeFiles?(
    files: { rel: string; text: string }[],
    action: { kind: string; label: string | null }
  ): Promise<{ status: 'accepted' | 'rejected'; code?: string; actionId?: string } | null>;
  /**
   * Accepted-revisions mode: a folder operation as ONE project action. `null`
   * when the project is not in that mode; otherwise the (possibly queued)
   * outcome. Canvases inside are moved/deleted by the hub, not one by one.
   */
  proposeFolder?(
    op:
      | { op: 'dir.create'; path: string }
      | { op: 'dir.delete'; path: string }
      | {
          op: 'dir.move';
          from: string;
          to: string;
        }
  ): Promise<{ status: 'accepted' | 'rejected'; code?: string; queued?: boolean }> | null;
  /** True while the linked project is in accepted-revisions mode. */
  acceptedMode?(): boolean;
  /** p8-fix-a F19 — false until the hub (or a remembered answer for this hub) has said how the project saves. */
  acceptedModeKnown?(): boolean;
  /**
   * Issue #133 — may the comment ledger record `slug`'s current comments as
   * synced? Only when the hub is known to hold them: accepted mode (the doc IS
   * the accepted replica), or a synced provider with nothing unacknowledged. A
   * comment added offline and not yet delivered must never read as "synced",
   * or the next cold start would take it for a remote delete.
   */
  commentsConfirmedOnHub?(slug: string): boolean;
  /** Tripwire count: local writes that reached an accepted replica. */
  acceptedWriteViolations?(): number;
  /** Accepted revisions: the project's logical history (T27). Null when legacy. */
  acceptedHistory?(q: {
    limit?: number;
    before?: number | null;
    path?: string | null;
    /** S5.5 — additive filters (store-core `history`, S5.1a). */
    chat?: string | null;
    kind?: string | null;
    /** Only this person's actions. */
    mine?: boolean;
  }): Promise<AcceptedHistoryRow[] | null>;
  /**
   * A canvas lane (repo-relative TSX path) as it stood at a revision — its source (`html`, the
   * default), its same-name CSS or its meta (S1.11, V2-1.9 §5.6). null = no such lane then.
   */
  acceptedVersion?(
    repoRel: string,
    revision: number,
    lane?: 'html' | 'css' | 'meta' | 'annotations',
    /** S1.13 — the body a `history.aside` at exactly `revision` kept for that lane. */
    o?: { aside?: boolean }
  ): Promise<string | null>;
  /** S1.18 — the manifest rows a stable link resolves over (history/links.ts). Null when legacy. */
  acceptedLinkDocs?(): Promise<{ entry: string; path: string | null; retired: boolean }[] | null>;
  /**
   * S1.12b — name a version of a canvas (`history.name`, V2-1.9 §5.4): the kernel snaps
   * `revision` to the newest one at or before it that changed the canvas; `null` clears.
   */
  acceptedName?(
    repoRel: string,
    revision: number,
    name: string | null
  ): Promise<{
    status: 'accepted' | 'rejected';
    code?: string;
    queued?: boolean;
    actionId?: string;
  } | null>;
  /** S1.12b — keep a version nobody kept (`history.aside`, no head moves). */
  acceptedAside?(
    repoRel: string,
    lane: 'html' | 'css' | 'meta' | 'annotations',
    content: string,
    label?: string
  ): Promise<{
    status: 'accepted' | 'rejected';
    code?: string;
    queued?: boolean;
    actionId?: string;
  } | null>;
  /** S1.18 — the manifest rows a stable link resolves over (history/links.ts). Null when legacy. */
  acceptedLinkDocs?(): Promise<{ entry: string; path: string | null; retired: boolean }[] | null>;
  /**
   * F14 (2.0.4, #166) — before a restore reads the canvas's newest version: this disk's change the
   * project has not taken yet goes up first (projection.ts `settleDisk`). null: no synced canvas
   * at that path, or not in accepted mode — nothing to wait for.
   */
  settleSource?(repoRel: string, ms?: number): Promise<'settled' | 'held' | 'pending' | null>;
  /**
   * Restore a canvas to a revision as a NEW action. S1.13: `o.lanes` — one artboard / object /
   * kept-aside version, the studio's lanes as ONE `restore` action (local-kernel.ts RestoreOptions).
   */
  acceptedRestore?(
    repoRel: string,
    revision: number,
    o?: RestoreOptions
  ): Promise<{
    status: 'accepted' | 'rejected';
    code?: string;
    queued?: boolean;
    actionId?: string;
  } | null>;
  /**
   * S5.15 (U22) — does the home undo several actions as ONE? The hub's bootstrap says so with
   * `capabilities.undoTargets` (S5.1a); an older hub lacks it. null = no bootstrap read yet.
   */
  chatUndoReady?(): boolean | null;
  /**
   * Personal undo/redo of this actor's accepted actions (T28). S5.5: one id,
   * several (`actionIds` — "as if they never happened", ONE action), or a
   * whole chat (`chatId` → this person's actions of that chat).
   */
  acceptedUndo?(
    target: string | UndoTarget,
    redo?: boolean,
    o?: { via?: 'keys' | 'panel' }
  ): Promise<{
    status: 'accepted' | 'rejected';
    code?: string;
    queued?: boolean;
    actionId?: string;
    undoes?: string | string[];
    skipped?: Array<{ doc?: string; lane?: string; reason: string; conflictWith?: string }>;
  } | null>;
  /**
   * p8-hub-undo-collision — would ⌘Z of this text step collide with a collaborator's text (the
   * 3-way merge of the undo onto the hub head overlaps)? True → the route answers `undo-conflict`
   * before the kernel. Redo is never checked (as on the local home).
   */
  textUndoConflict?(target: string | UndoTarget, redo?: boolean): Promise<boolean>;
  /**
   * S1.7b — the shared Trash of a linked project (history/trash.ts
   * `TrashRuntime`). Null while the project is legacy or its hub does not
   * advertise `trash.restore` / `trash.clear`: the view then falls back to
   * this Mac's own list.
   */
  acceptedTrash?(): Promise<TrashListing | null>;
  acceptedTrashRestore?(entry: string): Promise<TrashOutcome | null>;
  acceptedTrashClear?(items?: string[]): Promise<TrashOutcome | null>;
  /**
   * T16 — an AI run begins: file changes its tools make until it ends are
   * published together as one action (see action-stage.ts). `key` names the
   * participant (an agent turn, a /design:edit run); `meta.runId` the
   * registry's run when there is one. Each run is its own stage (V2-1.5 §5.5).
   */
  beginAiAction?(
    key: string,
    label: string,
    meta?: {
      runId?: string;
      chatId?: string;
      actor?: string;
      /** V2-8.9 round B A1 — a shell verb call's window (sync/action-stage.ts `claimOnly`). */
      shell?: { call: string; open: boolean; files?: string[]; all?: boolean };
      /** p8-a1-claims — begun by a claim: takes only claimed writes (sync/action-stage.ts). */
      claimOnly?: boolean;
    }
  ): void;
  /** `done` publishes; `stopped` publishes partial; `failed` holds. */
  endAiAction?(
    key: string,
    outcome: 'done' | 'failed' | 'stopped',
    o?: { fence?: RunFence }
  ): Promise<{
    status: 'accepted' | 'rejected';
    code?: string;
    actionId?: string;
    /** S5.5b — the run's touched artboards (canvas → ids), for `project:action`. */
    touched?: Record<string, string[]>;
  } | null>;
  /** S5.5 — a tool reported writing `hash` (sha256) to canvas `repoRel` for run `key`. */
  claimAiWrite?(key: string, repoRel: string, hash?: string | null): void;
  /**
   * #164 — run `key`'s call `call` settles: its window closes; what it parked joins that run when its
   * bytes are claimed (`claimed`: the repo-relative files the settle claimed), the rest lands as
   * outside. F5 — false when that run has no window for the call.
   */
  settleShellCall?(key: string, call: string, claimed?: readonly string[]): boolean;
  /** F5/F6 — run `key`'s window for call `call` (local-kernel.ts `shellCall`), or null. */
  shellCall?(
    key: string,
    call: string
  ): { all: boolean; covers(repoRel: string): boolean; left(repoRel: string): boolean } | null;
  /** p8-a1-claims (F17) — run `key` is about to delete canvas `repoRel`: the delete joins the run. */
  claimAiDelete?(key: string, repoRel: string): void;
  unclaimAiDelete?(key: string, repoRel: string): void;
  /** S5.11b — a canvas's accepted source under the staged runs; null = the disk is accepted. */
  acceptedCanvas?(repoRel: string): string | null;
  /**
   * S2.20c (V2-1.5 §5.4) — this person's edits to canvas `repoRel` waiting behind an AI run, oldest
   * first (an inverse ⌘Z queued names the edit it `undoes`). Null when no hub answers.
   */
  pendingEdits?(repoRel: string): Array<{
    transactionId: string;
    label: string;
    madeAt: number;
    undoes?: string;
  }> | null;
  /**
   * S2.20c — ⌘Z on a waiting edit: the disk loses it now, and its inverse waits behind the same
   * run, landing as that edit's undo right after it. Never touches the run's staged writes.
   */
  undoPendingEdit?(
    repoRel: string,
    transactionId: string
  ): Promise<{ status: 'accepted' | 'rejected'; code?: string; transactionId?: string } | null>;
  /**
   * T19 — make the whole project available offline now: file-plane passes
   * back to back (no pacing floor) until nothing is left to pull, or a pass
   * stops making progress. Resolves with what came down and what could not.
   */
  prepareOffline?(): Promise<{
    complete: boolean;
    pulled: number;
    passes: number;
    failed: number;
  } | null>;
  /** T26 — the accepted action that carried this content of a canvas, if ours. */
  acceptedActionForContent?(repoRel: string, content: string): string | null;
  /** T28 — the two sides of a canvas's held source conflict. */
  conflictVersions?(repoRel: string): { slug: string; mine: string | null; theirs: string } | null;
  /**
   * T28 — resolve it: `mine` proposes the local version on top of the
   * project's (a new action), `theirs` takes the project's version.
   */
  resolveConflict?(
    repoRel: string,
    choice: 'mine' | 'theirs',
    /**
     * S11.12 (Keep both) — take theirs only while this Mac's version is still exactly `ifMine`
     * (what the copy holds). Checked and taken in one synchronous step, so an edit that lands
     * meanwhile is never written over: the answer is `rejected` / `changed` and nothing moves.
     */
    o?: { ifMine?: string }
  ): Promise<{ status: 'accepted' | 'rejected' | 'taken'; code?: string } | null>;
  /** T16 — the person's decision on a held (unfinished) AI run (no id: every held run). */
  resolveAiAction?(
    choice: 'publish' | 'discard',
    runId?: string
  ): Promise<{
    status: 'accepted' | 'rejected' | 'discarded';
    code?: string;
    canvases?: number;
    actionId?: string;
    touched?: Record<string, string[]>;
  } | null>;
}

/** S5.5 — what `POST /_api/project/undo` names (V2-1.5 §5.3). */
export type { UndoTarget } from './undo-target.ts';

export interface AcceptedHistoryRow {
  revision: number;
  actionId: string;
  actor: string;
  mine: boolean;
  kind: string;
  label: string | null;
  committedAt: number;
  /** A single-target undo names one id; a multi-target one (S5.1a) an array. */
  undoes: string | string[] | null;
  /** Design-root-relative canvas paths the action touched. */
  canvases: string[];
  /** S1.12b — per canvas, the lanes the action touched there (additive). */
  lanes?: Record<string, string[]>;
  /** S1.12b — a `name` action's target revision and name (`origin.named`; null clears). */
  named?: RowNamed;
  /** V2-1.5 §5.1 — the AI run / chat that made it, the person's clock, a stopped run. */
  runId?: string;
  chatId?: string;
  madeAt?: number;
  partial?: true;
  /** Made in a browser: the member who made it (`actor` is that person then, never the studio's credential). */
  member?: string;
  /** S2.20c — the proposal's transaction id: a pending ⌘Z entry finds the action it became. */
  transactionId?: string;
}

export { originFields } from './undo-target.ts';

export interface CreateSyncRuntimeOptions {
  /** Transaction transport override (tests) — defaults to global fetch. */
  transactionFetch?: typeof fetch;
  /** Base backoff between re-sends of an unanswered proposal (tests). */
  transactionRetryMs?: number;
  /** S6.13b crash test — called at named points inside an offline-create rename. */
  createRenameFault?: (point: string) => void;
  /** Override the HocuspocusProvider factory (test injection). */
  providerFactory?: ProviderFactory;
  /** Force-enable/disable adopt mode (overrides cfg.linkedHub.adopt). */
  adopt?: boolean;
  /** Discovery override — pass an explicit canvas list instead of scanning. */
  canvases?: CanvasDescriptor[];
  /**
   * Collab registry — when provided, each provider's Awareness is bridged to
   * the matching Room so cursors relay through the hub (Task 5). Omitted in
   * unit tests that only exercise the file-sync path.
   */
  registry?: AwarenessRegistry;
  /**
   * Stall-watchdog timings + clock. TEST INJECTION ONLY (see `stallCheck`).
   *
   * The watchdog shipped with no behavioural coverage at all — three review
   * rounds each found a HIGH inside it, and none of them could have been caught
   * by a test, because nothing could reach it: it required the OWNED factory
   * and real wall-clock minutes. This is the seam that makes its predicate,
   * its jitter and its backoff assertable.
   */
  stall?: {
    checkMs?: number;
    afterMs?: number;
    minMs?: number;
    jitterMs?: number;
    now?: () => number;
  };
  /**
   * The desktop park (`sync/park.ts`) — test injection. Production uses the
   * module timings, the real clock and global `fetch`.
   */
  park?: {
    timings?: Partial<ParkTimings>;
    tickMs?: number;
    now?: () => number;
    fetch?: typeof fetch;
  };
  /**
   * Override the offline-mode connection monitor (Task 8 test injection —
   * lets tests pass injectable timers/clock). Defaults to a real monitor that
   * writes `_sync.json` + broadcasts 'sync:status' on the bus.
   */
  connectionMonitor?: ConnectionMonitor;
  /** Override the status store (Task 8 test injection). */
  statusStore?: SyncStatusStore;
  /**
   * DDR-102 — auth-failure + boot-settle knobs (test injection, mirrors the
   * connection-state injectable-timer pattern).
   */
  auth?: {
    /** Debounce for the ONE aggregated rejection warn. Default 2 s. */
    warnDebounceMs?: number;
    /** Re-probe interval for permanently-rejected docs. Default 5 min. */
    reprobeMs?: number;
    /** Boot summary settle ceiling. Default 15 s. */
    settleTimeoutMs?: number;
    setTimer?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
    clearTimer?: (h: ReturnType<typeof setTimeout>) => void;
    /**
     * Silent credential renewal (cloud workspaces). Called single-flight at
     * ~80 % of the stored credential's remaining life and on any
     * `invalid-token` rejection; a non-null return swaps the runtime's token
     * in place and re-probes rejected docs immediately. Default: the Maude
     * Cloud renewal lane (`cloud/renew.ts`); it answers null for a machine
     * that is not signed in, so self-hosted hubs keep today's behaviour.
     * Never called under cell pairing (the cell's token comes from its env).
     */
    renewCredential?: () => Promise<{ token: string; expiresAt: number | null } | null>;
    /** F1 — clock for the renewal frequency floor (test injection). Default Date.now. */
    now?: () => number;
    /** F1 — minimum ms between renewal attempts. Default RENEW_MIN_INTERVAL_MS. */
    renewMinIntervalMs?: number;
    /** F1 — consecutive no-progress renewals before giving up. Default RENEW_MAX_WITHOUT_PROGRESS. */
    renewMaxWithoutProgress?: number;
    /** Base wait before a transient refusal is retried. Default AUTH_TRANSIENT_RETRY_MS. */
    transientRetryMs?: number;
    /** Max random spread per transient retry. Default AUTH_TRANSIENT_JITTER_MS. */
    transientJitterMs?: number;
    /** Transient re-auths allowed per `transientRetryMs` span. Default AUTH_TRANSIENT_BATCH. */
    transientBatch?: number;
    /** Jitter source (test injection). Default Math.random. */
    random?: () => number;
  };
}

/**
 * One canvas the sync runtime tracks. `slug` is the stable doc-name shared
 * with the hub; the three `paths` are absolute on-disk locations the agent
 * mirrors.
 */
export interface CanvasDescriptor {
  slug: string;
  html: string;
  comments: string;
  annotations: string;
  /** The canvas `.meta.json` sidecar (sibling of the body). Phase 9.1 Gap 2 —
   *  shared keys (layout/artboards) sync; per-user viewport stays local. */
  meta: string;
  /** The canvas's sibling `.css` (Phase 9.1 Gap 3), synced as opaque text. */
  css: string;
}

/**
 * Build the sync runtime, or return null when the project isn't linked to a
 * hub. Idempotent — callers can safely invoke this on every boot.
 */
export function createSyncRuntime(
  ctx: Context,
  opts: CreateSyncRuntimeOptions = {}
): SyncRuntime | null {
  // A CELL'S HISTORY BELONGS TO THE CELL — Cloud Phase 27 D2 — WITH EXACTLY ONE
  // EXCEPTION, which is desktop↔cloud live pairing (variant C2).
  //
  // `.design/config.json` is the TENANT's file, versioned in their repo, and
  // `linkedHub` is whatever hub their desktop was linked to when they committed
  // it. Honouring that inside a cell would do two things nobody asked for: dial
  // OUT from the cell to a third-party hub carrying the project's canvases, and
  // start a SECOND autocommit over the working tree the hub is already
  // committing — the exact duplication that phase exists to delete.
  //
  // Both of those remain refused. What is now permitted is the cell talking to
  // ITSELF: a loopback, commit-disabled, shared-doc provider to its own hub, so
  // the browser's collab doc and the desktop's Hocuspocus doc become ONE doc and
  // presence + edits cross. The conditions live in `cell-pairing.ts` and every
  // one of them is a hard gate — see that file for why each exists.
  //
  // Note the ORDER: pairing is resolved from the ENVIRONMENT (which the hub owns
  // and the tenant cannot write) BEFORE `ctx.cfg.linkedHub` is consulted, and it
  // takes only the workspace id from the tenant's config. A cell with pairing on
  // and no `linkedHub` in the tenant's file still pairs; a cell with pairing off
  // and a `linkedHub` pointing anywhere still refuses.
  const workspaceMode = process.env.MAUDE_WORKSPACE_MODE === '1';
  const pairingVerdict = resolveCellPairing();
  const cellPairing: CellPairing | null = pairingVerdict.pairing;
  if (workspaceMode && !cellPairing) {
    if (pairingVerdict.detail) {
      // The operator asked for pairing and we refused — say why, loudly.
      console.warn(`[sync] cell pairing refused — ${pairingVerdict.detail}`);
    }
    console.warn(
      `[sync] ignoring linkedHub ${ctx.cfg.linkedHub?.url ?? '(none)'} — in a workspace cell the hub owns history and sync. (DDR-209 / Phase 27 D2)`
    );
    return null;
  }

  // The hub URL the providers dial. Under pairing it is the hub's own loopback
  // address, NEVER the tenant's `linkedHub.url`. `workspaceId` is the one field
  // taken from the tenant's config, because it decides the wire document name
  // and the desktop resolves it the same way — see cell-pairing.ts.
  const linked: LinkedHub | undefined = cellPairing
    ? {
        url: cellPairing.url,
        linkedAt: 0,
        ...(ctx.cfg.linkedHub?.workspaceId ? { workspaceId: ctx.cfg.linkedHub.workspaceId } : {}),
      }
    : ctx.cfg.linkedHub;
  if (!linked) return null;
  const linkedHub = linked;
  /**
   * T5.2 (#165) — the hub's /health `capabilities` from the file-lane probe (null until it answers).
   * The awareness bridge keeps a hub-relayed presence role only while it says `presence-role-v1`.
   */
  let hubHealthCaps: string[] | null = null;
  /**
   * Issue #207 — folders this project does not sync, read from the project config per pass (a
   * choice made mid-upload applies at the next pass; cleaned, so a committed `..` entry is dropped).
   */
  const planeIgnoreFolders = (): string[] =>
    normalizeIgnoreFolders(readSyncSettings(ctx.paths.repoRoot)?.ignoreFolders);
  // p8-hub-folder-boundary — a hub's own studio, while the owner has declared no
  // canvas folders, takes and scans every folder the hub's kernel takes. Read per
  // call: the owner may declare groups mid-session (the project-config door), and
  // from then on the declared groups rule here exactly as on the hub.
  const hubBoundary = (): boolean =>
    hubFolderBoundary(ctx.paths.designRoot, { cellPairing: cellPairing !== null });
  const scanOpts = (): ScanOptions => ({ undeclaredFolders: hubBoundary() });
  if (cellPairing) {
    console.log(
      `[sync] cell pairing ON — loopback shared-doc provider to ${sanitizeForLog(linkedHub.url)}; autocommit disabled (the hub is the sole committer). DDR-209 threaded, not reversed.`
    );
  }

  // DDR-054 §2a — CI environment gate. Closes the supply-chain side-door
  // where a future CI workflow runs `maude design serve` and a PR-controlled
  // linkedHub.url silently grants a remote actor write access in an
  // environment carrying GITHUB_TOKEN. Override via MAUDE_SYNC_IN_CI=1.
  if (
    !process.env.MAUDE_SYNC_IN_CI &&
    (process.env.CI === 'true' || process.env.CI === '1' || !!process.env.GITHUB_ACTIONS)
  ) {
    console.warn(
      '[sync] disabled in CI environment (CI / GITHUB_ACTIONS detected). DDR-054 §2a. Set MAUDE_SYNC_IN_CI=1 to override.'
    );
    return null;
  }

  // DDR-054 §2e — scheme allowlist. Refuse plaintext to non-loopback hosts
  // (closes attacker F9 cleartext token exfil and the F2 last-mile chain).
  const schemeError = checkUrlScheme(linkedHub.url);
  if (schemeError) {
    console.error(`[sync] refusing to start: ${schemeError}`);
    return null;
  }

  // ---- PROJECT FILE FORMAT (V2-1.12 §5.4 / §5.6, V2-2.18) ------------------
  //
  // The format view the sync side reasons about names THIS link's hub (a cell's
  // pairing link is not in the tenant's config.json, but it is still the hub).
  // A getter: `config.json` hot-reloads (fs:json → reloadConfig), and a
  // marker written there must reach this view without a restart.
  const formatCtx = {
    get cfg() {
      return { formatVersion: ctx.cfg.formatVersion, linkedHub: { url: linkedHub.url } };
    },
    paths: { designRoot: ctx.paths.designRoot },
  };
  /** The format this studio writes in — declared on every request + socket. */
  const declared = (): number => declaredFormat(formatCtx);
  /** True while this build does not edit the project: nothing goes up. */
  const outboundPaused = (): boolean => formatGated(formatCtx);
  /** Every studio → hub HTTP call declares the format (one wrapper). */
  const hubFetch = withFormatHeader(undefined, declared);
  /** §5.9 — set when this run first sees the hub's format raised past the mirror. */
  let formatFirstSight = false;
  /** Canvases whose first-sight cold start already ran (the row is one-shot). */
  const firstSightSpent = new Set<string>();
  const firstSightFor = (slug: string) => (): boolean => {
    if (!formatFirstSight || firstSightSpent.has(slug)) return false;
    firstSightSpent.add(slug);
    return true;
  };
  /**
   * What the hub said about the format (`/health`, `maude.mode`, bootstrap).
   * First sight is judged BEFORE the mirror is written; a change makes shells
   * refetch `/_config`, so the gate and the banner engage.
   */
  const noteHubFormatSeen = (formatVersion: number | null, epoch?: number): void => {
    if (formatVersion === null) return;
    if (isFormatFirstSight(formatCtx, formatVersion)) formatFirstSight = true;
    let changed = false;
    try {
      changed = learnHubFormat(formatCtx, {
        formatVersion,
        ...(typeof epoch === 'number' ? { epoch } : {}),
      });
    } catch (err) {
      console.warn(
        `[sync] could not record the project format: ${String((err as Error)?.message ?? err).slice(0, 200)}`
      );
    }
    if (changed) {
      console.log(
        `[sync] the project format is ${formatVersion}${
          !outboundPaused()
            ? ''
            : formatVersion > SUPPORTED_FORMAT
              ? ' — newer than this build writes; open to look at, nothing goes up until Maude is updated'
              : ' — older than this build edits; open to look at, nothing goes up until the owner runs Update project'
        }`
      );
      ctx.bus.emit('config-updated');
    }
  };

  // DDR-192 §5 — slug → wire documentName. Only the WIRE name is namespaced;
  // every local map (providers, agents, projections, _history/) stays keyed by
  // the flat slug. Opt-in for now (see createDocNameResolver's rollout rule);
  // a bad MAUDE_HUB_NAMESPACED=1 with no resolvable workspace id throws here
  // rather than silently falling back into a shared namespace.
  let docNameFor: (slug: string) => string;
  try {
    docNameFor = createDocNameResolver({
      repoRoot: ctx.paths.repoRoot,
      explicitWorkspaceId: linkedHub.workspaceId,
      flag: process.env.MAUDE_HUB_NAMESPACED,
    });
  } catch (err) {
    console.error(`[sync] refusing to start: ${(err as Error).message}`);
    return null;
  }

  // NO autocommit lives in this runtime (Sync v2 Increment 0, DDR-226).
  //
  // Cloud Phase 3 Task 1 built one here for workspace cells, gated
  // `workspaceMode && !cellPairing` — but that condition is UNREACHABLE: the
  // gate at the top of this function already returns null for exactly
  // `workspaceMode && !cellPairing`, so the object was always null and the
  // writer-wrap / editorOf / stop-flush that depended on it never ran. Two
  // independent readers confirmed it before the wiring was removed.
  //
  // It is not coming back on either side of the split:
  //   - In a CELL the hub is the sole committer (`afterStoreDocument` →
  //     workspace-agent), and `cell-pairing.ts` refuses to pair at all without
  //     MAUDE_SYNC_NO_AUTOCOMMIT=1 — DDR-198/209/213.
  //   - On a DESKTOP the developer's own git IS the history and committing
  //     under them would be an intrusion — DDR-119.
  //
  // The ENGINE itself (`./autocommit.ts`) is very much alive: the hub imports
  // it (`apps/hub/src/workspace-agent.mjs`, copied into the image by
  // `apps/hub/Dockerfile`) so there is exactly ONE copy of the append-only
  // commit rules — DDR-198's single-engine rule. Do not delete that module
  // when removing wiring from this file.

  // Under pairing the credential is the hub's own derived cell token, handed to
  // this process in its environment. `~/.config/maude/hubs.json` is a PERSON's
  // credential store and does not exist in a cell (HOME=/tmp) — which is exactly
  // why the old guard was unreachable by accident rather than by design.
  const storedRecord = cellPairing ? null : getHubRecord(linkedHub.url);
  const resolvedToken = cellPairing ? cellPairing.token : (storedRecord?.token ?? null);
  if (!resolvedToken) {
    console.warn(
      `[sync] linked to ${linkedHub.url} but no token in ~/.config/maude/hubs.json. Re-run 'maude design link' on this machine. Solo mode for now.`
    );
    return null;
  }
  // MUTABLE on purpose: silent renewal swaps it in place, and connectCanvas
  // reads it at call time — so every provider (re)created after a renewal
  // carries the fresh credential without a runtime restart.
  let token: string = resolvedToken;
  // Through validExpiry (F2) — the stored value came off disk written from a
  // hub body, so a bogus/far-future stamp must not schedule a renewal at boot.
  let tokenExpiresAt: number | null = validExpiry(storedRecord?.expiresAt);

  // feature-sync-file-plane — Plane B, behind its flag. The flag gates ONLY
  // the new plane (the downward file pull here + the widened sweep inside
  // `listPushableAssets`); with it off, behavior is today's, byte-for-byte.
  // DEFAULT ON (Increment 4). The plane ships enabled once its security gate
  // closed: the whole set of findings from the two-seat review is fixed, the
  // door gates scope + role on the real landing path, the receiver defends its
  // own root, budgets charge real bytes, and the storms — poke, re-anchor,
  // first-anchor, mass-delete — all have breakers that hold rather than act.
  //
  // `linkedHub.syncFiles: false` is the per-project opt-out and stays the
  // documented rollback: a config key, not a terminal command (DDR-177).
  const syncFilesOn = fileSyncEnabled({ linkedHub, cellPairing: !!cellPairing });
  // The gate for `code-module` entries — genuinely local state, at last.
  //
  // This used to read `storedRecord?.role === 'owner'`, described in the
  // receiving lane as "never anything the hub said". It was exactly what the
  // hub said: `role` is copied from the sign-in response on every login, so a
  // hostile hub answering `user.role: "owner"` once set its own receive gate
  // forever after. That matters more than the canvas case it resembles — a
  // `.tsx` renders in the sandboxed canvas origin, but a `.ts`/`.mjs` landing
  // outside the canvas-owned lane is read by the AGENT and by every
  // `maude design *` helper.
  //
  // Now: an explicit per-hub consent recorded at link time and never rewritten
  // by a login response, or this cell's own loopback pairing — where the hub
  // and the checkout are one trust domain and there is no remote party — or
  // (2.0.4) the Maude Cloud cell the desktop app itself bound this copy to
  // (`MAUDE_APP_BOUND_HUB` + the compiled-in cell zone; never a committed
  // linkedHub, never a self-hosted hub). See sync/code-module-consent.ts.
  //
  // fix/207 — LIVE, not fixed at boot: the person can answer in the app (Sync details / the
  // canvas-waiting card → `POST /_api/sync/code-consent/set`) or re-link in a terminal, and the
  // next pass admits what was held (the file plane reads `allowCodeModules()` at every gate).
  // The control re-reads the profile's hubs.json through `getHubRecord` — the same local record.
  const codeConsent = createCodeConsentControl({
    cellPairing: cellPairing !== null,
    hubUrl: linkedHub.url,
    env: process.env,
  });
  const allowCodeModules = (): boolean => codeConsent.allowed();
  // Same shape of consent for the OUTBOUND delete breaker: only what this
  // machine's owner recorded (`maude design bulk-deletes on`), never the hub.
  const unlimitedDeletes = storedRecord?.unlimitedDeletes === true;
  // The OWNER's copy tells its workspace the project's name and design systems
  // (project-config-push.ts) — a cell synced from a desktop has no config.json
  // of its own. Only when the hub says we own the project (it enforces that
  // itself — this only decides whether to try); never from inside a cell.
  const isProjectOwner = storedRecord?.role === 'owner';
  const projectConfigPusher =
    !cellPairing && isProjectOwner
      ? createProjectConfigPusher({
          designRoot: ctx.paths.designRoot,
          hubUrl: linkedHub.url,
          token: () => token,
          fetchImpl: hubFetch,
        })
      : null;
  const projectConfigUnsub = projectConfigPusher
    ? ctx.bus.on('config-updated', () => {
        if (!outboundPaused()) void projectConfigPusher.push();
      })
    : null;

  // DDR-102 — the default factory multiplexes every provider over ONE shared
  // WebSocket per hub URL; the runtime owns its disposal (stop(), after the
  // providers detach). An injected test factory has no shared socket.
  const ownedFactory = opts.providerFactory ? null : createDefaultProviderFactory();
  const providerFactory = opts.providerFactory ?? (ownedFactory as ProviderFactory);
  const echoGuard = createEchoGuard();
  const agents = new Map<string, CanvasSyncAgent>();
  // Phase 9.2 (DDR-064) — under sharedDoc the disk handler is a loop-free
  // projection (sole owner of html/css/meta doc→file + all-types file→doc),
  // created INSTEAD of an agent. Exactly one of agents/projections is populated
  // per run (chosen by useSharedDoc).
  const projections = new Map<string, DocProjection>();
  const providers = new Map<string, SyncProvider>();
  // KEYED BY SLUG, not flat arrays.
  //
  // These used to be two bare lists drained only by `stop()`, which was right
  // while the canvas set was fixed at boot. Continuous discovery makes a canvas
  // leave the runtime on its own (deleted on disk, moved out of a synced group),
  // and releasing one means running exactly ITS closures — a flat list cannot
  // say which those are. `stop()` still drains everything, in the same two
  // phases and the same order as before.
  const awarenessDetaches = new Map<string, Array<() => void>>();
  const statusDetaches = new Map<string, Array<() => void>>();
  const noteDetach = (map: Map<string, Array<() => void>>, slug: string, fn: () => void): void => {
    const list = map.get(slug);
    if (list) list.push(fn);
    else map.set(slug, [fn]);
  };
  const runDetaches = (map: Map<string, Array<() => void>>, slug: string): void => {
    for (const detach of map.get(slug) ?? []) {
      try {
        detach();
      } catch {
        /* best-effort — registry teardown also clears bridges on destroyAll */
      }
    }
    map.delete(slug);
  };
  // Phase 9.2 (DDR-064) — slugs pinned in the registry because a provider is
  // attached to their shared doc; released on stop(). Empty unless sharedDoc.
  const pinnedSlugs = new Set<string>();
  // The shared-doc convergence path is active only when the flag is ON AND the
  // registry can hand us the canvas's single doc. Flag OFF / no registry / a
  // minimal test registry without getDoc → the proven two-doc path, unchanged.
  const useSharedDoc = !!ctx.sharedDoc && typeof opts.registry?.getDoc === 'function';
  // ---- ACCEPTED REVISIONS (DDR-241) ----------------------------------------
  //
  // Asked of the hub at start and on every poll — never assumed. In
  // `transactions` mode this runtime writes NO shared document: every local
  // change is a proposal through the durable outbox, and the documents change
  // when the project publishes the accepted revision. Shared-doc only: the
  // two-doc agent path has no proposal lane and stays legacy.
  /** Resolves once a previous run's outbox is drained: doc → own accepted html. */
  let outboxDrained: Promise<Map<string, string>> = Promise.resolve(new Map());
  /** #14 — the same drain's css: doc → own accepted css (filled by the time it resolves). */
  const drainedCss = new Map<string, string>();
  /** S6.13 — documents whose `doc.create` that drain had accepted: made BY
   *  THIS MAC in a previous run, so they join as a create, not a reconcile. */
  const drainedCreates = new Set<string>();
  // S6.13b — a create the project refused because a peer took the name while
  // this Mac was away: this Mac's canvas moves to the next free name.
  /** Documents this Mac's canvas moved away from: an answer to their create is not ours. */
  const renamedAway = new Set<string>();
  /** The renamed creates: new document → the source the project holds once accepted. */
  const renamedCreates = new Map<string, Promise<string | null>>();
  /** Slugs whose file moved away; kept attached until the peer's canvas lands there. */
  const vacated = new Set<string>();
  let collisionRenamer: ReturnType<typeof createCollisionRenamer> | null = null;
  const noticesBeforeStore: Array<{ id: string; severity: 'info' | 'warn'; text: string }> = [];
  // C5 — two local canvases on one wire document: say so in the Sync panel.
  const reportCollisions = (collisions: DocCollision[]): void => {
    for (const c of collisions) {
      const notice = docCollisionNotice(c, ctx.paths.designRoot);
      if (statusStore) statusStore.notice?.(notice);
      else noticesBeforeStore.push(notice);
    }
  };
  let saveModeAnnounced = false;
  // Task 2.9 (S1 A-S4) — which files the cell's agent sessions wrote last, kept in
  // `_untrusted/cloud-agent.json` for the desktop chat's provenance line. Not under a cell pairing:
  // nothing there runs a desktop agent against the checkout.
  const cloudAgentMarker = cellPairing
    ? null
    : createCloudAgentMarker({
        designRoot: ctx.paths.designRoot,
        hub: linkedHub.url,
        readHistory: async (q) => {
          if (!acceptedLink) return { history: [] };
          return acceptedLink.history(q);
        },
        log: console,
      });
  const acceptedLink: AcceptedLink | null = useSharedDoc
    ? createAcceptedLink({
        hubUrl: linkedHub.url,
        token: () => token,
        designRoot: ctx.paths.designRoot,
        docNameFor: (slug) => docNameFor(slug),
        fetchImpl: withFormatHeader(opts.transactionFetch, declared),
        paused: outboundPaused,
        declaredFormat: declared,
        retryMs: opts.transactionRetryMs,
        onStats: (stats) => statusStore?.updateAccepted?.(stats),
        onStage: (summary) => statusStore?.updateAiAction?.(summary),
        onCreateConflict: (ops, result, tx) =>
          collisionRenamer?.onCreateConflict(ops, result, tx) ?? Promise.resolve(null),
        ...(opts.createRenameFault ? { fault: opts.createRenameFault } : {}),
        // S5.5 — a run's `touched` artboards, by AST reference closure (V2-1.5 §5.7)
        attribute: (slug, before, after) => {
          const html = descriptors.get(slug)?.html;
          if (!html || !/\.tsx$/i.test(html)) return null;
          const canvas = path.relative(ctx.paths.designRoot, html).split(path.sep).join('/');
          return { canvas, artboards: attributeArtboards(canvas, before, after).artboards };
        },
        onBootstrap: (b) => {
          cloudAgentMarker?.note(b);
          noteHubFormatSeen(
            formatFromHub(b),
            typeof (b as { epoch?: unknown }).epoch === 'number'
              ? (b as { epoch: number }).epoch
              : undefined
          );
          noteProjectConfig(b.projectConfig);
          // p8-fix-a F19 — `/_config.saveMode` was `pending` until this first answer: tell the shells
          // to read it again (once; later mode changes already reach them through the migrator).
          if (!saveModeAnnounced) {
            saveModeAnnounced = true;
            ctx.bus.emit('config-updated');
          }
          if (!outboundPaused()) void projectConfigPusher?.push();
          // F3 S17 — a save made as the socket died is held (the connection
          // was not writable). After the reconnect the handshake re-admits the
          // socket read-only BEFORE this peer learns the project now takes
          // proposals, so its retry found the write still blocked and nothing
          // retried again: the save stayed on disk, and the status said
          // synced, until a restart. Knowing the mode, hand it back now.
          if (b.mode === 'transactions') for (const p of projections.values()) p.retryDeferred();
        },
      })
    : null;
  /** S6.13b — an answer to a create of a document this Mac's canvas moved away from is not ours. */
  const notOursIfRenamed =
    (docName: string) =>
    (o: StructuralOutcome): StructuralOutcome =>
      renamedAway.has(docName) ? { status: 'rejected', code: 'renamed' } : o;
  collisionRenamer = acceptedLink
    ? createCollisionRenamer({
        paths: ctx.paths,
        docNameFor: (slug) => docNameFor(slug),
        liveDocs: async () => {
          await acceptedLink.refresh();
          const docs = acceptedLink.manifest?.docs;
          return docs ? docs.filter((d) => !d.retired) : null;
        },
        onRenaming: (c) => {
          renamedAway.add(c.fromDoc);
          // The old canvas stays attached: the peer's canvas lands at its path.
          if (projections.has(c.fromSlug) || providers.has(c.fromSlug)) vacated.add(c.fromSlug);
          projections.get(c.fromSlug)?.vacate();
          let settle: (html: string | null) => void = () => {};
          renamedCreates.set(
            c.toDoc,
            new Promise<string | null>((r) => {
              settle = r;
            })
          );
          return (result) => settle(result.status === 'accepted' ? c.html : null);
        },
        onRenamed: (c, tell) => {
          try {
            rekeyUserState(ctx.paths.designRoot, [[c.fromRel, c.toRel]]);
          } catch {
            /* a lost pin is not worth failing the rename */
          }
          // Open tabs and the selection follow it (server.ts retargets every
          // member's state on a move); the rescan adopts the new file.
          ctx.bus.emit('canvas-list-update', {
            action: 'moved',
            rel: c.toRel,
            slug: c.toSlug,
            fromRel: c.fromRel,
            fromSlug: c.fromSlug,
          });
          if (tell) {
            const name = (rel: string) => path.posix.basename(rel).replace(/\.tsx$/i, '');
            const notice = {
              id: `canvas-renamed-${c.toSlug}`,
              severity: 'info' as const,
              text: createRenamedText(name(c.fromRel), name(c.toRel)),
            };
            // A boot replay can land before the status store exists: kept until it does.
            if (statusStore) statusStore.notice?.(notice);
            else noticesBeforeStore.push(notice);
          }
        },
        ...(opts.createRenameFault ? { fault: opts.createRenameFault } : {}),
      })
    : null;
  const trashWatch = acceptedLink
    ? createTrashWatch({
        link: acceptedLink,
        designRoot: ctx.paths.designRoot,
        designRel: ctx.paths.designRel,
        emit: (e, p) => ctx.bus.emit(e, p),
        log: (line) => console.log(line),
      })
    : null;
  /**
   * The project's own group labels and design systems, kept for this copy's
   * config to fill in what it lacks (context.ts `withProjectConfig`) — so a
   * managed desktop copy shows the project's design system. Written only when
   * it changed; the live config reloads and the shells refetch it.
   */
  function noteProjectConfig(raw: unknown): void {
    const clean = sanitizeProjectConfig(raw);
    if (!clean) return;
    const file = path.join(ctx.paths.designRoot, PROJECT_CONFIG_CACHE_REL);
    const text = `${JSON.stringify(clean, null, 2)}\n`;
    try {
      if (readFileSync(file, 'utf8') === text) return;
    } catch {
      /* first answer */
    }
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
    } catch {
      return; // best-effort — the next bootstrap tries again
    }
    if (reloadConfig(ctx)) {
      console.log(
        `[sync] the project's design systems: ${clean.designSystems.map((d) => d.name).join(', ') || 'none'}`
      );
      ctx.bus.emit('config-updated');
      ctx.bus.emit('canvas-list-update', { action: 'config' });
    }
  }
  const acceptedOn = (): boolean => acceptedLink?.on() === true;
  /**
   * T26 — which accepted action carried a given canvas content of ours, so the
   * shell's Cmd+Z of an edit can undo THAT action (effect-aware) instead of
   * swapping the whole file back. Bounded; keyed by slug + lane + content hash.
   */
  const acceptedByContent = new Map<string, string>();
  const noteAcceptedContent = (slug: string, lane: string, value: string, actionId: string) => {
    acceptedByContent.set(`${slug}|${lane}|${hashBytes(value)}`, actionId);
    if (acceptedByContent.size > 500) {
      const oldest = acceptedByContent.keys().next().value;
      if (oldest !== undefined) acceptedByContent.delete(oldest);
    }
  };
  /** T14 — one barrier for every projection: a revision shows whole. */
  const revisionBarrier = createRevisionBarrier();
  /** Canvases a folder action already moved/deleted — nothing more to propose for them. */
  const coveredByFolderAction = new Set<string>();
  /** Folder entries this peer has materialized from the project manifest. */
  const knownProjectDirs = new Set<string>();
  /** Local writes that reached an accepted replica (tripwire; should stay 0). */
  let acceptedWriteViolations = 0;
  /** The synced canvas at a repo-relative (or design-root-relative) path. */
  const slugForRepoRel = (rel: string): string | null => {
    const clean = String(rel).replace(/\\/g, '/').replace(/^\/+/, '');
    for (const abs of [
      path.join(ctx.paths.repoRoot, clean),
      path.join(ctx.paths.designRoot, clean),
    ]) {
      for (const [slug, d] of descriptors) if (d.html === abs) return slug;
    }
    return null;
  };
  const describeOrigin = (origin: unknown): string => {
    if (origin === null || origin === undefined) return String(origin);
    if (typeof origin === 'string') return origin.slice(0, 40);
    if (typeof origin === 'object') return (origin as object).constructor?.name ?? 'object';
    return typeof origin;
  };
  let fsReader: FsReader | null = null;
  let busUnsub: (() => void) | null = null;
  const activityUnsubs: Array<() => void> = [];
  let started = false;
  let stopped = false;
  // ---- THE LEGACY PUSH CLIENT (journal-less hubs only) --------------------
  //
  // Sync v2 Increment 5 deleted the transfer engines: the out-of-process asset
  // sweep, its worker child, the per-file fast push and the reference-derived
  // pull. Their replacement is the journal file plane — one lane, both
  // directions, one decision function (`file-plane.ts`). What remains HERE is
  // the compat client for hubs that carry NO journal (self-hosted, not yet
  // upgraded): the same bounded, sequential `pushAssets` pass the pre-v2
  // desktop ran, retained at least two releases after the burn-down (Open
  // decision 4) and gated on the SAME capability probe that builds the plane —
  // a journal hub never sees it, so the two lanes cannot overlap.
  //
  // IN-PROCESS is safe now. The 2026-08-11 crash the out-of-process boundary
  // was built for was an HTTP/1.1 keep-alive desync after a refused PUT, fixed
  // at the transport (UPLOAD_CONNECTION_HEADERS in `asset-push.ts`), and the
  // pass is sequential with a per-request time budget — the same class of work
  // every poll already does in-process.
  let legacyPushTimer: ReturnType<typeof setTimeout> | null = null;
  let legacyPushRunning = false;
  let legacyPushAgain = false;
  /** Set by the panel's cancel (a multi-hundred-MB upload must be killable). */
  let legacyPushCancel = false;
  /**
   * The push-lane verdict, decided ONCE per boot (compat matrix §10):
   * `null` = the capability probe is still in flight (pushes wait);
   * `false` = the hub carries a journal and the plane owns pushes;
   * `true` = journal-less hub ⇒ this legacy client carries the upward lane.
   */
  let legacyLane: boolean | null = null;
  /** fix/205 — the hub advertised `file-depth-v2` (set with the lane verdict). */
  let legacyHubTakesDeepPaths = false;
  /** A pass was owed before the lane was decided — run it on the verdict. */
  let legacyBootPush: string | null = null;
  /**
   * p8-ia-edges — a hub without a media checkout answers every upload 405. The first refusal ends the pass and closes
   * this gate (one human message in the Sync panel, via the progress' `refused`); no file change, boot or poll tick
   * sends another PUT until the server's `/health` signature changes (`tick`, on the 20 s remote poll).
   */
  let mediaHubUrl: string | null = null;
  const mediaGate = createMediaGate({
    probe: () => (mediaHubUrl ? readServerSignature(mediaHubUrl, hubFetch) : Promise.resolve(null)),
    onNotice: (n) => {
      if (n) console.warn(`[sync/assets] ${MEDIA_STAYS_LINE}`);
    },
  });

  /** Run the legacy push now — single-flight with a trailing re-run. */
  function runLegacyPush(hubUrl: string): void {
    if (stopped || cellPairing || legacyLane !== true) return; // the cell never pushes
    if (!mediaGate.allowed()) return; // the hub has no media checkout; asks again when the server changes
    mediaHubUrl = hubUrl;
    if (legacyPushRunning) {
      legacyPushAgain = true;
      return;
    }
    if (outboundPaused()) return; // V2-1.12 §5.6 — nothing goes up while gated
    legacyPushRunning = true;
    legacyPushCancel = false;
    pushAssets({
      designRoot: ctx.paths.designRoot,
      hubUrl,
      fetchImpl: hubFetch,
      // Read at call time — silent renewal swaps the credential in place.
      token: () => token,
      canvasGroups: ctx.cfg.canvasGroups,
      hubTakesDeepPaths: legacyHubTakesDeepPaths,
      cancelled: () => legacyPushCancel || stopped,
      // feature-sync-progress-modal — same `sync:status` payload as ever, so
      // the Sync panel needs no idea which lane fed it. Guarded on `stopped`:
      // a late emit must not write `_sync.json` post-teardown.
      onProgress: (p) => {
        if (!stopped) statusStore?.updateAssets?.(p);
      },
    })
      .then((res) => mediaGate.noteResult(res))
      .catch(() => {
        /* pushAssets never throws; this is a belt for the promise chain */
      })
      .finally(() => {
        legacyPushRunning = false;
        // A file that changed WHILE this pass ran was not in its list — the
        // trailing re-run keeps "I pasted two images quickly" from uploading
        // only the first.
        if (legacyPushAgain && !stopped) {
          legacyPushAgain = false;
          scheduleLegacyPush(hubUrl);
        }
      });
  }

  /**
   * Coalesce a burst of asset writes into one pass.
   *
   * Dragging six images onto a canvas is six `fs:any` events inside a second,
   * and each pass costs one presence probe over the wire. The debounce makes
   * that one probe; the trailing re-run makes a change during a pass a second
   * pass rather than a lost upload.
   */
  function scheduleLegacyPush(hubUrl: string): void {
    if (stopped || cellPairing) return;
    if (legacyLane === null) {
      // Undecided — remember that a pass is owed; the verdict honours it.
      legacyBootPush = hubUrl;
      return;
    }
    if (legacyLane === false) return; // the plane owns pushes on this hub
    if (!mediaGate.allowed()) return; // no media checkout on this hub — see `mediaGate`
    if (legacyPushRunning) {
      legacyPushAgain = true;
      return;
    }
    if (legacyPushTimer !== null) clearTimeout(legacyPushTimer);
    legacyPushTimer = setTimeout(() => {
      legacyPushTimer = null;
      runLegacyPush(hubUrl);
    }, ASSET_SWEEP_DEBOUNCE_MS);
    legacyPushTimer.unref?.();
  }

  /** The capability probe settled (or could not run): decide the push lane. */
  function decidePushLane(legacy: boolean): void {
    if (legacyLane !== null) return; // first verdict wins — one lane per boot
    legacyLane = legacy;
    if (legacy && legacyBootPush !== null && !stopped) {
      const url = legacyBootPush;
      legacyBootPush = null;
      runLegacyPush(url);
    }
  }

  // Task 8 — offline-mode status surface, initialized in start() once the
  // canvas count is known. The store writes `_sync.json` + broadcasts
  // 'sync:status' on the bus; the monitor aggregates provider WS status into
  // online/offline/escalated and feeds every change to the store.
  let statusStore: SyncStatusStore | null = null;
  let monitor: ConnectionMonitor | null = null;
  // DDR-102 — the per-machine sync journal (divergence detector). Created in
  // start() (after the hub URL is known), flushed + stopped in stop().
  let journal: SyncJournal | null = null;

  // DDR-102 — auth-failure intelligence state (timers cleared in stop()).
  type TimerHandle = ReturnType<typeof setTimeout>;
  const authSetTimer = opts.auth?.setTimer ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const authClearTimer = opts.auth?.clearTimer ?? ((h: TimerHandle) => clearTimeout(h));
  const warnDebounceMs = opts.auth?.warnDebounceMs ?? AUTH_WARN_DEBOUNCE_MS;
  const reprobeMs = opts.auth?.reprobeMs ?? AUTH_REPROBE_MS;
  const settleTimeoutMs = opts.auth?.settleTimeoutMs ?? BOOT_SETTLE_TIMEOUT_MS;
  const pendingAuthWarn = new Map<AuthFailureClass, Set<string>>();
  /** Latest rejection class per slug — feeds the boot summary detail. */
  const rejectedReasons = new Map<string, AuthFailureClass>();
  /**
   * EVERY document the hub has refused this episode, in ANY class.
   *
   * `rejectedPermanent` holds only the two classes that destroy the provider;
   * `generic` (what every pre-DDR-102 hub sends) and `rate-limit` are absent
   * from it by design. Anything asking "has the hub refused this document?"
   * must ask HERE — reading `rejectedPermanent` for that question is how a
   * transient refusal got laundered into a green row (attacker review
   * 2026-09-03, F3). Emptied only by `clearRejection`, i.e. by a handshake the
   * hub actually completed.
   */
  const rejectedAny = new Set<string>();
  /** Permanently-rejected docs awaiting a slow re-probe (provider destroyed). */
  const rejectedPermanent = new Map<
    string,
    { canvas: CanvasDescriptor; canvasPaths: import('./agent.ts').CanvasSyncPaths; doc: Y.Doc }
  >();
  /**
   * Transiently-refused docs (`rate-limit` / `generic`) awaiting the paced
   * retry — see `AUTH_TRANSIENT_RETRY_MS`. Unlike `rejectedPermanent` the
   * provider is KEPT until the retry swaps it (a refused provider sends nothing
   * more, so there is no storm to stop), and the retry acts only if `provider`
   * is still the live one: a release or another recovery path that replaced it
   * in the meantime owns the document now. `dueAt` is on the `renewNow` clock.
   */
  const rejectedTransient = new Map<
    string,
    {
      canvas: CanvasDescriptor;
      canvasPaths: import('./agent.ts').CanvasSyncPaths;
      doc: Y.Doc;
      provider: SyncProvider;
      dueAt: number;
    }
  >();
  /** Consecutive transient refusals per slug — the backoff exponent. Emptied
   *  by `clearRejection`, i.e. by a handshake the hub completed. */
  const transientStrikes = new Map<string, number>();
  /** When each transient re-auth of the last window went out — the sliding
   *  budget. Never longer than `transientBatch`. */
  const transientSpent: number[] = [];
  let transientRetryTimer: TimerHandle | null = null;
  /**
   * First-connect setup still OWED to a pulled canvas whose first handshake
   * has not landed (`connectCanvas` defers it — the body path is unknown until
   * the document arrives). Every reconnect passes it back in: without it a
   * refusal at that first handshake stranded the setup, and the hub's eventual
   * yes synced the document into memory while nothing ever wrote it to disk.
   */
  const owedSetups = new Map<string, (provider: SyncProvider) => void>();
  let authWarnTimer: TimerHandle | null = null;
  let reprobeTimer: TimerHandle | null = null;
  let renewTimer: TimerHandle | null = null;
  /** Single-flight guard: 73 rejected docs must trigger ONE renewal, not 73. */
  let renewInFlight: Promise<boolean> | null = null;
  // F1 (2026-08-10 security review) — RATE DISCIPLINE on the renew↔reprobe
  // cycle. Single-flight bounds concurrency; these bound FREQUENCY. Without
  // them a legitimate cell refusing on VOLUME (its invalid-token bucket, which
  // now answers "invalid token — rate limited") classifies permanent →
  // triggers renewal → renewal succeeds (the token was never the problem) →
  // reprobeNow reconnects all N docs → the bucket refuses them again → loop.
  // Reproduced at 2342 renewals/s. This is the exact retry-storm class the
  // whole change exists to end, one level up — so it gets a floor AND a cap.
  const renewNow = opts.auth?.now ?? (() => Date.now());
  const renewMinIntervalMs = opts.auth?.renewMinIntervalMs ?? RENEW_MIN_INTERVAL_MS;
  const renewMaxWithoutProgress = opts.auth?.renewMaxWithoutProgress ?? RENEW_MAX_WITHOUT_PROGRESS;
  const transientRetryMs = opts.auth?.transientRetryMs ?? AUTH_TRANSIENT_RETRY_MS;
  const transientJitterMs = opts.auth?.transientJitterMs ?? AUTH_TRANSIENT_JITTER_MS;
  const transientBatch = Math.max(1, opts.auth?.transientBatch ?? AUTH_TRANSIENT_BATCH);
  const authRandom = opts.auth?.random ?? Math.random;
  /** Wall-clock of the last renewal attempt (0 = never). The floor. */
  let lastRenewAt = 0;
  /** Successful renewals since the last completed handshake. The cap: a
   *  renewal that keeps succeeding while nothing connects is not fixing
   *  anything — stop, and let the link surface as refused/stalled. Reset to 0
   *  at every `connected` doc (the handshake-success point). */
  let renewalsSinceProgress = 0;
  /**
   * When a document last reached `connected` — the ONLY evidence that this link
   * is doing its job. Seeded at runtime construction so the stall watchdog
   * (`armStallWatchdog`) measures from "when we started trying", exactly like
   * `SyncStatusSnapshot.startedAt`, rather than from a promotion that may never
   * come. Moves on first connect, on re-probe and on reconnect re-promotion.
   */
  let lastPromotionAt = 0;
  // Silent credential renewal (cloud). Absent under cell pairing — the cell's
  // token arrives via its environment and is the hub's own to rotate.
  const renewCredential = cellPairing
    ? null
    : (opts.auth?.renewCredential ??
      (async () => {
        const r = await renewHubCredential(linkedHub.url);
        if (r.ok) return { token: r.token, expiresAt: r.expiresAt };
        // The reason was computed and thrown away. `renewHubCredential`
        // distinguishes signed-out from revoked from removed-from-project from
        // unreachable — each a different sentence to a person — and every one of
        // them reached the log as the same silence. Say which.
        console.warn(`[sync] hub credential renewal declined: ${r.reason}`);
        return null;
      }));
  const settleTimers = new Set<TimerHandle>();
  /** Pending synthetic `fs:any` emissions (cell pairing only), keyed by the
   *  design-root-relative path so a second write to the same file inside the
   *  delay window replaces the pending timer instead of scheduling a second
   *  one. Cleared on stop() so a teardown can't fire a reload for a runtime
   *  that no longer exists. */
  const announceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /**
   * Assigned by `start()`. Adopting a canvas needs the boot closure (the
   * journal, the history, the status store, `connectCanvas`), so the function
   * is built there and published here for `adopt()` to reach. Null in solo mode
   * and after `stop()`.
   */
  let attachOne: ((canvas: CanvasDescriptor, boot: boolean) => Promise<void>) | null = null;

  /** Continuous local discovery — armed at the end of `start()`, torn down in
   *  `stop()`. See the block that creates it and `discovery.ts`. */
  let discoveryRescan: RescanScheduler | null = null;
  let discoveryUnsub: (() => void) | null = null;
  /** The outbound delete-lane subscriptions — see `noteToHub`. */
  let deletedUnsub: (() => void) | null = null;
  let createdUnsub: (() => void) | null = null;
  /** Folders made outside the app while running — see `proposeLocalFolders`. */
  let foldersUnsub: (() => void) | null = null;
  let foldersTimer: ReturnType<typeof setTimeout> | null = null;
  /** Periodic remote-document poll — the hub-side half of discovery. */
  let remotePollTimer: ReturnType<typeof setInterval> | null = null;
  /** The stall watchdog's tick — see `stallCheck` in `start()`. */
  let stallTimer: ReturnType<typeof setInterval> | null = null;
  /** Wall-clock of the last watchdog-forced reconnect (0 = never). The floor
   *  that keeps a silent hub from becoming a reconnect storm. */
  let lastForcedReconnectAt = 0;
  /** Forced reconnects so far — the exponent of the backing-off floor. */
  let forcedReconnects = 0;
  /** This runtime's slice of `STALL_JITTER_MS`, drawn once so peers that lost
   *  their sockets together do not fire together. */
  const stallNow = opts.stall?.now ?? (() => Date.now());
  // Seeded from the same clock the watchdog reads, so "nothing has settled
  // since we started trying" is measured against a consistent origin.
  lastPromotionAt = stallNow();
  const stallCheckMs = opts.stall?.checkMs ?? STALL_CHECK_MS;
  const stallAfterMs = opts.stall?.afterMs ?? STALL_RECONNECT_AFTER_MS;
  const stallMinMs = opts.stall?.minMs ?? STALL_RECONNECT_MIN_MS;
  const stallJitterMs = opts.stall?.jitterMs ?? Math.floor(Math.random() * STALL_JITTER_MS);
  /**
   * The file-event control channel (Sync v2 Increment 2), when the hub
   * advertises one. Null on a journal-less hub, in a cell (the child holds it
   * there), and whenever `linkedHub.fileEvents` is false.
   */
  let fileEventsCtl: import('./ctl-provider.ts').CtlProvider | null = null;
  /** Rebuilds the control channel with the options it was first built with —
   *  the desktop park closes it and brings it back. */
  let makeFileEventsCtl: (() => import('./ctl-provider.ts').CtlProvider) | null = null;
  /**
   * THE DESKTOP PARK (`sync/park.ts`). An idle desktop closes its sockets and
   * its poll so the cloud cell sleeps through its own `sleepAfter`, and comes
   * back on the next local change, click, or a change somebody else made.
   * `parkedNow` is the one flag every lane checks; `parkDispatch` is armed by
   * `start()` only where parking is possible.
   */
  let parkedNow = false;
  /** When the file plane last delivered something — `fileLaneBusy`'s clock. */
  let lastFileProgressAt = 0;
  let parkDispatch: ((event: ParkEvent) => void) | null = null;
  let parkTimer: ReturnType<typeof setInterval> | null = null;
  let parkProbe: AbortController | null = null;
  let parkUiUnsub: (() => void) | null = null;
  const parkClock = opts.park?.now ?? (() => Date.now());
  /** A local edit, a doc update, a click: news for the park machine. */
  let lastActivitySource = 'start';
  const noteParkActivity = (type: 'localEdit' | 'uiActivity', source: string): void => {
    if (!parkDispatch) return;
    lastActivitySource = source;
    parkDispatch({ type, now: parkClock() });
  };
  /**
   * Cancels the boot-time capability probe. A `stop()` that leaves a `/health`
   * fetch in flight is a timer keeping a dying process alive and a promise
   * landing in torn-down state — the class of thing that shows up as a flaky
   * suite long before it shows up as a bug.
   */
  let fileEventsProbe: AbortController | null = null;
  /** 2.0.5 — the hub did not answer the lane probe: ask again, never fall back. */
  let laneProbeTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * The Sync v2 file plane — ONE lane, both directions, one decision table.
   *
   * Null on a journal-less hub (the compat matrix keeps the v1 manifest pull
   * for those), and null when `linkedHub.syncFiles` is off. Built once the
   * capability probe answers, so a hub that cannot support it never sees a
   * request it does not understand.
   */
  let filePlane: import('./file-plane.ts').FilePlane | null = null;
  let fileLedger: import('./file-ledger.ts').FileLedger | null = null;
  /**
   * S8.19 — tells the hub "this Mac holds these" after a plane pass: the journal file plane never
   * probes, so without it no hub would ever learn a holder (decision v2-S8.19-plane-feeds-presence).
   * Built with the plane; never in a cell (a cell IS the hub).
   */
  let heldReporter: ReturnType<typeof createHeldReporter> | null = null;
  /** Issue #207 (7b) — Delete on the hub too / Keep on the hub, for the held local deletes. */
  let heldDeletesControl: HeldDeletesControl | null = null;
  /** #167 T5.3 — Adopt as code: the owner's answer to a file the hub holds back. */
  let adoptHeldControl: AdoptHeldControl | null = null;
  /** Cumulative files sent up this boot — the doručenka's push half. */
  let filePushed = 0;
  /** Debounce for a plane pass triggered by a local write. */
  let filePassTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * The HONESTY COUNTER. Pokes received this run, beside the polls that found
   * work anyway. Relaxing the 20 s poll to 60 s is gated on this proving the
   * channel is not silently missing events in dogfood (DDR-226 §10) — a
   * number, not a feeling, and deliberately reported rather than assumed.
   */
  let pokesSeen = 0;
  /** Assigned by `start()`; the seam `pullRemoteNow()` and tests reach. */
  let remotePull: (() => Promise<void>) | null = null;
  let codeConsentUnwatch: (() => void) | null = null;
  let documentDiscovery: ReturnType<typeof createDocumentDiscovery> | null = null;
  let documentDiscoveryUnsub: (() => void) | null = null;
  /**
   * Run a file-plane pass shortly, coalesced.
   *
   * THE PUSH HALF'S TRIGGER. A local write does not upload anything by itself
   * any more: it invalidates the stat cache for that path and asks for a pass,
   * and the pass decides — push, pull, conflict or nothing — through the same
   * table every other trigger uses. That is the difference from the fast lane
   * it replaces, which had its own idea of what a change meant and needed a
   * probe-guard to keep from re-uploading what the pull had just written.
   */
  function schedulePlanePass(): void {
    if (stopped || filePassTimer !== null) return;
    filePassTimer = setTimeout(() => {
      filePassTimer = null;
      void runPlanePass();
    }, FILE_PASS_DEBOUNCE_MS);
    filePassTimer.unref?.();
  }
  /**
   * The ONE way a pass runs — issue #109.
   *
   * There were two entry points (this debounce and the 20 s poll) and no
   * mutual exclusion between them, so a busy file-event channel could start a
   * pass every 400 ms and overlap it with the poll's. Each pass is up to
   * `MAX_REQUESTS_PER_PASS` requests against a hub that meters per minute, so
   * the client's own ceiling was an order of magnitude above the server's and
   * it manufactured the rate limit it then failed on.
   *
   * A pass in flight absorbs the request (the running pass reads the same
   * disk and the same cursor, so a second one would decide the identical
   * work), and passes are floored `MIN_PASS_INTERVAL_MS` apart.
   */
  let planePassInFlight = false;
  /**
   * News that arrived WHILE a pass ran. The running pass may already have read
   * the disk and the hub's listing, so it cannot carry a file written — or a
   * row a poke announced — after that point; absorbing the request silently
   * parked such a file until the next 20 s tick (plan T17/L03: a new image
   * took 15–20 s to reach a teammate while an edit took one). One more pass,
   * floored like any other, answers it.
   */
  let planePassAgain = false;
  let lastPlanePassAt = 0;
  let planePassWaiter: Promise<void> | null = null;
  let lastPlaneResult: import('./file-plane.ts').FilePlaneResult | null = null;
  async function runPlanePass(opts?: { floor?: boolean }): Promise<void> {
    // Captured, not re-read: `stop()` clears `filePlane`, and a pass that has
    // already decided to run must not dereference the field it was cleared to.
    const lane = filePlane;
    // Parked: no journal reads. A local change unparks first (`fs:any`), and
    // the unpark runs a full pass of its own.
    if (stopped || !lane || parkedNow) return;
    // A pass already running IS this pass: it reads the same disk and the same
    // cursor, so the caller waits for its answer rather than racing it. The
    // poll's `await` therefore still means "a pass has happened".
    if (planePassInFlight) {
      planePassAgain = true;
      return await (planePassWaiter ?? Promise.resolve());
    }
    const since = Date.now() - lastPlanePassAt;
    // The floor governs POKES. The 20 s poll and the explicit `pullRemoteNow`
    // seam are already bounded by their own callers, and silently deferring a
    // caller that awaited a pass would be its own lie.
    if (opts?.floor !== false && since < MIN_PASS_INTERVAL_MS) {
      // Not dropped — deferred. A poke that arrives inside the floor still has
      // news, and losing it means a local edit waits for the next 20 s tick.
      schedulePlanePassAfter(MIN_PASS_INTERVAL_MS - since);
      return;
    }
    planePassInFlight = true;
    lastPlanePassAt = Date.now();
    const run = (async () => {
      try {
        const r = await lane.reconcile();
        lastPlaneResult = r;
        planeResultSink?.(r);
        // ISSUE #204 — WHILE WORK REMAINS, THE NEXT PASS STARTS NOW. A pass that stopped on a count
        // ceiling (or skipped a file still inside a short backoff) used to sit out the rest of the
        // 20 s tick, and on a 5 041-file first sync that idle time was a large share of 1.5 h. Only
        // a HEALTHY capped pass follows up at once — one that moved files and met no wall — so a
        // pass whose requests all failed can never become a tight loop (issue #109); a byte-budget
        // stop keeps the tick, so the 2 GiB pass ceiling (DDR-226 F6) stays a per-tick bound.
        const followUp = planeFollowUpMs(r);
        if (followUp === 0) planePassAgain = true;
        else if (followUp !== null) schedulePlanePassAfter(followUp);
        // S8.19 — the held set rides AFTER the pass (the plane now has a picture of the disk);
        // single-flight, floored, never throws, and never awaited by the pass's waiters.
        if (!cellPairing) void heldReporter?.afterPass();
      } catch (err) {
        console.error('[sync/files] pass failed:', err);
      } finally {
        planePassInFlight = false;
        planePassWaiter = null;
        if (planePassAgain) {
          planePassAgain = false;
          schedulePlanePass();
        }
      }
    })();
    planePassWaiter = run;
    await run;
  }
  /** Issue #204 — when the next pass should run without waiting for the tick (see `runPlanePass`). */
  const planeFollowUpMs = (r: import('./file-plane.ts').FilePlaneResult): number | null =>
    followUpDelayMs(r, { pollMs: REMOTE_POLL_MS, floorMs: MIN_PASS_INTERVAL_MS });
  /** Re-arm the debounce timer at a specific delay (the floor's deferral). */
  function schedulePlanePassAfter(ms: number): void {
    if (stopped || filePassTimer !== null) return;
    filePassTimer = setTimeout(() => {
      filePassTimer = null;
      void runPlanePass();
    }, ms);
    filePassTimer.unref?.();
  }
  /** Assigned by `start()` so a pass reports into the same status the poll does. */
  let planeResultSink: ((r: import('./file-plane.ts').FilePlaneResult) => void) | null = null;

  /**
   * Ask for an off-schedule remote poll, coalesced.
   *
   * Reachable before `start()` finishes wiring `remotePull` (the monitor is
   * built first and can emit during boot), so it is a no-op until there is
   * something to call — the boot pull has just run at that point anyway.
   */
  let remotePollSoonTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the last poke-driven pass actually started. */
  let lastPokePassAt = 0;
  /** Pokes refused by the cooldown since the last one that ran. */
  let pokesThrottled = 0;

  /**
   * @param opts.cooled  apply the anti-spam floor. True for hub-driven pokes
   *                     AND reconnect-driven passes (F-12 — a churned socket
   *                     is hub-controlled too; a genuine one-off reconnect
   *                     still runs immediately because nothing poked
   *                     recently); false only for boot.
   */
  function pollRemoteSoon(opts: { cooled?: boolean } = {}): void {
    if (stopped || parkedNow || remotePollSoonTimer !== null) return;
    // ACCEPTED REVISIONS: a poke means "a revision was accepted", and the
    // canvas it created, moved or deleted — or the folder — must reach this
    // peer now, not on the next 20 s tick. Still bounded (one pass per
    // second, with a trailing pass so the last poke of a burst is honoured),
    // so a hub that pokes in a loop costs one cheap request a second.
    if (opts.cooled && acceptedOn()) {
      const since = Date.now() - lastPokePassAt;
      const wait = Math.max(ACCEPTED_POKE_DELAY_MS, ACCEPTED_POKE_COOLDOWN_MS - since);
      remotePollSoonTimer = setTimeout(() => {
        remotePollSoonTimer = null;
        if (stopped) return;
        lastPokePassAt = Date.now();
        void remotePull?.().catch(() => {});
      }, wait);
      remotePollSoonTimer.unref?.();
      return;
    }
    if (opts.cooled) {
      const since = Date.now() - lastPokePassAt;
      if (since < POKE_COOLDOWN_MS) {
        // Folded into the scheduled tick rather than dropped: the poll
        // underneath is still the reconciler, so a throttled poke costs
        // latency and never correctness.
        pokesThrottled += 1;
        return;
      }
    }
    remotePollSoonTimer = setTimeout(() => {
      remotePollSoonTimer = null;
      if (stopped) return;
      if (opts.cooled) {
        lastPokePassAt = Date.now();
        if (pokesThrottled > 0) {
          console.warn(
            `[sync/ctl] ${pokesThrottled} poke(s) folded into this pass — the hub is poking faster than once per ${POKE_COOLDOWN_MS / 1000}s.`
          );
          pokesThrottled = 0;
        }
      }
      void remotePull?.().catch(() => {
        /* the scheduled poll retries — a missed opportunistic one is not news */
      });
    }, REMOTE_POLL_SOON_MS);
    remotePollSoonTimer.unref?.();
  }
  /** Every slug this run brought down, so the panel's "came down from the
   *  project" list accumulates instead of being replaced by the latest batch. */
  const everPulled = new Set<string>();

  /**
   * Every slug the PROJECT has deleted, as this run has learned it.
   *
   * The hub drops its `documents` row best-effort while the tombstone is the
   * durable part, so a deleted canvas can still appear in one more listing. This
   * set is what stops the pull lane from treating that listing as an invitation
   * to write the canvas back — the resurrection, arrived at from the other side.
   */
  const tombstoned = new Set<string>();

  /**
   * The LIVE descriptor set, by slug.
   *
   * `start()`'s `canvases` array is the BOOT set and stops being the truth the
   * moment a canvas is adopted or released. The DDR-054 §3 F3 untrusted markers
   * must describe what is actually attached — a marker naming a canvas that
   * left, or silently omitting one that arrived, is the control pointing at a
   * phantom. Descriptors are held BY REFERENCE: `relocatePulled` mutates them in
   * place, and the map must see that.
   */
  const descriptors = new Map<string, CanvasDescriptor>();

  /** Warnings already emitted, so a per-poll refusal is said once, not forever. */
  const warnedOnce = new Set<string>();
  function warnOnce(key: string, message: string): void {
    if (warnedOnce.has(key)) return;
    warnedOnce.add(key);
    console.warn(message);
  }

  /**
   * May a HUB-AUTHORED body of this shape be written to this disk at all?
   *
   * The local lane has asked this since 9.1-B: `scanCanvases` admits a `.tsx`
   * only when the cross-origin sandbox is active AND the project has not opted
   * out (`walk` → `resolveSyncable`; DDR-060 couples the two, DDR-079 sets the
   * default). The PULL lane never asked it — so a peer running with the sandbox
   * off, or with `linkedHub.syncTsx: false` set precisely to keep hub `.tsx` off
   * this machine, still received hub-authored `.tsx` bodies and rendered them.
   * With the sandbox off that render is on the MAIN origin, which is the exact
   * execution the coupling exists to prevent.
   *
   * The gap predates continuous discovery — it was reachable once per connect —
   * but a lane that re-asks every 20 s makes "the opt-out holds for a moment"
   * indistinguishable from "the opt-out does nothing".
   */
  function admitPulledBody(slug: string, bodyAbs: string): boolean {
    if (!bodyAbs.toLowerCase().endsWith('.tsx')) return true;
    const splitActive = !!ctx.canvasOrigin;
    const projectSyncTsx = linkedHub.syncTsx !== false;
    if (splitActive && projectSyncTsx) return true;
    warnOnce(
      `pull-tsx-refused:${splitActive ? 'opt-out' : 'sandbox-off'}`,
      `[sync] refusing hub-authored .tsx canvases (first: ${slug}) — ` +
        (splitActive
          ? 'this project set linkedHub.syncTsx: false.'
          : 'the cross-origin sandbox is off (MAUDE_CANVAS_ORIGIN_SPLIT=0), and TSX sync with it — DDR-060.') +
        ' The same gate the local scan applies, now applied to what the hub sends.'
    );
    return false;
  }

  /**
   * Give up ONE canvas — the inverse of `attachOne`.
   *
   * Order is deliberate and is NOT `stop()`'s order. `stop()` unpins before it
   * flushes because the whole process is going away and the rooms are being
   * torn down anyway; here the room OUTLIVES the release, so the doc→file
   * projection must flush FIRST and the pin is dropped last. Unpinning early
   * would hand the room to the last-browser-leaves drop while the projector was
   * still writing through it.
   *
   * The shared WebSocket is deliberately untouched: it belongs to the runtime,
   * not to a canvas, and the next adopt will need it. Only `stop()` disposes it.
   */
  /**
   * Slugs THIS process is retiring via `retireForMove` right now. The
   * retirement watcher below fires on every doc update — including our own
   * stamp — and its job on a PASSIVE peer (quarantine the stale local file)
   * would destroy the very file `moveCanvas` is about to rename here.
   */
  const movingLocally = new Set<string>();
  /** Retirements already being handled, so the per-update watcher fires once. */
  const retiring = new Set<string>();
  /**
   * Documents this runtime has SEEN retired. The hub goes on listing a retired
   * document (nothing deletes docs until Increment 6), so without this memory
   * the remote pull re-fetched the same retired docs every poll — connect,
   * learn the fact, release, repeat — an infinite churn that saturated the
   * membership queue, held every LIVE document in `pending` forever, and
   * showed up to the user as "HUB SYNC stalled" with annotations not crossing.
   */
  const retiredDocs = new Set<string>();

  /**
   * The stale local copies a retirement left in place, keyed slug → the body's
   * size and mtime when it was let go.
   *
   * When a retired document's new path never appears, the old file stays on
   * disk (a recoverable ghost beats a lost canvas). The discovery rescan then
   * found a canvas on disk with no provider and adopted it again — whose
   * handshake read the same retirement, released it, and waited out the same
   * missing path, on every rescan for as long as the process ran: a full
   * document transfer each time, for a file nobody touched. The rescan skips a
   * copy whose body is unchanged since it was let go; an edit to it, or a new
   * file at the path, changes the stamp and is adopted as usual.
   */
  const retiredCopies = new Map<string, string>();
  const bodyStamp = (abs: string | undefined): string | null => {
    if (!abs) return null;
    try {
      const st = statSync(abs);
      return `${st.size}:${st.mtimeMs}`;
    } catch {
      return null;
    }
  };

  /**
   * What the hub's last listing said each document HOLDS, in bytes.
   *
   * The one fact that separates "this canvas is mine and the hub has never
   * heard of it" from "this canvas is the hub's, already written to my disk by
   * something else". On a cell BOTH are true of a brand-new file: the hub's
   * workspace agent projects every document onto the checkout, and the studio
   * child then scans that checkout and finds a canvas it has no descriptor for.
   * Seeding the doc from it is the DDR-102 F1 collision — two machines each
   * clear-and-rebuild their own replica, and the merge CONCATENATES the two
   * runs, so the body arrives doubled (two `export default`s, `0 ARTBOARDS`)
   * on every peer. Consulted by the adopt guard in `migrateSeed`.
   */
  let hubDocIndex: ReadonlyMap<string, number> = new Map<string, number>();
  /** S11.4 — the last listing of this boot, null until the hub has answered once. */
  let lastListingDocs: readonly HubDocRow[] | null = null;

  /**
   * Slugs whose refusal has already asked for a rescan. Once per slug per
   * process — see `nudgeRescanFor`, which fires on a REPEATING poll.
   */
  const rescanNudged = new Set<string>();

  /**
   * Slugs whose pull this runtime has refused. `retiredDocs` exists to stop a
   * hub-listed document being re-fetched forever; a REFUSED one needs the same
   * memo. Without it `releaseOne` drops the descriptor, the next poll sees the
   * document as hub-only again, and every 20 s buys a full handshake plus a Y
   * state transfer that ends in the same refusal — the churn shape that named
   * `retiredDocs` in the first place, on a lane whose own comment says volume
   * is a security property. Bounded like the sets beside it.
   *
   * Keyed slug → the path that blocked it, because the refusal is not forever:
   * `admitPullTarget` refuses on a file that EXISTS, and a user may delete it.
   * Re-checking that one path costs a `statSync`; re-checking by handshake costs
   * a document transfer. So the memo is dropped the moment its reason is gone.
   */
  const refusedPulls = new Map<string, string>();

  /** Distinct hub-invented names are not a budget this process pays forever. */
  const NUDGE_MEMO_CAP = 512;

  /**
   * The hub is advertising a document we are not syncing, and there is a file
   * in the way. Ask the scan.
   *
   * On a cell this is the ordinary case, not an edge one: the hub's workspace
   * agent projects every document onto the checkout, so a canvas created on
   * another machine arrives as a FILE this process never wrote. The chain that
   * is supposed to notice — `fs:any` → `canvas-list-watch` → rescan — is driven
   * by `fs.watch` on a desktop and by the ctl healer in a container, and the
   * healer announces JOURNAL rows. A canvas body is not journaled (it is Plane
   * A), so in a container nothing announced it and the child never adopted it:
   * the canvas showed up in the tree, and an edit made to it in the cloud was
   * silently reverted by the hub's next projection, because no provider on this
   * side was carrying the change up.
   *
   * The refusal itself is the signal — it means "a file is already there" — and
   * `scanCanvases` is the authority on whether that file belongs in the sync
   * set (`syncable: false` and the sandbox gate are ITS rules, so a genuinely
   * opted-out canvas stays out and simply refuses again next poll).
   */
  const nudgeRescanFor = (slug: string): void => {
    if (rescanNudged.has(slug) || rescanNudged.size >= NUDGE_MEMO_CAP) return;
    rescanNudged.add(slug);
    discoveryRescan?.schedule();
  };

  /**
   * Record one listing's byte counts, keyed by the FULL document name.
   *
   * NOT by slug. `slugFromDocName` strips `ws/<workspace>/<branch>/`, and this
   * map answers "does the hub hold MY document" — so a flattened key makes a
   * `hero` on `main` answer for a DIFFERENT peer's `hero` on `feat/x`, which
   * defers that peer's seed forever while logging that state is on its way.
   * Nothing would be coming. A peer token is commonly `scope: '*'`, so one
   * listing spans every namespace on the hub and no hostile hub is required —
   * one member creating a same-named canvas on another branch is enough.
   * `diffRemoteDocs`, twelve lines below, compares namespaced names for exactly
   * this reason; one input must not have two key spaces.
   *
   * A FAILED listing leaves the previous answer standing rather than clearing
   * it: an empty map means "the hub holds nothing", which re-opens the DDR-102
   * F1 doubling this guard exists to close — and it would be re-opened by the
   * party the guard defends against simply refusing to answer.
   */
  const noteHubListing = (docs: readonly HubDocRow[] | null): void => {
    if (docs === null) return;
    hubDocIndex = indexHubDocs(docs);
    // S11.4 — the same listing, kept for the availability read model (sync/availability.ts).
    // Same rule as the index above: a failed listing never clears it.
    lastListingDocs = docs.filter((d) => typeof d?.name === 'string' && d.name);
  };

  /**
   * A retired document arrived (another machine moved this canvas): release
   * the canvas and QUARANTINE the stale local copy into `_trash/` — never
   * unlink, the DDR-102 recoverability spine. Safe against a plain deletion
   * ambiguity because `movedTo` is an explicit statement that the content
   * lives on at the new path (see codec stampMovedTo).
   */
  async function onRetirementSeen(slug: string): Promise<void> {
    const desc = descriptors.get(slug);
    const provider = providers.get(slug);
    const movedTo = provider ? movedToFromDoc(provider.document) : null;
    await releaseOne(slug, { gone: true });
    if (!desc) return;
    // HOLD until the canvas provably lives at its new path — parking the old
    // copy while the new document is still materialising would leave a window
    // with NO visible copy at all, and on a cell (where this process shares
    // the checkout with the hub) it can even race the mover's own rename.
    // The doc guards already made the old file write-inert, so waiting costs
    // nothing but tidiness. If the new path never shows up, the stale file
    // stays — a recoverable ghost beats a lost canvas.
    if (movedTo) {
      const norm = movedTo.replace(/\\/g, '/');
      const newAbs = path.resolve(ctx.paths.designRoot, norm);
      const contained =
        newAbs === ctx.paths.designRoot || newAbs.startsWith(ctx.paths.designRoot + path.sep);
      // The old body stays on disk from here on unless it is parked below:
      // remember it, so the next rescan does not adopt it straight back.
      if (!(desc.html && path.resolve(desc.html) === newAbs)) {
        const stamp = bodyStamp(desc.html);
        if (stamp !== null && retiredCopies.size < NUDGE_MEMO_CAP) retiredCopies.set(slug, stamp);
      }
      if (!contained) return; // hostile path — never act on it
      // A DOCUMENT THAT MOVED TO WHERE IT ALREADY IS DID NOT MOVE.
      //
      // `retireForMove` stamps the OLD slug's doc, and the moved file is then
      // adopted under the NEW slug — whose doc carries the same `movedTo`, now
      // pointing at its own path. Without this guard the receiver reads that as
      // "this canvas moved elsewhere", waits for the destination (it exists —
      // it IS the destination), and parks the file it just created. The canvas
      // vanishes from the UI on the very machine that moved it, on both sides,
      // and the trash entry is named after the NEW slug — which is what makes
      // the logs read as a delivery failure rather than as self-deletion.
      if (desc.html && path.resolve(desc.html) === newAbs) return;
      const deadline = Date.now() + 60_000;
      while (!existsSync(newAbs) && Date.now() < deadline && !stopped) {
        await new Promise((r) => setTimeout(r, 1_000));
      }
      if (!existsSync(newAbs)) {
        console.warn(
          `[sync/${slug}] retired document's new path never appeared (${norm}) — keeping the old copy in place.`
        );
        return;
      }
    }
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const trashDir = path.join(ctx.paths.designRoot, '_trash', `${stamp}__moved-${slug}`);
      let any = false;
      for (const abs of [desc.html, desc.meta, desc.css, desc.annotations]) {
        if (!abs || !existsSync(abs)) continue;
        if (!any) mkdirSync(trashDir, { recursive: true });
        any = true;
        renameSync(abs, path.join(trashDir, path.basename(abs)));
      }
      if (any) {
        console.log(
          `[sync/${slug}] canvas was moved on another machine — stale local copy parked in _trash/ (recoverable).`
        );
      }
      // The destination is materialized and the old body is gone. Receivers
      // need the semantic move to retarget their open canvas, even if a local
      // watcher already noticed the two filesystem changes.
      if (movedTo && !existsSync(desc.html)) {
        ctx.bus.emit('canvas-list-update', {
          action: 'moved',
          fromRel: path.relative(ctx.paths.designRoot, desc.html).split(path.sep).join('/'),
          rel: movedTo.replace(/\\/g, '/'),
          fromSlug: slug,
        });
      }
    } catch (err) {
      // Quarantine is best-effort: the doc guards already made the file
      // write-inert, so a failed park costs tidiness, not correctness.
      console.warn(`[sync/${slug}] could not park the pre-move copy:`, err);
    }
  }

  /** Watch one provider's doc for a retirement stamp arriving off the wire. */
  function watchForRetirement(slug: string, doc: Y.Doc): void {
    const onUpdate = () => {
      if (retiring.has(slug) || movingLocally.has(slug)) return;
      if (movedToFromDoc(doc) === null) return;
      retiredDocs.add(slug);
      retiring.add(slug);
      doc.off('update', onUpdate);
      void onRetirementSeen(slug).finally(() => retiring.delete(slug));
    };
    doc.on('update', onUpdate);
    noteDetach(statusDetaches, slug, () => doc.off('update', onUpdate));
  }

  /**
   * `gone` — the canvas LEFT the project (deleted here or in the project, moved
   * away on another machine), as opposed to being let go of while it still
   * lives (a `syncable: false` sidecar, a refused pull, a local move). A gone
   * canvas's collab room is discarded with its cache (fix/205): its Y.Doc is
   * the deleted lineage, and the hub has dropped its own copy, so a canvas
   * re-created at the same slug that re-attached to it merged the hub's new
   * body onto the old one — the body doubled and receivers refused it as
   * invalid source.
   */
  async function releaseOne(slug: string, how: { gone?: boolean } = {}): Promise<boolean> {
    const known = agents.has(slug) || projections.has(slug) || providers.has(slug);
    if (!known) return false;
    runDetaches(awarenessDetaches, slug);
    runDetaches(statusDetaches, slug);
    const agent = agents.get(slug);
    if (agent) {
      try {
        await agent.flush();
        agent.stop();
      } catch {
        /* best-effort */
      }
      agents.delete(slug);
    }
    const projection = projections.get(slug);
    if (projection) {
      try {
        await projection.flush();
        projection.stop();
      } catch {
        /* best-effort */
      }
      projections.delete(slug);
    }
    const provider = providers.get(slug);
    if (provider) {
      try {
        provider.destroy();
      } catch {
        /* best-effort */
      }
      providers.delete(slug);
    }
    if (pinnedSlugs.delete(slug)) {
      try {
        opts.registry?.unpin?.(slug);
      } catch {
        /* best-effort */
      }
    }
    if (how.gone) {
      try {
        await opts.registry?.discard?.(slug, { forgetCache: true });
      } catch {
        /* best-effort — attachCanvas discards a leftover room too */
      }
    }
    descriptors.delete(slug);
    // Drop the row too — a released canvas that stayed `pending` in the status
    // payload would be a permanent "still syncing" the user can never clear.
    monitor?.forgetDoc(slug);
    rejectedPermanent.delete(slug);
    rejectedTransient.delete(slug);
    transientStrikes.delete(slug);
    owedSetups.delete(slug);
    rejectedReasons.delete(slug);
    return true;
  }

  /**
   * The move protocol's sending half — see the SyncRuntime interface doc.
   *
   * Ordering is the whole design: stamp FIRST (through the live provider, so
   * the hub and every peer receive the statement), give the socket a moment to
   * actually send it, THEN release. Releasing first would destroy the provider
   * with the stamp still in its outbox, and the old document would live on as
   * if the move never happened — which is exactly the resurrection bug.
   */
  async function retireForMove(fromSlug: string, toRel: string): Promise<boolean> {
    const provider = providers.get(fromSlug);
    if (!provider) return false;
    if (acceptedOn() && acceptedLink) {
      // The move is a PROJECT action: the hub retires the old document (with
      // the same `movedTo` stamp receivers already follow) and opens the new
      // one with the same content. Answered or queued, the local rename then
      // proceeds; a refusal (path taken, outside every group) keeps it.
      movingLocally.add(fromSlug);
      try {
        if (!coveredByFolderAction.delete(fromSlug)) {
          const r = await acceptedLink.moveDoc(fromSlug, toRel);
          if (r.status === 'rejected') {
            console.warn(`[sync/${fromSlug}] the project did not accept the move (${r.code})`);
            return false;
          }
        }
        retiredDocs.add(fromSlug);
        await releaseOne(fromSlug);
        console.log(`[sync/${fromSlug}] moved in the project → ${toRel}`);
        return true;
      } finally {
        movingLocally.delete(fromSlug);
      }
    }
    movingLocally.add(fromSlug);
    try {
      stampMovedTo(provider.document, toRel, ORIGINS.DISK_PROJECTION);
      // Best-effort delivery wait. Hocuspocus exposes no per-update ack; an
      // unsynced-changes probe where available, a short grace where not. A
      // stamp that misses this window still lands via the hub's own store of
      // the doc IF any other peer holds it — and if none does, the old doc
      // has no audience to resurrect for.
      const p = provider as unknown as { hasUnsyncedChanges?: boolean };
      const deadline = Date.now() + 1_500;
      while (p.hasUnsyncedChanges === true && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      if (typeof p.hasUnsyncedChanges !== 'boolean') {
        await new Promise((r) => setTimeout(r, 400));
      }
      retiredDocs.add(fromSlug);
      await releaseOne(fromSlug);
      console.log(`[sync/${fromSlug}] retired for move → ${toRel}`);
      return true;
    } finally {
      movingLocally.delete(fromSlug);
    }
  }

  // ---- project folders (accepted revisions) --------------------------------
  //
  // A folder is a manifest entry, so an EMPTY folder a peer created exists in
  // the project and appears here — no placeholder canvas. The hub is
  // untrusted (DDR-054): every path is re-checked against the declared canvas
  // groups and the real design root before a directory is made, and removal
  // only ever takes a folder that holds nothing but its `.gitkeep`.
  const projectDirsFile = path.join(ctx.paths.designRoot, '_state', 'project-dirs.json');
  try {
    const saved = JSON.parse(readFileSync(projectDirsFile, 'utf8')) as unknown;
    if (Array.isArray(saved))
      for (const d of saved) if (typeof d === 'string') knownProjectDirs.add(d);
  } catch {
    /* first run — nothing materialized yet */
  }
  const saveProjectDirs = (): void => {
    try {
      mkdirSync(path.dirname(projectDirsFile), { recursive: true });
      writeFileSync(projectDirsFile, JSON.stringify([...knownProjectDirs].sort()));
    } catch {
      /* best-effort — a lost file only delays one removal */
    }
  };
  const projectDirAbs = (rel: string): string | null => {
    if (typeof rel !== 'string' || !rel || rel.length > 512) return null;
    const parts = rel.split('/');
    if (parts.length > 16) return null;
    for (const part of parts) {
      if (!part || part === '.' || part === '..' || part.startsWith('_') || part.startsWith('.'))
        return null;
      if (/[\\\0:*?"<>|]/.test(part) || part.length > 255) return null;
    }
    const groups = (ctx.cfg.canvasGroups ?? []).map((g) => g.path.replace(/^\/+|\/+$/g, ''));
    if (!groups.some((g) => g && (rel === g || rel.startsWith(`${g}/`)))) return null;
    const abs = path.resolve(ctx.paths.designRoot, ...parts);
    const root = path.resolve(ctx.paths.designRoot);
    if (!abs.startsWith(`${root}${path.sep}`)) return null;
    const real = realpathOfDeepestExisting(abs);
    const realRoot = realpathOfDeepestExisting(root);
    if (real !== realRoot && !real.startsWith(`${realRoot}${path.sep}`)) return null;
    return abs;
  };
  const designRelPosix = ctx.paths.designRel.replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
  /**
   * A folder the project removed or moved away is taken off this disk only
   * once it is empty — but the canvases inside leave AFTER the pull that
   * learned of the action (their moves and deletions land through their own
   * documents a beat later). Waiting for the next poke or 20 s tick left the
   * old folder in a teammate's tree for up to 20 s (plan T31/L02). So a
   * deferred removal asks for another pass shortly, a bounded number of times.
   */
  let dirsRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let dirsRetries = 0;
  const DIRS_RETRY_MS = 1_500;
  const DIRS_RETRY_MAX = 12;
  function retryDeferredDirs(): void {
    if (stopped || dirsRetryTimer !== null || dirsRetries >= DIRS_RETRY_MAX) return;
    dirsRetries += 1;
    dirsRetryTimer = setTimeout(() => {
      dirsRetryTimer = null;
      if (stopped || !acceptedOn()) return;
      if (documentDiscovery) documentDiscovery.schedule();
      else applyProjectDirs(acceptedLink?.manifest?.dirs ?? []);
    }, DIRS_RETRY_MS);
    dirsRetryTimer.unref?.();
  }
  function applyProjectDirs(dirs: readonly string[]): void {
    const next = new Set(dirs);
    let changed = false;
    let deferred = 0;
    for (const rel of next) {
      if (knownProjectDirs.has(rel)) continue;
      const abs = projectDirAbs(rel);
      if (!abs) continue;
      try {
        if (!existsSync(abs)) {
          mkdirSync(abs, { recursive: true });
          writeFileSync(path.join(abs, '.gitkeep'), '');
          ctx.bus.emit('canvas-list-update', {
            action: 'mkdir',
            dir: path.posix.join(designRelPosix, rel),
          });
        }
        knownProjectDirs.add(rel);
        changed = true;
      } catch (err) {
        console.warn(`[sync] could not create project folder ${rel}:`, err);
      }
    }
    // Deepest first, so a removed parent is attempted after its children.
    const gone = [...knownProjectDirs]
      .filter((d) => !next.has(d))
      .sort((a, b) => b.length - a.length);
    for (const rel of gone) {
      const abs = projectDirAbs(rel);
      if (abs && existsSync(abs)) {
        let entries: string[] = [];
        try {
          entries = readdirSync(abs).filter((e) => e !== '.DS_Store');
        } catch {
          continue;
        }
        // Canvases inside leave through their own deletion/move first; until
        // then the folder stays and a pass shortly tries again.
        if (entries.some((e) => e !== '.gitkeep')) {
          deferred += 1;
          continue;
        }
        try {
          for (const e of readdirSync(abs)) rmSync(path.join(abs, e), { force: true });
          rmdirSync(abs);
          ctx.bus.emit('canvas-list-update', {
            action: 'removed-folder',
            dir: path.posix.join(designRelPosix, rel),
          });
        } catch {
          continue;
        }
      }
      knownProjectDirs.delete(rel);
      changed = true;
    }
    if (changed) saveProjectDirs();
    if (deferred > 0) retryDeferredDirs();
    else dirsRetries = 0;
  }

  /**
   * The document listing is the hub's STORAGE view: a row appears after
   * Hocuspocus persists the document, seconds after it exists. Under accepted
   * revisions the manifest is the project's own statement of what exists, so a
   * canvas accepted a moment ago is pulled on the next poll, not the one after
   * its row is written.
   */
  /**
   * Where the PROJECT says a document lives, under accepted revisions — or
   * null when the project is not the authority (legacy mode, no bootstrap yet,
   * a retired entry, or a path it never recorded).
   *
   * A pulled canvas used to start at the slug-derived fallback
   * (`ui/surfaceboards-peer.tsx`) and wait for its document's own path to
   * correct it after the handshake. A fresh copy that reached the handshake
   * before that path was readable kept the fallback, and on a case-insensitive
   * disk the lowercase file then sat beside nothing and matched nothing on its
   * peers (surface run 2026-09-16, L24 final parity). The manifest already
   * knows the answer before anything is fetched.
   */
  const manifestPathFor = (docName: string, slug?: string): string | null => {
    if (!acceptedOn()) return null;
    // By slug when there is one: the listing and the runtime name the same
    // document in more than one spelling (`ui-x`, `ws/<w>/<b>/ui-x`).
    const key = slug ?? slugFromDocName(docName);
    const entry = acceptedLink?.manifest?.docs.find(
      (d) => !d.retired && (d.doc === docName || slugFromDocName(d.doc) === key)
    );
    return typeof entry?.path === 'string' && entry.path.length > 0 ? entry.path : null;
  };

  function withAcceptedDocs(
    listing: Awaited<ReturnType<typeof fetchRemoteListing>>
  ): Awaited<ReturnType<typeof fetchRemoteListing>> {
    const manifest = acceptedOn() ? acceptedLink?.manifest : null;
    if (!manifest) return listing;
    // An open Yjs room is not necessarily an accepted canvas. Its author can
    // connect before doc.create commits; pulling that empty room would lock
    // the receiver onto a lossy slug-derived path before the real path arrives.
    // The accepted manifest alone names live canvases, including successors
    // of retired documents whose transport rows may still linger — and a
    // legacy tombstone for a name the manifest lists live no longer buries it
    // (see `acceptedListing`).
    return { ...(listing ?? {}), ...acceptedListing(listing, manifest.docs) };
  }

  /**
   * Re-ask the save mode, and hand every held write back to its projection —
   * as a proposal when the project turned out to be in transactions mode, as
   * an ordinary import when the connection simply became writable.
   */
  let modeRefresh: Promise<void> | null = null;
  function refreshAcceptedMode(): Promise<void> {
    if (!acceptedLink) return Promise.resolve();
    if (modeRefresh) return modeRefresh;
    modeRefresh = acceptedLink
      .refresh()
      .then(() => {
        if (acceptedOn()) applyProjectDirs(acceptedLink.manifest?.dirs ?? []);
        for (const p of projections.values()) p.retryDeferred();
      })
      .finally(() => {
        modeRefresh = null;
      });
    return modeRefresh;
  }

  /**
   * A folder the Maude UI made on this machine (it carries the `.gitkeep`
   * `createFolder` writes) that the project does not list yet — made while
   * the project was legacy, or while this machine was offline. It joins the
   * project as ONE action at cold start. Only additive: a folder the manifest
   * lists and this disk lacks is never proposed as a deletion from here.
   */
  let folderProposal: Promise<void> | null = null;
  let folderProposalAgain = false;
  function proposeLocalFolders(): void {
    if (!acceptedLink) return;
    // One proposal at a time: a second walk while the first is unanswered
    // would offer the same folders twice.
    if (folderProposal) {
      folderProposalAgain = true;
      return;
    }
    const listed = new Set([...(acceptedLink.manifest?.dirs ?? []), ...knownProjectDirs]);
    const found: string[] = [];
    const walk = (abs: string, rel: string, depth: number) => {
      if (depth > 16 || found.length >= 200) return;
      let entries: import('node:fs').Dirent[];
      try {
        entries = readdirSync(abs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('_') || e.name.startsWith('.')) continue;
        const childRel = `${rel}/${e.name}`;
        const childAbs = path.join(abs, e.name);
        if (
          !listed.has(childRel) &&
          existsSync(path.join(childAbs, '.gitkeep')) &&
          projectDirAbs(childRel)
        ) {
          found.push(childRel);
        }
        walk(childAbs, childRel, depth + 1);
      }
    };
    for (const g of ctx.cfg.canvasGroups ?? []) {
      const rel = g.path.replace(/^\/+|\/+$/g, '');
      if (rel) walk(path.join(ctx.paths.designRoot, ...rel.split('/')), rel, 1);
    }
    if (found.length === 0) return;
    folderProposal = acceptedLink
      .dirsCreate(found)
      .then((r) => {
        if (r.status === 'accepted') {
          for (const d of found) knownProjectDirs.add(d);
          saveProjectDirs();
          console.log(`[sync] added ${found.length} local folder(s) to the project.`);
        }
      })
      .catch(() => {
        /* the next folder event or cold start offers them again */
      })
      .finally(() => {
        folderProposal = null;
        if (folderProposalAgain) {
          folderProposalAgain = false;
          proposeLocalFolders();
        }
      });
  }

  /**
   * #230 — how long "Create folder" waits for the project's answer before the folder is made here and the
   * proposal keeps going on its own. A new folder only adds, so nothing is lost by not waiting: with the
   * project slow or asking this machine to slow down, the old 8 s wait was 8 s of "Creating…" per folder.
   * A healthy project answers well inside this, so a refusal (a taken name on a peer) is still said in
   * the dialog. Deleting and moving keep the long wait — those change what other people have.
   */
  const FOLDER_CREATE_WAIT_MS = 1_200;
  function proposeFolder(
    op:
      | { op: 'dir.create'; path: string }
      | { op: 'dir.delete'; path: string }
      | {
          op: 'dir.move';
          from: string;
          to: string;
        }
  ): Promise<{ status: 'accepted' | 'rejected'; code?: string; queued?: boolean }> | null {
    if (!acceptedOn() || !acceptedLink) return null;
    const root = op.op === 'dir.move' ? op.from : op.path;
    const covered: string[] = [];
    if (op.op !== 'dir.create') {
      for (const [slug, d] of descriptors) {
        const rel = path.relative(ctx.paths.designRoot, d.html).split(path.sep).join('/');
        if (rel === root || rel.startsWith(`${root}/`)) covered.push(slug);
      }
      for (const slug of covered) coveredByFolderAction.add(slug);
    }
    const answer =
      op.op === 'dir.create'
        ? acceptedLink.dirCreate(op.path, FOLDER_CREATE_WAIT_MS)
        : op.op === 'dir.delete'
          ? acceptedLink.dirDelete(op.path)
          : acceptedLink.dirMove(op.from, op.to);
    return answer.then((r) => {
      if (r.status === 'rejected') {
        for (const slug of covered) coveredByFolderAction.delete(slug);
        return r;
      }
      const under = (d: string) => d === root || d.startsWith(`${root}/`);
      if (op.op === 'dir.create') knownProjectDirs.add(op.path);
      else {
        for (const d of [...knownProjectDirs]) {
          if (!under(d)) continue;
          knownProjectDirs.delete(d);
          if (op.op === 'dir.move') knownProjectDirs.add(`${op.to}${d.slice(op.from.length)}`);
        }
        if (op.op === 'dir.move') knownProjectDirs.add(op.to);
      }
      saveProjectDirs();
      return r;
    });
  }

  async function start(): Promise<void> {
    if (started || stopped) return;
    started = true;

    // A NEW PROCESS MUST NOT SERVE THE OLD ONE'S VERDICT.
    //
    // `_sync.json` is a file, and `/_sync-status` returns whatever is in it.
    // The first honest snapshot of THIS run is not written until every provider
    // has been constructed — after a scan and a 6-second listing fetch — and
    // until then the endpoint, the CLI and the browser banner were all reading
    // the last run's counters as if they were current. That is how a live fleet
    // showed `0 synced · 73 rejected` for a process whose own log said
    // `76/76 synced` against a hub that was accepting the credential: the
    // rejections were real, and they were from a previous session.
    //
    // Per-document verdicts are NOT rehydratable — a verdict is about a
    // handshake this process has not made yet. So the file is reset to the
    // honest seed (`connecting`, nothing known) the moment the runtime starts.
    resetPersistedStatus(ctx, linkedHub.url);

    // Fix 4 (sync RCA 2026-08-10) — one-shot quarantine of the pre-fix-5 flat
    // fallback twins, BEFORE the scan: a flat twin that survived into the scan
    // would sync as its own document and re-seed the duplicate on every peer.
    // Skipped under cell pairing — a cell's checkout is the hub's to manage,
    // and quarantining there would dirty a tree the hub commits.
    if (!cellPairing) {
      migrateFlatFallback({
        designRoot: ctx.paths.designRoot,
        designRel: ctx.paths.designRel,
      });
      // DDR-242 — idempotent; also covers a runtime cycled after boot (a
      // project linked from the cloud panel) whose tree gained a v1 board.
      migrateAnnotationsV2({ designRoot: ctx.paths.designRoot });
    }

    const scan = opts.canvases
      ? { canvases: opts.canvases, tsxCount: 0 }
      : await scanCanvases(ctx, scanOpts());
    // DDR-064 pre-cutover A4 + A6 — two files must never share a document, and
    // the pinned set must be bounded. See `admitCanvases`.
    const localCanvases = admitCanvases(scan.canvases, useSharedDoc, {
      docNameOf: docNameFor,
      onCollisions: reportCollisions,
    });

    // PULL THE REST OF THE PROJECT DOWN.
    //
    // The scan above only sees this machine's disk, and Yjs cannot enumerate —
    // so before this, a document that existed only on the hub was invisible to
    // a peer forever. A desktop carrying 72 of a project's 75 canvases synced
    // 72, reported "72/72 synced", and was accurate about the wrong universe.
    // That is what "Open in Maude does nothing" was.
    //
    // A project you have access to is a project you get, in full and in both
    // directions. Hub-only documents become real local files (flat under the
    // design root — see `pullTargets` for why flat); local-only canvases go up
    // as they always did. Best-effort: an older hub without the listing route,
    // or an unreachable one, syncs exactly as before.
    // `token`, not the boot-time `resolvedToken`: silent renewal swaps the live
    // credential in place, so reading it at call time is what every other hub
    // call here does. Identical at boot; correct if start() ever re-runs after
    // a renewal (and it types, which `resolvedToken`'s `string | null` did not).
    const remoteListingRaw = await fetchRemoteListing(linkedHub.url, token);
    if (acceptedLink) {
      await acceptedLink.refresh();
      if (acceptedOn()) {
        console.log(
          '[sync] this project saves through accepted revisions — local changes are proposed, never written into the shared document.'
        );
        // Work a previous run left unanswered goes first, in creation order —
        // before any cold start can propose something built on top of it.
        // What each canvas's disk was last saved as, when that save was one of
        // these: the base its cold start judges the disk against.
        const own = new Map<string, string>();
        const drainFrom = Date.now();
        outboxDrained = acceptedLink.client
          .drainOutbox((result, operations) => {
            for (const o of operations) {
              if (o.op === 'doc.create' && typeof o.doc === 'string') {
                if (result.status === 'accepted') drainedCreates.add(o.doc);
                else drainedCreates.delete(o.doc);
              }
              const html =
                o.op === 'lane.replace' && o.lane === 'html'
                  ? o.content
                  : o.op === 'doc.create'
                    ? (o.lanes as Record<string, unknown> | undefined)?.html
                    : undefined;
              // #14 — the css twin's save is judged the same way (see accepted-cold-start.ts)
              const css =
                o.op === 'lane.replace' && o.lane === 'css'
                  ? o.content
                  : o.op === 'doc.create'
                    ? (o.lanes as Record<string, unknown> | undefined)?.css
                    : undefined;
              if (typeof o.doc === 'string' && typeof css === 'string') {
                if (result.status === 'accepted') drainedCss.set(o.doc, css);
                else drainedCss.delete(o.doc);
              }
              if (typeof o.doc !== 'string' || typeof html !== 'string') continue;
              if (result.status === 'accepted') own.set(o.doc, html);
              else own.delete(o.doc);
            }
          })
          .then((results) => {
            if (results.length)
              console.log(`[sync/tx] resent ${results.length} unanswered change(s).`);
            // S6.13b — every rename a previous run left has replayed by now.
            collisionRenamer?.sweep(drainFrom);
            return own;
          })
          .catch(() => own);
        applyProjectDirs(acceptedLink.manifest?.dirs ?? []);
        proposeLocalFolders();
      }
    }
    const remoteListing = withAcceptedDocs(remoteListingRaw);
    // BOOT LEARNS THE DELETIONS BEFORE IT PULLS ANYTHING. The peer-side apply
    // lives further down (it needs the live descriptor map), so this boot pass
    // only has to make sure the pull does not fetch a canvas the project has
    // deleted — the first poll then quarantines whatever is still on disk. Doing
    // it in the other order would materialise a deleted canvas on every launch
    // and delete it again seconds later, which is worse than the bug.
    for (const stone of remoteListing?.tombstones ?? []) {
      const slug = slugFromDocName(stone.name);
      if (slug) tombstoned.add(slug);
    }
    // #7 — a deletion made while no studio ran (an in-process `ds convert --restore`) is a
    // deletion too: the boot pull must not fetch it back; it is told below, once the outbound
    // lane is up (sync/pending-deletes.ts).
    const offlineDeletes = takePendingDeletes(ctx.paths.designRoot);
    for (const d of offlineDeletes) tombstoned.add(d.slug);
    noteHubListing(remoteListing?.documents ?? null);
    const remoteDiff = diffRemoteDocs(
      localCanvases.map((c) => docNameFor(c.slug)),
      remoteListing?.documents ?? null
    );
    // PROVISIONAL targets. The listing carries names and byte counts only — a
    // document's own `syncMeta.path` lives INSIDE it, so every target here is
    // the fallback, and each one is re-resolved in `handleSynced` once that
    // document has actually synced. See `relocatePulled` below.
    //
    // A FRESH LINK HAS DECLARED NOTHING. A design root with no canvases of its
    // own and no `config.json` is a folder somebody just pointed at a project.
    // `config.json` is not synced, so such a peer has only the DEFAULT groups
    // (`system`, `ui`) — and a project whose author calls their group `screens`
    // would have every single incoming path refused as out-of-group and land
    // flat and invisible. That is the empty-folder case, and it is the one this
    // whole change exists for.
    //
    // So on that one boot, an undeclared group is accepted (rules 1-7 are
    // untouched — a path still has to slug back to its own document), and the
    // groups actually seen are then WRITTEN into a config.json, additively. The
    // relaxation therefore applies once: the next boot has a config.
    // EMPTINESS IS A FACT ABOUT THE FOLDER, not about the scan. `scanCanvases`
    // walks only DECLARED groups and applies the syncable + sandbox gates, so a
    // project with real work in it scans to zero whenever `syncTsx:false`, the
    // sandbox is off, or its canvases sit in a group it never declared — and
    // treating that as "a bare folder somebody just pointed at a project" would
    // let a hub author a `config.json` into a project that had work in it.
    //
    // A HUB'S OWN STUDIO IS DIFFERENT (p8-hub-folder-boundary, decision
    // maude/v2-michal-hub-is-the-folder-boundary-before-config). Until the owner
    // declares canvas folders, the hub's kernel takes ANY folder, so its paired
    // studio does too — on every boot and for every later pull, not one extra
    // folder once. `undeclaredGate` holds both answers.
    const undeclaredGate = createUndeclaredGroupGate(
      localCanvases.length === 0 && !existsSync(designConfigPath(ctx)) && designRootIsBare(ctx),
      hubBoundary
    );
    const learnedGroups = new Set<string>();
    // True once THIS boot wrote the config. Until then an existing file is
    // somebody's own declaration and is never touched; afterwards it is ours to
    // extend as further groups arrive.
    let ownsSeededConfig = false;
    const noteLearnedGroup = (group: string): void => {
      // Never a runtime folder (`_trash`, `_state`, …) or `node_modules` — the
      // classifier's folder rule (p8-boundary-harden, attacker L3).
      if (!isUndeclaredGroupName(group)) return;
      if (!undeclaredGate.freshLink || learnedGroups.has(group)) return;
      learnedGroups.add(group);
      if (existsSync(designConfigPath(ctx)) && !ownsSeededConfig) return;
      if (
        seedProjectConfig(
          ctx,
          learnedGroups,
          ownsSeededConfig,
          // The hub's format as this link knows it (the mirror its /health,
          // bootstrap or notice wrote) — the pulled project keeps it.
          projectFormat(formatCtx).value,
          // a hub's own studio never authors its checkout's config (see seedProjectConfig)
          { cellPairing: cellPairing !== null }
        )
      )
        ownsSeededConfig = true;
      // ONE GROUP, ONCE. `freshLink` was a `const`, so after the first config
      // was written every FURTHER undeclared group was accepted and appended —
      // the relaxation perpetuating itself instead of closing, and a hub free to
      // plant an unbounded set of directories in a single session. The project
      // has now declared itself; everything after this is checked against that
      // declaration like any other boot. (A hub's own studio keeps taking
      // every folder through `undeclaredGate` — it seeds nothing to close on.)
      undeclaredGate.closeFreshLink();
    };
    const pathOpts: {
      designRel: string;
      canvasGroups: Context['cfg']['canvasGroups'];
      readonly allowUndeclaredGroup: boolean;
      onRefused: (slug: string, reason: string) => void;
    } = {
      designRel: ctx.paths.designRel,
      canvasGroups: ctx.cfg.canvasGroups,
      // Read at call time — `relocatePulled` reads `pathOpts` when a document arrives.
      get allowUndeclaredGroup() {
        return undeclaredGate.accepts();
      },
      onRefused: (slug: string, reason: string) =>
        console.warn(`[sync/${slug}] ignoring the path this document carries — ${reason}`),
    };
    const pulled = pullTargets(
      remoteDiff.hubOnly,
      ctx.paths.designRoot,
      path.join,
      path.resolve,
      path.sep,
      { ...pathOpts, realpath: realpathOfDeepestExisting, pathFor: manifestPathFor }
    );
    // Named as it will actually happen: a canvas the project deleted is listed
    // for a tick after its tombstone and is not pulled, so it is not announced.
    const pullNote = describeRemoteDiff({
      ...remoteDiff,
      hubOnly: remoteDiff.hubOnly.filter((d) => !tombstoned.has(slugFromDocName(d.name) ?? '')),
    });
    if (pullNote) console.log(`[sync] ${pullNote}`);
    /** Descriptor paths for one slug at one body path. The sidecar rules live
     *  here, once: `.meta.json`/`.css` are SIBLINGS of the body, while
     *  `.annotations.json` is keyed by the flat slug at the design root — the
     *  asymmetry `workspace-files.mjs` documents, and which moving the body
     *  must not quietly change. */
    const descriptorFor = (slug: string, bodyAbs: string): CanvasDescriptor => ({
      slug,
      html: bodyAbs,
      comments: path.join(ctx.paths.commentsDir, `${slug}.json`),
      annotations: path.join(ctx.paths.designRoot, `${slug}.annotations.json`),
      meta: bodyAbs.replace(/\.tsx$/i, '.meta.json'),
      css: bodyAbs.replace(/\.tsx$/i, '.css'),
    });
    // Which slugs came DOWN this run. Only these get their body path re-decided
    // after their document syncs — a canvas already on this disk has its path
    // from the disk, and letting the wire move it would be exactly the
    // "a peer relocates another peer's work" hazard the hub refuses too.
    // A PULL MAY NEVER TARGET A FILE THAT IS ALREADY ON THIS DISK.
    //
    // "Hub-only" means "no local DESCRIPTOR", which is not the same as "no local
    // file": `scanCanvases` omits a canvas whose `.meta.json` says
    // `syncable: false` (a security opt-out a hub must not be able to flip) and
    // one the sandbox gate excluded. Such a canvas is classified hub-only and
    // pulled, and its target — whether the fallback or a carried path — is the
    // real file. Note the fallback collides on its own: `ui-card` falls back to
    // `ui/card.tsx`, which IS `ui/Card.tsx` on a case-insensitive filesystem, so
    // checking only the carried path would leave the same overwrite reachable
    // with no path at all.
    //
    // Refusing the canvas is the conservative answer and the recoverable one:
    // the project keeps the file it has, and the document is still on the hub.
    //
    // APPLIED TO THE FALLBACK TOO, not only to a carried path. The fallback is
    // derived from the slug and the slug is derived from the path, so it lands
    // in the same place: `system-colors_and_type` falls back to
    // `system/colors_and_type.tsx` whether or not a path arrives. Checking only
    // the carried path leaves every one of these reachable with no path at all.
    // The boot pull asks the SAME two questions the incremental one does — the
    // sandbox/opt-out gate on a hub-authored body, and the pinned-room ceiling.
    // Both were missing here too; the incremental lane just made their absence
    // permanent instead of momentary. See `admitPulledBody` and MAX_PULLS_PER_POLL.
    const admittedPulls = pulled
      // A canvas the project deleted is never pulled, however it is still listed.
      .filter((t) => !tombstoned.has(t.slug))
      .filter((t) => admitPullTarget(ctx, t.slug, t.bodyAbs))
      .filter((t) => admitPulledBody(t.slug, t.bodyAbs))
      .slice(0, Math.max(0, maxPinnedRooms() - localCanvases.length));
    const pulledSlugs = new Set(admittedPulls.map((t) => t.slug));
    for (const t of admittedPulls) everPulled.add(t.slug);
    /**
     * Tell the panel EVERYTHING that came down this run, boot included.
     *
     * `notePulled` REPLACES the list, and the boot pull used to pass its own
     * slugs directly — so the first mid-session pull erased every boot-pulled
     * canvas from the surface, which is precisely what `everPulled` exists to
     * stop. One accumulating set, one caller.
     */
    const notePulledAll = (): void => mon.notePulled([...everPulled]);
    /**
     * Slugs pulled AFTER boot, which never get the fresh-link relaxation.
     *
     * `allowUndeclaredGroup` exists for exactly one moment: the first connect of
     * a bare folder somebody just pointed at a project, which has declared no
     * canvas groups and would otherwise refuse every incoming path. It closes as
     * soon as one group is learned. A mid-session pull is not that moment — and
     * because `relocatePulled` reads `pathOpts` at call time, a project that
     * never learned a group would otherwise leave the relaxation open for every
     * later arrival, which is an unbounded directory-creation primitive for the
     * hub. Membership in this set overrides the flag, per canvas.
     */
    const strictPullSlugs = new Set<string>();
    const canvases = [
      ...localCanvases,
      ...admittedPulls.map((t) => descriptorFor(t.slug, t.bodyAbs)),
    ];
    /**
     * Seed the live descriptor set from the boot set — see `descriptors`.
     */
    for (const c of canvases) descriptors.set(c.slug, c);
    // T4.5 (DDR-054 §3 F3) — every syncable canvas can receive hub-pushed
    // content, so the whole set is untrusted Claude-context. Mark it (writes
    // `_untrusted/INDEX.json` + a managed `.claudeignore` block; clears both
    // when the set is empty). Best-effort — never throws into boot.
    //
    // NOT under cell pairing. The markers exist for Claude Code reading the
    // checkout, and nothing runs Claude against a cell's tree. `.claudeignore`
    // is a REPO-ROOT file, so writing it here would put a machine-authored file
    // into the tenant's repository, which the hub would then commit and mirror
    // to their GitHub — a change to somebody's repo that nobody asked for. The
    // canvases are no less untrusted; the audience for the marker is absent.
    //
    // MARKED AT THE PATH THE BODY ACTUALLY LANDS AT. A pulled canvas's target is
    // provisional here — the listing carries no path, so every pulled entry is
    // the fallback, and `relocatePulled` moves it once that document arrives.
    // The markers used to be computed ONLY from this provisional set and never
    // recomputed, so for a hub-only document carrying a nested path the
    // `_untrusted/INDEX.json` + `.claudeignore` block named a file that is never
    // created, while the genuinely hub-pushed body sat at the real path listed
    // nowhere. That is the DDR-054 §3 F3 control pointing at a phantom.
    //
    // So it is written twice: once now (so the markers exist before any provider
    // is built) and once after the pulls settle, from the final descriptors.
    // Reads the LIVE set, not the boot array — see `descriptors`.
    const markUntrusted = (): void => {
      if (cellPairing) return;
      // Plane B's landed set comes from the ledger, which is the only place
      // that knows what the hub actually delivered here. A path that never
      // arrived is not marked (the markers pointing at a phantom is the exact
      // failure the two-write dance above exists to avoid).
      const planeFiles = fileLedger
        ? Object.entries(fileLedger.rows())
            .filter(([, row]) => row.syncedHash !== null)
            .map(([rel]) => rel)
        : [];
      writeUntrustedMarkers(ctx, [...descriptors.values()], linkedHub.url, planeFiles);
    };
    markUntrusted();
    if (canvases.length === 0) {
      // DDR-060 / 9.1-D — the silent early-return made linked mode look healthy
      // while syncing nothing (TSX-only projects: discovery admits .html only,
      // .tsx needs the opt-in + sandbox gate that 9.1-A/B ship). Surface the gap
      // loudly: a warn, a `_sync.json` the CLI + browser banner read, and a bus
      // broadcast so open tabs render it immediately.
      surfaceNoSyncable(ctx, linkedHub.url, scan.tsxCount);
      // A PROJECT WITH NOTHING IN IT YET IS STILL A PROJECT.
      //
      // This return happens before the status store, the monitor and the fs
      // reader exist, so the continuous-discovery machinery at the bottom of
      // start() is never reached — and a person who links an empty project and
      // then makes their first canvas would be back to "nothing syncs until you
      // restart", which is the whole bug, reached from its emptiest corner.
      //
      // A full cycle IS the right answer here and only here: there is no runtime
      // state to preserve, and one is exactly what a first canvas needs. The
      // supervisor owns cycling (it holds the serialization), so this asks
      // rather than acts — see `server.ts`.
      // One ask per runtime: the supervisor's cycle replaces this runtime, and a
      // second ask while it does would only queue a second, pointless cycle.
      let askedForCycle = false;
      const askForCycle = (why: string): void => {
        if (askedForCycle || stopped) return;
        askedForCycle = true;
        console.log(`[sync] ${why} — starting sync.`);
        ctx.bus.emit('sync:needs-restart');
      };
      const watchForFirst = createRescanScheduler({
        debounceMs: DISCOVERY_DEBOUNCE_MS,
        onError: (err) => console.error('[sync] first-canvas watch failed:', err),
        run: async () => {
          if (stopped || opts.canvases) return;
          const again = await scanCanvases(ctx, scanOpts());
          if (admitCanvases(again.canvases, useSharedDoc, { docNameOf: docNameFor }).length === 0)
            return;
          askForCycle('the project has its first syncable canvas');
        },
      });
      discoveryRescan = watchForFirst;
      discoveryUnsub = ctx.bus.on('canvas-list-update', () => watchForFirst.schedule());
      // THE OTHER HALF: A TEAMMATE'S FIRST CANVAS (p8-fix-c2 #1). The watch above
      // reads this disk only, so a copy that booted onto a project with no canvas
      // anywhere never asked the hub again — a teammate's first canvas (or the
      // cloud's, or a desktop's for a cell that booted empty) reached it only on a
      // restart. So the hub is asked on the same 20 s poll (and on the control
      // channel's documents-changed doorbell) a running copy uses, and a document
      // it did not list at boot asks for the same cycle.
      //
      // ONLY A NEW NAME. What the hub listed at boot was offered to this boot's
      // pull and refused (the sandbox gate, an opt-out, a bad path) — it is still
      // refused after a cycle, and cycling on it again would restart the runtime
      // every poll. A deleted canvas (tombstoned) is not a canvas either.
      if (!opts.canvases) {
        const offeredAtBoot = new Set((remoteListing?.documents ?? []).map((d) => d.name));
        const pollForFirst = async (): Promise<void> => {
          if (stopped || askedForCycle) return;
          const raw = await fetchRemoteListing(linkedHub.url, token);
          if (acceptedLink) await acceptedLink.refresh().catch(() => null);
          const listing = withAcceptedDocs(raw);
          if (stopped || listing === null) return;
          const gone = new Set(
            (listing.tombstones ?? []).map((t) => t.name).concat([...tombstoned].map(docNameFor))
          );
          const fresh = diffRemoteDocs([], listing.documents).hubOnly.filter(
            (d) => !offeredAtBoot.has(d.name) && !gone.has(d.name)
          );
          if (fresh.length === 0) return;
          askForCycle(`the project's first canvas arrived from the hub (${fresh[0]?.name})`);
        };
        remotePull = pollForFirst;
        documentDiscoveryUnsub = ctx.bus.on('sync:documents-changed', () => {
          void pollForFirst().catch((err) =>
            console.error('[sync] first-canvas poll failed:', err)
          );
        });
        remotePollTimer = setInterval(() => {
          void pollForFirst().catch((err) =>
            console.error('[sync] first-canvas poll failed:', err)
          );
        }, REMOTE_POLL_MS);
        remotePollTimer.unref?.();
      }
      return;
    }

    // The store is created BEFORE the consent notices below so they land in
    // the payload (feature-before-first-external-users Task 1): a notice that
    // exists only as a console.warn never reaches a terminal-free desktop
    // user — the same disease the breaker `held` field cured.
    statusStore =
      opts.statusStore ??
      createSyncStatusStore({
        url: linkedHub.url,
        canvases: canvases.length,
        sharedDoc: useSharedDoc,
        write: (payload) => {
          const file = path.join(ctx.paths.designRoot, '_sync.json');
          writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
        },
        broadcast: (payload) => ctx.bus.emit('sync:status', payload),
      });
    for (const n of noticesBeforeStore.splice(0)) statusStore.notice?.(n);
    const store = statusStore;
    // An unfinished AI action restored from the last session (T16).
    const restoredStage = acceptedLink?.stage.summary();
    if (restoredStage) store.updateAiAction?.(restoredStage);

    // DDR-079 — TSX sync defaults ON, so every linked non-loopback project that
    // ships .tsx broadcasts the WebRTC/self-nav exfil residual (the sandbox
    // contains execution but not that lane) to every synced canvas. The default
    // traded a footgun (silent 0-syncable) for this surface, so the surface must
    // be LOUD: a banner on every `serve` naming the count + the opt-outs. Fires
    // unless explicitly opted out (`syncTsx: false`); loopback hubs (local dev)
    // skip it — no remote exfil concern.
    const tsxBodyCount = canvases.filter((c) => c.html.toLowerCase().endsWith('.tsx')).length;
    if (linkedHub.syncTsx !== false && tsxBodyCount > 0 && !isLoopbackHubUrl(linkedHub.url)) {
      const tsxNotice = `${tsxBodyCount} TSX canvas ${tsxBodyCount === 1 ? 'body' : 'bodies'} will sync to ${linkedHub.url} (TSX sync is ON by default — DDR-079). The sandbox contains execution, but a WebRTC/self-nav exfil residual applies to every synced canvas — link only hubs you operate or trust. Opt out: linkedHub.syncTsx=false (whole project) or a canvas .meta.json "syncable": false (one canvas).`;
      console.warn(`[sync] ${tsxNotice}`);
      store.notice({ id: 'tsx-bodies', severity: 'warn', text: tsxNotice });
    }

    // DDR-064 pre-cutover A7 — one-time notice, before any doc is attached.
    // Terminal once per process; the payload notice fires every boot (the
    // client keeps its own per-(id, hub) dismiss ack, so re-announcing after a
    // restart costs nothing and a NEW hub url resurfaces it by design).
    if (useSharedDoc && !cellPairing) {
      noticeSharedDocOnce(linkedHub.url, false);
      store.notice({
        id: 'shared-doc',
        severity: 'warn',
        text: sharedDocNoticeText(linkedHub.url),
      });
    }
    monitor =
      opts.connectionMonitor ?? createConnectionMonitor({ onChange: (snap) => store.update(snap) });
    const mon = monitor;

    const reader = createFsReader({
      rootDir: ctx.paths.designRoot,
      accept: (rel) => {
        const ext = path.extname(rel).toLowerCase();
        // `.tsx` added in T3 (9.1-B) so local edits to an opted-in syncable
        // `.tsx` body propagate. Non-syncable `.tsx` changes still notify but
        // match no agent in onRead (descriptor-scoped) → harmless no-op.
        // `.css` added in Gap 3 so the canvas's sibling stylesheet syncs.
        return (
          ext === '.html' || ext === '.tsx' || ext === '.json' || ext === '.svg' || ext === '.css'
        );
      },
      onRead: (evt) => {
        const abs = path.join(ctx.paths.designRoot, evt.path);
        // Dispatch to whichever disk handler owns this path. Only one of
        // agents/projections is populated (useSharedDoc decides); the projector
        // exposes the same applyFromFs(evt) shape as the agent.
        for (const agent of agents.values()) {
          if (agent.applyFromFs({ path: abs, bytes: evt.bytes, hash: evt.hash })) return;
        }
        for (const proj of projections.values()) {
          if (proj.applyFromFs({ path: abs, bytes: evt.bytes, hash: evt.hash })) return;
        }
      },
    });
    fsReader = reader;

    // Accepted revisions: an API source write announces itself before it
    // lands (`activity:suppress`, the same signal the activity rim uses).
    const projectionForRel = (rel: unknown): DocProjection | undefined => {
      if (typeof rel !== 'string' || !rel) return undefined;
      const abs = path.join(ctx.paths.designRoot, rel);
      for (const [slug, d] of descriptors) if (d.html === abs) return projections.get(slug);
      return undefined;
    };
    const unsubSuppress = ctx.bus.on('activity:suppress', (rel: unknown) => {
      // p8-a1-claims — a route an AI verb called (X-Maude-Chat) is not the person's UI edit: the write
      // stays stageable, and `source-written` below claims its bytes for the run
      if (currentWriteClaim()) return;
      if (acceptedOn()) projectionForRel(rel)?.noteLocalWrite();
    });
    // T24 — the UI operation behind that write (sync/source-ops).
    const unsubSourceOp = ctx.bus.on('source-op', (payload: unknown) => {
      const p = payload as { rel?: unknown; op?: SourceOp } | null;
      if (acceptedOn() && p?.op) projectionForRel(p.rel)?.noteSourceOp(p.op);
    });
    activityUnsubs.push(unsubSourceOp);
    // The watcher may read the bytes before `source-written` says them: what the edit was, said early too.
    activityUnsubs.push(
      ctx.bus.on('source-writing', (payload: unknown) => {
        const p = payload as { rel?: unknown; label?: unknown } | null;
        if (acceptedOn() && typeof p?.label === 'string' && p.label)
          projectionForRel(p.rel)?.noteLabel(p.label);
      })
    );
    // Only the trusted API emits this after its write has finished. External
    // fs events retain the quiet window; both paths use the same projection,
    // proposal, validation and echo/deduplication rules.
    const unsubSourceWritten = ctx.bus.on('source-written', (payload: unknown) => {
      const p = payload as { rel?: unknown; content?: unknown; label?: unknown } | null;
      if (!acceptedOn() || typeof p?.content !== 'string') return;
      const proj = projectionForRel(p.rel);
      if (!proj) return;
      // p8-a1-claims — claimed for the AI run BEFORE the projection proposes these bytes
      const run = currentWriteClaim();
      if (run && typeof p.rel === 'string') {
        const posix = p.rel.replace(/\\/g, '/').replace(/^\/+/, '');
        const repoRel = `${ctx.paths.designRel}/${posix}`;
        const slug = slugForRepoRel(repoRel);
        if (slug && acceptedLink) {
          acceptedLink.stage.begin(`run:${run.runId}`, run.label, {
            runId: run.runId,
            chatId: run.chatId,
            claimOnly: true,
          });
          acceptedLink.stage.claim(run.runId, slug, claimHashOf(repoRel, p.content));
        }
        recordClaim(run.chatId, posix);
      }
      if (typeof p.label === 'string' && p.label) proj.noteLabel(p.label);
      proj.applyFromFs({
        path: path.join(ctx.paths.designRoot, p.rel as string),
        bytes: new TextEncoder().encode(p.content),
        hash: hashBytes(p.content),
      });
    });
    activityUnsubs.push(unsubSourceWritten);
    const unsubUnsuppress = ctx.bus.on('activity:unsuppress', (rel: unknown) => {
      projectionForRel(rel)?.cancelLocalWrite();
    });
    activityUnsubs.push(unsubSuppress, unsubUnsuppress);

    busUnsub = ctx.bus.on('fs:any', (rel: string) => {
      reader.notify(rel);
      // AN ASSET THAT APPEARS AFTER BOOT HAS TO GO UP NOW, NOT NEXT LAUNCH.
      //
      // The push used to fire from exactly one place — `start()` — so a picture
      // pasted into an annotation reached the cloud only on the next boot or
      // Resync. Meanwhile the annotation itself syncs through the doc in
      // milliseconds, so the other side rendered an `<image>` pointing at bytes
      // nobody had sent: a permanent empty frame that looked like a broken path.
      // Reported three times in one day on alligators, each time with a
      // different asset, which is what finally named it.
      //
      // On a Sync v2 hub the plane's own trigger below carries this moment;
      // the legacy schedule is a no-op there (`legacyLane === false`).
      if (isPushableAssetRel(rel, ctx.cfg.canvasGroups)) {
        scheduleLegacyPush(linkedHub.url);
      }
      // Sync v2 — the file plane's own trigger. Invalidating the stat cache
      // first is the exact, cheap version of the mtime-granularity guard: the
      // watcher KNOWS this path moved, so the next scan must read it rather
      // than trust a timestamp that a same-length edit could have left alone.
      //
      // NOT FOR RUNTIME STATE. The plane's own ledger lives under
      // `_state/file-ledger/`, so a pass that flushed it raised the event that
      // scheduled the next pass — a journal read every ~2 s with nobody
      // editing, and a cloud cell that never slept (2026-10-05). Runtime state
      // is never plane work (`isRuntimeStateRel`), so it never triggers a
      // pass. `fs-watch.ts` still reports `_state/` to every OTHER subscriber.
      // Somebody's work, not the studio talking to itself: it keeps a desktop
      // awake, and unparks a parked one BEFORE the pass below is asked for.
      if (isLocalWorkRel(rel)) noteParkActivity('localEdit', `file ${rel.split('\\').join('/')}`);
      if (fileLedger && isLocalWorkRel(rel)) {
        fileLedger.noteChanged(rel.split('\\').join('/'));
        schedulePlanePass();
      }
    });

    /**
     * Tell the rest of the server that a doc→file projection write landed.
     *
     * Only wired under cell pairing. In a container the recursive `fs.watch`
     * misses our atomic tmp+rename writes, so a peer's edit reaches the doc and
     * the disk and then stops: no `fs:any`, no `canvas-hmr`, and the other
     * person's canvas iframe stays on the old render until they reload by hand.
     * That is the same gap `createContainerWriteBridge` closes for API writes —
     * it cannot close this one, because it triggers off `activity:suppress` and
     * the projector never arms it.
     *
     * Delayed by the bridge's margin so a watcher that DOES fire gets there
     * first; the HMR broadcaster coalesces per file within its own debounce, so
     * both arriving is one reload, not two.
     *
     * Keyed by path, mirroring `createContainerWriteBridge`'s own
     * clear-and-replace pattern rather than a flat timer bag — html/css/meta
     * can each flush and re-flush across cold-start `reconcile()` plus the
     * first real edit landing moments later, and two announcements for the
     * SAME file inside the delay window would have been two `fs:any` events,
     * i.e. two reloads for one edit. A per-path replace collapses that back
     * to one, same as the sibling mechanism this is modeled on (not reused
     * directly — that one lives in `ws.ts`/`hmr-broadcast.ts` and arms off
     * `activity:suppress`, a server-boot-scoped bus the sync runtime doesn't
     * otherwise depend on; duplicating the small delay-then-emit shape here
     * keeps this runtime testable standalone, the way every test in
     * `shared-doc-cell-pairing.test.ts` relies on).
     */
    const announceWrite = (abs: string): void => {
      const rel = path.relative(ctx.paths.designRoot, abs).split(path.sep).join('/');
      // Outside the design root there is nothing for the canvas layer to reload.
      if (!rel || rel.startsWith('..')) return;
      const prev = announceTimers.get(rel);
      if (prev) clearTimeout(prev);
      announceTimers.set(
        rel,
        setTimeout(() => {
          announceTimers.delete(rel);
          if (stopped) return;
          ctx.bus.emit('fs:any', rel);
        }, SYNTHETIC_FS_DELAY_MS)
      );
    };

    const adoptOnce = opts.adopt ?? !!linkedHub.adopt;
    let adoptReconciled = 0;
    const adoptTarget = canvases.length;

    // DDR-102 — journal + snapshot wiring for the conflict protocol. The
    // journal is per-hub (relink to a different hub wipes it); snapshots land
    // in `_history/<slug>/` via history.ts so /design:rollback recovers them.
    journal = loadJournal(ctx.paths.designRoot);
    journal.invalidateIfHubChanged(linkedHub.url);
    // Issue #133 — same per-hub rule for the comment ledger: "synced before"
    // against one hub says nothing about another.
    commentLedgerFor(ctx.paths.designRoot).invalidateIfHubChanged(
      `${linkedHub.url} ${docNameFor('_')}`
    );
    const history = createHistory(ctx);

    // ---- DDR-102 helpers: auth aggregation, re-probe, settle bookkeeping ----

    const flushAuthWarn = (): void => {
      authWarnTimer = null;
      if (stopped || pendingAuthWarn.size === 0) return;
      const lines: string[] = [];
      for (const [cls, slugs] of pendingAuthWarn) {
        const list = [...slugs];
        const shown = list.slice(0, 10).join(', ');
        const more = list.length > 10 ? ` (+${list.length - 10} more)` : '';
        lines.push(
          `  ${list.length} canvas(es) [${cls}]: ${shown}${more}\n    → ${AUTH_CLASS_HINT[cls]}`
        );
      }
      pendingAuthWarn.clear();
      console.warn(`[sync] hub auth rejections (${linkedHub.url}):\n${lines.join('\n')}`);
    };

    /** Reconnect every permanently-rejected doc now. Idempotent — the map is
     *  drained, so a second call during the same burst is a no-op. */
    const reprobeNow = (): void => {
      if (stopped) return;
      if (reprobeTimer !== null) {
        authClearTimer(reprobeTimer);
        reprobeTimer = null;
      }
      const entries = [...rejectedPermanent.values()];
      rejectedPermanent.clear();
      for (const entry of entries) {
        mon.noteDocState(entry.canvas.slug, 'pending');
        void connectCanvas(
          entry.canvas,
          entry.canvasPaths,
          entry.doc,
          owedSetups.get(entry.canvas.slug)
        ).catch((err) => {
          console.error(`[sync/${entry.canvas.slug}] re-probe failed:`, err);
        });
      }
    };

    const scheduleReprobe = (): void => {
      if (reprobeTimer !== null || stopped) return;
      reprobeTimer = authSetTimer(() => {
        reprobeTimer = null;
        reprobeNow();
      }, reprobeMs);
    };

    /**
     * Arm the transient lane's ONE timer (single-flight) for the earliest due
     * document — or, when the sliding budget is spent, for the moment its
     * oldest re-auth leaves the window — plus jitter.
     */
    const armTransientRetry = (): void => {
      if (transientRetryTimer !== null || stopped || rejectedTransient.size === 0) return;
      let at = Number.POSITIVE_INFINITY;
      for (const e of rejectedTransient.values()) at = Math.min(at, e.dueAt);
      const oldestSpend = transientSpent[0];
      if (transientSpent.length >= transientBatch && oldestSpend !== undefined) {
        at = Math.max(at, oldestSpend + transientRetryMs);
      }
      const delay = Math.max(0, at - renewNow()) + Math.floor(authRandom() * transientJitterMs);
      transientRetryTimer = authSetTimer(
        () => {
          transientRetryTimer = null;
          retryTransientNow();
        },
        Math.min(MAX_TIMER_DELAY_MS, delay)
      );
    };

    /**
     * Re-authenticate the due transiently-refused documents — only those, never
     * the shared socket — up to the budget, oldest first; the rest wait for the
     * next arm. The swap is the re-probe's: destroy the refused provider and
     * reconnect on the SAME doc, so the agent and projection wiring carry over.
     * A provider attached to an already-open socket sends its token at once
     * (`HocuspocusProviderWebsocket.attach` → `provider.onOpen`).
     */
    const retryTransientNow = (): void => {
      if (stopped) return;
      const now = renewNow();
      while (transientSpent.length > 0 && now - (transientSpent[0] ?? now) >= transientRetryMs) {
        transientSpent.shift();
      }
      const due = [...rejectedTransient.entries()]
        .filter(([, e]) => e.dueAt <= now)
        .sort((x, y) => x[1].dueAt - y[1].dueAt)
        .slice(0, Math.max(0, transientBatch - transientSpent.length));
      for (const [slug, entry] of due) {
        rejectedTransient.delete(slug);
        if (providers.get(slug) !== entry.provider) continue;
        transientSpent.push(now);
        providers.delete(slug);
        try {
          entry.provider.destroy();
        } catch {
          /* best-effort */
        }
        mon.noteDocState(slug, 'pending');
        // Not a boot connect — a retry must never join the one-shot boot summary.
        void connectCanvas(
          entry.canvas,
          entry.canvasPaths,
          entry.doc,
          owedSetups.get(slug),
          false
        ).catch((err) => {
          console.error(`[sync/${slug}] transient re-auth failed:`, err);
        });
      }
      armTransientRetry();
    };

    /**
     * Renew the hub credential in place — single-flight, silent, and never
     * worse than failure: an unrenewable credential leaves the stored one
     * untouched and every existing behaviour (slow re-probe, refused status)
     * exactly as it was.
     */
    const renewCredentialNow = (): Promise<boolean> => {
      if (!renewCredential || stopped) return Promise.resolve(false);
      if (renewInFlight) return renewInFlight;
      // F1 — the cap: renewals that keep succeeding without a handshake landing
      // are not fixing anything (a real fix clears at least one doc, which
      // resets this to 0). Stop, and let the docs' own rejected state surface
      // as refused/stalled — both name "reconnect the workspace".
      if (renewalsSinceProgress >= renewMaxWithoutProgress) return Promise.resolve(false);
      // F1 — the floor: one renewal per interval, whatever the outcome. Stamped
      // here (commit point), not on success, so a failing renewal also waits.
      const sinceLast = renewNow() - lastRenewAt;
      if (lastRenewAt !== 0 && sinceLast < renewMinIntervalMs) return Promise.resolve(false);
      lastRenewAt = renewNow();
      renewInFlight = (async () => {
        try {
          const fresh = await renewCredential();
          if (stopped || !fresh || typeof fresh.token !== 'string' || !fresh.token) return false;
          token = fresh.token;
          tokenExpiresAt = validExpiry(fresh.expiresAt);
          renewalsSinceProgress++;
          console.log(`[sync] hub credential renewed for ${linkedHub.url}`);
          scheduleRenewal();
          // The owner's config push that ran on the stale credential (401) goes again on this one —
          // without it a cell stayed without its config.json until it next restarted (2.0.1 field).
          if (!outboundPaused()) void projectConfigPusher?.push();
          return true;
        } catch (err) {
          console.warn(`[sync] hub credential renewal failed: ${(err as Error).message}`);
          return false;
        } finally {
          renewInFlight = null;
        }
      })();
      return renewInFlight;
    };

    /**
     * S9.21b (V2-1.7 §5.6) — the hub's access notices, heard on every canvas doc socket: passed
     * to the shell ONCE (each socket carries its own copy), rebuilt key by key (sync/access-notices.ts),
     * on `access:notice` (ws.ts → the shell's inspector socket only, never the canvas iframe). A
     * `raised` re-exchanges the credential first, so the shell's re-read sees the new role.
     */
    const hearAccess = createAccessRelay({
      onFrame: (frame) => ctx.bus.emit('access:notice', frame),
      onRaised: () => renewCredentialNow(),
    });

    /**
     * Arm the pre-expiry renewal at ~80 % of the credential's REMAINING life
     * (never sooner than a minute out). No stored expiry — a self-hosted hub,
     * or a credential written before expiry was persisted — means no timer:
     * exactly the old behaviour. A failed renewal retries on the re-probe
     * cadence; once the credential actually dies, the invalid-token path
     * below triggers renewal anyway, so the timer is an optimization, not the
     * safety net.
     */
    const scheduleRenewal = (): void => {
      if (renewTimer !== null) {
        authClearTimer(renewTimer);
        renewTimer = null;
      }
      if (!renewCredential || stopped || tokenExpiresAt === null) return;
      // F2 — clamp both ends. The lower floor keeps a near-expiry credential
      // from arming an immediate timer; the upper clamp stops a far-future
      // `expiresAt` (validExpiry already rejects > 30 d, but a peer's clock
      // skew can still land the *delay* past setTimeout's int32 ceiling, where
      // it silently fires at 1 ms) from becoming a tight loop.
      const raw = (tokenExpiresAt - renewNow()) * 0.8;
      const delay = Math.min(MAX_TIMER_DELAY_MS, Math.max(60_000, raw));
      renewTimer = authSetTimer(() => {
        renewTimer = null;
        void renewCredentialNow().then((ok) => {
          // F4 — a failed pre-expiry renewal RE-ARMS on the slow cadence
          // (through scheduleRenewal, so the frequency floor + cap still
          // apply) instead of leaving the process with no scheduled renewal
          // for the rest of its life.
          if (!ok && !stopped && tokenExpiresAt !== null) {
            renewTimer = authSetTimer(() => {
              renewTimer = null;
              void renewCredentialNow().then((ok2) => {
                if (!ok2) scheduleRenewal();
              });
            }, reprobeMs);
          }
        });
      }, delay);
    };

    const handleAuthFailure = (
      canvas: CanvasDescriptor,
      canvasPaths: import('./agent.ts').CanvasSyncPaths,
      provider: SyncProvider,
      rawReason: string
    ): void => {
      if (stopped) return;
      const reasonClass = classifyAuthFailure(rawReason);
      // feature-sync-progress-modal — the class rides into the per-item list so
      // a rejected row in the Sync panel can say WHY (our vocabulary, not the
      // hub's raw message).
      mon.noteDocState(canvas.slug, 'auth-rejected', reasonClass);
      rejectedReasons.set(canvas.slug, reasonClass);
      // Every class, including the transient ones that keep their provider —
      // see `rejectedAny`. This is the set the reconnect path consults.
      rejectedAny.add(canvas.slug);
      // Aggregate console output: ONE debounced warn for the whole burst.
      if (!pendingAuthWarn.has(reasonClass)) pendingAuthWarn.set(reasonClass, new Set());
      pendingAuthWarn.get(reasonClass)?.add(canvas.slug);
      if (authWarnTimer === null) authWarnTimer = authSetTimer(flushAuthWarn, warnDebounceMs);
      // Permanent classes: retrying only spams the hub (and its rate bucket) —
      // destroy the provider and re-probe on a slow timer. Transient classes
      // (rate-limit / generic) get the paced retry below.
      if (reasonClass === 'not-authorized' || reasonClass === 'invalid-token') {
        rejectedTransient.delete(canvas.slug);
        if (!rejectedPermanent.has(canvas.slug)) {
          rejectedPermanent.set(canvas.slug, { canvas, canvasPaths, doc: provider.document });
          providers.delete(canvas.slug);
          try {
            provider.destroy();
          } catch {
            /* best-effort */
          }
          scheduleReprobe();
        }
        // An invalid token is the one refusal the runtime can FIX: the stored
        // credential expired (≤ 12 h cell sessions, Phase 23 B2) while the
        // account next to it is still signed in. Renew silently — single-flight
        // across the whole burst — and on success reconnect the rejected docs
        // NOW instead of making the user wait out the slow re-probe (or press
        // Connect again, which is all this ever needed).
        if (reasonClass === 'invalid-token') {
          void renewCredentialNow().then((renewed) => {
            if (renewed) reprobeNow();
          });
        }
      } else if (!rejectedTransient.has(canvas.slug)) {
        // THE HUB MAY WELL SAY YES NEXT WINDOW — BUT NOTHING WOULD ASK IT.
        //
        // These classes used to be left to "the provider's built-in backoff".
        // Under DDR-102 multiplexing that backoff is the SOCKET's reconnect
        // loop, and a partial refusal never closes a socket the other
        // documents keep healthy — so a refused document stayed refused until
        // the process ended. Queue it for the runtime's own retry instead: one
        // hub window out, doubling on each repeat (capped at the re-probe
        // interval), reset by a handshake that lands. The `has` guard keeps a
        // repeated event for one refusal from counting as a second strike.
        const strikes = (transientStrikes.get(canvas.slug) ?? 0) + 1;
        transientStrikes.set(canvas.slug, strikes);
        const wait = Math.min(
          Math.max(transientRetryMs, reprobeMs),
          transientRetryMs * 2 ** (strikes - 1)
        );
        rejectedTransient.set(canvas.slug, {
          canvas,
          canvasPaths,
          doc: provider.document,
          provider,
          dueAt: renewNow() + wait,
        });
        armTransientRetry();
      }
    };

    /**
     * A HANDSHAKE THAT COMPLETED IS NOT A REJECTED DOCUMENT.
     *
     * `auth-rejected` is deliberately sticky — a dropped socket must not launder
     * a rotated credential into a spinner. But the verdict is about the HUB'S
     * ANSWER, and the hub has just given a different one: this document
     * connected. Clearing it here, at the top of the post-handshake path, means
     * a re-probe that succeeds clears the record even if the reconcile below
     * then fails for a reason that has nothing to do with authentication — which
     * is how `0 synced · 73 rejected` survived on a link the hub was accepting.
     *
     * A GENUINE rejection still says so: nothing clears until a handshake for
     * that document actually completes.
     */
    const clearRejection = (slug: string): void => {
      rejectedPermanent.delete(slug);
      rejectedTransient.delete(slug);
      transientStrikes.delete(slug);
      rejectedAny.delete(slug);
      if (!rejectedReasons.delete(slug)) return;
      console.log(`[sync/${slug}] the hub accepted this document — clearing its refusal.`);
    };

    /**
     * Stamp `syncMeta.path` from where this canvas actually is on THIS disk —
     * never echoed from the wire, so a value some receiver refused is never
     * laundered onward by being re-sent. Best-effort: a failure never costs
     * the canvas its sync.
     */
    const stampFromLocalFile = (doc: Y.Doc, htmlAbs: string): void => {
      // The accepted replica carries the path the PROJECT gave the document.
      if (acceptedOn()) return;
      try {
        const rel = path.relative(ctx.paths.designRoot, htmlAbs).split(path.sep).join('/');
        if (rel && !rel.startsWith('..')) stampCanvasPath(doc, rel, ORIGINS.DISK_PROJECTION);
      } catch {
        /* best-effort bookkeeping — never costs the canvas its sync */
      }
    };

    /**
     * S6.13 — a canvas made here that the project does not list yet is
     * proposed AT ONCE, before its document's handshake: offline that
     * handshake waits for the network, and ⌘N must still be a content-lane
     * write (V2-1.14 §8 "S6") — durable, ordered, and the watermark a prompt
     * queued behind it waits for. Its cold start then reuses this answer
     * instead of creating the canvas a second time.
     */
    const earlyCreates = new Map<string, { html: string; answer: Promise<StructuralOutcome> }>();
    const proposeEarlyCreate = (canvas: CanvasDescriptor): void => {
      if (!acceptedOn() || !acceptedLink || pulledSlugs.has(canvas.slug) || !canvas.html) return;
      if (earlyCreates.has(canvas.slug)) return;
      const docName = docNameFor(canvas.slug);
      if (acceptedLink.manifest?.docs.some((d) => d.doc === docName && !d.retired)) return;
      if (renamedCreates.has(docName)) return;
      let html: string;
      try {
        html = readFileSync(canvas.html, 'utf8');
      } catch {
        return;
      }
      const rel = path.relative(ctx.paths.designRoot, canvas.html).split(path.sep).join('/');
      const lanes = localCreateLanes(
        {
          html: canvas.html,
          comments: canvas.comments,
          annotations: canvas.annotations,
          meta: canvas.meta,
          css: canvas.css,
        },
        html
      );
      const answer = acceptedLink
        .createDoc(canvas.slug, rel, lanes)
        .then(notOursIfRenamed(docName))
        .catch(
          (err): StructuralOutcome => ({
            status: 'rejected',
            code: (err as { code?: string })?.code ?? 'failed',
          })
        );
      earlyCreates.set(canvas.slug, { html, answer });
    };

    /** Post-handshake reconcile — shared by first connect and re-probe. */
    const handleSynced = async (
      canvas: CanvasDescriptor,
      canvasPaths: import('./agent.ts').CanvasSyncPaths,
      provider: SyncProvider
    ): Promise<void> => {
      if (stopped) return;
      // A RETIRED document (codec stampMovedTo) has nothing to reconcile —
      // its canvas moved to a new path in a new document. Seen here mostly by
      // a machine that pulled the project down after the move: connect, learn
      // the fact, let go. The watcher handles a stale local copy.
      const movedTo = movedToFromDoc(provider.document);
      if (movedTo !== null) {
        // A DOCUMENT THAT SAYS IT MOVED TO WHERE IT ALREADY IS DID NOT MOVE.
        //
        // The stamp lives inside the document, and a move renames the canvas's
        // `_state/<slug>.ydoc.bin` cache onto the new slug — so the NEW document
        // opened with the OLD one's last word, "I have moved away". Every peer
        // released it as retired, the destination path never appeared anywhere
        // but on the machine that did the move, and the whole thing read as
        // "folders don't sync": each side showed its own move and the other's
        // canvas still at the root. `canvas-artifacts.ts` stops producing this
        // (the cache is dropped, not carried); clearing the stamp is what
        // REPAIRS the trees that already have it, and because it is a doc edit
        // the correction reaches every peer that believed it.
        const movedAbs = path.resolve(
          ctx.paths.designRoot,
          movedTo.replace(/\\/g, '/').replace(/^\/+/, '')
        );
        // ONLY A LOCAL DESCRIPTOR MAY BE REPAIRED. For a PULLED canvas
        // `canvas.html` is the provisional slug-derived target, not a path this
        // disk chose — and `relocatePulled` returns early for a retired document,
        // so it never went through `resolvePulledTarget`, the `canvas-path.ts`
        // rules, or the re-ask of `admitPullTarget`. A hub picks the document
        // NAME (hence that provisional path) and writes `movedTo`, so it would
        // control BOTH sides of this equality — turning a repair into a write to
        // an unvalidated path, which is the resurrection primitive the retirement
        // release exists to deny. The repair is for the machine that did the
        // move, whose descriptor came from its own scan.
        if (
          !pulledSlugs.has(canvas.slug) &&
          canvas.html &&
          path.resolve(canvas.html) === movedAbs
        ) {
          if (!acceptedOn() && clearMovedTo(provider.document, ORIGINS.MIGRATION)) {
            console.log(
              `[sync/${canvas.slug}] this document is stamped as moved to its OWN path — clearing the stale retirement and keeping the canvas.`
            );
          }
        } else {
          // Remembered, so the remote pull never fetches this document again —
          // logging this line every 20 s forever was the symptom that found the
          // churn.
          retiredDocs.add(canvas.slug);
          console.log(
            `[sync/${canvas.slug}] document is retired (canvas moved to ${movedTo}) — releasing.`
          );
          void onRetirementSeen(canvas.slug);
          return;
        }
      }
      clearRejection(canvas.slug);
      // Not `connected` yet — the reconcile below is what makes that true. But
      // no longer refused, and the difference is the whole point: `pending` says
      // "still settling", `auth-rejected` says "go fix your credential".
      mon.noteDocState(canvas.slug, 'pending');
      const projection = projections.get(canvas.slug);
      const agent = agents.get(canvas.slug);
      if (projection && acceptedOn() && acceptedLink) {
        const docName = docNameFor(canvas.slug);
        // S6.13 — the create this run already proposed (offline ⌘N) is THE
        // create: wait for its answer.
        const early = earlyCreates.get(canvas.slug);
        earlyCreates.delete(canvas.slug);
        const earlyAnswer = early ? await early.answer : null;
        // A save a previous run left unanswered is answered first: a disk
        // edited after it was edited ON it (F3 S14 on the cloud cell — judged
        // against the older base, the save conflicted with itself). Awaited
        // BEFORE asking whether the canvas is in the project: a create that
        // previous run left (S6.13) has made it a member by now.
        const drained = await outboxDrained;
        const ownAccepted = drained.get(docName) ?? null;
        const ownAcceptedCss = drainedCss.get(docName) ?? null;
        drainedCss.delete(docName);
        // S6.13b — a canvas this Mac renamed because its name was taken joins
        // as that renamed create did.
        const renamed = renamedCreates.get(docName);
        const renamedHtml = renamed ? await renamed : null;
        renamedCreates.delete(docName);
        // A canvas THIS MAC created (now, or in the run the drain finished)
        // joins exactly as its own create did — never reconciled against a
        // replica that may not hold that publication yet, and never created
        // a second time. What the project holds is what the create carried
        // (or the newest save of it the drain had accepted).
        const createdHere =
          early && earlyAnswer?.status === 'accepted'
            ? early.html
            : drainedCreates.has(docName)
              ? ownAccepted
              : renamedHtml;
        drainedCreates.delete(docName);
        let inProject =
          createdHere === null &&
          acceptedLink.manifest?.docs.some((d) => d.doc === docName && !d.retired);
        if (createdHere === null && !inProject) {
          // A canvas adopted after boot: ask again before creating anything.
          await acceptedLink.refresh();
          inProject = acceptedLink.manifest?.docs.some((d) => d.doc === docName && !d.retired);
        }
        const rel = path.relative(ctx.paths.designRoot, canvas.html).split(path.sep).join('/');
        const coldStart: Parameters<typeof acceptedColdStart>[0] = {
          slug: canvas.slug,
          doc: provider.document,
          paths: canvasPaths,
          rel,
          inProject: inProject === true,
          projection,
          historyDir: path.join(ctx.paths.historyDir, canvas.slug),
          journal: journal ?? undefined,
          commentLedger: commentLedgerFor(ctx.paths.designRoot),
          ownAccepted,
          ownAcceptedCss,
          wasAccepted: (content) => acceptedLink.client.holdsValue(content),
          // T11 — a hub's own checkout is the project's cache: never a held conflict there.
          checkoutIsCache: cellPairing !== null,
          createDoc:
            createdHere !== null
              ? async () => ({ status: 'accepted' as const, html: createdHere })
              : (lanes) =>
                  acceptedLink.createDoc(canvas.slug, rel, lanes).then(notOursIfRenamed(docName)),
        };
        let joined = await acceptedColdStart(coldStart);
        if (
          joined.kind === 'create-refused' &&
          (joined.code === 'renamed' || joined.code === 'in-project')
        ) {
          // S6.13b — this Mac's canvas moved to a free name while its create
          // waited; what stays at this path is the peer's canvas. 2.0.2 — or
          // its create was withdrawn: the project already holds this document
          // (the same file, or a module that keeps its name), so it joins it.
          joined = await acceptedColdStart({ ...coldStart, inProject: true });
        }
        // S1 (2.1.1) — what the project's version replaced of this Mac's (a first link) is in
        // its recovery slot; say so instead of only logging it.
        if (joined.kind === 'reconciled' && joined.setAside?.length) {
          store.notice({
            id: `set-aside-${canvas.slug}`,
            severity: 'warn',
            text: setAsideNotice(rel, canvas.slug, joined.setAside),
            lanes: [...joined.setAside],
          });
        }
        renamedAway.delete(docName);
        projection.reconcile();
      } else if (projection) {
        // Phase E (DDR-064 Task 9) — one-time authoritative seed BEFORE
        // materializing: escapes the duplication trap by picking ONE source
        // inside a MIGRATION transaction. DDR-102: body divergence now takes
        // the journal-gated conflict path (dual snapshot + newest-wins)
        // instead of blind hub-wins. The room file-seed is disabled for this
        // pinned slug (createCollab shouldSeed).
        const relBody = path.relative(ctx.paths.repoRoot, canvas.html);
        const result = await migrateSeed({
          slug: canvas.slug,
          doc: provider.document,
          paths: canvasPaths,
          historyDir: path.join(ctx.paths.historyDir, canvas.slug),
          journal: journal ?? undefined,
          commentLedger: commentLedgerFor(ctx.paths.designRoot),
          snapshot: async (content, reason) => {
            try {
              const snap = await history.writeSnapshot(relBody, content, reason);
              return snap.ts;
            } catch {
              return null;
            }
          },
          onConflict: (info) => store.addConflict(info),
          formatFirstSight: firstSightFor(canvas.slug),
          // An unmergeable local candidate: keep both, and let the projection
          // report and hold it from the shared base (T2).
          onHold: (base) => projection.adoptBase(base),
          hubHasState: (slug) => hubHolds(hubDocIndex, docNameFor(slug)),
        });
        if (result === 'local-adopt') {
          console.log(`[sync/${canvas.slug}] shared-doc: adopted local state (hub was empty).`);
        } else if (result === 'defer-hub-state') {
          console.log(
            `[sync/${canvas.slug}] shared-doc: not seeding — the hub already holds this ` +
              'document; waiting for its state to arrive.'
          );
        } else if (result === 'conflict-merged') {
          console.log(
            `[sync/${canvas.slug}] shared-doc: merged a local edit with the project's newer ` +
              `version (both sides were in _history/${canvas.slug}/ first).`
          );
        } else if (result === 'conflict-held') {
          console.warn(
            `[sync/${canvas.slug}] shared-doc: a local edit overlaps the project's newer version — ` +
              'both kept; the canvas waits for a resolving save.'
          );
        } else if (result === 'conflict-local-wins' || result === 'conflict-hub-wins') {
          console.warn(
            `[sync/${canvas.slug}] shared-doc: diverged — kept the ${
              result === 'conflict-local-wins' ? 'local' : 'hub'
            } version (newest-wins); the other is in _history/${canvas.slug}/ — recover via /design:rollback.`
          );
        }
        // Then materialize the converged doc to disk (safe — never clobbers
        // non-empty local with an empty doc value).
        projection.reconcile();
      } else if (agent) {
        await agent.reconcile();
        if (adoptOnce) {
          adoptReconciled++;
          if (adoptReconciled === adoptTarget) {
            // All canvases adopted — clear the flag from .design/config.json
            // so re-running serve doesn't re-trigger. DDR-054 §2i.
            clearAdoptFlag(ctx);
          }
        }
      }
      // The path travels back OUT — re-stamped post-reconcile as the belt to
      // connectCanvas's pre-handshake braces (fix 5): this also covers a PULLED
      // canvas, whose real local path exists only after relocatePulled ran.
      stampFromLocalFile(provider.document, canvasPaths.html);

      // DDR-102 — honest status: the handshake + reconcile completed.
      mon.noteDocState(canvas.slug, 'connected');
      mon.noteSyncActivity(canvas.slug);
      lastPromotionAt = stallNow();
      forcedReconnects = 0;
      // F1 — a completed handshake IS progress: a renewal actually helped, so
      // the no-progress cap resets. Without this a healthy link that renews
      // legitimately every 12 h would burn one cap slot per renewal forever.
      renewalsSinceProgress = 0;
    };

    /**
     * `handleSynced`, with the one guarantee its body cannot make for itself.
     *
     * Everything from `migrateSeed` to `agent.reconcile()` can throw, and the
     * rejection was swallowed by `settleWait` — so a document whose reconcile
     * failed never reached the `connected` line and sat on whatever its last
     * verdict was, forever, with nothing on screen or in the log saying why.
     * A reconcile failure is a real failure and is now LOUD; it leaves the
     * document `pending` (set at the top of `handleSynced`), which is what it
     * is: connected to the hub, not yet settled on disk.
     */
    const runHandleSynced = async (
      canvas: CanvasDescriptor,
      canvasPaths: import('./agent.ts').CanvasSyncPaths,
      provider: SyncProvider
    ): Promise<void> => {
      try {
        await handleSynced(canvas, canvasPaths, provider);
      } catch (err) {
        console.error(`[sync/${canvas.slug}] post-handshake reconcile failed:`, err);
      }
    };

    /**
     * A DOCUMENT THAT RE-HANDSHAKES IS A SYNCED DOCUMENT AGAIN.
     *
     * The bug this closes (issue #118), stated plainly: `noteDocState(slug,
     * 'connected')` had exactly ONE call site — the post-handshake reconcile
     * inside `connectCanvas`, which runs at attach, adopt and auth-re-probe and
     * at no other time. A dropped socket demotes every `connected` document to
     * `pending` (`noteProviderStatus`, deliberately — a document whose socket is
     * gone is not a synced document), and NOTHING re-promoted it when the socket
     * came back. The demotion was therefore permanent for the life of the
     * runtime: observed live as `state:"online", docs:{synced:0, pending:85}`
     * fifteen minutes after a boot whose own log line read `85/87 synced`.
     *
     * Downstream that reads as the worst kind of wrong: `syncPresentation` sees
     * "connected to the hub, zero documents settled, and it has been like that a
     * while" and reports a STALL blamed on the credential — so the remedy the
     * product offered (reconnect the workspace) was the one thing that could not
     * help, and the Resync it prompts re-handshakes every document against a
     * cold cell and lands on `offline`.
     *
     * What this does NOT do is re-run `handleSynced`. That path carries
     * migrate-seed, cold-start divergence resolution and history snapshots — a
     * one-time authoritative seed, correctly named as such, and firing it for
     * every canvas on every reconnect would turn a network blip into a
     * conflict-resolution storm. The honest signal is narrower and sufficient:
     * the hub completed a sync handshake for THIS document, so it is connected
     * again. Nothing on disk is touched.
     *
     * Single-flight per slug — a flapping socket must not stack one pending
     * promise per transition — and every guard is re-checked AFTER the await,
     * because a runtime can stop, and a canvas can be released, while we wait.
     */
    const repromoting = new Set<string>();
    const repromoteOnReconnect = async (slug: string, provider: SyncProvider): Promise<void> => {
      if (stopped || repromoting.has(slug)) return;
      // REFUSED IS REFUSED, WHATEVER THE CLASS.
      //
      // This guard read `rejectedPermanent`, and that map holds only the two
      // PERMANENT classes — `generic` and `rate-limit` keep their provider
      // until the transient retry swaps it, and never enter it. `generic` is what
      // EVERY pre-DDR-102 hub sends. So a refusal in a transient class passed
      // straight through this guard and got overwritten with `connected`
      // (attacker review 2026-09-03, F3): the hub was dropping this document's
      // writes while the panel rendered it green, `docs.rejected` fell back to
      // 0, and the `refused` branch — plus the offline-long "git push as
      // backup" escalation — could never fire. `rejectedAny` is the honest set:
      // every class enters it, `clearRejection` is the only thing that empties
      // it, and it is checked on BOTH sides of the await because the refusal
      // that matters is the one that lands while we are waiting.
      if (rejectedAny.has(slug)) return;
      repromoting.add(slug);
      try {
        // BOUNDED, because `onceSynced()` can never settle.
        //
        // `handleAuthFailure` on a permanent class calls `provider.destroy()`,
        // and destroy emits `destroy`, never `synced` — so the promise below
        // stays pending for the life of the process, `finally` never runs, and
        // the slug stays latched in `repromoting` forever. Every later genuine
        // reconnect for that document would then return at the guard above:
        // issue #118 recreated per-document, permanently, by its own fix
        // (attacker review 2026-09-03, F4). `settleWait` already exists for
        // exactly this ("never hangs the summary on an auth-rejected provider
        // whose handshake never completes") — reuse it rather than invent a
        // second ceiling.
        //
        // `settleWait` resolves on the TIMEOUT as well as on success, so the
        // flag is what separates "the handshake landed" from "we stopped
        // waiting for it". Without it the timeout would promote the document.
        let landed = false;
        // The ceiling below stops us WAITING; the abort is what stops us
        // LISTENING. Skipping it leaked a `synced` listener + closure per
        // abandoned wait, forever (N2) — invisible while the latch bug meant we
        // never retried, unbounded once that was fixed.
        const giveUp = new AbortController();
        try {
          await settleWait(
            provider.onceSynced(giveUp.signal).then(() => {
              landed = true;
            })
          );
        } finally {
          giveUp.abort();
        }
        if (!landed || stopped) return;
        // Still ours, still not refused — either can have changed in flight.
        if (providers.get(slug) !== provider || rejectedAny.has(slug)) return;
        // ONE mutator, not two. `noteSyncActivity` promotes pending→connected
        // AND stamps the clock in a single emit, and it is the one that refuses
        // to resurrect an `auth-rejected` document — so it is both cheaper and
        // safer here than pairing it with `noteDocState`. Every emit is a
        // synchronous `_sync.json` write plus a fan-out to every open tab, and
        // `noteSyncActivity` has no change-dedupe of its own: on an 85-canvas
        // project the pair cost ~340 writes per hub-driven flap against ~170
        // for the demotion alone (defender F4 / attacker F5).
        //
        // Residual, stated rather than hidden: a completed handshake is not
        // proof that a byte was persisted, so a hub that flaps the socket and
        // completes empty sync steps can keep `lastSyncAt` fresh. That is
        // narrower than the socket-transition stamp this change removed from
        // `goOnline`, but it is the same shape, and it wants a separate
        // `noteHandshake()` the day the monitor grows one.
        mon.noteSyncActivity(slug);
        lastPromotionAt = stallNow();
        // A recovery that WORKED must not leave the floor ratcheted. Without
        // this, seven stall-and-recover cycles over a long session pin the
        // watchdog's floor at its 30-minute cap, so the next genuine stall waits
        // half an hour for help (verification review 2026-09-03, N3).
        forcedReconnects = 0;
        // A completed handshake is progress, exactly as it is on the first
        // connect — see the `renewalsSinceProgress` reset in `handleSynced`.
        renewalsSinceProgress = 0;
      } finally {
        repromoting.delete(slug);
      }
    };

    /** onceSynced() with the boot-settle ceiling — never hangs the summary on
     *  an auth-rejected provider (whose handshake never completes). */
    const settleWait = (p: Promise<void>): Promise<void> =>
      new Promise<void>((resolve) => {
        const h = authSetTimer(() => {
          settleTimers.delete(h);
          resolve();
        }, settleTimeoutMs);
        settleTimers.add(h);
        p.then(
          () => {
            settleTimers.delete(h);
            authClearTimer(h);
            resolve();
          },
          () => {
            settleTimers.delete(h);
            authClearTimer(h);
            resolve();
          }
        );
      });
    const bootWaits: Promise<void>[] = [];

    /**
     * Create + wire a provider for a canvas. Used by the boot loop and by the
     * permanent-rejection re-probe (which passes the EXISTING doc so the
     * agent/projection wiring — doc-scoped — survives the provider swap).
     */
    /**
     * Re-decide where a PULLED canvas goes, now that its document has synced.
     *
     * The listing (`GET /api/documents`) carries names and byte counts only —
     * the path lives INSIDE the document, so it cannot be known when the target
     * is first computed. This runs in the gap: after the handshake, before
     * anything is written. Nothing is on disk yet for a pulled canvas, so this
     * is a decision rather than a move.
     *
     * Local canvases never reach here. Their path comes from this disk, and
     * letting a remote value relocate them is the same hazard the hub refuses
     * with `pathIndex` — a peer moving another peer's work.
     */
    const relocatePulled = (
      canvas: CanvasDescriptor,
      canvasPaths: import('./agent.ts').CanvasSyncPaths,
      doc: Y.Doc
    ): boolean => {
      if (!pulledSlugs.has(canvas.slug)) return true;
      // A retired document (codec stampMovedTo) is not a canvas to place — its
      // content lives at the new path in a different document. Deciding a
      // location here would materialise a ghost on a machine pulling the
      // project down fresh; handleSynced releases it a moment later.
      if (movedToFromDoc(doc) !== null) return true;
      const resolved = resolvePulledTarget({
        slug: canvas.slug,
        // The document's own record first (it is what a move rewrites), the
        // project's manifest when the document has not carried one yet.
        path: canvasPathFromDoc(doc) ?? manifestPathFor(docNameFor(canvas.slug), canvas.slug),
        designRoot: ctx.paths.designRoot,
        designRel: ctx.paths.designRel,
        canvasGroups: ctx.cfg.canvasGroups,
        join: path.join,
        resolve: path.resolve,
        sep: path.sep,
        realpath: realpathOfDeepestExisting,
        // The fresh-link relaxation is boot-only, per canvas — see
        // `strictPullSlugs` for why reading `pathOpts` alone is not enough.
        allowUndeclaredGroup: undeclaredGate.accepts({ strict: strictPullSlugs.has(canvas.slug) }),
        onRefused: (reason) => pathOpts.onRefused(canvas.slug, reason),
      });
      // A DOCUMENT WHOSE PATH WAS REFUSED IS NOT A DOCUMENT TO WRITE SOMEWHERE
      // ELSE. Falling through here left the descriptor on the PROVISIONAL
      // target — `<group>/<rest-of-slug>.tsx` — and the reconcile below then
      // materialised the document there. Since `canvasSlugFromRel` is lossy
      // (`ui/Desk A.tsx` → `ui-desk_a`), that provisional name is a DIFFERENT
      // file from the one the document names, so the peer ended up holding the
      // canvas twice: `ui/Desk A.tsx` (correct) and `ui/desk_a.tsx` (a ghost).
      // Both then flatten to one slug, which is a collision — and a collision
      // takes the canvas OUT of sync on that machine entirely. The refusal has
      // to end the pull, not redirect it.
      if (!resolved) return false;

      // NEVER ONTO A FILE THAT ALREADY EXISTS.
      //
      // `relocatePulled`'s premise is that nothing is on disk for a pulled
      // canvas — but "pulled" only means "no LOCAL DESCRIPTOR", and `scanCanvases`
      // omits a canvas whose `.meta.json` says `syncable: false` (a security
      // opt-out) or whose `.tsx` the sandbox gate excluded. Such a canvas is
      // classified hub-only and pulled, and before this feature that was benign:
      // the body landed flat at the design root, inside no canvas group, loaded
      // by nothing. Honouring a remote path would land it on the real file and
      // let a hub overwrite exactly the canvas the user opted OUT of syncing.
      // The same admission the provisional target already passed, re-asked of
      // the destination the document actually chose.
      if (resolved.fromPath && !admitPullTarget(ctx, canvas.slug, resolved.bodyAbs)) return false;
      // The TOP-level component only — `canvasGroups` names a group, not every
      // folder inside it (`ui/2026/social/x.tsx` declares `ui`). A body that
      // landed at the design root has no group and teaches nothing.
      const [group, ...rest] = path
        .relative(ctx.paths.designRoot, resolved.bodyAbs)
        .split(path.sep);
      if (group && rest.length > 0) noteLearnedGroup(group);
      if (resolved.bodyAbs === canvas.html) return true;
      const next = descriptorFor(canvas.slug, resolved.bodyAbs);
      // Mutated in place: the descriptor and the paths object are already held
      // by the status surfaces and by the setup closure below, and handing them
      // a second object would leave half the runtime writing to the old path.
      Object.assign(canvas, next);
      canvasPaths.html = next.html;
      canvasPaths.meta = next.meta;
      canvasPaths.css = next.css;
      console.log(
        `[sync/${canvas.slug}] pulled into ${path.relative(ctx.paths.designRoot, next.html)}`
      );
      // RE-MARK NOW, not at the end of boot. The markers were computed from the
      // provisional descriptor set and the descriptors are mutated in place
      // here, so between this line and the end of boot the `_untrusted` index
      // would name a file that does not exist while the hub-pushed body it
      // exists to flag sits somewhere unlisted. Deferring the re-mark to the
      // boot-settle handler leaves exactly that window open — and that handler
      // is fire-and-forget, so a short-lived process never reaches it at all.
      // One small write per relocation is the right price for a marker that is
      // never wrong.
      markUntrusted();
      return true;
    };

    const connectCanvas = async (
      canvas: CanvasDescriptor,
      canvasPaths: import('./agent.ts').CanvasSyncPaths,
      document?: Y.Doc,
      setup?: (provider: SyncProvider) => void,
      /**
       * Does this connect belong to the BOOT set?
       *
       * Only a boot connect may enqueue a `bootWaits` entry. The boot summary
       * (`Promise.allSettled(bootWaits)`) is a one-shot report about the set the
       * runtime opened at start; a canvas adopted later must never be able to
       * join a list that has already been awaited — and, once discovery is
       * continuous, an unbounded stream of them would grow that array for the
       * life of the process. Defaults true so the re-probe path (which has
       * always pushed) is byte-for-byte unchanged.
       */
      boot = true
    ): Promise<SyncProvider> => {
      const provider = await providerFactory({
        url: linkedHub.url,
        token,
        documentName: docNameFor(canvas.slug),
        document,
        format: declared(),
      });
      providers.set(canvas.slug, provider);
      // ANY change to a synced document is activity — a local edit unparks a
      // parked desktop, and a peer's edit arriving keeps a live collaboration
      // connected rather than parking under it.
      const onDocUpdate = (): void => noteParkActivity('localEdit', `canvas ${canvas.slug}`);
      provider.document.on('update', onDocUpdate);
      noteDetach(statusDetaches, canvas.slug, () => provider.document.off('update', onDocUpdate));
      // Fix 5 (sync RCA 2026-08-10): stamp the canvas path BEFORE the
      // handshake, not only after reconcile. The path derives from this peer's
      // real local file, so it is known NOW — and the hub's FIRST
      // onDocumentStored must see it, or it memoises a flat fallback in its
      // pathIndex and a stub is born. Pulled canvases are the one exception:
      // their local path is a guess until the document arrives, and a guessed
      // stamp would be laundered into every other peer (handleSynced stamps
      // them after relocatePulled instead).
      if (!pulledSlugs.has(canvas.slug)) {
        stampFromLocalFile(provider.document, canvasPaths.html);
      }
      // First-connect setup (agent/projection creation + doc-scoped wiring)
      // MUST run before handleSynced — that function resolves the
      // agent/projection from the maps, and a test stub's onceSynced can
      // settle on the very next microtask.
      //
      // For a PULLED canvas it must run AFTER the handshake instead, because
      // the agent is constructed around a body path this peer cannot know until
      // the document arrives. Ordering, not skipping: the two still happen in
      // the same order relative to each other.
      const deferSetup = !!setup && pulledSlugs.has(canvas.slug);
      if (!deferSetup) setup?.(provider);
      else if (setup) owedSetups.set(canvas.slug, setup);

      // Task 8 — feed this provider's WS status into the offline monitor.
      // Per-provider, so a socket that never dropped never triggers a poll.
      let wasDisconnected = false;
      if (provider.onStatus) {
        noteDetach(
          statusDetaches,
          canvas.slug,
          provider.onStatus((s) => {
            mon.noteProviderStatus(canvas.slug, s);
            // COMING BACK IS THE MOMENT MOST LIKELY TO HAVE MISSED SOMETHING.
            //
            // A peer that was away for an hour has an hour of other people's
            // canvases to learn about, and making it sit out the poll interval
            // ON TOP of the outage is the one wait that is both longest and
            // least excusable. The signal is the socket returning, taken from
            // the provider rather than from the monitor's snapshot: a caller
            // that injects its own monitor (every test, and anything later)
            // would otherwise silently lose this.
            //
            // A reconnect storm is N providers reporting at once —
            // `pollRemoteSoon` coalesces them into one request.
            //
            // COOLED (F-12, post-1.0 burn-down): a reconnect is not purely
            // locally caused — a hub that churns the WebSocket drives this
            // trigger at whatever the provider's backoff allows, and the poke
            // cooldown never saw it. The cooled path already gives the shape
            // wanted here: a genuine one-off reconnect (nothing poked
            // recently) runs immediately; a churn folds into the scheduled
            // tick, costing latency and never correctness.
            if (s === 'connected' && wasDisconnected) {
              pollRemoteSoon({ cooled: true });
              // …and re-establish this DOCUMENT's truth, not just the project's.
              // The poll above asks the hub what canvases exist; it says nothing
              // about whether THIS one is synced again, and for a long time
              // nothing did. See `repromoteOnReconnect`.
              void repromoteOnReconnect(canvas.slug, provider);
            }
            wasDisconnected = s !== 'connected';
          })
        );
      } else {
        // No status events (test stub) — treat as connected so the monitor
        // doesn't sit in the boot 'connecting' state forever.
        mon.noteProviderStatus(canvas.slug, 'connected');
      }
      // DDR-102 — classify + aggregate hub auth rejections.
      if (provider.onAuthFailed) {
        noteDetach(
          statusDetaches,
          canvas.slug,
          provider.onAuthFailed(({ reason }) =>
            handleAuthFailure(canvas, canvasPaths, provider, reason)
          )
        );
      }
      // Task 5 — bridge the provider's hub-synced Awareness to the Room so
      // browser cursors relay cross-machine. No-op when the provider exposes
      // no awareness or no registry was passed (file-sync-only tests).
      if (opts.registry && provider.awareness) {
        noteDetach(
          awarenessDetaches,
          canvas.slug,
          // T5.2 (#165) — a hub-relayed presence role is kept only from a hub that stamps roles: a
          // cell pairing dials its own hub (the same image), anything else must say so in /health.
          opts.registry.attachHubAwareness(canvas.slug, provider.awareness, {
            rolesVouched: () => cellPairing !== null || hasPresenceRoleV1(hubHealthCaps),
          })
        );
      }
      // Cold-start reconcile fires once the provider has hub state.
      const synced = provider.onceSynced().then(async () => {
        if (deferSetup) {
          // A DOCUMENT THAT DOES NOT NAME ITS PATH YET, UNDER A MANIFEST THAT
          // PREDATES IT. A canvas created a moment ago is listed before this
          // copy's last bootstrap knew it, and its document can answer the
          // handshake before the accepted write that carries its path — so
          // neither source names the path and the slug fallback (lowercase)
          // would be written for good (surface run 2026-09-16: two long-running
          // copies held `ui/surfaceassetsbusy.tsx`). Ask the project once.
          if (
            acceptedOn() &&
            canvasPathFromDoc(provider.document) === null &&
            manifestPathFor(docNameFor(canvas.slug), canvas.slug) === null
          ) {
            await acceptedLink?.refresh().catch(() => null);
          }
          if (stopped) return;
          // Settled either way below — run, or the canvas is released.
          owedSetups.delete(canvas.slug);
          // Abandon before `setup?.()`, so no projection and no agent is ever
          // built for a canvas we are not going to place — nothing exists that
          // could flush the document onto the provisional path on the way out.
          if (!relocatePulled(canvas, canvasPaths, provider.document)) {
            pulledSlugs.delete(canvas.slug);
            if (canvas.html) refusedPulls.set(canvas.slug, canvas.html);
            // The document names a path we would not write to — which on a cell
            // usually means the file is already there. See `nudgeRescanFor`.
            nudgeRescanFor(canvas.slug);
            return releaseOne(canvas.slug).then(() => undefined);
          }
          setup?.(provider);
        }
        return runHandleSynced(canvas, canvasPaths, provider);
      });
      if (boot) bootWaits.push(settleWait(synced));
      return provider;
    };

    /**
     * Take ownership of ONE canvas: pin its shared doc if there is one, open a
     * provider, and build the disk handler behind it.
     *
     * Extracted from the boot loop so the SAME path can be reached after boot —
     * document discovery is continuous, not a snapshot taken at `start()`, and a
     * canvas that appears later must be adopted by exactly this code rather than
     * by a second, drifting copy of it. Every branch below is the boot
     * behaviour, unchanged; `boot` only decides whether the connect joins the
     * one-shot boot summary.
     */
    const attachCanvas = async (canvas: CanvasDescriptor, boot: boolean): Promise<void> => {
      try {
        // By reference — `relocatePulled` mutates this object in place.
        descriptors.set(canvas.slug, canvas);
        // Phase 9.2 (DDR-064) — when sharedDoc is on, the provider attaches to
        // the collab room's single Y.Doc (registry.getDoc) instead of a fresh
        // one, so browser edits flow straight into the doc that syncs to the
        // hub — no disk hop, no relay, no clobber. Pin the room so the
        // last-browser-leaves drop can't destroy the doc out from under the
        // provider. NB: cold-start seeding of a divergent local+hub doc is the
        // duplication trap (Risk 1) — made safe by Phase E (migrate-seed); the
        // flag stays OFF until then.
        // fix/205 — a room left over from an earlier attach of this slug (no
        // provider pins it, no browser is in it) holds that earlier doc's
        // lineage. Never re-attach to it: start from a fresh doc, as at boot.
        if (useSharedDoc) await opts.registry?.discard?.(canvas.slug);
        const sharedYDoc = useSharedDoc ? opts.registry?.getDoc?.(canvas.slug) : undefined;
        if (useSharedDoc && sharedYDoc) {
          opts.registry?.pin?.(canvas.slug);
          pinnedSlugs.add(canvas.slug);
        }
        const canvasPaths = {
          html: canvas.html,
          comments: canvas.comments,
          annotations: canvas.annotations,
          meta: canvas.meta,
          css: canvas.css,
        };
        mon.noteDocState(canvas.slug, 'pending');
        await connectCanvas(
          canvas,
          canvasPaths,
          sharedYDoc,
          (provider) => {
            // Phase 9.2 (DDR-064) — the disk handler. Under sharedDoc it's a
            // loop-free projection (html/css/meta doc→file + all-types file→doc;
            // the collab room keeps comments/annotations doc→file, so no
            // double-write). Flag-OFF keeps the proven two-doc agent. Created
            // ONCE here (first connect) — a DDR-102 re-probe swaps only the
            // provider; everything below is doc-scoped and survives.
            let agent: CanvasSyncAgent | undefined;
            if (useSharedDoc && sharedYDoc) {
              const projection = createDocProjection({
                slug: canvas.slug,
                doc: provider.document,
                paths: canvasPaths,
                echoGuard,
                journal: journal ?? undefined,
                historyDir: path.join(ctx.paths.historyDir, canvas.slug),
                waitForReconcile: true,
                ...(acceptedLink
                  ? {
                      accepted: acceptedLink.laneLink(canvas.slug),
                      revisionBarrier,
                      replayOp: (op: SourceOp, head: string) =>
                        replaySourceOp(canvas.html, op, head),
                      onAccepted: ({
                        lane,
                        value,
                        actionId,
                      }: {
                        lane: string;
                        value: string;
                        actionId: string;
                      }) => noteAcceptedContent(canvas.slug, lane, value, actionId),
                      onRevisionApplied: (rev: number) => store.noteAppliedRevision?.(rev),
                    }
                  : {}),
                // A write the hub would drop is held, never made (see isWritable).
                // V2-1.12 §5.6 — and nothing goes up while the project uses a
                // format this build does not write (pulls continue).
                ...(provider.isWritable
                  ? {
                      canWriteDoc: () => provider.isWritable?.() !== false && !outboundPaused(),
                      onWriteBlocked: () => void refreshAcceptedMode(),
                    }
                  : { canWriteDoc: () => !outboundPaused() }),
                onRecovered: () => store.clearSourceConflict(canvas.slug),
                onConflict: (info) => {
                  store.addConflict(info);
                  store.notice({
                    id: `source-conflict-${canvas.slug}`,
                    severity: 'warn',
                    text: `Source sync blocked for ${canvas.slug}. The local file was kept because ${
                      info.reason === 'invalid-source'
                        ? 'the source has syntax errors or duplicate declarations'
                        : info.reason === 'local-edit'
                          ? 'a local edit overlaps an incoming change'
                          : info.reason === 'merge-budget'
                            ? 'the edit is too large to merge safely'
                            : 'a recovery copy could not be saved'
                    }. ${info.snapshotFailed ? 'Recovery could not be saved; check disk space and history write access.' : `Recovery copies are in _history/${canvas.slug}/sync-recovery/.`}`,
                  });
                },
                // Cell pairing only — see the DocProjectionOptions.onWrote doc.
                // The synthetic event is delayed by the same margin the container
                // write bridge uses, so a watcher that DOES fire wins the race and
                // the HMR broadcaster's per-file coalescing collapses the pair
                // into one `canvas-hmr`. The projector's own echo guard drops the
                // resulting file→doc read, so this cannot loop.
                onWrote: (abs: string) => {
                  // Tell the canvas layer this write carries the PROJECT's
                  // version — possibly a teammate's change merged under this
                  // person's own — so an open canvas never discards its reload
                  // as the echo of an optimistic edit (hmr-broadcast `remote`).
                  const rel = path.relative(ctx.paths.designRoot, abs).split(path.sep).join('/');
                  if (rel && !rel.startsWith('..')) ctx.bus.emit('sync:projected', rel);
                  if (cellPairing) announceWrite(abs);
                },
              });
              projection.start();
              projections.set(canvas.slug, projection);
            } else {
              const relBody = path.relative(ctx.paths.repoRoot, canvas.html);
              agent = createCanvasSyncAgent({
                slug: canvas.slug,
                doc: provider.document,
                paths: canvasPaths,
                echoGuard,
                adopt: adoptOnce,
                journal: journal ?? undefined,
                commentLedger: commentLedgerFor(ctx.paths.designRoot),
                commentsConfirmed: () => {
                  const p = provider as unknown as {
                    synced?: boolean;
                    hasUnsyncedChanges?: boolean;
                  };
                  return p.synced === true && p.hasUnsyncedChanges === false;
                },
                snapshot: async (content, reason) => {
                  try {
                    const snap = await history.writeSnapshot(relBody, content, reason);
                    return snap.ts;
                  } catch {
                    return null; // best-effort — resolution proceeds without refs
                  }
                },
                onConflict: (info) => store.addConflict(info),
                formatFirstSight: firstSightFor(canvas.slug),
              });
              agent.start();
              agents.set(canvas.slug, agent);
            }
            // The move protocol's receiving half — a `movedTo` stamp arriving
            // on this doc means another machine moved the canvas; park the
            // stale local copy and let go. (The write-inert guards in
            // agent/projection are the belt; this is the braces that also
            // cleans up.)
            watchForRetirement(canvas.slug, provider.document);

            // THE HUB SAYS THE SAVE MODE CHANGED — on this document's own
            // socket, ahead of closing it, so the switch is learned before any
            // further local change is made (DDR-241 §7 switch ordering).
            // V2-1.12 §5.5 — the same envelope carries the project FORMAT.
            // Heard on every link (legacy and accepted), since a flip is
            // independent of the save mode.
            if (provider.onStateless) {
              noteDetach(
                statusDetaches,
                canvas.slug,
                provider.onStateless((payload) => {
                  let msg: { type?: unknown; formatVersion?: unknown; epoch?: unknown } | null =
                    null;
                  try {
                    msg = JSON.parse(payload);
                  } catch {
                    return;
                  }
                  if (msg?.type === 'maude.access' || msg?.type === 'maude.access-request') {
                    hearAccess(payload);
                    return;
                  }
                  if (msg?.type !== 'maude.mode') return;
                  const fv = formatFromHub(msg);
                  if (fv !== null)
                    noteHubFormatSeen(fv, typeof msg.epoch === 'number' ? msg.epoch : undefined);
                })
              );
            }
            if (acceptedLink && provider.onStateless) {
              noteDetach(
                statusDetaches,
                canvas.slug,
                provider.onStateless((payload) => {
                  let msg: { type?: unknown; mode?: unknown } | null = null;
                  try {
                    msg = JSON.parse(payload);
                  } catch {
                    return;
                  }
                  if (msg?.type !== 'maude.mode') return;
                  if (msg.mode === 'transactions' || msg.mode === 'legacy') {
                    const writable = (msg as { writable?: unknown }).writable;
                    if (typeof writable === 'boolean') provider.noteWritable?.(writable);
                    acceptedLink.noteMode(msg.mode);
                    void refreshAcceptedMode();
                  }
                })
              );
            }
            if (provider.onAuthenticated) {
              const slug = canvas.slug;
              noteDetach(
                statusDetaches,
                slug,
                provider.onAuthenticated(() => projections.get(slug)?.retryDeferred())
              );
            }

            // ACCEPTED-REPLICA TRIPWIRE (DDR-241 §7, plan T6/T12). In
            // transactions mode the hub drops every update this connection
            // sends, so a local write here never reaches the project and the
            // replica silently diverges. Nothing is supposed to do it; this is
            // how we find out if something does.
            if (acceptedLink && provider.isRemoteOrigin) {
              const slug = canvas.slug;
              const onAny = (_u: Uint8Array, origin: unknown) => {
                if (!acceptedOn() || provider.isRemoteOrigin?.(origin)) return;
                acceptedWriteViolations += 1;
                console.error(
                  `[sync/${slug}] a local write reached the accepted replica (origin: ${describeOrigin(origin)}) — it cannot reach the project.`
                );
              };
              provider.document.on('update', onAny);
              noteDetach(statusDetaches, slug, () => provider.document.off('update', onAny));
            }

            // Count local edits (agent-origin doc updates) toward queuedOps while
            // the hub is unreachable — the banner's "N edits queued" figure. Under
            // sharedDoc there is no agent origin to key off (browser edits carry a
            // RoomConn origin); queued-edit counting in that mode is a known gap
            // (offline-banner accuracy only, not data) deferred past Phase C.
            if (agent) {
              const agentOrigin = agent.origin;
              const onLocalUpdate = (_u: Uint8Array, origin: unknown) => {
                if (origin === agentOrigin) mon.noteLocalEdit();
              };
              provider.document.on('update', onLocalUpdate);
              noteDetach(statusDetaches, canvas.slug, () =>
                provider.document.off('update', onLocalUpdate)
              );
            }

            // Relay hub-pushed comment/annotation changes straight into the live
            // room — IN-PROCESS + synchronous, so the room's in-memory doc is
            // updated BEFORE its 800ms persist timer can flush stale pre-sync state
            // back over the file (the disk-mediated re-seed in createCollab loses
            // that race under an actively-edited peer; this is the tight path that
            // actually closes the "comment reverts" clobber). Wholesale-replace via
            // syncRoomFrom* → no duplication. Skip agent-origin updates (our own
            // disk→doc apply — the file is authoritative there; a local design:edit
            // reaches the room via createCollab's fs hook instead).
            //
            // CRITICAL: observe the comment + annotation Y-types SEPARATELY, not the
            // whole-doc update. A whole-doc relay re-applies BOTH types on every
            // change, so a comment sync would re-push the (stale) annotation and
            // clobber an annotation the peer just drew but hasn't synced yet — and
            // vice versa. Per-type observers keep the two lanes independent.
            //
            // Phase 9.2 (DDR-064): under sharedDoc the provider IS attached to the
            // room's doc, so there is no second doc to relay into — the room already
            // has every change. Skipping the relay is what RETIRES the
            // wholesale-replace clobber path (the Phase 9.1 ceiling): with one doc,
            // CRDT merge handles concurrency, no last-writer-wins blob copy.
            const reg = opts.registry;
            if (!useSharedDoc && agent && reg?.syncRoomFromComments) {
              const agentOrigin = agent.origin;
              const slug = canvas.slug;
              const provComments = provider.document.getArray(Y_TYPES.comments);
              // DDR-242 — the annotations replica: relay the board, the room
              // diffs it per element (writeReplica), so only changes cross.
              const provAnn = provider.document.getMap(REPLICA_TYPE);
              const onComments = (_e: unknown, tx: { origin: unknown }) => {
                if (tx.origin === agentOrigin) return;
                reg.syncRoomFromComments?.(slug, provComments.toArray());
              };
              const onAnn = (_e: unknown, tx: { origin: unknown }) => {
                if (tx.origin === agentOrigin) return;
                const board = replicaBoardText(provider.document);
                if (board !== null) reg.syncRoomFromAnnotations?.(slug, board);
              };
              provComments.observe(onComments);
              provAnn.observeDeep(onAnn);
              noteDetach(statusDetaches, canvas.slug, () => {
                provComments.unobserve(onComments);
                provAnn.unobserveDeep(onAnn);
              });
            }
          },
          boot
        );
      } catch (err) {
        console.error(`[sync/${canvas.slug}] failed to start:`, err);
      }
    };

    attachOne = attachCanvas;

    for (const canvas of canvases) {
      await attachCanvas(canvas, true);
    }

    // Persist an initial status snapshot so `_sync.json` exists — and `maude
    // design status` + the browser banner report "agent running" — from the
    // moment serve boots. The ConnectionMonitor only emits on *transitions* and
    // starts in 'online', so on a clean fast localhost connect (provider
    // reaches 'connected' at/before subscribe → no transition fires) nothing
    // would otherwise be written, and status would read "idle / sync agent not
    // running" while sync is in fact healthy. This was the observed bug.
    store.update(mon.snapshot());

    // DDR-102 — honest boot output. The old single line printed
    // "83/83 canvas(es) syncing" BEFORE any handshake completed; per-canvas
    // auth rejections were invisible. Print a short linking line now and the
    // real summary once the handshakes settle (or the 15 s ceiling passes —
    // auth-rejected providers never resolve onceSynced, so the ceiling keeps
    // boot from hanging). Late canvases just update `_sync.json`.
    console.log(
      `[sync] linking to ${linkedHub.url} (${canvases.length} canvases)…${useSharedDoc ? ' (shared-doc)' : ''}${adoptOnce ? ' (adopt mode — pushing local up)' : ''}`
    );
    void Promise.allSettled(bootWaits).then(() => {
      if (stopped) return;
      const snap = mon.snapshot();
      const docs = snap.docs ?? { synced: 0, pending: 0, rejected: 0 };
      const parts = [`${docs.synced}/${canvases.length} synced`];
      if (docs.rejected > 0) {
        const sample = (snap.rejectedSlugs ?? []).slice(0, 3).join(', ');
        const classes = [...new Set(rejectedReasons.values())].join('/') || 'unknown';
        parts.push(
          `${docs.rejected} auth-rejected (${sample}${docs.rejected > 3 ? ', …' : ''} — ${classes})`
        );
      }
      if (docs.pending > 0) parts.push(`${docs.pending} pending`);
      console.log(
        `[sync] ${linkedHub.url}: ${parts.join(' · ')} · shared-doc:${useSharedDoc ? 'on' : 'off'}`
      );
      // What this run brought DOWN, recorded for `_sync.json` and the UI.
      //
      // This used to record `remoteDiff` under the name `remoteGap` — "what the
      // project has that this machine does not". By the time it ran, that was
      // false: the diff is taken BEFORE providers are built and recorded after
      // the pull, so it named exactly the canvases that had just arrived and
      // were sitting on disk. `pulled` is the same list under the name that is
      // true, and it is the fact the user is told to act on.
      notePulledAll();
      // Re-mark from the FINAL descriptors — `relocatePulled` mutates them in
      // place after each handshake, and the markers are the one consumer that
      // read them before that and would otherwise never read them again.
      markUntrusted();

      // DDR-217 (fix 6) — mirror local assets up AFTER the handshakes settle
      // (they carry the canvases; assets ride behind, never in front). Not
      // under pairing: a cell's assets are already on the cell. Fire-and-forget
      // — a miss is retried on the next boot for free. Journal-less hubs only:
      // on a Sync v2 hub the plane's first pass carries the same moment.
      if (!cellPairing && !stopped) {
        scheduleLegacyPush(linkedHub.url);
      }
    });

    // ─── DISCOVERY IS CONTINUOUS FROM HERE ────────────────────────────────
    //
    // Everything above is the BOOT set. `canvas-list-watch.ts` already notices
    // when the openable-canvas set changes on disk from ANY source (the API, the
    // ACP agent, a terminal `cp`, `git checkout`, or the hub's own workspace
    // agent writing a peer's new canvas into a cell's checkout) and emits
    // `canvas-list-update`. Nothing was listening on behalf of sync. This is
    // that listener.
    //
    // The payload is used ONLY as a nudge — never as data. See `discovery.ts`
    // for why the authoritative answer is a full rescan through the same
    // `scanCanvases` boot used.
    const rescan = createRescanScheduler({
      debounceMs: DISCOVERY_DEBOUNCE_MS,
      onError: (err) => console.error('[sync] canvas rescan failed:', err),
      run: async () => {
        if (stopped) return;
        // An explicit canvas list (test injection) means the caller owns
        // membership; rescanning would silently overrule them.
        if (opts.canvases) return;
        const fresh = await scanCanvases(ctx, scanOpts());
        const admitted = admitCanvases(fresh.canvases, useSharedDoc, {
          docNameOf: docNameFor,
          onCollisions: reportCollisions,
        });
        const bySlug = new Map(admitted.map((c) => [c.slug, c]));
        // THE PULL PIN IS A RACE GUARD, NOT A PERMANENT EXEMPTION.
        //
        // A pulled canvas is kept out of `removed` because its body is written
        // AFTER the handshake, so a scan taken in that window is not evidence
        // it left the project. That window closes the moment the file exists —
        // and the pin was never released, so it did not close at all. The cost
        // is exactly the control this file calls "a security opt-out a hub must
        // not be able to flip": a pulled canvas whose `.meta.json` says
        // `syncable: false` was dropped by the scan, held by the pin, and kept
        // receiving hub writes for the life of the process. On a cell that is
        // days. Once the body is on disk the ordinary rules apply to it.
        for (const slug of [...pulledSlugs]) {
          const body = descriptors.get(slug)?.html;
          // …and only once THIS scan has seen it. A scan taken just before the
          // body landed does not list it; dropping the pin anyway released a
          // canvas pulled a moment ago and re-adopted it as a local file, whose
          // cold start then read its own first write as a local edit and held
          // the canvas ("source sync blocked (local-edit)" on a fresh copy).
          if (body && existsSync(body) && bySlug.has(slug)) pulledSlugs.delete(slug);
        }
        // S6.13b — the same race guard for a path this Mac's canvas just moved
        // away from: the peer's canvas is written there after its cold start.
        for (const slug of [...vacated]) {
          const body = descriptors.get(slug)?.html;
          if (body && existsSync(body) && bySlug.has(slug)) vacated.delete(slug);
        }
        const { added, removed } = diffCanvasSet(
          [...agents.keys(), ...projections.keys()],
          bySlug.keys(),
          [...pulledSlugs, ...vacated]
        );
        if (added.length === 0 && removed.length === 0) return;
        if (removed.length > 0) {
          for (const slug of removed) {
            // Gone from this disk is gone from here; a body still on disk
            // (a `syncable: false` sidecar) keeps its room.
            const body = descriptors.get(slug)?.html;
            await releaseOne(slug, { gone: !body || !existsSync(body) });
          }
          console.log(`[sync] released ${removed.length} canvas(es): ${removed.join(', ')}`);
          // The marker set shrank. It describes what a peer can WRITE to, so a
          // stale entry over-lists — the safe direction, and still wrong: it is
          // the one mitigation standing between an untrusted pull and what the
          // agent reads.
          markUntrusted();
        }
        const incoming = added
          .map((slug) => bySlug.get(slug))
          .filter((c): c is CanvasDescriptor => {
            if (!c) return false;
            const was = retiredCopies.get(c.slug);
            if (was === undefined) return true;
            // Unchanged since its retirement released it: adopting it again
            // can only end in the same release.
            if (bodyStamp(c.html) === was) return false;
            retiredCopies.delete(c.slug);
            return true;
          });
        // S6.13 — only a project that does not answer gets its creates now;
        // one that answers creates them on the handshake, as it always has.
        const offline =
          incoming.length > 0 && acceptedOn() && acceptedLink
            ? (await Promise.race([
                acceptedLink.refresh(),
                new Promise<undefined>((r) => setTimeout(r, EARLY_CREATE_PROBE_MS)),
              ])) == null
            : false;
        for (const canvas of incoming) {
          if (agents.has(canvas.slug) || projections.has(canvas.slug)) continue;
          if (providers.has(canvas.slug)) continue;
          // Before the attach: offline, its handshake waits for the network.
          if (offline) proposeEarlyCreate(canvas);
          await attachCanvas(canvas, false);
        }
        if (incoming.length > 0) {
          console.log(
            `[sync] adopted ${incoming.length} new canvas(es): ${incoming.map((c) => c.slug).join(', ')}`
          );
          // The set the DDR-054 §3 F3 markers describe just grew.
          markUntrusted();
        }
      },
    });
    discoveryRescan = rescan;
    discoveryUnsub = ctx.bus.on('canvas-list-update', () => rescan.schedule());
    // A folder made OUTSIDE the app while it runs — an agent's `mkdir` plus
    // `.gitkeep`, Finder, a `git checkout` — joins the project the way a cold
    // start adds one: additively, never as a deletion. Without this it stayed
    // on this machine until the next launch.
    foldersUnsub = ctx.bus.on('fs:any', (rel: unknown) => {
      if (typeof rel !== 'string' || !rel.endsWith('/.gitkeep') || !acceptedOn()) return;
      if (foldersTimer) clearTimeout(foldersTimer);
      foldersTimer = setTimeout(() => {
        foldersTimer = null;
        if (acceptedOn()) proposeLocalFolders();
      }, 300);
    });

    // The OUTBOUND half of the delete lane. `api.ts` emits these two only from
    // its privileged create/delete routes, never from the filesystem watcher —
    // see the comment at the emit site for why that distinction is what makes
    // them safe to act on.
    const noteToHub = (slug: unknown, revive: boolean): void => {
      if (typeof slug !== 'string' || !slug) return;
      if (revive) tombstoned.delete(slug);
      else tombstoned.add(slug);
      if (acceptedOn() && acceptedLink) {
        // A re-created canvas is proposed by its cold start (`doc.create`); a
        // deletion is ONE project action unless a folder action covered it.
        if (revive || coveredByFolderAction.delete(slug)) return;
        void acceptedLink.deleteDoc(slug).then((r) => {
          if (r.status === 'rejected' && r.code !== 'dependency-missing') {
            console.warn(`[sync] the project did not accept deleting ${slug} (${r.code})`);
          }
        });
        return;
      }
      if (outboundPaused()) {
        console.warn(
          `[sync] not telling the project that ${slug} was ${revive ? 're-created' : 'deleted'}: it now uses a newer file format than this build writes.`
        );
        return;
      }
      void stateDocumentGone(linkedHub.url, token, docNameFor(slug), {
        revive,
        fetchImpl: hubFetch,
      }).then((ok) => {
        if (!ok) {
          console.warn(
            `[sync] could not tell the project that ${slug} was ${revive ? 're-created' : 'deleted'} — it stays ${revive ? 'buried' : 'in the project'} for other peers until this succeeds.`
          );
        }
      });
    };
    deletedUnsub = ctx.bus.on('canvas-deleted', (p: { slug?: unknown }) =>
      noteToHub(p?.slug, false)
    );
    createdUnsub = ctx.bus.on('canvas-created', (p: { slug?: unknown }) =>
      noteToHub(p?.slug, true)
    );
    // #7 — the deletions written down while no studio ran, told the way the routes tell them.
    for (const d of offlineDeletes) {
      console.log(`[sync] telling the project ${d.rel} was deleted while Maude was closed.`);
      ctx.bus.emit('canvas-deleted', { slug: d.slug });
    }

    /**
     * Apply the project's deletions to this machine.
     *
     * The runtime releases the canvas first and moves the bytes second: a live
     * agent flushing its Y.Doc onto a path we are about to rename is how a
     * "deleted" canvas comes back as a half-written file.
     *
     * `tombstoned` outlives the individual poll. The hub drops the `documents`
     * row on a best-effort basis, so a tombstone and a still-listed document can
     * coexist for a tick; without a local memory of what was deleted, that
     * window is enough for the pull lane to fetch the canvas straight back.
     */
    const applyTombstones = async (stones: readonly RemoteTombstone[]): Promise<void> => {
      if (stones.length === 0) return;
      // Remember EVERY deletion, including names this peer never had — that is
      // what makes the pull lane below refuse a document the project deleted but
      // whose row has not gone yet.
      for (const stone of stones) {
        const slug = slugFromDocName(stone.name);
        if (slug) tombstoned.add(slug);
      }
      const gone = tombstonedSlugs(stones, descriptors.keys());
      if (gone.length === 0) return;
      for (const slug of gone) {
        const canvas = descriptors.get(slug);
        await releaseOne(slug, { gone: true });
        if (canvas) {
          quarantineCanvas({
            designRoot: ctx.paths.designRoot,
            slug,
            lanes: {
              html: canvas.html,
              meta: canvas.meta,
              css: canvas.css,
              annotations: canvas.annotations,
            },
          });
          if (!existsSync(canvas.html)) {
            ctx.bus.emit('canvas-list-update', {
              action: 'removed',
              rel: path.relative(ctx.paths.designRoot, canvas.html).split(path.sep).join('/'),
              slug,
            });
          }
        }
        descriptors.delete(slug);
      }
      console.log(`[sync] the project deleted ${gone.length} canvas(es): ${gone.join(', ')}`);
      // The set the DDR-054 §3 F3 markers describe just shrank.
      markUntrusted();
    };

    // ─── THE HUB HALF OF DISCOVERY ────────────────────────────────────────
    //
    // The rescan above sees this DISK. A document that exists only on the hub
    // is invisible to it — Yjs has no enumeration, so a peer learns of a
    // document only by being told its name. Boot asks once
    // (`GET /api/documents`), which is why a canvas created in the cloud after
    // this peer connected could never arrive: the desktop had already asked.
    //
    // So keep asking. This is deliberately a POLL and not a push: the listing
    // route is the ONLY document-enumeration surface every hub version exposes,
    // including self-hosted ones nobody is going to upgrade, and a fix that
    // required a new hub would leave exactly the installations that reported the
    // bug still broken. It is cheap (names + byte counts, one request), it
    // inherits `fetchRemoteDocs`'s never-fatal posture, and it rides the same
    // scope gate the sync itself does — a token that may not open a document is
    // not told the document exists.
    const pullRemoteOnce = async (): Promise<void> => {
      if (stopped) return;
      // Read `token` at call time: a silent renewal swaps it in place.
      //
      // The listing FIRST, the manifest after it. A document the storage
      // listing shows was accepted before it was stored, so a manifest fetched
      // afterwards names it — and its path. The other order left a window in
      // which a canvas created between the two requests was pulled with no
      // path from either source (see `manifestPathFor`).
      const rawListing = await fetchRemoteListing(linkedHub.url, token);
      // Accepted revisions: the save mode can change under a running peer (the
      // hub fences every socket when it does), and folders are manifest
      // entries — neither is in the document listing.
      if (acceptedLink) {
        await acceptedLink.refresh();
        if (acceptedOn()) applyProjectDirs(acceptedLink.manifest?.dirs ?? []);
        // S1.7b — someone else's delete / restore / clear-out reaches this
        // Mac's Trash view, and a clear-out removes this Mac's copies.
        if (acceptedOn() && acceptedLink.manifest)
          void trashWatch?.noteRevision(acceptedLink.manifest.revision);
      }
      const listing = withAcceptedDocs(rawListing);
      // null = unreachable, refused, or a hub without the route. Not an error
      // here any more than it is at boot — sync continues, we ask again later.
      if (stopped || listing === null) return;
      // ABSENCE BEFORE PRESENCE. A canvas the project deleted must leave before
      // the pull runs, or a slug that is tombstoned AND still listed (the window
      // between the tombstone and the row actually going) would be trashed and
      // immediately pulled back — the resurrection this lane exists to end,
      // reintroduced inside one tick.
      await applyTombstones(listing.tombstones);
      // S1.7b — a canvas restored from the Trash (or a ⌘Z of its delete) is
      // live in the accepted manifest again and its tombstone is gone: this
      // run's memory of the delete must not keep it from coming back.
      if (acceptedOn() && acceptedLink?.manifest && tombstoned.size) {
        const stoned = new Set(listing.tombstones.map((t) => t.name));
        for (const d of acceptedLink.manifest.docs) {
          if (d.retired || stoned.has(d.doc)) continue;
          const slug = slugFromDocName(d.doc);
          if (slug) tombstoned.delete(slug);
        }
      }
      noteHubListing(listing.documents);
      const diff = diffRemoteDocs(
        [...descriptors.keys()].map((slug) => docNameFor(slug)),
        listing.documents
      );
      if (diff.hubOnly.length === 0) return;
      const targets = pullTargets(
        diff.hubOnly,
        ctx.paths.designRoot,
        path.join,
        path.resolve,
        path.sep,
        {
          ...pathOpts,
          // NEVER the fresh-link relaxation after boot. See `strictPullSlugs`.
          // (A hub's own studio still takes every folder its kernel takes.)
          allowUndeclaredGroup: undeclaredGate.accepts({ strict: true }),
          realpath: realpathOfDeepestExisting,
          pathFor: manifestPathFor,
        }
      );
      const admitted = targets
        // A canvas the project deleted is not a canvas to fetch, even while the
        // hub is still listing it — see `tombstoned`.
        .filter((t) => !tombstoned.has(t.slug))
        .filter((t) => {
          // The reason is gone ⇒ so is the memo. See `refusedPulls`.
          const blocker = refusedPulls.get(t.slug);
          if (blocker === undefined) return true;
          if (existsSync(blocker)) return false;
          refusedPulls.delete(t.slug);
          return true;
        })
        .filter((t) => {
          if (admitPullTarget(ctx, t.slug, t.bodyAbs)) return true;
          refusedPulls.set(t.slug, t.bodyAbs);
          nudgeRescanFor(t.slug);
          return false;
        })
        .filter((t) => admitPulledBody(t.slug, t.bodyAbs));
      const fresh = admitted
        .filter((t) => !agents.has(t.slug) && !projections.has(t.slug) && !providers.has(t.slug))
        // A document this runtime has seen retired is not a canvas to fetch —
        // the hub keeps listing it, and re-pulling it every poll was the
        // connect/release churn described at `retiredDocs`.
        .filter((t) => !retiredDocs.has(t.slug));
      if (fresh.length === 0) return;
      // VOLUME IS A SECURITY PROPERTY HERE, NOT A PERFORMANCE ONE.
      //
      // Every accepted name becomes a real file in the design root, a provider,
      // a pinned Y.Doc, and (on a desktop) something autocommit puts into the
      // person's git history and `_untrusted/INDEX.json` offers to Claude. The
      // hub is untrusted to peers (DDR-054), and before continuous discovery
      // the damage was bounded by there being exactly ONE listing, at connect.
      // Asking every 20 s for the life of the process removes that bound: a
      // hostile hub can drip distinct names forever. So the pull lane gets the
      // ceiling the LOCAL lane has always had (`admitCanvases` → DDR-064 A6),
      // plus a per-poll cap so one answer cannot land thousands at once.
      const room = Math.max(0, maxPinnedRooms() - (agents.size + projections.size));
      const budget = Math.min(room, MAX_PULLS_PER_POLL);
      const accepted = fresh.slice(0, budget);
      if (accepted.length < fresh.length) {
        // Named loudly. A silent cap reads as "sync is broken" with no cause —
        // the same reason `admitCanvases` shouts about its own ceiling.
        warnOnce(
          `pull-cap:${room === 0 ? 'ceiling' : 'batch'}`,
          `[sync] the project offers ${fresh.length} more canvas(es) than this peer will take in one pass (${accepted.length} accepted; ceiling ${maxPinnedRooms()}, per-pass cap ${MAX_PULLS_PER_POLL}). Raise MAUDE_MAX_PINNED_ROOMS if this project is genuinely this large.`
        );
      }
      if (accepted.length === 0) return;
      for (const target of accepted) {
        pulledSlugs.add(target.slug);
        strictPullSlugs.add(target.slug);
        everPulled.add(target.slug);
        await attachCanvas(descriptorFor(target.slug, target.bodyAbs), false);
      }
      console.log(
        `[sync] pulled ${accepted.length} canvas(es) down from the project: ${accepted
          .map((t) => t.slug)
          .join(', ')}`
      );
      // Both controls describe the set, and the set just grew.
      notePulledAll();
      markUntrusted();
    };
    // Cumulative per boot — the Sync panel's one line. `synced` is the last
    // pass's converged count; `pulled`/`conflicts` accumulate.
    const fileTotals = { synced: 0, pulled: 0, conflicts: 0 };
    /** Previous progress, for `startedAt` continuity across ticks. */
    let lastSeedProgress: import('./seed-progress.ts').SeedProgress | null = null;
    /** When the last serve-log progress line went out, and what it said. */
    let lastProgressLogAt = 0;
    let lastProgressLine = '';
    /**
     * ONE LINE, PERIODICALLY, WHILE A SEED IS RUNNING.
     *
     * After boot the file plane printed NOTHING. Two runs of 14 and 6 minutes
     * that moved zero files were, from the terminal, indistinguishable from two
     * runs that were working — the only repeated line was a delete-breaker
     * warning that fired 47 times and buried everything else. The doc lane has
     * printed its one-shot summary since Phase 9; this is the file plane's.
     *
     * Rate-limited AND deduped: a converged project prints nothing at all, and
     * a stalled one prints the same line at most once every 15 s rather than
     * once per pass.
     */
    const reportSeedProgress = (
      p: import('./seed-progress.ts').SeedProgress,
      r: import('./file-plane.ts').FilePlaneResult
    ): void => {
      const blockedTotal = p.blocked.reduce((n, b) => n + b.count, 0);
      const bits = [`${p.delivered} / ${p.tracked} delivered`];
      // Failing files are not "waiting": they retry with backoff, and the line names one and why.
      const retrying = p.retrying ?? 0;
      const waiting = Math.max(0, p.remaining - retrying);
      if (waiting > 0) bits.push(`${waiting} waiting`);
      if (retrying > 0 && p.retryingFile) {
        bits.push(
          `${retrying} retrying — ${p.retryingFile.rel}: ${p.retryingFile.reason}${retrying > 1 ? ` (and ${retrying - 1} more)` : ''}`
        );
      }
      if (blockedTotal > 0) bits.push(`${blockedTotal} need attention`);
      // Issue #204 — rows this Mac refuses are HELD, not waiting: they never move on their own, so
      // the line says how many and why instead of "N waiting" every 20 s forever.
      const held = p.held ?? 0;
      // fix/207 — one phrase per reason: a PNG deleted here is never "shared code" (Michal's
      // 6 942 "held: shared code not accepted" were mostly render PNGs moved out of the project).
      if (held > 0) bits.push(...heldWords(p));
      if (r.backedOff) bits.push(`${r.backedOff} backing off`);
      if (r.storageMisses) bits.push(`${r.storageMisses} still coming from cloud storage`);
      // NOTHING MOVING ⇒ SAY IT ONCE. A converged or only-held/blocked project prints its line when
      // it changes, never again on a timer — that is what made "12 waiting" repeat forever.
      if (waiting === 0 && !r.rateLimited) {
        if (p.phase === 'converged' && held === 0) return;
        const still = `[sync/files] ${bits.join(' · ')}`;
        if (still === lastProgressLine) return;
        lastProgressLine = still;
        lastProgressLogAt = Date.now();
        console.log(still);
        return;
      }
      let tail = '';
      if (r.rateLimited) {
        const secs = Math.max(1, Math.round((r.rateLimited.until - Date.now()) / 1000));
        const why =
          r.rateLimited.cause === 'unreachable'
            ? 'could not reach the workspace'
            : r.rateLimited.cause === 'quota'
              ? 'hourly upload allowance used up'
              : 'the workspace asked us to slow down';
        tail = ` · paused ${secs}s (${why})`;
      } else if (p.passCapped) {
        tail = ` · more next pass (${p.passCapped} ceiling)`;
      }
      const line = `[sync/files] ${bits.join(' · ')}${tail}`;
      const nowMs = Date.now();
      if (line === lastProgressLine && nowMs - lastProgressLogAt < SEED_PROGRESS_LOG_MS) return;
      if (nowMs - lastProgressLogAt < SEED_PROGRESS_LOG_MS) return;
      lastProgressLogAt = nowMs;
      lastProgressLine = line;
      console.log(line);
    };
    /** When the last pass ended, so a throughput sample has a window. */
    let lastPassEndedAt = 0;
    /**
     * Bytes that actually LANDED in the last pass, over the wall-clock since
     * the previous one.
     *
     * Bytes DELIVERED, never bytes sent. The 2026-09-03 misreading was exactly
     * this distinction: 616 MB left the machine across two runs and zero files
     * landed, so a rate computed from egress said "about ten minutes" when the
     * true answer was "never".
     */
    const throughputSample = (
      r: import('./file-plane.ts').FilePlaneResult
    ): { bytes: number; ms: number } | null => {
      const landed = r.pushed.length + r.pulled.length;
      const nowMs = Date.now();
      const ms = lastPassEndedAt > 0 ? nowMs - lastPassEndedAt : 0;
      lastPassEndedAt = nowMs;
      if (landed === 0 || ms <= 0) return null;
      const rows = fileLedger?.rows() ?? {};
      let bytes = 0;
      for (const rel of [...r.pushed, ...r.pulled]) {
        const size = rows[rel]?.size;
        if (Number.isFinite(size)) bytes += size as number;
      }
      return bytes > 0 ? { bytes, ms } : null;
    };
    const legacyPullGate = createLegacyPullGate({ baseMs: REMOTE_POLL_MS });
    const legacyPullFailures = createPullFailureMemory();
    const noteFilePull = (result: FilePullResult): void => {
      fileTotals.synced = result.skipped + result.pulled.length;
      fileTotals.pulled += result.pulled.length;
      fileTotals.conflicts += result.conflicts.length;
      // 2.0.5 — a file that could not land is HELD, and the panel says which and
      // why, like any other held file (it used to be a log line, every pass).
      const waiting = [
        ...(result.held ?? []),
        ...result.failed.filter((f) => !/budget/.test(f.reason)),
      ];
      const held: NonNullable<FilePlaneStatus['held']> =
        waiting.length > 0
          ? [
              {
                kind: 'pull-failed',
                count: waiting.length,
                paths: waiting.map((w) => w.rel).slice(0, 200),
                detail: `${waiting.length} file(s) from the project could not be saved on this Mac (${
                  waiting[0]?.reason ?? 'unknown reason'
                }). Sync tries them again later, less often; nothing else waits for them.`,
              },
            ]
          : [];
      // A journal-less hub's pass is the whole comparison there: say so, once the lane is decided.
      statusStore?.updateFiles?.({
        ...fileTotals,
        ...(legacyLane === true ? { lane: 'v1' as const } : {}),
        ...(held.length > 0 ? { held } : {}),
        ...(result.failed.length > 0 ? { failed: result.failed.length } : {}),
      });
    };
    /**
     * The v2 pass's counts, PLUS the doručenka.
     *
     * The counts alone are what the old lane reported, and they are exactly
     * what could not answer "where is file X" — the question three days of
     * dogfood kept asking. The per-path states ride beside them so the panel
     * can point at one file instead of a total, and the raw counters stay so a
     * lying panel is cross-checkable against them (DDR-214).
     */
    const noteFilePlane = (result: import('./file-plane.ts').FilePlaneResult): void => {
      fileTotals.synced = result.synced + result.pulled.length;
      fileTotals.pulled += result.pulled.length;
      fileTotals.conflicts += result.conflicts.length;
      filePushed += result.pushed.length;
      // EVERY HOLD REACHES THE PANEL. Without this the breakers were a
      // `console.warn` in a process log, and DDR-177's premise is that the
      // target user never opens a terminal — so a control whose only output
      // is a log line is a control nobody can act on.
      const held = filePlaneHeld(result);
      // fix/207 — what THIS Mac holds by its own answer, with the one place to change it (Sync
      // details' "Allow shared code…"). Not while allowed: the next pass is already bringing them.
      if (!allowCodeModules()) {
        const codeHeld = codeConsentHeldPaths(fileLedger?.rows() ?? {});
        if (codeHeld.length > 0)
          held.push({
            kind: 'code-consent',
            count: codeHeld.length,
            paths: codeHeld.slice(0, 200),
            detail: codeConsentHeldDetail(codeHeld.length),
          });
      }
      // THE DENOMINATOR, from the LEDGER — not from this pass.
      //
      // `fileTotals` below is derived from per-pass results, and a pass that
      // converges nothing is legitimately all zeros: that is why `_sync.json`
      // read `synced: 0, pushed: 0, pulled: 0` for twenty minutes while 2 961
      // ledger rows changed underneath it. The raw counters STAY beside this
      // (DDR-214: a panel derived from the same source it displays cannot be
      // cross-checked), but the progress a person reads comes from the source
      // that was correct the whole time.
      const progress = filePlane
        ? computeSeedProgress({
            rows: fileLedger?.rows() ?? {},
            now: Date.now(),
            pausedUntil: result.rateLimited?.until ?? null,
            pauseCause: result.rateLimited?.cause ?? null,
            ...(result.requestsExhausted
              ? { passCapped: 'requests' as const }
              : result.budgetExhausted
                ? { passCapped: 'bytes' as const }
                : result.filesCapped
                  ? { passCapped: 'files' as const }
                  : {}),
            previous: lastSeedProgress,
            deliveredSince: throughputSample(result),
          })
        : null;
      if (progress) {
        lastSeedProgress = progress;
        reportSeedProgress(progress, result);
      }
      // Read once: calling it inside the spread evaluated it twice and made
      // its `null` case the object's type.
      const blockedMedia = filePlane?.blocked() ?? null;
      const conflictCopiesNow = filePlane?.conflictCopies() ?? {};
      const ignoreFoldersNow = planeIgnoreFolders();
      const purgeNow = heldDeletesControl?.view().purge ?? null;
      statusStore?.updateFiles?.({
        ...fileTotals,
        pushed: filePushed,
        ...(progress ? { progress } : {}),
        ...(filePlane
          ? {
              delivery: filePlane.doruceka(),
              ...(Object.keys(conflictCopiesNow).length > 0
                ? { conflictCopies: conflictCopiesNow }
                : {}),
              ...(filePlane.dorucekaTotal() > MAX_DORUCEKA_ROWS
                ? { deliveryTruncated: filePlane.dorucekaTotal() - MAX_DORUCEKA_ROWS }
                : {}),
              // T29 — the bytes, not just the count. Omitted entirely when
              // nothing is blocked, so a healthy project carries no field.
              ...(blockedMedia ? { blocked: blockedMedia } : {}),
            }
          : {}),
        ...(held.length > 0 ? { held } : {}),
        // A FAILED TRANSFER IS NOT A SYNCED ONE (issue #109). These had no
        // field to land in, so a pass that refused every file still rendered
        // as `synced` and the only trace was the console lines below — on a
        // product whose premise is that nobody opens a terminal.
        ...(result.failed.length > 0 ? { failed: result.failed.length } : {}),
        ...(result.rateLimited
          ? {
              rateLimited: {
                until: result.rateLimited.until,
                waiting: result.rateLimited.waiting,
              },
            }
          : {}),
        // Issue #207 — a render sequence going up, and the folders the project leaves out.
        ...(result.largeSequences ? { largeSequences: result.largeSequences } : {}),
        ...(ignoreFoldersNow.length > 0 ? { ignoreFolders: ignoreFoldersNow } : {}),
        // Issue #207 (7b) — an owner purge of held deletes in progress (or why it stopped).
        ...(purgeNow ? { deletePurge: purgeNow } : {}),
      });
      if (result.rateLimited) {
        // Once per boot (the store dedupes by id): a pause is not an error,
        // and the panel should say so in words rather than leave a person to
        // read a failure count and guess.
        statusStore?.notice?.({
          id: 'files-rate-limited',
          severity: 'info',
          text: `The workspace asked this machine to slow down, so file syncing is paused for a moment. ${
            result.rateLimited.waiting > 0
              ? `${result.rateLimited.waiting} file(s) are still on their way — nothing is lost, they arrive when the pause lifts.`
              : 'Nothing is lost; it resumes by itself.'
          }`,
        });
      }
      // Per-file failures are named by the plane itself — once per file and reason, with when it
      // tries again (#204 follow-up). Repeating every failed row here on every pass was what made
      // a file that kept failing read as noise rather than as one named problem.
      // A pass that landed bytes widened the hub-written set, so the
      // untrusted-context markers have to describe it. Cheap and idempotent —
      // the writer rebuilds the whole set each call — but only when something
      // actually arrived, so a converged pass costs nothing.
      if (result.pulled.length > 0 || result.conflicts.length > 0) markUntrusted();
    };
    planeResultSink = noteFilePlane;
    /**
     * Plane B's downward pass — after the doc poll and the asset pull, so a
     * canvas that arrived this tick has its design system resolved in the
     * same tick. Flag-gated; a no-op when off.
     *
     * Never runs on a cell — `fileSyncEnabled()` turns the plane off there.
     * It used to rely on "the hub shares the checkout, so every entry is
     * hash-equal and the pass skips itself"; the materializer (DDR-243) made
     * the disk a cache and broke that invariant (see `fileSyncEnabled`).
     */
    const pullFilesOnce = async (): Promise<void> => {
      if (stopped || !syncFilesOn) return;
      // Sync v2 (DDR-226) — when the hub carries a journal, the file plane is
      // the ONE lane: a cursor read, one decision per path, and both
      // directions from the same pass. The v1 manifest pull stays for
      // journal-less hubs, which the compat matrix keeps working through the
      // burn-down window.
      if (filePlane) {
        // Through the SAME door as the poke path, so the two can never overlap
        // (issue #109). `floor: false` — this caller is already bounded, and a
        // deferral would make an awaited pass silently not happen.
        await runPlanePass({ floor: false });
        return;
      }
      // 2.0.5 — THE v1 PULL RUNS ONLY ON A HUB THAT SAID IT HAS NO JOURNAL. While
      // the lane probe is unanswered (or still in flight) no file lane runs: a
      // ledger hub that was merely slow must not get the legacy pull, which has
      // no ledger, resurrects what this person deleted, and cannot hold a file.
      if (legacyLane !== true) return;
      // One pass at a time; a pass that moved nothing backs off. Against a slow
      // hub every 20 s tick used to start ANOTHER pass over the same 200 files.
      await legacyPullGate.run(() =>
        pullFiles({
          designRoot: ctx.paths.designRoot,
          hubUrl: linkedHub.url,
          token: () => token,
          canvasGroups: ctx.cfg.canvasGroups,
          allowCodeModules: allowCodeModules(),
          failures: legacyPullFailures,
        }).then((result) => {
          if (!stopped) noteFilePull(result);
          return result;
        })
      );
    };
    documentDiscovery = createDocumentDiscovery({
      run: pullRemoteOnce,
      onError: (error) => console.error('[sync] document discovery failed:', error),
    });
    const discovery = documentDiscovery;
    documentDiscoveryUnsub = ctx.bus.on('sync:documents-changed', () => discovery.schedule());
    const pollRemote = (): void => {
      if (parkedNow) return;
      // p8-ia-edges — a hub that could not store media gets one look per tick; a changed server reopens the lane.
      void mediaGate
        .tick()
        .then((reopened) => {
          if (reopened && mediaHubUrl && !stopped) scheduleLegacyPush(mediaHubUrl);
        })
        .catch(() => {});
      void discovery
        .flush()
        .then(() => pullFilesOnce())
        .catch((err) => console.error('[sync] remote poll failed:', err));
    };
    remotePull = async () => {
      await discovery.flush();
      await pullFilesOnce();
    };
    // fix/207 — an answer written by ANOTHER writer (a terminal re-link, a second window) is taken
    // the same way as the in-app one: re-read, and a changed answer runs a pass at once.
    if (!cellPairing) {
      codeConsentUnwatch = watchHubsConfig(() => {
        if (codeConsent.refresh() && !stopped) void remotePull?.().catch(() => {});
      });
    }
    remotePollTimer = setInterval(pollRemote, REMOTE_POLL_MS);
    // `setInterval` keeps a Bun process alive; a poll is not a reason for the
    // dev server to refuse to exit.
    remotePollTimer.unref?.();

    // ── The stall watchdog (issue #118) ────────────────────────────────────
    //
    // WE CANNOT TRUST THE SOCKET TO NOTICE. `HocuspocusProviderWebsocket`
    // reports `connected` from the raw WS `open` event — before a token is
    // presented, before a byte comes back — and its own silence watchdog
    // (`checkConnection`) returns early while `lastMessageReceived === 0`,
    // which is precisely the state every fresh connection starts in. So a
    // socket that upgrades at the edge and then hears nothing (a cell woken
    // from `sleepAfter`, still restoring behind a DO that has accepted the
    // request) is PERMANENTLY "connected" with its watchdog switched off. No
    // close event, no retry, no reconnect — and therefore, before this, no
    // recovery short of the person pressing Resync.
    //
    // This is the liveness check the runtime should have owned all along: it
    // judges the link by whether any DOCUMENT has settled, which is the thing
    // the user actually wants, and it is the one signal a half-open socket
    // cannot fake. When nothing has settled for long enough, force the socket
    // down and back up; every provider re-authenticates on the new one and
    // `repromoteOnReconnect` collects the result.
    //
    // Deliberately narrow, because a false positive costs a full re-handshake
    // of every canvas:
    //   • `state === 'online'`  — offline already has its own recovery path.
    //   • `synced === 0 && pending > 0` — some progress means it is working,
    //     just slowly; this is only for the total stall.
    //   • `rejected === 0` — a refusal is the auth lane's: renew + re-probe for
    //     the permanent classes, the paced per-document retry for the
    //     transient ones. Cycling the socket would re-authenticate EVERY
    //     document to recover a few, and a volume refusal is exactly when
    //     that burst hurts most.
    //   • a floor between forced reconnects, so a hub that is simply down
    //     cannot be turned into a reconnect storm by its own silence.
    // The socket-cycling capability, resolved once.
    //
    // Was `ownedFactory`, which is null whenever a factory is INJECTED — so the
    // watchdog silently no-op'd in every test that could have exercised it, and
    // its jitter and backoff had no coverage at all (verification review
    // 2026-09-03). An injected factory that offers `reconnect()` is just as
    // usable. The `typeof` check is also the N4 guard: `sockets` is a
    // `Map<string, any>` and the provider is a caret dependency, so a 4.x minor
    // that renames this would otherwise degrade to a watchdog that can never
    // recover, saying nothing.
    const reconnectable: { reconnect(): void } | null =
      ownedFactory ??
      (typeof (providerFactory as Partial<DisposableProviderFactory>).reconnect === 'function'
        ? (providerFactory as DisposableProviderFactory)
        : null);
    const stallCheck = (): void => {
      // Parked is a deliberate silence, not a stall (issue #118's watchdog
      // must never "recover" a link the desktop closed on purpose).
      if (stopped || parkedNow || !reconnectable) return;
      const snap = mon.snapshot();
      const docs = snap.docs;
      if (snap.state !== 'online' || !docs) return;
      if (docs.synced > 0 || docs.pending === 0 || docs.rejected > 0) return;
      const now = stallNow();
      if (now - lastPromotionAt < stallAfterMs + stallJitterMs) return;
      // The floor DOUBLES per forced reconnect (5 → 10 → 20 → capped at 30 min).
      // A hub that is simply down would otherwise buy a fresh N-document auth
      // burst from every peer every five minutes, forever.
      const floor = Math.min(STALL_RECONNECT_MAX_MS, stallMinMs * 2 ** forcedReconnects);
      if (lastForcedReconnectAt !== 0 && now - lastForcedReconnectAt < floor) return;
      lastForcedReconnectAt = now;
      forcedReconnects += 1;
      console.warn(
        `[sync] the hub socket says connected but not one of ${docs.pending} document(s) has ` +
          `synced in ${Math.round((now - lastPromotionAt) / 60_000)} minute(s) — forcing a reconnect.`
      );
      try {
        reconnectable.reconnect();
      } catch (err) {
        console.warn(`[sync] forced reconnect failed: ${(err as Error).message}`);
      }
    };
    stallTimer = setInterval(stallCheck, stallCheckMs);
    stallTimer.unref?.();

    // ── The desktop park (2026-10-05) ─────────────────────────────────────
    //
    // A connected desktop is permanent activity to a cloud cell: every socket
    // message and every 20 s poll renews its timer, and an open socket blocks
    // expiry outright. So an idle desktop parks: it closes its sockets, its
    // poll and its control channel, and the cell sleeps through its ordinary
    // `sleepAfter`. The cell is never stopped under an open socket — the hub
    // flushes before it closes sockets, and sleep has only ever been lossless
    // because it happened with none attached.
    //
    // NEVER PARK BLIND: the first park needs a contract answer from the cell's
    // own `/_cell/state` (`parseCellState`). A self-hosted hub or an old cell
    // answers anything else, and this runtime then never parks — today's
    // behaviour. Not in a cell (its studio IS the hub's neighbour), and only
    // with a socket layer that can close and reopen.
    const parkable =
      !cellPairing &&
      typeof (providerFactory as Partial<DisposableProviderFactory>).park === 'function' &&
      typeof (providerFactory as Partial<DisposableProviderFactory>).unpark === 'function'
        ? (providerFactory as DisposableProviderFactory)
        : null;
    if (parkable) {
      const timings: ParkTimings = { ...PARK_TIMINGS, ...(opts.park?.timings ?? {}) };
      const parkFetch = opts.park?.fetch ?? fetch;
      let parkState: ParkState = initialParkState({ now: parkClock(), eligible: true });
      /** Outbound work that must land before the sockets may close. */
      /**
       * Why the link must stay up right now, or null. A reason, not a flag, so
       * an idle desktop that cannot park SAYS why (the v1.6.13 night was
       * diagnosable only from the cloud's request log).
       *
       * Every lane is judged by whether it is MOVING, not by whether something
       * is unfinished: a document whose change the hub never acknowledges, or
       * a file that never lands, would otherwise hold a cell awake forever. A
       * stalled lane resumes on the next edit, click, change signal or the 6 h
       * backstop.
       */
      const unsyncedSince = new Map<string, number>();
      const pendingReason = (): string | null => {
        if (planePassInFlight || filePassTimer !== null) return 'a file pass is running';
        if (remotePollSoonTimer !== null) return 'a catch-up poll is due';
        const now = Date.now();
        for (const [slug, p] of providers) {
          if ((p as unknown as { hasUnsyncedChanges?: boolean }).hasUnsyncedChanges === true) {
            const since = unsyncedSince.get(slug) ?? now;
            unsyncedSince.set(slug, since);
            if (now - since < timings.afterMs) return `canvas ${slug} has unsent changes`;
          } else {
            unsyncedSince.delete(slug);
          }
        }
        if (
          fileLedger &&
          fileLaneBusy(fileLedger.rows(), {
            now,
            lastProgressAt: lastFileProgressAt,
            windowMs: timings.afterMs,
          })
        ) {
          return 'files are still being delivered';
        }
        // Saves, uploads and retries the other lanes report (attacker F1).
        return hasSelfRetryingWork(store.get()) ? 'a save or upload is still in flight' : null;
      };
      const hasPendingWork = (): boolean => pendingReason() !== null;
      let lastHeldReason: string | null = null;
      let lastActivityReportAt = parkClock();
      const doPark = (): void => {
        parkedNow = true;
        // Flush what we know; the pending-work check already proved nothing is
        // in flight.
        fileLedger?.flush();
        if (remotePollTimer !== null) clearInterval(remotePollTimer);
        remotePollTimer = null;
        if (filePassTimer !== null) clearTimeout(filePassTimer);
        filePassTimer = null;
        if (remotePollSoonTimer !== null) clearTimeout(remotePollSoonTimer);
        remotePollSoonTimer = null;
        fileEventsCtl?.stop();
        fileEventsCtl = null;
        parkable.park?.();
        store.updateParked({ since: Date.now() });
        console.log(
          `[sync] idle for ${Math.round(timings.afterMs / 60_000)} min — parked so the cloud project can sleep; the next change or click reconnects.`
        );
      };
      const doUnpark = (): void => {
        parkProbe?.abort();
        parkProbe = null;
        parkedNow = false;
        store.updateParked(null);
        // The watchdog measures from the last promotion; a park of hours must
        // not read as hours of stall the moment the sockets reopen (#118).
        lastPromotionAt = stallNow();
        parkable.unpark?.();
        if (remotePollTimer === null && !stopped) {
          remotePollTimer = setInterval(pollRemote, REMOTE_POLL_MS);
          remotePollTimer.unref?.();
        }
        if (!fileEventsCtl && makeFileEventsCtl) fileEventsCtl = makeFileEventsCtl();
        // Each provider re-promotes itself on reconnect (`repromoteOnReconnect`
        // via its status listener); this is the project half — discovery plus
        // a full file-plane pass, which treats a moved journal epoch as a
        // resync exactly as after any reconnect.
        void remotePull?.().catch((err) => console.error('[sync] unpark resync failed:', err));
        console.log('[sync] unparked — reconnecting to the cloud project.');
      };
      const doProbe = (): void => {
        parkProbe?.abort();
        const ac = new AbortController();
        parkProbe = ac;
        const timer = setTimeout(() => ac.abort(), 10_000);
        timer.unref?.();
        void (async () => {
          let result: import('./park.ts').ProbeResult;
          try {
            const res = await parkFetch(`${linkedHub.url.replace(/\/+$/, '')}/_cell/state`, {
              headers: { authorization: `Bearer ${token}`, 'x-maude-sync-park': '1' },
              // The contract is a 200 JSON answer; a redirect is `unsupported`
              // anyway, and the bearer must never follow one anywhere.
              redirect: 'manual',
              signal: ac.signal,
            });
            result = parseCellState(
              res.status,
              res.headers.get('content-type'),
              (await res.text()).slice(0, 4_096)
            );
          } catch {
            result = { kind: 'network-error' };
          } finally {
            clearTimeout(timer);
          }
          if (stopped || parkProbe !== ac) return;
          parkProbe = null;
          if (result.kind === 'unsupported' && parkState.phase === 'active') {
            console.log(
              '[sync] this hub cannot report whether it is asleep — staying connected (no park this session).'
            );
          }
          dispatch({ type: 'probeResult', result, now: parkClock() });
        })();
      };
      const run = (effects: ParkEffect[]): void => {
        for (const effect of effects) {
          if (stopped) return;
          if (effect === 'park') {
            // RE-CHECK AT THE MOMENT OF CLOSING. Pending work was sampled on
            // the tick that sent the probe, up to 10 s ago; a poke or an edit
            // in between must not have its timer cleared under it (F3).
            if (hasPendingWork()) {
              parkState = {
                ...parkState,
                phase: 'active',
                pending: true,
                parkedAt: null,
                parkMark: null,
                nextProbeAt: null,
              };
              continue;
            }
            doPark();
          } else if (effect === 'unpark') doUnpark();
          else doProbe();
        }
      };
      const dispatch = (event: ParkEvent): void => {
        if (stopped) return;
        const step = parkReducer(parkState, event, timings);
        parkState = step.state;
        run(step.effects);
      };
      parkDispatch = dispatch;
      parkUiUnsub = ctx.bus.on('ui:active', () => noteParkActivity('uiActivity', 'studio input'));
      parkTimer = setInterval(() => {
        const now = parkClock();
        const reason = pendingReason();
        // Idle long enough to park, but something holds the link: say what,
        // once per reason, so the next "why did it stay awake" has an answer
        // on this machine.
        if (
          reason &&
          parkState.phase === 'active' &&
          now - parkState.lastActivityAt >= timings.afterMs &&
          reason !== lastHeldReason
        ) {
          console.log(`[sync] idle, but staying connected: ${reason}.`);
        }
        lastHeldReason = reason;
        // A desktop that never even gets idle says what keeps waking it — at
        // most every 30 min, so a working session costs two log lines an hour.
        if (
          parkState.phase === 'active' &&
          now - parkState.lastActivityAt < timings.afterMs &&
          now - lastActivityReportAt >= 30 * 60_000
        ) {
          lastActivityReportAt = now;
          console.log(
            `[sync] park: active — last activity ${lastActivitySource}, ${Math.round((now - parkState.lastActivityAt) / 1000)} s ago.`
          );
        }
        dispatch({ type: 'pendingChanged', pending: reason !== null, now });
        dispatch({ type: 'tick', now });
      }, opts.park?.tickMs ?? 15_000);
      parkTimer.unref?.();
    }

    // ── Sync v2 Increment 2 — the poke, desktop side (DDR-226 §4) ──────────
    //
    // CAPABILITY-GATED, and the gate is the compat matrix (§10, BINDING): a
    // journal-less self-hosted hub must see exactly today's client. So we ask
    // `/health` first and attach nothing unless it says `ledger`.
    //
    // THE POLL STAYS AT 20 s. The poke is additive this release — it makes the
    // common case fast, and the honesty counter below is what earns the right
    // to relax the poll later. Relaxing it now would trade a measured cadence
    // for an unmeasured one.
    //
    // Not started in a cell: there the CHILD holds this channel (ws.ts), and
    // its job is healing the UI rather than triggering pulls.
    if (!cellPairing && ctx.cfg.linkedHub?.fileEvents !== false) {
      // 2.0.5 — THE LANE IS DECIDED FROM AN ANSWER. `probeFileLane` retries with
      // a backoff and a longer ceiling; a hub that still has not answered is
      // asked again in a minute, and until then NO file lane runs (pushes and
      // the v1 pull both wait on `legacyLane`). It used to read one 4 s timeout
      // as "no journal" and run the legacy lane for the whole boot.
      let laneUnansweredSaid = false;
      const reprobeLane = (): void => {
        if (stopped) return;
        laneProbeTimer = setTimeout(probeLane, LANE_REPROBE_MS);
        laneProbeTimer.unref?.();
      };
      const probeLane = (): void => {
        laneProbeTimer = null;
        if (stopped) return;
        fileEventsProbe = new AbortController();
        void probeFileLane({ hubUrl: linkedHub.url, signal: fileEventsProbe.signal })
          .then(({ lane, capabilities: caps, formatVersion: hubFormat }) => {
            if (stopped) return;
            if (caps) hubHealthCaps = caps;
            if (lane === 'unknown') {
              if (!laneUnansweredSaid) {
                laneUnansweredSaid = true;
                console.warn(
                  `[sync/files] ${linkedHub.url} did not answer its health check — project files wait (nothing is lost) and sync asks again every ${Math.round(LANE_REPROBE_MS / 1000)} s.`
                );
              }
              reprobeLane();
              return;
            }
            // V2-1.12 §5.5 — `/health` names the project's format.
            noteHubFormatSeen(hubFormat);
            // DDR-242 — a hub that predates the annotations-v2 model still keeps
            // boards as SVG: its workspace checkout and kernel would not carry
            // this studio's `.annotations.json` edits. Say so loudly; the
            // annotations themselves stay safe (a v1 hub never writes the v2
            // replica, and this studio never reads its SVG as authoritative).
            if (caps !== null && !hasAnnotationsV2(caps)) {
              console.warn(
                `[sync] ${linkedHub.url} does not advertise annotations-v2 — update the hub; ` +
                  'whiteboard edits will not reach its checkout until it is'
              );
            }
            // fix/205 — whether this hub's doors take paths deeper than 8 segments (both lanes).
            legacyHubTakesDeepPaths = hasFileDepthV2(caps);
            if (!hasLedger(caps)) {
              // No journal on this hub ⇒ the legacy client carries the upward
              // lane, exactly as the pre-v2 desktop did (Open decision 4).
              decidePushLane(true);
              return;
            }
            // The hub carries a journal, so the file plane becomes the ONE lane
            // for this project. Built here rather than at start(): a client must
            // never send a journal request to a hub that would not understand
            // it (compat matrix §10 — BINDING).
            if (syncFilesOn && !filePlane) {
              fileLedger = createFileLedger({
                designRoot: ctx.paths.designRoot,
                hubUrl: linkedHub.url,
              });
              filePlane = createFilePlane({
                designRoot: ctx.paths.designRoot,
                hubUrl: linkedHub.url,
                token: () => token,
                // THE FILE PLANE CAN NOW ASK FOR A CREDENTIAL. It could not
                // before: renewal was reachable only from the doc lane's
                // WebSocket auth failure, so a token that expired mid-seed left
                // hundreds of files refused with nothing ever asking for a new
                // one (2026-09-03). Same single-flight entry point the doc lane
                // uses — never a second renewal path.
                onAuthFailure: () => {
                  void renewCredentialNow();
                },
                // V2-1.12 §5.4 — a 426 is the FORMAT door, never a credential
                // failure: mirror what the hub named; nothing is renewed.
                onFormatRefused: (fv) => noteHubFormatSeen(fv),
                outboundPaused,
                fetchImpl: hubFetch,
                // A DELIVERED FILE IS PROGRESS. `renewalsSinceProgress` counted
                // only doc handshakes, and a converged doc lane has none left to
                // land — so during a long seed the cap was reached and the
                // runtime stopped renewing while the file plane was still
                // working.
                onProgress: () => {
                  renewalsSinceProgress = 0;
                  lastFileProgressAt = Date.now();
                },
                // S10.3b — a delivered file is a PEER's change (the DS outside watcher's `peer`).
                onDelivered: (rel) => ctx.bus.emit('file-plane:delivered', { rel }),
                ledger: fileLedger,
                canvasGroups: ctx.cfg.canvasGroups,
                allowCodeModules,
                canUploadCodeModules: cellPairing !== null || isProjectOwner,
                // Issue #175 — a 1.x hub's door refuses the 2.0-only files with a 400; it is not
                // offered them (they are held, with a reason, in Sync details).
                hubTakesV2Files: hasFileClassesV2(caps),
                // fix/205 — an older hub refuses paths deeper than 8 segments; held, with a reason.
                hubTakesDeepPaths: hasFileDepthV2(caps),
                // #172 — a hub before `asset-added-v1` refuses the who-added sidecar; held, with a reason.
                hubTakesAddedFiles: hasAssetAddedV1(caps),
                unlimitedOutboundDeletes: unlimitedDeletes,
                // Increment 6, DEFAULT ON: a hub-owned mirror that ignores
                // deletes contradicts the model it is selling — you delete a
                // file and it comes back. `linkedHub.propagateDeletes: false`
                // is the per-project opt-out; the breakers hold either way.
                // Issue #207 — read every pass (like the ignore list): a change in config.json
                // applies at the next pass, not at the next restart.
                propagateDeletes: () =>
                  livePropagateDeletes(ctx.paths.repoRoot, linkedHub.propagateDeletes !== false),
                // The answer to a first-anchor hold. A config key rather than a
                // prompt because the hold outlives the pass that raised it, and
                // DDR-177's user has no terminal to answer in.
                ...(linkedHub.resolveFirstAnchor === 'keep-local' ||
                linkedHub.resolveFirstAnchor === 'keep-cloud'
                  ? { resolveFirstAnchor: linkedHub.resolveFirstAnchor }
                  : {}),
                // Issue #207 — folders the project does not sync (Sync details › Don't sync this folder).
                ignoreFolders: planeIgnoreFolders,
                // Same exposure class as `syncMeta.by`, and the same reasoning:
                // a conflict copy nobody can attribute is a conflict copy nobody
                // resolves.
                label: hostname().slice(0, 32),
              });
              // S8.19 — the plane's held report (`/_asset-probe` held + sweep.final). This block
              // is already `!cellPairing`; the token is read per send (silent renewal).
              heldReporter = createHeldReporter({
                designRoot: ctx.paths.designRoot,
                canvasGroups: ctx.cfg.canvasGroups,
                send: (rels) =>
                  reportHeld({ fetchImpl: hubFetch, base: linkedHub.url, token, rels }),
              });
              // Issue #207 (7b) — the answer to "Deleted on this Mac, held". The role only decides
              // which door to TRY (the hub's own check decides the rest); the count of deletes this
              // Mac sent is its ledger's outbound window.
              {
                const ledgerNow = fileLedger;
                heldDeletesControl = createHeldDeletes({
                  plane: () => filePlane,
                  sentInWindow: () => ledgerNow.deletesInWindow('out', DELETE_BUDGET_WINDOW_MS),
                  isOwner: () => isProjectOwner,
                  hubUrl: linkedHub.url,
                  token: () => token,
                  fetchImpl: hubFetch,
                  runPass: () => schedulePlanePass(),
                });
              }
              // #167 T5.3 — Adopt as code: the hub's own owner gate decides; this only carries it.
              adoptHeldControl = createAdoptHeld({
                hubUrl: linkedHub.url,
                token: () => token,
                fetchImpl: hubFetch,
                runPass: () => schedulePlanePass(),
              });
              console.log(
                '[sync/files] journal file plane active — one lane, both directions, per-file delivery state in the Sync panel.'
              );
              // Anything the local disk already differs on goes now, rather than
              // at the first 20 s tick.
              schedulePlanePass();
            }
            // A ledger hub with the plane ON owns pushes; with the file-plane
            // flag OFF the legacy client still carries the DDR-217 assets lane.
            decidePushLane(filePlane === null);
            makeFileEventsCtl = () =>
              createCtlProvider({
                url: linkedHub.url,
                token,
                onDocuments: () => documentDiscovery?.schedule(),
                // S5.3 — server.ts forwards it to the AI run registry (`registry.poke`).
                onRuns: (seq) => ctx.bus.emit('hub:runs', { seq }),
                onPoke: () => {
                  // Reuses `pollRemoteSoon` rather than calling the file lanes
                  // directly, for two reasons: it already coalesces a burst into
                  // one pass (a fresh link appends hundreds of rows), and it is
                  // the exact path a reconnect takes — one behaviour to reason
                  // about instead of two that can drift.
                  //
                  // The PULL itself is unchanged: missing-only, idempotent, and
                  // re-validating everything it accepts. So a poke can at worst
                  // cost one early pass, and the scheduled poll remains the
                  // reconciler underneath it.
                  pokesSeen += 1;
                  pollRemoteSoon({ cooled: true });
                },
              });
            // A desktop that parked before the capability probe answered keeps
            // the channel closed; the unpark builds it.
            if (!parkedNow) fileEventsCtl = makeFileEventsCtl();
            console.log(
              '[sync/ctl] file-event channel attached — cloud changes now arrive in seconds instead of on the 20 s tick.'
            );
          })
          .catch((err) => {
            // A throw in the verdict's own handling is not an answer about the
            // hub: never a reason to pick the legacy lane (2.0.5). Ask again.
            console.error('[sync/files] the lane probe failed:', err);
            if (legacyLane === null) reprobeLane();
          });
      };
      probeLane();
    } else if (!cellPairing) {
      // The probe is opted out (`linkedHub.fileEvents: false`), so no verdict
      // will ever arrive — the legacy client is the lane, as it always was.
      decidePushLane(true);
    }

    // Arm the pre-expiry renewal from the credential that just booted. Placed
    // last — the timer needs nothing from boot, and boot needs nothing from it
    // (a credential that dies mid-boot lands in the invalid-token path, which
    // triggers renewal on its own).
    scheduleRenewal();
  }

  async function stop(): Promise<void> {
    if (stopped) return;
    stopped = true;
    acceptedLink?.stop();
    revisionBarrier.stop();
    fileEventsProbe?.abort();
    fileEventsProbe = null;
    if (laneProbeTimer !== null) clearTimeout(laneProbeTimer);
    laneProbeTimer = null;
    if (filePassTimer !== null) clearTimeout(filePassTimer);
    filePassTimer = null;
    planeResultSink = null;
    // Persist the ledger on the way out. Losing it is safe (a re-anchor, never
    // a loss) but paying for one on every restart would be needless noise.
    fileLedger?.stop();
    fileLedger = null;
    filePlane = null;
    heldReporter = null;
    heldDeletesControl = null;
    adoptHeldControl = null;
    // The control channel is a doorbell into this runtime; it goes with it.
    // Reported on the way out so the poke-miss question is answerable from a
    // session's log rather than from a hunch (DDR-226 §10).
    if (fileEventsCtl) {
      console.log(
        `[sync/ctl] file-event channel closing — ${pokesSeen} poke(s) received, ${fileEventsCtl.malformed()} refused.`
      );
      fileEventsCtl.stop();
      fileEventsCtl = null;
    }
    // Nothing may be adopted into a runtime that is going away.
    attachOne = null;
    discoveryUnsub?.();
    discoveryUnsub = null;
    foldersUnsub?.();
    foldersUnsub = null;
    if (foldersTimer) clearTimeout(foldersTimer);
    foldersTimer = null;
    if (dirsRetryTimer) clearTimeout(dirsRetryTimer);
    dirsRetryTimer = null;
    deletedUnsub?.();
    deletedUnsub = null;
    createdUnsub?.();
    createdUnsub = null;
    discoveryRescan?.stop();
    discoveryRescan = null;
    if (remotePollTimer !== null) clearInterval(remotePollTimer);
    remotePollTimer = null;
    if (stallTimer !== null) clearInterval(stallTimer);
    stallTimer = null;
    if (parkTimer !== null) clearInterval(parkTimer);
    parkTimer = null;
    parkProbe?.abort();
    parkProbe = null;
    parkDispatch = null;
    parkUiUnsub?.();
    parkUiUnsub = null;
    if (remotePollSoonTimer !== null) clearTimeout(remotePollSoonTimer);
    remotePollSoonTimer = null;
    documentDiscoveryUnsub?.();
    documentDiscoveryUnsub = null;
    projectConfigUnsub?.();
    codeConsentUnwatch?.();
    codeConsentUnwatch = null;
    documentDiscovery?.stop();
    documentDiscovery = null;
    remotePull = null;
    // A push pass that outlives its runtime keeps uploading a project the
    // person just closed — and `restart()` (the Resync button) calls stop() on
    // every press, so without this each press would leave another one running.
    if (legacyPushTimer !== null) clearTimeout(legacyPushTimer);
    legacyPushTimer = null;
    legacyPushAgain = false;
    legacyPushCancel = true;
    legacyBootPush = null;
    // (No autocommit flush here — this runtime constructs no committer; the
    // hub's own `afterStoreDocument` engine owns the SIGTERM-ordered flush.
    // See the note at the top of createSyncRuntime. DDR-226 Increment 0.)
    for (const slug of [...awarenessDetaches.keys()]) runDetaches(awarenessDetaches, slug);
    awarenessDetaches.clear();
    // Phase 9.2 (DDR-064) — release shared-doc pins so the rooms can be dropped
    // / destroyed normally on shutdown. Empty unless sharedDoc was active.
    for (const slug of pinnedSlugs) {
      try {
        opts.registry?.unpin?.(slug);
      } catch {
        /* best-effort */
      }
    }
    pinnedSlugs.clear();
    for (const slug of [...statusDetaches.keys()]) runDetaches(statusDetaches, slug);
    statusDetaches.clear();
    monitor?.stop();
    journal?.stop(); // flushes the pending debounce
    journal = null;
    // DDR-102 — auth/settle timers.
    if (authWarnTimer !== null) {
      authClearTimer(authWarnTimer);
      authWarnTimer = null;
    }
    if (reprobeTimer !== null) {
      authClearTimer(reprobeTimer);
      reprobeTimer = null;
    }
    if (transientRetryTimer !== null) {
      authClearTimer(transientRetryTimer);
      transientRetryTimer = null;
    }
    if (renewTimer !== null) {
      authClearTimer(renewTimer);
      renewTimer = null;
    }
    for (const h of settleTimers) authClearTimer(h);
    settleTimers.clear();
    for (const h of announceTimers.values()) clearTimeout(h);
    announceTimers.clear();
    rejectedPermanent.clear();
    rejectedTransient.clear();
    transientStrikes.clear();
    transientSpent.length = 0;
    owedSetups.clear();
    busUnsub?.();
    busUnsub = null;
    for (const u of activityUnsubs.splice(0)) u();
    fsReader?.stop();
    fsReader = null;
    for (const agent of agents.values()) {
      try {
        await agent.flush();
        agent.stop();
      } catch {
        /* best-effort */
      }
    }
    agents.clear();
    // Phase 9.2 (DDR-064) — final doc→file flush + stop the projectors BEFORE
    // tearing down providers (so the converged doc lands on disk). The shared
    // doc itself is owned by the collab room and destroyed by registry teardown,
    // not here.
    for (const proj of projections.values()) {
      try {
        await proj.flush();
        proj.stop();
      } catch {
        /* best-effort */
      }
    }
    projections.clear();
    for (const provider of providers.values()) {
      try {
        provider.destroy();
      } catch {
        /* best-effort */
      }
    }
    providers.clear();
    // DDR-102 — destroy the shared WebSocket(s) AFTER the providers detached.
    ownedFactory?.dispose();
  }

  // One chain for every membership change, so an adopt cannot interleave with a
  // release of the same slug (rename arrives as remove+add) or with `stop()`
  // tearing the maps down underneath it. This is the runtime's own ordering and
  // is separate from the SUPERVISOR's chain, which serializes whole start/stop
  // cycles — an adopt is not a cycle and must not make `busy()` true.
  let membership: Promise<unknown> = Promise.resolve();
  function serializeMembership<T>(work: () => Promise<T>): Promise<T> {
    const next = membership.then(work, work);
    membership = next.catch(() => {});
    return next;
  }

  /**
   * S1.12b — does the linked hub take this op? It lists its ops in
   * `bootstrap.capabilities.operations` (S1-trash.md §3); an older hub's list
   * lacks the S1.6 ones. No list at all: unknown, so the kernel decides.
   */
  function hubOffers(op: string): boolean {
    const ops = (acceptedLink?.manifest as { capabilities?: { operations?: unknown } } | null)
      ?.capabilities?.operations;
    return !Array.isArray(ops) || ops.includes(op);
  }

  return {
    start,
    stop,
    adopt: (incoming) =>
      serializeMembership(async () => {
        if (stopped || !attachOne) return 0;
        let attached = 0;
        for (const canvas of incoming) {
          // Already ours — adopting twice would open a second provider on the
          // same document and give this peer two votes in every merge.
          if (agents.has(canvas.slug) || projections.has(canvas.slug)) continue;
          if (providers.has(canvas.slug)) continue;
          await attachOne(canvas, false);
          attached += 1;
        }
        return attached;
      }),
    release: (slugs) =>
      serializeMembership(async () => {
        let released = 0;
        for (const slug of slugs) if (await releaseOne(slug)) released += 1;
        return released;
      }),
    rescanNow: () => discoveryRescan?.flush() ?? Promise.resolve(),
    pullRemoteNow: () => remotePull?.() ?? Promise.resolve(),
    codeConsent: () => codeConsent,
    heldDeletes: () => heldDeletesControl,
    adoptHeld: () => adoptHeldControl,
    // Under sharedDoc the per-canvas handler is a projection, not an agent;
    // count both so size() reflects the synced-canvas count in either mode.
    size: () => agents.size + projections.size,
    agentFor: (slug) => agents.get(slug),
    status: () => statusStore?.get() ?? null,
    // S11.4 — a READ of state the pull lane already holds; never fetches, never schedules a pull.
    availability: () => ({
      listing: lastListingDocs,
      gone: new Set([...tombstoned, ...retiredDocs, ...refusedPulls.keys()]),
      docNameFor: (slug: string) => docNameFor(slug),
      relFor: (docName: string, slug: string) =>
        resolveCanvasBodyRel({
          path: manifestPathFor(docName, slug),
          slug,
          designRel: ctx.paths.designRel,
          canvasGroups: ctx.cfg.canvasGroups,
        }),
      state: statusStore?.get()?.state ?? null,
    }),
    // S8.19 — presence (§5.4) through the same transport every hub call uses; a cell has no peer
    // hub, and a stopped runtime asks nothing (the service then reads "Not here yet").
    assetPresenceAsker: () => {
      if (cellPairing || stopped) return null;
      return {
        ask: (rels) => askHubPresence({ fetchImpl: hubFetch, base: linkedHub.url, token, rels }),
      };
    },
    assetUploading: () => {
      if (cellPairing) return null;
      const out = fileLedger ? uploadingFromRows(fileLedger.rows()) : new Map();
      // The legacy sweep (a journal-less hub): the one file on the wire right now.
      const active = legacyPushRunning ? statusStore?.get()?.assets?.active : null;
      if (active) out.set(active, {});
      return out;
    },
    cancelAssetSweep: () => {
      if (!legacyPushRunning) return false;
      legacyPushCancel = true;
      return true;
    },
    retireForMove: (fromSlug, toRel) => serializeMembership(() => retireForMove(fromSlug, toRel)),
    commentDoor: cellPairing
      ? () => null
      : createCommentDoor({
          hubUrl: linkedHub.url,
          token: () => token,
          docNameFor: (slug) => docNameFor(slug),
          // the stored claim (re-read: a role change rewrites hubs.json) and the project's own
          // word at its last bootstrap — either one saying "no edit" sends the comment to the door
          canEdit: (canvas) =>
            acceptedLink?.manifest?.you?.readOnly !== true &&
            resolveAccess(accessFor(linkedHub.url)).can('edit', canvas),
          carries: (slug) => providers.has(slug),
          fetchImpl: hubFetch,
        }),
    proposeLane: (slug, lane, text, o) => {
      if (!acceptedOn()) return null;
      const projection = projections.get(slug);
      if (!projection) return null;
      const value = laneValueFromFile(lane, text);
      if (value === null) return null;
      const base = o?.baseText === undefined ? undefined : laneValueFromFile(lane, o.baseText);
      return projection.proposeLane(lane, value, {
        ...(base !== undefined && base !== null ? { baseContent: base } : {}),
        ...(o?.writeId ? { writeId: o.writeId } : {}),
        ...(o?.stageable === true ? { stageable: true } : {}),
        ...(lane === 'annotations' && o?.label ? { label: o.label } : {}),
      });
    },
    proposeLanes: (slug, lanes, o) => {
      if (!acceptedOn() || !acceptedLink) return null;
      if (!projections.has(slug)) return null;
      const out: Array<{
        lane: 'comments' | 'annotations' | 'meta' | 'html';
        content: string;
        baseContent: string;
      }> = [];
      for (const l of lanes) {
        const content = laneValueFromFile(l.lane, l.text);
        const baseContent = laneValueFromFile(l.lane, l.baseText);
        if (content === null || baseContent === null) return null;
        out.push({ lane: l.lane, content, baseContent });
      }
      // p8-fix-c2 #2 — THE SOURCE LANE BELONGS TO ITS PROJECTION, even inside a larger action.
      // Sent straight to the link, the projection knew nothing of it: the route's own write of
      // those bytes (`source-written`) was proposed AGAIN as a file edit, and when the hub refused
      // an action the route had long answered "queued" (an offline trash, somebody else's edit
      // first) nobody heard — the held conflict appeared only because the duplicate was refused
      // too. Through `proposeVia` the action goes out ONCE, under the projection's transaction id;
      // its file write is an echo of a pending value; and its answer settles there like any of
      // the projection's own: refused → held, both versions kept, whenever that answer comes.
      const html = out.find((l) => l.lane === 'html');
      const projection = html ? projections.get(slug) : undefined;
      const link = acceptedLink;
      const send = (tx?: { transactionId: string; dependsOn?: string[] }) =>
        link.lanesEdit(slug, out, {
          ...o,
          ...(tx?.transactionId ? { transactionId: tx.transactionId } : {}),
          // A dependency an AI run still holds is not on the hub yet; the action never waited
          // behind a run before, and does not start here.
          ...(tx?.dependsOn?.length && !link.stage.holdsDependency(tx.dependsOn)
            ? { dependsOn: tx.dependsOn }
            : {}),
        });
      const answer =
        (html && projection?.proposeVia('html', html.content, html.baseContent, send)) || send();
      return answer.then((r) => ({
        status: r.status,
        ...(r.code ? { code: r.code } : {}),
        ...(r.actionId ? { actionId: r.actionId } : {}),
      }));
    },
    proposeFiles: async (files, action) => {
      if (!acceptedOn() || !acceptedLink) return null;
      const link = acceptedLink;
      const edits: Array<{
        slug: string;
        lane: 'html' | 'meta' | 'annotations';
        content: string;
        baseContent: string;
      }> = [];
      const seen = new Set<string>();
      for (const f of files) {
        const clean = String(f?.rel ?? '')
          .replace(/\\/g, '/')
          .replace(/^\/+/, '');
        if (!clean || clean.split('/').some((s) => s === '..') || typeof f.text !== 'string')
          return { status: 'rejected', code: 'invalid' };
        const abs = path.join(ctx.paths.designRoot, clean);
        let hit: { slug: string; lane: 'html' | 'meta' | 'annotations' } | null = null;
        for (const [slug, d] of descriptors) {
          if (d.html === abs) hit = { slug, lane: 'html' };
          else if (d.meta === abs) hit = { slug, lane: 'meta' };
          else if (d.annotations === abs) hit = { slug, lane: 'annotations' };
          if (hit) break;
        }
        const projection = hit ? projections.get(hit.slug) : undefined;
        if (!hit || !projection) return { status: 'rejected', code: 'unknown-canvas' };
        const key = `${hit.slug}\0${hit.lane}`;
        if (seen.has(key)) return { status: 'rejected', code: 'invalid' };
        seen.add(key);
        const content = laneValueFromFile(hit.lane, f.text);
        if (content === null) return { status: 'rejected', code: 'invalid' };
        const baseContent = projection.agreedLane(hit.lane);
        if (content === baseContent) continue;
        edits.push({ ...hit, content, baseContent });
      }
      if (!edits.length) return { status: 'accepted' };
      const r = await link.docsEdit(edits, {
        kind: action.kind,
        label: action.label ?? 'Edit canvases',
      });
      if (r.status === 'accepted')
        await Promise.all(
          edits.map((e) => projections.get(e.slug)?.settleLane(e.lane, e.content) ?? true)
        );
      return {
        status: r.status,
        ...(r.code ? { code: r.code } : {}),
        ...(r.actionId ? { actionId: r.actionId } : {}),
      };
    },
    proposeFolder,
    acceptedMode: acceptedOn,
    acceptedModeKnown: () => (acceptedLink ? acceptedLink.mode !== 'unknown' : true),
    commentsConfirmedOnHub: (slug) => {
      // The canvas must be live on the hub right now: a provider that has
      // synced. In accepted mode its doc is the accepted replica (local writes
      // are refused), but only once THIS canvas's projection exists — before
      // that, a comment falls back to the local room and is not on the hub
      // (security review F1b). In legacy mode nothing may be unacknowledged.
      const p = providers.get(slug) as unknown as
        | { synced?: boolean; hasUnsyncedChanges?: boolean }
        | undefined;
      if (!p || p.synced !== true) return false;
      if (acceptedOn()) return projections.has(slug);
      return p.hasUnsyncedChanges === false;
    },
    acceptedWriteViolations: () => acceptedWriteViolations,
    acceptedHistory: async (q) => {
      if (!acceptedOn() || !acceptedLink) return null;
      // Fresh, not the cached manifest: a canvas created since the last
      // bootstrap has history too, and a stale map named no entry for it.
      const manifest = (await acceptedLink.refresh().catch(() => null)) ?? acceptedLink.manifest;
      if (!manifest) return null;
      const pathOf = new Map(manifest.docs.map((d) => [d.doc, d.path]));
      let entry: string | null = null;
      if (q.path) {
        const slug = slugForRepoRel(q.path);
        const doc = slug ? docNameFor(slug) : null;
        entry = manifest.docs.find((d) => d.doc === doc)?.entry ?? null;
        if (!entry) return [];
      }
      const you = manifest.you?.actor ?? null;
      const { history } = await acceptedLink.history({
        limit: Math.min(Math.max(q.limit ?? 50, 1), 200),
        before: q.before ?? null,
        entry,
        // S5.5 — "this person's actions of chat X", "Made by AI" (V2-1.5 §5.3)
        ...(q.chat ? { chat: q.chat } : {}),
        ...(q.kind ? { kind: q.kind } : {}),
        ...(q.mine && you ? { actor: you } : {}),
      });
      // In a cell every member's edits carry the studio's one credential: whose they are is `origin.member`,
      // and "mine" is this request's member (nobody's for an edit from before members were recorded).
      const me = isWorkspaceMode() ? (currentWriteOrigin()?.subject ?? '') : null;
      const rows = history.map((a) => {
        // S1.12b — per-canvas lanes (comments-only actions are not versions) + `origin.named`.
        const { canvases, lanes } = canvasLanes(
          a.effects,
          (d) => pathOf.get(d),
          (p) => /\.(tsx|html)$/i.test(p)
        );
        const named = namedField(a.kind, a.origin);
        const fields = originFields(a.origin);
        return {
          revision: a.revision,
          actionId: a.actionId,
          actor: fields.member ?? a.actor,
          mine:
            you !== null && a.actor === you && (me === null || (me !== '' && fields.member === me)),
          kind: a.kind,
          label: a.label,
          committedAt: a.committedAt,
          undoes: a.undoes,
          canvases,
          lanes,
          ...(named ? { named } : {}),
          ...fields,
          ...(typeof a.tx === 'string' ? { transactionId: a.tx } : {}),
        };
      });
      return q.mine ? rows.filter((r) => r.mine) : rows;
    },
    acceptedName: async (repoRel, revision, name) => {
      if (!acceptedOn() || !acceptedLink) return null;
      const slug = slugForRepoRel(repoRel);
      if (!slug) return { status: 'rejected', code: 'unknown-canvas' };
      if (!hubOffers('history.name')) return { status: 'rejected', code: 'hub-too-old' };
      return acceptedLink.name(slug, revision, name);
    },
    acceptedAside: async (repoRel, lane, content, label) => {
      if (!acceptedOn() || !acceptedLink) return null;
      const slug = slugForRepoRel(repoRel);
      if (!slug) return { status: 'rejected', code: 'unknown-canvas' };
      if (!hubOffers('history.aside')) return { status: 'rejected', code: 'hub-too-old' };
      return acceptedLink.aside(slug, lane, content, label);
    },
    // S1.18 — a stable link's entry → path, over a FRESH manifest (a canvas moved since the last
    // bootstrap must resolve to where it is now). No cleared set here: history/links.ts reads a
    // retired entry with no live document as trashed.
    acceptedLinkDocs: async () => {
      if (!acceptedOn() || !acceptedLink) return null;
      const manifest = (await acceptedLink.refresh().catch(() => null)) ?? acceptedLink.manifest;
      if (!manifest) return null;
      return manifest.docs.map((d) => ({ entry: d.entry, path: d.path, retired: !!d.retired }));
    },
    acceptedVersion: async (repoRel, revision, lane = 'html', o) => {
      if (!acceptedOn() || !acceptedLink) return null;
      const slug = slugForRepoRel(repoRel);
      if (!slug) return null;
      if (o?.aside) return acceptedLink.asideAt(slug, lane, revision);
      const r = await acceptedLink.laneAt(slug, lane, revision);
      return r.body || null;
    },
    settleSource: async (repoRel, ms) => {
      if (!acceptedOn() || !acceptedLink) return null;
      const slug = slugForRepoRel(repoRel);
      const projection = slug ? projections.get(slug) : undefined;
      return projection ? projection.settleDisk(ms) : null;
    },
    acceptedRestore: async (repoRel, revision, o) => {
      if (!acceptedOn() || !acceptedLink) return null;
      const slug = slugForRepoRel(repoRel);
      if (!slug) return { status: 'rejected', code: 'unknown-canvas' };
      const name = path.basename(repoRel).replace(/\.(tsx|html)$/i, '');
      if (o?.lanes) {
        if (!o.lanes.length) return { status: 'rejected', code: 'invalid' };
        return acceptedLink.restoreLanes(slug, o.lanes, o.label ?? `Restore ${name}`);
      }
      return acceptedLink.restore(
        [slug],
        revision,
        o?.label ?? `Restore ${name} to version ${revision}`
      );
    },
    chatUndoReady: () => {
      if (!acceptedOn() || !acceptedLink?.manifest) return null;
      const n = (acceptedLink.manifest as { capabilities?: { undoTargets?: unknown } })
        ?.capabilities?.undoTargets;
      return typeof n === 'number' && n > 1;
    },
    acceptedUndo: async (raw, redo = false, o) => {
      if (!acceptedOn() || !acceptedLink) return null;
      const target = asTarget(raw);
      const label = undoLabel(target, redo, o?.via);
      if ('chatId' in target) {
        const manifest = acceptedLink.manifest ?? (await acceptedLink.refresh().catch(() => null));
        const you = manifest?.you?.actor ?? null;
        if (!you) return { status: 'rejected', code: 'unreachable' };
        const { history } = await acceptedLink.history({
          limit: 200,
          chat: target.chatId,
          actor: you,
          kind: 'ai',
        });
        const ids = chatActionIds(
          history.map((a) => ({
            actionId: a.actionId,
            kind: a.kind,
            mine: a.actor === you,
            ...originFields(a.origin),
          })),
          target.chatId
        );
        if (!ids.ok) return { status: 'rejected', code: ids.code };
        return acceptedLink.undo({ actionIds: ids.actionIds }, false, label);
      }
      return acceptedLink.undo(target, redo, label);
    },
    textUndoConflict: async (raw, redo = false) => {
      if (redo || !acceptedOn() || !acceptedLink) return false;
      const link = acceptedLink;
      const you = link.manifest?.you?.actor ?? null;
      // the targets are this person's newest actions (the stack reads ≤ 200 rows): read once
      type Row = Awaited<ReturnType<typeof link.history>>['history'][number];
      let mine: Promise<Row[]> | null = null;
      const chatRows = new Map<string, Row>();
      return hubTextUndoConflict(asTarget(raw), {
        action: async (actionId) => {
          const hit = chatRows.get(actionId);
          if (hit) return hit;
          mine ??= link
            .history({ limit: 200, ...(you ? { actor: you } : {}) })
            .then((r) => r.history);
          return (await mine).find((a) => a.actionId === actionId) ?? null;
        },
        // p8-fix-d F12 — "Undo this chat" is judged on the very runs acceptedUndo will undo
        chat: async (chatId) => {
          if (!you) return null;
          const { history } = await link.history({
            limit: 200,
            chat: chatId,
            actor: you,
            kind: 'ai',
          });
          for (const a of history) chatRows.set(a.actionId, a);
          const ids = chatActionIds(
            history.map((a) => ({
              actionId: a.actionId,
              kind: a.kind,
              mine: a.actor === you,
              ...originFields(a.origin),
            })),
            chatId
          );
          return ids.ok ? ids.actionIds : null;
        },
        // #166 R3 — aborted at the check's deadline, capped while they stream in
        blob: (hash, signal) => link.blob(hash, { signal, maxBytes: HUB_UNDO_READ_MAX_BYTES }),
        head: (doc, signal) =>
          link.laneHead(doc, 'annotations', { signal, maxBytes: HUB_UNDO_READ_MAX_BYTES }),
      });
    },
    acceptedTrash: async () => {
      if (!acceptedOn() || !acceptedLink) return null;
      if (!acceptedLink.manifest) await acceptedLink.refresh().catch(() => null);
      if (!acceptedLink.trashOps()) return null;
      const listing = await acceptedLink.trash();
      return { ...listing, you: acceptedLink.manifest?.you?.actor ?? null };
    },
    acceptedTrashRestore: async (entry) => {
      if (!acceptedOn() || !acceptedLink) return null;
      if (!acceptedLink.manifest) await acceptedLink.refresh().catch(() => null);
      if (!acceptedLink.trashOps()) return null;
      const before = (await acceptedLink.trash().catch(() => null))?.canvases.find(
        (c) => c.entry === entry
      );
      const name = before ? path.posix.basename(before.path).replace(/\.(tsx|html)$/i, '') : null;
      const r = await acceptedLink.trashRestore(
        entry,
        name ? `Restored “${name}” from the trash` : 'Restored from the trash'
      );
      if (r.status !== 'accepted' || r.queued) return r;
      // S9.21b (V2-1.14 G1) — what an open tab had not sent when the canvas went to the trash was
      // parked with it; Restore brings those edits back into the chain too.
      if (before?.doc)
        void acceptedLink.client.requeueParked?.([before.doc]).catch((err: unknown) => {
          console.warn(`[sync] could not put back the edits kept with ${name ?? entry}: ${err}`);
        });
      // Where it came back: in place, or at `<name> 2` when the path was taken.
      const manifest = await acceptedLink.refresh().catch(() => null);
      const doc = manifest?.docs.find((d) => d.entry === entry && !d.retired);
      return doc?.path ? { ...r, path: doc.path } : r;
    },
    acceptedTrashClear: async (items) => {
      if (!acceptedOn() || !acceptedLink) return null;
      if (!acceptedLink.manifest) await acceptedLink.refresh().catch(() => null);
      if (!acceptedLink.trashOps()) return null;
      const r = await acceptedLink.trashClear(items, 'Cleared out the trash');
      if (r.status === 'accepted' && !r.queued) await trashWatch?.cleanup();
      return r;
    },
    prepareOffline: async () => {
      if (!filePlane) return null;
      let pulled = 0;
      let passes = 0;
      let failed = 0;
      for (; passes < 40 && !stopped; passes += 1) {
        lastPlaneResult = null;
        await runPlanePass({ floor: false });
        const r = lastPlaneResult as import('./file-plane.ts').FilePlaneResult | null;
        if (!r) break;
        pulled += r.pulled.length;
        failed = r.failed.length;
        if (r.pulled.length === 0 && !r.budgetExhausted) {
          return { complete: failed === 0, pulled, passes: passes + 1, failed };
        }
      }
      return { complete: false, pulled, passes, failed };
    },
    acceptedActionForContent: (repoRel, content) => {
      const slug = slugForRepoRel(repoRel);
      return slug ? (acceptedByContent.get(`${slug}|html|${hashBytes(content)}`) ?? null) : null;
    },
    conflictVersions: (repoRel) => {
      // A slug (the Sync panel's notice id) or a repo-relative canvas path.
      const slug = projections.has(repoRel) ? repoRel : slugForRepoRel(repoRel);
      const sides = slug ? projections.get(slug)?.conflictSides() : null;
      return slug && sides ? { slug, ...sides } : null;
    },
    resolveConflict: async (repoRel, choice, o) => {
      const slug = projections.has(repoRel) ? repoRel : slugForRepoRel(repoRel);
      const projection = slug ? projections.get(slug) : undefined;
      if (!slug || !projection) return null;
      const sides = projection.conflictSides();
      if (!sides) return null;
      if (choice === 'theirs') {
        // No await between the read of `mine` (the disk, read now) and the take.
        if (o?.ifMine !== undefined && sides.mine !== o.ifMine)
          return { status: 'rejected', code: 'changed' };
        projection.takeAccepted();
        return { status: 'taken' };
      }
      if (sides.mine === null) return { status: 'rejected', code: 'no-local-version' };
      // #14 — the css twin's side first (read before the html proposal can move anything): a
      // conflict on the css lane is the canvas's conflict too, and Keep mine that answered only
      // the html left the css held here and the project's css in the project — the notice went,
      // and came back after the next restart.
      const css = projection.heldCss();
      // Mine, on top of the version that won — a new action, never a rewind.
      const r = await projection.proposeLane('html', sides.mine, { baseContent: sides.theirs });
      if (!r) return null;
      if (r.status !== 'accepted') return { status: r.status, ...(r.code ? { code: r.code } : {}) };
      if (css && css.mine !== null) {
        const c = await projection.proposeLane('css', css.mine, { baseContent: css.theirs });
        if (!c) return null;
        if (c.status !== 'accepted')
          return { status: c.status, ...(c.code ? { code: c.code } : {}) };
      }
      statusStore?.clearSourceConflict?.(slug);
      return { status: r.status, ...(r.code ? { code: r.code } : {}) };
    },
    beginAiAction: (key, label, meta) => {
      if (!acceptedOn() || !acceptedLink) return;
      const { shell, ...rest } = meta ?? {};
      // p8-a1-claims — a window names its canvases repo-relative; a sidecar names its canvas
      const slugs = (shell?.files ?? [])
        .map((f) => slugForRepoRel(String(f).replace(/\.(?:meta|annotations)\.json$/i, '.tsx')))
        .filter((c): c is string => !!c);
      acceptedLink.stage.begin(key, label, {
        ...rest,
        ...(shell
          ? {
              shell: {
                call: shell.call,
                open: shell.open,
                slugs,
                ...(shell.all ? { all: true } : {}),
              },
            }
          : {}),
      });
    },
    endAiAction: async (key, outcome, o) => {
      if (!acceptedLink) return null;
      // The watcher delivers the last tool write a beat after the tool
      // returns; let it land in the stage before the stage closes.
      await new Promise((r) => setTimeout(r, AI_ACTION_SETTLE_MS));
      await (discoveryRescan?.flush() ?? Promise.resolve()).catch(() => {});
      const touched = acceptedLink.stage.summaryOf(key)?.touched;
      const r = await acceptedLink.stage.end(key, outcome, o);
      return r
        ? {
            status: r.status,
            ...(r.code ? { code: r.code } : {}),
            ...(typeof r.actionId === 'string' ? { actionId: r.actionId } : {}),
            ...(touched && Object.keys(touched).length ? { touched } : {}),
          }
        : null;
    },
    claimAiWrite: (key, repoRel, hash) => {
      const slug = slugForRepoRel(repoRel);
      if (slug && acceptedLink) acceptedLink.stage.claim(key, slug, hash ?? null);
    },
    settleShellCall: (key, call, claimed) => {
      if (!acceptedLink) return false;
      // N2 — each claimed file names its own lane of the canvas, never the whole canvas
      const lanes = (claimed ?? []).flatMap((f) => {
        const slug = slugForRepoRel(String(f).replace(/\.(?:meta|annotations)\.json$/i, '.tsx'));
        return slug ? [{ slug, lane: shellClaimLane(String(f)) }] : [];
      });
      return acceptedLink.stage.settleShellCall(key, call, lanes);
    },
    shellCall: (key, call) => {
      const w = acceptedLink?.stage.shellCall(key, call);
      if (!w) return null;
      const slugOf = (f: string) =>
        slugForRepoRel(String(f).replace(/\.(?:meta|annotations)\.json$/i, '.tsx'));
      return {
        all: w.all,
        covers: (repoRel) => {
          const s = slugOf(repoRel);
          return !!s && w.covers(s);
        },
        left: (repoRel) => {
          const s = slugOf(repoRel);
          return !!s && w.left(s);
        },
      };
    },
    claimAiDelete: (key, repoRel) => {
      const slug = slugForRepoRel(repoRel);
      if (slug && acceptedLink) acceptedLink.stage.claimDelete(key, slug);
    },
    unclaimAiDelete: (key, repoRel) => {
      const slug = slugForRepoRel(repoRel);
      if (slug && acceptedLink) acceptedLink.stage.unclaimDelete(key, slug);
    },
    // S5.11b — Run on a copy builds the copy from this, never from a busy run's staged bytes
    acceptedCanvas: (repoRel) => {
      const slug = slugForRepoRel(repoRel);
      return slug && acceptedLink ? acceptedLink.stage.accepted(slug, 'html') : null;
    },
    pendingEdits: (repoRel) => {
      if (!acceptedOn() || !acceptedLink) return null;
      const slug = slugForRepoRel(repoRel);
      if (!slug) return [];
      return acceptedLink.stage.waiting(slug).map((e) => ({
        transactionId: e.transactionId,
        label: e.label,
        madeAt: e.madeAt,
        ...(e.undoes ? { undoes: e.undoes } : {}),
      }));
    },
    undoPendingEdit: async (repoRel, transactionId) => {
      if (!acceptedOn() || !acceptedLink) return null;
      const stage = acceptedLink.stage;
      const slug = slugForRepoRel(repoRel);
      const edit = stage.waitingEdit(transactionId);
      // Gone out already (the run ended meanwhile): the caller undoes the action it became.
      if (!slug || !edit || edit.slug !== slug || edit.undoes)
        return { status: 'rejected', code: 'not-pending' };
      if (stage.waiting(slug).some((w) => w.undoes === transactionId))
        return { status: 'rejected', code: 'already-undone' };
      // A layout move / board stroke waiting behind a run has no inverse here yet (html only).
      if (edit.lane !== 'html') return { status: 'rejected', code: 'unsupported' };
      const projection = projections.get(slug);
      const html = descriptors.get(slug)?.html;
      if (!projection || !html) return { status: 'rejected', code: 'not-pending' };
      let disk: string;
      try {
        disk = readFileSync(html, 'utf8');
      } catch {
        return { status: 'rejected', code: 'not-pending' };
      }
      // The disk without THIS edit: the run's later writes and the person's later edits stay.
      const inverse = mergeSource(edit.content, edit.baseContent, disk);
      if (!inverse.ok) return { status: 'rejected', code: 'undo-conflict' };
      const answer = projection.proposeInverse(inverse.merged, transactionId);
      if (!answer) return null;
      const queued = stage.waiting(slug).find((w) => w.undoes === transactionId);
      if (!queued) {
        const o = await answer;
        return { status: o.status, ...(o.code ? { code: o.code } : {}) };
      }
      return { status: 'accepted', transactionId: queued.transactionId };
    },
    resolveAiAction: async (choice, runId) => {
      if (!acceptedLink || acceptedLink.stage.state !== 'held') return null;
      if (choice === 'discard') {
        const canvases = acceptedLink.stage.discard(runId);
        return { status: 'discarded', canvases };
      }
      // S5.5b — the touched artboards of what Keep publishes, for `project:action`.
      const touched: Record<string, string[]> = {};
      for (const run of acceptedLink.stage.runs())
        if (run.state === 'held' && (!runId || run.runId === runId))
          for (const [c, ids] of Object.entries(run.touched))
            touched[c] = [...new Set([...(touched[c] ?? []), ...ids])].sort();
      const r = await acceptedLink.stage.publish(runId);
      return r
        ? {
            status: r.status,
            ...(r.code ? { code: r.code } : {}),
            ...(typeof r.actionId === 'string' ? { actionId: r.actionId } : {}),
            ...(Object.keys(touched).length ? { touched } : {}),
          }
        : null;
    },
  };
}

/* ------------------------------------------------ DDR-064 pre-cutover gates */

/**
 * Upper bound on shared-doc canvases held live in one process — DDR-064
 * pre-cutover A6.
 *
 * Every shared-doc canvas is a PINNED room: a `Y.Doc` plus its history, kept in
 * memory for as long as a provider is attached, deliberately immune to the
 * last-browser-leaves drop. That immunity is what makes the ceiling necessary —
 * nothing else will ever reclaim them.
 *
 * Set well above any real project (the largest in-house one is 83 canvases) so
 * that in practice this is a runaway guard, not a product limit. Raise it with
 * `MAUDE_MAX_PINNED_ROOMS` if a real project ever meets it — and if one does,
 * that is a signal worth reading rather than a number worth bumping.
 */
/** Coalesce a burst of asset writes (dragging six images on) into one sweep. */
const ASSET_SWEEP_DEBOUNCE_MS = 1500;
/** S6.13 — how long a new canvas waits for the project to answer before its
 *  create is proposed straight into the outbox (offline ⌘N). */
const EARLY_CREATE_PROBE_MS = 1500;

export const DEFAULT_MAX_PINNED_ROOMS = 500;

function maxPinnedRooms(): number {
  const raw = Number.parseInt(process.env.MAUDE_MAX_PINNED_ROOMS ?? '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_PINNED_ROOMS;
}

/**
 * Filter the discovered set down to what may safely be synced.
 *
 * **A4 — document collisions.** Two canvases collide when they reach the SAME
 * wire document, not merely the same slug. `slugFor` flattens `/` to `-`, so
 * `ui/a/b.tsx` and `ui/a-b.tsx` share a slug; in a namespaced project
 * `sanitizeComponent` collapses further (an em dash and a hyphen, `a.b` runs,
 * 64-character truncation), so `ui/a—b.tsx` and `ui/a-b.tsx` share a document
 * though their slugs differ. The create/rename doors refuse such a name
 * (S1.23b, `sync-name-key.ts`), but a file written outside them — the AI's
 * Write, a `git pull`, Syncthing — never meets that guard, so this is the one
 * that holds. Grouping is by `docNameOf(slug)`, the FINAL wire name; the
 * doc-name algorithm itself is untouched, so v1 peers keep their ids.
 *
 * Two files on one document is not a degraded experience, it is silent
 * cross-contamination: each would receive the other's body as a remote change
 * and write it over itself, forever, on every peer. Neither file is more
 * correct than the other, so BOTH are excluded rather than one being picked —
 * refusing to sync two canvases is recoverable by renaming a file; overwriting
 * one with the other is not. Both files stay on disk untouched; `onCollisions`
 * lets the caller say so in the Sync panel (a console line never reaches a
 * terminal-free desktop user).
 *
 * **A6 — pinned-room ceiling.** Under shared-doc, admit at most
 * `maxPinnedRooms()`. Named loudly, because the ones past the ceiling stop
 * syncing and silence there would read as "sync is broken" with no cause.
 *
 * Exported for the pre-cutover tests.
 */
export interface DocCollision {
  /** The wire document both files would share. */
  docName: string;
  /** The colliding canvas bodies (absolute paths, scan order). */
  files: string[];
}

export interface AdmitCanvasesOptions {
  /** slug → wire document name (`docNameFor`). Default: the flat slug. */
  docNameOf?: (slug: string) => string;
  /** Called once per call with every collision found (never with an empty list). */
  onCollisions?: (collisions: DocCollision[]) => void;
}

/**
 * Every hold a file-plane pass reports, as Sync details rows (`FilePlaneStatus.held`). A pure
 * function of the pass result so the panel's words are pinned by a test (p8-held-surface).
 */
export function filePlaneHeld(
  result: import('./file-plane.ts').FilePlaneResult
): NonNullable<FilePlaneStatus['held']> {
  const held: NonNullable<FilePlaneStatus['held']> = [];
  if (result.deleteHeld) {
    held.push({
      kind: result.deleteHeld.direction === 'out' ? 'delete-out' : 'delete-in',
      count: result.deleteHeld.count,
      paths: result.deleteHeld.paths,
      ...(result.deleteHeld.folders ? { folders: result.deleteHeld.folders } : {}),
      ...(result.deleteHeld.digest ? { digest: result.deleteHeld.digest } : {}),
      detail:
        result.deleteHeld.direction === 'out'
          ? // Issue #207 (7b) — the row's two buttons are the answer (Delete on the hub too · Keep on the hub).
            heldDeleteDetail(result.deleteHeld.count, result.deleteHeld.folders ?? [])
          : // 2.1.1 T13 — the row's two buttons are the answer (Remove here too · Keep them here).
            heldIncomingDetail(result.deleteHeld.count, result.deleteHeld.folders ?? []),
    });
  }
  if (result.firstAnchorHeld) {
    held.push({
      kind: 'first-anchor',
      count: result.firstAnchorHeld.count,
      paths: result.firstAnchorHeld.paths,
      detail: `${result.firstAnchorHeld.count} files differ between this machine and the project, and neither copy has been reconciled here yet. Set linkedHub.resolveFirstAnchor to "keep-local" or "keep-cloud" to settle the whole set at once.`,
    });
  }
  // p8-held-surface — what the HUB holds back from the code lane (owner reads only). Without
  // this row a held file was not synced, not committed, and nobody was told.
  // #167 T5.3 — an overflowed hold list is a row even when it names nothing: files are held unlisted.
  if (result.codeHeld && (result.codeHeld.count > 0 || result.codeHeld.overflow === true)) {
    const overflow = result.codeHeld.overflow === true;
    // Burndown F4 — the version of each file the hub holds, so the row shows it and adopts that one.
    const files = result.codeHeld.paths.flatMap((h) =>
      h.sha256 && typeof h.size === 'number'
        ? [{ path: h.path, sha256: h.sha256, size: h.size }]
        : []
    );
    held.push({
      kind: 'code-held',
      count: result.codeHeld.count,
      paths: result.codeHeld.paths.map((h) => h.path),
      ...(files.length > 0 ? { files } : {}),
      ...(overflow ? { overflow: true as const } : {}),
      detail: codeHeldDetail(result.codeHeld.count, { overflow }),
    });
  }
  // #167 T5.3 item 6 — this Mac's canvases outside its canvas folders, held while none are declared.
  const outside = result.canvasOutsideFolders ?? [];
  if (outside.length > 0) {
    held.push({
      kind: 'canvas-outside-folders',
      count: outside.length,
      paths: outside,
      detail: canvasOutsideFoldersDetail(outside.length),
    });
  }
  // Issue #175 — files the project's server will not take. Counted already under
  // `progress.blocked` (class `refused`), so these rows are the per-file WHY, not a second count.
  const refused = result.hubRefused ?? [];
  const older = refused.filter((r) => r.older).map((r) => r.rel);
  if (older.length > 0) {
    held.push({
      kind: 'hub-older',
      count: older.length,
      paths: older,
      detail: hubOlderDetail(older.length),
    });
  }
  const final = refused.filter((r) => !r.older);
  if (final.length > 0) {
    held.push({
      kind: 'hub-refused',
      count: final.length,
      paths: final.map((r) => r.rel),
      detail: hubRefusedDetail(final.map((r) => r.reason)),
    });
  }
  if (result.reanchorHeld) {
    held.push({
      kind: 'reanchor',
      count: 0,
      paths: [],
      detail:
        'The project has asked to start over repeatedly, which is what a broken or hostile hub looks like. Nothing was overwritten. Sync retries by itself; if this persists, the hub needs looking at.',
    });
  }
  return held;
}

/**
 * Issue #175 — the Sync details sentence for files held back from a server too old to take them
 * (CONTRACT §4: what happened · what is safe · one verb).
 */
export function hubOlderDetail(count: number): string {
  return count === 1
    ? '1 file is a kind the project’s server is too old to take, so it doesn’t sync. It stays on this Mac. Update the server to Maude 2 to sync it.'
    : `${count} files are a kind the project’s server is too old to take, so they don’t sync. They stay on this Mac. Update the server to Maude 2 to sync them.`;
}

/**
 * Issue #175 — the Sync details sentence for files the server refused for good. Each reason is one
 * sentence carrying the server's own words in quotes (`refusalWords`); the row quotes the first
 * answer and says how many other answers there were.
 */
export function hubRefusedDetail(reasons: readonly string[]): string {
  const count = reasons.length;
  const answers = [
    ...new Set(reasons.map((r) => /“([^”]*)”/.exec(r)?.[1] ?? '').filter((a) => a !== '')),
  ];
  const others = answers.length - 1;
  const answered =
    answers.length === 0
      ? ''
      : ` — it answered “${answers[0]}”${others > 0 ? ` (and ${others} other answer${others === 1 ? '' : 's'})` : ''}`;
  return count === 1
    ? `1 file wasn’t taken by the project’s server${answered}. It stays on this Mac, and sync tries again when it changes.`
    : `${count} files weren’t taken by the project’s server${answered}. They stay on this Mac, and sync tries again when one changes.`;
}

/**
 * #167 T5.3 item 6 — the Sync details sentence for canvases outside the canvas folders, held on this
 * Mac while the project declares none (CONTRACT §4: what happened · what is safe · one verb).
 */
export function canvasOutsideFoldersDetail(count: number): string {
  return count === 1
    ? '1 file is a canvas outside your canvas folders, so it doesn’t sync. Nothing was removed. Open canvas folders and add its folder to sync it as a canvas.'
    : `${count} files are canvases outside your canvas folders, so they don’t sync. Nothing was removed. Open canvas folders and add their folders to sync them as canvases.`;
}

/**
 * p8-held-surface — the Sync details sentence for files the hub holds back from the code lane
 * (CONTRACT §4: what happened · what is safe · one verb). Only the owner reads it, and only the
 * owner sets the canvas folders, so the verb is theirs to take.
 */
export function codeHeldDetail(count: number, { overflow = false } = {}): string {
  // #167 T5.3 — the hub's hold list overflowed (its cap or a cut walk): files it could not name are
  // held back from the code lane too, so the row says so — even when it lists none.
  if (overflow && count === 0) {
    return 'Files made as canvases before the canvas folders were set may be held back: the project’s server couldn’t keep track of every one, so those outside the canvas folders don’t sync. Nothing was removed. Add their folders to the canvas folders to keep them as canvases.';
  }
  if (overflow) {
    return `${codeHeldDetail(count)} The project’s server couldn’t keep track of every one, so more may be held than are listed.`;
  }
  return count === 1
    ? '1 file was made or changed as a canvas before the canvas folders were set, and is outside them now, so it doesn’t sync. Nothing was removed. Add its folder to the canvas folders to keep it as a canvas.'
    : `${count} files were made or changed as canvases before the canvas folders were set, and are outside them now, so they don’t sync. Nothing was removed. Add their folders to the canvas folders to keep them as canvases.`;
}

/** The Sync-panel notice for one collision (CONTRACT §4: what happened · what is safe · one verb). */
export function docCollisionNotice(
  c: DocCollision,
  designRoot: string
): { id: string; severity: 'warn'; text: string } {
  const names = c.files.map(
    (f) =>
      `“${path
        .relative(designRoot, f)
        .split(path.sep)
        .join('/')
        .replace(/\.(tsx|html)$/i, '')}”`
  );
  const list =
    names.length <= 2
      ? names.join(' and ')
      : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  const lead = names.length <= 2 ? 'neither is syncing' : 'none of them is syncing';
  const safe = names.length <= 2 ? 'Both files are' : 'All the files are';
  return {
    id: `doc-collision-${c.docName}`,
    severity: 'warn',
    text: `${list} would share one sync document, so ${lead}. ${safe} safe on this machine. Rename one.`,
  };
}

export function admitCanvases(
  canvases: readonly CanvasDescriptor[],
  sharedDoc: boolean,
  opts: AdmitCanvasesOptions = {}
): CanvasDescriptor[] {
  const docNameOf = opts.docNameOf ?? ((slug: string) => slug);
  const byDoc = new Map<string, CanvasDescriptor[]>();
  for (const c of canvases) {
    // `buildDocName` throws on a slug with nothing left after sanitising; such
    // a canvas cannot reach the wire under that name, so it keys by its slug
    // (and collides only with an identical slug, as before).
    let key: string;
    try {
      key = docNameOf(c.slug);
    } catch {
      key = `\0slug:${c.slug}`;
    }
    const group = byDoc.get(key);
    if (group) group.push(c);
    else byDoc.set(key, [c]);
  }

  const admitted: CanvasDescriptor[] = [];
  const collisions: DocCollision[] = [];
  for (const [docName, group] of byDoc) {
    if (group.length > 1) {
      collisions.push({ docName, files: group.map((c) => c.html) });
      continue;
    }
    admitted.push(group[0] as CanvasDescriptor);
  }
  if (collisions.length > 0) {
    console.error(
      `[sync] ${collisions.length} document collision(s) — these canvases are NOT syncing, because two files sharing one document would overwrite each other (DDR-064 A4). Rename one of each pair:\n${collisions
        .map((c) => `  ${c.docName} ← ${c.files.join(' , ')}`)
        .join('\n')}`
    );
    opts.onCollisions?.(collisions);
  }

  if (!sharedDoc) return admitted;
  const cap = maxPinnedRooms();
  if (admitted.length <= cap) return admitted;
  const dropped = admitted.length - cap;
  console.error(
    `[sync] ${admitted.length} syncable canvases exceeds the shared-doc pinned-room ceiling of ${cap} (DDR-064 A6) — ${dropped} will NOT sync. Raise MAUDE_MAX_PINNED_ROOMS if this project is genuinely this large.`
  );
  return admitted.slice(0, cap);
}

/**
 * DDR-064 pre-cutover A7 — say, once, that a shared document is now crossing
 * the network.
 *
 * Under shared-doc the browser's live editing buffer IS the object that syncs to
 * the hub. That is a real change in what leaves this machine and when, and the
 * checklist asks for it to be stated rather than inferred from a release note.
 *
 * A cell is the exception, and deliberately so: the operator turned pairing on
 * per project, the hub is the cell's own loopback, and nothing leaves the
 * container. Consent was given by configuration, and repeating it at every
 * canvas boot would train an operator to skip the line that matters.
 */
let sharedDocNoticeShown = false;
function sharedDocNoticeText(url: string): string {
  return `shared-doc is ON for ${url} — your live editing buffer for each canvas is now the same object that syncs to the hub, not a copy reconciled through disk (DDR-064). Link only hubs you operate or trust.`;
}
function noticeSharedDocOnce(url: string, cellPairing: boolean): void {
  if (cellPairing || sharedDocNoticeShown) return;
  sharedDocNoticeShown = true;
  console.warn(`[sync] ${sharedDocNoticeText(url)}`);
}

/* ---------------------------------------------------------------- discovery */

/**
 * Scan `<designRoot>/{ui,system}/` for `.html` canvas files and return one
 * CanvasDescriptor per. Mirrors the existing api.ts file-tree scan but
 * specialised for the sync runtime (we only need the three paths per canvas,
 * not the full metadata).
 *
 * DDR-054 §2b / DDR-060 — `.tsx` canvases are deliberately EXCLUDED from sync.
 * The dev-server transpiles `.tsx` to JavaScript and serves it as
 * `application/javascript` in iframe same-origin; a hostile hub pushing
 * arbitrary TypeScript source would result in RCE (the audit's CRITICAL F1).
 * Since Phase 3.6 made `.tsx` the ONLY canvas format, this means real projects
 * discover zero syncable canvases — surfaced loudly by `surfaceNoSyncable`
 * (9.1-D) rather than silently. The per-canvas opt-in (`.meta.json.syncable:
 * true`) + CSP/sandbox gate that make `.tsx` syncable land in 9.1-A/B.
 */
export async function discoverCanvases(ctx: Context): Promise<CanvasDescriptor[]> {
  return (await scanCanvases(ctx)).canvases;
}

/** Result of a canvas-group scan: syncable descriptors + a tally of the .tsx
 *  canvases that exist but are NOT yet syncable (DDR-060 — they need the
 *  per-canvas opt-in + sandbox gate). The tsx count feeds 9.1-D's loud
 *  zero-syncable surface so the message can say *why* nothing syncs. */
export interface CanvasScan {
  canvases: CanvasDescriptor[];
  tsxCount: number;
}

export interface ScanOptions {
  /**
   * p8-hub-folder-boundary — walk every top folder the hub's kernel would take
   * as a canvas group, not only the declared ones. Only a hub's own studio
   * passes it, and only while the checkout declares no groups (`hubBoundary`).
   */
  undeclaredFolders?: boolean;
}

/** The group folders one scan walks: the declared set, plus — under the hub
 *  boundary — every top folder in the kernel's group charset (no `_` runtime
 *  dir, no dotted or hidden name, no `node_modules`). A folder already inside
 *  another listed folder is dropped so no canvas is walked twice. */
function scanGroupPaths(ctx: Context, opts: ScanOptions): string[] {
  // Everyone else walks exactly the declared groups, as before.
  if (!opts.undeclaredFolders) return ctx.cfg.canvasGroups.map((g) => g.path);
  let entries: import('node:fs').Dirent[] = [];
  try {
    entries = readdirSync(ctx.paths.designRoot, { withFileTypes: true });
  } catch {
    entries = [];
  }
  return scanFolderPaths(
    ctx.cfg.canvasGroups.map((g) => String(g.path)),
    entries,
    (rel) => {
      try {
        const st = statSync(path.join(ctx.paths.designRoot, rel));
        return st.isDirectory() ? `${st.dev}:${st.ino}` : null;
      } catch {
        return null;
      }
    }
  );
}

/**
 * The folder half of {@link scanGroupPaths}, pure (exported for
 * test/p8-boundary-harden.test.ts): the declared groups, then every listed top
 * folder the kernel would take as a group.
 *
 * TWO NAMES ARE ONE FOLDER ONLY WHEN THEY ARE ONE DIRECTORY (`idOf` = device +
 * inode, null when absent). Cells run on Linux, where `Brand/` and `BRAND/` are
 * different folders; de-duplicating names ignoring case dropped whichever listed
 * second, so an editor's `BRAND/zz.tsx` could knock the owner's `Brand/` out of
 * the scan and stop its canvases syncing on the cell (final-3 attacker L2). On a
 * case-insensitive Mac a declared `ui` and the listed `UI` share an inode and are
 * walked once, as before.
 */
export function scanFolderPaths(
  declared: readonly string[],
  entries: readonly { name: string; isDirectory(): boolean }[],
  idOf: (rel: string) => string | null
): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  const add = (rel: string, mustExist: boolean): void => {
    if (!rel || paths.includes(rel)) return;
    const id = idOf(rel);
    if (id !== null) {
      if (seen.has(id)) return;
      seen.add(id);
    } else if (mustExist) return;
    paths.push(rel);
  };
  for (const g of declared) add(g.replace(/^\/+|\/+$/g, ''), false);
  for (const e of entries) {
    if (e.isDirectory() && isUndeclaredGroupName(e.name)) add(e.name, true);
  }
  const lower = paths.map((p) => p.toLowerCase());
  return paths.filter(
    (p, i) => p && !lower.some((q, j) => j !== i && p.toLowerCase().startsWith(`${q}/`))
  );
}

export async function scanCanvases(ctx: Context, opts: ScanOptions = {}): Promise<CanvasScan> {
  const out: CanvasDescriptor[] = [];
  const counter = { tsx: 0 };
  // T3 (9.1-B) — LOAD-BEARING coupling (the plan's "two locks flip together"
  // invariant): a `.tsx` body is admitted to sync ONLY when the cross-origin
  // CSP/sandbox containment is active (`ctx.canvasOrigin` is set — Lock 2). The
  // sandbox is now ON BY DEFAULT, but a user can opt out with
  // MAUDE_CANVAS_ORIGIN_SPLIT=0; if they do, `canvasOrigin` is undefined and NO
  // `.tsx` syncs — the per-canvas opt-in is inert without the sandbox, and
  // decoupling them would re-open the CRITICAL F1 RCE (DDR-060, DDR-054 §F1).
  const splitActive = !!ctx.canvasOrigin;
  // DDR-079 (supersedes DDR-072) — TSX sync defaults ON for a linked project.
  // Absence of the flag = ON: a freshly-linked peer sees the project's TSX
  // without a hidden per-project opt-in (the recurring "I linked but my teammate
  // sees nothing" footgun). `linkedHub.syncTsx: false` is the explicit
  // project-wide opt-out; a per-canvas `.meta.json "syncable": false` still wins
  // for one canvas (see resolveSyncable). The Lock-2 sandbox coupling
  // (`splitActive`) is UNTOUCHED — a `.tsx` still syncs ONLY when the cross-origin
  // containment is active; decoupling them would re-open the F1 RCE (DDR-060).
  const projectSyncTsx = ctx.cfg.linkedHub?.syncTsx !== false;
  for (const groupPath of scanGroupPaths(ctx, opts)) {
    const groupAbs = path.join(ctx.paths.designRoot, groupPath);
    if (!existsSync(groupAbs)) continue;
    await walk(
      groupAbs,
      ctx.paths.designRoot,
      ctx.paths.commentsDir,
      ctx.paths.designRel,
      out,
      counter,
      splitActive,
      projectSyncTsx
    );
  }
  return { canvases: out, tsxCount: counter.tsx };
}

/**
 * T3 (9.1-B) + DDR-079 (was DDR-072) — resolve whether a `.tsx` body is syncable.
 *
 * Tri-state precedence:
 *  1. The sibling `<name>.meta.json` `"syncable"` boolean ALWAYS wins when
 *     present (`true` opts in, `false` opts out) — set by a human editing the
 *     sidecar; deliberately NOT in the untrusted `/_api/canvas-meta` PATCH
 *     whitelist (api.ts), so a hostile canvas/hub cannot flip its own body into
 *     or out of the sync set.
 *  2. Otherwise fall back to `projectSyncTsx` — which now defaults to TRUE
 *     (DDR-079); `linkedHub.syncTsx: false` is the explicit project-wide opt-out.
 *
 * Missing sidecar / parse error → no explicit verdict → the project default (on).
 */
function resolveSyncable(bodyAbs: string, projectSyncTsx: boolean): boolean {
  const metaAbs = bodyAbs.replace(/\.(tsx|html)$/i, '.meta.json');
  try {
    const obj = JSON.parse(readFileSync(metaAbs, 'utf8'));
    if (obj && typeof obj === 'object' && typeof obj.syncable === 'boolean') {
      return obj.syncable; // per-canvas verdict wins (true OR explicit false)
    }
  } catch {
    /* missing / unparseable sidecar → defer to the project default below */
  }
  return projectSyncTsx;
}

async function walk(
  dirAbs: string,
  designRoot: string,
  commentsDir: string,
  designRel: string,
  acc: CanvasDescriptor[],
  counter: { tsx: number },
  splitActive: boolean,
  projectSyncTsx: boolean
): Promise<void> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await readdir(dirAbs, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const abs = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      // Skip plugin runtime dirs.
      if (entry.name.startsWith('_')) continue;
      await walk(
        abs,
        designRoot,
        commentsDir,
        designRel,
        acc,
        counter,
        splitActive,
        projectSyncTsx
      );
      continue;
    }
    const ext = path.extname(entry.name).toLowerCase();
    // T3 (9.1-B) + DDR-072 — a `.tsx` syncs ONLY when the sandbox is active AND
    // it resolves to syncable (per-canvas sidecar verdict, else the project-level
    // `linkedHub.syncTsx` default — see resolveSyncable + the splitActive
    // coupling above). Otherwise tally it for 9.1-D's loud zero-syncable surface
    // so the message can explain *why* it isn't syncing.
    if (ext === '.tsx') {
      if (!(splitActive && resolveSyncable(abs, projectSyncTsx))) {
        counter.tsx += 1;
        continue;
      }
      // falls through to descriptor push (body = the .tsx file)
    } else if (ext !== '.html') {
      continue;
    }
    const slug = slugFor(abs, designRoot, designRel);
    acc.push({
      // `html` is the canvas BODY path — `.html` or an opted-in `.tsx`. The
      // sync codec treats the body as opaque Y.Text, so the field name is
      // historical; both formats round-trip identically (DDR-060).
      slug,
      html: abs,
      comments: path.join(commentsDir, `${slug}.json`),
      annotations: path.join(designRoot, `${slug}.annotations.json`),
      // The `.meta.json` sidecar sits next to the body: `Foo.tsx` → `Foo.meta.json`.
      meta: abs.replace(/\.(tsx|html)$/i, '.meta.json'),
      // The `.css` sibling: `Foo.tsx` → `Foo.css` (absent for inline-CSS canvases).
      css: abs.replace(/\.(tsx|html)$/i, '.css'),
    });
  }
}

/**
 * Blank the persisted status for a process that has just started.
 *
 * Deliberately NOT a rehydration. Presentation state (which hub, how many
 * canvases) is knowable up front; a per-document verdict is not — it is the
 * outcome of a handshake this process has yet to make. Carrying one over is how
 * a stale `auth-rejected` outlives the credential rotation that fixed it.
 *
 * Best-effort, like every other write to this file: a status that cannot be
 * written must not stop a project from syncing.
 */
function resetPersistedStatus(ctx: Context, url: string): void {
  try {
    atomicWrite(
      path.join(ctx.paths.designRoot, '_sync.json'),
      `${JSON.stringify(
        {
          url,
          canvases: 0,
          conflicts: [],
          state: 'connecting',
          queuedOps: 0,
          lastSyncAt: null,
          offlineSince: null,
          flash: null,
          updatedAt: Date.now(),
          docs: { synced: 0, pending: 0, rejected: 0 },
        },
        null,
        2
      )}\n`
    );
  } catch {
    /* best-effort — see the doc comment */
  }
}

/**
 * May a pulled canvas be materialised at this path?
 *
 * Asked of the PROVISIONAL target and again of whatever the document's own
 * `syncMeta.path` resolves to, because the two can be the same place: the
 * fallback is derived from the slug and the slug from the path, so
 * `system-colors_and_type` targets `system/colors_and_type.tsx` with or without
 * a path on the wire. A guard on the carried path alone is a guard on the
 * loudest half of the problem.
 *
 * Two refusals, both about what ALREADY occupies the location — which is
 * precisely what rule 7 does not speak to. Rule 7 ties a path to its own
 * DOCUMENT; it has nothing to say about the file already sitting there.
 */
function admitPullTarget(ctx: Context, slug: string, bodyAbs: string): boolean {
  const rel = path.relative(ctx.paths.designRoot, bodyAbs);
  // 1. A file that is already on this disk. "Hub-only" means "no local
  //    DESCRIPTOR", not "no local file": `scanCanvases` omits a canvas whose
  //    `.meta.json` says `syncable: false` — a security opt-out a hub must not
  //    be able to flip — and one the TSX sandbox gate excluded. Such a canvas is
  //    classified hub-only and pulled, and its target is the real file. Note
  //    `existsSync` settles the case-insensitive collision for free: `ui/card.tsx`
  //    IS `ui/Card.tsx` on macOS, and that is exactly how the fallback reaches a
  //    file the project meant to keep out of the sync set.
  if (existsSync(bodyAbs)) {
    console.warn(
      `[sync/${slug}] not pulling — ${rel} already exists on this machine and is not in ` +
        "this project's sync set (a `syncable: false` sidecar, or the TSX sandbox gate). " +
        'The local file is kept.'
    );
    return false;
  }
  // 2. A file that means something other than "a canvas". The `.css` and
  //    `.meta.json` siblings are derived from the body path and `system` is a
  //    DEFAULT canvas group, so `system-colors_and_type` writes its css lane
  //    straight over `tokensCssRel` — the stylesheet the dev server serves.
  if (collidesWithServedPaths(ctx, bodyAbs)) {
    console.warn(`[sync/${slug}] not pulling — ${rel} would overwrite a served project file.`);
    return false;
  }
  return true;
}

/**
 * True when the design root holds nothing but runtime state.
 *
 * The emptiness question the fresh-link relaxation actually needs to ask. It is
 * NOT "did the scan find canvases": the scan walks declared groups only and
 * applies the syncable + sandbox gates, so it returns zero for several projects
 * that are anything but bare.
 */
function designRootIsBare(ctx: Context): boolean {
  try {
    return readdirSync(ctx.paths.designRoot).every(
      (name) => name.startsWith('_') || name === '.git'
    );
  } catch {
    // No design root at all is as bare as it gets.
    return true;
  }
}

/**
 * True when a pulled body's sidecars would land on a file that means something
 * other than "a canvas".
 *
 * `.css` and `.meta.json` are derived from the body path, and `system` is a
 * DEFAULT canvas group — so a hub-chosen path inside it can put an attacker's
 * css lane exactly where `tokensCssRel` is served from. Rule 7 ties a path to
 * its own DOCUMENT; it says nothing about what already occupies that location.
 */
function collidesWithServedPaths(ctx: Context, bodyAbs: string): boolean {
  const served = new Set<string>();
  const add = (rel: unknown): void => {
    if (typeof rel === 'string' && rel) served.add(path.resolve(ctx.paths.designRoot, rel));
  };
  add(ctx.cfg.tokensCssRel);
  for (const ds of ctx.cfg.designSystems ?? []) add(ds?.tokensCssRel);
  add('config.json');
  const stem = bodyAbs.replace(/\.tsx$/i, '');
  return [bodyAbs, `${stem}.css`, `${stem}.meta.json`].some((p) => served.has(path.resolve(p)));
}

/**
 * `realpathSync`, but for a path that does not exist yet.
 *
 * `realpathSync` throws ENOENT on the file we are about to create, so walk up to
 * the deepest ancestor that DOES exist, resolve that, and re-attach the tail.
 * Any symlink already on the path is therefore followed, which is the whole
 * point: `path.resolve` is lexical, and `mkdirSync(recursive: true)` traverses a
 * symlinked directory without complaint.
 */
function realpathOfDeepestExisting(p: string): string {
  let cur = p;
  for (;;) {
    try {
      return path.join(realpathSync(cur), path.relative(cur, p));
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      cur = parent;
    }
  }
}

/** `<designRoot>/config.json` — the project's own declaration of itself. */
function designConfigPath(ctx: Context): string {
  return path.join(ctx.paths.designRoot, 'config.json');
}

/**
 * Is this copy a hub's own studio whose hub is still the folder boundary?
 * (p8-hub-folder-boundary, decision maude/v2-michal-hub-is-the-folder-boundary-before-config.)
 *
 * True only under cell pairing — the design root IS the hub's checkout — and only
 * while that checkout's `config.json` names no canvas group: absent or
 * unreadable, no `canvasGroups` array, or no entry with a path. That is the
 * kernel's own rule (hub `acceptedCanvasGroups` → `allowUndeclaredGroup`), so the
 * studio and its hub agree on which folders a canvas may live in. A desktop copy
 * is never the boundary: its one-shot fresh-link relaxation is unchanged.
 */
export function hubFolderBoundary(
  designRoot: string,
  { cellPairing }: { cellPairing: boolean }
): boolean {
  if (!cellPairing) return false;
  try {
    const cfg = JSON.parse(readFileSync(path.join(designRoot, 'config.json'), 'utf8'));
    // The one "declared" predicate the hub kernel, classifier and workspace
    // agent use too (canvas-path `declaredCanvasGroups`, final-3 attacker I2).
    return declaredCanvasGroups(cfg?.canvasGroups) === null;
  } catch {
    return true;
  }
}

export interface UndeclaredGroupGate {
  /** The fresh-link moment: a bare folder's first boot, until one group is learned. */
  readonly freshLink: boolean;
  closeFreshLink(): void;
  /**
   * May a canvas path sit outside every declared group? `strict` = a pull after
   * boot, which never gets the fresh-link relaxation — but does get the hub
   * boundary, because the kernel takes that path whenever it arrives.
   */
  accepts(opts?: { strict?: boolean }): boolean;
}

/** The two answers to "outside every declared group" a sync runtime gives. */
export function createUndeclaredGroupGate(
  freshLink: boolean,
  hubBoundary: () => boolean
): UndeclaredGroupGate {
  let fresh = freshLink;
  return {
    get freshLink() {
      return fresh;
    },
    closeFreshLink() {
      fresh = false;
    },
    accepts({ strict = false } = {}) {
      return hubBoundary() || (fresh && !strict);
    },
  };
}

/**
 * Give a freshly-linked, previously-empty folder a config of its own.
 *
 * A project pulled into a bare directory has no `config.json` (it is not part
 * of the sync lane), so it runs on the DEFAULT canvas groups — and a project
 * whose author calls their group `screens` would be listed by nothing. This
 * writes what the pull actually brought down, so the next boot needs no
 * relaxation and the tree lists the project it just received.
 *
 * A hub at format 2 or higher stamps `formatVersion` (decision 2A): the
 * pulled project is a format-N project, and without the stamp a later detach
 * or relink would read it back as format 1 (view only). A 1.x hub stamps
 * nothing — absent already means 1. The stamp is capped at SUPPORTED_FORMAT
 * (`persistableFormat`); exported for test/p8-secfix-format-clamp.test.ts.
 *
 * ADDITIVE AND ONE-SHOT. It refuses outright if a config already exists — a
 * user's own declaration is never edited by the sync runtime, and the caller's
 * `freshLink` gate means this cannot run on a project that had canvases.
 * Best-effort: a read-only design root costs the project its tidiness, never
 * its sync.
 *
 * NEVER IN A HUB'S OWN STUDIO (`cellPairing`, p8-docker-desktop-legs). A
 * paired studio's design root IS the hub's checkout, and the hub reads that
 * file's `canvasGroups` as the project's classification boundary (what a
 * writer may put where — the kernel's path check, the bootstrap every copy is
 * declared from). Seeded there, the studio's DEFAULT groups (`system`, `ui`)
 * fenced every other group out: a teammate's `screens/home.tsx` was refused
 * and every desktop copy drew an empty `system` folder. That boundary is the
 * project owner's to set (the owner-only project-config door), so a paired
 * studio pulls under the fresh-link relaxation and writes nothing.
 */
export function seedProjectConfig(
  ctx: Context,
  learnedGroups: ReadonlySet<string>,
  owned: boolean,
  hubFormat = 1,
  { cellPairing = false }: { cellPairing?: boolean } = {}
): boolean {
  if (cellPairing) return false;
  // The hub's format reached us over an unauthenticated /health; the versioned
  // config never records more than this build edits (p8-secfix-studio F5/D4).
  const keep = persistableFormat(hubFormat);
  const file = designConfigPath(ctx);
  if (existsSync(file) && !owned) return false;
  const declared = (ctx.cfg.canvasGroups ?? []).map((g) => g.path);
  const groups = [...declared, ...[...learnedGroups].filter((g) => !declared.includes(g))];
  try {
    atomicWrite(
      file,
      `${JSON.stringify(
        {
          name: ctx.cfg.name,
          designRoot: ctx.paths.designRel,
          canvasGroups: groups.map((p) => ({ label: p, path: p })),
          ...(keep >= 2 ? { formatVersion: keep } : {}),
        },
        null,
        2
      )}\n`
    );
    console.log(`[sync] wrote ${ctx.paths.designRel}/config.json (${groups.join(', ')}).`);
    return true;
  } catch (err) {
    console.warn(`[sync] could not write ${ctx.paths.designRel}/config.json: ${String(err)}`);
    return false;
  }
}

/**
 * The shape written to `<designRoot>/_sync.json` (and broadcast on the
 * 'sync:status' bus) when the project is linked but has zero syncable
 * canvases. DDR-060 / 9.1-D. Distinct from the live SyncStatusPayload — the
 * `notSyncable` discriminator lets the CLI status line and the browser banner
 * render the "linked but nothing syncs" state instead of a healthy one.
 */
export interface NoSyncablePayload {
  linked: true;
  notSyncable: true;
  url: string;
  reason: string;
  /** Count of .tsx canvases present (syncable once 9.1-A/B land). */
  tsxCount: number;
  canvases: 0;
  updatedAt: number;
}

/** Build the zero-syncable payload (exported for the CLI + tests). */
export function buildNoSyncablePayload(
  url: string,
  tsxCount: number,
  designRoot: string
): NoSyncablePayload {
  const reason =
    tsxCount > 0
      ? `${tsxCount} TSX canvas(es) found but none are syncable. TSX sync is ON by default (DDR-079), so this means it was opted OUT — either project-wide (.design/config.json linkedHub.syncTsx: false) or per canvas (.meta.json "syncable": false) — OR the cross-origin sandbox is off (MAUDE_CANVAS_ORIGIN_SPLIT=0 disables it, and TSX sync with it — DDR-060). Remove the opt-out / re-enable the sandbox to sync.`
      : `no canvases found under ${designRoot}.`;
  return {
    linked: true,
    notSyncable: true,
    url,
    reason,
    tsxCount,
    canvases: 0,
    updatedAt: Date.now(),
  };
}

/**
 * 9.1-D — replace the silent zero-canvas early-return with a loud surface:
 * a warn line, a `_sync.json` the CLI + browser read, and a bus broadcast.
 * Best-effort on the write/broadcast — a failure there must never throw into
 * the boot path (solo mode for unlinked projects is unaffected either way).
 */
function surfaceNoSyncable(ctx: Context, url: string, tsxCount: number): void {
  const payload = buildNoSyncablePayload(url, tsxCount, ctx.paths.designRoot);
  console.warn(`[sync] linked to ${url} but 0 syncable canvases — ${payload.reason}`);
  try {
    const file = path.join(ctx.paths.designRoot, '_sync.json');
    writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  } catch {
    /* best-effort — never throw into boot */
  }
  try {
    ctx.bus.emit('sync:status', payload);
  } catch {
    /* best-effort */
  }
}

function slugFor(absPath: string, designRoot: string, designRel: string): string {
  let rel = path.relative(designRoot, absPath);
  rel = rel.replace(/\\/g, '/');
  // Mirror api.fileSlug(): collapse path separators to '-', strip extension.
  const prefix = `${designRel.replace(/^\/+|\/+$/g, '')}/`;
  if (rel.startsWith(prefix)) rel = rel.slice(prefix.length);
  return rel
    .replace(/\//g, '-')
    .replace(/\s+/g, '_')
    .replace(/\.(tsx|html)$/i, '')
    .replace(/^\.+/, '')
    .toLowerCase();
}

/* ---------------------------------------------------------------- default provider */

/**
 * A ProviderFactory whose shared resources (the per-hub WebSocket) the runtime
 * can dispose on stop(). The call signature stays the plain ProviderFactory
 * shape so injected test stubs are unaffected.
 */
export interface DisposableProviderFactory extends ProviderFactory {
  /** Destroy the shared HocuspocusProviderWebsocket(s). Call AFTER provider
   *  destroys — a provider detach sends a Close message over the socket. */
  dispose(): void;
  /**
   * Take every shared socket down and bring it back up (issue #118).
   *
   * The escape hatch for a socket that reports `connected` and carries nothing
   * — see the stall watchdog in `start()`. Providers are NOT destroyed and are
   * NOT re-created: they stay attached across the cycle and re-authenticate on
   * the new socket, exactly as they do after any ordinary drop, so this costs a
   * handshake and never a re-attach.
   */
  reconnect(): void;
  /**
   * Close every shared socket and keep it closed — the desktop park
   * (`sync/park.ts`). Providers stay attached and learn of the close through
   * the socket's own `close` event, exactly as after a drop; nothing is
   * destroyed, so `unpark()` costs a handshake and never a re-attach.
   * Optional: a factory without it never parks.
   */
  park?(): void;
  /** Bring parked sockets back through the ordinary reconnect path. */
  unpark?(): void;
}

/**
 * Most documents one shared socket carries. Hocuspocus 4.3+ closes a socket
 * with more than 100 documents mid-authentication (`maxPendingDocuments`), so
 * this stays well under it with room for the refused documents a hub keeps
 * counting — see the socket choice in `createDefaultProviderFactory`.
 */
export const SOCKET_DOCUMENT_LIMIT = 64;

/** `SOCKET_DOCUMENT_LIMIT`, or a smaller positive override from
 *  `MAUDE_SYNC_SOCKET_DOCUMENTS` — so a harness can put a small project on
 *  several sockets without having to build a large one first. */
function socketDocumentLimit(): number {
  const n = Number.parseInt(process.env.MAUDE_SYNC_SOCKET_DOCUMENTS ?? '', 10);
  return Number.isFinite(n) && n > 0 && n < SOCKET_DOCUMENT_LIMIT ? n : SOCKET_DOCUMENT_LIMIT;
}

/**
 * The production provider factory — DDR-102: shared
 * `HocuspocusProviderWebsocket`s per hub URL, each carrying up to
 * `SOCKET_DOCUMENT_LIMIT` canvases' `HocuspocusProvider`s, instead of one
 * socket per canvas.
 * An 83-canvas project used to open 83 WebSockets at boot — the auth burst
 * tripped the hub's per-token rate limit (100/min) the moment two peers
 * booted together, and the per-socket retry storm then pinned the bucket
 * forever (the 2026-06-11 incident). NB: the hub still authenticates once per
 * DOCUMENT (each provider sends its own Auth message on socket open), so the
 * hub-side valid-token bucket resize is the companion fix — the multiplexing
 * kills the SOCKET burst and collapses the retry storm to one reconnect loop.
 *
 * Module + socket creation are lazy so tests / unlinked projects don't pay
 * the load cost. `loadModule` is injectable for unit tests.
 */
export function createDefaultProviderFactory(
  // biome-ignore lint/suspicious/noExplicitAny: dynamic import of optional dep.
  loadModule?: () => Promise<any>
): DisposableProviderFactory {
  // biome-ignore lint/suspicious/noExplicitAny: provider runtime typed at call site.
  let mod: any = null;
  // wsUrl → the shared sockets to that hub, each carrying at most
  // SOCKET_DOCUMENT_LIMIT documents (in practice a runtime only ever talks to
  // one hub, but the map keeps the contract exact).
  // biome-ignore lint/suspicious/noExplicitAny: provider runtime typed at call site.
  const sockets = new Map<string, Array<{ socket: any; names: Set<string> }>>();
  const allSockets = () => [...sockets.values()].flat().map((s) => s.socket);
  const perSocket = socketDocumentLimit();

  const factory = async (args: {
    url: string;
    token: string;
    documentName: string;
    document?: Y.Doc;
    format?: number;
  }): Promise<SyncProvider> => {
    if (!mod) {
      try {
        mod = await (loadModule ? loadModule() : import('@hocuspocus/provider'));
      } catch (err) {
        throw new Error(
          `@hocuspocus/provider unavailable — install it under apps/studio/. (${err instanceof Error ? err.message : String(err)})`
        );
      }
    }
    // Hocuspocus accepts ws:// or wss://; the linked URL is http(s)://, so swap
    // the scheme. The provider also accepts http(s):// and upgrades internally
    // in newer versions, but ws:// is explicit + portable.
    // V2-1.12 §5.4 — the socket declares the writer's file format; the hub
    // fences a writer of another format read-only.
    const wsUrl = withFormatParam(toWsUrl(args.url), args.format);
    // A DOCUMENT KEEPS ITS SOCKET; A FULL SOCKET TAKES NO NEW ONES.
    //
    // Hocuspocus (4.3+) closes a socket that has more than 100 documents
    // mid-authentication, and every document on a socket authenticates at
    // once — when it opens, and again on every reconnect. One socket for a
    // 123-canvas project was therefore cut off, reopened and cut off again
    // for as long as the copy ran: it never synced, and each lap spent the
    // designer's whole per-label allowance (2026-09-16 certification run,
    // 4 618 closes). Newer hubs raise the limit; deployed ones keep it.
    //
    // Names are never taken back off a socket. The hub keeps a pending slot
    // for a refused document that sends anything after its refusal — a
    // detach's Close included — until the socket closes, so what a socket has
    // EVER carried is what counts against the limit, not what it carries now.
    const shards = sockets.get(wsUrl) ?? [];
    sockets.set(wsUrl, shards);
    let shard =
      shards.find((s) => s.names.has(args.documentName)) ??
      shards.find((s) => s.names.size < perSocket);
    if (!shard) {
      // CONFIGURED, not defaulted (issue #118). The socket used to be built
      // from the URL alone, which inherited `timeout: 0` — no per-attempt
      // deadline — and that is the property that let one parked connection
      // attempt silence the whole link for as long as the process lived. The
      // other two are pinned rather than inherited so a provider upgrade cannot
      // move them without someone noticing here.
      // NO `timeout`. It is tempting — the default is 0, meaning a connection
      // attempt has no deadline at all — and it is a TRAP: `@lifeomic/attempt`
      // handles a timeout by calling `reject` DIRECTLY, bypassing the `onError`
      // path that is the only thing which schedules another attempt. So the
      // deadline does not retry the attempt, it ENDS THE CHAIN — and since
      // every one of hocuspocus's `connect()` call sites floats the promise and
      // this process registers no `unhandledRejection` handler, a hub merely
      // being slow would take the dev server down (security review 2026-09-03,
      // F2). A hub slower than the deadline is the NORMAL case this whole fix
      // is about: a sleeping cell's `/health` measured 14 s, and a container
      // cold-boot is routinely worse.
      //
      // Liveness is the runtime's job instead — see the stall watchdog in
      // `start()`, which is a layer we control and can make safe.
      shard = {
        socket: new mod.HocuspocusProviderWebsocket({
          url: wsUrl,
          messageReconnectTimeout: 30_000,
          maxDelay: 30_000,
        }),
        names: new Set<string>(),
      };
      shards.push(shard);
      if (process.env.MAUDE_SYNC_DEBUG === '1') {
        const tag = `[sync/socket ${shards.length}]`;
        const own = shard;
        own.socket.on('open', () => console.log(`${tag} open · ${own.names.size} document(s)`));
        own.socket.on('close', (e: { event?: { code?: number; reason?: string } }) =>
          console.log(
            `${tag} close ${e?.event?.code ?? '?'} ${e?.event?.reason ?? ''} · ${own.names.size} document(s)`
          )
        );
      }
    }
    shard.names.add(args.documentName);
    const socket = shard.socket;
    // Phase 9.2 (DDR-064) — attach to the shared room doc when the runtime
    // injected one; otherwise own a fresh doc (the legacy two-doc path).
    const document = args.document ?? new Y.Doc();
    // DDR-102 — rejections fan out to the runtime's aggregator (ONE debounced
    // warn with a reason-correct hint) instead of one 5-line warn per document
    // per retry. The reason is sanitized here, classified by the runtime.
    const authFailedCbs = new Set<(info: { reason: string }) => void>();
    // biome-ignore lint/suspicious/noExplicitAny: provider runtime is typed at the call site.
    const provider: any = new mod.HocuspocusProvider({
      websocketProvider: socket,
      name: args.documentName,
      token: args.token,
      document,
      onAuthenticationFailed: (data: { reason?: string }) => {
        const reason = (data?.reason ?? 'permission-denied').replace(/[\r\n]/g, ' ').slice(0, 200);
        for (const cb of authFailedCbs) cb({ reason });
      },
    });
    // With an injected websocketProvider the provider does NOT auto-attach
    // (manageSocket=false in @hocuspocus/provider 4.x) — attach explicitly.
    provider.attach();

    // `provider.synced` IS NOT TRUSTWORTHY ACROSS A STATUS TRANSITION.
    //
    // A provider learns a socket died only from the `close` EVENT, and the
    // library itself does not always raise one: `checkConnection()`'s
    // force-close branch (`closeTries > 2`) CALLS `this.onClose({code:4408})`
    // directly, and `cleanupWebSocket()` has already detached the raw handlers
    // by then — so no `close` is emitted, no provider's `boundOnClose` runs,
    // and every provider keeps `isSynced === true` through the teardown. That
    // branch is reached by exactly the failure this whole change is about: a
    // link that WAS healthy and then went quiet for 30 s.
    //
    // It gets worse quietly. `set synced` is a no-op when the value is
    // unchanged, so a provider left stale-true does not emit `synced` on its
    // NEXT genuine handshake either — the flag is wrong in both directions.
    //
    // Before this change the staleness was inert (nothing re-promoted on it).
    // `repromoteOnReconnect` makes it authoritative: `onceSynced()`
    // short-circuits on that field, so it would resolve instantly and report a
    // handshake that never happened, for every document, then disarm the stall
    // watchdog through its own `docs.synced > 0` guard (verification review
    // 2026-09-03, NEW-1 — the same defect as N1, arriving through the library
    // instead of through us).
    //
    // So: model the reset the missing event would have done. Assigning `false`
    // only flips the flag (the setter emits on `true` alone), which is exactly
    // the `synced` half of `HocuspocusProvider.onClose()` and none of its
    // awareness side effects — those belong to the real close event, and still
    // run when there is one.
    const resetSyncedOnDrop = (evt: { status?: string }): void => {
      if (evt?.status && evt.status !== 'connected' && provider.synced) provider.synced = false;
    };
    socket.on('status', resetSyncedOnDrop);

    let authedThisConnection = false;
    /** A save-mode notice's verdict on THIS connection; a new handshake supersedes it. */
    let modeWritable: boolean | null = null;
    provider.on('authenticated', () => {
      authedThisConnection = true;
      modeWritable = null;
    });
    const forgetAuthOnDrop = (evt: { status?: string }) => {
      if (evt?.status !== 'connected') {
        authedThisConnection = false;
        modeWritable = null;
      }
    };
    socket.on('status', forgetAuthOnDrop);
    return {
      document,
      // HocuspocusProvider creates a hub-synced Awareness by default; expose it
      // so the runtime can bridge it to the collab Room (Task 5).
      awareness: provider.awareness as Awareness | undefined,
      isRemoteOrigin: (origin: unknown) => origin === provider,
      // Writable = authenticated read-write ON THIS CONNECTION. A scope left
      // over from before a drop says nothing about the hub now: a project
      // switched to accepted revisions while this peer was away re-admits it
      // read-only, and anything written in between would be dropped there.
      isWritable: () =>
        authedThisConnection && (modeWritable ?? provider.authorizedScope === 'read-write'),
      noteWritable(writable: boolean) {
        if (authedThisConnection) modeWritable = writable;
      },
      onAuthenticated(cb: (scope: string) => void): () => void {
        const handler = (evt: { scope?: string }) => cb(String(evt?.scope ?? ''));
        provider.on('authenticated', handler);
        return () => provider.off('authenticated', handler);
      },
      onStateless(cb: (payload: string) => void): () => void {
        const handler = (evt: { payload?: string }) => {
          if (typeof evt?.payload === 'string') cb(evt.payload);
        };
        provider.on('stateless', handler);
        return () => provider.off('stateless', handler);
      },
      onStatus(cb: (status: ProviderStatus) => void): () => void {
        // The shared socket emits 'status' on every WS transition and every
        // ATTACHED provider re-emits it (forwardStatus), so per-provider
        // subscription keeps working under multiplexing.
        const handler = (evt: { status?: string }) => {
          const s = evt?.status;
          if (s === 'connected' || s === 'connecting' || s === 'disconnected') cb(s);
        };
        provider.on('status', handler);
        // Seed the subscriber with the CURRENT status immediately. On
        // localhost the WS can reach 'connected'/synced before this listener
        // attaches — waiting for the *next* transition would leave the
        // connection monitor un-seeded and `_sync.json` never written. The
        // socket (not the provider) owns the live status under multiplexing.
        const cur = socket.status;
        if (cur === 'connected' || cur === 'connecting' || cur === 'disconnected') cb(cur);
        return () => provider.off('status', handler);
      },
      onAuthFailed(cb: (info: { reason: string }) => void): () => void {
        authFailedCbs.add(cb);
        return () => authFailedCbs.delete(cb);
      },
      onceSynced(signal?: AbortSignal): Promise<void> {
        return new Promise<void>((resolve) => {
          if (provider.synced) {
            resolve();
            return;
          }
          const handler = () => {
            cleanup();
            resolve();
          };
          // Detach on abort as well as on success — see the interface doc. The
          // promise is deliberately NOT rejected: callers race it against their
          // own ceiling and read a separate flag, so a rejection here would be
          // an unhandled one at every site that stops waiting.
          const cleanup = () => {
            provider.off('synced', handler);
            signal?.removeEventListener('abort', cleanup);
          };
          if (signal?.aborted) {
            resolve();
            return;
          }
          provider.on('synced', handler);
          signal?.addEventListener('abort', cleanup, { once: true });
        });
      },
      destroy() {
        socket.off('status', resetSyncedOnDrop);
        socket.off('status', forgetAuthOnDrop);
        // Detaches from the shared socket (sends a per-document Close); the
        // socket itself is destroyed by dispose() after all providers.
        provider.destroy();
      },
    };
  };

  return Object.assign(factory, {
    dispose(): void {
      for (const socket of allSockets()) {
        try {
          socket.destroy();
        } catch {
          /* best-effort */
        }
      }
      sockets.clear();
    },
    reconnect(): void {
      for (const socket of allSockets()) {
        try {
          // NOT `disconnect()` + `connect()` — that pair WEDGES THE SOCKET SHUT,
          // deterministically, in exactly the state this is called from
          // (security review 2026-09-03, F1). `disconnect()` sets
          // `shouldConnect = false` and closes the WS without touching
          // `status`; the close event is asynchronous, so the immediately
          // following `connect()` hits its own first guard —
          // `if (this.status === WebSocketStatus.Connected) return;` — which
          // sits ABOVE the line that would restore `shouldConnect`. When the
          // close finally lands, `onClose`'s re-arm reads
          // `!cancelWebsocketRetry && shouldConnect` → false, and nothing else
          // re-arms it. The recovery action would have turned a stall that
          // survives a restart into a link that never reconnects again.
          //
          // So take the path the library is actually built around: close the
          // raw socket and let its OWN close-driven reconnect run — byte for
          // byte what happens when the hub drops us, which is the best-tested
          // path in the provider. `shouldConnect` stays true, and
          // `cancelWebsocketRetry` is already clear (only `onOpen` clears it,
          // and a socket reporting `connected` has been through `onOpen`).
          //
          // `connect()` is the fallback for the no-live-socket case ONLY, where
          // status is not `Connected` and it therefore does not early-return.
          //
          // EMIT THE EVENT — do not call the handler.
          //
          // `HocuspocusProviderWebsocket.onClose()` looks like the right entry
          // point (`checkConnection()` calls it with this exact 4408 frame) and
          // calling it directly is WRONG in a way that is invisible until you
          // read who else listens. That method emits `status` and `disconnect`
          // — never `close`. Each attached PROVIDER learns about a drop through
          // `websocketProvider.on('close', boundOnClose)`, and
          // `HocuspocusProvider.onClose()` is the only thing that resets
          // `isAuthenticated` and `synced`. Skip the event and every provider
          // keeps `synced === true` across the reconnect; `set synced` is a
          // no-op when unchanged, so the NEXT real handshake emits nothing
          // either, and `onceSynced()` — which short-circuits on that field —
          // resolves instantly for all 85 documents against a socket that has
          // completed no handshake at all. The recovery would have manufactured
          // `docs.synced = 85` out of nothing, and then disarmed the watchdog
          // permanently through its own `docs.synced > 0` guard (verification
          // review 2026-09-03, N1).
          //
          // Emitting is what the raw socket's own handler does
          // (`onCloseHandler = (payload) => this.emit('close', {event: payload})`),
          // and the constructor registers `this.on('close', this.onClose)` —
          // so this runs every provider's reset AND the socket's own cleanup +
          // re-arm. THAT is "byte for byte what happens when the hub drops us";
          // the handler call only resembled it.
          socket.emit('close', { event: { code: 4408, reason: 'forced' } });
        } catch (err) {
          console.warn(`[sync] socket reconnect failed: ${(err as Error).message}`);
        }
      }
    },
    park(): void {
      for (const socket of allSockets()) {
        try {
          // `disconnect()` IS right here, where it is wrong in `reconnect()`:
          // it sets `shouldConnect = false` so the close does NOT re-arm, which
          // is the whole point of parking. The raw close still emits `close`,
          // so every provider resets `isAuthenticated`/`synced` as after any
          // drop.
          socket.disconnect();
        } catch (err) {
          console.warn(`[sync] socket park failed: ${(err as Error).message}`);
        }
      }
    },
    unpark(): void {
      for (const socket of allSockets()) {
        try {
          // THE WEDGE (see `reconnect()`): `connect()` returns early while the
          // status still reads `connected`, ABOVE the line that restores
          // `shouldConnect`. A park's close normally landed long ago; if it has
          // not, restore the flag and let that close re-arm the socket itself.
          if (socket.status === 'connected') {
            socket.shouldConnect = true;
            continue;
          }
          void Promise.resolve(socket.connect()).catch(() => {});
        } catch (err) {
          console.warn(`[sync] socket unpark failed: ${(err as Error).message}`);
        }
      }
    },
  });
}

/** Convert an http(s):// URL to ws(s):// for the HocuspocusProvider. */
export function toWsUrl(httpUrl: string): string {
  if (httpUrl.startsWith('https://')) return `wss://${httpUrl.slice('https://'.length)}`;
  if (httpUrl.startsWith('http://')) return `ws://${httpUrl.slice('http://'.length)}`;
  return httpUrl;
}

/**
 * Rewrite .design/config.json to drop `linkedHub.adopt`. Called once after
 * all canvases finish their first adopt-reconcile. DDR-054 §2i (defender I5).
 * Best-effort — failure logs and leaves the disk flag in place; the only
 * downstream cost is the user being prompted to re-run adopt.
 */
function clearAdoptFlag(ctx: Context): void {
  const cfgPath = path.join(ctx.paths.repoRoot, '.design', 'config.json');
  if (!existsSync(cfgPath)) return;
  try {
    const raw = JSON.parse(readFileSync(cfgPath, 'utf8')) as {
      linkedHub?: { adopt?: boolean; lastAdoptedAt?: number };
    };
    if (!raw?.linkedHub?.adopt) return;
    raw.linkedHub.adopt = undefined;
    raw.linkedHub.lastAdoptedAt = Date.now();
    // Strip undefined values via stringify/parse so the JSON output is clean.
    const cleaned = JSON.parse(JSON.stringify(raw));
    writeFileSync(cfgPath, `${JSON.stringify(cleaned, null, 2)}\n`, 'utf8');
    console.log('[sync] adopt complete — cleared linkedHub.adopt from .design/config.json');
  } catch (err) {
    console.warn(
      '[sync] failed to clear linkedHub.adopt:',
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Refuse non-loopback ws:// / http:// (cleartext token exposure to MITM).
 * DDR-054 §2e (attacker F9). Returns null on accept, error string on refuse.
 *
 * Loopback hosts (localhost, 127.0.0.1, [::1], ::1) keep ws:// allowed for
 * local hub development. Non-http(s)/ws(s) schemes are refused outright.
 */
export function checkUrlScheme(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return `invalid hub URL: ${url}`;
  }
  const proto = u.protocol.toLowerCase();
  if (proto !== 'http:' && proto !== 'https:' && proto !== 'ws:' && proto !== 'wss:') {
    return `unsupported hub URL scheme: ${proto} (expected https:// or wss://)`;
  }
  const isPlaintext = proto === 'http:' || proto === 'ws:';
  if (!isPlaintext) return null;
  if (!isLoopbackHost(u.hostname)) {
    return `plaintext URL (${proto}//) is only allowed for loopback hosts. Use wss:// for ${u.hostname.toLowerCase()} or change the host to localhost.`;
  }
  return null;
}

/**
 * DDR-072 — true when the hub URL points at a loopback host (localhost,
 * 127.0.0.1, ::1). Used to suppress the `syncTsx` boot banner for local dev
 * hubs (no remote exfil concern). Unparseable URL → treated as non-loopback
 * (fail loud / show the banner). Mirrors checkUrlScheme's loopback host set —
 * literally, both call `isLoopbackHost` (`sync/loopback.ts`).
 */
export function isLoopbackHubUrl(url: string): boolean {
  try {
    return isLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}
