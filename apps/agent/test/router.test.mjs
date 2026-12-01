// The Worker's fetch surface: nothing answers a public caller, a binding call is told apart by its
// host AND its shared secret, the project is the header's, and each verb reaches the right
// provider's object.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { BINDING_HEADER, BINDING_HOST, handle, isBindingCall, PROJECT_HEADER } from '../router.mjs';
import { makeTicket, PROJECT, RELAY, SESSION, TOKEN, TOKEN2 } from './session-harness.mjs';

const SECRET = 'B'.repeat(48);

function fakeNamespace(name, log, behaviour = {}) {
  return {
    idFromName: (n) => `${name}/${n}`,
    idFromString: (n) => n,
    get: (id) => ({
      id,
      startSession: async (body, project) => {
        log.push({ call: 'startSession', id, body, project });
        return behaviour.start ?? { ok: true, sessionId: body.sessionId };
      },
      refreshToken: async (body) => {
        log.push({ call: 'refreshToken', id, body });
        return { ok: true };
      },
      stopSession: async () => {
        log.push({ call: 'stopSession', id });
        return { ok: true };
      },
      fetch: async (req) => {
        log.push({
          call: 'fetch',
          id,
          url: req.url,
          headers: Object.fromEntries(req.headers.entries()),
        });
        return new Response(JSON.stringify({ ok: true, paired: true }), {
          headers: { 'content-type': 'application/json' },
        });
      },
      // the index
      claim: async (provider) => {
        log.push({ call: 'claim', id, provider });
        if (behaviour.claimed?.has(id)) return { ok: false, reason: 'session-exists' };
        behaviour.claimed?.add(id);
        owners.set(id, provider);
        return { ok: true };
      },
      provider: async () => owners.get(id) ?? null,
    }),
  };
}
const owners = new Map();

function makeEnv(over = {}) {
  owners.clear();
  const log = [];
  const claimed = new Set();
  return {
    log,
    env: {
      AGENT_BINDING_SECRET: SECRET,
      AGENT_INDEX: fakeNamespace('index', log, { claimed }),
      AGENT_CLAUDE: fakeNamespace('claude', log),
      AGENT_CODEX: fakeNamespace('codex', log),
      AGENT_GEMINI: fakeNamespace('gemini', log),
      ...over,
    },
  };
}

