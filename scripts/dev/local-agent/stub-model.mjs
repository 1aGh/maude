// DEV ONLY — never shipped. A scripted stand-in for the Anthropic Messages API, so the whole cloud-agent
// chain (relay → agent Worker → sidecar container → egress gate → model, and back to the cell) can be run
// with no provider key. It sits where `https://api.anthropic.com` would: the egress gate's provider leg
// calls it with the request it REBUILT, the key it ADDED in `x-api-key`, and nothing of the container's.
//
// ONE SCRIPTED TURN, for any prompt from the person (Claude Code's own tools, unchanged):
//   1. `Read` the canvas the prompt names (`.design/<rel>.tsx`), default `.design/ui/home.tsx`;
//   2. `Write` it back with one visible change (the first `<h1>` gets " · edited by the stub AI at hh:mm:ss",
//      or a trailing comment when there is no `<h1>`);
//   3. answer in text. The sidecar then writes the change back through the cell's doors.
// Any request without the Read/Write tools (a title, a summary) is answered with a short text.
//
// It refuses (401) any request whose `x-api-key` is not the key the fake control plane handed out: that is
// the check that the gate, and only the gate, added the key.

export const STUB_MARK = 'edited by the stub AI';
const DEFAULT_REL = 'ui/home.tsx';
const READ_ID = 'toolu_stubread_';
const WRITE_ID = 'toolu_stubwrite_';

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const textOf = (content) =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content
          .filter((b) => b && (b.type === 'text' || typeof b.text === 'string'))
          .map((b) => b.text ?? '')
          .join('\n')
      : '';

/** The working directory Claude Code states in its system prompt. */
export function workDirOf(body) {
  const hay = JSON.stringify(body?.system ?? '') + JSON.stringify(body?.messages ?? []);
  const m =
    /[Ww]orking directory: (\/[^\s\\"]+)/.exec(hay) ??
    /(\/[^\s\\"]*\/\.maude-agent\/[A-Za-z0-9_-]+\/work)\b/.exec(hay);
  return m ? m[1].replace(/\/+$/, '') : null;
}

/** The canvas the person named (`.design/<rel>.tsx` or `<dir>/<name>.tsx`), else the default. */
export function targetRelOf(promptText) {
  const m = /(?:\.design\/)?((?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.tsx)\b/.exec(promptText ?? '');
  return m ? m[1] : DEFAULT_REL;
}

/** Claude Code's `Read` output (`cat -n` style, `\t` or `→` after the number) back to the file text. */
export function stripReadNumbers(text) {
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    const m = /^\s*\d+(?:\t|→)(.*)$/.exec(line);
    if (m) out.push(m[1]);
  }
  return out.length ? `${out.join('\n')}\n` : '';
}

/** The one visible change. Idempotent in shape: a second run replaces the stamp, not stacks it. */
export function applyStubEdit(source, at = new Date()) {
  const stamp = ` · ${STUB_MARK} at ${at.toISOString().slice(11, 19)}`;
  const prior = new RegExp(` · ${STUB_MARK} at \\d\\d:\\d\\d:\\d\\d`);
  if (prior.test(source)) return source.replace(prior, stamp);
  if (source.includes('</h1>')) return source.replace('</h1>', `${stamp}</h1>`);
  return `${source.replace(/\n*$/, '\n')}// ${stamp.slice(3)}\n`;
}

/**
 * Decide the model's next move from a Messages request body.
 * @returns {{ kind: 'text', text: string } | { kind: 'tool', id: string, name: string, input: object }}
 */
export function decide(body, n = 1, now = new Date()) {
  const tools = Array.isArray(body?.tools) ? body.tools.map((t) => t?.name) : [];
  // Claude Code also sends `role: 'system'` messages (an agent listing, reminders) after the person's turn:
  // the conversation is the user/assistant messages only.
  const msgs = (Array.isArray(body?.messages) ? body.messages : []).filter(
    (m) => m?.role === 'user' || m?.role === 'assistant'
  );
  const last = msgs.at(-1);
  if (last?.role !== 'user') return { kind: 'text', text: 'Local stub model.' };
  const blocks = Array.isArray(last.content) ? last.content : [];
  const result = blocks.find((b) => b?.type === 'tool_result');
  if (result) {
    const id = String(result.tool_use_id ?? '');
    if (result.is_error) {
      return {
        kind: 'text',
        text: `Stub model: the tool failed (${textOf(result.content).slice(0, 200)}).`,
      };
    }
    if (id.startsWith(READ_ID)) {
      const use = msgs
        .flatMap((m) => (m.role === 'assistant' && Array.isArray(m.content) ? m.content : []))
        .find((b) => b?.type === 'tool_use' && b.id === id);
      const file = use?.input?.file_path;
      const source = stripReadNumbers(textOf(result.content));
      if (typeof file !== 'string' || !source) {
        return { kind: 'text', text: 'Stub model: I could not read that canvas.' };
      }
      return {
        kind: 'tool',
        id: `${WRITE_ID}${n}`,
        name: 'Write',
        input: { file_path: file, content: applyStubEdit(source, now) },
      };
    }
    if (id.startsWith(WRITE_ID)) {
      return { kind: 'text', text: `Done: I changed the canvas (${STUB_MARK}).` };
    }
    return { kind: 'text', text: 'Stub model: noted.' };
  }
  if (!tools.includes('Read') || !tools.includes('Write')) {
    return { kind: 'text', text: 'Local stub model.' };
  }
  const work = workDirOf(body);
  if (!work) return { kind: 'text', text: 'Stub model: I could not find the working directory.' };
  const rel = targetRelOf(textOf(last.content));
  return {
    kind: 'tool',
    id: `${READ_ID}${n}`,
    name: 'Read',
    input: { file_path: `${work}/.design/${rel}` },
  };
}

function sse(events) {
  return new Response(
    events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } }
  );
}

/** A Messages answer (JSON or SSE) for one decided step. */
export function answer(body, step, n) {
  const id = `msg_stub_${n}`;
  const model = typeof body?.model === 'string' ? body.model : 'stub-model';
  const usage = { input_tokens: 1, output_tokens: 1 };
  const stop = step.kind === 'tool' ? 'tool_use' : 'end_turn';
  const content =
    step.kind === 'tool'
      ? [{ type: 'tool_use', id: step.id, name: step.name, input: step.input }]
      : [{ type: 'text', text: step.text }];
  if (body?.stream !== true) {
    return json(200, {
      id,
      type: 'message',
      role: 'assistant',
      model,
      content,
      stop_reason: stop,
      stop_sequence: null,
      usage,
    });
  }
  const events = [
    {
      type: 'message_start',
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    },
  ];
  if (step.kind === 'tool') {
    events.push(
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: step.id, name: step.name, input: {} },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(step.input) },
      }
    );
  } else {
    events.push(
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: step.text } }
    );
  }
  events.push(
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: stop, stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: 'message_stop' }
  );
  return sse(events);
}

