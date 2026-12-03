// The dev-only local agent harness (scripts/dev/LOCAL-AGENT.md): the pieces that need no Docker.
// Run: bun test ./scripts/dev/local-agent.test.mjs
import { describe, expect, test } from 'bun:test';
import { parseTicketClaims, TICKET_RE } from '../../apps/agent/session-config.mjs';
import { decodeTicket } from '../../apps/studio/agent-relay/relay.ts';
import { createControlPlane } from './local-agent/control-plane.mjs';
import {
  applyStubEdit,
  createStubModel,
  decide,
  STUB_MARK,
  stripReadNumbers,
  targetRelOf,
} from './local-agent/stub-model.mjs';
import { installWorkerGlobals, makeSocketPair } from './local-agent/workers-shim.mjs';

const KEY = 'stub-local-dev-key-not-a-secret';

describe('the fake control plane', () => {
  test('a minted ticket reads the same at the relay and at the agent Worker', async () => {
    const cp = createControlPlane({ key: KEY });
    const t = await cp.mintTicket({
      projectId: 'local',
      provider: 'anthropic',
      email: 'You@Local.test',
    });
    expect(TICKET_RE.test(t.ticket)).toBe(true);
    const atRelay = decodeTicket(t.ticket, Date.now());
    expect(atRelay).toMatchObject({
      sid: t.sessionId,
      provider: 'anthropic',
      email: 'you@local.test',
    });
    expect(parseTicketClaims(t.ticket)).toMatchObject({
      projectId: 'local',
      provider: 'anthropic',
      sessionId: t.sessionId,
      accountId: cp.accountId,
    });
  });

  test('redeem is single-use and checks the signature', async () => {
    const cp = createControlPlane({ key: KEY });
    const t = await cp.mintTicket({ projectId: 'local', provider: 'anthropic', email: 'a@b.c' });
    const forged = `${t.ticket.slice(0, -2)}${t.ticket.endsWith('AA') ? 'BB' : 'AA'}`;
    expect(await cp.AI_KEY_HANDOUT.redeem(forged)).toEqual({ ok: false, reason: 'bad-signature' });
    const first = await cp.AI_KEY_HANDOUT.redeem(t.ticket);
    expect(first).toMatchObject({ ok: true, key: KEY, provider: 'anthropic' });
    expect(await cp.AI_KEY_HANDOUT.redeem(t.ticket)).toEqual({ ok: false, reason: 'used' });
    expect(await cp.AI_KEY_HANDOUT.keyStatus({ account: cp.accountId })).toEqual({
      status: 'active',
    });
  });

  test('another control plane (another boot secret) cannot redeem it', async () => {
    const a = createControlPlane({ key: KEY });
    const b = createControlPlane({ key: KEY });
    const t = await a.mintTicket({ projectId: 'local', provider: 'anthropic', email: 'a@b.c' });
    expect(await b.AI_KEY_HANDOUT.redeem(t.ticket)).toEqual({ ok: false, reason: 'bad-signature' });
  });

  test('an expired ticket is refused', async () => {
    let now = Date.now();
    const cp = createControlPlane({ key: KEY, now: () => now });
    const t = await cp.mintTicket({ projectId: 'local', provider: 'anthropic', email: 'a@b.c' });
    now += 3 * 60_000;
    expect(await cp.AI_KEY_HANDOUT.redeem(t.ticket)).toEqual({ ok: false, reason: 'expired' });
  });
});

describe('the stub model', () => {
  const WORK = '/tmp/agent-home.AbC123/.maude-agent/ses_x/work';
  const body = (messages) => ({
    model: 'claude-x',
    system: [
      {
        type: 'text',
        text: `Here is useful information about the environment:\nWorking directory: ${WORK}\n`,
      },
    ],
    tools: [{ name: 'Read' }, { name: 'Write' }, { name: 'Bash' }],
    messages,
  });

  test('a prompt → Read the named canvas → Write it with the stamp → text', () => {
    const user = {
      role: 'user',
      content: [{ type: 'text', text: 'Change .design/ui/about.tsx please' }],
    };
    const s1 = decide(body([user]), 1);
    expect(s1).toMatchObject({
      kind: 'tool',
      name: 'Read',
      input: { file_path: `${WORK}/.design/ui/about.tsx` },
    });

    const read =
      '     1\texport default function A() {\n     2\t  return <h1>About</h1>;\n     3\t}\n';
    const s2 = decide(
      body([
        user,
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: s1.id, name: 'Read', input: s1.input }],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: s1.id, content: read }] },
      ]),
      2
    );
    expect(s2.kind).toBe('tool');
    expect(s2.name).toBe('Write');
    expect(s2.input.file_path).toBe(s1.input.file_path);
    expect(s2.input.content).toContain(`About · ${STUB_MARK} at`);
    expect(s2.input.content.startsWith('export default function A() {\n')).toBe(true);

    const s3 = decide(
      body([
        user,
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: s2.id, name: 'Write', input: s2.input }],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: s2.id, content: 'ok' }] },
      ]),
      3
    );
    expect(s3.kind).toBe('text');
  });

  test('defaults to ui/home.tsx; a second edit replaces the stamp', () => {
    expect(targetRelOf('make it nicer')).toBe('ui/home.tsx');
    const once = applyStubEdit('<h1>X</h1>\n', new Date('2026-01-01T10:00:00Z'));
    const twice = applyStubEdit(once, new Date('2026-01-01T11:00:00Z'));
    expect(twice).toBe(`<h1>X · ${STUB_MARK} at 11:00:00</h1>\n`);
    expect(applyStubEdit('const a = 1;\n')).toContain(`// ${STUB_MARK} at`);
    expect(stripReadNumbers('     1→a\n     2→\n<system-reminder>x</system-reminder>')).toBe(
      'a\n\n'
    );
  });

  test('without the tools it answers in text; a wrong key is a 401', async () => {
    expect(decide({ messages: [{ role: 'user', content: 'title?' }] }).kind).toBe('text');
    const m = createStubModel({ key: KEY });
    const bad = await m.fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': 'maude-gate-placeholder' },
      body: '{}',
    });
    expect(bad.status).toBe(401);
    const ok = await m.fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': KEY },
      body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain('event: message_stop');
    expect(JSON.stringify(m.seen)).not.toContain(KEY);
  });
});

describe('the stub model, newer Claude Code shapes', () => {
  test('trailing system messages do not hide the person’s prompt', () => {
    const s = decide({
      system: 'Working directory: /w',
      tools: [{ name: 'Read' }, { name: 'Write' }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'edit it' }] },
        { role: 'system', content: 'Available agent types for the Agent tool: …' },
      ],
    });
    expect(s).toMatchObject({
      kind: 'tool',
      name: 'Read',
      input: { file_path: '/w/.design/ui/home.tsx' },
    });
  });
});

describe('the workerd shims', () => {
  test('a 101 Response keeps its webSocket; a pair delivers frames sent before the far end listened', async () => {
    installWorkerGlobals();
    const [client, server] = makeSocketPair();
    const r = new Response(null, { status: 101, webSocket: client });
    expect(r.webSocket).toBe(client);
    server.send('early');
    await Promise.resolve();
    const got = [];
    client.addEventListener('message', (ev) => got.push(ev.data));
    const closed = new Promise((res) => server.addEventListener('close', (ev) => res(ev.code)));
    client.close(4000, 'bye');
    expect(await closed).toBe(4000);
    expect(got).toEqual(['early']);
    expect(Array.isArray([...Object.values(new WebSocketPair())])).toBe(true);
  });
});
