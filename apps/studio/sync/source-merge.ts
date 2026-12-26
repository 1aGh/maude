// Three-way merge of a canvas body — audit 2026-09-13 P0 #1 (plan T2).
//
// A local save authored on an older base used to be imported by diffing the
// file against the CURRENT doc, which turned every stale byte into an edit: a
// peer's newer title was "reverted" by a save that only changed a colour. The
// base is the body disk and doc last agreed on; the merge applies each side's
// edits relative to it and refuses the moment two edits touch.
//
// Character-level on purpose: canvases put many attributes on one line, and a
// line merge would call the audit's title/colour race a conflict. The price is
// that "independent" means "non-touching spans", not "semantically unrelated"
// — which is why the caller validates the merged source before importing it,
// and why anything ambiguous is preserved for a person rather than guessed at.

import { diffChars } from 'diff';

export type MergeResult =
  | { ok: true; merged: string }
  /** `overlap` — the edits touch; `budget` — too large to diff safely. */
  | { ok: false; reason: 'overlap' | 'budget' };

/** One replacement of `base[start, end)` by `text`. `start === end` inserts. */
interface Edit {
  start: number;
  end: number;
  text: string;
}

/** Same bounds the text lane uses for its import diff (codec applyTextLane). */
const DIFF_BUDGET = { maxEditLength: 4096, timeout: 50 };

function editsOf(base: string, next: string): Edit[] | null {
  let prefix = 0;
  const maxPrefix = Math.min(base.length, next.length);
  while (prefix < maxPrefix && base.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix++;
  let suffix = 0;
  const maxSuffix = Math.min(base.length - prefix, next.length - prefix);
  while (
    suffix < maxSuffix &&
    base.charCodeAt(base.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)
  ) {
    suffix++;
  }
  // Never split a surrogate pair across an edit boundary.
  if (prefix > 0 && /[\uD800-\uDBFF]/.test(base[prefix - 1] ?? '')) prefix--;
  if (suffix > 0 && /[\uDC00-\uDFFF]/.test(base[base.length - suffix] ?? '')) suffix--;
  const from = base.slice(prefix, base.length - suffix);
  const to = next.slice(prefix, next.length - suffix);
  if (!from && !to) return [];
  if (!from || !to) return [{ start: prefix, end: prefix + from.length, text: to }];
  const changes = diffChars(from, to, DIFF_BUDGET);
  if (changes === undefined) return null;
  const edits: Edit[] = [];
  let offset = prefix;
  let open: Edit | null = null;
  for (const change of changes) {
    if (change.removed || change.added) {
      open ??= { start: offset, end: offset, text: '' };
      if (change.removed) {
        open.end += change.value.length;
        offset += change.value.length;
      } else open.text += change.value;
    } else {
      if (open) edits.push(open);
      open = null;
      offset += change.value.length;
    }
  }
  if (open) edits.push(open);
  return edits;
}

const TAG_RE = /<\/?[A-Za-z][\w.]*|\/>|<>|<\/>/g;

/** Is `text` whole JSX elements and nothing else around them (`<div …/>`, `\n  <p>…</p>`)? */
function isElements(text: string): boolean {
  const t = text.trim();
  if (!/^<[A-Za-z]/.test(t) || !t.endsWith('>') || t.endsWith('=>')) return false;
  let depth = 0;
  for (const [tag] of t.matchAll(TAG_RE)) {
    if (tag === '/>' || tag.startsWith('</')) depth--;
    else depth++;
    if (depth < 0) return false;
  }
  return depth === 0;
}

/**
 * An insertion as the elements it adds. A diff may hand the same insertion rotated — `<div/>` put before
 * `</main>` reads as `div/><` one character later, because both start with `<` — so it is slid back along the
 * text it repeats until it is whole elements. Null when it never is.
 */
function insertedElements(base: string, edit: Edit): Edit | null {
  if (edit.start !== edit.end) return null;
  const at = (start: number, text: string): Edit | null =>
    isElements(text) ? { start, end: start, text } : null;
  let hit = at(edit.start, edit.text);
  let { start, text } = edit;
  for (let i = 0; !hit && i < edit.text.length && base[start - 1] === text.at(-1); i++) {
    text = `${text.at(-1)}${text.slice(0, -1)}`;
    start--;
    hit = at(start, text);
  }
  ({ start, text } = edit);
  for (let i = 0; !hit && i < edit.text.length && base[start] === text[0]; i++) {
    text = `${text.slice(1)}${text[0]}`;
    start++;
    hit = at(start, text);
  }
  return hit;
}

const ID_RE = /data-cd-id="([^"]+)"/g;
const idsIn = (text: string) => new Set([...text.matchAll(ID_RE)].map((m) => m[1] as string));

