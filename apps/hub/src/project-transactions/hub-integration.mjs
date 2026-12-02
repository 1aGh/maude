// Wiring the acceptance kernel into the hub — DDR-241 §1, §7.
//
//   • `applyAccepted` — the ONLY writer of accepted content into Hocuspocus
//     documents. It speaks the protocols receivers already understand
//     (`syncMeta.path`, the `movedTo` retirement stamp, tombstones), so a studio
//     that receives accepted revisions needs no second receive path.
//   • `fence` — in `transactions` mode every content connection is read-only,
//     re-asserted per message (T7: a cached permission is not a boundary).
//   • `handleRoutes` — `/api/projects/:project/v1/*`.

import { canvasSlugFromRel } from '../../../studio/canvas-slug.ts';
import {
  NOT_IN_SCOPE_REFUSAL,
  proposalScope,
  scopeActions,
  scopeBootstrap,
  seesDocRow,
} from '../access-docs.mjs';
import { createPokeVisibility } from '../access-files.mjs';
import { verifyConfirmNonce } from '../agent-token.mjs';
import { createRunsPoke, createRunsRoutes, RUNS_CAPABILITY, RUNS_ROUTE } from '../runs-routes.mjs';
import { agentWriteHold } from '../write-provenance.mjs';
import { importBaseline } from './baseline.mjs';
import { createKernel, MAX_UNDO_TARGETS } from './kernel.mjs';
import { applyLane, LANE_NAMES, laneHash, readLane } from './lanes.mjs';
import { asFormat, DEFAULT_FORMAT } from './store-core.mjs';

export const ACCEPTED_ORIGIN = 'maude-accepted';
const ROUTE =
  /^\/api\/projects\/([A-Za-z0-9._-]{1,128})\/v1\/([a-z-]+)(?:\/([A-Za-z0-9_-]{1,128}))?$/;
export const MAX_BODY_BYTES = 17 * 1024 * 1024;
/** `POST /api/project-format` — owner-only, the format flip (V2-1.12 §5.5). */
export const FORMAT_ROUTE = '/api/project-format';
const FORMAT_BODY_BYTES = 4 * 1024;

/** More than this many proposals waiting on a switch are told to retry. */
const MAX_WAITING_PROPOSALS = 64;

// ---- Project file format (V2-1.12 §5.4–§5.5) ------------------------------
//
// Writers DECLARE the format they write (`maude-format=<n>` on the WebSocket
// URL, `X-Maude-Format: <n>` on HTTP); absent or not an integer means 1, which
// is what every client older than the compat release is. A writer is admitted
// only when its declared format equals the project's. This is a COMPATIBILITY
// declaration, not a security boundary — a writer with edit rights can write
// anything — so it narrows what an editor may do and never widens it.

/** The highest format this hub knows (the route's 422 `max`). */
export const HUB_MAX_FORMAT = 2;

/** CONTRACT §4 voice — the refusal every door carries (V2-1.12 §5.8). */
export const FORMAT_REFUSAL = 'This project now uses Maude 2. Update Maude to edit it.';

/** A declaration (header value, query value, number) → a format; absent = 1. */
export function declaredFormat(v) {
  if (Array.isArray(v)) v = v[0];
  if (typeof v === 'string') {
    const t = v.trim();
    return /^[0-9]{1,6}$/.test(t) ? asFormat(Number(t)) : DEFAULT_FORMAT;
  }
  return asFormat(v);
}

/** The `maude-format` param of a WebSocket upgrade URL (`/?maude-format=2`). */
export function declaredFormatFromUrl(url) {
  if (typeof url !== 'string' || !url.includes('?')) return DEFAULT_FORMAT;
  try {
    return declaredFormat(new URL(url, 'http://x').searchParams.get('maude-format') ?? undefined);
  } catch {
    return DEFAULT_FORMAT;
  }
}

/** The `X-Maude-Format` header of an HTTP request (Node lower-cases names). */
export function declaredFormatFromRequest(request) {
  const h = request?.headers;
  const v = typeof h?.get === 'function' ? h.get('x-maude-format') : h?.['x-maude-format'];
  return declaredFormat(v ?? undefined);
}

