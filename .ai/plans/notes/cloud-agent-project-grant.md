# Cloud AI: the per-project grant (spike note, rev 5, 2026-12-03)

Plan `feature-cloud-cell-agent-byok` · DDR-253 · relay contract `cloud-agent-relay-contract.md` · reviews S1/S2
(`.ai/logs/security-reviews/2026-12-0{1,2}-s*-cloud-cell-agent*`), G-D1 through **G-D4**
(`2026-12-03-g-d{1,2,3,4}-project-grant-{defender,attacker}.md`). This is a design note only; nothing in it is built.
Earlier revs: 1 `d1e8acda1`, 2 `453d5dc48`, 3 `2f9b2576a`, 4 `90e50e6ed`. §13 maps G-D3 and §14 maps G-D4 to where each item is answered.
The prerequisites P1–P6 merged on main in `9a7cd22c2`; §1 now describes what that code actually does.

## 0. Owner decisions (Michal, 2026-12-03, in chat) and the design in five lines

**Owner decisions:**
- **OD1. Grant lifetime.** 30 days since last use, renewed on use.
- **OD2. Spend.** "It seems pointless to limit on our side; let the user limit it in the provider's settings." That means:
  - no token budgets, no daily caps, no per-account ceilings;
  - only structural rules stay (§4);
  - the copy names each provider's real hard lever (§10, G-D3 D-SF4).
- **OD3. No daily e-mail.** "Running now" with **End** stays in Account › AI keys. The guaranteed **Turn off** works without e-mail (§6).
- **OD4. Pre-existing holes are prerequisites.** A separate change, owned by the hardening worker, fixes them. Grant work starts only
  after they land (§1).

**The design in five lines:**
1. **Consent, once per project.** One click on a plane page. The grant is a D1 row, not a bearer string, and it starts nothing on its own.
2. **Proof, on every Send.**
   - The panel's credentialed CORS fetch goes to `cloud.maude.sh/agent/p/<project>`.
   - The plane accepts it only from that project's exact cell main origin, carrying the plane's `__Host-` cookie.
   - The answer is an opaque, single-use proof, valid 60 s, bound in D1 to account id + project + provider + a plane-minted session id.
3. **The ticket stays server-side.** The cells Worker turns the proof into today's single-use ticket (`AiGrantDoor.ticketFor`).
   `AiKeyHandout.redeem` is still the one place the key leaves the plane.
4. **One live session per account + project, decided in D1 at redeem.** A new start replaces the old one.
5. **Stopping never depends on the browser the attacker controls.** "Turn off from another device" is the guaranteed lever. A root-path
   Off is the in-browser lever of last resort (§6).

## 1. Prerequisites. P1–P6 merged (`9a7cd22c2`); P7 and V1 are in progress. Grant work waits for all of them.

**What landed, read from the merged code:**

| # | Landed state (`9a7cd22c2`) | Still owed (owner of the fix) |
| --- | --- | --- |
| **P1** Service workers | Any request carrying `Service-Worker` gets a fixed, self-removing worker (`activate` → `registration.unregister()`), not a 403. This happens before every route in the hub (`apps/hub/src/server.mjs`) and the studio (`apps/studio/server.ts`). No `Clear-Site-Data` is sent, so per-viewer state survives. Pins: `apps/hub/test/no-service-worker.test.mjs`, `apps/studio/test/main-origin-no-service-worker.test.ts`. | The same answer in the **cells Worker**, ahead of the container: P7. |
| **P2** Studio page CSP (`studioPageCsp`, `http.ts:~433-460`) | A fresh nonce per response. `script-src 'nonce-…' 'strict-dynamic' 'wasm-unsafe-eval'`, plus `worker-src 'none'`, `object-src 'none'`, `base-uri 'none'`. Never `'self'`. | **No `connect-src` yet**: the shell's peers are not listed. Owed, not a gate. When it lands it must include `https://cloud.maude.sh` for the proof fetch. |
| **P3** No repo-derived JavaScript on the main origin | `static-lane.ts`: an allowlist (`MAIN_ORIGIN_REPO_TYPES`) of types no browser executes. Any other known type becomes `text/plain`, an unknown one `application/octet-stream`. Built canvases are served as text on the main origin (`http.ts`). Pins: `main-origin-repo-types.test.ts`, `main-origin-documents.test.ts`. | That `CLIENT_DIR`/`DIST_DIR` are root-owned, read-only to the studio child's uid, and that autobuild is off in the cell image (`MAUDE_NO_AUTOBUILD=1`), per G-D4 A-N10: V1. |
| **P4** Plane cookie | `apps/cloud/cookies.mjs`: `__Host-maude_session` with a hard cut-over (legacy `maude_session` is never read). Byte-exact token-only names. Only a duplicate of the session name is refused. Hub readers are byte-exact too (`apps/hub/src/cookies.mjs`). Pin: `session-cookie.test.mjs`. | — |
| **P5** Project ids | `checkout.mjs`: `RESERVED_ID_PREFIXES = ['view-','canvas-','t-']` plus `render`. Pin: `reserved-project-ids.test.mjs`. | (a) `cellOriginFor`/`agentReturnOrigin` still use their own `PROJECT_RE` (`ai-key-handout.mjs:74-100`). G2 switches them to `validProjectId`, so the proof endpoint refuses reserved ids. (b) The one-shot sweep of **existing** ids that now count as reserved is not in the merge; it is owed by G1. |
| **P6** Cache policy at the hub | `cacheSafeHeaders` (`studio-proxy.mjs:1389`), on the main lane only. HTML and type-less answers get `no-store`. Anything that can run or style, at a non-content-addressed path, gets `no-cache`. **Passive media and content-addressed names keep the child's own policy.** Validators (`ETag`/`Last-Modified`) still pass through, and conditional requests are still forwarded. Pin: `proxy-cache-safety.test.mjs`. | **P7.** |

**P7 (new, in progress separately): validators and the cells Worker own the cache.** This closes G-D4 attacker B1′ and defender SF-2.
The acceptance criteria the grant depends on:
1. **No validator replay.** The hub strips `ETag` and `Last-Modified` from every main-origin child response and never forwards
   `If-None-Match`/`If-Modified-Since` to the child. Any revalidation is answered by a hop that computed a **strong** validator from the
   bytes it streamed itself.
2. **The cells Worker overrides cache policy on every `<p>.cloud.maude.sh` main-origin response**, outside the container, so a hub
   compromise is covered too:
   - HTML gets `no-store`;
   - anything that can run or style gets `no-cache` with a cells-Worker-computed strong ETag;
   - a content-addressed name may keep a long lifetime **only if** the cells Worker verifies that the name's hash matches the bytes.
     Otherwise it is treated as `no-cache` (today's hub exemption trusts the child's name).
3. The cells Worker also gives the P1 self-removing-worker answer to `Service-Worker` requests.
4. **The Reset tracker is checked here** (§6): the cells Worker, not the hub, decides when to send `Clear-Site-Data`.

**Red-first tests the grant gate re-runs:**
- the child answers 200 with body X and `ETag: E`, then the clean child answers 304 to `If-None-Match: E` → the browser executes the clean bytes;
- the hub answers `max-age=31536000, immutable` → the browser receives `no-store`;
- an immutable content-addressed name whose bytes don't match its hash → `no-cache`.

**V4 (new, with P7): storage audit (G-D4 A-N3).**
- Scope: the 19 main-origin `localStorage` keys and the `maude-stills` IndexedDB (`client/v2/shell/still-store.js`).
- Goal: an R1 actor can write these, and a clean shell reads them after the fix. Each one is shown never to reach a script, HTML or URL
  sink, or is validated on read.
- Until V4 passes, R1's persistence claim is "none in cache; storage not yet audited".

