// The account pages — Maude v2 S9.16 (canvas 02 ob-settings: "Manage on
// cloud.maude.sh" opens these, signed in).
//
//   /account                     the overview: plan line + the five doors
//   /account/people              People and invites — one table of every
//                                person × every project you own, with what
//                                each can do there; the requests to edit and
//                                the invitations nobody opened on top; and
//                                every project shared with you (your access
//                                only; nobody else's address). Its POSTs
//                                change a role, remove someone from one
//                                project or from all of yours, answer a
//                                request, send an invitation again or cancel
//                                it — each through the access authority
//                                (access-forward.mjs), which decides
//   /account/billing             Billing and plan — the trial's days left, each
//                                owned project's plan, and the S9.15 plan
//                                picker (it POSTs to /projects/<id>/billing/plan)
//   /account/macs                Your Macs — the apps signed in to the account,
//                                with Sign out. The stored credential never
//                                reaches the page, not even its hash: a row is
//                                named by a handle derived from it.
//   /account/ai-keys             AI keys — the person's own provider key for the
//                                AI in a Cloud project in the browser. Write-only
//                                (provider + last four, never the key), Add or
//                                Replace only within 10 minutes of a sign-in,
//                                every change audited and e-mailed (ai-keys.mjs,
//                                feature-cloud-cell-agent-byok 1.2).
//   /account/download            Download everything — the owner-only .zip per
//                                project (each project's own download page) and
//   /account/download/account.json  the account's own details, streamed
//   /account/delete              Delete the account — typed confirmation, then
//                                sign-in, Macs and memberships end and the name
//                                and address are removed. Refused while the
//                                account still owns a project that is not
//                                deleted (each goes through its own
//                                export-gated delete, DDR-193 §3).
//
// Every page: session required, `Cache-Control: no-store`, no script. Every
// POST: same-origin (Origin, when sent, must be this origin; the edge's
// Fetch-Metadata gate runs first) AND a CSRF field derived from the session
// with a server-side key — the operator surface's shape (operator.mjs
// `deriveCsrf`), domain-separated so the two tokens never coincide. Fails
// closed when no key is configured.
//
// The trial claim (`trial_claims`, S9.15) is deliberately NOT touched by a
// deletion: it is keyed by the address's hash so a re-signup on the same
// address gets no second trial.

import { rankOf } from '../studio/access/roles.ts';
import { notYours, pageAccessCall, transferOwnership } from './access-forward.mjs';
import { sha256Hex } from './accounts.mjs';
import {
  AiKeyError,
  aiKeysAvailable,
  listKeys,
  notifyKeyChange,
  PROVIDER_LABEL,
  putKey,
  REAUTH_WINDOW_MS,
  recentSignIn,
  removeKey,
} from './ai-keys.mjs';
import { lastOpens } from './analytics.mjs';
import { SESSION_COOKIE } from './auth-routes.mjs';
import { formatDay, TRIAL_DAYS, trialView } from './billing.mjs';
import { appShell, avatar, icon, sheetActions, statusWord, who } from './brand.mjs';
import { STATE_COPY } from './dashboard.mjs';
import { audit, checkoutOpen } from './db.mjs';
import { pageCsp, sameOriginPost, spend } from './edge.mjs';
import { mentionEmailsOn } from './mentions.mjs';
import { verifyCsrf } from './operator.mjs';
import {
  CAN_VIEW_UNAVAILABLE,
  canvasName,
  ROLE_MEANING,
  roleSelect,
  roleWord as roleWordFor,
} from './people-page.mjs';
import { ownerPlan } from './plan-copy.mjs';
import pricingCatalog from './pricing.json' with { type: 'json' };
import { cellHolds, planState } from './project-access.mjs';
import { listExports as exportGenerationsFor } from './project-admin.mjs';
import { nudgeCellRevocations } from './provision.mjs';

const DAY_MS = 86_400_000;

/** Must match the cell's ACCESS_TOKEN_TTL_MS (project-routes.mjs quotes the same). */
const ACCESS_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

/** How many account files one account may take in ten minutes. */
export const ACCOUNT_EXPORT_LIMIT = 6;
const ACCOUNT_EXPORT_WINDOW_MS = 10 * 60_000;

/** Where a deleted account's address goes: unique, unroutable, not an address anyone holds. */
export const DELETED_EMAIL_DOMAIN = 'deleted.invalid';

/**
 * Settings, one page of cards (canvas 16, ts-settings): each card is one area
 * with its state and one action, and the detail page sits behind it. No strip
 * of tabs — a detail page says "Settings › …" above its title and that is the
 * way back. Billing is not an account thing (an account is free; a PROJECT has
 * a plan), so the account's card is Plans: one line per project you own.
 */
export const ACCOUNT_SECTIONS = Object.freeze([
  { key: 'account', href: '/account', label: 'Settings' },
  { key: 'plans', href: '/account/plans', label: 'Plans', ownersOnly: true },
  { key: 'notifications', href: '/account/notifications', label: 'Notifications' },
  { key: 'devices', href: '/account/devices', label: 'Devices' },
  { key: 'invitations', href: '/account/people', label: 'Shared with you', membersOnly: true },
  { key: 'ai-keys', href: '/account/ai-keys', label: 'AI keys' },
  { key: 'download', href: '/account/download', label: 'Download everything' },
  { key: 'delete', href: '/account/delete', label: 'Delete the account' },
]);

const CSS = `
  .tabs { display: flex; flex-wrap: wrap; gap: var(--space-1); margin: 0 0 var(--space-5); padding: 0; list-style: none; }
  .tabs a { display: inline-flex; align-items: center; height: 28px; padding: 0 var(--space-3); border-radius: var(--radius-md); color: var(--fg-1); font-size: var(--type-sm); text-decoration: none; }
  .tabs a:hover { background: var(--bg-3); color: var(--fg-0); }
  .tabs a[aria-current="page"] { background: var(--bg-3); color: var(--fg-0); font-weight: var(--weight-semibold); }
  .tabs a.danger { color: var(--status-error-text); }
  .card h2 { margin: 0 0 var(--space-3); font-family: var(--font-body); font-size: var(--type-base); line-height: var(--lh-base); }
  .doors { display: grid; gap: 0; padding: 0; margin: 0; list-style: none; border-radius: var(--radius-lg); background: var(--bg-1); box-shadow: var(--shadow-sm), inset 0 0 0 0.5px var(--border-default); overflow: hidden; }
  .doors li + li { box-shadow: inset 0 0.5px 0 var(--border-subtle); }
  .doors a { display: block; padding: var(--space-3) var(--space-5); color: var(--fg-0); font-size: var(--type-sm); text-decoration: none; }
  .doors a:hover { background: var(--bg-3); }
  .doors a.danger { color: var(--status-error-text); }
  .plan-line { font-size: var(--type-base); font-weight: var(--weight-semibold); margin: 0 0 var(--space-2); }
  .picker { display: grid; gap: var(--space-2); margin: var(--space-3) 0 0; }
  .picker label { display: flex; gap: var(--space-2); align-items: baseline; margin: 0; font-size: var(--type-sm); font-weight: var(--weight-regular); color: var(--fg-0); }
  .picker-int { display: flex; flex-wrap: wrap; gap: var(--space-4); padding-top: var(--space-1); }
  .ma-set--plans { align-items: start; }
  ul.what { margin: var(--space-2) 0 0; padding-left: var(--space-5); line-height: var(--lh-base); }
  input[name=confirm] { max-width: 26rem; }
`;

function esc(s) {
  return String(s).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** The plan line of canvas ob-settings: "Free trial · 12 days left". */
export function trialLine(trial) {
  if (trial?.state === 'trialing') {
    return `Free trial · ${plural(trial.daysLeft, 'day left', 'days left')}`;
  }
  if (trial?.state === 'ended') return `Free trial · ended on ${formatDay(trial.endsAt)}`;
  return `Free trial · ${TRIAL_DAYS} days, from your next sign-in`;
}

/** CONTRACT §4 times: relative first, then "6 Oct, 14:05" (24-hour, UTC). */
export function when(ms, { now = Date.now() } = {}) {
  const t = Number(ms);
  if (!Number.isFinite(t) || t <= 0) return 'never';
  const ago = now - t;
  if (ago >= 0 && ago < 60_000) return 'just now';
  if (ago >= 0 && ago < 3_600_000) return `${Math.floor(ago / 60_000)} min ago`;
  if (ago >= 0 && ago < 86_400_000)
    return plural(Math.floor(ago / 3_600_000), 'hour ago', 'hours ago');
  if (ago >= 0 && ago < 2 * 86_400_000) return 'yesterday';
  const d = new Date(t);
  const date = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const time = d.toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'UTC',
  });
  return `${date}, ${time}`;
}

// ------------------------------------------------------------------ the shell

/** A Settings detail page: the shell says "Settings ›" above the title (brand.mjs). */
function page(title, body, { account, active, lede = null, wide = false, crumb = null }) {
  return appShell({
    account,
    title,
    active,
    lede,
    wide,
    crumb,
    extraCss: CSS,
    body,
  });
}

const notices = ({ error, notice }) =>
  `${error ? `<p class="error">${esc(error)}</p>` : ''}${notice ? `<p class="ok">${esc(notice)}</p>` : ''}`;

const csrfField = (csrf) => `<input type="hidden" name="csrf" value="${esc(csrf ?? '')}">`;

// ------------------------------------------------------------------ overview

const setCard = ({ icon: ic, title, state = null, body = '', actions = '', cls = '' }) =>
  `<section class="ma-card${cls ? ` ${cls}` : ''}"><h2 class="ma-set-h">${icon(ic, 16)}${esc(title)}${state ?? ''}</h2>${body}${actions ? `<div class="ma-set-a">${actions}</div>` : ''}</section>`;

/**
 * Settings (canvas 16, ts-settings): the whole account on one page.
 *
 * @param {object} args
 * @param {object[]} [args.plans]     projects this account owns, each `{ id, name, line, tone }`
 * @param {object[]|null} [args.devices]  signed-in apps `{ label, last_used_at }`, null when not read
 * @param {boolean|null} [args.mentions]  the mention e-mail switch, null when not read
 * @param {number} [args.sharedCount]  projects shared with this account
 * @param {boolean} [args.aiKeys]  show the AI keys card (the Worker holds a KEK)
 */
