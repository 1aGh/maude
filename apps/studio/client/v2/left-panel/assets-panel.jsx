// client/v2/left-panel/assets-panel.jsx — the Assets tab, the left panel's third (CONTRACT §7; 12 · ia-assets-panel,
// ia-assets-keys; 05 · es-panels-make). V2-4.4a hosted the library; S8.12 groups it by usage.
//
// Pictures come first, then Video and Sound. Hover or focus gives a tile's name and where it is used. A picture drags onto
// a frame (`tile-drag.js`) and ↵ places it on the selected artboard (`assets.place` → `placeAsset`, one edit-op, one undo
// step); right-click opens the same two actions as a menu (Place · Show details ⌘I). + and "From this Mac…" add from Finder,
// and files dropped on an empty Assets land here too. The rows are the index's (`use-assets.js`).
// S8.13: a group heading ("Photos 120 ›") widens into the Browse view (assets/browse-view.jsx: big pictures, sort, size, ⇧/⌘
// multi-select, ↵ fills the artboard's frames in order); "Not used" lists what nothing needs and "Move N to the trash…" takes it,
// sidecars with it (assets/tidy.jsx); a tile's menu has Move to trash. Every move asks the studio, which refuses a picture a
// canvas uses or an older version still shows (`POST /_api/assets/trash`).
// S8.14: what arrived in this window is the first group, "Just added" (assets/just-added.js); a tile still going up to the cloud
// wears a thin bar (the shell lane's `assetUploadOf`); "From this Mac…" with an artboard selected imports AND places (the Image
// (I) route, no drag — the studio picks: empty frames in order, else a tidy grid, else loose).
// S8.16: the spark in the head row is Assets › Generate (`assets.generate`, assets/generate-ask.jsx): the selected artboard
// sets the shape, a quote says how long and who pays before anything is sent, and the best take lands in the frame.
// S8.21: ⌘I / "Show details" opens the asset's details IN PLACE OF the list (assets/details.jsx: a photo, Made by AI, footage, sound;
// "Used in" opens the artboard; Advanced holds the stored name, the Original on this Mac and the command). "Generated" is a group of
// its own after Just added: the pictures that have a `.gen.json`, one block per generation run (assets/generated.js).
// S8.20: search in pictures, opt-in (assets/describe-*.js*, search-marks.jsx). A search reads names and tags; the first one
// offers "Search what's in the pictures too?" (or Connect… with no AI). One sheet asks once per project, per person, on this
// Mac; after a yes the studio describes each picture once and "Seen in the picture" lists what a word was found in, marked.
// "Describing 12 of 193 pictures" with Stop sits at the foot while it runs.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { importFromLink, uploadAsset } from '../../../asset-upload.ts';
import { mimeFromExt } from '../../dialogs/asset-picker.jsx';
import { isNativeApp, pickMediaFiles, pickedMediaSource } from '../../github.js';
import { StIcon } from '../../shell/icons.jsx';
import { assetUploadOf, useAssetAnswers } from '../assets/asset-state-lane.js';
import {
  bindAssetsPanel,
  takeAddLinkRequest,
  takeDescribeRequest,
  takeGenerateRequest,
} from '../assets/assets-bus.js';
import { filterAssets } from '../assets/browse-model.js';
import { BrowseView, browseOrder, MAX_PLACE } from '../assets/browse-view.jsx';
import { NOTHING_PICKED, pick as pickTile, pickAll } from '../assets/multi-select.js';
import { offerOf, progressWords, searchFootWords, useDescribe } from '../assets/describe-client.js';
import { DescribeOffer, DescribeProgress, DescribeSheet } from '../assets/describe-consent.jsx';
import { AssetDetails } from '../assets/details.jsx';
import { GenerateAsk } from '../assets/generate-ask.jsx';
import { COPY_FAILED_LINE, copyAssetImage } from '../assets/copy-asset.js';
import { KindsChip } from '../assets/kinds-chip.jsx';
import { filterKind, libraryFootWords } from '../assets/library-foot.js';
import { runMeta, runTitle, splitGenerated, useGenerated } from '../assets/generated.js';
import { splitJustAdded } from '../assets/just-added.js';
import { placeAsset, placedWords, SELECT_ARTBOARD_LINE } from '../assets/place-asset.js';
import { ARRIVAL_LINES, addingLine, linkName } from '../assets/import-lines.js';
import { toastArrivals } from '../assets/import-toast.js';
import { SeenLine } from '../assets/search-marks.jsx';
import { AssetSpotlight } from '../assets/spotlight.jsx';
import { groupShown, narrowOrder, spotlightRows } from '../assets/spotlight-model.js';
import { AssetTile } from '../assets/tile.jsx';
import { AssetTileMenu, tileMenuItems } from '../assets/tile-menu.jsx';
import { ConfirmTrash, NotCountedNote, TidyFoot, tidyModel } from '../assets/tidy.jsx';
import { moveAssetsToTrash, undoAssetTrash } from '../assets/trash-assets.js';
import { useAssets } from '../assets/use-assets.js';
import { dsOfSource, PROJECT_SOURCE, sourcesOf } from '../assets/ds-library.js';
import { DsLibraryView } from '../assets/ds-library-view.jsx';
import { AskButton, copy, Empty } from '../empty/index.js';
import { getPaletteEnv } from '../search/search-env.js';
import { menuRunner } from '../shell/menu-runner.js';
import { ASSET_RENAME_WORDS, renameAssetRequest, renameDraftOf } from '../assets/rename-asset.js';

export { filterAssets };

const GROUPS = [
  { kind: 'image', title: 'Photos' },
  { kind: 'video', title: 'Video' },
  { kind: 'audio', title: 'Sound' },
];

/**
 * Photos / Video / Sound, empty groups left out. `justAdded` (S8.14): what arrived in this window comes first, in its own
 * "Just added" group, and is not repeated under its kind. `generated` (S8.21): the server's generation runs; their pictures sit
 * in "Generated" (one block per run) after Just added, claimed first so a fresh take is there at once, and not repeated either.
 */