**On the grant's own track, each a hard gate before `agentsEnabled`:**
- **G0**, logging (§7);
- **G8**, provider error bodies, including errors inside a 200 stream (§7);
- **V1**, build-worker isolation;
- **C2**, `__Host-maude_studio` on cloud cells. It is not in the merge: the hub must pick the cookie name from its public URL, because
  http/localhost self-hosts cannot use `__Host-`. The gate is that every **cloud cell** (https public URL) uses `__Host-maude_studio`,
  while self-hosts keep the legacy name. The cloud AI runs only on cloud cells.

**V1 (hard gate). Spike: `.ai/plans/notes/cell-build-worker-isolation.md`, in progress.** The build worker runs as the child's uid
(`canvas-build-sandbox.ts:666-674`, `infra/cell/Dockerfile:70`). A same-uid process can read `/proc/<pid>/environ` of the hub and the
child, which exposes `MAUDE_PROJECT_TOKEN_KEY` and any upstream secret, and it can signal them (G-D4 D-SF-1). V1 passes only with:
- (a) its own uid, no signal reach, and no read access to the hub's or the child's `/proc`. That means `hidepid`, or
  `PR_SET_DUMPABLE=0` in the hub and the child;
- the cell image's `CLIENT_DIR`/`DIST_DIR` root-owned and read-only (A-N10);
- tests: `/proc/<hub>/environ` is unreadable, `kill -0 <child>` fails, and a port takeover fails.

"The hub authenticates its upstream" alone is **not** V1, unless its secret is unreadable to that uid.

## 2. Flows

### 2.1 Turn on (once per project)

**Entry.** Panel state `allow` → **Turn on AI**. The panel opens `https://cloud.maude.sh/agent/p/<project>` top-level, with
`rel=noopener`. `/agent/start?project=` 303s there only for a P5-valid id; the query is never echoed (D-SF8).

**Dispatch on the shared path, before anything else (G-D3 D-SF2, A-S4).** On `Sec-Fetch-Mode`:

| `Sec-Fetch-Mode` | Branch | What it serves | Rules |
| --- | --- | --- | --- |
| `navigate` | HTML and form | GET: the page. POST: `op ∈ {allow, off, end, reset}`. | POST needs `application/x-www-form-urlencoded` exactly, `topLevelPostGate` (`ai-key-handout.mjs:495`) and `postAllowed` (`:513`). Answers **never** carry ACAO. |
| `cors` | JSON | `op ∈ {proof, off, end}` and the status GET only. | POST needs `application/json` exactly (an urlencoded or `text/plain` POST from the cell Origin is a simple request with no preflight → 403). |
| anything else (`no-cors`, `same-origin`, absent) | — | nothing | one uniform 4xx (A-N2) |

- **`allow` and `reset` exist only on the navigate branch.**
- Every navigate GET (`/agent/p/*`, `/?ai=off`, `/agent/start`) has no side effects. A request carrying `Sec-Purpose` (prefetch or
  prerender) gets the uniform 4xx (G-D4 A-N9).
- `POST /` (§6) is not in any `sameSiteGate` exemption and needs `topLevelPostGate` + `postAllowed` (D-N6).
- Browsers without Fetch Metadata (Safari < 16.4, some embedded views) get the 4xx here. Account › AI keys (CSRF-only `postAllowed`)
  still works for them, so the guaranteed lever survives. T23 records the minimum versions (G-D4 D-N6, A-N8).

**Click gate against DoubleClickjacking (G-D4 A-S2).** The plane pages have no JS (`default-src 'none'`), so the gate is JS-free. It
applies to **Turn on AI**, **Reset AI in this project** and **Turn off everywhere**:
- **Delayed reveal.** The action button is `visibility:hidden` and becomes visible through a CSS animation
  (`animation: reveal 0s 700ms forwards`, allowed by the existing `style-src 'unsafe-inline'`). The second click of a double-click lands
  ~100–300 ms after the page swap and hits nothing. Unlike a hover gate, this works on touch.
- **A required checkbox for consent only.** Turn on AI's form has `<input type=checkbox name=confirm required>` ("Let AI use my keys in
  Studio site"), placed away from the button. The browser refuses to submit it unchecked, and the server refuses a POST without
  `confirm=1`, so a single click cannot both tick the box and submit.
- Test: the button is not hit-testable at first paint, and an Allow POST without `confirm` writes no row.

With this gate, rev 4's "R1 cannot create a grant" becomes "**cannot create a grant without the person's deliberate tick and click on
the plane page**". That is the honest form, because a person who means to click can still be talked into it.

**The page itself.**
- Can-edit is checked first, so a non-member never sees the name or owner (`agent-start-page.mjs:108-118`, A-N2).
- It shows the project name, its id, the owner, "your keys it may use", and the per-provider spend line (§10). It also says "You can
  turn this off from any device in Account › AI keys" (D-SF1).
- Plane `/agent/p/*` pages send `Cross-Origin-Opener-Policy: same-origin` (D-N6).

**`op=allow`.**
- Adds `recentSignIn` (`ai-keys.mjs:57,378`).
- Re-checks Can edit (with `delete_since` inert), the audience (`agent-audience.mjs:38`), `email_verified_at`, and that a key exists.
- Writes the grant (`providers` = the providers with a saved key now) and audits it.
- Sends **one consent receipt e-mail**: id + name + provider, the "turn off from any device" sentence, no acting link, no last4.
- Answers 303 → `<cell origin>/#ai-on` (a hint only).

### 2.2 Send (every start, zero clicks)

1. **Panel.** `POST /agent/p/<project>` with `{op:'proof', provider}`, `credentials:'include'` and `application/json`.
2. **Plane gates, before any D1 read.**
   - `Origin === cellOriginFor(pathProject)` exactly;
   - `Sec-Fetch-Site: same-site` and `Sec-Fetch-Mode: cors`, refused if absent;
   - exactly one `__Host-maude_session`.

   The `sameSiteGate` exemption (`edge.mjs:164-170`, applied `worker.mjs:271`) covers only `OPTIONS` and JSON `POST` on
   `^/agent/p/<P5 id>$`, after the Origin check. The preflight additionally requires `Access-Control-Request-Method: POST` and request
   headers ⊆ {`content-type`}. It allows no Private-Network access and sets `Max-Age` ≤ 600. Every answer carries `Vary: Origin` and
   `no-store`; ACAO is built from our string, and a refusal carries none.
3. **Plane checks.** Can edit, the audience (if seen, it revokes, §5), a live grant covering the provider, a saved key, `startRefusal`
   (`agent-usage.mjs:196`), a verified e-mail, and a **runtime trigger-presence check** (§5). Then the proof budget is spent: 10/min per
   account + project, after the gates. It is racy (`spendBudget`, `ai-key-handout.mjs:157-175`) and is a throttle, not a bound (D-N4).
4. **Mint.** `sessionId` (`ses_…`) and an opaque proof `mpf_<32 random bytes>`. Row `ai_start_proofs`: `id = sha256(proof)`,
   `account_id`, `project_id`, `provider`, `session_id UNIQUE`, `issued_at`, `expires_at`, `used_at`.
5. **Relay.** Panel → `POST /_api/agent/start {provider, sessionId, proof}`. The relay requires:
   - `application/json`, `Sec-Fetch-Site: same-origin` (refused if absent), `cellOriginOk` (`relay.ts:174`) and `roleCanSummon`;
   - a session that carries a plane account id (§8).

   Then `authority.mint({sid, subject})`. The **hub takes `aid` from the same session record as `subject`**, not from a relay argument
   (`authority.ts:121`, D-N1). The relay forwards `POST agent.internal/sessions/start {sessionId, provider, agentToken, subjectAccountId,
   proof}`. A failed start revokes the agent token (`relay.ts:669-676`).
