# DDR-253: The agent may run in a Cloud project, in a secret-free sidecar of the cell, on the person's own API key

- **Date:** 2026-11-13
- **Status:** Accepted (2026-12-02, owner Michal). The B0 spike said GO on every stop condition (2026-12-01, live check 2026-12-02), S1 closed its 7 blockers in the plan, and the S2 implementation review ended at 0 open blockers after six rounds (2026-12-02). The owner signed Task 0 on 2026-11-25; this reverses a decision recorded as *declined permanently*. Earlier status: Accepted conditional on B0 + S1.
- **Owner direction (2026-11-25):** Michal accepted the sidecar (a separate, secret-free container next to the cell) over a process inside the cell's own container, answering "Yes, sidecar". This settles the shape of §1. Later the same day the owner also put all three agents in Phase 1 (§6). He then set the usage model (§8): no visible hour limit, a hidden fair-use cap. That completes Task 0.
- **Tags:** cloud, cell, containment, acp, agents, byok, security, licensing, amends-ddr-123, amends-ddr-252
- **Related:**
  - plan `.ai/plans/feature-cloud-cell-agent-byok.md`;
  - debate `maude/cloud-cell-agent-sidecar-debate` (kgai, reduce tier; BUILDER, SHIPPER and BREAKER all chose the sidecar);
  - **amends** DDR-123 (licensing model) and DDR-252 (key custody, agent set);
  - **reverses, conditionally,** decision d_6c21570e (Cloud Phase 25 B6, "the agent never runs on our infrastructure") and the agent clause of d_266d96e5 (A0);
  - **extends** DDR-193 §2 and DDR-230 (containment);
  - **keeps** DDR-212 (the agent stays out of the cell image).

## Context

Today a Maude Cloud project in the browser has no AI. Since Cloud Phase 25 the browser names Maude Desktop where the chat would be. Two independent reasons were recorded, and either was enough on its own:

1. **Licensing (DDR-123).** A Claude Pro/Max subscription may drive only the user's own CLI on the user's own machine. Embedding the Agent SDK with an OAuth token is a terms-of-service trap, and metering *our* API keys would be a different product.
2. **Security.** `claude` has unbounded tool access. Inside a cell it would sit next to the tenant's credentials.

The owner now asks for an agent in the Cloud project in the browser. The person pastes their own Anthropic, OpenAI or Gemini key into Settings, and the desktop stays exactly as it is.

**What changed for reason 1.** An API key is metered on the person's own provider account, and Anthropic's Agent SDK documentation steers third-party products to API keys (quoted in DDR-123). The licensing objection was about subscription OAuth and about us metering our own keys. BYOK API keys meet it, provided the cloud **never** accepts a subscription sign-in. The provider terms still have to be checked; see § Terms.

**What did not change for reason 2.** The code confirms it (scout, 2026-11-13):

- `apps/cells/cell-config.mjs:782-877` puts these in a cell container's environment: `HUB_SECRET`, `MAUDE_PROJECT_TOKEN_KEY`, short-lived R2 credentials, `MAUDE_RENDER_SECRET` and (for the tunnel tenant) `MAUDE_TUNNEL_TOKEN`.
- `infra/cell/Dockerfile:73` runs everything as one user, `node`.
- The image has no user namespaces, bwrap or seccomp. The canvas build sandbox (`canvas-build-sandbox.ts`) only scrubs the environment; it has no OS boundary.
- A shell in that container can read `/proc/<hub>/environ`.

BYOK changes none of this.

## Decision

### 1. The agent runs in a sidecar of the cell, never in the cell's own container

Each project gets an **agent sidecar container**: its own image (`maude-agent`), its own container class, and a lifecycle owned by the project's cell Durable Object. Its environment is built from an **allow-list**:

- no agent token (the egress gate adds it on the way out, S1 2026-12-01);
- the cell API URL;
- the provider name;
- a placeholder provider key (never the real one, see the B0 amendment below);
- `MAUDE_NO_EGRESS=1`.

**B0 amendment (2026-12-01, `.ai/plans/notes/cloud-agent-b0-spike.md`).** The real key and the agent token never enter the sidecar. The agent's whole env is readable from its own tool shell (`/proc/1/environ`, measured), and `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` works only in a container with seccomp, AppArmor and system paths unconfined. So the sidecar gets a placeholder, and the **egress gate** (on Cloudflare, the agent Worker's outbound handler) adds the person's key and the agent token on the way out. The agent runs as a **standalone `apps/agent` Worker** modelled on `apps/render`, reached from the cells Worker over a service binding, so the gate never runs beside the cell's secrets; a second container class in `apps/cells` is the fallback. One image per provider.

