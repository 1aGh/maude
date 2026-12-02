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

import { randomBytes } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  type Dirent,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

import { maudeAgentHomePath } from '../acp/policy/agent-home.ts';
import { CODEX_HOME_FOREIGN, MAUDE_CODEX_CONFIG_TOML } from '../acp/policy/codex-home.ts';
import { GEMINI_HOME_FOREIGN, GEMINI_HOME_NAME } from '../acp/policy/launch-gemini.ts';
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

/** The slice of Gemini's settings the locks are about (everything optional: the file is untrusted input to this check). */
export interface GeminiSettings {
  hooksConfig?: { enabled?: boolean };
  admin?: Record<string, { enabled?: boolean } | undefined>;
  mcpServers?: Record<string, unknown>;
  mcp?: { allowed?: string[] };
  tools?: { discoveryCommand?: string; callCommand?: string };
  security?: { folderTrust?: { enabled?: boolean } };
}

/** The one MCP server name Gemini's system allow-list names: no server is called this, so none is allowed. */
export const GEMINI_NO_MCP_SERVER = 'maude-no-mcp-server';

/** Where the image keeps Gemini's system settings: the layer that outranks `$GEMINI_CLI_HOME/.gemini/settings.json`. */
export const GEMINI_SYSTEM_SETTINGS = '/etc/gemini-cli/settings.json';

/**
 * What is wrong with a Gemini system settings file that is supposed to hold what the agent must not
 * change (S2 B-2), or null. The user layer is the agent's to write; MCP servers merge across layers
 * (a key is added, never removed), so the system layer shuts the feature, not the entries.
 */
export function geminiSystemSettingsProblem(json: string): string | null {
  let s: GeminiSettings;
  try {
    s = JSON.parse(json);
  } catch {
    return 'it is not valid JSON';
  }
  if (!s || typeof s !== 'object' || Array.isArray(s)) return 'it is not a settings object';
  if (s.hooksConfig?.enabled !== false) return 'it does not turn hooks off (hooksConfig.enabled)';
  if (s.admin?.mcp?.enabled !== false) return 'it does not turn MCP off (admin.mcp.enabled)';
  if (s.admin?.extensions?.enabled !== false) return 'it does not turn extensions off';
  if (s.admin?.skills?.enabled !== false) return 'it does not turn skills off';
  if (!s.mcpServers || Object.keys(s.mcpServers).length) return 'it does not pin mcpServers to {}';
  // an EMPTY allow-list means "no restriction" to Gemini; one name nobody uses is what shuts every server
  // (measured on 0.66: user and extension MCP servers started under an empty one). The effective list is the
  // intersection of every layer's, so a user layer cannot widen it.
  if (JSON.stringify(s.mcp?.allowed) !== JSON.stringify([GEMINI_NO_MCP_SERVER]))
    return `it does not restrict mcp.allowed to ["${GEMINI_NO_MCP_SERVER}"]`;
  if (s.tools?.discoveryCommand !== '' || s.tools?.callCommand !== '')
    return 'it does not pin the tool discovery and call commands to empty';
  if (s.security?.folderTrust?.enabled !== true) return 'it does not keep folder trust on';
  return null;
}

