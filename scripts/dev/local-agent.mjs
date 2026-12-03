#!/usr/bin/env bun
// DEV ONLY — never shipped (not in package.json `files`, not in any image). Run it with Bun.
//
// local-agent: the three Cloudflare pieces of the cloud-cell agent (plan feature-cloud-cell-agent-byok,
// DDR-253, relay contract .ai/plans/notes/cloud-agent-relay-contract.md), played on a laptop with the REAL
// code, so a local cell (scripts/dev/local-cell.mjs --agent) can run the AI chat end to end:
//
//   relay (studio child) ──MAUDE_AGENT_URL──► [cells-Worker role] apps/cells/agent-outbound.mjs
//        ──► [agent-Worker role] apps/agent/router.mjs → session-do.mjs classes → session-core.mjs
//        ──► the REAL sidecar image (infra/agent/Dockerfile) in Docker, on an internal network
//        ──► every outbound request back through apps/agent/egress-gate.mjs:
//              anthropic.internal → the stub model (default) or api.anthropic.com (MAUDE_DEV_AGENT_KEY)
//              cell.internal      → the local hub, with the agent token the gate adds
//   [control-plane role] a fake AI_KEY_HANDOUT / AGENT_USAGE and the ticket hand-off page (`/agent/start`).
//
// Read scripts/dev/LOCAL-AGENT.md for what is and is not production-faithful.
//
//   bun scripts/dev/local-agent.mjs --hub http://127.0.0.1:4599 --port 4749 --control-port 4750
//     --project local  --shell-origin http://studio.cell.localhost:4599  --email you@local.test
//     --image maude-agent-claude:dev-local  [--build]

import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createControlPlane } from './local-agent/control-plane.mjs';
import {
  createDockerContainerBase,
  docker,
  LABEL,
  sweepLeftovers,
} from './local-agent/docker-container.mjs';
import { createStubModel } from './local-agent/stub-model.mjs';
import {
  baseCtx,
  createNamespace,
  FakeDurableObject,
  installWorkerGlobals,
} from './local-agent/workers-shim.mjs';

// The key is read ONCE and taken out of the environment, so no child process (docker CLI) inherits it.
const REAL_KEY = process.env.MAUDE_DEV_AGENT_KEY || null;
delete process.env.MAUDE_DEV_AGENT_KEY;

installWorkerGlobals();

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { handle } = await import(join(REPO_ROOT, 'apps/agent/router.mjs'));
const { createSessionClasses } = await import(join(REPO_ROOT, 'apps/agent/session-do.mjs'));
const { createIndexClass } = await import(join(REPO_ROOT, 'apps/agent/agent-index.mjs'));
const { agentOutbound } = await import(join(REPO_ROOT, 'apps/cells/agent-outbound.mjs'));

const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt;
};
const has = (name) => argv.includes(`--${name}`);

if (has('help')) {
  process.stdout.write(`local-agent (dev only) — see scripts/dev/LOCAL-AGENT.md
  --hub URL            the local hub (default http://127.0.0.1:4599)
  --port N             the cells-Worker front the relay calls (MAUDE_AGENT_URL), default 4749
  --control-port N     the fake control plane (/agent/start, /mint, /status), default 4750
  --project ID         the cell's project id (MAUDE_TENANT_ID || 'local'), default local
  --shell-origin URL   where the browser opens the project, default http://studio.cell.localhost:<hub port>
  --email ADDR         the account a ticket is for (must be the person signed in), default you@local.test
  --image TAG          the sidecar image, default maude-agent-claude:dev-local
  --build              build the image first (docker build -f infra/agent/Dockerfile --build-arg PROVIDER=claude)
  MAUDE_DEV_AGENT_KEY  a real Anthropic key (memory only). Absent: the stub model answers.
`);
  process.exit(0);
}

