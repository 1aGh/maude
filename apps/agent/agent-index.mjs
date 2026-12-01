// Which provider's container class owns a session (plan feature-cloud-cell-agent-byok, Task 2.2).
//
// The relay's later calls (`/sessions/:id/token|stop|acp|health`) name a session, not a provider, and
// there is one Durable Object namespace per provider image. This tiny object, keyed by the same
// `project:sessionId`, remembers the answer and answers "this session id was already started" the
// second time it is claimed, so one id can never start in two providers' classes.
//
// It is NOT a container class, so asking it creates no library alarm loop and no container state
// (probing the three namespaces instead would have left an empty container object behind in the
// two wrong ones on every call). It holds one string and deletes itself after SESSION_TTL_MS, a
// little over the longest a session may live.
//
// A FACTORY over `DurableObject`, like the session classes, so the tests need no workerd.

import { PROVIDERS } from './session-config.mjs';

/** Longer than MAX_LIFETIME_MS (4 h), so an entry outlives its session and then goes. */
export const INDEX_TTL_MS = 6 * 60 * 60 * 1000;

export function createIndexClass(DurableObject) {
  return class AgentIndex extends DurableObject {
    /** First claim wins. `{ ok:true }`, or `{ ok:false, reason:'session-exists' }`. */
    async claim(provider) {
      if (typeof provider !== 'string' || !Object.hasOwn(PROVIDERS, provider)) {
        return { ok: false, reason: 'bad-request' };
      }
      if ((await this.ctx.storage.get('provider')) !== undefined) {
        return { ok: false, reason: 'session-exists' };
      }
      await this.ctx.storage.put('provider', provider);
      await this.ctx.storage.setAlarm(Date.now() + INDEX_TTL_MS);
      return { ok: true };
    }

    /** The provider that claimed this session id, or `null`. */
    async provider() {
      return (await this.ctx.storage.get('provider')) ?? null;
    }

    async alarm() {
      await this.ctx.storage.deleteAll();
    }
  };
}
