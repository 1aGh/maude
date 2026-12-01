// agent-mode/checkout.ts — the scratch checkout of one project, filled from the cell and written back
// to it. The cell is the authority: the checkout is a working copy the agent edits with its own tools,
// and nothing in it counts until it has gone back through a cell door that judges it.
//
//   hydrate      manifest + bytes (plane B: assets, design-system files) and every live canvas document's
//                lanes (`html` = the .tsx, `css`, `meta`, `annotations`), laid out under `<work>/.design/`
//                the way a desktop checkout is, so the `maude design` file verbs work unchanged.
//   plan/apply   at the end of a turn: what the agent changed, as ONE proposal (canvas source, meta,
//                board, a new canvas) plus asset PUTs. The kernel three-way merges from the hash each
//                lane had when the checkout was filled, so a teammate's concurrent edit is merged, not
//                overwritten. A deletion, a code module, a symlink, a file the agent token may not write:
//                HELD and reported, never sent. A deletion goes only with the person's confirm nonce.
//
// Tenant content is untrusted here (DDR-054): every path is checked before it touches the disk, bytes
// must match the manifest's hash, and no link is ever followed.
//
// Task 2.8 adds two things the cell's provenance (apps/hub/src/write-provenance.mjs) makes possible:
//   · an INSTRUCTION FILE (AGENTS.md, GEMINI.md, CLAUDE.md, .codex/, .gemini/, .claude/) whose last
//     write was not the person's own hand is not materialised: it is HELD until the person confirms it;
//   · a proposal the cell refuses with `confirm-required` (a cross-canvas copy, S1 D-S11) is HELD with
//     the cell's own words, and re-sent with the person's nonce when they confirm.

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, sep } from 'node:path';

import { canvasSlugFromRel } from '../canvas-slug.ts';
import { isCanvasSource } from '../skip-dirs.ts';
import {
  type Bootstrap,
  type BootstrapDoc,
  type CellClient,
  CellError,
  type ManifestEntry,
  sha256,
} from './cell-client.ts';
import {
  isInstructionRel,
  isOwnHand,
  type ProvenanceState,
  provenanceBrief,
  provenanceFile,
  provenanceOf,
} from './provenance.ts';

export const DESIGN_REL = '.design';
export const EMPTY_HASH = sha256('');
export const LANES = ['html', 'css', 'meta', 'annotations'] as const;
export type Lane = (typeof LANES)[number];

const MAX_PATH = 512;
const MAX_WALK_FILES = 50_000;
const MAX_OPS_PER_PROPOSAL = 200;
const POOL = 8;
/** A runtime/machine-local folder at the design root: never carried, never written back (DDR-115). */
const isRuntimeSegment = (seg: string) =>
  seg.startsWith('_') || seg === '.git' || seg === 'node_modules';

/** Inert media an agent may PUT at the file door (the allow-list's `inert-media` class). */
const ASSET_EXT_RE =
  /\.(png|jpe?g|gif|webp|avif|svg|mp4|m4v|webm|mov|mp3|wav|m4a|aac|ogg|woff2?|ttf|otf)$/i;

/** A design-root-relative path the cell named: no way out, nothing odd. */
export function safeRel(rel: unknown): rel is string {
  if (typeof rel !== 'string' || rel.length === 0 || rel.length > MAX_PATH) return false;
  if (rel.startsWith('/') || rel.includes('\\') || rel.includes('\0')) return false;
  const segs = rel.split('/');
  if (segs.some((s) => s === '' || s === '.' || s === '..')) return false;
  return !isRuntimeSegment(segs[0] as string);
}

export interface LaneBase {
  rel: string;
  hash: string;
}
export interface DocBase {
  doc: string;
  path: string;
  generation: number;
  lanes: Partial<Record<Lane, LaneBase>>;
}
export interface CheckoutState {
  work: string;
  /** `<work>/.design` */
  design: string;
  projectId: string;
  epoch: number;
  format: number;
  docs: Map<string, DocBase>;
  /** manifest path → sha256 at checkout */
  files: Map<string, string>;
  /** Task 2.8 — who last wrote what, as the cell said it when the checkout was filled. */
  provenance: ProvenanceState;
  /** Task 2.8 — instruction files the checkout did NOT place (rel → the manifest's hash and size). */
  heldInstructions: Map<string, { sha256: string; size: number }>;
  /** Task 2.8 — proposals the cell held for the person's confirmation (rel of the first destination → what to re-send). */
  heldProposals: Map<string, HeldProposal>;
}

