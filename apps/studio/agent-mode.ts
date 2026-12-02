// agent-mode.ts — the agent entry (`agent-main.ts`) (plan feature-cloud-cell-agent-byok, Task 2.3; DDR-253).
//
// The same compiled binary as a project server (DDR-009), in the mode that runs inside the agent
// container next to a cloud cell: no studio UI, no canvas origin, no `.design/` precondition, no
// `_server.json`, no watcher, no sync. It does three things:
//
//   1. refuses to boot unless its environment is the secret-free allow-list (agent-mode/env.ts);
//   2. fills a scratch checkout from the cell (agent-mode/checkout.ts) and runs the EXISTING ACP
//      bridge over it for the session's provider, writing the agent's edits back through the cell's
//      doors when a turn ends (agent-mode/session.ts);
//   3. exposes ACP on one authenticated WebSocket the cell relay alone can use
//      (agent-mode/relay-server.ts).
//
// It holds no real key and no token. The provider CLI gets a placeholder key and a base URL on an
// intercepted internal host; the egress gate in apps/agent adds the person's key and the session's
// agent token (DDR-253 §1, B0 amendment). `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` rides along on the
// adapter env as the second layer (acp/agents/chat-key.ts).
//
// Reached only from its own entry point, `agent-main.ts` ("the agent entry"). server.ts and every module
// the desktop or cloud server build reaches never import it, so the cloud cell's binary holds no agent
// code and cloud-build.ts / check-cloud-binary.sh are untouched.

import { mkdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { agentById } from './acp/agents/catalog.ts';
import { resolveAgentBin } from './acp/agents/discover.ts';
import { resolveSessionPlugins } from './acp/plugin-bootstrap.ts';
import { setAgentModeCodexHome } from './acp/policy/codex-home.ts';
import { setAgentModeGeminiSystemSettings } from './acp/policy/launch-gemini.ts';
import { createCellClient, type FetchLike } from './agent-mode/cell-client.ts';
import {
  type AgentEnvConfig,
  type AgentProvider,
  readAgentEnv,
  sanitizedProcessEnv,
} from './agent-mode/env.ts';
import {
  agentCodexHome,
  agentGitEnv,
  claudeUserEnv,
  ensureLayout,
  GateConfigMissingError,
  GEMINI_SYSTEM_SETTINGS,
  PROVIDER_INTERNAL_HOST,
  ProviderNotWiredError,
  pointProviderAtGate,
  rebuildMaudeShim,
  resetAgentHomeStartup,
  resetAgentWorkStartup,
  resetClaudeUserConfig,
  resetCodexHomeStartup,
  resetGeminiStartup,
  type SessionLayout,
  sessionLayout,
  WIRED_PROVIDERS,
} from './agent-mode/provider.ts';
import { startRelayChannel } from './agent-mode/relay-server.ts';
import { type AgentSession, createAgentSession } from './agent-mode/session.ts';
import { setChatKey, setClaudeApiKey } from './generation/keys.ts';

export class AgentBootRefused extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly names: string[] = []
  ) {
    super(message);
    this.name = 'AgentBootRefused';
  }
}

export interface StartAgentOptions {
  /** The environment to judge. Default `process.env`. */
  env?: Record<string, string | undefined>;
  /**
   * Replace `process.env` with the allow-listed environment (the default for the real boot). The
   * ACP bridge spawns the agent from `process.env`, so this is what makes the child's env hold only
   * the placeholder. Tests that must not disturb the runner pass `false` and read `childEnvBase`.
   */
  applyToProcess?: boolean;
  /** Bind address. Default `0.0.0.0` (the container's own netns); tests use loopback. */
  hostname?: string;
  /** Port override (0 = any free one). Default: `MAUDE_AGENT_PORT`, else 8080. */
  port?: number;
  /** Test seam: the cell's `fetch`. */
  fetch?: FetchLike;
  /** Test seam: a bridge over a mock adapter. */
  makeBridge?: Parameters<typeof createAgentSession>[0]['makeBridge'];
  /** Test seam: the real `maude` the window-verb shim hands other commands to. */
  realMaude?: string | null;
  /** Test seam: the image's agent state folder (default `/var/lib/maude-agent`); Codex's home lives in it. */
  agentStateRoot?: string;
  /** Test seam: Codex's system config (default `/etc/codex/config.toml`, the image's read-only layer). */
  codexSystemConfig?: string;
  /** Test seam: Gemini's system settings (default `/etc/gemini-cli/settings.json`, the image's read-only layer). */
  geminiSystemSettings?: string;
  /** Test seam: how long a turn's writeback waits for the relay's `reads-ack` (default 5 s). */
  reportAckMs?: number;
}

