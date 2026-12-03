# Cloud AI: the per-project grant (spike note, 2026-12-03)

Plan `feature-cloud-cell-agent-byok` · DDR-253 · relay contract `cloud-agent-relay-contract.md` · S1/S2 reviews
`.ai/logs/security-reviews/2026-12-0{1,2}-s*-cloud-cell-agent*`. Design note only: nothing here is built.

## 0. Decision in three lines

1. The person clicks **once per project** on the control plane ("Turn on AI in <project>?"); the plane writes a
   grant row in its own D1. The grant is **not a bearer string**: it never leaves D1, so nothing can copy it.
2. A session start no longer carries a ticket from the browser. The **cells Worker** asks a new plane RPC door
   (`AiGrantDoor.ticketFor`, bound to the cells Worker only) for the **same single-use ticket as today**, minted
   server-side from the grant, and injects it into `/sessions/start`. `apps/agent` and `AiKeyHandout.redeem`
   (the only door the key leaves by) are unchanged. Key status reaches the panel through `AiGrantDoor.status`.
3. A grant is usable only while the person is around: a live grant **and** a browser open of that project
   through Maude Cloud in the last 12 h (the cell sign-in token's own life), plus every existing gate.

**Plain answer to "is A as safe as today?"** For the KEY: yes, and slightly safer (the ticket leaves the browser,
the URL fragment and the cell container entirely). For AUTHORITY: **no**. Today a session needs a click on a
page the cell cannot script; with a grant, a *compromised cell* (or cells Worker) can start sessions as any
of that project's grant holders who opened it in the last 12 h, without them. It cannot get the key, and spend
is bounded (§4.2). If the owner rejects that delta, option B (§9) keeps today's model at 2 clicks per session.

## 1. Flows

Today, for reference: panel Start → top-level nav to `GET /agent/start` (`apps/cloud/agent-start-page.mjs:71`) →
CSRF form `POST /agent/session` (`apps/cloud/ai-key-handout.mjs:488`, top-level gate `:495`) → 303 to
`<cell>/#agent-ticket=…` (`:574-584`) → panel confirm card (B-1) → `POST /_api/agent/start {ticket}`
(`apps/studio/agent-relay/relay.ts:596-700`) → `apps/agent` `/sessions/start` → `AI_KEY_HANDOUT.redeem`
(`ai-key-handout.mjs:286`). Idle 10 min (`apps/agent/session-config.mjs:94`) ends it; the next start needs all of it again.

**1.1 Grant creation (once per project).** Panel state `allow` → link (top-level nav, never a frame) to
`GET /agent/allow?project=<id>&return=<cell origin>` (today's `/agent/start` page, renamed; `/agent/start`
303s to it). The page keeps every check it has (`agent-start-page.mjs:97-146`: kill switch, KEK, Can edit,
canvas-only audience, key present). Its form `POST /agent/allow` passes exactly today's gates
(`topLevelPostGate`, form content-type, `postAllowed` CSRF, `agentReturnOrigin` — `ai-key-handout.mjs:84,495-526`),
re-checks Can edit + audience + key, then `INSERT … ON CONFLICT DO UPDATE` the grant (fresh `expires_at`,
`opened_at = now`, `revoked_at = NULL`), audits `ai-grant.create`, e-mails the person (reuse `notifyKeyChange`,
`ai-keys.mjs:418`), 303 → `<cell origin>/#ai-on` — a hint only; the panel re-reads status and ignores the value.
No secret crosses the redirect.

**1.2 Session start (first Send).** Panel Send (main origin, a person's click) → `POST /_api/agent/start {provider}`
→ relay: `guard` (flag, identify, `cellOriginOk`, `relay.ts:536-546`) + `roleCanSummon` → relay makes `sid`
(`SID_RE`, `relay.ts:42`), `authority.mint({sid, subject})` (hub; link-guests refuses here, unchanged) → `POST
http://agent.internal/sessions/start {sessionId, provider, agentToken, subject}` → **cells Worker**
(`apps/cells/agent-outbound.mjs:56`): tenant from `cell.agentIdentity()` (`:66-75`), never the body; refuse a body
that carries `ticket`; `env.AI_GRANT.ticketFor({project: tenant, email: subject, provider, sessionId})` → on
`ok`, body.ticket = it, delete `subject`, forward to `AGENT` exactly as today → `apps/agent` checks claims vs
project/session/provider (`apps/agent/session-core.mjs:310-317`) → `redeem` (unchanged except §6 grant re-check)
→ container. The prompt is sent once the socket opens. Ticket path: plane → cells Worker → agent Worker. It
never reaches the cell container or any browser.

**1.3 Key-status query.** Panel `GET /_api/agent/status` → relay (status is a GET; canvas-only sessions are
refused by `CANVAS_ONLY_REFUSED`, `apps/studio/access/request.ts:156,189`) → if `canSummon`, `POST
agent.internal/grant/status {subject}` (cached 30 s per subject in the relay) → cells Worker answers it ITSELF
(never forwarded to `AGENT`) via `env.AI_GRANT.status({project: tenant, email: subject})` →
`{ access: 'ready'|'allow'|'key'|'link-guests'|'disabled'|'reopen'|'off'|'unavailable', providers?: [...] }`.
`providers` only with `ready`: the providers that have a saved key. Nothing else, ever (§4).

**1.4 Revocation ("Turn off").** Account › AI keys gets a list "Projects where AI uses your keys" (project name,
last used, **Turn off**). POST, same CSRF + top-level gate → `revoked_at = now`, audit `ai-grant.revoke`. New
starts refuse at once; a live session ends at the gate's next `keyStatus` (≤ 60 s, `STATUS_TTL_SEC`,
`ai-key-handout.mjs:65`), because `keyStatus` now also requires a live grant (§6).

**1.5 No key.** `status` → `key` (the person is a Can-edit member and has no key for any provider). Panel: one
line + **Add key** → `/account/ai-keys?next=/agent/allow?project=…` (the `next` is rebuilt from `project` +
`agentReturnOrigin`, never echoed). After saving, the person lands on the Allow page: one more click.
If a grant exists and the last key is removed, the grants are revoked (§3), so the next status is again `key`.

**1.6 Idle restart (10 min), invisible.** The agent ends the session (`session-core.mjs:596-617`); the relay sees
410 `session-ended|session-lost` on the next frame / health. The panel does not show a card: on the next Send
the store runs 1.2 again and then sends the prompt. Cost: a cold start (the B0 spike's container start time)
behind "Starting AI…", and the AI does not remember the earlier turns (no vendor resume from disk, DDR-253
residual "process containment"). A quiet divider in the transcript says so (§7). Same for `key-replaced`
(the new key is used), `session-lost` (deploy) and the 4 h lifetime (`session-config.mjs:92`).

## 2. Where the grant lives, its binding, lifetime, who can redeem

| Hop | What is there | Form |
| --- | --- | --- |
| Control-plane D1 | `ai_project_grants` row | `id, account_id → accounts ON DELETE CASCADE, project_id, created_at, expires_at, last_used_at, opened_at, revoked_at`, `UNIQUE(account_id, project_id)`. No key, no key-derived value, not even `keyVersion`. |
| Plane pages | the grant list on Account › AI keys | project name + dates. Never the id. |
| Cells Worker | nothing stored; a ticket in transit | the existing `mat_…` ticket (`ai-key-handout.mjs:99,222-239`), plus claim `g` = grant id |
| Agent Worker | the ticket, then the key in DO memory | unchanged (`session-core.mjs` header, relay contract "key and token live in memory only") |
| Cell container, hub DB, journal, git, browser | **nothing** | the cell learns only the `access` word |

**Binding.** account + project. The provider is chosen per session (it must have a saved key); the cell origin
is implied by the project (`cellOriginFor`, `ai-key-handout.mjs:74`) and enforced by the cells Worker's tenant
identity. Not bound to a key version: a replaced key keeps the grant (DDR-253 §4: sessions restart on the new
key). Removing the last key revokes (re-consent on return).

**Lifetime.** Sliding 30 days since last use (`ticketFor` pushes `expires_at`), plus the 12 h presence window
(`opened_at`, touched by every plane path that mints a *browser* project token: `handoff.mjs:208` `browser.open`
and the other `mintProjectToken` callers in `worker.mjs:162`, `project-admin.mjs:748,846,1025` — a worker
inventories which are browser opens). 12 h = `ACCESS_TOKEN_TTL_MS` (`apps/hub/src/cloud-identity.mjs:37`), so
a person whose cell sign-in is valid is always inside it.

**Who can redeem.** Nobody redeems a grant. `ticketFor` is callable only by the cells Worker (new binding
`AI_GRANT`, entrypoint `AiGrantDoor`, in `apps/cells/wrangler.toml` only); the ticket it returns is redeemable
only by the agent Worker (`AI_KEY_HANDOUT`, `apps/agent/wrangler.toml:95-100`). **Two-Worker split:** minting
use needs the cells Worker; turning a ticket into a key needs the agent Worker. Neither alone yields keys at will.

**Compared with "the cell calls a door that returns the key / starts the session directly".** Rejected: it
would make a new key-leaving door (or give the agent Worker the power to name any project + person). Keeping
the ticket, minted server-side, leaves `redeemTicket` — burn-once, audit-before-handout, re-check Can edit and
audience (`ai-key-handout.mjs:320-366`) — the single place the key leaves. **Rejected: put the grant on the cell
(hub store) or in the browser** (cell-origin storage, a cookie): then it is a bearer credential a compromised
cell or an XSS on the main origin can copy and replay from anywhere; in D1 it cannot be copied at all.
**Rejected: an account-wide grant** (all projects): a compromised cell of any project could use it.

## 3. Revocation triggers and speed

| Trigger | New starts | Live session |
| --- | --- | --- |
| "Turn off" (Account › AI keys) | refused at once (`ticketFor`) | `keyStatus` → `revoked` ≤ 60 s |
| Grant expired (30 days unused) | refused at once → panel `allow` | n/a (a used grant is not idle) |
| Key removed | last key: grants revoked in the same batch as `removeKey` (`ai-keys.mjs:262`) | existing D-S4 `removed` ≤ 60 s |
| Key replaced | allowed (new key) | existing D-S4 `replaced` ≤ 60 s; next Send restarts silently |
| Role downgrade below Can edit / removal | refused at once (`canEditProject`, `ai-key-handout.mjs:182`, read at use) | cell: per frame (`relay.ts` header); plane: `revoked` ≤ 60 s |
| Same, cleanup | grants deleted in the member-change paths (`access-forward.mjs:863,1105`, `links.mjs:99,169`, `account-pages.mjs:2110`); use-time check is the real gate, deletion is hygiene | — |
| Canvas-only audience appears (DDR-253 amendment) | `ticketFor` / status → `link-guests`; grant kept (works again when the audience goes) | cell: at once (`resolveAgentSession`); plane: ≤ 60 s. **R5-S1 residual unchanged**: a writeback with no provider call can still land; share-time check still owed |
| Per-account switch `agentsEnabled` (`agent-usage.mjs:95`) | `disabled` at once | `disabled` ≤ 60 s |
| `AI_AGENT_KILL` (plane) / `AGENT_KILL` (agent Worker) | `ticketFor` refuses, status `unavailable` | `killed` ≤ 60 s / at once in the agent Worker |
| Person stops opening the project (presence) | `reopen` after 12 h | n/a (a live session keeps its 4 h ceiling) |
| Account deleted | `ON DELETE CASCADE` | `keyStatus` fails closed |

## 4. Key-leak analysis

### 4.1 Every place the key or a key-derived value could appear

| Place | Today | With the grant | Why not |
| --- | --- | --- | --- |
| Browser, plane pages | last4 only | same + grant list (no last4 needed) | `listKeys` is provider + last4 + dates (`ai-keys.mjs:162`) |
| Browser, cell main origin / URL / history | ticket in `#agent-ticket` fragment, then store closure | **nothing**: the hand-off and `takeTicketFromHash` are deleted | the fragment carried a ticket, not a key; now not even that |
| Canvas frames (canvas / capture origin) | nothing | nothing | `/_api/agent/*` is `origin:'main'` (`routes/agent-relay.ts:17`), in no canvas allowlist; C4 frame cap untouched |
| Status answer | `hasKey:null` | an enum + provider names | tested shape: no last4, no `keyVersion`, no id, no ticket |
| Cell container (relay memory, hub `tokens.db`, audit log, journal, git checkout, `.design`, `_state`) | ticket in the relay's request body for one hop | **nothing** | the cells Worker injects the ticket after the container's request left it |
| Cells Worker | forwards a ticket body | holds the ticket for one call | no `console.*` of bodies; fixed reason words only (as `agent-outbound.mjs:96-110`) |
| Agent Worker DO | key in memory | unchanged | DDR-253 §1 B0 amendment; persisted plaintext refused (`session-core.mjs:17-22`) |
| Sidecar container env / fs / tool shell | placeholder key | unchanged | the egress gate adds the key on the way out |
| Model input/output, transcript | never | unchanged | the model never sees the header; a prompt-injected agent cannot print what it never had |
| Provider error bodies | redacted | unchanged | `egress-gate.mjs:86,654-661` (S1 D-S7) |
| D1 | ciphertext (AES-GCM, AAD-bound) + `ai_session_tickets` | + `ai_project_grants` (no key material) | — |
| Plane/agent/cells logs, Workers Logs | fixed words | fixed words; new code adds no body/arg logging | **Verify** (open item, §8): Workers Logs/observability must not record RPC arguments or return values for `AiKeyHandout.redeem` (already true today, never asserted) |
| Audit rows | provider + last4 + ids | grant rows: ids + project only | `audit` callers pass fixed `detail` |
| E-mail notice | provider + last4 | "AI turned on in <project>" + Turn off link | to the account's own address |
| Timing | decrypt only in `redeem` | `ticketFor`/`status` never decrypt | the answer already names the state; non-member vs unknown e-mail use one joined query |

### 4.2 What the grant leaks if "stolen"

There is no grant string to steal. The only way to *use* a grant is to make the cells Worker call `ticketFor`
with (project, e-mail). So the thief classes are:

- **Compromised cell P** (RCE in the cell container): can claim any `subject`. It gets sessions as P's grant
  holders who opened P in the last 12 h. It gets **no key** (the ticket never reaches it; the key stays in the
  agent DO). It can make model calls only on the provider allowlist (`apps/agent/provider-allowlists.mjs:386-407`:
  `/v1/messages`, `/v1/messages/count_tokens`, `/v1/responses`, strict body schemas), only writing into project P
  (which it already owns). **Bound the spend:** `ticketFor` refuses while that account already has an open session in
  that project (`openSession` rows, `agent-usage.mjs:234`; NEW — today only the honest relay enforces one per
  person), the ticket budget 10/min (`ai-key-handout.mjs:68-71`), the hidden fair-use cap and bad-key limiter
  (`startRefusal`, `agent-usage.mjs:196`), 4 h lifetime, 10 min idle. Detection: every start is an audit row and
  shows as "last used" on the person's grant list.
- **Compromised cells Worker**: same as above for every project — still no key, still bounded, still needs presence.
- **Compromised agent Worker**: unchanged from today (redeems only tickets it is given; `keyStatus` already lets
  it probe any account id, `ai-key-handout.mjs:404` — existing, not widened).
- **Compromised plane / KEK / deploy token**: everything, as today (DDR-253 §4, S1 D-N6).

## 5. Confused deputy, CSRF, probing

- **A canvas** (any tenant): cannot create a grant (A-S5 kept on `POST /agent/allow`: top-level, same-origin,
  CSRF, Fetch-Metadata; `frame-ancestors 'none'`). Cannot start: `/_api/agent/start` needs `Origin` = the cell's
  main origin (`cellOriginOk`, `relay.ts:174`) and a main-origin session; the canvas origin is in neither
  allowlist and C4 caps its frames. Cannot read status (cross-origin GET, unreadable; canvas-only sessions refused).
- **A link guest** (canvas-only): `CANVAS_ONLY_REFUSED` on all relay routes; the project is `link-guests` for
  everyone anyway (DDR-253 amendment).
- **Another member B**: the relay starts as `identify()`'s subject (`relay.ts:150-158`), so B reaches only B's grant.
  B-1's intent ("no session on someone's key without their click") holds: a start needs that person's own Send
  on the main origin, and no link carries anything that starts a session any more. D-S9 (attach only your own
  session) unchanged.
- **Another tenant's cell**: the project is the cells Worker's identity of the caller (`agent-outbound.mjs:66-75`);
  a body `project` is ignored. It can neither use nor probe P's grants.
- **Probing "does account X have a key"**: `status`/`ticketFor` answer anything specific only for a current Can-edit
  member of the calling cell's own project; an unknown e-mail, a non-member and a viewer get the same `off`
  (byte-identical answer). So the only thing anyone learns is, for their own project's editors, `ready/allow/key`.
  A compromised cell learns which of its own editors saved a key — accepted, named.
- **Preserved, by name:** A-S5 (grant creation), B-1 intent (click + person binding; mechanism replaced), D-S9,
  D-S4 (60 s re-check), DDR-253 amendment gate (`link-guests` at grant, start, status, run), `CANVAS_ONLY_REFUSED`,
  C4 frame cap, `CLOUD_ELIMINATED` (relay still imports no agent code).

## 6. Changes, interfaces, tests

**Interface workers code against.**

```js
// apps/cloud/ai-grant-door.mjs — WorkerEntrypoint, exactly two public methods, no fetch
ticketFor({ project, email, provider, sessionId })
  → { ok: true, ticket } | { ok: false, reason: 'off'|'allow'|'key'|'link-guests'|'disabled'|'reopen'
                                               |'already-running'|'rate-limited'|'unavailable' }
status({ project, email })
  → { access: 'ready', providers: ['anthropic', …] } | { access: 'allow'|'key'|'link-guests'|'disabled'|'reopen'|'off'|'unavailable' }
// cells Worker, container-facing (agent-outbound.mjs ROUTES):
POST agent.internal/sessions/start  { sessionId, provider, agentToken, subject }   // body.ticket → 400
POST agent.internal/grant/status    { subject }   → the status object, answered in the cells Worker
// relay:
POST /_api/agent/start { provider } → { ok, sessionId, provider, ws } | { ok:false, reason }
GET  /_api/agent/status → { enabled, canSummon, blocked?, access, providers?, session }
```

`ticketFor` order: kill → shape → one joined query (e-mail → account → Can-edit membership of `project`) else `off`
→ audience → grant live → presence → key for provider → `startRefusal` → open-session check → budget →
`issueTicket` (now takes the cell's `sessionId`; claim `g`; `UNIQUE(session_id)` on `ai_session_tickets`,
`migrate.mjs:632`) → touch `last_used_at`/`expires_at` → audit `ai-session.ticket` actor `cell:<project>`.
`redeemTicket` re-checks `g` is live after the burn; `keyStatus` with `project` answers `revoked` without a live grant.

| Task (worker-sized) | Files owned | Done when (tests red first) |
| --- | --- | --- |
| G1 grant store + presence | `apps/cloud/migrate.mjs`, NEW `apps/cloud/ai-grants.mjs` (+test), the browser-open paths (`handoff.mjs`, `worker.mjs`, `project-admin.mjs`) | create/revoke/list/live/touch; open touches `opened_at`; an app (desktop) handoff does not |
| G2 door + handout | NEW `apps/cloud/ai-grant-door.mjs` (+test), `ai-key-handout.mjs`, `apps/cloud/worker.mjs` (export), `apps/cloud/wrangler.toml` | T1–T8 below; `handleSessionTicket` hand-off branch deleted (route answers 410) |
| G3 plane pages | `agent-start-page.mjs` → Allow page, AI keys page (grant list, Turn off, `next`), `removeKey` revokes, member-change paths delete | T9–T11 |
| G4 cells Worker | `apps/cells/agent-outbound.mjs` (+test), `apps/cells/wrangler.toml` (`AI_GRANT`) | T12–T15 |
| G5 relay | `apps/studio/agent-relay/relay.ts`, `routes/agent-relay.ts` header, relay contract note | T16–T18 |
| G6 panel | `apps/studio/client/v2/ai/cloud-chat/{cloud-chat-store.js,cloud-chat-model.js,CloudChatPanel.jsx}` (+tests), bundle rebuild `--release` | T19–T21; `check-client-boots` green |
| G7 review | `/flow:validate --security` on G1–G6 (defender + attacker), before `agentsEnabled` flips | no blocker open |

Deploy order: cloud (migration + entrypoint) → cells Worker (binding) → cell image (relay + panel). `apps/agent` needs no change.

**Tests.** T1 non-member, viewer, unknown e-mail, no grant → identical refusal, no ticket row. T2 audience → `link-guests`,
no row. T3 stale `opened_at` → `reopen`. T4 ticket binds cell `sessionId`, e-mail, `g`; reused `sessionId` refused.
T5 open session for (account, project) → `already-running`. T6 grant revoked between mint and redeem → redeem refuses
after burn. T7 `keyStatus` → `revoked` on revoked/expired grant. T8 `AiGrantDoor` prototype has exactly
`ticketFor`,`status`; status answers match an allowed-keys schema (no last4/`keyVersion`/id); console spy over every path
finds no ticket or key substring. T9 `POST /agent/allow` refused for fetch, iframe, cross-site, no Fetch-Metadata, bad CSRF,
foreign `return` (mirror the `/agent/session` suite). T10 removing the last key revokes grants; member removal/downgrade
deletes them; a missed deletion is still refused at use. T11 `next` on AI keys is rebuilt, never echoed. T12 container body
with `ticket` → 400, nothing called. T13 `ticketFor` gets the identity tenant, not a body `project`; `subject` stripped before
`AGENT`. T14 `/grant/status` never reaches `AGENT`. T15 config invariant: `AI_GRANT` bound only in `apps/cells`,
`AI_KEY_HANDOUT` only in `apps/agent`. T16 relay start uses `identify()` subject; a browser `subject`/`ticket` is ignored.
T17 start with canvas `Origin` → `cross-origin`; canvas-only session → refused (existing, re-pinned). T18 status has no
`hasKey`/`keyKnownByCell`. T19 `viewOf` for every `access` word. T20 a 410 then Send restarts and delivers the prompt once.
T21 `#agent-ticket=` in the URL is cleared and ignored; panel copy contains none of agent|relay|token|ticket|grant|session.

**Supersedes** (record as a DDR-253 amendment + kgai decision): plan Task 2.5 "Session start (owner, 2026-12-01:
control-plane hand-off)"; decision `cloud-agent-ticket-bound-to-email-click-to-start` (mechanism: ticket in the browser,
`e` checked by the relay, `relay.ts:605-613`; intent kept); A-S5 *as the per-session start gate* (kept for grant creation);
relay contract "`/sessions/start` body `{ ticket … }` from the relay" (the cells Worker now supplies it); `relay.ts` status
`hasKey: null` (`:583-587`) and the "WHO MAY START … single-use ticket" header; DDR-253 §4 *Delivery* gains "under a
standing per-project consent". `ai-key-handout.mjs` header comments 12-27 update with G2.