/** A proposal chunk the cell answered `confirm-required`, kept to be re-sent with the person's nonce. */
export interface HeldProposal {
  ops: Record<string, unknown>[];
  meta: { replace?: LaneReplace; create?: CanvasCreate }[];
  label: string;
  session: string;
  destinations: string[];
  sources: string[];
  /** The cell's words for the hold (what the person's browser shows). */
  action: string;
}

export interface HydrateReport {
  files: number;
  bytes: number;
  docs: number;
  ms: number;
  skipped: { rel: string; reason: string }[];
  truncated: boolean;
  /** Task 2.8 — instruction files held back (a `hold` frame names them to the person). */
  heldInstructions: { rel: string; sha256: string; reason: string }[];
  /** The block the studio brief carries (provenance by channel). */
  provenanceBrief: string;
}

/** Where each lane of a canvas at `path` (design-root relative) lives: the sync's own sibling rules. */
export function laneFiles(path: string): Record<Lane, string> {
  const stem = path.replace(/\.(tsx|html)$/i, '');
  return {
    html: path,
    css: `${stem}.css`,
    meta: `${stem}.meta.json`,
    annotations: `${canvasSlugFromRel(path, '')}.annotations.json`,
  };
}

async function pool<T>(items: readonly T[], n: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) await fn(items[next++] as T);
    })
  );
}

/** Write `bytes` at `rel` under `root`, never through an existing link; false when it cannot be placed. */
function placeFile(root: string, rel: string, bytes: Uint8Array | string): boolean {
  const abs = join(root, rel);
  if (!abs.startsWith(root + sep)) return false;
  try {
    mkdirSync(dirname(abs), { recursive: true, mode: 0o700 });
    if (existsSync(abs) && lstatSync(abs).isSymbolicLink()) rmSync(abs, { force: true });
    writeFileSync(abs, bytes, { mode: 0o600 });
    return true;
  } catch {
    return false; // `a` is a file and `a/b` was named, a read-only folder, …
  }
}

const isSymlink = (abs: string) => {
  try {
    return lstatSync(abs).isSymbolicLink();
  } catch {
    return false;
  }
};

