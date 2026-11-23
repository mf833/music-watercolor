// MIDI Watercolor — turns a MIDI song into a live watercolor painting.
// Libraries (loaded in index.html): Tone (audio + timing), Midi (MIDI file parser).

// ---------------------------------------------------------------------------
// 1. COLOR MAPPING — tweak this object to change the palette.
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
  paint: { blend: 'multiply', background: '#f7f3ea' },  // pigment on paper
  light: { blend: 'lighter',  background: '#0b0b12' },  // light on black
};
let mode = 'paint';

let song = null;   // { duration, tracks: [{ name, isDrum, notes, mute, solo, synth, part }] }

// ---------------------------------------------------------------------------
// 3. WATERCOLOR PAINTING
// ---------------------------------------------------------------------------

// Fill the canvas with the current mode's background (wipes the painting).
function clearCanvas() {
  ctx.globalCompositeOperation = 'source-over';  // plain fill, no blending
  ctx.fillStyle = MODES[mode].background;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
}

// Roughly bell-shaped random number around 0 (about -1..1).
function randn() {
  return (Math.random() + Math.random() + Math.random() - 1.5) / 1.5;
}

// Make an irregular polygon: start with a circle, then repeatedly split each
// edge and nudge the new midpoint. This gives watercolor-like ragged edges.
function blobShape(cx, cy, radius, sides = 10, rounds = 3) {
  let pts = [];
  for (let i = 0; i < sides; i++) {
    const a = (i / sides) * Math.PI * 2;
    const r = radius * (0.8 + Math.random() * 0.4);
    pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
  }
  for (let k = 0; k < rounds; k++) pts = deform(pts);
  return pts;
}

function deform(pts) {
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % pts.length];
    const len = Math.hypot(x2 - x1, y2 - y1);
    out.push([x1, y1]);
    out.push([(x1 + x2) / 2 + randn() * len * 0.35, (y1 + y2) / 2 + randn() * len * 0.35]);
  }
  return out;
}

function fillShape(pts) {
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (const [x, y] of pts) ctx.lineTo(x, y);
  ctx.closePath();
  ctx.fill();
}

// Where a note lands: pitch -> left/right, song progress -> top/bottom.
function notePosition(note) {
  const x = ((note.midi - 21) / (108 - 21)) * canvas.width;   // piano range A0..C8
  const y = (note.time / song.duration) * canvas.height;
  return [x + randn() * 40, y + randn() * 60];
}

// A melodic note: several stacked, very transparent blobs = a soft wash.
function paintWash(note) {
  const v = note.velocity;                    // 0..1, how hard the key was hit
  const color = noteColor(note.midi, v);
  const [x, y] = notePosition(note);
  const radius = 15 + v * 65;                 // loud = bigger bloom
  const layers = 3 + Math.round(v * 9);       // loud = more paint
  const alpha = 0.015 + v * 0.05;             // quiet = faint
  ctx.fillStyle = hsla(color, alpha);
  for (let i = 0; i < layers; i++) {
    fillShape(blobShape(x + randn() * radius * 0.2, y + randn() * radius * 0.2, radius));
  }
}

// A drum hit (MIDI channel 10): a spray of small dots instead of a wash.
function paintSplatter(note) {
  const v = note.velocity;
  const color = noteColor(note.midi, v);
  const [x, y] = notePosition(note);
  const count = 6 + Math.round(v * 30);
  const spread = 20 + v * 70;
  ctx.fillStyle = hsla(color, 0.25 + v * 0.45);
  for (let i = 0; i < count; i++) {
    const d = Math.abs(randn()) * spread;
    const a = Math.random() * Math.PI * 2;
    ctx.beginPath();
    ctx.arc(x + Math.cos(a) * d, y + Math.sin(a) * d, 1 + Math.random() * 3 * v + 0.5, 0, Math.PI * 2);
    ctx.fill();
  }
}

function paintNote(note, track) {
  ctx.globalCompositeOperation = MODES[mode].blend;
  if (track.isDrum) paintSplatter(note);
  else paintWash(note);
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
    // Tone.Part calls this function at each note's time (in seconds).
    track.part = new Tone.Part((time, note) => {
      if (!isAudible(track)) return;
      const pitch = track.isDrum ? Tone.Frequency(note.midi - 24, 'midi') : Tone.Frequency(note.midi, 'midi');
      track.synth.triggerAttackRelease(pitch, track.isDrum ? 0.1 : note.duration, time, note.velocity);
      // Tone.Draw runs this on the next animation frame, in sync with the audio.
      Tone.Draw.schedule(() => paintNote(note, track), time);
    }, track.notes).start(0);
  }

  clearCanvas();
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

// Move the playhead every frame and stop at the end of the song.
function tick() {
  if (song) {
    const t = Tone.Transport.seconds;
    const notes = song.tracks[0].notesCanvas;
    const left = notes.offsetLeft + (t / song.duration) * notes.clientWidth;
    playhead.style.left = `${left}px`;

    if (Tone.Transport.state === 'started' && t > song.duration + 1) {
      Tone.Transport.stop();
      releaseAll();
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
    Tone.Transport.pause();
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
  Tone.Transport.start();
  setPlaying(true);
};

$('clear').onclick = clearCanvas;

// Switching modes also clears: paint mixed one way can't be re-blended the other way.
$('mode').onclick = () => {
  mode = mode === 'paint' ? 'light' : 'paint';
  $('mode').textContent = `Mode: ${mode}`;
  clearCanvas();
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

clearCanvas();
