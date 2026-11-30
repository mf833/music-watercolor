// fluid.js — GPU fluid simulation with a watercolor display, for MIDI Watercolor.
//
// The simulation (the shaders for splats, advection, curl, vorticity,
// divergence, pressure and gradient subtraction, plus the order of the steps)
// is adapted from WebGL-Fluid-Simulation by Pavel Dobryakov:
//   https://github.com/PavelDoGreat/WebGL-Fluid-Simulation
// Changes from the original: trimmed to the core simulation, WebGL2 only,
// splats carry 4 channels (alpha = pigment amount) and are added with
// blending inside a small box, plus new curl-noise and bleed passes and a new
// watercolor display shader in place of the original bloom/sunrays/shading.
//
// ---------------------------------------------------------------------------
// MIT License
//
// Copyright (c) 2017 Pavel Dobryakov
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
// ---------------------------------------------------------------------------
//
// HOW IT WORKS (short version)
// - "velocity" texture: how the water moves at each point.
// - "dye" texture: the pigment. rgb = colour × amount, alpha = amount.
//   Storing both lets paint mode compute how much light the pigment absorbs
//   (amount − colour×amount) and light mode use the colour as emitted light.
// - Every frame, step() moves the water (and the pigment riding on it), and
//   render() draws the pigment as watercolor on paper.

