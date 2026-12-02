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

- **Worker.** One isolated Worker, `maude-agent-b0-spike`, on the production account, approved by Michal. Files: `spikes/agent-sidecar/cf/` (`worker.mjs`, `wrangler.toml`, `bridge.mjs`, `Dockerfile`).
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

## Live check (2026-12-02)

**Setup.** Three isolated Workers on the production account, approved by Michal ("Yes, isolated"): no routes, no custom domain, no binding outside `maude-e2e-spike-*`, `max_instances = 1`, every public path behind a random bearer in a gitignored file. Harness and raw results: `spikes/agent-live/` on the local branch `worktree-agent-a5091143a49c57ef6` (commit `ad80c5443`), kept out of `main` because it names the account and the farm host.

- **`maude-e2e-spike-agent`**: the REAL `apps/agent/worker.mjs` (wrangler `main` points at it; `@cloudflare/containers` 0.3.7 pinned by alias). Only `AgentClaude` has a container: `maude-e2e-spike-agent-claude:live-1`, the real `infra/agent/Dockerfile` with `PROVIDER=claude` and the real compiled agent entry (1.02 GB, amd64, built on the farm). `AI_KEY_HANDOUT` + `AGENT_USAGE` → the stub, `CELLS` → the stand-in cell, `CELL_ZONE = spike-cells.invalid`.
- **`maude-e2e-spike-keys`**: a stub `AiKeyHandout` (redeem → `sk-ant-api03-DUMMY-…` for a well-formed spike ticket, once; `keyStatus` → `active`) and `AgentUsage` (records each `sessionStop`). Never the control plane, never a real key.
- **`maude-e2e-spike-cell`**: a stand-in cells Worker whose container (one Bun script) plays the relay's upstream leg exactly as `agent-relay/relay.ts` does (`fetch` + `new WebSocket(url, { headers })` to `http://agent.internal`), with the REAL `apps/cells/agent-outbound.mjs` as its `agent.internal` outbound handler (`x-maude-project` from `agentIdentity()`), and serves a one-file fake project on the cell routes the checkout and writeback call. Internet is left at the library default, as for real cells.
- **Public surface** (`results/auth.json`): cell and keys answer 401 without or with a wrong bearer; the agent Worker answers **404 to every public request, the right bearer included** (the real router's `agent.internal` + `AGENT_BINDING_SECRET` check).
- Images were built on the farm (`farm run`, then `docker build` with `DOCKER_HOST=ssh://…`) and pushed from the farm daemon with `wrangler containers push` (no local Docker needed).

| # | What | Result |
| --- | --- | --- |
| 1 | **WebSocket through `agent.internal`** (the open question): cell container → cells-side outbound (`agent-outbound.mjs`) → `AGENT` service binding → apps/agent router → session DO → container `/acp` | **PASS.** The upgrade returns 101 in 110–150 ms after `start`; the sidecar's `hello` arrives at once. Frames flow both ways: relay → sidecar `sync`, `prompt`, `attach`; sidecar → relay `hello`, `checkout`, `attached`, `commands`, `caps`. `x-maude-relay` reaches the sidecar (it paired: `/health` → `paired:true`). |
| 2 | **F8: one hour on that path** | **PASS: 62.5 min, no cut on any hop.** One relay socket from the cell container held open from 06:58:45 to 08:01:17 UTC and closed only by our `stop` (1000 `session ended`, AgentUsage `stopped`, 7 turns). Traffic: a person `prompt` + `attach` every 8 min (the longest silent stretch, ~8 min with only WebSocket control frames, never dropped the socket — so the sidecar's Bun `idleTimeout: 120` is satisfied by pings across the hops), 6 token refreshes (all 200). At minute 62 an `attach` still came back `attached` (both directions). The B0 ~5–6 min cut applies to one HTTP stream, not to this WebSocket. The driver on the laptop lost its network once at ~24 min and was resumed against the same session (`F8_SID`); the socket lives in the cell container and never noticed. (`results/f8-62.json`, `f8-console*.log`) |
| 3 | **Idle stop** (WS open, an `attach` frame every minute, `/health` every 3 min, a token refresh every 4 min, NO prompt) | **PASS.** The session ended **10.03 min** after start, reason `idle` (AgentUsage record: `idle`, 0 turns); the WS closed 1000 `session ended`. Agent-side traffic did not keep it alive. (`results/idle.json`) |
| 4 | **End-to-end chat on the dummy key** | **PASS.** Ticket → `redeem` (stub, once) → container start (21.5 s, first start after the deploy: rollout) → WS + `hello` → checkout `ready` (1 file, 1.8 s) → `sync` → writeback `POST /api/agent/reads` reached the cell → prompt → the gate forwarded to `api.anthropic.com` with the dummy key → 401 → **session ended `key-rejected` 9 s after the prompt**, WS closed 1000, `/health` → 410 `session-ended`, AgentUsage record `{reason:'key-rejected', turns:1, tokensEst:26293}`. **The cell leg:** bootstrap, provenance, files, `_project-file`, project-config and the writeback all arrived at the stand-in cell through `cell.internal` → gate → `CELLS` with `Authorization: Bearer <the session's current agent token>` (6 of 6 `match`). (`results/e2e.json`) |
| 5 | **Container env** (probe image) | **PASS.** The agent process (uid 10001) sees only `ANTHROPIC_API_KEY` (= `maude-gate-placeholder`), `HOME, LANG, PATH, PWD`, the four `MAUDE_AGENT_*`, `MAUDE_NO_EGRESS` and the three image pointers `MAUDE_ACP_ADAPTER_ENTRY, MAUDE_ACP_RUNTIME, MAUDE_CLAUDE_BIN`. The container start env (`/proc/1/environ`) is the Worker's allow-list + the 8 platform `CLOUDFLARE_*` ids + the base image's `NODE_VERSION, YARN_VERSION, HOME, PATH`. No value in either looks like a key, an agent token or a ticket (`sk-`, `mxa1.`, `mat_`). (`results/probe.json`) |
| 6 | **Egress from the real sidecar image** (probe image) | **12 of 12 outside targets blocked** from the real image (rebuilt from node/getent/socat; the image has no curl/dig/nc): `https`/`http://example.com`, `https`/`http://1.1.1.1`, node raw TCP and `socat` to 1.1.1.1:443, UDP DNS @1.1.1.1, `getent hosts example.com`, `dns.lookup(api.anthropic.com)`, direct `https://api.anthropic.com`, `http://unlisted.internal` — timeouts of 10–19 s, never a reply. **Caveat:** the probe ran in the first ~30 s after container start, and in that window the INTERCEPTED hosts timed out too (`openai.internal`, and even `cell.internal/api/files`, `UND_ERR_CONNECT_TIMEOUT` at 10 s); the probe's own report POST to `cell.internal` succeeded seconds later with the token added (`match`). So the outbound interception is not live for the first seconds of a container's life, which is the same window as the checkout race below. The provider leg through the gate is proven by row 4 (401 on the dummy key). The first probe attempt during the image rollout landed on a pre-warmed old-image instance and reported nothing; the second answered `container-unavailable` after 11.7 s (the single instance was still being released); the third ran. (`results/probe*.json`) |
| 7 | **Cold start** of the real image, `POST /sessions/start` (redeem + container start + port) and to the first `hello`, measured in the cell container | **18 runs. Start p50 6.99 s, p95 7.65 s, max 7.65 s; to `hello` p50 7.61 s, p95 8.54 s.** Two runs hit an instance the rollout had pre-warmed (1.4 s). Tighter than B0's spike image (p50 7.2 s, p95 15.3 s) on the same `standard-1`. (`results/cold.json`, `results/cold-race-6.json`) |

**Product bug found: the checkout races the session going `active` (9 of 18 starts lost it).**

- **What happens.** The sidecar starts its checkout at boot (`apps/studio/agent-mode/session.ts:128`, `hydrateCheckout` runs inside `createAgentSession`, which `agent-mode.ts:187` calls BEFORE `startRelayChannel` opens port 8080). The first `cell.internal` request can therefore reach the session object while `start()` is still awaiting `startAndWaitForPorts`. `egress()` (`apps/agent/session-core.mjs:606`) runs `#liveCheck()`, which answers `not-active` for phase `starting` (`session-core.mjs:575`), so the gate refuses the bootstrap read. The checkout fails once and never retries, and its `checkout: failed` frame is emitted while no relay is attached, so it is dropped (only the next `hello` carries it). Every later prompt is then refused with `checkout-failed`.
- **Evidence.** In 9 of 18 starts no cell request ever reached the cell and no `checkout` frame arrived within 20 s; the agent Worker's tail shows the `egress` RPC for `GET /api/projects/current/v1/bootstrap` landing 60 ms before the session's `start ok` (`results/tail-agent-race.jsonl`, 06:45:09.290 vs 06:45:09.357). In the other 9 the first read arrived ~0.8 s after `start ok` and the checkout filled in 1.8 s.
- The interception gap (row 6 caveat) suggests a refused-or-hung first request either way: the tail shows the early `egress` RPC ending `canceled`, not answered.
- **Proposed fix (Worker side, the root):** in `session-core.mjs` `egress()`, when the phase is `starting` and the ticket is already redeemed, await the start's settlement (a promise set in `start()`, bounded by the start backoff) before `#liveCheck()`, instead of refusing. **Second layer (sidecar):** retry the checkout's first read on a gate refusal (`x-maude-gate: refused`) with a short backoff, or start the checkout on the relay's first `attach`. Test: a core test where `egress` is called while `startAndWait` is pending must resolve after the start, not `not-active`.

**What else this changes.**

- **WebSocket relay: proven through every hop the product uses**, so Task 2.4 is no longer gated on it.
- The 5–6 min HTTP stream cut from B0 does not apply to the WebSocket relay (F8 row).
- Cold start is ~7.6 s to `hello`; "starting the agent…" from the first message still fits.
- **Observed, not a bug:** the Worker's tap counts a `prompt` frame the sidecar ignores (empty `text`) as the person's prompt and starts a turn clock; an `attach` (the sidecar answers `attached running:false`) ends it. The real relay never sends an empty prompt; F8 used exactly this to keep the idle clock honest without spending the dummy key.

**Cleanup** (`results/cleanup.log`): `wrangler delete` of the three Workers (each warned that its container application keeps running and billing after the Worker is gone), then `wrangler containers delete` of both leftover applications, then `wrangler containers images delete` of all three tags (`…-agent-claude:live-1`, `…:live-1-probe`, `…-cell:live-1`). Verified: `containers list` and `images list` show 0 `maude-e2e-spike` entries (only `maude-render-mauderender` and `maude-cells-maudecellb` remain, untouched); the three workers.dev URLs answer 404; the farm has 0 `maude-e2e-spike` images and its mirror is removed (`farm clean`); nothing was ever built or loaded on the local Docker (not running); local secret files deleted.

**Lesson for the cleanup recipe:** `wrangler delete <worker>` does NOT delete the Worker's container applications; they must be deleted by id afterwards.

**Follow-up tasks (from the live check; each fits one `flow:worker`).**

| # | Task | Files owned | Done when |
| --- | --- | --- | --- |
| L1 | Egress during `starting`: `egress()` awaits the start's settlement (bounded) once the ticket is redeemed, instead of refusing `not-active` | `apps/agent/session-core.mjs`, `apps/agent/test/session-core.test.mjs` | a fail-first test: `egress` called while `startAndWait` is pending resolves through the gate after the start, never `not-active`; the existing start/stop/kill tests stay green |
| L2 | The sidecar checkout survives a refused or hung first read: retry `bootstrap` on a gate refusal / connect timeout with backoff (bounded ~60 s), and re-send `checkout` on the relay's first attach | `apps/studio/agent-mode/session.ts`, `apps/studio/agent-mode/checkout.ts` (+ tests) | a fail-first test where the first `bootstrap` answers 403 `x-maude-gate: refused` and the second 200 ends `ready`; a checkout that failed before any relay attached is visible in the first frames after attach |
| L3 | Cleanup recipe: `wrangler delete` leaves container applications behind; the runbooks / spike cleanup scripts delete applications by id after the Worker | `.ai/release-guide.md` (if it deletes Workers) or the next spike's `cleanup.sh` | the recipe names `wrangler containers delete <id>` after `wrangler delete` |
| L4 | Re-run the egress matrix after the interception is live (wait for a 200 from `cell.internal` first), to separate "blocked" from "interception not ready yet" for the intercepted hosts | a spike like `spikes/agent-live/probe/` | `openai.internal` answers a gate refusal (403 `x-maude-gate`), external targets still time out |
