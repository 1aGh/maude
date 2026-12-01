// The person's own AI provider keys — feature-cloud-cell-agent-byok, Task 1.1
// (DDR-253 §4 "Key custody"; S1 findings D-S5, D-S6).
//
// WHAT THIS IS. A key belongs to the ACCOUNT (never a project), is typed only
// on this control-plane origin (Account › AI keys), and is stored encrypted in
// D1. Nothing in this file reaches the network: validation is shape only
// (prefix + length) — a live call to the provider would make this Worker a
// key-validity oracle for whoever can POST here, and would put the key on a
// request line we do not control.
//
// ENVELOPE. Per row: a fresh random data key (DEK, AES-256-GCM) encrypts the
// key; the DEK is itself AES-GCM-wrapped by the KEK, a Worker SECRET of the
// control plane only (`AI_KEYS_KEK`, base64 of 32 random bytes — set with
// `wrangler secret put`; the cells Worker and every container never hold it).
//
//   AAD (D-S5). Both layers bind  account ‖ provider ‖ kek_version  as
//   additional authenticated data, with a distinct label per layer. Without
//   it a D1 write bug or a migration could move one account's ciphertext and
//   wrapped DEK into another account's row and it would decrypt cleanly; with
//   it the row only opens under the account, provider and KEK version it was
//   written for, and the data layer cannot be pasted into the wrap slot.
//
//   A MISSING OR MALFORMED KEK IS A REFUSAL, never a plaintext fallback. So
//   is a row whose `kek_version` this Worker has no KEK for.
//
// KEK RUNBOOK (one sentence each, the full text belongs in DDR-253 §4):
//   - Routine rotation: set the new secret as `AI_KEYS_KEK` with
//     `AI_KEYS_KEK_VERSION` bumped, keep the old one as `AI_KEYS_KEK_V<old>`,
//     re-wrap every row (decrypt the DEK with the old KEK, wrap under the new,
//     write `kek_version`), then drop the old secret.
//   - A KEK COMPROMISE IS NOT A ROTATION. KEK + a D1 export (or Time Travel)
//     exposes every stored key, and re-wrapping afterwards protects nothing:
//     tell every person to delete the key at their provider, then delete the
//     rows. Re-wrapping is for routine rotation only.
//
// NEVER in a log, an error, an audit row or a response: the key. Errors here
// are `AiKeyError` with a fixed message per code; nothing derived from the key
// (not even the failing byte count) goes into one. `last4` is the only part of
// a key that is ever stored in the clear, and it is what audit rows carry.
//
// Worker-safe: WebCrypto + btoa/atob only (worker-node-imports.test.mjs).

import { audit } from './db.mjs';
import { emailConfigured, sendEmail } from './email.mjs';

/** The providers a key can be stored for. Phase 1 uses `anthropic` only. */
export const PROVIDERS = Object.freeze(['anthropic', 'openai', 'gemini']);

/** What a person sees in a sentence. */
export const PROVIDER_LABEL = Object.freeze({
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  gemini: 'Gemini',
});

/** How recent a sign-in must be to add or replace a key (D-S6). */
export const REAUTH_WINDOW_MS = 10 * 60_000;

// Shape only. Prefix + length + charset, no checksum, no call. A pasted key
// that passes can still be wrong; the provider says so at first use.
const SHAPES = {
  anthropic: /^sk-ant-[A-Za-z0-9_-]{32,400}$/,
  // OpenAI keys start `sk-` (legacy) or `sk-proj-` / `sk-svcacct-`; an
  // Anthropic key also starts `sk-`, so it is excluded explicitly rather than
  // letting it sit in the wrong slot.
  openai: /^(?!sk-ant-)sk-[A-Za-z0-9_-]{32,400}$/,
  gemini: /^AIza[A-Za-z0-9_-]{35}$/,
};

/** A refusal. `code` is for callers, `message` is fixed and safe to show. */
export class AiKeyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AiKeyError';
    this.code = code;
  }
}

