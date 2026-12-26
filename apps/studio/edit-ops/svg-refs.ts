// edit-ops/svg-refs.ts — a copy of a drawing keeps its own masks and clips.
//
// A combined shape (Subtract, Intersect) is cut by a `<mask>` / `<clipPath>` it names by id: `url(#subtract-mask)`. A page
// has one element per id, so a copy that kept the name was cut by the FIRST one: resize the copy, and it stayed cut to
// the original. Every id a copy refers to inside itself gets a name nobody has yet. Pure text in, text out.

const REF_RE = /url\(#([\w-]+)\)/g;

/** `text` (one copied element) with its inner references renamed away from every id in `source`. */
export function ownSvgRefs(text: string, source: string): string {
  let out = text;
  for (const name of new Set([...text.matchAll(REF_RE)].map((m) => m[1] as string))) {
    if (!text.includes(`id="${name}"`)) continue; // it points outside itself: the copy goes on pointing there
    const taken = (n: string) => source.includes(`id="${n}"`) || out.includes(`id="${n}"`);
    let n = 2;
    while (taken(`${name}-${n}`)) n++;
    out = out
      .replaceAll(`url(#${name})`, `url(#${name}-${n})`)
      .replaceAll(`id="${name}"`, `id="${name}-${n}"`);
  }
  return out;
}
