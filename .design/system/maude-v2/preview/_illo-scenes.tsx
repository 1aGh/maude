/**
 * _illo-scenes — the maude-v2 illustrations, drawn with `_pencil`.
 *
 * Eight scenes, one for each empty state the app has (the names match `SPOT_NAMES` in
 * apps/studio/client/v2/empty/spot-art.jsx), on one 480 × 320 sheet (3:2, twice the old 240 × 160 spot).
 * Each scene is a list of parts in the order a person would draw it; every part names the object it
 * belongs to (`of`), so an object can move as one.
 *
 * The cast is the product's own: a sheet (the artboard), stickies, the pencil, cursors, the spark.
 * `--spark` stays the AI's colour — it appears only where the AI did something.
 */
import { block, box, curve, hatch, lerp, line, oval, place, resample, rng, seg, sparkle, strokes } from "./_pencil";
import type { Part, Pt, Stage } from "./_pencil";

const PAPER = "var(--illo-paper)";
const SPARK = "var(--illo-spark)";
const C = {
  yellow: "var(--object-yellow)",
  green: "var(--object-green)",
  lilac: "var(--object-lilac)",
  coral: "var(--object-coral)",
  sky: "var(--object-sky)",
  grey: "var(--object-grey)",
};

/* ── the cast ───────────────────────────────────────────────────────────────── */

/** The canvas grid, dabbed in by hand: a few rows of soft dots that fade toward the edge. */
function dots(seed: number, rows = 5, cols = 9): Part[] {
  const r = rng(seed);
  const out: Part[] = [];
  for (let j = 0; j < rows; j++)
    for (let i = 0; i < cols; i++) {
      const [x, y] = [64 + i * 44 + (r() - 0.5) * 3, 44 + j * 58 + (r() - 0.5) * 3];
      const edge = Math.min(i, cols - 1 - i, j + 0.5, rows - 0.5 - j);
      out.push(line(seg([x, y], [x + 2.2, y + 0.8]), { w: 2.6, press: "even", opacity: edge < 1 ? 0.14 : 0.26, seed: seed + i * 7 + j * 31, stage: "construction", of: "ground" }));
    }
  return out;
}

/** A line of handwriting, too small to read. */
function scribble(a: Pt, b: Pt, seed: number, of?: string, o: { w?: number; opacity?: number; ink?: string } = {}): Part {
  const r = rng(seed);
  const n = Math.max(3, Math.round(Math.hypot(b[0] - a[0], b[1] - a[1]) / 9));
  const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  const [nx, ny] = [-(b[1] - a[1]) / l, (b[0] - a[0]) / l];
  const pts: Pt[] = Array.from({ length: n + 1 }, (_, i) => {
    const p = lerp(a, b, i / n);
    const k = (i % 2 ? 1 : -1) * (0.7 + r() * 1.3);
    return [p[0] + nx * k, p[1] + ny * k];
  });
  return line(curve(pts), { w: o.w ?? 1.7, opacity: o.opacity ?? 0.55, ink: o.ink, seed, amp: 0.3, press: "even", stage: "detail", of });
}

/** A sticky note with one corner lifting. */
function sticky(x: number, y: number, s: number, rot: number, fill: string, of: string, seed: number, o: { lines?: number; curl?: number; ink?: string } = {}): Part[] {
  const { lines = 2, curl = 0.26 } = o;
  const [tl, tr, br, bl] = box(x, y, s, s, rot);
  const a = lerp(br, tr, curl);
  const b = lerp(br, bl, curl);
  const m = lerp(a, b, 0.5);
  const fold: Pt = [m[0] + (m[0] - br[0]) * 0.5, m[1] + (m[1] - br[1]) * 0.5];
  const out: Part[] = [
    block([tl, tr, a, b, bl], fill, { of, seed }),
    block([a, fold, b], PAPER, { of, seed: seed + 1, dx: 1.5, dy: 1.5, amp: 0.4 }),
    line(seg(tl, tr, 3), { of, seed: seed + 2, twice: true }),
    line(seg(tr, a, 2), { of, seed: seed + 3 }),
    line(seg(bl, tl, 3), { of, seed: seed + 4 }),
    line(seg(b, bl, 2.5), { of, seed: seed + 5 }),
    line(curve([a, [fold[0] + 1, fold[1] + 1], b]), { of, seed: seed + 6, w: 1.9 }),
    line(curve([a, lerp(m, br, 0.35), b]), { of, seed: seed + 7, w: 1.4, opacity: 0.7, stage: "detail" }),
    hatch([a, fold, b], { of, seed: seed + 8, gap: 3.4, opacity: 0.45, angle: rot + 40 }),
  ];
  for (let i = 0; i < lines; i++) {
    const row = 0.3 + i * 0.19;
    const p = lerp(lerp(tl, bl, row), lerp(tr, br, row), 0.18);
    const q = lerp(lerp(tl, bl, row), lerp(tr, br, row), i === lines - 1 && lines > 1 ? 0.58 : 0.8);
    out.push(scribble(p, q, seed + 20 + i, of, { ink: o.ink }));
  }
  return out;
}