const call = (
  path,
  {
    method = 'POST',
    body,
    headers = {},
    host = BINDING_HOST,
    secret = SECRET,
    project = PROJECT,
  } = {}
) =>
  new Request(`http://${host}${path}`, {
    method,
    headers: {
      ...(secret === null ? {} : { [BINDING_HEADER]: secret }),
      ...(project === null ? {} : { [PROJECT_HEADER]: project }),
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });

const START = () => ({
  ticket: makeTicket(),
  sessionId: SESSION,
  provider: 'anthropic',
  agentToken: TOKEN,
});

// ------------------------------------------------------------------ public vs binding

test('a public request answers 404 on every path, with or without the secret', async () => {
  const { env, log } = makeEnv();
  for (const host of [
    'maude-agent.example.workers.dev',
    'agent.cloud.maude.sh',
    'localhost',
    'AGENT.internal.evil.example',
  ]) {
    for (const path of [
      '/sessions/start',
      `/sessions/${SESSION}/stop`,
      `/sessions/${SESSION}/acp`,
      '/',
      '/health',
    ]) {
      for (const secret of [null, SECRET, 'wrong']) {
        const res = await handle(call(path, { host, secret, body: START() }), env);
        assert.equal(res.status, 404, `${host}${path} secret=${secret}`);
        assert.equal(await res.text(), 'not found');
      }
    }
  }
  assert.equal(log.length, 0, 'a public request reached a Durable Object');
});

test('the internal host without the right secret is also a plain 404', async () => {
  const { env, log } = makeEnv();
  for (const secret of [null, '', 'wrong', `${SECRET}x`, SECRET.slice(1)]) {
    const res = await handle(call('/sessions/start', { secret, body: START() }), env);
    assert.equal(res.status, 404);
  }
  assert.equal(log.length, 0);
});

test('with no secret configured (or a short one) nothing is a binding call', async () => {
  for (const v of [undefined, '', 'short', 42]) {
    const { env } = makeEnv({ AGENT_BINDING_SECRET: v });
    assert.equal(await isBindingCall(call('/sessions/start', { secret: v ?? '' }), env), false);
    assert.equal(
      (await handle(call('/sessions/start', { secret: String(v ?? ''), body: START() }), env))
        .status,
      404
    );
  }
});

test('a binding call reaches the routes; unknown paths and wrong verbs do not', async () => {
  const { env } = makeEnv();
  assert.equal((await handle(call('/nope', { body: {} }), env)).status, 404);
  assert.equal((await handle(call('/sessions/x/stop', { body: {} }), env)).status, 404);
  assert.equal(
    (await handle(call(`/sessions/${SESSION}/stop`, { method: 'GET' }), env)).status,
    405
  );
  assert.equal((await handle(call('/sessions/start', { method: 'GET' }), env)).status, 405);
  assert.equal(
    (await handle(call(`/sessions/${SESSION}/acp`, { method: 'POST', body: {} }), env)).status,
    405
  );
});

test('the response never carries the binding secret', async () => {
  const { env } = makeEnv();
  const res = await handle(call('/sessions/start', { body: START() }), env);
  const all = JSON.stringify([await res.text(), [...res.headers.entries()]]);
  assert.ok(!all.includes(SECRET));
});

// ------------------------------------------------------------------ start

test('start: the project is the header, the object id is project:sessionId, the provider picks the class', async () => {
  const { env, log } = makeEnv();
  const res = await handle(
    call('/sessions/start', { body: { ...START(), project: 'someone-else' } }),
    env
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, sessionId: SESSION });
  const started = log.find((l) => l.call === 'startSession');
  assert.equal(started.id, `claude/${PROJECT}:${SESSION}`);
  assert.equal(started.project, PROJECT);
  assert.deepEqual(Object.keys(started.body).sort(), [
    'agentToken',
    'provider',
    'sessionId',
    'ticket',
  ]);
  assert.equal(log.find((l) => l.call === 'claim').provider, 'anthropic');
});

test('start: openai goes to the codex class, gemini to the gemini class, claude/codex spellings are accepted', async () => {
  for (const [provider, want, norm] of [
    ['openai', 'codex', 'openai'],
    ['codex', 'codex', 'openai'],
    ['gemini', 'gemini', 'gemini'],
    ['claude', 'claude', 'anthropic'],
  ]) {
    const { env, log } = makeEnv();
    const res = await handle(call('/sessions/start', { body: { ...START(), provider } }), env);
    assert.equal(res.status, 200, provider);
    assert.equal(log.find((l) => l.call === 'startSession').id, `${want}/${PROJECT}:${SESSION}`);
    assert.equal(log.find((l) => l.call === 'claim').provider, norm);
  }
});

test('start: the same session id twice is session-exists (409) and never starts twice', async () => {
  const { env, log } = makeEnv();
  assert.equal((await handle(call('/sessions/start', { body: START() }), env)).status, 200);
  const again = await handle(call('/sessions/start', { body: START() }), env);
  assert.equal(again.status, 409);
  assert.deepEqual(await again.json(), { ok: false, reason: 'session-exists' });
  assert.equal(log.filter((l) => l.call === 'startSession').length, 1);
});

test('start: the kill switch refuses before any object is touched', async () => {
  const { env, log } = makeEnv({ AGENT_KILL: '1' });
  const res = await handle(call('/sessions/start', { body: START() }), env);
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { ok: false, reason: 'killed' });
  assert.equal(log.length, 0);
});

