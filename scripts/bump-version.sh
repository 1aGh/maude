#!/usr/bin/env bash
# Bumps version in package.json AND every plugin's .claude-plugin/plugin.json
# together. Use this instead of `npm version` so files never drift.
#
# Plugins covered:
#   - plugins/design/.claude-plugin/plugin.json
#   - plugins/design-video/.claude-plugin/plugin.json (the opt-in video plugin, DDR-249)
#   - plugins/flow/.claude-plugin/plugin.json
#
# Usage:
#   scripts/bump-version.sh patch       # 0.4.0 → 0.4.1
#   scripts/bump-version.sh minor       # 0.4.0 → 0.5.0
#   scripts/bump-version.sh major       # 0.4.0 → 1.0.0
#   scripts/bump-version.sh 1.2.3       # explicit version
#
# Release candidates (V2-2.0 — the prerelease channel; .ai/release-guide.md
# § "Release candidates"):
#   scripts/bump-version.sh 2.0.0-rc.1  # start an rc line (explicit — only you know
#                                       #   whether the next release is a patch, minor or major)
#   scripts/bump-version.sh rc          # 2.0.0-rc.1 → 2.0.0-rc.2
#   scripts/bump-version.sh promote     # 2.0.0-rc.2 → 2.0.0 (the stable release)
#
# The grammar is X.Y.Z or X.Y.Z-rc.N (N ≥ 1) and nothing else — scripts/release-kind.mjs,
# which the release workflows run, refuses everything outside it. An rc moves every
# manifest in lockstep like any release, but it does NOT rewrite the cell/render image
# tags in apps/{cells,render}/wrangler.toml (an rc never rolls the fleet, and those
# tags ARE the fleet instruction) and does NOT stamp pending What's New entries (they
# ship, stamped, with the stable release).
#
# After bumping, this script does NOT commit, tag, or push — review the diff,
# then run:
#   git commit -am "chore: release vX.Y.Z"
#   git tag -a "vX.Y.Z" -m "vX.Y.Z"    # ANNOTATED — see the note at the bottom
#   git push --follow-tags
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
PKG_PATH="$ROOT/package.json"
PLUGIN_PATHS=(
  "$ROOT/plugins/design/.claude-plugin/plugin.json"
  "$ROOT/plugins/design-video/.claude-plugin/plugin.json"
  "$ROOT/plugins/flow/.claude-plugin/plugin.json"
  "$ROOT/plugins/design/.codex-plugin/plugin.json"
  "$ROOT/plugins/design-video/.codex-plugin/plugin.json"
  "$ROOT/plugins/flow/.codex-plugin/plugin.json"
)
# The native desktop shell (Phase 32) ships under the same release line — its
# tauri.conf.json `version` drives the auto-updater's `{{current_version}}`, so it
# MUST move in lockstep with package.json + the plugin manifests.
TAURI_CONF_PATH="$ROOT/apps/desktop/src-tauri/tauri.conf.json"
# Per-platform sub-packages (Phase 3.4 / DDR-015) — versioned in lockstep with
# the main tarball because the main package's optionalDependencies pin them.
SUBPACKAGE_PATHS=(
  "$ROOT/packages/maude-darwin-arm64/package.json"
  "$ROOT/packages/maude-darwin-x64/package.json"
  "$ROOT/packages/maude-linux-x64/package.json"
  "$ROOT/packages/maude-linux-arm64/package.json"
  "$ROOT/packages/maude-linux-x64-musl/package.json"
  "$ROOT/packages/maude-linux-arm64-musl/package.json"
  "$ROOT/packages/maude-win32-x64/package.json"
)
# The two app manifests that a RUNNING process reads its own version from.
#
# Both were pinned at 0.0.0 as private workspace packages, which is why the
# hub's `/health` reported `0.0.0` — `readOwnVersion()` reads exactly this file,
# and the image copies it in as its own package.json. A version nobody can read
# off a live process is a version you have to reconstruct from CI logs, and
# that is what made the v0.57.0 stale-hub deploy take hand-probing to diagnose.
#
# Nothing depends on the 0.0.0 literal: neither pnpm-lock.yaml nor either
# bun.lock records a workspace root's own version (checked), and no package
# references these by version range.
APP_MANIFEST_PATHS=(
  "$ROOT/apps/studio/package.json"
  "$ROOT/apps/hub/package.json"
)

