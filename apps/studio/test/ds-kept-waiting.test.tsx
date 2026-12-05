// After Keep, an outside change is in the system (head.json `base`) but no canvas follows it until
// "Update N canvases" moves `head` there. The Design system canvas's bar counted only `dsPending`, so
// after Keep it went quiet: "Canvases follow after the next update" with no Update anywhere (Bidibum,
// 2026-12-05). The bar counts the kept changes too, so Review… → Update N canvases is reachable.
import { afterAll, describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { buildBoardModel } from '../ds/board/build-model.ts';
import { DsBarView } from '../ds/board/ds-bar.tsx';
import { cleanup, DS, DS_PATH, makeProject, TOKENS_CSS } from './_ds-engine-fixture.ts';

afterAll(cleanup);

describe('a Kept outside change waits for Update on the Design system bar', () => {
  test('nothing kept: nothing waits', async () => {
    const p = await makeProject();
    const model = buildBoardModel(p.designRoot, p.engine.systems()[0]);
    expect(model.keptCount ?? 0).toBe(0);
    const bar = renderToStaticMarkup(
      DsBarView({ model, mode: 'light', onMode: () => {}, onReview: () => {} })
    );
    expect(bar).not.toContain('ds-bar-review');
  });

  test('Keep moves base, not head: the bar says the change waits and offers Review…', async () => {
    const p = await makeProject();
    p.write(
      `${DS_PATH}/colors_and_type.css`,
      TOKENS_CSS.replace('oklch(0.55 0.2 255)', 'oklch(0.45 0.2 255)')
    );
    await p.engine.keepOutside(DS, { by: { kind: 'person', name: 'Michal' } });
    expect(p.head().base).not.toBe(p.head().head);

    const model = buildBoardModel(p.designRoot, p.engine.systems()[0]);
    expect(model.keptCount).toBe(1);
    const bar = renderToStaticMarkup(
      DsBarView({ model, mode: 'light', onMode: () => {}, onReview: () => {} })
    );
    expect(bar).toContain('1 change waiting');
    expect(bar).toContain('data-testid="ds-bar-review"');
  });
});
