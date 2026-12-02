// F6b — the Maude-owned CODEX_HOME the Studio chat's Codex runs with.
// Contract: .ai/plans/notes/universal-acp-contract.md § "F6b — MCP/hooks isolation and flip".
//
// Why: the person's MCP servers and hooks in `$CODEX_HOME/config.toml` (+ `hooks.json`) start
// OUTSIDE the sandbox, and an override in CODEX_CONFIG merges with them instead of replacing them
// (measured, F6: the session config reaches app-server after it started its MCP servers). So the
// chat's Codex never reads the person's Codex home at all. It gets one Maude owns, per profile:
//
//   ~/.config/maude/agents/codex-home/                    profile `default`
//   ~/.config/maude/profiles/<id>/agents/codex-home/      any other profile
//
// That folder holds:
//   • auth.json → a SYMLINK to the person's own `$CODEX_HOME/auth.json` (default ~/.codex), so the
//     sign-in from Settings (which runs `codex login` against the person's own CODEX_HOME,
//     auth.ts) carries over, and a token refresh writes THROUGH the link into the person's file
//     (measured on 0.154: `codex login --with-api-key` under the Maude home kept the link and
//     rewrote the target). A missing target is fine: the link dangles until the person signs in.
//     NOT when the person stored an API key for the chat (S1, defender M2): codex-acp then logs in
//     with that key (`DEFAULT_AUTH_REQUEST`, chat-key.ts) and Codex writes the login to
//     `$CODEX_HOME/auth.json`, which through the link would be the person's own `~/.codex/auth.json`
//     (the key would leave Maude's 0600 store, and removing it in Settings would not sign Codex out).
//     With a key, auth.json is Codex's own plain file inside this 0700 folder, made 0600 at every
//     spawn, and deleted when the key is removed (`forgetCodexApiLogin`) or the next spawn has none.
//   • config.toml — Maude's, rewritten at every spawn (no MCP servers, no hooks, no plugins,
//     no profiles, no project trust).
//   • whatever Codex itself writes there at runtime (sessions, logs, its own skills cache).
// What is removed at every spawn: the config surfaces Codex reads from its home but never writes
// itself — `hooks.json`, `AGENTS.md`, `AGENTS.override.md` — and `rules/` (exec-policy amendments:
// an `allow` rule there would run a matching command OUTSIDE the sandbox without a card; the
// bridge never picks the "always" option that writes one, so a rule there was planted).
//
// Credentials: the folder sits under `~/.config/maude`, which `credentialPathsFor` denies to every
// agent (Codex's Seatbelt profile `none`, the bridge's live refusal); the person's real auth.json is
// on that list too (may-scope.ts). Codex reads both in its own process, outside the sandbox that
// confines its tool calls.
//
// The served repo's own `.codex/` (measured, F6b, 0.154): codex-acp marks the session folder
// `trust_level = "trusted"` in the session config it sends (its value wins over ours), so Codex loads
// the PROJECT layer `<cwd>/.codex/config.toml`, and an MCP server named there started outside the
// sandbox. A `.codex` above the session folder did not load (untrusted). So a project with a
// `.codex` entry is refused (`refuseProjectCodexConfig`): the repo is untrusted (DDR-054), and
// `.codex/` can also carry hooks, rules and agent roles.
//
// Fail closed: anything unexpected (the folder is a symlink, not ours, not a folder; auth.json is a
// folder) throws, and the chat does not start.

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import { resolveProfile } from '../../shell/profile.ts';

export type HostEnv = Readonly<Record<string, string | undefined>>;

const homeOf = (env: HostEnv) => (env.HOME && isAbsolute(env.HOME) ? env.HOME : homedir());

/** The person's own Codex home: `$CODEX_HOME` when absolute, else `~/.codex`. */
export function personCodexHome(env: HostEnv = process.env): string {
  const c = env.CODEX_HOME;
  return c && isAbsolute(c) ? resolve(c) : join(homeOf(env), '.codex');
}

/** The person's own Codex sign-in file (what Settings' Sign in writes). */
export function personCodexAuthFile(env: HostEnv = process.env): string {
  return join(personCodexHome(env), 'auth.json');
}

/**
 * Agent mode only (the sidecar, `agent-mode.ts`): where the session's Codex home lives instead of
 * `<HOME>/.config/maude/agents/codex-home`. In the sidecar HOME is a folder under `/tmp`, which the Linux
 * permission profile masks (`systemDenies`), and `.config/maude` is a credential folder it masks too.
 * Codex runs its sandbox helper from `$CODEX_HOME/tmp/arg0-linux/…`, so under bubblewrap a home inside a
 * mask makes the helper vanish (`bwrap: execvp …/codex-linux-sandbox: No such file or directory`) and no
 * session is created. Unset on desktop and in the Studio chat, whose path stays exactly the one below.
 */
let agentModeCodexHome: string | null = null;

/** Point (or, with null, un-point) this process's Maude-owned Codex home at a folder of the agent entry's choosing. */
export function setAgentModeCodexHome(dir: string | null): void {
  if (dir !== null && (!isAbsolute(dir) || resolve(dir) === resolve('/'))) {
    throw new Error(`Maude's Codex home: the agent-mode folder must be an absolute path (${dir})`);
  }
  agentModeCodexHome = dir === null ? null : resolve(dir);
}

