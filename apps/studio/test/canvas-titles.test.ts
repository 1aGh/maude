// A canvas keeps the name a person typed ("Úvodní obrazovka") although its FILE stays inside the sync path
// charset (S1.23c): the typed name is the meta `title`, and the index hands it to every list by path.

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { filterIndexData } from '../access/filters.ts';
import { createApi } from '../api.ts';
import { namesFromPrompt, readCanvasName, shownTitle } from '../canvas-create.ts';
import { canvasName, setCanvasTitles } from '../client/shell/util.js';
import { checkRename, siblingNames } from '../client/v2/canvases/rename-model.js';
import { buildTree } from '../client/v2/canvases/tree-model.js';
import { type Context, createBus } from '../context.ts';
import { makeSandbox } from './_helpers.ts';

function studio() {
  const { root, designRoot } = makeSandbox();
  const ctx = {
    cfg: { canvasGroups: [{ label: 'Canvases', path: 'ui' }] } as Context['cfg'],
    projectLabel: 'test',
    bus: createBus(),
    paths: {
      repoRoot: root,
      designRel: '.design',
      designRoot,
      serverInfoFile: join(designRoot, '_server.json'),
      activeFile: join(designRoot, '_active.json'),
      commentsDir: join(designRoot, '_comments'),
      canvasStateDir: join(designRoot, '_canvas-state'),
      historyDir: join(designRoot, '_history'),
      tokensUrlRel: '',
      systemDirRel: 'system',
    },
  } as Context;
  const api = createApi(ctx, { onCommentsChanged: () => {} });
  const titles = async () =>
    ((await api.buildIndexData({ role: null, fresh: true })) as { canvasTitles?: object })
      .canvasTitles ?? {};
  const meta = (name: string) =>
    JSON.parse(readFileSync(join(designRoot, 'ui', `${name}.meta.json`), 'utf8'));
  return { api, designRoot, titles, meta };
}

describe('the name a person typed', () => {
  test('makes a sync-safe file and keeps its accents as the title', async () => {
    const { api, designRoot, titles, meta } = studio();
    const made = await api.createCanvas({ name: 'Úvodní  obrazovka', kind: 'blank' });
    expect(made).toMatchObject({ ok: true, rel: 'ui/Uvodni obrazovka.tsx' });
    expect(existsSync(join(designRoot, 'ui', 'Uvodni obrazovka.tsx'))).toBe(true);
    expect(meta('Uvodni obrazovka').title).toBe('Úvodní obrazovka');
    expect(await titles()).toEqual({ '.design/ui/Uvodni obrazovka.tsx': 'Úvodní obrazovka' });
  });

  test('a rename that changes only the accents changes the title, not the file', async () => {
    const { api, titles } = studio();
    await api.createCanvas({ name: 'Cenik', kind: 'blank' });
    expect(await titles()).toEqual({});
    const res = await api.moveCanvas({ file: 'ui/Cenik.tsx', toName: 'Ceník' });
    expect(res).toMatchObject({ ok: true, toRel: 'ui/Cenik.tsx', moved: [] });
    expect(await titles()).toEqual({ '.design/ui/Cenik.tsx': 'Ceník' });
    // and back to the plain name
    expect((await api.moveCanvas({ file: 'ui/Cenik.tsx', toName: 'Cenik' })).ok).toBe(true);
    expect(await titles()).toEqual({});
    // the same name again is still refused
    expect((await api.moveCanvas({ file: 'ui/Cenik.tsx', toName: 'Cenik' })).ok).toBe(false);
  });

  test('a rename to another name moves the file and the title together', async () => {
    const { api, titles, meta } = studio();
    await api.createCanvas({ name: 'Ceník', kind: 'blank' });
    const res = await api.moveCanvas({ file: 'ui/Cenik.tsx', toName: 'Jídelní lístek' });
    expect(res).toMatchObject({ ok: true, toRel: 'ui/Jidelni listek.tsx' });
    expect(meta('Jidelni listek').title).toBe('Jídelní lístek');
    expect(await titles()).toEqual({ '.design/ui/Jidelni listek.tsx': 'Jídelní lístek' });
  });

  test('a copy keeps the accents too', async () => {
    const { api, titles } = studio();
    await api.createCanvas({ name: 'Ceník', kind: 'blank' });
    const copy = await api.duplicateCanvas({ file: 'ui/Cenik.tsx' });
    expect(copy).toMatchObject({ ok: true, rel: 'ui/Cenik copy.tsx' });
    expect(await titles()).toMatchObject({ '.design/ui/Cenik copy.tsx': 'Ceník copy' });
  });

  test('a title that no longer belongs to its file is not shown', async () => {
    const { api, designRoot, titles } = studio();
    await api.createCanvas({ name: 'Pricing', kind: 'blank' });
    writeFileSync(join(designRoot, 'ui', 'Pricing.meta.json'), '{"title":"Someone else"}');
    expect(await titles()).toEqual({});
    expect(shownTitle('Pr‮icing', 'Pricing')).toBeNull();
    expect(shownTitle('Přicing', 'Pricing')).toBe('Přicing');
  });

  test('a canvas made from a sentence keeps the accents of its noun', () => {
    expect(namesFromPrompt('Udělej plakát na koncert').canvas).toBe('Plakát');
  });

  test('a name with nothing left for the file is still refused', () => {
    expect(readCanvasName('日本語').ok).toBe(false);
    expect(readCanvasName('_Úvod').ok).toBe(false);
    expect(readCanvasName(`${'ú'.repeat(61)}`).ok).toBe(false);
  });
});

describe('in the shell', () => {
  test('↵ sends the accented name; a clash of file names is said before sending', () => {
    expect(checkRename({ draft: 'Úvod', current: 'x', titled: true })).toEqual({
      kind: 'rename',
      name: 'Úvod',
    });
    const tree = {
      byPath: new Map([
        ['d', { canvases: [{ path: 'd/Uvod.tsx', name: 'Úvod', file: 'Uvod.tsx' }] }],
      ]),
    };
    const siblings = siblingNames(tree, 'd', 'd/x.tsx');
    expect(checkRename({ draft: 'Uvod', current: 'x', siblings, titled: true }).kind).toBe('error');
    expect(checkRename({ draft: 'Ůvod', current: 'x', siblings, titled: true }).kind).toBe('error');
  });

  test('every list shows the title by path, and a guest hears only the titles it may', () => {
    setCanvasTitles({ '.design/ui/Uvod.tsx': 'Úvod' });
    expect(canvasName('.design/ui/Uvod.tsx')).toBe('Úvod');
    expect(canvasName('ui/Uvod.tsx')).toBe('Úvod');
    expect(canvasName('.design/ui/Jiny.tsx')).toBe('Jiny');
    const groups = [
      {
        kind: 'canvas',
        label: 'UI',
        fullPath: '.design/ui',
        paths: ['.design/ui/Uvod.tsx'],
        dirs: [],
      },
    ];
    expect(buildTree({ groups, designRel: '.design' }).roots[0].canvases[0].name).toBe('Úvod');
    setCanvasTitles({});
    const seen = filterIndexData(
      {
        groups: [],
        canvasDesignSystems: {},
        canvasKinds: {},
        canvasTitles: { '.design/ui/A.tsx': 'Á', '.design/ui/B.tsx': 'B́' },
      } as never,
      {
        full: false,
        sees: (r: string) => r === 'ui/A.tsx',
        closure: () => null,
      } as never,
      '.design'
    ) as { canvasTitles?: object };
    expect(seen.canvasTitles).toEqual({ '.design/ui/A.tsx': 'Á' });
  });
});
