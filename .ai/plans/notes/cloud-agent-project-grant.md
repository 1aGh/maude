# Cloud AI: the per-project grant (spike note, rev 2, 2026-12-03)

Plan `feature-cloud-cell-agent-byok` · DDR-253 · relay contract `cloud-agent-relay-contract.md` · reviews:
S1/S2 `.ai/logs/security-reviews/2026-12-0{1,2}-s*-cloud-cell-agent*`, **G-D1** `2026-12-03-g-d1-project-grant-{defender,attacker}.md`.
Design note only. Nothing in it is built. Rev 1 was `d1e8acda1`; §11 maps every G-D1 finding to where rev 2 answers it.

## 0. The decision in four lines

1. **Consent, once per project.** The person clicks once on the control plane ("Turn on AI in <project>?") and the plane
   stores a grant row in its own D1. A grant is not a bearer string. On its own it starts nothing.
2. **Proof, on every Send.** The panel makes a credentialed `fetch` to the plane. The browser authenticates it with the
   plane's own `__Host-` session cookie, and the plane accepts it only from that project's own cell main origin. The answer
   is a 60 s single-use **start proof** bound to account + project + provider + a plane-minted session id. The same call
   returns the key-status word.
3. **The ticket stays server-side.** The cells Worker turns proof + subject into today's single-use ticket through
   `AiGrantDoor.ticketFor`, which is bound to the cells Worker only. That call refuses unless the proof's account **is** the
   subject. `AiKeyHandout.redeem` is still the one place the key leaves the plane.
4. **Spend is bounded by D1, not by the honest relay.** At redeem: one open session per account + project (a new start replaces
   the old one), at most 2 open sessions per account, a daily budget per grant, and a lower per-session token ceiling. Account ›
   AI keys lists every live session, each with an **End** button.

**Is this as safe as today?**
- **The key:** yes, slightly safer. The ticket no longer passes through the browser, the URL fragment or the cell container.
- **Authority:** no, but the gap is narrow and named. Today a start needs a click on a plane page that the cell cannot script.
  With rev 2, a start needs a live plane cookie in the person's own browser, sent from the person's open tab of that project.
  Code that controls the project's **main origin** can start sessions as the person while that tab is open, with no Send:
  - a compromised hub,
  - a compromised studio child (it serves the shell through the hub proxy),
  - an XSS on the main origin.

  Today that same code needs one more plane click. Nothing else can start a session as the person: not the build worker, not a
  stolen control token, not SSRF, not a co-member's canvas, not a hybrid local account. Details in §3.
- If the owner will not accept this residual, option B (§13) is security-identical to today and costs 2 clicks per session.

## 1. Flows

**1.1 Turn on (once per project).** Panel state `allow` → **Turn on AI** opens the plane `GET /agent/allow?project=<id>&return=<cell
origin>` as a top-level navigation (it replaces today's `/agent/start` page, `agent-start-page.mjs:71`; `/agent/start` redirects
there with a 303). The form `POST /agent/allow` keeps every A-S5 gate:
- `topLevelPostGate` (`ai-key-handout.mjs:495`), the form content type (`:502-506`), `postAllowed` CSRF (`:513`) and
  `agentReturnOrigin` (`:84`);
- **plus** `recentSignIn` (`ai-keys.mjs:57,378`), because this is standing consent (G-D1 D-S6).

It then re-checks Can edit (`canEditProject`, `:182`), the canvas-only audience (`agent-audience.mjs`) and the key, and writes
the grant with `providers` = the providers that have a saved key right now (attacker N3). It audits `ai-grant.create` and sends the
person the **grant e-mail** (its own template, not the key-change one), then returns 303 → `<cell origin>/#ai-on`. That hash is a
hint only; nothing secret crosses the redirect. The page shows the project's name, its id and its owner (attacker N4), and lists
"your keys it may use".

**1.2 Send (every session start, zero clicks).**
1. The panel calls `POST https://cloud.maude.sh/agent/proof {project, provider}` with `credentials:'include'` and
   `content-type: application/json` (so the browser sends a preflight).
2. The plane refuses before reading anything unless all of these hold:
   - `Origin` is exactly `cellOriginFor(project)` (`ai-key-handout.mjs:74`);
   - `Sec-Fetch-Site: same-site` and `Sec-Fetch-Mode: cors`;
   - exactly one `__Host-maude_session` cookie.

   It answers CORS for that one origin only, with `Access-Control-Allow-Credentials: true`. The preflight gets the same origin
   check. Then it runs:
   - `canEditProject` and the audience check;
   - a live grant that covers `provider`, and a saved key;
   - `startRefusal` (`agent-usage.mjs:196`);
   - the spend checks (§4);
   - a budget of 10 per minute per account.

   It mints `sessionId` (`ses_…`, as `issueTicket` does today, `:210`) and a proof `mpf_<payload>.<hmac>` with claims
   `{a,p,r,s,x}`. The secret is `AI_AGENT_PROOF_SECRET`, a plane-only secret separate from the ticket secret. The proof gets a row
   in `ai_start_proofs` so it can be spent once. Answer: `{access:'ready', proof, sessionId}` or `{access:<word>}`.
