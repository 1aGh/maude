// Provenance by CHANNEL, and what each agent session read — cloud-cell agent, Task 2.8
// (S1 A-B2 / chain C2, D-S11, A-S3).
//
// WHY THE SUBJECT IS NOT ENOUGH. A canvas runs the code of whoever wrote it with the rights of whoever
// OPENS it. When owner B opens editor A's canvas, A's code writes an annotation or a comment reply that
// the cell records as B's own: the subject names the victim, and "content the owner wrote" is the most
// trusted text in the project. So every accepted write records the CHANNEL it came through, next to the
// subject, and the agent's context marks content by channel (apps/studio/agent-mode/provenance.ts):
//
//   desktop-sync   a person's Maude on their Mac, through the sync / file door (a peer token)
//   browser-shell  the person's own hands in the trusted main origin of the browser studio
//   canvas-frame   code running in a canvas frame (any author's), writing as whoever opened it
//   agent-session  a cloud agent session (an agent token) — "<person>'s AI"
//   hub-api        any other credential on the hub's HTTP API (operator, cell secret, owner token)
//
// FAIL CLOSED. The child (the cell's studio process) tells the hub about its own writes, but a nudge that
// names no channel is recorded as `canvas-frame` — the LEAST trusted way a write reaches the disk — never
// as `browser-shell`. A hint is accepted only from the child's own token and only for the two channels a
// child can speak for. A file with no record at all is "unknown", and unknown is untrusted.
//
// THE READ RECORDS. The sidecar reports which files the agent opened (with its agent token). The record
// serves two ends: the audit ("what could have steered this write"), and the cross-canvas copy hold at
// the proposals door (a write to canvas X by a session that has read canvas Y, while someone can read X
// but not Y, needs the person's confirmation).
//
// WHAT THE HOLD GUARANTEES (B1, S2 attacker review). It is decided over the session's WHOLE read record,
// kept by the cell, and it only ever grows:
//   - the unit is the SESSION, not the turn: an agent carries what it read in its context window, so a
//     write into X after reading Y ANYWHERE earlier in the session is held;
//   - the report's turn number is the cell's own count (the request body cannot name it), and nothing
//     decides on it; a report can only ADD reads, so a forged or empty report cannot narrow the record;
//   - a read the sidecar cannot name (an unparsed shell shape, an argv-array command, a report too big
//     to keep, rows lost to the retention bound) is recorded `wide`, and a session that reported
//     nothing is treated the same: both count as "read every canvas".
//   - A TURN IS OPEN until the cell's own relay says the sidecar reported it (S2 run-2 R-B2). The relay sits
//     OUTSIDE the agent's container and sees the person's `prompt` frame and the sidecar's own
//     `reads-reported` frame (emitted only after the cell took the sidecar's report); it tells the hub over
//     the loopback `/_agent-control` hop (`noteTurn`). While a turn is open every read-record decision is
//     WIDE: the agent's shell holds the same bearer as the sidecar, so a report it posts itself (an empty
//     one first, then a proposal mid-turn) is evidence from the judged party and never closes a turn. Only
//     the relay can. The sidecar's own writeback runs AFTER its report and the relay's `reported`, so it is
//     judged against the real record.
// A MOVE IS A WRITE AND A READ (S2 run-3 R3-B1). A move exposes content with no read: the hold judges every
//   path a proposal makes live or changes (`proposalFootprint`: a move's `to.path`, the canvases a `dir.move`
//   relocates, replayed in order), counts a move's SOURCE as read by the session, and holds a proposal it
//   cannot read at all (an op it does not know, a doc it never saw) whatever the session read.
// WHAT IT DOES NOT GUARANTEE. It is evidence of what the sidecar OBSERVED, not of what the model saw:
// content a person pastes, or a read the sidecar missed AND did not mark wide, is invisible. A proposal the
// agent posts after the turn was reported (a background process that outlived it, S2 run-2 R-S1) is
// judged against the whole record, which is complete for everything the sidecar could observe.
//
// STORAGE. One small SQLite file in the data dir. It is deliberately NOT in the backup set: losing it
// turns every file into "unknown" and every session into "read everything", which only adds caution.

import { createRequire } from 'node:module';
import { join } from 'node:path';

import { stampSchemaVersion } from './schema-version.mjs';

const require = createRequire(import.meta.url);

export const CHANNELS = Object.freeze([
  'desktop-sync',
  'browser-shell',
  'canvas-frame',
  'agent-session',
  'hub-api',
]);
const CHANNEL_SET = new Set(CHANNELS);

