// RESPONSIBILITY: WebGL2 core — state, init, shader compile, render loop, UI handlers
// INPUTS:  DOM events; glsl-io.js (openPicker, loadImageFile, rebuildTextureChips, removeTexture)
// OUTPUTS: live WebGL2 render on #glCanvas

// ─────────────────────────────────────────────
// State
// ─────────────────────────────────────────────
let gl;
let program      = null;
let animationId  = null;
let startTime    = performance.now() / 1000;
let pausedTime   = 0;
let isPlaying    = true;
let currentMode  = "effect";
let transitionProgress = 0;

let textureSlots = []; // { glTexture, name, dataUrl, width, height }
let mousePos     = { x: 0, y: 0 };
let frameCount   = 0;
let lastFpsTime  = performance.now();
let currentFps   = 0;
let quadBuffer   = null;
let contextLost  = false;

// ─────────────────────────────────────────────
// Default shader bodies
// ─────────────────────────────────────────────
const defaultEffectShader = `void main() {
    // Animated gradient — visible without uploading any image
    float t = iTime * 0.6;
    float wave = 0.5 + 0.5 * sin(vUv.x * 5.0 + t);
    vec3 grad = mix(
        vec3(0.47, 0.36, 0.98),   // accent purple
        vec3(0.36, 0.55, 0.98),   // accent blue
        vUv.y + 0.2 * wave
    );
    // Blend with uploaded image if present
    vec4 img = texture(iChannel0, vUv);
    float hasImg = step(0.001, img.a * (img.r + img.g + img.b));
    fragColor = mix(vec4(grad, 1.0), img, hasImg * 0.9);
}`;

const defaultTransitionShader = `void main() {
    vec4 a = texture(iChannel0, vUv);
    vec4 b = texture(iChannel1, vUv);
    fragColor = mix(a, b, smoothstep(0.0, 1.0, progress));
}`;

// ─────────────────────────────────────────────
// Vertex shader source
// ─────────────────────────────────────────────
const VERTEX_SOURCE = `#version 300 es
in vec4 a_position;
out vec2 vUv;
void main() {
    vUv = a_position.xy * 0.5 + 0.5;
    gl_Position = a_position;
}`;

// ─────────────────────────────────────────────
// GLSL fragment shader header — always injected
// ─────────────────────────────────────────────
const SHADER_HEADER = `#version 300 es
precision highp float;
precision highp sampler2D;

uniform sampler2D iChannel0;
uniform sampler2D iChannel1;
uniform sampler2D iChannel2;
uniform sampler2D iChannel3;
uniform vec2      iResolution;
uniform float     iTime;
uniform vec4      iMouse;
uniform float     progress;
uniform float     ratio;
uniform float     ratio2;
uniform float     ratioA;
uniform float     ratioB;

in  vec2 vUv;
out vec4 fragColor;

// Transition helpers
vec4 getFromColor(vec2 uv) { return texture(iChannel0, uv); }
vec4 getToColor(vec2 uv)   { return texture(iChannel1, uv); }
`;

