// edit-ops/crop-style.ts + editing/crop-rect.ts — a zoomed crop is cut to the picture's own box, turns as a whole, and
// measures as what is seen.
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { editAttribute, editStyles } from '../canvas-edit.ts';
import { besideCrop, cropClip, cropTransform, zoomIn } from '../edit-ops/crop-style.ts';
import { withRotation } from '../edit-ops/words-css.ts';
import { croppedRect } from '../editing/crop-rect.ts';

const C = { zoom: 2, x: 100, y: 0 };

describe('what is written', () => {
  test('the scale about the point, and the clip back to the box', () => {
    expect(cropTransform(C)).toBe('translate(-50%, 50%) scale(2)');
    expect(cropClip(C)).toBe('inset(0% 0% 50% 50%)');
    expect(cropTransform({ zoom: 1, x: 10, y: 10 })).toBeNull();
    expect(cropClip({ zoom: 1, x: 10, y: 10 })).toBeNull();
  });
  test('corners go into the clip, smaller by the zoom', () => {
    expect(cropClip(C, '16px')).toBe('inset(0% 0% 50% 50% round calc(16px / 2))');
    expect(cropClip(C, 'var(--r, 4px) 8px')).toBe(
      'inset(0% 0% 50% 50% round calc(var(--r, 4px) / 2) calc(8px / 2))'
    );
    expect(cropClip(C, '0')).toBe('inset(0% 0% 50% 50%)');
  });
  test('a rotation stays, outside the zoom, whichever came first', () => {
    const turned = cropTransform(C, 'rotate(10deg)');
    expect(turned).toBe('rotate(10deg) translate(-50%, 50%) scale(2)');
    expect(withRotation(cropTransform(C) as string, 10)).toBe(turned);
    expect(withRotation(turned as string, 0)).toBe('translate(-50%, 50%) scale(2)');
    expect(besideCrop(turned)).toBe('rotate(10deg)');
    expect(cropTransform({ zoom: 1, x: 0, y: 0 }, turned)).toBe('rotate(10deg)');
    expect(withRotation('translateX(4px)', 5)).toBe('translateX(4px) rotate(5deg)');
  });
  test('the older form is still read', () => {
    expect(zoomIn('scale(1.28)')).toBe(1.28);
    expect(zoomIn('rotate(4deg)')).toBe(1);
  });
});

describe('the rectangle', () => {
  // the enlarged picture as the browser reports it: the box 0,0 100×50 on screen at 0.5, scaled about (x, y)
  test('is the box on the page, not the enlarged picture', () => {
    // layout 200×100 at screen (10, 20), k = 0.5, zoom 2 about the right top corner
    const big = { left: 10 - 100, top: 20, width: 200, height: 100 };
    expect(croppedRect(big, 200, 100, { ...C, deg: 0 })).toEqual({
      left: 10,
      top: 20,
      width: 100,
      height: 50,
    });
  });
  test('and for a picture turned by 90°', () => {
    // upright box 200×100 centred at (0, 0); turned: 100×200. Zoom 2 about the right top corner of the picture, which
    // stands at the right bottom once turned: the enlarged one keeps that corner.
    const r = croppedRect({ left: -150, top: -300, width: 200, height: 400 }, 200, 100, {
      ...C,
      deg: 90,
    });
    expect(r.left).toBeCloseTo(-50);
    expect(r.top).toBeCloseTo(-100);
    expect([r.width, r.height]).toEqual([100, 200]);
  });
});

test('new corners on a zoomed crop reach its clip, by either write', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'crop-'));
  const file = join(dir, 'A.tsx');
  const src = `export default () => <img data-cd-id="p" data-image-fit="crop" style={{ objectPosition: "100% 0%", transform: "translate(-50%, 50%) scale(2)", clipPath: "inset(0% 0% 50% 50%)" }} />;\n`;
  try {
    writeFileSync(file, src);
    await editAttribute(file, 'p', 'style.borderRadius', '"12px"');
    expect(readFileSync(file, 'utf8')).toContain('round calc(12px / 2)');
    await editStyles(file, [{ id: 'p' }], [{ key: 'borderRadius', value: null }]);
    expect(readFileSync(file, 'utf8')).toContain('clipPath: "inset(0% 0% 50% 50%)"');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
