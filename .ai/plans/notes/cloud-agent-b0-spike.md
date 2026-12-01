# B0 spike — agent sidecar next to a cloud cell, on the person's own API key

- **Plan:** `.ai/plans/feature-cloud-cell-agent-byok.md`, Task B0. **DDR:** DDR-253 (Accepted, conditional on B0 + S1).
- **Date:** 2026-12-01. **Scope:** the LOCAL half. The owner decided local first, Cloudflare later, so every Cloudflare leg below is **PENDING-CLOUDFLARE**, not done.
- **Prototype:** `spikes/agent-sidecar/` (spike-only; raw outputs in `results/` and `results-fill/`).
- **Where it ran:** the StudyFi farm box (`figga`), **native x86_64 / amd64, not emulated**. Every agent container ran with the `standard-1` shape (`--cpus 0.5 --memory 4g`). The host was busy (load average about 19 on 12 cores), so the timings are, if anything, pessimistic. No real API key, HOME, config or keychain was used anywhere. The model was a loopback scripted Anthropic Messages API (`fake-anthropic.mjs`), and every key was a dummy.

## Verdict

**GO to S1, conditional.** No stop condition fires locally. All three need the Cloudflare half before Part 2 ships.

| Stop condition | Local result | Verdict |
| --- | --- | --- |
| Egress can't be enforced at the network layer | 12/12 red/green checks as wanted, run from the agent's own tool shell | **GO (local)** · **PENDING-CLOUDFLARE** (`enableInternet:false` + intercepted internal hosts) |
| Cold start > 20 s p95 | Claude 1.17 s p95 · Codex 1.34 s · Gemini 5.75 s (container start → first ACP `initialize`) | **GO (local)** · **PENDING-CLOUDFLARE** (VM boot + image pull are not in this number) |
| RSS of one session > 2.5 GiB | 368 MiB peak (summed process RSS), 233 MiB peak (cgroup) | **GO (local)** · **PENDING** (a long real-provider session needs a key) |

**Two findings change the plan before Part 1** (both are in Decisions below):

1. **Keep the key out of the container: the egress gate adds it.** `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` only works when bubblewrap can create user namespaces and mount `/proc`. A default Docker container refuses both (measured). Without the scrub, the agent's tool shell reads the key straight from `/proc/1/environ` (measured with a placeholder).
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
| F2 | **B0 Cloudflare half** on a throwaway account | `spikes/agent-sidecar/cf/*` | GO/NO-GO for: two containers vs `apps/agent` + binding; `enableInternet:false` + internal hosts; this egress matrix inside; cold start incl. VM + pull, p50/p95 over ≥10 runs; SSE through the Worker hop; stopped = $0 |
| F3 | Pure gate module: allow-list + header injection + refusal log, unit-tested; shared by the Cloudflare outbound handler and a local harness | `apps/agent/gate.mjs` (+ test) | red/green table above as `node --test` cases |
| F4 | Production image `infra/agent/` from the spike: frozen lockfile, Claude only, no curl/dig/nc, allow-list entrypoint | `infra/agent/*`, `scripts/check-agent-image.sh` | image ≤ 800 MB; entrypoint refusal cases as a test; `check-cloud-binary.sh` unchanged and green |
| F5 | Agent checkout read path: a bulk pack route, or a per-agent-token read ceiling | `apps/hub/src/*` (one new route) + test | a 4,000-file / 280 MiB fill in < 15 s locally with zero 429s |
| F6 | Design note: the agent's canvas write door (doc plane vs studio source route under the agent token) | `.ai/plans/notes/cloud-agent-canvas-write.md` | door chosen; CAS + role re-check per write specified |
| F7 | Real-provider measurement (owner's key, never in the repo): time to first token, 1-hour session RSS | `spikes/agent-sidecar/results/` | numbers in this note; RSS < 2.5 GiB |

## Open questions (recommended default first)

- **Does Cloudflare allow user namespaces inside a container?** Default: don't depend on it. Gate-held credentials make the scrub defence in depth, so ship with `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=0`, and the entrypoint refuses that only when a real key is present.
- **Is the agent token a scoped member token or a new class?** Default: a new class (Part 1 Task), held only at the gate. The cell re-checks the role on every write (already true for the file door: viewer → 403).
- **Does the sidecar's disk survive sleep?** Default: assume no. Refill on wake (3 s for 940 files) once F5 lands.
- **Gemini's 5 s start:** acceptable for Phase 3, not investigated further.