6. **Cells Worker** (`agent-outbound.mjs:56`).
   - It refuses a body carrying `ticket`, and a missing binding answers `unavailable`.
   - It calls `AI_GRANT.ticketFor({project: agentIdentity() tenant (:66-75), subjectAccountId, provider, sessionId, proof})`, injects the
     ticket, strips `proof` and the id, and forwards to `AGENT`.
   - **It rebuilds the answer** to the container instead of passing `res.body` through (`:108-114`, D-SF7):
     - `ok`;
     - `sessionId` = **the id it sent**, after checking that the agent's echo equals it;
     - `reason` drawn from the fixed enum of the relay contract, never matched by a regex (G-D4 D-N7, A-N7).
   - The RPC cannot know its caller; `ticketFor` trusts the cells Worker's `project`.
7. **`ticketFor`.**
   - It burns the proof first: `UPDATE … SET used_at WHERE id=? AND used_at IS NULL AND expires_at>?`, requiring `changes===1`.
   - It then requires `project`, `session_id`, `provider` and **`account_id === subjectAccountId`** to match. It re-runs the grant, audience
     and Can-edit checks, then `issueTicket(…, sessionId, a, g)`.
   - It answers only `{ok, ticket}` or a fixed reason ∈ `used|expired|mismatch|revoked|unavailable` (D-N9).
   - It reads the **primary** if D1 read replication is ever enabled (A-N7).
8. **`apps/agent`.**
   - The claim check stays as today (`session-core.mjs:310-317`).
   - Ticket `a` must equal the agent token's `aid`. The agent cannot verify that token (HMAC under a hub key, `agent-token.mjs:73`), so
     this is a **consistency belt**. The control is `ticketFor`'s account-id match against the cookie-bound proof (D-N1, A-N1).
   - Then `redeem(ticket, {sessionCheck: 1})`.
9. **`redeem`.** It burns the ticket, then runs the §4 batch.
   - The batch reads `keyVersion` and `last4` from the key's **metadata row**, not from a decrypt (G-D4 D-N2). It writes the
     `ai-key.handout` audit row with those values.
   - **Only after `changes===1`** does it decrypt, and it decrypts **that** version. If the row now holds a different version (the key was
     replaced in between) or the decrypt fails, it closes the session row with `closeRows` (reason `no-key`), writes
     `ai-key.handout-failed`, and returns no key.
   - A refused start never decrypts and leaves no false "handout" audit.

### 2.3 Status

`GET /agent/p/<project>` on the CORS branch reports on the cookie's own account only:
`ready|allow|key|link-guests|disabled|signin|off|unreachable|unavailable`, plus `providers` when `ready`.
- The cell has no status path to the plane.
- The panel ANDs the word with the relay's `canSummon`/`blocked` (`relay.ts:563-593`).
- If the status fetch fails at the edge (400 or 431, a header-size refusal), the panel shows the "turn off from another device" line
  (§10, A-N9).

### 2.4 Turn off, End

The same handlers are reached from five places. Every one is scoped `WHERE account_id = <cookie account>`:
- the project page (navigate);
- the cell panel (CORS: `off|end`);
- Account › AI keys: every project with a grant and every open session ("Running now"). This **never requires having opened P on
  that device** (D-SF1);
- the root page `/?ai=off` (§6);
- any other device or browser.

Turn off sets `revoked_at`. End runs `closeRows`. `keyStatus({session})` then ends the session within 60 s.

**A request already in flight (G-D4 A-N4).** `keyStatus` runs before each provider request (`session-core.mjs:11,744`), so a streaming
response that has already started would otherwise run to its end, which can take minutes. The egress gate therefore:
- **re-asks `keyStatus` every 60 s while a provider response is streaming**, and
- **aborts the upstream fetch** on any answer other than `active`.

The bound after Turn off, End or Reset is ≤ 60 s, including any in-flight request. This is task G5 (`egress-gate.mjs`).

### 2.5 No key, idle restart, sign-in

- **No key.** Status `key` → **Add key** → `/account/ai-keys?next=/agent/p/<project>` (rebuilt, never echoed).
- **Idle restart.** The next Send repeats 2.2, invisibly, with a divider. The panel never auto-retries.
- **Plane session gone.** Status `signin` → **Sign in**, a top-level navigation.
- **Re-consent after a billing change.** After a billing state change (`suspended → active`, `checkout-routes.mjs:354,659`) the project
  shows `allow` again (D-N10). The copy is in §10.

## 3. Who can still do what (with P1–P7, V1, V4 and C2 landed)

| Actor | Can | Cannot |
| --- | --- | --- |
| Co-member canvas | nothing new | set a `__Host-` cookie; reach the plane (canvas CSP `connect-src 'self' https://staticimgly.com`, `http.ts:468`; exact Origin); reach `/_api/agent/*` (`CANVAS_ONLY_REFUSED`, `access/request.ts:156-189`); get its file run as main-origin script (P3) |
| Hybrid local account, any e-mail | nothing | carry a plane account id (§8); match a proof |
| Build worker (V1 closed), stolen control token, SSRF to `agent.internal` | mint agent tokens (`agent-control.mjs` residual) | start a session; read a status; reach the studio child's port |
| **R1 actor:** code execution in P's hub or studio child (the shell server and the relay), or a main-origin XSS | while **any** P tab is open (background tabs too): fetch proofs and start one session at a time as that person, in P, on P's granted providers; drive it; keep the last one alive for up to 4 h after the tab closes; intercept a proof in transit; slide the 30-day grant while it is live; make in-browser Off levers unreachable **in that browser** (§6); forge a P project token with any `aid`, which is harmless because the proof is the authority (A-N1); **use up the person's account-wide fair-use hours** (R8) | get the key or a ticket (SF7); start AI in another project; run two sessions in P; hide from Running now on another device; create a grant without the person's deliberate tick and click on the plane page (§2.1 click gate) |
| **Persistence after the cause is fixed** | **Cache: none, for a studio child or a hub compromise, in every engine.** P1 means no worker. P3 means no repo script. P7 means the cells Worker, outside the container, sets cache policy and computes validators, so no poisoned body can be stored or revalidated by a 304. **Storage: per V4** (until V4 passes, not yet audited). Reset's `Clear-Site-Data` is now a belt; its WebKit gap (A-N4) no longer carries the claim. | — |
| Compromised cells Worker | mint tickets for proofs it is handed; revoke every project's grants through `revokeForAudience` (the safe direction, D-N5) | mint without a proof; bind `AiKeyHandout` (T15) |
| Compromised agent Worker | as today | grant oracle (session-keyed) |
| Plane, KEK or deploy token | everything, as today | — |

## 4. What redeem enforces (structural only, per OD2)

**One open session per account and project.**
- A partial unique index: `agent_sessions(account_id, project_id) WHERE ended_at IS NULL`.
- The migration closes duplicate open rows through `closeRows` before it builds the index.

**One `DB.batch` after the ticket burn.**

`LIVE(g)` := the grant row:
- is not revoked;
- has not expired;
- carries the project's current `reset_id` (§5);
- has `created_at > AI_GRANT_NOT_BEFORE`, a plane Worker var held **outside D1** (§5e).

1. `closeRows` for the open row `AND LIVE(g)`: the `agent_usage` upsert of clamped seconds, then an `UPDATE` with
   `end_reason='superseded'`. This is the same math as `closeSession`, `agent-usage.mjs:271-300`.
2. `INSERT INTO agent_sessions (…, grant_id) SELECT … WHERE LIVE(g)`.
3. The handout audit row, conditional on step 2's predicate.
4. Slide the grant **only while it is live**: `UPDATE … SET last_used_at = now, expires_at = now + 30 d WHERE id = :g AND LIVE(g)`
   (OD1, G-D4 D-N1). A refused redeem never renews an expired grant.

