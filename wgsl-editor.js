// RESPONSIBILITY: WebGPU core — state, init, compile, render loop, UI handlers
// INPUTS:  DOM events; functions from wgsl-shader.js (buildEffectModule/buildTransitionModule)
//          and wgsl-io.js (openPicker, loadImageFile, rebuildTextureChips, removeTexture)
// OUTPUTS: live WebGPU render on #glCanvas

// ─────────────────────────────────────────────
// State
// ─────────────────────────────────────────────
let device, ctx, canvasFormat;
let pipeline     = null;
let uniformBuffer = null;
let sampler      = null;
let animationId  = null;
let startTime    = performance.now() / 1000;
let pausedTime   = 0;
let isPlaying    = true;
let currentMode  = "effect";
let transitionProgress = 0;

let textureSlots = []; // { gpuTexture, name, dataUrl, width, height }
let mousePos     = { x: 0, y: 0 };
let frameCount   = 0;
let lastFpsTime  = performance.now();
let currentFps   = 0;
let bindGroup    = null;

// ─────────────────────────────────────────────
// Default shader bodies shown on load
// ─────────────────────────────────────────────
const defaultEffectShader = `fn effect(uv: vec2f) -> vec4f {
    // Animated gradient + image blend
    // Works without an image: shows a live purple-blue wave
    let t = u.time * 0.6;
    let wave = 0.5 + 0.5 * sin(uv.x * 5.0 + t);
    let grad = mix(
        vec3f(0.47, 0.36, 0.98),   // accent purple
        vec3f(0.36, 0.55, 0.98),   // accent blue
        uv.y + 0.2 * wave
    );
    // Blend with any uploaded image
    let img = sample_input(uv);
    let has_img = step(0.001, img.a * (img.r + img.g + img.b));
    let col = mix(vec4f(grad, 1.0), img, has_img * 0.9);
    return col;
}`;

const defaultTransitionShader = `fn transition(uv: vec2f) -> vec4f {
    let a = get_from_color(uv);
    let b = get_to_color(uv);
    let t = smoothstep(0.0, 1.0, u.progress);
    return mix(a, b, t);
}`;

