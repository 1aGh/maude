// G-D5 C3 (2026-12-03) — the system-git engine never puts a GitHub token on a `git` argv.
//
// `/proc/<pid>/cmdline` is readable by every uid on the machine (and in a cell, by the canvas build
// worker), so `-c http.<github>.extraheader=Authorization: Basic <base64 token>` as an argument
// leaks the token for as long as the push runs. The header rides the child's ENVIRONMENT instead
// (`GIT_CONFIG_COUNT`/`KEY`/`VALUE`), readable only by the same uid.
//
// A `git` wrapper first on PATH records every argv and the GIT_CONFIG_* env it was given, answers
// the network verbs itself (no network in a test) and hands everything else to the real git.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { gitFetchRemote, gitPull, gitPush } from '../git/service.ts';

const TOKEN = 'ghs_argvleak0123456789';
const BASIC = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
const REAL_GIT = Bun.which('git') ?? '/usr/bin/git';

let root: string;
let dir: string;
let log: string;
const saved: Record<string, string | undefined> = {};

function real(args: string[], cwd: string) {
  Bun.spawnSync([REAL_GIT, ...args], { cwd });
}

beforeEach(() => {
  for (const k of ['PATH', 'MAUDE_USE_SYSTEM_GIT', 'ARGV_LOG']) saved[k] = process.env[k];
  root = mkdtempSync(join(tmpdir(), 'maude-c3-studio-'));
  dir = join(root, 'repo');
  mkdirSync(join(dir, '.design'), { recursive: true });
  real(['init', '-b', 'main'], dir);
  real(['config', 'user.name', 'T'], dir);
  real(['config', 'user.email', 't@example.com'], dir);
  writeFileSync(join(dir, '.design', 'a.tsx'), 'export const a = 1;\n');
  real(['add', '-A'], dir);
  real(['commit', '-m', 'seed'], dir);
  real(['remote', 'add', 'origin', 'https://github.com/acme/design.git'], dir);

  const bin = join(root, 'bin');
  mkdirSync(bin);
  log = join(root, 'argv.log');
  writeFileSync(
    join(bin, 'git'),
    [
      '#!/bin/sh',
      'printf "ARGV %s\\n" "$*" >> "$ARGV_LOG"',
      'env | grep "^GIT_CONFIG_" | sed "s/^/ENV /" >> "$ARGV_LOG"',
      'for a in "$@"; do case "$a" in push|fetch|pull) echo "fatal: no network in a test" >&2; exit 128;; esac; done',
      `exec "${REAL_GIT}" "$@"`,
      '',
    ].join('\n')
  );
  chmodSync(join(bin, 'git'), 0o755);
  process.env.PATH = `${bin}:${process.env.PATH}`;
  process.env.MAUDE_USE_SYSTEM_GIT = '1';
  process.env.ARGV_LOG = log;
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('the system-git engine', () => {
  test('publish, get latest and refresh hand the token to git through the env, never the argv', async () => {
    await gitPush(dir, TOKEN, { remote: 'origin', ref: 'main' });
    await gitPull(dir, TOKEN, { remote: 'origin', ref: 'main' });
    await gitFetchRemote(dir, TOKEN, { remote: 'origin' });
    const lines = readFileSync(log, 'utf8').split('\n');
    const argv = lines.filter((l) => l.startsWith('ARGV '));
    for (const verb of ['push', 'pull', 'fetch']) {
      expect(argv.some((l) => l.split(' ').includes(verb))).toBe(true);
    }
    for (const l of argv) {
      expect(l).not.toContain(TOKEN);
      expect(l).not.toContain(BASIC);
      expect(l.toLowerCase()).not.toContain('extraheader');
    }
    const env = lines.filter((l) => l.startsWith('ENV '));
    expect(env).toContain(`ENV GIT_CONFIG_VALUE_0=Authorization: Basic ${BASIC}`);
    expect(env).toContain('ENV GIT_CONFIG_KEY_0=http.https://github.com/.extraheader');
  });
});
