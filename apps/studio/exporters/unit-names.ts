// exporters/unit-names.ts — what an export's files call the canvas and a selected object.
//
// A canvas's file is held to the sync path charset, so "Úvodní obrazovka" is `Uvodni obrazovka.tsx` with the typed name
// in its meta (canvas-create.ts `shownTitle`); an object is addressed by its id. The file a person gets says the names
// they see on screen: the canvas's title, and the object's layer name, its words, or what it is ("Rectangle 2").

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { shownTitle } from '../canvas-create.ts';
import { nameOf } from '../edit-ops/op-label.ts';
import { type IdElement, walkIdElements } from '../element-ids.ts';
import type { SpecUnit } from './scope.ts';

const LABEL_MAX = 40;

const read = (abs: string): string | null => {
  try {
    return readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
};

/** The canvas's title when its file name cannot say it, else null. */
export function canvasTitleAt(designRoot: string, rel: string): string | null {
  const text = read(path.join(designRoot, rel.replace(/\.tsx$/i, '.meta.json')));
  if (!text) return null;
  try {
    const meta = JSON.parse(text) as { title?: unknown };
    return shownTitle(meta?.title, path.basename(rel).replace(/\.tsx$/i, ''));
  } catch {
    return null;
  }
}

/** An object's name in words; null when the source says nothing about it. */
export function objectName(el: Pick<IdElement, 'id' | 'dcElement' | 'text'>): string | null {
  const named = el.dcElement?.trim();
  // a name typed in Layers is kept; a slug ("hero-card") reads as words
  if (named)
    return (/^[a-z0-9-]+$/.test(named) ? nameOf(named) || named : named).slice(0, LABEL_MAX);
  const words = el.text.trim();
  if (words) return words.length > LABEL_MAX ? words.slice(0, LABEL_MAX).trim() : words;
  return (el.id && nameOf(el.id)) || null;
}

/** The units with their canvas's title and their object's name filled in. */
export function nameUnits(units: readonly SpecUnit[], designRoot: string): SpecUnit[] {
  const titles = new Map<string, string | null>();
  const objects = new Map<string, Map<string, IdElement>>();
  const titleOf = (rel: string) => {
    if (!titles.has(rel)) titles.set(rel, canvasTitleAt(designRoot, rel));
    return titles.get(rel) ?? null;
  };
  const objectAt = (rel: string, id: string) => {
    let byId = objects.get(rel);
    if (!byId) {
      const source = read(path.join(designRoot, rel));
      const walk = source === null ? null : walkIdElements(source, rel);
      byId = new Map(
        walk?.ok ? walk.elements.flatMap((e) => (e.id ? [[e.id, e] as const] : [])) : []
      );
      objects.set(rel, byId);
    }
    return byId.get(id);
  };
  return units.map((u) => {
    if (!u.canvas) return u;
    const rel = u.canvas;
    const title = titleOf(rel);
    const artboards =
      u.scope === 'selection'
        ? u.artboards.map((b) => {
            const el = b.label ? undefined : objectAt(rel, b.id);
            const label = el && objectName(el);
            return label ? { ...b, label } : b;
          })
        : u.artboards;
    return title || artboards !== u.artboards
      ? { ...u, artboards, ...(title ? { canvasTitle: title } : {}) }
      : u;
  });
}