/** The Maude-owned Codex home for the profile this process runs as. */
export function maudeCodexHomePath(env: HostEnv = process.env): string {
  if (agentModeCodexHome) return agentModeCodexHome;
  const { id } = resolveProfile(env as Record<string, string | undefined>, () => {});
  const maude = join(homeOf(env), '.config', 'maude');
  return id === 'default'
    ? join(maude, 'agents', 'codex-home')
    : join(maude, 'profiles', id, 'agents', 'codex-home');
}

/** Throws when the session folder has a `.codex` entry Codex would load as a trusted project layer. */
export function refuseProjectCodexConfig(projectRoot: string): void {
  const p = join(resolve(projectRoot), '.codex');
  let found = false;
  try {
    lstatSync(p);
    found = true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  if (found) {
    throw new Error(
      `This project has a Codex folder (${p}). Codex would load its MCP servers and settings outside the limits Maude sets, so Maude does not start Codex while it is there.`
    );
  }
}

/** Maude's config.toml for the chat's Codex. Deliberately empty of settings. */
export const MAUDE_CODEX_CONFIG_TOML = [
  '# Written by Maude at every Studio chat start; edits here are replaced.',
  "# The chat's Codex runs with this CODEX_HOME so that none of your own MCP servers, hooks,",
  '# plugins or profiles from your Codex config start outside the sandbox. Your sign-in is shared',
  '# through auth.json, a link to your own Codex home.',
  '',
].join('\n');

/** Config surfaces Codex reads from its home but never writes itself; removed at every spawn. */
export const CODEX_HOME_FOREIGN = ['hooks.json', 'AGENTS.md', 'AGENTS.override.md', 'rules'];

function assertOwnedDir(p: string, what: string) {
  const st = lstatSync(p);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Maude's Codex home: ${what} is not a plain folder (${p})`);
  }
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) {
    throw new Error(`Maude's Codex home: ${what} is not owned by this user (${p})`);
  }
}

/** mkdir -p, creating every missing level owner-only. */
function mkdirsPrivate(p: string) {
  try {
    lstatSync(p);
    return;
  } catch {
    /* missing */
  }
  mkdirsPrivate(dirname(p));
  try {
    mkdirSync(p, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
}

export interface CodexHomeOptions {
  /**
   * S1 (M2) — a chat API key will be injected for this spawn: no auth.json link (Codex keeps the
   * key login in its own 0600 file here). Default false.
   */
  apiKey?: boolean;
}

/** auth.json in Maude's Codex home when it is Codex's own plain file (an API-key login), else null. */
function ownLoginFile(home: string): string | null {
  const f = join(home, 'auth.json');
  try {
    const st = lstatSync(f);
    if (st.isDirectory()) throw new Error(`Maude's Codex home: auth.json is a folder (${f})`);
    return st.isSymbolicLink() ? null : f;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/**
 * S1 (M2) — the person removed the chat's Codex API key: delete the login Codex kept for it in
 * Maude's Codex home (a plain auth.json). A link to the person's own sign-in is never touched, and
 * nothing outside Maude's folder is. Best effort: the next spawn without a key removes it as well.
 */
export function forgetCodexApiLogin(env: HostEnv = process.env): boolean {
  try {
    const home = maudeCodexHomePath(env);
    if (!existsSync(home)) return false;
    assertOwnedDir(home, 'the folder');
    const f = ownLoginFile(home);
    if (!f) return false;
    unlinkSync(f);
    return true;
  } catch {
    return false;
  }
}

/**
 * Make (or repair) the Maude-owned Codex home and return its path. Idempotent; safe to run for
 * every spawn while other chats' Codex processes use the same folder (config.toml is replaced by
 * rename, the link only when it is wrong).
 */
export function ensureMaudeCodexHome(
  env: HostEnv = process.env,
  opts: CodexHomeOptions = {}
): string {
  const home = maudeCodexHomePath(env);
  const target = personCodexAuthFile(env);
  if (home === personCodexHome(env) || resolve(target) === resolve(home, 'auth.json')) {
    throw new Error("Maude's Codex home: CODEX_HOME already points at Maude's own folder");
  }
  mkdirsPrivate(home);
  assertOwnedDir(home, 'the folder');
  chmodSync(home, 0o700);

  const link = join(home, 'auth.json');
  let current: string | null = null;
  try {
    const st = lstatSync(link);
    if (st.isDirectory()) throw new Error(`Maude's Codex home: auth.json is a folder (${link})`);
    current = st.isSymbolicLink() ? readlinkSync(link) : '';
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  if (opts.apiKey) {
    // S1 (M2) — never a link while a key is stored: Codex's key login must not write through it.
    if (current !== null && current !== '') unlinkSync(link);
    if (current === '') chmodSync(link, 0o600);
  } else if (current !== target) {
    // A plain file here is a key login left from a key that is gone: removed, then the link.
    if (current !== null) unlinkSync(link);
    symlinkSync(target, link);
  }

  for (const name of CODEX_HOME_FOREIGN) rmSync(join(home, name), { recursive: true, force: true });

  const cfg = join(home, 'config.toml');
  // `wx` under an unguessable name, then rename over the target: a link the agent planted where the next write
  // would go is never written through (S2 run 6 D6-4).
  const tmp = join(home, `.config.toml.${randomBytes(8).toString('hex')}.tmp`);
  try {
    writeFileSync(tmp, MAUDE_CODEX_CONFIG_TOML, { flag: 'wx', mode: 0o600 });
    renameSync(tmp, cfg);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return home;
}
