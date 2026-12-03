// DEV ONLY — never shipped. The few workerd/Durable Object surfaces the REAL `apps/agent` code needs,
// rebuilt over Bun so `router.mjs`, `session-core.mjs`, `session-do.mjs` (createSessionClasses),
// `agent-index.mjs` and `egress-gate.mjs` run unchanged on a laptop (scripts/dev/LOCAL-AGENT.md).
//
//   installWorkerGlobals()   `Response` keeps `init.webSocket` (workerd's 101 hand-off) and
//                            `WebSocketPair` exists. Both only ADD what workerd has; nothing else changes.
//   createNamespace(cls, env) a Durable Object namespace: idFromName / idFromString / get, one live
//                            instance per name, in memory (an "eviction" is a restart of this process).
//   FakeDurableObject        the `cloudflare:workers` base `agent-index.mjs` extends.
//
// The storage is a Map. Nothing in it is a secret: session-core keeps the key in a JS field only.

/** A Response that carries `webSocket`, like workerd's. Installed once, idempotent. */
export function installWorkerGlobals() {
  if (!globalThis.__maudeLocalAgentShim) {
    const Native = globalThis.Response;
    class WorkerResponse extends Native {
      constructor(body, init) {
        super(body, init);
        if (init && typeof init === 'object' && 'webSocket' in init) {
          Object.defineProperty(this, 'webSocket', { value: init.webSocket, enumerable: false });
        }
      }
    }
    globalThis.Response = WorkerResponse;
    globalThis.WebSocketPair = class WebSocketPair {
      constructor() {
        const [a, b] = makeSocketPair();
        this[0] = a;
        this[1] = b;
      }
    };
    globalThis.__maudeLocalAgentShim = true;
  }
}

/**
 * Two linked in-memory socket ends (`send` on one is a `message` event on the other). Duck-typed like
 * workerd's WebSocket: `accept`, `addEventListener`, `send`, `close`. Events are delivered on a later
 * microtask, and `message` events wait for a listener (a frame sent before the far end is wired is kept).
 */
export function makeSocketPair() {
  const a = new PairEnd('client');
  const b = new PairEnd('server');
  a.peer = b;
  b.peer = a;
  return [a, b];
}

class PairEnd {
  constructor(name) {
    this.name = name;
    this.peer = null;
    this.listeners = new Map();
    this.queue = [];
    this.closed = false;
    this.readyState = 1;
  }
  accept() {}
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
    if (type === 'message' && this.queue.length) {
      const q = this.queue;
      this.queue = [];
      for (const ev of q) this.#emit('message', ev);
    }
  }
  removeEventListener(type, fn) {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((f) => f !== fn)
    );
  }
  send(data) {
    if (this.closed) throw new Error('socket closed');
    const peer = this.peer;
    queueMicrotask(() => peer.deliver('message', { data }));
  }
  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    const peer = this.peer;
    queueMicrotask(() => {
      if (!peer.closed) {
        peer.closed = true;
        peer.readyState = 3;
      }
      peer.deliver('close', { code, reason, wasClean: true });
    });
  }
  deliver(type, ev) {
    if (type === 'message' && !(this.listeners.get('message') ?? []).length) {
      this.queue.push(ev);
      return;
    }
    this.#emit(type, ev);
  }
  #emit(type, ev) {
    for (const fn of this.listeners.get(type) ?? []) {
      try {
        fn(ev);
      } catch {
        // a listener's fault is not the socket's
      }
    }
  }
}

/** DO storage over a Map: `get`, `put`, `delete`, `deleteAll`, `setAlarm`. */
export function makeStorage(onAlarm) {
  const map = new Map();
  let alarm = null;
  return {
    async get(key) {
      return map.has(key) ? structuredClone(map.get(key)) : undefined;
    },
    async put(key, value) {
      map.set(key, structuredClone(value));
    },
    async delete(key) {
      return map.delete(key);
    },
    async deleteAll() {
      map.clear();
    },
    async setAlarm(at) {
      if (alarm) clearTimeout(alarm);
      alarm = setTimeout(() => void onAlarm?.(), Math.max(0, Number(at) - Date.now()));
      alarm.unref?.();
    },
  };
}

/** The `cloudflare:workers` DurableObject base: `this.ctx`, `this.env`. */
export class FakeDurableObject {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}

/**
 * A Durable Object namespace. `makeCtx(name, getInstance)` builds the per-object `ctx` (storage etc.).
 * The id IS the name here (a real id is opaque; nothing in the agent code reads into one).
 */
export function createNamespace(cls, env, makeCtx) {
  const live = new Map();
  const ns = {
    idFromName: (name) => ({ name: String(name), toString: () => String(name) }),
    idFromString: (s) => ({ name: String(s), toString: () => String(s) }),
    get(id) {
      const name = String(id?.name ?? id);
      let inst = live.get(name);
      if (!inst) {
        const ctx = makeCtx(name, () => live.get(name));
        inst = new cls(ctx, env);
        live.set(name, inst);
      }
      return inst;
    },
    instances: () => [...live.values()],
  };
  return ns;
}

/** The ctx every fake object gets: an id, a Map storage, `blockConcurrencyWhile`. */
export function baseCtx(name, getInstance) {
  const ctx = {
    id: { name, toString: () => name },
    storage: makeStorage(() => getInstance()?.alarm?.()),
    blockConcurrencyWhile(fn) {
      const p = Promise.resolve().then(fn);
      ctx.ready = p.catch(() => {});
      return p;
    },
  };
  return ctx;
}
