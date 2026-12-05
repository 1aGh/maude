# maude-v2 — motion, illustration, sound and touch

How things move in Maude, how an illustration is taken apart and built in order, and what sound and
haptics add. The first part describes what ships. Parts 2–6 are the result of the illustration spike
(canvas `ui/17 Illustrations`, boards 6–8) and say plainly what is built and what is not.

| Layer | Runs on | Status |
| --- | --- | --- |
| 1 · Chrome motion | CSS tokens | Shipped in the app and on the site |
| 2 · Illustration build | `preview/_pencil.tsx` + CSS | Built in the design system; not yet in the app or site |
| 3 · Orchestration | GSAP timeline | Specified here; `gsap` is not a dependency yet |
| 4 · Sound | Web Audio | Specified here; nothing plays today |
| 5 · Haptics | macOS trackpad, phone vibration | Specified here; nothing fires today |

## 1 · Chrome motion (shipped)

Chrome is everything that is not a drawing: panels, sheets, menus, rows, toasts.

| Token | Value | Used for |
| --- | --- | --- |
| `--dur-flip` | 120 ms | Hover, press, a switch, a colour change |
| `--dur-soft` | 160 ms | Tooltips, small fades, a menu opening |
| `--dur-panel` | 220 ms | Panels, sheets, the command palette |
| `--dur-route` | 280 ms | Moving between views. Nothing in chrome is slower |
| `--dur-spring` | 420 ms | The one spring: a sticky note landing |
| `--ease-out` | — | Everything that enters or answers the pointer, panels included |
| `--ease-in-out` | — | Something that moves from A to B and stays on screen |
| `--ease-spring` | — | Only with `--dur-spring` |

Rules:

1. Feedback starts within one frame. Chrome motion ends within 280 ms.
2. Animate `transform` and `opacity` only. Never width, height, top or left.
3. One thing moves at a time. A list staggers by 24–48 ms, to at most six rows.
4. Leaving is faster than arriving: exits use `--dur-flip` or `--dur-soft`.
5. Reduced motion collapses every duration to 1 ms. Nothing is hidden, it just stops travelling.

Known drift, to fix in code rather than document around:

- `apps/studio/client/v2/link-server/link-server.css` uses `--dur-fast`, which does not exist. Use `--dur-flip`.
- The side panel (`floating-panels.css`) animates `width`, and the inspector `grid-template-rows`. Both break rule 2.
- The site's keyframes (`site/`) use literal seconds. They should read the same tokens.
- Chrome uses CSS and the `motion` package. GSAP is for drawings only (part 3).

## 2 · An illustration, taken apart

A scene is not a picture that fades in. It is an ordered list of marks, in the order a person would
draw them. That order is the animation, so there is nothing separate to keep in sync.

Every mark (`Part`) carries two labels:

- **`stage`** — when it is drawn, and at what tempo.
- **`of`** — the object it belongs to (`note-1`, `pencil`, `sheet`, `spark`). After the build, the
  object is what moves, answers the pointer and makes a sound.

### The six stages

| # | Stage | What it is | Tempo | Budget |
| --- | --- | --- | --- | --- |
| 1 | `construction` | The dot grid, dabbed in | 900 px/s | 380 ms |
| 2 | `colour` | Flat blocks settle from up-left, one object at a time | 260 ms each | 620 ms |
| 3 | `contour` | The outline of each object, at the speed of a hand | 620 px/s | 1700 ms |
| 4 | `detail` | Handwriting, creases, small things | 520 px/s | 800 ms |
| 5 | `hatch` | Shading breathes in; objects get weight | 320 ms each | 460 ms |
| 6 | `accent` | The one mark the scene is about | 380 px/s | 1100 ms |

A line takes as long as its length divided by the tempo, so a long line is slow and a tick is quick.
A stage with many marks draws them closer together instead of taking longer (the budget). With the
rests between stages, every scene builds in about five to six seconds.

### How to take a new drawing apart

1. **Name the objects.** Three to six. Each must be able to move on its own.
2. **Order them back to front.** That is the paint order, so nearer objects cover farther ones.
3. **Pick the punchline.** One mark, or one object, that the scene is about. It is the only `accent`.
4. **Split every object into its marks:** colour block, outline strokes (each side of a box is its
   own stroke), details, hatching.
