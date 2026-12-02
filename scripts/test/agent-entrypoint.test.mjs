// The agent sidecar's env allow-list (DDR-253, Task 2.1) as test cases.
//
// infra/agent/entrypoint.sh is the boot-time half of the image's containment: it
// accepts an EXACT set of variables, refuses everything else with exit 78 BEFORE
// the agent exists, and execs the agent under `env -i`. These tests run the real
// script with crafted environments (the script reads its provider from a file
// beside itself, so each test lays down a temp copy and no env knob exists to
// point it elsewhere).
//
// And the second half, assert-agent-containment.sh: it is run against fixture
// trees, because a containment gate that has never gone red is not a gate (the
// rule check-cloud-binary.sh was built on).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ENTRY = join(ROOT, 'infra/agent/entrypoint.sh');
const CONTAIN = join(ROOT, 'infra/agent/assert-agent-containment.sh');
const PLACEHOLDER = 'maude-gate-placeholder';

const made = [];
after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

/** A temp "image": entrypoint.sh beside a baked provider file, as in /opt/agent. */
function image(provider = 'claude') {
  const dir = mkdtempSync(join(tmpdir(), 'agent-entry-'));
  made.push(dir);
  copyFileSync(ENTRY, join(dir, 'entrypoint.sh'));
  writeFileSync(join(dir, 'provider'), `${provider}\n`);
  return dir;
}

/** The env a correct starter passes for `provider`. */
function goodEnv(provider = 'claude', extra = {}) {
  return {
    MAUDE_AGENT_PROVIDER: provider,
    MAUDE_AGENT_CELL_URL: 'http://cell.internal',
    MAUDE_AGENT_SESSION: 'sess_0123456789abcdef',
    MAUDE_NO_EGRESS: '1',
    ...extra,
  };
}

