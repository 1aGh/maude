// client/v2/inspector/sections/border.jsx — S2.4: Border (14 Editing, ed-inspector §6 and ed-shape).
// "Empty until you add one with +. Inside, centre or outside. Lines and Pen paths call it Stroke."
//
// A colour token and a width, and where the line sits. Inside is an inset ring (it never changes the object's size);
// Centre and Outside are an outline (edit-ops/words-paint.ts has the table). A border and a shadow share `box-shadow`;
// the writer composes them. On a line or a Pen path the section is "Stroke": a colour and a width, no position.

import { useMemo } from 'react';
import {
  borderFromCss,
  borderToCss,
  isStrokeTag,
  lineStrokeFromCss,
  lineStrokeToCss,
  pathDashFromCss,
  pathDashToCss,
  strokeFromCss,
  strokeToCss,
} from '../../../../edit-ops/words-paint.ts';
import { NumberField, Segmented } from '../../../inspector-controls.jsx';
import { useCssWrite } from '../css-write.js';
import { registerSlot } from '../slots.js';
import { useDsFamilies } from '../token-chip.jsx';
import { requestAdd, useAddRequest } from './add-requests.js';
import { slotPaint } from '../../../../edit-ops/slot-defaults.ts';
import { ColorControl } from './color-control.jsx';
import { Quiet, Row } from './row.jsx';
import { BOXY_KINDS } from './size.jsx';

const POSITIONS = [
  { value: 'inside', label: 'Inside' },
  { value: 'centre', label: 'Centre' },
  { value: 'outside', label: 'Outside' },
];

/** A line or a Pen path draws a stroke; everything else has a border. */
export const isStroke = ({ el, kind }) =>
  kind === 'path' || kind === 'line' || isLine(el) || isStrokeTag(el?.tag);

/** The Line of the Shape tool: a box with one `border-top`, not an SVG. */
const isLine = (el) => el?.attrs?.['data-shape'] === 'line';

const DASH_WORDS = [
  { value: 'solid', label: 'Solid' },
  { value: 'dashed', label: 'Dashes' },
  { value: 'dotted', label: 'Dots' },
];

/**
 * The colour a new border or stroke starts as (P6 T3, IR-11 / TD3): the slot's role token with a literal fallback — a
 * border `--border-default`, a line's stroke `--fg-1` — never `currentColor`.
 */
export function defaultLineColour(stroke = false) {
  return slotPaint(stroke ? 'stroke' : 'border');
}

export function BorderBody({ el, kind, ctx }) {
  const { css, editable, write, live } = useCssWrite(el, ctx);
  const fam = useDsFamilies(ctx);
  const stroke = isStroke({ el, kind });
  const border = useMemo(() => (stroke ? null : borderFromCss(css)), [stroke, css]);
  const drawn = isLine(el);
  const line = drawn ? lineStrokeFromCss(css) : stroke ? strokeFromCss(css) : border;
  const dash = drawn ? line?.dash : pathDashFromCss(css);
  const shadow = css['box-shadow'];

  const patchFor = (next) => {
    if (drawn) return lineStrokeToCss(next ?? { ...line, width: 0 });
    if (!stroke) return borderToCss(next, shadow);
    // dashes are as long as the line is wide: another width, other dashes
    const dashes = next && dash !== 'solid' ? pathDashToCss(dash, next.width) : {};
    return { ...strokeToCss(next), ...dashes };
  };
  const put = (next) => editable && write(patchFor(next));
  useAddRequest('border', el, () => {
    if (!line)
      put({
        color: defaultLineColour(stroke),
        width: 1,
        ...(stroke ? {} : { position: 'inside' }),
      });
  });

  if (!line) {
    return (
      <Row k={stroke ? 'Stroke' : 'Border'} name="border" dim>
        <span className="ed-none insp-none" data-testid="insp-border-none">
          None
        </span>
      </Row>
    );
  }
  return (
    <>
      <Row k={stroke ? 'Stroke' : 'Border'} name="border">
        <ColorControl
          name="border"
          label={stroke ? 'Stroke colour' : 'Border colour'}
          ctx={ctx}
          resolved={el?.computed?.color}
          inheritedWord="Text colour"
          value={{ paint: line.color, opacity: 100 }}
          colors={fam.color}
          vals={fam.vals}
          themes={fam.themes}
          slotGroup="borders"
          allowNone={!drawn}
          noneLabel="None"
          disabled={!editable}
          onChange={(c) => put(c ? { ...line, color: c.paint } : null)}
        />
        <span data-testid="insp-num-border-width">
          <NumberField
            value={line.width}
            min={0}
            step={0.5}
            steppers={false}
            scrub={editable}
            {...live((n) => patchFor(n <= 0 ? null : { ...line, width: n }))}
            className="insp-nf"
            ariaLabel={stroke ? 'Stroke width' : 'Border width'}
            onCommit={(n) =>
              editable && (n <= 0 ? put(null) : n !== line.width && put({ ...line, width: n }))
            }
          />
        </span>
      </Row>
      {stroke ? (
        <Row k="Line" name="border-dash">
          <span data-testid="insp-ctl-border-dash">
            <Segmented
              value={dash}
              ariaLabel="Line style"
              options={DASH_WORDS}
              onChange={(d) =>
                editable &&
                d !== dash &&
                write(drawn ? lineStrokeToCss({ ...line, dash: d }) : pathDashToCss(d, line.width))
              }
            />
          </span>
        </Row>
      ) : (
        <Row k="Position" name="border-position">
          <span data-testid="insp-ctl-border-position">
            <Segmented
              value={border.position}
              ariaLabel="Border position"
              options={POSITIONS}
              onChange={(position) =>
                // leaving Inside also leaves a plain `border` for an outline: the object keeps its size
                position !== border.position &&
                put({ ...border, position, via: position === 'inside' ? border.via : undefined })
              }
            />
          </span>
        </Row>
      )}
      {!editable && !el?.id ? (
        <Quiet testid="insp-border-locked">
          This object has no id yet. Edit element id… gives it one.
        </Quiet>
      ) : null}
    </>
  );
}

export const BORDER_KINDS = BOXY_KINDS;

export const offBorder = registerSlot('border', {
  id: 'border.words',
  order: 10,
  kinds: BORDER_KINDS,
  // a polygon is cut out of its box: a border would follow the box, and be cut off with it
  when: ({ selection }) =>
    ![].concat(selection ?? []).some((e) => e?.attrs?.['data-shape'] === 'polygon'),
  Body: BorderBody,
  title: ({ el, kind }) => (isStroke({ el, kind }) ? 'Stroke' : null),
  add: ({ el }) => requestAdd('border', el),
});
