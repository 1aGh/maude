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
// THE READ RECORDS. The sidecar reports which files the agent opened (per turn, with its agent token). The
// record serves two ends: the audit ("what could have steered this write"), and the cross-canvas copy
// hold at the proposals door (a write to canvas X in a turn that read canvas Y, while someone can read X
// but not Y, needs the person's confirmation). It is a record of what the sidecar OBSERVED, not of
// what the model saw: an agent whose shell reads files in a way the sidecar cannot name is reported
// `wide`, and a session that reported nothing at all is treated the same way.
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
     ON CONFLICT(sid) DO UPDATE SET turn = MAX(turn, excluded.turn), at_ms = excluded.at_ms`
  );
  const sessionOf = db.prepare('SELECT sid, subject, turn, at_ms FROM read_sessions WHERE sid = ?');
  const readsOf = db.prepare('SELECT turn, rel, at_ms FROM reads WHERE sid = ? ORDER BY turn, rel');
  const readsOfTurn = db.prepare('SELECT rel FROM reads WHERE sid = ? AND turn = ?');
  const countReads = db.prepare('SELECT COUNT(*) AS n FROM reads');
  const pruneReads = db.prepare(
    'DELETE FROM reads WHERE rowid IN (SELECT rowid FROM reads ORDER BY at_ms ASC LIMIT ?)'
  );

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
     * What a session says it opened in `turn`. `wide` records a read the sidecar could not name
     * (a shell glob over the design root); it counts as every canvas.
     */
    noteReads({ sid, subject, turn, rels = [], wide = false }) {
      if (typeof sid !== 'string' || !SID_RE.test(sid)) return { ok: false, reason: 'bad-session' };
      const who = clip(subject, 320);
      const t = Number(turn);
      if (!who || !Number.isSafeInteger(t) || t < 0 || t > 1_000_000)
        return { ok: false, reason: 'bad-request' };
      const at = now();
      let kept = 0;
      const tx = db.transaction(() => {
        putSession.run(sid, who, t, at);
        for (const rel of rels.slice(0, MAX_READS_PER_REPORT)) {
          if (!validProvenanceRel(rel)) continue;
          putRead.run(sid, t, rel, at);
          kept += 1;
        }
        if (wide === true) putRead.run(sid, t, WIDE_READ, at);
        const n = countReads.get().n;
        if (n > maxReads) pruneReads.run(n - maxReads + Math.ceil(maxReads / 10));
      });
      tx();
      return { ok: true, kept, wide: wide === true };
    },

    /** Every read recorded for a session, for the audit: `[{ turn, rel, at }]`. */
    readsOf(sid) {
      if (typeof sid !== 'string' || !SID_RE.test(sid)) return [];
      return readsOf.all(sid).map((r) => ({ turn: r.turn, rel: r.rel, at: r.at_ms }));
    },

    /**
     * What the session's LATEST turn read. `known: false` = the session never reported at all (treated as
     * "read everything" by the hold); `wide` = a read the sidecar could not name.
     */
    turnReadsOf(sid) {
      const s = typeof sid === 'string' && SID_RE.test(sid) ? sessionOf.get(sid) : null;
      if (!s) return { known: false, turn: null, rels: new Set(), wide: true };
      const rels = new Set(readsOfTurn.all(sid, s.turn).map((r) => r.rel));
      const wide = rels.delete(WIDE_READ);
      return { known: true, turn: s.turn, rels, wide };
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
 * THE HEURISTIC (documented, with its limits — DDR-253 § Residual risk).
 *
 * Writing to canvas X is held when some AUDIENCE can read X but not a canvas Y the session read in the
 * same turn: an audience is one live canvas-only session (a person granted a few canvases, V2-1.7). A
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
 * }} input
 * @returns {{ held: boolean, destinations: string[], sources: string[], narrow: number }}
 */
export function crossCopyExposure({ destinations, reads, audiences, allCanvases = [] }) {
  const dests = [...new Set(destinations)].sort();
  const readSet = new Set(reads.rels);
  const sources = new Set();
  let narrow = 0;
  for (const aud of audiences) {
    const seesAny = dests.some((d) => aud.sees(d));
    if (!seesAny) continue;
    narrow += 1;
    const universe = reads.wide || !reads.known ? new Set([...allCanvases, ...readSet]) : readSet;
    for (const y of universe) {
      if (dests.includes(y)) continue;
      if (!aud.sees(y)) sources.add(y);
    }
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
}) {
  const lookup = audiences?.canvasOnlyAudiences?.() ?? { ok: false, audiences: [] };
  const reads = provenance.turnReadsOf(agent.sid);
  const exposure = lookup.ok
    ? crossCopyExposure({ destinations, reads, audiences: lookup.audiences, allCanvases })
    : // Who can read these canvases is unknown: hold, naming nothing the person could judge.
      { held: true, destinations: [...new Set(destinations)].sort(), sources: [], narrow: 0 };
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
 * The canvas-only sessions the token store holds right now, as `{ grants, sees }`. Read-only, fail-closed
 * in the CAUTIOUS direction is "no audiences" (nothing to expose to), so an unreadable store answers an
 * `unreadable` flag the caller turns into a hold.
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
  return {
    /** @returns {{ ok: boolean, audiences: Array<{ grants: string[], sees: (rel: string) => boolean }> }} */
    canvasOnlyAudiences() {
      try {
        const db = open();
        if (!db) return { ok: true, audiences: [] };
        const t = now();
        const seen = new Set();
        const audiences = [];
        for (const row of db
          .prepare('SELECT access, expires_at FROM tokens WHERE access IS NOT NULL')
          .all()) {
          if (typeof row.expires_at === 'number' && row.expires_at <= t) continue;
          let claim;
          try {
            claim = JSON.parse(row.access);
          } catch {
            continue;
          }
          if (!claim || claim.role) continue; // a project role reads the whole project
          const grants = Array.isArray(claim.grants)
            ? claim.grants.map((g) => g?.c).filter((c) => typeof c === 'string')
            : [];
          if (grants.length === 0) continue;
          const key = [...grants].sort().join('\n');
          if (seen.has(key)) continue;
          seen.add(key);
          const set = new Set(grants);
          audiences.push({ grants, sees: (rel) => set.has(rel) });
        }
        return { ok: true, audiences };
      } catch {
        try {
          handle?.close();
        } catch {
          /* closed */
        }
        handle = null;
        return { ok: false, audiences: [] };
      }
    },
    close() {
      try {
        handle?.close();
      } catch {
        /* closed */
      }
      handle = null;
    },
  };
}
