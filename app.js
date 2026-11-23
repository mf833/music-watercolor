// MIDI Watercolor — turns a MIDI song into a live watercolor painting.
// Libraries (loaded in index.html): Tone (audio + timing), Midi (MIDI file parser).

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
  fadeSeconds: 4,        // how long a stroke takes to fade away after its note ends
  overlapCap: 0.15,      // 0 = off. Paint mode: nothing gets darker than this (0..1 of black→white).
                         //          Light mode: nothing gets brighter than 1 - this.
};

const BRUSH_CONFIG = {
  pixelsPerSecond: 500,  // stroke length per second of note duration
  minLength: 70,         // shortest stroke (px), for very short notes
  maxLength: 700,        // longest stroke (px), for long held notes
  minWidth: 6,           // stroke width (px) at velocity 0
  maxWidth: 38,          // stroke width (px) at velocity 1
  pigment: 0.6,          // overall paint strength (opacity) at velocity 1
  wobble: 0.25,          // how wavy the path is (fraction of stroke width)
  dryness: 0.12,         // chance of a gap in a bristle (dry-brush texture)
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

function clamp(x, lo, hi) { return Math.min(hi, Math.max(lo, x)); }

// Tiny self-check of the mapping (open the browser console to see failures).
console.assert(noteColor(60).h === 0 && noteColor(69).h === 270, 'pitch class -> hue');
console.assert(noteColor(36).l < noteColor(84).l, 'higher octave -> lighter');
console.assert(noteColor(60, 0.2).s < noteColor(60, 1).s, 'quieter -> less saturated');

// ---------------------------------------------------------------------------
// 2. PAGE ELEMENTS + APP STATE
// ---------------------------------------------------------------------------
const $ = (id) => document.getElementById(id);
const canvas = $('paint');
const ctx = canvas.getContext('2d');
const playBtn = $('play');
const playhead = $('playhead');

const MODES = {
  paint: { blend: 'multiply', background: '#f7f3ea', cap: 'lighten' },  // pigment on paper
  light: { blend: 'lighter',  background: '#0b0b12', cap: 'darken' },   // light on black
};
let mode = 'paint';

let song = null;   // { duration, tracks: [{ name, isDrum, notes, mute, solo, synth, part }] }
let strokes = [];  // brush strokes currently visible (drawing or fading)

// The song time (seconds) you are hearing right now. Tone schedules audio a
// little ahead, so we ask for the time at the audio clock, not Transport.seconds.
function songTime() {
  return Tone.Transport.getSecondsAtTime(Tone.immediate());
}

// ---------------------------------------------------------------------------
// 3. BRUSH STROKES
// ---------------------------------------------------------------------------
// Each note becomes one stroke. We build its shape once (makeStroke), then
// redraw every visible stroke every frame (drawStroke). This lets a stroke
// grow while its note sounds and fade out afterwards.

// Roughly bell-shaped random number around 0 (about -1..1).
function randn() {
  return (Math.random() + Math.random() + Math.random() - 1.5) / 1.5;
}

// 0 -> 1 with soft ends.
function smooth(x) {
  x = clamp(x, 0, 1);
  return x * x * (3 - 2 * x);
}

function makeStroke(note) {
  const B = BRUSH_CONFIG;
  const v = note.velocity;                   // 0..1, how hard the key was hit
  const width = B.minWidth + v * (B.maxWidth - B.minWidth);
  // At least 3x as long as wide, so short notes still read as strokes, not dabs.
  const length = clamp(note.duration * B.pixelsPerSecond, Math.max(B.minLength, width * 3), B.maxLength);

  // Start point: pitch sets left/right (low notes left), height is random.
  let x = ((note.midi - 21) / (108 - 21)) * canvas.width + randn() * 40;
  let y = 60 + Math.random() * (canvas.height - 120);

  // Direction: mostly sideways, with a gentle curve and a wave along the way.
  const angle = (Math.random() < 0.5 ? 0 : Math.PI) + randn() * 0.6;
  const bend = randn() * 0.8;
  const waveFreq = 0.4 + Math.random() * 0.8;   // under ~1 wave per stroke: a gentle S, not a zigzag
  const wavePhase = Math.random() * Math.PI * 2;

  // The centre line of the stroke as a list of points. Each point knows its
  // normal (sideways direction) and its width (tapered at both ends).
  const segments = Math.max(6, Math.round(length / 8));
  const step = length / segments;
  const pts = [];
  for (let i = 0; i <= segments; i++) {
    const u = i / segments;                                    // 0 at start, 1 at end
    const heading = angle + bend * (u - 0.5);
    const nx = -Math.sin(heading), ny = Math.cos(heading);     // sideways unit vector
    const wave = Math.sin(u * waveFreq * Math.PI * 2 + wavePhase) * width * B.wobble;
    const taper = smooth(u / 0.15) * smooth((1 - u) / 0.4);   // quick press, slow lift-off
    pts.push({ x: x + nx * wave, y: y + ny * wave, nx, ny, w: width * (0.15 + 0.85 * taper) });
    x += Math.cos(heading) * step;
    y += Math.sin(heading) * step;
  }

  // Bristles: thin parallel lines across the width, each a bit different.
  const count = Math.round(5 + v * 12);
  const bristles = [];
  for (let i = 0; i < count; i++) {
    const off = (count === 1 ? 0 : i / (count - 1) - 0.5) + randn() * 0.04;  // -0.5..0.5 across
    const edge = Math.abs(off) * 2;                                           // 0 centre, 1 edge
    const gaps = pts.map((_, j) => Math.random() < B.dryness * (0.5 + edge + j / segments));
    bristles.push({
      off,
      alpha: 0.35 + Math.random() * 0.65,
      lineWidth: (width / count) * (0.7 + Math.random() * 1.0),
      // Edge bristles start late and run out early: ragged, dry edges.
      first: Math.floor(edge * Math.random() * 0.25 * segments),
      last: segments - Math.floor(edge * Math.random() * 0.4 * segments),
      gaps,
    });
  }

  return {
    start: note.time,
    duration: Math.max(0.05, note.duration),
    color: noteColor(note.midi, v),
    pigment: B.pigment * (0.3 + 0.7 * v),    // loud = more paint
    pts,
    bristles,
  };
}

// Draw one stroke as it looks at song time `now`. Returns false once fully faded.
function drawStroke(s, now) {
  const progress = clamp((now - s.start) / s.duration, 0, 1);
  if (progress === 0) return true;               // note hasn't started yet
  const age = now - (s.start + s.duration);      // seconds since the note ended
  const fade = age > 0 ? 1 - age / COLOR_CONFIG.fadeSeconds : 1;
  if (fade <= 0) return false;

  const last = Math.round(progress * (s.pts.length - 1));  // how far the brush has got
  const visible = s.pts.slice(0, last + 1);
  if (visible.length < 2) return true;

  // 1) A faint wash for the body of the stroke (outline: left edge, then right edge back).
  ctx.fillStyle = hsla(s.color, s.pigment * 0.18 * fade);
  ctx.beginPath();
  for (const p of visible) ctx.lineTo(p.x + p.nx * p.w / 2, p.y + p.ny * p.w / 2);
  for (let i = visible.length - 1; i >= 0; i--) {
    const p = visible[i];
    ctx.lineTo(p.x - p.nx * p.w / 2, p.y - p.ny * p.w / 2);
  }
  ctx.fill();

  // 2) Bristle lines on top. They follow the taper, so they meet at the tips.
  ctx.lineCap = 'round';
  for (const b of s.bristles) {
    ctx.lineWidth = b.lineWidth;
    ctx.strokeStyle = hsla(s.color, s.pigment * b.alpha * 0.5 * fade);
    ctx.beginPath();
    let penDown = false;
    for (let i = b.first; i <= Math.min(last, b.last); i++) {
      const p = s.pts[i];
      const bx = p.x + p.nx * b.off * p.w, by = p.y + p.ny * b.off * p.w;
      if (b.gaps[i] || !penDown) ctx.moveTo(bx, by);   // a gap = dry spot, lift the pen
      else ctx.lineTo(bx, by);
      penDown = true;
    }
    ctx.stroke();
  }
  return true;
}

// Repaint the whole canvas: background, then every visible stroke.
function render() {
  ctx.globalCompositeOperation = 'source-over';  // plain fill, no blending
  ctx.fillStyle = MODES[mode].background;
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const now = songTime();
  ctx.globalCompositeOperation = MODES[mode].blend;
  strokes = strokes.filter((s) => drawStroke(s, now));   // drop fully faded strokes

  // Cap overlaps: paint mode can't go darker than the cap grey ('lighten'),
  // light mode can't go brighter than its inverse ('darken').
  const cap = COLOR_CONFIG.overlapCap;
  if (cap > 0) {
    const grey = Math.round(255 * (mode === 'paint' ? cap : 1 - cap));
    ctx.globalCompositeOperation = MODES[mode].cap;
    ctx.fillStyle = `rgb(${grey}, ${grey}, ${grey})`;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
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
  strokes = [];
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
      // The stroke stays invisible until songTime() reaches note.time, so it starts with the sound.
      strokes.push(makeStroke(note));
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

// Every frame: repaint the canvas, move the playhead, stop at the end of the song.
function tick() {
  render();
  if (song) {
    const t = songTime();
    const notes = song.tracks[0].notesCanvas;
    const left = notes.offsetLeft + clamp(t / song.duration, 0, 1) * notes.clientWidth;
    playhead.style.left = `${left}px`;

    // Keep running past the last note so the final strokes can fade out.
    if (Tone.Transport.state === 'started' && t > song.duration + COLOR_CONFIG.fadeSeconds) {
      Tone.Transport.stop();
      releaseAll();
      strokes = [];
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
    Tone.Transport.pause();   // song time freezes, so strokes pause mid-fade too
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
  strokes = [];
  Tone.Transport.start();
  setPlaying(true);
};

$('clear').onclick = () => { strokes = []; };

// The canvas is redrawn every frame, so switching modes re-blends the current strokes.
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
