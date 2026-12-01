// The relay's place in the cell build (cloud-cell agent, Task 2.4): it is a frame proxy plus auth, so it
// must import none of the agent code the cloud build eliminates, carry none of the forbidden strings, sit
// on the main origin only, and pass the cell's boot-assert; and its hub client fails closed.
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AGENT_CONTROL_PATH, createControlAuthority } from '../agent-relay/authority.ts';
import { agentsEnabledFromEnv } from '../agent-relay/relay.ts';
import { CLOUD_ELIMINATED, CLOUD_FORBIDDEN_STRINGS } from '../cloud-build.ts';
import { createAgentRelayRoutes } from '../routes/agent-relay.ts';
import { mountRoutes } from '../routes/table.ts';
import {
  assertContainment,
  checkContainment,
  isForbiddenRoute,
  isSandboxedRoute,
} from '../workspace-mode.ts';

const STUDIO = join(import.meta.dir, '..');
const RELAY_FILES = [
  ...readdirSync(join(STUDIO, 'agent-relay')).map((f) => join(STUDIO, 'agent-relay', f)),
  join(STUDIO, 'routes', 'agent-relay.ts'),
];
const read = (f: string) => readFileSync(f, 'utf8');

describe('the relay is in the cloud build, so it carries none of the agent', () => {
  test('it imports nothing the cloud build eliminates, and no ACP / agent-mode code at all', () => {
    const eliminated = CLOUD_ELIMINATED.map((m) => m.replace(/\.ts$/, ''));
    for (const file of RELAY_FILES) {
      const src = read(file);
      for (const m of src.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
        const spec = m[1] as string;
        expect(spec, `${file} imports ${spec}`).not.toMatch(
          /(^|\/)(acp|agent-mode|agent-mode\.ts)(\/|$)|claude-agent-acp|codex-acp/
        );
        for (const e of eliminated) {
          expect(spec.replace(/\.ts$/, '').endsWith(`/${e}`), `${file} imports ${spec}`).toBe(
            false
          );
        }
      }
    }
  });

  test('no CLOUD_FORBIDDEN_STRINGS sentinel appears in the relay’s source', () => {
    for (const file of RELAY_FILES) {
      const src = read(file);
      for (const s of CLOUD_FORBIDDEN_STRINGS)
        expect(src.includes(s), `${file} has ${s}`).toBe(false);
    }
  });

  test('it spawns nothing', () => {
    for (const file of RELAY_FILES) {
      const src = read(file);
      expect(src).not.toMatch(/Bun\.spawn|child_process|node:child_process|execSync|Bun\.\$/);
    }
  });
});

describe('routes: main origin only, never canvas', () => {
  test('every relay spec is origin main and the table mounts no canvas path for them', () => {
    const specs = createAgentRelayRoutes();
    expect(specs.map((s) => `${s.method} ${s.path}`)).toEqual([
      'GET /_api/agent/status',
      'POST /_api/agent/start',
      'POST /_api/agent/stop',
      'POST /_api/agent/confirm',
    ]);
    for (const s of specs) expect(s.origin).toBe('main');
    expect(specs.map((s) => s.readOnly)).toEqual(['allowed', 'refused', 'refused', 'refused']);
    const mounted = mountRoutes(specs);
    expect(mounted.canvasPaths).toEqual([]);
    // none of them is a read-only session's: a viewer never starts an agent
    expect(mounted.readOnlyAllowed.exact).toEqual([]);
  });

  test('the real route table mounts them (routes/index.ts)', () => {
    expect(read(join(STUDIO, 'routes', 'index.ts'))).toContain(
      'createAgentRelayRoutes(deps.agentRelay)'
    );
  });
});

describe('the cell’s boot-assert', () => {
  const ROUTES = [
    '/_api/agent/status',
    '/_api/agent/start',
    '/_api/agent/stop',
    '/_api/agent/confirm',
    '/_ws/agent',
  ];
  test('they are explicitly allowed (sandboxed), not forbidden, and a contained cell boots with them', () => {
    for (const r of ROUTES) {
      expect(isForbiddenRoute(r)).toBe(false);
      expect(isSandboxedRoute(r)).toBe(true);
    }
    const env = { MAUDE_WORKSPACE_MODE: '1' };
    expect(() => assertContainment(ROUTES, { env, sandboxArmed: true })).not.toThrow();
    // an unarmed sandbox treats them like the canvas shell: the cell refuses to boot
    expect(
      checkContainment(ROUTES, { sandboxArmed: false }).unattested.map((u) => u.route)
    ).toEqual(ROUTES);
  });

  test('the design plugin’s hook routes and the desktop’s /_api/agents are not swept in by the new names', () => {
    for (const r of [
      '/_api/agent/run/begin',
      '/_api/agent/edit/check',
      '/_api/agents',
      '/_api/agents/:id/key',
    ]) {
      expect(isSandboxedRoute(r), r).toBe(false);
    }
    // the ACP socket stays forbidden in a cell
    expect(isForbiddenRoute('/_ws/acp')).toBe(true);
    expect(isForbiddenRoute('/_api/acp/chat')).toBe(true);
  });
});