export function overviewPage({
  account,
  trial,
  plans = [],
  devices = null,
  mentions = null,
  sharedCount = 0,
  aiKeys = false,
  now = Date.now(),
}) {
  const owns = plans.length > 0 || Number(account?.owns ?? 0) > 0;
  const name = String(account?.name ?? '').trim();
  const cards = [
    setCard({
      icon: 'people',
      title: 'Account',
      body: `<dl class="ma-kv">
          <dt>E-mail</dt><dd>${esc(account.email)}</dd>
          ${name ? `<dt>Name</dt><dd>${esc(name)}</dd>` : ''}
          <dt>Free trial</dt><dd>${esc(trialLine(trial).replace(/^Free trial · /, ''))}</dd>
        </dl>`,
      actions:
        '<form method="post" action="/auth/logout"><button type="submit" class="btn btn--sm">Sign out</button></form>',
    }),
    owns
      ? setCard({
          icon: 'export',
          title: 'Plans',
          state: statusWord('ok', plural(plans.length, 'project', 'projects')),
          body: `<p class="ma-set-p">The account is free. Each project you own has its own plan.</p>
            <ul class="ma-set-list">${plans
              .slice(0, 4)
              .map(
                (p) =>
                  `<li><a href="/projects/${esc(p.id)}/billing">${esc(p.name || p.id)}</a>${statusWord(p.tone ?? 'ok', p.line)}</li>`
              )
              .join('')}</ul>`,
          actions: `<a class="btn btn--sm" href="/account/plans">${plans.length > 4 ? `All ${plans.length} plans` : 'Choose or change a plan'}</a>`,
        })
      : setCard({
          icon: 'export',
          title: 'Plans',
          body: '<p class="ma-set-p">The account is free. A plan belongs to a project — start one and it has 14 days free.</p>',
          actions: '<a class="btn btn--sm btn--primary" href="/projects/new">Start a project</a>',
        }),
    setCard({
      icon: 'pulse',
      title: 'Notifications',
      state:
        mentions === null
          ? ''
          : statusWord(mentions ? 'ok' : 'off', mentions ? 'E-mails on' : 'E-mails off'),
      body: '<p class="ma-set-p">An e-mail when someone mentions you while Maude is closed.</p>',
      actions: '<a class="btn btn--sm" href="/account/notifications">Change</a>',
    }),
    setCard({
      icon: 'laptop',
      title: 'Devices',
      state:
        devices === null
          ? ''
          : statusWord(
              devices.length ? 'ok' : 'off',
              devices.length ? `${devices.length} signed in` : 'None'
            ),
      body: devices?.length
        ? `<ul class="ma-set-list">${devices
            .slice(0, 3)
            .map(
              (d) =>
                `<li><span>${esc(d.label || 'A Maude app')}</span><span class="ma-quiet">${d.last_used_at ? `used ${esc(when(d.last_used_at, { now }))}` : 'not used yet'}</span></li>`
            )
            .join('')}</ul>`
        : '<p class="ma-set-p">Every computer where the Maude app is signed in to this account — Mac, Windows or Linux.</p>',
      actions: '<a class="btn btn--sm" href="/account/devices">Manage devices</a>',
    }),
    // Only where the Worker can hold a key at all (a KEK is set): the feature
    // is dark until the owner turns it on, and a card for a dark feature is a
    // door to a page that says "not available".
    ...(aiKeys
      ? [
          setCard({
            icon: 'lock',
            title: 'AI keys',
            body: '<p class="ma-set-p">Your own key for the AI in a Cloud project in your browser. Your provider bills you directly.</p>',
            actions: '<a class="btn btn--sm" href="/account/ai-keys">Manage keys</a>',
          }),
        ]
      : []),
    ...(owns
      ? []
      : [
          setCard({
            icon: 'folder',
            title: 'Shared with you',
            state: statusWord(
              sharedCount ? 'ok' : 'off',
              plural(sharedCount, 'project', 'projects')
            ),
            body: '<p class="ma-set-p">Projects other people invited you to, and what you can do in each.</p>',
            actions: '<a class="btn btn--sm" href="/account/people">See them</a>',
          }),
        ]),
    setCard({
      icon: 'file',
      title: 'Your data',
      body: '<p class="ma-set-p">Every project you own as a .zip of its whole history, and one file about your account. Downloads keep working after a plan ends.</p>',
      actions: '<a class="btn btn--sm" href="/account/download">Download everything</a>',
    }),
    setCard({
      icon: 'close',
      title: 'Delete the account',
      cls: 'ma-card--danger',
      body: `<p class="ma-set-p">${owns ? 'Delete your projects first — each one offers its download before it goes.' : 'Removes your name and address and signs out every device. It cannot be undone.'}</p>`,
      actions: '<a class="btn btn--sm btn--ghost" href="/account/delete">Delete the account…</a>',
    }),
  ];
  return appShell({
    account,
    title: 'Settings',
    active: 'account',
    extraCss: CSS,
    body: `<div class="ma-set">${cards.join('\n')}</div>`,
  });
}

// -------------------------------------------------------------------- people

const dayCount = (ms) => Math.max(0, Math.floor(ms / DAY_MS));

/**
 * People and invites (canvas 16, cl-people).
 *
 * A row is a person, a column is a project THIS ACCOUNT OWNS, a cell is what
 * they can do there. The requests to edit and the invitations nobody opened
 * sit on top, because those are the two things waiting on the owner. Projects
 * merely shared with the account are a separate list below and carry no
 * control: nobody manages a project they do not own.
 *
 * No script: a cell's change is a <details> holding one small form; the
 * checkboxes belong to the one bulk form through the `form` attribute.
 *
 * @param {object} args
 * @param {{project: object, people: object[], grants: object[], invites: object[], requests: object[]}[]} args.owned
 * @param {{project: object, ownerName: string|null, role: string|null, grants: object[]}[]} args.shared
 * @param {Map<string, number>|null} [args.lastOpen]  account id → last time they opened one of these projects
 */
