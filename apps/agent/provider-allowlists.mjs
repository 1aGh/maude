// What the egress gate lets through, as DATA (plan feature-cloud-cell-agent-byok, Task 2.2a;
// S1 D-B1, D-B2, A-B1). `egress-gate.mjs` interprets it; nothing here runs.
//
// The rule behind every table below: a request is rebuilt from what is ALLOWED, never
// filtered down from what was sent. A field, header, query parameter, tool type, content
// block or route that is not named here does not reach the provider. A tool type a provider
// ships next month is therefore closed by default (A-B1: a deny-list is open the day the
// provider adds one). This file is the surface the conformance probe (Task 2.1) checks the
// pinned agent CLIs against: an agent bump that starts sending something new fails closed at
// image build, and the fix is a reviewed line here.
//
// Two outcomes for a body node that is not allowed. A FIELD the gate does not know is DROPPED
// (the request still goes, minus the field). A tool type, content-block type or source type it
// does not know, a key inside a `strict` object, or anything in a `refuse` list REFUSES the
// whole request (403).

/** The intercepted internal hosts the container is given, and what each one means. */
export const INTERNAL_HOSTS = Object.freeze({
  'anthropic.internal': 'anthropic',
  'openai.internal': 'openai',
  'gemini.internal': 'gemini',
  'cell.internal': 'cell',
});

const MiB = 1024 * 1024;
export const LIMITS = Object.freeze({
  /** A provider request body (a long transcript with a few images). */
  maxBodyBytes: 24 * MiB,
  /** A cell request body (an asset upload): streamed and counted, never buffered. */
  maxCellBodyBytes: 64 * MiB,
  /** A provider error body is buffered up to this, to check it for an echo of the key. */
  maxErrorBodyBytes: 256 * 1024,
  maxJsonDepth: 64,
});

// ------------------------------------------------------------- node builders
// Plain data. `true` anywhere a node is expected means "keep this value as it is".

export const obj = (keys, { strict = false } = {}) => ({ k: 'obj', keys, strict });
export const tagged = (tag, variants, { untagged = null } = {}) => ({
  k: 'tag',
  tag,
  variants,
  untagged,
});
export const arr = (of, max = 8192) => ({ k: 'arr', of, max });
export const strOr = (of) => ({ k: 'strOr', of });
export const en = (...values) => ({ k: 'enum', values });
export const str = (re, max = 256) => ({ k: 'str', re, max });
export const dataUrl = (prefix) => ({ k: 'dataUrl', prefix });

const MODEL = str(/^[A-Za-z0-9._:-]{1,100}$/, 100);

// -------------------------------------------------------------- Anthropic
// Content blocks the Messages API accepts that make NO provider-side fetch or lookup. Absent
// on purpose: every `*_tool_use` / `*_tool_result` server block, `mcp_tool_*`,
// `container_upload`, `search_result`, and every `source` of type `url` or `file` (the
// provider would fetch or resolve it: an exfiltration door, S1 A-B1).

const A_TEXT = obj({ type: en('text'), text: true, cache_control: true, citations: true });
const A_B64 = obj({ type: en('base64'), media_type: true, data: true });
const A_IMAGE = obj({
  type: en('image'),
  source: tagged('type', { base64: A_B64 }),
  cache_control: true,
});
const A_DOC = obj({
  type: en('document'),
  source: tagged('type', {
    base64: A_B64,
    text: obj({ type: en('text'), media_type: true, data: true }),
  }),
  title: true,
  context: true,
  citations: true,
  cache_control: true,
});
const A_BLOCK = tagged('type', {
  text: A_TEXT,
  image: A_IMAGE,
  document: A_DOC,
  tool_use: obj({ type: en('tool_use'), id: true, name: true, input: true, cache_control: true }),
  tool_result: obj({
    type: en('tool_result'),
    tool_use_id: true,
    content: strOr(arr(tagged('type', { text: A_TEXT, image: A_IMAGE, document: A_DOC }))),
    is_error: true,
    cache_control: true,
  }),
  thinking: obj({ type: en('thinking'), thinking: true, signature: true }),
  redacted_thinking: obj({ type: en('redacted_thinking'), data: true }),
});

// Only client-side tools: no `type`, or `custom`. Every typed tool (web_search_*, web_fetch_*,
// code_execution_*, computer_*, bash_*, text_editor_*, memory_*, mcp_toolset...) is refused:
// the provider, or a harness the gate cannot judge, does the work.
const A_CLIENT_TOOL = obj({
  type: en('custom'),
  name: true,
  description: true,
  input_schema: true,
  cache_control: true,
  strict: true,
  input_examples: true,
  eager_input_streaming: true,
});

