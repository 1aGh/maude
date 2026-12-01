// maude-agent: the cloud agent's own Worker (plan feature-cloud-cell-agent-byok, Task 2.2; DDR-253
// §1, B0 decision: a standalone Worker, not a second class in the cell's).
//
// One container per person-session, on the person's own provider key, with NO internet and NO secret
// in its environment: every request it makes leaves through `egress-gate.mjs`, which adds the key and
// the agent token on the way out. The pieces:
//
//   router.mjs         the fetch surface (service binding only, see its header)
//   session-core.mjs   one session's state machine: redeem, start, keyStatus, end
//   session-do.mjs     the three container classes (claude, codex, gemini) over `Container`
//   agent-index.mjs    which class owns a session id
//   session-config.mjs the env allow-list, hosts, shapes and ceilings
//   egress-gate.mjs    what the container's requests are rebuilt into
//
// This file is only the entry: it binds the pieces to the real `@cloudflare/containers` and
// `cloudflare:workers`, which Node cannot load, so nothing here is unit-tested and nothing here
// decides anything.

import { DurableObject } from 'cloudflare:workers';
import { Container, ContainerProxy } from '@cloudflare/containers';

import { createIndexClass } from './agent-index.mjs';
import { handle } from './router.mjs';
import { createSessionClasses } from './session-do.mjs';

// The container runtime hands every intercepted outbound request to this entrypoint. It MUST be
// exported from the main module, or every container start fails applying the interception.
export { ContainerProxy };

const classes = createSessionClasses(Container);
export const AgentClaude = classes.AgentClaude;
export const AgentCodex = classes.AgentCodex;
export const AgentGemini = classes.AgentGemini;
export const AgentIndex = createIndexClass(DurableObject);

export default {
  fetch: handle,
};
