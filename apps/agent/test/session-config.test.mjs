// The container's environment is an exact allow-list, and the pure helpers around it.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  assertAgentEnv,
  buildAgentEnv,
  envAllowList,
  normalizeProvider,
  OUTBOUND_HOSTS,
  PLACEHOLDER_KEY,
  PROVIDERS,
  parseTicketClaims,
  safeReason,
} from '../session-config.mjs';
import { ACCOUNT, KEY, makeTicket, PROJECT, SESSION, TOKEN } from './session-harness.mjs';

const FORBIDDEN_NAMES = [
  'HUB_SECRET',
  'MAUDE_PROJECT_TOKEN_KEY',
  'MAUDE_RENDER_SECRET',
  'MAUDE_TUNNEL_TOKEN',
  'MAUDE_AGENT_TOKEN',
  'CELL_SECRET_MASTER',
  'AI_KEYS_KEK',
  'AGENT_BINDING_SECRET',
];

test('the env is exactly the allow-list, for every provider', () => {
  for (const [provider, cfg] of Object.entries(PROVIDERS)) {
    const env = buildAgentEnv({ provider, sessionId: SESSION });
    assert.deepEqual(Object.keys(env).sort(), [...envAllowList(provider)].sort());
    assert.deepEqual(
      { ...env },
      {
        MAUDE_AGENT_PROVIDER: cfg.image,
        MAUDE_AGENT_CELL_URL: 'http://cell.internal',
        MAUDE_AGENT_SESSION: SESSION,
        MAUDE_AGENT_PORT: '8080',
        [cfg.keyVar]: PLACEHOLDER_KEY,
        MAUDE_NO_EGRESS: '1',
        CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
      }
    );
    assert.equal(Object.isFrozen(env), true);
    assertAgentEnv(env, provider);
  }
});

test('the built env never names a secret, a MAUDE_S3_* variable, the key or the token', () => {
  for (const provider of Object.keys(PROVIDERS)) {
    const env = buildAgentEnv({ provider, sessionId: SESSION });
    const text = JSON.stringify(env);
    for (const n of FORBIDDEN_NAMES) assert.ok(!text.includes(n), `${n} in the env`);
    assert.ok(!Object.keys(env).some((n) => n.startsWith('MAUDE_S3_')));
    assert.ok(!text.includes(KEY) && !text.includes(TOKEN));
    // the key variable holds the placeholder and only it; no other name looks like a credential
    const credentialShaped = Object.keys(env).filter((n) => /KEY|TOKEN|SECRET|PASSWORD/i.test(n));
    assert.deepEqual(credentialShaped, [PROVIDERS[provider].keyVar]);
  }
});

test('assertAgentEnv refuses an extra name, a missing one, a real key and a wrong constant', () => {
  const good = { ...buildAgentEnv({ provider: 'anthropic', sessionId: SESSION }) };
  assertAgentEnv(good, 'anthropic');
  for (const extra of [...FORBIDDEN_NAMES, 'MAUDE_S3_BUCKET', 'CLOUDFLARE_API_TOKEN', 'PATH']) {
    assert.throws(
      () => assertAgentEnv({ ...good, [extra]: 'x' }, 'anthropic'),
      /outside the allow-list/
    );
  }
  const { MAUDE_NO_EGRESS: _drop, ...missing } = good;
  assert.throws(() => assertAgentEnv(missing, 'anthropic'), /missing/);
  assert.throws(
    () => assertAgentEnv({ ...good, ANTHROPIC_API_KEY: KEY }, 'anthropic'),
    /placeholder/
  );
  assert.throws(
    () => assertAgentEnv({ ...good, MAUDE_NO_EGRESS: '0' }, 'anthropic'),
    /MAUDE_NO_EGRESS/
  );
  assert.throws(
    () => assertAgentEnv({ ...good, MAUDE_AGENT_CELL_URL: 'https://example.com' }, 'anthropic'),
    /cell url/
  );
  assert.throws(
    () => assertAgentEnv({ ...good, MAUDE_AGENT_PROVIDER: 'codex' }, 'anthropic'),
    /provider/
  );
  // the OTHER provider's key variable is not allowed on this one
  assert.throws(
    () => assertAgentEnv({ ...good, OPENAI_API_KEY: PLACEHOLDER_KEY }, 'anthropic'),
    /allow-list/
  );
});

test('buildAgentEnv refuses an unknown provider and a session id the entrypoint would refuse', () => {
  assert.throws(() => buildAgentEnv({ provider: 'mistral', sessionId: SESSION }));
  for (const bad of ['', 'short', 'has space in it', 'x'.repeat(65), undefined]) {
    assert.throws(() => buildAgentEnv({ provider: 'anthropic', sessionId: bad }));
  }
});

test('the intercepted hosts are exactly the three providers and the cell', () => {
  assert.deepEqual(
    [...OUTBOUND_HOSTS].sort(),
    [...Object.values(PROVIDERS).map((p) => p.host), 'cell.internal'].sort()
  );
});

test('providers: the control plane words and the image words are one set', () => {
  assert.equal(normalizeProvider('anthropic'), 'anthropic');
  assert.equal(normalizeProvider('claude'), 'anthropic');
  assert.equal(normalizeProvider('codex'), 'openai');
  assert.equal(normalizeProvider('openai'), 'openai');
  assert.equal(normalizeProvider('gemini'), 'gemini');
  for (const bad of ['', 'Claude', 'toString', '__proto__', null, undefined, 3, {}]) {
    assert.equal(normalizeProvider(bad), null, String(bad));
  }
});

test('ticket claims: read from the payload, null for anything malformed', () => {
  assert.deepEqual(parseTicketClaims(makeTicket()), {
    accountId: ACCOUNT,
    projectId: PROJECT,
    provider: 'anthropic',
    sessionId: SESSION,
  });
  for (const bad of [
    '',
    null,
    'mat_x.y',
    `mat_${btoa('{"a":1}').replaceAll('=', '')}.${'S'.repeat(43)}`,
    `mat_${btoa('not json').replaceAll('=', '')}.${'S'.repeat(43)}`,
    makeTicket().replace('mat_', 'xxx_'),
  ]) {
    assert.equal(parseTicketClaims(bad), null);
  }
});

test('a refusal reason is fixed-shape or it is replaced', () => {
  assert.equal(safeReason('no-access'), 'no-access');
  assert.equal(safeReason(`key ${KEY}`), 'unavailable');
  assert.equal(safeReason('Has Caps'), 'unavailable');
  assert.equal(safeReason(undefined, 'x-fallback'), 'x-fallback');
  assert.equal(safeReason('a'.repeat(80)), 'unavailable');
});
