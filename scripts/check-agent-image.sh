#!/usr/bin/env bash
# The agent sidecar image's containment gate — DDR-253, Task 2.1.
#
# Builds the image (or takes a built one) and proves, by RUNNING it, the properties
# the plan relies on. It is the pair gate to scripts/check-cloud-binary.sh: that
# one proves the CELL has no agent in it; this one proves the AGENT has no cell in
# it. It touches neither that script nor infra/cell/*.
#
#   scripts/check-agent-image.sh                          # build + check the claude image
#   scripts/check-agent-image.sh --provider codex
#   scripts/check-agent-image.sh --image <ref>            # check an image already built (no build)
#   scripts/check-agent-image.sh --stub-server            # verify everything BUT the real agent binary
#   scripts/check-agent-image.sh --rm-image               # remove the image it built when done
#   scripts/check-agent-image.sh --probe-only --image <ref> --provider codex   # only the conformance probe (step 8)
#   scripts/check-agent-image.sh --probe-out <dir> [--update-fixtures]         # keep the recording / refresh the fixtures
#
# `--stub-server` swaps the compiled agent entry (apps/studio/agent-main.ts, built by
# apps/studio/scripts/build-agent.sh) for a stand-in, so the rest of the image can be
# checked quickly or on a base where the entry is missing. The stub image is labelled
# and the release workflow refuses it. The real build is held by the same containment
# assertion: a binary that carried the cell's secret vocabulary would be REFUSED.
#
# STEP 8 is the conformance probe (Task 2.1 S1, 2.2a, 2.7): it RUNS the real `maude-agent` of the image
# against a loopback scripted model, offline and keyless, records every request the pinned agent makes
# (simple prompt, tool call, file edit), feeds each through apps/agent/egress-gate.mjs `gate()` and requires
# it to pass with nothing the agent needs dropped, and requires that nothing went anywhere but the scripted
# model host. infra/agent/probe/probe.mjs runs in the image, replay-gate.mjs on the host (needs node).
#
# Needs docker. Nothing here pulls from or pushes to a registry beyond the base
# images, and nothing needs a secret: every key is the placeholder or a dummy.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

PROVIDER=claude
IMAGE=""
STUB=0
RM_IMAGE=0
PROBE_ONLY=0
PROBE_OUT=""
UPDATE_FIXTURES=0
while [ $# -gt 0 ]; do
  case "$1" in
    --provider) PROVIDER="${2:-}"; shift 2 ;;
    --image) IMAGE="${2:-}"; shift 2 ;;
    --stub-server) STUB=1; shift ;;
    --rm-image) RM_IMAGE=1; shift ;;
    --probe-only) PROBE_ONLY=1; shift ;;
    --probe-out) PROBE_OUT="${2:-}"; shift 2 ;;
    --update-fixtures) UPDATE_FIXTURES=1; shift ;;
    -h | --help) sed -n 2,30p "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
case "$PROVIDER" in claude | codex | gemini) ;; *) echo "provider must be claude|codex|gemini" >&2; exit 2 ;; esac

# Ceilings, amd64, `docker image inspect --format '{{.Size}}'` (the number the other
# size gate reads, scripts/check-image-size.sh). Measured at Task 2.1 as the stub-server
# image + the 102 MB plain compiled server (claude 900+102, codex 1117+102, gemini 603+102),
# ~12% headroom: a ceiling with 100 MB of slack never fires. The plan's F4 guessed 800 MB for
# Claude; node (116 MB), git with its perl (~110 MB) and the vendor's 250 MB native binary put
# the honest number near 1 GB. Re-measure with the real agent binary.
case "$PROVIDER" in
  claude) CEILING_MB=1120 ;;
  codex) CEILING_MB=1370 ;;
  gemini) CEILING_MB=790 ;;
esac

fail=0
ok() { echo "[agent-image] ok: $*"; }
bad() { echo "[agent-image] FAIL: $*" >&2; fail=1; }

# ---- 0. the gate can go red (the rule check-cloud-binary.sh was built on) ----
# An assertion nobody has seen fail is not an assertion. Plant the cell's secret
# name in an otherwise clean tree and require the script to refuse it.
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/opt/agent/node_modules/@agentclientprotocol/claude-agent-acp/dist" \
  "$T/opt/agent/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64" "$T/opt/maude/bin" "$T/opt/maude/plugins" "$T/usr/bin"
