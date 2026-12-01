// Task 2.8 (S1 A-B2) — the door a write came through, bound to the frame's opener.

import { describe, expect, test } from 'bun:test';

import {
  type FrameScope,
  frameKeyFor,
  mintFrameCap,
  newFrameSecret,
  runInFrame,
  verifyFrameCap,
} from '../access/frame.ts';
import {
  currentWriteOrigin,
  runAsShell,
  runWithWriteOrigin,
  writeOriginKey,
} from '../access/write-origin.ts';

describe('write origin', () => {
  test('nothing wrapped it: null, never "shell"', () => {
    expect(currentWriteOrigin()).toBeNull();
    expect(writeOriginKey(null)).toBe('');
  });

  test("a canvas-listener request is canvas-frame, for the frame's OPENER", async () => {
    const scope: FrameScope = { canvases: ['ui/a.tsx'], subject: 'owner-b@x.co' };
    const seen = await runInFrame(scope, async () => {
      await Promise.resolve();
      return currentWriteOrigin();
    });
    expect(seen).toEqual({ channel: 'canvas-frame', subject: 'owner-b@x.co' });
  });

  test('a frame-less canvas request is still canvas-frame (never the shell), with no subject', () => {
    const seen = runInFrame({ canvases: null }, () => currentWriteOrigin());
    expect(seen).toEqual({ channel: 'canvas-frame', subject: '' });
  });

  test('the main origin says browser-shell, and the two never leak into each other', () => {
    expect(runAsShell('b@x.co', () => currentWriteOrigin())).toEqual({
      channel: 'browser-shell',
      subject: 'b@x.co',
    });
    expect(currentWriteOrigin()).toBeNull();
    const inner = runAsShell('b@x.co', () =>
      runInFrame({ canvases: ['ui/a.tsx'], subject: 'b@x.co' }, () => currentWriteOrigin())
    );
    expect(inner?.channel).toBe('canvas-frame');
  });

  test('the origin is frozen: code under it cannot relabel itself', () => {
    runWithWriteOrigin({ channel: 'canvas-frame', subject: 'b@x.co' }, () => {
      const o = currentWriteOrigin() as { channel: string };
      expect(() => {
        o.channel = 'browser-shell';
      }).toThrow();
      expect(currentWriteOrigin()?.channel).toBe('canvas-frame');
    });
  });

  test('two requests at once keep their own origins', async () => {
    const a = runInFrame({ canvases: ['a.tsx'], subject: 'a@x.co' }, async () => {
      await new Promise((r) => setTimeout(r, 5));
      return currentWriteOrigin()?.subject;
    });
    const b = runInFrame({ canvases: ['b.tsx'], subject: 'b@x.co' }, async () => {
      await new Promise((r) => setTimeout(r, 1));
      return currentWriteOrigin()?.subject;
    });
    expect(await Promise.all([a, b])).toEqual(['a@x.co', 'b@x.co']);
  });
});

describe('a capability never verifies for anybody but its opener (the per-subject key)', () => {
  test("editor A cannot use owner B's capability: it verifies for B only", () => {
    const secret = newFrameSecret();
    const keyB = frameKeyFor(secret, 'owner-b@x.co');
    const keyA = frameKeyFor(secret, 'editor-a@x.co');
    const capB = mintFrameCap(keyB, ['ui/a.tsx']) as string;
    expect(verifyFrameCap(keyB, capB)).toEqual(['ui/a.tsx']);
    expect(verifyFrameCap(keyA, capB)).toBeNull();
    // …and a capability A mints for itself names only what A's key signs.
    const capA = mintFrameCap(keyA, ['ui/a.tsx']) as string;
    expect(verifyFrameCap(keyB, capA)).toBeNull();
  });
});
