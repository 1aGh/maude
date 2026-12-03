// DEV ONLY — never shipped. A stand-in for `@cloudflare/containers`' `Container` base class, over the local
// Docker engine, so the REAL `createSessionClasses(Container)` of apps/agent/session-do.mjs runs on a laptop.
//
// THE NETWORK, like production's `enableInternet:false` (B0 spike §2's local mechanism):
//
//   agent container ── internal docker network (no route, no NAT, no external DNS) ──┐
//                                                                                    │
//   forwarder container (same image, `socat` only, root, NOT the agent) on that network AND the default
//   bridge, answering to the aliases anthropic|openai|gemini|cell.internal:
//     :80   → host.docker.internal:<this session's gate port>   (every outbound request of the agent)
//     :8081 → <agent>:8080, published on 127.0.0.1 only            (the Worker's fetch + WebSocket)
//
//   gate port: a loopback listener in the harness that hands each request to the class's own
//   `outboundByHost[host]` with `{ containerId }` — exactly what `ContainerProxy` does on Cloudflare —
//   so `core.egress` and the REAL `egress-gate.mjs` judge it. A host that is not one of the four internal
//   names gets a 404 here (on Cloudflare it would not resolve at all).
//
// The agent gets the env session-core built (the entrypoint's exact allow-list) and nothing else. The three
// `--security-opt` flags are the ones scripts/check-agent-image.sh uses to model the Cloudflare microVM,
// where unprivileged user namespaces work (bubblewrap needs them); they widen nothing on the network.

import { spawn } from 'node:child_process';

export const LABEL = 'maude.local-agent';
const ACP_HEADERS = ['sec-websocket-protocol'];

/** Run docker; resolve stdout. Never passes this process's env beyond PATH/HOME/DOCKER_*. */
export function docker(args, { allowFail = false, timeoutMs = 120_000 } = {}) {
  const env = {};
  for (const k of ['PATH', 'HOME', 'DOCKER_HOST', 'DOCKER_CONFIG', 'DOCKER_CONTEXT', 'TMPDIR']) {
    if (process.env[k]) env[k] = process.env[k];
  }
  return new Promise((resolve, reject) => {
    const p = spawn('docker', args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => {
      clearTimeout(t);
      allowFail ? resolve('') : reject(e);
    });
    p.on('exit', (code) => {
      clearTimeout(t);
      if (code === 0 || allowFail) resolve(out.trim());
      else reject(new Error(`docker ${args[0]} failed (${code}): ${err.trim().slice(0, 400)}`));
    });
  });
}

