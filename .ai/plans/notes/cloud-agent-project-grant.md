# Cloud AI: the per-project grant (spike note, rev 3, 2026-12-03)

Plan `feature-cloud-cell-agent-byok` · DDR-253 · relay contract `cloud-agent-relay-contract.md` · reviews S1/S2
(`.ai/logs/security-reviews/2026-12-0{1,2}-s*-cloud-cell-agent*`), G-D1 and **G-D2**
(`2026-12-03-g-d{1,2}-project-grant-{defender,attacker}.md`). Design note only, nothing built.
Rev 1 `d1e8acda1`, rev 2 `453d5dc48`. §12 maps every G-D2 finding to where rev 3 answers it.

## 0. Owner decisions (Michal, 2026-12-03, in chat) and the design in five lines

**Owner decisions, recorded:**
- **OD1. Grant lifetime.** 30 days since last use, renewed on use.
- **OD2. Spend.** "It seems pointless to limit on our side; let the user limit it in the provider's settings." So:
  - no token budgets, no daily hour or start caps, no per-account token ceilings;
  - the money bound is the provider's own spend limit;
  - the Allow page and Account › AI keys tell the person to set one;
  - only structural rules stay (§4).
- **OD3. No daily e-mail.** "Running now" with **End** stays in Account › AI keys. The cookie-bomb chain (G-D2 attacker C2) must be
  answered without e-mail (§6).
- **OD4. The pre-existing holes are being fixed now, in a separate change.** In this note they are **prerequisites** (§1): grant work
  cannot start before they land.

**The design:**
1. **Consent, once per project.** The person clicks once on a plane page and the plane stores a grant row. A grant is not a bearer
   string and starts nothing on its own.
2. **Proof, every Send.** The panel's credentialed `fetch` to `cloud.maude.sh/agent/p/<project>` is accepted only from that
   project's exact cell main origin, with the plane's `__Host-` session cookie. It returns an opaque 60 s, single-use proof that
   is bound in D1 to account id + project + provider + a plane-minted session id. The same path answers the status word.
3. **The ticket stays server-side.** The cells Worker turns proof + subject into today's single-use ticket (`AiGrantDoor.ticketFor`,
   bound to the cells Worker only). It refuses unless the proof's **plane account id** equals the account id the cell's
   plane-issued session carries. `AiKeyHandout.redeem` is still the one place the key leaves the plane.
4. **One live session per account + project, decided in D1 at redeem.** A new start replaces the old one. This is correctness
   (no lockout, no duplicates), not a spend limit.
5. **Every way to stop it shares fate with the way to start it.** Turn off and End live on the same URL path as the proof, so a
   cookie bomb that hides Off also stops new starts (§6).

## 1. Prerequisites: grant work starts only after these land (separate change, another worker)

| # | Hole (pre-existing) | Required state | Why the grant depends on it |
| --- | --- | --- | --- |
| **P1** | Main origin accepts service workers. Only canvas and capture refuse them (`apps/studio/server.ts:875-890`); the hub proxy does not. | Studio main listener **and** hub proxy answer `Service-Worker: script` with 403. One-time cleanup of any worker already registered on main origins is verified in Chromium and WebKit. | G-D2 attacker B1/C1: one script run on the main origin would otherwise register a worker that fetches proofs on every visit, indefinitely. |
| **P2** | The studio page has no `script-src` (`studioPageCsp`, `apps/studio/http.ts:433-447`). | Strict `script-src` (nonce/hash + `'strict-dynamic'`, no `'unsafe-inline'`, not bare `'self'` while P3 is open), plus `connect-src 'self' https://cloud.maude.sh`. | Narrows main-origin XSS, which is the main R1 actor. |
| **P3** | The static lane serves repo `.js` as executable JavaScript on the main origin (`apps/studio/static-lane.ts:14,181-185`). | Repo `.js/.mjs` on the main origin are served as `text/plain` (or not at all); they execute only on the canvas origin. | A design file, written by a co-member or by the AI, must not be a same-origin script (worker or XSS payload). |
| **P4** | Plane session cookie lacks `__Host-`; parsers take the first match and `.trim()` names (`apps/cloud/auth-routes.mjs:126-128`, `account-pages.mjs:1674`, `invites.mjs:812`, `operator-routes.mjs:140`, `mentions.mjs:294`). | `__Host-maude_session` (`Path=/`, `Secure`, `SameSite=Lax` pinned, never `None`), hard cut-over (legacy names ignored and never upgraded). One **byte-exact** parser: split on `;`, strip only ASCII SP/HTAB, ignore names that are not RFC 6265 tokens, refuse a **duplicate `__Host-` name** with 401. Legacy names are ignored without a 401 and cleared best-effort. | G-D1 X2 and G-D2 attacker S2 (Cookie Chaos whitespace bypass): otherwise Turn off can act on the wrong account. This protects today's pages too. |
| **P5** | `validProjectId` reserves `view-` but not `canvas-`, `t-` or `render` (`apps/cloud/checkout.mjs:72-80`). `agentReturnOrigin` uses a looser regex (`ai-key-handout.mjs:84,100`). | Shared grammar. `canvas-`/`t-` prefixes and `render` are reserved. `cellOriginFor` refuses any id the cells Worker would not accept as a tenant. | The proof's exact-Origin rule needs "origin ⇔ project" to be one-to-one (G-D2 defender S9, attacker S1). |

