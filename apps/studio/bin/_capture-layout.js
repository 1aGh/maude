// _capture-layout.js — lays a canvas out for a picture of ONE thing, or of everything on it (screenshot.sh, and its
// playwright fallback). Evaluated in the page as `(<this file>)(selector)`; returns "WIDTHxHEIGHT" (CSS px) for the
// caller's viewport, or "" when there is nothing to lay out (a page that is no canvas, a selector outside the world).
//
// Why: the page opens like the studio does — fitted to a 1280 × 720 window, the toolbar over the bottom. A picture of a
// 390 × 844 artboard came out shrunk, cut at the window's edge and covered by the toolbar, and the AI that has to look
// at what it made (the Stop hook asks for it) could not see the lower part. Now the thing sits at the window's corner
// at its own size, with the editor's chrome gone and every artboard live. Sticky notes and drawings stay: they are in
// the world too, and a person asking AI about them means them.
//
// Same plane as the exporters (exporters/capture-core.ts `resetWorldPlane`, bin/_region.mjs): zoom 1, then a translate.
// The runtime never re-fits a camera someone else placed (canvas-lib.tsx `worldPlacedByRuntime`).
async (selector) => {
  const world = document.querySelector('.dc-world');
  if (!world) return '';
  const MAX = 8192; // a window side
  const WHOLE_MAX = 4000; // the whole canvas is an overview: scaled down to this
  const PAD = 32;

  window.__maudeArtboardLive?.registry?.holdAllLive?.(); // no artboard stands as an older picture of itself

  // the one list of chrome (`_shell.html` #canvas-hide-chrome), without what people drew
  const list = document.getElementById('canvas-hide-chrome');
  const rules = list?.sheet ? [...list.sheet.cssRules] : [];
  const hidden = rules
    .flatMap((r) => (r.selectorText ?? '').split(','))
    .map((s) => s.trim())
    .filter((s) => s && s !== '.dc-annot-svg' && s !== '[data-mdcc-annotations]');
  if (hidden.length && !document.getElementById('maude-capture-layout')) {
    const style = document.createElement('style');
    style.id = 'maude-capture-layout';
    style.textContent = `${hidden.join(',')} { display: none !important; }
      .dc-artboard-body { content-visibility: visible !important; }
      .dc-canvas .dc-artboard { border: 0 !important; border-radius: 0 !important; box-shadow: none !important; }`;
    document.head.append(style);
  }
  for (const ab of document.querySelectorAll('[data-dc-screen][aria-current]'))
    ab.removeAttribute('aria-current');

  world.style.zoom = '1';
  world.style.transform = 'none';
  const targets = selector
    ? [document.querySelector(selector)]
    : [
        ...document.querySelectorAll('[data-dc-screen]'),
        ...[...document.querySelectorAll('[data-mdcc-annotations]')].flatMap((s) => [
          ...s.children,
        ]),
      ];
  const box = { l: Infinity, t: Infinity, r: -Infinity, b: -Infinity };
  for (const el of targets) {
    if (!el || !world.contains(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    box.l = Math.min(box.l, r.left);
    box.t = Math.min(box.t, r.top);
    box.r = Math.max(box.r, r.right);
    box.b = Math.max(box.b, r.bottom);
  }
  if (!Number.isFinite(box.l)) return '';
  const pad = selector ? 0 : PAD;
  const w = box.r - box.l + 2 * pad;
  const h = box.b - box.t + 2 * pad;
  const k = selector ? 1 : Math.min(1, WHOLE_MAX / Math.max(w, h));
  // a screen point s (measured above) lands on k × (s − the box's corner + pad)
  const o = world.getBoundingClientRect();
  world.style.transformOrigin = '0 0';
  world.style.transform = `translate(${k * (o.left - box.l + pad) - o.left}px, ${
    k * (o.top - box.t + pad) - o.top
  }px) scale(${k})`;
  window.scrollTo(0, 0);
  await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 3000))]);
  return `${Math.max(1, Math.min(MAX, Math.ceil(w * k)))}x${Math.max(1, Math.min(MAX, Math.ceil(h * k)))}`;
};