test('start: bad bodies and a bad project header are 400s that touch nothing', async () => {
  const { env, log } = makeEnv();
  for (const body of [
    { ...START(), provider: 'mistral' },
    { ...START(), sessionId: 'x' },
    { ...START(), ticket: 5 },
    { ...START(), agentToken: undefined },
  ]) {
    assert.equal((await handle(call('/sessions/start', { body }), env)).status, 400);
  }
  for (const project of [null, '', 'Bad Project', '../x', `${'a'.repeat(5)}/`]) {
    assert.equal(
      (await handle(call('/sessions/start', { project, body: START() }), env)).status,
      400
    );
  }
  const huge = await handle(
    call('/sessions/start', { body: { ...START(), pad: 'x'.repeat(20_000) } }),
    env
  );
  assert.equal(huge.status, 400);
  const notJson = await handle(
    new Request(`http://${BINDING_HOST}/sessions/start`, {
      method: 'POST',
      headers: { [BINDING_HEADER]: SECRET, [PROJECT_HEADER]: PROJECT },
      body: 'not json',
    }),
    env
  );
  assert.equal(notJson.status, 400);
  assert.equal(log.length, 0);
});

test('start: a refusal from the session is its status and fixed reason', async () => {
  const log = [];
  const claimed = new Set();
  const env = {
    AGENT_BINDING_SECRET: SECRET,
    AGENT_INDEX: fakeNamespace('index', log, { claimed }),
    AGENT_CLAUDE: fakeNamespace('claude', log, { start: { ok: false, reason: 'ticket-mismatch' } }),
  };
  const res = await handle(call('/sessions/start', { body: START() }), env);
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { ok: false, reason: 'ticket-mismatch' });
});

// ------------------------------------------------------------------ the other verbs

async function withStarted(provider = 'anthropic') {
  const t = makeEnv();
  const res = await handle(call('/sessions/start', { body: { ...START(), provider } }), t.env);
  assert.equal(res.status, 200);
  t.log.length = 0;
  return t;
}

test('token, stop, health and acp find the session in the class that owns it', async () => {
  for (const [provider, cls] of [
    ['anthropic', 'claude'],
    ['openai', 'codex'],
    ['gemini', 'gemini'],
  ]) {
    const { env, log } = await withStarted(provider);
    const id = `${cls}/${PROJECT}:${SESSION}`;

    assert.equal(
      (await handle(call(`/sessions/${SESSION}/token`, { body: { agentToken: TOKEN2 } }), env))
        .status,
      200
    );
    assert.deepEqual(
      log.find((l) => l.call === 'refreshToken'),
      {
        call: 'refreshToken',
        id,
        body: { agentToken: TOKEN2 },
      }
    );
    assert.equal((await handle(call(`/sessions/${SESSION}/stop`), env)).status, 200);
    assert.equal(log.find((l) => l.call === 'stopSession').id, id);
    const health = await handle(call(`/sessions/${SESSION}/health`, { method: 'GET' }), env);
    assert.deepEqual(await health.json(), { ok: true, paired: true });
    assert.equal(log.find((l) => l.call === 'fetch' && l.url.endsWith('/health')).id, id);
  }
});

test('acp: the DO gets the upgrade and the relay secret, never the binding secret, cookie or authorization', async () => {
  const { env, log } = await withStarted();
  const res = await handle(
    call(`/sessions/${SESSION}/acp`, {
      method: 'GET',
      headers: {
        upgrade: 'websocket',
        connection: 'Upgrade',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'sec-websocket-version': '13',
        'x-maude-relay': RELAY,
        cookie: 'a=b',
        authorization: 'Bearer nope',
      },
    }),
    env
  );
  assert.equal(res.status, 200);
  const f = log.find((l) => l.call === 'fetch');
  assert.equal(f.url, 'http://session/acp');
  assert.equal(f.headers['x-maude-relay'], RELAY);
  assert.equal(f.headers.upgrade, 'websocket');
  for (const h of ['cookie', 'authorization', BINDING_HEADER, PROJECT_HEADER]) {
    assert.equal(f.headers[h], undefined, `${h} reached the Durable Object`);
  }
});

test('a session id nobody started is session-ended, another project cannot reach it, and nothing is created', async () => {
  const { env, log } = await withStarted();
  const res = await handle(call(`/sessions/${SESSION}/stop`, { project: 'someone-else' }), env);
  assert.equal(res.status, 410);
  assert.deepEqual(await res.json(), { ok: false, reason: 'session-ended' });
  assert.equal(log.filter((l) => l.call === 'stopSession').length, 0);
  const unknown = await handle(call('/sessions/ses_NEVER_STARTED_1234567/stop'), env);
  assert.equal(unknown.status, 410);
});