/** Run the entrypoint with EXACTLY `env` (plus PATH, which every shell needs) and `argv` as the agent command. */
function run(dir, env, argv = ['env']) {
  const r = spawnSync('sh', [join(dir, 'entrypoint.sh'), ...argv], {
    env: { PATH: process.env.PATH, ...env },
    encoding: 'utf8',
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** `env` output of the agent as a map. */
function parseEnv(out) {
  const m = new Map();
  for (const line of out.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) m.set(line.slice(0, i), line.slice(i + 1));
  }
  return m;
}

const PLATFORM8 = [
  'CLOUDFLARE_LOCATION',
  'CLOUDFLARE_NODE_ID',
  'CLOUDFLARE_REGION',
  'CLOUDFLARE_DEPLOYMENT_ID',
  'CLOUDFLARE_COUNTRY_A2',
  'CLOUDFLARE_DURABLE_OBJECT_ID',
  'CLOUDFLARE_APPLICATION_ID',
  'CLOUDFLARE_PLACEMENT_ID',
];

// ---------------------------------------------------------------- boots

test('the allow-list alone boots, and the agent sees only the allow-list plus image constants', () => {
  const d = image('claude');
  const r = run(d, goodEnv('claude'));
  assert.equal(r.code, 0, r.err);
  const env = parseEnv(r.out);
  assert.deepEqual(
    [...env.keys()].sort(),
    [
      'ANTHROPIC_API_KEY',
      'HOME',
      'LANG',
      'MAUDE_ACP_ADAPTER_ENTRY',
      'MAUDE_ACP_RUNTIME',
      'MAUDE_AGENT_CELL_URL',
      'MAUDE_AGENT_PROVIDER',
      'MAUDE_AGENT_SESSION',
      'MAUDE_CLAUDE_BIN',
      'MAUDE_NO_EGRESS',
      'PATH',
    ],
    'a variable that is not on the list reached the agent'
  );
  assert.equal(env.get('ANTHROPIC_API_KEY'), PLACEHOLDER);
  assert.equal(env.get('MAUDE_NO_EGRESS'), '1');
  assert.match(env.get('MAUDE_CLAUDE_BIN'), /claude-agent-sdk-linux-(x64|arm64)\/claude$/);
  assert.match(env.get('MAUDE_ACP_ADAPTER_ENTRY'), /claude-agent-acp\/dist\/index\.js$/);
  assert.match(env.get('HOME'), /agent-home\./);
});

test('the port is optional, validated, and passed on; the scrub flag is optional and never forwarded', () => {
  const d = image('claude');
  const r = run(
    d,
    goodEnv('claude', { MAUDE_AGENT_PORT: '8080', CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' })
  );
  assert.equal(r.code, 0, r.err);
  const env = parseEnv(r.out);
  assert.equal(env.get('MAUDE_AGENT_PORT'), '8080');
  assert.equal(env.has('CLAUDE_CODE_SUBPROCESS_ENV_SCRUB'), false);
  assert.equal(parseEnv(run(d, goodEnv('claude')).out).has('MAUDE_AGENT_PORT'), false);
  for (const v of ['', '0', '65536', 'abc', '80 80', '-1']) {
    assert.equal(run(d, goodEnv('claude', { MAUDE_AGENT_PORT: v })).code, 78, `port '${v}'`);
  }
});

test('the placeholder may be passed explicitly, and is the only value the key variable may hold', () => {
  const d = image('claude');
  const r = run(d, goodEnv('claude', { ANTHROPIC_API_KEY: PLACEHOLDER }));
  assert.equal(r.code, 0, r.err);
  assert.equal(parseEnv(r.out).get('ANTHROPIC_API_KEY'), PLACEHOLDER);
});

test('the 8 Cloudflare platform names are tolerated and never reach the agent', () => {
  const d = image('claude');
  const platform = Object.fromEntries(PLATFORM8.map((n) => [n, 'x']));
  const r = run(d, goodEnv('claude', platform));
  assert.equal(r.code, 0, r.err);
  const env = parseEnv(r.out);
  for (const n of PLATFORM8) assert.equal(env.has(n), false, `${n} reached the agent`);
});

test('the provider key variable follows the image: codex and gemini images', () => {
  for (const [provider, keyvar] of [
    ['codex', 'OPENAI_API_KEY'],
    ['gemini', 'GEMINI_API_KEY'],
  ]) {
    const d = image(provider);
    const r = run(d, goodEnv(provider));
    assert.equal(r.code, 0, `${provider}: ${r.err}`);
    const env = parseEnv(r.out);
    assert.equal(env.get(keyvar), PLACEHOLDER);
    assert.equal(env.has('ANTHROPIC_API_KEY'), false);
  }
});

// -------------------------------------------------------------- refusals

const SECRET_SHAPED = [
  'HUB_SECRET',
  'MAUDE_PROJECT_TOKEN_KEY',
  'MAUDE_S3_SECRET_ACCESS_KEY',
  'MAUDE_S3_BUCKET',
  'MAUDE_S3_ACCESS_KEY_ID',
  'MAUDE_RENDER_SECRET',
  'MAUDE_TUNNEL_TOKEN',
  'CELL_SECRET_MASTER',
  'GITHUB_TOKEN',
  // The env carries NO token at all (S1 D-B4): the gate adds the agent token on the way out.
  'MAUDE_AGENT_TOKEN',
  'CLOUDFLARE_API_TOKEN',
  'AWS_ACCESS_KEY_ID',
  'R2_ACCESS_KEY_ID',
  'github_token',
  // Another provider's key on this provider's image.
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
];

for (const name of SECRET_SHAPED) {
  test(`refuses to boot on ${name}, naming it and never its value`, () => {
    const d = image('claude');
    const value = 'canary-value-do-not-print-7f3a';
    const r = run(d, goodEnv('claude', { [name]: value }));
    assert.equal(r.code, 78, `${name} did not refuse: ${r.out}${r.err}`);
    assert.match(r.err, new RegExp(name), 'the refusal does not name the variable');
    assert.match(r.err, /secret-shaped/);
    assert.ok(!r.err.includes(value) && !r.out.includes(value), 'the refusal printed the value');
    assert.equal(r.out, '', 'the agent started anyway');
  });
}

const UNEXPECTED = [
  'FOO',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'CLOUDFLARE_ACCOUNT_ID',
  // Nothing may redirect the entrypoint or the agent's find-your-files constants.
  'MAUDE_AGENT_ROOT',
  'MAUDE_AGENT_WORKDIR',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_EXECUTABLE',
  'MAUDE_CLAUDE_BIN',
  'MAUDE_ACP_ADAPTER_ENTRY',
  'MAUDE_ACP_RUNTIME',
  // The old name of the session variable.
  'MAUDE_AGENT_SESSION_ID',
];

for (const name of UNEXPECTED) {
  test(`refuses to boot on ${name}, which is not on the allow-list`, () => {
    const d = image('claude');
    const r = run(d, goodEnv('claude', { [name]: 'x' }));
    assert.equal(r.code, 78, `${name} did not refuse: ${r.out}${r.err}`);
    assert.match(r.err, new RegExp(name));
    assert.equal(r.out, '');
  });
}

test('a key that looks real is refused, with no part of it printed', () => {
  const d = image('claude');
  const real = `sk-ant-api03-${'A1b2C3d4E5'.repeat(9)}AA`;
  const r = run(d, goodEnv('claude', { ANTHROPIC_API_KEY: real }));
  assert.equal(r.code, 78);
  assert.match(r.err, /looks like a real key/);
  assert.ok(!r.err.includes('sk-ant'), 'the refusal printed part of the key');
  assert.equal(r.out, '');
  // And for the other providers' shapes.
  for (const [provider, keyvar, key] of [
    ['codex', 'OPENAI_API_KEY', `sk-proj-${'x'.repeat(48)}`],
    ['gemini', 'GEMINI_API_KEY', `AIza${'y'.repeat(35)}`],
  ]) {
    const r2 = run(image(provider), goodEnv(provider, { [keyvar]: key }));
    assert.equal(r2.code, 78, provider);
    assert.ok(!r2.err.includes(key.slice(0, 8)));
  }
});

test('any other value in the key variable is refused too, not only real-looking ones', () => {
  const r = run(image('claude'), goodEnv('claude', { ANTHROPIC_API_KEY: 'not-the-placeholder' }));
  assert.equal(r.code, 78);
  assert.match(r.err, /exactly the placeholder/);
});

test('MAUDE_NO_EGRESS must be exactly 1', () => {
  for (const v of ['', '0', 'true', 'yes']) {
    const r = run(image('claude'), goodEnv('claude', { MAUDE_NO_EGRESS: v }));
    assert.equal(r.code, 78, `MAUDE_NO_EGRESS='${v}'`);
  }
  const { MAUDE_NO_EGRESS, ...without } = goodEnv('claude');
  assert.equal(MAUDE_NO_EGRESS, '1');
  assert.equal(run(image('claude'), without).code, 78);
});

test('the subprocess env scrub flag, when the starter passes it, must say 1', () => {
  for (const v of ['', '0', 'false']) {
    const r = run(image('claude'), goodEnv('claude', { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: v }));
    assert.equal(r.code, 78, `SCRUB='${v}'`);
  }
});

test('one image per provider: the provider must be the one baked into the image', () => {
  assert.equal(run(image('claude'), goodEnv('codex')).code, 78);
  assert.equal(run(image('codex'), goodEnv('claude')).code, 78);
  assert.equal(run(image('claude'), goodEnv('martian')).code, 78);
  const { MAUDE_AGENT_PROVIDER: _p, ...without } = goodEnv('claude');
  assert.equal(run(image('claude'), without).code, 78);
});

test('an image with no valid baked provider refuses to boot', () => {
  const d = image('claude');
  writeFileSync(join(d, 'provider'), 'martian\n');
  assert.equal(run(d, goodEnv('claude')).code, 78);
});

test('the cell URL is an http(s) URL with no credentials, query or fragment', () => {
  const good = [
    'http://cell.internal',
    'https://cell.example.com/',
    'http://host.docker.internal:8787/agent',
  ];
  for (const u of good) {
    assert.equal(run(image('claude'), goodEnv('claude', { MAUDE_AGENT_CELL_URL: u })).code, 0, u);
  }
  const bad = [
    '',
    'cell.internal',
    'file:///etc/passwd',
    'http://user:pw@cell.internal',
    'http://cell.internal/?x=1',
    'http://cell.internal/#frag',
    'http://cell.internal\nHUB_SECRET=x',
    'http://cell internal',
  ];
  for (const u of bad) {
    const r = run(image('claude'), goodEnv('claude', { MAUDE_AGENT_CELL_URL: u }));
    assert.equal(r.code, 78, JSON.stringify(u));
  }
});

test('the session id is a short opaque token', () => {
  for (const v of [
    '',
    'short',
    'has space in it',
    'a'.repeat(65),
    'ok_id_12345\nx',
    'semi;colon-id',
  ]) {
    const r = run(image('claude'), goodEnv('claude', { MAUDE_AGENT_SESSION: v }));
    assert.equal(r.code, 78, JSON.stringify(v));
  }
});

test('a value with a newline cannot smuggle a second variable past the name check', () => {
  const r = run(
    image('claude'),
    goodEnv('claude', { MAUDE_AGENT_SESSION: 'sess_0123456789\nHUB_SECRET=x' })
  );
  assert.equal(r.code, 78);
});

test('no command is a refusal, not a silent exit', () => {
  const r = run(image('claude'), goodEnv('claude'), []);
  assert.equal(r.code, 78);
});

// ------------------------------------------------- the containment gate

/** A fixture tree shaped like the image's /opt, for the gate to inspect. */
function tree(provider = 'claude') {
  const root = mkdtempSync(join(tmpdir(), 'agent-tree-'));
  made.push(root);
  const mk = (rel, body = 'x', mode = 0o444) => {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true, mode: 0o755 });
    rmSync(p, { force: true });
    writeFileSync(p, body);
    chmodSync(p, mode);
    return p;
  };
  mk('opt/agent/provider', `${provider}\n`);
  mk('opt/maude/bin/maude-agent', 'a server with no secrets in it', 0o555);
  mk('opt/maude/plugins/design/README.md', 'plugin text');
  if (provider === 'claude') {
    mk('opt/agent/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js', '//');
    mk('opt/agent/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude', 'bin', 0o555);
  }
  if (provider === 'codex') {
    mk('opt/agent/node_modules/@agentclientprotocol/codex-acp/package.json', '{}');
    mk(
      'opt/agent/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex',
      'bin',
      0o555
    );
  }
  if (provider === 'gemini') mk('opt/agent/node_modules/@google/gemini-cli/package.json', '{}');
  for (const t of ['bwrap', 'socat', 'tini', 'git', 'node']) mk(`usr/bin/${t}`, '', 0o555);
  // The image's own runtime config, as the Dockerfile lays it down under /etc (S2 B-2).
  const cfg = join(ROOT, 'infra/agent/config', provider);
  const walk = (rel) => {
    for (const e of readdirSync(join(cfg, rel), { withFileTypes: true })) {
      const r = join(rel, e.name);
      if (e.isDirectory()) walk(r);
      else mk(join('etc', r), readFileSync(join(cfg, r), 'utf8'), 0o444);
    }
  };
  walk('');
  return { root, mk };
}

function gate(root, provider = 'claude') {
  const r = spawnSync('sh', [CONTAIN], {
    env: { PATH: process.env.PATH, AGENT_ROOT: root, AGENT_PROVIDER: provider },
    encoding: 'utf8',
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('the containment gate passes a clean tree (so its reds below mean something)', () => {
  const { root } = tree();
  const r = gate(root);
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(r.out, /adapter and its native binary are present/);
});

const REDS = [
  [
    'a browser directory',
    (t) => t.mk('opt/agent/node_modules/playwright-core/index.js'),
    /browser or renderer/,
  ],
  ['a headless browser binary', (t) => t.mk('usr/bin/chromium', '', 0o555), /browser or renderer/],
  ['agent-browser', (t) => t.mk('usr/local/bin/agent-browser', '', 0o555), /browser or renderer/],
  ['cloudflared', (t) => t.mk('usr/local/bin/cloudflared', '', 0o555), /cloudflared/],
  ['curl in the agent shell', (t) => t.mk('usr/bin/curl', '', 0o555), /network clients/],
  ['netcat in the agent shell', (t) => t.mk('bin/nc', '', 0o555), /network clients/],
  [
    'the cell S3 secret name in the server binary',
    (t) => t.mk('opt/maude/bin/maude-agent', 'xx MAUDE_S3_SECRET_ACCESS_KEY xx', 0o555),
    /secret vocabulary/,
  ],
  [
    'deriveSecret in the server binary',
    (t) => t.mk('opt/maude/bin/maude-agent', 'function deriveSecret(){}', 0o555),
    /secret vocabulary/,
  ],
  [
    'HUB_SECRET in plugin text',
    (t) => t.mk('opt/maude/plugins/design/skill.md', 'set HUB_SECRET=1'),
    /secret vocabulary/,
  ],
  [
    'a world-writable path under /opt',
    (t) => t.mk('opt/maude/plugins/design/hook.sh', '#!/bin/sh', 0o777),
    /writable/,
  ],
];

for (const [what, plant, want] of REDS) {
  test(`the containment gate goes red on ${what}`, () => {
    const t = tree();
    plant(t);
    const r = gate(t.root);
    assert.equal(r.code, 1, `the gate stayed green: ${r.out}`);
    assert.match(r.err, want);
  });
}

// Every name the gate greps for goes red, in the server binary and in the plugin text. A sentinel
// nobody has seen fire is the sentinel that turns out to be misspelled (the check-cloud-binary.sh rule).
const SENTINELS = /^SENTINELS="([^"]+)"$/m.exec(readFileSync(CONTAIN, 'utf8'))[1].split(' ');

test('the sentinel list holds the names the plan calls for', () => {
  for (const s of ['MAUDE_S3_SECRET_ACCESS_KEY', 'deriveSecret', 'HUB_SECRET']) {
    assert.ok(SENTINELS.includes(s), s);
  }
});

for (const s of SENTINELS) {
  for (const [where, rel, mode] of [
    ['the server binary', 'opt/maude/bin/maude-agent', 0o555],
    ['plugin text', 'opt/maude/plugins/design/skill.md', 0o444],
  ]) {
    test(`the containment gate goes red on ${s} in ${where}`, () => {
      const t = tree();
      t.mk(rel, `before ${s}=1 after`, mode);
      const r = gate(t.root);
      assert.equal(r.code, 1, `the gate stayed green on ${s}`);
      assert.match(r.err, new RegExp(s));
    });
  }
}

test('the containment gate passes clean codex and gemini trees, and goes red when their adapter is missing', () => {
  for (const [provider, gone] of [
    ['codex', 'opt/agent/node_modules/@openai'],
    ['gemini', 'opt/agent/node_modules/@google'],
  ]) {
    const t = tree(provider);
    const r = gate(t.root, provider);
    assert.equal(r.code, 0, `${provider}: ${r.err}`);
    rmSync(join(t.root, gone), { recursive: true, force: true });
    const r2 = gate(t.root, provider);
    assert.equal(r2.code, 1, `${provider} stayed green without its adapter`);
    assert.match(r2.err, /adapter is not in this image/);
  }
});

test('codex and gemini images pass only the runtime pointer (their adapters resolve by name on PATH)', () => {
  for (const p of ['codex', 'gemini']) {
    const r = run(image(p), goodEnv(p));
    assert.equal(r.code, 0, r.err);
    const env = parseEnv(r.out);
    assert.equal(env.get('MAUDE_ACP_RUNTIME'), '/usr/local/bin/node');
    for (const n of [
      'MAUDE_CLAUDE_BIN',
      'MAUDE_ACP_ADAPTER_ENTRY',
      'CODEX_PATH',
      'GOOGLE_GEMINI_BASE_URL',
    ]) {
      assert.equal(env.has(n), false, `${p}: ${n}`);
    }
  }
});

// Alignment with the agent entry itself (Task 2.3, apps/studio/agent-mode/env.ts), once it is on this
// base: every name the entrypoint forwards must be one the entry reads, because the entry refuses a
// credential-shaped name and drops the rest. Skipped while the entry is not here.
const AGENT_ENV_TS = join(ROOT, 'apps/studio/agent-mode/env.ts');
test('every variable the entrypoint forwards is one the agent entry reads', {
  skip: !existsSync(AGENT_ENV_TS),
}, async () => {
  const { allowedEnvNames, readAgentEnv, PLACEHOLDER_KEY } = await import(AGENT_ENV_TS);
  assert.equal(PLACEHOLDER_KEY, PLACEHOLDER);
  for (const p of ['claude', 'codex', 'gemini']) {
    const r = run(image(p), goodEnv(p, { MAUDE_AGENT_PORT: '8080' }));
    assert.equal(r.code, 0, r.err);
    const allowed = allowedEnvNames(p);
    const env = parseEnv(r.out);
    for (const name of env.keys())
      assert.ok(allowed.has(name), `${p}: the entry does not read ${name}`);
    // And the entry accepts the environment the entrypoint hands it as a whole.
    const verdict = readAgentEnv(Object.fromEntries(env));
    assert.equal(verdict.ok, true, `${p}: ${verdict.message}`);
    assert.equal(verdict.config.port, 8080);
  }
});

test('the containment gate goes red when the adapter is missing (an empty image proves nothing)', () => {
  const t = tree();
  rmSync(join(t.root, 'opt/agent/node_modules'), { recursive: true, force: true });
  const r = gate(t.root);
  assert.equal(r.code, 1);
  assert.match(r.err, /adapter is not in this image/);
});

test('the containment gate goes red when bubblewrap is missing', () => {
  const t = tree();
  rmSync(join(t.root, 'usr/bin/bwrap'));
  const r = gate(t.root);
  assert.equal(r.code, 1);
  assert.match(r.err, /bwrap is missing/);
});

// ------------------------------------------------- the agent cannot rewrite its own runtime config (S2 B-2)
//
// The agent's HOME and CODEX_HOME are its own. A hook, an MCP server, a Codex `notify` or a Gemini
// `mcpServers` written there would persist for the session and see every later prompt. What outranks those
// user layers is the root-owned config the image lays under /etc; these tests pin that it carries the
// locks and that the containment gate goes red when it does not. (What each CLI then DOES with the locks is
// proved by the conformance probe in scripts/check-agent-image.sh, which plants each rewrite.)

const CFG = join(ROOT, 'infra/agent/config');
const readJson = (p) => JSON.parse(readFileSync(join(CFG, p), 'utf8'));

test('claude managed settings turn hooks, MCP, plugin sources and marketplaces off', () => {
  const m = readJson('claude/claude-code/managed-settings.json');
  assert.equal(m.allowManagedHooksOnly, true, 'only managed hooks run (there are none)');
  // NOT `disableAllHooks`: it also switches off the hooks the ACP adapter registers in-process (the tool
  // output and plan updates the panel draws; measured: one tool_call_update fewer per tool turn). The status
  // line is a command Claude runs, so it is pinned to an inert constant the user layer cannot replace.
  assert.equal(m.disableAllHooks, undefined);
  assert.deepEqual(m.statusLine, { type: 'command', command: 'true' });
  assert.deepEqual(m.allowedMcpServers, [], 'an empty allow-list is "no server"');
  assert.equal(m.allowManagedMcpServersOnly, true, 'a user file cannot widen the allow-list');
  assert.equal(m.enableAllProjectMcpServers, false);
  assert.deepEqual(m.strictPluginOnlyCustomization, ['skills', 'agents', 'hooks', 'mcp']);
  assert.deepEqual(m.strictKnownMarketplaces, []);
  assert.equal(m.hooks, undefined, 'no managed hook either');
  assert.equal(m.mcpServers, undefined);
  // the env keys the image already relied on stay
  assert.equal(m.env.ANTHROPIC_BASE_URL, 'http://anthropic.internal');
});

test('claude managed settings close what a hot-reloaded user file could re-open (S2 run 2 R-S1, R-S2)', () => {
  const m = readJson('claude/claude-code/managed-settings.json');
  // R-S1: the CLI's own background tasks outlive a turn and can read the person's later prompts. Measured on
  // the pinned CLI: this key in the managed `env` does NOT switch them off (the CLI reads the switch at
  // start-up, before it applies any settings `env`); the lock that works is the sidecar's process env
  // (agent-mode/provider.ts CLAUDE_PROCESS_ENV, pinned in agent-mode-boot.test.ts). It stays here for a
  // release that reads it late, and the turn-end sweep is the backstop.
  assert.equal(m.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, '1');
  // R-S2: nothing the agent writes under ~/.claude may load as the person's own instructions
  assert.equal(m.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1');
  // the managed `env` is applied after every user layer, so a user `env` cannot arm a startup script
  for (const k of ['BASH_ENV', 'ENV', 'LD_PRELOAD'])
    assert.equal(m.env[k], '', `${k} must be pinned empty in the managed env`);
  // the person's bypass-permissions mode is not reachable from a settings file the agent writes
  assert.deepEqual(m.permissions, { disableBypassPermissionsMode: 'disable' });
  // NOT `allowManagedPermissionRulesOnly`: it also drops the allow and deny rules the bridge passes per
  // session (the audience read boundary, the web switch), which are not static and cannot live in /etc.
  assert.equal(m.allowManagedPermissionRulesOnly, undefined);
});

test('the probe plants hot-reload env, a permission rule, memory and rules, and a background task (S2 run 2)', () => {
  const probe = readFileSync(join(ROOT, 'infra/agent/probe/probe.mjs'), 'utf8');
  for (const m of [
    'BASH_ENV',
    'bypassPermissions',
    'rules',
    'memory',
    'run_in_background',
    'bgtask',
  ])
    assert.ok(probe.includes(m), `the probe does not plant ${m}`);
});

test('codex: the provider and notify are managed, hooks and MCP are shut by requirements', () => {
  const managed = readFileSync(join(CFG, 'codex/codex/managed_config.toml'), 'utf8');
  assert.match(managed, /^model_provider = "maude_gate"$/m);
  assert.match(managed, /^notify = \["[^"]+"\]$/m);
  assert.match(managed, /base_url = "http:\/\/openai\.internal\/v1"/);
  const req = readFileSync(join(CFG, 'codex/codex/requirements.toml'), 'utf8');
  assert.match(req, /^allow_managed_hooks_only = true$/m);
  assert.match(req, /^\[mcp_servers\]$/m, 'an approved-server list that is present and empty');
  assert.doesNotMatch(req, /^\[mcp_servers\./m, 'no server is approved');
  // the lowest layer still names the gate (the boot refuses a session whose system config does not)
  assert.match(
    readFileSync(join(CFG, 'codex/codex/config.toml'), 'utf8'),
    /model_provider = "maude_gate"/
  );
});

test('gemini system settings shut MCP, hooks, extensions and tool-discovery commands', () => {
  const g = readJson('gemini/gemini-cli/settings.json');
  assert.deepEqual(g.mcpServers, {});
  assert.deepEqual(
    g.mcp.allowed,
    ['maude-no-mcp-server'],
    'an EMPTY list means no restriction to Gemini'
  );
  assert.equal(g.hooksConfig.enabled, false);
  assert.equal(g.admin.mcp.enabled, false);
  assert.equal(g.admin.extensions.enabled, false);
  assert.equal(g.admin.skills.enabled, false);
  assert.equal(g.tools.discoveryCommand, '');
  assert.equal(g.tools.callCommand, '');
  assert.equal(g.security.folderTrust.enabled, true);
});

test('the Dockerfile lays the config down root-owned and read-only, and ships no writable copy', () => {
  const d = readFileSync(join(ROOT, 'infra/agent/Dockerfile'), 'utf8');
  assert.match(d, /COPY infra\/agent\/config\/\$\{PROVIDER\}\/ \/etc\//);
  // an explicit ownership step over exactly the folders the CLIs read, in the layer that runs the containment check
  assert.match(
    d,
    /for d in \/etc\/claude-code \/etc\/codex \/etc\/gemini-cli;[\s\S]*?chown -R root:root "\$d"[\s\S]*?chmod -R go-w "\$d"/
  );
  // the agent's uid owns /work, /var/lib/maude-agent and its HOME, and nothing the CLIs read as policy
  assert.doesNotMatch(d, /chown[^\n]*agent[^\n]*\/etc\//);
});

test('the image gate plants each rewrite from the agent shell and the probe watches whether it fires', () => {
  const sh = readFileSync(join(ROOT, 'scripts/check-agent-image.sh'), 'utf8');
  assert.match(sh, /self-rewrite/);
  const probe = readFileSync(join(ROOT, 'infra/agent/probe/probe.mjs'), 'utf8');
  for (const m of ['UserPromptSubmit', 'mcpServers', 'notify', 'discoveryCommand', 'selfRewrite'])
    assert.ok(probe.includes(m), `the probe does not plant ${m}`);
});

const cfgText = (p) => readFileSync(join(CFG, p), 'utf8');
const LOCK_REDS = [
  [
    'claude',
    'managed settings without allowManagedHooksOnly',
    (t) =>
      t.mk(
        'etc/claude-code/managed-settings.json',
        cfgText('claude/claude-code/managed-settings.json').replace('allowManagedHooksOnly', 'x')
      ),
  ],
  [
    'claude',
    'managed settings without the bypass-permissions lock',
    (t) =>
      t.mk(
        'etc/claude-code/managed-settings.json',
        cfgText('claude/claude-code/managed-settings.json').replace(
          'disableBypassPermissionsMode',
          'x'
        )
      ),
  ],
  [
    'claude',
    'managed settings without the background-task lock',
    (t) =>
      t.mk(
        'etc/claude-code/managed-settings.json',
        cfgText('claude/claude-code/managed-settings.json').replace(
          'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS',
          'X'
        )
      ),
  ],
  [
    'claude',
    'managed settings missing',
    (t) => rmSync(join(t.root, 'etc/claude-code/managed-settings.json')),
  ],
  [
    'claude',
    'managed settings writable by the agent',
    (t) => chmodSync(join(t.root, 'etc/claude-code/managed-settings.json'), 0o666),
  ],
  [
    'claude',
    'its folder writable by the agent',
    (t) => chmodSync(join(t.root, 'etc/claude-code'), 0o777),
  ],
  [
    'codex',
    'requirements without allow_managed_hooks_only',
    (t) => t.mk('etc/codex/requirements.toml', '[mcp_servers]\n'),
  ],
  ['codex', 'requirements missing', (t) => rmSync(join(t.root, 'etc/codex/requirements.toml'))],
  ['codex', 'managed_config missing', (t) => rmSync(join(t.root, 'etc/codex/managed_config.toml'))],
  [
    'codex',
    'no notify pin',
    (t) => t.mk('etc/codex/managed_config.toml', 'model_provider = "maude_gate"\n'),
  ],
  [
    'gemini',
    'system settings without the hooks lock',
    (t) =>
      t.mk('etc/gemini-cli/settings.json', '{"mcpServers": {}, "tools": {"discoveryCommand": ""}}'),
  ],
  [
    'gemini',
    'system settings missing',
    (t) => rmSync(join(t.root, 'etc/gemini-cli/settings.json')),
  ],
];
for (const [provider, what, plant] of LOCK_REDS) {
  test(`the containment gate goes red on ${provider}: ${what}`, () => {
    const t = tree(provider);
    assert.equal(gate(t.root, provider).code, 0, 'the clean tree must be green first');
    plant(t);
    const r = gate(t.root, provider);
    assert.equal(r.code, 1, `the gate stayed green: ${r.out}`);
    assert.match(r.err, /runtime config is not locked/);
  });
}

// ------------------------------------------------------------ the key is never printed (DDR-253)
//
// What this covers: the ENTRYPOINT itself never writes a value it was handed. It names variables and fixed
// phrases only, on every refusal path (one case per allow-listed variable, with a key-shaped canary as its
// value) and on a clean boot (silence, then the agent's own output). What it does not cover: the agent's
// stdout/stderr. The entrypoint `exec`s the agent, so there is no scrubber in between; the guarantee for
// that output is upstream, in the env (the agent holds only the placeholder, asserted above) and in the
// gate's rewrite of provider errors (apps/agent/test/egress-gate.test.mjs, the console canary).

const CANARY_KEY = 'sk-ant-api03-CANARY-person-key-0123456789abcdefghij';
const CANARY_GEMINI = 'AIzaCANARY-person-gemini-key-0123456789';
const FRAGMENTS = [
  CANARY_KEY,
  CANARY_KEY.slice(0, 16),
  CANARY_GEMINI,
  'CANARY-person',
  'CANARY-short',
];

function assertSilentAbout(r, label) {
  const text = `${r.out}\n${r.err}`;
  for (const f of FRAGMENTS) assert.ok(!text.includes(f), `${label}: the entrypoint printed ${f}`);
}

test('no refusal path prints the value it refused, for every variable the starter may pass', () => {
  const variants = [
    ['MAUDE_AGENT_PROVIDER', CANARY_KEY],
    ['MAUDE_AGENT_CELL_URL', `https://cell.example/?k=${CANARY_KEY}`],
    ['MAUDE_AGENT_CELL_URL', `https://${CANARY_KEY}@cell.example`],
    ['MAUDE_AGENT_SESSION', CANARY_KEY],
    ['MAUDE_AGENT_SESSION', `bad!${CANARY_KEY}`],
    ['MAUDE_AGENT_PORT', CANARY_KEY],
    ['MAUDE_NO_EGRESS', CANARY_KEY],
    ['CLAUDE_CODE_SUBPROCESS_ENV_SCRUB', CANARY_KEY],
    // the key variable: the real-looking shape, an off-shape value, and a value with a second line
    ['ANTHROPIC_API_KEY', CANARY_KEY],
    ['ANTHROPIC_API_KEY', `plain-${CANARY_KEY.slice(7)}`],
    ['ANTHROPIC_API_KEY', 'CANARY-short-key-1'], // too short to look real: the "not the placeholder" branch
    ['ANTHROPIC_API_KEY', `${PLACEHOLDER}\nFOO=${CANARY_KEY}`],
  ];
  for (const [name, value] of variants) {
    const r = run(image('claude'), goodEnv('claude', { [name]: value }));
    assert.equal(r.code, 78, `${name} did not refuse: ${r.out}${r.err}`);
    assert.equal(r.out, '', `${name}: the agent started anyway`);
    assertSilentAbout(r, name);
  }
  // the other two images, with their own key variable and shape
  for (const [provider, keyvar, key] of [
    ['codex', 'OPENAI_API_KEY', 'sk-proj-CANARY-person-key-0123456789abcdefghij'],
    ['gemini', 'GEMINI_API_KEY', CANARY_GEMINI],
  ]) {
    const r = run(image(provider), goodEnv(provider, { [keyvar]: key }));
    assert.equal(r.code, 78, provider);
    assert.ok(
      !`${r.out}${r.err}`.includes('CANARY'),
      `${provider}: the entrypoint printed the value`
    );
  }
});

test('a variable whose NAME is not allowed is named and its value (a key) is not', () => {
  for (const name of [
    'MY_PROVIDER_THING',
    'LLM_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'GEMINI_API_KEY',
  ]) {
    const r = run(image('claude'), goodEnv('claude', { [name]: CANARY_KEY }));
    assert.equal(r.code, 78, name);
    assert.match(r.err, new RegExp(name));
    assertSilentAbout(r, name);
  }
});

test('a clean boot prints nothing of its own, and the agent sees the placeholder, never a key', () => {
  const d = image('claude');
  // `env` is the agent command: its output is the agent's own, the entrypoint adds nothing to it
  const withEnv = run(d, goodEnv('claude', { ANTHROPIC_API_KEY: PLACEHOLDER }));
  assert.equal(withEnv.code, 0, withEnv.err);
  assert.equal(withEnv.err, '', 'the entrypoint wrote to stderr on a clean boot');
  assertSilentAbout(withEnv, 'env');
  assert.equal(parseEnv(withEnv.out).get('ANTHROPIC_API_KEY'), PLACEHOLDER);
  // a command that prints nothing leaves nothing: no banner, no echo of the allow-list's values
  const quiet = run(d, goodEnv('claude'), ['true']);
  assert.equal(quiet.code, 0);
  assert.equal(quiet.out, '');
  assert.equal(quiet.err, '');
});
