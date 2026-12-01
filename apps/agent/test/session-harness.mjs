// Fakes for the agent Worker's tests: a storage, a container, a key handout, a clock, and a
// session core wired over them. No Cloudflare, no network. Not a test file (no `.test.` in the
// name), so `node --test test/` loads it only as a module.

import { AgentSessionCore } from '../session-core.mjs';

export const KEY = 'sk-ant-CANARY-person-key-0123456789abcdef';
export const OTHER_KEY = 'sk-ant-CANARY-replaced-key-ffffffffff';
export const TOKEN = 'mxa1.AGENT-TOKEN-CANARY-0123456789.sig';
export const TOKEN2 = 'mxa1.AGENT-TOKEN-CANARY-REFRESHED-9876.sig';
export const PROJECT = 'proj-main';
export const SESSION = 'ses_AbCdEfGhIjKlMnOpQrStUvWx';
export const ACCOUNT = 'acc_person_1';
export const RELAY = 'R'.repeat(40);

const b64url = (s) => btoa(s).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');

/** A ticket shaped like the control plane's: `mat_<b64url claims>.<43-char sig>`. */
export function makeTicket({
  a = ACCOUNT,
  p = PROJECT,
  r = 'anthropic',
  s = SESSION,
  j = 'tk_one',
} = {}) {
  const payload = b64url(JSON.stringify({ j, a, p, r, s, x: 9_999_999_999_999 }));
  return `mat_${payload}.${'S'.repeat(43)}`;
}

export function makeStorage() {
  const map = new Map();
  return {
    map,
    get: async (k) => (map.has(k) ? structuredClone(map.get(k)) : undefined),
    put: async (k, v) => {
      map.set(k, structuredClone(v));
    },
    dump: () => JSON.stringify([...map.entries()]),
  };
}

/** `failures` start errors first (each with `message`), then success. */
export function makeContainer({ failures = [], fetchReply } = {}) {
  const c = {
    running_: false,
    starts: [],
    destroyed: 0,
    fetches: [],
    pending: [...failures],
    startAndWait: async (args) => {
      c.starts.push(args);
      const next = c.pending.shift();
      if (next !== undefined) throw new Error(next);
      c.running_ = true;
    },
    fetch: async (request, port) => {
      c.fetches.push({ request, port });
      return fetchReply
        ? fetchReply(request, port)
        : new Response(JSON.stringify({ ok: true, paired: true }), {
            headers: { 'content-type': 'application/json' },
          });
    },
    destroy: async () => {
      c.destroyed++;
      c.running_ = false;
    },
    running: () => c.running_,
  };
  return c;
}

export function makeHandout({ key = KEY, keyVersion = 7, statuses = [], redeemOver } = {}) {
  const h = {
    redeems: [],
    statusCalls: [],
    statuses: [...statuses],
    redeem: async (ticket) => {
      h.redeems.push(ticket);
      if (redeemOver) return redeemOver(ticket);
      return { ok: true, key, provider: 'anthropic', keyVersion, statusTtlSec: 60 };
    },
    keyStatus: async (q) => {
      h.statusCalls.push(q);
      const next = h.statuses.shift();
      if (next instanceof Error) throw next;
      return { status: next ?? 'active' };
    },
  };
  return h;
}

/** A mutable clock. */
export function makeClock(start = 1_000_000) {
  const clock = { t: start, now: () => clock.t, advance: (ms) => (clock.t += ms) };
  return clock;
}

export function makeCore(over = {}) {
  const storage = over.storage ?? makeStorage();
  const container = over.container ?? makeContainer();
  const handout = over.handout ?? makeHandout();
  const clock = over.clock ?? makeClock();
  const logs = [];
  const sleeps = [];
  const scheduled = [];
  const cellCalls = [];
  const env = {
    AI_KEY_HANDOUT: handout,
    CELL_ZONE: 'cloud.test',
    CELLS: {
      fetch: async (url, init) => {
        cellCalls.push({ url: String(url), init });
        return new Response('{"files":[]}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    },
    ...over.env,
  };
  const core = new AgentSessionCore({
    env,
    storage,
    container,
    now: clock.now,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    log: (entry) => logs.push(entry),
    schedule: async (seconds, method) => {
      scheduled.push({ seconds, method });
    },
    fetch: over.fetch,
    gateFn: over.gateFn,
    touch: over.touch,
    ...over.deps,
  });
  return { core, storage, container, handout, clock, logs, sleeps, scheduled, cellCalls, env };
}

export const startBody = (over = {}) => ({
  ticket: makeTicket(),
  sessionId: SESSION,
  provider: 'anthropic',
  agentToken: TOKEN,
  ...over,
});

/** Start a session and assert it worked. */
export async function started(over = {}) {
  const t = makeCore(over);
  const r = await t.core.start(startBody(), PROJECT);
  if (!r.ok) throw new Error(`start failed: ${r.reason}`);
  return t;
}