/** A sheet of paper — the artboard — with a dog-ear. Returns the parts and a mapper for points on the sheet (0…1). */
function sheet(x: number, y: number, w: number, h: number, rot: number, of: string, seed: number, ear = 22): { parts: Part[]; on: (u: number, v: number) => Pt } {
  const [tl, tr, br, bl] = box(x, y, w, h, rot);
  const a = lerp(tr, tl, ear / w);
  const b = lerp(tr, br, ear / h);
  const inner: Pt = [a[0] + b[0] - tr[0], a[1] + b[1] - tr[1]];
  const on = (u: number, v: number): Pt => lerp(lerp(tl, tr, u), lerp(bl, br, u), v);
  return {
    on,
    parts: [
      block([tl, a, b, br, bl], PAPER, { of, seed, dx: 4, dy: 4.5 }),
      line(seg(tl, a, 3), { of, seed: seed + 1, twice: true }),
      line(seg(b, br, 3), { of, seed: seed + 2 }),
      line(seg(br, bl, 3.5), { of, seed: seed + 3, twice: true }),
      line(seg(bl, tl, 3), { of, seed: seed + 4 }),
      line(resample([a, inner, b]), { of, seed: seed + 5, w: 1.9 }),
      line(seg(a, b, 0), { of, seed: seed + 6, w: 1.5, opacity: 0.8, stage: "detail" }),
      hatch([a, inner, b], { of, seed: seed + 7, gap: 3.2, opacity: 0.5, angle: rot - 40 }),
    ],
  };
}

/** The pointer. `fill` says whose it is (a person's colour, or the spark for the AI). */
function cursor(x: number, y: number, k: number, rot: number, fill: string, of: string, seed: number): Part[] {
  const shape: Pt[] = ([[0, 0], [0, 17.5], [4.4, 13.4], [7.6, 20], [10.6, 18.6], [7.5, 12.2], [13.4, 12]] as Pt[]).map(([px, py]) => [px * k, py * k]);
  const p = place(shape, [0, 0], rot, x, y);
  return [block(p, fill, { of, seed, dx: 1.5, dy: 2, amp: 0.4 }), ...strokes(p, { of, seed: seed + 1, w: 2, over: 0.8, amp: 0.3 })];
}

/** The pencil, lying with its tip at (tx, ty) and its body running off at `rot` degrees. */
function pencil(tx: number, ty: number, L: number, rot: number, of: string, seed: number): Part[] {
  const T = (p: Pt[]) => place(p, [0, 0], rot, tx, ty);
  const h = 6.5;
  const [cone, fer, era] = [20, L - 18, L - 11];
  return [
    block(T([[cone, -h], [fer, -h], [fer, h], [cone, h]]), C.yellow, { of, seed, dx: 2, dy: 2.5 }),
    block(T([[0, 0], [cone, -h], [cone, h]]), PAPER, { of, seed: seed + 1, dx: 1.5, dy: 2, amp: 0.3 }),
    block(T([[era, -h], [L, -h + 1], [L, h - 1], [era, h]]), C.coral, { of, seed: seed + 2, dx: 2, dy: 2.5, amp: 0.4 }),
    block(T([[fer, -h], [era, -h], [era, h], [fer, h]]), C.grey, { of, seed: seed + 3, dx: 2, dy: 2.5, amp: 0.3 }),
    line(T(seg([cone, -h], [fer, -h], 1)), { of, seed: seed + 4, twice: true }),
    line(T(seg([cone, h], [fer, h], 1)), { of, seed: seed + 5, twice: true }),
    line(T(seg([0.5, 0], [cone, -h], 1)), { of, seed: seed + 6, w: 2 }),
    line(T(seg([0.5, 0], [cone, h], 1)), { of, seed: seed + 7, w: 2 }),
    line(T(curve([[cone, -h], [cone + 4, -h / 2], [cone, 0], [cone + 4, h / 2], [cone, h]])), { of, seed: seed + 8, w: 1.6, amp: 0.2 }),
    line(T(seg([fer, -h - 0.5], [fer, h + 0.5], 0.5)), { of, seed: seed + 9, w: 1.8 }),
    line(T(seg([era, -h - 0.5], [era, h + 0.5], 0.5)), { of, seed: seed + 10, w: 1.8 }),
    line(T(curve([[era, -h], [L - 1, -h + 1], [L + 2.5, 0], [L - 1, h - 1], [era, h]])), { of, seed: seed + 11, w: 2, amp: 0.3 }),
    block(T([[0, 0], [6.5, -2.2], [6.5, 2.2]]), "var(--illo-ink)", { of, seed: seed + 12, dx: 0, dy: 0, amp: 0.1, stage: "detail" }),
    line(T(seg([cone + 6, -1.6], [fer - 5, -1.6], 0)), { of, seed: seed + 13, w: 1.3, opacity: 0.45, stage: "detail" }),
    hatch(T([[cone, 1.5], [fer, 1.5], [fer, h], [cone, h]]), { of, seed: seed + 14, gap: 4.5, opacity: 0.32, angle: rot + 62 }),
  ];
}