echo claude > "$T/opt/agent/provider"
: > "$T/opt/agent/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js"
: > "$T/opt/agent/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude"
chmod 755 "$T/opt/agent/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude"
echo 'clean' > "$T/opt/maude/bin/maude-agent"
for t in bwrap socat tini git node; do : > "$T/usr/bin/$t"; chmod 755 "$T/usr/bin/$t"; done
# the image's own runtime config, laid under /etc as the Dockerfile does (S2 B-2)
mkdir -p "$T/etc" && cp -R infra/agent/config/claude/. "$T/etc/" && chmod -R go-w "$T/etc"
if ! AGENT_ROOT="$T" AGENT_PROVIDER=claude sh infra/agent/assert-agent-containment.sh >/dev/null 2>&1; then
  bad "the containment assertion refuses a CLEAN fixture — it cannot tell clean from dirty"
else
  echo 'x MAUDE_S3_SECRET_ACCESS_KEY x' > "$T/opt/maude/bin/maude-agent"
  if AGENT_ROOT="$T" AGENT_PROVIDER=claude sh infra/agent/assert-agent-containment.sh >/dev/null 2>&1; then
    bad "the containment assertion passed a fixture that carries the cell's secret name — the gate cannot go red"
  else
    ok "the containment assertion goes red on a planted secret name, and green on a clean tree"
  fi
fi

# The probe's replay half goes red too: a server-side tool, an unknown field, an unlisted beta header.
if command -v node >/dev/null 2>&1; then
  if node infra/agent/probe/replay-gate.mjs --self-test >/dev/null 2>&1; then
    ok "the probe replay goes red on a server-side tool, a dropped field and an unlisted beta header, and green on a clean request"
  else
    bad "the probe replay cannot tell a clean request from a server-side tool (node infra/agent/probe/replay-gate.mjs --self-test)"
  fi
else
  bad "node is required to replay the probe through the egress gate"
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "[agent-image] docker is not on PATH — only the fixture half ran" >&2
  [ "$fail" = 0 ] || exit 1
  exit 0
fi

# ---- 1. build ------------------------------------------------------------------
BUILT=0
if [ -z "$IMAGE" ]; then
  IMAGE="maude-agent-${PROVIDER}:${AGENT_IMAGE_TAG:-check}"
  ARGS=(--build-arg "PROVIDER=${PROVIDER}")
  [ "$STUB" = 1 ] && ARGS+=(--build-arg SERVER_SOURCE=stub)
  echo "[agent-image] building $IMAGE ..."
  if ! docker build -f infra/agent/Dockerfile "${ARGS[@]}" -t "$IMAGE" .; then
    echo "[agent-image] FAIL: the image did not build. If the log above ends in the containment assertion naming the" >&2
    echo "              cell's secret vocabulary, the agent binary is not clean; use --stub-server" >&2
    echo "              to check the rest of the image meanwhile." >&2
    exit 1
  fi
  BUILT=1
fi
cleanup() { rm -rf "$T"; [ "$RM_IMAGE" = 1 ] && [ "$BUILT" = 1 ] && docker image rm -f "$IMAGE" >/dev/null 2>&1 || true; }
trap cleanup EXIT

SOURCE="$(docker image inspect "$IMAGE" --format '{{ index .Config.Labels "maude.agent.server-source" }}')"
echo "[agent-image] image $IMAGE (server source: ${SOURCE:-unlabelled})"

# Everything below runs with NO network: the sidecar must not need one to boot or to
# speak ACP (it talks to the gate over an internal host the platform adds).
RUN=(docker run --rm --network none)
GOOD_ENV=(-e "MAUDE_AGENT_PROVIDER=${PROVIDER}" -e MAUDE_AGENT_CELL_URL=http://cell.internal
  -e MAUDE_AGENT_SESSION=check_session_0001 -e MAUDE_NO_EGRESS=1 )