/** Remove every container and network a previous run of this harness left behind. */
export async function sweepLeftovers(bootId = null) {
  const filter = bootId ? `label=${LABEL}=${bootId}` : `label=${LABEL}`;
  const ids = (await docker(['ps', '-aq', '--filter', filter], { allowFail: true }))
    .split(/\s+/)
    .filter(Boolean);
  if (ids.length) await docker(['rm', '-f', ...ids], { allowFail: true });
  const nets = (await docker(['network', 'ls', '-q', '--filter', filter], { allowFail: true }))
    .split(/\s+/)
    .filter(Boolean);
  for (const n of nets) await docker(['network', 'rm', n], { allowFail: true });
  return { containers: ids.length, networks: nets.length };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Build the `Container` base class.
 * @param {object} o
 * @param {string} o.image         the locally built sidecar image
 * @param {string} o.bootId        label value for cleanup
 * @param {(e: object) => void} o.log
 */
export function createDockerContainerBase({ image, bootId, log }) {
  return class DockerContainer {
    defaultPort = 8080;
    sleepAfter = '10m';
    enableInternet = true; // the library default; session-do sets it false
    envVars = {};

    constructor(ctx, env) {
      this.ctx = ctx;
      this.env = env;
      this._running = false;
      this._names = null;
      this._hostPort = null;
      this._gate = null;
      this._timers = new Set();
      const self = this;
      ctx.container = {
        get running() {
          return self._running;
        },
      };
      // The library's alarm loop asks `isActivityExpired` and calls `onActivityExpired`.
      const loop = setInterval(async () => {
        try {
          if (this._running && (await this.isActivityExpired?.())) await this.onActivityExpired?.();
        } catch {
          // the core's own timers are the primary clock
        }
      }, 30_000);
      loop.unref?.();
      this._timers.add(loop);
    }

    renewActivityTimeout() {}

    schedule(seconds, method) {
      const t = setTimeout(() => void this[method]?.(), Math.max(0, seconds) * 1000);
      t.unref?.();
      this._timers.add(t);
      return { id: String(t) };
    }

    /** `startAndWaitForPorts({ ports, startOptions: { envVars, enableInternet } })`. */
    async startAndWaitForPorts({ ports, startOptions } = {}) {
      if (startOptions?.enableInternet !== false || this.enableInternet !== false) {
        throw new Error('refusing to start: enableInternet must be false');
      }
      const envVars = startOptions?.envVars ?? {};
      const sid = String(envVars.MAUDE_AGENT_SESSION ?? '');
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(sid)) throw new Error('refusing to start: no session id');
      const short = sid
        .replace(/[^A-Za-z0-9]/g, '')
        .slice(-12)
        .toLowerCase();
      const names = {
        agent: `maude-agent-${short}`,
        fwd: `maude-agent-${short}-fwd`,
        net: `maude-agent-${short}-net`,
      };
      this._names = names;
      await this.#openGate();
      const label = ['--label', `${LABEL}=${bootId}`];
      const port = Number(ports?.[0] ?? this.defaultPort);
      try {
        await docker(['network', 'create', '--internal', ...label, names.net]);
        // The forwarder: plain socat, as root (port 80), in its own container. Not the agent.
        await docker([
          'run',
          '-d',
          '--rm',
          ...label,
          '--name',
          names.fwd,
          '--network',
          'bridge',
          '--add-host',
          'host.docker.internal:host-gateway',
          '-p',
          '127.0.0.1::8081',
          '--user',
          '0',
          '--entrypoint',
          'sh',
          image,
          '-c',
          `socat TCP-LISTEN:80,fork,reuseaddr TCP:host.docker.internal:${this._gate.port} & ` +
            `socat TCP-LISTEN:8081,fork,reuseaddr TCP:${names.agent}:${port} & wait`,
        ]);
        await docker([
          'network',
          'connect',
          '--alias',
          'anthropic.internal',
          '--alias',
          'openai.internal',
          '--alias',
          'gemini.internal',
          '--alias',
          'cell.internal',
          names.net,
          names.fwd,
        ]);
        const envArgs = Object.entries(envVars).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
        await docker([
          'run',
          '-d',
          ...label,
          '--name',
          names.agent,
          '--network',
          names.net,
          '--security-opt',
          'seccomp=unconfined',
          '--security-opt',
          'apparmor=unconfined',
          '--security-opt',
          'systempaths=unconfined',
          ...envArgs,
          image,
        ]);
        const mapped = await docker(['port', names.fwd, '8081/tcp']);
        this._hostPort = Number(/:(\d+)\s*$/m.exec(mapped)?.[1]);
        if (!this._hostPort) throw new Error('no published port for the forwarder');
        this._running = true;
        this.#watchExit(names.agent);
        log({ agent: 'container', event: 'run', name: names.agent });
        await this.#waitReady();
      } catch (e) {
        await this.destroy();
        throw e;
      }
    }

    async #openGate() {
      const self = this;
      this._gate = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        idleTimeout: 255,
        async fetch(req) {
          const host = String(req.headers.get('host') ?? '')
            .toLowerCase()
            .replace(/:\d+$/, '');
          const handler = self.constructor.outboundByHost?.[host];
          if (!handler) return new Response('not an intercepted host', { status: 404 });
          const url = new URL(req.url);
          const init = { method: req.method, headers: req.headers };
          if (req.method !== 'GET' && req.method !== 'HEAD' && req.body) {
            init.body = req.body;
            init.duplex = 'half';
          }
          const request = new Request(`http://${host}${url.pathname}${url.search}`, init);
          // What ContainerProxy hands the class's handler: the runtime's id of the calling container.
          return handler(request, self.env, { containerId: self.ctx.id.toString() });
        },
      });
    }

    #watchExit(name) {
      const p = spawn('docker', ['wait', name], { stdio: 'ignore' });
      p.on('exit', () => {
        if (this._names?.agent === name) this._running = false;
      });
      p.unref?.();
    }

    async #waitReady() {
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline) {
        if (!this._running) throw new Error('the agent container exited during boot');
        try {
          const res = await fetch(`http://127.0.0.1:${this._hostPort}/health`, {
            signal: AbortSignal.timeout(2_000),
          });
          await res.body?.cancel();
          if (res.status < 500) return;
        } catch {
          // not up yet
        }
        await sleep(500);
      }
      throw new Error('the agent container did not answer within 90 s');
    }

    /** `containerFetch(request, port)`: HTTP, or the `/acp` WebSocket as a workerd-style 101. */
    async containerFetch(request, _port) {
      if (!this._running || !this._hostPort) throw new Error('container is not running');
      const url = new URL(request.url);
      const target = `127.0.0.1:${this._hostPort}${url.pathname}${url.search}`;
      if (String(request.headers.get('upgrade') ?? '').toLowerCase() === 'websocket') {
        const headers = { 'x-maude-relay': request.headers.get('x-maude-relay') ?? '' };
        for (const h of ACP_HEADERS) {
          const v = request.headers.get(h);
          if (v) headers[h] = v;
        }
        const ws = await openSocket(`ws://${target}`, headers);
        if (!ws) return new Response('upstream refused', { status: 502 });
        return new Response(null, { status: 101, webSocket: ws });
      }
      const init = { method: request.method, headers: request.headers };
      if (request.method !== 'GET' && request.method !== 'HEAD' && request.body) {
        init.body = request.body;
        init.duplex = 'half';
      }
      return fetch(`http://${target}`, init);
    }

    async destroy() {
      const names = this._names;
      this._running = false;
      if (names) {
        await docker(['rm', '-f', names.agent, names.fwd], { allowFail: true });
        await docker(['network', 'rm', names.net], { allowFail: true });
        log({ agent: 'container', event: 'destroyed', name: names.agent });
      }
      try {
        this._gate?.stop(true);
      } catch {
        // already stopped
      }
      this._gate = null;
    }
  };
}

