// The agent-session revocation set — cloud-cell agent, Task 1.4 (S1 D-S1).
//
// An agent token (agent-token.mjs) is HMAC-stateless, so the only way to end
// one early is a list the cell consults on every use. This is that list, and
// it has to survive the cell restarting: the S1 defender pass named the
// in-memory set as the gap ("the revocation set lives in memory and is lost
// when the cell restarts").
//
// WHY A SQLITE FILE, NOT A JSON FILE LIKE `revocations.mjs`. A cloud cell's
// disk is EPHEMERAL: `rehydrate.mjs` restores only the databases listed in
// `backup.mjs BACKUP_DATABASES`. A sidecar JSON file is never in that list, so
// it would be gone after the first cold start — exactly when a revoked
// session's token must still be dead. A SQLite database is the unit the backup
// already knows how to carry, so adding `agent-revocations.db` there is one
// line (see the hand-back's patch request). It also gives an atomic write and
// one place for the spent-nonce table the confirmation primitive needs.
//
// WHY A BOOT FLOOR TOO. A backup generation is up to ~6 h old: a revocation
// written after it is lost on a restore. So the store also carries `floor`,
// the instant THIS process opened it. A token minted before that instant
// (`iat <= floor`) is refused outright. The cell re-mints a live session's
// token every few minutes anyway, so a restart costs one re-mint; in return a
// lost revocation can never revive a token that existed before the restart.
// (A re-mint for a revoked sid is refused by `mintAgentToken({revocations})`
// for as long as the row survives; the sidecar is stopped by the cell's own
// session logic besides — this set is defence in depth for a stolen token.)
//
// FAIL CLOSED. A database that cannot be opened throws; the gate treats a
// throw as "refuse every agent request". There is no empty-registry fallback
// (the human `revocations.mjs` fails open on purpose, because locking a
// workspace out is worse than a stale list; an agent token is the opposite:
// short-lived, machine-held, and cheap to re-mint).

import { chmodSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { stampSchemaVersion } from './schema-version.mjs';

const require = createRequire(import.meta.url);

/** A revoked sid is remembered this long. A session lives ≤ 4 h and its last token ≤ 15 min after. */
export const REVOCATION_KEEP_MS = 24 * 60 * 60 * 1000;

export function agentRevocationsDbPath(dataDir) {
  return join(dataDir, 'agent-revocations.db');
}

/**
 * Open (creating) the store.
 *
 * @param {{ dataDir: string, now?: () => number }} deps
 */
export function openAgentRevocations({ dataDir, now = () => Date.now() }) {
  if (!dataDir) throw new Error('an agent revocation store needs a data directory');
  const Database = require('better-sqlite3');
  const path = agentRevocationsDbPath(dataDir);
  const handle = new Database(path);
  handle.exec(
    `CREATE TABLE IF NOT EXISTS agent_revoked (
       sid         TEXT PRIMARY KEY,
       reason      TEXT NOT NULL,
       revoked_at  INTEGER NOT NULL
     );
     CREATE TABLE IF NOT EXISTS agent_nonces (
       jti         TEXT PRIMARY KEY,
       expires_at  INTEGER NOT NULL
     )`
  );
  try {
    chmodSync(path, 0o600);
  } catch {
    /* windows / read-only fs */
  }
  stampSchemaVersion(handle);

  /** Tokens minted at or before this instant are refused (see the header). */
  const floor = now();

  const insertRevoked = handle.prepare(
    'INSERT OR IGNORE INTO agent_revoked (sid, reason, revoked_at) VALUES (?, ?, ?)'
  );
  const selectRevoked = handle.prepare('SELECT 1 FROM agent_revoked WHERE sid = ?');
  const insertNonce = handle.prepare(
    'INSERT OR IGNORE INTO agent_nonces (jti, expires_at) VALUES (?, ?)'
  );
  const pruneRevoked = handle.prepare('DELETE FROM agent_revoked WHERE revoked_at < ?');
  const pruneNonces = handle.prepare('DELETE FROM agent_nonces WHERE expires_at < ?');
  const prune = () => {
    const t = now();
    pruneRevoked.run(t - REVOCATION_KEEP_MS);
    pruneNonces.run(t);
  };
  prune();

  return {
    floor,
    /** End a session for good. First writer wins; idempotent. */
    revoke(sid, reason = 'stopped') {
      if (typeof sid !== 'string' || !sid) throw new Error('revoke needs a session id');
      insertRevoked.run(sid, String(reason).slice(0, 64), now());
      prune();
      return true;
    },
    isRevoked(sid) {
      return typeof sid === 'string' && selectRevoked.get(sid) !== undefined;
    },
    /**
     * Spend a one-time nonce id. True the first time, false on a replay — the
     * insert is the check, so two concurrent confirmations cannot both win.
     */
    spend(jti, expiresAt) {
      return insertNonce.run(String(jti), Number(expiresAt)).changes === 1;
    },
    close() {
      if (handle.open) handle.close();
    },
  };
}
