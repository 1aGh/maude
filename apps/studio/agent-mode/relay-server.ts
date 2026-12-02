// agent-mode/relay-server.ts — the ONE channel the sidecar's ACP is exposed on, and who may use it.
//
// THE PROBLEM (S1 A-S2). The sidecar listens on a port the cell relay connects to. The agent's own
// Bash tool runs in the same container, on the same loopback, as the same user: it can `curl` or
// `node -e` that port as easily as the relay can. Whoever drives this channel drives the session
// (prompts, permission answers, the writeback), so a port with no check is a way for the agent to
// approve its own cards.
//
// THE CHOICE: A PER-BOOT SECRET PAIRED BEFORE THE AGENT EXISTS.
//   • Listening: `GET /health` (unauthenticated, says only `paired` yes/no) and `GET /acp`, a
//     WebSocket upgrade that needs the header `x-maude-relay: <secret>`.
//   • The secret is not in the container's environment, in a file, or on a command line — anywhere an
//     agent's shell could read it (B0 measured that every env value is readable through /proc/1/environ,
//     and the supervisor's env is no different). The RELAY GENERATES it, and the first authenticated
//     upgrade pins it, in this process's memory only. After that every upgrade must present the same
//     secret (constant-time compare); a different one is refused 401.
//   • The pairing window is closed by construction: `canPair()` is true only until the first agent
//     process exists, and no agent is spawned before the relay has paired and sent its first prompt.
//     So there is no moment at which both an unpaired port and an agent shell exist.
// REJECTED: a secret in the env or a file the supervisor hands the server (same-uid readable, B0); a unix
// socket owned by another uid (needs the agent child to run as a second uid, which the bridge's
// Bun.spawn does not do — the image can add it later and this check stays on top); trusting the peer
// address (the relay and the agent shell are both "loopback" or both "the host" depending on the
// container runtime). RESIDUAL: a same-uid process able to ptrace this one could read the secret from
// memory; `kernel.yama.ptrace_scope` and the agent's PID namespace (the env scrub's bwrap) cover that
// in the Cloudflare microVM, and are Task 2.1's to keep.
//
// One live relay socket at a time: a later authenticated upgrade replaces the earlier (the relay
// reconnected); the old one is closed 4001.

import { createHash, timingSafeEqual } from 'node:crypto';

import type { Frame } from './session.ts';

export const RELAY_HEADER = 'x-maude-relay';
export const RELAY_PATH = '/acp';
const SECRET_RE = /^[A-Za-z0-9_-]{32,256}$/;
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;

const digest = (s: string) => createHash('sha256').update(s).digest();

export interface RelayChannelOptions {
  port: number;
  hostname?: string;
  /** True until the first agent process exists (the pairing window). */
  canPair: () => boolean;
  /** The frame to send first on every connect. */
  hello: () => Frame;
  onFrame: (frame: Frame) => void | Promise<void>;
  /** The authenticated socket's sender, or null when it closed. */
  onAttach: (send: ((frame: Frame) => void) | null) => void;
}

interface SocketData {
  paired: true;
}

export function startRelayChannel(opts: RelayChannelOptions) {
  let pinned: Buffer | null = null;
  let live: import('bun').ServerWebSocket<SocketData> | null = null;

  const server = Bun.serve<SocketData>({
    hostname: opts.hostname ?? '0.0.0.0',
    port: opts.port,
    maxRequestBodySize: 1024,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === '/health' && req.method === 'GET') {
        return Response.json({ ok: true, paired: pinned !== null });
      }
      if (url.pathname !== RELAY_PATH || req.method !== 'GET')
        return new Response('not found', { status: 404 });
      const presented = req.headers.get(RELAY_HEADER) ?? '';
      if (!SECRET_RE.test(presented)) return new Response('unauthorized', { status: 401 });
      if (pinned === null) {
        // First contact: only while no agent exists. After that the window is shut for good.
        if (!opts.canPair()) return new Response('unauthorized', { status: 401 });
        pinned = digest(presented);
      } else if (!timingSafeEqual(pinned, digest(presented))) {
        return new Response('unauthorized', { status: 401 });
      }
      if (srv.upgrade(req, { data: { paired: true } })) return undefined;
      return new Response('upgrade required', { status: 426 });
    },
    websocket: {
      maxPayloadLength: MAX_FRAME_BYTES,
      idleTimeout: 120,
      open(ws) {
        if (live && live !== ws) live.close(4001, 'superseded');
        live = ws;
        const send = (frame: Frame) => {
          if (live === ws) ws.send(JSON.stringify(frame));
        };
        // Hello first: whatever `onAttach` sends on attach (the checkout's state) follows it.
        send(opts.hello());
        opts.onAttach(send);
      },
      message(ws, raw) {
        if (live !== ws) return;
        let frame: unknown;
        try {
          frame = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'));
        } catch {
          return void ws.send(
            JSON.stringify({ t: 'error', code: 'bad-json', message: 'not JSON' })
          );
        }
        if (!frame || typeof frame !== 'object' || typeof (frame as Frame).t !== 'string')
          return void ws.send(
            JSON.stringify({
              t: 'error',
              code: 'bad-frame',
              message: 'a frame is an object with a string t',
            })
          );
        void Promise.resolve(opts.onFrame(frame as Frame)).catch((err) => {
          if (live === ws)
            ws.send(
              JSON.stringify({
                t: 'error',
                message: err instanceof Error ? err.message : String(err),
              })
            );
        });
      },
      close(ws) {
        if (live === ws) {
          live = null;
          opts.onAttach(null);
        }
      },
    },
  });

  return {
    port: server.port as number,
    stop() {
      server.stop(true);
    },
  };
}