export async function hydrateCheckout(
  client: CellClient,
  work: string,
  now: () => number = Date.now
): Promise<{ state: CheckoutState; report: HydrateReport }> {
  const t0 = now();
  const design = join(work, DESIGN_REL);
  mkdirSync(design, { recursive: true, mode: 0o700 });
  const skipped: HydrateReport['skipped'] = [];
  let bytes = 0;
  let fileCount = 0;

  const boot: Bootstrap = await client.bootstrap();
  const state: CheckoutState = {
    work,
    design,
    projectId: String(boot.projectId),
    epoch: Number(boot.epoch) || 0,
    format: Number.isInteger(boot.formatVersion) ? (boot.formatVersion as number) : 2,
    docs: new Map(),
    files: new Map(),
    provenance: { person: null, writes: {}, known: false },
    heldInstructions: new Map(),
    heldProposals: new Map(),
  };
  // Who wrote what. A cell that cannot say leaves everything untrusted (fail closed), never trusted.
  state.provenance = provenanceOf(await client.provenance());

  // plane B: the manifest, then each entry's bytes, hash-checked
  const manifest = await client.manifest();
  const entries = manifest.files.filter((e): e is ManifestEntry => {
    if (!e || !safeRel(e.path)) {
      skipped.push({ rel: String(e?.path), reason: 'unsafe-path' });
      return false;
    }
    return true;
  });
  await pool(entries, POOL, async (e) => {
    // An instruction file only the person's OWN hand wrote is theirs; anything else waits for them.
    if (
      isInstructionRel(e.path) &&
      !isOwnHand(state.provenance.writes[e.path], state.provenance.person)
    ) {
      state.heldInstructions.set(e.path, { sha256: e.sha256, size: e.size });
      skipped.push({ rel: e.path, reason: 'instruction-file' });
      return;
    }
    try {
      const data = await client.fileBytes(e.path);
      if (e.sha256 && sha256(data) !== e.sha256)
        return void skipped.push({ rel: e.path, reason: 'hash-mismatch' });
      if (!placeFile(design, e.path, data))
        return void skipped.push({ rel: e.path, reason: 'unplaceable' });
      state.files.set(e.path, sha256(data));
      bytes += data.byteLength;
      fileCount += 1;
    } catch (err) {
      skipped.push({
        rel: e.path,
        reason: err instanceof CellError ? `http-${err.status}` : 'fetch-failed',
      });
    }
  });

  // the project's own config, best effort — the file verbs read `.design/config.json`
  const config = await client.projectConfig();
  if (config && typeof config === 'object' && !Array.isArray(config))
    placeFile(design, 'config.json', `${JSON.stringify(config, null, 2)}\n`);

  // plane A: canvas documents. Lane bodies are content-addressed: one fetch per distinct hash.
  const live = (boot.docs ?? []).filter(
    (d): d is BootstrapDoc & { path: string } =>
      !!d && d.retired !== true && typeof d.path === 'string' && /\.(tsx|html)$/i.test(d.path)
  );
  const blobs = new Map<string, string | null>();
  const hashes = new Set<string>();
  for (const d of live)
    for (const lane of LANES) {
      const h = d.lanes?.[lane]?.hash;
      if (h && h !== EMPTY_HASH) hashes.add(h);
    }
  await pool([...hashes], POOL, async (h) => {
    try {
      blobs.set(h, await client.blob(h));
    } catch {
      blobs.set(h, null);
    }
  });
  for (const d of live) {
    if (!safeRel(d.path)) {
      skipped.push({ rel: d.path, reason: 'unsafe-path' });
      continue;
    }
    const files = laneFiles(d.path);
    const base: DocBase = {
      doc: d.doc,
      path: d.path,
      generation: Number(d.generation) || 0,
      lanes: {},
    };
    for (const lane of LANES) {
      const h = d.lanes?.[lane]?.hash;
      if (!h || h === EMPTY_HASH) continue;
      const body = blobs.get(h);
      if (body == null || sha256(body) !== h) {
        skipped.push({
          rel: files[lane],
          reason: body == null ? 'blob-missing' : 'blob-hash-mismatch',
        });
        continue;
      }
      if (!placeFile(design, files[lane], body)) {
        skipped.push({ rel: files[lane], reason: 'unplaceable' });
        continue;
      }
      base.lanes[lane] = { rel: files[lane], hash: h };
      bytes += Buffer.byteLength(body);
      fileCount += 1;
    }
    state.docs.set(d.doc, base);
  }
  // Provenance by channel: the file the agent is pointed at, and the block its brief carries. A lane file
  // answers for its canvas (the cell records the canvas path).
  const held = [...state.heldInstructions.keys()].sort();
  const known = [...state.files.keys(), ...[...state.docs.values()].map((d) => d.path)];
  const briefInput = { state: state.provenance, files: known, heldInstructions: held };
  placeFile(design, '_provenance.json', provenanceFile(briefInput));
  return {
    state,
    report: {
      files: fileCount,
      bytes,
      docs: state.docs.size,
      ms: now() - t0,
      skipped,
      truncated: manifest.truncated,
      heldInstructions: held.map((rel) => ({
        rel,
        sha256: (state.heldInstructions.get(rel) as { sha256: string }).sha256,
        reason: 'another person wrote this instruction file; it is loaded only if you confirm it',
      })),
      provenanceBrief: provenanceBrief(briefInput),
    },
  };
}

// ------------------------------------------------------------------ writeback plan

export type HeldKind =
  | 'delete'
  | 'code-module'
  | 'not-writable'
  | 'symlink'
  | 'oversize'
  | 'no-doc-prefix'
  | 'orphan-sidecar'
  | 'instruction'
  | 'cross-canvas';
export interface Held {
  rel: string;
  kind: HeldKind;
  reason: string;
  /** `instruction`: the hash the person is shown and the nonce is bound to. */
  sha256?: string;
  /** `cross-canvas`: what the cell said it holds (its words, and the canvases involved). */
  action?: string;
  destinations?: string[];
  sources?: string[];
}

