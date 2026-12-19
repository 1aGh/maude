// #237 — an outside design-system change was invisible: only the inspector of the open Design system canvas said
// so, and the Canvases panel's system row (the amber dot means "before the schema", not this) said nothing. The row
// now wears a "changes waiting" dot, its menu offers the review, and one click reaches Keep / Undo (an outside change:
// the system's Design system canvas, where the card is) or Update N canvases (kept or waiting values).
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { decorateRows, dsChanges } from '../client/v2/ds/pinned-rows.js';
import { systemMenuItems } from '../client/v2/ds/system-menu.jsx';
import { stateByName } from '../client/v2/ds/use-ds-state.js';

const OUTSIDE = {
  files: [{ path: 'colors_and_type.css', source: { kind: 'agent' }, at: null }],
  changes: [{ css: '--accent' }, { css: '--bg-0' }],
  otherChanges: [],
};

describe('the state the rows read keeps what waits', () => {
  test('stateByName carries the outside change and the waiting count', () => {
    const s = stateByName({
      format: 'maude.ds-state',
      v: 1,
      systems: [
        { name: 'a', level: 0, outside: OUTSIDE, waiting: [] },
        {
          name: 'b',
          level: 0,
          outside: null,
          waiting: [{ css: '--x' }, { css: '--y' }, { css: '--z' }],
        },
        { name: 'c', level: 0, outside: null, waiting: [] },
      ],
    });
    expect(s.a.outside).toEqual({ tokens: 2, files: 1 });
    expect(s.a.waiting).toBe(0);
    expect(s.b.outside).toBeNull();
    expect(s.b.waiting).toBe(3);
    expect(s.c.outside).toBeNull();
  });
});

describe('dsChanges — the words behind the dot', () => {
  test('an outside change comes first and is reviewed with Keep or Undo', () => {
    expect(dsChanges({ outside: { tokens: 2, files: 1 }, waiting: 3 })).toEqual({
      kind: 'outside',
      title: '2 tokens changed outside the app — Keep or Undo',
    });
    expect(dsChanges({ outside: { tokens: 0, files: 1 }, waiting: 0 })?.title).toBe(
      'Files changed outside the app — Keep or Undo'
    );
  });
  test('kept or waiting values are applied with Update canvases', () => {
    expect(dsChanges({ outside: null, waiting: 1 })).toEqual({
      kind: 'update',
      title: '1 change waiting — Update canvases',
    });
  });
  test('nothing waiting, no dot', () => {
    expect(dsChanges({ outside: null, waiting: 0 })).toBeNull();
    expect(dsChanges(null)).toBeNull();
  });
  test('decorateRows puts it on the row', () => {
    const rows = decorateRows([{ dsName: 'a', label: 'A' }], [], {
      designSystems: [{ name: 'a', path: 'system/a' }],
      state: { a: { level: 0, reasons: [], outside: { tokens: 2, files: 1 }, waiting: 0 } },
    });
    expect(rows[0].changes?.kind).toBe('outside');
    const quiet = decorateRows([{ dsName: 'a', label: 'A' }], [], {
      designSystems: [{ name: 'a', path: 'system/a' }],
      state: { a: { level: 0, reasons: [] } },
    });
    expect(quiet[0].changes).toBeNull();
  });
});

describe('the row menu offers the review', () => {
  const has = () => true;
  test('outside → open the system (its card holds Keep / Undo)', () => {
    const items = systemMenuItems({
      row: { dsName: 'a', label: 'A', changes: { kind: 'outside', title: 't' } },
      rows: [{ dsName: 'a' }],
      has,
    });
    const it = items.find((i) => i.id === 'changes');
    expect(it?.label).toBe('Review the outside change…');
    expect(it?.action).toEqual({ id: 'ds.go-to', params: { ds: 'a' } });
  });
  test('waiting → Update N canvases (ds.publish opens the review sheet)', () => {
    const items = systemMenuItems({
      row: { dsName: 'a', label: 'A', changes: { kind: 'update', title: 't' } },
      rows: [{ dsName: 'a' }],
      has,
    });
    expect(items.find((i) => i.id === 'changes')?.action).toEqual({
      id: 'ds.publish',
      params: { ds: 'a' },
    });
  });
  test('Can view: no review row', () => {
    const items = systemMenuItems({
      row: { dsName: 'a', label: 'A', changes: { kind: 'update', title: 't' } },
      rows: [{ dsName: 'a' }],
      canEdit: false,
      has,
    });
    expect(items.find((i) => i.id === 'changes')).toBeUndefined();
  });
});

let Pinned: typeof import('../client/v2/left-panel/canvases-pinned.jsx').DsPinnedRows;
const roots: Root[] = [];
beforeAll(async () => {
  GlobalRegistrator.register();
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Pinned = (await import('../client/v2/left-panel/canvases-pinned.jsx')).DsPinnedRows;
});
afterAll(() => GlobalRegistrator.unregister());
afterEach(async () => {
  for (const r of roots.splice(0)) await act(async () => r.unmount());
  document.body.innerHTML = '';
});

async function mount(el: React.ReactElement) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(el));
}
const q = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const click = async (el: Element | null) =>
  act(async () => {
    el?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });

describe('the dot on the Design system row', () => {
  test('it shows, says what waits, and one click opens the review', async () => {
    const opened: string[] = [];
    const reviewed: [string, string][] = [];
    await mount(
      <Pinned
        rows={[
          {
            dsName: 'a',
            label: 'A',
            changes: { kind: 'outside', title: '2 tokens changed outside the app — Keep or Undo' },
          },
        ]}
        onOpen={(ds: string) => opened.push(ds)}
        onChanges={(ds: string, kind: string) => reviewed.push([ds, kind])}
      />
    );
    const dot = q('canvases-ds-row-changes');
    expect(dot).not.toBeNull();
    expect(dot?.getAttribute('data-kind')).toBe('outside');
    expect(dot?.getAttribute('aria-label')).toBe('2 tokens changed outside the app — Keep or Undo');
    await click(dot);
    expect(reviewed).toEqual([['a', 'outside']]);
    expect(opened).toEqual([]);
    await click(q('canvases-ds-row'));
    expect(opened).toEqual(['a']);
  });

  test('without onChanges the dot is only a mark: a click opens the system', async () => {
    const opened: string[] = [];
    await mount(
      <Pinned
        rows={[{ dsName: 'a', label: 'A', changes: { kind: 'update', title: '1 change waiting' } }]}
        onOpen={(ds: string) => opened.push(ds)}
      />
    );
    await click(q('canvases-ds-row-changes'));
    expect(opened).toEqual(['a']);
  });

  test('no changes, no dot', async () => {
    await mount(<Pinned rows={[{ dsName: 'a', label: 'A', changes: null }]} onOpen={() => {}} />);
    expect(q('canvases-ds-row-changes')).toBeNull();
  });
});