export function accountPeoplePage({
  account,
  owned: ownedIn = [],
  shared = [],
  csrf = null,
  lastOpen = null,
  transfers = { incoming: [], outgoing: [] },
  tab = 'everyone',
  q = '',
  only = null,
  sheet = null,
  sheetProject = null,
  error = null,
  notice = null,
  now = Date.now(),
}) {
  let owned = ownedIn;
  const projectName = (p) => p.name || p.id;
  const post = (fields, button, { cls = '' } = {}) =>
    `<form class="inline" method="post" action="/account/people">${csrfField(csrf)}${Object.entries(
      fields
    )
      .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
      .join(
        ''
      )}<button type="submit" class="btn btn--sm${cls ? ` ${cls}` : ''}">${esc(button)}</button></form>`;

  // ---- which project: "All projects" or one of them (?in=<id>) — a person is
  // always seen beside the project they are on, never in a heap (owner, 2026-11-27).
  const allOwned = owned;
  const inProject = only ? (allOwned.find((o) => o.project.id === only) ?? null) : null;
  if (inProject) owned = [inProject];
  const peopleIn = (o) =>
    new Set([...o.people, ...o.grants].map((x) => x.account_id).filter((id) => id !== account.id))
      .size;
  const chips =
    allOwned.length > 1
      ? `<nav class="ma-chips" aria-label="Which project">
        <a class="ma-chip" href="/account/people"${inProject ? '' : ' aria-current="page"'}>All projects</a>
        ${allOwned
          .map(
            (o) =>
              `<a class="ma-chip" href="/account/people?in=${encodeURIComponent(o.project.id)}"${inProject?.project.id === o.project.id ? ' aria-current="page"' : ''}>${esc(projectName(o.project))} <span class="ma-count">${peopleIn(o)}</span></a>`
          )
          .join('')}
      </nav>`
      : '';

  // ---- everyone, once
  const persons = new Map();
  for (const { people, grants } of owned) {
    for (const p of [...people, ...grants]) {
      if (!persons.has(p.account_id)) {
        persons.set(p.account_id, { account_id: p.account_id, email: p.email, name: p.name });
      }
    }
  }
  const everyone = [...persons.values()].sort((a, b) => {
    if (a.account_id === account.id) return -1;
    if (b.account_id === account.id) return 1;
    return String(a.email).localeCompare(String(b.email));
  });

  // ---- the three lists (canvas 16, cl-people) and Find someone. Filtering is
  // done here, on rows this account may already see; `tab` and `q` only ever
  // narrow that set. "Not here in 30 days" exists only when opens are
  // recorded — without them nobody can be said to have stayed away.
  const isOwnerSomewhere = (p) =>
    owned.some((o) => o.people.some((x) => x.account_id === p.account_id && x.role === 'owner'));
  const lists = {
    everyone,
    owners: everyone.filter(isOwnerSomewhere),
    ...(lastOpen ? { quiet: everyone.filter((p) => !lastOpen.has(p.account_id)) } : {}),
  };
  const activeTab = Object.hasOwn(lists, tab) ? tab : 'everyone';
  const needle = String(q ?? '')
    .trim()
    .toLowerCase();
  const shown = lists[activeTab].filter(
    (p) =>
      !needle ||
      String(p.email ?? '')
        .toLowerCase()
        .includes(needle) ||
      String(p.name ?? '')
        .toLowerCase()
        .includes(needle)
  );
  const TAB_WORD = { everyone: 'Everyone', owners: 'Owners', quiet: 'Not here in 30 days' };
  const tabHref = (key) => {
    const params = new URLSearchParams({
      ...(inProject ? { in: inProject.project.id } : {}),
      ...(key === 'everyone' ? {} : { tab: key }),
      ...(needle ? { q: needle } : {}),
    });
    const qs = params.toString();
    return `/account/people${qs ? `?${qs}` : ''}`;
  };
  const finder = owned.length
    ? `<nav class="ma-tabs" aria-label="Lists of people">${Object.keys(lists)
        .map(
          (key) =>
            `<a class="ma-tab" href="${esc(tabHref(key))}"${key === activeTab ? ' aria-current="page"' : ''}>${esc(TAB_WORD[key])} <span class="ma-count">${lists[key].length}</span></a>`
        )
        .join('')}<span class="ma-tabs-sp"></span>
       <form class="ma-filter" role="search" method="get" action="/account/people">
         ${activeTab === 'everyone' ? '' : `<input type="hidden" name="tab" value="${esc(activeTab)}">`}
         ${inProject ? `<input type="hidden" name="in" value="${esc(inProject.project.id)}">` : ''}
         ${icon('search', 13)}<input type="search" name="q" value="${esc(needle)}" maxlength="80" placeholder="Find someone" aria-label="Find someone">
         <button type="submit" class="ma-sr">Find</button>
       </form></nav>`
    : '';

  // ---- handing a project over: offers TO this account, and offers it made
  const offers = [
    ...transfers.incoming.map(
      (x) => `<div class="ma-need">${icon('people')}
        <span class="ma-need-t"><strong>${esc(String(x.from_name ?? '').trim() || 'The owner')} wants to make you the owner of ${esc(x.project_name || x.project_id)}</strong>
          <span>Nothing changes unless you accept. The owner decides who is on the project and pays for it when it has a plan.</span></span>
        <span class="ma-need-a">
          ${post({ do: 'transfer-decline', transfer: x.id }, 'Decline', { cls: 'btn--ghost' })}
          ${post({ do: 'transfer-accept', transfer: x.id }, 'Become the owner', { cls: 'btn--primary' })}
        </span>
      </div>`
    ),
    ...transfers.outgoing.map(
      (x) => `<div class="ma-need">${icon('people')}
        <span class="ma-need-t"><strong>You offered ${esc(x.project_name || x.project_id)} to ${esc(String(x.to_name ?? '').trim() || x.to_email)}</strong>
          <span>Waiting for them to accept. You are still the owner.</span></span>
        <span class="ma-need-a">${post({ do: 'transfer-cancel', transfer: x.id, project: x.project_id }, 'Take the offer back', { cls: 'btn--ghost' })}</span>
      </div>`
    ),
  ];
  const offersHtml = offers.length
    ? `<div class="ma-card ma-gap-b"><h2 class="ma-card-h">A new owner <small>${offers.length}</small></h2>${offers.join('\n')}</div>`
    : '';

  // ---- what is waiting on the owner
  const requests = owned.flatMap(({ project, requests: list = [] }) =>
    list.map((r) => ({ ...r, project }))
  );
  const invites = owned.flatMap(({ project, invites: list = [] }) =>
    list.map((i) => ({ ...i, project }))
  );
  const requestRows = requests
    .map(
      (
        r
      ) => `<div class="ma-need">${avatar(String(r.name ?? '').trim() || r.email, { size: 'lg', seed: r.email })}
        <span class="ma-need-t"><strong>${esc(String(r.name ?? '').trim() || r.email)} · ${esc(projectName(r.project))}</strong>
          <span>${r.canvas_path ? `on ${esc(canvasName(r.canvas_path))} · ` : ''}asked ${esc(when(r.created_at, { now }))}</span></span>
        <span class="ma-need-a">
          ${post({ do: 'request-decline', project: r.project.id, request: r.id }, 'Not now')}
          ${post({ do: 'request-allow', project: r.project.id, request: r.id }, 'Allow editing', { cls: 'btn--primary' })}
        </span>
      </div>`
    )
    .join('\n');
  const inviteRows = invites
    .map((i) => {
      const sent = dayCount(now - Number(i.created_at ?? now));
      const left = Math.max(1, Math.ceil((Number(i.expires_at) - now) / DAY_MS));
      const where = i.canvas_path ? ` on ${esc(canvasName(i.canvas_path))}` : '';
      return `<div class="ma-need">${avatar(i.email, { size: 'lg', seed: i.email, tone: 'grey' })}
        <span class="ma-need-t"><strong>${esc(i.email)} · ${esc(projectName(i.project))}</strong>
          <span>${esc(roleWordFor(i.role))}${where} · sent ${sent === 0 ? 'today' : `${plural(sent, 'day', 'days')} ago`}, works ${plural(left, 'more day', 'more days')}</span></span>
        ${
          i.id
            ? `<span class="ma-need-a">
                 ${post({ do: 'invite-cancel', project: i.project.id, invite: i.id }, 'Cancel invite', { cls: 'btn--ghost' })}
                 ${post({ do: 'invite-resend', project: i.project.id, invite: i.id }, 'Send again')}
               </span>`
            : ''
        }
      </div>`;
    })
    .join('\n');
  const waiting =
    requests.length || invites.length
      ? `<div class="ma-cols ${requests.length && invites.length ? 'ma-cols--1-1' : ''} ma-gap-b">
           ${requests.length ? `<div class="ma-card"><h2 class="ma-card-h">Asks to edit <small>${requests.length}</small></h2>${requestRows}</div>` : ''}
           ${invites.length ? `<div class="ma-card"><h2 class="ma-card-h">Invites not opened <small>${invites.length}</small></h2>${inviteRows}</div>` : ''}
         </div>`
      : '';

  // ---- the matrix: a cell is what they can do there — click it to change
  const cell = (person, { project, people, grants, canView = true }) => {
    const member = people.find((p) => p.account_id === person.account_id);
    const theirs = grants.filter((g) => g.account_id === person.account_id);
    const parts = [];
    if (member?.role === 'owner') {
      parts.push(`<span class="ma-mrole ma-mrole--own">${esc(roleWordFor('owner'))}</span>`);
    } else if (member) {
      parts.push(`<details class="ma-at-d"><summary aria-label="Change what ${esc(person.email)} can do on ${esc(projectName(project))}"><span class="ma-mrole">${esc(roleWordFor(member.role))}</span></summary>
          <div class="ma-pop"><form method="post" action="/account/people">
            ${csrfField(csrf)}
            <input type="hidden" name="project" value="${esc(project.id)}">
            <input type="hidden" name="account" value="${esc(person.account_id)}">
            ${roleSelect('role', member.role, { label: `What ${person.email} can do on ${projectName(project)}`, canView })}
            <button type="submit" name="do" value="role" class="btn btn--sm btn--primary">Save</button>
            <button type="submit" name="do" value="remove" class="btn btn--sm btn--ghost">Remove from ${esc(projectName(project))}</button>
            <button type="submit" name="do" value="transfer-offer" class="btn btn--sm btn--ghost">Offer to make them the owner of ${esc(projectName(project))}</button>
          </form></div>
        </details>`);
    }
    for (const g of theirs) {
      parts.push(
        `<span class="ma-mrole">${esc(roleWordFor(g.role))}</span> <span class="ma-quiet">on ${esc(canvasName(g.canvas_path))} only</span>`
      );
    }
    return `<td class="ma-at">${parts.length ? parts.join(' ') : '<span class="ma-mrole ma-mrole--none" aria-label="No access">—</span>'}</td>`;
  };
  const rows = shown
    .map((person) => {
      const self = person.account_id === account.id;
      const seen = lastOpen ? lastOpen.get(person.account_id) : null;
      const name = String(person.name ?? '').trim();
      return `<tr>
        <td><span class="ma-who-row">${
          self
            ? '<span class="ma-pick-sp"></span>'
            : `<input type="checkbox" class="ma-pick-box" name="people" value="${esc(person.account_id)}" form="bulk" aria-label="Select ${esc(person.email)}">`
        }${who({ name: self ? 'You' : name || person.email, sub: self || name ? person.email : null, seed: person.email })}</span></td>
        ${owned.map((o) => cell(person, o)).join('')}
        ${lastOpen ? `<td class="ma-quiet">${seen ? esc(when(seen, { now })) : '—'}</td>` : ''}
      </tr>`;
    })
    .join('\n');
  const canViewAll = owned.every((o) => o.canView !== false);
  const matrix = owned.length
    ? `<div class="ma-card ma-card--clip">
         <h2 class="ma-sr">Projects you own</h2>
         ${finder}
         <div class="ma-scroll"><table class="ma-table ma-matrix">
         <thead><tr><th scope="col">Person</th>${owned
           .map(
             ({ project }) =>
               `<th scope="col" class="ma-pcol"><a href="/projects/${esc(project.id)}/people" title="Open ${esc(projectName(project))} › People">${icon('folder', 12)}${esc(projectName(project))}</a></th>`
           )
           .join('')}${lastOpen ? '<th scope="col">Last here</th>' : ''}</tr></thead>
         <tbody>${rows || `<tr><td colspan="${owned.length + (lastOpen ? 2 : 1)}" class="ma-quiet">Nobody here matches.</td></tr>`}</tbody>
       </table></div>
       ${
         everyone.length > 1
           ? `<details class="ma-more"><summary>Tick people to change their role, add them to a project or remove them — how that works</summary>
                <p>A bulk change is checked for everyone selected before anything changes: one person or project that is
                not yours stops all of it. If a role change then fails part-way it is put back; if adding or removing
                fails part-way, this page says exactly who was done. Adding someone at a role they already hold on one
                of your projects (or a lower one) needs no new invitation; a higher role is sent as an invitation they
                accept. Removing takes effect at once for opening a project. Someone already in a project is
                disconnected within minutes, and at the latest ${Math.round(ACCESS_TOKEN_TTL_MS / 3_600_000)} hours later.${
                  canViewAll
                    ? ''
                    : ` ${esc(CAN_VIEW_UNAVAILABLE.replace('this project', 'some of these projects'))}`
                }</p></details>
              <form id="bulk" class="island ma-bulk" method="post" action="/account/people">
                ${csrfField(csrf)}
                <strong class="ma-bulk-n"><span class="ma-sr">For the selected people:</span></strong>
                <select name="project" aria-label="Project">${owned
                  .map(
                    ({ project }) =>
                      `<option value="${esc(project.id)}">${esc(projectName(project))}</option>`
                  )
                  .join('')}</select>
                ${roleSelect('role', 'member', { label: 'Role in that project', canView: canViewAll })}
                <button type="submit" name="do" value="role-bulk" class="btn btn--sm">Change role in that project</button>
                <button type="submit" name="do" value="add-bulk" class="btn btn--sm">Add to that project</button>
                <label class="ma-bulk-sure"><input type="checkbox" name="sure" value="yes"> I mean it: remove them from every project I own, and cancel their open invitations</label>
                <button type="submit" name="do" value="remove-all" class="btn btn--sm k-btn-danger">Remove from account</button>
              </form>`
           : ''
}
       </div>`
    : '';

  const sharedRows = shared
    .map(({ project, ownerName, role, grants }) => {
      const access = [
        ...(role ? [`<span class="ma-mrole">${esc(roleWordFor(role))}</span>`] : []),
        ...grants.map(
          (g) =>
            `<span class="ma-mrole">${esc(roleWordFor(g.role))} on ${esc(canvasName(g.canvas_path))} only</span>`
        ),
      ].join(' ');
      const owner = String(ownerName ?? '').trim();
      return `<tr><td><span class="ma-who">${`<span class="ma-who-t"><strong>${esc(project.name || project.id)}</strong>${owner ? `<span>${esc(owner)}’s project</span>` : ''}</span>`}</span></td><td>${access}</td></tr>`;
    })
    .join('\n');
  const sharedHtml =
    owned.length && !shared.length
      ? ''
      : `<div class="ma-card ma-card--clip ma-gap"><h2 class="ma-card-h">Shared with you <small>${shared.length || ''}</small></h2>${
          shared.length
            ? `<table class="ma-table"><thead><tr><th scope="col">Project</th><th scope="col">What you can do</th></tr></thead><tbody>${sharedRows}</tbody></table>`
            : '<p class="ma-card-p">Nothing is shared with you yet.</p>'
        }</div>`;

  const summary = owned.length
    ? [
        `${plural(everyone.length, 'person', 'people')} in ${plural(owned.length, 'project', 'projects')}`,
        ...(requests.length
          ? [`${requests.length} ${requests.length === 1 ? 'asks' : 'ask'} to edit`]
          : []),
        ...(invites.length ? [`${plural(invites.length, 'invite', 'invites')} not opened`] : []),
      ].join(' · ')
    : 'Who can open what, across every project you own.';

  // ---- Invite people: a sheet over this page (no script — its own address).
  // An invitation belongs to ONE project, so the sheet first asks which.
  let sheetHtml = null;
  if (sheet === 'invite' && owned.length) {
    const target = owned.find((o) => o.project.id === sheetProject)?.project ?? null;
    sheetHtml = target
      ? {
          title: `Invite people to ${projectName(target)}`,
          sub: 'They get an email with a link. If they have no Maude account yet, the link makes one.',
          back: '/account/people',
          body: `<form method="post" action="/projects/${esc(target.id)}/people">
              ${csrfField(csrf)}
              <span class="field"><label for="invite-email">Their email</label><input type="email" id="invite-email" name="email" required maxlength="254" autofocus></span>
              <span class="field"><label for="invite-role">What they can do</label>${roleSelect('role', 'member', { canView: owned.find((o) => o.project.id === target.id)?.canView !== false }).replace('<select ', '<select id="invite-role" ')}</span>
              ${sheetActions({ back: '/account/people', submit: 'Send invitation' })}
            </form>`,
        }
      : {
          title: 'Invite people',
          sub: 'An invitation is to one project. Which one?',
          back: '/account/people',
          body: `<div class="ma-pick" role="list">${owned
            .map(
              ({ project, people }) =>
                `<a class="ma-pick-o" role="listitem" href="/account/people?sheet=invite&amp;project=${encodeURIComponent(project.id)}"><span><strong>${esc(projectName(project))}</strong><span>${plural(people.length, 'person', 'people')}</span></span></a>`
            )
            .join('')}</div>
            <div class="ma-sheet-a"><span class="ma-sp"></span><a class="btn" href="/account/people">Cancel</a></div>`,
        };
  }

  return appShell({
    account: owned.length ? { ...account, owns: account?.owns ?? owned.length } : account,
    title: owned.length ? 'People' : 'Shared with you',
    lede: owned.length
      ? summary
      : 'Projects other people invited you to, and what you can do in each.',
    // An owner reaches People from the top nav; somebody who owns nothing
    // reaches it from Settings (Settings › Shared with you).
    active: owned.length ? 'people' : 'invitations',
    wide: true,
    actions: owned.length
      ? `<a class="btn btn--primary" href="/account/people?sheet=invite">${icon('plus', 14)}Invite people</a>`
      : '',
    sheet: sheetHtml,
    extraCss: CSS,
    body: `${notices({ error, notice })}
     ${offersHtml}
     ${waiting}
     ${chips}
     ${inProject ? `<p class="ma-quiet ma-gap-b" style="margin-top:calc(-1 * var(--space-2))">Only ${esc(projectName(inProject.project))}. Invites, roles and removing someone also live on <a href="/projects/${esc(inProject.project.id)}/people">the project’s own People</a>.</p>` : ''}
     ${matrix}
     ${sharedHtml}`,
  });
}