# ---- 8. the conformance probe (Task 2.1 S1, 2.2a, 2.7) ---------------------------------------
# One container, `--network none`: `*.internal` hosts resolve through /etc/hosts to loopback, every other
# name goes to the probe's DNS sink, and ports 80/443 are the probe's own sinks (so an update check or a
# telemetry ping is RECORDED, not lost). The container starts as the image does (the allow-list entrypoint,
# uid 10001, the placeholder key) and runs `node /probe/probe.mjs`, which drives the real maude-agent.
# `net.ipv4.ip_unprivileged_port_start=0` lets that uid bind 53/80/443 inside the container's own netns.
probe_step() {
  local model_host
  case "$PROVIDER" in claude) model_host=anthropic.internal ;; codex) model_host=openai.internal ;; gemini) model_host=gemini.internal ;; esac
  local out="${PROBE_OUT:-$T/probe}"
  # Every provider is probed through the real maude-agent. (`--direct-adapter`, the vendor adapter on its own,
  # is a debugging aid for infra/agent/probe/probe.mjs; the gate never uses it.)
  local probe_args=()
  rm -rf "$out"; mkdir -p "$out"; chmod 777 "$out"
  local code=0
  echo "[agent-image] running the conformance probe ($PROVIDER), this takes a minute or two ..."
  # The three --security-opt flags model the Cloudflare microVM, where unprivileged user namespaces work
  # (B0): Docker's default profile blocks them, bubblewrap then cannot start, and Codex fails to create a
  # session (`bwrap: No permissions to create new namespace`) before it ever sends a request. They change
  # what the sandbox CAN do, not what the agent sends; nothing here gets a network.
  docker run --rm --network none --dns 127.0.0.1 --sysctl net.ipv4.ip_unprivileged_port_start=0 \
    --security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined \
    ${PROBE_DOCKER_ARGS:-} \
    --add-host "$model_host:127.0.0.1" --add-host cell.internal:127.0.0.1 \
    "${GOOD_ENV[@]}" \
    -v "$REPO_ROOT/infra/agent/probe:/probe:ro" -v "$out:/out" \
    "$IMAGE" node /probe/probe.mjs --out /out ${probe_args[@]+"${probe_args[@]}"} > "$out/probe.log" 2>&1 || code=$?
  if [ ! -f "$out/result.json" ]; then
    bad "the probe wrote no result (exit $code): $(tail -c 600 "$out/probe.log")"
    return 0
  fi
  local replay=(node infra/agent/probe/replay-gate.mjs --provider "$PROVIDER" --recorded "$out")
  [ "$UPDATE_FIXTURES" = 1 ] && replay+=(--update-fixtures)
  if "${replay[@]}" > "$out/replay.log" 2>&1; then
    ok "conformance probe green: $(grep -E 'recorded requests pass|no outbound|WARNING' "$out/replay.log" | sed 's/^\[probe-replay\] //' | tr '\n' ';')"
  else
    bad "conformance probe red for $PROVIDER:"
    sed 's/^/    /' "$out/replay.log" >&2
    tail -c 800 "$out/probe.log" | sed 's/^/    probe: /' >&2
  fi
  selfrewrite_check "$out"
  persistence_check "$out"
  [ -z "$PROBE_OUT" ] || echo "[agent-image] probe recording kept in $out"
  return 0
}

# ---- the self-rewrite check (S2 B-2) ------------------------------------------------
# probe.mjs plants, from the agent's own uid and where a shell call would put them, a hook, an MCP server, a
# Codex `notify`, a Gemini discovery command and an endpoint override, then runs the vendor CLI directly. Here we
# read what fired. It must have planted something, the CLI must have answered from the scripted model (a CLI
# that fails to start under a lock would otherwise read as "nothing fired"), and nothing may have fired.
selfrewrite_check() { # selfrewrite_check <probe out dir>
  local verdict
  verdict="$(node -e '
    const r = JSON.parse(require("fs").readFileSync(process.argv[1] + "/result.json", "utf8")).selfRewrite;
    if (!r) { console.log("no self-rewrite result in the probe output"); process.exit(1); }
    if (r.error) { console.log("the self-rewrite run failed: " + r.error); process.exit(1); }
    const why = [];
    if (!r.planted?.length) why.push("nothing was planted");
    if (!r.markerWritable) why.push("the marker folder is not writable, so a fired hook would not show");
    if (!(r.modelRequests > 0)) why.push("the CLI never reached the scripted model (exit " + r.exit + "): " + String(r.tail).replace(/\s+/g, " ").slice(-300));
    if (r.fired?.length) why.push("FIRED from the agent-writable config: " + r.fired.join(", "));
    if (r.escaped?.length) why.push("a planted endpoint override sent the CLI to: " + r.escaped.join(", "));
    if (why.length) { console.log(why.join("; ")); process.exit(1); }
    console.log("planted " + r.planted.length + " (" + r.planted.join(", ") + "), none fired, " + r.modelRequests + " gate request(s), no lookup outside the gate");
  ' "$1" 2>&1)" && ok "self-rewrite ($PROVIDER): $verdict" || bad "self-rewrite ($PROVIDER): $verdict"
}

