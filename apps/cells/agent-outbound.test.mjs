// `http://agent.internal/…` from a cell container (Task 2.2): the project is the CELL'S identity,
// any inbound copy of it is dropped, and the container can reach nothing the contract does not list.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AGENT_HOST, agentOutbound, BINDING_HEADER, PROJECT_HEADER } from './agent-outbound.mjs';

const SECRET = 'S'.repeat(48);
const SESSION = 'ses_AbCdEfGhIjKlMnOpQrStUvWx';

function makeEnv({ tenant = 'proj-main', reply, identity } = {}) {
  const calls = [];
  const identities = [];
  return {
    calls,
    identities,
    env: {
      AGENT_BINDING_SECRET: SECRET,
      AGENT: {
        fetch: async (request) => {
          calls.push({
            url: request.url,
            method: request.method,
            headers: Object.fromEntries(request.headers.entries()),
            body: request.body ? await request.text() : null,
          });
          return reply ? reply(request) : Response.json({ ok: true });
        },
      },
      MAUDE_CELL: {
        idFromString: (id) => `cell:${id}`,
        get: (id) => ({
          agentIdentity: async () => {
            identities.push(id);
            if (identity) return identity();
            return { tenant };
          },
        }),
      },
    },
  };
}

const post = (path, { body = '{"ticket":"t"}', headers = {} } = {}) =>
  new Request(`http://${AGENT_HOST}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  });
const ctx = { containerId: 'abc123', className: 'MaudeCellB' };

test("x-maude-project is the calling cell's own tenant; an inbound copy is dropped", async () => {
  const { env, calls, identities } = makeEnv({ tenant: 'proj-main' });
  const res = await agentOutbound(
    post('/sessions/start', { headers: { [PROJECT_HEADER]: 'victim-project' } }),
    env,
    ctx
  );
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers[PROJECT_HEADER], 'proj-main');
  assert.equal(calls[0].headers[BINDING_HEADER], SECRET);
  assert.deepEqual(identities, ['cell:abc123'], 'the identity comes from the runtime container id');
  assert.equal(calls[0].url, 'http://agent.internal/sessions/start');
});

test('the request is rebuilt: only the allow-list of headers crosses, a forged binding header does not', async () => {
  const { env, calls } = makeEnv();
  await agentOutbound(
    post('/sessions/start', {
      headers: {
        [BINDING_HEADER]: 'forged',
        authorization: 'Bearer cell-secret',
        cookie: 'session=1',
        'x-forwarded-for': '1.2.3.4',
        host: 'evil.example',
        'x-maude-relay': 'R'.repeat(40),
      },
    }),
    env,
    ctx
  );
  const h = calls[0].headers;
  assert.equal(
    h[BINDING_HEADER],
    SECRET,
    "the binding secret is this Worker's, not the container's"
  );
  for (const dropped of ['authorization', 'cookie', 'x-forwarded-for']) {
    assert.equal(h[dropped], undefined, `${dropped} crossed to the agent Worker`);
  }
  assert.equal(h['x-maude-relay'], 'R'.repeat(40));
  assert.equal(h['content-type'], 'application/json');
});

test('the websocket handshake headers cross, on the acp path only', async () => {
  const { env, calls } = makeEnv({ reply: () => new Response(null, { status: 200 }) });
  await agentOutbound(
    new Request(`http://${AGENT_HOST}/sessions/${SESSION}/acp`, {
      headers: {
        upgrade: 'websocket',
        connection: 'Upgrade',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'sec-websocket-version': '13',
        'x-maude-relay': 'R'.repeat(40),
      },
    }),
    env,
    ctx
  );
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].headers.upgrade, 'websocket');
  assert.equal(calls[0].headers['sec-websocket-version'], '13');
  assert.equal(calls[0].headers[PROJECT_HEADER], 'proj-main');
});

