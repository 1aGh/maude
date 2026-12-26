// edit-ops/path-resize.ts — a drawn path (Pen, Combine) at another size. A leaf beside path.ts: canvas-edit.ts, which every
// edit-op stands on, reads it.

import { applyEdit, readAttributeState } from '../canvas-edit.ts';
import { walkIdElements } from '../element-ids.ts';
import { parsePathD, scalePath, serializePath } from './path-model.ts';

const r2 = (n: number): number => Math.round(n * 100) / 100;

/** The first `<path d="…">` inside an element: where its `d` literal sits in the source. */
export function dSpan(source: string, start: number, end: number): [number, number] | null {
  const slice = source.slice(start, end);
  const m = /<path\b[^>]*?\sd=(["'])([^"']*)\1/.exec(slice);
  if (!m) return null;
  const valueStart = start + m.index + m[0].length - 1 - (m[2] as string).length;
  return [valueStart, valueStart + (m[2] as string).length];
}

/** `120px` → 120; anything else (a `%`, `fit-content`, a token) is no size a path can be given. */
const pxOf = (v: string | null): number | null => {
  const m = /^\s*(\d+(?:\.\d+)?)px\s*$/.exec(v ?? '');
  return m ? Math.max(1, Number(m[1])) : null;
};

/**
 * Give a drawn path another size: its points move, as resizing one does in every design tool. A `width` on the svg alone
 * would only make room around the drawing. Null = not a path of this kind, or no size in px — the plain write stands.
 */
export function resizePath(
  file: string,
  source: string,
  at: { id: string; occurrence?: number },
  size: { width?: string | null; height?: string | null }
): string | null {
  const shape = readAttributeState(file, source, at.id, 'data-shape', at.occurrence);
  if (shape.kind !== 'literal' || shape.value !== 'path') return null;
  const walk = walkIdElements(source, file);
  const el = walk.ok ? walk.elements.find((e) => e.id === at.id) : null;
  const span = el?.tag === 'svg' ? dSpan(source, el.start, el.end) : null;
  if (!span) return null;
  const now = (attr: string) => {
    const s = readAttributeState(file, source, at.id, attr, at.occurrence);
    return s.kind === 'literal' ? Number(s.value) : Number.NaN;
  };
  const from = { w: now('width'), h: now('height') };
  const w = pxOf(size.width ?? null) ?? from.w;
  const h = pxOf(size.height ?? null) ?? from.h;
  if (!(from.w > 0 && from.h > 0 && w > 0 && h > 0) || (w === from.w && h === from.h)) return null;
  let inner: string;
  try {
    // every outline in it: a combined shape keeps the others in its `<defs>`, and they have to move along
    inner = source
      .slice(el?.start, el?.end)
      .replace(
        /(\sd=)(["'])([^"']*)\2/g,
        (_m, attr: string, q: string, d: string) =>
          `${attr}${q}${serializePath(scalePath(parsePathD(d), w / from.w, h / from.h))}${q}`
      )
      // the white of a Subtract mask covers the whole drawing, with room around it
      .replace(
        /(<(?:mask|rect)\b[^>]*?\sx="(-\d+)"[^>]*?\swidth=")[^"]*("\s+height=")[^"]*"/g,
        (_m, a: string, pad: string, b: string) =>
          `${a}${r2(w - 2 * Number(pad))}${b}${r2(h - 2 * Number(pad))}"`
      );
  } catch {
    return null; // arcs, or a `d` this does not read: the box changes, the drawing stays whole in it
  }
  let out = `${source.slice(0, el?.start)}${inner}${source.slice(el?.end)}`;
  for (const [attr, v] of [
    ['width', String(r2(w))],
    ['height', String(r2(h))],
    ['viewBox', `0 0 ${r2(w)} ${r2(h)}`],
  ] as const)
    out = applyEdit(file, out, at.id, attr, v, at.occurrence).source;
  return out;
}
