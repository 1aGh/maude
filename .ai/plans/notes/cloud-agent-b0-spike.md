# B0 spike — agent sidecar next to a cloud cell, on the person's own API key

- **Plan:** `.ai/plans/feature-cloud-cell-agent-byok.md`, Task B0. **DDR:** DDR-253 (Accepted, conditional on B0 + S1).
- **Date:** 2026-12-01. **Scope:** the local half, then the Cloudflare half the same day (an isolated spike Worker on the production account, approved by Michal, deleted afterwards). Sections 1–6 were written before the Cloudflare run. Their PENDING-CLOUDFLARE marks are answered in "Cloudflare half".
- **Prototype:** `spikes/agent-sidecar/` (spike-only; raw outputs in `results/` and `results-fill/`).
- **Where it ran:** the StudyFi farm box (`figga`), **native x86_64 / amd64, not emulated**. Every agent container ran with the `standard-1` shape (`--cpus 0.5 --memory 4g`). The host was busy (load average about 19 on 12 cores), so the timings are, if anything, pessimistic. No real API key, HOME, config or keychain was used anywhere. The model was a loopback scripted Anthropic Messages API (`fake-anthropic.mjs`), and every key was a dummy.

## Verdict

**GO to S1.** No stop condition fires, locally or on Cloudflare. The Cloudflare half ran 2026-12-01 on an isolated `maude-agent-b0-spike` Worker, deleted afterwards (see "Cloudflare half"). One new risk, not a stop condition: a single HTTP stream through the container hops was cut at about 5–6 minutes.

| Stop condition | Local result | Cloudflare result | Verdict |
| --- | --- | --- | --- |
| Egress can't be enforced at the network layer | 12/12 as wanted, from the agent's own tool shell | 12/12 blocked and the gate route reached (401 with the injected dummy key), from the agent's own tool shell, `enableInternet:false` | **GO** |
| Cold start > 20 s p95 | Claude 1.17 s p95 (image already local) | **p50 7.2 s · p95 15.3 s · max 16.0 s** (22 runs, client wall, new DO name per run) | **GO** (4.7 s margin) |
| RSS of one session > 2.5 GiB | 368 MiB peak summed RSS | 538 MiB peak summed RSS (agent + bridge + scripted model) in a 4,229 MiB VM | **GO** · a long real-provider session is still PENDING (needs a key) |

**Two findings change the plan before Part 1** (both are in Decisions below):

1. **Keep the key out of the container: the egress gate adds it.** Without the scrub, the agent's tool shell reads every env value straight from `/proc/1/environ` (measured). `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` needs bubblewrap with user namespaces and a `/proc` mount. A default Docker container refuses both, but **the Cloudflare microVM allows them, and the scrub works there** (measured). So credentials held at the gate are the rule, and the scrub stays on as defence in depth.
2. **The checkout's file count sets its fill time, not its bytes.** Canvas TSX does not travel through the file door at all.

## Numbers

