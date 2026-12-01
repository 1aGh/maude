#!/usr/bin/env bash
# Build the agent entry (agent-main.ts) into a standalone binary: dist-agent/maude-agent.
#   scripts/build-agent.sh [bun-target]      default bun-linux-x64
# Or run it from the frozen-installed studio sources without compiling: `bun apps/studio/agent-main.ts`.
# Separate from build.ts on purpose: the desktop and cloud server binaries must never contain agent code.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
TARGET="${1:-bun-linux-x64}"
mkdir -p dist-agent
bun build --compile --target="$TARGET" agent-main.ts --outfile dist-agent/maude-agent
echo "built apps/studio/dist-agent/maude-agent ($TARGET)"
