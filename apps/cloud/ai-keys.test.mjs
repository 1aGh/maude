// The encrypted per-account AI key store — feature-cloud-cell-agent-byok 1.1.
//
// Real SQLite behind the D1 shape. The key under test is an obvious fake, and
// the point of most tests is the CANARY: a recognisable string that must never
// appear in a column, a log line, an audit row, a thrown error or a response.
//
// Regression pins (each goes red against the bug it names — see the hand-back):
//   - "the row is not the plaintext" goes red against a stub that stores it;
//   - "a row moved to another account does not open" goes red without AAD.

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { createAccount } from './accounts.mjs';
import {
  AiKeyError,
  aiKeysAvailable,
  decryptKey,
  keyChangedEmail,
  keyShapeError,
  listKeys,
  notifyKeyChange,
  putKey,
  REAUTH_WINDOW_MS,
  recentSignIn,
  removeKey,
} from './ai-keys.mjs';
import { d1FromSqlite } from './db.mjs';
import { applySchema } from './migrate.mjs';
import { SCHEMA_SQL } from './schema.mjs';

// Obvious fakes. Long enough for the shape check, recognisable in a grep.
export const CANARY = 'sk-ant-api03-TESTCANARY0123456789abcdefghijklmnopqrstuvwxyz-ZZ9Q';
const CANARY2 = 'sk-ant-api03-TESTCANARYTWO9876543210zyxwvutsrqponmlkjihgfedcba-QQ7R';
const OPENAI_FAKE = 'sk-proj-TESTFAKE0123456789abcdefghijklmnopqrstuvwxyz-AB12';
const GEMINI_FAKE = 'AIzaTESTFAKE0123456789abcdefghijklmnopq'; // AIza + 35

const kek = (fill) => btoa(String.fromCharCode(...new Uint8Array(32).fill(fill)));
const KEK = kek(7);

let sqlite;
let env;
let ana;
let tereza;

beforeEach(async () => {
  sqlite = new DatabaseSync(':memory:');
  const DB = d1FromSqlite(sqlite);
  await applySchema(DB, SCHEMA_SQL);
  env = { DB, AI_KEYS_KEK: KEK };
  ana = await createAccount(DB, { email: 'ana@example.com', name: 'Ana' });
  tereza = await createAccount(DB, { email: 'tereza@example.com', name: 'Tereza' });
});

const rows = () => sqlite.prepare('SELECT * FROM ai_keys ORDER BY account_id, provider').all();

// Capture every console channel for the duration of a run.
function captureConsole() {
  const lines = [];
  const saved = {};
  for (const level of ['log', 'info', 'warn', 'error', 'debug', 'trace']) {
    saved[level] = console[level];
    console[level] = (...args) =>
      lines.push(args.map((a) => (a instanceof Error ? `${a.stack}` : String(a))).join(' '));
  }
  return {
    lines,
    restore() {
      for (const [level, fn] of Object.entries(saved)) console[level] = fn;
    },
  };
}