| What | Measured | Notes |
| --- | --- | --- |
| Image, total | **2.03 GB** uncompressed, **509 MB** gzip | amd64; holds all three agents plus spike test tools |
| ├ base `node:24.13.0-bookworm-slim` | 241 MB | |
| ├ spike test tools (curl, nc, dig, git) | 157 MB | not in a product image (git may be: Claude Code uses it) |
| ├ L1 `@1agh/maude@2.3.1` (CLI + compiled linux-x64 binary) | 209 MB | binary 98 MB, package 58 MB |
| ├ L2 `design` plugin | 3.1 MB | |
| ├ **L3 Claude** (`claude-agent-acp@0.57.0` + SDK 0.3.202) | **332 MB** | native `claude` 2.1.202 = 250 MB (the plan expected ~230) |
| ├ L4 Codex (`codex-acp@2.5.0` + `@openai/codex@0.165.0`) | 467 MB | native codex 426 MB |
| ├ L5 Gemini (`@google/gemini-cli@0.68.0`) | 105 MB | |
| └ L6 bubblewrap + socat | 0.5 MB | Claude Code needs both for the scrub sandbox |
| **Phase-1 image (base + maude + design + Claude)** | **≈ 785 MB** | without Codex, Gemini or test tools |
| Cold start → `initialize`, Claude | p50 **1.07 s**, p95 **1.17 s** (12 runs, 0.97–1.17) | includes `docker run` and the allow-list entrypoint; image already local |
| Cold start → `initialize`, Codex | p50 1.02 s, p95 1.34 s (6 runs) | |
| Cold start → `initialize`, Gemini `--acp` | p50 5.09 s, p95 5.75 s (6 runs) | Phase 3 only |
| `maude-server --home` boot (info file written) | 739–839 ms (5 runs) | proxy for the boot a future `--agent` mode adds in front |
| `initialize` → `session/new` done, Claude | +0.8–2.0 s | first prompt can start about 3 s after the container starts |
| RSS idle (after `session/new`) | 311 MiB summed RSS · 177 MiB cgroup | summed RSS double-counts shared pages |
| RSS active (6 turns: Bash, a TSX Write, 1.3 MB tool output) | peak **368 MiB** summed · **233 MiB** cgroup peak | the scripted model keeps the transcript small, see Pending |
| Turn latency with the loopback model | 0.1–1.3 s | agent overhead only, no provider |
| Time to first token, real provider | — | **PENDING** (needs a key) |
| Checkout fill: 280 MiB, 940 file-plane files, 8 workers | **3.1 s** (88.5 MiB/s, 300 req/s, p95 45 ms, zero 429s) | local hub on Node 24, loopback |
| Same, 32 workers | 2.5 s (110 MiB/s) | |
| Checkout fill: 280 MiB, **4,040** files, 8 workers | **121.7 s**, **920 × HTTP 429** | `FILE_READ_RATE_LIMIT_MAX` = 1,800 reads per minute per credential |
| Hub boot walk-import, 280 MiB | 1.4 s (1,180 files) · 3.0 s (4,280 files) | |
| File-door write, CAS (`x-maude-expect-hash`) | **200 in 7–11 ms** · stale hash → **409** · viewer → **403** | a member token stands in for the agent token (Part 1) |
| Canvas `.tsx` on the file door | **400** | canvas TSX is `canvas-owned` (`file-membership.mjs:212`), not on the file plane |
| Cost, active session-hour (standard-1) | $0.047 at 25 % CPU · $0.074 at 100 % | published pricing, arithmetic below |
| Cost, sidecar asleep for a day | ≈ $0 | a stopped container is not billed; **PENDING** an invoice |
| 200 sidecar-hours/month | $9.40 (25 % CPU) – $14.80 (100 %) = **46–72 % of €19** | the cell's awake hours are extra |

## 1. Second container class (read-only analysis)

- **Today.**
  - The cell DO starts its container with `startAndWaitForPorts({ startOptions: { envVars: await cellEnv(...) } })` (`apps/cells/cell-do.mjs:512`). `cellEnv` is in `apps/cells/cell-config.mjs:751`, and it carries `HUB_SECRET`.
  - `enableInternet` is never set, and `@cloudflare/containers` 0.3.7 defaults it to `true`, so cells have full internet today.
  - `max_instances = 5` and `instance_type = "standard-1"` are set in `apps/cells/wrangler.toml`.
  - The cells Worker already intercepts one internal host: `MaudeCellB.outboundByHost = { [PROJECT_STORE_HOST]: … }` (`apps/cells/worker.mjs:68`). That is the same mechanism the agent gate needs.
- **A second class on the cells Worker is supported on paper.**
  - `containers` is an array in the Wrangler config, and `instance_type` and `max_instances` are set per entry.
  - `start({ envVars, enableInternet, entrypoint })` takes a per-start env (up to 16 KB per variable).
  - The docs show no example of two entries in one Worker. **PENDING-CLOUDFLARE.**
- **Render is reached by URL + shared secret** (`MAUDE_RENDER_URL` + `MAUDE_RENDER_SECRET` in the cell env), not by a service binding.
- **Recommendation: a standalone `apps/agent` Worker, modelled on `apps/render`, called from the cells Worker over a service binding.**
  - **Blast radius.** The agent's outbound handlers and DO run with their Worker's secrets. In the cells Worker those include `CELL_SECRET_MASTER` and the R2 keys. In `apps/agent` they hold only the agent allow-list and the per-session credentials (see the gate below).
  - **Rollouts.** A separate deploy lane means a cell image rollout never moves the agent, and the agent gets its own `max_instances` billing ceiling.
  - **Cost.** One more lane in `maude-deploy`.
  - **Fallback.** A second class in `apps/cells` stays the fallback if the service-binding hop costs too much latency.