export const ANTHROPIC_BODY = obj({
  model: MODEL,
  // `system` as a message role is the `mid-conversation-system` beta (claude 2.1.202 sends the agent list
  // that way, probe 2.7): more input text for the model, with the same content blocks as a user turn.
  messages: arr(obj({ role: en('user', 'assistant', 'system'), content: strOr(arr(A_BLOCK)) })),
  system: strOr(arr(A_TEXT)),
  max_tokens: true,
  stop_sequences: true,
  stream: true,
  temperature: true,
  top_p: true,
  top_k: true,
  tools: arr(tagged('type', { custom: A_CLIENT_TOOL }, { untagged: A_CLIENT_TOOL }), 512),
  tool_choice: obj({
    type: en('auto', 'any', 'tool', 'none'),
    name: true,
    disable_parallel_tool_use: true,
  }),
  thinking: obj({
    type: en('enabled', 'disabled', 'adaptive'),
    budget_tokens: true,
    display: true,
  }),
  output_config: obj({ effort: true, format: true }),
  context_management: obj({
    edits: arr(
      tagged('type', {
        clear_tool_uses_20250919: obj({
          type: en('clear_tool_uses_20250919'),
          trigger: true,
          keep: true,
          clear_at_least: true,
          exclude_tools: true,
          clear_tool_inputs: true,
        }),
        clear_thinking_20251015: obj({ type: en('clear_thinking_20251015'), keep: true }),
      })
    ),
  }),
});

/** Request fields that name a provider-side capability or stored object: refused, not dropped. */
export const ANTHROPIC_REFUSE = Object.freeze(['mcp_servers', 'container', 'skills', 'files']);

/** Beta values the pinned agent needs. None reaches Files, MCP, skills, code execution or web fetch. */
export const ANTHROPIC_BETAS = Object.freeze([
  'claude-code-20250219',
  'interleaved-thinking-2025-05-14',
  'fine-grained-tool-streaming-2025-05-14',
  'context-management-2025-06-27',
  'prompt-caching-scope-2026-01-05',
  'effort-2025-11-24',
  'structured-outputs-2025-11-13',
  'token-efficient-tools-2025-02-19',
  'context-1m-2025-08-07',
  'extended-cache-ttl-2025-04-11',
  'output-128k-2025-02-19',
  // Added from the conformance probe (claude 2.1.202, Task 2.7). Both change how the model's own turn is
  // formatted or counted; neither names a file, a URL, a tool server or a stored object.
  'thinking-token-count-2026-05-13',
  'mid-conversation-system-2026-04-07',
]);

// ----------------------------------------------------------------- OpenAI
// The Responses API, which is what Codex speaks. Chat Completions and `/v1/models` are not
// routed: add them here, with a body node, only if the conformance probe shows the pinned
// Codex needs them. Images may only be inline (`data:`): an `image_url` to the web makes
// OpenAI fetch it. `file_id`, `file_url` and `item_reference` are not listed, so they never
// pass (a file or stored-item reference is resolved by OpenAI).

const O_TEXT = obj({ type: en('input_text', 'output_text'), text: true, annotations: true });
const O_IMAGE = obj({ type: en('input_image'), image_url: dataUrl('data:image/'), detail: true });
const O_PART = tagged('type', {
  input_text: O_TEXT,
  output_text: O_TEXT,
  refusal: obj({ type: en('refusal'), refusal: true }),
  input_image: O_IMAGE,
  input_file: obj({ type: en('input_file'), file_data: true, filename: true }),
});
const O_TOOL_OUTPUT_PART = tagged('type', { input_text: O_TEXT, input_image: O_IMAGE });
const O_MESSAGE = obj({
  type: en('message'),
  role: en('user', 'assistant', 'system', 'developer'),
  content: strOr(arr(O_PART)),
  id: true,
  status: true,
});
// Client-side tools only. Hosted `web_search*`, `file_search`, `mcp`, `code_interpreter`,
// `image_generation`, `computer_use_preview` and the container-backed `shell` are refused by
// being absent. This block sits ABOVE the input items because an `additional_tools` item carries tools.
const O_FUNCTION = obj({
  type: en('function'),
  name: true,
  description: true,
  parameters: true,
  strict: true,
});
const O_CUSTOM = obj({ type: en('custom'), name: true, description: true, format: true });
// A namespace only groups client-side tools under a name (codex 0.165 sends `functions`, `clock`,
// `collaboration`): what is inside is judged by the same two shapes, so a hosted tool hidden in a namespace
// is an unknown type and refuses the request.
const O_NAMESPACE = obj({
  type: en('namespace'),
  name: true,
  description: true,
  tools: arr(tagged('type', { function: O_FUNCTION, custom: O_CUSTOM }), 512),
});
const O_TOOL = tagged('type', {
  function: O_FUNCTION,
  custom: O_CUSTOM,
  local_shell: obj({ type: en('local_shell') }),
  namespace: O_NAMESPACE,
});