// ------------------------------------------------------------------- billing

/** One project's plan as its owner reads it (plan-copy.mjs) — a row with no plan shows its state. */
function projectPlanLine(project, { now }) {
  const plan = ownerPlan(project, { now });
  return {
    ...plan,
    line:
      plan.line ??
      (project.state === 'active'
        ? 'Free — no plan'
        : (STATE_COPY[project.state] ?? { label: project.state }).label),
  };
}

/** The S9.15 plan picker: today's Checkout, converting THIS trial project. */
function planPicker(project, csrf) {
  const plans = pricingCatalog.plans
    .map(
      (p, i) =>
        `<label><input type="radio" name="plan" value="${esc(p.id)}"${i === 0 ? ' checked' : ''} required> ${esc(p.name)} <span class="quiet">${esc(p.summary ?? '')}</span></label>`
    )
    .join('');
  return `<form class="picker" method="post" action="/projects/${esc(project.id)}/billing/plan">
      ${csrfField(csrf)}
      ${plans}
      <div class="picker-int" role="radiogroup" aria-label="Billed"><label><input type="radio" name="interval" value="monthly" checked> Monthly</label><label><input type="radio" name="interval" value="annual"> Annual — two months free</label></div>
      <div><button type="submit" class="btn btn--primary btn--sm">Choose a plan</button></div>
    </form>`;
}

/** A plan's tone (plan-copy.mjs) as a status word's dot. */
export const PLAN_DOT = { ok: 'ok', warn: 'warn', stop: 'off' };

/** The account's plan lines, for the Plans card on Settings. */
export function planLines(projects, { now = Date.now() } = {}) {
  return projects.map((project) => {
    const { line, tone } = projectPlanLine(project, { now });
    return { id: project.id, name: project.name, line, tone: PLAN_DOT[tone] ?? 'ok' };
  });
}

/** Settings › Plans: one card per project you own, with its plan, and the picker where one can be chosen. */
export function accountBillingPage({ account, trial, projects = [], csrf, now = Date.now() }) {
  const rows = projects
    .map((project) => {
      // The picker wherever a plan can be chosen: a trial, a project whose free
      // time ended, a Promo whose end date is near. A Promo with no end near
      // says Promo and offers nothing to choose (canvas 16, cl-promo-owner).
      const { line, canChoose, tone } = projectPlanLine(project, { now });
      const picker = canChoose ? planPicker(project, csrf) : '';
      return `<section class="ma-card">
        <h2 class="ma-set-h">${icon('folder', 16)}${esc(project.name || project.id)}${statusWord(PLAN_DOT[tone] ?? 'ok', line)}</h2>
        ${picker}
        <div class="ma-set-a"><a class="btn btn--sm btn--ghost" href="/projects/${esc(project.id)}/billing">Billing details and invoices</a></div>
      </section>`;
    })
    .join('\n');
  return page(
    'Plans',
    projects.length
      ? `<div class="ma-set ma-set--plans">${rows}</div><p class="ma-quiet ma-gap">${esc(trialLine(trial))} · payment details are handled by Stripe.</p>`
      : '<div class="ma-card ma-card--pad"><p class="ma-set-p">You own no projects, so nothing is billed. <a href="/projects/new">Start a project</a></p></div>',
    {
      account,
      active: 'plans',
      lede: 'The account is free — each project you own has its own plan.',
    }
  );
}

// ---------------------------------------------------------------------- macs

/**
 * A row's handle: derived from the stored id, never the id. The stored id is
 * the credential's hash and the lookup key; the page needs neither.
 */
export async function macHandle(storedId) {
  const bytes = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`maude-mac-handle:${storedId}`)
  );
  return [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 24);
}

export function macsPage({
  account,
  macs = [],
  csrf,
  notice = null,
  error = null,
  now = Date.now(),
}) {
  const rows = macs
    .map(
      (m) => `<tr>
        <td><span class="ma-who">${icon('laptop', 16)}<strong>${esc(m.label || 'A Maude app')}</strong></span></td>
        <td class="ma-quiet">${esc(when(m.created_at, { now }))} · ${m.last_used_at ? `last used ${esc(when(m.last_used_at, { now }))}` : 'not used yet'}</td>
        <td><form class="inline" method="post" action="/account/devices">
          ${csrfField(csrf)}
          <input type="hidden" name="mac" value="${esc(m.handle)}">
          <button type="submit" class="btn btn--sm btn--ghost">Sign out</button>
        </form></td>
      </tr>`
    )
    .join('\n');
  return page(
    'Devices',
    `${notices({ error, notice })}
     ${
       macs.length
         ? `<div class="ma-card ma-card--clip"><table class="ma-table"><thead><tr><th scope="col">Device</th><th scope="col">Signed in</th><th scope="col"><span class="ma-sr">Sign out</span></th></tr></thead><tbody>${rows}</tbody></table></div>`
         : '<div class="ma-card ma-card--pad"><p class="ma-set-p">No device is signed in. The Maude app — on a Mac, Windows or Linux — signs itself in when you sign in there.</p></div>'
}`,
    {
      account,
      active: 'devices',
      lede: 'Every computer where the Maude app is signed in. Sign one out and it stops opening your projects the next time it checks in.',
    }
  );
}

// ------------------------------------------------------------------- AI keys

/**
 * The rows the page offers. The store takes `openai` and `gemini` too; their
 * rows come with the agents that use them (plan Part 3), so a person is never
 * asked for a key nothing reads.
 */
export const AI_KEYS_PAGE_PROVIDERS = Object.freeze(['anthropic']);

const AI_KEYS_PLACEHOLDER = { anthropic: 'sk-ant-…' };

export const AI_KEYS_DONE = Object.freeze({
  added: 'Key added. It is not shown again.',
  replaced:
    'Key replaced. New AI chats use it; chats already open keep the old one until they restart.',
  removed: 'Key removed.',
});

export const AI_KEYS_REAUTH = `To add or replace a key, sign in again first. Your last sign-in was more than ${REAUTH_WINDOW_MS / 60_000} minutes ago.`;

export function aiKeysPage({
  account,
  keys = [],
  csrf,
  available = true,
  recent = true,
  notice = null,
  error = null,
  now = Date.now(),
}) {
  const byProvider = new Map(keys.map((k) => [k.provider, k]));
  const cards = AI_KEYS_PAGE_PROVIDERS.map((provider) => {
    const label = PROVIDER_LABEL[provider];
    const key = byProvider.get(provider) ?? null;
    const entry = !available
      ? ''
      : recent
        ? `<form method="post" action="/account/ai-keys" autocomplete="off">
            ${csrfField(csrf)}
            <input type="hidden" name="do" value="save">
            <input type="hidden" name="provider" value="${esc(provider)}">
            <label for="key-${esc(provider)}">${key ? 'New key' : 'API key'}</label>
            <input type="password" id="key-${esc(provider)}" name="key" required autocomplete="off" spellcheck="false" placeholder="${esc(AI_KEYS_PLACEHOLDER[provider] ?? '')}">
            <p><button type="submit" class="btn btn--sm btn--primary">${key ? 'Replace key' : 'Add key'}</button></p>
          </form>`
        : `<p class="ma-set-p">${esc(AI_KEYS_REAUTH)}</p>
           <p><a class="btn btn--sm btn--primary" href="/login?next=%2Faccount%2Fai-keys">Sign in again</a></p>`;
    const remove = key
      ? `<form class="inline" method="post" action="/account/ai-keys">
          ${csrfField(csrf)}
          <input type="hidden" name="do" value="remove">
          <input type="hidden" name="provider" value="${esc(provider)}">
          <button type="submit" class="btn btn--sm btn--ghost">Remove key</button>
        </form>`
      : '';
    return setCard({
      icon: 'lock',
      title: label,
      state: statusWord(key ? 'ok' : 'off', key ? 'Saved' : 'No key'),
      body: `<p class="ma-set-p">${
        key
          ? `Key ending …${esc(key.last4)}, added ${esc(when(key.created_at, { now }))}${key.rotated_at ? `, replaced ${esc(when(key.rotated_at, { now }))}` : ''}.`
          : 'No key saved.'
      }</p>${entry}`,
      actions: remove,
    });
  }).join('\n');
  return page(
    'AI keys',
    `${notices({ error, notice })}
     ${available ? '' : '<p class="error">AI keys are not available right now. Try again later.</p>'}
     <div class="ma-set">${cards}</div>
     <div class="ma-card ma-card--pad">
       <p class="ma-set-p">Used only when you start the AI in a Cloud project in your browser. Your provider bills you directly.</p>
       <p class="ma-set-p">When you use it, what the AI reads in the project goes to your provider account, including files and comments your teammates made. Your provider may store it under its own terms.</p>
       <p class="ma-set-p">The key is stored encrypted and is never shown again. You get an e-mail whenever one changes. Maude Desktop signs in with your Claude account and needs no key.</p>
     </div>`,
    {
      account,
      active: 'settings',
      crumb: [{ label: 'Settings', href: '/account' }],
      lede: 'Your own key for the AI in a Maude Cloud project.',
    }
  );
}

// ------------------------------------------------------------------ download

/** What the account file holds — the page says it in these words. */
export const ACCOUNT_FILE_CONTENTS = Object.freeze([
  'your name and address, and when the account was made',
  'your free trial',
  'the projects you own, with their plan',
  'the projects shared with you, with what you can do in each',
  'the devices signed in to the account',
]);

export function downloadEverythingPage({
  account,
  owned = [],
  sharedCount = 0,
  notice = null,
  error = null,
  now = Date.now(),
}) {
  const rows = owned
    .map(
      (p) =>
        `<li><span><strong>${esc(p.name || p.id)}</strong> <span class="ma-quiet">${p.latest ? `· latest copy ${esc(when(p.latest, { now }))}` : '· no copy yet'}</span></span><a class="btn btn--sm" href="/projects/${esc(p.id)}/download">Download</a></li>`
    )
    .join('\n');
  return page(
    'Download everything',
    `${notices({ error, notice })}
     <div class="ma-set">
       <section class="ma-card"><h2 class="ma-set-h">${icon('folder', 16)}Projects you own</h2>
         ${owned.length ? `<p class="ma-set-p">Each one is a .zip of its whole history.</p><ul class="ma-set-list">${rows}</ul>` : '<p class="ma-set-p">You own no projects.</p>'}
         ${sharedCount ? `<p class="ma-set-p ma-quiet">${esc(plural(sharedCount, 'project is', 'projects are'))} shared with you. Their owners download them.</p>` : ''}
       </section>
       <section class="ma-card"><h2 class="ma-set-h">${icon('people', 16)}Your account</h2>
         <p class="ma-set-p">One file with ${esc(ACCOUNT_FILE_CONTENTS.join(', '))}. It holds no one else’s name or address.</p>
         <div class="ma-set-a"><a class="btn btn--sm" href="/account/download/account.json">Download your account file</a></div>
       </section>
     </div>`,
    {
      account,
      active: 'download',
      lede: 'Yours to keep, in every state — including after a plan ends.',
    }
  );
}

// -------------------------------------------------------------------- delete

