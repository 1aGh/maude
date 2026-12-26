// Loop-free bidirectional disk projection for the shared-doc path — Phase 9.2
// (DDR-064 Tasks 6 + 7).
//
// In the two-doc world (flag OFF) the sync AGENT mirrored a SECOND doc to disk.
// Under MAUDE_SHARED_DOC there is ONE doc per canvas (the collab room's), so the
// file stops being a reconciliation medium and becomes a materialized
// PROJECTION of the doc (Zed's principle). This module owns that projection:
//
//   doc → file  (browser/hub edits converged): debounced, hash-gated, writes the
//                human-readable files. The projector writes html/css/meta ONLY —
//                the collab room already persists comments + annotations doc→file
//                (persistence.ts), so projecting them here too would double-write.
//   file → doc  (external edit by /design:edit, a human, git): diff the file
//                against the doc's current materialization and apply ONLY the
//                delta as Yjs ops tagged ORIGINS.FILE_IMPORT — never a wholesale
//                replace (that was the Phase 9.1 clobber). All 5 types import.
//
// Loop freedom rests on two guards, exactly as the agent's:
//   1. echo hash — every doc→file write records sha256(bytes); the fs event it
//      triggers carries the same hash → consume() drops it.
//   2. origin    — a file→doc import is tagged FILE_IMPORT; the projector's own
//      doc.on('update') skips that origin so it doesn't re-project what it just
//      imported.
// Plus a per-path circuit breaker: a file that fails to PARSE 3× in a row is
// quarantined until its checksum changes, so an unparseable file can't spin.

import { existsSync, readFileSync } from 'node:fs';

import type * as Y from 'yjs';

import { textSessionOfWriteId, textSessionTransactionId } from '../annotations/ui/text-session.ts';
import { atomicWrite } from './atomic-write.ts';
import {
  applyCommentsToDoc,
  applyCssToDoc,
  applyHtmlToDoc,
  applyMetaToDoc,
  cssFromDoc,
  htmlFromDoc,
  importAnnotationsFromDisk,
  laneValueFromFile,
  mergeSharedMetaIntoLocal,
  metaFromDoc,
  movedToFromDoc,
  noteAnnotationsOnDisk,
  readLaneFromDoc,
  stampAnnotationsEdit,
  stampBodyEdit,
} from './codec.ts';
import { type EchoGuard, hashBytes } from './echo-guard.ts';
import type { SyncJournal } from './journal.ts';
import { MAX_CSS_BYTES, MAX_HTML_BYTES, MAX_META_BYTES, withinByteCap } from './limits.ts';
import { ORIGINS } from './origins.ts';
import { collapseRepeatedModule, collapseRepeatedText } from './repeated-module.ts';
import type { RevisionBarrier } from './revision-barrier.ts';
import { repairSeedDuplication } from './seed-repair.ts';
import { mergeSource } from './source-merge.ts';
import type { SourceOp } from './source-ops.ts';
import {
  preserveRecoveryCandidate,
  readRecoveryCandidate,
  resolveRecoveryCandidate,
  saveRecoveryBody,
} from './source-recovery.ts';
import { sourceError } from './source-validation.ts';
import { laneHash } from './transaction-client.ts';

export const PROJECT_FLUSH_MS = 800;
/**
 * Accepted revisions arrive as whole, validated states — not a keystroke
 * stream from a peer's editor that the 800 ms debounce exists to coalesce — so
 * the receiving disk (and the canvas that renders from it) follows almost at
 * once.
 */
export const ACCEPTED_FLUSH_MS = 30;
/** T24 — how many times one UI operation is re-applied after losing races. */
export const MAX_OP_REPLAYS = 3;
/** How long an announced API write may hold the doc→file writer at most. */
export const LOCAL_WRITE_HOLD_MS = 3_000;
/** How long a restore waits for this disk's html proposals to be answered (`settleDisk`). */
export const SETTLE_DISK_MS = 8_000;
/** `MAUDE_SYNC_DEBUG=1` — one line per proposal and per disk write (diagnosis). */
const SYNC_DEBUG = process.env.MAUDE_SYNC_DEBUG === '1';
export const CIRCUIT_MAX_STRIKES = 3;

export interface ProjectionPaths {
  /** Absolute path to the canvas body (`.html` or opted-in `.tsx`). */
  html: string;
  /** Absolute path to `_comments/<slug>.json`. */
  comments: string;
  /** Absolute path to `<slug>.annotations.json` (DDR-242). */
  annotations: string;
  /** Absolute path to the canvas `.meta.json` sibling (optional). */
  meta?: string;
  /** Absolute path to the canvas `.css` sibling (optional). */
  css?: string;
}

export interface BodyRejection {
  slug: string;
  kind: 'body-rejected';
  reason: 'invalid-source' | 'local-edit' | 'history-failed' | 'merge-budget';
  snapshotFailed: boolean;
  /** p8-fix-e (F8a) — the refused text is the sibling stylesheet, not the body. Absent: the body. */
  file?: 'css';
}

export interface DocProjectionOptions {
  slug: string;
  doc: Y.Doc;
  paths: ProjectionPaths;
  /**
   * Echo guard shared with the rest of the sync runtime so a doc→file write here
   * is recognized as an echo when its fs event arrives. Optional — a standalone
   * test can omit it (echo handling then relies on the hash-equality drop only).
   */
  echoGuard?: EchoGuard;
  /** Injected for tests — defaults to atomicWrite. */
  writer?: (path: string, bytes: string | Uint8Array) => void;
  /**
   * Called with the absolute path after a doc→file write LANDS.
   *
   * Exists for one environment: a cell, where the container's recursive
   * `fs.watch` does not see our atomic tmp+rename writes. Locally the watcher
   * fires and the runtime leaves this unset — the same "the watcher owes us this
   * event" reasoning (and the same workspace-mode gate) as
   * `createContainerWriteBridge`, which covers the API write path and cannot
   * cover this one because the projector never arms `activity:suppress`.
   *
   * Without it a peer's edit reaches the doc, reaches disk, and the browser's
   * canvas iframe still shows the old render until somebody reloads by hand.
   */
  onWrote?: (absPath: string) => void;
  /** Override the 800 ms debounce. Tests use 0 to flush on the next microtask. */
  flushMs?: number;
  /** Circuit-breaker threshold (consecutive parse failures per path). */
  maxStrikes?: number;
  /** DDR-102 — per-machine sync journal; every successful disk↔doc body/css
   *  traversal checkpoints here (same discipline as the agent). Optional. */
  journal?: SyncJournal;
  /** Bounded recovery slots, separate from rolling history. */
  historyDir?: string;
  onConflict?: (info: BodyRejection) => void;
  onRecovered?: () => void;
  /** Runtime waits for cold-start snapshots before allowing any projection. */
  waitForReconcile?: boolean;
  /**
   * ACCEPTED-REVISIONS MODE (DDR-241). While `accepted.on()` holds, a local
   * change is never written into the shared document: it is PROPOSED with the
   * value it was derived from, and the document changes only when the hub
   * publishes the accepted (possibly merged) revision. The file is the
   * candidate until then; a rejection keeps it and reports a conflict.
   */
  accepted?: AcceptedLaneLink;
  /**
   * Plan T14 — the revision barrier shared by every projection of this
   * runtime: a document stamped with a multi-document revision is written to
   * disk together with the rest of that revision (see revision-barrier.ts).
   */
  revisionBarrier?: RevisionBarrier;
  /** T24 — re-apply a UI operation onto the version that won (sync/source-ops). */
  replayOp?: (
    op: SourceOp,
    head: string
  ) => { ok: true; source: string } | { ok: false; reason: string };
  /** T29 — this checkout now holds a document at this accepted revision. */
  onRevisionApplied?: (revision: number) => void;
  /** T26 — a lane value of ours was accepted as this action. */
  onAccepted?: (info: { lane: ProposalLane; value: string; actionId: string }) => void;
  /**
   * May a write to the shared document reach the hub right now? When false a
   * file change is HELD (not imported) and `onWriteBlocked` fires; the runtime
   * re-delivers it via `retryDeferred()` once the connection is writable or
   * the project turns out to be in accepted-revisions mode.
   */
  canWriteDoc?: () => boolean;
  onWriteBlocked?: () => void;
}