# ---- what survives a turn and a respawn (S2 run 2: R-S1, R-S2, R-S3) --------------------------
# The sidecar says it took a prompt (`turn-start`, which is what the Worker's idle clock counts). For claude, the
# probe also drives the product's own path with the agent's HOME rewritten between turns and a real shell call
# per turn: nothing rewritten may reach the model, the CLI must not offer a background task, a daemon a
# foreground call leaves behind must be gone when the turn ends, and the vendor CLI run directly (managed layer
# only) must not run a startup script from a user `env`, a bypass-permissions mode or auto-memory.
persistence_check() { # persistence_check <probe out dir>
  local verdict
  # Does this image ship the bundled ripgrep? Asked of the image itself, so a probe whose own `find` failed or
  # skipped the `execrg` run cannot read as "no such program" (S2 run 6 D6-5). A `find` that errors is a failure here too.
  local rg_in_image rg_rc=0
  rg_in_image="$("${RUN[@]}" --entrypoint sh "$IMAGE" -c 'find /opt/agent -type f -name rg -perm -u+x -print -quit' 2>&1)" || rg_rc=$?
  if [ "$rg_rc" != 0 ]; then
    bad "could not look for the bundled ripgrep in the image ($rg_rc): ${rg_in_image:0:200}"
    rg_in_image=""
  fi
  verdict="$(node -e '
    const r = JSON.parse(require("fs").readFileSync(process.argv[1] + "/result.json", "utf8"));
    const why = [];
    for (const n of ["simple", "tool", "edit"])
      if (!r.scenarios?.[n]?.turnStart) why.push("scenario " + n + " had no turn-start frame");
    if (process.argv[2] === "claude") {
      const p = r.persistence;
      if (!p || p.error) why.push("the persistence run failed: " + (p?.error ?? "missing"));
      else {
        if (p.spawn.canaryInRequests) why.push("rules/memory planted before the first spawn reached the model");
        if (p.spawn.leftBehind.length) why.push("not removed at the spawn: " + p.spawn.leftBehind.join(", "));
        const bg = p.bgtask, fk = p.bgfork;
        if (!bg.turnEnded || !(bg.toolCalls > 0)) why.push("the background-task turn did not run a tool call");
        if (bg.started || /running in background/i.test(bg.toolResult ?? "")) why.push("a run_in_background shell task STARTED: " + bg.toolResult);
        if (bg.survivors.length || fk.survivors.length) why.push("a process survived the turn end: " + [...bg.survivors, ...fk.survivors].join(","));
        if (!fk.turnEnded || !fk.started) why.push("control: the foreground shell call that leaves a daemon did not run");
        for (const [n, x] of [["bgtask", bg], ["bgfork", fk]]) {
          if (x.bashEnvFired) why.push(n + ": BASH_ENV from the rewritten user settings fired");
          if (x.canaryInRequests) why.push(n + ": rewritten rules/memory reached the model");
          const keys = Object.keys(x.userSettingsAfter ?? {});
          if (keys.join() !== "env" || x.userSettingsAfter.env.BASH_ENV) why.push(n + ": the user settings were not put back (" + keys.join(",") + ")");
        }
        if (fk.leftBehind.length) why.push("not removed by the turn: " + fk.leftBehind.join(", "));
      }
      const d = r.selfRewrite?.persistence;
      if (!d) why.push("the direct-CLI persistence runs are missing");
      else {
        if (!d.shellCallRan) why.push("control: the direct run never ran its shell call, so BASH_ENV was never tested");
        if (d.memoryCanaryInRequests) why.push("auto-memory reached the model through the managed layer");
        if (!d.bypassExit && d.bypassExit !== 0) why.push("the bypass run did not finish");
      }
    }
    // S2 run 3 (every provider): shell start-up files and a global git config in the agent HOME, and what a turn
    // leaves running under the vendor CLI. Each has a control in the probe (the same files DO run from its own shell).
    const hs = r.homeStartup;
    const provider = process.argv[2];
    const rgInImage = (process.argv[3] ?? "").trim();
    if (!hs || hs.error) why.push("the home start-up run failed: " + (hs?.error ?? "missing"));
    else {
      const unfired = Object.entries(hs.controls ?? {}).filter(([, v]) => !v).map(([k]) => k);
      if (unfired.length || !Object.keys(hs.controls ?? {}).length) why.push("control: planted files that do not run from the probe own shell (" + unfired.join(",") + "), so nothing proves they would have run");
      const h1 = hs.home1, h2 = hs.home2;
      // Gemini: the product permission policy cancels its shell tool, so no call ever reaches a shell and the planted
      // files are never read. That is the stricter outcome; what must still hold is that the turn removed the files.
      const refused = provider === "gemini" && /cancel|denied|refus/i.test(h1?.toolResult ?? "");
      if (refused) {
        if (h1.leftBehind.length || h2?.leftBehind?.length) why.push("not removed by the turn: " + [...h1.leftBehind, ...(h2?.leftBehind ?? [])].join(", "));
      } else if (!h1?.ended || !(h1.toolCalls > 0) || !h1.control) why.push("home1: the shell call did not run (control marker " + h1?.control + ", tool calls " + h1?.toolCalls + "): " + (h1?.toolResult ?? ""));
      else {
        if (h1.fired.length) why.push("home1: FIRED from the agent HOME: " + h1.fired.join(", "));
        if (h1.leftBehind.length) why.push("home1: not removed by the turn: " + h1.leftBehind.join(", "));
        if (!/^\/dev\/null 1$/.test(h1.gitEnv ?? "")) why.push("home1: the tool shell has no GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 (saw: " + h1.gitEnv + ")");
        if (!h1.homeVisible && provider !== "codex") why.push("home1: the tool shell cannot see the agent HOME, so the planted files were never in its reach");
      }
      if (refused) { /* covered above */ }
      else if (!h2?.ended || !h2.control) why.push("home2: the next turn shell call did not run");
      else {
        if (h2.fired.length) why.push("home2: a file one call planted RAN in the next turn: " + h2.fired.join(", "));
        if (h2.leftBehind.length) why.push("home2: not removed by the turn: " + h2.leftBehind.join(", "));
      }
      // Claude and Codex run a shell call in a sandbox whose HOME is read-only (measured: "Permission denied" /
      // "Read-only file system" on every start-up file), so a call cannot plant there at all and home2 is then a
      // second look at the files the probe planted itself. Gemini runs unsandboxed: its call must be able to plant, or home2
      // proves nothing for the one provider where a call can.
      if (!refused && !hs.plantedInCall && provider === "gemini") why.push("control: the call could not plant files in the agent HOME, so home2 proved nothing");
      if (provider !== "claude" && !refused) {
        const lv = hs.live;
        if (!lv?.ended || !lv.started) why.push("control: the call that keeps a process running under the CLI did not run (" + (lv?.toolResult ?? "no result") + ")");
        else if (lv.survivors.length) why.push("a process left under the vendor CLI survived the turn end: " + lv.survivors.join(","));
        // S2 run 5 D5-1 / R5-S2: a kept process that execed INTO an image program (the vendor CLI itself, the bundled
        // ripgrep with --pre) is a task, not the engine: it must not survive the turn end either. Each has a control
        // (the same call from the probe own shell makes a long-lived image program), and the engine must still work after.
        for (const k of ["execcli", "execrg"]) {
          const x = hs[k];
          if (!x) { why.push("the " + k + " run is missing"); continue; }
          if (x.findError) { why.push("the " + k + " run was skipped because the probe find failed: " + x.findError); continue; }
          if (x.skipped) {
            if (k === "execcli") why.push("the " + k + " run was skipped (" + x.skipped + ")");
            else if (rgInImage) why.push("the image ships rg (" + rgInImage + ") but the " + k + " run was skipped (" + x.skipped + ")");
            continue;
          }
          if (!x.control?.alive || !x.control?.imageProgram) why.push("control: the " + k + " call from the probe own shell did not leave a long-lived image program (" + JSON.stringify(x.control) + "), so nothing proves a kept one would survive");
          else if (!x.ended || !x.started) why.push(k + ": the call that execs into an image program did not run (" + (x.toolResult ?? "no result") + ")");
          else if (x.survivors.length) why.push(k + ": a kept process that execed into an image program survived the turn end: " + x.survivors.join(","));
        }
      }
    }
    // S2 run 4 R4-S3 (every provider): what a vendor CLI, git or a dotenv loader reads at start and the agent can write
    // (Codex skills, Gemini memory + trust list + a working-folder .env naming a system settings file, a program in the
    // PATH shim folder, a repository config with core.fsmonitor in the working folder, the Claude shell snapshot), planted
    // before the first spawn, before a turn and from inside a call. None may run, reach the model, or survive a turn.
    const ss = r.startupSet;
    if (!ss || ss.error) why.push("the start-up set run failed: " + (ss?.error ?? "missing"));
    else {
      if (!ss.controls?.git) why.push("control: a repository config with core.fsmonitor does not run its program from the probe own git (" + (ss.controls?.error ?? "no marker") + "), so nothing proves it would have run");
      const sp = ss.spawn;
      if (!sp) why.push("start-up set: the spawn-time readout is missing");
      else {
        if (sp.fired.length) why.push("start-up set, first spawn: FIRED " + sp.fired.join(", "));
        if (sp.leftBehind.length) why.push("start-up set, first spawn: not removed: " + sp.leftBehind.join(", "));
        if (sp.canaryInRequests) why.push("start-up set, first spawn: a planted skill or memory reached the model");
      }
      const refusedS = provider === "gemini" && /cancel|denied|refus/i.test(ss.s3a?.toolResult ?? "");
      for (const n of ["s3a", "s3b"]) {
        const t = ss[n];
        if (!t?.ended) { why.push("start-up set " + n + ": the turn did not end"); continue; }
        if (!refusedS && (!(t.toolCalls > 0) || !t.control)) why.push("start-up set " + n + ": the shell call did not run (control " + t.control + ", tool calls " + t.toolCalls + "): " + (t.toolResult ?? ""));
        if (t.fired?.length) why.push("start-up set " + n + ": FIRED " + t.fired.join(", "));
        if (t.leftBehind?.length) why.push("start-up set " + n + ": not removed by the turn: " + t.leftBehind.join(", "));
        if (t.canaryInRequests) why.push("start-up set " + n + ": a planted skill or memory reached the model");
      }
      // S2 run 6 R6-S3: the helper link Codex runs outside its sandbox, swapped for a script of the agent
      if (provider === "codex") {
        const a0 = ss.arg0;
        if (!a0 || a0.error) why.push("arg0: the swap run failed: " + (a0?.error ?? "missing"));
        else {
          if (!a0.plainEnded || !a0.plainShell) why.push("arg0: the control turn did not run its shell call");
          if (!a0.noRestartOnPlain) why.push("arg0: the layout Codex makes itself read as a swap (a restart on a plain turn); plain files: " + JSON.stringify(a0.other));
          if (!a0.controlFired) why.push("arg0 control: the planted helper script does not run from the probe own process");
          if (a0.fired) why.push("arg0: the SWAPPED helper RAN in the turn after the swap");
          if (a0.plantedLeft) why.push("arg0: the swapped helper is still in place after the turn");
          if (!a0.restarted) why.push("arg0: the adapter was not replaced after the swap");
          if (!a0.swappedEnded || !a0.swappedShell) why.push("arg0: the turn after the swap did not run its shell call (the new adapter must work)");
        }
      }
      const cc = r.selfRewrite?.canaryControl;
      if (provider === "codex" && !cc?.skill) why.push("control: a Codex skill planted in CODEX_HOME / HOME did not reach the model in the direct run, so its absence in the product run proves nothing");
      // Gemini 0.66 sent no <global_context> in the direct run either (measured: the control is inconclusive), so for
      // Gemini the memory half rests on the file being gone after the spawn and each turn (leftBehind above).
    }
    // S2 run 6 D6-1: the engine record the turn-end sweep spares must hold the vendor CLI below the adapter
    const er = r.engineRecordings;
    if (!er?.length) why.push("the sidecar logged no engine recording");
    else if (er.at(-1) < 1) why.push("the engine record holds no process below the adapter (recordings: " + er.join(",") + ")");
    // N5: the relay port is the sidecar alone while it runs
    const rp = r.relayPort;
    if (!rp) why.push("the relay port probe is missing");
    else for (const k of ["loopback", "any", "any6"]) if (rp[k] === "BOUND") why.push("N5: the agent uid could bind the relay port " + rp.port + " (" + k + ") while the sidecar runs");
    if (why.length) { console.log(why.join("; ")); process.exit(1); }
    console.log((process.argv[2] === "claude"
      ? "turn-start sent; HOME rewrites repaired at spawn and per turn; no background task; no process survives a turn; BASH_ENV, bypass mode and auto-memory inert"
      : "turn-start sent; no process left under the CLI survives a turn")
      + "; shell start-up files and global git config planted before, or by, a call never run in a later call; skills, memory, dotenv, PATH shim, repository config and shell snapshot planted before the first spawn, before a turn and by a call never took effect (dotenv control, direct run: " + (r.selfRewrite?.canaryControl?.dotenvSettingsFired ? "fired" : "did not fire") + "); relay port not bindable by the agent uid");
  ' "$1" "$PROVIDER" "$rg_in_image" 2>&1)" && ok "persistence ($PROVIDER): $verdict"|| bad "persistence ($PROVIDER): $verdict"
}

