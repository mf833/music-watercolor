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
  // "Scriabin" colour mode: his colour key, round the circle of fifths. sat/light scale the usual rules.
  //            C    C#   D    D#   E    F    F#   G    G#   A    A#   B
  scriabinHues: [0, 270,  55,  20, 195, 355, 235,  30, 285, 120, 335, 220],
  scriabinSat:  { 3: 0.45, 8: 0.7 },   // D# flesh (low), G# lilac (softer)
  scriabinLight: { 5: 0.8 },           // F deep red (darker)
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
  // Strokes
  strokeLength: 0.22,    // a normal note's stroke, as a fraction of the canvas width (held notes go longer)
  curviness: 0.7,        // 0 = straight sweeps, 1 = strong arcs and S-curves
  strokeWidth: 0.045,    // a loud note's ribbon width, as a fraction of the canvas height
  pigment: 2.5,          // how much pigment a loud note lays down
  // Water
  flowSpeed: 0.25,       // master speed for ALL motion (strokes, push, currents, drift). 1 = fast, 0.25 = calm
  flow: 70,              // how strongly a stroke drags the water along its path
  flowPersistence: 4,    // how long the water keeps moving after being stirred (seconds at flowSpeed 1; slower flowSpeed stretches it)
  flowNoise: 12,         // gentle random currents that make strokes drift and feather (0 = off)
  swirl: 6,              // how strongly the water curls at the edges (high values make mushroom shapes)
  bleed: 6,              // wet-on-wet spreading: how fast pigment edges bleed outward (0 = off)
  // Look
  edgeDarkness: 1.0,     // how much pigment pools darker at the rim of each shape
  granulation: 0.35,     // speckled texture inside the paint (0 = smooth)
  paperTexture: 0.6,     // how visible the paper grain is
  strength: 1.6,         // overall paint strength on screen
};

let colorMode = 'chromatic';   // or 'scriabin'

