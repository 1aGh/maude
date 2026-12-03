// static-lane.ts — the studio's static file lane, shared by the project server (http.ts) and the
// Home server (home/routes.ts, V2-3.3). A LEAF module on purpose: the Home server serves the same
// client bundle through the same headers without loading http.ts's whole route graph (~70 MB RSS).
// Moved verbatim out of http.ts; http.ts re-exports what it used to export.

import { join, relative, sep } from 'node:path';

import { isUnderOrEqual } from './path-containment.ts';
import { CLIENT_DIR, DIST_DIR } from './paths.ts';

export const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.jsx': 'text/plain; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  // DDR-148 — video/audio media referenced by a video-comp `<Video>`/`<Audio>`.
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
};

/**
 * G-D2 C1 + G-D3 SF5 (2026-12-03) — what the MAIN origin serves a REPO file as: an ALLOWLIST of
 * types no browser executes as script or a worker. Typed as JavaScript, a co-member's (or a
 * prompt-injected AI's) repo file was a valid service-worker script and a `<script src>` any
 * `'self'` policy admits — the persistence anchor of chain C1. Nothing on the main origin needs a
 * repo script: canvases run on the canvas origin and their imports are built in-process
 * (access/closure.ts), never fetched. `.html` stays (an opaque, connection-less sandbox,
 * REPO_HTML_CSP) and `.svg` (INERT_DOCUMENT_CSP); a legacy `.html` canvas's classic
 * `<script src>` of a repo `.js` no longer runs (named regression). Anything else in MIME — `.js`,
 * `.mjs` and whatever is added later — is text here until somebody allowlists it on purpose.
 * The canvas origin keeps MIME unchanged.
 */
const MAIN_ORIGIN_REPO_EXTS = [
  '.html',
  '.css',
  '.jsx',
  '.ts',
  '.tsx',
  '.json',
  '.md',
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.mp4',
  '.m4v',
  '.mov',
  '.webm',
  '.mp3',
  '.wav',
  '.m4a',
  '.ogg',
] as const;

export const MAIN_ORIGIN_REPO_TYPES: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(MAIN_ORIGIN_REPO_EXTS.flatMap((e) => (MIME[e] ? [[e, MIME[e]]] : [])))
);

/**
 * G-D3 S2 — a canvas module the MAIN origin built from a repo `.tsx`, answered as text. With the
 * origin split on, canvases execute on the canvas origin only; typed as JavaScript here, a repo
 * canvas was a valid service-worker script and a `<script src>` any `'self'` policy admits. The
 * build still runs (its errors, locator and cache are what callers read); only the type changes.
 */
