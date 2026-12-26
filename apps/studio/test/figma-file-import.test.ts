// A .fig the person chose, and a Figma ⌘C, become a canvas of layers — offline (routes/figma.ts, bin/_import-figma.mjs,
// editing/figma-paste.ts, client/v2/import/paste-layers.js).
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync, zstdDecompressSync } from 'node:zlib';

import type { Access } from '../access/scope.ts';
import { figmaScene } from '../editing/figma-paste.ts';
import { decodeFigClipboard, readFigContainer } from '../figma/fig-decode.ts';
import { readFigZip } from '../figma/fig-zip.ts';
import { createFigmaRoutes, nameFromFile } from '../routes/figma.ts';

const FIG = new Uint8Array(
  readFileSync(new URL('../../../.ai/fixtures/figma/2026-08-03/design.fig', import.meta.url))
);
const JAM = new Uint8Array(
  readFileSync(new URL('../../../.ai/fixtures/figma/2026-08-03/figjam.jam', import.meta.url))
);
const SCENE = readFigZip(FIG).get('canvas.fig') as Uint8Array;

const root = mkdtempSync(join(tmpdir(), 'maude-fig-'));
mkdirSync(join(root, '.design', 'ui'), { recursive: true });
afterAll(() => rmSync(root, { recursive: true, force: true }));

const route = (canEdit = true) =>
  createFigmaRoutes({
    root,
    designRel: '.design',
    access: () => ({ canvasOnly: false, can: () => canEdit }) as unknown as Access,
  }).find((r) => r.path === '/_api/figma/import-file') as ReturnType<
    typeof createFigmaRoutes
  >[number];
const send = async (bytes: Uint8Array, query = '', canEdit = true) => {
  const res = await route(canEdit).handle(
    new Request(`http://localhost/_api/figma/import-file${query}`, { method: 'POST', body: bytes }),
    {}
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

describe('POST /_api/figma/import-file', () => {
  test('a .fig becomes one canvas: its frames as artboards, their layers as layers', async () => {
    const r = await send(FIG, '?name=%C3%9Avod%20%E2%80%94%20v2.fig&folder=ui');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, canvas: 'ui/Uvod v2.tsx', artboards: 6 });
    const tsx = readFileSync(join(root, '.design/ui/Uvod v2.tsx'), 'utf8');
    expect(tsx.match(/<DCArtboard/g)).toHaveLength(6);
    expect(tsx).toContain('data-dc-element="Chip One"');
    expect(tsx).toContain('padding:');
  });

  test('a Figma copy is the same scene without the file around it', async () => {
    const r = await send(SCENE);
    expect(r.body).toMatchObject({ ok: true, canvas: 'ui/From Figma.tsx', artboards: 6 });
  });

  test('anything else is refused with a reason, and a viewer before that', async () => {
    expect(await send(new TextEncoder().encode('not a figma file at all'))).toMatchObject({
      status: 422,
      body: { ok: false, reason: 'not-a-fig' },
    });
    expect((await send(JAM)).body.reason).toBe('no-frames');
    expect((await send(FIG, '', false)).status).toBe(403);
  });

  test('names', () => {
    expect(nameFromFile('../../x.fig')).toBe('x');
    expect(nameFromFile('…')).toBeNull();
  });
});

describe('the clipboard container', () => {
  test('a deflated data chunk reads too, from the clipboard only', () => {
    const view = new DataView(SCENE.buffer, SCENE.byteOffset, SCENE.byteLength);
    const first = view.getUint32(12, true);
    const data = SCENE.subarray(16 + first + 4);
    const deflated = deflateRawSync(zstdDecompressSync(data));
    const out = new Uint8Array(16 + first + 4 + deflated.length);
    out.set(SCENE.subarray(0, 16 + first));
    new DataView(out.buffer).setUint32(16 + first, deflated.length, true);
    out.set(deflated, 16 + first + 4);
    expect(decodeFigClipboard(out, { fileKey: 'clip' }).document.surface).toBe('design');
    expect(() => readFigContainer(out)).toThrow('zstd');
  });

  test('the scene is taken out of the html, whole or not at all', () => {
    const b64 = Buffer.from(SCENE).toString('base64');
    const html = `<span data-buffer="<!--(figma)${b64}(/figma)-->"></span>`;
    expect(figmaScene(html)).toBe(b64);
    expect(figmaScene('<p>hello</p>')).toBeNull();
    expect(figmaScene(null)).toBeNull();
  });
});