/** A shadow on the ground: hatching inside a flat oval. It is what makes an object sit. */
function shadow(cx: number, cy: number, rx: number, ry: number, seed: number, of = "ground"): Part {
  return hatch(oval(cx, cy, rx, ry, 0, 1), { of, seed, gap: 4.6, opacity: 0.3, angle: -24, w: 1.3 });
}

/** A closed, loosely drawn outline through control points. */
function loop(ctrl: Pt[], o: Parameters<typeof line>[1] = {}): Part {
  const p = curve(ctrl, true);
  return line([...p, p[0], p[1]], o);
}

/** A few quick strokes radiating from a point — emphasis. */
function rays(cx: number, cy: number, from: number, to: number, angles: number[], seed: number, o: { ink?: string; w?: number; of?: string; stage?: Stage } = {}): Part[] {
  return angles.map((deg, i) => {
    const a = (deg * Math.PI) / 180;
    return line(seg([cx + Math.cos(a) * from, cy + Math.sin(a) * from], [cx + Math.cos(a) * to, cy + Math.sin(a) * to]), {
      seed: seed + i * 5, w: o.w ?? 2, press: "flick", ink: o.ink, stage: o.stage ?? "accent", of: o.of, amp: 0.3,
    });
  });
}

/** A crumpled ball of paper. */
function ball(cx: number, cy: number, r: number, of: string, seed: number): Part[] {
  const rr = rng(seed);
  const n = 9;
  const rim: Pt[] = Array.from({ length: n }, (_, i) => {
    const a = (i / n) * Math.PI * 2 + rr() * 0.3;
    const k = r * (0.78 + rr() * 0.34);
    return [cx + Math.cos(a) * k, cy + Math.sin(a) * k];
  });
  return [
    block(rim, PAPER, { of, seed, dx: 2, dy: 2.5, amp: 0.5 }),
    ...strokes(rim, { of, seed: seed + 1, w: 1.9, over: 1.2, amp: 0.4 }),
    line(resample([rim[0], [cx + r * 0.1, cy - r * 0.15], rim[4]]), { of, seed: seed + 40, w: 1.3, opacity: 0.7, stage: "detail" }),
    line(resample([rim[2], [cx - r * 0.2, cy + r * 0.1], rim[6]]), { of, seed: seed + 41, w: 1.3, opacity: 0.6, stage: "detail" }),
    line(resample([rim[7], [cx + r * 0.25, cy + r * 0.2]]), { of, seed: seed + 42, w: 1.2, opacity: 0.6, stage: "detail" }),
    hatch([rim[2], rim[3], rim[4], rim[5], [cx, cy]], { of, seed: seed + 43, gap: 3.6, opacity: 0.35 }),
  ];
}

