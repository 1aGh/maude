# Local cloud agent (dev only)

Try the cloud-cell AI chat (plan `feature-cloud-cell-agent-byok`, DDR-253) end to end on a Mac: a local
cell serves the project in the browser, you start the AI, it edits a canvas, the canvas updates. Nothing
here ships: it is not in `package.json` `files`, not in an image, and it never talks to Cloudflare.

## What runs

| Production piece | Here | Code |
| --- | --- | --- |
| cell hub + studio child (the relay) | `scripts/dev/local-cell.mjs` | real |
| cells Worker `agent.internal` route | loopback front in `local-agent.mjs` | real `apps/cells/agent-outbound.mjs` |
| `apps/agent` Worker | Bun process | real `router.mjs`, `session-do.mjs` classes, `session-core.mjs`, `agent-index.mjs`, `egress-gate.mjs` |
| `@cloudflare/containers` + DO storage | Docker + in-memory maps | `local-agent/docker-container.mjs`, `workers-shim.mjs` |
| sidecar container | the real image, built locally from `infra/agent/Dockerfile` | real |
| control plane (tickets, key handout, usage) | fake, in memory | real `issueTicket` for the ticket format; `local-agent/control-plane.mjs` |
| the model | stub (default) or `api.anthropic.com` | `local-agent/stub-model.mjs` |

## Prerequisites

- Docker Desktop running. Node 24 for the hub (`export PATH=$HOME/.nvm/versions/node/v24.13.0/bin:$PATH`), Bun on PATH.
- The sidecar image, once (native arch, a few minutes):

  ```sh
  docker build -f infra/agent/Dockerfile --build-arg PROVIDER=claude -t maude-agent-claude:dev-local .
  ```

  On Apple silicon this builds `linux/arm64` (the Dockerfile supports it; production runs amd64).

## Start

```sh
node scripts/dev/local-cell.mjs --no-watch --agent          # or: MAUDE_LOCAL_AGENT=1 ~/maude-smoke/up.sh
```

1. Open `http://studio.cell.localhost:<port>` and sign in (`you@local.test` / `local-cell-password`).
2. Open the AI panel and press **Start** (it goes to the fake control plane), or open
   `http://127.0.0.1:<port+151>/agent/start` directly. Either lands you back with a single-use ticket in
   the URL fragment; click **Start** on the card.
3. Ask for a change to a canvas. With the stub model, any prompt edits the canvas it names
   (`.design/ui/<name>.tsx`, default `ui/home.tsx`): the first `<h1>` gets "· edited by the stub AI at hh:mm:ss".

Ports: the harness takes `<port>+150` (the relay's `MAUDE_AGENT_URL`) and `<port>+151` (control plane;
`/status` shows sessions, usage reports and what the stub model was asked).

## Stub vs real key

- **Stub (default):** no key anywhere. The gate's provider leg is answered in-process; every other
  provider origin is refused, so a stub run spends nothing.
- **Real key:** `MAUDE_DEV_AGENT_KEY=sk-ant-… node scripts/dev/local-cell.mjs --no-watch --agent`. Only the
  harness reads it, removes it from its own environment at boot, and keeps it in memory; the cell's env
  never carries it, the container holds the placeholder, and the gate adds the key per request. Prefer a
  low-limit key made for this.

## Prove it

```sh
bun scripts/dev/local-agent-smoke.mjs        # boots a scratch cell on :4639 with --agent, runs, removes it
```

Checks: viewer refused (start + socket), ticket accepted once, container up with only the placeholder
key, one prompt, the canvas changed in the cell's checkout, provenance `agent-session` with the session id,
the commit attributed, stop tears the container down, usage reported. Unit tests:
`bun test ./scripts/dev/local-agent.test.mjs`.

## Stop

Ctrl-C the cell (or `~/maude-smoke/down.sh`). The harness stops every session and removes its containers
and networks (label `maude.local-agent`); a later run also sweeps what a crashed one left.

## Product gaps this harness found

- **The gate drops `x-maude-format`.** The sidecar declares its format on every proposal
  (`agent-mode/cell-client.ts` `propose`), but `CELL_FORWARD_HEADERS` (`apps/agent/provider-allowlists.mjs`)
  does not list it, so the cell refuses every agent proposal `426 format`: the agent edits its checkout and
  nothing reaches the project. The harness re-adds the header on proposals (and logs `WORKAROUND`), so the
  chain can be tried; `MAUDE_LOCAL_AGENT_STRICT=1` turns that off and shows production's behaviour.
  `x-maude-content-sha256` (asset PUTs, same file) is missing from the list too.
- **The agent's provenance is overwritten within seconds** by `canvas-frame / cell-loopback-sync` (the studio
  child's doc-lane echo of the same write). The smoke prints it as a NOTE.

## Not production-faithful

- **Control plane:** no accounts, D1, per-account switch, fair-use cap, bad-key strikes, `canEditProject` or
  canvas-audience re-checks at redeem/keyStatus. The redeem check is a copy of `verifyTicket` (HMAC, expiry,
  single-use), not the real `redeemTicket`. The HMAC secret is random per boot.
- **Network:** an internal Docker network plus a `socat` forwarder container stands in for
  `enableInternet:false` + intercepted hosts. The gate's listener is a loopback port on the Mac: while a
  session runs, any local process could send it requests (it still applies every gate rule).
- **Container:** started with `seccomp/apparmor/systempaths=unconfined` (as `scripts/check-agent-image.sh`
  does, to model the microVM where bubblewrap works); arm64 on Apple silicon; no rollout window.
- **Durable Objects:** in memory; no eviction, so the `session-lost` path never happens; no deploy kill.
- **Cell routing:** the gate's cell requests (`https://local.cell.localhost/…`) go to `http://127.0.0.1:<port>`.
- **Runtime:** the Worker code runs on Bun with two shims (`Response` keeps `webSocket`, `WebSocketPair`).
- The AI panel's Start button works because `--agent` sets `HUB_DASHBOARD_URL` to the fake control plane
  (so the menubar also shows a "Dashboard" link to it).
