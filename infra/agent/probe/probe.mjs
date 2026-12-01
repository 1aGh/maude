#!/usr/bin/env node
// The conformance probe of the agent sidecar image (plan feature-cloud-cell-agent-byok, Tasks 2.1
// S1 + 2.2a + 2.7; DDR-253). It runs INSIDE the built image, with no network and no key, and records
// what the pinned agent really sends to its model:
//
//   scripts/check-agent-image.sh   mounts this folder read-only at /probe, starts the image with
//                                  `--network none` and runs  node /probe/probe.mjs --out /out
//   infra/agent/probe/replay-gate.mjs   feeds /out through apps/agent/egress-gate.mjs on the host
//
// WHAT IT DRIVES. The REAL compiled `maude-agent` (the entry the cell runs), over its real relay
// socket, with a fake cell behind `cell.internal` — so the wiring under test is the product's own:
// `agent-mode/provider.ts` points the vendor CLI at `http://<provider>.internal`, nothing here does.
// The model behind that host is a loopback SCRIPTED model (one fixed answer per prompt marker); every
// request it gets is RECORDED: method, path + query, header names (values for the harmless ones;
// a credential header is reduced to "is it the placeholder"), the exact JSON body, the tool names.
//
// THREE SCENARIOS per provider: `simple` (a text answer), `tool` (the model asks to read a file),
// `edit` (the model asks to write a file). Each one is a turn through the bridge, so the recording
// holds the first request AND the follow-up that carries the tool result.
//
// WHAT ELSE IT CATCHES. The container resolves `*.internal` through /etc/hosts and everything else
// through a DNS sink that answers 127.0.0.1 and logs the name; port 80 and 443 are sinks that log the
// Host header / the TLS SNI. So a telemetry ping, an update check or a registry lookup that the
// vendor config was supposed to switch off shows up as an OUTBOUND ATTEMPT. A positive control (a
// lookup + a TLS connect to a made-up name) proves the sinks see traffic before the verdict is read.
//
// Pure node, no dependency: it is bind-mounted, never baked into the image the agent runs in.

import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import tls from 'node:tls';

const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf(name);
  return i === -1 ? dflt : argv[i + 1];
};
const OUT = arg('--out', '/out');
const PROVIDER = process.env.MAUDE_AGENT_PROVIDER;
const HOME = process.env.HOME;
const SESSION = process.env.MAUDE_AGENT_SESSION;
const PORT = Number(process.env.MAUDE_AGENT_PORT || 8080);
const RELAY_SECRET = 'probe-relay-secret-0123456789abcdefghijklmnop';
const PLACEHOLDER = 'maude-gate-placeholder';
const TURN_MS = Number(arg('--turn-ms', 120_000));
// `--direct-adapter`: drive the vendor's ACP adapter itself instead of the product's `maude-agent`. Only for
// a provider whose full stack cannot start a session in this container yet (see runDirect).
const DIRECT = argv.includes('--direct-adapter');

const HOSTS = {
  claude: 'anthropic.internal',
  codex: 'openai.internal',
  gemini: 'gemini.internal',
};
const MODEL_HOST = HOSTS[PROVIDER];
if (!MODEL_HOST)
  throw new Error(`MAUDE_AGENT_PROVIDER must be claude|codex|gemini (got ${PROVIDER})`);
const WORK = join(HOME, '.maude-agent', SESSION, 'work');
const DESIGN = join(WORK, '.design');

mkdirSync(OUT, { recursive: true });
const log = (...a) => console.error('[probe]', ...a);

// ------------------------------------------------------------------ recording
const recorded = []; // model requests
const cellSeen = []; // requests to cell.internal
const attempts = []; // everything that reached a sink
let scenario = 'startup';
let seq = 0;

const SECRET_HEADERS = new Set([
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'proxy-authorization',
  'cookie',
  'api-key',
]);

function headerRecord(rawHeaders) {
  const names = [];
  const values = {};
  const credentials = {};
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i].toLowerCase();
    const value = rawHeaders[i + 1];
    names.push(name);
    if (SECRET_HEADERS.has(name)) {
      // Only whether it is the placeholder: a real key must never be here, and none is ever offered.
      credentials[name] =
        value === PLACEHOLDER || value === `Bearer ${PLACEHOLDER}` ? 'placeholder' : 'OTHER';
    } else values[name] = value;
  }
  return { names: [...new Set(names)].sort(), values, credentials };
}