/** What a studio child may say about a write it made (it cannot speak for the other three). */
export const CHILD_CHANNELS = Object.freeze(['browser-shell', 'canvas-frame']);

/** A channel that is a person's own hands on their own machine or the trusted shell. */
const OWN_CHANNELS = new Set(['desktop-sync', 'browser-shell']);

export const MAX_WRITE_ROWS = 100_000;
export const MAX_READ_ROWS = 200_000;
export const MAX_READS_PER_REPORT = 2_000;
const MAX_TURN_ROWS = 20_000;
const MAX_REL = 512;
const SID_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** The read record of a shell command the sidecar could not resolve to files. */
export const WIDE_READ = '*';

export function provenanceDbPath(dataDir) {
  return join(dataDir, 'write-provenance.db');
}

/** A design-root-relative path worth recording: no way out, no control bytes. */
export function validProvenanceRel(rel) {
  if (typeof rel !== 'string' || rel.length === 0 || rel.length > MAX_REL) return false;
  if (rel.startsWith('/') || rel.includes('\\') || rel.includes('\0')) return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
  if (/[\u0000-\u001f\u007f]/.test(rel)) return false;
  return !rel.split('/').some((s) => s === '' || s === '.' || s === '..');
}

export const isChannel = (c) => typeof c === 'string' && CHANNEL_SET.has(c);

/**
 * The channel of a verified bearer match — from the CREDENTIAL, never from a request field.
 * `hint` is the child's own statement (see CHILD_CHANNELS), honoured only for a loopback-sync match.
 *
 * @param {{ agent?: object, source?: string, label?: string, owner?: string, role?: string } | null} match
 * @param {{ hint?: string | null, loopbackSyncLabel?: string, kind?: 'peer' | 'operator' }} [opts]
 */
export function channelOfMatch(match, { hint = null, loopbackSyncLabel = null } = {}) {
  if (match?.agent) return 'agent-session';
  if (loopbackSyncLabel && match?.label === loopbackSyncLabel) {
    // The studio child projecting a browser edit. Unhinted = the least trusted door.
    return CHILD_CHANNELS.includes(hint) ? hint : 'canvas-frame';
  }
  // A person's own sign-in token (the desktop's sync credential) names its owner.
  if (match?.owner) return 'desktop-sync';
  return 'hub-api';
}

/**
 * Is `(channel, subject)` the person's OWN hand, for `person`? Only then may text be read as theirs.
 * Anything else — another subject, a canvas frame, an agent, the API, no record — is content from elsewhere.
 */
export function isOwnHand(write, person) {
  if (!write || !person) return false;
  return OWN_CHANNELS.has(write.channel) && write.subject === person;
}

const clip = (s, n) => String(s ?? '').slice(0, n);

/**
 * @param {{ dataDir: string, now?: () => number, maxWrites?: number, maxReads?: number }} deps
 */
