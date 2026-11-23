# MIDI Watercolor

A static web page that plays a MIDI song and paints it as a live watercolor
while it plays. Each note puts down soft, transparent, ragged blobs of color;
the painting builds up over the whole song. Below the painting is a DAW-style
timeline with one row per track, plus mute (M) and solo (S) buttons.

No backend and no build step: just `index.html`, `style.css` and `app.js`.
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
- **Clear canvas** wipes the painting (the song keeps playing).
- **Mode** toggles between:
  - **paint**: `multiply` blending on paper-white. Colors mix like pigment and get darker.
  - **light**: `lighter` (additive) blending on near-black. Colors mix like light and get brighter.

  Switching modes clears the canvas.
- **M / S** per track: mute or solo it. Muted tracks are silent and don't paint.

## How the color mapping works

All of it lives in `COLOR_CONFIG` at the top of `app.js`:

| Music | Color |
|---|---|
| Pitch class (note number mod 12: C, C#, D, …) | Hue. 12 hues, 30° apart around the color wheel. C is red (0°), E is green (120°), G# is blue (240°). Edit the `hues` array to choose your own. |
| Octave | Lightness. Low notes are dark (`lightness.min`) and high notes are light (`lightness.max`), blended between `lowOctave` and `highOctave`. |
| Velocity (how hard the note is played) | Saturation, blob size, number of layers and opacity. Loud notes give deep, saturated blooms; quiet notes give faint washes. |

Where paint lands on the canvas: **pitch sets left/right** (low notes on the
left) and **time in the song sets top/bottom**, with some random jitter. Drum
tracks (MIDI channel 10) get splatters of small dots instead of washes.

The note blocks in the timeline use the same colors.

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
- The timeline always fits the whole song to the window width (no zoom or scroll).
- Not included yet: audio stem input, export, editing.
