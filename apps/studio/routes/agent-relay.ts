// /_api/agent/{status,start,stop,confirm} + the `/_ws/agent` socket — the CLOUD CELL's agent relay
// (plan feature-cloud-cell-agent-byok, Task 2.4; contract .ai/plans/notes/cloud-agent-relay-contract.md).
//
//   GET  /_api/agent/status   → { enabled, canSummon, hasKey: null, keyKnownByCell: false,
//                                  session: { sessionId, provider, startedAt } | null }
//        `enabled:false` when the cell's `agentsEnabled` flag is off (the default) — and then every other
//        route here refuses. `hasKey` is UNKNOWN in the cell: provider keys live with the control plane
//        (plan Decision 3), never here, so the panel finds out at the Start hand-off.
//   POST /_api/agent/start    { ticket, provider } → { ok, sessionId, provider, ws }
//        The ticket is the control plane's single-use one (the shell takes it from the URL fragment after the
//        hand-off); the session id is the ticket's. Refusals are `{ ok:false, reason }` with a fixed code.
//   POST /_api/agent/stop     {} → { ok, stopped }          the caller's own session, written back first
//   POST /_api/agent/confirm  { rel, description? } → the held deletion's description, then (with the same
//        description echoed) a one-time nonce for the `apply-delete` frame. The cell computes the words.
//   WS   /_ws/agent?sid=…     the ACP frames, proxied to the person's own sidecar (agent-relay/relay.ts).
//
// MAIN ORIGIN ONLY (`origin: 'main'`, in neither canvas allowlist): a canvas must never reach an agent.
// The WebSocket is not a table route (a spec returns a Response); server.ts upgrades it through
// `agentRelay().upgrade` and composes `agentRelay().websocket` under `ws.handler` (`withAgentSockets`).
//
// THIS MODULE IS IN THE CLOUD BUILD. It imports no ACP / agent code (`CLOUD_ELIMINATED`): a pure frame
// proxy plus auth. The agent itself runs in its own sidecar (apps/agent), never in this process.

import { type AgentRelay, createAgentRelayFromEnv } from '../agent-relay/relay.ts';
import type { RouteSpec } from './table.ts';

export type { AgentRelay } from '../agent-relay/relay.ts';
export { withAgentSockets } from '../agent-relay/relay.ts';

export interface AgentRelayRouteDeps {
  /** Absent: the process-wide relay built from the cell's environment. */
  relay?: AgentRelay;
}

let shared: AgentRelay | null = null;

/** The one relay of this process, built from the environment on first use (flag off ⇒ every route refuses). */
export function agentRelay(): AgentRelay {
  shared ??= createAgentRelayFromEnv();
  return shared;
}

export function createAgentRelayRoutes(deps: AgentRelayRouteDeps = {}): RouteSpec[] {
  // Only CLOSES over the relay: the table tests build this from stubs with no server (routes/index.ts).
  const relay = () => deps.relay ?? agentRelay();
  // Written out, one literal per route: the route scrapers (writer registry, hub manifest, CSRF) read
  // `method: …, path: …` pairs out of this file, so a helper that builds them would hide them.
  return [
    {
      method: 'GET',
      path: '/_api/agent/status',
      origin: 'main',
      // a read is never refused (checkRouteTable)
      readOnly: 'allowed',
      handle: (req) => relay().routes.status(req),
    },
    {
      method: 'POST',
      path: '/_api/agent/start',
      origin: 'main',
      // a viewer never starts or steers an agent
      readOnly: 'refused',
      handle: (req) => relay().routes.start(req),
    },
    {
      method: 'POST',
      path: '/_api/agent/stop',
      origin: 'main',
      readOnly: 'refused',
      handle: (req) => relay().routes.stop(req),
    },
    {
      method: 'POST',
      path: '/_api/agent/confirm',
      origin: 'main',
      readOnly: 'refused',
      handle: (req) => relay().routes.confirm(req),
    },
  ];
}
