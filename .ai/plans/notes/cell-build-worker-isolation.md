# V1 spike — isolating the canvas build worker inside a cloud cell

- **Question:** G-D4 defender SF-1 (`.ai/logs/security-reviews/2026-12-03-g-d4-project-grant-defender.md`), gate V1 in
  `.ai/plans/notes/cloud-agent-project-grant.md` §1. In a cell everything runs as `node` (`infra/cell/Dockerfile:70`), and the build
  worker is spawned with an empty env but the same uid (`apps/studio/canvas-build-sandbox.ts:666-674`). Can build-time code read other
  processes' env or memory, signal them, or reach the hub's and child's loopback ports and secrets?
- **Date:** 2026-12-03. **Base:** `main @ 4cde9d060`.
- **Where it ran:** Docker Desktop on an arm64 Mac (kernel `6.12.54-linuxkit`, builtin seccomp, no Yama) and Bun 1.4.2 on macOS.
  Nothing was pushed, and Cloudflare was not touched.
- **Fidelity:** I did not build the real cell image, because it compiles the whole studio closure. I built a replica of its process and
  uid model instead:
  - base `node:20-bookworm-slim`, `tini` as PID 1, then `USER node`;
  - `entrypoint.sh` keeps a supervisor subshell in the background (cloudflared's, with the token on argv as at `infra/cell/entrypoint.sh:116`)
    and then `exec node hub`;
  - the hub holds the five container secrets and starts a Bun studio child with an allowlisted env (`studio-child.mjs:250-300`);
  - the child spawns the **real** `canvas-build-worker.ts` with `workerEnv()`'s three variables and `cwd: designRoot`, as `runWorker` does.

  The cell's own launch path (compiled `maude-server` with `BUN_BE_BUN=1`) was measured separately on macOS for the config seam (§2).
  The harness lived in the session scratchpad. Its two load-bearing pieces are reproduced below.

## Verdict

**Not exploitable by a co-member today.** No route lets a co-member run code in the build worker, so SF-1 is a **one-bug-away**
finding, not a live hole. But if anything does run there, it gets the whole cell. So V1 is a real gate, and its current wording
(`hidepid` or `PR_SET_DUMPABLE=0`) would not close it.

- **What runs at build time today.** By design, nothing tenant-authored executes:
  - `Bun.build` parses and bundles;
  - only Maude's own plugins run;
  - Bun macros are refused by a raw-text guard on every file Bun loads (`canvas-build.ts:869-877`, `macro-guard.ts`).
- **The one out-of-band path I found and measured.** The worker runs Bun with `cwd = designRoot`, and Bun honours a `bunfig.toml`
  in its cwd. `preload = ["./x.ts"]` executes arbitrary code before the worker script starts. Bun also auto-loads `.env` from the cwd.
  Both hold for the cell's real path (a compiled binary with `BUN_BE_BUN=1`).
- **Who can plant those files.** No co-member or cloud agent can put `bunfig.toml` or `.env` into a cell's design root today
  (read-only scout, not verified live):
  - The file plane classes both as `never` (`sync/file-membership.ts:93`, default-closed extension sets; mirror in `apps/hub/src/file-membership.mjs`).
  - Every naming route forces a canvas or `assets/<sha8>` shape.
  - The agent's file door admits only `inert-media`.
  - Import, clone and project-create routes are refused in workspace mode.
  - The only paths left are **owner or operator** ones: `MAUDE_SEED_REPO` (a committed `.design/bunfig.toml` would land verbatim)
    and a backup bundle of the cell's own history.
- **What an attacker gets once code runs in the worker (all measured, §1):**
  - every container secret (`HUB_SECRET`, `MAUDE_PROJECT_TOKEN_KEY`, the R2 keys, `MAUDE_AGENT_CONTROL_TOKEN`, `MAUDE_TUNNEL_TOKEN`),
    from `/proc/<pid>/environ` of tini (PID 1), the entrypoint shell, the tunnel supervisor and the hub;
  - the hub's heap through `/proc/<hub>/mem`;
  - write access to `/data` (the hub DB) and `/repo` (every canvas, git);
  - signals to every process;
  - **owner** rights on the studio child, by connecting to its loopback port with `x-maude-role: owner` (unauthenticated vouch,
    `access/request.ts:255-268`);
  - persistence: a detached process outlives the build, and a `~/.bunfig.toml` can be written.

## 1. Evidence — what build-time code reaches

Each process row shows what the build worker could do to that process.

| Process (uid 1000) | Today: same uid | `PR_SET_DUMPABLE=0` in the child | Hub `delete process.env.*` | **Worker as uid 10002** |
| --- | --- | --- | --- | --- |
| tini, PID 1: environ / mem / signal | 5 secrets / read / yes | 5 secrets / read / yes | 5 secrets / read / yes | EACCES / EACCES / EPERM |
| hub (`node`): environ / mem / signal | 5 secrets / read, heap marker **found** / yes | unchanged | **5 secrets still in `/proc/<hub>/environ`** | EACCES / EACCES / EPERM |
| entrypoint `sh` + supervisor subshell | 5 secrets / read / yes | unchanged | unchanged | EACCES / EACCES / EPERM |
| studio child (`bun`): environ / mem / fds / signal | readable / read / listed / yes | EACCES / EACCES / EACCES / **yes** | — | EACCES / EACCES / EACCES / EPERM |
| tunnel process **argv** (`--token …`) | readable | readable | readable | **readable** (cmdline is 0444) |
| write `/data`, `/repo`, `~/.bunfig.toml` | yes, yes, yes | yes | yes | EACCES ×3 |
| `127.0.0.1:1234` (hub) / `:4399` (child, `x-maude-role: owner`) | reached / **role=owner** | same | same | **same** (network is shared) |
| a detached process left behind by the build | — | — | — | **survives** worker exit, as uid 10002 |
| Worker `CapEff` / `NoNewPrivs` | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 1 |
| Container `--security-opt no-new-privileges` | — | — | — | helper fails `setgroups: EPERM`, build fails **closed** |

Notes:
- `yama/ptrace_scope` is absent on linuxkit, so `/proc/<ancestor>/mem` was readable. Cloudflare's kernel is unmeasured. Yama gates
  only `mem` (ATTACH mode); `environ` needs only PTRACE_MODE_READ, which same-uid always passes.
- The uid-10002 column also covers PR_SET_DUMPABLE: with a uid split it adds nothing against the worker.

**Bun config seam** (Bun 1.4.2; worker script = `console.log(env.FOO)`; design root holds `bunfig.toml` with `preload = ["./pre.ts"]`
and `.env` with `FOO=from-dotenv`; env = PATH + HOME only):

| Launch | preload ran | `.env` loaded |
| --- | --- | --- |
| `bun worker.ts`, cwd = design root (today) | **yes** | **yes** |
| compiled binary, `BUN_BE_BUN=1`, cwd = design root (today's cell path) | **yes** | **yes** |
| `bun --no-env-file worker.ts`, cwd = design root | **yes** | no |
| `--config=<empty file> --no-env-file`, plain and compiled+`BUN_BE_BUN=1` | no | no |
| cwd = an empty directory, design root passed as argv only | no | no |
| `HOME=<dir with .bunfig.toml>`, cwd empty | no | — |

The build does not need its cwd. `metafileInputs` resolves Bun's relative input paths against `process.cwd()`, which is the worker's
own cwd, so it stays consistent wherever that is (`canvas-build.ts:98-104`, `canvas-lib-module.ts:132`).

## 2. Decision (recommended)

V1 becomes these five properties. Each is measured or directly testable.

1. **Pin the worker's Bun config. Cheap; land now, no infra change.**
   - `runWorker` launches `<bun> --config=<image/install-owned empty bunfig> --no-env-file <worker> …`.
   - `cwd` moves to an empty, install-owned directory (not the design root).
   - This closes the only code-execution seam found, whatever a future classifier change lets into the design root. It also closes a
     `.env` → `NAPI_RS_NATIVE_LIBRARY_PATH` native-library load (`workerEnv` forwards that variable only when the parent has it, so a
     dotenv could otherwise set it).
2. **Run the worker under its own uid** (`canvasbuild`, 10002), through a fixed-target helper with file caps `cap_setuid,cap_setgid=ep`:
   - owned `root:node`, mode `0750`;
   - no argument chooses the uid, so the caps cannot be turned into "become root";
   - it sets `PR_SET_NO_NEW_PRIVS` before `exec` (prototype below);
   - **fail closed**: in workspace mode, a helper failure fails the build and never falls back to the child's uid;
   - the worker's `HOME` becomes a throwaway directory;
   - the design root and `/maude` stay world-readable (the build must read them); nothing it needs is writable.
3. **Reap the build uid.**
   - After every build, and before the child (re)binds its port, kill every `canvasbuild` process (`run-as-builder /bin/kill -KILL -1`).
   - Measured: a detached grandchild survives a worker that exits normally. This is the "port takeover" leg of V1: a lingering process
     binding the child's port after a restart.
4. **Close the loopback.** A uid split does not stop the worker reaching `127.0.0.1:4399` as `owner` (measured). Either:
   - the hub authenticates its upstream with a secret only uid `node` can read (SF-1's option (b), which **becomes valid once (2) lands**,
     because env and memory are then unreadable), or
   - the helper also installs a seccomp filter that refuses `socket(AF_INET|AF_INET6)` to the worker.

   Recommend both: (b) for the R1 model, and seccomp so the build has no network at all.
5. **Take the tunnel token off argv.** `infra/cell/entrypoint.sh:116` passes `--token "$MAUDE_TUNNEL_TOKEN"`, and `/proc/<pid>/cmdline`
   is readable by every uid (measured cross-uid). Pass it as the `TUNNEL_TOKEN` env var instead (cloudflared reads it). Also
   `chmod 0700 /data`: the hub DB files are created with umask 022, so they are world-readable today (`ls -ld /data` → `drwxr-xr-x`).

### Rejected

- **`PR_SET_DUMPABLE=0` in the hub and child (V1 as written).**
  - Measured: it protects only the process that calls it. tini, the entrypoint shell and the tunnel supervisor hold the **same full
    container env** and stay readable.
  - Signals still land, and `/data`, `/repo` and the loopback stay open.
  - Node has no `prctl` without a native addon. In the Bun child it is one `bun:ffi` call, worth keeping only as defence in depth.
- **`hidepid=2`.** It hides other uids' processes, not same-uid ones, so it does nothing without a uid split, and with one it adds only
  argv hiding (fixed by property 5). It also needs a `/proc` remount (CAP_SYS_ADMIN), which a `USER node` container does not have and
  Cloudflare's runtime is not known to grant.
- **Dropping secrets from env after boot.** Measured useless: `delete process.env.X` in the hub leaves `/proc/<hub>/environ` intact,
  and tini and the shells keep copies.
- **Only "the hub authenticates its upstream"** (SF-1 is right): with today's same uid, its secret is readable from `/proc`.

### Alternative mechanism for (2), if file caps don't work on Cloudflare

The entrypoint starts as root:
1. It launches a **build broker** as `canvasbuild` via `setpriv --reuid/--regid --clear-groups`.
2. It drops itself to `node` before `exec node hub`.
3. The sandbox host sends build jobs over a unix socket that only `node` can open, and the broker spawns workers.

This needs no runtime capability. It costs a small job protocol, plus one more process to supervise.

## 3. Interface workers code against

```c
// infra/cell/run-as-builder.c (prototype, measured): static, root:node 0750, setcap cap_setuid,cap_setgid=ep
if (setgroups(0, NULL) || setresgid(10002,10002,10002) || setresuid(10002,10002,10002)) return 3;  // fail closed
prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0);
execv(argv[1], argv + 1);
```

Sandbox host contract (`canvas-build-sandbox.ts`):
- In a cell (`MAUDE_WORKSPACE_MODE=1`), `argv = [MAUDE_BUILD_AS (the helper), bun, '--config=' + EMPTY_BUNFIG, '--no-env-file', workerScript, designRoot, canvasAbs, …]`.
- Elsewhere, the same argv without the helper.
- `cwd = BUILD_CWD` (empty, install-owned), and `env = workerEnv()` with `HOME` = the throwaway directory.
- A missing or failing helper in a cell is a build failure of kind `runtime`, never a same-uid retry.

## 4. Tests that prove it

- **Unit (studio, fail-first):**
  - a design root holding `bunfig.toml` (`preload` writes a marker file) and `.env` (`FOO=x`) → after a real `buildInSandbox`, no marker
    exists and the worker saw no `FOO`;
  - the argv carries `--config` and `--no-env-file`;
  - `cwd` is not the design root.
- **Unit:** in workspace mode, with the helper path unset or failing, the build fails `runtime` and no unwrapped spawn happens.
- **Image lane (local Docker; the replica harness promoted to a script):** in the real cell image, code run from a worker build
  (injected through a test-only design root, never a shipped seam) observes:
  - uid ≠ the child's uid;
  - `/proc/1/environ` and `/proc/<hub>/environ` → EACCES;
  - `kill -0 <child>` → EPERM;
  - writes to `/data` and `/repo` → EACCES, and `/data` is unreadable;
  - `127.0.0.1:<child port>` → refused (seccomp) or 401 (upstream auth);
  - no `canvasbuild` process left 2 s after the build;
  - no secret in any `/proc/*/cmdline`.
- **Containment asserts** (owner-approved edits):
  - `assert-containment.sh`: exactly one file-capped binary, with exactly `cap_setuid,cap_setgid`, and no setuid files;
  - `check-containment.sh`: the sandbox host references the helper, `--no-env-file` and `--config=`, and never `cwd: designRoot`.
- **Canary on Cloudflare (owner-run):** the image-lane probe in one real cell; record `CapEff`, `NoNewPrivs` and the Yama value. This
  decides (2) versus the broker.

## 5. Follow-up tasks

| # | Task | Files owned | Done when |
| --- | --- | --- | --- |
| T1 | Pin Bun config and cwd for the worker | `apps/studio/canvas-build-sandbox.ts`, a new `apps/studio/test/canvas-build-config-seam.test.ts` | The planted `bunfig.toml`/`.env` test is red before the change and green after; the desktop build is unchanged; the sync + studio suites pass via `scripts/v2-test-lane.sh` |
| T2 | Helper + `canvasbuild` user + `/data` 0700 + reap-by-uid | `infra/cell/run-as-builder.c`, `infra/cell/Dockerfile` (owner approval) | A locally built cell image passes the image-lane probe rows for uid, environ, kill, writes and reap |
| T3 | Sandbox host uses the helper in workspace mode, fail closed, reaps after each build | `apps/studio/canvas-build-sandbox.ts` + test | The unit test for fail-closed and reap passes; a real canvas builds inside the T2 image |
| T4 | Seccomp: no inet sockets in the helper | `infra/cell/run-as-builder.c` | A real canvas still builds; the probe's loopback rows are refused |
| T5 | Tunnel token via env, not argv | `infra/cell/entrypoint.sh` (owner approval) | No `/proc/*/cmdline` contains the token, and the tunnel still connects (canary) |
| T6 | Upstream auth hub → child (SF-1 (b)) | `apps/hub/src/studio-child.mjs`, `apps/studio/access/request.ts` | The child refuses a vouch without the per-boot secret; the secret is in no env readable by `canvasbuild` |
| T7 | Image-lane probe + containment asserts | `scripts/`, `infra/cell/assert-containment.sh`, `scripts/check-containment.sh` (owner approval) | Red on today's image, green after T2–T5 |
| T8 | Cloudflare canary (owner-run) | — | `CapEff`, `NoNewPrivs` and Yama recorded; (2) or the broker chosen |

T1 does not depend on any other task. T3 depends on T2, T7 on T2–T5, and T8 decides whether T2 ships as file caps or as the broker.

## 6. What the owner must decide

1. **Amend the containment invariants (DDR-193 §2 / Phase 25 A1).** Today they read "empty env + allowlist + ceilings". V1 adds "the
   build runs as a separate, capability-less uid with no network, and leaves no process behind". The cell image gains one file-capped
   binary. *Recommended: yes.*
2. **Mechanism:** file-capped helper (measured on Docker, unmeasured on Cloudflare) or root-entrypoint broker. *Recommended: run the
   T8 canary first; default to the helper if `cap_setuid` survives there, the broker otherwise.*
3. **Fail-closed in cells:** no canvas builds if the helper is unavailable. *Recommended: yes. A same-uid fallback silently re-opens SF-1.*
4. **Rewrite V1's text in the grant note:** replace "`hidepid` or `PR_SET_DUMPABLE=0`" with properties 1–5 above. *Recommended: yes;
   the measurement shows the current wording passes while the secrets stay readable.*
5. **Self-hosters** run the same image and so get the same change. *Recommended: yes; no opt-out.*

Open question with a default: is Cloudflare's kernel Yama-enabled? It does not change the decision, because `environ` is readable
either way. *Default: assume no.*

## 7. T8 runbook — the Cloudflare canary (owner-run)

T2–T5 and T7 landed with the file-capped helper. Locally (Docker Desktop, arm64) the probe is red on today's image (12 of 15
rows; 14 with `--security-opt seccomp=unconfined`, where io_uring opens) and green on the new one (15 of 15, also unconfined).
Under `--security-opt no-new-privileges` every build fails closed (helper exit 65), as intended. What is unmeasured is Cloudflare.

1. Deploy the release that carries the helper to ONE canary cell only (the owner's own project), never the fleet.
2. Read that cell's boot log. The entrypoint prints one line for exactly this:
   `[cell] process: CapBnd: … NoNewPrivs: … Seccomp: … yama=…`, then either `build isolation ok` or
   `WARNING: build isolation unavailable`. Record `CapBnd` (bit 6 = setgid, bit 7 = setuid must be set), `NoNewPrivs`
   (must be 0) and the Yama value in this note.
3. Open a canvas in that cell. It must render. If it shows the error card with "canvas builds are unavailable", the helper is
   refused there.
4. Decide:
   - `build isolation ok`, and the canvas renders: the helper ships. Close V1.
   - `NoNewPrivs: 1`, or `CapBnd` without setuid/setgid: the file capabilities are dead on Cloudflare. Switch to the broker in §2.
     The entrypoint starts as root, runs the broker as `canvasbuild` via `setpriv`, and drops to `node` before `exec node hub`.
     The broker installs the same seccomp filter (`run-as-builder.c` `build_filter`).
     Until then, cells build no canvases (they fail closed). Roll the canary back if that is not acceptable.
5. Optional: the full probe in the canary. It needs `docker exec`, which a Cloudflare container does not offer. So the boot line
   plus a rendered canvas is the canary's evidence; the probe stays the local image-lane gate
   (`scripts/cell-build-isolation-probe.sh <image>`).
