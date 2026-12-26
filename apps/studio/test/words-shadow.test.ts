import { describe, expect, test } from 'bun:test';
import { polygonClip, sidesOf } from '../edit-ops/polygon.ts';
import {
  lineStrokeFromCss,
  lineStrokeToCss,
  pathDashFromCss,
  pathDashToCss,
} from '../edit-ops/words-paint.ts';
import {
  blurFromCss,
  blurToCss,
  NEW_SHADOW,
  shadowFromCss,
  shadowToCss,
} from '../edit-ops/words-shadow.ts';

describe('a shadow by hand', () => {
  test('a box: there and back, beside the border drawn Inside', () => {
    const css = { 'box-shadow': 'inset 0 0 0 2px var(--line)' };
    const patch = shadowToCss(NEW_SHADOW, 'box', css);
    expect(patch['box-shadow']).toBe(
      'inset 0 0 0 2px var(--line), 0px 8px 24px 0px color-mix(in srgb, #000000 25%, transparent)'
    );
    expect(shadowFromCss(patch as Record<string, string>, 'box')).toEqual(NEW_SHADOW);
    expect(shadowToCss(null, 'box', patch as Record<string, string>)).toEqual(css);
  });
  test('a text casts the shadow of its letters, a path of its line; neither has a spread', () => {
    expect(shadowToCss(NEW_SHADOW, 'text', {})).toEqual({
      'text-shadow': '0px 8px 24px color-mix(in srgb, #000000 25%, transparent)',
    });
    const path = shadowToCss(NEW_SHADOW, 'path', { filter: 'blur(4px)' });
    expect(path.filter).toBe(
      'blur(4px) drop-shadow(0px 8px 24px color-mix(in srgb, #000000 25%, transparent))'
    );
    expect(shadowFromCss(path as Record<string, string>, 'path')).toEqual(NEW_SHADOW);
  });
  test('what a person or an agent wrote is read; what the words cannot say is left alone', () => {
    expect(shadowFromCss({ 'box-shadow': '0 2px 8px rgba(0, 0, 0, 0.2)' }, 'box')).toMatchObject({
      y: 2,
      blur: 8,
      color: { paint: { css: 'rgba(0, 0, 0, 0.2)' }, opacity: 100 },
    });
    expect(shadowFromCss({ 'box-shadow': '0 1px 2px red, 0 4px 8px blue' }, 'box')).toBe('other');
    expect(shadowFromCss({ 'box-shadow': 'var(--shadow-md)' }, 'box')).toBe('other');
    expect(shadowFromCss({}, 'box')).toBeNull();
  });
  test('blur keeps the other filters', () => {
    const css = { filter: 'grayscale(1) blur(2px)' };
    expect(blurFromCss(css)).toBe(2);
    expect(blurToCss(6, css)).toEqual({ filter: 'grayscale(1) blur(6px)' });
    expect(blurToCss(0, { filter: 'blur(2px)' })).toEqual({ filter: null });
  });
});

test('a polygon says how many sides it has', () => {
  for (const n of [3, 6, 12]) expect(sidesOf(polygonClip(n))).toBe(n);
  expect(sidesOf('polygon(0% 0%, 100% 0%, 50% 80%)')).toBeNull();
  expect(sidesOf('circle(50%)')).toBeNull();
});

test('a drawn Line and a drawn path: colour, thickness, dashes', () => {
  const css = { 'border-top': '2px solid var(--bg-0, #ffffff)' };
  const s = lineStrokeFromCss(css);
  expect(s).toEqual({ color: { token: '--bg-0', fallback: '#ffffff' }, width: 2, dash: 'solid' });
  expect(lineStrokeToCss({ ...(s as NonNullable<typeof s>), width: 6, dash: 'dotted' })).toEqual({
    'border-top': '6px dotted var(--bg-0, #ffffff)',
  });
  expect(pathDashToCss('dashed', 4)).toEqual({ 'stroke-dasharray': '12 10' });
  expect(pathDashFromCss({ 'stroke-dasharray': '12, 10' })).toBe('dashed');
  expect(pathDashFromCss(pathDashToCss('dotted', 4) as Record<string, string>)).toBe('dotted');
  expect(pathDashFromCss({})).toBe('solid');
});
