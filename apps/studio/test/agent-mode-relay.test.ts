// Task 2.3 (S1 A-S2) — the one channel the sidecar's ACP is exposed on. The agent's own shell runs in
// the same container on the same loopback; it must not be able to drive the session. The secret is
// the relay's own, paired before any agent exists, and never present in this container's env or files.
import { afterEach, describe, expect, test } from 'bun:test';

import { RELAY_HEADER, startRelayChannel } from '../agent-mode/relay-server.ts';
import type { Frame } from '../agent-mode/session.ts';

const SECRET = 'relay-secret-0123456789abcdefghijklmnop'; // 38 chars
const OTHER = 'other-secret-0123456789abcdefghijklmnopq';

let stops: Array<() => void> = [];
afterEach(() => {
  for (const s of stops) s();
  stops = [];
});

function channel(over: { canPair?: () => boolean } = {}) {
  const frames: Frame[] = [];
  const attached: Array<((f: Frame) => void) | null> = [];
  const ch = startRelayChannel({
    port: 0,
    hostname: '127.0.0.1',
    canPair: over.canPair ?? (() => true),
    hello: () => ({ t: 'hello', protocol: 1 }),
    onFrame: (f) => void frames.push(f),
    onAttach: (s) => void attached.push(s),
  });
  stops.push(ch.stop);
  return { ...ch, frames, attached, url: `ws://127.0.0.1:${ch.port}/acp` };
}

/** Open a WebSocket and report whether the handshake was accepted; collects frames until closed. */
function connect(url: string, secret?: string) {
  return new Promise<{ ok: boolean; ws?: WebSocket; got: Frame[] }>((resolve) => {
    const got: Frame[] = [];
    const ws = new WebSocket(url, { headers: secret ? { [RELAY_HEADER]: secret } : {} } as never);
    ws.onmessage = (e) => got.push(JSON.parse(String(e.data)));
    ws.onopen = () => resolve({ ok: true, ws, got });
    ws.onerror = () => resolve({ ok: false, got });
  });
}

const until = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  if (!cond()) throw new Error('timed out');
};

describe('relay channel authentication', () => {
  test('a loopback client without the secret is refused — before and after pairing', async () => {
    const c = channel();
    expect((await connect(c.url)).ok).toBe(false);
    expect((await connect(c.url, 'short')).ok).toBe(false); // not even secret-shaped
    const relay = await connect(c.url, SECRET);
    expect(relay.ok).toBe(true);
    // now paired: the agent's own shell, on the same loopback, has no secret
    expect((await connect(c.url)).ok).toBe(false);
    expect((await connect(c.url, OTHER)).ok).toBe(false);
    const raw = await fetch(`http://127.0.0.1:${c.port}/acp`, {
      headers: { upgrade: 'websocket', connection: 'Upgrade' },
    });
    expect(raw.status).toBe(401);
    relay.ws?.close();
  });

  test('the paired relay gets the hello frame and its frames reach the session', async () => {
    const c = channel();
    const relay = await connect(c.url, SECRET);
    await until(() => relay.got.length > 0);
    expect(relay.got[0]).toEqual({ t: 'hello', protocol: 1 });
    relay.ws?.send(JSON.stringify({ t: 'prompt', text: 'hi' }));
    await until(() => c.frames.length > 0);
    expect(c.frames).toEqual([{ t: 'prompt', text: 'hi' }]);
    relay.ws?.send('not json');
    relay.ws?.send(JSON.stringify({ nope: 1 }));
    await until(() => relay.got.filter((f) => f.t === 'error').length === 2);
    expect(c.frames).toHaveLength(1);
    relay.ws?.close();
  });

  test('pairing is closed once an agent exists: a first contact then is refused', async () => {
    let agent = false;
    const c = channel({ canPair: () => !agent });
    agent = true; // the bridge was started (it cannot have been, unpaired — this is the belt)
    expect((await connect(c.url, SECRET)).ok).toBe(false);
    const health = await (await fetch(`http://127.0.0.1:${c.port}/health`)).json();
    expect(health).toEqual({ ok: true, paired: false });
  });

  test('/health is open and says only whether a relay paired', async () => {
    const c = channel();
    expect(await (await fetch(`http://127.0.0.1:${c.port}/health`)).json()).toEqual({
      ok: true,
      paired: false,
    });
    const relay = await connect(c.url, SECRET);
    const text = await (await fetch(`http://127.0.0.1:${c.port}/health`)).text();
    expect(JSON.parse(text)).toEqual({ ok: true, paired: true });
    expect(text).not.toContain(SECRET);
    relay.ws?.close();
  });

  test('a reconnect with the same secret supersedes the old socket; frames from the old one are dropped', async () => {
    const c = channel();
    const first = await connect(c.url, SECRET);
    let closedWith = 0;
    first.ws!.onclose = (e) => {
      closedWith = e.code;
    };
    const second = await connect(c.url, SECRET);
    expect(second.ok).toBe(true);
    await until(() => closedWith !== 0);
    expect(closedWith).toBe(4001);
    second.ws?.send(JSON.stringify({ t: 'cancel' }));
    await until(() => c.frames.length === 1);
    second.ws?.close();
  });

  test('losing the relay detaches the session (the bridge then denies unanswered cards)', async () => {
    const c = channel();
    const relay = await connect(c.url, SECRET);
    await until(() => c.attached.length === 1 && c.attached[0] !== null);
    relay.ws?.close();
    await until(() => c.attached.length === 2);
    expect(c.attached[1]).toBeNull();
  });

  test('the wrong path and method are 404', async () => {
    const c = channel();
    expect((await fetch(`http://127.0.0.1:${c.port}/`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${c.port}/_api/anything`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${c.port}/acp`, { method: 'POST' })).status).toBe(404);
  });
});
