// A drawn path (Pen, Combine) takes a size as new points: `width` / `height` on its svg would only add room around it.
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { editStyles } from '../canvas-edit.ts';
import { resizePath } from '../edit-ops/path-resize.ts';
import { ownSvgRefs } from '../edit-ops/svg-refs.ts';

const SRC = `export default () => (
  <DCArtboard id="a">
    <svg data-cd-id="path" data-shape="path" width="60" height="100" viewBox="0 0 60 100" style={{ position: "absolute", left: "10px", top: "20px" }}><path d="M0 0L60 100" /></svg>
    <div data-cd-id="box" style={{ width: "10px" }} />
  </DCArtboard>
);
`;

describe('resizing a drawn path', () => {
  test('the points move, the box and the view box follow', () => {
    const out = resizePath('a.tsx', SRC, { id: 'path' }, { width: '120px', height: '50px' });
    expect(out).toContain('width="120" height="50" viewBox="0 0 120 50"');
    expect(out).toContain('d="M0 0L120 50"');
  });
  test('one side alone keeps the other; no px, no path: nothing to do', () => {
    expect(resizePath('a.tsx', SRC, { id: 'path' }, { width: '30px' })).toContain(
      'd="M0 0L30 100"'
    );
    expect(resizePath('a.tsx', SRC, { id: 'path' }, { width: '100%' })).toBeNull();
    expect(resizePath('a.tsx', SRC, { id: 'box' }, { width: '30px' })).toBeNull();
  });
  test('a drag writes the size as points and the place as style, in one write', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'path-resize-')), 'a.tsx');
    writeFileSync(file, SRC);
    await editStyles(
      file,
      [{ id: 'path' }],
      [
        { key: 'width', value: '120px' },
        { key: 'left', value: '-50px' },
      ]
    );
    const out = readFileSync(file, 'utf8');
    expect(out).toContain('d="M0 0L120 100"');
    expect(out).toContain('left: "-50px"');
    expect(out).not.toMatch(/width: "120px"/);
  });
});

test('a combined shape grows with everything it is cut by', () => {
  const src = `export default () => (<DCArtboard id="a"><svg data-cd-id="s" data-shape="path" data-combine="subtract" width="10" height="10" viewBox="0 0 10 10" style={{ fill: "red" }}><defs><mask id="m" maskUnits="userSpaceOnUse" x="-200" y="-200" width="410" height="410"><rect x="-200" y="-200" width="410" height="410" fill="white" /><path d="M0 0L5 5Z" fill="black" /></mask></defs><path d="M0 0L10 10Z" mask="url(#m)" /></svg></DCArtboard>);`;
  const out = resizePath('a.tsx', src, { id: 's' }, { width: '20px', height: '30px' }) ?? '';
  expect(out).toContain('<rect x="-200" y="-200" width="420" height="430"');
  expect(out).toContain('d="M0 0L10 15Z"');
  expect(out).toContain('d="M0 0L20 30Z"');
});

test('a copy of a combined shape is cut by its own mask', () => {
  const mask = '<svg><path mask="url(#subtract-mask)" /><mask id="subtract-mask" /></svg>';
  expect(ownSvgRefs(mask, mask)).toBe(
    '<svg><path mask="url(#subtract-mask-2)" /><mask id="subtract-mask-2" /></svg>'
  );
  expect(ownSvgRefs(mask, `${mask} id="subtract-mask-2"`)).toContain('url(#subtract-mask-3)');
  expect(ownSvgRefs('<path mask="url(#page)" />', mask)).toBe('<path mask="url(#page)" />');
});
