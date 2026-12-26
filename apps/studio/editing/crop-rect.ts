// editing/crop-rect.ts — a zoomed crop measures as what you see.
//
// A cropped picture is enlarged by a transform and cut back to its own box by `clip-path` (edit-ops/crop-style.ts).
// `getBoundingClientRect` knows transforms and not clips, so the selection, the handles, the distances, snapping and
// Align would all work with a box larger than the picture on the page. Every one of them asks the element, so the answer
// is put right in the one place they ask: cropped pictures only, and the browser's own answer for all others.

import { cropClip, isCropClip, pointIn, zoomIn } from '../edit-ops/crop-style.ts';
import { rotationOf } from '../edit-ops/words-css.ts';

interface Boxed {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The visible box of a crop, from the rectangle of the enlarged picture. `w` × `h` is the element's layout size. */
export function croppedRect(
  r: Boxed,
  w: number,
  h: number,
  c: { zoom: number; x: number; y: number; deg: number }
): Boxed {
  const a = (c.deg * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const across = c.zoom * (w * Math.abs(cos) + h * Math.abs(sin));
  if (!(across > 0)) return r;
  const k = r.width / across; // screen px per layout px
  const tx = ((1 - c.zoom) * (c.x - 50) * w) / 100;
  const ty = ((1 - c.zoom) * (c.y - 50) * h) / 100;
  const cx = r.left + r.width / 2 - k * (tx * cos - ty * sin);
  const cy = r.top + r.height / 2 - k * (tx * sin + ty * cos);
  const width = r.width / c.zoom;
  const height = r.height / c.zoom;
  return { left: cx - width / 2, top: cy - height / 2, width, height };
}

/** The corners changed on the live element: a zoomed crop shows them through its clip, so that follows. */
export function syncCropCorners(el: HTMLElement): void {
  if (!isCropClip(el.style.clipPath)) return;
  const clip = cropClip(
    { zoom: zoomIn(el.style.transform), ...pointIn(el.style.objectPosition) },
    el.style.borderRadius
  );
  if (clip) el.style.clipPath = clip;
}

const MARK = Symbol.for('maude.crop-rect');

/** Installed once per canvas document. */
export function installCropRects(win: Window & typeof globalThis = window): void {
  const proto = win.HTMLImageElement?.prototype as
    | (HTMLImageElement & { [MARK]?: boolean })
    | undefined;
  if (!proto || proto[MARK]) return;
  const native = win.Element.prototype.getBoundingClientRect;
  proto[MARK] = true;
  proto.getBoundingClientRect = function (this: HTMLImageElement): DOMRect {
    const r = native.call(this);
    if (this.getAttribute('data-image-fit') !== 'crop' || !isCropClip(this.style.clipPath))
      return r;
    const zoom = zoomIn(this.style.transform);
    if (zoom <= 1) return r;
    const b = croppedRect(r, this.offsetWidth, this.offsetHeight, {
      zoom,
      ...pointIn(this.style.objectPosition),
      deg: rotationOf(this.style.transform),
    });
    return new win.DOMRect(b.left, b.top, b.width, b.height);
  };
}