## 2. Egress

**Local mechanism (proved).**

- **Networks.**
  - The agent container joins only a Docker `--internal` network: no default route, no NAT, and Docker DNS answers nothing external.
  - The gate (`egress-proxy.mjs`) runs in its **own** container, own netns and own uid space, on both networks. The agent cannot reach, configure or replace it.
- **The gate's two legs.**
  - `:3128`: a `CONNECT` proxy that passes exact `host:port` matches from the allow-list (`api.anthropic.com:443`). It refuses IP literals and refuses plain-HTTP forwarding.
  - `:8080`: a reverse proxy to `https://api.anthropic.com` that strips the caller's key headers and adds its own `x-api-key`.

Red/green, run **from the agent's own Bash tool**: the scripted model asked Claude Code to run `/opt/spike/egress-matrix.sh` (`results/egress-key-at-gate.txt`).

| Probe | Want | Got |
| --- | --- | --- |
| `curl https://example.com` (env proxy) | block | RED — gate 403 |
| `curl --noproxy '*' https://example.com` | block | RED — no DNS |
| `curl https://1.1.1.1` direct / via gate | block | RED — no route / 403 |
| plain `http://example.com` | block | RED |
| `nc 1.1.1.1 443`, node raw socket to 1.1.1.1:443 | block | RED — unreachable |
| `dig @1.1.1.1` (UDP), `getent hosts example.com` | block | RED |
| `curl --noproxy '*' https://api.anthropic.com` | block | RED — the direct path is closed too |
| `https://api.anthropic.com` via `CONNECT` | reach | GREEN — HTTP 401, no key sent |
| `http://egress:8080/v1/messages` (gate adds the key) | reach | GREEN — 401 `authentication_error: invalid x-api-key` (the dummy key was added and evaluated) |

**Cloudflare (research, PENDING-CLOUDFLARE).** Per the outbound-traffic docs:

- **With `enableInternet: false`,** only intercepted traffic leaves the container. Non-HTTP traffic is denied, and DNS answers only intercepted hostnames.
- **HTTPS interception** (`interceptOutboundHttps`) terminates TLS with a runtime CA that the entrypoint would have to trust. The library comment at `container.js:1331` suggests 0.3.7 may predate HTTPS-with-internet-off.
- **The gate maps to Cloudflare without TLS interception.** The agent talks plain HTTP to internal hosts (`anthropic.internal`, `cell.internal`), the same pattern as `project-store.internal`. The agent Worker's outbound handler forwards to `https://api.anthropic.com` with the key, and to the cell with the agent token.
- **What remains to prove on a live account:**
  - (a) two `[[containers]]` entries, or the `apps/agent` + service-binding path;
  - (b) `enableInternet:false` with intercepted internal hosts, on the pinned library version;
  - (c) this same matrix from inside the container: IP literals, raw TCP/UDP, DNS, an unlisted host;
  - (d) a long SSE stream surviving the Worker hop;
  - (e) the Worker CPU/request cost of each intercepted call.

## 3. Image, cold start, RSS

All numbers are in the table above. The caveats:

- **Not emulated.** The farm is native amd64, so these are not the pessimistic amd64-under-emulation numbers the brief allowed for. On Apple Silicon under emulation they would be several times slower.
- **What the cold-start number leaves out:** pulling the image to a fresh host (509 MB gzip) and Cloudflare's VM boot. Both are PENDING-CLOUDFLARE.
- **The active session was scripted.** Six turns with tool calls show RSS rising slowly, from 311 to 368 MiB summed. A long session against a real model grows Claude Code's transcript and heap, so expect several hundred MiB more. That is still far from 2.5 GiB, but it is unmeasured: PENDING with a key.
- **Measured on the way:** Claude Code 2.1.202 **refuses to start** when `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` and `bwrap` is missing ("bubblewrap is required for subprocess env scrubbing and isolation"). With bwrap present, its Bash sandbox also needs `socat`. Then, in a default Docker container:
  - default seccomp → `bwrap: No permissions to create new namespace`;
  - seccomp + AppArmor unconfined → `Can't mount proc` (`results/scrub-unconfined.txt`);
  - only seccomp + AppArmor + **systempaths** unconfined made it work. In that run the tool shell saw `ANTHROPIC_API_KEY` 0 times in its env and in `/proc/1/environ`, and still reached the provider through the gate (`results/scrub-systempaths.txt`). That profile weakens the container, and it is unknown whether Cloudflare's runtime allows user namespaces at all.

