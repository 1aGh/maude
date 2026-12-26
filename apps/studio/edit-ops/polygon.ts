// edit-ops/polygon.ts — a regular polygon as a `clip-path` (the Polygon tool, the inspector's Sides). Pure.

const round = (n: number): number => Math.round(n * 100) / 100;

/** A regular polygon's `clip-path`: `sides` points on the box's inscribed ellipse, the first at the top. */
export function polygonClip(sides: number): string {
  const pts: string[] = [];
  for (let i = 0; i < sides; i++) {
    const a = -Math.PI / 2 + (i * 2 * Math.PI) / sides;
    const x = round(50 + 50 * Math.cos(a));
    const y = round(50 + 50 * Math.sin(a));
    pts.push(`${x}% ${y}%`);
  }
  return `polygon(${pts.join(', ')})`;
}

/** How many sides a `clip-path` of {@link polygonClip} has; null for any other. */
export function sidesOf(clip: string | null | undefined): number | null {
  const n = (clip ?? '').split(',').length;
  if (n < 3 || n > 12) return null;
  const plain = (s: string) => s.replace(/\s+/g, '');
  return plain(clip ?? '') === plain(polygonClip(n)) ? n : null;
}