export type ProposalLane = 'html' | 'css' | 'meta' | 'annotations' | 'comments';
export interface ProposalOutcome {
  status: 'accepted' | 'rejected';
  code?: string;
  /** On a base conflict: the hash of the accepted value that won. */
  head?: string;
  /** On acceptance: the project action that carries it (T26 — Cmd+Z binds to it). */
  actionId?: string;
  /**
   * S9.24 — accepted with elements HELD at the head's version (sync/object-conflict.ts): both
   * sides changed them. The proposal's board is kept aside in the same action; the card offers
   * Keep yours / Keep theirs / Keep both.
   */
  objectConflicts?: HeldObjectConflict[];
}

/** One held element as the kernel answers it (`merged[].conflicts`). */
export interface HeldObjectConflict {
  id: string;
  type: string;
  fields: string[];
  mine: Record<string, unknown> | null;
  theirs: Record<string, unknown> | null;
}

export interface LaneProposal {
  lane: ProposalLane;
  content: string;
  /** The value this edit was derived from — the hub merges three-way from it. */
  baseContent: string;
  writeId?: string;
  transactionId: string;
  /** An earlier proposal of the same lane this one was authored on top of. */
  dependsOn?: string[];
  /**
   * T16 — a change a TOOL wrote (watcher import, or a cold-start difference):
   * joins an open AI action instead of going out on its own. A change the
   * person made through the UI is never stageable.
   */
  stageable?: boolean;
  /**
   * S12.16 — this lane belongs to a canvas that is NOT in the store yet, created by the run that
   * claimed it: its path. A stage holds it with the run's other changes and publishes one
   * `doc.create` (sync/action-stage.ts); only a run that explicitly claimed the canvas takes it.
   */
  create?: string;
  /**
   * S2.20c — ⌘Z on the person's edit with this transaction id while it waits behind an AI run:
   * this proposal is its inverse (V2-1.5 §5.4), and lands as that edit's undo right behind it.
   */
  undoes?: string;
  /**
   * T7.3b (#113) — the person's gesture in words ("Ticked “Write the post”"), the edit's label in
   * place of the lane's. Untrusted canvas text: the hub link cleans it. A v1 hub stores it as any label.
   */
  label?: string;
}

/** p8-fix-c2 — sends one lane proposal under the id (and dependency) the projection assigned. */
export type ProposeVia = (tx: {
  transactionId: string;
  dependsOn?: string[];
}) => Promise<ProposalOutcome>;

export interface AcceptedLaneLink {
  /** Is the project in accepted-revisions mode right now? */
  on(): boolean;
  newTransactionId(): string;
  propose(p: LaneProposal): Promise<ProposalOutcome>;
}

export interface DocProjection {
  readonly slug: string;
  /** Subscribe to doc updates (doc→file). Idempotent. */
  start(): void;
  /**
   * Apply an external file edit to the doc (file→doc). Returns true when the doc
   * changed. Mirrors the agent's `applyFromFs` signature so the runtime's
   * fs-reader can dispatch to either uniformly.
   */
  applyFromFs(evt: { path: string; bytes: Uint8Array; hash: string }): boolean;
  /** Project the doc's current html/css/meta to disk now (initial materialize).
   *  SAFE: never writes an empty doc value over non-empty local content — the
   *  authoritative push-local-up seed is Phase E (migrate-seed). */
  reconcile(): void;
  /** Force the pending doc→file flush immediately. */
  flush(): Promise<void>;
  /**
   * Adopt `body` as the shared base before `reconcile()`. A restart that could
   * not merge a local candidate (cold start) hands the base back here, so the
   * write stays blocked with a visible conflict and a later save can merge.
   * `remember` persists it as the recorded base (an accepted create — never a
   * hold, whose base must stay unagreed so the next restart holds again).
   */
  adoptBase(body: string, o?: { remember?: boolean }): void;
  /**
   * S6.13b — this Mac's canvas moved away from this path on purpose (its name
   * was taken while it was away): the file is gone by agreement, and what the
   * project holds here — the peer's canvas — is written fresh, never held as
   * a local edit.
   */
  vacate(): void;
  /**
   * Accepted mode, cold start: `value` is this disk's own html proposal that a
   * previous run left in the outbox and the drain just had accepted. It is
   * what the disk was saved as — the base of whatever it holds next — even
   * while this replica still shows the value before it.
   */
  adoptOwnAccepted(value: string): void;
  /**
   * #14 (2.0.5) — the css twin's `adoptOwnAccepted`: `value` is this disk's own css proposal a
   * previous run left unanswered, which the outbox drain just had accepted. It is the css base
   * (persisted), and the replica's older css is never written over it while its publication comes.
   */
  adoptOwnAcceptedCss(value: string): void;
  /**
   * Accepted-revisions mode: propose one lane value that did not come through
   * the watcher (a comment/annotation API write). Resolves with the outcome;
   * `null` when the projection is not in accepted mode.
   */
  proposeLane(
    lane: ProposalLane,
    value: string,
    opts?: { baseContent?: string; writeId?: string; stageable?: boolean; label?: string }
  ): Promise<ProposalOutcome> | null;
  /**
   * S2.20c — ⌘Z on the person's html edit `undoes` while it waits behind an AI run: put `value`
   * (the disk without that edit) on disk now — the projection's own write, so the watcher reads it
   * as an echo — and propose it as that edit's inverse, another waiting edit behind the same run.
   * Resolves with the inverse's outcome; null when the projection is not in accepted mode.
   */
  proposeInverse(value: string, undoes: string): Promise<ProposalOutcome> | null;
  /**
   * p8-fix-c2 #2 — a lane value the caller sends ITSELF, inside a larger action (an edit-op's
   * `lanes.edit`: the source, its layout and its board as one action). The projection owns it as it
   * owns its own proposals: the lane is pending under `value` (so the caller's own file write is
   * an echo, never proposed a second time), a later edit depends on it, and its answer settles
   * here — accepted, the next base; refused, the held conflict with both versions kept, however
   * long after the caller stopped waiting (a queued offline action the hub later refuses).
   * `via` sends the action under the transaction id (and dependency) the projection hands it.
   */
  proposeVia(
    lane: ProposalLane,
    value: string,
    baseContent: string,
    via: ProposeVia
  ): Promise<ProposalOutcome> | null;
  /**
   * S10.3b — the value a proposal of `lane` made now is derived from: the newest unanswered
   * proposal's value, else what disk and the accepted replica last agreed on. A caller that
   * proposes this lane outside the projection (a multi-canvas action, `SyncRuntime.proposeFiles`)
   * bases it here, exactly as `proposeLane` does.
   */
  agreedLane(lane: ProposalLane): string;
  /**
   * S10.3b — resolve once the accepted replica holds `value` for `lane` (true), or after `ms`
   * (false); then the doc→file writer is flushed, so an accepted action is on disk on return.
   */
  settleLane(lane: ProposalLane, value: string, ms?: number): Promise<boolean>;
  /**
   * F14 (2.0.4, #166) — a restore is about to splice onto the project's newest version: bring
   * THIS disk's source up to the project first. A change on disk the watcher has not delivered
   * yet (its quiet window) is proposed now, exactly as its file event would propose it, and every
   * html proposal in flight is waited for (at most `ms`). Without this the restore was spliced onto
   * a head that lacked the change the person was looking at; the change, proposed after it from
   * the older base, overlapped the restore and was held here — the click answered ok and the file
   * stayed as it was. `held`: this disk keeps a refused change (the restore must not land over
   * it); `pending`: a proposal is still unanswered after `ms`; `settled`: the project's newest
   * version is what this disk shows.
   */
  settleDisk(ms?: number): Promise<'settled' | 'held' | 'pending'>;
  /** Lanes with an unresolved proposal (status surfaces). */
  pendingCount(): number;
  /**
   * T28 — resolve a held source conflict by taking the project's version:
   * the accepted body returns to disk; the local candidate is already in the
   * recovery slots. Returns false when nothing is held.
   */
  takeAccepted(): boolean;
  /**
   * #14 (2.0.5) — the css twin's held conflict, when its lane holds one: this disk's css and the
   * project's. Keep mine proposes `mine` on top of `theirs`; `takeAccepted` takes `theirs`.
   */
  heldCss(): { mine: string | null; theirs: string } | null;
  /** T28 — current sides plus the first candidate and proven base (null when unknown). */
  conflictSides(): {
    mine: string | null;
    theirs: string;
    original: string | null;
    base: string | null;
  } | null;
  /** Re-deliver file changes held while the document was not writable. */
  retryDeferred(): void;
  /**
   * Accepted mode: a privileged API route is about to rewrite the canvas
   * source (it announces this with `activity:suppress`). Captures the exact
   * bytes that edit is based on, and holds the doc→file writer until the
   * edit's own file event has been proposed — so a peer revision landing in
   * the watcher's quiet window can neither overwrite the edit nor read it as
   * a conflicting stale local change.
   */
  noteLocalWrite(): void;
  /**
   * T24 — the API write in flight is this UI operation (see sync/source-ops):
   * if its proposal loses a race, the operation is re-applied onto the
   * version that won and proposed again, instead of becoming a conflict.
   */
  noteSourceOp(op: SourceOp): void;
  /** The announced write in words ("Moved Card 10 px"): what the project's history and everybody's ⌘Z call it. */
  noteLabel(label: string): void;
  /** The announced write did not happen (no-op or failure). */
  cancelLocalWrite(): void;
  /**
   * Accepted-revisions cold start: disk differs from the accepted value and
   * nothing proves what it was derived from. Keep both — block the lane's
   * writer, report the conflict, and let the next save (based on `base`, the
   * accepted value shown in the conflict) resolve it.
   */
  hold(lane: ProposalLane, base: string, local: string): void;
  /** Stop the doc listener + timers. */
  stop(): void;
  /** Test/inspection — the origin used on file→doc imports. */
  readonly importOrigin: object;
}