export interface LaneReplace {
  doc: string;
  lane: Lane;
  rel: string;
  content: string;
  base: string;
}
export interface CanvasCreate {
  doc: string;
  path: string;
  lanes: Partial<Record<Lane, string>>;
}
export interface AssetPut {
  rel: string;
  bytes: Uint8Array;
  expect: string;
}
export interface WritebackPlan {
  replaces: LaneReplace[];
  creates: CanvasCreate[];
  assets: AssetPut[];
  held: Held[];
}

/** Every file under the design root the agent could have written, as design-root-relative paths. */
function walk(design: string, held: Held[]): string[] {
  const out: string[] = [];
  const visit = (dirRel: string) => {
    for (const ent of readdirSync(join(design, dirRel), { withFileTypes: true })) {
      if (isRuntimeSegment(ent.name) && dirRel === '') continue;
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const rel = dirRel ? `${dirRel}/${ent.name}` : ent.name;
      if (ent.isSymbolicLink()) {
        held.push({ rel, kind: 'symlink', reason: 'a link is never carried to the project' });
      } else if (ent.isDirectory()) visit(rel);
      else if (ent.isFile() && out.length < MAX_WALK_FILES) out.push(rel);
    }
  };
  if (existsSync(design)) visit('');
  return out;
}

/** The docs' shared prefix (`ws/branch/`) or '' when flat; null when live docs disagree. */
export function docPrefixOf(state: CheckoutState): string | null {
  const prefixes = new Set<string>();
  for (const d of state.docs.values()) prefixes.add(d.doc.slice(0, d.doc.lastIndexOf('/') + 1));
  if (prefixes.size === 0) return '';
  return prefixes.size === 1 ? ([...prefixes][0] as string) : null;
}

/** What the agent changed since the checkout was filled. Reads the disk only. */
export function planWriteback(state: CheckoutState): WritebackPlan {
  const plan: WritebackPlan = { replaces: [], creates: [], assets: [], held: [] };
  const consumed = new Set<string>();

  // tracked canvases: each lane file against the hash it had at checkout
  for (const d of state.docs.values()) {
    const files = laneFiles(d.path);
    for (const lane of LANES) {
      const rel = files[lane];
      consumed.add(rel);
      const abs = join(state.design, rel);
      const base = d.lanes[lane];
      if (isSymlink(abs)) {
        plan.held.push({ rel, kind: 'symlink', reason: 'a link is never carried to the project' });
        continue;
      }
      if (!existsSync(abs)) {
        if (base)
          plan.held.push({
            rel,
            kind: 'delete',
            reason: 'a deleted lane needs the person to confirm',
          });
        continue;
      }
      const content = readFileSync(abs, 'utf8');
      const baseHash = base?.hash ?? EMPTY_HASH;
      if (sha256(content) === baseHash) continue;
      plan.replaces.push({ doc: d.doc, lane, rel, content, base: baseHash });
    }
  }

  const prefix = docPrefixOf(state);
  const tracked = new Set([...state.files.keys()]);
  const untracked: string[] = [];
  for (const rel of walk(state.design, plan.held)) {
    if (consumed.has(rel) || rel === 'config.json') continue;
    if (tracked.has(rel)) {
      const now = sha256(readFileSync(join(state.design, rel)));
      if (now === state.files.get(rel)) continue;
      if (ASSET_EXT_RE.test(rel))
        plan.assets.push({
          rel,
          bytes: readFileSync(join(state.design, rel)),
          expect: state.files.get(rel) as string,
        });
      else
        plan.held.push({
          rel,
          kind: 'code-module',
          reason: 'only the project owner writes this file',
        });
    } else untracked.push(rel);
  }
  // a tracked plane-B file that vanished
  for (const rel of tracked)
    if (!existsSync(join(state.design, rel)) && !isSymlink(join(state.design, rel)))
      plan.held.push({ rel, kind: 'delete', reason: 'a deleted file needs the person to confirm' });

  // new files: a canvas (with its siblings), an asset, or held
  const used = new Set<string>();
  for (const rel of untracked.filter((r) => /\.tsx$/i.test(r)).sort()) {
    const text = readFileSync(join(state.design, rel), 'utf8');
    if (!isCanvasSource(text)) {
      plan.held.push({
        rel,
        kind: 'code-module',
        reason: 'only a project owner adds a code module',
      });
      used.add(rel);
      continue;
    }
    if (prefix === null) {
      plan.held.push({
        rel,
        kind: 'no-doc-prefix',
        reason: 'the project names its canvases two ways; ask a person to create it',
      });
      used.add(rel);
      continue;
    }
    const files = laneFiles(rel);
    const lanes: Partial<Record<Lane, string>> = { html: text };
    used.add(rel);
    for (const lane of ['css', 'meta', 'annotations'] as const) {
      const sib = files[lane];
      if (untracked.includes(sib) && !isSymlink(join(state.design, sib))) {
        const body = readFileSync(join(state.design, sib), 'utf8');
        if (body !== '') lanes[lane] = body;
        used.add(sib);
      }
    }
    plan.creates.push({ doc: `${prefix}${canvasSlugFromRel(rel, '')}`, path: rel, lanes });
  }
  for (const rel of untracked) {
    if (used.has(rel)) continue;
    if (ASSET_EXT_RE.test(rel)) {
      plan.assets.push({ rel, bytes: readFileSync(join(state.design, rel)), expect: 'none' });
    } else if (/\.(meta|annotations)\.json$|\.css$/i.test(rel)) {
      plan.held.push({
        rel,
        kind: 'orphan-sidecar',
        reason: 'a sidecar with no canvas of its own',
      });
    } else {
      plan.held.push({
        rel,
        kind: 'not-writable',
        reason: 'the agent token writes canvases and media only',
      });
    }
  }
  return plan;
}

