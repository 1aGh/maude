// Which design-system stylesheets a canvas shell loads when the URL names none — the server-side twin of
// `client/canvas-url.js` (`canvasShellUrl` + `dsRenderFor`) for the callers that have no studio page to
// ask: every headless capture that opens `/_canvas-shell.html?canvas=<rel>` on the main origin
// (`maude design screenshot`, smoke, canvas-rects, draw-proof). Those URLs carried no `tokens` /
// `components`, so the shell linked nothing and the capture came out unstyled (Bidibum, 2026-12-05).
//
// Same chain as the studio: the canvas's system (`canvasSystemFor`); a converted system renders the
// revision the canvas pins (`meta.dsRev`) or else the published head, whichever this disk can render; an
// unconverted system, and a system's own folder (its specimens and its Design system canvas), render the
// working files. A converted system with no renderable revision gets nothing, as in the studio.

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { canvasSystemFor } from './ds-resolver.ts';
import { readHead } from './head.ts';
import { revisionRenderable, tokensKeyOf } from './render-rev.ts';

const REV_ID = /^[0-9a-f]{64}$/;

export interface ShellDsParams {
  tokens: string | null;
  components: string | null;
  /** a specimen's DS layout chrome (`<ds>/preview/_layout.css`) */
  layout: string | null;
}

function readMetaRev(canvasAbs: string): string | null {
  try {
    const metaAbs = canvasAbs.replace(/\.(tsx|html)$/i, '.meta.json');
    const meta = JSON.parse(readFileSync(metaAbs, 'utf8')) as { dsRev?: unknown };
    return typeof meta?.dsRev === 'string' && REV_ID.test(meta.dsRev) ? meta.dsRev : null;
  } catch {
    return null;
  }
}

/** `canvasRel` is designRoot-relative (`ui/x.tsx`). Null when the project has no design system. */
export function shellDsParams(designRoot: string, canvasRel: string): ShellDsParams | null {
  const canvasAbs = path.join(designRoot, ...canvasRel.split('/'));
  const sys = canvasSystemFor(designRoot, canvasAbs);
  if (!sys) return null;
  const working = {
    tokens: sys.tokensCssRel || `${sys.path}/colors_and_type.css`,
    components: `${sys.path}/preview/_components.css`,
  };
  if (canvasRel.startsWith(`${sys.path}/`)) {
    const specimen = canvasRel.startsWith(`${sys.path}/preview/`);
    return { ...working, layout: specimen ? `${sys.path}/preview/_layout.css` : null };
  }
  const dsAbs = path.join(designRoot, sys.path);
  const head = readHead(dsAbs);
  if (head.state !== 'ok') return { ...working, layout: null };
  const key = tokensKeyOf(sys);
  const chain = [readMetaRev(canvasAbs), head.doc.head].filter(
    (r): r is string => typeof r === 'string' && REV_ID.test(r)
  );
  const rev = chain.find((r) => revisionRenderable(dsAbs, r, key));
  if (!rev) return { tokens: null, components: null, layout: null };
  return {
    tokens: `${sys.path}/revisions/${rev}.tokens.css`,
    components: `${sys.path}/revisions/${rev}.components.css`,
    layout: null,
  };
}