const hubBase = arg('hub', 'http://127.0.0.1:4599').replace(/\/+$/, '');
const hubPort = Number(new URL(hubBase).port || 80);
const frontPort = Number(arg('port', '4749'));
const controlPort = Number(arg('control-port', '4750'));
const project = arg('project', 'local');
const shellOrigin = arg('shell-origin', `http://studio.cell.localhost:${hubPort}`).replace(
  /\/+$/,
  ''
);
const email = arg('email', 'you@local.test');
const image = arg('image', 'maude-agent-claude:dev-local');
const ZONE = 'cell.localhost';
const mode = REAL_KEY ? 'real-key' : 'stub';
const bootId = `${process.pid}-${randomBytes(3).toString('hex')}`;

const say = (s) => process.stdout.write(`[local-agent] ${s}\n`);

// ------------------------------------------------------------------ the image

async function ensureImage() {
  // `docker images -q`, not `image inspect`: a buildx image is a manifest list, and inspect without a
  // context's defaults answers "No such image" for it.
  const native = process.arch === 'arm64' ? 'arm64' : 'amd64';
  const archOf = () =>
    docker(
      ['image', 'inspect', '--platform', `linux/${native}`, image, '--format', '{{.Architecture}}'],
      {
        allowFail: true,
      }
    ).then((a) => a || '?');
  if (await docker(['images', '-q', image], { allowFail: true })) return archOf();
  if (!has('build')) {
    say(`no image ${image}. Build it (once, a few minutes):`);
    say(`  docker build -f infra/agent/Dockerfile --build-arg PROVIDER=claude -t ${image} .`);
    say('or rerun with --build.');
    process.exit(1);
  }
  say(`building ${image} (native arch) …`);
  await docker(
    [
      'build',
      '-f',
      join(REPO_ROOT, 'infra/agent/Dockerfile'),
      '--build-arg',
      'PROVIDER=claude',
      '-t',
      image,
      REPO_ROOT,
    ],
    { timeoutMs: 30 * 60_000 }
  );
  return archOf();
}

/** Containers of a harness whose process is gone. Never another live harness's. */
async function sweepDead() {
  const rows = (
    await docker(['ps', '-a', '--filter', `label=${LABEL}`, '--format', `{{.Label "${LABEL}"}}`], {
      allowFail: true,
    })
  )
    .split(/\s+/)
    .filter(Boolean);
  for (const boot of new Set(rows)) {
    const pid = Number(boot.split('-')[0]);
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = pid !== process.pid;
    } catch {
      alive = false;
    }
    if (!alive) await sweepLeftovers(boot);
  }
}

// ------------------------------------------------------------------ the wiring

const control = createControlPlane({
  key: REAL_KEY ?? 'stub-local-dev-key-not-a-secret',
  killed: () => /^(1|true)$/i.test(String(process.env.AGENT_KILL ?? '').trim()),
});
const stub = REAL_KEY ? null : createStubModel({ key: 'stub-local-dev-key-not-a-secret' });

const nativeFetch = globalThis.fetch.bind(globalThis);
if (stub) {
  // Stub mode: the gate's provider leg reaches the stub instead of the internet. Every other provider
  // origin is refused, so a stub run can never spend anything.
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith('https://api.anthropic.com/')) return stub.fetch(url, init);
    if (/^https:\/\/(api\.openai\.com|generativelanguage\.googleapis\.com)\//.test(url)) {
      throw new Error('stub mode: no provider traffic');
    }
    return nativeFetch(input, init);
  };
}

const log = (entry) => {
  try {
    process.stdout.write(`${JSON.stringify(entry)}\n`);
  } catch {
    // never fatal
  }
};