const O_ITEM = tagged(
  'type',
  {
    message: O_MESSAGE,
    // The tool definitions of a turn, carried in the INPUT instead of `tools` (codex 0.165, default model:
    // `x-openai-internal-codex-responses-lite`). Judged exactly like `tools`: nothing but client-side tools.
    additional_tools: obj({
      type: en('additional_tools'),
      id: true,
      role: en('developer'),
      tools: arr(O_TOOL, 512),
    }),
    function_call: obj({
      type: en('function_call'),
      id: true,
      call_id: true,
      name: true,
      namespace: true,
      arguments: true,
      status: true,
    }),
    function_call_output: obj({
      type: en('function_call_output'),
      id: true,
      call_id: true,
      output: strOr(arr(O_TOOL_OUTPUT_PART)),
      status: true,
    }),
    custom_tool_call: obj({
      type: en('custom_tool_call'),
      id: true,
      call_id: true,
      name: true,
      namespace: true,
      input: true,
    }),
    custom_tool_call_output: obj({
      type: en('custom_tool_call_output'),
      id: true,
      call_id: true,
      output: strOr(arr(O_TOOL_OUTPUT_PART)),
    }),
    local_shell_call: obj({
      type: en('local_shell_call'),
      id: true,
      call_id: true,
      action: true,
      status: true,
    }),
    local_shell_call_output: obj({
      type: en('local_shell_call_output'),
      id: true,
      output: true,
      status: true,
    }),
    reasoning: obj({
      type: en('reasoning'),
      id: true,
      summary: true,
      content: true,
      encrypted_content: true,
      status: true,
    }),
  },
  // `{role, content}` with no `type` is a message in the Responses API.
  { untagged: O_MESSAGE }
);

export const OPENAI_BODY = obj({
  model: MODEL,
  input: strOr(arr(O_ITEM, 65536)),
  instructions: true,
  tools: arr(O_TOOL, 512),
  tool_choice: strOr(obj({ type: en('function', 'custom'), name: true })),
  parallel_tool_calls: true,
  // `context` (codex 0.165: `all_turns`) says which earlier reasoning the model may keep: a parameter, no reference.
  reasoning: obj({ effort: true, summary: true, generate_summary: true, context: true }),
  text: obj({ format: true, verbosity: true }),
  stream: true,
  stream_options: obj({ include_obfuscation: true }),
  max_output_tokens: true,
  temperature: true,
  top_p: true,
  truncation: en('auto', 'disabled'),
  prompt_cache_key: str(/^[\x21-\x7e]{1,256}$/, 256),
  include: arr(en('reasoning.encrypted_content'), 4),
  // `store` is not listed: the gate sets it itself (OPENAI_FORCE).
});

/** Stored or referenced server-side state, background runs and remote tool servers: refused. */
export const OPENAI_REFUSE = Object.freeze([
  'previous_response_id',
  'conversation',
  'prompt',
  'background',
  'mcp_servers',
  'file_ids',
]);
/** Fields the gate sets after the allow-list, whatever the request said. */
export const OPENAI_FORCE = Object.freeze({ store: false });

// ----------------------------------------------------------------- Gemini
// `fileData` (a `fileUri` Google fetches), `cachedContent`, `executableCode` and
// `codeExecutionResult` are absent: a strict object refuses any key it does not know.

const G_PART = obj(
  {
    text: true,
    thought: true,
    thoughtSignature: true,
    inlineData: obj({ mimeType: true, data: true, displayName: true }, { strict: true }),
    functionCall: obj({ name: true, args: true, id: true }, { strict: true }),
    functionResponse: obj(
      { name: true, response: true, id: true, willContinue: true, scheduling: true },
      { strict: true }
    ),
  },
  { strict: true }
);
const G_CONTENT = obj({ role: en('user', 'model', 'function'), parts: arr(G_PART) });

