// T6 (cell-build-worker-isolation §2.4, SF-1 (b)) — a cell child believes the hub's vouch
// (`x-maude-role`, `x-maude-access`, `x-maude-user`, `x-maude-session`, … every `x-maude-*` the
// proxy injects) ONLY on a request that also carries the per-boot secret the hub handed it on stdin.
// Measured before this: code in the canvas build worker connected to the child's loopback port with
// `x-maude-role: owner` and was the owner. The secret never sits in the child's environment, where
// `/proc/<pid>/environ` would hand it to any process of the same uid.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Subprocess, spawn } from 'bun';

import {
  armUpstreamAuth,
  gateUpstreamVouch,
  resolveUpstreamAuth,
  UPSTREAM_AUTH_ENV,
  UPSTREAM_AUTH_HEADER,
} from '../access/request.ts';
import { killProc, makeSandbox, nextPort } from './_helpers.ts';

const SECRET = 'a'.repeat(32) + 'b'.repeat(32);
const claim = (c: object) => Buffer.from(JSON.stringify(c)).toString('base64url');
const OWNER_VOUCH = {
  'x-maude-role': 'owner',
  'x-maude-readonly': '0',
  'x-maude-access': claim({ v: 1, role: 'owner' }),
  'x-maude-user': 'owner@example.com',
  'x-maude-session': 'owner-sess',
};

describe('the gate (unit)', () => {
  test('without the secret every x-maude-* header is gone; other headers stay', () => {
    armUpstreamAuth({ mode: 'secret', secret: SECRET });
    const req = new Request('http://127.0.0.1/x', {
      headers: { ...OWNER_VOUCH, accept: 'text/html' },
    });
    gateUpstreamVouch(req);
    expect([...req.headers.keys()].filter((k) => k.startsWith('x-maude-'))).toEqual([]);
    expect(req.headers.get('accept')).toBe('text/html');
  });

  test('a wrong or short secret is no secret', () => {
    armUpstreamAuth({ mode: 'secret', secret: SECRET });
    for (const bad of ['', 'x', SECRET.slice(1), `${SECRET}0`, SECRET.toUpperCase()]) {
      const req = new Request('http://127.0.0.1/x', {
        headers: { ...OWNER_VOUCH, [UPSTREAM_AUTH_HEADER]: bad },
      });
      gateUpstreamVouch(req);
      expect(req.headers.get('x-maude-role')).toBeNull();
    }
  });

  test('with the secret the vouch stands, and the secret itself is dropped before any handler', () => {
    armUpstreamAuth({ mode: 'secret', secret: SECRET });
    const req = new Request('http://127.0.0.1/x', {
      headers: { ...OWNER_VOUCH, [UPSTREAM_AUTH_HEADER]: SECRET },
    });
    gateUpstreamVouch(req);
    expect(req.headers.get('x-maude-role')).toBe('owner');
    expect(req.headers.get('x-maude-user')).toBe('owner@example.com');
    expect(req.headers.get(UPSTREAM_AUTH_HEADER)).toBeNull();
    // idempotent: a second pass (the fall-through reaches withSession again) keeps the verdict
    gateUpstreamVouch(req);
    expect(req.headers.get('x-maude-role')).toBe('owner');
  });

  test('never armed = closed', () => {
    armUpstreamAuth({ mode: 'closed', reason: 'test' });
    const req = new Request('http://127.0.0.1/x', {
      headers: { ...OWNER_VOUCH, [UPSTREAM_AUTH_HEADER]: SECRET },
    });
    gateUpstreamVouch(req);
    expect(req.headers.get('x-maude-role')).toBeNull();
  });

  test('resolveUpstreamAuth: stdin is read only when the hub says so; `off` only in a test process', () => {
    let reads = 0;
    const read = () => {
      reads++;
      return `${SECRET}\n`;
    };
    expect(resolveUpstreamAuth({ [UPSTREAM_AUTH_ENV]: 'stdin' }, read)).toEqual({
      mode: 'secret',
      secret: SECRET,
    });
    expect(reads).toBe(1);
    // no marker: closed, and stdin is never touched (a terminal there would block the boot)
    expect(resolveUpstreamAuth({}, read).mode).toBe('closed');
    expect(reads).toBe(1);
    // a malformed secret is none
    expect(resolveUpstreamAuth({ [UPSTREAM_AUTH_ENV]: 'stdin' }, () => 'short').mode).toBe(
      'closed'
    );
    expect(
      resolveUpstreamAuth({ [UPSTREAM_AUTH_ENV]: 'stdin' }, () => {
        throw new Error('EAGAIN');
      }).mode
    ).toBe('closed');
    // the harness opt-out is honoured only under NODE_ENV=test
    expect(resolveUpstreamAuth({ [UPSTREAM_AUTH_ENV]: 'off', NODE_ENV: 'test' }, read).mode).toBe(
      'off'
    );
    expect(
      resolveUpstreamAuth({ [UPSTREAM_AUTH_ENV]: 'off', NODE_ENV: 'production' }, read).mode
    ).toBe('closed');
    expect(resolveUpstreamAuth({ [UPSTREAM_AUTH_ENV]: 'off' }, read).mode).toBe('closed');
  });
});