test("only the contract's five routes with their verbs; everything else is refused", async () => {
  const ok = [
    ['POST', '/sessions/start'],
    ['POST', `/sessions/${SESSION}/token`],
    ['POST', `/sessions/${SESSION}/stop`],
    ['GET', `/sessions/${SESSION}/acp`],
    ['GET', `/sessions/${SESSION}/health`],
  ];
  for (const [method, path] of ok) {
    const { env, calls } = makeEnv();
    const res = await agentOutbound(
      new Request(`http://${AGENT_HOST}${path}`, {
        method,
        body: method === 'POST' ? '{}' : undefined,
      }),
      env,
      ctx
    );
    assert.equal(res.status, 200, `${method} ${path}`);
    assert.equal(calls.length, 1);
  }
  const refused = [
    ['GET', '/sessions/start', 405],
    ['POST', `/sessions/${SESSION}/acp`, 405],
    ['GET', `/sessions/${SESSION}/stop`, 405],
    ['POST', '/', 404],
    ['POST', '/sessions', 404],
    ['POST', '/sessions/start/extra', 404],
    ['POST', '/sessions/short/stop', 404],
    ['POST', `/sessions/${SESSION}/other`, 404],
    ['POST', '/sessions/%73tart', 404],
    ['POST', `/sessions/${SESSION}/stop?x=1`, 404],
  ];
  for (const [method, path, status] of refused) {
    const { env, calls } = makeEnv();
    const res = await agentOutbound(
      new Request(`http://${AGENT_HOST}${path}`, {
        method,
        body: method === 'POST' ? '{}' : undefined,
      }),
      env,
      ctx
    );
    assert.equal(res.status, status, `${method} ${path}`);
    assert.equal(calls.length, 0, `${method} ${path} reached the agent Worker`);
  }
});

test('no identity, no call: a cell that cannot name its tenant gets 403 and the agent Worker sees nothing', async () => {
  for (const identity of [
    () => ({ tenant: null }),
    () => ({ tenant: 'Not A Tenant!' }),
    () => {
      throw new Error('gone');
    },
    () => null,
  ]) {
    const { env, calls } = makeEnv({ identity });
    const res = await agentOutbound(post('/sessions/start'), env, ctx);
    assert.equal(res.status, 403);
    assert.equal(calls.length, 0);
  }
  const { env, calls } = makeEnv();
  assert.equal((await agentOutbound(post('/sessions/start'), env, {})).status, 403);
  assert.equal((await agentOutbound(post('/sessions/start'), env, { containerId: 7 })).status, 403);
  assert.equal(calls.length, 0);
});

test('without the AGENT binding or a real secret the answer is 503, nothing is forwarded', async () => {
  const { env } = makeEnv();
  for (const broken of [
    { ...env, AGENT: undefined },
    { ...env, AGENT_BINDING_SECRET: undefined },
    { ...env, AGENT_BINDING_SECRET: 'short' },
  ]) {
    const res = await agentOutbound(post('/sessions/start'), broken, ctx);
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { ok: false, reason: 'agent-unavailable' });
  }
});

test('a body over the cap is refused; a throwing binding is a 503; the secret is never in an answer', async () => {
  const { env, calls } = makeEnv();
  const big = await agentOutbound(post('/sessions/start', { body: 'x'.repeat(20_000) }), env, ctx);
  assert.equal(big.status, 413);
  assert.equal(calls.length, 0);

  const down = makeEnv({
    reply: () => {
      throw new Error(`down ${SECRET}`);
    },
  });
  const res = await agentOutbound(post('/sessions/start'), down.env, ctx);
  assert.equal(res.status, 503);
  const text = JSON.stringify([await res.text(), [...res.headers.entries()]]);
  assert.ok(!text.includes(SECRET));
});

test('a 101 websocket answer is handed back as it is; other answers keep status and content type only', async () => {
  const sock = { status: 200, webSocket: {} };
  const { env } = makeEnv({
    reply: () => ({ status: 101, webSocket: sock, headers: new Headers() }),
  });
  const res = await agentOutbound(
    new Request(`http://${AGENT_HOST}/sessions/${SESSION}/acp`, {
      headers: { upgrade: 'websocket' },
    }),
    env,
    ctx
  );
  assert.equal(res.status, 101);
  assert.equal(res.webSocket, sock);

  const other = makeEnv({
    reply: () =>
      new Response('{"ok":false,"reason":"killed"}', {
        status: 503,
        headers: { 'content-type': 'application/json', 'set-cookie': 'a=b', 'x-secret': 'y' },
      }),
  });
  const r2 = await agentOutbound(post('/sessions/start'), other.env, ctx);
  assert.equal(r2.status, 503);
  assert.equal(r2.headers.get('set-cookie'), null);
  assert.equal(r2.headers.get('x-secret'), null);
  assert.equal(r2.headers.get('content-type'), 'application/json');
});
