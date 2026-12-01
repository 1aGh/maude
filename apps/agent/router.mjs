// The `apps/agent` Worker's fetch surface (plan feature-cloud-cell-agent-byok, Task 2.2; relay
// contract `.ai/plans/notes/cloud-agent-relay-contract.md`).
//
//   POST /sessions/start          { ticket, sessionId, provider, agentToken }
//   POST /sessions/:id/token      { agentToken }
//   POST /sessions/:id/stop
//   GET  /sessions/:id/acp        WebSocket upgrade, header x-maude-relay
//   GET  /sessions/:id/health
//
// WHO MAY CALL. Only the cells Worker, over the `AGENT` service binding. Cloudflare does not tell a
// Worker whether a call came through a binding, and this Worker needs a deployable target
// (`workers_dev = true`, or a container rollout never attaches, see apps/cells/wrangler.toml), so a
// public URL exists. Nothing on it answers. A request is a binding call only if BOTH hold:
//   1. its URL host is `agent.internal`: a name only the cells Worker chooses when it builds the
//      request. Every public route carries the public hostname, and that is not forgeable;
//   2. it carries `x-maude-agent-binding` equal to the shared secret `AGENT_BINDING_SECRET`, which
//      only the cells Worker's env holds (never a container's, never `cellEnv`'s).
// Everything else, including a correct path with a wrong host or a missing secret, is a plain 404:
// the feature looks like it does not exist. Two checks because this Worker spends people's keys.
//
// WHERE THE PROJECT COMES FROM. `x-maude-project` is set by the cells Worker from its own identity
// of the calling cell, and is trusted ONLY on a verified binding call. The body never names it.

import {
  agentKilled,
  MAX_START_BODY_BYTES,
  normalizeProvider,
  PROJECT_RE,
  PROVIDERS,
  REASON_STATUS,
  SESSION_ID_RE,
} from './session-config.mjs';

export const BINDING_HOST = 'agent.internal';
export const BINDING_HEADER = 'x-maude-agent-binding';
export const PROJECT_HEADER = 'x-maude-project';
export const MIN_BINDING_SECRET_CHARS = 32;

const ACP_HEADERS = Object.freeze([
  'upgrade',
  'connection',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-protocol',
  'sec-websocket-extensions',
  'x-maude-relay',
]);

const NOT_FOUND = () => new Response('not found', { status: 404 });

const enc = new TextEncoder();

/** Constant-time equality of two strings, without leaking the length of the secret. */
export async function safeEqual(a, b) {
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const x = new Uint8Array(da);
  const y = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/** Is this request a call through the `AGENT` service binding of the cells Worker? */
export async function isBindingCall(request, env) {
  let host;
  try {
    host = new URL(request.url).hostname;
  } catch {
    return false;
  }
  if (host !== BINDING_HOST) return false;
  const want = env?.AGENT_BINDING_SECRET;
  if (typeof want !== 'string' || want.length < MIN_BINDING_SECRET_CHARS) return false;
  return safeEqual(request.headers.get(BINDING_HEADER) ?? '', want);
}

function answer(body, okStatus = 200) {
  const status = body?.ok === false ? (REASON_STATUS[body.reason] ?? 400) : okStatus;
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

const fail = (reason) => answer({ ok: false, reason });

async function readJson(request) {
  const cl = request.headers.get('content-length');
  if (cl !== null && (!/^[0-9]{1,9}$/.test(cl) || Number(cl) > MAX_START_BODY_BYTES)) return null;
  let text;
  try {
    text = await request.text();
  } catch {
    return null;
  }
  if (enc.encode(text).length > MAX_START_BODY_BYTES) return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

const sessionName = (project, sessionId) => `${project}:${sessionId}`;

/** The session's container-class stub, or `null` when no session of that id was ever claimed. */
async function locate(env, project, sessionId) {
  const name = sessionName(project, sessionId);
  const idx = env.AGENT_INDEX.get(env.AGENT_INDEX.idFromName(name));
  const provider = await idx.provider();
  if (!provider || !Object.hasOwn(PROVIDERS, provider)) return null;
  const ns = env[PROVIDERS[provider].binding];
  return ns ? ns.get(ns.idFromName(name)) : null;
}

/** The Worker's `fetch`. */
export async function handle(request, env) {
  if (!(await isBindingCall(request, env))) return NOT_FOUND();

  const url = new URL(request.url);
  const m = /^\/sessions\/(?:(start)|([A-Za-z0-9_-]{8,64})\/(token|stop|acp|health))$/.exec(
    url.pathname
  );
  if (!m) return NOT_FOUND();
  const [, isStart, sessionId, verb] = m;
  const method = request.method;
  const wanted = isStart || verb === 'token' || verb === 'stop' ? 'POST' : 'GET';
  if (method !== wanted) return new Response('method not allowed', { status: 405 });

  const project = request.headers.get(PROJECT_HEADER) ?? '';
  if (!PROJECT_RE.test(project)) return fail('bad-request');

  if (isStart) return start(request, env, project);

  if (!SESSION_ID_RE.test(sessionId)) return NOT_FOUND();
  const stub = await locate(env, project, sessionId);
  if (!stub) return answer({ ok: false, reason: 'session-ended' });

  if (verb === 'token') {
    const body = await readJson(request);
    if (!body) return fail('bad-request');
    return answer(await stub.refreshToken({ agentToken: body.agentToken }));
  }
  if (verb === 'stop') return answer(await stub.stopSession());
  const headers = new Headers();
  for (const name of ACP_HEADERS) {
    const v = request.headers.get(name);
    if (v !== null) headers.set(name, v);
  }
  if (verb === 'acp') {
    return stub.fetch(new Request('http://session/acp', { method: 'GET', headers }));
  }
  // health
  const res = await stub.fetch(new Request('http://session/health'));
  return answer(await res.json().catch(() => ({ ok: false, reason: 'unavailable' })));
}

async function start(request, env, project) {
  // The kill switch is read before any object is touched.
  if (agentKilled(env)) return fail('killed');
  const body = await readJson(request);
  if (!body) return fail('bad-request');
  const provider = normalizeProvider(body.provider);
  if (
    !provider ||
    typeof body.sessionId !== 'string' ||
    !SESSION_ID_RE.test(body.sessionId) ||
    typeof body.ticket !== 'string' ||
    typeof body.agentToken !== 'string'
  ) {
    return fail('bad-request');
  }
  const name = sessionName(project, body.sessionId);
  // One id starts once, in one provider's class.
  const claim = await env.AGENT_INDEX.get(env.AGENT_INDEX.idFromName(name)).claim(provider);
  if (!claim?.ok) return fail(claim?.reason ?? 'bad-request');
  const ns = env[PROVIDERS[provider].binding];
  if (!ns) return fail('unavailable');
  const stub = ns.get(ns.idFromName(name));
  return answer(
    await stub.startSession(
      {
        ticket: body.ticket,
        sessionId: body.sessionId,
        provider,
        agentToken: body.agentToken,
      },
      project
    )
  );
}
