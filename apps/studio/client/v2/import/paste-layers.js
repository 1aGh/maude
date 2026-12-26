// client/v2/import/paste-layers.js — ⌘C in Figma, ⌘V in Maude: the copied frames, as layers, on a canvas of their own.
//
// The canvas hands over Figma's scene (`figma-layers`, base64); the studio reads it like a `.fig` file
// (`POST /_api/figma/import-file`, offline) and the new canvas opens. It lands on a new canvas, not in the open one:
// it is somebody's file, with its own banner and badge, and a frame copies from there like any artboard.

import { notify } from '../../../notifications.tsx';
import { getPaletteEnv } from '../search/search-env.js';
import { sendFigFile } from './fig-file.js';
import { figmaFailureWords } from './figma-model.js';

const NOTICE = 'figma-layers';

/** base64 (either alphabet) → bytes, or null. */
export function sceneBytes(scene) {
  try {
    const bin = atob(String(scene).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/** The folder of the open canvas, for the new one to sit beside it. */
const folderOf = (path, designRel) => {
  const rel = path.startsWith(`${designRel}/`) ? path.slice(designRel.length + 1) : path;
  const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
  return /^(?:system|assets|_)/.test(dir) ? '' : dir;
};

export async function pasteFigmaLayers({ scene, name }, activePath, deps = {}) {
  const { send = sendFigFile, say = notify, env = getPaletteEnv() } = deps;
  const bytes = sceneBytes(scene);
  if (!bytes) return;
  const designRel = env.designRel || '.design';
  say({ id: NOTICE, title: 'Bringing the copy from Figma in…', kind: 'info', duration: Infinity });
  const r = await send(bytes, {
    name: name || 'From Figma',
    folder: folderOf(activePath, designRel),
  });
  if (!r.ok) {
    say({ id: NOTICE, title: figmaFailureWords(r.json?.reason), kind: 'error' });
    return;
  }
  const n = r.json.artboards ?? 0;
  say({
    id: NOTICE,
    title: `Pasted ${n} ${n === 1 ? 'frame' : 'frames'} from Figma as layers, on a canvas of its own.`,
    kind: 'success',
  });
  env.openCanvas(`${designRel}/${r.json.canvas}`, null);
}
