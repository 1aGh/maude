// The inline-style writes of a test, one entry per property. The panel sends one `/_api/edit-css` per gesture, with the
// other properties in `also` (one history row, one ⌘Z); a test about WHAT is written reads them flat.

interface Post {
  url: string;
  body: Record<string, unknown> & { also?: Array<Record<string, unknown>> };
}

/** Every property written to every object, in order, each as a post of its own. The place of the instance is not part of it. */
export function cssWrites<T extends { url: string; body: any }>(posts: readonly T[]): T[] {
  return posts
    .filter((p) => p.url === '/_api/edit-css')
    .flatMap((p) => {
      const {
        also = [],
        artboard: _a,
        idIndex: _i,
        others,
        property,
        value,
        reset,
        ...rest
      } = (p as unknown as Post).body;
      const first = { property, ...(reset === true ? { reset: true } : { value }) };
      const ids = [
        rest.id,
        ...((others as Array<{ id: string }> | undefined) ?? []).map((o) => o.id),
      ];
      return [first, ...also].flatMap((w) =>
        ids.map((id) => ({ ...p, body: { ...rest, id, ...w } }))
      );
    });
}
