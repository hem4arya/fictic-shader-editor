// RESPONSIBILITY: file I/O and WebGL texture management for the GLSL editor
// INPUTS:  File objects from the unified file picker; WebGL context (global gl)
// OUTPUTS: uploads images as WebGL textures into textureSlots[]; reads .glsl files into editor

// ─────────────────────────────────────────────
// Unified file picker (mirrors wgsl-io.js pattern)
// ─────────────────────────────────────────────
let pickerMode = "shader"; // "shader" | "image"

function openPicker(mode) {
  /** Open the file picker for the given mode. mode: "shader"|"image" → void */
  const input = document.getElementById("fileInput");
  if (!input) return;
  pickerMode = mode;
  input.accept = mode === "image" ? "image/*" : ".glsl,.frag,.fs,.txt";
  input.value = ""; // allow re-selecting the same file
  input.click();
}

function handleFileInput(e) {
  /** Route the selected file by MIME type — not by pickerMode state.
      MIME type is set by the browser from actual file content and cannot drift.
      pickerMode is kept only as a fallback for edge cases (e.g. OS not setting MIME).
      e: FileReader change event → void */
  const file = e.target.files[0];
  if (!file) return;

  // image/png, image/jpeg, image/webp, image/gif, etc. → upload as GL texture
  // text/plain or empty MIME (GLSL files) → read as shader text
  const isImage = file.type.startsWith("image/") || pickerMode === "image";

  if (isImage) {
    loadImageFile(file);
  } else {
    handleShaderUpload(file);
  }
  e.target.value = "";
}

// ─────────────────────────────────────────────
// Shader (.glsl) file upload
// ─────────────────────────────────────────────
function handleShaderUpload(file) {
  /** Read a text shader file and paste it into the code editor. File → void */
  const reader = new FileReader();
  reader.onload = (ev) => {
    const src = ev.target.result;
    document.getElementById("codeEditor").value = src;

    // Auto-detect transition mode from uniforms
    if (/uniform\s+float\s+progress/.test(src)) {
      if (currentMode !== "transition") setMode("transition");
    }

    compileAndRun();
  };
  reader.readAsText(file); // safe: file is guaranteed to be text (accept enforced)
}

// ─────────────────────────────────────────────
// Image upload → WebGL texture
// ─────────────────────────────────────────────
function loadImageFile(file) {
  /** Load an image file and upload it as a WebGL texture into textureSlots. File → void */
  if (!gl) {
    setStatus("WebGL not ready — cannot upload texture", "error");
    return;
  }
  const reader = new FileReader();
  reader.onload = (ev) => {
    const img = new Image();
    img.onload = () => {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);

      textureSlots.push({
        glTexture: tex,
        name: file.name,
        dataUrl: ev.target.result,
        width: img.naturalWidth,
        height: img.naturalHeight,
      });
      rebuildTextureChips();

      // Resize canvas to fit first image (letterboxed, preserving aspect ratio)
      if (textureSlots.length === 1) {
        const canvas  = document.getElementById("glCanvas");
        const wrapper = document.getElementById("canvasWrapper");
        const maxW = wrapper.clientWidth  || 800;
        const maxH = wrapper.clientHeight || 600;
        const scaleX = maxW / img.naturalWidth;
        const scaleY = maxH / img.naturalHeight;
        const scale  = Math.min(scaleX, scaleY, 1); // never upscale
        canvas.width  = Math.round(img.naturalWidth  * scale);
        canvas.height = Math.round(img.naturalHeight * scale);
        document.getElementById("resInfo").textContent =
          canvas.width + "×" + canvas.height;
      }

      compileAndRun();
      setStatus(`Texture loaded: ${file.name}`, "success");
    };
    img.src = ev.target.result;
  };
  reader.readAsDataURL(file); // safe: file is an image (accept="image/*" enforced)
}

// ─────────────────────────────────────────────
// Texture UI chips
// ─────────────────────────────────────────────
function rebuildTextureChips() {
  /** Re-render the texture chip list from textureSlots. → void */
  const bar   = document.getElementById("textureBar");
  const noMsg = document.getElementById("noTexturesMsg");
  bar.querySelectorAll(".texture-chip").forEach((c) => c.remove());

  if (textureSlots.length === 0) {
    noMsg.style.display = "";
    return;
  }
  noMsg.style.display = "none";

  textureSlots.forEach((slot, i) => {
    const chip = document.createElement("div");
    chip.className = "texture-chip";
    chip.innerHTML = `
      <img src="${slot.dataUrl}" alt="${slot.name}" />
      <div class="texture-chip-info">
        <span class="texture-chip-name">${slot.name}</span>
        <span class="texture-chip-slot">iChannel${i}</span>
      </div>
      <button class="texture-chip-remove" onclick="removeTexture(${i})" title="Remove">×</button>
    `;
    bar.appendChild(chip);
  });
}

function removeTexture(index) {
  /** Delete WebGL texture at index and remove from slots. index: number → void */
  if (index < textureSlots.length) {
    gl.deleteTexture(textureSlots[index].glTexture);
    textureSlots.splice(index, 1);
    rebuildTextureChips();
    compileAndRun();
  }
}
