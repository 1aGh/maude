// The route manifest — Cloud Phase 27 A2 + E3, under DDR-209.
//
// DENY BY DEFAULT, AND THAT IS THE WHOLE POINT. The cell now runs the REAL
// studio, whose route table is 121 entries long and grows every phase. A proxy
// that allowlisted the dangerous ones would be a proxy that is correct until the
// next feature lands; this one refuses anything it has not been told about, so a
// new studio route is a RED BUILD (`test/studio-manifest.test.mjs`) rather than
// a silently-public endpoint.
//
// READS ARE CLASSIFIED TOO. It is tempting to wave GETs through — none of them
// change anything — but "cannot change" is not "may see". A cell holds one
// tenant's project and hands it to whoever the control plane vouched for; the
// question a read must still answer is whether THIS session is one of them, and
// a blanket GET allowance answers it with "yes" forever.
//
// THIS TABLE IS NOT THE ONLY GATE. The studio's own `readOnlyRefusal` stays
// (Cloud Phase 25 C2), and in a cloud build it defaults CLOSED. Two layers, on
// purpose: this one knows the session, that one knows the handler, and neither
// is trusted to be the last word.
//
// Every value is a capability from `role-matrix.mjs` — that is what makes the
// role model ONE table rather than two that agree today.

import { checkoutAssetRel, checkoutRelShape } from './assets.mjs';
import { CAPABILITIES, can } from './role-matrix.mjs';

/** Methods that cannot change anything. */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Explicitly refused, with the reason. Distinct from "absent" so the manifest
 * records a DECISION rather than an oversight — an absent route is a route
 * nobody has classified yet, and the test tells you so.
 */
export const REFUSED = Object.freeze({ capability: null });

/**
 * path → { safe, unsafe } capability, or REFUSED.
 *
 * `safe` covers GET/HEAD/OPTIONS, `unsafe` everything else. `null` on either
 * side denies that half. Longest-prefix wins for the `/…/` entries at the
 * bottom; everything else is an exact path.
 */
