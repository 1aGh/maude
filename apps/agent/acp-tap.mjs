// The relay's WebSocket, seen from the agent Worker (plan feature-cloud-cell-agent-byok, Task 2.6;
// S1 A-S2, D-S12).
//
// WHY THE WORKER LOOKS AT THE FRAMES. Two of the ceilings are about the PERSON's activity and not the
// agent's: the idle stop (about 10 minutes with no prompt of the person's own) and the per-turn wall
// clock (a prompt starts a turn, the sidecar's `turn-end` finishes it). The agent can generate any
// amount of its own traffic (provider requests, cell calls, loopback chatter inside the container), so
// none of that may move either clock. The one authenticated channel the agent's shell cannot reach is
// the relay's socket, paired by a secret the container never sees (`x-maude-relay`), and it passes
// through this Worker. This module sits on that pass-through: it forwards every frame unchanged and
// tells the session core what the person and the sidecar did: "the person sent a prompt", "the sidecar took
// it" (`turn-start`), "the sidecar refused it" (`error` `busy` / `checkout-failed`) and "the sidecar ended
// a turn".
//
// WHAT IT READS. Only the `t` field of a JSON text frame (and the `code` of an `error`, the `running` of
// an `attached`): `prompt` from the relay side, `turn-start`, `turn-end`, `attached` and `error` from the
// container side. It never keeps a frame, never logs one, and never alters
// one. A frame it cannot parse (binary, not JSON, oversized) is forwarded and counts as nothing.
//
// SOCKETS ARE DUCK-TYPED (`addEventListener`, `send`, `close`) so this runs under Node in the tests
// and over workerd's `WebSocket` in production; the core builds the pair and calls `accept()`.

/** Frames above this are forwarded but not parsed; a prompt is text, and the relay caps frames well below. */
export const MAX_PARSED_FRAME_BYTES = 1024 * 1024;

const VALID_CLOSE = (code) =>
  Number.isInteger(code) &&
  ((code >= 1000 && code <= 1011 && ![1004, 1005, 1006].includes(code)) ||
    (code >= 3000 && code <= 4999));

/** The `t` of a JSON text frame, or `null`. Never throws. */
export function frameType(data) {
  if (typeof data !== 'string' || data.length > MAX_PARSED_FRAME_BYTES) return null;
  const first = data.charCodeAt(0);
  if (first !== 123 /* { */) return null;
  try {
    const f = JSON.parse(data);
    return f && typeof f === 'object' && typeof f.t === 'string' ? { t: f.t, frame: f } : null;
  } catch {
    return null;
  }
}

/**
 * Wire two sockets together and observe them.
 *
 * @param {object} p
 * @param {object} p.client    the end the relay is on (our side of the pair)
 * @param {object} p.upstream  the container's end
 * @param {(t: string, frame: object) => void} [p.onClientFrame]
 * @param {(t: string, frame: object) => void} [p.onUpstreamFrame]
 * @param {(side: 'client'|'upstream') => void} [p.onClose]  once, whichever side closed first
 * @returns {{ sendUpstream(frame: object): boolean, sendClient(frame: object): boolean, close(): void }}
 */
export function tapSockets({ client, upstream, onClientFrame, onUpstreamFrame, onClose }) {
  let closed = false;

  const shut = (side, code, reason) => {
    if (closed) return;
    closed = true;
    const other = side === 'client' ? upstream : client;
    try {
      other.close(
        VALID_CLOSE(code) ? code : 1000,
        typeof reason === 'string' ? reason.slice(0, 100) : ''
      );
    } catch {
      // already closed
    }
    try {
      onClose?.(side);
    } catch {
      // a broken hook must not break the socket
    }
  };

  const forward = (to, hook) => (ev) => {
    if (closed) return;
    const data = ev?.data;
    try {
      to.send(data);
    } catch {
      // The side we could not write to is the dead one: close the other.
      return shut(to === client ? 'client' : 'upstream', 1011, 'forward failed');
    }
    const seen = frameType(data);
    if (!seen) return;
    try {
      hook?.(seen.t, seen.frame);
    } catch {
      // a broken hook must not break the socket
    }
  };

  client.addEventListener('message', forward(upstream, onClientFrame));
  upstream.addEventListener('message', forward(client, onUpstreamFrame));
  client.addEventListener('close', (ev) => shut('client', ev?.code, ev?.reason));
  upstream.addEventListener('close', (ev) => shut('upstream', ev?.code, ev?.reason));
  client.addEventListener('error', () => shut('client', 1011, 'error'));
  upstream.addEventListener('error', () => shut('upstream', 1011, 'error'));

  const send = (socket, frame) => {
    if (closed) return false;
    try {
      socket.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  };

  return {
    /** A frame the WORKER (not the person) sends to the sidecar: `cancel`. */
    sendUpstream: (frame) => send(upstream, frame),
    /** A frame the Worker sends to the person's browser through the relay: a notice. */
    sendClient: (frame) => send(client, frame),
    /** The session ended: close both ends. */
    close() {
      if (closed) return;
      closed = true;
      for (const s of [client, upstream]) {
        try {
          s.close(1000, 'session ended');
        } catch {
          // already closed
        }
      }
    },
    get closed() {
      return closed;
    },
  };
}