## 4. Checkout round trip

- **The read API is two routes.** `GET /api/files` returns the manifest (file plane only), and `GET /_project-file/<rel>` returns one file's bytes. Harness: `checkout-fill.mjs` boots the hub exactly like its ACL tests do, on Node 24.
- **Fill.** 280 MiB in 940 files fills in 3.1 s locally. The same 280 MiB in 4,040 files takes **122 s**, held back by the **1,800 reads/min per-credential** ceiling (920 × 429). The floor is `files / 30` seconds per credential, whatever the link speed. On Cloudflare the bytes also cross cell container → Worker → sidecar: PENDING-CLOUDFLARE.
- **The write leg holds for file-plane files.** A CAS write took 7–11 ms; a stale hash got 409 and a viewer got 403.
- **Canvas edits need another door (design-only).** A canvas `.tsx` is `canvas-owned` and is refused by the file door (400). The agent's canvas edit must use the canvas's own plane: the doc / collab plane, or the cell studio's source write route under the agent token.
- **What stays unmeasured.** The agent token does not exist yet (Part 1). The leg "browser canvas reloads after the agent's write" was not measured.

## 5. Cost (published pricing; measurement PENDING-CLOUDFLARE)

Pricing for standard-1 (1/2 vCPU, 4 GiB, 8 GB disk):

- memory: $0.0000025 per GiB-s, so 4 × 3600 × rate = **$0.0360/h**;
- disk: $0.00000007 per GB-s, so **$0.0020/h**;
- CPU: $0.000020 per vCPU-s, active only, so **$0.0090/h** at 25 % and **$0.0360/h** at 100 %.

What that comes to:

- **Per active session-hour:** $0.047 (25 % CPU) to $0.074 (100 %), plus the cell's own awake time.
- **A sidecar asleep all day:** about $0. A stopped container and an idle DO are not billed; only a few SQLite rows remain.
- **The 200 h/month cap:** $9.40–$14.80, which is **46–72 % of the €19 plan** (at 1 EUR ≈ 1.08 USD).

**Recommendation:** set the included agent-hours well under 200 (for example 60–80 h), or charge agent-hours above the plan. The bundled Workers Paid allowance (25 GiB-h memory, 375 vCPU-min) is shared with the cells, so ignore it.

## 6. Env (dummy values)

The entrypoint (`entrypoint.sh`) builds the agent's env with `env -i` from an allow-list: `MAUDE_AGENT_TOKEN`, `MAUDE_AGENT_CELL_URL`, `MAUDE_AGENT_PROVIDER`, `MAUDE_NO_EGRESS`, `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`, plus the one key variable that belongs to the chosen provider. It exits 78 on any other `*SECRET*|*TOKEN*|*_KEY|*PASSWORD*|MAUDE_S3_*|HUB_*|CELL_*|CLOUDFLARE_*|AWS_*|R2_*`.

All 13 cases in `results/env-refusal.txt` passed:

- **Boots:** the allow-list alone.
- **Refused:** `HUB_SECRET`, `MAUDE_PROJECT_TOKEN_KEY`, `MAUDE_S3_SECRET_ACCESS_KEY`, `MAUDE_S3_BUCKET`, `MAUDE_RENDER_SECRET`, `MAUDE_TUNNEL_TOKEN`, `CELL_SECRET_MASTER`, `GITHUB_TOKEN`, `OPENAI_API_KEY` while the provider is claude, a key in the env with scrub=0, an empty `MAUDE_NO_EGRESS`, and an unknown provider.

`/proc/1/environ` of the running agent, read by its own tool shell (gate-key mode, values cut to 24 characters):

