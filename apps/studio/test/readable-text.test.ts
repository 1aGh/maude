import { expect, test } from 'bun:test';

import { objectInsertShape } from '../edit-ops/insert-shape.ts';
import { alignInFrame } from '../editing/arrange.ts';
import { contrast, solidRgb } from '../editing/readable-text.ts';

test('solidRgb reads what is really painted', () => {
  expect(solidRgb('rgb(43, 29, 20)')).toEqual([43, 29, 20]);
  expect(solidRgb('rgba(0, 0, 0, 0)')).toBeNull();
  expect(solidRgb('transparent')).toBeNull();
});

test('a dark text on a dark fill is unreadable, the page colour is not', () => {
  expect(contrast([44, 31, 23], [43, 29, 20])).toBeLessThan(2);
  expect(contrast([245, 239, 234], [43, 29, 20])).toBeGreaterThan(10);
});

test('light: the new text takes the page colour', () => {
  const src = `export default () => (<DCArtboard id="a"></DCArtboard>);`;
  const make = (light?: boolean) =>
    objectInsertShape.apply(src, {
      op: 'object.insert-shape',
      file: 'a.tsx',
      targets: [],
      params: { kind: 'text', artboard: 'a', at: { x: 1, y: 2 }, ...(light ? { light } : {}) },
    } as never).source;
  expect(make()).toContain('color: "var(--fg-0, #18181b)"');
  expect(make(true)).toContain('color: "var(--bg-0, #ffffff)"');
});

test('one object aligns to its frame: the edge or the middle it was asked for, one axis only', () => {
  const frame = { left: 100, top: 100, width: 500, height: 300 };
  const box = { left: 150, top: 120, width: 100, height: 50 };
  expect(alignInFrame('align.left', box, frame, 0.5)).toEqual({ dx: -100, dy: 0 });
  expect(alignInFrame('align.hcentre', box, frame, 0.5)).toEqual({ dx: 300, dy: 0 });
  expect(alignInFrame('align.bottom', box, frame, 0.5)).toEqual({ dx: 0, dy: 460 });
});
