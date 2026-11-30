# MIDI Watercolor

A static web page that plays a MIDI song and paints it as a live watercolor
while it plays. A GPU fluid simulation runs underneath. Each note is one long
flowing stroke: a "brush" sweeps along a curved path, laying pigment into the
water and dragging the water with it. The color then keeps drifting, curling
and bleeding outward, with darker rims, grainy texture and paper showing
through, until it slowly fades away. Below the painting is a DAW-style
timeline with one row per track, plus mute (M) and solo (S) buttons.

No backend and no build step: just `index.html`, `style.css`, `app.js` and
`fluid.js`. It needs a browser with WebGL2 (any recent Chrome, Firefox, Safari
or Edge).
[Tone.js](https://tonejs.github.io/) (audio) and
[@tonejs/midi](https://github.com/Tonejs/Midi) (MIDI parsing) load from a CDN.

## Run it locally

Browsers block `fetch()` from `file://` pages, so the demo button needs a local
web server. From this folder, run:

```sh
python3 -m http.server 8000
```

Then open <http://localhost:8000>. Click **Bach demo** or **Load MIDI…**, then **Play**.

(Any static server works, for example `npx serve` if you have Node.)

## Controls

- **Play / Pause**, **Restart**
- **Clear canvas** wipes all paint (the song keeps playing).
- **Pause** also freezes the water.
- **Mode** toggles between:
  - **paint**: `multiply` blending on paper-white. Colors mix like pigment and get darker.
  - **light**: `lighter` (additive) blending on near-black. Colors mix like light and get brighter.

  You can switch modes mid-song; the paint on screen re-renders instantly.
- **M / S** per track: mute or solo it. Muted tracks are silent and don't paint.

## How the color mapping works

All of it lives in `COLOR_CONFIG` at the top of `app.js`:

| Music | Color |
|---|---|
| Pitch class (note number mod 12: C, C#, D, …) | Hue. 12 hues, 30° apart around the color wheel. C is red (0°), E is green (120°), G# is blue (240°). Edit the `hues` array to choose your own. |
| Octave | Lightness. Low notes are dark (`lightness.min`) and high notes are light (`lightness.max`), blended between `lowOctave` and `highOctave`. |
| Velocity (how hard the note is played) | Saturation, stroke width, amount of pigment and how strongly the stroke drags the water. Loud notes give wide, deep strokes; quiet notes give thin, pale ones. |
| Duration | Stroke length and sweep time. A held note's stroke unfolds over the whole note. Short notes get a minimum sweep (about 1.7–2.8 s at the default `flowSpeed`; loud notes sweep faster), so they're a swoosh, never a dot. The brush eases in and out, so it starts and settles gently. Held notes go further, up to 2.5× `strokeLength`. |

Where a stroke goes:
- **Each pitch has a home.** Left to right follows pitch, fitted to each
  song: its low end starts 10% of the way across and its high end 90%,
  evenly in between. The ends are the 2nd and 98th percentile of the song's
  notes, so a few stray notes can't stretch the map (notes past them clamp
  to the edges). Drums and General MIDI sound effects (programs 120–127,
  such as Bird Tweet) are left out. A song spanning under 2 octaves is
  centred and spread over less width (50% for a single pitch, 65% for one
  octave), so it isn't over-stretched. Each note number also has its own
  fixed height and curve shape.
- **Direction comes from the pitch class.** C points right and each semitone
  turns the stroke 30° further.
- **Repeats shoot outward.** If a note repeats while its last stroke is
  still visible, the new stroke starts where that one ended and carries on
  in the same direction, so repeated notes grow into a line instead of
  stacking in one spot. Once a note's last stroke has faded, it starts from
  its home again.
- **Loud notes kick harder.** A loud note's push starts at up to 1.5× and
  eases back over the first 30% of the stroke, so bursts spray outward.
- **Same song, same painting.** A tiny wobble (seeded by pitch and time)
  keeps it hand-painted, but there's no true randomness, so every replay
  lays down the same strokes.
- **Paths are smooth.** Each path is a gentle arc or an S-curve (`curviness`)
  and bounces off the canvas edges.

The note blocks in the timeline use the same colors.

## How the painting works

1. **Fluid sim** (`fluid.js`): a stable-fluids simulation on the GPU. Each frame
   it carries the pigment along with the water (advection), adds swirl
   (curl / vorticity) and gentle random currents (curl noise), keeps the water
   from compressing (pressure), and lets pigment bleed into its neighbors.
2. **Strokes**: while a note sweeps, many small soft dabs of pigment and
   velocity are laid along its path. The velocity points along the path, so the
   water flows with the stroke instead of being punched outward.
3. **Pigment**: each pixel stores how much pigment is there and what color it
   is. The amount is capped, so overlapping strokes mix colors rather than
   piling up to black.
4. **Watercolor display** (a shader in `fluid.js`):
   - **Paint mode is subtractive.** Pigment absorbs the complement of its
     color (Beer–Lambert law), so it darkens the paper like real paint and
     stays saturated instead of turning grey.
   - **Edge darkening**: near a shape's rim, more pigment is drawn, the way
     watercolor pools as it dries.
   - **Paper and granulation**: a procedural paper texture shows through, and
     pigment settles a bit more in the paper's "valleys", which gives a speckle.
   - **Ragged edges**: the line where paint stops wobbles with the paper
     grain, so edges feather instead of being smooth circles.

## Tweaking the look

All settings are at the top of `app.js`. The defaults are deliberately
generous (long, wet, busy strokes), so mostly you'll be turning things down.

| Setting | Default | What it does |
|---|---|---|
| `PAINT_CONFIG.flowSpeed` | 0.25 | Master speed for all motion: how fast strokes unfold, how hard they push the water, the random currents and the drift. It works like slow motion, so loud-vs-quiet and busy-vs-calm keep their proportions. Fade still runs in real time. 1 is the old, fast speed. |
| `PAINT_CONFIG.strokeLength` | 0.22 | A normal note's stroke length, as a fraction of the canvas width. Held notes go up to 2.5× longer. Try 0.1 for an even calmer page. |
| `PAINT_CONFIG.curviness` | 0.7 | 0 gives straight sweeps; 1 gives strong arcs and S-curves. |
| `PAINT_CONFIG.flowNoise` | 12 | Random currents that make strokes drift and feather. 0 is still water; 30+ is choppy. |
| `PAINT_CONFIG.flowPersistence` | 4 | How long the water keeps moving after a stroke (seconds at `flowSpeed` 1; a slower `flowSpeed` stretches it out). Lower it for strokes that stay where they're painted. |
| `PAINT_CONFIG.bleed` | 6 | Wet-on-wet spreading of pigment edges. 0 keeps crisp, wispy edges; 10+ is soft and blurry. |
| `COLOR_CONFIG.fadeSeconds` | 4 | How long pigment lasts. Lower values give a sparser page with less overlap. |
| `PAINT_CONFIG.swirl` | 6 | How much edges curl. High values (20+) bring back mushroom shapes. |
| `PAINT_CONFIG.edgeDarkness` | 1.0 | How much darker the rims are. 0 turns it off. |

Also available: `strokeWidth`, `pigment`, `flow` (how strongly a stroke drags
the water), `strength` (overall darkness), `granulation`, `paperTexture` and
`COLOR_CONFIG.overlapCap`.

## Credits

The fluid simulation in `fluid.js` is adapted from
[WebGL-Fluid-Simulation](https://github.com/PavelDoGreat/WebGL-Fluid-Simulation)
by Pavel Dobryakov, MIT License. The full copyright and license notice is kept
at the top of `fluid.js`.

## Demo music

`midi/bach-invention-08.mid` is J. S. Bach's Invention No. 8 in F major
(BWV 779), from the [Mutopia Project](https://www.mutopiaproject.org/), where it
is listed as **Public Domain**.

- Info page: <https://www.mutopiaproject.org/cgibin/piece-info.cgi?id=61>
- File: <https://www.mutopiaproject.org/ftp/BachJS/BWV779/bach-invention-08/bach-invention-08.mid>

## Publish on GitHub Pages

1. Create an empty repository on GitHub (for example `music-watercolor`). Don't add a README there.
2. In this folder, run:
   ```sh
   git remote add origin https://github.com/<your-username>/music-watercolor.git
   git push -u origin main
   ```
3. On GitHub, open the repo's **Settings → Pages**. Under **Build and deployment**, set
   **Source: Deploy from a branch**, **Branch: `main`**, folder **`/ (root)`**, then click **Save**.
4. Wait a minute. The site goes live at
   `https://<your-username>.github.io/music-watercolor/`.

All paths in the code are relative, so the site works under the `/music-watercolor/` sub-path.

## Phase 1 limits

- Each track plays its own General MIDI instrument (read from the file's
  program number), using sampled sounds from the free FluidR3_GM soundfont
  ([midi-js-soundfonts](https://github.com/gleitz/midi-js-soundfonts)),
  loaded from the web when a song opens. Only the instruments and octaves a
  song uses are loaded, while the status shows "loading instruments…". If a
  sound fails to load (or takes over 20 s), that track falls back to the
  simple synth and the status says so. Drum tracks always use the synth,
  because this soundfont set has no drum kit.
- Very dense MIDI files (many tracks, fast notes) will fill the page quickly
  at the default settings. Lower `strokeLength` or `fadeSeconds` for those.
- The timeline always fits the whole song to the window width (no zoom or scroll).
- Not included yet: audio stem input, export, editing.
