// `http://agent.internal/…` from a cell container: the way the cell's relay reaches the cloud agent
// (plan feature-cloud-cell-agent-byok, Task 2.2; relay contract
// `.ai/plans/notes/cloud-agent-relay-contract.md`).
//
// The container has no route to the agent Worker; the runtime hands this handler every request it
// makes to `agent.internal` (registered on `MaudeCellB.outboundByHost`, like `project-store.internal`),
// and this handler forwards it over the `AGENT` service binding.
//
// THE PROJECT IS THE CELL'S, NEVER THE REQUEST'S. `x-maude-project` is set here from the identity of
// the cell the runtime says is calling (`ctx.containerId` -> that cell's own tenant id); any
// `x-maude-project` the container sent is dropped with every other header it did not earn. The agent
// Worker trusts the header only on a call that also carries `AGENT_BINDING_SECRET`, which lives in
// THIS Worker's env and is never part of `cellEnv`, so a cell container cannot read it.
//
// The request is REBUILT, not filtered: a fixed URL on the internal host, a method and path the
// contract names, and a header allow-list. The container cannot reach a path the agent Worker does
// not list, set a header it does not, or smuggle a cookie or bearer through.

export const AGENT_HOST = 'agent.internal';
export const PROJECT_HEADER = 'x-maude-project';
export const BINDING_HEADER = 'x-maude-agent-binding';

const SESSION_ID = '[A-Za-z0-9_-]{8,64}';
/** Method + path pairs the relay may call. Anything else is a 404 from here. */
const ROUTES = [
  { method: 'POST', re: /^\/sessions\/start$/ },
  { method: 'POST', re: new RegExp(`^/sessions/${SESSION_ID}/(?:token|stop)$`) },
  { method: 'GET', re: new RegExp(`^/sessions/${SESSION_ID}/(?:acp|health)$`) },
];

/** What the relay may send. The upgrade set is what a WebSocket handshake needs. */
const FORWARD_HEADERS = Object.freeze([
  'content-type',
  'accept',
  'upgrade',
  'connection',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-protocol',
  'sec-websocket-extensions',
  'x-maude-relay',
]);
const SAFE_VALUE = /^[\x20-\x7e]{1,2048}$/;
/** `/sessions/start` and `/token` carry a ticket or a token: a few KB. */
const MAX_BODY_BYTES = 16 * 1024;
const TENANT_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const json = (status, body) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

/**
 * @param {Request} request   the container's request to `http://agent.internal/…`
 * @param {object} env        this Worker's env: `AGENT`, `AGENT_BINDING_SECRET`, `MAUDE_CELL`
 * @param {{ containerId?: string }} ctx
 */
export async function agentOutbound(request, env, ctx) {
  const secret = env?.AGENT_BINDING_SECRET;
  if (!env?.AGENT || typeof secret !== 'string' || secret.length < 32) {
    return json(503, { ok: false, reason: 'agent-unavailable' });
  }
  const url = new URL(request.url);
  const route = ROUTES.find((r) => r.re.test(url.pathname));
  if (!route || url.search) return new Response('not found', { status: 404 });
  if (request.method !== route.method) return new Response('method not allowed', { status: 405 });

  // Who is calling: the cell the RUNTIME names, resolved to its own tenant by the cell itself.
  let tenant = null;
  try {
    if (typeof ctx?.containerId === 'string' && env.MAUDE_CELL) {
      const cell = env.MAUDE_CELL.get(env.MAUDE_CELL.idFromString(ctx.containerId));
      tenant = (await cell.agentIdentity())?.tenant ?? null;
    }
  } catch {
    tenant = null;
  }
  if (typeof tenant !== 'string' || !TENANT_RE.test(tenant)) {
    return json(403, { ok: false, reason: 'no-identity' });
  }

  const headers = new Headers();
  for (const name of FORWARD_HEADERS) {
    const v = request.headers.get(name);
    if (v !== null && SAFE_VALUE.test(v)) headers.set(name, v);
  }
  headers.set(PROJECT_HEADER, tenant);
  headers.set(BINDING_HEADER, secret);

  const init = { method: request.method, headers };
  if (request.method === 'POST') {
    const cl = request.headers.get('content-length');
    if (cl !== null && (!/^[0-9]{1,9}$/.test(cl) || Number(cl) > MAX_BODY_BYTES)) {
      return json(413, { ok: false, reason: 'bad-request' });
    }
    const text = await request.text();
    if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
      return json(413, { ok: false, reason: 'bad-request' });
    }
    if (text) init.body = text;
  }

  let res;
  try {
    res = await env.AGENT.fetch(new Request(`http://${AGENT_HOST}${url.pathname}`, init));
  } catch {
    return json(503, { ok: false, reason: 'agent-unavailable' });
  }
  // A WebSocket upgrade answer carries the socket itself: hand it back as it is.
  if (res.status === 101) return res;
  return new Response(res.body, {
    status: res.status,
    headers: {
      'content-type': res.headers.get('content-type') ?? 'application/json',
      'cache-control': 'no-store',
    },
  });
}