export function createAcceptedRevisions({
  server,
  store,
  projectId,
  canvasGroups,
  /** The project's own labels and design systems, for copies that were
   *  declared without them (a managed desktop copy) — `{ canvasGroups:
   *  [{label, path}], designSystems: [{name, path, tokensCssRel?}] }`. */
  projectConfig = () => null,
  designRel,
  deleteDocument,
  reviveDocument,
  onAccepted = () => {},
  // Baseline import (T30) — what the project holds outside the store.
  listDocuments = () => [],
  tombstoned = () => new Set(),
  checkoutPath = () => null,
  checkoutBody = () => null,
  checkoutDirs = () => [],
  // How long peers get, after the mode notice, to deliver what they sent
  // before it reached them (one generous round trip).
  switchGraceMs = 1500,
  /** False when the store sits on a disposable disk — see setMode. */
  storeDurable = true,
  /**
   * The hub supervises a browser studio that is NOT a paired participant
   * (workspace mode without MAUDE_CELL_PAIRING). Its edits never become
   * accepted actions, so this hub must not take proposals: the switch is
   * refused, and an accepted project that boots this way says so loudly.
   */
  browserUnpaired = false,
  /** Does the checkout hold any canvas? (A brand-new project holds none.) */
  checkoutHasCanvases = () => false,
  /** Waits between attempts to resume an unfinished import (tests shorten them). */
  resumeBackoffMs = [2_000, 5_000, 15_000, 30_000, 60_000],
  /** …and how many (≈ 10 minutes with the default waits). */
  resumeAttempts = 13,
  log = console,
  /**
   * The project's format became known or changed (a store reading, a flip, a
   * seed) — `(formatVersion, epoch)`. A cell hands it to its own studio child.
   */
  onFormat = () => {},
  /** Tests: the `{t:'runs'}` poke emitter (default: on `server`'s control document). */
  runsPoke = null,
  /** One revision was just accepted through this hub (change-stats.mjs counts it). Must not throw. */
  onRevision = () => {},
  /**
   * Task 2.8 — provenance by channel (write-provenance.mjs). `provenance` records the last write per
   * canvas path; `audiences` lists the canvas-only sessions that read less than the project (the
   * cross-canvas copy hold); `agentGate` is the agent control's `{ secret, project, revocations }` so a
   * held agent write can be confirmed by the person's nonce; `agentAudit` writes the audit line.
   * Every one is optional: absent, the lane behaves exactly as before.
   */
  provenance = null,
  audiences = null,
  agentGate = null,
  agentAudit = () => {},
}) {
  let state = { mode: 'legacy', epoch: 0, revision: 0, formatVersion: DEFAULT_FORMAT };
  // T19/T29 — the coordinator's own readiness and counters, apart from the
  // renderer's: a project can accept edits while its studio child restarts,
  // and a studio can render while the store is failing.
  let ready = false;
  let storeError = null;
  const metrics = createAcceptedMetrics();

  async function withDoc(name, context, fn) {
    const conn = await server.hocuspocus.openDirectConnection(name, context);
    try {
      await conn.transact(fn);
    } finally {
      await conn.disconnect();
    }
  }

  // T29 — RENDER REVISION LAG, measured where it can actually be wrong.
  //
  // `state.revision` is what the store has durably accepted. What a person
  // SEES is whatever `applyAccepted` last finished writing into the documents
  // every renderer reads. Those two are the same number in the happy path and
  // diverge exactly when it matters: publish runs strictly after the durable
  // commit and a failure there does not undo the acceptance (kernel.mjs), so
  // a hub can be accepting work nobody is being shown. Until now nothing
  // measured that gap — an operator could only see the accepted number, which
  // is the one that is never behind.
  let renderedRevision = 0;
  let renderedAt = null;
  // NOT a render failure: `onAccepted` only tells the rest of the hub that
  // documents changed. Counted separately so a quiet notify fault is visible
  // without being mistaken for content nobody can see.
  let notifyFailures = 0;

  async function applyAccepted({ revision, actionId, changes, dirs, actor }) {
    try {
      onRevision(revision);
    } catch {
      /* a counter must never stand between a commit and its publication */
    }
    const context = {
      accepted: { revision, actionId },
      user: { name: actor, email: actor.includes('@') ? actor : undefined },
    };
    // T14 — how many documents this revision writes content into, so a
    // receiver can show them together (studio sync/revision-barrier.ts).
    const cohort = changes.filter((ch) => !ch.deleted && !ch.retiredFor).length;
    for (const ch of changes) {
      if (ch.deleted) {
        deleteDocument(ch.doc);
        continue;
      }
      if (ch.retiredFor) {
        // The move protocol receivers already follow: stamp, then let go.
        await withDoc(ch.doc, context, (doc) => {
          doc.getMap('syncMeta').set('movedTo', ch.retiredFor);
        });
        continue;
      }
      if (ch.revived) reviveDocument(ch.doc);
      await withDoc(ch.doc, context, (doc) => {
        const meta = doc.getMap('syncMeta');
        if (ch.path && meta.get('path') !== ch.path) meta.set('path', ch.path);
        if (meta.has('movedTo')) meta.delete('movedTo');
        for (const lane of LANE_NAMES) {
          if (!(lane in ch.lanes)) continue;
          applyLane(
            doc,
            lane,
            ch.lanes[lane],
            lane === 'annotations' ? { writeId: ch.writeId } : {}
          );
        }
        if ('html' in ch.lanes) meta.set('bodyEditAt', Date.now());
        if ('annotations' in ch.lanes) meta.set('annotationsEditAt', Date.now());
        meta.set('acceptedCohort', cohort);
        meta.set('acceptedRevision', revision);
      });
    }
    state = { ...state, revision };
    // Reached only when every document above was written. A throw on the way
    // here leaves `renderedRevision` behind, which is the whole point.
    renderedRevision = Math.max(renderedRevision, revision);
    renderedAt = Date.now();
    try {
      onAccepted({ revision, changes, dirs });
    } catch (err) {
      notifyFailures++;
      log.error?.(`[transactions] onAccepted failed: ${err.message}`);
    }
  }

  const kernel = createKernel({
    store,
    projectId,
    applyAccepted,
    canvasGroups,
    designRel,
    log,
  });

  // V2-1.15 §5.3 — AI runs and leases. Any save mode: leases are about who
  // may write an artboard, not how the write is stored.
  const runs = createRunsRoutes({
    store,
    // Scoped like the votes poke: a canvas-only connection hears a change only
    // when it touched a canvas its grants see (the claim decides, no closure).
    poke:
      runsPoke ??
      (server
        ? createRunsPoke({
            instance: server,
            visibility: createPokeVisibility({ designRoot: null, journal: null }),
            log,
          })
        : null),
    // A key's canvas → its design-root-relative path, for that poke.
    canvasPathFor: async (canvas) => {
      if (typeof canvas !== 'string' || !canvas) return null;
      if (canvas.startsWith('path:') || canvas.includes('/')) {
        const rel = canvas.startsWith('path:') ? canvas.slice(5) : canvas;
        const prefix = `${String(designRel ?? '.design').replace(/^\/+|\/+$/g, '')}/`;
        return rel.startsWith(prefix) ? rel.slice(prefix.length) : rel;
      }
      const doc = await store.liveDocByEntry(canvas).catch(() => null);
      return doc ? ((await rowsOf())(doc)?.path ?? null) : null;
    },
    // The document name a canvas scope is written against. A lease key's
    // canvas is the kernel's stable entry, or `path:<repoRel>` before the
    // project is on the op log; an ElementRef's is the repo path. Unknown →
    // null, which a scoped member's check refuses (fail closed).
    docNameFor: async (canvas) => {
      if (typeof canvas !== 'string' || !canvas) return null;
      const rel = canvas.startsWith('path:') ? canvas.slice(5) : canvas;
      if (canvas.startsWith('path:') || rel.includes('/')) {
        // Manifest paths are design-root relative; a key may be repo relative.
        const prefix = `${String(designRel ?? '.design').replace(/^\/+|\/+$/g, '')}/`;
        const inRoot = rel.startsWith(prefix) ? rel.slice(prefix.length) : rel;
        const doc = await store.docByPath(inRoot).catch(() => null);
        if (doc) return doc;
        try {
          return canvasSlugFromRel(rel, designRel ?? '.design') || null;
        } catch {
          return null;
        }
      }
      return (await store.liveDocByEntry(canvas).catch(() => null)) ?? null;
    },
  });

  /**
   * Re-apply accepted heads to their documents — boot, and after a publish
   * failure. The store is the authority; a document is a replica of it.
   */
  async function reconcile() {
    state = await store.state();
    if (state.mode !== 'transactions') return { reconciled: 0 };
    const manifest = await store.manifest();
    let reconciled = 0;
    // A cell's store is a round trip away, so the old loop — every lane of
    // every document fetched one after the other, even where the document
    // already held the head — was most of a switch's time (G2: ~130 canvases,
    // 55 s through the Durable Object). Now a lane is fetched only when the
    // document differs from its head, and documents go eight at a time.
    const one = async (d) => {
      const held = {};
      await withDoc(d.doc, { accepted: { reconcile: true } }, (doc) => {
        for (const lane of LANE_NAMES) held[lane] = readLane(doc, lane);
      });
      const lanes = {};
      for (const lane of LANE_NAMES) {
        const hash = d.lanes[lane]?.hash;
        if (!hash) lanes[lane] = '';
        else if (held[lane] && laneHash(held[lane]) === hash) lanes[lane] = held[lane];
        else lanes[lane] = (await store.blob(hash)) ?? '';
      }
      await withDoc(d.doc, { accepted: { reconcile: true } }, (doc) => {
        const meta = doc.getMap('syncMeta');
        if (d.path && meta.get('path') !== d.path) meta.set('path', d.path);
        if (meta.has('movedTo')) meta.delete('movedTo');
        let touched = false;
        for (const lane of LANE_NAMES) touched = applyLane(doc, lane, lanes[lane]) || touched;
        if (touched) {
          // A repair, not an action — nothing to wait for on the receiver.
          meta.set('acceptedCohort', 1);
          meta.set('acceptedRevision', manifest.revision);
        }
      });
      reconciled++;
    };
    const live = manifest.docs.filter((d) => !d.retired);
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(8, live.length) }, async () => {
        while (next < live.length) await one(live[next++]);
      })
    );
    return { reconciled };
  }

  let warnedUnpaired = false;
  /** One store read in flight at a time, and a failure answered from memory
   *  for a moment — a door that waits on an unready store must not turn every
   *  request (signed in or not) into a store round trip. */
  let refreshing = null;
  let refreshFailedAt = 0;
  const REFRESH_FAILURE_MEMO_MS = 2000;
  function refreshOnce() {
    if (refreshing) return refreshing;
    if (Date.now() - refreshFailedAt < REFRESH_FAILURE_MEMO_MS) {
      return Promise.reject(new Error(storeError ?? 'the project store is not reachable'));
    }
    refreshing = refresh()
      .catch((err) => {
        refreshFailedAt = Date.now();
        throw err;
      })
      .finally(() => {
        refreshing = null;
      });
    return refreshing;
  }
  /** Tell `onFormat` — never let a listener break a store reading. */
  function noteFormat() {
    try {
      onFormat(asFormat(state.formatVersion), state.epoch);
    } catch (err) {
      log.warn?.(`[transactions] onFormat failed: ${err.message}`);
    }
  }
  async function refresh() {
    try {
      state = await store.state();
      ready = true;
      storeError = null;
      noteFormat();
      if (browserUnpaired && state.mode === 'transactions' && !warnedUnpaired) {
        warnedUnpaired = true;
        log.error?.(
          '[transactions] this project saves through accepted revisions, but the browser studio is NOT a participant (MAUDE_CELL_PAIRING is off): browser edits will not reach the project. Set MAUDE_CELL_PAIRING=1 and restart the hub.'
        );
      }
    } catch (err) {
      storeError = err.message;
      throw err;
    }
    return state;
  }

  /** Synchronous snapshot for `/health` (the probe cannot await the store). */
  function health({ privileged = false } = {}) {
    const known = ready && !storeError;
    const base = {
      ready: known,
      // Not a claim the probe cannot back: before the store answers, `state`
      // holds a default, and reporting that default as the project's mode told
      // a fleet sweep a waking cell was in `legacy` when it was not.
      mode: known ? state.mode : 'unknown',
      // V2-1.12 §5.5 — null while unread: an unread format is not a format.
      formatVersion: known ? projectFormat() : null,
      protocol: 1,
      durable: !!storeDurable,
    };
    if (!privileged) return base;
    return {
      ...base,
      epoch: state.epoch,
      revision: state.revision,
      browserPaired: !browserUnpaired,
      // Bounded: three numbers and a timestamp, no per-document cardinality.
      render: {
        revision: renderedRevision,
        lag: Math.max(0, state.revision - renderedRevision),
        at: renderedAt,
        notifyFailures,
      },
      ...(storeError ? { storeError } : {}),
      ...metrics.snapshot(),
    };
  }

  /** Synchronous — Hocuspocus hooks cannot wait on the store. */
  const acceptedMode = () => state.mode === 'transactions';

  /** The project's file format as last read (meaningful only once `ready`). */
  const projectFormat = () => asFormat(state.formatVersion);
  /** Is the store's reading in yet? (The fence fails closed until it is.) */
  const isReady = () => ready && !storeError;

  /** Does this writer's declared format match the project's? */
  const formatMatches = (context, fmt = projectFormat()) =>
    declaredFormat(context?.user?.format) === fmt;

  /**
   * What a connection may do after a switch to `next` — the `writable` of the
   * `maude.mode` notice. Every term of the fence except readiness (a switch IS
   * a reading).
   */
  const writableAfter = (connection, next) =>
    next.mode !== 'transactions' &&
    connection.context?.user?.readOnly !== true &&
    formatMatches(connection.context, asFormat(next.formatVersion));

  /**
   * Hocuspocus `beforeHandleMessage`: decide read-only on EVERY message, from
   * the current mode and the credential's own right — so a switch takes
   * effect on sockets that are already open (no reconnect needed, which a
   * multiplexed socket would not do on a per-document close), and a switch
   * back to legacy restores write access to exactly the credentials that had
   * it.
   */
  function fence({ connection, context }) {
    if (!connection) return;
    // AN UNKNOWN MODE FENCES. `state` starts at the `legacy` default and only
    // becomes a reading when the store answers; until then "not transactions"
    // is an assumption, not a fact. On a hub whose store is LOCAL that window
    // is microseconds, which is why the boot comment in server.mjs reasoned it
    // away — but a cloud cell's store is a Durable Object across the network,
    // it cold-starts constantly, and it listens before the read resolves.
    // Observed on a live cell: `/health` answered `mode: "legacy"` seconds
    // after boot and `transactions` moments later. A peer reconnecting into
    // that window was handed a writable socket on a project that accepts only
    // proposals — two writable authorities, which is the one thing this design
    // forbids outright. Fail closed: nobody writes until the mode is known.
    //
    // V2-1.12 §5.4 — and a writer whose declared format is not the project's
    // is a reader. `ready` covers the format too: the store answers mode and
    // format in one reading, so an unread format fences like an unread mode.
    connection.readOnly =
      !ready || acceptedMode() || context?.user?.readOnly === true || !formatMatches(context);
  }

  /** A mode switch in progress — proposals wait for it (see `setMode`). */
  let switching = Promise.resolve();
  /** Proposals held behind a switch — bounded, each one an open request. */
  let waitingProposals = 0;

  /**
   * Switch the project's save mode. THE ORDER IS THE SAFETY ARGUMENT:
   *
   *   1. persist the new mode + epoch;
   *   2. tell every connected peer ON ITS OWN SOCKET (a stateless message);
   *      from the moment it arrives the peer proposes instead of writing;
   *   3. wait one grace round trip — a write the peer sent BEFORE the notice
   *      reached it is still in flight, and is applied, not dropped;
   *   4. raise the fence — enforced per message on every open socket, so no
   *      socket is closed (a multiplexed provider does not re-attach after a
   *      per-document close, and would silently stop receiving);
   *   5. import the documents' final state as accepted actions (T30), and
   *   6. reconcile the documents to the store.
   *
   * Proposals wait on the switch, so none is judged against a store that does
   * not hold the imported documents yet.
   */
  function setMode({ mode, expectEpoch }) {
    // A new decision by the owner outranks a resume still in progress.
    cancelResume?.();
    if (mode === 'transactions' && browserUnpaired) {
      return Promise.reject(
        Object.assign(
          new Error(
            'the browser studio on this hub is not a project participant (MAUDE_CELL_PAIRING is off), so its edits would never become accepted actions — set MAUDE_CELL_PAIRING=1 and restart the hub first'
          ),
          { status: 409, code: 'browser-not-paired' }
        )
      );
    }
    if (mode === 'transactions' && !storeDurable) {
      return Promise.reject(
        Object.assign(
          new Error(
            'this hub has no durable project store (its data directory is disposable) — configure MAUDE_PROJECT_STORE_URL or a persistent data volume first'
          ),
          { status: 409, code: 'store-not-durable' }
        )
      );
    }
    const run = async () => {
      const next = await store.setMode({ mode, expectEpoch });
      // Per connection, with that connection's write right after the switch:
      // the fence re-decides per message, but a peer admitted read-only while
      // the project took proposals learns it may write again only from this
      // (F3 S17, 2026-09-23 — its legacy saves after a rollback were held
      // silently until it happened to reconnect).
      const notice = (writable) =>
        JSON.stringify({
          type: 'maude.mode',
          mode: next.mode,
          epoch: next.epoch,
          writable,
          formatVersion: asFormat(next.formatVersion),
        });
      let undelivered = 0;
      let lastError = null;
      for (const document of server.hocuspocus?.documents?.values?.() ?? []) {
        for (const connection of document.getConnections?.() ?? []) {
          try {
            connection.sendStateless(notice(writableAfter(connection, next)));
          } catch (err) {
            // One gone peer must not keep the notice from the rest.
            undelivered += 1;
            lastError = err;
          }
        }
      }
      if (undelivered > 0) {
        log.warn?.(
          `[transactions] mode notice not delivered to ${undelivered} connection(s): ${lastError?.message}`
        );
      }
      if (switchGraceMs > 0) await new Promise((r) => setTimeout(r, switchGraceMs));
      state = { ...state, ...next };
      // A switch that the store accepted IS a reading of the mode — the most
      // authoritative one there is. Without this the fence would stay closed
      // after a switch on a coordinator whose first refresh had not run.
      ready = true;
      if (mode !== 'transactions') {
        answer(next);
        return;
      }
      // IMPORT BEFORE RECONCILE — reconciling first would roll back any
      // document the store already knew with content from a legacy interval.
      try {
        const imported = await importAndReconcile();
        // The state AFTER the import — `next` still carries step 1's note.
        answer({ ...next, importPending: !!state.importPending, imported });
      } catch (err) {
        // A store call that failed mid-import (a transport blip on a cell) left
        // the switch half done, and nothing retried it until the next start
        // (F3 on the cloud cell, reproduced on the cloud-shaped fixture as
        // "mode failed: fetch failed"). The owner is told the truth now; the
        // import keeps resuming, and proposals keep waiting for it, until it
        // lands.
        log.warn?.(
          `[transactions] the switch's import did not finish (${err.message}) — resuming it until it does`
        );
        answer({ ...next, importPending: true, importResuming: true, reason: err.message });
        await resumeUntilImported();
      }
    };
    let answer;
    const answered = new Promise((resolve) => {
      answer = resolve;
    });
    const p = switching.then(run, run);
    switching = p.catch(() => {});
    // `p` rejecting before an answer (the store refused the mode itself)
    // rejects the caller; an answer given first stands.
    return Promise.race([answered, p.then(() => answered)]);
  }

  /** A format switch in flight — a second one is refused (409), not queued. */
  let formatSwitching = false;

  /**
   * Switch the project's FILE FORMAT (V2-1.12 §5.5) — the `setMode` barrier:
   *
   *   1. persist the format (epoch + 1);
   *   2. send every connection a `maude.mode` notice carrying its own
   *      `writable` (recomputed with the new format) and `formatVersion` — the
   *      envelope every 1.x desktop since DDR-241 already obeys;
   *   3. wait one grace round trip, so a write sent before the notice arrived
   *      still lands;
   *   4. only then does the per-message fence see the new format.
   *
   * The same value is an answer with no epoch bump, no notice and no wait.
   * Proposals wait on it like on a mode switch.
   */
  function setFormat({ formatVersion, expectEpoch, by }) {
    if (formatSwitching) {
      return Promise.reject(
        Object.assign(new Error('a format switch is already in progress'), {
          status: 409,
          code: 'switch-in-progress',
        })
      );
    }
    formatSwitching = true;
    const run = async () => {
      const next = await store.setFormat({ formatVersion, expectEpoch, by });
      const record = {
        formatVersion: asFormat(next.formatVersion),
        epoch: next.epoch,
        changedAt: next.changedAt ?? null,
        changedBy: next.changedBy ?? null,
      };
      if (!next.changed) {
        state = { ...state, ...stateOf(next) };
        ready = true;
        return record;
      }
      let undelivered = 0;
      let lastError = null;
      for (const document of server.hocuspocus?.documents?.values?.() ?? []) {
        for (const connection of document.getConnections?.() ?? []) {
          try {
            connection.sendStateless(
              JSON.stringify({
                type: 'maude.mode',
                mode: next.mode,
                epoch: next.epoch,
                writable: writableAfter(connection, next),
                formatVersion: record.formatVersion,
              })
            );
          } catch (err) {
            undelivered += 1;
            lastError = err;
          }
        }
      }
      if (undelivered > 0) {
        log.warn?.(
          `[transactions] format notice not delivered to ${undelivered} connection(s): ${lastError?.message}`
        );
      }
      if (switchGraceMs > 0) await new Promise((r) => setTimeout(r, switchGraceMs));
      state = { ...state, ...stateOf(next) };
      ready = true;
      noteFormat();
      log.log?.(
        `[transactions] project format is now ${record.formatVersion} (epoch ${record.epoch})`
      );
      return record;
    };
    const p = switching.then(run, run).finally(() => {
      formatSwitching = false;
    });
    switching = p.catch(() => {});
    return p;
  }

  /** The store fields the coordinator mirrors (never a route's extra fields). */
  function stateOf(s) {
    return {
      mode: s.mode,
      epoch: s.epoch,
      revision: s.revision,
      importPending: s.importPending,
      formatVersion: asFormat(s.formatVersion),
    };
  }

  /**
   * RAISE-ONLY seed from the checkout's `config.json` (V2-1.12 §5.2). A raise
   * is a real format change, so it goes through the same barrier as the
   * owner's flip; anything at or below the stored value changes nothing.
   */
  async function seedFormat(n, { by = 'checkout' } = {}) {
    const want = asFormat(n);
    const cur = await store.state();
    if (want <= asFormat(cur.formatVersion)) {
      state = { ...state, ...stateOf(cur) };
      return { changed: false, formatVersion: asFormat(cur.formatVersion) };
    }
    // Never above what this hub knows: a checkout is tenant content, and a
    // format no build writes would lock out every writer.
    if (want > HUB_MAX_FORMAT) {
      log.warn?.(
        `[transactions] the checkout declares format ${want}, newer than this hub knows (${HUB_MAX_FORMAT}) — not seeded`
      );
      return { changed: false, formatVersion: asFormat(cur.formatVersion) };
    }
    // Through the store's own raise (raise-only at the authority too), then
    // the barrier's notice for whoever is already connected.
    const raised = await store.raiseFormat(want, { by });
    if (!raised.changed) {
      state = { ...state, ...stateOf(raised) };
      return { changed: false, formatVersion: asFormat(raised.formatVersion) };
    }
    for (const document of server.hocuspocus?.documents?.values?.() ?? []) {
      for (const connection of document.getConnections?.() ?? []) {
        try {
          connection.sendStateless(
            JSON.stringify({
              type: 'maude.mode',
              mode: raised.mode,
              epoch: raised.epoch,
              writable: writableAfter(connection, raised),
              formatVersion: asFormat(raised.formatVersion),
            })
          );
        } catch {
          /* fenced on its next message either way */
        }
      }
    }
    state = { ...state, ...stateOf(raised) };
    ready = true;
    noteFormat();
    return { changed: true, formatVersion: asFormat(raised.formatVersion), epoch: raised.epoch };
  }

  /**
   * "Update project" in a hub that serves its own checkout (a cloud cell, a workspace hub): the
   * owner's Update project rewrote the checkout through the studio child, and the hub now raises
   * its OWN project format to the checkout's marker AT ONCE — the cell twin of Move to cloud's
   * `raiseFormat` (routes/cloud-move.ts: the hub never stays below the folder's marker), and not
   * the next boot's checkout seed, which is one-time and refuses after any earlier decision (lead,
   * Michal 2A, 2026-10-28). It is the owner's flip (`setFormat`: barrier, notices, the child's
   * mirror), RAISE-ONLY (never lowers — only the owner's explicit unflip does) and capped at what
   * this hub knows. The caller is the studio door, which has already required the owner.
   */
  async function raiseFormatToCheckout(n, { by = 'owner' } = {}) {
    const want = asFormat(n);
    const cur = asFormat((await store.state()).formatVersion);
    if (want <= cur) return { changed: false, formatVersion: cur };
    if (want > HUB_MAX_FORMAT) {
      log.warn?.(
        `[transactions] the checkout declares format ${want}, newer than this hub knows (${HUB_MAX_FORMAT}) — not raised`
      );
      return { changed: false, formatVersion: cur };
    }
    const out = await setFormat({ formatVersion: want, by });
    return { changed: true, formatVersion: out.formatVersion, epoch: out.epoch };
  }

  /**
   * A BRAND-NEW project takes its format from the writer that founds it (lead decision on Michal 2A,
   * 2026-10-28): the first writer to connect or propose declares its format, and that is the project's —
   * a v2 client founds a format-2 project (so it edits from the start, and 1.x peers look), a 1.x
   * client, which declares nothing, founds a format-1 one (so a 1.x person's own new project on a
   * just-upgraded hub is never view only to them before they wrote anything). Brand new is the
   * adoptNewProjectMode test widened by the switch that test itself makes: no accepted revision yet,
   * epoch 0 or the one new-project switch (1), no documents and no canvas in the checkout. Anything else
   * — and every call after the first answer — leaves the format alone; a format already set (an owner
   * flip, a checkout seed) is final through the store's own raise-only rule. `writer: false` (a viewer
   * or the hub's own paired studio) never founds.
   */
  let foundingOpen = true;
  async function foundNewProject(declared, { writer = true } = {}) {
    if (!foundingOpen || !writer) return null;
    let s;
    try {
      s = await store.state();
    } catch {
      return null; // an unread store founds nothing; the next writer asks again
    }
    if (!foundingOpen) return null;
    const docs = listDocuments().filter(({ name }) => name !== 'maude.files');
    const brandNew =
      (s.revision ?? 0) === 0 && (s.epoch ?? 0) <= 1 && !docs.length && !checkoutHasCanvases();
    foundingOpen = false;
    if (!brandNew) return null;
    const want = declaredFormat(declared);
    if (want <= asFormat(s.formatVersion)) return { founded: asFormat(s.formatVersion) };
    const out = await seedFormat(want, { by: 'founder' });
    log.log?.(`[transactions] a new project — founded at format ${out.formatVersion}`);
    // The founder is still authenticating, so seedFormat's notice missed it: say it again once its
    // socket is open, so its copy learns the format it founded (the client's gate reads the notice).
    if (out.changed) {
      const t = setTimeout(() => {
        for (const document of server.hocuspocus?.documents?.values?.() ?? []) {
          for (const connection of document.getConnections?.() ?? []) {
            try {
              connection.sendStateless(
                JSON.stringify({
                  type: 'maude.mode',
                  mode: state.mode,
                  epoch: state.epoch,
                  writable: writableAfter(connection, state),
                  formatVersion: asFormat(state.formatVersion),
                })
              );
            } catch {
              /* gone */
            }
          }
        }
      }, 300);
      t.unref?.();
    }
    return { founded: out.formatVersion };
  }

  /**
   * `POST /api/project-format` (V2-1.12 §5.5). Owner, operator or cell secret
   * only — the same `admin` predicate as the save-mode switch. Returns true
   * when handled. `auth(request)` → `{ actor, readOnly, admin }` or null.
   */
  async function handleFormatRoute({ path, method, request, auth, respondJson }) {
    if (path !== FORMAT_ROUTE) return false;
    if (method !== 'POST') {
      respondJson(405, { code: 'method-not-allowed' });
      return true;
    }
    const who = auth(request);
    if (!who) {
      respondJson(401, { error: 'sign in to this project first', code: 'unauthenticated' });
      return true;
    }
    if (!who.owner || who.readOnly) {
      respondJson(403, {
        error: 'only the project owner can change the project format',
        code: 'forbidden',
      });
      return true;
    }
    // Not a form post: a cross-site no-cors request cannot send this type, so
    // a permissive dev hub on localhost cannot be flipped from a web page.
    const type = String(request?.headers?.['content-type'] ?? '').toLowerCase();
    if (!type.startsWith('application/json')) {
      respondJson(415, { code: 'invalid', error: 'send application/json' });
      return true;
    }
    let body;
    try {
      body = JSON.parse(await readBody(request, FORMAT_BODY_BYTES));
    } catch (err) {
      respondJson(err.status === 413 ? 413 : 400, { code: 'invalid' });
      return true;
    }
    const fv = body?.formatVersion;
    if (!Number.isSafeInteger(fv)) {
      respondJson(400, { code: 'invalid', error: 'formatVersion is an integer' });
      return true;
    }
    if (fv < 1 || fv > HUB_MAX_FORMAT) {
      respondJson(422, { code: 'format-unsupported', max: HUB_MAX_FORMAT });
      return true;
    }
    const expectEpoch = body.expectEpoch;
    if (expectEpoch !== undefined && !Number.isSafeInteger(expectEpoch)) {
      respondJson(400, { code: 'invalid', error: 'expectEpoch is an integer' });
      return true;
    }
    try {
      const out = await setFormat({ formatVersion: fv, expectEpoch, by: who.actor });
      respondJson(200, out);
    } catch (err) {
      if (err.code === 'epoch-stale' || err.code === 'switch-in-progress') {
        respondJson(409, { code: err.code });
        return true;
      }
      log.error?.(`[transactions] project-format failed: ${err.message}`);
      respondJson(503, { code: 'retryable' });
    }
    return true;
  }

  /**
   * The import, then the reconcile. A TRANSIENT failure (a store call that
   * threw, or a chunk refused as `retryable`) is thrown for the caller to
   * resume; a chunk the kernel refused for good is returned as it was before —
   * resuming it forever would hold every proposal behind it.
   */
  async function importAndReconcile() {
    const imported = await runBaselineImport();
    if (imported.failed && imported.failed.code === 'retryable') {
      throw Object.assign(
        new Error(`import incomplete at chunk ${imported.failed.chunk} (${imported.failed.code})`),
        { imported }
      );
    }
    await reconcile();
    return imported;
  }

  /**
   * Resume an unfinished import until it lands (the import creates only what
   * the store lacks, so every attempt is safe). Backoff 2 s → 60 s; stops when
   * the project is no longer in accepted mode or the import is noted done.
   */
  // BOUNDED, AND NEVER IN THE OWNER'S WAY (security review M1). The kernel
  // reports every failed store commit as `retryable`, including ones that will
  // never succeed (a value over the store's size limit), so an unbounded loop
  // held every proposal — and the owner's own switch back to legacy, queued
  // behind it — forever. Now it gives up after `resumeAttempts` (proposals are
  // released; the import stays noted pending for the next start, bounded the
  // same way), and any new setMode cancels it at once.
  let cancelResume = null;
  async function resumeUntilImported() {
    let cancelled = false;
    let wake = null;
    cancelResume = () => {
      cancelled = true;
      wake?.();
    };
    try {
      for (let attempt = 0; attempt < resumeAttempts; attempt++) {
        await new Promise((r) => {
          wake = r;
          const t = setTimeout(r, resumeBackoffMs[Math.min(attempt, resumeBackoffMs.length - 1)]);
          t.unref?.();
        });
        if (cancelled) return null;
        try {
          const s = await store.state();
          state = { ...state, ...s };
          if (s.mode !== 'transactions') return null;
          if (!s.importPending) {
            await reconcile();
            return null;
          }
          const imported = await importAndReconcile();
          log.log?.(
            `[transactions] resumed import: ${imported.created} created, ${imported.updated} updated, ${imported.dirs} folders`
          );
          return imported;
        } catch (err) {
          log.warn?.(`[transactions] import still unfinished (${err.message}) — retrying`);
        }
      }
      log.error?.(
        `[transactions] the import did not finish after ${resumeAttempts} attempts — proposals are no longer held for it; the next start resumes it. Check the store (a value over its size limit, credentials).`
      );
      return null;
    } finally {
      cancelResume = null;
    }
  }

  /**
   * The baseline import, and the store's note that it finished. A chunk the
   * kernel refused leaves the note set, so the next start resumes it.
   */
  async function runBaselineImport() {
    const imported = await importBaseline({
      hocuspocus: server.hocuspocus,
      store,
      kernel,
      projectId,
      listDocuments,
      tombstoned,
      checkoutPath,
      checkoutBody,
      checkoutDirs,
      canvasGroups,
      designRel,
    });
    if (imported.skipped.length || imported.failed) {
      log.warn?.(
        `[transactions] baseline import: ${imported.created} created, ${imported.updated} updated, ${imported.dirs} folders; skipped ${imported.skipped.length}${imported.failed ? `; FAILED at chunk ${imported.failed.chunk} (${imported.failed.code})` : ''}`
      );
    }
    if (!imported.failed) {
      const after = await store.markImported();
      state = { ...state, ...after };
    }
    return imported;
  }

  /**
   * T30 — a switch whose process died between persisting the mode and
   * finishing the import. Boot finishes it (the import is idempotent against
   * the store: it creates only what the store lacks) BEFORE reconciling, so no
   * document a peer still holds is left outside the project. A project that
   * finished its import is never re-imported here — in accepted mode a
   * document is a replica, and a stale one must not overwrite its head.
   */
  async function resumeImport() {
    const s = await store.state();
    state = { ...state, ...s };
    if (s.mode !== 'transactions' || !s.importPending) return null;
    log.warn?.('[transactions] the last switch did not finish importing — resuming it now');
    try {
      const imported = await importAndReconcile();
      log.log?.(
        `[transactions] resumed import: ${imported.created} created, ${imported.updated} updated, ${imported.dirs} folders`
      );
      return imported;
    } catch (err) {
      // Not "until the next start" again: keep resuming in this process, and
      // hold proposals behind it exactly as a switch does.
      log.warn?.(`[transactions] resumed import did not finish (${err.message}) — retrying`);
      const done = resumeUntilImported();
      switching = switching.then(() => done).catch(() => {});
      return { resuming: true, reason: err.message };
    }
  }

  /**
   * A BRAND-NEW project starts in accepted revisions (MAUDE_NEW_PROJECT_MODE,
   * followup-multiplayer-hardening G3a): legacy is only as durable as the last
   * backup generation on a cloud cell, and a project that never had legacy
   * content has nothing to migrate. Brand new means the store never switched
   * (epoch 0, revision 0) and neither the hub's documents nor the checkout hold
   * a canvas — anything else waits for the owner's switch. The switch is the
   * owner's path, with its every guard (durable store, paired browser studio).
   */
  async function adoptNewProjectMode(initialMode) {
    if (initialMode !== 'transactions') return null;
    const s = await store.state();
    if (s.mode !== 'legacy' || s.epoch !== 0 || s.revision !== 0) return null;
    const docs = listDocuments().filter(({ name }) => name !== 'maude.files');
    if (docs.length || checkoutHasCanvases()) {
      log.log?.(
        '[transactions] new-project mode skipped — the project already has canvases; the owner switches it'
      );
      return { skipped: 'has-canvases' };
    }
    try {
      const next = await setMode({ mode: 'transactions', expectEpoch: 0 });
      log.log?.(
        `[transactions] a new project — it saves through accepted revisions from the start (epoch ${next.epoch})`
      );
      return next;
    } catch (err) {
      log.error?.(`[transactions] new-project mode not applied: ${err.message}`);
      return { skipped: err.code ?? 'refused' };
    }
  }

  /** T30 — what switching to accepted revisions WOULD import (no write). */
  async function previewSwitch() {
    return importBaseline({
      hocuspocus: server.hocuspocus,
      store,
      kernel,
      projectId,
      listDocuments,
      tombstoned,
      checkoutPath,
      checkoutBody,
      checkoutDirs,
      canvasGroups,
      designRel,
      dryRun: true,
    });
  }

  /**
   * T30 — byte parity after (or instead of) a switch: every live document's
   * lanes against the store head, and its source against the checkout. Reads
   * only; a mismatch is reported, never repaired here.
   */
  async function parity() {
    const s = await store.state();
    const manifest = await store.manifest();
    const out = { mode: s.mode, revision: manifest.revision, checked: 0, mismatches: [] };
    for (const d of manifest.docs) {
      if (d.retired) continue;
      out.checked += 1;
      const conn = await server.hocuspocus.openDirectConnection(d.doc, {
        accepted: { parity: true },
      });
      const lanes = {};
      try {
        await conn.transact((doc) => {
          for (const lane of LANE_NAMES) lanes[lane] = readLane(doc, lane);
        });
      } finally {
        await conn.disconnect();
      }
      for (const lane of LANE_NAMES) {
        const head = d.lanes[lane]?.hash ?? null;
        const live = lanes[lane] ? laneHash(lanes[lane]) : null;
        if (head !== live)
          out.mismatches.push({ doc: d.doc, path: d.path, lane, where: 'document' });
      }
      const body = d.path ? checkoutBody(d.path) : null;
      if (body !== null && d.lanes.html?.hash && laneHash(body) !== d.lanes.html.hash) {
        out.mismatches.push({ doc: d.doc, path: d.path, lane: 'html', where: 'checkout' });
      }
    }
    out.ok = out.mismatches.length === 0;
    return out;
  }

  async function readBody(request, cap = MAX_BODY_BYTES) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > cap) throw Object.assign(new Error('too large'), { status: 413 });
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  /** doc → its manifest row (current path), for the canvas-only filters. */
  async function rowsOf() {
    const manifest = await kernel.bootstrap();
    const byDoc = new Map(manifest.docs.map((r) => [r.doc, r]));
    return (doc) => byDoc.get(doc) ?? null;
  }

  /** The design-system names the given docs' meta lanes declare. */
  async function designSystemsOf(rows) {
    const names = new Set();
    for (const row of rows) {
      const hash = row.lanes?.meta?.hash;
      if (!hash) continue;
      try {
        const meta = JSON.parse((await kernel.blob(hash)) ?? 'null');
        if (typeof meta?.designSystem === 'string') names.add(meta.designSystem);
      } catch {
        /* an unparseable meta names no design system */
      }
    }
    return names;
  }

  /**
   * Every lane hash a visible doc ever held (heads + every effect's before /
   * after), cached per (revision, grants). L4 blobs: a hash no visible doc ever
   * held is not this session's to fetch.
   */
  const hashCache = new Map();
  async function visibleHashes(access) {
    const s = await kernel.state();
    const key = `${s.epoch}:${s.revision}:${JSON.stringify(access.grants)}`;
    const hit = hashCache.get(key);
    if (hit) return hit;
    const rowOf = await rowsOf();
    const out = new Set();
    for (const row of (await kernel.bootstrap()).docs) {
      if (!seesDocRow(access, row)) continue;
      for (const l of Object.values(row.lanes ?? {})) if (l?.hash) out.add(l.hash);
    }
    let after = 0;
    for (;;) {
      const page = await kernel.revisions({ after, limit: 1000 });
      if (page.length === 0) break;
      for (const a of page) {
        for (const e of a.effects ?? []) {
          if (!seesDocRow(access, rowOf(e.doc))) continue;
          if (e.beforeHash) out.add(e.beforeHash);
          if (e.afterHash) out.add(e.afterHash);
        }
      }
      after = page[page.length - 1].revision;
      if (page.length < 1000) break;
    }
    if (hashCache.size > 16) hashCache.clear();
    hashCache.set(key, out);
    return out;
  }

  /** Task 2.8 — remember who last wrote each canvas an accepted action touched, and through which channel. */
  async function noteAcceptedWrites(accepted, who) {
    if (!provenance || !who.channel) return;
    try {
      const rowOf = await rowsOf();
      const paths = new Set();
      for (const e of accepted.effects ?? []) {
        const path = rowOf(e.doc)?.path;
        if (typeof path === 'string') paths.add(path);
      }
      for (const rel of paths) {
        provenance.noteWrite({
          rel,
          channel: who.channel,
          subject: who.subject ?? who.actor,
          sid: who.agent?.sid ?? null,
        });
      }
    } catch {
      /* a provenance line never fails a write */
    }
  }

  /** The canvases (design-root paths) a proposal body writes; null when the body is not readable. */
  async function proposalDestinations(bytes) {
    let p;
    try {
      p = JSON.parse(typeof bytes === 'string' ? bytes : Buffer.from(bytes).toString('utf8'));
    } catch {
      return null;
    }
    const ops = Array.isArray(p?.action?.operations) ? p.action.operations : [];
    const rowOf = await rowsOf();
    const out = new Set();
    for (const op of ops) {
      if (!op || typeof op !== 'object') continue;
      if (op.op === 'doc.create' && typeof op.path === 'string') out.add(op.path);
      else if (typeof op.doc === 'string') {
        const path = rowOf(op.doc)?.path;
        if (typeof path === 'string') out.add(path);
      }
    }
    return [...out];
  }

  /**
   * The cross-canvas copy hold (S1 D-S11): `null` = go on, else the refusal body (write-provenance.mjs
   * `agentWriteHold` holds the rule and its limits).
   */
  async function crossCopyHold({ bytes, who, request }) {
    const dests = await proposalDestinations(bytes);
    // A body this door cannot read the targets of is the kernel's to refuse, not ours to guess at.
    if (!dests || dests.length === 0) return null;
    const all = (await kernel.bootstrap()).docs
      .filter((d) => d.retired !== true && typeof d.path === 'string')
      .map((d) => d.path);
    return agentWriteHold({
      destinations: dests,
      allCanvases: all,
      agent: who.agent,
      nonce: String(request.headers?.['x-maude-confirm'] ?? ''),
      provenance,
      audiences,
      gate: agentGate,
      audit: agentAudit,
      verifyConfirmNonce,
    });
  }

  /**
   * `/api/projects/:project/v1/<route>[/<id>]`. Returns true when handled.
   * `auth(request)` → `{ actor, readOnly, scope, admin }` or null.
   */
  async function handleRoutes({ path, method, query, request, auth, respondJson }) {
    // `runs/:id/claim` is three segments deep — matched before the general shape.
    const rm = RUNS_ROUTE.exec(path);
    const m = rm ? null : ROUTE.exec(path);
    if (!m && !rm) return false;
    const [, project, route, id] = m ?? [null, rm[1], 'runs', rm[2]];
    const who = auth(request);
    if (!who) {
      respondJson(401, { error: 'sign in to this project first', code: 'unauthenticated' });
      return true;
    }
    if (project !== projectId && project !== 'current') {
      respondJson(404, { error: 'no such project', code: 'unknown-project' });
      return true;
    }
    // V2-1.16 L4 (S9.5): a canvas-only session sees only its granted canvases'
    // documents here. `who.access` is absent for every non-peer credential
    // (operator, cell secret, cloud owner, dev) — those are project-level.
    const canvasOnly = who.access?.canvasOnly === true ? who.access : null;
    // The claim decides for a canvas-only session (the stored read_only bit
    // is the fail-closed projection for doors that do not read it).
    const readOnly = canvasOnly
      ? !canvasOnly.grants.some((g) => canvasOnly.can('edit', g.c))
      : who.readOnly;
    const admin = who.admin && !canvasOnly;
    const notInScope = () => respondJson(403, { ...NOT_IN_SCOPE_REFUSAL });
    try {
      if (rm) {
        return await runs.handle({
          sub: rm[2],
          verb: rm[3],
          method,
          query,
          request,
          who,
          respondJson,
          readBody,
        });
      }
      if (route === 'bootstrap' && method === 'GET') {
        const manifest = await kernel.bootstrap();
        const scoped = canvasOnly
          ? await scopeBootstrap(canvasOnly, manifest, {
              projectConfig: projectConfig() ?? null,
              designSystemsOf: (rows) => designSystemsOf(rows),
            })
          : null;
        respondJson(200, {
          protocol: 1,
          projectId,
          // The project's declared canvas groups (workspace checkouts), so a
          // brand-new managed copy can be declared before its first pull.
          canvasGroups: scoped
            ? scoped.canvasGroups
            : ((typeof canvasGroups === 'function' ? canvasGroups() : null) ?? null),
          projectConfig: scoped ? scoped.projectConfig : (projectConfig() ?? null),
          ...manifest,
          ...(scoped ? { docs: scoped.docs, dirs: scoped.dirs } : {}),
          // V2-1.12 §5.5 — the project's file format (the manifest's state
          // carries it too; named so a client need not know that).
          formatVersion: asFormat(manifest.formatVersion ?? projectFormat()),
          capabilities: {
            lanes: LANE_NAMES,
            // DDR-242 — the annotations lane is the v2 board (JSON, '' = empty).
            annotationsFormat: 2,
            operations: [
              'lane.replace',
              'doc.create',
              'doc.move',
              'doc.delete',
              'dir.create',
              'dir.move',
              'dir.delete',
              'history.undo',
              'history.redo',
              'history.restore',
              // S1.6 (S1-trash.md §3) — a v2 studio spots an older hub by their absence.
              'history.name',
              'history.aside',
              'trash.restore',
              'trash.clear',
            ],
            // S5.1a — `history.undo { actionIds }` takes this many targets.
            undoTargets: MAX_UNDO_TARGETS,
            // V2-1.15 §5.3 — the runs routes, the `fence` envelope, `{t:'runs'}`.
            runs: RUNS_CAPABILITY,
          },
          limits: { proposalBytes: MAX_BODY_BYTES - 1024 * 1024 },
          you: { actor: who.actor, readOnly: !!readOnly },
        });
        return true;
      }
      if (route === 'proposals' && method === 'POST') {
        // Refuse, and wait, BEFORE the body is read (security review, chain
        // 2): a switch or a resume holds proposals, and each waiting request
        // would otherwise pin a body of up to 17 MB in memory — a viewer could
        // run the hub out of memory while it waited.
        if (readOnly) {
          respondJson(403, {
            protocol: 1,
            status: 'rejected',
            code: 'forbidden',
            reason: 'this account can view but not edit',
          });
          return true;
        }
        if (waitingProposals >= MAX_WAITING_PROPOSALS) {
          respondJson(503, { protocol: 1, status: 'rejected', code: 'retryable' });
          return true;
        }
        waitingProposals += 1;
        try {
          await switching;
        } finally {
          waitingProposals -= 1;
        }
        // V2-1.12 §5.4 — a proposal from a writer whose declared format is not
        // the project's is refused FINALLY: every client generation drops a
        // JSON `{status: 'rejected'}` from its outbox (a non-final answer would
        // be retried forever). 426, not 403 — an old client renews its
        // credential on a 403. Decided after the switch the proposal waited on,
        // and against a reading of the store, never the boot default.
        if (!isReady()) await refreshOnce();
        // A brand-new project takes the format of the writer that founds it.
        await foundNewProject(declaredFormatFromRequest(request), {
          writer: who.actor !== 'cell-loopback-sync',
        });
        if (declaredFormatFromRequest(request) !== projectFormat()) {
          respondJson(426, {
            protocol: 1,
            status: 'rejected',
            code: 'format',
            reason: 'format',
            formatVersion: projectFormat(),
            error: FORMAT_REFUSAL,
          });
          return true;
        }
        const bytes = await readBody(request);
        // Task 2.8 — an agent's write to a canvas somebody with a narrower grant can read, after it read
        // a canvas that somebody cannot, waits for the PERSON's confirmation (S1 D-S11). The cell
        // enforces it: the sidecar's own check is a convenience the agent's shell could skip.
        if (who.agent && provenance && agentGate) {
          const hold = await crossCopyHold({ bytes, who, request });
          if (hold) {
            respondJson(403, hold);
            return true;
          }
        }
        const t0 = performance.now();
        const { status, body } = await kernel.submit(bytes, {
          actor: who.actor,
          // The channel is read from the credential the gate verified, never from the proposal.
          ...(who.channel
            ? {
                stamp: {
                  channel: who.channel,
                  subject: who.subject ?? who.actor,
                  ...(who.agent ? { sid: who.agent.sid } : {}),
                },
              }
            : {}),
          readOnly,
          // S1.6/S1.7 — the per-op role gate: `delete` (trash.clear) is the
          // project owner's, never a canvas-only session's (S1-trash.md §5).
          can: (cap) => cap !== 'delete' || (!!who.owner && !canvasOnly),
          ...(canvasOnly ? { inScope: proposalScope(canvasOnly) } : {}),
        });
        metrics.record(body, performance.now() - t0);
        if (status === 200 && body?.status === 'accepted') await noteAcceptedWrites(body, who);
        respondJson(status, body);
        return true;
      }
      if (route === 'transactions' && method === 'GET' && id) {
        const r = await kernel.transaction(who.actor, id);
        respondJson(r ? 200 : 404, r ?? { code: 'absent' });
        return true;
      }
      if (route === 'revisions' && method === 'GET') {
        const after = Number.parseInt(query.after ?? '0', 10);
        const limit = Number.parseInt(query.limit ?? '200', 10);
        const revisions = await kernel.revisions({
          after: Number.isFinite(after) ? after : 0,
          limit: Number.isFinite(limit) ? limit : 200,
        });
        const s = await kernel.state();
        respondJson(200, {
          revision: s.revision,
          epoch: s.epoch,
          mode: s.mode,
          revisions: canvasOnly ? scopeActions(canvasOnly, revisions, await rowsOf()) : revisions,
        });
        return true;
      }
      if (route === 'history' && method === 'GET') {
        const before = query.before ? Number.parseInt(query.before, 10) : null;
        const limit = Number.parseInt(query.limit ?? '50', 10);
        const history = await kernel.history({
          before: Number.isFinite(before) ? before : null,
          limit: Number.isFinite(limit) ? limit : 50,
          entry: typeof query.entry === 'string' ? query.entry.slice(0, 128) : null,
          // S5.1a — "this person's actions of chat X" (indexed columns).
          chat: typeof query.chat === 'string' ? query.chat.slice(0, 64) : null,
          run: typeof query.run === 'string' ? query.run.slice(0, 64) : null,
          actor: typeof query.actor === 'string' ? query.actor.slice(0, 64) : null,
          kind: typeof query.kind === 'string' ? query.kind.slice(0, 64) : null,
        });
        respondJson(200, {
          history: canvasOnly ? scopeActions(canvasOnly, history, await rowsOf()) : history,
        });
        return true;
      }
      if (route === 'trash' && method === 'GET') {
        // S1.7 — the shared Trash's records (S1-trash.md §1) + where each
        // artboard item's canvas lives now. L18: a canvas-only session gets
        // only the items whose canvas it was granted (path, never slug).
        respondJson(200, await trashListing(canvasOnly));
        return true;
      }
      if (route === 'lane' && method === 'GET') {
        // A lane as it stood at a revision — the history preview's source.
        const doc = typeof query.doc === 'string' ? query.doc.slice(0, 300) : '';
        const lane = typeof query.lane === 'string' ? query.lane : 'html';
        const rev = Number.parseInt(query.rev ?? '', 10);
        if (!doc || !LANE_NAMES.includes(lane) || !Number.isSafeInteger(rev) || rev < 0) {
          respondJson(400, { code: 'invalid' });
          return true;
        }
        // An invisible doc answers exactly as an unknown one (U1).
        if (canvasOnly && !seesDocRow(canvasOnly, (await rowsOf())(doc))) {
          notInScope();
          return true;
        }
        const hash = await kernel.laneAt(doc, lane, rev);
        const body = hash ? await kernel.blob(hash) : '';
        respondJson(200, { doc, lane, revision: rev, hash, body: body ?? '' });
        return true;
      }
      if (route === 'blobs' && method === 'GET' && id) {
        // Served to a canvas-only session only when a visible doc's lane ever
        // held it; anything else — B's hash, a random one — is one answer (U1).
        if (canvasOnly && !(await visibleHashes(canvasOnly)).has(id)) {
          notInScope();
          return true;
        }
        const body = /^[0-9a-f]{64}$/.test(id) ? await kernel.blob(id) : null;
        respondJson(
          body === null ? 404 : 200,
          body === null ? { code: 'absent' } : { hash: id, body }
        );
        return true;
      }
      if (route === 'mode' && method === 'GET') {
        respondJson(200, await kernel.state());
        return true;
      }
      if (route === 'parity' && method === 'GET') {
        if (!admin) {
          respondJson(403, {
            error: 'only the project owner can run a parity check',
            code: 'forbidden',
          });
          return true;
        }
        respondJson(200, await parity());
        return true;
      }
      if (route === 'mode' && method === 'POST') {
        if (!admin) {
          respondJson(403, {
            error: 'only the project owner can switch the save mode',
            code: 'forbidden',
          });
          return true;
        }
        const body = JSON.parse(await readBody(request));
        if (body?.mode !== 'transactions' && body?.mode !== 'legacy') {
          respondJson(400, { code: 'invalid' });
          return true;
        }
        if (body.dryRun === true) {
          // Preflight: the import this switch would commit — nothing persists. #166 (2.0.4):
          // `preview: false` answers the blockers alone, without opening every document — the
          // studio's Update dry run reads nothing else, and it runs on every owner's probe.
          respondJson(200, {
            dryRun: true,
            mode: state.mode,
            epoch: state.epoch,
            ...(body.preview === false ? {} : { imported: await previewSwitch() }),
            ...(browserUnpaired ? { blockers: ['browser-not-paired'] } : {}),
          });
          return true;
        }
        respondJson(200, await setMode({ mode: body.mode, expectEpoch: body.expectEpoch }));
        return true;
      }
      respondJson(405, { code: 'method-not-allowed' });
      return true;
    } catch (err) {
      log.error?.(
        `[transactions] ${route} failed: ${err.message}\n${String(err.stack ?? '')
          .split('\n')
          .slice(1, 4)
          .join('\n')}`
      );
      // A stale epoch is the caller's view, not the hub's health: retrying the
      // same request can never succeed, so it is a conflict, not a 503.
      respondJson(err.status ?? (err.code === 'epoch-stale' ? 409 : 503), {
        code: err.code ?? 'retryable',
        ...(err.status && err.status < 500 ? { error: err.message } : {}),
      });
      return true;
    }
  }

  /** S1.7 — `GET v1/trash`: the store's records, the live paths, L18-filtered. */
  async function trashListing(canvasOnly = null) {
    const { canvases, artboards } = await kernel.trash();
    const { docs = [] } = await kernel.bootstrap();
    const live = {};
    for (const d of docs)
      if (!d.retired && d.entry && d.path) live[d.entry] = { doc: d.doc, path: d.path };
    const trashedPath = new Map(canvases.map((c) => [c.entry, c.path]));
    const pathOf = (a) => live[a.entry]?.path ?? trashedPath.get(a.entry) ?? null;
    const sees = (p) => !canvasOnly || (!!p && canvasOnly.seesCanvas(p));
    const keptArtboards = artboards.filter((a) => sees(pathOf(a)));
    const named = {};
    for (const a of keptArtboards) if (live[a.entry]) named[a.entry] = live[a.entry];
    return {
      canvases: canvases.filter((c) => sees(c.path)),
      artboards: keptArtboards,
      live: named,
    };
  }

  /**
   * S1.7 — the hub door `POST /api/trash/clear` (V2-1.7 §5.6): the kernel op
   * `trash.clear` for the project owner. The door's row refuses every
   * canvas-only session; the kernel re-checks the role per op.
   */
  let doorTx = 0;
  async function clearTrash({ who, items }) {
    if (!isReady()) await refreshOnce();
    const s = await kernel.state();
    const bytes = JSON.stringify({
      protocol: 1,
      projectId,
      epoch: s.epoch,
      transactionId: `hub_trash_${Date.now().toString(36)}_${(++doorTx).toString(36)}`,
      origin: { client: 'hub-trash-door' },
      action: {
        kind: 'trash.clear',
        label: 'Cleared out the trash',
        operations: [{ op: 'trash.clear', ...(items ? { items } : {}) }],
      },
    });
    const canvasOnly = who.access?.canvasOnly === true;
    return kernel.submit(bytes, {
      actor: who.actor,
      readOnly: !!who.readOnly || canvasOnly,
      can: (cap) => cap !== 'delete' || (!!who.owner && !canvasOnly),
    });
  }

  return {
    kernel,
    trashListing,
    clearTrash,
    refreshOnce,
    setFormat,
    seedFormat,
    raiseFormatToCheckout,
    foundNewProject,
    handleFormatRoute,
    projectFormat,
    isReady,
    reconcile,
    resumeImport,
    adoptNewProjectMode,
    refresh,
    acceptedMode,
    fence,
    setMode,
    handleRoutes,
    health,
    previewSwitch,
    parity,
    get state() {
      return state;
    },
  };
}

