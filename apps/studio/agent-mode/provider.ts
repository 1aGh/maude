// agent-mode/provider.ts — how one session's agent is pointed at the egress gate, and what the
// agent's shell sees of Maude.
//
// B0 decision 1: the container is secret-free. The agent's provider CLI gets a placeholder key and a
// base URL on an INTERCEPTED internal host; the gate (apps/agent) adds the person's key and the
// agent token on the way out. This file builds exactly that, inside the session's scratch HOME,
// through the mechanisms the ACP bridge already has — it adds nothing to the bridge:
//
//   claude  the placeholder rides the existing chat-key slot (`setClaudeApiKey`, acp/agents/chat-key.ts
//           injects it into the adapter's env AFTER the shared scrub, with CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1);
//           the base URL is `env` in the user settings the session reads (`settingSources: ['user']`) —
//           the shared scrub drops every ANTHROPIC_* from the inherited env, so settings is the one
//           door a non-secret base URL has without touching the bridge.
//   gemini  the placeholder in the chat-key slot; `GOOGLE_GEMINI_BASE_URL` in the process env (the
//           scrub does not drop it; the conformance probe points Gemini at a base URL the same way).
//   codex   the placeholder in the chat-key slot (OPENAI_API_KEY + the api-key login request, chat-key.ts);
//           the PROVIDER is the image's own system config, `/etc/codex/config.toml` (root-owned, so the
//           agent's shell cannot rewrite it, S1 A-S1): `model_provider = "maude_gate"` with
//           `base_url = http://openai.internal/v1`. The Maude-owned CODEX_HOME the bridge rewrites at every
//           spawn (acp/policy/codex-home.ts) names no provider, and the launch policy's CODEX_CONFIG
//           (acp/policy/launch-codex.ts) does not either, so the system layer is what the session runs on
//           (measured by the conformance probe). The boot REFUSES a Codex session whose system config
//           does not name the gate: without it Codex would send the placeholder to api.openai.com.
//           `MODEL_PROVIDER` rides the process env as the second statement of the same fact (codex-acp
//           passes it to the thread start; the scrub keeps it).
//
// Nothing here is a secret: the placeholder is a constant and the hosts are internal names. The
// real credentials never exist in this container.

import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { type AgentProvider, PLACEHOLDER_KEY } from './env.ts';

/** The intercepted internal host each provider's gate route answers on (apps/agent registers them). */
export const PROVIDER_INTERNAL_HOST: Readonly<Record<AgentProvider, string>> = Object.freeze({
  claude: 'http://anthropic.internal',
  codex: 'http://openai.internal',
  gemini: 'http://gemini.internal',
});

/** Providers whose gate wiring exists. */
export const WIRED_PROVIDERS: ReadonlySet<AgentProvider> = new Set<AgentProvider>([
  'claude',
  'codex',
  'gemini',
]);

/** The model provider id Codex's system config names for the gate (infra/agent/config/codex/codex/config.toml). */
export const CODEX_GATE_PROVIDER = 'maude_gate';
/** Where the image keeps it: Codex's system layer, on a read-only path. */
export const CODEX_SYSTEM_CONFIG = '/etc/codex/config.toml';

/**
 * What is wrong with a Codex system config that is supposed to point the session at the gate, or null.
 * Line-level, not a TOML parser: the file is ours (two dozen lines, no inline tables), and the conformance
 * probe proves Codex really behaves as it says.
 */