5. **Give each mark its stage.** Do not invent stages; a mark that fits none is not needed.
6. **Check it still reads at each stage.** After `colour` the eye should know the shape of the
   scene; after `contour`, what it is; after `accent`, what it means.

### The line itself

Five things a hand does that a shape does not. They are rules of the drawing code, so a new scene
gets them without anyone redrawing by feel.

1. **Pressure.** A line is a filled ribbon, not a stroke: it lands light, settles, lifts off thin.
2. **The hand.** Slow drift across the line, never jitter on every point. Lines that matter are gone
   over twice.
3. **Corners.** A box is four strokes. Each overshoots; none meets the next exactly.
4. **Shade.** Weight comes from hatching: uneven spacing, a flick at the end, stopping short of the
   edge.
5. **Colour.** Flat colour sits under the line and a little off it, like the second plate of a print.

Fixed: token colours only (ink is `--fg-0`, colour is the sticky palette, the spark is the AI's and
appears only where the AI did something). Drawings are deterministic — the same seed gives the same
picture in the app and in an export. Both themes come from the same drawing.

## 3 · The score — where the feeling comes from

Tempo is the feeling. Every scene has the same seven beats; what changes is how long each lasts and
what the punchline is.

| Beat | What happens | Why |
| --- | --- | --- |
| 0 · Stillness | 150–300 ms of almost nothing; only the grid | Without the quiet, nothing reads as an arrival |
| 1 · Anticipation | Colour settles first, with no lines | The eye gets a shape and a question |
| 2 · The work | Contour, object by object, back to front, at one speed | A hand never draws everything at once |
| 3 · Release | Detail and shading arrive quicker and overlap | The scene gets heavy and real |
| 4 · The held beat | 260 ms of nothing before the accent | This pause is where the feeling is made |
| 5 · The punchline | One mark, drawn slower and with pressure | The reason for the scene |
| 6 · Alive | The line boils (three takes, 7 fps); objects answer the pointer | It stays a drawing, not a file |

To change the feeling, change the beats, not the drawing:

| Feeling | Stillness | Work | Held beat | Punchline |
| --- | --- | --- | --- | --- |
| Invitation (empty canvas) | Long | Calm, even | Normal | Slow first line of the pencil |
| Surprise (AI is ready) | Short | Quick | Long | Spark lands hard, then colour leaves it |
| Relief (all done) | Normal | Calm | Short | The tick in one stroke, then confetti |
| Calm (offline) | Long | Slow | None | The plane's trail, drawn last and slowly |

| Scene | Punchline | After the build |
| --- | --- | --- |
| Empty canvas | The pencil's first line, then three rays | Pencil lifts on hover; notes tilt |
| AI is ready | The spark, then the draft in the spark's colour | Spark turns; the cursor steps aside |
| No results | The question mark, written last | The lens follows the pointer a few px |
| No comments yet | Three dots in the second bubble, one by one | Bubbles lean toward each other |
| No images | Two pieces of tape, pressed on | The photo straightens on hover |
| All done | The tick in one stroke, then confetti outward | The pile fans out on hover |
| Offline | The plane, nose drawn last | The plane drifts 10 px along its heading |
| Trash | The ball in the air and its arc | A ball hops on hover |

## 4 · Orchestration with GSAP

Two ways to play the same score. Both read `schedule(parts)`, which returns `{ at, dur }` in
milliseconds for every mark.

| | CSS (built) | GSAP timeline (to build) |
| --- | --- | --- |
| How | `--at` and `--for` on each mark, keyframes in `_pencil.css` | One `gsap.timeline()` per scene |
| Good for | Empty states in the app: play once, then idle | Site, marketing, anything tied to scroll, sound or another scene |
| Can it scrub, reverse, pause? | No | Yes |
| Cost | Nothing | `gsap` core, about 25 kB gzipped; free for commercial use |

Use GSAP when at least one of these is true: the scene follows scroll; it must be in step with
sound; two or more scenes play as a sequence; the user can replay or scrub it; it is rendered frame
by frame for video. Otherwise use the CSS build. Chrome never uses GSAP.

### Shape of a scene timeline