/** A dashed path: the trail something left. */
function trail(ctrl: Pt[], seed: number, of?: string, o: { ink?: string; opacity?: number; dash?: number; gap?: number } = {}): Part[] {
  const p = curve(ctrl, false, 4);
  const { dash = 4, gap = 3 } = o;
  const out: Part[] = [];
  for (let i = 0, k = 0; i + dash < p.length; i += dash + gap, k++)
    out.push(line(p.slice(i, i + dash + 1), { seed: seed + k * 3, w: 1.9, press: "flick", opacity: o.opacity ?? 0.6, ink: o.ink, stage: "detail", of, amp: 0.3 }));
  return out;
}

/* ── the scenes ─────────────────────────────────────────────────────────────── */

/** Empty canvas — the first line is already on the sheet, and the pencil is still warm. */
function canvas(): Part[] {
  const sh = sheet(132, 46, 214, 172, -4, "sheet", 100);
  return [
    ...dots(1),
    shadow(250, 236, 128, 9, 2),
    ...sticky(46, 146, 78, -10, C.yellow, "note-a", 200),
    ...sh.parts,
    line(curve([sh.on(0.14, 0.62), sh.on(0.24, 0.3), sh.on(0.38, 0.66), sh.on(0.5, 0.36), sh.on(0.62, 0.56), sh.on(0.74, 0.4)]), { of: "mark", seed: 300, w: 3.2, press: "lean", twice: true, stage: "accent" }),
    ...pencil(sh.on(0.745, 0.4)[0], sh.on(0.745, 0.4)[1], 132, -38, "pencil", 400),
    ...sticky(356, 206, 60, 9, C.sky, "note-b", 500, { lines: 1 }),
    ...rays(sh.on(0.14, 0.62)[0] - 4, sh.on(0.14, 0.62)[1] + 2, 9, 19, [150, 195, 240], 600),
  ];
}

/** AI is ready — the spark has just put a first draft on the sheet. */
function ai(): Part[] {
  const sh = sheet(140, 62, 204, 166, 3, "sheet", 110);
  const q = (u: number, v: number, w: number, h: number): Pt[] => [sh.on(u, v), sh.on(u + w, v), sh.on(u + w, v + h), sh.on(u, v + h)];
  return [
    ...dots(11),
    shadow(246, 246, 122, 9, 12),
    ...sticky(58, 78, 70, -8, C.lilac, "note-a", 210, { lines: 2 }),
    ...sh.parts,
    block(q(0.1, 0.12, 0.62, 0.3), C.coral, { of: "draft", seed: 310, dx: 2, dy: 2.5, opacity: 0.75 }),
    ...strokes(q(0.1, 0.12, 0.62, 0.3), { of: "draft", seed: 311, ink: SPARK, w: 2, stage: "detail" }),
    scribble(sh.on(0.1, 0.56), sh.on(0.7, 0.56), 320, "draft", { ink: SPARK, opacity: 0.9, w: 2 }),
    scribble(sh.on(0.1, 0.68), sh.on(0.52, 0.68), 321, "draft", { ink: SPARK, opacity: 0.9, w: 2 }),
    ...strokes(q(0.1, 0.8, 0.24, 0.1), { of: "draft", seed: 330, ink: SPARK, w: 1.8, stage: "detail", over: 1.5 }),
    ...trail([[392, 70], [372, 120], [352, 160], [318, 184]], 340, "spark", { ink: SPARK, opacity: 0.75 }),
    ...cursor(304, 184, 1.5, -6, SPARK, "cursor", 350),
    ...sparkle(402, 58, 22, { seed: 360, w: 3.2, of: "spark" }),
    ...sparkle(432, 98, 8, { seed: 364, w: 2, of: "spark" }),
    ...sparkle(374, 34, 6, { seed: 368, w: 1.8, of: "spark" }),
  ];
}

