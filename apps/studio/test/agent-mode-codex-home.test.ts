// Task 2.7 (Codex on Linux) — where the sidecar's CODEX_HOME lives.
//
// Codex runs its sandbox helper from `$CODEX_HOME/tmp/arg0-linux/<dir>/codex-linux-sandbox`, and
// bubblewrap execs it INSIDE the sandbox. The sidecar's scratch HOME is a folder under `/tmp`, which
// the Linux permission profile masks (`none`), and `<HOME>/.config/maude` is a credential folder it
// masks too: with the home there the helper vanishes ("bwrap: execvp …/codex-linux-sandbox: No such
// file or directory") and no session is created. Agent mode therefore keeps Codex's home outside both.
// The desktop's path is a separate test (acp-codex-home.test.ts) and stays as it was.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { credentialPathsFor } from '../acp/may-scope.ts';
import {
  ensureMaudeCodexHome,
  maudeCodexHomePath,
  setAgentModeCodexHome,
} from '../acp/policy/codex-home.ts';
import { codexFilesystem, inside } from '../acp/policy/launch-codex.ts';
import { PLACEHOLDER_KEY } from '../agent-mode/env.ts';
import { AGENT_STATE_ROOT, agentCodexHome, sessionLayout } from '../agent-mode/provider.ts';
import { startAgentMode } from '../agent-mode.ts';
import { fakeCell } from './_agent-mode-cell.ts';

const SESSION = 's_abcdefgh12';
const IMAGE_CODEX_CONFIG = join(
  import.meta.dir,
  '..',
  '..',
  '..',
  'infra',
  'agent',
  'config',
  'codex',
  'codex',
  'config.toml'
);

let home: string;
let state: string;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agent-codex-home-'));
  state = mkdtempSync(join(tmpdir(), 'agent-codex-state-'));
  savedEnv = { ...process.env };
});
afterEach(() => {
  setAgentModeCodexHome(null);
  for (const k of Object.keys(process.env)) delete process.env[k];
  Object.assign(process.env, savedEnv);
  rmSync(home, { recursive: true, force: true });
  rmSync(state, { recursive: true, force: true });
});

/** The sidecar as the Linux image runs it: HOME under /tmp, the checkout in the session folder. */
const SIDECAR_HOME = '/tmp/agent-home.AbC123';
const sidecarCtx = () => {
  const layout = sessionLayout(SIDECAR_HOME, SESSION);
  const env = { HOME: SIDECAR_HOME, XDG_CONFIG_HOME: join(SIDECAR_HOME, '.config') };
  return {
    layout,
    ctx: {
      scopeRoot: layout.work,
      readRoots: [layout.work],
      writeRoots: [layout.work],
      credentialPaths: credentialPathsFor(env, SIDECAR_HOME, 'linux'),
      may: { assets: true, web: false },
      designRoots: [join(layout.work, '.design')],
      agentBin: '/opt/agent/node_modules/.bin/codex',
    },
  };
};
const LINUX_SIDECAR = { platform: 'linux' as const, home: SIDECAR_HOME, tmpdir: '/tmp' };

/** Is `path` visible inside the sandbox the profile builds: not inside a `none` entry that no grant out-ranks. */
function masked(path: string): string | null {
  const { ctx } = sidecarCtx();
  const fs = codexFilesystem(ctx, LINUX_SIDECAR) as Record<string, unknown>;
  let best: [string, unknown] | null = null;
  for (const [p, access] of Object.entries(fs)) {
    if (p.startsWith(':') || !inside(path, p)) continue;
    if (!best || p.length > best[0].length) best = [p, access];
  }
  return best && best[1] === 'none' ? best[0] : null;
}