It holds no cell secret, no R2 credential, no render secret and no tunnel token. It works on a scratch checkout. It reads and writes **only through the cell's API**, and the cell remains the single authority for permissions (A0: one permission model, enforced at the cell).

**Rejected: a sandboxed subprocess inside the cell.** There is no OS sandbox to build it on, it would run as the same uid as the hub, and it would require loosening the cell's containment guards.

**Rejected: a stateless service shaped like `maude-render`.** An agent session holds state (a transcript and a checkout). That stays the fallback if the spike shows a second container class under the cell DO is not possible.

### 2. The cell's gates are narrowed, never deleted

These stay **byte-identical**:

- `CLOUD_ELIMINATED`
- `CLOUD_FORBIDDEN_STRINGS` and `scripts/check-cloud-binary.sh`
- the REFUSED `/_api/acp/*` and `/_api/agents` entries in `studio-manifest.mjs`
- `workspace-mode.ts` `FORBIDDEN_ROUTE_PREFIXES`
- `infra/cell/assert-containment.sh`, `entrypoint.sh` and `scripts/check-containment.sh`

The cell binary still carries no agent (DDR-212 holds). The browser chat uses **new** routes, `/_ws/agent` and `/_api/agent/*`. They are classified explicitly under the existing `summon` capability at the edit level, and they proxy frames to the sidecar; they spawn nothing in the cell. The sidecar image gets its own pair gate, `scripts/check-agent-image.sh`: the agent is present, cell-only sentinels are absent, and the image contains no browser. If a future change seems to need a cell guard loosened, the design has drifted. Treat that as a stop (d_2c8ff902).

### 3. Containment, extended the way DDR-230 extended it

DDR-193 §2 stays in force for the cell. Following DDR-230's precedent, vendor compute may act on tenant content (run tools over tenant files) only in a process that has three properties:

- **Secret-free.** No secret from the cell, the control plane or the render service.
- **Single-tenant.** One project per sidecar.
- **Egress-restricted at the network layer.** Outbound traffic reaches only the session's provider API host(s) and the project's cell API.

If the egress restriction cannot be enforced and proven red/green on Cloudflare Containers, this DDR is withdrawn. Web fetch and search are off.

### 4. Key custody (amends DDR-252's per-profile keys for the cloud)

- **Owner.** The key belongs to the **person (account)**, never the project.
- **Where it is entered.** Only on the **control-plane origin** (Account › AI keys), never on a cell origin.
- **At rest.** Stored in control-plane D1 under envelope encryption: AES-GCM with a per-row data key, wrapped by a key-encryption key that only the control-plane Worker holds.
- **Visibility.** Write-only. The interface shows the provider and the last four characters.
- **Delivery.** When a session starts, the control plane checks over a **service binding** that the person is a current Can-edit member of the project, then hands the key to the agent Worker's egress gate, which adds it to outbound provider requests only (B0 amendment: never the sidecar's environment).
- **The key never enters the cell container.** It is never logged, framed or returned.
- **Rotation.** Replacing a key and removing a key both stop live sessions (S1 D-S4): the handout gives the gate a key version and a 60-second status TTL, the gate asks `keyStatus` at least that often, and anything but `active` (replaced, removed, killed, a lost editor role) drops the key and stops the session. A replaced key therefore applies to the next session, which starts on the new key.
- **The KEK.** It is rotated by re-wrapping the data keys, as a scripted runbook step; the old KEK stays readable as `AI_KEYS_KEK_V<old>` until every row is re-wrapped. Each ciphertext is bound to account + provider + KEK version as AES-GCM authenticated data (S1 D-S5). **A KEK compromise means every stored key is leaked:** people are told to delete their keys at the provider, then the rows are deleted (runbook, plan Task R1).
- **Custody boundary includes the deploy token (S1 D-N6).** The `1aGh/maude-deploy` `CLOUDFLARE_API_TOKEN` can deploy a control-plane Worker that reads `AI_KEYS_KEK`, so it is part of the boundary and stays scoped to the Workers it deploys.