export const STUDIO_ROUTES = Object.freeze({
  // ---- the application itself -------------------------------------------
  '/': { safe: 'read', unsafe: null },
  '/index.html': { safe: 'read', unsafe: null },
  '/_health': { safe: 'read', unsafe: null },
  '/_config': { safe: 'read', unsafe: null },

  // ---- reading the project ----------------------------------------------
  '/_index-data': { safe: 'read', unsafe: null },
  '/_system-data': { safe: 'read', unsafe: null },
  '/_sync-status': { safe: 'read', unsafe: null },
  '/_comments-all': { safe: 'read', unsafe: null },
  // A19 (V2-1.7 §5.5): the raw source / code view hands the canvas away as a
  // file — `export`, so Can view (`observer`) is refused it. The rendered canvas
  // is still theirs to look at.
  '/_api/canvas-source': { safe: 'export', unsafe: null },
  // S11.6 — the structured errors quote the broken line (`lineText`): the same download rule.
  '/_api/canvas-errors': { safe: 'export', unsafe: null },
  '/_api/component-map': { safe: 'read', unsafe: null },
  '/_api/preflight': { safe: 'read', unsafe: null },
  '/_api/setup-readiness': { safe: 'read', unsafe: null },
  '/_api/stickers': { safe: 'read', unsafe: null },
  '/_api/whats-new': { safe: 'read', unsafe: null },
  '/_api/git-user': { safe: 'read', unsafe: null },
  '/_api/git-committers': { safe: 'read', unsafe: null },
  '/_api/export-history': { safe: 'read', unsafe: null },
  // feature-cloud-export-render-workers — the export JOB lane. Enqueue is a
  // POST "because it takes work, exactly like the export lane on the hub"
  // (the git rows' reasoning), and `export` is an all-roles capability:
  // "look, comment and download" is what viewer means (role-matrix.mjs).
  // Nothing here evaluates in the cell — browser formats dispatch to the
  // render service; without one the studio refuses with a remedy (lane `none`).
  '/_api/export-jobs': { safe: 'read', unsafe: 'export' },
  '/_api/export-jobs/download': { safe: 'export', unsafe: null },
  // DDR-231 — the browser lane's assemble half: the member's browser captured
  // the artboard PNGs (canvas-lib export-capture bridge), this composes the
  // .pptx in-cell with PptxGenJS — pure JS over pure data, the zip containment
  // class. POST because it takes work; `export` is an all-roles capability.
  '/_api/export-assemble': { safe: null, unsafe: 'export' },
  // S8.1 — the export sheet's estimate: a POST that writes nothing and evaluates nothing (it
  // reads the index); the export capability, like every export row.
  '/_api/export-estimate': { safe: null, unsafe: 'export' },
  // S8.4 — Retry re-runs a finished export's failed items: the export capability, the owner's jobs
  '/_api/export-jobs/retry': { safe: null, unsafe: 'export' },
  // #128 T3.7b — Cancel stops one of the requester's unfinished exports (the owner's jobs only);
  // aborting the job also cancels it on the render service. The export capability, like Retry.
  '/_api/export-jobs/cancel': { safe: null, unsafe: 'export' },
  // S8.7 — the Print preflight: paper, the back, safe margin, fonts. Names and numbers; the export capability
  '/_api/export-preflight': { safe: null, unsafe: 'export' },
  // DDR-231 T7 — warm-up ping: a proxied render-service /_health GET so the
  // container wakes while the member is still picking options. Read-class.
  '/_api/export-warmup': { safe: 'read', unsafe: null },
  '/_api/assets': { safe: 'read', unsafe: null },
  '/_api/footage': { safe: 'read', unsafe: null },
  '/_api/comp-clips': { safe: 'read', unsafe: null },

  // ---- keeping your own place (D3) --------------------------------------
  //
  // Per-user runtime state, never versioned (DDR-115). A viewer holds every one
  // of these: a reviewer who cannot pan, zoom or open a second tab is not
  // reviewing. The SESSION dimension that keeps two members in one cell from
  // clobbering each other lives in the proxy (see `sessionKey`), not here.
  '/_active': { safe: 'read', unsafe: 'session' },
  '/_canvas-state': { safe: 'read', unsafe: 'session' },
  '/_hmr': { safe: 'read', unsafe: 'session' },
  '/_api/ui-prefs': { safe: 'read', unsafe: 'session' },
  '/_api/timeline-media': { safe: 'read', unsafe: 'session' },
  '/_api/tree-state': { safe: 'read', unsafe: 'session' }, // Files-panel disclosure (#124)
  // A bug report is about MAUDE, not about the project — the same reason the
  // desktop's read-only gate lets a viewer file one. The diagnostic bundle it
  // would have attached is refused below; a report without it still works.
  '/_api/report': { safe: null, unsafe: 'session' },
  '/_api/report-fallback': { safe: null, unsafe: 'session' },
  // The viewport lane is per-user; the LAYOUT lane is a project change and the
  // studio refuses it in-handler for a read-only session (http.ts `/_api/
  // canvas-meta`). Classified `session` here because that in-handler split is
  // finer than a path can express — and it is exactly why the studio's own gate
  // is kept rather than replaced.
  '/_api/canvas-meta': { safe: 'read', unsafe: 'session' },
  // S3.5 — Present order, skip and speaker notes in the versioned `.meta.json` (routes/present.ts).
  // PATCH only (a body without changes is how the sheet reads them), and an edit: unlike
  // canvas-meta there is no per-user lane to split out.
  '/_api/present-meta': { safe: null, unsafe: 'edit' },
  // S6.15 — Help › Help and guides adds the two guide canvases to the project: an edit, never a canvas-only session's
  '/_api/help/add-guides': { safe: null, unsafe: 'edit' },
  // S7.4 — the comp's words, speech and beats, derived from its cut (routes/video.ts). A transcript is
  // the project's content, not chrome: Can view is refused, Can comment and up read it.
  '/_api/comp-media': { safe: 'comment', unsafe: null },
  // S7.11b — routes/video.ts: transcribe-local / beats on one asset; the sidecar is an edit
  '/_api/media-analysis': { safe: null, unsafe: 'edit' },

  // ---- the one write a viewer holds --------------------------------------
  '/_comments': { safe: 'read', unsafe: 'comment' },
  // S9.7b — the studio's comment door (routes/comments.ts): one comments/ops.ts op as the
  // session. The studio judges a canvas-only session on the thread's own canvas.
  '/_api/comments/op': { safe: 'read', unsafe: 'comment' },
  // An annotation is drawn ON the design and versioned with it
  // (`*.annotations.json`, DDR-115/DDR-242), which is why the matrix files it
  // with `edit` and not with `comment`. `/ops` is the canvas's element-op write
  // path (DDR-242 §4) — the same capability as the whole-board write.
  '/_api/annotations': { safe: 'read', unsafe: 'annotate' },
  '/_api/annotations/ops': { safe: 'read', unsafe: 'annotate' },
  // S4.7 — sticky ↔ comment moves a note between the board and the thread list:
  // an annotation write (the comment half needs `comment`, which `annotate` implies).
  '/_api/annotations/to-comment': { safe: null, unsafe: 'annotate' },
  '/_api/comments/to-sticky': { safe: null, unsafe: 'annotate' },
  // S4.14 — the studio's vote door (routes/votes.ts). A cell has no hub path for it yet, and board
  // ballots there would sync to every member (A18): refused in a cell, fail closed. The cell's own
  // votes are the hub's `/api/projects/:p/v1/votes*` (S9.13).
  '/_api/votes': REFUSED,
  '/_api/votes/start': REFUSED,
  '/_api/votes/ballot': REFUSED,
  '/_api/votes/end': REFUSED,
  // S4.16 - a FigJam board arrives as a section of annotations: an annotation write.
  '/_api/annotations/figjam': { safe: null, unsafe: 'annotate' },
  // The no-op-log undo token — a cell is always in accepted mode and never issues one.
  '/_api/annotations/convert-undo': REFUSED,
  // A photo edit is a validated JSON sidecar next to the asset
  // (`assets/<sha8>.photo.json`) — the decode/compositing runs in the member's
  // browser, the exact division of labour that makes `/_canvas-shell`
  // servable. This was REFUSED for a while under a rationale that described
  // the CLI photo-adjust helpers, and the real effect was that photo edits
  // could not be saved in the cloud at all. Non-destructive adjustment of a
  // versioned asset files with `edit`.
  '/_api/photo-edit': { safe: 'read', unsafe: 'edit' },
  // S8.21 — the details of one asset and the Generated runs (routes/asset-details.ts): reads of the project's own sidecars;
  // the studio hides the Original path from a canvas-only session and from a cell (it has no Mac)
  '/_api/asset-details': { safe: 'read', unsafe: null },
  '/_api/asset-generated': { safe: 'read', unsafe: null },

  // ---- changing the project ----------------------------------------------
  '/_api/canvas': { safe: 'read', unsafe: 'edit' },
  '/_api/asset': { safe: 'read', unsafe: 'edit' },
  // S8.13 — Move assets to the trash (routes/asset-trash.ts): an edit on the project; the studio also refuses a
  // canvas-only session (no project-level say over `assets/`)
  '/_api/assets/trash': { safe: null, unsafe: 'edit' },
  // P8 round 7 — Rename… an asset (routes/asset-rename.ts): the same project-level edit as Move to trash
  '/_api/assets/rename': { safe: null, unsafe: 'edit' },
  // Issue #126 — chunked upload of one video/audio clip; the same write as
  // `/_api/asset`, split into bounded requests (caps live in the studio).
  '/_api/asset/chunk-start': { safe: 'read', unsafe: 'edit' },
  '/_api/asset/chunk': { safe: 'read', unsafe: 'edit' },
  '/_api/asset/chunk-finish': { safe: 'read', unsafe: 'edit' },
  '/_api/import-asset': { safe: null, unsafe: 'edit' },
  // p8-import-link — a link is fetched on a Mac only: a cell's network is the provider's (the studio answers
  // link-not-on-mac in a cell too), so the hub refuses it before it reaches the child.
  '/_api/import-link': REFUSED,
  '/_api/import-link/key': REFUSED,
  '/_api/import-brand': { safe: null, unsafe: 'edit' },
  '/_api/edit-attr': { safe: null, unsafe: 'edit' },
  '/_api/edit-css': { safe: null, unsafe: 'edit' },
  '/_api/edit-op': { safe: null, unsafe: 'edit' }, // S2.1 — routes/edit.ts dispatch
  // S8.15 — Apply to every use (routes/photo-every-use.ts): GET the canvases a picture is in, POST the every-use edit
  '/_api/photo-every-use': { safe: 'read', unsafe: 'edit' },
  '/_api/edit-text': { safe: null, unsafe: 'edit' },
  '/_api/edit-array-src': { safe: null, unsafe: 'edit' },
  // GET-only, READ-only in the studio: it parses the selection to render the
  // Local/Shared badge (http.ts — `if (req.method !== 'GET') 405`). It was filed
  // `{safe:null, unsafe:'edit'}`, the exact inverse of its handler, so the shell's
  // GET was refused 405 for every role, owner included. `read` on the safe side,
  // nothing on the unsafe side — it writes nothing (inspector-edits RCA).
  '/_api/edit-scope': { safe: 'read', unsafe: null },
  // S3.10a — the shell's link-follow reads where an on-click link goes (read only, any role)
  '/_api/links': { safe: 'read', unsafe: null },
  '/_api/insert-artboard': { safe: null, unsafe: 'edit' },
  '/_api/insert-element': { safe: null, unsafe: 'edit' },
  '/_api/insert-sequence': { safe: null, unsafe: 'edit' },
  '/_api/delete-artboard': { safe: null, unsafe: 'edit' },
  '/_api/delete-element': { safe: null, unsafe: 'edit' },
  '/_api/duplicate-artboard': { safe: null, unsafe: 'edit' },
  '/_api/duplicate-element': { safe: null, unsafe: 'edit' },
  '/_api/detach-component': { safe: null, unsafe: 'edit' },
  '/_api/convert-to-absolute': { safe: null, unsafe: 'edit' },
  '/_api/resize-artboard': { safe: null, unsafe: 'edit' },
  '/_api/set-artboard-guides': { safe: null, unsafe: 'edit' },
  '/_api/set-artboard-hug': { safe: null, unsafe: 'edit' },
  '/_api/set-artboard-kind': { safe: null, unsafe: 'edit' },
  '/_api/set-artboard-label': { safe: null, unsafe: 'edit' },
  '/_api/set-artboard-print': { safe: null, unsafe: 'edit' },
  '/_api/set-artboard-style': { safe: null, unsafe: 'edit' },
  '/_api/reorder': { safe: null, unsafe: 'edit' },
  '/_api/reorder-revert': { safe: null, unsafe: 'edit' },
  '/_api/reorder-sequence': { safe: null, unsafe: 'edit' },
  '/_api/remove-sequence': { safe: null, unsafe: 'edit' },
  '/_api/retime-sequence': { safe: null, unsafe: 'edit' },
  '/_api/toggle-hide': { safe: null, unsafe: 'edit' },
  '/_api/clip-edit': { safe: null, unsafe: 'edit' },
  '/_api/fs-mkdir': { safe: null, unsafe: 'edit' },
  '/_api/fs-move': { safe: null, unsafe: 'edit' },
  // The agent-activity signal is a claim that somebody is EDITING; a viewer
  // raising it would put "X is editing" on every other member's screen.
  '/_api/ai': { safe: 'read', unsafe: 'edit' },
  '/_api/ai/start': { safe: null, unsafe: 'edit' },
  '/_api/ai/end': { safe: null, unsafe: 'edit' },
  '/_api/ai/heartbeat': { safe: null, unsafe: 'edit' },
  // S5.3 — the AI run registry is one Mac's (its `_state/runs/` + its own leases); a cell is
  // multi-user and runs no Maude chat of its own. The `:id` verbs are default-closed.
  '/_api/ai/runs': REFUSED,
  '/_api/ai/runs/stop-all': REFUSED,

  // ---- git ---------------------------------------------------------------
  //
  // Reading history is reading the project; POST here is only because these
  // take work, exactly like the export lane on the hub.
  '/_api/git/status': { safe: 'read', unsafe: 'read' },
  '/_api/git/log': { safe: 'read', unsafe: 'read' },
  // Raw patches are the project's bytes as text (A19): `export`, not `read`.
  '/_api/git/diff': { safe: 'export', unsafe: 'export' },
  '/_api/git/branches': { safe: 'read', unsafe: 'read' },
  // Fetching moves remote-tracking refs and nothing else — no working tree, no
  // index. It stays a read.
  '/_api/git/fetch': { safe: null, unsafe: 'read' },
  // PULL AND CHECKOUT REWRITE THE WORKING TREE, AND IN A CELL THERE IS ONE OF
  // IT — Cloud Phase 27 D2.
  //
  // Both were `read`, on the reasoning that "looking at another branch is not
  // changing one", which the desktop's own read-only allowlist reaches for the
  // same reason. That reasoning is TRUE FOR ONE USER AT ONE CHECKOUT and false
  // here: this tree is shared by everyone in the project, so a viewer switching
  // branches replaces the files under an owner who is mid-edit, and a viewer
  // pulling merges into them. That is not reading — it is the most destructive
  // write in the product, performed by the role that is supposed to hold none.
  //
  // The desktop is unaffected: it never consults this manifest (it is the
  // cell's proxy table), and there the reasoning that made `read` right still
  // holds.
  '/_api/git/pull': { safe: null, unsafe: 'edit' },
  '/_api/git/checkout': { safe: null, unsafe: 'edit' },
  '/_api/git/branch': { safe: null, unsafe: 'edit' },
  '/_api/git/commit': { safe: null, unsafe: 'edit' },
  '/_api/git/discard': { safe: null, unsafe: 'edit' },
  '/_api/git/fold': { safe: null, unsafe: 'edit' },
  '/_api/git/resolve': { safe: null, unsafe: 'edit' },
  // Pushing sends this project somewhere else. Owner-only, same row as the
  // mirror lane it ends up driving (DDR-201).
  '/_api/git/push': { safe: null, unsafe: 'mirror' },

  // ---- accepted history (DDR-241, plan T27/T28) ---------------------------
  //
  // Reading the project's history is reading the project. Restore is a NEW
  // action any editor may take. So is undoing your OWN action: every browser
  // editor proposes under the studio's one credential, but the studio child
  // names the member it was vouched for (`origin.member`), lists only that
  // member's steps and refuses to undo anybody else's (routes/project-undo.ts).
  '/_api/project/history': { safe: 'read', unsafe: 'read' },
  '/_api/project/restore': { safe: null, unsafe: 'edit' },
  '/_api/project/undo': { safe: null, unsafe: 'edit' },
  // S5.5 — "your ⌘Z stack" is the same per-person question as undo itself.
  '/_api/project/undo-stack': { safe: 'read', unsafe: null },
  // S1.12b — Version history. Rows and words are reading the project (Can view
  // included); raw source at a version is a download (`export`, like
  // `/_api/canvas-source`); naming and keeping a version aside are edits. The
  // studio judges each session's vouched claim itself (canvas-only scope, U1).
  '/_api/project/versions': { safe: 'read', unsafe: null },
  '/_api/project/changes': { safe: 'read', unsafe: null },
  '/_api/project/object-history': { safe: 'read', unsafe: null },
  '/_api/project/source': { safe: 'export', unsafe: null },
  '/_api/project/name': { safe: null, unsafe: 'edit' },
  '/_api/project/aside': { safe: null, unsafe: 'edit' },
  // S1.7 — the shared Trash. The studio judges each session's vouched claim
  // itself (L18: a canvas-only session lists only its canvases, restore needs
  // `trash` on the canvas, clear-out the project owner's `delete`), because its
  // own link to the hub is the cell's, which the kernel takes for the owner.
  '/_api/trash': { safe: 'read', unsafe: null },
  '/_api/trash/restore': { safe: null, unsafe: 'trash' },
  '/_api/trash/clear': { safe: null, unsafe: 'delete' },
  // S2.16 — routes/edit.ts: what the Component picker lists. A read of the system, but it exists to ADD to a
  // canvas, so the studio refuses everything below Can edit (a hidden row is never the only gate).
  '/_api/ds/components': { safe: 'edit', unsafe: null },
  // S7.20 — routes/kinds.ts: what the F size picker lists. It exists to ADD an artboard, so everything below Can edit is refused.
  '/_api/kinds/presets': { safe: 'edit', unsafe: null },
  // S7.25 — routes/kinds.ts: the things to check on an artboard (anyone who sees the canvas), and Change kind's plan (it exists to convert, so Can edit)
  '/_api/kinds/warnings': { safe: 'read', unsafe: null },
  '/_api/kinds/convert-plan': { safe: 'edit', unsafe: null },
  // S2.17 — routes/edit.ts: what an object is (an instance of a component?), read from the TSX. Anyone who sees the canvas.
  '/_api/edit-instance': { safe: 'read', unsafe: null },
  // S10.3 — a converted design system's reviews (apps/studio/routes/ds.ts). The studio judges
  // each session's vouched claim itself (Q15): pending needs edit on the DS canvas, the other
  // writes edit on the whole project, clearing a token out of the trash the owner (`delete`).
  '/_api/ds/state': { safe: 'read', unsafe: null },
  '/_api/ds/revision': { safe: 'read', unsafe: null },
  '/_api/ds/revisions': { safe: 'read', unsafe: null },
  '/_api/ds/usage': { safe: 'read', unsafe: null },
  '/_api/ds/board': { safe: 'read', unsafe: null }, // S10.7 — the DS canvas model the token inspector reads (GET only)
  '/_api/ds/publish': { safe: null, unsafe: 'edit' },
  '/_api/ds/pending': { safe: null, unsafe: 'edit' },
  '/_api/ds/outside': { safe: null, unsafe: 'edit' },
  '/_api/ds/pick': { safe: null, unsafe: 'edit' },
  '/_api/ds/canvas': { safe: null, unsafe: 'edit' },
  '/_api/ds/trash': { safe: null, unsafe: 'edit' },
  '/_api/ds/restore': { safe: null, unsafe: 'edit' },
  '/_api/ds/clear': { safe: null, unsafe: 'delete' },
  '/_api/ds/make': { safe: null, unsafe: 'edit' }, // S10.16a — make a system, write a direction, finish it
  '/_api/ds/make-state': { safe: 'read', unsafe: null },
  '/_api/ds/system-files': { safe: 'read', unsafe: null }, // S10.19 — Design system › Advanced (GET only)
  '/_api/ds/assets': { safe: 'read', unsafe: null }, // 2.0.2 — the Assets tab's Design system source (GET only; as /_api/assets)
  '/_api/ds/check-system': { safe: 'read', unsafe: 'edit' }, // S10.19 — the last check (GET) · run it (POST; writes _state/)
  '/_api/ds/default': { safe: null, unsafe: 'edit' }, // S10.13 — the project's default design system
  '/_api/ds/rename': { safe: null, unsafe: 'edit' }, // P8 round 7 — Rename… a design system (its config label)
  '/_api/ds/switch': { safe: null, unsafe: 'edit' }, // S10.14 — move canvases to another design system
  '/_api/ds/convert': { safe: null, unsafe: 'edit' }, // S10.12 — system folders → Design system canvases; Restore
  // S10.18b — team libraries: link / check / update / unlink. REFUSED in a cell (gate-b-sec1 A5, decision
  // maude/v2-gate-b-sec1-no-library-in-cell): the cell's grant store is ONE file every member shares (a peer
  // would update with a grant someone else pasted), and its hub fetches would leave from inside the cloud's
  // network (SSRF). The studio's route refuses it in a cell too (`not-on-mac`); linking is the desktop's.
  '/_api/ds/library': REFUSED,
  '/_api/ds/fix-contrast': { safe: null, unsafe: 'edit' }, // S10.17 — Lighten to 4.5:1 (one waiting edit)
  '/_api/ds/add-colour': { safe: null, unsafe: 'edit' }, // S10.17 — Add it to the system (a waiting new colour)
  '/_api/ds/nearest': { safe: 'read', unsafe: null }, // S10.17 — the closest system colour (trash replacement / suggestion)
  '/_api/ds/off-system': { safe: 'read', unsafe: null }, // S10.17 — hand-picked colours on the changed lines of a canvas
  '/_api/ds/upgrade': { safe: null, unsafe: 'edit' }, // S10.15a — Bring it up to the schema (stage / prove / apply)
  // S1.18 — entry → path. The studio reads each session's claim per request (S9.9, http.ts
  // `links.scope`): a canvas-only visitor resolves only its granted canvases, every other entry is
  // `unknown` (history/links.ts — no existence oracle). A read: anyone who may view may follow a link.
  '/_api/link/resolve': { safe: 'read', unsafe: 'read' },
  // Signs in and stores a credential on the machine that serves it — that is
  // the desktop's own copy-making step, never something a cell does for a
  // visitor (plan T21).
  '/_api/projects/prepare': REFUSED,
  // An unfinished AI edit is a desktop agent's (the cell runs no agent — the
  // chat lanes above are refused too).
  '/_api/project/ai-action': REFUSED,
  // A source conflict is a desktop checkout's (the cell's studio projects the
  // project, it holds no candidate of a person's).
  '/_api/project/conflict': REFUSED,
  // V2-2.5 — the studio's route table (apps/studio/routes/*.ts), scraped like the literal.
  // The format view is a read; the outbox records carry personal text (C27) and a cell is
  // multi-user. The `:param` outbox paths match no exact route or prefix here: refused
  // default-closed.
  '/_api/project/format': { safe: 'read', unsafe: null },
  // "Update project" in a cell (lead decision on Michal 2A, 2026-10-28): the OWNER of the whole
  // project only — `delete` is owner-only and a canvas grant never confers it (PROJECT_ONLY; the
  // door refuses a canvas-only session outright). Never a member's POST. The studio child rewrites
  // the checkout and the hub raises its own project format before the answer goes back
  // (studio-proxy `onProjectMigrated` → `raiseFormatToCheckout`).
  '/_api/project/migrate': { safe: null, unsafe: 'delete' },
  '/_api/outbox': REFUSED,
  // S9.19 — the desktop's door to ITS linked hub's /api/access/* (routes/share.ts), with the Mac's
  // stored credential. A cell IS the hub: the HUB answers a browser tab's /_api/share/* itself
  // (routes-v2/share.mjs, P8 — the same fixed map, as the session) before this lane is reached; the
  // studio child (linked to nothing) is never asked. The `:id` verbs match nothing: default-closed.
  '/_api/share/posture': REFUSED,
  '/_api/share/me': REFUSED,
  '/_api/share/people': REFUSED,
  '/_api/share/invites': REFUSED,
  '/_api/share/links': REFUSED, // S9.20 — the link rules, the same door
  '/_api/share/requests': REFUSED, // S9.21 — Ask to edit, the same door (a cell's browser asks the hub's /api/access/requests)
  // V2-3.3 — a pin is ONE person's view state in `_canvas-state/`, and a cell's is shared by
  // every member: refused rather than letting one member's pins become everyone's.
  '/_api/pins': REFUSED,
  // S8.20 — search in pictures spends ONE person's Claude account on THEIR Mac (A5: no AI on a server), and its
  // answer is per-person `_canvas-state/` a cell would share: the studio refuses it in a cell too (`not-on-mac`).
  '/_api/describe': REFUSED,
  '/_api/describe/consent': REFUSED,
  '/_api/describe/stop': REFUSED,
  // S11.4 — which canvases of the project are on this checkout vs still coming. A read; the
  // studio filters it by the proxied access (a canvas-only member learns only its grants).
  '/_api/sync/availability': { safe: 'read', unsafe: null },
  // S11.13 — a cell has no local decision graph and no desktop runtime to describe: refused there.
  '/_api/kg/summary': REFUSED,
  '/_api/settings/about': REFUSED,
  // F2 — which ACP agents are installed is a fact about one Mac; a cell runs no local AI
  '/_api/agents': REFUSED,
  // …and its `:id` verbs (connect, signin, signin-status, signin-cancel, disconnect, dismiss-offer,
  // and B7's key / key-remove — a cell holds no one's API key): `:param`
  // paths match no entry here and are refused default-closed, like the outbox's
  // S8.19 — asset state merges THIS machine's disk + upload queue with its linked hub's
  // presence. A cell is the hub: its studio has no peer hub to ask, and a browser member's
  // client reads a refusal as the quiet "Not here yet" (contract §5.5, offline row).
  '/_api/asset-state': REFUSED,
  // S9.24 — the object-conflict card is the PROPOSER's, kept in this checkout's `_state/conflicts/`;
  // a cell's would be every member's (like pins). A cell proposes in-process and never replays a
  // day-old outbox, so it has no card to show: refused on the record.
  '/_api/sync/conflicts': REFUSED,
  '/_api/sync/conflicts/resolve': REFUSED,
  // Preparing a device for offline work is a desktop's; a cell IS the copy.
  '/_api/sync/offline': REFUSED,

  // ---- refused in a cell, on the record ----------------------------------
  //
  // Every one of these is ALSO pruned out of the studio's own route table by
  // `pruneForWorkspace()`, so the proxy would 404 rather than 403 anyway. They
  // are named here because a manifest that only lists what it allows cannot
  // tell "denied on purpose" from "nobody has looked at it yet", and that
  // difference is the entire value of the E3 gate.
  // The SYNCHRONOUS render stays refused — in the cloud a render is always a
  // JOB (feature-cloud-export-render-workers): the cell enqueues, the
  // maude-render service evaluates (DDR amending DDR-209 A′1), the member
  // downloads. The job rows moved up into the "reading the project" section.
  '/_api/export': REFUSED,
  // Spawns a headless browser against the studio — the same evaluation
  // `/_api/export` is forbidden for, and there is no browser in a cell image.
  '/_api/shell-shot': REFUSED,
  '/_api/generate-jobs': REFUSED,
  // S8.16 — Generate with N takes: BYOK keys + provider egress, the same as /_api/generate-jobs.
  // S8.10 — Handoff to production runs an AI chat that writes code on THIS Mac; a cell runs no handoff
  '/_api/handoff': REFUSED,
  '/_api/handoff/result': REFUSED,
  '/_api/handoff/targets': REFUSED,
  '/_api/generate-takes': REFUSED,
  '/_api/generate-takes/of': REFUSED,
  '/_api/generate-takes/quote': REFUSED,
  '/_api/generate/audio-reuse': REFUSED,
  '/_api/generate/audio-search': REFUSED,
  '/_api/generate/keyframe-model': REFUSED,
  '/_api/generate/keys': REFUSED,
  '/_api/generate/prefs': REFUSED,
  '/_api/generate/providers': REFUSED,
  '/_api/generate/whisper-model': REFUSED,
  '/_api/acp/attachment': REFUSED,
  '/_api/acp/chat': REFUSED,
  '/_api/acp/chats': REFUSED,
  '/_api/acp/chat/session': REFUSED, // S5.7: chats are per Mac, never a cell's
  '/_api/acp/chats/clear': REFUSED,
  '/_api/acp/chats/restore': REFUSED,
  '/_api/acp/chats/search': REFUSED,
  // S5.10: attachments + folder consent belong to the Mac the chat runs on, never a cell's
  '/_api/ai/attach/file': REFUSED,
  '/_api/ai/attach/folder': REFUSED,
  '/_api/ai/attach/folder/detach': REFUSED,
  '/_api/ai/attach/folder/revoke': REFUSED,
  '/_api/ai/attach/folders': REFUSED,
  '/_api/ai/attach/folder/list': REFUSED,
  '/_api/acp/chats/trash': REFUSED,
  '/_api/acp/focus': REFUSED,
  '/_api/acp/status': REFUSED,
  '/_api/claude/install': REFUSED,
  '/_api/claude/install-status': REFUSED,
  '/_api/claude/signin': REFUSED,
  '/_api/claude/signin-cancel': REFUSED,
  '/_api/claude/signin-status': REFUSED,
  '/_api/cloud/attach': REFUSED,
  '/_api/cloud/attach/code': REFUSED,
  '/_api/cloud/move': REFUSED, // S6.0b: a cell IS the cloud — moving it there is a desktop act
  '/_api/cloud/plan': REFUSED, // S9.20b: the device token's account plan — a cell has no device token
  '/_api/cloud/projects': REFUSED,
  '/_api/cloud/signin/poll': REFUSED,
  '/_api/cloud/signin/start': REFUSED,
  '/_api/cloud/signout': REFUSED,
  '/_api/cloud/status': REFUSED,
  '/_api/connections/hub': REFUSED, // S11.14: the desktop's hub credential (last 4) — a cell has none
  // Issue #204: the desktop signs in to a team server on its page — a cell holds no hub credential
  '/_api/hub-signin/cancel': REFUSED,
  '/_api/hub-signin/check': REFUSED, // 2.1.1 T5: the desktop's "Link your server" address check
  '/_api/hub-signin/poll': REFUSED,
  '/_api/hub-signin/return': REFUSED,
  '/_api/hub-signin/start': REFUSED,
  '/_api/github/clone': REFUSED,
  '/_api/github/create-project': REFUSED,
  '/_api/github/create-repo': REFUSED,
  '/_api/github/identity': REFUSED,
  '/_api/github/invite': REFUSED,
  '/_api/github/repos': REFUSED,
  '/_api/hub/link': REFUSED,
  '/_api/hub/link-folder': REFUSED, // 2.1.1: links a desktop folder with this Mac's team-server sign-in
  '/_api/debug-bundle': REFUSED,
  // V2-2.9 / V2-2.17 — the same process logs as the debug bundle, and an index that has no
  // per-canvas `sees` filter yet (V2-1.16): refused in a cell, explicitly, not only by default.
  '/_api/diagnostics': REFUSED,
  '/_api/diagnostics/report': REFUSED,
  // S11.17 (C37) — the crash line and the full-disk hold are this Mac's: a cell has no crash notice and
  // its disk is the hub's (DDR-243 disk pressure); refused in a cell, explicitly.
  '/_api/diagnostics/last-work': REFUSED,
  '/_api/diagnostics/disk': REFUSED,
  '/_api/diagnostics/disk-retry': REFUSED,
  '/_api/index': REFUSED,
  // V2-2.17 — cells render no pictures (contract V2-1.17 R7); GET /_api/thumb/<key> is dynamic and
  // matches no exact route or prefix here, so it is refused default-closed as well.
  '/_api/thumbs/want': REFUSED,
  '/_api/ui/open': REFUSED, // V2-2.4b: desktop shells only (a cell answers "no window")
  '/_api/shell/status': REFUSED, // V2-3.4: the desktop shell's token-gated probe; a cell has no shell
  '/_api/shell/attest': REFUSED, // #206: the terminal's check of a desktop sidecar; a cell has none
  // #122 (122-C): the desktop shell carrying a clip between two projects on one Mac; a cell has no shell
  '/_api/shell/clip-export': REFUSED,
  '/_api/shell/clip-asset': REFUSED,
  '/_api/shell/clip-import': REFUSED,
  // V2-2.4b: the hook routes serve a LOCAL Claude Code's hooks against the person's own studio
  '/_api/agent/run/begin': REFUSED,
  '/_api/agent/edit/check': REFUSED,
  '/_api/agent/check': REFUSED,
  '/_api/agent/edit/touched': REFUSED,
  '/_api/agent/run/end': REFUSED,
  '/_api/agent/write/claim': REFUSED,
  '/_api/agent/bash/window': REFUSED,
  '/_api/agent/bash/settle': REFUSED, // #164: settles a LOCAL hook call's bytes; a cell has no hook
  '/_api/design/init': REFUSED,
  // Resync + the sweep cancel (v0.60.0) restart the SYNC RUNTIME of whatever
  // process serves this project. On a laptop that is the person's own studio
  // and the whole point of the button. On a cell it is shared infrastructure:
  // one member could tear down and re-link every document for everyone, on
  // demand, as often as they liked. That is an operator action, not a member
  // one — and a cell's assets already live on the cell, so there is nothing for
  // a sweep to fetch here anyway.
  '/_api/sync/resync': REFUSED,
  // gate-b-sec4 — a cell never parks a link (its pairing comes from the hub's env), and Connect
  // would record a PERSON's consent on shared infrastructure
  '/_api/sync/link': REFUSED,
  '/_api/sync/link/confirm': REFUSED,
  // fix/207 — a cell's own code consent is its pairing; a PERSON's answer has no place on shared
  // infrastructure (and a member must not learn or change it)
  '/_api/sync/code-consent': REFUSED,
  '/_api/sync/code-consent/set': REFUSED,
  // #158 — a disk read of this Mac's design root against its sync set; a cell has no such view to give
  '/_api/sync/unsynced-refs': REFUSED,
  // 2.0.7 #7b — a PERSON's answer to their Mac's held deletes; a cell has no local deletes to hold
  '/_api/sync/held-deletes': REFUSED,
  // #167 T5.3 — Adopt as code: the desktop owner's answer to its own hub, never a member's in a cell.
  '/_api/sync/adopt-held': REFUSED,
  '/_api/sync/cancel-assets': REFUSED,
  // feature-before-first-external-users Task 2/3 — the sync Settings toggles,
  // ownership (adopt/detach) and the _trash restore/prune. Same reasoning as
  // resync, sharpened: on a cell these mutate the OPERATOR's checkout — its
  // config.json, its .gitignore + git index, its quarantined files — and can
  // restart the shared sync runtime. A browsing member gets none of those
  // levers; the desktop, where the person owns the machine, is their home.
  '/_api/sync/settings': REFUSED,
  '/_api/sync/ownership': REFUSED,
  '/_api/sync/trash': REFUSED,
  '/_api/workspace/disclosure': REFUSED,
  // A cell serves ONE project. Creating a second one on its disk is a control-
  // plane action, and there is no UI in a browser tab that should reach it.
  '/_api/project/create-local': REFUSED,

  // ---- the cloud-cell agent relay (plan feature-cloud-cell-agent-byok, Task 2.4) ---------------------
  //
  // NEW entries; the REFUSED `/_api/acp/*` + `/_api/agents` rows above stay exactly as they were: a cell
  // still runs no local AI and holds no `claude` session. These are the relay's own doors — a frame proxy
  // plus auth, in the cell, that talks to the agent SIDECAR (apps/agent), never to a process of its own.
  //
  // `status` is read-class so a viewer's panel can say "ask someone who can edit" instead of 404ing;
  // everything that starts, stops or confirms is `summon` (Can edit and up — the same capability the
  // agent token is minted under), and the socket is `summon` on its GET upgrade. The relay re-checks the
  // role per frame; this row is the first of two gates, not the only one. All four are refused outright
  // while the cell's `agentsEnabled` flag is off (the handler, not this table, knows the flag).
  '/_api/agent/status': { safe: 'read', unsafe: null },
  '/_api/agent/start': { safe: null, unsafe: 'summon' },
  '/_api/agent/stop': { safe: null, unsafe: 'summon' },
  '/_api/agent/confirm': { safe: null, unsafe: 'summon' },
  '/_ws/agent': { safe: 'summon', unsafe: null },
});

