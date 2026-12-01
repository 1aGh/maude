#!/usr/bin/env node
// Judge the conformance probe's recording through the egress gate (Task 2.1 S1, 2.2a, 2.7).
//
//   node infra/agent/probe/replay-gate.mjs --provider claude --recorded <dir>      the image gate's step
//        [--update-fixtures]                                                       rewrite the committed fixtures from it
//   node infra/agent/probe/replay-gate.mjs --fixtures [--provider claude]          the committed fixtures
//   node infra/agent/probe/replay-gate.mjs --self-test                             the gate can go red
//
// `<dir>` is what probe.mjs wrote: recorded.json (model + cell requests), outbound.json (every outbound
// attempt that was not the scripted model), result.json. Exit 0 only if every model and cell request
// passes the gate, the gate drops nothing the agent needs (`expectations.json` names the acknowledged few), and
// the probe saw no outbound attempt besides the scripted model.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  compact,
  judgeCellRequest,
  judgeModelRequest,
  redact,
  requestSignature,
  toolSurface,
} from './replay.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const FIXTURES = join(HERE, 'fixtures');
const EXPECT = JSON.parse(readFileSync(join(HERE, 'expectations.json'), 'utf8'));
const PROVIDERS = ['claude', 'codex', 'gemini'];

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const val = (n) => {
  const i = argv.indexOf(n);
  return i === -1 ? null : argv[i + 1];
};

let failed = false;
const say = (s) => console.log(`[probe-replay] ${s}`);
const bad = (s) => {
  console.error(`[probe-replay] FAIL: ${s}`);
  failed = true;
};

/** The acknowledged drops of a provider (paths) and the requests it is known to be refused (METHOD path). */
const acknowledged = (provider) => Object.keys(EXPECT[provider]?.dropped ?? {});
const refusedOk = (provider) => Object.keys(EXPECT[provider]?.refused ?? {});

async function judgeAll(provider, requests, cell, label) {
  const allowed = acknowledged(provider);
  const used = new Set();
  const refusedSeen = new Set();
  let passed = 0;
  for (const rec of requests) {
    const v = await judgeModelRequest(provider, rec, allowed);
    for (const d of v.dropped) used.add(d);
    const key = `${rec.method} ${rec.path}`;
    const where = `${label} ${rec.method} ${rec.path}${rec.query ? `?${rec.query}` : ''} (${rec.scenario ?? rec.id ?? '?'})`;
    if (refusedOk(provider).includes(key)) {
      // A request the gate refuses on purpose and the agent tolerates: it must STAY refused (a route added
      // by accident would be a finding) and the stale-entry ratchet below keeps the list honest.
      refusedSeen.add(key);
      if (v.status === 200)
        bad(`${where}: expectations.json says the gate refuses this, and it passed`);
      else passed += 1;
    } else if (v.problems.length) bad(`${where}: ${v.problems.join('; ')}`);
    else passed += 1;
  }
  for (const rec of cell ?? []) {
    const v = await judgeCellRequest(rec);
    if (v.problems.length) bad(`${label} cell ${rec.method} ${rec.path}: ${v.problems.join('; ')}`);
    else passed += 1;
  }
  for (const k of refusedOk(provider))
    if (!refusedSeen.has(k))
      bad(
        `${provider}: expectations.json tolerates a refused ${k} that the probe no longer sees (remove the line)`
      );
  return { passed, used };
}

if (flag('--self-test')) {
  // The gate must be able to go red on what this replay exists to catch: a server-side tool the agent
  // might ship tomorrow, an unknown field and an unlisted beta header.
  const base = {
    method: 'POST',
    path: '/v1/messages',
    query: '',
    headers: {
      values: { 'content-type': 'application/json' },
      credentials: { 'x-api-key': 'placeholder' },
    },
  };
  const ok = { model: 'claude-x', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] };
  const clean = await judgeModelRequest('claude', { ...base, body: ok });
  if (clean.problems.length) bad(`a clean request was refused: ${clean.problems.join('; ')}`);
  const tool = await judgeModelRequest('claude', {
    ...base,
    body: { ...ok, tools: [{ type: 'web_search_20250305', name: 'web_search' }] },
  });
  if (!tool.problems.some((p) => /refused 403/.test(p)))
    bad('the gate passed a server-side web_search tool: the replay cannot go red');
  const drop = await judgeModelRequest('claude', { ...base, body: { ...ok, brand_new_field: 1 } });
  if (!drop.problems.some((p) => /dropped brand_new_field/.test(p)))
    bad('an unknown field was dropped without being reported');
  const beta = await judgeModelRequest('claude', {
    ...base,
    headers: {
      ...base.headers,
      values: { ...base.headers.values, 'anthropic-beta': 'files-api-2025-04-14' },
    },
    body: ok,
  });
  if (!beta.problems.some((p) => /refused 403/.test(p)))
    bad('the gate passed an unlisted anthropic-beta value');
  if (!failed)
    say(
      'self-test ok: the replay is green on a clean request and red on a server tool, an unknown field and an unlisted beta'
    );
  process.exit(failed ? 1 : 0);
}