// ------------------------------------------------------------------ writeback apply

export interface Outcome {
  what: string;
  status: 'accepted' | 'rejected' | 'conflict' | 'error' | 'held';
  code?: string;
}
export interface WritebackResult {
  outcomes: Outcome[];
  held: Held[];
  /** Nothing to send. */
  clean: boolean;
}

const randomId = () => Math.random().toString(36).slice(2, 10);

export interface ApplyOptions {
  session: string;
  label?: string;
  txId?: () => string;
}

export async function applyWriteback(
  client: CellClient,
  state: CheckoutState,
  plan: WritebackPlan,
  opts: ApplyOptions
): Promise<WritebackResult> {
  const outcomes: Outcome[] = [];
  const ops: Record<string, unknown>[] = [];
  const meta: { replace?: LaneReplace; create?: CanvasCreate }[] = [];
  for (const r of plan.replaces) {
    ops.push({
      op: 'lane.replace',
      doc: r.doc,
      lane: r.lane,
      content: r.content,
      base: r.base === EMPTY_HASH ? null : r.base,
      ...(r.lane === 'annotations' ? { objects: 'hold' } : {}),
    });
    meta.push({ replace: r });
  }
  for (const c of plan.creates) {
    ops.push({ op: 'doc.create', doc: c.doc, path: c.path, lanes: c.lanes });
    meta.push({ create: c });
  }
  const mkTx =
    opts.txId ?? (() => `agt_${opts.session.slice(0, 24)}_${Date.now().toString(36)}${randomId()}`);
  const held = [...plan.held];
  for (let at = 0; at < ops.length; at += MAX_OPS_PER_PROPOSAL) {
    const sent = await sendChunk(client, state, {
      ops: ops.slice(at, at + MAX_OPS_PER_PROPOSAL),
      meta: meta.slice(at, at + MAX_OPS_PER_PROPOSAL),
      label: opts.label ?? "The AI's edit",
      session: opts.session,
      txId: mkTx,
    });
    outcomes.push(...sent.outcomes);
    if (sent.held) held.push(sent.held);
  }
  for (const a of plan.assets) {
    try {
      const res = await client.putAsset(a.rel, a.bytes, a.expect);
      if (res.status >= 200 && res.status < 300) {
        state.files.set(a.rel, sha256(a.bytes));
        outcomes.push({ what: `asset:${a.rel}`, status: 'accepted' });
      } else {
        outcomes.push({
          what: `asset:${a.rel}`,
          status: res.status === 409 ? 'conflict' : 'rejected',
          code: String(res.status),
        });
      }
    } catch (err) {
      outcomes.push({
        what: `asset:${a.rel}`,
        status: 'error',
        code: err instanceof CellError ? String(err.status) : 'fetch-failed',
      });
    }
  }
  return {
    outcomes,
    held,
    clean: ops.length === 0 && plan.assets.length === 0 && held.length === 0,
  };
}