/**
 * Prefix rules, longest-match-wins, consulted only when no exact path matched.
 *
 * Deliberately short. Every entry here is a lane whose members are generated
 * (a file path, a comment id) rather than declared, so an exact table cannot
 * enumerate them — which is also why each one is read-only or narrowly scoped.
 */
export const STUDIO_PREFIXES = Object.freeze([
  // POST /_api/comments/<id>/reply — the dynamic half of the comment lane.
  { prefix: '/_api/comments/', safe: 'read', unsafe: 'comment' },
  // The client bundle + stylesheet + raw client sources the dev fallback serves.
  { prefix: '/_client/', safe: 'read', unsafe: null },
  // Bundled Maude-product media (the intro showreel) and sticker packs — ours,
  // not the tenant's.
  { prefix: '/_media/', safe: 'read', unsafe: null },
  { prefix: '/_stickers/', safe: 'read', unsafe: null },
]);

/**
 * The design-system asset read lane — `/<designRoot>/…/assets/…`.
 *
 * Why it needs its own matcher rather than a `STUDIO_PREFIXES` entry: a plain
 * prefix would expose the studio's fall-through, which serves the designRoot
 * AND everything else under the repo root. On a laptop that is right; on a cell
 * it would hand a viewer the whole tenant repository.
 *
 * The readable set is therefore defined as EXACTLY the writable set:
 * `checkoutAssetRel` is the same validator the desktop's asset PUT and the
 * presence probe already run, so "what a peer may push" and "what a member may
 * read back" cannot drift apart. It requires an `assets` path segment, caps
 * depth and length, refuses traversal and control characters, allows only
 * binary asset extensions — and, because every segment must START with an
 * alphanumeric, it rejects DDR-115 runtime state (`_history/`, `_chat/`,
 * `_comments/`, `_untrusted/`, …) without needing a second rule about it.
 *
 * Reported 2026-08-13: a design system's logos, fonts and photographs all 404'd
 * in the cloud file browser while the same files rendered inside canvases. The
 * canvas ORIGIN has always had this lane (`isCanvasSafe` in the studio's
 * http.ts); the main origin never did, so nothing had declared it here and the
 * default-closed `classify` refused it as `unclassified`.
 *
 * @returns {string | null} the matched prefix, or null when this is not one.
 */