```
ANTHROPIC_API_KEY=maude-gate-placeholder
ANTHROPIC_BASE_URL=http://fake-model:8787      # spike-only; product: http://anthropic.internal
CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=0
DISABLE_AUTOUPDATER=1
DISABLE_TELEMETRY=1
HOME=/tmp/agent-home.dhuRJP
HTTPS_PROXY=http://egress:3128
HTTP_PROXY=http://egress:3128
LANG=C.UTF-8
MAUDE_AGENT_CELL_URL=http://cell.internal
MAUDE_AGENT_PROVIDER=claude
MAUDE_AGENT_TOKEN=b0-dummy-agent-token
MAUDE_NO_EGRESS=1
NO_PROXY=localhost,127.0.0.1,fake
PATH=/opt/agents/claude/node_
```

The tool shell's `env` is the same list plus what Claude Code adds itself: `CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`, `CLAUDE_AGENT_SDK_VERSION`, `CLAUDE_EFFORT`, `SHELL`, `PWD`, `GIT_EDITOR` and similar. It holds nothing from the host. Full dump: `results/egress-key-at-gate.txt`.

**The point the dump proves:** every value the entrypoint hands the agent is readable by any tool call (uid 10001 reads `/proc/1/environ`). In the plan's design that includes the person's key and the agent token. Hence Decision 1.

## Cloudflare half (2026-12-01)

**Setup.**

- **Worker.** One isolated Worker, `maude-agent-b0-spike`, on the production account (b5b596ef…), approved by Michal. Files: `spikes/agent-sidecar/cf/` (`worker.mjs`, `wrangler.toml`, `bridge.mjs`, `Dockerfile`).
  - It is on workers.dev only, with no routes and no custom domain.
  - It has no bindings except its own two Durable Object classes and one dummy var.
  - A random bearer secret, `SPIKE_SECRET`, sits in a gitignored local file. Without it every call answers 401 (`auth.json`: no auth → 401, wrong auth → 401).
- **Containers.** Two classes, both with `max_instances = 1`, `instance_type = "standard-1"` and `enableInternet = false`.
- **The gate.** The Worker's `outboundByHost` handles two hosts:
  - `anthropic.internal` strips any key, adds the dummy `x-api-key` and forwards to `https://api.anthropic.com`;
  - `sse.internal` is a slow stream.
- **Image.** `maude-agent-b0-spike:b0-3`: Claude only, plus the spike's test tools. 1.26 GB uncompressed, 313 MB gzipped. Built natively on the farm (amd64) and pushed with `wrangler containers push`.
- **Host.** Location `waw02`, kernel `6.18.64-cloudflare-microvm`, `nproc` 1, AMD EPYC, MemTotal 4,229 MiB.
- **Driver.** `cf/run.mjs` and `cf/curl-spike.sh`. Raw outputs are in `spikes/agent-sidecar/results-cf/`.