export function asRepoText(res: Response): Response {
  if (!/javascript/i.test(res.headers.get('content-type') ?? '')) return res;
  const headers = new Headers(res.headers);
  headers.set('Content-Type', 'text/plain; charset=utf-8');
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/** The Content-Type of a served REPO file (`e` from `ext`); `mainOrigin` = not a canvas frame. */
export function repoFileContentType(e: string, { mainOrigin }: { mainOrigin: boolean }): string {
  if (!mainOrigin) return MIME[e] || 'application/octet-stream';
  const allowed = MAIN_ORIGIN_REPO_TYPES[e];
  if (allowed) return allowed;
  return MIME[e] ? 'text/plain; charset=utf-8' : 'application/octet-stream';
}

export function ext(p: string): string {
  const i = p.lastIndexOf('.');
  return i === -1 ? '' : p.slice(i).toLowerCase();
}

/**
 * How long a served file may be reused — Cloud Phase 27 B2.
 *
 * `no-store` on everything is correct on a laptop, where the round trip is a
 * memcpy and the designer is editing the file you just served. Over the
 * internet it means a teammate re-downloads every photograph on every pan, on
 * a project whose media is 266 MB. So:
 *
 *   content-addressed name  →  immutable, a year. The name IS the content
 *                              (sha8), so a changed file is a changed URL and
 *                              a stale answer is impossible by construction.
 *   everything else         →  revalidate (`no-cache` + ETag). A designer
 *                              editing `hero.png` in place still sees their
 *                              edit; the wire cost of not having changed it is
 *                              a 304, not the file.
 *
 * Universal, not cloud-only: the rule is true on all three shells, and a
 * caching policy that differs per shell is a bug report nobody can reproduce.
 */
export function cacheControlFor(absPath: string): { cacheControl: string; addEtag: boolean } {
  const name = absPath.slice(absPath.lastIndexOf('/') + 1);
  // The shape every writer emits — timeline insert/replace/assemble, the asset
  // upload route, `maude design fetch-asset`: <sha8>.<ext>, lowercase hex.
  if (/^[0-9a-f]{8,64}\.[A-Za-z0-9]+$/.test(name)) {
    return { cacheControl: 'public, max-age=31536000, immutable', addEtag: false };
  }
  return { cacheControl: 'no-cache', addEtag: true };
}

/**
 * The studio page, with its bundle and stylesheet URLs VERSIONED.
 *
 * `/_client/client.bundle.js` used to be a fixed URL answered `no-cache`. Behind
 * Cloudflare that header does not survive: the zone's default Browser Cache
 * TTL turns a `.js` into `max-age=14400`, so after a release a cloud user ran
 * the previous client for up to four hours, against a server that had moved on
 * (measured on alligators after v1.6.5: new server, old bundle, none of the
 * release's UI). A query that changes whenever the built file does makes every
 * cache, ours or anyone's in front of us, fetch it again. `serveFile` ignores
 * the query, so the old URL keeps working for anything that still asks for it.
 */
export async function serveIndexHtml(
  extraHeaders: Record<string, string> = {},
  { nonce }: { nonce?: string } = {}
): Promise<Response> {
  const index = Bun.file(join(CLIENT_DIR, 'index.html'));
  if (!(await index.exists())) return new Response('Not found', { status: 404 });
  let html = await index.text();
  // G-D2 C1 — the page's own scripts carry the response's nonce (studioPageCsp `script-src`).
  if (nonce) html = html.replace(/<script\b/g, `<script nonce="${nonce}"`);
  for (const name of ['client.bundle.js', 'styles.css']) {
    const built = Bun.file(join(DIST_DIR, name));
    if (!(await built.exists())) continue;
    const v = `${built.size.toString(16)}-${Math.trunc(built.lastModified).toString(16)}`;
    html = html.replaceAll(`"/_client/${name}"`, `"/_client/${name}?v=${v}"`);
  }
  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      // G-D3 B1 (2026-12-03) — never stored. A brief code execution in a cell could serve this
      // page with a year's lifetime and no CSP; a stored copy would outlive the image rebuild that
      // removed it. (Its bundle and stylesheet revalidate: `no-cache` + ETag, serveFile.)
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  });
}

/** A weak validator from the file's own metadata — no read, no hash. */
export function etagFor(file: { size: number; lastModified: number }): string {
  return `W/"${file.size.toString(16)}-${Math.trunc(file.lastModified).toString(16)}"`;
}

/**
 * An SVG is a DOCUMENT, and a document runs script.
 *
 * `image/svg+xml` is inert as an `<img>`, a CSS `url()` or a `<use>` target —
 * none of those are browsing contexts. Navigate to one directly and it is a
 * page, with `<script>` in it, executing on whatever origin served it. On the
 * canvas origin that is a stored-XSS primitive: canvases carry the tenant's own
 * SVGs, only the shell HTML gets a CSP, and every other static response here
 * has carried `nosniff` and nothing else.
 *
 * `default-src 'none'; sandbox` costs the legitimate uses nothing (an image is
 * not a document, so the policy never applies to them) and makes the
 * navigate-to-it case a blank page instead of a foothold. Found by an
 * adversarial pass as step one of a three-link cross-tenant chain; the other
 * two links are closed in the same change, and this is the cheapest of the
 * three to break.
 */
export const INERT_DOCUMENT_CSP = "default-src 'none'; sandbox";

