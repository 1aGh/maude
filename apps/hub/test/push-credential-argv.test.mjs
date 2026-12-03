// G-D5 C3 (2026-12-03) — a GitHub push token never rides on a `git` argv.
//
// `/proc/<pid>/cmdline` is world-readable across uids, so a token in an argument is readable by
// every other process in the container while the push runs — including the canvas build worker,
// whose output goes back to the co-member who planted the code. The token travels in the git
// child's ENVIRONMENT instead (`GIT_CONFIG_COUNT`/`KEY`/`VALUE`: a `http.extraHeader` scoped to
// https://github.com/), which only the same uid can read. The remote URL carries no userinfo, so
// a clone's `.git/config` holds no token either.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { runDesignSync } from '../src/design-sync.mjs';
import { createGitRunner } from '../src/git-runner.mjs';
import { githubAuthConfigEnv } from '../src/github-auth-env.mjs';
import { pushMirror } from '../src/mirror-push.mjs';

const TOKEN = 'ghs_supersecret0123456789';
const silent = { log() {}, warn() {}, error() {} };

/** The control plane: mints the token; GitHub's API: opens the pull request. */
const fetchImpl = async (url) => {
  if (String(url).endsWith('/internal/mirror-token')) {
    return new Response(JSON.stringify({ token: TOKEN, expiresAt: Date.now() + 3600_000 }), {
      status: 200,
    });
  }
  return new Response(JSON.stringify({ number: 1, html_url: 'https://github.com/x/pull/1' }), {
    status: 201,
  });
};

/** A recording `run`: every argv and the options it was given. */
function recorder() {
  const calls = [];
  const run = async (args, opts = {}) => {
    calls.push({ args, opts });
    return { code: 0, stdout: '', stderr: '' };
  };
  return { calls, run };
}

const BASE = { controlPlaneUrl: 'https://c', tenantId: 't', cellSecret: 's', log: silent };

describe('no token on any git argv', () => {
  it('the backup mirror push', async () => {
    const { calls, run } = recorder();
    const r = await pushMirror(
      { ...BASE, repoDir: '/repo', repository: '1aGh/alligators', branch: 'maude', run },
      { fetchImpl }
    );
    assert.equal(r.ok, true);
    assert.equal(calls.length, 1);
    for (const { args, opts } of calls) {
      assert.ok(!args.join(' ').includes(TOKEN), `token on argv: ${args.join(' ')}`);
      assert.ok(!args.join(' ').includes('@github.com'), 'no userinfo in the remote');
      assert.equal(opts.githubToken, TOKEN, 'the credential travels beside the argv');
    }
    assert.ok(calls[0].args.includes('https://github.com/1aGh/alligators.git'));
  });

  it('the design sync: clone, fetch, commit and push', async () => {
    const root = mkdtempSync(join(tmpdir(), 'maude-c3-'));
    try {
      const designRoot = join(root, '.design');
      mkdirSync(join(designRoot, 'ui'), { recursive: true });
      writeFileSync(join(designRoot, 'ui', 'Home.tsx'), 'export default 1;\n');
      const { calls, run } = recorder();
      const r = await runDesignSync(
        { ...BASE, designRoot, repository: '1aGh/alligators', baseBranch: 'main', run },
        { fetchImpl }
      );
      assert.equal(r.ok, true, r.message);
      assert.ok(calls.length >= 3);
      for (const { args } of calls) {
        assert.ok(!args.join(' ').includes(TOKEN), `token on argv: ${args.join(' ')}`);
        assert.ok(!args.join(' ').includes('@github.com'), 'no userinfo in the remote');
      }
      const clone = calls.find((c) => c.args[0] === 'clone');
      assert.ok(clone.args.includes('https://github.com/1aGh/alligators.git'));
      for (const verb of ['clone', 'fetch', 'push']) {
        const c = calls.find((x) => x.args[0] === verb);
        assert.equal(c?.opts.githubToken, TOKEN, `${verb} carries the credential`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('the runner puts the credential in the child env', () => {
  it('git reads it as the github.com extraHeader', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'maude-c3-run-'));
    try {
      const run = createGitRunner({ env: { PATH: process.env.PATH, HOME: dir } });
      const r = await run(['config', '--get', 'http.https://github.com/.extraheader'], {
        cwd: dir,
        githubToken: TOKEN,
      });
      assert.equal(r.code, 0, r.stderr);
      const basic = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
      assert.equal(r.stdout.trim(), `Authorization: Basic ${basic}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('appends after config the environment already carries', () => {
    const env = githubAuthConfigEnv(TOKEN, { GIT_CONFIG_COUNT: '2' });
    assert.equal(env.GIT_CONFIG_COUNT, '3');
    assert.equal(env.GIT_CONFIG_KEY_2, 'http.https://github.com/.extraheader');
    assert.match(env.GIT_CONFIG_VALUE_2, /^Authorization: Basic /);
  });

  it('refuses a token that is not a token', async () => {
    assert.throws(() => githubAuthConfigEnv('a\nb', {}));
    const run = createGitRunner();
    const r = await run(['version'], { cwd: tmpdir(), githubToken: 'x\r\nHost: evil' });
    assert.notEqual(r.code, 0);
  });
});
