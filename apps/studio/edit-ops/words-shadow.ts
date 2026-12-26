// edit-ops/words-shadow.ts — a drop shadow and a layer blur as numbers (the Effects section), and back to CSS.
//
// Where a shadow is written depends on what casts it: a box has `box-shadow`; a text casts the shadow of its letters
// (`text-shadow`), not of the box around them; a drawn path the shadow of its line (`filter: drop-shadow()`). The words
// are the same everywhere — X, Y, blur, colour — and only a box has a spread. Pure: no DOM, no React.

import type { CssPatch } from './words-css.ts';
import {
  type Colour,
  colourFromCss,
  colourToCss,
  elevationToCss,
  isCssColor,
} from './words-paint.ts';

export type ShadowChannel = 'box' | 'text' | 'path';
export interface ShadowWords {
  x: number;
  y: number;
  blur: number;
  spread: number;
  color: Colour;
}

/** What "+" and Custom start from: soft, a little below. */
export const NEW_SHADOW: ShadowWords = {
  x: 0,
  y: 8,
  blur: 24,
  spread: 0,
  color: { paint: { css: '#000000' }, opacity: 25 },
};

export const shadowChannelFor = (kind: string | null | undefined): ShadowChannel =>
  kind === 'text' ? 'text' : kind === 'path' ? 'path' : 'box';

/** Split at `sep` outside brackets. */
function parts(s: string, sep: ',' | ' '): string[] {
  const out: string[] = [];
  let depth = 0;
  let at = '';
  for (const c of s) {
    if (c === '(') depth += 1;
    else if (c === ')') depth -= 1;
    if (depth === 0 && (sep === ',' ? c === ',' : /\s/.test(c))) {
      if (at.trim()) out.push(at.trim());
      at = '';
    } else at += c;
  }
  if (at.trim()) out.push(at.trim());
  return out;
}

const LEN_RE = /^(-?\d*\.?\d+)(?:px)?$/;
const RING_RE = /^inset\s/i;

/** One shadow layer as words; null for what they cannot say (an inset, a token, `em`). */
export function shadowWords(layer: string): ShadowWords | null {
  const nums: number[] = [];
  let color: string | null = null;
  for (const t of parts(layer, ' ')) {
    const m = LEN_RE.exec(t);
    if (m) nums.push(Number(m[1]));
    else if (color === null && (isCssColor(t) || /^var\(--[\w-]+/.test(t))) color = t;
    else return null;
  }
  if (nums.length < 2 || nums.length > 4) return null;
  const [x = 0, y = 0, blur = 0, spread = 0] = nums;
  return { x, y, blur, spread, color: colourFromCss(color ?? '#000000') };
}

const px = (n: number) => `${Math.round(n * 100) / 100}px`;
const layerCss = (s: ShadowWords, channel: ShadowChannel) =>
  [px(s.x), px(s.y), px(Math.max(0, s.blur)), ...(channel === 'box' ? [px(s.spread)] : [])]
    .concat(colourToCss(s.color))
    .join(' ');

// ── filter: blur() and drop-shadow() live in one property, with whatever else a photo or an agent wrote there ──

const filtersOf = (css: Record<string, string>): string[] => {
  const raw = css.filter?.trim();
  return raw && !/^none$/i.test(raw) ? parts(raw, ' ') : [];
};
const withFilter = (css: Record<string, string>, name: string, value: string | null): CssPatch => {
  const rest = filtersOf(css).filter((f) => !f.toLowerCase().startsWith(`${name}(`));
  const all = value ? [...rest, value] : rest;
  return { filter: all.length ? all.join(' ') : null };
};
const innerOf = (fn: string) => fn.slice(fn.indexOf('(') + 1, -1);

/** null = no shadow; 'other' = one these words cannot say (several layers, a token, an inner shadow). */
export function shadowFromCss(
  css: Record<string, string>,
  channel: ShadowChannel
): ShadowWords | 'other' | null {
  if (channel === 'path') {
    const all = filtersOf(css).filter((f) => /^drop-shadow\(/i.test(f));
    if (!all.length) return null;
    return (all.length === 1 && shadowWords(innerOf(all[0] as string))) || 'other';
  }
  const raw = css[channel === 'text' ? 'text-shadow' : 'box-shadow']?.trim();
  if (!raw || /^none$/i.test(raw)) return null;
  // a border drawn Inside shares `box-shadow`: it is the Border section's
  const layers = parts(raw, ',').filter((l) => channel === 'text' || !RING_RE.test(l));
  if (!layers.length) return null;
  return (layers.length === 1 && shadowWords(layers[0] as string)) || 'other';
}

export function shadowToCss(
  s: ShadowWords | null,
  channel: ShadowChannel,
  css: Record<string, string>
): CssPatch {
  if (channel === 'path')
    return withFilter(css, 'drop-shadow', s ? `drop-shadow(${layerCss(s, channel)})` : null);
  if (channel === 'text') return { 'text-shadow': s ? layerCss(s, channel) : null };
  return elevationToCss(s ? { css: layerCss(s, channel) } : 'flat', css['box-shadow']);
}

/** The layer blur in px; 0 = sharp. */
export function blurFromCss(css: Record<string, string>): number {
  const fn = filtersOf(css).find((f) => /^blur\(/i.test(f));
  const m = fn ? LEN_RE.exec(innerOf(fn).trim()) : null;
  return m ? Number(m[1]) : 0;
}
export const blurToCss = (n: number, css: Record<string, string>): CssPatch =>
  withFilter(css, 'blur', n > 0 ? `blur(${px(n)})` : null);