describe('store + read', () => {
  test('round-trips, and lists provider + last four + dates only', async () => {
    const out = await putKey(env, ana.id, 'anthropic', CANARY, { now: 1000 });
    assert.deepEqual(out, { provider: 'anthropic', last4: 'ZZ9Q', replaced: false });
    assert.equal(await decryptKey(env, ana.id, 'anthropic'), CANARY);
    assert.deepEqual(await listKeys(env, ana.id), [
      { provider: 'anthropic', last4: 'ZZ9Q', created_at: 1000, rotated_at: null },
    ]);
    assert.deepEqual(await listKeys(env, tereza.id), [], 'another account sees nothing');
  });

  test('no key: decryptKey answers null, not an error', async () => {
    assert.equal(await decryptKey(env, ana.id, 'anthropic'), null);
  });

  test('the row is not the plaintext — in any column, in base64, or in part', async () => {
    await putKey(env, ana.id, 'anthropic', CANARY);
    const [row] = rows();
    const dump = JSON.stringify(row);
    assert.ok(!dump.includes(CANARY), 'plaintext in a column');
    assert.ok(!dump.includes(btoa(CANARY)), 'base64 of the plaintext in a column');
    assert.ok(!dump.includes(CANARY.slice(8, 40)), 'a long slice of the plaintext in a column');
    assert.ok(!dump.includes('TESTCANARY'), 'the recognisable body in a column');
    assert.equal(row.last4, 'ZZ9Q');
    // The ciphertext carries the 16-byte GCM tag on top of the plaintext.
    assert.ok(atob(row.ciphertext).length >= CANARY.length + 16);
    assert.equal(row.kek_version, 1);
  });

  test('every write has its own data key and iv: the same key twice stores two different rows', async () => {
    await putKey(env, ana.id, 'anthropic', CANARY);
    await putKey(env, tereza.id, 'anthropic', CANARY);
    const [a, t] = rows();
    assert.notEqual(a.ciphertext, t.ciphertext);
    assert.notEqual(a.dek_wrapped, t.dek_wrapped);
    assert.notEqual(a.iv, t.iv);
    assert.notEqual(a.dek_iv, t.dek_iv);
  });

  test('replace: one row, created_at kept, rotated_at set, the new key opens, the old one is gone', async () => {
    await putKey(env, ana.id, 'anthropic', CANARY, { now: 1000 });
    const out = await putKey(env, ana.id, 'anthropic', CANARY2, { now: 5000 });
    assert.deepEqual(out, { provider: 'anthropic', last4: 'QQ7R', replaced: true });
    assert.equal(rows().length, 1);
    assert.equal(await decryptKey(env, ana.id, 'anthropic'), CANARY2);
    assert.deepEqual(await listKeys(env, ana.id), [
      { provider: 'anthropic', last4: 'QQ7R', created_at: 1000, rotated_at: 5000 },
    ]);
    assert.ok(!JSON.stringify(rows()).includes('TESTCANARY'));
  });

  test('providers are separate rows; the key is trimmed', async () => {
    await putKey(env, ana.id, 'anthropic', `  ${CANARY}\n`);
    await putKey(env, ana.id, 'openai', OPENAI_FAKE);
    await putKey(env, ana.id, 'gemini', GEMINI_FAKE);
    assert.equal(await decryptKey(env, ana.id, 'anthropic'), CANARY);
    assert.equal(await decryptKey(env, ana.id, 'openai'), OPENAI_FAKE);
    assert.equal(await decryptKey(env, ana.id, 'gemini'), GEMINI_FAKE);
    assert.deepEqual(
      (await listKeys(env, ana.id)).map((k) => k.provider),
      ['anthropic', 'gemini', 'openai']
    );
  });

  test('remove: the row goes, a second remove says there was none', async () => {
    await putKey(env, ana.id, 'anthropic', CANARY);
    assert.deepEqual(await removeKey(env, ana.id, 'anthropic'), {
      provider: 'anthropic',
      last4: 'ZZ9Q',
      removed: true,
    });
    assert.equal(rows().length, 0);
    assert.equal((await removeKey(env, ana.id, 'anthropic')).removed, false);
    assert.equal(await decryptKey(env, ana.id, 'anthropic'), null);
  });

  test('remove only touches the caller’s row', async () => {
    await putKey(env, ana.id, 'anthropic', CANARY);
    await putKey(env, tereza.id, 'anthropic', CANARY2);
    await removeKey(env, ana.id, 'anthropic');
    assert.equal(await decryptKey(env, tereza.id, 'anthropic'), CANARY2);
  });
});