export interface AgentHandle {
  config: AgentEnvConfig;
  port: number;
  session: AgentSession;
  /** The env the process keeps (what the ACP child starts from, before the bridge's own scrub). */
  childEnvBase: Record<string, string>;
  stop(): Promise<void>;
}

/** What the repair needs besides HOME: the session's folders, the real `maude` of the shim, Codex's home. */
export interface AgentRepairScope {
  layout: SessionLayout;
  /** The real `maude` the shim hands other commands to; null writes no shim. */
  realMaude: string | null;
  /** Codex's `CODEX_HOME` (`agentCodexHome`); Codex only. */
  codexHome?: string | null;
  /**
   * The files the checkout placed (absolute paths), or null while it is not filled (S2 run 6 R6-S1): an
   * instruction file below the working folder that is not one of them is the agent's own and is removed. Absent: no
   * such sweep (a caller without a checkout).
   */
  keepFiles?: () => ReadonlySet<string> | null;
}

/**
 * What puts everything the agent can write and a vendor CLI loads at start back to what Maude wrote, for EVERY
 * provider (S2 run 3 R3-S2, run 4 R4-S3): the shell start-up files and global tool config a shell call could
 * plant (`resetAgentHomeStartup`), the working folder's `.git` / `.env` / `.gemini` / `.agents` / `.codex`
 * (`resetAgentWorkStartup`), the folder the agent's PATH starts with (`rebuildMaudeShim`), and per provider:
 * Claude's user layer on top (S2 run 2 R-S2: `resetClaudeUserConfig`, which keeps the CLI's live state file
 * between turns), Codex's home (skills, prompts, roles, `config.toml`) and Gemini's memory and trust list.
 * Run before every adapter spawn and around every turn (`session.ts`). Returns true when the running adapter must be
 * replaced (Codex's helper folder was not what Codex made, S2 run 6 R6-S3); the session does that before the next prompt.
 */
export function agentHomeRepair(
  provider: AgentProvider,
  home: string,
  scope?: AgentRepairScope
): (when: 'spawn' | 'turn') => boolean {
  return (when) => {
    let restart = false;
    resetAgentHomeStartup(home);
    if (scope) {
      resetAgentWorkStartup(scope.layout, home, scope.keepFiles?.());
      rebuildMaudeShim(scope.layout, scope.realMaude);
    }
    if (provider === 'claude')
      resetClaudeUserConfig(home, claudeUserEnv(PROVIDER_INTERNAL_HOST.claude), {
        live: when === 'turn',
      });
    if (provider === 'codex' && scope?.codexHome)
      restart = resetCodexHomeStartup(scope.codexHome, { when });
    if (provider === 'gemini') resetGeminiStartup(home);
    return restart;
  };
}