const REFUSALS = {
  unavailable: 'AI keys are not available right now.',
  provider: 'That provider is not supported.',
  unreadable: 'That key could not be read.',
};

const fail = (code, message = REFUSALS[code]) => new AiKeyError(code, message);

// ----------------------------------------------------------------- encoding

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function unb64(text) {
  const s = atob(String(text));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

// ------------------------------------------------------------------- the KEK

function currentKekVersion(env) {
  const n = Number(env?.AI_KEYS_KEK_VERSION ?? 1);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

/**
 * The KEK for one version, imported non-extractable. The current version's is
 * `AI_KEYS_KEK`; an older one is `AI_KEYS_KEK_V<n>` and exists only while a
 * routine rotation is in flight. Anything else — absent, not base64, not 32
 * bytes — is a refusal.
 */
async function kekFor(env, version) {
  const current = currentKekVersion(env);
  if (current === null || !Number.isInteger(version)) throw fail('unavailable');
  const raw = version === current ? env.AI_KEYS_KEK : env?.[`AI_KEYS_KEK_V${version}`];
  if (typeof raw !== 'string' || !raw) throw fail('unavailable');
  let bytes;
  try {
    bytes = unb64(raw.trim());
  } catch {
    throw fail('unavailable');
  }
  if (bytes.length !== 32) throw fail('unavailable');
  return crypto.subtle.importKey('raw', bytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/** Is a KEK configured at all? The page uses it to say so instead of failing a POST. */
export async function aiKeysAvailable(env) {
  try {
    await kekFor(env, currentKekVersion(env));
    return true;
  } catch {
    return false;
  }
}

/** AAD: layer ‖ account ‖ provider ‖ kek_version. The layer keeps the two uses apart. */
const aad = (layer, accountId, provider, version) =>
  enc.encode(`maude-ai-key/v1/${layer}|${accountId}|${provider}|${version}`);

// ---------------------------------------------------------------- the shapes

/** `null` when the key has a plausible shape for the provider, else a fixed sentence. */
export function keyShapeError(provider, key) {
  if (!PROVIDERS.includes(provider)) return REFUSALS.provider;
  if (typeof key !== 'string' || !SHAPES[provider].test(key)) {
    const label = PROVIDER_LABEL[provider];
    return `That does not look like ${provider === 'gemini' ? 'a' : 'an'} ${label} API key. Copy the whole key from your ${label} account.`;
  }
  return null;
}

// -------------------------------------------------------------------- reads

/** Provider + last four + dates. Never a column that holds key material. */
export async function listKeys(env, accountId) {
  const rows = await env.DB.prepare(
    'SELECT provider, last4, created_at, rotated_at FROM ai_keys WHERE account_id = ? ORDER BY provider'
  )
    .bind(accountId)
    .all();
  return (rows?.results ?? []).map((r) => ({
    provider: r.provider,
    last4: r.last4,
    created_at: r.created_at,
    rotated_at: r.rotated_at ?? null,
  }));
}

// ------------------------------------------------------------------- writes

/**
 * Store (or replace) the account's key for one provider.
 *
 * Throws `AiKeyError` — `unavailable` (no KEK; nothing was written), `provider`
 * or `shape` (the sentence is fixed and does not contain the key).
 *
 * @param {object} env  `{ DB, AI_KEYS_KEK, AI_KEYS_KEK_VERSION? }`
 * @param {string} accountId
 * @param {string} provider
 * @param {string} rawKey  trimmed here; whitespace inside the key is a shape error
 * @param {{ now?: number, actor?: string }} [opts]
 * @returns {Promise<{ provider: string, last4: string, replaced: boolean }>}
 */
export async function putKey(env, accountId, provider, rawKey, { now = Date.now(), actor } = {}) {
  if (!PROVIDERS.includes(provider)) throw fail('provider');
  const version = currentKekVersion(env);
  const kek = await kekFor(env, version); // refusal before anything is read or written
  const key = String(rawKey ?? '').trim();
  const bad = keyShapeError(provider, key);
  if (bad) throw fail('shape', bad);

  const dek = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, [
    'encrypt',
    'decrypt',
  ]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const dekIv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad('data', accountId, provider, version) },
      dek,
      enc.encode(key)
    )
  );
  const dekWrapped = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: dekIv, additionalData: aad('dek', accountId, provider, version) },
      kek,
      await crypto.subtle.exportKey('raw', dek)
    )
  );

  const last4 = key.slice(-4);
  const prior = await env.DB.prepare(
    'SELECT 1 AS x FROM ai_keys WHERE account_id = ? AND provider = ?'
  )
    .bind(accountId, provider)
    .first();
  await env.DB.prepare(
    `INSERT INTO ai_keys (account_id, provider, ciphertext, iv, dek_wrapped, dek_iv, kek_version, last4, created_at, rotated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
     ON CONFLICT (account_id, provider) DO UPDATE SET
       ciphertext = excluded.ciphertext, iv = excluded.iv, dek_wrapped = excluded.dek_wrapped,
       dek_iv = excluded.dek_iv, kek_version = excluded.kek_version, last4 = excluded.last4,
       rotated_at = excluded.created_at`
  )
    .bind(
      accountId,
      provider,
      b64(ciphertext),
      b64(iv),
      b64(dekWrapped),
      b64(dekIv),
      version,
      last4,
      now
    )
    .run();

  const replaced = Boolean(prior);
  await audit(
    env.DB,
    {
      accountId,
      actor: actor ?? `customer:${accountId}`,
      action: replaced ? 'ai-key.replaced' : 'ai-key.added',
      detail: JSON.stringify({ provider, last4 }),
    },
    { now }
  );
  return { provider, last4, replaced };
}