/** No results — nothing here but the grid, looked at very closely. */
function none(): Part[] {
  const lens = oval(214, 142, 60, 58, -2.4, 1.07, -0.2);
  const big: Part[] = [];
  for (let j = 0; j < 3; j++)
    for (let i = 0; i < 3; i++)
      big.push(line(oval(184 + i * 30, 112 + j * 30, 3.2, 3, 0, 1.2), { of: "lens", seed: 700 + i + j * 3, w: 2.4, press: "even", opacity: 0.5, stage: "detail", amp: 0.2 }));
  return [
    ...dots(21),
    shadow(262, 262, 96, 8, 22),
    ...sticky(360, 66, 64, 13, C.coral, "note-a", 220, { lines: 2 }),
    block(oval(214, 142, 58, 56, 0, 1), C.sky, { of: "lens", seed: 230, dx: 3, dy: 4, opacity: 0.55, sharp: false }),
    line(lens, { of: "lens", seed: 231, w: 3, twice: true, press: "even" }),
    line(oval(214, 142, 50, 48, -2.6, 0.2, -0.2), { of: "lens", seed: 232, w: 2, opacity: 0.6, stage: "detail" }),
    ...big,
    block([[254, 188], [264, 178], [326, 240], [314, 252]], C.grey, { of: "lens", seed: 240, dx: 2, dy: 3 }),
    line(seg([256, 187], [318, 249], 1), { of: "lens", seed: 241, w: 2.4, twice: true }),
    line(seg([266, 177], [328, 239], 1), { of: "lens", seed: 242, w: 2.4 }),
    line(curve([[318, 249], [327, 249], [328, 239]]), { of: "lens", seed: 243, w: 2.2 }),
    hatch([[258, 186], [266, 178], [326, 240], [316, 250]], { of: "lens", seed: 244, gap: 5, opacity: 0.4, angle: 45 }),
    line(curve([[118, 76], [124, 62], [140, 60], [147, 72], [137, 84], [133, 96]]), { of: "ask", seed: 250, w: 3, press: "lean", stage: "accent" }),
    line(oval(133, 108, 2.2, 2.2, 0, 1.3), { of: "ask", seed: 251, w: 2.6, press: "even", stage: "accent", amp: 0.1 }),
  ];
}

/** No comments yet — two people about to talk. */
function comment(): Part[] {
  const a: Pt[] = [[92, 70], [176, 62], [256, 68], [272, 92], [270, 150], [252, 174], [168, 178], [150, 180], [116, 214], [124, 178], [100, 172], [80, 150], [78, 96]];
  const b: Pt[] = [[236, 148], [310, 142], [384, 148], [400, 170], [398, 220], [380, 240], [366, 242], [376, 274], [334, 244], [252, 244], [230, 224], [226, 172]];
  return [
    ...dots(31),
    block(curve(a, true, 8), C.yellow, { of: "bubble-a", seed: 400, sharp: false }),
    loop(a, { of: "bubble-a", seed: 401, w: 2.6, twice: true }),
    scribble([108, 98], [240, 96], 410, "bubble-a"),
    scribble([108, 118], [228, 116], 411, "bubble-a"),
    scribble([108, 138], [184, 137], 412, "bubble-a"),
    block(curve(b, true, 8), C.lilac, { of: "bubble-b", seed: 420, sharp: false }),
    loop(b, { of: "bubble-b", seed: 421, w: 2.6, twice: true }),
    ...[0, 1, 2].map((i) => block(oval(284 + i * 28, 194 + (i === 1 ? -3 : 0), 6, 6, 0, 1), "var(--illo-ink)", { of: "bubble-b", seed: 430 + i, dx: 0, dy: 0, amp: 0.5, stage: "detail" as Stage, sharp: false })),
    ...rays(286, 52, 10, 22, [-110, -78, -46], 440),
    ...cursor(404, 96, 1.25, 8, C.green, "cursor", 450),
  ];
}