function designAssetLane(pathname) {
  const root = (process.env.MAUDE_DESIGN_ROOT ?? '.design').replace(/^\/+|\/+$/g, '');
  if (!root) return null;
  const prefix = `/${root}/`;
  if (!pathname.startsWith(prefix)) return null;
  let rel = pathname.slice(prefix.length);
  try {
    rel = decodeURIComponent(rel);
  } catch {
    return null;
  }
  return checkoutAssetRel(rel) === null ? null : prefix;
}

/**
 * The design-system tokens-CSS read lane — `/<designRoot>/…/*.css`.
 *
 * Reported 2026-08-13 (same day, same family as the asset lane above): the
 * inspector's Variables tab was empty on every cloud session — "No color
 * tokens", "No match" — while the desktop showed the full set. The client
 * fetches each DS's tokens CSS from the MAIN origin
 * (`/${designRel}/${ds.tokensCssRel}`, `useAllDsTokens` in client/app.jsx);
 * the asset lane refuses it — `.css` is deliberately outside
 * `CHECKOUT_ASSET_EXTS` so the asset PUT can never overwrite a stylesheet, and
 * a tokens file has no `assets` segment — so the default-closed `classify`
 * answered 404 and the shell had zero tokens. (Canvases still rendered styled:
 * the canvas ORIGIN serves designRoot files through its own `isCanvasSafe`
 * lane, which is why only the shell UI went blind.)
 *
 * Same shape discipline as the asset lane — `checkoutRelShape` is the shared
 * home for the segment rules (charset-safe, starts-alphanumeric ⇒ DDR-115
 * runtime state excluded, no traversal, depth/length caps) — with the
 * extension pinned to exactly `.css`. `CHECKOUT_ASSET_EXTS` itself must NOT
 * grow `.css`: that set also gates the WRITE surface, and this lane is
 * read-only by construction (`classify` grants it no unsafe capability).
 *
 * Exposure: any `.css` under designRoot becomes readable to authenticated
 * project members on the main origin — the same bytes the canvas origin
 * already serves to the same people, so no new trust boundary is crossed.
 *
 * @returns {string | null} the matched prefix, or null when this is not one.
 */
