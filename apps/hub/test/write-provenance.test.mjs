// Provenance by channel + per-session read records (cloud-cell agent, Task 2.8; S1 A-B2, D-S11, A-S3).

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import {
  CHANNELS,
  channelOfMatch,
  crossCopyExposure,
  describeCrossCopy,
  describeInstructionLoad,
  isOwnHand,
  MAX_READS_PER_REPORT,
  openWriteProvenance,
  validProvenanceRel,
  WIDE_READ,
} from '../src/write-provenance.mjs';

const dirs = [];
const fresh = () => {
  const d = mkdtempSync(join(tmpdir(), 'prov-'));
  dirs.push(d);
  return d;
};
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const SID = 'sess-aaaaaaaa';

test('the five channels are the closed set', () => {
  assert.deepEqual([...CHANNELS].sort(), [
    'agent-session',
    'browser-shell',
    'canvas-frame',
    'desktop-sync',
    'hub-api',
  ]);
});

test('the channel comes from the credential, never from a request field', () => {
  assert.equal(
    channelOfMatch({ agent: { sid: SID, sub: 'b@x.co' }, owner: 'b@x.co' }),
    'agent-session'
  );
  assert.equal(channelOfMatch({ owner: 'a@x.co', label: 'a laptop' }), 'desktop-sync');
  assert.equal(channelOfMatch({ label: 'operator-token' }), 'hub-api');
  assert.equal(channelOfMatch(null), 'hub-api');
});

test('the studio child speaks for browser-shell and canvas-frame only; an unhinted nudge is the least trusted', () => {
  const m = { label: 'cell-loopback-sync' };
  const opts = (hint) => ({ hint, loopbackSyncLabel: 'cell-loopback-sync' });
  assert.equal(channelOfMatch(m, opts(undefined)), 'canvas-frame');
  assert.equal(channelOfMatch(m, opts('browser-shell')), 'browser-shell');
  assert.equal(channelOfMatch(m, opts('canvas-frame')), 'canvas-frame');
  // The child cannot claim the desktop's, the agent's or the API's channel.
  assert.equal(channelOfMatch(m, opts('desktop-sync')), 'canvas-frame');
  assert.equal(channelOfMatch(m, opts('agent-session')), 'canvas-frame');
  // And a hint from anybody else is ignored.
  assert.equal(channelOfMatch({ owner: 'a@x.co' }, opts('browser-shell')), 'desktop-sync');
});

test("a write is the person's own hand only on their own channel and subject", () => {
  const mine = { channel: 'desktop-sync', subject: 'b@x.co' };
  assert.equal(isOwnHand(mine, 'b@x.co'), true);
  assert.equal(isOwnHand({ channel: 'browser-shell', subject: 'b@x.co' }, 'b@x.co'), true);
  // The chain-C2 plant: B's identity, but through a canvas frame.
  assert.equal(isOwnHand({ channel: 'canvas-frame', subject: 'b@x.co' }, 'b@x.co'), false);
  assert.equal(isOwnHand({ channel: 'agent-session', subject: 'b@x.co' }, 'b@x.co'), false);
  assert.equal(isOwnHand({ channel: 'desktop-sync', subject: 'a@x.co' }, 'b@x.co'), false);
  assert.equal(isOwnHand(undefined, 'b@x.co'), false);
});

test('the last write per path survives a reopen; malformed input is dropped, never thrown', () => {
  const dataDir = fresh();
  let t = 1_000;
  const p = openWriteProvenance({ dataDir, now: () => t });
  assert.equal(
    p.noteWrite({ rel: 'notes/a.md', channel: 'canvas-frame', subject: 'b@x.co' }),
    true
  );
  t += 10;
  p.noteWrite({ rel: 'notes/a.md', channel: 'agent-session', subject: 'b@x.co', sid: SID });
  assert.equal(
    p.noteWrite({ rel: '../escape', channel: 'desktop-sync', subject: 'a@x.co' }),
    false
  );
  assert.equal(p.noteWrite({ rel: 'x.md', channel: 'made-up', subject: 'a@x.co' }), false);
  assert.equal(p.noteWrite({ rel: 'x.md', channel: 'hub-api', subject: '' }), false);
  p.close();
  const q = openWriteProvenance({ dataDir, now: () => t });
  const got = q.lastWrites(['notes/a.md', 'missing.md', '../bad']);
  assert.deepEqual(Object.keys(got), ['notes/a.md']);
  assert.equal(got['notes/a.md'].channel, 'agent-session');
  assert.equal(got['notes/a.md'].sid, SID);
  q.close();
});

test('the write table is bounded', () => {
  const p = openWriteProvenance({ dataDir: fresh(), maxWrites: 400, now: () => 5 });
  for (let i = 0; i < 700; i += 1)
    p.noteWrite({ rel: `f/${i}.md`, channel: 'desktop-sync', subject: 'a@x.co' });
  // pruned every 200 writes: the bound holds to within one prune interval
  assert.ok(Object.keys(p.recentWrites(10_000)).length <= 400 + 200);
  p.close();
});