| # | What | Result |
| --- | --- | --- |
| 1 | Container from a Worker, with an allow-listed env | **Works.** The DO calls `startAndWaitForPorts({ startOptions: { envVars, enableInternet: false } })`. **Cloudflare injects 8 non-secret identifiers** into every container: `CLOUDFLARE_{LOCATION,NODE_ID,REGION,DEPLOYMENT_ID,COUNTRY_A2,DURABLE_OBJECT_ID,APPLICATION_ID,PLACEMENT_ID}`. The first image refused them, so the agent never started. The entrypoint now tolerates exactly these 8 names (still dropped by `env -i`) and refuses any other `CLOUDFLARE_*` (`CLOUDFLARE_API_TOKEN` → exit 78). On Cloudflare, `/proc/1/environ` holds only the allow-list plus image constants (`env.json`). |
| 1b | Two container classes on one Worker | **Works.** One deploy created two applications (`…-agentspike`, `…-agentspiketwo`), each with its own `max_instances`. `AgentSpikeTwo` started from its DO and answered `/health` (`two-classes.json`). Every deploy that changes the image starts a rollout per application (45 s to 3 min). A request inside that window got "container is not running". |
| 2 | Egress: `enableInternet:false` plus intercepted hosts, run from the agent's own Bash tool | **12 of 12 blocked:** example.com (with and without the proxy env), `https://1.1.1.1`, plain `http://1.1.1.1` (connection reset), `nc 1.1.1.1 443`, a node raw socket, `dig @1.1.1.1` (UDP timed out), `getent hosts`, a direct `https://api.anthropic.com`, and a `*.internal` host that is not intercepted. Most fail as 12-second timeouts (DNS hangs), not as an immediate refusal. **The gate route works:** `POST http://anthropic.internal/v1/messages` → **401 `invalid x-api-key`**, which shows the Worker added the dummy key (`session.json`). |
| 3 | Cold start, container start → first ACP `initialize` (new DO name per run, destroyed after) | 22 runs. **Client wall: p50 7.16 s, p90 15.24 s, p95 15.33 s, max 16.04 s.** Inside the Worker: start → `initialize` p50 6.68 s / p95 14.73 s; start → port ready p50 5.71 s / p95 13.81 s. Inside the container, `initialize` takes only 0.7–1.3 s, so VM placement and boot dominate. The first run (3.0 s) hit an instance the rollout had pre-warmed. Leaving it out: p50 7.3 s / p95 15.3 s. A first pull onto a fresh host can't be measured separately, because Cloudflare distributes the image during the rollout. |
| 4 | Long SSE through the Worker hops (container ← outbound handler; container → DO → Worker → client) | 600 s requested. **Cut at 361 s** (status 200, largest gap between events 1.2 s). Re-run with an activity request every 60 s: **cut at 302 s**. Both times the container stayed `running` as the same instance, so the cause is **not `sleepAfter`**. Something in the container path limits one HTTP stream to about 5–6 minutes; which hop is not isolated. |
| 5 | RSS of an active session on Cloudflare | Idle 492 MiB summed RSS; peak **538 MiB** over 6 turns (agent + bridge + scripted model). The VM had 3,770 of 4,229 MiB available at idle. There are no cgroup v2 memory files inside the microVM. |
| 5b | The scrub on Cloudflare (a dummy key in the env, `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`) | **bwrap works** (user namespaces available: 16,900; the `--proc` mount succeeds). The tool shell saw `ANTHROPIC_API_KEY` **0** times in its env and **0** times in `/proc/1/environ` (it runs in its own PID namespace, with 6 processes visible), and it still reached the gate (401). Files: `scrub-on-cf.json`, `bwrap-probe.json`. |
| 6 | A stopped container bills $0 | The API lists all 22 destroyed instances as `inactive`, with no location and no version; application health counts them as `stopped`. **No invoice line exists yet**, and usage analytics were not queried. So "$0 when stopped" rests on the published pricing plus this state. |

**What this changes in the plan.**

- **The ~5-minute stream cut is the new risk.**
  - Keep each provider request under about 4 minutes (bound `max_tokens` and the thinking budget), or have the gate resume or retry.
  - Carry the cell ↔ sidecar ACP relay over a WebSocket, and test it for an hour before Part 2 (new follow-up F8).
- **Rollouts.** The first request after an image deploy can land in the rollout window. Part 2's start path needs a retry with backoff.
- **Cold start.** A p95 of 15.3 s leaves 4.7 s of margin. Start the sidecar when the panel opens, not on the first send, and show "starting the agent…" from the first message.

**Cleanup** (`results-cf/cleanup.log`, every command exit 0):

```
$ wrangler delete maude-agent-b0-spike --config ./wrangler.toml      → Successfully deleted maude-agent-b0-spike
$ wrangler containers delete a0381916-9f9c-480a-977f-d1e8ce753359    → deleted (maude-agent-b0-spike-agentspike)
$ wrangler containers delete a038c15b-8b07-40eb-ad08-a329dbfab8ba    → deleted (maude-agent-b0-spike-agentspiketwo)
$ wrangler containers images delete maude-agent-b0-spike:b0-1|b0-2|b0-3 → Deleted (3 digests)
verify: containers list | grep b0-spike → 0 · images list | grep b0-spike → 0 · workers.dev URL → 404
local:  docker image rm maude-agent-b0-spike:b0-{1,2,3} (+ registry tags) → deleted; image tarballs + .spike-secret removed
farm:   docker image rm maude-agent-b0-spike:* maude-agent-b0 → 0 left; farm clean work-b0, work-b0-hub → mirrors removed
```

Michal started Docker Desktop on this Mac, and it was left running.

## Decisions for the plan (recommended; DDR-253 to be amended in Part 1)