/**
 * A repo `.html` is a document too, and on the MAIN origin a live one is the
 * whole privileged surface: same-origin with git push, `/_config`, paid
 * generation and `/_api/ui-prefs`, so its inline script passes `sameOriginWrite`
 * and the DNS-rebind guard. The agent can plant one in an auto-approved write and
 * open it; `node_modules/@1agh/maude/…/_shell.html` is one already, and with
 * `?canvas=` it renders a canvas here — what the shell's 307 exists to stop
 * (V2-2.4b gate F1, decision:maude/v2-2.4b-gate-repo-html-opaque-origin).
 *
 * `sandbox allow-scripts` without `allow-same-origin` makes the page an OPAQUE
 * origin: it shares no storage or DOM with the studio and its requests carry
 * `Origin: null`, which `sameOriginWrite` refuses. `connect-src 'none'` takes
 * fetch, XHR, EventSource and WebSocket away entirely (the collab and inspector
 * sockets check no Origin). Scripts, stylesheets and images still load, so a
 * legacy `.html` canvas — iframed from this origin by `canvasUrl` → `urlOf`, and
 * wired to the studio only by its frame's `load` event — still renders.
 * Only `.html` is a document type in MIME; `.htm`/`.xhtml`/`.xml` go out as
 * `application/octet-stream` + nosniff, which no browser renders.
 *
 * V2-8.9 re-check 2 H-b (decision maude/v2-p8-repo-html-loads-nothing-out): the agent can
 * auto-write `<repo>/x.html` and open it with `agent-browser-safe`, so the page must not carry data
 * out by LOADING anything: `default-src 'none'`, then only this server for scripts, styles, images,
 * media and fonts ('self' is the URL's origin, also for an opaque sandboxed document), no frames,
 * no form posts, no `<base>`. A legacy `.html` canvas keeps rendering. What CSP cannot stop — the
 * page navigating ITSELF (`location=`, a meta refresh) — is the no-egress proxy's job
 * (`_agent-browser-safe.mjs` `safeEnv`, `_no-egress.sh`).
 */
export const REPO_HTML_CSP =
  "sandbox allow-scripts; default-src 'none'; script-src 'self' 'unsafe-inline'; " +
  "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; " +
  "font-src 'self' data:; connect-src 'none'; frame-src 'none'; form-action 'none'; " +
  "base-uri 'none'";

/**
 * V2-8.9 re-check 2 H-a (decision maude/v2-p8-own-ports-only, defence in depth) — the repo static
 * lane serves no dot path outside the design root: `/.mcp.json`, `/.claude/settings.local.json`,
 * `/.ai/**`, `/x/.env`, `/node_modules/.pnpm/**`. Canvases, their imports and assets are built
 * in-process or live under the design root (served as `/.design/…` — the design root's own name is
 * the one dot segment allowed). `fp` is the lexical path the lane resolved under `repoRoot`.
 */
export function isRefusedDotPath(fp: string, repoRoot: string, designRoot: string): boolean {
  const base = isUnderOrEqual(fp, designRoot) ? designRoot : repoRoot;
  return relative(base, fp)
    .split(sep)
    .some((seg) => seg.startsWith('.'));
}

/** The CSP a served repo file needs because it is a document, if it is one. */
export function documentCsp(e: string): Record<string, string> {
  if (e === '.svg') return { 'Content-Security-Policy': INERT_DOCUMENT_CSP };
  if (e === '.html') return { 'Content-Security-Policy': REPO_HTML_CSP };
  return {};
}

export async function serveFile(
  absPath: string,
  headers: Record<string, string> = {}
): Promise<Response> {
  const file = Bun.file(absPath);
  if (!(await file.exists())) return new Response('Not found', { status: 404 });
  const e = ext(absPath);
  const policy = cacheControlFor(absPath);
  return new Response(file, {
    headers: {
      'Content-Type': MIME[e] || 'application/octet-stream',
      'Cache-Control': policy.cacheControl,
      ...(policy.addEtag ? { ETag: etagFor(file) } : {}),
      ...documentCsp(e),
      ...headers,
    },
  });
}

/** `/_client/<rel>`: the built bundle from dist/ first, then the raw client/ source file. */
export async function serveClientAsset(rel: string): Promise<Response> {
  if (rel.includes('..')) return new Response('Forbidden', { status: 403 });
  const distHit = join(DIST_DIR, rel);
  if (await Bun.file(distHit).exists()) return serveFile(distHit);
  return serveFile(join(CLIENT_DIR, rel));
}
