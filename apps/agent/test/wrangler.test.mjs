// wrangler.toml is part of the containment: no public route, no way in but the binding, the
// ceiling, the images in lockstep, and the bindings the code reads. A text check, not a TOML
// parser (the repo has none for Workers config); each assertion names the line it guards.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { PROVIDERS } from '../session-config.mjs';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const stripComments = (text) =>
  text
    .split('\n')
    .filter((l) => !l.trim().startsWith('#'))
    .join('\n');
const toml = readFileSync(here('../wrangler.toml'), 'utf8');
const live = stripComments(toml);
const worker = readFileSync(here('../worker.mjs'), 'utf8');

const containers = [...live.matchAll(/\[\[containers\]\]\n([\s\S]*?)(?=\n\[|$)/g)].map((m) => m[1]);

test('no route, no custom domain, no preview URL: the Worker has no way in but the binding', () => {
  assert.doesNotMatch(live, /^\s*routes?\s*=/m);
  assert.doesNotMatch(live, /custom_domain/);
  assert.match(live, /^preview_urls = false$/m);
  // workers.dev stays on only so a container rollout has a deployment to attach to; the router
  // 404s every public request (router.test.mjs)
  assert.match(live, /^workers_dev = true$/m);
});

test('Workers Logs keep no invocation record: the binding and relay secrets travel as request headers (S2 S-2)', () => {
  // `invocation_logs = false` drops the per-request record (URL, headers) but keeps the Worker's
  // own console lines, which carry only paths, statuses and refusal reasons.
  const section = live.match(/^\[observability\.logs\]\n([\s\S]*?)(?=\n\[|$)/m);
  assert.ok(section, 'no [observability.logs] table');
  assert.match(section[1], /^invocation_logs = false$/m);
  assert.match(live, /^\[observability\]\nenabled = true$/m, "the Worker's own log lines stay on");
  assert.doesNotMatch(live, /^invocation_logs = true$/m);
});

test('one container class per provider image, each capped at 2 and standard-1', () => {
  assert.equal(containers.length, Object.keys(PROVIDERS).length);
  for (const cfg of Object.values(PROVIDERS)) {
    const block = containers.find((b) => b.includes(`class_name = "${cfg.className}"`));
    assert.ok(block, `${cfg.className} has no [[containers]] entry`);
    assert.match(block, /^max_instances = 2$/m);
    assert.match(block, /^instance_type = "standard-1"$/m);
    assert.match(
      block,
      new RegExp(
        `^image = "registry\\.cloudflare\\.com/[0-9a-f]{32}/maude-agent-${cfg.image}:v\\d+\\.\\d+\\.\\d+"$`,
        'm'
      )
    );
  }
});

test('the three image tags are one release', () => {
  const tags = [...live.matchAll(/maude-agent-(?:claude|codex|gemini):(v[0-9A-Za-z.-]+)"/g)].map(
    (m) => m[1]
  );
  assert.equal(tags.length, 3);
  assert.equal(new Set(tags).size, 1, `tags differ: ${tags}`);
  assert.doesNotMatch(tags[0], /-/, 'an image tag in this file is a stable release, never an rc');
});

test('a billing comment sits above the ceiling, and the list price arithmetic is shown', () => {
  assert.match(toml, /WHAT ONE INSTANCE COSTS/);
  assert.match(toml, /\$0\.074 \/hour/);
  assert.match(toml, /Raising any ceiling is a billing/);
});

test('every Durable Object class is bound, exported by worker.mjs and migrated', () => {
  const bound = new Set([...live.matchAll(/^class_name = "(\w+)"$/gm)].map((m) => m[1]));
  for (const name of [...Object.values(PROVIDERS).map((p) => p.className), 'AgentIndex']) {
    assert.ok(bound.has(name), `${name} has no binding`);
    assert.match(worker, new RegExp(`export const ${name} =`), `${name} is not exported`);
    assert.match(
      live,
      new RegExp(`new_sqlite_classes = \\[[^\\]]*"${name}"`),
      `${name} is not migrated`
    );
  }
  assert.match(worker, /export \{ ContainerProxy \}/);
});

test('every binding the code reads is declared', () => {
  for (const cfg of Object.values(PROVIDERS)) {
    assert.match(live, new RegExp(`name = "${cfg.binding}"\\nclass_name = "${cfg.className}"`));
  }
  assert.match(live, /name = "AGENT_INDEX"\nclass_name = "AgentIndex"/);
  assert.match(
    live,
    /binding = "AI_KEY_HANDOUT"\nservice = "maude-cloud"\nentrypoint = "AiKeyHandout"/
  );
  assert.match(
    live,
    /binding = "AGENT_USAGE"\nservice = "maude-cloud"\nentrypoint = "AgentUsage"/,
    'the usage report has its own binding, apart from the key handout'
  );
  assert.match(live, /binding = "CELLS"\nservice = "maude-cells"/);
  assert.match(live, /^CELL_ZONE = "cloud\.maude\.sh"$/m);
});

test('no secret value lives in the file; the secrets are named in comments only', () => {
  assert.doesNotMatch(live, /AGENT_BINDING_SECRET\s*=/);
  assert.doesNotMatch(live, /AGENT_KILL\s*=/);
  assert.match(toml, /AGENT_BINDING_SECRET/);
  assert.match(toml, /AGENT_KILL/);
});

test('the cells Worker binding to this one stays off until maude-agent is deployed', () => {
  // Lead, 2026-12-01: a binding to a missing Worker fails the cells deploy, so the binding
  // ships commented out; enabling it is an owner step after the first maude-agent deploy.
  const raw = readFileSync(here('../../cells/wrangler.toml'), 'utf8');
  assert.match(raw, /# \[\[services\]\]\n# binding = "AGENT"\n# service = "maude-agent"/);
  const cells = stripComments(raw);
  assert.doesNotMatch(cells, /binding = "AGENT"/);
  const cellsWorker = readFileSync(here('../../cells/worker.mjs'), 'utf8');
  assert.match(cellsWorker, /\[AGENT_HOST\]: agentOutbound/);
});
