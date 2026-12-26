// client/v2/shell/canvas-key-forward.js — the canvas's own keys while the keyboard is on a panel.
//
// Click a control in the inspector and the keyboard is on that control: ⌫, ⌘D, ⌘G and the rest went nowhere until the
// person clicked back into the canvas — with the object still selected in front of them. A press the shell has no use
// for, made on a panel that is ABOUT the selection (the inspector, Layers, the zoom island) or on nothing in
// particular, is therefore handed to the canvas as the action it is there.
//
// Which action a chord means is the registry's answer for the canvas document (actions/canvas-keys.ts); this file only
// says which of them may cross, and from where. Never the arrows, ↵, Space or tab (the panel's own), never a letter or
// a number (a control under the focus may take typing), never from a text field.

import { canvasKeyIndex } from '../../../actions/canvas-keys.ts';
import { canvasKeyCtx } from '../../../actions/ctx.ts';
import { chordFromEvent } from '../../../actions/keys.ts';
import { resolveChord } from '../../../actions/resolve.ts';

/** The canvas actions a press on a panel may run. */
export const FORWARDED = [
  'object.remove',
  'object.duplicate',
  'object.frame',
  'object.unframe',
  'object.auto-layout',
  'object.make-component',
  'object.bring-front',
  'object.send-back',
  'object.lock',
  'object.copy',
  'object.cut',
  'artboard.copy',
  'artboard.cut',
  'artboard.duplicate',
  'edit.copy-properties',
  'edit.paste-properties',
  'align.left',
  'align.hcentre',
  'align.right',
  'align.top',
  'align.vmiddle',
  'align.bottom',
  'select.all',
  'view.zoom-in',
  'view.zoom-out',
  'view.zoom-fit',
  'view.zoom-actual',
  'view.zoom-selection',
];
const INDEX = canvasKeyIndex(FORWARDED);

/** The panels that speak about the canvas's selection. */
const ABOUT_SELECTION =
  '[data-testid="inspector-panel"], [data-testid="layers-panel"], [data-testid="zoom-undo"], [data-testid="share-cluster-mode"]';

/** Is the keyboard on nothing, or on a control of a panel about the selection? */
export function onSelectionPanel(el, doc = globalThis.document) {
  if (!el || el === doc?.body || el === doc?.documentElement) return true;
  return typeof el.closest === 'function' && !!el.closest(ABOUT_SELECTION);
}

/** What the shell has selected, as the canvas's keys name it. */
export function selectionKindOf(selected) {
  const list = Array.isArray(selected) ? selected : selected ? [selected] : [];
  if (list.length === 0) return 'none';
  if (list.every((s) => s?.id)) return 'object';
  return list.every((s) => s?.artboardId && !s.id) ? 'artboard' : 'none';
}

/**
 * The canvas action this press means, or null when it is not one to hand over.
 * @param {{ key: string, code?: string }} e
 * @param {{ focused: Element | null, typing: boolean, readOnly: boolean, mode: string, selected: unknown,
 *           singleKeys?: boolean }} s
 */
export function canvasActionFor(e, s) {
  if (s.typing || !onSelectionPanel(s.focused)) return null;
  const hit = resolveChord(
    INDEX,
    chordFromEvent(e),
    canvasKeyCtx({
      typing: false,
      readOnly: s.readOnly,
      mode: s.mode,
      selection: selectionKindOf(s.selected),
      singleKeys: s.singleKeys,
    })
  );
  return hit?.action.id ?? null;
}
