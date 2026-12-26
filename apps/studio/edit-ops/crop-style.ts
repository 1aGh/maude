// edit-ops/crop-style.ts — how a zoomed crop is written on ONE element, and read back (S2.15).
//
//   object-position: X% Y%                               the point of the picture that stays put
//   transform:  [rotate(…)] translate(a%, b%) scale(Z)   the zoom about that point, with the origin left at the centre so
//                                                        a rotation still turns the picture about its own middle
//   clip-path:  inset(t r b l [round R / Z])             the picture's own box, cut out of the enlarged one
//
// The picture clips ITSELF. Before, the parent got `overflow: hidden`, which cropped nothing when the parent is the
// artboard (the usual place for a picture) and cut off the neighbours when it was a frame larger than the picture.
// Files written that way (`scale(Z)` + `transform-origin`) are still read.
//
// Pure strings: the op (server), crop mode (canvas) and the inspector share it.

export interface CropPoint {
  zoom: number;
  x: number;
  y: number;
}

const n = (v: number): number => Math.round(v * 1000) / 1000 || 0;

const CROP_FN = /(?:translate\(\s*-?[\d.]+%\s*,\s*-?[\d.]+%\s*\)\s*)?scale\(\s*([\d.]+)\s*\)/;

/** The zoom a `transform` holds; 1 when there is none. */
export function zoomIn(transform: string | null | undefined): number {
  const m = CROP_FN.exec(transform ?? '');
  const z = m ? Number(m[1]) : 1;
  return Number.isFinite(z) && z >= 1 ? z : 1;
}

/** What a `transform` says besides the crop (a rotation). */
export const besideCrop = (transform: string | null | undefined): string =>
  (transform ?? '').replace(CROP_FN, '').replace(/\s+/g, ' ').trim();

/** `transform` for a crop, keeping what else the element's transform says; null when nothing is left. */
export function cropTransform(c: CropPoint, now?: string | null): string | null {
  const rest = besideCrop(now);
  const own =
    c.zoom > 1
      ? `translate(${n((1 - c.zoom) * (c.x - 50))}%, ${n((1 - c.zoom) * (c.y - 50))}%) scale(${c.zoom})`
      : '';
  return [rest === 'none' ? '' : rest, own].filter(Boolean).join(' ') || null;
}

/** The parts of a `border-radius`, split at spaces outside brackets; null for the elliptical `a / b` form. */
function radii(radius: string): string[] | null {
  const out: string[] = [];
  let depth = 0;
  let at = '';
  for (const ch of radius.trim()) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (depth === 0 && ch === '/') return null;
    if (depth === 0 && /\s/.test(ch)) {
      if (at) out.push(at);
      at = '';
    } else at += ch;
  }
  if (at) out.push(at);
  return out;
}

/** `clip-path` for a crop: the element's box inside the enlarged picture, with its corners; null when not zoomed. */
export function cropClip(c: CropPoint, radius?: string | null): string | null {
  if (c.zoom <= 1) return null;
  const k = 1 - 1 / c.zoom;
  const box = [c.y * k, (100 - c.x) * k, (100 - c.y) * k, c.x * k].map((v) => `${n(v)}%`).join(' ');
  const r = radius && !/^0(px)?$/.test(radius.trim()) ? radii(radius) : null;
  return r?.length
    ? `inset(${box} round ${r.map((v) => `calc(${v} / ${c.zoom})`).join(' ')})`
    : `inset(${box})`;
}

export const isCropClip = (clip: string | null | undefined): boolean =>
  /^inset\([^)]*%/.test((clip ?? '').trim());

/** `object-position: X% Y%`; the centre for anything else. */
export function pointIn(position: string | null | undefined): { x: number; y: number } {
  const m = /^(-?[\d.]+)%\s+(-?[\d.]+)%$/.exec((position ?? '').trim());
  return m ? { x: Number(m[1]), y: Number(m[2]) } : { x: 50, y: 50 };
}