export function deleteAccountPage({ account, blocking = [], csrf, error = null }) {
  if (blocking.length) {
    return page(
      'Delete the account',
      `${notices({ error })}
       <div class="card danger-card">
         <p>You still own ${esc(plural(blocking.length, 'project', 'projects'))}. Delete ${blocking.length === 1 ? 'it' : 'each one'} first — every project offers its download before it goes.</p>
         <ul class="what">${blocking
           .map(
             (p) =>
               `<li>${esc(p.name || p.id)} — <a href="/projects/${esc(p.id)}/delete">Delete ${esc(p.name || p.id)}…</a></li>`
           )
           .join('')}</ul>
       </div>`,
      { account, active: 'delete', lede: 'An account that owns projects cannot be deleted.' }
    );
  }
  const hours = Math.round(ACCESS_TOKEN_TTL_MS / 3_600_000);
  return page(
    'Delete the account?',
    `${notices({ error })}
     <div class="card danger-card">
       <h2>What happens</h2>
       <ul class="what">
         <li>You are signed out here, and every device signed in to this account is signed out.</li>
         <li>You leave every project shared with you. A project already open in the app keeps working for up to ${esc(plural(hours, 'hour', 'hours'))}.</li>
         <li>Your name and address are removed now. Invitations sent to the address stop working.</li>
         <li>The address can make a new account later. It gets no second free trial.</li>
         <li>This cannot be undone.</li>
       </ul>
     </div>
     <form method="post" action="/account/delete">
       ${csrfField(csrf)}
       <label for="confirm">Type ${esc(account.email)} to confirm</label>
       <input type="text" id="confirm" name="confirm" required autocomplete="off" spellcheck="false">
       <p><button type="submit" class="danger">Delete the account</button>
          <a href="/account" style="margin-left:1rem">Cancel</a></p>
     </form>`,
    { account, active: 'delete', lede: ACCOUNT_DELETE_LEDE }
  );
}

const ACCOUNT_DELETE_LEDE = 'Your projects are already deleted. This removes the account itself.';

// ---------------------------------------------------------------- reading D1

async function all(db, sql, ...args) {
  const rows = await db
    .prepare(sql)
    .bind(...args)
    .all();
  return rows?.results ?? [];
}

async function accountRow(env, accountId) {
  return env.DB.prepare(
    'SELECT id, email, name, created_at, email_verified_at, trial_started_at FROM accounts WHERE id = ?'
  )
    .bind(accountId)
    .first();
}

/** Projects this account owns and has not deleted. */
async function ownedProjects(env, accountId) {
  return all(
    env.DB,
    `SELECT * FROM projects WHERE account_id = ? AND state != 'purged' ORDER BY name`,
    accountId
  );
}

/**
 * Projects shared with this account: a membership or a canvas grant, never one
 * it owns. Only the owner's NAME rides along — never the address.
 */
async function sharedProjects(env, accountId) {
  const members = await all(
    env.DB,
    `SELECT p.id, p.name, p.state, m.role, o.name AS owner_name
       FROM project_members m
       JOIN projects p ON p.id = m.project_id
       JOIN accounts o ON o.id = p.account_id
      WHERE m.account_id = ?1 AND p.account_id != ?1 AND p.state != 'purged'`,
    accountId
  );
  const grants = await all(
    env.DB,
    `SELECT g.project_id, g.canvas_path, g.role, p.name, p.state, o.name AS owner_name
       FROM canvas_grants g
       JOIN projects p ON p.id = g.project_id
       JOIN accounts o ON o.id = p.account_id
      WHERE g.account_id = ?1 AND p.account_id != ?1 AND p.state != 'purged'`,
    accountId
  ).catch(() => []);
  const byId = new Map();
  for (const m of members) {
    byId.set(m.id, {
      project: { id: m.id, name: m.name, state: m.state },
      ownerName: m.owner_name,
      role: m.role,
      grants: [],
    });
  }
  for (const g of grants) {
    const entry = byId.get(g.project_id) ?? {
      project: { id: g.project_id, name: g.name, state: g.state },
      ownerName: g.owner_name,
      role: null,
      grants: [],
    };
    entry.grants.push({ canvas_path: g.canvas_path, role: g.role });
    byId.set(g.project_id, entry);
  }
  return [...byId.values()].sort((a, b) =>
    String(a.project.name).localeCompare(String(b.project.name))
  );
}

/** Everyone on a project this account owns — the owner's view (addresses included). */
async function ownerView(env, project, { now }) {
  const owner = await env.DB.prepare('SELECT id, email, name FROM accounts WHERE id = ?')
    .bind(project.account_id)
    .first();
  const members = await all(
    env.DB,
    `SELECT m.account_id, m.role, a.email, a.name
       FROM project_members m JOIN accounts a ON a.id = m.account_id
      WHERE m.project_id = ? AND m.account_id != ? ORDER BY a.email`,
    project.id,
    project.account_id
  );
  const grants = await all(
    env.DB,
    `SELECT g.account_id, g.role, g.canvas_path, a.email, a.name
       FROM canvas_grants g JOIN accounts a ON a.id = g.account_id
      WHERE g.project_id = ? ORDER BY a.email, g.canvas_path`,
    project.id
  ).catch(() => []);
  const invites = await all(
    env.DB,
    `SELECT id, email, role, canvas_path, created_at, expires_at FROM project_invites
      WHERE project_id = ? AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > ?
      ORDER BY created_at DESC`,
    project.id,
    now
  ).catch(() => []);
  // Ask to edit: the open requests, with the asker's name (V2-1.7 §5.6).
  const requests = await all(
    env.DB,
    `SELECT r.id, r.canvas_path, r.created_at, a.email, a.name
       FROM access_requests r JOIN accounts a ON a.id = r.account_id
      WHERE r.project_id = ? AND r.decided_at IS NULL ORDER BY r.created_at`,
    project.id
  ).catch(() => []);
  return {
    project,
    people: [
      ...(owner
        ? [{ account_id: owner.id, email: owner.email, name: owner.name, role: 'owner' }]
        : []),
      ...members,
    ],
    grants,
    invites,
    requests,
  };
}

/** What a finished People action says, by code — never text from the URL. */
const PEOPLE_DONE = {
  role: 'Saved.',
  removed: 'Removed from that project.',
  'removed-all': 'Removed from every project you own.',
  allowed: 'They can edit now.',
  declined: 'The request is closed. Nothing changed for them.',
  resent: 'The invitation was sent again.',
  cancelled: 'The invitation is cancelled.',
  'role-bulk': 'Saved for everyone selected.',
  'add-bulk':
    'Done. People who already held that role with you were added; anyone else was sent an invitation.',
  offered:
    'Offered. They become the owner only if they accept — you are told nothing changed until then.',
  'offer-cancelled': 'The offer is taken back. You are still the owner.',
  accepted: 'You are the owner now. The previous owner stays on the project and can edit.',
  'declined-offer': 'Declined. Nothing changed.',
};

const PROJECT_ID_SHAPE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const NOT_YOURS = '<p>This project is not available to your account.</p>';

/**
 * One People action, through the access authority. Returns `{ ok, done }`,
 * `{ notYours: true }`, or `{ ok: false, error }` in the authority's own words.
 */
async function peopleAction(env, { account, origin, form, ctx, now }) {
  const verb = String(form.get('do') ?? '');
  let projectId = String(form.get('project') ?? '');
  // An offer names its project: taking one back needs only the offer's id,
  // and only an offer THIS account made resolves to anything.
  if (verb === 'transfer-cancel' && !projectId) {
    const offer = await env.DB.prepare(
      'SELECT project_id FROM project_transfers WHERE id = ? AND from_account = ?'
    )
      .bind(String(form.get('transfer') ?? ''), account.id)
      .first()
      .catch(() => null);
    projectId = offer?.project_id ?? '';
  }
  const call = (method, path, extra = {}) =>
    pageAccessCall(env, {
      origin,
      projectId,
      actorEmail: account.email,
      method,
      path,
      ctx,
      now,
      ...extra,
    });
  const id = (name) => encodeURIComponent(String(form.get(name) ?? ''));
  const ROUTES = {
    role: () =>
      call('PATCH', `people/${id('account')}`, { body: { role: String(form.get('role') ?? '') } }),
    remove: () => call('DELETE', `people/${id('account')}`),
    'request-allow': () => call('POST', `requests/${id('request')}/approve`),
    'request-decline': () => call('POST', `requests/${id('request')}/decline`),
    'invite-resend': () => call('POST', `invites/${id('invite')}/resend`),
    'invite-cancel': () => call('DELETE', `invites/${id('invite')}`),
    'transfer-offer': () =>
      call('POST', 'transfers', { body: { account: String(form.get('account') ?? '') } }),
    'transfer-cancel': () => call('DELETE', `transfers/${id('transfer')}`),
  };
  const DONE = {
    role: 'role',
    remove: 'removed',
    'request-allow': 'allowed',
    'request-decline': 'declined',
    'invite-resend': 'resent',
    'invite-cancel': 'cancelled',
    'transfer-offer': 'offered',
    'transfer-cancel': 'offer-cancelled',
  };
  if (!Object.hasOwn(ROUTES, verb))
    return { ok: false, error: 'That is not something this page does.' };
  // A role the project's workspace does not hold is refused here as it is on
  // the project's own page — the list did not offer it. (A project that is
  // not this account's reads as not holding it, and the authority below then
  // says the rest.)
  // A role is CHANGED here, never given: an id that is not on that project is
  // refused — they join by accepting an invitation (or "Add to project").
  if (verb === 'role') {
    const seat = await env.DB.prepare(
      `SELECT 1 AS x FROM project_members m JOIN projects p ON p.id = m.project_id
        WHERE m.project_id = ? AND m.account_id = ? AND p.account_id = ?`
    )
      .bind(projectId, String(form.get('account') ?? ''), account.id)
      .first()
      .catch(() => null);
    const owns = await env.DB.prepare('SELECT 1 AS x FROM projects WHERE id = ? AND account_id = ?')
      .bind(projectId, account.id)
      .first()
      .catch(() => null);
    if (owns && !seat) {
      return { ok: false, error: 'That person is not on that project. Nothing was changed.' };
    }
  }
  if (verb === 'role' && String(form.get('role') ?? '') === 'observer') {
    const row = PROJECT_ID_SHAPE.test(projectId)
      ? await env.DB.prepare('SELECT capabilities FROM projects WHERE id = ? AND account_id = ?')
          .bind(projectId, account.id)
          .first()
          .catch(() => null)
      : null;
    if (row && !cellHolds(row, 'roles-v2')) return { ok: false, error: CAN_VIEW_UNAVAILABLE };
  }
  const answer = await ROUTES[verb]();
  if (notYours(answer)) return { notYours: true };
  if (answer.status >= 400) {
    return { ok: false, error: answer.body?.error ?? 'That could not be done. Nothing changed.' };
  }
  return { ok: true, done: DONE[verb] };
}

/** The bulk verbs of the People page — each all-or-nothing. */
const BULK_VERBS = ['role-bulk', 'add-bulk', 'remove-all'];

/** Roles a bulk action may set. `owner` is an offer, never a role. */
const BULK_ROLES = ['member', 'viewer', 'observer'];

/**
 * Everything the People page shows for one account: the projects it owns with
 * their people, what is shared with it, when people last opened those
 * projects (only with analytics), and the open hand-over offers either way.
 * Read-only; `analytics: false` skips the one outside read.
 */
