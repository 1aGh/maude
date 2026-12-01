// Token usage read off a provider's response as it passes the egress gate (plan
// feature-cloud-cell-agent-byok, Task 2.6 owed item; S1 D-S12). The session meter
// (`session-meter.mjs`) prefers `usage: { inputTokens, outputTokens }` on the gate's record entry and
// falls back to bytes when there is none; this is where the exact figure comes from.
//
// HOW IT READS. A scanner is fed each chunk AS IT IS FORWARDED (`countingStream`'s `onChunk`): there
// is no tee and no second copy of the stream, so the client sees the same bytes at the same time and
// a slow scan can never hold the response back. Two body shapes:
//   - `text/event-stream`: split into lines on the fly; only a `data:` line that names a usage field
//     is JSON-parsed (a content delta never is), and a line past `MAX_EVENT_BYTES` is dropped.
//   - JSON: kept (a COPY, never the client's stream) up to `MAX_JSON_BYTES`, parsed once at the end.
//     A body over the cap yields no usage and the meter's byte proxy applies.
//   - anything else (an image, a file) is not scanned.
//
// WHAT IT READS. Only the provider's own counters, by name, from one place per provider:
//   anthropic  `message_start.message.usage`, `message_delta.usage`, a JSON body's `usage`
//   openai     `response.completed` `response.usage` (Responses), a JSON body's `usage`
//              (Responses and Chat Completions spellings)
//   gemini     `usageMetadata` on each chunk (cumulative) and on a JSON body
// Counters are cumulative within one response, so each field keeps its LARGEST value seen.
//
// WHAT IT NEVER DOES. It never logs and never keeps text: the only thing that survives a chunk is
// the (at most one line / `MAX_JSON_BYTES`) buffer being parsed and four integers. A parse failure,
// an unknown shape or a hostile body gives "no usage", never an exception out of `push`/`result`.

export const MAX_EVENT_BYTES = 1024 * 1024;
export const MAX_JSON_BYTES = 4 * 1024 * 1024;

const MAX_COUNT = 1e12; // a counter past this is garbage, not a token count

const isCount = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_COUNT;
const num = (v) => (isCount(v) ? Math.floor(v) : 0);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The shapes of the three providers, folded into four running maxima. */
function createTally() {
  const t = { input: 0, cacheCreate: 0, cacheRead: 0, output: 0, seen: false, bad: false };
  const take = (field, v) => {
    if (isCount(v)) {
      t[field] = Math.max(t[field], Math.floor(v));
      t.seen = true;
    } else if (v !== undefined && v !== null) {
      t.bad = true; // a counter that is not a count: trust none of this response's figures
    }
  };
  return {
    /** An Anthropic `usage` object (message_start / message_delta / a Messages body). */
    anthropic(u) {
      if (!isObj(u)) return;
      take('input', u.input_tokens);
      take('cacheCreate', u.cache_creation_input_tokens);
      take('cacheRead', u.cache_read_input_tokens);
      take('output', u.output_tokens);
    },
    /** An OpenAI `usage` object: Responses (`input_tokens`) or Chat Completions (`prompt_tokens`). */
    openai(u) {
      if (!isObj(u)) return;
      take('input', u.input_tokens ?? u.prompt_tokens);
      take('output', u.output_tokens ?? u.completion_tokens);
    },
    /** A Gemini `usageMetadata` object. Thinking tokens are billed as output. */
    gemini(u) {
      if (!isObj(u)) return;
      for (const k of [
        'promptTokenCount',
        'toolUsePromptTokenCount',
        'candidatesTokenCount',
        'thoughtsTokenCount',
      ]) {
        if (u[k] !== undefined && u[k] !== null && !isCount(u[k])) t.bad = true;
      }
      take('input', num(u.promptTokenCount) + num(u.toolUsePromptTokenCount));
      if (isCount(u.candidatesTokenCount) || isCount(u.thoughtsTokenCount)) {
        take('output', num(u.candidatesTokenCount) + num(u.thoughtsTokenCount));
      }
    },
    result() {
      if (!t.seen || t.bad) return null;
      return {
        inputTokens: t.input + t.cacheCreate + t.cacheRead,
        outputTokens: t.output,
      };
    },
  };
}

