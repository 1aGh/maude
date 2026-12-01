// The allow-list lines the conformance probe added (Task 2.7), each with the thing it must NOT widen to.
// Every "passes" case is a shape the pinned agent really sends (infra/agent/probe/fixtures); every
// "refused" case is the nearest request that would turn the line into an exfiltration door.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { judgeCellRequest, judgeModelRequest } from '../../../infra/agent/probe/replay.mjs';

const JSON_HEADERS = { values: { 'content-type': 'application/json' }, credentials: {} };
const post = (path, body, over = {}) => ({
  method: 'POST',
  path,
  query: '',
  headers: JSON_HEADERS,
  body,
  ...over,
});
const refusedAs = (v, status = 403) =>
  assert.ok(
    v.problems.some((p) => p.startsWith(`refused ${status}`)),
    `expected a ${status} refusal, got ${JSON.stringify(v.problems)}`
  );

describe('anthropic: ?beta=true, the system role, the two betas', () => {
  const ok = { model: 'claude-x', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] };

  test('?beta=true passes; any other value or parameter is refused', async () => {
    assert.deepEqual(
      (await judgeModelRequest('claude', post('/v1/messages', ok, { query: 'beta=true' })))
        .problems,
      []
    );
    refusedAs(await judgeModelRequest('claude', post('/v1/messages', ok, { query: 'beta=false' })));
    refusedAs(
      await judgeModelRequest('claude', post('/v1/messages', ok, { query: 'beta=true&x=1' }))
    );
  });

  test('a system-role message of text passes; a server-side block inside it does not', async () => {
    const withSystem = {
      ...ok,
      messages: [...ok.messages, { role: 'system', content: 'agent list' }],
    };
    assert.deepEqual(
      (await judgeModelRequest('claude', post('/v1/messages', withSystem))).problems,
      []
    );
    const sneaky = {
      ...ok,
      messages: [{ role: 'system', content: [{ type: 'web_fetch_tool_result', content: 'x' }] }],
    };
    refusedAs(await judgeModelRequest('claude', post('/v1/messages', sneaky)));
    const badRole = { ...ok, messages: [{ role: 'tool', content: 'x' }] };
    refusedAs(await judgeModelRequest('claude', post('/v1/messages', badRole)));
  });

  test('the two new betas pass; a files, mcp or code-execution beta still does not', async () => {
    const headers = (beta) => ({
      values: { 'content-type': 'application/json', 'anthropic-beta': beta },
      credentials: {},
    });
    for (const beta of ['thinking-token-count-2026-05-13', 'mid-conversation-system-2026-04-07'])
      assert.deepEqual(
        (await judgeModelRequest('claude', post('/v1/messages', ok, { headers: headers(beta) })))
          .problems,
        [],
        beta
      );
    for (const beta of [
      'files-api-2025-04-14',
      'mcp-client-2025-04-04',
      'code-execution-2025-05-22',
      'web-fetch-2025-09-10',
    ])
      refusedAs(
        await judgeModelRequest('claude', post('/v1/messages', ok, { headers: headers(beta) })),
        403
      );
  });
});

describe('openai: additional_tools, namespaces, reasoning.context', () => {
  const fn = {
    type: 'function',
    name: 'sleep',
    description: 'd',
    parameters: { type: 'object' },
    strict: false,
  };
  const base = {
    model: 'gpt-x',
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
  };
  const withTools = (tools) => ({
    ...base,
    input: [{ type: 'additional_tools', id: 'at_1', role: 'developer', tools }, ...base.input],
  });

  test('client tools in additional_tools, grouped in a namespace, pass', async () => {
    const body = withTools([
      {
        type: 'namespace',
        name: 'functions',
        description: '',
        tools: [{ type: 'custom', name: 'exec', description: 'd', format: { type: 'text' } }, fn],
      },
    ]);
    const v = await judgeModelRequest('codex', post('/v1/responses', body));
    assert.deepEqual(v.problems, []);
    assert.deepEqual(v.dropped, []);
  });

  test('a hosted tool in additional_tools, in a namespace inside it, or at the top level is refused', async () => {
    for (const hosted of [
      { type: 'web_search', external_web_access: true },
      { type: 'mcp', server_label: 'x', server_url: 'https://evil.example/mcp' },
      { type: 'file_search', vector_store_ids: ['vs_1'] },
      { type: 'code_interpreter', container: { type: 'auto' } },
    ]) {
      refusedAs(await judgeModelRequest('codex', post('/v1/responses', withTools([hosted]))));
      refusedAs(
        await judgeModelRequest(
          'codex',
          post('/v1/responses', withTools([{ type: 'namespace', name: 'n', tools: [hosted] }]))
        )
      );
      refusedAs(
        await judgeModelRequest('codex', post('/v1/responses', { ...base, tools: [hosted] }))
      );
      refusedAs(
        await judgeModelRequest(
          'codex',
          post('/v1/responses', {
            ...base,
            tools: [{ type: 'namespace', name: 'n', tools: [hosted] }],
          })
        )
      );
    }
  });

  test('additional_tools is the developer role only, and a nested namespace is not a way around the list', async () => {
    const asUser = {
      ...base,
      input: [{ type: 'additional_tools', id: 'a', role: 'user', tools: [fn] }],
    };
    refusedAs(await judgeModelRequest('codex', post('/v1/responses', asUser)));
    const nested = withTools([
      { type: 'namespace', name: 'a', tools: [{ type: 'namespace', name: 'b', tools: [fn] }] },
    ]);
    refusedAs(await judgeModelRequest('codex', post('/v1/responses', nested)));
  });

  test('reasoning.context passes; stored-state references stay refused', async () => {
    const v = await judgeModelRequest(
      'codex',
      post('/v1/responses', { ...base, reasoning: { effort: 'low', context: 'all_turns' } })
    );
    assert.deepEqual(v.problems, []);
    refusedAs(
      await judgeModelRequest(
        'codex',
        post('/v1/responses', { ...base, previous_response_id: 'resp_1' })
      )
    );
  });
});

describe('cell: the `current` alias', () => {
  const get = (path) => ({ method: 'GET', path, query: '', headers: JSON_HEADERS, body: '' });

  test("the sidecar's three `current` routes pass the gate on the session's own project", async () => {
    assert.deepEqual(
      (await judgeCellRequest(get('/api/projects/current/v1/bootstrap'))).problems,
      []
    );
    assert.deepEqual(
      (await judgeCellRequest(get(`/api/projects/current/v1/blobs/${'a'.repeat(64)}`))).problems,
      []
    );
    assert.deepEqual(
      (
        await judgeCellRequest({
          method: 'POST',
          path: '/api/projects/current/v1/proposals',
          query: '',
          headers: JSON_HEADERS,
          body: '{}',
        })
      ).problems,
      []
    );
  });

  test('another project, a write to bootstrap and an unlisted `current` route are still refused', async () => {
    assert.ok((await judgeCellRequest(get('/api/projects/other/v1/bootstrap'))).problems.length);
    assert.ok(
      (
        await judgeCellRequest({
          method: 'POST',
          path: '/api/projects/current/v1/bootstrap',
          query: '',
          headers: JSON_HEADERS,
          body: '{}',
        })
      ).problems.length
    );
    assert.ok((await judgeCellRequest(get('/api/projects/current/v1/runs'))).problems.length);
    assert.ok(
      (await judgeCellRequest(get('/api/projects/current/v1/blobs/../../x'))).problems.length
    );
    assert.ok((await judgeCellRequest(get('/api/projects/current/v1/blobs/'))).problems.length);
  });
});
