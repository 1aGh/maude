// client/v2/inspector/style-clip.js — Copy style / Paste style (⌥⌘C / ⌥⌘V): the look of an object, not where it stands,
// how big it is or how it arranges what is in it. Pure.
//
// The browser takes a style apart (`border-radius` into four corners, `background` into nine longhands); copied that way a
// paste wrote twenty properties, one ⌘Z each. Here the fill, the corners, the border and the shadow are read as the
// Inspector reads them and written as it writes them.

import {
  cornersFromCss,
  cornersToCss,
  fillFromCss,
  fillToCss,
} from '../../../edit-ops/words-paint.ts';
import { declaredOf } from './css-write.js';

const KEPT = [
  'border',
  'border-width',
  'border-style',
  'border-color',
  'outline',
  'outline-offset',
  'box-shadow',
  'opacity',
  'filter',
  'mix-blend-mode',
  'backdrop-filter',
  'stroke',
  'stroke-width',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-dasharray',
];
/** What only words show. */
const TYPE = [
  'color',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'line-height',
  'letter-spacing',
  'text-align',
  'text-transform',
  'text-decoration',
  'text-shadow',
];
const FILL = /^background/;
const CORNER = /^border-(?:(?:top|bottom)-(?:left|right)-)?radius$/;

const said = (css, k) => typeof css[k] === 'string' && css[k].trim() !== '' && css[k] !== 'none';

/**
 * The look of `el` as `{ property: value }`, or null when it has none of its own.
 * @param {any} el a selection payload
 */
export function styleOf(el) {
  const css = { ...declaredOf(el), ...(el?.customStyles ?? {}) };
  const out = {};
  for (const k of [...KEPT, ...TYPE]) if (said(css, k)) out[k] = css[k];
  // the whole shorthand says it all
  if (out.border) for (const k of ['border-width', 'border-style', 'border-color']) delete out[k];
  const keys = Object.keys(css);
  if (keys.some((k) => FILL.test(k))) {
    const fill = fillFromCss(css);
    if (fill.color || fill.layers.length)
      for (const [k, v] of Object.entries(fillToCss(fill))) if (v !== null) out[k] = v;
  }
  if (keys.some((k) => CORNER.test(k)))
    for (const [k, v] of Object.entries(cornersToCss(cornersFromCss(css))))
      if (v !== null) out[k] = v;
  return Object.keys(out).length ? out : null;
}

const isText = (el) =>
  !!el?.textInfo || /^(p|h[1-6]|span|label|a|li|blockquote)$/i.test(el?.tag ?? '');

/** What of a copied look goes on `el`: letters take type, everything else the rest; removals first, so nothing old shows. */
export function stylePatchFor(look, el) {
  const patch = {};
  if (look.background || look['background-image'] || look['background-color'])
    for (const k of ['background', 'background-color', 'background-image'])
      if (!look[k]) patch[k] = null;
  for (const [k, v] of Object.entries(look))
    if (!TYPE.includes(k) || !el || isText(el)) patch[k] = v;
  return patch;
}
