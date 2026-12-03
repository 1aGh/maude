# Cloud AI: the per-project grant (spike note, rev 4, 2026-12-03)

Plan `feature-cloud-cell-agent-byok` · DDR-253 · relay contract `cloud-agent-relay-contract.md` · reviews S1/S2
(`.ai/logs/security-reviews/2026-12-0{1,2}-s*-cloud-cell-agent*`), G-D1, G-D2 and **G-D3**
(`2026-12-03-g-d{1,2,3}-project-grant-{defender,attacker}.md`). This is a design note only; nothing in it is built.
Earlier revs: 1 `d1e8acda1`, 2 `453d5dc48`, 3 `2f9b2576a`. §13 maps every G-D3 item to where rev 4 answers it.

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

## 1. Prerequisites (hardening worker, already briefed). Grant work starts only after all of them land.

| # | Required state | Closes |
| --- | --- | --- |
| **P1** Service workers | See P1 detail below. | G-D2 A-B1/C1; G-D3 D-SF5 (P1), A-N5 |
| **P2** Studio page CSP (`studioPageCsp`, `http.ts:433-447`) | `script-src` uses a nonce or hash plus `'strict-dynamic'`, **permanently**, and is never `'self'`. Also `worker-src` (`'none'` unless the shell needs a worker, then only hashed bundle paths), `object-src 'none'`, `base-uri 'none'`, and `connect-src 'self' https://cloud.maude.sh`. | D-SF5 (P2), A-S2 |
| **P3** No repo-derived JavaScript on the main origin | An **allowlist**: only files under `CLIENT_DIR`/`DIST_DIR` may carry a JavaScript MIME on the main origin. No project-tree file may, whatever its extension. That includes `.js/.mjs` (`static-lane.ts:14-15`), and transpiled `.tsx/.ts/.jsx`: the main listener refuses `serveCanvasTsx` (`http.ts:7727`) and historical canvas builds (`http.ts:1440`); they belong to the canvas origin. Pin: `GET /.design/x.tsx` on the main origin does not answer as JS. | D-SF5 (P3), A-S2 |
| **P4** Plane cookie | `__Host-maude_session` (`Path=/`, `Secure`, `SameSite=Lax`, never `None`). Hard cut-over: legacy names are ignored and never upgraded. One **byte-exact** parser: split on `;`, strip only ASCII SP/HTAB, **never lower-case**, and ignore any name that is not an RFC 6265 token. A duplicate `__Host-` name gets a 401; a duplicate legacy name is ignored. Today's parsers: `auth-routes.mjs:126-131`, `account-pages.mjs:1674`, `invites.mjs:812`, `operator-routes.mjs:140`, `mentions.mjs:294`. | G-D1 X2, G-D2 A-S2 |
| **P5** Project ids | One shared grammar. `canvas-`/`t-` prefixes and `render` are reserved (`checkout.mjs:72-80`, and `agentReturnOrigin`'s regex `ai-key-handout.mjs:100`). `cellOriginFor` refuses non-tenant ids. **One-shot sweep:** existing ids that are now reserved are listed, and proofs for them fail closed. | G-D2 D-S9/A-S1, G-D3 D-N8 |
| **P6** Cache policy, owned by the hub and the studio | See P6 detail below. | G-D3 A-B1 (fix 1) |

**P1 detail (service workers):**
- The studio main listener, the hub proxy **and the cells Worker** (ahead of the hub) answer every `Service-Worker: script` request on
  `<p>.cloud.maude.sh` with **one of** two cleanups:
  - a fixed, `no-store`, self-unregistering script (`self.registration.unregister()`). The browser's next update check replaces and kills
    any already-installed worker, whatever its URL;
  - or a 403 with `Clear-Site-Data: "storage"`. Only browsers holding a registered worker ever send that request.
- Verified in Chromium and WebKit with a worker installed before P1.

**P6 detail (cache policy):**
- The **hub sets `Cache-Control` on every main-origin response it proxies** from the studio child. It never passes the child's own value
  through:
  - HTML gets `no-store`;
  - JS/CSS get `no-cache`, unless the path is content-hashed **and** the hub verified the hash of the bytes it proxies.
- The studio sets the same values itself (belt).
- Test: the child answers `max-age=31536000, immutable`; the browser receives `no-store`.

**On the grant's own track, each a hard gate before `agentsEnabled`:**
- **G0**, logging (§7);
- **G8**, provider error bodies rebuilt (§7);
- **V1**, build-worker isolation;
- **C2**, `__Host-maude_studio` (§9). Required, not a belt: X1's closure rests on cookie integrity plus `aid` integrity (G-D3 D-N2).

**V1 detail.** The build worker runs as the studio child's uid (`canvas-build-sandbox.ts:666-674`, `infra/cell/Dockerfile:70`), so it
could kill the child and take its loopback port. V1 means either:
- it runs as its own uid with no signal reach, or
- the hub authenticates its upstream.

V1 is proven by a port-takeover test that fails. **Rev 3's "until V1 closes" hedge is removed** (G-D3 D-N3).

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
   - **It rebuilds the answer** to the container from `{ok, sessionId, reason}`, with `reason` matching `^[a-z-]{1,40}$`, instead of passing
     `res.body` through (`:108-114`, D-SF7).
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
9. **`redeem`.** It burns the ticket, then runs the §4 batch, which includes the `ai-key.handout` audit row. **Only after `changes===1`**
   does it decrypt and return the key. A refused start never decrypts and leaves no false "handout" audit (D-N7). If the decrypt fails
   after the batch, `closeRows` closes the row with reason `no-key`.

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

### 2.5 No key, idle restart, sign-in

- **No key.** Status `key` → **Add key** → `/account/ai-keys?next=/agent/p/<project>` (rebuilt, never echoed).
- **Idle restart.** The next Send repeats 2.2, invisibly, with a divider. The panel never auto-retries.
- **Plane session gone.** Status `signin` → **Sign in**, a top-level navigation.
- **Re-consent after a billing change.** After a billing state change (`suspended → active`, `checkout-routes.mjs:354,659`) the project
  shows `allow` again (D-N10). The copy is in §10.

## 3. Who can still do what (with P1–P6, V1 and C2 landed)

| Actor | Can | Cannot |
| --- | --- | --- |
| Co-member canvas | nothing new | set a `__Host-` cookie; reach the plane (canvas CSP `connect-src 'self' https://staticimgly.com`, `http.ts:468`; exact Origin); reach `/_api/agent/*` (`CANVAS_ONLY_REFUSED`, `access/request.ts:156-189`); get its file run as main-origin script (P3) |
| Hybrid local account, any e-mail | nothing | carry a plane account id (§8); match a proof |
| Build worker (V1 closed), stolen control token, SSRF to `agent.internal` | mint agent tokens (`agent-control.mjs` residual) | start a session; read a status; reach the studio child's port |
| **R1 actor:** code execution in P's hub or studio child (the shell server and the relay), or a main-origin XSS | while **any** P tab is open (background tabs too): fetch proofs and start one session at a time as that person, in P, on P's granted providers; drive it; keep the last one alive for up to 4 h after the tab closes; intercept a proof in transit; slide the 30-day grant; make in-browser Off levers unreachable **in that browser** (§6); forge a P project token with any `aid`, which is harmless because the proof is the authority (A-N1) | get the key or a ticket (SF7); act in another project; run two sessions in P; hide from Running now on another device; create a grant (`allow` is navigate-only, the click is on the plane) |
| **Persistence after the cause is fixed** | studio child compromise: none (P1 no worker, P3 no repo script, P6 the hub pins cache). **Hub** compromise: it is the pinning point, so it could serve a long-cached shell. That lasts until the person's cache entry expires, or until Reset's `Clear-Site-Data` runs (reliable in Chromium and Firefox; **WebKit, which includes the desktop WKWebView, is not reliable**, A-N4) | — |
| Compromised cells Worker | mint tickets for proofs it is handed; revoke every project's grants through `revokeForAudience` (the safe direction, D-N5) | mint without a proof; bind `AiKeyHandout` (T15) |
| Compromised agent Worker | as today | grant oracle (session-keyed) |
| Plane, KEK or deploy token | everything, as today | — |

## 4. What redeem enforces (structural only, per OD2)

**One open session per account and project.**
- A partial unique index: `agent_sessions(account_id, project_id) WHERE ended_at IS NULL`.
- The migration closes duplicate open rows through `closeRows` before it builds the index.

**One `DB.batch` after the ticket burn.**

`LIVE(g)` := the grant row is not revoked, has not expired, and its `epoch` equals the project's current epoch (§5).

1. `closeRows` for the open row `AND LIVE(g)`: the `agent_usage` upsert of clamped seconds, then an `UPDATE` with
   `end_reason='superseded'`. This is the same math as `closeSession`, `agent-usage.mjs:271-300`.
2. `INSERT INTO agent_sessions (…, grant_id) SELECT … WHERE LIVE(g)`.
3. The handout audit row, conditional on step 2's predicate.
4. Slide the grant: `last_used_at = now`, `expires_at = now + 30 d` (OD1).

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
- The prior fair-use cap: 200 sidecar-hours a month per account (DDR-253 §8, Task 2.6; it bounds our container cost).
- Per turn, from Task 2.6 runaway guards: `TURN_MAX_MS` 20 min and the 100 M estimated-token ceiling (`session-config.mjs:100,114`).

**No per-account concurrency cap.** It would bound volume only, which is a spend cap, and OD2 rules those out.

## 5. Revocation

**The per-project epoch** (`ai_project_epochs`). A grant stores the epoch it was created under. **Reset AI in this project** bumps the
epoch, which ends every grant **and** arms `Clear-Site-Data` (§6). Reset is available to the project owner and the operator.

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

**Belts:**
- An audience seen at proof time, in `ticketFor` or in `keyStatus` revokes.
- The cell-only audiences use `AiGrantDoor.revokeForAudience({project})`, which is revoke-only.
- `canEditProject` is re-checked at use time.

**Durability (D-S3, A-S5):**
- (a) A migration-chain test: every trigger exists in `sqlite_master` after the full chain, and fixture writes revoke.
- (b) A lint: any migration that drops or rebuilds `project_members`, `projects`, `accounts`, an audience table **or
  `ai_project_grants`** must re-create the triggers in the same version.
- (c) A grep test banning `REPLACE INTO` / `INSERT OR REPLACE` on those tables, plus a pin that purge stays an UPDATE.
- (d) **A runtime check.** The proof endpoint, `ticketFor` and `keyStatus` confirm that the expected trigger names exist (cached per
  isolate). If any is missing, they answer `unavailable`, failing closed.
- (e) **A restore runbook.** After any D1 Time Travel restore, revoke every grant (one re-consent each), because a restore un-revokes grants.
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
| Reset AI in this project | owner / operator | epoch bump | ≤ 60 s, plus `Clear-Site-Data` |
| D1 restore | runbook | revoke all | ≤ 60 s |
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

### Reset, after an incident (A-B1 fix 2)

- Reset bumps the epoch. For the next 30 days, the hub answers the **first** main-origin response per browser with
  `Clear-Site-Data: "cache", "storage"`, tracked by a `__Host-maude_epoch` cookie on the cell origin. A cached poisoned shell must call
  the relay, so it receives this.
- **WebKit caveat.** WebKit (Safari 17+, partial, bug 264852) and the desktop WKWebView do not reliably honour it. On those browsers the
  cache entry lives until it expires, or until the person clears site data. Prevention (P6) is the load-bearing half.
- The Reset confirmation tells the owner to say this to members.

## 7. Key-leak analysis (rev 4)

| Place | Rev 4 | Why not |
| --- | --- | --- |
| Browser, plane pages | last4 on AI keys; ids, dates and names elsewhere | `listKeys` |
| Browser, cell main origin | opaque proof ≤ 60 s + session id | not redeemable; no claims |
| Canvas frames | nothing | §3 |
| Status answer | enum + providers, own account only | T8 |
| Cell container | the proof once | the ticket is injected after the container's request leaves it; the start answer is **rebuilt** (SF7, T14) |
| Cells Worker | proof in, ticket out, one call | **T15:** `maude-cells` binds `AiGrantDoor` and never `AiKeyHandout` or `AgentUsage`; `maude-agent` never binds `AiGrantDoor`; neither entrypoint has `fetch`. Machine-checked over the three `wrangler.toml` files. Fixed words; no `err.stack` (`apps/cells/worker.mjs:138,173`). |
| `redeem` → agent DO → egress header | unchanged; decrypt now **after** the batch | DDR-253 B0; `session-core.mjs:343`, never `#persist` |
| Provider error bodies (**gate G8**, D-SF6) | On **every** status ≥ 400, the gate forwards a **synthesized** body: the status plus `error.type`/`error.code` when they match an allowlist per provider. The provider's free-text `message` is always dropped, and non-JSON bodies are dropped. | Tests: an OpenAI-style masked echo (`sk-…****abcd`), an 8-character infix, a non-JSON body, a 429 with text. Replaces the denylist (`egress-gate.mjs:659-672`). |
| D1 | grants, proof hashes, epochs, sessions; no key material | — |
| Logs (**gate G0**) | `[observability.logs] invocation_logs = false` on **`maude-cloud` and `maude-cells`**: open in code today (`apps/cloud/wrangler.toml:176-178`, `apps/cells/wrangler.toml:219-221`); already set on `maude-agent` (`:142-143`). No traces, `tail_consumers` or `logpush`. Zone log fields exclude `Cookie` and bodies. | T24 + one staging redeem, then a search for the key substring, `mat_`, `mpf_`, `maude_session=` and `Cookie` |
| Exceptions | new doors catch everything and answer fixed words, because Workers RPC propagates thrown messages | T8 |
| E-mail | consent receipt: id + name + provider | no last4, no acting link |

## 8. Identity binding (task H1): the plane account id, under the dedicated key only

- **Mint.** The plane's project token gains `aid` (`cell-token.mjs:85`, `accessClaims` `cloud-identity.mjs:232`).
- **Verify (D-N2).** The hub honours `aid` **only when the token verified under `MAUDE_PROJECT_TOKEN_KEY`**, the dedicated
  project-token key. It never honours it under the `HUB_SECRET` fallback in `projectTokenKey` (`cloud-identity.mjs:71-73`); operators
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
// apps/cloud/ai-grant-door.mjs — WorkerEntrypoint, two public methods, no fetch
ticketFor({project, subjectAccountId, provider, sessionId, proof}) → {ok, ticket} | {ok:false, reason}
revokeForAudience({project}) → {ok}
// AiKeyHandout surface unchanged: redeem(ticket, {sessionCheck}); keyStatus({…, session})
```

**Tasks.** Each task in this table is hard-gated on P1–P6.

| Task | Files owned | Done when |
| --- | --- | --- |
| **G0** logs | 3 × `wrangler.toml`, NEW `scripts/test/worker-observability.test.mjs` | T24 + staging search |
| **G8** error bodies | `apps/agent/egress-gate.mjs` | synthesized-body tests |
| **V1** build worker | `canvas-build-sandbox.ts`, hub upstream auth, Dockerfile | the port-takeover test fails |
| **C2** `__Host-maude_studio` (**required**) | `browser-auth.mjs:56,64-76,87,93,579,650`, `server.mjs:2697,4357`, `routes-v2/share.mjs:161`, `studio-proxy.mjs:148`, `cell-config.mjs:419,429` + scripts/e2e lists; legacy `maude_canvas*` names kept under `HUB_INSECURE_HTTP=1` | T22, T23 |
| G1 store, proofs, epochs, triggers | `migrate.mjs` (atomic), NEW `ai-grants.mjs` | D1 triggers proven; T9, T9b |
| G2 door + handout | NEW `ai-proof.mjs`, `ai-grant-door.mjs`; `ai-key-handout.mjs` (batch before decrypt, `g` required once on); `agent-usage.mjs` `closeRows`; `edge.mjs`; `worker.mjs`; `wrangler.toml` | T1–T8 |
| G3 plane pages | `/agent/p/<project>` (dispatch, COOP), `/?ai=off`, AI keys (Running now), `ai-keys.mjs` batch, Reset + CSD epoch, per-provider copy | T10–T12 |
| H1 account id | `cell-token.mjs`, `cloud-identity.mjs` (dedicated-key-only `aid`), hub session + `studio-proxy.mjs`, `agent-control.mjs` mint | T3, T17 |
| G5 agent | `session-core.mjs` | T16 |
| G4 cells | `agent-outbound.mjs` (rebuilt answer), `apps/cells/wrangler.toml` | T13–T15 |
| G6 relay, G7 panel | `relay.ts`, `routes/agent-relay.ts`, relay contract; `cloud-chat-*` (`takeTicketFromHash` **deleted**), bundle `--release` | T17–T21 |
| **G10** retire the old issuer (D-SF8) | `ai-key-handout.mjs` (`/agent/session` → 410; `issueTicket` only via `ticketFor`; `redeem` refuses `g`-less tickets once grants are on), `agent-start-page.mjs` | T25 |
| G9 review | `/flow:validate --security`; re-run X1–X3, G-D2 C1–C2, G-D3 C1–C2 red-first | no blocker |

**Order:**
1. P1–P6.
2. G0, G8, V1, C2.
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
- **T4** The door has exactly two methods.
- **T5** Concurrent redeems → one open row; the superseded one is counted.
- **T6** Turn off between ticket and redeem → no row, no decrypt, no handout audit, and the live session is untouched.
- **T7** Old-shape callers are refused.
- **T8** Answer schemas hold; injected throws leak nothing.
- **T9** Every trigger, including each audience **UPDATE** path, the removal of a canvas-granted member, owner transfer, and
  downgrade → upgrade.
  - **T9b:** migration chain, the drop/rebuild lint (including `ai_project_grants`), the REPLACE ban, atomic rollback, and the runtime
    trigger check failing closed.
- **T10** Account deletion; the key-removal batch.
- **T11** `op=allow` needs `recentSignIn`, the A-S5 suite and the navigate branch.
- **T12** End and Off are IDOR-scoped. Account › AI keys and `/?ai=off` list and stop a project never opened on that device. Reset is
  owner-only and bumps the epoch; `Clear-Site-Data` is sent once per browser.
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

## 10. Panel and page copy (CONTRACT §3/§4)

| State / place | Copy | Action |
| --- | --- | --- |
| `ready` | the chat only; "Ask AI…" | — |
| starting | "Starting AI…" | — |
| after a restart | "AI started fresh. It doesn't remember the messages above." | — |
| `allow` | "AI here runs on your own AI key." | **Turn on AI** |
| `allow` after a billing change or reset | "AI is off in this project. Turn it on again to use it." | **Turn on AI** |
| project page | "Turn on AI in Studio site?" · "Project studio-site, owned by Tereza. AI can use your keys below while you work here." · the provider line · "You can turn this off from any device in Account › AI keys." | **Turn on AI** · Cancel |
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
  in P, but never create a grant for them.
  - **When:** while any P tab is open, and for up to 4 h after, for the last session.
  - **Limits:** one session at a time, only in P, never the key. Visible in Running now from any device.
  - **Persistence:**
    - after a studio-child compromise is fixed: none;
    - after a **hub** compromise: a cached shell can live until its cache entry expires. Reset clears it in Chromium and Firefox, not
      reliably in WebKit or the desktop app.
  - **Comparison:** today the same code also needs one plane click per session.
- **R2.** A replaced key for the same provider keeps the grant.
- **R3.** No Maude-side money limit (OD2).
  - The person's provider control is the bound: a hard workspace limit at Anthropic, prepaid credit at OpenAI. **For a postpaid Gemini key
    there is no hard bound at the provider either** unless a quota or a separate project is set, and the copy says so.
  - The actors are wider than R1: prompt injection from co-member content can steer one of the person's own turns for up to 20 min and
    the 100 M-token runaway guard (A-N8).
  - A stolen plane cookie plus an existing grant can spend without `recentSignIn` (A-N6), the same as today's click-through.
- **R4.** R5-S1 (share-time audience check) is still owed. Every insert or update of an audience now revokes.
- **R5.** P4's cut-over signs everyone out of the plane once.
- **R6.** In the attacked browser an R1 actor can make every in-browser Off unreachable. The guaranteed levers are another device or
  browser (≤ 60 s), the provider console, and clearing site data. Against a non-R1 bomber, `/?ai=off` is guaranteed too.
- **R7.** A compromised cells Worker can revoke every project's grants (the safe direction; one re-consent each).

**Open questions (recommendation first):**
1. Accept R1, R3 and R6 as restated? *Yes.* Option B (§12) is the fallback, and it removes R1's zero-click part.
2. Reset: *owner + operator.*
3. Consent receipt e-mail: *keep* (not daily).

## 12. Option B, costed

Option B keeps tickets.
- **How it works:** the panel sets a per-tab `sessionStorage` nonce, navigates to the plane page, and on return skips the confirm card.
- **Security:** each session needs a plane click that main-origin code cannot make.
- **Still needed:** P1–P6, §4 and §2.3.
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