/** A scratch HOME: the one the supervisor gave us if it is a real directory, else a private one. */
function homeFor(env: Record<string, string>, session: string): string {
  const given = env.HOME;
  try {
    if (given && statSync(given).isDirectory()) return given;
  } catch {
    /* fall through */
  }
  const dir = join(tmpdir(), `maude-agent-home-${session}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export async function startAgentMode(opts: StartAgentOptions = {}): Promise<AgentHandle> {
  const raw = opts.env ?? process.env;
  const verdict = readAgentEnv(raw);
  if (!verdict.ok) throw new AgentBootRefused(verdict.code, verdict.message, verdict.names);
  const { config } = verdict;
  if (!WIRED_PROVIDERS.has(config.provider))
    throw new AgentBootRefused(
      'provider-not-wired',
      new ProviderNotWiredError(config.provider).message
    );

  const kept = sanitizedProcessEnv(raw, config.provider);
  const home = homeFor(kept, config.session);
  kept.HOME = home;
  kept.XDG_CONFIG_HOME = join(home, '.config');
  const layout = sessionLayout(home, config.session);
  // No global or system git config for the agent or anything it starts (S2 run 3 R3-S2), the settings of a
  // repository's own config that name a program pinned off, and no search for a repository above the session
  // folder (S2 run 4 R4-S3).
  Object.assign(kept, agentGitEnv(layout.root));
  // Gemini's system settings, the layer that outranks everything the agent can write, pinned in the process env
  // too: a dotenv never replaces a variable that is already set (S2 run 4 R4-S3c, measured on the pinned 0.66).
  if (config.provider === 'gemini')
    kept.GEMINI_CLI_SYSTEM_SETTINGS_PATH = opts.geminiSystemSettings ?? GEMINI_SYSTEM_SETTINGS;

  ensureLayout(layout);
  const realMaude = opts.realMaude !== undefined ? opts.realMaude : (Bun.which('maude') ?? null);
  const shimDir = rebuildMaudeShim(layout, realMaude);
  if (shimDir) kept.PATH = `${shimDir}:${kept.PATH ?? '/usr/local/bin:/usr/bin:/bin'}`;

  if (opts.applyToProcess !== false) {
    for (const k of Object.keys(process.env)) if (!(k in kept)) delete process.env[k];
    Object.assign(process.env, kept);
  }

  // The placeholder goes where the bridge reads a chat key at spawn; the base URL where the provider
  // CLI reads it (provider.ts). Both are constants, not secrets.
  const targetEnv: Record<string, string | undefined> =
    opts.applyToProcess === false ? kept : process.env;
  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = kept.XDG_CONFIG_HOME;
  try {
    pointProviderAtGate(
      config.provider,
      home,
      targetEnv,
      {
        setPlaceholderKey: (provider: AgentProvider, value: string) => {
          if (provider === 'claude') setClaudeApiKey(value, true);
          else setChatKey(provider, value);
        },
      },
      {
        codexSystemConfig: opts.codexSystemConfig,
        geminiSystemSettings: opts.geminiSystemSettings,
      }
    );
  } catch (err) {
    if (err instanceof GateConfigMissingError)
      throw new AgentBootRefused('gate-config-missing', err.message);
    throw err;
  } finally {
    if (opts.applyToProcess === false) {
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
    }
  }

  const descriptor = agentById(config.provider);
  if (!descriptor)
    throw new AgentBootRefused('bad-provider', `no agent descriptor for ${config.provider}`);
  let plugins: ReturnType<typeof resolveSessionPlugins> = [];
  if (descriptor.policy === 'claude-meta') {
    try {
      plugins = resolveSessionPlugins();
    } catch {
      plugins = [];
    }
  }

  // Codex's home lives outside `/tmp` and `.config/maude`, which its Linux sandbox masks (see
  // `setAgentModeCodexHome`). Claude and Gemini keep theirs in HOME.
  if (config.provider === 'codex')
    setAgentModeCodexHome(agentCodexHome(layout, opts.agentStateRoot));
  // Gemini's SYSTEM settings are the root-owned image file, not the copy in HOME the agent's uid can
  // rewrite (S2 B-2; pointProviderAtGate has just checked it holds the locks).
  if (config.provider === 'gemini')
    setAgentModeGeminiSystemSettings(opts.geminiSystemSettings ?? GEMINI_SYSTEM_SETTINGS);

  const client = createCellClient({ baseUrl: config.cellUrl, fetch: opts.fetch });
  let placed: () => ReadonlySet<string> | null = () => null;
  const session = createAgentSession({
    config,
    layout,
    client,
    descriptor,
    agentBin:
      descriptor.policy === 'claude-meta' ? undefined : (resolveAgentBin(descriptor) ?? undefined),
    plugins,
    makeBridge: opts.makeBridge,
    reportAckMs: opts.reportAckMs,
    // The size of each engine recording, for the image gate: after a session is created the record must hold at least
    // one engine process below the adapter (S2 run 6 D6-1). Counts only, no names.
    onEngineRecorded: (r) =>
      console.log(
        `[agent] engine recorded: ${r ? `${r.pids.size - 1} below the adapter` : 'none'}`
      ),
    // S2 run 2 R-S2 / run 3 R3-S2: the agent's HOME is put back before every adapter spawn and around every
    // turn, not once at boot (the agent can write it, and the CLI applies a change live). Every provider.
    repairConfig: agentHomeRepair(config.provider, home, {
      layout,
      realMaude,
      codexHome: config.provider === 'codex' ? agentCodexHome(layout, opts.agentStateRoot) : null,
      keepFiles: () => placed(),
    }),
  });
  placed = () => session.placedFiles();
  const relay = startRelayChannel({
    port: opts.port ?? config.port,
    hostname: opts.hostname,
    canPair: () => !session.agentStarted,
    hello: () => session.hello(),
    onFrame: (frame) => session.onFrame(frame),
    onAttach: (send) => session.attach(send),
  });

  return {
    config,
    port: relay.port,
    session,
    childEnvBase: kept,
    async stop() {
      relay.stop();
      await session.stop();
      if (config.provider === 'codex') setAgentModeCodexHome(null);
      if (config.provider === 'gemini') setAgentModeGeminiSystemSettings(null);
    },
  };
}

/** The agent entry's boot (`agent-main.ts`): boot, or refuse loudly (exit 78, the entrypoint's own refusal code). */
export async function runAgent(): Promise<void> {
  let handle: AgentHandle;
  try {
    handle = await startAgentMode();
  } catch (err) {
    if (err instanceof AgentBootRefused) {
      console.error(`[agent] ${err.message}`);
      process.exit(78);
    }
    throw err;
  }
  console.log(
    `[agent] session ${handle.config.session} (${handle.config.provider}) on :${handle.port}`
  );
  const exit = () => {
    void handle.stop().finally(() => process.exit(0));
  };
  process.on('SIGTERM', exit);
  process.on('SIGINT', exit);
}
