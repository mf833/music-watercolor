// MIDI Watercolor — turns a MIDI song into a live watercolor painting.
// Libraries (loaded in index.html): Tone (audio + timing), Midi (MIDI file parser).
// fluid.js (also loaded in index.html) is the GPU water + watercolor renderer.

// ---------------------------------------------------------------------------
// 1. SETTINGS — tweak these to change the look.
// ---------------------------------------------------------------------------
const COLOR_CONFIG = {
  // Hue (0–360°) for each pitch class, starting at C. Default: 30° steps round the wheel.
  //       C    C#   D    D#   E     F     F#    G     G#    A     A#    B
  hues: [  0,   30,  60,  90,  120,  150,  180,  210,  240,  270,  300,  330],
  saturation: 80,        // % at full velocity (quiet notes get less)
  lightness: {
    min: 30,             // % for the lowest octave
    max: 72,             // % for the highest octave
    lowOctave: 1,        // octave that gets `min` (C1 = MIDI 24)
    highOctave: 7,       // octave that gets `max` (C7 = MIDI 96)
  },
  fadeSeconds: 4,        // roughly how long pigment takes to fade away after it's put down
  overlapCap: 0.12,      // 0 = off. Paint mode: nothing gets darker than this (0..1 of black→white).
                         //          Light mode: nothing gets brighter than 1 - this.
};

const PAINT_CONFIG = {
  splatSize: 0.04,       // size of a loud note's splat, as a fraction of the canvas height
  pigment: 1.0,          // how much pigment a loud note puts down
  push: 120,             // how hard a loud note pushes the water (makes the paint flow)
  swirl: 25,             // how strongly the water curls into eddies (0 = no extra swirl)
  edgeDarkness: 1.0,     // how much pigment pools darker at the rim of each shape
  granulation: 0.35,     // speckled texture inside the paint (0 = smooth)
  paperTexture: 0.6,     // how visible the paper grain is
  strength: 1.6,         // overall paint strength on screen
  waterDrag: 0.6,        // how quickly the water's motion settles (higher = calmer)
};

// MIDI note number (0–127) + velocity (0–1)  ->  { h, s, l }
function noteColor(midi, velocity = 1) {
  const pitchClass = midi % 12;                 // 0 = C, 1 = C#, … 11 = B
  const octave = Math.floor(midi / 12) - 1;     // MIDI 60 = C4
  const L = COLOR_CONFIG.lightness;
  const t = clamp((octave - L.lowOctave) / (L.highOctave - L.lowOctave), 0, 1);
  return {
    h: COLOR_CONFIG.hues[pitchClass],
    s: COLOR_CONFIG.saturation * (0.35 + 0.65 * velocity),  // loud = richer color
    l: L.min + t * (L.max - L.min),                          // higher = lighter
  };
}

function hsla({ h, s, l }, alpha) {
  return `hsla(${h}, ${s}%, ${l}%, ${alpha})`;
}