export function createDocProjection(opts: DocProjectionOptions): DocProjection {
  const { slug, doc, paths } = opts;
  const flushMs = opts.flushMs ?? PROJECT_FLUSH_MS;
  const writer = opts.writer ?? atomicWrite;
  const maxStrikes = opts.maxStrikes ?? CIRCUIT_MAX_STRIKES;
  const importOrigin = ORIGINS.FILE_IMPORT;

  let started = false;
  let stopped = false;
  let dirty = false;
  let ready = !opts.waitForReconcile;
  let observedBody = readLocal(paths.html);
  let rejectedKey: string | null = null;
  let validationCache: { body: string; error: string | null } | null = null;

  function recovered(): void {
    // An older accepted proposal is not resolution of a later pending/held one.
    if (pending.has('html') || held.has('html')) return;
    try {
      if (opts.historyDir) resolveRecoveryCandidate(opts.historyDir, paths.html);
    } catch {
      // The accepted action is real even if updating our local recovery record
      // fails. Keep the original pinned and the storage problem visible.
      rejectedKey ??= 'recovery-failed';
      opts.onConflict?.({
        slug,
        kind: 'body-rejected',
        reason: 'history-failed',
        snapshotFailed: true,
      });
      return;
    }
    // #14 — the canvas's conflict is also its css twin's: an accepted html save is no answer to
    // a held css, so the notice (and its dedupe key) stays until that lane is resolved too.
    if (held.has('css') || pending.has('css')) return;
    if (rejectedKey !== null) opts.onRecovered?.();
    rejectedKey = null;
  }

  function validation(body: string): string | null {
    if (validationCache?.body === body) return validationCache.error;
    const error = sourceError(paths.html, body);
    validationCache = { body, error };
    return error;
  }

  /** Persist the agreed body beside the journal checkpoint (best-effort). */
  function rememberBase(body: string): void {
    if (!opts.historyDir) return;
    try {
      saveRecoveryBody(opts.historyDir, paths.html, 'base', body);
    } catch {
      /* a restart then falls back to newest-wins — the pre-existing behaviour */
    }
  }

  /**
   * #14 — the css twin's agreed value, persisted like the body's (journal hash + recovery slot): a
   * cold start judges a css edited while the studio was closed against it. Only ever a value the
   * project accepted or wrote here — never a hold's base.
   */
  function rememberCssBase(css: string): void {
    opts.journal?.record(slug, { cssHash: hashBytes(css) }); // DDR-102 checkpoint
    if (!opts.historyDir || !paths.css) return;
    try {
      saveRecoveryBody(opts.historyDir, paths.css, 'base', css);
    } catch {
      /* the journal hash still covers the common case */
    }
  }

  function preserveLocal(body: string | null): void {
    if (opts.historyDir && body?.trim()) {
      // An invalid local draft can still contain authored work. Keep its raw
      // bytes too before accepting a valid remote replacement.
      saveRecoveryBody(opts.historyDir, paths.html, 'local', body);
      if (validation(body) === null)
        saveRecoveryBody(opts.historyDir, paths.html, 'last-valid', body);
    }
  }

  function reject(
    reason: BodyRejection['reason'],
    local: string | null,
    incoming: string,
    file = paths.html,
    base: string | null = lastHtml
  ): void {
    const key = `${file}:${reason}:${hashBytes(local ?? '')}:${hashBytes(incoming)}`;
    if (key === rejectedKey) return;
    rejectedKey = key;
    let snapshotFailed = false;
    try {
      if (file === paths.html && opts.historyDir)
        preserveRecoveryCandidate(opts.historyDir, file, local, base);
      if (file === paths.html) preserveLocal(local);
      if (opts.historyDir) {
        if (local !== null) saveRecoveryBody(opts.historyDir, file, 'local', local);
        saveRecoveryBody(opts.historyDir, file, 'incoming', incoming);
      }
    } catch {
      snapshotFailed = true;
    }
    console.warn(`[projection/${slug}] source sync blocked (${reason}); local file kept.`);
    opts.onConflict?.({
      slug,
      kind: 'body-rejected',
      reason,
      snapshotFailed,
      ...(paths.css && file === paths.css ? { file: 'css' as const } : {}),
    });
  }

  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  // doc→file last-written hashes (skip redundant writes).
  let lastHtml: string | null = null;
  let lastMeta: string | null = null;
  let lastCss: string | null = null;

  // Circuit breaker: per-path { hash, strikes }. A file that fails to PARSE
  // maxStrikes times in a row is quarantined until its checksum changes.
  const quarantine = new Map<string, { hash: string; strikes: number }>();

  function onDocUpdate(_u: Uint8Array, origin: unknown): void {
    if (stopped) return;
    // Skip our own file→doc import — the file is already current, re-projecting
    // would be a redundant write. (Migration seed is on disk already too.)
    // DISK_PROJECTION is the `syncMeta.path` stamp — bookkeeping ABOUT the
    // file, derived from where the file already is, so it can never make the
    // file stale. (Its own doc comment promised this filterability; this is the
    // step that needed it.)
    if (
      origin === ORIGINS.FILE_IMPORT ||
      origin === ORIGINS.MIGRATION ||
      origin === ORIGINS.DISK_PROJECTION
    ) {
      return;
    }
    // The accepted replica is the hub's to change — a local repair would be a
    // write the fenced connection drops, leaving this replica diverged.
    if (!acceptedOn()) repairSeedDuplication(doc, ORIGINS.DISK_PROJECTION);
    scheduleFlush();
  }

  function scheduleFlush(): void {
    dirty = true;
    if (flushMs === 0) {
      queueMicrotask(() => void flush());
      return;
    }
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(
      () => {
        flushTimer = null;
        void flush();
      },
      acceptedOn() ? Math.min(flushMs, ACCEPTED_FLUSH_MS) : flushMs
    );
  }

  function recordEcho(path: string, value: string): void {
    opts.echoGuard?.record(path, hashBytes(value));
  }

  /**
   * Write + announce. Every doc→file write goes through here rather than calling
   * `writer` directly, so a future fourth projected type cannot silently skip
   * the announcement — the bug class this whole hook exists to close.
   *
   * NO-OPS WHEN THE FILE ALREADY HOLDS THESE BYTES. The `last*` guards above
   * compare against what THIS projector wrote, which is null on the first pass —
   * so the cold-start `reconcile()` re-wrote every canvas with content identical
   * to what was already there. Harmless while nobody was listening; once the
   * write announces itself (below) it became a spurious reload of every open
   * canvas at boot. A write that changes nothing should cost nothing, including
   * downstream.
   *
   * `onWrote` is best-effort: it feeds a reload, and a reload that failed to
   * fire must never cost the write that already succeeded.
   */
  function writeAndAnnounce(path: string, value: string): void {
    // The board disk holds from here on — the base a later file event is
    // imported against (codec importAnnotationsFromDisk).
    if (path === paths.annotations) noteAnnotationsOnDisk(doc, value);
    if (readLocal(path) === value) return;
    writer(path, value);
    try {
      opts.onWrote?.(path);
    } catch (err) {
      console.error(`[projection/${slug}] onWrote(${path}) failed:`, err);
    }
  }

  // Security re-audit (Phase D, finding A2 / DDR-054 §2d): the codec's
  // MAX_*_BYTES caps guard the file→doc *import* lane, but hub-pushed content
  // arrives as raw Yjs updates through the provider (NOT via applyXToDoc), so it
  // bypasses those caps. This doc→file lane is the consumer's guard on that
  // direction — refuse to materialize an oversized hub-pushed body to disk
  // (disk-fill DoS). Returns true when the write is allowed. Shared with
  // `collab/persistence.ts`'s equivalent guard via `limits.ts`.
  function withinCap(path: string, value: string, max: number): boolean {
    return withinByteCap(`projection/${slug}`, path, Buffer.byteLength(value, 'utf8'), max);
  }

  // ----- doc → file (html / css / meta only; room owns comments/annotations)

  function writeHtmlIfChanged(): boolean {
    // A proposal for this lane is in flight: the file is our candidate and the
    // accepted value is about to be republished. Writing the document's
    // current value now would briefly undo the user's own edit.
    if (pending.has('html') || localWriteActive()) return false;
    let next = htmlFromDoc(doc);
    // The same module written twice or more in a row is a merge of two
    // independent seeds, never an edit (repeated-module.ts). Keep one copy —
    // in the shared document too, so every peer and the hub are repaired,
    // not just this disk. (Accepted revisions: the replica is the hub's; the
    // import there collapses it instead.)
    if (!acceptedOn()) {
      const repeated = collapseRepeatedModule(next);
      if (repeated) {
        console.warn(
          `[projection/${slug}] the shared document held this canvas ${repeated.times}× over${
            repeated.partialTail ? ' (the last copy cut short)' : ''
          } — keeping one copy.`
        );
        doc.transact(() => {
          applyHtmlToDoc(doc, repeated.unit, ORIGINS.DISK_PROJECTION);
          stampBodyEdit(doc, ORIGINS.DISK_PROJECTION);
        }, ORIGINS.DISK_PROJECTION);
        next = repeated.unit;
      }
    }
    if (acceptedOwn !== null && next !== lastHtml) {
      // The replica moved. When it moved to exactly our accepted value and the
      // disk already holds a newer save, that save is ours on top of it: agree
      // on the accepted value and leave the file for the watcher to propose.
      const own = next === acceptedOwn;
      acceptedOwn = null;
      if (own) {
        const local = readLocal(paths.html);
        if (local !== null && local !== next && local !== observedBody) {
          lastHtml = next;
          rememberBase(next);
          return true;
        }
      }
    }
    if (next === lastHtml) return true;
    // Don't clobber a non-empty local body with an empty doc (cold-start before
    // the doc is seeded — the safe-reconcile invariant; full adopt is Phase E).
    if (next === '') {
      // Accepted mode: an empty replica is one the project's publication has
      // not reached yet, never a value this disk agreed on — a base already
      // known (a canvas this disk just added, adopted on acceptance) stays.
      if (lastHtml === null || !acceptedOn()) lastHtml = next;
      return true;
    }
    if (!withinCap(paths.html, next, MAX_HTML_BYTES)) return false;
    const local = readLocal(paths.html);
    if (validation(next) !== null) {
      reject('invalid-source', local, next);
      return false;
    }
    if (local !== observedBody && local !== next) {
      reject('local-edit', local, next);
      return false;
    }
    try {
      preserveLocal(local);
    } catch {
      reject('history-failed', local, next);
      return false;
    }
    if (SYNC_DEBUG) {
      console.log(
        `[projection/${slug}] write html ${hashBytes(next).slice(0, 8)} (disk was ${local === null ? '-' : hashBytes(local).slice(0, 8)})`
      );
    }
    writeAndAnnounce(paths.html, next);
    recordEcho(paths.html, next);
    observedBody = next;
    recovered();
    lastHtml = next;
    opts.journal?.record(slug, { bodyHash: hashBytes(next) }); // DDR-102 checkpoint
    rememberBase(next);
    return true;
  }

  function writeCssIfChanged(): void {
    if (!paths.css) return;
    if (pending.has('css') || held.has('css')) return;
    let next = cssFromDoc(doc);
    if (next !== null && !acceptedOn()) {
      const repeated = collapseRepeatedText(next);
      if (repeated) {
        console.warn(
          `[projection/${slug}] the shared stylesheet held itself ${repeated.times}× over — keeping one copy.`
        );
        applyCssToDoc(doc, repeated.unit, ORIGINS.DISK_PROJECTION);
        next = repeated.unit;
      }
    }
    if (acceptedOwnCss !== null) {
      // #14 — our own accepted css whose publication has not reached this replica: the replica's
      // older css is never written over it. Once the replica moves (to it, or past it), it is over.
      if (next === lastCss) return;
      acceptedOwnCss = null;
    }
    if (next === lastCss) return;
    lastCss = next;
    if (next === null) return; // doc carries no css yet — nothing to write
    if (!withinCap(paths.css, next, MAX_CSS_BYTES)) return;
    recordEcho(paths.css, next);
    writeAndAnnounce(paths.css, next);
    rememberCssBase(next);
  }

  function writeMetaIfChanged(): void {
    if (!paths.meta) return;
    if (pending.has('meta') || held.has('meta')) return;
    const shared = metaFromDoc(doc);
    if (shared === lastMeta) return;
    lastMeta = shared;
    if (shared === null) return; // doc carries no shared meta yet
    const local = readLocal(paths.meta);
    const merged = mergeSharedMetaIntoLocal(local, shared);
    if (merged === null || merged === local) return; // unparseable / disk matches
    if (!withinCap(paths.meta, merged, MAX_META_BYTES)) return;
    recordEcho(paths.meta, merged);
    writeAndAnnounce(paths.meta, merged);
  }

  /** The newest multi-document revision this projection has been released for. */
  let releasedRevision = 0;
  /**
   * The first stamp a projection sees is the state it started from (boot, or
   * a document that arrived by pull) — already whole, never held. Only a
   * revision that arrives WHILE it runs waits for its cohort.
   */
  let seenStamp = false;
  function observeStamp(stamped: [number, number]): void {
    seenStamp = true;
    releasedRevision = Math.max(releasedRevision, stamped[0]);
    opts.revisionBarrier?.present(stamped[0], stamped[1], slug);
  }

  /** `[revision, cohort]` the hub stamped on this document (cohort ≥ 1). */
  function stampedCohort(): [number, number] | null {
    const meta = doc.getMap('syncMeta');
    const rev = meta.get('acceptedRevision');
    const cohort = meta.get('acceptedCohort');
    if (typeof rev !== 'number') return null;
    return [rev, typeof cohort === 'number' && cohort > 1 ? cohort : 1];
  }

  async function flush(): Promise<void> {
    if (!dirty || stopped || !ready) return;
    // A RETIRED document is write-inert — its canvas moved to a new path in a
    // new document, and materialising this one is how a moved canvas
    // resurrected itself at its old path (see codec stampMovedTo).
    if (movedToFromDoc(doc) !== null) {
      dirty = false;
      return;
    }
    // T14 — part of a multi-document revision: wait for the rest of it, so
    // the checkout never shows half an action.
    const stamped = acceptedOn() && opts.revisionBarrier ? stampedCohort() : null;
    if (stamped && !seenStamp) observeStamp(stamped);
    else if (stamped && stamped[1] > 1 && stamped[0] > releasedRevision) {
      const [rev, cohort] = stamped;
      const held = opts.revisionBarrier?.arrive(rev, cohort, slug, () => {
        releasedRevision = Math.max(releasedRevision, rev);
        dirty = true;
        void flush();
      });
      if (held) return;
    }
    dirty = false;
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    try {
      if (writeHtmlIfChanged()) writeCssIfChanged();
      writeMetaIfChanged();
      const applied = acceptedOn() ? stampedCohort() : null;
      if (applied && !held.has('html') && !pending.has('html'))
        opts.onRevisionApplied?.(applied[0]);
    } catch (err) {
      dirty = true;
      console.error(`[projection/${slug}] flush failed:`, err);
    }
  }

  // ----- file → doc (all five types; diff-import, FILE_IMPORT origin)

  /** Returns true if the path is currently quarantined for `hash`. */
  function isQuarantined(path: string, hash: string): boolean {
    const q = quarantine.get(path);
    return !!q && q.hash === hash && q.strikes >= maxStrikes;
  }

  /** Record a parse failure; quarantine after maxStrikes for this exact hash. */
  function strike(path: string, hash: string): void {
    const q = quarantine.get(path);
    if (q && q.hash === hash) q.strikes += 1;
    else quarantine.set(path, { hash, strikes: 1 });
    if ((quarantine.get(path)?.strikes ?? 0) >= maxStrikes) {
      console.warn(
        `[projection/${slug}] quarantined ${path} after ${maxStrikes} parse failures; ignoring until its checksum changes.`
      );
    }
  }

  /** Clear any circuit-breaker state for a path (it parsed / changed). */
  function clearStrike(path: string): void {
    quarantine.delete(path);
  }

  // ----- accepted-revisions mode (DDR-241)

  const acceptedOn = (): boolean => !!opts.accepted?.on();
  /** Per lane: proposals not yet answered, and the newest one's id + value. */
  const pending = new Map<ProposalLane, { count: number; lastTx: string; lastValue: string }>();
  /** Lanes whose last answer was a rejection — the local file is the held candidate. */
  const held = new Set<ProposalLane>();
  /** Accepted mode: file events that arrived before the cold start decided. */
  const deferredBeforeReady = new Map<string, string>();
  /** Legacy mode: file events held while the connection was not writable. */
  const heldWhileReadOnly = new Map<string, string>();
  /** Accepted mode: an API source write announced but not yet seen by the watcher. */
  let localWrite: { base: string | null; at: number; op?: SourceOp; label?: string } | null = null;
  let localWriteTimer: ReturnType<typeof setTimeout> | null = null;
  const localWriteActive = (): boolean => {
    if (!localWrite) return false;
    if (Date.now() - localWrite.at < LOCAL_WRITE_HOLD_MS) return true;
    localWrite = null;
    return false;
  };

  const REJECTION_REASON: Record<string, BodyRejection['reason']> = {
    'source-invalid': 'invalid-source',
    capacity: 'merge-budget',
    // The change could not even be saved to this machine's outbox.
    'local-persistence': 'history-failed',
  };

  function laneOfPath(p: string): ProposalLane | null {
    if (p === paths.html) return 'html';
    if (paths.css && p === paths.css) return 'css';
    if (paths.meta && p === paths.meta) return 'meta';
    if (p === paths.comments) return 'comments';
    if (p === paths.annotations) return 'annotations';
    return null;
  }

  function pathOfLane(lane: ProposalLane): string {
    if (lane === 'html') return paths.html;
    if (lane === 'css') return paths.css ?? paths.html;
    if (lane === 'meta') return paths.meta ?? paths.html;
    return lane === 'comments' ? paths.comments : paths.annotations;
  }

  /**
   * Our own html proposal the hub accepted, whose publication has not reached
   * this replica yet. Until it does, it — not the older replica value — is
   * what the next save on this disk was made on top of (F3 S14, 2026-09-23:
   * a save in that window was proposed on the value before the first save and
   * refused as a base conflict, and the echo itself read as "a local edit
   * overlaps an incoming change").
   */
  let acceptedOwn: string | null = null;
  /** #14 — the css twin's `acceptedOwn`. */
  let acceptedOwnCss: string | null = null;

  /** The value disk and the accepted replica last agreed on for `lane`. */
  function agreedValue(lane: ProposalLane): string {
    if (lane === 'html') return acceptedOwn ?? lastHtml ?? htmlFromDoc(doc);
    if (lane === 'css') return acceptedOwnCss ?? lastCss ?? cssFromDoc(doc) ?? '';
    return readLaneFromDoc(doc, lane);
  }

  function onRejected(
    lane: ProposalLane,
    local: string,
    outcome: ProposalOutcome,
    base: string
  ): void {
    held.add(lane);
    // The candidate stays on disk: the projection's local-edit guard protects
    // it (html), `held` blocks the lane writer (css/meta), and the recovery
    // slots keep the bytes whatever happens next.
    //
    // The NEXT save is the resolution, and it is made looking at the version
    // the conflict reports as incoming — so that version becomes its base.
    // Keeping the old base would make every resolution that touches the same
    // region conflict again, forever (there is no way out but typing the
    // other side's bytes back exactly).
    const incoming = readLaneFromDoc(doc, lane);
    if (lane === 'html') {
      observedBody = null;
      lastHtml = incoming;
    } else if (lane === 'css') {
      lastCss = incoming;
    }
    reject(
      REJECTION_REASON[outcome.code ?? ''] ?? 'local-edit',
      local,
      readLaneFromDoc(doc, lane),
      pathOfLane(lane),
      base
    );
  }

  /**
   * Send one lane proposal. A proposal made while an earlier one of the same
   * lane is unanswered was authored ON TOP of it: it is based on that value and
   * DEPENDS on it, so a rejected U1 can never be bypassed by an accepted U2
   * that silently carries half of it (plan T7/T13).
   */
  function submit(
    lane: ProposalLane,
    value: string,
    baseContent: string,
    local: string,
    writeId?: string,
    stageable = false,
    op?: SourceOp,
    replays = 0,
    undoes?: string,
    via?: ProposeVia,
    label?: string
  ): Promise<ProposalOutcome> {
    const link = opts.accepted as AcceptedLaneLink;
    const prior = pending.get(lane);
    // p8-hub-drafts — a text session's writes go out under transaction ids that name the session, so
    // the hub's history row carries it and the ⌘Z stack folds the session into one step.
    const session = lane === 'annotations' ? textSessionOfWriteId(writeId) : null;
    const transactionId = session ? textSessionTransactionId(session) : link.newTransactionId();
    if (SYNC_DEBUG) {
      console.log(
        `[projection/${slug}] propose ${lane} tx=${transactionId.slice(0, 11)} value=${hashBytes(value).slice(0, 8)} base=${hashBytes(baseContent).slice(0, 8)} doc=${hashBytes(readLaneFromDoc(doc, lane)).slice(0, 8)} last=${lastHtml === null ? '-' : hashBytes(lastHtml).slice(0, 8)} via=${new Error().stack?.split('\n')[3]?.trim().slice(0, 60)}`
      );
    }
    pending.set(lane, {
      count: (prior?.count ?? 0) + 1,
      lastTx: transactionId,
      lastValue: value,
    });
    const settle = async (outcome: ProposalOutcome): Promise<ProposalOutcome> => {
      // A rejection can outrun the publication of the version that beat it
      // (HTTP answer vs. WebSocket update). The conflict must report — and the
      // resolution be based on — THAT version, so wait briefly for it.
      if (outcome.status === 'rejected' && outcome.head) await untilLaneHash(lane, outcome.head);
      const p = pending.get(lane);
      if (p) {
        p.count -= 1;
        if (p.count <= 0) pending.delete(lane);
      }
      // T24 — a UI operation that lost a race is re-applied onto the version
      // that won (same property: the later acceptance wins; everything else
      // of both people survives) and proposed again, instead of a conflict.
      if (
        outcome.status === 'rejected' &&
        outcome.code === 'base-conflict' &&
        lane === 'html' &&
        op &&
        opts.replayOp &&
        replays < MAX_OP_REPLAYS &&
        !pending.has(lane) &&
        readLocal(paths.html) === local
      ) {
        const head = readLaneFromDoc(doc, 'html');
        const r = opts.replayOp(op, head);
        if (r.ok && r.source !== head && validation(r.source) === null) {
          if (SYNC_DEBUG) console.log(`[projection/${slug}] replay ${op.kind} onto the winner`);
          observedBody = r.source;
          recordEcho(paths.html, r.source);
          writeAndAnnounce(paths.html, r.source);
          return submit('html', r.source, head, r.source, undefined, false, op, replays + 1);
        }
      }
      if (outcome.status === 'accepted') {
        if (!pending.has(lane)) held.delete(lane);
        if (lane === 'html' && !pending.has(lane)) {
          // Our accepted value is the base of whatever this disk holds next —
          // whichever arrives first, the answer or the publication.
          // Persisted too: a cold start judges the disk against this base.
          if (readLaneFromDoc(doc, 'html') === value) {
            lastHtml = value;
            rememberBase(value);
          } else acceptedOwn = value;
        }
        if (lane === 'css' && !pending.has(lane)) {
          // #14 — the css twin's accepted value is its base too, persisted at the ANSWER: a studio
          // that closes before the publication comes back (or whose html writer is busy then)
          // restarted with the base before this save, and its next closed-studio edit of the css
          // was refused against its own accepted save — "changed here and in the cloud".
          rememberCssBase(value);
          if ((cssFromDoc(doc) ?? '') === value) lastCss = value;
          else acceptedOwnCss = value;
        }
        if (lane === 'html' || lane === 'css') recovered();
        if (outcome.actionId) {
          try {
            opts.onAccepted?.({ lane, value, actionId: outcome.actionId });
          } catch {
            /* bookkeeping only */
          }
        }
      } else if (outcome.code === 'discarded') {
        // T16 — the person discarded an unfinished AI edit: the accepted
        // version returns to disk (the candidate is in the recovery slots).
        held.delete(lane);
        if (lane === 'html') {
          observedBody = readLocal(paths.html);
          lastHtml = null;
        } else if (lane === 'css') {
          lastCss = null;
        } else if (lane === 'meta') {
          lastMeta = null;
        }
      } else if (
        outcome.code === 'run-overlap' &&
        lane === 'html' &&
        readLocal(paths.html) === local
      ) {
        // S5.15 (A13 rollback) — a run's tool write that changes what another open run changed was
        // refused: it leaves the disk. What the file held before it (both runs' staged bytes) comes
        // back as an echo, so it is never read as a new change.
        observedBody = baseContent;
        recordEcho(paths.html, baseContent);
        writeAndAnnounce(paths.html, baseContent);
      } else {
        onRejected(lane, local, outcome, baseContent);
      }
      scheduleFlush();
      return outcome;
    };
    const sent = via
      ? via({ transactionId, ...(prior ? { dependsOn: [prior.lastTx] } : {}) })
      : link.propose({
          lane,
          content: value,
          baseContent,
          transactionId,
          ...(prior ? { dependsOn: [prior.lastTx] } : {}),
          ...(writeId ? { writeId } : {}),
          ...(stageable ? { stageable: true } : {}),
          ...(undoes ? { undoes } : {}),
          ...(label ? { label } : {}),
        });
    return sent.then(settle, (err: unknown) => {
      const code = (err as { code?: unknown })?.code;
      if (code === 'stopped') {
        // The runtime is going away with this proposal unanswered. It is
        // still in the durable outbox and the next runtime resends it — so
        // it is neither a failure nor a rejection, and nothing is reported.
        const p = pending.get(lane);
        if (p) {
          p.count -= 1;
          if (p.count <= 0) pending.delete(lane);
        }
        return { status: 'rejected', code: 'stopped' } as ProposalOutcome;
      }
      console.error(`[projection/${slug}] proposing ${lane} failed:`, err);
      return settle({
        status: 'rejected',
        code: typeof code === 'string' ? code : 'client-error',
      });
    });
  }

  function untilLaneHash(lane: ProposalLane, head: string, ms = 3_000): Promise<void> {
    const matches = () => laneHash(readLaneFromDoc(doc, lane)) === head;
    if (matches()) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        doc.off('update', onUpdate);
        resolve();
      };
      const onUpdate = () => {
        if (matches()) done();
      };
      const timer = setTimeout(done, ms);
      doc.on('update', onUpdate);
    });
  }

  /** Accepted-revisions import: propose the file's lane value; never touch the doc. */
  function proposeFromFs(evt: { path: string; hash: string }, str: string): boolean {
    const lane = laneOfPath(evt.path);
    if (!lane) return false;
    if (SYNC_DEBUG && lane === 'html') {
      console.log(
        `[projection/${slug}] fs event html ${hashBytes(str).slice(0, 8)} evt=${evt.hash.slice(0, 8)} doc=${hashBytes(htmlFromDoc(doc)).slice(0, 8)} last=${lastHtml === null ? '-' : hashBytes(lastHtml).slice(0, 8)} held=${held.has('html')} pending=${pending.has('html')}`
      );
    }
    // COMMENTS AND ANNOTATIONS ARE NEVER PROPOSED FROM A FILE EVENT. Their
    // files have a second writer — the collab room projects the accepted
    // document onto them — so a file change here is as likely the room
    // writing a value the document has since moved past as it is an edit.
    // Proposing that with the current head as its base REPLACES the head:
    // a deleted shape resurrected by a stale projection (surface run
    // 2026-09-15, L09 delete). Every edit to these lanes arrives through the
    // API with the base it was made from (`proposeLane`).
    if (lane === 'comments' || lane === 'annotations') return false;
    // A STALE EVENT PROPOSES NOTHING. The reader took these bytes before a
    // later write reached the file — typically this projection materializing a
    // newer accepted value — and delivered them after. Proposing them would
    // put an older body back over a teammate's accepted edit (F3 S15, cloud
    // cell, 2026-09-24: v13 over v14). What the disk holds now arrives with its
    // own event.
    const onDisk = readLocal(evt.path);
    if (onDisk !== null && onDisk !== str) return false;
    if (lane === 'html') {
      if (str === lastHtml && !held.has('html')) {
        // A redelivered projection — or an announced API write whose action was answered AND
        // published before its bytes landed (an edit-op through `proposeVia`: `settle` already made
        // its value the agreed body). Either way the disk is the agreed body, so an announced base
        // is over: left set, the next hand edit is proposed from the version before the action and
        // refused (p8-fix-c3, the restore run's "hand edit at alice"; the F14 shape again).
        localWrite = null;
        return false;
      }
      if (!withinCap(paths.html, str, MAX_HTML_BYTES)) return false;
      if (validation(str) !== null) {
        strike(evt.path, evt.hash);
        reject('invalid-source', str, htmlFromDoc(doc));
        return false;
      }
    } else if (lane === 'css' && str === lastCss && !held.has('css')) {
      return false;
    }
    const value = laneValueFromFile(lane, str);
    if (value === null) {
      strike(evt.path, evt.hash);
      return false;
    }
    clearStrike(evt.path);
    const inFlight = pending.get(lane);
    // The watcher redelivering what we already proposed is not a new edit. Nor is our own
    // ACCEPTED value whose publication has not reached this replica yet (an edit-op's action,
    // answered before the route wrote its bytes — p8-fix-c2 #2).
    const ours =
      inFlight?.lastValue === value ||
      (lane === 'html' && !inFlight && acceptedOwn === value && !held.has('html'));
    if (ours) {
      // An announced API write whose bytes ARE that value (an edit-op's action, proposed through
      // `proposeVia`) is over here: its base must not outlive it, or the next, unrelated file edit
      // is proposed from the version before it and refused (the F14 shape, p8-fix-c).
      if (lane === 'html') localWrite = null;
      return false;
    }
    const current = readLaneFromDoc(doc, lane);
    if (value === current) {
      if (inFlight) return false;
      held.delete(lane);
      if (lane === 'html') {
        observedBody = str;
        lastHtml = str;
        // F14 (p8-fix-c) — an announced API write whose bytes the project already holds (its own
        // action was accepted and published first: an artboard trash, a restore) is over here.
        // Left set, its base (the version BEFORE that write) was handed to the next, unrelated
        // file edit, which the hub then refused as a base conflict and this disk held.
        localWrite = null;
        recovered();
      } else if (lane === 'css') {
        lastCss = str;
      }
      return false;
    }
    // NOT "skip a value proposed before": the reader reads the file as it is
    // NOW, so an event carrying an earlier proposal's bytes after that
    // proposal was answered is the user going BACK to them (A→B→A, every
    // undo/redo) — skipping it turned a real edit into a false conflict
    // (surface run 2026-09-15, L18).
    if (lane === 'html') {
      try {
        preserveLocal(str);
      } catch {
        reject('history-failed', str, current);
        return false;
      }
      observedBody = str;
    }
    // An API edit announced its base (noteLocalWrite): that is exactly what
    // it was derived from — better than the last agreed body, which a peer
    // revision may have advanced inside the watcher's quiet window.
    const apiBase = lane === 'html' ? (localWrite?.base ?? null) : null;
    // T16 — a change the person made through the UI announced itself; any
    // other file change is a tool's, and may belong to an open AI action.
    const fromUi = localWrite !== null;
    // T24 — the UI operation this write was, when it said.
    const op = lane === 'html' ? localWrite?.op : undefined;
    const label = lane === 'html' ? localWrite?.label : undefined;
    if (lane === 'html') localWrite = null;
    void submit(
      lane,
      value,
      inFlight ? inFlight.lastValue : (apiBase ?? agreedValue(lane)),
      str,
      undefined,
      !fromUi,
      op,
      0,
      undefined,
      undefined,
      label
    );
    return true;
  }

  function applyFromFs(evt: { path: string; bytes: Uint8Array; hash: string }): boolean {
    if (stopped) return false;
    // NOT OURS, SO NOT TOUCHED (#175). The runtime offers every file event to
    // every canvas's projection in turn; decoding the bytes before asking whose
    // path it is cost a 300-canvas project 300 decodes of each write — the
    // file plane's ~2.6 MB ledger, once a second, through a first sync — and
    // took the server to GBs of RSS. It also let a foreign projection consume
    // the owner's echo token from the shared guard below.
    if (laneOfPath(evt.path) === null) return false;
    // Write-inert both ways — a local edit to a stale pre-move file must not
    // revive the retired document (see codec stampMovedTo).
    if (movedToFromDoc(doc) !== null) return false;
    // Echo of our own doc→file write — drop.
    if (opts.echoGuard?.consume(evt.path, evt.hash)) return false;
    // Circuit breaker — a file that won't parse can't spin the loop.
    if (isQuarantined(evt.path, evt.hash)) return false;

    const str = bytesToString(evt.bytes);
    if (acceptedOn()) {
      // Before the cold start has decided, a proposal would race it (and a
      // brand-new canvas is not in the project yet). Remember the path; the
      // file is re-read once the decision is made.
      if (!ready) {
        deferredBeforeReady.set(evt.path, evt.hash);
        return false;
      }
      return proposeFromFs(evt, str);
    }
    // Legacy import: a write the hub would drop must not be made at all.
    if (opts.canWriteDoc && !opts.canWriteDoc()) {
      heldWhileReadOnly.set(evt.path, evt.hash);
      opts.onWriteBlocked?.();
      return false;
    }

    if (evt.path === paths.html) {
      // Watchers can deliver the same projection more than once, including
      // after the one-shot echo token was consumed or expired. These bytes
      // contain no new local edit; diffing them against a newer remote body
      // would turn a delayed notification into a rollback of peer work.
      // Compare only the current baseline, so a deliberate A → B → A edit
      // still imports after B advances lastHtml.
      if (str === lastHtml) return false;
      if (!withinCap(paths.html, str, MAX_HTML_BYTES)) return false;
      if (validation(str) !== null) {
        strike(evt.path, evt.hash);
        reject('invalid-source', str, htmlFromDoc(doc));
        return false;
      }
      clearStrike(evt.path);
      // A PEER CHANGED THE DOC SINCE DISK AND DOC LAST AGREED (`lastHtml`), and
      // this save was authored against that older body. Importing it as a
      // whole-file diff against the doc turned every stale byte into an edit
      // and reverted the peer's work (audit 2026-09-13 P0 #1). Merge from the
      // shared base instead; what the merge cannot prove independent — or a
      // merged body that no longer validates — is preserved and blocked, and
      // the conflict stays until a later save actually resolves it.
      const current = htmlFromDoc(doc);
      let next = str;
      if (lastHtml !== null && current !== lastHtml && current !== str) {
        const merged = mergeSource(lastHtml, str, current);
        if (!merged.ok) {
          reject(merged.reason === 'budget' ? 'merge-budget' : 'local-edit', str, current);
          return false;
        }
        if (validation(merged.merged) !== null) {
          reject('local-edit', str, current);
          return false;
        }
        next = merged.merged;
      }
      try {
        preserveLocal(str);
      } catch {
        reject('history-failed', str, htmlFromDoc(doc));
        return false;
      }
      // Body import + syncMeta stamp in ONE transaction (same FILE_IMPORT
      // origin) — peers get a single update carrying the newest-wins stamp.
      let changed = false;
      try {
        doc.transact(() => {
          changed = applyHtmlToDoc(doc, next, importOrigin);
          if (changed) stampBodyEdit(doc, importOrigin);
        }, importOrigin);
      } catch {
        reject('merge-budget', str, htmlFromDoc(doc));
        return false;
      }
      observedBody = str;
      lastHtml = str;
      recovered();
      if (htmlFromDoc(doc) !== str) {
        // A synchronous peer update can land during the import transaction.
        // Only bytes actually on disk count as the projection's baseline.
        scheduleFlush();
      } else if (changed) {
        opts.journal?.record(slug, { bodyHash: evt.hash }); // DDR-102 checkpoint
        rememberBase(str);
      }
      return changed;
    }
    if (paths.css && evt.path === paths.css) {
      let changed: boolean;
      try {
        changed = applyCssToDoc(doc, str, importOrigin);
      } catch {
        strike(evt.path, evt.hash);
        reject('merge-budget', str, cssFromDoc(doc) ?? '', paths.css);
        return false;
      }
      clearStrike(evt.path);
      if (changed) {
        lastCss = str;
        opts.journal?.record(slug, { cssHash: evt.hash }); // DDR-102 checkpoint
      }
      return changed;
    }
    if (paths.meta && evt.path === paths.meta) {
      // applyMetaToDoc parses internally; a parse failure returns false. Detect
      // it explicitly so the circuit breaker can quarantine a broken sidecar.
      if (!isParseableJsonObject(str)) {
        strike(evt.path, evt.hash);
        return false;
      }
      clearStrike(evt.path);
      const changed = applyMetaToDoc(doc, str, importOrigin);
      if (changed) lastMeta = metaFromDoc(doc);
      return changed;
    }
    if (evt.path === paths.comments) {
      const parsed = tryParseJsonArray(str);
      if (parsed === null) {
        strike(evt.path, evt.hash);
        return false;
      }
      clearStrike(evt.path);
      return applyCommentsToDoc(doc, parsed, importOrigin);
    }
    if (evt.path === paths.annotations) {
      clearStrike(evt.path);
      // Apply + per-lane stamp in ONE transaction (mirrors agent.applyFromFs)
      // so a deliberate delete-all (empty wrapper) carries its freshness and
      // survives cold start on other peers (the 2026-08-14 eraser fix).
      let changed = false;
      doc.transact(() => {
        changed = importAnnotationsFromDisk(doc, str, importOrigin);
        if (changed) stampAnnotationsEdit(doc, importOrigin);
      }, importOrigin);
      return changed;
    }
    return false;
  }

  function reconcile(): void {
    if (stopped) return;
    // A retired doc materialises NOTHING (see codec stampMovedTo).
    if (movedToFromDoc(doc) !== null) return;
    ready = true;
    if (deferredBeforeReady.size && acceptedOn()) {
      const owed = [...deferredBeforeReady];
      deferredBeforeReady.clear();
      for (const [p, hash] of owed) {
        const text = readLocal(p);
        if (text !== null) proposeFromFs({ path: p, hash }, text);
      }
    }
    // Materialize the converged doc to disk (html/css/meta). The *IfChanged
    // writers already guard against clobbering non-empty local with empty doc
    // values, so this is safe to run at cold start before the authoritative
    // seed (Phase E) — it only writes what the doc actually holds.
    if (writeHtmlIfChanged()) writeCssIfChanged();
    writeMetaIfChanged();
    // A document that arrives by pull as part of a multi-document revision is
    // on disk now: the rest of its revision may show.
    const stamped = acceptedOn() ? stampedCohort() : null;
    if (stamped && !seenStamp) observeStamp(stamped);
    // fix/205-s515 — a publication that arrived before the cold start decided (the creator's own
    // `doc.create`, published over the socket before its HTTP answer) was refused by `flush`
    // (not ready) and is first seen HERE. It is on disk now: say it is applied, exactly as
    // `flush` would — or nothing else changes on this document and the replica's applied
    // revision stays one behind the head.
    if (stamped && !held.has('html') && !pending.has('html')) opts.onRevisionApplied?.(stamped[0]);
  }

  return {
    slug,
    importOrigin,
    start() {
      if (started) return;
      // Snapshot before a provider can replace disk. Failure remains fail-closed
      // at the write boundary and is surfaced when a write is attempted.
      try {
        preserveLocal(observedBody);
      } catch {
        /* checked before writes */
      }
      doc.on('update', onDocUpdate);
      started = true;
    },
    applyFromFs,
    reconcile,
    flush,
    adoptBase(body: string, o?: { remember?: boolean }) {
      lastHtml = body;
      observedBody = body;
      // v2-204 — an accepted create IS agreement with the project: persist it like any other
      // accepted value, or the creator restarts with no base and its next offline edit is held.
      if (o?.remember) rememberBase(body);
    },
    vacate() {
      observedBody = null;
      lastHtml = null;
      lastCss = null;
      acceptedOwnCss = null;
      lastMeta = null;
      deferredBeforeReady.clear();
    },
    adoptOwnAccepted(value: string) {
      // Exactly what an answer in this process does (see `submit`): the
      // replica either holds it already, or its publication is still coming.
      const replica = htmlFromDoc(doc);
      if (replica === value) lastHtml = value;
      else {
        lastHtml = replica;
        acceptedOwn = value;
      }
      rememberBase(value);
    },
    adoptOwnAcceptedCss(value: string) {
      const replica = cssFromDoc(doc) ?? '';
      if (replica === value) lastCss = value;
      else {
        lastCss = cssFromDoc(doc);
        acceptedOwnCss = value;
      }
      rememberCssBase(value);
    },
    hold(lane, base, local) {
      held.add(lane);
      if (lane === 'html') {
        lastHtml = base;
        observedBody = null;
      } else if (lane === 'css') {
        lastCss = base;
      }
      reject('local-edit', local, readLaneFromDoc(doc, lane), pathOfLane(lane));
    },
    takeAccepted() {
      if (!held.has('html') && !held.has('css') && rejectedKey === null) return false;
      held.delete('html');
      // #14 — the css twin's conflict is taken with it: the project's css returns to disk (the
      // local css is in its recovery slot since the refusal).
      if (held.delete('css')) {
        lastCss = null;
        acceptedOwnCss = null;
      }
      // The local-edit guard compares disk with `observedBody`; declaring the
      // current disk bytes observed lets the writer replace them.
      observedBody = readLocal(paths.html);
      lastHtml = null;
      dirty = true;
      void flush();
      return true;
    },
    heldCss() {
      if (!paths.css || !held.has('css') || pending.has('css')) return null;
      return { mine: readLocal(paths.css), theirs: cssFromDoc(doc) ?? '' };
    },
    conflictSides() {
      if (!held.has('html') && !held.has('css') && rejectedKey === null) return null;
      const candidate = opts.historyDir ? readRecoveryCandidate(opts.historyDir, paths.html) : null;
      return {
        mine: readLocal(paths.html),
        theirs: htmlFromDoc(doc),
        original: candidate?.original ?? null,
        base: candidate?.base ?? null,
      };
    },
    agreedLane(lane) {
      return pending.get(lane)?.lastValue ?? agreedValue(lane);
    },
    async settleLane(lane, value, ms = 3_000) {
      const want = laneHash(value);
      await untilLaneHash(lane, want, ms);
      const reached = laneHash(readLaneFromDoc(doc, lane)) === want;
      if (!stopped) await flush();
      return reached;
    },
    proposeLane(lane, value, o) {
      if (!acceptedOn() || stopped) return null;
      if (lane === 'html') observedBody = value;
      const inFlight = pending.get(lane);
      if (inFlight?.lastValue === value) return Promise.resolve({ status: 'accepted' });
      if (!inFlight && value === readLaneFromDoc(doc, lane)) {
        held.delete(lane);
        return Promise.resolve({ status: 'accepted' });
      }
      const base = o?.baseContent ?? (inFlight ? inFlight.lastValue : agreedValue(lane));
      return submit(
        lane,
        value,
        base,
        value,
        o?.writeId,
        o?.stageable === true,
        undefined,
        0,
        undefined,
        undefined,
        lane === 'annotations' ? o?.label : undefined
      );
    },
    proposeVia(lane, value, baseContent, via) {
      if (!acceptedOn() || stopped) return null;
      if (lane === 'html') observedBody = value;
      return submit(
        lane,
        value,
        baseContent,
        value,
        undefined,
        false,
        undefined,
        0,
        undefined,
        via
      );
    },
    proposeInverse(value, undoes) {
      if (!acceptedOn() || stopped) return null;
      const inFlight = pending.get('html');
      const base = inFlight ? inFlight.lastValue : agreedValue('html');
      // The disk shows the inverse at once; the projection wrote it, so its fs event is an echo
      // and the disk stays the candidate (`observedBody`) the doc→file writer leaves alone.
      observedBody = value;
      recordEcho(paths.html, value);
      writeAndAnnounce(paths.html, value);
      return submit('html', value, base, value, undefined, false, undefined, 0, undoes);
    },
    noteSourceOp(op) {
      if (localWrite) localWrite.op = op;
    },
    noteLabel(label) {
      if (localWrite) localWrite.label = label;
    },
    noteLocalWrite() {
      if (!acceptedOn() || stopped) return;
      localWrite = { base: readLocal(paths.html), at: Date.now() };
      if (localWriteTimer) clearTimeout(localWriteTimer);
      // The watcher event normally clears this long before; if it never comes
      // (a write that changed nothing), the writer resumes on its own.
      localWriteTimer = setTimeout(() => {
        localWriteTimer = null;
        scheduleFlush();
      }, LOCAL_WRITE_HOLD_MS + 10);
      localWriteTimer.unref?.();
    },
    cancelLocalWrite() {
      localWrite = null;
      scheduleFlush();
    },
    retryDeferred() {
      if (stopped || heldWhileReadOnly.size === 0) return;
      if (!acceptedOn() && opts.canWriteDoc && !opts.canWriteDoc()) return;
      const owed = [...heldWhileReadOnly];
      heldWhileReadOnly.clear();
      for (const [p, hash] of owed) {
        const text = readLocal(p);
        if (text !== null) applyFromFs({ path: p, bytes: new TextEncoder().encode(text), hash });
      }
    },
    async settleDisk(ms = SETTLE_DISK_MS) {
      if (!acceptedOn() || stopped) return 'settled';
      if (held.has('html')) return 'held';
      if (ready && movedToFromDoc(doc) === null) {
        const str = readLocal(paths.html);
        // Only a change nobody proposed yet: what this projection wrote or proposed last is
        // `observedBody`, and an invalid source is left to its own file event (one strike each).
        if (
          str !== null &&
          str !== observedBody &&
          !isQuarantined(paths.html, hashBytes(str)) &&
          validation(str) === null
        ) {
          proposeFromFs({ path: paths.html, hash: hashBytes(str) }, str);
        }
      }
      const end = Date.now() + ms;
      while (pending.has('html') && !stopped && Date.now() < end) {
        await new Promise((r) => setTimeout(r, 20));
      }
      if (held.has('html')) return 'held';
      return pending.has('html') ? 'pending' : 'settled';
    },
    pendingCount() {
      let n = 0;
      for (const p of pending.values()) n += p.count;
      return n;
    },
    stop() {
      stopped = true;
      if (localWriteTimer) clearTimeout(localWriteTimer);
      doc.off('update', onDocUpdate);
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
    },
  };
}

/* ---------------------------------------------------------------- helpers */

function readLocal(p: string): string | null {
  if (!existsSync(p)) return null;
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

function bytesToString(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function isParseableJsonObject(s: string): boolean {
  try {
    const v = JSON.parse(s);
    return !!v && typeof v === 'object' && !Array.isArray(v);
  } catch {
    return false;
  }
}

// Same proto-pollution-safe reviver the agent uses (DDR-054 §2g): strip
// dangerous keys at parse time so a hostile file can't seed __proto__ into the
// comment objects yjs serializes to peers.
function tryParseJsonArray(s: string): unknown[] | null {
  try {
    const parsed = JSON.parse(s, (key, value) => {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') return undefined;
      return value;
    });
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