Then `changes===1` on step 2, then decrypt.
- A Turn off between `ticketFor` and redeem refuses, and leaves the live session untouched.
- Concurrent redeems serialize, and the later one supersedes the earlier.
- **Before grants are switched on**, old-path (`g`-less) tickets go through the **same** batch with `LIVE` dropped, so the two paths
  never collide on the index (A-N3).
- **`keyStatus({session})`** answers `ended` when the row is closed or its grant is no longer live.

**Old-caller refusal.** These keep T7 red-first (D-N11):
- `redeem` refuses a `g`-ticket without `{sessionCheck:1}`;
- `keyStatus` without `session` answers `ended` for a grant-minted open row.

**Bounds that are not money:**
- One session per project.
- The prior fair-use cap: 200 sidecar-hours a month per account (DDR-253 §8, Task 2.6; it bounds our container cost). **It is
  per account, so an R1 actor in P can use it up, and AI is then off in all of that person's projects for the rest of the month
  (G-D4 A-N5, residual R8).** The prior decision stays as it is.
  - Changing it to per (account, project) would multiply our cost exposure, so this note does not change it.
  - The existing owner alert (`alertOnce`) fires when the cap is hit, and the operator can reset the usage row for a person who
    reports this.
- Per turn, from Task 2.6 runaway guards: `TURN_MAX_MS` 20 min and the 100 M estimated-token ceiling (`session-config.mjs:100,114`).

**No per-account concurrency cap.** It would bound volume only, which is a spend cap, and OD2 rules those out.

## 5. Revocation

**The per-project reset id** (`ai_project_resets`: `project_id`, `reset_id`, `reset_at`). A grant stores the `reset_id` current when it
was created.
- **Reset AI in this project** sets a **new random 128-bit `reset_id`**. It is never sequential and is unknown before the Reset (G-D4 A-S1).
- That ends every grant **and** arms the cells Worker's `Clear-Site-Data` (§6).
- Reset is available to the project owner and the operator.
- It uses the §2.1 click gate.

**Triggers.** All of them live in one `atomic: true` migration (`migrate.mjs:688-699`, A-S5), never in `schema.sql`.

- **Membership:**
  - `AFTER INSERT ON project_members` → revoke grants for that (account, project);
  - `AFTER DELETE ON project_members` → revoke that account's grants in the project. **If** the removed account holds a `canvas_grants`
    row in the project, revoke **every** grant in the project: that person has just become a canvas-only audience (D-SF3, A-S3).
  - `AFTER UPDATE OF role ON project_members WHEN OLD.role IS NOT NEW.role` → revoke. A downgrade followed by an upgrade never revives.
- **Projects:**
  - `AFTER UPDATE OF account_id ON projects` → revoke **all** grants in the project (D-SF3 widens it);
  - `AFTER UPDATE OF state, delete_since ON projects` when changed → revoke all grants in the project.
- **Accounts:** `AFTER UPDATE OF password_hash, email, google_sub, email_verified_at ON accounts WHEN OLD.x IS NOT NEW.x` → revoke all
  grants of that account.