## 7. Panel states and copy (CONTRACT §3/§4: "AI" no article, no we/I, one action)

| `access` / state | Panel shows | Action |
| --- | --- | --- |
| `ready` | the chat only; composer "Ask AI…" | — |
| first Send / after idle | the message, then AI tag "Starting AI…" | — |
| after an idle restart | quiet divider: "AI started fresh. It doesn't remember the messages above." | — |
| `allow` | "AI here runs on your own AI key." | **Turn on AI** |
| plane Allow page | title "Turn on AI in Studio site?"; fine print "AI uses your Anthropic key while you work in this project. Anthropic bills you. Turn it off any time in Account › AI keys." | **Turn on AI** · Cancel |
| `key` | "Add your AI key to use AI here." | **Add key** |
| key removed mid-run | "Your key was removed, so AI stopped. Your work is saved." | **Add key** |
| `reopen` | "Open this project from Maude Cloud again to use AI." | **Open Maude Cloud** |
| `disabled` | "AI is turned off for your account." | **Open Account** |
| `link-guests` | existing sentence (`cloud-chat-model.js` NOTES.linkGuests); R5-S1 rewording still owed | — |
| `unavailable` / unreachable | "AI can't be reached right now. Your work is saved." | **Retry AI** |
| `already-running` (other tab) | "AI is already working for you in another tab." | — |

