// r4 #10 — "I had a design system created, but it came out as a static page and offers Convert". The chat's
// agent follows the BUNDLED design plugin (DDR-168). Its "create a design system" path must start the system on
// its Design system canvas (`maude design ds make`), not scaffold a v1 folder. This pins the words the agent
// reads: the command and the skill both send a new system through `ds make` before any scaffold.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'plugins', 'design');
const read = (rel) => readFileSync(join(root, rel), 'utf8');

test('setup-ds starts a new system with `ds make` before the scaffold steps', () => {
  const md = read('commands/setup-ds.md');
  const make = md.indexOf('maude design ds make <name>');
  assert.ok(make > 0, 'setup-ds.md must tell the agent to run `maude design ds make <name>`');
  assert.ok(
    make < md.indexOf('### Step 1.5'),
    '`ds make` comes before the inspiration-library / scaffold steps'
  );
  assert.match(md, /never as a static folder page/i);
  assert.match(md, /fallback/i);
});

test('the design-system skill bootstraps first-bootstrap / additional-ds through `ds make`', () => {
  const skill = read('skills/design-system/SKILL.md');
  assert.match(skill, /A new system in a Maude project starts on its canvas/);
  assert.match(skill, /maude design ds make <target_ds>/);
  const boot = read('skills/design-system/_bootstrap.md');
  assert.match(boot, /every new system you start yourself in a Maude project/);
});

// #236 — `/design:setup-ds` on a formatVersion 2 project ended in the V1 folder shape: `ds make` answered
// 401 (a server the desktop app started, fixed in 425ff2580) and the agent took the staged-scaffold fallback,
// whose roster never named a V2 file, so reconciliation and the critics passed without them.
test('a refused `ds make` falls back only for a format / unknown-verb refusal, not a 401 or a dead server', () => {
  const md = read('commands/setup-ds.md');
  assert.match(md, /api-key-required/);
  assert.match(md, /not a reason to fall back/i);
});

test('the fallback scaffold on a formatVersion 2 project ends in the V2 shape', () => {
  const boot = read('skills/design-system/_bootstrap.md');
  const roster = boot.slice(
    boot.indexOf('# 000-scaffold-roster.yaml'),
    boot.indexOf('Reconciliation rule')
  );
  for (const f of [
    'tokens.json',
    'components.json',
    'design-system.tsx',
    'design-system.meta.json',
  ]) {
    assert.ok(roster.includes(`path: "${f}"`), `the scaffold roster names ${f}`);
  }
  assert.match(boot, /maude migrate v2 --json/);
  assert.match(boot, /"ds\.tokens"/);
  assert.match(boot, /\/design:system migrate <ds>/);
  const md = read('commands/setup-ds.md');
  assert.match(md, /formatVersion/);
  assert.match(md, /maude migrate v2 --json/);
});

test('bootstrap screenshots use --port/--canvas, never a --url to _canvas-shell.html (403 not-in-scope)', () => {
  const boot = read('skills/design-system/_bootstrap.md');
  assert.doesNotMatch(boot, /--url "http:\/\/localhost:\$PORT\/_canvas-shell\.html/);
  assert.match(boot, /maude design screenshot --port "\$PORT" --canvas "ui\/<ds>-moodboard\.tsx"/);
  assert.match(boot, /--port "\$PORT" --canvas "system\/<ds>\/preview\/colors-accent\.tsx"/);
});

test('parallel scaffold sub-agents capture in their own agent-browser session', () => {
  const prompts = read('templates/design-system-inspiration/SUB-AGENT-PROMPTS.md');
  assert.match(prompts, /AGENT_BROWSER_SESSION/);
  assert.match(read('skills/design-system/_bootstrap.md'), /AGENT_BROWSER_SESSION/);
});