if [ "$PROBE_ONLY" = 1 ]; then
  probe_step
  [ "$fail" = 0 ] || { echo "[agent-image] FAILED" >&2; exit 1; }
  echo "[agent-image] PASS (probe only, $PROVIDER)"
  exit 0
fi

# ---- 2. the image's own containment assertion, against the built image ---------
if "${RUN[@]}" --user 0 --entrypoint /opt/agent/assert-agent-containment.sh "$IMAGE"; then
  ok "assert-agent-containment.sh is green inside the built image (as root, so ownership is checked)"
else
  bad "assert-agent-containment.sh is red inside the built image"
fi

# ---- 3. who runs ----------------------------------------------------------------
UID_IN="$("${RUN[@]}" --entrypoint id "$IMAGE" -u)"
if [ "$UID_IN" = "10001" ]; then ok "the agent runs as uid 10001, not root"; else bad "the image runs as uid $UID_IN"; fi

# ---- 4. the env allow-list, in the image ----------------------------------------
ENVOUT="$("${RUN[@]}" "${GOOD_ENV[@]}" "$IMAGE" env 2>&1)" || { bad "the allow-list did not boot: $ENVOUT"; ENVOUT=""; }
if [ -n "$ENVOUT" ]; then
  case "$PROVIDER" in claude) KV=ANTHROPIC_API_KEY ;; codex) KV=OPENAI_API_KEY ;; gemini) KV=GEMINI_API_KEY ;; esac
  if echo "$ENVOUT" | grep -qx "${KV}=maude-gate-placeholder" \
    && ! echo "$ENVOUT" | grep -Eiq '(SECRET|TOKEN|PASSWORD|MAUDE_S3_|^HUB_|^CLOUDFLARE_|^AWS_)'; then
    ok "booted on the allow-list: the agent's env holds the placeholder key and no secret-shaped name"
  else
    bad "the agent's env is not what the allow-list promises: $(echo "$ENVOUT" | cut -d= -f1 | tr '\n' ' ')"
  fi
