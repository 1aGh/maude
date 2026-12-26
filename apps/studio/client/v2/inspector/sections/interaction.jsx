// client/v2/inspector/sections/interaction.jsx — S2.5: Interaction (14 Editing, ed-inspector §9).
// "Where a click goes and what a hover does. Preview plays it; Edit shows the link while selected."
//
//   On hover   `data-hover="<preset>"` from the closed vocabulary (edit-ops/hover-rules.ts, S2-hover-format.md). Written
//              through the existing /_api/edit-attr lane; one undo entry. It is design, so it is outside `data-cd-*`.
//   On click   `data-cd-link` (S3-links-format.md). The row says what the link does and offers where a click can go:
//              the other artboards of this canvas (by name, `places` of GET /_api/links) and a web address. One
//              `element.set-link` / `element.clear-link` through S2.1's /_api/edit-op (./link-write.js) per pick.

import { useCallback, useEffect, useState } from 'react';
import {
  HOVER_ATTR,
  HOVER_PRESETS,
  hoverLabel,
  hoverOf,
  hoverWrite,
} from '../../../../edit-ops/hover-rules.ts';
import { trackRecordableWrite } from '../../../inspector/css-knobs.jsx';
import { writeLink } from '../link-write.js';
import { registerSlot } from '../slots.js';
import { elementKey, requestAdd, useAddRequest } from './add-requests.js';
import { Quiet, Row } from './row.jsx';

export const LINK_ATTR = 'data-cd-link';

const words = (s) => s.replace(/[-_]+/g, ' ').replace(/^./, (c) => c.toUpperCase());

/**
 * What a link does, in the words the canvas uses. The attribute value is read as data: nothing here follows it or
 * trusts it, and a value that is not one of the three forms (S3-links-format §2) reads "Custom link".
 * @returns {{ kind: 'none' | 'artboard' | 'canvas' | 'external' | 'custom', label: string }}
 */
