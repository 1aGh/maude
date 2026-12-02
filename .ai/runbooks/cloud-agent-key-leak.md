# Runbook: an AI key may have leaked (Maude Cloud agent, BYOK)

Scope: the keys people store under Account > AI keys (`ai_keys` in the control-plane D1, `apps/cloud/ai-keys.mjs`), the handout that gives them to the agent Worker (`apps/cloud/ai-key-handout.mjs`), and the secrets around both. Design: DDR-253 section 4, plan `feature-cloud-cell-agent-byok.md` Decision 3, S1 review items D-S4, D-S5, D-S13, D-N6. Status: written at Task R1, walked once on the throwaway Cloudflare app at Task S2 (not yet walked).

All commands run from `apps/cloud/` with a Cloudflare login that can edit the `maude-cloud` Worker. D1 database name: `maude-cloud-control-plane`.

## Know first

- **Deleting a row does not undo a leak.** The key still works at the provider until the person revokes it there. Every path below ends with "ask them to revoke at the provider".
- **Three switches, from fastest to narrowest:**
  - `AGENT_KILL` on the `maude-agent` Worker: checked on every request the sidecar makes, so live sessions end at their next request.
  - `AI_AGENT_KILL` on the `maude-cloud` Worker: stops new tickets and `redeem` at once, and live sessions at their next request after the 60 s status cache (`statusTtlSec`).
  - Per account: the operator switch (Operator > Agent usage > the account's switch, `POST /operator/agents/<account id>/switch`, table `agent_account_flags`) makes `keyStatus` answer `disabled`; deleting or replacing the key row makes it answer `removed`. Both reach live sessions on the same 60 s status cache.
- A role removed from a project stops that project's sessions the same way.
- The audit trail: `ai-key.added|replaced|removed` (provider + last4), `ai-session.ticket`, `ai-key.handout`, `ai-key.handout-refused`. None carries a key.

## A. One person's key leaked, or an account is suspected

0. **Switch the account off** in Operator > Agent usage (keeps the key row for scoping; reversible). Then:
1. **Stop their sessions for good.** Delete the key row (this is what the Account page's Remove does, plus the audit row and e-mail):
   `wrangler d1 execute maude-cloud-control-plane --remote --command "DELETE FROM ai_keys WHERE account_id = '<id>'"`
   Their live sessions end at the next status check (60 s at most). A direct delete leaves no audit row, so write the time and reason in the RCA. If they can still sign in, also ask them to sign out everywhere.
2. **Ask them to revoke the key at the provider console** (Anthropic, OpenAI, Google), naming the last four. The `ai-key.added|replaced` rows from step 3 carry the provider and last four.
3. **Scope it.** The window is from the first suspicious `ai-session.ticket` to step 1:
   `wrangler d1 execute maude-cloud-control-plane --remote --command "SELECT at, actor, action, project_id, detail FROM audit_log WHERE account_id = '<id>' AND action LIKE 'ai-%' ORDER BY at DESC LIMIT 200"`
   An `ai-key.added` or `ai-key.replaced` the person did not make is key substitution (S1 D-S6): treat the account as taken over, not just the key.
4. **If the cause is not obvious, throw the global kill switch (section B) while you look.**

## B. Global kill switch (cause unknown, or any suspicion of a platform-side leak)

1. From `apps/agent/`: `wrangler secret put AGENT_KILL` and enter `1` (stops live sessions at their next request).
2. From `apps/cloud/`: `wrangler secret put AI_AGENT_KILL` and enter `1` (stops new tickets and `redeem`). A secret applies to the running Worker at once; no build needed.
3. Confirm: a session start returns 503, `redeem` answers `killed`, live sessions end with reason `killed`. Check the agent Worker's refusal log.
4. When resolved: `wrangler secret delete AGENT_KILL` and `wrangler secret delete AI_AGENT_KILL`. Sessions restart on demand; nothing resumes by itself.

## C. KEK compromise (`AI_KEYS_KEK` seen by someone it should not have been)

**Treat every stored key as leaked.** The KEK plus any D1 export or Time Travel copy opens every row; re-wrapping afterwards protects nothing (DDR-253 section 4).

1. Throw the kill switch (section B).
2. **List who to tell, before deleting:**
   `wrangler d1 execute maude-cloud-control-plane --remote --command "SELECT a.email, k.provider, k.last4 FROM ai_keys k JOIN accounts a ON a.id = k.account_id"`
3. **Mint a new KEK and make the old one useless:** `wrangler secret put AI_KEYS_KEK` (base64 of 32 random bytes, e.g. `openssl rand -base64 32`), `wrangler secret put AI_KEYS_KEK_VERSION` (old value + 1).
4. **Delete every row:** `wrangler d1 execute maude-cloud-control-plane --remote --command "DELETE FROM ai_keys"`. Also delete spent ticket rows: `DELETE FROM ai_session_tickets`.
5. **Tell every person in the list** to revoke the key at their provider (there is no bulk-mail command; use the list from step 2 and send by hand). Say what happened in one plain paragraph.
6. Consider old D1 exports and Time Travel bookmarks as leaked too; note their dates in the RCA.
7. Lift the kill switch only after step 5 is done, then people re-enter keys.

## D. Routine KEK rotation (no compromise)

Not scripted yet: a re-wrap script (decrypt each DEK under the old KEK, wrap under the new, write `kek_version`) does not exist; it is owed before the first rotation and belongs to Task S2. Until then, rotation without a compromise is not offered; if one is needed, use section C. The secrets involved: `AI_KEYS_KEK` (current), `AI_KEYS_KEK_VERSION`, and `AI_KEYS_KEK_V<old>` kept only while rows are still on the old version. A row whose version has no KEK is refused, never read in the clear.

## E. The deploy token is part of the custody boundary (D-N6)

`CLOUDFLARE_API_TOKEN` in the private repo `1aGh/maude-deploy` can deploy a control-plane Worker that reads `AI_KEYS_KEK`, and can deploy any Worker that binds `AiKeyHandout`. Whoever holds it can read every key. Keep it scoped to the Workers it deploys.

If it is suspected:
1. Roll the token in the Cloudflare dashboard (API Tokens > Roll), then update it: `gh secret set CLOUDFLARE_API_TOKEN --env <environment> -R 1aGh/maude-deploy`.
2. List recent deployments: `wrangler deployments list --name maude-cloud`, and the same for the agent Worker. Any version nobody shipped means section C.
3. List which Workers bind the handout (Cloudflare dashboard > Workers > each Worker > Bindings). Only `apps/agent` may.

## F. Close

Record the RCA in kgai (`/flow:record-ddr` or a review node), rerun the egress-gate red/green matrix (plan Task 2.2a), add what this exercise taught to this file, and re-enable per account.
