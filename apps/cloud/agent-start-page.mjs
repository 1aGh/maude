// The control-plane hand-off page for the cloud cell's AI — feature-cloud-cell-agent-byok, Task 2.5
// (owner decision 2026-12-01: "control-plane hand-off").
//
//   GET /agent/start?project=<id>&provider=<anthropic|openai|gemini>&return=<the cell's main origin>
//
// WHY A PAGE HERE. `POST /agent/session` (ai-key-handout.mjs) mints the single-use session ticket and
// accepts ONLY a top-level, same-origin, CSRF-checked form post (A-S5): a canvas on any tenant's origin is
// same-site with this plane and its session cookie is `SameSite=Lax`, so anything looser would let a canvas
// the victim merely OPENED spend the victim's key. A cell's shell therefore cannot post that form itself.
// Instead its Start button navigates the whole tab HERE; this page shows ONE Start button (the CSRF form);
// the form answer is a top-level 303 to `<cell origin>/#agent-ticket=<ticket>` (fragment, never query, so
// the ticket stays out of every log and Referer). No cross-origin allow-list for any cell shell.
//
// `return` is checked against the project's OWN cell origin (`https://<project>.<CELL_ZONE>`) here and
// again by the form handler; it is never an arbitrary URL, and the redirect is built from our own string.
//
// The page also says when no key is saved (and links to /account/ai-keys), when the person cannot edit the
// project, and when the AI is switched off. It writes nothing and mints nothing: a GET is read-only.
//
// CSP. `pageCsp()` pins `form-action 'self'`, and a browser applies `form-action` to the REDIRECT too, so the
// 303 to the cell would be blocked. This page's CSP names exactly one extra origin: the project's own cell.

import { csrfFor } from './account-pages.mjs';
import { hasCanvasAudience } from './agent-audience.mjs';
import { agentKilled, agentReturnOrigin, canEditProject } from './ai-key-handout.mjs';
import { aiKeysAvailable, keyVersionFor, PROVIDER_LABEL, PROVIDERS } from './ai-keys.mjs';
import { esc, PUBLIC_PAGE_HEADERS, publicPage } from './brand.mjs';

export const AGENT_START_PATH = '/agent/start';

const PROJECT_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** DDR-253 amendment (2026-12-02): the one sentence for "the AI is off while the project is shared by link". */
const LINK_GUESTS =
  'The AI can’t run in this project while it’s shared by link with people outside it. Use the AI in the desktop app. If you remove the link to use it here, check what the AI changed before you share again.';

/** What `notice=` may say. Fixed words only: nothing from the query is ever echoed. */
const NOTICES = Object.freeze({
  'no-key': 'There is no key saved for this provider yet.',
  'no-access': 'Only people who can edit this project can start the AI in it.',
  'rate-limited': 'That was a lot of starts in a short time. Wait a minute and try again.',
  unavailable: 'The AI is not available right now. Try again in a little while.',
  disabled: 'The AI is turned off for this account.',
  'link-guests': LINK_GUESTS,
});

function startCsp(cellOrigin) {
  return `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${cellOrigin}; frame-ancestors 'none'; base-uri 'none'`;
}

function page(markup, status, cellOrigin = null) {
  const headers = new Headers(PUBLIC_PAGE_HEADERS);
  if (cellOrigin) headers.set('content-security-policy', startCsp(cellOrigin));
  return new Response(markup, { status, headers });
}

const dead = (title, sub) =>
  page(
    publicPage({
      title,
      sub,
      body: '<p class="fine"><a href="/projects">Back to your projects</a></p>',
    }),
    400
  );

/**
 * `GET /agent/start`. Returns a Response, or `null` when the path is not ours.
 * `account` is the cookie session's (a device token never reaches a page).
 */
export async function handleAgentStartPage(request, env, { account, now = Date.now() } = {}) {
  const url = new URL(request.url);
  if (url.pathname !== AGENT_START_PATH) return null;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
  }
  if (!account) {
    return new Response(null, {
      status: 303,
      headers: {
        location: `/login?next=${encodeURIComponent(`${url.pathname}${url.search}`)}`,
        'cache-control': 'no-store',
      },
    });
  }

  const projectId = url.searchParams.get('project') ?? '';
  const provider = url.searchParams.get('provider') || 'anthropic';
  if (!PROJECT_RE.test(projectId) || !PROVIDERS.includes(provider)) {
    return dead('This link is not valid', 'Open the AI again from your project.');
  }
  const cellOrigin = agentReturnOrigin(env, projectId, url.searchParams.get('return') ?? '');
  if (!cellOrigin) return dead('This link is not valid', 'Open the AI again from your project.');
  const label = PROVIDER_LABEL[provider] ?? 'AI';
  const back = `<p class="fine"><a href="${esc(cellOrigin)}/">Back to the project</a></p>`;

  if (agentKilled(env) || !(await aiKeysAvailable(env))) {
    return page(
      publicPage({
        title: 'The AI is not available right now',
        sub: 'Try again in a little while.',
        body: back,
      }),
      503,
      cellOrigin
    );
  }
  if (!(await canEditProject(env, account.id, projectId, { now }))) {
    return page(
      publicPage({
        title: 'Only people who can edit start the AI',
        sub: 'Ask the project’s owner for edit access.',
        body: back,
      }),
      403,
      cellOrigin
    );
  }

  // DDR-253 amendment: a project with a canvas-only audience runs no AI — said before any key is asked for.
  if (await hasCanvasAudience(env, projectId, { now })) {
    return page(
      publicPage({
        title: 'The AI is off in this project',
        sub: LINK_GUESTS,
        body: back,
      }),
      200,
      cellOrigin
    );
  }

  const notice = NOTICES[url.searchParams.get('notice') ?? ''] ?? null;
  const hasKey = Boolean(await keyVersionFor(env, account.id, provider));
  if (!hasKey) {
    return page(
      publicPage({
        title: `Add your ${label} key first`,
        sub: `The AI in a Cloud project runs on your own ${label} account, so Maude needs your key. It is stored encrypted and used only when you start the AI here.`,
        body: `<div class="stack"><a class="btn btn--primary wide" href="/account/ai-keys" target="_blank" rel="noopener">Add your key in Account › AI keys</a></div>
          <p class="fine">Saved it? <a href="${esc(`${url.pathname}${url.search}`)}">Reload this page</a>.</p>${back}`,
      }),
      200,
      cellOrigin
    );
  }

  const csrf = (await csrfFor(request, env)) ?? '';
  return page(
    publicPage({
      title: 'Start the AI in this project',
      sub: `It works on a copy of the project and uses your ${label} account. You pay ${label} directly.`,
      body: `${notice ? `<p class="fine" role="alert">${esc(notice)}</p>` : ''}
        <form method="post" action="/agent/session" class="stack" data-testid="agent-start-form">
          <input type="hidden" name="csrf" value="${esc(csrf)}">
          <input type="hidden" name="project" value="${esc(projectId)}">
          <input type="hidden" name="provider" value="${esc(provider)}">
          <input type="hidden" name="return" value="${esc(cellOrigin)}">
          <button type="submit" class="btn btn--primary wide">Start the AI</button>
        </form>
        <p class="fine">Your key: <a href="/account/ai-keys" target="_blank" rel="noopener">Account › AI keys</a></p>${back}`,
    }),
    200,
    cellOrigin
  );
}