describe('the sidecar Codex home', () => {
  test('the default home of a sidecar is masked by the profile, which is why the session was never created', () => {
    // The home the desktop path would pick for the sidecar's HOME: <HOME>/.config/maude/agents/codex-home.
    const old = join(SIDECAR_HOME, '.config', 'maude', 'agents', 'codex-home');
    expect(masked(old)).toBe('/tmp');
  });

  test('the folder agent mode picks is not masked: its sandbox helper stays reachable', () => {
    const { layout } = sidecarCtx();
    const dir = agentCodexHome(layout, state);
    expect(dir).toBe(join(state, 'codex-home'));
    // the image's real path, whatever the test machine's temp folder is
    expect(join(AGENT_STATE_ROOT, 'codex-home')).toBe('/var/lib/maude-agent/codex-home');
    expect(
      masked(join(AGENT_STATE_ROOT, 'codex-home', 'tmp', 'arg0-linux', 'x', 'helper'))
    ).toBeNull();
    // and nothing it needs sits in a credential store or a user tree
    const { ctx } = sidecarCtx();
    for (const c of [...ctx.credentialPaths.dirs, ...ctx.credentialPaths.files])
      expect(inside(join(AGENT_STATE_ROOT, 'codex-home'), c)).toBe(false);
  });

  test('the folder is the image state root when it is writable, else the session scratch root', () => {
    const { layout } = sidecarCtx();
    expect(agentCodexHome(layout, state)).toBe(join(state, 'codex-home'));
    expect(agentCodexHome(layout, join(state, 'missing'))).toBe(join(layout.root, 'codex-home'));
  });

  test('maudeCodexHomePath is the desktop path until agent mode points it elsewhere, and back after', () => {
    const env = { HOME: '/Users/u' };
    const desktop = join('/Users/u', '.config', 'maude', 'agents', 'codex-home');
    expect(maudeCodexHomePath(env)).toBe(desktop);
    setAgentModeCodexHome('/var/lib/maude-agent/codex-home');
    expect(maudeCodexHomePath(env)).toBe('/var/lib/maude-agent/codex-home');
    setAgentModeCodexHome(null);
    expect(maudeCodexHomePath(env)).toBe(desktop);
    expect(() => setAgentModeCodexHome('relative/dir')).toThrow();
    expect(() => setAgentModeCodexHome('/')).toThrow();
  });

  test('ensureMaudeCodexHome builds the home where agent mode says, owner-only, with Maude config and no person link', () => {
    const dir = join(state, 'codex-home');
    setAgentModeCodexHome(dir);
    const made = ensureMaudeCodexHome({ HOME: home }, { apiKey: true });
    expect(made).toBe(dir);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'config.toml')).isFile()).toBe(true);
    // nothing was made at the desktop spot
    expect(() => statSync(join(home, '.config'))).toThrow();
  });

  // S2 run 6 D6-4: the temp name of the config write was `.config.toml.<pid>.<Date.now()>.tmp`, so a link planted at the
  // name the next write would use was written THROUGH, into a file of the agent's choosing.
  test('ensureMaudeCodexHome never writes through a link planted at the old temp name (D6-4)', () => {
    const dir = join(state, 'codex-home');
    setAgentModeCodexHome(dir);
    ensureMaudeCodexHome({ HOME: home }, { apiKey: true });
    const target = join(state, 'victim.txt');
    writeFileSync(target, 'untouched\n');
    const real = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      symlinkSync(target, join(dir, `.config.toml.${process.pid}.1700000000000.tmp`));
      ensureMaudeCodexHome({ HOME: home }, { apiKey: true });
    } finally {
      Date.now = real;
    }
    expect(readFileSync(target, 'utf8')).toBe('untouched\n');
    expect(readFileSync(join(dir, 'config.toml'), 'utf8')).toContain('Written by Maude');
  });

  test('a codex boot points the home at the state folder and stop gives it back', async () => {
    const handle = await startAgentMode({
      env: {
        MAUDE_AGENT_PROVIDER: 'codex',
        MAUDE_AGENT_CELL_URL: 'http://cell.internal',
        MAUDE_AGENT_SESSION: SESSION,
        MAUDE_NO_EGRESS: '1',
        OPENAI_API_KEY: PLACEHOLDER_KEY,
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: home,
        LANG: 'C.UTF-8',
      },
      applyToProcess: false,
      hostname: '127.0.0.1',
      port: 0,
      fetch: fakeCell({ docs: [], files: {} }).fetch,
      realMaude: null,
      codexSystemConfig: IMAGE_CODEX_CONFIG,
      agentStateRoot: state,
    });
    expect(maudeCodexHomePath({ HOME: home })).toBe(join(state, 'codex-home'));
    await handle.stop();
    expect(maudeCodexHomePath({ HOME: home })).toBe(
      join(home, '.config', 'maude', 'agents', 'codex-home')
    );
  });

  test('a claude boot leaves the home alone', async () => {
    const handle = await startAgentMode({
      env: {
        MAUDE_AGENT_PROVIDER: 'claude',
        MAUDE_AGENT_CELL_URL: 'http://cell.internal',
        MAUDE_AGENT_SESSION: SESSION,
        MAUDE_NO_EGRESS: '1',
        ANTHROPIC_API_KEY: PLACEHOLDER_KEY,
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: home,
        LANG: 'C.UTF-8',
      },
      applyToProcess: false,
      hostname: '127.0.0.1',
      port: 0,
      fetch: fakeCell({ docs: [], files: {} }).fetch,
      realMaude: null,
      agentStateRoot: state,
    });
    expect(maudeCodexHomePath({ HOME: home })).toBe(
      join(home, '.config', 'maude', 'agents', 'codex-home')
    );
    await handle.stop();
  });
});