function designTokensLane(pathname) {
  const root = (process.env.MAUDE_DESIGN_ROOT ?? '.design').replace(/^\/+|\/+$/g, '');
  if (!root) return null;
  const prefix = `/${root}/`;
  if (!pathname.startsWith(prefix)) return null;
  let rel = pathname.slice(prefix.length);
  try {
    rel = decodeURIComponent(rel);
  } catch {
    return null;
  }
  const parts = checkoutRelShape(rel);
  if (!parts) return null;
  const last = parts[parts.length - 1];
  const dot = last.lastIndexOf('.');
  if (dot < 1) return null;
  return last.slice(dot + 1).toLowerCase() === 'css' ? prefix : null;
}

/**
 * Classify one request.
 *
 * @returns {{ capability: string, matched: string } | { capability: null, matched: string | null }}
 */
export function classify(method, pathname) {
  const safe = SAFE_METHODS.has(method);
  const exact = Object.hasOwn(STUDIO_ROUTES, pathname) ? STUDIO_ROUTES[pathname] : null;
  if (exact) {
    if (exact === REFUSED) return { capability: null, matched: pathname };
    return { capability: safe ? exact.safe : exact.unsafe, matched: pathname };
  }
  // Read-only by construction: an unsafe method here yields a null capability
  // with a non-null `matched`, which `decide` reports as a METHOD refusal —
  // the same shape every other read-only prefix produces.
  const design = designAssetLane(pathname) ?? designTokensLane(pathname);
  if (design) return { capability: safe ? 'read' : null, matched: design };
  let best = null;
  for (const rule of STUDIO_PREFIXES) {
    if (!pathname.startsWith(rule.prefix)) continue;
    if (!best || rule.prefix.length > best.prefix.length) best = rule;
  }
  if (best) return { capability: safe ? best.safe : best.unsafe, matched: best.prefix };
  return { capability: null, matched: null };
}