export function codexGateConfigProblem(toml: string): string | null {
  const lines = toml.split('\n').map((l) => l.replace(/\s+#.*$/, '').trim());
  const top = lines.slice(
    0,
    Math.max(
      0,
      lines.findIndex((l) => l.startsWith('['))
    ) || lines.length
  );
  if (!top.includes(`model_provider = "${CODEX_GATE_PROVIDER}"`))
    return `it does not set model_provider = "${CODEX_GATE_PROVIDER}"`;
  const at = lines.indexOf(`[model_providers.${CODEX_GATE_PROVIDER}]`);
  if (at === -1) return `it has no [model_providers.${CODEX_GATE_PROVIDER}] table`;
  const rest = lines.slice(at + 1);
  const end = rest.findIndex((l) => l.startsWith('['));
  const table = end === -1 ? rest : rest.slice(0, end);
  const want = `base_url = "${PROVIDER_INTERNAL_HOST.codex}/v1"`;
  if (!table.includes(want)) return `its ${CODEX_GATE_PROVIDER} provider does not use ${want}`;
  if (!table.includes('supports_websockets = false'))
    return `its ${CODEX_GATE_PROVIDER} provider must set supports_websockets = false`;
  return null;
}

export class GateConfigMissingError extends Error {
  constructor(
    readonly provider: AgentProvider,
    problem: string
  ) {
    super(
      `the ${provider} agent would not reach the egress gate: ${problem}. Refusing to boot rather than let it call its vendor directly.`
    );
    this.name = 'GateConfigMissingError';
  }
}

export class ProviderNotWiredError extends Error {
  constructor(readonly provider: AgentProvider) {
    super(
      `the ${provider} agent is not wired to the egress gate; only ${[...WIRED_PROVIDERS].join(', ')} boot`
    );
    this.name = 'ProviderNotWiredError';
  }
}

/** One session's folders. Transcripts and the agent's own state live OUTSIDE the checkout (A-N3). */
export interface SessionLayout {
  /** The scratch root of this person-session: `<HOME>/.maude-agent/<session>`. */
  root: string;
  /** The checkout the agent works in (the bridge's repoRoot). */
  work: string;
  /** Chat transcript + session store, for resume. Never inside `work`, so never written back. */
  chat: string;
  /** `maude` shim dir, first on the agent's PATH. */
  bin: string;
}

export function sessionLayout(home: string, session: string): SessionLayout {
  const root = join(home, '.maude-agent', session);
  return { root, work: join(root, 'work'), chat: join(root, 'chat'), bin: join(root, 'bin') };
}

/**
 * Where the sidecar image keeps the one folder the agent's uid may write besides `/work` and its per-boot
 * HOME (infra/agent/Dockerfile): outside `/tmp` (masked by the Linux permission profile), outside `/home`
 * and outside every credential folder.
 */
export const AGENT_STATE_ROOT = '/var/lib/maude-agent';

/**
 * The folder Codex runs with as CODEX_HOME in a cloud session (`setAgentModeCodexHome`). Codex starts its
 * sandbox helper from `$CODEX_HOME/tmp/arg0-linux/…`, so this must stay visible inside the sandbox: not
 * under `/tmp` (the scratch HOME's place), not under `.config/maude` (credentials). The image provides
 * `AGENT_STATE_ROOT`; where it does not exist (a test, a local harness without the image) the session's
 * own scratch root stands in, which is no worse than before and runs no Linux sandbox there.
 */
export function agentCodexHome(
  layout: SessionLayout,
  stateRoot: string = AGENT_STATE_ROOT
): string {
  try {
    accessSync(stateRoot, fsConstants.W_OK | fsConstants.X_OK);
    return join(stateRoot, 'codex-home');
  } catch {
    return join(layout.root, 'codex-home');
  }
}

/** Make the folders, owner-only (the agent runs as the same user, but nothing else may traverse). */
export function ensureLayout(l: SessionLayout): void {
  for (const dir of [l.root, l.work, l.chat, l.bin])
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(l.root, 0o700);
}

/** Merge `patch` into `<home>/.claude/settings.json` `env` (a missing or unreadable file is a fresh one). */
function mergeClaudeSettingsEnv(home: string, patch: Record<string, string>): void {
  const dir = join(home, '.claude');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'settings.json');
  let cur: { env?: Record<string, string> } & Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) cur = parsed;
  } catch {
    /* none yet */
  }
  const env = { ...(cur.env && typeof cur.env === 'object' ? cur.env : {}), ...patch };
  writeFileSync(file, `${JSON.stringify({ ...cur, env }, null, 2)}\n`, { mode: 0o600 });
}

/**
 * Point `provider` at its gate host inside this session's HOME and the process env. Returns the
 * non-secret env facts it set (for the boot log and tests). Throws `ProviderNotWiredError` for a
 * provider with no wiring.
 *
 * `store` holds the placeholder into the chat-key slot the bridge reads at spawn
 * (`generation/keys.ts`); injected so a test needs no key file and the cloud build, which stubs that
 * module, never reaches it.
 */