/** `text` with every element id somebody else took given the next free number (`rectangle-2` → `rectangle-3`). */
function withFreeIds(text: string, taken: Set<string>, known: Set<string>): string {
  const mine = idsIn(text);
  return text.replace(ID_RE, (whole, id: string) => {
    if (!taken.has(id)) return whole;
    const word = id.replace(/-\d+$/, '');
    let n = 2;
    while (known.has(`${word}-${n}`) || taken.has(`${word}-${n}`) || mine.has(`${word}-${n}`)) n++;
    mine.add(`${word}-${n}`);
    return `data-cd-id="${word}-${n}"`;
  });
}

/**
 * Two people added objects at the same place (both drew on one artboard: a new object goes in as its last). Nothing
 * of either is replaced, so both stay: what the project already holds first, then ours. Null = not that case.
 */
function bothInserted(base: string, ours: Edit, theirs: Edit): Edit | null {
  const a = insertedElements(base, ours);
  const b = insertedElements(base, theirs);
  if (!a || !b || a.start !== b.start) return null;
  const text = withFreeIds(a.text, idsIn(b.text), idsIn(base));
  return { start: a.start, end: a.start, text: `${b.text}${text}` };
}

/** A deletion as the whole elements it takes away (slid like `insertedElements`), or null. */
function deletedElements(base: string, edit: Edit): Edit | null {
  if (edit.text || edit.start === edit.end) return null;
  const size = edit.end - edit.start;
  const at = (start: number): Edit | null =>
    start >= 0 && start + size <= base.length && isElements(base.slice(start, start + size))
      ? { start, end: start + size, text: '' }
      : null;
  let hit = at(edit.start);
  for (let s = edit.start, i = 0; !hit && i < size && base[s - 1] === base[s + size - 1]; i++)
    hit = at(--s);
  for (let s = edit.start, i = 0; !hit && i < size && base[s] === base[s + size]; i++)
    hit = at(++s);
  return hit;
}

/**
 * One side took whole elements away, the other added whole elements right beside them (⌘Z of an object somebody has
 * drawn another one after), or both took away neighbours. The two only share an edge, so both happen. Null = not that
 * case.
 */
function removedBeside(base: string, x: Edit, y: Edit): Edit | null {
  const [a, b] = [deletedElements(base, x), deletedElements(base, y)];
  if (a && b)
    return a.end === b.start || b.end === a.start
      ? { start: Math.min(a.start, b.start), end: Math.max(a.end, b.end), text: '' }
      : null;
  for (const [del, ins] of [
    [x, y],
    [y, x],
  ] as const) {
    const gone = deletedElements(base, del);
    const added = gone && insertedElements(base, ins);
    if (gone && added && (added.start === gone.end || added.start === gone.start))
      return { start: gone.start, end: gone.end, text: added.text };
  }
  return null;
}

const same = (a: Edit, b: Edit) => a.start === b.start && a.end === b.end && a.text === b.text;

/**
 * Merge `ours` and `theirs`, both derived from `base`. Edits that touch —
 * overlapping, adjacent, or two insertions at one point — are an `overlap`
 * unless they are the identical edit, which is applied once, or both add whole
 * elements at one point, which keeps both (`bothInserted`), or one adds whole
 * elements beside the ones the other removes (`removedBeside`).
 */
export function mergeSource(base: string, ours: string, theirs: string): MergeResult {
  if (ours === theirs || theirs === base) return { ok: true, merged: ours };
  if (ours === base) return { ok: true, merged: theirs };
  const a = editsOf(base, ours);
  const b = editsOf(base, theirs);
  if (!a || !b) return { ok: false, reason: 'budget' };
  const all: Array<Edit & { ours: boolean }> = [];
  const tagged = [
    ...a.map((e) => ({ ...e, ours: true })),
    ...b.map((e) => ({ ...e, ours: false })),
  ];
  for (const edit of tagged.sort((x, y) => x.start - y.start || x.end - y.end)) {
    const prev = all[all.length - 1];
    if (prev && same(prev, edit)) continue;
    if (prev && edit.start <= prev.end) {
      const both =
        prev.ours === edit.ours
          ? null
          : ((prev.ours ? bothInserted(base, prev, edit) : bothInserted(base, edit, prev)) ??
            removedBeside(base, prev, edit));
      const before = all[all.length - 2];
      if (!both || (before && both.start <= before.end)) return { ok: false, reason: 'overlap' };
      // it holds edits of both sides now: a third edit touching it is an overlap again
      all[all.length - 1] = { ...both, ours: edit.ours };
      continue;
    }
    all.push(edit);
  }
  let merged = '';
  let cursor = 0;
  for (const edit of all) {
    merged += base.slice(cursor, edit.start) + edit.text;
    cursor = edit.end;
  }
  return { ok: true, merged: merged + base.slice(cursor) };
}