**Rejected: a key held only in the browser** (the SHIPPER seat's minimal option). The owner asked for a Settings key that persists, and the cell origin is near tenant canvas code.

### 5. Who may start the agent, and whose key pays

- **Who.** Only Can edit and owner (`summon`). Can view and Can comment never get the panel.
- **Whose key.** The person who started the session pays with their own key. There is no project key and no borrowing another member's key.
- **Privacy.** Sessions are private to their person.
- **Attribution.** Other members see the agent's edits attributed as "<name>'s AI". The cell audit log records the subject, session and provider for every write, and never the prompts.
- **The agent token.** It is per subject and per session, role-checked against the role matrix on **every** write, valid for at most 15 minutes and re-minted while the session lives, and revocable. It is revoked when the session stops, the person's role changes, or the key is removed.

### 6. Agents and phasing

- **Phase 1: all three (owner's decision, 2026-11-25).** Claude through `claude-agent-acp` and the Agent SDK on `ANTHROPIC_API_KEY`; Codex through `codex-acp` + `@openai/codex` on `OPENAI_API_KEY`; Gemini through the Gemini CLI `--acp` on `GEMINI_API_KEY`. Each is a catalog descriptor and an image layer; the session's provider picks the agent.
- **Claude is the reference agent.** The `design` plugin is Claude Code-native; Codex and Gemini get the file-only verbs through the `maude` CLI.
- **Terms risk accepted.** § Terms reads OpenAI as a grey area and Google as leaning against. The owner chose to ship both anyway. A legal reading of both is a **GA gate**; until it passes, Codex and Gemini stay behind the flag for invited accounts.

**What carries over from DDR-252 unchanged:**

- the descriptors and the pinned catalog;
- `chat-key.ts` injection;
- the `acp/env.ts` scrub;
- the bridge gate (`enforce.ts`) and the launch policies;
- the conformance probe, run when the image is built;
- the verb tiers.

**What does not carry over:**

- discovery of installed CLIs;
- vendor sign-in;
- any subscription sign-in. The cloud accepts **API keys only**, now and later. Claude Pro/Max and ChatGPT sign-ins stay on the person's own Mac (DDR-123).

### 7. What replaces the CLI-dependent `/design:*` workflows

The sidecar ships the `maude` CLI and the bundled `design` plugin, and runs the file-only verbs through the agent token. Verbs that talk to the open window map to the cell's existing routes, or answer "desktop only" with the reason (d_6c21570e's corollary: name what is missing, never hide it). Browser verbs (`screenshot`, `draw-proof`, `smoke`) go through `maude-render` on its existing viewer render token in phase 2. **The sidecar never contains a browser.**

### 8. Limits and cost

Our bill covers compute only; the provider bills the person. The limits:

- a wall-clock ceiling per turn and an RSS ceiling per session;
- an idle stop, a maximum session lifetime, and sidecar sleep;
- at most 2 concurrent sessions per project;
- a separate `max_instances` for the agent class, which is a billing decision;
- no visible hour limit: the person's own key and credit bound the model cost. Our cost is the container compute, guarded by the ceilings above plus a hidden fair-use cap of about **200 sidecar-hours per person per month** (owner's decision, 2026-11-25) that an ordinary user never meets; B0's measured cost per session-hour tunes the number, and per-account usage is watched from the counts telemetry;
- a global and per-account kill switch, `agentsEnabled`.

Telemetry records counts only, never content (d_2c8ff902).

## Terms (filled at plan Task 0, before any code)

The question for each provider: may a customer's own API key drive an agent on a third-party service the customer chose?

