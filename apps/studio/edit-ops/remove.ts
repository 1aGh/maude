// edit-ops/remove.ts — `object.remove` for a whole selection, and `object.opacity`.
//
//   object.remove    targets [object…]            every one goes, in one write and one ⌘Z. An object inside another
//                                                 one of the selection goes with it.
//   object.opacity   targets [object…]  params { value: 0..1 }   what typing a number on a selection sets

import { applyDeleteElement } from '../canvas-edit.ts';
import { walkIdElements } from '../element-ids.ts';
import { refuse, writeStyle } from './constraints.ts';
import type { EditOp } from './types.ts';

export const objectRemove: EditOp = {
  id: 'object.remove',
  apply(source, req) {
    if (req.targets.length === 0) return refuse(req, 'Select something to remove.');
    let out = source;
    // the later ones first, so an occurrence index still names what it named when the person pressed the key
    const order = [...req.targets].sort((a, b) => (b.occurrence ?? 0) - (a.occurrence ?? 0));
    for (const t of order) {
      if (t.occurrence === undefined) {
        const walk = walkIdElements(out, req.file);
        // gone already, with the object that held it
        if (walk.ok && !walk.elements.some((e) => e.id === t.element)) continue;
      }
      out = applyDeleteElement(req.file, out, t.element, t.occurrence).source;
    }
    return { source: out };
  },
};

export const objectOpacity: EditOp = {
  id: 'object.opacity',
  apply(source, req) {
    const v = req.params.value;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1)
      return refuse(req, 'Opacity goes from 0 to 100 %.');
    const css = v === 1 ? null : String(Math.round(v * 100) / 100);
    let out = source;
    for (const t of req.targets) out = writeStyle(out, req, t, { opacity: css });
    return { source: out };
  },
};
