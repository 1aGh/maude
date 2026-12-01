#!/usr/bin/env bun
// Mock ACP adapter for test/agent-mode-boot.test.ts. Stands in for `claude-agent-acp`: on a prompt it
// streams its OWN environment as one message (so the test can read exactly what the bridge handed the
// agent child) and edits a canvas file in the checkout it was started in (so the test can watch the
// edit travel back to the cell).
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';

import * as acp from '@agentclientprotocol/sdk';

const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
const cwds = new Map();
let n = 0;

acp
  .agent({ name: 'mock-agent-mode-adapter' })
  .onRequest('initialize', () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: { loadSession: true },
  }))
  .onRequest('session/new', (ctx) => {
    const id = `mock-session-${++n}`;
    cwds.set(id, ctx.params.cwd);
    return { sessionId: id };
  })
  .onRequest('session/load', (ctx) => {
    cwds.set(ctx.params.sessionId, ctx.params.cwd);
    return {};
  })
  .onRequest('session/prompt', async (ctx) => {
    const cwd = cwds.get(ctx.params.sessionId);
    if (cwd) appendFileSync(join(cwd, '.design/screens/home.tsx'), '// edited by the agent\n');
    await ctx.client.notify('session/update', {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `ENV=${JSON.stringify(process.env)}` },
      },
    });
    return { stopReason: 'end_turn' };
  })
  .connect(stream);