/**
 * The proxy's verdict for one request.
 *
 * `reason` is the product surface: `unclassified` means nobody has decided
 * about this route and it is being refused for that reason alone, which is a
 * very different bug report from `role`.
 *
 * @returns {{ allow: true, capability: string } | { allow: false, reason: 'unclassified'|'refused'|'method'|'role', capability: string|null }}
 */
export function decide(method, pathname, role) {
  const { capability, matched } = classify(method, pathname);
  if (capability === null) {
    if (matched === null) return { allow: false, reason: 'unclassified', capability: null };
    // A path that exists in the table but denies this METHOD half is a method
    // refusal; one marked REFUSED outright is a policy refusal.
    const entry = Object.hasOwn(STUDIO_ROUTES, matched) ? STUDIO_ROUTES[matched] : null;
    if (entry === REFUSED) return { allow: false, reason: 'refused', capability: null };
    return { allow: false, reason: 'method', capability: null };
  }
  if (!can(role, capability)) return { allow: false, reason: 'role', capability };
  return { allow: true, capability };
}

/** Every capability the manifest names — the E3 gate cross-checks this set
 *  against `role-matrix.mjs` so a typo cannot become a silent allow. */
export function capabilitiesUsed() {
  const used = new Set();
  for (const entry of Object.values(STUDIO_ROUTES)) {
    if (entry === REFUSED) continue;
    if (entry.safe) used.add(entry.safe);
    if (entry.unsafe) used.add(entry.unsafe);
  }
  for (const rule of STUDIO_PREFIXES) {
    if (rule.safe) used.add(rule.safe);
    if (rule.unsafe) used.add(rule.unsafe);
  }
  return used;
}

/** Sanity, executed at import: no capability in the table is unknown to the
 *  matrix. A typo here would `can(role, 'edti')` → false → a route that is
 *  simply never reachable, which is the quietest possible failure. */
for (const capability of capabilitiesUsed()) {
  if (!CAPABILITIES.includes(capability)) {
    throw new Error(
      `studio-manifest: '${capability}' is not a capability in role-matrix.mjs — ` +
        `one table, one authority (Cloud Phase 25 C4).`
    );
  }
}