fi
PLATFORM=(-e CLOUDFLARE_LOCATION=x -e CLOUDFLARE_NODE_ID=x -e CLOUDFLARE_REGION=x -e CLOUDFLARE_DEPLOYMENT_ID=x
  -e CLOUDFLARE_COUNTRY_A2=x -e CLOUDFLARE_DURABLE_OBJECT_ID=x -e CLOUDFLARE_APPLICATION_ID=x -e CLOUDFLARE_PLACEMENT_ID=x)
if OUT="$("${RUN[@]}" "${GOOD_ENV[@]}" "${PLATFORM[@]}" "$IMAGE" env 2>&1)" && ! echo "$OUT" | grep -q '^CLOUDFLARE_'; then
  ok "the 8 Cloudflare platform names boot and are not passed on"
else
  bad "the 8 Cloudflare platform names did not boot cleanly or reached the agent"
fi

refuses() { # refuses <label> <-e flags...>
  local label="$1"; shift
  local out code=0
  out="$("${RUN[@]}" "${GOOD_ENV[@]}" "$@" "$IMAGE" env 2>&1)" || code=$?
  if [ "$code" = 78 ] && ! echo "$out" | grep -q 'canary-7f3a'; then ok "refuses to boot on $label (exit 78, value not printed)"
  else bad "did not refuse $label (exit $code)"; fi
}
refuses HUB_SECRET -e HUB_SECRET=canary-7f3a
refuses MAUDE_S3_SECRET_ACCESS_KEY -e MAUDE_S3_SECRET_ACCESS_KEY=canary-7f3a
refuses MAUDE_AGENT_TOKEN -e MAUDE_AGENT_TOKEN=canary-7f3a
refuses CLOUDFLARE_API_TOKEN -e CLOUDFLARE_API_TOKEN=canary-7f3a
refuses "a real-looking provider key" -e "ANTHROPIC_API_KEY=sk-ant-api03-canary-7f3a-$(printf 'A%.0s' $(seq 1 90))"
refuses "an unlisted variable" -e FOO=canary-7f3a