/** A Bun WebSocket client, opened, wrapped so early frames wait for the first `message` listener. */
function openSocket(url, headers) {
  return new Promise((resolve) => {
    let ws;
    try {
      ws = new WebSocket(url, { headers });
    } catch {
      resolve(null);
      return;
    }
    const queue = [];
    const consumers = { message: [], close: [], error: [] };
    let wired = false;
    ws.addEventListener('message', (ev) => {
      if (!wired) queue.push(ev);
      else for (const fn of consumers.message) fn(ev);
    });
    ws.addEventListener('close', (ev) => {
      for (const fn of consumers.close) fn(ev);
    });
    ws.addEventListener('error', (ev) => {
      for (const fn of consumers.error) fn(ev);
    });
    const wrapped = {
      accept() {},
      addEventListener(type, fn) {
        if (!consumers[type]) consumers[type] = [];
        consumers[type].push(fn);
        if (type === 'message' && !wired) {
          wired = true;
          for (const ev of queue.splice(0)) for (const f of consumers.message) f(ev);
        }
      },
      send: (d) => ws.send(d),
      close: (code, reason) => {
        try {
          ws.close(code, reason);
        } catch {
          ws.close();
        }
      },
    };
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {}
      resolve(null);
    }, 15_000);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve(wrapped);
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}