export function pointProviderAtGate(
  provider: AgentProvider,
  home: string,
  env: Record<string, string | undefined>,
  store: { setPlaceholderKey(provider: AgentProvider, value: string): void },
  opts: { codexSystemConfig?: string } = {}
): { baseUrl: string } {
  if (!WIRED_PROVIDERS.has(provider)) throw new ProviderNotWiredError(provider);
  const baseUrl = PROVIDER_INTERNAL_HOST[provider];
  if (provider === 'codex') {
    // Before the placeholder is stored or anything is set: a session that cannot reach the gate must
    // not start. The system config is the one place the agent's shell cannot rewrite.
    const file = opts.codexSystemConfig ?? CODEX_SYSTEM_CONFIG;
    let text: string | null = null;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      text = null;
    }
    const problem = text === null ? `${file} is missing` : codexGateConfigProblem(text);
    if (problem) throw new GateConfigMissingError('codex', problem);
  }
  store.setPlaceholderKey(provider, PLACEHOLDER_KEY);
  if (provider === 'claude') {
    // Vendor auto-update and telemetry off (D-S10); the base URL is the gate's internal host.
    mergeClaudeSettingsEnv(home, {
      ANTHROPIC_BASE_URL: baseUrl,
      DISABLE_AUTOUPDATER: '1',
      DISABLE_TELEMETRY: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    });
  } else if (provider === 'gemini') {
    env.GOOGLE_GEMINI_BASE_URL = baseUrl;
  } else {
    env.MODEL_PROVIDER = CODEX_GATE_PROVIDER;
  }
  return { baseUrl };
}

// ----------------------------------------------------------------- window verbs

/**
 * `maude design <verb>` verbs that drive a running studio WINDOW (the capture engine, the live
 * server, the browser). A cloud session has none: the agent's own shell must hear "desktop only"
 * rather than a connection error it would retry. File-only verbs (prep, slug, svg-optimize,
 * read-annotations, canvas-rects, asset-sweep, …) are not listed and run as ever.
 *
 * This is a courtesy to the agent, not a boundary: the real `maude` answers the same verbs with
 * "no studio running", and every credential and route is held by the cell and the gate, not here.
 */
export const WINDOW_VERBS: readonly string[] = Object.freeze([
  // the running studio window
  'open',
  'history',
  'trash',
  'comments',
  'exports',
  'runs',
  'logs',
  'sync',
  'captions',
  'cut-words',
  'cut-to-beat',
  'beats',
  'reel-place',
  'ds',
  'canvas-errors',
  'canvas-source',
  'chat-open',
  'status',
  'curl-local',
  // a browser or a live server
  'screenshot',
  'smoke',
  'perf',
  'visual-sanity',
  'draw-proof',
  'agent-browser-safe',
  'photo-bg-remove',
  'serve',
  'server-up',
  'runtime-health',
]);

/** What follows `maude design <verb>` in the answer. No quote, `$` or backtick: it sits inside the shim's double quotes. */
const DESKTOP_ONLY_TAIL =
  'is desktop only: this cloud session has no studio window or browser. Edit the canvas files directly; the people on the project see the result when this turn ends.';
export const DESKTOP_ONLY_MESSAGE = (verb: string) => `maude design ${verb} ${DESKTOP_ONLY_TAIL}`;

/** Whether `maude design <verb>` is a window verb (`ds upgrade`-style sub-verbs match by their head). */
export function isWindowVerb(verb: string): boolean {
  return WINDOW_VERBS.includes(verb);
}

const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * A `maude` that answers a window verb "desktop only" (exit 2) and hands every other command to
 * the real binary. `realMaude` null → no shim is written (nothing to hand over to).
 */
export function maudeShimScript(realMaude: string): string {
  const verbs = WINDOW_VERBS.join('|');
  return `#!/bin/sh
# agent-mode: window verbs have no window in a cloud session.
if [ "$1" = "design" ]; then
  case "$2" in
    ${verbs})
      echo "maude design $2 ${DESKTOP_ONLY_TAIL}" >&2
      exit 2 ;;
  esac
fi
exec ${shQuote(realMaude)} "$@"
`;
}

/** Write the shim and return the dir to put first on PATH, or null when there is no real maude. */
export function installMaudeShim(layout: SessionLayout, realMaude: string | null): string | null {
  if (!realMaude) return null;
  const file = join(layout.bin, 'maude');
  writeFileSync(file, maudeShimScript(realMaude), { mode: 0o755 });
  return layout.bin;
}
