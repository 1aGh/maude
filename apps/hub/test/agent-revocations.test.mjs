// The durable agent-revocation set (cloud-cell agent, Task 1.4, S1 D-S1):
// a revocation must outlive the process that wrote it, and a restart must not
// revive a token that existed before it.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import {
  agentRevocationsDbPath,
  openAgentRevocations,
  REVOCATION_KEEP_MS,
} from '../src/agent-revocations.mjs';
import { AGENT_TOKEN_TTL_MS, mintAgentToken, verifyAgentToken } from '../src/agent-token.mjs';

const dirs = [];
const fresh = () => {
  const d = mkdtempSync(join(tmpdir(), 'agent-rev-'));
  dirs.push(d);
  return d;
};
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const secret = 'hub-secret-for-tests';
const project = 'proj-1';

test('a revoked session stays revoked across a simulated restart', () => {
  const dataDir = fresh();
  let t = 1_000_000;
  const a = openAgentRevocations({ dataDir, now: () => t });
  a.revoke('sess-aaaaaaaa', 'stopped');
  assert.equal(a.isRevoked('sess-aaaaaaaa'), true);
  a.close();

  // "Restart": a new handle on the same data directory, later in time.
  t += 5_000;
  const b = openAgentRevocations({ dataDir, now: () => t });
  assert.equal(b.isRevoked('sess-aaaaaaaa'), true, 'the row must be read back from disk');
  assert.equal(b.isRevoked('sess-bbbbbbbb'), false);
  b.close();
});

test('a token minted before the restart is refused after it (the boot floor), one minted after is honoured', () => {
  const dataDir = fresh();
  let t = 5_000_000;
  const before = mintAgentToken({
    secret,
    project,
    sid: 'sess-aaaaaaaa',
    subject: 'a@b.c',
    role: 'member',
    now: t,
  });
  t += 1_000;
  const store = openAgentRevocations({ dataDir, now: () => t });
  assert.equal(
    verifyAgentToken({ secret, token: before, project, revocations: store, now: t }).reason,
    'revoked'
  );
  t += 1_000;
  const after2 = mintAgentToken({
    secret,
    project,
    sid: 'sess-aaaaaaaa',
    subject: 'a@b.c',
    role: 'member',
    now: t,
  });
  assert.equal(
    verifyAgentToken({ secret, token: after2, project, revocations: store, now: t }).ok,
    true
  );
  store.close();
});

test('a nonce can be spent once; the spend survives a restart until it expires', () => {
  const dataDir = fresh();
  let t = 1_000_000;
  const a = openAgentRevocations({ dataDir, now: () => t });
  assert.equal(a.spend('jti-1', t + 60_000), true);
  assert.equal(a.spend('jti-1', t + 60_000), false);
  a.close();
  t += 10_000;
  const b = openAgentRevocations({ dataDir, now: () => t });
  assert.equal(b.spend('jti-1', t + 60_000), false, 'a restart must not make a nonce fresh again');
  b.close();
});

test('old rows are pruned; fresh ones are kept', () => {
  const dataDir = fresh();
  let t = 10_000_000;
  const a = openAgentRevocations({ dataDir, now: () => t });
  a.revoke('sess-oldoldol', 'stopped');
  a.close();
  t += REVOCATION_KEEP_MS - 1_000;
  const b = openAgentRevocations({ dataDir, now: () => t });
  assert.equal(b.isRevoked('sess-oldoldol'), true);
  b.close();
  t += 2_000;
  const c = openAgentRevocations({ dataDir, now: () => t });
  assert.equal(
    c.isRevoked('sess-oldoldol'),
    false,
    'past the keep window a session cannot hold a live token'
  );
  assert.ok(REVOCATION_KEEP_MS > AGENT_TOKEN_TTL_MS * 4);
  c.close();
});

test('a store that cannot open throws — there is no empty-registry fallback', () => {
  assert.throws(() => openAgentRevocations({ dataDir: join(fresh(), 'missing', 'dir') }));
  assert.throws(() => openAgentRevocations({ dataDir: '' }));
});

test('the database lives where the backup set can name it', () => {
  assert.match(agentRevocationsDbPath('/data'), /agent-revocations\.db$/);
});