/**
 * Send ONE proposal chunk and record what the cell said. A `confirm-required` answer (the cell's cross-canvas
 * copy hold, S1 D-S11) is not a failure: the chunk is HELD with the cell's own words and sent again, with
 * the person's nonce, by `applyConfirmedHold`. `confirm` is that nonce.
 */
async function sendChunk(
  client: CellClient,
  state: CheckoutState,
  c: {
    ops: Record<string, unknown>[];
    meta: { replace?: LaneReplace; create?: CanvasCreate }[];
    label: string;
    session: string;
    txId: () => string;
    confirm?: string;
  }
): Promise<{ outcomes: Outcome[]; held: Held | null }> {
  const outcomes: Outcome[] = [];
  const send = () =>
    client.propose(
      {
        protocol: 1,
        projectId: state.projectId,
        epoch: state.epoch,
        transactionId: c.txId(),
        action: { kind: 'edit', label: c.label, operations: c.ops },
        origin: { client: 'maude-agent', sessionId: c.session, chatId: c.session },
      },
      state.format,
      c.confirm
    );
  let res = await send();
  const body = res.body as { status?: string; code?: string; epoch?: number } | null;
  if (res.status === 409 && body?.code === 'epoch-stale') {
    // The project's epoch moved (a mode switch): take the new one once and re-send as a new transaction.
    state.epoch = (await client.bootstrap()).epoch;
    res = await send();
  }
  const b = res.body as {
    status?: string;
    code?: string;
    merged?: { doc: string; lane: string; merged: boolean }[];
    action?: string;
    held?: { kind?: string; destinations?: unknown; sources?: unknown };
  } | null;
  const whatOf = (m: { replace?: LaneReplace; create?: CanvasCreate }) =>
    m.replace ? `${m.replace.doc}:${m.replace.lane}` : `create:${m.create?.path}`;

  if (res.status === 403 && b?.code === 'confirm-required' && b.held?.kind === 'cross-canvas') {
    const list = (v: unknown) =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    const destinations = list(b.held.destinations);
    const sources = list(b.held.sources);
    const key = [...destinations].sort()[0] ?? 'unknown';
    const action = typeof b.action === 'string' ? b.action : '';
    state.heldProposals.set(key, {
      ops: c.ops,
      meta: c.meta,
      label: c.label,
      session: c.session,
      destinations,
      sources,
      action,
    });
    for (const m of c.meta)
      outcomes.push({ what: whatOf(m), status: 'held', code: 'confirm-required' });
    return {
      outcomes,
      held: {
        rel: key,
        kind: 'cross-canvas',
        reason: sources.length
          ? 'the AI read other canvases that some people who can see this one cannot; it waits for you'
          : 'the AI could not tell who can see this canvas; it waits for you',
        action,
        destinations,
        sources,
      },
    };
  }

  const ok = res.status === 200 && b?.status === 'accepted';
  for (const m of c.meta) {
    const what = whatOf(m);
    if (!ok) {
      outcomes.push({
        what,
        status: b?.code === 'base-conflict' ? 'conflict' : 'rejected',
        ...(b?.code ? { code: b.code } : {}),
      });
      continue;
    }
    outcomes.push({ what, status: 'accepted' });
    if (m.replace) {
      const d = state.docs.get(m.replace.doc);
      const mergedAway = b?.merged?.some(
        (x) => x.doc === m.replace?.doc && x.lane === m.replace?.lane && x.merged
      );
      if (d) d.lanes[m.replace.lane] = { rel: m.replace.rel, hash: sha256(m.replace.content) };
      if (mergedAway) await pullLane(client, state, m.replace.doc, m.replace.lane);
    } else if (m.create) {
      const cr = m.create;
      const files = laneFiles(cr.path);
      const lanes: DocBase['lanes'] = {};
      for (const lane of LANES) {
        const text = cr.lanes[lane];
        if (text !== undefined) lanes[lane] = { rel: files[lane], hash: sha256(text) };
      }
      state.docs.set(cr.doc, { doc: cr.doc, path: cr.path, generation: 1, lanes });
    }
  }
  return { outcomes, held: null };
}