/**
 * The stub as a `fetch(url, init)` for the gate's provider leg. Only `https://api.anthropic.com` answers.
 * `seen` records what was asked (method, path, model, tool names, the step taken): never a key, never a body.
 */
export function createStubModel({ key }) {
  const seen = [];
  let n = 0;
  async function fetchStub(url, init = {}) {
    const u = new URL(String(url));
    if (u.origin !== 'https://api.anthropic.com')
      throw new Error('stub model: only api.anthropic.com');
    const headers = new Headers(init.headers ?? {});
    const method = String(init.method ?? 'GET').toUpperCase();
    const entry = { method, path: u.pathname, keyOk: headers.get('x-api-key') === key };
    seen.push(entry);
    if (!entry.keyOk) {
      return json(401, {
        type: 'error',
        error: { type: 'authentication_error', message: 'stub: not the handed-out key' },
      });
    }
    if (method === 'GET')
      return json(200, { data: [], has_more: false, first_id: null, last_id: null });
    if (/count_tokens$/.test(u.pathname)) return json(200, { input_tokens: 1 });
    if (u.pathname !== '/v1/messages')
      return json(404, { type: 'error', error: { type: 'not_found_error', message: 'stub' } });
    let body;
    try {
      body = JSON.parse(await new Response(init.body).text());
    } catch {
      return json(400, {
        type: 'error',
        error: { type: 'invalid_request_error', message: 'stub: body is not JSON' },
      });
    }
    n += 1;
    const step = decide(body, n);
    entry.model = body?.model ?? null;
    entry.tools = Array.isArray(body?.tools)
      ? body.tools.map((t) => String(t?.name ?? '?')).slice(0, 60)
      : [];
    entry.workDir = workDirOf(body) !== null;
    entry.step = step.kind === 'tool' ? step.name : 'text';
    if (step.kind === 'text') entry.said = step.text.slice(0, 160);
    return answer(body, step, n);
  }
  return { fetch: fetchStub, seen };
}