if (flag('--fixtures')) {
  const only = val('--provider');
  for (const provider of PROVIDERS.filter((p) => !only || p === only)) {
    const dir = join(FIXTURES, provider);
    if (!existsSync(dir)) {
      bad(`no fixtures for ${provider}`);
      continue;
    }
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .sort();
    const requests = [];
    const cell = [];
    for (const f of files) {
      const fx = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      (fx.target === 'cell' ? cell : requests).push({ ...fx.request, id: f });
    }
    const { passed, used } = await judgeAll(provider, requests, cell, `fixture ${provider}`);
    for (const p of acknowledged(provider))
      if (!used.has(p))
        bad(`${provider}: expectations.json acknowledges ${p} but no fixture drops it`);
    say(`${provider}: ${passed}/${requests.length + cell.length} fixtures pass the gate`);
  }
  process.exit(failed ? 1 : 0);
}

const provider = val('--provider');
const dir = val('--recorded');
if (!provider || !PROVIDERS.includes(provider) || !dir) {
  console.error(
    'usage: replay-gate.mjs --provider <claude|codex|gemini> --recorded <dir> [--update-fixtures] | --fixtures | --self-test'
  );
  process.exit(2);
}
const rec = JSON.parse(readFileSync(join(dir, 'recorded.json'), 'utf8'));
const out = JSON.parse(readFileSync(join(dir, 'outbound.json'), 'utf8'));
const result = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8'));

if (result.mode === 'direct-adapter')
  say(
    `WARNING ${provider}: probed through the vendor's ACP adapter, not maude-agent. The wire is the vendor's and is judged below; Maude's own launch layer is NOT covered (see runDirect in probe.mjs).`
  );

// ---- the probe itself ran and the agent did its three turns
if (!result.ok)
  bad(`the probe did not complete: ${String(result.error ?? 'no error recorded').split('\n')[0]}`);
for (const name of ['simple', 'tool', 'edit']) {
  const s = result.scenarios?.[name];
  if (!s) bad(`scenario ${name} did not run`);
  else {
    if (!s.turnEnded) bad(`scenario ${name}: the turn did not end`);
    if (s.modelRequests < 1)
      bad(`scenario ${name}: the model got no request, the base URL is not taking effect`);
    if (name !== 'simple' && !s.toolResultReturned)
      bad(`scenario ${name}: no follow-up request carried the tool result`);
  }
}

// ---- every request passes the gate, and the gate keeps what the agent needs
const { passed, used } = await judgeAll(provider, rec.requests, rec.cell, provider);
for (const p of acknowledged(provider))
  if (!used.has(p))
    bad(
      `${provider}: expectations.json acknowledges ${p} but the gate no longer drops it (remove the line)`
    );
say(
  `${provider}: ${passed}/${rec.requests.length + rec.cell.length} recorded requests pass the gate (${rec.requests.length} to the model, ${rec.cell.length} to the cell)`
);

// ---- nothing went anywhere but the scripted model
if (!out.control?.dnsSeen || !out.control?.tlsSeen)
  bad('the probe sinks did not see their positive control');
if (out.attempts.length) {
  for (const a of out.attempts) bad(`outbound attempt during ${a.scenario}: ${JSON.stringify(a)}`);
} else
  say(
    `${provider}: no outbound attempt besides the scripted model (positive control seen: DNS and TLS)`
  );

// ---- the recorded credential headers hold only the placeholder
for (const r of rec.requests) {
  for (const [name, v] of Object.entries(r.headers?.credentials ?? {})) {
    if (v !== 'placeholder')
      bad(`${provider}: ${name} was not the placeholder in a ${r.path} request`);
  }
}

if (flag('--update-fixtures')) {
  const dest = join(FIXTURES, provider);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  const seen = new Set();
  let n = 0;
  const write = (target, r) => {
    const sig = `${target} ${requestSignature(r)}`;
    if (seen.has(sig)) return;
    seen.add(sig);
    n += 1;
    const request = {
      method: r.method,
      path: r.path,
      query: r.query,
      // Header values stay whole: the gate judges `anthropic-beta` and `anthropic-version` by value, and a
      // credential header never reaches `values` (the probe reduces it to "is it the placeholder").
      headers: {
        names: r.headers.names,
        values: r.headers.values,
        credentials: r.headers.credentials,
      },
      body: typeof r.body === 'string' ? redact(r.body) : redact(compact(r.body)),
    };
    const fx = {
      target,
      scenario: r.scenario,
      provider,
      ...(target === 'model' ? { toolSurface: toolSurface(r.body) } : {}),
      request,
    };
    writeFileSync(
      join(dest, `${String(n).padStart(2, '0')}-${target}-${r.scenario}.json`),
      `${JSON.stringify(fx, null, 2)}\n`
    );
  };
  for (const r of rec.requests) write('model', r);
  for (const r of rec.cell)
    write('cell', { ...r, headers: { ...r.headers, credentials: r.headers.credentials ?? {} } });
  say(`wrote ${n} fixtures to ${dest}`);
}

if (failed) {
  console.error(`[probe-replay] FAILED (${provider})`);
  process.exit(1);
}
say(`PASS (${provider})`);
