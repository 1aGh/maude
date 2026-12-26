import { claimCreatedCanvas, runForCreate } from './ai/create-claim.ts';
import {
  claimWritesForChat,
  hookClaims,
  noWriteClaim,
  routeWriteClaim,
  withWriteClaim,
} from './ai/write-claim.ts';
import { MAX_ELEMENTS } from './annotations/constants.ts';
import { parseOps as parseAnnotationOps } from './annotations/ops.ts';
import { runTagGate, runTagRefusalResponse } from './annotations/run-tag.ts';
import { serializeBoard } from './annotations/schema.ts';
import { VOTE_DOOR_REFUSAL, voteDoorOnly } from './annotations/vote-guard.ts';
import { validAnnotationWriteId } from './annotations-sync.ts';
import { artboardLabels } from './edit-ops/duplicate-at-width.ts';
import { MAX_ANNOTATIONS_BYTES } from './sync/limits.ts';
// HTTP layer for Bun.serve.
//
// Designed for extension — Phase 3.6 adds /ui/:slug + /_bun_hmr by appending to
// the route table without rewriting this module. The `fetch` export is the
// top-level fall-through for paths Bun's `routes` field doesn't cover.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, rmSync, unlinkSync, watch } from 'node:fs';
import { basename, join, posix, relative, resolve, sep } from 'node:path';
// Ownership mutations live with the CLI on purpose — see /_api/sync/ownership.
import { adoptToHub, detachToRepo, ownershipState } from '../../cli/lib/design-ownership.mjs';
import { assetReferrers, type Closure, localDepsFromSource } from './access/closure.ts';
import {
  canvasOnlyLogPaths,
  canvasOriginTarget,
  diffRefusal,
  diffShaVisible,
  exportTargetVerdict,
  filterAcceptedHistory,
  filterAssetListing,
  filterConfig,
  filterGitBranches,
  filterGitDiff,
  filterGitStatus,
  filterIndexSearch,
  filterIndexSnapshot,
  filterTrashListing,
  mergeCanvasOnlyLog,
  projectVisibility,
  type Seer,
  seerOf,
} from './access/filters.ts';
import {
  currentFrame,
  FRAME_PARAM,
  type FrameScope,
  frameKeyFor,
  frameReadsProjectMedia,
  frameSubjectOf,
  frameTokenOf,
  inputsRefusal,
  loadFrameSecret,
  mintFrameCap,
  narrowToFrame,
  verifyFrameCap,
} from './access/frame.ts';
import { closureConfigFor } from './access/known-canvases.ts';
import { entryRel, refusedDesignInputs, refusedInputsFor } from './access/refused-inputs.ts';
import {
  ACP_REFUSAL,
  accessForDesktop,
  accessFromProxy,
  COMMENT_WRITE_PATTERNS,
  COMMENT_WRITES,
  canvasOnlyRefused,
  canvasScopeRefusal,
  diskProjectReader,
  EXPORT_WRITES,
  type GateInput,
  localGate,
  notInScopeResponse,
  SESSION_WRITES,
  targetOf,
  toDesignRel,
  writeCapability,
} from './access/request.ts';
import { type Access, sees as accessSees, accessView } from './access/scope.ts';
import { type AskQueue, createAskQueue, currentAllowanceResetsAt } from './acp/ask-queue.ts';
import { createConnectedFact } from './acp/connected-fact.ts';
import {
  cancelSignin,
  getClaudeAuthStatus,
  getInstallState,
  isSigninInFlight,
  startInstall,
  startSignin,
} from './acp/login-state.ts';
import { probeAcpAvailability, probeAcpAvailabilityAuthed } from './acp/probe.ts';
import { activitySnapshot, runningChats } from './acp/running.ts';
import {
  chatTranscriptSeq,
  deleteChat,
  groupChatsByCanvas,
  listChats,
  readChatMessages,
  writeChatMeta,
} from './acp/transcript.ts';
import { actionsManifestVersion } from './actions/manifest-version.ts';
import { createLocalLeaseHome } from './ai/lease-home.ts';
import { createRunRegistry, type RunRegistry } from './ai/runs.ts';
import { type Api, ASSET_CHUNK_BYTES, ASSET_MAX_BYTES, ASSET_MAX_VIDEO_BYTES } from './api.ts';
import { addedRelOf, recordAssetAdded } from './asset-added.ts';
import { importBrandRequest } from './bin/_brand-site.mjs';
import { buildCanvasModule } from './canvas-build.ts';
import {
  buildCanvasSandboxed,
  buildStats,
  sandboxFailureClass,
  withBuildSlot,
} from './canvas-build-sandbox.ts';
import {
  invalidateSharedCanvasLib,
  SHARED_LIB_SLUG_RE,
  type SharedCanvasLib,
  sharedCanvasLib,
  sharedCanvasLibByHash,
  withSharedCanvasLib,
} from './canvas-lib-module.ts';
import { canvasLibPath } from './canvas-lib-resolver.ts';
import { budgetFromEnv, createModuleCache, moduleBytes } from './canvas-module-cache.ts';
import { TranspileError } from './canvas-pipeline.ts';
import {
  CanvasBuildError,
  canvasSourceSig,
  recordBuildFailure,
  recordCanvasBuild,
} from './canvas-source/errors.ts';
import { rememberCanvasBuild } from './canvas-source-memo.ts';
import { createCloudEndpoints } from './cloud/endpoints.ts';
import type { AiActivity } from './collab/ai-activity.ts';
import { localAuthor } from './comments/local-author.ts';
import type { Context } from './context.ts';
import { reloadConfig } from './context.ts';
import { buildDebugBundle } from './debug-bundle.ts';
import { createDescribeService, type DescribeService, envDescriber } from './describe/batch.ts';
import { probeSetupReadiness } from './design-setup-readiness.ts';
import { diagnostics, registerStatus, report } from './diagnostics/store.ts';
import { createDsEngine, kernelPortFrom } from './ds/engine.ts';
import { heldArtboards } from './ds/make.ts';
import { createDsOutsideWatcher } from './ds/outside.ts';
import { type ShellDsParams, shellDsParams } from './ds/shell-ds-params.ts';
import { injectFallbacks } from './ds/shell-fallbacks.ts';
import { registerDsUndoHook } from './ds/undo-hook.ts';
import { createReferenceLanes } from './edit-ops/references.ts';
import { frameAncestors } from './embed-origins.ts';
import { closureFingerprint } from './exporters/door-fingerprint.ts';
import { contentDisposition } from './exporters/file-names.ts';
import { isScopeValidForFormat, scopeRefusalMessage } from './exporters/format-scopes.ts';
import { createHubRenderDoorGetter } from './exporters/hub-render-door.ts';
import { type Format, isFormat, isScope, type Scope } from './exporters/index.ts';
import { ExportJobIdError, type ExportJobQueue, ExportQueueFullError } from './exporters/jobs.ts';
import { createRectsRunner } from './exporters/rects-runner.ts';
import {
  type CloudRenderDoor,
  cloudLabel,
  cloudTargetFacts,
  createCloudExports,
  desktopCloudFacts,
  intentRole,
} from './exporters/remote.ts';
import { renderSecondsStats } from './exporters/render-seconds.ts';
import { type ActiveJsonShape, resolveScope } from './exporters/scope.ts';
import { isV2Body } from './exporters/spec-v2.ts';
import { createFigmaEndpoints } from './figma/endpoints.ts';
import { generatedClipAnalysis } from './footage/schema.ts';
import { createFootageStore, FOOTAGE_MAX_BYTES } from './footage-store.ts';
import {
  asFormat,
  canvasFormatLine,
  FORMAT_GATE_OPTS,
  formatConfigFields,
  formatGate,
  formatGateAllowsWrite,
  formatRefusalResponse,
  projectFormat,
} from './format.ts';
import {
  type AudioMatch,
  type Candidate,
  rankMatches,
  sanitizeReuseText,
} from './generation/audio-library.ts';
import { localizeGenAsset } from './generation/download.ts';
import {
  downloadGemmaModel,
  ffmpegAvailable,
  getOllamaModel,
  listGemmaModels,
  listScoutModels,
  mlxSetup,
  mlxVlmAvailable,
  OLLAMA_RECOMMENDED_MODEL,
  ollamaSetupOptions,
  ollamaStatus,
  pullOllamaModel,
} from './generation/gemma-models.ts';
import { type GenerationJobQueue, GenerationQueueFullError } from './generation/jobs.ts';
import {
  configuredProviders,
  deleteProviderKey,
  getProviderKey,
  isConfigured,
  setProviderKey,
} from './generation/keys.ts';
import {
  isKeyframeEngine,
  isTranscriptionProvider,
  readKeyframeEngine,
  readTranscriptionProvider,
  writeKeyframeEngine,
  writeTranscriptionProvider,
} from './generation/prefs.ts';
import {
  createAdapter,
  getProviderDescriptor,
  hasProvider,
  listProviders,
} from './generation/registry.ts';
import {
  createSpendGuard,
  estimateJobCost,
  readSpendSettings,
  type SpendGuard,
} from './generation/spend.ts';
import { validateGenRequest } from './generation/types.ts';
import {
  downloadWhisperModel,
  getWhisperModel,
  listWhisperModels,
  removeWhisperModel,
  resolveAutoEngine,
  whisperSetup,
} from './generation/whisper-models.ts';
import { refuseCheckoutRewrite } from './git/accepted-guard.ts';
import { createGitEndpoints } from './git/endpoints.ts';
import { gitCommitFiles, gitShowFile } from './git/service.ts';
import { createGitHubEndpoints } from './github/endpoints.ts';
import { createHandoffs } from './handoff/run.ts';
import { trashArtboardRestorer } from './history/restore-artboard-action.ts';
import {
  cssOverridesFor,
  injectVersionMeta,
  type LaneReaders,
  laneAtRef,
  type VersionSource,
} from './history/version-lanes.ts';
import type { GitEntry } from './history/versions.ts';
import { createHistory } from './history.ts';
import { assetsResponse } from './index/assets-response.ts';
import { warmDsUsage } from './index/ds-usage.ts';
import { extractCanvas } from './index/extract.ts';
import {
  type AttributionCache,
  attributionDir,
  createAttributionCache,
} from './index/extractors/attribution-cache.ts';
import { historySourceFromRuntime } from './index/history-source.ts';
import { kickWhenReady } from './index/scan-kick.ts';
import { createIndexService } from './index/service.ts';
import { pidOf, projectDir } from './index/snapshot.ts';
import { feedVersionsToIndex } from './index/version-feed.ts';
import type { InspectRegistry } from './inspect.ts';
import { canvasSlug, writeLocator } from './locator.ts';
import { parsePrepareBody, prepareManagedProject } from './managed-projects.ts';
import { materializeMissing } from './materialize-client.ts';
import { createHubReachability } from './outbox/hub-reachability.ts';
import { createOutbox, type GateFacts, type IntentRecord } from './outbox/index.ts';
import { exportCloudSender } from './outbox/senders/export-cloud.ts';
import { isUnderOrEqual, resolveUrlPathUnder } from './path-containment.ts';
import { BIN_DIR, DEV_SERVER_ROOT, MEDIA_DIR, STICKERS_DIR } from './paths.ts';
import { createPhotoStore, EDIT8_RE, PHOTO_EDIT_MAX_BYTES } from './photo-store.ts';
import { probeReadiness } from './readiness.ts';
import {
  type AgentRouteDeps,
  allSpecs,
  announceAction,
  assetStateDepsFor,
  canvasPathsOfIndex,
  cloudExportResponse,
  createTrashWriteStop,
  voteHomeResolver as createVoteHomeResolver,
  type ExportRouteDeps,
  gateSpecV2,
  generateDepsFor,
  type HandoffRouteDeps,
  heldByAiRefusal,
  planExportV2,
  resolveQueuedHandoff,
  riderPatch,
  runStageHooks,
  type ShareRouteDeps,
  shareAskToEditSender,
  shareInviteSender,
  trashAccess,
  withTrashStop,
} from './routes/index.ts';
import { checkRouteTable, mountRoutes, type RouteSpec } from './routes/table.ts';
import { getRuntimeBundle, packageForSlug } from './runtime-bundle.ts';
import { currentSession } from './session-scope.ts';
import {
  apiKeyRequired,
  bootApiKey,
  credentialRouteRefusal,
  mintLaunchToken,
  personRequest,
  requestCredential,
} from './shell/api-key.ts';
import { setLocalCaptureResolver } from './shell/capture-url.ts';
import { writeLinkFile } from './shell/key-file.ts';
import { resolveProfile } from './shell/profile.ts';
import {
  asRepoText,
  cacheControlFor,
  documentCsp,
  ext,
  isRefusedDotPath,
  MIME,
  repoFileContentType,
  serveClientAsset,
  serveFile,
  serveIndexHtml,
} from './static-lane.ts';
import { studioPageHostRedirect } from './studio-page-host.ts';
import { sanitizeForLog } from './sync/cell-pairing.ts';
import { linkHub } from './sync/hub-link.ts';
import { accessFor, getHubRecord, linkRoleSource } from './sync/hubs-config.ts';
import { hubHealth } from './sync/journal-client.ts';
import { createKeepBothResolver } from './sync/keep-both.ts';
import { createLinkGate } from './sync/link-consent.ts';
import { createResyncTrace, type ResyncStatusSource } from './sync/resync-trace.ts';
import { isFirstAnchorMode, readSyncSettings, writeSyncSettings } from './sync/settings.ts';
import { listTrash, pruneTrash, restoreFromTrash } from './sync/trash.ts';
import { workspaceDisclosure } from './sync/workspace-signin.ts';
import { thumbNotFound, thumbResponse, wantResponse } from './thumbs/routes.ts';
import { BOOT_COVERS_DELAY_MS, createThumbService } from './thumbs/service.ts';
import { normalizeTreeState } from './tree-state.ts';
import {
  readUiPrefs,
  scopeRecentColoursRead,
  scopeRecentColoursWrite,
  validateUiPrefsPatch,
  writeUiPrefs,
} from './ui-prefs.ts';
import { persistCloudTranscript } from './video/provider-transcript.ts';
import { loadWhatsNew, resolveMaudeVersion } from './whats-new.ts';
import { isWorkspaceMode, resolveRenderLane } from './workspace-mode.ts';
import { isLoopbackHost } from './ws.ts';

export { cacheControlFor, MIME, serveIndexHtml } from './static-lane.ts';

// Real disk install root — never the virtual `/$bunfs/root` of compiled bins.
// See paths.ts for the resolution logic + Phase 19.1 / v0.18.1 rationale.
const HERE = DEV_SERVER_ROOT;

/**
 * T2 (9.1-A) — build the strict CSP for the canvas-content shell. Every inline
 * `<script>` (importmap, module bootstrap, inspector) is allowlisted by sha256
 * hash so we never resort to `'unsafe-inline'`. `connect-src 'self'` is locked
 * to the document's own origin so hub-pushed JSX can't beacon out / hit IMDS /
 * LAN — and `'self'` covers same-origin `ws:`/`wss:` (CSP3), so the HMR + collab
 * sockets (which connect to the canvas origin the iframe loads from) still work
 * while `ws://attacker` / `wss://attacker` exfil is refused. `style-src
 * 'unsafe-inline'` is intentional —
 * specimens use `style={{…}}` attributes + injected `<style>`; style injection
 * is not the F1 RCE vector (script + connect are). No `'unsafe-eval'` — the
 * POC verifies the runtime (motion/pixi/Bun.build output) doesn't need it.
 *
 * WebRTC (A6, DDR-060 F1 re-audit) — `connect-src` governs only
 * fetch/XHR/WebSocket/sendBeacon; WebRTC does NOT flow through Fetch, so an
 * `RTCPeerConnection` with an attacker STUN/TURN hostname smuggles bytes out via
 * ICE DNS/STUN even under `connect-src 'self'`. The CSP3 `webrtc 'block'`
 * directive was REMOVED (p8-sweep-leftovers): it is enforced nowhere we ship —
 * Chromium (capture/export workers) logs "Unrecognized … 'webrtc'" and ignores
 * it (#40188662), and WKWebView (the desktop app) parses it but still gathers
 * ICE candidates (measured, macOS 26.5). The enforceable controls are the
 * RTC-constructor lockout in `templates/_shell.html` and the capture browser's
 * `--force-webrtc-ip-handling-policy` (p8-secfix-m1). WebRTC + self-navigation exfil remain
 * DOCUMENTED residuals of opt-in linked mode (the reachable data is collab
 * metadata, not repo files — traversal is closed). Do NOT treat this as a closed
 * exfil lane. The canvas runtime itself uses zero WebRTC.
 *
 * `frame-ancestors` (A6) — restricts who may embed the canvas document. The
 * legit embedder is the main dev-server origin, so we allowlist exactly that
 * (`mainOrigin` — a space-separated source list; server.ts advertises both
 * loopback spellings, `localhost` + `127.0.0.1`) plus `'self'`; an arbitrary
 * external page can no longer reframe the canvas. When `mainOrigin` is unknown
 * (tests / pre-boot) the directive is OMITTED rather than set to `'self'` —
 * `'self'` alone would forbid the legit cross-origin embed and blank the canvas.
 *
 * `connect-src` narrow exception (fix-photo-editor-followup-debt, Task 7):
 * `@imgly/background-removal`'s model weights (~11-44 MB) fetch from IMG.LY's
 * own CDN, `https://staticimgly.com`, on first client-side use — there is no
 * self-hosting mechanism today (a separate, larger follow-up; see DDR-054's
 * dated addendum for this decision, and `.ai/state/STATE.md` for tracking).
 * The inference itself stays 100% client-side (pixels never leave the
 * browser) — only the weight DOWNLOAD needs this one extra origin. This is
 * the ONLY documented exception to the `connect-src 'self'` invariant above —
 * do not read it as precedent for adding further hosts without the same
 * scrutiny (exact hostname, no wildcard subdomain, a DDR record).
 */
/**
 * A stable, non-revealing name for the tree this process is serving.
 *
 * `realpath` first, so a bind-mount and a symlink to the same checkout are the
 * same identity rather than two — the supervisor computes it from its own
 * configured path and the two must agree. Falls back to the path as given when
 * it cannot be resolved: an unresolvable root is a difference worth reporting,
 * not one worth hiding behind a throw.
 */
export function rootIdentity(root: string): string {
  let resolved = root;
  try {
    resolved = realpathSync(root);
  } catch {
    /* not on disk (yet) — hash what we were told */
  }
  return createHash('sha256').update(resolved, 'utf8').digest('hex').slice(0, 12);
}

/**
 * DDR-247 — the studio page's CSP. Always `frame-ancestors`, and always `frame-src 'self' <canvas
 * origin>`: every iframe the studio creates is a canvas shell (the canvas, Compare, the design-system
 * grid, Present, Diff), so a hostile canvas must not be able to navigate its own frame to a foreign
 * origin — a look-alike sign-in page inside Maude or inside an embedding app, and the one way left to
 * carry out what its code could read (localhost cookies of other local servers, canvas text), since
 * the canvas CSP already closes every fetch/img/media sink. The sandbox has no allow-top-navigation
 * or allow-popups, so this closes the last navigation lane (decision v2-207-studio-frame-src-always;
 * it was embed-only before).
 */
export function studioPageCsp(
  mainOrigin: string | undefined,
  embedOrigins: readonly string[],
  { canvasOrigin, nonce }: { embed?: boolean; canvasOrigin?: string; nonce?: string } = {}
): string {
  const directives = [`frame-ancestors ${frameAncestors(mainOrigin, embedOrigins)}`];
  let canvas = '';
  try {
    canvas = canvasOrigin ? new URL(canvasOrigin).origin : '';
  } catch {
    /* unparseable — 'self' alone, the canvas then fails closed */
  }
  directives.push(`frame-src ${["'self'", canvas].filter(Boolean).join(' ')}`);
  // G-D2 C1 (2026-12-03) — the page runs only the script it names. A per-response nonce on the
  // bundle's `<script>`, passed on to what the bundle itself loads by 'strict-dynamic' (lazy
  // chunks, the background-removal runtime); no 'unsafe-inline', so an injected inline handler is
  // dead; no host source, because 'self' would admit any repo script. 'wasm-unsafe-eval' is
  // background removal's WebAssembly. G-D3 SF5 — `worker-src 'none'`: the shell starts no worker
  // (onnxruntime runs single-threaded without cross-origin isolation, and imgly does not proxy to
  // a worker by default), so none may start here, a service worker included. No `connect-src`
  // yet: the shell's peers (hub, cloud, desktop IPC) are not enumerated here.
  if (nonce) {
    directives.push(`script-src 'nonce-${nonce}' 'strict-dynamic' 'wasm-unsafe-eval'`);
    directives.push("worker-src 'none'");
    directives.push("object-src 'none'");
    directives.push("base-uri 'none'");
  }
  return directives.join('; ');
}

export function cspForCanvasShell(
  html: string,
  mainOrigin?: string,
  embedOrigins: readonly string[] = []
): string {
  const hashes: string[] = [];
  // Match inline <script> blocks only (no src=). `[^>]*` excludes any with src.
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: standard regex-exec loop.
  while ((m = re.exec(html)) !== null) {
    const body = m[1] ?? '';
    const digest = createHash('sha256').update(body, 'utf8').digest('base64');
    hashes.push(`'sha256-${digest}'`);
  }
  const scriptSrc = ["'self'", ...hashes].join(' ');
  const directives = [
    "default-src 'none'",
    `script-src ${scriptSrc}`,
    "connect-src 'self' https://staticimgly.com",
    "img-src 'self' data: blob:",
    // DDR-148 — a video-comp's <Video>/<Audio> loads media from the canvas
    // origin's own designRoot (assets/). Same inert-bytes trust as img-src
    // 'self'; without it default-src 'none' blocks all media (black video, no
    // sound). `blob:` covers Remotion's processed-media URLs; `data:` its silent
    // `data:audio/mp3` unlock clip (p8-sweep-leftovers — refused, it logged on every
    // video canvas). A media `data:` URL is decoded bytes: no script, no host.
    // `data:` is for media-src ONLY — script-src never takes it.
    "media-src 'self' blob: data:",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "frame-src 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "form-action 'none'",
  ];
  // DDR-247 — an embedder of the studio page is an ANCESTOR of this frame too,
  // and frame-ancestors checks every ancestor, so it is listed here as well.
  if (mainOrigin) directives.push(`frame-ancestors ${frameAncestors(mainOrigin, embedOrigins)}`);
  return directives.join('; ');
}

/**
 * CSP for a main-origin CAPTURE render (DDR-148 security, attacker F1).
 *
 * V2-2.8 S9: while the origin split is on, captures no longer render on the
 * main origin at all — the main origin 307s them to the read-only capture
 * origin, which serves the strict canvas CSP (`cspForCanvasShell`, DDR-232).
 * This policy now applies only where a capture still renders on the main
 * origin: with the split OFF (`MAUDE_CANVAS_ORIGIN_SPLIT=0`).
 *
 * Original rationale: the export rendered the (untrusted, DDR-054) canvas on
 * the MAIN origin — where the normal
 * shell CSP is env-gated off — and the capture shim ACTIVELY primes+seeks every
 * `<video>`, so a canvas with `<Video src="http://169.254.169.254/…">` or comp
 * JS doing `fetch(internal)` would turn ⌘E into read-SSRF + exfil-via-artifact.
 *
 * The comp is arbitrary JS by design and the in-page encoder is injected via
 * `addScriptTag`, so restricting SCRIPT execution is neither possible nor the
 * threat — the threat is NETWORK EGRESS. This CSP therefore locks every network
 * sink to `'self'` (media/img/connect/font, no frames/objects/form posts) while
 * leaving script permissive. Legit designRoot media is same-origin → still
 * loads; every off-origin fetch/media/beacon is refused.
 */
export function cspForCapture(): string {
  return [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "worker-src 'self' blob:",
    "child-src 'self' blob:",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}

/**
 * Issue #126 — the chunked-upload routes refuse a request the browser itself
 * marks as coming from another SITE. They are canvas-origin reachable by design
 * (like `/_api/asset`, so no `sameOriginWrite`), but a blind `text/plain` POST
 * from any page the user visits could otherwise open sessions it can never use
 * and pin the session cap. The canvas iframe and the shell are same-origin or
 * same-site (localhost ports, `canvas.<zone>`); a browser that sends no
 * Fetch Metadata, and non-browser clients, are let through — the session cap,
 * empty-session TTL and budget remain the backstop.
 */
export function isCrossSiteFetch(req: Request): boolean {
  return req.headers.get('sec-fetch-site') === 'cross-site';
}

const CROSS_SITE_CHUNK_REFUSAL = () =>
  Response.json(
    { ok: false, error: 'cross-site upload rejected' },
    { status: 403, headers: { 'Cache-Control': 'no-store' } }
  );

/**
 * CSRF guard for the main-origin source-write routes (edit-css / edit-text /
 * edit-attr / reorder). Those routes are reachable only from the shell, which is
 * same-origin — but `readJson` enforces no `Content-Type`, so a cross-site page
 * could otherwise forge a `text/plain` CORS *simple-request* POST to
 * `http://localhost:<port>/_api/edit-*` (no preflight) and drive a write into
 * the user's source `.tsx`. The browser stamps every cross-origin POST with an
 * unspoofable `Origin` header, so we reject any request whose Origin is PRESENT
 * and ≠ the server's own origin. A request with NO Origin (bun:test, curl,
 * non-browser programmatic clients — none of which are the CSRF threat, which
 * requires a browser executing attacker markup that always sends Origin on a
 * cross-origin POST) is allowed through. This is layered on top of the DDR-054
 * origin-split (which blocks the untrusted canvas *iframe*); it closes the
 * *other* untrusted origin — a malicious top-level page in another tab.
 * Deliberately NOT applied to `/_api/asset` (that route is canvas-origin
 * reachable by design — drag-drop/paste upload runs inside the iframe). See
 * DDR-105. Exported for unit testing (the decision is a pure function of `req`).
 */
export function sameOriginWrite(req: Request): boolean {
  const origin = req.headers.get('origin');
  if (!origin) return true; // non-browser / same-origin omitting Origin → allow
  try {
    // HOSTS, not full origins — the same reason isOwnShellOrigin (studio-proxy)
    // compares host-only for the collab WS upgrade. In a cell, TLS terminates at
    // the proxy, so the browser's `https://<host>` Origin reaches a studio that
    // serves plaintext and computes `req.url` as `http://<host>`; a full-origin
    // compare then rejects every legitimate shell write on the SCHEME alone
    // (403 "cross-origin write rejected" — the second half of the inspector-edits
    // RCA, found when the loopback fix uncovered it). Host+port still pins the
    // origin: the port rides in `host`, and scheme was never the CSRF
    // discriminator here — locally everything is http, and a real cross-site page
    // has a different host.
    return new URL(origin).host === new URL(req.url).host;
  } catch {
    return false;
  }
}

/**
 * The DNS-rebind guard, mode-aware — Cloud Phase 27, the inspector-edits RCA
 * (`issue-cloud-inspector-edits-refused-by-loopback-guard`).
 *
 * `isLoopbackHost(req.headers.get('host'))` is right on a laptop: a malicious
 * page that resolves `evil.com` → 127.0.0.1 makes the browser send a FOREIGN
 * Host to the locally-bound dev server, and the guard rejects it. In a CELL that
 * same check can NEVER pass — the hub's authenticating proxy rewrites Host to the
 * project's public name (D4, `upstreamHeaders`) on purpose — so every shell edit
 * (Inspector CSS, artboard ops, insert/delete/reorder, edit-attr/text) 403'd
 * with "local request required (DNS-rebinding guard)". Annotations and comments
 * were spared only because their handlers carry no such guard; that split of
 * which routes worked was exactly the fingerprint of this bug.
 *
 * The cell doesn't NEED the Host check: the proxy already terminated the session,
 * authorized it against the one role table (studio-manifest's `decide()`), and
 * injects `x-maude-role` after stripping every inbound `x-maude-*` — so the
 * header's PRESENCE is unforgeable proof the request came through the hub. Same
 * `WORKSPACE ? x-maude-role` vouch the collab-WS upgrade already trusts
 * (server.ts, RCA issue-cloud-live-collaboration-dead). Outside workspace mode
 * this is the loopback check, verbatim.
 *
 * Safe against secret leakage by construction: a cell PRUNES every secret-bearing
 * route family out of its table (`pruneForWorkspace` + the boot-assert), so the
 * vouched path can only ever reach the project-editing surfaces that survive.
 */
export function isTrustedRequestHost(req: Request): boolean {
  if (isLoopbackHost(req.headers.get('host'))) return true;
  return isWorkspaceMode() && !!req.headers.get('x-maude-role');
}

/**
 * CSRF guard for a key-bearing / side-effecting GET (Task 2.5 audio-search —
 * ethical-hacker F1). A cross-site page can issue a `no-cors` GET to
 * `127.0.0.1:<port>` that passes the `isLoopbackHost` DNS-rebind guard AND may
 * omit `Origin` (browsers don't reliably stamp Origin on a simple cross-origin
 * GET), so `sameOriginWrite` alone can't fend it off. Browsers DO always send
 * the Fetch-Metadata `Sec-Fetch-Site` header, and non-browser clients (the CLI,
 * curl, bun:test) never do — so reject any request whose `Sec-Fetch-Site` is
 * present and is not `same-origin`/`none`. A missing header (CLI) is allowed.
 * Prevents a cross-site page from driving the user's key-bearing provider
 * fan-out + disk scan as a confused deputy.
 */
export function sameOriginRead(req: Request): boolean {
  const site = req.headers.get('sec-fetch-site');
  if (!site) return true; // non-browser client (CLI / curl) → allow
  return site === 'same-origin' || site === 'none';
}

/**
 * Issue #204 — a browser's own top-level navigation (a link, a redirect, a meta refresh), never a
 * fetch, an image or a frame: Fetch Metadata says `navigate` + `document`. Only a table spec that
 * sets `crossSiteNavigation` accepts one from another site (the team-server sign-in return).
 */
export function isTopLevelNavigation(req: Request): boolean {
  return (
    req.method === 'GET' &&
    req.headers.get('sec-fetch-mode') === 'navigate' &&
    req.headers.get('sec-fetch-dest') === 'document'
  );
}

/**
 * Every table route is privileged (migrate rewrites the tree; the outbox lists queued intents):
 * the same double gate every main-origin route carries — Origin check (reads and writes) +
 * the DNS-rebinding guard — before the handler runs. V2-2.5: module-level (was `guardLane`
 * inside createHttp, verbatim) so test/csrf-write-guard.test.ts can hold every spec to it.
 */
export function guardTableRoute(spec: RouteSpec): RouteSpec {
  return {
    ...spec,
    handle: (req, params) => {
      const sameOrigin =
        spec.method === 'GET'
          ? sameOriginRead(req) || (spec.crossSiteNavigation === true && isTopLevelNavigation(req))
          : sameOriginWrite(req);
      if (!sameOrigin)
        return (
          spec.refuse?.('cross-origin') ?? new Response('cross-origin rejected', { status: 403 })
        );
      if (!isTrustedRequestHost(req))
        return (
          spec.refuse?.('untrusted-host') ??
          new Response('local request required (DNS-rebinding guard)', { status: 403 })
        );
      return spec.handle(req, params);
    },
  };
}

/**
 * p8-a1-claims — a main-only table route that writes answers inside its run's write claim when the
 * request names an AI chat (`X-Maude-Chat`, `_studio-verb.mjs` / `curl-local`): what it writes then
 * joins that chat's LIVE run by its bytes (ai/write-claim.ts), with no time window. A canvas-origin
 * spec is never wrapped (the untrusted canvas frame can set any header on its own origin), nor a read;
 * the claim needs the same two gates `guardTableRoute` applies, checked again here.
 */
export function claimingTableRoute(
  spec: RouteSpec,
  runs: Parameters<typeof routeWriteClaim>[1]
): RouteSpec {
  if (spec.origin === 'canvas' || spec.method === 'GET') return spec;
  // p8-sec2-attrib A2 — the run's own bookkeeping (the hook routes) and the closing page's flush of a
  // person's held saves are never a run's writes: answering them inside its claim made the landing the AI's
  if (spec.path.startsWith('/_api/agent/') || spec.path === '/_api/diagnostics/save-hold-flush')
    return spec;
  return {
    ...spec,
    handle: (req, params) =>
      withWriteClaim(
        sameOriginWrite(req) && isTrustedRequestHost(req) ? routeWriteClaim(req, runs) : null,
        () => spec.handle(req, params)
      ),
  };
}

/**
 * D5 — legacy routes that START long-lived work (an ACP chat, export / generate jobs, sync and its
 * settings, a hub or cloud link, git, an install): nothing they write — now or from what they schedule —
 * is a run's. AsyncLocalStorage carries a claim into every continuation, so they answer under
 * `noWriteClaim` instead of the request's claim.
 */
const NO_CLAIM_LEGACY =
  /^\/(?:_sync-status$|_api\/(?:acp|sync|hub|cloud|git|github|claude|figma|generate|export)(?:[/-]|$))/;

/**
 * #164 B4 — the legacy `routes` literal's writes answer inside the run's claim the same way
 * (`claimingTableRoute`): an AI `curl-local` POST naming its chat to `/_api/insert-artboard`,
 * `/_api/set-artboard-label`, `/_api/edit-array-src`, `/_api/canvas-meta`, `/_api/annotations`, … then
 * claims its bytes into the run instead of landing as the person's edit. F2 — this is the MAIN origin's
 * map: a canvas-safe path is wrapped here too, and the canvas listeners mount the unwrapped handler
 * (`Http.unclaimed`, routes/canvas-origin.ts) — the gate is the listener, never the path, because the
 * untrusted frame can set any header on its own origin. Never wrapped: `/_api/canvas` (create and
 * delete claim inside their own handler), and the hook / flush paths `claimingTableRoute` leaves alone.
 * A read is passed straight through.
 */
export function claimingLegacyRoutes<
  T extends Record<string, (req: Request) => Response | Promise<Response>>,
>(routes: T, runs: Parameters<typeof routeWriteClaim>[1]): T {
  const exempt = (p: string) =>
    p === '/_api/canvas' ||
    p.startsWith('/_api/agent/') ||
    p === '/_api/diagnostics/save-hold-flush';
  const out: Record<string, (req: Request) => Response | Promise<Response>> = {};
  for (const [p, handler] of Object.entries(routes)) {
    out[p] =
      exempt(p) || typeof handler !== 'function'
        ? handler
        : NO_CLAIM_LEGACY.test(p)
          ? (req: Request) => noWriteClaim(() => handler(req))
          : (req: Request) =>
              req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS'
                ? handler(req)
                : withWriteClaim(
                    sameOriginWrite(req) && isTrustedRequestHost(req)
                      ? routeWriteClaim(req, runs)
                      : null,
                    () => handler(req)
                  );
  }
  return out as T;
}

// ─────────────────────────────────────────────────────────────────────────────
// Cloud Phase 25 C2 — the local half of the read-only gate.
//
// When the project is linked to a hub that vouched a `viewer` role at sign-in
// (isHubReadOnly), the LOCAL dev-server refuses project-mutating writes too.
// The cell is the authority (Phase 25 C1 — it refuses whatever a patched
// client sends); this gate exists so a viewer's local clone never DIVERGES
// from the hub: a local write the cell would refuse to sync is a silent fork,
// which is worse than a refusal. Mirrors C1's posture — writes are
// default-denied with a short, explicit allowlist.
//
// What a read-only session may still write (per-user runtime state per
// DDR-115, plus the two role-granted verbs the cell itself allows —
// export ≈ `/api/export`, session management ≈ `/auth/logout`):
const READ_ONLY_SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
// S9.9 (V2-1.7 §5.7) — split by capability in access/request.ts: SESSION_WRITES
// (`session`), COMMENT_WRITES (`comment`), EXPORT_WRITES (`export`). This is their
// union — what a session WITHOUT `edit` may still write at all; which of them a given
// role may write is `localGate`'s answer (an observer holds session, not comment or
// export). `pull` / `checkout` stay off it (Cloud Phase 27 D2: they rewrite the shared
// working tree).
export const READ_ONLY_ALLOWED_WRITES = new Set<string>([
  ...SESSION_WRITES,
  ...COMMENT_WRITES,
  ...EXPORT_WRITES,
]);

/**
 * Write paths a read-only session may use whose members are GENERATED rather
 * than declared, so an exact-match set cannot name them.
 *
 * Deliberately one entry. Every regex here is a hole nobody can see by reading
 * the list above, so the bar for adding one is that an exact path genuinely
 * cannot express it.
 */
export const READ_ONLY_ALLOWED_WRITE_PATTERNS: RegExp[] = [...COMMENT_WRITE_PATTERNS];

/** The `/_api/canvas-meta` PATCH lanes that are per-user state (`_canvas-state/`, DDR-115). */
export const CANVAS_META_SESSION_LANES: ReadonlySet<string> = new Set([
  'viewport',
  'overlays',
  'locked',
]);

/** The refusal a read-only session gets for a project-mutating write. */
export function readOnlyRefusalResponse(): Response {
  return Response.json(
    {
      error: 'read-only',
      reason: 'read-only',
      message: 'Your role in this project is viewer — editing is disabled.',
    },
    { status: 403, headers: { 'Cache-Control': 'no-store' } }
  );
}

/**
 * The URL the design root is served under by the static fall-through below —
 * `/<designRoot relative to repoRoot>` (`/.design` by default). Canvas builds
 * rewrite CSS `url()` onto it (canvas-build.ts `assetUrlBase`).
 */
function designRootUrlBase(paths: { repoRoot: string; designRoot: string }): string {
  const rel = relative(paths.repoRoot, paths.designRoot).split(sep).join('/');
  return rel ? `/${rel.split('/').map(encodeURIComponent).join('/')}` : '';
}

// Native separators throughout (#145): a `posix.join` here produced
// `C:\proj/.design/a.tsx` on Windows, which no later containment check matched.
function safePathUnderRoot(reqUrl: string, repoRoot: string): string | null {
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(reqUrl, 'http://x').pathname);
  } catch {
    return null;
  }
  return resolveUrlPathUnder(pathname, repoRoot);
}

// `dist/` lives next to server.ts when running source-mode (bun run server.ts)
// and inside the standalone binary's embedded FS in --compile mode.
/**
 * `/_config.saveMode` (p8-update-to-accepted): the live sync's DDR-241 mode, null in solo.
 * p8-fix-a F19 — `'pending'` until the hub has answered once (a project that has never heard from it, and
 * has no remembered answer, is NOT `legacy`): the shell shows "saves the old way" only for a real `legacy`.
 */
export function saveModeOf(
  runtime: { acceptedMode?(): boolean; acceptedModeKnown?(): boolean } | null | undefined
): 'accepted' | 'legacy' | 'pending' | null {
  if (!runtime?.acceptedMode) return null;
  if (runtime.acceptedModeKnown && !runtime.acceptedModeKnown()) return 'pending';
  return runtime.acceptedMode() ? 'accepted' : 'legacy';
}

/**
 * p8-fix-a F19 — this project's own page on the cloud dashboard (`<dashboard>/projects/<id>`), for the
 * links that name a setting on it (Saving). Needs BOTH the configured dashboard and the cell's tenant id
 * (the dashboard's project id: the studio door builds its sign-in URL from the same pair); absent when
 * either is missing, and the client falls back to the dashboard root.
 */
export function projectDashboardUrl(
  env: Record<string, string | undefined> = process.env
): string | null {
  const dashboard = (env.HUB_DASHBOARD_URL ?? '').replace(/\/+$/, '');
  const tenant = env.MAUDE_TENANT_ID ?? '';
  return dashboard && tenant ? `${dashboard}/projects/${encodeURIComponent(tenant)}` : null;
}

const DIST_DIR = join(HERE, 'dist');
// Templates stayed under the design *plugin* (plugins/design/templates) when the
// dev-server moved to apps/studio (DDR-095) — both ship in the npm tarball, so
// from DEV_SERVER_ROOT (apps/studio) reach across with ../../plugins/design.
const TEMPLATES_DIR = join(HERE, '..', '..', 'plugins', 'design', 'templates');

// In-memory transpile cache. Key = absolute canvas path. Repeat GETs against an
// unchanged source skip the parse + ID-injection + Bun.Transpiler + Bun.build
// entirely.
interface CanvasCacheEntry {
  /** Freshness signature over the .tsx AND every directly-imported sibling/
   *  relative `.css` it inlines (Bun.build extracts `import "./x.css"` into a
   *  `<style>` tag — there is no `<link>`). Rebuild when ANY of them changes.
   *  A prior version keyed only on the .tsx mtime, so editing a sibling
   *  `<canvas>.css` was a cache HIT: the HMR reload (mode:'module') re-served the
   *  stale inlined CSS and the edit only showed once the .tsx itself changed.
   *  (DDR-064 collab dogfooding finding, 2026-05-29.) */
  sig: string;
  etag: string;
  /** The built module as UTF-8 bytes (issue #204 — half a JS string's size, off the heap). */
  body: Uint8Array<ArrayBuffer>;
  /** What the byte budget counts. */
  bytes: number;
  /** Absolute paths of the relative imports inlined into this build (`.css` +
   *  local `.tsx/.ts` modules, incl. unresolved extensionless candidates) —
   *  re-statted each request to recompute `sig` without re-reading the source. */
  deps: string[];
  /** gate-b-c4e — every file the build inlined (absolute), held to the frame's closure on serve. */
  inputs: readonly string[];
}
// Issue #204 — byte-bounded: every module bundles the shared chrome (~2 MB), and covers alone build
// every canvas of a project once, so a per-path Map with no bound held them all for good.
let canvasCache = createModuleCache<CanvasCacheEntry>({
  maxBytes: budgetFromEnv('MAUDE_CANVAS_MODULE_CACHE_MB', 64),
});

/** Test seam (issue #204): what the live module cache holds, and a budget to hold it to. */
export function _canvasModuleCache(budgetBytes?: number): { size: number; bytes: number } {
  if (budgetBytes !== undefined) {
    canvasCache = createModuleCache<CanvasCacheEntry>({ maxBytes: budgetBytes });
  }
  return { size: canvasCache.size, bytes: canvasCache.bytes };
}

/**
 * gate-b-c4e — may THIS request receive a module built from `inputs` (absolute paths)? null = yes.
 * The build is shared by every requester (cached per path), so the check runs on every serve.
 * gate-b-c4g — `entry`: the canvas the module was built from; a list that does not name it is
 * refused (an empty metafile is no evidence the module inlined nothing).
 */
export type CanvasInputsGate = ((inputs: readonly string[], entry: string) => Response | null) & {
  /**
   * gate-b-c4l (defender L-b) — judged BEFORE any build: a frame on a canvas whose import walk the
   * closure blocked (another canvas, a file that is never a module, an import that resolves to
   * nothing) is refused with the one not-in-scope answer. Without it a planted import of a MISSING
   * file failed the build (500, "Could not resolve") while an existing canvas built and was refused
   * (403): an existence probe. The build's own errors also quote the files they read.
   */
  before?: (entry: string) => Response | null;
};

// Per-process boot id, folded into every canvas ETag. The canvas transpile
// BUNDLES the shared chrome (canvas-lib → tool-palette / annotations-layer /
// use-tool-mode / canvas-cursors / …), but the freshness sig + base etag only
// track the canvas file + its inlined CSS — NOT those chrome sources. So a
// chrome edit left the etag unchanged → the browser's `If-None-Match` matched →
// 304 → the user kept getting the STALE transpile even after a server restart
// (the recurring "my cursor / chrome change didn't show up" bug). Folding the
// boot id in means a restart — the expected workflow after a dev-server source
// edit (see CLAUDE.md) — changes every canvas etag, so a normal reload re-fetches
// fresh chrome. (DDR-067.)
/**
 * #169 T8.1c — the shared `@maude/canvas-lib` module (canvas-lib-module.ts) for a canvas build served
 * on this server, or null to inline canvas-lib as before: in a cell (the sandboxed build keeps
 * inlining), with `MAUDE_SHARED_CANVAS_LIB=0`, or when the shared build failed. The shell maps the
 * specifier under exactly the same answer (`serveCanvasShell`), which is sticky per chrome version,
 * so a module that imports it is only ever served beside a shell that maps it.
 */
async function sharedLibForCanvas(): Promise<SharedCanvasLib | null> {
  if (isWorkspaceMode() || process.env.MAUDE_SHARED_CANVAS_LIB === '0') return null;
  return sharedCanvasLib().catch((err) => {
    console.warn(
      '[canvas-lib] shared module unavailable, inlining:',
      err instanceof Error ? err.message : err
    );
    return null;
  });
}

/** When this server process started — anything it wrote is stamped after it. */
const PROCESS_STARTED_AT = Date.now();
const RUNTIME_BOOT_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

// Bumped by the chrome source watchers (below) on every canvas-lib / dev-server
// `.tsx`/`.ts` edit. Folded into the canvas ETag so a LIVE chrome edit (no
// restart) also changes the etag — otherwise clearing `canvasCache` re-transpiles
// fresh on the server, but the unchanged canvas SOURCE yields the same
// `result.etag`, the browser's `If-None-Match` matches → 304 → the user still
// gets the stale bundle even after the HMR hard-reload. (DDR-067.)
let CHROME_EPOCH = 0;

// `localDepsFromSource` (the canvas build's freshness deps) lives in `access/closure.ts` since S9.1:
// the ACL closure scanner walks the same import graph (V2-1.7 G3), so there is one home for it.

/** mtime signature over the .tsx + every inlined relative dep (`.css` + local
 *  modules). A missing/unreadable file contributes 0 — a delete is itself a
 *  change (and a later create too), so the signature differs. */
function canvasFreshnessSig(tsxAbsPath: string, deps: string[], tsxMtime?: number): string {
  const parts: string[] = [];
  for (const p of [tsxAbsPath, ...deps]) {
    const mt = p === tsxAbsPath && tsxMtime !== undefined ? tsxMtime : Bun.file(p).lastModified;
    parts.push(`${p}@${Number.isFinite(mt) ? mt : 0}`);
  }
  return parts.join('|');
}

/** @internal Test seam — runs between reading the source and storing the build. */
export interface ServeCanvasTestHooks {
  afterRead?: () => void | Promise<void>;
}

/**
 * A canvas that failed to build. V2-1.12 §5.8: in a project newer than this
 * build, a canvas importing a `@maude/canvas-lib` export this build lacks says
 * so first ("This canvas uses Maude 2. Update Maude to see it.").
 */
function canvasBuildErrorResponse(err: unknown, ctx: Context): Response {
  const msg = err instanceof Error ? err.message : String(err);
  const line = canvasFormatLine(msg, formatGate(ctx, FORMAT_GATE_OPTS));
  return new Response(`Canvas build error: ${line ? `${line}\n\n` : ''}${msg}`, {
    status: 500,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

export async function serveCanvasTsx(
  absPath: string,
  req: Request,
  ctx: Context,
  locatorAbsPath: string,
  testHooks?: ServeCanvasTestHooks,
  inputsGate?: CanvasInputsGate
): Promise<Response> {
  // Phase 27 (E2) — DiffView "before" pane. `?sha=<ref>` builds the canvas from
  // its source AT a past version (git show) instead of the working-tree file, so
  // the rendered before/after is real. Isolated additive branch — the normal
  // (no-sha) serve below is byte-identical to before. The historical build still
  // resolves sibling imports against the CURRENT on-disk files (an accepted
  // approximation: the canvas code at the sha, with today's DS/lib).
  const shaParam = new URL(req.url).searchParams.get('sha');
  if (shaParam) return serveHistoricalCanvas(absPath, shaParam, req, ctx, inputsGate);

  const file = Bun.file(absPath);
  if (!(await file.exists())) return new Response('Not found', { status: 404 });
  const refusedBefore = inputsGate?.before?.(absPath);
  if (refusedBefore) return refusedBefore;

  // Freshness = the .tsx mtime AND every inlined sibling `.css` mtime. Keying on
  // the .tsx alone meant a direct edit to `<canvas>.css` was a cache HIT, so the
  // HMR reload (mode:'module') re-served the stale inlined CSS — the edit only
  // surfaced once the .tsx itself changed (DDR-064 dogfooding finding).
  let cached = canvasCache.get(absPath);
  const sig = canvasFreshnessSig(absPath, cached?.deps ?? []);

  if (!cached || cached.sig !== sig) {
    // THE SIGNATURE OF WHAT WAS READ, taken before the read.
    //
    // It used to be recomputed after the build. A build is slow — out of
    // process on a cell — and a canvas that changed again meanwhile stored the
    // OLD module under the NEW file's signature, so the next request (the HMR
    // for that very change) was a cache hit and served the previous body: a
    // view stuck one edit behind while the file was right (surface row L23 on
    // the hub, 2026-09-16). Stamped before reading, a change during the build
    // leaves the stored signature older than the file, and the next request
    // rebuilds. A dep is stamped before the build reads it, for the same reason.
    const tsxMtime = file.lastModified;
    const source = await file.text();
    const deps = localDepsFromSource(source, absPath, ctx.paths.designRoot);
    const builtSig = canvasFreshnessSig(absPath, deps, tsxMtime);
    await testHooks?.afterRead?.();
    let result: Awaited<ReturnType<typeof buildCanvasModule>>;
    // DDR-209 A′2 — SAME ENGINE, DIFFERENT HOST. On a desktop the process that
    // parses your canvas is the process you own, so an in-process build costs
    // nothing. In a cell it holds HUB_SECRET and the tenant's storage
    // credentials, and the source is written by somebody who is not us — so the
    // build goes out of process, with an empty environment, an import allowlist
    // and wall-clock + RSS ceilings (Cloud Phase 25 A1's contract, unchanged).
    // This branch is also what `sandboxArmed` in the containment boot-assert
    // attests: the cell may serve the canvas surfaces BECAUSE this exists.
    if (isWorkspaceMode()) {
      const built = await buildCanvasSandboxed({
        designRoot: ctx.paths.designRoot,
        canvasAbs: absPath,
        assetUrlBase: designRootUrlBase(ctx.paths),
      });
      if (!built.ok && built.kind === 'building') {
        // 2.0.4 task P — the wait ran out and the build goes on (to the sandbox's hard ceiling). Its
        // outcome is recorded when it settles, for `/_api/canvas-errors`; a success is in the
        // sandbox's cache, so the client's next open is a hit. While it runs, canvas-errors answers
        // `building` (`sandboxBuildRunning`) and the card says so instead of "can't be drawn".
        const sig = canvasSourceSig(source);
        void built.settled?.then((r) => {
          if (r.ok) recordCanvasBuild(absPath, sig, null);
          else if (r.kind !== 'building') {
            const failure = sandboxFailureClass(r);
            if (failure) recordBuildFailure(absPath, sig, failure);
            else recordCanvasBuild(absPath, sig, null);
          }
        });
        // The frame's own canvas (the path gate and the closure's `before` ran already), so saying
        // "not yet" tells it nothing a refusal would hide (gate-b-c4m).
        return new Response('This canvas is still being built.', {
          status: 503,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
            'Retry-After': '5',
          },
        });
      }
      if (!built.ok) {
        // #189 — why it stopped, as OUR class (never the build's text) for /_api/canvas-errors
        const failure = sandboxFailureClass(built);
        if (failure) recordBuildFailure(absPath, canvasSourceSig(source), failure);
        else recordCanvasBuild(absPath, canvasSourceSig(source), null);
        // gate-b-c4m (defender L-B) — a frame's failed build answers like a refused one: Bun
        // resolves imports the closure walk does not follow (a CSS `url()`), and "Could not resolve"
        // beside the refusal's 403 was an existence oracle. A syntax error in the canvas's own source
        // stays legible — the session can already read that file.
        if (inputsGate && !built.transpile) return notInScopeResponse();
        return new Response(`Canvas build error: ${built.error}`, {
          status: built.kind === 'build' ? 422 : 500,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }
      result = {
        js: built.js,
        locator: built.locator,
        etag: built.etag,
        inputs: built.inputs,
      } as Awaited<ReturnType<typeof buildCanvasModule>>;
      // gate-b-c4g — judged BEFORE anything is kept or written: a refused request leaves no
      // cache entry, no remembered source and no locator file (the sandbox caches the build).
      const refusedHere = inputsGate?.(result.inputs, absPath);
      if (refusedHere) return refusedHere;
      const body = moduleBytes(result.js);
      cached = {
        sig: builtSig,
        etag: `${result.etag}-${RUNTIME_BOOT_ID}-${CHROME_EPOCH}`,
        body,
        bytes: body.byteLength,
        deps,
        inputs: result.inputs,
      };
      canvasCache.set(absPath, cached);
      rememberCanvasBuild(absPath, { source, locator: result.locator });
      await writeLocator(locatorAbsPath, canvasSlug(absPath, ctx.paths.designRoot), result.locator);
      return respondWithCanvasModule(req, cached);
    }
    try {
      // 2.0.7 (#3) — in one of the server's build slots, like the sandbox's workers: a design system
      // opening asks for many builds at once, and each in-process Bun.build holds its own module graph.
      const sharedLib = await sharedLibForCanvas();
      result = await withBuildSlot(() =>
        buildCanvasModule(absPath, source, {
          ...(sharedLib ? { sharedCanvasLib: sharedLib } : {}),
          designRoot: ctx.paths.designRoot,
          // UNCONDITIONAL, desktop included (feature-sync-file-plane, Task 9 —
          // the binding debate's CONDITION on the `code-module` class): a
          // canvas import resolves inside the design root on EVERY runtime, so
          // a synced module cannot make the build read the wider filesystem.
          // The cell worker has always armed this (canvas-build-worker.ts).
          restrictImportsTo: ctx.paths.designRoot,
          assetUrlBase: designRootUrlBase(ctx.paths),
        })
      );
    } catch (err) {
      // S11.6 — the build's own error (an import, the allowlist) for `/_api/canvas-errors`;
      // a syntax error is re-read from the file there, so only these need remembering.
      recordCanvasBuild(
        absPath,
        canvasSourceSig(source),
        err instanceof CanvasBuildError ? (err.errors[0] ?? null) : null
      );
      // #189 — neither the canvas's syntax nor its build log: the engine itself failed
      if (!(err instanceof CanvasBuildError) && !(err instanceof TranspileError))
        recordBuildFailure(absPath, canvasSourceSig(source), { class: 'engine' });
      if (err instanceof TranspileError) {
        return new Response(`Transpile error: ${err.message}`, {
          status: 500,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }
      // gate-b-c4m (defender L-B) — to a frame, any other build failure answers like a refusal (the
      // sandboxed branch above says why); the error itself reaches the shell via /_api/canvas-errors.
      if (inputsGate) return notInScopeResponse();
      return canvasBuildErrorResponse(err, ctx);
    }
    // gate-b-c4g — judged BEFORE anything is kept or written: a refused request leaves no cache
    // entry, no remembered source and no locator file; the next permitted request builds afresh.
    const refusedHere = inputsGate?.(result.inputs, absPath);
    if (refusedHere) return refusedHere;
    // The signature against the freshly-parsed deps — this very edit may have
    // added or removed a `.css` import — stamped before the build (above).
    const body = moduleBytes(result.js);
    cached = {
      sig: builtSig,
      // Fold in the boot id (restart) + chrome epoch (live edit) so a chrome
      // change busts the browser's cached transpile even when the canvas source
      // (hence result.etag) is unchanged. See RUNTIME_BOOT_ID / CHROME_EPOCH.
      etag: `${result.etag}-${RUNTIME_BOOT_ID}-${CHROME_EPOCH}`,
      body,
      bytes: body.byteLength,
      deps,
      inputs: result.inputs,
    };
    canvasCache.set(absPath, cached);
    rememberCanvasBuild(absPath, { source, locator: result.locator });
    recordCanvasBuild(absPath, canvasSourceSig(source), null);
    // Persist the locator map. Awaited so the inspector / Phase-12 layers
    // panel sees a consistent (cdId -> source) view by the time the canvas
    // mounts. Per-path mutex inside writeLocator() makes concurrent transpiles
    // safe.
    await writeLocator(locatorAbsPath, canvasSlug(absPath, ctx.paths.designRoot), result.locator);
    return respondWithCanvasModule(req, cached);
  }

  return inputsGate?.(cached.inputs, absPath) ?? respondWithCanvasModule(req, cached);
}

/** The conditional-GET half of serving a built canvas module. Shared by the
 *  in-process (desktop) and sandboxed (cell) build paths so the two cannot
 *  disagree about caching semantics. */
function respondWithCanvasModule(
  req: Request,
  cached: { body: Uint8Array<ArrayBuffer>; etag: string }
): Response {
  const ifNoneMatch = req.headers.get('if-none-match');
  if (ifNoneMatch === cached.etag) {
    return new Response(null, {
      status: 304,
      headers: { ETag: cached.etag, 'Cache-Control': 'no-cache' },
    });
  }
  return new Response(cached.body, {
    status: 200,
    headers: {
      'Content-Type': 'application/javascript; charset=utf-8',
      ETag: cached.etag,
      'Cache-Control': 'no-cache',
    },
  });
}

// Phase 27 (E2) — build + serve a canvas at a past git ref. Immutable per
// (path, sha) — historical content never changes, so the cache lives for the
// process (folding the boot id + chrome epoch into the etag so a chrome change
// still busts the browser copy, since the build inlines today's chrome).
// LRU-capped so a flood of distinct ?sha values (each minting a permanent entry)
// can't grow the heap unbounded — the route is reachable from the UNTRUSTED
// canvas origin (it's on the canvas-serve path), so a hub-pushed canvas could
// otherwise OOM the sidecar (security review — ethical-hacker, Finding 1).
// `cssSig`: today's same-name CSS file as the build saw it — set only when the version had no CSS
// lane of its own (the build then used today's file), so such an entry goes stale with that file.
// Issue #204 — and byte-bounded like the live cache: 96 two-megabyte modules is ~200 MB.
const historicalCanvasCache = createModuleCache<{
  body: Uint8Array<ArrayBuffer>;
  bytes: number;
  etag: string;
  cssSig: string | null;
  inputs: readonly string[];
}>({ maxBytes: budgetFromEnv('MAUDE_CANVAS_VERSION_CACHE_MB', 32), maxEntries: 96 });
// Rate-limit the EXPENSIVE miss path (git show + Bun.build, or a non-resolving
// git lookup) so a distinct-sha spray from the canvas origin can't starve the
// event loop. Cache HITS are free; only a NEW (path,sha) build consumes budget.
// Legit use (DiffView opens ~1–2 historical iframes per compare) is far under.
//
// TWO LOAD-BEARING INVARIANTS (security re-review — do not "optimize" away):
//   1. The limiter is DELIBERATELY GLOBAL, not per-origin/per-key — the attacker
//      controls the canvas (hence any origin/key), so a keyed limiter is
//      trivially defeated. The cost (a legit user 429s during an active flood) is
//      accepted; it only bites under attack.
//   2. `historicalBuildAllowed()` MUST stay ABOVE `gitShowFile` so the
//      non-resolving-sha spray (cheap git lookup, no build) is capped too —
//      moving it below would re-open the CPU vector. Guarded by the
//      "rate-limited — DoS guard" test in test/git-api.test.ts.
const HIST_WINDOW_MS = 10_000;
const HIST_MAX_BUILDS = 24;
let histWindowStart = Date.now();
let histBuilds = 0;

// Shas neither git NOR the linked cell could resolve (feature-cloud-managed-git-
// posture). Without it, every re-request of a bad sha costs a git lookup AND a
// network round trip to the hub — and the sha is attacker-influenceable from the
// untrusted canvas origin (DDR-054), so "it will fail again" must be cheap to
// say. Bounded like the positive cache; a miss is only ever a wasted retry.
const historicalMissCache = new Set<string>();
const HIST_MISS_MAX = 256;

/**
 * The linked cell's blob reader, or null when this project is not
 * cloud-managed.
 *
 * `createCloudEndpoints` is a pure closure factory (it touches disk only when a
 * method is CALLED), and `historyFile` already answers null unless the folder
 * is linked AND credentialed — which is exactly the cloud-managed condition.
 * So the posture is not re-derived here; it is asked of the module that owns
 * it. Memoized per repo root because a process serves one.
 */
let cloudHistoryFor: { root: string; api: ReturnType<typeof createCloudEndpoints> } | null = null;

/**
 * Forget every historical build and every remembered absence.
 *
 * Called when the project's LINK changes (Connect / Disconnect). Both caches
 * are keyed by `(path, sha)` and neither mentions which repo answered, so a
 * cloud-sourced entry — and, more importantly, an absence the CELL was
 * authoritative about — would otherwise outlive the link and be served to a
 * now-local project that may well have the object. (Security re-review of
 * 8134ca8f, finding F5.)
 */
export function clearHistoricalCaches(): void {
  historicalCanvasCache.clear();
  historicalMissCache.clear();
  cloudHistoryFor = null;
}
function cloudHistoryApi(ctx: Context): ReturnType<typeof createCloudEndpoints> {
  if (cloudHistoryFor?.root !== ctx.paths.repoRoot) {
    cloudHistoryFor = { root: ctx.paths.repoRoot, api: createCloudEndpoints(ctx) };
  }
  return cloudHistoryFor.api;
}

/**
 * S1.11 / S1.12 — every reader a version's lanes come from (V2-1.9 §5.6): the project's store for
 * `r<rev>`, git then the linked cell for a sha. One object so the build, the shell's meta and the
 * row pictures (thumbs) all read a version the same way.
 */
function versionReaders(ctx: Context): LaneReaders {
  return {
    accepted: async (repoRel, revision, lane) =>
      (await ctx.syncControl?.current?.()?.acceptedVersion?.(repoRel, revision, lane)) ?? null,
    git: (sha, repoRel) => gitShowFile(ctx.paths.repoRoot, sha, repoRel),
    cloud: async (sha, repoRel) => {
      const r = await cloudHistoryApi(ctx).historyFile(sha, repoRel);
      return r.ok ? r.source : null;
    },
  };
}

/** Today's same-name CSS as a build would read it (mtime + size; a missing file is its own value). */
function todayCssSig(absTsx: string): string {
  const f = Bun.file(absTsx.replace(/\.tsx$/i, '.css'));
  const mt = f.lastModified;
  return Number.isFinite(mt) && mt > 0 ? `${mt}:${f.size}` : 'none';
}

function historicalBuildAllowed(): boolean {
  const now = Date.now();
  if (now - histWindowStart >= HIST_WINDOW_MS) {
    histWindowStart = now;
    histBuilds = 0;
  }
  if (histBuilds >= HIST_MAX_BUILDS) return false;
  histBuilds++;
  return true;
}

/**
 * S11.6 — a past version's SOURCE for `GET /_api/canvas-source?sha=` (routes/canvas-source.ts):
 * the same three readers as the `?sha=` build below (an accepted revision `r<n>`, local git, the
 * linked cell), under the same global budget. `'busy'` = over budget (the route answers 429).
 */
async function historicalCanvasSource(
  ctx: Context,
  repoRel: string,
  sha: string
): Promise<string | null | 'busy'> {
  if (!historicalBuildAllowed()) return 'busy';
  const acceptedRev = /^r(\d{1,12})$/.exec(sha);
  if (acceptedRev)
    return (
      (await ctx.syncControl
        ?.current?.()
        ?.acceptedVersion?.(repoRel, Number(acceptedRev[1]))
        .catch(() => null)) ?? null
    );
  const local = await gitShowFile(ctx.paths.repoRoot, sha, repoRel);
  if (local != null) return local;
  const fromCloud = await cloudHistoryApi(ctx).historyFile(sha, repoRel);
  return fromCloud.ok ? fromCloud.source : null;
}
async function serveHistoricalCanvas(
  absPath: string,
  sha: string,
  req: Request,
  ctx: Context,
  inputsGate?: CanvasInputsGate
): Promise<Response> {
  const refusedBefore = inputsGate?.before?.(absPath);
  if (refusedBefore) return refusedBefore;
  const repoRel = relative(ctx.paths.repoRoot, absPath).replace(/\\/g, '/');
  const key = `${absPath}\0${sha}\0${RUNTIME_BOOT_ID}\0${CHROME_EPOCH}`;
  let cached = historicalCanvasCache.get(key);
  // A version without its own CSS lane was built over TODAY's file: that file changed → rebuild.
  if (cached && cached.cssSig !== null && cached.cssSig !== todayCssSig(absPath)) {
    historicalCanvasCache.delete(key);
    cached = undefined;
  }
  if (!cached) {
    if (!historicalBuildAllowed()) {
      return new Response('Too many version previews — try again in a moment.', {
        status: 429,
        headers: { 'Retry-After': '10', 'Cache-Control': 'no-store' },
      });
    }
    // LOCAL FIRST, THEN THE CLOUD. In cloud-managed posture the History rows
    // come from the cell, so the sha the user clicked may exist ONLY there —
    // the local repo has no commits at all. Local still goes first: it is a
    // disk read against a repo that may well have the object (a folder that was
    // committed to before it was linked), and it costs nothing to try.
    //
    // Everything downstream is unchanged — same build, same CSP, same LRU, same
    // DiffView. Historical content is immutable, so a cloud-sourced build
    // caches under the identical `(path, sha)` key.
    //
    // The sha is validated on BOTH sides: `/^[0-9a-f]{7,40}$/` here (via
    // `historyFile`) and again on the hub. It arrives from the untrusted canvas
    // origin, and "the other end checks it" is how a guard ends up on neither.
    // A sha that already failed AUTHORITATIVELY fails again — say so without
    // spending the git process or the round trip.
    if (historicalMissCache.has(key)) {
      return new Response('No saved version of this canvas', { status: 404 });
    }
    // ACCEPTED REVISIONS: `r<revision>` names a project revision (T27), read
    // from the project's store — immutable, so it caches like a sha.
    const acceptedRev = /^r(\d{1,12})$/.exec(sha);
    let from: VersionSource = acceptedRev ? 'accepted' : 'git';
    let source = acceptedRev
      ? ((await ctx.syncControl
          ?.current?.()
          ?.acceptedVersion?.(repoRel, Number(acceptedRev[1]))
          .catch(() => null)) ?? null)
      : await gitShowFile(ctx.paths.repoRoot, sha, repoRel);
    if (source == null && !acceptedRev) {
      const fromCloud = await cloudHistoryApi(ctx).historyFile(sha, repoRel);
      source = fromCloud.ok ? fromCloud.source : null;
      from = 'cloud';
      // ONLY AN AUTHORITATIVE ABSENCE IS REMEMBERED (security re-review of
      // 8134ca8f, finding F1). Two things must never be cached here:
      //
      //   1. A TRANSIENT failure. `unreachable` / `not-linked` mean the cell
      //      could not answer, not that the version is absent — remembering
      //      that outlives the outage and makes a real version permanently
      //      unpreviewable, with no way to clear it but a restart.
      //   2. A MUTABLE ref. The local engine's positional guard admits `HEAD`,
      //      branch and tag names, and DiffView's own "compare with saved"
      //      opens `?sha=HEAD`. Caching a miss for a moving name is a bug by
      //      construction: diff an as-yet-uncommitted canvas, commit it, and
      //      `HEAD` now resolves — but the cached miss short-circuits before
      //      `gitShowFile` is ever asked again. That is exactly the "read
      //      failure rendered as absence" this feature exists to delete.
      const authoritative = !fromCloud.ok && fromCloud.reason === 'not-found';
      if (source == null && authoritative && /^[0-9a-f]{7,40}$/.test(sha)) {
        historicalMissCache.add(key);
        if (historicalMissCache.size > HIST_MISS_MAX) {
          const oldest = historicalMissCache.values().next().value;
          if (oldest !== undefined) historicalMissCache.delete(oldest);
        }
      }
    }
    if (source == null) return new Response('No saved version of this canvas', { status: 404 });
    // The version's same-name CSS from the SAME source as its TSX (V2-1.9 §5.6); none → today's file.
    const css = await laneAtRef(versionReaders(ctx), repoRel, sha, 'css', from);
    const cssSig = css == null ? todayCssSig(absPath) : null;
    try {
      const sharedLib = await sharedLibForCanvas();
      const result = await withBuildSlot(() =>
        buildCanvasModule(absPath, source, {
          ...(sharedLib ? { sharedCanvasLib: sharedLib } : {}),
          overrides: cssOverridesFor(absPath, css),
          designRoot: ctx.paths.designRoot,
          // Same unconditional allowlist as the live build above — a HISTORICAL
          // source is still tenant/peer-authored content.
          restrictImportsTo: ctx.paths.designRoot,
          assetUrlBase: designRootUrlBase(ctx.paths),
        })
      );
      const body = moduleBytes(result.js);
      cached = {
        body,
        bytes: body.byteLength,
        etag: `${result.etag}-${sha}-${RUNTIME_BOOT_ID}-${CHROME_EPOCH}`,
        cssSig,
        inputs: result.inputs,
      };
      // LRU with both bounds (count + bytes); `get` above is the touch.
      historicalCanvasCache.set(key, cached);
    } catch (err) {
      // gate-b-c4l (L-b) — a past version is not what the closure walked: to a gated session
      // (a frame) a failed build answers like a refused one, so it probes nothing.
      if (inputsGate) return notInScopeResponse();
      return canvasBuildErrorResponse(err, ctx);
    }
  }
  const refused = inputsGate?.(cached.inputs, absPath);
  if (refused) return refused;
  if (req.headers.get('if-none-match') === cached.etag) {
    return new Response(null, {
      status: 304,
      headers: { ETag: cached.etag, 'Cache-Control': 'no-cache' },
    });
  }
  return new Response(cached.body, {
    status: 200,
    headers: {
      'Content-Type': 'application/javascript; charset=utf-8',
      ETag: cached.etag,
      'Cache-Control': 'no-cache',
    },
  });
}

/** Media (video/audio) extensions that get HTTP Range support when served. */
const RANGE_MEDIA_EXTS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mp3', '.wav', '.m4a', '.ogg']);

/**
 * DDR-150 dogfood (team finding) — serve a media file with HTTP Range support.
 * The plain `new Response(Bun.file(..))` lane answered `Range:` requests with a
 * 200 + full body: Chrome copes for small clips (buffers everything) but large
 * MP4s scrub terribly, and WKWebView (the native desktop app) can refuse to
 * play media from servers without Range support at all. Single-range only
 * (`bytes=a-b`, suffix `bytes=-n`, open `bytes=a-`); malformed ranges fall back
 * to a full 200; an unsatisfiable one gets an honest 416.
 */
/**
 * Serve a cell-materialized blob (`_cache/blobs/<sha>`) with the headers its
 * LOGICAL name would get on the static route — type, caching, nosniff and the
 * inert-SVG CSP are all judged on the path the canvas asked for, never on the
 * extension-less cache file (cell materializer Task 10).
 */
async function serveMaterialized(
  cacheAbs: string,
  logicalAbs: string,
  req: Request
): Promise<Response> {
  const e = ext(logicalAbs);
  const policy = cacheControlFor(logicalAbs);
  const headers: Record<string, string> = {
    // G-D2 C1 — a repo script is text on the main origin (static-lane.ts repoFileContentType).
    'Content-Type': repoFileContentType(e, { mainOrigin: currentFrame() === undefined }),
    'Cache-Control': policy.cacheControl,
    'X-Content-Type-Options': 'nosniff',
    // The blob's name IS its sha256 — a stronger validator than size+mtime.
    ...(policy.addEtag ? { ETag: `"${basename(cacheAbs)}"` } : {}),
    ...documentCsp(e),
  };
  if (RANGE_MEDIA_EXTS.has(e)) return serveMediaFile(cacheAbs, req, headers);
  return new Response(Bun.file(cacheAbs), { headers });
}

/**
 * A static-route miss: on a cell, ask the hub to materialize the file; else
 * (or when the hub has nothing) the 404 it always was. A transient miss —
 * the fill is still running, the cache is momentarily full — is a 503 with
 * Retry-After, not a 404 a browser would cache as "gone".
 */
async function materializedOr404(designRoot: string, logicalAbs: string, req: Request) {
  const m = await materializeMissing(designRoot, logicalAbs);
  if (m && 'path' in m) return serveMaterialized(m.path, logicalAbs, req);
  if (m && 'unavailable' in m) {
    return new Response('Fetching this file from storage — retry shortly', {
      status: 503,
      headers: { 'Retry-After': String(m.retryAfterS), 'Cache-Control': 'no-store' },
    });
  }
  return new Response('Not found', { status: 404 });
}

async function serveMediaFile(
  absPath: string,
  req: Request,
  headers: Record<string, string> = {}
): Promise<Response> {
  const file = Bun.file(absPath);
  if (!(await file.exists())) return new Response('Not found', { status: 404 });
  const size = file.size;
  const base = {
    'Content-Type': MIME[ext(absPath)] || 'application/octet-stream',
    // B2 — same policy as serveFile. Media is the heaviest thing a member
    // fetches, so the content-addressed case matters most here.
    'Cache-Control': cacheControlFor(absPath).cacheControl,
    'Accept-Ranges': 'bytes',
    ...headers,
  };
  const range = req.headers.get('range');
  const m = range ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;
  if (m && (m[1] || m[2]) && size > 0) {
    const start = m[1]
      ? Number.parseInt(m[1], 10)
      : Math.max(0, size - Number.parseInt(m[2] as string, 10));
    const end = m[1] && m[2] ? Math.min(Number.parseInt(m[2], 10), size - 1) : size - 1;
    if (Number.isFinite(start) && start >= 0 && start <= end && start < size) {
      return new Response(file.slice(start, end + 1), {
        status: 206,
        headers: {
          ...base,
          'Content-Range': `bytes ${start}-${end}/${size}`,
          'Content-Length': String(end - start + 1),
        },
      });
    }
    return new Response(null, {
      status: 416,
      headers: { ...base, 'Content-Range': `bytes */${size}` },
    });
  }
  return new Response(file, { headers: base });
}

/**
 * V2-2.8 S6 — the committer list as the UNTRUSTED canvas origin (DDR-054) may
 * see it: names and commit counts, NO e-mail field. The in-canvas comment
 * composer only needs a name to suggest and insert `@firstname`; the trusted
 * shell keeps the full `git shortlog -sne` rows on the main origin. A name that
 * is itself an address keeps only the part before `@`, and rows that collapse
 * to one name merge (git keys a committer by name AND e-mail).
 * Decision `v2-2.8-s6-committers-projection` — a deliberate deviation from
 * V2-1.16 L15/L17 ("remove the route"): the feature stays, the leak goes.
 */
export function canvasCommitters(
  rows: ReadonlyArray<{ name: string; commits: number }>
): Array<{ name: string; commits: number }> {
  const byName = new Map<string, number>();
  for (const row of rows) {
    const name = (String(row?.name ?? '').split('@')[0] ?? '').trim();
    if (!name) continue;
    byName.set(name, (byName.get(name) ?? 0) + (Number(row.commits) || 0));
  }
  return [...byName]
    .map(([name, commits]) => ({ name, commits }))
    .sort((a, b) => b.commits - a.commits);
}

/**
 * V2-8.9 r2 L1 — `/_api/git-user` as the UNTRUSTED canvas origins may see it: the git `user.name`, else
 * "You". Never `localAuthor`'s OS-account fallback (`os.userInfo().username`) — canvas code could write
 * this Mac's account name into a canvas that syncs. The shell (main origin) keeps `localAuthor`, the
 * one identity a comment is stamped with. Same pattern as `canvasCommitters`.
 */
export function canvasUserName(configured: unknown): string {
  const name = typeof configured === 'string' ? configured.trim().slice(0, 120) : '';
  return name || 'You';
}

export interface Http {
  routes: Record<string, (req: Request) => Response | Promise<Response>>;
  /**
   * V2-2.8 S6 — handlers the canvas origins mount INSTEAD of the main-origin
   * one at the same path, because they answer a narrower projection
   * (routes/canvas-origin.ts, the canvas server's routes map). Same path, same allowlists.
   */
  canvasRoutes: Record<
    '/_api/git-committers' | '/_api/annotations/ops' | '/_api/git-user',
    (req: Request) => Response | Promise<Response>
  >;
  /**
   * V2-2.5 — the exact paths of the table's `origin: 'canvas'` specs. Both canvas
   * allowlists derive them: `CANVAS_SAFE_API` here and routes/canvas-origin.ts.
   */
  tableCanvasPaths: readonly string[];
  /**
   * F2 — the canvas-safe legacy paths (CANVAS_SAFE_API) as the canvas listeners mount them: guarded,
   * but never inside a run's write claim. `routes` carries the main origin's claim-wrapped copy.
   */
  unclaimed: Record<string, (req: Request) => Response | Promise<Response>>;
  /** S9.9 — THIS request's access (V2-1.7 §5.4); server.ts `withSession` puts it in ALS. */
  accessOf(req?: Request): Access;
  /** S9.11 — the closure of a session's grants on this child's disk (null without grants). */
  closureOf(access: Access): Closure | null;
  /**
   * gate-b-c4 — the frame a canvas / capture listener request was opened for (its verified `fc`
   * capability; `canvases: null` = frame-less). server.ts runs the request inside it, and
   * `accessOf` then answers the opener's access narrowed to those canvases (access/frame.ts).
   */
  frameScopeOf(req: Request): FrameScope;
  fetch(req: Request): Promise<Response>;
  /**
   * T2 (9.1-A) — build the canvas mount-harness response. `applyCsp` adds the
   * strict CSP (always on for the segregated canvas origin; the legacy main
   * origin keeps it env-gated for the POC). Shared so both listeners produce
   * byte-identical HTML.
   */
  serveCanvasShell(
    applyCsp: boolean,
    capture: boolean,
    query: URLSearchParams | undefined,
    // gate-b-c4d — required: what the shell inlines about a canvas is held to this request's frame,
    // and a caller that left it out would read with unnarrowed access.
    req: Request
  ): Promise<Response>;
  /**
   * T2 (9.1-A) — allowlist gate for the segregated canvas origin. Returns true
   * only for the routes the canvas runtime legitimately needs (shell, runtime
   * bundles, comment-mount, transpiled .tsx + CSS/assets under designRoot,
   * git-user, canvas-meta, health). Everything else is 403'd at the door so
   * hub-pushed JSX can't reach /_api/export, /_config, /_sync-status, comments,
   * the app shell, or arbitrary repo files. WS upgrades are gated in server.ts.
   */
  isCanvasSafeRoute(pathname: string): boolean;
  /** S5.6 — the chat's outbox door (acp/ask-queue.ts): server.ts hands it to `createAcp`. */
  askQueue: AskQueue;
}

export function createHttp(
  ctx: Context,
  api: Api,
  /** D3 — one inspector per member. `inspect()` resolves the ambient session's
   *  instance, which on a desktop is the single one this used to be. */
  inspects: InspectRegistry,
  ai: AiActivity,
  exportJobs: ExportJobQueue,
  generateJobs: GenerationJobQueue,
  /** V2-2.4b — the attached shell count for `maude design open` (ws.ts owns the sockets; ws is
   *  created first in server.ts). Lazy: read per request, never while building the table. */
  opts: {
    shellCount?: () => number;
    /** S5.3 — THE run registry (server.ts builds it on the lease home); absent = in-memory */
    runs?: RunRegistry;
    /** S8.5 — the cloud render door for this Mac; absent/null = no cloud (videos render here) */
    cloudRenderDoor?: () => CloudRenderDoor | null;
    /** V2-1.15 §4 #13 — the people holding an element of a canvas now (collab/holds.ts) */
    personHolds?: AgentRouteDeps['personHolds'];
    /** #216 — flush a canvas's live collab room (repo-relative path) before ⌘Z reads its stack */
    settleCanvasRoom?: (repoRel: string) => Promise<void>;
  } = {}
): Http {
  /** The current request's inspector state (Cloud Phase 27 D3). Resolved per
   *  call rather than captured, because "whose" changes per request and a
   *  captured instance would hand one member another's open canvas. */
  const inspect = () => inspects.for(currentSession());

  // The spend cap on paid media generation (generation/spend.ts): per-run + per-day caps for this project and a
  // confirm above a threshold, the numbers from the per-Mac prefs. A new approval pushes to the app (WebSocket).
  const spendGuard: SpendGuard = createSpendGuard({
    designRoot: ctx.paths.designRoot,
    settings: () => readSpendSettings(readUiPrefs().generateSpend),
    onApproval: (a) => ctx.bus.emit('generate:approval', a),
  });

  // V2-2.9 (T23) — the Diagnostics API's status providers for the sources this layer owns
  // (sync registers itself in server.ts). Cheap, synchronous snapshots; scrubbed on read.
  const countBy = (items: { status?: string }[]) =>
    items.reduce<Record<string, number>>((acc, j) => {
      const k = j.status ?? 'unknown';
      acc[k] = (acc[k] ?? 0) + 1;
      return acc;
    }, {});
  registerStatus('server', () => ({
    version: resolveMaudeVersion(),
    project: ctx.cfg.name ?? null,
    pid: process.pid,
    uptimeSeconds: Math.round(process.uptime()),
    rssBytes: process.memoryUsage().rss,
  }));
  registerStatus('ai', () => ({
    // the ACP chat's AiActivity entries + the banner the run registry derives (S5.3)
    activeCanvases: ai.list().length + runs.bannerEntries().length,
    runs: runs.view().live,
    // Q2 — a linked hub without runs-v1 keeps per-Mac leases, and Diagnostics says so
    leaseHome: runs.diagnostics(),
    generation: countBy(generateJobs.list()),
  }));
  registerStatus('export', () => ({ jobs: countBy(exportJobs.list()) }));

  // Task 2.7 (approach A) — in-flight whisper-model download state (one at a
  // time), polled by the Settings "Download model" card via GET
  // /_api/generate/whisper-model. Closure-scoped: one server, one download.
  let whisperDownload: {
    id: string;
    received: number;
    total: number;
    error?: string;
  } | null = null;

  // feature-scene-aware-keyframes — in-flight Gemma-model download state, polled by
  // the Settings "Scene-aware keyframes" card via GET /_api/generate/keyframe-model.
  // Closure-scoped: one server, one download.
  let keyframeDownload: { id: string; received: number; total: number; error?: string } | null =
    null;

  // Cache invalidation — when canvas-lib changes, every cached canvas bundle
  // is stale because canvas-lib is inlined into each one via the resolver
  // plugin. Drop the whole cache so the next request rebuilds with the fresh
  // lib. Without this, the HMR "hard reload" message reaches the browser but
  // the iframe re-fetches a stale-but-fresh-mtime bundle and the change never
  // takes effect.
  //
  // Per DDR-025 canvas-lib ships with the dev-server, so we watch the
  // dev-server-internal file directly instead of relying on the project-side
  // fs:any watcher. The synthetic `_lib/canvas-lib.tsx` rel-path lets the
  // existing hmr-broadcast classifier emit a hard reload without bespoke
  // wiring. The legacy `fs:any` _lib/ listener stays for downstream projects
  // still carrying a pre-4.0.5 `<designRoot>/_lib/`, but that file is now
  // ignored at build time — clearing the cache here is harmless.
  ctx.bus.on('fs:any', (rel: string) => {
    if (rel.startsWith('_lib/')) {
      canvasCache.clear();
      invalidateSharedCanvasLib();
      CHROME_EPOCH++;
    }
  });

  let libWatcher: ReturnType<typeof watch> | null = null;
  try {
    libWatcher = watch(canvasLibPath(), () => {
      canvasCache.clear();
      invalidateSharedCanvasLib();
      CHROME_EPOCH++;
      ctx.bus.emit('fs:any', '_lib/canvas-lib.tsx');
    });
  } catch (err) {
    console.warn(
      '[canvas-lib] failed to watch dev-server canvas-lib:',
      err instanceof Error ? err.message : err
    );
  }
  // An fs.watch 'error' with no listener is THROWN and exits the process
  // (Bun's Linux recursive watcher emits ENOENT — the 2026-10-02 cell studio
  // crash loop). These two only bust the canvas cache; losing one is harmless.
  libWatcher?.on('error', (err) => {
    console.warn('[canvas-lib] watcher error — stopped:', err instanceof Error ? err.message : err);
    libWatcher?.close();
  });
  void libWatcher;

  // G7v2 — canvas-lib.tsx transitively imports many dev-server siblings
  // (canvas-shell, contextual-toolbar, equal-spacing-handles, tool-palette,
  // use-tool-mode, ...). Editing any of them invalidates the bundled canvas
  // output. Without watching them the mtime-keyed `canvasCache` keeps serving
  // the stale bundle and the user sees pre-edit behaviour even after a hard
  // iframe reload.
  //
  // Recursive watch over DEV_SERVER_ROOT, filtered to .tsx AND .ts: the chrome
  // graph includes plain `.ts` modules that DO reach the canvas
  // (`canvas-cursors.ts`, `canvas-arrowheads.ts`) — the prior `.tsx`-only filter
  // skipped them, so cursor edits never busted the cache (the recurring stale-
  // cursor bug, DDR-067). Server-only `.ts` (api / http / context) also clears
  // here, which is harmless (a needless rebuild, not a stale serve). Test files
  // (`test/`), built output (`dist/`, `client/`), and node_modules are skipped.
  let devSrcWatcher: ReturnType<typeof watch> | null = null;
  try {
    devSrcWatcher = watch(DEV_SERVER_ROOT, { recursive: true }, (_evt, filename) => {
      if (!filename) return;
      if (!filename.endsWith('.tsx') && !filename.endsWith('.ts')) return;
      if (filename.startsWith('test/') || filename.startsWith('test\\')) return;
      if (filename.startsWith('dist/') || filename.startsWith('client/')) return;
      if (filename.includes('node_modules')) return;
      canvasCache.clear();
      ctx.bus.emit('fs:any', `_lib/${filename}`);
    });
  } catch (err) {
    console.warn(
      '[dev-server-src] failed to watch source tree:',
      err instanceof Error ? err.message : err
    );
  }
  devSrcWatcher?.on('error', (err) => {
    console.warn(
      '[dev-server-src] watcher error — stopped:',
      err instanceof Error ? err.message : err
    );
    devSrcWatcher?.close();
  });
  void devSrcWatcher;

  async function readJson<T = unknown>(req: Request, max = 256 * 1024): Promise<T | null> {
    try {
      // DDR-148 security (attacker F2): the global maxRequestBodySize is raised
      // to ~108 MB so the STREAMING /_api/asset route can accept large videos —
      // but a JSON route must never buffer that. `req.text()` would materialize
      // the whole body BEFORE the length check (a 107 MB body from the untrusted
      // canvas origin = memory-amplification DoS, reverting DDR-088). So: honest
      // content-length fast-reject, then read the stream and ABORT past `max`,
      // buffering at most ~max + one chunk.
      const cl = Number(req.headers.get('content-length'));
      if (Number.isFinite(cl) && cl > max) return null;
      const body = req.body;
      if (!body) return null;
      const reader = body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        size += value.byteLength;
        if (size > max) {
          try {
            await reader.cancel();
          } catch {
            /* stream already closing */
          }
          return null;
        }
        chunks.push(value);
      }
      if (size === 0) return null;
      const buf = new Uint8Array(size);
      let off = 0;
      for (const c of chunks) {
        buf.set(c, off);
        off += c.byteLength;
      }
      const text = new TextDecoder().decode(buf);
      return text ? (JSON.parse(text) as T) : null;
    } catch {
      return null;
    }
  }

  // Phase 27 (E2) — `/_api/git/*` orchestration. MAIN-ORIGIN ONLY: every git
  // route is intentionally absent from CANVAS_SAFE_API + startCanvasServer's
  // `routes` map (the dual-allowlist rule), so the untrusted canvas iframe origin
  // can never reach status/commit/publish/get-latest. http.ts owns the gating;
  // git/endpoints.ts owns the orchestration.
  const photoStore = createPhotoStore(ctx);
  // feature-footage-analysis-director — footage-analysis + EDL sidecars.
  // MAIN-ORIGIN ONLY (privileged): the `/_api/footage` route is intentionally
  // absent from CANVAS_SAFE_API + startCanvasServer's `routes` map, so the
  // untrusted canvas iframe origin can never read/write the director's analysis.
  const footageStore = createFootageStore(ctx);
  const gitApi = createGitEndpoints(ctx);
  // S9.10 (V2-1.16 L6–L10) — what THIS request's session may see. A project role sees
  // everything (every filter is the identity, U7); a canvas-only session its grants + closure.
  const visibility = projectVisibility(ctx);
  const visOf = (req: Request) => visibility.visibilityFor(accessOf(req));
  // Phase 28 (E3) — `/_api/github/*`. Same dual-allowlist rule: main-origin only,
  // and every route is token-bearing (server-held keychain token via the loopback
  // bridge), so all four also carry a loopback-Host check.
  const githubApi = createGitHubEndpoints(ctx);
  // Cloud Phase 23 C3 — `/_api/cloud/*`. Same dual-allowlist rule as the
  // GitHub routes: MAIN-ORIGIN ONLY (absent from CANVAS_SAFE_API +
  // startCanvasServer) and loopback-Host gated — every route either bears or
  // stores the cloud credential.
  // A LIVE view of ctx, never a copy: server.ts attaches `ctx.syncControl`
  // after the route table is built, and a spread taken here froze it out —
  // Connect then linked the project and answered "Restart Maude to start
  // syncing" instead of starting the sync (cloud-attach E2E, since 2026-08-18).
  const cloudApi = createCloudEndpoints(
    Object.assign(Object.create(ctx) as Context, {
      // Connect and Disconnect both change WHO can answer for a past version.
      onLinkChanged: clearHistoricalCaches,
    })
  );
  // Figma import (DDR-216). Same dual-allowlist rule as the GitHub + cloud
  // routes: MAIN-ORIGIN ONLY, plus loopback-Host and same-origin gating on
  // every one of them — each either stores or spends the user's Figma PAT.
  const figmaApi = createFigmaEndpoints({
    // The import itself lives in the CLI helper — ONE implementation, so the
    // panel and `maude design import-figma` cannot drift apart in what they
    // sanitize, cap or report. Imported lazily so the studio's boot path never
    // pulls the import machinery (and its browser-backed SVG lane) into memory
    // for the 99% of sessions that never import anything.
    async runImport({ url, mode, dryRun }) {
      const mod = await import('./bin/_import-figma.mjs');
      const args = {
        url,
        root: ctx.paths.repoRoot,
        designRootRel: ctx.paths.designRel,
        dryRun: Boolean(dryRun),
      };
      if (mode === 'board') {
        const r = await mod.importBoard(args);
        return {
          summary: {
            mode,
            slug: r.slug,
            strokeCount: r.strokeCount,
            dispositions: r.report.entries,
          },
        };
      }
      if (mode === 'frames') {
        const r = await mod.importFrames(args);
        return {
          summary: {
            mode,
            frameCount: r.frameCount,
            written: r.written.map((w: { slug: string }) => w.slug),
            assets: { resolved: r.resolvedAssets, pending: r.pendingExports },
            dispositions: r.reports.flatMap((rep: { entries: unknown[] }) => rep.entries),
          },
        };
      }
      const r = await mod.importTokens(args);
      return {
        summary: {
          mode,
          source: r.source,
          count: r.count,
          path: r.path,
          dispositions: r.report.entries,
        },
      };
    },
    // `--explode` from the panel. Same lazy import and same ONE implementation
    // as the routes above — and note what is NOT here: the raw codegen response
    // never leaves the verb, so this route returns the same code-owned
    // accounting an agent would see on stdout (DDR-219 D10).
    async explode({ canvas, artboard, dryRun, confirmDocument }) {
      const mod = await import('./bin/_import-figma.mjs');
      const r = await mod.explodeArtboard({
        root: ctx.paths.repoRoot,
        designRootRel: ctx.paths.designRel,
        canvasRel: canvas,
        artboardId: artboard,
        dryRun: Boolean(dryRun),
        confirmDocument: Boolean(confirmDocument),
      });
      return {
        summary: {
          canvas: r.canvas,
          artboard: r.artboardId,
          route: 'codegen',
          endpoint: 'local',
          responseSha256: r.responseSha256,
          written: r.written,
          assets: r.assets ?? null,
          dispositions: r.report.entries,
        },
      };
    },
  });
  const gitJson = (r: { status: number; json: unknown }) =>
    Response.json(r.json, { status: r.status, headers: { 'Cache-Control': 'no-store' } });

  /**
   * A refused `/_api/sync/*` call, in the shape the Sync panel can actually
   * render: `{ ok: false, reason, detail }`.
   *
   * The panel falls back to a fixed string when a response carries no `detail`,
   * so every plain-text refusal on these routes surfaced as the same causeless
   * "Resync could not start." — the failure the 2026-08-13 report ends on. The
   * gate decisions are untouched; only the answer is.
   *
   * The `detail` is written for a person and names no request internals: which
   * origin or host was presented is in the server log, where it is diagnostic,
   * not in a body a canvas iframe could read back.
   */
  const syncRefusal = (reason: 'cross-origin' | 'untrusted-host', what: string): Response => {
    console.warn(`[sync] ${reason} request to a sync control route — refused.`);
    const detail =
      reason === 'cross-origin'
        ? `${what} from Maude itself, not from inside a canvas.`
        : `${what} from the Maude app or this machine's own browser tab.`;
    return gitJson({ status: 403, json: { ok: false, reason, detail } });
  };

  // Shared by /_api/export and /_api/export-jobs — build the exportJobs.enqueue()
  // args from a validated request body. `inspect.state` is the live `_active.json`;
  // readers narrow to the resolver's subset locally so the export pipeline doesn't
  // pin the wider ActiveState interface.
  function buildExportArgs(
    req: Request,
    body: { format: Format; scope: Scope; options?: Record<string, unknown> }
  ) {
    const activeJson = inspect().state as unknown as ActiveJsonShape;
    return {
      format: body.format,
      scope: body.scope,
      options: body.options ?? {},
      resolve: { activeJson, designRoot: ctx.paths.designRoot, repoRoot: ctx.paths.repoRoot },
      ctx: {
        designRoot: ctx.paths.designRoot,
        repoRoot: ctx.paths.repoRoot,
        // Adapters reach back into the server via this origin only when they
        // need Playwright rendering (PNG / PDF / SVG / HTML). The host that
        // received this request is, by definition, the one serving the canvas.
        serverOrigin: new URL(req.url).origin,
        // Mirror `client/app.jsx:85` — the per-DS tokensCssRel wins over the
        // legacy top-level default (which still points at the pre-multi-DS
        // layout `system/colors_and_type.css`). Without the per-DS path, the
        // standalone `_canvas-shell.html` 404s on the tokens link and the
        // rendered DOM uses `var(--bg-0)` unresolved → screenshots come out
        // blank. See canvasShellUrl().
        tokensCssRel: ctx.cfg.designSystems?.[0]?.tokensCssRel ?? ctx.cfg.tokensCssRel,
      },
      // DDR-230 — how the render service reaches this project's canvas when
      // the job dispatches remotely (workspace `remote` lane): the PUBLIC
      // canvas origin the member's own iframes load from, plus the member's
      // render token forwarded from THIS request. On a desktop both are
      // absent/loopback and the lane is `local`, so this is never read.
      remoteCanvas: {
        // MAUDE_RENDER_CANVAS_BASE overrides for deployments where the render
        // service reaches the canvas on a different address than the member's
        // browser does (the self-hosted sidecar fetches the hub over the
        // compose network, not the public domain).
        origin: process.env.MAUDE_RENDER_CANVAS_BASE ?? ctx.canvasOrigin ?? '',
        // The VIEWER-scoped render token (DDR-230 §c) the hub proxy injects —
        // NOT `x-maude-canvas-token`, which carries the member's own (up to
        // write-capable) role. The worker only reads, so it holds only read.
        token: req.headers.get('x-maude-render-token') ?? undefined,
        // gate-b-c4 — the render is a frame too: renderRemotely mints its capability over the
        // job's canvases from this (stripped before the body crosses — exporters/remote.ts).
        ...(frameKeyOf(req)
          ? {
              frameMint: {
                key: (frameKeyOf(req) as Buffer).toString('base64url'),
                designRel: ctx.paths.designRel,
              },
            }
          : {}),
        tokensCssRel: ctx.cfg.designSystems?.[0]?.tokensCssRel ?? ctx.cfg.tokensCssRel,
      },
    };
  }

  // V2-2.16 / V2-2.14 — the lanes' route tables (V2-2.5 folds them into its
  // one table). MAIN ORIGIN ONLY: none is in CANVAS_SAFE_API or the canvas
  // server's routes map. The outbox has no senders yet — S5 / S8 / S9 register
  // their doors and enqueue in-process; until then it serves the content-lane
  // view and the (empty) intent list, and nothing is sent.
  // S5.6 — the first sender: `ai.prompt` → the run registry (acp/ask-queue.ts). The drain reads
  // `senders[kind]` per pass, so the door is filled in once the registry exists (below).
  const outboxSenders: Parameters<typeof createOutbox>[0]['senders'] = {};
  // ONE source of gate facts for the chat (queue or send now) and the drain (release).
  // `online` has no server-side source yet (the shell's reachability) — it stays open, as before.
  // S5.18 (G10): `ai-connected` is the SIGNED-IN answer (the one `/_api/acp/status` gives the panel), not "claude is
  // installed" — a signed-out Mac keeps the prompt. A status probe that finds it connected wakes the drain.
  const aiConnectedFact = createConnectedFact({
    probe: probeAcpAvailabilityAuthed,
    sync: () => probeAcpAvailability().available,
    onOpen: () => void outbox.drain.wake().catch(() => null),
  });
  // P8 G1b (01 cf-offline-create) — the `hub` gate's fact, from the sync runtime's own connection state:
  // a linked project's prompt waits while the hub is past the grace window (V2-1.14 §5.4), and the
  // hub's return wakes the drain.
  const hubReach = createHubReachability({
    linkedHub: () => ctx.cfg.linkedHub?.url ?? null,
    onReachable: () => void outbox.drain.wake().catch(() => null),
  });
  ctx.bus.on('sync:status', (p: unknown) => hubReach.note(p));
  const outboxGates = (): GateFacts => ({
    online: true,
    hubReachable: hubReach.reachable(),
    signedIn: true,
    aiConnected: aiConnectedFact.read(),
    aiReady: true,
    allowanceResetsAt: currentAllowanceResetsAt(),
  });
  // S8.5 — the gone-target facts (V2-1.14 §5.9) from this Mac's own files. Every other kind keeps
  // the facts it had; an `export.cloud` record is also judged by its canvas / artboards (G3) and
  // your role now (G14 Can view, G9 removed). The trash write stop is built further down: read lazily.
  const cloudFacts = desktopCloudFacts(ctx.paths.designRoot, () => trashWriteStop.stopped());
  const outboxTarget = (r: IntentRecord) => {
    const base = { projectId: null, projectName: ctx.projectLabel, role: 'owner' as const };
    if (r.kind !== 'export.cloud') return base;
    const url = ctx.cfg.linkedHub?.url;
    const role = url ? intentRole(accessFor(url).role) : 'owner';
    return cloudTargetFacts(r, { ...base, role }, cloudFacts);
  };
  const outbox = createOutbox({
    designRoot: ctx.paths.designRoot,
    senders: outboxSenders,
    gates: outboxGates,
    target: (r) => outboxTarget(r),
    onChange: (seq) => ctx.bus.emit('outbox:changed', { seq }),
  });
  outbox.store.load();
  outbox.store.prune();
  // V2-1.12 §5.6 — the format gate, FULL (CONTRACT §4.1, Michal 2A): a project
  // not at this build's format is view only; a format-1 one until "Update
  // project". One constant in format.ts, so the sync runtime
  // (sync/format-sync.ts) can never disagree with this gate.
  const gateNow = () => formatGate(ctx, FORMAT_GATE_OPTS);
  // V2-2.5 — THE route table (routes/index.ts), every spec behind `guardTableRoute`. Its exact
  // paths merge into `routes` below, so `readOnlyRefusal` wraps them like every legacy key; its
  // `:param` paths run first in the fall-through (behind the same `guardedFetch` refusal).
  // S5.3 — one run registry for the hook routes, `/_api/ai/runs*` and the v1 banner routes.
  // S2.1 — the edit-op route's pre-op snapshots (/design:rollback), the same store api.ts writes.
  const editOpHistory = createHistory(ctx);
  const runs =
    opts.runs ??
    createRunRegistry({
      designRoot: null,
      designRel: ctx.paths.designRel,
      home: createLocalLeaseHome({ actor: 'you' }),
      autoRenew: false,
      emit: (e, p) => ctx.bus.emit(e, p),
      // S5.5b — THE end of every run's stage, by its run id: publish / partial / hold, and the
      // published run is announced as `project:action` with the artboards it touched.
      stage: runStageHooks({
        control: () => ctx.syncControl?.current?.() ?? null,
        emit: (e, p) => ctx.bus.emit(e, p),
      }),
    });
  const askQueue = createAskQueue({
    outbox,
    gates: outboxGates,
    project: () => hubReach.project(),
    runs: () => runs,
    ready: () => aiConnectedFact.pending(),
  });
  outboxSenders['ai.prompt'] = askQueue.sender;
  // S9.19 — the Share sheet's door to the linked hub (routes/share.ts). The hub is the one this
  // project is linked to AND that this Mac holds a credential for (a committed config alone names no
  // hub a token is sent to); an invite the hub cannot hear yet waits in the outbox and this sends it.
  const shareDeps: ShareRouteDeps = {
    hub: () => {
      const url = ctx.cfg.linkedHub?.url;
      const rec = url ? getHubRecord(url) : null;
      return url && rec?.token ? { url, token: rec.token } : null;
    },
    outbox,
  };
  outboxSenders['share.invite'] = shareInviteSender(shareDeps);
  // S9.21 — an Ask to edit queued while the hub could not hear it; sends `{ canvas? }` only.
  outboxSenders['share.ask-to-edit'] = shareAskToEditSender(shareDeps);
  // S8.5 — a cloud video asked while the cloud could not hear it: `export.cloud`, record id = job id.
  // The sender hands it over; the tracker follows it to the file (and resumes after a restart).
  // S8.5b-3 — the default door is the linked hub's, and only while its `/health` lists `render-jobs-v1`
  // (otherwise null: the Render row stays hidden). Never in a cell (it IS the hub). A test or embedder
  // can still inject its own via `opts.cloudRenderDoor`.
  const hubRenderDoor = createHubRenderDoorGetter({
    hub: () => (isWorkspaceMode() ? null : shareDeps.hub()),
  });
  hubRenderDoor.warm();
  const cloudExports = createCloudExports({
    designRoot: ctx.paths.designRoot,
    outbox,
    door: () => opts.cloudRenderDoor?.() ?? hubRenderDoor.door(),
    emit: (row) => ctx.bus.emit('export:job', row),
  });
  outboxSenders['export.cloud'] = exportCloudSender({
    door: cloudExports.door,
    accepted: cloudExports.accepted,
    settle: opts.cloudRenderDoor ? undefined : hubRenderDoor.settle,
    // S8.5b — what this Mac holds of the export's canvases, taken at send time (exporters/door-fingerprint.ts):
    // a Canvas scope is its canvas, a Folder scope every canvas in it, otherwise the project.
    fingerprint: (spec) => {
      const all = projectIndex.snapshot().canvases.map((c) => c.rel);
      const folder = spec.folder ? spec.folder.replace(/\/+$/, '') : null;
      const list = spec.canvas
        ? [spec.canvas]
        : folder
          ? all.filter((r) => r.startsWith(`${folder}/`))
          : all;
      // gate-b-c4k — judged with the effective config, like the frame's closure (access/filters.ts)
      const r = closureFingerprint(ctx.paths.designRoot, list, {
        config: closureConfigFor(ctx), // p8-c4b — with the authority's known canvases
      });
      return r.ok ? r.expect : r.reason === 'too-large' ? 'too-big' : null;
    },
  });
  cloudExports.resume();
  // S8.10 — Handoff to production: one AI run whose write scope is the target file only. Offline or
  // before Connect it waits as `export.handoff` and starts by itself (routes/handoff.ts, handoff/run.ts).
  // Every closure is lazy: the index is built further down.
  const handoffRoute: HandoffRouteDeps = {
    designRoot: ctx.paths.designRoot,
    designRel: ctx.paths.designRel,
    repoRoot: ctx.paths.repoRoot,
    access: (req) => accessOf(req),
    readCanvas: (rel) => {
      try {
        return readFileSync(join(ctx.paths.designRoot, rel), 'utf8');
      } catch {
        return null;
      }
    },
    config: () => {
      try {
        return JSON.parse(readFileSync(join(ctx.paths.designRoot, 'config.json'), 'utf8'));
      } catch {
        return null;
      }
    },
    designSystems: () => (ctx.cfg.designSystems ?? []).map((d) => d.name),
    dsOf: (rel) => projectIndex.canvas(rel)?.ds ?? null,
    // S8 Q12 — the cell route `/r/<name>.json` is the L4 lane's; until it serves, no cloud line
    registryUrl: () => null,
    aiConnected: () => aiConnectedFact.read(),
    handoffs: null as unknown as HandoffRouteDeps['handoffs'],
  };
  handoffRoute.handoffs = createHandoffs({
    repoRoot: ctx.paths.repoRoot,
    designRel: ctx.paths.designRel,
    outbox,
    gates: outboxGates,
    runs: () => runs,
    resolve: (payload) => resolveQueuedHandoff(handoffRoute, payload),
  });
  outboxSenders['export.handoff'] = handoffRoute.handoffs.sender;
  // boot: a prompt queued before a restart is released once its gates are open (V2-1.14 §5.5)
  void outbox.drain.wake().catch(() => null);
  // S11.11 — Resync's trace (sync/resync-trace.ts): `POST /_api/sync/resync` (routes/sync.ts) starts
  // it, `/_sync-status` below reports it ("Resyncing… 1 204 of 1 318", then the result).
  // S11.12 — the held source conflict's third answer (one attempt per canvas at a time).
  const keepBothConflict = createKeepBothResolver({
    runtime: () => ctx.syncControl?.current?.() ?? null,
    designRoot: ctx.paths.designRoot,
    fileForSlug: (slug) => api.fileForSlug(slug),
    duplicate: (input) => api.duplicateCanvas(input),
  });
  const resyncTrace = createResyncTrace({
    // ctx.syncControl's structural type (context.ts) omits `status()`; the live runtime has it
    read: () =>
      (
        ctx.syncControl?.current?.() as { status?(): ResyncStatusSource | null } | null | undefined
      )?.status?.() ?? null,
    expectFiles: () => readSyncSettings(ctx.paths.repoRoot)?.syncFiles !== false,
  });
  // S8.1 — what the v2 export doors read: the index rows (the expansion runs over the ones the
  // session sees), the active canvas, this session's access and export history, the lane.
  const exportV2Deps: ExportRouteDeps = {
    designRel: ctx.paths.designRel,
    projectName: () => ctx.cfg.name || ctx.projectLabel || 'export',
    canvases: () => projectIndex.snapshot().canvases,
    activeCanvas: () => {
      const active = (inspect().state as { active?: string | null }).active;
      return active ? toDesignRel(active, ctx.paths.designRel) : null;
    },
    // a cell child's session is the proxy's claim ON THE REQUEST (never the ambient default)
    access: (req) => accessOf(req),
    history: () => exportJobs.loadHistory(),
    // P8 C2 — /_api/export-preview: row and tile pictures from the project's picture service (created further down)
    thumb: (req) => thumbs.thumb(req),
    renderLane: () => resolveRenderLane(),
    // S8.5 — the Render row: a cloud door on this Mac, and a comp's own length (Suggest each time)
    cloudRender: () => resolveRenderLane() === 'local' && cloudExports.available(),
    videoSeconds: (rel) => cloudFacts.videoSeconds(rel),
    // #128 T3.7b — Cancel: a cloud row on a desktop (the hub is asked), else one of THIS session's jobs
    cancel: async (id, session) => {
      if (!isWorkspaceMode()) {
        const c = await cloudExports.cancel(id);
        if (c.ok) return { ok: true };
        if (c.code !== 'not-found')
          return {
            ok: false,
            reason: c.code === 'not-running' || c.code === 'forbidden' ? c.code : 'unreachable',
          };
      }
      const r = exportJobs.cancel(id, session);
      return r.ok ? { ok: true } : { ok: false, reason: r.reason };
    },
    // S8.4 — Retry: only the failed items of one of THIS session's group jobs
    retry: (id, items, session, allow) => exportJobs.retry(id, items, session, allow),
    // S8.7 — the Print preflight: fonts are read under the design root; the safe margin is measured from the
    // canvas-rects manifest (a headless render of the canvas, through the capture origin's 307 like every
    // capture). One render at a time (the browser session is single), a short memory per file version, and a
    // failure is "unmeasured" — never an error the sheet shows. A cell gets no rects runner at all: it
    // renders tenant TSX, and a cell must not evaluate it (DDR-193) — the margin is then "unmeasured".
    preflight: {
      designRoot: ctx.paths.designRoot,
      ...(isWorkspaceMode()
        ? {}
        : {
            rects: createRectsRunner({
              repoRoot: ctx.paths.repoRoot,
              designRoot: ctx.paths.designRoot,
              script: join(BIN_DIR, 'canvas-rects.sh'),
            }),
          }),
    },
  };
  // S10.3 — the design-system engine (S10.2) over THE kernel port, its one ⌘Z hook, and the
  // outside-change watcher (W = 5 s quiet per system folder, fed by the design-root fs events).
  const dsEngine = createDsEngine({
    designRoot: ctx.paths.designRoot,
    kernel: kernelPortFrom(() => ctx.syncControl?.current?.() ?? null),
  });
  registerDsUndoHook(dsEngine);
  const dsOutside = createDsOutsideWatcher({
    designRoot: ctx.paths.designRoot,
    engine: dsEngine,
    onChange: (system) => ctx.bus.emit('ds:outside', { system }),
  });
  ctx.bus.on('fs:any', (rel: string) => dsOutside.notify(rel));
  // S10.3b — a file the file plane delivered is a peer's change, not an unknown outside edit
  ctx.bus.on('file-plane:delivered', (p: { rel?: unknown }) => {
    if (typeof p?.rel === 'string') dsOutside.notify(p.rel, { kind: 'peer' });
  });
  // S8.20 — built with the thumbnail service below; the describe routes read it lazily
  let describeSvc: DescribeService | null = null;
  const tableSpecs = allSpecs({
    outbox: { outbox },
    // S11.4 — what is on this Mac vs still coming: the runtime's in-memory listing against the
    // index's own disk scan (never a hub request); filtered by the request's access.
    availability: {
      source: () => ctx.syncControl?.current?.()?.availability?.() ?? null,
      local: async () => canvasPathsOfIndex(await api.buildIndexData()),
      designRel: ctx.paths.designRel,
      access: (req) => accessOf(req),
      project: () => ctx.cfg.name ?? null,
    },
    // S9.24 — the object conflicts THIS Mac lost (_state/conflicts/): the card's list, and a pick
    // as one ordinary lane edit through the canvas's own op path (one batch = one undo step).
    syncConflicts: {
      designRoot: ctx.paths.designRoot,
      designRel: ctx.paths.designRel,
      fileForSlug: (slug) => api.fileForSlug(slug),
      readBoard: (file) => api.readBoard(file),
      applyAnnotationOps: (file, ops) => api.applyAnnotationOps(file, ops),
      access: (req) => accessOf(req),
      emit: (e, p) => ctx.bus.emit(e, p),
    },
    // S10.3 — `/_api/ds/*` (routes/ds.ts): Q15 gates on the session's access, the person by
    // the same rule as a sticky's converter, the usage index the project index hosts (S10.5)
    ds: {
      engine: () => dsEngine,
      outside: () => dsOutside,
      usage: () => projectIndex.dsUsage(),
      access: (req) => accessOf(req),
      person: async (req) => {
        const vouched = isWorkspaceMode() ? req.headers.get('x-maude-user') : null;
        return { name: vouched || (await api.gitCurrentUser()) || 'You' };
      },
      emit: (e, p) => ctx.bus.emit(e, p),
      // S10.16a — a Design system canvas's section reads 'drawing' while a run holds its artboard
      held: (canvasRel) => heldArtboards(runs, canvasRel),
    },
    // S4.14 — `/_api/votes*` (routes/votes.ts): board ballots locally, a proxy to a `votes-v1` hub when
    // linked, off in a cell / on an older hub. The voter is this machine's person, never the body.
    votes: {
      designRel: ctx.paths.designRel,
      home: createVoteHomeResolver({
        linked: () => {
          const url = ctx.cfg.linkedHub?.url;
          return url ? { hubUrl: url, token: () => getHubRecord(url)?.token ?? null } : null;
        },
        workspace: () => isWorkspaceMode(),
        health: (hubUrl) => hubHealth({ hubUrl }),
      }),
      person: async () => ((await api.gitCurrentUser()) || 'You').slice(0, 64),
      // S4.V4 G4 — a live room's board, ahead of its flush: start → GET must see the vote it just wrote
      readBoard: (file) => api.readBoardLive(file),
      applyOps: (file, ops) => api.applyAnnotationOps(file, ops),
      // sec-a C1(c) — the result names come from the canvas source, never the canvas's vote-board
      labels: (canvas) => {
        if (!canvas || canvas.startsWith('/') || canvas.split('/').some((s) => s === '..' || !s))
          return {};
        try {
          const src = readFileSync(join(ctx.paths.designRoot, ...canvas.split('/')), 'utf8');
          const out: Record<string, string> = {};
          for (const [id, label] of artboardLabels(src)) out[`ab:${id}`] = label;
          return out;
        } catch {
          return {};
        }
      },
      scope: (req, file) => {
        const see = seerFor(req);
        if (!see) return null;
        const rel = toDesignRel(file, ctx.paths.designRel);
        return rel === null || !see(rel) ? notInScopeResponse() : null;
      },
    },
    // S5.5 — undo over the one op log (V2-1.5 §5.3); the home answers, the bus hears it
    // S1.7 — the shared Trash (routes/trash.ts). The access: in a cell the proxy's vouched
    // `x-maude-access` claim (fail closed); on a desktop the person at the keyboard — a local
    // project's owner, or the role the hub vouched at sign-in (the hub re-checks every op).
    trash: {
      control: () => ctx.syncControl?.current?.() ?? null,
      access: (req) =>
        trashAccess({
          workspace: isWorkspaceMode(),
          header: req.headers.get('x-maude-access'),
          localRole: ctx.cfg.linkedHub
            ? (getHubRecord(ctx.cfg.linkedHub.url)?.role ?? null)
            : 'owner',
        }),
      readSource: (rel) => {
        if (!rel || rel.startsWith('/') || rel.split('/').some((s) => s === '..' || s === ''))
          return null;
        try {
          return readFileSync(join(ctx.paths.designRoot, ...rel.split('/')), 'utf8');
        } catch {
          return null;
        }
      },
      emit: (e, p) => ctx.bus.emit(e, p),
      // S1.13b — an artboard comes back through S1.13's splice, from the revision before its
      // trash action, as ONE `restore` action (S1 Q3; history/restore-artboard-action.ts).
      restoreArtboard: trashArtboardRestorer({
        control: () => ctx.syncControl?.current?.() ?? null,
        designRel: ctx.paths.designRel,
        announce: (actionId) =>
          void announceAction(
            {
              control: () => ctx.syncControl?.current?.() ?? null,
              emit: (e, p) => ctx.bus.emit(e, p),
            },
            actionId
          ),
      }),
    },
    projectUndo: {
      ownOnly: isWorkspaceMode,
      control: () => ctx.syncControl?.current?.() ?? null,
      designRel: ctx.paths.designRel,
      emit: (e, p) => ctx.bus.emit(e, p),
      ...(opts.settleCanvasRoom ? { settle: opts.settleCanvasRoom } : {}),
    },
    // S1.12b — Version history (V2-1.9 §5.11): rows, words, names, kept-aside versions. The
    // session's access is `currentAccess()` (S9.9, server.ts withSession).
    // S11.17 — the crash line's "Your work up to …" reads the project home; the disk hold is the studio's
    diagnostics: { control: () => ctx.syncControl?.current?.() ?? null },
    history: {
      control: () => ctx.syncControl?.current?.() ?? null,
      designRel: ctx.paths.designRel,
      // S1.13 — Go back reads `_state/render-ok.json` under the design root
      designRoot: ctx.paths.designRoot,
      // S1.14 — row pictures from the project's picture service; `thumbs` is created further down,
      // so it is read lazily (S1.V G4: without it every versions row drew an empty box)
      thumb: (req) => thumbs.thumb(req),
      cache: (() => {
        let cache: AttributionCache | null = null;
        return () => {
          cache ??= createAttributionCache({ dir: attributionDir(pidOf(ctx.paths.repoRoot)) });
          return cache;
        };
      })(),
      // a hub without accepted revisions: its commit history of the canvas (§5.2 last line)
      gitHistory: async (repoRel, limit) => {
        const r = await cloudApi.history(repoRel, String(limit));
        const j = r.json as { ok?: boolean; reason?: string; entries?: GitEntry[] } | null;
        if (j?.ok) return j.entries ?? [];
        return j?.reason === 'unreachable' ? undefined : null;
      },
      gitLane: async (repoRel, sha, lane) => {
        const readers = versionReaders(ctx);
        if (lane !== 'html') return laneAtRef(readers, repoRel, `git:${sha}`, lane);
        const fromCommit = await readers.git?.(sha, repoRel).catch(() => null);
        if (fromCommit != null) return fromCommit;
        return (await readers.cloud?.(sha, repoRel).catch(() => null)) ?? null;
      },
      emit: (e, p) => ctx.bus.emit(e, p),
    },
    // S1.18 — stable canvas links over the same home (entry → current path)
    links: {
      control: () => ctx.syncControl?.current?.() ?? null,
      designRel: ctx.paths.designRel,
      // S9.9 — the session's access, read per request: a canvas-only visitor resolves only the
      // canvases it holds (history/links.ts answers `unknown` for the rest — no existence oracle).
      scope: (req) => accessOf(req),
    },
    // S4.7 — sticky ↔ comment as one action; the converter is the session (a cell's vouched
    // member, else this machine's git identity) — never the body (contract S4-S9 §3.1).
    annotations: {
      api,
      control: () => ctx.syncControl?.current?.() ?? null,
      // S4.16 - POST /_api/annotations/figjam plans the import under the project (the S4.5 engine)
      figjam: { root: ctx.paths.repoRoot, designRel: ctx.paths.designRel },
      // the same name a reply of yours is stamped with (`commentsAddReply` → localAuthor: git user, else
      // this Mac's account) — else, on a machine with no git user.name, your own reply reads as foreign
      person: async (req) => {
        const vouched = isWorkspaceMode() ? req.headers.get('x-maude-user') : null;
        return { name: vouched || localAuthor(await api.gitCurrentUser()) };
      },
      // S9.9 — a canvas-only session converts only on a canvas it sees (`not-in-scope`, like missing).
      scope: (req, file) => {
        const see = seerFor(req);
        if (!see) return null;
        const rel = toDesignRel(file, ctx.paths.designRel);
        return rel === null || !see(rel) ? notInScopeResponse() : null;
      },
    },
    ai: {
      registry: runs,
      repoRoot: ctx.paths.repoRoot,
      designRel: ctx.paths.designRel,
      // the ACP chat's own banner entries (acp/index.ts → AiActivity) until S5.6 moves the
      // chat turn onto the registry
      legacyEntries: () => ai.list(),
      // S9.11 (V2-1.16 L13) — a canvas-only session's runs and banner entries
      seerFor: (req) => seerFor(req),
      // S5.11b — Run on a copy: the accepted source + the waiting run's stage
      control: () => ctx.syncControl?.current?.() ?? null,
      // S5.18 (G2) — the copy's name + place go into the canvas sidecar through the layout-write door
      meta: { write: (file, text, base, o) => api.writeCanvasMetaText(file, text, base, o) },
    },
    agent: {
      repoRoot: ctx.paths.repoRoot,
      designRel: ctx.paths.designRel,
      shells: () => opts.shellCount?.() ?? 0,
      emit: (e, p) => ctx.bus.emit(e, p),
      personHolds: opts.personHolds,
      // §5.4 `read-only`: the agent routes are non-browser, so only the format gate applies here
      // (a hub role is a browser-session property).
      readOnly: () => gateNow() !== null,
      // p8-a1-claims — POST /_api/agent/write/claim: a disk-writing verb's bytes, claimed for its chat's live run
      claimWrites: (chat, writes) =>
        claimWritesForChat(runs, ctx.syncControl?.current?.(), ctx.paths.designRel, chat, writes),
      // the run bracket onto today's T16 project action + the ai-activity banner, keyed like the
      // Maude chat's (acp/index.ts keyFor): `${designRel}/${designRoot-relative canvas}`.
      // A Maude chat run (actor maude-chat, MAUDE_AGENT_ACTOR from acp/bridge.ts) is bracketed by
      // acp/index.ts already — its T16 action + banner; the hook routes skip it, so it is never
      // bracketed twice. Every other run is a terminal Claude Code.
      bracket: {
        // S5.5b — the stage is begun under the registry's run id; the REGISTRY ends it
        // (`stage` above), so there is no `end` here: one turn is never two stages.
        begin: (r) => {
          if (r.actor === 'maude-chat') return;
          ctx.syncControl
            ?.current?.()
            ?.beginAiAction?.(`agent:${r.session}`, r.label || 'AI', { runId: r.run });
        },
        // S5.3 — the ai-activity banner of a hook run is DERIVED from the registry (ai/runs.ts
        // `bannerEntries`), never a second entry in AiActivity. p8-a1-claims — `touch` (after the
        // write) no longer claims what the disk holds then: those could be a person's bytes. The
        // claims are made BEFORE the write: `claim` (edit/check's replayed bytes) and `window`
        // (a Bash call that cannot claim, for the canvases it names).
        ...hookClaims(() => ctx.syncControl?.current?.(), ctx.paths.designRel),
      },
    },
    projectFormat: {
      repoRoot: ctx.paths.repoRoot,
      designRel: ctx.paths.designRel,
      hub: () => {
        const url = ctx.cfg.linkedHub?.url;
        const rec = url ? getHubRecord(url) : null;
        return url && rec ? { url, token: rec.token, role: rec.role ?? 'member' } : null;
      },
      // gate-b-sec4 — the committed link boot parked (never made on this Mac): Connect, not Sign in
      parkedHub: () => ctx.unconfirmedHub?.url ?? null,
      formatView: (req) => formatConfigFields(ctx, roleReadOnly(req), FORMAT_GATE_OPTS),
      onMigrated: () => {
        if (reloadConfig(ctx)) ctx.bus.emit('config-updated');
      },
    },
    // S9.7b — POST /_api/comments/op (routes/comments.ts). The author is the session: a cell's
    // vouched member, else this machine's git identity — never a name in the body.
    comments: {
      designRel: ctx.paths.designRel,
      actor: async (req) => ({
        name:
          (isWorkspaceMode() ? req.headers.get('x-maude-user') : null)?.slice(0, 120) ||
          localAuthor(await api.gitCurrentUser()),
      }),
      fileOf: (id) => api.commentFileOf(id),
      apply: (file, op, actor) => api.commentOp(file, op, actor),
    },
    // V2-3.4 — GET /_api/shell/status (routes/shell.ts): the desktop shell's token-gated probe.
    shell: { outbox, exportJobs, generateJobs },
    pins: { designRoot: ctx.paths.designRoot },
    // S3.10a — where an on-click link goes, read from the versioned TSX (routes/element-links.ts)
    elementLinks: {
      designRoot: ctx.paths.designRoot,
      designRel: ctx.paths.designRel,
      // the session's own predicate (S9.9): a canvas-only session reads its grants' closure and nothing else,
      // so a link to a canvas it was not granted reads `dangling` (no existence oracle, V2-1.16 U1)
      sees: (req, rel) => {
        const access = accessOf(req);
        // S9.11's closure (the same one readOnlyRefusal / the seer use), null without grants
        return accessSees(access, closureOf(access), rel);
      },
    },
    // S11.11 — POST /_api/sync/resync (routes/sync.ts), moved from the legacy literal.
    // gate-b-sec4 — GET /_api/sync/link + POST /_api/sync/link/confirm: the parked committed link.
    sync: {
      control: () => ctx.syncControl,
      trace: resyncTrace,
      link: createLinkGate(ctx),
      designRoot: ctx.paths.designRoot,
    },
    // S11.13 — Settings › Advanced reads: the decision-memory count and the bundled plugin versions.
    settings: { repoRoot: ctx.paths.repoRoot },
    // S5.7 — the chat store's search / trash / resume-session routes (routes/chat.ts).
    chat: {
      designRoot: ctx.paths.designRoot,
      outbox: outbox.store,
      isRunning: (id) => runningChats().includes(id),
    },
    // S2.1 — POST /_api/edit-op (routes/edit.ts): one dispatch route, pure writers in edit-ops/.
    // The write announces its base like every lane writer; AI holds read the run registry above.
    edit: {
      designRoot: ctx.paths.designRoot,
      designRel: ctx.paths.designRel,
      repoRoot: ctx.paths.repoRoot,
      emit: (e, p) => ctx.bus.emit(e, p),
      snapshot: (rel, before, reason) => editOpHistory.writeSnapshot(rel, before, reason),
      actionFor: (repoRel, after) =>
        ctx.syncControl?.current?.()?.acceptedActionForContent?.(repoRel, after) ?? null,
      // S2.2b — `element.set-id` moves comment pins + board hosts through api.ts's write paths
      references: createReferenceLanes({
        designRel: ctx.paths.designRel,
        loadComments: (f) => api.loadCommentsForFile(f),
        rewriteComments: (f, fn) =>
          api.rewriteComments(f, fn as Parameters<Api['rewriteComments']>[1]),
        readBoard: (f) => api.readBoard(f),
        applyBoardOps: (f, ops) => api.applyAnnotationOps(f, ops),
        acceptedMode: () => !!ctx.syncControl?.current?.()?.acceptedMode?.(),
      }),
      // S2.10 — an artboard copy's place goes to the layout lane in the same request (routes/edit.ts)
      meta: {
        load: (file) => api.loadCanvasMeta(file),
        patch: (file, patch) => api.patchCanvasMeta(file, patch),
        writeText: (file, next, base, o) => api.writeCanvasMetaText(file, next, base, o),
      },
      // S2.10b — an op-log home lands the source + the layout lane as ONE action (routes/edit.ts `land`)
      control: () => ctx.syncControl?.current?.() ?? null,
      // S2.10c — a trashed artboard's annotations leave in the same action (the board's own writer)
      board: {
        read: (file) => api.readBoard(file),
        apply: (file, ops, o) => api.applyAnnotationOps(file, ops, undefined, o),
      },
      // S2.16 — GET /_api/ds/components is minRole edit: the route asks the session's access
      access: (req) => accessOf(req),
      // S8.15 — /_api/photo-every-use (routes/photo-every-use.ts): Apply to every use
      photoEveryUse: {
        access: (req) => accessOf(req),
        closure: (access) => closureOf(access),
        usedIn: (rel) =>
          projectIndex.assetsAnswer().assets.find((a) => a.rel === rel)?.usedIn ?? [],
        read: (rel) => {
          try {
            return readFileSync(join(ctx.paths.designRoot, rel), 'utf8');
          } catch {
            return null;
          }
        },
        exists: (rel) => existsSync(join(ctx.paths.designRoot, rel)),
        saveEveryUse: (asset, edit) => photoStore.savePhotoEdit(asset, edit),
      },
    },
    // S8.19 — GET /_api/asset-state (routes/asset-state.ts): built once, over the live runtime.
    assetState: assetStateDepsFor({
      designRoot: ctx.paths.designRoot,
      designRel: ctx.paths.designRel,
      runtime: () => ctx.syncControl?.current?.() ?? null,
      access: (req) => accessOf(req),
    }),
    // S8.13 — POST /_api/assets/trash (routes/asset-trash.ts): the verdict is the index's row for the file.
    assetTrash: {
      designRoot: ctx.paths.designRoot,
      access: (req) => accessOf(req),
      rows: () => projectIndex.assetsAnswer().assets,
      announce: (rel) => {
        if (isWorkspaceMode()) ctx.bus.emit('fs:any', rel);
      },
    },
    // S8.17 — POST /_api/figma/frames + /_api/figma/import-frames (routes/figma.ts): the verb, lazily.
    figma: {
      root: ctx.paths.repoRoot,
      designRel: ctx.paths.designRel,
      access: (req) => accessOf(req),
      announce: (rel) => {
        if (isWorkspaceMode()) ctx.bus.emit('fs:any', rel);
      },
      // S8.17b — imported Figma comment pins are stamped `by` the importer: the vouched member in a cell,
      // the git user on this Mac (same rule as the comments deps).
      importer: async (req) =>
        (isWorkspaceMode() ? req.headers.get('x-maude-user') : null)?.slice(0, 120) ||
        (await api.gitCurrentUser()),
    },
    // S8.22 — POST /_api/import-asset (routes/assets.ts): v2 body, PSD/HEIC through the sandboxed sips, dedupe answer.
    assetImport: {
      root: ctx.paths.repoRoot,
      designRel: ctx.paths.designRel,
      access: (req) => accessOf(req),
      announce: (rel) => {
        if (isWorkspaceMode()) ctx.bus.emit('fs:any', rel);
      },
      // #172 — "Added by" travels with the project: the vouched member in a cell, else this Mac's git user.
      addedBy: (req) => assetAddedWho(req),
    },
    // S8.20 — /_api/describe* (routes/describe.ts): search in pictures — the consent, Stop, and what AI saw. A Mac only.
    describe: {
      service: () => describeSvc,
      access: (req) => accessOf(req),
      inCell: isWorkspaceMode(),
    },
    // S8.21 — GET /_api/asset-details, /_api/asset-generated (routes/asset-details.ts): details per kind, the Generated runs.
    // The Original path is this Mac's own record: a cell has no Mac, so it keeps none.
    assetDetails: {
      designRoot: ctx.paths.designRoot,
      access: (req) => accessOf(req),
      usedIn: (rel) => projectIndex.assetsAnswer().assets.find((a) => a.rel === rel)?.usedIn ?? [],
      read: (rel) => {
        try {
          return readFileSync(join(ctx.paths.designRoot, rel), 'utf8');
        } catch {
          return null;
        }
      },
      inCell: isWorkspaceMode(),
    },
    // 2.0.2 — GET /_api/ds/assets (routes/ds-assets.ts): a design system's own library in the Assets tab, paged by
    // folder; a canvas-only session is answered from its closure (visOf), like /_api/assets.
    dsAssets: {
      designRoot: ctx.paths.designRoot,
      systems: () => ctx.cfg.designSystems ?? [],
      visibility: (req) => visOf(req),
    },
    // S8.16 — /_api/generate-takes* (routes/generate.ts): N takes on the generation queue, the consent quote, ← →.
    generate: generateDepsFor({
      designRoot: ctx.paths.designRoot,
      designRel: ctx.paths.designRel,
      access: (req) => accessOf(req),
      artboard: (canvas, id) => {
        const ab = projectIndex.canvas(canvas)?.artboards.find((a) => a.id === id);
        return ab ? { w: ab.w, h: ab.h, label: ab.label } : null;
      },
      jobs: generateJobs,
      spend: spendGuard,
      saveAsset: (bytes) => api.saveAsset(bytes),
      emit: (g) => ctx.bus.emit('generate:takes', g),
    }),
    // S8.10 — /_api/handoff* (routes/handoff.ts): built with the outbox above (its sender is the same).
    handoff: handoffRoute,
    // S9.19 — /_api/share/*: the desktop's door to the linked hub's access API.
    share: shareDeps,
    // S3.5 — PATCH /_api/present-meta (routes/present.ts): order, skip and notes in the versioned
    // meta, through the layout lane's writer. Ids are checked against a FRESH parse of the source
    // (the index may lag an artboard added a moment ago); a canvas whose artboards a parse cannot
    // list is complete once the renderer harvested them (V2-1.17 §5.8).
    present: {
      repoRoot: ctx.paths.repoRoot,
      designRoot: ctx.paths.designRoot,
      artboards: (srcAbs) => {
        const rel = relative(ctx.paths.designRoot, srcAbs).replace(/\\/g, '/');
        try {
          const row = extractCanvas(
            {
              designRoot: ctx.paths.designRoot,
              repoRoot: ctx.paths.repoRoot,
              groups: ctx.cfg.canvasGroups,
              defaultDs: null,
              designSystems: ctx.cfg.designSystems ?? [],
            },
            rel
          );
          if (row.parse !== 'ok') return null;
          if (!row.dynamic) return { ids: row.artboards.map((a) => a.id), complete: true };
          const live = projectIndex.canvas(rel);
          return live?.artboardsFrom === 'runtime'
            ? { ids: [...row.artboards, ...live.artboards].map((a) => a.id), complete: true }
            : { ids: row.artboards.map((a) => a.id), complete: false };
        } catch {
          return null;
        }
      },
      write: async (file, nextText, baseText) => {
        await api.writeCanvasMetaText(file, nextText, baseText);
      },
    },
    // S8.1 — ExportSpec v2: the estimate route, and the v2 half of /_api/export(-jobs) below
    export: exportV2Deps,
    // S11.6 — GET /_api/canvas-source + /_api/canvas-errors (routes/canvas-source.ts): main origin
    // only, `export` on the canvas (Can view refused), a canvas-only session its grants only.
    canvasSource: {
      designRoot: ctx.paths.designRoot,
      designRel: ctx.paths.designRel,
      historicalSource: (repoRel, ref) => historicalCanvasSource(ctx, repoRel, ref),
      // A GET of project source is CORS-readable once a rebound page shares this origin.
      trustedHost: (req) => isTrustedRequestHost(req),
    },
    // S5.10 — attachments + folder consent (routes/chat-attach.ts). Main origin only.
    chatAttach: {
      designRoot: ctx.paths.designRoot,
      projectRoot: ctx.paths.repoRoot,
      saveAsset: (stream) => api.saveAssetFromStream(stream),
    },
    // S6.0b — POST|GET /_api/cloud/move (routes/cloud-move.ts): main origin only, on the attach lane.
    cloudMove: {
      designRoot: ctx.paths.designRoot,
      projectName: () => ctx.cfg.name ?? null,
      localFormat: () => asFormat(ctx.cfg.formatVersion),
      cloud: cloudApi,
    },
    // S6.15 — POST /_api/help/add-guides (routes/help-guides.ts): main origin only, Can edit and up.
    helpGuides: { uiDir: () => join(ctx.paths.designRoot, ctx.cfg.newCanvasDir || 'ui') },
    // S9.20b — GET /_api/cloud/plan (routes/cloud-plan.ts): main origin only, the device token.
    cloudPlan: { cloud: cloudApi },
    // S11.14 — GET /_api/connections/hub (routes/connections.ts): main origin only, the hub credential.
    connections: { designRoot: ctx.paths.designRoot },
    hubSignin: {
      linkedHubUrl: () => ctx.cfg.linkedHub?.url,
      restartSync: () => ctx.syncControl?.restart(),
    },
    // 2.1.1 — POST /_api/hub/link-folder (routes/hub-link-folder.ts): main origin, window only, on the attach lane.
    hubLinkFolder: {
      designRoot: ctx.paths.designRoot,
      repoRoot: ctx.paths.repoRoot,
      canvasGroups: () => ctx.cfg.canvasGroups,
      localFormat: () => asFormat(ctx.cfg.formatVersion),
      attachStored: (url) => cloudApi.attachStored(url),
    },
  }).map(guardTableRoute);
  // p8-a1-claims — outside the gates: a write that names an AI chat answers inside its run's claim
  // (in place, so every consumer of the table — the mount, the local gate — sees the same specs)
  tableSpecs.splice(0, tableSpecs.length, ...tableSpecs.map((s) => claimingTableRoute(s, runs)));
  const laneRoutes = mountRoutes(tableSpecs);
  // V2-2.17 — the project index (contract V2-1.17): built now, updated per fs event, persisted
  // in the machine cache (~/.maude/index/v1, outside the project). Cells write none.
  const projectIndex = createIndexService({
    root: ctx.paths.repoRoot,
    designRel: ctx.paths.designRel,
    context: () => ({
      designRoot: ctx.paths.designRoot,
      repoRoot: ctx.paths.repoRoot,
      groups: ctx.cfg.canvasGroups,
      defaultDs: ctx.cfg.defaultDesignSystem || ctx.cfg.designSystems?.[0]?.name || null,
      designSystems: ctx.cfg.designSystems ?? [],
      componentDir: ctx.cfg.newComponentDir,
    }),
    project: () => ({
      name: ctx.cfg.name ?? ctx.projectLabel,
      label: ctx.projectLabel ?? null,
      formatVersion: projectFormat(ctx).value,
      linkedHub: ctx.cfg.linkedHub ? { url: ctx.cfg.linkedHub.url } : null,
      managed: isWorkspaceMode(),
    }),
    persist: !isWorkspaceMode(),
    // S10.5 — host the ds-usage index (lazy; persisted on a desktop, memory-only in a cell)
    dsUsage: { persist: !isWorkspaceMode() },
    // S8.12 — "Not used" reads the retained versions through the sync runtime Version history reads; null (no home
    // answers yet) leaves the verdict at 'checking', never at "not used"
    history: () => historySourceFromRuntime(ctx.syncControl?.current?.(), ctx.paths.designRel),
  });
  // S8.12 — server.ts attaches the sync runtime after this runs; the history scan starts when a home answers
  kickWhenReady({
    ready: () => !!ctx.syncControl?.current?.(),
    kick: () => projectIndex.startHistoryScan(),
  });
  ctx.bus.on('fs:any', (rel: string) => {
    projectIndex.update([rel]);
  });
  ctx.bus.on('config-updated', () => projectIndex.rebuild());
  // V2-8.5 r7 — the first Design system board reads the persisted usage file: build it soon after boot
  warmDsUsage(projectIndex.dsUsage(), () => (ctx.cfg.designSystems?.length ?? 0) > 0);
  projectIndex.on('changed', (e) => ctx.bus.emit('index-changed', e));
  // S8.11 — a version recorded after the history scan joins the asset index ("Not used" counts it).
  feedVersionsToIndex({
    control: () => ctx.syncControl?.current?.(),
    designRel: ctx.paths.designRel,
    index: projectIndex,
    on: (e, fn) => ctx.bus.on(e, fn),
  });
  // V2-2.17 — the thumbnail service (contract V2-1.17 §5.8): renders only on the read-only capture
  // origin (R1), pictures in the machine cache next to the index, served below on the main origin
  // only (R4). Cells render nothing (R7). At boot only the missing/stale covers render (below).
  const thumbs = createThumbService({
    pid: pidOf(ctx.paths.repoRoot),
    designRoot: ctx.paths.designRoot,
    index: projectIndex,
    freshDepsHash: (rel) => {
      try {
        return extractCanvas(
          {
            designRoot: ctx.paths.designRoot,
            repoRoot: ctx.paths.repoRoot,
            groups: ctx.cfg.canvasGroups,
            defaultDs: null,
            designSystems: ctx.cfg.designSystems ?? [],
          },
          rel
        ).depsHash;
      } catch {
        return null;
      }
    },
    config: () => ({
      theme: ctx.cfg.themeDefault,
      tokensCssRel: ctx.cfg.designSystems?.[0]?.tokensCssRel ?? ctx.cfg.tokensCssRel,
    }),
    serverOrigin: () => ctx.mainOrigin?.split(' ')[0],
    captureOrigin: () => ctx.captureOrigin,
    enabled: !isWorkspaceMode(),
    exportBusy: () => exportJobs.list().some((j) => j.status === 'running'),
    readVersion: async (rel, at) => {
      const repoRel = relative(ctx.paths.repoRoot, join(ctx.paths.designRoot, rel)).replace(
        /\\/g,
        '/'
      );
      if ('sha' in at) return gitShowFile(ctx.paths.repoRoot, at.sha, repoRel);
      return (
        (await ctx.syncControl
          ?.current?.()
          ?.acceptedVersion?.(repoRel, at.rev)
          .catch(() => null)) ?? null
      );
    },
    // S1.11 — the version's own CSS / meta, from the reader the historical build overlays it from.
    readVersionLane: (rel, lane, at) => {
      const repoRel = relative(ctx.paths.repoRoot, join(ctx.paths.designRoot, rel)).replace(
        /\\/g,
        '/'
      );
      return laneAtRef(
        versionReaders(ctx),
        repoRel,
        'sha' in at ? at.sha : `r${at.rev}`,
        lane,
        'sha' in at ? 'git' : 'accepted'
      );
    },
    onReady: (key) => ctx.bus.emit('thumb-ready', { key }),
  });
  // P8 — the index is built: queue background covers for the canvases whose cover is missing or
  // stale (Home has no renderer, so a project opened before v2 kept grey covers). Nothing to do =
  // no renderer started. After the first paint has settled; the bun test preload opts out
  // (MAUDE_NO_BOOT_COVERS=1) so a test server does not start a Chromium of its own.
  if (process.env.MAUDE_NO_BOOT_COVERS !== '1')
    void thumbs.bootCovers({ delayMs: BOOT_COVERS_DELAY_MS }).catch(() => {});
  // S8.20 — search in pictures (describe/, contract V2-1.17 §5.9): opt-in per person on this Mac, never in a cell (A5).
  // The picture that goes is the Assets tile the renderer made; the describer is S12.13's asset-describer agent (describe/claude.ts via envDescriber; the stub under MAUDE_DESCRIBE_STUB=1).
  describeSvc = isWorkspaceMode()
    ? null
    : createDescribeService({
        designRoot: ctx.paths.designRoot,
        pid: pidOf(ctx.paths.repoRoot),
        rows: () => projectIndex.assetsAnswer().assets,
        describer: envDescriber,
        prepare: async (row) => {
          const t = await thumbs.assetTile(row.rel, 'card');
          return t.status === 'ready' ? thumbs.read(t.key) : null;
        },
        auto: true,
      });
  projectIndex.on('changed', () => describeSvc?.poke());
  ctx.bus.on('thumb-ready', () => describeSvc?.poke());
  describeSvc?.poke();

  /** What a read-only session may still write: the module allowlist plus what
   *  the lane tables declare (`readOnly: 'allowed'`). */
  const readOnlyAllowed = {
    exact: new Set<string>([...READ_ONLY_ALLOWED_WRITES, ...laneRoutes.readOnlyAllowed.exact]),
    patterns: [...READ_ONLY_ALLOWED_WRITE_PATTERNS, ...laneRoutes.readOnlyAllowed.patterns],
  };

  // The client's config (see the '/_config' route below for the gate in front of it).
  // S9.10 (V2-1.16 L8) — a canvas-only session gets no canvas groups, only the DS its
  // canvases render with, no new-canvas dir and no hub link (`filterConfig`); U7 identity.
  const configJson = (req: Request, body: Record<string, unknown>) =>
    Response.json(filterConfig(body, visOf(req), ctx.cfg.designSystems ?? []));
  const configResponse = (req: Request) =>
    configJson(req, {
      ...ctx.cfg,
      // a project with no design system: the default path names a stylesheet that is not there, and every canvas
      // asked for it (a 403 in the console each time)
      tokensCssRel:
        ctx.cfg.designSystems?.length ||
        !ctx.cfg.tokensCssRel ||
        existsSync(join(ctx.paths.designRoot, ctx.cfg.tokensCssRel))
          ? ctx.cfg.tokensCssRel
          : '',
      canvasOrigin: ctx.canvasOrigin,
      // V2-1.12 §5.6 — readOnly is the role OR the format gate
      // (projectReadOnly covers both); the client shows WHY, and
      // `formatGate` drives the banner. Named one by one: the client
      // projection names every computed field (config-projection.test.ts).
      readOnly: projectReadOnly(req),
      formatVersion: projectFormat(ctx).value,
      formatGate: gateNow(),
      readOnlyReason: roleReadOnly(req) ? 'role' : gateNow() ? 'format' : null,
      // rc.1 finding 1 (Michal A) — 'missing': the role floor came from a hub record without a role (a 1.x
      // `link --token`), so the format callout offers Sign in, not Ask the owner. This Mac's own record only.
      roleSource:
        roleReadOnly(req) && !isWorkspaceMode() && ctx.cfg.linkedHub?.url
          ? linkRoleSource(ctx.cfg.linkedHub.url)
          : null,
      // p8-update-to-accepted — how this project saves (DDR-241) as its sync last heard from the
      // hub: 'accepted' | 'legacy'; null when nothing syncs (solo). A hint for the Update project
      // offer only — the migrator's dry run asks the hub itself before anything is offered.
      saveMode: saveModeOf(ctx.syncControl?.current?.()),
      // S9.22b — may this session comment (reply, resolve) on the project? The SERVER's answer from
      // the session's access, never the client's: Can comment and up. A canvas-only session answers
      // like a missing one (project-level `comment` needs a project role); the op door still judges
      // every op on its own canvas (hidden ≠ refused). The client turns it into the canvas URL's `cm=1`.
      canComment: accessOf(req).can('comment', null),
      // p8-e2e-rolefix — WHO this session is, as the server resolved it: the project role (null = a
      // canvas-only session) and its canvas grants. The shell's access word ("Can view" / "Can comment")
      // and the mode switch's caps read it; before it a desktop sent no role at all (only a cloud tab's
      // `cloud.role`), so every read-only desktop session — a Can view invitee included — read "Can
      // comment". The session's own claim, main origin only; the gates above stay the lock.
      access: accessView(accessOf(req)),
      // gate-b-c4 — the key this session's shell mints each frame's capability with
      // (client/frame-cap.js). Only while a canvas origin exists (the split on): with it off the
      // canvas runs on this origin and there is no frame to scope. MAIN ORIGIN ONLY — `/_config`
      // is in neither canvas allowlist, so canvas code never sees it.
      ...(ctx.canvasOrigin && frameKeyOf(req)
        ? { frameKey: (frameKeyOf(req) as Buffer).toString('base64url') }
        : {}),
      // DDR-247 — the apps allowed to frame this studio for `?embed=1`. The
      // embed view posts its status ONLY to a parent on this list, never to
      // '*'. Public already: the same origins ride in the page's CSP header.
      ...(ctx.embedOrigins?.length ? { embedOrigins: ctx.embedOrigins } : {}),
      // WHICH RELEASE THIS IS. `/_config` reaches the browser in cloud mode,
      // so the bar for adding a field here is "would I publish it" — and a
      // version is the git tag, which is public. Nothing else rides along.
      //
      // Resolved through `resolveMaudeVersion`, the same function the What's
      // New feed uses: one answer, so the chip in the status bar and the feed
      // can never name different versions.
      version: resolveMaudeVersion(),
      // feature-cloud-export-render-workers — which export lane this server
      // holds (`local` | `remote` | `none`). The client gates the export
      // dialogs on it so a cell without a render service says WHY a format
      // is unavailable instead of firing a request the proxy 404s.
      exportLane: resolveRenderLane(),
      // V2-3.4 — WHICH account profile this server runs as (shell/profile.ts): set per tab by
      // the desktop shell, validated + sanitized; absent env ⇒ { id: 'default' }.
      profile: resolveProfile(),
      // Cloud Phase 27 (DDR-209) — the capability that opens the cookieless
      // canvas origin, minted per session by the proxy. Absent on a desktop,
      // where the canvas origin is loopback and needs none. `canvasUrl()`
      // appends it exactly the way it already appends `readOnly`, which is
      // what keeps this a FLAG on the shared client rather than a fork of it.
      ...(req.headers.get('x-maude-canvas-token')
        ? { canvasToken: req.headers.get('x-maude-canvas-token') }
        : {}),
      // Cloud Phase 27 C2/C4 — the ONE cloud-only input the shared client
      // takes. Its presence says "you are in a browser tab, on somebody
      // else's machine", which is what lets the client state the agent's
      // absence and offer a way back to the dashboard. A flag, not a fork:
      // every other difference between the three shells stays zero.
      ...(isWorkspaceMode()
        ? {
            cloud: {
              // PRESENCE IS THE SWITCH — never a default. `HUB_DASHBOARD_URL`
              // is written only by the managed fleet (cli/lib/cell-plan.mjs);
              // a self-hosted `maude hub workspace` never sets it and has no
              // multi-project dashboard to return to. Defaulting it to the
              // SaaS put a `← Dashboard` link in every self-hoster's menubar
              // that walked them off their own deployment onto cloud.maude.sh
              // — a dead end for an account most of them do not have. Same
              // rule the hub landing already keeps (server.mjs `isPlatform`)
              // and the auth pages already keep (browser-auth.mjs): no URL,
              // no link. Absent, not null, so the client's own check is the
              // single one — exactly like `canvasToken` two fields down.
              ...(process.env.HUB_DASHBOARD_URL
                ? { dashboardUrl: process.env.HUB_DASHBOARD_URL }
                : {}),
              // F19 — this project's own dashboard page, when the cell knows its id.
              ...(projectDashboardUrl() ? { projectUrl: projectDashboardUrl() } : {}),
              projectName: process.env.MAUDE_PROJECT_NAME ?? ctx.cfg.name ?? null,
              // WHO the tab is signed in as, and WHAT that makes them —
              // per REQUEST, from the proxy's injected headers, never from
              // this process's environment (one cell serves an owner and a
              // viewer at the same time).
              //
              // The owner who could not edit his own project could not see
              // why: the stamp said VIEW ONLY and nothing on screen said
              // which account that verdict was about. Naming the account and
              // the role turns "this is broken" into "I am signed in as the
              // wrong person", which is a thing someone can act on — and the
              // sign-out beside it is how they act on it.
              user: req.headers.get('x-maude-user') || null,
              role: req.headers.get('x-maude-role') || null,
            },
          }
        : {}),
    });

  // The LEGACY route literal (V2-2.5): every key here predates the table. A NEW route is a
  // `routes/<area>.ts` spec (routes/index.ts), not a new key — so work packages never edit the
  // same switch. Merged with the table's exact paths into `routes` below.
  const legacyRoutes = {
    '/_health': () =>
      Response.json({
        ok: true,
        app: 'design',
        project: ctx.cfg.name,
        // WHICH TREE THIS PROCESS IS ACTUALLY SERVING — Cloud Phase 27 D5.
        //
        // A supervisor that only asks "did something answer" cannot tell a
        // studio serving the tenant's checkout from one serving whatever was
        // left in the working directory, and "boots, looks fine, serves the
        // wrong root" is exactly the mistake `studioLaunch` warns about one
        // process up. A tag is not an identity; a hash is.
        //
        // The HASH and not the path: this route is on the canvas origin's
        // allowlist, so the tenant's own untrusted code can read it, and a
        // server filesystem path is not something it should learn. The
        // supervisor hashes its own expected root and compares.
        rootId: rootIdentity(ctx.paths.repoRoot),
        // V2-1.11 §5.6 — the app↔plugin↔CLI handshake: the design plugin's session-start hook
        // compares its bundled actions.manifest.json with these. Public data (action ids, tiers).
        manifestVersion: actionsManifestVersion(),
        version: resolveMaudeVersion(),
        pid: process.pid,
        // Cloud Phase 26 Stage 4 — the build sandbox's own counters, so the
        // €3/cell model finally has figures instead of a prediction. Counts and
        // durations ONLY: never a canvas name, never a path, and never the text
        // of a rejected import specifier (that specifier is tenant-authored
        // content — the operational fact is that a rejection happened, not what
        // it said).
        //
        // On `/_health`, which the untrusted canvas origin may read, and that
        // is deliberate: every figure here is about the reader's OWN cell, so
        // it discloses nothing across a tenant boundary. Inventing a privileged
        // route would have meant inventing an auth path for the supervisor's
        // loopback probe, for data the tenant already has.
        //
        // Michal 2026-10-21 (S8.5b M2): `renderSeconds` (+ `renderJobs`, `renderSecondsSince`) is the seconds this tenant's export jobs
        // spent rendering on the cloud lane since the studio booted, with the boot time beside it
        // so a restart reads as a reset. Additive. Counts and durations only.
        render: { ...buildStats(), ...renderSecondsStats() },
      }),

    '/_active': () => Response.json(inspect().state),

    // Phase 31 (DDR-123) — ACP chat readiness. Cheap, side-effect-free probe
    // (is the adapter present + is `claude` on PATH); no subprocess spawned.
    // MAIN-ORIGIN ONLY — absent from CANVAS_SAFE_API + startCanvasServer routes,
    // so the untrusted canvas iframe is 403'd. The native shell reads this to
    // decide between the enabled panel and the not-connected explainer.
    // Explicit CSRF + DNS-rebind gate added alongside DDR-166: this route's
    // `claudePath` field can now reveal a Maude-auto-installed binary's exact
    // path, and this file's other ACP-adjacent routes all double-gate —
    // security-review finding that this one had none at all, pre-existing
    // but newly worth closing given what this diff makes it able to reveal.
    '/_api/acp/status': async (req: Request) => {
      if (!sameOriginRead(req)) return new Response('cross-origin rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const availability = await probeAcpAvailabilityAuthed();
      aiConnectedFact.note(availability.available); // S5.18: the panel's answer is the queue's answer
      return Response.json(availability, {
        headers: { 'Cache-Control': 'no-store' },
      });
    },

    // DDR-128 — first-open AI-editing readiness. Read-only probe of the AI-editing
    // dependency chain (claude CLI · maude CLI · maude marketplace + plugins in the
    // paired Claude Code · optional agent-browser) with per-item remediation; it
    // installs/mutates nothing. MAIN-ORIGIN ONLY — absent from CANVAS_SAFE_API +
    // startCanvasServer routes, so the untrusted canvas iframe is 403'd. The probe
    // can shell out (login-shell fallback), so a cross-origin Origin-reject also
    // fronts it — a drive-by page can't fire the loopback endpoint to spawn-storm
    // the dev-server (DDR-128 hardening). The onboarding readiness card + the
    // ChatPanel not-connected explainer + the Help-menu modal read this.
    '/_api/preflight': async (req: Request) => {
      if (!sameOriginWrite(req)) return new Response('cross-origin rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      return Response.json(await probeReadiness(), { headers: { 'Cache-Control': 'no-store' } });
    },

    // DDR-166 plan, Phase 2 (T6) — design-setup readiness (project ✓ / design
    // system ✓ / first canvas ✓ / brand assets ✓), distinct from the AI-editing
    // dependency probe above. Read-only, cheap (a few existsSync/readdir calls
    // scoped to designRoot) — same double gate as every other privileged
    // read here even though it can't shell out, for consistency with the rest
    // of this file's onboarding-surface routes. The quick-setup checklist
    // (SetupChecklist.jsx) polls this.
    '/_api/setup-readiness': async (req: Request) => {
      if (!sameOriginWrite(req)) return new Response('cross-origin rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      return Response.json(await probeSetupReadiness(ctx), {
        headers: { 'Cache-Control': 'no-store' },
      });
    },

    // DDR-166 T0c (Addendum 2) — install Claude Code from Maude by running the
    // exact official one-liner once, ephemerally (no persistent Maude-managed
    // cache — that design was rejected on security review; see
    // installClaudeCli()'s own doc comment for the fix). MAIN-ORIGIN ONLY,
    // same CSRF + DNS-rebind double gate as every other privileged route.
    '/_api/claude/install': (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      // Fire-and-forget — the install can run past Bun's default 10s idle
      // timeout on a slow network, so this returns as soon as the spawn is
      // confirmed started; the panel polls /_api/claude/install-status for
      // the result, the same shape /_api/claude/signin-status already uses.
      const result = startInstall();
      return Response.json(result, {
        status: result.ok ? 200 : 409,
        headers: { 'Cache-Control': 'no-store' },
      });
    },
    // GET route with a real subprocess side effect downstream (signin-status
    // spawns `claude auth status`) — sameOriginWrite alone doesn't gate a GET
    // (browsers don't reliably stamp Origin on a simple cross-origin GET,
    // per this file's own sameOriginRead doc comment, written for exactly
    // this class of route after a prior ethical-hacker finding on
    // audio-search). Security-review finding against the first cut of these
    // two routes, which used the wrong guard.
    '/_api/claude/install-status': (req: Request) => {
      if (!sameOriginRead(req)) return new Response('cross-origin rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      return Response.json(getInstallState(), { headers: { 'Cache-Control': 'no-store' } });
    },

    // DDR-166 T0d — sign in to Claude from Maude, driving the user's OWN `claude`
    // CLI through its own `auth login`/`auth status` subcommands (never Maude's
    // own OAuth, never a token Maude holds). MAIN-ORIGIN ONLY — absent from
    // CANVAS_SAFE_API + startCanvasServer routes, same CSRF + DNS-rebind double
    // gate as every other privileged POST route (DDR-088). Zero new Tauri
    // commands (Decision 0) — this lives in the same Bun process as bridge.ts/
    // env.ts, so it reuses the literal scrubAgentEnv/resolveClaudePath the chat
    // spawn already uses.
    '/_api/claude/signin': (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const result = startSignin();
      return Response.json(result, {
        status: result.ok ? 200 : 409,
        headers: { 'Cache-Control': 'no-store' },
      });
    },
    '/_api/claude/signin-cancel': (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      cancelSignin();
      return Response.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
    },
    // Read-only poll target — the panel calls this (or /_api/preflight, which
    // folds the same status in) on an interval while a sign-in is in flight.
    // Narrowed fields only (never email/orgId/orgName — see login-state.ts).
    '/_api/claude/signin-status': async (req: Request) => {
      if (!sameOriginRead(req)) return new Response('cross-origin rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const status = await getClaudeAuthStatus();
      return Response.json(
        { ...status, inFlight: isSigninInFlight() },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    },

    // Phase 31 (DDR-123) — `/design:chat` focus hook. `maude design chat-open`
    // POSTs here; we emit a bus event the shell turns into "open the Assistant
    // panel" (app.jsx, native-only). MAIN-ORIGIN ONLY (off the canvas allowlist).
    '/_api/acp/focus': (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      // CSRF parity with the other POST routes — the loopback `maude design
      // chat-open` driver omits Origin (allowed); a browser drive-by can't forge it.
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      ctx.bus.emit('acp-focus', {});
      return Response.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
    },

    // Addendum Task 9 — "is a chat mid-turn right now?", asked by
    // RepoBranchSwitcher.jsx before any of its three `window.location.reload()`
    // call sites. A `git checkout` moves the worktree under a running agent
    // (read on `draft-a`, written back after the checkout to `main` — a silent
    // cross-branch clobber that `_history/`, being per-canvas-slug with no
    // branch awareness, cannot undo), so this gates a confirm rather than
    // reloading silently. MAIN-ORIGIN ONLY, read-only, no chat CONTENT — just
    // how many are busy, so it says nothing the canvas origin could want.
    '/_api/acp/running': (req: Request) => {
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const running = runningChats();
      return Response.json(
        { running: running.length, chats: running },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    },

    // feature-acp-turn-notifications Task 3 — the native shell's poller reads
    // this to decide whether to fire an OS notification for a NON-visible
    // project (Decision C). A sibling of `/_api/acp/running` above rather than
    // an extension of it — that route stays exactly as-is because the reaper's
    // `has_running_chat` (sidecar.rs) already depends on its `{running,chats}`
    // shape and has no reason to grow one. MAIN-ORIGIN ONLY, same gate, and —
    // load-bearing (Decision D) — NEVER a chat title, message text, or any
    // transcript content: just chat ids (opaque, already exposed by `running`
    // above) and a three-value state. Anyone adding a field here should ask
    // what it would look like rendered on a lock screen.
    '/_api/acp/activity': (req: Request) => {
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      return Response.json(activitySnapshot(), { headers: { 'Cache-Control': 'no-store' } });
    },

    // Phase 31 — repo-level chat list + history (for the chat switcher +
    // hydration). MAIN-ORIGIN ONLY. Read-only; ids are sanitized before disk.
    // S5.7: `?trashed=1` is the trash's own list (S1's Trash panel provider); `?group=canvas`
    // answers `{ groups: [{ canvas, chats }] }` instead of the flat array. No query = the
    // flat, newest-first array every existing consumer reads.
    '/_api/acp/chats': (req: Request) => {
      const q = new URL(req.url).searchParams;
      const chats = listChats(ctx.paths.designRoot, { trashed: q.get('trashed') === '1' });
      return Response.json(
        q.get('group') === 'canvas' ? { groups: groupChatsByCanvas(chats) } : chats,
        {
          headers: { 'Cache-Control': 'no-store' },
        }
      );
    },
    '/_api/acp/chat': async (req: Request) => {
      const id = (new URL(req.url).searchParams.get('id') ?? '')
        .replace(/[^a-z0-9_-]/gi, '')
        .slice(0, 64);
      if (req.method === 'DELETE') {
        // V2-2.8 S2 — the same CSRF + loopback gate as PATCH below. Ungated, a
        // blind cross-site DELETE (or a DNS-rebound page) erased a transcript.
        if (!sameOriginWrite(req))
          return new Response('cross-origin write rejected', { status: 403 });
        if (!isTrustedRequestHost(req))
          return new Response('local request required (DNS-rebinding guard)', { status: 403 });
        const removed = id ? deleteChat(ctx.paths.designRoot, id) : false;
        return Response.json({ ok: removed }, { headers: { 'Cache-Control': 'no-store' } });
      }
      // Task C5 — Rename / Archive from the chat switcher's overflow menu.
      // Same CSRF + loopback gate as every other privileged write route
      // (DDR-088); id is already sanitized/contained above.
      if (req.method === 'PATCH') {
        if (!sameOriginWrite(req))
          return new Response('cross-origin write rejected', { status: 403 });
        if (!isTrustedRequestHost(req))
          return new Response('local request required (DNS-rebinding guard)', { status: 403 });
        if (!id) return new Response('missing id', { status: 400 });
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid JSON body', { status: 400 });
        }
        if (!body || typeof body !== 'object') return new Response('invalid body', { status: 400 });
        const b = body as { title?: unknown; archived?: unknown };
        const patch: { title?: string | null; archived?: boolean } = {};
        if ('title' in b) {
          if (b.title === null) patch.title = null;
          else if (typeof b.title === 'string') patch.title = b.title;
          else return new Response('title must be a string or null', { status: 400 });
        }
        if ('archived' in b) {
          if (typeof b.archived !== 'boolean')
            return new Response('archived must be a boolean', { status: 400 });
          patch.archived = b.archived;
        }
        const meta = writeChatMeta(ctx.paths.designRoot, id, patch);
        return Response.json(meta, { headers: { 'Cache-Control': 'no-store' } });
      }
      if (!id) return Response.json([], { headers: { 'Cache-Control': 'no-store' } });
      // Addendum Task 8 — the re-attach seam. Read the sequence marker BEFORE
      // the messages: a line appended between the two reads then shows up in
      // neither, and the client's `attach` will replay it. Reading it after
      // would risk the opposite (a line counted but not returned), which the
      // client would silently drop as "already hydrated" — a hole in the feed.
      // Shipped as a header rather than a body field so the response SHAPE
      // stays the plain message array every existing consumer expects.
      const seq = chatTranscriptSeq(ctx.paths.designRoot, id);
      return Response.json(readChatMessages(ctx.paths.designRoot, id), {
        headers: { 'Cache-Control': 'no-store', 'X-Maude-Chat-Seq': String(seq) },
      });
    },

    // Phase 31 follow-up — persist an image pasted straight into the ACP composer
    // (a clipboard screenshot has no path), returning an absolute path the chip
    // expands to so Claude can Read it. MAIN-ORIGIN ONLY: sameOriginWrite CSRF gate
    // on POST + deliberately absent from CANVAS_SAFE_API + startCanvasServer routes,
    // so the untrusted canvas iframe is 403'd. The disk caps live in
    // api.saveChatAttachment (magic-byte sniff / ASSET_MAX_BYTES / content-
    // addressed name / session write budget).
    //
    // GET ?name=<sha8>.<ext> serves the pasted image back to the chat feed
    // (thumbnail + lightbox). The name is regex-allowlisted in
    // api.resolveChatAttachment — content-addressed, never a caller path, so
    // traversal-proof by construction; content-addressed ⇒ immutable cache. No
    // CSRF gate on GET (sameOriginWrite is the POST/CSRF boundary) — the
    // main-origin posture above is what keeps the canvas origin out.
    '/_api/acp/attachment': async (req: Request) => {
      if (req.method === 'GET') {
        const name = new URL(req.url).searchParams.get('name');
        const abs = await api.resolveChatAttachment(name);
        if (!abs) return new Response('Not found', { status: 404 });
        return serveFile(abs, {
          'Cache-Control': 'public, max-age=31536000, immutable',
          // Uploaded bytes on the privileged main origin — never let the browser
          // MIME-sniff a polyglot into a richer type (mirrors the DDR-088 static
          // lane; the sniff/allowlist on write is the primary gate).
          'X-Content-Type-Options': 'nosniff',
        });
      }
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const declared = Number(req.headers.get('content-length') || '0');
      if (Number.isFinite(declared) && declared > ASSET_MAX_BYTES) {
        return Response.json(
          {
            ok: false,
            error: `attachment exceeds the ${Math.round(ASSET_MAX_BYTES / (1024 * 1024))} MB cap`,
          },
          { status: 413, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await req.arrayBuffer());
      } catch {
        return new Response('could not read request body', { status: 400 });
      }
      const result = await api.saveChatAttachment(bytes);
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status ?? 400, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { path: result.path },
        { status: 201, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    // Phase 9 Task 8 — offline-mode banner poll fallback. The linked-mode sync
    // runtime writes `_sync.json`; browser tabs also get live pushes over the
    // WS ('sync:status'). Returns `{ linked: false }` in solo mode.
    '/_sync-status': (req: Request) => {
      // S9.11 (V2-1.16 L16) — `project` class: sync trouble names every canvas's slug.
      if (accessOf(req).canvasOnly) return notInScopeResponse();
      const file = join(ctx.paths.designRoot, '_sync.json');
      if (!existsSync(file)) {
        return Response.json({ linked: false }, { headers: { 'Cache-Control': 'no-store' } });
      }
      try {
        const status = JSON.parse(readFileSync(file, 'utf8'));
        // The sync runtime lives in THIS process and stamps every payload it
        // writes. A file older than the process is a previous session's last
        // word — "offline" against a hub that may no longer be linked at all —
        // and showing it as the current state greeted the designer with
        // "Working offline" before anything had been tried.
        if (!(Number(status?.updatedAt) >= PROCESS_STARTED_AT)) {
          return Response.json({ linked: false }, { headers: { 'Cache-Control': 'no-store' } });
        }
        // S11.11 — the last Resync, while it runs and for a while after (sync/resync-trace.ts)
        const resync = resyncTrace.view();
        return Response.json(resync ? { ...status, resync } : status, {
          headers: { 'Cache-Control': 'no-store' },
        });
      } catch {
        return Response.json({ linked: false }, { headers: { 'Cache-Control': 'no-store' } });
      }
    },

    // `readOnly` is COMPUTED, not stored in cfg: it comes from the role the
    // workspace vouched for at sign-in (Cloud Phase 25 C2), so the client
    // knows before it draws anything. It decides what the UI OFFERS and is
    // never what stops a write — the cell enforces that (Phase 25 C1),
    // whatever a patched client believes.
    // Phase 4 gate security review (D1 / EH-P4-1): the same double gate as the /_api/* reads. The
    // config names the project, its hub link and workspace, the canvas origin and port and the
    // build — recon a DNS-rebound page must not read. The cell vouches with x-maude-role.
    '/_config': (req: Request) =>
      !sameOriginRead(req)
        ? new Response('cross-origin rejected', { status: 403 })
        : !isTrustedRequestHost(req)
          ? new Response('local request required (DNS-rebinding guard)', { status: 403 })
          : configResponse(req),

    // What's New feed (DDR-A) — read-only product-update list surfaced in the
    // Maude UI chrome. Main-origin only by omission from the canvas-origin
    // allowlist below (the untrusted canvas iframe never needs it).
    '/_api/whats-new': () =>
      Response.json(loadWhatsNew(), { headers: { 'Cache-Control': 'no-store' } }),

    // feature-bug-report-button — the scrubbed diagnostic bundle the Report-a-Bug
    // dialog previews for consent. PRIVILEGED (logs could reveal paths pre-scrub;
    // the scrubber runs here, server-side): MAIN-ORIGIN ONLY — absent from
    // CANVAS_SAFE_API + startCanvasServer routes — plus the same double gate as
    // /_api/acp/status (a drive-by page must not read logs via DNS rebinding).
    // V2-2.9 (T23) — local diagnostics: every source's status + recent lines (JSON) and the
    // "Copy diagnostic report" text. PRIVILEGED like /_api/debug-bundle: main-origin only (absent
    // from CANVAS_SAFE_API + startCanvasServer routes, DDR-088) + the DNS-rebinding guard.
    '/_api/diagnostics': (req: Request) => {
      if (!sameOriginRead(req)) return new Response('cross-origin rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      // V2-4.7b — Diagnostics › Advanced › Project folder (a copy-value row). This Mac's own path
      // (it names the user), so it rides here behind the rebinding guard and never on /_config
      // (unguarded); a cloud tab (somebody else's machine) never gets it (Phase 4 gate review D1).
      return Response.json(
        { ...diagnostics(), ...(!isWorkspaceMode() ? { projectFolder: ctx.paths.repoRoot } : {}) },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    },
    '/_api/diagnostics/report': (req: Request) => {
      if (!sameOriginRead(req)) return new Response('cross-origin rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const text = report({
        maude: resolveMaudeVersion(),
        platform: `${process.platform}-${process.arch}`,
        project: ctx.cfg.name ?? '',
      });
      return new Response(text, {
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    },

    // V2-2.17 — the project index: the snapshot (`?since=<seq>` answers {unchanged} when
    // current) or a search (`?q=`). Main origin only (absent from both canvas allowlists,
    // DDR-088) + the DNS-rebinding guard; cells will filter by V2-1.16 `sees` (S9).
    '/_api/index': (req: Request) => {
      if (!sameOriginRead(req)) return new Response('cross-origin rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const url = new URL(req.url);
      const q = url.searchParams.get('q');
      // S9.10 (V2-1.16 L8/L9) — a canvas-only session's index is its canvases only: counts,
      // stamp and seq derived from them (U5). Identity for a project role (U7).
      const vis = visOf(req);
      // S8.12 — the Assets tab's read: rows, usage, the history scan state (index/assets-response.ts)
      if (url.searchParams.get('part') === 'assets') return assetsResponse(projectIndex, vis);
      if (q !== null)
        return Response.json(filterIndexSearch(projectIndex.search(q, { limit: 200 }), vis), {
          headers: { 'Cache-Control': 'no-store' },
        });
      const snap = filterIndexSnapshot(projectIndex.snapshot(), vis);
      const since = Number(url.searchParams.get('since'));
      if (Number.isFinite(since) && since > 0 && since === snap.writer.seq)
        return Response.json({ unchanged: true, seq: snap.writer.seq });
      return Response.json(snap, { headers: { 'Cache-Control': 'no-store' } });
    },

    // V2-2.17 — raise on-screen picture keys to `visible` (§5.3). Main origin only; answers
    // nothing about any key (L14). GET /_api/thumb/<key> is dynamic: see handleFallthrough.
    '/_api/thumbs/want': (req: Request) => {
      if (!sameOriginWrite(req)) return new Response('cross-origin rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      return wantResponse(thumbs, req);
    },

    '/_api/debug-bundle': (req: Request) => {
      if (!sameOriginRead(req)) return new Response('cross-origin rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      return Response.json(
        buildDebugBundle({
          maudeVersion: resolveMaudeVersion(),
          projectName: ctx.cfg.name ?? null,
          activeCanvas: (inspect().state as { active?: string | null }).active ?? null,
          repoRoot: ctx.paths.repoRoot,
        }),
        { headers: { 'Cache-Control': 'no-store' } }
      );
    },

    // feature-bug-report-button — capture the STUDIO SHELL (menubar, sidebar,
    // status bar, toasts) as a PNG. `/_api/export` can only ever render a canvas
    // headlessly, so Maude's own chrome — where most reported UI bugs actually
    // live — has never been capturable from inside the app. This shells out to
    // the same `screenshot.sh` spine every `/design:*` capture uses, in its
    // `--shell` mode, so it inherits engine resolution (the desktop bundle's
    // agent-browser via MAUDE_AGENT_BROWSER, DDR-144), one-time browser
    // provisioning, and the playwright fallback.
    //
    // The capture is a SEPARATE headless session, not a mirror of the user's
    // window: it reproduces the app's chrome and the active canvas, but not
    // transient state (an open dropdown, a stuck spinner). That's why the
    // dialog keeps the manual attach/paste lane alongside this.
    //
    // PRIVILEGED: main-origin only + double gate — it spawns a process and
    // renders the project, so the untrusted canvas origin must never reach it
    // (absent from CANVAS_SAFE_API + startCanvasServer routes, per DDR-088).
    '/_api/shell-shot': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req)) return new Response('cross-origin rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      // Target the very server handling this request — no _server.json read, so
      // a stale/absent state file can't point the capture at another instance.
      const port = new URL(req.url).port;
      if (!/^\d+$/.test(port)) {
        return Response.json({ error: 'no port on the request URL' }, { status: 500 });
      }
      // Which canvas to open is the CLIENT's call, always sent explicitly —
      // `null` means "open nothing". The server's `_active.json` is global and
      // sticky (it outlives every closed tab and any session may write it), so
      // resolving it here would photograph a canvas the reporter never had open.
      const body = await readJson<{ canvas?: unknown }>(req);
      const canvas = typeof body?.canvas === 'string' ? body.canvas : '';
      const out = join(ctx.paths.designRoot, '_reports', `shell-${Date.now()}.png`);
      // A key-required server (sec-loopback-bearer §7) answers the shell page only to a caller with
      // its key: the capture gets a one-time launch link minted in-process, through a 0600 file in
      // the server's private link folder (shell/key-file.ts `serverLinkDir`, which the AI chat's Read
      // is denied; screenshot.sh takes only a file from there) — never argv, which `ps` shows to every
      // process of this user.
      let linkFile: string | null = null;
      let target: string[] = ['--port', port];
      if (apiKeyRequired()) {
        linkFile = writeLinkFile(
          `http://localhost:${port}/?maude-launch=${mintLaunchToken(bootApiKey(), undefined, 'helper')}`
        );
        if (!linkFile)
          return Response.json(
            { error: 'shell capture failed: could not write its link' },
            { status: 502 }
          );
        target = ['--url-file', linkFile];
      }
      try {
        const proc = Bun.spawn(
          [
            'bash',
            join(BIN_DIR, 'screenshot.sh'),
            '--shell',
            ...target,
            '--out',
            out,
            '--root',
            ctx.paths.repoRoot,
            '--canvas',
            canvas,
          ],
          { stdout: 'ignore', stderr: 'pipe' }
        );
        // Booting a browser, loading the studio, opening the active canvas and
        // painting it runs well past a default fetch timeout on a cold cache;
        // the dialog shows a pending row meanwhile. Kill rather than hang.
        const timer = setTimeout(() => proc.kill(), 60_000);
        const code = await proc.exited;
        clearTimeout(timer);
        if (code !== 0 || !existsSync(out)) {
          const why = (await new Response(proc.stderr).text())
            .trim()
            .split('\n')
            .slice(-3)
            .join(' ');
          return Response.json({ error: `shell capture failed: ${why}` }, { status: 502 });
        }
        const png = await Bun.file(out).arrayBuffer();
        // The PNG is handed to the client and never needed again — leaving it on
        // disk would quietly grow `_reports/` on every dialog open.
        try {
          unlinkSync(out);
        } catch {
          /* already gone — nothing to clean up */
        }
        return new Response(png, {
          headers: { 'content-type': 'image/png', 'Cache-Control': 'no-store' },
        });
      } catch (e) {
        return Response.json({ error: `shell capture failed: ${String(e)}` }, { status: 502 });
      } finally {
        if (linkFile) rmSync(linkFile, { force: true });
      }
    },

    // feature-bug-report-button — submit proxy. The client never talks to
    // cloud.maude.sh directly (no CORS surface to open, and the endpoint can be
    // overridden for self-hosters/tests via MAUDE_REPORT_URL). Forwards the
    // multipart body verbatim; the cloud route owns validation + quota.
    // PRIVILEGED: main-origin only + double gate (it triggers outbound network).
    '/_api/report': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req)) return new Response('cross-origin rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const endpoint = process.env.MAUDE_REPORT_URL || 'https://cloud.maude.sh/report';
      try {
        // `globalThis.fetch` — NOT bare `fetch`: this module declares its own
        // `async function fetch(req: Request)` (the server fall-through handler)
        // in the same scope, which shadows the global. A bare call re-entered the
        // fall-through with a URL string, so `new URL(req.url)` threw
        // `"undefined" cannot be parsed as a URL` and every report died with a
        // plain-text HTTP 500 without ever leaving the machine.
        const upstream = await globalThis.fetch(endpoint, {
          method: 'POST',
          body: await req.formData(),
          signal: AbortSignal.timeout(30_000),
        });
        const body = await upstream.text();
        return new Response(body, {
          status: upstream.status,
          headers: { 'content-type': 'application/json', 'Cache-Control': 'no-store' },
        });
      } catch {
        // Unreachable/timeout — the client falls back to the local bundle path.
        return Response.json({ error: 'report service unreachable' }, { status: 502 });
      }
    },

    // feature-bug-report-button — offline/declined fallback: persist the bundle
    // locally under `<designRoot>/_reports/<ts>/` (gitignored runtime state,
    // DDR-115 taxonomy) so the user can attach it to a hand-filed issue.
    // PRIVILEGED: main-origin only + double gate (filesystem write).
    '/_api/report-fallback': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req)) return new Response('cross-origin rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{ report?: unknown; screenshots?: unknown }>(req);
      if (!body || typeof body.report !== 'object' || body.report === null) {
        return new Response('body must include { report }', { status: 400 });
      }
      const shots = Array.isArray(body.screenshots) ? body.screenshots.slice(0, 3) : [];
      const dir = join(ctx.paths.designRoot, '_reports', String(Date.now()));
      await Bun.write(join(dir, 'report.json'), JSON.stringify(body.report, null, 2));
      let n = 0;
      for (const shot of shots) {
        if (typeof shot !== 'string') continue;
        const m = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(shot);
        if (!m || m[2].length > 7_000_000) continue; // ~5 MB decoded cap
        n += 1;
        await Bun.write(
          join(dir, `screenshot-${n}.${m[1] === 'png' ? 'png' : 'jpg'}`),
          Buffer.from(m[2], 'base64')
        );
      }
      return Response.json(
        { dir: relative(ctx.paths.repoRoot, dir), screenshots: n },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    },

    // V2-2.8 S7 — the proxy-vouched role decides whether the Runtime group
    // (other members' session files) is listed; a desktop has no role.
    '/_index-data': async (req: Request) =>
      Response.json(
        await api.buildIndexData({
          role: isWorkspaceMode() ? req.headers.get('x-maude-role') : null,
          fresh: new URL(req.url).searchParams.get('fresh') === '1',
          // #207 (list speed) — the tree loader takes the bare listing on a first open ever
          partial: new URL(req.url).searchParams.get('partial') === '1',
        }),
        { headers: { 'Cache-Control': 'no-store' } }
      ),

    '/_system-data': async (req: Request) => {
      // DDR-048 — `?ds=<name>` scopes to one design system (per-DS tokens,
      // per-DS preview gallery). Omitted = legacy top-level scan for
      // backwards compat with single-DS projects.
      const dsName = new URL(req.url).searchParams.get('ds');
      const data = await api.buildSystemData(dsName);
      if (data === null) {
        return Response.json(
          { error: 'unknown design system', ds: dsName },
          { status: 404, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(data, { headers: { 'Cache-Control': 'no-store' } });
    },

    '/_comments-all': async () =>
      Response.json(await api.loadAllComments(), { headers: { 'Cache-Control': 'no-store' } }),

    '/_comments': async (req: Request) => {
      if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      const file = new URL(req.url).searchParams.get('file');
      if (!file) return new Response('file query param required', { status: 400 });
      const comments = await api.loadCommentsForFile(file);
      return Response.json({ file, comments }, { headers: { 'Cache-Control': 'no-store' } });
    },

    '/_api/canvas-meta': async (req: Request) => {
      // Phase 4 T5 — sibling `<canvas>.meta.json` read / merge.
      // GET ?file=<repo-relative-canvas-path>            → full meta or {}
      // PATCH (or POST) body { file, patch: {...} }      → shallow-merged meta
      const url = new URL(req.url);
      if (req.method === 'GET') {
        const file = url.searchParams.get('file');
        if (!file) return new Response('file query param required', { status: 400 });
        const meta = await api.loadCanvasMeta(file);
        return Response.json(meta ?? {}, { headers: { 'Cache-Control': 'no-store' } });
      }
      if (req.method === 'PATCH' || req.method === 'POST') {
        const body = await readJson<{ file?: string; patch?: Record<string, unknown> }>(req);
        if (!body || typeof body.file !== 'string' || !body.file) {
          return new Response('body must include { file, patch }', { status: 400 });
        }
        if (!body.patch || typeof body.patch !== 'object') {
          return new Response('body.patch must be an object', { status: 400 });
        }
        // Cloud Phase 25 C2 — this route is on READ_ONLY_ALLOWED_WRITES for its
        // VIEWPORT lane only (per-user camera, split into `_canvas-state/` by
        // the api layer — DDR-115). The layout lane mutates the versioned
        // `.meta.json`, so a read-only session is refused here, in-handler,
        // where the two lanes are distinguishable.
        //
        // S9.9 — the layout lane needs `edit` ON THE TARGET canvas (a canvas grant
        // counts, V2-1.7 G1), and a session without `edit` there may send ONLY the
        // per-user lanes: any other key is refused rather than ignored, so a
        // planted or stale client can never widen what this route writes.
        const target = toDesignRel(body.file, designRel);
        const access = accessOf(req);
        const editsTarget =
          !gateNow() &&
          (access.can('edit', null) || (target !== null && access.can('edit', target)));
        if (!editsTarget) {
          const keys = Object.keys(body.patch);
          if (keys.includes('layout') || keys.some((k) => !CANVAS_META_SESSION_LANES.has(k)))
            return readOnlyRefusalFor(req);
        }
        // S2.9b — the `annotations` rider: the move and the annotations riding with it as ONE
        // action. Needs `annotate` on the target as well as the layout lane's `edit`, and holds
        // the rider to the move delta on every origin (routes/canvas-meta-rider.ts).
        const rider = (body as { annotations?: unknown }).annotations;
        if (rider !== undefined) {
          const annotates =
            access.can('annotate', null) || (target !== null && access.can('annotate', target));
          if (!editsTarget || !annotates) return readOnlyRefusalFor(req);
          return riderPatch(
            { api, control: () => ctx.syncControl?.current?.() ?? null },
            { file: body.file, patch: body.patch, annotations: rider }
          );
        }
        const next = await api.patchCanvasMeta(body.file, body.patch);
        if (!next) return new Response('Not found or rejected', { status: 404 });
        return Response.json(next, { headers: { 'Cache-Control': 'no-store' } });
      }
      return new Response('Method not allowed', { status: 405 });
    },

    '/_api/photo-edit': async (req: Request) => {
      // feature-photo-editor (Stage C, Task 8) — non-destructive PhotoEdit sidecar.
      //   GET ?asset=<sha8 | assets/<sha8>.<ext>>  → stored PhotoEdit or {}
      //   PUT/POST ?asset=<...> body { …PhotoEdit } → validated + persisted
      // CANVAS-SAFE (listed in BOTH CANVAS_SAFE_API below AND startCanvasServer's
      // `routes` map — Bun matches `routes` before `fetch`, so a one-list entry
      // 404s from the canvas iframe, the DDR-088 rollout bug). Reached from the
      // canvas origin by <PhotoLayer> (GET) and the headless bg-remove harness
      // (PUT), so NO sameOriginWrite (it would block the legit canvas origin);
      // the photo-store cap stack (sha8 validate + containment + validatePhotoEdit
      // + size cap) is the load-bearing mitigation. loopback-Host gates DNS-
      // rebinding on every method.
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const q = new URL(req.url).searchParams;
      const asset = q.get('asset');
      // S8.15 — `?edit=<edit8>` reads one use's edit; `?perUse=1` writes one (the server names it)
      const editName = q.get('edit');
      if (editName !== null && !EDIT8_RE.test(editName))
        return new Response('invalid edit name', { status: 400 });
      if (req.method === 'GET') {
        const edit = editName
          ? await photoStore.getPerUseEdit(asset, editName)
          : await photoStore.getPhotoEdit(asset);
        return Response.json(edit ?? {}, { headers: { 'Cache-Control': 'no-store' } });
      }
      if ((req.method === 'PUT' || req.method === 'POST') && q.get('perUse') === '1') {
        const body = await readJson<unknown>(req, PHOTO_EDIT_MAX_BYTES + 1024);
        if (body == null) return new Response('body required', { status: 400 });
        const r = await photoStore.savePerUseEdit(asset, body);
        return Response.json(r.ok ? { ok: true, path: r.path, edit: r.edit8, value: r.edit } : r, {
          status: r.ok ? 200 : r.status,
          headers: { 'Cache-Control': 'no-store' },
        });
      }
      if (req.method === 'PUT' || req.method === 'POST') {
        const body = await readJson<unknown>(req, PHOTO_EDIT_MAX_BYTES + 1024);
        if (body == null) return new Response('body required', { status: 400 });
        const result = await photoStore.savePhotoEdit(asset, body);
        if (!result.ok) {
          return Response.json(
            { ok: false, error: result.error },
            { status: result.status, headers: { 'Cache-Control': 'no-store' } }
          );
        }
        return Response.json(
          { ok: true, path: result.path, edit: result.edit },
          { headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return new Response('Method not allowed', { status: 405 });
    },

    '/_api/footage': async (req: Request) => {
      // feature-footage-analysis-director (Task 2) — FootageAnalysis + EDL sidecars.
      //   GET  ?asset=<sha8|assets/…>          → stored FootageAnalysis or {}
      //   GET  ?slug=<cut-slug>                → stored Edl or {}
      //   PUT/POST ?asset=<…> body {FootageAnalysis} → validated + persisted
      //   PUT/POST ?slug=<…>  body {Edl}             → validated + persisted
      // MAIN-ORIGIN ONLY (privileged — NOT in CANVAS_SAFE_API / startCanvasServer
      // routes): written by the footage-analyst / footage-director agents over
      // loopback, never the untrusted canvas iframe. A GET from the canvas origin
      // 403s at the gate (canvas-origin-gate.test.ts). loopback-Host gates
      // DNS-rebinding on every method; the footage-store cap stack (sha8/slug
      // validate + containment + validate{FootageAnalysis,Edl} + size cap) is the
      // load-bearing mitigation for the caller-derived write path.
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const params = new URL(req.url).searchParams;
      const asset = params.get('asset');
      const slug = params.get('slug');
      if (!asset && !slug) return new Response('asset or slug required', { status: 400 });
      const isEdl = !asset && !!slug;

      if (req.method === 'GET') {
        const data = isEdl
          ? await footageStore.getEdl(slug)
          : await footageStore.getAnalysis(asset);
        return Response.json(data ?? {}, { headers: { 'Cache-Control': 'no-store' } });
      }
      if (req.method === 'PUT' || req.method === 'POST') {
        const body = await readJson<unknown>(req, FOOTAGE_MAX_BYTES + 1024);
        if (body == null) return new Response('body required', { status: 400 });
        const result = isEdl
          ? await footageStore.saveEdl(slug, body)
          : await footageStore.saveAnalysis(asset, body);
        if (!result.ok) {
          return Response.json(
            { ok: false, error: result.error },
            { status: result.status, headers: { 'Cache-Control': 'no-store' } }
          );
        }
        // Spread FIRST: `result` carries its own `ok`, so the old ordering made
        // the literal dead. Same value either way (this branch is past the
        // `!result.ok` return), but the guarantee now reads as one.
        return Response.json({ ...result, ok: true }, { headers: { 'Cache-Control': 'no-store' } });
      }
      return new Response('Method not allowed', { status: 405 });
    },

    // '/_api/canvas-source' (DDR-148's Timeline read) moved to the route table in S11.6:
    // routes/canvas-source.ts — same `?file=` answer, now with the code view's fields and its
    // access rule (`export` on the canvas: Can view refused, a canvas-only session its grants).

    '/_api/git-committers': async (req: Request) => {
      // Phase 6 — feed for the @mention autocomplete in composer + reply box.
      // GET → top-20 committers on HEAD (`git shortlog -sne | head -20`)
      // already cached server-side for 60 s.
      if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      const committers = await api.gitCommitters();
      return Response.json({ committers }, { headers: { 'Cache-Control': 'no-store' } });
    },

    '/_api/git-user': async (req: Request) => {
      // Phase 8 — local `git config user.name` for the collab Awareness peer
      // identity. Color-hash derives from this; falls back to anonymous-<pid>
      // client-side when empty.
      if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      // Cloud Phase 27 — IN A CELL, `git config user.name` IS THE MACHINE.
      //
      // It is "Maude Workspace", the committer the autosave agent signs with
      // (sync/autocommit.ts), and it is the right answer for a commit and the
      // wrong one for a person: a member opened their project and the presence
      // chip introduced them as the server. The proxy already vouches who this
      // is per request, so in a cell that is who it is.
      const vouched = req.headers.get('x-maude-user');
      if (isWorkspaceMode() && vouched) {
        return Response.json({ name: vouched }, { headers: { 'Cache-Control': 'no-store' } });
      }
      // The name a new comment is stamped with (git user, else this Mac's account): the Comments panel's
      // Mine filter, the pin initials and presence all compare against it, so it must be ONE identity.
      const name = localAuthor(await api.gitCurrentUser());
      return Response.json({ name }, { headers: { 'Cache-Control': 'no-store' } });
    },

    // S5.3 — `/_api/ai` (GET, canvas-safe) and `/_api/ai/start|heartbeat|end` moved to
    // routes/ai.ts, on the run registry (the banner is derived from it). T2.5b: the three POSTs
    // answer 410 Gone (the design plugin's hooks own the run, `/_api/agent/run/begin`).

    '/_api/sync/offline': async (req: Request) => {
      // T19 — "Download everything for offline": every file of the project
      // now, instead of as the passes get to it.
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      const r = await ctx.syncControl?.current?.()?.prepareOffline?.();
      if (!r)
        return Response.json(
          { ok: false, error: 'This project has no files to download.' },
          { status: 409 }
        );
      return Response.json({ ok: true, ...r }, { headers: { 'Cache-Control': 'no-store' } });
    },

    '/_api/project/conflict': async (req: Request) => {
      // T28 — a held source conflict: GET the two sides, POST the decision.
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      const runtime = ctx.syncControl?.current?.();
      if (req.method === 'GET') {
        const file = new URL(req.url).searchParams.get('file') ?? '';
        const sides = runtime?.conflictVersions?.(file);
        if (!sides)
          return Response.json(
            { ok: false, error: 'No conflict on that canvas.' },
            { status: 404 }
          );
        return Response.json({ ok: true, ...sides }, { headers: { 'Cache-Control': 'no-store' } });
      }
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      const body = await readJson<{ file?: string; choice?: string }>(req);
      // S11.12 — Keep both: theirs becomes the canvas, mine a sibling "<name> this Mac" (sync/keep-both.ts).
      if (body?.file && body.choice === 'keep-both') {
        const kb = await keepBothConflict(body.file);
        if (kb.status === 'none')
          return Response.json(
            { ok: false, error: 'No conflict on that canvas.' },
            { status: 404 }
          );
        return Response.json(
          { ok: kb.status === 'kept-both', ...kb },
          {
            status: kb.status === 'kept-both' ? 200 : 409,
            headers: { 'Cache-Control': 'no-store' },
          }
        );
      }
      const choice = body?.choice === 'mine' ? 'mine' : body?.choice === 'theirs' ? 'theirs' : null;
      if (!body?.file || !choice)
        return Response.json({ ok: false, error: 'file and choice required' }, { status: 400 });
      const r = await runtime?.resolveConflict?.(body.file, choice);
      if (!r)
        return Response.json({ ok: false, error: 'No conflict on that canvas.' }, { status: 404 });
      return Response.json(
        { ok: r.status !== 'rejected', ...r },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/project/ai-action': async (req: Request) => {
      // T16 — the person's decision on an unfinished AI edit (held stage).
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      const body = await readJson<{ choice?: string; runId?: unknown }>(req);
      const choice =
        body?.choice === 'discard' ? 'discard' : body?.choice === 'publish' ? 'publish' : null;
      // S5.5b — the held card keeps or undoes ONE run; no id = every held run (v1).
      const runId =
        typeof body?.runId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(body.runId)
          ? body.runId
          : undefined;
      if (body?.runId !== undefined && !runId)
        return Response.json({ ok: false, error: 'runId is a run id' }, { status: 400 });
      if (!choice)
        return Response.json(
          { ok: false, error: 'choice must be publish or discard' },
          { status: 400 }
        );
      const r = await ctx.syncControl?.current?.()?.resolveAiAction?.(choice, runId);
      if (!r)
        return Response.json(
          { ok: false, error: 'There is no unfinished AI edit.' },
          { status: 409 }
        );
      if (r.status === 'accepted' && r.actionId) {
        void announceAction(
          {
            control: () => ctx.syncControl?.current?.() ?? null,
            emit: (e, p) => ctx.bus.emit(e, p),
          },
          r.actionId,
          r.touched ?? {}
        ).catch(() => {});
      }
      return Response.json(
        { ok: r.status !== 'rejected', ...r },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/annotations': async (req: Request) => {
      // DDR-242 — `<designRoot>/<slug>.annotations.json` read / whole-board write.
      // GET ?file=<repo-relative-canvas-path>     → canonical board JSON (empty board if absent)
      // PUT body { file, board | svg, writeId?, base? } → 204 on write, 4xx otherwise
      //   `board` is board JSON; `svg` (a v1 tab still open across an upgrade)
      //   is converted through the v1→v2 migration. The canvas's own edits go
      //   through /_api/annotations/ops, never a whole-board write.
      const url = new URL(req.url);
      if (req.method === 'GET') {
        const file = url.searchParams.get('file');
        if (!file) return new Response('file query param required', { status: 400 });
        const read = await api.readBoard(file);
        // An existing-but-unreadable board is NOT served as empty (review H2).
        if (!read.ok) return new Response(read.error, { status: 409 });
        const board = read.text ?? serializeBoard([]);
        return new Response(board, {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        });
      }
      if (req.method === 'PUT' || req.method === 'POST') {
        const body = await readJson<{
          file?: string;
          board?: unknown;
          svg?: unknown;
          writeId?: unknown;
          base?: unknown;
        }>(req, MAX_ANNOTATIONS_BYTES * 2 + 2048);
        if (!body || typeof body.file !== 'string' || !body.file) {
          return new Response('body must include { file, board }', { status: 400 });
        }
        const text = typeof body.board === 'string' ? body.board : body.svg;
        if (typeof text !== 'string') {
          return new Response('body.board must be a string', { status: 400 });
        }
        if (body.writeId !== undefined && !validAnnotationWriteId(body.writeId)) {
          return new Response('invalid annotation writeId', { status: 400 });
        }
        if (body.base !== undefined && typeof body.base !== 'string') {
          return new Response('body.base must be a string', { status: 400 });
        }
        const ok = await api.saveAnnotations(
          body.file,
          text,
          body.writeId as string | undefined,
          body.base as string | undefined
        );
        if (!ok) return new Response('rejected', { status: 400 });
        return new Response(null, { status: 204 });
      }
      return new Response('Method not allowed', { status: 405 });
    },

    // T-S4.5b — the handler lives in annotationOps (below) so the canvas listener mounts its
    // own variant (canvasRoutes): a `run:<id>` tag is main-origin only.
    '/_api/annotations/ops': (req: Request) => annotationOps(req, 'main'),

    '/_api/canvas': async (req: Request) => {
      // Phase 22 — create + soft-delete a canvas from the browser file tree.
      // POST   body { name, kind?: "brief-board", group? } → 201 { file, rel, slug }
      // DELETE ?file=<rel>                                 → 200 { rel, slug, trashed[] }
      // MAIN ORIGIN ONLY: this route is intentionally absent from
      // startCanvasServer's allowlist (DDR-054) — the untrusted canvas iframe
      // origin must never reach a file-write/-delete endpoint. Validation lives in
      // api.createCanvas / api.deleteCanvas (containment + group allowlist).
      // DDR-150 P4 Task 12 — this route creates/deletes source `.tsx` (the
      // video-comp assemble writes real comp source), so it's CSRF-gated like the
      // other source-write routes: a cross-origin top-level page is rejected (the
      // DDR-054 split only blocks the canvas iframe). No-Origin (curl/tests) + the
      // same-origin shell pass. Closes a pre-existing gap on create/delete.
      if (req.method === 'DELETE' || req.method === 'POST') {
        if (!sameOriginWrite(req))
          return new Response('cross-origin write rejected', { status: 403 });
        if (!isTrustedRequestHost(req))
          return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      }
      if (req.method === 'DELETE') {
        const file = new URL(req.url).searchParams.get('file');
        // p8-a1-claims (F17) — `maude design trash move` names its chat (X-Maude-Chat): the delete is that
        // chat's live run's, claimed BEFORE the file leaves, so the run publishes it and its undo restores it.
        const mine = runForCreate(req, runs);
        // p8-sec2-lows I1 — the claim must not outlive a delete that did not happen.
        let release: (() => void) | null = null;
        if (mine && typeof file === 'string' && /\.tsx$/i.test(file)) {
          const rel = file.replace(/^\/+/, '');
          const repoRel = rel.startsWith(`${ctx.paths.designRel}/`)
            ? rel
            : `${ctx.paths.designRel}/${rel}`;
          const control = ctx.syncControl?.current?.();
          control?.beginAiAction?.(`run:${mine.runId}`, mine.label, {
            runId: mine.runId,
            chatId: mine.chatId,
            claimOnly: true,
          });
          control?.claimAiDelete?.(mine.runId, repoRel);
          release = () => control?.unclaimAiDelete?.(mine.runId, repoRel);
        }
        let result: Awaited<ReturnType<typeof api.deleteCanvas>>;
        try {
          result = await api.deleteCanvas({ file });
        } catch (err) {
          release?.();
          throw err;
        }
        if (!result.ok) {
          release?.();
          return Response.json(
            { ok: false, error: result.error },
            { status: result.status, headers: { 'Cache-Control': 'no-store' } }
          );
        }
        return Response.json(
          {
            ok: true,
            rel: result.rel,
            slug: result.slug,
            trashed: result.trashed,
            trashDir: result.trashDir,
          },
          { status: 200, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      const body = await readJson<{
        name?: unknown;
        kind?: unknown;
        group?: unknown;
        clips?: unknown;
        fps?: unknown;
        width?: unknown;
        height?: unknown;
      }>(
        req,
        // DDR-150 P4 Task 12 — a video-comp assemble carries a clips[] array;
        // widen the read cap accordingly (still bounded well under abuse).
        64 * 1024
      );
      if (!body) return new Response('body required', { status: 400 });
      const duplicateOf = (body as { duplicateOf?: unknown }).duplicateOf;
      const result =
        duplicateOf !== undefined
          ? await api.duplicateCanvas({ file: duplicateOf })
          : await api.createCanvas(body);
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      // S12.16 — the AI chat creates through `maude design canvas-new`, which names its chat
      // (ai/create-claim.ts): the new canvas is that chat's live run's write, not an outside one.
      const mine = runForCreate(req, runs);
      if (mine) {
        claimCreatedCanvas(ctx.syncControl?.current?.(), {
          runId: mine.runId,
          chatId: mine.chatId,
          label: mine.label,
          repoRel: result.file,
          abs: join(ctx.paths.repoRoot, result.file),
        });
      }
      return Response.json(
        { ok: true, file: result.file, rel: result.rel, slug: result.slug },
        { status: 201, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    // feature-file-tree-drag-drop-folders (Task 5) — move/rename a canvas.
    // POST body { file, toDir } -> 200 { fromRel, toRel, fromSlug, toSlug, moved[] }
    // Same guard stack as /_api/canvas, copied verbatim: MAIN ORIGIN ONLY —
    // intentionally absent from BOTH startCanvasServer's allowlist and
    // CANVAS_SAFE_API (DDR-054/DDR-088) — the untrusted canvas iframe origin
    // must never reach a file-move endpoint. Validation lives in
    // api.moveCanvas (containment + non-DS-group allowlist + collision +
    // collab-pin guard).
    '/_api/fs-move': async (req: Request) => {
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      const body = await readJson<{ file?: unknown; toDir?: unknown; toName?: unknown }>(
        req,
        4 * 1024
      );
      if (!body) return new Response('body required', { status: 400 });
      const result = await api.moveCanvas(body);
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      // WHO moved this file. A move is the one file-tree op that can make a
      // canvas seem to vanish, and the receiving side's log only ever names the
      // retirement — never the request that caused it. The caller (browser
      // webview vs. a script) is the fact that separates "the sync runtime did
      // something" from "someone asked for this".
      // SCRUBBED, ALL THREE VALUES. The User-Agent is caller-controlled and this
      // line's whole job is answering "who moved this canvas" — an unscrubbed
      // one lets a caller forge a second, convincing `[fs-move]` line and defeat
      // the record at exactly its own purpose (ANSI/ESC survives even where a
      // header parser rejects CR/LF). `fromRel`/`toRel` are CONTAINED but not
      // renderable: `moveCanvas` checks traversal and group membership, never
      // control characters.
      console.log(
        `[fs-move] ${sanitizeForLog(result.fromRel)} → ${sanitizeForLog(result.toRel)} ` +
          `(ua=${sanitizeForLog(req.headers.get('user-agent') || 'none').slice(0, 60)})`
      );
      return Response.json(
        {
          ok: true,
          fromRel: result.fromRel,
          toRel: result.toRel,
          fromSlug: result.fromSlug,
          toSlug: result.toSlug,
          moved: result.moved,
        },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    // feature-file-tree-drag-drop-folders (Task 5) — create an empty folder.
    // POST body { parent?, name } -> 201 { dir }. Same guard stack, same
    // MAIN-ORIGIN-ONLY / dual-allowlist posture as /_api/fs-move above.
    '/_api/fs-mkdir': async (req: Request) => {
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      const body = await readJson<{ parent?: unknown; name?: unknown }>(req, 4 * 1024);
      if (!body) return new Response('body required', { status: 400 });
      const result = await api.createFolder(body);
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { ok: true, dir: result.dir },
        { status: 201, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    // ── Phase 27 (E2) — in-UI git layer. Save version / Publish / Get latest /
    // History / visual diff. All MAIN-ORIGIN ONLY (see gitApi comment above).
    // POST routes add the sameOriginWrite CSRF guard (cross-site forged POST);
    // the token-bearing publish/get-latest routes add a loopback Host check so a
    // request carrying a GitHub token can only originate on this machine.
    '/_api/git/status': async (req: Request) => {
      if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      // Local status only — fast, no network, no credentials. The remote
      // ahead/behind probe (the "Get latest" nudge) needs a token, which a GET
      // query string must NOT carry (it leaks via logs / Referer / history —
      // security review A3). That probe lands in phase-28 over the server-held
      // keychain token (server-side, never client-supplied), not here.
      const checkRemote = new URL(req.url).searchParams.get('remote') === '1';
      // S9.12 (V2-1.16 L6) — a canvas-only session's changed files are its visible ones.
      const status = await gitApi.status({ checkRemote });
      return gitJson({
        ...status,
        json: filterGitStatus(status.json, visOf(req), ctx.paths.designRel),
      });
    },

    '/_api/git/log': async (req: Request) => {
      if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      // Optional `?path=` scopes History to one canvas (phase-27.1). MAIN-ORIGIN
      // ONLY (this route is absent from CANVAS_SAFE_API) — the path is
      // containment-validated in the endpoint before it reaches git.
      const u = new URL(req.url).searchParams;
      // S9.10 (V2-1.16 L6, U4) — a canvas-only session's log runs over its own canvases'
      // files only (`?path=` is already scope-checked); subjects are rewritten from them and
      // the author's e-mail is dropped. A project role's log is unchanged (U7).
      const logPaths = canvasOnlyLogPaths(visOf(req), u.get('path'), ctx.paths.designRel);
      if (logPaths === null) return gitJson(await gitApi.log(u.get('limit'), u.get('path')));
      const limit = Math.min(Math.max(Math.floor(Number(u.get('limit')) || 30), 1), 200);
      const runs = await Promise.all(
        logPaths.map(async ({ repoRel, canvas }) => {
          const r = await gitApi.log(String(limit), repoRel);
          const entries = (
            r.json as { entries?: Parameters<typeof mergeCanvasOnlyLog>[0][0]['entries'] }
          ).entries;
          return { canvas, entries: r.status === 200 && Array.isArray(entries) ? entries : [] };
        })
      );
      return gitJson({ status: 200, json: { entries: mergeCanvasOnlyLog(runs, limit) } });
    },

    '/_api/git/diff': async (req: Request) => {
      if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      // S9.10 (V2-1.16 L6) — a diff is raw source: the export class. A canvas-only list
      // holds only the files its canvases own.
      const vis = visOf(req);
      if (diffRefusal(vis)) return readOnlyRefusalResponse();
      const sha = new URL(req.url).searchParams.get('sha');
      // S9.12b (U1) — a named sha whose own change touched nothing it may diff answers like
      // a missing one (no sha = the dirty set, which every session may ask for).
      if (
        !vis.full &&
        sha !== null &&
        sha !== 'HEAD' &&
        !diffShaVisible(await gitCommitFiles(ctx.paths.repoRoot, sha), vis, ctx.paths.designRel)
      )
        return gitJson({ status: 200, json: { entries: [] } });
      const result = await gitApi.diff(sha);
      if (vis.full || result.status !== 200) return gitJson(result);
      const entries = (result.json as { entries?: Array<{ file: string }> }).entries ?? [];
      return gitJson({
        ...result,
        json: { entries: filterGitDiff(entries, vis, ctx.paths.designRel) },
      });
    },

    // ── Phase 29 (E4) — drafts (branches). MAIN-ORIGIN ONLY (absent from
    // CANVAS_SAFE_API + startCanvasServer routes); branch + checkout are POST/CSRF-
    // gated source mutations. Switching a draft moves HEAD, which the git-lifecycle
    // watcher turns into a Yjs flush + reload (DDR-051) — no logic duplicated here.
    '/_api/git/branches': async (req: Request) => {
      if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      // S9.12 (V2-1.16 L6, U4) — draft names are free text: a canvas-only session lists none.
      const branches = await gitApi.branches();
      return gitJson({ ...branches, json: filterGitBranches(branches.json, visOf(req)) });
    },

    '/_api/git/branch': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<unknown>(req, 8 * 1024);
      return gitJson(await gitApi.createBranch(body));
    },

    '/_api/git/checkout': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const rewrite = refuseCheckoutRewrite(ctx.syncControl?.current?.()?.acceptedMode);
      if (rewrite) return rewrite;
      const body = await readJson<unknown>(req, 8 * 1024);
      return gitJson(await gitApi.checkout(body));
    },

    // "Add this draft to the Shared version" — merges + PUBLISHES, so it is token-
    // bearing: same main-origin + loopback gate as /_api/git/push.
    '/_api/git/fold': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('adding a draft requires a local request', { status: 403 });
      const rewrite = refuseCheckoutRewrite(ctx.syncControl?.current?.()?.acceptedMode);
      if (rewrite) return rewrite;
      const body = await readJson<unknown>(req, 8 * 1024);
      return gitJson(await gitApi.fold(body));
    },

    // "Refresh drafts" — token-bearing fetch (all remote heads) so a teammate's
    // new draft surfaces. Same main-origin + loopback gate as /_api/git/pull.
    '/_api/git/fetch': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('refresh requires a local request', { status: 403 });
      const body = await readJson<unknown>(req, 8 * 1024);
      return gitJson(await gitApi.fetchRemote(body));
    },

    '/_api/git/commit': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<unknown>(req, 256 * 1024);
      return gitJson(await gitApi.commit(body));
    },

    '/_api/git/discard': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const rewrite = refuseCheckoutRewrite(ctx.syncControl?.current?.()?.acceptedMode);
      if (rewrite) return rewrite;
      const body = await readJson<unknown>(req, 256 * 1024);
      return gitJson(await gitApi.discard(body));
    },

    '/_api/git/push': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      // Token-bearing: refuse anything not from a loopback Host (the server binds
      // 127.0.0.1, so this is belt-and-suspenders against a forwarded/rebound Host).
      if (!isTrustedRequestHost(req))
        return new Response('publish requires a local request', { status: 403 });
      const body = await readJson<unknown>(req, 8 * 1024);
      return gitJson(await gitApi.push(body));
    },

    '/_api/git/pull': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('get latest requires a local request', { status: 403 });
      const rewrite = refuseCheckoutRewrite(ctx.syncControl?.current?.()?.acceptedMode);
      if (rewrite) return rewrite;
      const body = await readJson<unknown>(req, 8 * 1024);
      return gitJson(await gitApi.pull(body));
    },

    // Finish a Get-latest merge that hit a conflict (DiffView "Keep mine/theirs/
    // both"). Token-bearing (server-held; resolve completes the two-parent merge
    // commit) → same main-origin + loopback gate as pull. MAIN-ORIGIN ONLY:
    // absent from CANVAS_SAFE_API + startCanvasServer routes (dual-allowlist).
    '/_api/git/resolve': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('resolve requires a local request', { status: 403 });
      const rewrite = refuseCheckoutRewrite(ctx.syncControl?.current?.()?.acceptedMode);
      if (rewrite) return rewrite;
      const body = await readJson<unknown>(req, 8 * 1024);
      return gitJson(await gitApi.resolve(body));
    },

    // ── Phase 28 (E3) — GitHub identity & remote. Sign-in/out + keychain live in
    // the Tauri shell (oauth.rs/keychain.rs commands); these endpoints use the
    // server-held token (loopback bridge → token.ts) for the REST calls. MAIN-ORIGIN
    // ONLY (absent from CANVAS_SAFE_API + startCanvasServer) and loopback-Host gated
    // since every one is token-bearing. (Sign-out is the `github_sign_out` Tauri
    // command — the dev-server can't touch the OS keychain — so there is no
    // DELETE /_api/github/identity here; see DDR-114.)
    '/_api/cloud/status': async (req: Request) => {
      if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      // isLoopbackHost is a DNS-rebind guard, not a CSRF guard: a cross-site
      // page can issue a no-cors GET at 127.0.0.1:<port>. These two GETs read
      // the cloud credential's identity and (for projects) make a Bearer call
      // whose 401 DELETES the stored credential — a confused deputy worth
      // closing (validate 2026-07-30, defender F6).
      if (!sameOriginRead(req)) return new Response('cross-origin rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      // S9.20b — carries the account's `plan` (cloud /api/home, cached; null when not answered)
      return gitJson(await cloudApi.statusWithPlan());
    },
    '/_api/cloud/signin/start': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      return gitJson(await cloudApi.signinStart());
    },
    '/_api/cloud/signin/poll': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      const body = (await req.json().catch(() => ({}))) as { deviceCode?: string };
      return gitJson(await cloudApi.signinPoll(String(body.deviceCode ?? '')));
    },
    '/_api/cloud/signout': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      return gitJson(cloudApi.signout());
    },
    // feature-cloud-managed-git-posture — the history the cell is actually
    // writing. MAIN-ORIGIN ONLY (absent from CANVAS_SAFE_API + startCanvasServer
    // routes, DDR-088): the request is proxied onward under the stored hub
    // credential, which is exactly the shape the untrusted canvas origin must
    // never reach. `sameOriginRead` is the CSRF guard, `isTrustedRequestHost`
    // the DNS-rebind one — both mandatory on a token-bearing route.
    //
    // A hub 401 here is a plain read failure. It must NOT take the
    // `/_api/cloud/status` path that deletes the stored credential (F6): a cell
    // restarting mid-renewal would otherwise silently unlink a working project
    // because History polled at the wrong second.
    '/_api/cloud/history': async (req: Request) => {
      if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginRead(req)) return new Response('cross-origin rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      const u = new URL(req.url).searchParams;
      return gitJson(await cloudApi.history(u.get('path'), u.get('limit')));
    },
    '/_api/cloud/projects': async (req: Request) => {
      if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginRead(req)) return new Response('cross-origin rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      return gitJson(await cloudApi.projects());
    },
    '/_api/cloud/attach': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      const body = (await req.json().catch(() => ({}))) as { project?: string };
      return gitJson(await cloudApi.attach(String(body.project ?? '')));
    },
    '/_api/cloud/attach/code': async (req: Request) => {
      // The maude:// lane (Phase 17): a one-time handoff code from a deep
      // link. Same gates as attach; the code is exchanged only against the
      // CONFIGURED cloud address, never one the link named.
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      const body = (await req.json().catch(() => ({}))) as { code?: string; project?: string };
      return gitJson(
        await cloudApi.attachCode(
          String(body.code ?? ''),
          typeof body.project === 'string' ? body.project : undefined
        )
      );
    },
    '/_api/cloud/detach': async (req: Request) => {
      // The in-app `maude design unlink` (fix 7, sync RCA 2026-08-10). Same
      // gates as attach; MAIN ORIGIN ONLY (absent from CANVAS_SAFE_API +
      // startCanvasServer routes — it rewrites config.json and drops a stored
      // credential).
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      return gitJson(await cloudApi.detach());
    },

    // ── Resync (feature-sync-resync-and-out-of-process-sweep) ───────────────
    // MAIN-ORIGIN ONLY: absent from BOTH CANVAS_SAFE_API and startCanvasServer's
    // `routes` map (DDR-088's two-allowlist rule). Canvas content is untrusted
    // (DDR-054) and must not be able to command the desktop to re-push a whole
    // project — a canvas that could would be an amplification primitive against
    // the person's own hub, and a way to spend their rate-limit budget.
    // ACCEPTED REVISIONS — `/_api/project/history` + `/_api/project/restore` are table routes
    // since S1.12b (routes/history.ts), judged per session with Version history's new routes.
    // `/_api/project/undo` + `/_api/project/undo-stack` are table routes since
    // S5.5 (routes/project-undo.ts): one id, several, or a whole chat.
    // feature-before-first-external-users Task 2 — the three user-facing sync
    // toggles (syncFiles / propagateDeletes / resolveFirstAnchor), so the
    // breaker remediation stops meaning "edit JSON by hand" (DDR-177: the
    // target user has no terminal). MAIN-ORIGIN ONLY: absent from BOTH
    // CANVAS_SAFE_API and startCanvasServer's `routes` map (DDR-088) —
    // untrusted canvas content must not be able to turn delete-propagation on
    // or resolve a first-anchor hold against the user.
    '/_api/sync/settings': async (req: Request) => {
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      if (req.method === 'GET') {
        return Response.json(
          { settings: readSyncSettings(ctx.paths.repoRoot) },
          { headers: { 'Cache-Control': 'no-store' } }
        );
      }
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req)) return syncRefusal('cross-origin', 'Settings must be changed');
      const body = await readJson<{
        syncFiles?: unknown;
        propagateDeletes?: unknown;
        resolveFirstAnchor?: unknown;
        addIgnoreFolder?: unknown;
        removeIgnoreFolder?: unknown;
      }>(req, 4 * 1024);
      const patch: Record<string, unknown> = {};
      // Issue #207 — Sync details › "Don't sync this folder" / "Sync it again": one folder at a time.
      for (const key of ['addIgnoreFolder', 'removeIgnoreFolder'] as const) {
        if (!(key in (body ?? {}))) continue;
        const v = body?.[key];
        if (typeof v !== 'string' || v.length === 0 || v.length > 1024)
          return new Response(`${key} must be a folder path`, { status: 400 });
        patch[key] = v;
      }
      if ('syncFiles' in (body ?? {})) {
        if (typeof body?.syncFiles !== 'boolean')
          return new Response('syncFiles must be a boolean', { status: 400 });
        patch.syncFiles = body.syncFiles;
      }
      if ('propagateDeletes' in (body ?? {})) {
        if (typeof body?.propagateDeletes !== 'boolean')
          return new Response('propagateDeletes must be a boolean', { status: 400 });
        patch.propagateDeletes = body.propagateDeletes;
      }
      if ('resolveFirstAnchor' in (body ?? {})) {
        if (!isFirstAnchorMode(body?.resolveFirstAnchor))
          return new Response('resolveFirstAnchor must be ask|keep-local|keep-cloud', {
            status: 400,
          });
        patch.resolveFirstAnchor = body.resolveFirstAnchor;
      }
      if (Object.keys(patch).length === 0)
        return new Response('nothing to change', { status: 400 });
      try {
        const settings = await writeSyncSettings(ctx.paths.repoRoot, patch);
        reloadConfig(ctx);
        // The toggles apply at sync boot, so a saved change asks the
        // supervisor for a restart — same refusal semantics as Resync: when a
        // cycle is already running the setting is SAVED and applies on the
        // next restart, and the response says which of the two happened.
        let applied = false;
        const control = ctx.syncControl;
        if (control && !control.busy?.()) {
          await control.restart();
          applied = true;
        }
        return Response.json(
          { ok: true, settings, applied },
          { headers: { 'Cache-Control': 'no-store' } }
        );
      } catch (err) {
        return gitJson({
          status: 400,
          json: {
            ok: false,
            detail: err instanceof Error ? err.message : 'settings write failed',
          },
        });
      }
    },

    // feature-before-first-external-users Task 2 — ownership (repo-owned vs
    // hub-owned) from the UI. `maude design adopt`/`detach` were CLI-only,
    // against DDR-177's own posture (the target user never opens a terminal),
    // and B11 flagged settleOwnership mutating `.gitignore`/index without
    // asking in non-TTY — here the dialog IS the asking: this route only ever
    // acts on an explicit user click. MAIN-ORIGIN ONLY, both allowlists absent
    // (it mutates `.gitignore` + the git index and can drop the hub link).
    //
    // Imports cli/lib/design-ownership.mjs DIRECTLY — deliberately not the
    // hubs-config.ts read-only-mirror pattern: these are MUTATIONS with safety
    // rules (narrow staging, refuse-on-malformed-gitignore, --cached only),
    // and two owners of that logic would drift exactly where drift is loss.
    // Both trees ship together (npm `files`, desktop resources), so the
    // relative import resolves in every install shape.
    '/_api/sync/ownership': async (req: Request) => {
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const linked = !!ctx.cfg.linkedHub?.url;
      if (req.method === 'GET') {
        const st = ownershipState(ctx.paths.repoRoot, { linked });
        return Response.json(
          {
            mode: st.mode,
            git: st.git,
            trackedCount: st.trackedCount,
            linked,
            hubUrl: ctx.cfg.linkedHub?.url ?? null,
            syncthingRoot: st.syncthingRoot ?? null,
            ...(st.stignoreLine ? { stignoreLine: st.stignoreLine } : {}),
          },
          { headers: { 'Cache-Control': 'no-store' } }
        );
      }
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req)) return syncRefusal('cross-origin', 'Ownership must be changed');
      const body = await readJson<{ action?: unknown }>(req, 4 * 1024);
      const action = body?.action;
      try {
        if (action === 'adopt') {
          // A → B: gitignore the design root, untrack (--cached — every byte
          // stays on disk). Only meaningful while linked: with no hub there
          // would be no owner left at all.
          if (!linked)
            return gitJson({
              status: 400,
              json: { ok: false, detail: 'Link a workspace first — adopt hands .design/ to it.' },
            });
          const res = adoptToHub(ctx.paths.repoRoot);
          if (res.action === 'refused-malformed')
            return gitJson({
              status: 409,
              json: {
                ok: false,
                detail:
                  '.gitignore carries an ownership block Maude did not write — fix it by hand, then retry.',
              },
            });
          return gitJson({ status: 200, json: { ok: true, ...res } });
        }
        if (action === 'detach') {
          // B → A: unlink (same path as the Cloud detach — credential dropped,
          // sync stopped NOW) and un-ignore so the person can commit again.
          // detachToRepo deliberately does NOT commit or `git add .design` —
          // what to commit and when stays theirs.
          const unlink = await cloudApi.detach();
          const res = detachToRepo(ctx.paths.repoRoot);
          if (res.action === 'refused-malformed')
            return gitJson({
              status: 409,
              json: {
                ok: false,
                detail:
                  'Unlinked, but .gitignore carries an ownership block Maude did not write — remove it by hand to finish.',
              },
            });
          return gitJson({
            status: 200,
            json: {
              ok: true,
              unlinked: (unlink.json as { detached?: boolean } | undefined)?.detached ?? false,
              ...res,
            },
          });
        }
        return new Response('action must be adopt|detach', { status: 400 });
      } catch (err) {
        return gitJson({
          status: 500,
          json: {
            ok: false,
            detail: err instanceof Error ? err.message : 'ownership change failed',
          },
        });
      }
    },

    // feature-before-first-external-users Task 3 (F-6) — `_trash/` becomes
    // discoverable, restorable and prunable. MAIN-ORIGIN ONLY, both DDR-088
    // allowlists absent: restore MOVES files into the live project and prune
    // DELETES quarantined copies — from the canvas origin either would let
    // untrusted content resurrect or destroy parked user work.
    '/_api/sync/trash': async (req: Request) => {
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      if (req.method === 'GET') {
        // S9.12b — a canvas-only session lists only the copies of canvases it sees.
        const entries = filterTrashListing(listTrash(ctx.paths.designRoot), visOf(req));
        const bytes = entries.reduce((n, e) => n + e.size, 0);
        return Response.json(
          // Cap the wire size; totals stay exact so the panel never lies.
          { entries: entries.slice(0, 500), total: entries.length, bytes },
          { headers: { 'Cache-Control': 'no-store' } }
        );
      }
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return syncRefusal('cross-origin', 'Trash actions must be started');
      const body = await readJson<{
        action?: unknown;
        trashRel?: unknown;
        olderThanDays?: unknown;
      }>(req, 8 * 1024);
      if (body?.action === 'restore') {
        if (typeof body.trashRel !== 'string')
          return new Response('trashRel must be a string', { status: 400 });
        const res = restoreFromTrash(ctx.paths.designRoot, body.trashRel);
        return gitJson({ status: res.ok ? 200 : 400, json: res });
      }
      if (body?.action === 'prune') {
        const days = body.olderThanDays === undefined ? 30 : Number(body.olderThanDays);
        // ≥ 1 day: a 0-day prune is "empty the trash", which deserves its own
        // deliberate gesture, not a slider slipped to zero.
        if (!Number.isFinite(days) || days < 1)
          return new Response('olderThanDays must be a number ≥ 1', { status: 400 });
        const res = pruneTrash(ctx.paths.designRoot, days);
        return gitJson({ status: 200, json: { ok: true, ...res } });
      }
      return new Response('action must be restore|prune', { status: 400 });
    },

    '/_api/sync/cancel-assets': async (req: Request) => {
      // Cancel is scoped to the ASSET SWEEP: killing a reconnect mid-handshake
      // is not a meaningful gesture, killing a multi-hundred-megabyte upload
      // is. Safe by construction — uploads are idempotent and the hub writes
      // temp-then-rename, so no half-written asset can survive this.
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req)) return syncRefusal('cross-origin', 'Cancelling must be started');
      if (!isTrustedRequestHost(req))
        return syncRefusal('untrusted-host', 'Cancelling must be started');
      const cancelled = ctx.syncControl?.current?.()?.cancelAssetSweep() ?? false;
      return gitJson({ status: 200, json: { ok: true, cancelled } });
    },

    '/_api/github/identity': async (req: Request) => {
      if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      return gitJson(await githubApi.identity());
    },

    '/_api/github/repos': async (req: Request) => {
      if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      return gitJson(await githubApi.repos());
    },

    '/_api/github/create-repo': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      const body = await readJson<unknown>(req, 8 * 1024);
      return gitJson(await githubApi.createRepo(body));
    },

    '/_api/github/invite': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      const body = await readJson<unknown>(req, 8 * 1024);
      return gitJson(await githubApi.invite(body));
    },

    '/_api/github/clone': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      const body = await readJson<unknown>(req, 8 * 1024);
      return gitJson(await githubApi.clone(body));
    },

    // ── Figma import (DDR-216 D2/D3) ────────────────────────────────────────
    // MAIN-ORIGIN ONLY: absent from BOTH CANVAS_SAFE_API and startCanvasServer's
    // `routes` map, so the untrusted canvas origin cannot reach them at all —
    // a canvas-reachable Figma route would be a token-exfiltration primitive AND
    // an SSRF primitive at once.
    //
    // Allowlist-omission alone proves the WRONG property, though: the main origin
    // is reachable from any website the user happens to visit while the server is
    // up. Without the two gates below, a CORS-simple POST from evil.example would
    // plant an attacker's PAT (`connect`) or spend the user's on an attacker-chosen
    // file key (`probe`) — opaque response, real side effect. So all three carry
    // `isTrustedRequestHost` + `sameOriginWrite` + a body cap, and `probe` counts
    // as a WRITE for gating purposes even though it stores nothing: it spends the
    // credential and reaches the network. (DDR-216 D3, Round-1 security finding.)
    '/_api/figma/status': async (req: Request) => {
      if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      // `sameOriginRead`, not just `sameOriginWrite`: this is a GET, and browsers
      // do NOT reliably stamp `Origin` on a simple cross-origin GET — so the
      // write-side guard cannot see this one coming. Without it, any page the
      // user visits can probe whether they have Figma connected (a small but
      // real cross-site state leak, and the same shape as the Task-2.5
      // audio-search F1 finding this helper was added for).
      if (!sameOriginRead(req)) return new Response('cross-origin read rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      return gitJson(figmaApi.status());
    },

    '/_api/figma/connect': async (req: Request) => {
      if (req.method !== 'POST' && req.method !== 'DELETE')
        return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      if (req.method === 'DELETE') return gitJson(figmaApi.disconnect());
      const body = await readJson<unknown>(req, 8 * 1024);
      return gitJson(figmaApi.connect(body));
    },

    '/_api/figma/probe': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      return gitJson(await figmaApi.probe());
    },

    // Runs an import. Same triple gate as the other three, and for the same
    // reasons — it spends the PAT, it reaches the network, and it writes into
    // the design root. The body is validated into a fixed {mode, url, dryRun}
    // shape; a caller never gets to choose an output path.
    '/_api/figma/import': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      const body = await readJson<unknown>(req, 8 * 1024);
      return gitJson(await figmaApi.runImport(body));
    },

    // `--explode` — one artboard, via the LOCAL Dev Mode MCP (DDR-219 D2).
    //
    // Same triple gate, and it needs it more than the others: this route reaches
    // an unauthenticated loopback service that reads whatever Figma document the
    // user has open, and then WRITES into the design root. A canvas-reachable
    // version of it would hand the untrusted iframe (DDR-054) a primitive that
    // reads the user's open design — so it is in NEITHER canvas allowlist, the
    // same standing rule DDR-088 sets for every privileged route, asserted in
    // `test/canvas-origin-gate.test.ts` and by the grep test in
    // `cli/lib/figma-codegen-reachability.test.mjs`.
    '/_api/figma/explode': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      const body = await readJson<unknown>(req, 8 * 1024);
      return gitJson(await figmaApi.explode(body));
    },

    '/_api/github/create-project': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      const body = await readJson<unknown>(req, 8 * 1024);
      return gitJson(await githubApi.createProject(body));
    },

    // Create a NEW *local-only* project: mkdir + git init + .design scaffold, NO
    // GitHub / no token (the "just local git, no remote" path). Same main-origin +
    // loopback + POST CSRF gate as create-project, and MAIN-ORIGIN ONLY — absent
    // from CANVAS_SAFE_API + startCanvasServer routes (dual-allowlist), so the
    // untrusted canvas iframe can't drive disk writes.
    '/_api/project/create-local': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      const body = await readJson<unknown>(req, 8 * 1024);
      return gitJson(await githubApi.createLocalProject(body));
    },

    // Scaffold a bootable .design/ into an existing folder (the "open a non-Maude
    // repo → set it up?" fallback). No token / no GitHub — local FS only, but still
    // main-origin + loopback gated (it writes to disk).
    '/_api/design/init': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      const body = await readJson<unknown>(req, 8 * 1024);
      return gitJson(await githubApi.initDesign(body));
    },

    // Phase 29 (E4) Door C — connect to a team hub: validate + probe + save the hub
    // credential to the global ~/.config/maude/hubs.json (sync/hub-link.ts). MAIN
    // ORIGIN ONLY (omitted from CANVAS_SAFE_API + startCanvasServer routes) + loopback
    // + POST CSRF, mirroring /_api/github/*. The lean in-app counterpart to the CLI
    // `maude design link`; the in-UI Connect is the explicit trust grant (DDR-054 F2).
    '/_api/hub/link': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      const body = await readJson<unknown>(req, 8 * 1024);
      return gitJson(await linkHub(body));
    },

    // MANAGED PROJECTS (T21/T22): open with the credential this computer holds (Maude Cloud, a
    // handoff code, or a team server the browser sign-in stored) and describe the project, so the
    // native shell can create its own copy. Main origin only. No email or password is accepted.
    '/_api/projects/prepare': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      // Issue #204: the desktop owns no team-server login — a body carrying an email or a password
      // (or the retired `hub` kind) is a plain 400 and is never forwarded anywhere.
      const parsed = parsePrepareBody(await readJson<unknown>(req, 8 * 1024));
      if (!parsed.ok)
        return Response.json(
          { ok: false, error: parsed.error, reason: parsed.reason },
          { status: parsed.status, headers: { 'Cache-Control': 'no-store' } }
        );
      const r = await prepareManagedProject(ctx, parsed.input);
      return Response.json(r, {
        status: r.ok ? 200 : r.status,
        headers: { 'Cache-Control': 'no-store' },
      });
    },

    // The DDR-054 trust model in plain words, for the panel that replaces
    // DDR-079's terminal banner (DDR-192 §6). Read-only and main-origin — the
    // operator name is not secret, but this is UI chrome the canvas has no use
    // for, and every route the canvas can reach is one more thing to reason about.
    '/_api/workspace/disclosure': async (req: Request) => {
      if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required', { status: 403 });
      const url = new URL(req.url);
      const linked = ctx.cfg.linkedHub?.url ?? null;
      const operator =
        url.searchParams.get('operator') || (linked ? new URL(linked).host : 'your team');
      return Response.json(
        {
          operator,
          workspace: linked,
          items: workspaceDisclosure({
            operator,
            aiAvailable: url.searchParams.get('ai') !== '0',
          }),
        },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/edit-css': async (req: Request) => {
      // Phase 12 (DDR-103) — single-property inline CSS edit. POST body
      // { canvas, id, property, value } → writes one key into the element's
      // inline `style={{}}` object via api.editCss → editAttribute. MAIN ORIGIN
      // ONLY: intentionally absent from CANVAS_SAFE_API + startCanvasServer's
      // route allowlist (DDR-054) — the untrusted canvas iframe origin must never
      // reach a source-write endpoint. The CSS-knob UI lives in the shell (main
      // origin) and calls it directly.
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{
        canvas?: unknown;
        id?: unknown;
        property?: unknown;
        value?: unknown;
        reset?: unknown;
        idIndex?: unknown;
        expected?: unknown;
      }>(req, 8 * 1024);
      if (!body) return new Response('body required', { status: 400 });
      // S5.4 / S2.18 — a live AI run's element is AI's until it's done: 409 held-by-ai.
      const held = heldByAiRefusal(runs, ctx.paths.designRel, body.canvas, body.id);
      if (held) return held;
      const result = await api.editCss(body);
      if (!result.ok) {
        return Response.json(
          {
            ok: false,
            error: result.error,
            ...(result.conflict ? { conflict: true } : {}),
            // p8-lock-reasons — a locked target answers the edit-op's 409 shape (code + message)
            ...(result.code ? { code: result.code, message: result.error } : {}),
          },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        {
          ok: true,
          delta: result.delta,
          ...('previous' in result ? { previous: result.previous } : {}),
        },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/edit-text': async (req: Request) => {
      // Phase 12 (DDR-103) — inline element text-content edit. POST body
      // { canvas, id, text } → overwrites the element's single JSXText child
      // (JSX-escaped) via api.editText → editText. Same MAIN-ORIGIN-ONLY trust
      // boundary as /_api/edit-css + /_api/canvas. The inline contenteditable
      // editor reaches it via the dgn:* bus → shell relay (never the iframe).
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{
        canvas?: unknown;
        id?: unknown;
        text?: unknown;
        occurrence?: unknown;
        before?: unknown;
      }>(req, 16 * 1024);
      if (!body) return new Response('body required', { status: 400 });
      // S5.4 / S2.18 — a live AI run's element is AI's until it's done: 409 held-by-ai.
      const held = heldByAiRefusal(runs, ctx.paths.designRel, body.canvas, body.id);
      if (held) return held;
      const result = await api.editText(body);
      if (!result.ok) {
        return Response.json(
          {
            ok: false,
            error: result.error,
            // p8-lock-reasons — a locked target answers the edit-op's 409 shape (code + message)
            ...(result.code ? { code: result.code, message: result.error } : {}),
          },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { ok: true, delta: result.delta },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/edit-attr': async (req: Request) => {
      // Phase 12.2 (DDR-104) — the CSS panel's "custom HTML attribute" escape
      // hatch. POST body { canvas, id, attr, value } → writes a plain JSX
      // attribute (data-*, aria-*, role, …) via api.editAttr → editAttribute's
      // non-`style.` path. Same MAIN-ORIGIN-ONLY trust boundary as
      // /_api/edit-css + /_api/edit-text (absent from CANVAS_SAFE_API +
      // startCanvasServer's route map; the untrusted iframe can never reach it).
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{
        canvas?: unknown;
        id?: unknown;
        attr?: unknown;
        value?: unknown;
        reset?: unknown;
        expected?: unknown;
      }>(req, 8 * 1024);
      if (!body) return new Response('body required', { status: 400 });
      // S5.4 / S2.18 — a live AI run's element is AI's until it's done: 409 held-by-ai.
      const held = heldByAiRefusal(runs, ctx.paths.designRel, body.canvas, body.id);
      if (held) return held;
      const result = await api.editAttr(body);
      if (!result.ok) {
        return Response.json(
          {
            ok: false,
            error: result.error,
            ...(result.conflict ? { conflict: true } : {}),
            // p8-lock-reasons — a locked target answers the edit-op's 409 shape (code + message)
            ...(result.code ? { code: result.code, message: result.error } : {}),
          },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        {
          ok: true,
          delta: result.delta,
          seq: result.seq,
          ...('previous' in result ? { previous: result.previous } : {}),
        },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/reorder': async (req: Request) => {
      // Phase 12.1 (DDR-138) — node-move reorder. POST body
      // { canvas, id, refId, position } → moves the element with data-cd-id `id`
      // to `position` ('before'|'after'|'inside-start'|'inside-end') relative to
      // `refId` (reparent-capable) via api.reorder → moveElement. Snapshots the
      // pre-move source for /design:rollback. Same MAIN-ORIGIN-ONLY trust boundary
      // as /_api/edit-css + /_api/edit-text + /_api/edit-attr: intentionally absent
      // from CANVAS_SAFE_API + startCanvasServer's route allowlist (DDR-054) — the
      // untrusted canvas iframe requests a reorder over the dgn:* bus and the shell
      // (main origin) performs this privileged write.
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{
        canvas?: unknown;
        id?: unknown;
        refId?: unknown;
        position?: unknown;
        idIndex?: unknown;
        refIndex?: unknown;
      }>(req, 8 * 1024);
      if (!body) return new Response('body required', { status: 400 });
      const result = await api.reorder(body);
      if (!result.ok) {
        return Response.json(
          {
            ok: false,
            error: result.error,
            // p8-lock-reasons — a locked target answers the edit-op's 409 shape (code + message)
            ...(result.code ? { code: result.code, message: result.error } : {}),
          },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        {
          ok: true,
          delta: result.delta,
          movedId: result.movedId,
          semanticId: result.semanticId,
          seq: result.seq,
        },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/retime-sequence': async (req: Request) => {
      // DDR-148 — Timeline drag-to-retime. POST { canvas, index, durationInFrames?,
      // from? } → rewrites the index-th sequence's timing (const-preferring so a
      // derived total updates too). Same MAIN-ORIGIN-ONLY trust boundary as
      // /_api/reorder + /_api/edit-css (absent from CANVAS_SAFE_API +
      // startCanvasServer routes, DDR-054) — the source write is privileged; the
      // untrusted canvas iframe can only request it over the dgn:* bus.
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{
        canvas?: unknown;
        stableId?: unknown;
        artboardId?: unknown;
        contentHash?: unknown;
        index?: unknown;
        durationInFrames?: unknown;
        from?: unknown;
      }>(req, 8 * 1024);
      if (!body) return new Response('body required', { status: 400 });
      const result = await api.retimeSequenceOp(body);
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { ok: true, seq: result.seq },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    // '/_api/clip-edit' moved to routes/edit.ts (S7.6): an alias of the edit-op dispatcher.

    '/_api/remove-sequence': async (req: Request) => {
      // DDR-150 P3 — remove a clip. POST { canvas, stableId, artboardId?,
      // contentHash? } → removeClip (fingerprint + semantic gate; refuses the
      // only clip; drops an adjacent transition in a series). Snapshots pre-remove
      // for /design:rollback. Same MAIN-ORIGIN-ONLY trust boundary as the other
      // source-writes (absent from CANVAS_SAFE_API + startCanvasServer routes).
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{
        canvas?: unknown;
        stableId?: unknown;
        artboardId?: unknown;
        contentHash?: unknown;
      }>(req, 8 * 1024);
      if (!body) return new Response('body required', { status: 400 });
      const result = await api.removeSequenceOp(body);
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { ok: true, seq: result.seq },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/insert-sequence': async (req: Request) => {
      // DDR-150 P4 — insert a clip. POST { canvas, artboardId, from,
      // durationInFrames, mediaTag?, src? } → insertClip (appends after the
      // comp's last clip; refuses TransitionSeries + empty comps; src contained).
      // MAIN-ORIGIN-ONLY (absent from CANVAS_SAFE_API + startCanvasServer routes).
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{
        canvas?: unknown;
        artboardId?: unknown;
        from?: unknown;
        durationInFrames?: unknown;
        mediaTag?: unknown;
        src?: unknown;
        lane?: unknown;
        index?: unknown;
        placeholder?: unknown;
      }>(req, 16 * 1024);
      if (!body) return new Response('body required', { status: 400 });
      const result = await api.insertSequenceOp(body);
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { ok: true, stableId: result.stableId, seq: result.seq },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/reorder-sequence': async (req: Request) => {
      // DDR-150 P5 — z-order reorder. POST { canvas, artboardId, stableId,
      // contentHash, refStableId, refContentHash, position } → reorderClip
      // (moves a standalone <Sequence> before/after a sibling via moveElement +
      // semantic gate; both clips fingerprint-checked; refuses TransitionSeries
      // clips + self-move). MAIN-ORIGIN-ONLY (absent from CANVAS_SAFE_API +
      // startCanvasServer routes — same dual-allowlist as the other clip writes).
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{
        canvas?: unknown;
        artboardId?: unknown;
        stableId?: unknown;
        contentHash?: unknown;
        refStableId?: unknown;
        refContentHash?: unknown;
        position?: unknown;
        mode?: unknown;
      }>(req, 8 * 1024);
      if (!body) return new Response('body required', { status: 400 });
      const result = await api.reorderSequenceOp(body);
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { ok: true, stableId: result.stableId, seq: result.seq },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/toggle-hide': async (req: Request) => {
      // DDR-150 dogfood — hide/show a clip (gates its body behind {false && …};
      // the tag + time slot + TransitionSeries alternation stay). MAIN-ORIGIN-ONLY
      // + CSRF-gated like the other source writes.
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{
        canvas?: unknown;
        stableId?: unknown;
        artboardId?: unknown;
        contentHash?: unknown;
      }>(req, 8 * 1024);
      if (!body) return new Response('body required', { status: 400 });
      const result = await api.toggleHideOp(body);
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { ok: true, hidden: result.hidden, seq: result.seq },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/edit-array-src': async (req: Request) => {
      // DDR-150 dogfood — replace a media src stored in an array literal (the
      // showreel `const CLIPS = [{ src }, …]` fed via `<ClipShot clip={CLIPS[i]}>`),
      // addressed by the enumerator's mediaArrayRef. MAIN-ORIGIN-ONLY + CSRF-gated
      // (same dual-allowlist as the other source writes); value contained under
      // assets/ in the engine.
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{
        canvas?: unknown;
        arrayName?: unknown;
        index?: unknown;
        field?: unknown;
        value?: unknown;
      }>(req, 8 * 1024);
      if (!body) return new Response('body required', { status: 400 });
      const result = await api.editArraySrcOp(body);
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { ok: true, seq: result.seq },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/comp-clips': async (req: Request) => {
      // DDR-150 P2 — the single authoritative clip enumerator for a video-comp.
      // GET ?canvas=<rel>&artboardId=<id> → { ok, compName, clips:[{ stableId,
      // from, durationInFrames, mediaTag, mediaSrc, mediaCdId, contentHash }] }.
      // The Timeline addresses every clip op by the returned stableId (never a
      // regex document-order index — the multi-comp mis-hit defect). Read-only +
      // MAIN-ORIGIN-ONLY: absent from CANVAS_SAFE_API + the startCanvasServer
      // route map, so the untrusted canvas iframe can never reach it (DDR-054).
      if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      // DNS-rebinding guard — this GET echoes project source structure; loopback-
      // only Host (real browser passes, rebound hostname 403s). No sameOriginWrite (GET).
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const u = new URL(req.url);
      const result = await api.compClips({
        canvas: u.searchParams.get('canvas'),
        artboardId: u.searchParams.get('artboardId') ?? undefined,
      });
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(result, { status: 200, headers: { 'Cache-Control': 'no-store' } });
    },

    '/_api/reorder-revert': async (req: Request) => {
      // Phase 12.1 follow-up — Cmd+Z / Cmd+Shift+Z for a reorder. POST body
      // { canvas, seq, dir:'undo'|'redo' } → api.reorderRevert swaps the whole
      // file back to the logged {before|after} content (id-churn-proof; refuses
      // 409 when the canvas changed since). Same MAIN-ORIGIN-ONLY boundary as
      // /_api/reorder — NOT in CANVAS_SAFE_API nor startCanvasServer's routes;
      // the canvas undo stack requests it over the dgn bus, the shell writes.
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{ canvas?: unknown; seq?: unknown; dir?: unknown }>(
        req,
        8 * 1024
      );
      if (!body) return new Response('body required', { status: 400 });
      const result = await api.reorderRevert(body);
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { ok: true, dir: result.dir },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/delete-element': async (req: Request) => {
      // Stage I (feature-element-editing-robustness) — delete an element by
      // data-cd-id. POST { canvas, id, idIndex? } → api.deleteElementOp (reparse
      // gate; reused-component instance via idIndex). Logs a whole-file undo seq
      // (Cmd+Z via /_api/reorder-revert — a structural edit churns positional
      // ids so an inverse descriptor goes stale). Same MAIN-ORIGIN-ONLY trust
      // boundary as /_api/reorder: absent from CANVAS_SAFE_API + startCanvasServer
      // routes (DDR-054); sameOriginWrite CSRF + loopback-Host (DNS-rebinding) gated.
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{ canvas?: unknown; id?: unknown; idIndex?: unknown }>(
        req,
        8 * 1024
      );
      if (!body) return new Response('body required', { status: 400 });
      const result = await api.deleteElementOp(body);
      if (!result.ok) {
        return Response.json(
          {
            ok: false,
            error: result.error,
            // p8-lock-reasons — a locked target answers the edit-op's 409 shape (code + message)
            ...(result.code ? { code: result.code, message: result.error } : {}),
          },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { ok: true, deletedId: result.deletedId, seq: result.seq },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/insert-element': async (req: Request) => {
      // Stage I — insert a synthesized div/text/image relative to `refId`, OR —
      // empty-artboard fallback — as a direct child of `artboardId` (exactly one
      // of the two). POST { canvas, refId|artboardId, position, kind, src?,
      // refIndex? } → api.insertElementOp. Returns the new element's
      // post-transpile id so the shell can select it.
      // Whole-file undo seq. MAIN-ORIGIN ONLY (absent from both allowlists);
      // sameOriginWrite + loopback-Host gated. An `image` src is contained to
      // assets/ in the engine (no remote hotlink / ../ / scheme).
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{
        canvas?: unknown;
        refId?: unknown;
        artboardId?: unknown;
        position?: unknown;
        kind?: unknown;
        src?: unknown;
        refIndex?: unknown;
      }>(req, 8 * 1024);
      if (!body) return new Response('body required', { status: 400 });
      const result = await api.insertElementOp(body);
      if (!result.ok) {
        return Response.json(
          {
            ok: false,
            error: result.error,
            // p8-lock-reasons — a locked target answers the edit-op's 409 shape (code + message)
            ...(result.code ? { code: result.code, message: result.error } : {}),
          },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { ok: true, newId: result.newId, seq: result.seq },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/convert-to-absolute': async (req: Request) => {
      // feature-4 T8 (convert-to-absolute, DDR-188) — "Remove auto layout": POST
      // { canvas, containerId, containerIdIndex?, containerSetRelative,
      //   children: [{ id, idIndex?, left, top, width, height }] } →
      // api.convertChildrenToAbsoluteOp. ONE whole-file undo seq. MAIN-ORIGIN
      // ONLY (absent from both allowlists); sameOriginWrite + loopback-Host gated
      // — same DDR-054 posture as /_api/insert-element.
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{
        canvas?: unknown;
        containerId?: unknown;
        containerIdIndex?: unknown;
        containerSetRelative?: unknown;
        allowShared?: unknown;
        children?: unknown;
        containers?: unknown;
        dissolve?: unknown;
      }>(req, 256 * 1024);
      if (!body) return new Response('body required', { status: 400 });
      const result = await api.convertChildrenToAbsoluteOp(body);
      if (!result.ok) {
        return Response.json(
          {
            ok: false,
            error: result.error,
            // p8-lock-reasons — a locked target answers the edit-op's 409 shape (code + message)
            ...(result.code ? { code: result.code, message: result.error } : {}),
          },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { ok: true, seq: result.seq },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/detach-component': async (req: Request) => {
      // feature-4 detach-component (2026-07-19) — POST { canvas, id, idIndex? }
      // → api.detachComponentOp (clone definition + repoint this usage; one
      // whole-file undo seq). MAIN-ORIGIN ONLY; sameOriginWrite + loopback-Host
      // gated — same DDR-054 posture as the other structural writes.
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{ canvas?: unknown; id?: unknown; idIndex?: unknown }>(
        req,
        8 * 1024
      );
      if (!body) return new Response('body required', { status: 400 });
      const result = await api.detachComponentOp(body);
      if (!result.ok) {
        return Response.json(
          {
            ok: false,
            error: result.error,
            // p8-lock-reasons — a locked target answers the edit-op's 409 shape (code + message)
            ...(result.code ? { code: result.code, message: result.error } : {}),
          },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { ok: true, detachedName: result.detachedName, seq: result.seq },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/duplicate-element': async (req: Request) => {
      // Cmd+D (Task L3) — duplicate an element (a copy as the next sibling). POST
      // { canvas, id, idIndex? } → api.duplicateElementOp. Whole-file undo seq.
      // MAIN-ORIGIN ONLY; sameOriginWrite + loopback-Host gated (dual-allowlist).
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{ canvas?: unknown; id?: unknown; idIndex?: unknown }>(
        req,
        8 * 1024
      );
      if (!body) return new Response('body required', { status: 400 });
      const result = await api.duplicateElementOp(body);
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { ok: true, newId: result.newId, seq: result.seq },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/insert-artboard': async (req: Request) => {
      // Stage I4 — insert a new EMPTY artboard from a screen-size preset. POST
      // { canvas, id, label, width, height } → api.insertArtboardOp (appends a
      // <DCArtboard id label width height></DCArtboard> after the last artboard;
      // size JSX-authoritative per DDR-027). Whole-file undo seq. MAIN-ORIGIN
      // ONLY (absent from both allowlists); sameOriginWrite + loopback-Host gated.
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{
        canvas?: unknown;
        id?: unknown;
        label?: unknown;
        width?: unknown;
        height?: unknown;
      }>(req, 8 * 1024);
      if (!body) return new Response('body required', { status: 400 });
      const result = await api.insertArtboardOp(body);
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { ok: true, artboardId: result.artboardId, seq: result.seq },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/duplicate-artboard': async (req: Request) => {
      // feature-3-web-artboards T3 — "Duplicate at width…". POST
      // { canvas, artboardId, width } → api.duplicateArtboardOp (clones the
      // artboard as the next sibling with a suffixed id/label + the new
      // width; every other prop, incl. kind/guides/print, carries over
      // verbatim). Whole-file undo seq. MAIN-ORIGIN ONLY (absent from both
      // allowlists); sameOriginWrite + loopback-Host gated, same posture as
      // /_api/insert-artboard above.
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{
        canvas?: unknown;
        artboardId?: unknown;
        width?: unknown;
      }>(req, 8 * 1024);
      if (!body) return new Response('body required', { status: 400 });
      const result = await api.duplicateArtboardOp(body);
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { ok: true, artboardId: result.artboardId, seq: result.seq },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/assets': async (req: Request) => {
      // Stage F1 (feature-element-editing-robustness) — list content-addressed
      // image/video assets under <designRoot>/assets/ for the AssetPicker (Replace
      // image / insert image). GET → { assets:[{path,name,ext,kind,size,mtimeMs}] }.
      // MAIN-ORIGIN ONLY: the picker is a shell dialog; absent from CANVAS_SAFE_API
      // + startCanvasServer routes (dual-allowlist, DDR-054). Loopback-Host gated
      // (DNS-rebinding); read-only, so no sameOriginWrite (GET).
      if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const r = await api.listAssets();
      return Response.json(
        // S9.12 (V2-1.16 L8) — a canvas-only session lists the assets its closure reads.
        { ok: true, assets: filterAssetListing(r.assets, visOf(req)) },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/stickers': async (req: Request) => {
      // Phase 4 (feature-whiteboard-annotation-improvements) — the bundled
      // sticker catalogue for the StickerPicker. GET → { packs:[{slug, name,
      // author, attributionUrl, license, stickers:[{file,keywords,url}]}] }.
      // MAIN-ORIGIN ONLY: the picker is a shell dialog, same posture as
      // /_api/assets above — absent from CANVAS_SAFE_API + startCanvasServer
      // routes (dual-allowlist, DDR-054). Loopback-Host gated (DNS-rebinding);
      // read-only, so no sameOriginWrite (GET).
      if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const r = await api.listStickers();
      return Response.json(
        { ok: true, packs: r.packs },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/edit-scope': async (req: Request) => {
      // Stage H (feature-element-editing-robustness) — the INV-3 predictability
      // verdict. GET ?canvas&id&rendered → { ok, scope:'local'|'shared',
      // componentName, affects, reason }. READ-only (a parse the shell runs on
      // selection to render the Local/Shared badge). MAIN-ORIGIN ONLY: absent
      // from CANVAS_SAFE_API + startCanvasServer routes (dual-allowlist, DDR-054);
      // loopback-Host gated (DNS-rebinding); no sameOriginWrite (GET).
      if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const url = new URL(req.url);
      const result = await api.editScopeOp({
        canvas: url.searchParams.get('canvas') ?? undefined,
        id: url.searchParams.get('id') ?? undefined,
        rendered: url.searchParams.get('rendered') ?? undefined,
      });
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
    },

    '/_api/component-map': async (req: Request) => {
      // feature-4 T7a — Layers-panel purple instance rows. GET ?canvas →
      // { ok, map: { [cdId]: { component, root, usages } } }. READ-only parse
      // (same posture as /_api/edit-scope). MAIN-ORIGIN ONLY: absent from
      // CANVAS_SAFE_API + startCanvasServer routes (DDR-054); loopback-Host
      // gated; no sameOriginWrite (GET).
      if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const url = new URL(req.url);
      const result = await api.componentMapOp({
        canvas: url.searchParams.get('canvas') ?? undefined,
      });
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
    },

    '/_api/resize-artboard': async (req: Request) => {
      // Stage D4 — free-hand artboard resize. POST { canvas, artboardId, width?,
      // height? } → api.resizeArtboardOp (writes the NUMERIC width/height props on
      // the <DCArtboard id="…">, addressed by its `id` prop since the rendered
      // <article data-dc-screen> carries no data-cd-id; DDR-027). Whole-file undo
      // seq. MAIN-ORIGIN ONLY; sameOriginWrite + loopback-Host gated.
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{
        canvas?: unknown;
        artboardId?: unknown;
        width?: unknown;
        height?: unknown;
      }>(req, 8 * 1024);
      if (!body) return new Response('body required', { status: 400 });
      const result = await api.resizeArtboardOp(body);
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { ok: true, seq: result.seq },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/set-artboard-hug': async (req: Request) => {
      // Artboard "hug height" default — Hug ⇄ Fixed toggle in the CSS panel.
      // POST { canvas, artboardId, fixed, freezeHeight? } → api.setArtboardHugOp
      // (writes/removes the bare `fixed` prop on <DCArtboard id="…">; freezeHeight
      // optionally pins `height` at the board's current measured size so pinning
      // to Fixed doesn't snap the box). Whole-file undo seq. MAIN-ORIGIN ONLY;
      // sameOriginWrite + loopback-Host gated, mirrors /_api/resize-artboard.
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{
        canvas?: unknown;
        artboardId?: unknown;
        fixed?: unknown;
        freezeHeight?: unknown;
      }>(req, 8 * 1024);
      if (!body) return new Response('body required', { status: 400 });
      const result = await api.setArtboardHugOp(body);
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { ok: true, seq: result.seq },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/set-artboard-style': async (req: Request) => {
      // Artboard "more settings" — background / padding / layout / gap, applied
      // to .dc-artboard-body. POST { canvas, artboardId, background?, padding?,
      // layout?, gap? } (each key: value to set, `null` to reset, absent to leave
      // untouched) → api.setArtboardStyleOp. Whole-file undo seq. MAIN-ORIGIN
      // ONLY; sameOriginWrite + loopback-Host gated, mirrors /_api/resize-artboard.
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{
        canvas?: unknown;
        artboardId?: unknown;
        background?: unknown;
        padding?: unknown;
        layout?: unknown;
        gap?: unknown;
      }>(req, 8 * 1024);
      if (!body) return new Response('body required', { status: 400 });
      const result = await api.setArtboardStyleOp(body);
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { ok: true, seq: result.seq },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/set-artboard-kind': async (req: Request) => {
      // feature-1-artboard-kinds-foundation, T8. POST { canvas, artboardId,
      // kind: 'digital'|'print'|'web'|'video'|null } → api.setArtboardKindOp.
      // `null` clears the explicit prop back to the implicit default. Whole-
      // file undo seq. MAIN-ORIGIN ONLY; same gate pair as set-artboard-style
      // (the kind-switch surfaces — context menu, Inspector — are shell UI,
      // never reachable from the untrusted canvas origin).
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{
        canvas?: unknown;
        artboardId?: unknown;
        kind?: unknown;
      }>(req, 2 * 1024);
      if (!body) return new Response('body required', { status: 400 });
      const result = await api.setArtboardKindOp(body);
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { ok: true, seq: result.seq },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/set-artboard-label': async (req: Request) => {
      // Plan T25/L08 — rename an artboard. POST { canvas, artboardId, label }
      // → api.setArtboardLabelOp. The canvas iframe only REQUESTS this over
      // the dgn bus (double-click the name); the shell writes it. MAIN-ORIGIN
      // ONLY, same gate pair as set-artboard-kind.
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{
        canvas?: unknown;
        artboardId?: unknown;
        label?: unknown;
      }>(req, 2 * 1024);
      if (!body) return new Response('body required', { status: 400 });
      const result = await api.setArtboardLabelOp(body);
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { ok: true, seq: result.seq },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/set-artboard-guides': async (req: Request) => {
      // feature-1-artboard-kinds-foundation, T5. POST { canvas, artboardId,
      // guides: {...}|null } → api.setArtboardGuidesOp. REPLACE-whole-prop
      // (see applySetArtboardGuides doc comment) — the caller sends the full
      // merged object, not a delta. MAIN-ORIGIN ONLY; same gate pair as
      // set-artboard-style.
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{
        canvas?: unknown;
        artboardId?: unknown;
        guides?: unknown;
      }>(req, 8 * 1024);
      if (!body) return new Response('body required', { status: 400 });
      const result = await api.setArtboardGuidesOp(body);
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { ok: true, seq: result.seq },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/set-artboard-print': async (req: Request) => {
      // feature-2-print-artboards T2. POST { canvas, artboardId, print:
      // {paper, orientation?, bleedMm?, marginsMm?}|null } → api.setArtboardPrintOp.
      // REPLACE-whole-prop (see applySetArtboardPrint's own doc comment) — the
      // caller sends the full merged object, not a delta. MAIN-ORIGIN ONLY;
      // same gate pair as set-artboard-guides (Inspector picker is shell UI,
      // never reachable from the untrusted canvas origin).
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{
        canvas?: unknown;
        artboardId?: unknown;
        print?: unknown;
      }>(req, 2 * 1024);
      if (!body) return new Response('body required', { status: 400 });
      const result = await api.setArtboardPrintOp(body);
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { ok: true, seq: result.seq },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/delete-artboard': async (req: Request) => {
      // Delete an artboard by its `id` prop (Backspace / context-menu on a frame).
      // POST { canvas, artboardId } → api.deleteArtboardOp (removes the
      // <DCArtboard id="…"> span; refuses the last one). Whole-file undo seq.
      // MAIN-ORIGIN ONLY; sameOriginWrite + loopback-Host gated (dual-allowlist).
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{ canvas?: unknown; artboardId?: unknown }>(req, 8 * 1024);
      if (!body) return new Response('body required', { status: 400 });
      const result = await api.deleteArtboardOp(body);
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { ok: true, seq: result.seq },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/asset': async (req: Request) => {
      // Phase 23 / DDR-148 — binary media upload from the canvas (drag-drop /
      // paste). POST raw bytes → content-addressed write under
      // <designRoot>/assets/<sha8>.<ext>, returns 201 { path }. This route is on
      // the canvas-origin allowlist (CANVAS_SAFE_API below) — a bigger grant than
      // the inert annotation-SVG write (binary, disk) — so the caps in
      // api.saveAssetFromStream (magic-byte sniff, per-category ceiling, content-
      // addressed name, traversal guard, no-SVG/script, dedupe, session budget)
      // are the load-bearing trust mitigation, NOT optional. DDR-088 + DDR-148:
      // the body is STREAMED to disk (no full-buffer of a 100 MB clip in RAM).
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      // Early reject on a declared oversize body (the streamed per-category cap in
      // saveAssetFromStream is the authoritative gate — Content-Length can be
      // omitted/lied; this only trims an obvious oversize before we open a temp).
      const declared = Number(req.headers.get('content-length') || '0');
      if (Number.isFinite(declared) && declared > ASSET_MAX_VIDEO_BYTES) {
        const mb = Math.round(ASSET_MAX_VIDEO_BYTES / (1024 * 1024));
        return Response.json(
          { ok: false, error: `media exceeds the ${mb} MB cap` },
          { status: 413, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      if (!req.body) return new Response('empty body', { status: 400 });
      const result = await api.saveAssetFromStream(req.body as ReadableStream<Uint8Array>);
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status ?? 400, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      if (result.path) await recordUploadAdded(req, result.path);
      return Response.json(
        { path: result.path },
        { status: 201, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    // Issue #126 — chunked upload for video/audio past the one-shot cap. Same
    // canvas-origin grant as `/_api/asset`, so all three routes are listed in
    // BOTH CANVAS_SAFE_API (below) and startCanvasServer's `routes` map
    // (server.ts) — Bun matches `routes` before `fetch`, so a one-list entry
    // 404s from the canvas iframe. Static paths + query params on purpose: a
    // dynamic segment would need a regex in every gate (here, the read-only
    // list, the hub manifest), and each regex is a hole nobody sees by reading
    // the list. The load-bearing caps live in api.ts (fixed chunk sizes, session
    // cap, budget reserved at start, sniff on the reassembled stream).
    '/_api/asset/chunk-start': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (isCrossSiteFetch(req)) return CROSS_SITE_CHUNK_REFUSAL();
      const body = await readJson<{ totalSize?: unknown }>(req, 1024);
      if (!body) return new Response('body required', { status: 400 });
      const result = await api.startAssetChunkSession(body.totalSize);
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return Response.json(
        { session: result.session, chunkBytes: result.chunkBytes, chunkCount: result.chunkCount },
        { status: 201, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/asset/chunk': async (req: Request) => {
      const q = new URL(req.url).searchParams;
      if (isCrossSiteFetch(req)) return CROSS_SITE_CHUNK_REFUSAL();
      if (req.method === 'DELETE') {
        const result = await api.abortAssetChunkSession(q.get('session'));
        if (!result.ok) {
          return Response.json(
            { ok: false, error: result.error },
            { status: result.status, headers: { 'Cache-Control': 'no-store' } }
          );
        }
        return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
      }
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      // Fast reject of an honest oversize declaration; the streamed per-chunk
      // size check in api.writeAssetChunk is the authoritative gate.
      const declared = Number(req.headers.get('content-length') || '0');
      if (Number.isFinite(declared) && declared > ASSET_CHUNK_BYTES) {
        return Response.json(
          { ok: false, error: `chunk exceeds ${ASSET_CHUNK_BYTES} bytes` },
          { status: 413, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      if (!req.body) return new Response('empty body', { status: 400 });
      const result = await api.writeAssetChunk(
        q.get('session'),
        q.get('index'),
        req.body as ReadableStream<Uint8Array>
      );
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
    },

    '/_api/asset/chunk-finish': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (isCrossSiteFetch(req)) return CROSS_SITE_CHUNK_REFUSAL();
      const result = await api.finishAssetChunkSession(
        new URL(req.url).searchParams.get('session')
      );
      if (!result.ok) {
        return Response.json(
          { ok: false, error: result.error },
          { status: result.status ?? 400, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      if (result.path) await recordUploadAdded(req, result.path);
      return Response.json(
        { path: result.path },
        { status: 201, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    // DDR-167 (Phase 3 / T10) — hardened local-file ingestion, privileged + main-origin-only (Decision 4).
    // S8.22: `/_api/import-asset` moved to the route table (routes/assets.ts) with its v2 body.

    // DDR-173 (Phase 3 / T12) — brand-file typed-cue extraction for the
    // in-app Brand-upload panel. Privileged + main-origin-only, same posture
    // as /_api/import-asset: absent from CANVAS_SAFE_API + startCanvasServer's
    // routes map. Takes a SERVER-GENERATED asset path from a prior
    // /_api/import-asset response — never a client-supplied filesystem path
    // (DDR-173 Decision 2: extraction operates only on DDR-167's already-
    // gated, already-sanitized output, no parallel ungated read). The path is
    // still realpath-contained + charset-asserted here, never trusted blindly
    // just because it LOOKS server-shaped.
    '/_api/import-brand': async (req: Request) => {
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      // S8.18 — `{ assetPath }` (v1: a logo), `{ url }` (a website, read through the fetch-asset
      // gate — typed values only), or both. The body rules live in bin/_brand-site.mjs.
      let body: { assetPath?: unknown; url?: unknown };
      try {
        body = (await req.json()) as { assetPath?: unknown; url?: unknown };
      } catch {
        return new Response('invalid JSON body', { status: 400 });
      }
      const answer = await importBrandRequest(body, {
        repoRoot: ctx.paths.repoRoot,
        designRel: ctx.paths.designRel,
      });
      return Response.json(answer.body, {
        status: answer.status,
        headers: { 'Cache-Control': 'no-store' },
      });
    },

    '/_api/export-history': async (req: Request) => {
      // Phase 6.5 T10 — recent-exports feed for the dialog's Recent tab. For a
      // JOB, the write happens as a side-effect of completion (exporters/
      // jobs.ts persistAndEvict), not here.
      //
      // DDR-231 Phase 2 T6 — the browser lane has no job: the member's own
      // browser captures the artboard and saves the file, and this process
      // never sees the bytes. Phase 1 therefore left those exports INVISIBLE —
      // "v exports dialog nic nevidim" — so the POST exists to record one in
      // the same ledger. It stores a name and a timestamp, never a payload.
      if (req.method === 'GET') {
        const history = exportJobs.loadHistory();
        return Response.json({ history }, { headers: { 'Cache-Control': 'no-store' } });
      }
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      // Same gates as every other write here: CSRF + DNS-rebinding. This route
      // is MAIN-ORIGIN only (absent from CANVAS_SAFE_API + the canvas server's
      // routes map) — the canvas iframe reaches it through the shell bridge.
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      const body = await readJson<{ format?: unknown; scope?: unknown; filename?: unknown }>(
        req,
        4 * 1024
      );
      if (!body) return new Response('body required', { status: 400 });
      if (!isFormat(body.format)) return new Response('unknown or missing format', { status: 400 });
      if (!isScope(body.scope)) return new Response('unknown or missing scope', { status: 400 });
      // The name is chosen in the browser, where tenant TSX shares the window
      // (DDR-231 F1) — reduce it to a bare, charset-limited basename before it
      // reaches the ledger that agents and future sessions read back.
      const raw = typeof body.filename === 'string' ? body.filename : '';
      const filename = basename(raw)
        .replace(/[^A-Za-z0-9._-]/g, '')
        .slice(0, 255);
      if (!filename || /^\.+$/.test(filename))
        return new Response('filename required', { status: 400 });
      const entry = exportJobs.recordBrowserExport({
        format: body.format,
        scope: body.scope,
        filename,
      });
      return Response.json(entry, { status: 201, headers: { 'Cache-Control': 'no-store' } });
    },

    '/_api/export': async (req: Request) => {
      // feature-background-export-notification-center — thin wrapper over the
      // job queue: enqueue() then await the SAME job's result. Byte-for-byte
      // identical external contract to the old synchronous handler, so
      // `/design:export` (CLI) and any other blocking caller need zero changes.
      // sameOriginWrite CSRF + loopback-Host (DNS-rebinding) gated, matching
      // the write-route convention elsewhere in this file (e.g.
      // /_api/delete-element) — closed as part of the /flow:done security
      // fan-out (defender finding: this POST now has a disk-write + queue-
      // growth consequence a bare cross-origin form-POST could trigger).
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const body = await readJson<{
        format?: unknown;
        scope?: unknown;
        options?: Record<string, unknown>;
      }>(req, 64 * 1024);
      if (!body) return new Response('body required', { status: 400 });
      // S8.1 — `{v:2, spec}` beside the v1 body: one spec = one group job (routes/export.ts).
      const v2 = isV2Body(body) ? planExportV2(body.spec, exportV2Deps, req) : null;
      if (v2 && !v2.ok) return v2.response;
      if (!v2 && !isFormat(body.format))
        return new Response('unknown or missing format', { status: 400 });
      if (!v2 && !isScope(body.scope))
        return new Response('unknown or missing scope', { status: 400 });
      // DDR-231 Phase 2 T4 — the PAIR, not just each half. `pdf` + `project-raw`
      // is two individually-valid values that resolve to a `file-tree` target,
      // which the render service refuses as `invalid render job` — a refusal
      // that named neither the field nor the remedy. Reproduced locally against
      // a real maude-render; see test/export-format-scope-coherence.test.ts.
      if (!v2 && !isScopeValidForFormat(body.format as Format, body.scope as Scope)) {
        return new Response(scopeRefusalMessage(body.format as Format, body.scope as Scope), {
          status: 400,
        });
      }
      const format = (v2?.ok ? v2.first.format : body.format) as Format;
      const scope = (v2?.ok ? v2.first.scope : body.scope) as Scope;
      try {
        const { result } = exportJobs.enqueue({
          ...buildExportArgs(req, {
            format,
            scope,
            options: v2?.ok ? v2.first.options : body.options,
          }),
          ...(v2?.ok ? { group: v2.group } : {}),
        });
        const finished = await result;
        // Bun.serve accepts Uint8Array directly; the cast satisfies the
        // SharedArrayBuffer-strict BodyInit narrowing on @types/bun.
        return new Response(finished.body as unknown as BodyInit, {
          status: 200,
          headers: {
            'Content-Type': finished.contentType,
            // S8.1 — an ASCII name is the v1 header byte for byte; a v2 name adds `filename*`
            'Content-Disposition': contentDisposition(finished.filename),
            'Cache-Control': 'no-store',
          },
        });
      } catch (err) {
        if (err instanceof ExportQueueFullError) {
          return new Response(err.message, { status: 429 });
        }
        const msg = err instanceof Error ? err.message : String(err);
        return new Response(`export failed: ${msg}`, { status: 500 });
      }
    },

    '/_api/export-jobs': async (req: Request) => {
      // feature-background-export-notification-center — the non-blocking
      // sibling of /_api/export: same body, returns 202 { jobId } immediately
      // without awaiting the render. MAIN-ORIGIN ONLY (absent from
      // CANVAS_SAFE_API + startCanvasServer routes, same trust boundary as
      // /_api/export today — DDR-060). loopback-Host gated on every method;
      // the mutating POST is additionally sameOriginWrite CSRF gated (same
      // /flow:done security fan-out fix as /_api/export above).
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      if (req.method === 'GET') {
        // S8.5b-1 (§7, T11) — the hub mints a fresh viewer render token on every status read;
        // a job that has not finished renders with it (owner-scoped, like every read here).
        const fresh = req.headers.get('x-maude-render-token');
        const one = new URL(req.url).searchParams.get('id');
        if (one !== null) {
          // S8.5b-1 — one job by id (the render door's status read); another member's is missing
          const job = exportJobs.get(one);
          if (!job) return new Response('Not found', { status: 404 });
          if (fresh) exportJobs.refreshRenderToken(one, fresh);
          return Response.json({ jobs: [job] }, { headers: { 'Cache-Control': 'no-store' } });
        }
        if (fresh) for (const j of exportJobs.list()) exportJobs.refreshRenderToken(j.id, fresh);
        return Response.json(
          // S8.5 — this Mac's cloud rows (queued in the outbox, rendering, done) beside its own jobs
          { jobs: [...cloudExports.rows(), ...exportJobs.list()] },
          { headers: { 'Cache-Control': 'no-store' } }
        );
      }
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      const body = await readJson<{
        format?: unknown;
        scope?: unknown;
        options?: Record<string, unknown>;
      }>(req, 64 * 1024);
      if (!body) return new Response('body required', { status: 400 });
      // S8.1 — `{v:2, spec}` beside the v1 body (same plan as /_api/export above).
      const v2 = isV2Body(body) ? planExportV2(body.spec, exportV2Deps, req) : null;
      if (v2 && !v2.ok) return v2.response;
      if (v2?.ok) {
        // S8.5 — a video sent to the cloud from this Mac waits in the outbox (id = job id)
        const cloud = cloudExportResponse(v2.group, {
          cloud: cloudExports,
          renderLane: resolveRenderLane(),
          label: cloudLabel(v2.group.spec, ctx.cfg.name || ctx.projectLabel || ''),
          actor: 'you',
          device: 'studio',
          project: { id: null, hub: ctx.cfg.linkedHub?.url ?? null },
        });
        if (cloud) return cloud;
        // S8.5b-1 — the cloud render door names its job (the desktop's outbox record id). The hub
        // proxy strips every inbound x-maude-*, so only the door sets it, and only a cell (a render
        // lane that is not this Mac's) honours it.
        const doorJob =
          resolveRenderLane() !== 'local' ? req.headers.get('x-maude-door-job') : null;
        try {
          const { id, result, already } = exportJobs.enqueue({
            ...buildExportArgs(req, {
              format: v2.first.format as Format,
              scope: v2.first.scope,
              options: v2.first.options,
            }),
            group: v2.group,
            ...(doorJob !== null ? { clientId: doorJob } : {}),
          });
          result.catch(() => {});
          return Response.json(already ? { jobId: id, already: true } : { jobId: id }, {
            status: already ? 200 : 202,
            headers: { 'Cache-Control': 'no-store' },
          });
        } catch (err) {
          if (err instanceof ExportQueueFullError)
            return new Response(err.message, { status: 429 });
          if (err instanceof ExportJobIdError)
            return err.reason === 'taken'
              ? Response.json({ code: 'id-taken' }, { status: 409 })
              : Response.json({ code: 'bad-job-id' }, { status: 400 });
          throw err;
        }
      }
      if (!isFormat(body.format)) return new Response('unknown or missing format', { status: 400 });
      if (!isScope(body.scope)) return new Response('unknown or missing scope', { status: 400 });
      // DDR-231 Phase 2 T4 — the PAIR, not just each half. `pdf` + `project-raw`
      // is two individually-valid values that resolve to a `file-tree` target,
      // which the render service refuses as `invalid render job` — a refusal
      // that named neither the field nor the remedy. Reproduced locally against
      // a real maude-render; see test/export-format-scope-coherence.test.ts.
      if (!isScopeValidForFormat(body.format, body.scope)) {
        return new Response(scopeRefusalMessage(body.format, body.scope), { status: 400 });
      }
      try {
        const { id, result } = exportJobs.enqueue(
          buildExportArgs(req, { format: body.format, scope: body.scope, options: body.options })
        );
        // This route deliberately doesn't await the render — the job's own
        // status (surfaced via GET /_api/export-jobs + the export:job WS
        // push) is the completion signal. A render failure still needs a
        // handler here or it's an unhandled rejection on every failed/timed-
        // out background job (security fan-out finding, /flow:done) — the
        // failure is already recorded on the job record, so this is a no-op.
        result.catch(() => {});
        return Response.json(
          { jobId: id },
          { status: 202, headers: { 'Cache-Control': 'no-store' } }
        );
      } catch (err) {
        if (err instanceof ExportQueueFullError) {
          return new Response(err.message, { status: 429 });
        }
        throw err;
      }
    },

    '/_api/export-jobs/download': async (req: Request) => {
      // MAIN-ORIGIN ONLY, same boundary as /_api/export-jobs above.
      // loopback-Host gated (read-only — no sameOriginWrite needed — but an
      // unguessable job-scoped UUID plus this guard closes the DNS-rebinding
      // angle the /flow:done security fan-out checked for).
      if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const id = new URL(req.url).searchParams.get('id');
      if (!id) return new Response('id query param required', { status: 400 });
      // S8.5 — a cloud job's file came down to this Mac (`_state/export-cloud/<id>/`)
      const cloudDl = cloudExports.bytes(id);
      if (cloudDl.ok)
        return new Response(cloudDl.body as unknown as BodyInit, {
          status: 200,
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': contentDisposition(cloudDl.filename),
            'Cache-Control': 'no-store',
          },
        });
      const dl = await exportJobs.getBytes(id);
      if (!dl.ok) {
        return new Response(dl.reason === 'not-done' ? 'job not finished' : 'Not found', {
          status: dl.reason === 'not-done' ? 409 : 404,
        });
      }
      return new Response(dl.bytes as unknown as BodyInit, {
        status: 200,
        headers: {
          'Content-Type': dl.contentType,
          'Content-Disposition': contentDisposition(dl.filename),
          'Cache-Control': 'no-store',
        },
      });
    },

    '/_api/export-warmup': async (req: Request) => {
      // DDR-231 T7 — wake the render service while the member is still picking
      // export options: the dialog fires this on open (remote lane only), so
      // by the time a video/PDF job lands the multi-GB Chromium container is
      // already booting instead of starting cold. Proxies GET /_health — no
      // job body, no secret in the response, nothing evaluates.
      if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      // Side-effecting GET (it triggers an outbound fetch that wakes/bills a
      // container) → gate it like every other side-effecting GET, so a
      // cross-site page a member visits can't fire it as a keep-warm
      // amplification (DDR-231 security L2).
      if (!sameOriginRead(req)) return new Response('cross-origin rejected', { status: 403 });
      const serviceUrl = process.env.MAUDE_RENDER_URL;
      if (!serviceUrl) return Response.json({ ok: false, lane: resolveRenderLane() });
      try {
        // `globalThis.fetch`, never a bare `fetch(` — this module scope has
        // carried a same-named local handler before, and a bare call silently
        // resolved to it instead of the network (RCA
        // issue-report-a-bug-http-500). The handler is `handleFallthrough`
        // today; the rule stands so a rename can never reintroduce that, and
        // `report-proxy.test.ts` fails the build on any bare call site here.
        const r = await globalThis.fetch(`${serviceUrl.replace(/\/+$/, '')}/_health`, {
          signal: AbortSignal.timeout(8_000),
        });
        const body = (await r.json().catch(() => null)) as { ok?: boolean } | null;
        return Response.json(
          { ok: Boolean(body?.ok), lane: 'remote' },
          { headers: { 'Cache-Control': 'no-store' } }
        );
      } catch {
        // A timeout here usually MEANS the container is waking — that is the
        // point of the ping; report it calmly.
        return Response.json(
          { ok: false, waking: true, lane: 'remote' },
          { headers: { 'Cache-Control': 'no-store' } }
        );
      }
    },

    '/_api/export-assemble': async (req: Request) => {
      // DDR-231 (hybrid export lanes) — the browser lane's ASSEMBLE half. The
      // member's browser captured the artboard PNGs (canvas-lib's
      // export-capture bridge — the only place the pixels exist in a
      // workspace); this composes them into a .pptx deck with PptxGenJS —
      // pure JS over pure data, the same containment class as zip: no tenant
      // TSX evaluates here and no browser enters the image. MAIN-ORIGIN ONLY
      // (absent from CANVAS_SAFE_API + the canvas-origin routes map) and
      // CSRF-gated like its jobs siblings.
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      // Byte cap BEFORE parsing: 50 artboards at 3× are tens of MB; 96 MB sits
      // under Bun's global maxRequestBodySize (~108 MB) so formData() can't be
      // pushed past it, and still fits a large deck (PptxGenJS base64-encodes
      // every image → memory ~3× input). REQUIRE an honest content-length: a
      // chunked / absent-length body would otherwise skip this fast-reject and
      // buffer up to Bun's ceiling before the loop below could stop it
      // (adversarial pass). formData() itself is still Bun-capped as a backstop.
      const MAX_ASSEMBLE_BYTES = 96 * 1024 * 1024;
      const declared = Number(req.headers.get('content-length'));
      if (!Number.isFinite(declared) || declared <= 0)
        return new Response('content-length required', { status: 411 });
      if (declared > MAX_ASSEMBLE_BYTES)
        return new Response('assembly payload too large', { status: 413 });
      const form = await req.formData().catch(() => null);
      if (!form) return new Response('multipart form body required', { status: 400 });
      if (form.get('format') !== 'pptx')
        return new Response('unsupported assemble format', { status: 400 });
      const scale = Math.max(1, Math.min(8, Number(form.get('scale')) || 1));
      const images: Uint8Array[] = [];
      let total = 0;
      for (const [key, value] of form.entries()) {
        if (key !== 'image') continue;
        // Bun's FormData typings collapse the entry value; runtime-check the
        // Blob shape instead of trusting the declared union.
        const file = value as unknown;
        if (!(file instanceof Blob)) continue;
        const bytes = new Uint8Array(await file.arrayBuffer());
        total += bytes.byteLength;
        if (images.length >= 100 || total > MAX_ASSEMBLE_BYTES)
          return new Response('assembly payload too large', { status: 413 });
        images.push(bytes);
      }
      if (!images.length) return new Response('no images to assemble', { status: 400 });
      try {
        const { assemblePngDeck } = await import('./exporters/pptx.ts');
        const body = await assemblePngDeck(images, scale);
        const name = String(form.get('name') || 'export').replace(/[^A-Za-z0-9._-]/g, '_');
        return new Response(body as unknown as BodyInit, {
          status: 200,
          headers: {
            'Content-Type':
              'application/vnd.openxmlformats-officedocument.presentationml.presentation',
            'Content-Disposition': `attachment; filename="${name}.pptx"`,
            'Cache-Control': 'no-store',
          },
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return new Response(`deck assembly failed: ${msg}`, { status: 422 });
      }
    },

    // feature-ai-media-generation (DDR-16x) — the background AI-media generation
    // job queue. The privileged sibling of /_api/export-jobs: MAIN-ORIGIN ONLY
    // (absent from CANVAS_SAFE_API + startCanvasServer's routes — the untrusted
    // canvas iframe must never reach a route that resolves a provider KEY and
    // makes an outbound provider call; it sees only the produced /assets/<sha8>).
    // loopback-Host gated on every method; the mutating POST is additionally
    // sameOriginWrite CSRF-gated. See DDR-16x + the canvas-origin-gate test.
    '/_api/generate-jobs': async (req: Request) => {
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      if (req.method === 'GET') {
        return Response.json(
          { jobs: generateJobs.list(), approvals: spendGuard.pending(), spent: spendGuard.spent() },
          { headers: { 'Cache-Control': 'no-store' } }
        );
      }
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      const body = await readJson<Record<string, unknown>>(req, 64 * 1024);
      if (!body) return new Response('body required', { status: 400 });
      // The person's answer to a "needs your OK" card. Only the app's page can give it: a browser always
      // sends Origin on a POST, the `maude design generate` verb (curl) never does.
      if (typeof body.approve === 'string' || typeof body.decline === 'string') {
        // sec-loopback-bearer §7.8 — in required mode, the page's own session on a same-origin
        // request; the header key every helper and verb sends never answers it
        if (!personRequest(req))
          return Response.json(
            { ok: false, message: 'This is answered in Maude, not from a command.' },
            { status: 403, headers: { 'Cache-Control': 'no-store' } }
          );
        const id = (body.approve ?? body.decline) as string;
        const done =
          typeof body.approve === 'string' ? spendGuard.approve(id) : spendGuard.decline(id);
        return Response.json(
          { ok: done },
          { status: done ? 200 : 404, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      const check = validateGenRequest(body);
      if (!check.ok) return new Response(check.errors.join('; '), { status: 400 });
      const genReq = body as unknown as import('./generation/types.ts').GenRequest;
      if (!hasProvider(genReq.provider))
        return new Response(`unknown provider: ${genReq.provider}`, { status: 400 });
      const descriptor = getProviderDescriptor(genReq.provider);
      if (descriptor && !descriptor.modalities.includes(genReq.modality))
        return new Response(`provider ${genReq.provider} cannot do ${genReq.modality}`, {
          status: 400,
        });

      // The spend cap: estimate, check the per-run + per-day caps and the confirm threshold BEFORE anything is
      // queued or sent. A stop is JSON (reason + message), never a plain string the verb has to scrape.
      const estimate = estimateJobCost(genReq);
      const admitted = spendGuard.admit({
        key: new Bun.CryptoHasher('sha256')
          .update(
            JSON.stringify([
              genReq.provider,
              genReq.modality,
              genReq.model ?? '',
              genReq.prompt ?? '',
              genReq.sourceAsset ?? '',
              genReq.aspectRatio ?? '',
              genReq.params ?? null,
            ])
          )
          .digest('hex'),
        estimate,
        summary: `${genReq.modality === 'image' ? 'a picture' : `a ${genReq.modality} clip`} from ${descriptor?.label ?? genReq.provider}`,
        approvalId: typeof body.approvalId === 'string' ? body.approvalId : undefined,
      });
      if (!admitted.ok) {
        const { status, ...why } = admitted;
        return Response.json(why, { status, headers: { 'Cache-Control': 'no-store' } });
      }

      try {
        const { id } = generateJobs.enqueue({
          provider: genReq.provider,
          modality: genReq.modality,
          model: genReq.model,
          // The job's work: resolve the key AT RUN TIME (never cached), build the
          // per-request adapter context with the saveAsset-backed localizer, and
          // submit → result → localize each produced asset into assets/<sha8>.
          run: async (signal) => {
            try {
              const apiKey = await getProviderKey(genReq.provider);
              const adapter = createAdapter(genReq.provider, {
                apiKey,
                signal,
                localize: (asset) => localizeGenAsset(asset, { saveAsset: api.saveAsset }),
                // Task 1.2 — source-asset access for the maskless-edit / i2v flows
                // (Nano Banana reads the source into an inlineData part). Contained
                // to assets/ host-side; the adapter never touches the filesystem.
                readSourceAsset: (rel) => api.readAssetBytes(rel),
              });
              const job = await adapter.submit(genReq);
              const result = await job.result();
              const assets: string[] = [];
              for (const asset of result.assets) {
                // Task 2.6 — a CLOUD STT result (ElevenLabs Scribe / Groq) is
                // caption TEXT, not media: it lands as a `assets/<sha8>.srt|.vtt`
                // sidecar next to its source (the SAME path the local whisper verb
                // writes), never through the magic-byte media store. Everything
                // else (image/video/audio) localizes into the content-addressed
                // media store as before.
                if (asset.kind === 'transcription' && typeof asset.text === 'string') {
                  if (!genReq.sourceAsset)
                    throw new Error('transcription result has no source asset to sidecar');
                  const fmt = asset.mime === 'text/vtt' ? 'vtt' : 'srt';
                  const saved = await api.writeCaptionSidecar(genReq.sourceAsset, fmt, asset.text);
                  if (!saved.ok || !saved.path)
                    throw new Error(`caption sidecar write failed: ${saved.error ?? 'unknown'}`);
                  assets.push(saved.path);
                  // #128 §7 — the SRT is reflowed segments; the WORDS go to the same
                  // `assets/<sha8>.transcript.json` the local engine writes, so word-by-word
                  // captions and the Transcript panel work for every engine.
                  const lang = (genReq.params as Record<string, unknown> | undefined)?.language;
                  const kept = persistCloudTranscript(
                    ctx.paths.designRoot,
                    {
                      provider: genReq.provider,
                      model: genReq.model,
                      sourceAsset: genReq.sourceAsset,
                      lang: typeof lang === 'string' ? lang : undefined,
                    },
                    asset
                  );
                  if (!kept.path)
                    console.error(
                      `[transcribe] no word-timing sidecar for ${genReq.sourceAsset}: ${kept.skipped}`
                    );
                } else {
                  assets.push(await localizeGenAsset(asset, { saveAsset: api.saveAsset }));
                }
              }
              // Task 2.5 — record the AUDIO INTENT next to a generated audio asset
              // (the durable, semantic reuse index) so a later near-identical
              // request can offer the existing track instead of paying again.
              if (genReq.modality === 'audio' && assets.length > 0) {
                const kind = (genReq.params as Record<string, unknown> | undefined)?.audioKind;
                await api.writeAudioIntent(assets[0], {
                  kind: typeof kind === 'string' ? kind : undefined,
                  prompt: genReq.prompt,
                  provider: genReq.provider,
                  model: genReq.model,
                });
              }
              // Task 3.2 — a generated VIDEO clip gets a provenance FootageAnalysis
              // stub next to it (assets/<sha8>.footage.json), so it is immediately
              // KNOWN to the footage/reel pipeline: the director sees the clip is
              // synthetic (the `ai-generated` tag) and what it was made for (the
              // prompt), and the footage-analyst later fills the real shots. A
              // sidecar hiccup must NOT lose the (expensive) clip — best-effort.
              if (genReq.modality === 'video' && assets.length > 0) {
                try {
                  await footageStore.saveAnalysis(
                    assets[0],
                    generatedClipAnalysis(assets[0], {
                      provider: genReq.provider,
                      model: genReq.model,
                      prompt: genReq.prompt,
                    })
                  );
                } catch {
                  /* provenance-only — the clip already landed in assets/ */
                }
              }
              return { assets, usage: result.usage };
            } catch (err) {
              admitted.refund(); // a job that failed was not paid for
              throw err;
            }
          },
        });
        // Don't await the run — the job's own status (GET + the generate:job WS
        // push) is the completion signal. A failure is recorded on the job
        // record; the queue itself marks the rejection handled (generation/jobs.ts,
        // #220 — before that, a failed job ended the whole server).
        return Response.json(
          { jobId: id },
          { status: 202, headers: { 'Cache-Control': 'no-store' } }
        );
      } catch (err) {
        admitted.refund(); // never queued
        if (err instanceof GenerationQueueFullError)
          return new Response(err.message, { status: 429 });
        throw err;
      }
    },

    // feature-ai-media-generation (DDR-16x) — inert provider catalogue for the
    // Settings panel + generate dialog: descriptors (id/label/modalities/notes/
    // keyUrl) + presence-only `configured` flags. NO secret ever crosses here.
    // MAIN-ORIGIN ONLY, loopback-gated.
    '/_api/generate/providers': async (req: Request) => {
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      const configured = new Set(configuredProviders());
      return Response.json(
        {
          providers: listProviders().map((d) => ({ ...d, configured: configured.has(d.id) })),
        },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    },

    // feature-ai-media-generation (DDR-16x) — key management. WRITE-ONLY from the
    // main origin: POST sets a key, DELETE removes one, GET reports presence only
    // ({configured:[...]}) — a key value is NEVER echoed back (mirrors
    // github_is_signed_in). MAIN-ORIGIN ONLY, loopback + sameOriginWrite gated.
    '/_api/generate/keys': async (req: Request) => {
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      if (req.method === 'GET') {
        return Response.json(
          { configured: configuredProviders() },
          { headers: { 'Cache-Control': 'no-store' } }
        );
      }
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      const body = await readJson<{ provider?: unknown; key?: unknown }>(req, 16 * 1024);
      if (!body || typeof body.provider !== 'string')
        return new Response('provider required', { status: 400 });
      if (!hasProvider(body.provider))
        return new Response(`unknown provider: ${body.provider}`, { status: 400 });
      try {
        if (req.method === 'DELETE') {
          deleteProviderKey(body.provider);
          return Response.json({ configured: false }, { headers: { 'Cache-Control': 'no-store' } });
        }
        if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
        if (typeof body.key !== 'string' || !body.key.trim())
          return new Response('key required', { status: 400 });
        setProviderKey(body.provider, body.key);
        // Presence flag only — never the key. Deliberately does not read the
        // value back so a proxy/log between here and the client can't capture it.
        return Response.json(
          { configured: isConfigured(body.provider) },
          { headers: { 'Cache-Control': 'no-store' } }
        );
      } catch (err) {
        return new Response(err instanceof Error ? err.message : 'key write failed', {
          status: 400,
        });
      }
    },

    // feature-ai-media-generation (Task 2.6, DDR-164) — NON-SECRET generation
    // preferences (the transcription-engine choice). GET returns the current
    // choice; POST persists it into `.design/config.json` and hot-reloads the
    // config so the next transcribe picks it up without a restart. MAIN-ORIGIN
    // ONLY, loopback + sameOriginWrite gated. NEVER touches a key — that's the
    // separate /_api/generate/keys route.
    '/_api/generate/prefs': async (req: Request) => {
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      if (req.method === 'GET') {
        return Response.json(
          {
            transcriptionProvider: readTranscriptionProvider(ctx.paths.repoRoot),
            keyframeEngine: readKeyframeEngine(ctx.paths.repoRoot),
          },
          { headers: { 'Cache-Control': 'no-store' } }
        );
      }
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      const body = await readJson<{ transcriptionProvider?: unknown; keyframeEngine?: unknown }>(
        req,
        4 * 1024
      );
      // The panel POSTs ONE pref at a time (transcription engine OR keyframe engine).
      try {
        if ('keyframeEngine' in (body ?? {})) {
          const engine = body?.keyframeEngine;
          if (!isKeyframeEngine(engine))
            return new Response('keyframeEngine must be auto|gemma|ffmpeg|blind', { status: 400 });
          await writeKeyframeEngine(ctx.paths.repoRoot, engine);
          reloadConfig(ctx);
          return Response.json(
            { keyframeEngine: engine },
            { headers: { 'Cache-Control': 'no-store' } }
          );
        }
        const provider = body?.transcriptionProvider;
        if (!isTranscriptionProvider(provider))
          return new Response('transcriptionProvider must be auto|whisper|elevenlabs|groq', {
            status: 400,
          });
        await writeTranscriptionProvider(ctx.paths.repoRoot, provider);
        reloadConfig(ctx);
        return Response.json(
          { transcriptionProvider: provider },
          { headers: { 'Cache-Control': 'no-store' } }
        );
      } catch (err) {
        return new Response(err instanceof Error ? err.message : 'prefs write failed', {
          status: 400,
        });
      }
    },

    // feature-unified-settings-modal — NON-SECRET UI / view preferences (theme +
    // the Canvas & View toggles), persisted to `~/.config/maude/prefs.json` so
    // they survive a restart and a cleared localStorage. GET returns the merged
    // prefs; POST merge-patches only the provided keys. MAIN-ORIGIN ONLY, loopback
    // + sameOriginWrite gated (never reachable from the untrusted canvas origin).
    '/_api/ui-prefs': async (req: Request) => {
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      if (req.method === 'GET') {
        const prefs = readUiPrefs() as Record<string, unknown>;
        // V2-8.9 r2 F4 — a cell's one prefs.json is every member's: no shared Recent colours
        if (isWorkspaceMode()) delete prefs.recentColours;
        else scopeRecentColoursRead(prefs, rootIdentity(ctx.paths.repoRoot));
        return Response.json(prefs, { headers: { 'Cache-Control': 'no-store' } });
      }
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      const body = await readJson<Record<string, unknown>>(req, 4 * 1024);
      if (!body || typeof body !== 'object')
        return new Response('body must be a JSON object', { status: 400 });
      // Build a clean patch — only well-typed known keys pass through, so a bad
      // field is rejected rather than silently resetting a stored value
      // (validateUiPrefsPatch in ui-prefs.ts owns the whitelist, V2-2.7).
      const checked = validateUiPrefsPatch(body);
      if (!checked.ok) return new Response(checked.error, { status: 400 });
      const patch = checked.patch;
      // A6c (S11.13 security) — `ownPluginCopy` / `experimentalTeams` change how THIS Mac's AI
      // chat starts (plugin-bootstrap, the adapter's env), so they are the AI chat's, not a view
      // preference: only a session that edits the project may flip them (D2, like `acpRefusal`),
      // and never in a cloud cell (no one's Mac). The whole patch is refused, nothing half-saved.
      if (
        ('ownPluginCopy' in patch || 'experimentalTeams' in patch) &&
        (isWorkspaceMode() || !accessOf(req).can('edit', null))
      )
        return Response.json(ACP_REFUSAL, {
          status: 403,
          headers: { 'Cache-Control': 'no-store' },
        });
      // The spend limits on paid generation are the PERSON's: set in Settings (a browser page, which sends
      // Origin), never from a command the AI runs, and only by a session that edits the project.
      if ('generateSpend' in patch && (!personRequest(req) || !accessOf(req).can('edit', null)))
        return Response.json(
          {
            error: 'spend-limits-in-settings',
            message: 'Generation spend limits are changed in Settings › Advanced, by you.',
          },
          { status: 403, headers: { 'Cache-Control': 'no-store' } }
        );
      // V2-8.9 r2 F4 — in a cell any member (a viewer too) could plant swatches every editor then sees and
      // clicks: Recent colours stay in the page there (the Inspector's store keeps them for the page).
      if ('recentColours' in patch && isWorkspaceMode())
        return Response.json(
          { error: 'recent-colours-cell', message: 'Recent colours are not saved in Maude Cloud.' },
          { status: 403, headers: { 'Cache-Control': 'no-store' } }
        );
      // #168 G3 — Recent colours are keyed by this project's own identity, never a name the client sends
      const scoped = scopeRecentColoursWrite(patch, rootIdentity(ctx.paths.repoRoot));
      if (scoped) return new Response(scoped, { status: 400 });
      try {
        return Response.json(writeUiPrefs(patch), { headers: { 'Cache-Control': 'no-store' } });
      } catch (err) {
        return new Response(err instanceof Error ? err.message : 'ui-prefs write failed', {
          status: 500,
        });
      }
    },

    // Issue #124 — the Files panel's remembered folder/section disclosure, per
    // project (and per member in a cell, via api.ts's sessionDir). GET returns
    // the stored state (empty ⇒ everything closed); POST replaces it. MAIN-ORIGIN
    // ONLY, same gates as /_api/ui-prefs — never reachable from a canvas.
    '/_api/tree-state': async (req: Request) => {
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      if (req.method === 'GET') {
        return Response.json(await api.loadTreeState(), {
          headers: { 'Cache-Control': 'no-store' },
        });
      }
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      const body = await readJson<Record<string, unknown>>(req, 256 * 1024);
      if (!body || typeof body !== 'object' || Array.isArray(body))
        return new Response('body must be a JSON object', { status: 400 });
      try {
        return Response.json(await api.saveTreeState(normalizeTreeState(body)), {
          headers: { 'Cache-Control': 'no-store' },
        });
      } catch (err) {
        // Log the cause here; the body stays generic — an fs error message
        // carries the server's absolute path, and in a cell a viewer reads it.
        console.error('[tree-state] write failed:', err instanceof Error ? err.message : err);
        return new Response('tree-state write failed', { status: 500 });
      }
    },

    // feature-ai-media-generation (Task 2.5, DDR-164) — reuse-before-you-pay for
    // AUDIO. GET searches the project's OWN generated audio (intent sidecars) and,
    // when ElevenLabs is configured, the user's re-downloadable History (free —
    // already paid), returning ranked reuse candidates. MAIN-ORIGIN ONLY,
    // loopback-gated (it resolves the provider key server-side).
    '/_api/generate/audio-search': async (req: Request) => {
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      // F1 (ethical-hacker) — this GET resolves the user's key + fans out to the
      // provider, so it must NOT be cross-site-triggerable (a no-cors GET can slip
      // past the loopback guard). Fetch-Metadata gate: browser cross-site → 403;
      // the CLI (no Sec-Fetch-Site) → allowed.
      if (!sameOriginRead(req)) return new Response('cross-site read rejected', { status: 403 });
      const q = new URL(req.url).searchParams.get('q') ?? '';
      if (!q.trim()) return new Response('q query param required', { status: 400 });
      const local: AudioMatch[] = await api.searchAudioLibrary(q, 10);
      let history: AudioMatch[] = [];
      // Only reach the provider when its key is present (no key → local-only).
      if (isConfigured('elevenlabs')) {
        try {
          const apiKey = await getProviderKey('elevenlabs');
          const adapter = createAdapter('elevenlabs', {
            apiKey,
            localize: (asset) => localizeGenAsset(asset, { saveAsset: api.saveAsset }),
          });
          if (adapter.listHistory) {
            const items = await adapter.listHistory();
            const candidates: Candidate[] = items.map((it) => ({
              source: 'history' as const,
              ref: it.id,
              // History `text` is the user's own generation source, but a TTS of
              // attacker-supplied text could carry injection — sanitize before it
              // reaches the agent-facing output (F3).
              text: sanitizeReuseText(it.text),
              provider: 'elevenlabs',
              at: it.at,
            }));
            history = rankMatches(q, candidates, { limit: 10 });
          }
        } catch {
          // History is best-effort (rate limits / transient) — degrade to local.
          history = [];
        }
      }
      return Response.json({ local, history }, { headers: { 'Cache-Control': 'no-store' } });
    },

    // feature-ai-media-generation (Task 2.5) — reuse a History item: re-download
    // its bytes (NO credit — already paid) through the host's magic-byte-sniffed
    // saveAsset, localize into assets/<sha8>, and record the audio intent so the
    // reused track is itself searchable. MAIN-ORIGIN ONLY, loopback +
    // sameOriginWrite gated.
    '/_api/generate/audio-reuse': async (req: Request) => {
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      const body = await readJson<{ id?: unknown }>(req, 8 * 1024);
      const id = body?.id;
      if (typeof id !== 'string' || !id.trim())
        return new Response('history item id required', { status: 400 });
      if (!isConfigured('elevenlabs'))
        return new Response('no ElevenLabs key configured', { status: 400 });
      try {
        const apiKey = await getProviderKey('elevenlabs');
        const adapter = createAdapter('elevenlabs', {
          apiKey,
          localize: (asset) => localizeGenAsset(asset, { saveAsset: api.saveAsset }),
        });
        if (!adapter.fetchHistoryAudio)
          return new Response('provider has no history re-download', { status: 400 });
        const asset = await adapter.fetchHistoryAudio(id);
        const rel = await localizeGenAsset(asset, { saveAsset: api.saveAsset });
        await api.writeAudioIntent(rel, {
          kind: 'tts',
          prompt: `reused from ElevenLabs history ${id}`,
          provider: 'elevenlabs',
        });
        return Response.json({ asset: rel }, { headers: { 'Cache-Control': 'no-store' } });
      } catch (err) {
        return new Response(err instanceof Error ? err.message : 'reuse failed', { status: 400 });
      }
    },

    // feature-ai-media-generation (Task 2.7 approach A, DDR-164) — managed local
    // whisper.cpp GGML models: GET lists the registry + which are downloaded +
    // any in-flight download; POST {id} downloads one (SSRF-hardened, from the
    // frozen ggerganov/whisper.cpp allowlist); DELETE {id} reclaims disk. This is
    // the "one-click local subtitles" model half — after a download,
    // `maude design transcribe --provider whisper` auto-resolves it. MAIN-ORIGIN
    // ONLY, loopback + sameOriginWrite gated.
    '/_api/generate/whisper-model': async (req: Request) => {
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      if (req.method === 'GET') {
        // `setup` tells the card whether the ENGINE is actually installed and
        // how to get it on THIS machine (no `brew install` without Homebrew);
        // `auto` reports what the automatic engine choice currently resolves
        // to, so the card can state it out loud rather than switch silently.
        const setup = whisperSetup();
        return Response.json(
          {
            models: listWhisperModels(),
            downloading: whisperDownload,
            setup,
            auto: resolveAutoEngine(configuredProviders(), setup.installed),
          },
          { headers: { 'Cache-Control': 'no-store' } }
        );
      }
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      const body = await readJson<{ id?: unknown }>(req, 4 * 1024);
      const id = typeof body?.id === 'string' ? body.id : '';
      if (!getWhisperModel(id)) return new Response('unknown model id', { status: 400 });

      if (req.method === 'DELETE') {
        const removed = await removeWhisperModel(id);
        return Response.json({ removed }, { headers: { 'Cache-Control': 'no-store' } });
      }
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (whisperDownload && !whisperDownload.error)
        return new Response(`a download is already in progress (${whisperDownload.id})`, {
          status: 409,
        });
      // Kick off the streamed download; progress is polled via GET. Swallow the
      // rejection here (recorded on the state) to avoid an unhandled rejection.
      // A generous wall-clock timeout (ethical-hacker Finding 3) so a stalled
      // connection aborts → errors → frees the single slot instead of wedging it
      // forever (large models on a slow link can legitimately take many minutes).
      whisperDownload = { id, received: 0, total: 0 };
      void downloadWhisperModel(
        id,
        (received, total) => {
          if (whisperDownload && whisperDownload.id === id) {
            whisperDownload.received = received;
            whisperDownload.total = total;
          }
        },
        AbortSignal.timeout(45 * 60_000)
      )
        .then(() => {
          if (whisperDownload?.id === id) whisperDownload = null; // done → drops out of GET
        })
        .catch((err) => {
          if (whisperDownload?.id === id)
            whisperDownload = {
              id,
              received: whisperDownload.received,
              total: whisperDownload.total,
              error: err instanceof Error ? err.message : 'download failed',
            };
        });
      return Response.json(
        { started: id },
        { status: 202, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    // feature-scene-aware-keyframes — managed local Gemma-4 MLX scout models: GET
    // lists the registry + which are downloaded + any in-flight download + the two
    // availability signals (mlx-vlm runtime, ffmpeg) the Settings card needs to say
    // which tier will run; POST {id} downloads one via huggingface_hub (gated on
    // mlx-vlm being installed — the model is useless without it). MAIN-ORIGIN ONLY.
    '/_api/generate/keyframe-model': async (req: Request) => {
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      if (req.method === 'GET') {
        // The GET builds availability by spawning subprocesses (import mlx_vlm is
        // heavy). Gate it same-origin so a cross-origin no-cors flood can't drive a
        // spawn-storm against the loopback server (DDR-183 security finding — the
        // sibling audio-search GET added this guard for the same reason). The probes
        // are also TTL-cached in gemma-models.ts as defence-in-depth.
        if (!sameOriginRead(req))
          return new Response('cross-origin read rejected', { status: 403 });
        const ollama = await ollamaStatus();
        return Response.json(
          {
            // Both runtimes' models in one list, each tagged with the runtime
            // it needs — the card enables the button for whichever runtime this
            // machine actually has, instead of a dead "Needs mlx-vlm".
            models: listScoutModels(ollama),
            downloading: keyframeDownload,
            mlxVlmAvailable: mlxVlmAvailable(),
            ffmpegAvailable: ffmpegAvailable(),
            // Setup routes that actually work on THIS machine, best first — no
            // `brew install` without Homebrew, no venv one-liner without
            // python3, and "start it" rather than "install it" when the binary
            // is already there. Computed from the SAME paths the probes check,
            // so the shown command and the detection can't drift.
            mlx: mlxSetup(),
            ollama: {
              ...ollama,
              recommendedModel: OLLAMA_RECOMMENDED_MODEL,
              pullCommand: `ollama pull ${OLLAMA_RECOMMENDED_MODEL}`,
              setup: ollamaSetupOptions(ollama),
            },
          },
          { headers: { 'Cache-Control': 'no-store' } }
        );
      }
      if (req.method === 'DELETE') {
        // Free a wedged download slot (a stalled HF connection) without waiting out
        // the 60-min abort timeout (DDR-183 F4). Same-origin write-gated.
        if (!sameOriginWrite(req))
          return new Response('cross-origin write rejected', { status: 403 });
        keyframeDownload = null;
        return Response.json({ cancelled: true }, { headers: { 'Cache-Control': 'no-store' } });
      }
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      if (!sameOriginWrite(req))
        return new Response('cross-origin write rejected', { status: 403 });
      const body = await readJson<{ id?: unknown }>(req, 4 * 1024);
      const id = typeof body?.id === 'string' ? body.id : '';
      // One route, two runtimes: an `ollama:` id pulls through the local Ollama
      // server, anything else is an mlx HF snapshot. Each gates on ITS OWN
      // runtime — an Ollama user must not be blocked by a missing mlx-vlm.
      const isOllama = Boolean(getOllamaModel(id));
      if (!isOllama && !listGemmaModels().some((m) => m.id === id))
        return new Response('unknown model id', { status: 400 });
      if (isOllama) {
        const status = await ollamaStatus();
        if (!status.available)
          return new Response('Ollama is not running — start it (`ollama serve`) and try again.', {
            status: 400,
          });
      } else if (!mlxVlmAvailable())
        return new Response(
          'mlx-vlm not installed — run the install command shown in Settings → Video. (Ollama users don’t need this download: `ollama pull` fetches its own models.)',
          {
            status: 400,
          }
        );
      if (keyframeDownload && !keyframeDownload.error)
        return new Response(`a download is already in progress (${keyframeDownload.id})`, {
          status: 409,
        });
      keyframeDownload = { id, received: 0, total: 0 };
      const run = isOllama ? pullOllamaModel : downloadGemmaModel;
      void run(
        id,
        (received, total) => {
          if (keyframeDownload && keyframeDownload.id === id) {
            keyframeDownload.received = received;
            keyframeDownload.total = total;
          }
        },
        AbortSignal.timeout(60 * 60_000) // multi-GB snapshots on a slow link
      )
        .then(() => {
          if (keyframeDownload?.id === id) keyframeDownload = null;
        })
        .catch((err) => {
          if (keyframeDownload?.id === id)
            keyframeDownload = {
              id,
              received: keyframeDownload.received,
              total: keyframeDownload.total,
              error: err instanceof Error ? err.message : 'download failed',
            };
        });
      return Response.json(
        { started: id },
        { status: 202, headers: { 'Cache-Control': 'no-store' } }
      );
    },

    '/_api/timeline-media': async (req: Request) => {
      // Task 7 (enhanced-video-editing) — filmstrip/waveform cache. Runtime
      // state under `_canvas-state/timeline-media/` (DDR-115). MAIN-ORIGIN only
      // (shell UI cache — not in CANVAS_SAFE_API / startCanvasServer routes).
      // DNS-rebinding guard on BOTH methods (security review 2026-07-30): under
      // rebinding sameOriginWrite passes (page origin == req origin == attacker
      // host), so a remote page could otherwise READ the cache (filmstrip JPEG
      // dataURLs of local footage → disclosure) or WRITE arbitrary JSON later
      // rendered as <img src> in the trusted shell. The loopback-host check is
      // the same backstop every sibling privileged route carries.
      if (!isTrustedRequestHost(req))
        return new Response('local request required (DNS-rebinding guard)', { status: 403 });
      const url = new URL(req.url);
      const key = url.searchParams.get('key') ?? '';
      if (req.method === 'GET') {
        const data = await api.timelineMediaLoad(key);
        if (!data) return Response.json({ ok: false }, { status: 404 });
        return Response.json({ ok: true, data }, { headers: { 'Cache-Control': 'no-store' } });
      }
      if (req.method === 'PUT' || req.method === 'POST') {
        if (!sameOriginWrite(req))
          return new Response('cross-origin write rejected', { status: 403 });
        const body = await readJson<Record<string, unknown>>(req, 8 * 1024 * 1024);
        if (!body) return new Response('body required', { status: 400 });
        const ok = await api.timelineMediaSave(key, body);
        return Response.json({ ok }, { status: ok ? 200 : 400 });
      }
      return new Response('Method not allowed', { status: 405 });
    },

    '/_canvas-state': async (req: Request) => {
      const url = new URL(req.url);
      if (req.method === 'GET') {
        const file = url.searchParams.get('file');
        if (!file) return new Response('file query param required', { status: 400 });
        const state = await api.loadCanvasState(file);
        return Response.json(state ?? {}, { headers: { 'Cache-Control': 'no-store' } });
      }
      if (req.method === 'POST') {
        const body = await readJson<{ file?: string }>(req);
        if (!body || typeof body.file !== 'string' || !body.file) {
          return new Response('body must include file (string)', { status: 400 });
        }
        await api.saveCanvasState(body.file, body as Record<string, unknown>);
        return new Response(null, { status: 204 });
      }
      return new Response('Method not allowed', { status: 405 });
    },

    '/_hmr': async (req: Request) => {
      // Hint endpoint — the build:watch process POSTs `{ type, path, hash }`
      // after a rebuild; we forward it to all WS clients. Body is opaque; we
      // just emit on the bus and ws.ts handles broadcast.
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      const body = await readJson<{ type: string; path?: string; hash?: number }>(req);
      if (!body || typeof body.type !== 'string') return new Response('bad body', { status: 400 });
      ctx.bus.emit('hmr', body);
      return new Response(null, { status: 204 });
    },

    // DDR-247 — the studio page names who may frame it. It used to say
    // nothing, so any site could frame a signed-in studio (clickjacking).
    // Nothing legitimate frames it cross-origin: the desktop navigates its
    // webview to it top-level and every studio iframe is a canvas shell. The
    // shell origins stay listed; the configured embedders are added ONLY for
    // the read-only `?embed=1` view — the full studio is never theirs to frame.
    '/': (req: Request) => serveStudioPage(req),
    '/index.html': (req: Request) => serveStudioPage(req),
  } satisfies Record<string, (req: Request) => Response | Promise<Response>>;

  // V2-2.5 — one map: the table's exact paths, then the legacy keys (the order the spread had).
  // A table path that is also a legacy key would be dropped by this spread without a word, so the
  // table is checked here, at construction, and the server refuses to boot on a problem — the
  // same fail-loud posture as the containment boot-assert (test/routes-table.test.ts).
  const routeProblems = checkRouteTable({
    specs: tableSpecs,
    legacyKeys: Object.keys(legacyRoutes),
    readOnlyAllowedWrites: READ_ONLY_ALLOWED_WRITES,
    readOnlyAllowedPatterns: READ_ONLY_ALLOWED_WRITE_PATTERNS,
  });
  if (routeProblems.length > 0)
    throw new Error(`[studio] the route table is unsound:\n  ${routeProblems.join('\n  ')}`);
  // #164 B4 — the legacy writes claim like the table's (claimingLegacyRoutes); the keys are unchanged
  const routes = { ...laneRoutes.exact, ...claimingLegacyRoutes(legacyRoutes, runs) };

  // Named `handleFallthrough`, not `fetch` — a same-named local function shadows
  // the global `fetch` for every call site in this module's scope, which is how
  // the `/_api/report` route ended up calling itself instead of the network (see
  // the `globalThis.fetch` comment on that route; RCA issue-report-a-bug-http-500).
  async function handleFallthrough(req: Request): Promise<Response> {
    try {
      const laneResponse = laneRoutes.dynamic(req);
      if (laneResponse) return await laneResponse;
      const url = new URL(req.url);
      const pathname = url.pathname;

      // Phase 6 — POST /_api/comments/<id>/reply. Dynamic path, so it lives in
      // the fall-through instead of the static `routes` map. `<id>` is the
      // c_<hex> id of the parent comment; body is `{ body, author? }`. Bodies
      // share the same 4000-char cap as a top-level comment.
      // V2-2.17 — GET /_api/thumb/<key> (contract V2-1.17 §5.3, R4–R6). Main origin only: absent
      // from CANVAS_SAFE_API and the canvas routes map, so the canvas and capture origins 403 it
      // at their door. Unreferenced and missing keys are the same 404.
      const thumbMatch = /^\/_api\/thumb\/([^/]*)$/.exec(pathname);
      if (thumbMatch) {
        if (req.method !== 'GET' && req.method !== 'HEAD')
          return new Response('Method not allowed', { status: 405 });
        if (!sameOriginRead(req)) return new Response('cross-origin rejected', { status: 403 });
        if (!isTrustedRequestHost(req))
          return new Response('local request required (DNS-rebinding guard)', { status: 403 });
        return thumbMatch[1] ? thumbResponse(thumbs, thumbMatch[1]) : thumbNotFound();
      }

      const replyMatch = pathname.match(/^\/_api\/comments\/([A-Za-z0-9_]+)\/reply$/);
      if (replyMatch) {
        if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
        const id = replyMatch[1] ?? '';
        const body = await readJson<{ body?: string; author?: string }>(req);
        if (!body || typeof body.body !== 'string' || !body.body.trim()) {
          return new Response('body.body required', { status: 400 });
        }
        // In a cell the proxy vouches who is replying; a body cannot claim
        // somebody else (and the cell's git identity is the machine's).
        const vouched = isWorkspaceMode() ? req.headers.get('x-maude-user') : null;
        const next = await api.commentsAddReply(id, {
          body: body.body,
          author: vouched || (typeof body.author === 'string' ? body.author : undefined),
        });
        if (!next) return new Response('Not found', { status: 404 });
        return Response.json(next, { headers: { 'Cache-Control': 'no-store' } });
      }

      // Bundled client assets (preferred path — bundle from dist/).
      if (pathname.startsWith('/_client/')) {
        // Try dist/ first (built bundle + styles), fall back to client/ (raw source files).
        return serveClientAsset(decodeURIComponent(pathname.slice('/_client/'.length)));
      }

      // React 19 runtime bundles for TSX canvases. The browser pulls these
      // through the importmap in _canvas-shell.html — each bundle is a single
      // package (react, react-dom/client, jsx-runtime, jsx-dev-runtime),
      // built once on first request, cached in-process for the session.
      if (pathname.startsWith('/_canvas-runtime/')) {
        const slugWithExt = decodeURIComponent(pathname.slice('/_canvas-runtime/'.length));
        // #169 T8.1c — the shared canvas-lib module, by the content hash the shell's importmap
        // names (the current build or one of the last few). Immutable: new bytes get a new URL.
        const libHash = SHARED_LIB_SLUG_RE.exec(slugWithExt)?.[1];
        if (libHash) {
          const lib = sharedCanvasLibByHash(libHash);
          if (!lib) return new Response('Not found', { status: 404 });
          const etag = `"${lib.hash}"`;
          const headers = {
            'Content-Type': 'application/javascript; charset=utf-8',
            ETag: etag,
            'Cache-Control': 'public, max-age=31536000, immutable',
            'X-Content-Type-Options': 'nosniff',
          };
          if (req.headers.get('if-none-match') === etag)
            return new Response(null, { status: 304, headers });
          return new Response(lib.bytes, { status: 200, headers });
        }
        const pkg = packageForSlug(slugWithExt);
        if (!pkg) return new Response('Not found', { status: 404 });
        try {
          const bundle = await getRuntimeBundle(pkg);
          const ifNoneMatch = req.headers.get('if-none-match');
          if (ifNoneMatch === bundle.etag) {
            return new Response(null, {
              status: 304,
              headers: { ETag: bundle.etag, 'Cache-Control': 'no-cache' },
            });
          }
          return new Response(bundle.js, {
            status: 200,
            headers: {
              'Content-Type': 'application/javascript; charset=utf-8',
              ETag: bundle.etag,
              'Cache-Control': 'no-cache',
            },
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return new Response(`Runtime bundle error: ${msg}`, { status: 500 });
        }
      }

      // Canvas mount harness — served for iframes pointing at a .tsx canvas.
      // Static template ships under plugins/design/templates/_shell.html.
      // Query parameter ?canvas=<path-relative-to-designRoot> tells the shell
      // which canvas to import + mount. See plugins/design/templates/_shell.html.
      if (pathname === '/_canvas-shell.html' || pathname === '/_canvas-shell') {
        // V2-2.8 S9 (V2-1.16 L21) — only the MAIN listener reaches this branch
        // (the canvas and capture listeners answer the shell themselves, in
        // server.ts). While the split is on, every request here goes to the
        // read-only capture origin, Maude's own local harnesses included (see
        // captureRedirect) — so what follows serves a shell only when the
        // split is OFF.
        // gate-b-c4 — the photo-bg-remove harness (exactly `?canvas=_photo/<slug>.bgremove.tsx
        // &nonce=<the helper's one-time nonce>`, gate-b-c4c) renders on the INTERACTIVE canvas
        // origin (it needs that origin's asset + photo-edit writes); the main origin sends it
        // there with the frame's capability, which a local helper cannot mint itself.
        const toHarness = bgRemoveRedirect(url, req);
        if (toHarness) return toHarness;
        const toCapture = captureRedirect(url, req);
        if (toCapture) return toCapture;
        // The segregated canvas origin (server.ts) calls serveCanvasShell(true)
        // directly with CSP always on; on the legacy main origin the CSP stays
        // env-gated (MAUDE_CSP_POC) for the POC / backwards-compat. A capture
        // render (?hide-chrome=1) that still lands here ALWAYS gets the
        // network-locked capture CSP so it can't SSRF/exfil (attacker F1).
        const capture = url.searchParams.get('hide-chrome') === '1';
        // sec-loopback-bearer §7.3 — the shell is exempt from the key; a caller that sent none gets
        // the bare shell (nothing about the canvas it names)
        return serveCanvasShell(
          process.env.MAUDE_CSP_POC === '1',
          capture,
          url.searchParams,
          req,
          !authenticatedCaller(req)
        );
      }

      // DDR-150 dogfood — canvas-relative assets alias. A comp's
      // `<Video src="assets/x.mp4">` resolves against the iframe root →
      // `/assets/x.mp4`; serve `designRoot/assets/x.mp4` (flat sha8-named
      // uploads, media extensions only — mirrors isCanvasSafeRoute's gate on
      // the canvas origin). Without this, every src the timeline insert /
      // replace / assemble writers emit 404'd in the Player.
      if (pathname.startsWith('/assets/')) {
        // DNS rebinding (Phase 2 gate) — the same Host check as the repo-file lane below.
        if (!isTrustedRequestHost(req)) return new Response('Forbidden', { status: 403 });
        let name = '';
        try {
          name = decodeURIComponent(pathname.slice('/assets/'.length));
        } catch {
          return new Response('Bad request', { status: 400 });
        }
        // DDR-173 (Phase 3 / T12) — brand-logo assets live one level down at
        // `assets/logos/<sha8>.<ext>` (DDR-141's own convention). This is the
        // ONE legitimate subdirectory allowed here, matched by its own exact,
        // closed-charset shape — not a general "any subdirectory" opt-in,
        // which would widen this route's containment beyond what DDR-141
        // actually calls for.
        const isFlat =
          name &&
          !name.includes('/') &&
          !name.includes('\\') &&
          !name.includes('..') &&
          !name.startsWith('_') &&
          CANVAS_ASSET_EXTS.has(ext(name));
        const isLogoSubdir = /^logos\/[a-z0-9]{8}\.(svg|png)$/.test(name);
        if (isFlat || isLogoSubdir) {
          const abs = join(ctx.paths.designRoot, 'assets', name);
          // A cell's disk is a cache — absent here may still be servable.
          if (!(await Bun.file(abs).exists())) {
            return materializedOr404(ctx.paths.designRoot, abs, req);
          }
          // Range-aware for video/audio (scrubbing + WKWebView compat).
          if (RANGE_MEDIA_EXTS.has(ext(name))) {
            return serveMediaFile(abs, req, { 'X-Content-Type-Options': 'nosniff' });
          }
          // B2 — the SAME caching policy as every other static lane. This
          // route is the one a canvas's photographs actually come down, so
          // `no-store` here is the difference between a teammate re-fetching
          // 266 MB of media on every pan and re-fetching none of it. Content-
          // addressed names (`<sha8>.<ext>`, which is what every writer emits)
          // are immutable by construction; anything else revalidates.
          return serveFile(abs, { 'X-Content-Type-Options': 'nosniff' });
        }
      }

      // Phase 4 (feature-whiteboard-annotation-improvements) — bundled sticker
      // PNGs, served from MAUDE's OWN STICKERS_DIR (paths.ts, DDR-045), never
      // the served project's designRoot (unlike /assets/ above). MAIN-ORIGIN
      // ONLY: absent from CANVAS_SAFE_API + startCanvasServer's own routes
      // object (server.ts) — a canvas-origin request 404s via isCanvasSafeRoute
      // before ever reaching here (dual-allowlist, DDR-054/DDR-088).
      if (pathname.startsWith('/_stickers/')) {
        const rest = pathname.slice('/_stickers/'.length);
        let decoded = '';
        try {
          decoded = decodeURIComponent(rest);
        } catch {
          return new Response('Bad request', { status: 400 });
        }
        const parts = decoded.split('/');
        const [pack, name] = parts;
        if (
          parts.length === 2 &&
          pack &&
          name &&
          /^[a-z0-9-]+$/.test(pack) &&
          !name.includes('..') &&
          !name.includes('/') &&
          !name.includes('\\') &&
          ext(name) === '.png'
        ) {
          const abs = join(STICKERS_DIR, pack, name);
          const f = Bun.file(abs);
          if (await f.exists()) {
            return new Response(f, {
              headers: {
                'Content-Type': 'image/png',
                'Cache-Control': 'public, max-age=31536000, immutable', // bundled with this maude version, never changes at this URL
                'X-Content-Type-Options': 'nosniff',
              },
            });
          }
          return new Response('Not found', { status: 404 });
        }
        return new Response('Not found', { status: 404 });
      }

      // DDR-166 Phase 1 / T2 — bundled Maude-product media (the intro
      // showreel), served from MAUDE's OWN MEDIA_DIR (paths.ts, DDR-045),
      // never the served project's designRoot — every user of the canvas
      // browser sees the same intro regardless of which project is open.
      // Same shape as /_stickers/ above: MAIN-ORIGIN ONLY (absent from
      // CANVAS_SAFE_API + startCanvasServer's routes), Range-capable via
      // serveMediaFile (the wizard/Help player needs to scrub).
      if (pathname.startsWith('/_media/')) {
        const name = pathname.slice('/_media/'.length);
        let decoded = '';
        try {
          decoded = decodeURIComponent(name);
        } catch {
          return new Response('Bad request', { status: 400 });
        }
        if (
          decoded &&
          !decoded.includes('..') &&
          !decoded.includes('/') &&
          !decoded.includes('\\') &&
          RANGE_MEDIA_EXTS.has(ext(decoded))
        ) {
          const abs = join(MEDIA_DIR, decoded);
          if (await Bun.file(abs).exists()) {
            return serveMediaFile(abs, req, {
              'Cache-Control': 'public, max-age=31536000, immutable', // bundled with this maude version, never changes at this URL
              'X-Content-Type-Options': 'nosniff',
            });
          }
        }
        return new Response('Not found', { status: 404 });
      }

      // Fall-through: serve user repo files (designRoot + everything under repoRoot).
      // DNS rebinding (Phase 2 gate): a rebound page talks to this port with its own
      // name in Host, and this lane serves `/.env`, `/.git/config`, `/.ai/**` — the same
      // loopback-or-vouched-cell check the API routes use (`isTrustedRequestHost`).
      if (!isTrustedRequestHost(req)) return new Response('Forbidden', { status: 403 });
      const fp = safePathUnderRoot(req.url, ctx.paths.repoRoot);
      if (!fp) return new Response('Forbidden', { status: 403 });
      // V2-8.9 re-check 2 H-a — no dot path outside the design root (static-lane.ts).
      if (isRefusedDotPath(fp, ctx.paths.repoRoot, ctx.paths.designRoot))
        return new Response('Not found', { status: 404 });

      const file = Bun.file(fp);
      const exists = await file.exists();
      if (!exists) {
        // A cell's disk is a cache: the bytes may be in the bucket and not
        // here. Only under the design root — the repo's other files are not
        // the file plane's.
        if (isUnderOrEqual(fp, ctx.paths.designRoot)) {
          return materializedOr404(ctx.paths.designRoot, fp, req);
        }
        return new Response('Not found', { status: 404 });
      }

      const e = ext(fp);
      const underDesignRoot = isUnderOrEqual(fp, ctx.paths.designRoot);
      // .tsx under designRoot is a canvas — transpile + emit locator, return JS.
      if (e === '.tsx' && underDesignRoot) {
        const built = await serveCanvasTsx(
          fp,
          req,
          ctx,
          join(ctx.paths.designRoot, '_locator.json'),
          undefined,
          canvasInputsGate(req)
        );
        // G-D3 S2 — on the MAIN origin, with the split on, the build is text (asRepoText): the
        // canvas executes on the canvas origin. Split OFF, the main origin is where canvases run.
        return currentFrame() === undefined && ctx.canvasOrigin ? asRepoText(built) : built;
      }
      // Video/audio get Range support (scrubbing + WKWebView compat) — the
      // `/.design/assets/…` form comps reference goes through here.
      if (RANGE_MEDIA_EXTS.has(e)) {
        return serveMediaFile(fp, req, { 'X-Content-Type-Options': 'nosniff' });
      }
      // Bun.file streams transparently for binary content.
      //
      // B2 — THIS is the lane a design system's own photographs and webfonts
      // come down (`system/<ds>/assets/graphics/camo-bg.png`, 446 kB;
      // `…/fonts/*.woff2`). `no-store` here meant a teammate re-downloaded all
      // of it on every pan, across the internet, on a project whose media is
      // 266 MB. Verified against the real one after the first cloud deploy said
      // `no-store` on exactly these files.
      //
      // `cacheControlFor` gives content-addressed names a year and everything
      // else a revalidation — so a designer editing `hero.png` in place still
      // sees the edit, at the cost of a 304 rather than the file.
      const policy = cacheControlFor(fp);
      return new Response(file, {
        headers: {
          // G-D2 C1 — a repo `.js`/`.mjs` is text on the main origin (repoFileContentType).
          'Content-Type': repoFileContentType(e, { mainOrigin: currentFrame() === undefined }),
          'Cache-Control': policy.cacheControl,
          ...(policy.addEtag
            ? {
                ETag: `W/"${file.size.toString(16)}-${Math.trunc(file.lastModified).toString(16)}"`,
              }
            : {}),
          // DDR-088 follow-up — never let a browser MIME-sniff a served file
          // (e.g. an uploaded GIF/WEBP polyglot) into a richer type. Assets are
          // only referenced via <image href> + the canvas CSP blocks script, so
          // this is defense-in-depth on the static lane.
          'X-Content-Type-Options': 'nosniff',
          // …and `nosniff` is not enough for the one type that is a DOCUMENT
          // whether you sniff it or not. See INERT_DOCUMENT_CSP: an SVG
          // NAVIGATED TO is a page with `<script>` in it, executing on this
          // origin, and "the canvas CSP blocks script" above is true only of
          // the shell — not of the asset served on its own. A repo `.html` is
          // the same case on the privileged origin (REPO_HTML_CSP).
          ...documentCsp(e),
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return new Response(`Server error: ${msg}`, { status: 500 });
    }
  }

  function serveStudioPage(req: Request): Promise<Response> {
    // 2.0.7 — on the canvas origin's site, or WebKit strips every frame's capability (studio-page-host.ts).
    const sameSite = studioPageHostRedirect(req, {
      canvasOrigin: ctx.canvasOrigin,
      mainOrigin: ctx.mainOrigin,
      workspace: isWorkspaceMode(),
    });
    if (sameSite) return Promise.resolve(sameSite);
    let embed = false;
    try {
      embed = new URL(req.url).searchParams.get('embed') === '1';
    } catch {
      /* no usable URL — the ordinary page */
    }
    // G-D2 C1 — a fresh nonce per response: the page's script policy (studioPageCsp).
    const nonce = randomBytes(18).toString('base64');
    return serveIndexHtml(
      {
        'Content-Security-Policy': studioPageCsp(
          ctx.mainOrigin,
          embed ? (ctx.embedOrigins ?? []) : [],
          {
            embed,
            canvasOrigin: ctx.canvasOrigin,
            nonce,
          }
        ),
      },
      { nonce }
    );
  }

  /**
   * V2-2.8 S9 (V2-1.16 L21, decision `v2-2.8-read-only-capture-origin`) —
   * headless renders (⌘E export via `canvasShellUrl`, `maude design
   * screenshot`, smoke, perf, canvas-rects, visual-sanity, older CLIs) load the
   * shell from the MAIN origin, where tenant canvas code (DDR-054) is
   * same-origin with every privileged route and passes `sameOriginWrite` +
   * `isTrustedRequestHost`. While the split is on, every such request gets a
   * 307 to the read-only capture origin (server.ts
   * `startCanvasServer(0, { capture: true })`) — same
   * route table, GET/HEAD only, no upgrades, strict CSP; the capture origin's
   * own `isCanvasSafeRoute` door then refuses whatever it must not serve.
   *
   * FAIL CLOSED: every main-origin shell request redirects. The shell builds
   * its module URL from the REQUEST's `designRel` + `canvas` (and loads
   * `tokens`/`components`/`layout`/`sha` too), so predicting which module a
   * URL will load and redirecting "only the dangerous ones" fails open on any
   * input the prediction misreads (V2-2.8 security review).
   *
   * NO exceptions — Maude's own local harnesses included (V2-2.4b gate). They
   * used to stay here on direct navigation as "generated on this machine", but
   * the AI agent is on this machine too: it can write `_draw/x.proof.tsx`
   * itself and open it with an auto-approved verb, and even a helper-generated
   * proof mounts model-authored SVG. `maude design draw-proof` therefore
   * renders on the capture origin like every other capture, and
   * `photo-bg-remove` opens its harness on the canvas origin directly (it
   * needs that origin's canvas-safe asset + photo-edit writes). Both reach
   * their module through the exact `LOCAL_HARNESS` shape `isCanvasSafeRoute`
   * admits under the runtime dirs. Nothing is redirected when the split is off
   * or in a cell (no capture listener; a cell's proxy never routes the
   * main-origin shell).
   */
  const LOCAL_HARNESS =
    /^_(?:draw\/[a-z0-9_][a-z0-9._-]*\.proof|photo\/[a-z0-9_][a-z0-9._-]*\.bgremove)\.tsx$/;
  const BG_REMOVE_HARNESS = /^_photo\/[a-z0-9_][a-z0-9._-]*\.bgremove\.tsx$/;
  const HARNESS_NONCE = /^[0-9a-f]{32}$/;
  const HARNESS_NONCE_LINE = /^\/\/ maude-harness-nonce: ([0-9a-f]{32})$/m;
  function bgRemoveRedirect(url: URL, req: Request): Response | null {
    if (!ctx.canvasOrigin || isWorkspaceMode()) return null;
    // gate-b-c4c — exactly {canvas, nonce}: the helper's one-time nonce, which it also wrote into
    // the harness it generated. The harness name is the photo's hash (guessable), so without the
    // nonce any canvas could frame this URL, land on its OWN origin with the capability in the
    // URL and read it from `iframe.contentWindow.location`. Canvas code cannot read the nonce:
    // the harness module is served only inside the harness's own frame.
    const keys = [...url.searchParams.keys()].sort();
    if (keys.length !== 2 || keys[0] !== 'canvas' || keys[1] !== 'nonce') return null;
    const rel = url.searchParams.get('canvas') ?? '';
    const nonce = url.searchParams.get('nonce') ?? '';
    if (!BG_REMOVE_HARNESS.test(rel) || !HARNESS_NONCE.test(nonce)) return null;
    // Belt over the nonce: only a navigation the user agent started itself (agent-browser's
    // `open` — `none`; no header from a non-browser client). A canvas's iframe is `same-site`.
    if (!startedByUserAgent(req)) return null;
    // gate-b-c4b (lead: Option A) — the frame spans the harness AND every canvas that uses the
    // photo it processes (`source=` in the generated harness): it must read that photo and write
    // its every-use edit, which only a frame that may edit every user of the photo may. The
    // harness is local runtime state (`_photo/`, never synced); no other exception.
    let text: string;
    try {
      text = readFileSync(join(ctx.paths.designRoot, rel), 'utf8');
    } catch {
      return null;
    }
    const want = HARNESS_NONCE_LINE.exec(text)?.[1];
    if (!want || !timingSafeEqual(Buffer.from(want), Buffer.from(nonce))) return null;
    const source =
      /\bsource=["'](assets\/[0-9a-f]{8,64}\.[A-Za-z0-9]{1,8})["']/.exec(text)?.[1] ?? null;
    // gate-b-c4c — `.tsx` canvases only: `assetReferrers` is a text match, so it also names a
    // stylesheet or a note that mentions the photo (it already skips `_` first segments).
    const users = source
      ? assetReferrers(
          diskProjectReader(ctx.paths.designRoot, () => String(Date.now())),
          source
        ).filter((u) => u.endsWith('.tsx'))
      : [];
    const fc = frameCapFor(req, [rel, ...users]);
    if (!fc) return null;
    const qs = new URLSearchParams({ canvas: rel, [FRAME_PARAM]: fc });
    return new Response(null, {
      status: 307,
      headers: {
        Location: `${ctx.canvasOrigin}/_canvas-shell.html?${qs.toString()}`,
        'Cache-Control': 'no-store',
      },
    });
  }

  /**
   * gate-b-c4d — Fetch Metadata: did the user agent start this request itself (a typed URL, an
   * automation `goto`/`open` — `none`), did one of this origin's own pages (`same-origin`), or is it
   * a non-browser client (no header)? Anything else was started by another site — and every
   * canvas runs on one (the canvas and capture origins are other ports: `same-site`).
   */
  function startedByUserAgent(req: Request): boolean {
    const site = req.headers.get('sec-fetch-site');
    return site === null || site === 'none' || site === 'same-origin';
  }

  /**
   * sec-loopback-bearer §7.3 — did this main-origin request carry the key or the page's session? The
   * shell routes are exempt from the key (every headless capture follows their 307), so the gate only
   * records what it saw. Outside required mode every caller counts (phase 1).
   */
  function authenticatedCaller(req: Request): boolean {
    return !apiKeyRequired() || requestCredential(req) !== null;
  }

  /** The canvas's design-system stylesheets for a shell URL that names none; null on any failure. */
  function shellDsParamsSafe(rel: string): ShellDsParams | null {
    try {
      return shellDsParams(ctx.paths.designRoot, rel);
    } catch {
      return null; // a broken system file must never take the capture down
    }
  }

  function captureRedirect(url: URL, req: Request): Response | null {
    return captureRedirectFor(url, authenticatedCaller(req) && startedByUserAgent(req), req);
  }

  /**
   * The 307 to the capture origin. `mint` = the redirect may carry a frame capability for the canvas
   * the URL names (an authenticated caller the user agent started, or the server itself).
   */
  function captureRedirectFor(url: URL, mint: boolean, req?: Request): Response | null {
    if (!ctx.captureOrigin) return null;
    // gate-b-c4 — the capture is a frame too: scoped to the canvas the URL names (a server-minted
    // capability; a URL naming no canvas, or a bad path, goes frame-less and reads nothing).
    const search = new URLSearchParams(url.search);
    search.delete(FRAME_PARAM);
    // gate-b-c4c — a bg-remove nonce that did not mint the harness frame is not forwarded.
    search.delete('nonce');
    // `frame` names the canvas of a shell that imports its module itself (a thumbnail tile).
    const named = search.get('canvas') ?? search.get('frame');
    const rel = named ? toDesignRel(named, designRel) : null;
    // gate-b-c4d — minted only for a navigation the user agent or this origin started. Canvas A
    // running in a capture could otherwise `window.open` this URL for canvas B: the popup lands
    // on A's own (capture) origin, A reads `fc` from its `location` and reads B as the owner. Such
    // a request (`same-site`) still redirects — frame-less, so the capture reads nothing. So does a
    // caller with no key on a key-required server (sec-loopback-bearer §7.3).
    const fc = rel && mint ? frameCapFor(req, [rel]) : null;
    if (fc) search.set(FRAME_PARAM, fc);
    // A capture that names a canvas and no stylesheets (every headless helper: screenshot, smoke,
    // canvas-rects) gets the ones the studio would hand that canvas — else the shell links nothing and
    // the capture comes out unstyled. A caller that names its own (the exporters) keeps them.
    if (rel && search.has('canvas') && !search.has('tokens') && !search.has('components')) {
      const ds = shellDsParamsSafe(rel);
      if (ds?.tokens) search.set('tokens', ds.tokens);
      if (ds?.components) search.set('components', ds.components);
      if (ds?.layout && !search.has('layout')) search.set('layout', ds.layout);
    }
    const qs = search.toString();
    return new Response(null, {
      status: 307,
      headers: {
        Location: `${ctx.captureOrigin}/_canvas-shell.html${qs ? `?${qs}` : ''}`,
        'Cache-Control': 'no-store',
      },
    });
  }

  // sec-loopback-bearer §7.3 — the server's own headless captures (exporters, thumbnails) open the
  // capture origin directly: in required mode a child browser carries no key, so the redirect is
  // resolved here, with the capability minted for the server's own (local) subject.
  setLocalCaptureResolver((raw) => {
    if (!apiKeyRequired()) return raw;
    try {
      const u = new URL(raw);
      if (u.pathname !== '/_canvas-shell.html' && u.pathname !== '/_canvas-shell') return raw;
      return captureRedirectFor(u, true)?.headers.get('Location') ?? raw;
    } catch {
      return raw;
    }
  });

  /** The meta lane of the canvas a `?sha=` shell renders, or null (no sha, no such lane, bad path). */
  async function versionMetaFor(query?: URLSearchParams): Promise<string | null> {
    const ref = query?.get('sha');
    const canvasParam = query?.get('canvas');
    if (!ref || !canvasParam) return null;
    // The shell's own normalisation (designRoot-relative OR repo-relative), confined to the design root.
    const clean = canvasParam.replace(/^\/+/, '');
    const designRel = ctx.paths.designRel.replace(/^\/+|\/+$/g, '');
    const rel = clean.startsWith(`${designRel}/`) ? clean.slice(designRel.length + 1) : clean;
    const abs = resolve(ctx.paths.designRoot, rel);
    if (!abs.startsWith(ctx.paths.designRoot + sep) || !/\.tsx$/i.test(abs)) return null;
    const repoRel = relative(ctx.paths.repoRoot, abs).replace(/\\/g, '/');
    return laneAtRef(versionReaders(ctx), repoRel, ref, 'meta');
  }

  /**
   * gate-b-c4c — may this request's access (on the canvas / capture listeners: narrowed to its
   * frame) read the canvas a shell query names? The shell document itself is frame-less, so what
   * it inlines about that canvas (a past version's meta, its `dsPairing` aliases) needs this. Both
   * normalisations the two readers use are asked — this server's design root (`versionMetaFor`)
   * and the query's own `designRel` (`pairingCssFor`) — so neither reads a canvas the other did
   * not check. A query naming no canvas inlines nothing about one.
   */
  function shellCanvasVisible(req: Request, query?: URLSearchParams): boolean {
    const raw = query?.get('canvas');
    if (!raw) return true;
    const access = accessOf(req);
    const clean = raw.replace(/^\/+/, '');
    for (const root of [ctx.paths.designRel, query?.get('designRel') || '.design']) {
      const d = root.replace(/^\/+|\/+$/g, '');
      const rel = d && clean.startsWith(`${d}/`) ? clean.slice(d.length + 1) : clean;
      const abs = resolve(ctx.paths.designRoot, rel);
      if (!abs.startsWith(ctx.paths.designRoot + sep)) continue; // neither reader reads it
      if (!access.seesCanvas(relative(ctx.paths.designRoot, abs).split(sep).join('/')))
        return false;
    }
    return true;
  }

  async function serveCanvasShell(
    applyCsp: boolean,
    capture: boolean,
    query: URLSearchParams | undefined,
    req: Request,
    bare = false
  ): Promise<Response> {
    // `comment-mount.js` is versioned for the same reason as the studio page's
    // bundle (see `serveIndexHtml`): a fixed URL outlives a release in any
    // cache in front of the canvas origin. Replaced BEFORE the CSP hashes are
    // taken over the inline scripts, so the policy matches what is served.
    const mount = Bun.file(join(DIST_DIR, 'comment-mount.js'));
    const mountV = (await mount.exists())
      ? `?v=${mount.size.toString(16)}-${Math.trunc(mount.lastModified).toString(16)}`
      : '';
    const template = (await Bun.file(join(TEMPLATES_DIR, '_shell.html')).text()).replace(
      "'/_client/comment-mount.js'",
      `'/_client/comment-mount.js${mountV}'`
    );
    // #169 T8.1c — `@maude/canvas-lib` → the shared module, under the same answer the canvas builds
    // get (`sharedLibForCanvas`); before the CSP hashes the importmap script.
    const sharedLib = await sharedLibForCanvas();
    const shellHtml = sharedLib ? withSharedCanvasLib(template, sharedLib.url) : template;
    // Inject inspector overlay — Cmd+Click selection + add-comment flow, then the canvas
    // system's schema fallbacks (V2-1.13 §5.5 P-2: only the roles/classes it never declares,
    // inline — both canvas CSPs allow inline styles, so no new route).
    // S1.11 — a past version (`?sha=`) carries its own meta lane (V2-1.9 §5.6): injected here,
    // BEFORE the CSP hashes the inline scripts, escaped for a script tag (past meta is peer-authored).
    // S10.4b — the past meta also carries that version's `dsPairing` aliases into the fallback slot.
    // gate-b-c4c — only for a request that sees the named canvas: canvas A's code could otherwise
    // fetch this document for B and read B's meta. Anyone else gets the bare shell (the canvas's
    // module is refused to that frame anyway).
    const withInspector = inspect().injectInspector(shellHtml);
    let injected = withInspector;
    if (!bare && shellCanvasVisible(req, query)) {
      const pastMeta = await versionMetaFor(query);
      injected = injectVersionMeta(
        injectFallbacks(
          withInspector,
          ctx.paths.designRoot,
          ctx.cfg as unknown as Record<string, unknown>,
          query,
          pastMeta
        ),
        pastMeta
      );
    }
    const headers: Record<string, string> = {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    };
    // A capture render (⌘E export / screenshot) ALWAYS carries the network-locked
    // capture CSP, even on the main origin where the normal shell CSP is off —
    // this is the SSRF/exfil boundary the export otherwise lacked (attacker F1).
    if (capture) headers['Content-Security-Policy'] = cspForCapture();
    else if (applyCsp)
      headers['Content-Security-Policy'] = cspForCanvasShell(
        injected,
        ctx.mainOrigin,
        ctx.embedOrigins
      );
    return new Response(injected, { headers });
  }

  // Canvas assets the segregated origin may serve out of designRoot. Excludes
  // `.json` so no `*.meta.json` / `config.json` / `_comments/*.json` leaks via
  // the static lane (canvas-meta goes through the gated /_api route instead).
  const CANVAS_ASSET_EXTS = new Set([
    '.tsx',
    '.css',
    '.svg',
    '.png',
    '.jpg',
    '.jpeg',
    '.gif',
    '.webp',
    '.ico',
    '.woff',
    '.woff2',
    '.ttf',
    '.otf',
    // DDR-148 — video/audio media a video-comp `<Video>`/`<Audio>` loads from
    // assets/. Served like images (inert static bytes, `nosniff`, no script
    // execution under the canvas CSP) — the same read grant, widened for media.
    '.mp4',
    '.m4v',
    '.mov',
    '.webm',
    '.mp3',
    '.wav',
    '.m4a',
    '.ogg',
  ]);

  // The canvas fall-through's exact paths: the hand-listed CANVAS_SAFE_API (module level, after
  // createHttp — V2-2.5 moved it there verbatim so a test can read it) plus the table's
  // `origin: 'canvas'` specs. test/canvas-origin-parity.test.ts holds it to the canvas map.
  const canvasSafeApi = new Set([...CANVAS_SAFE_API, ...laneRoutes.canvasPaths]);

  function isCanvasSafeRoute(pathname: string): boolean {
    // A1/A2 (DDR-060 F1 re-audit, phase-9.1-t2-f1-cross-origin-reaudit.md) —
    // DECODE + NORMALIZE before gating. `URL.pathname` preserves `%2f` (it does
    // NOT decode it to `/`), so a raw allowlist check on the encoded path is
    // fooled: `/.design/..%2fsite%2fx.css` reads as ONE opaque segment under the
    // designRoot with an asset ext (the `_`-segment + ext checks see no literal
    // slash to split on), yet `safePathUnderRoot` later DECODES the same `%2f`,
    // turns `..%2f` into a real `../`, and climbs out of the designRoot — re-
    // confined only to repoRoot. That decode mismatch let a hub-pushed canvas
    // read any repo `.tsx`/`.css`/`.svg`/font + `_history` snapshots. Decoding
    // here makes the gate agree with the resolver: `..%2f` → `../`, normalize
    // collapses it, and the path no longer matches designPrefix → 403. A
    // malformed escape (`%ZZ`) throws → reject. This gate runs ONLY on the
    // segregated canvas origin (server.ts), so the main origin is untouched.
    let safe: string;
    try {
      safe = posix.normalize(decodeURIComponent(pathname));
    } catch {
      return false;
    }
    if (safe === '/_canvas-shell.html' || safe === '/_canvas-shell') return true;
    if (safe === '/_health') return true;
    if (safe === '/_client/comment-mount.js') return true;
    // Canvas-chrome stylesheets (composer / thread / pin / cursor CSS). Inert
    // static assets from the dev-server distribution — no secrets, no code
    // exec, no repo content. Without this the cross-origin canvas 403s e.g.
    // `/_client/comments-overlay.css`, so the in-iframe comment composer renders
    // unstyled and, missing `position: fixed`, collapses to the top-left (0,0).
    // Allowed by pattern (not per-file) so future chrome CSS can't silently
    // regress the same way.
    if (safe.startsWith('/_client/') && ext(safe) === '.css') return true;
    if (safe.startsWith('/_canvas-runtime/')) return true;
    // Collab + display-data endpoints the canvas runtime legitimately calls from
    // inside the iframe. All are reads or inert collab writes (annotations SVG,
    // comment replies) — the "safe to sync" set per DDR-054. None expose code
    // execution, secrets, export, /_config, /_sync-status, or files outside
    // designRoot/annotations; the canvas origin's CSP `connect-src 'self'` still
    // confines the iframe so hub-pushed JSX can't reach IMDS/LAN/main-origin.
    if (canvasSafeApi.has(safe)) return true;
    // POST /_api/comments/<id>/reply — dynamic path (fetch-handled).
    if (CANVAS_SAFE_DYNAMIC.some((re) => re.test(safe))) return true;
    const designPrefix = `/${ctx.paths.designRel.replace(/^\/+|\/+$/g, '')}/`;
    if (safe.startsWith(designPrefix)) {
      const rest = safe.slice(designPrefix.length);
      // Reject runtime/state dirs+files (_comments, _sync.json, _history, …).
      //
      // FIRST SEGMENT ONLY, and that is the taxonomy rather than a relaxation.
      // Every runtime-state path DDR-115 names lives at the top level of the
      // designRoot — `_history/`, `_canvas-state/`, `_state/`, `_chat/`,
      // `_comments/`, `_untrusted/`, `_trash/`, `_draw/`, `_smoke/`,
      // `_server.json`, `_active.json` — so a first-segment test rejects the
      // whole of it, including everything nested underneath.
      //
      // Testing EVERY segment additionally rejected files that are versioned,
      // shipped, and required: a design system's `system/<ds>/preview/
      // _components.css` is the stylesheet the shell itself names in the
      // iframe URL, and the underscore there is the DS's own convention for
      // "aggregate, not a specimen". It 403'd, so every canvas rendered with
      // its component styles missing and looked broken in a way that pointed
      // nowhere near this line.
      // …except Maude's two generated harness modules, by their exact shape
      // (draw-proof on the capture origin, photo-bg-remove on the canvas
      // origin — see LOCAL_HARNESS). Untrusted code on an untrusted origin,
      // like any canvas: nothing else under `_draw/` / `_photo/` is served.
      if (LOCAL_HARNESS.test(rest)) return true;
      if (rest.split('/')[0].startsWith('_')) return false;
      return CANVAS_ASSET_EXTS.has(ext(safe));
    }
    // DDR-150 dogfood — `/assets/<file>`: the canvas-RELATIVE form every writer
    // emits (`<Video src="assets/x.mp4">` from timeline insert / replace /
    // assemble, and what the video-comp skill teaches). It aliases to
    // `designRoot/assets/<file>` — flat single segment (uploads are sha8-named),
    // media/image extensions only, no `_` names. Same read-only trust class as
    // the designRel static lane above (DDR-088 widened media grant).
    if (safe.startsWith('/assets/')) {
      const rest = safe.slice('/assets/'.length);
      if (!rest || rest.includes('/') || rest.startsWith('_')) return false;
      return CANVAS_ASSET_EXTS.has(ext(safe));
    }
    return false;
  }

  // Cloud Phase 25 C2 — read-only gate over every write surface (~42 mutating
  // routes). Computed per-request so a role change lands on the next write
  // (workspace sign-in rewrites hubs.json; no restart needed). Wrapping here
  // covers all three doors at once: the main-origin `routes` table, the
  // canvas-origin `routes` allowlist in server.ts (it references these same
  // handlers), and the dynamic-path `fetch` fall-through (comment replies).
  //
  // S9.9 (V2-1.7 §5.4) — the role is now an ACCESS: the project role + canvas
  // grants, established per request by `accessOf`. A cell child reads the proxy's
  // `x-maude-access` claim (DEFAULT CLOSED: no proven edit role = read-only); a
  // desktop reads the linked hub's stored claim (`accessFor`, re-read each call so
  // a sign-in lands on the next write); an unlinked project is the owner's.
  /**
   * #172 — who to write in `assets/<stem>.added.json` for a picture this request brings in. In a cell the proxy
   * vouches the member (`x-maude-user`; the header is read ONLY in workspace mode, where the proxy sets it — on a Mac
   * a browser could send any value, so it is never read there); on a Mac it is the git user. A server-derived value,
   * never a body field, so canvas code cannot name someone else.
   */
  async function assetAddedWho(req: Request): Promise<string> {
    const vouched = isWorkspaceMode() ? req.headers.get('x-maude-user') : null;
    return vouched?.slice(0, 120) || (await api.gitCurrentUser());
  }

  /** #172 — write-once "Added by" record for a fresh upload; announced to peers in a cell. Never fails the upload. */
  async function recordUploadAdded(req: Request, assetPath: string): Promise<void> {
    try {
      const who = await assetAddedWho(req);
      if (recordAssetAdded(ctx.paths.designRoot, assetPath, who) && isWorkspaceMode()) {
        const rel = addedRelOf(assetPath);
        if (rel) ctx.bus.emit('fs:any', rel);
      }
    } catch {
      /* a missing line, never a failed upload */
    }
  }

  function accessOf(req?: Request): Access {
    const base = isWorkspaceMode()
      ? accessFromProxy(req?.headers ?? new Headers())
      : accessForDesktop(ctx.cfg.linkedHub?.url, accessFor);
    // gate-b-c4 — on the canvas / capture listeners, the opener narrowed to the frame's canvas.
    const frame = currentFrame();
    return frame ? narrowToFrame(base, frame.canvases) : base;
  }

  // gate-b-c4 — the per-frame capability's key material (access/frame.ts). The secret lives in
  // this machine's per-project state OUTSIDE the design root (gate-b-c4e: the canvas build can
  // inline any file under it; the old `_state/frame-cap.key` is deleted on boot); a key is per
  // SUBJECT: a desktop's is '' (the secret is its own), a cell's is the proxy's vouched member —
  // and a cell request without one gets no key (one shared key would let a capability baked into
  // canvas code verify for everybody).
  const frameSecret = loadFrameSecret(
    join(projectDir(pidOf(ctx.paths.repoRoot)), 'frame-cap.key'),
    join(ctx.paths.designRoot, '_state', 'frame-cap.key'),
    // gate-b-c4g (L2) — asserted at boot: never inside the design root or the repo.
    [ctx.paths.designRoot, ctx.paths.repoRoot]
  );
  function frameKeyOf(req?: Request): Buffer | null {
    if (!isWorkspaceMode()) return frameKeyFor(frameSecret, '');
    const subject = frameSubjectOf(req?.headers ?? new Headers());
    return subject ? frameKeyFor(frameSecret, subject) : null;
  }
  function frameScopeOf(req: Request): FrameScope {
    const key = frameKeyOf(req);
    // gate-b-c4k — the subject the key was minted for (the same rule as frameKeyOf): a desktop's is
    // '' whatever the request's headers say, so canvas code cannot rotate it for a fresh budget.
    const subject = isWorkspaceMode() ? (frameSubjectOf(req.headers) ?? '') : '';
    return { canvases: key ? verifyFrameCap(key, frameTokenOf(req)) : null, subject };
  }
  /** A capability for `canvases`, minted for the subject of `req` (headless callers, redirects). */
  function frameCapFor(req: Request | undefined, canvases: readonly string[]): string | null {
    const key = frameKeyOf(req);
    return key ? mintFrameCap(key, canvases) : null;
  }

  /** May NOT edit at project level — the 1-bit projection old callers read. */
  function roleReadOnly(req?: Request): boolean {
    return !accessOf(req).can('edit', null);
  }

  // The closure of a session's grants is computed HERE, from this child's own disk
  // (V2-1.7 G4), cached per (grants, generation); every file change bumps it. S9.10 —
  // one source per project (access/filters.ts), shared with api.ts's read filters.
  const designRel = relative(ctx.paths.repoRoot, ctx.paths.designRoot).split(sep).join('/');
  const tableSession = {
    exact: new Set(laneRoutes.readOnlyAllowed.exact),
    patterns: laneRoutes.readOnlyAllowed.patterns,
  };
  function gateInput(access: Access): GateInput {
    return {
      access,
      designRel,
      tableSession,
      closure: access.grants.length > 0 ? () => visibility.closureOf(access) : undefined,
      // S8.15 — a per-use photo edit that already holds these bytes is no overwrite
      exists: (rel, body) =>
        body === undefined
          ? existsSync(join(ctx.paths.designRoot, rel))
          : photoStore.holdsOther(rel, body),
      // S9.7b — a table route's own target (a reply by comment id: the thread's canvas);
      // S8.15 — /_api/photo-edit names its sidecar (the per-use one by the bytes it writes)
      targetFor: (req, pathname) =>
        pathname === '/_api/photo-edit'
          ? photoStore.gateTarget(req)
          : laneRoutes.targetFor(req, pathname),
      bodyFor: (req) => photoStore.gateBody(req),
    };
  }

  /**
   * V2-1.12 §5.6 — read-only for the ROLE, or because this build does not
   * edit this project's FORMAT (format.ts `formatGate`: a v2 build on a
   * format-1 project until "Update project", a 1.x build on a format-2 one).
   * Every in-handler `projectReadOnly` check therefore covers both.
   */
  function projectReadOnly(req?: Request): boolean {
    return roleReadOnly(req) || gateNow() !== null;
  }

  /** The refusal an in-handler check answers with: the format copy when the
   *  format is the only reason, else the role copy. */
  function readOnlyRefusalFor(req: Request): Response {
    const gate = roleReadOnly(req) ? null : gateNow();
    return gate ? formatRefusalResponse(gate) : readOnlyRefusalResponse();
  }

  // S9.9 (V2-1.7 §5.7) — the local gate. Was binary (read-only or not); now ONE
  // capability per write (access/request.ts `writeCapability`), checked against the
  // session's access — on the request's target canvas when the session has grants.
  // A canvas-only session naming a target outside its grants + closure is refused
  // with `not-in-scope` on ANY method (`canvasScopeRefusal`), the same 403 a missing
  // file gets.
  /** S9.11 — the session's seer (null = a project session, the identity). */
  function seerFor(req?: Request): Seer | null {
    const access = accessOf(req);
    return seerOf(access, () => closureOf(access));
  }

  // gate-b-c4e — the design root in both spellings (the bundler reports real paths).
  const designRoots = [ctx.paths.designRoot];
  try {
    const real = realpathSync(ctx.paths.designRoot);
    if (real !== ctx.paths.designRoot) designRoots.push(real);
  } catch {
    /* gone — the logical spelling only */
  }
  /**
   * gate-b-c4e — a built canvas module reaches a canvas-only session (every frame on the canvas
   * and capture listeners is one) only when every design-root file it inlined is in that
   * session's closure (access/frame.ts `inputsRefusal`). A project session: no gate.
   */
  function canvasInputsGate(req: Request): CanvasInputsGate | undefined {
    const see = seerFor(req);
    if (see === null) return undefined;
    const gate: CanvasInputsGate = (inputs, entry) => {
      const refused = inputsRefusal(inputs, designRoots, see, { entry });
      // 2.0.5 (#205) — keep WHY on the server, per canvas; the main origin's /_index-data reports it
      // (`canvasRefusedInputs`). The answer here stays the bare not-in-scope body.
      const canvas = entryRel(entry, designRoots);
      if (canvas) {
        const names = refused ? refusedDesignInputs(inputs, designRoots, see) : [];
        const store = refusedInputsFor(ctx);
        const changed = names.length ? store.record(canvas, names) : store.clear(canvas);
        if (changed) ctx.bus.emit('canvas-list-update', { action: 'refused', rel: canvas });
      }
      return refused;
    };
    // gate-b-c4l (L-b) — a canvas whose import walk the closure blocked is refused before the build.
    gate.before = (entry) => {
      const closure = closureOf(accessOf(req));
      if (!closure?.blocked.size) return null;
      for (const root of designRoots) {
        const rel = relative(root, resolve(entry)).split(sep).join('/');
        if (rel.startsWith('..') || rel === '') continue;
        return closure.blocked.has(rel) ? notInScopeResponse() : null;
      }
      return null;
    };
    return gate;
  }

  function closureOf(access: Access): Closure | null {
    return access.grants.length > 0 ? visibility.closureOf(access) : null;
  }

  // S9.21b — a canvas trashed while a tab has it open takes no writes (routes/trash.ts): a write the
  // access gate lets through but that names a canvas the shared Trash holds gets 409 in-trash.
  const trashWriteStop = createTrashWriteStop({
    control: () => ctx.syncControl?.current?.() ?? null,
    target: (req) => {
      let pathname = '';
      try {
        pathname = new URL(req.url).pathname;
      } catch {
        return Promise.resolve(null);
      }
      return laneRoutes.targetFor(req, pathname) ?? targetOf(req, designRel);
    },
    on: (e, fn) => ctx.bus.on(e, fn),
    emit: (e, p) => ctx.bus.emit(e, p),
  });
  const readOnlyRefusal = withTrashStop(accessRefusal, trashWriteStop, (req) => {
    try {
      return writeCapability(new URL(req.url).pathname, tableSession);
    } catch {
      return 'edit';
    }
  });

  async function accessRefusal(req: Request): Promise<Response | null> {
    const access = accessOf(req);
    // 2.0.2 — on a materializing cell, the closure lists the journal's media (DDR-243: none of it
    // is on the checkout); wait for the first listing so a frame's own DS asset is not refused.
    if (access.grants.length > 0) await visibility.ready?.();
    const g = gateInput(access);
    // S9.11 (V2-1.16 L15) — a file of the design root (the static lane, its `/assets/`
    // alias, `?sha=` builds) is judged on its PATH, before any query names a target: a
    // `?file=` of a visible canvas must not lend its answer to the module being served.
    if (access.canvasOnly) {
      let pathname = '';
      try {
        pathname = new URL(req.url).pathname;
      } catch {
        /* unparseable — the gates below refuse it */
      }
      const file = canvasOriginTarget(pathname, designRel);
      const see = seerOf(access, () => closureOf(access));
      if (file !== undefined && (file === null || see?.(file) !== true)) {
        // 2.0.2 (decision maude/v2-202-project-role-frames-read-project-media) — a frame opened with a
        // project read role GETs any project media; a canvas-only opener keeps the strict closure.
        if (file === null || !frameReadsProjectMedia(access, file, req.method))
          return notInScopeResponse();
      }
    }
    const scope = await canvasScopeRefusal(req, g);
    if (scope) return scope;
    // p8-c4 (403 sweep) — desktop-only project routes with no scope check of their own (U3).
    if (access.canvasOnly && canvasOnlyRefused(new URL(req.url).pathname))
      return notInScopeResponse();
    if (READ_ONLY_SAFE_METHODS.has(req.method)) return null;
    const gate = gateNow();
    let pathname: string;
    try {
      pathname = new URL(req.url).pathname;
    } catch {
      return readOnlyRefusalFor(req);
    }
    // An editor passes every write it holds the capability for — not `delete` (S1.7b's Trash
    // clear-out is the owner's, V2-1.7 §5.2): that one goes on to `localGate`, which refuses it.
    if (!gate && access.can(writeCapability(pathname, g.tableSession), null)) return null;
    // The format gate: per-user runtime, export, reports and sign-in still
    // work; comments are look-only (V2-1.12 §9 Q3); "Update project" is the
    // one write that leads out.
    if (gate && !formatGateAllowsWrite(pathname, readOnlyAllowed))
      return formatRefusalResponse(gate);
    // S8.1 (V2-1.16 L7) — an ExportSpec v2 body names its target INSIDE `spec`, which the
    // generic target reader cannot see. For a session whose grants decide, the spec's own gate
    // answers (routes/export.ts `gateSpecV2`): Folder / Whole project and an ungranted canvas
    // are `not-in-scope` — the missing-file body — and every reached canvas must hold export.
    // S9.10 (V2-1.16 L7 / L10) — two write lanes whose TARGET is not a request param, for a
    // session whose grants (not its project role) decide: an export job's target is resolved
    // the way the exporter resolves it; a reply's canvas is its comment's, looked up among the
    // comments this session sees — so an invisible id is a missing one (U1).
    if (access.grants.length > 0 && req.method === 'POST') {
      // S8.4 — Retry names a job, not a canvas: the route gates every canvas its items reach
      if (pathname === '/_api/export-jobs/retry' || pathname === '/_api/export-jobs/cancel')
        return null;
      if (V2_EXPORT_DOORS.has(pathname)) {
        const body = (await req
          .clone()
          .json()
          .catch(() => null)) as { spec?: unknown } | null;
        if (pathname === '/_api/export-estimate' || isV2Body(body)) {
          const v2 = gateSpecV2(body?.spec, exportV2Deps, req);
          return v2.ok ? null : v2.response;
        }
      }
      const lane = await grantLaneRefusal(req, pathname, access);
      if (lane !== undefined) return lane;
    }
    const verdict = await localGate(req, pathname, g);
    if (verdict.ok) return null;
    return verdict.reason === 'not-in-scope' ? notInScopeResponse() : readOnlyRefusalResponse();
  }

  /** S8.1 — the routes that take an ExportSpec v2 body (the estimate takes nothing else). */
  const V2_EXPORT_DOORS = new Set(['/_api/export', '/_api/export-jobs', '/_api/export-estimate']);

  const EXPORT_TARGET_ROUTES = new Set(['/_api/export', '/_api/export-jobs']);
  const REPLY_RE = /^\/_api\/comments\/([A-Za-z0-9_]+)\/reply$/;

  /** The refusal (or null = pass) for an export / reply by a grant session; undefined = not this lane. */
  async function grantLaneRefusal(
    req: Request,
    pathname: string,
    access: Access
  ): Promise<Response | null | undefined> {
    if (EXPORT_TARGET_ROUTES.has(pathname)) {
      if (access.can('export', null)) return undefined;
      const body = await req
        .clone()
        .json()
        .catch(() => null);
      const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
      if (!isScope(b.scope)) return undefined; // no target to judge: the role gate decides
      const options = b.options && typeof b.options === 'object' ? b.options : {};
      const targets =
        b.scope === 'project-raw'
          ? []
          : await resolveScope({
              scope: b.scope,
              activeJson: inspect().state as unknown as ActiveJsonShape,
              designRoot: ctx.paths.designRoot,
              repoRoot: ctx.paths.repoRoot,
              options: options as Record<string, unknown>,
            });
      const files = targets.flatMap((t) => (t.kind === 'element' ? [t.file] : []));
      const verdict = exportTargetVerdict(
        visibility.visibilityFor(access),
        b.scope,
        files,
        ctx.paths.designRel
      );
      if (verdict === 'ok') return null;
      return verdict === 'not-in-scope' ? notInScopeResponse() : readOnlyRefusalResponse();
    }
    const reply = REPLY_RE.exec(pathname);
    if (reply) {
      if (access.can('comment', null)) return undefined;
      // `loadAllComments` answers only the canvases this request's session sees.
      const all = await api.loadAllComments();
      const file = Object.entries(all).find(([, list]) => list.some((c) => c.id === reply[1]))?.[0];
      if (!file) return new Response('Not found', { status: 404 });
      const rel = toDesignRel(file, ctx.paths.designRel);
      return rel !== null && access.can('comment', rel) ? null : readOnlyRefusalResponse();
    }
    return undefined;
  }

  // sec-loopback-bearer — a credential route needs the per-spawn API key from a caller that is not
  // a browser (shell/api-key.ts); it runs first, on the exact map and on the fall-through.
  const guardedRoutes = Object.fromEntries(
    Object.entries(routes).map(([path, handler]) => [
      path,
      async (req: Request) =>
        credentialRouteRefusal(req) ?? (await readOnlyRefusal(req)) ?? handler(req),
    ])
  ) as unknown as typeof routes;
  // F2 — the canvas listeners' copy of the hand-listed canvas-safe paths: the same guarded handler,
  // WITHOUT the claim wrapper (a canvas-origin request can never claim into a run)
  const own = legacyRoutes as Record<string, (req: Request) => Response | Promise<Response>>;
  const unclaimed = Object.fromEntries(
    [...CANVAS_SAFE_API]
      .filter((p) => typeof own[p] === 'function')
      .map((p) => [p, async (req: Request) => (await readOnlyRefusal(req)) ?? own[p](req)])
  ) as Http['unclaimed'];

  async function guardedFetch(req: Request): Promise<Response> {
    return credentialRouteRefusal(req) ?? (await readOnlyRefusal(req)) ?? handleFallthrough(req);
  }

  /**
   * DDR-242 §4 — the canvas write path: an op batch applied under the one merge rule.
   * Canvas-origin reachable (inert collab data, DDR-054) — every op is validated
   * element-by-element and the board stays capped.
   * POST body { file, actionId, ops: Op[] } → 200 { ok, changed, rejected[] }
   * T-S4.5b — `actionId: 'run:<runId>'` (contract S4-S5-ai-annotations §2) is accepted only on
   * the main listener, same-origin, while that run is open (annotations/run-tag.ts); a refused
   * tag writes nothing.
   */
  async function annotationOps(req: Request, listener: 'main' | 'canvas'): Promise<Response> {
    if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
    const body = await readJson<{
      file?: unknown;
      actionId?: unknown;
      ops?: unknown;
      label?: unknown;
    }>(req, MAX_ANNOTATIONS_BYTES + 2048);
    if (!body || typeof body.file !== 'string' || !body.file) {
      return new Response('body must include { file, actionId, ops }', { status: 400 });
    }
    const tag = runTagGate(req, body.actionId, {
      listener,
      runs,
      sameOrigin: (r) => sameOriginWrite(r) && sameOriginRead(r) && isTrustedRequestHost(r),
    });
    if ('refusal' in tag) return runTagRefusalResponse(tag.refusal);
    if (
      tag.runId === null &&
      body.actionId !== undefined &&
      !validAnnotationWriteId(body.actionId)
    ) {
      return new Response('invalid actionId', { status: 400 });
    }
    if (!Array.isArray(body.ops)) return new Response('body.ops must be an array', { status: 400 });
    // Bounded to what a whole board can need (select-all + delete on a full
    // board) and REFUSED past it — never truncated, which would half-apply a
    // gesture. Batch cost is linear in the ops (ops.ts indexes).
    if (body.ops.length > MAX_ELEMENTS) {
      return new Response('too many ops in one batch', { status: 413 });
    }
    const { ops } = parseAnnotationOps(body.ops, MAX_ELEMENTS);
    // sec-a M1 — no HTTP caller (canvas or main origin) writes a vote or a ballot: those land
    // only through the vote door (routes/votes.ts → api.applyAnnotationOps in-process).
    const r = await api.applyAnnotationOps(body.file, ops, body.actionId as string | undefined, {
      guard: voteDoorOnly,
      // T7.3b (#113) — a person's gesture in words, untrusted (api.ts cleans it; a run batch drops it)
      ...(tag.runId === null && typeof body.label === 'string' ? { label: body.label } : {}),
    });
    if (r.refused) {
      return Response.json(
        { ok: false, changed: false, rejected: [], error: VOTE_DOOR_REFUSAL },
        { status: 403, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    return Response.json(r, {
      status: r.ok ? 200 : r.unreadable ? 409 : 413,
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  const canvasRoutes: Http['canvasRoutes'] = {
    // T-S4.5b — the same op path, minus the `run:` tag (refused 400 here). A write: it keeps the
    // read-only refusal every `routes` entry carries (guardedRoutes).
    // S9.9 made the gate async: await it, or the pending Promise short-circuits `??`.
    '/_api/annotations/ops': async (req: Request) =>
      (await readOnlyRefusal(req)) ?? annotationOps(req, 'canvas'),
    // V2-2.8 S6 — the @mention feed without e-mails (see canvasCommitters).
    '/_api/git-committers': async (req: Request) => {
      if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      const committers = canvasCommitters(await api.gitCommitters());
      return Response.json({ committers }, { headers: { 'Cache-Control': 'no-store' } });
    },
    // V2-8.9 r2 L1 — the presence name without the OS-account fallback (see canvasUserName). In a cell
    // the proxy's vouched member name, as on the main origin.
    '/_api/git-user': async (req: Request) => {
      if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      const vouched = req.headers.get('x-maude-user');
      const name =
        isWorkspaceMode() && vouched ? vouched : canvasUserName(await api.gitCurrentUser());
      return Response.json({ name }, { headers: { 'Cache-Control': 'no-store' } });
    },
  };

  return {
    routes: guardedRoutes,
    canvasRoutes,
    unclaimed,
    tableCanvasPaths: laneRoutes.canvasPaths,
    accessOf,
    frameScopeOf,
    closureOf,
    fetch: guardedFetch,
    serveCanvasShell,
    isCanvasSafeRoute,
    askQueue,
  };
}

// Exact API paths the canvas iframe needs (collab + display data). See
// isCanvasSafeRoute for the trust rationale. Mutations are limited to inert
// collab data (annotations SVG, comment replies via the dynamic route).
// V2-2.5 — moved verbatim out of createHttp (exported for the parity test). Each entry needs its
// MIRROR in routes/canvas-origin.ts; a NEW canvas-safe route is an `origin: 'canvas'` table spec
// instead, which both lists derive.
export const CANVAS_SAFE_API: ReadonlySet<string> = new Set([
  '/_api/git-user', // presence display name
  '/_api/canvas-meta', // layout/viewport sidecar (GET + PATCH)
  '/_api/annotations', // annotation board (GET + whole-board PUT) — drives the collab bridge
  '/_api/annotations/ops', // DDR-242 annotation op batches (POST). MIRROR in routes/canvas-origin.ts.
  '/_api/asset', // Phase 23 — capped binary image upload (sniff+category cap+sha8 name+no-SVG)
  // Issue #126 — chunked video/audio upload (fixed chunks, session cap, budget
  // reserved at start, sniff on the reassembled stream). MIRROR in routes/canvas-origin.ts.
  '/_api/asset/chunk-start',
  '/_api/asset/chunk',
  '/_api/asset/chunk-finish',
  '/_api/photo-edit', // feature-photo-editor — PhotoEdit sidecar GET/PUT (cap-stack gated). MIRROR in routes/canvas-origin.ts.
  '/_api/git-committers', // @mention autocomplete — a no-e-mail projection here (V2-2.8 S6)
  '/_comments', // per-file comment list (renders pins)
]);

/** The canvas origins' ONE dynamic path (fetch-handled, in no routes map): POST
 *  /_api/comments/<id>/reply. A new dynamic canvas route is not added here. */
export const CANVAS_SAFE_DYNAMIC: readonly RegExp[] = [/^\/_api\/comments\/[A-Za-z0-9_]+\/reply$/];