describe('what binds a row to where it was written (AAD, S1 D-S5)', () => {
  test('a row moved to another account does not decrypt', async () => {
    await putKey(env, ana.id, 'anthropic', CANARY);
    sqlite.prepare('UPDATE ai_keys SET account_id = ? WHERE account_id = ?').run(tereza.id, ana.id);
    await assert.rejects(decryptKey(env, tereza.id, 'anthropic'), (e) => {
      assert.ok(e instanceof AiKeyError);
      assert.equal(e.code, 'unreadable');
      return true;
    });
  });

  test('a row moved to another provider does not decrypt', async () => {
    await putKey(env, ana.id, 'anthropic', CANARY);
    sqlite.prepare("UPDATE ai_keys SET provider = 'openai'").run();
    await assert.rejects(decryptKey(env, ana.id, 'openai'), { code: 'unreadable' });
  });

  test('a row relabelled with another kek_version does not decrypt, even when that KEK is the same bytes', async () => {
    await putKey(env, ana.id, 'anthropic', CANARY);
    sqlite.prepare('UPDATE ai_keys SET kek_version = 2').run();
    const env2 = { ...env, AI_KEYS_KEK_VERSION: '2', AI_KEYS_KEK: KEK };
    await assert.rejects(decryptKey(env2, ana.id, 'anthropic'), { code: 'unreadable' });
  });

  test('the data layer cannot be pasted into the wrap slot (the two layers have their own AAD)', async () => {
    await putKey(env, ana.id, 'anthropic', CANARY);
    sqlite.prepare('UPDATE ai_keys SET dek_wrapped = ciphertext, dek_iv = iv').run();
    await assert.rejects(decryptKey(env, ana.id, 'anthropic'), { code: 'unreadable' });
  });

  test('a flipped bit in the ciphertext is refused', async () => {
    await putKey(env, ana.id, 'anthropic', CANARY);
    const [row] = rows();
    const bytes = Uint8Array.from(atob(row.ciphertext), (c) => c.charCodeAt(0));
    bytes[0] ^= 1;
    sqlite.prepare('UPDATE ai_keys SET ciphertext = ?').run(btoa(String.fromCharCode(...bytes)));
    await assert.rejects(decryptKey(env, ana.id, 'anthropic'), { code: 'unreadable' });
  });

  test('another KEK does not open it', async () => {
    await putKey(env, ana.id, 'anthropic', CANARY);
    await assert.rejects(decryptKey({ ...env, AI_KEYS_KEK: kek(9) }, ana.id, 'anthropic'), {
      code: 'unreadable',
    });
  });
});

describe('the KEK is required — never a plaintext fallback', () => {
  for (const [name, patch] of [
    ['missing', { AI_KEYS_KEK: undefined }],
    ['empty', { AI_KEYS_KEK: '' }],
    ['not base64', { AI_KEYS_KEK: '%%%not base64%%%' }],
    ['the wrong length', { AI_KEYS_KEK: btoa('too short') }],
    ['a bad version', { AI_KEYS_KEK_VERSION: 'x' }],
  ]) {
    test(`${name}: putKey refuses and writes nothing`, async () => {
      const bare = { ...env, ...patch };
      assert.equal(await aiKeysAvailable(bare), false);
      await assert.rejects(putKey(bare, ana.id, 'anthropic', CANARY), (e) => {
        assert.equal(e.code, 'unavailable');
        assert.ok(!String(e.message).includes('TESTCANARY'));
        return true;
      });
      assert.equal(rows().length, 0);
      assert.ok(!JSON.stringify(sqlite.prepare('SELECT * FROM audit_log').all()).includes('TEST'));
    });
  }

  test('a row written under a version this Worker has no KEK for is refused, not guessed', async () => {
    await putKey(env, ana.id, 'anthropic', CANARY);
    sqlite.prepare('UPDATE ai_keys SET kek_version = 9').run();
    await assert.rejects(decryptKey(env, ana.id, 'anthropic'), { code: 'unavailable' });
  });

  test('routine rotation: a new version writes under itself, and the old row still opens while its KEK is kept', async () => {
    await putKey(env, ana.id, 'anthropic', CANARY);
    const rotated = { ...env, AI_KEYS_KEK: kek(8), AI_KEYS_KEK_VERSION: '2', AI_KEYS_KEK_V1: KEK };
    assert.equal(await decryptKey(rotated, ana.id, 'anthropic'), CANARY);
    await putKey(rotated, tereza.id, 'anthropic', CANARY2);
    const t = sqlite.prepare('SELECT kek_version FROM ai_keys WHERE account_id = ?').get(tereza.id);
    assert.equal(t.kek_version, 2);
    assert.equal(await decryptKey(rotated, tereza.id, 'anthropic'), CANARY2);
    // Without the kept old KEK, the v1 row is refused rather than guessed.
    await assert.rejects(
      decryptKey({ ...rotated, AI_KEYS_KEK_V1: undefined }, ana.id, 'anthropic'),
      { code: 'unavailable' }
    );
  });
});