| Provider | Terms link | Answer (quote ≤ 15 words) |
| --- | --- | --- |
| Anthropic | [Commercial Terms](https://www.anthropic.com/legal/commercial-terms); [Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview) | "Anthropic does not allow third party developers to offer claude.ai login or rate limits" (Agent SDK overview) |
| OpenAI | [Business Terms §3.3(g)](https://openai.com/policies/business-terms) (effective 2026-01-01); [Terms of Use](https://openai.com/policies/terms-of-use) | Prohibited: "buy, sell, or transfer API keys from, to, or with a third party" |
| Google (Gemini API) | [Google APIs Terms](https://developers.google.com/terms) (incorporated by the Gemini API terms; `ai.google.dev/gemini-api/terms` could not be fetched) | "Developer credentials (such as passwords, keys, and client IDs) are intended to be used by you" |

**Reading (researched 2026-11-25, not legal advice).** None of the three explicitly allows or forbids a third-party service that stores a customer's own key and runs an agent on it.

- **Anthropic: allowed, with conditions.** The Agent SDK steers third-party products to API keys and forbids offering claude.ai login. The customer stays responsible for all activity under its account (Commercial Terms D.5), and resale needs approval (D.4). This is the case §6 Phase 1 relies on.
- **OpenAI: grey area, leaning allowed.** The customer stays responsible for its account (§3.2). §3.3(g) forbids *transferring* keys to a third party. Holding a key in custody to act for the customer is not obviously a transfer, but the text does not settle it. Maude must never buy, resell or pool keys. Consumer ChatGPT credentials may not be shared at all, which confirms §6's "API keys only".
- **Google: unclear, leaning against.** The terms say credentials are for the developer's own use and kept confidential, and forbid sublicensing an API to a third party. Maude acting "on your behalf" is the only defensible reading. **Gemini needs legal review, or a different custody model (the customer's own Google Cloud / Vertex AI project with delegated access), before GA.** The owner put Gemini in Phase 1 anyway (§6), so this is a GA gate, not a build gate.
- **Subscriptions.** Confirmed as excluded: Claude Pro/Max (Anthropic) and ChatGPT (OpenAI). Not researched for Google AI Pro / Gemini CLI sign-in. The cloud accepts no subscription sign-in for any provider.
- **Product consequence.** The Account › AI keys page states plainly that the key is stored by Maude and used only to run the person's own agent sessions. Before Part 1 ships to the public, the terms are re-read against the live pages.

## Residual risk, named and not hidden

**Prompt injection across members.** A teammate's canvas, comment or annotation can still steer person B's agent into leaking *project* data through the model's output, to B's own provider account. The sidecar removes the cell secrets from what can be reached, and the egress allow-list removes arbitrary exfiltration hosts. Content provenance tagging and the bridge's destructive-write confirmation cards reduce what is left. They do not remove it. The S1 and S2 security reviews must re-test this case.

**Dissent preserved from the debate (BREAKER, quoted):** "don't build it — every BYOK user could install the desktop; the pull is the owner wanting it, not users being blocked." The owner's sign-off (Task 0) and the B0 stop conditions answer it; argument does not.

- **The desktop hop (S1 A-S4, plan Task 2.9).** A cloud agent's writes sync to members' Macs, where a desktop AI that has web access can read them. Maude marks those files from the cell's own record of who wrote them last and tells the desktop AI to treat them as untrusted, but that is guidance to the model, not a barrier. A file keeps its mark through a desktop AI's edit and clears only when a person edits it. Media the agent uploads, and comments, are not marked.
- **Provenance is evidence, not a boundary (S1 A-B2, D-S11, plan Task 2.8).** The cell records the channel and subject of the last write to each file and which files each agent session opened, and holds an agent's write to a canvas that someone with a narrower grant can read after it read a canvas that person cannot see, until the person confirms. Reads are what the sidecar can observe (an unresolvable shell read, or a session that never reports, counts as reading everything and so holds more), audiences are the live canvas-only sessions (an unopened link share is not one), and a child write that does not name its door is recorded as the least trusted channel. Instruction files (`AGENTS.md`, `GEMINI.md`, `CLAUDE.md`, `.codex/`, `.gemini/`, `.claude/`) not written by the person's own hand are not loaded until confirmed.

- **Process containment is a sweep, not a cgroup (S2 runs 3–6).** The sidecar records the vendor CLI's processes at the ACP handshake and, before every repair, kills everything else below the adapter; the start-up reset then removes what the agent could leave for later turns (HOME start-up files, git, skills, memory, instruction files outside `.design/`, dotenv files, the shim folder) and a cloud session never resumes a vendor session from disk. Named gaps: a process that outruns the 2 s sweep cap; a kept process that execs into `/usr/bin/socat` directly under the CLI; a Codex `tmp/arg0` helper swapped and used within one turn (detected at the next repair); component-level check-then-act in the reset (Node has no `openat`). A cgroup per tool call would close these and is the next step if the residuals become reachable.

## Consequences

- Maude Cloud gains its first service that acts on tenant content with a write capability. The agent token is new privileged surface and is reviewed as such (plan Task 1.4, `Risk: auth`).
- The private deploy repo gains a third image lane (`maude-agent`). The owner deploys it; this repository only builds and publishes the image.
- The desktop is unchanged: v2.3.0's chat path, keys file and e2e lanes do not move.
- The public copy "it is deliberately not on our servers" changes to "it runs in your project's cloud on your own API key; your Claude subscription works in Maude Desktop". This changes only when Part 2 ships.

## Amendment (2026-12-02): no cloud agent in a project with canvas-only link guests

**Decision (owner, Michal, 2026-12-02; answer "Off with link guests").** The cloud AI does not start in a project that has any canvas-only guest, and a session that is running ends the moment one appears. The owner sees why, in plain words. The desktop AI is unchanged. The cross-canvas copy hold (Task 2.8) stays as defence in depth.

**Why.** Four S2 rounds each found a new way round the hold (the latest, run 4: R4-B1, the hold replays one rename while the kernel follows a document's lineage, so a `lane.replace` on an old name writes into a guest's canvas unseen; R4-B2, asset uploads and the sidecar's writeback never pass the hold, and a guest canvas can show an asset). The hold is a heuristic over what the agent's own reports say, aimed at one victim: a person who reads fewer canvases than the agent did. With no canvas-only audience in the project, that person does not exist, so the whole class (X1) has no victim and nothing to bypass. This closes it now instead of by the next patch.

**What counts as an audience ("canvas-only link guest").**

- The cell: any unexpired session in its token store whose claim names canvases and no project role. This is the list the hold already reads, so the two agree.
- The control plane (`apps/cloud/agent-audience.mjs`): the people who could sign in but have not. A canvas grant held by somebody who is neither the owner nor a member; an `anyone` share link scoped to a canvas that is not off or expired; an open canvas invitation. Team links and project-wide links give a project role, not a canvas, and do not count.
- Both fail closed: a store or database that cannot answer counts as an audience.

**Where it is enforced.**

- Start: the control plane mints no ticket (`POST /agent/session` → `link-guests`), the Start page says it instead of offering a button, and the key handout refuses to redeem a ticket issued before the guest came. The cell's control hop refuses to mint an agent token (`mint` → 403 `link-guests`), so the relay's start is refused with that reason before any token exists and before the agent host hears of it.
- While running: the one resolver every door asks (`resolveAgentSession`) revokes the session and answers 403 `link-guests` the moment the cell sees a canvas-only session. That covers writes, proposals, asset uploads and reads alike, so there is no door to forget. The relay re-asks per frame and at each token refresh, closes the socket with `link-guests`, and the panel says so. For a guest who has not signed in yet, the control plane's key-status answer (`link-guests`) ends the session at the egress gate's next re-check.
- Smallest sound option, recorded: ending every live session when a grant or link is created would need the control plane to push a new notice to the cell and a new handler there. The two reads above close the same window without a new wire, so no push was added. A guest who has not opened the link cannot read anything yet, and the control plane's key-status check ends the session within the gate's re-check interval; the cell's own gate ends it the instant that guest opens the link.

**What the person reads.** "The AI can't run in this project while it's shared by link with people outside it. Use the AI in the desktop app. If you remove the link to use it here, check what the AI changed before you share again."

**Named residual: the audience is judged while the AI writes, not when the owner shares later (S2 run 5 R5-S1; owner, Michal, 2026-12-02, answer "Accepted risk, named").** The gate asks who can see the project *now*. Two paths go around it:
- *Unshare, AI works, reshare.* A guest plants a comment on canvas X; the owner removes the link (as the panel advises), asks the AI to work on X, the AI follows the comment and copies text from an internal canvas into X; the owner shares X again and the guest reads it. Nothing checks at share time what the AI wrote earlier.
- *A link created mid-turn.* Until the guest first signs in the cell has no row for them. The control plane's key-status answer ends the session only at the egress gate's next re-check, and only before a provider request; the turn-end writeback and the re-send of a held proposal make no provider request, so they can still land. (This corrects the "smallest sound option" bullet above: the egress re-check does not stop a write that needs no provider call.)

Accepted for now because the gate is latent (cells store no canvas grants until `ROLES_V2_ADVERTISED` flips) and the first path needs the owner to reshare after an AI session. **Owed before canvas sharing ships:** a share-time check (when a link, invite or grant is created for a canvas an agent wrote after reading what the new audience cannot see, warn before the link goes live) and a link-created notice from the control plane to the cell so pending guests count. The panel's remedy text stops implying "turn the link off, use the AI, turn it on again".

**Not changed.** Desktop AI; the hold; `CLOUD_ELIMINATED`; the egress allow-list.

**Revisit when** each canvas has its own origin (the C4 named gap, contract `168-hardening.md`: a distinct origin per canvas would let the sidecar's writes to one canvas be unreadable from another's frame by construction). Then an audience the AI cannot reach could be allowed again, with the hold as the second line.