export const GEMINI_BODY = obj({
  contents: arr(G_CONTENT),
  systemInstruction: G_CONTENT,
  // `functionDeclarations` is the only tool shape: googleSearch, googleSearchRetrieval,
  // urlContext, codeExecution, fileSearch, computerUse and any new one refuse the request.
  tools: arr(obj({ functionDeclarations: true }, { strict: true }), 512),
  toolConfig: obj({ functionCallingConfig: true }, { strict: true }),
  generationConfig: obj({
    temperature: true,
    topP: true,
    topK: true,
    candidateCount: true,
    maxOutputTokens: true,
    stopSequences: true,
    responseMimeType: true,
    responseSchema: true,
    responseJsonSchema: true,
    thinkingConfig: true,
    seed: true,
    presencePenalty: true,
    frequencyPenalty: true,
  }),
  safetySettings: true,
});
export const GEMINI_REFUSE = Object.freeze(['cachedContent', 'cached_content']);
/**
 * Fields the gate sets after the allow-list. `store` is generateContent's request-level logging
 * switch ("Configures the logging behavior for a given request"); when set it takes precedence over
 * the key's project-level "Logs and datasets" opt-in, so forcing it keeps the person's prompts out of
 * AI Studio logs even on a key whose owner turned logging on (S2 attacker N1/B2). `store` is not in
 * GEMINI_BODY: the person's own value is dropped, then this one is set.
 */
export const GEMINI_FORCE = Object.freeze({ store: false });

// -------------------------------------------------------------- the providers

const POST = Object.freeze(['POST']);

/**
 * Per provider: the fixed upstream origin (never built from a request), the header that
 * carries the person's key, the exact method + path routes (`path` literal or `pattern`) with
 * the query parameters each accepts, the request headers forwarded, and the body node.
 */
export const PROVIDERS = Object.freeze({
  anthropic: {
    upstream: 'https://api.anthropic.com',
    credential: { header: 'x-api-key', prefix: '' },
    routes: [
      // `?beta=true` is the SDK's own marker that the request uses the beta namespace (measured on
      // claude 2.1.202, probe 2.7): a flag with one value, no capability of its own.
      { methods: POST, path: '/v1/messages', query: { beta: ['true'] } },
      { methods: POST, path: '/v1/messages/count_tokens', query: { beta: ['true'] } },
    ],
    forward: ['content-type', 'accept'],
    fixedHeaders: { 'anthropic-version': '2023-06-01' },
    versionHeader: { name: 'anthropic-version', allowed: ['2023-06-01'] },
    listHeader: { name: 'anthropic-beta', allowed: ANTHROPIC_BETAS },
    body: ANTHROPIC_BODY,
    refuse: ANTHROPIC_REFUSE,
    force: {},
  },
  openai: {
    upstream: 'https://api.openai.com',
    credential: { header: 'authorization', prefix: 'Bearer ' },
    routes: [{ methods: POST, path: '/v1/responses', query: {} }],
    forward: ['content-type', 'accept'],
    fixedHeaders: {},
    versionHeader: null,
    listHeader: null,
    body: OPENAI_BODY,
    refuse: OPENAI_REFUSE,
    force: OPENAI_FORCE,
  },
  gemini: {
    upstream: 'https://generativelanguage.googleapis.com',
    credential: { header: 'x-goog-api-key', prefix: '' },
    routes: [
      {
        methods: POST,
        pattern: /^\/v1beta\/models\/[A-Za-z0-9._-]{1,100}:generateContent$/,
        query: {},
      },
      {
        methods: POST,
        pattern: /^\/v1beta\/models\/[A-Za-z0-9._-]{1,100}:streamGenerateContent$/,
        query: { alt: ['sse'] },
      },
    ],
    forward: ['content-type', 'accept'],
    fixedHeaders: {},
    versionHeader: null,
    listHeader: null,
    body: GEMINI_BODY,
    refuse: GEMINI_REFUSE,
    force: GEMINI_FORCE,
  },
});

/** Query names that are a credential for some provider: dropped from every request, never copied upstream. */
export const CREDENTIAL_PARAMS = Object.freeze([
  'key',
  'api_key',
  'apikey',
  'access_token',
  'token',
  'x-goog-api-key',
  'authorization',
]);