export async function peopleViewData(env, accountId, { now = Date.now(), analytics = true } = {}) {
  const owned = await Promise.all(
    (await ownedProjects(env, accountId)).map((p) => ownerView(env, p, { now }))
  );
  const shared = await sharedProjects(env, accountId);
  // Which of these workspaces hold Can view (`roles-v2`), from what each last
  // reported — no workspace is asked, or woken, to draw this page.
  for (const o of owned) o.canView = cellHolds(o.project, 'roles-v2');
  // "Last here" comes from recorded opens; without analytics the column — and
  // the "Not here in 30 days" list — is simply not there.
  const lastOpen =
    analytics && owned.length
      ? await lastOpens(
          env,
          owned.map((o) => o.project.id)
        ).catch(() => null)
      : null;
  const incoming = await all(
    env.DB,
    `SELECT t.id, t.project_id, p.name AS project_name, a.name AS from_name
       FROM project_transfers t
       JOIN projects p ON p.id = t.project_id AND p.account_id = t.from_account
       JOIN accounts a ON a.id = t.from_account
      WHERE t.to_account = ? AND t.closed_at IS NULL AND t.expires_at > ? AND p.state != 'purged'
      ORDER BY t.created_at`,
    accountId,
    now
  ).catch(() => []);
  const outgoing = await all(
    env.DB,
    `SELECT t.id, t.project_id, p.name AS project_name, a.name AS to_name, a.email AS to_email
       FROM project_transfers t
       JOIN projects p ON p.id = t.project_id AND p.account_id = t.from_account
       JOIN accounts a ON a.id = t.to_account
      WHERE t.from_account = ? AND t.closed_at IS NULL AND t.expires_at > ?
      ORDER BY t.created_at`,
    accountId,
    now
  ).catch(() => []);
  return { owned, shared, lastOpen, transfers: { incoming, outgoing } };
}

/**
 * A bulk action over the selected people — ALL OR NOTHING.
 *
 * Everything is checked against rows read as THIS account's before a single
 * change is made: every selected person must be on one of its projects, the
 * named project must be one it owns, the role must be one that project holds.
 * One id that is not this account's — a person from somebody else's project,
 * another owner, a project the caller merely edits — refuses the whole
 * request with the "not yours" answer and applies nothing; it is never
 * skipped while the rest goes through. Each change is then the access
 * authority's own call, so its checks run again per person.
 */
async function bulkPeopleAction(env, { account, origin, form, ctx, now, verb }) {
  const ids = [...new Set(form.getAll('people').map(String).filter(Boolean))];
  if (ids.length === 0 || ids.length > 100) {
    return { ok: false, error: 'Select the people first. Nothing was changed.' };
  }
  const owned = await Promise.all(
    (await ownedProjects(env, account.id)).map((p) => ownerView(env, p, { now }))
  );
  const emailOf = new Map();
  for (const view of owned) {
    for (const p of [...view.people, ...view.grants]) emailOf.set(p.account_id, p.email);
  }
  // Not one of this account's people (or the owner themself): nothing happens.
  if (ids.some((id) => id === account.id || !emailOf.has(id))) return { notYours: true };

  const call = (projectId, method, path, extra = {}) =>
    pageAccessCall(env, {
      origin,
      projectId,
      actorEmail: account.email,
      method,
      path,
      ctx,
      now,
      ...extra,
    });

  if (verb === 'remove-all') {
    if (form.get('sure') !== 'yes') {
      return { ok: false, error: 'Tick the box to confirm. Nothing was removed.' };
    }
    // A removal cannot be all-or-nothing after the fact (putting somebody back
    // would need their consent again), so it is all-CHECKED above and then
    // done project by project; if a step fails the page says exactly where it
    // stopped, and the same request can be sent again to finish.
    const failed = [];
    for (const view of owned) {
      for (const accountId of ids) {
        const steps = [];
        if (view.people.some((p) => p.account_id === accountId)) {
          steps.push(() =>
            call(view.project.id, 'DELETE', `people/${encodeURIComponent(accountId)}`)
          );
        }
        for (const g of view.grants.filter((x) => x.account_id === accountId)) {
          steps.push(() =>
            call(view.project.id, 'DELETE', `people/${encodeURIComponent(accountId)}`, {
              query: `canvas=${encodeURIComponent(g.canvas_path)}`,
            })
          );
        }
        for (const i of view.invites.filter((x) => x.email === emailOf.get(accountId))) {
          steps.push(() => call(view.project.id, 'DELETE', `invites/${encodeURIComponent(i.id)}`));
        }
        for (const step of steps) {
          try {
            const answer = await step();
            if (answer.status >= 400)
              throw new Error(answer.body?.error ?? `HTTP ${answer.status}`);
          } catch (err) {
            console.error(`[people] removal step failed: ${err.message}`);
            failed.push(`${emailOf.get(accountId)} on ${view.project.name || view.project.id}`);
            break;
          }
        }
      }
    }
    if (failed.length) {
      return {
        ok: false,
        error: `Not everything was removed. Still there: ${failed.join('; ')}. Everyone else selected was removed — send this again to finish.`,
      };
    }
    return { ok: true, done: 'removed-all' };
  }

  const view = owned.find((o) => o.project.id === String(form.get('project') ?? ''));
  if (!view) return { notYours: true };
  const role = String(form.get('role') ?? '');
  if (!BULK_ROLES.includes(role))
    return { ok: false, error: 'That is not a role. Nothing was changed.' };
  if (role === 'observer' && !view.canView && !cellHolds(view.project, 'roles-v2')) {
    return { ok: false, error: `${CAN_VIEW_UNAVAILABLE} Nothing was changed.` };
  }
  const isMember = (id) => view.people.some((p) => p.account_id === id);
  const wrong = verb === 'role-bulk' ? ids.filter((id) => !isMember(id)) : ids.filter(isMember);
  if (wrong.length) {
    const names = wrong.map((id) => emailOf.get(id)).join(', ');
    return {
      ok: false,
      error:
        verb === 'role-bulk'
          ? `Not on ${view.project.name || view.project.id}: ${names}. Nothing was changed — add them first.`
          : `Already on ${view.project.name || view.project.id}: ${names}. Nothing was changed.`,
    };
  }
  // Everything above was checked for everyone before anything changes. What
  // is left is the authority's own write per person, which can still fail (a
  // database error) — so each is tried, and on the first failure:
  //   role-bulk  every change already made is PUT BACK to the role it was;
  //   add-bulk   nothing is taken away from somebody who was just added or
  //              invited (an invitation already mailed cannot be unsent), and
  //              the page says exactly who was done and who was not.
  const attempt = async (fn) => {
    try {
      const answer = await fn();
      return answer.status < 400 && !notYours(answer);
    } catch (err) {
      console.error(`[people] bulk step failed: ${err.message}`);
      return false;
    }
  };
  const roleBefore = new Map(view.people.map((p) => [p.account_id, p.role]));
  // The highest role each person already holds on ANY project of this owner.
  const highest = new Map();
  for (const o of owned) {
    for (const p of o.people) {
      if (p.role === 'owner') continue;
      if (!highest.has(p.account_id) || rankOf(p.role) > rankOf(highest.get(p.account_id))) {
        highest.set(p.account_id, p.role);
      }
    }
  }
  const done = [];
  for (const accountId of ids) {
    // ADD: nobody is put on a project ABOVE what they already hold on this
    // owner's projects without accepting. At or below it, they are added at
    // once (it is access the owner already gave them, on one more project);
    // above it — or holding only a single canvas somewhere — they get the
    // normal invitation and join when they accept.
    const direct =
      verb === 'role-bulk' ||
      (highest.has(accountId) && rankOf(role) <= rankOf(highest.get(accountId)));
    const ok = await attempt(() =>
      direct
        ? call(view.project.id, 'PATCH', `people/${encodeURIComponent(accountId)}`, {
            body: { role },
          })
        : call(view.project.id, 'POST', 'invites', {
            body: { email: emailOf.get(accountId), role },
          })
    );
    if (ok) {
      done.push(accountId);
      continue;
    }
    const names = (list) => list.map((id) => emailOf.get(id)).join(', ') || 'nobody';
    if (verb === 'role-bulk') {
      const stuck = [];
      for (const id of done) {
        const back = await attempt(() =>
          call(view.project.id, 'PATCH', `people/${encodeURIComponent(id)}`, {
            body: { role: roleBefore.get(id) },
          })
        );
        if (!back) stuck.push(id);
      }
      return {
        ok: false,
        error: stuck.length
          ? `That failed part-way and could not be fully undone. Changed: ${names(stuck)}. Everyone else is as they were.`
          : 'That failed part-way, and what had been changed was put back. Nothing was changed.',
      };
    }
    return {
      ok: false,
      error: `That failed part-way. Done: ${names(done)}. Not done: ${names(ids.filter((id) => !done.includes(id)))}.`,
    };
  }
  return { ok: true, done: verb };
}

/**
 * The RECIPIENT's answer to a hand-over offer. Only the account the offer was
 * made to can answer it; anybody else — the owner who made it included — gets
 * "not yours". Accepting re-checks everything the offer checked (still the
 * same owner, still no plan on the project, the recipient's address still
 * proven), claims the offer in one conditional write, and only then moves the
 * project (access-forward.mjs `transferOwnership`).
 */
async function answerTransfer(env, { account, form, ctx, now, verb }) {
  const db = env.DB;
  const id = String(form.get('transfer') ?? '');
  const offer = await db
    .prepare(
      `SELECT * FROM project_transfers
        WHERE id = ? AND to_account = ? AND closed_at IS NULL AND expires_at > ?`
    )
    .bind(id, account.id, now)
    .first()
    .catch(() => null);
  if (!offer) return { notYours: true };
  const accept = verb === 'transfer-accept';
  const project = await db
    .prepare('SELECT * FROM projects WHERE id = ?')
    .bind(offer.project_id)
    .first();
  const mine = await db.prepare('SELECT * FROM accounts WHERE id = ?').bind(account.id).first();
  // Everything the offer was made on, asked again NOW: the same owner, no plan
  // and no payment on its way, no deletion scheduled, the recipient's address
  // still proven — and the recipient still on the project with at least the
  // role they held when it was offered. Someone removed or demoted since then
  // was not offered the project as they are today.
  const seat = await db
    .prepare('SELECT role FROM project_members WHERE project_id = ? AND account_id = ?')
    .bind(offer.project_id, account.id)
    .first()
    .catch(() => null);
  const stillGood = Boolean(
    project &&
      project.state !== 'purged' &&
      project.account_id === offer.from_account &&
      !project.subscription_id &&
      project.delete_since == null &&
      mine?.email_verified_at &&
      seat?.role &&
      rankOf(seat.role) >= rankOf(offer.to_role) &&
      !(await checkoutOpen(db, offer.project_id, { now }))
  );
  const claimed = await db
    .prepare(
      'UPDATE project_transfers SET closed_at = ?, outcome = ? WHERE id = ? AND closed_at IS NULL'
    )
    .bind(now, accept && stillGood ? 'accepted' : 'declined', id)
    .run();
  if (!claimed?.meta?.changes) return { notYours: true };
  if (!accept) {
    await audit(db, {
      accountId: account.id,
      projectId: offer.project_id,
      actor: `customer:${account.email}`,
      action: 'project.transfer.declined',
    });
    return { ok: true, done: 'declined-offer' };
  }
  if (!stillGood) {
    return { ok: false, error: 'That offer can no longer be accepted. Nothing changed.' };
  }
  const moved = await transferOwnership(env, {
    project,
    target: { id: mine.id, email: mine.email },
    actor: `customer:${account.email}`,
    action: 'project.transfer.accepted',
    detail: { offer: id },
    ctx,
    now,
  });
  if (!moved) return { ok: false, error: 'That offer can no longer be accepted. Nothing changed.' };
  return { ok: true, done: 'accepted' };
}

async function liveMacs(env, accountId) {
  const rows = await all(
    env.DB,
    'SELECT id, label, created_at, last_used_at FROM personal_tokens WHERE account_id = ? AND revoked_at IS NULL ORDER BY created_at DESC',
    accountId
  );
  return Promise.all(
    rows.map(async (r) => ({
      handle: await macHandle(r.id),
      label: r.label,
      created_at: r.created_at,
      last_used_at: r.last_used_at,
      _id: r.id,
    }))
  );
}

// -------------------------------------------------------------- the account file

/**
 * The account file, as JSON pieces — streamed so a large account never sits
 * in memory whole. Holds only facts about THIS account: no other person's
 * name or address, no credential, no stored hash.
 */
