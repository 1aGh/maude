# Feature: AI chat in a Maude Cloud project in the browser, on the person's own API key

Validate docs and codebase patterns before implementing. Pay attention to existing naming, utils, and imports.

> **Status: proposed, gated.** Nothing in Part 1 or later starts before **Task 0** (owner sign-off on DDR-253, which reverses a decision recorded as *declined permanently*) and the **B0 spike** go/no-go. The spike can end this plan: if a stop condition in Task B0 fires, the browser keeps naming the desktop (d_6c21570e) and DDR-253 is withdrawn.

## Description

A person opens a Maude Cloud project **in the browser** (the studio served by the project's cloud cell). If they have saved their own API key in their account Settings (Anthropic, OpenAI or Gemini, all three from Phase 1), the AI chat panel opens for them there, and the agent runs **in the project's cloud environment** on that key.

Nothing changes on the Mac. Maude Desktop keeps running agents locally exactly as in v2.3.0: Claude is the main sign-in, and Codex, opencode, Gemini and Copilot come through universal ACP (DDR-252).

**What "in the cell" means here (decided by the debate, see Solution):** the agent runs in an **agent sidecar container** that belongs to the project's cell. The cell's Worker starts it next to the cell, and it lives and sleeps with the project. It is **never a process inside the cell's own container**. That container holds `HUB_SECRET`, `MAUDE_PROJECT_TOKEN_KEY`, the R2 credentials and the tunnel token (`apps/cells/cell-config.mjs:782-877`). It also runs everything as one Unix user (`infra/cell/Dockerfile:73`) and has no sandbox primitive (no user namespaces, bwrap or seccomp). An agent with a shell there can read `/proc/<hub>/environ`. From the person's point of view it is still "the chat in my cloud project". The difference is a process boundary they never see.

## User Story

- As a member who can edit a Cloud project, I want to paste my own Anthropic (or OpenAI, or Gemini) key once in Settings and then chat with an agent on the project from any browser, so that I can work with AI without installing Maude Desktop.
- As a project owner, I want each person's AI use to run on their own key and only within their own role, so that one member never spends another's money or acts beyond what the project lets them do.
- As a desktop user, I want nothing to change, so that my local Claude sign-in and my other agents keep working as before.

## Problem

- **A Cloud project in the browser has no AI.** The chat entry is greyed. `ai.chat` and `ai.ask-fill-artboard` show the toast "AI chat is in the Maude desktop app." (`apps/studio/client/v2/shell/menu-runner.js:557-575`, `client/v2/ai/advanced-handlers.js:48`). The gate is `d.native`, not a cell flag.
- **That is by design, recorded four times:**
  - **d_6c21570e (Cloud Phase 25 B6):** declined *permanently*, for two independent reasons:
    - **Licensing:** a Pro/Max subscription may only drive the user's own CLI on their own machine.
    - **Security:** an agent with a shell next to a tenant's credentials.
  - **d_266d96e5 (A0):** the agent flow never goes to the cell, and ONE permission model is enforced at the cell.
  - **DDR-212:** the agent is *eliminated from the cell image*.
    - `CLOUD_ELIMINATED` in `apps/studio/cloud-build.ts:41-66` lists `acp/index.ts`, `bridge.ts`, `probe.ts`, `login-state.ts`, `plugin-bootstrap.ts`, `routes/agents.ts` and `generation/keys.ts`.
    - `scripts/check-cloud-binary.sh` pair-gates the sentinels `claude-agent-acp` and `@agentclientprotocol/codex-acp`.
  - **Cell refusals.** `apps/hub/src/studio-manifest.mjs:407,454-469` REFUSES `/_api/agents` and `/_api/acp/*` ("chats are per Mac, never a cell's"). `apps/studio/workspace-mode.ts:90+` `FORBIDDEN_ROUTE_PREFIXES` forbids `/_ws/acp`, `/_api/acp`, `/_api/claude` and `/_api/generate`.
- **What changed since:**
  - **Licensing.** With an **API key** the person pays per token on their own provider account. Anthropic's Agent SDK docs steer third parties to exactly that (quoted in DDR-123). d_6c21570e's licensing reason was about subscription OAuth and about *us* metering *our* keys. Neither applies to BYOK API keys.
  - **Security.** The security reason does not go away with BYOK, so this plan has to meet it rather than argue it away.
- **There is no place to keep a person's secret in the cloud.** `apps/cloud` has no at-rest encryption: `crypto.subtle` is used only for hashing and HMAC (`accounts.mjs:30`, `account-pages.mjs:657`, `cell-token.mjs:17`). `schema.sql` has no secrets table. The account pages (`account-pages.mjs:69-74`) have no "AI keys" door.
- **There is no write-capable capability for a non-browser actor.** The render token (`apps/hub/src/render-token.mjs`) is a stateless 15-minute HMAC carrying the subject and role. Render uses it at the viewer role, it cannot be revoked, and the canvas-origin route set it unlocks has no source-write route (DDR-088).

## Solution

### Shape (converged, debate `maude/cloud-cell-agent-sidecar-debate`)

```
browser (cell main origin) ──WS /_ws/agent──► cell hub (role check, proxy, audit)
                                                 │  start/stop via cell DO
                                                 ▼
                                agent sidecar container  (one per person-session, own image per provider, apps/agent Worker)
                                  env = allow-list only: placeholder key, provider name, MAUDE_NO_EGRESS — NO real key, NO token
                                  maude-server --agent  +  acp/bridge.ts  +  claude-agent-acp
                                  works on a scratch checkout, reads/writes ONLY through the cell API
                                  the egress gate (apps/agent outbound handler) adds the agent token and the key on the way out
                                  egress: provider API host(s) (allow-listed method+path, re-serialized body) + the cell API, nothing else
control plane (cloud.maude.sh) ── account Settings › AI keys ── D1 `ai_keys` (envelope-encrypted)
                                  └─ hands the key to the apps/agent egress gate at session start (RPC entrypoint + single-use ticket), never to the cell or the sidecar
```

**Transfers from universal ACP (DDR-252) unchanged:**
- `AgentDescriptor` and the pinned catalog (`acp/agents/catalog.ts`, `descriptor.ts`).
- `chat-key.ts`: desktop only. In the cloud the key never reaches the agent's env (B0); the sidecar gets a placeholder and the egress gate adds the real key.
- `acp/env.ts` scrub, the bridge permission gate `acp/policy/enforce.ts` + `bridge-gate.ts`, the launch policies `launch-*.ts`, the conformance probe `acp/agents/conformance.ts` (run at image build and at boot, not per session), the transcript model, and the verb tier registry `apps/studio/actions/verbs.ts`.

**Does not transfer (different trust model):**
- **Discovery of installed CLIs (`discover.ts`) and vendor sign-in (`auth.ts`, `login-state.ts`).** The sidecar has a fixed, pinned set and no interactive login.
- **Per-profile keys in `~/.config/maude/keys.json`.** They become per-account rows in the control plane.
- **Subscription sign-in of any kind.** API keys only.
- **The Mac's read boundary.** That boundary is the agent's own sandbox plus `may-scope.ts` deny rules for the person's home. In the sidecar it is replaced by the container itself: there is nothing to deny because nothing private is there except the scratch checkout, and the checkout is what the person may read anyway.
- **"The agent runs as the person on their machine".** In the sidecar the agent runs as **the person's role in this project, through a token**, and the cell is the authority for every write (A0: one permission model, enforced at the cell).

### How the existing gates change: narrowed, never deleted

| Gate | Today | After this plan |
| --- | --- | --- |
| `CLOUD_ELIMINATED` (`cloud-build.ts`) | agent stack stubbed out of the cell binary | **unchanged.** The cell binary still carries no agent. The sidecar is a different artifact. |
| `check-cloud-binary.sh` | sentinels present in desktop, absent in cloud | **unchanged for the cell**, plus a **third column**: the agent sidecar image must CONTAIN `claude-agent-acp` and must NOT contain cell-only sentinels (to be defined in B0, e.g. `MAUDE_S3_SECRET_ACCESS_KEY`, `deriveSecret`, `cloudflared`). |
| `studio-manifest.mjs` REFUSED `/_api/acp/*`, `/_api/agents` | refused | **stays REFUSED.** The browser chat uses NEW routes (`/_ws/agent`, `/_api/agent/*`) that do not exist on the desktop and are classified explicitly in the manifest with the `summon` capability (already in `access/roles.ts:38`) at `edit` minimum. |
| `workspace-mode.ts` `FORBIDDEN_ROUTE_PREFIXES` (`/_ws/acp`, `/_api/acp`, `/_api/claude`, `/_api/generate`) | forbidden | **unchanged.** `/_api/agent/` is a new, explicitly-listed sandboxed prefix whose handler only proxies to the sidecar. It spawns nothing in the cell. |
| `assert-containment.sh`, `entrypoint.sh`, `check-containment.sh` (no browser in the cell) | enforced | **unchanged.** The sidecar image gets its OWN `assert-agent-containment.sh`: no browser, no cell secrets, and an env allow-list asserted at entrypoint. |
| DDR-193 §2 "no tenant TSX evaluated by vendor compute" | cell builds, never evaluates; render evaluates in `maude-render` | The sidecar **may run tool commands over tenant files**, which is evaluation-adjacent. DDR-253 extends DDR-230's rule: tenant content may be acted on by vendor compute only in a **secret-free, single-tenant, egress-restricted** process. The cell itself still never evaluates. |

## Decisions (recommendation first; DDR-253 records them, the B0 spike turns the measured ones into numbers)

1. **Where the agent runs: agent sidecar container per person-session** (S1 D-B3: never two people in one container). It runs under a standalone `apps/agent` Worker (B0), image `maude-agent-<provider>`, with an env built by an exact allow-list that holds no real key and no token. It is never a process in the cell container.
   - **Rejected: a sandboxed subprocess in the cell.** There is no sandbox primitive in the image or verified on Cloudflare Containers, it runs as the same uid as the hub, and it would need the cell gates loosened (`assert-containment.sh`'s own warning).
   - **Rejected: a separate stateless service like `maude-render`.** An agent session is stateful (a transcript, a checkout), so a per-project sidecar under the cell DO fits the lifecycle better. B0 compares both, and a standalone Worker app (`apps/agent`, mirroring `apps/render`) is the fallback if a second container class on the cells Worker is not possible.
2. **Which agent:**
   - **Phase 1 (owner's decision, 2026-11-25): all three.**
     - Claude via `@agentclientprotocol/claude-agent-acp` + the Claude Agent SDK on `ANTHROPIC_API_KEY`;
     - Codex via `codex-acp` + `@openai/codex` on `OPENAI_API_KEY`;
     - Gemini via the Gemini CLI `--acp` on `GEMINI_API_KEY`.
     Each is one catalog descriptor (DDR-252, already in `catalog.ts`) and one image layer. The session's provider picks the agent; the browser offers only providers with a saved key.
   - **Claude stays the reference agent.** The `design`/`flow` plugins are Claude Code-native (DDR-168 injection works as is), and `chat-key.ts` already has the Claude opt-in path. Codex and Gemini get the same file-only verbs through the `maude` CLI, without the plugin's slash commands.
   - **Terms risk accepted by the owner.** DDR-253 § Terms reads OpenAI as a grey area and Google as leaning against a third party holding the key. The owner chose to ship both in Phase 1. A legal check of the Gemini and OpenAI terms is a GA gate (Task S2), not a build gate.
   - **Size:** the darwin SDK native binary is 232 MB (`@anthropic-ai/claude-agent-sdk-darwin-arm64` 0.3.202). Expect about 230 MB for linux-x64, plus 3.3 MB adapter and 3.7 MB SDK JS. The agent weight lands in the sidecar image only. **The cell image does not grow.**
3. **Key custody:**
   - **Owner.** The key belongs to the **person (account)**, never the project. It mirrors DDR-252's per-profile rule.
   - **Entry.** It is typed **only on the control-plane origin** (`cloud.maude.sh` › Account › AI keys), never on a cell origin, which shares a hostname family with tenant canvas code.
   - **Storage.** D1 table `ai_keys(account_id, provider, ciphertext, iv, dek_wrapped, last4, created_at, rotated_at)`. AES-GCM with a per-row DEK wrapped by a KEK held as a Worker secret of the control plane only. The cells Worker and every container never hold the KEK.
   - **Visibility.** Write-only: the UI shows the provider and `…last4`, never the key. Keys are never logged, framed or returned.
   - **Delivery.** At session start the cells Worker asks the control plane over a **service binding** (not the public internet) for "key for (account, provider) for session S". The control plane checks that the account is a current Can-edit member of the project, decrypts, and returns the key once. The `apps/agent` egress gate keeps it in Worker memory and adds it only to outbound provider requests; it **never enters the cell container or the sidecar** (B0 + S1 D-B4).
   - **Rotation.** Replace or delete the key: either way live sessions using the old key are stopped (S1 D-S4; the gate re-checks `keyStatus` at least every 60 s), and the next session starts on the new key. **KEK rotation:** re-wrap the DEKs, scripted, and a runbook step.
   - **Rejected: SHIPPER's browser-held key** (sent each session, nothing at rest). It is simpler, but the request is a durable Settings key, and a key in cell-origin storage sits near tenant canvas code.
   - **"Does a browser-typed key ever leave the cell?"** It never *enters* the cell. It goes from the browser to the control plane, then from the control plane to the `apps/agent` egress gate, which adds it to provider requests. The sidecar never holds it.
4. **Sandboxing inside the sidecar:**
   - **Filesystem.** A scratch checkout of the project, filled from the cell's read API with the agent token, plus a tmp HOME. No R2 credentials, no hub DB, no other project.
   - **Network.** Egress allowed only to the provider host(s) of the session's agent (e.g. `api.anthropic.com`) and to the project's cell API. It is enforced **at the network layer** (Cloudflare Containers outbound control, or an egress proxy in the sidecar plus `enableInternet=false`). **If B0 cannot prove it, stop.** Web fetch/search is off (`MAUDE_NO_EGRESS` semantics, d_68692bbe).
   - **CPU/memory.** The sidecar runs on its own instance type (B0 picks it: `standard-1`, 1/2 vCPU, 4 GiB, is the baseline). There is a per-turn wall-clock ceiling and a per-session RSS ceiling, and hitting either kills the run, not the cell.
   - **Concurrency.** One sidecar per project. In it, at most **2 concurrent sessions** (one per person). A separate `max_instances` for the agent class, initially 2, is a billing decision exactly like the cell's `max_instances = 5` note in `wrangler.toml`.
5. **Multi-person model:**
   - **Who may start.** Only **Can edit** (member) and owner, via the `summon` capability. Can view and Can comment never see the panel, only "Ask someone who can edit".
   - **Whose key pays.** Always the **person who started the session**. There is no project key and no "use the owner's key".
   - **Visibility.** A session is private to its person, like chats per Mac today. Other members see the agent's edits as edits by "<name>'s AI" in history and activity. The cell audit log records subject, session and provider for every write. Prompts are not logged.
   - **Role changes.** A role downgrade or removal revokes the agent token at the next write (the cell re-checks the role per write) and stops the session.
6. **Cost and limits:**
   - **Our bill is compute only; the provider bill is the person's.**
   - **Ceilings.** Per-turn wall clock, per-session idle stop (about 10 min), max session lifetime (about 4 h), sidecar sleep after idle (like the cell's 20 min), and no visible hour limit: the person's own key and credit bound the model cost. Our cost is the container compute, guarded by the ceilings above plus a hidden fair-use cap of about **200 sidecar-hours per person per month** (owner's decision, 2026-11-25) that an ordinary user never meets; B0's measured cost per session-hour tunes the number, and per-account usage is watched from the counts telemetry.
   - **Kill switch.** A control-plane flag `agentsEnabled` (global and per account) stops everything at once.
   - **Telemetry.** Count only (sessions, minutes, ceiling hits), never content. This is the same rule as d_2c8ff902's telemetry, since a ceiling hit is also the abuse signal.
7. **What replaces the CLI-dependent `/design:*` workflows:**
   - **Phase 1.** The sidecar ships the `maude` CLI and the bundled `design` plugin. File-only verbs work through the agent token (`slug`, `prep`, `bootstrap-check`, `draw-build`, `svg-optimize`, `canvas-rects` in **static** mode via `_canvas-rects-static.mjs`). Window verbs (`open`, `comments`, `history`, `trash`, `sync`) map to the cell's existing routes where one exists, or answer "desktop only" with the reason. No browser in the sidecar (DDR-230 keeps browsers in `maude-render`).
   - **Phase 2.** `screenshot`, `draw-proof` and `smoke` go through `maude-render` with a viewer render token, the exact grant render already uses. Human-tier verbs stay unavailable, as in the desktop chat.
   - **`/flow:*`** is not offered in the browser chat (it is a developer workflow over a repo with a terminal).
8. **Billing and terms:**
   - **API keys only.** No OAuth, no Claude Pro/Max, no ChatGPT subscription sign-in in the cloud, ever. Those stay device-bound on the Mac (DDR-123).
   - **Terms read before Part 1.** Before any code, the Anthropic, OpenAI and Google API terms are read and quoted into DDR-253 on one question: may a customer's own API key drive an agent on a third-party service the customer chose?
   - **Customer terms.** Maude's own terms and DPA gain one subprocessor line (none: the provider is the customer's own) and a paragraph on agent edits and key custody.
9. **Security review plan** (Task S1 before Part 1, Task S2 before release):
   - **Design review on DDR-253 plus this plan** (`flow:security-auditor` + `flow:ethical-hacker`, DDR-219 precedent). Mandatory threat cases:
     - (a) A teammate's canvas TSX, comment or annotation carries a prompt injection that steers member B's agent to exfiltrate project data or B's key over the provider egress (the lethal trifecta).
     - (b) A stolen agent token: what it can write, and for how long.
     - (c) A viewer reaching `/_ws/agent`.
     - (d) The control-plane key endpoint called for a non-member.
     - (e) The KEK or a key in logs, errors or crash dumps.
     - (f) Sidecar breakout to the cell (does it hold anything that reaches `HUB_SECRET`?).
     - (g) Cost abuse by a looping agent.
     - (h) A supply-chain bump of a pinned adapter.
   - **Implementation review** after Part 2. Each finding is closed or carried into DDR-253 by name.
10. **Phasing:** B0 spike, then Part 1 (custody and token), Part 2 (sidecar plus Claude, Codex and Gemini chat behind a flag), Part 3 (render-backed verbs), and GA only after S2.

## Metadata

- **Type**: New Capability
- **Complexity**: High
- **App/Package**: cross-cutting (`apps/cells`, `apps/cloud`, `apps/hub`, `apps/studio`, new `infra/agent/`)
- **Affected Systems**: cloud cell DO + wrangler config, control plane (D1 schema, account pages, service binding), hub manifest + role matrix, studio server (new `--agent` mode), studio client chat panel (cell branch), private deploy repo `1aGh/maude-deploy` (new image lane, **owner-run only**)
- **Dependencies**: new agent image `ghcr.io/1agh/maude-agent` (built like `render-image.yml`); `@agentclientprotocol/claude-agent-acp` + `@anthropic-ai/claude-agent-sdk` linux build pinned via the existing catalog

## Context References

### Must-Read Files

- `.ai/archive/decisions/DDR-123-acp-chat-runs-on-users-claude-cli-subscription.md` — Why: licensing model this plan amends.
- `.ai/archive/decisions/DDR-252-universal-acp-agents.md` + `.ai/plans/notes/universal-acp-contract.md` — Why: descriptor, key injection, gate, probe: what transfers.
- `.ai/archive/decisions/DDR-230-render-workers-amend-containment-tenant-tsx-evaluates-only-in-maude-render.md` — Why: the precedent for a secret-free single-tenant service.
- `apps/studio/cloud-build.ts:41-100` and `scripts/check-cloud-binary.sh` — Why: the cell-image gates that must stay byte-identical.
- `apps/hub/src/studio-manifest.mjs:400-470` and `apps/studio/workspace-mode.ts:80-230` — Why: refusals and forbidden prefixes. The new routes are classified next to them.
- `apps/cells/cell-config.mjs:770-880`, `apps/cells/cell-do.mjs`, `apps/cells/wrangler.toml` — Why: how a cell's env is built, and where a second container class and its env allow-list go.
- `infra/cell/Dockerfile`, `infra/cell/entrypoint.sh`, `infra/cell/assert-containment.sh` — Why: the pattern for `infra/agent/`.
- `apps/hub/src/render-token.mjs` — Why: the token shape the agent token extends (revocable, per-subject, editor).
- `apps/render/wrangler.toml`, `apps/render/` — Why: fallback shape and idle policy.
- `apps/studio/acp/agents/{catalog,descriptor,chat-key,conformance}.ts`, `apps/studio/acp/env.ts`, `apps/studio/acp/policy/enforce.ts`, `apps/studio/acp/bridge.ts` — Why: reused agent stack.
- `apps/studio/access/roles.ts:26-60`, `apps/hub/src/role-matrix.mjs` — Why: the `summon` capability and the one role matrix.
- `apps/cloud/schema.sql`, `apps/cloud/account-pages.mjs:60-120`, `apps/cloud/db.mjs` — Why: where `ai_keys` and the AI keys page go.
- `apps/studio/client/v2/shell/menu-runner.js:550-580`, `apps/studio/client/v2/ai/advanced-handlers.js`, `apps/studio/actions/agents.ts:1553` — Why: the browser gate the chat replaces.

### Prior decisions (kgai: `kg search "agent never runs on our infrastructure"`, `kg search "cloud cell containment"`, `kg search "BYOK keys"`)

- d_6c21570e: agent never on our infra, *declined permanently* (licensing + security). **Reversed by DDR-253, conditionally.**
- d_266d96e5 (A0): sandbox the project in the cell, agent stays on the desktop, one permission model. **Agent clause amended; one-permission-model clause kept and relied on.**
- d_c35df391 (DDR-193 §2): containment invariant. **Kept for the cell; extended for the sidecar (as DDR-230 did).**
- d_a4434f76 (DDR-212) and d_86d9bf07: agent eliminated from the cell image. **Kept.**
- d_59e39d45 (DDR-230): render workers amend containment. **Precedent.**
- d_2c8ff902: build is not evaluation; ceilings are economically load-bearing; telemetry counts, never content. **Applied to agent ceilings.**
- d_b7cbbf35, d_6d288b75 (DDR-252 + amendment): chat keys per profile, person-only acts. **Mapped to per-account.**
- d_09d0ed09, d_cd77b385, d_2b25a4ff: universal-ACP security reviews. **Inputs to S1.**
- `maude/cloud-cell-agent-sidecar-debate` (this plan's debate, el_997381c2).

### Files to Create

- `.ai/archive/decisions/DDR-253-agent-sidecar-in-the-cloud-cell-on-the-persons-own-api-key.md` — the decision (drafted with this plan, status Proposed).
- `.ai/plans/notes/cloud-agent-b0-spike.md` — B0 measurements and the go/no-go.
- `infra/agent/{Dockerfile,entrypoint.sh,assert-agent-containment.sh}` — the sidecar image.
- `apps/studio/agent-mode.ts` — `maude-server --agent` boot: no `.design/` requirement, scratch checkout, cell-API file plane, ACP bridge, no studio UI.
- `apps/hub/src/agent-token.mjs` (+ test) — mint/verify/revoke.
- `apps/cloud/ai-keys.mjs` (+ test), migration in `apps/cloud/migrate.mjs` — encrypted key store + service-binding endpoint.
- `apps/studio/routes/agent-relay.ts` — the cell's `/_api/agent/*` + `/_ws/agent` proxy (role check, audit, no spawn).
- `apps/studio/client/v2/ai/cloud-chat/*` — the browser branch of the chat panel.
- `scripts/check-agent-image.sh` — the sidecar pair gate.
- `.github/workflows/agent-image.yml` — public image build (like `render-image.yml`). The deploy lane lives in the private repo and is the owner's job.

## Design Decisions (UI)

- **Components (reuse):** the v2 chat panel (`client/v2/ai/`) as on the desktop. The transcript, tool-call cards and permission cards come over the relay unchanged, since ACP frames are the same.
- **New surfaces, minimal:**
  1. **Account › AI keys** (control-plane page, `account-pages.mjs` pattern): one row per provider with `…last4`, Replace, Remove, and the line "Used only when you start the AI in a Cloud project in your browser. Your provider bills you directly."
  2. **Browser chat empty state** when no key is saved: "Add your Anthropic key in Account › AI keys to use the AI here. On the Mac, Maude Desktop uses your Claude sign-in." with a link to the control-plane page (a new tab, never an inline key field on the cell origin).
  3. **Role gate copy** for Can view / Can comment: "Only people who can edit start the AI here."
  4. **Edit attribution** in history: "<name>'s AI".
- **Keep d_6c21570e's corollary.** Where the cloud still lacks something (agent-only verbs before Phase 2), the panel *names* it ("Screenshots from the AI come in a later update; Maude Desktop has them today") rather than hiding it.
- Tokens, icons and density follow the existing chat panel. No new visual language.

## Tasks

Execute in order. Each task is a self-contained slice.

### Task 0: OWNER — sign off DDR-253 and read the provider terms

- **Do**: The owner (Michal) reads DDR-253 (Proposed). This is a reversal of a *declined permanently* decision, so only the owner can accept it. Record the answer to the terms question for Anthropic, OpenAI and Google (link + quote ≤ 15 words each) in DDR-253 § Terms. Decide the open numbers left to the owner: the included agent-minutes in the €19 plan, and whether Phase 1 is Claude-only.
- **Progress (2026-11-25):** the owner accepted the sidecar direction ("Yes, sidecar"), recorded in DDR-253's header. Provider terms researched and recorded in DDR-253 § Terms (2026-11-25): Anthropic allowed with conditions, OpenAI a grey area leaning allowed, Google unclear and leaning against, so a legal reading of OpenAI and Gemini is a GA gate. Phase 1 decided by the owner (2026-11-25): all three agents (Claude, Codex, Gemini). Usage model decided (2026-11-25): no visible hour limit, a hidden fair-use cap of about 200 sidecar-hours per person per month, tuned after B0 and watched. **Task 0 done; DDR-253 is Accepted (conditional on B0 + S1).**
- **Files**: `.ai/archive/decisions/DDR-253-*.md`
- **Validate**: DDR-253 status line reads `Accepted (conditional on B0 + S1)`, and `maude kg import --dry-run` shows it.

### Task B0: SPIKE (`flow:spike`, measured; about 3 days) — can the sidecar exist, honestly?

- **Do**: Prototype, outside `main` (worktree), against a local cell (`maude-local-cell-needs-node-24`) and one throwaway Cloudflare account/app. Never touch the production fleet, `maude-deploy` or the release tags. Measure and write `.ai/plans/notes/cloud-agent-b0-spike.md`:
  1. **Second container class.** Can a second container class on the cells Worker, started by the project's DO, receive an env built by an allow-list? Compare it with a standalone `apps/agent` Worker app modelled on `apps/render`.
  2. **Egress.** Can Cloudflare Containers restrict outbound traffic to a host allow-list at the network layer (`enableInternet=false` + Worker-mediated outbound, or an in-container egress proxy that the agent cannot bypass)? Prove it with a red/green test: a `curl https://example.com` from the agent's tool shell must fail, and `api.anthropic.com` must work. **Stop condition: it can't be enforced.**
  3. **Image and cold start.** Image size (linux-x64 Claude SDK binary + adapter, `codex-acp` + `@openai/codex`, the Gemini CLI, `maude` + `design` plugin), per agent where it differs, cold start to first ACP `initialize`, and time to first token on `standard-1`. **Stop condition: cold start > 20 s p95, or RSS of one session > 2.5 GiB.**
  4. **Checkout round trip.** Fill time for a real project (alligators-sized, about 280 MB) through the cell read API, and one edit round trip: prompt → agent edits a TSX → cell accepts the write under the agent token → the browser canvas reloads.
  5. **Cost.** Cost per active session-hour and per idle-sleeping sidecar-day, against the €19 plan.
  6. **Env.** Assert that the sidecar env holds nothing but the allow-list (dump `env` and `/proc/1/environ` in the prototype).
- **Files**: spike worktree only; the note is the deliverable.
- **Gotcha**: run nothing that hits the real fleet. Boot studio servers with `NO_OPEN=1`. Stub `claude` in any throwaway-HOME harness unless the real API key path is the thing being measured (`maude-fake-home-real-claude-keychain`).
- **Validate**: the note has a numbers table plus a GO / NO-GO line per stop condition. NO-GO on 2 or 3 ends the plan (DDR-253 → Withdrawn).

### Task S1: Security design review (before Part 1)

- **Do**: Run `/flow:validate --security` scoped to DDR-253 + this plan + the B0 note (design-only review, `flow:security-auditor` + `flow:ethical-hacker`). It covers threat cases (a)–(h) from Decision 9. Every blocker becomes a task in Part 1 or 2, or a named stop.
- **Files**: `.ai/reviews/security-cloud-agent-design-<date>.md` (and the graph node).
- **Validate**: 0 open blockers, or the plan is amended.
- **Done (2026-12-01).** Reports: `.ai/logs/security-reviews/2026-12-01-s1-cloud-cell-agent-defender.md` (5 blockers, 13 should-fix, 7 notes, draft key-leak runbook) and `…-attacker.md` (2 blockers, 6 should-fix, 4 notes, 4 chains). The plan is amended; every blocker is a task below:

| Finding | Where it lands |
| --- | --- |
| D-B1 + A-B1: the gate signs any request, so provider-side tools (web_fetch, web_search, MCP connector, url_context, OpenAI MCP) exfiltrate; a denylist is bypassable | **Task 2.2a**: field allow-list + re-serialized body |
| D-B2: CONNECT leg with an attacker key, partial header strip, path-built upstream, redirects keeping the key | **Task 2.2a** |
| D-B3: two people share a sidecar | **Task 2.2**: one container per person-session |
| D-B4: key/token in the sidecar env in seven places | fixed in this amendment (diagram, Decisions 1 and 3, Tasks 1.3, 2.1, 2.2, DDR §1) |
| D-B5: handout as a public `/internal/*` path naming any account | **Task 1.3**: RPC entrypoint + single-use ticket |
| A-B2 (+ D-S11 raised): an editor's canvas code writes as the owner via the frame capability; provenance by author is spoofable | **Task 2.8** |
| Should-fix D-S1…S13, A-S1…S6 and the notes | appended to the named tasks as "S1 adds" lines; D-S13 is **Task R1** |

### Part 1: custody and capability (no agent yet)

#### Task 1.1: CREATE the encrypted per-account key store in the control plane

- **Do**: Add the D1 migration `ai_keys` (Decision 3 columns) and `apps/cloud/ai-keys.mjs`. It provides `putKey(account, provider, key)`: generate a DEK, AES-GCM-encrypt, wrap the DEK with `AI_KEYS_KEK` (Worker secret), and store `last4`. It also provides `removeKey` and `listKeys` (provider + last4 + dates only). The provider is an enum (`anthropic | openai | gemini`). Validate the key shape per provider (prefix + length only, **no live call** to the provider from our side).
- **Files**: `apps/cloud/ai-keys.mjs`, `apps/cloud/ai-keys.test.mjs`, `apps/cloud/migrate.mjs`, `apps/cloud/schema.sql`
- **Pattern**: `apps/cloud/accounts.mjs` (D1 access), `migrate.mjs` existing steps
- **Gotcha**: the key never appears in logs, errors, `audit_log` details or test snapshots. Add a test that greps captured console output for the plaintext. A missing KEK is a refusal, not a plaintext fallback.
- **Validate**: `node --test apps/cloud/ai-keys.test.mjs` (fail-first: a test that reads the row and asserts it is not the plaintext goes red against a stub that stores plaintext)
- **S1 adds**: bind each ciphertext to account + provider + key version as AES-GCM AAD (D-S5); the KEK-leak runbook step (R1); the canary-grep test also covers 401 bodies (D-S7); the deploy token's reach to the KEK is documented (D-N6).
- **Done (2026-12-01, `ba54a9eee`, merge `909483c54`).** Migration v25 `ai_keys`; AAD = account | provider | kek_version; old KEK readable as `AI_KEYS_KEK_V<n>` during rotation.

#### Task 1.2: ADD the Account › AI keys page

- **Do**: A new door in `account-pages.mjs`: a form POST with the existing CSRF HMAC (`account-pages.mjs:657`), write-only fields, Replace/Remove, and the copy from Design Decisions 1. Every change writes an `audit_log` row (provider + last4, never the key).
- **Files**: `apps/cloud/account-pages.mjs`, `apps/cloud/account-pages.test.mjs`
- **Pattern**: the `emails` door
- **Validate**: `node --test apps/cloud/account-pages.test.mjs`
- **S1 adds**: re-auth before add or replace and an email on every key change (D-S6); disclose that teammates' content reaches the person's provider account (D-N7).
- **Done (2026-12-01, `2c12ca8ae`).** `/account/ai-keys`; re-auth = sign-in within 10 min for add/replace; email via `email.mjs`. The page lists Anthropic only until Task 2.7 reads OpenAI and Gemini keys (the store accepts all three); the Settings card shows only when `AI_KEYS_KEK` is set.

#### Task 1.3: CREATE the service-binding key handout

- **Do**: An internal control-plane endpoint, reachable only over the cells Worker's service binding (no public route). It is a named Worker RPC entrypoint bound ONLY to `apps/agent`, never a URL path (S1 D-B5). It takes a single-use session ticket the control plane issued when the person started the session (never a bare account id), checks that the account is a current Can-edit member of the project (`membership.mjs` / `grants.mjs`), and returns the decrypted key once. It is audited and rate-limited per account. The agent Worker's egress gate receives it and adds it only to outbound provider requests; it never enters the sidecar env (B0 amendment, DDR-253 §1).
- **Files**: `apps/cloud/ai-keys.mjs`, `apps/cloud/edge.mjs` (binding wiring), `apps/cells/wrangler.toml` (service binding), tests
- **Gotcha**: a public request to the path must 404 (test it). Owner-run deploy config for the binding lives in `1aGh/maude-deploy`, so write the wrangler.toml change here and leave the deploy to the owner.
- **Validate**: `node --test apps/cloud/*.test.mjs apps/cells/*.test.mjs`
- **S1 adds**: the gate re-checks key status no older than 60 s, or the control plane pushes a kill; DDR and plan agree that a replaced key stops live sessions (D-S4); the `SameSite=Lax` cookie cannot start a session from another tenant's canvas — session start requires a top-level, CSRF-checked request (A-S5).
- **Done (2026-12-01, `38f6b952f`, merge `917de284e`, wired in `worker.mjs`).** `AiKeyHandout` RPC entrypoint (`redeem`, `keyStatus`: active/replaced/removed/killed/revoked/unavailable), `POST /agent/session` ticket route behind Fetch-Metadata navigate + CSRF, migration v26 `ai_session_tickets`, secrets `AI_AGENT_TICKET_SECRET` + `AI_AGENT_KILL`. **Open for Task 2.4/2.5 (owner call):** the strict top-level gate means a cell shell cannot start a session itself — either a control-plane page/button posts the form and hands the ticket back, or an explicit allow-list for the project's own shell. Real-workerd load of the entrypoint is owed to S2. `apps/agent` binding: `[[services]] binding = "AI_KEY_HANDOUT" service = "maude-cloud" entrypoint = "AiKeyHandout"`.

#### Task 1.4: CREATE the agent token (per subject, editor, short-lived, revocable)

- **Do**: `apps/hub/src/agent-token.mjs`, mirroring `render-token.mjs`'s HMAC format with three differences:
  - **Claims:** `kind:'agent'`, `sid` (session id), `sub` (account), `project`, `role` at mint time, and a TTL of at most 15 min, re-minted by the cell while the session lives.
  - **Revocation:** a per-session revocation set in the cell (session stop, role change, key removal), checked on every use.
  - **Scope:** writes are allowed only to canvas source, `.meta.json`, board and asset routes that a member may write. **The role is re-read from the role matrix on every write**, never trusted from the token.
- **Files**: `apps/hub/src/agent-token.mjs`, `apps/hub/src/agent-token.test.mjs`, `apps/hub/src/access-gate.mjs`
- **Pattern**: `apps/hub/src/render-token.mjs`, `role-matrix.mjs` `decide()`
- **Risk**: auth
- **Validate**: `pnpm --filter @maude/hub test` (fail-first: a revoked `sid` still writing must go red against a non-revoking stub; a member downgraded to viewer must be refused on the next write)
- **S1 adds**: capped at member, route allow-list, re-check role on reads too, its own derived signing key, revocations persisted across cell restart (D-S1); destructive writes require a nonce the person's browser confirmed, signed over the cell's own description of the action, not the agent's text (D-S2, A-S6).
- **Done (2026-12-01, `13304b391`, `503225d1c`, merge `910f6d7bf`).** Tests live in `apps/hub/test/`. Revocations + spent nonces in SQLite `agent-revocations.db` (in the backup set). Wiring into `server.mjs` / `runHubRoutes` (pass `agent` into `hubAccessRefusal`, wrap `verify` with `withAgentVerify`, revoke on stop/role change/key removal) lands with Task 2.4. Code modules stay owner-only for the agent.

### Part 2: sidecar + Claude chat in the browser (behind `agentsEnabled`)

#### Task 2.1: CREATE the sidecar image and its containment gate

- **Do**: `infra/agent/Dockerfile`: a node/bun base, compiled `maude-server`, `maude` CLI, bundled `design` plugin, and the pinned `claude-agent-acp` + linux SDK, installed **frozen** from a committed lockfile (the hub rule: never re-resolve in a Dockerfile). `entrypoint.sh` asserts the env allow-list (refuse to boot on any variable outside the exact allow-list set, and on any `*SECRET*|*TOKEN*|*KEY*|MAUDE_S3_*` other than the placeholder key; the env carries no token at all (S1 D-B4). `assert-agent-containment.sh`: no browser, no `cloudflared`. `scripts/check-agent-image.sh` is the pair gate (Decision table). Add `.github/workflows/agent-image.yml` to build and publish `ghcr.io/1agh/maude-agent:vX.Y.Z` on `v*.*.*` tags only.
- **Files**: `infra/agent/*`, `scripts/check-agent-image.sh`, `.github/workflows/agent-image.yml`, `scripts/test/workflow-invariants.test.mjs` (assert the new workflow reads no fleet token)
- **Pattern**: `infra/cell/*`, `render-image.yml`, `apps/hub/Dockerfile` frozen install
- **Gotcha**: **do not touch** `CLOUD_ELIMINATED`, `CLOUD_FORBIDDEN_STRINGS`, `check-cloud-binary.sh` or `infra/cell/assert-containment.sh`. If a step seems to need it, the design has drifted: stop (d_2c8ff902's rule). Version lockstep: if the image tag joins the release, extend `bump-version.sh` + `check-version-parity.sh` in the same change.
- **Validate**: `scripts/check-agent-image.sh` and `scripts/check-cloud-binary.sh` (the latter unchanged and green)
- **S1 adds**: base image pinned by digest, install scripts off where possible, the conformance probe (which also emits the gate's field allow-list) in a job with no secrets, signed images deployed by digest, no auto-merge of CLI bumps, vendor auto-update and telemetry off (D-S10); agent runtime config, hooks and plugin text on a read-only path the agent's shell cannot rewrite (A-S1).

#### Task 2.2: ADD the agent container class and its start path in the cell DO

- **Do**: Add a second container class in `apps/cells` (or `apps/agent` per B0). The DO starts it on the first session and stops it after idle. The env is built from an explicit allow-list: `MAUDE_AGENT_TOKEN`, `MAUDE_AGENT_CELL_URL`, `MAUDE_AGENT_PROVIDER`, a placeholder provider key, and `MAUDE_NO_EGRESS=1`; the real key (Task 1.3) and the agent token are added by the egress gate on the way out (B0: the env is readable from the agent's tool shell). Host: a standalone `apps/agent` Worker over a service binding (B0), the `apps/cells` class only as fallback. B0 follow-ups F3 (unit-tested gate module), F5 (bulk checkout read or its own read limit) and F6 (how the agent writes canvas files, which the file plane refuses today) land here and in Task 2.4. Egress is restricted per the B0 result. Set a separate `max_instances` (initially 2) with a billing comment like the cell's. A test asserts that the built env never contains `HUB_SECRET`, `MAUDE_PROJECT_TOKEN_KEY`, `MAUDE_S3_*`, `MAUDE_RENDER_SECRET` or `MAUDE_TUNNEL_TOKEN`.
- **Files**: `apps/cells/cell-do.mjs`, `apps/cells/agent-config.mjs` (+ test), `apps/cells/wrangler.toml`
- **Pattern**: `apps/cells/cell-config.mjs` env build
- **Risk**: secrets
- **Validate**: `node --test apps/cells/*.test.mjs`
- **S1 adds**: one container per person-session, the DO id includes the session id and its disk is never reused (D-B3, A-N2); `enableInternet:false` set explicitly with a test, only the session's own internal hosts registered (D-S8); F2 stays a hard stop.
- **B0 Cloudflare adds**: accept exactly the 8 platform `CLOUDFLARE_*` env names and refuse any other; turn `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` on as a second layer (bwrap works in the Cloudflare microVM); retry starts during the 45 s–3 min image rollout window; one HTTP stream is cut at ~5–6 min, so bound each provider request and carry the agent relay over a WebSocket, proven by B0 F8 (a one-hour WS relay test) before Task 2.4 ships.
- **Done (2026-12-01, merge `efef82555`).** Standalone `apps/agent` Worker: one container class per provider (`max_instances = 2` each), `AgentIndex` DO maps `project:sessionId` → provider, `enableInternet = false`, outbound only through `gate()`, key + token in DO memory only (eviction ends the session), public `/sessions/*` 404 unless host `agent.internal` + `AGENT_BINDING_SECRET`. Cells side: `agent.internal` → `apps/cells/agent-outbound.mjs`. Image tags joined the release lockstep. **Owner deploy order:** secrets `AGENT_BINDING_SECRET` on both Workers, deploy `maude-agent` first, then uncomment the `AGENT` binding in `apps/cells/wrangler.toml` (shipped commented out so a release cannot fail the cells deploy), then cells; a `maude-deploy` lane for the agent is still to add. Unproven: a WebSocket upgrade through the cell container's outbound interception (gate for Task 2.4 + F8).

#### Task 2.2a: CREATE the egress gate module (B0 F3; S1 D-B1, D-B2, A-B1, D-S3, D-S7)

- **Do**: `apps/agent/egress-gate.mjs`, a pure module the `apps/agent` outbound handler calls. Per provider: a fixed upstream origin (never built from the request), an exact method + path allow-list, and a JSON **field allow-list** — parse, keep only allowed fields, re-serialize; refuse gzip/compressed bodies, duplicate or escaped keys, unknown `tools[].type`, server-side tool types (Anthropic `web_fetch`/`web_search`/`mcp_servers`, OpenAI `mcp`/hosted tools, Gemini `url_context`/`google_search`), and beta headers outside a pinned list; force OpenAI `store:false`. Delete every credential header and query param (`x-api-key`, `Authorization`, `x-goog-api-key`, `?key=`) before adding the person's key; send Gemini's key as a header. `redirect:'manual'`; no CONNECT. Cell-bound requests: the project comes from the container's identity, paths are allow-listed, the agent token is added here. Never log headers or bodies; rewrite provider 401 bodies. The allowed field set per pinned agent version comes from the conformance probe (Task 2.1).
- **Files**: `apps/agent/egress-gate.mjs` (+ test), `apps/agent/provider-allowlists.mjs`
- **Risk**: secrets, exfiltration
- **Validate**: `node --test apps/agent/*.test.mjs` with red cases for every bypass above (duplicate keys, `\u0074ype`, gzip, `//evil.example` path, redirect, attacker `x-api-key`, CONNECT) and a canary-grep test that the key never appears in captured logs.

#### Task 2.3: CREATE `maude-server --agent` mode

- **Do**: A boot mode with no studio UI, no canvas origin and no `.design/` precondition. It hydrates a scratch checkout from the cell API with the agent token, runs the ACP bridge (`acp/bridge.ts`) with the session's descriptor (Claude, Codex or Gemini) and `chat-key.ts` injection, and writes back through the cell API (the cell is the authority). It exposes ACP over one authenticated WebSocket to the cell relay only. It reuses `acp/policy/enforce.ts` for tool permissions and `actions/verbs.ts` tiers for `maude design <verb>`. File-only verbs work; window verbs map to cell routes or answer "desktop only".
- **Files**: `apps/studio/agent-mode.ts`, `apps/studio/server.ts` (hand-off like `runHome()`), `apps/studio/test/agent-mode.test.ts`
- **Pattern**: `home/main.ts` hand-off before `createContext()`, `acp/bridge.ts`
- **Gotcha**: paths via `paths.ts` (DDR-045). Run the studio suite only through `scripts/v2-test-lane.sh -- …`, alone on the machine.
- **Validate**: `scripts/v2-test-lane.sh -- bun test ./test/agent-mode.test.ts`
- **S1 adds**: the in-sidecar server takes relay traffic only on an authenticated channel the agent's shell cannot reach on loopback (A-S2); transcripts for resume are stored per person-session and never readable by other members' agents (A-N3).

#### Task 2.4: CREATE the cell relay `/_api/agent/*` + `/_ws/agent`

- **Do**: The cell routes `routes/agent-relay.ts`. They check the caller's role (`summon` at edit or above), mint and refresh the agent token, ask the cells Worker to start or stop the sidecar, proxy ACP frames both ways, and audit every session start and stop and every write. **They spawn nothing in the cell.** Classify them in `studio-manifest.mjs` (new entries, the old REFUSED entries untouched) and in `workspace-mode.ts` as an explicitly allowed sandboxed prefix. Add them to the route table (`routes/index.ts`). They are not canvas-origin routes: the main origin only, `isSameOriginWs`.
- **Files**: `apps/studio/routes/agent-relay.ts`, `apps/studio/routes/index.ts`, `apps/hub/src/studio-manifest.mjs`, `apps/studio/workspace-mode.ts`, tests (`test/canvas-origin-parity.test.ts` must stay green and must NOT list them)
- **Risk**: auth
- **Validate**: `scripts/v2-test-lane.sh -- bun test ./test/agent-relay.test.ts ./test/canvas-origin-parity.test.ts ./test/workspace-containment.test.ts`
- **S1 adds**: `/_ws/agent` attaches only to the caller's own session and re-checks the role per frame (D-S9); a cell-side origin check that is not skipped in cells, with a test that runs in cell mode (A-S5); the bulk read route for the checkout (F5) applies the same file filter (D-N4).
- **Done (2026-12-01, merge `d82ab47ae`, wiring `10cdcd8e0`).** Relay in `routes/agent-relay.ts` + `agent-relay/`, behind `MAUDE_AGENTS_ENABLED`. Minting, role re-read, revocation, confirm nonces and audit live in a hub loopback hop `apps/hub/src/agent-control.mjs` (`/_agent-control`, per-boot bearer), so the studio child holds no hub secret; `roleFor` reads the strongest live browser session in `tokens.db`; `setAgentVerifier` covers doors that call `verifyToken` directly. Cell-side origin check requires a present Origin on the socket and every POST. Owed: the relay cannot verify the ticket's project against `MAUDE_TENANT_ID` (apps/agent does); a clean stop waits 2 s for a writeback frame; session lifetime/idle ceilings are Task 2.6.

#### Task 2.5: UPDATE the browser chat panel for a cell

- **Do**: In a cell (not `d.native`), `ai.chat` opens the panel when `/_api/agent/status` says `{enabled, hasKey, canSummon}`. Otherwise it shows the empty states from Design Decisions 2 and 3. Rewrite the old toast in `menu-runner.js` and `advanced-handlers.js` to the new states. Add edit attribution "<name>'s AI" in history. Testids: `cloud-chat-*`, listed in `client/TESTIDS.md` + `testids.json`. Rebuild the committed bundle release-minified (`MAUDE_SKIP_RUNTIME_BUILD=1 bun run build.ts --release`) and run `check-client-boots-source` (app.jsx rule).
- **Files**: `apps/studio/client/v2/ai/cloud-chat/*`, `client/v2/shell/menu-runner.js`, `client/v2/ai/advanced-handlers.js`, `apps/studio/actions/agents.ts`, `client/TESTIDS.md`, `testids.json`, `dist/client.bundle.js`, `dist/styles.css`
- **Validate**: `scripts/v2-test-lane.sh -- bun test ./test/<chat tests>`, then a live render smoke against a local cell
- **S1 adds**: chat markdown stays image-free and links http(s) only with a click (A-N4, verified); the panel cannot be driven by canvas code (D-N3).
- **Session start (owner, 2026-12-01: control-plane hand-off).** The chat's Start button opens a control-plane page on cloud.maude.sh (top-level, never an iframe). That page posts the CSRF form to `POST /agent/session` and hands the single-use ticket back to the cell by a top-level redirect to the cell's main origin (ticket in the URL fragment, never the query, so it stays out of logs), where the shell passes it to `/_api/agent/start`. No cross-origin allow-list for any cell shell.
- **Done (2026-12-01, merge `9eb2e934a`).** Control-plane `GET /agent/start` page (one Start form, `return` = the project's bare cell origin only, 303 to `<cell>/#agent-ticket=…`); `CloudChatPanel` island in a cell (own island, no `maude:ai-send`/message listeners, D-N3), registry fact `cloudChat`, held-delete confirm card, image-free markdown; desktop `d.native` path unchanged; release bundle rebuilt, boot check OK. Owed: run against a real cell (WS through `agent.internal`, `/_config.cloud.projectUrl`, `MAUDE_AGENTS_ENABLED`); the cell shows the no-key note on every Start card (it cannot know); ⌘/ stays desktop-only; the person's prompts survive reload only via `sessionStorage`.

#### Task 2.6: ADD ceilings, kill switch, telemetry

- **Do**: Implement Decision 6: the per-turn wall clock, idle stop, max lifetime, the hidden per-person fair-use cap (about 200 sidecar-hours a month, a counter plus a soft stop and an owner alert, never shown as a quota in the UI), a per-account usage view for the owner, and `agentsEnabled` global + per-account in the control plane. Counts only go to the existing cell `/health` → Analytics Engine channel.
- **Files**: `apps/cells/cell-do.mjs`, `apps/cloud/fleet.mjs` / `analytics.mjs`, tests
- **Validate**: `node --test apps/cells/*.test.mjs apps/cloud/*.test.mjs`
- **S1 adds**: a per-session token ceiling and request rate limit at the gate, an hour counter per person across projects (D-S12); repeated session starts with a bad key are rate-limited (A-N1); the idle stop counts only the person's own prompts (A-S2).
- **Done (2026-12-01, `bde35fd9d`, `9507d68eb`, `e02676328`).** `AgentUsage` entrypoint (binding `AGENT_USAGE`; control plane must deploy before the agent), migration v27, hour counter opened atomically at redeem, cap answers `unavailable`, per-account `agent_account_flags`, bad-key limiter (3 × 401 in 15 min), turn clock 20 min, idle counts only the person's prompts, gate meter 60 provider / 600 cell req/min + 100M est. tokens per session. Owed: gate parses provider `usage` for exact tokens; operator view for `agentUsageReport` / `setAccountAgentsEnabled`; the WebSocketPair wrapping must be proven live (F8); the numbers are guesses to tune.
- **Follow-ups done (2026-12-02, merge `917ed8b07`).** Exact provider `usage` parsed as bytes pass (`apps/agent/usage-scan.mjs`, SSE + JSON, never logged) feeds the meter; operator page `GET /operator/agents` + audited per-account switch (`POST /operator/agents/<acct>/switch`, reason required).

#### Task 2.7: ADD Codex and Gemini to the sidecar (Phase 1, owner's decision)

- **Do**: One descriptor each (already in `catalog.ts`). Install `codex-acp` + `@openai/codex` and the Gemini CLI frozen into the image as separate layers, and run the conformance probe at image build. Add the provider choice in the browser panel limited to providers with a saved key, and add their egress host per session.
- **Files**: `infra/agent/Dockerfile`, lockfile, `apps/studio/agent-mode.ts`, `scripts/check-agent-image.sh`
- **Validate**: `scripts/check-agent-image.sh`; conformance green per agent
- **Done (2026-12-01, merge `6e43b57b5`).** Conformance probe at image build (`infra/agent/probe/`, `check-agent-image.sh` step 8): records each agent's real requests against a loopback model and replays them through `gate()`; Claude 11/11, Gemini 25/25, Codex 6/6 model requests pass, no outbound attempts (positive control). Allow-lists corrected from observation; `metadata`/`client_metadata` dropped. Codex provider via read-only `/etc/codex/config.toml` (`base_url = http://openai.internal/v1`), Codex `[features]` off (plugins, apps, browser/computer use…). Cell `current` routes fixed in `CELL_ROUTES`. **Owed:** Codex cannot start a session on Linux through `launch-codex.ts` (bwrap rejects the `none` masks), so Codex is probed through the vendor adapter only; api.openai.com acceptance of the lite-Responses `additional_tools` shape is unverified.
- **Codex on Linux, partial (2026-12-02, merge `917ed8b07`).** `launch-codex.ts` has a Linux-only branch (macOS profile byte-identical): root `.agents`/`.codex` left to Codex's workspace, `none` masks with missing parents dropped, `read` inside a write root omitted, nested `none` dropped. **Done 2026-12-02 (merge `ed4b97a5e`):** `CODEX_HOME` is `/var/lib/maude-agent/codex-home`, Linux Codex gets `project_doc_max_bytes=0` (so a cloud Codex never reads a project `AGENTS.md`, even a confirmed one — residual), the gate allows the provenance and reads doors, and the image gate runs Codex through `maude-agent` (15/15, cell traffic included; Claude 15/15). Still unverified: api.openai.com acceptance of the lite-Responses `additional_tools` shape.

#### Task 2.8: ADD provenance by channel and per-session read records (S1 A-B2, D-S11, A-S3)

- **Do**: The cell tags every write with the **channel** that made it (desktop sync, browser canvas frame, agent session, hub API), not only the subject, and the agent's context marks content by channel. A canvas frame's capability can no longer write as another subject (bind `fc` writes to the frame's opener and refuse cross-subject writes). The cell records which files each agent session read. Instruction files (`AGENTS.md`, `GEMINI.md`, `CLAUDE.md`, `.codex/`, `.gemini/`) written by another member are not loaded as instructions by a cloud session without the person's confirmation. Name the cross-canvas copy risk in DDR-253 § Residual risk; the cell refuses an agent write that copies content from a canvas outside the person's grant unless confirmed.
- **Files**: `apps/hub/src/*` (write audit), `apps/studio/access/*`, `apps/studio/acp/agent-mode/*`, DDR-253
- **Risk**: prompt injection, confused deputy
- **Validate**: a test where editor A's canvas tries to write as owner B → refused; an instruction file planted by A is not loaded by B's session.
- **Done (2026-12-02, merge `9f10fcc61`), cell side.** Proposals stamped `origin.channel/subject/sid` from the credential; agent tokens force `origin.client = 'maude-agent'` + token sid; `write-provenance.db` (not backed up: loss = unknown = held); provenance block + `.design/_provenance.json` in the agent's checkout; per-session reads via `POST /api/agent/reads`; instruction files from others held; cross-canvas hold at the proposals door with a nonce; frame writes marked `canvas-frame` for the opener (`c4o-frame-writes-opener.test.ts`). Follow-ups done (merge `98b5298b6`): main-origin writes run as `browser-shell`, the nudge posts `by` per write origin, and the cloud chat shows confirm cards for `instruction` / `cross-canvas` holds.

#### Task 2.9: NAME the desktop hop of the trifecta (S1 A-S4)

- **Do**: Cloud agent writes sync to members' Macs, where desktop agents may have web on. Mark files last written by a cloud agent session in the file plane; the desktop chat treats them as untrusted content (provenance line in the prompt) and DDR-253 names the residual risk.
- **Files**: `apps/studio/sync/*`, `apps/studio/acp/*`, DDR-253
- **Validate**: a desktop session that reads a cloud-agent-written file shows the provenance line.
- **Done (2026-12-02, merge `60ef74ca5`).** `sync/cloud-agent-marks.ts` keeps per-lane marks in `_untrusted/cloud-agent.json` from cell origin (`origin.client === 'maude-agent'` + `sessionId`), cleared only by a person's write; `acp/cloud-agent-provenance.ts` adds a `[maude-provenance]` block to every desktop turn (names reduced to a safe alphabet, capped at 20). Depends on the hub stamping the agent origin itself (Task 2.8). Not marked: uploaded media, comments. DDR-253 § Residual risk names it.

#### Task R1: LAND the key-leak runbook (S1 D-S13)

- **Do**: Move the draft runbook from the defender report into `.ai/runbooks/cloud-agent-key-leak.md`: revoke = delete row + stop sessions + kill switch; KEK leak = rotate and re-wrap, notify; deploy-token blast radius (D-N6).
- **Validate**: S2 walks it once on the throwaway app.
- **Done (2026-12-01, `7559dfe8b`).** `.ai/runbooks/cloud-agent-key-leak.md`. A KEK re-wrap script is owed (S2); until then routine rotation is not offered and a compromise uses the delete-all path.

#### Task L: LIVE check on isolated Workers (2026-12-02)

- **Done (2026-12-02, note § "Live check").** Real `apps/agent` + real `agent-outbound.mjs` on isolated `maude-e2e-spike-*` Workers on the production account (approved: "Yes, isolated"), all deleted after and verified by the lead (`containers list` / `images list`: 0 spike entries). WebSocket through `agent.internal` PASS; F8 62.5 min with no cut on any hop; idle stop at 10.03 min; dummy-key chat ends `key-rejected`, the cell leg carries the current agent token (6/6); container env = allow-list only; 12/12 outside targets blocked; cold start p50 7.0 s / p95 7.65 s. Task 2.4's live gate is met.
- **Found:** the checkout races the session going `active` (9 of 18 starts): L1 (`egress()` waits, bounded ~2 min, for a pending start) and L2 (sidecar retries `bootstrap()` 4× over ~9.5 s on a gate refusal or connect error; `attach` resends the checkout state) — **fixed, merge `d28fc3fd4`**, fail-first tests in `apps/agent/test/session-core.test.mjs` and `apps/studio/test/agent-mode-checkout-start.test.ts` (agent 157/157, agent-mode + relay 141/141). Not yet re-run live.
- **Owed:** L3 cleanup recipe (`wrangler delete` leaves container applications billing; delete them by id) goes into the S2 / deploy runbook; L4 re-run the egress matrix once interception is live, to separate "blocked" from "not ready yet".

### Part 3: render-backed verbs (after Part 2 soaks)

#### Task 3.2: ADD `screenshot` / `draw-proof` / `smoke` through `maude-render`

- **Do**: The sidecar's `maude design screenshot` asks the render service with a viewer render token minted by the cell (the existing DDR-230 grant), not a browser in the sidecar.
- **Files**: `cli/lib/design-*.mjs`, `apps/studio/agent-mode.ts`
- **Validate**: CLI tests + one live render round trip on a local cell + render

### Task S2: implementation security review + release gate

- **Do**: Run `/flow:validate --security` over Parts 1–2 (and 3 when shipped). Re-run threat cases (a)–(h) against the code, plus the egress red/green test and the env-dump test on a deployed sidecar in the throwaway Cloudflare app. A What's New entry via `whats-new-entry` lands only at GA. **GA gate:** a legal reading of the OpenAI and Google terms for a third party holding the customer's key (DDR-253 § Terms); until then Codex and Gemini stay behind the flag for invited accounts.
- **Validate**: 0 open blockers. `scripts/check-cloud-binary.sh`, `scripts/check-containment.sh` and `scripts/check-agent-image.sh` are all green.
- **Run 1 (2026-12-02).** Reports (gitignored, in the graph): `.ai/logs/security-reviews/2026-12-02-s2-cloud-cell-agent-{defender,attacker}.md`. The egress gate held against every smuggling, parser-differential and cross-project attempt; S1 chains C1 and C4 are broken, C3 mostly. Findings and where they land:

| Finding | Status |
| --- | --- |
| Defender B-1 = attacker B2: a ticket is not bound to the person using it; a link starts a session with no click (another member's key, Gemini log feed, chain X2) | **fixed** `f66bd9b16`: the ticket signs the person's e-mail, the relay refuses another subject (403 `ticket-account`), Start needs a click |
| Defender B-2 + attacker S1: the agent can rewrite its own runtime config (hooks, MCP, Codex `notify`, Gemini system settings in the writable home, `~/.claude` merged at boot); background processes outlive a turn (chain X3) | **fixed** `d17db4895`: root-owned managed layers per provider (Claude managed-settings locks hooks/MCP/plugins, Codex `managed_config.toml` + `requirements.toml`, Gemini system settings at the root-owned path with `mcp.allowed` pinned to a sentinel); `~/.claude` written fresh at boot; image gate plants rewrites as uid 10001 and runs each CLI: none fired (claude, codex, gemini). Turn-end reaper kills PID-1 orphans. Residual: Codex hook lock rests on docs (planted hooks never fired even before); permission allow-rules in the user file stay possible (`allowManagedPermissionRulesOnly` would drop the bridge's own rules); the reaper is a cost cap, not a boundary |
| Attacker B1: the cross-canvas copy hold trusts the agent's own read reports (forged `turn`, latest-turn only, unseen argv/quoted reads; chain X1) | **fixed** `c23ceb114`: the cell stamps the turn, the hold reads the session's union of reads, a shell call is a wide read unless it is a plain reader on bare paths; an oversized report or pruned rows make the session wide. Residual: a proposal POSTed mid-turn is judged before that turn's reads are reported (named in the header) |
| Defender S-1: kill switch and key removal reach only the provider leg | **fixed** `2cbc3b762`: every leg rechecks `keyStatus` (60 s cache); a cell leg after a bad status gets 403 `session-ended` |
| Defender S-2, S-3: Workers invocation logs carry secret headers; `workers_dev = true` on maude-agent | S-2 **fixed** `2cbc3b762` (`invocation_logs = false`; confirm the key on the first deploy). S-3 **kept on by decision**: a Worker with no route or trigger never deploys its image (the cells/render lesson), and the public URL answers 404 without the binding secret + internal host — named residual |
| Attacker S3 (part): an empty prompt resets the idle clock | **fixed** `2cbc3b762`; plus Gemini requests now carry a forced `store:false` |
| Defender S-4 = attacker S2: `dir.delete`, bulk moves, `history.restore` need no confirm nonce (recoverable via history) | owed: nonce or a named residual in DDR-253 |
| Defender S-5: images deploy by tag, actions by tag, agent dirs outside Dependabot | owed with the `maude-deploy` lane (digest) |
| Defender S-6: runbook stale and unwalked | updated (three switches, `AGENT_KILL`, per-account switch); walk on a throwaway app owed; KEK re-wrap script owed |
| Attacker S3 (rest): `max_instances = 2` per provider, no per-account session cap | owner decision (capacity) |
| Attacker S4: provenance records only the last writer, so a teammate's `AGENTS.md` re-uploaded by the owner's Mac counts as the owner's | owed |
| Attacker S5: the cross-canvas confirm names canvases, not content | owed |
| Attacker S6: relay per-person state in one process; 256 leaked session ids make the hub answer `busy` | owed |
| **Run 2 (2026-12-02, `.ai/logs/security-reviews/2026-12-02-s2-run2-cloud-cell-agent.md`):** ticket fixation closed; the gate should-fixes and the checkout-race fix closed | — |
| Run 2 R-B1: a read through a path the sidecar can't resolve (`/proc/self/cwd/…`, Gemini dir param, `read_many_files`, no-arg calls) is recorded as nothing, not wide | **fixed** `68205c1f7`: a read is named only when every path is a concrete in-checkout file (lstat on every component); `/proc`, `..`, symlinks, outside paths, dir/multi-file args, unknown tools and no-arg calls are wide |
| Run 2 R-B2: an empty report from the agent's shell, then a mid-turn proposal, is judged against nothing (the "mid-turn residual" is exploitable) | **fixed** `68205c1f7`: the relay opens a turn (persisted in the hub) when it forwards a prompt; only the relay closes it after the cell takes the sidecar's report (`reads-reported` → hub `reported` → `reads-ack`); reads are wide while a turn is open. Residuals: over-holds when a prompt lands during writeback or a turn is cancelled; the hub skips the hold when a proposal body's targets are unreadable (`crossCopyHold` → null) — check in S2 run 3 |
| Run 2 R-S1, R-S2: CLI background tasks outlive the reaper; hot-reloaded Claude `env`/permission rules, `disableBypassPermissionsMode`, reset per CLI spawn, memory/rules | **fixed** `3e8f10345`: `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` in the sidecar's process env (the managed `env` is applied too late, measured); turn-end sweep of the CLI tree; managed settings disable bypass mode, pin `BASH_ENV`/`ENV`/`LD_PRELOAD` empty, auto-memory off; the user layer is reset before every spawn and around every turn. Image gate (claude) PASS. Residuals: a written `permissions.allow` lives until the turn boundary; the transcript stays readable (one uid) |
| Run 2 R-S3: prompts refused by the sidecar (`busy`, `checkout-failed`) still count as activity | **fixed** `3e8f10345`: activity is credited on the sidecar's `turn-start`. The Worker and the sidecar image must deploy together (an old image sends no `turn-start`) |
| **Run 3 (2026-12-02, `…-s2-run3-cloud-cell-agent.md`):** R-B1, R-S3 closed; R-B2 closed for its own attack; R-S1, R-S2 partial | — |
| Run 3 R3-B1: moves are invisible to the hold (a `doc.move`/`dir.move` destination is never checked; folder-only proposals return null; Codex `apply_patch` `Move to:` is an Edit) | **fixed** `735ce4338`: the hub replays a proposal's ops over the manifest (`proposalFootprint`): every move/dir.move destination counts, a move's source is read, undo/redo/restore count as every canvas, an unknown op or unreadable body is held (`*`, still confirmable); Codex `Move to:` marks the source read. Residuals: the Codex rename stream shape is unprobed; a hold over 200 paths cannot be confirmed (fails closed); N1 skipped |
| Run 3 R3-S1, R3-S2: the sweep finds only a CLI named `claude`; shell startup files and git config in HOME are not reset (Codex login shells, `core.fsmonitor`), repair only for Claude | **fixed** `a3d08b1cb`: the sweep finds the engine by pid (adapter + image-owned programs under it), loops until clean (20 passes / 2 s), parents first; HOME start-up files, git, npm/bun, ssh/curl/netrc files are removed before every spawn and around every turn for every provider; `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`. Image gate PASS for claude, codex, gemini; N5 probed (agent uid cannot bind 8080). `~/.gemini/.env` and `~/.env` added after. Residual: a `.git/config` in a repo the agent made inside its checkout (the agent can already run any command there each turn) |
| Run 3 notes N1–N6: no turn number on `turn` frames; open-turn rows never pruned; prompts refused after a hub restart until the next token refresh; probe nested `CLAUDE.md`/`GEMINI.md` imports; agent can signal the sidecar under Codex/Gemini; failed-edit text oracle | owed (N1 maybe with R3-B1) |
| **Run 4 (2026-12-02, `…-s2-run4-cloud-cell-agent.md`):** run 1–2 blockers stay closed; R3-B1 closed for its own routes, but X1 (a link guest reads an internal canvas through the owner's AI) is reachable again | — |
| Run 4 R4-B1: the hold's replay follows one rename, the kernel follows a doc's lineage (`entry`, which the agent can choose at create) — `lane.replace` on an old name writes into a guest canvas unseen | **closed by owner decision** ("Off with link guests", merge `6067bc938`): no cloud agent in a project with a canvas-only audience — refused at mint, relay start, ticket, redeem and keyStatus; a live session is revoked on every door; the hold stays as defence in depth; DDR-253 amended |
| Run 4 R4-B2: asset uploads (SVG too) never pass the hold, and the sidecar's writeback uploads every changed asset; a guest canvas shows the asset | closed by the same gate (`6067bc938`) |
| Run 4 R4-S1: an unreadable proposal shows a confirm card with only `*` (the agent can force the empty card) | covered by the same decision |
| Run 4 R4-S2, R4-S3: the sweep trusts argv/comm; Codex skills, Gemini memory/trustedFolders/working-folder `.env` (system-settings override), the PATH shim folder, a repo `.git/config` the unsandboxed Claude CLI reads, Claude shell snapshots | closed (`e88b04890`, `f78d746a4`, merge `21a42e1e1`): the engine is decided from `/proc/<pid>/exe` + root ownership; the reset before every spawn and around every turn covers Codex skills/prompts/agents, Gemini memory/trust/extensions, every `.env` up the walk, the shim folder, the working folder's `.git` (plus command-scope git pins) and Claude shell snapshots; image gate PASS for claude/codex/gemini. Residuals: Gemini memory control inconclusive in the direct run; a vendor CLI the agent starts itself is spared by the sweep (its children are not); no cgroup |
| **Run 5 (2026-12-02, `…-s2-run5-cloud-cell-agent`, defender + attacker):** the link-guest gate holds on every door, both predicates fail closed, refusals leak nothing | — |
| Run 5 D5-1 / R5-S2 (**blocker**): a kept tool process (Codex unified exec, Gemini pty) that execs into an image program counts as the engine and survives the sweep; R5-S3 a survivor rewrites skills/shim after the repair | closed (merge `a7c1064f9`): the engine's image-program tree (pid + exe + start time) is recorded at the ACP handshake, before the first prompt; the sweep spares only a still-identical recorded process, so an exec'd task (vendor CLI, node + `/opt` script, `rg --pre`) dies; the sweep runs before every repair (turn end, turn start, cancel/stop, spawn). Probe `execcli`/`execrg`; gate PASS claude/codex/gemini |
| Run 5 D5-2: the reset follows symlinked parent folders; N3 working-folder and ancestor `CLAUDE.md`/`GEMINI.md` | closed (merge `a7c1064f9`): every folder on a removal path is `lstat`ed and a link in a folder's place is removed, never followed; `CLAUDE.md`/`CLAUDE.local.md`/`GEMINI.md`/`AGENTS.md`/`AGENTS.override.md`/`.mcp.json` cleared in the working, session, `.maude-agent`, HOME and HOME-parent folders (the project's own under `.design/` untouched; `<work>/.claude` kept for Claude's sandbox). Residuals: a respawned engine child fails closed; an exec into `/usr/bin/socat` under the CLI is spared; HOME itself is the trusted anchor; agent-written instruction files inside `.design/` still load locally for the rest of the session |
| Run 5 D5-3, D5-4, D5-5: an unparsable claim counts as no audience; design-library grants are not an audience; two fail-closed paths untested | closed (merge `3ddc4f968`): an unreadable live claim fails the lookup (`ok:false` → refuse; the hold still holds); live `mdsg_` grants count while `MAUDE_DS_LIBRARY_GRANTS` is on (cell only — the control plane never sees them); tests for an unreadable store on a live session and a throwing `audienceBlocked`; D5-6 lookup cached ≤1 s keyed on SQLite `data_version`; D5-7 `canSummon:false` when the role lookup fails |
| Run 5 R5-S1: the audience is judged at write time, not at share time (unshare → AI copies → reshare; a link made mid-turn is invisible to the cell until the guest signs in) | **named residual by owner decision** ("Accepted risk, named", DDR-253 amendment): owed before canvas sharing ships — share-time check + link-created notice; panel text reworded now |
| **Run 6 (2026-12-02, `…-s2-run6-cloud-cell-agent`, defender + attacker): 0 open blockers.** The recorded engine holds (taken when no tool call can exist; pid reuse and exec caught); the `data_version` cache is sound | — |
| Run 6 should-fixes: D6-1/R6-N1 a stale engine record spares everything below the adapter; D6-2/D6-4 check-then-act in the reset; R6-S1 `<work>/.claude/{CLAUDE.md,rules,settings,skills,agents,hooks}` and a deeper `GEMINI.md` survive (N3 regression); R6-S2 the agent rewrites its transcript and a restart resumes the forged history; R6-S3 the Codex `tmp/arg0` helper link can be replaced | closed (merge `263a42b32`): cloud sessions never resume a vendor session (`neverResume`, no session store); `.claude/{CLAUDE*.md,rules,settings*.json,skills,hooks}` cleared and `.claude/{agents,commands}` emptied (Claude's sandbox mounts them); nested `GEMINI.md`/`CLAUDE.md`/`AGENTS.md` not placed by the checkout swept; Codex `tmp/arg0*` must resolve to a root-owned file under `/opt/agent` or the adapter is replaced; a stale engine record wipes below the adapter and restarts it; a record needs a start time and is never taken mid-turn; atomic `wx`+rename writes. **Root cause found by the probe:** Claude's CLI carries an empty `LD_PRELOAD=`, read as a loader, so Claude's engine record was always empty and the run-5 sweep killed nothing below it — fixed (empty loader vars don't count), probe now asserts ≥1 recorded engine process per provider. Gate PASS ×3. Residuals: arg0 swap-and-use within one turn; component-level check-then-act in `removeUnder` (no `openat` in Node); the sidecar's own `transcript.jsonl` replay is agent-writable (forged agent output, not user turns) |
| Criterion "byte-identical to v2.3.0": guards, REFUSED entries, `check-cloud-binary.sh`, `infra/cell/*` unchanged; the cell binary differs by the relay, by design | wording change needs the owner |

## Validation

1. **Static**: `pnpm lint`, `bunx tsc --noEmit` + `scripts/check-tsc-coverage.sh`, `node --test` for `apps/cloud`, `apps/cells`, `cli`; `pnpm --filter @maude/hub test`; the studio suite only via `scripts/v2-test-lane.sh` (alone on the machine, or on the Mac mini lane).
2. **Containment gates, all green and the cell ones UNCHANGED**: `scripts/check-cloud-binary.sh`, `scripts/check-containment.sh`, `infra/cell/assert-containment.sh`, the new `scripts/check-agent-image.sh`.
3. **Live** (local cell + local sidecar, then the throwaway Cloudflare app): a member with a key chats and edits, and the canvas updates. A viewer is refused. Removing the key stops the session. The egress red/green test passes, and the env dump shows only the allow-list.
4. **Desktop untouched**: the desktop e2e lanes for ACP (`tabs`, the universal-ACP lane) are green with no diff in `apps/desktop` or the desktop chat path.

## Scenario Coverage

| Scenario | Covers | Status |
| --- | --- | --- |
| `cloud-chat-byok` | member saves Anthropic key → opens Cloud project in browser → chats → agent edits a canvas → edit attributed | 🆕 new |
| `cloud-chat-role-gate` | Can comment sees "Only people who can edit…", no `/_ws/agent` | 🆕 new |
| `cloud-chat-no-key` | Can edit without a key sees the Account › AI keys link | 🆕 new |
| existing desktop ACP lanes | desktop unchanged | ✅ existing |

Web-only feature (browser studio). Native iOS/Android are not applicable and are skipped with that reason.

## Acceptance Criteria

- [x] Task 0 signed by the owner; provider terms quoted in DDR-253 (f62cb9b8f)
- [x] B0 note with numbers and GO on every stop condition (2026-12-01: egress 12/12 blocked on Cloudflare, cold start p95 15.3 s, RSS peak 538 MiB; isolated spike Worker deleted)
- [x] S1 and S2: 0 open blockers (S1 2026-12-01: 7 blockers, all turned into tasks 1.3, 2.2, 2.2a, 2.8 or fixed in the plan text; S2 run 6 2026-12-02: 0 open blockers from defender and attacker, should-fixes tracked in the S2 table)
- [x] `CLOUD_ELIMINATED`, `CLOUD_FORBIDDEN_STRINGS` (`apps/studio/cloud-build.ts`), the REFUSED `/_api/acp/*` + `/_api/agents` entries, `check-cloud-binary.sh` and `infra/cell` are byte-identical to v2.3.0 (`git diff v2.3.0..HEAD` empty; the manifest only gains new rows); the cell binary differs only by the relay and its new `/_ws/agent` + `/_api/agent/*` routes, which stay off without the AGENT binding (wording settled by the owner 2026-12-02, "Reword and tick")
- [x] The sidecar env is the allow-list only, proven by a test and a deployed env dump (`session-config.test.mjs`; live check row 5, 2026-12-02)
- [x] Egress allow-list proven red/green on a deployed sidecar (live check 2026-12-02: 12/12 outside targets blocked; provider leg via the gate reached api.anthropic.com, cell leg 6/6 with the agent token; L4 re-run after interception is live still owed)
- [x] The key is never in a log, response, frame, cell request body or test snapshot (tests; merge `4a56a3a72`: the Worker's real logger, every non-egress response, the cell leg, provider errors through the real gate and relay to the panel, the entrypoint for every provider, the hub, and a tracked-file sweep for key-shaped strings — each seen red on a planted leak. Residual: no scrubber on the agent's own stdout, a masked partial provider echo passes)
- [x] Desktop chat path and e2e lanes unchanged (2026-12-02: every desktop-file hunk since v2.3.2 is gated to the sidecar or Linux except the planned Task 2.9 provenance line and a same-output temp-file hardening in Codex setup; e2e edits weaken no assertion; desktop lanes on the debug `.app` green — acp-fake 5/5, agents 6/6, parity 11/11, tabs 12/12; full studio suite 25222 pass, the 3 reds are the render-less export lane (same at v2.3.2) and two load flakes that pass alone)
- [ ] DDR-253 Accepted; roadmap regen committed; What's New entry at GA (DDR-253 Accepted `7a0fe535f`; roadmap regenerated, no change; **What's New owed at GA** — the feature ships dark until the owner deploys the control plane + maude-agent and uncomments the cells AGENT binding, so an entry now would announce something nobody can use)

## Risks

- **Prompt injection across members (the lethal trifecta)** — it is reduced (no cell secrets, egress pinned to the provider), **not removed**: a teammate's content can still steer B's agent to leak *project* data through the model's own output to B's provider account. Mitigations: provenance tagging of canvas content in the agent's context, destructive-write confirmation cards (the existing bridge gate), and web off. This stays a named residual risk in DDR-253.
- **Egress control on Cloudflare Containers** is unverified. It is a B0 stop condition, not an assumption.
- **Cost on our bill** (Active-CPU while the tenant pays flat) — handled by ceilings + measured in B0 before pricing is set.
- **Two-person incident response** — the kill switch is the first runbook step. A key-leak runbook (revoke = delete row + stop sessions) is written in S1, before release.
- **Supply chain**: three vendor agent CLIs released weekly become server-side dependencies. Pins + frozen lockfile + conformance at image build; bumps are deliberate releases.
- **Preserved dissent (BREAKER, quoted):** "don't build it — every BYOK user could install the desktop; the pull is the owner wanting it, not users being blocked." Answered by Task 0 (an explicit owner decision) and by the B0 stop conditions, not by argument.

**Confidence for one-pass implementation: 4/10** (high unknowns, all front-loaded into B0 and S1; after a GO on B0, Parts 1–2 are about 7/10).