export function groupAssets(assets, { justAdded = false, now, generated = [] } = {}) {
  const { runs, rest: others } = splitGenerated(assets, generated);
  const { added, rest } = justAdded ? splitJustAdded(others, now) : { added: [], rest: others };
  const kinds = GROUPS.map((g) => ({
    ...g,
    items: rest.filter((a) => (a.kind || 'image') === g.kind),
  })).filter((g) => g.items.length);
  const gen = runs.length
    ? [{ kind: 'generated', title: 'Generated', items: runs.flatMap((r) => r.items), runs }]
    : [];
  return [
    ...(added.length ? [{ kind: 'added', title: 'Just added', items: added }] : []),
    ...gen,
    ...kinds,
  ];
}

// S8.22b — each result carries the file's name, so the one toast can say which file a line is about
// p8-fix-e (F16 · A) — the progress callback learns WHICH file moved, so a huge one can say it is preparing
const uploadNamed = (f, onProgress) =>
  uploadAsset(f, { onProgress: (p) => onProgress?.(p, f), name: f.name }).then((r) => ({
    ...r,
    name: f.name,
  }));

async function addFilesNative(onProgress) {
  const picked = await pickMediaFiles();
  const sources = (picked || []).map((p) => pickedMediaSource(p, mimeFromExt(p.name)));
  try {
    return await Promise.all(sources.map((f) => uploadNamed(f, onProgress)));
  } finally {
    for (const src of sources) src.release();
  }
}

function addFilesBrowser(onProgress) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = 'image/*,video/*,audio/*';
    input.style.cssText =
      'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none';
    // V2-8.7 (axe `label`): the dialog is the control; the off-screen input is not for the tree or the tab order
    input.setAttribute('aria-hidden', 'true');
    input.tabIndex = -1;
    document.body.appendChild(input);
    const done = (v) => {
      if (input.isConnected) input.remove();
      resolve(v);
    };
    input.addEventListener('change', async () => {
      const files = input.files ? Array.from(input.files) : [];
      done(await Promise.all(files.map((f) => uploadNamed(f, onProgress))));
    });
    window.addEventListener('focus', () => setTimeout(() => done([]), 400), { once: true });
    input.click();
  });
}

const IMAGE_PATH = /\.(avif|gif|heic|heif|jpe?g|png|svg|tiff?|webp)$/i;

const hasFiles = (e) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
// p8-import-link (12 · ia-edges F) — a link dragged from a browser, not a file: it comes in through Add from a link…
const hasLink = (e) =>
  !hasFiles(e) && Array.from(e.dataTransfer?.types ?? []).includes('text/uri-list');
const droppedLink = (e) =>
  (e.dataTransfer?.getData('text/uri-list') ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('#')) ?? '';

