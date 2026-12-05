/**
 * _pencil — the hand behind the maude-v2 illustrations (specimen `illustration`, canvas 17 Illustrations).
 *
 * Every mark is authored as a few control points and drawn the way a pencil would draw it:
 *   · the line is a RIBBON (a filled outline), so its width follows pressure — light where the pencil
 *     lands, heavy through the middle, lifting off at the end;
 *   · the path wobbles on slow noise (the hand), never on per-point jitter (that reads as a broken plotter);
 *   · corners overshoot, circles do not close exactly, hatching stops short of the edge;
 *   · colour is a flat block laid UNDER the line and slightly out of register, like a two-plate print.
 *
 * A scene is an ordered list of PARTS. The order is the order a person would draw it in, and it is the
 * one thing the animation needs: construction → colour → contour → detail → hatch → accent.
 * Deterministic: every part carries a seed, so a scene draws the same on every render and in every capture.
 */
import "./_pencil.css";
import { useId } from "react";
import type { CSSProperties, ReactNode } from "react";

export type Pt = [number, number];

/* ── numbers ────────────────────────────────────────────────────────────────── */

export function rng(seed: number) {
  let a = (seed * 2654435761) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** n values of slow noise in −1…1: random knots every `every` samples, cosine between them. */
function slow(r: () => number, n: number, every: number): number[] {
  const knots = Math.max(2, Math.ceil(n / every) + 2);
  const k = Array.from({ length: knots }, () => r() * 2 - 1);
  return Array.from({ length: n }, (_, i) => {
    const x = i / every;
    const i0 = Math.floor(x);
    const f = (1 - Math.cos((x - i0) * Math.PI)) / 2;
    return k[i0] * (1 - f) + k[i0 + 1] * f;
  });
}

const f1 = (n: number) => Math.round(n * 10) / 10;

/* ── geometry: control points → dense points ────────────────────────────────── */

/** A smooth curve through the control points (Catmull-Rom), sampled about every `step` px. */
export function curve(c: Pt[], closed = false, step = 4): Pt[] {
  if (c.length < 3) return resample(c, step);
  const n = c.length;
  const at = (i: number): Pt => (closed ? c[((i % n) + n) % n] : c[Math.max(0, Math.min(n - 1, i))]);
  const out: Pt[] = [];
  const segs = closed ? n : n - 1;
  for (let i = 0; i < segs; i++) {
    const [p0, p1, p2, p3] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
    const len = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
    const m = Math.max(2, Math.round(len / step));
    for (let j = 0; j < m; j++) {
      const t = j / m;
      const t2 = t * t;
      const t3 = t2 * t;
      out.push([
        0.5 * (2 * p1[0] + (-p0[0] + p2[0]) * t + (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 + (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3),
        0.5 * (2 * p1[1] + (-p0[1] + p2[1]) * t + (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 + (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3),
      ]);
    }
  }
  if (!closed) out.push(c[n - 1]);
  return out;
}

/** A polyline with sharp corners, sampled about every `step` px. */
export function resample(c: Pt[], step = 4): Pt[] {
  const out: Pt[] = [];
  for (let i = 0; i < c.length - 1; i++) {
    const [a, b] = [c[i], c[i + 1]];
    const m = Math.max(1, Math.round(Math.hypot(b[0] - a[0], b[1] - a[1]) / step));
    for (let j = 0; j < m; j++) out.push([a[0] + ((b[0] - a[0]) * j) / m, a[1] + ((b[1] - a[1]) * j) / m]);
  }
  out.push(c[c.length - 1]);
  return out;
}

/** A straight stroke that overshoots both ends by `over` px, the way a line ruled by eye does. */
export function seg(a: Pt, b: Pt, over = 0): Pt[] {
  const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  const [ux, uy] = [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
  return resample([[a[0] - ux * over, a[1] - uy * over], [b[0] + ux * over, b[1] + uy * over]]);
}

/** An ellipse drawn in one go: starts at `from` (radians), runs `turns` of the way round (1.06 overlaps its start). */
export function oval(cx: number, cy: number, rx: number, ry: number, from = -2.2, turns = 1.06, tilt = 0): Pt[] {
  const n = Math.max(16, Math.round(((rx + ry) * Math.PI * turns) / 4));
  const [ct, st] = [Math.cos(tilt), Math.sin(tilt)];
  return Array.from({ length: n + 1 }, (_, i) => {
    const a = from + (i / n) * turns * Math.PI * 2;
    // the hand spirals in a touch on the overlap
    const k = 1 - Math.max(0, i / n - 0.9) * 0.25;
    const [x, y] = [Math.cos(a) * rx * k, Math.sin(a) * ry * k];
    return [cx + x * ct - y * st, cy + x * st + y * ct] as Pt;
  });
}

/** The corners of a box turned by `rot` degrees about its centre. */
export function box(x: number, y: number, w: number, h: number, rot = 0): Pt[] {
  const [cx, cy, a] = [x + w / 2, y + h / 2, (rot * Math.PI) / 180];
  return ([[x, y], [x + w, y], [x + w, y + h], [x, y + h]] as Pt[]).map(([px, py]) => [
    cx + (px - cx) * Math.cos(a) - (py - cy) * Math.sin(a),
    cy + (px - cx) * Math.sin(a) + (py - cy) * Math.cos(a),
  ]);
}

export const lerp = (a: Pt, b: Pt, t: number): Pt => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];

/** Turn and move points: rotate by `rot` degrees about `o`, then shift. */
export function place(p: Pt[], o: Pt, rot = 0, dx = 0, dy = 0): Pt[] {
  const a = (rot * Math.PI) / 180;
  return p.map(([x, y]) => [
    o[0] + (x - o[0]) * Math.cos(a) - (y - o[1]) * Math.sin(a) + dx,
    o[1] + (x - o[0]) * Math.sin(a) + (y - o[1]) * Math.cos(a) + dy,
  ]);
}

/* ── the hand ───────────────────────────────────────────────────────────────── */

/** Move the points off their path on slow noise. `amp` px, one drift about every `wave` px of line. */
export function wobble(p: Pt[], seed: number, amp = 0.9, wave = 46): Pt[] {
  if (p.length < 3) return p;
  const r = rng(seed);
  const every = Math.max(3, Math.round(wave / 4));
  const [nx, ny] = [slow(r, p.length, every), slow(r, p.length, every * 0.6)];
  return p.map(([x, y], i) => {
    const a = p[Math.max(0, i - 1)];
    const b = p[Math.min(p.length - 1, i + 1)];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const [tx, ty] = [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
    // across the line mostly, along it a little
    return [x - ty * nx[i] * amp + tx * ny[i] * amp * 0.35, y + tx * nx[i] * amp + ty * ny[i] * amp * 0.35] as Pt;
  });
}

function smoothD(p: Pt[], closed: boolean): string {
  if (p.length < 3) return `M${p.map((q) => `${f1(q[0])} ${f1(q[1])}`).join("L")}`;
  const mid = (a: Pt, b: Pt) => `${f1((a[0] + b[0]) / 2)} ${f1((a[1] + b[1]) / 2)}`;
  if (closed) {
    let d = `M${mid(p[p.length - 1], p[0])}`;
    for (let i = 0; i < p.length; i++) d += `Q${f1(p[i][0])} ${f1(p[i][1])} ${mid(p[i], p[(i + 1) % p.length])}`;
    return `${d}Z`;
  }
  let d = `M${f1(p[0][0])} ${f1(p[0][1])}`;
  for (let i = 1; i < p.length - 1; i++) d += `Q${f1(p[i][0])} ${f1(p[i][1])} ${mid(p[i], p[i + 1])}`;
  return `${d}L${f1(p[p.length - 1][0])} ${f1(p[p.length - 1][1])}`;
}

/** The centre line of a stroke as a path (the mask the draw-on animation runs along). */
export const lineD = (p: Pt[]) => smoothD(p, false);
/** A closed shape with sharp corners kept (for colour blocks and clips). */
export const polyD = (p: Pt[]) => `M${p.map((q) => `${f1(q[0])} ${f1(q[1])}`).join("L")}Z`;

/** How the pencil presses along a stroke. */
export type Press = "stroke" | "even" | "flick" | "lean";
const PRESS: Record<Press, (t: number) => number> = {
  // lands light, settles, lifts off thin
  stroke: (t) => Math.min(1, 0.45 + t * 5.5) * Math.min(1, 0.22 + (1 - t) * 4.2),
  even: (t) => Math.min(1, 0.7 + t * 6) * Math.min(1, 0.6 + (1 - t) * 6),
  // a quick mark: heavy start, thin tail
  flick: (t) => 0.18 + 0.82 * (1 - t) ** 1.4,
  // leans in toward the end (an underline, an emphasis)
  lean: (t) => 0.35 + 0.65 * t ** 0.8,
};

/** The stroke as a filled outline whose width follows pressure. */
export function ribbon(p: Pt[], w: number, seed: number, press: Press = "stroke"): string {
  if (p.length < 2) return "";
  const r = rng(seed + 7);
  const tremor = slow(r, p.length, 7);
  const L: Pt[] = [];
  const R: Pt[] = [];
  const last = p.length - 1;
  for (let i = 0; i <= last; i++) {
    const a = p[Math.max(0, i - 1)];
    const b = p[Math.min(last, i + 1)];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const [nx, ny] = [-(b[1] - a[1]) / l, (b[0] - a[0]) / l];
    const h = (w / 2) * PRESS[press](i / last) * (1 + tremor[i] * 0.22);
    L.push([p[i][0] + nx * h, p[i][1] + ny * h]);
    R.push([p[i][0] - nx * h, p[i][1] - ny * h]);
  }
  return smoothD([...L, ...R.reverse()], true);
}

export function length(p: Pt[]): number {
  let l = 0;
  for (let i = 1; i < p.length; i++) l += Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]);
  return l;
}

/* ── parts ──────────────────────────────────────────────────────────────────── */

/** Where a part sits in the order of drawing. The animation gives each stage its own tempo. */
export type Stage = "construction" | "colour" | "contour" | "detail" | "hatch" | "accent";

export type Part = {
  stage: Stage;
  /** the object of the scene it belongs to — an object can move as one (hover, idle, exit) */
  of?: string;
  /** centre line (line parts) — also the mask the draw-on animation runs along */
  d?: string;
  /** px of line, so the animation can pace by distance, not by count */
  len: number;
  el: ReactNode;
};

type LineOpts = { w?: number; seed?: number; amp?: number; press?: Press; ink?: string; opacity?: number; twice?: boolean; of?: string; stage?: Stage };

/** One pencil stroke. `twice` goes over it again a hair off, as a hand does on a line that matters. */
export function line(pts: Pt[], o: LineOpts = {}): Part {
  const { w = 2.2, seed = 1, amp = 0.9, press = "stroke", ink = "var(--illo-ink)", opacity = 1, twice = false, of, stage = "contour" } = o;
  const a = wobble(pts, seed, amp);
  const b = twice ? wobble(pts, seed + 31, amp * 1.6) : null;
  return {
    stage,
    of,
    d: lineD(a),
    len: length(a),
    el: (
      <>
        {b ? <path d={ribbon(b, w * 0.6, seed + 31, press)} fill={ink} opacity={opacity * 0.45} /> : null}
        <path d={ribbon(a, w, seed, press)} fill={ink} opacity={opacity} />
      </>
    ),
  };
}

/** A closed outline drawn as separate strokes, corner to corner, each overshooting (a box, a sheet of paper). */
export function strokes(corners: Pt[], o: LineOpts & { over?: number; open?: boolean } = {}): Part[] {
  const { over = 2.5, seed = 1, open = false, ...rest } = o;
  const n = open ? corners.length - 1 : corners.length;
  return Array.from({ length: n }, (_, i) => line(seg(corners[i], corners[(i + 1) % corners.length], over), { ...rest, seed: seed + i * 13 }));
}

/** A flat block of colour, its edge a little rough, laid `dx,dy` off the line (out of register). */
export function block(pts: Pt[], fill: string, o: { dx?: number; dy?: number; seed?: number; amp?: number; opacity?: number; of?: string; stage?: Stage; sharp?: boolean } = {}): Part {
  const { dx = 3, dy = 3.5, seed = 5, amp = 1.2, opacity = 1, of, stage = "colour", sharp = true } = o;
  const dense = sharp ? resample([...pts, pts[0]], 6) : [...pts, pts[0]];
  const a = wobble(dense, seed, amp, 70).slice(0, -1);
  return {
    stage,
    of,
    len: length(pts),
    el: <path d={sharp ? polyD(a) : smoothD(a, true)} fill={fill} opacity={opacity} transform={`translate(${dx} ${dy})`} />,
  };
}

/** Shading: slanted strokes across a shape, uneven in spacing and length, clipped to it. */
export function Hatch({ clip, angle = -52, gap = 5.5, seed = 3, w = 1.2, ink = "var(--illo-ink)", opacity = 0.5 }: {
  clip: Pt[]; angle?: number; gap?: number; seed?: number; w?: number; ink?: string; opacity?: number;
}) {
  const id = useId();
  const r = rng(seed);
  const xs = clip.map((p) => p[0]);
  const ys = clip.map((p) => p[1]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const [cx, cy] = [(x0 + x1) / 2, (y0 + y1) / 2];
  const R = Math.hypot(x1 - x0, y1 - y0) / 2;
  const a = (angle * Math.PI) / 180;
  const [ux, uy] = [Math.cos(a), Math.sin(a)];
  const out: ReactNode[] = [];
  for (let o = -R, i = 0; o < R; o += gap * (0.7 + r() * 0.6), i++) {
    const [mx, my] = [cx - uy * o, cy + ux * o];
    const [s, e] = [-R * (0.9 + r() * 0.1), R * (0.84 + r() * 0.14)];
    const p = wobble(resample([[mx + ux * s, my + uy * s], [mx + ux * e, my + uy * e]]), seed + i * 7, 0.7, 30);
    out.push(<path key={i} d={ribbon(p, w * (0.8 + r() * 0.5), seed + i, "flick")} />);
  }
  return (
    <g>
      <clipPath id={id}><path d={polyD(clip)} /></clipPath>
      <g clipPath={`url(#${id})`} fill={ink} opacity={opacity}>{out}</g>
    </g>
  );
}

export function hatch(clip: Pt[], o: { angle?: number; gap?: number; seed?: number; w?: number; ink?: string; opacity?: number; of?: string; stage?: Stage } = {}): Part {
  const { of, stage = "hatch", ...rest } = o;
  return { stage, of, len: length(clip) * 1.5, el: <Hatch clip={clip} {...rest} /> };
}

/** A hand-drawn four-point sparkle: two crossing strokes, the long one first. */
export function sparkle(cx: number, cy: number, s: number, o: LineOpts = {}): Part[] {
  const { seed = 9, ink = "var(--illo-spark)", w = 2.4, stage = "accent", ...rest } = o;
  const arm = (ax: number, ay: number, bx: number, by: number, k: number) =>
    line(curve([[ax, ay], [cx + 0.5, cy + 0.3], [bx, by]]), { ...rest, seed: seed + k, ink, w, press: "even", stage, amp: 0.4 });
  return [arm(cx, cy - s, cx + s * 0.06, cy + s, 0), arm(cx - s * 0.7, cy + s * 0.04, cx + s * 0.7, cy, 1)];
}

/* ── the sheet ──────────────────────────────────────────────────────────────── */

/**
 * The graphite: a grain eaten out of every mark, and a faint tooth moving its edge. Mount once per page.
 * Three takes of the same paper (`illo-graphite`, `-b`, `-c`): cycling them is the "boil" of a hand-drawn
 * film — the line is alive while nothing moves. One filter over a whole scene, never one per mark.
 */
const TAKES: [string, number, number][] = [["illo-graphite", 11, 4], ["illo-graphite-b", 23, 9], ["illo-graphite-c", 37, 15]];
export function PencilDefs() {
  return (
    <svg width="0" height="0" style={{ position: "absolute" }} aria-hidden="true">
      <defs>
        {TAKES.map(([id, tooth, grain]) => (
          <filter key={id} id={id} x="-4%" y="-4%" width="108%" height="108%" colorInterpolationFilters="sRGB">
            <feTurbulence type="fractalNoise" baseFrequency="0.035" numOctaves="2" seed={tooth} result="tooth" />
            <feDisplacementMap in="SourceGraphic" in2="tooth" scale="1.7" xChannelSelector="R" yChannelSelector="G" result="moved" />
            <feTurbulence type="fractalNoise" baseFrequency="1.15" numOctaves="2" seed={grain} result="grain" />
            <feColorMatrix in="grain" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 -2.3 2.0" result="holes" />
            <feComposite in="moved" in2="holes" operator="in" />
          </filter>
        ))}
      </defs>
    </svg>
  );
}

/**
 * Draw a scene. Static by default. `play` runs the build: each part waits its turn (`--at`) and takes
 * `--for`; lines are revealed along their own centre line (a mask), colour settles in, accents spring.
 * `only` draws just the listed stages (the exploded view of the spike).
 */
export function Illo({ parts, w = 480, h = 320, width, play = false, speed = 1, only, className = "", style, title }: {
  parts: Part[]; w?: number; h?: number; width?: number | string; play?: boolean; speed?: number; only?: Stage[];
  className?: string; style?: CSSProperties; title?: string;
}) {
  const uid = useId().replace(/[^a-z0-9]/gi, "");
  const timed = play ? schedule(parts, speed) : null;
  const one = (p: Part, i: number) => {
    if (only && !only.includes(p.stage)) return null;
    const t = timed?.[i];
    const st = t ? ({ ["--at" as string]: `${t.at}ms`, ["--for" as string]: `${t.dur}ms` } as CSSProperties) : undefined;
    if (t && p.d) {
      return (
        <g key={i} className={`illo-p illo-p--${p.stage}`} mask={`url(#${uid}m${i})`}>
          <mask id={`${uid}m${i}`} maskUnits="userSpaceOnUse" x="0" y="0" width={w} height={h}>
            <path className="illo-draw" style={st} d={p.d} pathLength={1} fill="none" stroke="#fff" strokeWidth={10} strokeLinecap="round" strokeLinejoin="round" />
          </mask>
          {p.el}
        </g>
      );
    }
    return <g key={i} className={`illo-p illo-p--${p.stage}${t ? " illo-in" : ""}`} style={st}>{p.el}</g>;
  };
  // Objects are painted in the order authored, each one whole (its colour, then its lines), so a thing in
  // front hides the lines of the thing behind it. The ORDER OF DRAWING (the schedule) is separate from this.
  const objects: { of: string; items: ReactNode[] }[] = [];
  parts.forEach((p, i) => {
    const of = p.of ?? "";
    const last = objects[objects.length - 1];
    if (last && last.of === of) last.items.push(one(p, i));
    else objects.push({ of, items: [one(p, i)] });
  });
  return (
    <svg className={`illo ${play ? "illo--play" : ""} ${className}`} viewBox={`0 0 ${w} ${h}`} width={width ?? w} style={{ ...TAKE_VARS, ...style }} role={title ? "img" : undefined} aria-label={title} aria-hidden={title ? undefined : true}>
      <g filter="url(#illo-graphite)">
        {objects.map((o, i) => (
          <g key={i} className="illo-o" data-of={o.of || undefined}>{o.items}</g>
        ))}
      </g>
    </svg>
  );
}

/** The three takes of the paper the boil steps through (read by `_pencil.css`; a `url()` in a stylesheet is taken for a file). */
const TAKE_VARS = { "--illo-take-a": "url(#illo-graphite)", "--illo-take-b": "url(#illo-graphite-b)", "--illo-take-c": "url(#illo-graphite-c)" } as CSSProperties;

/** Tempo per stage: px of line per second, the pause before the stage, the floor and ceiling per mark, the gap after. */
export const TEMPO: Record<Stage, { pxs: number; rest: number; min: number; max: number; gap: number }> = {
  construction: { pxs: 900, rest: 0, min: 140, max: 380, gap: 30 },
  colour: { pxs: 0, rest: 120, min: 260, max: 260, gap: 70 },
  contour: { pxs: 620, rest: 160, min: 160, max: 520, gap: 45 },
  detail: { pxs: 520, rest: 60, min: 110, max: 320, gap: 35 },
  hatch: { pxs: 0, rest: 80, min: 320, max: 320, gap: 60 },
  accent: { pxs: 380, rest: 260, min: 180, max: 720, gap: 90 },
};
export const ORDER: Stage[] = ["construction", "colour", "contour", "detail", "hatch", "accent"];

/** When each part starts and how long it takes. Stage by stage; inside a stage, in the order authored. */
export function schedule(parts: Part[], speed = 1): { at: number; dur: number }[] {
  const out = parts.map(() => ({ at: 0, dur: 0 }));
  let t = 0;
  for (const stage of ORDER) {
    const k = TEMPO[stage];
    const mine: number[] = [];
    let t0 = t;
    parts.forEach((p, i) => {
      if (p.stage !== stage) return;
      if (!mine.length) { t += k.rest / speed; t0 = t; }
      mine.push(i);
      const dur = Math.max(k.min, Math.min(k.max, k.pxs ? (p.len / k.pxs) * 1000 : k.min)) / speed;
      out[i] = { at: t, dur };
      // a hand overlaps its marks a little: the next starts before this one fully ends
      t += dur * (p.d ? 0.82 : 0.35) + k.gap / speed;
    });
    // a stage has a budget: a scene with many marks draws them closer together, it does not take longer
    const span = t - t0;
    const cap = BUDGET[stage] / speed;
    if (mine.length && span > cap) {
      const f = cap / span;
      for (const i of mine) {
        out[i].at = t0 + (out[i].at - t0) * f;
        out[i].dur = Math.max(90 / speed, out[i].dur * Math.max(f, 0.55));
      }
      t = t0 + cap;
    }
    for (const i of mine) out[i] = { at: Math.round(out[i].at), dur: Math.round(out[i].dur) };
  }
  return out;
}

/** The longest a stage may take, in ms. Together with the rests a scene builds in about four to five seconds. */
export const BUDGET: Record<Stage, number> = { construction: 380, colour: 620, contour: 1700, detail: 800, hatch: 460, accent: 1100 };

export const total = (parts: Part[], speed = 1) => schedule(parts, speed).reduce((m, s) => Math.max(m, s.at + s.dur), 0);