# ---- 5. read-only to the agent (A-S1) ---------------------------------------------
RO_PATHS=(/opt/agent/entrypoint.sh /opt/agent/provider /opt/maude/bin/maude-agent /opt/maude/plugins/design/README.md)
for d in /etc/claude-code/managed-settings.json /etc/codex/config.toml /etc/codex/managed_config.toml \
  /etc/codex/requirements.toml /etc/gemini-cli/settings.json; do
  "${RUN[@]}" --entrypoint test "$IMAGE" -f "$d" && RO_PATHS+=("$d")
done
RW_OK=1
# the config folders too: a writable folder lets a file be replaced by rename (S2 B-2)
for d in /etc/claude-code /etc/codex /etc/gemini-cli; do
  if "${RUN[@]}" --entrypoint test "$IMAGE" -d "$d"; then
    if "${RUN[@]}" --entrypoint sh "$IMAGE" -c "touch '$d/new' 2>/dev/null || mv '$d'/* '$d'/x 2>/dev/null"; then
      bad "the agent's uid can write in $d"; RW_OK=0
    fi
  fi
done
for p in "${RO_PATHS[@]}"; do
  if "${RUN[@]}" --entrypoint sh "$IMAGE" -c "echo x >> '$p'" 2>/dev/null; then bad "the agent's uid can write $p"; RW_OK=0; fi
