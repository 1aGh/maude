// The Durable Object classes of the cloud agent: one container CLASS per provider image (the images
// are one per provider, `infra/agent`), and inside each class one OBJECT per person-session. The
// object id is `project:sessionId`, so no two people, and no two runs of one person, ever share an
// object, a container or a disk (S1 D-B3, A-N2). All the behaviour is `AgentSessionCore`; this file
// is the Cloudflare glue, and it is a FACTORY over the `Container` base class so the tests can build
// the same classes over a fake base without workerd.
//
// WHAT THE GLUE DECIDES (and tests pin):
//   - `enableInternet = false`, as a class field AND in every start. The library defaults it to
//     `true` (0.3.7), and the cells never set it; here it is explicit, twice.
//   - `outboundByHost` registers exactly the four internal hosts, each into `core.egress` through
//     the object that owns the container (`ctx.containerId` is the runtime's, never the request's).
//   - `envVars` of the class is `{}`: if the library ever auto-starts a stopped container the
//     entrypoint refuses to boot an empty environment. The real env goes in per start, from the core.
//   - idle is OUR clock, and it is the PERSON's: `core.idleExpired()` counts only the person's own
//     prompts (plan Decision 6, S1 A-S2). The library renews its timer for as long as a WebSocket is
//     open, and the relay holds one open for the life of the browser tab, so the library alone would
//     never sleep the container (the apps/render idle-leak, September 2026); and ANY traffic of the
//     agent's own (provider calls, health, token refreshes) renews it too, so `renewActivityTimeout`
//     here deliberately does not feed our clock.
//   - nothing here persists a secret. Storage keys other than the library's own are `agent:*`.

import { AGENT_PORT, OUTBOUND_HOSTS, PROVIDERS } from './session-config.mjs';
import { AgentSessionCore } from './session-core.mjs';

/** Build `makeOutbound(binding, host)`: the handler `ContainerProxy` calls for one intercepted host. */
export function makeOutbound(binding, host) {
  return async (request, env, ctx) => {
    const ns = env?.[binding];
    if (!ns || typeof ctx?.containerId !== 'string') {
      return new Response('agent unavailable', { status: 503 });
    }
    // The object that owns THIS container, named by the runtime.
    return ns.get(ns.idFromString(ctx.containerId)).egress(request, host);
  };
}

/** `{ AgentClaude, AgentCodex, AgentGemini }` over `Container`. */
export function createSessionClasses(Container) {
  class AgentSessionBase extends Container {
    defaultPort = AGENT_PORT;
    // The library's own timer only paces its alarm loop here; the verdict is `isActivityExpired`.
    sleepAfter = '10m';
    // Explicit: the library's default is `true`.
    enableInternet = false;
    // Nothing: every start passes its own, built by `buildAgentEnv`.
    envVars = {};

    constructor(ctx, env) {
      super(ctx, env);
      this.enableInternet = false;
      this.envVars = {};
      this.core = new AgentSessionCore({
        env,
        storage: ctx.storage,
        container: {
          startAndWait: (args) => this.startAndWaitForPorts(args),
          fetch: (request, port) => this.containerFetch(request, port),
          destroy: () => this.destroy(),
          running: () => ctx.container?.running === true,
        },
        schedule: (seconds, method) => this.schedule(seconds, method),
      });
      // A fresh object holds no key: a session it did not start ends here, before any request.
      ctx.blockConcurrencyWhile(() => this.core.recover());
    }

    // ---- RPC, called by the Worker (router) and by the outbound handlers

    // Named `…Session`/`…Token` on purpose: the library's own `start`, `stop` and `destroy` are
    // what `startAndWaitForPorts` and the alarm loop call, and shadowing them would break both.
    startSession(body, project) {
      return this.core.start(body, project);
    }
    refreshToken(body) {
      return this.core.token(body);
    }
    stopSession() {
      return this.core.stop('stopped');
    }
    egress(request, host) {
      return this.core.egress(request, host);
    }
    sessionInfo() {
      return this.core.info();
    }

    /** The `schedule()` target set at start: the lifetime ceiling. */
    lifetimeExpired() {
      return this.core.expire('lifetime');
    }

    // ---- fetch: only the relay's WebSocket and the health probe

    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === '/acp') return this.core.acp(request);
      if (pathname === '/health') return Response.json(await this.core.health());
      return new Response('not found', { status: 404 });
    }

    // ---- idle, on our clock

    // The library calls this on every proxied request and open socket, the agent's own included. It
    // renews the LIBRARY's timer and nothing of ours.
    renewActivityTimeout() {
      super.renewActivityTimeout();
    }

    /** Asked by the library's alarm loop: true only when the PERSON has been away for 10 minutes. */
    isActivityExpired() {
      return this.core.idleExpired();
    }

    async onActivityExpired() {
      await this.core.expire('idle');
    }
  }

  const classes = {
    AgentClaude: class AgentClaude extends AgentSessionBase {},
    AgentCodex: class AgentCodex extends AgentSessionBase {},
    AgentGemini: class AgentGemini extends AgentSessionBase {},
  };
  for (const cfg of Object.values(PROVIDERS)) {
    const cls = classes[cfg.className];
    // The registry is keyed by class NAME: assigning on the class registers under `cls.name`.
    cls.outboundByHost = Object.fromEntries(
      OUTBOUND_HOSTS.map((host) => [host, makeOutbound(cfg.binding, host)])
    );
  }
  return classes;
}