export async function accountFileParts(env, accountId, { now = Date.now() } = {}) {
  const me = await accountRow(env, accountId);
  const owned = await ownedProjects(env, accountId);
  const shared = await sharedProjects(env, accountId);
  const macs = await all(
    env.DB,
    'SELECT label, created_at, last_used_at FROM personal_tokens WHERE account_id = ? AND revoked_at IS NULL ORDER BY created_at',
    accountId
  );
  const iso = (ms) => (ms ? new Date(Number(ms)).toISOString() : null);
  const head = {
    format: 'maude-account/1',
    downloadedAt: iso(now),
    account: {
      email: me?.email ?? null,
      name: me?.name ?? null,
      createdAt: iso(me?.created_at),
      emailVerifiedAt: iso(me?.email_verified_at),
    },
    trial: (() => {
      const t = trialView(me, { now });
      return { state: t.state, startedAt: iso(t.startedAt), endsAt: iso(t.endsAt) };
    })(),
  };
  const ownedOut = owned.map((p) => ({
    id: p.id,
    name: p.name,
    state: (STATE_COPY[p.state] ?? { label: p.state }).label,
    plan: planState(p, { now }),
    trialEndsAt: iso(p.trial_ends_at),
    createdAt: iso(p.created_at),
    download: `/projects/${p.id}/download`,
  }));
  const sharedOut = shared.map((s) => ({
    id: s.project.id,
    name: s.project.name,
    access: s.role ? roleWordFor(s.role) : null,
    canvases: s.grants.map((g) => ({
      canvas: canvasName(g.canvas_path),
      access: roleWordFor(g.role),
    })),
  }));
  const macsOut = macs.map((m) => ({
    name: m.label ?? null,
    signedInAt: iso(m.created_at),
    lastUsedAt: iso(m.last_used_at),
  }));
  const body = JSON.stringify(head, null, 2);
  return [
    `${body.slice(0, -2)},\n  "projectsYouOwn": ${JSON.stringify(ownedOut, null, 2).replace(/\n/g, '\n  ')}`,
    `,\n  "sharedWithYou": ${JSON.stringify(sharedOut, null, 2).replace(/\n/g, '\n  ')}`,
    `,\n  "macs": ${JSON.stringify(macsOut, null, 2).replace(/\n/g, '\n  ')}\n}\n`,
  ];
}

function streamParts(parts) {
  const enc = new TextEncoder();
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      if (i < parts.length) controller.enqueue(enc.encode(parts[i++]));
      else controller.close();
    },
  });
}

// --------------------------------------------------------------------- CSRF

function cookieValue(request, name) {
  const header = request.headers.get('cookie') ?? '';
  for (const part of header.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return rest.join('=');
  }
  return null;
}

/**
 * This session's account-page CSRF token: HMAC(key, "account-csrf:" + session).
 * Derived, not stored — see operator.mjs `deriveCsrf` for why a double-submit
 * cookie is the wrong shape on a domain whose siblings render untrusted
 * content. `null` without a key, which every POST reads as a refusal.
 */
export async function accountCsrf(sessionToken, secret) {
  if (!sessionToken || !secret) return null;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`account-csrf:${sessionToken}`));
  return [...new Uint8Array(sig)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 32);
}

export function csrfFor(request, env) {
  return accountCsrf(cookieValue(request, SESSION_COOKIE), env.CELL_SECRET_MASTER ?? '');
}

/** Same-origin, and the CSRF field matches. Fails closed. */
export async function postAllowed(request, env, url, form) {
  // `Origin: null` is what every browser sends from these no-referrer pages;
  // edge.mjs `sameOriginPost` says when that still means "from us".
  if (!sameOriginPost(request, url)) return false;
  const expected = await csrfFor(request, env);
  return Boolean(expected) && verifyCsrf(expected, String(form.get('csrf') ?? ''));
}

// ------------------------------------------------------------------ responses

const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'content-security-policy': pageCsp(),
  'referrer-policy': 'no-referrer',
};

function html(body, status = 200, extra = {}) {
  return new Response(body, { status, headers: { ...PAGE_HEADERS, ...extra } });
}

function redirect(to, extra = {}) {
  return new Response(null, {
    status: 303,
    headers: { location: to, 'cache-control': 'no-store', ...extra },
  });
}

const REFUSED = '<p>That request could not be verified. Reload the page and try again.</p>';

// -------------------------------------------------------------------- routes

/**
 * Account › AI keys. Write-only: the page and every answer carry provider +
 * last four, never the key; a failed save re-renders with the field EMPTY. Add
 * and Replace need a sign-in from the last REAUTH_WINDOW_MS (S1 D-S6: a stolen
 * cookie must not be able to point the victim's later AI chats at an attacker's
 * provider account); Remove does not. Every change is audited and mailed.
 */
async function aiKeysDoor(request, env, { url, me, account, ctx, now, method }) {
  const csrf = await csrfFor(request, env);
  const available = await aiKeysAvailable(env);
  const token = cookieValue(request, SESSION_COOKIE);
  const recent = await recentSignIn(env, account.id, token ? await sha256Hex(token) : null, {
    now,
  }).catch(() => false);
  const view = async (extra = {}, status = 200) =>
    html(
      aiKeysPage({
        account: me,
        keys: await listKeys(env, account.id).catch(() => []),
        csrf,
        available,
        recent,
        now,
        ...extra,
      }),
      status
    );
  if (method !== 'POST') {
    return view({ notice: AI_KEYS_DONE[url.searchParams.get('done')] ?? null });
  }

  const form = await request.formData();
  if (!(await postAllowed(request, env, url, form))) return html(REFUSED, 403);
  const provider = String(form.get('provider') ?? '');
  const verb = String(form.get('do') ?? '');
  if (!AI_KEYS_PAGE_PROVIDERS.includes(provider) || (verb !== 'save' && verb !== 'remove')) {
    return view({ error: 'That did not work. Reload the page and try again.' }, 400);
  }
  const actor = `customer:${me.email}`;
  let change;
  try {
    if (verb === 'remove') {
      const out = await removeKey(env, account.id, provider, { now, actor });
      if (!out.removed) return view({ error: 'There is no key to remove.' }, 404);
      change = { action: 'removed', last4: out.last4, done: 'removed' };
    } else {
      if (!available) return view({ error: 'AI keys are not available right now.' }, 503);
      if (!recent) return view({ error: AI_KEYS_REAUTH }, 403);
      const out = await putKey(env, account.id, provider, String(form.get('key') ?? ''), {
        now,
        actor,
      });
      const action = out.replaced ? 'replaced' : 'added';
      change = { action, last4: out.last4, done: action };
    }
  } catch (err) {
    // Fixed sentences only. An unexpected error is named, not printed: nothing
    // here may carry the form's key into a log or a response.
    if (err instanceof AiKeyError) {
      return view({ error: err.message }, err.code === 'unavailable' ? 503 : 400);
    }
    console.error(`[ai-keys] save failed: ${err?.name ?? 'Error'}`);
    return view({ error: 'That did not save. Try again.' }, 500);
  }
  const mail = notifyKeyChange(env, {
    to: me.email,
    provider,
    last4: change.last4,
    action: change.action,
    origin: url.origin,
    now,
  });
  if (ctx?.waitUntil) ctx.waitUntil(mail);
  else await mail;
  return redirect(`/account/ai-keys?done=${change.done}`);
}

/**
 * Route the account pages. Returns a Response, or null when the path is not
 * ours. `account` is the COOKIE session's — a device token never opens these.
 */