```ts
const sch = schedule(parts);                      // the same numbers the CSS build uses
const tl = gsap.timeline({ paused: true, defaults: { ease: "power2.out" } });

ORDER.forEach((stage) => tl.addLabel(stage, firstAt(stage) / 1000));

parts.forEach((part, i) => {
  const at = sch[i].at / 1000, dur = sch[i].dur / 1000;
  if (part.d) tl.fromTo(mask(i), { strokeDashoffset: 1 }, { strokeDashoffset: 0, duration: dur, ease: "power1.inOut" }, at);
  else tl.from(node(i), { autoAlpha: 0, x: -5, y: -7, scale: 0.97, duration: dur }, at);
});

tl.addLabel("held", "accent-=0.26")               // beat 4: sound and haptics hang on these labels
  .addLabel("alive", ">")
  .call(() => startBoil(svg), [], "alive");
```

Rules:

1. **Labels are the contract.** `construction`, `colour`, `contour`, `detail`, `hatch`, `held`,
   `accent`, `alive`. Sound, haptics and a parent timeline hang on labels, never on seconds.
2. **One timeline per scene; a master timeline for a sequence.** A page or a film nests them:
   `master.add(sceneA, 0).add(sceneB, "-=0.4")`. Scenes overlap by 300–500 ms so the page never
   stands still between two drawings.
3. **Mood is `timeScale`, plus the two rests.** Marketing plays at 0.85; an in-app answer at 1.25.
   Do not re-time individual marks.
4. **Scroll:** `ScrollTrigger` scrubs the timeline between `construction` and `accent`; `alive`
   starts only when the scene is fully in view and stops when it leaves.
5. **After the build**, pointer answers are short tweens on the `of` group (`quickTo`), 420 ms on the
   spring. The boil is a stepped swap of three filters, not a tween.
6. **Reduced motion:** `tl.progress(1)` at once, no boil, pointer answers off.
7. **Video:** drive the timeline with `tl.time(frame / fps)` so an export is frame-exact.

## 5 · Sound

Sound is the pencil, the paper and one small reward. It is quiet, short, and never the only signal.

| Name | When (label) | What it is | Length |
| --- | --- | --- | --- |
| `pencil.scratch` | `contour` → `detail`, while a line is being drawn | Filtered noise, louder with line speed | As long as the line |
| `paper.settle` | `colour`, once per object | A soft low tap | 60 ms |
| `tape.press` | The tape in "No images" | Two short clicks | 40 ms each |
| `tick` | `accent` in "All done" | One dry tick, then a breath | 120 ms |
| `chime.spark` | `accent` where the AI did something | Two soft notes, a fifth apart | 380 ms |
| `crumple` | "Trash" | A short, quiet crumple | 200 ms |

Rules:

1. **Off by default in the app.** One setting, "Sounds", in Preferences. On the site, sound starts
   only after the visitor presses something that says it will play.
2. Synthesised with Web Audio; no audio files to load. Peak no louder than −18 dBFS.
3. One voice at a time per scene. A new sound ducks the scratch, it does not stack on it.
4. Loops never make sound. The boil is silent.
5. Sound never carries meaning alone: every sound has a visible mark at the same label.
6. Reduced motion does not mute; the Sounds setting and the system mute do.

## 6 · Haptics

One tap per scene at most, on the punchline. Haptics confirm; they never decorate.

| Pattern | Where | macOS trackpad | Phone (web) |
| --- | --- | --- | --- |
| Land | The `accent` label of a scene | `levelChange` | `vibrate(8)` |
| Snap | An object meets a guide or the grid on the canvas | `alignment` | — |
| Refuse | An action that cannot happen (drop on a locked canvas) | `generic`, twice | `vibrate([10, 40, 10])` |

Rules:

1. Desktop goes through the shell (`NSHapticFeedbackManager`), so only the Mac app has it. Safari on
   iPhone has no vibration; nothing may depend on it.
2. Never during a drag more often than once per 80 ms.
3. Its own switch, "Haptic feedback", separate from "Sounds". On by default on a Mac, because the
   system already lets people turn trackpad feedback off.

## 7 · What to build next

1. Replace the eight spot files in `assets/organic/` and the app's `spot-art.jsx` with scenes from
   `preview/_illo-scenes.tsx`, using the CSS build.
2. Add `gsap` to `apps/studio` and `site`; write `sceneTimeline(parts)` next to `schedule()`.
3. Put the "Empty canvas" scene in the site hero with a scroll-scrubbed timeline.
4. A Web Audio module with the six sounds, and the "Sounds" setting.
5. The shell command for haptics, and the three patterns.
