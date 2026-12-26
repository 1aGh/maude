// box-size.ts — how big an element is and where it stands, in the design's own px, for HTML and for a drawn path.
//
// `offsetWidth` and its family exist on HTML elements only. A Pen path and a combined shape are an `<svg>`: read that way
// they had no size at all — no handles to drag, an empty name tag, and the Inspector showed the size on screen (31 for a
// 60 px path at 52 %) under "Hug". Layout px, so the zoom of the canvas does not matter.

const num = (v: string | null | undefined): number => Number.parseFloat(v ?? '') || 0;

/** The element's own border box, without its rotation. */
export function boxSize(el: Element): { w: number; h: number } {
  const html = el as HTMLElement;
  if (typeof html.offsetWidth === 'number') return { w: html.offsetWidth, h: html.offsetHeight };
  const cs = getComputedStyle(el);
  return { w: num(cs.width), h: num(cs.height) };
}

/** What an element placed freely counts from: its offset parent, which an `<svg>` does not tell. */
export function boxParent(el: Element): HTMLElement | null {
  const html = el as HTMLElement;
  if (html.offsetParent !== undefined) return html.offsetParent as HTMLElement | null;
  for (let at = el.parentElement; at; at = at.parentElement)
    if (getComputedStyle(at).position !== 'static') return at;
  return null;
}

/** Its left / top in that parent. */
export function boxPlace(el: Element): { x: number; y: number } {
  const html = el as HTMLElement;
  if (typeof html.offsetLeft === 'number') return { x: html.offsetLeft, y: html.offsetTop };
  const cs = getComputedStyle(el);
  return { x: num(cs.left), y: num(cs.top) };
}
