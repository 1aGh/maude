// Task 2.3 — `maude-server --agent` reads its environment through an exact allow-list and refuses to
// boot on anything else that looks like a secret (DDR-253 §1, B0 amendment: no real key, no token).
import { describe, expect, test } from 'bun:test';

import {
  cellUrlProblem,
  PLACEHOLDER_KEY,
  PLATFORM_CLOUDFLARE_NAMES,
  readAgentEnv,
  sanitizedProcessEnv,
} from '../agent-mode/env.ts';

const GOOD = {
  MAUDE_AGENT_PROVIDER: 'claude',
  MAUDE_AGENT_CELL_URL: 'http://cell.internal',
  MAUDE_AGENT_SESSION: 's_abcdefgh12',
  MAUDE_NO_EGRESS: '1',
  ANTHROPIC_API_KEY: PLACEHOLDER_KEY,
  PATH: '/usr/bin:/bin',
  HOME: '/home/agent',
  LANG: 'C.UTF-8',
};

describe('agent-mode env allow-list', () => {
  test('boots on the allow-list alone, and drops harmless extras', () => {
    const v = readAgentEnv({ ...GOOD, HOSTNAME: 'c1', SHLVL: '1', PWD: '/', NODE_VERSION: '24' });
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.config).toEqual({
      provider: 'claude',
      cellUrl: 'http://cell.internal',
      session: 's_abcdefgh12',
      port: 8080,
    });
    expect(v.dropped).toEqual(['HOSTNAME', 'NODE_VERSION', 'PWD', 'SHLVL']);
  });

  test('the 8 platform CLOUDFLARE_* names pass; any other CLOUDFLARE_* refuses', () => {
    const platform = Object.fromEntries(PLATFORM_CLOUDFLARE_NAMES.map((n) => [n, 'x']));
    expect(readAgentEnv({ ...GOOD, ...platform }).ok).toBe(true);
    const bad = readAgentEnv({ ...GOOD, ...platform, CLOUDFLARE_API_TOKEN: 'x' });
    expect(bad.ok).toBe(false);
    const alsoBad = readAgentEnv({ ...GOOD, CLOUDFLARE_ACCOUNT_ID: 'x' });
    expect(alsoBad.ok).toBe(false);
  });

  test.each([
    'GITHUB_TOKEN',
    'MAUDE_AGENT_TOKEN', // the agent token belongs to the gate, not the container
    'HUB_SECRET',
    'MAUDE_PROJECT_TOKEN_KEY',
    'MAUDE_S3_SECRET_ACCESS_KEY',
    'MAUDE_S3_BUCKET',
    'MAUDE_RENDER_SECRET',
    'MAUDE_TUNNEL_TOKEN',
    'CELL_SECRET_MASTER',
    'AWS_SECRET_ACCESS_KEY',
    'OPENAI_API_KEY', // the wrong provider's key var, while the provider is claude
    'SSH_AUTH_SOCK',
    'SOME_VENDOR_PASSWORD',
    'MY_SERVICE_TOKEN',
  ])('a stray %s refuses the boot and names only the variable', (name) => {
    const v = readAgentEnv({ ...GOOD, [name]: 'a-harmless-looking-value' });
    expect(v.ok).toBe(false);
    if (v.ok) return;
    expect(v.code).toBe('secret-in-env');
    expect(v.names).toContain(name);
    expect(v.message).not.toContain('a-harmless-looking-value');
  });

  test('a credential-shaped VALUE refuses under any name', () => {
    for (const value of [
      'sk-ant-api03-CANARY-abcdefghijklmnopqrstuv',
      'AIzaSyA1234567890abcdefghijklmnop',
      'ghp_abcdefghijklmnopqrstuvwxyz0123',
    ]) {
      const v = readAgentEnv({ ...GOOD, SOMETHING_BORING: value });
      expect(v.ok).toBe(false);
    }
    expect(readAgentEnv({ ...GOOD, PATH: 'sk-ant-api03-CANARY-abcdefghijklmnopqrstuv' }).ok).toBe(
      false
    );
  });

  test('the provider key var must hold the placeholder, never a real key', () => {
    const v = readAgentEnv({ ...GOOD, ANTHROPIC_API_KEY: 'definitely-a-real-key-value' });
    expect(v.ok).toBe(false);
    if (v.ok) return;
    expect(v.code).toBe('key-not-placeholder');
    expect(v.message).not.toContain('definitely-a-real-key-value');
    // and an absent key var is fine: the process pins the constant itself
    const { ANTHROPIC_API_KEY: _drop, ...noKey } = GOOD;
    expect(readAgentEnv(noKey).ok).toBe(true);
  });

  test('MAUDE_NO_EGRESS=1, a known provider, a session id and an internal cell host are all required', () => {
    expect(readAgentEnv({ ...GOOD, MAUDE_NO_EGRESS: '' }).ok).toBe(false);
    const { MAUDE_NO_EGRESS: _e, ...noEgress } = GOOD;
    expect(readAgentEnv(noEgress).ok).toBe(false);
    expect(readAgentEnv({ ...GOOD, MAUDE_AGENT_PROVIDER: 'opencode' }).ok).toBe(false);
    expect(readAgentEnv({ ...GOOD, MAUDE_AGENT_SESSION: 'short' }).ok).toBe(false);
    expect(readAgentEnv({ ...GOOD, MAUDE_AGENT_SESSION: 'has spaces and /slashes' }).ok).toBe(
      false
    );
    expect(readAgentEnv({ ...GOOD, MAUDE_AGENT_PORT: '70000' }).ok).toBe(false);
    expect(readAgentEnv({ ...GOOD, MAUDE_AGENT_CELL_URL: 'https://evil.example.com' }).ok).toBe(
      false
    );
  });

  test('the cell URL: internal or loopback host, http(s), no credentials, no query', () => {
    expect(cellUrlProblem('http://cell.internal')).toBeNull();
    expect(cellUrlProblem('http://127.0.0.1:4410')).toBeNull();
    expect(cellUrlProblem('http://user:pw@cell.internal')).toMatch(/credentials/);
    expect(cellUrlProblem('http://cell.internal/?token=abc')).toMatch(/query/);
    expect(cellUrlProblem('ftp://cell.internal')).toMatch(/http/);
    expect(cellUrlProblem('http://cell.example.com')).toMatch(/internal/);
    expect(cellUrlProblem('not a url')).toMatch(/URL/);
  });

  test('the env the process keeps is the allow-list only, with the placeholder pinned', () => {
    const kept = sanitizedProcessEnv(
      { ...GOOD, HOSTNAME: 'c1', FOO: 'bar', MAUDE_CLAUDE_BIN: '/opt/claude' },
      'claude'
    );
    expect(Object.keys(kept).sort()).toEqual(
      [
        'ANTHROPIC_API_KEY',
        'HOME',
        'LANG',
        'MAUDE_AGENT_CELL_URL',
        'MAUDE_AGENT_PROVIDER',
        'MAUDE_AGENT_SESSION',
        'MAUDE_CLAUDE_BIN',
        'MAUDE_NO_EGRESS',
        'PATH',
      ].sort()
    );
    expect(kept.ANTHROPIC_API_KEY).toBe(PLACEHOLDER_KEY);
  });
});
