// client/v2/ds/system-menu.jsx — S10.13: a pinned system row's own menu (13 · ds-multi-menu).
//
//   Open Alligators brand system                       ↵
//   Use for new canvases                  now Alligators brand
//   Switch canvases to another system…                 (S10.14)
//   Preview in…                                        (S10.14)
//   Rename…                                            (P8 round 7: the row's name turns into a field)
//
// Pure: the model of the rows. A row whose registry action is not registered yet (the switch / preview /
// check rows belong to later slices) is simply absent — hidden, never a dead row — and the server keeps
// judging every write (`POST /_api/ds/default` wants Can edit on the whole project).

/**
 * @param {{ row: { dsName: string, systemLabel?: string, label?: string, isDefault?: boolean },
 *           rows?: { dsName: string, systemLabel?: string, label?: string, isDefault?: boolean }[],
 *           canEdit?: boolean, has?: (id: string) => boolean }} a
 * @returns {{ id: string, label: string, note?: string, keys?: string, disabled?: boolean,
 *             action: { id: string, params: object } }[]}
 */
export function systemMenuItems({ row, rows = [], canEdit = true, has = () => false }) {
  const nameOf = (r) => r.systemLabel || r.label || r.dsName;
  const many = rows.length > 1;
  const current = rows.find((r) => r.isDefault);
  const items = [
    {
      id: 'open',
      label: `Open ${nameOf(row)}`,
      keys: '↵',
      action: { id: 'ds.go-to', params: { ds: row.dsName } },
    },
  ];
  // one system is the default by being the only one: nothing to choose
  if (many && canEdit) {
    items.push(
      row.isDefault
        ? {
            id: 'default',
            label: 'Default for new canvases',
            note: 'this one',
            disabled: true,
            action: { id: 'ds.set-default', params: { ds: row.dsName } },
          }
        : {
            id: 'default',
            label: 'Use for new canvases',
            ...(current ? { note: `now ${nameOf(current)}` } : {}),
            action: { id: 'ds.set-default', params: { ds: row.dsName } },
          }
    );
  }
  if (many && canEdit && has('ds.switch'))
    items.push({
      id: 'switch',
      label: 'Switch canvases to another system…',
      action: { id: 'ds.switch', params: { from: row.dsName } },
    });
  if (many && has('ds.preview'))
    items.push({
      id: 'preview',
      label: 'Preview in…',
      action: { id: 'ds.preview', params: { from: row.dsName } },
    });
  // #237 — something waits on the system (the row's changes dot): an outside change is kept or undone on its
  // Design system canvas (the inspector's card); kept or waiting values open Update N canvases (ds.publish)
  if (row.changes && canEdit && (row.changes.kind === 'outside' || has('ds.publish')))
    items.push(
      row.changes.kind === 'outside'
        ? {
            id: 'changes',
            label: 'Review the outside change…',
            note: row.changes.title,
            action: { id: 'ds.go-to', params: { ds: row.dsName } },
          }
        : {
            id: 'changes',
            label: 'Update canvases…',
            note: row.changes.title,
            action: { id: 'ds.publish', params: { ds: row.dsName } },
          }
    );
  // S10.15b — a system that needs bringing up (the row's amber dot) offers it here too
  if (row.amber && canEdit && has('ds.upgrade'))
    items.push({
      id: 'upgrade',
      label: 'Bring it up to the schema…',
      note: row.amber.title,
      action: { id: 'ds.upgrade', params: { ds: row.dsName } },
    });
  // P8 round 7 — the board's last row (13 · ds-multi-menu): the row's name turns into a field (tree.jsx); its ↵ runs
  // `ds.rename` with the new name. "Check the system" is not a row here: the board puts it in Design system ›
  // Advanced (its button) and ⌘K (search-ds.js) keeps it findable.
  if (canEdit && has('ds.rename'))
    items.push({
      id: 'rename',
      label: 'Rename…',
      action: { id: 'ds.rename', params: { ds: row.dsName } },
    });
  return items;
}
