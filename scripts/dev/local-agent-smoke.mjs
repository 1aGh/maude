#!/usr/bin/env bun
// DEV ONLY. End-to-end proof of the local cloud-agent harness (scripts/dev/LOCAL-AGENT.md), stub model:
//
//   a viewer is refused · a single-use ticket starts a session · the sidecar container comes up ·
//   one prompt · the canvas file in the cell's checkout changes · the write is attributed to the agent
//   session (provenance + the commit's author) · stop tears the container down and reports usage.
//
//   bun scripts/dev/local-agent-smoke.mjs                 boots its own scratch cell (--agent) and removes it
//   bun scripts/dev/local-agent-smoke.mjs --hub http://127.0.0.1:4599 --cell-dir <dir>   an existing one
//
// The cell needs Node 24 (better-sqlite3); set MAUDE_SMOKE_NODE or have ~/.nvm/versions/node/v24.* .
// It never uses a real key: it refuses to run when MAUDE_DEV_AGENT_KEY is set.

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { STUB_MARK } from './local-agent/stub-model.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i !== -1 && argv[i + 1] ? argv[i + 1] : d;
};

if (process.env.MAUDE_DEV_AGENT_KEY) {
  console.error('local-agent-smoke runs the STUB model only: unset MAUDE_DEV_AGENT_KEY.');
  process.exit(2);
}

const ADMIN = { email: 'you@local.test', password: 'local-cell-password' };
const VIEWER = 'viewer@local.test';
const t0 = Date.now();
const line = (s) => process.stdout.write(`${s}\n`);
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`.padStart(6);
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  line(`  ${stamp()}  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  return ok;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, every = 300) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(every);
  }
  return null;
}

function node24() {
  if (process.env.MAUDE_SMOKE_NODE) return process.env.MAUDE_SMOKE_NODE;
  const root = join(homedir(), '.nvm/versions/node');
  const v = existsSync(root)
    ? readdirSync(root)
        .filter((d) => d.startsWith('v24.'))
        .sort()
        .at(-1)
    : null;
  if (!v) throw new Error('need Node 24 for the cell (set MAUDE_SMOKE_NODE)');
  return join(root, v, 'bin/node');
}
const NODE = node24();

/** Run a tiny ESM script under Node 24 (the hub's modules use better-sqlite3). */
function nodeEval(code, args = []) {
  return execFileSync(NODE, ['--input-type=module', '-e', code, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  }).trim();
}

// ------------------------------------------------------------------ the cell

let cellProc = null;
let ownDir = null;
const port = Number(new URL(arg('hub', 'http://127.0.0.1:4639')).port);
let cellDir = arg('cell-dir', null);