// KNOWN PRODUCT GAP, worked around HERE ONLY (and loudly). The sidecar declares its format on every proposal
// (`x-maude-format`, agent-mode/cell-client.ts `propose`), but the egress gate's CELL_FORWARD_HEADERS
// (apps/agent/provider-allowlists.mjs) does not list that header, so the gate drops it and the cell refuses
// every agent proposal `426 format` (hub-integration.mjs `declaredFormatFromRequest`). Until the allow-list
// carries it, this harness puts the header back on proposals that arrive without one, so the chain can be
// tried end to end. `MAUDE_LOCAL_AGENT_STRICT=1` turns this off and shows production's behaviour.
const STRICT = process.env.MAUDE_LOCAL_AGENT_STRICT === '1';
const PROJECT_FORMAT = '2';
let workaroundsApplied = 0;
function formatWorkaround(pathname, init) {
  if (
    STRICT ||
    !/^\/api\/projects\/[a-z0-9-]+\/v1\/proposals(?:\/[A-Za-z0-9_-]+)?$/.test(pathname)
  ) {
    return init;
  }
  const headers = new Headers(init?.headers ?? {});
  if (headers.has('x-maude-format')) return init;
  headers.set('x-maude-format', PROJECT_FORMAT);
  workaroundsApplied += 1;
  say(
    'WORKAROUND: the gate dropped x-maude-format from a proposal; re-added it (production answers 426 format)'
  );
  return { ...init, headers };
}

const bindingSecret = randomBytes(32).toString('base64url');
const Container = createDockerContainerBase({ image, bootId, log });
const classes = createSessionClasses(Container);
const AgentIndex = createIndexClass(FakeDurableObject);

const agentEnv = {
  AGENT_BINDING_SECRET: bindingSecret,
  AI_KEY_HANDOUT: control.AI_KEY_HANDOUT,
  AGENT_USAGE: control.AGENT_USAGE,
  CELL_ZONE: ZONE,
  get AGENT_KILL() {
    return process.env.AGENT_KILL ?? '';
  },
  CELLS: {
    // The cells Worker routes `https://<project>.<zone>` to that project's cell; here, to the local hub.
    async fetch(url, init) {
      const u = new URL(String(url));
      if (u.hostname !== `${project}.${ZONE}`) throw new Error('not this cell');
      return nativeFetch(`${hubBase}${u.pathname}${u.search}`, formatWorkaround(u.pathname, init));
    },
  },
};
agentEnv.AGENT_INDEX = createNamespace(AgentIndex, agentEnv, baseCtx);
agentEnv.AGENT_CLAUDE = createNamespace(classes.AgentClaude, agentEnv, baseCtx);
agentEnv.AGENT_CODEX = createNamespace(classes.AgentCodex, agentEnv, baseCtx);
agentEnv.AGENT_GEMINI = createNamespace(classes.AgentGemini, agentEnv, baseCtx);

// The cells Worker's `agent.internal` outbound route, as the relay's container would reach it.
const cellsEnv = {
  AGENT: { fetch: (request) => handle(request, agentEnv) },
  AGENT_BINDING_SECRET: bindingSecret,
  MAUDE_CELL: {
    idFromString: (s) => s,
    get: () => ({ agentIdentity: async () => ({ tenant: project }) }),
  },
};

const closeCode = (c) =>
  Number.isInteger(c) &&
  ((c >= 1000 && c <= 1011 && ![1004, 1005, 1006].includes(c)) || (c >= 3000 && c <= 4999))
    ? c
    : 1000;

// ------------------------------------------------------------------ servers

function startFront() {
  return Bun.serve({
    hostname: '127.0.0.1',
    port: frontPort,
    idleTimeout: 255,
    async fetch(req, server) {
      const url = new URL(req.url);
      const init = { method: req.method, headers: req.headers };
      if (req.method === 'POST') init.body = await req.text();
      const request = new Request(`http://agent.internal${url.pathname}${url.search}`, init);
      const res = await agentOutbound(request, cellsEnv, { containerId: 'local-cell' });
      if (res.status === 101 && res.webSocket) {
        if (server.upgrade(req, { data: { end: res.webSocket } })) return undefined;
        try {
          res.webSocket.close(1011, 'upgrade failed');
        } catch {}
        return new Response('upgrade failed', { status: 400 });
      }
      return res;
    },
    websocket: {
      idleTimeout: 0,
      open(ws) {
        const end = ws.data.end;
        end.addEventListener('message', (ev) => {
          try {
            ws.send(ev.data);
          } catch {}
        });
        end.addEventListener('close', (ev) => {
          try {
            ws.close(closeCode(ev?.code), String(ev?.reason ?? '').slice(0, 100));
          } catch {}
        });
      },
      message(ws, msg) {
        try {
          ws.data.end.send(typeof msg === 'string' ? msg : Buffer.from(msg).toString('utf8'));
        } catch {
          ws.close(1011, 'session gone');
        }
      },
      close(ws, code, reason) {
        try {
          ws.data.end.close(closeCode(code), reason);
        } catch {}
      },
    },
  });
}