describe('shape only — no live call', () => {
  test('refuses what cannot be that provider’s key, with a sentence that does not echo it', async () => {
    const bad = [
      ['anthropic', 'sk-ant-short'],
      ['anthropic', 'sk-proj-TESTFAKE0123456789abcdefghijklmnopqrstuvwxyz-AB12'], // an OpenAI-shaped key
      ['anthropic', `${CANARY} extra`],
      ['anthropic', `sk-ant-api03-TEST CANARY0123456789abcdefghijklmnopqrstuvwxyz`],
      ['openai', CANARY], // an Anthropic key in the OpenAI slot
      ['openai', 'sk-short'],
      ['gemini', 'AIzaTOOSHORT'],
      ['gemini', OPENAI_FAKE],
      ['anthropic', ''],
    ];
    for (const [provider, key] of bad) {
      await assert.rejects(putKey(env, ana.id, provider, key), (e) => {
        assert.equal(e.code, 'shape', `${provider}: ${key}`);
        assert.ok(!e.message.includes(key.trim()) || key.trim() === '');
        assert.ok(!/TEST|sk-/.test(e.message));
        return true;
      });
    }
    assert.equal(rows().length, 0);
  });

  test('an unknown provider is refused', async () => {
    await assert.rejects(putKey(env, ana.id, 'mistral', CANARY), { code: 'provider' });
    await assert.rejects(removeKey(env, ana.id, 'mistral'), { code: 'provider' });
    await assert.rejects(decryptKey(env, ana.id, 'mistral'), { code: 'provider' });
    assert.equal(keyShapeError('mistral', CANARY) !== null, true);
  });

  test('putKey never touches the network', async () => {
    const real = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      throw new Error('no network in this test');
    };
    try {
      await putKey(env, ana.id, 'anthropic', CANARY);
      await removeKey(env, ana.id, 'anthropic');
    } finally {
      globalThis.fetch = real;
    }
    assert.equal(calls, 0);
  });
});

describe('the key never leaves the row', () => {
  let cap;
  beforeEach(() => {
    cap = captureConsole();
  });
  afterEach(() => cap.restore());

  test('canary: console, audit rows, thrown errors and the listing carry no part of the key', async () => {
    const thrown = [];
    const trap = async (fn) => {
      try {
        await fn();
      } catch (e) {
        thrown.push(`${e?.name} ${e?.message} ${e?.stack}`);
      }
    };
    await putKey(env, ana.id, 'anthropic', CANARY, { actor: 'customer:ana@example.com' });
    await putKey(env, ana.id, 'anthropic', CANARY2, { actor: 'customer:ana@example.com' });
    await trap(() => putKey(env, ana.id, 'anthropic', `${CANARY} extra`)); // shape refusal
    await trap(() => putKey({ ...env, AI_KEYS_KEK: undefined }, ana.id, 'anthropic', CANARY)); // KEK refusal
    await trap(() => putKey(env, ana.id, 'mistral', CANARY));
    sqlite.prepare('UPDATE ai_keys SET account_id = ?').run(tereza.id);
    await trap(() => decryptKey(env, tereza.id, 'anthropic')); // AAD refusal
    sqlite.prepare('UPDATE ai_keys SET account_id = ?').run(ana.id);
    await removeKey(env, ana.id, 'anthropic', { actor: 'customer:ana@example.com' });

    const everything = [
      cap.lines.join('\n'),
      JSON.stringify(sqlite.prepare('SELECT * FROM audit_log').all()),
      thrown.join('\n'),
      JSON.stringify(await listKeys(env, ana.id)),
      keyChangedEmail({
        provider: 'anthropic',
        last4: 'QQ7R',
        action: 'replaced',
        at: 5000,
        settingsUrl: 'https://cloud.test/account/ai-keys',
      }).text,
    ].join('\n');
    for (const canary of [CANARY, CANARY2]) {
      assert.ok(!everything.includes(canary), 'a whole key leaked');
      assert.ok(!everything.includes(canary.slice(0, -4)), 'all but the last four leaked');
    }
    assert.ok(!everything.includes('TESTCANARY'), 'the recognisable body leaked');
    assert.ok(thrown.length === 4, `expected 4 refusals, got ${thrown.length}`);
  });

  test('audit rows carry provider + last four, the actor, and nothing else', async () => {
    await putKey(env, ana.id, 'anthropic', CANARY, { now: 10, actor: 'customer:ana@example.com' });
    await putKey(env, ana.id, 'anthropic', CANARY2, { now: 20, actor: 'customer:ana@example.com' });
    await removeKey(env, ana.id, 'anthropic', { now: 30, actor: 'customer:ana@example.com' });
    const log = sqlite
      .prepare(
        "SELECT account_id, actor, action, reason, detail FROM audit_log WHERE action LIKE 'ai-key.%' ORDER BY at"
      )
      .all();
    assert.deepEqual(
      log.map((r) => [r.action, r.account_id, r.actor, r.reason, JSON.parse(r.detail)]),
      [
        [
          'ai-key.added',
          ana.id,
          'customer:ana@example.com',
          null,
          { provider: 'anthropic', last4: 'ZZ9Q' },
        ],
        [
          'ai-key.replaced',
          ana.id,
          'customer:ana@example.com',
          null,
          { provider: 'anthropic', last4: 'QQ7R' },
        ],
        [
          'ai-key.removed',
          ana.id,
          'customer:ana@example.com',
          null,
          { provider: 'anthropic', last4: 'QQ7R' },
        ],
      ]
    );
  });
});

