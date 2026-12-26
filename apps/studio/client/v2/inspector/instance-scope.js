// client/v2/inspector/instance-scope.js — does a change go to this one instance, or to every one?
//
// A component drawn three times is three objects from one definition. A change to the object a person selected stays
// on that one (like an override in Figma) until they say "All 3"; a change to a layer INSIDE the component is always
// a change of the component. The server decides which element of the file that is from `artboard` + `idIndex`
// (`/_api/edit-css`); a write without them goes to the definition. One small store, because the writers are many
// (the sections, the raw CSS editor, the canvas bridge) and the choice is the person's, once per selection.

import { useSyncExternalStore } from 'react';

let state = { key: '', scope: null, all: false };
const subs = new Set();
const set = (next) => {
  state = next;
  for (const f of subs) f();
};

const keyOf = (el) => (el?.id ? `${el.artboardId ?? ''}|${el.id}|${el.index ?? 0}` : '');

/** The shell learned what an edit to `el` reaches (GET /_api/edit-scope). A new selection starts at "This one". */
export function noteScope(el, scope) {
  const key = keyOf(el);
  set({ key, scope, all: key === state.key && state.all });
}

/** The person chose: this one, or every instance. */
export function changeAll(on) {
  if (state.all !== !!on) set({ ...state, all: !!on });
}

const wide = (el) => state.all && state.key === keyOf(el);

/** What a style write says about WHERE: the instance's place, or every instance. */
export function placeOf(el) {
  if (wide(el)) return { every: true };
  if (!el?.artboardId) return {};
  return { artboard: el.artboardId, idIndex: el.index ?? 0 };
}

/** Does the live preview of a change to element `id` belong on every node that carries the id? */
export function previewsEvery(id) {
  const s = state.scope;
  if (!s || s.scope !== 'shared' || !state.key.includes(`|${id}|`)) return false;
  return !(s.reason === 'component' && s.root) || state.all;
}

const subscribe = (f) => {
  subs.add(f);
  return () => subs.delete(f);
};
const snapshot = () => state;

/** `{ scope, all }` for the current selection, live. */
export const useInstanceScope = () => useSyncExternalStore(subscribe, snapshot, snapshot);