test('read records are per session; the cell numbers the reports; the audit sees all of them', () => {
  const p = openWriteProvenance({ dataDir: fresh() });
  assert.deepEqual(
    p.noteReads({ sid: SID, subject: 'b@x.co', turn: 1, rels: ['a.tsx', 'b.tsx'] }),
    {
      ok: true,
      kept: 2,
      wide: false,
      turn: 1,
    }
  );
  p.noteReads({ sid: SID, subject: 'b@x.co', turn: 2, rels: ['c.tsx', '../nope'] });
  assert.deepEqual(
    p.readsOf(SID).map((r) => `${r.turn}:${r.rel}`),
    ['1:a.tsx', '1:b.tsx', '2:c.tsx']
  );
  const t = p.sessionReadsOf(SID);
  assert.equal(t.known, true);
  assert.equal(t.turn, 2);
  assert.deepEqual(
    [...t.rels].sort(),
    ['a.tsx', 'b.tsx', 'c.tsx'],
    'the whole session, not the last report'
  );
  assert.equal(t.wide, false);
  assert.equal(p.noteReads({ sid: 'x', subject: 'b', turn: 1 }).ok, false);
  p.close();
});

test('a session that never reported, or reported a wide read, counts as having read everything', () => {
  const p = openWriteProvenance({ dataDir: fresh() });
  assert.equal(p.sessionReadsOf(SID).known, false);
  assert.equal(p.sessionReadsOf(SID).wide, true);
  p.noteReads({ sid: SID, subject: 'b@x.co', turn: 1, rels: ['a.tsx'], wide: true });
  const t = p.sessionReadsOf(SID);
  assert.equal(t.known, true);
  assert.equal(t.wide, true);
  assert.deepEqual([...t.rels], ['a.tsx']);
  // Wide stays: a later clean report does not take it back.
  p.noteReads({ sid: SID, subject: 'b@x.co', rels: [] });
  assert.equal(p.sessionReadsOf(SID).wide, true);
  assert.equal(
    p.readsOf(SID).some((r) => r.rel === WIDE_READ),
    true
  );
  p.close();
});

const aud = (...grants) => ({ grants, sees: (r) => grants.includes(r) });

test('crossCopyExposure: a write only members can read is never held', () => {
  const r = crossCopyExposure({
    destinations: ['x.tsx'],
    reads: { known: true, rels: new Set(['y.tsx']), wide: false },
    audiences: [],
  });
  assert.equal(r.held, false);
});

test('crossCopyExposure: the session read Y, and someone sees X but not Y: held, naming Y', () => {
  const r = crossCopyExposure({
    destinations: ['x.tsx'],
    reads: { known: true, rels: new Set(['y.tsx', 'x.tsx']), wide: false },
    audiences: [aud('x.tsx')],
  });
  assert.equal(r.held, true);
  assert.deepEqual(r.sources, ['y.tsx']);
  assert.equal(r.narrow, 1);
});

test('crossCopyExposure: the audience that sees both is no exposure', () => {
  const r = crossCopyExposure({
    destinations: ['x.tsx'],
    reads: { known: true, rels: new Set(['y.tsx']), wide: false },
    audiences: [aud('x.tsx', 'y.tsx')],
  });
  assert.equal(r.held, false);
});

test('B1: a report too big to keep is wide, never silently cut', () => {
  const p = openWriteProvenance({ dataDir: fresh() });
  const rels = Array.from({ length: MAX_READS_PER_REPORT + 5 }, (_, i) => `f/${i}.tsx`);
  const r = p.noteReads({ sid: SID, subject: 'b@x.co', rels });
  assert.equal(r.kept, MAX_READS_PER_REPORT);
  assert.equal(r.wide, true);
  assert.equal(p.sessionReadsOf(SID).wide, true);
  p.close();
});

test('B1: retention pruning forgets reads, so the session it touches turns wide', () => {
  let t = 1;
  const p = openWriteProvenance({ dataDir: fresh(), maxReads: 20, now: () => t++ });
  const OLD = 'ses-oldoldold';
  p.noteReads({ sid: OLD, subject: 'b@x.co', rels: ['y.tsx'] });
  // another session floods the table until the oldest rows are cut
  for (let i = 0; i < 6; i += 1)
    p.noteReads({
      sid: SID,
      subject: 'c@x.co',
      rels: Array.from({ length: 6 }, (_, j) => `n/${i}-${j}.tsx`),
    });
  assert.equal(p.sessionReadsOf(OLD).wide, true, 'its Y read was pruned, so it counts as wide');
  assert.equal(p.sessionReadsOf(OLD).known, true);
  p.close();
});

test('crossCopyExposure: a wide or unreported turn counts every canvas the audience cannot see', () => {
  for (const reads of [
    { known: false, rels: new Set(), wide: true },
    { known: true, rels: new Set(), wide: true },
  ]) {
    const r = crossCopyExposure({
      destinations: ['x.tsx'],
      reads,
      audiences: [aud('x.tsx')],
      allCanvases: ['x.tsx', 'y.tsx', 'z.tsx'],
    });
    assert.equal(r.held, true);
    assert.deepEqual(r.sources, ['y.tsx', 'z.tsx']);
  }
});

test('the descriptions are deterministic and order-free', () => {
  assert.equal(
    describeCrossCopy({ destinations: ['b', 'a'], sources: ['z', 'y', 'y'] }),
    describeCrossCopy({ destinations: ['a', 'b', 'a'], sources: ['y', 'z'] })
  );
  assert.notEqual(
    describeInstructionLoad({ rel: 'AGENTS.md', sha256: 'aa' }),
    describeInstructionLoad({ rel: 'AGENTS.md', sha256: 'bb' })
  );
});

test('provenance paths: no way out, no empty segment', () => {
  assert.equal(validProvenanceRel('a/b.md'), true);
  for (const bad of ['', '/a', 'a//b', 'a/../b', 'a\\b', 'a\0b', 'a\nb', '.']) {
    assert.equal(validProvenanceRel(bad), false, JSON.stringify(bad));
  }
});