const page = (title, body) =>
  new Response(
    `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:15px system-ui;max-width:640px;margin:48px auto;line-height:1.5"><h1 style="font-size:20px">${title}</h1>${body}</body>`,
    { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } }
  );

async function sessionsInfo() {
  const out = [];
  for (const inst of agentEnv.AGENT_CLAUDE.instances()) {
    try {
      out.push(await inst.sessionInfo());
    } catch {}
  }
  return out;
}

function startControl() {
  return Bun.serve({
    hostname: '127.0.0.1',
    port: controlPort,
    async fetch(req) {
      const url = new URL(req.url);
      const q = url.searchParams;
      if (req.method !== 'GET') return new Response('method not allowed', { status: 405 });
      if (url.pathname === '/agent/start' || url.pathname === '/mint') {
        const provider = q.get('provider') || 'anthropic';
        if (provider !== 'anthropic') {
          return page('Only Claude here', '<p>The local harness runs the Claude image only.</p>');
        }
        const ret = (q.get('return') || shellOrigin).replace(/\/+$/, '');
        if (ret !== shellOrigin) {
          return page(
            'Wrong return address',
            `<p>This harness hands tickets back to <code>${shellOrigin}</code> only.</p>`
          );
        }
        const who = q.get('email') || email;
        const issued = await control.mintTicket({ projectId: project, provider, email: who });
        const to = `${ret}/#agent-ticket=${encodeURIComponent(issued.ticket)}&agent-provider=${encodeURIComponent(provider)}`;
        if (url.pathname === '/mint') {
          return Response.json(
            {
              ticket: issued.ticket,
              sessionId: issued.sessionId,
              expiresAt: issued.expiresAt,
              url: to,
            },
            { headers: { 'cache-control': 'no-store' } }
          );
        }
        return new Response(null, {
          status: 302,
          headers: { location: to, 'cache-control': 'no-store' },
        });
      }
      if (url.pathname === '/status') {
        return Response.json(
          {
            mode,
            project,
            image,
            shellOrigin,
            sessions: await sessionsInfo(),
            handouts: control.handouts.length,
            strict: STRICT,
            formatWorkarounds: workaroundsApplied,
            stops: control.stops,
            model: stub ? stub.seen : null,
          },
          { headers: { 'cache-control': 'no-store' } }
        );
      }
      return page(
        'Local control plane (dev)',
        `<p>This stands in for the Maude Cloud control plane on this Mac. Mode: <b>${mode}</b>.</p>
         <p><a href="/agent/start?return=${encodeURIComponent(shellOrigin)}">Start the AI for ${email}</a> — a fresh single-use ticket, back to <code>${shellOrigin}</code>.</p>`
      );
    },
  });
}

// ------------------------------------------------------------------ run

async function shutdown(code = 0) {
  say('stopping sessions …');
  for (const inst of agentEnv.AGENT_CLAUDE.instances()) {
    try {
      await inst.stopSession();
    } catch {}
  }
  await sweepLeftovers(bootId).catch(() => {});
  process.exit(code);
}
process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));

const arch = await ensureImage();
await sweepDead();
startFront();
startControl();
say(
  `mode ${mode}${mode === 'stub' ? ' (no key: the stub model answers, nothing reaches a provider)' : ' (a real key, in memory only)'}`
);
say(`image ${image} (${arch})`);
say(`relay → MAUDE_AGENT_URL=http://127.0.0.1:${frontPort}`);
say(`cell  → ${hubBase} as https://${project}.${ZONE}`);
say(
  `start the AI: open http://127.0.0.1:${controlPort}/agent/start  (or the Start button in the chat panel)`
);
say('ready');
