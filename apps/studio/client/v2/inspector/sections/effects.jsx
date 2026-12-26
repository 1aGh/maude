// client/v2/inspector/sections/effects.jsx — S2.4: Effects (14 Editing, ed-inspector §7).
// "Shadows are the system's elevation — Flat, Resting, Floating, Sheet — the lowered, soft kind."
//
// The Shadow segment is built from the design system's own `--shadow-*` tokens, in the order it declares them, after
// Flat: another system gets its own names (sm · md · lg, Soft · Lifted …), never this list. Custom is a shadow by hand —
// offset, blur, spread, colour (words-shadow.ts) — which is also what a project with no system has. Layer blur and
// Opacity sit under it.

import {
  elevationFromCss,
  elevationOptions,
  elevationToCss,
} from '../../../../edit-ops/words-paint.ts';
import {
  blurFromCss,
  blurToCss,
  NEW_SHADOW,
  shadowChannelFor,
  shadowFromCss,
  shadowToCss,
} from '../../../../edit-ops/words-shadow.ts';
import { NumberField, Segmented, Select } from '../../../inspector-controls.jsx';
import { useCssWrite } from '../css-write.js';
import { registerSlot } from '../slots.js';
import { useDsFamilies } from '../token-chip.jsx';
import { requestAdd, useAddRequest } from './add-requests.js';
import { ColorControl } from './color-control.jsx';
import { OpacityRow } from './opacity-row.jsx';
import { Quiet, Row } from './row.jsx';
import { BOXY_KINDS } from './size.jsx';

const levelOf = (e) => (e === 'flat' ? 'flat' : 'token' in e ? e.token : 'custom');

/** One number of the shadow: scrubbed live, written once. */
function Num({ testid, label, lead, value, min, editable, live, onSet }) {
  return (
    <span data-testid={testid}>
      <NumberField
        value={value}
        min={min}
        lead={lead}
        ariaLabel={label}
        steppers={false}
        scrub={editable}
        {...live}
        className="insp-nf"
        onCommit={(n) => editable && n !== value && onSet(n)}
      />
    </span>
  );
}

/** X · Y · blur · spread · colour of a shadow made by hand. */
function ShadowRows({ s, channel, put, live, editable, fam, ctx }) {
  const num = (key, label, lead, min) => (
    <Num
      testid={`insp-num-shadow-${key}`}
      label={`Shadow ${label}`}
      lead={lead}
      value={s[key]}
      min={min}
      editable={editable}
      live={live((n) => put.css({ ...s, [key]: n }))}
      onSet={(n) => put({ ...s, [key]: n })}
    />
  );
  return (
    <>
      <Row k="Offset" name="shadow-offset">
        <span className="insp-pair">
          {num('x', 'X', 'X')}
          {num('y', 'Y', 'Y')}
        </span>
      </Row>
      <Row k="Blur" name="shadow-blur">
        {num('blur', 'blur', undefined, 0)}
      </Row>
      {channel === 'box' ? (
        <Row k="Spread" name="shadow-spread">
          {num('spread', 'spread')}
        </Row>
      ) : null}
      <Row k="Colour" name="shadow-colour">
        <ColorControl
          name="shadow-colour"
          label="Shadow colour"
          ctx={ctx}
          value={s.color}
          colors={fam.color}
          vals={fam.vals}
          themes={fam.themes}
          showOpacity
          disabled={!editable}
          onChange={(c) => c && put({ ...s, color: c })}
        />
      </Row>
    </>
  );
}

export function EffectsBody({ el, kind, ctx }) {
  const { css, cssAll, editable, write, live } = useCssWrite(el, ctx);
  const fam = useDsFamilies(ctx);
  const channel = shadowChannelFor(kind);
  // a polygon is cut out of its box: a shadow would be cut off with the rest; a line is all border, and a box
  // shadow would be one of a box with no height
  const casts = !['polygon', 'line'].includes(el?.attrs?.['data-shape']);
  // the system's steps are box shadows; the letters of a text and a drawn line have their own by hand
  const steps = channel === 'box' ? fam.shadow : [];
  const hand = shadowFromCss(css, channel);
  const elevation = channel === 'box' ? elevationFromCss(css) : hand ? { css: '' } : 'flat';
  const level = levelOf(elevation);
  const face = level === 'flat' || steps.includes(level) ? level : 'custom';
  const shown = [...elevationOptions(steps), { value: 'custom', label: 'Custom' }];
  const put = (s) => editable && write(shadowToCss(s, channel, css));
  put.css = (s) => shadowToCss(s, channel, css);
  const pick = (v) => {
    if (!editable || v === face) return;
    if (v === 'custom') put(NEW_SHADOW);
    else if (v === 'flat') put(null);
    else write(elevationToCss({ token: v }, css['box-shadow']));
  };
  // the "+": the system's first (lowest) step, or one by hand where the system has none
  useAddRequest('effects', el, () => {
    if (face === 'flat') pick(steps[0] ?? 'custom');
  });
  const blur = blurFromCss(css);

  return (
    <>
      {casts ? (
        <Row k="Shadow" name="shadow">
          <span data-testid="insp-ctl-shadow">
            {shown.length <= 3 ? (
              <Segmented value={face} ariaLabel="Shadow" options={shown} onChange={pick} />
            ) : (
              <Select value={face} ariaLabel="Shadow" options={shown} onChange={pick} />
            )}
          </span>
        </Row>
      ) : null}
      {casts && face === 'custom' && hand && hand !== 'other' ? (
        <ShadowRows
          s={hand}
          channel={channel}
          put={put}
          live={live}
          editable={editable}
          fam={fam}
          ctx={ctx}
        />
      ) : null}
      {casts && face === 'custom' && hand === 'other' ? (
        <Quiet testid="insp-shadow-other">
          Several shadows, or one these numbers cannot say. Advanced has it as written.
        </Quiet>
      ) : null}
      <Row k="Layer blur" name="layer-blur" dim={!blur}>
        <Num
          testid="insp-num-layer-blur"
          label="Layer blur"
          value={blur}
          min={0}
          editable={editable}
          live={live((n) => blurToCss(n, css))}
          onSet={(n) => write(blurToCss(n, css))}
        />
      </Row>
      <OpacityRow cssAll={cssAll} editable={editable} write={write} live={live} />
    </>
  );
}

export const offEffects = registerSlot('effects', {
  id: 'effects.words',
  order: 10,
  kinds: BOXY_KINDS,
  Body: EffectsBody,
  add: ({ el }) => requestAdd('effects', el),
});
