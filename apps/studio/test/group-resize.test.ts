// The eight squares around several selected objects: they grow together, one write.
import { describe, expect, test } from 'bun:test';

import { objectMove } from '../edit-ops/move.ts';
import { opLabel } from '../edit-ops/op-label.ts';
import { type GroupItem, nextBox, resizedBox } from '../editing/group-resize.ts';

const BOX = { left: 100, top: 100, width: 200, height: 100 };
const free = { shift: false, alt: false };

describe('the box', () => {
  test('a corner, an edge, ⇧ and ⌥', () => {
    expect(resizedBox(BOX, { x: 1, y: 1 }, 50, 20, free)).toEqual({
      ...BOX,
      width: 250,
      height: 120,
    });
    expect(resizedBox(BOX, { x: -1, y: 0 }, 50, 20, free)).toEqual({
      ...BOX,
      left: 150,
      width: 150,
    });
    expect(resizedBox(BOX, { x: 1, y: 1 }, 100, 10, { shift: true, alt: false })).toEqual({
      ...BOX,
      width: 300,
      height: 150,
    });
    expect(resizedBox(BOX, { x: 1, y: 0 }, 10, 0, { shift: false, alt: true })).toEqual({
      ...BOX,
      left: 90,
      width: 220,
    });
  });
});

describe('an object in it', () => {
  const item = (o: Partial<GroupItem>): GroupItem => ({
    target: { ref: { artboard: 'a', element: 'x' }, el: null as never },
    rect: { left: 200, top: 100, width: 100, height: 100 },
    k: 0.5,
    left: 200,
    top: 0,
    w: 200,
    h: 200,
    insetW: 0,
    insetH: 0,
    sizesW: true,
    sizesH: true,
    ...o,
  });
  test('keeps its place and its share, in its own px', () => {
    const to = { ...BOX, width: 400 };
    expect(nextBox(item({}), BOX, to)).toEqual({ left: 400, top: 0, width: 400, height: null });
  });
  test('a text keeps its size and its middle', () => {
    const to = { ...BOX, width: 400 };
    expect(nextBox(item({ sizesW: false }), BOX, to)).toMatchObject({ left: 500, width: null });
  });
});

test('one write: places, sizes, the far pin of an object kept by the right edge', () => {
  const src = `export default () => (<DCArtboard id="a"><div data-cd-id="x" style={{ position: "absolute", left: "10px", top: "10px", width: "50px" }} /><div data-cd-id="y" style={{ position: "absolute", right: "100px", top: "10px", width: "50px" }} /></DCArtboard>);`;
  const boxes = [
    { from: { left: 10, top: 10, w: 50, h: 20 }, left: 10, top: 10, width: 100 },
    { from: { left: 300, top: 10, w: 50, h: 20 }, left: 320, top: 10, width: 100 },
  ];
  const targets = [
    { artboard: 'a', element: 'x' },
    { artboard: 'a', element: 'y' },
  ];
  const out = objectMove.apply(src, {
    file: 'a.tsx',
    op: 'object.move',
    targets,
    params: { boxes },
  } as never).source;
  expect(out).toContain(
    'data-cd-id="x" style={{ position: "absolute", left: "10px", top: "10px", width: "100px" }}'
  );
  expect(out).toContain('right: "30px", top: "10px", width: "100px"');
  expect(opLabel('object.move', { boxes }, targets)).toMatch(/^Resized 2/);
});
