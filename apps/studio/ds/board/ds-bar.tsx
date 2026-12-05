// The Design system canvas's bar (S10.6, 13 `DsBar`): the system's name, the Light | Dark switch
// and — once S10.7 writes any — "N changes waiting". Light | Dark is the SYSTEM's own mode; the
// switch never touches `<html>` or the app's theme (state.ts).
//
// Drawn on Maude's own HUD tokens (`--maude-hud-*`, the same island material as the dock), never the
// system's tokens and never CSS system colours: it is Maude's bar over the user's design, so a locked or
// garish brand must not restyle it, and it follows the APP theme (a `Canvas` bar was white in the dark app).
// 13 `DsBar`: island · 24 px `system` glyph tile · name · `.seg` Light | Dark · Review… as the primary button.
// 2.0.7 polish (decision `v2-207-pages-on-ds-canvas`): Canvas | Pages and, in Pages, ‹ n / N › after Light | Dark —
// the switch every ordinary canvas has on its pill (canvas-pages-view.tsx), which this canvas does not draw.
// #225: the bar IS the canvas pill's island (`CanvasTopIsland`) with these controls on its row — the same place in the
// shell's free top band, the same chrome, the path line above; board.css no longer keeps a copy of the island.

import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { CanvasPagesSwitch } from '../../canvas-pages-view.tsx';
import { setCanvasTheme } from '../../canvas-theme.ts';
import { THEME_WORD, ThemeIcon } from '../../canvas-theme-icons.tsx';
import { CanvasTopIsland, TopIslandTitle } from '../../canvas-theme-pill.tsx';
import { isEmbedCanvas } from '../../read-only-mode.ts';
import { useBoardMode, useBoardModel } from './state.ts';
import type { BoardMode, BoardModel } from './types.ts';

/** "1 change waiting" · "3 changes waiting"; null when nothing waits. */
export const waitingWords = (n: number): string | null =>
  n <= 0 ? null : `${n} ${n === 1 ? 'change' : 'changes'} waiting`;

/** S10.18c: a linked team library is read here and edited at home (13 · ds-many-linked). */
export const VIEW_ONLY_WORDS = 'Linked library — view only';

export function DsBarView({
  model,
  mode,
  onMode,
  onReview,
  pages = null,
}: {
  model: BoardModel;
  mode: BoardMode;
  onMode: (m: BoardMode) => void;
  onReview?: () => void;
  /** Canvas | Pages (the connected bar passes `CanvasPagesSwitch variant="ds"`) */
  pages?: ReactNode;
}) {
  const linked = !!model.library;
  // a linked library takes no edits here: nothing waits, so there is nothing to Review…
  const waiting = linked ? null : waitingWords(model.pendingCount + (model.keptCount ?? 0));
  const hasDark = model.themes.dark !== null;
  return (
    // #225 — the same island as every canvas's pill (canvas-theme-pill.tsx): placed in the shell's free top band, the
    // canvas's path on its own line above this row; never a second copy of the chrome
    <CanvasTopIsland
      testid="ds-bar"
      ariaLabel="Design system"
      rowTestid="ds-bar-row"
      pathTestid="ds-bar-path"
    >
      <TopIslandTitle name={model.label} />
      <fieldset className="dc-theme-pill-seg" aria-label="Show the system in">
        {(['light', 'dark'] as const).map((m) => (
          <button
            key={m}
            type="button"
            className="dc-theme-pill-b dc-theme-pill-b--ic"
            data-testid={`ds-bar-mode-${m}`}
            aria-pressed={mode === m}
            aria-label={THEME_WORD[m]}
            disabled={m === 'dark' && !hasDark}
            // 2.0.7 — icons only, like the canvas pill; the name (or what's missing) is the tooltip
            title={m === 'dark' && !hasDark ? 'This design system has no Dark' : THEME_WORD[m]}
            onClick={() => onMode(m)}
          >
            <ThemeIcon mode={m} />
          </button>
        ))}
      </fieldset>
      {pages}
      {linked ? (
        <>
          <span className="ds-bar-sep" />
          <span className="ds-bar-p" data-testid="ds-bar-library">
            {VIEW_ONLY_WORDS}
          </span>
        </>
      ) : null}
      {waiting ? (
        <>
          <span className="ds-bar-sep" />
          <span className="ds-bar-p" data-testid="ds-bar-pending">
            <span className="ds-upd-dot" />
            {waiting}
          </span>
          {onReview ? (
            <button
              type="button"
              className="ds-bar-review btn btn--primary btn--sm"
              data-testid="ds-bar-review"
              onClick={onReview}
            >
              Review…
            </button>
          ) : null}
        </>
      ) : null}
    </CanvasTopIsland>
  );
}

/**
 * The connected bar a canvas mounts: reads the registered model, drives the preview, and lifts
 * itself out of the canvas's transformed world (a portal to `<body>`) so it stays put while the
 * board pans and zooms.
 */
export function DsBar({ onReview, portal = true }: { onReview?: () => void; portal?: boolean }) {
  // "Review…" asks the shell for "Update N canvases" (S10.8); a caller with its own door passes `onReview`
  const ask = onReview ?? (() => window.parent.postMessage({ dgn: 'ds-review' }, '*'));
  const model = useBoardModel();
  const mode = useBoardMode();
  // an embed (the reach view's Patterns frame, DDR-247) shows the design alone: the bar is Maude's chrome
  if (!model || isEmbedCanvas()) return null;
  const bar = (
    <DsBarView
      model={model}
      mode={mode}
      onMode={(m) => setCanvasTheme(m)}
      onReview={ask}
      pages={<CanvasPagesSwitch variant="ds" />}
    />
  );
  return portal && typeof document !== 'undefined' ? createPortal(bar, document.body) : bar;
}