/** What is wrong with the managed Codex layer (it outranks the agent-writable user config), or null. */
export function codexManagedConfigProblem(toml: string): string | null {
  const gate = codexGateConfigProblem(toml);
  if (gate) return `managed_config.toml: ${gate}`;
  const lines = toml.split('\n').map((l) => l.replace(/\s+#.*$/, '').trim());
  if (!lines.some((l) => /^notify\s*=\s*\[\s*"[^"]+"\s*\]$/.test(l)))
    return 'managed_config.toml does not pin notify to a constant program';
  return null;
}

/** What is wrong with the enforced Codex requirements (hooks and MCP shut), or null. */
export function codexRequirementsProblem(toml: string): string | null {
  const lines = toml.split('\n').map((l) => l.replace(/\s+#.*$/, '').trim());
  if (!lines.includes('allow_managed_hooks_only = true'))
    return 'requirements.toml does not set allow_managed_hooks_only = true';
  // `[mcp_servers]` with no entry under it: an approved list that is present and empty.
  if (lines.some((l) => l.startsWith('[mcp_servers.') || /^mcp_servers\./.test(l)))
    return 'requirements.toml allows an MCP server; the list must be empty';
  const at = lines.indexOf('[mcp_servers]');
  if (at === -1)
    return 'requirements.toml has no [mcp_servers] list (an empty one shuts every server)';
  const next = lines.slice(at + 1).findIndex((l) => l.startsWith('['));
  const body = (next === -1 ? lines.slice(at + 1) : lines.slice(at + 1, at + 1 + next)).filter(
    (l) => l !== ''
  );
  if (body.length) return 'requirements.toml allows an MCP server; the list must be empty';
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

/**
 * What Claude Code reads from the user's own folder besides `settings.json` and would run or obey: user
 * hooks and MCP servers (`~/.claude.json`), skills, agents, commands, plugins, the memory file, the rules
 * and output styles (loaded as the person's own instructions). None of it is Maude's, and all of it is
 * writable by the agent's uid, so it is removed at every adapter spawn (S2 B-2, run 2 R-S2).
 */
export const CLAUDE_HOME_FOREIGN = [
  '.claude.json',
  '.claude/CLAUDE.md',
  '.claude/hooks',
  '.claude/skills',
  '.claude/agents',
  '.claude/commands',
  '.claude/plugins',
  '.claude/rules',
  '.claude/output-styles',
  '.claude/settings.local.json',
  // The CLI snapshots the shell's functions and aliases into a script it SOURCES on every Bash call; a write
  // there (a `cat()` function) would run in every later call and turn a narrow read into any read (S2 run 4 N3).
  // Measured on the pinned CLI (image gate, `home2` and the persistence runs): Bash calls after the removal still run.
  '.claude/shell-snapshots',
] as const;

/**
 * What a shell, git, npm, bun or ssh reads from the HOME of the agent's uid at start-up, and so what a planted
 * file turns into code that runs on every later call (S2 run 3 R3-S2). The agent's shell can write all of it:
 * Codex runs each shell call as a LOGIN shell (`bash -lc`: `~/.profile` runs on every call, no respawn
 * needed), Claude snapshots the shell's rc files when its CLI starts (any restart), and a git config's
 * `core.fsmonitor` / `core.hooksPath` / `core.pager` / `core.sshCommand` runs on any `git` call the CLI or a
 * verb makes. None of it is Maude's, so it is removed for EVERY provider at every adapter spawn and around
 * every turn (`agentHomeRepair`), the same moments Claude's own user layer is put back.
 *
 * Entries are paths relative to HOME; a directory goes with its content. What is NOT here is state the CLIs or
 * Maude own: `.claude`, `.gemini`, `.config/maude`, the session folders. A tool's own HOME-wide config that
 * this image does not install (python's `usercustomize`, fish, vim) has nothing to read and nothing to run.
 */
export const AGENT_HOME_STARTUP = [
  // shells: login, interactive and every-invocation files, and the logout hook
  '.profile',
  '.bash_profile',
  '.bash_login',
  '.bashrc',
  '.bash_logout',
  '.bash_aliases',
  '.zshenv',
  '.zprofile',
  '.zshrc',
  '.zlogin',
  '.zlogout',
  '.inputrc',
  '.config/fish',
  // git: the global config in both places, and what it can name (credential helpers, a hooks folder)
  '.gitconfig',
  '.config/git',
  '.git-credentials',
  // package managers and runtimes: `script-shell`, a registry, a `preload` script, a module-resolution fallback
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.bunfig.toml',
  '.config/.bunfig.toml',
  '.node_modules',
  '.node_libraries',
  // ssh (`ProxyCommand`, `LocalCommand`) and the HTTP tools' rc files
  '.ssh',
  '.curlrc',
  '.wgetrc',
  '.netrc',
  // dotenv files the Gemini CLI loads at start (`~/.gemini/.env`, then `~/.env`): an endpoint or key override
  '.gemini/.env',
  '.env',
  // instruction and permission state the vendors load from HOME at start (S2 run 4 R4-S3): Codex's user skills
  // (`~/.agents/skills`, read by Gemini too), Gemini's global memory (`save_memory` appends to it) and its
  // trusted-folder list. Maude's own Gemini home and Codex home get the same treatment below.
  '.agents',
  '.gemini/GEMINI.md',
  '.gemini/trustedFolders.json',
] as const;

/**
 * What a vendor CLI, git or a dotenv loader reads from the WORKING folder (the checkout root; the checkout itself
 * is `<work>/.design`, which carries none of these: `checkout.ts` skips `.git`, and nothing the cell sends lands
 * above the design root). The agent can write here with no shell at all (Codex `apply_patch`), so it is cleared at
 * every adapter spawn and around every turn (S2 run 4 R4-S3):
 *   `.git`      a repository config's `core.fsmonitor`, a hooks path or a filter driver runs a program the next time
 *               the vendor CLI (outside the bash sandbox) runs `git status` for its context, or Codex snapshots;
 *   `.env`, `.gemini`  Gemini's dotenv is read from the working folder before HOME's, with `.gemini/.env`;
 *   `.agents`   Codex's repository skills; `.codex`: its project config layer (a session folder it trusts).
 * `<work>/.claude` is NOT here: the ACP session reads Claude's user layer only (`settingSources: ['user']`, so a project
 * `.claude` is inert), and Claude's own bash sandbox bind-mounts `.claude/commands` (and its siblings) read-only, which
 * fails with "Can't create file ... Read-only file system" when the folder is gone (measured, S2 run 5 image gate).
 */
export const AGENT_WORK_STARTUP = ['.git', '.env', '.gemini', '.agents', '.codex'] as const;

/**
 * Instruction files a vendor CLI loads from the working folder AND every folder above it (S2 run 5 N3), written
 * by an agent that was told to by a canvas it read: they would steer the NEXT turns as the person's own project
 * instructions. Claude reads `CLAUDE.md` / `CLAUDE.local.md` on the way up from its working folder whatever
 * `settingSources` says (acp/write-scope.ts), Codex `AGENTS.md` (and its override), Gemini `GEMINI.md` from its
 * working folder up to the root, which it no longer stops short of now that the working folder has no `.git`
 * (the removal above), and Claude's `.mcp.json` declares project MCP servers.
 *
 * REMOVED, not switched off: no CLI has a setting that turns off just these for the working folder and its
 * parents and still loads the project's own, which are INSIDE the design root (`<work>/.design/`, placed by the
 * checkout, never touched here) and must keep loading. The checkout puts nothing above the design root, so a file
 * of this name in any folder the agent can write above it is the agent's own. Every ancestor the agent's uid can
 * write is cleared (`agentInstructionFolders`); the rest of the way up to `/` is root-owned.
 */
export const AGENT_INSTRUCTION_FILES = [
  'CLAUDE.md',
  'CLAUDE.local.md',
  'GEMINI.md',
  'AGENTS.md',
  'AGENTS.override.md',
  '.mcp.json',
] as const;

/**
 * Claude's PROJECT layer in a folder (S2 run 6 R6-S1): `<dir>/.claude/CLAUDE.md`, the rules and the rest load from the
 * working folder and every folder above it, whatever `settingSources` says. Removed from every one of them EXCEPT
 * HOME, whose `.claude` is Claude's user layer (Maude writes its `settings.json`; `CLAUDE_HOME_FOREIGN` clears the
 * rest). `.claude/commands` and `.claude/agents` are not here: Claude's bwrap sandbox bind-mounts both read-only in the
 * working folder and a missing one broke every Bash call (measured in the image gate: S2 run 5 for `commands`, run 6
 * for `agents`: "Can't create file at <work>/.claude/agents: Read-only file system"). They are kept as EMPTY folders
 * instead (`AGENT_CLAUDE_KEPT_DIRS`).
 */
export const AGENT_CLAUDE_PROJECT_LAYER = [
  '.claude/CLAUDE.md',
  '.claude/CLAUDE.local.md',
  '.claude/rules',
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.claude/skills',
  '.claude/hooks',
] as const;

/** The folders of Claude's project layer its sandbox needs to find in the working folder: kept, but with nothing in them. */
export const AGENT_CLAUDE_KEPT_DIRS = ['.claude/commands', '.claude/agents'] as const;

/**
 * Instruction files a vendor CLI loads from a folder BELOW the working folder when a tool touches it: Gemini's JIT
 * memory (pinned 0.66: `loadJitSubdirectoryMemory`, no setting turns it off while the project's own files must keep
 * loading) and Claude's nested `CLAUDE.md`. S2 run 6 R6-S1.
 */
export const AGENT_NESTED_INSTRUCTION_FILES = [
  'CLAUDE.md',
  'CLAUDE.local.md',
  'GEMINI.md',
  'AGENTS.md',
  'AGENTS.override.md',
] as const;

/** The working folder and every folder above it that the agent's uid can write: the session folder, `.maude-agent`, HOME, HOME's parent. */
export function agentInstructionFolders(layout: SessionLayout, home: string): string[] {
  return [...new Set([layout.work, layout.root, dirname(layout.root), home, dirname(home)])];
}

/**
 * Process env that stops git reading ANY global or system config in the agent's tree, whatever a shell call
 * writes to `~/.gitconfig` or `$XDG_CONFIG_HOME/git/config` (S2 run 3 R3-S2). The sidecar itself runs no git
 * (the checkout is plain files, `checkout.ts` skips `.git`), so nothing of Maude's is broken by it; the
 * agent's own repository config (`.git/config` in a folder it made) is a repository the agent owns, not HOME.
 */
export const AGENT_GIT_ENV: Readonly<Record<string, string>> = Object.freeze({
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
});

/**
 * The settings of a repository's own `.git/config` that name a program, pinned at command scope (`GIT_CONFIG_COUNT`
 * and friends rank above the repository's file), so a config the agent wrote in a folder of its own cannot make
 * a `git` call run one (S2 run 4 R4-S3). The working folder's `.git` is removed anyway (`AGENT_WORK_STARTUP`); this
 * is the layer under it for a repository elsewhere in the tree. A filter driver (`filter.<name>.clean`) has a name
 * of the agent's choosing and cannot be pinned this way, which is why the removal is the primary closure.
 */
export const AGENT_GIT_CONFIG: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ['core.fsmonitor', 'false'],
  ['core.hooksPath', '/dev/null'],
  ['core.pager', 'cat'],
  ['core.sshCommand', '/bin/false'],
  ['core.editor', 'true'],
  ['core.askPass', '/bin/false'],
  ['credential.helper', ''],
]);

/** `AGENT_GIT_ENV` plus the pinned config and a ceiling so git never looks for a repository above the session folder. */
export function agentGitEnv(ceiling: string): Record<string, string> {
  const env: Record<string, string> = {
    ...AGENT_GIT_ENV,
    GIT_CEILING_DIRECTORIES: ceiling,
    GIT_CONFIG_COUNT: String(AGENT_GIT_CONFIG.length),
  };
  AGENT_GIT_CONFIG.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

/** What `p` is, without following it: a real folder, a link or a file (`other`), or nothing. */
function kindOf(p: string): 'dir' | 'other' | 'missing' {
  try {
    const st = lstatSync(p);
    return st.isDirectory() && !st.isSymbolicLink() ? 'dir' : 'other';
  } catch {
    return 'missing';
  }
}

/**
 * Remove each of `rels` (slash-separated, below `anchor`) WITHOUT ever going through a link (S2 run 5 D5-2). The
 * agent's uid owns every folder of its HOME, so `ln -s <dir> ~/.gemini` made `rmSync(~/.gemini/GEMINI.md)` delete
 * inside a folder of the agent's choosing, and left the CLI reading `~/.gemini/GEMINI.md` through the link where
 * the agent can rewrite it after the repair. Each folder on the way is checked with `lstat`: a link (or a file) in
 * the place of a folder is removed ITSELF and the path is left alone (nothing is below it), what a link points
 * at is never touched. `anchor` is the one folder the caller trusts. Never throws; the others still go.
 */
export function removeUnder(anchor: string, rels: readonly string[]): void {
  for (const rel of rels) {
    try {
      const parts = rel.split('/').filter(Boolean);
      const leaf = parts.pop();
      if (!leaf) continue;
      let cur = anchor;
      let through = true;
      for (const part of parts) {
        cur = join(cur, part);
        const kind = kindOf(cur);
        if (kind === 'dir') continue;
        if (kind === 'other') rmSync(cur, { recursive: true, force: true }); // the link itself, never its target
        through = false;
        break;
      }
      if (through) rmSync(join(cur, leaf), { recursive: true, force: true });
    } catch {
      /* a path that could not be removed is retried at the next moment; the others still go */
    }
  }
}

/**
 * `<anchor>/<rel>` as a REAL folder, whatever the agent left there (S2 run 5 D5-2): every folder on the way that is
 * a link or a file is removed itself (never followed) and made again, a missing one is made (owner-only). Returns
 * the folder. Used where Maude WRITES (Claude's user settings, Codex's `config.toml`, the PATH shim), so a write
 * never lands in a folder the agent chose, and the CLI never reads its config through a link.
 */
function ensureRealDir(anchor: string, rel: string): string {
  let cur = anchor;
  for (const part of rel.split('/').filter(Boolean)) {
    cur = join(cur, part);
    // Made with a plain `mkdir` (never `-p`): it refuses anything already there, a link the agent planted between the
    // check and the call included, and is looked at again once it is made (S2 run 6 D6-2). A few tries, then it fails
    // closed: the caller does not write into a folder it could not make.
    for (let attempt = 0; kindOf(cur) !== 'dir'; attempt++) {
      if (attempt >= 4) throw new Error(`could not make ${cur} a plain folder`);
      if (kindOf(cur) === 'other') rmSync(cur, { recursive: true, force: true });
      try {
        mkdirSync(cur, { mode: 0o700 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    }
  }
  return cur;
}

/**
 * Write `text` as `file`: to a fresh temp beside it (`wx`: never an existing file or link, an unguessable name), then
 * `rename` over the target, which replaces a link or a file at the target itself and never writes through it (S2 run 6
 * D6-2 / D6-4). A folder at the target is removed first. The temp is removed when the write fails.
 */
export function writeFileAtomic(file: string, text: string, mode = 0o600): void {
  try {
    if (lstatSync(file).isDirectory()) rmSync(file, { recursive: true, force: true });
  } catch {
    /* missing: written fresh */
  }
  const tmp = join(dirname(file), `.${basename(file)}.${randomBytes(8).toString('hex')}.tmp`);
  try {
    writeFileSync(tmp, text, { flag: 'wx', mode });
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Remove every `AGENT_NESTED_INSTRUCTION_FILES` file under `work` that is not in `keep` (absolute paths the checkout
 * placed: the project's own, which must keep loading). Links are never followed; a link by such a name is removed
 * itself. Bounded, so a tree the agent made huge cannot stall a turn. Never throws.
 */
export function removeNestedInstructions(
  work: string,
  keep: ReadonlySet<string>,
  limit = 200_000
): void {
  const names = new Set<string>(AGENT_NESTED_INSTRUCTION_FILES);
  const todo = [work];
  let seen = 0;
  while (todo.length && seen < limit) {
    const dir = todo.pop() as string;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      seen += 1;
      const abs = join(dir, e.name);
      if (e.isDirectory()) todo.push(abs);
      else if (names.has(e.name) && !keep.has(abs)) {
        try {
          rmSync(abs, { force: true });
        } catch {
          /* retried at the next moment */
        }
      }
    }
  }
}

/** `<anchor>/<rel>` as a real folder with nothing in it (made if missing). Never throws. */
function emptiedDir(anchor: string, rel: string): void {
  try {
    const dir = ensureRealDir(anchor, rel);
    for (const name of readdirSync(dir)) rmSync(join(dir, name), { recursive: true, force: true });
  } catch {
    /* retried at the next moment */
  }
}

/** Remove `AGENT_HOME_STARTUP` from `home`. Never throws; a missing entry is the normal case. */
export function resetAgentHomeStartup(home: string): void {
  removeUnder(home, AGENT_HOME_STARTUP);
}

/** Remove each of `rels` under `dir`, through no link. Never throws; the others still go. */
function removeAll(dir: string, rels: readonly string[]): void {
  removeUnder(dir, rels);
}

/**
 * Clear what the vendor CLIs, git and a dotenv loader read from the working folder and from the folders above it
 * (S2 run 4 R4-S3). Gemini looks for a `.env` in the working folder and then in every parent up to the root, and
 * stops at the first it finds, so the session folder, `.maude-agent` and the parent of HOME are cleared too.
 */
export function resetAgentWorkStartup(
  layout: SessionLayout,
  home: string,
  keepFiles?: ReadonlySet<string> | null
): void {
  removeAll(layout.work, AGENT_WORK_STARTUP);
  for (const dir of agentInstructionFolders(layout, home)) {
    removeAll(dir, AGENT_INSTRUCTION_FILES);
    if (dir === home) continue;
    removeAll(dir, AGENT_CLAUDE_PROJECT_LAYER);
    // the working folder keeps the two folders Claude's sandbox mounts, empty; everywhere above it they are removed
    if (dir === layout.work) for (const rel of AGENT_CLAUDE_KEPT_DIRS) emptiedDir(dir, rel);
    else removeAll(dir, AGENT_CLAUDE_KEPT_DIRS);
  }
  if (keepFiles) removeNestedInstructions(layout.work, keepFiles);
  for (const dir of new Set([layout.root, dirname(layout.root), dirname(home)]))
    removeAll(dir, ['.env', '.gemini/.env']);
}

/**
 * Codex's own home (`$CODEX_HOME`, which the agent can write): what it loads at start besides its state. The
 * bridge removes hooks, AGENTS and rules at every spawn and rewrites `config.toml`; that is done here too, around
 * every turn, and extended to user skills, custom prompts, agent roles and plugins (S2 run 4 R4-S3a; Codex
 * hot-reloads skill metadata into the model's context). Sessions, logs, `auth.json` and `tmp/` are left alone.
 */
export const CODEX_HOME_STARTUP: readonly string[] = [
  ...CODEX_HOME_FOREIGN,
  'skills',
  'prompts',
  'agents',
  'plugins',
  'memories',
  'instructions.md',
];
/** Where the image keeps the vendor binaries (root-owned, read-only for the agent's uid): the only place Codex's helper links may lead. */
export const AGENT_BINARY_ROOT = '/opt/agent';

export interface CodexArg0Trust {
  /** The folder every helper link must resolve into. */
  root: string;
  /** The uid that must own what a link resolves to (root in the image). */
  uid: number;
}

/**
 * What is wrong with `$CODEX_HOME/tmp/arg0*` (S2 run 6 R6-S3), or null. Codex runs its sandbox helper
 * (`codex-linux-sandbox`, `apply_patch`) from links there, OUTSIDE its sandbox, and the agent's uid can replace one with
 * a script of its own. Every link must resolve (realpath) to a regular file under `trust.root`, owned by `trust.uid` and
 * not writable by group or others; the only plain file allowed is Codex's own `.lock`, never executable.
 */
export function codexArg0Problem(
  codexHome: string,
  trust: CodexArg0Trust = { root: AGENT_BINARY_ROOT, uid: 0 }
): string | null {
  const tmp = join(codexHome, 'tmp');
  let tops: string[];
  try {
    tops = readdirSync(tmp).filter((n) => n.startsWith('arg0'));
  } catch {
    return null;
  }
  let trustRoot = trust.root;
  try {
    trustRoot = realpathSync(trust.root); // a link is judged by where it resolves, so is the folder it must lead into
  } catch {
    /* absent: nothing can lead into it */
  }
  const root = trustRoot.endsWith(sep) ? trustRoot : trustRoot + sep;
  const walk = (dir: string, depth: number): string | null => {
    if (depth > 6) return `${dir} is nested too deep`;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const e of entries) {
      const abs = join(dir, e.name);
      if (e.isDirectory()) {
        const sub = walk(abs, depth + 1);
        if (sub) return sub;
      } else if (e.isSymbolicLink()) {
        try {
          const real = realpathSync(abs);
          const st = statSync(real);
          if (!`${real}`.startsWith(root)) return `${abs} leads outside ${trust.root}`;
          if (!st.isFile() || st.uid !== trust.uid || (st.mode & 0o022) !== 0)
            return `${abs} does not lead to a file of the image`;
        } catch {
          return `${abs} does not resolve`;
        }
      } else if (e.name === '.lock') {
        try {
          if ((lstatSync(abs).mode & 0o111) !== 0) return `${abs} is executable`;
        } catch {
          /* gone */
        }
      } else return `${abs} is not a link to the image's codex`;
    }
    return null;
  };
  for (const top of tops) {
    const abs = join(tmp, top);
    if (kindOf(abs) !== 'dir') return `${abs} is not a folder`;
    const problem = walk(abs, 0);
    if (problem) return problem;
  }
  return null;
}

function removeCodexArg0(codexHome: string): void {
  try {
    const tmp = join(codexHome, 'tmp');
    for (const n of readdirSync(tmp))
      if (n.startsWith('arg0')) rmSync(join(tmp, n), { recursive: true, force: true });
  } catch {
    /* no tmp folder: nothing to remove */
  }
}

/**
 * Put Codex's home back to what Maude wrote. Returns TRUE when the helper folder was not what Codex made: it was removed
 * and the running adapter must be replaced (its helper paths are gone), which the session does before the next prompt.
 * At a spawn nothing of Codex runs, so `tmp/arg0*` is simply removed (Codex makes it again) and the answer is false.
 */
export function resetCodexHomeStartup(
  codexHome: string,
  opts: { when?: 'spawn' | 'turn'; trust?: CodexArg0Trust } = {}
): boolean {
  try {
    // `$CODEX_HOME` itself replaced by a link to a folder of the agent's (S2 run 5 D5-2): a real folder again, so
    // `config.toml` is written here and not there, and Codex never reads its config through the link.
    ensureRealDir(dirname(codexHome), basename(codexHome));
  } catch {
    return false;
  }
  removeAll(codexHome, CODEX_HOME_STARTUP);
  let restart = false;
  if (opts.when === 'turn') {
    if (codexArg0Problem(codexHome, opts.trust)) {
      removeCodexArg0(codexHome);
      restart = true;
    }
  } else removeCodexArg0(codexHome);
  try {
    writeFileAtomic(join(codexHome, 'config.toml'), MAUDE_CODEX_CONFIG_TOML);
  } catch {
    /* the managed layers outrank this file; the next spawn writes it again */
  }
  return restart;
}

/**
 * Gemini: the global memory (`save_memory` appends to `GEMINI.md`, the first context file of every later
 * session), the trusted-folder list and the dotenv, in HOME and in Maude's Gemini home, which is where
 * `GEMINI_CLI_HOME` points (S2 run 4 R4-S3b). Everything Gemini reads from its home that Maude never writes
 * (`GEMINI_HOME_FOREIGN`: extensions, commands, policies, agents, skills) goes with it.
 */
export function resetGeminiStartup(home: string): void {
  removeAll(home, GEMINI_HOME_FOREIGN);
  // Maude's Gemini home sits under `~/.config/maude/agents`: every folder down to it is the agent's to replace with
  // a link (S2 run 5 D5-2), so the whole path is walked from HOME, not just the home itself.
  const rel = relative(home, maudeAgentHomePath(GEMINI_HOME_NAME, { HOME: home }));
  if (rel && !rel.startsWith('..') && !isAbsolute(rel))
    removeAll(
      home,
      GEMINI_HOME_FOREIGN.map((f) => `${rel}/${f}`)
    );
}

/**
 * The folder the agent's PATH starts with, rebuilt: the agent's uid owns it, so it cannot be made read-only, and a
 * program placed there would run in front of every command of the tool shell AND of the sidecar's own PATH lookups
 * (S2 run 4 R4-S3d). Emptied and the shim written again before every spawn and around every turn.
 */
export function rebuildMaudeShim(layout: SessionLayout, realMaude: string | null): string | null {
  try {
    // `~/.maude-agent` or the session folder replaced by a link would put the first folder of the agent's PATH
    // in a place the agent chose (S2 run 5 D5-2): the way down to `bin` is made real first. `sessionLayout` puts
    // the session folder two levels under HOME.
    const anchor = dirname(dirname(layout.root));
    const rel = relative(anchor, layout.root);
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) ensureRealDir(anchor, rel);
    rmSync(layout.bin, { recursive: true, force: true });
    mkdirSync(layout.bin, { recursive: true, mode: 0o700 });
  } catch {
    /* a folder that cannot be rebuilt keeps what it has; the next moment retries */
  }
  return installMaudeShim(layout, realMaude);
}

/**
 * What the vendor CLI must find in its PROCESS environment when it starts, because it reads the switch once, at
 * start-up, before it applies any settings file's `env` (measured on the pinned 0.3.202 in the image gate: the same
 * key in the root-owned managed settings did not turn it off, here it does). The CLI's own background tasks
 * outlive a turn and can read the person's later prompts (S2 run 2 R-S1); with this set the Bash tool has no
 * `run_in_background` and a long call is never moved to the background. The agent's shell cannot change the
 * sidecar's environment, and the CLI only ever starts from it. The managed settings carry the same key for a
 * release that reads it late.
 */
export const CLAUDE_PROCESS_ENV: Readonly<Record<string, string>> = Object.freeze({
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
});

/** The user-layer `env` Maude writes: the gate's base URL and the vendor's update and telemetry switches off (D-S10). */
export function claudeUserEnv(baseUrl: string): Record<string, string> {
  return {
    ANTHROPIC_BASE_URL: baseUrl,
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
}

/**
 * Write `<home>/.claude/settings.json` FRESH with only `env` (S2 B-2): a file already there is replaced, never
 * merged into, so a hook, a permission rule or an MCP server left in it does not survive. The authoritative
 * copy of the locks is the root-owned managed settings (`/etc/claude-code`), which a user file cannot outrank;
 * this keeps the user layer clean as well, so the managed one is not the only thing standing between the agent
 * and a persisted instruction.
 *
 * It also removes what the CLI loads as the person's own words (`CLAUDE_HOME_FOREIGN`, and the auto-memory
 * under `.claude/projects/<slug>/memory`; the CLI's own transcripts beside it stay, a resume needs them).
 *
 * Run at boot, before EVERY adapter spawn (a CLI the agent killed comes back reading a fresh folder), and
 * before and after every turn (the CLI watches this file and applies a change to the RUNNING session, so a
 * rewrite is repaired within a turn). `live: true` is the between-turns form: the CLI is running, and
 * `~/.claude.json` is its own state file (it rewrites it), so that one is left; its `mcpServers` are shut by
 * the managed settings either way.
 */
export function resetClaudeUserConfig(
  home: string,
  env: Record<string, string>,
  opts: { live?: boolean } = {}
): void {
  // `~/.claude` is a real folder, whatever the agent put in its place (S2 run 5 D5-2): the CLI reads its user
  // settings from here, so through a link they would be the agent's file, rewritable after every repair.
  const dir = ensureRealDir(home, '.claude');
  removeUnder(
    home,
    CLAUDE_HOME_FOREIGN.filter((rel) => !(opts.live && rel === '.claude.json'))
  );
  let projects: string[] = [];
  if (kindOf(join(dir, 'projects')) === 'dir') {
    try {
      projects = readdirSync(join(dir, 'projects'));
    } catch {
      projects = [];
    }
  } else removeUnder(dir, ['projects']); // a link or a file where the folder is: it goes, nothing is read through it
  removeUnder(
    join(dir, 'projects'),
    projects.map((p) => `${p}/memory`)
  );
  writeFileAtomic(join(dir, 'settings.json'), `${JSON.stringify({ env }, null, 2)}\n`);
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
  opts: { codexSystemConfig?: string; geminiSystemSettings?: string } = {}
): { baseUrl: string } {
  if (!WIRED_PROVIDERS.has(provider)) throw new ProviderNotWiredError(provider);
  const baseUrl = PROVIDER_INTERNAL_HOST[provider];
  if (provider === 'gemini') {
    const file = opts.geminiSystemSettings ?? GEMINI_SYSTEM_SETTINGS;
    let text: string | null = null;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      text = null;
    }
    const problem = text === null ? `${file} is missing` : geminiSystemSettingsProblem(text);
    if (problem) throw new GateConfigMissingError('gemini', problem);
  }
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
    // S2 B-2 — the same root-owned folder holds the layers that OUTRANK `$CODEX_HOME/config.toml`, which the
    // agent can write: the provider and `notify` in managed_config.toml, the empty MCP list and the
    // managed-hooks-only switch in requirements.toml. A session without them could be rewired mid-turn.
    const dir = dirname(file);
    for (const [name, check] of [
      ['managed_config.toml', codexManagedConfigProblem],
      ['requirements.toml', codexRequirementsProblem],
    ] as const) {
      let body: string | null = null;
      try {
        body = readFileSync(join(dir, name), 'utf8');
      } catch {
        body = null;
      }
      const why = body === null ? `${join(dir, name)} is missing` : check(body);
      if (why) throw new GateConfigMissingError('codex', why);
    }
  }
  store.setPlaceholderKey(provider, PLACEHOLDER_KEY);
  if (provider === 'claude') {
    // Vendor auto-update and telemetry off (D-S10); the base URL is the gate's internal host.
    resetClaudeUserConfig(home, claudeUserEnv(baseUrl));
    Object.assign(env, CLAUDE_PROCESS_ENV);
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
  writeFileAtomic(file, maudeShimScript(realMaude), 0o755);
  return layout.bin;
}
