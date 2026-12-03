// A design-sync commit lands in someone else's repository, so it must say who made it: Maude, as
// author AND committer (design-sync.mjs `gitIdentity`). The runner's per-call env is default-closed
// (git reads many command-execution levers from the environment); the four identity variables
// carry no secret and redirect nothing, so they are allowed through. Before this they were
// silently dropped (since ad3f21845) and the commit took whatever identity the cell had — or
// failed with "Please tell me who you are".
//
// Real git, real runner: the clone is pointed at a local bare repository instead of github.com.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { runDesignSync } from '../src/design-sync.mjs';
import { createGitRunner } from '../src/git-runner.mjs';

const TOKEN = 'ghs_identity0123456789';

test('a design-sync commit carries the Maude author and committer', async () => {
  const root = mkdtempSync(join(tmpdir(), 'maude-ds-identity-'));
  try {
    const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    // Their repository: one commit on main, in a bare repo the clone can reach without a network.
    const bare = join(root, 'theirs.git');
    const seed = join(root, 'seed');
    mkdirSync(seed);
    git(['init', '-q', '-b', 'main'], seed);
    writeFileSync(join(seed, 'README.md'), 'theirs\n');
    git(['add', '-A'], seed);
    git(
      ['-c', 'user.name=Them', '-c', 'user.email=them@example.com', 'commit', '-qm', 'init'],
      seed
    );
    git(['clone', '-q', '--bare', seed, bare], root);

    const designRoot = join(root, 'cell', '.design');
    mkdirSync(join(designRoot, 'ui'), { recursive: true });
    writeFileSync(join(designRoot, 'ui', 'Home.tsx'), 'export default 1;\n');

    // A cell with no git identity of its own: an empty HOME, no global config.
    const home = join(root, 'home');
    mkdirSync(home);
    const real = createGitRunner({
      env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1' },
    });
    const run = (args, opts) =>
      real(
        args.map((a) => (a === 'https://github.com/1aGh/alligators.git' ? bare : a)),
        opts
      );
    const fetchImpl = async (url) =>
      String(url).endsWith('/internal/mirror-token')
        ? Response.json({ token: TOKEN, expiresAt: Date.now() + 3600_000 })
        : Response.json({ number: 1, html_url: 'https://github.com/x/pull/1' }, { status: 201 });

    const r = await runDesignSync(
      {
        designRoot,
        repository: '1aGh/alligators',
        baseBranch: 'main',
        controlPlaneUrl: 'https://c',
        tenantId: 't',
        cellSecret: 's',
        run,
        log: { log() {}, warn() {}, error() {} },
      },
      { fetchImpl }
    );
    assert.equal(r.ok, true, r.message);
    const branches = git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/'], bare)
      .split('\n')
      .filter((b) => b !== 'main');
    assert.equal(branches.length, 1, `one work branch pushed: ${branches}`);
    const who = git(['log', '-1', '--format=%an <%ae>|%cn <%ce>', branches[0]], bare);
    assert.equal(who, 'Maude <design-sync@maude.sh>|Maude <design-sync@maude.sh>');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