describe('the flag and the hub hop', () => {
  test('agentsEnabled needs workspace mode, the flag and the hub’s hop, and defaults off', () => {
    const on = {
      MAUDE_WORKSPACE_MODE: '1',
      MAUDE_AGENTS_ENABLED: '1',
      MAUDE_AGENT_CONTROL_URL: 'http://127.0.0.1:1',
      MAUDE_AGENT_CONTROL_TOKEN: 't',
    };
    expect(agentsEnabledFromEnv(on)).toBe(true);
    expect(agentsEnabledFromEnv({})).toBe(false);
    expect(agentsEnabledFromEnv({ ...on, MAUDE_AGENTS_ENABLED: '0' })).toBe(false);
    expect(agentsEnabledFromEnv({ ...on, MAUDE_WORKSPACE_MODE: undefined })).toBe(false);
    expect(agentsEnabledFromEnv({ ...on, MAUDE_AGENT_CONTROL_TOKEN: undefined })).toBe(false);
    // the desktop: workspace mode off, however the rest is set
    expect(agentsEnabledFromEnv({ ...on, MAUDE_WORKSPACE_MODE: '0' })).toBe(false);
  });

  test('the control client sends the bearer to the loopback path and fails closed', async () => {
    const seen: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
    let answer: unknown = { ok: true, token: 'mxa1.x' };
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen.push({
        url,
        auth: new Headers(init.headers).get('authorization'),
        body: JSON.parse(String(init.body)),
      });
      return new Response(JSON.stringify(answer), { status: 200 });
    }) as unknown as typeof fetch;
    const a = createControlAuthority({ url: 'http://127.0.0.1:9/', token: 'ctl', fetchImpl });
    expect(await a.mint({ sid: 'ses-aaaaaaaa', subject: 'a@b.c' })).toEqual({
      ok: true,
      token: 'mxa1.x',
    });
    expect(seen[0]).toEqual({
      url: `http://127.0.0.1:9${AGENT_CONTROL_PATH}`,
      auth: 'Bearer ctl',
      body: { op: 'mint', sid: 'ses-aaaaaaaa', subject: 'a@b.c' },
    });
    // a refusal carries a fixed code only; anything else is "unavailable"
    answer = { ok: false, reason: 'role' };
    expect(await a.mint({ sid: 'ses-aaaaaaaa', subject: 'a@b.c' })).toEqual({
      ok: false,
      reason: 'role',
    });
    answer = { ok: false, reason: 'sk-ant-LEAK material' };
    expect(await a.mint({ sid: 'ses-aaaaaaaa', subject: 'a@b.c' })).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    // an unknown role answer is "no role", never a yes
    answer = { ok: true, role: 'member', canSummon: true };
    expect(await a.role('a@b.c')).toEqual({ role: 'member', canSummon: true });
    answer = { ok: false, reason: 'bad-request' };
    expect(await a.role('a@b.c')).toBeNull();
    // the hub down: no token, no role, no nonce, and revoke / audit never throw
    const down = createControlAuthority({
      url: 'http://127.0.0.1:9',
      token: 'ctl',
      fetchImpl: (async () => {
        throw new Error('ECONNREFUSED');
      }) as unknown as typeof fetch,
    });
    expect(await down.role('a@b.c')).toBeNull();
    expect((await down.mint({ sid: 'ses-aaaaaaaa', subject: 'a@b.c' })).ok).toBe(false);
    expect(
      (
        await down.confirm({
          sid: 'ses-aaaaaaaa',
          subject: 'a@b.c',
          rel: 'assets/a.png',
          description: 'x',
        })
      ).ok
    ).toBe(false);
    await down.revoke('ses-aaaaaaaa', 'x');
    await down.audit({ kind: 'agent-start', sid: 'ses-aaaaaaaa', subject: 'a@b.c' });
  });
});
