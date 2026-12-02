// The sidecar's first cell request can land before the session object has seen the container's
// ports come up; the gate then refuses it (`x-maude-gate: refused`). The checkout must ride that out,
// and a checkout outcome that happened while no relay was attached must reach the relay that attaches.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { agentById } from '../acp/agents/catalog.ts';
import { CellError, createCellClient, type FetchLike } from '../agent-mode/cell-client.ts';
import { createAgentSession, type Frame } from '../agent-mode/session.ts';
import { fakeCell } from './_agent-mode-cell.ts';

const HOME_TSX = `import { DesignCanvas } from '@maude/canvas-lib';\nexport default () => <DesignCanvas />;\n`;
const BOOTSTRAP = '/api/projects/current/v1/bootstrap';

const gateRefusal = () =>
  new Response(JSON.stringify({ error: { reason: 'not-active' } }), {
    status: 403,
    headers: { 'content-type': 'application/json', 'x-maude-gate': 'refused' },
  });

/** `fetch` that fails the first `n` calls of the bootstrap with `fail`, then answers from the fake cell. */
function flaky(n: number, fail: () => Response | Promise<Response>) {
  const cell = fakeCell({
    docs: [{ doc: 'home', path: 'screens/home.tsx', lanes: { html: HOME_TSX } }],
  });
  let boots = 0;
  const fetch: FetchLike = async (input, init) => {
    if (new URL(input).pathname === BOOTSTRAP && boots++ < n) return fail();
    return cell.fetch(input, init);
  };
  return { fetch, boots: () => boots };
}

describe('the first cell read rides out a gate that is not ready yet', () => {
  test('a gate refusal is retried and the read then succeeds', async () => {
    const f = flaky(2, gateRefusal);
    const client = createCellClient({
      baseUrl: 'http://cell.internal',
      fetch: f.fetch,
      retryDelaysMs: [0, 0, 0],
    });
    const boot = await client.bootstrap();
    expect(boot.projectId).toBe('p1');
    expect(f.boots()).toBe(3);
  });

  test('a connect error is retried too', async () => {
    const f = flaky(1, () => {
      throw new TypeError('fetch failed: ECONNREFUSED');
    });
    const client = createCellClient({
      baseUrl: 'http://cell.internal',
      fetch: f.fetch,
      retryDelaysMs: [0, 0, 0],
    });
    expect((await client.bootstrap()).projectId).toBe('p1');
    expect(f.boots()).toBe(2);
  });

  test('it is bounded: four tries, then the refusal surfaces', async () => {
    const f = flaky(99, gateRefusal);
    const client = createCellClient({
      baseUrl: 'http://cell.internal',
      fetch: f.fetch,
      retryDelaysMs: [0, 0, 0],
    });
    const err = await client.bootstrap().catch((e) => e);
    expect(err).toBeInstanceOf(CellError);
    expect(f.boots()).toBe(4);
  });

  test('an ordinary refusal (not the gate) is not retried', async () => {
    const f = flaky(99, () => new Response('{"error":"nope"}', { status: 500 }));
    const client = createCellClient({
      baseUrl: 'http://cell.internal',
      fetch: f.fetch,
      retryDelaysMs: [0, 0, 0],
    });
    await expect(client.bootstrap()).rejects.toBeInstanceOf(CellError);
    expect(f.boots()).toBe(1);
  });

  test('the retry waits the configured delays between tries', async () => {
    const f = flaky(2, gateRefusal);
    const waited: number[] = [];
    const client = createCellClient({
      baseUrl: 'http://cell.internal',
      fetch: f.fetch,
      retryDelaysMs: [10, 20, 30],
      sleep: async (ms) => void waited.push(ms),
    });
    await client.bootstrap();
    expect(waited).toEqual([10, 20]);
  });
});

describe('the session', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'agent-mode-start-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function session(fetch: FetchLike, retryDelaysMs: number[] = [0, 0, 0]) {
    const work = join(root, 'work');
    const chat = join(root, 'chat');
    mkdirSync(work, { recursive: true });
    mkdirSync(chat, { recursive: true });
    const descriptor = agentById('claude');
    if (!descriptor) throw new Error('no claude descriptor');
    return createAgentSession({
      config: {
        provider: 'claude',
        cellUrl: 'http://cell.internal',
        session: 's_abcdefgh12',
        port: 0,
      },
      layout: { root, work, chat, bin: join(root, 'bin') },
      client: createCellClient({ baseUrl: 'http://cell.internal', fetch, retryDelaysMs }),
      descriptor,
    });
  }

  test('a checkout that starts before the gate is ready still fills', async () => {
    const f = flaky(2, gateRefusal);
    const s = session(f.fetch);
    await s.checkoutDone;
    expect(s.checkoutStatus.state).toBe('ready');
  });

  test('placedFiles is null until the checkout is filled, then names what it placed under the design root (R6-S1)', async () => {
    const cell = fakeCell({
      docs: [{ doc: 'home', path: 'screens/home.tsx', lanes: { html: HOME_TSX } }],
      files: { 'assets/a.png': 'png' },
    });
    const s = session(cell.fetch);
    expect(s.placedFiles()).toBeNull();
    await s.checkoutDone;
    expect(s.placedFiles()?.has(join(root, 'work', '.design', 'assets/a.png'))).toBe(true);
  });

  test('a checkout that failed before any relay attached is told to the relay that attaches', async () => {
    const f = flaky(99, () => new Response('{"error":"nope"}', { status: 500 }));
    const s = session(f.fetch);
    await s.checkoutDone;
    expect(s.checkoutStatus.state).toBe('failed');

    const seen: Frame[] = [];
    s.attach((frame) => seen.push(frame));
    await s.onFrame({ t: 'attach', seq: 0 });
    const checkout = seen.filter((fr) => fr.t === 'checkout');
    expect(checkout.length).toBeGreaterThan(0);
    expect(checkout.at(-1)?.state).toBe('failed');
  });

  test('a checkout that is ready is told to the relay that attaches too', async () => {
    const f = flaky(0, gateRefusal);
    const s = session(f.fetch);
    await s.checkoutDone;
    const seen: Frame[] = [];
    s.attach((frame) => seen.push(frame));
    await s.onFrame({ t: 'attach', seq: 0 });
    expect(seen.filter((fr) => fr.t === 'checkout').at(-1)?.state).toBe('ready');
  });
});