// MIDI note number (0–127) + velocity (0–1)  ->  { h, s, l }
function noteColor(midi, velocity = 1, palette = colorMode) {
  const pitchClass = midi % 12;                 // 0 = C, 1 = C#, … 11 = B
  const octave = Math.floor(midi / 12) - 1;     // MIDI 60 = C4
  const L = COLOR_CONFIG.lightness;
  const t = clamp((octave - L.lowOctave) / (L.highOctave - L.lowOctave), 0, 1);
  const sc = palette === 'scriabin';
  return {
    h: (sc ? COLOR_CONFIG.scriabinHues : COLOR_CONFIG.hues)[pitchClass],
    s: COLOR_CONFIG.saturation * (0.35 + 0.65 * velocity)   // loud = richer color
      * (sc ? COLOR_CONFIG.scriabinSat[pitchClass] ?? 1 : 1),
    l: (L.min + t * (L.max - L.min))                         // higher = lighter
      * (sc ? COLOR_CONFIG.scriabinLight[pitchClass] ?? 1 : 1),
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
console.assert(noteColor(67, 1, 'scriabin').h === 30 && noteColor(61, 1, 'scriabin').h === 270, 'scriabin hues');
console.assert(noteColor(65, 1, 'scriabin').l < noteColor(65).l, 'scriabin F is darker');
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
// 3. NOTES -> FLOWING STROKES OF PIGMENT
// ---------------------------------------------------------------------------
// Each note becomes one stroke: an emitter travels along a smooth curved path,
// laying pigment and dragging the water along the direction it moves.
// Positions here are in "height units": x runs 0..ASPECT, y runs 0..1, so that
// distances are the same in both directions. (The GPU wants x as 0..1, so we
// divide x by ASPECT when splatting.)

const ASPECT = canvas.width / canvas.height;
const MIN_SWEEP = 0.5;   // seconds at flowSpeed 1: even the shortest note sweeps this long (a swoosh, never a dot)
const MAX_SWEEP = 10;    // seconds: the longest sweep, for very long held notes
const MARGIN = 0.06;     // keep paths this far from the canvas edges

let active = [];   // strokes being drawn right now (or about to start)
let lastByNote = new Map();   // MIDI note -> its latest stroke's end { x, y, angle, visibleUntil }, for repeats

// Seeded random numbers (mulberry32): the same seed always gives the same
// sequence, so the same song always paints the same picture.
function seeded(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Roughly bell-shaped random number around 0 (about -1..1), from a seeded rng.
function randn(rng) {
  return (rng() + rng() + rng() - 1.5) / 1.5;
}

// Left-to-right position as a fraction of the canvas width, fitted to the
// song's own pitch range (lo..hi MIDI notes): lowest -> 10%, highest -> 90%.
// A range under 2 octaves is centred and spread over less width (at least
// 50%), so a narrow melody isn't over-stretched.
function pitchX(midi, lo, hi) {
  const range = hi - lo;
  if (range <= 0) return 0.5;
  const span = range >= 24 ? 0.8 : 0.5 + 0.3 * (range / 24);
  return 0.5 + span * (clamp((midi - lo) / range, 0, 1) - 0.5);
}
const near = (a, b) => Math.abs(a - b) < 1e-9;
console.assert(near(pitchX(40, 40, 80), 0.1) && near(pitchX(80, 40, 80), 0.9), 'song range fills 10%..90%');
console.assert(near(pitchX(60, 60, 72), 0.175) && near(pitchX(72, 60, 72), 0.825), 'one octave: centred, 65% wide');
console.assert(pitchX(60, 60, 60) === 0.5, 'a single pitch sits in the middle');

// The value p (0..1) of the way through a sorted list (nearest rank).
function percentile(sorted, p) {
  return sorted[Math.round(p * (sorted.length - 1))];
}
console.assert(percentile([0, ...Array(98).fill(50), 90], 0.02) === 50, 'one stray low note is ignored');

// Where and how a pitch paints, the same every time: low notes on the left,
// high on the right (fitted to the song's range, lo..hi); direction from the
// pitch class (C points right, each semitone turns 30°); height and curve
// shape fixed per note number.
function pitchStroke(midi, lo = 21, hi = 108) {
  const rng = seeded(midi * 7919 + 17);
  return {
    x: pitchX(midi, lo, hi) * ASPECT,
    y: 0.15 + 0.7 * rng(),
    angle: ((midi % 12) / 12) * Math.PI * 2,
    turn: (rng() * 2 - 1),   // -1..1, scaled by curviness
    sCurve: rng() < 0.5,
  };
}

// A smooth path of `length` starting at (x, y), heading at `angle` (radians).
// It bends as either a gentle arc (turn = total turn in radians) or an
// S-curve, and bounces off the edges.
// Returns 65 points, each with a position and a unit tangent (tx, ty).
function makePath(x, y, angle, length, turn, sCurve) {
  const N = 64;
  const step = length / N;
  let flipX = 1, flipY = 1;                                       // flipped after bouncing off a wall
  const pts = [];
  for (let i = 0; i <= N; i++) {
    const u = i / N;
    const heading = angle + (sCurve ? 0.5 * turn * Math.sin(2 * Math.PI * u) : turn * u);
    let dx = Math.cos(heading) * flipX, dy = Math.sin(heading) * flipY;
    if (x + dx * step < MARGIN || x + dx * step > ASPECT - MARGIN) { flipX = -flipX; dx = -dx; }
    if (y + dy * step < MARGIN || y + dy * step > 1 - MARGIN) { flipY = -flipY; dy = -dy; }
    pts.push({ x, y, tx: dx, ty: dy });
    x += dx * step;
    y += dy * step;
  }
  return pts;
}

// Position + tangent at fraction u (0..1) along a path, blending between points.
function pointAt(path, u) {
  const f = u * (path.length - 1);
  const i = Math.min(Math.floor(f), path.length - 2);
  const t = f - i, a = path[i], b = path[i + 1];
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, tx: a.tx, ty: a.ty };
}

// Self-check: a very curvy path stays on the canvas.
console.assert(makePath(0.5, 0.5, 0, 5, Math.PI, true).every((p) => p.x >= 0 && p.x <= ASPECT && p.y >= 0 && p.y <= 1),
  'paths stay on the canvas');

// Self-check: placement is deterministic, and different pitch classes point different ways.
console.assert(JSON.stringify(pitchStroke(60)) === JSON.stringify(pitchStroke(60)), 'same pitch -> same stroke');
console.assert(pitchStroke(60).angle !== pitchStroke(62).angle, 'pitch class -> direction');

// Called by the audio scheduler just before a note sounds: plan its stroke.
function addNote(note, track) {
  if (!fluid) return;
  const P = PAINT_CONFIG;
  const v = note.velocity;

  // Longer notes get longer strokes (up to 2.5x), but every stroke is a clear sweep.
  const length = ASPECT * P.strokeLength * clamp(1 + 0.8 * (note.duration - 0.25), 1, 2.5);

  // Each pitch has a home stroke. If the same note repeats while its last
  // stroke is still visible, the new stroke carries on from where that one
  // ended, in the direction it was heading, so repeats shoot outward in a
  // growing line instead of stacking. A tiny wobble, seeded by pitch and
  // time, keeps it hand-painted while every replay comes out identical.
  const home = pitchStroke(note.midi, song.lo, song.hi);
  const wobble = seeded(note.midi * 7919 + Math.round(note.time * 1000) * 31);
  const prev = lastByNote.get(note.midi);
  const repeat = prev && note.time < prev.visibleUntil;
  const from = repeat ? prev : home;
  const x = clamp(from.x + randn(wobble) * 0.012, MARGIN, ASPECT - MARGIN);
  const y = clamp(from.y + randn(wobble) * 0.012, MARGIN, 1 - MARGIN);
  const angle = from.angle + randn(wobble) * 0.12;
  const turn = P.curviness * Math.PI * (home.turn + randn(wobble) * 0.05);
  const path = makePath(x, y, angle, length, turn, home.sCurve);
  const sweep = clamp(note.duration, (MIN_SWEEP / PAINT_CONFIG.flowSpeed) * (1.4 - 0.6 * v), MAX_SWEEP);
  const end = path[path.length - 1];
  lastByNote.set(note.midi, {
    x: end.x, y: end.y, angle: Math.atan2(end.ty, end.tx),
    visibleUntil: note.time + sweep + COLOR_CONFIG.fadeSeconds,   // the end is painted last, then fades
  });

  active.push({
    start: note.time,
    // A held note unfolds over its whole duration. Short notes get a minimum
    // sweep, scaled by flowSpeed, and loud ones sweep faster than quiet ones.
    sweep,
    path,
    length,
    done: 0,                                     // how far along the path we've painted (0..1)
    velocity: v,
    rgb: hslToRgb(noteColor(note.midi, v)),
    width: P.strokeWidth * (0.5 + 0.5 * v),      // loud = wider
    amount: P.pigment * (0.4 + 0.6 * v),         // loud = more pigment
    flow: P.flow * (0.4 + 0.6 * v),
  });
}

// Every frame while playing: move each stroke's emitter forward and paint the
// stretch it covered, in small steps so the ribbon is continuous.
function paintNotes(now) {
  active = active.filter((s) => {
    if (now < s.start) return true;                                  // not started yet
    if (s.done === 0 && now > s.start + s.sweep + 0.25) return false; // missed while the tab was hidden: skip, don't flood
    const t = clamp((now - s.start) / s.sweep, 0, 1);
    const u = t * t * (3 - 2 * t);   // ease in and out: the brush starts and settles gently
    const travel = (u - s.done) * s.length;
    const steps = Math.ceil(travel / (s.width * 0.4));
    for (let k = 1; k <= steps; k++) {
      const uk = s.done + ((u - s.done) * k) / steps;
      const p = pointAt(s.path, uk);
      const sigma = s.width * (0.35 + 0.65 * Math.sin(Math.PI * uk));   // tapered at both ends
      // Each step gets its share of the paint, so a stroke's density doesn't
      // depend on frame rate or speed (1.77 = √π, from the Gaussian blob's area).
      const share = travel / steps / (sigma * 1.77);
      // Ease the push out over the last 30% so the water slows down instead of
      // stopping dead (a sudden stop is what curls the end into a mushroom cap).
      const easeOut = clamp((1 - uk) / 0.3, 0, 1);
      // Push softer near the walls, so the brush turns around gently instead of slamming into them.
      const edge = Math.min(p.x, ASPECT - p.x, p.y, 1 - p.y);
      const wallEase = clamp((edge - MARGIN) / 0.12, 0.25, 1);
      // Loud notes kick off harder (up to 1.5× at the start, easing back over the
      // first 30%), so a burst of loud notes sprays outward.
      const kick = 1 + 0.5 * s.velocity * clamp(1 - uk / 0.3, 0, 1);
      const a = s.amount * share, f = s.flow * share * easeOut * easeOut * wallEase * kick;
      fluid.splat(p.x / ASPECT, p.y, p.tx * f, p.ty * f, [s.rgb[0] * a, s.rgb[1] * a, s.rgb[2] * a, a], sigma * sigma);
    }
    s.done = u;
    return u < 1;
  });
}

function resetPaint() {
  active = [];
  lastByNote = new Map();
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
    maxPigment: 2.5,   // ~ a fully saturated single stroke; overlaps mix instead of going black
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

// The fallback sound: a simple synth (also used for drums).
function makeSynth(isDrum) {
  const synth = isDrum
    ? new Tone.PolySynth(Tone.MembraneSynth)
    : new Tone.PolySynth(Tone.Synth, {
        oscillator: { type: 'triangle' },
        envelope: { attack: 0.005, decay: 0.2, sustain: 0.3, release: 0.6 },
      });
  synth.volume.value = -10;
  return synth.toDestination();
}

// Real instruments: sampled General MIDI sounds from the free FluidR3_GM
// soundfont (midi-js-soundfonts), one folder per program number.
const SOUNDFONT_URL = 'https://gleitz.github.io/midi-js-soundfonts/FluidR3_GM/';
const GM_NAMES = [
  'acoustic_grand_piano', 'bright_acoustic_piano', 'electric_grand_piano', 'honkytonk_piano', 'electric_piano_1', 'electric_piano_2', 'harpsichord', 'clavinet',
  'celesta', 'glockenspiel', 'music_box', 'vibraphone', 'marimba', 'xylophone', 'tubular_bells', 'dulcimer',
  'drawbar_organ', 'percussive_organ', 'rock_organ', 'church_organ', 'reed_organ', 'accordion', 'harmonica', 'tango_accordion',
  'acoustic_guitar_nylon', 'acoustic_guitar_steel', 'electric_guitar_jazz', 'electric_guitar_clean', 'electric_guitar_muted', 'overdriven_guitar', 'distortion_guitar', 'guitar_harmonics',
  'acoustic_bass', 'electric_bass_finger', 'electric_bass_pick', 'fretless_bass', 'slap_bass_1', 'slap_bass_2', 'synth_bass_1', 'synth_bass_2',
  'violin', 'viola', 'cello', 'contrabass', 'tremolo_strings', 'pizzicato_strings', 'orchestral_harp', 'timpani',
  'string_ensemble_1', 'string_ensemble_2', 'synth_strings_1', 'synth_strings_2', 'choir_aahs', 'voice_oohs', 'synth_choir', 'orchestra_hit',
  'trumpet', 'trombone', 'tuba', 'muted_trumpet', 'french_horn', 'brass_section', 'synth_brass_1', 'synth_brass_2',
  'soprano_sax', 'alto_sax', 'tenor_sax', 'baritone_sax', 'oboe', 'english_horn', 'bassoon', 'clarinet',
  'piccolo', 'flute', 'recorder', 'pan_flute', 'blown_bottle', 'shakuhachi', 'whistle', 'ocarina',
  'lead_1_square', 'lead_2_sawtooth', 'lead_3_calliope', 'lead_4_chiff', 'lead_5_charang', 'lead_6_voice', 'lead_7_fifths', 'lead_8_bass__lead',
  'pad_1_new_age', 'pad_2_warm', 'pad_3_polysynth', 'pad_4_choir', 'pad_5_bowed', 'pad_6_metallic', 'pad_7_halo', 'pad_8_sweep',
  'fx_1_rain', 'fx_2_soundtrack', 'fx_3_crystal', 'fx_4_atmosphere', 'fx_5_brightness', 'fx_6_goblins', 'fx_7_echoes', 'fx_8_scifi',
  'sitar', 'banjo', 'shamisen', 'koto', 'kalimba', 'bagpipe', 'fiddle', 'shanai',
  'tinkle_bell', 'agogo', 'steel_drums', 'woodblock', 'taiko_drum', 'melodic_tom', 'synth_drum', 'reverse_cymbal',
  'guitar_fret_noise', 'breath_noise', 'seashore', 'bird_tweet', 'telephone_ring', 'helicopter', 'applause', 'gunshot',
];
console.assert(GM_NAMES.length === 128, '128 General MIDI programs');

// Load the sampled instrument for a track's program, sampling only the
// octaves the track plays (every 3 semitones; Tone.Sampler repitches between).
// Resolves to the fallback synth if anything fails or takes too long.
// shortcut: drums stay on the synth (this soundfont set has no GM drum kit); add a drum sampler if songs need it.
function loadInstrument(track) {
  if (track.isDrum) return Promise.resolve({ synth: makeSynth(true), real: true });
  const octaves = track.notes.map((n) => Math.floor(n.midi / 12) - 1);
  const lo = clamp(Math.min(...octaves), 1, 7), hi = clamp(Math.max(...octaves), 1, 7);
  const urls = {};
  for (let o = lo; o <= hi; o++) {
    for (const [key, file] of [['C', 'C'], ['D#', 'Eb'], ['F#', 'Gb'], ['A', 'A']]) urls[key + o] = `${file}${o}.mp3`;
  }
  return new Promise((resolve) => {
    let settled = false;
    const fallback = (err) => {
      if (settled) return;
      settled = true;
      console.warn(`Couldn't load ${GM_NAMES[track.program]}; using the synth instead.`, err);
      sampler.dispose();
      resolve({ synth: makeSynth(false), real: false });
    };
    const sampler = new Tone.Sampler({
      urls,
      baseUrl: `${SOUNDFONT_URL}${GM_NAMES[track.program]}-mp3/`,
      release: 1,
      onload: () => { if (!settled) { settled = true; resolve({ synth: sampler.toDestination(), real: true }); } },
      onerror: fallback,
    });
    sampler.volume.value = -8;
    setTimeout(() => fallback(new Error('timed out')), 20000);
  });
}

function unloadSong() {
  if (!song) return;
  Tone.Transport.stop();
  Tone.Transport.cancel();
  for (const t of song.tracks) { t.part?.dispose(); t.synth?.dispose(); }   // may still be loading
  song = null;
  resetPaint();
}

async function loadSong(arrayBuffer, title) {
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
      return { name: t.name || `Track ${i + 1}`, isDrum, program: t.instrument.number, notes, mute: false, solo: false };
    });

  if (tracks.length === 0) {
    $('status').textContent = `"${title}" has no notes.`;
    return;
  }

  // The song's pitch range, so x fills the canvas for this song. Drums and GM
  // sound effects (programs 120–127, e.g. Bird Tweet) aren't melodic, so they're
  // left out, and the 2nd–98th percentile is used so a few stray notes can't
  // stretch the map. Notes outside it clamp to the edges.
  const pitched = tracks.filter((t) => !t.isDrum && t.program < 120)
    .flatMap((t) => t.notes.map((n) => n.midi)).sort((a, b) => a - b);
  const lo = pitched.length ? percentile(pitched, 0.02) : 21;
  const hi = pitched.length ? percentile(pitched, 0.98) : 108;
  const thisSong = song = { duration: midi.duration, tracks, lo, hi };
  buildTimeline();
  playBtn.disabled = true;
  $('restart').disabled = true;
  $('status').textContent = `${title} — loading instruments…`;

  const loaded = await Promise.all(tracks.map(loadInstrument));
  if (song !== thisSong) {   // another song was loaded meanwhile
    for (const l of loaded) l.synth.dispose();
    return;
  }

  for (const [k, track] of tracks.entries()) {
    track.synth = loaded[k].synth;
    // Tone.Part calls this a moment before each note is due (in seconds).
    track.part = new Tone.Part((time, note) => {
      if (!isAudible(track)) return;
      const pitch = track.isDrum ? Tone.Frequency(note.midi - 24, 'midi') : Tone.Frequency(note.midi, 'midi');
      track.synth.triggerAttackRelease(pitch, track.isDrum ? 0.1 : note.duration, time, note.velocity);
      addNote(note, track);   // the stroke waits until songTime() reaches note.time, so it lands with the sound
    }, track.notes).start(0);
  }

  setPlaying(false);
  playBtn.disabled = false;
  $('restart').disabled = false;
  const fellBack = loaded.filter((l) => !l.real).length;
  $('status').textContent = `${title} — ${tracks.length} track(s), ${Math.round(song.duration)}s`
    + (fellBack ? ` (${fellBack} instrument(s) unavailable, using synth)` : '');
}

function releaseAll() {
  if (song) for (const t of song.tracks) t.synth?.releaseAll();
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
      const now = songTime();
      paintNotes(now);
      // Slow motion: the water advances flowSpeed seconds per real second, so
      // all motion slows together. Fade is divided by flowSpeed so it still
      // happens in real time.
      const speed = PAINT_CONFIG.flowSpeed;
      fluid.step(dt * speed, {
        curl: PAINT_CONFIG.swirl,
        velocityDissipation: 1 / PAINT_CONFIG.flowPersistence,
        dyeDissipation: 3 / COLOR_CONFIG.fadeSeconds / speed,   // ~95% gone after fadeSeconds (real time)
        noise: PAINT_CONFIG.flowNoise,
        bleed: PAINT_CONFIG.bleed,   // tied to water time, so blur stays in proportion to motion
        time: now * speed,   // the random currents change slowly too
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

$('clear').onclick = () => { lastByNote = new Map(); if (fluid) fluid.clear(); };   // strokes in progress keep painting; repeats start fresh

// The canvas is redrawn every frame, so switching modes re-renders the current paint.
$('mode').onclick = () => {
  mode = mode === 'paint' ? 'light' : 'paint';
  $('mode').textContent = `Mode: ${mode}`;
};

function toggleTimeline() {
  const hidden = document.body.classList.toggle('no-timeline');
  $('timeline-toggle').textContent = hidden ? 'Show timeline' : 'Hide timeline';
  if (!hidden) drawTimeline();   // resizes while hidden drew at zero width
}
$('timeline-toggle').onclick = toggleTimeline;
// Only notes painted after the switch change colour; the timeline redraws in the new colours.
function toggleColorMode() {
  colorMode = colorMode === 'chromatic' ? 'scriabin' : 'chromatic';
  const name = colorMode === 'chromatic' ? 'Chromatic' : 'Scriabin';
  $('color-mode').textContent = `Colors: ${name}`;
  $('color-mode-label').textContent = name;
  drawTimeline();
}
$('color-mode').onclick = toggleColorMode;
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
  if (e.key === 'h' || e.key === 'H') toggleTimeline();
  if (e.key === 'c' || e.key === 'C') toggleColorMode();
});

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
