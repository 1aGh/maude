// agent-main.ts — the agent entry (plan feature-cloud-cell-agent-byok, Task 2.3).
//
// `bun apps/studio/agent-main.ts`, or the compiled `maude-agent` (scripts/build-agent.sh). It is NOT a
// mode of server.ts: nothing the desktop or cloud server build reaches imports this file or
// agent-mode.ts, so the cell's binary holds no agent code (cloud-build.ts stays untouched).
//
// It reads its environment through the secret-free allow-list (agent-mode/env.ts) and exits 78 on a
// refusal. No `.design/`, no `_server.json`, no UI, no self-heal: this process never installs or builds.
import { runAgent } from './agent-mode.ts';

await runAgent();