// Returns the fluid object, or null if this browser can't run it.
function createFluid(canvas) {
  const gl = canvas.getContext('webgl2', { alpha: false, depth: false, stencil: false, antialias: false });
  if (!gl) return null;
  // Needed to render into floating-point textures (the sim stores fractional values).
  if (!gl.getExtension('EXT_color_buffer_float')) return null;

  const SIM_RESOLUTION = 128;   // velocity grid (short side). Low = cheap, smooth motion.
  const DYE_RESOLUTION = 720;   // pigment grid (short side). High = fine wispy detail.
  const PRESSURE_ITERATIONS = 20;
  const PRESSURE_KEEP = 0.8;    // fraction of last frame's pressure reused as a starting guess

  // ---- Shaders -------------------------------------------------------------
  const vertexSource = `
    precision highp float;
    attribute vec2 aPosition;
    varying vec2 vUv, vL, vR, vT, vB;   // this pixel and its left/right/top/bottom neighbours
    uniform vec2 texelSize;
    void main () {
      vUv = aPosition * 0.5 + 0.5;
      vL = vUv - vec2(texelSize.x, 0.0);
      vR = vUv + vec2(texelSize.x, 0.0);
      vT = vUv + vec2(0.0, texelSize.y);
      vB = vUv - vec2(0.0, texelSize.y);
      gl_Position = vec4(aPosition, 0.0, 1.0);
    }`;

  const HEADER = `precision highp float; precision highp sampler2D; varying vec2 vUv, vL, vR, vT, vB;`;

  // A soft round blob of `color` (velocity or pigment) at `point`.
  // It is *added* to the target with blending (see splat() below).
  const splatSource = HEADER + `
    uniform float aspectRatio;
    uniform vec4 color;
    uniform vec2 point;
    uniform float radius;
    void main () {
      vec2 p = vUv - point;
      p.x *= aspectRatio;
      gl_FragColor = exp(-dot(p, p) / radius) * color;
    }`;

  // Smooth random numbers, shared by the curl-noise and display shaders.
  const NOISE = `
    float hash (vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
    float noise (vec2 p) {
      vec2 i = floor(p), f = fract(p);
      vec2 u = f * f * (3.0 - 2.0 * f);
      return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x),
                 mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y);
    }`;

  // Curl noise: gentle swirling currents that slowly change over time. Taking
  // the "curl" of a noise field gives flow that never piles up or empties out.
  const curlNoiseSource = HEADER + NOISE + `
    uniform sampler2D uVelocity;
    uniform float aspectRatio;
    uniform float time;
    uniform float strength;
    uniform float dt;
    float field (vec2 p) { return noise(p) + 0.5 * noise(p * 2.1 + 7.3); }
    void main () {
      vec2 p = vec2(vUv.x * aspectRatio, vUv.y) * 3.0 + vec2(time * 0.07, -time * 0.05);
      float e = 0.02;
      float dx = field(p + vec2(e, 0.0)) - field(p - vec2(e, 0.0));
      float dy = field(p + vec2(0.0, e)) - field(p - vec2(0.0, e));
      vec2 force = vec2(dy, -dx) / (2.0 * e);
      gl_FragColor = vec4(texture2D(uVelocity, vUv).xy + force * strength * dt, 0.0, 1.0);
    }`;

  // Bleed: blend each pixel a little toward its neighbours, so pigment edges
  // spread and feather outward like wet-on-wet watercolor.
  const bleedSource = HEADER + `
    uniform sampler2D uSource;
    uniform vec2 texelSize;
    uniform float amount;
    void main () {
      vec2 s = texelSize * 3.0;
      vec4 avg = 0.25 * (texture2D(uSource, vUv + vec2(s.x, 0.0)) + texture2D(uSource, vUv - vec2(s.x, 0.0))
                       + texture2D(uSource, vUv + vec2(0.0, s.y)) + texture2D(uSource, vUv - vec2(0.0, s.y)));
      gl_FragColor = mix(texture2D(uSource, vUv), avg, amount);
    }`;

  // Move a quantity along the velocity field (look back along the flow), and let it fade.
  const advectionSource = HEADER + `
    uniform sampler2D uVelocity;
    uniform sampler2D uSource;
    uniform vec2 texelSize;
    uniform float dt;
    uniform float dissipation;
    void main () {
      vec2 coord = vUv - dt * texture2D(uVelocity, vUv).xy * texelSize;
      gl_FragColor = texture2D(uSource, coord) / (1.0 + dissipation * dt);
    }`;

  const divergenceSource = HEADER + `
    uniform sampler2D uVelocity;
    void main () {
      float L = texture2D(uVelocity, vL).x;
      float R = texture2D(uVelocity, vR).x;
      float T = texture2D(uVelocity, vT).y;
      float B = texture2D(uVelocity, vB).y;
      vec2 C = texture2D(uVelocity, vUv).xy;
      if (vL.x < 0.0) { L = -C.x; }   // walls: water bounces off the canvas edges
      if (vR.x > 1.0) { R = -C.x; }
      if (vT.y > 1.0) { T = -C.y; }
      if (vB.y < 0.0) { B = -C.y; }
      gl_FragColor = vec4(0.5 * (R - L + T - B), 0.0, 0.0, 1.0);
    }`;

  const curlSource = HEADER + `
    uniform sampler2D uVelocity;
    void main () {
      float L = texture2D(uVelocity, vL).y;
      float R = texture2D(uVelocity, vR).y;
      float T = texture2D(uVelocity, vT).x;
      float B = texture2D(uVelocity, vB).x;
      gl_FragColor = vec4(0.5 * (R - L - T + B), 0.0, 0.0, 1.0);
    }`;

  // Vorticity confinement: strengthens existing swirls so the water curls.
  const vorticitySource = HEADER + `
    uniform sampler2D uVelocity;
    uniform sampler2D uCurl;
    uniform float curl;
    uniform float dt;
    void main () {
      float L = texture2D(uCurl, vL).x;
      float R = texture2D(uCurl, vR).x;
      float T = texture2D(uCurl, vT).x;
      float B = texture2D(uCurl, vB).x;
      float C = texture2D(uCurl, vUv).x;
      vec2 force = 0.5 * vec2(abs(T) - abs(B), abs(R) - abs(L));
      force /= length(force) + 0.0001;
      force *= curl * C;
      force.y *= -1.0;
      vec2 velocity = texture2D(uVelocity, vUv).xy + force * dt;
      // Soft cushion at the walls: water slows as it nears an edge, so it bounces back gently.
      vec2 nearWall = 1.0 - smoothstep(0.0, 0.1, min(vUv, 1.0 - vUv));
      velocity /= 1.0 + 4.0 * dt * nearWall;
      gl_FragColor = vec4(clamp(velocity, -1000.0, 1000.0), 0.0, 1.0);
    }`;

  const pressureSource = HEADER + `
    uniform sampler2D uPressure;
    uniform sampler2D uDivergence;
    void main () {
      float L = texture2D(uPressure, vL).x;
      float R = texture2D(uPressure, vR).x;
      float T = texture2D(uPressure, vT).x;
      float B = texture2D(uPressure, vB).x;
      float divergence = texture2D(uDivergence, vUv).x;
      gl_FragColor = vec4((L + R + B + T - divergence) * 0.25, 0.0, 0.0, 1.0);
    }`;

  // Subtract the pressure gradient so the water doesn't compress (keeps swirls swirly).
  const gradientSubtractSource = HEADER + `
    uniform sampler2D uPressure;
    uniform sampler2D uVelocity;
    void main () {
      float L = texture2D(uPressure, vL).x;
      float R = texture2D(uPressure, vR).x;
      float T = texture2D(uPressure, vT).x;
      float B = texture2D(uPressure, vB).x;
      vec2 velocity = texture2D(uVelocity, vUv).xy - vec2(R - L, T - B);
      gl_FragColor = vec4(velocity, 0.0, 1.0);
    }`;

  const scaleSource = HEADER + `
    uniform sampler2D uTexture;
    uniform float value;
    void main () { gl_FragColor = value * texture2D(uTexture, vUv); }`;

  // Watercolor display: turns the pigment texture into paint on paper.
  const displaySource = HEADER + `
    uniform sampler2D uDye;
    uniform vec2 dyeTexel;
    uniform vec2 resolution;     // canvas size in pixels (paper texture is fixed to the screen)
    uniform float paintMode;     // 1 = pigment on paper, 0 = light on black
    uniform vec3 paper;          // paper / background colour
    uniform float density;       // overall paint strength
    uniform float edgeDarkness;  // extra pigment at the rim of each shape
    uniform float edgeWidth;     // rim width, in pigment-grid cells
    uniform float granulation;   // speckle inside the paint
    uniform float paperTexture;  // visible paper grain
    uniform float minTransmit;   // overlap cap: the darkest a colour channel may get
    uniform float maxPigment;    // most pigment one spot can hold, so piled-up strokes don't go black
    ` + NOISE + `
    float fbm (vec2 p) {
      float v = 0.0, a = 0.5;
      for (int i = 0; i < 5; i++) { v += a * noise(p); p *= 2.03; a *= 0.5; }
      return v;
    }

    // Is this spot "wet" (painted)? The threshold wobbles with the paper
    // height so shape edges come out feathered and ragged, not perfectly smooth.
    float wet (float amount, float h) {
      float t = 0.07 * (0.5 + h);   // below this much pigment, the paper stays clean
      return smoothstep(t, t * 4.0, amount);
    }

    void main () {
      vec2 px = vUv * resolution;
      // Paper height: soft blotches + fine grain. 0 = valley, 1 = bump.
      float h = clamp(0.6 * fbm(px / 70.0) + 0.4 * noise(px / 1.6), 0.0, 1.0);

      vec4 d = texture2D(uDye, vUv);
      float w = wet(d.a, h);

      // Edge darkening: the more of the surrounding ring is dry paper,
      // the closer we are to a shape's rim, where pigment pools.
      float ring = 0.0;
      for (int i = 0; i < 8; i++) {
        float angle = float(i) * 0.7853982;
        ring += wet(texture2D(uDye, vUv + vec2(cos(angle), sin(angle)) * edgeWidth * dyeTexel).a, h);
      }
      float rim = w * (1.0 - ring / 8.0);

      // Granulation: pigment settles into the paper's valleys.
      float grain = 1.0 + granulation * (1.0 - 2.0 * h);

      // Split pigment into its colour (0..1) and how much there is, then cap
      // the amount: overlapping strokes mix their colours but never pile up to black.
      vec3 hue = clamp(d.rgb / max(d.a, 0.0001), 0.0, 1.0);
      float amount = min(d.a * density, maxPigment);
      float strength = amount * w * (1.0 + edgeDarkness * 2.0 * rim) * max(grain, 0.0);

      if (paintMode > 0.5) {
        // Subtractive: pigment absorbs the complement of its colour (Beer–Lambert).
        vec3 absorbed = (1.0 - hue) * strength;
        vec3 transmit = max(exp(-absorbed), minTransmit);
        vec3 paperColor = paper * (1.0 - paperTexture * 0.15 * (1.0 - h));
        gl_FragColor = vec4(paperColor * transmit, 1.0);
      } else {
        // Additive: the colour glows on a dark background.
        vec3 light = 1.0 - exp(-hue * strength);
        gl_FragColor = vec4(min(paper + light * (1.0 - paper), 1.0 - minTransmit), 1.0);
      }
    }`;

  // ---- Small WebGL helpers --------------------------------------------------
  function compile(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
    return shader;
  }

  const vertexShader = compile(gl.VERTEX_SHADER, vertexSource);

  function makeProgram(fragmentSource) {
    const program = gl.createProgram();
    gl.attachShader(program, vertexShader);
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fragmentSource));
    gl.bindAttribLocation(program, 0, 'aPosition');
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
    const uniforms = {};
    const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < count; i++) {
      const name = gl.getActiveUniform(program, i).name;
      uniforms[name] = gl.getUniformLocation(program, name);
    }
    return { program, uniforms };
  }

  const programs = {
    splat: makeProgram(splatSource),
    advection: makeProgram(advectionSource),
    divergence: makeProgram(divergenceSource),
    curl: makeProgram(curlSource),
    vorticity: makeProgram(vorticitySource),
    pressure: makeProgram(pressureSource),
    gradientSubtract: makeProgram(gradientSubtractSource),
    scale: makeProgram(scaleSource),
    curlNoise: makeProgram(curlNoiseSource),
    bleed: makeProgram(bleedSource),
    display: makeProgram(displaySource),
  };

  // One rectangle covering the whole screen; every pass draws it.
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, -1, 1, 1, 1, 1, -1]), gl.STATIC_DRAW);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array([0, 1, 2, 0, 2, 3]), gl.STATIC_DRAW);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.enableVertexAttribArray(0);

  // A texture we can draw into (a "render target").
  function createTarget(width, height) {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('float render target unsupported');
    return { texture, fbo, width, height, texel: [1 / width, 1 / height] };
  }

  // Two targets we ping-pong between: read last frame's values, write new ones.
  function createDouble(width, height) {
    const pair = {
      read: createTarget(width, height),
      write: createTarget(width, height),
      swap() { [pair.read, pair.write] = [pair.write, pair.read]; },
    };
    return pair;
  }

  const aspect = canvas.width / canvas.height;
  const size = (res) => (aspect >= 1 ? [Math.round(res * aspect), res] : [res, Math.round(res / aspect)]);
  const [simW, simH] = size(SIM_RESOLUTION);
  const [dyeW, dyeH] = size(DYE_RESOLUTION);

  const velocity = createDouble(simW, simH);
  const pressure = createDouble(simW, simH);
  const divergence = createTarget(simW, simH);
  const curl = createTarget(simW, simH);
  const dye = createDouble(dyeW, dyeH);

  // Run a shader program over a whole target (or the screen when target is null).
  // Uniform values: number -> float, array -> vec2/3/4, render target -> its texture.
  function run(prog, target, values) {
    gl.useProgram(prog.program);
    let unit = 0;
    for (const [name, value] of Object.entries(values)) {
      const location = prog.uniforms[name];
      if (location === undefined) continue;   // uniform not used by this shader
      if (value.texture) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, value.texture);
        gl.uniform1i(location, unit++);
      } else if (typeof value === 'number') {
        gl.uniform1f(location, value);
      } else {
        gl[`uniform${value.length}fv`](location, value);
      }
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fbo : null);
    gl.viewport(0, 0, target ? target.width : gl.drawingBufferWidth, target ? target.height : gl.drawingBufferHeight);
    gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
  }

  function clearTarget(target) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  // ---- Public API -----------------------------------------------------------
  return {
    // Push the water at (x, y) by (dx, dy) and drop in pigment.
    // x, y: 0..1 (0,0 = bottom-left). color: [r×amount, g×amount, b×amount, amount].
    // radius: blob size (squared, in fractions of the canvas height).
    // The blob is added with blending, and only inside a small box around it
    // (the scissor), so thousands of small splats per second stay cheap.
    splat(x, y, dx, dy, color, radius) {
      const reach = 3 * Math.sqrt(radius);   // beyond 3 radii the blob is invisible
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.enable(gl.SCISSOR_TEST);
      for (const [target, value] of [[velocity.read, [dx, dy, 0, 0]], [dye.read, color]]) {
        const x0 = Math.max(0, Math.floor((x - reach / aspect) * target.width));
        const y0 = Math.max(0, Math.floor((y - reach) * target.height));
        gl.scissor(x0, y0, Math.ceil((2 * reach / aspect) * target.width) + 2, Math.ceil(2 * reach * target.height) + 2);
        run(programs.splat, target, { aspectRatio: aspect, point: [x, y], radius, color: value });
      }
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.BLEND);
    },

    // Advance the simulation by dt seconds.
    // settings: { curl, velocityDissipation, dyeDissipation, noise, bleed, time }
    step(dt, settings) {
      const texelSize = velocity.read.texel;
      run(programs.curl, curl, { texelSize, uVelocity: velocity.read });

      run(programs.vorticity, velocity.write, { texelSize, uVelocity: velocity.read, uCurl: curl, curl: settings.curl, dt });
      velocity.swap();

      run(programs.curlNoise, velocity.write, {
        uVelocity: velocity.read, aspectRatio: aspect, time: settings.time, strength: settings.noise, dt,
      });
      velocity.swap();

      run(programs.divergence, divergence, { texelSize, uVelocity: velocity.read });

      run(programs.scale, pressure.write, { uTexture: pressure.read, value: PRESSURE_KEEP });
      pressure.swap();
      for (let i = 0; i < PRESSURE_ITERATIONS; i++) {
        run(programs.pressure, pressure.write, { texelSize, uPressure: pressure.read, uDivergence: divergence });
        pressure.swap();
      }

      run(programs.gradientSubtract, velocity.write, { texelSize, uPressure: pressure.read, uVelocity: velocity.read });
      velocity.swap();

      run(programs.advection, velocity.write, {
        texelSize, uVelocity: velocity.read, uSource: velocity.read, dt, dissipation: settings.velocityDissipation,
      });
      velocity.swap();

      run(programs.advection, dye.write, {
        texelSize, uVelocity: velocity.read, uSource: dye.read, dt, dissipation: settings.dyeDissipation,
      });
      dye.swap();

      run(programs.bleed, dye.write, { uSource: dye.read, texelSize: dye.read.texel, amount: Math.min(settings.bleed * dt, 0.5) });
      dye.swap();
    },

    // Draw the pigment to the canvas. look: see the display shader's uniforms.
    render(look) {
      run(programs.display, null, {
        uDye: dye.read, dyeTexel: dye.read.texel, resolution: [gl.drawingBufferWidth, gl.drawingBufferHeight], ...look,
      });
    },

    // Wipe all pigment and stop all motion.
    clear() {
      for (const t of [velocity.read, velocity.write, pressure.read, pressure.write, dye.read, dye.write]) clearTarget(t);
    },
  };
}