// { h, s, l } -> [r, g, b], each 0..1 (the GPU wants numbers, not CSS strings).
function hslToRgb({ h, s, l }) {
  s /= 100; l /= 100;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => {
    const k = (n + h / 30) % 12;
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [f(0), f(8), f(4)];
}

function clamp(x, lo, hi) { return Math.min(hi, Math.max(lo, x)); }

// Tiny self-check of the mapping (open the browser console to see failures).
console.assert(noteColor(60).h === 0 && noteColor(69).h === 270, 'pitch class -> hue');
console.assert(noteColor(36).l < noteColor(84).l, 'higher octave -> lighter');
console.assert(noteColor(60, 0.2).s < noteColor(60, 1).s, 'quieter -> less saturated');
console.assert(hslToRgb({ h: 240, s: 100, l: 50 }).join() === '0,0,1', 'hsl -> rgb');

// ---------------------------------------------------------------------------
// 2. PAGE ELEMENTS + APP STATE
// ---------------------------------------------------------------------------
const $ = (id) => document.getElementById(id);
const canvas = $('paint');
const playBtn = $('play');
const playhead = $('playhead');

const MODES = {
  paint: { paintMode: 1, paper: [0.97, 0.95, 0.91] },  // pigment on paper
  light: { paintMode: 0, paper: [0.04, 0.04, 0.07] },  // light on black
};
let mode = 'paint';

let song = null;   // { duration, tracks: [{ name, isDrum, notes, mute, solo, synth, part }] }

let fluid = null;
try {
  fluid = createFluid(canvas);
} catch (err) {
  console.error(err);
}

// The song time (seconds) you are hearing right now. Tone schedules audio a
// little ahead, so we ask for the time at the audio clock, not Transport.seconds.
function songTime() {
  return Tone.Transport.getSecondsAtTime(Tone.immediate());
}

// ---------------------------------------------------------------------------
// 3. NOTES -> SPLATS OF PIGMENT IN WATER
// ---------------------------------------------------------------------------
let held = [];     // notes that are sounding (or about to): each keeps feeding pigment
let recent = [];   // where recent splats landed: { x, y, time } — used to spread new ones out

// Pick a spot far from recent splats so shapes rarely overlap and colours stay clean.
// Best-candidate sampling: try 20 random spots, keep the one farthest from its nearest neighbour.
function pickSpot(now) {
  recent = recent.filter((r) => now - r.time < COLOR_CONFIG.fadeSeconds && r.time <= now);
  const aspect = canvas.width / canvas.height;
  let best = null, bestDistance = -1;
  for (let i = 0; i < 20; i++) {
    const x = 0.08 + Math.random() * 0.84, y = 0.1 + Math.random() * 0.8;
    let distance = Infinity;
    for (const r of recent) distance = Math.min(distance, Math.hypot((x - r.x) * aspect, y - r.y));
    if (distance > bestDistance) { best = { x, y }; bestDistance = distance; }
  }
  recent.push({ ...best, time: now });
  return best;
}

// Called by the audio scheduler just before a note sounds.
function addNote(note) {
  if (!fluid) return;
  held.push({
    start: note.time,
    end: note.time + note.duration,
    velocity: note.velocity,
    rgb: hslToRgb(noteColor(note.midi, note.velocity)),
    angle: Math.random() * Math.PI * 2,   // which way this note pushes the water
    spot: null,                           // chosen when the note actually starts
  });
}

// Every frame while playing: start new splats, keep feeding held notes.
function paintNotes(now, dt) {
  const P = PAINT_CONFIG;
  held = held.filter((n) => {
    if (now < n.start) return true;                    // not sounding yet
    if (!n.spot && now > n.end + 0.25) return false;   // missed while the tab was hidden: skip, don't flood
    const v = n.velocity;
    const radius = (P.splatSize * (0.4 + 0.6 * v)) ** 2;
    const amount = P.pigment * (0.3 + 0.7 * v);       // loud = more pigment
    const pigment = (a) => [n.rgb[0] * a, n.rgb[1] * a, n.rgb[2] * a, a];

    if (!n.spot) {
      // Note-on: one full splat with a push in a random direction.
      n.spot = pickSpot(now);
      const force = P.push * (0.3 + 0.7 * v);
      fluid.splat(n.spot.x, n.spot.y, Math.cos(n.angle) * force, Math.sin(n.angle) * force, pigment(amount), radius);
    } else {
      // Held: keep adding a little pigment, pushing in a slowly turning direction so it curls.
      n.angle += dt * 3;
      const force = P.push * 0.25 * (0.3 + 0.7 * v);
      fluid.splat(n.spot.x, n.spot.y, Math.cos(n.angle) * force, Math.sin(n.angle) * force,
        pigment(amount * dt * 1.5), radius * 0.5);
    }
    return now < n.end;                                // drop once the note is over
  });
}

function resetPaint() {
  held = [];
  recent = [];
  if (fluid) fluid.clear();
}

function renderPaint() {
  const P = PAINT_CONFIG;
  fluid.render({
    ...MODES[mode],
    density: P.strength,
    edgeDarkness: P.edgeDarkness,
    edgeWidth: 4,
    granulation: P.granulation,
    paperTexture: mode === 'paint' ? P.paperTexture : 0,
    minTransmit: COLOR_CONFIG.overlapCap,
  });
}

// ---------------------------------------------------------------------------
// 4. LOADING A SONG + AUDIO
// ---------------------------------------------------------------------------

// A track is heard (and painted) unless muted — or, if any track is soloed,
// only soloed tracks are heard.
function isAudible(track) {
  const anySolo = song.tracks.some((t) => t.solo);
  return anySolo ? track.solo : !track.mute;
}

function makeSynth(isDrum) {
  // shortcut: one simple synth sound per track (no General MIDI instruments); swap in Tone.Sampler for real sounds.
  const synth = isDrum
    ? new Tone.PolySynth(Tone.MembraneSynth)
    : new Tone.PolySynth(Tone.Synth, {
        oscillator: { type: 'triangle' },
        envelope: { attack: 0.005, decay: 0.2, sustain: 0.3, release: 0.6 },
      });
  synth.volume.value = -10;
  return synth.toDestination();
}

function unloadSong() {
  if (!song) return;
  Tone.Transport.stop();
  Tone.Transport.cancel();
  for (const t of song.tracks) { t.part.dispose(); t.synth.dispose(); }
  song = null;
  resetPaint();
}

function loadSong(arrayBuffer, title) {
  let midi;
  try {
    midi = new Midi(arrayBuffer);
  } catch (err) {
    $('status').textContent = `Could not read "${title}" as a MIDI file.`;
    console.error(err);
    return;
  }

  unloadSong();

  // Skip empty tracks (format-1 files usually start with a tempo-only track).
  const tracks = midi.tracks
    .filter((t) => t.notes.length > 0)
    .map((t, i) => {
      const isDrum = t.channel === 9;   // channel 10 in 1-based numbering
      // Copy into plain objects for Tone.Part.
      const notes = t.notes.map((n) => ({
        time: n.time, midi: n.midi, duration: n.duration, velocity: n.velocity,
      }));
      return { name: t.name || `Track ${i + 1}`, isDrum, notes, mute: false, solo: false };
    });

  if (tracks.length === 0) {
    $('status').textContent = `"${title}" has no notes.`;
    return;
  }

  song = { duration: midi.duration, tracks };

  for (const track of tracks) {
    track.synth = makeSynth(track.isDrum);
    // Tone.Part calls this a moment before each note is due (in seconds).
    track.part = new Tone.Part((time, note) => {
      if (!isAudible(track)) return;
      const pitch = track.isDrum ? Tone.Frequency(note.midi - 24, 'midi') : Tone.Frequency(note.midi, 'midi');
      track.synth.triggerAttackRelease(pitch, track.isDrum ? 0.1 : note.duration, time, note.velocity);
      addNote(note);   // the splat waits until songTime() reaches note.time, so it lands with the sound
    }, track.notes).start(0);
  }

  buildTimeline();
  setPlaying(false);
  playBtn.disabled = false;
  $('restart').disabled = false;
  $('status').textContent = `${title} — ${tracks.length} track(s), ${Math.round(song.duration)}s`;
}

function releaseAll() {
  if (song) for (const t of song.tracks) t.synth.releaseAll();
}

function setPlaying(on) {
  playBtn.textContent = on ? 'Pause' : 'Play';
}

// ---------------------------------------------------------------------------
// 5. TIMELINE (one row per track, note blocks, playhead)
// ---------------------------------------------------------------------------
function buildTimeline() {
  const rows = $('rows');
  rows.innerHTML = '';
  for (const track of song.tracks) {
    const row = document.createElement('div');
    row.className = 'row';
    row.innerHTML = `
      <div class="track-head">
        <span class="track-name"></span>
        <button class="mute" title="Mute">M</button>
        <button class="solo" title="Solo">S</button>
      </div>
      <canvas class="notes"></canvas>`;
    const name = row.querySelector('.track-name');
    name.textContent = track.name + (track.isDrum ? ' (drums)' : '');  // textContent: names come from the file
    name.title = name.textContent;

    const muteBtn = row.querySelector('.mute');
    const soloBtn = row.querySelector('.solo');
    muteBtn.onclick = () => { track.mute = !track.mute; muteBtn.classList.toggle('on', track.mute); };
    soloBtn.onclick = () => { track.solo = !track.solo; soloBtn.classList.toggle('on', track.solo); };

    track.notesCanvas = row.querySelector('.notes');
    rows.appendChild(row);
  }
  drawTimeline();
  playhead.style.display = 'block';
}

// Draw each track's notes to fit the full song across the row width.
// shortcut: whole song always fits the width (no zoom/scroll); long songs get thin blocks.
function drawTimeline() {
  if (!song) return;
  for (const track of song.tracks) {
    const c = track.notesCanvas;
    const dpr = window.devicePixelRatio || 1;
    c.width = c.clientWidth * dpr;
    c.height = c.clientHeight * dpr;
    const g = c.getContext('2d');
    g.scale(dpr, dpr);
    const w = c.clientWidth, h = c.clientHeight;

    // Fit this track's pitch range into the row height.
    const pitches = track.notes.map((n) => n.midi);
    const lo = Math.min(...pitches), hi = Math.max(...pitches);
    const span = Math.max(1, hi - lo);

    for (const n of track.notes) {
      const x = (n.time / song.duration) * w;
      const bw = Math.max(1.5, (n.duration / song.duration) * w);
      const y = 4 + (1 - (n.midi - lo) / span) * (h - 11);
      g.fillStyle = hsla(noteColor(n.midi, n.velocity), 1);
      g.fillRect(x, y, bw, 3);
    }
  }
}

// Every frame: move the water, repaint, move the playhead, stop at the end of the song.
let lastFrame = performance.now();
function tick(frameTime) {
  const dt = clamp((frameTime - lastFrame) / 1000, 0, 1 / 30);   // seconds since last frame
  lastFrame = frameTime;

  if (fluid) {
    if (song && Tone.Transport.state === 'started') {   // paused = the water holds still
      paintNotes(songTime(), dt);
      fluid.step(dt, {
        curl: PAINT_CONFIG.swirl,
        velocityDissipation: PAINT_CONFIG.waterDrag,
        dyeDissipation: 3 / COLOR_CONFIG.fadeSeconds,   // ~95% gone after fadeSeconds
      });
    }
    renderPaint();
  }

  if (song) {
    const t = songTime();
    const notes = song.tracks[0].notesCanvas;
    const left = notes.offsetLeft + clamp(t / song.duration, 0, 1) * notes.clientWidth;
    playhead.style.left = `${left}px`;

    // Keep running past the last note so the final paint can fade out.
    if (Tone.Transport.state === 'started' && t > song.duration + COLOR_CONFIG.fadeSeconds) {
      Tone.Transport.stop();
      releaseAll();
      resetPaint();
      setPlaying(false);
    }
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

window.addEventListener('resize', drawTimeline);

// ---------------------------------------------------------------------------
// 6. BUTTONS
// ---------------------------------------------------------------------------
playBtn.onclick = async () => {
  await Tone.start();  // browsers only allow audio after a click
  if (Tone.Transport.state === 'started') {
    Tone.Transport.pause();   // song time freezes, and so does the water
    releaseAll();
    setPlaying(false);
  } else {
    Tone.Transport.start();
    setPlaying(true);
  }
};

$('restart').onclick = async () => {
  await Tone.start();
  Tone.Transport.stop();   // stop() also rewinds to 0
  releaseAll();
  resetPaint();
  Tone.Transport.start();
  setPlaying(true);
};

$('clear').onclick = () => { recent = []; if (fluid) fluid.clear(); };   // held notes keep painting

// The canvas is redrawn every frame, so switching modes re-renders the current paint.
$('mode').onclick = () => {
  mode = mode === 'paint' ? 'light' : 'paint';
  $('mode').textContent = `Mode: ${mode}`;
};

$('file').onchange = async (e) => {
  const file = e.target.files[0];
  if (file) loadSong(await file.arrayBuffer(), file.name);
  e.target.value = '';   // allow re-picking the same file
};

$('demo').onclick = async () => {
  try {
    const res = await fetch('midi/bach-invention-08.mid');   // relative path: works on GitHub Pages
    if (!res.ok) throw new Error(res.status);
    loadSong(await res.arrayBuffer(), 'Bach — Invention No. 8 (BWV 779)');
  } catch (err) {
    $('status').textContent = 'Could not load the demo (are you running a local server?).';
    console.error(err);
  }
};

if (!fluid) $('status').textContent = 'This browser can\'t run the WebGL2 paint simulation; music will still play.';