export function openWriteProvenance({
  dataDir,
  now = () => Date.now(),
  maxWrites = MAX_WRITE_ROWS,
  maxReads = MAX_READ_ROWS,
}) {
  if (!dataDir) throw new Error('write provenance needs a data directory');
  const Database = require('better-sqlite3');
  const db = new Database(provenanceDbPath(dataDir));
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS writes (
      rel     TEXT PRIMARY KEY,
      channel TEXT NOT NULL,
      subject TEXT NOT NULL,
      sid     TEXT,
      at_ms   INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS writes_at ON writes(at_ms);
    CREATE TABLE IF NOT EXISTS reads (
      sid   TEXT NOT NULL,
      turn  INTEGER NOT NULL,
      rel   TEXT NOT NULL,
      at_ms INTEGER NOT NULL,
      PRIMARY KEY (sid, turn, rel)
    );
    CREATE INDEX IF NOT EXISTS reads_at ON reads(at_ms);
    CREATE TABLE IF NOT EXISTS read_sessions (
      sid     TEXT PRIMARY KEY,
      subject TEXT NOT NULL,
      turn    INTEGER NOT NULL,
      at_ms   INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS turns (
      sid   TEXT PRIMARY KEY,
      open  INTEGER NOT NULL,
      at_ms INTEGER NOT NULL
    );
  `);
  stampSchemaVersion(db);

  const put = db.prepare(
    `INSERT INTO writes (rel, channel, subject, sid, at_ms) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(rel) DO UPDATE SET channel = excluded.channel, subject = excluded.subject,
       sid = excluded.sid, at_ms = excluded.at_ms`
  );
  const countWrites = db.prepare('SELECT COUNT(*) AS n FROM writes');
  const pruneWrites = db.prepare(
    'DELETE FROM writes WHERE rel IN (SELECT rel FROM writes ORDER BY at_ms ASC LIMIT ?)'
  );
  const getWrite = db.prepare('SELECT rel, channel, subject, sid, at_ms FROM writes WHERE rel = ?');
  const allWrites = db.prepare(
    'SELECT rel, channel, subject, sid, at_ms FROM writes ORDER BY at_ms DESC LIMIT ?'
  );
  const putRead = db.prepare(
    'INSERT OR IGNORE INTO reads (sid, turn, rel, at_ms) VALUES (?, ?, ?, ?)'
  );
  const putSession = db.prepare(
    `INSERT INTO read_sessions (sid, subject, turn, at_ms) VALUES (?, ?, ?, ?)
     ON CONFLICT(sid) DO UPDATE SET turn = excluded.turn, at_ms = excluded.at_ms`
  );
  const sessionOf = db.prepare('SELECT sid, subject, turn, at_ms FROM read_sessions WHERE sid = ?');
  const readsOf = db.prepare('SELECT turn, rel, at_ms FROM reads WHERE sid = ? ORDER BY turn, rel');
  const readsOfSession = db.prepare('SELECT DISTINCT rel FROM reads WHERE sid = ?');
  const countReads = db.prepare('SELECT COUNT(*) AS n FROM reads');
  const oldestReadSessions = db.prepare(
    'SELECT DISTINCT sid FROM reads WHERE rowid IN (SELECT rowid FROM reads ORDER BY at_ms ASC LIMIT ?)'
  );
  const pruneReads = db.prepare(
    'DELETE FROM reads WHERE rowid IN (SELECT rowid FROM reads ORDER BY at_ms ASC LIMIT ?)'
  );
  const putWideRead = db.prepare(
    'INSERT OR REPLACE INTO reads (sid, turn, rel, at_ms) VALUES (?, 0, ?, ?)'
  );

  const putTurn = db.prepare(
    `INSERT INTO turns (sid, open, at_ms) VALUES (?, ?, ?)
     ON CONFLICT(sid) DO UPDATE SET open = excluded.open, at_ms = excluded.at_ms`
  );
  const turnOf = db.prepare('SELECT open FROM turns WHERE sid = ?');
  const countTurns = db.prepare('SELECT COUNT(*) AS n FROM turns');
  const pruneTurns = db.prepare(
    'DELETE FROM turns WHERE sid IN (SELECT sid FROM turns WHERE open = 0 ORDER BY at_ms ASC LIMIT ?)'
  );

  const isTurnOpen = (sid) =>
    typeof sid === 'string' && SID_RE.test(sid) && turnOf.get(sid)?.open === 1;

  let writesSincePrune = 0;

  return {
    /** Record the last write of `rel`. Anything malformed is dropped (a provenance line never fails a write). */
    noteWrite({ rel, channel, subject, sid = null }) {
      if (!validProvenanceRel(rel) || !isChannel(channel)) return false;
      const who = clip(subject, 320);
      if (!who) return false;
      put.run(rel, channel, who, sid && SID_RE.test(sid) ? sid : null, now());
      writesSincePrune += 1;
      if (writesSincePrune >= 200) {
        writesSincePrune = 0;
        const n = countWrites.get().n;
        if (n > maxWrites) pruneWrites.run(n - maxWrites + Math.ceil(maxWrites / 10));
      }
      return true;
    },

    /** `{ [rel]: { channel, subject, sid, at } }` for the named paths only (unknown paths are absent). */
    lastWrites(rels) {
      const out = {};
      for (const rel of Array.isArray(rels) ? rels.slice(0, 5_000) : []) {
        if (!validProvenanceRel(rel)) continue;
        const r = getWrite.get(rel);
        if (r) out[rel] = { channel: r.channel, subject: r.subject, sid: r.sid, at: r.at_ms };
      }
      return out;
    },

    /** The most recent writes, newest first. */
    recentWrites(limit = 5_000) {
      const n = Math.min(Math.max(1, Math.floor(Number(limit) || 0)), MAX_WRITE_ROWS);
      const out = {};
      for (const r of allWrites.all(n))
        out[r.rel] = { channel: r.channel, subject: r.subject, sid: r.sid, at: r.at_ms };
      return out;
    },

    /**
     * What a session says it opened since its last report. `wide` records a read the sidecar could not
     * name (a shell glob over the design root); it counts as every canvas.
     *
     * THE TURN IS THE CELL'S. A report's number is this session's own count of reports so far; the body
     * of the request never names it (B1 a: the agent's shell can reach this door with its own token, so a
     * client-supplied turn let one forged call freeze the record). Nothing decides on the number any
     * more — the hold reads the whole session (`sessionReadsOf`) — it only orders the audit.
     */
    noteReads({ sid, subject, rels = [], wide = false }) {
      if (typeof sid !== 'string' || !SID_RE.test(sid)) return { ok: false, reason: 'bad-session' };
      const who = clip(subject, 320);
      if (!who) return { ok: false, reason: 'bad-request' };
      const at = now();
      // More names than one report may carry are NOT dropped quietly: what was cut is a read nobody
      // will see, so the report is wide (fail closed).
      const overflow = rels.length > MAX_READS_PER_REPORT;
      const isWide = wide === true || overflow;
      let kept = 0;
      let turn = 0;
      const tx = db.transaction(() => {
        turn = (sessionOf.get(sid)?.turn ?? 0) + 1;
        putSession.run(sid, who, turn, at);
        for (const rel of rels.slice(0, MAX_READS_PER_REPORT)) {
          if (!validProvenanceRel(rel)) continue;
          putRead.run(sid, turn, rel, at);
          kept += 1;
        }
        if (isWide) putRead.run(sid, turn, WIDE_READ, at);
        const n = countReads.get().n;
        if (n > maxReads) {
          // Pruning forgets reads; a session that loses any must not look like it read LESS, so each
          // session the prune touches is marked wide before its old rows go (fail closed).
          const cut = n - maxReads + Math.ceil(maxReads / 10);
          const touched = oldestReadSessions.all(cut).map((r) => r.sid);
          pruneReads.run(cut);
          for (const s of touched) putWideRead.run(s, WIDE_READ, at);
        }
      });
      tx();
      return { ok: true, kept, wide: isWide, turn };
    },

    /**
     * The relay's word on a session's turns (S2 run-2 R-B2). `open`: the person's prompt reached the
     * relay, the agent is about to work. `reported`: the sidecar's report for it landed (the relay saw
     * the sidecar's `reads-reported` frame). Called only from the control hop, never from an agent door.
     * An unknown session is "not open", so a restart that loses nothing here (this is on disk) and a
     * session that never prompted behave the same.
     */
    noteTurn({ sid, phase }) {
      if (typeof sid !== 'string' || !SID_RE.test(sid)) return { ok: false, reason: 'bad-session' };
      if (phase !== 'open' && phase !== 'reported') return { ok: false, reason: 'bad-request' };
      putTurn.run(sid, phase === 'open' ? 1 : 0, now());
      // Closed rows are only history: forget the oldest ones when the table grows.
      if (countTurns.get().n > MAX_TURN_ROWS) pruneTurns.run(Math.ceil(MAX_TURN_ROWS / 10));
      return { ok: true, open: phase === 'open' };
    },

    /** Is a turn of this session open (prompted, not yet reported by the sidecar)? */
    turnOpenOf: isTurnOpen,

    /** Every read recorded for a session, for the audit: `[{ turn, rel, at }]`. */
    readsOf(sid) {
      if (typeof sid !== 'string' || !SID_RE.test(sid)) return [];
      return readsOf.all(sid).map((r) => ({ turn: r.turn, rel: r.rel, at: r.at_ms }));
    },

    /**
     * Everything the session has read since it started — the union over ALL its reports, not the latest
     * (B1 b: an agent keeps what it read in its context window, so a later turn can write what an earlier
     * one read). `known: false` = the session never reported at all (treated as "read everything" by the
     * hold); `wide` = a read the sidecar could not name, in any report, or a turn still open (`open`).
     */
    sessionReadsOf(sid) {
      const open = isTurnOpen(sid);
      const s = typeof sid === 'string' && SID_RE.test(sid) ? sessionOf.get(sid) : null;
      if (!s) return { known: false, turn: null, rels: new Set(), wide: true, open };
      const rels = new Set(readsOfSession.all(sid).map((r) => r.rel));
      const wide = rels.delete(WIDE_READ);
      // An open turn is an unreported one: whatever the record says, it is not the whole truth yet.
      return { known: true, turn: s.turn, rels, wide: wide || open, open };
    },

    close() {
      try {
        db.close();
      } catch {
        /* closed */
      }
    },
  };
}

// ------------------------------------------------------------ the cross-canvas copy hold

/**
 * DEFENCE IN DEPTH since 2026-12-02 (DDR-253 amendment, owner answer "Off with link guests"): the cloud AI
 * does not start in a project that has a canvas-only audience, and a running session ends the moment one
 * appears (`agent-control.mjs` `audienceBlocked`, enforced by `resolveAgentSession` on every door; the
 * control plane says the same for guests who have not signed in yet: `apps/cloud/agent-audience.mjs`).
 * With no canvas-only audience this hold has nobody to protect, so it normally never fires. It stays on
 * purpose: four review rounds each found a new way round it, and a guest session that lands in the instant
 * between two checks must still meet it. Do not rely on it alone, and do not remove it with the gate.
 *
 * THE HEURISTIC (documented, with its limits — DDR-253 § Residual risk).
 *
 * Writing to canvas X is held when some AUDIENCE can read X but not a canvas Y the session read at any
 * point since it started: an audience is one live canvas-only session (a person granted a few canvases, V2-1.7). A
 * project member reads the whole project, so a write that only members can read is never held.
 * `wide` or an unreported turn counts as having read every canvas outside the audience's grants.
 * Limits: it sees reads the sidecar OBSERVES (the agent's file tools and the paths it names in a shell
 * command); it cannot see content an agent reconstructs or a person pastes; and the audiences are the
 * live sessions the cell holds, so a link share not yet opened is not an audience.
 *
 * @param {{
 *   destinations: string[],            // canvases (design-root paths) the proposal writes
 *   reads: { known: boolean, rels: Set<string>, wide: boolean },
 *   audiences: Array<{ sees: (rel: string) => boolean, grants: string[] }>,
 *   allCanvases?: string[],            // for a wide read: what "everything" means
 *   moveSources?: string[],            // canvases the proposal MOVES: read by the session, whatever it opened
 *   everywhere?: boolean,              // the proposal writes somewhere it cannot name (undo, restore-all …)
 * }} input
 * @returns {{ held: boolean, destinations: string[], sources: string[], narrow: number }}
 */
export function crossCopyExposure({
  destinations,
  reads,
  audiences,
  allCanvases = [],
  moveSources = [],
  everywhere = false,
}) {
  const dests = [...new Set(everywhere ? [...destinations, '*'] : destinations)].sort();
  const readSet = new Set(reads.rels);
  const sources = new Set();
  let narrow = 0;
  for (const aud of audiences) {
    const seesAny = everywhere || dests.some((d) => aud.sees(d));
    if (!seesAny) continue;
    narrow += 1;
    const universe = reads.wide || !reads.known ? new Set([...allCanvases, ...readSet]) : readSet;
    for (const y of universe) {
      if (dests.includes(y)) continue;
      if (!aud.sees(y)) sources.add(y);
    }
    // A moved canvas's bytes ARE at the destination: counted even where the destination list names it
    // too (a proposal that also writes the vacated path must not hide the move behind it).
    for (const y of moveSources) if (!aud.sees(y)) sources.add(y);
  }
  const list = [...sources].sort();
  return { held: list.length > 0, destinations: dests, sources: list, narrow };
}

/**
 * The proposals door's decision for ONE agent write: `null` = go on, else the refusal body the door
 * answers 403 with. The person's nonce, minted over exactly the cell's words for the hold, lets it through
 * once. Pure over its inputs (the verifier is injected so the module stays free of the token module).
 *
 * @returns {null | { protocol: 1, status: 'rejected', code: string, reason: string, action: string, held: object, error: string }}
 */
export function agentWriteHold({
  destinations,
  allCanvases,
  agent,
  nonce,
  provenance,
  audiences,
  gate,
  audit = () => {},
  verifyConfirmNonce,
  moveSources = [],
  everywhere = false,
  unreadable = false,
}) {
  const lookup = audiences?.canvasOnlyAudiences?.() ?? { ok: false, audiences: [] };
  const reads = provenance.sessionReadsOf(agent.sid);
  const named = [...new Set(everywhere ? [...destinations, '*'] : destinations)].sort();
  const exposure = unreadable
    ? // A proposal this door cannot read (an op it does not know): held whatever the session read.
      { held: true, destinations: ['*'], sources: [], narrow: 0 }
    : lookup.ok
      ? crossCopyExposure({
          destinations,
          reads,
          audiences: lookup.audiences,
          allCanvases,
          moveSources,
          everywhere,
        })
      : // Who can read these canvases is unknown: hold, naming nothing the person could judge.
        { held: true, destinations: named, sources: [], narrow: 0 };
  if (!exposure.held) return null;
  const action = describeCrossCopy(exposure);
  if (nonce) {
    const verdict = verifyConfirmNonce({
      secret: gate.secret,
      nonce,
      project: gate.project,
      sid: agent.sid,
      subject: agent.sub,
      action,
      revocations: gate.revocations,
    });
    if (verdict.ok) {
      audit({
        kind: 'agent-write',
        sid: agent.sid,
        subject: agent.sub,
        detail: `confirmed cross-canvas write ${exposure.destinations.join(',').slice(0, 200)}`,
      });
      return null;
    }
  }
  audit({
    kind: 'agent-held',
    sid: agent.sid,
    subject: agent.sub,
    detail: `cross-canvas ${exposure.destinations.join(',').slice(0, 120)} after reading ${exposure.sources.join(',').slice(0, 120)}`,
  });
  return {
    protocol: 1,
    status: 'rejected',
    code: 'confirm-required',
    reason: 'confirm-required',
    action,
    held: { kind: 'cross-canvas', destinations: exposure.destinations, sources: exposure.sources },
    error: 'This needs the person to confirm it first.',
  };
}

// ---------------------------------------------------------------- the footprint of a proposal (R3-B1)

const under = (dir, p) => p === dir || p.startsWith(`${dir}/`);
const isStr = (v) => typeof v === 'string' && v.length > 0;
/** The ops that change no canvas bytes anywhere (a label, a kept-aside version, a folder, a clear-out). */
const NO_FOOTPRINT_OPS = new Set(['dir.create', 'history.name', 'history.aside', 'trash.clear']);
/** Ops whose targets only the kernel can resolve (an action log, the trash): a write to ANY canvas. */
const EVERYWHERE_OPS = new Set(['history.undo', 'history.redo', 'trash.restore']);

/**
 * Every canvas path a proposal makes live or changes, and every canvas whose bytes it carries somewhere
 * else — the hold's input (S2 run-3 R3-B1). The old hold looked at `doc.create.path` and the CURRENT
 * path of a named doc, so a move (which exposes content with no read at all) landed unseen. Now:
 *   destinations   created / edited / deleted paths, a move's `to.path`, and every path a `dir.move`
 *                  relocates a canvas to (the ops are replayed in order over the manifest, so a second
 *                  hop and a doc named after it are followed);
 *   moveSources    the canvases a move carries: the session counts as having READ them (their bytes now
 *                  sit at the destination), however it came by them;
 *   everywhere     the proposal writes somewhere this door cannot compute (undo, redo, restore of every
 *                  doc, a trash restore): every audience counts as seeing a destination;
 *   unreadable     a body, an op or an operand this door cannot read — fail CLOSED, the hold applies
 *                  whatever the session read. Only ops the kernel is known to refuse anyway were ever
 *                  waved through before, and the kernel is not the judge of who can read what.
 *
 * @param {{ bytes: string | Uint8Array, docs: Array<{ doc: string, path?: string | null, retired?: boolean, movedTo?: string | null }> }} input
 * @returns {{ unreadable: boolean, everywhere: boolean, destinations: string[], moveSources: string[] }}
 */
export function proposalFootprint({ bytes, docs }) {
  const bad = { unreadable: true, everywhere: false, destinations: [], moveSources: [] };
  let p;
  try {
    p = JSON.parse(typeof bytes === 'string' ? bytes : Buffer.from(bytes).toString('utf8'));
  } catch {
    return bad;
  }
  const ops = p?.action?.operations;
  if (!Array.isArray(ops)) return bad;

  /** doc → the path it was at (a retired one keeps its old path); `follow`: doc → where an edit lands now. */
  const pathOf = new Map();
  const follow = new Map();
  /** The canvases live at this point of the replay, keyed so a later folder op still finds them. */
  const live = new Map();
  for (const d of docs ?? []) {
    if (!d || !isStr(d.doc)) continue;
    if (isStr(d.path)) pathOf.set(d.doc, d.path);
    if (d.retired === true && isStr(d.movedTo)) follow.set(d.doc, d.movedTo);
    if (d.retired !== true && isStr(d.path)) live.set(d.doc, d.path);
  }
  const dests = new Set();
  const moveSources = new Set();
  let everywhere = false;

  /** A named doc's path, and where its edits land now; `null` = the door cannot tell (a name it never saw). */
  const touch = (doc, { dest = true } = {}) => {
    if (!isStr(doc) || !pathOf.has(doc)) return null;
    if (dest) {
      dests.add(pathOf.get(doc));
      if (follow.has(doc)) dests.add(follow.get(doc));
    }
    return pathOf.get(doc);
  };
  /** Carry every live canvas under `from` to `to` (one folder hop); the moved ones are sources AND destinations. */
  const hop = (from, to) => {
    for (const [doc, path] of [...live]) {
      if (!under(from, path)) continue;
      const next = `${to}${path.slice(from.length)}`;
      moveSources.add(path);
      dests.add(next);
      live.set(doc, next);
      follow.set(doc, next);
      if (!pathOf.has(doc)) pathOf.set(doc, path);
    }
  };

  for (const op of ops) {
    if (!op || typeof op !== 'object' || !isStr(op.op)) return bad;
    const name = op.op;
    if (name === 'lane.replace') {
      if (touch(op.doc) === null) return bad;
    } else if (name === 'doc.delete') {
      if (touch(op.doc) === null) return bad;
      live.delete(op.doc);
    } else if (name === 'doc.create') {
      if (!isStr(op.doc) || !isStr(op.path)) return bad;
      dests.add(op.path);
      pathOf.set(op.doc, op.path);
      live.set(op.doc, op.path);
    } else if (name === 'doc.move') {
      // The source is NOT a destination: nothing is written there, and a path in `destinations` can
      // never be named as the source of an exposure.
      const from = touch(op.doc, { dest: false });
      const to = op.to?.path;
      if (from === null || !isStr(to)) return bad;
      dests.add(to);
      // The moved canvas's bytes now sit at `to`: whoever reads `to` reads it.
      moveSources.add(live.get(op.doc) ?? from);
      follow.set(op.doc, to);
      live.delete(op.doc);
      // The kernel's own name for the new document is not ours to compute; the caller's, when it gives one.
      const named = isStr(op.to?.doc) ? op.to.doc : op.doc;
      live.set(named, to);
      pathOf.set(named, to);
    } else if (name === 'dir.delete') {
      if (!isStr(op.path)) return bad;
      for (const [doc, path] of [...live]) {
        if (!under(op.path, path)) continue;
        dests.add(path);
        live.delete(doc);
      }
    } else if (name === 'dir.move') {
      if (!isStr(op.from) || !isStr(op.to)) return bad;
      hop(op.from, op.to);
    } else if (name === 'history.restore') {
      const named = Array.isArray(op.docs) && op.docs.length > 0 ? op.docs : null;
      if (!named) everywhere = true;
      else for (const doc of named) if (touch(doc) === null) return bad;
    } else if (EVERYWHERE_OPS.has(name)) {
      everywhere = true;
    } else if (name === 'dir.create') {
      if (!isStr(op.path)) return bad;
    } else if (!NO_FOOTPRINT_OPS.has(name)) {
      return bad; // an op this door does not know
    }
  }
  return {
    unreadable: false,
    everywhere,
    destinations: [...dests],
    moveSources: [...moveSources],
  };
}

/**
 * The proposals door's whole decision for ONE agent proposal body: its footprint, then the hold.
 * `null` = go on, else the refusal body. `docs` is the manifest's document rows.
 */
export function agentProposalHold({ bytes, docs, ...rest }) {
  const fp = proposalFootprint({ bytes, docs });
  const allCanvases = (docs ?? [])
    .filter((d) => d?.retired !== true && typeof d?.path === 'string')
    .map((d) => d.path);
  // Nothing a person could be exposed to (an empty proposal, a folder created): the kernel's alone.
  if (!fp.unreadable && !fp.everywhere && fp.destinations.length === 0) return null;
  return agentWriteHold({
    destinations: fp.destinations,
    allCanvases,
    unreadable: fp.unreadable,
    everywhere: fp.everywhere,
    moveSources: fp.moveSources,
    ...rest,
  });
}

/** The cell's canonical words for a held cross-canvas write (what the browser shows and the nonce binds to). */
export function describeCrossCopy({ destinations, sources }) {
  const d = [...new Set(destinations)].sort();
  const s = [...new Set(sources)].sort();
  return `PROPOSE canvases:${JSON.stringify(d)} after-reading:${JSON.stringify(s)}`;
}

/** The cell's canonical words for loading an instruction file as instructions. */
export function describeInstructionLoad({ rel, sha256 }) {
  return `LOAD-INSTRUCTIONS file:${rel} sha256:${String(sha256 ?? '').slice(0, 64)}`;
}

// -------------------------------------------------------- audiences (the live canvas-only sessions)

/**
 * The canvas-only sessions the token store holds right now, as `{ grants, sees }`. Read-only. Fails closed:
 * an unreadable store, or a live row whose claim cannot be read (bad JSON, malformed grants), answers
 * `ok: false` — the copy hold turns that into a hold and the agent gate (`agent-control.mjs`) into a refusal.
 *
 * @param {{ dataDir: string, now?: () => number, tokensDbPath: (d: string) => string, exists?: (p: string) => boolean }} deps
 */
export function createAudienceLookup({ dataDir, tokensDbPath, now = () => Date.now(), exists }) {
  let handle = null;
  const open = () => {
    if (handle?.open) return handle;
    const path = tokensDbPath(dataDir);
    if (exists && !exists(path)) return null;
    const Database = require('better-sqlite3');
    handle = new Database(path, { readonly: true, fileMustExist: true });
    return handle;
  };
  /**
   * The answer every caller gets, FROZEN (S2 run 6 R6-N3): the kept one is shared between callers, so one that edited
   * it (pushed an audience, flipped `ok`, emptied a grant list) would have edited the next caller's answer too.
   */
  const frozen = (ok, audiences) =>
    Object.freeze({
      ok,
      audiences: Object.freeze(
        audiences.map((a) => Object.freeze({ grants: Object.freeze([...a.grants]), sees: a.sees }))
      ),
    });
  const unreadable = () => frozen(false, []);
  const dropHandle = () => {
    try {
      handle?.close();
    } catch {
      /* closed */
    }
    handle = null;
    kept = null;
  };
  // S2 run 5, D5-6: the gate asks on every agent request, and every ask parsed every token row. The last GOOD
  // answer is kept for at most KEEP_MS, and only while SQLite's `data_version` (it moves on every commit made by
  // another connection, i.e. the token store's writers) is the one it was read under: a write is never served
  // around. An answer that could not be read is never kept. Time only ever ENDS a session (expiry), so a kept
  // answer can only err towards "an audience is still there" — the cautious side.
  const KEEP_MS = 1000;
  let kept = null;
  const read = (db, t) => {
    const seen = new Set();
    const audiences = [];
    for (const row of db
      .prepare('SELECT access, expires_at FROM tokens WHERE access IS NOT NULL')
      .all()) {
      if (typeof row.expires_at === 'number' && row.expires_at <= t) continue;
      // A claim this lookup cannot read is NOT "no audience": the row is a live session of unknown reach, and
      // this answer now decides the agent gate (S2 run 5, D5-3). Fail closed — the caller holds or refuses.
      let claim;
      try {
        claim = JSON.parse(row.access);
      } catch {
        return unreadable();
      }
      if (!claim || typeof claim !== 'object' || Array.isArray(claim)) return unreadable();
      if (claim.role) continue; // a project role reads the whole project
      if (claim.grants !== undefined && !Array.isArray(claim.grants)) return unreadable();
      const list = claim.grants ?? [];
      if (list.some((g) => typeof g?.c !== 'string')) return unreadable();
      const grants = list.map((g) => g.c);
      if (grants.length === 0) continue;
      const key = [...grants].sort().join('\n');
      if (seen.has(key)) continue;
      seen.add(key);
      const set = new Set(grants);
      audiences.push({ grants, sees: (rel) => set.has(rel) });
    }
    return frozen(true, audiences);
  };
  return {
    /** @returns {{ ok: boolean, audiences: Array<{ grants: string[], sees: (rel: string) => boolean }> }} */
    canvasOnlyAudiences() {
      try {
        const db = open();
        if (!db) {
          kept = null;
          return frozen(true, []);
        }
        const t = now();
        const version = db.pragma('data_version', { simple: true });
        if (kept && kept.version === version && t >= kept.at && t - kept.at < KEEP_MS) {
          return kept.answer;
        }
        const answer = read(db, t);
        kept = answer.ok ? { at: t, version, answer } : null;
        return answer;
      } catch {
        dropHandle();
        return unreadable();
      }
    },
    close: dropHandle,
  };
}
