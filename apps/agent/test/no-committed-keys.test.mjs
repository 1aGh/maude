// DDR-253: "the key is never in a ... test snapshot", and no fixture, image file or test in the agent's
// surface may carry a real-shaped provider key. A canary is fine; a key that could be live is not.
//
// Sweeps every TRACKED file under the agent Worker, the agent image, and the agent's studio, cloud and
// hub tests. A match is a provider key shape (`sk-ant-…`, `sk-proj-…`, `AIza…`) whose own text does not
// say it is a fixture (CANARY, TEST, FAKE, EXAMPLE). The scanner proves itself on planted keys built at
// run time, so this file holds no key-shaped literal of its own.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const KEY_SHAPES = [/sk-(?:ant|proj)-[A-Za-z0-9_-]{20,}/g, /AIza[0-9A-Za-z_-]{30,}/g];
const FIXTURE_WORD = /canary|test|fake|example/i;
const MAX_BYTES = 2_000_000;

/** The pathspecs of the sweep: the agent's whole surface. */
const SWEPT = [
  'apps/agent',
  'infra/agent',
  'apps/studio/test/agent-*',
  'apps/cloud/*.test.mjs',
  'apps/hub/test/agent-*',
];

/** Every key-shaped string in `text` that does not announce itself as a fixture. */
function realShapedKeys(text) {
  const hits = [];
  for (const shape of KEY_SHAPES) {
    for (const m of text.matchAll(shape)) {
      if (!FIXTURE_WORD.test(m[0])) hits.push(m[0]);
    }
  }
  return hits;
}

function trackedFiles() {
  const out = execFileSync('git', ['-C', ROOT, 'ls-files', '-z', '--', ...SWEPT], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return out.split('\0').filter(Boolean);
}

test('the scanner goes red on a planted real-shaped key and stays quiet on a canary', () => {
  // Built from parts so this file never holds a key-shaped literal.
  const anthropic = `${'sk-'}${'ant-api03-'}${'aB3dE6gH9jK2mN5pQ8sT1vW4yZ7'}`;
  const openai = `${'sk-'}${'proj-'}${'aB3dE6gH9jK2mN5pQ8sT1vW4yZ7'}`;
  const google = `${'AI'}${'za'}${'SyB3dE6gH9jK2mN5pQ8sT1vW4yZ7a0c2'}`;
  for (const key of [anthropic, openai, google]) {
    assert.deepEqual(
      realShapedKeys(`const k = "${key}";`),
      [key],
      `${key.slice(0, 8)} was not found`
    );
    // surrounded by the kinds of text a key sits in: a header, a URL query, a JSON value
    assert.equal(realShapedKeys(`x-api-key: ${key}\n`).length, 1);
    assert.equal(realShapedKeys(`?key=${key}&alt=sse`).length, 1);
  }
  for (const canary of [
    `${'sk-'}${'ant-api03-'}CANARY-person-key-0123456789abcdef`,
    `${'sk-'}${'proj-'}TEST-0123456789abcdefghijklmn`,
    `${'AI'}${'za'}FAKE-0123456789abcdefghijklmnopqrstu`,
    `${'sk-'}${'ant-'}EXAMPLE-0123456789abcdefghijklmn`,
  ]) {
    assert.deepEqual(realShapedKeys(canary), [], `${canary.slice(0, 12)} should be allowed`);
  }
  // Too short to be a key: prose and placeholders pass.
  assert.deepEqual(realShapedKeys('sk-ant-… AIza… sk-proj-xxxx'), []);
});

test('no tracked file in the agent surface holds a real-shaped provider key', () => {
  const files = trackedFiles();
  // A sweep that matched nothing proves nothing: these are the surfaces it must reach.
  for (const must of [
    'apps/agent/session-core.mjs',
    'apps/agent/test/session-core.test.mjs',
    'infra/agent/entrypoint.sh',
    'apps/studio/test/agent-relay.test.ts',
  ]) {
    assert.ok(files.includes(must), `the sweep does not reach ${must}`);
  }
  assert.ok(files.length > 30, `the sweep only saw ${files.length} files`);

  const found = [];
  for (const rel of files) {
    const abs = join(ROOT, rel);
    let size;
    try {
      size = statSync(abs).size;
    } catch {
      continue; // listed but deleted in this working tree
    }
    if (size > MAX_BYTES) continue;
    const text = readFileSync(abs, 'utf8');
    for (const hit of realShapedKeys(text)) found.push(`${rel}: ${hit.slice(0, 12)}…`);
  }
  assert.deepEqual(found, [], `real-shaped keys are committed:\n${found.join('\n')}`);
});