## 8. Open questions for the owner (recommendation first)

1. **Accept the authority delta** (§0, §4.2: a compromised cell can run AI as present grant holders, no key)? *Recommend
   yes*, with the 12 h presence rule, one session per person per project at the plane, and the e-mail on grant creation.
2. **Grant lifetime.** *Recommend 30 days since last use, sliding.* Alternative: fixed 90 days.
3. **Per provider or per project?** *Recommend per project* (all saved keys); the provider is picked in the panel.
4. **Presence window.** *Recommend 12 h, browser opens only* (desktop handoffs do not count).
5. **Start on Send, or pre-warm when the composer gets focus?** *Recommend Send only* (no container cost without intent).
6. **Context after an idle restart.** *Recommend the divider now*; replaying recent turns into the new session later.
7. **Verify**: Workers Logs / observability on `maude-cloud` and `maude-agent` records no RPC args or returns — *recommend
   a one-off check in G7* and an invariant test on the wrangler `observability` blocks.

## 9. Option B, costed (keep tickets; panel auto-continues)

Panel Start sets a per-tab `sessionStorage` nonce on the cell main origin (unreadable from canvas origins) and navigates
to the plane; on return with `#agent-ticket`, a matching nonce younger than 2 min skips the confirm card and posts the
ticket. **Security: identical to today** (a per-session click on an origin the cell cannot script; a foreign link has no
nonce and still hits the B-1 card + `e` check). **Cost:** 2 clicks and 2 full page loads per session, so again after every
10-min idle; the panel state must survive navigation (transcript persistence on the main origin); key status still needs the
§1.3 path (or stays unknown), and that path is independent of grants and could ship under B too. Recommend A; B is the
fallback if the owner answers no to question 1.
