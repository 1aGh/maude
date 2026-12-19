// #241 — a tall timeline covered the whole window and could no longer be dragged smaller.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { timelineMaxHeight } from '../client/v2/timeline/Timeline.jsx';

describe('#241 the timeline never takes the whole window', () => {
  test('a small window caps the drag at 55 % of its height', () => {
    expect(timelineMaxHeight(720)).toBe(396);
    expect(timelineMaxHeight(600)).toBe(330);
  });
  test('a big window keeps the old 640 ceiling', () => {
    expect(timelineMaxHeight(1400)).toBe(640);
  });
  test('never below the island’s own parts (266)', () => {
    expect(timelineMaxHeight(300)).toBe(266);
    expect(timelineMaxHeight(Number.NaN)).toBe(495);
  });
  test('the CSS caps the full island the same way', () => {
    const css = readFileSync(join(import.meta.dir, '../client/v2/timeline/timeline.css'), 'utf8');
    expect(css).toContain('max-height: max(266px, min(calc(100vh - 80px - 72px), 55vh));');
  });
});