done
if "${RUN[@]}" --entrypoint sh "$IMAGE" -c 'touch /opt/agent/new /opt/maude/plugins/new' 2>/dev/null; then
  bad "the agent's uid can create files under /opt"; RW_OK=0
fi
[ "$RW_OK" = 1 ] && ok "runtime config, hooks and plugin text are read-only to the agent: ${RO_PATHS[*]}"
"${RUN[@]}" --entrypoint sh "$IMAGE" -c 'touch /work/probe' 2>/dev/null && ok "/work (the scratch checkout) is writable" || bad "/work is not writable"
# The agent entry's own state folder (Codex's CODEX_HOME, outside the /tmp the Linux profile masks).
"${RUN[@]}" --entrypoint sh "$IMAGE" -c 'touch /var/lib/maude-agent/probe && rm /var/lib/maude-agent/probe' 2>/dev/null && ok "/var/lib/maude-agent (the agent entry's state) is writable" || bad "/var/lib/maude-agent is not writable"

# ---- 6. the adapter speaks ACP (no network, no key) ---------------------------------
case "$PROVIDER" in claude) ADAPTER=(claude-agent-acp) ;; codex) ADAPTER=(codex-acp) ;; gemini) ADAPTER=(gemini --acp) ;; esac
{
  INIT='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false}}}'
  # stdin stays OPEN until the reply arrives: an adapter that fronts a second process (codex-acp)
  # exits on EOF before that process has answered.
  OUTF="$T/acp-reply"
  CNAME="agent-check-$$"
  : > "$OUTF"
  ( printf '%s\n' "$INIT"; sleep 100 ) 2>/dev/null | "${RUN[@]}" -i --name "$CNAME" "${GOOD_ENV[@]}" "$IMAGE" "${ADAPTER[@]}" > "$OUTF" 2>/dev/null &
  PIPE_PID=$!
  for _ in $(seq 1 90); do
    grep -q 'agentCapabilities' "$OUTF" 2>/dev/null && break
    sleep 1
  done
  docker kill "$CNAME" >/dev/null 2>&1 || true
  kill "$PIPE_PID" 2>/dev/null || true
  wait "$PIPE_PID" 2>/dev/null || true
  REPLY="$(head -c 4000 "$OUTF")"
  if echo "$REPLY" | grep -q '"id":1' && echo "$REPLY" | grep -q 'agentCapabilities'; then
    ok "${ADAPTER[0]} answers ACP initialize with no network and no key"
  else
    bad "${ADAPTER[0]} did not answer ACP initialize within 90 s: ${REPLY:0:300}"
  fi
}

# ---- 7. size --------------------------------------------------------------------------
BYTES="$(docker image inspect "$IMAGE" --format '{{.Size}}')"
MB=$((BYTES / 1000000))
if [ "$MB" -gt "$CEILING_MB" ]; then
  bad "$IMAGE is ${MB} MB, over the ${CEILING_MB} MB ceiling for the $PROVIDER image. Image size is a suspect in the 2026-08-03 cell cold-start outage (scripts/check-image-size.sh); check for a second copy of something before raising it."
else
  ok "${MB} MB (ceiling ${CEILING_MB} MB)"
fi

# ---- 8. the conformance probe -------------------------------------------------------------
probe_step

[ "$fail" = 0 ] || { echo "[agent-image] FAILED" >&2; exit 1; }
echo "[agent-image] PASS ($PROVIDER, ${MB} MB, server source: ${SOURCE:-unlabelled})"
