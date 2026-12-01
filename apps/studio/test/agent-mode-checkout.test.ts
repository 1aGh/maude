// Task 2.3 — the scratch checkout: filled from the cell's read routes, written back through its doors.
// The cell is a fake with the hub's REAL agent allow-list in front (test/_agent-mode-cell.ts), so a
// route the agent token may not use, an Authorization header, or a followed redirect fails here.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createCellClient } from '../agent-mode/cell-client.ts';
import {
  applyConfirmedDelete,
  applyWriteback,
  EMPTY_HASH,
  hydrateCheckout,
  laneFiles,
  planWriteback,
  safeRel,
} from '../agent-mode/checkout.ts';
import { fakeCell, sha } from './_agent-mode-cell.ts';

const HOME_TSX = `import { DesignCanvas, DCArtboard } from '@maude/canvas-lib';\nexport default () => (<DesignCanvas><DCArtboard id="a" width={100} height={100}>hi</DCArtboard></DesignCanvas>);\n`;
const META = `{"layout":{"artboards":[]}}\n`;
const BOARD = `{"v":2,"elements":[]}\n`;
const PNG = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4]);

let work: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'agent-mode-co-'));
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

const cellWith = () =>
  fakeCell({
    docs: [
      {
        doc: 'home',
        path: 'screens/home.tsx',
        lanes: { html: HOME_TSX, meta: META, annotations: BOARD },
      },
    ],
    files: { 'assets/logo.png': PNG, 'system/tokens.css': 'a{color:red}' },
  });

async function filled(cell = cellWith()) {
  const client = createCellClient({ baseUrl: 'http://cell.internal', fetch: cell.fetch });
  const { state, report } = await hydrateCheckout(client, work);
  return { cell, client, state, report };
}

describe('hydrate', () => {
  test('lays the project out under .design/, canvases by their lane files', async () => {
    const { state, report, cell } = await filled();
    const d = join(work, '.design');
    expect(readFileSync(join(d, 'screens/home.tsx'), 'utf8')).toBe(HOME_TSX);
    expect(readFileSync(join(d, 'screens/home.meta.json'), 'utf8')).toBe(META);
    // the board is keyed by the flat slug at the design root, like a desktop checkout
    expect(readFileSync(join(d, 'screens-home.annotations.json'), 'utf8')).toBe(BOARD);
    expect(readFileSync(join(d, 'assets/logo.png'))).toEqual(Buffer.from(PNG));
    expect(existsSync(join(d, 'config.json'))).toBe(true);
    expect(report.docs).toBe(1);
    expect(report.skipped).toEqual([]);
    expect(state.epoch).toBe(3);
    // nothing the sidecar asked for sits outside the agent's route allow-list, and none sent a token
    expect(cell.seen.length).toBeGreaterThan(4);
    expect(cell.seen.every((s) => !('authorization' in s.headers))).toBe(true);
  });

  test("laneFiles mirrors the sync's sibling rules", () => {
    expect(laneFiles('ui/card.tsx')).toEqual({
      html: 'ui/card.tsx',
      css: 'ui/card.css',
      meta: 'ui/card.meta.json',
      annotations: 'ui-card.annotations.json',
    });
  });

  test('tenant content is untrusted: unsafe paths and a corrupted transfer are skipped, not written', async () => {
    const cell = fakeCell({
      files: { 'assets/ok.png': PNG, 'assets/bad.png': PNG },
      badHash: { 'assets/bad.png': sha('something else') },
      extraManifest: [
        { path: '../escape.txt', sha256: sha('x'), size: 1 },
        { path: '_history/x.json', sha256: sha('x'), size: 1 },
        { path: '/abs.png', sha256: sha('x'), size: 1 },
      ],
    });
    const { report } = await filled(cell);
    const d = join(work, '.design');
    expect(existsSync(join(d, 'assets/ok.png'))).toBe(true);
    expect(existsSync(join(d, 'assets/bad.png'))).toBe(false);
    expect(existsSync(join(work, 'escape.txt'))).toBe(false);
    expect(report.skipped.map((s) => s.reason).sort()).toEqual([
      'hash-mismatch',
      'unsafe-path',
      'unsafe-path',
      'unsafe-path',
    ]);
    expect(safeRel('a/b.png')).toBe(true);
    for (const bad of ['', '..', 'a/../b', '/a', 'a\\b', 'a//b', '_state/x', 'a/./b'])
      expect(safeRel(bad)).toBe(false);
  });
});