**Gates on the grant's own track** (not owned by the other worker): G0 logging (§7), G8 partial-key redaction (§7), V1 build-worker
isolation (§3).

**Where R1 stands once P1–P5 land.** A main-origin compromise no longer persists past its cause. Its reach is "while it controls
a live tab, plus ≤ 4 h for the last session it started" (§3).

## 2. Flows

**2.1 Turn on (once per project).**
- Panel state `allow` → **Turn on AI** opens `https://cloud.maude.sh/agent/p/<project>` as a top-level navigation. That page
  replaces `agent-start-page.mjs:71`, and `/agent/start?project=` redirects there with a 303.
- The page shows the project name **and id**, the owner, and "your keys it may use". It also carries the spend-limit line (§10).
- Its form posts to the same path with `op=allow` and keeps every A-S5 gate:
  - `topLevelPostGate` (`ai-key-handout.mjs:495`);
  - form content type (`:502-506`);
  - `postAllowed` CSRF (`:513`);
  - plus `recentSignIn` (`ai-keys.mjs:57,378`).
- It re-checks:
  - Can edit (`:182`), with `projects.delete_since` treated as inert;
  - the canvas-only audience (`agent-audience.mjs:38`);
  - a verified e-mail (`email_verified_at`);
  - a saved key.
- It writes the grant (`providers` = the providers with a saved key now), audits `ai-grant.create`, and sends one consent receipt
  e-mail. The receipt shows the id beside the name and contains no link that acts. It is not daily.
- It answers 303 → `<cell origin>/#ai-on`. The hash is a hint only.

**2.2 Send (every start, zero clicks).**
1. The panel sends `POST /agent/p/<project>` with `{op:'proof', provider}`, `credentials:'include'` and `application/json`
   (this forces a preflight).
2. The plane gates the request, before any D1 read:
   - `Origin === cellOriginFor(pathProject)` exactly, never pattern-matched;
   - `Sec-Fetch-Site: same-site` and `Sec-Fetch-Mode: cors`, **fail-closed if absent** (stricter than `sameSiteGate`, which admits
     a missing header, `edge.mjs:168`);
   - exactly one `__Host-maude_session`.

   The `sameSiteGate` exemption (`edge.mjs:164-170`, applied `worker.mjs:271`) covers **only** `OPTIONS` and JSON `POST` on the
   exact regex `^/agent/p/<id>$`, after the Origin check. The preflight additionally requires `Access-Control-Request-Method: POST`
   and request headers ⊆ {`content-type`}; it sends no Private-Network allow and `Max-Age` ≤ 600.

   Every answer carries `Vary: Origin` and `Cache-Control: no-store`. ACAO is built from our string and never reflected, and a
   refusal carries no ACAO.
3. The plane runs the checks: Can edit, the audience (seeing one **revokes**, §5), a live grant covering `provider`, a saved key,
   `startRefusal` (kill, per-account switch, bad-key limiter, fair use; `agent-usage.mjs:196`), and a verified e-mail. Only then
   does it spend the proof budget (10/min per **account + project**, after the gates, G-D2 D-N5).
4. It mints `sessionId` (`ses_…`, as `issueTicket` does at `:210`) and an **opaque** proof `mpf_<32 random bytes>`. Row
   `ai_start_proofs`: `id = sha256(proof)`, `account_id`, `project_id`, `provider`, `session_id UNIQUE`, `issued_at`, `expires_at`,
   `used_at`. Answer: `{access:'ready', proof, sessionId}`. No claims leave the plane.
5. Panel → `POST /_api/agent/start {provider, sessionId, proof}`. The relay requires:
   - `application/json`;
   - `Sec-Fetch-Site: same-origin`, refused if absent (the hub forwards `sec-fetch-*`, `studio-proxy.mjs:265-271`);
   - `cellOriginOk` (`relay.ts:174`) and `roleCanSummon`;
   - a session that carries a **plane account id** (H1), with `authority.mint({sid, subject, aid})`, keeping the hub audience refusal.

   It then sends `POST agent.internal/sessions/start {sessionId, provider, agentToken, subjectAccountId, proof}`. If the start
   fails, the relay revokes the agent token, as today.
6. The **cells Worker** (`agent-outbound.mjs:56`):
   - refuses a body carrying `ticket`;
   - answers `unavailable` if the binding is missing;
   - calls `AI_GRANT.ticketFor({project: <its agentIdentity() tenant, :66-75>, subjectAccountId, provider, sessionId, proof})`;
   - on `ok`, injects `ticket`, strips `proof` and `subjectAccountId`, and forwards to `AGENT`.

   The RPC cannot know its caller. `ticketFor` trusts the `project` the cells Worker passes (G-D2 D-N11), and T15 pins that no public
   path reaches `agentOutbound` or `AI_GRANT`.
7. **`ticketFor`** first burns the proof: `UPDATE ai_start_proofs SET used_at=? WHERE id=? AND used_at IS NULL AND expires_at>?`,
   requiring `changes===1`, as `redeemTicket:320-328` does. It then requires:
   - `row.project_id === project`;
   - `row.session_id === sessionId`;
   - `row.provider === provider`;
   - **`row.account_id === subjectAccountId`**.

   It re-runs the grant, audience and Can-edit checks, then calls `issueTicket(…, sessionId, a, g)`.