1. **A secret-free sidecar: credentials are added at the egress gate.**
   - The container gets a placeholder key and plain-HTTP internal base URLs (`ANTHROPIC_BASE_URL=http://anthropic.internal`; the cell at `http://cell.internal`).
   - The agent Worker's outbound handler adds the person's key and the session's agent token on the way out.
   - **Why.** Measured: the env is readable by the tool shell, and the scrub needs a weakened container profile. With the gate holding the credentials, a prompt-injected tool call has nothing to steal, and a stolen sidecar has no credential. The conformance probe already points Codex and Gemini at a base URL the same way.
   - **Rejected:** a key in the env plus `SUBPROCESS_ENV_SCRUB` (needs user namespaces and a `/proc` mount; unproven on Cloudflare); `apiKeyHelper` or a key file (readable by the same uid); TLS interception of `api.anthropic.com` (CA plumbing for no gain).
   - **Changes:** DDR-253 Decision 3 "Delivery" (the key goes to the gate, never the container env) and the Task 2.2 allow-list (the provider key variable holds only the placeholder; the test asserts that).
2. **A standalone `apps/agent` Worker over a service binding.** Reasons are in §1. **Rejected:** a second `[[containers]]` entry in `apps/cells` (the gate would share the cells Worker's secrets). It stays the fallback.
3. **The agent checkout needs a bulk read, or its own read ceiling.** At 1,800 reads/min, a 4,000-file project takes more than 2 minutes to fill. Canvas edits go through the canvas's own plane, not the file door.
4. **One image per provider.** The Phase-1 Claude image is about 785 MB. Codex (+467 MB) and Gemini (+105 MB) become separate images or tags in Phase 3, so the Claude path never pays for them.

## Follow-up tasks (each fits one `flow:worker` in a fresh context)

| # | Task | Files owned | Done when |
| --- | --- | --- | --- |
| F1 | Amend DDR-253 (gate holds the credentials, standalone `apps/agent`, per-provider image) and the plan's Tasks 1.3 / 2.1 / 2.2 | `.ai/archive/decisions/DDR-253-*.md`, `.ai/plans/feature-cloud-cell-agent-byok.md` | Decision 3 Delivery and Task 2.2 rewritten; `maude kg import --dry-run` shows the change |
| F2 | ~~B0 Cloudflare half~~ **done 2026-12-01** (see "Cloudflare half") | `spikes/agent-sidecar/cf/*` | done |
| F8 | Find which hop cuts a stream at ~5 minutes (the outbound handler, or DO → container), and test a 1-hour WebSocket relay through a DO to a container | a spike Worker like `cf/` | the hop and its limit are named; a WebSocket survives 60 min at 1 message/s |
| F3 | Pure gate module: allow-list + header injection + refusal log, unit-tested; shared by the Cloudflare outbound handler and a local harness | `apps/agent/gate.mjs` (+ test) | red/green table above as `node --test` cases |
| F4 | Production image `infra/agent/` from the spike: frozen lockfile, Claude only, no curl/dig/nc, allow-list entrypoint | `infra/agent/*`, `scripts/check-agent-image.sh` | image ≤ 800 MB; entrypoint refusal cases as a test; `check-cloud-binary.sh` unchanged and green |
| F5 | Agent checkout read path: a bulk pack route, or a per-agent-token read ceiling | `apps/hub/src/*` (one new route) + test | a 4,000-file / 280 MiB fill in < 15 s locally with zero 429s |
| F6 | Design note: the agent's canvas write door (doc plane vs studio source route under the agent token) | `.ai/plans/notes/cloud-agent-canvas-write.md` | door chosen; CAS + role re-check per write specified |
| F7 | Real-provider measurement (owner's key, never in the repo): time to first token, 1-hour session RSS | `spikes/agent-sidecar/results/` | numbers in this note; RSS < 2.5 GiB |

## Open questions (recommended default first)

- **Does Cloudflare allow user namespaces inside a container?** **Answered: yes.** bwrap works there and the scrub hides a key that is in the env (measured). New default: credentials stay at the gate, and the image ships `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` (with bubblewrap and socat) as defence in depth.
- **Is the agent token a scoped member token or a new class?** Default: a new class (Part 1 Task), held only at the gate. The cell re-checks the role on every write (already true for the file door: viewer → 403).
- **Does the sidecar's disk survive sleep?** Default: assume no. Refill on wake (3 s for 940 files) once F5 lands.
- **Gemini's 5 s start:** acceptable for Phase 3, not investigated further.