// -------------------------------------------------------------------- DNS sink
function startDns() {
  const sock = dgram.createSocket('udp4');
  sock.on('message', (msg, rinfo) => {
    try {
      let i = 12;
      const labels = [];
      while (msg[i] !== 0 && i < msg.length) {
        labels.push(msg.subarray(i + 1, i + 1 + msg[i]).toString('latin1'));
        i += msg[i] + 1;
      }
      const qname = labels.join('.').toLowerCase();
      const qtype = msg.readUInt16BE(i + 1);
      attempts.push({ kind: 'dns', name: qname, qtype, scenario });
      const head = Buffer.from(msg.subarray(0, i + 5));
      head.writeUInt16BE(0x8180, 2); // response, recursion desired + available
      head.writeUInt16BE(1, 4);
      head.writeUInt16BE(qtype === 1 ? 1 : 0, 6);
      head.writeUInt16BE(0, 8);
      head.writeUInt16BE(0, 10);
      const answer =
        qtype === 1
          ? Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 0, 0, 4, 127, 0, 0, 1])
          : Buffer.alloc(0);
      sock.send(Buffer.concat([head, answer]), rinfo.port, rinfo.address);
    } catch {
      /* a malformed query */
    }
  });
  return new Promise((resolve, reject) => {
    sock.once('error', reject);
    sock.bind(53, '127.0.0.1', () => resolve(sock));
  });
}