/** Provider response headers that reach the agent. Everything else (set-cookie, org ids) stops at the gate. */
export const PROVIDER_RESPONSE_HEADERS = Object.freeze([
  'content-type',
  'cache-control',
  'retry-after',
  'request-id',
  'x-request-id',
  /^anthropic-ratelimit-[a-z-]{1,60}$/,
  /^x-ratelimit-[a-z-]{1,60}$/,
  'openai-processing-ms',
]);

// ---------------------------------------------------------------------- cell
// Mirrors `AGENT_ROUTES` in `apps/hub/src/agent-token.mjs` (Task 1.4). The cell stays the
// authority (it re-checks route, role and the destructive-write nonce on every request); this
// is the first fence, so a request the cell would refuse never leaves the gate carrying the
// agent token. A route added there is added here, in the same change.

const READ = Object.freeze(['GET', 'HEAD']);
const PROJECT_ID = '[A-Za-z0-9._-]{1,128}';

export const CELL_ROUTES = Object.freeze([
  // The sidecar names its project by the cell's own alias `current` (agent-mode/cell-client.ts `PROJECT`):
  // it does not know the project id, only the cell it runs next to. These come BEFORE `accepted-read` /
  // `proposal-write`, whose `<id>` must equal the session's project and which would refuse `current` as a
  // foreign one. The alias is a literal, so it can name no other project (probe 2.7 found this: without
  // these lines the checkout's first request, `bootstrap`, is a 403).
  { id: 'current-bootstrap', methods: READ, path: '/api/projects/current/v1/bootstrap' },
  { id: 'current-blob', methods: READ, prefix: '/api/projects/current/v1/blobs/' },
  { id: 'current-proposal-write', methods: POST, path: '/api/projects/current/v1/proposals' },
  { id: 'files-manifest', methods: READ, path: '/api/files' },
  {
    id: 'journal',
    methods: READ,
    path: '/api/journal',
    query: { since: /^[0-9]{1,20}$/, epoch: /^[A-Za-z0-9._:-]{1,128}$/ },
  },
  { id: 'file-limits', methods: READ, path: '/api/file-limits' },
  { id: 'project-config', methods: READ, path: '/api/project-config' },
  { id: 'project-format', methods: READ, path: '/api/project-format' },
  { id: 'comments-read', methods: READ, path: '/api/comments' },
  // Task 2.8 (apps/hub/src/agent-token.mjs `provenance-read`, `reads-report`): who last wrote what, and what
  // the agent opened this turn. The conformance probe found the gate lacked both: a session's first
  // provenance request was a 403. Exact paths, no query.
  { id: 'provenance-read', methods: READ, path: '/api/provenance' },
  { id: 'reads-report', methods: POST, path: '/api/agent/reads' },
  { id: 'file-read', methods: READ, prefix: '/api/file/' },
  // An asset at the file door. The cell decides which paths are assets and which need a confirm.
  { id: 'file-write', methods: ['PUT', 'DELETE'], prefix: '/api/file/' },
  { id: 'project-file-bytes', methods: READ, prefix: '/_project-file/' },
  { id: 'asset-read', methods: READ, prefix: '/assets/' },
  // `/api/projects/<id>/v1/<bootstrap|lane|blobs|proposals>[/<id>]`: <id> must be the session's project.
  {
    id: 'accepted-read',
    methods: READ,
    projectPattern: new RegExp(
      `^/api/projects/(${PROJECT_ID})/v1/(?:bootstrap|lane|blobs|proposals)(?:/[A-Za-z0-9_-]{1,128})?$`
    ),
  },
  {
    id: 'proposal-write',
    methods: POST,
    projectPattern: new RegExp(
      `^/api/projects/(${PROJECT_ID})/v1/proposals(?:/[A-Za-z0-9_-]{1,128})?$`
    ),
  },
]);

/** Request headers forwarded to the cell. `authorization` is never one of them: the gate sets it. */
export const CELL_FORWARD_HEADERS = Object.freeze([
  'content-type',
  'accept',
  'if-none-match',
  'x-maude-confirm',
  'x-maude-expect-hash',
  'x-maude-expect-seq',
  // A proposal without its format is a 426 at the hub; an upload is checked against its declared hash.
  'x-maude-format',
  'x-maude-content-sha256',
]);

/** Cell response headers that reach the agent. */
export const CELL_RESPONSE_HEADERS = Object.freeze([
  'content-type',
  'content-length',
  'content-disposition',
  'cache-control',
  'etag',
  'last-modified',
  'retry-after',
  /^x-maude-(?:content-sha|seq|epoch|head)$/,
]);
