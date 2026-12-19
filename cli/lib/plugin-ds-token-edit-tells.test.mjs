// #237 — an AI session wrote a converted system's `colors_and_type.css` / `tokens.json` directly: the app took it as
// an outside change, every canvas kept the published version, and nobody told the person that Keep + Update N
// canvases was needed. The words the agent reads must send a token change through the waiting-change path
// (`maude design ds pending`), and, when the files were written anyway, make it end its turn saying Keep + Update
// and where to find them.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'plugins', 'design');
const read = (rel) => readFileSync(join(root, rel), 'utf8');

const DOCS = ['skills/design/SKILL.md', 'skills/design-system/SKILL.md', 'commands/system.md'];

for (const rel of DOCS) {
  test(`${rel}: a token change goes through ds pending, or the turn ends naming Keep + Update`, () => {
    const md = read(rel);
    assert.match(md, /maude design ds pending <ds> --set <file\.json>/);
    assert.match(md, /changed outside the app/i, 'names what the person sees');
    assert.match(md, /\*\*Keep\*\*/);
    assert.match(md, /\*\*Update N canvases\*\*/);
    assert.match(md, /end (your|the) turn/i);
    assert.match(md, /dot on the system's row/i, 'says where to find it');
  });
}
