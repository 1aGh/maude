// The per-session meter behind the egress gate's `meter.admit` / `meter.record` hooks (plan
// feature-cloud-cell-agent-byok, Task 2.6; S1 D-S12, A-N1). One meter per person-session, made by
// the session core when the session starts and handed to `gate()` as `options.meter`.
//
// WHAT IT DECIDES
//   - a REQUEST RATE per minute, separately for provider requests and for cell requests, so a
//     looping agent cannot turn a session into an unbounded stream of calls (refusal `rate-limited`);
//   - a TOKEN CEILING for the whole session (refusal `token-ceiling`);
//   - whether the PROVIDER REJECTED THE KEY (a 401 the gate marks `provider-rejected`), which the
//     core turns into the session's end with reason `key-rejected` and the control plane counts as a
//     strike (A-N1).
//
// HOW TOKENS ARE COUNTED. The gate reads the provider's own `usage` off each response as it streams
// past (`usage-scan.mjs`: Anthropic `message_start`/`message_delta`, OpenAI `response.completed`,
// Gemini `usageMetadata`, or a JSON body) and puts `usage: { inputTokens, outputTokens }` on the record
// entry: that is what is counted. When a response carries none (an error, a body past the scan caps, a
// shape the scanner does not know) the meter COUNTS BYTES AS A PROXY: request bytes (the whole
// conversation is sent again with every request, which is exactly how input tokens are billed) plus
// response bytes, each divided by `bytesPerToken` (4). The proxy under-counts code a little and
// over-counts cached input, and it is the right shape for what the ceiling is for: a runaway loop
// shows up as bytes long before it matters whether a token was 3 bytes or 5. Admission still works
// from the request bytes alone (the response is not known yet).
//
// WHAT IT NEVER HOLDS. Counts and timestamps. No header, body, path, key or token: it sees
// what `egress-gate.mjs` already puts in its info/entry objects (provider, method, path, status,
// byte counts), reads none of it but the provider, status, reason, usage and the byte counts, and
// keeps none of it.
//
// ADMISSION IS CHECKED, NOT RESERVED: a burst of concurrent requests can overshoot the token
// ceiling by what is in flight, which is bounded by the rate limit. Nothing here is a billing figure.

import { METER_LIMITS } from './session-config.mjs';

const WINDOW_MS = 60_000;

/** What a refused request is told, and what the telemetry counts. */
export const METER_REFUSALS = Object.freeze(['rate-limited', 'token-ceiling']);

const bytesOf = (v) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

/**
 * @param {object} [opts]
 * @param {() => number} [opts.now]
 * @param {Partial<typeof METER_LIMITS>} [opts.limits]
 * @param {() => void} [opts.onKeyRejected]  the provider said 401 to the person's key
 */
export function createMeter({ now = Date.now, limits = {}, onKeyRejected } = {}) {
  const lim = { ...METER_LIMITS, ...limits };
  const windows = { provider: [], cell: [] };
  const refusals = {};
  let tokens = 0;
  let providerRequests = 0;
  let cellRequests = 0;

  const estimate = (bytes) => Math.ceil(bytesOf(bytes) / lim.bytesPerToken);
  const refuse = (reason) => {
    refusals[reason] = (refusals[reason] ?? 0) + 1;
    return { status: 429, reason };
  };

  return {
    /** The gate asks before it sends. `true` = go; an object = refuse with it. */
    admit(info) {
      const lane = info?.provider === 'cell' ? 'cell' : 'provider';
      const t = now();
      const w = windows[lane];
      while (w.length > 0 && t - w[0] >= WINDOW_MS) w.shift();
      const cap = lane === 'cell' ? lim.cellPerMinute : lim.providerPerMinute;
      if (w.length >= cap) return refuse('rate-limited');
      if (lane === 'provider' && tokens + estimate(info?.requestBytes) > lim.tokenCeiling) {
        return refuse('token-ceiling');
      }
      w.push(t);
      return true;
    },

    /** The gate tells us how a request ended. Never throws into the gate (it wraps this anyway). */
    record(entry) {
      if (!entry || typeof entry !== 'object') return;
      if (entry.provider === 'cell') {
        if (!entry.reason) cellRequests++;
        return;
      }
      // Reached the provider: no gate refusal, or the provider's own rejection of the key.
      const reached = !entry.reason || entry.reason === 'provider-rejected';
      if (entry.reason === 'provider-rejected' && entry.status === 401) {
        try {
          onKeyRejected?.();
        } catch {
          // a broken hook must not break the request
        }
      }
      if (!reached) return;
      providerRequests++;
      const u = entry.usage;
      if (u && Number.isFinite(u.inputTokens) && Number.isFinite(u.outputTokens)) {
        tokens += Math.max(0, Math.floor(u.inputTokens)) + Math.max(0, Math.floor(u.outputTokens));
      } else {
        tokens += estimate(entry.requestBytes) + estimate(entry.bytes);
      }
    },

    /** Counts only, for the end-of-session report. No identifiers, no content. */
    snapshot() {
      return {
        tokensEst: tokens,
        providerRequests,
        cellRequests,
        refusals: { ...refusals },
      };
    },
  };
}