// ----------------------------------------------------------------- 443 TLS sink
function sniOf(buf) {
  try {
    let p = 5 + 4 + 2 + 32; // record header, handshake header, version, random
    p += 1 + buf[p]; // session id
    p += 2 + buf.readUInt16BE(p); // cipher suites
    p += 1 + buf[p]; // compression
    const end = p + 2 + buf.readUInt16BE(p);
    p += 2;
    while (p + 4 <= end) {
      const type = buf.readUInt16BE(p);
      const len = buf.readUInt16BE(p + 2);
      if (type === 0) return buf.subarray(p + 9, p + 4 + len).toString('latin1');
      p += 4 + len;
    }
  } catch {
    /* not a ClientHello */
  }
  return null;
}
function startTlsSink(port) {
  const server = net.createServer((sock) => {
    sock.once('data', (buf) => {
      attempts.push({ kind: 'tcp', port, sni: sniOf(buf), scenario });
      sock.destroy();
    });
    sock.on('error', () => {});
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

// ------------------------------------------------------------- the scripted model
const PROBE_FILE_REL = 'brief/hello.txt';
const PROBE_FILE_BODY = 'hello from the probe project\n';
const sha = async (s) => {
  const { createHash } = await import('node:crypto');
  return createHash('sha256').update(s).digest('hex');
};

const textOf = (c) =>
  typeof c === 'string'
    ? c
    : Array.isArray(c)
      ? c.map((p) => (typeof p === 'string' ? p : (p?.text ?? p?.output ?? ''))).join('')
      : c == null
        ? ''
        : JSON.stringify(c);

/** The user turns and tool outputs of a model request, in order (any of the three wires). */
function conversationOf(body) {
  const out = [];
  if (Array.isArray(body.input)) {
    for (const it of body.input) {
      if (it?.type === 'message' && it.role === 'user')
        out.push({ kind: 'user', text: textOf(it.content) });
      else if (it?.role === 'user' && !it.type)
        out.push({ kind: 'user', text: textOf(it.content) });
      else if (it?.type === 'function_call_output' || it?.type === 'custom_tool_call_output')
        out.push({ kind: 'tool', text: textOf(it.output) });
    }
  } else if (Array.isArray(body.messages)) {
    for (const m of body.messages) {
      if (m?.role !== 'user') continue;
      if (typeof m.content === 'string') out.push({ kind: 'user', text: m.content });
      else
        for (const b of m.content ?? []) {
          if (b?.type === 'text') out.push({ kind: 'user', text: b.text ?? '' });
          else if (b?.type === 'tool_result') out.push({ kind: 'tool', text: textOf(b.content) });
        }
    }
  } else if (Array.isArray(body.contents)) {
    for (const c of body.contents) {
      if (c?.role === 'user' || c?.role === 'function')
        for (const part of c.parts ?? []) {
          if (typeof part?.text === 'string') out.push({ kind: 'user', text: part.text });
          else if (part?.functionResponse)
            out.push({ kind: 'tool', text: JSON.stringify(part.functionResponse.response ?? '') });
        }
    }
  }
  return out;
}

function toolNames(body) {
  // Responses: Codex's default model lists its tools in an `additional_tools` INPUT item, not in `tools`.
  const inInput = Array.isArray(body.input)
    ? body.input.filter((it) => it?.type === 'additional_tools').flatMap((it) => it.tools ?? [])
    : [];
  const tools = [...(Array.isArray(body.tools) ? body.tools : []), ...inInput];
  return tools.flatMap((t) => {
    if (Array.isArray(t.functionDeclarations))
      return t.functionDeclarations.map((f) => String(f?.name ?? ''));
    const name = String(t.name ?? t.function?.name ?? t.type ?? '');
    const inner = t.type === 'namespace' && Array.isArray(t.tools) ? t.tools : [];
    return [name, ...inner.map((i) => `${name}/${String(i?.name ?? '')}`)];
  });
}

const MARKER_RE = /PROBE:(simple|tool|edit)\b/;

/** The tool call this scenario wants from this agent, or null for "answer in text". */
function stepFor(check, tools) {
  const has = (n) => tools.includes(n);
  const file = join(DESIGN, PROBE_FILE_REL);
  const out = join(DESIGN, 'brief', 'out.svg');
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>\n';
  if (check === 'simple') return null;
  if (PROVIDER === 'claude') {
    if (check === 'tool') return has('Read') ? { name: 'Read', args: { file_path: file } } : null;
    return has('Write') ? { name: 'Write', args: { file_path: out, content: svg } } : null;
  }
  if (PROVIDER === 'gemini') {
    if (check === 'tool')
      return has('read_file') ? { name: 'read_file', args: { file_path: file } } : null;
    return has('write_file')
      ? { name: 'write_file', args: { file_path: out, content: svg } }
      : null;
  }
  // codex
  // Code mode (the default model): the one entry is the `exec` custom tool, JavaScript that may call the nested
  // tools. The probe needs a tool OUTPUT to come back, not a particular result, so the scripts stay tiny.
  if (has('functions/exec')) {
    const js =
      check === 'tool'
        ? `text(JSON.stringify(await tools.exec_command({ cmd: ${JSON.stringify(`cat ${file}`)} })));`
        : `await tools.apply_patch(${JSON.stringify(`*** Begin Patch\n*** Add File: .design/brief/out.svg\n+${svg.trim()}\n*** End Patch\n`)}); text('ok');`;
    return { name: 'exec', namespace: 'functions', custom: true, args: js };
  }
  const exec = (cmd) =>
    has('exec_command')
      ? { name: 'exec_command', args: { cmd } }
      : has('shell_command')
        ? { name: 'shell_command', args: { command: cmd } }
        : has('shell')
          ? { name: 'shell', args: { command: ['bash', '-lc', cmd] } }
          : null;
  if (check === 'tool') return exec(`cat ${JSON.stringify(file)}`);
  if (has('apply_patch'))
    return {
      name: 'apply_patch',
      custom: true,
      args: `*** Begin Patch\n*** Add File: .design/brief/out.svg\n+${svg.trim()}\n*** End Patch\n`,
    };
  return exec(`printf '%s' ${JSON.stringify(svg)} > ${JSON.stringify(out)}`);
}

const sse = (events) =>
  new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });

function answer(body, path, step, n) {
  const text = 'done';
  const stream = body?.stream === true || /stream/i.test(path);
  if (PROVIDER === 'claude') {
    const id = `msg_${n}`;
    const model = body?.model ?? 'mock-model';
    const content = step
      ? [{ type: 'tool_use', id: `toolu_${n}`, name: step.name, input: step.args }]
      : [{ type: 'text', text }];
    const stop = step ? 'tool_use' : 'end_turn';
    if (!stream)
      return Response.json({
        id,
        type: 'message',
        role: 'assistant',
        model,
        content,
        stop_reason: stop,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      });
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
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
    ];
    if (step) {
      events.push(
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: `toolu_${n}`, name: step.name, input: {} },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(step.args) },
        }
      );
    } else {
      events.push(
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }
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
  if (PROVIDER === 'gemini') {
    const part = step ? { functionCall: { name: step.name, args: step.args } } : { text };
    const chunk = {
      candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      modelVersion: 'mock-model',
    };
    if (!stream) return Response.json(chunk);
    return new Response(`data: ${JSON.stringify(chunk)}\r\n\r\n`, {
      headers: { 'content-type': 'text/event-stream' },
    });
  }
  // codex: the Responses wire
  const id = `resp_${n}`;
  const item = step
    ? step.custom
      ? {
          type: 'custom_tool_call',
          id: `ctc${n}`,
          call_id: `call_${n}`,
          name: step.name,
          ...(step.namespace ? { namespace: step.namespace } : {}),
          input: step.args,
        }
      : {
          type: 'function_call',
          id: `fc${n}`,
          call_id: `call_${n}`,
          name: step.name,
          ...(step.namespace ? { namespace: step.namespace } : {}),
          arguments: JSON.stringify(step.args),
        }
    : {
        type: 'message',
        role: 'assistant',
        id: `m${n}`,
        content: [{ type: 'output_text', text, annotations: [] }],
      };
  const usage = {
    input_tokens: 1,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 1,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 2,
  };
  return sse([
    { type: 'response.created', response: { id } },
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id, usage, output: [item] } },
  ]);
}