/** Fold one parsed JSON value (an SSE event or a whole body) into the tally. */
function absorb(provider, tally, v) {
  if (!isObj(v)) return;
  if (provider === 'anthropic') {
    // message_start nests it under `message`; message_delta and a Messages body carry it at the top.
    tally.anthropic(v.usage);
    if (isObj(v.message)) tally.anthropic(v.message.usage);
  } else if (provider === 'openai') {
    tally.openai(v.usage);
    // Responses: the final usage rides `response.completed` / `response.incomplete` as `response.usage`.
    if (isObj(v.response)) tally.openai(v.response.usage);
  } else if (provider === 'gemini') {
    tally.gemini(v.usageMetadata);
    // some Gemini shapes wrap the response
    if (isObj(v.response)) tally.gemini(v.response.usageMetadata);
  }
}

const USAGE_HINT = { anthropic: '"usage"', openai: '"usage"', gemini: '"usageMetadata"' };

/**
 * @param {'anthropic'|'openai'|'gemini'} provider
 * @param {string|null|undefined} contentType  the upstream response's content-type
 * @returns {{ push(chunk: Uint8Array): void, result(): {inputTokens:number, outputTokens:number}|null } | null}
 *          null when this body is not worth scanning (the caller then does nothing)
 */
export function createUsageScanner(provider, contentType) {
  if (!(provider in USAGE_HINT)) return null;
  const ct = String(contentType ?? '').toLowerCase();
  const sse = ct.includes('text/event-stream');
  if (!sse && !ct.includes('json')) return null;

  const tally = createTally();
  const hint = USAGE_HINT[provider];
  const decoder = new TextDecoder('utf-8');

  if (sse) {
    let line = '';
    let dropped = false; // the current line outgrew MAX_EVENT_BYTES: skip it to its newline
    const onLine = (raw) => {
      // `data: {...}` or `data:{...}`; an `event:`/`id:`/comment line carries no counters
      if (!raw.startsWith('data:')) return;
      if (!raw.includes(hint)) return;
      const payload = raw.slice(5).trim();
      if (!payload.startsWith('{')) return;
      try {
        absorb(provider, tally, JSON.parse(payload));
      } catch {
        // not JSON: no usage from this event
      }
    };
    const feed = (text) => {
      let start = 0;
      for (let i = text.indexOf('\n', start); i !== -1; i = text.indexOf('\n', start)) {
        if (!dropped) {
          line += text.slice(start, i);
          if (line.length <= MAX_EVENT_BYTES)
            onLine(line.endsWith('\r') ? line.slice(0, -1) : line);
        }
        line = '';
        dropped = false;
        start = i + 1;
      }
      if (!dropped) {
        line += text.slice(start);
        if (line.length > MAX_EVENT_BYTES) {
          line = '';
          dropped = true;
        }
      }
    };
    return {
      push(chunk) {
        try {
          feed(decoder.decode(chunk, { stream: true }));
        } catch {
          // a decoder or parse fault ends scanning of this chunk, never the response
        }
      },
      result() {
        try {
          if (!dropped && line) onLine(line); // a last event without its newline
        } catch {
          // same
        }
        return tally.result();
      },
    };
  }

  // JSON: a bounded copy, parsed once at the end
  const parts = [];
  let size = 0;
  let over = false;
  return {
    push(chunk) {
      if (over) return;
      size += chunk.byteLength;
      if (size > MAX_JSON_BYTES) {
        over = true;
        parts.length = 0;
        return;
      }
      parts.push(chunk);
    },
    result() {
      if (over || parts.length === 0) return null;
      try {
        const bytes = new Uint8Array(size);
        let at = 0;
        for (const p of parts) {
          bytes.set(p, at);
          at += p.byteLength;
        }
        absorb(provider, tally, JSON.parse(decoder.decode(bytes)));
      } catch {
        return null;
      }
      return tally.result();
    },
  };
}
