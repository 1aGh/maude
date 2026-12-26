// edit-ops/id-words.ts — an element's id as words a person reads (a leaf: the canvas and the server both use it).

/** A readable authored id ("see-pricing", "rectangle-2") as words; anything generated is "this object". */
export function nameOf(id: string): string {
  if (!/^[a-z][a-z0-9-]*$/.test(id) || /^[0-9a-f]{8}$/.test(id)) return '';
  const words = id.replace(/-/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}
