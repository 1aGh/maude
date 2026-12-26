// JSON endpoint backers: comments, canvas state, index-data, system-data.
// Returns plain objects; http.ts wraps them in Response.json().

import crypto from 'node:crypto';
import { type Dirent, existsSync, lstatSync, readdirSync, renameSync } from 'node:fs';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat as statp,
} from 'node:fs/promises';
import path from 'node:path';
import {
  filterCommentsAll,
  filterIndexData,
  filterSystemData,
  projectVisibility,
} from './access/filters.ts';
import { currentFrameKey } from './access/frame.ts';
import { refusedInputsFor } from './access/refused-inputs.ts';
import { currentAccess, toDesignRel } from './access/request.ts';
import { asPersonSave, saveHold } from './ai/save-hold.ts';
import { canonicalAnnotations } from './annotations/board-text.ts';
import {
  type Op as AnnotationOp,
  type ApplyResult,
  applyOps as applyAnnotationOpsPure,
  cleanGestureLabel,
  diffToOps,
} from './annotations/ops.ts';
import './annotations/ops-merge.ts';
import { runTagOf } from './annotations/run-tag.ts';
import { parseBoard, serializeBoard } from './annotations/schema.ts';
import { mergedTextSlots } from './annotations/text-steps.ts';
import type { AnnotationElement } from './annotations/types.ts';
import { type BoardGuard, voteDoorOnly } from './annotations/vote-guard.ts';
import { createAssetMirror, s3ConfigFromEnv } from './assets-s3.ts';
import { canvasArtifacts, locatorKeyFor, relocatedName } from './canvas-artifacts.ts';
import {
  FOLDER_WORDS,
  foldToAllowedName,
  nameFromPrompt,
  namesFromPrompt,
  nextFreeCanvasName,
  readCanvasName,
  renderBlankCanvas,
  renderBriefBoard,
  shownTitle,
  UNTITLED_CANVAS,
  validateCanvasName,
  validateFolderName,
} from './canvas-create.ts';
import { rewriteRelativeImports } from './canvas-imports.ts';
import { canvasSlugFromRel } from './canvas-slug.ts';
import { isAnnotationId, isWorldPoint } from './comment-anchor.ts';
import { readAnchors, withSanitizedAnchors } from './comments/anchors.ts';
import { type ImportedFrom, withSanitizedImportedFrom } from './comments/imported-from.ts';
import { localAuthor } from './comments/local-author.ts';
import { mentionsOf } from './comments/mentions.ts';
import {
  applyCommentOp,
  type CommentOp,
  type CommentRecord,
  type OpActor,
  type OpResult,
} from './comments/ops.ts';
import { trashFolderDsCanvas } from './ds/convert.ts';
import { folderSystemOf } from './ds/ds-resolver.ts';
import { DS_CANVAS } from './ds/engine.ts';
import { readHead } from './ds/head.ts';
import { dsRenderIndex } from './ds/render-rev.ts';
import { CANVAS_CREATED_LABEL } from './history/titles.ts';
import { dropPin, rekeyUserState } from './home/user-state.ts';
import { atomicWrite } from './sync/atomic-write.ts';
import { dedupeCommentsById } from './sync/comment-identity.ts';
import { isRuntimeStateRel } from './sync/file-membership.ts';
import { MAX_ANNOTATIONS_BYTES } from './sync/limits.ts';
import { findCloseName, tooCloseText } from './sync-name-key.ts';

// Re-exported so existing external callers (canvas-list-watch.ts, tests) keep
// importing it from api.ts — the actual implementation now lives in
// canvas-slug.ts (a leaf module) so canvas-artifacts.ts can depend on it
// without a cycle back through api.ts.
export { canvasSlugFromRel } from './canvas-slug.ts';

/** Plan T17/L03 — the supporting files the file tree can move, rename and
 *  delete: what it previews (notes, styles, data, images, media, fonts), minus
 *  the canvas's own sidecars, which only ever travel with their canvas. */
export function isSupportingFileRel(rel: string): boolean {
  if (/\.(meta\.json|annotations\.(?:svg|json)|registry\.json)$/i.test(rel)) return false;
  return /\.(md|css|json|txt|ya?ml|svg|png|jpe?g|gif|webp|avif|mp4|webm|mov|mp3|wav|ogg|m4a|woff2?|ttf|otf)$/i.test(
    rel
  );
}

import {
  type AssembleClip,
  type AttributeState,
  assembleCompSource,
  CanvasEditError,
  type ClipInfo,
  type ConvertChildBox,
  type ConvertContainerSpec,
  componentMapForCanvas,
  convertToAbsolute,
  deleteArtboard,
  deleteElement,
  detachComponent,
  duplicateArtboard,
  duplicateElement,
  type EditScope,
  editArrayElementString,
  editAttribute,
  editStyles,
  ensureStamped,
  enumerateClips,
  type InsertKind,
  insertArtboard,
  insertClip,
  insertElement,
  insertElementIntoArtboard,
  type MovePosition,
  moveElement,
  readAttributeState,
  removeAttribute,
  reorderClip,
  resizeArtboard,
  resolveEditScope,
  retimeSequence,
  retimeSequenceByClip,
  editText as runEditText,
  type StyleEdit,
  sayingCanvasWrites,
  setArtboardGuides,
  setArtboardHug,
  setArtboardKind,
  setArtboardLabel,
  setArtboardPrint,
  setArtboardStyle,
  toggleClipHidden,
  usageIdOf,
  writeIdInArtboard,
  writeIdsInArtboard,
} from './canvas-edit.ts';
import {
  applyFitTotalToContent,
  applyOnDisk,
  insertClipAt,
  removeClipRippled,
  seriesMove,
} from './clip-ops.ts';
import type { Context } from './context.ts';
import { lockedRefusal } from './edit-ops/dispatch.ts';
import { attrEditLabel, cssEditLabel } from './edit-ops/op-label.ts';
import { walkIdElements } from './element-ids.ts';
import {
  type AudioMatch,
  type Candidate,
  rankMatches,
  sanitizeReuseText,
} from './generation/audio-library.ts';
import { createHistory } from './history.ts';
import { moduleOwningId, moduleRefusal } from './imported-module-ids.ts';
import { pidOf, projectDir } from './index/snapshot.ts';
import {
  CANVAS_INDEX_SEED_DEBOUNCE_MS,
  CANVAS_INDEX_WRITE_EVENTS,
  type CanvasIndexPart,
  createIndexCache,
  isRootRuntimeRel,
  readCanvasIndexSeed,
  writeCanvasIndexSeed,
  yieldToLoop,
} from './index-cache.ts';
import { createSingleFlight } from './index-flight.ts';
import { clearLocatorSlug, readLocator, writeLocator } from './locator.ts';
import { listMaterializable } from './materialize-client.ts';
import { resolveUrlPathUnder } from './path-containment.ts';
import { STICKERS_DIR } from './paths.ts';
import { getPaperPreset, MAX_PRINT_MM } from './print/units.ts';
import { currentSession, normalizeSessionKey, sessionDir } from './session-scope.ts';
import { SKIP_DIRS } from './skip-dirs.ts';
import { describeSourceOp } from './sync/source-ops.ts';
import { normalizeTreeState, type TreeState } from './tree-state.ts';
import { isWorkspaceMode } from './workspace-mode.ts';

// Directories that never hold user-facing canvases (one source: skip-dirs.ts).
export { SKIP_DIRS };

const HIDDEN_OK = new Set(['.ai', '.claude', '.design']);

// feature-studio-file-preview — binary/media extensions the tree lists so a
// DS's assets/{fonts,graphics,logos,photos,...} files show up (previously
// only their parent folders did, via findFiles's dirsOut accounting). Kept as
// an explicit enumerated list rather than a broad pattern so it can never
// accidentally widen to swallow runtime JSON — findFiles already excludes
// `_`-prefixed entries before this list is even consulted.
export const PREVIEW_ASSET_EXTS = [
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.mp4',
  '.webm',
  '.mov',
  '.mp3',
  '.wav',
  '.ogg',
  '.m4a',
];

// ---------- File tree ----------

/**
 * Find canvas files under a non-DS group root. Phase 3.6+ accepts both `.tsx`
 * (current authoring format) and `.html` (legacy, pre-codemod) so the tree
 * keeps rendering during the migration grace window. DS preview specimens
 * (`system/<ds>/preview/*.html`) intentionally stay `.html` and travel via
 * the DS-aware `findFiles()` path below.
 */
/**
 * True when `abs` is a directory tree holding nothing but folder placeholders
 * (`.gitkeep`, `.DS_Store`) — what a folder projection leaves before any
 * content arrives. False when it is absent, is not a directory, or holds
 * anything real (a symlink counts as real: never followed, never removed).
 */
async function onlyFolderPlaceholders(abs: string, depth = 0): Promise<boolean> {
  if (depth > 16) return false;
  let entries: Dirent[];
  try {
    entries = await readdir(abs, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (!(await onlyFolderPlaceholders(path.join(abs, e.name), depth + 1))) return false;
    } else if (!(e.isFile() && (e.name === '.gitkeep' || e.name === '.DS_Store'))) {
      return false;
    }
  }
  return true;
}

export async function findHtmlFiles(absRoot: string, prefixUnderRepo: string): Promise<string[]> {
  const out: string[] = [];
  let entries: Dirent[];
  try {
    entries = await readdir(absRoot, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (e.name.startsWith('.') && !HIDDEN_OK.has(e.name) && !e.name.startsWith('_')) continue;
    if (e.name.startsWith('_')) continue;
    if (SKIP_DIRS.has(e.name)) continue;
    const full = path.join(absRoot, e.name);
    const rel = path.posix.join(prefixUnderRepo, e.name);
    if (e.isDirectory()) out.push(...(await findHtmlFiles(full, rel)));
    else {
      const low = e.name.toLowerCase();
      if (low.endsWith('.tsx') || low.endsWith('.html')) out.push(rel);
    }
  }
  return out;
}

/**
 * `dirsOut`, when passed, accumulates every directory visited (group-relative
 * POSIX paths, same shape as the returned file paths) — INCLUDING empty ones,
 * since a directory is recorded before recursing into it, not after finding a
 * match inside. feature-file-tree-drag-drop-folders (Task 6) reuses this one
 * traversal instead of adding a second full walk of `system/` (the largest
 * group) just to enumerate directories.
 */
/**
 * Fold the cell's materializable media into a group's checkout listing.
 *
 * On a materializing cell the checkout is not where media lives (DDR-243): a
 * fresh container holds none of it, and the materializer never writes it at
 * its checkout path. Walking the disk alone listed every photo FOLDER and none
 * of the photos. `rels` is the hub journal's answer (designRoot-relative); a
 * path joins the group when it sits under the group, carries an extension the
 * group lists, and would have survived `findFiles`' own skips. Mutates
 * `filePaths` / `dirs` in place, keeps both sorted and duplicate-free.
 */
export function mergeMaterializable(
  filePaths: string[],
  dirs: string[],
  rels: readonly string[],
  { designRel, groupPath, exts }: { designRel: string; groupPath: string; exts: readonly string[] }
): void {
  const groupSegs = groupPath.split('/').filter(Boolean);
  const groupPrefix = `${groupSegs.join('/')}/`;
  const have = new Set(filePaths);
  const haveDirs = new Set(dirs);
  let added = false;
  for (const rel of rels) {
    if (!rel.startsWith(groupPrefix)) continue;
    const lower = rel.toLowerCase();
    if (!exts.some((x) => lower.endsWith(x))) continue;
    const segs = rel.split('/');
    // The same skips `findFiles` applies on the way down.
    if (
      segs.some(
        (seg) =>
          !seg ||
          seg === '..' ||
          seg.startsWith('_') ||
          (seg.startsWith('.') && !HIDDEN_OK.has(seg)) ||
          SKIP_DIRS.has(seg)
      )
    ) {
      continue;
    }
    const full = path.posix.join(designRel, rel);
    if (have.has(full)) continue;
    have.add(full);
    filePaths.push(full);
    added = true;
    // Every folder between the group and the file, so the tree can nest it.
    for (let i = groupSegs.length + 1; i < segs.length; i++) {
      const dir = path.posix.join(designRel, ...segs.slice(0, i));
      if (!haveDirs.has(dir)) {
        haveDirs.add(dir);
        dirs.push(dir);
      }
    }
  }
  if (added) {
    filePaths.sort((a, b) => a.localeCompare(b));
    dirs.sort((a, b) => a.localeCompare(b));
  }
}

export async function findFiles(
  absRoot: string,
  prefix: string,
  exts: string[],
  dirsOut?: string[]
): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(absRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  // 2.0.7 (#207) — a folder's files are `lstat`-ed together, not one await after another: on an
  // 11k-file project the serial awaits alone held `/_index-data` seconds whenever the server was
  // busy. Order is unchanged (each entry keeps its slot; folders are walked in the same order).
  const slots: Array<string[] | Promise<string | null>> = [];
  for (const e of entries) {
    const kind = findFilesEntry(e, exts);
    if (!kind) continue;
    const full = path.join(absRoot, e.name);
    const rel = path.posix.join(prefix, e.name);
    if (kind === 'dir') {
      dirsOut?.push(rel);
      slots.push(await findFiles(full, rel, exts, dirsOut));
    } else {
      // feature-studio-file-preview security review — `e.isFile()` (not just
      // "not a directory") excludes symlinks: a symlink Dirent is neither
      // isDirectory() nor isFile(), so without this check a symlink dropped
      // into an assets/ folder (e.g. pointing at ~/.ssh/id_rsa, named to fit
      // an allowlisted extension) would be listed and, since this feature
      // makes every listed row one-click-fetchable, served straight into the
      // preview panel.
      //
      // A HARDLINK survives `isFile()` (hardlinks are, by design, ordinary
      // files — same inode, indistinguishable from the "original" at the
      // Dirent level), so it needs a second check: `nlink > 1` means this
      // directory entry shares its inode with at least one other name
      // somewhere on the filesystem. A design system's own assets are never
      // legitimately multiply-linked, so excluding them closes the same
      // one-click-disclosure path for a hardlink planted at, say, a
      // teammate's readable dotfile.
      slots.push(
        lstat(full).then(
          (st) => (singlyLinked(st) ? rel : null),
          () => null
        )
      );
    }
  }
  const out: string[] = [];
  for (const slot of slots) {
    if (Array.isArray(slot)) {
      for (const f of slot) out.push(f);
      continue;
    }
    const rel = await slot;
    if (rel !== null) out.push(rel);
  }
  return out;
}

/** What `findFiles` does with one directory entry: walk it, list it (after the link check), or skip it. */
function findFilesEntry(e: Dirent, exts: readonly string[]): 'dir' | 'file' | null {
  if (e.name.startsWith('.') && !HIDDEN_OK.has(e.name)) return null;
  if (e.name.startsWith('_')) return null;
  if (SKIP_DIRS.has(e.name)) return null;
  if (e.isDirectory()) return 'dir';
  // `isFile()` excludes symlinks (see findFiles)
  if (e.isFile() && exts.some((x) => e.name.toLowerCase().endsWith(x))) return 'file';
  return null;
}
/** A hardlinked file (`nlink > 1`) is never listed (see findFiles). */
const singlyLinked = (st: { nlink: number }) => st.nlink <= 1;

/**
 * #207 (list speed) — `findFiles` in one go: the same entries, skips, link check and order, without
 * an await per folder and per file. The tree's first answer walks this way: StudyFi's 109 folders and
 * 1.5k files take ~20 ms, where the awaited walk gave the loop away ~1.7k times and, on a server busy
 * right after boot, took most of a second.
 */
export function findFilesSync(
  absRoot: string,
  prefix: string,
  exts: string[],
  dirsOut?: string[]
): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(absRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const out: string[] = [];
  for (const e of entries) {
    const kind = findFilesEntry(e, exts);
    if (!kind) continue;
    const full = path.join(absRoot, e.name);
    const rel = path.posix.join(prefix, e.name);
    if (kind === 'dir') {
      dirsOut?.push(rel);
      for (const f of findFilesSync(full, rel, exts, dirsOut)) out.push(f);
      continue;
    }
    try {
      if (singlyLinked(lstatSync(full))) out.push(rel);
    } catch {}
  }
  return out;
}

// ---------- Comments ----------

/**
 * Phase 6 — single reply on a comment thread. `id` is `r_<hex>`; persists inside
 * the parent `Comment.thread[]`. Bodies are bounded the same way as comment
 * bodies (4000 chars), and `@handle` tokens in `body` flow into the parent's
 * `mentions[]` union.
 */
export interface Reply {
  id: string;
  author: string;
  body: string;
  created: string;
  /** S8.17b — a reply written in another tool (Figma). `author` stays the person who imported it. */
  importedFrom?: ImportedFrom;
}

export interface Comment {
  id: string;
  file: string;
  selector: string;
  /** Occurrence index among `querySelectorAll(selector)` — disambiguates a
   * component repeated within one artboard. Absent on legacy comments. */
  index?: number;
  dom_path: string[];
  tag: string;
  classes: string;
  bounds: { x: number; y: number; w: number; h: number } | null;
  html_excerpt: string;
  text: string;
  status: 'open' | 'resolved';
  created: string;
  resolved_at: string | null;
  // Phase 6 — author + threading + mentions. Default-filled on read for legacy
  // comments missing these fields (see `loadCommentsForFile`); persisted on next
  // write. `author` defaults to the local `git config user.name` resolved at
  // create time, `thread` to `[]`, `mentions` to `[]`.
  author: string;
  thread: Reply[];
  mentions: string[];
  /** enhanced-video-editing (Task 23) — a TIMELINE anchor: preferred
   *  `{ clipStableId, frameOffset }` (survives reorder/ripple), fallback
   *  `{ frame }` (track-level). Absent on ordinary element comments. Comment
   *  text is untrusted user/peer text (DDR-054) — rendered as text, never
   *  into TSX. */
  timeline?: { clipStableId?: string; frameOffset?: number; frame?: number; lane?: string };
  /** #134/#136 — anchor on an annotation (an element `id` in `*.annotations.json`).
   *  Absent on element and floating comments. See comment-anchor.ts. */
  annotationId?: string;
  /** World point of the comment: the anchor of a floating comment, the last
   *  known place of an anchored one. Absent on legacy comments. */
  world?: { x: number; y: number };
  /** S8.17b — the thread was written in another tool (Figma): who wrote it there, as a label.
   *  `author` stays the person who imported it. Never a mention target (comments/imported-from.ts). */
  importedFrom?: ImportedFrom;
}

export interface GitCommitter {
  name: string;
  email: string;
  commits: number;
}

/** S11.12 — how Keep both names and fills its copy (`duplicateCanvas`). */
export interface DuplicateCanvasOpts {
  /** The word after the name: "copy" (the default) or "this Mac" (Keep both). */
  suffix?: 'copy' | 'this Mac';
  /** The copy's `.meta.json` title (Keep both: "<name> (this Mac)"). */
  title?: string;
  /** The copy's source, instead of the original file's bytes now. */
  source?: string;
}

/** P8 G1a — the hub comment door refused or could not be reached (sync/comment-door.ts). */
export type DoorRefusal = { ok: false; status: number; code: string; error: string };

export type CreateCanvasResult =
  | { ok: true; file: string; rel: string; slug: string }
  | { ok: false; status: number; error: string };

export type DeleteCanvasResult =
  | { ok: true; rel: string; slug: string; trashed: string[]; trashDir: string }
  | { ok: false; status: number; error: string };

// feature-file-tree-drag-drop-folders (Task 3/4).
export type MoveCanvasResult =
  | { ok: true; fromRel: string; toRel: string; fromSlug: string; toSlug: string; moved: string[] }
  | { ok: false; status: number; error: string };

export type CreateFolderResult =
  | { ok: true; dir: string }
  | { ok: false; status: number; error: string };

/** Phase 12 — result of an in-canvas direct edit (`editCss` / `editText`). */
export type EditOpResult =
  /** `previous` — what a css/attr write replaced (`null` = was unset); absent
   *  when it was an expression no literal undo can restore. */
  | { ok: true; delta: number; seq?: number; previous?: string | null }
  /** `conflict` = the target no longer held the caller's expected value; `code: 'locked'` = the target carries
   *  the shared lock (409, the edit-op's own refusal — p8-lock-reasons). */
  | { ok: false; status: number; error: string; conflict?: true; code?: 'locked' };

/**
 * Optional expected-current value for a css/attr write (audit 2026-09-13 P1
 * #5). An absent `expected` key keeps the unconditional legacy behaviour; a
 * present one must be a bounded string or `null` ("currently unset").
 */
function expectedValueOf(input: {
  expected?: unknown;
}): { ok: true; expected?: string | null } | { ok: false } {
  if (!Object.hasOwn(input, 'expected') || input.expected === undefined) return { ok: true };
  if (input.expected === null) return { ok: true, expected: null };
  if (typeof input.expected === 'string' && input.expected.length <= 256) {
    return { ok: true, expected: input.expected };
  }
  return { ok: false };
}

/**
 * Phase 12.1 (DDR-138) — result of a node-move reorder. Carries the re-settle
 * hints the client uses to re-select the moved element through the positional
 * `data-cd-id` churn: `movedId` (recomputed positional id == the post-reload DOM
 * id, best-effort) and `semanticId` (the moved element's `data-dc-element`, which
 * survives the move verbatim — the reliable key when present).
 */
export type ReorderOpResult =
  | { ok: true; delta: number; movedId: string | null; semanticId: string | null; seq: number }
  | { ok: false; status: number; error: string; code?: 'locked' };

export type ReorderRevertResult =
  | { ok: true; dir: 'undo' | 'redo' }
  | { ok: false; status: number; error: string };

/** S4.7 — one lane of a two-lane action, as file text (the runtime canonicalizes). */
export interface LaneChange {
  /** S2.9b adds `meta`: an artboard move and its annotation riders (one action). S2.10b adds `html`:
   *  an edit-op's source and its layout lane (a copy and its place, an artboard moved to the trash). */
  lane: 'annotations' | 'comments' | 'meta' | 'html';
  text: string;
  baseText: string;
}

/** S2.9b — the `annotations` rider of an artboard move (routes/canvas-meta-rider.ts). */
export interface RiderMove {
  ops: readonly AnnotationOp[];
  /** The bus's `undoGroup`: the write id the layout and its riders share. */
  actionId: string;
  /** The move-delta rule over the board and the layout the meta holds now; a refusal writes nothing. */
  check(
    board: readonly AnnotationElement[],
    layoutBefore: unknown
  ): { status: number; body: Record<string, unknown> } | null;
}

export type RiderMoveResult =
  | { ok: true; meta: Record<string, unknown>; actionId?: string; queued?: boolean }
  | { ok: false; status: number; body: Record<string, unknown> };

export interface LanesOutcome {
  status: 'accepted' | 'rejected';
  code?: string;
  actionId?: string;
  /** Not answered yet: the proposal waits in the durable outbox. */
  queued?: boolean;
}

/** S4.7 — the home a two-lane action goes to (the hub runtime or the local home). */
export interface LanesProposer {
  /** Accepted-revisions mode: the action IS the change; the disk is written raw. */
  accepted: boolean;
  send(lanes: LaneChange[]): Promise<LanesOutcome>;
}

export type ConvertChange<T> = (cur: {
  board: AnnotationElement[];
  comments: Comment[];
}) =>
  | { ok: true; ops: AnnotationOp[]; comments: Comment[]; result: T }
  | { ok: false; status: number; body: Record<string, unknown> };

/** What a conversion replaced — the no-home undo token's payload. */
export interface ConvertSnapshot {
  file: string;
  /** canonical board text ('' = no board) */
  boardBefore: string;
  boardAfter: string;
  commentsBefore: Comment[];
  commentsAfter: Comment[];
}

export type ConvertResult<T> =
  | {
      ok: true;
      result: T;
      snapshot: ConvertSnapshot;
      actionId?: string;
      queued?: boolean;
    }
  | { ok: false; status: number; body: Record<string, unknown> };

export interface Api {
  // File tree
  fileSlug(file: string): string;
  loadCommentsForFile(file: string): Promise<Comment[]>;
  saveCommentsForFile(file: string, list: Comment[]): Promise<void>;
  /**
   * S2.2b — rewrite one canvas's comment list through the one publish path (shared doc first, then
   * disk): `fn` gets the current list and returns the new one, or null for "no change". Used by
   * `element.set-id` to move element pins with a renamed id.
   */
  rewriteComments(file: string, fn: (list: Comment[]) => Comment[] | null): Promise<void>;
  loadAllComments(): Promise<Record<string, Comment[]>>;
  /**
   * Resolve a canvas URL slug back to its repo-relative `file` path by scanning
   * the ACTUAL canvas files under each canvas group — independent of whether the
   * canvas has any comments yet. The inverse of `fileSlug`. Returns null when no
   * canvas matches. Load-bearing for collab: a peer that has not yet received any
   * comment for a canvas must still resolve the file to MATERIALIZE the first
   * hub-pushed comment to disk (the receiving-peer projection gap, DDR-064).
   */
  fileForSlug(slug: string): Promise<string | null>;
  commentsAdd(payload: Partial<Comment> & { file: string; text: string }): Promise<Comment | null>;
  commentsPatch(id: string, patch: Partial<Comment>): Promise<Comment | null>;
  commentsDelete(id: string): Promise<boolean>;
  commentsAddReply(id: string, payload: { body: string; author?: string }): Promise<Comment | null>;
  /** S9.7b — `POST /_api/comments/op` (routes/comments.ts): one op on `file`'s threads. */
  commentOp(file: string, op: CommentOp, actor: OpActor): Promise<OpResult | DoorRefusal>;
  commentFileOf(id: string): Promise<string | null>;
  gitCommitters(): Promise<GitCommitter[]>;
  /**
   * Phase 8 — local `git config user.name`, cached for the process lifetime.
   * Used by the collab client to derive a stable color hash per peer.
   * Empty string when git is unset; the client falls back to `anonymous-<pid>`.
   */
  gitCurrentUser(): Promise<string>;
  parseMentions(text: string): string[];
  // Canvas state
  loadCanvasState(file: string): Promise<Record<string, unknown> | null>;
  saveCanvasState(file: string, state: Record<string, unknown>): Promise<void>;
  loadTreeState(): Promise<TreeState>;
  saveTreeState(state: TreeState): Promise<TreeState>;
  timelineMediaLoad(key: string): Promise<Record<string, unknown> | null>;
  timelineMediaSave(key: string, data: Record<string, unknown>): Promise<boolean>;
  // Canvas meta sidecar (Phase 4 T5 — .design/ui/<slug>.meta.json)
  loadCanvasMeta(file: string): Promise<Record<string, unknown> | null>;
  /** DDR-148 — raw .tsx source for the Timeline sequence/keyframe parser. */
  loadCanvasSource(
    file: unknown
  ): Promise<{ ok: true; source: string } | { ok: false; status: number; error: string }>;
  patchCanvasMeta(
    file: string,
    patch: Record<string, unknown>
  ): Promise<Record<string, unknown> | null>;
  /**
   * S3.5 — the versioned `.meta.json` writer outside the layout lane (`PATCH /_api/present-meta`):
   * writes `nextText` and fires the same `onMetaChanged` hook (→ meta `lane.replace`, `baseText` =
   * the file text it replaced) and cell announce as a layout write. No `last_modified` stamp. False
   * when the path is refused.
   */
  writeCanvasMetaText(
    file: string,
    nextText: string,
    baseText: string | null,
    /** S2.10b — `hooks: false`: an accepted-mode action already carries the lane (no `onMetaChanged`) */
    opts?: { hooks?: boolean }
  ): Promise<boolean>;
  // Annotations board (DDR-242 — .design/<slug>.annotations.json)
  /** Canonical board text; a not-yet-migrated legacy SVG is read through the migration. */
  loadAnnotations(file: string): Promise<string | null>;
  /** Strict read: an existing board that can't be read is `ok: false`, never an empty board. */
  readBoard(
    file: string
  ): Promise<{ ok: true; text: string | null } | { ok: false; error: string }>;
  /**
   * S4.V4 G4 — `readBoard`, but a live collab room's board wins over the file its debounced flush has
   * not caught up with: read-your-writes for a door that reads right after `applyAnnotationOps` (the vote
   * door: start → GET, start → ballot).
   */
  readBoardLive(
    file: string
  ): Promise<{ ok: true; text: string | null } | { ok: false; error: string }>;
  /** Whole-board write (board text or legacy SVG, canonicalized). */
  saveAnnotations(file: string, text: string, writeId?: string, base?: string): Promise<boolean>;
  /** The canvas write path: an op batch under the DDR-242 merge rule. */
  applyAnnotationOps(
    file: string,
    ops: readonly AnnotationOp[],
    actionId?: string,
    /** S2.10c — `hooks: false`: the file only (no live room, no change hook) — an accepted-mode
     *  action already carries the annotations lane (routes/edit.ts, an artboard moved to the trash) */
    opts?: {
      hooks?: boolean;
      /** sec-a M1 — refuse the WHOLE batch when the guard names a change (HTTP writers pass
       *  `voteDoorOnly`; the in-process vote door passes none). `refused` in the result. */
      guard?: BoardGuard;
      /**
       * T7.3b (#113) — the gesture in words the canvas said ("Ticked “Write the post”"): untrusted,
       * cleaned here; the row (and the ⌘Z toast) reads it in place of "Edit annotations". A
       * run-tagged batch never carries it — the run names its own action.
       */
      label?: unknown;
    }
  ): Promise<AnnotationOpsResult>;
  /** Materialize a document snapshot without publishing it as another user edit. */
  projectAnnotations(file: string, text: string, isCurrent: () => boolean): Promise<boolean>;
  /** S4.7 — the board and the comments of one canvas as ONE project action. */
  convertLanes<T>(
    file: string,
    change: ConvertChange<T>,
    proposer: LanesProposer | null
  ): Promise<ConvertResult<T>>;
  /** S4.7 — the no-home undo of a conversion (refused `stale` once a lane moved on). */
  restoreConversion(s: ConvertSnapshot): Promise<{ ok: boolean; reason?: string }>;
  /** S2.9b — an artboard move + its annotation riders as ONE project action. */
  moveArtboardsWithRider(
    file: string,
    layout: unknown,
    rider: RiderMove,
    proposer: LanesProposer | null
  ): Promise<RiderMoveResult>;
  // Phase 23 — content-addressed binary image write (drag-drop / paste / picker)
  saveAsset(bytes: Uint8Array): Promise<SaveAssetResult>;
  /** Stage F1 — list content-addressed image/video assets for the AssetPicker. */
  listAssets(): Promise<{ ok: true; assets: AssetListing[] }>;
  /** feature-ai-media-generation (Task 1.2) — read a content-addressed
   *  `assets/<sha8>.<ext>` source's bytes + sniffed mime for the image-edit /
   *  image-to-video generation flows. Contained to <designRoot>/assets/;
   *  null for an unknown/contained-out path. */
  readAssetBytes(rel: unknown): Promise<{ bytes: Uint8Array; mime: string } | null>;
  /** feature-ai-media-generation (Task 2.6) — write a caption sidecar
   *  (`assets/<sha8>.srt|.vtt`) next to a content-addressed source, so a cloud
   *  STT result lands where the local whisper path also writes it. Contained to
   *  <designRoot>/assets/; text byte-capped; format allowlisted. */
  writeCaptionSidecar(
    sourceRel: unknown,
    format: unknown,
    text: unknown
  ): Promise<{ ok: boolean; path?: string; error?: string }>;
  /** feature-ai-media-generation (Task 2.5) — write the audio-intent sidecar
   *  (`assets/<sha8>.audio.json`) for reuse-before-you-pay search. */
  writeAudioIntent(
    assetRel: unknown,
    meta: { kind?: string; prompt?: string; provider?: string; model?: string; at?: string }
  ): Promise<{ ok: boolean; path?: string; error?: string }>;
  /** feature-ai-media-generation (Task 2.5) — keyword-search the project's own
   *  generated audio by recorded intent; ranked reuse candidates. */
  searchAudioLibrary(query: unknown, limit?: number): Promise<AudioMatch[]>;
  /** Phase 4 (feature-whiteboard-annotation-improvements) — the bundled sticker
   *  catalogue (MAUDE's own, not the served project's) for the StickerPicker. */
  listStickers(): Promise<{ ok: true; packs: StickerPack[] }>;
  /** DDR-148 — streaming variant for the HTTP route (100 MB video without a
   *  full in-RAM buffer). Sniffs + caps + content-addresses like saveAsset. */
  saveAssetFromStream(stream: ReadableStream<Uint8Array>): Promise<SaveAssetResult>;
  /** Issue #126 — chunked upload for video/audio past the one-shot cap. */
  startAssetChunkSession(
    totalSize: unknown
  ): Promise<
    | { ok: true; session: string; chunkBytes: number; chunkCount: number }
    | { ok: false; status: number; error: string }
  >;
  writeAssetChunk(
    sessionId: unknown,
    index: unknown,
    stream: ReadableStream<Uint8Array>
  ): Promise<{ ok: true } | { ok: false; status: number; error: string }>;
  finishAssetChunkSession(sessionId: unknown): Promise<SaveAssetResult>;
  abortAssetChunkSession(
    sessionId: unknown
  ): Promise<{ ok: true } | { ok: false; status: number; error: string }>;
  // Persist a clipboard-pasted ACP composer image → runtime `_chat/attachments/`,
  // returns an absolute path (Phase 31 follow-up — POST /_api/acp/attachment).
  saveChatAttachment(bytes: Uint8Array): Promise<SaveAssetResult>;
  // Resolve a content-addressed attachment name (`<sha8>.<ext>`) to its absolute
  // path, or null (GET /_api/acp/attachment — the read side of the pair above).
  resolveChatAttachment(name: unknown): Promise<string | null>;
  // Create a blank brief board OR an assembled video-comp from the browser
  // (Phase 22 — POST /_api/canvas; DDR-150 P4 Task 12 adds kind "video-comp").
  createCanvas(input: {
    name?: unknown;
    kind?: unknown;
    group?: unknown;
    fromPrompt?: unknown;
    clips?: unknown;
    fps?: unknown;
    width?: unknown;
    height?: unknown;
  }): Promise<CreateCanvasResult>;
  // Duplicate a canvas beside itself ("<name> copy") — POST /_api/canvas
  // { duplicateOf }. Source, meta and the whiteboard layer; not comments or
  // history, which belong to the original.
  duplicateCanvas(input: { file?: unknown } & DuplicateCanvasOpts): Promise<CreateCanvasResult>;
  // Soft-delete a canvas from the browser (Phase 22 — DELETE /_api/canvas)
  deleteCanvas(input: { file?: unknown }): Promise<DeleteCanvasResult>;
  // feature-file-tree-drag-drop-folders (Task 3) — move/rename a canvas + its
  // full artifact set (POST /_api/fs-move).
  moveCanvas(input: { file?: unknown; toDir?: unknown }): Promise<MoveCanvasResult>;
  // feature-file-tree-drag-drop-folders (Task 4) — create an empty folder
  // inside a canvas group, with a `.gitkeep` (POST /_api/fs-mkdir).
  createFolder(input: { parent?: unknown; name?: unknown }): Promise<CreateFolderResult>;
  // Phase 12 (DDR-103) — single-property inline CSS edit (POST /_api/edit-css).
  // Main-origin only: writes one key into the element's inline `style={{}}` object.
  editCss(input: {
    canvas?: unknown;
    id?: unknown;
    property?: unknown;
    value?: unknown;
    reset?: unknown;
    idIndex?: unknown;
    /** Expected current value (string) or `null` = currently unset. Absent = unconditional. */
    expected?: unknown;
  }): Promise<EditOpResult>;
  // Phase 12 (DDR-103) — inline text-content edit (POST /_api/edit-text). Main-origin only.
  editText(input: {
    canvas?: unknown;
    id?: unknown;
    text?: unknown;
    occurrence?: unknown;
    before?: unknown;
  }): Promise<EditOpResult>;
  // Phase 12.2 (DDR-104) — custom HTML attribute edit (POST /_api/edit-attr). Main-origin
  // only. The CSS panel's "custom HTML attribute" escape hatch (data-*, aria-*, role, …);
  // writes a plain JSX attribute via editAttribute's non-`style.` path.
  editAttr(input: {
    canvas?: unknown;
    id?: unknown;
    attr?: unknown;
    value?: unknown;
    reset?: unknown;
    expected?: unknown;
  }): Promise<EditOpResult>;
  // Phase 12.1 (DDR-138) — node-move reorder (POST /_api/reorder). Main-origin
  // only. Moves the element with data-cd-id `id` to `position` relative to
  // `refId` (reparent-capable), snapshotting pre-move for /design:rollback.
  reorder(input: {
    canvas?: unknown;
    id?: unknown;
    refId?: unknown;
    position?: unknown;
  }): Promise<ReorderOpResult>;
  /** DDR-148 — Timeline drag-to-retime a sequence's durationInFrames / from. */
  retimeSequenceOp(input: {
    canvas?: unknown;
    // DDR-150 P2 — prefer stableId (comp-scoped, multi-comp-safe) over index.
    stableId?: unknown;
    artboardId?: unknown;
    contentHash?: unknown;
    index?: unknown;
    durationInFrames?: unknown;
    from?: unknown;
  }): Promise<{ ok: true; seq?: number } | { ok: false; status: number; error: string }>;
  // DDR-150 P3 — remove a clip addressed by stableId (fingerprint + semantic
  // gate; refuses the only clip; drops an adjacent transition in a series).
  removeSequenceOp(input: {
    canvas?: unknown;
    stableId?: unknown;
    artboardId?: unknown;
    contentHash?: unknown;
  }): Promise<{ ok: true; seq?: number } | { ok: false; status: number; error: string }>;
  // DDR-150 P4 — insert a new <Sequence> (optionally with media) after a comp's
  // last clip. Returns the new clip's stableId.
  insertSequenceOp(input: {
    canvas?: unknown;
    artboardId?: unknown;
    from?: unknown;
    durationInFrames?: unknown;
    mediaTag?: unknown;
    src?: unknown;
  }): Promise<
    | { ok: true; stableId: string | null; seq?: number }
    | { ok: false; status: number; error: string }
  >;
  // DDR-150 P5 — z-order reorder: move a standalone <Sequence> before/after a
  // sibling (render stacking), reusing moveElement + the semantic gate. Both
  // clips are fingerprint-checked. Returns the moved clip's (re-settled) stableId.
  reorderSequenceOp(input: {
    canvas?: unknown;
    artboardId?: unknown;
    stableId?: unknown;
    contentHash?: unknown;
    refStableId?: unknown;
    refContentHash?: unknown;
    position?: unknown;
  }): Promise<
    | { ok: true; stableId: string | null; seq?: number }
    | { ok: false; status: number; error: string }
  >;
  // DDR-150 dogfood — replace a media src that lives in an array literal
  // (the showreel `CLIPS[i].src` pattern), addressed by mediaArrayRef.
  editArraySrcOp(input: {
    canvas?: unknown;
    arrayName?: unknown;
    index?: unknown;
    field?: unknown;
    value?: unknown;
  }): Promise<{ ok: true; seq?: number } | { ok: false; status: number; error: string }>;
  // DDR-150 dogfood — hide/show a clip (gates its body behind {false && …}).
  toggleHideOp(input: {
    canvas?: unknown;
    stableId?: unknown;
    artboardId?: unknown;
    contentHash?: unknown;
  }): Promise<
    { ok: true; hidden: boolean; seq?: number } | { ok: false; status: number; error: string }
  >;
  // DDR-150 P2 — the single authoritative clip enumerator for a video-comp.
  // Read-only; the Timeline addresses every op by the returned `stableId`
  // (never a regex document-order index — the multi-comp mis-hit defect).
  compClips(input: { canvas?: unknown; artboardId?: unknown }): Promise<
    | {
        ok: true;
        compName: string | null;
        artboardId: string | null;
        fps: number | null;
        durationInFrames: number | null;
        clips: Array<Omit<ClipInfo, 'start' | 'end'>>;
      }
    | { ok: false; status: number; error: string }
  >;
  // Stage I (feature-element-editing-robustness) — general element structural
  // edits. Each logs a whole-file undo seq (reverted via reorderRevert).
  /** Delete an element by data-cd-id (reused-component instance via idIndex). */
  deleteElementOp(input: {
    canvas?: unknown;
    id?: unknown;
    idIndex?: unknown;
  }): Promise<
    | { ok: true; deletedId: string; seq?: number }
    | { ok: false; status: number; error: string; code?: 'locked' }
  >;
  /**
   * feature-4 T8 (convert-to-absolute, DDR-188) — rewrite a container's stamped
   * children to `position:absolute` with frozen boxes (+ container relative), in
   * ONE whole-file write with ONE undo `seq`.
   */
  convertChildrenToAbsoluteOp(input: {
    canvas?: unknown;
    containerId?: unknown;
    containerIdIndex?: unknown;
    containerSetRelative?: unknown;
    allowShared?: unknown;
    children?: unknown;
    containers?: unknown;
    dissolve?: unknown;
  }): Promise<
    { ok: true; seq?: number } | { ok: false; status: number; error: string; code?: 'locked' }
  >;
  /**
   * Insert a synthesized div/text/image relative to a reference element, OR —
   * when the artboard has no element to anchor on yet — as a direct child of
   * `artboardId` (the tool-palette "+ Element" empty-artboard fallback).
   * Exactly one of `refId` / `artboardId` must be provided.
   */
  insertElementOp(input: {
    canvas?: unknown;
    refId?: unknown;
    artboardId?: unknown;
    position?: unknown;
    kind?: unknown;
    src?: unknown;
    refIndex?: unknown;
  }): Promise<
    | { ok: true; newId: string | null; seq?: number }
    | { ok: false; status: number; error: string; code?: 'locked' }
  >;
  /** Insert a new empty artboard from a screen-size preset. */
  insertArtboardOp(input: {
    canvas?: unknown;
    id?: unknown;
    label?: unknown;
    width?: unknown;
    height?: unknown;
  }): Promise<
    { ok: true; artboardId: string; seq?: number } | { ok: false; status: number; error: string }
  >;
  /** Duplicate an artboard at a new width (feature-3-web-artboards T3). */
  duplicateArtboardOp(input: {
    canvas?: unknown;
    artboardId?: unknown;
    width?: unknown;
  }): Promise<
    { ok: true; artboardId: string; seq?: number } | { ok: false; status: number; error: string }
  >;
  /** Free-hand artboard resize — write width/height numeric props (DDR-027, D4). */
  resizeArtboardOp(input: {
    canvas?: unknown;
    artboardId?: unknown;
    width?: unknown;
    height?: unknown;
  }): Promise<{ ok: true; seq?: number } | { ok: false; status: number; error: string }>;
  /** Toggle an artboard's Hug/Fixed height sizing mode (CSS-panel control). */
  setArtboardHugOp(input: {
    canvas?: unknown;
    artboardId?: unknown;
    fixed?: unknown;
    freezeHeight?: unknown;
  }): Promise<{ ok: true; seq?: number } | { ok: false; status: number; error: string }>;
  /** Set artboard "more settings" — background / padding / layout / gap. */
  setArtboardStyleOp(input: {
    canvas?: unknown;
    artboardId?: unknown;
    background?: unknown;
    padding?: unknown;
    layout?: unknown;
    gap?: unknown;
  }): Promise<{ ok: true; seq?: number } | { ok: false; status: number; error: string }>;
  /** Kind-switch surfaces (T8) — context menu + Inspector picker. */
  setArtboardKindOp(input: {
    canvas?: unknown;
    artboardId?: unknown;
    kind?: unknown;
  }): Promise<{ ok: true; seq?: number } | { ok: false; status: number; error: string }>;
  /** Rename an artboard (T25/L08 — double-click its name on the canvas). */
  setArtboardLabelOp(input: {
    canvas?: unknown;
    artboardId?: unknown;
    label?: unknown;
  }): Promise<{ ok: true; seq?: number } | { ok: false; status: number; error: string }>;
  /** Generic layout guides (T5) — replace-whole-prop write. */
  setArtboardGuidesOp(input: {
    canvas?: unknown;
    artboardId?: unknown;
    guides?: unknown;
  }): Promise<{ ok: true; seq?: number } | { ok: false; status: number; error: string }>;
  /** feature-2-print-artboards T2 — paper/orientation/bleed/margins, replace-whole-prop write. */
  setArtboardPrintOp(input: {
    canvas?: unknown;
    artboardId?: unknown;
    print?: unknown;
  }): Promise<{ ok: true; seq?: number } | { ok: false; status: number; error: string }>;
  /** Duplicate an element (Cmd+D) — a copy as the next sibling, whole-file undo. */
  duplicateElementOp(input: {
    canvas?: unknown;
    id?: unknown;
    idIndex?: unknown;
  }): Promise<
    { ok: true; newId: string | null; seq?: number } | { ok: false; status: number; error: string }
  >;
  /** Delete an artboard by its `id` prop (whole-file undo seq). */
  deleteArtboardOp(input: {
    canvas?: unknown;
    artboardId?: unknown;
  }): Promise<{ ok: true; seq?: number } | { ok: false; status: number; error: string }>;
  /** Edit-scope verdict (local vs shared component instance) for the INV-3 badge. */
  editScopeOp(input: {
    canvas?: unknown;
    id?: unknown;
    rendered?: unknown;
  }): Promise<({ ok: true } & EditScope) | { ok: false; status: number; error: string }>;
  /** feature-4 T7a — Layers-panel component map (purple instance rows). */
  componentMapOp(input: {
    canvas?: unknown;
  }): Promise<
    | { ok: true; map: Record<string, { component: string; root: boolean; usages: number }> }
    | { ok: false; status: number; error: string }
  >;
  /** feature-4 detach-component — clone the definition + repoint ONE usage. */
  detachComponentOp(input: {
    canvas?: unknown;
    id?: unknown;
    idIndex?: unknown;
  }): Promise<
    | { ok: true; detachedName: string; seq?: number }
    | { ok: false; status: number; error: string; code?: 'locked' }
  >;
  // Undo/redo a prior reorder by seq (Cmd+Z from the canvas undo stack). Whole-
  // file content swap from the in-memory revert log — immune to the positional
  // data-cd-id churn a reorder causes (inverse-descriptor undo would go stale).
  // Refuses (409) when the canvas changed since the reorder (external edit).
  reorderRevert(input: {
    canvas?: unknown;
    seq?: unknown;
    dir?: unknown;
  }): Promise<ReorderRevertResult>;
  // Aggregate data
  /** `viewer.role` — the proxy-vouched role in a cell (`null` on a desktop). */
  /** #207 — `fresh`: wait for a real build instead of a previous run's copy (`indexStale`).
   *  `partial`: with no copy either, the bare listing may answer first (`indexPartial`). */
  buildIndexData(viewer?: {
    role?: string | null;
    fresh?: boolean;
    partial?: boolean;
  }): Promise<unknown>;
  buildSystemData(dsName?: string | null): Promise<unknown>;
}

export interface ApiHooks {
  /**
   * Publish a comments mutation to the SHARED DOC (and the shell's sidebar).
   *
   * `comments` is the post-mutation list, handed over IN MEMORY — issue #111.
   * The hook used to take only `file` and re-read `_comments/<slug>.json`
   * itself, which put a full disk round-trip between the mutation's write and
   * the doc publish. `Room.flush()` fires on ANY doc update (every hub update
   * re-arms it), so on a hub-linked project a flush landed inside that window,
   * projected the PRE-mutation doc back over the file, and the new comment was
   * gone before the hook's own read reached it — "only the first comment
   * stays". Passing the list removes the read, and `publishComments` awaits
   * this hook BEFORE touching disk so the doc is never the stale side.
   */
  /** `base` — the list this mutation started from (a merge hint for the project). */
  onCommentsChanged: (file: string, comments: Comment[], base?: Comment[]) => void | Promise<void>;
  /**
   * Fires after every successful annotations write with the new canonical
   * board text, the action/write id and the board text it replaced (a merge
   * base for accepted revisions). `recordedWithLanes`: the caller sends this board to the op log in the
   * same action as another lane (`proposer.send(lanes)` — the artboard move rider, a conversion), so the
   * hook must not record it a second time as a stroke of its own; the room bridge still runs.
   * `contested` (T5.2, #165): ids whose text this write merged 3-way against a collaborator's change —
   * the disk path's half of the room's contest (annotations/text-steps.ts); the home refuses its ⌘Z.
   */
  onAnnotationsChanged?: (
    file: string,
    text: string,
    writeId?: string,
    base?: string,
    recordedWithLanes?: boolean,
    contested?: readonly string[],
    /** T7.3b (#113) — the person's op batch said what gesture it was ("Ticked …"; cleaned). */
    label?: string
  ) => void;
  /**
   * Apply an op batch to the canvas's LIVE collab room, when one holds the
   * board (code review H1). `null` = no live room / accepted mode — the batch
   * goes to disk. The room's persistence projects the result to the file.
   */
  /** S4.V4 G4 — the live room's board text (`null` = no live room / accepted mode: read the file). */
  readAnnotationsLive?: (file: string) => string | null;
  applyAnnotationOpsLive?: (
    file: string,
    ops: readonly AnnotationOp[],
    actionId?: string,
    /** sec-a M1 — checked against the ROOM's before/after; a hit writes nothing (`'refused'`). */
    guard?: BoardGuard,
    /** T7.3b — the gesture in words, for the room's projection (`takeFlushLabel`). */
    label?: string
  ) => ApplyResult | 'too-large' | 'refused' | null;
  /**
   * Accepted-revisions mode (DDR-241): propose a folder operation as ONE
   * project action before touching disk. Absent, or answering `null`, means
   * the project is not in that mode and the local operation is the whole story.
   */
  /**
   * A layout (shared meta) write, with the file text it replaced — accepted
   * revisions propose it with that base instead of inferring one.
   */
  onMetaChanged?: (file: string, text: string, baseText: string | null) => void;
  proposeFolder?: (
    op:
      | { op: 'dir.create'; path: string }
      | { op: 'dir.delete'; path: string }
      | { op: 'dir.move'; from: string; to: string }
  ) => Promise<{ status: 'accepted' | 'rejected'; code?: string; queued?: boolean }> | null;
  /**
   * feature-file-tree-drag-drop-folders (Task 3) — is a collab room pinned
   * (a shared-doc hub provider attached, DDR-064)? `moveCanvas` refuses the
   * move rather than rename a file out from under a live hub session.
   */
  isRoomPinned?: (slug: string) => boolean;
  /**
   * The MOVE protocol (codec `stampMovedTo`): stamp the slug's shared document
   * retired-to-`toRel`, push the stamp, and detach the sync provider — so the
   * move can proceed instead of being refused. On a cell EVERY canvas is
   * pinned (the studio child's own runtime holds the doc), which made the
   * pinned refusal a universal "cannot move anything in the cloud".
   * Returns false when no runtime carries the slug — the caller keeps the
   * refusal for that case (an unretired pinned room is still unsafe to move).
   */
  retireCanvasForMove?: (fromSlug: string, toRel: string) => Promise<boolean>;
  /** Flush + force-tear-down a canvas's collab room ahead of a move (best
   *  effort — a room may not be live for the slug at all). */
  flushAndDropRoom?: (slug: string) => Promise<void>;
  /** Retarget `_active.json` (active/open_tabs/selected) after a move. */
  retargetActive?: (fromFile: string, toFile: string) => void;
}

// FigJam v3 — the annotation sanitizer moved to annotations-model.ts (the
// schema owner; the allowlist guards exactly that vocabulary, and the
// headless `maude design annotate` write verb needs it without pulling the
// server modules). Re-exported here so every existing `from './api.ts'`
// import keeps working unchanged.
export { ASSET_IMAGE_HREF_RE, sanitizeAnnotationSvg } from './annotations-model.ts';
export type { AnnotationOp };
/** Outcome of an annotations op batch (DDR-242 §4). */
export interface AnnotationOpsResult {
  ok: boolean;
  /** Whether the board changed (false for a no-op batch). */
  changed: boolean;
  /** Ops the board could not take: `gone` (element deleted), `invalid`, `stale` (strict undo). */
  rejected: Array<{ id?: string; reason: string; fields?: string[] }>;
  error?: string;
  /** The board on disk exists but can't be read — nothing was written (HTTP 409). */
  unreadable?: boolean;
  /** sec-a M1 — the batch's guard refused it (a vote / ballot change off the vote door; HTTP 403). */
  refused?: string;
}

/**
 * Phase 23 — per-file ceiling for a still image. Raised 10 MB → 50 MB (still
 * well under the video cap / MAX_REQUEST_BODY headroom) after a real drone
 * photo tripped the old ceiling. Overridable via `MAUDE_ASSET_MAX_IMAGE_BYTES`
 * (bytes), mirroring {@link ASSET_MAX_VIDEO_BYTES}'s override. The route lives
 * on the (untrusted) canvas origin (DDR-088), and images stream through the
 * same category-capped writer as video/audio (`saveAssetFromStream`), so
 * raising this doesn't reintroduce the memory-amplification risk DDR-088 capped.
 */
export const ASSET_MAX_BYTES = (() => {
  const env = Number(process.env.MAUDE_ASSET_MAX_IMAGE_BYTES);
  return Number.isFinite(env) && env > 0 ? env : 50 * 1024 * 1024;
})();

/**
 * Phase 23 security review (DDR-088 follow-up) — aggregate per-server-instance
 * write budget for `/_api/asset`. Content-addressing dedupes IDENTICAL bytes,
 * but a one-byte mutation (a PNG `tEXt` chunk / a single pixel) yields a fresh
 * sha8 each time, so dedup is NOT a disk-fill defense. This caps total bytes a
 * single dev-server instance will ever write to `assets/` — generous for real
 * reference material, but bounds a scripted loop from the untrusted canvas
 * origin. Overridable via `MAUDE_ASSET_SESSION_BUDGET` (bytes) for power users.
 */
export const ASSET_SESSION_BUDGET = (() => {
  const env = Number(process.env.MAUDE_ASSET_SESSION_BUDGET);
  // DDR-148 raised 256 MB → 1 GB for video/audio; issue #126 raised it to 4 GB
  // once chunked upload allowed 512 MB clips (1 GB = two drops, then 429 until
  // restart). Still an aggregate per-server-instance disk-fill bound, now also
  // charged up front by chunk-session reservations; env-overridable.
  return Number.isFinite(env) && env > 0 ? env : 4 * 1024 * 1024 * 1024;
})();

/**
 * gate-b-c4k — what ONE canvas frame (subject + canvas set, access/frame.ts `currentFrameKey`) may
 * write to `assets/` per server instance, inside `ASSET_SESSION_BUDGET` (still the global
 * backstop). Canvas code in a frame is untrusted (DDR-054) and c4i lets an editable frame upload:
 * without this one frame's loop spent the whole budget and the owner's own drops answered 429
 * until a restart. Two full chunked clips by default; `MAUDE_ASSET_FRAME_BUDGET` (bytes).
 */
export const ASSET_FRAME_BUDGET = (() => {
  const env = Number(process.env.MAUDE_ASSET_FRAME_BUDGET);
  return Number.isFinite(env) && env > 0 ? env : 1024 * 1024 * 1024;
})();

/**
 * gate-b-c4l (LOW) — what ALL frames together may write per server instance: one shared counter
 * over every frame-originated upload, capped at half of `ASSET_SESSION_BUDGET` (an override,
 * `MAUDE_ASSET_FRAMES_BUDGET`, can only lower it). Per-frame budgets alone summed to the global
 * one across N frames (one per canvas the opener can open), and the owner's main-origin drops then
 * answered 429; the main origin now always keeps at least the other half.
 */
export const ASSET_FRAMES_BUDGET = (() => {
  const half = Math.floor(ASSET_SESSION_BUDGET / 2);
  const env = Number(process.env.MAUDE_ASSET_FRAMES_BUDGET);
  return Number.isFinite(env) && env > 0 ? Math.min(env, half) : half;
})();

/**
 * Phase 23 — content-type sniff from the first bytes (magic numbers). The
 * declared name / extension / Content-Type is NEVER trusted — the bytes decide
 * the stored extension (a `.png` name carrying GIF bytes is stored as `.gif`).
 * SVG (XML/text) matches nothing here → returns null → rejected, so a
 * script-bearing vector can't ride in through the image route. See DDR (Task 9).
 */
export function sniffImageType(bytes: Uint8Array): 'png' | 'jpg' | 'gif' | 'webp' | null {
  const b = bytes;
  // PNG — 89 50 4E 47 0D 0A 1A 0A
  if (
    b.length >= 8 &&
    b[0] === 0x89 &&
    b[1] === 0x50 &&
    b[2] === 0x4e &&
    b[3] === 0x47 &&
    b[4] === 0x0d &&
    b[5] === 0x0a &&
    b[6] === 0x1a &&
    b[7] === 0x0a
  ) {
    return 'png';
  }
  // JPEG — FF D8 FF
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  // GIF — "GIF87a" / "GIF89a"
  if (
    b.length >= 6 &&
    b[0] === 0x47 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x38 &&
    (b[4] === 0x37 || b[4] === 0x39) &&
    b[5] === 0x61
  ) {
    return 'gif';
  }
  // WEBP — "RIFF"????"WEBP"
  if (
    b.length >= 12 &&
    b[0] === 0x52 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x46 &&
    b[8] === 0x57 &&
    b[9] === 0x45 &&
    b[10] === 0x42 &&
    b[11] === 0x50
  ) {
    return 'webp';
  }
  return null;
}

export interface SaveAssetResult {
  ok: boolean;
  status?: number;
  error?: string;
  /** Relative `assets/<sha8>.<ext>` path on success. */
  path?: string;
}

/** Stage F1 — one media asset in the AssetPicker listing. */
export interface AssetListing {
  /** designRoot-relative path (`assets/<sha8>.<ext>`) — what a src/href uses. */
  path: string;
  name: string;
  ext: string;
  kind: 'image' | 'video' | 'audio';
  size: number;
  mtimeMs: number;
}

/** Phase 4 (feature-whiteboard-annotation-improvements) — one bundled sticker. */
export interface StickerItem {
  file: string;
  keywords: string[];
  /** Servable path — `/_stickers/<pack>/<file>` (main-origin static route). */
  url: string;
}

/** A bundled sticker pack — one `apps/studio/stickers/<slug>/manifest.json`. */
export interface StickerPack {
  slug: string;
  name: string;
  author: string;
  attributionUrl: string;
  license: string;
  stickers: StickerItem[];
}

/** DDR-148 — media category, decides which per-file cap applies. */
export type AssetCategory = 'image' | 'video' | 'audio';

export interface AssetTypeInfo {
  /** Stored file extension (bytes decide it, never the upload name). */
  ext: string;
  category: AssetCategory;
}

/**
 * DDR-148 — per-file ceiling for time-based media (video + audio). Images keep
 * the tighter {@link ASSET_MAX_BYTES} cap. Overridable via
 * `MAUDE_ASSET_MAX_VIDEO_BYTES` (bytes) for power users. The route lives on the
 * (untrusted) canvas origin, so this cap + the session budget + the streamed
 * write are the trust mitigation, exactly like the image caps (DDR-088).
 */
export const ASSET_MAX_VIDEO_BYTES = (() => {
  const env = Number(process.env.MAUDE_ASSET_MAX_VIDEO_BYTES);
  return Number.isFinite(env) && env > 0 ? env : 100 * 1024 * 1024;
})();

/** The byte cap for a category. */
export function assetCapForCategory(category: AssetCategory): number {
  return category === 'image' ? ASSET_MAX_BYTES : ASSET_MAX_VIDEO_BYTES;
}

function envBytes(name: string, fallback: number): number {
  const env = Number(process.env[name]);
  return Number.isFinite(env) && env > 0 ? env : fallback;
}

/**
 * Issue #126 — chunked upload for video/audio past {@link ASSET_MAX_VIDEO_BYTES}.
 * Each request carries one fixed-size chunk, so Bun's global body ceiling
 * (`MAX_REQUEST_BODY`, server.ts) never has to rise; only the reassembled file
 * may be larger. The default ceiling equals the desktop sync lane's 512 MiB
 * push/pull cap (sync/asset-push.ts) — a bigger clip would land locally and
 * silently never reach a peer.
 */
// Whole bytes, and never above the one-shot cap: a chunk must always fit under
// the global request ceiling (`MAX_REQUEST_BODY`) that this whole design keeps.
export const ASSET_CHUNK_BYTES = Math.min(
  Math.floor(envBytes('MAUDE_ASSET_CHUNK_BYTES', 16 * 1024 * 1024)),
  ASSET_MAX_VIDEO_BYTES
);
export const ASSET_MAX_CHUNKED_BYTES = Math.floor(
  envBytes('MAUDE_ASSET_MAX_CHUNKED_BYTES', 512 * 1024 * 1024)
);
/** Idle time after which an unfinished chunk session is swept. */
export const ASSET_CHUNK_SESSION_TTL_MS = envBytes(
  'MAUDE_ASSET_CHUNK_SESSION_TTL_MS',
  30 * 60 * 1000
);
/** A session that never received a chunk holds a slot + reservation for no
 *  reason — a blind cross-site or scripted start must not pin it for the TTL. */
export const ASSET_CHUNK_EMPTY_SESSION_TTL_MS = envBytes(
  'MAUDE_ASSET_CHUNK_EMPTY_SESSION_TTL_MS',
  60 * 1000
);
/** Absolute age cap — re-sending a chunk keeps a session idle-fresh, not alive forever. */
export const ASSET_CHUNK_SESSION_MAX_AGE_MS = envBytes(
  'MAUDE_ASSET_CHUNK_SESSION_MAX_AGE_MS',
  2 * 60 * 60 * 1000
);
/** Open chunk sessions per server instance — bounds dirs/fds beyond the byte budget. */
export const ASSET_CHUNK_MAX_SESSIONS = Math.floor(envBytes('MAUDE_ASSET_CHUNK_MAX_SESSIONS', 4));

const UNSUPPORTED_ASSET_MSG =
  'unsupported media type — png/jpeg/gif/webp images or mp4/mov/webm/mp3/wav/m4a media only (SVG/script rejected)';

function capError(category: AssetCategory | undefined, mediaCap = ASSET_MAX_VIDEO_BYTES): string {
  if (category === 'image') {
    return `image exceeds the ${Math.round(ASSET_MAX_BYTES / (1024 * 1024))} MB cap`;
  }
  const mb = Math.round(mediaCap / (1024 * 1024));
  return `media exceeds the ${mb} MB cap`;
}

/** Concatenate a small list of chunks (used only for the ≤ few-KB sniff head). */
function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let len = 0;
  for (const c of chunks) len += c.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/**
 * DDR-148 — magic-byte type sniff for the WIDENED asset route: images (via
 * {@link sniffImageType}) PLUS time-based media. The declared name / extension
 * / Content-Type is NEVER trusted — the bytes decide the stored extension AND
 * the category (→ which cap applies). The server only sniffs; it never PARSES a
 * container (parsing happens in the sandboxed capture browser). Anything that
 * isn't a recognised raster/video/audio magic number (SVG, HTML, arbitrary
 * script) → null → rejected (415). Needs ≥ 12 bytes for the ISO-BMFF brands.
 */
export function sniffAssetType(bytes: Uint8Array): AssetTypeInfo | null {
  const img = sniffImageType(bytes);
  if (img) return { ext: img, category: 'image' };
  const b = bytes;
  // ISO-BMFF (mp4 / mov / m4a): "ftyp" box at offset 4, brand at offset 8.
  if (
    b.length >= 12 &&
    b[4] === 0x66 && // f
    b[5] === 0x74 && // t
    b[6] === 0x79 && // y
    b[7] === 0x70 // p
  ) {
    const brand = String.fromCharCode(b[8] ?? 0, b[9] ?? 0, b[10] ?? 0, b[11] ?? 0);
    if (brand === 'qt  ') return { ext: 'mov', category: 'video' };
    if (brand.startsWith('M4A')) return { ext: 'm4a', category: 'audio' };
    if (brand.startsWith('M4V')) return { ext: 'm4v', category: 'video' };
    // isom / mp41 / mp42 / avc1 / iso2 / iso5 / dash / mp4v / … → treat as mp4.
    return { ext: 'mp4', category: 'video' };
  }
  // Matroska / WebM — EBML header 1A 45 DF A3.
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    return { ext: 'webm', category: 'video' };
  }
  // MP3 — "ID3" tag OR a frame-sync (0xFF followed by 0b111xxxxx).
  if (b.length >= 3 && b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) {
    return { ext: 'mp3', category: 'audio' };
  }
  if (b.length >= 2 && b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0) {
    return { ext: 'mp3', category: 'audio' };
  }
  // WAV — "RIFF"????"WAVE".
  if (
    b.length >= 12 &&
    b[0] === 0x52 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x46 &&
    b[8] === 0x57 &&
    b[9] === 0x41 &&
    b[10] === 0x56 &&
    b[11] === 0x45
  ) {
    return { ext: 'wav', category: 'audio' };
  }
  return null;
}

export function createApi(ctx: Context, hooks: ApiHooks): Api {
  const onCommentsChanged = hooks.onCommentsChanged;
  const onAnnotationsChanged = hooks.onAnnotationsChanged;
  const { paths, cfg } = ctx;
  // p8-a1-save-hold — a person's save held behind an AI interpreter call says its bytes when it lands;
  // p8-sec2-attrib A1 — and every person's source save it hears is noted as theirs (`notePersonWrite`)
  saveHold().attach({
    emit: (ev, p) => ctx.bus.emit(ev, p),
    on: (ev, fn) => ctx.bus.on(ev, fn),
    designRoot: paths.designRoot,
  });

  // Phase 12.1 — in-memory reorder revert log (Cmd+Z for drag/keyboard moves).
  // Whole-file {before, after} per reorder, keyed by a monotonic seq the client
  // stores in its undo record. Ephemeral by design: a server restart drops it
  // (undo answers 404 and the canvas stack entry is a no-op, honest failure).
  const REORDER_LOG_CAP = 50;
  const reorderLog = new Map<
    number,
    { abs: string; before: string; after: string; undoActionId?: string }
  >();
  let reorderSeq = 0;

  // DDR-150 dogfood #1 — the SAME whole-file log backs the Timeline clip ops
  // (retime / remove / insert / z-reorder / replace-src): every successful op
  // registers its {before, after} and returns the seq; the shell keeps a
  // per-canvas undo/redo stack of seqs and replays them through
  // /_api/reorder-revert (guarded whole-file swap, 409 on divergence).
  function logUndo(abs: string, before: string, after: string): number {
    const seq = ++reorderSeq;
    reorderLog.set(seq, { abs, before, after });
    while (reorderLog.size > REORDER_LOG_CAP) {
      const oldest = reorderLog.keys().next().value;
      if (oldest === undefined) break;
      reorderLog.delete(oldest);
    }
    return seq;
  }

  /**
   * The studio just wrote `after` to canvas `rel` itself: say so, with what it did. The home then records the
   * person's own `edit` (undoable by ⌘Z) rather than an `outside` change the ⌘Z projection never reaches —
   * the file-watcher alone cannot tell a ⌘D from an external editor's save (P8-B2).
   */
  function noteSourceWritten(rel: string, after: string, label: string): void {
    ctx.bus.emit('source-written', { rel, content: after, label });
  }

  /** One finished structural edit: its undo seq, and the home told it was the person's (see `noteSourceWritten`). */
  function logEdit(rel: string, abs: string, before: string, after: string, label: string): number {
    const seq = logUndo(abs, before, after);
    noteSourceWritten(rel, after, label);
    return seq;
  }

  /**
   * F4 — `fn`'s canvas writes said BEFORE their bytes land (`source-writing`, the local home's early note),
   * like routes/edit.ts: the watcher, or a ⌘Z's undo-stack read, arriving between the bytes and
   * `source-written` (one file read later) then finds the person's edit, never an `outside` change. A
   * write that throws takes its note back (`source-write-failed`, F5).
   */
  function sayingWrites<T>(
    base: string,
    label: string | undefined,
    fn: () => Promise<T>
  ): Promise<T> {
    let replaced = base;
    return sayingCanvasWrites(
      {
        ...(label ? { label } : {}),
        writing: (abs, content) => {
          ctx.bus.emit('source-writing', {
            rel: path.relative(paths.designRoot, abs),
            content,
            base: replaced,
            ...(label ? { label } : {}),
          });
          replaced = content;
        },
        failed: (abs, content) =>
          ctx.bus.emit('source-write-failed', {
            rel: path.relative(paths.designRoot, abs),
            content,
          }),
      },
      fn
    );
  }

  // ── Structural-write throttle + source-size ceiling (G3 security, DDR-152) ──
  // The new structural verbs (delete / insert-element / insert-artboard /
  // resize-artboard) are the first that let an UNTRUSTED active canvas both
  // *remove* and *grow* its own source: the shell relays a canvas's `dgn:*`
  // request after gating only on `e.source === activeWin` — there is no user
  // gesture on the wire, so a hostile on-load script can drive these in a loop.
  // Two bounds close the disk-fill / silent-shred DoS the adversarial review
  // flagged (mirrors the ASSET_SESSION_BUDGET the /_api/asset lane already has,
  // DDR-088 — this is the OTHER untrusted-origin disk-write surface):
  //   (a) a per-api token bucket caps the sustained rate. A human does a few
  //       structural edits/sec; a scripted loop can't beat the refill, which
  //       keeps every whole-file _history snapshot + RAM undo entry rate-bound.
  //   (b) a growth op is refused once the source already exceeds
  //       MAX_CANVAS_SOURCE, so inserts can't inflate the .tsx (and the snapshot
  //       + undo copies it holds) without bound. Deletes/shrinks always pass.
  // Bucket state is per-createApi (each test/instance starts full); env-tunable.
  const STRUCTURAL_BURST = (() => {
    const env = Number(process.env.MAUDE_STRUCTURAL_BURST);
    return Number.isFinite(env) && env > 0 ? Math.floor(env) : 40;
  })();
  const STRUCTURAL_REFILL_PER_SEC = 8;
  let structuralTokens = STRUCTURAL_BURST;
  let structuralLastRefill = Date.now();
  /** Consume one token; false when the caller is over the sustained rate. */
  function takeStructuralToken(): boolean {
    const now = Date.now();
    structuralTokens = Math.min(
      STRUCTURAL_BURST,
      structuralTokens + ((now - structuralLastRefill) / 1000) * STRUCTURAL_REFILL_PER_SEC
    );
    structuralLastRefill = now;
    if (structuralTokens < 1) return false;
    structuralTokens -= 1;
    return true;
  }
  const RATE_LIMITED = {
    ok: false as const,
    status: 429,
    error: 'too many structural edits — slow down',
  };
  const MAX_CANVAS_SOURCE = (() => {
    const env = Number(process.env.MAUDE_MAX_CANVAS_SOURCE);
    return Number.isFinite(env) && env > 0 ? Math.floor(env) : 512 * 1024;
  })();

  function fileSlug(file: string): string {
    return canvasSlugFromRel(file, paths.designRel);
  }

  // S1.23b — names that collide in sync. Two names that differ only in what the sync slug flattens
  // (an em dash vs a hyphen, `a%20b` vs `a b`, case, `ui/a/b` vs `ui/a-b`) share ONE sync document,
  // and one canvas would overwrite the other on every peer. Every path that writes a new canvas or
  // folder name asks here first; `sync-name-key.ts` holds the key and the words.
  /** Every canvas under a canvas group, as design-root-relative paths (`ui/Poster.tsx`). */
  async function allCanvasRels(): Promise<string[]> {
    const drPrefix = paths.designRel.replace(/^\/+|\/+$/g, '');
    const out: string[] = [];
    for (const g of cfg.canvasGroups) {
      let files: string[];
      try {
        files = await findHtmlFiles(
          path.join(paths.designRoot, g.path),
          path.posix.join(paths.designRel, g.path)
        );
      } catch {
        continue;
      }
      for (const f of files)
        out.push(f.startsWith(`${drPrefix}/`) ? f.slice(drPrefix.length + 1) : f);
    }
    return out;
  }

  /** The 409 for `toRel` (a canvas or a folder, design-root-relative) when its sync key is one an
   *  existing different canvas already has. `except` is what is moving (the same canvas, or a batch
   *  that goes together). Returns null when the name is clear. */
  async function closeCanvasName(
    name: string,
    toRel: string,
    except: (rel: string) => boolean = () => false
  ): Promise<{ ok: false; status: 409; error: string } | null> {
    const other = findCloseName(toRel, await allCanvasRels(), except);
    if (!other) return null;
    const dir = path.posix.dirname(toRel);
    return {
      ok: false,
      status: 409,
      error: tooCloseText(name, other, dir === '.' ? '' : dir),
    };
  }

  /** Same, for a FOLDER name among the folders beside it: two sibling folders that share a key give
   *  every same-named canvas inside them one document. */
  async function closeFolderName(
    name: string,
    parentRel: string,
    selfRel?: string
  ): Promise<{ ok: false; status: 409; error: string } | null> {
    let entries: Dirent[];
    try {
      entries = await readdir(path.join(paths.designRoot, parentRel), { withFileTypes: true });
    } catch {
      return null;
    }
    const siblings = entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_'))
      .map((e) => path.posix.join(parentRel, e.name));
    const toRel = path.posix.join(parentRel, name);
    const other = findCloseName(toRel, siblings, (r) => r === selfRel);
    if (!other) return null;
    return { ok: false, status: 409, error: tooCloseText(name, other, parentRel) };
  }

  /** True when both paths are the one file or folder (a case-only rename on a case-insensitive
   *  volume: the target "exists" because it is the source). */
  async function isSameEntry(a: string, b: string): Promise<boolean> {
    try {
      const [sa, sb] = await Promise.all([statp(a), statp(b)]);
      return sa.dev === sb.dev && sa.ino === sb.ino && sa.ino !== 0;
    } catch {
      return false;
    }
  }

  async function fileForSlug(slug: string): Promise<string | null> {
    // Authoritative slug → canvas-file resolver: enumerate the real canvas
    // files under each canvas group and match by the canonical slug. Unlike a
    // comments-file scan, this resolves even when the canvas has NO comments yet
    // — the fix for the receiving-peer projection gap where a fresh peer could
    // not locate the file to write the first hub-pushed comment (DDR-064).
    for (const g of cfg.canvasGroups) {
      const groupAbs = path.join(paths.designRoot, g.path);
      const groupRel = path.posix.join(paths.designRel, g.path);
      let files: string[];
      try {
        files = await findHtmlFiles(groupAbs, groupRel);
      } catch {
        continue;
      }
      for (const rel of files) {
        if (fileSlug(rel) === slug) return rel;
      }
    }
    return null;
  }

  /**
   * sec-a2 (Windows backslash) — a per-canvas sidecar is ONE file directly in `dir`.
   * `canvasSlugFromRel` flattens `/` but not `\`, and on Windows `path.join` treats `\` as a
   * separator, so a canvas named `..\..\x` reached a board or comment file outside the design
   * root. A slug carrying `\` is refused everywhere (it is never a canvas a person made in the
   * studio, which writes `/`), and the result must still sit directly in `dir`. Throws — every
   * caller is a read that already fails soft or a write that must not happen.
   */
  function sidecarPath(dir: string, file: string, suffix: string): string {
    const slug = fileSlug(file);
    const base = path.resolve(dir);
    const abs = path.resolve(base, `${slug}${suffix}`);
    if (!slug || slug.includes('\\') || slug.includes('\0') || path.dirname(abs) !== base) {
      throw new Error('not a canvas path');
    }
    if (slugSidecarRefused(abs)) throw new Error('not a canvas path');
    return abs;
  }

  /**
   * gate-b-c4g — a canvas-only session (every frame is one) reaches a SLUG-keyed sidecar only when
   * its closure owns it. `ui/a-b.tsx`, `ui/a/b.tsx` and `UI/A-B.tsx` fold to one slug and so share
   * one comments file and one board; the closure gives that shared set to none of them
   * (access/closure.ts `ownedOf`), so a frame on A neither reads nor writes B's threads.
   */
  function slugSidecarRefused(abs: string): boolean {
    const access = currentAccess();
    if (!access.canvasOnly) return false;
    const closure = projectVisibility(ctx).closureOf(access);
    const rel = path.relative(paths.designRoot, abs).split(path.sep).join('/');
    return !closure?.owned.has(rel);
  }

  function commentsPath(file: string): string {
    return sidecarPath(paths.commentsDir, file, '.json');
  }

  async function loadCommentsForFile(file: string): Promise<Comment[]> {
    try {
      const raw = await Bun.file(commentsPath(file)).text();
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return [];
      // Phase 6 — default-fill `author` / `thread` / `mentions` for legacy
      // rows. No write-back here; the on-disk shape stays stable until the
      // next mutation persists the upgraded record.
      //
      // Deduped by comment identity first (issue #112). This is the read half
      // of the repair: a project whose `_comments/<slug>.json` was already
      // doubled by the pre-fix sync lane heals the moment it is loaded, and no
      // consumer — pins, sidebar, `/_comments`, the /design:edit agent — ever
      // sees the same comment eight times. First occurrence wins, matching the
      // rule the codec and the cold-start union use.
      return dedupeCommentsById(arr).map(backfillComment);
    } catch {
      return [];
    }
  }

  // Security (adversarial review 2026-07-30): every anchor is read by the /design:edit agent as
  // navigation, and a comment can arrive from an UNTRUSTED hub peer (DDR-054) via the sync-persist
  // path, which does NOT go through commentsAdd. So the anchors are re-clamped HERE, at the read
  // boundary every consumer passes through (comments/anchors.ts — one reader for the studio and
  // the hub door): a shape that fails is dropped, the comment renders detached, never deleted.
  function backfillComment(raw: unknown): Comment {
    // S8.17b — + the Figma-writer label on the root and each reply (comments/imported-from.ts).
    const c = withSanitizedImportedFrom(withSanitizedAnchors((raw ?? {}) as Partial<Comment>));
    return {
      ...(c as Comment),
      author: typeof c.author === 'string' ? c.author : '',
      thread: Array.isArray(c.thread) ? c.thread : [],
      mentions: Array.isArray(c.mentions) ? c.mentions : [],
    };
  }

  async function saveCommentsForFile(file: string, list: Comment[]) {
    // The write half of the #112 repair, and the reason it belongs HERE: this
    // is the one choke point every writer passes through — the API mutations,
    // and the collab room's `persistJson`, which materializes the Y.Array
    // straight to disk. Deduping at the door means a doc caught mid-convergence
    // (or a peer still running the old wholesale write) cannot persist a
    // duplicated list as the canvas's new truth, which is how the doubling
    // survived restarts and compounded.
    await Bun.write(commentsPath(file), JSON.stringify(dedupeCommentsById(list), null, 2));
  }

  /**
   * Land one comments mutation: SHARED DOC FIRST, disk second (issue #111).
   *
   * The order is the fix, not a style choice. Under DDR-064 the room's Y.Doc is
   * the shared object and `_comments/<slug>.json` is its projection — and
   * `Room.flush()` projects doc→file on an 800 ms trailing debounce that ANY
   * doc update re-arms, hub traffic included. So on a linked project a flush is
   * almost always pending, and any window in which the doc is behind the file
   * is a window in which that flush silently writes the older list back.
   *
   * Publishing to the doc first removes the window instead of narrowing it: a
   * flush firing at any point from here on carries a doc that already holds the
   * mutation. Both halves are awaited, so the HTTP response cannot report a
   * comment the doc never received.
   *
   * The list is deduped ONCE here so the doc and the file are handed byte-equal
   * content — otherwise the file→doc import that follows the write would see a
   * difference and re-enter the loop.
   */
  async function publishComments(file: string, list: Comment[], base?: Comment[]): Promise<void> {
    const settled = dedupeCommentsById(list);
    await onCommentsChanged(file, settled, base ? dedupeCommentsById(base) : undefined);
    await saveCommentsForFile(file, settled);
  }

  async function rewriteComments(
    file: string,
    fn: (list: Comment[]) => Comment[] | null
  ): Promise<void> {
    const list = await loadCommentsForFile(file);
    const next = fn(structuredClone(list));
    if (next) await publishComments(file, next, list);
  }

  async function loadAllComments(): Promise<Record<string, Comment[]>> {
    const out: Record<string, Comment[]> = {};
    let entries: Dirent[];
    try {
      entries = await readdir(paths.commentsDir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.json')) continue;
      try {
        const raw = await readFile(path.join(paths.commentsDir, e.name), 'utf8');
        const arr = JSON.parse(raw);
        if (!Array.isArray(arr) || arr.length === 0) continue;
        const file = arr[0]?.file as string | undefined;
        // gate-b-c4g — a canvas's own (slug-named) comments file that its canvas-only session's
        // closure does not own is a file two canvases share (one slug): the map below keys it by
        // its first row's canvas, which may be the other one. Not this session's.
        if (
          file &&
          `${fileSlug(file)}.json` === e.name &&
          slugSidecarRefused(path.join(paths.commentsDir, e.name))
        )
          continue;
        // Backfill legacy rows so callers see the v2 shape uniformly.
        if (file) out[file] = arr.map(backfillComment);
      } catch {
        /* ignore */
      }
    }
    // S9.10 (V2-1.16 L10) — only the canvases THIS request's session sees. Every id-based
    // mutation below scans this map, so an invisible id answers as a missing one (U1).
    return filterCommentsAll(out, projectVisibility(ctx).current(), paths.designRel);
  }

  function newCommentId(): string {
    return `c_${crypto.randomBytes(6).toString('hex')}`;
  }

  function newReplyId(): string {
    return `r_${crypto.randomBytes(6).toString('hex')}`;
  }

  // ---------- Git author resolution ----------
  //
  // Author defaults flow from `git config user.name` resolved against the
  // repo root. Cached for the lifetime of the process — the local git
  // identity doesn't shift mid-session and `Bun.spawn` is cheap-but-not-free.

  //
  // The cache is the in-flight ANSWER, not a flag: a flag set before the spawn finished handed every caller
  // during that spawn '' — and `localAuthor('')` is the OS account, so at boot the shell's `/_api/git-user`
  // read the account name while each later comment was signed with the git name (r2-e2e-fix: the
  // Comments panel's Mine read 0 and the row never said "You").
  let cachedGitUser: Promise<string> | null = null;
  function gitCurrentUser(): Promise<string> {
    cachedGitUser ??= (async () => {
      try {
        const proc = Bun.spawn(['git', 'config', 'user.name'], {
          cwd: paths.repoRoot,
          windowsHide: true,
          stdout: 'pipe',
          stderr: 'pipe',
        });
        const out = await new Response(proc.stdout).text();
        await proc.exited;
        return out.trim();
      } catch {
        return '';
      }
    })();
    return cachedGitUser;
  }

  // `git shortlog -sne` against the repo head — cached for 60 s so the
  // @mention popup doesn't re-fork git on every keystroke.
  let cachedCommitters: GitCommitter[] | null = null;
  let cachedCommittersAt = 0;
  async function gitCommitters(): Promise<GitCommitter[]> {
    const now = Date.now();
    if (cachedCommitters && now - cachedCommittersAt < 60_000) return cachedCommitters;
    try {
      const proc = Bun.spawn(['git', 'shortlog', '-sne', 'HEAD'], {
        cwd: paths.repoRoot,
        windowsHide: true,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const text = await new Response(proc.stdout).text();
      await proc.exited;
      const lines = text
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(0, 20);
      const out: GitCommitter[] = [];
      for (const line of lines) {
        // Format: `<spaces><count>\t<name> <<email>>`
        const m = line.match(/^(\d+)\s+(.+?)\s+<([^>]+)>$/);
        if (!m) continue;
        const commits = Number(m[1]);
        const name = m[2]?.trim() ?? '';
        const email = m[3]?.trim() ?? '';
        if (!name) continue;
        out.push({ name, email, commits });
      }
      cachedCommitters = out;
      cachedCommittersAt = now;
      return out;
    } catch {
      cachedCommitters = cachedCommitters ?? [];
      cachedCommittersAt = now;
      return cachedCommitters;
    }
  }

  /**
   * Extract `@handle` tokens from free text. Deduped, returns the literal
   * `@name` form (matching what the autocomplete inserts), so a comment with
   * `"@ada @lin @ada"` collapses to `["@ada","@lin"]`.
   */
  function parseMentions(text: string): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    if (typeof text !== 'string' || !text) return out;
    const re = /@[\w][\w.-]*/g;
    for (const m of text.matchAll(re)) {
      const tok = m[0];
      if (!tok || seen.has(tok)) continue;
      seen.add(tok);
      out.push(tok);
    }
    return out;
  }

  async function commentsAdd(payload: Partial<Comment> & { file: string; text: string }) {
    if (!payload || typeof payload.file !== 'string' || !payload.file) return null;
    if (typeof payload.text !== 'string' || !payload.text.trim()) return null;
    const list = await loadCommentsForFile(payload.file);
    const base = structuredClone(list);
    const text = String(payload.text).trim().slice(0, 4000);
    const author =
      typeof payload.author === 'string' && payload.author.trim()
        ? payload.author.trim().slice(0, 120)
        : localAuthor(await gitCurrentUser());
    const c: Comment = {
      id: newCommentId(),
      file: payload.file,
      selector: String(payload.selector || ''),
      index: typeof payload.index === 'number' ? payload.index : undefined,
      dom_path: Array.isArray(payload.dom_path) ? payload.dom_path.slice(0, 16) : [],
      tag: String(payload.tag || ''),
      classes: String(payload.classes || ''),
      bounds: payload.bounds ?? null,
      html_excerpt: String(payload.html_excerpt || '').slice(0, 2000),
      text,
      status: 'open',
      created: new Date().toISOString(),
      resolved_at: null,
      author,
      thread: [],
      mentions: parseMentions(text),
    };
    // Task 23 — timeline anchor pass-through (validated shape only).
    const tl = payload.timeline;
    if (tl && typeof tl === 'object') {
      const anchor: NonNullable<Comment['timeline']> = {};
      if (typeof tl.clipStableId === 'string' && tl.clipStableId.length <= 200) {
        anchor.clipStableId = tl.clipStableId;
      }
      if (Number.isFinite(Number(tl.frameOffset))) {
        anchor.frameOffset = Math.max(0, Math.round(Number(tl.frameOffset)));
      }
      if (Number.isFinite(Number(tl.frame))) {
        anchor.frame = Math.max(0, Math.round(Number(tl.frame)));
      }
      // Dogfood (2026-07-30) — the C-tool records WHICH lane the click landed
      // on (storyline · V<n> overlay · A<n> audio) so an agent reading the
      // comment knows exactly where to look.
      if (
        typeof (tl as { lane?: unknown }).lane === 'string' &&
        (tl as { lane: string }).lane.length <= 40
      ) {
        anchor.lane = (tl as { lane: string }).lane;
      }
      if (anchor.clipStableId != null || anchor.frame != null) c.timeline = anchor;
    }
    // #134/#136 — annotation / world anchors (peer-supplied: shape-checked).
    if (isAnnotationId(payload.annotationId)) c.annotationId = payload.annotationId;
    if (isWorldPoint(payload.world)) c.world = { x: payload.world.x, y: payload.world.y };
    Object.assign(c, readAnchors(payload)); // S9.7 — + artboard / t / mm
    list.push(c);
    await publishComments(payload.file, list, base);
    return c;
  }

  async function commentsAddReply(
    id: string,
    payload: { body: string; author?: string }
  ): Promise<Comment | null> {
    if (!payload || typeof payload.body !== 'string' || !payload.body.trim()) return null;
    const all = await loadAllComments();
    for (const [file, list] of Object.entries(all)) {
      const i = list.findIndex((c) => c.id === id);
      if (i < 0) continue;
      const entry = list[i];
      if (!entry) continue;
      const base = structuredClone(list);
      const body = payload.body.trim().slice(0, 4000);
      const author =
        typeof payload.author === 'string' && payload.author.trim()
          ? payload.author.trim().slice(0, 120)
          : localAuthor(await gitCurrentUser());
      const reply: Reply = {
        id: newReplyId(),
        author,
        body,
        created: new Date().toISOString(),
      };
      entry.thread = [...entry.thread, reply];
      entry.mentions = mentionsOf(entry);
      await publishComments(file, list, base);
      return entry;
    }
    return null;
  }

  // Mutations are ID-TOTAL, not first-match (issue #112). `loadAllComments`
  // dedupes, so under normal operation there is exactly one entry per id and
  // these behave as they always did. They stay total as defense in depth: the
  // reporter's second symptom — "I can't then close or resolve the comments" —
  // was a `findIndex` + `return` marking copy 1 of 8 resolved while the overlay
  // (which filters `status !== 'resolved'`) kept drawing the other seven, and a
  // delete removing one copy per click. A duplicated list can still reach these
  // from an older peer mid-upgrade; resolve must resolve either way.
  async function commentsPatch(id: string, patch: Partial<Comment>) {
    const all = await loadAllComments();
    for (const [file, list] of Object.entries(all)) {
      const matches = list.filter((c) => c.id === id);
      const first = matches[0];
      if (!first) continue;
      const base = structuredClone(list);
      for (const entry of matches) {
        if (patch.status === 'resolved' || patch.status === 'open') {
          entry.status = patch.status;
          entry.resolved_at = patch.status === 'resolved' ? new Date().toISOString() : null;
        }
        // S8.17b — an imported thread's words are the Figma writer's; the importer cannot rewrite them.
        if (typeof patch.text === 'string' && patch.text.trim() && !entry.importedFrom) {
          entry.text = patch.text.trim().slice(0, 4000);
          entry.mentions = mentionsOf(entry);
        }
      }
      await publishComments(file, list, base);
      return first;
    }
    return null;
  }

  /** S9.7b — one comment op (comments/ops.ts) on `file`'s threads, as the session's `actor`. */
  async function commentOp(
    file: string,
    op: CommentOp,
    actor: OpActor
  ): Promise<OpResult | DoorRefusal> {
    const list = await loadCommentsForFile(file);
    // P8 G1a — a session that may not edit this canvas (Can comment) holds a read-only
    // connection: its comment goes to the hub's comment door (sync/comment-door.ts), which
    // saves it as that person. The replica brings the saved record back here; until it does,
    // the window is shown the hub's own record (same id), so the author sees it at once.
    const canvasRel = toDesignRel(file, paths.designRel);
    const door =
      canvasRel === null
        ? null
        : (ctx.syncControl?.current?.()?.commentDoor?.(fileSlug(file), canvasRel, op, actor) ??
          null);
    if (door) {
      const sent = await door;
      if (!sent.ok) return sent;
      const saved = sent.comment;
      if (saved) {
        const shown = [...list.filter((c) => c.id !== saved.id), saved as Comment];
        ctx.bus.emit('comments', { file, comments: dedupeCommentsById(shown) });
      }
      return { ok: true, list: list as CommentRecord[], comment: saved, mentioned: [] };
    }
    const now = new Date().toISOString();
    const opCtx = { actor, now, newId: newCommentId, newReplyId };
    const result = applyCommentOp(list as CommentRecord[], op, opCtx);
    if (result.ok) await publishComments(file, result.list, list);
    return result;
  }

  /** The canvas file a thread lives in — how the op route judges a reply by id alone. */
  async function commentFileOf(id: string): Promise<string | null> {
    for (const [file, list] of Object.entries(await loadAllComments()))
      if (list.some((c) => c.id === id)) return file;
    return null;
  }

  async function commentsDelete(id: string): Promise<boolean> {
    const all = await loadAllComments();
    for (const [file, list] of Object.entries(all)) {
      const remaining = list.filter((c) => c.id !== id);
      if (remaining.length === list.length) continue;
      await publishComments(file, remaining, list);
      return true;
    }
    return false;
  }

  // ---------- Canvas state ----------

  // Cloud Phase 27 D3 — one member's place in the project is not another's.
  // `sessionDir` is a no-op without an ambient session, so a desktop resolves
  // the identical path it always did.
  function canvasStatePath(file: string): string {
    return path.join(sessionDir(paths.canvasStateDir), `${fileSlug(file)}.json`);
  }

  async function loadCanvasState(file: string) {
    try {
      const raw = await Bun.file(canvasStatePath(file)).text();
      const obj = JSON.parse(raw);
      return obj && typeof obj === 'object' ? obj : null;
    } catch {
      return null;
    }
  }

  // ---------- File-tree expansion (issue #124) ----------
  //
  // Which folders + sections of the Files panel the user left open. Per-user
  // runtime state (DDR-115): it lives under `_canvas-state/` — already on every
  // ignore list, never versioned or synced — and goes through `sessionDir`, so
  // in a cell each member keeps their own tree. A SUBDIRECTORY, not a sibling
  // file: `/_canvas-state` builds `<fileSlug(file)>.json` from user input with
  // no host/origin guard, so any flat name here is reachable through it
  // (`?file=_file-tree` hit `_file-tree.json`). A slug never contains `/`.
  function treeStateDir(): string {
    return path.join(sessionDir(paths.canvasStateDir), '_tree');
  }
  function treeStatePath(): string {
    return path.join(treeStateDir(), 'state.json');
  }

  async function loadTreeState(): Promise<TreeState> {
    try {
      return normalizeTreeState(JSON.parse(await Bun.file(treeStatePath()).text()));
    } catch {
      return { dirs: [], sections: {} };
    }
  }

  async function saveTreeState(state: TreeState): Promise<TreeState> {
    const safe = normalizeTreeState(state);
    await mkdir(treeStateDir(), { recursive: true });
    await Bun.write(treeStatePath(), JSON.stringify(safe, null, 2));
    return safe;
  }

  // ---------- Timeline media visuals cache (enhanced-video-editing Task 7) ----
  //
  // Filmstrip dataURL strips + waveform peak arrays, keyed `<sha8>:<bucket>`,
  // persisted under `_canvas-state/timeline-media/` — per-machine runtime state
  // (DDR-115; `_canvas-state/` is already on all three ignore lists, so a
  // subdirectory needs no list change).

  const TL_MEDIA_KEY_RE = /^[A-Za-z0-9._:-]{1,160}$/;

  function timelineMediaPath(key: string): string | null {
    if (!TL_MEDIA_KEY_RE.test(key) || key.includes('..')) return null;
    return path.join(paths.canvasStateDir, 'timeline-media', `${key.replaceAll(':', '__')}.json`);
  }

  async function timelineMediaLoad(key: string): Promise<Record<string, unknown> | null> {
    const p = timelineMediaPath(key);
    if (!p) return null;
    try {
      const obj = JSON.parse(await Bun.file(p).text());
      return obj && typeof obj === 'object' ? obj : null;
    } catch {
      return null;
    }
  }

  async function timelineMediaSave(key: string, data: Record<string, unknown>): Promise<boolean> {
    const p = timelineMediaPath(key);
    if (!p) return false;
    // Shape gate (security review 2026-07-30): `strip[]` is later rendered as
    // `<img src={u}>` in the trusted shell (TimelinePanel), so persist only the
    // two known shapes — a filmstrip of `data:image/*` URLs and a numeric peak
    // array. Anything else (a poisoned `http(s)://` beacon URL, a non-array) is
    // dropped rather than cached. Defense-in-depth over the loopback guard.
    const clean: Record<string, unknown> = {};
    if (Array.isArray(data.strip)) {
      const strip = data.strip.filter(
        (u): u is string => typeof u === 'string' && /^data:image\//.test(u)
      );
      if (strip.length !== data.strip.length) return false; // reject if any entry was rejected
      clean.strip = strip;
    }
    if (Array.isArray(data.peaks)) {
      if (!data.peaks.every((n) => typeof n === 'number' && Number.isFinite(n))) return false;
      clean.peaks = data.peaks;
    }
    if (Object.keys(clean).length === 0) return false;
    try {
      await Bun.write(p, JSON.stringify(clean));
      return true;
    } catch {
      return false;
    }
  }

  // ---------- Canvas meta sidecar (Phase 4 T5; split DDR-115) ----------
  //
  // Each canvas under `<designRoot>/ui/<name>.tsx` has a sibling
  // `<name>.meta.json` — the SHARED, versioned document (title, sections,
  // `layout` per-artboard world-coord rects, css_mode, …). The PATCH path is
  // intentionally merge-shallow on top-level keys — never clobber `title`,
  // `sections`, `ai_context`, or any other authoring metadata.
  //
  // DDR-115 — the PER-USER camera (`viewport` pan/zoom) NO LONGER lives in
  // `.meta.json`. It churns on every mouse pan/zoom, so persisting it inline
  // dirtied a tracked file. It now lives in a gitignored per-machine view file
  // (`canvasViewPath` below). PATCH splits the lanes (viewport → view file,
  // layout → meta); GET merges them back so the client (`window.__canvas_meta__`)
  // is unchanged. `last_modified` is stamped into meta ONLY on a real shared
  // (layout) change — never on a viewport-only patch.

  /**
   * Resolve `file` (a path relative to repoRoot like `.design/ui/Foo.tsx`) into
   * the absolute path of the canvas SOURCE file. Refuses traversal, paths that
   * escape repoRoot, and non-canvas extensions. Returns null on rejection.
   */
  function canvasSourceAbs(file: string): string | null {
    let p = String(file).replace(/^\/+/, '');
    try {
      p = decodeURIComponent(p);
    } catch {
      /* ignore */
    }
    if (p.includes('..')) return null;
    // #145 — the static route's resolver, so both agree on Windows (`:` would
    // name an NTFS stream, `\\` a separator the canvas gate never saw).
    const abs = resolveUrlPathUnder(`/${p}`, paths.repoRoot);
    if (!abs || abs === paths.repoRoot) return null;
    const ext = path.extname(abs).toLowerCase();
    if (ext !== '.tsx' && ext !== '.html') return null;
    return abs;
  }

  /**
   * Resolve `file` into the absolute path of its sibling `.meta.json` sidecar.
   * Same containment guard as `canvasSourceAbs` (refuses paths that escape
   * repoRoot / non-canvas extensions).
   */
  function canvasMetaPath(file: string): string | null {
    const abs = canvasSourceAbs(file);
    return abs ? abs.replace(/\.(tsx|html)$/i, '.meta.json') : null;
  }

  // ---------- Per-machine canvas view / camera (DDR-115) ----------
  //
  // The canvas pan/zoom ("camera") is PER-USER runtime state, separate from the
  // shared `.meta.json` document. It lives in `_canvas-state/<slug>.view.json`
  // ({ viewport }) — gitignored, swept on delete, export-excluded. DISTINCT from
  // the legacy `_canvas-state/<slug>.json` ({ sections, viewport:{x,y,scale} })
  // store: that uses `scale` clamped 0.05–8, this uses `zoom` clamped 0.02–4, so
  // overloading one file would let the two writers clobber each other's shape.

  /** Validate a candidate viewport — finite x/y, zoom clamped [0.02, 4] (the
   *  Phase 4 rule). Mirrors `ZOOM_MIN` in canvas-lib.tsx (issue #91) — keep the
   *  two floors in lockstep or a save/reload round-trip silently re-clamps a
   *  zoom the client just let the user reach. Returns the normalized viewport,
   *  or null when invalid. */
  function normalizeViewport(v: unknown): { x: number; y: number; zoom: number } | null {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const vv = v as { x?: unknown; y?: unknown; zoom?: unknown };
    if (
      Number.isFinite(vv.x as number) &&
      Number.isFinite(vv.y as number) &&
      Number.isFinite(vv.zoom as number)
    ) {
      const zoom = Math.min(4, Math.max(0.02, vv.zoom as number));
      return { x: vv.x as number, y: vv.y as number, zoom };
    }
    return null;
  }

  /** Per-machine view file for a canvas: `_canvas-state/<slug>.view.json`. Gated
   *  by the same containment guard as the meta sidecar (traversal / repoRoot /
   *  canvas-ext). Returns null when `file` is not a valid canvas path. */
  function canvasViewPath(file: string): string | null {
    if (!canvasMetaPath(file)) return null; // reuse the containment + ext gate
    // D3 again — the camera is the other per-machine singleton two members in
    // one cell were silently sharing.
    return path.join(sessionDir(paths.canvasStateDir), `${fileSlug(file)}.view.json`);
  }

  const MAX_OVERLAY_KEYS = 32;
  const MAX_OVERLAY_KEY_LEN = 64;

  /**
   * Validate a candidate overlay-visibility bag — feature-1-artboard-kinds-
   * foundation T6. A flat string→boolean map (`{ guides: true }`); downstream
   * plans (print bleed, web breakpoints) add their own keys without a schema
   * change here. Reachable from the untrusted canvas origin (DDR-054) via the
   * same `/_api/canvas-meta` PATCH the viewport lane already uses, so it's
   * capped the same way `set-artboard-style` caps its patch shape — bounded
   * key COUNT and key LENGTH, not just type. Empty object is valid (an
   * explicit "nothing on" state); malformed input is null (silent no-op).
   */
  function normalizeOverlays(v: unknown): Record<string, boolean> | null {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const entries = Object.entries(v as Record<string, unknown>);
    if (entries.length > MAX_OVERLAY_KEYS) return null;
    const out: Record<string, boolean> = {};
    for (const [k, val] of entries) {
      if (k.length === 0 || k.length > MAX_OVERLAY_KEY_LEN) return null;
      if (typeof val !== 'boolean') return null;
      out[k] = val;
    }
    return out;
  }

  // feature-4 T7b — per-user LOCKED layer keys (`"<cdId>:<occurrenceIndex>"`).
  // Runtime state per DDR-115 (like the camera + overlays): view.json, never the
  // versioned `.meta.json`. Reachable from the untrusted canvas origin via the
  // same PATCH lane, so shape + count are bounded.
  const MAX_LOCKED_KEYS = 500;
  const LOCKED_KEY_RE = /^[\w-]{1,64}:\d{1,4}$/;

  function normalizeLocked(v: unknown): string[] | null {
    if (!Array.isArray(v) || v.length > MAX_LOCKED_KEYS) return null;
    const out: string[] = [];
    for (const k of v) {
      if (typeof k !== 'string' || !LOCKED_KEY_RE.test(k)) return null;
      out.push(k);
    }
    return [...new Set(out)];
  }

  // r4 #6 — the person's Light | Dark pick for this canvas (the pill at the top of every canvas). Per user, per Mac:
  // view.json, never the versioned `.meta.json` (DDR-115). Reachable from the untrusted canvas origin, so the value
  // is a closed set; anything else is a silent no-op.
  function normalizeCanvasTheme(v: unknown): 'light' | 'dark' | null {
    return v === 'light' || v === 'dark' ? v : null;
  }

  // 2.0.7 B2 — the person's Canvas | Pages pick for this canvas (canvas-pages.ts). Same class as canvasTheme:
  // per user, per Mac, view.json only (DDR-115); a closed set from the untrusted canvas origin.
  function normalizeCanvasView(v: unknown): 'canvas' | 'pages' | null {
    return v === 'canvas' || v === 'pages' ? v : null;
  }

  // Issue #91 security follow-up — `layout.artboards[]` (DDR-027 position-only
  // entries) is reachable from the untrusted canvas origin (DDR-054) via the
  // same PATCH lane as overlays/locked above, but previously had no count or
  // magnitude bound. `fit()`/`computeFit` (canvas-lib.tsx) now correctly frames
  // whatever bounding box this describes — before the zoom-floor fix, a hard
  // 0.1 zoom clamp accidentally masked an unbounded layout into a cropped,
  // mismatched view; after it, an oversized synced layout can legitimately be
  // framed whole, promoting every artboard in it to its own GPU layer at once
  // (canvas-lib.tsx `content-visibility` comment). Cap count + coordinate
  // magnitude the same way `normalizeOverlays`/`normalizeLocked` cap theirs.
  const MAX_LAYOUT_ARTBOARDS = 2000;
  const MAX_LAYOUT_COORD = 1_000_000;

  function normalizeLayoutArtboards(
    v: unknown
  ): Array<{ id: string; x: number; y: number }> | null {
    if (!Array.isArray(v) || v.length > MAX_LAYOUT_ARTBOARDS) return null;
    const out: Array<{ id: string; x: number; y: number }> = [];
    for (const entry of v) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
      const e = entry as { id?: unknown; x?: unknown; y?: unknown };
      if (typeof e.id !== 'string' || e.id.length === 0 || e.id.length > 128) return null;
      if (
        !Number.isFinite(e.x as number) ||
        !Number.isFinite(e.y as number) ||
        Math.abs(e.x as number) > MAX_LAYOUT_COORD ||
        Math.abs(e.y as number) > MAX_LAYOUT_COORD
      ) {
        return null;
      }
      out.push({ id: e.id, x: e.x as number, y: e.y as number });
    }
    return out;
  }

  /** Raw view-file contents, tolerant of a missing/corrupt file (→ `{}`) — the
   *  read half of the read-modify-write both `saveCanvasView` and
   *  `saveCanvasOverlays` need so writing one lane never clobbers the other. */
  async function readCanvasViewRaw(file: string): Promise<Record<string, unknown>> {
    const viewAbs = canvasViewPath(file);
    if (!viewAbs) return {};
    try {
      const obj = JSON.parse(await Bun.file(viewAbs).text());
      return obj && typeof obj === 'object' && !Array.isArray(obj)
        ? (obj as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }

  async function loadCanvasView(file: string): Promise<{
    viewport?: { x: number; y: number; zoom: number };
    overlays?: Record<string, boolean>;
    locked?: string[];
    canvasTheme?: 'light' | 'dark';
    canvasView?: 'canvas' | 'pages';
  } | null> {
    const viewAbs = canvasViewPath(file);
    if (!viewAbs) return null;
    try {
      const obj = JSON.parse(await Bun.file(viewAbs).text());
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const vp = normalizeViewport((obj as { viewport?: unknown }).viewport);
        const ov = normalizeOverlays((obj as { overlays?: unknown }).overlays);
        const lk = normalizeLocked((obj as { locked?: unknown }).locked);
        const ct = normalizeCanvasTheme((obj as { canvasTheme?: unknown }).canvasTheme);
        const cv = normalizeCanvasView((obj as { canvasView?: unknown }).canvasView);
        const result: {
          viewport?: { x: number; y: number; zoom: number };
          overlays?: Record<string, boolean>;
          locked?: string[];
          canvasTheme?: 'light' | 'dark';
          canvasView?: 'canvas' | 'pages';
        } = {};
        if (vp) result.viewport = vp;
        if (ov && Object.keys(ov).length > 0) result.overlays = ov;
        if (lk && lk.length > 0) result.locked = lk;
        if (ct) result.canvasTheme = ct;
        if (cv) result.canvasView = cv;
        return result;
      }
      return null;
    } catch {
      return null;
    }
  }

  /** Persist the per-user camera. Validates + clamps; best-effort (mkdir the
   *  bucket if absent). Returns the normalized viewport on write, null when the
   *  path is rejected or the viewport is invalid (no write). Read-modify-write
   *  so an existing `overlays` key in the same view file survives. */
  async function saveCanvasView(
    file: string,
    viewport: unknown
  ): Promise<{ x: number; y: number; zoom: number } | null> {
    const viewAbs = canvasViewPath(file);
    if (!viewAbs) return null;
    const vp = normalizeViewport(viewport);
    if (!vp) return null;
    try {
      await mkdir(sessionDir(paths.canvasStateDir), { recursive: true });
      const current = await readCanvasViewRaw(file);
      await Bun.write(viewAbs, `${JSON.stringify({ ...current, viewport: vp }, null, 2)}\n`);
      return vp;
    } catch {
      return null;
    }
  }

  /**
   * Persist the per-user overlay-visibility bag (T6). Shallow-merges into
   * whatever `overlays` the view file already has — a `{ guides: true }` patch
   * doesn't erase a `bleed` key a downstream print-plan toggle already set.
   * Never touches the versioned `.meta.json`. Read-modify-write so an existing
   * `viewport` key survives.
   */
  async function saveCanvasOverlays(
    file: string,
    overlays: unknown
  ): Promise<Record<string, boolean> | null> {
    const viewAbs = canvasViewPath(file);
    if (!viewAbs) return null;
    const ov = normalizeOverlays(overlays);
    if (ov === null) return null;
    try {
      await mkdir(sessionDir(paths.canvasStateDir), { recursive: true });
      const current = await readCanvasViewRaw(file);
      const prevOverlays =
        current.overlays && typeof current.overlays === 'object' && !Array.isArray(current.overlays)
          ? (current.overlays as Record<string, unknown>)
          : {};
      const merged = normalizeOverlays({ ...prevOverlays, ...ov }) ?? ov;
      await Bun.write(viewAbs, `${JSON.stringify({ ...current, overlays: merged }, null, 2)}\n`);
      return merged;
    } catch {
      return null;
    }
  }

  async function loadCanvasMeta(file: string): Promise<Record<string, unknown> | null> {
    const metaAbs = canvasMetaPath(file);
    if (!metaAbs) return null;
    let obj: Record<string, unknown> = {};
    let hadMeta = false;
    try {
      const parsed = JSON.parse(await Bun.file(metaAbs).text());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
        hadMeta = true;
      }
    } catch {
      // No meta on disk — fall through to a possible view-only result.
    }
    // DDR-115 — never surface the per-user camera or the local write-timestamp
    // from the on-disk meta: `viewport` is stale (the live camera lives in the
    // view file), `last_modified` is local bookkeeping. Strip both, then overlay
    // the current camera so the shell's `window.__canvas_meta__.viewport` still
    // restores on reload — the client stays unchanged. (`= undefined` over
    // `delete` — JSON.stringify/Response.json drop undefined keys, matching the
    // codebase convention + biome's noDelete.)
    obj.viewport = undefined;
    obj.last_modified = undefined;
    // T6 — `overlays` (per-user guide/mark visibility) is runtime state same as
    // `viewport`; a versioned `.meta.json` should never carry one (sanitizer),
    // but strip defensively before overlaying the real per-user value below.
    obj.overlays = undefined;
    // feature-4 T7b — `locked` (per-user locked layer keys) is the same class.
    obj.locked = undefined;
    // r4 #6 — `canvasTheme` (the Light | Dark pick) is the same class.
    obj.canvasTheme = undefined;
    // 2.0.7 B2 — `canvasView` (Canvas | Pages) is the same class.
    obj.canvasView = undefined;
    const view = await loadCanvasView(file);
    if (view?.viewport) obj.viewport = view.viewport;
    if (view?.overlays) obj.overlays = view.overlays;
    if (view?.locked) obj.locked = view.locked;
    if (view?.canvasTheme) obj.canvasTheme = view.canvasTheme;
    if (view?.canvasView) obj.canvasView = view.canvasView;
    // Preserve the historic contract: no meta AND no camera/overlays → null
    // (GET → {}, PATCH-on-rejected-path → 404). A view-only canvas still
    // returns its camera/overlays.
    if (
      !hadMeta &&
      !view?.viewport &&
      !view?.overlays &&
      !view?.locked &&
      !view?.canvasTheme &&
      !view?.canvasView
    )
      return null;
    return obj;
  }

  /**
   * Apply a `patch` from the (untrusted) client, splitting the two lanes
   * (DDR-115):
   *   - `viewport` → the per-machine view file (`saveCanvasView`); NEVER the
   *     versioned meta. A viewport-only patch leaves `.meta.json` byte-unchanged
   *     (no `last_modified` bump) — this is the mouse-move churn killer.
   *   - `layout`   → the shared `.meta.json`, shallow-merged so `title`,
   *     `sections`, `ai_context`, … are preserved; `last_modified` is stamped
   *     ONLY here (a real shared change the user wants committable).
   * Returns the same coherent object a GET would produce (shared meta + camera),
   * or null only when the path itself is rejected (traversal / bad ext) so the
   * route maps it to 404. A viewport-only patch on a canvas that has no meta yet
   * still succeeds (writes only the view file) and returns `{ viewport }`.
   */
  async function patchCanvasMeta(
    file: string,
    patch: Record<string, unknown>
  ): Promise<Record<string, unknown> | null> {
    const metaAbs = canvasMetaPath(file);
    if (!metaAbs) return null;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return null;

    // DDR-115 security (F-A2) — the PATCH lanes are reachable from the untrusted
    // canvas origin (DDR-054). Refuse to mint per-canvas state (view file or
    // `.meta.json`) for a canvas that doesn't exist, so a malicious origin can't
    // spray arbitrary-slug files/inodes via fabricated `file` paths. A valid
    // patch only ever targets a canvas the user actually has; `.meta.json` may
    // still be absent (first layout/viewport write), but the source must exist.
    const srcAbs = canvasSourceAbs(file);
    if (!srcAbs || !(await Bun.file(srcAbs).exists())) return null;

    // --- Per-user camera lane: viewport → view file, never the versioned meta.
    if (patch.viewport !== undefined) {
      if (patch.viewport === null) {
        // Explicit clear — best-effort remove the view file.
        const viewAbs = canvasViewPath(file);
        if (viewAbs) {
          try {
            await rm(viewAbs);
          } catch {
            /* absent / unreadable — nothing to clear */
          }
        }
      } else {
        // saveCanvasView validates + clamps; an invalid viewport is a silent no-op.
        await saveCanvasView(file, patch.viewport);
      }
    }

    // --- Per-user overlay-visibility lane (T6): overlays → view file, never
    // the versioned meta. Same shape as the viewport lane above — `null`
    // clears, an invalid bag is a silent no-op (normalizeOverlays → null).
    if (patch.overlays !== undefined) {
      if (patch.overlays === null) {
        const viewAbs = canvasViewPath(file);
        if (viewAbs) {
          try {
            const current = await readCanvasViewRaw(file);
            const { overlays: _drop, ...rest } = current;
            await mkdir(sessionDir(paths.canvasStateDir), { recursive: true });
            await Bun.write(viewAbs, `${JSON.stringify(rest, null, 2)}\n`);
          } catch {
            /* best-effort clear */
          }
        }
      } else {
        await saveCanvasOverlays(file, patch.overlays);
      }
    }

    // --- Per-user locked-layers lane (feature-4 T7b): locked → view file,
    // never the versioned meta. REPLACE semantics (the client sends the full
    // set — merge semantics would make unlocking impossible); `null` clears; an
    // invalid array is a silent no-op (normalizeLocked → null).
    if (patch.locked !== undefined) {
      const viewAbs = canvasViewPath(file);
      if (viewAbs) {
        try {
          const current = await readCanvasViewRaw(file);
          if (patch.locked === null) {
            const { locked: _drop, ...rest } = current;
            await mkdir(sessionDir(paths.canvasStateDir), { recursive: true });
            await Bun.write(viewAbs, `${JSON.stringify(rest, null, 2)}\n`);
          } else {
            const lk = normalizeLocked(patch.locked);
            if (lk !== null) {
              await mkdir(sessionDir(paths.canvasStateDir), { recursive: true });
              await Bun.write(viewAbs, `${JSON.stringify({ ...current, locked: lk }, null, 2)}\n`);
            }
          }
        } catch {
          /* best-effort */
        }
      }
    }

    // --- Per-user Light | Dark lane (r4 #6): canvasTheme → view file, never the versioned meta. REPLACE
    // semantics; `null` forgets the pick (the canvas goes back to its design system's default); a value
    // that is not 'light' | 'dark' is a silent no-op.
    if (patch.canvasTheme !== undefined) {
      const viewAbs = canvasViewPath(file);
      if (viewAbs) {
        try {
          const current = await readCanvasViewRaw(file);
          if (patch.canvasTheme === null) {
            const { canvasTheme: _drop, ...rest } = current;
            await mkdir(sessionDir(paths.canvasStateDir), { recursive: true });
            await Bun.write(viewAbs, `${JSON.stringify(rest, null, 2)}\n`);
          } else {
            const ct = normalizeCanvasTheme(patch.canvasTheme);
            if (ct !== null) {
              await mkdir(sessionDir(paths.canvasStateDir), { recursive: true });
              await Bun.write(
                viewAbs,
                `${JSON.stringify({ ...current, canvasTheme: ct }, null, 2)}\n`
              );
            }
          }
        } catch {
          /* best-effort */
        }
      }
    }

    // --- Per-user Canvas | Pages lane (2.0.7 B2): canvasView → view file, never the versioned meta. Same shape as
    // the Light | Dark lane above: REPLACE, `null` forgets the pick (back to Canvas), anything else is a no-op.
    if (patch.canvasView !== undefined) {
      const viewAbs = canvasViewPath(file);
      if (viewAbs) {
        try {
          const current = await readCanvasViewRaw(file);
          if (patch.canvasView === null) {
            const { canvasView: _drop, ...rest } = current;
            await mkdir(sessionDir(paths.canvasStateDir), { recursive: true });
            await Bun.write(viewAbs, `${JSON.stringify(rest, null, 2)}\n`);
          } else {
            const cv = normalizeCanvasView(patch.canvasView);
            if (cv !== null) {
              await mkdir(sessionDir(paths.canvasStateDir), { recursive: true });
              await Bun.write(
                viewAbs,
                `${JSON.stringify({ ...current, canvasView: cv }, null, 2)}\n`
              );
            }
          }
        } catch {
          /* best-effort */
        }
      }
    }

    // --- Shared document lane: layout → versioned meta, stamps last_modified. ---
    if (patch.layout !== undefined) {
      let current: Record<string, unknown> = {};
      // p8-a1-save-hold — a layout move held behind an AI interpreter call is what the meta WILL hold
      const waiting = saveHold().read(metaAbs);
      try {
        const parsed = JSON.parse(waiting ?? (await Bun.file(metaAbs).text()));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          current = parsed as Record<string, unknown>;
        }
      } catch {
        // No existing meta — create one with just the layout key.
      }
      const next = { ...current };
      if (patch.layout === null) {
        next.layout = undefined;
      } else if (typeof patch.layout === 'object' && !Array.isArray(patch.layout)) {
        const rawLayout = patch.layout as Record<string, unknown>;
        if ('artboards' in rawLayout) {
          // Bounded — see normalizeLayoutArtboards. An oversized/malformed
          // `artboards` array is a silent no-op (leaves the prior persisted
          // layout in place), matching the overlays/locked lanes' convention.
          const artboards = normalizeLayoutArtboards(rawLayout.artboards);
          if (artboards !== null) {
            next.layout = { ...rawLayout, artboards };
          }
        } else {
          next.layout = patch.layout;
        }
      }
      // Defensive: a stale inline viewport must never persist in the versioned
      // file (the camera lane owns it now). JSON.stringify drops undefined keys.
      next.viewport = undefined;
      next.last_modified = new Date().toISOString();
      // Trailing newline — consistent with canvas-create.ts + sync/codec.ts
      // (mergeSharedMetaIntoLocal), so a layout edit doesn't churn the newline.
      const baseText = Object.keys(current).length ? JSON.stringify(current) : null;
      const nextText = `${JSON.stringify(next, null, 2)}\n`;
      // p8-a1-save-hold — a person's move to a canvas a running interpreter call names waits until the
      // call is done (+ settle), then lands through this same write and proposal, as theirs
      if (saveHold().holds(metaAbs)) {
        let diskText = '';
        try {
          diskText = await Bun.file(metaAbs).text();
        } catch {
          /* no meta yet */
        }
        saveHold().hold(metaAbs, nextText, {
          base: waiting ?? diskText,
          landWith: async (bytes, landedBase) => {
            await Bun.write(metaAbs, bytes);
            hooks.onMetaChanged?.(file, bytes, landedBase || null);
            announceWritten(path.relative(paths.designRoot, metaAbs));
          },
        });
        return { ...((await loadCanvasMeta(file)) ?? {}), layout: next.layout };
      }
      await Bun.write(metaAbs, nextText);
      // p8-sec2-attrib A1 — the person's bytes: a call that wrote without naming files leaves them
      saveHold().notePersonWrite(metaAbs, nextText);
      hooks.onMetaChanged?.(file, nextText, baseText);
      // Same reason as the annotations sidecar below, and the same bug: this
      // lane writes the FILE and nothing else, so in a cell — where there is no
      // `fs.watch` — the layout never entered the doc and never reached a peer.
      // Not "late", NEVER: a canvas `.meta.json` is `canvas-owned`, so it is
      // excluded from the journal by design and the walk-import belt behind
      // every other class does not cover it either. Dragging an artboard in the
      // cloud left every other machine showing the old position indefinitely,
      // while the same drag on a laptop crossed in seconds (a laptop watcher
      // fires) — which reads as "sync is broken one way" rather than as a
      // missing announce.
      announceWritten(path.relative(paths.designRoot, metaAbs));
    }

    // Return the merged view (shared meta + camera) — identical to GET, so the
    // client gets a coherent object regardless of which lane(s) the patch hit.
    return await loadCanvasMeta(file);
  }

  async function writeCanvasMetaText(
    file: string,
    nextText: string,
    baseText: string | null,
    opts?: { hooks?: boolean }
  ): Promise<boolean> {
    const metaAbs = canvasMetaPath(file);
    if (!metaAbs) return false;
    await Bun.write(metaAbs, nextText);
    if (opts?.hooks !== false) hooks.onMetaChanged?.(file, nextText, baseText);
    announceWritten(path.relative(paths.designRoot, metaAbs));
    return true;
  }

  // ---------- Annotations sidecar (DDR-242 — annotations v2) ----------
  //
  // Each canvas keeps ONE `<slug>.annotations.json` board under `<designRoot>/`
  // (canonical, one element per line — annotations/schema.ts). The canvas sends
  // OPS (`applyAnnotationOps`), never the whole board; whole-board writes
  // (`saveAnnotations`) remain for imports and headless writers. Every write is
  // validated element-by-element (DDR-054 — the canvas origin and peers are
  // untrusted) and capped at MAX_ANNOTATIONS_BYTES.
  //
  // A board still stored as a legacy `.annotations.svg` (not yet migrated) is
  // READ through the v1→v2 migration; the boot migration (annotations/
  // migrate-boot.ts) rewrites it on disk.

  function annotationsPath(file: string): string {
    return sidecarPath(paths.designRoot, file, '.annotations.json');
  }

  function legacyAnnotationsPath(file: string): string {
    return sidecarPath(paths.designRoot, file, '.annotations.svg');
  }

  type BoardRead = { ok: true; text: string | null } | { ok: false; error: string };

  /**
   * Strict board read. `text: null` = the canvas has no annotations. A file
   * that EXISTS but is oversized or not a board is `ok: false` — never an
   * empty board, or the next write would silently erase it (code review H2).
   */
  async function readBoard(file: string): Promise<BoardRead> {
    let candidates: string[];
    try {
      candidates = [annotationsPath(file), legacyAnnotationsPath(file)];
    } catch {
      return { ok: false, error: 'not a canvas path' };
    }
    for (const p of candidates) {
      const f = Bun.file(p);
      if (!(await f.exists())) continue;
      // Untrusted (peer / git) content: size gate BEFORE reading (DDR-054).
      if (f.size > MAX_ANNOTATIONS_BYTES) {
        return { ok: false, error: 'board file exceeds the size cap' };
      }
      let raw: string;
      try {
        raw = await f.text();
      } catch {
        return { ok: false, error: 'board file is unreadable' };
      }
      const text = canonicalAnnotations(raw);
      return text === null
        ? { ok: false, error: 'board file is not a valid board' }
        : { ok: true, text };
    }
    return { ok: true, text: null };
  }

  async function readBoardLive(file: string): Promise<BoardRead> {
    let live: string | null = null;
    try {
      live = hooks.readAnnotationsLive?.(file) ?? null;
    } catch {
      live = null;
    }
    if (live !== null) {
      const text = canonicalAnnotations(live);
      if (text !== null) return { ok: true, text };
    }
    return readBoard(file);
  }

  /** Canonical board text, or null when the canvas has no annotations (or they can't be read). */
  async function loadAnnotations(file: string): Promise<string | null> {
    const r = await readBoard(file);
    return r.ok ? r.text : null;
  }

  // Read-modify-write of one board is serialized per file: two op batches
  // landing together must not both read the same state and drop one another.
  const annotationChains = new Map<string, Promise<unknown>>();
  function onAnnotationChain<T>(file: string, fn: () => Promise<T>): Promise<T> {
    const key = fileSlug(file);
    const prev = annotationChains.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    annotationChains.set(
      key,
      next.catch(() => {})
    );
    return next;
  }

  /**
   * p8-a1-save-hold — run a person's board / layout ACTION now, or — while a running interpreter call names
   * one of these files — once the call is done (+ settle), at the cap, or on a flush (ai/save-hold.ts
   * `defer`): it then runs on what the files hold, so its ops land on top of the AI's bytes, as theirs.
   */
  function deferSave<T>(files: Array<() => string | null>, fn: () => Promise<T>): Promise<T> {
    const abs: string[] = [];
    for (const f of files) {
      try {
        const a = f();
        if (a) abs.push(a);
      } catch {
        /* not a canvas path: the action refuses it itself */
      }
    }
    return saveHold().defer(abs, fn);
  }

  async function writeBoardFile(file: string, text: string): Promise<void> {
    const abs = annotationsPath(file);
    await Bun.write(abs, text);
    // #164 N3 — the person's bytes, noted as soon as they are on disk (as a layout save is): the end of
    // a call that wrote without naming files must not take them for the AI. Only a person's save is noted.
    saveHold().notePersonWrite(abs, text);
    // Annotations reach OTHER VIEWERS over the collab room, but the file is also
    // a versioned, file-plane sidecar (DDR-115), and the file plane learns about
    // a cell's own writes through exactly this event.
    announceWritten(`${fileSlug(file)}.annotations.json`);
  }

  /**
   * Whole-board write (imports, headless writers, legacy PUT). Accepts board
   * text or a legacy SVG (converted). `base` travels only as a merge hint for
   * the project — bounded and canonicalized like the value, never written.
   */
  async function saveAnnotations(
    file: string,
    text: string,
    writeId?: string,
    base?: string
  ): Promise<boolean> {
    if (typeof text !== 'string' || text.length > MAX_ANNOTATIONS_BYTES) return false;
    const clean = canonicalAnnotations(text);
    if (clean === null) return false;
    const cleanBase =
      typeof base === 'string' && base.length <= MAX_ANNOTATIONS_BYTES
        ? (canonicalAnnotations(base) ?? undefined)
        : undefined;
    return onAnnotationChain(file, () =>
      deferSave([() => annotationsPath(file)], async () => {
        // Never overwrite a board we can't read — it may hold work (review H2).
        const read = await readBoard(file);
        if (!read.ok) return false;
        let next = clean;
        if (cleanBase !== undefined) {
          // With a base, the write is "what changed since base", merged onto the
          // current board — a whole-board PUT no longer erases concurrent edits
          // (code review M5). Same one merge rule as the op path.
          const byId = (t: string) => new Map(parseBoard(t).elements.map((e) => [e.id, e]));
          const ops = diffToOps(byId(cleanBase), byId(clean));
          // sec-a M1 — a whole-board write never touches a vote or a ballot (the vote door does).
          const live = hooks.applyAnnotationOpsLive?.(file, ops, writeId, voteDoorOnly) ?? null;
          if (live === 'too-large' || live === 'refused') return false;
          if (live) return true;
          const current = read.text ?? serializeBoard([]);
          const currentMap = byId(current);
          const merged = applyAnnotationOpsPure(currentMap, ops).state;
          if (voteDoorOnly(currentMap, merged) !== null) return false;
          next = serializeBoard([...merged.values()]);
          if (next.length > MAX_ANNOTATIONS_BYTES) return false;
          if (next === current) return true;
        }
        if (cleanBase === undefined) {
          // A replace: every vote and ballot must be exactly the stored ones (sec-a M1).
          const byId = (t: string | null) =>
            new Map((t ? parseBoard(t).elements : []).map((e) => [e.id, e]));
          if (voteDoorOnly(byId(read.text), byId(next)) !== null) return false;
        }
        await writeBoardFile(file, next);
        onAnnotationsChanged?.(file, next, writeId, cleanBase);
        return true;
      })
    );
  }

  /**
   * The canvas write path (DDR-242 §4): apply an op batch under the one merge
   * rule and persist the result. Ops the board can't take (gone / invalid /
   * stale) are reported, never silently dropped.
   */
  async function applyAnnotationOps(
    file: string,
    ops: readonly AnnotationOp[],
    actionId?: string,
    opts?: { hooks?: boolean; guard?: BoardGuard; label?: unknown }
  ): Promise<AnnotationOpsResult> {
    const withHooks = opts?.hooks !== false;
    const guard = opts?.guard;
    // T7.3b — a person's gesture in words; a run's batch is named by its run, never by the canvas.
    const label = runTagOf(actionId) === null ? cleanGestureLabel(opts?.label) : undefined;
    const refusedResult = (id: string): AnnotationOpsResult => ({
      ok: false,
      changed: false,
      rejected: [],
      error: 'votes and ballots change only through the vote',
      refused: id,
    });
    return onAnnotationChain(file, async () => {
      const rejectedOf = (r: ApplyResult) =>
        r.rejected.map((x) => ({
          id: 'id' in x.op ? x.op.id : x.op.el?.id,
          reason: x.reason,
          ...(x.fields ? { fields: x.fields } : {}),
        }));
      // A live room is ahead of the file (its flush is debounced): the batch
      // goes to its replica, or it would revert a peer's unflushed edit (H1).
      // A run-tagged batch (`run:<runId>`, an AI run's resolves and review stickies) never takes the live-room
      // shortcut: the room's flush would publish it as a person's "Edit annotations" action, outside the run's
      // stage, and ⌘Z / "Undo this chat" would miss it (contract S4-S5-ai-annotations §2; S4.20).
      const live =
        withHooks && runTagOf(actionId) === null
          ? (hooks.applyAnnotationOpsLive?.(file, ops, actionId, guard, label) ?? null)
          : null;
      if (live === 'refused') return refusedResult('?');
      if (live === 'too-large') {
        return { ok: false, changed: false, rejected: [], error: 'board exceeds the size cap' };
      }
      if (live) return { ok: true, changed: live.touched.size > 0, rejected: rejectedOf(live) };
      return deferSave([() => annotationsPath(file)], async (): Promise<AnnotationOpsResult> => {
        const read = await readBoard(file);
        if (!read.ok) {
          return { ok: false, changed: false, rejected: [], error: read.error, unreadable: true };
        }
        const before = read.text ? parseBoard(read.text).elements : [];
        const beforeText = serializeBoard(before);
        const beforeMap = new Map(before.map((e) => [e.id, e]));
        const r = applyAnnotationOpsPure(beforeMap, ops);
        const hit = guard?.(beforeMap, r.state) ?? null;
        if (hit !== null) return refusedResult(hit);
        const rejected = rejectedOf(r);
        if (!r.touched.size) return { ok: true, changed: false, rejected };
        const text = serializeBoard([...r.state.values()]);
        if (text.length > MAX_ANNOTATIONS_BYTES) {
          return { ok: false, changed: false, rejected, error: 'board exceeds the size cap' };
        }
        await writeBoardFile(file, text);
        if (withHooks) {
          // T5.2 (#165) — the room records the same contest for a batch it takes (collab/registry.ts).
          const contested = mergedTextSlots(beforeMap, ops);
          onAnnotationsChanged?.(
            file,
            text,
            actionId,
            beforeText,
            undefined,
            contested.length ? contested : undefined,
            label
          );
        }
        return { ok: true, changed: true, rejected };
      });
    });
  }

  async function projectAnnotations(
    file: string,
    text: string,
    isCurrent: () => boolean
  ): Promise<boolean> {
    if (typeof text !== 'string' || text.length > MAX_ANNOTATIONS_BYTES) return false;
    if (!isCurrent()) return false;
    let dest: string;
    try {
      dest = annotationsPath(file);
    } catch {
      return false;
    }
    const clean = canonicalAnnotations(text);
    if (clean === null) return false;
    // p8-a1-save-hold — the room's flush IS the person's strokes (an AI run's batch never takes the live
    // room): while a running interpreter call names the board it waits; a newer flush supersedes it
    // (`isCurrent`), so the last one lands
    return asPersonSave(() =>
      saveHold().defer([dest], () => projectBoard(file, dest, clean, isCurrent))
    );
  }

  async function projectBoard(
    file: string,
    dest: string,
    clean: string,
    isCurrent: () => boolean
  ): Promise<boolean> {
    if (!isCurrent()) return false;
    // Runtime scratch stays out of the file plane. The async IO must not touch
    // the serving file until we recheck the document; another edit may have
    // arrived while Bun.write was pending. Check + rename have no await gap.
    const scratch = path.join(paths.designRoot, '_state');
    await mkdir(scratch, { recursive: true });
    const temp = path.join(scratch, `annotations-${crypto.randomUUID()}.tmp`);
    try {
      await Bun.write(temp, clean);
      if (!isCurrent()) return false;
      renameSync(temp, dest);
      announceWritten(`${fileSlug(file)}.annotations.json`);
      return true;
    } finally {
      await rm(temp, { force: true });
    }
  }

  /**
   * S4.7 — one canvas's board AND its comments as ONE project action (contract
   * S4-S9-votes-comments §3.2, V2-1.5). `change` sees both lanes as they are and
   * answers the board ops + the next comment list; the two lanes then reach the
   * home together:
   *
   *   - accepted mode (hub): both files are written raw — the per-lane hooks
   *     would propose each lane as its own action — and `proposer.send` carries
   *     both `lane.replace` ops in one proposal;
   *   - the local home: the ordinary write paths (live room bridge, sidebar), then
   *     `proposer.send` records both lanes as one action;
   *   - no home (`proposer` null): the ordinary write paths; the caller keeps the
   *     returned snapshot for its undo token.
   *
   * Serialized on the board's chain, so no op batch lands between the read and
   * the write.
   */
  async function convertLanes<T>(
    file: string,
    change: ConvertChange<T>,
    proposer: LanesProposer | null
  ): Promise<ConvertResult<T>> {
    return onAnnotationChain(file, () =>
      deferSave([() => annotationsPath(file)], async (): Promise<ConvertResult<T>> => {
        const read = await readBoard(file);
        if (!read.ok) return { ok: false, status: 409, body: { ok: false, reason: 'unreadable' } };
        const elements = read.text ? parseBoard(read.text).elements : [];
        const boardBefore = read.text ?? '';
        const comments = await loadCommentsForFile(file);
        const commentsBefore = structuredClone(comments);
        const c = change({ board: elements, comments: structuredClone(comments) });
        if (!c.ok) return c;
        const r = applyAnnotationOpsPure(new Map(elements.map((e) => [e.id, e])), c.ops);
        if (r.rejected.length) {
          return { ok: false, status: 409, body: { ok: false, reason: 'stale' } };
        }
        const boardAfter = serializeBoard([...r.state.values()]);
        if (boardAfter.length > MAX_ANNOTATIONS_BYTES) {
          return { ok: false, status: 413, body: { ok: false, reason: 'too-large' } };
        }
        const commentsAfter = dedupeCommentsById(c.comments);
        const lanes: LaneChange[] = [
          { lane: 'annotations', text: boardAfter, baseText: boardBefore },
          {
            lane: 'comments',
            text: JSON.stringify(commentsAfter),
            baseText: JSON.stringify(commentsBefore),
          },
        ];
        const snapshot: ConvertSnapshot = {
          file,
          boardBefore,
          boardAfter,
          commentsBefore,
          commentsAfter,
        };
        if (proposer?.accepted) {
          // The project decides first: a refused conversion leaves both files as they are.
          const answer = await proposer.send(lanes);
          if (answer.status !== 'accepted') {
            return {
              ok: false,
              status: 409,
              body: { ok: false, reason: answer.code ?? 'rejected' },
            };
          }
          await writeBoardFile(file, boardAfter);
          await saveCommentsForFile(file, commentsAfter);
          ctx.bus.emit('comments', { file, comments: commentsAfter });
          return { ok: true, result: c.result, snapshot, ...actionOf(answer) };
        }
        const live = hooks.applyAnnotationOpsLive?.(file, c.ops) ?? null;
        if (live === 'too-large') {
          return { ok: false, status: 413, body: { ok: false, reason: 'too-large' } };
        }
        if (!live) {
          await writeBoardFile(file, boardAfter);
          onAnnotationsChanged?.(file, boardAfter, undefined, boardBefore, !!proposer);
        }
        await publishComments(file, commentsAfter, commentsBefore);
        if (!proposer) return { ok: true, result: c.result, snapshot };
        const answer = await proposer.send(lanes);
        return { ok: true, result: c.result, snapshot, ...actionOf(answer) };
      })
    );
  }

  const actionOf = (a: LanesOutcome): { actionId?: string; queued?: boolean } => ({
    ...(a.status === 'accepted' && a.actionId ? { actionId: a.actionId } : {}),
    ...(a.queued ? { queued: true } : {}),
  });

  /**
   * S2.9b — an artboard move and the annotations riding with it as ONE project
   * action (contract S2-S4-artboard-motion-ids §2): the layout lane of the
   * versioned `.meta.json` and the board, then one `proposer.send` with both
   * lanes. Same three homes as `convertLanes`: accepted mode decides first and
   * writes raw (no per-lane hooks, which would propose each lane on its own); the
   * local home and no home take the ordinary write paths, the local home then
   * records both lanes as one action. `rider.check` refuses before anything is
   * written; a rejected op (gone / stale) refuses the whole move.
   */
  async function moveArtboardsWithRider(
    file: string,
    layout: unknown,
    rider: RiderMove,
    proposer: LanesProposer | null
  ): Promise<RiderMoveResult> {
    const metaAbs = canvasMetaPath(file);
    const srcAbs = canvasSourceAbs(file);
    if (!metaAbs || !srcAbs || !(await Bun.file(srcAbs).exists()))
      return { ok: false, status: 404, body: { ok: false, reason: 'not-found' } };
    const raw = layout as Record<string, unknown> | null;
    const artboards =
      raw && typeof raw === 'object' && !Array.isArray(raw) && 'artboards' in raw
        ? normalizeLayoutArtboards(raw.artboards)
        : null;
    if (!raw || !artboards)
      return { ok: false, status: 400, body: { ok: false, reason: 'layout.artboards required' } };
    return onAnnotationChain(file, () =>
      deferSave(
        [() => metaAbs, () => annotationsPath(file)],
        async (): Promise<RiderMoveResult> => {
          let currentText: string | null = null;
          let current: Record<string, unknown> = {};
          try {
            currentText = await Bun.file(metaAbs).text();
            const parsed = JSON.parse(currentText);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
              current = parsed as Record<string, unknown>;
          } catch {
            currentText = null;
          }
          const read = await readBoard(file);
          if (!read.ok)
            return { ok: false, status: 409, body: { ok: false, reason: 'unreadable' } };
          const elements = read.text ? parseBoard(read.text).elements : [];
          const boardBefore = read.text ?? '';
          const refused = rider.check(elements, current.layout);
          if (refused) return { ok: false, ...refused };
          const r = applyAnnotationOpsPure(new Map(elements.map((e) => [e.id, e])), rider.ops);
          if (r.rejected.length)
            return { ok: false, status: 409, body: { ok: false, reason: 'stale' } };
          const boardAfter = r.touched.size ? serializeBoard([...r.state.values()]) : boardBefore;
          if (boardAfter.length > MAX_ANNOTATIONS_BYTES)
            return { ok: false, status: 413, body: { ok: false, reason: 'too-large' } };
          const next: Record<string, unknown> = { ...current, layout: { ...raw, artboards } };
          next.viewport = undefined;
          next.last_modified = new Date().toISOString();
          const nextText = `${JSON.stringify(next, null, 2)}\n`;
          const metaRel = path.relative(paths.designRoot, metaAbs);
          const lanes: LaneChange[] = [
            { lane: 'meta', text: nextText, baseText: currentText ?? '{}' },
            ...(boardAfter !== boardBefore
              ? [{ lane: 'annotations' as const, text: boardAfter, baseText: boardBefore }]
              : []),
          ];
          if (proposer?.accepted) {
            const answer = await proposer.send(lanes);
            if (answer.status !== 'accepted')
              return {
                ok: false,
                status: 409,
                body: { ok: false, reason: answer.code ?? 'rejected' },
              };
            await Bun.write(metaAbs, nextText);
            announceWritten(metaRel);
            if (boardAfter !== boardBefore) await writeBoardFile(file, boardAfter);
            return { ok: true, meta: (await loadCanvasMeta(file)) ?? {}, ...actionOf(answer) };
          }
          if (boardAfter !== boardBefore) {
            const live = hooks.applyAnnotationOpsLive?.(file, rider.ops, rider.actionId) ?? null;
            if (live === 'too-large')
              return { ok: false, status: 413, body: { ok: false, reason: 'too-large' } };
            if (!live) {
              await writeBoardFile(file, boardAfter);
              onAnnotationsChanged?.(file, boardAfter, rider.actionId, boardBefore, !!proposer);
            }
          }
          await Bun.write(metaAbs, nextText);
          hooks.onMetaChanged?.(
            file,
            nextText,
            Object.keys(current).length ? JSON.stringify(current) : null
          );
          announceWritten(metaRel);
          const meta = (await loadCanvasMeta(file)) ?? {};
          if (!proposer) return { ok: true, meta };
          return { ok: true, meta, ...actionOf(await proposer.send(lanes)) };
        }
      )
    );
  }

  /**
   * S4.7 — put a conversion's two lanes back as they were (the no-home undo
   * token, contract §3.2 "Legacy link / no op log"). Refused as `stale` once
   * either lane moved on since the conversion — a later change is never undone
   * along with it.
   */
  async function restoreConversion(s: ConvertSnapshot): Promise<{ ok: boolean; reason?: string }> {
    return onAnnotationChain(s.file, () =>
      deferSave(
        [() => annotationsPath(s.file)],
        async (): Promise<{ ok: boolean; reason?: string }> => {
          const read = await readBoard(s.file);
          if (!read.ok) return { ok: false, reason: 'unreadable' };
          const comments = await loadCommentsForFile(s.file);
          const sameComments = JSON.stringify(comments) === JSON.stringify(s.commentsAfter);
          if ((read.text ?? '') !== s.boardAfter || !sameComments)
            return { ok: false, reason: 'stale' };
          const byId = (t: string) => new Map(parseBoard(t).elements.map((e) => [e.id, e]));
          const ops = diffToOps(byId(s.boardAfter), byId(s.boardBefore || serializeBoard([])));
          const live = hooks.applyAnnotationOpsLive?.(s.file, ops) ?? null;
          if (live === 'too-large') return { ok: false, reason: 'too-large' };
          if (!live) {
            await writeBoardFile(s.file, s.boardBefore || serializeBoard([]));
            onAnnotationsChanged?.(s.file, s.boardBefore, undefined, s.boardAfter);
          }
          await publishComments(s.file, s.commentsBefore, s.commentsAfter);
          return { ok: true };
        }
      )
    );
  }

  // Phase 23 — content-addressed asset write. Reachable from the (potentially
  // untrusted, DDR-054) canvas origin, so every cap is load-bearing, NOT
  // optional (DDR Task 9):
  //   • magic-byte sniff → true type ∈ {png,jpg,gif,webp}; a header lie or an
  //     SVG (script-bearing vector) is rejected — bytes decide, name is ignored.
  //   • per-category ceiling ({@link ASSET_MAX_BYTES} for images; assets get
  //     their OWN cap; never routed through the 1 MB SVG-text gate in
  //     saveAnnotations).
  //   • content-addressed name `assets/<sha8-of-bytes>.<ext>` → identical drops
  //     dedupe → a malicious canvas can't fill the disk with N copies of one
  //     image, and orphan-on-delete is safe (shared content survives).
  //   • resolved-path containment assert (defense-in-depth; the name carries no
  //     user input, but a poisoned designRoot must still not escape).
  // Running total of bytes this server instance has actually written (post-dedupe).
  let assetBytesWritten = 0;
  // gate-b-c4k — per frame (`currentFrameKey`): bytes written + held by its open chunk sessions.
  const frameAssetBytes = new Map<string, number>();
  // gate-b-c4l — the sum over every frame (`ASSET_FRAMES_BUDGET`), kept with the per-frame entries.
  let framesAssetBytes = 0;
  const frameOver = (key: string | null, bytes: number) =>
    key !== null &&
    ((frameAssetBytes.get(key) ?? 0) + bytes > ASSET_FRAME_BUDGET ||
      framesAssetBytes + bytes > ASSET_FRAMES_BUDGET);
  const frameCharge = (key: string | null, bytes: number) => {
    if (key === null) return;
    const prev = frameAssetBytes.get(key) ?? 0;
    const next = Math.max(0, prev + bytes);
    framesAssetBytes = Math.max(0, framesAssetBytes + next - prev);
    if (next === 0) frameAssetBytes.delete(key);
    else frameAssetBytes.set(key, next);
  };
  // S3/R2 asset lane (Cloud Phase 3 Task 2). Unconfigured by default — a local
  // project and a single-box self-hoster both work with no bucket at all.
  const assetMirror = createAssetMirror(s3ConfigFromEnv());
  if (assetMirror.configured) {
    console.log(`[assets] mirroring new assets to ${assetMirror.describe}`);
  }

  /**
   * DDR-148 — the streaming write path behind `POST /_api/asset`. Reads the
   * request body chunk-by-chunk so a 100 MB video never lands as a single
   * ArrayBuffer in RAM (the memory-amplification vector DDR-088 §review flagged
   * for the untrusted canvas origin — worse now that the per-file cap is 100 MB,
   * not a few MB). Sniffs the type from the head, applies the CATEGORY cap while
   * streaming (image {@link ASSET_MAX_BYTES} · video/audio {@link ASSET_MAX_VIDEO_BYTES}), writes
   * to a temp file, then content-addresses (sha8) → dedupe-rename. Nothing is
   * ever parsed — only magic bytes are read. `saveAsset(bytes)` wraps this so
   * both the route and any programmatic caller share ONE tested path.
   */
  /**
   * Say that a file this process wrote has landed.
   *
   * Most write paths get this for free: they arm `activity:suppress` before
   * writing, and `createContainerWriteBridge` turns that into the `fs:any` a
   * cell's `fs.watch` never fires. The asset writer does not — it streams to a
   * temp file and content-addresses the name, so there is no `rel` to suppress
   * until after the rename, by which point suppression means nothing.
   *
   * That gap was invisible while `fs:any` only drove hot-reload (the uploader
   * already knew, and other viewers reloaded eventually). It stopped being
   * invisible when the same event became how a cell tells its hub to journal a
   * write: an image dropped in the cloud got no row until the 15-minute
   * walk-import belt found it, so it reached a peer's laptop up to fifteen
   * minutes later while every other kind of edit crossed in seconds.
   *
   * WORKSPACE-MODE ONLY, on the same reasoning as the bridge: locally
   * `fs.watch` fires for this rename and a second source would double-load.
   */
  function announceWritten(rel: string): void {
    if (!isWorkspaceMode()) return;
    ctx.bus.emit('fs:any', rel);
  }

  interface ConsumeAssetOpts {
    /** Ceiling for video/audio; images always get {@link ASSET_MAX_BYTES}. */
    mediaCap: number;
    /** 'reserved' — a chunk session already charged the budget at chunk-start. */
    budget: 'check' | 'reserved';
    /** gate-b-c4k — the frame the write is charged to (null: the main origin / no frame). */
    frameKey: string | null;
    allowImages: boolean;
  }

  /** Streamed sha-256 of a file on disk (a dedupe hit must prove its bytes, not just its name). */
  async function sha256File(abs: string): Promise<string> {
    const h = crypto.createHash('sha256');
    const reader = Bun.file(abs).stream().getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      h.update(value);
    }
    return h.digest('hex');
  }

  async function consumeAssetStream(
    stream: ReadableStream<Uint8Array>,
    opts: ConsumeAssetOpts
  ): Promise<SaveAssetResult> {
    const assetsDir = path.join(paths.designRoot, 'assets');
    const tmpName = `.tmp-${crypto.randomBytes(8).toString('hex')}`;
    const tmpAbs = path.join(assetsDir, tmpName);
    const hash = crypto.createHash('sha256');
    let sink: Bun.FileSink | null = null;
    let typeInfo: AssetTypeInfo | null = null;
    let cap = opts.mediaCap; // provisional max until the head is sniffed
    const capFor = (info: AssetTypeInfo) =>
      info.category === 'image' ? ASSET_MAX_BYTES : opts.mediaCap;
    let total = 0;
    const headChunks: Uint8Array[] = [];
    let headLen = 0;

    const cleanup = async () => {
      try {
        if (sink) await sink.end();
      } catch {
        /* sink already closed */
      }
      try {
        await rm(tmpAbs, { force: true });
      } catch {
        /* temp already gone */
      }
    };
    const flushHead = () => {
      for (const c of headChunks) {
        hash.update(c);
        sink?.write(c);
      }
      headChunks.length = 0;
      headLen = 0;
    };

    // Explicit reader (NOT `for await` — Bun's HTTP `req.body` ReadableStream
    // does not implement Symbol.asyncIterator, so async-iteration throws
    // "undefined is not a function"; getReader().read() works for every stream).
    const reader = stream.getReader();
    try {
      await mkdir(assetsDir, { recursive: true });
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value;
        if (!chunk || chunk.length === 0) continue;
        total += chunk.length;
        if (total > cap) {
          await cleanup();
          return { ok: false, status: 413, error: capError(typeInfo?.category, opts.mediaCap) };
        }
        if (!typeInfo) {
          headChunks.push(chunk);
          headLen += chunk.length;
          if (headLen >= 12) {
            typeInfo = sniffAssetType(concatBytes(headChunks));
            const refused = acceptType(typeInfo);
            if (refused) {
              await cleanup(); // nothing written yet — no temp file to remove
              return refused;
            }
            sink = Bun.file(tmpAbs).writer();
            flushHead();
          }
        } else {
          hash.update(chunk);
          sink?.write(chunk);
        }
      }

      if (total === 0) {
        await cleanup();
        return { ok: false, status: 400, error: 'empty body' };
      }
      // A body shorter than 12 bytes never triggered the mid-stream sniff.
      if (!typeInfo) {
        typeInfo = sniffAssetType(concatBytes(headChunks));
        const refused = acceptType(typeInfo);
        if (refused) {
          await cleanup();
          return refused;
        }
        sink = Bun.file(tmpAbs).writer();
        flushHead();
      }
      if (!typeInfo) throw new Error('unreachable: asset type unresolved');
      if (sink) await sink.end();

      const digest = hash.digest('hex');
      // The short name is the usual one; a file already sitting under it that does NOT hash to
      // this digest (planted, or a sha8 collision) is never returned as the dedupe hit (security
      // batch 2, A4) — the bytes go under a longer name instead. It keeps the sha8 as its prefix
      // (`<sha8>-<more digest>.<ext>`) so the S3 mirror's path check still verifies the bytes.
      let name = `${digest.slice(0, 8)}.${typeInfo.ext}`;
      let fileAbs = path.join(assetsDir, name);
      let deduped = false;
      const longStem = `${digest.slice(0, 8)}-${digest.slice(8, 32)}`;
      for (const stem of [digest.slice(0, 8), longStem]) {
        name = `${stem}.${typeInfo.ext}`;
        fileAbs = path.join(assetsDir, name);
        // Containment backstop — the name is content-addressed (hex digest + sniffed
        // ext), no user-controlled segment, but assert anyway (poisoned designRoot).
        if (path.resolve(fileAbs) !== path.join(path.resolve(assetsDir), name)) {
          await rm(tmpAbs, { force: true });
          return { ok: false, status: 400, error: 'resolved asset path escapes assets dir' };
        }
        if (!(await Bun.file(fileAbs).exists())) break;
        if ((await sha256File(fileAbs)) === digest) {
          deduped = true;
          break;
        }
        if (stem === longStem) {
          // Even the long name holds other bytes: refuse, never serve them.
          await rm(tmpAbs, { force: true });
          return {
            ok: false,
            status: 409,
            error: 'an asset with this name already holds other bytes',
          };
        }
      }
      // Dedupe — identical bytes (verified above), drop the temp copy.
      if (deduped) {
        await rm(tmpAbs, { force: true });
        return { ok: true, path: `assets/${name}` };
      }
      // Aggregate write budget — bounds a scripted disk-fill loop from the
      // untrusted canvas origin. Only a genuinely NEW file counts. Bytes held by
      // open chunk sessions count too, or one-shot writes could oversubscribe
      // what those sessions were promised.
      if (
        opts.budget === 'check' &&
        (assetBytesWritten + assetBytesReserved + total > ASSET_SESSION_BUDGET ||
          frameOver(opts.frameKey, total))
      ) {
        await rm(tmpAbs, { force: true });
        return {
          ok: false,
          status: 429,
          error: 'asset write budget exceeded for this server session',
        };
      }
      await rename(tmpAbs, fileAbs);
      assetBytesWritten += total;
      // a chunk session's reservation is released when it drops (finish included), like the global
      frameCharge(opts.frameKey, total);
      const rel = `assets/${name}`;
      announceWritten(rel);
      // S3/R2 lane (Cloud Phase 3) — mirror the bytes so a second machine can
      // resolve them without the file riding git. Never able to fail the save:
      // the asset is already on disk, the mirror is the redundant copy, and
      // `maude hub asset-check` reconciles a miss. Streamed from disk — a 512 MB
      // clip must not be read whole into RAM. Only a genuinely NEW file reaches
      // here, so this is not re-uploading on every dedupe hit.
      if (assetMirror.configured) {
        void assetMirror.pushFile(rel, fileAbs, digest);
      }
      return { ok: true, path: rel };
    } catch (err) {
      await cleanup();
      return { ok: false, status: 500, error: err instanceof Error ? err.message : 'write failed' };
    } finally {
      try {
        reader.releaseLock();
      } catch {
        /* already released */
      }
    }

    function acceptType(info: AssetTypeInfo | null): SaveAssetResult | null {
      if (!info) return { ok: false, status: 415, error: UNSUPPORTED_ASSET_MSG };
      if (info.category === 'image' && !opts.allowImages) {
        return { ok: false, status: 415, error: 'images upload in one request, not in chunks' };
      }
      cap = capFor(info);
      if (total > cap) {
        return { ok: false, status: 413, error: capError(info.category, opts.mediaCap) };
      }
      return null;
    }
  }

  /** DDR-148 — the one-shot streamed write behind `POST /_api/asset`. */
  function saveAssetFromStream(stream: ReadableStream<Uint8Array>): Promise<SaveAssetResult> {
    return consumeAssetStream(stream, {
      mediaCap: ASSET_MAX_VIDEO_BYTES,
      budget: 'check',
      frameKey: currentFrameKey(),
      allowImages: true,
    });
  }

  // Issue #126 — chunked upload. Same untrusted canvas origin as the one-shot
  // route, so: fixed chunk sizes (bounded file count per session), a cap on open
  // sessions, the byte budget charged at chunk-start before any byte is
  // accepted, one write in flight per session, idle / empty / over-age sessions
  // swept, and the sniff run on the REASSEMBLED stream by the shared core —
  // never per chunk. Session scratch lives under the runtime `_state/` tree,
  // never the versioned + synced `assets/`. See DDR-248.
  interface ChunkSession {
    id: string;
    /** gate-b-c4k — the frame that started it (its reservation is charged there too), or null. */
    frameKey: string | null;
    dir: string;
    totalSize: number;
    chunkCount: number;
    received: Set<number>;
    createdAt: number;
    lastActivity: number;
    /** A chunk write is streaming — a second write or a finish is refused (409). */
    writing: boolean;
    /** Set once finish/abort starts — later chunk writes are refused. */
    closing: boolean;
  }
  const CHUNK_SESSION_ID = /^[0-9a-f]{32}$/;
  const chunkSessions = new Map<string, ChunkSession>();
  let assetBytesReserved = 0;
  const chunkRoot = () => path.join(paths.designRoot, '_state', 'asset-chunks');

  /** Unregister + release synchronously; the directory removal is best-effort. */
  async function dropChunkSession(s: ChunkSession): Promise<void> {
    if (chunkSessions.get(s.id) === s) {
      chunkSessions.delete(s.id);
      assetBytesReserved = Math.max(0, assetBytesReserved - s.totalSize);
      frameCharge(s.frameKey, -s.totalSize);
    }
    try {
      await rm(s.dir, { recursive: true, force: true });
    } catch {
      /* a racing write recreated a temp file — the orphan sweep collects it */
    }
  }

  function chunkSessionExpired(s: ChunkSession, now: number): boolean {
    if (s.closing || s.writing) return false;
    if (now - s.createdAt > ASSET_CHUNK_SESSION_MAX_AGE_MS) return true;
    if (s.received.size === 0 && now - s.createdAt > ASSET_CHUNK_EMPTY_SESSION_TTL_MS) return true;
    return now - s.lastActivity > ASSET_CHUNK_SESSION_TTL_MS;
  }

  /**
   * Drop expired sessions (idle, never fed, or past their absolute age), and
   * orphan dirs left by an earlier process (its sessions died with it). An
   * orphan is only removed once it is itself idle past the TTL, so a second
   * server on the same project is never undercut mid-upload.
   */
  async function sweepStaleChunkSessions(now = Date.now()): Promise<void> {
    for (const s of [...chunkSessions.values()]) {
      if (chunkSessionExpired(s, now)) await dropChunkSession(s);
    }
    let names: string[];
    try {
      names = await readdir(chunkRoot());
    } catch {
      return; // nothing ever chunked here
    }
    for (const name of names) {
      if (chunkSessions.has(name)) continue;
      const dir = path.join(chunkRoot(), name);
      try {
        const st = await statp(dir);
        if (now - st.mtimeMs > ASSET_CHUNK_SESSION_TTL_MS) {
          await rm(dir, { recursive: true, force: true });
        }
      } catch {
        /* raced with another sweep */
      }
    }
  }
  void sweepStaleChunkSessions();

  function chunkSessionFor(
    id: unknown
  ): { session: ChunkSession } | { ok: false; status: number; error: string } {
    if (typeof id !== 'string' || !CHUNK_SESSION_ID.test(id)) {
      return { ok: false, status: 400, error: 'invalid upload session' };
    }
    const session = chunkSessions.get(id);
    if (!session) return { ok: false, status: 404, error: 'upload session not found or expired' };
    if (session.closing) return { ok: false, status: 409, error: 'upload session is closing' };
    return { session };
  }

  async function startAssetChunkSession(
    totalSize: unknown
  ): Promise<
    | { ok: true; session: string; chunkBytes: number; chunkCount: number }
    | { ok: false; status: number; error: string }
  > {
    if (typeof totalSize !== 'number' || !Number.isSafeInteger(totalSize) || totalSize <= 0) {
      return { ok: false, status: 400, error: 'totalSize must be a positive integer' };
    }
    if (totalSize > ASSET_MAX_CHUNKED_BYTES) {
      return { ok: false, status: 413, error: capError('video', ASSET_MAX_CHUNKED_BYTES) };
    }
    await sweepStaleChunkSessions();
    // Check, register and reserve with NO await in between: concurrent
    // chunk-starts must each see the ones before them, or N parallel requests
    // all pass the session cap and the budget against the same empty state.
    if (chunkSessions.size >= ASSET_CHUNK_MAX_SESSIONS) {
      return { ok: false, status: 429, error: 'too many uploads in progress — try again shortly' };
    }
    const frameKey = currentFrameKey();
    if (
      assetBytesWritten + assetBytesReserved + totalSize > ASSET_SESSION_BUDGET ||
      frameOver(frameKey, totalSize)
    ) {
      return {
        ok: false,
        status: 429,
        error: 'asset write budget exceeded for this server session',
      };
    }
    const id = crypto.randomBytes(16).toString('hex');
    const dir = path.join(chunkRoot(), id);
    if (path.resolve(dir) !== path.join(path.resolve(chunkRoot()), id)) {
      return { ok: false, status: 400, error: 'resolved chunk dir escapes _state' };
    }
    const now = Date.now();
    const session: ChunkSession = {
      id,
      frameKey,
      dir,
      totalSize,
      chunkCount: Math.ceil(totalSize / ASSET_CHUNK_BYTES),
      received: new Set(),
      createdAt: now,
      lastActivity: now,
      writing: false,
      closing: false,
    };
    chunkSessions.set(id, session);
    assetBytesReserved += totalSize;
    frameCharge(frameKey, totalSize);
    try {
      await mkdir(dir, { recursive: true });
    } catch (err) {
      await dropChunkSession(session);
      return { ok: false, status: 500, error: err instanceof Error ? err.message : 'mkdir failed' };
    }
    return { ok: true, session: id, chunkBytes: ASSET_CHUNK_BYTES, chunkCount: session.chunkCount };
  }

  async function writeAssetChunk(
    sessionId: unknown,
    indexRaw: unknown,
    stream: ReadableStream<Uint8Array>
  ): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
    const found = chunkSessionFor(sessionId);
    if (!('session' in found)) return found;
    const s = found.session;
    if (typeof indexRaw !== 'string' || !/^\d{1,9}$/.test(indexRaw)) {
      return { ok: false, status: 400, error: 'invalid chunk index' };
    }
    const index = Number(indexRaw);
    if (index >= s.chunkCount) return { ok: false, status: 400, error: 'chunk index out of range' };
    // One write at a time per session: the client is sequential, and parallel
    // writes would each hold an uncounted temp file + fd outside the budget.
    if (s.writing) return { ok: false, status: 409, error: 'another chunk is still uploading' };
    s.writing = true;
    const expected =
      index === s.chunkCount - 1 ? s.totalSize - index * ASSET_CHUNK_BYTES : ASSET_CHUNK_BYTES;

    // Written under a unique temp name, then renamed — a retried chunk can
    // never leave a torn `.part` behind.
    const partAbs = path.join(s.dir, `${index}.part`);
    const tmpAbs = path.join(s.dir, `${index}.part.tmp-${crypto.randomBytes(6).toString('hex')}`);
    const reader = stream.getReader();
    let got = 0;
    let failure: { ok: false; status: number; error: string } | null = null;
    try {
      const sink = Bun.file(tmpAbs).writer();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.length === 0) continue;
        got += value.length;
        if (got > expected) {
          failure = { ok: false, status: 413, error: `chunk exceeds its ${expected}-byte size` };
          break;
        }
        sink.write(value);
      }
      await sink.end();
      if (!failure && got !== expected) {
        failure = { ok: false, status: 400, error: `chunk must be exactly ${expected} bytes` };
      }
      if (!failure && s.closing) {
        failure = { ok: false, status: 409, error: 'upload session is closing' };
      }
      if (failure) {
        await rm(tmpAbs, { force: true });
        return failure;
      }
      await rename(tmpAbs, partAbs);
      s.received.add(index);
      s.lastActivity = Date.now();
      return { ok: true };
    } catch (err) {
      await rm(tmpAbs, { force: true }).catch(() => undefined);
      return { ok: false, status: 500, error: err instanceof Error ? err.message : 'write failed' };
    } finally {
      s.writing = false;
      try {
        reader.releaseLock();
      } catch {
        /* already released */
      }
    }
  }

  /** The session's `.part` files, in index order, as one byte stream. */
  function reassembledStream(s: ChunkSession): ReadableStream<Uint8Array> {
    let index = 0;
    let current: ReadableStreamDefaultReader<Uint8Array> | null = null;
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        for (;;) {
          if (!current) {
            if (index >= s.chunkCount) {
              controller.close();
              return;
            }
            const part = Bun.file(path.join(s.dir, `${index}.part`)).stream();
            current = part.getReader() as ReadableStreamDefaultReader<Uint8Array>;
            index += 1;
          }
          const { done, value } = await current.read();
          if (done) {
            current = null;
            continue;
          }
          controller.enqueue(value);
          return;
        }
      },
      async cancel() {
        await current?.cancel();
      },
    });
  }

  async function finishAssetChunkSession(sessionId: unknown): Promise<SaveAssetResult> {
    const found = chunkSessionFor(sessionId);
    if (!('session' in found)) return found;
    const s = found.session;
    if (s.writing) return { ok: false, status: 409, error: 'a chunk is still uploading' };
    s.closing = true;
    try {
      if (s.received.size !== s.chunkCount) {
        return {
          ok: false,
          status: 400,
          error: `incomplete upload — ${s.received.size} of ${s.chunkCount} chunks received`,
        };
      }
      // The reservation covers this write; releasing it happens in finally, on
      // success, dedupe and failure alike.
      return await consumeAssetStream(reassembledStream(s), {
        mediaCap: ASSET_MAX_CHUNKED_BYTES,
        budget: 'reserved',
        frameKey: s.frameKey,
        allowImages: false,
      });
    } finally {
      await dropChunkSession(s);
    }
  }

  async function abortAssetChunkSession(
    sessionId: unknown
  ): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
    const found = chunkSessionFor(sessionId);
    if (!('session' in found)) return found;
    found.session.closing = true;
    await dropChunkSession(found.session);
    return { ok: true };
  }

  async function saveAsset(bytes: Uint8Array): Promise<SaveAssetResult> {
    if (!bytes || bytes.length === 0) return { ok: false, status: 400, error: 'empty body' };
    // TS 5.7 widens a plain Uint8Array to Uint8Array<ArrayBufferLike>, which
    // BodyInit rejects (it excludes SharedArrayBuffer-backed views). These
    // bytes never are one.
    return saveAssetFromStream(
      new Response(bytes as Uint8Array<ArrayBuffer>).body as ReadableStream<Uint8Array>
    );
  }

  // Stage F1 (feature-element-editing-robustness) — list the versioned content-
  // addressed media under <designRoot>/assets/ for the AssetPicker (Replace
  // image / insert image). Read-only; returns image + video assets only (never
  // arbitrary files), newest first, capped. MAIN-ORIGIN ONLY at the route layer.
  async function listAssets(): Promise<{ ok: true; assets: AssetListing[] }> {
    const assetsDir = path.join(paths.designRoot, 'assets');
    const IMG = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg']);
    const VID = new Set(['.mp4', '.webm', '.mov', '.m4v', '.ogg']);
    // feature-ai-media-generation Phase 2 — generated audio (ElevenLabs music /
    // SFX / voiceover) is content-addressed under assets/ like any other media;
    // surface it in the picker so a generated track can be dropped into an EDL.
    const AUD = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac', '.oga', '.opus']);
    let entries: string[] = [];
    try {
      entries = await readdir(assetsDir);
    } catch {
      return { ok: true, assets: [] }; // no assets dir yet
    }
    const out: AssetListing[] = [];
    for (const name of entries) {
      const ext = path.extname(name).toLowerCase();
      const kind = IMG.has(ext) ? 'image' : VID.has(ext) ? 'video' : AUD.has(ext) ? 'audio' : null;
      if (!kind) continue;
      let size = 0;
      let mtimeMs = 0;
      try {
        // lstat (not stat): a symlink planted under assets/ resolves to isFile()
        // === false here → skipped. Defends the listing against a symlink that
        // would otherwise be served by the /assets/<file> static route.
        const st = await lstat(path.join(assetsDir, name));
        if (!st.isFile()) continue;
        size = st.size;
        mtimeMs = st.mtimeMs;
      } catch {
        continue;
      }
      out.push({ path: `assets/${name}`, name, ext: ext.slice(1), kind, size, mtimeMs });
    }
    // Newest first; equal mtimes (a coarse filesystem clock stamps files written back to back alike) by
    // name — never readdir order, which differs per filesystem and so per machine (p8-ci-linux-2).
    out.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return { ok: true, assets: out.slice(0, 500) };
  }

  // feature-ai-media-generation (Task 1.2) — read a content-addressed source
  // asset's bytes + authoritative (magic-byte-SNIFFED, not extension-trusted)
  // mime, for the image-edit / image-to-video generation flows (Nano Banana
  // maskless edit reads the source into an inlineData part). The provider adapter
  // never touches the filesystem — the generation route wires this onto
  // AdapterContext.readSourceAsset. Contained to <designRoot>/assets/ (an lstat
  // isFile guard defeats a planted symlink, mirroring listAssets); returns null
  // for an unknown / traversing / oversized path. Capped at ASSET_MAX_BYTES so a
  // huge source can't be buffered into RAM before an outbound provider POST.
  async function readAssetBytes(rel: unknown): Promise<{ bytes: Uint8Array; mime: string } | null> {
    if (typeof rel !== 'string' || !rel.startsWith('assets/')) return null;
    const name = rel.slice('assets/'.length);
    if (
      !name ||
      name.includes('/') ||
      name.includes('\\') ||
      name.includes('..') ||
      name.startsWith('_')
    )
      return null;
    const assetsDir = path.join(paths.designRoot, 'assets');
    const fileAbs = path.join(assetsDir, name);
    // Containment backstop — the name is validated above; assert the join anyway.
    if (path.resolve(fileAbs) !== path.join(path.resolve(assetsDir), name)) return null;
    try {
      const st = await lstat(fileAbs);
      if (!st.isFile() || st.size > ASSET_MAX_BYTES) return null;
    } catch {
      return null;
    }
    const bytes = new Uint8Array(await readFile(fileAbs));
    const info = sniffAssetType(bytes);
    if (!info) return null; // not a recognised raster/video/audio — reject
    const mime =
      info.ext === 'jpg'
        ? 'image/jpeg'
        : info.category === 'image'
          ? `image/${info.ext}`
          : info.category === 'video'
            ? `video/${info.ext}`
            : `audio/${info.ext}`;
    return { bytes, mime };
  }

  // feature-ai-media-generation (Task 2.6, DDR-164) — write a caption SIDECAR
  // (SRT/VTT text) next to a content-addressed source asset, so a CLOUD STT
  // result (ElevenLabs Scribe / Groq) lands in the SAME place the local whisper
  // path writes it: `assets/<sha8>.srt` beside `assets/<sha8>.<ext>`. Local +
  // cloud subtitles therefore live at one predictable path (the EDL caption
  // track / a video-comp `<track>` reads `assets/<sha8>.srt`). The caption text
  // is NOT run through the media magic-byte store (it isn't media) — it is a
  // versioned text sidecar, mirroring `.meta.json` / `.annotations.svg`.
  //
  // Contained to <designRoot>/assets/ exactly like readAssetBytes: the source
  // must be a validated `assets/<sha8>.<ext>` name, the format is allowlisted,
  // and the text is byte-capped. Returns the sidecar rel path or null on a bad
  // source / format.
  async function writeCaptionSidecar(
    sourceRel: unknown,
    format: unknown,
    text: unknown
  ): Promise<{ ok: boolean; path?: string; error?: string }> {
    if (typeof sourceRel !== 'string' || !sourceRel.startsWith('assets/'))
      return { ok: false, error: 'source must be an assets/<sha8>.<ext> path' };
    const srcName = sourceRel.slice('assets/'.length);
    if (
      !srcName ||
      srcName.includes('/') ||
      srcName.includes('\\') ||
      srcName.includes('..') ||
      srcName.startsWith('_')
    )
      return { ok: false, error: 'invalid source asset name' };
    const fmt = format === 'vtt' ? 'vtt' : format === 'srt' ? 'srt' : null;
    if (!fmt) return { ok: false, error: 'format must be srt or vtt' };
    if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'empty caption text' };
    if (text.length > 4 * 1024 * 1024) return { ok: false, error: 'caption text too large' };

    // Strip the source extension → `<sha8>` (or the whole name if none), append
    // the caption format. A dotless source name keeps its whole name as the base.
    const dot = srcName.lastIndexOf('.');
    const base = dot > 0 ? srcName.slice(0, dot) : srcName;
    const outName = `${base}.${fmt}`;
    const assetsDir = path.join(paths.designRoot, 'assets');
    const fileAbs = path.join(assetsDir, outName);
    if (path.resolve(fileAbs) !== path.join(path.resolve(assetsDir), outName))
      return { ok: false, error: 'resolved sidecar path escapes assets dir' };
    try {
      await mkdir(assetsDir, { recursive: true });
      await Bun.write(fileAbs, text);
      return { ok: true, path: `assets/${outName}` };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'sidecar write failed' };
    }
  }

  // feature-ai-media-generation (Task 2.5, DDR-164) — write the AUDIO INTENT
  // sidecar (`assets/<sha8>.audio.json`) next to a generated audio asset: the
  // durable, semantic "what was this audio FOR" index that reuse-before-you-pay
  // searches. Byte-content-addressing already dedups identical outputs; this adds
  // the "do we already have a warm lo-fi loop?" lookup. Contained to assets/ like
  // the caption sidecar; the intent is inert non-secret metadata.
  async function writeAudioIntent(
    assetRel: unknown,
    meta: { kind?: string; prompt?: string; provider?: string; model?: string; at?: string }
  ): Promise<{ ok: boolean; path?: string; error?: string }> {
    if (typeof assetRel !== 'string' || !assetRel.startsWith('assets/'))
      return { ok: false, error: 'asset must be an assets/<sha8>.<ext> path' };
    const name = assetRel.slice('assets/'.length);
    if (
      !name ||
      name.includes('/') ||
      name.includes('\\') ||
      name.includes('..') ||
      name.startsWith('_')
    )
      return { ok: false, error: 'invalid asset name' };
    const dot = name.lastIndexOf('.');
    const base = dot > 0 ? name.slice(0, dot) : name;
    const outName = `${base}.audio.json`;
    const assetsDir = path.join(paths.designRoot, 'assets');
    const fileAbs = path.join(assetsDir, outName);
    if (path.resolve(fileAbs) !== path.join(path.resolve(assetsDir), outName))
      return { ok: false, error: 'resolved sidecar path escapes assets dir' };
    const record = {
      asset: assetRel,
      kind: meta.kind,
      prompt: typeof meta.prompt === 'string' ? meta.prompt.slice(0, 8000) : undefined,
      provider: meta.provider,
      model: meta.model,
      at: meta.at ?? new Date().toISOString(),
    };
    try {
      await mkdir(assetsDir, { recursive: true });
      await Bun.write(fileAbs, `${JSON.stringify(record, null, 2)}\n`);
      return { ok: true, path: `assets/${outName}` };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'intent write failed' };
    }
  }

  // feature-ai-media-generation (Task 2.5) — search the project's OWN generated
  // audio by intent (keyword overlap against the recorded prompt/kind), so the
  // reuse-first path can offer an existing track before paying for a new
  // generation. Reads the `assets/<sha8>.audio.json` sidecars; ranks with the
  // shared pure scorer (generation/audio-library.ts) so local + provider-history
  // results are comparable. Best-effort — a malformed sidecar is skipped.
  async function searchAudioLibrary(query: unknown, limit = 10): Promise<AudioMatch[]> {
    if (typeof query !== 'string' || !query.trim()) return [];
    const assetsDir = path.join(paths.designRoot, 'assets');
    let entries: string[];
    try {
      entries = (await readdir(assetsDir)).sort(); // a defined order for the cap and for ties
    } catch {
      return [];
    }
    // F2 (ethical-hacker) — an intent sidecar is a peer-synced, hence UNTRUSTED
    // (DDR-054), file: a hostile branch peer could commit a giant `.audio.json`
    // or thousands of them to OOM the reader (the F1 RAM-DoS class, on disk). A
    // real intent record is tiny → cap the per-file read AND the number scanned.
    const MAX_SIDECAR_BYTES = 256 * 1024;
    const MAX_SIDECARS = 4000;
    const candidates: Candidate[] = [];
    let scanned = 0;
    for (const name of entries) {
      if (!name.endsWith('.audio.json')) continue;
      if (++scanned > MAX_SIDECARS) break;
      try {
        const fileAbs = path.join(assetsDir, name);
        const st = await lstat(fileAbs);
        if (!st.isFile() || st.size > MAX_SIDECAR_BYTES) continue;
        const raw = await readFile(fileAbs, 'utf8');
        const intent = JSON.parse(raw) as Record<string, unknown>;
        const asset =
          typeof intent.asset === 'string'
            ? intent.asset
            : `assets/${name.replace(/\.audio\.json$/, '')}`;
        candidates.push({
          source: 'local',
          ref: asset,
          // Sanitize the peer-synced (untrusted) prompt before it can be echoed
          // into an agent context (F3).
          text: sanitizeReuseText(intent.prompt),
          kind: typeof intent.kind === 'string' ? intent.kind : undefined,
          provider: typeof intent.provider === 'string' ? intent.provider : undefined,
          at: typeof intent.at === 'string' ? intent.at : undefined,
        });
      } catch {
        /* skip a malformed sidecar */
      }
    }
    return rankMatches(query, candidates, { limit });
  }

  // Phase 4 (feature-whiteboard-annotation-improvements) — the bundled sticker
  // catalogue for the StickerPicker. Reads from MAUDE's OWN `STICKERS_DIR`
  // (paths.ts, DDR-045) — never the served project's designRoot, unlike
  // listAssets above. A pack directory missing or with an invalid
  // manifest.json is skipped, not fatal — one bad pack shouldn't blank the
  // whole picker. MAIN-ORIGIN ONLY at the route layer (the picker is shell UI,
  // same posture as listAssets/AssetPicker).
  async function listStickers(): Promise<{ ok: true; packs: StickerPack[] }> {
    let packDirs: string[] = [];
    try {
      const entries = await readdir(STICKERS_DIR, { withFileTypes: true });
      packDirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      return { ok: true, packs: [] }; // no bundled stickers in this layout
    }
    const packs: StickerPack[] = [];
    for (const slug of packDirs) {
      try {
        const manifestPath = path.join(STICKERS_DIR, slug, 'manifest.json');
        const raw = await readFile(manifestPath, 'utf8');
        const manifest = JSON.parse(raw) as {
          name?: string;
          author?: string;
          attributionUrl?: string;
          license?: string;
          stickers?: Array<{ file?: string; keywords?: string[] }>;
        };
        const stickers: StickerItem[] = (manifest.stickers ?? [])
          .filter(
            (s): s is { file: string; keywords?: string[] } =>
              typeof s.file === 'string' && !!s.file
          )
          .map((s) => ({
            file: s.file,
            keywords: Array.isArray(s.keywords)
              ? s.keywords.filter((k) => typeof k === 'string')
              : [],
            url: `/_stickers/${slug}/${encodeURIComponent(s.file)}`,
          }));
        packs.push({
          slug,
          name: manifest.name ?? slug,
          author: manifest.author ?? '',
          attributionUrl: manifest.attributionUrl ?? '',
          license: manifest.license ?? '',
          stickers,
        });
      } catch {}
    }
    packs.sort((a, b) => a.name.localeCompare(b.name));
    return { ok: true, packs };
  }

  // Phase 31 follow-up — persist an image pasted straight from the clipboard into
  // the ACP composer (a screenshot has no path yet), so the chip can point Claude
  // at a real file to Read. Sibling of saveAsset, but:
  //   • writes under the RUNTIME `_chat/attachments/` (gitignored — DDR-115), not
  //     the versioned `assets/`; pasted screenshots are ephemeral, not canvas media.
  //   • returns an ABSOLUTE path — Claude runs with its own cwd, so a project-
  //     relative string could miss; an absolute path always resolves.
  // Same load-bearing caps as saveAsset (magic-byte sniff → no SVG/script,
  // ASSET_MAX_BYTES, content-addressed name, shared session write budget).
  // MAIN-ORIGIN ONLY at the route layer (the untrusted canvas can't reach it).
  async function saveChatAttachment(bytes: Uint8Array): Promise<SaveAssetResult> {
    if (!bytes || bytes.length === 0) return { ok: false, status: 400, error: 'empty body' };
    if (bytes.length > ASSET_MAX_BYTES) {
      return {
        ok: false,
        status: 413,
        error: `attachment exceeds the ${Math.round(ASSET_MAX_BYTES / (1024 * 1024))} MB cap`,
      };
    }
    const kind = sniffImageType(bytes);
    if (!kind) {
      return {
        ok: false,
        status: 415,
        error: 'unsupported image type — png/jpeg/gif/webp only (SVG rejected)',
      };
    }
    const sha8 = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 8);
    const name = `${sha8}.${kind}`;
    const dir = path.join(paths.designRoot, '_chat', 'attachments');
    const fileAbs = path.join(dir, name);
    // Containment backstop — the name is content-addressed (no user input), assert anyway.
    if (path.resolve(fileAbs) !== path.join(path.resolve(dir), name)) {
      return { ok: false, status: 400, error: 'resolved attachment path escapes _chat dir' };
    }
    try {
      if (!(await Bun.file(fileAbs).exists())) {
        if (assetBytesWritten + assetBytesReserved + bytes.length > ASSET_SESSION_BUDGET) {
          return {
            ok: false,
            status: 429,
            error: 'asset write budget exceeded for this server session',
          };
        }
        await mkdir(dir, { recursive: true });
        await Bun.write(fileAbs, bytes);
        assetBytesWritten += bytes.length;
      }
    } catch (err) {
      return { ok: false, status: 500, error: err instanceof Error ? err.message : 'write failed' };
    }
    return { ok: true, path: fileAbs };
  }

  // Read side of saveChatAttachment — resolve a content-addressed attachment
  // name back to its absolute path under `_chat/attachments/`, or null. The
  // name is the ONLY input and must match our own `<sha8>.<ext>` shape, so
  // traversal is impossible by construction; the resolve() assert mirrors the
  // write side's containment backstop. MAIN-ORIGIN ONLY at the route layer
  // (the untrusted canvas origin never reaches the serving route).
  async function resolveChatAttachment(name: unknown): Promise<string | null> {
    if (typeof name !== 'string' || !/^[0-9a-f]{8}\.(?:png|jpe?g|gif|webp)$/.test(name)) {
      return null;
    }
    const dir = path.join(paths.designRoot, '_chat', 'attachments');
    const fileAbs = path.join(dir, name);
    if (path.resolve(fileAbs) !== path.join(path.resolve(dir), name)) return null;
    if (!(await Bun.file(fileAbs).exists())) return null;
    return fileAbs;
  }

  // Phase 22 — create a blank brief board from the browser file tree. Wired ONLY
  // on the main origin (server.ts startMainServer); the segregated canvas origin
  // (DDR-054) never exposes this — an untrusted canvas iframe must not be able to
  // write arbitrary `.tsx` files. The single user-controlled value (`name`) is
  // gated by `validateCanvasName` (path + JSX + JSON injection boundary); `group`
  // is allowlisted to the configured canvas groups; a `resolve()` containment
  // assert is the defense-in-depth backstop.
  // V2 S6.1 (C4) — a `blank` create with no name is named by the server ("Untitled canvas", " 2", …, or
  // from `fromPrompt`). Creates run one at a time so two ⌘N in the same instant cannot both pick the
  // same free name (the pick and the write are separated by awaits).
  let blankCreateQueue: Promise<unknown> = Promise.resolve();
  async function createCanvas(input: {
    name?: unknown;
    kind?: unknown;
    group?: unknown;
    fromPrompt?: unknown;
    // S10.13 — the system a new canvas starts on (its folder's one system, client/v2/ds/new-canvas-default.js)
    designSystem?: unknown;
    // DDR-150 P4 Task 12 — video-comp assemble payload (kind === 'video-comp').
    clips?: unknown;
    fps?: unknown;
    width?: unknown;
    height?: unknown;
  }): Promise<CreateCanvasResult> {
    const run = blankCreateQueue.then(() => createCanvasNow(input));
    blankCreateQueue = run.catch(() => undefined);
    return run;
  }

  async function createCanvasNow(input: {
    name?: unknown;
    kind?: unknown;
    group?: unknown;
    fromPrompt?: unknown;
    designSystem?: unknown;
    clips?: unknown;
    fps?: unknown;
    width?: unknown;
    height?: unknown;
  }): Promise<CreateCanvasResult> {
    // v1 stamps blank brief-boards + assembled video-comps — richer generation
    // stays with `/design:new` (Claude). V2 S6.1 adds the blank canvas: with no `kind`, a name means a
    // brief board (every v1 caller) and no name means a blank canvas.
    const noName = input.name == null || input.name === '';
    const kind =
      input.kind == null || input.kind === '' ? (noName ? 'blank' : 'brief-board') : input.kind;
    if (kind !== 'brief-board' && kind !== 'video-comp' && kind !== 'blank') {
      return {
        ok: false,
        status: 400,
        error: 'kind must be "blank", "brief-board" or "video-comp"',
      };
    }
    // Parse + validate the assemble clip list up front (video-comp only).
    const assembleClips: AssembleClip[] = [];
    if (kind === 'video-comp') {
      // Task 20 (enhanced-video-editing) — an EMPTY clips[] is the greenfield
      // "New video" flow: scaffold an editable empty comp, build the cut
      // drop-first on the Timeline.
      if (!Array.isArray(input.clips)) {
        return { ok: false, status: 400, error: 'video-comp needs a clips[] (may be empty)' };
      }
      if (input.clips.length > 60) {
        return { ok: false, status: 400, error: 'too many clips (max 60)' };
      }
      for (const raw of input.clips) {
        const c = raw as { src?: unknown; mediaKind?: unknown; durationInFrames?: unknown };
        const src = typeof c?.src === 'string' ? c.src : '';
        if (!src) return { ok: false, status: 400, error: 'each clip needs a src' };
        const mediaKind = c?.mediaKind === 'audio' ? 'audio' : 'video';
        const durationInFrames = Number.isFinite(Number(c?.durationInFrames))
          ? Math.max(1, Math.min(100000, Math.round(Number(c.durationInFrames))))
          : null;
        assembleClips.push({ src, mediaKind, durationInFrames });
      }
    }
    // A blank canvas with no name is named below, once the folder is known.
    const autoName = kind === 'blank' && noName;
    let v: ReturnType<typeof readCanvasName> = autoName
      ? validateCanvasName(UNTITLED_CANVAS)
      : readCanvasName(input.name);
    if (!v.ok || !v.name || !v.componentName) {
      return { ok: false, status: 400, error: v.error ?? 'invalid name' };
    }

    // Group must be one of the configured canvas groups (+ the new-canvas dir).
    const allowed = new Set<string>(cfg.canvasGroups.map((g) => g.path));
    allowed.add(cfg.newCanvasDir || 'ui');
    const group =
      input.group == null || input.group === '' ? cfg.newCanvasDir || 'ui' : String(input.group);
    if (!allowed.has(group)) {
      return { ok: false, status: 400, error: `group must be one of: ${[...allowed].join(', ')}` };
    }

    const groupAbs = path.join(paths.designRoot, group);
    if (autoName) {
      const base =
        input.fromPrompt == null ? UNTITLED_CANVAS : nameFromPrompt(input.fromPrompt).canvas;
      const worded = input.fromPrompt == null ? base : namesFromPrompt(input.fromPrompt).canvas;
      // A canvas in the trash is not in the folder, so it does not hold its name.
      const existingRels = await allCanvasRels();
      const free = nextFreeCanvasName(
        base,
        (n) =>
          existsSync(path.join(groupAbs, `${n}.tsx`)) ||
          existsSync(path.join(groupAbs, `${n}.meta.json`)) ||
          // S1.23b — a name too close to one already here is taken too.
          findCloseName(path.posix.join(group, `${n}.tsx`), existingRels) !== null
      );
      // the free name may carry a number: the title carries the same one
      v = readCanvasName(worded + free.slice(base.length));
      if (!v.ok || !v.name || !v.componentName) {
        return { ok: false, status: 400, error: v.error ?? 'invalid name' };
      }
    }
    const fileAbs = path.join(groupAbs, `${v.name}.tsx`);
    // Containment backstop, two layers (Phase 22 security review F2). The name
    // regex already forbids traversal, but `group` comes from config
    // (canvasGroups[].path / newCanvasDir), which `normalizeConfig` does NOT
    // validate for `..`. So assert (1) the GROUP resolves inside designRoot —
    // a config-supplied `../../etc` must not relocate the write out of the
    // project — and (2) the file resolves inside that group. Without (1) a
    // poisoned config would be an arbitrary-directory `.tsx` write (latent today
    // because config isn't sync-scoped; closed now so a future config-sync can't
    // re-open it).
    const resolvedDesignRoot = path.resolve(paths.designRoot);
    const resolvedGroup = path.resolve(groupAbs);
    if (
      resolvedGroup !== resolvedDesignRoot &&
      !resolvedGroup.startsWith(`${resolvedDesignRoot}${path.sep}`)
    ) {
      return { ok: false, status: 400, error: 'canvas group resolves outside the design root' };
    }
    if (
      path.resolve(fileAbs) !== path.join(resolvedGroup, `${v.name}.tsx`) ||
      !path.resolve(fileAbs).startsWith(`${resolvedGroup}${path.sep}`)
    ) {
      return { ok: false, status: 400, error: 'resolved path escapes the canvas group' };
    }
    // S1.23b — before the plain "already exists", so a case-only variant says the same words on a
    // case-insensitive volume (where it IS the file) as on a case-sensitive one.
    const closeToCreate = await closeCanvasName(v.name, path.posix.join(group, `${v.name}.tsx`));
    if (closeToCreate) return closeToCreate;
    if (await Bun.file(fileAbs).exists()) {
      return {
        ok: false,
        status: 409,
        error: `A canvas called “${v.title || v.name}” already exists here.`,
      };
    }

    const rel = path.posix.join(group, `${v.name}.tsx`);
    const slug = fileSlug(rel);
    // S10.13 — a system the person asked for counts only when the project holds it (else the default)
    const askedDs = typeof input.designSystem === 'string' ? input.designSystem : '';
    const dsName =
      askedDs && cfg.designSystems?.some((d) => d.name === askedDs)
        ? askedDs
        : cfg.defaultDesignSystem || 'project';
    const platform = 'desktop';
    let tsx: string;
    if (kind === 'video-comp') {
      try {
        tsx = assembleCompSource(v.componentName, assembleClips, {
          fps: Number.isFinite(Number(input.fps)) ? Number(input.fps) : undefined,
          width: Number.isFinite(Number(input.width)) ? Number(input.width) : undefined,
          height: Number.isFinite(Number(input.height)) ? Number(input.height) : undefined,
          allowEmpty: assembleClips.length === 0,
        });
      } catch (err) {
        return {
          ok: false,
          status: 400,
          error: err instanceof Error ? err.message : 'assemble failed',
        };
      }
    } else if (kind === 'blank') {
      tsx = renderBlankCanvas({
        name: v.name,
        componentName: v.componentName,
        dsName,
        platform,
        historyDir: path.posix.join(paths.designRel, '_history', slug),
      });
    } else {
      tsx = renderBriefBoard({
        name: v.name,
        componentName: v.componentName,
        dsName,
        platform,
        seedHint: 'Empty brief canvas',
        historyDir: path.posix.join(paths.designRel, '_history', slug),
      });
    }
    const now = new Date().toISOString();
    const meta =
      kind === 'video-comp'
        ? {
            kind: 'video-comp',
            title: v.title ?? v.name,
            subtitle: 'assembled reel',
            brief: v.name,
            tags: ['video'],
            designSystem: dsName,
            platform,
            created: now,
            last_modified: now,
          }
        : kind === 'blank'
          ? {
              // `canvas`, not a new kind: the index and a v1 peer both know it (V2 S6.1).
              kind: 'canvas',
              title: v.title ?? v.name,
              subtitle: 'blank canvas',
              brief: '',
              designSystem: dsName,
              platform,
              created: now,
              last_modified: now,
            }
          : {
              kind: 'brief-board',
              title: v.title ?? v.name,
              subtitle: 'brief canvas',
              brief: v.name,
              designSystem: dsName,
              platform,
              created: now,
              last_modified: now,
            };
    // said before and after the bytes, like every edit: the history names it, not "changed outside the app"
    ctx.bus.emit('source-writing', { rel, content: tsx, base: '', label: CANVAS_CREATED_LABEL });
    await Bun.write(fileAbs, tsx);
    noteSourceWritten(rel, tsx, CANVAS_CREATED_LABEL);
    await Bun.write(
      path.join(groupAbs, `${v.name}.meta.json`),
      `${JSON.stringify(meta, null, 2)}\n`
    );
    // Phase 30 — same-machine live tree refresh. Other tabs on THIS dev-server
    // re-read the (branch-scoped, on-disk) canvas list so a freshly-created
    // canvas appears without a reload. Cross-machine peers get the new canvas
    // via git "Get latest" — the file travels through git, this event is only a
    // "refresh your list" nudge for online local tabs (loopback inspector WS).
    ctx.bus.emit('canvas-list-update', { action: 'added', rel, slug });
    // The inverse of `canvas-deleted` (see deleteCanvas for why this is its own
    // event). Creating a name the project buried earlier has to lift the
    // tombstone, or every peer would dutifully trash the new canvas for as long
    // as the gravestone lives.
    ctx.bus.emit('canvas-created', { slug });
    // designRel-prefixed path — matches the file-tree `file.path` shape so the
    // client can open it directly after reloadTree().
    return { ok: true, file: path.posix.join(paths.designRel, rel), rel, slug };
  }

  async function duplicateCanvas(
    input: { file?: unknown } & DuplicateCanvasOpts
  ): Promise<CreateCanvasResult> {
    const raw = input?.file;
    if (typeof raw !== 'string' || !raw.trim()) {
      return { ok: false, status: 400, error: 'file is required' };
    }
    let rel = raw.trim();
    try {
      rel = decodeURIComponent(rel);
    } catch {
      /* leave as-is */
    }
    rel = rel.replace(/^\/+/, '');
    const drPrefix = paths.designRel.replace(/^\/+|\/+$/g, '');
    if (rel.startsWith(`${drPrefix}/`)) rel = rel.slice(drPrefix.length + 1);
    if (rel.includes('..') || !/\.tsx$/i.test(rel)) {
      return { ok: false, status: 400, error: 'invalid path' };
    }
    const fileAbs = path.resolve(path.join(paths.designRoot, rel));
    const dirAbs = path.dirname(fileAbs);
    const groups = cfg.canvasGroups.filter(
      (g) => g.label !== 'Design system' && !/^system(\/|$)/.test(g.path)
    );
    const inGroup = groups.some((g) => {
      const gAbs = path.resolve(path.join(paths.designRoot, g.path));
      return dirAbs === gAbs || dirAbs.startsWith(`${gAbs}${path.sep}`);
    });
    if (!inGroup) {
      return {
        ok: false,
        status: 400,
        error: 'only canvases under a managed canvas group can be duplicated',
      };
    }
    if (!(await assertRealpathContained(dirAbs))) {
      return { ok: false, status: 400, error: 'source path escapes the design root via a symlink' };
    }
    if (!(await Bun.file(fileAbs).exists())) {
      return { ok: false, status: 404, error: 'canvas not found' };
    }
    // A canvas made before names were held to the allowed set (S1.23c) may carry an accent or a dash the
    // set no longer takes: its copy is named from the folded base, so duplicating is never refused.
    const srcBase = path.basename(rel).replace(/\.tsx$/i, '');
    const base = foldToAllowedName(srcBase) || UNTITLED_CANVAS;
    const dir = path.posix.dirname(rel) === '.' ? '' : path.posix.dirname(rel);
    // "<name> copy", then "<name> copy 2", … — the first free, valid name (S11.12 Keep both:
    // "<name> this Mac", "<name> this Mac 2", …).
    const word = input.suffix ?? 'copy';
    let name: string | null = null;
    for (let n = 1; n < 100 && !name; n++) {
      const suffix = n === 1 ? ` ${word}` : ` ${word} ${n}`;
      const v = validateCanvasName(`${base.slice(0, 60 - suffix.length)}${suffix}`);
      if (!v.ok || !v.name) return { ok: false, status: 400, error: v.error ?? 'invalid name' };
      const candidate = path.posix.join(dir, `${v.name}.tsx`);
      if (await Bun.file(path.join(paths.designRoot, candidate)).exists()) continue;
      if (await fileForSlug(fileSlug(candidate))) continue;
      // S1.23b — a copy name that shares a sync document with another canvas is taken too.
      if (await closeCanvasName(v.name, candidate)) continue;
      name = v.name;
    }
    if (!name) return { ok: false, status: 409, error: 'too many copies of this canvas' };
    const toRel = path.posix.join(dir, `${name}.tsx`);
    const toAbs = path.join(paths.designRoot, toRel);
    // Keep both writes the version it was handed (the one this Mac held), never a later disk read.
    await Bun.write(
      toAbs,
      typeof input.source === 'string' ? input.source : await Bun.file(fileAbs).arrayBuffer()
    );
    const metaAbs = fileAbs.replace(/\.tsx$/i, '.meta.json');
    if (await Bun.file(metaAbs).exists()) {
      let text = await Bun.file(metaAbs).text();
      try {
        const meta = JSON.parse(text) as Record<string, unknown>;
        const now = new Date().toISOString();
        if (typeof input.title === 'string') meta.title = input.title.slice(0, 120);
        else if (typeof meta.title !== 'string' || meta.title === srcBase) meta.title = name;
        else if (shownTitle(meta.title, srcBase)) meta.title += name.slice(base.length);
        meta.created = now;
        meta.last_modified = now;
        text = `${JSON.stringify(meta, null, 2)}\n`;
      } catch {
        /* an unreadable meta is copied verbatim, like the source */
      }
      await Bun.write(toAbs.replace(/\.tsx$/i, '.meta.json'), text);
    }
    const slug = fileSlug(toRel);
    // The whiteboard layer is slug-keyed at the design root (canvas-artifacts).
    const board = await loadAnnotations(rel);
    if (board !== null) {
      await Bun.write(path.join(paths.designRoot, `${slug}.annotations.json`), board);
    }
    ctx.bus.emit('canvas-list-update', { action: 'added', rel: toRel, slug });
    ctx.bus.emit('canvas-created', { slug });
    return { ok: true, file: path.posix.join(paths.designRel, toRel), rel: toRel, slug };
  }

  // Phase 22 — SOFT-delete a canvas (DELETE /_api/canvas). Same trust boundary as
  // createCanvas: main-origin-only, never the untrusted canvas iframe origin
  // (DDR-054). Destructive, so it MOVES the whole sidecar set to
  // `<designRoot>/_trash/<stamp>__<slug>/` (recoverable locally) instead of a hard
  // rm — pairs with the existing `_history/` + /design:rollback model. Hub
  // propagation of the delete is deliberately out of scope (Phase 26 consent).
  async function deleteCanvas(input: { file?: unknown }): Promise<DeleteCanvasResult> {
    const raw = input?.file;
    if (typeof raw !== 'string' || !raw.trim()) {
      return { ok: false, status: 400, error: 'file is required' };
    }
    let rel = raw.trim();
    try {
      rel = decodeURIComponent(rel);
    } catch {
      /* leave as-is */
    }
    rel = rel.replace(/^\/+/, '');
    const prefix = `${paths.designRel.replace(/^\/+|\/+$/g, '')}/`;
    if (rel.startsWith(prefix)) rel = rel.slice(prefix.length);

    // Only a real `.tsx` canvas, no traversal.
    if (rel.includes('..')) return { ok: false, status: 400, error: 'invalid path' };
    if (
      !/\.tsx$/i.test(rel) &&
      isSupportingFileRel(rel) &&
      (await isRegularFile(path.join(paths.designRoot, rel)))
    ) {
      return deleteSupportingFile(rel);
    }
    if (!/\.tsx$/i.test(rel)) {
      // feature-file-tree-drag-drop-folders (follow-up) — a non-.tsx target is
      // a folder delete (dogfood gap: the tree offered no way to remove a
      // user-created folder at all). deleteFolder does its own validation, so
      // an invalid path still reports the right error from there.
      return deleteFolder(rel);
    }

    const fileAbs = path.join(paths.designRoot, rel);
    const resolvedDesignRoot = path.resolve(paths.designRoot);
    const resolvedFile = path.resolve(fileAbs);
    if (
      resolvedFile !== resolvedDesignRoot &&
      !resolvedFile.startsWith(`${resolvedDesignRoot}${path.sep}`)
    ) {
      return { ok: false, status: 400, error: 'path escapes the design root' };
    }

    // fix/ds-convert-hooks-cli #8 — a Design system canvas (`<system>/design-system.tsx`) whose
    // system is a folder (no head.json — a Restore that sync brought back) goes to the Trash the
    // way Restore puts one there; a converted system's canvas IS the system: Restore is the way.
    if (path.posix.basename(rel) === DS_CANVAS && path.posix.dirname(rel) !== '.') {
      const dsRel = path.posix.dirname(rel);
      const inSystems = cfg.canvasGroups.some(
        (g) =>
          (g.label === 'Design system' || /^system(\/|$)/.test(g.path)) &&
          (dsRel === g.path || dsRel.startsWith(`${g.path.replace(/\/+$/, '')}/`))
      );
      if (inSystems && (await Bun.file(fileAbs).exists())) {
        const t = trashFolderDsCanvas(paths.designRoot, dsRel);
        if (!t) {
          return {
            ok: false,
            status: 409,
            error: `this is the Design system canvas of ${path.posix.basename(dsRel)} — to turn it back into a folder, run \`maude design ds convert ${path.posix.basename(dsRel)} --restore\``,
          };
        }
        const slug = fileSlug(rel);
        ctx.bus.emit('canvas-list-update', { action: 'removed', rel, slug });
        ctx.bus.emit('canvas-deleted', { slug });
        return {
          ok: true,
          rel,
          slug,
          trashed: t.moved.map((f) => path.posix.join(dsRel, f)),
          trashDir: path.relative(paths.repoRoot, path.join(paths.designRoot, t.trash)),
        };
      }
    }

    // Must live under a NON-DS canvas group — never the design system (`system`),
    // never a loose root file (config.json, README). Deleting DS sources is not a
    // canvas operation.
    const deletable = cfg.canvasGroups.filter(
      (g) => g.label !== 'Design system' && !/^system(\/|$)/.test(g.path)
    );
    const inGroup = deletable.some((g) => {
      const gAbs = path.resolve(path.join(paths.designRoot, g.path));
      return resolvedFile.startsWith(`${gAbs}${path.sep}`);
    });
    if (!inGroup) {
      return {
        ok: false,
        status: 400,
        error: 'only canvases under a managed canvas group can be deleted',
      };
    }

    if (!(await Bun.file(fileAbs).exists())) {
      return { ok: false, status: 404, error: 'canvas not found' };
    }

    const slug = fileSlug(rel);
    // Filesystem-safe wall-clock stamp (no `:`) so repeated deletes of the same
    // canvas don't collide in _trash.
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const trashDir = path.join(paths.designRoot, '_trash', `${stamp}__${slug}`);
    await mkdir(trashDir, { recursive: true });

    const trashed: string[] = [];
    const moveIfExists = async (src: string, destName: string) => {
      try {
        await statp(src); // throws if absent (works for files AND dirs)
      } catch {
        return;
      }
      try {
        await rename(src, path.join(trashDir, destName));
        trashed.push(path.relative(paths.designRoot, src));
      } catch {
        /* best-effort — a sidecar that can't move shouldn't abort the delete */
      }
    };

    // Every on-disk artifact this canvas owns — primary, same-basename
    // siblings (.meta.json/.css/.registry.json), and every slug-keyed sidecar
    // (history, canvas-state incl. the DDR-115 view file, comments, the
    // .ydoc.bin cache, annotations, footage EDL). Primary/sibling trash names
    // stay bare basenames (unchanged from before); slug-keyed sidecars flatten
    // their designRoot-relative path with `__` — both match the pre-existing
    // naming exactly, so old trash bundles and any restore tooling stay valid.
    for (const artifact of canvasArtifacts({ rel, paths })) {
      const relToDesignRoot = path.relative(paths.designRoot, artifact.abs);
      const destName =
        artifact.kind === 'slug-keyed'
          ? relToDesignRoot.split(path.sep).join('__')
          : path.basename(artifact.abs);
      await moveIfExists(artifact.abs, destName);
    }

    await Bun.write(
      path.join(trashDir, '_trash-manifest.json'),
      `${JSON.stringify({ canvas: rel, slug, deletedAt: new Date().toISOString(), trashed }, null, 2)}\n`
    );

    // V2-1.1 §5.5 — a trashed canvas drops its pin (a restore does not bring it back).
    try {
      dropPin(paths.designRoot, rel);
    } catch {
      /* best-effort */
    }

    // Phase 30 — live tree refresh for other local tabs (see createCanvas).
    ctx.bus.emit('canvas-list-update', { action: 'removed', rel, slug });
    // A SEPARATE EVENT, DELIBERATELY. `canvas-list-update` is emitted by this
    // API *and* by the filesystem watcher, so its payload can describe a file
    // an agent or a `git checkout` produced — which is why discovery treats it
    // as a nudge and re-derives the truth itself. This one is only ever emitted
    // HERE, from a privileged route the canvas origin cannot reach, so it
    // carries something the watcher's version cannot: the user meant it. Sync
    // needs exactly that, because "gone from this disk" and "deleted from the
    // project" are different claims and only the second may travel.
    ctx.bus.emit('canvas-deleted', { slug });
    return {
      ok: true,
      rel,
      slug,
      trashed,
      trashDir: path.relative(paths.repoRoot, trashDir),
    };
  }

  // feature-file-tree-drag-drop-folders (dogfood follow-up) — delete a whole
  // FOLDER. `relDir` is already designRel-stripped (deleteCanvas's caller did
  // that normalization). Trashes every nested canvas through deleteCanvas
  // itself (same `_trash/<stamp>__<slug>/` bundle shape, so a folder delete
  // is recoverable exactly like a single-canvas delete), then best-effort
  // removes whatever's left (empty subdirs, `.gitkeep` markers).
  // ── Plan T17/L03 — supporting files ──────────────────────────────────────
  // Notes, styles, data, images, media and fonts that live in a canvas folder
  // beside the canvases. They move, rename and delete as themselves. One that a
  // canvas, stylesheet or whiteboard still names is refused with the name of
  // the file that uses it: a moved or deleted asset must never leave a broken
  // image behind silently (L17).
  async function isRegularFile(abs: string): Promise<boolean> {
    try {
      return (await statp(abs)).isFile();
    } catch {
      return false;
    }
  }

  async function supportingFileGuard(
    rel: string
  ): Promise<{ ok: true; abs: string } | { ok: false; status: number; error: string }> {
    if (rel.includes('..') || rel.startsWith('/') || isRuntimeStateRel(rel)) {
      return { ok: false, status: 400, error: 'invalid path' };
    }
    const abs = path.resolve(path.join(paths.designRoot, rel));
    const groups = cfg.canvasGroups.filter(
      (g) => g.label !== 'Design system' && !/^system(\/|$)/.test(g.path)
    );
    const inGroup = groups.some((g) =>
      abs.startsWith(`${path.resolve(path.join(paths.designRoot, g.path))}${path.sep}`)
    );
    if (!inGroup) {
      return {
        ok: false,
        status: 400,
        error: 'only files inside a canvas folder can be changed here',
      };
    }
    if (!(await assertRealpathContained(path.dirname(abs)))) {
      return { ok: false, status: 400, error: 'path escapes the design root via a symlink' };
    }
    if (!(await isRegularFile(abs))) return { ok: false, status: 404, error: 'file not found' };
    return { ok: true, abs };
  }

  /** The first project file (canvas, stylesheet, meta, whiteboard) that names `rel`'s file. */
  async function firstReferenceTo(rel: string): Promise<string | null> {
    const base = path.posix.basename(rel);
    const { readdir, readFile } = await import('node:fs/promises');
    const walk = async (dirAbs: string, depth: number): Promise<string | null> => {
      if (depth > 12) return null;
      let entries: import('node:fs').Dirent[];
      try {
        entries = (await readdir(dirAbs, { withFileTypes: true })).sort((a, b) =>
          a.name < b.name ? -1 : a.name > b.name ? 1 : 0
        );
      } catch {
        return null;
      }
      for (const e of entries) {
        if (e.name.startsWith('_') || e.name.startsWith('.') || e.name === 'node_modules') continue;
        const abs = path.join(dirAbs, e.name);
        if (e.isDirectory()) {
          const hit = await walk(abs, depth + 1);
          if (hit) return hit;
        } else if (/\.(tsx|jsx|css|meta\.json|annotations\.(?:svg|json))$/i.test(e.name)) {
          const other = path.relative(paths.designRoot, abs).split(path.sep).join('/');
          if (other === rel) continue;
          const text = await readFile(abs, 'utf8').catch(() => '');
          if (text.includes(base)) return other;
        }
      }
      return null;
    };
    return walk(paths.designRoot, 0);
  }

  async function moveSupportingFile(
    rel: string,
    toDirRaw: unknown,
    toNameRaw: unknown
  ): Promise<MoveCanvasResult> {
    const g = await supportingFileGuard(rel);
    if (!g.ok) return g;
    const ext = path.posix.extname(rel);
    let base = path.posix.basename(rel);
    if (toNameRaw !== undefined && toNameRaw !== null && toNameRaw !== '') {
      const stem = String(toNameRaw).replace(new RegExp(`${ext.replace('.', '\\.')}$`, 'i'), '');
      const v = validateCanvasName(stem);
      if (!v.ok || !v.name) return { ok: false, status: 400, error: v.error ?? 'invalid name' };
      base = `${v.name}${ext}`;
    }
    const drPrefix = paths.designRel.replace(/^\/+|\/+$/g, '');
    let toDir =
      typeof toDirRaw === 'string'
        ? toDirRaw.trim().replace(/^\/+|\/+$/g, '')
        : path.posix.dirname(rel);
    if (toDir === drPrefix || toDir === '.') toDir = '';
    else if (toDir.startsWith(`${drPrefix}/`)) toDir = toDir.slice(drPrefix.length + 1);
    const toRel = path.posix.join(toDir, base);
    if (toRel === rel)
      return { ok: false, status: 400, error: 'source and destination are the same' };
    const dest = await supportingFileGuard(toRel).then((d) =>
      d.ok
        ? { ok: false as const, status: 409, error: `a file named "${base}" already exists there` }
        : d
    );
    if (!dest.ok && dest.status !== 404) return dest;
    const toAbs = path.resolve(path.join(paths.designRoot, toRel));
    if (!(await isRegularFile(path.join(paths.designRoot, rel))))
      return { ok: false, status: 404, error: 'file not found' };
    const toDirAbs = path.dirname(toAbs);
    try {
      if (!(await statp(toDirAbs)).isDirectory()) throw new Error('not a folder');
    } catch {
      return { ok: false, status: 400, error: 'destination folder does not exist' };
    }
    const user = await firstReferenceTo(rel);
    if (user) {
      return {
        ok: false,
        status: 409,
        error: `${path.posix.basename(rel)} is used by ${user} — change that first`,
      };
    }
    await rename(g.abs, toAbs);
    // A hub's own studio has no watcher to see this rename: announce both
    // ends, or the journal learns of it only from the walk-import belt and a
    // teammate waits minutes for a rename that took a second here.
    announceWritten(rel);
    announceWritten(toRel);
    ctx.bus.emit('canvas-list-update', {
      action: 'moved',
      rel: toRel,
      slug: fileSlug(toRel),
      fromRel: rel,
      fromSlug: fileSlug(rel),
    });
    return {
      ok: true,
      fromRel: rel,
      toRel,
      fromSlug: fileSlug(rel),
      toSlug: fileSlug(toRel),
      moved: [toRel],
    };
  }

  async function deleteSupportingFile(rel: string): Promise<DeleteCanvasResult> {
    const g = await supportingFileGuard(rel);
    if (!g.ok) return g;
    const user = await firstReferenceTo(rel);
    if (user) {
      return {
        ok: false,
        status: 409,
        error: `${path.posix.basename(rel)} is used by ${user} — remove it there first`,
      };
    }
    const slug = fileSlug(rel);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const trashDir = path.join(paths.designRoot, '_trash', `${stamp}__${slug}`);
    await mkdir(trashDir, { recursive: true });
    const trashed = path.join(trashDir, path.posix.basename(rel));
    await rename(g.abs, trashed);
    announceWritten(rel);
    ctx.bus.emit('canvas-list-update', { action: 'removed', rel, slug });
    return {
      ok: true,
      rel,
      slug,
      trashed: [path.relative(paths.repoRoot, trashed)],
      trashDir: path.relative(paths.repoRoot, trashDir),
    };
  }

  async function deleteFolder(relDir: string): Promise<DeleteCanvasResult> {
    if (relDir.includes('..')) return { ok: false, status: 400, error: 'invalid path' };
    const dirAbs = path.join(paths.designRoot, relDir);
    const resolvedDesignRoot = path.resolve(paths.designRoot);
    const resolvedDir = path.resolve(dirAbs);
    if (
      resolvedDir !== resolvedDesignRoot &&
      !resolvedDir.startsWith(`${resolvedDesignRoot}${path.sep}`)
    ) {
      return { ok: false, status: 400, error: 'path escapes the design root' };
    }
    try {
      const st = await statp(dirAbs);
      if (!st.isDirectory()) {
        return { ok: false, status: 400, error: 'only .tsx canvases or folders can be deleted' };
      }
    } catch {
      return { ok: false, status: 404, error: 'folder not found' };
    }

    const deletable = cfg.canvasGroups.filter(
      (g) => g.label !== 'Design system' && !/^system(\/|$)/.test(g.path)
    );
    const inGroup = deletable.some((g) => {
      const gAbs = path.resolve(path.join(paths.designRoot, g.path));
      return resolvedDir === gAbs || resolvedDir.startsWith(`${gAbs}${path.sep}`);
    });
    if (!inGroup) {
      return {
        ok: false,
        status: 400,
        error: 'only folders under a managed canvas group can be deleted',
      };
    }
    if (deletable.some((g) => path.resolve(path.join(paths.designRoot, g.path)) === resolvedDir)) {
      return { ok: false, status: 400, error: 'cannot delete a canvas group root' };
    }
    if (!(await assertRealpathContained(resolvedDir))) {
      return { ok: false, status: 400, error: 'path escapes the design root via a symlink' };
    }

    const drPrefix = paths.designRel.replace(/^\/+|\/+$/g, '');
    const dirRelPosix = path.posix.join(paths.designRel, relDir);
    const found = (await findHtmlFiles(dirAbs, dirRelPosix)).filter((p) => /\.tsx$/i.test(p));
    const MAX_BATCH = 50;
    if (found.length > MAX_BATCH) {
      return {
        ok: false,
        status: 400,
        error: `folder has ${found.length} canvases — the batch delete cap is ${MAX_BATCH}; delete a smaller subset`,
      };
    }
    const canvasRels = found.map((p) =>
      p.startsWith(`${drPrefix}/`) ? p.slice(drPrefix.length + 1) : p
    );

    // ONE project action for the whole folder (accepted-revisions mode): the
    // hub deletes every canvas under it and the folder entry together, so a
    // peer never sees half a folder, and history shows one step.
    const folderAction = await hooks.proposeFolder?.({
      op: 'dir.delete',
      path: relDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''),
    });
    if (folderAction?.status === 'rejected') {
      return {
        ok: false,
        status: 409,
        error: `the project did not accept deleting this folder (${folderAction.code ?? 'rejected'})`,
      };
    }

    const trashed: string[] = [];
    let lastTrashDir = '';
    for (const r of canvasRels) {
      const result = await deleteCanvas({ file: r });
      if (result.ok) {
        trashed.push(...result.trashed);
        lastTrashDir = result.trashDir;
      }
      // best-effort — a canvas that fails to trash shouldn't abort the whole
      // folder delete; the final rm below still clears whatever's left.
    }

    try {
      await rm(dirAbs, { recursive: true, force: true });
    } catch {
      /* best-effort — a leftover empty dir isn't worth failing the op over */
    }

    ctx.bus.emit('canvas-list-update', { action: 'removed-folder', dir: dirRelPosix });
    return { ok: true, rel: relDir, slug: '', trashed, trashDir: lastTrashDir };
  }

  // feature-file-tree-drag-drop-folders (security review finding) — the
  // string-based `resolvedX.startsWith(designRoot)` containment check (used
  // throughout this file, inherited from createCanvas's original pattern)
  // does NOT follow symlinks: `path.resolve()` normalizes `..` segments but
  // never dereferences a symlink. A symlink planted INSIDE a canvas group —
  // via a malicious git peer, a hub-synced project, or just an accident —
  // pointing outside designRoot would pass every existing containment check
  // while `rename()`/`mkdir()` follow it at the OS level, writing (or
  // reading) outside the project entirely. Verified exploitable against
  // moveCanvas pre-fix: a canvas moved "into" a symlinked destination folder
  // landed on disk outside designRoot. Walks up to the deepest EXISTING
  // ancestor (a not-yet-created leaf is safe by construction — mkdir cannot
  // traverse a symlink that doesn't exist yet) and verifies ITS realpath
  // stays inside designRoot's OWN realpath — resolving BOTH sides matters:
  // on macOS `$TMPDIR` (and every sandbox test using it) sits under
  // `/var/folders/...`, itself a symlink to `/private/var/folders/...`, so
  // comparing a realpath'd candidate against a merely `path.resolve()`d root
  // false-positives on every path in a temp-dir sandbox (caught by this
  // function's own test coverage). Same symlink gap likely pre-exists in
  // createCanvas/deleteCanvas's original containment checks — out of scope
  // for this feature to fix retroactively, flagged in DDR-198 as a follow-up.
  async function realpathOfDeepestExisting(targetAbs: string): Promise<string | null> {
    let probe = targetAbs;
    for (;;) {
      try {
        return path.resolve(await realpath(probe));
      } catch {
        const parent = path.dirname(probe);
        if (parent === probe) return null; // walked to the filesystem root, found nothing
        probe = parent;
      }
    }
  }

  async function assertRealpathContained(targetAbs: string): Promise<boolean> {
    const realRoot = await realpathOfDeepestExisting(path.resolve(paths.designRoot));
    const realTarget = await realpathOfDeepestExisting(targetAbs);
    if (realRoot === null || realTarget === null) return false;
    return realTarget === realRoot || realTarget.startsWith(`${realRoot}${path.sep}`);
  }

  /**
   * Re-root a moved canvas's relative imports for its new folder depth
   * (issue #114). `fromDir` / `toDir` are POSIX, design-root-relative.
   *
   * Runs AFTER the rename, on the file at its destination. Best-effort by
   * design: the move has already committed, and failing it here would leave a
   * half-moved tree — strictly worse than the un-rewritten imports that were
   * the status quo. A no-op rewrite writes nothing.
   */
  async function rewriteCanvasImports(
    abs: string,
    fromDir: string,
    toDir: string,
    relocate?: (target: string) => string | null
  ): Promise<void> {
    if (fromDir === toDir && !relocate) return;
    try {
      // NEVER DEREFERENCE A SYMLINK HERE. The move's containment checks cover
      // the source *directory* (`assertRealpathContained(path.dirname(...))`)
      // and the destination, but never the source FILE — which was inert while
      // the move was a bare `rename()`, because renaming a symlink moves the
      // LINK and no out-of-root byte is ever touched. This function is the
      // first code on the path that reads and writes the file's contents, so
      // without this guard a planted `ui/evil.tsx -> /elsewhere/secrets.ts`
      // would turn an ordinary drag-and-drop into an out-of-root read AND an
      // out-of-root write. `lstat` does not follow; a link is skipped, not
      // repaired — its target is not ours to rewrite.
      const st = await lstat(abs);
      if (!st.isFile()) return;
      const source = await readFile(abs, 'utf8');
      const next = rewriteRelativeImports(source, fromDir, toDir, relocate);
      // atomicWrite, not `writeFile` — this lands on a `.tsx` the fs-mirror is
      // watching, so a truncate-then-write can surface a partial-content watch
      // event (the exact hazard atomic-write.ts was built for), and a crash
      // mid-write would leave a truncated canvas.
      if (next !== source) atomicWrite(abs, next);
    } catch (err) {
      console.warn(
        `[move] could not rewrite relative imports in ${abs}: ${(err as Error).message}`
      );
    }
  }

  // feature-file-tree-drag-drop-folders (Task 3) — move/rename a canvas + its
  // full artifact set (POST /_api/fs-move). Same main-origin-only trust
  // boundary as createCanvas/deleteCanvas (DDR-054): never reachable from the
  // untrusted canvas iframe. NOT atomic across artifacts — a crash mid-loop
  // leaves a partial state; the primary `.tsx` moves FIRST (so the tree is
  // never wrong about where the canvas lives) and every relocation is logged
  // to `_history/<toSlug>/_move.json` for forensic recovery. See the DDR
  // (Task 14) for the accepted-limitation writeup.
  /** Write the name a person gave a canvas into its meta `title`; false when that is its title already. */
  async function retitleCanvas(rel: string, title: string): Promise<boolean> {
    const file = path.posix.join(paths.designRel, rel);
    const metaAbs = canvasMetaPath(file);
    if (!metaAbs) return false;
    let baseText: string | null = null;
    let meta: Record<string, unknown> = {};
    try {
      baseText = await Bun.file(metaAbs).text();
      meta = JSON.parse(baseText) as Record<string, unknown>;
    } catch {
      if (baseText !== null) return false; // unreadable: not ours to rewrite
    }
    const base = path.basename(rel).replace(/\.tsx$/i, '');
    if ((shownTitle(meta.title, base) ?? base) === title) return false;
    // A plain name needs no sidecar of its own: the file says it.
    if (baseText === null && title === base) return false;
    return writeCanvasMetaText(file, `${JSON.stringify({ ...meta, title }, null, 2)}\n`, baseText);
  }

  async function moveCanvas(input: {
    file?: unknown;
    toDir?: unknown;
    toName?: unknown;
  }): Promise<MoveCanvasResult> {
    const raw = input?.file;
    if (typeof raw !== 'string' || !raw.trim()) {
      return { ok: false, status: 400, error: 'file is required' };
    }
    let rel = raw.trim();
    try {
      rel = decodeURIComponent(rel);
    } catch {
      /* leave as-is */
    }
    rel = rel.replace(/^\/+/, '');
    const drPrefix = paths.designRel.replace(/^\/+|\/+$/g, '');
    if (rel.startsWith(`${drPrefix}/`)) rel = rel.slice(drPrefix.length + 1);
    if (rel.includes('..')) return { ok: false, status: 400, error: 'invalid path' };
    if (!/\.tsx$/i.test(rel)) {
      // Plan T17/L03 — a supporting file (notes, styles, images, media in a
      // canvas folder) moves or renames as itself, never as a "folder".
      if (isSupportingFileRel(rel) && (await isRegularFile(path.join(paths.designRoot, rel)))) {
        return moveSupportingFile(rel, input?.toDir, input?.toName);
      }
      // feature-file-tree-drag-drop-folders (Task 11) — a non-.tsx source is a
      // folder move (dragging a folder onto a folder). moveFolder does its own
      // existence + containment validation, so an invalid path still reports
      // the right error from there.
      return moveFolder(rel, input?.toDir, input?.toName);
    }

    // A rename is a move in place under a new name (`toName`, same allowlist as
    // a new canvas's name); `toDir` defaults to the canvas's own folder then.
    let newBase: string | null = null;
    let newTitle: string | null = null;
    if (input?.toName !== undefined && input.toName !== null && input.toName !== '') {
      const v = readCanvasName(input.toName);
      if (!v.ok || !v.name) return { ok: false, status: 400, error: v.error ?? 'invalid name' };
      newBase = `${v.name}.tsx`;
      newTitle = v.title ?? v.name;
    }
    const toDirInput =
      typeof input?.toDir === 'string'
        ? input.toDir
        : newBase
          ? path.posix.dirname(rel) === '.'
            ? ''
            : path.posix.dirname(rel)
          : null;
    if (typeof toDirInput !== 'string') {
      return { ok: false, status: 400, error: 'toDir is required' };
    }
    let toDir = toDirInput.trim().replace(/^\/+|\/+$/g, '');
    try {
      toDir = decodeURIComponent(toDir);
    } catch {
      /* leave as-is */
    }
    if (toDir === drPrefix) toDir = '';
    else if (toDir.startsWith(`${drPrefix}/`)) toDir = toDir.slice(drPrefix.length + 1);
    if (toDir.includes('..')) return { ok: false, status: 400, error: 'invalid destination' };

    const fileAbs = path.join(paths.designRoot, rel);
    const resolvedDesignRoot = path.resolve(paths.designRoot);
    const resolvedFile = path.resolve(fileAbs);
    if (
      resolvedFile !== resolvedDesignRoot &&
      !resolvedFile.startsWith(`${resolvedDesignRoot}${path.sep}`)
    ) {
      return { ok: false, status: 400, error: 'source path escapes the design root' };
    }

    // Two-layer containment + non-DS group membership, for BOTH source and
    // destination — the exact predicate deleteCanvas uses for the source.
    const deletable = cfg.canvasGroups.filter(
      (g) => g.label !== 'Design system' && !/^system(\/|$)/.test(g.path)
    );
    const withinAGroup = (abs: string) =>
      deletable.some((g) => {
        const gAbs = path.resolve(path.join(paths.designRoot, g.path));
        return abs === gAbs || abs.startsWith(`${gAbs}${path.sep}`);
      });
    if (!withinAGroup(path.dirname(resolvedFile))) {
      return {
        ok: false,
        status: 400,
        error: 'only canvases under a managed canvas group can be moved',
      };
    }
    if (!(await assertRealpathContained(path.dirname(resolvedFile)))) {
      return { ok: false, status: 400, error: 'source path escapes the design root via a symlink' };
    }

    const toDirAbs = path.join(paths.designRoot, toDir);
    const resolvedToDir = path.resolve(toDirAbs);
    if (
      resolvedToDir !== resolvedDesignRoot &&
      !resolvedToDir.startsWith(`${resolvedDesignRoot}${path.sep}`)
    ) {
      return { ok: false, status: 400, error: 'destination resolves outside the design root' };
    }
    if (!withinAGroup(resolvedToDir)) {
      return {
        ok: false,
        status: 400,
        error: 'destination must be inside a managed canvas group',
      };
    }
    if (!(await assertRealpathContained(resolvedToDir))) {
      return {
        ok: false,
        status: 400,
        error: 'destination resolves outside the design root via a symlink',
      };
    }

    if (!(await Bun.file(fileAbs).exists())) {
      return { ok: false, status: 404, error: 'canvas not found' };
    }

    const base = newBase ?? path.basename(rel);
    const toRel = path.posix.join(toDir, base);
    if (path.posix.normalize(toRel) === path.posix.normalize(rel)) {
      // "Uvod" → "Úvod": the same file, another title.
      if (newTitle && (await retitleCanvas(rel, newTitle))) {
        const slug = fileSlug(rel);
        ctx.bus.emit('canvas-list-update', { action: 'retitled', rel, slug });
        return { ok: true, fromRel: rel, toRel: rel, fromSlug: slug, toSlug: slug, moved: [] };
      }
      return { ok: false, status: 400, error: 'source and destination are the same' };
    }
    const toAbs = path.join(paths.designRoot, toRel);
    // S1.23b — a rename onto ITSELF with a case change is the same file on a case-insensitive
    // volume: it "exists", and is not a collision. Anything else already at the target is.
    if ((await Bun.file(toAbs).exists()) && !(await isSameEntry(fileAbs, toAbs))) {
      return {
        ok: false,
        status: 409,
        error: `a canvas named "${base.replace(/\.tsx$/i, '')}" already exists in ${toDir || '.'}`,
      };
    }

    const fromSlug = fileSlug(rel);
    const toSlug = fileSlug(toRel);

    // Slug-collision guard (security review finding) — canvasSlugFromRel's
    // `/`→`-` flattening is not injective: "ui/a-b.tsx" and "ui/a/b.tsx" both
    // hash to "ui-a-b". Without this check, moving a canvas into a directory
    // that happens to collide with another canvas's slug would silently
    // clobber that OTHER canvas's history/comments/annotations/camera the
    // moment the primary rename lands (the "primary moves first" ordering
    // that makes a crash mid-move recoverable also means the file path check
    // above — which only looks at the DESTINATION FILE PATH, not the slug —
    // is not sufficient on its own). Reuses the same authoritative
    // slug→file resolver `fileForSlug` uses for comment routing (DDR-064).
    const slugCollision = await fileForSlug(toSlug);
    if (slugCollision) {
      let collisionRel = slugCollision;
      if (collisionRel.startsWith(`${drPrefix}/`))
        collisionRel = collisionRel.slice(drPrefix.length + 1);
      if (collisionRel !== rel) {
        return {
          ok: false,
          status: 409,
          error: `moving here would collide with "${collisionRel}"'s slug ("${toSlug}") — rename one of them first`,
        };
      }
    }
    // S1.23b — the exact slug is the case above; this is the SYNC key, which flattens further (an
    // em dash and a hyphen are one document on the wire). The canvas itself is not a collision.
    const closeTo = await closeCanvasName(base.replace(/\.tsx$/i, ''), toRel, (r) => r === rel);
    if (closeTo) return closeTo;

    // Collab guard — a pinned room (shared-doc hub provider attached, DDR-064)
    // must not have its file renamed out from under it. The old behaviour was
    // to REFUSE, which on a cell meant moving was impossible outright: cell
    // pairing pins every canvas, so a guard written for a rare local state
    // fired on 100% of cloud moves. Now the move COORDINATES: the sync runtime
    // stamps the document retired-to-the-new-path (the move protocol, codec
    // stampMovedTo) and detaches — after which the rename is exactly as safe
    // as on an unpinned desktop. The refusal remains only for the case where
    // no runtime can do that, because then the pin really is unownable here.
    if (hooks.isRoomPinned?.(fromSlug)) {
      const retired = (await hooks.retireCanvasForMove?.(fromSlug, toRel)) ?? false;
      if (!retired) {
        return {
          ok: false,
          status: 409,
          error: 'canvas has a live shared session — cannot move while pinned to the hub',
        };
      }
    } else {
      // An unpinned canvas may still have a live synced document (the desktop
      // agent lane pins nothing) — retire it too, or the old document lives on
      // and re-materialises the canvas at its old path on every machine.
      await hooks.retireCanvasForMove?.(fromSlug, toRel);
    }
    await hooks.flushAndDropRoom?.(fromSlug);

    // Primary `.tsx` moves FIRST — abort the whole op if this fails so the
    // tree is never wrong about where the canvas lives.
    await mkdir(toDirAbs, { recursive: true });
    // Said BEFORE the rename: the local history must not read the old path vanishing as a delete (a
    // Trash row for a rename) while the sidecars below are still moving; `moved` follows when all is done.
    ctx.bus.emit('canvas-move-begin', { rel: toRel, fromRel: rel });
    try {
      await rename(fileAbs, toAbs);
    } catch (err) {
      return { ok: false, status: 500, error: err instanceof Error ? err.message : 'move failed' };
    }

    // The canvas is at a new depth now, so its relative specifiers point at the
    // wrong place (issue #114). Bytes used to move without them, and the canvas
    // 500s on the next build with `Could not resolve`. Best-effort: the move
    // itself already succeeded, and a rewrite failure must not leave the tree
    // half-moved — it leaves a build error the user can fix by hand, which is
    // exactly where they were before this existed.
    // issue #153 — the canvas's own files travel with it (`<name>.css` → `<new>.css`), so a specifier that named
    // one must name where it went, in a same-folder rename too; the rest re-root for the new depth.
    const travelling = new Map<string, string>();
    for (const artifact of canvasArtifacts({ rel, paths })) {
      if (artifact.kind === 'primary' || artifact.carryOnMove === false) continue;
      const dest = relocatedName(artifact, rel, toRel, paths);
      if (path.resolve(dest) === path.resolve(artifact.abs)) continue;
      const posix = (abs: string) => path.relative(paths.designRoot, abs).split(path.sep).join('/');
      travelling.set(posix(artifact.abs), posix(dest));
    }
    await rewriteCanvasImports(
      toAbs,
      path.posix.dirname(rel),
      path.posix.dirname(toRel),
      (target) => travelling.get(target) ?? null
    );

    const moved: string[] = [path.relative(paths.repoRoot, toAbs)];
    for (const artifact of canvasArtifacts({ rel, paths })) {
      if (artifact.kind === 'primary') continue; // already moved above
      if (artifact.carryOnMove === false) {
        // The old slug's CRDT cache — carrying it would hand the new document
        // the retirement stamp we just wrote. Drop it; the canvas is on disk.
        // A FILE, not a tree: `recursive` would turn a future slug regression
        // into a directory delete, and this path is only ever one cache file.
        await rm(artifact.abs, { force: true }).catch((err) => {
          console.warn(`[move] could not drop the stale doc cache: ${(err as Error).message}`);
        });
        continue;
      }
      const dest = relocatedName(artifact, rel, toRel, paths);
      if (path.resolve(dest) === path.resolve(artifact.abs)) continue;
      try {
        await statp(artifact.abs); // throws if absent — best-effort, most sidecars won't exist
      } catch {
        continue;
      }
      try {
        await mkdir(path.dirname(dest), { recursive: true });
        await rename(artifact.abs, dest);
        moved.push(path.relative(paths.repoRoot, dest));
      } catch {
        /* best-effort — a sidecar that can't relocate shouldn't abort the move */
      }
    }

    // Re-key the `_locator.json` entry (the DIVERGENT slug shape) under its
    // own per-path mutex.
    const locatorAbs = path.join(paths.designRoot, '_locator.json');
    const fromKey = locatorKeyFor(rel);
    const toKey = locatorKeyFor(toRel);
    try {
      const map = await readLocator(locatorAbs, fromKey);
      if (map) {
        await writeLocator(locatorAbs, toKey, map);
        await clearLocatorSlug(locatorAbs, fromKey);
      }
    } catch {
      /* best-effort — a stale locator entry re-derives on next transpile */
    }

    // V2-3.3 — its pin and "last opened" (`_canvas-state/_pins.json`, `_recent.json`) follow it.
    try {
      rekeyUserState(paths.designRoot, [[rel, toRel]]);
    } catch {
      /* best-effort — a lost pin is not worth failing a move that already happened */
    }

    // Retarget `_active.json` (active canvas / open tabs / selection) if this
    // canvas was referenced anywhere in it.
    const fromFile = path.posix.join(paths.designRel, rel);
    const toFile = path.posix.join(paths.designRel, toRel);
    hooks.retargetActive?.(fromFile, toFile);

    // Forensic log for the non-atomic move — see the doc comment above.
    try {
      const toHistoryDir = path.join(paths.historyDir, toSlug);
      await mkdir(toHistoryDir, { recursive: true });
      await Bun.write(
        path.join(toHistoryDir, '_move.json'),
        `${JSON.stringify(
          { fromRel: rel, toRel, fromSlug, toSlug, moved, movedAt: new Date().toISOString() },
          null,
          2
        )}\n`
      );
    } catch {
      /* forensic log only — never block the move on it */
    }

    if (newTitle) await retitleCanvas(toRel, newTitle);

    ctx.bus.emit('canvas-list-update', {
      action: 'moved',
      rel: toRel,
      slug: toSlug,
      fromRel: rel,
      fromSlug,
    });

    return { ok: true, fromRel: rel, toRel, fromSlug, toSlug, moved };
  }

  // feature-file-tree-drag-drop-folders (Task 11) — move a whole FOLDER
  // (dragging a folder onto a folder). `relDir` is already designRel-stripped
  // (moveCanvas's caller did that normalization). One native directory
  // `rename()` relocates the primary `.tsx` + same-dir siblings for EVERY
  // nested canvas at once (they live inside the moved directory); only the
  // slug-keyed sidecars (flat dirs like `_history/<slug>/`, not nested by
  // folder structure) need their own per-canvas relocation afterward.
  async function moveFolder(
    relDir: string,
    toDirRaw: unknown,
    toNameRaw?: unknown
  ): Promise<MoveCanvasResult> {
    if (relDir.includes('..')) return { ok: false, status: 400, error: 'invalid path' };
    const dirAbs = path.join(paths.designRoot, relDir);
    const resolvedDesignRoot = path.resolve(paths.designRoot);
    const resolvedDir = path.resolve(dirAbs);
    if (
      resolvedDir !== resolvedDesignRoot &&
      !resolvedDir.startsWith(`${resolvedDesignRoot}${path.sep}`)
    ) {
      return { ok: false, status: 400, error: 'source path escapes the design root' };
    }
    try {
      const st = await statp(dirAbs);
      if (!st.isDirectory()) {
        return { ok: false, status: 400, error: 'only .tsx canvases or folders can be moved' };
      }
    } catch {
      return { ok: false, status: 404, error: 'folder not found' };
    }

    const deletable = cfg.canvasGroups.filter(
      (g) => g.label !== 'Design system' && !/^system(\/|$)/.test(g.path)
    );
    const withinAGroup = (abs: string) =>
      deletable.some((g) => {
        const gAbs = path.resolve(path.join(paths.designRoot, g.path));
        return abs === gAbs || abs.startsWith(`${gAbs}${path.sep}`);
      });
    if (!withinAGroup(resolvedDir)) {
      return { ok: false, status: 400, error: FOLDER_WORDS.notHere };
    }
    if (deletable.some((g) => path.resolve(path.join(paths.designRoot, g.path)) === resolvedDir)) {
      return { ok: false, status: 400, error: FOLDER_WORDS.groupRoot };
    }
    if (!(await assertRealpathContained(resolvedDir))) {
      return { ok: false, status: 400, error: 'source path escapes the design root via a symlink' };
    }

    const drPrefix = paths.designRel.replace(/^\/+|\/+$/g, '');
    let toDir = typeof toDirRaw === 'string' ? toDirRaw.trim().replace(/^\/+|\/+$/g, '') : '';
    try {
      toDir = decodeURIComponent(toDir);
    } catch {
      /* leave as-is */
    }
    if (toDir === drPrefix) toDir = '';
    else if (toDir.startsWith(`${drPrefix}/`)) toDir = toDir.slice(drPrefix.length + 1);
    if (toDir.includes('..')) return { ok: false, status: 400, error: 'invalid destination' };

    const toDirAbs = path.join(paths.designRoot, toDir);
    const resolvedToDir = path.resolve(toDirAbs);
    if (
      resolvedToDir !== resolvedDesignRoot &&
      !resolvedToDir.startsWith(`${resolvedDesignRoot}${path.sep}`)
    ) {
      return { ok: false, status: 400, error: 'destination resolves outside the design root' };
    }
    if (!withinAGroup(resolvedToDir)) {
      return { ok: false, status: 400, error: FOLDER_WORDS.notHere };
    }
    if (!(await assertRealpathContained(resolvedToDir))) {
      return {
        ok: false,
        status: 400,
        error: 'destination resolves outside the design root via a symlink',
      };
    }
    // Refuse a move into itself or a descendant of itself.
    if (resolvedToDir === resolvedDir || resolvedToDir.startsWith(`${resolvedDir}${path.sep}`)) {
      return { ok: false, status: 400, error: FOLDER_WORDS.intoItself };
    }

    // A RENAME is a move to a new name in the same (or another) parent — one
    // manifest action (dir.move), the same as any folder move (plan T17).
    let base = path.basename(relDir);
    if (toNameRaw !== undefined && toNameRaw !== null && toNameRaw !== '') {
      const v = validateFolderName(toNameRaw);
      if (!v.ok || !v.name) return { ok: false, status: 400, error: v.error ?? 'invalid name' };
      base = v.name;
    }
    const toRelDir = path.posix.join(toDir, base);
    if (path.posix.normalize(toRelDir) === path.posix.normalize(relDir)) {
      return { ok: false, status: 400, error: 'source and destination are the same' };
    }
    const toDirFinalAbs = path.join(paths.designRoot, toRelDir);
    // S1.23b — a folder renamed onto ITSELF with a case change is the same folder on a
    // case-insensitive volume; a sibling that shares a sync key with the new name is a collision.
    const caseOnlyFolder = await isSameEntry(dirAbs, toDirFinalAbs);
    if (!caseOnlyFolder) {
      const closeFolder = await closeFolderName(base, toDir, relDir);
      if (closeFolder) return closeFolder;
      try {
        await statp(toDirFinalAbs);
        return { ok: false, status: 409, error: FOLDER_WORDS.taken(base) };
      } catch {
        /* good — doesn't exist yet */
      }
    }

    // Enumerate every .tsx canvas under this folder (recursive) BEFORE the
    // rename, so each one's from/to rel is computed against the OLD tree
    // shape. `.html` legacy canvases are out of scope, same as moveCanvas.
    const dirRelPosix = path.posix.join(paths.designRel, relDir);
    const found = (await findHtmlFiles(dirAbs, dirRelPosix)).filter((p) => /\.tsx$/i.test(p));
    const MAX_BATCH = 50;
    if (found.length > MAX_BATCH) {
      return {
        ok: false,
        status: 400,
        error: FOLDER_WORDS.tooMany(path.basename(relDir), found.length, MAX_BATCH),
      };
    }
    const canvasRels = found.map((p) =>
      p.startsWith(`${drPrefix}/`) ? p.slice(drPrefix.length + 1) : p
    );

    // Slug-collision guard, per nested canvas — same rationale as
    // moveCanvas's (canvasSlugFromRel's `/`→`-` flattening is not injective).
    // Excludes collisions AMONG the batch itself (those canvases are moving
    // together, not being clobbered by an outsider) but refuses if any
    // destination slug already belongs to a canvas OUTSIDE this move.
    const batchRelSet = new Set(canvasRels);
    for (const r of canvasRels) {
      const toRel = toRelDir + r.slice(relDir.length);
      const toSlug = fileSlug(toRel);
      const collision = await fileForSlug(toSlug);
      if (collision) {
        let collisionRel = collision;
        if (collisionRel.startsWith(`${drPrefix}/`))
          collisionRel = collisionRel.slice(drPrefix.length + 1);
        if (!batchRelSet.has(collisionRel)) {
          return {
            ok: false,
            status: 409,
            error: `moving "${path.basename(r)}" would collide with "${collisionRel}"'s slug ("${toSlug}") — rename one of them first`,
          };
        }
      }
      // S1.23b — the SYNC key, which flattens further than the exact slug above.
      const closeNested = await closeCanvasName(
        path.posix.basename(toRel).replace(/\.tsx$/i, ''),
        toRel,
        (o) => batchRelSet.has(o)
      );
      if (closeNested) return closeNested;
    }

    // ONE project action for the whole folder (accepted-revisions mode) —
    // canvases, empty sub-folders and all. The per-canvas retire below then
    // only lets go locally; it proposes nothing of its own.
    const folderMove = await hooks.proposeFolder?.({
      op: 'dir.move',
      from: relDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''),
      to: toRelDir,
    });
    if (folderMove?.status === 'rejected') {
      console.warn(`[fs-move] the project refused dir.move (${folderMove.code ?? 'rejected'})`);
      return { ok: false, status: 409, error: FOLDER_WORDS.refused };
    }

    // Collab guard for every canvas found, BEFORE any disk mutation. Same
    // coordinated retire as moveCanvas — refuse only when a pinned room could
    // not be retired, and retire even unpinned synced documents so none of
    // them lives on to resurrect its canvas at the old path.
    for (const r of canvasRels) {
      const slug = fileSlug(r);
      const toRel = toRelDir + r.slice(relDir.length);
      const retired = (await hooks.retireCanvasForMove?.(slug, toRel)) ?? false;
      if (!retired && hooks.isRoomPinned?.(slug)) {
        return {
          ok: false,
          status: 409,
          error: FOLDER_WORDS.live(path.basename(r).replace(/\.tsx$/i, '')),
        };
      }
    }
    for (const r of canvasRels) {
      await hooks.flushAndDropRoom?.(fileSlug(r));
    }

    await mkdir(toDirAbs, { recursive: true });
    // OUR OWN ACTION MAY ALREADY BE ON THIS DISK. The destination did not exist
    // when this move was checked; the project accepted the move since, and its
    // announcement can reach this machine's sync before the answer reaches this
    // request — which materializes the destination folders (each with its
    // `.gitkeep`). Renaming onto that non-empty placeholder failed (ENOTEMPTY),
    // leaving the old folder in this person's tree while every teammate had
    // the move (plan T31/L02). A destination holding nothing but placeholders
    // is that projection; it is replaced, never merged into.
    // (Never when this IS the source — a case-only rename — or the source would be removed.)
    if (!caseOnlyFolder && (await onlyFolderPlaceholders(toDirFinalAbs))) {
      await rm(toDirFinalAbs, { recursive: true, force: true });
    }
    try {
      await rename(dirAbs, toDirFinalAbs);
    } catch (err) {
      return { ok: false, status: 500, error: err instanceof Error ? err.message : 'move failed' };
    }

    // The FOLDER moved: say so once, here, whether or not a canvas lives inside. The per-canvas
    // `moved` announcements below are no stand-in — an EMPTY folder has none, and the tree (served
    // from the index cache) reloads the moment this write answers, ahead of the file watcher. The
    // same shape as `mkdir` / `removed-folder`: no `rel`, so the canvas-list watchers ignore it.
    ctx.bus.emit('canvas-list-update', {
      action: 'moved-folder',
      dir: toRelDir,
      fromDir: relDir,
    });

    const moved: string[] = [path.relative(paths.repoRoot, toDirFinalAbs)];
    const locatorAbs = path.join(paths.designRoot, '_locator.json');
    for (const fromRel of canvasRels) {
      const toRel = toRelDir + fromRel.slice(relDir.length);
      const fromSlug = fileSlug(fromRel);
      const toSlug = fileSlug(toRel);
      // Same depth change as moveCanvas, once per nested canvas (issue #114).
      // A folder move relocates every canvas inside it by the same delta, but
      // each one's own dir differs, so the rewrite is per file, not per folder.
      // a sibling inside the moved folder moved with it (issue #153): point at its new place, don't re-root back
      await rewriteCanvasImports(
        path.join(paths.designRoot, toRel),
        path.posix.dirname(fromRel),
        path.posix.dirname(toRel),
        (target) =>
          target === relDir.replace(/\/+$/, '') ||
          target.startsWith(`${relDir.replace(/\/+$/, '')}/`)
            ? path.posix.join(toRelDir, target.slice(relDir.replace(/\/+$/, '').length))
            : null
      );
      for (const artifact of canvasArtifacts({ rel: fromRel, paths })) {
        if (artifact.kind !== 'slug-keyed') continue; // primary/siblings already moved with the dir
        if (artifact.carryOnMove === false) {
          // The old slug's CRDT cache, stamped "moved away" — the same drop as
          // moveCanvas; carried, the new document opens retired.
          await rm(artifact.abs, { force: true }).catch((err) => {
            console.warn(`[move] could not drop the stale doc cache: ${(err as Error).message}`);
          });
          continue;
        }
        const dest = relocatedName(artifact, fromRel, toRel, paths);
        if (path.resolve(dest) === path.resolve(artifact.abs)) continue;
        try {
          await statp(artifact.abs);
        } catch {
          continue;
        }
        try {
          await mkdir(path.dirname(dest), { recursive: true });
          await rename(artifact.abs, dest);
          moved.push(path.relative(paths.repoRoot, dest));
        } catch {
          /* best-effort */
        }
      }
      const fromKey = locatorKeyFor(fromRel);
      const toKey = locatorKeyFor(toRel);
      try {
        const map = await readLocator(locatorAbs, fromKey);
        if (map) {
          await writeLocator(locatorAbs, toKey, map);
          await clearLocatorSlug(locatorAbs, fromKey);
        }
      } catch {
        /* best-effort */
      }
      const fromFile = path.posix.join(paths.designRel, fromRel);
      const toFile = path.posix.join(paths.designRel, toRel);
      hooks.retargetActive?.(fromFile, toFile);
      try {
        const toHistoryDir = path.join(paths.historyDir, toSlug);
        await mkdir(toHistoryDir, { recursive: true });
        await Bun.write(
          path.join(toHistoryDir, '_move.json'),
          `${JSON.stringify(
            {
              fromRel,
              toRel,
              fromSlug,
              toSlug,
              folderMove: true,
              movedAt: new Date().toISOString(),
            },
            null,
            2
          )}\n`
        );
      } catch {
        /* forensic log only */
      }
      ctx.bus.emit('canvas-list-update', {
        action: 'moved',
        rel: toRel,
        slug: toSlug,
        fromRel,
        fromSlug,
      });
    }

    // V2-3.3 — every nested canvas's pin and "last opened" follow it, in one rewrite per file.
    try {
      rekeyUserState(
        paths.designRoot,
        canvasRels.map((fromRel) => [fromRel, toRelDir + fromRel.slice(relDir.length)])
      );
    } catch {
      /* best-effort */
    }

    return { ok: true, fromRel: relDir, toRel: toRelDir, fromSlug: '', toSlug: '', moved };
  }

  // feature-file-tree-drag-drop-folders (Task 4) — create an empty folder
  // inside a canvas group (POST /_api/fs-mkdir). Git can't track an empty
  // directory, so a `.gitkeep` goes in immediately — without it a
  // collaborator's `git pull` never materializes the folder. Same
  // main-origin-only / non-DS-group / two-layer-containment posture as
  // createCanvas/moveCanvas.
  async function createFolder(input: {
    parent?: unknown;
    name?: unknown;
  }): Promise<CreateFolderResult> {
    const v = validateFolderName(input?.name);
    if (!v.ok || !v.name) {
      return { ok: false, status: 400, error: v.error ?? 'invalid name' };
    }

    let parent = typeof input?.parent === 'string' ? input.parent.trim() : '';
    parent = parent.replace(/^\/+|\/+$/g, '');
    const drPrefix = paths.designRel.replace(/^\/+|\/+$/g, '');
    if (parent === drPrefix) parent = '';
    else if (parent.startsWith(`${drPrefix}/`)) parent = parent.slice(drPrefix.length + 1);
    if (parent.includes('..')) return { ok: false, status: 400, error: 'invalid parent' };

    const parentAbs = path.join(paths.designRoot, parent);
    const resolvedDesignRoot = path.resolve(paths.designRoot);
    const resolvedParent = path.resolve(parentAbs);
    if (
      resolvedParent !== resolvedDesignRoot &&
      !resolvedParent.startsWith(`${resolvedDesignRoot}${path.sep}`)
    ) {
      return { ok: false, status: 400, error: 'parent resolves outside the design root' };
    }
    const deletable = cfg.canvasGroups.filter(
      (g) => g.label !== 'Design system' && !/^system(\/|$)/.test(g.path)
    );
    const withinAGroup = deletable.some((g) => {
      const gAbs = path.resolve(path.join(paths.designRoot, g.path));
      return resolvedParent === gAbs || resolvedParent.startsWith(`${gAbs}${path.sep}`);
    });
    if (!withinAGroup) {
      return { ok: false, status: 400, error: FOLDER_WORDS.notHere };
    }
    if (!(await assertRealpathContained(resolvedParent))) {
      return {
        ok: false,
        status: 400,
        error: 'parent resolves outside the design root via a symlink',
      };
    }

    const dirAbs = path.join(parentAbs, v.name);
    const resolvedDir = path.resolve(dirAbs);
    if (
      resolvedDir !== path.join(resolvedParent, v.name) ||
      !resolvedDir.startsWith(`${resolvedParent}${path.sep}`)
    ) {
      return { ok: false, status: 400, error: 'resolved path escapes the parent folder' };
    }
    // S1.23b — a sibling folder that shares a sync key with this name is a collision (before the
    // plain "already exists", so a case-only variant says the same words on either volume).
    const closeFolder = await closeFolderName(v.name, parent);
    if (closeFolder) return closeFolder;
    try {
      await statp(dirAbs); // throws if absent (works for files AND dirs)
      return { ok: false, status: 409, error: FOLDER_WORDS.taken(v.name) };
    } catch {
      /* good — doesn't exist yet */
    }

    const folderCreate = await hooks.proposeFolder?.({
      op: 'dir.create',
      path: path.posix.join(parent, v.name),
    });
    if (folderCreate?.status === 'rejected') {
      console.warn(
        `[fs-mkdir] the project refused dir.create (${folderCreate.code ?? 'rejected'})`
      );
      return { ok: false, status: 409, error: FOLDER_WORDS.refused };
    }

    await mkdir(dirAbs, { recursive: true });
    await Bun.write(path.join(dirAbs, '.gitkeep'), '');

    const dirRel = path.posix.join(paths.designRel, parent, v.name);
    ctx.bus.emit('canvas-list-update', { action: 'mkdir', dir: dirRel });
    return { ok: true, dir: dirRel };
  }

  // Phase 12 (DDR-103) — resolve a v2 canvas slug (`selected.canvas`: POSIX,
  // extension-less, designRoot-relative — matches `_locator.json` keys + the
  // `canvasSlug()` shape) to its absolute `.tsx` path, with a containment
  // backstop. Same main-origin-only trust boundary as createCanvas: the
  // untrusted canvas iframe origin never reaches a source-write endpoint.
  function resolveCanvasAbs(
    slugRaw: unknown
  ): { ok: true; abs: string } | { ok: false; status: number; error: string } {
    if (typeof slugRaw !== 'string' || !slugRaw.trim()) {
      return { ok: false, status: 400, error: 'canvas (slug) required' };
    }
    let slug = slugRaw.replace(/^\/+|\/+$/g, '').replace(/\.(tsx|html)$/i, '');
    // Accept either the bare slug (`ui/Foo`) or the designRel-prefixed file path
    // the client `selected.file` carries (`.design/ui/Foo.tsx`) — strip a leading
    // designRel so both shapes resolve to the same canvas (mirrors deriveCanvasSlug).
    const dr = paths.designRel.replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
    if (dr && slug.startsWith(`${dr}/`)) slug = slug.slice(dr.length + 1);
    if (
      !slug ||
      path.isAbsolute(slug) ||
      slug.split('/').some((seg) => seg === '..' || seg === '.' || seg === '')
    ) {
      return { ok: false, status: 400, error: 'invalid canvas slug' };
    }
    const abs = `${path.join(paths.designRoot, ...slug.split('/'))}.tsx`;
    const resolvedRoot = path.resolve(paths.designRoot);
    const resolved = path.resolve(abs);
    if (!resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
      return { ok: false, status: 400, error: 'canvas resolves outside the design root' };
    }
    return { ok: true, abs };
  }

  /**
   * DDR-148 — read a canvas's RAW .tsx source (containment via resolveCanvasAbs).
   * The Timeline panel parses `<Sequence>`/`<TransitionSeries.Sequence>` blocks
   * + `interpolate` windows from it to draw the sequence/keyframe rows. Read-only,
   * MAIN-ORIGIN ONLY at the route layer (never the untrusted canvas iframe).
   */
  async function loadCanvasSource(
    file: unknown
  ): Promise<{ ok: true; source: string } | { ok: false; status: number; error: string }> {
    const r = resolveCanvasAbs(file);
    if (!r.ok) return r;
    const f = Bun.file(r.abs);
    if (!(await f.exists())) return { ok: false, status: 404, error: 'canvas not found' };
    const source = await f.text();
    // A comp is small; never stream a huge blob into the panel.
    if (source.length > 512 * 1024) {
      return { ok: false, status: 413, error: 'canvas source too large for the timeline parser' };
    }
    return { ok: true, source };
  }

  // 8-hex lowercase, the shape `computeId` (canvas-edit.ts) stamps on data-cd-id.
  // Pipeline-injected ids are 8-hex, but hand-AUTHORED `data-cd-id` attrs are
  // preserved verbatim by the transpile (canvas-pipeline.ts) and are equally
  // valid targets (dogfood 2026-07-20: `data-cd-id="wal-hero-nav"`). Accept
  // both — word chars + dashes, bounded; the AST walkers do exact matching, so
  // this is only a shape gate.
  const CD_ID_RE = /^[\w-]{1,64}$/;

  // RC1 (rca/issue-canvas-hmr-optimistic-update-consistency) — every inline
  // edit is USER-originated (inspector CSS knobs, inline text, attr panel, and
  // their undo/redo which re-POST the same endpoints), so it must not light the
  // "agent works here" rim. Mirror the reorder pattern (below): arm the
  // suppression BEFORE the write so it catches the debounced fs:any, disarm on
  // a no-op (delta 0 = no write) or throw so a failed edit can't mute the next
  // genuine agent edit's rim.
  /** T24/T25 — say what a structural edit IS (sync/source-ops), for replay. */
  function announceOp(
    abs: string,
    rel: string,
    before: string,
    op: Parameters<typeof describeSourceOp>[2]
  ): void {
    const described = describeSourceOp(abs, before, op);
    if (described) ctx.bus.emit('source-op', { rel, op: described });
  }

  async function suppressedEdit(
    abs: string,
    run: () => Promise<{ delta: number; changed?: boolean; previous?: AttributeState }>,
    errLabel: string,
    describe?: Parameters<typeof describeSourceOp>[2],
    /** S2.25 G2: what the undo history calls this write (one line); absent = the default row */
    label?: string,
    /** an inline-style edit: the panel put it on the live element already */
    look = false
  ): Promise<EditOpResult> {
    const rel = path.relative(paths.designRoot, abs);
    ctx.bus.emit('activity:suppress', rel);
    try {
      // DDR-150 dogfood #1 — capture before/after so the edit registers in the
      // whole-file undo log (the Timeline replace-src path rides this; other
      // inspector edits get an undoable seq for free).
      const before = await Bun.file(abs).text();
      // T24 — what this edit IS, so a lost race re-applies it instead of
      // turning "we both picked a colour" into a conflict.
      if (describe) {
        const op = describeSourceOp(abs, before, describe);
        if (op) ctx.bus.emit('source-op', { rel, op });
      }
      const res = await sayingWrites(before, label, run);
      const previous =
        res.previous?.kind === 'absent'
          ? { previous: null }
          : res.previous?.kind === 'literal'
            ? { previous: res.previous.value }
            : {};
      // `changed === false` = the op collapsed to a no-op and nothing hit disk —
      // NOT `delta === 0`, which an equal-length replacement also produces.
      if (res.changed === false) {
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: true, delta: res.delta, ...previous };
      }
      const after = await Bun.file(abs).text();
      const seq = after !== before ? logUndo(abs, before, after) : undefined;
      // This API write is complete: accepted sync need not wait for an
      // external editor's quiet window. It is still only a proposal, not an
      // acknowledgement; the normal hub validation/acceptance path owns that.
      if (after !== before) {
        // the open canvas showed this one before it was written: its reload may be spared (hmr-broadcast.ts)
        if (look) ctx.bus.emit('look-written', { rel, before, after });
        ctx.bus.emit('source-written', { rel, content: after, ...(label ? { label } : {}) });
      }
      return { ok: true, delta: res.delta, seq, ...previous };
    } catch (err) {
      ctx.bus.emit('activity:unsuppress', rel);
      if (err instanceof CanvasEditError && err.conflict) {
        return { ok: false, status: 409, error: err.message, conflict: true };
      }
      return {
        ok: false,
        status: 422,
        error: err instanceof CanvasEditError ? err.message : errLabel,
      };
    }
  }

  /**
   * p8-lock-reasons — the edit-op's 409 `locked` for the first shared-locked object of `targets` in the canvas at
   * `abs`, else null. Every direct object write asks it before it writes (S2-edit-ops §3 rule 6). A target with an
   * `occurrence` is a component instance: the write lands on its `<Component>` usage, so that usage is asked too.
   */
  async function lockedTarget(
    abs: string,
    targets: ReadonlyArray<string | { id: string; occurrence?: number }>
  ): Promise<
    | { ok: false; status: 409; error: string; code: 'locked' }
    | { ok: false; status: 422; error: string }
    | null
  > {
    let source: string;
    try {
      source = await Bun.file(abs).text();
    } catch {
      return null; // a missing canvas is the writer's own 404
    }
    const walk = walkIdElements(source, abs);
    if (!walk.ok) return null; // an unparsable canvas is the writer's own refusal
    const ids: string[] = [];
    for (const t of targets) {
      const { id, occurrence } = typeof t === 'string' ? { id: t, occurrence: undefined } : t;
      // #151 T2.3b — an id the canvas file does not hold may be an element of a module it imports:
      // selectable and commentable, edit-read-only. Say which file instead of "not found in <path>".
      try {
        ensureStamped(abs, source, id);
      } catch (e) {
        const module =
          e instanceof CanvasEditError ? moduleOwningId(abs, paths.designRoot, id) : null;
        if (module) return { ok: false, status: 422, error: moduleRefusal(module) };
      }
      ids.push(id);
      if (typeof occurrence === 'number') {
        const usage = usageIdOf(abs, source, id, occurrence);
        if (usage !== id) ids.push(usage);
      }
    }
    const lock = lockedRefusal(walk.elements, ids);
    return lock && lock.code === 'locked'
      ? { ok: false, status: 409, error: lock.message, code: 'locked' }
      : null;
  }

  /**
   * #170 — the same lock lookup for the LEGACY artboard and clip routes (resize / set-artboard-* / delete-artboard,
   * the *-sequence routes, toggle-hide): the 409 `locked` for a named artboard that carries the shared lock
   * (`data-cd-locked` on its `DCArtboard`), else null. The dispatcher already refuses artboard-wide ops there; these
   * routes never asked. An artboard that is not named (the legacy whole-file index path) is not asked, as in the
   * dispatcher.
   */
  async function lockedBoard(
    abs: string,
    artboardId: string | undefined
  ): Promise<{ ok: false; status: 409; error: string; code: 'locked' } | null> {
    if (!artboardId) return null;
    let source: string;
    try {
      source = await Bun.file(abs).text();
    } catch {
      return null;
    }
    const walk = walkIdElements(source, abs);
    if (!walk.ok) return null;
    const board = walk.elements.find((x) => x.tag === 'DCArtboard' && x.artboard === artboardId);
    if (!board?.locked) return null;
    // the artboard may carry no data-cd-id: ask the lookup under the artboard's own id
    const lock = lockedRefusal([{ ...board, id: artboardId }], [artboardId]);
    return lock && lock.code === 'locked'
      ? { ok: false, status: 409, error: lock.message, code: 'locked' }
      : null;
  }

  /** One gesture writes at most this many more properties, and goes to at most this many more objects. */
  const MAX_CSS_ALSO = 32;
  const MAX_CSS_OTHERS = 199;

  /**
   * The element a style write lands on. With `artboard`, `index` counts the like objects of that artboard and one
   * instance of a component is written on its own `<Component/>`; without it the old whole-file count stands.
   */
  async function writtenAt(
    abs: string,
    id: string,
    artboard: unknown,
    index: number | undefined
  ): Promise<{ id: string; occurrence?: number }> {
    if (typeof artboard !== 'string' || !artboard || artboard.length > 200)
      return index === undefined ? { id } : { id, occurrence: index };
    try {
      return { id: writeIdInArtboard(abs, await Bun.file(abs).text(), id, artboard, index ?? 0) };
    } catch {
      return { id }; // a missing or broken canvas is the writer's own refusal
    }
  }

  /** Is one of these objects a path drawn with the Pen (or a combined shape)? */
  async function holdsPath(
    abs: string,
    list: ReadonlyArray<{ id: string; occurrence?: number }>
  ): Promise<boolean> {
    try {
      const source = await Bun.file(abs).text();
      return list.some((t) => {
        const s = readAttributeState(abs, source, t.id, 'data-shape', t.occurrence);
        return s.kind === 'literal' && s.value === 'path';
      });
    } catch {
      return false; // a missing or broken canvas is the writer's own refusal
    }
  }

  async function editCss(input: {
    canvas?: unknown;
    id?: unknown;
    property?: unknown;
    value?: unknown;
    reset?: unknown;
    idIndex?: unknown;
    /** the component itself, and no instance keeps its own value of the same properties ("All 3") */
    every?: unknown;
    /** the artboard `idIndex` counts in: one instance of a component is then changed on its own */
    artboard?: unknown;
    expected?: unknown;
    /** S2.25 G2: more properties of the SAME element, written in the same request (a move is left + top) */
    also?: unknown;
    /** the other selected objects the same edit goes to, in the same write: `[{ id, idIndex?, artboard? }]` */
    others?: unknown;
    /** S2.25 G2: what the undo history calls this write */
    label?: unknown;
  }): Promise<EditOpResult> {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    const pre = expectedValueOf(input);
    if (!pre.ok) return { ok: false, status: 400, error: 'invalid expected value' };
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    if (!CD_ID_RE.test(id)) return { ok: false, status: 400, error: 'invalid data-cd-id' };
    const said = typeof input.label === 'string' ? input.label.trim().slice(0, 120) : '';
    // Stage H3 — optional DOM-occurrence index. Present only for a whole-instance
    // move/resize (reposition/resize-request); routes the write to the dragged
    // component instance's own `<Component/>` usage so it stays LOCAL. Absent for
    // knob / paste-style edits (those stay global on the shared inner element).
    const idIndex =
      typeof input.idIndex === 'number' && Number.isInteger(input.idIndex) && input.idIndex >= 0
        ? input.idIndex
        : undefined;
    // p8-lock-reasons — only the lock op may touch a locked object (S2-edit-ops §3 rule 6): the dispatcher's
    // own lookup, so a style control on a locked object hears the edit-op's 409 `locked`, not a write
    const at = await writtenAt(r.abs, id, input.artboard, idIndex);
    const locked = await lockedTarget(r.abs, [at]);
    if (locked) return locked;
    const property = typeof input.property === 'string' ? input.property.trim() : '';
    // CSS property names are ASCII letters + hyphens only (optionally a leading
    // `-` for vendor prefixes) — reject anything that could smuggle a second key
    // or an expression into the inline style object.
    if (!property || !/^-?[a-z][a-z-]*$/.test(property)) {
      return { ok: false, status: 400, error: 'invalid css property' };
    }
    // kebab → camelCase JSX style key.
    const camelOf = (prop: string) => prop.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
    const camel = camelOf(property);
    // S2.25 G2 — the other properties of the same gesture (a move's top, a padding's other sides), each a value or
    // `reset: true`, validated like the first; and the other objects of the selection the same edit goes to.
    const more: StyleEdit[] = [];
    if (input.also !== undefined) {
      const list = Array.isArray(input.also) ? input.also : null;
      if (!list || list.length > MAX_CSS_ALSO)
        return { ok: false, status: 400, error: 'invalid also' };
      for (const item of list as Array<{ property?: unknown; value?: unknown; reset?: unknown }>) {
        const p = typeof item?.property === 'string' ? item.property.trim() : '';
        const v = typeof item?.value === 'string' ? item.value : '';
        const reset = item?.reset === true;
        if (!/^-?[a-z][a-z-]*$/.test(p) || (!reset && !v.trim()) || v.length > 256) {
          return { ok: false, status: 400, error: 'invalid also' };
        }
        more.push({ key: camelOf(p), value: reset ? null : v });
      }
    }
    const others: Array<{ id: string; occurrence?: number }> = [];
    if (input.others !== undefined) {
      const list = Array.isArray(input.others) ? input.others : null;
      if (!list || list.length > MAX_CSS_OTHERS)
        return { ok: false, status: 400, error: 'invalid others' };
      for (const item of list as Array<{ id?: unknown; idIndex?: unknown; artboard?: unknown }>) {
        const oid = typeof item?.id === 'string' ? item.id.trim() : '';
        if (!CD_ID_RE.test(oid)) return { ok: false, status: 400, error: 'invalid others' };
        const occ =
          Number.isInteger(item.idIndex) && (item.idIndex as number) >= 0
            ? (item.idIndex as number)
            : undefined;
        others.push(await writtenAt(r.abs, oid, item.artboard, occ));
      }
      const lockedOther = await lockedTarget(r.abs, others);
      if (lockedOther) return lockedOther;
    }
    const value = typeof input.value === 'string' ? input.value : '';
    const reset = input.reset === true;
    if (!reset) {
      if (!value.trim()) return { ok: false, status: 400, error: 'value required' };
      if (value.length > 256) return { ok: false, status: 413, error: 'value too long' };
    }
    // The person did not name it: say which part of the look changed, never "Edit canvas".
    const label =
      said ||
      cssEditLabel(
        [{ id }, ...others].map((t) => t.id),
        [camel, ...more.map((m) => m.key)]
      );
    const every = input.every === true;
    // a drawn path takes a size as new points: the canvas has to draw the file, not keep what the drag showed
    const sized = [camel, ...more.map((m) => m.key)].some((k) => k === 'width' || k === 'height');
    const path = sized && (await holdsPath(r.abs, [at, ...others]));
    if (more.length > 0 || others.length > 0 || every || path) {
      // ONE write for the whole gesture: one undo step, one `source-written` (a half-moved element has no row)
      return suppressedEdit(
        r.abs,
        () =>
          editStyles(
            r.abs,
            [at, ...others],
            [{ key: camel, value: reset ? null : value }, ...more],
            pre.expected === undefined
              ? undefined
              : { expected: pre.expected, next: reset ? null : value },
            every
          ),
        reset ? 'reset failed' : 'edit failed',
        undefined,
        label,
        !path
      );
    }
    // Phase 12.3 — `reset: true` REMOVES the inline property (back to class /
    // inherited). No value needed; a missing key is a no-op (delta 0).
    if (reset) {
      return suppressedEdit(
        r.abs,
        () =>
          removeAttribute(
            r.abs,
            at.id,
            `style.${camel}`,
            at.occurrence,
            pre.expected === undefined ? undefined : { expected: pre.expected, next: null }
          ),
        'reset failed',
        {
          kind: 'remove',
          id: at.id,
          attr: `style.${camel}`,
          ...(at.occurrence !== undefined ? { occurrence: at.occurrence } : {}),
        },
        label,
        true
      );
    }
    // The value is always written as a JS STRING literal: JSON.stringify escapes
    // quotes/backslashes/newlines so it can never break out of the string, and
    // React accepts string values for every style prop — so `var(--accent)`,
    // `#fff`, `8px`, `700`, `1.5` all ride verbatim.
    return suppressedEdit(
      r.abs,
      () =>
        editAttribute(
          r.abs,
          at.id,
          `style.${camel}`,
          JSON.stringify(value),
          at.occurrence,
          pre.expected === undefined ? undefined : { expected: pre.expected, next: value }
        ),
      'edit failed',
      {
        kind: 'set',
        id: at.id,
        attr: `style.${camel}`,
        value: JSON.stringify(value),
        ...(at.occurrence !== undefined ? { occurrence: at.occurrence } : {}),
      },
      label,
      true
    );
  }

  async function editText(input: {
    canvas?: unknown;
    id?: unknown;
    text?: unknown;
    occurrence?: unknown;
    before?: unknown;
  }): Promise<EditOpResult> {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    if (!CD_ID_RE.test(id)) return { ok: false, status: 400, error: 'invalid data-cd-id' };
    if (typeof input.text !== 'string') return { ok: false, status: 400, error: 'text required' };
    if (input.text.length > 5000) return { ok: false, status: 413, error: 'text too long' };
    const lockedText = await lockedTarget(r.abs, [id]);
    if (lockedText) return lockedText;
    const text = input.text;
    // Optional context for editing `{variable}` text (unified-text-editing
    // follow-up): which rendered instance, and its pre-edit text — both used
    // only to target the right source string; a bad/absent value just makes an
    // unresolvable expression edit fail loud (route to /design:edit).
    const occurrence =
      typeof input.occurrence === 'number' &&
      Number.isInteger(input.occurrence) &&
      input.occurrence >= 0
        ? input.occurrence
        : undefined;
    const before =
      typeof input.before === 'string' && input.before.length <= 5000 ? input.before : undefined;
    return suppressedEdit(
      r.abs,
      () => runEditText(r.abs, id, text, { occurrence, before }),
      'edit failed',
      { kind: 'text', id, text, ...(occurrence !== undefined ? { occurrence } : {}) }
    );
  }

  async function editAttr(input: {
    canvas?: unknown;
    id?: unknown;
    attr?: unknown;
    value?: unknown;
    reset?: unknown;
    expected?: unknown;
  }): Promise<EditOpResult> {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    const pre = expectedValueOf(input);
    if (!pre.ok) return { ok: false, status: 400, error: 'invalid expected value' };
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    if (!CD_ID_RE.test(id)) return { ok: false, status: 400, error: 'invalid data-cd-id' };
    const attr = typeof input.attr === 'string' ? input.attr.trim() : '';
    // Plain HTML attributes only — data-*, aria-*, role, title, id, lang, dir…
    // Reject `style*` (that's /_api/edit-css), `data-cd-id` (pipeline-owned, also
    // refused downstream by editAttribute), and anything that isn't a bare html
    // attribute name. Digits allowed mid-name (e.g. data-2x).
    if (
      !attr ||
      !/^[a-z][a-z0-9-]*$/.test(attr) ||
      attr === 'data-cd-id' ||
      attr.startsWith('style')
    ) {
      return { ok: false, status: 400, error: 'invalid attribute' };
    }
    const lockedAttr = await lockedTarget(r.abs, [id]);
    if (lockedAttr) return lockedAttr;
    // Phase 12.3 — `reset: true` REMOVES the custom attribute. No-op if absent.
    if (input.reset === true) {
      return suppressedEdit(
        r.abs,
        () =>
          removeAttribute(
            r.abs,
            id,
            attr,
            undefined,
            pre.expected === undefined ? undefined : { expected: pre.expected, next: null }
          ),
        'reset failed',
        { kind: 'remove', id, attr },
        attrEditLabel(id, attr)
      );
    }
    const value = typeof input.value === 'string' ? input.value : '';
    if (!value.trim()) return { ok: false, status: 400, error: 'value required' };
    if (value.length > 256) return { ok: false, status: 413, error: 'value too long' };
    // DDR-150 P3 — a media/image `src` edit (the clip-replace path) must stay a
    // contained asset reference: no path traversal, no script/file/data schemes.
    if (
      attr === 'src' &&
      (/\.\./.test(value) || /^\s*(javascript|vbscript|file|data):/i.test(value))
    ) {
      return {
        ok: false,
        status: 400,
        error: 'src must be a contained asset path (no ../ or javascript:/file:/data: schemes)',
      };
    }
    // Non-`style.` attr name → editAttribute writes a plain quoted JSX attribute.
    // Pass the value RAW: editStringAttr quotes/escapes it itself (JSON.stringify
    // on replace, escapeAttr on insert) — pre-stringifying here double-encoded
    // the value (`data-x="\"ok\""`; knob-smoke finding, 2026-06-12).
    return suppressedEdit(
      r.abs,
      () =>
        editAttribute(
          r.abs,
          id,
          attr,
          value,
          undefined,
          pre.expected === undefined ? undefined : { expected: pre.expected, next: value }
        ),
      'edit failed',
      { kind: 'set', id, attr, value },
      attrEditLabel(id, attr)
    );
  }

  // Phase 12.1 (DDR-138) — snapshot stack so a reorder is undoable via
  // /design:rollback (a positional move has no value-inverse the edit-source
  // undo command can re-apply, so it rides `_history` instead).
  const history = createHistory(ctx);

  const MOVE_POSITIONS = new Set(['before', 'after', 'inside-start', 'inside-end']);

  async function reorder(input: {
    canvas?: unknown;
    id?: unknown;
    refId?: unknown;
    position?: unknown;
    idIndex?: unknown;
    refIndex?: unknown;
  }): Promise<ReorderOpResult> {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    if (!CD_ID_RE.test(id)) return { ok: false, status: 400, error: 'invalid data-cd-id' };
    const refId = typeof input.refId === 'string' ? input.refId.trim() : '';
    if (!CD_ID_RE.test(refId)) {
      return { ok: false, status: 400, error: 'invalid reference data-cd-id' };
    }
    const position = input.position;
    if (typeof position !== 'string' || !MOVE_POSITIONS.has(position)) {
      return { ok: false, status: 400, error: 'invalid position' };
    }
    // Occurrence index of a reused-component instance (which rendered copy). 0/absent
    // for a normal element; moveElement maps it to the parent USAGE.
    const idIndex = Number.isInteger(input.idIndex) ? (input.idIndex as number) : undefined;
    const refIndex = Number.isInteger(input.refIndex) ? (input.refIndex as number) : undefined;
    // A same-id move CAN be valid now: two instances of the same reused component
    // resolve to DIFFERENT usage elements. Only bail when they're the same instance.
    if (id === refId && (idIndex ?? 0) === (refIndex ?? 0)) {
      return { ok: false, status: 422, error: 'cannot move an element relative to itself' };
    }
    // p8-lock-reasons — the moved object, and the one it moves into (an inside-* ref changes its children)
    const lockedMove = await lockedTarget(
      r.abs,
      position === 'inside-start' || position === 'inside-end'
        ? [
            { id, occurrence: idIndex },
            { id: refId, occurrence: refIndex },
          ]
        : [{ id, occurrence: idIndex }]
    );
    if (lockedMove) return lockedMove;
    const rel = path.relative(paths.designRoot, r.abs);
    // Arm the "user did this — don't light the agent-editing rim" suppression
    // BEFORE the write so it catches the debounced fs:any. It's disarmed below if
    // the move turns out to be a no-op or throws (adversarial F2 — else a
    // failed/spam reorder would swallow the next genuine edit's rim).
    ctx.bus.emit('activity:suppress', rel);
    try {
      const before = await Bun.file(r.abs).text();
      announceOp(r.abs, rel, before, {
        kind: 'move',
        id,
        refId,
        position: String(position),
        ...(idIndex !== undefined ? { idIndex } : {}),
        ...(refIndex !== undefined ? { refIndex } : {}),
      });
      const label = 'Moved an object in the layers';
      const res = await sayingWrites(before, label, () =>
        moveElement(r.abs, id, refId, position as MovePosition, idIndex, refIndex)
      );
      const after = await Bun.file(r.abs).text();
      if (after === before) {
        // No-op move (the reparse-clean edit collapsed to the same source) — no
        // write happened, so disarm the rim suppression and DON'T snapshot/log
        // (adversarial F2 + F3: never deposit a _history blob for a non-write).
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: true, delta: 0, movedId: res.movedId, semanticId: res.semanticId, seq: 0 };
      }
      // A real write landed. Snapshot the pre-move source for /design:rollback
      // (RELATIVE path → `_history/<slug>/`; the absolute path would mangle the
      // slug slug.sh can't find) — best-effort. Log {before, after} under a seq so
      // Cmd+Z can revert by whole-file swap (inverse descriptors go stale as
      // positional ids churn).
      try {
        await history.writeSnapshot(rel, before, 'pre-reorder');
      } catch {
        /* snapshot is a safety net, not a gate */
      }
      const seq = ++reorderSeq;
      reorderLog.set(seq, { abs: r.abs, before, after });
      while (reorderLog.size > REORDER_LOG_CAP) {
        const oldest = reorderLog.keys().next().value;
        if (oldest === undefined) break;
        reorderLog.delete(oldest);
      }
      noteSourceWritten(rel, after, label);
      return { ok: true, delta: res.delta, movedId: res.movedId, semanticId: res.semanticId, seq };
    } catch (err) {
      ctx.bus.emit('activity:unsuppress', rel); // move threw, no write — disarm
      return {
        ok: false,
        status: 422,
        error: err instanceof CanvasEditError ? err.message : 'reorder failed',
      };
    }
  }

  /**
   * DDR-148 — Timeline drag-to-retime. Rewrites the `durationInFrames` / `from`
   * of the `index`-th sequence (document order). MAIN-ORIGIN ONLY at the route
   * layer. Snapshots pre-retime for /design:rollback; suppresses the agent-rim.
   */
  async function retimeSequenceOp(input: {
    canvas?: unknown;
    stableId?: unknown;
    artboardId?: unknown;
    contentHash?: unknown;
    index?: unknown;
    durationInFrames?: unknown;
    from?: unknown;
  }): Promise<{ ok: true; seq?: number } | { ok: false; status: number; error: string }> {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    // DDR-150 P2 — prefer the comp-scoped stableId (multi-comp-safe) over the
    // legacy whole-file index. The index path stays for back-compat.
    const stableId = typeof input.stableId === 'string' ? input.stableId : null;
    const artboardId = typeof input.artboardId === 'string' ? input.artboardId : undefined;
    const contentHash = typeof input.contentHash === 'string' ? input.contentHash : undefined;
    const index = Number.isInteger(input.index) ? (input.index as number) : -1;
    if (!stableId && (index < 0 || index > 500))
      return { ok: false, status: 400, error: 'invalid sequence index' };
    const frames = (v: unknown, lo: number): number | undefined => {
      const n = Math.round(Number(v));
      return Number.isFinite(n) ? Math.max(lo, Math.min(100000, n)) : undefined;
    };
    const patch: { durationInFrames?: number; from?: number } = {};
    if (input.durationInFrames != null) patch.durationInFrames = frames(input.durationInFrames, 1);
    if (input.from != null) patch.from = frames(input.from, 0);
    if (patch.durationInFrames == null && patch.from == null) {
      return { ok: false, status: 400, error: 'nothing to retime' };
    }
    const lockedBoardAnswer = await lockedBoard(r.abs, artboardId || undefined);
    if (lockedBoardAnswer) return lockedBoardAnswer;
    const rel = path.relative(paths.designRoot, r.abs);
    ctx.bus.emit('activity:suppress', rel);
    try {
      const before = await Bun.file(r.abs).text();
      await sayingWrites(before, 'Changed a clip’s timing', async () => {
        if (stableId) await retimeSequenceByClip(r.abs, artboardId, stableId, contentHash, patch);
        else await retimeSequence(r.abs, index, patch);
        // A trim/move that pushes a clip past the comp end stretches the comp
        // (the timeline always reaches the last clip — dogfood rule).
        try {
          await applyOnDisk(r.abs, (src) => applyFitTotalToContent(r.abs, src, artboardId));
        } catch {
          /* fit is best-effort — the retime itself already landed */
        }
      });
      const after = await Bun.file(r.abs).text();
      if (after === before) {
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: true };
      }
      try {
        await history.writeSnapshot(rel, before, 'pre-retime');
      } catch {
        /* snapshot best-effort */
      }
      return { ok: true, seq: logEdit(rel, r.abs, before, after, 'Changed a clip’s timing') };
    } catch (err) {
      ctx.bus.emit('activity:unsuppress', rel);
      return {
        ok: false,
        status: err instanceof CanvasEditError ? 422 : 500,
        error: err instanceof Error ? err.message : 'retime failed',
      };
    }
  }

  async function removeSequenceOp(input: {
    canvas?: unknown;
    stableId?: unknown;
    artboardId?: unknown;
    contentHash?: unknown;
  }): Promise<{ ok: true; seq?: number } | { ok: false; status: number; error: string }> {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    const stableId = typeof input.stableId === 'string' ? input.stableId : null;
    if (!stableId) return { ok: false, status: 400, error: 'stableId required' };
    const artboardId = typeof input.artboardId === 'string' ? input.artboardId : undefined;
    const contentHash = typeof input.contentHash === 'string' ? input.contentHash : undefined;
    const lockedBoardAnswer = await lockedBoard(r.abs, artboardId || undefined);
    if (lockedBoardAnswer) return lockedBoardAnswer;
    const rel = path.relative(paths.designRoot, r.abs);
    ctx.bus.emit('activity:suppress', rel);
    try {
      const before = await Bun.file(r.abs).text();
      // feature-enhanced-video-editing — the iMovie Delete ripples: a series
      // beat's removal shrinks the comp TOTAL (duration − transition overlap);
      // a standalone overlay/audio clip removes without moving the cut.
      await sayingWrites(before, 'Removed a clip', () =>
        removeClipRippled(r.abs, artboardId, stableId, contentHash)
      );
      const after = await Bun.file(r.abs).text();
      if (after === before) {
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: true };
      }
      try {
        await history.writeSnapshot(rel, before, 'pre-remove-clip');
      } catch {
        /* snapshot best-effort */
      }
      return { ok: true, seq: logEdit(rel, r.abs, before, after, 'Removed a clip') };
    } catch (err) {
      ctx.bus.emit('activity:unsuppress', rel);
      return {
        ok: false,
        status: err instanceof CanvasEditError ? 422 : 500,
        error: err instanceof Error ? err.message : 'remove failed',
      };
    }
  }

  async function insertSequenceOp(input: {
    canvas?: unknown;
    artboardId?: unknown;
    from?: unknown;
    durationInFrames?: unknown;
    mediaTag?: unknown;
    src?: unknown;
    lane?: unknown;
    index?: unknown;
    placeholder?: unknown;
  }): Promise<
    | { ok: true; stableId: string | null; seq?: number }
    | { ok: false; status: number; error: string }
  > {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    const artboardId = typeof input.artboardId === 'string' ? input.artboardId : undefined;
    const from = Number.isFinite(Number(input.from))
      ? Math.max(0, Math.round(Number(input.from)))
      : 0;
    const durationInFrames = Number.isFinite(Number(input.durationInFrames))
      ? Math.max(1, Math.min(100000, Math.round(Number(input.durationInFrames))))
      : 90;
    const mediaTag = typeof input.mediaTag === 'string' ? input.mediaTag : null;
    const src = typeof input.src === 'string' ? input.src : null;
    // Task 6 — positional insert: lane + (storyline) index route through the
    // caret-aware engine; the legacy append path stays for lane-less callers.
    const lane =
      input.lane === 'storyline' || input.lane === 'overlay' || input.lane === 'audio'
        ? input.lane
        : null;
    const laneIndex = Number.isInteger(Number(input.index))
      ? Math.max(0, Math.round(Number(input.index)))
      : undefined;
    // Task 22 — a prompt-carrying AI slate instead of media.
    const ph = input.placeholder as { prompt?: unknown; kind?: unknown } | null | undefined;
    const placeholder =
      ph && typeof ph === 'object' && typeof ph.prompt === 'string'
        ? { prompt: ph.prompt, kind: typeof ph.kind === 'string' ? ph.kind : 'veo' }
        : null;
    const lockedBoardAnswer = await lockedBoard(r.abs, artboardId || undefined);
    if (lockedBoardAnswer) return lockedBoardAnswer;
    const rel = path.relative(paths.designRoot, r.abs);
    ctx.bus.emit('activity:suppress', rel);
    try {
      const before = await Bun.file(r.abs).text();
      const res = await sayingWrites(before, 'Added a clip', () =>
        lane
          ? insertClipAt(r.abs, artboardId, {
              lane,
              index: laneIndex,
              from,
              durationInFrames,
              mediaTag,
              src,
              placeholder,
            })
          : insertClip(r.abs, artboardId, { from, durationInFrames, mediaTag, src })
      );
      const after = await Bun.file(r.abs).text();
      let seq: number | undefined;
      if (after === before) {
        ctx.bus.emit('activity:unsuppress', rel);
      } else {
        try {
          await history.writeSnapshot(rel, before, 'pre-insert-clip');
        } catch {
          /* snapshot best-effort */
        }
        seq = logEdit(rel, r.abs, before, after, 'Added a clip');
      }
      return { ok: true, stableId: res.stableId, seq };
    } catch (err) {
      ctx.bus.emit('activity:unsuppress', rel);
      return {
        ok: false,
        status: err instanceof CanvasEditError ? 422 : 500,
        error: err instanceof Error ? err.message : 'insert failed',
      };
    }
  }

  // Stage I (feature-element-editing-robustness) — general element structural
  // edits (delete / insert / new-artboard) + free-hand artboard resize (D4). All
  // MAIN-ORIGIN ONLY at the route layer; each logs a whole-file {before, after}
  // under a seq (logUndo) so Cmd+Z reverts through /_api/reorder-revert (a
  // structural edit renumbers positional data-cd-ids → an inverse descriptor
  // goes stale). Same agent-rim suppression + pre-op snapshot as reorder.

  /** Delete the element with `data-cd-id === id` (reused-component instance via idIndex). */
  async function deleteElementOp(input: {
    canvas?: unknown;
    id?: unknown;
    idIndex?: unknown;
  }): Promise<
    | { ok: true; deletedId: string; seq?: number }
    | { ok: false; status: number; error: string; code?: 'locked' }
  > {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    if (!takeStructuralToken()) return RATE_LIMITED;
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    if (!CD_ID_RE.test(id)) return { ok: false, status: 400, error: 'invalid data-cd-id' };
    const idIndex = Number.isInteger(input.idIndex) ? (input.idIndex as number) : undefined;
    const lockedDel = await lockedTarget(r.abs, [{ id, occurrence: idIndex }]);
    if (lockedDel) return lockedDel;
    const rel = path.relative(paths.designRoot, r.abs);
    ctx.bus.emit('activity:suppress', rel);
    try {
      const before = await Bun.file(r.abs).text();
      announceOp(r.abs, rel, before, {
        kind: 'delete',
        id,
        ...(idIndex !== undefined ? { occurrence: idIndex } : {}),
      });
      const res = await sayingWrites(before, 'Deleted an object', () =>
        deleteElement(r.abs, id, idIndex)
      );
      const after = await Bun.file(r.abs).text();
      if (after === before) {
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: true, deletedId: res.deletedId };
      }
      try {
        await history.writeSnapshot(rel, before, 'pre-delete-element');
      } catch {
        /* snapshot best-effort */
      }
      const seq = logUndo(r.abs, before, after);
      noteSourceWritten(rel, after, 'Deleted an object');
      return { ok: true, deletedId: res.deletedId, seq };
    } catch (err) {
      ctx.bus.emit('activity:unsuppress', rel);
      return {
        ok: false,
        status: err instanceof CanvasEditError ? 422 : 500,
        error: err instanceof Error ? err.message : 'delete failed',
      };
    }
  }

  /** Insert a synthesized element (div/text/image) relative to `refId`, or —
   * empty-artboard fallback — as a direct child of `artboardId`. */
  async function insertElementOp(input: {
    canvas?: unknown;
    refId?: unknown;
    artboardId?: unknown;
    position?: unknown;
    kind?: unknown;
    src?: unknown;
    refIndex?: unknown;
  }): Promise<
    | { ok: true; newId: string | null; seq?: number }
    | { ok: false; status: number; error: string; code?: 'locked' }
  > {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    if (!takeStructuralToken()) return RATE_LIMITED;
    const hasRefId = typeof input.refId === 'string' && input.refId.trim() !== '';
    const hasArtboardId = typeof input.artboardId === 'string' && input.artboardId.trim() !== '';
    if (hasRefId === hasArtboardId) {
      return { ok: false, status: 400, error: 'provide exactly one of refId / artboardId' };
    }
    const refId = hasRefId ? (input.refId as string).trim() : '';
    if (hasRefId && !CD_ID_RE.test(refId)) {
      return { ok: false, status: 400, error: 'invalid reference data-cd-id' };
    }
    const artboardId = hasArtboardId ? (input.artboardId as string).trim() : '';
    if (hasArtboardId && !/^[A-Za-z][\w-]{0,63}$/.test(artboardId)) {
      return { ok: false, status: 400, error: 'invalid artboard id' };
    }
    const position = input.position;
    if (typeof position !== 'string' || !MOVE_POSITIONS.has(position)) {
      return { ok: false, status: 400, error: 'invalid position' };
    }
    if (hasArtboardId && position !== 'inside-start' && position !== 'inside-end') {
      return {
        ok: false,
        status: 400,
        error: 'artboardId insert requires inside-start/inside-end',
      };
    }
    const kind = input.kind;
    if (kind !== 'div' && kind !== 'text' && kind !== 'image') {
      return { ok: false, status: 400, error: 'invalid kind (div|text|image)' };
    }
    const src = typeof input.src === 'string' ? input.src : undefined;
    const refIndex = Number.isInteger(input.refIndex) ? (input.refIndex as number) : undefined;
    // p8-lock-reasons — a new object INSIDE a locked one changes it; beside it does not
    if (hasRefId && (position === 'inside-start' || position === 'inside-end')) {
      const lockedIn = await lockedTarget(r.abs, [{ id: refId, occurrence: refIndex }]);
      if (lockedIn) return lockedIn;
    }
    const rel = path.relative(paths.designRoot, r.abs);
    ctx.bus.emit('activity:suppress', rel);
    try {
      const before = await Bun.file(r.abs).text();
      if (before.length > MAX_CANVAS_SOURCE) {
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: false, status: 413, error: 'canvas source too large to grow' };
      }
      const res = await sayingWrites(
        before,
        kind === 'text' ? 'Added text' : kind === 'image' ? 'Added a picture' : 'Added a box',
        () =>
          hasArtboardId
            ? insertElementIntoArtboard(
                r.abs,
                artboardId,
                position as 'inside-start' | 'inside-end',
                kind as InsertKind,
                { src }
              )
            : insertElement(r.abs, refId, position as MovePosition, kind as InsertKind, {
                src,
                occurrence: refIndex,
              })
      );
      const after = await Bun.file(r.abs).text();
      if (after === before) {
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: true, newId: res.newId };
      }
      try {
        await history.writeSnapshot(rel, before, 'pre-insert-element');
      } catch {
        /* snapshot best-effort */
      }
      const seq = logUndo(r.abs, before, after);
      noteSourceWritten(
        rel,
        after,
        kind === 'text' ? 'Added text' : kind === 'image' ? 'Added a picture' : 'Added a box'
      );
      return { ok: true, newId: res.newId, seq };
    } catch (err) {
      ctx.bus.emit('activity:unsuppress', rel);
      return {
        ok: false,
        status: err instanceof CanvasEditError ? 422 : 500,
        error: err instanceof Error ? err.message : 'insert failed',
      };
    }
  }

  /**
   * feature-4 T8 (convert-to-absolute, DDR-188) — the "Remove auto layout"
   * analogue. Rewrite every stamped child of a container to `position:absolute`
   * with the frozen box the canvas measured, and set the container
   * `position:relative` when static — ONE whole-file write, ONE undo `seq`. The
   * canvas iframe pre-filters to plain, globally-unique children (no unstamped /
   * repeated / component instances); the AST writer's `resolveUsageId` guard is
   * the server-side backstop for a shared-component usage.
   */
  async function convertChildrenToAbsoluteOp(input: {
    canvas?: unknown;
    containerId?: unknown;
    containerIdIndex?: unknown;
    containerSetRelative?: unknown;
    allowShared?: unknown;
    children?: unknown;
    containers?: unknown;
    dissolve?: unknown;
  }): Promise<
    { ok: true; seq?: number } | { ok: false; status: number; error: string; code?: 'locked' }
  > {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    if (!takeStructuralToken()) return RATE_LIMITED;
    const num = (v: unknown): number | null =>
      typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1_000_000
        ? Math.round(v)
        : null;
    // Simplifier fix (review fan-out, 2026-07-21) — reuse canvas-edit.ts's own
    // exported spec types instead of a locally re-declared shape, which had
    // drifted (missing `freezeSize?`, populated a few lines below via a spread
    // that silently bypassed excess-property checking).
    const parseChildren = (raw: unknown): ConvertChildBox[] | string => {
      if (!Array.isArray(raw) || raw.length === 0) return 'children required';
      const out: ConvertChildBox[] = [];
      for (const c of raw as Array<Record<string, unknown>>) {
        const id = typeof c?.id === 'string' ? c.id.trim() : '';
        if (!CD_ID_RE.test(id)) return 'invalid child data-cd-id';
        const left = num(c.left);
        const top = num(c.top);
        const width = num(c.width);
        const height = num(c.height);
        if (left === null || top === null || width === null || height === null) {
          return 'invalid child box (left/top/width/height)';
        }
        const idIndex = Number.isInteger(c.idIndex) ? (c.idIndex as number) : undefined;
        out.push({ id, idIndex, left, top, width, height });
      }
      return out;
    };

    // feature-4 artboard-level convert (2026-07-19) — MULTI-container batch.
    // Each container: optional containerId (absent = the artboard-body root
    // level), a setRelative flag, and its children boxes. Total child count is
    // capped across the batch.
    let containersSpec: ConvertContainerSpec[] | undefined;
    if (input.containers !== undefined) {
      if (!Array.isArray(input.containers) || input.containers.length === 0) {
        return { ok: false, status: 400, error: 'invalid containers' };
      }
      if (input.containers.length > 200) {
        return { ok: false, status: 400, error: 'too many containers' };
      }
      containersSpec = [];
      let total = 0;
      for (const c of input.containers as Array<Record<string, unknown>>) {
        let containerId: string | undefined;
        if (c?.containerId !== undefined && c.containerId !== null) {
          const cid = typeof c.containerId === 'string' ? c.containerId.trim() : '';
          if (!CD_ID_RE.test(cid)) {
            return {
              ok: false,
              status: 400,
              error: `invalid container data-cd-id (${String(c.containerId).slice(0, 64)})`,
            };
          }
          containerId = cid;
        }
        const kids = parseChildren(c?.children);
        if (typeof kids === 'string') return { ok: false, status: 400, error: kids };
        total += kids.length;
        if (total > 500) return { ok: false, status: 400, error: 'too many children' };
        let freezeSize: { width: number; height: number } | undefined;
        if (c?.freezeSize && typeof c.freezeSize === 'object') {
          const fw = num((c.freezeSize as Record<string, unknown>).width);
          const fh = num((c.freezeSize as Record<string, unknown>).height);
          if (fw !== null && fh !== null) freezeSize = { width: fw, height: fh };
        }
        containersSpec.push({
          containerId,
          containerIdIndex: Number.isInteger(c?.containerIdIndex)
            ? (c.containerIdIndex as number)
            : undefined,
          containerSetRelative: c?.containerSetRelative === true,
          ...(freezeSize ? { freezeSize } : {}),
          children: kids,
        });
      }
    }

    // Legacy single-container shape (the element context-menu action).
    let containerId = '';
    let containerIdIndex: number | undefined;
    let containerSetRelative = false;
    let children: ConvertChildBox[] = [];
    if (!containersSpec) {
      containerId = typeof input.containerId === 'string' ? input.containerId.trim() : '';
      if (!CD_ID_RE.test(containerId)) {
        return { ok: false, status: 400, error: 'invalid container data-cd-id' };
      }
      containerIdIndex = Number.isInteger(input.containerIdIndex)
        ? (input.containerIdIndex as number)
        : undefined;
      containerSetRelative = input.containerSetRelative === true;
      if (Array.isArray(input.children) && input.children.length > 500) {
        return { ok: false, status: 400, error: 'too many children' };
      }
      const kids = parseChildren(input.children);
      if (typeof kids === 'string') return { ok: false, status: 400, error: kids };
      children = kids;
    }
    const rel = path.relative(paths.designRoot, r.abs);
    ctx.bus.emit('activity:suppress', rel);
    try {
      const before = await Bun.file(r.abs).text();
      if (before.length > MAX_CANVAS_SOURCE) {
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: false, status: 413, error: 'canvas source too large' };
      }
      // feature-4 TRUE FLATTEN — validated dissolve list (batch shape only).
      let dissolve: string[] | undefined;
      if (input.dissolve !== undefined) {
        if (!Array.isArray(input.dissolve) || input.dissolve.length > 200) {
          return { ok: false, status: 400, error: 'invalid dissolve list' };
        }
        dissolve = [];
        for (const d of input.dissolve) {
          const id = typeof d === 'string' ? d.trim() : '';
          if (!CD_ID_RE.test(id)) {
            return { ok: false, status: 400, error: 'invalid dissolve data-cd-id' };
          }
          dissolve.push(id);
        }
      }
      // p8-lock-reasons — every container, child and dissolved wrapper this write rewrites
      const lockedConv = await lockedTarget(r.abs, [
        ...(containersSpec
          ? containersSpec.flatMap((c) => [
              ...(c.containerId ? [{ id: c.containerId, occurrence: c.containerIdIndex }] : []),
              ...c.children.map((k) => ({ id: k.id, occurrence: k.idIndex })),
            ])
          : [
              { id: containerId, occurrence: containerIdIndex },
              ...children.map((k) => ({ id: k.id, occurrence: k.idIndex })),
            ]),
        ...(dissolve ?? []),
      ]);
      if (lockedConv) {
        ctx.bus.emit('activity:unsuppress', rel);
        return lockedConv;
      }
      const label = 'Placed everything freely';
      const res = await sayingWrites(before, label, () =>
        convertToAbsolute(
          r.abs,
          containersSpec
            ? { allowShared: input.allowShared === true, containers: containersSpec, dissolve }
            : {
                containerId,
                containerIdIndex,
                containerSetRelative,
                allowShared: input.allowShared === true,
                children,
              }
        )
      );
      const after = res.source;
      if (!res.changed || after === before) {
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: true };
      }
      try {
        await history.writeSnapshot(rel, before, 'pre-convert-absolute');
      } catch {
        /* snapshot best-effort */
      }
      return { ok: true, seq: logEdit(rel, r.abs, before, after, label) };
    } catch (err) {
      ctx.bus.emit('activity:unsuppress', rel);
      return {
        ok: false,
        status: err instanceof CanvasEditError ? 422 : 500,
        error: err instanceof Error ? err.message : 'convert-to-absolute failed',
      };
    }
  }

  /**
   * feature-4 detach-component (2026-07-19) — clone the component definition
   * under a fresh name + repoint THIS usage at the clone, so subsequent edits
   * stay local to this instance. Whole-file undo seq (Stage-I lane).
   */
  async function detachComponentOp(input: {
    canvas?: unknown;
    id?: unknown;
    idIndex?: unknown;
    /** the artboard `idIndex` counts in */
    artboard?: unknown;
  }): Promise<
    | { ok: true; detachedName: string; seq?: number }
    | { ok: false; status: number; error: string; code?: 'locked' }
  > {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    if (!takeStructuralToken()) return RATE_LIMITED;
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    if (!CD_ID_RE.test(id)) return { ok: false, status: 400, error: 'invalid data-cd-id' };
    const idIndex = Number.isInteger(input.idIndex) ? (input.idIndex as number) : undefined;
    const placed = typeof input.artboard === 'string' && input.artboard !== '';
    const usage = placed
      ? writeIdsInArtboard(
          r.abs,
          await Bun.file(r.abs)
            .text()
            .catch(() => ''),
          [{ id, artboard: input.artboard as string, index: idIndex ?? 0 }],
          'whole'
        )[0]
      : undefined;
    const at = usage && usage !== id ? { id: usage } : { id, occurrence: idIndex ?? 0 };
    const lockedDetach = await lockedTarget(r.abs, [at]);
    if (lockedDetach) return lockedDetach;
    const rel = path.relative(paths.designRoot, r.abs);
    ctx.bus.emit('activity:suppress', rel);
    try {
      const before = await Bun.file(r.abs).text();
      if (before.length > MAX_CANVAS_SOURCE) {
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: false, status: 413, error: 'canvas source too large to grow' };
      }
      const res = await sayingWrites(before, 'Detached an instance', () =>
        detachComponent(r.abs, at.id, at.occurrence)
      );
      const after = res.source;
      if (!res.changed || after === before) {
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: true, detachedName: res.detachedName };
      }
      try {
        await history.writeSnapshot(rel, before, 'pre-detach-component');
      } catch {
        /* snapshot best-effort */
      }
      return {
        ok: true,
        detachedName: res.detachedName,
        seq: logEdit(rel, r.abs, before, after, 'Detached an instance'),
      };
    } catch (err) {
      ctx.bus.emit('activity:unsuppress', rel);
      return {
        ok: false,
        status: err instanceof CanvasEditError ? 422 : 500,
        error: err instanceof Error ? err.message : 'detach failed',
      };
    }
  }

  /** Insert a new empty artboard (id/label/width/height) after the last one. */
  async function insertArtboardOp(input: {
    canvas?: unknown;
    id?: unknown;
    label?: unknown;
    width?: unknown;
    height?: unknown;
  }): Promise<
    { ok: true; artboardId: string; seq?: number } | { ok: false; status: number; error: string }
  > {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    if (!takeStructuralToken()) return RATE_LIMITED;
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    if (!/^[A-Za-z][\w-]{0,63}$/.test(id)) {
      return { ok: false, status: 400, error: 'invalid artboard id' };
    }
    const label = typeof input.label === 'string' ? input.label.slice(0, 120) : id;
    const width = Number.isFinite(Number(input.width))
      ? Math.max(64, Math.min(8192, Math.round(Number(input.width))))
      : 0;
    const height = Number.isFinite(Number(input.height))
      ? Math.max(64, Math.min(8192, Math.round(Number(input.height))))
      : 0;
    if (!width || !height) return { ok: false, status: 400, error: 'width and height required' };
    const rel = path.relative(paths.designRoot, r.abs);
    ctx.bus.emit('activity:suppress', rel);
    try {
      const before = await Bun.file(r.abs).text();
      if (before.length > MAX_CANVAS_SOURCE) {
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: false, status: 413, error: 'canvas source too large to grow' };
      }
      // #164 B4 — the op says its bytes like delete/insert-element: the person's edit, or (inside an AI
      // route's write claim) the run's, never an `outside` change the watcher had to guess
      const res = await sayingWrites(before, 'Added an artboard', () =>
        insertArtboard(r.abs, { id, label, width, height })
      );
      const after = await Bun.file(r.abs).text();
      if (after === before) {
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: true, artboardId: res.artboardId };
      }
      try {
        await history.writeSnapshot(rel, before, 'pre-insert-artboard');
      } catch {
        /* snapshot best-effort */
      }
      const seq = logUndo(r.abs, before, after);
      noteSourceWritten(rel, after, 'Added an artboard');
      return { ok: true, artboardId: res.artboardId, seq };
    } catch (err) {
      ctx.bus.emit('activity:unsuppress', rel);
      return {
        ok: false,
        status: err instanceof CanvasEditError ? 422 : 500,
        error: err instanceof Error ? err.message : 'insert-artboard failed',
      };
    }
  }

  /**
   * Duplicate an artboard at a new width (feature-3-web-artboards T3,
   * "Duplicate at width…") — clones id/label/width, everything else
   * (kind/guides/print/style/children) carries over verbatim.
   */
  async function duplicateArtboardOp(input: {
    canvas?: unknown;
    artboardId?: unknown;
    width?: unknown;
  }): Promise<
    { ok: true; artboardId: string; seq?: number } | { ok: false; status: number; error: string }
  > {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    if (!takeStructuralToken()) return RATE_LIMITED;
    const artboardId = typeof input.artboardId === 'string' ? input.artboardId.trim() : '';
    if (!/^[A-Za-z][\w-]{0,63}$/.test(artboardId)) {
      return { ok: false, status: 400, error: 'invalid artboardId' };
    }
    const width = Number.isFinite(Number(input.width))
      ? Math.max(64, Math.min(8192, Math.round(Number(input.width))))
      : 0;
    if (!width) return { ok: false, status: 400, error: 'width required' };
    const rel = path.relative(paths.designRoot, r.abs);
    ctx.bus.emit('activity:suppress', rel);
    try {
      const before = await Bun.file(r.abs).text();
      if (before.length > MAX_CANVAS_SOURCE) {
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: false, status: 413, error: 'canvas source too large to grow' };
      }
      const res = await sayingWrites(before, 'Duplicated an artboard', () =>
        duplicateArtboard(r.abs, artboardId, width)
      );
      const after = await Bun.file(r.abs).text();
      if (after === before) {
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: true, artboardId: res.artboardId };
      }
      try {
        await history.writeSnapshot(rel, before, 'pre-duplicate-artboard');
      } catch {
        /* snapshot best-effort */
      }
      return {
        ok: true,
        artboardId: res.artboardId,
        seq: logEdit(rel, r.abs, before, after, 'Duplicated an artboard'),
      };
    } catch (err) {
      ctx.bus.emit('activity:unsuppress', rel);
      return {
        ok: false,
        status: err instanceof CanvasEditError ? 422 : 500,
        error: err instanceof Error ? err.message : 'duplicate-artboard failed',
      };
    }
  }

  /** Free-hand artboard resize (D4) — write width/height NUMERIC props (DDR-027). */
  async function resizeArtboardOp(input: {
    canvas?: unknown;
    artboardId?: unknown;
    width?: unknown;
    height?: unknown;
  }): Promise<{ ok: true; seq?: number } | { ok: false; status: number; error: string }> {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    if (!takeStructuralToken()) return RATE_LIMITED;
    const artboardId = typeof input.artboardId === 'string' ? input.artboardId.trim() : '';
    if (!/^[A-Za-z][\w-]{0,63}$/.test(artboardId)) {
      return { ok: false, status: 400, error: 'invalid artboard id' };
    }
    const dim = (v: unknown): number | undefined =>
      Number.isFinite(Number(v)) ? Math.max(64, Math.min(8192, Math.round(Number(v)))) : undefined;
    const width = dim(input.width);
    const height = dim(input.height);
    if (width == null && height == null) {
      return { ok: false, status: 400, error: 'width or height required' };
    }
    const lockedBoardAnswer = await lockedBoard(r.abs, artboardId || undefined);
    if (lockedBoardAnswer) return lockedBoardAnswer;
    const rel = path.relative(paths.designRoot, r.abs);
    ctx.bus.emit('activity:suppress', rel);
    try {
      const before = await Bun.file(r.abs).text();
      announceOp(r.abs, rel, before, {
        kind: 'artboard',
        fn: 'resize',
        artboardId,
        args: [width, height],
      });
      await sayingWrites(before, 'Resized an artboard', () =>
        resizeArtboard(r.abs, artboardId, width, height)
      );
      const after = await Bun.file(r.abs).text();
      if (after === before) {
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: true };
      }
      try {
        await history.writeSnapshot(rel, before, 'pre-resize-artboard');
      } catch {
        /* snapshot best-effort */
      }
      return { ok: true, seq: logEdit(rel, r.abs, before, after, 'Resized an artboard') };
    } catch (err) {
      ctx.bus.emit('activity:unsuppress', rel);
      return {
        ok: false,
        status: err instanceof CanvasEditError ? 422 : 500,
        error: err instanceof Error ? err.message : 'resize-artboard failed',
      };
    }
  }

  /** Toggle an artboard's Hug/Fixed height sizing mode (CSS-panel control). */
  async function setArtboardHugOp(input: {
    canvas?: unknown;
    artboardId?: unknown;
    fixed?: unknown;
    freezeHeight?: unknown;
  }): Promise<{ ok: true; seq?: number } | { ok: false; status: number; error: string }> {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    if (!takeStructuralToken()) return RATE_LIMITED;
    const artboardId = typeof input.artboardId === 'string' ? input.artboardId.trim() : '';
    if (!/^[A-Za-z][\w-]{0,63}$/.test(artboardId)) {
      return { ok: false, status: 400, error: 'invalid artboard id' };
    }
    if (typeof input.fixed !== 'boolean') {
      return { ok: false, status: 400, error: 'fixed (boolean) required' };
    }
    const fixed = input.fixed;
    const freezeHeight = Number.isFinite(Number(input.freezeHeight))
      ? Math.max(64, Math.min(8192, Math.round(Number(input.freezeHeight))))
      : undefined;
    const lockedBoardAnswer = await lockedBoard(r.abs, artboardId || undefined);
    if (lockedBoardAnswer) return lockedBoardAnswer;
    const rel = path.relative(paths.designRoot, r.abs);
    ctx.bus.emit('activity:suppress', rel);
    try {
      const before = await Bun.file(r.abs).text();
      announceOp(r.abs, rel, before, {
        kind: 'artboard',
        fn: 'hug',
        artboardId,
        args: [fixed, freezeHeight],
      });
      await sayingWrites(before, 'Changed how tall an artboard is', () =>
        setArtboardHug(r.abs, artboardId, fixed, freezeHeight)
      );
      const after = await Bun.file(r.abs).text();
      if (after === before) {
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: true };
      }
      try {
        await history.writeSnapshot(rel, before, 'pre-set-artboard-hug');
      } catch {
        /* snapshot best-effort */
      }
      return {
        ok: true,
        seq: logEdit(rel, r.abs, before, after, 'Changed how tall an artboard is'),
      };
    } catch (err) {
      ctx.bus.emit('activity:unsuppress', rel);
      return {
        ok: false,
        status: err instanceof CanvasEditError ? 422 : 500,
        error: err instanceof Error ? err.message : 'set-artboard-hug failed',
      };
    }
  }

  const ARTBOARD_KIND_VALUES = new Set(['digital', 'print', 'web', 'video']);

  /** Kind-switch surfaces (T8): context menu + Inspector picker. */
  async function setArtboardKindOp(input: {
    canvas?: unknown;
    artboardId?: unknown;
    kind?: unknown;
  }): Promise<{ ok: true; seq?: number } | { ok: false; status: number; error: string }> {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    if (!takeStructuralToken()) return RATE_LIMITED;
    const artboardId = typeof input.artboardId === 'string' ? input.artboardId.trim() : '';
    if (!/^[A-Za-z][\w-]{0,63}$/.test(artboardId)) {
      return { ok: false, status: 400, error: 'invalid artboard id' };
    }
    let kind: string | null;
    if (input.kind === null) {
      kind = null;
    } else if (typeof input.kind === 'string' && ARTBOARD_KIND_VALUES.has(input.kind)) {
      kind = input.kind;
    } else {
      return { ok: false, status: 400, error: 'invalid kind' };
    }
    const lockedBoardAnswer = await lockedBoard(r.abs, artboardId || undefined);
    if (lockedBoardAnswer) return lockedBoardAnswer;
    const rel = path.relative(paths.designRoot, r.abs);
    ctx.bus.emit('activity:suppress', rel);
    try {
      const before = await Bun.file(r.abs).text();
      announceOp(r.abs, rel, before, { kind: 'artboard', fn: 'kind', artboardId, args: [kind] });
      await sayingWrites(before, 'Changed an artboard’s kind', () =>
        setArtboardKind(r.abs, artboardId, kind)
      );
      const after = await Bun.file(r.abs).text();
      if (after === before) {
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: true };
      }
      try {
        await history.writeSnapshot(rel, before, 'pre-set-artboard-kind');
      } catch {
        /* snapshot best-effort */
      }
      return { ok: true, seq: logEdit(rel, r.abs, before, after, 'Changed an artboard’s kind') };
    } catch (err) {
      ctx.bus.emit('activity:unsuppress', rel);
      return {
        ok: false,
        status: err instanceof CanvasEditError ? 422 : 500,
        error: err instanceof Error ? err.message : 'set-artboard-kind failed',
      };
    }
  }

  /** Rename an artboard (plan T25/L08 — double-click its name). */
  async function setArtboardLabelOp(input: {
    canvas?: unknown;
    artboardId?: unknown;
    label?: unknown;
  }): Promise<{ ok: true; seq?: number } | { ok: false; status: number; error: string }> {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    if (!takeStructuralToken()) return RATE_LIMITED;
    const artboardId = typeof input.artboardId === 'string' ? input.artboardId.trim() : '';
    if (!/^[A-Za-z][\w-]{0,63}$/.test(artboardId)) {
      return { ok: false, status: 400, error: 'invalid artboard id' };
    }
    if (typeof input.label !== 'string' || !input.label.trim()) {
      return { ok: false, status: 400, error: 'name is required' };
    }
    const label = input.label;
    const lockedBoardAnswer = await lockedBoard(r.abs, artboardId || undefined);
    if (lockedBoardAnswer) return lockedBoardAnswer;
    const rel = path.relative(paths.designRoot, r.abs);
    ctx.bus.emit('activity:suppress', rel);
    try {
      const before = await Bun.file(r.abs).text();
      announceOp(r.abs, rel, before, { kind: 'artboard', fn: 'label', artboardId, args: [label] });
      // #164 B4 — says its bytes (see insertArtboardOp)
      await sayingWrites(before, 'Renamed an artboard', () =>
        setArtboardLabel(r.abs, artboardId, label)
      );
      const after = await Bun.file(r.abs).text();
      if (after === before) {
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: true };
      }
      try {
        await history.writeSnapshot(rel, before, 'pre-set-artboard-label');
      } catch {
        /* snapshot best-effort */
      }
      const seq = logUndo(r.abs, before, after);
      noteSourceWritten(rel, after, 'Renamed an artboard');
      return { ok: true, seq };
    } catch (err) {
      ctx.bus.emit('activity:unsuppress', rel);
      return {
        ok: false,
        status: err instanceof CanvasEditError ? 422 : 500,
        error: err instanceof Error ? err.message : 'set-artboard-label failed',
      };
    }
  }

  const MAX_GUIDES_JSON_BYTES = 4096;

  /** Generic layout guides (T5) — Inspector/skill writer. Replace-whole-prop,
   *  never a deep merge (see applySetArtboardGuides's own doc comment). */
  async function setArtboardGuidesOp(input: {
    canvas?: unknown;
    artboardId?: unknown;
    guides?: unknown;
  }): Promise<{ ok: true; seq?: number } | { ok: false; status: number; error: string }> {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    if (!takeStructuralToken()) return RATE_LIMITED;
    const artboardId = typeof input.artboardId === 'string' ? input.artboardId.trim() : '';
    if (!/^[A-Za-z][\w-]{0,63}$/.test(artboardId)) {
      return { ok: false, status: 400, error: 'invalid artboard id' };
    }
    let guides: Record<string, unknown> | null;
    if (input.guides === null) {
      guides = null;
    } else if (
      input.guides &&
      typeof input.guides === 'object' &&
      !Array.isArray(input.guides) &&
      JSON.stringify(input.guides).length <= MAX_GUIDES_JSON_BYTES
    ) {
      guides = input.guides as Record<string, unknown>;
    } else {
      return { ok: false, status: 400, error: 'invalid guides' };
    }
    const lockedBoardAnswer = await lockedBoard(r.abs, artboardId || undefined);
    if (lockedBoardAnswer) return lockedBoardAnswer;
    const rel = path.relative(paths.designRoot, r.abs);
    ctx.bus.emit('activity:suppress', rel);
    try {
      const before = await Bun.file(r.abs).text();
      announceOp(r.abs, rel, before, {
        kind: 'artboard',
        fn: 'guides',
        artboardId,
        args: [guides],
      });
      await sayingWrites(before, 'Changed layout guides', () =>
        setArtboardGuides(r.abs, artboardId, guides)
      );
      const after = await Bun.file(r.abs).text();
      if (after === before) {
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: true };
      }
      try {
        await history.writeSnapshot(rel, before, 'pre-set-artboard-guides');
      } catch {
        /* snapshot best-effort */
      }
      return { ok: true, seq: logEdit(rel, r.abs, before, after, 'Changed layout guides') };
    } catch (err) {
      ctx.bus.emit('activity:unsuppress', rel);
      return {
        ok: false,
        status: err instanceof CanvasEditError ? 422 : 500,
        error: err instanceof Error ? err.message : 'set-artboard-guides failed',
      };
    }
  }

  const PRINT_ORIENTATION_VALUES = new Set(['portrait', 'landscape']);

  function isFiniteMmOrUndefined(v: unknown): v is number | undefined {
    return (
      v === undefined ||
      (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_PRINT_MM)
    );
  }

  /**
   * feature-2-print-artboards T2 — paper/orientation/bleed/margins. Replace-
   * whole-prop (see applySetArtboardPrint's own doc comment) — the caller
   * sends the full merged object, not a delta. `print: null` clears the
   * prop. Shape validation lives HERE (canvas-edit.ts stays generic
   * Record<string, unknown> AST surgery, same split as setArtboardGuidesOp).
   */
  async function setArtboardPrintOp(input: {
    canvas?: unknown;
    artboardId?: unknown;
    print?: unknown;
  }): Promise<{ ok: true; seq?: number } | { ok: false; status: number; error: string }> {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    if (!takeStructuralToken()) return RATE_LIMITED;
    const artboardId = typeof input.artboardId === 'string' ? input.artboardId.trim() : '';
    if (!/^[A-Za-z][\w-]{0,63}$/.test(artboardId)) {
      return { ok: false, status: 400, error: 'invalid artboard id' };
    }
    let print: Record<string, unknown> | null;
    if (input.print === null) {
      print = null;
    } else if (input.print && typeof input.print === 'object' && !Array.isArray(input.print)) {
      const p = input.print as Record<string, unknown>;
      if (typeof p.paper !== 'string' || !getPaperPreset(p.paper)) {
        return { ok: false, status: 400, error: 'invalid or unknown paper preset' };
      }
      if (p.orientation !== undefined && !PRINT_ORIENTATION_VALUES.has(p.orientation as string)) {
        return { ok: false, status: 400, error: 'invalid orientation' };
      }
      if (!isFiniteMmOrUndefined(p.bleedMm)) {
        return { ok: false, status: 400, error: 'invalid bleedMm' };
      }
      if (p.marginsMm !== undefined) {
        if (typeof p.marginsMm !== 'object' || p.marginsMm === null || Array.isArray(p.marginsMm)) {
          return { ok: false, status: 400, error: 'invalid marginsMm' };
        }
        const m = p.marginsMm as Record<string, unknown>;
        for (const side of ['top', 'right', 'bottom', 'left']) {
          if (!isFiniteMmOrUndefined(m[side])) {
            return { ok: false, status: 400, error: `invalid marginsMm.${side}` };
          }
        }
      }
      print = p;
    } else {
      return { ok: false, status: 400, error: 'invalid print' };
    }
    const lockedBoardAnswer = await lockedBoard(r.abs, artboardId || undefined);
    if (lockedBoardAnswer) return lockedBoardAnswer;
    const rel = path.relative(paths.designRoot, r.abs);
    ctx.bus.emit('activity:suppress', rel);
    try {
      const before = await Bun.file(r.abs).text();
      await sayingWrites(before, 'Changed print settings', () =>
        setArtboardPrint(r.abs, artboardId, print)
      );
      const after = await Bun.file(r.abs).text();
      if (after === before) {
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: true };
      }
      try {
        await history.writeSnapshot(rel, before, 'pre-set-artboard-print');
      } catch {
        /* snapshot best-effort */
      }
      return { ok: true, seq: logEdit(rel, r.abs, before, after, 'Changed print settings') };
    } catch (err) {
      ctx.bus.emit('activity:unsuppress', rel);
      return {
        ok: false,
        status: err instanceof CanvasEditError ? 422 : 500,
        error: err instanceof Error ? err.message : 'set-artboard-print failed',
      };
    }
  }

  const ARTBOARD_LAYOUT_VALUES = new Set(['block', 'flex-col', 'flex-row', 'grid']);

  /** Set artboard "more settings" — background / padding / layout / gap. */
  async function setArtboardStyleOp(input: {
    canvas?: unknown;
    artboardId?: unknown;
    background?: unknown;
    padding?: unknown;
    layout?: unknown;
    gap?: unknown;
  }): Promise<{ ok: true; seq?: number } | { ok: false; status: number; error: string }> {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    if (!takeStructuralToken()) return RATE_LIMITED;
    const artboardId = typeof input.artboardId === 'string' ? input.artboardId.trim() : '';
    if (!/^[A-Za-z][\w-]{0,63}$/.test(artboardId)) {
      return { ok: false, status: 400, error: 'invalid artboard id' };
    }
    const patch: {
      background?: string | null;
      padding?: number | string | null;
      layout?: string | null;
      gap?: number | string | null;
    } = {};
    if ('background' in input) {
      if (input.background === null) patch.background = null;
      else if (typeof input.background === 'string' && input.background.length <= 256) {
        patch.background = input.background;
      } else {
        return { ok: false, status: 400, error: 'invalid background' };
      }
    }
    if ('layout' in input) {
      if (input.layout === null) patch.layout = null;
      else if (typeof input.layout === 'string' && ARTBOARD_LAYOUT_VALUES.has(input.layout)) {
        patch.layout = input.layout;
      } else {
        return { ok: false, status: 400, error: 'invalid layout' };
      }
    }
    // Dogfood (artboard panel ↔ shared inspector controls) — padding/gap
    // accept a design-token binding alongside raw px. STRICT single-var shape
    // (not a free-form CSS string like `background`): the value lands in a
    // JSX prop AND in `.dc-artboard-body`'s inline style, so anything beyond
    // one `var(--…)` reference is rejected rather than round-tripped.
    const BOX_TOKEN_RE = /^var\(--[a-zA-Z0-9_-]{1,64}\)$/;
    const clampBoxDim = (v: unknown): number | string | null | undefined => {
      if (v === null) return null;
      if (v === undefined) return undefined;
      if (typeof v === 'string' && BOX_TOKEN_RE.test(v)) return v;
      return Number.isFinite(Number(v)) ? Math.max(0, Math.min(512, Math.round(Number(v)))) : NaN;
    };
    if ('padding' in input) {
      const p = clampBoxDim(input.padding);
      if (typeof p === 'number' && Number.isNaN(p))
        return { ok: false, status: 400, error: 'invalid padding' };
      patch.padding = p;
    }
    if ('gap' in input) {
      const g = clampBoxDim(input.gap);
      if (typeof g === 'number' && Number.isNaN(g))
        return { ok: false, status: 400, error: 'invalid gap' };
      patch.gap = g;
    }
    if (Object.keys(patch).length === 0) {
      return { ok: false, status: 400, error: 'no style props given' };
    }
    const lockedBoardAnswer = await lockedBoard(r.abs, artboardId || undefined);
    if (lockedBoardAnswer) return lockedBoardAnswer;
    const rel = path.relative(paths.designRoot, r.abs);
    ctx.bus.emit('activity:suppress', rel);
    try {
      const before = await Bun.file(r.abs).text();
      announceOp(r.abs, rel, before, { kind: 'artboard', fn: 'style', artboardId, args: [patch] });
      await sayingWrites(before, 'Changed an artboard’s look', () =>
        setArtboardStyle(r.abs, artboardId, patch)
      );
      const after = await Bun.file(r.abs).text();
      if (after === before) {
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: true };
      }
      try {
        await history.writeSnapshot(rel, before, 'pre-set-artboard-style');
      } catch {
        /* snapshot best-effort */
      }
      return { ok: true, seq: logEdit(rel, r.abs, before, after, 'Changed an artboard’s look') };
    } catch (err) {
      ctx.bus.emit('activity:unsuppress', rel);
      return {
        ok: false,
        status: err instanceof CanvasEditError ? 422 : 500,
        error: err instanceof Error ? err.message : 'set-artboard-style failed',
      };
    }
  }

  /** Duplicate an element (Cmd+D) — insert a copy as the next sibling. */
  async function duplicateElementOp(input: {
    canvas?: unknown;
    id?: unknown;
    idIndex?: unknown;
  }): Promise<
    { ok: true; newId: string | null; seq?: number } | { ok: false; status: number; error: string }
  > {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    if (!takeStructuralToken()) return RATE_LIMITED;
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    if (!CD_ID_RE.test(id)) return { ok: false, status: 400, error: 'invalid data-cd-id' };
    const idIndex = Number.isInteger(input.idIndex) ? (input.idIndex as number) : undefined;
    const rel = path.relative(paths.designRoot, r.abs);
    ctx.bus.emit('activity:suppress', rel);
    try {
      const before = await Bun.file(r.abs).text();
      if (before.length > MAX_CANVAS_SOURCE) {
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: false, status: 413, error: 'canvas source too large to grow' };
      }
      announceOp(r.abs, rel, before, {
        kind: 'duplicate',
        id,
        ...(idIndex !== undefined ? { occurrence: idIndex } : {}),
      });
      const res = await sayingWrites(before, 'Duplicated an object', () =>
        duplicateElement(r.abs, id, idIndex)
      );
      const after = await Bun.file(r.abs).text();
      if (after === before) {
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: true, newId: res.newId };
      }
      try {
        await history.writeSnapshot(rel, before, 'pre-duplicate-element');
      } catch {
        /* snapshot best-effort */
      }
      const seq = logUndo(r.abs, before, after);
      noteSourceWritten(rel, after, 'Duplicated an object');
      return { ok: true, newId: res.newId, seq };
    } catch (err) {
      ctx.bus.emit('activity:unsuppress', rel);
      return {
        ok: false,
        status: err instanceof CanvasEditError ? 422 : 500,
        error: err instanceof Error ? err.message : 'duplicate failed',
      };
    }
  }

  /** Delete an artboard by its `id` prop (Backspace / context-menu on a frame). */
  async function deleteArtboardOp(input: {
    canvas?: unknown;
    artboardId?: unknown;
  }): Promise<{ ok: true; seq?: number } | { ok: false; status: number; error: string }> {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    if (!takeStructuralToken()) return RATE_LIMITED;
    const artboardId = typeof input.artboardId === 'string' ? input.artboardId.trim() : '';
    if (!/^[A-Za-z][\w-]{0,63}$/.test(artboardId)) {
      return { ok: false, status: 400, error: 'invalid artboard id' };
    }
    const lockedBoardAnswer = await lockedBoard(r.abs, artboardId || undefined);
    if (lockedBoardAnswer) return lockedBoardAnswer;
    const rel = path.relative(paths.designRoot, r.abs);
    ctx.bus.emit('activity:suppress', rel);
    try {
      const before = await Bun.file(r.abs).text();
      await sayingWrites(before, 'Deleted an artboard', () => deleteArtboard(r.abs, artboardId));
      const after = await Bun.file(r.abs).text();
      if (after === before) {
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: true };
      }
      try {
        await history.writeSnapshot(rel, before, 'pre-delete-artboard');
      } catch {
        /* snapshot best-effort */
      }
      return { ok: true, seq: logEdit(rel, r.abs, before, after, 'Deleted an artboard') };
    } catch (err) {
      ctx.bus.emit('activity:unsuppress', rel);
      return {
        ok: false,
        status: err instanceof CanvasEditError ? 422 : 500,
        error: err instanceof Error ? err.message : 'delete-artboard failed',
      };
    }
  }

  /**
   * Edit-scope verdict for the INV-3 predictability badge (Stage H). READ-only —
   * parses the canvas + returns whether an edit to `id` is local or shared. No
   * write, no undo, no rate-cap (a mere parse the shell runs on selection). The
   * client supplies `rendered` = the DOM occurrence count of the cd-id so the
   * `.map()` case is honest.
   */
  async function editScopeOp(input: {
    canvas?: unknown;
    id?: unknown;
    rendered?: unknown;
  }): Promise<({ ok: true } & EditScope) | { ok: false; status: number; error: string }> {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    if (!CD_ID_RE.test(id)) return { ok: false, status: 400, error: 'invalid data-cd-id' };
    const rendered = Number.isFinite(Number(input.rendered))
      ? Math.max(1, Math.round(Number(input.rendered)))
      : 1;
    try {
      const source = await Bun.file(r.abs).text();
      const scope = resolveEditScope(r.abs, source, id, rendered);
      return { ok: true, ...scope };
    } catch (err) {
      return { ok: false, status: 500, error: err instanceof Error ? err.message : 'scope failed' };
    }
  }

  /**
   * feature-4 T7a (layers purple instances) — the component map for the shell's
   * Layers panel: `{ [cdId]: { component, root, usages } }` for every element
   * that renders through an instantiated component. READ-only parse (same
   * posture as editScopeOp).
   */
  async function componentMapOp(input: {
    canvas?: unknown;
  }): Promise<
    | { ok: true; map: Record<string, { component: string; root: boolean; usages: number }> }
    | { ok: false; status: number; error: string }
  > {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    try {
      const file = Bun.file(r.abs);
      // Security fix (review fan-out, 2026-07-21) — this route is AUTO-fetched
      // by the shell on every canvas/artboard switch (no user action), unlike
      // the sibling edit-scope route it mirrors. Per this repo's hub-push
      // threat model (DDR-060), a peer could otherwise cost a collaborator
      // CPU/memory the moment they merely open a pathologically large synced
      // canvas — cap it the same way the structural-write ops cap `before`.
      if (file.size > MAX_CANVAS_SOURCE) {
        return { ok: false, status: 413, error: 'canvas source too large' };
      }
      const source = await file.text();
      return { ok: true, map: componentMapForCanvas(r.abs, source) };
    } catch (err) {
      return {
        ok: false,
        status: 500,
        error: err instanceof Error ? err.message : 'component map failed',
      };
    }
  }

  async function toggleHideOp(input: {
    canvas?: unknown;
    stableId?: unknown;
    artboardId?: unknown;
    contentHash?: unknown;
  }): Promise<
    { ok: true; hidden: boolean; seq?: number } | { ok: false; status: number; error: string }
  > {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    const stableId = typeof input.stableId === 'string' ? input.stableId : null;
    if (!stableId) return { ok: false, status: 400, error: 'stableId required' };
    const artboardId = typeof input.artboardId === 'string' ? input.artboardId : undefined;
    const contentHash = typeof input.contentHash === 'string' ? input.contentHash : undefined;
    const lockedBoardAnswer = await lockedBoard(r.abs, artboardId || undefined);
    if (lockedBoardAnswer) return lockedBoardAnswer;
    const rel = path.relative(paths.designRoot, r.abs);
    ctx.bus.emit('activity:suppress', rel);
    try {
      const before = await Bun.file(r.abs).text();
      const res = await sayingWrites(before, 'Hid or showed a clip', () =>
        toggleClipHidden(r.abs, artboardId, stableId, contentHash)
      );
      const after = await Bun.file(r.abs).text();
      if (after === before) {
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: true, hidden: res.hidden };
      }
      return {
        ok: true,
        hidden: res.hidden,
        seq: logEdit(rel, r.abs, before, after, 'Hid or showed a clip'),
      };
    } catch (err) {
      ctx.bus.emit('activity:unsuppress', rel);
      return {
        ok: false,
        status: err instanceof CanvasEditError ? 422 : 500,
        error: err instanceof Error ? err.message : 'hide failed',
      };
    }
  }

  async function editArraySrcOp(input: {
    canvas?: unknown;
    arrayName?: unknown;
    index?: unknown;
    field?: unknown;
    value?: unknown;
  }): Promise<{ ok: true; seq?: number } | { ok: false; status: number; error: string }> {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    const arrayName = typeof input.arrayName === 'string' ? input.arrayName : '';
    const field = typeof input.field === 'string' ? input.field : 'src';
    const index = Number.isInteger(input.index) ? (input.index as number) : -1;
    const value = typeof input.value === 'string' ? input.value : '';
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(arrayName)) {
      return { ok: false, status: 400, error: 'invalid array name' };
    }
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(field)) {
      return { ok: false, status: 400, error: 'invalid field' };
    }
    if (index < 0 || index > 500) return { ok: false, status: 400, error: 'invalid index' };
    if (!value.trim()) return { ok: false, status: 400, error: 'value required' };
    const rel = path.relative(paths.designRoot, r.abs);
    ctx.bus.emit('activity:suppress', rel);
    try {
      const before = await Bun.file(r.abs).text();
      // #164 B4 — says its bytes (see insertArtboardOp)
      await sayingWrites(before, 'Replaced media', () =>
        editArrayElementString(r.abs, arrayName, index, field, value)
      );
      const after = await Bun.file(r.abs).text();
      if (after === before) {
        ctx.bus.emit('activity:unsuppress', rel);
        return { ok: true };
      }
      const seq = logUndo(r.abs, before, after);
      noteSourceWritten(rel, after, 'Replaced media');
      return { ok: true, seq };
    } catch (err) {
      ctx.bus.emit('activity:unsuppress', rel);
      return {
        ok: false,
        status: err instanceof CanvasEditError ? 422 : 500,
        error: err instanceof Error ? err.message : 'edit failed',
      };
    }
  }

  async function reorderSequenceOp(input: {
    canvas?: unknown;
    artboardId?: unknown;
    stableId?: unknown;
    contentHash?: unknown;
    refStableId?: unknown;
    refContentHash?: unknown;
    position?: unknown;
    /** 'move' = the magnetic drag commit: a real series MOVE (any distance)
     *  instead of the legacy adjacent swap. */
    mode?: unknown;
  }): Promise<
    | { ok: true; stableId: string | null; seq?: number }
    | { ok: false; status: number; error: string }
  > {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    const stableId = typeof input.stableId === 'string' ? input.stableId : null;
    const refStableId = typeof input.refStableId === 'string' ? input.refStableId : null;
    if (!stableId || !refStableId) {
      return { ok: false, status: 400, error: 'stableId and refStableId required' };
    }
    const position: MovePosition = input.position === 'before' ? 'before' : 'after';
    const artboardId = typeof input.artboardId === 'string' ? input.artboardId : undefined;
    const contentHash = typeof input.contentHash === 'string' ? input.contentHash : undefined;
    const refContentHash =
      typeof input.refContentHash === 'string' ? input.refContentHash : undefined;
    const lockedBoardAnswer = await lockedBoard(r.abs, artboardId || undefined);
    if (lockedBoardAnswer) return lockedBoardAnswer;
    const rel = path.relative(paths.designRoot, r.abs);
    ctx.bus.emit('activity:suppress', rel);
    try {
      const before = await Bun.file(r.abs).text();
      const res = await sayingWrites(before, 'Moved a clip', () =>
        input.mode === 'move'
          ? seriesMove(
              r.abs,
              artboardId,
              stableId,
              contentHash,
              refStableId,
              refContentHash,
              position
            )
          : reorderClip(
              r.abs,
              artboardId,
              stableId,
              contentHash,
              refStableId,
              refContentHash,
              position
            )
      );
      const after = await Bun.file(r.abs).text();
      let seq: number | undefined;
      if (after === before) {
        ctx.bus.emit('activity:unsuppress', rel);
      } else {
        try {
          await history.writeSnapshot(rel, before, 'pre-reorder-clip');
        } catch {
          /* snapshot best-effort */
        }
        seq = logEdit(rel, r.abs, before, after, 'Moved a clip');
      }
      return { ok: true, stableId: res.stableId, seq };
    } catch (err) {
      ctx.bus.emit('activity:unsuppress', rel);
      return {
        ok: false,
        status: err instanceof CanvasEditError ? 422 : 500,
        error: err instanceof Error ? err.message : 'reorder failed',
      };
    }
  }

  async function compClips(input: { canvas?: unknown; artboardId?: unknown }) {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    const artboardId = typeof input.artboardId === 'string' ? input.artboardId : undefined;
    try {
      const source = await Bun.file(r.abs).text();
      const result = enumerateClips(r.abs, source, artboardId);
      // Strip the internal source offsets — the client addresses by stableId.
      const clips = result.clips.map(({ start: _s, end: _e, ...c }) => c);
      return {
        ok: true as const,
        compName: result.compName,
        artboardId: result.artboardId,
        fps: result.fps,
        durationInFrames: result.durationInFrames,
        clips,
        // DDR-150 dogfood #5 — loose media beds (audio/bg video) for replace.
        media: result.media,
      };
    } catch (err) {
      return {
        ok: false as const,
        status: err instanceof CanvasEditError ? 422 : 500,
        error: err instanceof Error ? err.message : 'enumerate failed',
      };
    }
  }

  async function reorderRevert(input: {
    canvas?: unknown;
    seq?: unknown;
    dir?: unknown;
  }): Promise<ReorderRevertResult> {
    const r = resolveCanvasAbs(input.canvas);
    if (!r.ok) return r;
    const dir = input.dir;
    if (dir !== 'undo' && dir !== 'redo') return { ok: false, status: 400, error: 'invalid dir' };
    const seq = typeof input.seq === 'number' ? input.seq : Number.NaN;
    const entry = Number.isInteger(seq) ? reorderLog.get(seq) : undefined;
    if (!entry || entry.abs !== r.abs) {
      return {
        ok: false,
        status: 404,
        error: 'reorder not found (server restarted or log rotated)',
      };
    }
    // p8-a1-save-hold — a revert to a canvas a running interpreter call names waits until the call is done
    // (+ settle); it then checks the canvas as it is (an AI write meanwhile makes it an honest 409)
    return saveHold().defer([r.abs], () => revertNow(r.abs, entry, dir));
  }

  async function revertNow(
    abs: string,
    entry: { abs: string; before: string; after: string; undoActionId?: string },
    dir: 'undo' | 'redo'
  ): Promise<ReorderRevertResult> {
    const r = { abs };
    try {
      const current = await Bun.file(r.abs).text();
      const expect = dir === 'undo' ? entry.after : entry.before;
      const write = dir === 'undo' ? entry.before : entry.after;
      // T26 — a project that saves through accepted revisions undoes the
      // ACTION this edit became: effect-aware, so a teammate's later change
      // elsewhere in the canvas neither blocks the undo nor gets reverted
      // with it (a whole-file swap could do only one of those).
      const runtime = ctx.syncControl?.current?.();
      if (runtime?.acceptedMode?.()) {
        const rel = path.relative(paths.repoRoot, r.abs);
        // Undo targets the edit's action; redo targets the undo that
        // reverted it (reverting a revert re-applies, effect-aware again).
        const actionId =
          dir === 'undo'
            ? (runtime.acceptedActionForContent?.(rel, entry.after) ?? null)
            : (entry.undoActionId ?? null);
        if (actionId) {
          const res = await runtime.acceptedUndo?.(actionId, dir === 'redo');
          if (res?.status === 'accepted' || res?.queued) {
            if (dir === 'undo') entry.undoActionId = res.actionId;
            else delete entry.undoActionId;
            return { ok: true, dir };
          }
          return {
            ok: false,
            status: 409,
            error:
              res?.code === 'base-conflict'
                ? 'someone changed the same thing since — undo skipped'
                : `undo refused (${res?.code ?? 'unknown'})`,
          };
        }
      }
      if (current !== expect) {
        return {
          ok: false,
          status: 409,
          error: 'canvas changed since this reorder — undo skipped',
        };
      }
      const rel = path.relative(paths.designRoot, r.abs);
      ctx.bus.emit('activity:suppress', rel);
      try {
        await Bun.write(r.abs, write);
      } catch (e) {
        ctx.bus.emit('activity:unsuppress', rel); // write failed — disarm the rim suppression
        throw e;
      }
      return { ok: true, dir };
    } catch {
      return { ok: false, status: 500, error: 'revert failed' };
    }
  }

  async function saveCanvasState(file: string, state: Record<string, unknown>) {
    if (!state || typeof state !== 'object') return;
    const safe: Record<string, unknown> = {};
    if (state.sections && typeof state.sections === 'object') safe.sections = state.sections;
    if (state.viewport && typeof state.viewport === 'object') {
      const v = state.viewport as { x?: number; y?: number; scale?: number };
      safe.viewport = {
        x: Number.isFinite(v.x) ? v.x : 0,
        y: Number.isFinite(v.y) ? v.y : 0,
        scale: Number.isFinite(v.scale) ? Math.min(8, Math.max(0.05, v.scale as number)) : 1,
      };
    }
    await Bun.write(canvasStatePath(file), JSON.stringify(safe, null, 2));
  }

  // ---------- Index data + System data ----------

  // #204 — one index build at a time per reader: a client that timed out and asked again joins the
  // build still running instead of starting another next to it (index-flight.ts). File events bump
  // it, so a build that started before a change is never handed to a later caller.
  const indexFlight = createSingleFlight<unknown>();
  ctx.bus.on('fs:any', () => indexFlight.bump());
  // #207 — on a desktop the expensive part (the canvas groups and what is derived from each
  // canvas) is kept between requests (index-cache.ts) and rebuilt only when something it reads
  // changes; a copy on disk answers the first request after a restart at once. A cell keeps the
  // per-request build: its listing also follows the hub's journal, which raises no file event.
  const canvasIndex = createIndexCache<CanvasIndexPart>({
    build: (early) => buildCanvasIndexPart(early),
    seed: () => readCanvasIndexSeed(canvasIndexSeedPath(), cfgIndexKey()),
    persist: (part) => scheduleCanvasIndexSeed(part),
    onError: (err) => console.warn('[index-data] background build failed:', err),
  });
  ctx.bus.on('fs:any', (rel: string) => {
    if (!isRootRuntimeRel(rel)) canvasIndex.invalidate();
  });
  // An API write announces itself before the disk event arrives, and the client reloads the tree
  // as soon as the write answers: the cache must already know (else it answers "fresh" from before).
  for (const e of CANVAS_INDEX_WRITE_EVENTS) ctx.bus.on(e, () => canvasIndex.invalidate());
  let seedTimer: ReturnType<typeof setTimeout> | null = null;
  let seedPending: CanvasIndexPart | null = null;
  function scheduleCanvasIndexSeed(part: CanvasIndexPart) {
    seedPending = part;
    if (seedTimer) return;
    seedTimer = setTimeout(() => {
      seedTimer = null;
      const p = seedPending;
      seedPending = null;
      if (p) writeCanvasIndexSeed(canvasIndexSeedPath(), p, cfgIndexKey());
    }, CANVAS_INDEX_SEED_DEBOUNCE_MS);
    (seedTimer as { unref?: () => void }).unref?.();
  }
  function canvasIndexSeedPath() {
    return path.join(projectDir(pidOf(paths.repoRoot)), 'tree.json');
  }
  /** What the cached part was built under: a config reload with other groups/systems is a miss. */
  function cfgIndexKey() {
    return JSON.stringify([
      paths.designRel,
      cfg.canvasGroups,
      cfg.designSystems ?? [],
      cfg.defaultDesignSystem ?? null,
    ]);
  }
  let cachedCfgKey = '';

  function buildIndexData(viewer?: { role?: string | null; fresh?: boolean; partial?: boolean }) {
    // A canvas-only session's answer is filtered by its own grants: never shared.
    if (!projectVisibility(ctx).current().full) return buildIndexDataNow(viewer);
    if (isWorkspaceMode())
      return indexFlight.run(`${viewer?.role ?? ''}|${currentSession()}`, () =>
        buildIndexDataNow(viewer)
      );
    const key = cfgIndexKey();
    if (key !== cachedCfgKey) {
      cachedCfgKey = key;
      canvasIndex.invalidate();
    }
    // Only the route (which always passes a viewer) may be answered from a previous run's copy; an
    // internal caller (S11.4 availability: "what is on this Mac") always waits for a real build.
    // #207 (list speed) — the tree loader asks `partial`: on the first open ever (no copy) it is
    // answered with the bare listing the build publishes before any content read.
    return canvasIndex
      .get({ fresh: viewer === undefined || viewer.fresh === true, partial: viewer?.partial })
      .then(({ value, stale, partial }) => assembleIndexData(value, viewer, stale, partial));
  }

  async function buildIndexDataNow(viewer?: { role?: string | null }) {
    return assembleIndexData(await buildCanvasIndexPart(), viewer, false);
  }

  /**
   * The canvas groups and everything derived per canvas — the slow, reader-independent part.
   * `early` gets the bare listing first: the groups as one walk of names (no file is read), with
   * nothing derived — no design system, kind, revision or import report.
   */
  async function buildCanvasIndexPart(
    early?: (listing: CanvasIndexPart) => void
  ): Promise<CanvasIndexPart> {
    const groups: CanvasIndexPart['groups'] = [];

    // DDR-093 — per-canvas design-system map (repo-relative canvas path → DS
    // name) so the client's canvasUrl() injects each UI canvas's OWN tokens
    // instead of unconditionally designSystems[0]. Populated from the canvas
    // groups below; returned on the payload and folded into the client cfg.
    const canvasDesignSystems: Record<string, string> = {};
    // S10.4 (V2-1.6 §5.8) — the revision a canvas was left on (`dsRev`), for the converted systems only:
    // an unconverted project builds none of this, and its payload is what it always was.
    // (read after the listing is out: a system's head is a content read)
    const readConvertedDs = () =>
      new Set(
        (cfg.designSystems ?? [])
          .filter((d) => readHead(path.join(paths.designRoot, d.path)).state === 'ok')
          .map((d) => d.name)
      );
    const canvasRevs: Record<string, { system: string; dsRev: string; kept?: string }> = {};
    // DDR-174 (T15) — surface a canvas's `.meta.json` `kind` in the file tree
    // when it's a value the user should notice at a glance (today: only
    // `reconstructed-experimental`, so this map stays empty on every project
    // that hasn't run `/design:import --reconstruct`). Piggybacks on the same
    // `loadCanvasMeta` call the DDR-093 DS-map loop below already makes for
    // non-path-owned (`ui/`) canvases — no extra I/O for the common case.
    const canvasKinds: Record<string, string> = {};
    // The names people typed that a file name cannot hold ("Úvodní obrazovka" in `Uvodni obrazovka.tsx`).
    const canvasTitles: Record<string, string> = {};
    // DDR-216 D7 adds `imported-figma`. The badge deliberately reads as
    // THIRD-PARTY CONTENT rather than as provenance-therefore-trustworthy: a
    // clean "imported from Figma" stamp otherwise makes the most
    // attacker-influenced artifact in the tree look like real design work, to a
    // human AND to `design-system-keeper` / the critic panel.
    const NOTABLE_KINDS = new Set(['reconstructed-experimental', 'imported-figma']);
    const defaultDs = cfg.defaultDesignSystem || cfg.designSystems?.[0]?.name || 'project';
    // A file under `system/<folder>/` belongs to the DS that owns that folder —
    // path-authoritative, because specimens/ui_kits rarely carry a sidecar
    // `designSystem`. Returns null for `ui/` canvases (resolved via sidecar).
    const ownerDsName = (repoRelPath: string): string | null => {
      let r = repoRelPath;
      const prefix = `${paths.designRel}/`;
      if (r.startsWith(prefix)) r = r.slice(prefix.length);
      const m = r.match(/^system\/([^/]+)\//);
      if (!m) return null;
      const folder = m[1];
      const owner = (cfg.designSystems ?? []).find(
        (d) => d.path === `system/${folder}` || d.path.endsWith(`/${folder}`)
      );
      // 2.0.7 — a system folder the config does not list owns its own files too (folderSystemOf).
      return (
        owner?.name ??
        folderSystemOf(r, cfg.designSystems ?? [], (f) =>
          existsSync(path.join(paths.designRoot, ...f.split('/')))
        )?.name ??
        null
      );
    };

    // Canvas groups — strip just `.design/` so the immediate subdir
    // (`system`, `ui`, …) shows up as a dir wrapper in the tree (mirrors
    // CV-08's `▾ ui` / `▾ system/project` headers).
    //
    // For DS groups (label === 'Design system' OR path starts with `system`)
    // we also include sibling .md / .css / .json so README, SKILL, and the
    // tokens CSS file render in the tree per CV-08 mock. Inert at click time
    // (FileRow non-HTML branch).
    // Cell materializer — the media the hub can serve although this checkout
    // does not hold it. `null` everywhere else (desktop, self-hosted hub).
    // #207 (list speed) — an answer already made (a previous run's copy handed out by the request that
    // started this build) gets out before the walk below takes the loop.
    await yieldToLoop();
    const materializable = await listMaterializable();
    for (const g of cfg.canvasGroups) {
      const groupAbs = path.join(paths.designRoot, g.path);
      const groupRel = path.posix.join(paths.designRel, g.path);
      const isDs = g.label === 'Design system' || /^system(\/|$)/.test(g.path);
      // Always include canvas sidecars (`.meta.json`, `.css`, `.registry.json`)
      // so the client can nest them under their primary `.tsx` / `.html`. DS
      // groups additionally surface `.md` for README + SKILL docs, plus
      // PREVIEW_ASSET_EXTS (images/fonts/video/audio) so assets/ subfolders
      // list their files instead of rendering as permanently-empty tree nodes
      // (feature-studio-file-preview) — click-time behavior lives client-side
      // in FileRow's previewKind() branch.
      // feature-file-tree-drag-drop-folders (Task 6) — `dirs` accumulates
      // every directory in this group (incl. empty ones) via the SAME
      // traversal, so a freshly `mkdir`'d folder with no files yet is still
      // representable in the tree.
      const dirs: string[] = [];
      const groupExts = isDs
        ? ['.tsx', '.html', '.md', '.css', '.json', ...PREVIEW_ASSET_EXTS]
        : ['.tsx', '.html', '.css', '.json', ...PREVIEW_ASSET_EXTS];
      // #207 (list speed) — one walk of names that never gives the loop away (findFilesSync).
      const filePaths = findFilesSync(groupAbs, groupRel, groupExts, dirs);
      // A materializing cell lists media its checkout does not hold.
      if (materializable) {
        mergeMaterializable(filePaths, dirs, materializable, {
          designRel: paths.designRel,
          groupPath: g.path,
          exts: PREVIEW_ASSET_EXTS,
        });
      }
      // Strip down to `g.path` so per-DS folders (`project`, `beta`, …) show
      // up as the top-level dirs inside the DS section. Single-DS configs get
      // a wrapper folder too — slightly more verbose, but consistent with
      // multi-DS and gives the user one click-target per DS to open its
      // SystemView.
      const matchedDs =
        g.label === 'Design system'
          ? (cfg.designSystems ?? []).filter(
              (d) => d.path === g.path || d.path.startsWith(`${g.path}/`)
            )
          : [];
      const dsFolders = matchedDs.map((d) => ({
        name: d.name,
        path: d.path,
        // Folder name relative to the group root — what the client will see as
        // a top-level dir name inside the tree.
        folder:
          d.path === g.path
            ? d.path.split('/').pop() || d.path
            : d.path.slice(g.path.length + 1).split('/')[0],
      }));
      groups.push({
        label: g.label,
        paths: filePaths,
        fullPath: groupRel,
        stripPrefix: `${paths.designRel}/${g.path}/`,
        kind: 'canvas' as const,
        dsFolders: dsFolders.length ? dsFolders : undefined,
        dirs,
      });
    }

    // #207 (list speed) — the bare listing goes out now (the tree loader on a first open ever draws it),
    // and the answer it belongs to gets out before the content reads below take the loop.
    if (early) {
      early({ groups: [...groups], canvasDesignSystems: {}, canvasKinds: {} });
      await yieldToLoop();
    }
    // tests only: hold the content reads until a file exists (the listing-first test proves the order)
    const gate = process.env.MAUDE_TEST_INDEX_DETAILS_GATE;
    while (gate && !existsSync(gate)) await new Promise((r) => setTimeout(r, 20));

    // DDR-093 — record each `.tsx` canvas's design system. canvasUrl() only
    // injects tokens for `.tsx`, so skip everything else. Path-owned DS wins
    // (system/<ds>/…); otherwise the sidecar's `meta.designSystem`, defaulting
    // to the project default when the canvas declares none.
    const convertedDs = readConvertedDs();
    for (const g of groups) {
      for (const fp of g.paths) {
        if (!fp.endsWith('.tsx')) continue;
        let dsName = ownerDsName(fp);
        let meta: Record<string, unknown> | null = null;
        if (!dsName) {
          meta = await loadCanvasMeta(fp);
          const declared = meta?.designSystem;
          dsName = typeof declared === 'string' && declared.trim() ? declared : defaultDs;
          const kind = meta?.kind;
          if (typeof kind === 'string' && NOTABLE_KINDS.has(kind)) canvasKinds[fp] = kind;
          const title = shownTitle(meta?.title, path.basename(fp, '.tsx'));
          if (title) canvasTitles[fp] = title;
        }
        canvasDesignSystems[fp] = dsName;
        if (convertedDs.has(dsName)) {
          // a canvas inside the system's own folder carries no sidecar read above
          meta ??= await loadCanvasMeta(fp);
          const dsRev = meta?.dsRev;
          // p8-dead-reasons — `dsKept`: the head a person declined with "Keep this version" (the card stays away)
          const kept = meta?.dsKept;
          if (typeof dsRev === 'string' && dsRev)
            canvasRevs[fp] = {
              system: dsName,
              dsRev,
              ...(typeof kept === 'string' && kept ? { kept } : {}),
            };
        }
      }
    }

    // S10.4 — which revision each canvas renders. Present only once a system is converted: a project that
    // has none gets the payload it always had.
    const dsRender =
      convertedDs.size > 0
        ? dsRenderIndex(paths.designRoot, cfg.designSystems ?? [], canvasRevs)
        : null;

    // gate-b-c4j — a canvas importing another canvas does not render in its frame (access/closure.ts
    // `walkImports`: the module is refused); the shell says why on it. The same for every reader;
    // filterIndexData below holds both sides to what this reader sees.
    const prefix = `${paths.designRel}/`;
    const canvasRels = Object.keys(canvasDesignSystems)
      .filter((fp) => fp.startsWith(prefix))
      .map((fp) => fp.slice(prefix.length))
      .sort();
    const imports = projectVisibility(ctx).canvasImports(canvasRels);
    const canvasImportsCanvases: Record<string, string[]> = {};
    for (const [rel, list] of imports) canvasImportsCanvases[`${prefix}${rel}`] = list;
    // 2.0.7 — an import that resolves to no file blocks the canvas the same way (its frame answers 403
    // before any build could name the file): the shell names the missing file on the card.
    const missing = projectVisibility(ctx).canvasMissingImports?.(canvasRels) ?? new Map();
    const canvasMissingImports: Record<string, string[]> = {};
    for (const [rel, list] of missing) canvasMissingImports[`${prefix}${rel}`] = list;
    return {
      groups,
      canvasDesignSystems,
      canvasKinds,
      ...(Object.keys(canvasTitles).length ? { canvasTitles } : {}),
      ...(imports.size ? { canvasImportsCanvases } : {}),
      ...(missing.size ? { canvasMissingImports } : {}),
      ...(dsRender
        ? {
            canvasDsRevs: Object.fromEntries(
              Object.entries(canvasRevs).map(([fp, r]) => [fp, r.dsRev])
            ),
            canvasDsKept: Object.fromEntries(
              Object.entries(canvasRevs)
                .filter(([, r]) => r.kept)
                .map(([fp, r]) => [fp, r.kept as string])
            ),
            systemHeads: dsRender.systemHeads,
            dsConverted: dsRender.dsConverted,
            dsRevGaps: dsRender.dsRevGaps,
          }
        : {}),
    };
  }

  /**
   * #207 — the payload for one request: the (cached) canvas part plus what is cheap and per request —
   * the Project and Runtime rows (one root listing each; the Runtime row depends on the reader), the
   * refused-inputs report the http layer keeps in memory, and the reader's filter.
   */
  async function assembleIndexData(
    part: CanvasIndexPart,
    viewer: { role?: string | null } | undefined,
    stale: boolean,
    partial?: boolean
  ) {
    const head: CanvasIndexPart['groups'] = [];
    const tail: CanvasIndexPart['groups'] = [];
    // #207 (list speed) — ONE listing of the design root, read in this tick: an answer from the cache
    // (a copy, the bare listing) is then made at once, never after a build's next slice of work.
    let rootEntries: Dirent[] = [];
    try {
      rootEntries = readdirSync(paths.designRoot, { withFileTypes: true });
      rootEntries.sort((a, b) => a.name.localeCompare(b.name));
    } catch {}
    // PROJECT — top-level .design/ files (README.md, INDEX.md, config.json, …).
    // These are non-HTML so they're listed but not openable in the iframe; the
    // sidebar can still display them as context (mirrors CV-08 mock).
    const projectFiles: string[] = [];
    for (const e of rootEntries) {
      if (!e.isFile()) continue;
      if (e.name.startsWith('_')) continue;
      if (e.name.startsWith('.')) continue;
      if (!/\.(md|json|txt|yml|yaml|css)$/i.test(e.name)) continue;
      projectFiles.push(path.posix.join(paths.designRel, e.name));
    }
    if (projectFiles.length) {
      head.push({
        label: 'Project',
        paths: projectFiles,
        fullPath: paths.designRel,
        // Strip `.design/` — the section header already names the parent;
        // the chain `▾ .design → file` was redundant.
        stripPrefix: `${paths.designRel}/`,
        kind: 'project' as const,
      });
    }

    // RUNTIME — gitignored state files (_active.json, _server.json) +
    // pointers to _history/ and _comments/ dirs. Visible but inert in the
    // sidebar; matches the CV-08 mock's bottom section.
    //
    // V2-2.8 S7 (V2-1.16 L8 "everyone-fix") — in a cell this listing named
    // every member's session file (`_active.<session>.json`, Cloud Phase 27
    // D3) to every member. Non-owners get no Runtime group at all; the owner's
    // keeps the shared entries and their OWN session file, never another
    // member's. A desktop has no roles or sessions, so its list is unchanged.
    const workspace = isWorkspaceMode();
    const showRuntime = !workspace || viewer?.role === 'owner';
    const mySession = currentSession();
    const runtimeFiles: string[] = [];
    {
      const entries = showRuntime ? rootEntries : [];
      for (const e of entries) {
        if (!e.name.startsWith('_')) continue;
        if (workspace) {
          // `_<stem>.<session>.json` is one member's sibling of a singleton.
          const keyed = /^_[^.]+\.([^.]+)\.json$/.exec(e.name)?.[1];
          if (keyed && normalizeSessionKey(keyed) === keyed && keyed !== mySession) continue;
        }
        runtimeFiles.push(path.posix.join(paths.designRel, e.name));
      }
    }
    if (runtimeFiles.length) {
      tail.push({
        label: 'Runtime',
        paths: runtimeFiles,
        fullPath: paths.designRel,
        // Same as PROJECT — strip `.design/` so each row sits flat under the
        // section header instead of nested under a redundant `.design` dir.
        stripPrefix: `${paths.designRel}/`,
        kind: 'runtime' as const,
      });
    }

    const prefix = `${paths.designRel}/`;
    // 2.0.5 (#205) — a canvas whose BUILT module the inputs gate refused (it inlined a file another canvas
    // owns): the files, kept per canvas by the http layer (access/refused-inputs.ts). Main origin only — the
    // canvas origin's 403 stays the bare not-in-scope body.
    const refused = refusedInputsFor(ctx).report();
    const canvasRefusedInputs: Record<string, string[]> = {};
    for (const [rel, list] of refused) canvasRefusedInputs[`${prefix}${rel}`] = list;
    const { groups, ...derived } = part;

    // S9.10 (V2-1.16 L8) — a canvas-only session's tree: what it sees, nothing else.
    return filterIndexData(
      {
        project: cfg.name,
        projectLabel: ctx.projectLabel,
        designRoot: paths.designRel,
        groups: [...head, ...groups, ...tail],
        ...derived,
        ...(refused.size ? { canvasRefusedInputs } : {}),
        // #207 — a previous run's copy, answered while the first build runs; the client asks again.
        ...(stale ? { indexStale: true } : {}),
        // #207 (list speed) — the bare listing: no canvas has its design system, kind or import
        // report yet (and nothing is granted by it); the client draws the tree and asks again.
        ...(partial ? { indexPartial: true } : {}),
      },
      projectVisibility(ctx).current(),
      paths.designRel,
      cfg.designSystems ?? []
    );
  }

  function tokenKind(name: string, value: string): string {
    const n = name.toLowerCase();
    const v = String(value).trim();
    if (/(color|fg|bg|border|accent|status|surface|text)/.test(n)) return 'color';
    if (/^#[0-9a-f]{3,8}$/i.test(v)) return 'color';
    if (/^(rgb|rgba|hsl|hsla|oklch|color)\(/i.test(v)) return 'color';
    if (/(font-size|fs|text)/.test(n) && /\d/.test(v)) return 'fontsize';
    if (/(font|family|display|sans|mono)/.test(n)) return 'font';
    if (/(radius|r-)/.test(n)) return 'radius';
    if (/(shadow|elev)/.test(n)) return 'shadow';
    if (/(space|gap|s-|spacing)/.test(n)) return 'space';
    if (/(weight|fw)/.test(n)) return 'weight';
    if (/(line-height|lh|leading)/.test(n)) return 'leading';
    if (/(duration|ease|motion)/.test(n)) return 'motion';
    return 'other';
  }

  function parseTokens(css: string) {
    const tokens: { name: string; value: string; kind: string }[] = [];
    const re = /(--[a-z][a-z0-9-]*)\s*:\s*([^;}]+);/gi;
    const seen = new Set<string>();
    for (const m of css.matchAll(re)) {
      const name = m[1]?.trim() ?? '';
      const value = m[2]?.trim() ?? '';
      const key = `${name}|${value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      tokens.push({ name, value, kind: tokenKind(name, value) });
    }
    return tokens;
  }

  /**
   * Build the System view payload.
   *
   * - When `dsName` is null/undefined, scope to the top-level system dir
   *   (`paths.systemDirRel`) and read tokens from `cfg.tokensCssRel`. This is
   *   the legacy single-DS shape every pre-DDR-048 caller sees.
   * - When `dsName` is provided, scope to the matching `designSystems[]` entry:
   *   `sysAbs`/`sysRel` point at the DS folder, `tokensAbs` reads from the
   *   per-DS `tokensCssRel` (auto-resolved by `normalizeDesignSystems`), and
   *   the previews/ui_kits galleries are restricted to that DS subtree.
   *
   * Returns `null` when `dsName` is set but not found in `cfg.designSystems` so
   * the HTTP handler can 404 instead of silently falling back.
   *
   * DDR-048 — system view renders user tokens only; the per-DS scope is what
   * keeps multi-DS projects from blending the wrong tokens into the wrong
   * preview gallery.
   */
  async function buildSystemData(dsName?: string | null) {
    let dsEntry: NonNullable<typeof cfg.designSystems>[number] | null = null;
    if (dsName) {
      dsEntry = cfg.designSystems?.find((d) => d.name === dsName) ?? null;
      if (!dsEntry) return null;
    }

    const scopedSystemRel = dsEntry ? dsEntry.path : paths.systemDirRel;
    const sysAbs = path.join(paths.designRoot, scopedSystemRel);
    const sysRel = path.posix.join(paths.designRel, scopedSystemRel);

    let readme: string | null = null;
    let readmePath: string | null = null;
    const readmeCandidates = [
      path.join(paths.designRoot, 'README.md'),
      path.join(sysAbs, 'README.md'),
    ];
    try {
      const subs = (await readdir(sysAbs, { withFileTypes: true })).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0
      );
      for (const s of subs)
        if (s.isDirectory()) readmeCandidates.push(path.join(sysAbs, s.name, 'README.md'));
    } catch {
      /* ignore */
    }
    for (const c of readmeCandidates) {
      try {
        readme = await readFile(c, 'utf8');
        readmePath = path.relative(paths.repoRoot, c);
        break;
      } catch {
        /* ignore */
      }
    }

    let tokens: ReturnType<typeof parseTokens> = [];
    let tokensPath: string | null = null;
    // Per-DS tokens path (auto-resolved by normalizeDesignSystems) wins; the
    // top-level cfg.tokensCssRel is a project-wide fallback for legacy
    // single-DS configs that don't declare `designSystems[]`. DDR-048.
    const tokensCssRel = dsEntry?.tokensCssRel ?? cfg.tokensCssRel;
    try {
      const tokensAbs = path.join(paths.designRoot, tokensCssRel);
      const css = await readFile(tokensAbs, 'utf8');
      tokens = parseTokens(css);
      tokensPath = path.relative(paths.repoRoot, tokensAbs);
    } catch {
      /* ignore */
    }
    const tokenGroups: Record<string, typeof tokens> = {};
    for (const t of tokens) {
      const group = tokenGroups[t.kind] ?? [];
      group.push(t);
      tokenGroups[t.kind] = group;
    }

    async function galleryFor(folderName: string) {
      const matches: { abs: string; rel: string }[] = [];
      try {
        // When scoped to a single DS (sysAbs IS the DS folder), only check
        // the DS-relative `<folderName>` subdir — scanning sub-dirs here
        // would treat the DS's own `preview/` as a sibling DS root.
        if (!dsEntry) {
          const subs = (await readdir(sysAbs, { withFileTypes: true })).sort((a, b) =>
            a.name < b.name ? -1 : a.name > b.name ? 1 : 0
          );
          for (const s of subs) {
            if (!s.isDirectory()) continue;
            const candidate = path.join(sysAbs, s.name, folderName);
            try {
              const st = await statp(candidate);
              if (st.isDirectory())
                matches.push({ abs: candidate, rel: path.posix.join(sysRel, s.name, folderName) });
            } catch {
              /* ignore */
            }
          }
        }
        try {
          const st = await statp(path.join(sysAbs, folderName));
          if (st.isDirectory())
            matches.push({
              abs: path.join(sysAbs, folderName),
              rel: path.posix.join(sysRel, folderName),
            });
        } catch {
          /* ignore */
        }
      } catch {
        /* ignore */
      }
      const items: { label: string; path: string; group: string }[] = [];
      for (const m of matches) {
        const files = await findFiles(m.abs, m.rel, ['.tsx', '.html']);
        for (const f of files) {
          const fname = (f.split('/').pop() ?? '').replace(/\.(tsx|html)$/i, '');
          const group = f.split('/').slice(-2, -1)[0] || folderName;
          const label = fname.toLowerCase() === 'index' ? group : fname;
          items.push({ label, path: f, group });
        }
      }
      return items;
    }

    const previewGallery = await galleryFor('preview');
    const uiKitsGallery = await galleryFor('ui_kits');

    // Always advertise the available DSes so the client can render the picker
    // even when the initial fetch was unscoped — avoids a second roundtrip.
    const availableDesignSystems = (cfg.designSystems ?? []).map((d) => ({
      name: d.name,
      path: d.path,
      description: d.description ?? null,
    }));

    // S9.10 (V2-1.16 L8/L9) — a canvas-only session: only the DS its canvases render with
    // (an invisible `ds` is an unknown one — null, the caller's 404), no README.
    return filterSystemData(
      {
        project: cfg.name,
        designRoot: paths.designRel,
        systemDir: sysRel,
        ds: dsEntry
          ? {
              name: dsEntry.name,
              path: dsEntry.path,
              description: dsEntry.description ?? null,
              rootClass: dsEntry.rootClass ?? null,
              themeDefault: dsEntry.themeDefault ?? null,
            }
          : null,
        availableDesignSystems,
        defaultDesignSystem: cfg.defaultDesignSystem ?? availableDesignSystems[0]?.name ?? null,
        readme,
        readmePath,
        tokens,
        tokenGroups,
        tokensPath,
        previewGallery,
        uiKitsGallery,
        rootClass: dsEntry?.rootClass ?? cfg.rootClass,
        themeDefault: dsEntry?.themeDefault ?? cfg.themeDefault,
        teamAccentDefault: cfg.teamAccentDefault,
      },
      projectVisibility(ctx).current(),
      paths.designRel,
      cfg.designSystems ?? [],
      tokensCssRel
    );
  }

  return {
    fileSlug,
    loadCommentsForFile,
    saveCommentsForFile,
    rewriteComments,
    loadAllComments,
    fileForSlug,
    commentsAdd,
    commentsPatch,
    commentsDelete,
    commentsAddReply,
    commentOp,
    commentFileOf,
    gitCommitters,
    gitCurrentUser,
    parseMentions,
    loadCanvasState,
    saveCanvasState,
    loadTreeState,
    saveTreeState,
    timelineMediaLoad,
    timelineMediaSave,
    loadCanvasMeta,
    loadCanvasSource,
    patchCanvasMeta,
    writeCanvasMetaText,
    loadAnnotations,
    readBoard,
    readBoardLive,
    saveAnnotations,
    applyAnnotationOps,
    projectAnnotations,
    convertLanes,
    moveArtboardsWithRider,
    restoreConversion,
    saveAsset,
    listAssets,
    readAssetBytes,
    writeCaptionSidecar,
    writeAudioIntent,
    searchAudioLibrary,
    listStickers,
    saveAssetFromStream,
    startAssetChunkSession,
    writeAssetChunk,
    finishAssetChunkSession,
    abortAssetChunkSession,
    saveChatAttachment,
    resolveChatAttachment,
    createCanvas,
    duplicateCanvas,
    deleteCanvas,
    moveCanvas,
    createFolder,
    editCss,
    editText,
    editAttr,
    removeSequenceOp,
    insertSequenceOp,
    reorderSequenceOp,
    editArraySrcOp,
    toggleHideOp,
    compClips,
    reorder,
    retimeSequenceOp,
    convertChildrenToAbsoluteOp,
    detachComponentOp,
    deleteElementOp,
    insertElementOp,
    insertArtboardOp,
    resizeArtboardOp,
    setArtboardHugOp,
    setArtboardStyleOp,
    setArtboardKindOp,
    setArtboardLabelOp,
    setArtboardGuidesOp,
    setArtboardPrintOp,
    deleteArtboardOp,
    duplicateArtboardOp,
    duplicateElementOp,
    editScopeOp,
    componentMapOp,
    reorderRevert,
    buildIndexData,
    buildSystemData,
  };
}