describe('writeback', () => {
  test('an unchanged checkout sends nothing', async () => {
    const { state } = await filled();
    const plan = planWriteback(state);
    expect(plan).toEqual({ replaces: [], creates: [], assets: [], held: [] });
  });

  test("an edited canvas, a new canvas and a new asset go back through the cell's doors", async () => {
    const { cell, client, state } = await filled();
    const d = join(work, '.design');
    const edited = `${HOME_TSX}// edited by the agent\n`;
    writeFileSync(join(d, 'screens/home.tsx'), edited);
    // a new canvas with its sibling files, and an asset
    const fresh = `import { DesignCanvas } from '@maude/canvas-lib';\nexport default () => <DesignCanvas />;\n`;
    mkdirSync(join(d, 'screens'), { recursive: true });
    writeFileSync(join(d, 'screens/fresh.tsx'), fresh);
    writeFileSync(join(d, 'screens/fresh.meta.json'), META);
    writeFileSync(join(d, 'assets/photo.png'), PNG);

    const plan = planWriteback(state);
    expect(plan.replaces.map((r) => `${r.doc}:${r.lane}`)).toEqual(['home:html']);
    expect(plan.replaces[0]?.base).toBe(sha(HOME_TSX));
    expect(plan.creates).toEqual([
      { doc: 'screens-fresh', path: 'screens/fresh.tsx', lanes: { html: fresh, meta: META } },
    ]);
    expect(plan.assets.map((a) => [a.rel, a.expect])).toEqual([['assets/photo.png', 'none']]);
    expect(plan.held).toEqual([]);

    const res = await applyWriteback(client, state, plan, {
      session: 's_abcdefgh12',
      txId: () => 'agt_test_0001',
    });
    expect(res.outcomes.map((o) => o.status)).toEqual(['accepted', 'accepted', 'accepted']);

    // ONE proposal, in the kernel's envelope
    expect(cell.proposals).toHaveLength(1);
    const env = cell.proposals[0];
    expect(env).toMatchObject({
      protocol: 1,
      projectId: 'p1',
      epoch: 3,
      transactionId: 'agt_test_0001',
      origin: { client: 'maude-agent', sessionId: 's_abcdefgh12', chatId: 's_abcdefgh12' },
    });
    expect(env.action.operations).toEqual([
      { op: 'lane.replace', doc: 'home', lane: 'html', content: edited, base: sha(HOME_TSX) },
      {
        op: 'doc.create',
        doc: 'screens-fresh',
        path: 'screens/fresh.tsx',
        lanes: { html: fresh, meta: META },
      },
    ]);
    expect(cell.seen.find((s) => s.path.endsWith('/proposals'))?.headers['x-maude-format']).toBe(
      '2'
    );
    // the asset: compare-and-swap on "the hub holds nothing here"
    expect(cell.puts.map((p) => [p.rel, p.expect])).toEqual([['assets/photo.png', 'none']]);

    // the baseline moved: the same checkout now has nothing to send
    expect(planWriteback(state)).toEqual({ replaces: [], creates: [], assets: [], held: [] });
  });

  test('an annotations edit asks the kernel to hold, not char-merge, objects both sides changed', async () => {
    const { cell, client, state } = await filled();
    writeFileSync(
      join(work, '.design/screens-home.annotations.json'),
      `{"v":2,"elements":[{"id":"n1"}]}\n`
    );
    await applyWriteback(client, state, planWriteback(state), { session: 's_abcdefgh12' });
    expect(cell.proposals[0].action.operations[0]).toMatchObject({
      lane: 'annotations',
      objects: 'hold',
    });
  });

  test('a lane with no baseline is proposed against the empty base', async () => {
    const { cell, client, state } = await filled();
    writeFileSync(join(work, '.design/screens/home.css'), '.x{}');
    await applyWriteback(client, state, planWriteback(state), { session: 's_abcdefgh12' });
    expect(cell.proposals[0].action.operations[0]).toMatchObject({ lane: 'css', base: null });
    expect(EMPTY_HASH).toBe(sha(''));
  });

  test('a rejected base is reported as a conflict, not retried blindly', async () => {
    const { cell, client, state } = await filled();
    cell.onProposal(() => ({
      status: 409,
      body: { protocol: 1, status: 'rejected', code: 'base-conflict' },
    }));
    writeFileSync(join(work, '.design/screens/home.tsx'), `${HOME_TSX}// x\n`);
    const res = await applyWriteback(client, state, planWriteback(state), {
      session: 's_abcdefgh12',
    });
    expect(res.outcomes).toEqual([
      { what: 'home:html', status: 'conflict', code: 'base-conflict' },
    ]);
    expect(cell.proposals).toHaveLength(1);
  });

  test('a stale epoch is re-read once and re-sent as a new transaction', async () => {
    const { cell, client, state } = await filled();
    let n = 0;
    cell.onProposal(() =>
      ++n === 1
        ? { status: 409, body: { protocol: 1, status: 'rejected', code: 'epoch-stale' } }
        : { status: 200, body: { protocol: 1, status: 'accepted' } }
    );
    writeFileSync(join(work, '.design/screens/home.tsx'), `${HOME_TSX}// x\n`);
    const res = await applyWriteback(client, state, planWriteback(state), {
      session: 's_abcdefgh12',
    });
    expect(res.outcomes[0]?.status).toBe('accepted');
    expect(cell.proposals).toHaveLength(2);
    expect(cell.proposals[0].transactionId).not.toBe(cell.proposals[1].transactionId);
  });

  test('what the agent token may not do is HELD and reported, never sent', async () => {
    const { cell, client, state } = await filled();
    const d = join(work, '.design');
    writeFileSync(join(d, 'helper.tsx'), 'export const x = 1;\n'); // a code module, not a canvas
    writeFileSync(join(d, 'system/tokens.css'), 'a{color:blue}'); // an owner's file
    writeFileSync(join(d, 'notes.md'), '# hi');
    rmSync(join(d, 'assets/logo.png')); // a deletion
    symlinkSync('/etc/passwd', join(d, 'assets/link.png'));
    writeFileSync(join(d, 'orphan.meta.json'), '{}');

    const plan = planWriteback(state);
    const held = Object.fromEntries(plan.held.map((h) => [h.rel, h.kind]));
    expect(held).toEqual({
      'assets/link.png': 'symlink',
      'assets/logo.png': 'delete',
      'helper.tsx': 'code-module',
      'notes.md': 'not-writable',
      'orphan.meta.json': 'orphan-sidecar',
      'system/tokens.css': 'code-module',
    });
    expect(plan.assets).toEqual([]);
    const res = await applyWriteback(client, state, plan, { session: 's_abcdefgh12' });
    expect(res.outcomes).toEqual([]);
    expect(cell.puts).toEqual([]);
    expect(cell.deletes).toEqual([]);
    expect(cell.proposals).toEqual([]);
  });

  test('a deleted canvas lane is held; it never becomes an empty-content proposal', async () => {
    const { state } = await filled();
    rmSync(join(work, '.design/screens/home.meta.json'));
    const plan = planWriteback(state);
    expect(plan.replaces).toEqual([]);
    expect(plan.held).toEqual([
      { rel: 'screens/home.meta.json', kind: 'delete', reason: expect.any(String) },
    ]);
  });

  test('a new canvas needs one naming style for the project, else it is held', async () => {
    const cell = fakeCell({
      docs: [
        { doc: 'ws/main/a', path: 'a.tsx', lanes: { html: HOME_TSX } },
        { doc: 'b', path: 'b.tsx', lanes: { html: HOME_TSX } },
      ],
    });
    const { state } = await filled(cell);
    writeFileSync(join(work, '.design/c.tsx'), HOME_TSX);
    const plan = planWriteback(state);
    expect(plan.creates).toEqual([]);
    expect(plan.held.map((h) => h.kind)).toEqual(['no-doc-prefix']);
  });

  test('a prefixed project names a new canvas in its own namespace', async () => {
    const cell = fakeCell({
      docs: [{ doc: 'ws/main/a', path: 'a.tsx', lanes: { html: HOME_TSX } }],
    });
    const { state } = await filled(cell);
    writeFileSync(join(work, '.design/c.tsx'), HOME_TSX);
    expect(planWriteback(state).creates.map((c) => c.doc)).toEqual(['ws/main/c']);
  });

  test('a deletion goes only with the confirm nonce, and only for a file the agent really removed', async () => {
    const { cell, client, state } = await filled();
    // still on disk → not a pending delete
    expect(
      await applyConfirmedDelete(client, state, 'assets/logo.png', 'mxc1.nonce')
    ).toMatchObject({ status: 'rejected', code: 'not-a-pending-delete' });
    rmSync(join(work, '.design/assets/logo.png'));
    const out = await applyConfirmedDelete(client, state, 'assets/logo.png', 'mxc1.nonce');
    expect(out.status).toBe('accepted');
    expect(cell.deletes).toEqual([
      { rel: 'assets/logo.png', expect: sha(PNG), confirm: 'mxc1.nonce' },
    ]);
    // the baseline forgot it: no second delete is held
    expect(planWriteback(state).held).toEqual([]);
  });
});
