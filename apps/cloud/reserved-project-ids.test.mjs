// G-D2 defender S9 + attacker S1 (2026-12-03) — a project id is the first label of its address,
// `<id>.cloud.maude.sh`, so an id must never be a label the platform already routes elsewhere:
//   - `canvas-<p>`  is project p's canvas origin (provision.mjs, Cloud Phase 27) — a project
//                   named `canvas-acme` IS acme's canvas hostname, where co-member canvas code
//                   runs with allow-same-origin; the cells Worker refuses it as a tenant anyway;
//   - `t-<p>`       is a project's tunnel host (cells wrangler.toml MAUDE_TUNNEL_HOST);
//   - `render`      is the export render service (render.cloud.maude.sh, DDR-230);
//   - `view-<p>`    the retired gallery (already refused).
// Every mint point (the wizard, a trial, an operator's create) goes through validProjectId.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateTrialProject, validProjectId } from './checkout.mjs';

test('labels the platform routes elsewhere are never project ids', () => {
  for (const id of [
    'canvas-acme',
    'canvas-alligators',
    'canvas-a1',
    't-alligators',
    't-rex',
    'render',
    'view-acme',
    'canvas',
  ]) {
    assert.equal(validProjectId(id), false, id);
  }
});

test('ordinary ids, including ones that merely contain the words, stay valid', () => {
  for (const id of [
    'acme',
    'canvasser',
    'my-canvas',
    'renders',
    'rendering-lab',
    'tea-room',
    'at-t',
  ]) {
    assert.equal(validProjectId(id), true, id);
  }
});

test('a trial named after a reserved label is refused with the form sentence', () => {
  for (const name of ['Render', 'Canvas Alligators', 'T Rex']) {
    const verdict = validateTrialProject({ name });
    assert.equal(verdict.ok, false, name);
    assert.match(verdict.error, /cannot become a web address/);
  }
});