export async function handleAccountPages(request, env, { account, ctx = null } = {}) {
  const url = new URL(request.url);
  const m = url.pathname.match(
    /^\/account(?:\/(people|billing|plans|macs|devices|ai-keys|download|delete))?(\/account\.json)?\/?$/
  );
  if (!m) return null;
  // Plans and Devices were Billing and plan and Your Macs: the old addresses
  // still answer (e-mails, bookmarks), with the same page.
  const section = { billing: 'plans', macs: 'devices' }[m[1]] ?? m[1] ?? null;
  const file = m[2] ?? null;
  if (file && section !== 'download') return null;
  if (!account) return redirect(`/login?next=${encodeURIComponent(url.pathname)}`);
  const now = Date.now();
  const method = request.method;
  if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
    return html('<p>Not allowed.</p>', 405);
  }
  // The fuller row, laid OVER the session's — never instead of it: the
  // session read carries `owns`, which is what gives an owner People and
  // Settings in the nav. Dropping it lost both tabs on every /account page.
  const me = { ...account, ...((await accountRow(env, account.id)) ?? {}) };

  // ---- overview (GET only; the pre-v2 revoke form posted here)
  if (section === null) {
    if (method === 'POST') return html(REFUSED, 403);
    const [owned, devices, mentions, shared] = await Promise.all([
      ownedProjects(env, account.id),
      liveMacs(env, account.id).catch(() => null),
      mentionEmailsOn(env.DB, account.id).catch(() => null),
      sharedProjects(env, account.id).catch(() => []),
    ]);
    return html(
      overviewPage({
        account: me,
        trial: trialView(me, { now }),
        plans: planLines(owned, { now }),
        devices,
        mentions,
        sharedCount: shared.length,
        aiKeys: await aiKeysAvailable(env),
        now,
      })
    );
  }

  // ---- people
  if (section === 'people') {
    const csrf = await csrfFor(request, env);
    const view = async (extra = {}, status = 200) =>
      html(
        accountPeoplePage({
          account: me,
          ...(await peopleViewData(env, account.id, { now })),
          csrf,
          tab: String(url.searchParams.get('tab') ?? 'everyone'),
          q: String(url.searchParams.get('q') ?? '').slice(0, 80),
          only: String(url.searchParams.get('in') ?? '').slice(0, 80) || null,
          sheet: url.searchParams.get('sheet') === 'invite' ? 'invite' : null,
          sheetProject: String(url.searchParams.get('project') ?? '').slice(0, 80) || null,
          now,
          ...extra,
        }),
        status
      );
    if (method !== 'POST') {
      return view({ notice: PEOPLE_DONE[url.searchParams.get('done')] ?? null });
    }
    const form = await request.formData();
    if (!(await postAllowed(request, env, url, form))) return html(REFUSED, 403);
    const verb = String(form.get('do') ?? '');
    const args = { account: me, origin: url.origin, form, ctx, now };
    const out = BULK_VERBS.includes(verb)
      ? await bulkPeopleAction(env, { ...args, verb })
      : verb.startsWith('transfer-') && verb !== 'transfer-offer' && verb !== 'transfer-cancel'
        ? await answerTransfer(env, { ...args, verb })
        : await peopleAction(env, args);
    // One answer for "not yours" and "no such project", and it is the same
    // sentence a wrong project URL gets — nothing here confirms a project exists.
    if (out.notYours) return html(NOT_YOURS, 404);
    if (!out.ok) return view({ error: out.error }, 400);
    return redirect(`/account/people?done=${out.done}`);
  }

  // ---- billing
  if (section === 'plans') {
    if (method === 'POST') return html('<p>Not allowed.</p>', 405);
    // The plan picker on this page POSTs to /projects/<id>/billing/plan, which
    // answers a 303 to Stripe Checkout — so THIS page's form-action names it.
    return html(
      accountBillingPage({
        account: me,
        trial: trialView(me, { now }),
        projects: await ownedProjects(env, account.id),
        csrf: await csrfFor(request, env),
        now,
      }),
      200,
      { 'content-security-policy': pageCsp({ stripe: true }) }
    );
  }

  // ---- macs
  if (section === 'devices') {
    const csrf = await csrfFor(request, env);
    if (method !== 'POST') {
      return html(macsPage({ account: me, macs: await liveMacs(env, account.id), csrf, now }));
    }
    const form = await request.formData();
    if (!(await postAllowed(request, env, url, form))) return html(REFUSED, 403);
    const handle = String(form.get('mac') ?? '');
    const target = (await liveMacs(env, account.id)).find((x) => x.handle === handle);
    let notice = null;
    let error = null;
    if (target) {
      // `account_id = ?` again in the write: a handle is only ever matched
      // against THIS account's rows, and the write says so too.
      await env.DB.prepare(
        'UPDATE personal_tokens SET revoked_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL'
      )
        .bind(now, target._id, account.id)
        .run();
      await audit(env.DB, {
        accountId: account.id,
        actor: `customer:${me.email}`,
        action: 'device.disconnected',
      });
      notice = 'Signed out. That device stops opening your projects the next time it checks in.';
    } else {
      error = 'That device is already signed out.';
    }
    return html(
      macsPage({ account: me, macs: await liveMacs(env, account.id), csrf, notice, error, now }),
      target ? 200 : 404
    );
  }

  // ---- AI keys
  if (section === 'ai-keys') {
    return aiKeysDoor(request, env, { url, me, account, ctx, now, method });
  }

  // ---- download
  if (section === 'download') {
    if (method === 'POST') return html('<p>Not allowed.</p>', 405);
    if (file) {
      const budget = await spend(env, request, {
        cost: `account-file:${account.id}`,
        limit: ACCOUNT_EXPORT_LIMIT,
        windowMs: ACCOUNT_EXPORT_WINDOW_MS,
      });
      if (!budget.ok) {
        return html(
          downloadEverythingPage({
            account: me,
            owned: [],
            error:
              'That file was downloaded several times just now. Wait ten minutes and try again.',
          }),
          429
        );
      }
      const parts = await accountFileParts(env, account.id, { now });
      await audit(env.DB, {
        accountId: account.id,
        actor: `customer:${me.email}`,
        action: 'account.file-downloaded',
      }).catch(() => {});
      return new Response(method === 'HEAD' ? null : streamParts(parts), {
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': 'attachment; filename="maude-account.json"',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
        },
      });
    }
    const owned = await Promise.all(
      (await ownedProjects(env, account.id)).map(async (p) => {
        const generations = await exportGenerationsFor(env, p.id).catch(() => []);
        return { id: p.id, name: p.name, latest: stampMs(generations[0]?.stamp) };
      })
    );
    const shared = await sharedProjects(env, account.id);
    return html(downloadEverythingPage({ account: me, owned, sharedCount: shared.length, now }));
  }

  // ---- delete
  const blocking = await ownedProjects(env, account.id);
  const csrf = await csrfFor(request, env);
  if (method !== 'POST') return html(deleteAccountPage({ account: me, blocking, csrf }));
  const form = await request.formData();
  if (!(await postAllowed(request, env, url, form))) return html(REFUSED, 403);
  // Server-side, at the moment of the write — never from what the page showed.
  if (blocking.length) return html(deleteAccountPage({ account: me, blocking, csrf }), 409);
  const typed = String(form.get('confirm') ?? '')
    .trim()
    .toLowerCase();
  if (!typed || typed !== String(me.email).toLowerCase()) {
    return html(
      deleteAccountPage({
        account: me,
        blocking,
        csrf,
        error: 'That is not the address of this account. Nothing was deleted.',
      }),
      400
    );
  }
  await deleteAccount(env, { account: me, now, ctx });
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Account deleted — Maude</title></head><body><main><h1>The account is deleted.</h1><p>You are signed out. <a href="/">Back to cloud.maude.sh</a></p></main></body></html>`,
    {
      status: 200,
      headers: {
        ...PAGE_HEADERS,
        'set-cookie': `${SESSION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; Secure; HttpOnly`,
      },
    }
  );
}

/** `20261006T140500Z` → ms, or null. */
function stampMs(stamp) {
  const m = String(stamp ?? '').match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
}

/**
 * Delete the account. Precondition (checked by the caller, at the write): it
 * owns no project that is not deleted.
 *
 * One batch where the database offers one, so a failure part-way leaves the
 * account as it was. The row itself stays — deleted projects still name it as
 * their owner (projects.account_id is ON DELETE RESTRICT) — but everything
 * that identifies the person or signs them in is gone: the address becomes
 * `deleted+<id>@deleted.invalid`, the name, password, Google link and payment
 * customer are cleared. `trial_claims` is untouched on purpose.
 */
export async function deleteAccount(env, { account, now = Date.now(), ctx = null }) {
  const db = env.DB;
  const memberships = await all(
    db,
    'SELECT DISTINCT project_id FROM project_members WHERE account_id = ?',
    account.id
  );
  const grantProjects = await all(
    db,
    'SELECT DISTINCT project_id FROM canvas_grants WHERE account_id = ?',
    account.id
  ).catch(() => []);
  const projects = [...new Set([...memberships, ...grantProjects].map((r) => r.project_id))];

  const statements = [
    [
      'UPDATE personal_tokens SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL',
      now,
      account.id,
    ],
    [
      'UPDATE sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL',
      now,
      account.id,
    ],
    // A code approved and not yet collected would mint a Mac sign-in later.
    ['DELETE FROM device_codes WHERE approved_account = ?', account.id],
    [
      'UPDATE handoff_codes SET used_at = ? WHERE account_id = ? AND used_at IS NULL',
      now,
      account.id,
    ],
    // A password-reset link would hand the account back.
    [
      'UPDATE email_tokens SET used_at = ? WHERE account_id = ? AND used_at IS NULL',
      now,
      account.id,
    ],
    // Live connections end through the cells' revocation lists (by address,
    // as every removal does), the rows go now.
    ...projects.map((p) => [
      'INSERT INTO member_revocations (project_id, email, revoked_at) VALUES (?, ?, ?)',
      p,
      account.email,
      now,
    ]),
    ['DELETE FROM project_members WHERE account_id = ?', account.id],
    // The account row stays (anonymised), so the keys do not go by cascade.
    ['DELETE FROM ai_keys WHERE account_id = ?', account.id],
    ['DELETE FROM canvas_grants WHERE account_id = ?', account.id],
    ['DELETE FROM access_requests WHERE account_id = ?', account.id],
    [
      'UPDATE project_invites SET revoked_at = ? WHERE email = ? AND redeemed_at IS NULL AND revoked_at IS NULL',
      now,
      account.email,
    ],
    [
      'UPDATE account_invites SET revoked_at = ? WHERE account_id = ? AND redeemed_at IS NULL AND revoked_at IS NULL',
      now,
      account.id,
    ],
    [
      `UPDATE accounts SET email = ?, name = NULL, password_hash = NULL, google_sub = NULL,
              stripe_customer_id = NULL, email_verified_at = NULL WHERE id = ?`,
      `deleted+${account.id}@${DELETED_EMAIL_DOMAIN}`,
      account.id,
    ],
    [
      'INSERT INTO audit_log (id, account_id, project_id, at, actor, action, reason, detail) VALUES (?, ?, NULL, ?, ?, ?, NULL, ?)',
      `aud_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      account.id,
      now,
      `customer:${account.id}`,
      'account.deleted',
      plural(projects.length, 'membership ended', 'memberships ended'),
    ],
  ];
  const prepared = statements.map(([sql, ...args]) => db.prepare(sql).bind(...args));
  if (typeof db.batch === 'function') await db.batch(prepared);
  else for (const s of prepared) await s.run();

  // The cells hear about it now, not at their next sweep. Best-effort: the
  // rows above already decide; the token lifetime bounds the rest.
  for (const p of projects) {
    const nudge = nudgeCellRevocations(env, p).catch(() => {});
    if (ctx?.waitUntil) ctx.waitUntil(nudge);
  }
  return { memberships: projects.length };
}

// ------------------------------------------------------------------ the lint

/** Every customer-facing string here, for the vocabulary lint. */
export function allAccountHtml() {
  const now = Date.UTC(2026, 9, 6, 14, 5);
  const account = { id: 'a1', email: 'you@example.com', name: 'You' };
  const trial = {
    state: 'trialing',
    startedAt: now - 2 * DAY_MS,
    endsAt: now + 12 * DAY_MS,
    daysLeft: 12,
  };
  const project = { id: 'studio-site', name: 'Studio site', account_id: 'a1', state: 'active' };
  return [
    overviewPage({ account, trial, aiKeys: true, now }),
    overviewPage({
      account,
      trial: { state: 'ended', startedAt: 1, endsAt: now - DAY_MS, daysLeft: 0 },
      now,
    }),
    accountPeoplePage({
      account,
      owned: [
        {
          project,
          people: [
            { account_id: 'a1', email: 'you@example.com', name: 'You', role: 'owner' },
            { account_id: 'a2', email: 'tereza@example.com', name: 'Tereza', role: 'member' },
          ],
          grants: [
            {
              account_id: 'a3',
              email: 'jonas@example.com',
              name: 'Jonas',
              role: 'viewer',
              canvas_path: 'ui/Pricing.tsx',
            },
          ],
          invites: [
            {
              id: 'inv-1',
              email: 'new@example.com',
              role: 'observer',
              canvas_path: null,
              created_at: now - 3 * DAY_MS,
              expires_at: now + 7 * DAY_MS,
            },
          ],
          requests: [
            {
              id: 'req_1',
              email: 'jonas@example.com',
              name: 'Jonas',
              canvas_path: 'ui/Pricing.tsx',
              created_at: now - DAY_MS,
            },
          ],
        },
      ],
      csrf: 'x'.repeat(32),
      lastOpen: new Map([['a2', now - 3_600_000]]),
      notice: Object.values(PEOPLE_DONE).join(' '),
      now,
      shared: [
        {
          project: { id: 'alligators', name: 'Alligators brand' },
          ownerName: 'Tereza',
          role: 'viewer',
          grants: [],
        },
      ],
    }),
    accountPeoplePage({ account, owned: [], shared: [] }),
    accountBillingPage({
      account,
      trial,
      projects: [
        { ...project, trial_ends_at: now + 12 * DAY_MS, subscription_id: null },
        {
          ...project,
          id: 'b',
          name: 'Alligators brand',
          trial_ends_at: now - DAY_MS,
          subscription_id: null,
        },
        { ...project, id: 'c', name: 'Paid', subscription_id: 'sub_x', plan: 'project' },
      ],
      csrf: 'x'.repeat(32),
      now,
    }),
    macsPage({
      account,
      macs: [
        {
          handle: 'h',
          label: 'Maude on MacBook',
          created_at: now - 3 * DAY_MS,
          last_used_at: now - 120_000,
        },
      ],
      csrf: 'x'.repeat(32),
      notice: 'Signed out. That Mac stops opening your projects the next time it checks in.',
      now,
    }),
    macsPage({ account, macs: [], csrf: 'x', error: 'That Mac is already signed out.' }),
    downloadEverythingPage({
      account,
      owned: [{ id: 'studio-site', name: 'Studio site', latest: now - 3_600_000 }],
      sharedCount: 2,
      now,
    }),
    aiKeysPage({
      account,
      keys: [
        { provider: 'anthropic', last4: 'ZZ9Q', created_at: now - 3 * DAY_MS, rotated_at: now },
      ],
      csrf: 'x',
      notice: Object.values(AI_KEYS_DONE).join(' '),
      now,
    }),
    aiKeysPage({ account, keys: [], csrf: 'x', recent: false, error: AI_KEYS_REAUTH, now }),
    aiKeysPage({ account, keys: [], csrf: 'x', available: false, now }),
    deleteAccountPage({ account, blocking: [project], csrf: 'x' }),
    deleteAccountPage({
      account,
      blocking: [],
      csrf: 'x',
      error: 'That is not the address of this account. Nothing was deleted.',
    }),
    ROLE_MEANING.viewer,
  ].join('\n');
}
