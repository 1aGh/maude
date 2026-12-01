// Which DOOR a write came through, as the studio child knows it — cloud-cell agent, Task 2.8
// (S1 A-B2, chain C2).
//
// A canvas runs its author's code with the rights of whoever OPENS it. When owner B opens editor A's
// canvas, a write A's code makes arrives vouched as B: same member header, same role, same per-subject frame
// capability. The subject cannot tell that write from B's own hand, and "the owner's own note" is the
// most trusted text in the project. What CAN tell them apart is the door: a canvas-origin request is
// code in a frame, a main-origin request is the trusted shell.
//
// So the request context carries a write origin — `{ channel, subject }` — set where the door is known:
//   · `runInFrame` (access/frame.ts) sets `canvas-frame` for every canvas / capture listener request, with
//     the subject the capability was minted for (the OPENER);
//   · the main-origin fetch sets `browser-shell` (`runAsShell`, a patch to server.ts).
// The cell-write nudge reads it (`currentWriteOrigin`) and tells the hub, which records it next to the
// file's last write (apps/hub/src/write-provenance.mjs); the agent's context then marks the file.
//
// An unset context is `null`, never "shell": the hub reads a nudge with no origin as the least trusted
// channel, so a write path nobody wrapped fails toward suspicion.
//
// Pure apart from AsyncLocalStorage. Imported by the hub under strip-only TypeScript: no heavy imports.

import { AsyncLocalStorage } from 'node:async_hooks';

/** The two channels the studio child can speak for (the hub refuses it any other). */
export type ChildChannel = 'browser-shell' | 'canvas-frame';

export interface WriteOrigin {
  channel: ChildChannel;
  /** The person whose browser made the request (the frame's opener, or the shell's member). '' = unknown. */
  subject: string;
}

const als = new AsyncLocalStorage<WriteOrigin>();

/** Run `fn` with this write origin (frozen: nothing downstream may re-label it). */
export function runWithWriteOrigin<T>(origin: WriteOrigin, fn: () => T): T {
  return als.run(Object.freeze({ channel: origin.channel, subject: origin.subject }), fn);
}

/** A request on the trusted main origin: the person's own hands, as the proxy vouched them. */
export function runAsShell<T>(subject: string, fn: () => T): T {
  return runWithWriteOrigin({ channel: 'browser-shell', subject }, fn);
}

/** A request on a canvas / capture listener: code in a frame, writing as the frame's opener. */
export function runAsCanvasFrame<T>(openerSubject: string, fn: () => T): T {
  return runWithWriteOrigin({ channel: 'canvas-frame', subject: openerSubject }, fn);
}

/** The door of THIS request, or null when nothing wrapped it. */
export function currentWriteOrigin(): WriteOrigin | null {
  return als.getStore() ?? null;
}

/** A stable batch key, so a nudge can group paths by door (`<channel>\0<subject>`). */
export function writeOriginKey(origin: WriteOrigin | null): string {
  return origin ? `${origin.channel}\u0000${origin.subject}` : '';
}