// ─────────────────────────────────────────────
// Init — WebGPU device, canvas, event listeners
// ─────────────────────────────────────────────
async function init() {
  /** Boot WebGPU, attach event listeners, compile and start the render loop. → void */
  const canvas  = document.getElementById("glCanvas");
  const wrapper = document.getElementById("canvasWrapper");

  if (!navigator.gpu) {
    setStatus("WebGPU not supported — try Chrome 113+ or Edge 113+", "error");
    return;
  }

  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) {
    setStatus("No WebGPU adapter found", "error");
    return;
  }

  device = await adapter.requestDevice();
  device.lost.then((info) => {
    setStatus("GPU device lost: " + info.message, "error");
  });

  ctx          = canvas.getContext("webgpu");
  canvasFormat = navigator.gpu.getPreferredCanvasFormat();
  ctx.configure({ device, format: canvasFormat, alphaMode: "premultiplied" });

  // Uniform buffer: 96 bytes (resolution 2f, time 1f, progress 1f, intensity 1f,
  //                            decay 1f, mouse 2f, params 4×vec4f = 16f)
  uniformBuffer = device.createBuffer({
    size: 96,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  sampler = device.createSampler({
    magFilter: "linear",
    minFilter: "linear",
    addressModeU: "clamp-to-edge",
    addressModeV: "clamp-to-edge",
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

  // ── Unified file picker (wgsl-io.js) ──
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

  // ── Ctrl+Enter to compile ──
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

  // ── Auto-resize canvas to wrapper when no image is loaded ──
  const resizeObserver = new ResizeObserver((entries) => {
    if (textureSlots.length > 0) return; // image upload dictates size
    for (const entry of entries) {
      const w = Math.floor(entry.contentRect.width);
      const h = Math.floor(entry.contentRect.height);
      if (w > 0 && h > 0) {
        canvas.width  = w;
        canvas.height = h;
        // WebGPU requires reconfiguration when canvas size changes
        if (ctx && device) {
          ctx.configure({ device, format: canvasFormat, alphaMode: "premultiplied" });
        }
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
  /** Update the hints bar below the editor for the current mode. → void */
  const bar = document.getElementById("uniformsBar");
  if (currentMode === "effect") {
    bar.innerHTML = `
      <span>Auto-injected:</span>
      <code>u.resolution</code> <code>u.time</code> <code>u.intensity</code> <code>u.decay</code>
      <span>│</span>
      <code>sample_input(uv)</code> <code>get_param(i)</code>
      <span style="color:var(--success)">— write fn effect(uv: vec2f) -> vec4f</span>
    `;
  } else {
    bar.innerHTML = `
      <span>Auto-injected:</span>
      <code>u.resolution</code> <code>u.time</code> <code>u.progress</code>
      <span>│</span>
      <code>get_from_color(uv)</code> <code>get_to_color(uv)</code> <code>get_param(i)</code>
      <span style="color:var(--success)">— write fn transition(uv: vec2f) -> vec4f</span>
    `;
  }
}

// ─────────────────────────────────────────────
// Compile — build WebGPU pipeline from editor code
// ─────────────────────────────────────────────
function compileAndRun() {
  /** Compile the editor content into a WebGPU render pipeline. → void */
  if (!device) return;
  const source = document.getElementById("codeEditor").value;

  // buildEffectModule / buildTransitionModule come from wgsl-shader.js
  const wgslModule =
    currentMode === "effect"
      ? buildEffectModule(source)
      : buildTransitionModule(source);

  let shaderModule;
  try {
    shaderModule = device.createShaderModule({ code: wgslModule });
  } catch (err) {
    setStatus("Shader error: " + err.message, "error");
    return;
  }

  // Async compilation info — report errors when available
  shaderModule.getCompilationInfo().then((info) => {
    const errors = info.messages.filter((m) => m.type === "error");
    if (errors.length > 0) {
      const msg = errors.map((e) => `Line ${e.lineNum}: ${e.message}`).join("\n");
      setStatus("WGSL error: " + errors[0].message, "error");
      console.error("═══ WGSL COMPILATION ERRORS ═══\n" + msg);
    }
  });

  // Build bind group layout
  const layoutEntries = [
    { binding: 0, visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.VERTEX, buffer: { type: "uniform" } },
  ];

  if (currentMode === "effect") {
    layoutEntries.push(
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
    );
  } else {
    layoutEntries.push(
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
    );
  }

  const bindGroupLayout = device.createBindGroupLayout({ entries: layoutEntries });
  const pipelineLayout  = device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] });

  try {
    pipeline = device.createRenderPipeline({
      layout: pipelineLayout,
      vertex:   { module: shaderModule, entryPoint: "vs_main" },
      fragment: { module: shaderModule, entryPoint: "fs_main", targets: [{ format: canvasFormat }] },
      primitive: { topology: "triangle-list" },
    });
  } catch (err) {
    setStatus("Pipeline error: " + err.message, "error");
    return;
  }

  rebuildBindGroup();
  setStatus("Compiled successfully", "success");
}

function rebuildBindGroup() {
  /** Re-create the bind group from current pipeline + textures. → void */
  if (!pipeline || !device) return;

  function getFallbackTexture() {
    /** 1×1 white fallback texture for empty texture slots. → GPUTexture */
    const tex = device.createTexture({
      size: [1, 1],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    device.queue.writeTexture({ texture: tex }, new Uint8Array([255, 255, 255, 255]), { bytesPerRow: 4 }, [1, 1]);
    return tex;
  }

  const entries = [{ binding: 0, resource: { buffer: uniformBuffer } }];

  if (currentMode === "effect") {
    const tex = textureSlots.length > 0 ? textureSlots[0].gpuTexture : getFallbackTexture();
    entries.push(
      { binding: 1, resource: tex.createView() },
      { binding: 2, resource: sampler },
    );
  } else {
    const texA = textureSlots.length > 0 ? textureSlots[0].gpuTexture : getFallbackTexture();
    const texB = textureSlots.length > 1 ? textureSlots[1].gpuTexture : getFallbackTexture();
    entries.push(
      { binding: 1, resource: texA.createView() },
      { binding: 2, resource: texB.createView() },
      { binding: 3, resource: sampler },
    );
  }

  bindGroup = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries });
}

function showPreprocessed() {
  /** Log the full assembled WGSL module to the browser console. → void */
  const source = document.getElementById("codeEditor").value;
  const processed = currentMode === "effect"
    ? buildEffectModule(source)
    : buildTransitionModule(source);
  console.log("═══ FULL WGSL MODULE ═══\n" + processed);
  setStatus("Full WGSL module logged to browser console (F12)", "success");
}

// ─────────────────────────────────────────────
// Render — write uniforms and draw one frame
// ─────────────────────────────────────────────
function render() {
  /** Write uniforms and submit one WebGPU draw call. → void */
  if (!pipeline || !device || !bindGroup) return;

  const canvas = document.getElementById("glCanvas");
  // Guard: 0×0 canvas causes ctx.getCurrentTexture() to throw and kills the loop
  if (!canvas || canvas.width === 0 || canvas.height === 0) return;

  const now  = performance.now() / 1000;
  const time = isPlaying ? now - startTime : pausedTime;

  // 96-byte uniform buffer: matches the Uniforms struct in wgsl-shader.js
  const uniformData = new Float32Array(24);
  uniformData[0] = canvas.width;
  uniformData[1] = canvas.height;
  uniformData[2] = time;
  uniformData[3] = transitionProgress;
  uniformData[4] = 20.0; // intensity default
  uniformData[5] = currentMode === "effect"
    ? Math.max(0.0, 1.0 - transitionProgress) // decay from slider
    : 1.0;
  uniformData[6] = mousePos.x;
  uniformData[7] = mousePos.y;
  // uniformData[8..23] = params[0..15] = 0.0 defaults
  device.queue.writeBuffer(uniformBuffer, 0, uniformData);

  const textureView = ctx.getCurrentTexture().createView();
  const encoder     = device.createCommandEncoder();
  const pass = encoder.beginRenderPass({
    colorAttachments: [{
      view: textureView,
      clearValue: { r: 0, g: 0, b: 0, a: 1 },
      loadOp: "clear",
      storeOp: "store",
    }],
  });
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, bindGroup);
  pass.draw(6, 1);
  pass.end();
  device.queue.submit([encoder.finish()]);

  // FPS counter
  frameCount++;
  if (now - lastFpsTime >= 1) {
    currentFps = frameCount;
    frameCount = 0;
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

  // Status bar error highlight (mobile)
  const bar = document.getElementById("statusBar");
  if (bar) bar.classList.toggle("has-error", type === "error");

  // Error toast (mobile): expands with full message above status bar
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
  // On mobile: start with Code tab visible, Preview hidden
  if (window.innerWidth <= 768) {
    document.getElementById("previewPanel").classList.add("mobile-hidden");
  }
  init();
});
window.addEventListener("beforeunload", () => {
  if (animationId) cancelAnimationFrame(animationId);
});
