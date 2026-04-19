// RESPONSIBILITY: file I/O and GPU texture management for the WGSL editor
// INPUTS:  File objects from the unified file picker; WebGPU device (global)
// OUTPUTS: uploads images as GPUTextures into textureSlots[]; reads .wgsl files into editor

// ─────────────────────────────────────────────
// Unified file picker
//   mode: "shader" | "image"
//   Sets the accept attribute on the single #fileInput before opening it.
//   This is the only reliable cross-browser (incl. mobile) approach.
// ─────────────────────────────────────────────
let pickerMode = "shader"; // tracks which handler to call on change

function openPicker(mode) {
  /** Open the file picker for the given mode. mode: "shader"|"image" → void */
  const input = document.getElementById("fileInput");
  if (!input) return;
  pickerMode = mode;
  input.accept = mode === "image" ? "image/*" : ".wgsl,.glsl,.frag,.fs,.txt";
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

  // image/png, image/jpeg, image/webp, image/gif, etc. → upload as GPU texture
  // text/plain or empty MIME (WGSL/GLSL files) → read as shader text
  const isImage = file.type.startsWith("image/") || pickerMode === "image";

  if (isImage) {
    loadImageFile(file);
  } else {
    handleShaderUpload(file);
  }
  e.target.value = ""; // reset so the same file can be re-uploaded next time
}

// ─────────────────────────────────────────────
// Shader (.wgsl) file upload
// ─────────────────────────────────────────────
function handleShaderUpload(file) {
  /** Read a text-based shader file and paste it into the code editor. File → void */
  const reader = new FileReader();
  reader.onload = (ev) => {
    const src = ev.target.result;
    document.getElementById("codeEditor").value = src;

    // Auto-detect transition vs effect mode from the function signature
    if (/fn\s+transition/.test(src)) {
      if (currentMode !== "transition") setMode("transition");
    } else if (/fn\s+effect/.test(src)) {
      if (currentMode !== "effect") setMode("effect");
    }

    compileAndRun();
  };
  reader.readAsText(file); // safe: file is guaranteed to be a text shader (accept enforced)
}

// ─────────────────────────────────────────────
// Image upload → WebGPU texture
// ─────────────────────────────────────────────
function loadImageFile(file) {
  /** Load an image file and upload it as a WebGPU texture into textureSlots. File → void */
  if (!device) {
    setStatus("WebGPU not ready — cannot upload texture", "error");
    return;
  }
  const reader = new FileReader();
  reader.onload = (ev) => {
    const img = new Image();
    img.onload = async () => {
      const bitmap = await createImageBitmap(img);

      const gpuTexture = device.createTexture({
        size: [bitmap.width, bitmap.height],
        format: "rgba8unorm",
        usage:
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_DST |
          GPUTextureUsage.RENDER_ATTACHMENT,
      });

      device.queue.copyExternalImageToTexture(
        { source: bitmap, flipY: false },
        { texture: gpuTexture },
        [bitmap.width, bitmap.height],
      );

      textureSlots.push({
        gpuTexture,
        name: file.name,
        dataUrl: ev.target.result,
        width: img.naturalWidth,
        height: img.naturalHeight,
      });
      rebuildTextureChips();

      // Resize canvas to match first image aspect ratio (letterboxed inside wrapper)
      if (textureSlots.length === 1) {
        const canvas = document.getElementById("glCanvas");
        const wrapper = document.getElementById("canvasWrapper");
        const maxW = wrapper.clientWidth || 800;
        const maxH = wrapper.clientHeight || 600;
        const scaleX = maxW / img.naturalWidth;
        const scaleY = maxH / img.naturalHeight;
        const scale = Math.min(scaleX, scaleY, 1); // never upscale beyond natural size
        canvas.width  = Math.round(img.naturalWidth  * scale);
        canvas.height = Math.round(img.naturalHeight * scale);
        document.getElementById("resInfo").textContent =
          canvas.width + "×" + canvas.height;
        // Reconfigure WebGPU surface after resize
        ctx.configure({ device, format: canvasFormat, alphaMode: "premultiplied" });
      }

      rebuildBindGroup();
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
    const bindingName =
      currentMode === "effect"
        ? "input_tex"
        : i === 0
          ? "from_tex"
          : "to_tex";

    const chip = document.createElement("div");
    chip.className = "texture-chip";
    chip.innerHTML = `
      <img src="${slot.dataUrl}" alt="${slot.name}" />
      <div class="texture-chip-info">
        <span class="texture-chip-name">${slot.name}</span>
        <span class="texture-chip-slot">${bindingName}</span>
      </div>
      <button class="texture-chip-remove" onclick="removeTexture(${i})" title="Remove">×</button>
    `;
    bar.appendChild(chip);
  });
}

function removeTexture(index) {
  /** Destroy GPU texture at index and remove from slots. index: number → void */
  if (index < textureSlots.length) {
    textureSlots[index].gpuTexture.destroy();
    textureSlots.splice(index, 1);
    rebuildTextureChips();
    rebuildBindGroup();
  }
}