- **Audiences (D-SF3, A-S3):** `AFTER INSERT` **and** `AFTER UPDATE` on `share_links`, `project_invites` and `canvas_grants`, **when the
  NEW row is canvas-scoped**, with the time terms dropped so the check fails toward revoke → revoke all grants in the project. This covers:
  - `links.mjs:146` (team → anyone);
  - `links.mjs:132` (a link's expiry extended);
  - `access-forward.mjs:687` (an invite extended);
  - inserts.

  **Removing a link never brings AI back.**

  WHEN clauses per table (G-D4 D-N9). They over-revoke in the safe direction:
  - `share_links WHEN NEW.canvas_path IS NOT NULL`;
  - `project_invites WHEN NEW.canvas_path IS NOT NULL`;
  - `canvas_grants` (always).

  A writer-grep test pins that no **per-visit** column (for example `last_used_at` or a view counter) is ever added to these three
  tables. Such a column would let any link visitor revoke everyone's AI.

**Belts:**
- An audience seen at proof time, in `ticketFor` or in `keyStatus` revokes.
- The cell-only audiences use `AiGrantDoor.revokeForAudience({project})`, which is revoke-only.
- `canEditProject` is re-checked at use time.

**Durability (D-S3, A-S5):**
- (a) A migration-chain test: every trigger exists in `sqlite_master` after the full chain, and fixture writes revoke.
- (b) A lint: any migration that drops or rebuilds `project_members`, `projects`, `accounts`, an audience table **or
  `ai_project_grants`** must re-create the triggers in the same version.
- (c) A grep test banning `REPLACE INTO` / `INSERT OR REPLACE` on those tables, plus a pin that purge stays an UPDATE.
- (d) **A runtime check (G-D4 D-N3, A-N1).** The proof endpoint, `ticketFor` and `keyStatus` compare the **sha256 of each expected
  trigger's `sqlite_master.sql`** against the hash in the code, so a trigger re-created with a neutered body fails.
  - The result is cached for at most 60 s **and** is keyed to `MAX(schema_migrations.version)`.
  - A failure is not cached; it answers `unavailable` (fail closed).
  - Lint (b) also requires `atomic: true` on **every** migration that touches a watched table.
- (f) **Repair after a gap (A-N1 d).** A revocation that happened while a trigger was missing is lost. So on any failed→ok transition
  of check (d), the plane revokes **every** grant and records the event. It is one re-consent per project. The use-time belts cover only
  Can-edit and audience; they do not cover role revival, billing changes, owner transfer or account-credential changes.
- (e) **A restore needs no human step (D-N4).** `AI_GRANT_NOT_BEFORE` is a plane Worker var, **outside D1**, and `LIVE` compares it to
  `created_at`. The restore runbook's first step is to bump it to the restore time, which kills every restored grant mechanically.
  - **Pre-existing, DDR-253:** a restore also brings back AI keys deleted after the restore point. The audit rows for those deletions
    are lost with the restore.
  - The runbook therefore re-deletes keys from the record kept **outside D1**: the key-change e-mails `notifyKeyChange` sends
    (`ai-keys.mjs:418`), as logged by the mail provider.
  - Until a key-deletion log exists outside D1, a restore is a key-custody incident. This is named in R2.
- G1 step 1 proves that D1 runs triggers at all. The fallback is explicit hooks at each writer below, plus the writer-grep test.

**Revocation paths:**

| Path | Where | Grant | Live session |
| --- | --- | --- | --- |
| Invite accept / join | `access-forward.mjs:284`, `invites.mjs` | INSERT/UPDATE trigger | n/a |
| People page | `project-routes.mjs:395-405` (`:415`, `membership.mjs:68,90`) | trigger | cell per frame; ≤ 60 s |
| API members, owner transfer | `access-forward.mjs:863,869,1098-1112` | trigger | ≤ 60 s |
| Link members | `links.mjs:99,169` | trigger | ≤ 60 s |
| Canvas-only audience appears (insert **or update**), canvas-granted member removed | `links.mjs:125,132,146`, `access-forward.mjs:687`, `canvas_grants` | revoke the project | cell at once; plane ≤ 60 s; R4 stays |
| Paused / scheduled for deletion / billing change | `:194`, `delete_since`, `checkout-routes.mjs:354,659` | trigger | ≤ 60 s |
| Password reset | `auth-routes.mjs:437,453` → `accounts.mjs:148` | trigger | ≤ 60 s |
| Sign out (one browser) | `auth-routes.mjs:487-501` | none; proofs stop in that browser | idle or End |
| Sign out everywhere (operator) | `operator-actions.mjs:843-868` | explicit revoke-all | ≤ 60 s |
| E-mail change / Google link | none today (`account-pages.mjs:2126` anonymizes) | trigger | — |
| Account deletion | `account-pages.mjs:2064-2128` (anonymizes, **no cascade**) | explicit `DELETE` + trigger | fails closed |
| Key removed / replaced | `ai-keys.mjs:262-280` (one batch) / `:191` | revoke grants with no provider left / kept (R2) | ≤ 60 s |
| Turn off, End, root Off | §2.4, §6 | `revoked_at` / `closeRows` | ≤ 60 s |
| Reset AI in this project | owner / operator, click-gated | new random `reset_id` | ≤ 60 s, plus `Clear-Site-Data` from the cells Worker |
| D1 restore | `AI_GRANT_NOT_BEFORE` bump (outside D1) + key re-deletion | revoke all | ≤ 60 s |
| Trigger gap repaired | runtime check failed → ok | revoke all | ≤ 60 s |
| Expiry | 30 days unused | `allow` | n/a |
| `agentsEnabled`, `AI_AGENT_KILL`, `AGENT_KILL`, `AI_GRANT_KILL` | `agent-usage.mjs:95`, `ai-key-handout.mjs:148`, agent env, new | refused | ≤ 60 s |

## 6. Off that stays reachable, and Reset that cleans up (G-D3 D-SF1, A-S1, A-B1)

### Rev 3's fate-sharing claim is withdrawn

Two reasons:
- **The R1 actor can set and delete its own bomb cookies.** It can unblock a path for the ~100 ms its proof fetch takes.
- **Cloudflare normalizes `%61` → `a` before the Worker,** while browsers match cookie paths on the raw path. A proof fetch at
  `/agent/p/%70…` therefore carries none of the cookies scoped to `/agent/p/<P>`.

So inside the attacked browser, **no in-browser lever is guaranteed against an R1 actor**. What holds:

1. **Guaranteed: Turn off from another device or browser.** A cookie bomb lives in one cookie jar. On another device:
   - Account › AI keys lists every project and every running session, and needs no prior visit to P;
   - Turn off and End take effect within 60 s.

   It is named on the Allow page, in the consent receipt, in the panel's edge-failure line, and at the top of AI keys.
2. **Last-resort in-browser lever: the root path.** `GET /?ai=off` renders "Turn off AI on your keys" with **Turn off everywhere** and
   one row per project. The form posts to `/` (`op=off-all|off`, with the same navigate gates).
   - A bomb that hides `/` must be scoped `Path=/`, so it also rides every proof request and every encoded twin path.
   - Against a **non-R1** bomber this is a guaranteed lever.
   - Against an R1 actor it works whenever the actor is not running at that moment, for example when the tab is closed.
3. **The provider console**, and **clearing site data for `maude.sh`** in the browser (which also signs the person out).
4. **Verify V2.** On staging, find out what the Worker sees for an encoded twin path. If the zone setting "normalize incoming URLs" can
   be turned off without breaking routing, turn it off and refuse non-canonical paths under `/agent/`. Either way, items 1–3 do not depend
   on it.

### Reset, after an incident (G-D3 A-B1; G-D4 A-S1, D-SF-3, A-N2, D-N10, A-N8)

P7 makes cache persistence impossible, so Reset's `Clear-Site-Data` is now a **belt** that cleans up what an incident left behind.
It is specified so the code it evicts cannot suppress it.

- **Who decides.** The **cells Worker**, outside the container, not the hub. The hub, if compromised, is part of what is being evicted.
- **How it learns about a Reset (A-N2).** A third, read-only door method, `AiGrantDoor.resetState({project})` → `{resetId | null}`.
  The project comes from the hostname the cells Worker routes on. The answer is cached ≤ 60 s per project, so a Reset reaches a
  **running** cell within 60 s with no restart.
- **The tracker cookie.** `__Host-maude_reset` = `base64url(HMAC_K(project ‖ resetId))`.
  - `K` is a cells Worker secret that is never in the container's env.
  - The cookie is `HttpOnly; Secure; Path=/; SameSite=Lax`.
  - The cells Worker **strips it from the `Cookie` header before forwarding** to the container, so neither the hub nor any main-origin
    script ever sees a value.
- **The rule.** On a main-origin response for a project whose `resetId` is less than 30 days old:
  - if the cookie is missing, malformed, or ≠ `HMAC_K(project ‖ current resetId)` (compared for **equality**), add
    `Clear-Site-Data: "cache", "storage"` and set the fresh cookie;
  - otherwise do nothing.

**Why this closes both reviews.**
- **A-S1:** `resetId` is random and minted at Reset, so nothing can pre-plant the matching value.
- **D-SF-3:** the value is a MAC under a key the main origin and the container never see, and the cookie never reaches them.
- Script *can* create a `__Host-` cookie on its origin, but any value it picks fails equality, so the browser is cleared on the first
  response after the Reset.
- If the plane is unreachable, no clearing happens. That is acceptable because this is a belt; P7 carries the claim.

**Never `"cookies"` or `"*"` (A-N8).** Chromium clears cookies for the whole registrable domain, which would sign the person out of the
plane and of every cell.

**WebKit caveat.** WebKit (Safari 17+, partial) and the desktop WKWebView may not apply it. That no longer matters for the cache
(P7). It matters only for V4-class storage.

**The Reset confirmation says (D-N10):** "Everyone's AI permission in Studio site ends. Browsers that open this project clear its saved
data once, including unsent drafts. Committed work is safe."

## 7. Key-leak analysis (rev 5)

| Place | Rev 5 | Why not |
| --- | --- | --- |
| Browser, plane pages | last4 on AI keys; ids, dates and names elsewhere | `listKeys` |
| Browser, cell main origin | opaque proof ≤ 60 s + session id | not redeemable; no claims |
| Canvas frames | nothing | §3 |
| Status answer | enum + providers, own account only | T8 |
| Cell container | the proof once | the ticket is injected after the container's request leaves it; the start answer is **rebuilt** (SF7, T14) |
| Cells Worker | proof in, ticket out, one call | **T15:** `maude-cells` binds `AiGrantDoor` and never `AiKeyHandout` or `AgentUsage`; `maude-agent` never binds `AiGrantDoor`; **neither `AiGrantDoor` nor `AiKeyHandout` defines `fetch`** (the `maude-agent` default export keeps its own `fetch`, D-N7). Machine-checked over the three `wrangler.toml` files. Fixed words only. The existing `err.stack` logging at `apps/cells/worker.mjs:138,173` is removed by **G4**, which now owns `apps/cells/worker.mjs` too (D-N5). The `__Host-maude_reset` cookie is stripped before forwarding. |
| `redeem` → agent DO → egress header | unchanged; decrypt **after** the batch, of the version the batch read | DDR-253 B0; `session-core.mjs:343`, never `#persist` |
| Provider error bodies (**gate G8**, D-SF6) | On **every** status ≥ 400, the gate forwards a **synthesized** body: the status plus `error.type`/`error.code` when they match an allowlist per provider. The provider's free-text `message` is always dropped, and non-JSON bodies are dropped. | **Errors inside a 200 stream are treated the same way (G-D4 A-N6, D-N11):** Anthropic `event: error`, OpenAI `response.failed`/`error` events, and Gemini error chunks are rewritten to type and code only. Tests: an OpenAI-style masked echo (`sk-…****abcd`), an 8-character infix, a non-JSON body, a 429 with text, and an in-stream `error` event whose `message` carries a key fragment. Replaces the denylist (`egress-gate.mjs:659-672`). |
| D1 | grants, proof hashes, reset ids, sessions; no key material | `AI_GRANT_NOT_BEFORE` lives outside D1 |
| Logs (**gate G0**) | `[observability.logs] invocation_logs = false` on **`maude-cloud` and `maude-cells`**: open in code today (`apps/cloud/wrangler.toml:176-178`, `apps/cells/wrangler.toml:219-221`); already set on `maude-agent` (`:142-143`). No traces, `tail_consumers` or `logpush`. Zone log fields exclude `Cookie` and bodies. | T24 + one staging redeem, then a search for the key substring, `mat_`, `mpf_`, `maude_session=` and `Cookie`. **`invocation_logs=false` does not silence `console.*`** while `[observability] enabled=true` (D-N5), so G0 also adds a lint: `console.*` calls in `ai-grant-door.mjs`, `ai-proof.mjs`, `ai-key-handout.mjs`, `agent-outbound.mjs` and the egress gate take only string literals or fixed-enum values, never request data. |
| Exceptions | new doors catch everything and answer fixed words, because Workers RPC propagates thrown messages | T8 |
| E-mail | consent receipt: id + name + provider | no last4, no acting link |

## 8. Identity binding (task H1): the plane account id, under the dedicated key only

- **Mint.** The plane's project token gains `aid` (`cell-token.mjs:85`, `accessClaims` `cloud-identity.mjs:232`).
- **Verify (D-N2, G-D4 D-N8).** The hub honours `aid` **only when the token verified under `MAUDE_PROJECT_TOKEN_KEY`**, the dedicated
  project-token key, **and** that key is set and differs from `HUB_SECRET`. It never honours it under the `HUB_SECRET` fallback in `projectTokenKey` (`cloud-identity.mjs:71-73`); operators
  paste `HUB_SECRET` into browsers. A cell without the dedicated key gets no `aid`, so AI is off there.
- **Store.** `aid` is stored on the hub session **only** by the plane-token exchange, and forwarded as `x-maude-account` (client copies
  are stripped, `studio-proxy.mjs:18,337`).
- **Agent token.** The hub's `mint` reads `aid` from the same session record as `subject`.
- **Invariant, stated so nobody later relaxes it.** `aid` is a **consistency check**; the proof is the **authority**. An R1 actor in P
  can mint a P token with any `aid` (the per-tenant key, `cell-config.mjs:799`). That buys nothing, because `ticketFor` compares against
  the account id the plane bound to the cookie-holder's proof.
- Old tokens without `aid` fail closed until the next open through the plane (≤ 12 h).

## 9. Interfaces, tasks, tests, supersedes

```js
// plane, one path per project; dispatch on Sec-Fetch-Mode (§2.1)
GET  /agent/p/<project>   navigate → page | cors → {access, providers?}
POST /agent/p/<project>   navigate+form: op ∈ {allow, off, end, reset} | cors+JSON: op ∈ {proof, off, end}
GET  /?ai=off  ·  POST /  op ∈ {off-all, off}   (navigate+form only)
// apps/cloud/ai-grant-door.mjs — WorkerEntrypoint, three public methods, no fetch, bound only in maude-cells
ticketFor({project, subjectAccountId, provider, sessionId, proof}) → {ok, ticket} | {ok:false, reason}
revokeForAudience({project}) → {ok}            // revoke-only
resetState({project}) → {resetId | null}        // read-only, for the Reset Clear-Site-Data belt (§6)
// AiKeyHandout surface unchanged: redeem(ticket, {sessionCheck}); keyStatus({…, session})
```

**Tasks.** Each task in this table is hard-gated on P1–P7, V1 and V4.

| Task | Files owned | Done when |
| --- | --- | --- |
| **G0** logs | 3 × `wrangler.toml`, NEW `scripts/test/worker-observability.test.mjs` | T24 + staging search |
| **G8** error bodies | `apps/agent/egress-gate.mjs` | synthesized-body tests, including in-stream errors |
| **V1** build worker (spike `.ai/plans/notes/cell-build-worker-isolation.md`) | `canvas-build-sandbox.ts`, Dockerfile, hub/child `PR_SET_DUMPABLE` | own uid; `/proc/<hub>/environ` unreadable; `kill -0 <child>` fails; port takeover fails; `CLIENT_DIR`/`DIST_DIR` read-only; `MAUDE_NO_AUTOBUILD=1` |
| **P7** (separate worker) | hub `studio-proxy.mjs`, cells Worker | the §1 P7 tests |
| **V4** storage audit | main-origin `localStorage`/IndexedDB readers | every stored value is shown not to reach a sink, or is validated on read |
| **C2** `__Host-maude_studio` on cloud cells (**required**; the name is chosen from the hub's public URL, with the legacy name on http/self-host) | `browser-auth.mjs:56,64-76,87,93,579,650`, `server.mjs:2697,4357`, `routes-v2/share.mjs:161`, `studio-proxy.mjs:148`, `cell-config.mjs:419,429` + scripts/e2e lists; legacy `maude_canvas*` names kept under `HUB_INSECURE_HTTP=1` | T22, T23 |
| G1 store, proofs, reset ids, triggers | `migrate.mjs` (atomic), NEW `ai-grants.mjs`; the P5 sweep of existing reserved ids; the trigger hash check + gap repair; the `AI_GRANT_NOT_BEFORE` var | D1 triggers proven; T9, T9b |
| G2 door + handout | NEW `ai-proof.mjs`, `ai-grant-door.mjs`; `ai-key-handout.mjs` (batch before decrypt, `g` required once on); `agent-usage.mjs` `closeRows`; `edge.mjs`; `worker.mjs`; `wrangler.toml`; `cellOriginFor`/`agentReturnOrigin` switched to `validProjectId` | T1–T8 |
| G3 plane pages | `/agent/p/<project>` (dispatch, COOP, `Sec-Purpose` refusal, click gate), `/?ai=off`, AI keys (Running now), `ai-keys.mjs` batch, Reset (random `reset_id`), per-provider copy | T10–T12, T26 |
| H1 account id | `cell-token.mjs`, `cloud-identity.mjs` (dedicated-key-only `aid`), hub session + `studio-proxy.mjs`, `agent-control.mjs` mint | T3, T17 |
| G5 agent | `session-core.mjs`; `egress-gate.mjs` mid-stream re-check + abort | T16, T27 |
| G4 cells | `agent-outbound.mjs` (rebuilt answer, enum reasons, sessionId equality), `apps/cells/worker.mjs` (`err.stack` removed, `__Host-maude_reset` check + strip + `Clear-Site-Data`), `apps/cells/wrangler.toml` | T13–T15, T28 |
| G6 relay, G7 panel | `relay.ts`, `routes/agent-relay.ts`, relay contract; `cloud-chat-*` (`takeTicketFromHash` **deleted**), bundle `--release` | T17–T21 |
| **G10** retire the old issuer (D-SF8) | `ai-key-handout.mjs` (`/agent/session` → 410; `issueTicket` only via `ticketFor`; `redeem` refuses `g`-less tickets once grants are on), `agent-start-page.mjs` | T25 |
| G9 review | `/flow:validate --security`; re-run X1–X3, G-D2 C1–C2, G-D3 C1–C2 red-first | no blocker |

**Order:**
1. P1–P6 (merged), then P7, V1 and V4.
2. G0, G8, C2.
3. The plane (G1–G3, H1 mint).
4. G5 (agent).
5. G4 (cells).
6. The cell image (H1 hub, G6, G7).
7. Flip grants on, together with G10.
8. G9.
9. `agentsEnabled`.

**Tests (red first):**
- **T1** The proof, status and preflight are refused before any D1 read for: a wrong Origin, `null`, `canvas-<p>`, `x-<p>`, `t-<p>`,
  `render`, `<p>.cloud.maude.sh.evil`, an uppercase host, a missing or wrong `Sec-Fetch-*`, a duplicate `__Host-`, and a preflight
  asking for other methods or headers.
  - **T1c (dispatch):** CORS JSON `op:'allow'` and `op:'reset'` → 403 with no row. A CORS GET never yields `text/html` or a CSRF token. An
    urlencoded or `text/plain` POST from the exact cell Origin → 403. `no-cors`/`same-origin` modes get the uniform 4xx. Navigate answers
    carry no ACAO.
  - **T1d:** an encoded twin path is either refused or documented (V2).
  - **T1b:** other plane paths with `same-site` stay 403.
- **T2** Viewer, non-member, no grant, wrong provider, unverified e-mail, `delete_since`, a reserved id, or a missing trigger → no proof.
- **T3** `ticketFor` refuses another account id (including a local account with the same e-mail), a reused proof, wrong
  project/session/provider, an expiry, and concurrent burns. Its reasons stay in the fixed set.
- **T4** The door has exactly three methods. `revokeForAudience` only revokes; `resetState` only reads.
- **T5** Concurrent redeems → one open row; the superseded one is counted.
- **T6** Turn off between ticket and redeem → no row, no decrypt, no handout audit, and the live session is untouched.
- **T7** Old-shape callers are refused.
- **T8** Answer schemas hold; injected throws leak nothing.
- **T9** Every trigger, including each audience **UPDATE** path, the removal of a canvas-granted member, owner transfer, and
  downgrade → upgrade.
  - **T9b:** migration chain, the drop/rebuild lint (including `ai_project_grants`), `atomic: true` on every watched-table migration,
    the REPLACE ban, atomic rollback, the runtime check catching a **neutered body under the right name**, a bounded cache, and a
    failed → ok transition revoking every grant. A bumped `AI_GRANT_NOT_BEFORE` kills restored grants. The writer-grep test bans
    per-visit columns on the audience tables.
- **T10** Account deletion; the key-removal batch.
- **T11** `op=allow` needs `recentSignIn`, the A-S5 suite and the navigate branch.
- **T12** End and Off are IDOR-scoped. Account › AI keys and `/?ai=off` list and stop a project never opened on that device. Reset is
  owner- or operator-only and sets a new random `reset_id`. A slide on a refused redeem never renews an expired grant. Audit `last4`
  comes from the metadata; a key replaced mid-redeem → no key and `handout-failed`.
- **T13** The cells Worker refuses a body ticket and a missing binding.
- **T14** The tenant comes from identity; the start answer is rebuilt (a ticket-bearing agent answer never reaches the container).
- **T15** The binding topology (§7).
- **T16** `a` vs `aid` belt.
- **T17** The relay refuses non-JSON, a missing `Sec-Fetch-Site`, a canvas Origin and a missing `aid`; the hub honours `aid` only under
  `MAUDE_PROJECT_TOKEN_KEY`.
- **T18** Audience AND.
- **T19** No `hasKey`.
- **T20** `viewOf` covers every word, plus the edge-failure line; no auto-retry.
- **T21** Banned words absent.
- **T22** Cookie duplicates; whitespace names are ignored.
- **T23** WebKit/desktop: the canvas toss is inert, and the plane cookie is sent on the cell fetch.
- **T24** Observability invariant.
- **T25** `/agent/session` → 410; a `g`-less ticket after the flip → refused; `#agent-ticket` has no handler.
- **T26 Click gate.** The Allow, Reset and Turn-off-everywhere buttons are not hit-testable before 700 ms. An Allow POST without
  `confirm=1` writes no row. A `Sec-Purpose: prefetch` navigate → 4xx and no side effect.
- **T27 In-flight request.** A streaming provider response is aborted within 60 s of Turn off.
- **T28 Reset tracker (cells Worker).**
  - A pre-planted `__Host-maude_reset` (any value, including a guessed "next") still gets `Clear-Site-Data` after a Reset.
  - A Reset reaches a **running** cell within 60 s.
  - The container never receives the cookie.
  - `Clear-Site-Data` never contains `"cookies"` or `"*"`.

**Supersedes** (record as a DDR-253 amendment plus kgai decisions):
- Task 2.5's hand-off;
- `cloud-agent-ticket-bound-to-email-click-to-start` (its mechanism; the intent is kept);
- A-S5 as the per-session gate (kept for consent);
- the relay contract's `/sessions/start {ticket}`;
- `relay.ts:583-587` `hasKey:null`;
- the `agent-control.mjs` residual (restated);
- DDR-253 §4 *Delivery*.

**Not superseded:** the fair-use cap and the Task 2.6 runaway guards.

**Withdrawn in rev 4:** rev 3's §6 fate-sharing claim.

**Changed in rev 5:**
- the epoch counter becomes a random per-Reset id, checked by the cells Worker;
- "R1 cannot create a grant" now reads "not without the person's deliberate tick and click";
- R1's hub-persistence leg is closed by P7, so `Clear-Site-Data` is a belt.

## 10. Panel and page copy (CONTRACT §3/§4)

| State / place | Copy | Action |
| --- | --- | --- |
| `ready` | the chat only; "Ask AI…" | — |
| starting | "Starting AI…" | — |
| after a restart | "AI started fresh. It doesn't remember the messages above." | — |
| `allow` | "AI here runs on your own AI key." | **Turn on AI** |
| `allow` after a billing change or reset | "AI is off in this project. Turn it on again to use it." | **Turn on AI** |
| project page | "Turn on AI in Studio site?" · "Project studio-site, owned by Tereza. AI can use your keys below while you work here." · the provider line · "You can turn this off from any device in Account › AI keys." · checkbox "Let AI use my keys in Studio site" | **Turn on AI** (shown after a moment) · Cancel |
| Reset confirmation | "Reset AI in Studio site?" · "Everyone's AI permission here ends. Browsers that open this project clear its saved data once, including unsent drafts. Committed work is safe." | **Reset AI** (shown after a moment) · Cancel |
| provider line: Anthropic | "Set a monthly spend limit for this key's workspace in the Anthropic Console. Maude doesn't limit it." | — |
| provider line: OpenAI | "Use prepaid credit with auto-recharge off; that's what stops spending. Maude doesn't limit it." | — |
| provider line: Gemini | "Google doesn't stop spending at a budget. Set a quota, or use a key in its own Google Cloud project. Maude doesn't limit it." | — |
| AI keys (top) | "Use a separate key just for Maude. Your provider bills you directly." | — |
| `key` | "Add your AI key to use AI here." | **Add key** |
| `signin` | "Sign in to Maude Cloud to use AI." | **Sign in** |
| `unreachable` (edge 400/431 on status) | "Maude Cloud can't be reached from this browser. To stop AI, turn it off from another device in Account › AI keys." | — |
| superseded | "AI stopped here because it started again in Studio site somewhere else. Your work is saved." | — |
| key removed | "Your key was removed, so AI stopped. Your work is saved." | **Add key** |
| panel menu | — | **Turn off AI here** |
| `/?ai=off` | "Turn off AI on your keys" | **Turn off everywhere** |
| `disabled` / `link-guests` / `unavailable` | as rev 3 | as rev 3 |

**Verify V3, before shipping the provider lines:** check each provider's current hard spend control. The lines above are the reviewers'
reading as of 2026-12-03.

## 11. Residuals the owner must accept

- **R1.** Code execution in P's hub or studio child, or a main-origin XSS, can start and drive AI sessions as a person who turned on AI
  in P.
  - **When:** while any P tab is open (background tabs too), and for up to 4 h after, for the last session.
  - **Limits:**
    - one session at a time, only in P, never the key;
    - visible in Running now from any device;
    - ≤ 60 s to stop after Turn off, including a request already in flight.
  - **What it cannot do:**
    - create a grant without the person's deliberate tick and click on the plane page (§2.1 click gate). A person who means to click
      can still be talked into it;
    - persist in the browser cache after the cause is fixed, in any engine. P1, P3 and P7 move cache policy and validators outside the
      container. **Storage persistence counts as "none" only once V4 passes.**
  - **Side effect:** it can use up the person's monthly fair-use hours, so AI is off in all their projects (R8).
  - **Comparison:** today the same code also needs one plane click per session.
- **R2.** A replaced key for the same provider keeps the grant. A D1 restore brings back keys deleted after the restore point, until a
  key-deletion log exists outside D1. This predates the grant (§5e).
- **R3.** No Maude-side money limit (OD2).
  - The person's provider control is the bound: a hard workspace limit at Anthropic, prepaid credit at OpenAI. **For a postpaid Gemini key
    there is no hard bound at the provider either** unless a quota or a separate project is set, and the copy says so.
  - **Beyond R1:**
    - prompt injection from co-member content can steer one of the person's own turns for up to 20 min and the 100 M-token runaway
      guard (A-N8);
    - a stolen plane cookie plus an existing grant spends without `recentSignIn` (A-N6), the same as today.
  - **After Turn off:** at most 60 s of spend, including the request in flight (A-N4, now aborted).
- **R4.** R5-S1 (share-time audience check) is still owed. Every insert or update of an audience now revokes.
- **R5.** P4's cut-over (done) signed everyone out of the plane once.
- **R6.** In the attacked browser an R1 actor can make every in-browser Off unreachable. The guaranteed levers are another device or
  browser (≤ 60 s), the provider console, and clearing site data. Against a non-R1 bomber, `/?ai=off` is guaranteed too.
- **R7.** A compromised cells Worker can revoke every project's grants (the safe direction; one re-consent each).
- **R8.** Under R1 the account-wide fair-use cap (a prior decision, kept) can be used up from one project, which turns AI off in every
  project of that person for the month. The owner alert and an operator reset are the remedy (§4).

**Open questions (recommendation first):**
1. Accept R1, R3 and R6 as restated? *Yes.* Option B (§12) is the fallback, and it removes R1's zero-click part.
2. Reset: *owner + operator.*
3. Consent receipt e-mail: *keep* (not daily).

## 12. Option B, costed

Option B keeps tickets.
- **How it works:** the panel sets a per-tab `sessionStorage` nonce, navigates to the plane page, and on return skips the confirm card.
- **Security:** each session needs a plane click that main-origin code cannot make.
- **Still needed:** P1–P7, §4, §2.3 and the click gate. DoubleClickjacking also targets B's plane click.
- **Cost:** 2 clicks and 2 page loads per session, again after every idle period.
- **Recommendation:** A, with R1, R3 and R6 accepted; B if not.

## 13. G-D3 findings: where each is answered

**Defender should-fix:**

| Finding | Answer |
| --- | --- |
| SF1 (fate-sharing fails against R1) | §6, R6, copy |
| SF2 (shared-path dispatch) | §2.1 dispatch, T1c |
| SF3 (audience appears by UPDATE) | §5 audience triggers, T9 |
| SF4 (not every provider has a hard limit) | §10 provider lines, R3, V3 |
| SF5 (P1–P3 not precise enough) | P1–P3 |
| SF6 (G8 is a denylist) | G8 synthesized bodies |
| SF7 (binding topology, start answer passed through) | T15 topology, rebuilt answer, T14 |
| SF8 (old issuer still live) | G10, T25 |

**Defender notes:**

| Note | Answer |
| --- | --- |
| N1 (`aid` vs agent token) | the belt is named; the hub takes `aid` from the session |
| N2 (dedicated key; C2 required) | dedicated-key `aid`; C2 required |
| N3 (V1 hedge) | V1 is a hard gate |
| N4 (proof budget races) | the budget is a throttle, not a bound |
| N5 (`revokeForAudience` reach) | R7 |
| N6 (opener handle) | COOP + `noopener` |
| N7 (audit and decrypt before the batch) | batch → decrypt → audit order |
| N8 (existing reserved ids) | P5 sweep |
| N9 (`ticketFor` reasons) | fixed reasons |
| N10 (billing-change re-consent) | copy |
| N11 (old callers) | T7 red-first |

**Attacker:**

| Finding | Answer |
| --- | --- |
| B1 (cached shell) | P6 cache pinning + Reset epoch `Clear-Site-Data` + R1 restated |
| S1 (encoded twin path) | `/?ai=off` root lever, another device, V2 |
| S2 (repo `.tsx` is JS on the main origin) | P2 never `'self'`; P3 covers transpiled sources |
| S3 (audience triggers) | §5 |
| S4 (op allowlist) | §2.1 dispatch, T1c |
| S5 (triggers fail open) | atomic migration, runtime trigger check, restore runbook, lint covers `ai_project_grants` |
| N1 (who mints `aid`) | §8 invariant |
| N2 (page probing) | Can-edit first, uniform 4xx, COOP |
| N3 (rollout collision) | shared batch before the flip; G10 at the flip |
| N4 (WebKit `Clear-Site-Data`) | WebKit caveat |
| N5 (stale workers) | P1 cleanup |
| N6 (stolen plane cookie) | R3 |
| N7 (read replicas) | primary reads |
| N8 (injection actor) | R3 |
| N9 (edge-failure line) | `unreachable` copy |

## 14. G-D4 findings: where each is answered

**Attacker:**

| Finding | Answer |
| --- | --- |
| **B1′** validator replay | P7 (no validators from the child, no conditional forwarding, strong ETags and cache policy set by the cells Worker, content-addressed names verified) + §1 tests. R1's persistence leg reads "none". |
| S1 (pre-planted epoch) | random 128-bit `reset_id`, MAC'd cookie, equality check, `HttpOnly`, held by the cells Worker (§6), T28 |
| S2 (DoubleClickjacking) | JS-free delayed reveal + required checkbox (§2.1), T26; the R1 wording is corrected |

| Note | Answer |
| --- | --- |
| N1 (trigger check gaps) | sql-hash check, bounded cache, `atomic` on every watched migration, revoke-all after a gap (§5 d/f) |
| N2 (how a running cell learns a Reset) | `resetState` read from the cells Worker within 60 s (§6) |
| N3 (storage persistence) | V4 |
| N4 (in-flight stream) | mid-stream re-check + abort (§2.4), T27 |
| N5 (fair-use burn) | R8 |
| N6 (errors inside a 200 stream) | G8 covers in-stream errors |
| N7 (start-answer `sessionId`) | sessionId equality + enum (§2.2) |
| N8 (no Fetch Metadata) | §2.1 note, T23; never `cookies`/`*` (§6) |
| N9 (prefetch) | `Sec-Purpose` refused; navigate GETs side-effect-free |
| N10 (writable bundle directories) | V1 scope (read-only `CLIENT_DIR`/`DIST_DIR`, no autobuild) |

**Defender:**

| Finding | Answer |
| --- | --- |
| SF-1 (V1 option b is not isolation) | V1 = own uid, no `/proc` read, no signal; spike note; hard gate |
| SF-2 (cache policy belongs in the cells Worker) | P7 (cells Worker owns cache policy) |
| SF-3 (forgeable epoch cookie) | reconciled with A-S1: random `reset_id`, MAC under a cells Worker key the container and main origin never see, stripped before forwarding |

| Note | Answer |
| --- | --- |
| N1 (slide only while live) | slide only while `LIVE` (§4) |
| N2 (audit `last4` source) | `last4`/version from metadata; decrypt that version; `handout-failed` |
| N3 (trigger check) | §5 d |
| N4 (restore) | `AI_GRANT_NOT_BEFORE` outside D1; key re-deletion from the mail-provider log; R2 |
| N5 (`console.*`, `err.stack`) | `console.*` lint; `apps/cells/worker.mjs` owned by G4 |
| N6 (dispatch edge cases) | minimum browser versions; `POST /` not exempt |
| N7 (rebuilt answer) | enum + equality; `fetch` absence named per entrypoint |
| N8 (equal keys) | `aid` only when the dedicated key ≠ `HUB_SECRET` |
| N9 (WHEN clauses) | per-table WHEN + per-visit-column ban |
| N10 (Reset wipes drafts) | Reset confirmation copy |
| N11 (in-stream errors) | G8 in-stream errors |