export function AssetsPanel({
  designRel = '.design',
  readOnly = false,
  // S2.15 — where ↵ puts the picked tile (place-asset.js `placeTargetOf`), and the undo sink for that write
  placeTarget = null,
  // S8.12 — the selected artboard's name, for "Place in MVP zápasu"
  placeLabel = null,
  onRecord = undefined,
  // S8.16 — the Generate ask selects what it placed (`select-by-id`) and says so in a toast with Undo
  postToActiveCanvas = undefined,
  toast = undefined,
  // S8.22b — true while this Mac cannot reach the hub: what is added waits here ("Kept on this Mac")
  isOffline = undefined,
  // S8.21 — "Used in" in the details opens the canvas (`<designRel>/<canvas>`) and selects the artboard
  onOpenCanvas = undefined,
  // 2.0.2 — the project's design systems (config `designSystems`): each is a source the tab can show instead
  designSystems = [],
  fetchImpl = undefined,
}) {
  const { assets, history, reload } = useAssets({ fetchImpl });
  // 2.0.2 — which library the tab shows: this project's assets, or one design system's own (ds-library-view.jsx)
  const sources = useMemo(() => sourcesOf(designSystems), [designSystems]);
  const [source, setSource] = useState(PROJECT_SOURCE);
  const sourceDs = sources.some((x) => x.id === source) ? dsOfSource(source) : null;
  const dsApi = useRef(null);
  const generated = useGenerated({ fetchImpl });
  const reloadGenerated = generated.reload;
  // a run's record is a file of its own: re-read when the rows move, so a take that just landed is in its run
  // biome-ignore lint/correctness/useExhaustiveDependencies: `assets` changing IS the trigger
  useEffect(() => {
    if (assets) void reloadGenerated();
  }, [assets, reloadGenerated]);
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState(null);
  const [menu, setMenu] = useState(null);
  const [details, setDetails] = useState(null);
  // 2.0.4 (#191) — the tile opened large ({ path, order }): `order` is the tiles ← → walks, fixed when it opened
  const [spot, setSpot] = useState(null);
  // S8.13 — the wide Browse view (null = the narrow tab), the Not used filter, the confirm sheet and the Undo line
  const [browse, setBrowse] = useState(null);
  const [notUsedOnly, setNotUsedOnly] = useState(false);
  // 12 · ia-assets-panel — "All kinds ▾": narrows the list to Photos, Video or Sound
  const [kindFilter, setKindFilter] = useState('all');
  const [confirm, setConfirm] = useState(null);
  const [trashed, setTrashed] = useState(null);
  // P8 round 7 — Rename…: the field ({ rel, draft }) and what was renamed ({ from, to, message }) for its Undo
  const [renaming, setRenaming] = useState(null);
  const [renamed, setRenamed] = useState(null);
  const [box, setBox] = useState(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(null);
  // F16 · A — every file in flight (when it started, how far it is); the line speaks for the largest one
  const inflight = useRef(new Map());
  const noteProgress = useCallback((p, f) => {
    const now = Date.now();
    const m = inflight.current;
    const e = m.get(f) ?? { started: now, progress: 0 };
    e.progress = p;
    m.set(f, e);
    let big = null;
    for (const [file, v] of m)
      if (!big || (file?.size ?? 0) > (big.file?.size ?? 0)) big = { file, v };
    setProgress({
      progress: big.v.progress,
      name: big.file?.name,
      bytes: big.file?.size,
      elapsedMs: now - big.v.started,
    });
  }, []);
  const [err, setErr] = useState('');
  const [dropping, setDropping] = useState(false);
  const [asking, setAsking] = useState(() => !readOnly && takeGenerateRequest());
  // p8-import-link (12 · ia-edges F) — Add from a link…: the field's draft (null = closed) and the link in flight
  const [linking, setLinking] = useState(() => (!readOnly && takeAddLinkRequest() ? '' : null));
  const [fetching, setFetching] = useState(null);
  // S8.20 — the describe sheet (⌘K "Search in pictures" asked before the tab was there opens it on mount)
  const [describeAsk, setDescribeAsk] = useState(() => takeDescribeRequest());
  const describe = useDescribe({ fetchImpl, query });
  const alive = useRef(true);
  const rootRef = useRef(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const upload = async (run) => {
    setBusy(true);
    setErr('');
    let results = [];
    try {
      results = await run();
      const failed = results.filter((r) => !('path' in r)).length;
      if (failed) setErr(`${failed} of ${results.length} uploads failed`);
      if (results.length) await reload();
      // S8.22b — the one line per arrival (a second copy, a flat picture from a .psd, a cleaned logo, offline)
      toastArrivals(
        toast,
        results.map((r) => ({ name: r.name, result: r })),
        { offline: isOffline?.() === true }
      );
    } catch (e) {
      setErr(e?.message || 'Could not add files.');
    }
    inflight.current.clear();
    setProgress(null);
    setBusy(false);
    return results;
  };
  const pickFiles = () =>
    isNativeApp() ? addFilesNative(noteProgress) : addFilesBrowser(noteProgress);
  const add = () => upload(pickFiles);
  // p8-import-link — the server fetches the link (https, public addresses only, capped, typed by its bytes) and lands
  // it in Assets; the line says "Preparing <name>" meanwhile, then "Saved a copy from the link" or why it did not
  const addLink = async (raw) => {
    const url = String(raw ?? '').trim();
    setLinking(null);
    if (!url) return;
    const named = linkName(url);
    setFetching(named.name);
    setBusy(true);
    setErr('');
    try {
      const r = await importFromLink(url, { fetchImpl });
      if ('path' in r) await reload();
      const note = toastArrivals(
        toast,
        [{ name: r.name || named.name, host: r.host || named.host, fromLink: true, result: r }],
        { offline: isOffline?.() === true }
      );
      if (!note && !('path' in r))
        setErr('That link couldn’t be brought in, so nothing was added.');
    } finally {
      setFetching(null);
      setBusy(false);
    }
  };
  // 12 · ia-placed — "Placed 6 photos in Fotky ze zápasu. They're in Assets too." with Undo, the same pill a drop says
  const announcePlaced = useCallback(
    (count) => {
      if (!toast || !alive.current) return;
      toast(placedWords(count, placeLabel || ''), true, {
        label: 'Undo',
        onClick: () => menuRunner.run('edit.undo'),
      });
    },
    [toast, placeLabel]
  );
  // 12 · ia-placed — what a place made is selected as one group ("6 photos" on its box), so it can be moved or asked about
  // at once; the write lands and the canvas re-renders first, then the first replaces the selection and the rest join it
  const selectPlaced = useCallback(
    (created) => {
      if (!postToActiveCanvas || !Array.isArray(created) || created.length === 0) return;
      for (const ms of [300, 900])
        setTimeout(() => {
          created.forEach((c, i) =>
            postToActiveCanvas({
              dgn: 'select-by-id',
              id: c.element,
              artboardId: c.artboard,
              ...(i > 0 ? { add: true } : {}),
            })
          );
        }, ms);
    },
    [postToActiveCanvas]
  );
  // S8.14 — Image (I) shows this tab; "From this Mac…" there does what a drop on the artboard does: the photos chosen are
  // imported AND placed on the selected artboard (empty frames in order, else a tidy grid, else loose), in one write.
  // With no artboard selected it is the plain import it always was.
  const addAndPlace = async () => {
    const results = await upload(pickFiles);
    const paths = results.filter((r) => 'path' in r && IMAGE_PATH.test(r.path)).map((r) => r.path);
    if (readOnly || !placeTarget || paths.length === 0) return;
    const r = await placeAsset(
      { assets: paths.slice(0, MAX_PLACE), target: placeTarget, mode: 'auto' },
      { record: onRecord }
    );
    if (!r.ok && alive.current) setErr(r.message);
    else {
      announcePlaced(Math.min(paths.length, MAX_PLACE));
      selectPlaced(r.created);
    }
  };

  const byPath = useMemo(() => new Map((assets || []).map((a) => [a.path, a])), [assets]);
  // Not used needs the index's verdicts; the old listing has none, so the chip is not drawn there
  const hasUsage = useMemo(() => (assets || []).some((a) => a.usedIn != null), [assets]);
  const tidy = useMemo(() => tidyModel(assets || [], history), [assets, history]);
  const pool = notUsedOnly && hasUsage ? tidy.list : assets || [];
  const shown = useMemo(
    () => filterKind(filterAssets(pool, query), kindFilter),
    [pool, query, kindFilter]
  );
  // S8.14 — Just added on top; not in the Not used view, which lists what to tidy (its own order)
  const searching = query.trim().length > 0;
  const groups = useMemo(
    () =>
      searching
        ? // 12 · ia-assets-find — a search names HOW a picture matched, not its kind: "In the name or tags", then "Seen in the picture"
          shown.length
          ? [{ kind: 'found', title: 'In the name or tags', items: shown }]
          : []
        : groupAssets(shown, {
            justAdded: !(notUsedOnly && hasUsage),
            generated: notUsedOnly && hasUsage ? [] : generated.groups,
          }),
    [shown, searching, notUsedOnly, hasUsage, generated.groups]
  );
  // S8.20 — "Seen in the picture": what a word was found in ONLY by what AI saw (never a picture already named above)
  const seen = useMemo(() => {
    // not in the Not used view, which lists what to tidy by name
    if (!query.trim() || !describe.hits.length || (notUsedOnly && hasUsage)) return [];
    const named = new Set(shown.map((a) => a.path));
    return describe.hits
      .filter((h) => byPath.has(h.rel) && !named.has(h.rel))
      .map((h) => ({ asset: byPath.get(h.rel), hit: h }));
  }, [query, describe.hits, shown, byPath, notUsedOnly, hasUsage]);
  useAssetAnswers(); // the bars on tiles follow what the studio last said about each open canvas
  const url = (p) => `/${designRel}/${p}`;
  // 2.0.4 (#191) — a double-click (or Space on the picked tile, `assets.spotlight`) opens the tile large. ← → walk the tiles
  // the tab draws now: the wide Browse view's order when it is open, else the groups as the narrow tab shows them.
  const openSpotlight = (path) => {
    if (!byPath.has(path)) return;
    setMenu(null);
    const order =
      browse && assets
        ? browseOrder(assets, browse)
        : narrowOrder(groups, seen, { uncapped: notUsedOnly && hasUsage });
    setSpot({ path, order: order.includes(path) ? order : [path] });
  };
  const renderTile = (a, o = undefined) => (
    <AssetTile
      key={a.path}
      asset={a}
      match={o?.match}
      url={url(a.path)}
      picked={picked === a.path}
      canDrag={!readOnly}
      onPick={setPicked}
      onMenu={openMenu}
      onOpen={openSpotlight}
      uploading={assetUploadOf(a.path)}
    />
  );

  // ↵ / the menu's Place: the picked picture onto the selected artboard (or frame). One edit-op, one undo step.
  const place = useCallback(
    async (path) => {
      if (readOnly) return;
      const asset = byPath.get(path);
      if (!asset || asset.kind !== 'image') return;
      if (!placeTarget) {
        setErr(SELECT_ARTBOARD_LINE);
        return;
      }
      setErr('');
      const tile = Array.from(rootRef.current?.querySelectorAll?.('[data-asset]') ?? []).find(
        (el) => el.dataset.asset === path
      );
      const img = tile?.querySelector?.('img');
      const natural =
        img?.naturalWidth > 0 && img?.naturalHeight > 0
          ? { w: img.naturalWidth, h: img.naturalHeight }
          : undefined;
      const r = await placeAsset(
        { asset: path, target: placeTarget, natural, name: byPath.get(path)?.name },
        { record: onRecord }
      );
      if (!r.ok && alive.current) setErr(r.message);
      else announcePlaced(1);
    },
    [readOnly, byPath, placeTarget, onRecord, announcePlaced]
  );
  const showDetails = useCallback(
    (path) => {
      const asset = byPath.get(path);
      if (asset) setDetails(path);
    },
    [byPath]
  );

  // ── S8.13: the wide Browse view ────────────────────────────────────────────────────────────────────────────────
  const openBrowse = (kind) => {
    setMenu(null);
    setDetails(null);
    setBrowse({ kind, query: '', sort: 'newest', size: 'large', ...NOTHING_PICKED });
  };
  const patchBrowse = (patch) => setBrowse((b) => (b ? { ...b, ...patch } : b));
  const onBrowsePick = (ids, path, e, isMenu) =>
    setBrowse((b) => {
      if (!b) return b;
      if (isMenu && b.selected.has(path)) return b; // a right-click inside the picked ones keeps them
      return {
        ...b,
        ...pickTile(
          ids,
          b,
          path,
          isMenu ? {} : { shift: !!e?.shiftKey, meta: !!(e?.metaKey || e?.ctrlKey) }
        ),
      };
    });
  // the picked pictures in the order the view draws them — reading order, which is the order ↵ fills the frames
  const browsePicked = (b = browse) =>
    b && assets ? browseOrder(assets, b).filter((id) => b.selected.has(id)) : [];

  // the view sits over the canvas beside the panel: its box comes from the panel's own
  useEffect(() => {
    if (!browse) {
      setBox(null);
      return undefined;
    }
    const measure = () => {
      // 12 · ia-assets-browse — the wide view IS the panel widened: it takes the island's box (tabs row included), so it
      // stops where the island stops (above the bottom row) and not at the window foot
      const island = rootRef.current?.closest?.('.sh-dockslot-inner');
      const r = (island ?? rootRef.current)?.getBoundingClientRect?.();
      if (!r || !r.width) return;
      const width = Math.max(r.width, Math.min(820, window.innerWidth - 48));
      const fromRight = r.left > window.innerWidth / 2;
      setBox({
        left: fromRight ? Math.max(8, r.right - width) : r.left,
        top: r.top,
        height: r.height,
        width: Math.min(width, window.innerWidth - 16),
      });
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [!!browse]);

  // ↵ with several pictures picked: the frames of the target fill in reading order (image.place, fill-in-order)
  const placeMany = useCallback(
    async (paths) => {
      if (readOnly) return;
      const list = paths.filter((p) => byPath.get(p)?.kind === 'image');
      if (list.length === 0) return;
      if (list.length === 1) return place(list[0]);
      if (!placeTarget) {
        setErr(SELECT_ARTBOARD_LINE);
        return;
      }
      if (list.length > MAX_PLACE) {
        setErr(`Place up to ${MAX_PLACE} at a time.`);
        return;
      }
      setErr('');
      const r = await placeAsset(
        { assets: list, target: placeTarget, mode: 'fill-in-order' },
        { record: onRecord }
      );
      if (!r.ok && alive.current) setErr(r.message);
      else {
        announcePlaced(list.length);
        selectPlaced(r.created);
      }
    },
    [readOnly, byPath, place, placeTarget, onRecord, announcePlaced, selectPlaced]
  );

  // ── S8.13: Move to the trash — one request, the studio decides; Undo puts the bundles back ──────────────────────
  const trashPaths = useCallback(
    async (paths) => {
      if (readOnly || paths.length === 0) return;
      setErr('');
      setTrashed(null);
      const r = await moveAssetsToTrash(paths, fetchImpl ? { fetchImpl } : {});
      if (!alive.current) return;
      if (r.moved.length) {
        const gone = new Set(r.moved.map((m) => m.rel));
        setTrashed({ moved: r.moved, message: r.message });
        setPicked((p) => (p && gone.has(p) ? null : p));
        setBrowse((b) =>
          b ? { ...b, selected: new Set([...b.selected].filter((x) => !gone.has(x))) } : b
        );
        setDetails((d) => (d && gone.has(d) ? null : d));
      } else setErr(r.message);
      await reload();
    },
    [readOnly, fetchImpl, reload]
  );
  const undoTrash = async () => {
    const t = trashed;
    if (!t) return;
    setTrashed(null);
    const r = await undoAssetTrash(t.moved, fetchImpl ? { fetchImpl } : {});
    if (!alive.current) return;
    if (!r.ok) setErr(r.message);
    await reload();
  };
  // ── P8 round 7: Rename… — one request; the studio refuses a picture a canvas uses, so no artboard loses its picture ──
  const renameTo = useCallback(
    async (rel, name, { undo = false } = {}) => {
      if (readOnly) return;
      setErr('');
      const r = await renameAssetRequest(rel, name, fetchImpl ? { fetchImpl } : {});
      if (!alive.current) return;
      setRenaming(null);
      if (r.keep) return;
      if (!r.ok) {
        setErr(r.message);
        return;
      }
      setTrashed(null);
      setRenamed(
        undo
          ? { from: null, to: r.to, message: ASSET_RENAME_WORDS.back(r.to.split('/').pop()) }
          : { from: rel, to: r.to, message: r.message }
      );
      setPicked((p) => (p === rel ? r.to : p));
      setDetails((d) => (d === rel ? r.to : d));
      await reload();
    },
    [readOnly, fetchImpl, reload]
  );
  const startRename = useCallback(
    (path) => {
      if (readOnly || !path) return;
      setRenamed(null);
      setRenaming({ rel: path, draft: renameDraftOf(path) });
    },
    [readOnly]
  );
  // the tile menu's / the registry's Move to trash: the picked tile, or the picked ones when the tile is among them
  const trashSelection = useCallback(
    (path) => {
      if (browse && (!path || browse.selected.has(path))) {
        const list = browsePicked();
        if (list.length) return void trashPaths(list);
      }
      const one = path || picked;
      if (one) void trashPaths([one]);
    },
    [browse, picked, trashPaths, assets]
  );

  // The registry reaches the tab through the bus: the same functions the tile menu runs.
  const live = useRef({});
  live.current = {
    sourceDs,
    describe,
    picked,
    browse,
    browsePicked,
    place,
    placeMany,
    showDetails,
    openSpotlight,
    trashSelection,
    startRename,
    readOnly,
  };
  useEffect(
    () =>
      bindAssetsPanel({
        place: () => {
          const l = live.current;
          if (l.sourceDs) void dsApi.current?.place();
          else if (l.browse) {
            const list = l.browsePicked();
            if (list.length) void l.placeMany(list);
          } else if (l.picked) void l.place(l.picked);
        },
        details: () => {
          const l = live.current;
          if (l.browse) {
            const one = l.browsePicked()[0];
            if (!one) return;
            setBrowse(null);
            l.showDetails(one);
          } else if (l.picked) l.showDetails(l.picked);
        },
        // 2.0.4 (#191) — Space on the picked tile: the same window a double-click opens
        spotlight: () => {
          const l = live.current;
          if (l.sourceDs) dsApi.current?.spotlight();
          else {
            const one = l.browse ? l.browsePicked()[0] : l.picked;
            if (one) l.openSpotlight(one);
          }
        },
        rename: () => {
          const l = live.current;
          const one = l.browse ? l.browsePicked()[0] : l.picked;
          if (one) l.startRename(one);
        },
        trash: () => {
          const l = live.current;
          if (l.browse ? l.browse.selected.size > 0 : l.picked) l.trashSelection();
        },
        generate: () => {
          if (!live.current.readOnly) setAsking(true);
        },
        addLink: () => {
          if (!live.current.readOnly) setLinking((v) => v ?? '');
        },
        // S8.20 — ⌘K "Search in pictures": off → the sheet (never a silent yes); on → off at once
        describe: () => {
          const d = live.current.describe;
          if (d.status?.consent?.on) void d.consent(false);
          else setDescribeAsk(true);
        },
        describeStop: () => {
          const d = live.current.describe;
          if (d.status?.consent?.on) void d.stop(d.status.paused !== 'stopped');
        },
        tileSelected: () => {
          const l = live.current;
          if (l.sourceDs) return !!dsApi.current?.tileSelected();
          const has = l.browse ? l.browse.selected.size > 0 : !!l.picked;
          return has && !!rootRef.current?.contains(document.activeElement);
        },
      }),
    []
  );

  const openMenu = (e, asset) => {
    e.preventDefault();
    e.stopPropagation();
    const r = e.currentTarget.getBoundingClientRect();
    const at = {
      left: e.clientX || r.left,
      top: e.clientY || r.top,
      bottom: e.clientY || r.bottom,
    };
    setMenu({ anchor: at, asset });
  };
  const closeMenu = useCallback(() => setMenu(null), []);
  const menuCount =
    menu && browse && browse.selected.has(menu.asset.path) ? browse.selected.size : 1;
  const menuItems = menu
    ? tileMenuItems(menu.asset, { readOnly, placeLabel, count: menuCount })
    : [];
  // the tile menu's rows and the spotlight's: one function (`single`: the spotlight acts on the one picture it shows)
  const runTileAction = (id, path, { single = false } = {}) => {
    if (id === 'place') {
      if (!single && browse && browse.selected.has(path) && browse.selected.size > 1)
        void placeMany(browsePicked());
      else void place(path);
    } else if (id === 'spotlight') {
      openSpotlight(path);
    } else if (id === 'details') {
      setBrowse(null);
      showDetails(path);
    } else if (id === 'copy') {
      void copyAssetImage(url(path)).then((ok) => {
        if (!ok && alive.current) setErr(COPY_FAILED_LINE);
      });
    } else if (id === 'rename') startRename(path);
    else if (id === 'trash') trashSelection(path);
  };
  const onMenuSelect = (id) => {
    const path = menu?.asset.path;
    setMenu(null);
    if (path) runTileAction(id, path);
  };

  // ── 2.0.4 (#191): the spotlight ────────────────────────────────────────────────────────────────────────────────
  const spotItems = spot ? spot.order.map((p) => byPath.get(p)).filter(Boolean) : [];
  const spotIndex = spot ? spotItems.findIndex((a) => a.path === spot.path) : -1;
  // the tile the window was showing takes focus back (esc, the button and a click outside all end here)
  const focusTile = (path) => {
    const tile = Array.from(document.querySelectorAll('[data-testid="assets-tile"]')).find(
      (el) => el.dataset.asset === path && el.getClientRects().length > 0
    );
    tile?.focus?.({ preventScroll: true });
  };
  const closeSpotlight = () => {
    const path = spot?.path;
    if (path) focusTile(path);
    setSpot(null);
  };
  // stepping moves the pick with it, so what ↵ places and ⌘I opens is the picture you were looking at
  const stepSpotlight = (i) => {
    const a = spotItems[i];
    if (!a) return;
    setSpot((cur) => (cur ? { ...cur, path: a.path } : cur));
    if (browse) patchBrowse({ ...pickTile(spot.order, browse, a.path, {}) });
    else setPicked(a.path);
  };
  const spotRows =
    spotIndex >= 0
      ? spotlightRows(
          tileMenuItems(spotItems[spotIndex], { readOnly, placeLabel, count: 1 }).filter(
            (r) => r.id !== 'spotlight'
          )
        )
      : [];
  const runSpotRow = (id) => {
    const path = spotItems[spotIndex]?.path;
    setSpot(null);
    if (path) runTileAction(id, path, { single: true });
  };

  const detailed = details ? byPath.get(details) : null;
  // Not used, narrowed by the search: the numbers on the foot are what is listed, so "Move N" moves what is shown
  const tidyShown = useMemo(
    () => ({
      ...tidy,
      list: shown,
      count: shown.length,
      bytes: shown.reduce((n, a) => n + (Number(a.size) || 0), 0),
    }),
    [tidy, shown]
  );
  // the line under the head: an error, or what was moved with its Undo
  const note = renaming ? (
    <div className="lp-note lp-rename" data-testid="assets-rename">
      <input
        // biome-ignore lint/a11y/noAutofocus: the field opens from the menu row the person just chose
        autoFocus
        className="lp-rename-in"
        data-testid="assets-rename-input"
        aria-label={ASSET_RENAME_WORDS.field(renaming.rel.split('/').pop())}
        value={renaming.draft}
        maxLength={120}
        onChange={(e) => setRenaming({ ...renaming, draft: e.target.value })}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            setRenaming(null);
          } else if (e.key === 'Enter') {
            // ↵ renames (and never reaches the panel's ↵ = Place)
            e.preventDefault();
            e.stopPropagation();
            void renameTo(renaming.rel, renaming.draft);
          }
        }}
        onBlur={() => setRenaming(null)}
      />
      <span className="lp-rename-ext">{`.${renaming.rel.split('.').pop()}`}</span>
    </div>
  ) : err ? (
    <p className="lp-note lp-note--err" role="alert">
      {err}
    </p>
  ) : renamed ? (
    <p className="lp-note lp-note--undo" role="status" data-testid="assets-renamed">
      <span>{renamed.message}</span>
      {renamed.from ? (
        <button
          type="button"
          className="lp-undo"
          data-testid="assets-renamed-undo"
          onClick={() => {
            const r = renamed;
            setRenamed(null);
            void renameTo(r.to, renameDraftOf(r.from), { undo: true });
          }}
        >
          Undo
        </button>
      ) : null}
    </p>
  ) : trashed ? (
    <p className="lp-note lp-note--undo" role="status" data-testid="assets-trashed">
      <span>{trashed.message}</span>
      <button
        type="button"
        className="lp-undo"
        data-testid="assets-trashed-undo"
        onClick={undoTrash}
      >
        Undo
      </button>
    </p>
  ) : null;
  // esc clears the picked ones, then goes back; ⌘A picks every picture drawn
  const onBrowseKey = (e) => {
    if (!browse || e.defaultPrevented) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (browse.selected.size) patchBrowse({ ...NOTHING_PICKED });
      else setBrowse(null);
    } else if (
      (e.metaKey || e.ctrlKey) &&
      e.key.toLowerCase() === 'a' &&
      e.target.tagName !== 'INPUT'
    ) {
      e.preventDefault();
      patchBrowse(pickAll(assets ? browseOrder(assets, browse) : []));
    }
  };
  const env = getPaletteEnv();
  const canAsk = !readOnly && env.canAskAI?.() === true;
  // S8.20 — describing is the person's own (a viewer too): "AI connected" is the shell's, not the role's
  const aiOn = env.canAskAI?.() === true;
  const offer = offerOf(describe.status, aiOn);
  // 05 · es-search-more, verbatim from the S11 copy table
  const noHitsWords = copy('es-search-more.assets-search-none', {
    q: query,
    project: env.projectName || 'this project',
    count: assets?.length ?? 0,
  });
  const answerDescribe = (on) => {
    setDescribeAsk(false);
    void describe.consent(on);
  };
  const emptyWords = copy('es-panels-make.assets-none');

  const onDrop = (e) => {
    if (!readOnly && hasLink(e)) {
      e.preventDefault();
      setDropping(false);
      // F1 — a drag can come from a canvas (it sets text/uri-list itself): a dropped link only FILLS the field,
      // with its site shown in full, and comes in on the person's ↵ — never on the drop
      const url = droppedLink(e);
      if (url) setLinking(url);
      return;
    }
    if (readOnly || !hasFiles(e)) return;
    e.preventDefault();
    setDropping(false);
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length)
      void upload(() => Promise.all(files.map((f) => uploadNamed(f, noteProgress))));
  };

  // 2.0.2 — "Library": this project, or a design system's own (only when the project has one)
  const sourceSwitch =
    sources.length > 1 ? (
      <div className="lp-source-row">
        <label className="lp-source">
          <span className="lp-source-l">Library</span>
          <select
            data-testid="assets-source"
            aria-label="Library"
            value={sourceDs ? source : PROJECT_SOURCE}
            onChange={(e) => {
              setSource(e.target.value);
              setPicked(null);
              setBrowse(null);
              setDetails(null);
              setMenu(null);
            }}
          >
            {sources.map((x) => (
              <option key={x.id} value={x.id}>
                {x.ds ? `${x.label} · design system` : x.label}
              </option>
            ))}
          </select>
        </label>
      </div>
    ) : null;
  if (sourceDs)
    return (
      <div className="lp-assets" data-testid="assets-panel" data-source="ds">
        {sourceSwitch}
        <DsLibraryView
          key={sourceDs}
          ds={sourceDs}
          designRel={designRel}
          readOnly={readOnly}
          placeTarget={placeTarget}
          placeLabel={placeLabel}
          onRecord={onRecord}
          toast={toast}
          apiRef={dsApi}
          fetchImpl={fetchImpl}
        />
      </div>
    );

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a file drop target is a pointer door; the Upload button is the keyboard path
    <div
      ref={rootRef}
      className="lp-assets"
      data-testid="assets-panel"
      data-dropping={dropping ? 'true' : undefined}
      onDragOver={(e) => {
        if (readOnly || !(hasFiles(e) || hasLink(e))) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        setDropping(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setDropping(false);
      }}
      onDrop={onDrop}
    >
      {detailed ? null : sourceSwitch}
      {detailed ? null : (
        <div className="lp-head-row">
          <label className="lp-find">
            <StIcon name="search" size={14} />
            <input
              type="search"
              data-testid="assets-search"
              placeholder="Search assets"
              aria-label="Search assets"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
        </div>
      )}
      {detailed ? null : (
        // 12 · ia-ap-bar: the kind filter, Not used, and at the right end Generate (the spark's colour) and Add files…
        <div className="lp-chips" data-testid="assets-bar">
          <KindsChip value={kindFilter} onChange={setKindFilter} />
          {hasUsage ? (
            <button
              type="button"
              className="chip lp-chip"
              data-testid="assets-chip-notused"
              aria-pressed={notUsedOnly}
              onClick={() => setNotUsedOnly((v) => !v)}
            >
              {notUsedOnly ? <StIcon name="check" size={11} /> : null}
              Not used
            </button>
          ) : null}
          {readOnly ? null : (
            <span className="lp-bar-icons">
              <button
                type="button"
                className="sh-iconbtn lp-add lp-gen"
                data-testid="assets-generate"
                aria-label="Generate an image"
                data-tip="Generate an image"
                aria-pressed={asking}
                onClick={() => setAsking((v) => !v)}
              >
                <StIcon name="sparkle" size={13} />
              </button>
              <button
                type="button"
                className="sh-iconbtn lp-add"
                data-testid="assets-add-link"
                aria-label="Add from a link…"
                data-tip="Add from a link…"
                aria-pressed={linking !== null}
                disabled={busy}
                onClick={() => {
                  // the registry action (it opens this tab's field); with no runner bound, the field opens here
                  if (linking !== null) setLinking(null);
                  else if (!menuRunner.run('assets.add-link')) setLinking('');
                }}
              >
                <StIcon name="link" size={13} />
              </button>
              <button
                type="button"
                className="sh-iconbtn lp-add"
                data-testid="assets-add"
                aria-label="Add files…"
                data-tip="Add files…"
                disabled={busy}
                onClick={add}
              >
                <StIcon name="plus" size={14} />
              </button>
            </span>
          )}
        </div>
      )}
      {busy ? (
        <p
          className="lp-note"
          role="status"
          data-testid={fetching ? 'assets-link-preparing' : undefined}
        >
          {fetching ? ARRIVAL_LINES.preparing(fetching) : addingLine(progress)}
        </p>
      ) : null}
      {linking !== null && !readOnly ? (
        // 12 · ia-edges F — "A link instead of a file": paste it, ↵ brings a copy in, Esc closes
        <div className="lp-note lp-rename" data-testid="assets-link">
          <input
            // biome-ignore lint/a11y/noAutofocus: the field opens from the button the person just pressed
            autoFocus
            className="lp-rename-in"
            data-testid="assets-link-input"
            type="url"
            inputMode="url"
            placeholder="https://…"
            aria-label="Link to a picture, video or sound"
            value={linking}
            maxLength={2048}
            onChange={(e) => setLinking(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                setLinking(null);
              } else if (e.key === 'Enter') {
                // ↵ brings it in (and never reaches the panel's ↵ = Place)
                e.preventDefault();
                e.stopPropagation();
                void addLink(linking);
              }
            }}
            onBlur={() => {
              if (!linking.trim()) setLinking(null);
            }}
          />
          {linkName(linking).host ? (
            // F1 — the whole site, as the browser reads it (punycode for a look-alike name), before ↵
            <span className="lp-rename-ext" data-testid="assets-link-host">
              {`From ${linkName(linking).host}`}
            </span>
          ) : null}
        </div>
      ) : null}
      {note}
      {asking && !readOnly ? (
        <GenerateAsk
          target={placeTarget}
          where={placeLabel}
          onClose={() => setAsking(false)}
          onRecord={onRecord}
          fetchImpl={fetchImpl}
          onSelect={(c) => {
            // the write lands, the canvas re-renders, then the new picture can be selected
            for (const ms of [300, 900])
              setTimeout(
                () =>
                  postToActiveCanvas?.({
                    dgn: 'select-by-id',
                    id: c.element,
                    artboardId: c.artboard,
                  }),
                ms
              );
          }}
          onDone={(line) => {
            void reload();
            toast?.(line, true, { label: 'Undo', onClick: () => menuRunner.run('edit.undo') });
          }}
          onOther={() => menuRunner.run('ai.generate')}
          // ia-edges H — Connect on "Connect a Google key?" is the one key flow: Settings › Connections
          onConnectKey={() => menuRunner.run('settings.open', { tab: 'connections' })}
        />
      ) : null}
      {detailed ? (
        <AssetDetails
          asset={detailed}
          url={url(detailed.path)}
          placeLabel={placeLabel}
          canPlace={!readOnly}
          onPlace={(p) => void place(p)}
          onBack={() => setDetails(null)}
          onMore={
            readOnly
              ? undefined
              : (e, asset) => {
                  const r = e.currentTarget.getBoundingClientRect();
                  setMenu({ anchor: { left: r.left, top: r.top, bottom: r.bottom }, asset });
                }
          }
          onOpenBoard={(canvas, boardId) => onOpenCanvas?.(`${designRel}/${canvas}`, boardId)}
          fetchImpl={fetchImpl}
        />
      ) : null}
      {notUsedOnly && hasUsage ? <NotCountedNote model={tidy} /> : null}
      <div className="lp-assets-list" hidden={!!browse || !!detailed}>
        {assets == null ? (
          <p className="lp-empty-b">Loading…</p>
        ) : assets.length === 0 ? (
          <Empty
            spot="image"
            spotW={168}
            copyId="es-panels-make.assets-none"
            testid="assets-empty"
            className="es-e--inpanel"
            actions={
              canAsk ? (
                <AskButton onClick={() => env.askAI?.(emptyWords.action)}>
                  {emptyWords.action}
                </AskButton>
              ) : null
            }
          />
        ) : notUsedOnly && hasUsage && shown.length === 0 && !query ? (
          <div className="lp-empty" data-testid="assets-tidy-empty">
            <p className="lp-empty-t">
              {tidy.checking ? 'Checking older versions…' : 'Nothing to tidy.'}
            </p>
            {tidy.checking ? null : (
              <p className="lp-empty-b">
                Every picture is on a canvas, or an older version still needs it.
              </p>
            )}
          </div>
        ) : shown.length === 0 && seen.length === 0 ? (
          <div className="lp-empty" data-testid="assets-nohits">
            <p className="lp-empty-t">Nothing called “{query}”.</p>
            <p className="lp-empty-b">Try another word — search reads names and tags.</p>
            {offer === 'turn-on' ? (
              // 05 · es-search-more: the one next step is the opt-in, on the person's own account
              <>
                <AskButton onClick={() => setDescribeAsk(true)}>{noHitsWords.action}</AskButton>
                <p className="lp-empty-b lp-empty-fine" data-testid="assets-nohits-describe">
                  {noHitsWords.fine}
                </p>
              </>
            ) : null}
          </div>
        ) : (
          [
            ...(seen.length
              ? [
                  <section key="seen" aria-label="Seen in the picture">
                    <p className="lp-group">
                      <span className="lp-group-s" data-testid="assets-group-seen">
                        <span>Seen in the picture</span>
                        <span className="lp-count">{seen.length}</span>
                      </span>
                    </p>
                    <div className="lp-grid">
                      {seen.map(({ asset, hit }) => (
                        <div key={asset.path} className="lp-seen">
                          {renderTile(asset)}
                          <SeenLine hit={hit} />
                        </div>
                      ))}
                    </div>
                  </section>,
                ]
              : []),
            ...groups.map((g) => (
              <section key={g.kind} aria-label={g.title}>
                <p className="lp-group">
                  {g.kind === 'added' || g.kind === 'generated' || g.kind === 'found' ? (
                    <span className="lp-group-s" data-testid={`assets-group-${g.kind}`}>
                      <span>{g.title}</span>
                      <span className="lp-count">{g.items.length}</span>
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="lp-group-b"
                      data-testid={`assets-group-${g.kind}`}
                      aria-label={`${g.title}, ${g.items.length}. Browse`}
                      onClick={() => openBrowse(g.kind)}
                    >
                      <span>{g.title}</span>
                      <span className="lp-count">
                        {g.items.length}
                        <StIcon name="submenu" size={11} />
                      </span>
                    </button>
                  )}
                </p>
                {g.runs ? (
                  // one block per generation run: what was asked for, then its takes in the order they were made
                  g.runs.map((r) => (
                    <div
                      key={r.group}
                      className="lp-run"
                      data-testid="assets-gen-run"
                      data-group={r.group}
                    >
                      <p className="lp-run-t" title={r.prompt}>
                        <span className="lp-run-p">{runTitle(r)}</span>
                        <span className="lp-run-m">{runMeta(r)}</span>
                      </p>
                      <div className="lp-grid">{r.items.map(renderTile)}</div>
                    </div>
                  ))
                ) : g.kind === 'found' ? (
                  // the matches are two across, each tile footed with the name that matched
                  <div className="lp-grid lp-grid--2">
                    {g.items.map((a) => renderTile(a, { match: a.name }))}
                  </div>
                ) : (
                  <div className="lp-grid">
                    {groupShown(g, { uncapped: notUsedOnly && hasUsage }).map(renderTile)}
                  </div>
                )}
              </section>
            )),
            ...(query && offer
              ? [
                  <DescribeOffer
                    key="offer"
                    kind={offer}
                    onTurnOn={() => setDescribeAsk(true)}
                    onConnect={() => menuRunner.run('ai.connect')}
                  />,
                ]
              : []),
          ]
        )}
        {readOnly ? null : (
          // S3.15 (04 md-edit-image): the row under the photos — the same picker and upload as "Add files…"
          <button
            type="button"
            className="lp-mac"
            data-testid="assets-from-mac"
            disabled={busy}
            onClick={addAndPlace}
          >
            <StIcon name="folder" size={14} />
            <span>From this Mac…</span>
          </button>
        )}
      </div>
      {notUsedOnly && hasUsage ? (
        <TidyFoot
          model={tidyShown}
          canTrash={!readOnly}
          busy={false}
          onAsk={() =>
            setConfirm({ paths: tidyShown.list.map((a) => a.path), bytes: tidyShown.bytes })
          }
        />
      ) : query && assets ? (
        <p className="lp-foot" data-testid="assets-search-foot">
          {searchFootWords({
            count: assets.length,
            results: shown.length + seen.length,
            status: describe.status,
            canAsk: aiOn,
          })}
        </p>
      ) : progressWords(describe.status) ? (
        <DescribeProgress
          status={describe.status}
          onStop={(stopped) => void describe.stop(stopped)}
        />
      ) : libraryFootWords(assets) ? (
        // 12 · ia-assets-panel — the whole library's count and weight, always under the list
        <p className="lp-foot" data-testid="assets-foot">
          {libraryFootWords(assets)}
        </p>
      ) : null}
      {describeAsk ? (
        <DescribeSheet
          project={env.projectName}
          count={describe.status?.total ?? 0}
          onCancel={() => answerDescribe(false)}
          onConfirm={() => answerDescribe(true)}
        />
      ) : null}
      {browse && assets ? (
        <BrowseView
          view={browse}
          assets={assets}
          url={url}
          readOnly={readOnly}
          placeLabel={placeLabel}
          canPlace={!!placeTarget}
          box={box}
          note={note}
          onChange={patchBrowse}
          onPick={onBrowsePick}
          onMenu={openMenu}
          onOpen={openSpotlight}
          onBack={() => setBrowse(null)}
          onClear={() => patchBrowse({ ...NOTHING_PICKED })}
          onPlace={(paths) => void placeMany(paths)}
          onKeyDown={onBrowseKey}
        />
      ) : null}
      {confirm ? (
        <ConfirmTrash
          count={confirm.paths.length}
          bytes={confirm.bytes}
          onCancel={() => setConfirm(null)}
          onConfirm={() => {
            const paths = confirm.paths;
            setConfirm(null);
            void trashPaths(paths);
          }}
        />
      ) : null}
      <AssetTileMenu state={menu} items={menuItems} onSelect={onMenuSelect} onClose={closeMenu} />
      {spot && spotIndex >= 0 ? (
        <AssetSpotlight
          items={spotItems}
          index={spotIndex}
          urlOf={url}
          rows={spotRows}
          onIndex={stepSpotlight}
          onClose={closeSpotlight}
          onRow={runSpotRow}
        />
      ) : null}
    </div>
  );
}