export function clickWords(raw) {
  if (raw == null || raw === '') return { kind: 'none', label: 'None' };
  const v = String(raw);
  if (/^#[A-Za-z0-9_-]{1,64}$/.test(v)) return { kind: 'artboard', label: `Go to ${v.slice(1)}` };
  if (/^https?:\/\//.test(v)) {
    try {
      const u = new URL(v);
      if ((u.protocol === 'https:' || u.protocol === 'http:') && u.hostname && !u.username) {
        const path = u.pathname === '/' ? '' : u.pathname.replace(/\/$/, '');
        return { kind: 'external', label: `Open ${u.host}${path}` };
      }
    } catch {
      /* falls through to Custom */
    }
    return { kind: 'custom', label: 'Custom link' };
  }
  const m = /^([A-Za-z0-9_][A-Za-z0-9_./ -]*)\.tsx(?:#[A-Za-z0-9_-]{1,64})?$/.exec(v);
  if (m && !m[1].split('/').some((s) => s === '' || s === '.' || s === '..' || s.startsWith('_'))) {
    const base = m[1].split('/').pop();
    return { kind: 'canvas', label: `Go to ${words(base)}` };
  }
  return { kind: 'custom', label: 'Custom link' };
}

/** What a person types as a web address, as the link the format takes: `cal.com/me` → `https://cal.com/me`. */
export function webTarget(raw) {
  const v = String(raw ?? '').trim();
  if (!v || /\s/.test(v)) return null;
  const full = /^https?:\/\//i.test(v) ? v : /^[a-z][a-z0-9+.-]*:/i.test(v) ? null : `https://${v}`;
  if (!full) return null;
  try {
    const u = new URL(full);
    return u.hostname.includes('.') && !u.username ? u.href : null;
  } catch {
    return null;
  }
}

/** The artboards of this canvas, asked for once per selected object (a board added meanwhile is there next time). */
function usePlaces(file, key) {
  const [places, setPlaces] = useState([]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` is the selection: ask again for the next object
  useEffect(() => {
    if (!file) return undefined;
    let on = true;
    fetch(`/_api/links?file=${encodeURIComponent(file)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => on && Array.isArray(j?.places) && setPlaces(j.places))
      .catch(() => {});
    return () => {
      on = false;
    };
  }, [file, key]);
  return places;
}

let chain = Promise.resolve();

async function post(payload) {
  try {
    const res = await fetch('/_api/edit-attr', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const j = await res.json().catch(() => ({}));
    return res.ok && j?.ok ? j : null;
  } catch {
    return null;
  }
}

export function InteractionBody({ el, ctx }) {
  const editable = !!el?.id && ctx?.editable !== false;
  const file = el?.file ?? ctx?.canvasFile;
  const fromFile = hoverOf(el?.attrs);
  // what the user just picked, until the canvas re-posts the file; a fresh payload for the object drops it
  const [picked, setPicked] = useState(undefined);
  const fresh = `${elementKey(el)}~${el?.attrs?.[HOVER_ATTR] ?? ''}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: clear on a fresh selection payload only
  useEffect(() => setPicked(undefined), [fresh]);
  const preset = picked === undefined ? fromFile.preset : picked;
  const known = picked === undefined ? fromFile.known : true;

  const set = useCallback(
    (next) => {
      if (!editable || next === preset) return;
      const before = preset;
      setPicked(next);
      const payload = { canvas: file, id: el.id, ...hoverWrite(next) };
      chain = trackRecordableWrite(
        chain.then(async () => {
          const j = await post(payload);
          if (!j) {
            setPicked(undefined); // nothing was written: the file’s own value again
            return;
          }
          const prev = Object.hasOwn(j, 'previous') ? j.previous : before;
          if ((prev ?? null) === (next ?? null)) return; // nothing changed to undo
          ctx?.onRecordEdit?.({
            op: 'attr',
            canvas: file,
            id: el.id,
            key: HOVER_ATTR,
            before: prev == null || prev === '' ? null : prev,
            after: next,
          });
        })
      );
    },
    [editable, preset, file, el?.id, ctx]
  );

  // where a click goes: one edit-op write, one undo step; `null` drops the link and the id stays
  const places = usePlaces(file, elementKey(el));
  const [asking, setAsking] = useState(false);
  const [said, setSaid] = useState('');
  const [sent, setSent] = useState(undefined); // the target just picked, until the canvas re-posts the file
  const now = el?.attrs?.[LINK_ATTR];
  // biome-ignore lint/correctness/useExhaustiveDependencies: a fresh object or a fresh link drops what was being asked
  useEffect(() => {
    setAsking(false);
    setSaid('');
    setSent(undefined);
  }, [elementKey(el), now]);
  const canLink = editable && !!file && !!el?.artboardId;
  const setClick = useCallback(
    async (target) => {
      if (!canLink) return;
      setAsking(false);
      setSent(target);
      const r = await writeLink({
        canvas: file,
        artboardId: el.artboardId,
        id: el.id,
        index: el.index,
        target,
      });
      setSaid(r.ok ? '' : r.message);
      if (r.ok && r.writeId && r.actionId == null)
        ctx?.onRecordEdit?.({
          op: 'edit-op',
          writeId: r.writeId,
          label: target === null ? 'Clear link' : 'Set link',
        });
      if (!r.ok) setSent(undefined);
    },
    [canLink, file, el?.artboardId, el?.id, el?.index, ctx]
  );

  // the "+": a trigger — the first lift, when nothing is set yet
  useAddRequest('interaction', el, () => {
    if (!preset) set(HOVER_PRESETS[0]);
  });

  const link = sent === undefined ? now : sent;
  const click = clickWords(link);
  const goes = click.kind === 'artboard' ? places.find((p) => `#${p.id}` === link) : null;
  const elsewhere = places.filter((p) => p.id !== el?.artboardId && p !== goes);
  const options = [
    { value: 'none', label: hoverLabel(null) },
    ...HOVER_PRESETS.map((p) => ({ value: p, label: hoverLabel(p) })),
    ...(known ? [] : [{ value: 'custom', label: 'Custom' }]),
  ];
  const face = !preset ? 'none' : known ? preset : 'custom';

  return (
    <>
      <Row k="On click" name="click">
        <select
          className="insp-cp-nsel"
          aria-label="On click"
          data-testid="insp-ctl-click"
          value={asking ? 'web' : 'current'}
          disabled={!canLink}
          onChange={(e) => {
            const v = e.target.value;
            if (v === 'web') setAsking(true);
            else if (v === 'none') setClick(null);
            else if (v.startsWith('#')) setClick(v);
            else setAsking(false);
          }}
        >
          <option value="current">{goes ? `Go to ${goes.label}` : click.label}</option>
          {canLink && click.kind !== 'none' ? <option value="none">None</option> : null}
          {canLink
            ? elsewhere.map((p) => (
                <option key={p.id} value={`#${p.id}`}>
                  {`Go to ${p.label}`}
                </option>
              ))
            : null}
          {canLink ? <option value="web">A web address…</option> : null}
        </select>
      </Row>
      {asking ? (
        <Row k="Address" name="click-web">
          <input
            className="insp-num-in insp-click-web"
            data-testid="insp-click-web"
            aria-label="Web address"
            placeholder="example.com"
            defaultValue={click.kind === 'external' ? link : ''}
            // biome-ignore lint/a11y/noAutofocus: the person just chose "A web address…"
            autoFocus
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation();
                setAsking(false);
              }
              if (e.key !== 'Enter') return;
              const t = webTarget(e.currentTarget.value);
              if (t) setClick(t);
              else setSaid('That is not a web address. Try example.com.');
            }}
          />
        </Row>
      ) : null}
      {said ? <Quiet testid="insp-click-said">{said}</Quiet> : null}
      <Row k="On hover" name="hover">
        <select
          className="insp-cp-nsel"
          aria-label="On hover"
          data-testid="insp-ctl-hover"
          value={face}
          disabled={!editable}
          onChange={(e) => {
            const v = e.target.value;
            if (v === 'custom') return;
            set(v === 'none' ? null : v);
          }}
        >
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </Row>
      {!editable && !el?.id ? (
        <Quiet testid="insp-hover-locked">
          This object has no id yet. Edit element id… gives it one.
        </Quiet>
      ) : null}
      <Quiet testid="insp-interaction-note">
        Preview plays it; Edit shows the link while this is selected.
      </Quiet>
    </>
  );
}

export const offInteraction = registerSlot('interaction', {
  id: 'interaction.words',
  order: 10,
  // an artboard has no click of its own (a click goes from an object); several objects have no one link
  when: ({ kind }) => kind !== 'artboard' && kind !== 'multi',
  Body: InteractionBody,
  add: ({ el }) => requestAdd('interaction', el),
});