/** No images — a picture waiting to be dropped in. */
function image(): Part[] {
  const back = box(190, 62, 176, 150, 10);
  const sh = sheet(118, 60, 208, 176, -5, "photo", 500, 0.01);
  const pic = (u: number, v: number) => sh.on(0.08 + u * 0.84, 0.08 + v * 0.66);
  const frame: Pt[] = [pic(0, 0), pic(1, 0), pic(1, 1), pic(0, 1)];
  const hill: Pt[] = [pic(0, 1), pic(0, 0.72), pic(0.2, 0.46), pic(0.36, 0.7), pic(0.58, 0.3), pic(0.8, 0.62), pic(1, 0.5), pic(1, 1)];
  const sun = pic(0.8, 0.22);
  const tape = (c: Pt, rot: number, seed: number): Part[] => {
    const t = box(c[0] - 21, c[1] - 7, 42, 14, rot);
    return [block(t, C.yellow, { of: "tape", seed, dx: 1.5, dy: 2, opacity: 0.85 }), ...strokes(t, { of: "tape", seed: seed + 1, w: 1.6, over: 1, opacity: 0.8 })];
  };
  return [
    ...dots(41),
    shadow(226, 254, 124, 9, 42),
    block(back, C.coral, { of: "back", seed: 510 }),
    ...strokes(back, { of: "back", seed: 511 }),
    ...sh.parts.slice(0, 5),
    block(frame, C.sky, { of: "photo", seed: 520, dx: 2, dy: 2.5 }),
    block(hill, C.green, { of: "photo", seed: 521, dx: 2, dy: 2.5 }),
    block(oval(sun[0], sun[1], 13, 13, 0, 1), C.yellow, { of: "photo", seed: 522, dx: 2, dy: 2.5, sharp: false }),
    ...strokes(frame, { of: "photo", seed: 530, w: 2, over: 2 }),
    line(resample(hill.slice(1, 7)), { of: "photo", seed: 540, w: 2.4, twice: true }),
    line(oval(sun[0], sun[1], 13, 13, -1, 1.08), { of: "photo", seed: 541, w: 2 }),
    hatch([pic(0.36, 0.7), pic(0.58, 0.3), pic(0.8, 0.62), pic(0.7, 1), pic(0.44, 1)], { of: "photo", seed: 542, gap: 4.4, opacity: 0.36 }),
    scribble(sh.on(0.2, 0.86), sh.on(0.66, 0.86), 550, "photo"),
    ...tape(sh.on(0.1, 0.0), -38, 560),
    ...tape(sh.on(0.92, 0.02), 34, 564),
    ...rays(sun[0], sun[1], 19, 28, [-150, -110, -70, -30, 10], 570, { w: 1.7, stage: "detail" }),
  ];
}

/** All done — the pile is ticked off. */
function done(): Part[] {
  const bits: Part[] = [];
  const r = rng(77);
  const inks = [C.coral, C.sky, C.lilac, C.yellow, C.green];
  const spots: [number, number, number][] = [[98, 78, 40], [76, 150, -20], [120, 214, 70], [372, 70, -50], [404, 140, 15], [366, 222, -70], [300, 44, 30], [168, 46, -35], [412, 196, 60], [58, 104, 80]];
  spots.forEach(([x, y, deg], i) => {
    const a = (deg * Math.PI) / 180;
    const l = 8 + r() * 8;
    bits.push(line(curve([[x, y], [x + Math.cos(a) * l * 0.5 + 2, y + Math.sin(a) * l * 0.5 - 2], [x + Math.cos(a) * l, y + Math.sin(a) * l]]), { seed: 800 + i, w: 4.2, press: "flick", ink: inks[i % inks.length], stage: "accent", of: "confetti", amp: 0.2 }));
  });
  return [
    ...dots(51),
    shadow(246, 240, 84, 8, 52),
    ...sticky(182, 112, 104, -9, C.yellow, "pile-c", 600, { lines: 0, curl: 0.16 }).slice(0, 7),
    ...sticky(196, 100, 104, 6, C.sky, "pile-b", 620, { lines: 0, curl: 0.16 }).slice(0, 7),
    ...sticky(188, 90, 108, -2, C.green, "pile-a", 640, { lines: 0, curl: 0.22 }),
    line(curve([[212, 142], [222, 152], [236, 172], [252, 148], [282, 108]]), { of: "tick", seed: 660, w: 6.5, press: "lean", twice: true, stage: "accent" }),
    ...bits,
  ];
}

/** Offline — the work is on its way, it just has not landed yet. */
function offline(): Part[] {
  const [N, L, F, K, R]: Pt[] = [[334, 100], [168, 138], [236, 168], [224, 214], [262, 176]];
  const cloud = (cx: number, cy: number, k: number, of: string, seed: number): Part[] => {
    const c: Pt[] = ([[-46, 8], [-40, -8], [-22, -12], [-10, -28], [14, -26], [24, -10], [42, -8], [48, 8], [30, 18], [-28, 18]] as Pt[]).map(([x, y]) => [cx + x * k, cy + y * k]);
    return [block(curve(c, true, 8), PAPER, { of, seed, sharp: false }), loop(c, { of, seed: seed + 1, w: 2.2 }), hatch(c.slice(6), { of, seed: seed + 2, gap: 4, opacity: 0.3, angle: -20 })];
  };
  return [
    ...dots(61),
    ...cloud(112, 84, 0.9, "cloud-a", 900),
    ...trail([[52, 250], [104, 262], [150, 232], [136, 196], [110, 208], [128, 240], [176, 226], [214, 196]], 910, "trail"),
    block([N, L, F], PAPER, { of: "plane", seed: 920 }),
    block([N, F, K], C.sky, { of: "plane", seed: 921 }),
    block([N, F, R], C.grey, { of: "plane", seed: 922, dx: 2, dy: 3 }),
    line(seg(L, N, 2), { of: "plane", seed: 930, w: 2.6, twice: true }),
    line(seg(L, F, 2), { of: "plane", seed: 931 }),
    line(seg(F, K, 2), { of: "plane", seed: 932 }),
    line(seg(K, N, 2), { of: "plane", seed: 933, w: 2.4, twice: true }),
    line(seg(F, N, 0), { of: "plane", seed: 934, w: 1.7, opacity: 0.8 }),
    line(seg(F, R, 1), { of: "plane", seed: 935, w: 1.8 }),
    line(seg(R, lerp(F, N, 0.42), 0), { of: "plane", seed: 936, w: 1.6, opacity: 0.8 }),
    hatch([N, F, K], { of: "plane", seed: 940, gap: 5, opacity: 0.34, angle: -18 }),
    ...cloud(382, 214, 1.15, "cloud-b", 950),
    ...rays(346, 94, 8, 20, [-40, -8, 24], 960, { w: 2 }),
  ];
}