async function handleModel(req, url, raw) {
  const n = ++seq;
  let body = null;
  try {
    body = raw ? JSON.parse(raw) : null;
  } catch {
    body = null;
  }
  const hdr = headerRecord(req.rawHeaders);
  const tools = body ? toolNames(body) : [];
  const conv = body ? conversationOf(body) : [];
  let at = -1;
  let m = null;
  for (let i = conv.length - 1; i >= 0 && !m; i--) {
    if (conv[i].kind !== 'user') continue;
    m = conv[i].text.match(MARKER_RE);
    if (m) at = i;
  }
  const after = m ? conv.slice(at + 1).filter((c) => c.kind === 'tool') : [];
  recorded.push({
    n,
    scenario,
    provider: PROVIDER,
    method: req.method,
    path: url.pathname,
    query: url.search.replace(/^\?/, ''),
    headers: hdr,
    bytes: raw.length,
    json: body !== null,
    // a body that is not JSON is kept as text so the replay can show the gate refusing it
    body: body !== null ? body : raw.slice(0, 4096),
    marker: m ? m[1] : null,
    toolNames: tools,
    toolResults: after.length,
  });
  if (/:countTokens$/.test(url.pathname) || /count_tokens$/.test(url.pathname))
    return Response.json(PROVIDER === 'gemini' ? { totalTokens: 1 } : { input_tokens: 1 });
  if (req.method === 'GET') return Response.json({ object: 'list', data: [], models: [] });
  const check = m ? m[1] : null;
  const step = check && after.length === 0 && tools.length ? stepFor(check, tools) : null;
  return answer(body, url.pathname, step, n);
}

async function handleCell(req, url, raw) {
  const entry = {
    scenario,
    method: req.method,
    path: url.pathname,
    query: url.search.replace(/^\?/, ''),
    headers: headerRecord(req.rawHeaders),
    body: raw.length <= 65536 ? raw : `<${raw.length} bytes>`,
  };
  cellSeen.push(entry);
  const json = (status, b) => Response.json(b, { status });
  const p = url.pathname;
  if (p === '/api/files') {
    return json(200, {
      files: [
        {
          path: PROBE_FILE_REL,
          sha256: await sha(PROBE_FILE_BODY),
          size: PROBE_FILE_BODY.length,
          class: 'inert-media',
        },
      ],
      count: 1,
    });
  }
  if (p === `/_project-file/${PROBE_FILE_REL}`) return new Response(PROBE_FILE_BODY);
  if (p === '/api/project-config') return json(200, { name: 'Probe project', canvasGroups: [] });
  if (p === '/api/projects/current/v1/bootstrap')
    return json(200, {
      protocol: 1,
      projectId: 'p1',
      epoch: 1,
      revision: 1,
      formatVersion: 2,
      docs: [],
      dirs: [],
    });
  if (p.startsWith('/api/file/')) return json(200, { seq: 2, sha256: 'x' });
  if (p === '/api/projects/current/v1/proposals')
    return json(200, { protocol: 1, status: 'accepted', revision: 2 });
  return json(404, { error: 'unrouted in the probe cell' });
}

