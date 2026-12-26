// editing/readable-text.ts — can the usual text colour be read where the person just clicked?
//
// A new text is written in the system's text colour, which is dark in a light system. On an artboard somebody filled with
// a dark colour (or over a dark shape) it was there, selected, and could not be seen. The canvas looks at what is under
// the pointer and says so; the writer then takes the page colour instead (edit-ops/insert-shape.ts `textChild`).

import { slotCss } from '../edit-ops/slot-defaults.ts';

type Rgb = [number, number, number];

/** The numbers of a computed `rgb()` / `rgba()`; null when it is see-through or something else. */
export function solidRgb(css: string | null | undefined): Rgb | null {
  const m = /^rgba?\(([^)]+)\)$/.exec(css ?? '');
  if (!m) return null;
  const [r, g, b, a = 1] = (m[1] as string).split(/[\s,/]+/).map(Number);
  return a >= 0.5 && [r, g, b].every(Number.isFinite)
    ? [r as number, g as number, b as number]
    : null;
}

/** Any computed colour (a system's tokens come out as `oklch(…)`) as painted: one pixel of it. */
function painted(doc: Document, css: string | undefined): Rgb | null {
  const plain = solidRgb(css);
  if (plain || !css || /^(rgba?\(|transparent)/.test(css)) return plain;
  try {
    const c = doc.createElement('canvas');
    c.width = 1;
    c.height = 1;
    const g = c.getContext('2d');
    if (!g) return null;
    g.fillStyle = css;
    g.fillRect(0, 0, 1, 1);
    const [r, gr, b, a] = g.getImageData(0, 0, 1, 1).data;
    return (a ?? 0) >= 128 ? [r as number, gr as number, b as number] : null;
  } catch {
    return null;
  }
}

const lum = ([r, g, b]: Rgb): number => {
  const c = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * c(r) + 0.7152 * c(g) + 0.0722 * c(b);
};

/** WCAG contrast of two colours, 1 … 21. */
export function contrast(a: Rgb, b: Rgb): number {
  const [x, y] = [lum(a), lum(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** Below this a text is not there for the eye. */
const UNREADABLE = 2;

/** The first solid colour under a point, inside the artboard. */
function colourUnder(doc: Document, x: number, y: number): Rgb | null {
  const win = doc.defaultView;
  if (!win) return null;
  for (const hit of doc.elementsFromPoint(x, y)) {
    if (!hit.closest('.dc-artboard-body')) continue;
    const found = painted(doc, win.getComputedStyle(hit).backgroundColor);
    if (found) return found;
    if (hit.classList.contains('dc-artboard-body')) break;
  }
  return null;
}

/** What `css` (a token) is in `el`. */
function colourIn(el: HTMLElement, css: string): Rgb | null {
  const probe = el.ownerDocument.createElement('i');
  probe.style.cssText = `position:absolute;visibility:hidden;color:${css}`;
  el.appendChild(probe);
  const doc = el.ownerDocument;
  const found = painted(doc, doc.defaultView?.getComputedStyle(probe).color);
  probe.remove();
  return found;
}

/** true = the text colour would vanish at (x, y) and the page colour would not. */
export function needsPageColour(
  doc: Document,
  el: HTMLElement,
  x: number,
  y: number,
  slot: 'text' | 'stroke' = 'text'
): boolean {
  if (typeof doc.elementsFromPoint !== 'function') return false;
  const under = colourUnder(doc, x, y);
  if (!under) return false;
  const text = colourIn(el, slotCss(slot));
  const page = colourIn(el, slotCss('gradientEnd'));
  if (!text || !page) return false;
  return contrast(text, under) < UNREADABLE && contrast(page, under) > contrast(text, under);
}
