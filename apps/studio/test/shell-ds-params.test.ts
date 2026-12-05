// A headless capture of a canvas (`maude design screenshot`, smoke, canvas-rects) opens
// `/_canvas-shell.html?canvas=<rel>` on the main origin and follows its 307. That URL named no design-system
// stylesheet, so the shell linked none and every capture came out unstyled (Bidibum, 2026-12-05: plain
// text, no DS CSS). The 307 now carries the stylesheets the studio would hand that canvas
// (`ds/shell-ds-params.ts`, the twin of `client/canvas-url.js`): the pinned revision, else the published
// head, else (unconverted) the working files.

import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { newHead, serializeHead } from '../ds/head.ts';
import { buildRevision, revisionSiblings } from '../ds/revision.ts';
import { shellDsParams } from '../ds/shell-ds-params.ts';
import { bootServer, killProc, makeSandbox, nextPort } from './_helpers.ts';

const SYS = 'system/brand';

function writeConfig(designRoot: string) {
  writeFileSync(
    path.join(designRoot, 'config.json'),
    JSON.stringify({
      name: 'test',
      designRoot: '.design',
      formatVersion: 2,
      canvasGroups: [
        { label: 'System', path: 'system' },
        { label: 'UI', path: 'ui' },
      ],
      designSystems: [{ name: 'brand', path: SYS }],
      defaultDesignSystem: 'brand',
    })
  );
}

function writeSystemFiles(designRoot: string) {
  mkdirSync(path.join(designRoot, SYS, 'preview'), { recursive: true });
  mkdirSync(path.join(designRoot, 'ui'), { recursive: true });
  writeFileSync(path.join(designRoot, SYS, 'colors_and_type.css'), ':root{--accent:#fc0}');
  writeFileSync(path.join(designRoot, SYS, 'preview', '_components.css'), '.btn{color:red}');
  writeFileSync(path.join(designRoot, 'ui', 'page.tsx'), 'export default () => null;\n');
}

function writeRevision(designRoot: string, tokens: string): string {
  const dsAbs = path.join(designRoot, SYS);
  mkdirSync(path.join(dsAbs, 'revisions'), { recursive: true });
  const rev = buildRevision('brand', {
    'colors_and_type.css': tokens,
    'preview/_components.css': '.btn{color:blue}',
  });
  writeFileSync(path.join(dsAbs, 'revisions', `${rev.id}.json`), rev.bytes);
  for (const s of revisionSiblings(rev.id, rev.body))
    writeFileSync(path.join(dsAbs, s.path), s.text);
  return rev.id;
}

function writeHead(designRoot: string, head: string) {
  const doc = newHead('brand', { head, base: head });
  writeFileSync(path.join(designRoot, SYS, 'revisions', 'head.json'), serializeHead(doc));
}

describe('shellDsParams — the stylesheets the studio would hand a canvas', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'shell-ds-params-'));
    writeConfig(root);
    writeSystemFiles(root);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test('an unconverted system: its working files', () => {
    expect(shellDsParams(root, 'ui/page.tsx')).toEqual({
      tokens: `${SYS}/colors_and_type.css`,
      components: `${SYS}/preview/_components.css`,
      layout: null,
    });
  });

  test('a converted system: the published head revision, not the working files', () => {
    const head = writeRevision(root, ':root{--accent:#f00}');
    writeHead(root, head);
    expect(shellDsParams(root, 'ui/page.tsx')).toEqual({
      tokens: `${SYS}/revisions/${head}.tokens.css`,
      components: `${SYS}/revisions/${head}.components.css`,
      layout: null,
    });
  });

  test('a canvas that pins a revision (meta dsRev) renders that one', () => {
    const old = writeRevision(root, ':root{--accent:#00f}');
    const head = writeRevision(root, ':root{--accent:#f00}');
    writeHead(root, head);
    writeFileSync(path.join(root, 'ui', 'page.meta.json'), JSON.stringify({ dsRev: old }));
    expect(shellDsParams(root, 'ui/page.tsx')?.tokens).toBe(`${SYS}/revisions/${old}.tokens.css`);
  });

  test('a pin this disk cannot render falls back to the head', () => {
    const head = writeRevision(root, ':root{--accent:#f00}');
    writeHead(root, head);
    writeFileSync(
      path.join(root, 'ui', 'page.meta.json'),
      JSON.stringify({ dsRev: 'a'.repeat(64) })
    );
    expect(shellDsParams(root, 'ui/page.tsx')?.tokens).toBe(`${SYS}/revisions/${head}.tokens.css`);
  });

  test("a system's own specimen: its working files and its layout chrome", () => {
    writeHead(root, writeRevision(root, ':root{}'));
    expect(shellDsParams(root, `${SYS}/preview/buttons.tsx`)).toEqual({
      tokens: `${SYS}/colors_and_type.css`,
      components: `${SYS}/preview/_components.css`,
      layout: `${SYS}/preview/_layout.css`,
    });
  });
});

describe('the main origin 307 carries the canvas stylesheets to the capture', () => {
  const box = makeSandbox();
  writeConfig(box.designRoot);
  writeSystemFiles(box.designRoot);
  let proc: Awaited<ReturnType<typeof bootServer>> | null = null;
  let port = 0;
  afterAll(async () => {
    if (proc) await killProc(proc);
  });

  const location = async (q: string) => {
    if (!proc) {
      port = nextPort();
      proc = await bootServer(box.root, port, { MAUDE_NO_AUTOBUILD: '1' });
    }
    const r = await fetch(`http://localhost:${port}/_canvas-shell.html?${q}`, {
      redirect: 'manual',
    });
    expect(r.status).toBe(307);
    return new URL(r.headers.get('location') ?? '').searchParams;
  };

  test('a screenshot URL (canvas only) gets the tokens and components', async () => {
    const q = await location('canvas=ui%2Fpage.tsx');
    expect(q.get('tokens')).toBe(`${SYS}/colors_and_type.css`);
    expect(q.get('components')).toBe(`${SYS}/preview/_components.css`);
  }, 60_000);

  test('a caller that names its own stylesheets keeps them', async () => {
    const q = await location('canvas=ui%2Fpage.tsx&tokens=system%2Fx.css');
    expect(q.get('tokens')).toBe('system/x.css');
    expect(q.has('components')).toBe(false);
  }, 60_000);
});
