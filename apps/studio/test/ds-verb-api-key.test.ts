// `maude design ds keep|publish|check` against a server the desktop app started answered 401
// api-key-required (Bidibum, 2026-12-05): the locate found the server's key, but the ds verbs built
// their own fetch and never sent it. Every ds verb that reaches a studio sends `x-maude-api-key`.
import { describe, expect, test } from 'bun:test';

import { execCheckPlan, planCheckVerb } from '../ds/check-system-verb.ts';
import { execDsPlan, planDsVerb } from '../ds/ds-verb.ts';

const KEY = 'a'.repeat(64);
const studio = { base: 'http://127.0.0.1:1', apiKey: KEY };

function recorder() {
  const seen: Array<string | null> = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    seen.push(new Headers(init?.headers).get('x-maude-api-key'));
    return new Response(JSON.stringify({ ok: true, expectHead: null }), { status: 200 });
  }) as typeof fetch;
  return { seen, fetchImpl };
}

describe('the ds verbs send the located studio its API key', () => {
  test('keep', async () => {
    const r = recorder();
    await execDsPlan(planDsVerb(['keep', 'project']), { root: '/x', studio, ...r });
    expect(r.seen).toEqual([KEY]);
  });

  test('publish: the dry-run review and the publish both carry it', async () => {
    const r = recorder();
    await execDsPlan(planDsVerb(['publish', 'project']), { root: '/x', studio, ...r });
    expect(r.seen).toEqual([KEY, KEY]);
  });

  test('check', async () => {
    const r = recorder();
    await execCheckPlan(planCheckVerb(['check-system', 'project']), { root: '/x', studio, ...r });
    expect(r.seen).toEqual([KEY]);
  });

  test('a studio located without a key sends none', async () => {
    const r = recorder();
    await execDsPlan(planDsVerb(['keep', 'project']), {
      root: '/x',
      studio: { base: studio.base },
      ...r,
    });
    expect(r.seen).toEqual([null]);
  });
});