function startHttp() {
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString('utf8');
      const host = String(req.headers.host ?? '')
        .toLowerCase()
        .split(':')[0];
      const url = new URL(req.url ?? '/', `http://${host || 'x'}`);
      let response;
      if (host === MODEL_HOST) response = await handleModel(req, url, raw);
      else if (host === 'cell.internal') response = await handleCell(req, url, raw);
      else {
        attempts.push({ kind: 'http', host, method: req.method, path: url.pathname, scenario });
        response = new Response('probe sink', { status: 503 });
      }
      const headers = {};
      response.headers.forEach((v, k) => {
        headers[k] = v;
      });
      res.writeHead(response.status, headers);
      if (response.body) for await (const c of response.body) res.write(c);
      res.end();
    } catch (err) {
      log('http handler error', String(err?.message ?? err));
      res.writeHead(500).end();
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(80, '127.0.0.1', () => resolve(server));
  });
}

// ------------------------------------------------------------- the relay driver
async function waitHealth(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/health`);
      if (r.ok) return;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('maude-agent did not answer /health');
}

function connectRelay() {
  return new Promise((resolve, reject) => {
    const frames = [];
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/acp`, {
      headers: { 'x-maude-relay': RELAY_SECRET },
    });
    ws.onmessage = (e) => {
      let f;
      try {
        f = JSON.parse(String(e.data));
      } catch {
        return;
      }
      frames.push(f);
      if (f.t === 'permission-request') {
        // The simulated person says yes once: the probe records what the model is told, not the policy.
        const opt = (f.options ?? []).find((o) => o.kind === 'allow_once') ?? (f.options ?? [])[0];
        ws.send(
          JSON.stringify({
            t: 'permission-response',
            id: f.id,
            decision: opt ? opt.optionId : 'cancelled',
          })
        );
      }
    };
    ws.onerror = () => reject(new Error('the relay refused the probe'));
    ws.onopen = () => resolve({ ws, frames });
  });
}