/** Delete the account's key for one provider. `removed: false` when there was none. */
export async function removeKey(env, accountId, provider, { now = Date.now(), actor } = {}) {
  if (!PROVIDERS.includes(provider)) throw fail('provider');
  const row = await env.DB.prepare(
    'SELECT last4 FROM ai_keys WHERE account_id = ? AND provider = ?'
  )
    .bind(accountId, provider)
    .first();
  if (!row) return { provider, last4: null, removed: false };
  await env.DB.prepare('DELETE FROM ai_keys WHERE account_id = ? AND provider = ?')
    .bind(accountId, provider)
    .run();
  await audit(
    env.DB,
    {
      accountId,
      actor: actor ?? `customer:${accountId}`,
      action: 'ai-key.removed',
      detail: JSON.stringify({ provider, last4: row.last4 }),
    },
    { now }
  );
  return { provider, last4: row.last4, removed: true };
}

/**
 * A short, non-secret fingerprint of WHICH write produced a row. Every `putKey`
 * draws a fresh random IV and DEK IV, so a replaced key (even with the same
 * text, even in the same millisecond) always changes it, and a removed-then-
 * re-added one too. It reveals nothing about the key: both IVs are public
 * nonces. The handout gives it to the egress gate, which asks `keyStatus`
 * about it every minute (S1 D-S4: a replaced or removed key stops sessions).
 */
async function versionOf(row) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(`${row.iv}.${row.dek_iv}`));
  return [...new Uint8Array(digest)]
    .slice(0, 8)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** The version + last four of the account's key for one provider, or `null`. */
export async function keyVersionFor(env, accountId, provider) {
  if (!PROVIDERS.includes(provider)) throw fail('provider');
  const row = await env.DB.prepare(
    'SELECT iv, dek_iv, last4 FROM ai_keys WHERE account_id = ? AND provider = ?'
  )
    .bind(accountId, provider)
    .first();
  return row ? { keyVersion: await versionOf(row), last4: row.last4 } : null;
}

/** The plaintext key alone: `decryptKeyVersioned` without the metadata. */
export async function decryptKey(env, accountId, provider) {
  const out = await decryptKeyVersioned(env, accountId, provider);
  return out ? out.key : null;
}

