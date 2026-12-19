// #240 — a "Picture not found" card centred on a tall picture sat under the tool bar (or off screen).
import { describe, expect, test } from 'bun:test';

import { FRAME_CARD_INSETS, visiblePad } from '../asset-placeholder.tsx';

const VH = 720;

describe('#240 the missing-picture card stays in the visible part of its frame', () => {
  test('a frame inside the clear area keeps its card centred (no padding)', () => {
    expect(visiblePad({ top: 120, height: 300 }, VH)).toBeNull();
  });
  test('a tall frame running under the tool bar centres the card above it', () => {
    const p = visiblePad({ top: 120, height: 7000 }, VH);
    expect(p).toEqual({ top: 0, bottom: 120 + 7000 - (VH - FRAME_CARD_INSETS.bottom) });
  });
  test('a frame that starts above the top bar and runs below the window centres between the bars', () => {
    const p = visiblePad({ top: -2000, height: 9000 }, VH);
    expect(p?.top).toBe(2000 + FRAME_CARD_INSETS.top);
    expect(p?.bottom).toBe(-2000 + 9000 - (VH - FRAME_CARD_INSETS.bottom));
  });
  test('too little of the frame on screen: leave it centred', () => {
    expect(visiblePad({ top: VH - 140, height: 600 }, VH)).toBeNull();
    expect(visiblePad({ top: 100, height: 600 }, 0)).toBeNull();
  });
});