3. The panel calls `POST /_api/agent/start {provider, sessionId, proof}`. The relay requires `application/json`,
   `Sec-Fetch-Site: same-origin` (G-D1 D-S4) and `cellOriginOk` (`relay.ts:174`). It checks `roleCanSummon`, then `authority.mint`
   (the hub's audience refusal stays). Then it sends `POST agent.internal/sessions/start {sessionId, provider, agentToken, subject,
   proof}`.
4. The **cells Worker** (`agent-outbound.mjs:56`):
   - takes the tenant from `agentIdentity()` (`:66-75`);
   - refuses a body that carries `ticket`;
   - answers `unavailable` if the `AI_GRANT` binding is absent (D-N6);
   - calls `AI_GRANT.ticketFor({project: tenant, subject, provider, sessionId, proof})`;
   - on `ok`, injects `ticket`, strips `subject` and `proof`, and forwards to `AGENT`.
5. **`ticketFor`** verifies the HMAC, then burns the proof row (single use). It requires `p === tenant`, `s === sessionId`,
   `r === provider`, and **the e-mail of account `a` === normalized `subject`**. It re-runs the grant, audience and Can-edit
   checks, then calls `issueTicket(… sessionId, e, g)`.
6. **`apps/agent`** runs the claim check as today (`session-core.mjs:310-317`) **plus** one new rule: the ticket's `e` must equal
   the subject parsed from `agentToken` (attacker B2 belt). Then `redeem`.
7. **`redeem`** (§4) burns the ticket, supersedes this person's older session in this project, enforces the caps, and returns
   `tokenCeiling` with the key.

Neither the ticket nor the key ever enters the cell container or a browser.

**1.3 Key status.**
- The same plane origin serves a credentialed CORS `GET /agent/status?project=` with the same gates. It answers **only about the
  account that holds the cookie**: one of `ready|allow|key|link-guests|disabled|signin|off|unavailable`, plus `providers` when
  `ready`.
- The cell has **no** status path to the plane any more. Rev 1's `/grant/status` and `AiGrantDoor.status` are dropped, so a
  compromised container cannot ask the plane about anyone (attacker B1 step 2, N7).
- The panel shows the AND of this word and the relay's own `canSummon`/`blocked` (`relay.ts:563-593`). The plane cannot see
  design-library grants or live canvas-only sessions; the cell can (G-D1 D-S5).

**1.4 Turn off, End.** Account › AI keys lists:
- **Projects where AI uses your keys**, each with **Turn off**;
- **Running now**: every open `agent_sessions` row on the person's account, whoever's relay started it, with **End** (attacker S2).

Both are POST forms behind the same CSRF and top-level gates as today's pages.
- Turn off sets `revoked_at`.
- End sets `ended_at` and `end_reason='ended-by-you'`.

Either way, `keyStatus` ends the session within 60 s (§4).

**1.5 No key.** The status word is `key`. The panel shows one line and an **Add key** button, which opens
`/account/ai-keys?next=` with `next` rebuilt from `project` and `agentReturnOrigin`, never echoed. After the key is saved, the
Allow page opens; that is one more click, once.

**1.6 Idle restart.** After 10 min idle (`session-config.mjs:94`), a key replacement, the 4 h lifetime or `session-lost`, the next
Send runs 1.2 again, with no card. The AI starts fresh, and a quiet divider says so (§10).

**1.7 Plane session gone.** The status word is `signin`. The panel shows "Sign in to Maude Cloud to use AI." and a **Sign in**
button (a top-level navigation; `next` comes back to the cell).

## 2. What lives where

| Thing | Where | Form, binding, life |
| --- | --- | --- |
| Grant | plane D1 `ai_project_grants` | `id, account_id, project_id, providers, created_at, expires_at, last_used_at, revoked_at`, `UNIQUE(account_id, project_id)`. No key material, not even `keyVersion`. **30 days since last use** (sliding at redeem). Never in the cell or a browser. |
| Start proof | plane D1 `ai_start_proofs` + the panel's memory for one call + one relay → cells Worker hop | HMAC with `AI_AGENT_PROOF_SECRET`. Claims `{a,p,r,s,x}`, 60 s, single-use. **Not** redeemable for a key by anyone. Worth one ticket mint, and only through the cells Worker of project `p`, only for the person `a`. |
| Ticket | plane → cells Worker → agent Worker | today's `mat_…` (`ai-key-handout.mjs:99,203-240`), plus claim `g` = grant id |
| Key | plane D1 (encrypted) → agent DO memory → the egress header | unchanged (DDR-253 §4, B0 amendment) |
| Session row | plane D1 `agent_sessions` (`migrate.mjs:654`) | adds `grant_id` and a partial unique index `(account_id, project_id) WHERE ended_at IS NULL` |

**Who can call what.**
- `AiGrantDoor.ticketFor` is the **only** public method of a new entrypoint, bound only in `apps/cells/wrangler.toml` (`AI_GRANT`).
- `AiKeyHandout` is still bound only in `apps/agent` (`apps/agent/wrangler.toml:95-100`).
- Two-Worker split: minting use needs the cells Worker **and** a proof from the person's browser. Turning a ticket into a key
  needs the agent Worker.

**Rejected alternatives:**
- **Rev 1's 12 h presence.** Any process in the container satisfied it, and a cross-site GET or a Bearer token refreshed it
  (attacker B1 and S3, defender S1).
- **The `jti` presence row** (defender B1 fix). It closes hybrid identities, but a compromised child can still replay a seen
  `jti` for 12 h. The per-Send proof subsumes it.
- **The proof is the ticket itself** (the browser fetches the ticket). That puts a key-redeemable credential back into the browser
  and the cell.
- **An account-wide grant.** One compromised project would expose every project.
- **The grant held on the cell or in browser storage.** That makes it a bearer credential.

## 3. Who can still do what (answers G-D1 defender B1 and attacker B1)

| Actor | Can | Cannot |
| --- | --- | --- |
| Co-member canvas (canvas origin) | nothing new | set a `__Host-` cookie (§6); reach the plane (canvas CSP `connect-src 'self' https://staticimgly.com`, `apps/studio/http.ts:468`; CORS + server-side Origin check); reach `/_api/agent/*` (`origin:'main'`, `CANVAS_ONLY_REFUSED`, `access/request.ts:156-189`) |
| Hybrid local account named `victim@x` (defender B1) | nothing | get a proof: the browser pressing Send holds the plane cookie of its real owner, so `a` ≠ the e-mail-named victim and `ticketFor` refuses. Belt: the hub marks plane-token sessions (`x-maude-identity: cloud`), and the relay refuses to start for any other session. |
| Studio child **without** the ability to change served JS, the build worker, a stolen `MAUDE_AGENT_CONTROL_TOKEN`, SSRF to `agent.internal` | mint agent tokens (the existing `agent-control.mjs` residual, bounded again because no start is possible without a proof) | start a session, learn anyone's key status, reuse a proof it never saw |
| **Code controlling the main origin** (compromised hub, a studio child that rewrites the shell, main-origin XSS) | while the person has project P's tab open: fetch proofs, start sessions as the person in P only, on a provider P's grant covers, and drive them over `/acp`; intercept a proof in transit (single use, 60 s, bound to a session id) | get the key or a ticket (the cells Worker's start answer is `{ok, sessionId}` only, test T14); act in another project; act after the tab closes; start more than one session in P, or more than 2 in total, or past the daily budget (§4); hide from Account › AI keys "Running now" |
| Compromised cells Worker | mint tickets for proofs it is handed | mint without a proof; get a key (redeem is bound to `apps/agent`) |
| Compromised agent Worker | as today: redeem tickets it is given; `keyStatus` names any account (existing, `ai-key-handout.mjs:404`) | use the new `keyStatus` session check as a grant oracle: it is keyed by a plane-minted session id (attacker N2) |
| Plane, KEK or deploy token | everything, as today (DDR-253 §4, S1 D-N6) | — |

The project owner chooses the main origin's content but not its code: the cell image is ours. A grant is trust in that project's
cell and in nobody else's.

## 4. Spend bounds (G-D1 defender B2, attacker S1, S2, defender S7)

All of these run **inside `redeem`**, in one `DB.batch` after the ticket burn. None depends on the relay.
- **One open session per account + project.** A partial unique index on `agent_sessions` makes a second insert fail. The batch
  first sets `ended_at=now, end_reason='superseded'` on the open row and only then inserts the new one. A new start therefore
  **replaces** the old session. A lost end report can no longer lock the person out (D-S7); in rev 1 it could, for up to 4 h 05 m,
  until `sweepStale` (`agent-usage.mjs:252-266`). Ten concurrent mints yield one live session, not ten (S1).
- **`keyStatus` gains `session`.** `apps/agent` passes `this.#meta.sessionId` (`session-core.mjs:747-752`). The answer is
  `ended` if that row is closed (superseded, ended by you, swept) or its grant is revoked or expired. The old session dies within
  60 s, before its next provider call.
- **At most 2 open sessions per account** across projects. The third gets `busy`.
- **Daily budget per grant:** 8 starts and 4 sidecar-hours per UTC day. Hours come from the existing session hours
  (`closeSession`). Past it, `unavailable`. These are owner-tunable vars.
- **Per-session token ceiling** for grant-minted sessions: **5 M estimated tokens**, down from the global 100 M
  (`session-config.mjs:112-117`). `redeem` returns `tokenCeiling`, and the agent takes the minimum of that and its own ceiling.
- **Unchanged:** the fair-use cap of 200 h a month (`agent-usage.mjs:60`), the bad-key limiter, the 10/min proof budget, the 4 h
  lifetime and the 10 min idle. The idle clock counts prompt frames from the relay, so code controlling the main origin can keep a
  session alive. The 4 h cap and the daily budget bound that (D-B2).
- **Worst case, per grant per day:** 8 sessions × 5 M = 40 M estimated tokens, at most 2 running at once. Estimated tokens count
  resent input, so the real cost with prompt caching is lower. The Allow page tells people to set a spend limit with their provider.
- **Detection:**
  - the "Running now" list, with **End**;
  - an e-mail once per day per project: "AI ran in <project> on your <provider> key today";
  - an audit row for every start.

## 5. Revocation: every path in the code today

**Primary rule (closes downgrade → upgrade revival, attacker S4).** SQLite triggers in the grant migration revoke grants on **any**
change to the rows that grant edit rights, whoever writes them:
- `AFTER DELETE ON project_members`;
- `AFTER UPDATE OF role ON project_members WHEN OLD.role IS NOT NEW.role` (upgrades included: re-consent is cheap; revival is not
  acceptable);
- `AFTER UPDATE OF account_id ON projects` (old and new owner);
- `AFTER UPDATE OF password_hash, email, google_sub ON accounts` → revoke every grant of that account.

The use-time `canEditProject` re-check stays as the backstop. A worker checks first that the migration test proves D1 runs the
triggers. If D1 does not, the fallback is an explicit hook at each writer below, plus a test that greps every `project_members` /
`projects.account_id` / `accounts` writer against the hook list.

| Path | Where | Effect on grants | Live session |
| --- | --- | --- | --- |
| Accept invite / join (insert) | `access-forward.mjs:284` (upsert role), `invites.mjs` | role change → revoke (trigger) | n/a |
| People page remove / role change | `project-routes.mjs:395-405` (+ live-session revoke `:415`, `membership.mjs:68,90`) | trigger | cell per frame; `keyStatus` ≤ 60 s |
| API member remove / role | `access-forward.mjs:863,869` | trigger | same |
| Ownership transfer | `access-forward.mjs:1098-1112` | trigger (projects + members) | same |
| Project-wide link members | `links.mjs:99` (delete), `:169` (role) | trigger | same |
| Canvas-only link / grant / invite | `links.mjs:125`, `agent-audience.mjs` | kept, inert while the audience exists | `link-guests` (cell at once; plane ≤ 60 s; R5-S1 residual unchanged) |
| Paused project (trial over) | `canEditProject` (`ai-key-handout.mjs:194`) | inert | `revoked` ≤ 60 s |
| Password reset (recovery) | `auth-routes.mjs:437` `setPassword` (`accounts.mjs:148`), `:453` `revokeAccountSessions` | trigger on `password_hash`, plus an explicit call in `revokeAccountSessions` (`accounts.mjs:277`) | `revoked` ≤ 60 s |
| Sign out (this browser) | `auth-routes.mjs:487-501` | none; the proof needs the cookie, so new starts stop at once in that browser | session runs to idle or End |
| Sign out everywhere (operator) | `operator-actions.mjs:843-868` | revoke all (explicit call) | `revoked` ≤ 60 s |
| E-mail change / Google link | no e-mail change path exists today (only anonymization at `account-pages.mjs:2126`) | trigger on `email`/`google_sub` covers any future one | — |
| Account deletion | `account-pages.mjs:2064-2128` (anonymizes; the row stays, so **no cascade**) | explicit `DELETE FROM ai_project_grants WHERE account_id=?` in that batch (also covered by the `email` trigger) | `keyStatus` fails closed |
| Key removed | `ai-keys.mjs:262-280` (today SELECT, DELETE and audit run in sequence, not as a batch) | rewritten as one `DB.batch`: delete the key, revoke grants that no longer cover any provider with a key (D-S8) | D-S4 `removed` ≤ 60 s |
| Key replaced | `putKey` (`ai-keys.mjs:191`) | none (same provider) | D-S4 `replaced` ≤ 60 s; next Send restarts |
| Turn off / End | new (§1.4) | `revoked_at` / `ended_at` | ≤ 60 s |
| Expiry | 30 days unused | `allow` | n/a |
| `agentsEnabled` (per account) | `agent-usage.mjs:95` | `disabled` | `disabled` ≤ 60 s |
| `AI_AGENT_KILL` | `ai-key-handout.mjs:148` | proof and `ticketFor` refuse | `killed` ≤ 60 s |
| `AGENT_KILL` | apps/agent env | — | at once in the agent Worker |
| **`AI_GRANT_KILL`** (new, plane) | proof endpoint | grant-path starts off; the panel shows `unavailable` | `ended` ≤ 60 s |

## 6. Cookies: `__Host-` (attacker B2, X1, X2). Ships on its own.

**The plane half protects today's pages too** (AI keys, Account, invites). It is independent of the grant and should ship first.

**The rule:**
- Session cookies become `__Host-maude_session` (plane) and `__Host-maude_studio` (cell): `Path=/`, no `Domain`, `Secure`.
- A request that carries **any** session cookie name twice is refused with 401 and gets a clearing `Set-Cookie`.
- A **hard cut-over**: legacy names are ignored and cleared, never upgraded. Upgrading a lone legacy cookie would turn a tossed
  cookie into a fixed session (login CSRF, X2).
- Cost: everyone signs in to the plane once. Cell sessions re-mint silently through the plane's open flow.

**Every read and write:**
- **Plane:**
  - `auth-routes.mjs`: `:54` constant, `:90`, `:126` parser, `:135-141` set/clear, `:150`, `:460`, `:487`, `:501`;
  - `invites.mjs`: `:794` hard-coded literal, `:812` parser;
  - `account-pages.mjs`: `:1674` parser, `:1707`, `:1754`, `:2041` literal;
  - `operator-routes.mjs:140,157`;
  - `mentions.mjs:294,331`;
  - `admin-test-kit.mjs:120,143,176` (tests);
  - the transaction cookies `maude_oauth` (`auth-routes.mjs:55`) and `maude_pending_invite` (`invites.mjs:47`) get `__Host-` too.
- **Hub:**
  - `browser-auth.mjs`: `:56` constant, `:64-76` parser, `:87`, `:93`, `:579`, `:650`;
  - `server.mjs:2697,4357`;
  - `routes-v2/share.mjs:161`;
  - `studio-proxy.mjs:148-160` (parser, also used for `maude_canvas`/`maude_canvas_embed`, `:106,114,970`);
  - transaction cookies `maude_return` (`return-to.mjs:5`), `maude_oidc_txn` (`oidc-routes.mjs:63`), `maude_desktop_signin`
    (`desktop-signin.mjs:47`).
- **Cells Worker:** `OWNER_COOKIES` (`cell-config.mjs:419`) and its parser `:429` (wake policy).
- **Studio:** reads no cookie. Identity arrives in proxy headers (`relay.ts:155`), so nothing changes there.

One shared parser per app returns `{value, duplicated}`; every first-match parser listed above is replaced by it.

## 7. Key-leak analysis (rev 2)

| Place | With rev 2 | Why not |
| --- | --- | --- |
| Browser: plane pages | last4 on AI keys; grant and session lists show ids, dates and project names | `listKeys` (`ai-keys.mjs:162`) |
| Browser: cell main origin, URL, history | a proof for ≤ 60 s in a closure; no ticket, no hand-off fragment (`takeTicketFromHash` deleted) | a proof is not redeemable for a key |
| Canvas frames | nothing | §3 row 1; C4 frame cap untouched |
| Status answer | an enum + provider names, about the cookie's own account only | schema test (T8) |
| Cell container (relay, hub DB, `tokens.db`, audit, journal, git checkout, `.design`, `_state`) | the proof transits the relay once | the ticket is injected after the request leaves the container; the start answer carries no ticket (T14) |
| Cells Worker | proof in, ticket out, for one call | no body or argument logging; fixed reason words; a missing binding answers `unavailable` |
| Agent DO, sidecar, model, transcript | unchanged: key in memory, placeholder in the sidecar | DDR-253 B0; the model never sees the header |
| Provider error bodies | whole-key echo redacted (`egress-gate.mjs:654-668`) | **pre-existing gap (D-N2):** a partial echo passes. Task G8 also redacts key-shaped runs and `key.slice(0,12)`. |
| D1 | + grants, proofs and session columns, no key material | — |
| Worker logs, traces, logpush | invocation logs are **on** for `maude-cloud` (`apps/cloud/wrangler.toml:176-178`) and `maude-cells` (`apps/cells/wrangler.toml:219-221`); off only on `maude-agent` (`:142-143`). `redeem` returns the plaintext key and `ticketFor` returns a ticket. | **Gate G0** (§9): `invocation_logs = false` on all three, no `[observability.traces]`, no `tail_consumers`, no `logpush`, asserted by a config test. Then a staging redeem, followed by a Workers Logs search for the test key's substring and for `mat_`/`mpf_`. Closes D-S2 and attacker N5 before `agentsEnabled` flips. |
| Exception text | every new door wraps everything and answers fixed words (pattern `ai-key-handout.mjs:367-371`; avoid the `err.stack` habit at `apps/cells/worker.mjs:173`) | T8 injects throws (D1, bad JSON, HMAC) and scans the console, the return value and the thrown value (D-S3) |
| E-mail | grant e-mail and daily-run e-mail: project, provider, links. No last4. | to the account's own address |
| Timing | no decryption outside `redeem` | the status word already names the state |

## 8. Confused deputy and CSRF

- **Canvas.** Covered in §3. **Another tenant's main origin Q:** it can fetch proofs only for project Q, because CORS and Origin
  must match the project in the body. So it reaches only a person who turned on AI in Q.
- **Co-member M.** M cannot toss cookies (§6), and M's relay subject never matches the victim's proof account. X1 and X2 are
  closed; red-first tests T22 and T23.
- **A link that starts something.** Nothing in any URL starts a session. The proof needs Send's `fetch`, and the B-1 intent holds.
  D-S9 is unchanged.
- **`AI_GRANT` on the most exposed Worker** (attacker N1). It is reached only from `agentOutbound` for a container caller. A test
  pins that no public `fetch` path reaches `agentOutbound` or `AI_GRANT`, and that `ticketFor` takes its project only from the
  caller's identity.
- **Preserved:**
  - A-S5, for grant creation and the Turn off / End forms;
  - the B-1 intent (proof account = subject, plus the `e` vs agent-token check in `apps/agent`);
  - D-S4 and D-S9;
  - the DDR-253 audience amendment, enforced at the proof, `ticketFor`, `redeem`, the cell `mint`, the relay status and per frame;
  - `CANVAS_ONLY_REFUSED` and the C4 frame cap;
  - `CLOUD_ELIMINATED`.

## 9. Interfaces, tasks, tests, supersedes

```js
// plane, credentialed CORS, Origin === cellOriginFor(project) only
POST /agent/proof  {project, provider} → {access:'ready', proof, sessionId} | {access}
GET  /agent/status?project=            → {access, providers?}
// apps/cloud/ai-grant-door.mjs — WorkerEntrypoint, ONE public method, no fetch
ticketFor({project, subject, provider, sessionId, proof}) → {ok:true, ticket} | {ok:false, reason}
// AiKeyHandout (unchanged surface): redeem returns + tokenCeiling; keyStatus accepts {session}
// relay: POST /_api/agent/start {provider, sessionId, proof} (application/json, same-origin)
```

| Task | Files owned | Done when |
| --- | --- | --- |
| **G0 logging gate** | the three `wrangler.toml`, NEW `scripts/test/worker-observability.test.mjs` | T24 green, plus the staging log search recorded in the plan |
| **C1 `__Host-` plane** (independent, first) | §6 plane files + shared parser | T22b, T23; existing auth suites green |
| **C2 `__Host-` hub/cells** | §6 hub + cells files | T22; desktop/WebKit e2e lane re-pinned |
| G1 grant store + triggers | `migrate.mjs`, NEW `ai-grants.mjs` | T9, T10 |
| G2 proof + door + handout | NEW `ai-proof.mjs`, NEW `ai-grant-door.mjs`, `ai-key-handout.mjs`, `agent-usage.mjs`, `apps/cloud/worker.mjs`, `wrangler.toml` | T1–T8 |
| G3 plane pages | `agent-start-page.mjs` → Allow page; AI keys page (grants, Running now, End, `next`); `ai-keys.mjs` batch; e-mails | T11, T12 |
| G4 cells Worker | `agent-outbound.mjs`, `apps/cells/wrangler.toml` | T13–T15 |
| G5 agent Worker (small) | `session-core.mjs` (`keyStatus` session, `tokenCeiling`, `e` vs token subject) | T16 |
| G6 relay + hub identity mark | `relay.ts`, `routes/agent-relay.ts`, hub proxy (`x-maude-identity`), relay contract note | T17–T19 |
| G7 panel | `cloud-chat-{store,model}.js`, `CloudChatPanel.jsx`, bundle `--release` | T20, T21; `check-client-boots` |
| G8 partial-key redaction (pre-existing) | `egress-gate.mjs` | partial-echo test |
| G9 review | `/flow:validate --security`; re-run X1, X2, X3 as red-first | no blocker |

**Deploy order:** C1 (any time) → G0 → plane (G1–G3) → cells Worker (G4) → agent (G5) → cell image (C2, G6, G7).

**Tests (each red first against today's tree):**
- **Proof endpoint.**
  - T1: the proof endpoint refuses a wrong or missing `Origin`, the canvas origin, another project's origin, `Sec-Fetch-Site` ≠
    `same-site`, a non-JSON body and a duplicate cookie, all **before** any D1 read. The preflight answers only the matching origin.
  - T2: viewer, non-member, no grant, a provider not in the grant → no proof row.
- **`ticketFor`.**
  - T3: refuses an account ≠ subject (the hybrid local `victim@x` case), a reused proof, a proof for another project, session or
    provider, and an expired proof.
  - T4: the door's prototype has exactly `ticketFor`.
- **Session spend.**
  - T5: two concurrent starts → one open row; the older is `superseded`, and `keyStatus({session})` → `ended`.
  - T6: a 3rd concurrent session for an account → `busy`; the daily budget → `unavailable`.
  - T7: `redeem` returns `tokenCeiling` 5 M for grant sessions.
- T8: answer schemas (no last4, `keyVersion`, ids or ticket in status/proof answers). Injected throws leak no `mat_`, `mpf_` or key
  bytes to the console, return value or thrown value.
- **Revocation and pages.**
  - T9: each §5 trigger: delete, role down, role up (no revival), owner transfer, `password_hash`, `email`.
  - T10: account deletion removes grants; key removal is one batch.
  - T11: `POST /agent/allow` needs `recentSignIn` plus the A-S5 suite.
  - T12: End and Turn off end a session started by another relay within one `keyStatus`.
- **Cells Worker.**
  - T13: a body with `ticket` → 400 and nothing called; a missing binding → `unavailable`.
  - T14: the tenant comes from identity; `subject`/`proof` are stripped; the response carries no ticket.
  - T15: binding invariants: `AI_GRANT` is bound only in cells, `AI_KEY_HANDOUT` only in agent; no public path reaches either.
- T16: `apps/agent` refuses a ticket whose `e` ≠ the agent-token subject.
- **Relay.**
  - T17: the relay refuses non-JSON, `Sec-Fetch-Site` ≠ `same-origin`, a canvas Origin and a non-plane-token session.
  - T18: the relay status ANDs the hub's `link-guests` with the plane's `ready`.
  - T19: there is no `hasKey`/`keyKnownByCell`.
- **Panel.**
  - T20: `viewOf` covers every word; a 410 followed by Send restarts the session and delivers the prompt once.
  - T21: `#agent-ticket=` is cleared and ignored; banned words (agent, relay, token, ticket, grant, session) are absent from the copy.
- **Cookies.**
  - T22: a duplicate `maude_studio`/`__Host-maude_studio` → 401.
  - T22b: the same on the plane.
  - T23 (WebKit/desktop e2e, browser behaviour): a canvas frame's `Domain=cloud.maude.sh` toss does not change who `/_api/agent/*`
    or `/account/ai-keys` sees.
- T24: the observability config invariant.

**Supersedes** (record as a DDR-253 amendment plus kgai decisions):
- plan Task 2.5 "Session start (owner, 2026-12-01: control-plane hand-off)";
- decision `cloud-agent-ticket-bound-to-email-click-to-start`: its mechanism (`relay.ts:605-613`) is replaced by proof account =
  subject, and its intent is kept;
- A-S5 as the per-session start gate (it is kept for consent, Turn off and End);
- relay contract "`/sessions/start {ticket…}` from the relay";
- `relay.ts:583-587` `hasKey:null`, and the "single-use ticket" sentence in its header;
- the `agent-control.mjs` header residual, which is restated: a control token still starts nothing without a proof;
- DDR-253 §4 *Delivery*, which gains "under a standing per-project consent and a per-start proof from the person's browser".

## 10. Panel states and copy (CONTRACT §3/§4)

| State | Panel | Action |
| --- | --- | --- |
| `ready` | the chat only; composer "Ask AI…" | — |
| Send, while starting | AI tag "Starting AI…" | — |
| after a restart | divider "AI started fresh. It doesn't remember the messages above." | — |
| `allow` | "AI here runs on your own AI key." | **Turn on AI** |
| Allow page | "Turn on AI in Studio site?" · fine print "Project studio-site, owned by Tereza. AI can use your Anthropic key while you work here. Anthropic bills you; set a spend limit there. Turn it off any time in Account › AI keys." | **Turn on AI** · Cancel |
| `key` | "Add your AI key to use AI here." | **Add key** |
| `signin` | "Sign in to Maude Cloud to use AI." | **Sign in** |
| key removed mid-run | "Your key was removed, so AI stopped. Your work is saved." | **Add key** |
| ended by you elsewhere / replaced | "AI stopped here because it started somewhere else. Your work is saved." | — |
| `busy` | "AI is already running in 2 places on your key." | **See where** (Account › AI keys) |
| `disabled` | "AI is turned off for your account." | **Open Account** |
| `link-guests` | existing sentence (`cloud-chat-model.js` NOTES.linkGuests; the R5-S1 rewording is still owed) | — |
| `unavailable` | "AI can't be reached right now. Your work is saved." | **Retry AI** |

## 11. G-D1 findings: where each is closed

**Blockers:**
- **Defender B1** (hybrid identities): proof account = subject (§1.2 step 5), the hub identity mark, T3 and T17.
- **Defender B2** (spend not bounded): §4 (unique index at redeem, supersede, caps, ceiling), T5–T7.
- **Attacker B1** (any process in the container): a start needs the plane cookie in the person's browser (§3), T3. The residual
  for code that controls the main origin is named in §0.
- **Attacker B2** (cookie tossing): `__Host-`, duplicate refusal, proof binding and the `e` check in `apps/agent` (§6, §8), T16,
  T22 and T23.

**Should-fix:**

| Finding | Where answered | Tests |
| --- | --- | --- |
| D-S1, A-S3 (presence) | the presence rule is removed | — |
| D-S2, A-N5 (logs) | G0 gate | T24 |
| D-S3 (exception text) | §7 | T8 |
| D-S4 (relay start CSRF) | JSON + same-origin on start | T17 |
| D-S5 (audience) | the relay ANDs the cell's audience with the plane's | T18 |
| D-S6 (standing consent) | `recentSignIn`, triggers, a dedicated e-mail | T9, T11 |
| D-S7 (lockout) | supersede | T5 |
| D-S8 (key removal not a batch) | one batch | T10 |
| D-S9 (session id) | the session id is plane-minted in the proof | — |
| A-S1 (open-session check races) | unique index at redeem | T5 |
| A-S2 (victim cannot see sessions) | Running now + End, neutral `busy` copy | T12 |
| A-S4 (revocation hygiene) | §5 | T9, T10 |
| A-S5 (hybrid identity) | proof binding + identity mark | T3, T17 |

**Notes:** D-N2 → G8. D-N6 → `AI_GRANT_KILL` and the missing-binding refusal; there is no fallback to option B, so one path stays
tested. D-N7, A-N7 → the cell no longer has a status path. D-N8 → the daily e-mail. A-N2 → `keyStatus({session})`. A-N3 → grant
`providers`. A-N4 → the Allow page shows the id and owner. A-N6 → the session id is plane-minted.

**False claims in rev 1, corrected:**
1. Account deletion cascades → it anonymizes; §5 adds an explicit delete.
2. The cleanup list missed the People page → `project-routes.mjs:395-405`, now covered by triggers.
3. "B reaches only B's grant" was false under cookie tossing → now true through §6 + the proof.
4. "The actor is a compromised cell" → it was any process in the container, and now it is code controlling the main origin (§3).
5. "`ticketFor` refuses while a session is open" raced → now enforced at redeem.
6. "Browser opens only" → the presence rule is removed.
7. "`keyStatus` is not widened" → it is now keyed by session id.

**Also corrected:**
- `handoff.mjs:208` → the browser-open mint is `handoff.mjs:364` / `worker.mjs:162`;
- `postAllowed` is at `:513`;
- the "`UNIQUE(session_id)` at `migrate.mjs:632`" index does not exist; the session id is now plane-minted;
- "`removeKey` in the same batch" described code that does not exist;
- "`apps/agent` unchanged" → G5 is a small change.

## 12. Residuals the owner must accept, and open questions

**Residuals:**
- **R1.** While the person has project P open in a tab, code that controls P's main origin can start and drive AI sessions as them
  in P, within §4's bounds and visible in Running now. Covers a compromised hub, a studio child that rewrites the shell, and XSS.
  Today the same code also needs one plane click.
- **R2.** A grant made while a provider key existed keeps working across a key **replacement** for that provider (by design, DDR-253 §4).
- **R3.** Per-session spend up to 5 M estimated tokens, and up to 40 M per grant per day, can be spent before the person notices.
  The provider's own spend limit is the money bound.
- **R4.** R5-S1 (judging the audience at share time) is unchanged and still owed.
- **R5.** The `__Host-` cut-over signs everyone out of the plane once.

**Open questions (recommendation first):**
1. Accept R1–R3? *Yes.* Option B is the fallback.
2. Grant lifetime: *30 days since last use.*
3. Scope: *per project; providers recorded at consent; a new provider asks again with one click.*
4. Start: *on Send only.* No pre-warm.
5. Caps: *5 M tokens per session, 2 open per account, 8 starts and 4 h per grant per day; owner-tunable.*
6. Daily "AI ran on your key" e-mail: *on.*
7. Ship C1 (plane `__Host-`) now, before anything else: *yes.* It closes X2 on today's pages.
8. Context after an idle restart: *divider now; replay recent turns later.*

## 13. Option B, costed (keep tickets; the panel auto-continues)

**How it works:**
1. Start sets a per-tab `sessionStorage` nonce on the main origin.
2. The panel navigates to the plane.
3. On return with `#agent-ticket`, a matching nonce younger than 2 min skips the confirm card.

**Security:** identical to today.
- A start needs one click on a plane page per session.
- Main-origin code can navigate the tab there but cannot click (`frame-ancestors 'none'`).
- It still needs C1/C2 (`__Host-`, which closes X2 today) and §4's supersede and caps.

**Cost:**
- 2 clicks and 2 page loads per session, again after every 10 min idle;
- the transcript must survive the navigation;
- key status needs §1.3's plane CORS status anyway.

**Recommendation:** A with R1 accepted. B if not.