if [ $# -ne 1 ]; then
  echo "usage: $0 <patch|minor|major|X.Y.Z|X.Y.Z-rc.N|rc|promote>" >&2
  exit 2
fi

CURRENT=$(node -p "require('$PKG_PATH').version")

# X.Y.Z or X.Y.Z-rc.N — no leading zeros, N ≥ 1, no build metadata. The same
# grammar as scripts/release-kind.mjs (RELEASE_VERSION_RE); keep them together.
NUM='(0|[1-9][0-9]*)'
STABLE_RE="^${NUM}\.${NUM}\.${NUM}\$"
RC_RE="^${NUM}\.${NUM}\.${NUM}-rc\.([1-9][0-9]*)\$"

case "$1" in
  patch|minor|major)
    if [[ "$CURRENT" =~ $RC_RE ]]; then
      echo "error: package.json is on a release candidate ($CURRENT) — '$1' is ambiguous from here." >&2
      echo "       next rc:   $0 rc" >&2
      echo "       release:   $0 promote        (→ ${CURRENT%-rc.*})" >&2
      echo "       or name the version explicitly." >&2
      exit 2
    fi
    NEW=$(node -p "
      const [a,b,c] = '$CURRENT'.split('.').map(Number);
      const kind = '$1';
      kind === 'major' ? \`\${a+1}.0.0\` :
      kind === 'minor' ? \`\${a}.\${b+1}.0\` :
                         \`\${a}.\${b}.\${c+1}\`
    ")
    ;;
  rc|promote)
    if [[ ! "$CURRENT" =~ $RC_RE ]]; then
      echo "error: '$1' needs package.json to be on a release candidate, and $CURRENT is not a release candidate." >&2
      echo "       Start an rc line explicitly, e.g.: $0 X.Y.Z-rc.1" >&2
      exit 2
    fi
    BASE="${CURRENT%-rc.*}"
    if [ "$1" = "rc" ]; then
      N="${CURRENT##*-rc.}"
      NEW="${BASE}-rc.$((N + 1))"
    else
      NEW="$BASE"
    fi
    ;;
  *)
    if [[ ! "$1" =~ $STABLE_RE && ! "$1" =~ $RC_RE ]]; then
      echo "error: '$1' is not patch|minor|major|rc|promote, X.Y.Z, or X.Y.Z-rc.N (N ≥ 1)" >&2
      exit 2
    fi
    NEW="$1"
    ;;
esac

IS_RC=0
[[ "$NEW" =~ $RC_RE ]] && IS_RC=1

echo "$CURRENT → $NEW"

PATHS_JOINED=$(printf "'%s'," "$PKG_PATH" "${PLUGIN_PATHS[@]}" "${SUBPACKAGE_PATHS[@]}" "${APP_MANIFEST_PATHS[@]}" "$TAURI_CONF_PATH")
PATHS_JOINED="${PATHS_JOINED%,}"

node -e "
  const fs = require('fs');
  for (const p of [$PATHS_JOINED]) {
    if (!fs.existsSync(p)) continue; // sub-packages may be absent in early branches
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    j.version = '$NEW';
    // The main package pins its sub-packages via optionalDependencies — bump
    // those too so they always agree with the version we just wrote.
    if (j.optionalDependencies) {
      for (const k of Object.keys(j.optionalDependencies)) {
        if (k.startsWith('@1agh/maude-')) j.optionalDependencies[k] = '$NEW';
      }
    }
    fs.writeFileSync(p, JSON.stringify(j, null, 2) + '\n');
  }
"

# tauri.conf.json has short arrays (updater.endpoints / bundle.externalBin) that
# biome's formatter keeps on a single line, but the JSON.stringify writer above
# re-expands them onto multiple lines — which fails the `Lint (biome)` quality
# gate on EVERY release (regressed v0.38.1). Reformat it back to biome's style so
# the committed file stays clean. Best-effort: skip silently if biome is absent.
npx --no-install biome format --write "$TAURI_CONF_PATH" >/dev/null 2>&1 || true
# Same for every manifest the writer above touched: the Codex plugin manifests
# carry short arrays too (capabilities / defaultPrompt), and v1.3.1's release
# commit failed the gate on exactly those two files.
npx --no-install biome format --write "$PKG_PATH" "${PLUGIN_PATHS[@]}" "${SUBPACKAGE_PATHS[@]}" "${APP_MANIFEST_PATHS[@]}" >/dev/null 2>&1 || true

# The desktop crate's Cargo.toml is TOML, not JSON — bump its [package] version
# (drives env!("CARGO_PKG_VERSION") in the native About box) so it never drifts
# from tauri.conf.json. Only the first `version = "…"` (the [package] one) is touched.
CARGO_TOML_PATH="$ROOT/apps/desktop/src-tauri/Cargo.toml"
if [ -f "$CARGO_TOML_PATH" ]; then
  NEW="$NEW" node -e "
    const fs = require('fs');
    const p = '$CARGO_TOML_PATH';
    const s = fs.readFileSync(p, 'utf8');
    // The OLD value may itself be a prerelease (bumping FROM an rc), so the
    // match takes an optional -suffix; matching X.Y.Z alone would silently
    // leave Cargo.toml behind on every rc → rc / rc → stable bump.
    const out = s.replace(/^version = \"[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?\"/m, 'version = \"' + process.env.NEW + '\"');
    fs.writeFileSync(p, out);
  "
fi

# Cargo.lock records the workspace member's version too. Without this, the
# lockfile drifts after every release until the next cargo run rewrites it —
# outside the release commit, as a stray working-tree modification.
CARGO_LOCK_PATH="$ROOT/apps/desktop/src-tauri/Cargo.lock"
if [ -f "$CARGO_LOCK_PATH" ]; then
  NEW="$NEW" node -e "
    const fs = require('fs');
    const p = '$CARGO_LOCK_PATH';
    const s = fs.readFileSync(p, 'utf8');
    const out = s.replace(/(name = \"maude-desktop\"\nversion = )\"[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?\"/, '\$1\"' + process.env.NEW + '\"');
    fs.writeFileSync(p, out);
  "
fi

# The cloud fleet ships the same release line. The cell image tag in
# apps/cells/wrangler.toml IS the fleet instruction (the deploy repo, 1aGh/maude-deploy, builds and
# deploys exactly what it names, deriving from ghcr maude-hub:vX.Y.Z on a tag),
# so the bump rewrites it to maude-cell:v$NEW. The release tag then carries the
# WHOLE rollout — and because env is applied at container START and Cloudflare
# only rolls instances on a CONFIG change, the tag change is precisely what
# restarts every cell onto the new image (the v30/v31 lesson: a re-pushed image
# under an unchanged tag looks deployed and isn't running anywhere).
#
# A RELEASE CANDIDATE LEAVES BOTH IMAGE TAGS ALONE (V2-2.0). An rc tag never
# is deployed (1aGh/maude-deploy refuses it), so an rc-named tag here would be an
# instruction nothing executes — until the next manual dispatch of the deploy repo
# run with allow_rollback, which would roll the fleet onto rc code. The tags stay on the last
# stable release; `check-version-parity.sh` refuses an rc in them, and
# `promote` (the stable X.Y.Z) rewrites them as usual.
WRANGLER_TOML_PATH="$ROOT/apps/cells/wrangler.toml"
RENDER_TOML_PATH="$ROOT/apps/render/wrangler.toml"
AGENT_TOML_PATH="$ROOT/apps/agent/wrangler.toml"
if [ "$IS_RC" = 1 ]; then
  echo "[bump] release candidate: apps/{cells,render,agent}/wrangler.toml keep their stable image tags (an rc never rolls the fleet)"
fi
if [ "$IS_RC" = 0 ] && [ -f "$WRANGLER_TOML_PATH" ]; then
  NEW="$NEW" node -e "
    const fs = require('fs');
    const p = '$WRANGLER_TOML_PATH';
    const s = fs.readFileSync(p, 'utf8');
    const out = s.replace(/(\/maude-cell:)v[0-9A-Za-z.-]+\"/, '\$1v' + process.env.NEW + '\"');
    if (out === s && !s.includes('/maude-cell:v' + process.env.NEW + '\"')) {
      console.error('[bump] WARNING: no maude-cell image tag found in apps/cells/wrangler.toml');
    }
    fs.writeFileSync(p, out);
  "
  echo "[bump] apps/cells/wrangler.toml → maude-cell:v${NEW} (the release tag rolls the fleet)"
fi

# Same contract for the render service (DDR-230): the tag in
# apps/render/wrangler.toml is the rollout instruction the deploy repo (and render-image.yml) reads.
if [ "$IS_RC" = 0 ] && [ -f "$RENDER_TOML_PATH" ]; then
  NEW="$NEW" node -e "
    const fs = require('fs');
    const p = '$RENDER_TOML_PATH';
    const s = fs.readFileSync(p, 'utf8');
    const out = s.replace(/(\/maude-render:)v[0-9A-Za-z.-]+\"/, '\$1v' + process.env.NEW + '\"');
    if (out === s && !s.includes('/maude-render:v' + process.env.NEW + '\"')) {
      console.error('[bump] WARNING: no maude-render image tag found in apps/render/wrangler.toml');
    }
    fs.writeFileSync(p, out);
  "
  echo "[bump] apps/render/wrangler.toml → maude-render:v${NEW}"
fi

# Same contract for the cloud agent (DDR-253, Task 2.2): the three maude-agent-<provider> tags in
# apps/agent/wrangler.toml are the rollout instruction agent-image.yml checks and the deploy repo reads.
if [ "$IS_RC" = 0 ] && [ -f "$AGENT_TOML_PATH" ]; then
  NEW="$NEW" node -e "
    const fs = require('fs');
    const p = '$AGENT_TOML_PATH';
    const s = fs.readFileSync(p, 'utf8');
    const out = s.replace(/(\\/maude-agent-(?:claude|codex|gemini):)v[0-9A-Za-z.-]+\"/g, '\$1v' + process.env.NEW + '\"');
    const want = (s.match(/\\/maude-agent-(?:claude|codex|gemini):v/g) || []).length;
    if (want !== 3) {
      console.error('[bump] WARNING: expected 3 maude-agent image tags in apps/agent/wrangler.toml, found ' + want);
    }
    fs.writeFileSync(p, out);
  "
  echo "[bump] apps/agent/wrangler.toml → maude-agent-{claude,codex,gemini}:v${NEW}"
fi

# Stamp any pending What's New entries (version:null) with the new version + date.
# Not for a release candidate: rc testers already see pending entries (labelled
# "next"), and stamping them with an rc version would leave the stable release —
# the one most users install — with nothing to announce.
if [ "$IS_RC" = 1 ]; then
  echo "[whats-new] release candidate: pending entries stay pending until the stable release"
else
  node "$ROOT/scripts/stamp-whats-new.mjs" "$NEW"
fi

# Rebuild the committed client bundle at the NEW version.
#
# `build.ts` compiles the version in (`__MDCC_VERSION__` from package.json), so
# the moment the version moves, the committed dist/client.bundle.js is stale by
# exactly that string — and CI's release build, which regenerates it, would ship
# an artifact nobody reviewed. That is not hypothetical: the desktop app opened
# to a blank window in v0.51.1 and v0.52.0 because the shipped bundle was never
# the committed one. Rebuilding here keeps them the same object, which is what
# the "built client bundle matches the committed one" CI gate asserts.
#
# Release-minified deliberately (never a dev build — 14 MB vs 2 MB), and
# MAUDE_SKIP_RUNTIME_BUILD=1 so the committed dist/runtime/*.js stay untouched.
if command -v bun >/dev/null 2>&1; then
  # The bun that rebuilds MUST be the one `.bun-version` pins, because bun's
  # minifier output is not stable across releases and CI regenerates this file
  # with the pinned version and refuses the release if the bytes differ
  # ("built client bundle matches the committed one"). Rebuilding with whatever
  # bun happens to be on PATH produces a bundle that is correct in content and
  # wrong in bytes — and nothing says so until the tag is already pushed and
  # the desktop gate blocks npm publish. That is exactly how v1.4.4 shipped
  # seven platform sub-packages and no root tarball.
  PINNED=$(cat "$ROOT/.bun-version" 2>/dev/null || echo "")
  HAVE=$(bun --version 2>/dev/null || echo "")
  if [ -n "$PINNED" ] && [ "$HAVE" != "$PINNED" ]; then
    echo "[bump] ERROR: bun $HAVE is on PATH, but .bun-version pins $PINNED." >&2
    echo "[bump]        A bundle built with the wrong bun is byte-different from" >&2
    echo "[bump]        the one CI builds, and the release fails AFTER the tag" >&2
    echo "[bump]        is pushed. Install the pinned version, then re-run:" >&2
    echo "[bump]          mise install bun@${PINNED}   # or your version manager" >&2
    echo "[bump]          mise use bun@${PINNED}" >&2
    exit 1
  fi
  # Braces are load-bearing: a multibyte character straight after `$NEW` gets
  # swallowed into the variable name and `set -u` kills the release mid-bump.
  echo "[bump] rebuilding the client bundle at ${NEW} with bun ${HAVE} (pinned)..."
  (cd "$ROOT/apps/studio" && MAUDE_SKIP_RUNTIME_BUILD=1 bun run build.ts --release >/dev/null)
  echo "[bump] dist/client.bundle.js + dist/styles.css rebuilt — commit them with the bump"
else
  echo "[bump] WARNING: bun not on PATH — dist/client.bundle.js still carries the OLD version." >&2
  echo "[bump]          Run this before committing, or CI will refuse the release:" >&2
  echo "[bump]            cd apps/studio && MAUDE_SKIP_RUNTIME_BUILD=1 bun run build.ts --release" >&2
fi

# Regenerate the site's generated content at the NEW version.
#
# Same class of staleness as the client bundle above: `site/lib/stats.json` bakes
# `"version": "vX.Y.Z"`, so the bump alone makes it stale and quality.yml's
# "Site generated content drift" step — which regenerates and diffs — goes red on
# the release commit itself. (An older fix made `publishedDate` stable; it never
# covered the version field, and a memory summarising it as "permanently fixed"
# is exactly how v0.53.2 shipped with a red gate and needed a follow-up commit.)
# Regenerating here makes the release commit self-consistent.
if command -v pnpm >/dev/null 2>&1; then
  echo "[bump] regenerating site reference + stats at ${NEW}..."
  (cd "$ROOT" && pnpm --filter @maude/site gen:reference >/dev/null 2>&1 || true)
  (cd "$ROOT" && pnpm --filter @maude/site gen:stats >/dev/null 2>&1 || true)
  echo "[bump] site/lib/stats.json regenerated — commit it with the bump"
else
  echo "[bump] WARNING: pnpm not on PATH — site/lib/stats.json still carries the OLD version." >&2
  echo "[bump]          Run before committing or quality.yml reds on the release commit:" >&2
  echo "[bump]            pnpm --filter @maude/site gen:reference && pnpm --filter @maude/site gen:stats" >&2
fi

"$ROOT/scripts/check-version-parity.sh"

# Every relative import in a tracked file must have a tracked target. In a
# Syncthing tree with concurrent sessions, a `git add` of a SHARED file can
# carry another session's in-flight import into main while the module stays
# untracked — green locally, fatal in CI, and it killed the whole v0.51.0
# binary + desktop matrix twice before this check existed.
"$ROOT/scripts/check-import-coherence.sh"

echo ""
echo "Review the diff, then:"
echo "  git commit -am 'chore: release v$NEW'"
echo "  git tag -a \"v$NEW\" -m \"v$NEW\""
echo "  git push --follow-tags"
echo ""
# The annotated form is not a style preference. `git push --follow-tags` pushes
# ANNOTATED tags only, so a lightweight `git tag v$NEW` stays local and NO
# release workflow fires — the release looks done (main is pushed, the bump is
# committed) and nothing is published or deployed. This printed the wrong form
# for the whole life of the script while .ai/release-guide.md printed the right
# one; two surfaces out of three said "lightweight", and that is how a release
# reached main with the tag still sitting on the laptop.
echo "  (annotated -a -m is required — 'git push --follow-tags' only pushes annotated"
echo "   tags; a lightweight 'git tag v$NEW' silently stays local and nothing fires)"
if [ "$IS_RC" = 1 ]; then
  echo ""
  echo "  Release candidate: the tag runs build-binaries (npm dist-tag 'next') and"
  echo "  build-desktop (a PRERELEASE GitHub release, offered only to rc installs)."
  echo "  It does not touch npm 'latest', the hub image, the cloud fleet or render."
  echo "  See .ai/release-guide.md § Release candidates."
fi