/**
 * INTERNAL — for Task 1.3's service-binding handout, which checks membership,
 * audits and rate-limits BEFORE calling this. Deliberately not wired to any
 * route, and not exported through any page. Returns `{ key, keyVersion, last4 }`
 * (the version is of the SAME row that was decrypted), or `null` when the
 * account has none; throws `AiKeyError` (`unavailable`, `unreadable`)
 * otherwise. The caller must not log what this returns.
 */
export async function decryptKeyVersioned(env, accountId, provider) {
  if (!PROVIDERS.includes(provider)) throw fail('provider');
  const row = await env.DB.prepare(
    'SELECT ciphertext, iv, dek_wrapped, dek_iv, kek_version, last4 FROM ai_keys WHERE account_id = ? AND provider = ?'
  )
    .bind(accountId, provider)
    .first();
  if (!row) return null;
  const version = Number(row.kek_version);
  const kek = await kekFor(env, version);
  try {
    const rawDek = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: unb64(row.dek_iv),
        additionalData: aad('dek', accountId, provider, version),
      },
      kek,
      unb64(row.dek_wrapped)
    );
    const dek = await crypto.subtle.importKey('raw', rawDek, { name: 'AES-GCM' }, false, [
      'decrypt',
    ]);
    const plain = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: unb64(row.iv),
        additionalData: aad('data', accountId, provider, version),
      },
      dek,
      unb64(row.ciphertext)
    );
    return { key: dec.decode(plain), keyVersion: await versionOf(row), last4: row.last4 };
  } catch {
    // A tag mismatch (wrong account, provider or KEK; a flipped bit) and a
    // corrupt column read the same: one fixed sentence, no cause chained.
    throw fail('unreadable');
  }
}

// ------------------------------------------------------------------- re-auth

/**
 * Was this browser sign-in made within the window? Reads the session row's
 * `created_at`; a new sign-in (password or Google) always mints a new session,
 * so "sign in again" is how a person gets back inside the window (D-S6).
 *
 * @param {object} env
 * @param {string} accountId
 * @param {string|null} sessionTokenHash  SHA-256 hex of the session cookie value
 */
export async function recentSignIn(
  env,
  accountId,
  sessionTokenHash,
  { now = Date.now(), windowMs = REAUTH_WINDOW_MS } = {}
) {
  if (!sessionTokenHash) return false;
  const row = await env.DB.prepare(
    'SELECT created_at FROM sessions WHERE id = ? AND account_id = ? AND revoked_at IS NULL'
  )
    .bind(sessionTokenHash, accountId)
    .first();
  return Boolean(row) && now - Number(row.created_at) <= windowMs && Number(row.created_at) <= now;
}

// --------------------------------------------------------------------- e-mail

const ACTION_WORD = { added: 'added to', replaced: 'replaced on', removed: 'removed from' };

/** The notice for every key change (D-S6): provider + last four, never the key. */
export function keyChangedEmail({ provider, last4, action, at, settingsUrl }) {
  const label = PROVIDER_LABEL[provider] ?? 'AI';
  const when = new Date(at).toISOString().replace('T', ' ').slice(0, 16);
  return {
    subject: `Your ${label} key was ${ACTION_WORD[action] ?? 'changed on'} your Maude account`,
    text: [
      `The ${label} API key ending …${last4} was ${ACTION_WORD[action] ?? 'changed on'} your Maude account on ${when} UTC.`,
      '',
      'If that was you, nothing more to do.',
      '',
      'If it was not you, remove the key here and change your password:',
      '',
      `  ${settingsUrl}`,
      '',
      `Also delete the key in your ${label} account if it was yours.`,
    ].join('\n'),
  };
}

/** Send it. Never throws; a missing mail configuration is a silent no-op. */
export async function notifyKeyChange(
  env,
  { to, provider, last4, action, origin, now = Date.now() }
) {
  if (!to || !emailConfigured(env)) return { ok: false, error: 'email is not configured' };
  const mail = keyChangedEmail({
    provider,
    last4,
    action,
    at: now,
    settingsUrl: `${origin}/account/ai-keys`,
  });
  return sendEmail(env, { to, ...mail });
}