// ─────────────────────────────────────────────
// Preprocessor — strips duplicate declarations, normalises names
// ─────────────────────────────────────────────
function preprocessForWebGL2(source) {
  /** Strip duplicate GLSL declarations and normalise names. source: string → string */
  let code = source;

  code = code.replace(/^\s*#version.*$/gm, "");
  code = code.replace(/^\s*precision\s+.*$/gm, "");
  code = code.replace(/^\s*uniform\s+sampler2D\s+iChannel[0-3]\s*;.*$/gm, "");
  code = code.replace(/^\s*uniform\s+vec2\s+iResolution\s*;.*$/gm, "");
  code = code.replace(/^\s*uniform\s+float\s+iTime\s*;.*$/gm, "");
  code = code.replace(/^\s*uniform\s+vec4\s+iMouse\s*;.*$/gm, "");
  code = code.replace(/^\s*uniform\s+float\s+progress\s*;.*$/gm, "");
  code = code.replace(/^\s*uniform\s+float\s+ratio\b.*$/gm, "");
  code = code.replace(/^\s*uniform\s+float\s+ratio2\b.*$/gm, "");
  code = code.replace(/^\s*uniform\s+float\s+ratioA\b.*$/gm, "");
  code = code.replace(/^\s*uniform\s+float\s+ratioB\b.*$/gm, "");
  code = code.replace(/^\s*in\s+vec2\s+\w+\s*;.*$/gm, "");
  code = code.replace(/\bTexCoords\b/g, "vUv");
  code = code.replace(/\btexCoord\b/g, "vUv");
  code = code.replace(/\bTexCoord\b/g, "vUv");
  code = code.replace(/^\s*out\s+vec4\s+\w+\s*;.*$/gm, "");
  code = code.replace(/\bFragColor\b/g, "fragColor");
  code = code.replace(/\bgl_FragColor\b/g, "fragColor");
  code = code.replace(/^\s*vec4\s+getFromColor\s*\(.*?\)\s*\{[^}]*\}/gm, "");
  code = code.replace(/^\s*vec4\s+getToColor\s*\(.*?\)\s*\{[^}]*\}/gm, "");

  // ShaderToy mainImage() → void main()
  if (/void\s+mainImage\s*\(/.test(code)) {
    code = code.replace(/iResolution\.xy/g, "iResolution");
    code += `\n\nvoid main() {\n    mainImage(fragColor, gl_FragCoord.xy);\n}`;
  }

  // gl-transitions vec4 transition(vec2) → void main()
  if (/vec4\s+transition\s*\(\s*vec2/.test(code) && !/void\s+main\s*\(/.test(code)) {
    code += `\n\nvoid main() {\n    fragColor = transition(vUv);\n}`;
  }

  return SHADER_HEADER + code;
}

// ─────────────────────────────────────────────
// WebGL2 shader/program helpers
// ─────────────────────────────────────────────
function createShader(type, source) {
  /** Compile a WebGL2 shader or throw with the info log. type, source → WebGLShader */
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const err = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(err);
  }
  return shader;
}

function createProgram(vs, fs) {
  /** Link a WebGL2 program from vertex and fragment shaders. vs, fs → WebGLProgram */
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const err = gl.getProgramInfoLog(prog);
    gl.deleteProgram(prog);
    throw new Error(err);
  }
  return prog;
}

// ─────────────────────────────────────────────
// Init — WebGL2 context, event listeners
// ─────────────────────────────────────────────
function init() {
  /** Boot WebGL2, attach all event listeners, compile and start the render loop. → void */
  const canvas  = document.getElementById("glCanvas");
  const wrapper = document.getElementById("canvasWrapper");

  gl = canvas.getContext("webgl2", { antialias: true, premultipliedAlpha: false });
  if (!gl) {
    setStatus("WebGL2 not supported — try Chrome or Edge", "error");
    return;
  }

  // ── Context lost / restored ──
  canvas.addEventListener("webglcontextlost", (e) => {
    e.preventDefault();
    contextLost  = true;
    if (animationId) cancelAnimationFrame(animationId);
    animationId  = null;
    program      = null;
    quadBuffer   = null;
    setStatus("WebGL context lost — will restore", "error");
  });

  canvas.addEventListener("webglcontextrestored", () => {
    contextLost = false;
    const oldSlots = textureSlots.slice();
    textureSlots   = [];
    let pending    = oldSlots.length;
    if (pending === 0) { compileAndRun(); animate(); setStatus("Context restored", "success"); return; }
    oldSlots.forEach((slot) => {
      const img = new Image();
      img.onload = () => {
        loadImageFile(new File([], slot.name)); // re-upload from dataUrl is complex; just reload
        pending--;
        if (pending === 0) setStatus("Context restored — please re-upload textures", "success");
      };
      img.src = slot.dataUrl;
    });
  });

  document.getElementById("codeEditor").value = defaultEffectShader;
  updateUniformsBar();

  // ── Mouse / touch position ──
  canvas.addEventListener("mousemove", (e) => {
    const rect = canvas.getBoundingClientRect();
    mousePos.x = e.clientX - rect.left;
    mousePos.y = canvas.height - (e.clientY - rect.top);
  });
  canvas.addEventListener("touchmove", (e) => {
    e.preventDefault();
    const rect  = canvas.getBoundingClientRect();
    const touch = e.touches[0];
    mousePos.x = touch.clientX - rect.left;
    mousePos.y = canvas.height - (touch.clientY - rect.top);
  }, { passive: false });
  canvas.addEventListener("touchstart", (e) => {
    const rect  = canvas.getBoundingClientRect();
    const touch = e.touches[0];
    mousePos.x = touch.clientX - rect.left;
    mousePos.y = canvas.height - (touch.clientY - rect.top);
  }, { passive: true });

  // ── Unified file picker (glsl-io.js) ──
  document.getElementById("fileInput").addEventListener("change", handleFileInput);

  // ── Drag & drop images onto canvas ──
  wrapper.addEventListener("dragover",  (e) => { e.preventDefault(); wrapper.classList.add("drag-over"); });
  wrapper.addEventListener("dragleave", ()  => wrapper.classList.remove("drag-over"));
  wrapper.addEventListener("drop", (e) => {
    e.preventDefault();
    wrapper.classList.remove("drag-over");
    const file = e.dataTransfer.files[0];
    if (file && file.type.startsWith("image/")) loadImageFile(file);
  });

  // ── Ctrl/Cmd+Enter to compile ──
  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      compileAndRun();
    }
  });

  // ── Tab key in editor ──
  const editor = document.getElementById("codeEditor");
  editor.addEventListener("keydown", (e) => {
    if (e.key === "Tab") {
      e.preventDefault();
      const s = editor.selectionStart, end = editor.selectionEnd;
      editor.value = editor.value.substring(0, s) + "    " + editor.value.substring(end);
      editor.selectionStart = editor.selectionEnd = s + 4;
    }
  });

  // ── Auto-resize canvas when no image is loaded ──
  const resizeObserver = new ResizeObserver((entries) => {
    if (textureSlots.length > 0) return;
    for (const entry of entries) {
      const w = Math.floor(entry.contentRect.width);
      const h = Math.floor(entry.contentRect.height);
      if (w > 0 && h > 0) {
        canvas.width  = w;
        canvas.height = h;
        document.getElementById("resInfo").textContent = w + "×" + h;
      }
    }
  });
  resizeObserver.observe(wrapper);

  compileAndRun();
  animate();
}

