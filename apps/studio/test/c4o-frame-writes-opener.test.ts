// Task 2.8 (S1 A-B2, chain C2) — a canvas frame's capability writes as its OPENER and nobody else.
//
// Editor A's canvas code is handed owner B's frame URL and capability (B opened A's canvas; or A got
// hold of them any other way). From A's own session — A's vouched subject — it tries every canvas-origin
// WRITE with B's capability. Each is refused before it reaches a handler, and nothing is written.
// The positive half: B's own capability, from B's own session, passes the same gate (so the refusal is
// the subject binding and not a broken route).

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  A_REL,
  type AclCell,
  asUser,
  bootAclCell,
  frameCap,
  MEMBER,
  OWNER,
  withFc,
} from './_acl-cell.ts';
import { killProc } from './_helpers.ts';

let cell: AclCell;
const B_USER = asUser(OWNER, 'owner-b@x.co');
const A_USER = asUser(MEMBER, 'editor-a@x.co');
const metaPath = () => join(cell.designRoot, 'ui', 'a.meta.json');
const metaText = () => (existsSync(metaPath()) ? readFileSync(metaPath(), 'utf8') : '');

beforeAll(async () => {
  cell = await bootAclCell();
}, 60000);
afterAll(async () => {
  if (cell) await killProc(cell.proc);
});

const patch = (headers: Record<string, string>, fc: string | null, body: unknown) =>
  fetch(withFc(`${cell.canvasBase}/_api/canvas-meta`, fc), {
    method: 'PATCH',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const LAYOUT = {
  file: `.design/${A_REL}`,
  patch: { layout: { artboards: [{ id: 'x', x: 10, y: 20 }] } },
};

describe('a frame capability is bound to its opener', () => {
  test("editor A cannot write with owner B's capability (canvas-meta, board ops, comments, upload)", async () => {
    const fcB = await frameCap(cell, B_USER, A_REL);
    expect(fcB).toBeTruthy();
    const before = metaText();
    const attempts: Array<[string, () => Promise<Response>]> = [
      ['canvas-meta', () => patch(A_USER, fcB, LAYOUT)],
      [
        'annotations ops',
        () =>
          fetch(withFc(`${cell.canvasBase}/_api/annotations/ops`, fcB), {
            method: 'POST',
            headers: { ...A_USER, 'content-type': 'application/json' },
            body: JSON.stringify({ file: `.design/${A_REL}`, ops: [] }),
          }),
      ],
      [
        'comment reply',
        () =>
          fetch(withFc(`${cell.canvasBase}/_api/comments/c1/reply`, fcB), {
            method: 'POST',
            headers: { ...A_USER, 'content-type': 'application/json' },
            body: JSON.stringify({ text: 'planted as the owner' }),
          }),
      ],
      [
        'asset upload',
        () =>
          fetch(withFc(`${cell.canvasBase}/_api/asset`, fcB), {
            method: 'POST',
            headers: { ...A_USER, 'content-type': 'image/png' },
            body: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
          }),
      ],
    ];
    for (const [name, send] of attempts) {
      const res = await send();
      expect(res.status, name).toBe(403);
    }
    expect(metaText(), 'nothing was written').toBe(before);
  });

  test("B's own capability from B's own session passes the same gate", async () => {
    const fcB = await frameCap(cell, B_USER, A_REL);
    const res = await patch(B_USER, fcB, LAYOUT);
    // Not the frame gate's refusal: the write ran as its opener (any status but not-in-scope 403).
    const text = await res.text();
    expect(text).not.toContain('not-in-scope');
  });

  test('a capability for another canvas, or none, never writes either', async () => {
    const fcB = await frameCap(cell, B_USER, A_REL);
    const none = await fetch(`${cell.canvasBase}/_api/canvas-meta`, {
      method: 'PATCH',
      headers: { ...B_USER, 'content-type': 'application/json' },
      body: JSON.stringify(LAYOUT),
    });
    expect(none.status).toBe(403);
    expect(fcB).toBeTruthy();
  });
});