/** Trash — thrown away lightly, and still there if you want it back. */
function trash(): Part[] {
  const body: Pt[] = [[182, 124], [300, 124], [286, 250], [196, 250]];
  return [
    ...dots(71),
    shadow(246, 258, 86, 9, 72),
    ...ball(226, 108, 22, "ball-in", 1000),
    ...ball(262, 112, 15, "ball-in", 1010),
    block(body, C.grey, { of: "bin", seed: 1020, opacity: 0.6 }),
    hatch(body, { of: "bin", seed: 1021, gap: 13, opacity: 0.55, angle: 62, w: 1.5, stage: "detail" }),
    hatch(body, { of: "bin", seed: 1022, gap: 13, opacity: 0.55, angle: -62, w: 1.5, stage: "detail" }),
    line(oval(241, 124, 61, 12, -3, 1.05), { of: "bin", seed: 1030, w: 2.8, twice: true, press: "even" }),
    line(seg([181, 126], [195, 250], 1), { of: "bin", seed: 1031, w: 2.6, twice: true }),
    line(seg([301, 126], [287, 250], 1), { of: "bin", seed: 1032, w: 2.6 }),
    line(curve([[195, 250], [218, 259], [241, 261], [264, 259], [287, 250]]), { of: "bin", seed: 1033, w: 2.6 }),
    ...ball(346, 244, 17, "ball-out", 1040),
    ...trail([[300, 96], [330, 62], [372, 60], [394, 92]], 1050, "arc", { opacity: 0.55 }),
    ...ball(402, 116, 14, "ball-air", 1060),
    ...sticky(72, 190, 62, -14, C.yellow, "note-a", 1070, { lines: 1 }),
  ];
}

export type SceneName = "canvas" | "ai" | "none" | "comment" | "image" | "done" | "offline" | "trash";

export const SCENES: { name: SceneName; title: string; line: string; feeling: string; build: () => Part[] }[] = [
  { name: "canvas", title: "Empty canvas", line: "Your canvas is ready. Ask AI for a first draft, or start drawing.", feeling: "An invitation — someone has just started", build: canvas },
  { name: "ai", title: "AI is ready", line: "Describe it in a sentence. AI puts a first draft on the canvas.", feeling: "A small surprise — it is already there", build: ai },
  { name: "none", title: "No results", line: "Nothing called “pricng”. Try another word, or ask AI to find it.", feeling: "Curious, not sorry", build: none },
  { name: "comment", title: "No comments yet", line: "Select anything and press C to leave the first one.", feeling: "A conversation about to begin", build: comment },
  { name: "image", title: "No images", line: "Drop a picture here, or ask AI to make one.", feeling: "Something worth keeping", build: image },
  { name: "done", title: "All done", line: "Every comment is resolved.", feeling: "Relief, and a little pride", build: done },
  { name: "offline", title: "Offline", line: "Queued — sends when this Mac is online.", feeling: "Calm — it is on its way", build: offline },
  { name: "trash", title: "Trash", line: "Nothing in the trash. Things you move here stay until you clear them out.", feeling: "Light — nothing is lost", build: trash },
];

export const scene = (name: SceneName): Part[] => (SCENES.find((s) => s.name === name) ?? SCENES[0]).build();
