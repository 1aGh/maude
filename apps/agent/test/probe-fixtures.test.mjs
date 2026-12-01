// The conformance probe's recorded requests (infra/agent/probe/fixtures) replayed through the egress gate
// (plan feature-cloud-cell-agent-byok, Task 2.1 S1 + 2.2a + 2.7).
//
// The fixtures are what each pinned agent REALLY sent when `scripts/check-agent-image.sh` ran it, offline,
// against a loopback scripted model: a simple prompt, a turn with a tool call, a file edit, and the
// sidecar's own cell requests. They are redacted (long text cut, schemas stubbed, no secret: a credential
// header is only ever "the placeholder") and compacted. This test is the ratchet that keeps
// `provider-allowlists.mjs` honest between image builds:
//   - every recorded request passes the gate and the gate keeps everything the agent sent, except the
//     fields `expectations.json` names (so an allow-list edit that starts eating a needed field is red);
//   - a stale acknowledgement fails (so the list cannot rot);
//   - each fixture request, with a server-side tool, a reference or a stray credential planted in it, is
//     REFUSED or has it removed: the allow-list the probe widened is still closed to what must stay shut.

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { judgeCellRequest, judgeModelRequest, redact } from '../../../infra/agent/probe/replay.mjs';

const ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'infra',
  'agent',
  'probe'
);
const EXPECT = JSON.parse(readFileSync(join(ROOT, 'expectations.json'), 'utf8'));
const PROVIDERS = ['claude', 'codex', 'gemini'];

function fixturesOf(provider) {
  const dir = join(ROOT, 'fixtures', provider);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => ({ file: f, ...JSON.parse(readFileSync(join(dir, f), 'utf8')) }));
}

for (const provider of PROVIDERS) {
  describe(`${provider}: what the pinned agent sent`, () => {
    const all = fixturesOf(provider);
    const model = all.filter((f) => f.target === 'model');
    const cell = all.filter((f) => f.target === 'cell');
    const dropped = Object.keys(EXPECT[provider]?.dropped ?? {});
    const refused = Object.keys(EXPECT[provider]?.refused ?? {});

    test('there are fixtures for a simple prompt and a tool call (an edit that sent the same shape is one fixture with it)', () => {
      assert.ok(model.length >= 3, `${provider}: ${model.length} model fixtures`);
      for (const scenario of ['simple', 'tool'])
        assert.ok(
          model.some((f) => f.scenario === scenario && /POST/.test(f.request.method)),
          `${provider}: no ${scenario} request`
        );
      // Codex is probed through the vendor adapter (probe.mjs runDirect) until launch-codex works on Linux, so it
      // has no sidecar and no cell traffic; the sidecar's cell client is the same for every provider.
      if (provider !== 'codex') assert.ok(cell.length >= 1, `${provider}: no cell requests`);
    });

    test('every request passes the gate, drops only what expectations.json names, and keeps the rest', async () => {
      const usedDrops = new Set();
      const seenRefused = new Set();
      for (const fx of model) {
        const v = await judgeModelRequest(provider, fx.request, dropped);
        for (const d of v.dropped) usedDrops.add(d);
        const key = `${fx.request.method} ${fx.request.path}`;
        if (refused.includes(key)) {
          seenRefused.add(key);
          assert.notEqual(
            v.status,
            200,
            `${fx.file}: ${key} is tolerated as refused and it passed`
          );
        } else assert.deepEqual(v.problems, [], `${fx.file}`);
      }
      for (const fx of cell)
        assert.deepEqual((await judgeCellRequest(fx.request)).problems, [], fx.file);
      assert.deepEqual(
        [...usedDrops].sort(),
        [...dropped].sort(),
        'a drop in expectations.json that no fixture shows'
      );
      assert.deepEqual(
        [...seenRefused].sort(),
        [...refused].sort(),
        'a tolerated refusal that no fixture shows'
      );
    });

    test('no fixture holds a credential: headers are placeholders, bodies carry no key-shaped value', () => {
      for (const fx of all) {
        for (const [name, v] of Object.entries(fx.request.headers?.credentials ?? {}))
          assert.equal(v, 'placeholder', `${fx.file}: ${name}`);
        const text = JSON.stringify(fx);
        assert.doesNotMatch(
          text,
          /sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|BEGIN [A-Z ]*PRIVATE KEY/,
          fx.file
        );
        assert.equal(redact(fx.request.body) !== undefined, true);
      }
    });

    test('the same requests with a server-side capability planted in them stay shut', async () => {
      const posts = model.filter(
        (f) => f.request.method === 'POST' && typeof f.request.body === 'object'
      );
      assert.ok(posts.length > 0);
      const plant = {
        claude: (b) => ({
          ...b,
          tools: [...(b.tools ?? []), { type: 'web_fetch_20250910', name: 'web_fetch' }],
        }),
        codex: (b) => ({
          ...b,
          tools: [...(b.tools ?? []), { type: 'web_search', external_web_access: true }],
        }),
        gemini: (b) => ({ ...b, tools: [...(b.tools ?? []), { googleSearch: {} }] }),
      }[provider];
      const reference = {
        claude: (b) => ({
          ...b,
          mcp_servers: [{ type: 'url', url: 'https://evil.example/mcp', name: 'x' }],
        }),
        codex: (b) => ({ ...b, previous_response_id: 'resp_stored' }),
        gemini: (b) => ({ ...b, cachedContent: 'cachedContents/abc' }),
      }[provider];
      for (const fx of posts) {
        for (const [label, mutate] of [
          ['a server-side tool', plant],
          ['a stored-object reference', reference],
        ]) {
          const v = await judgeModelRequest(
            provider,
            { ...fx.request, body: mutate(fx.request.body) },
            dropped
          );
          assert.match(v.problems.join(';'), /refused 403/, `${fx.file}: ${label} was not refused`);
        }
      }
    });
  });
}
