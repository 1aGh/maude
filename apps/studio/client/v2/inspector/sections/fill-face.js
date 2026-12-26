// client/v2/inspector/sections/fill-face.js — what a Fill's chip shows when the fill is a gradient or a picture and there
// is no colour under it: a swatch and a name, never "None". Shared by an object's Fill and an artboard's.

import { GRADIENT_WORDS, literalGradient, parseGradient } from './colour-model.js';

/** @returns {{ swatch: string, word: string }} */
export function layerFace(layer, vals) {
  if (layer.kind !== 'gradient') return { swatch: 'var(--bg-4)', word: layer.url.split('/').pop() };
  return {
    swatch: literalGradient(layer.css, vals),
    word: `${GRADIENT_WORDS[parseGradient(layer.css)?.type] ?? 'Linear'} gradient`,
  };
}
