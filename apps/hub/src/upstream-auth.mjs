// T6 (cell-build-worker-isolation §2.4, SF-1 (b)) — the hub authenticates its upstream to the
// studio child.
//
// The child listens on loopback, and in a cell anything else in the container can connect there
// too (measured: code in the canvas build worker sent `x-maude-role: owner` and was the owner).
// So every spawn gets a fresh secret (studio-child.mjs), the proxy sends it on every request it
// forwards (studio-proxy.mjs `upstreamHeaders`), and the child believes the `x-maude-*` vouch
// only on a request that carries it (apps/studio/access/request.ts `gateUpstreamVouch`).
//
// WHY STDIN, NOT THE ENVIRONMENT. `/proc/<pid>/environ` is readable by every process of the same
// uid, so a secret in the child's env is a secret the build worker could read today, and the
// hub's own env already proves the point (the five container secrets, §1 of the note). The child
// reads its stdin once at boot, to EOF, and the pipe then holds nothing; no file is written that
// a later process could find. With the worker on its own uid (T2) the child's memory and fds are
// out of its reach as well. The env carries only the marker `MAUDE_UPSTREAM_AUTH=stdin`.
//
// One child per hub, so the current secret is module state: the supervisor publishes each new one
// at spawn, the proxy reads it per request. The prefix `x-maude-` is deliberate — the proxy strips
// every inbound header with it (property 2), so a client can never send its own copy.

import { randomBytes } from 'node:crypto';

/** The header the secret travels in (apps/studio/access/request.ts `UPSTREAM_AUTH_HEADER`). */
export const UPSTREAM_AUTH_HEADER = 'x-maude-upstream-auth';
/** The child's env marker: where to read the secret (`stdin`). Never the secret itself. */
export const UPSTREAM_AUTH_ENV = 'MAUDE_UPSTREAM_AUTH';

/** 32 random bytes as 64 hex characters — the shape the child accepts. */
export function mintUpstreamSecret() {
  return randomBytes(32).toString('hex');
}

let current = null;

/** The supervisor's hook: this spawn's secret (null clears it). */
export function setUpstreamSecret(secret) {
  current = typeof secret === 'string' && secret ? secret : null;
}

/** The secret the running child was handed, or null before the first spawn. */
export function upstreamSecret() {
  return current;
}
