// client/v2/ds/use-ds-state.js — S10.13: what the pinned rows need to know about each system beyond the tree:
// its name for people (`label`), how far it is from the schema (`level`, `reasons`) — the amber dot — and what
// waits on it (`outside`, `waiting`) — the "changes waiting" dot (#237).
// One read of `GET /_api/ds/state` (maude.ds-state/1, S10.3), again whenever `stamp` changes (the tree
// reloaded) after a pause, when the window is looked at again, and after an AI run moved (an AI that wrote the
// token files from the chat: read once the system folder has been quiet for the outside window). A project
// without a system asks nothing.

import { useEffect, useRef, useState } from 'react';
import { DS_STATE_CHANGED } from './door-write.js';

const PAUSE_MS = 600;
/** After an AI run moved: the server reports an outside change once the folder was quiet for 5 s (ds/outside.ts). */
const AFTER_RUN_MS = 6_000;
const RUNS_EVENT = 'maude:ai-runs'; // ai/runs-store.js RUNS_EVENT

/** `{ [system]: { label, level, reasons, converted, trashed } }` from a maude.ds-state/1 body. */
export function stateByName(body) {
  const out = {};
  if (body?.format !== 'maude.ds-state' || !Array.isArray(body.systems)) return out;
  for (const s of body.systems) {
    if (!s || typeof s.name !== 'string') continue;
    out[s.name] = {
      label: typeof s.label === 'string' && s.label ? s.label : null,
      level: typeof s.level === 'number' ? s.level : null,
      reasons: Array.isArray(s.reasons) ? s.reasons.filter((r) => typeof r === 'string') : [],
      converted: s.converted === true,
      // S10.21b — the tokens moved to the trash (the Trash lists them; door-write.js trashedTokenItems)
      trashed: Array.isArray(s.trashed) ? s.trashed.filter((t) => t && t.kind === 'token') : [],
      // #237 — what waits on the system (the row's "changes waiting" dot): a file changed outside the app, to Keep
      // or Undo; and the values kept or waiting that Update N canvases applies
      outside:
        s.outside && typeof s.outside === 'object'
          ? {
              tokens: Array.isArray(s.outside.changes) ? s.outside.changes.length : 0,
              files: Array.isArray(s.outside.files) ? s.outside.files.length : 0,
            }
          : null,
      waiting: Array.isArray(s.waiting) ? s.waiting.length : 0,
    };
  }
  return out;
}

export async function fetchDsState(fetchImpl = globalThis.fetch) {
  try {
    const res = await fetchImpl('/_api/ds/state', { cache: 'no-store' });
    if (!res.ok) return null;
    return stateByName(await res.json());
  } catch {
    return null;
  }
}

/** @param {{ enabled: boolean, stamp?: unknown }} a */
export function useDsState({ enabled, stamp }) {
  const [state, setState] = useState({});
  const live = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `stamp` is the trigger
  useEffect(() => {
    if (!enabled) return undefined;
    const read = async () => {
      const n = ++live.current;
      const next = await fetchDsState();
      if (next && n === live.current) setState(next);
    };
    const t = setTimeout(read, PAUSE_MS);
    let afterRun = null;
    const look = () => {
      if (document.visibilityState === 'visible') read();
    };
    const runMoved = () => {
      clearTimeout(afterRun);
      afterRun = setTimeout(read, AFTER_RUN_MS);
    };
    document.addEventListener('visibilitychange', look);
    // a DS door wrote (door-write.js): read again now
    window.addEventListener(DS_STATE_CHANGED, read);
    window.addEventListener(RUNS_EVENT, runMoved);
    return () => {
      clearTimeout(t);
      clearTimeout(afterRun);
      document.removeEventListener('visibilitychange', look);
      window.removeEventListener(DS_STATE_CHANGED, read);
      window.removeEventListener(RUNS_EVENT, runMoved);
    };
  }, [enabled, stamp]);
  return state;
}