8. **`apps/agent`** runs the claim check as today (`session-core.mjs:310-317`) and refuses unless ticket `a` equals the agent token's
   `aid`. Then `redeem`, with `{sessionCheck: 1}`.
9. **`redeem`** burns the ticket, then runs one batch (§4), and returns the key as today.

**2.3 Status.** `GET /agent/p/<project>` as a CORS fetch, under the same gates, answers only about the cookie's own account:
`ready|allow|key|link-guests|disabled|signin|off|unavailable`, plus `providers` when `ready`. The cell has no status path to the
plane. The panel shows the AND of this word and the relay's `canSummon`/`blocked` (`relay.ts:563-593`). The plane cannot see
design-library grants or live canvas-only sessions, so the cell's audience still counts.

**2.4 Turn off, End.** Three places reach the same plane handlers. All of them are scoped `WHERE account_id = <cookie account>`, so
no id-only operation exists (IDOR, G-D2 D-N7):
- **Per project:** `/agent/p/<project>` (navigate). It shows the grant, the running session, **End** and **Turn off AI in this
  project**. The form posts `op=off|end`.
- **From the cell panel:** a CORS `POST /agent/p/<project> {op:'end'|'off'}`, same gates. Stopping is the safe direction.
- **Account-wide:** Account › AI keys lists the projects and "Running now" (every open `agent_sessions` row on the account), each
  row with **End** and **Turn off**.

Turn off sets `revoked_at`. End closes the row through `closeRows` (§4). `keyStatus({session})` ends the session within 60 s.

**2.5 No key** → `key`. The panel shows one line and **Add key**, which opens `/account/ai-keys?next=/agent/p/<project>` (rebuilt,
never echoed). After saving, the person is on the project page; one click there, once.

**2.6 Idle restart.** After 10 min idle (`session-config.mjs:94`), a key replacement, the 4 h lifetime or `session-lost`, the next
Send runs 2.2 again, invisibly, with a divider. The panel never auto-retries (D-N14: two tabs would ping-pong).

**2.7 Plane session gone** → `signin`. The panel shows **Sign in**, a top-level navigation with `next` back to the cell.

## 3. Who can still do what (R1, restated per G-D2 defender S4 and attacker B1, with P1–P5 landed)

| Actor | Can | Cannot |
| --- | --- | --- |
| Co-member canvas (canvas origin) | nothing new | set a `__Host-` cookie; reach the plane (canvas CSP `connect-src 'self' https://staticimgly.com`, `http.ts:468`; exact Origin + CORS); reach `/_api/agent/*` (`CANVAS_ONLY_REFUSED`, `access/request.ts:156-189`); register a worker (P1) |
| Hybrid local account with any e-mail (G-D1 D-B1, G-D2 A-S3) | nothing | produce a matching account id: local sessions carry no plane account id (H1), so the relay refuses, and `ticketFor` compares ids, not e-mails |
| Build worker, stolen `MAUDE_AGENT_CONTROL_TOKEN`, SSRF to `agent.internal` | mint agent tokens (the existing `agent-control.mjs` residual, again harmless without a proof) | start a session; learn any status. **V1:** the build worker is the same uid as the studio child (`canvas-build-sandbox.ts:666-674`, `infra/cell/Dockerfile:70`). If it can kill the child and bind its loopback port before respawn, it **becomes** the main origin. V1 must show that the hub authenticates its upstream, or run the worker as its own uid. Until then, it is an R1 actor. |
| **R1 actor:** code execution anywhere in P's cell container (hub, the studio child, which serves the shell **and** is the relay; the build worker unless V1 closes it) or a main-origin XSS | while **any** tab of P is open, including background and pinned tabs (no user activation can be proven server-side): fetch proofs and start sessions as that person in P on a provider P's grant covers; drive them over `/acp`; keep the **last** one alive up to 4 h after the tab closes (prompt frames count as activity, `session-core.mjs:503-511`); intercept a proof in transit (single use, 60 s, bound to one session id); keep the 30-day grant sliding by using it | get the key or a ticket (the cells Worker's start answer is `{ok, sessionId}`, T14); act in another project; run two sessions in P at once (§4); survive the fix of its cause: no worker (P1), no repo script (P3), and a fresh image plus tab reload leave nothing behind; hide from "Running now"; outlast **Reset AI in this project** (§5) |
| Compromised cells Worker | mint a ticket for a proof it is handed | mint without a proof; reach the key |
| Compromised agent Worker | as today (redeem tickets it is given; `keyStatus` names any account, `ai-key-handout.mjs:404`) | use the session-keyed check as a grant oracle |
| Plane, KEK or deploy token | everything, as today | — |

**Money (OD2).** Under R1 there is no Maude-side spend limit. The bound on the person's money is their provider's spend limit, which
the Allow page and Account › AI keys tell them to set. Two Maude-side bounds remain, and neither is a spend limit:
- one session at a time per project (§4);
- the existing fair-use cap of 200 sidecar-hours a month per account (DDR-253 §8, plan Task 2.6, `agent-usage.mjs:60`). That is a
  prior decision about **our** container cost. It stays hidden, and it still stops a runaway R1 actor after 200 hours in a month,
  as a side effect.

The existing per-session `tokenCeiling` of 100 M (`session-config.mjs:112-117`) stays as Task 2.6's runaway-loop guard. Rev 2's
lower grant ceiling is withdrawn.

## 4. What redeem enforces (structural only, per OD2)

**One open session per account + project, race-free.**
- A partial unique index: `agent_sessions(account_id, project_id) WHERE ended_at IS NULL`.
- The migration that adds it first closes any duplicate open rows through `closeRows` (D-N13).

`redeem` runs these statements in **one `DB.batch`** (one transaction) after the ticket burn. Every statement carries the same
predicate `LIVE(g)`:

```
LIVE(g) := EXISTS (SELECT 1 FROM ai_project_grants WHERE id=:g AND revoked_at IS NULL AND expires_at > :now)
```

1. `closeRows` for the open row of (account, project) `AND LIVE(g)`:
   - the `agent_usage` upsert adding its clamped seconds;
   - then the `UPDATE agent_sessions SET ended_at, seconds, end_reason='superseded'`.

   This is the same math as `closeSession` (`agent-usage.mjs:271-300`) and closes G-D2 defender S1. It matters without caps
   because the fair-use cap and the usage view read those seconds.
2. `INSERT INTO agent_sessions (…, grant_id) SELECT … WHERE LIVE(g)`.
3. Slide the grant: `UPDATE ai_project_grants SET last_used_at=:now, expires_at=:now+30d WHERE id=:g AND revoked_at IS NULL`.

The handler requires `changes===1` on statement 2 before the key leaves. A Turn off or a trigger revocation between `ticketFor` and
`redeem` therefore refuses, and because 1 and 2 share the predicate, a refused start never ends the person's live session (G-D2
D-S2, A-S4). Two concurrent redeems serialize: the later one supersedes the earlier. That is the "new start replaces old" rule, with
no lockout (G-D1 D-S7).