async function bootCell() {
  ownDir = mkdtempSync(join(tmpdir(), 'maude-agent-smoke-'));
  cellDir = ownDir;
  line(`  scratch cell ${cellDir} on :${port}`);
  cellProc = spawn(
    NODE,
    [
      join(REPO_ROOT, 'scripts/dev/local-cell.mjs'),
      '--dir',
      cellDir,
      '--port',
      String(port),
      '--no-peer',
      '--keep',
      '--agent',
    ],
    {
      env: { ...process.env, PATH: `${dirname(NODE)}:${process.env.PATH}`, NO_OPEN: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  const logs = [];
  const keep = (d) => {
    logs.push(String(d));
    if (logs.length > 400) logs.shift();
  };
  cellProc.stdout.on('data', keep);
  cellProc.stderr.on('data', keep);
  cellProc.logs = logs;
}

const hub = () => `http://127.0.0.1:${port}`;
const shell = () => `http://studio.cell.localhost:${port}`;
const ctl = () => `http://127.0.0.1:${port + 150 + 1}`;

async function teardown() {
  if (!cellProc) return;
  cellProc.kill('SIGTERM');
  await until(async () => cellProc.exitCode !== null || cellProc.signalCode !== null, 20_000);
  if (ownDir) rmSync(ownDir, { recursive: true, force: true });
}

// ------------------------------------------------------------------ HTTP as a browser

async function signIn() {
  const res = await fetch(`${hub()}/studio/signin`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: shell() },
    body: new URLSearchParams(ADMIN),
    redirect: 'manual',
  });
  const cookie = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  if (!cookie) throw new Error(`sign-in gave no cookie (${res.status})`);
  return cookie;
}

/** A viewer's browser session, minted straight into the cell's token store (what a viewer sign-in leaves). */
function viewerCookie() {
  const value = nodeEval(
    `const { addToken } = await import(process.argv[1]);
     const r = addToken(process.argv[2], { label: 'studio-smokeviewer', owner: process.argv[3], role: 'viewer', readOnly: true, scope: '*', expiresAt: Date.now() + 3600_000 });
     process.stdout.write(r.value);`,
    [join(REPO_ROOT, 'apps/hub/src/tokens.mjs'), join(cellDir, 'data'), VIEWER]
  );
  return `maude_studio=${encodeURIComponent(value)}`;
}

const post = (path, cookie, body) =>
  fetch(`${hub()}${path}`, {
    method: 'POST',
    headers: { cookie, origin: shell(), 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
    redirect: 'manual',
  });

async function mint(email) {
  const r = await fetch(`${ctl()}/mint?email=${encodeURIComponent(email)}`);
  return r.json();
}

const agentContainers = () =>
  execFileSync('docker', ['ps', '--filter', 'label=maude.local-agent', '--format', '{{.Names}}'], {
    encoding: 'utf8',
  })
    .split('\n')
    .filter((n) => n && !n.endsWith('-fwd'));

// ------------------------------------------------------------------ the run

async function main() {
  line('local-agent smoke (stub model)');
  if (!cellDir) await bootCell();
  const up = await until(
    async () => {
      if (cellProc && cellProc.exitCode !== null) return 'exited';
      return (await fetch(`${hub()}/health`)).ok;
    },
    90_000,
    500
  );
  if (!check('cell up', up === true))
    throw new Error(cellProc?.logs.join('').slice(-3000) ?? 'no cell');
  const status = await until(async () => {
    const r = await fetch(`${ctl()}/status`);
    return r.ok ? r.json() : null;
  }, 30_000);
  check(
    'harness up',
    status?.mode === 'stub',
    status ? `mode ${status.mode}, image ${status.image}` : ''
  );

  // The studio child boots a moment after the hub.
  const admin = await signIn();
  const st = await until(
    async () => {
      const r = await fetch(`${hub()}/_api/agent/status`, { headers: { cookie: admin } });
      return r.ok ? r.json() : null;
    },
    60_000,
    500
  );
  check(
    'relay enabled, owner can summon',
    st?.enabled === true && st?.canSummon === true,
    JSON.stringify(st)
  );

  // The canvas must be a live document before the sidecar's checkout reads the project (the cell's own
  // loopback sync creates it a few seconds after boot; a person opening the browser never races this).
  const reader = nodeEval(
    `const { addToken } = await import(process.argv[1]);
     process.stdout.write(addToken(process.argv[2], { label: 'smoke-reader', scope: '*', role: 'viewer', readOnly: true }).value);`,
    [join(REPO_ROOT, 'apps/hub/src/tokens.mjs'), join(cellDir, 'data')]
  );
  const live = await until(
    async () => {
      const r = await fetch(`${hub()}/api/projects/current/v1/bootstrap`, {
        headers: { authorization: `Bearer ${reader}` },
      });
      const b = r.ok ? await r.json() : null;
      return b?.docs?.some((d) => d.path === 'ui/home.tsx' && !d.retired) ? b.docs.length : null;
    },
    60_000,
    500
  );
  check('canvas is a live document', !!live, `${live ?? 0} docs`);

  // 1. a viewer is refused, before any ticket is spent
  const viewer = viewerCookie();
  const vst = await (await fetch(`${hub()}/_api/agent/status`, { headers: { cookie: viewer } }))
    .json()
    .catch(() => null);
  const vt = await mint(VIEWER);
  const vr = await post('/_api/agent/start', viewer, { ticket: vt.ticket, provider: 'anthropic' });
  const vbody = await vr.text();
  check(
    'viewer refused',
    vr.status === 403 && vst?.canSummon !== true,
    `status canSummon=${vst?.canSummon} · start ${vr.status} ${vbody.slice(0, 80)}`
  );
  const ws403 = await new Promise((res) => {
    const w = new WebSocket(`ws://127.0.0.1:${port}/_ws/agent?sid=${vt.sessionId}`, {
      headers: { cookie: viewer, origin: shell() },
    });
    w.addEventListener('open', () => {
      w.close();
      res('opened');
    });
    w.addEventListener('error', () => res('refused'));
    w.addEventListener('close', () => res('refused'));
  });
  check('viewer socket refused', ws403 === 'refused');

  // 2. start with a single-use ticket
  const t = await mint(ADMIN.email);
  const sr = await post('/_api/agent/start', admin, { ticket: t.ticket, provider: 'anthropic' });
  const start = await sr.json().catch(() => null);
  if (
    !check(
      'start accepted',
      sr.status === 200 && start?.ok === true,
      `${sr.status} ${JSON.stringify(start)}`
    )
  ) {
    throw new Error('start failed');
  }
  const replay = await post('/_api/agent/start', admin, {
    ticket: t.ticket,
    provider: 'anthropic',
  });
  check('a second start is refused', replay.status >= 400, `${replay.status}`);
  const running = agentContainers();
  const sess = (await (await fetch(`${ctl()}/status`)).json()).sessions.find(
    (s) => s.sessionId === start.sessionId
  );
  check(
    'sidecar container up',
    running.length === 1 && sess?.phase === 'active',
    `${running.join(',')} phase=${sess?.phase}`
  );
  const envNames = running.length
    ? execFileSync('docker', ['inspect', running[0], '--format', '{{json .Config.Env}}'], {
        encoding: 'utf8',
      })
    : '[]';
  const cEnv = JSON.parse(envNames);
  check(
    'container env: placeholder key only',
    cEnv.includes('ANTHROPIC_API_KEY=maude-gate-placeholder') &&
      !cEnv.some((e) => /stub-local-dev-key|mxa1\.|HUB_SECRET/.test(e)),
    cEnv.map((e) => e.split('=')[0]).join(',')
  );

  // 3. one prompt over the relay socket
  const repoFile = join(cellDir, 'repo/.design/ui/home.tsx');
  const before = readFileSync(repoFile, 'utf8');
  const frames = [];
  const notable = [];
  const sock = new WebSocket(`ws://127.0.0.1:${port}${start.ws}`, {
    headers: { cookie: admin, origin: shell() },
  });
  const opened = await new Promise((res) => {
    sock.addEventListener('open', () => res(true));
    sock.addEventListener('error', () => res(false));
  });
  check('relay socket open', opened);
  let turnEnd = null;
  sock.addEventListener('message', (ev) => {
    let f;
    try {
      f = JSON.parse(String(ev.data));
    } catch {
      return;
    }
    frames.push(f.t);
    if (['writeback', 'hold', 'turn-end', 'checkout'].includes(f.t))
      notable.push(JSON.stringify(f).slice(0, 600));
    if (f.t === 'permission-request') {
      const allow =
        (f.options ?? []).find((o) => String(o.kind ?? '').startsWith('allow')) ?? f.options?.[0];
      sock.send(
        JSON.stringify({ t: 'permission-response', id: f.id, decision: allow?.optionId ?? 'allow' })
      );
    }
    if (f.t === 'turn-end') turnEnd = f;
    if (f.t === 'error')
      line(`         (frame) error ${f.code ?? ''} ${String(f.message ?? '').slice(0, 160)}`);
  });
  sock.send(JSON.stringify({ t: 'attach' }));
  const ready = await until(
    async () => frames.includes('checkout') || frames.includes('attached'),
    60_000
  );
  check('sidecar attached', !!ready, [...new Set(frames)].join(','));
  sock.send(JSON.stringify({ t: 'prompt', text: 'Mark .design/ui/home.tsx as edited, please.' }));
  await until(async () => turnEnd, 180_000);
  check('turn ran', turnEnd?.stopReason === 'end_turn', `stopReason=${turnEnd?.stopReason}`);
  const after = await until(
    async () => {
      const s = readFileSync(repoFile, 'utf8');
      return s !== before && s.includes(STUB_MARK) ? s : null;
    },
    45_000,
    500
  );
  if (
    !check(
      'canvas changed in the cell checkout',
      !!after,
      after ? (/<h1>.*<\/h1>/.exec(after)?.[0] ?? '') : ''
    )
  ) {
    for (const n of notable) line(`         ${n}`);
    if (process.env.SMOKE_DEBUG && cellProc) {
      const tail = cellProc.logs
        .join('')
        .split('\n')
        .filter((l) => /agent|egress|proposal|gate|refus|error/i.test(l));
      for (const l of tail.slice(-40)) line(`         | ${l.slice(0, 300)}`);
    }
  }

  // 4. attribution
  // The cell records who wrote what (write-provenance.mjs). Sampled for a few seconds: every value seen is
  // printed, so an agent write that a later echo overwrites shows up as such.
  const readProv = () => {
    const all = JSON.parse(
      nodeEval(
        `const { openWriteProvenance } = await import(process.argv[1]);
         const p = openWriteProvenance({ dataDir: process.argv[2] });
         process.stdout.write(JSON.stringify(p.recentWrites(50)));`,
        [join(REPO_ROOT, 'apps/hub/src/write-provenance.mjs'), join(cellDir, 'data')]
      ) || '{}'
    );
    return Object.entries(all).find(([rel]) => rel.endsWith('ui/home.tsx'))?.[1] ?? null;
  };
  const seenProv = [];
  let row = null;
  for (let i = 0; i < 16; i++) {
    row = readProv();
    const k = row ? `${row.channel}/${row.subject}/${row.sid ?? '-'}` : 'none';
    if (seenProv.at(-1) !== k) seenProv.push(k);
    if (row?.channel === 'agent-session') break;
    await sleep(500);
  }
  check(
    'provenance: agent-session',
    row?.channel === 'agent-session' &&
      row?.sid === start.sessionId &&
      row?.subject === ADMIN.email,
    seenProv.join(' → ')
  );
  const author = await until(
    async () => {
      const out = execFileSync(
        'git',
        [
          '-C',
          join(cellDir, 'repo'),
          'log',
          '-1',
          '--format=%an <%ae> | %s',
          '--',
          '.design/ui/home.tsx',
        ],
        {
          encoding: 'utf8',
        }
      ).trim();
      return out && !out.includes('seed:') ? out : null;
    },
    20_000,
    500
  );
  check('commit attributed', !!author, author ?? 'no commit after the seed');

  // 5. stop
  const stop = await (await post('/_api/agent/stop', admin, {})).json().catch(() => null);
  check('stop accepted', stop?.stopped === true, JSON.stringify(stop));
  const gone = await until(async () => agentContainers().length === 0, 20_000, 500);
  check('container torn down', !!gone);
  const end = await (await fetch(`${ctl()}/status`)).json();
  const report = end.stops.find((s) => s.sessionId === start.sessionId);
  check(
    'usage reported',
    !!report && report.turns >= 1,
    report ? `reason=${report.reason} turns=${report.turns}` : ''
  );
  check(
    'the gate added the key to every model request',
    (end.model ?? []).every((m) => m.keyOk) && (end.model ?? []).length > 0,
    `${end.model?.length ?? 0} model requests, steps ${(end.model ?? [])
      .map((m) => m.step)
      .filter(Boolean)
      .join('→')}`
  );
  const later = readProv();
  if (later && later.channel !== 'agent-session') {
    line(
      `         NOTE  provenance of ui/home.tsx later became ${later.channel}/${later.subject} (an echo overwrote the agent's record)`
    );
  }
  if (end.formatWorkarounds > 0) {
    line(
      `         NOTE  ${end.formatWorkarounds} proposal(s) needed the harness's x-maude-format workaround (the gate drops the header; see LOCAL-AGENT.md)`
    );
  }
  if (process.env.SMOKE_DEBUG) line(JSON.stringify(end.model, null, 1));
  try {
    sock.close();
  } catch {}
}

let failed = false;
try {
  await main();
} catch (e) {
  failed = true;
  line(`  ERROR ${e.message}`);
} finally {
  await teardown();
}
const bad = results.filter((r) => !r.ok).length;
line(
  `\n${bad || failed ? 'FAIL' : 'PASS'}  ${results.length - bad}/${results.length} checks in ${stamp().trim()}`
);
process.exit(bad || failed ? 1 : 0);