describe('re-auth window (S1 D-S6)', () => {
  const session = (id, accountId, createdAt, revokedAt = null) =>
    sqlite
      .prepare(
        'INSERT INTO sessions (id, account_id, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run(id, accountId, createdAt, createdAt + 86_400_000, revokedAt);

  test('a sign-in inside the window counts; older, revoked, someone else’s or missing does not', async () => {
    const now = 10_000_000;
    session('fresh', ana.id, now - 60_000);
    session('edge', ana.id, now - REAUTH_WINDOW_MS);
    session('stale', ana.id, now - REAUTH_WINDOW_MS - 1);
    session('revoked', ana.id, now - 1000, now - 500);
    session('future', ana.id, now + 60_000);
    assert.equal(await recentSignIn(env, ana.id, 'fresh', { now }), true);
    assert.equal(await recentSignIn(env, ana.id, 'edge', { now }), true);
    assert.equal(await recentSignIn(env, ana.id, 'stale', { now }), false);
    assert.equal(await recentSignIn(env, ana.id, 'revoked', { now }), false);
    assert.equal(await recentSignIn(env, ana.id, 'future', { now }), false);
    assert.equal(await recentSignIn(env, tereza.id, 'fresh', { now }), false, 'not her session');
    assert.equal(await recentSignIn(env, ana.id, 'nope', { now }), false);
    assert.equal(await recentSignIn(env, ana.id, null, { now }), false);
  });
});

describe('the change e-mail', () => {
  test('says what changed with provider + last four, and links to the page', () => {
    const mail = keyChangedEmail({
      provider: 'anthropic',
      last4: 'ZZ9Q',
      action: 'added',
      at: Date.UTC(2026, 11, 1, 14, 5),
      settingsUrl: 'https://cloud.test/account/ai-keys',
    });
    assert.match(mail.subject, /Anthropic key was added to your Maude account/);
    assert.match(mail.text, /ending …ZZ9Q/);
    assert.match(mail.text, /2026-12-01 14:05 UTC/);
    assert.match(mail.text, /https:\/\/cloud\.test\/account\/ai-keys/);
    assert.match(mail.text, /not you/);
  });

  test('without a mail provider configured it is a quiet no-op, not an error', async () => {
    const out = await notifyKeyChange(env, {
      to: 'ana@example.com',
      provider: 'anthropic',
      last4: 'ZZ9Q',
      action: 'added',
      origin: 'https://cloud.test',
    });
    assert.equal(out.ok, false);
  });
});

describe('the migration', () => {
  test('ai_keys has the encrypted columns and no column that could hold a key in the clear', () => {
    const cols = sqlite
      .prepare("SELECT name FROM pragma_table_info('ai_keys')")
      .all()
      .map((c) => c.name);
    assert.deepEqual(
      cols.sort(),
      [
        'account_id',
        'ciphertext',
        'created_at',
        'dek_iv',
        'dek_wrapped',
        'iv',
        'kek_version',
        'last4',
        'provider',
        'rotated_at',
      ].sort()
    );
    assert.throws(
      () =>
        sqlite
          .prepare(
            "INSERT INTO ai_keys (account_id, provider, ciphertext, iv, dek_wrapped, dek_iv, kek_version, last4, created_at) VALUES (?, 'mistral', 'a', 'b', 'c', 'd', 1, 'zzzz', 1)"
          )
          .run(ana.id),
      /CHECK/i
    );
  });

  test('deleting the account row takes its keys with it (belt and braces)', async () => {
    await putKey(env, ana.id, 'anthropic', CANARY);
    sqlite.prepare('DELETE FROM accounts WHERE id = ?').run(ana.id);
    assert.equal(rows().length, 0);
  });
});