/**
 * Bounded counters for the operator — counts by outcome and rejection code,
 * and the durable acknowledgment latency (submit → committed answer, which is
 * what a person waits for before "Saved"). Never payloads, paths or actors.
 */
export function createAcceptedMetrics({ window = 256, maxCodes = 24 } = {}) {
  let accepted = 0;
  let replayed = 0;
  const rejected = {};
  const ack = [];
  let lastAt = null;
  const pct = (sorted, q) =>
    sorted.length
      ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] * 10) / 10
      : null;
  return {
    record(result, ms) {
      lastAt = Date.now();
      if (result?.status === 'accepted') {
        if (result.replay) replayed++;
        else accepted++;
        ack.push(ms);
        if (ack.length > window) ack.shift();
      } else {
        let code = typeof result?.code === 'string' ? result.code.slice(0, 40) : 'unknown';
        // Bounded cardinality: the kernel's codes are a small fixed set, but a
        // counter keyed by anything must not grow without limit.
        if (!(code in rejected) && Object.keys(rejected).length >= maxCodes) code = 'other';
        rejected[code] = (rejected[code] ?? 0) + 1;
      }
    },
    snapshot() {
      const sorted = [...ack].sort((a, b) => a - b);
      return {
        proposals: { accepted, replayed, rejected: { ...rejected } },
        ackMs: {
          p50: pct(sorted, 0.5),
          p95: pct(sorted, 0.95),
          p99: pct(sorted, 0.99),
          n: sorted.length,
        },
        lastProposalAt: lastAt,
      };
    },
  };
}