// ---------------------------------------------------------------------------
// A real cell child, booted the way the hub boots it: workspace mode, the marker in its env and the
// secret on stdin.

let proc: Subprocess | null = null;
let base = '';

beforeAll(async () => {
  const { root, designRoot } = makeSandbox();
  writeFileSync(
    join(designRoot, 'config.json'),
    JSON.stringify({ name: 'test', designRoot: '.design', formatVersion: 2 })
  );
  const port = nextPort();
  proc = spawn({
    cmd: [
      'bun',
      'run',
      join(import.meta.dir, '..', 'server.ts'),
      '--port',
      String(port),
      '--root',
      root,
    ],
    cwd: join(import.meta.dir, '..'),
    env: {
      ...process.env,
      NO_OPEN: '1',
      NODE_ENV: 'production',
      MAUDE_EXIT_WITH_PARENT: '1',
      MAUDE_NO_AUTOBUILD: '1',
      MAUDE_MACHINE_FILE: join(root, '.design', '_state', 'machine.json'),
      XDG_STATE_HOME: `${root}-state`,
      MAUDE_WORKSPACE_MODE: '1',
      MAUDE_WORKSPACE_ALLOW_DEV_MODULES: '1',
      HUB_DASHBOARD_URL: 'https://cloud.maude.sh',
      MAUDE_PROJECT_NAME: 'Alligators',
      [UPSTREAM_AUTH_ENV]: 'stdin',
    },
    stdin: new Blob([`${SECRET}\n`]),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  base = `http://127.0.0.1:${port}`;
  const start = Date.now();
  while (Date.now() - start < 15000) {
    try {
      const r = await fetch(`${base}/_health`, { signal: AbortSignal.timeout(200) });
      if (r.ok && ((await r.json()) as { pid?: number }).pid === proc.pid) return;
    } catch {
      /* not up yet */
    }
    await Bun.sleep(50);
  }
  throw new Error('cell child did not start');
}, 30000);

afterAll(async () => {
  if (proc) await killProc(proc);
});

const config = async (headers: Record<string, string>) => {
  const r = await fetch(`${base}/_config`, { headers });
  expect(r.status).toBe(200);
  return (await r.json()) as {
    access?: { role?: string | null };
    readOnly?: boolean;
    cloud?: { role?: string | null; user?: string | null };
  };
};

describe('a cell child on loopback', () => {
  test('`x-maude-role: owner` without the secret gets no owner rights (the SF-1 request)', async () => {
    const c = await config(OWNER_VOUCH);
    expect(c.access?.role).not.toBe('owner');
    expect(c.readOnly).toBe(true);
    expect(c.cloud?.role ?? null).toBeNull();
    expect(c.cloud?.user ?? null).toBeNull();
  });

  test('a wrong secret is the same answer', async () => {
    const c = await config({ ...OWNER_VOUCH, [UPSTREAM_AUTH_HEADER]: 'f'.repeat(64) });
    expect(c.access?.role).not.toBe('owner');
    expect(c.readOnly).toBe(true);
  });

  test('the hub (holding the secret) still vouches the owner', async () => {
    const c = await config({ ...OWNER_VOUCH, [UPSTREAM_AUTH_HEADER]: SECRET });
    expect(c.access?.role).toBe('owner');
    expect(c.readOnly).toBe(false);
    expect(c.cloud?.role).toBe('owner');
  });

  test('the secret is not in the child’s environment', () => {
    const pid = proc?.pid as number;
    let environ: string;
    try {
      environ = readFileSync(`/proc/${pid}/environ`, 'utf8'); // Linux
    } catch {
      // macOS: `ps eww` prints a same-user process's environment after its argv
      const r = Bun.spawnSync(['ps', 'eww', '-o', 'command=', '-p', String(pid)]);
      environ = r.stdout.toString();
    }
    // non-vacuous: the reader does see this process's environment
    expect(environ).toContain(`${UPSTREAM_AUTH_ENV}=stdin`);
    expect(environ).not.toContain(SECRET);
  });
});