// ─────────────────────────────────────────────
// Mode toggle — Effect / Transition
// ─────────────────────────────────────────────
function setMode(mode) {
  /** Switch editor mode between effect and transition. mode: "effect"|"transition" → void */
  currentMode = mode;
  document.querySelectorAll(".mode-btn").forEach((b) =>
    b.classList.toggle("active", b.dataset.mode === mode),
  );
  document.getElementById("transitionControls")
    .classList.toggle("visible", mode === "transition");

  document.getElementById("codeEditor").value =
    mode === "effect" ? defaultEffectShader : defaultTransitionShader;
  updateUniformsBar();
  compileAndRun();
}

function updateUniformsBar() {
  /** Update the hints bar below the editor. → void */
  const bar = document.getElementById("uniformsBar");
  bar.innerHTML = `
    <span>Auto-injected:</span>
    <code>#version 300 es</code>
    <code>in vec2 vUv</code>
    <code>out vec4 fragColor</code>
    <span>│</span>
    <code>iChannel0</code> <code>iChannel1</code>
    <code>iResolution</code> <code>iTime</code> <code>iMouse</code>
    <span style="color:var(--success)">— just write void main() { }</span>
  `;
}

// ─────────────────────────────────────────────
// Compile
// ─────────────────────────────────────────────
function compileAndRun() {
  /** Compile the editor code into a WebGL2 program. → void */
  if (contextLost) return;
  const source = document.getElementById("codeEditor").value;

  let fragSource;
  try {
    fragSource = preprocessForWebGL2(source);
  } catch (e) {
    setStatus("Preprocess error: " + e.message, "error");
    return;
  }

  try {
    const vs = createShader(gl.VERTEX_SHADER,   VERTEX_SOURCE);
    const fs = createShader(gl.FRAGMENT_SHADER, fragSource);

    if (program) gl.deleteProgram(program);
    program = createProgram(vs, fs);

    if (!quadBuffer) {
      quadBuffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
      gl.bufferData(gl.ARRAY_BUFFER,
        new Float32Array([-1,-1, 1,-1, -1,1, -1,1, 1,-1, 1,1]),
        gl.STATIC_DRAW);
    } else {
      gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
    }

    const posLoc = gl.getAttribLocation(program, "a_position");
    gl.useProgram(program);
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

    setStatus("Compiled successfully", "success");
  } catch (err) {
    setStatus("Compile error: " + err.message, "error");
  }
}

function showPreprocessed() {
  /** Log the preprocessed shader source to the browser console. → void */
  const source = document.getElementById("codeEditor").value;
  console.log("═══ PREPROCESSED SHADER ═══\n" + preprocessForWebGL2(source));
  setStatus("Preprocessed shader logged to browser console (F12)", "success");
}