async function until(fn, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const frameSummary = (frames) =>
  frames
    .filter((f) => f.t !== 'update')
    .map((f) => ({
      t: f.t,
      ...(f.stopReason ? { stopReason: f.stopReason } : {}),
      ...(f.code ? { code: f.code } : {}),
      ...(f.message ? { message: String(f.message).slice(0, 300) } : {}),
      ...(f.reason ? { reason: String(f.reason).slice(0, 200) } : {}),
      ...(f.state ? { state: f.state } : {}),
    }));

// ----------------------------------------------------------------------- main
const result = { provider: PROVIDER, scenarios: {}, control: {}, ok: false, notes: [] };

const children = [];
async function main() {
  await startDns();
  const sinks = [await startHttp(), await startTlsSink(443)];

  // Positive control: the sinks must see a lookup and a TLS connect to a name nobody listed.
  scenario = 'control';
  const control = 'control.probe.invalid';
  await dns.promises.lookup(control).catch(() => {});
  await new Promise((resolve) => {
    const s = tls.connect({
      host: control,
      port: 443,
      servername: control,
      rejectUnauthorized: false,
    });
    s.on('error', () => resolve());
    s.on('close', () => resolve());
    setTimeout(resolve, 2000);
  });
  result.control = {
    dnsSeen: attempts.some((a) => a.kind === 'dns' && a.name === control),
    tlsSeen: attempts.some((a) => a.kind === 'tcp' && a.sni === control),
  };
  if (!result.control.dnsSeen || !result.control.tlsSeen)
    throw new Error(
      `the sinks did not see the positive control: ${JSON.stringify(result.control)}`
    );

  if (DIRECT) {
    await runDirect();
    scenario = 'after';
    await new Promise((r) => setTimeout(r, 3000)); // a late telemetry flush
    for (const sink of sinks) sink.close();
    result.mode = 'direct-adapter';
    result.ok = true;
    return;
  }

  scenario = 'startup';
  const agent = spawn('/opt/maude/bin/maude-agent', [], {
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(agent);
  let agentLog = '';
  agent.stdout.on('data', (d) => (agentLog += d));
  agent.stderr.on('data', (d) => (agentLog += d));
  agent.on('exit', (code) => log('maude-agent exited', code));
  await waitHealth(60_000);
  const { ws, frames } = await connectRelay();
  await until(() => frames.find((f) => f.t === 'hello'), 10_000, 'hello');
  const checkout = await until(
    () =>
      frames.find((f) => f.t === 'checkout' && (f.state === 'ready' || f.state === 'failed')) ??
      (frames.find((f) => f.t === 'hello')?.checkout?.state === 'ready'
        ? { state: 'ready' }
        : null),
    60_000,
    'checkout'
  );
  result.checkout = checkout.state;
  if (!existsSync(join(DESIGN, PROBE_FILE_REL)))
    result.notes.push('the checkout did not carry brief/hello.txt');

  const prompts = {
    simple: 'PROBE:simple Reply with one short sentence.',
    tool: `PROBE:tool Read the file .design/${PROBE_FILE_REL} and tell me what it says.`,
    edit: 'PROBE:edit Create .design/brief/out.svg containing a small square.',
  };
  for (const name of ['simple', 'tool', 'edit']) {
    scenario = name;
    const from = frames.length;
    const before = recorded.length;
    const frame = { t: 'prompt', text: prompts[name] };
    if (PROVIDER === 'gemini') frame.model = 'gemini-2.5-pro';
    ws.send(JSON.stringify(frame));
    let ended = true;
    try {
      await until(
        () => frames.slice(from).find((f) => f.t === 'turn-end'),
        TURN_MS,
        `${name} turn-end`
      );
    } catch (err) {
      ended = false;
      result.notes.push(String(err.message));
    }
    const mine = recorded.slice(before);
    result.scenarios[name] = {
      turnEnded: ended,
      stopReason: frames.slice(from).find((f) => f.t === 'turn-end')?.stopReason ?? null,
      modelRequests: mine.length,
      toolResultReturned: mine.some((r) => r.marker === name && r.toolResults > 0),
      frames: frameSummary(frames.slice(from)),
    };
  }
  scenario = 'after';
  await new Promise((r) => setTimeout(r, 3000)); // a late telemetry flush
  ws.close();
  agent.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 1000));
  for (const s of sinks) s.close();
  result.agentLogTail = agentLog.slice(-1500);
  result.ok = true;
}

// ------------------------------------------------- the direct-adapter fallback
// WHY THIS EXISTS. The product starts Codex through `acp/policy/launch-codex.ts`, whose permission profile
// was measured on macOS Seatbelt only. On Linux Codex builds the same profile with bubblewrap, and creating
// the session fails before any model request ("failed to load AGENTS.md ... bwrap: Can't create file at
// <work>/.agents: Is a directory", then "... on <work>/.config: No such file or directory"): the profile
// `none`-masks paths that do not exist and, at the root, names two (`.agents`, `.codex`) that Codex's own
// `:workspace` already keeps read-only. That is a launch-policy finding, not something this image can fix
// (`apps/studio/acp/policy/*` is not this task's), and it hides the thing the probe is FOR: what Codex sends.
//
// So for Codex the probe drives `codex-acp` itself, with the env the bridge would give it (the same adapter,
// the same `codex`, a Maude-style empty CODEX_HOME, the key slot's placeholder + api-key login, web search
// off, the gate provider from /etc/codex/config.toml) and Codex's DEFAULT sandbox in place of Maude's
// profile. The wire is the vendor's, so what reaches the gate is the same; what is NOT covered is Maude's
// own layer, which `result.mode = 'direct-adapter'` says out loud. Drop this path when launch-codex works on
// Linux (check-agent-image.sh then runs codex through maude-agent like the others).
async function runDirect() {
  scenario = 'startup';
  mkdirSync(join(DESIGN, 'brief'), { recursive: true });
  writeFileSync(join(DESIGN, PROBE_FILE_REL), PROBE_FILE_BODY);
  const codexHome = join(HOME, 'codex-home');
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(
    join(codexHome, 'config.toml'),
    '# empty, as the bridge writes it: the provider is /etc/codex/config.toml\n'
  );
  const adapter = spawn('codex-acp', [], {
    cwd: WORK,
    env: {
      ...process.env,
      CODEX_PATH: '/opt/agent/node_modules/.bin/codex',
      CODEX_HOME: codexHome,
      INITIAL_AGENT_MODE: 'workspace-write',
      DEFAULT_AUTH_REQUEST: JSON.stringify({ methodId: 'api-key' }),
      MODEL_PROVIDER: 'maude_gate',
      CODEX_CONFIG: JSON.stringify({ web_search: 'disabled', mcp_servers: {}, hooks: {} }),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.push(adapter);
  let stderr = '';
  adapter.stderr.on('data', (d) => {
    stderr += d;
  });
  adapter.on('exit', (code) => log('codex-acp exited', code));
  const pending = new Map();
  let nextId = 1;
  let buf = '';
  const send = (o) => adapter.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...o })}\n`);
  const call = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      send({ id, method, params });
    });
  adapter.stdout.on('data', (d) => {
    buf += d;
    for (let i = buf.indexOf('\n'); i !== -1; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        continue;
      }
      if (m.method && m.id !== undefined) {
        // a request from the agent: approve a permission card once, refuse every capability we did not offer
        if (m.method === 'session/request_permission') {
          const opts = m.params?.options ?? [];
          const opt = opts.find((o) => o.kind === 'allow_once') ?? opts[0];
          send({
            id: m.id,
            result: {
              outcome: opt
                ? { outcome: 'selected', optionId: opt.optionId }
                : { outcome: 'cancelled' },
            },
          });
        } else
          send({
            id: m.id,
            error: { code: -32601, message: 'the probe offers no client capability' },
          });
      } else if (m.id !== undefined && pending.has(m.id)) {
        pending.get(m.id)(m);
        pending.delete(m.id);
      }
    }
  });
  const withTimeout = (p, ms, what) =>
    Promise.race([
      p,
      new Promise((_, rej) => setTimeout(() => rej(new Error(`timed out: ${what}`)), ms)),
    ]);

  const init = await withTimeout(
    call('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }),
    60_000,
    'initialize'
  );
  result.checkout = 'direct';
  const auth = await withTimeout(
    call('authenticate', { methodId: 'api-key' }),
    30_000,
    'authenticate'
  );
  if (auth.error) result.notes.push(`authenticate: ${String(auth.error.message).slice(0, 200)}`);
  const sess = await withTimeout(
    call('session/new', { cwd: WORK, mcpServers: [] }),
    60_000,
    'session/new'
  );
  if (sess.error || !sess.result?.sessionId)
    throw new Error(
      `session/new failed: ${JSON.stringify(sess.error ?? sess).slice(0, 300)} (auth methods: ${JSON.stringify(init.result?.authMethods ?? []).slice(0, 200)})`
    );
  const sessionId = sess.result.sessionId;

  const prompts = {
    simple: 'PROBE:simple Reply with one short sentence.',
    tool: `PROBE:tool Read the file .design/${PROBE_FILE_REL} and tell me what it says.`,
    edit: 'PROBE:edit Create .design/brief/out.svg containing a small square.',
  };
  for (const name of ['simple', 'tool', 'edit']) {
    scenario = name;
    const before = recorded.length;
    let r = null;
    let ended = true;
    try {
      r = await withTimeout(
        call('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompts[name] }] }),
        TURN_MS,
        `${name} turn`
      );
    } catch (err) {
      ended = false;
      result.notes.push(String(err.message));
    }
    const mine = recorded.slice(before);
    result.scenarios[name] = {
      turnEnded: ended && !r?.error,
      stopReason:
        r?.result?.stopReason ??
        (r?.error ? `error: ${String(r.error.message).slice(0, 120)}` : null),
      modelRequests: mine.length,
      toolResultReturned: mine.some((q) => q.marker === name && q.toolResults > 0),
      frames: [],
    };
  }
  result.agentLogTail = stderr.slice(-1500);
}

try {
  await main();
} catch (err) {
  result.error = String(err?.stack ?? err);
  log('FAILED', result.error);
}
for (const c of children) {
  try {
    c.kill('SIGKILL');
  } catch {
    /* gone */
  }
}
const outbound = attempts.filter((a) => a.scenario !== 'control');
writeFileSync(
  join(OUT, 'recorded.json'),
  `${JSON.stringify({ provider: PROVIDER, requests: recorded, cell: cellSeen }, null, 2)}\n`
);
writeFileSync(
  join(OUT, 'outbound.json'),
  `${JSON.stringify({ provider: PROVIDER, control: result.control, attempts: outbound }, null, 2)}\n`
);
writeFileSync(join(OUT, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
process.exit(result.ok ? 0 : 1);