/**
 * The person confirmed a held thing in their browser; the relay hands over the nonce its cell-side
 * control minted for exactly these words.
 *   instruction  -> fetch the file, check it is the one the person was shown (its hash), place it;
 *   cross-canvas -> send the held chunk again with `x-maude-confirm` (the cell verifies and spends it).
 */
export async function applyConfirmedHold(
  client: CellClient,
  state: CheckoutState,
  kind: 'instruction' | 'cross-canvas',
  rel: string,
  nonce: string,
  txId?: () => string
): Promise<Outcome[]> {
  if (kind === 'instruction') {
    const h = state.heldInstructions.get(rel);
    if (!h || !safeRel(rel))
      return [{ what: `instruction:${rel}`, status: 'rejected', code: 'not-held' }];
    try {
      const data = await client.fileBytes(rel);
      // The person approved THIS content: a file changed since is not what they were shown.
      if (sha256(data) !== h.sha256)
        return [{ what: `instruction:${rel}`, status: 'conflict', code: 'changed-since-shown' }];
      if (!placeFile(state.design, rel, data))
        return [{ what: `instruction:${rel}`, status: 'rejected', code: 'unplaceable' }];
      state.files.set(rel, h.sha256);
      state.heldInstructions.delete(rel);
      return [{ what: `instruction:${rel}`, status: 'accepted' }];
    } catch (err) {
      return [
        {
          what: `instruction:${rel}`,
          status: 'error',
          code: err instanceof CellError ? String(err.status) : 'fetch-failed',
        },
      ];
    }
  }
  const held = state.heldProposals.get(rel);
  if (!held) return [{ what: `canvas:${rel}`, status: 'rejected', code: 'not-held' }];
  const mkTx =
    txId ?? (() => `agt_${held.session.slice(0, 24)}_${Date.now().toString(36)}${randomId()}`);
  const sent = await sendChunk(client, state, {
    ops: held.ops,
    meta: held.meta,
    label: held.label,
    session: held.session,
    txId: mkTx,
    confirm: nonce,
  });
  if (!sent.held) state.heldProposals.delete(rel);
  return sent.outcomes;
}

/** A merged lane: the project's head differs from what the agent wrote, so the checkout takes the head. */
async function pullLane(client: CellClient, state: CheckoutState, doc: string, lane: Lane) {
  const boot = await client.bootstrap();
  state.epoch = boot.epoch;
  const row = boot.docs.find((d) => d.doc === doc);
  const hash = row?.lanes?.[lane]?.hash;
  const d = state.docs.get(doc);
  if (!row || !d || !hash) return;
  const body = hash === EMPTY_HASH ? '' : await client.blob(hash);
  if (body == null || sha256(body) !== hash) return;
  const rel = laneFiles(d.path)[lane];
  if (placeFile(state.design, rel, body)) d.lanes[lane] = { rel, hash };
}

/**
 * Delete one asset the agent removed, with the nonce the person's browser confirmed (the cell
 * binds it to ITS description of the action, never the agent's text — D-S2). The sidecar only
 * carries it.
 */
export async function applyConfirmedDelete(
  client: CellClient,
  state: CheckoutState,
  rel: string,
  nonce: string
): Promise<Outcome> {
  const expect = state.files.get(rel);
  if (!expect || !safeRel(rel) || existsSync(join(state.design, rel)))
    return { what: `delete:${rel}`, status: 'rejected', code: 'not-a-pending-delete' };
  const res = await client.deleteAsset(rel, expect, nonce);
  if (res.status >= 200 && res.status < 300) {
    state.files.delete(rel);
    return { what: `delete:${rel}`, status: 'accepted' };
  }
  return {
    what: `delete:${rel}`,
    status: res.status === 409 ? 'conflict' : 'rejected',
    code: String(res.status),
  };
}