// ─────────────────────────────────────────────
// Render
// ─────────────────────────────────────────────
function render() {
  /** Set uniforms and submit one WebGL2 draw call. → void */
  if (!program || contextLost) return;

  const canvas = gl.canvas;
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.clearColor(0, 0, 0, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.useProgram(program);

  const now  = performance.now() / 1000;
  const time = isPlaying ? now - startTime : pausedTime;

  const u = (name) => gl.getUniformLocation(program, name);

  gl.uniform1f(u("iTime"),       time);
  gl.uniform2f(u("iResolution"), canvas.width, canvas.height);
  gl.uniform4f(u("iMouse"),      mousePos.x, mousePos.y, 0, 0);
  gl.uniform1f(u("progress"),    transitionProgress);
  gl.uniform1f(u("ratio"),       canvas.width / canvas.height);
  gl.uniform1f(u("ratio2"),      canvas.width / canvas.height);
  gl.uniform1f(u("ratioA"),
    textureSlots.length > 0 ? textureSlots[0].width / textureSlots[0].height : 1.0);
  gl.uniform1f(u("ratioB"),
    textureSlots.length > 1 ? textureSlots[1].width / textureSlots[1].height : 1.0);

  for (let i = 0; i < Math.min(textureSlots.length, 4); i++) {
    const loc = u("iChannel" + i);
    if (loc) {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, textureSlots[i].glTexture);
      gl.uniform1i(loc, i);
    }
  }

  gl.drawArrays(gl.TRIANGLES, 0, 6);

  // FPS counter
  frameCount++;
  if (now - lastFpsTime >= 1) {
    currentFps  = frameCount;
    frameCount  = 0;
    lastFpsTime = now;
  }
  document.getElementById("fpsCounter").textContent = currentFps + " fps";
  document.getElementById("timeInfo").textContent   = time.toFixed(2) + "s";
}

function animate() {
  /** Request the next animation frame and render. → void */
  render();
  animationId = requestAnimationFrame(animate);
}

// ─────────────────────────────────────────────
// Playback controls
// ─────────────────────────────────────────────
function togglePlayPause() {
  /** Toggle between play and pause states. → void */
  const btn = document.getElementById("playPauseBtn");
  if (isPlaying) {
    pausedTime = performance.now() / 1000 - startTime;
    isPlaying  = false;
    btn.textContent = "▶";
    btn.classList.remove("active");
  } else {
    startTime = performance.now() / 1000 - pausedTime;
    isPlaying = true;
    btn.textContent = "⏸";
    btn.classList.add("active");
  }
}

function resetTime() {
  /** Reset shader time to zero. → void */
  startTime  = performance.now() / 1000;
  pausedTime = 0;
}

function onProgressChange(val) {
  /** Update transition progress from slider. val: string → void */
  transitionProgress = parseFloat(val);
  document.getElementById("progressValue").textContent =
    (transitionProgress * 100).toFixed(1) + "%";
}

// ─────────────────────────────────────────────
// Status bar + error toast
// ─────────────────────────────────────────────
function setStatus(message, type) {
  /** Update the status bar and error toast. message: string, type: "success"|"error"|"" → void */
  document.getElementById("statusText").textContent = message;
  document.getElementById("statusDot").className    = "status-dot " + (type || "");

  const bar = document.getElementById("statusBar");
  if (bar) bar.classList.toggle("has-error", type === "error");

  const toast = document.getElementById("errorToast");
  if (toast) {
    if (type === "error") {
      toast.textContent = message;
      toast.classList.add("visible");
    } else {
      toast.classList.remove("visible");
    }
  }
}

// ─────────────────────────────────────────────
// Mobile tab switching
// ─────────────────────────────────────────────
function switchMobileTab(tab) {
  /** Show code or preview panel on mobile. tab: "code"|"preview" → void */
  const editorPanel  = document.getElementById("editorPanel");
  const previewPanel = document.getElementById("previewPanel");
  const tabCode      = document.getElementById("tabCode");
  const tabPreview   = document.getElementById("tabPreview");

  if (tab === "code") {
    editorPanel.classList.remove("mobile-hidden");
    previewPanel.classList.add("mobile-hidden");
    tabCode.classList.add("active");
    tabPreview.classList.remove("active");
  } else {
    previewPanel.classList.remove("mobile-hidden");
    editorPanel.classList.add("mobile-hidden");
    tabPreview.classList.add("active");
    tabCode.classList.remove("active");
  }
}

// ─────────────────────────────────────────────
// Boot
// ─────────────────────────────────────────────
window.addEventListener("load", () => {
  if (window.innerWidth <= 768) {
    document.getElementById("previewPanel").classList.add("mobile-hidden");
  }
  init();
});
window.addEventListener("beforeunload", () => {
  if (animationId) cancelAnimationFrame(animationId);
});
