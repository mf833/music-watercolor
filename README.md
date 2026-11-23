# MIDI Watercolor

A static web page that plays a MIDI song and paints it as a live watercolor
while it plays. A GPU fluid simulation runs underneath. Each note drops pigment
into the "water" and gives it a push, so the color flows, swirls and curls like
ink, with darker rims, grainy texture and paper showing through. Pigment slowly
fades away. Below the painting is a DAW-style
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
| Velocity (how hard the note is played) | Saturation, splat size, amount of pigment and how hard the water is pushed. Loud notes give big, deep, swirling blooms; quiet notes give small, pale ones. |
| Duration | A held note keeps feeding pigment into the same spot, stirring in a slowly turning direction, so long notes grow bigger and curl. |

Where a splat lands: the app tries 20 random spots and picks the one farthest
from recent splats, so shapes rarely overlap and colors stay clean.

## How the painting works

1. **Fluid sim** (`fluid.js`): a stable-fluids simulation on the GPU. Each frame
   it carries the pigment along with the water (advection), adds swirl
   (curl / vorticity), and keeps the water from compressing (pressure).
2. **Pigment**: each pixel stores how much pigment is there and what color it is.
3. **Watercolor display** (a shader in `fluid.js`):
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

These are the settings to try first (all at the top of `app.js`):

- `PAINT_CONFIG.swirl` (default 25): how much the water curls. Try 0 for calm
  blots, or 50+ for tight ink-in-water spirals. `PAINT_CONFIG.push` (120) sets
  how far each note shoves the paint.
- `COLOR_CONFIG.fadeSeconds` (default 4): how long pigment lasts. Higher values
  fill the page with more shapes, which then overlap more.
- `PAINT_CONFIG.edgeDarkness` (default 1.0): how much darker the rims are. 0
  turns it off; 2–3 gives strong outlines.
- `PAINT_CONFIG.splatSize` (default 0.04): how big a loud note's splat is, as a
  fraction of the canvas height.

Also available: `pigment` (how much pigment per note), `strength` (overall
darkness on screen), `granulation`, `paperTexture`, `waterDrag` (how quickly
motion settles) and `COLOR_CONFIG.overlapCap` (the darkest a paint-mode overlap
can get, or the brightest in light mode; 0 turns the cap off).

The note blocks in the timeline use the same colors.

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

- Each track uses one simple synth sound, not real General MIDI instruments.
- Very dense MIDI files (hundreds of notes sounding at once) may run slowly,
  because every splat redraws the full pigment texture.
- The timeline always fits the whole song to the window width (no zoom or scroll).
- Not included yet: audio stem input, export, editing.