**`keyStatus({session})`** answers `ended` when that row is closed or its grant is revoked or expired. `apps/agent` passes
`this.#meta.sessionId` (`session-core.mjs:747-752`). **Old-caller refusal (G-D2 D-S5):**
- `redeem` refuses a ticket that carries `g` unless the caller passes `{sessionCheck: 1}`;
- `keyStatus` without `session` answers `ended` for any account + project whose open row has a `grant_id`;
- so an old agent Worker can never keep a grant session alive.

**No per-account concurrency cap.** A cap across projects would only bound an attacker holding several projects' containers or the
cells Worker at once, which means bounding volume, which is a spend cap. OD2 says no. An R1 actor in P is already held to one
session in P by the index. Fleet capacity (`max_instances`) is our availability concern and stays with the existing fair-use cap and
ops.

## 5. Revocation

**Triggers (primary).** Created in the grant migration:
- `AFTER INSERT ON project_members` → revoke any grant for that (account, project);
- `AFTER DELETE ON project_members`;
- `AFTER UPDATE OF role ON project_members WHEN OLD.role IS NOT NEW.role` → revoke. A downgrade followed by an upgrade **cannot
  revive**: every role change needs fresh consent (G-D2 attacker N10, the defender's same ask);
- `AFTER UPDATE OF account_id ON projects` (old and new owner);
- `AFTER UPDATE OF state, delete_since ON projects WHEN` the value changed → revoke all grants of the project;
- `AFTER UPDATE OF password_hash, email, google_sub, email_verified_at ON accounts WHEN OLD.x IS NOT NEW.x` → revoke every grant of
  the account;
- `AFTER INSERT` on the rows `hasCanvasAudience` counts (`canvas_grants`, `share_links`, `project_invites`, the exact predicates of
  `agent-audience.mjs:45-67`) → revoke all grants of the project. **When a canvas-only audience appears, grants end. Removing the link
  later does not bring AI back without fresh consent** (rev 2 kept them inert; G-D2 A-N10).

**Belts.**
- Seeing an audience at proof, `ticketFor` or `keyStatus` revokes too.
- Audiences only the cell sees (design-library grants, live canvas-only sessions) reach the plane through a **second, revoke-only**
  door method, `AiGrantDoor.revokeForAudience({project})`, with the project from the cells Worker's identity. The worst a compromised
  cell can do with it is turn off AI in its own project.
- The use-time `canEditProject` re-check stays as the backstop.

**Trigger durability (G-D2 D-S3, A-S5).** SQLite drops a table's triggers on `DROP TABLE`, and this repo rebuilds tables that way
(`migrate.mjs:325-345`). Three tests guard it:
- (a) a migration-chain test: after the **full** chain, `sqlite_master` lists every trigger above, and fixture writes revoke;
- (b) a lint test: a migration that drops `project_members`, `projects`, `accounts` or an audience table must re-create its triggers
  in the same version;
- (c) a grep test banning `REPLACE INTO` / `INSERT OR REPLACE` on those tables (a REPLACE delete fires no DELETE trigger with
  `recursive_triggers` off; none exists today), plus a pin that project purge stays an UPDATE (`project-admin.mjs:989`).

D1 trigger support is unproven in this repo (no `CREATE TRIGGER` exists yet). **G1 step 1** proves it on local and staging D1. If it
fails, the fallback is explicit hooks at every writer below, plus a writer-grep test.

| Path | Where | Grant | Live session |
| --- | --- | --- | --- |
| Invite accept / join | `access-forward.mjs:284`, `invites.mjs` | INSERT/UPDATE trigger | n/a |
| People page remove / role | `project-routes.mjs:395-405` (live revoke `:415`, `membership.mjs:68,90`) | trigger | cell per frame; `keyStatus` ≤ 60 s |
| API remove / role | `access-forward.mjs:863,869` | trigger | same |
| Ownership transfer | `access-forward.mjs:1098-1112` | trigger | same |
| Project-wide link members | `links.mjs:99,169` | trigger | same |
| Canvas-only link, grant or invite created | `links.mjs`, `canvas_grants`, `project_invites` | **revoke** (audience trigger + belts) | cell at once; plane ≤ 60 s; the R5-S1 residual stays |
| Paused, or scheduled for deletion | `canEditProject` (`:194`) + `delete_since` inert, and the trigger on `delete_since` | inert / revoke | ≤ 60 s |
| Password reset | `auth-routes.mjs:437` → `accounts.mjs:148`, then `:453` | trigger | ≤ 60 s |
| Sign out (this browser) | `auth-routes.mjs:487-501` | none; new proofs stop in that browser | runs to idle or End |
| Sign out everywhere (operator) | `operator-actions.mjs:843-868` | explicit revoke-all | ≤ 60 s |
| E-mail change / Google link | none exists today (only anonymization, `account-pages.mjs:2126`) | trigger | — |
| Account deletion | `account-pages.mjs:2064-2128` (anonymizes; **no cascade**) | explicit `DELETE` in that batch, and the trigger | fails closed |
| Key removed | `ai-keys.mjs:262-280` | one `DB.batch`: delete the key, revoke grants with no provider left | D-S4 ≤ 60 s |
| Key replaced | `putKey` (`ai-keys.mjs:191`) | kept (R2) | D-S4 ≤ 60 s; next Send restarts |
| Turn off, End | §2.4 | `revoked_at` / `closeRows` | ≤ 60 s |
| **Reset AI in this project** (project owner or operator) | new, on the project page | revoke every grant of the project | ≤ 60 s |
| Expiry | 30 days unused (OD1) | `allow` | n/a |
| `agentsEnabled`, `AI_AGENT_KILL`, `AGENT_KILL`, `AI_GRANT_KILL` | `agent-usage.mjs:95`, `ai-key-handout.mjs:148`, apps/agent env, new | refused | ≤ 60 s, or at once in the agent Worker |

## 6. Off that stays reachable (G-D2 attacker C2, without e-mail per OD3)

The attack: any same-site page can set cookies with `Domain=maude.sh` (or `cloud.maude.sh`) on chosen paths until requests on those
paths exceed the edge header limit. The edge then answers 400 before the Worker runs.

**The answer.**
1. **Fate-sharing path.** Proof, status, per-project Turn off and End are all `/agent/p/<project>` (§2). Cookie scoping is by path
   prefix only; method, body and query do not matter. So a bomb that makes Off unreachable for P also makes **new starts in P fail**.
   The attacker cannot keep spending and block the stop at the same time. A bomb on `/` stops everything.
2. **Byte-exact parsing (P4).** Whitespace-prefixed or non-token names are ignored, so a toss cannot become a duplicate that 401s the
   real session.
3. **End and Turn off from the cell panel** as well (CORS, same path). This helps against a bomb that hides `/account/*`, but not
   against an R1 actor that controls the panel.
4. **Account-wide** "Running now" on `/account/ai-keys` is a convenience; it is not the guaranteed lever.

**What remains.**
- A bomb on `/agent/p/<P>` while a session is live leaves that session running until its idle end, its 4 h lifetime, or a key rotation
  at the provider, whichever comes first.
- Under R1 the live session can be kept active, so the bound is the 4 h lifetime. In that window the person's levers are the provider
  console, or clearing cookies for `maude.sh` in the browser.
- The site-wide cookie bomb is pre-existing. The long-term fix is canvas origins on their own registrable domain; that is the C4
  revisit already in DDR-253.

## 7. Key-leak analysis (rev 3)

| Place | Rev 3 | Why not |
| --- | --- | --- |
| Browser: plane pages | last4 on AI keys; ids, dates and names elsewhere | `listKeys` (`ai-keys.mjs:162`) |
| Browser: cell main origin | an opaque proof for ≤ 60 s, plus a session id. No claims, no account id (G-D2 D-N4, A-N3). No ticket, no hand-off fragment. | a proof is not redeemable for a key and reveals nothing |
| Canvas frames | nothing | §3 row 1 |
| Status answer | an enum + providers, about the cookie's own account | T8 schema |
| Cell container | the proof transits the relay once | the ticket is injected after the request leaves; the start answer carries no ticket (T14) |
| Cells Worker | proof in, ticket out, for one call | no body logging, fixed words (avoid `apps/cells/worker.mjs:138,173` `err.stack` in new code) |
| Agent DO, sidecar, model | unchanged | DDR-253 B0 |
| Provider error bodies | 401/403 dropped whole (`egress-gate.mjs:654-657`); a whole-key echo in other bodies is redacted (`:668`) | **G8 is now a gate for `agentsEnabled`** (G-D2 D-N1): R1 lets an attacker drive sessions on the person's key, so a **partial** echo in a 4xx/429 body would reach that attacker. Redact key-shaped runs and `key.slice(0,12)`, with a test. |
| D1 | grants, proofs, session columns; no key material, and the proof is stored only as its hash | — |
| Logs (**gate G0**) | `invocation_logs = false` on `maude-cloud` and `maude-cells` (today they have no `[observability.logs]` block: `apps/cloud/wrangler.toml:176-178`, `apps/cells/wrangler.toml:219-221`) and on `maude-agent` (`:142-143`). No `[observability.traces]`, no `tail_consumers`, no `logpush`. The zone's Logpush and Log Explorer fields exclude `Cookie` and bodies. | T24 config test. One staging redeem, then a Logs search for the test key's substring, `mat_`, `mpf_`, `maude_session=` and `Cookie`. The replacement telemetry is the existing fixed-word `console` lines. |
| Exception text | every new door wraps everything and answers fixed words | T8 injects throws |
| E-mail | the consent receipt only: id + name + provider, no last4, no acting link (G-D2 A-N7) | to the account's own address |

## 8. Identity binding: plane account id (G-D2 attacker S3, defender N9) — task H1

- The plane's project token gains `aid`, the account id (`cell-token.mjs:85`; `accessClaims`, `cloud-identity.mjs:232`).
- The hub stores `aid` on the session **only** when it is created by the plane-token exchange. Local and legacy sessions have none.
- The proxy forwards it as `x-maude-account`. The `x-maude-` prefix is stripped from client copies (`studio-proxy.mjs:18,337`).
- The relay requires it; the agent token carries it; `ticketFor` and `apps/agent` compare **ids**. The e-mail is for display only.
- Old tokens (no `aid`) fail closed. A person re-opening the project through Maude Cloud gets a new token, which is the normal flow
  and at most 12 h away.

## 9. Interfaces, tasks, tests, supersedes

```js
// plane, one path per project; CORS only from cellOriginFor(<project>) exactly
GET  /agent/p/<project>   navigate → the project page | cors → {access, providers?}
POST /agent/p/<project>   form (top-level, CSRF): op=allow|off|end|reset | cors JSON: {op:'proof'|'off'|'end', provider?}
                          proof → {access:'ready', proof:'mpf_…', sessionId}
// apps/cloud/ai-grant-door.mjs — WorkerEntrypoint, TWO public methods, no fetch
ticketFor({project, subjectAccountId, provider, sessionId, proof}) → {ok:true, ticket} | {ok:false, reason}
revokeForAudience({project}) → {ok}
// AiKeyHandout surface unchanged; redeem(ticket, {sessionCheck}); keyStatus({…, session})
// relay: POST /_api/agent/start {provider, sessionId, proof}
```

| Task | Files owned | Done when |
| --- | --- | --- |
| **G0** logging gate | 3 × `wrangler.toml`, NEW `scripts/test/worker-observability.test.mjs` | T24 + the staging search recorded |
| **G8** partial-key redaction | `apps/agent/egress-gate.mjs` | partial-echo test |
| **V1** build-worker isolation | `canvas-build-sandbox.ts`, hub upstream check, Dockerfile | the port-takeover test is refused, or the worker runs as its own uid |
| G1 grant store, proofs, triggers | `migrate.mjs`, NEW `ai-grants.mjs` | D1 triggers proven, T9, T9b |
| G2 door + handout | NEW `ai-proof.mjs`, NEW `ai-grant-door.mjs`, `ai-key-handout.mjs`, `agent-usage.mjs` (`closeRows`), `edge.mjs` exemption, `worker.mjs`, `wrangler.toml` | T1–T8 |
| G3 plane pages | `agent-start-page.mjs` → `/agent/p/<project>`, AI keys page (Running now, End, Turn off, `next`), `ai-keys.mjs` batch | T10–T12 |
| H1 account-id binding | `cell-token.mjs`, `cloud-identity.mjs`, hub session store + `studio-proxy.mjs`, `agent-token.mjs` | T3, T17 |
| G5 agent Worker | `session-core.mjs` (session in `keyStatus`, `sessionCheck`, `a` vs `aid`) | T16 |
| G4 cells Worker | `agent-outbound.mjs`, `apps/cells/wrangler.toml` | T13–T15 |
| C2 cell `__Host-maude_studio` (belt; X1 is already closed by the id binding) | §6-rev-2 hub list (`browser-auth.mjs:56,64-76,87,93,579,650`, `server.mjs:2697,4357`, `routes-v2/share.mjs:161`, `studio-proxy.mjs:148`, `cell-config.mjs:419,429`) + scripts/e2e (`scripts/dev/local-agent-smoke.mjs`, `scripts/dev/admin-e2e/hub-scenarios.mjs`, `scripts/v2-verify/p84-up.mjs`, `apps/desktop/e2e/{wdio.parity.conf.ts,share-roles/*,multiplayer/surface.e2e.ts}`) | T22; keep the legacy `maude_canvas*` names under `HUB_INSECURE_HTTP=1` (`studio-proxy.mjs:127-133`) |
| G6 relay, G7 panel | `relay.ts`, `routes/agent-relay.ts`, relay contract; `cloud-chat-*`, bundle `--release` | T17–T21, `check-client-boots` |
| G9 review | `/flow:validate --security`; re-run X1–X3 and C1–C2 red-first | no blocker |

**Order:**
1. P1–P5 (other worker).
2. G0, G8, V1.
3. Plane: G1, G2, G3, plus H1's mint side. `redeem` refuses `g`-tickets without `sessionCheck`.
4. **G5 agent before G4 cells** (G-D2 D-S5).
5. Hub H1, C2, G6, G7 in the cell image.
6. G9.
7. `agentsEnabled`.

**Tests (red first):**
- **Plane gates.**
  - T1: the proof, status and preflight refuse (before any D1 read): a wrong Origin, `null`, `canvas-<p>`, `x-<p>`, `t-<p>`,
    `render`, `<p>.cloud.maude.sh.evil`, an uppercase host, a missing or wrong `Sec-Fetch-*`, non-JSON, a duplicate `__Host-` cookie,
    and a preflight asking for other methods or headers.
  - T1b: `POST /agent/p/x` (form), `/account/*` and `/auth/login` with `Sec-Fetch-Site: same-site` stay 403.
  - T2: viewer, non-member, no grant, a provider outside the grant, an unverified e-mail, `delete_since` → no proof row; the budget is
    not spent.
- **`ticketFor`.**
  - T3: refuses another account id (including a hybrid local account with the same e-mail), a reused proof, the wrong
    project/session/provider, an expired proof, and two concurrent burns (exactly one ticket).
  - T4: the door's prototype has exactly `ticketFor` and `revokeForAudience`.
- **Redeem.**
  - T5: two concurrent redeems → one open row; the older is `superseded`, with seconds counted (2 h → +7200 in `agent_usage`).
  - T6: Turn off between ticket and redeem → no row, and the person's live session stays untouched.
  - T7: an old-shape `keyStatus` (no `session`) on a grant session never answers `active`; a `g`-ticket without `sessionCheck` is
    refused.
- T8: answer schemas; injected throws leak no `mat_`, `mpf_` or key bytes.
- **Revocation.**
  - T9: every §5 trigger, including downgrade → upgrade (no revival), INSERT, the audience insert, and a link removed after
    (no revival).
  - T9b: the migration-chain, DROP-TABLE-lint and REPLACE-ban tests.
  - T10: account deletion and the one-batch key removal.
- **Pages.**
  - T11: `op=allow` needs `recentSignIn` plus the A-S5 suite.
  - T12: End/Off scoped to the cookie account (an id belonging to someone else does nothing); Reset is owner-only.
- **Cells Worker.**
  - T13: a body with `ticket` → 400; a missing binding → `unavailable`.
  - T14: the tenant comes from identity; `proof` and the id are stripped; no ticket in the answer.
  - T15: binding invariants; no public path reaches `agentOutbound` or `AI_GRANT`.
- T16: `apps/agent` refuses ticket `a` ≠ the token's `aid`.
- **Relay.**
  - T17: refuses non-JSON, a missing `Sec-Fetch-Site`, a canvas Origin, and a session without `aid`.
  - T18: the hub's `link-guests` AND the plane's `ready` → `link-guests`.
  - T19: no `hasKey`.
- **Panel.**
  - T20: `viewOf` for every word; a 410 then Send restarts once, with no auto-retry.
  - T21: `#agent-ticket` is ignored; the banned words are absent.
- **Cookies.**
  - T22: a duplicate `__Host-` → 401; two legacy duplicates → still authenticated on `__Host-`; a U+00A0- or U+2000-prefixed name is
    ignored.
  - T23 (WebKit/desktop e2e): a canvas `Domain=` toss changes nobody's identity, and the plane cookie is sent on the cell's
    credentialed fetch.
- T24: the observability invariant.

**Supersedes** (record as a DDR-253 amendment plus kgai decisions):
- plan Task 2.5's control-plane hand-off;
- decision `cloud-agent-ticket-bound-to-email-click-to-start` (mechanism replaced by the proof's account id = the session's `aid`;
  intent kept);
- A-S5 as the per-session gate (kept for consent);
- relay contract `/sessions/start {ticket}`;
- `relay.ts:583-587` `hasKey:null`;
- the `agent-control.mjs` header residual (restated);
- DDR-253 §4 *Delivery* (now: standing per-project consent + a per-start browser proof).

**Not superseded:**
- the fair-use cap (DDR-253 §8, Task 2.6);
- the 100 M runaway guard.

**Withdrawn from rev 2 (by OD2 and OD3):**
- the per-account cap of 2, the daily per-grant budget, the 5 M grant ceiling;
- the daily e-mail;
- the HMAC proof format (now opaque);
- `/agent/proof` and `/agent/status` as separate paths.

## 10. Panel states and copy (CONTRACT §3/§4)

| State | Panel | Action |
| --- | --- | --- |
| `ready` | the chat only; composer "Ask AI…" | — |
| starting | "Starting AI…" | — |
| after a restart | divider "AI started fresh. It doesn't remember the messages above." | — |
| `allow` | "AI here runs on your own AI key." | **Turn on AI** |
| project page (plane) | "Turn on AI in Studio site?" · "Project studio-site, owned by Tereza. AI can use your Anthropic key while you work here." · **"Set a spend limit in your Anthropic account. Maude doesn't limit it."** | **Turn on AI** · Cancel |
| Account › AI keys (top line) | "Your provider bills you directly. Set a spend limit there." | — |
| `key` | "Add your AI key to use AI here." | **Add key** |
| `signin` | "Sign in to Maude Cloud to use AI." | **Sign in** |
| superseded here | "AI stopped here because it started again in Studio site somewhere else. Your work is saved." | — |
| key removed mid-run | "Your key was removed, so AI stopped. Your work is saved." | **Add key** |
| turned off (by you, a role change, a link, a reset) | "AI is off in this project." | **Turn on AI** |
| panel menu (any state with a grant) | — | **Turn off AI here** |
| `disabled` | "AI is turned off for your account." | **Open Account** |
| `link-guests` | existing NOTES.linkGuests (R5-S1 rewording still owed) | — |
| `unavailable` | "AI can't be reached right now. Your work is saved." | **Retry AI** |

## 11. Residuals the owner must accept

- **R1.** Code execution anywhere in project P's cell container, or a main-origin XSS, can start and drive AI sessions as a person
  who turned on AI in P.
  - Scope of "anywhere in the container": the hub, the studio child, and the build worker until V1 closes.
  - When: while any tab of P is open, including background tabs, and for up to 4 h after, for the last session.
  - Limits: one session at a time, only in P, never the key, always visible in Running now, and gone once the cause is fixed (P1, P3).
  - Today the same code also needs one click on a plane page.
- **R2.** A replaced key for the same provider keeps the grant (DDR-253 §4).
- **R3.** **No Maude-side money limit** (OD2). The person's provider spend limit is the only bound. Under R1 an attacker can spend up
  to that limit before the person notices in Running now or at the provider. The fair-use cap bounds our container hours, not their
  money.
- **R4.** R5-S1 (judging the audience at share time) is still owed. The audience-revokes-grant rule removes the "remove the link and
  AI is back" half.
- **R5.** P4's cut-over signs everyone out of the plane once.
- **R6.** A cookie bomb on `/agent/p/<P>` during a live session leaves it running for up to 4 h (§6). The levers are the provider
  console or clearing site cookies. The structural fix is a separate registrable domain for canvases.

**Open questions (recommendation first):**
1. Accept R1, R3 and R6? *Yes.* Option B (§13) is the fallback.
2. Consent receipt e-mail when AI is turned on (not daily): *keep.* It is the only signal that a stolen plane session granted
   something.
3. Who may use "Reset AI in this project": *the owner and the operator.*
4. Context after an idle restart: *divider now; replay later.*

## 12. G-D2 findings: where each is answered

**Attacker:**
- **B1 / C1** (service-worker persistence): P1–P3 are prerequisites; R1 is restated (§3, §11); plus Reset (§5).
- **S1** (project in path, reserved names): `/agent/p/<project>` + exact Origin (§2.2); P5.
- **S2** (Cookie Chaos, cookie bomb): P4 byte-exact parsing (prerequisite) + the fate-sharing Off (§6).
- **S3** (bind on account id): H1 (§8) + verified e-mail.
- **S4** (spend): OD2 drops caps; one-session race fixed in SQL (§4).
- **S5** (trigger holes): INSERT, REPLACE, purge and `WHEN` triggers + tests (§5).
- **N1, N2:** §3. **N3:** opaque proof. **N4:** fail-closed Fetch Metadata. **N5:** `no-store`, `Vary`, no Private-Network allow.
  **N6:** G0 covers zone logs. **N7:** receipt with id, no links. **N8:** Turn off beside End. **N9:** `SameSite=Lax` pinned (P4).
  **N10:** the audience revokes.

**Defender:**
- **S1** (hours accounting): `closeRows`. **S2** (cap races): the one-session race in SQL; other caps withdrawn.
- **S3** (trigger durability): durability tests. **S4** (R1 too narrow): R1 restated, V1.
- **S5** (deploy order): G5 before G4 + old-caller refusal. **S6** (duplicate-cookie DoS): duplicates refused only on `__Host-`.
- **S7** (per-account ceiling): withdrawn per OD2, named as R3. **S8** (same-site gate): exact `edge.mjs` exemption.
- **S9** (reserved names): P5.
- **N1:** G8 is a gate. **N2:** G0 scope. **N3:** burn-first on the hash. **N4:** opaque proof. **N5:** budget per account + project,
  after the gates. **N6:** T23. **N7:** IDOR scoping. **N8:** `delete_since`. **N9:** H1. **N10:** the session id is checked in
  `ticketFor`, and a failed start revokes the agent token.
- **N11:** wording fixed (§2.2). **N12:** C2 lists; correction: the studio *does* read one cookie, the desktop-only `maude_k_*` in
  `apps/studio/shell/api-key.ts:264`, which is out of scope. **N13:** duplicate rows closed before the index. **N14:** no auto-retry,
  and the copy names the project.

## 13. Option B, costed (keep tickets; the panel auto-continues)

**How it works:**
1. The panel's Start sets a per-tab `sessionStorage` nonce.
2. It navigates to the plane.
3. On return with `#agent-ticket`, a matching nonce younger than 2 min skips the confirm card.

**Security:** identical to today. Every session needs one click on a plane page, which main-origin code cannot click
(`frame-ancestors 'none'`).

**What it still needs:** P1–P5, §4's supersede (lockout) and §2.3's CORS status.

**Cost:** 2 clicks and 2 page loads per session, repeated after every 10-min idle, plus transcript persistence across the navigation.

**Recommendation:** A, with R1, R3 and R6 accepted; B if not.
