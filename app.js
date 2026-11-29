/* PassGrid — client-side only. Nothing here ever leaves the browser. */

const PRESETS = [
  { id: "india",    name: "India",           w: 35,   h: 45   },
  { id: "us",       name: "United States",   w: 50.8, h: 50.8 },
  { id: "uk",       name: "United Kingdom",  w: 35,   h: 45   },
  { id: "schengen", name: "Schengen / EU",   w: 35,   h: 45   },
  { id: "china",    name: "China",           w: 33,   h: 48   },
  { id: "canada",   name: "Canada",          w: 50,   h: 70   },
  { id: "australia",name: "Australia",       w: 35,   h: 45   },
  { id: "japan",    name: "Japan",           w: 35,   h: 45   },
];

const MM_TO_PX_AT_300DPI = mm => Math.round((mm / 25.4) * 300);

const state = {
  image: null,          // original HTMLImageElement
  faceBox: null,        // {x,y,width,height} in original image px, or null
  selectedPreset: PRESETS[0],
  paper: { w: 210, h: 297 },
  marginMM: 10,
  gapMM: 2,
  enhance: false,
  croppedCanvas: null,  // final cropped single-photo canvas (high-res)
  imageId: 0,           // increments on every upload; guards against late async results
  bg: {
    enabled: false,
    color: "#FFFFFF",
    view: "processed",  // which version the step-1 preview shows
    cutout: null,       // canvas: original pixels + AI alpha matte (never overwrites state.image)
    cutoutScale: 1,     // cutout width / original image width
    maskCanvas: null,   // low-res greyscale matte for the "Mask" view
    forImage: -1,       // imageId the cutout belongs to
    pending: -1,        // imageId currently being processed
    runs: 0,            // number of model inferences this session
  },
};

const DEFAULT_BG_COLOR = "#FFFFFF";
// Keep full-resolution processing within mobile canvas limits.
const MAX_PROCESS_PIXELS = 12_000_000;
// MODNet resizes to a 512px short edge internally; 1024px is plenty of input.
const MODEL_INPUT_MAX = 1024;

const el = id => document.getElementById(id);

/* --------------------------------------------------- privacy notice ---- */

const cookieNotice = el("cookie-notice");
const cookieNoticeButton = el("btn-cookie-notice");
if (cookieNotice && cookieNoticeButton) {
  let acknowledged = false;
  try {
    acknowledged = localStorage.getItem("passgrid-privacy-notice") === "acknowledged";
  } catch (_) {
    // Storage can be unavailable in strict privacy modes; show the notice.
  }
  cookieNotice.hidden = acknowledged;
  cookieNoticeButton.addEventListener("click", () => {
    cookieNotice.hidden = true;
    try {
      localStorage.setItem("passgrid-privacy-notice", "acknowledged");
    } catch (_) {
      // Dismiss for this page view even when storage is unavailable.
    }
  });
}

/* ---------------------------------------------------------- upload ---- */

const dropzone = el("dropzone");
const fileInput = el("file-input");
const previewCanvas = el("preview-canvas");
const dropzoneInner = el("dropzone-inner");
const uploadActions = el("upload-actions");
const detectStatus = el("detect-status");

dropzone.addEventListener("click", () => {
  if (!state.image) fileInput.click();
});
el("btn-change-photo").addEventListener("click", (e) => {
  e.stopPropagation();
  fileInput.click();
});
fileInput.addEventListener("change", e => {
  if (e.target.files[0]) handleFile(e.target.files[0]);
});
["dragover", "dragenter"].forEach(evt =>
  dropzone.addEventListener(evt, e => { e.preventDefault(); dropzone.classList.add("dragover"); })
);
["dragleave", "drop"].forEach(evt =>
  dropzone.addEventListener(evt, e => { e.preventDefault(); dropzone.classList.remove("dragover"); })
);
dropzone.addEventListener("drop", e => {
  const f = e.dataTransfer.files[0];
  if (f) handleFile(f);
});

function handleFile(file) {
  if (!file.type.startsWith("image/")) {
    setStatus("That file doesn't look like an image. Try a JPEG or PNG.", "warn");
    return;
  }
  const reader = new FileReader();
  reader.onload = ev => {
    const img = new Image();
    img.onload = async () => {
      const imageId = ++state.imageId;
      state.image = img;
      state.faceBox = null;
      clearBackgroundResult();
      dropzoneInner.hidden = true;
      previewCanvas.hidden = false;
      uploadActions.hidden = false;
      aiBackground.hidden = false;
      renderSourcePreview();
      setStatus("Looking for a face…", "");
      await detectFace(img, imageId);
      if (imageId !== state.imageId) return; // a newer photo was chosen meanwhile
      rebuildOutput();
      if (state.bg.enabled) requestSegmentation();
    };
    img.src = ev.target.result;
  };
  reader.readAsDataURL(file);
  fileInput.value = ""; // allow choosing the same file again
}

// Draws `source` scaled to the original photo's preview size, optionally over a solid fill.
function drawFit(canvas, source, fill) {
  const maxW = 620, maxH = 340;
  const img = state.image;
  const scale = Math.min(maxW / img.width, maxH / img.height, 1);
  canvas.width = Math.round(img.width * scale);
  canvas.height = Math.round(img.height * scale);
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
}

function renderSourcePreview() {
  if (!state.image) return;
  const bg = state.bg;
  if (bg.enabled && hasCutout() && bg.view === "processed") {
    drawFit(previewCanvas, bg.cutout, bg.color);
  } else if (bg.enabled && hasCutout() && bg.view === "mask") {
    drawFit(previewCanvas, bg.maskCanvas);
  } else {
    drawFit(previewCanvas, state.image);
  }
}

function setStatus(msg, kind) {
  detectStatus.textContent = msg;
  detectStatus.className = "status-line" + (kind ? " " + kind : "");
}

/* ------------------------------------------------------ face detect --- */

let modelsLoaded = false;
async function loadModels() {
  if (modelsLoaded) return;
  const MODEL_URL = "https://cdn.jsdelivr.net/gh/justadudewhohacks/face-api.js@master/weights";
  await faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL);
  modelsLoaded = true;
}

async function detectFace(img, imageId) {
  try {
    await loadModels();
    const detection = await faceapi.detectSingleFace(
      img,
      new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.4 })
    );
    if (imageId !== state.imageId) return;
    if (detection) {
      state.faceBox = detection.box;
      setStatus("Face detected — the photo will be centered automatically.", "ok");
    } else {
      state.faceBox = null;
      setStatus("No face detected. Falling back to a centered crop — adjust the source photo if this looks off.", "warn");
    }
  } catch (err) {
    console.error(err);
    if (imageId !== state.imageId) return;
    state.faceBox = null;
    setStatus("Face detection could not run (offline or blocked). Using a centered crop instead.", "warn");
  }
}

/* ---------------------------------------------------- AI background --- */

const aiBackground = el("ai-background");
const toggleBg = el("toggle-bg");
const bgControls = el("bg-controls");
const bgStatus = el("bg-status");
const bgProgress = el("bg-progress");
const bgProgressBar = el("bg-progress-bar");
const bgColorPicker = el("bg-color-picker");
const bgColorHex = el("bg-color-hex");
const swatches = [...document.querySelectorAll(".swatch")];
const viewButtons = [...document.querySelectorAll(".view-toggle button")];

let segmentationWorker = null;

function hasCutout() {
  return Boolean(state.bg.cutout) && state.bg.forImage === state.imageId;
}

function setBgStatus(msg, kind) {
  bgStatus.textContent = msg;
  bgStatus.className = "status-line" + (kind ? " " + kind : "");
}

function setProgress(fraction) {
  bgProgress.hidden = fraction === null;
  if (fraction === undefined) bgProgressBar.removeAttribute("value"); // indeterminate
  else if (fraction !== null) bgProgressBar.value = fraction;
}

const setStat = (id, text) => { el(id).textContent = text; };
const formatMs = ms => `${Math.round(ms).toLocaleString()} ms`;

function clearBackgroundResult() {
  state.bg.cutout = null;
  state.bg.maskCanvas = null;
  state.bg.forImage = -1;
  updateViewButtons();
  if (state.image) setStat("stat-source", `${state.image.width} × ${state.image.height} px`);
  if (state.bg.enabled) setBgStatus("", "");
}

function getWorker() {
  if (segmentationWorker) return segmentationWorker;
  segmentationWorker = new Worker("ai/segmentation-worker.js", { type: "module" });
  segmentationWorker.addEventListener("message", onWorkerMessage);
  segmentationWorker.addEventListener("error", event => {
    event.preventDefault();
    segmentationWorker = null;
    onSegmentationError(state.bg.pending, "This browser could not start the on-device AI.");
  });
  return segmentationWorker;
}

// Copies pixels for the worker: a capped full-resolution copy and a small model input.
function extractPixels(img) {
  const read = (scale) => {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return { data, width, height };
  };
  const fullScale = Math.min(1, Math.sqrt(MAX_PROCESS_PIXELS / (img.width * img.height)));
  const smallScale = Math.min(1, MODEL_INPUT_MAX / Math.max(img.width, img.height));
  return { full: read(fullScale), small: read(smallScale) };
}

function requestSegmentation() {
  const bg = state.bg;
  if (!state.image) return;
  if (hasCutout()) {
    renderSourcePreview();
    rebuildOutput();
    return;
  }
  if (bg.pending === state.imageId) return; // already running for this photo
  bg.pending = state.imageId;
  setBgStatus("Starting the on-device AI…", "");
  setProgress(undefined);
  try {
    const { full, small } = extractPixels(state.image);
    getWorker().postMessage(
      { type: "segment", id: state.imageId, small, full },
      [small.data.buffer, full.data.buffer]
    );
  } catch (err) {
    console.error(err);
    onSegmentationError(state.imageId, "This photo could not be prepared for the AI model.");
  }
}

function onWorkerMessage(event) {
  const msg = event.data;
  if (msg.type === "progress") {
    if (msg.total) {
      setStat("stat-size", `${(msg.total / 1e6).toFixed(1)} MB`);
      setProgress(msg.loaded / msg.total);
      setBgStatus(`Downloading the AI model (${Math.round((100 * msg.loaded) / msg.total)}%)…`, "");
      setStat("stat-model", "Downloading");
    }
  } else if (msg.type === "status") {
    if (msg.stage === "runtime") setBgStatus("Loading the on-device AI runtime…", "");
    if (msg.stage === "model") {
      setBgStatus("Loading the MODNet model…", "");
      setStat("stat-model", "Loading");
    }
  } else if (msg.type === "result") {
    onSegmentationResult(msg);
  } else if (msg.type === "error") {
    onSegmentationError(msg.id, msg.message);
  }
}

function toCanvas({ data, width, height }) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d").putImageData(new ImageData(data, width, height), 0, 0);
  return canvas;
}

function onSegmentationResult(msg) {
  const bg = state.bg;
  if (bg.pending === msg.id) bg.pending = -1;
  if (msg.id !== state.imageId) return; // stale result for an older photo

  bg.cutout = toCanvas(msg.cutout);
  bg.cutoutScale = msg.cutout.width / state.image.width;
  bg.maskCanvas = toCanvas(msg.mask);
  bg.forImage = msg.id;
  bg.runs += 1;

  const s = msg.stats;
  const backendName = s.backend === "webgpu" ? "WebGPU" : "WebAssembly (CPU)";
  setStat("stat-backend", backendName);
  setStat("stat-model", `Ready (initialised in ${formatMs(s.initMs)})`);
  setStat("stat-inference", formatMs(s.inferenceMs));
  setStat("stat-post", formatMs(s.postMs));
  setStat("stat-input", `${s.inputDims[0]} × ${s.inputDims[1]} px`);
  setStat("stat-runs", String(bg.runs));
  setProgress(null);
  setBgStatus(`Background replaced on this device in ${formatMs(s.inferenceMs)} using ${backendName}.`, "ok");
  updateViewButtons();
  renderSourcePreview();
  rebuildOutput();
}

function onSegmentationError(id, message) {
  const bg = state.bg;
  if (bg.pending === id) bg.pending = -1;
  if (id !== state.imageId) return;
  setProgress(null);
  bg.enabled = false;
  toggleBg.checked = false;
  bgControls.hidden = true;
  setStat("stat-model", "Failed to load");
  setBgStatus(`Background replacement could not run: ${message} Your original photo is still used.`, "warn");
  renderSourcePreview();
  rebuildOutput();
}

function normalizeHex(value) {
  const v = String(value).trim().replace(/^#/, "");
  if (/^[0-9a-f]{6}$/i.test(v)) return "#" + v.toUpperCase();
  if (/^[0-9a-f]{3}$/i.test(v)) return "#" + v.split("").map(c => c + c).join("").toUpperCase();
  return null;
}

// Colour changes only re-composite the cached cutout; the model is never re-run.
function setBackgroundColor(value) {
  const hex = normalizeHex(value);
  if (!hex) return false;
  state.bg.color = hex;
  bgColorPicker.value = hex.toLowerCase();
  bgColorHex.value = hex;
  bgColorHex.classList.remove("invalid");
  swatches.forEach(s => s.setAttribute("aria-pressed", String(s.dataset.color === hex)));
  if (state.bg.view !== "processed" && hasCutout()) state.bg.view = "processed";
  updateViewButtons();
  renderSourcePreview();
  rebuildOutput();
  return true;
}

function updateViewButtons() {
  const ready = hasCutout();
  viewButtons.forEach(b => {
    const view = b.dataset.view;
    b.disabled = view !== "original" && !ready;
    b.setAttribute("aria-pressed", String(ready ? state.bg.view === view : view === "original"));
  });
}

toggleBg.addEventListener("change", () => {
  state.bg.enabled = toggleBg.checked;
  bgControls.hidden = !toggleBg.checked;
  if (state.bg.enabled) {
    state.bg.view = "processed";
    updateViewButtons();
    requestSegmentation();
  } else {
    setProgress(null);
    setBgStatus("Background replacement is off. The original photo is used.", "");
  }
  renderSourcePreview();
  rebuildOutput();
});

swatches.forEach(s => s.addEventListener("click", () => setBackgroundColor(s.dataset.color)));
bgColorPicker.addEventListener("input", () => setBackgroundColor(bgColorPicker.value));
bgColorHex.addEventListener("input", () => {
  const ok = normalizeHex(bgColorHex.value) && bgColorHex.value.replace("#", "").length === 6;
  if (ok) setBackgroundColor(bgColorHex.value);
});
bgColorHex.addEventListener("change", () => {
  if (!setBackgroundColor(bgColorHex.value)) bgColorHex.classList.add("invalid");
});
el("btn-bg-reset").addEventListener("click", () => setBackgroundColor(DEFAULT_BG_COLOR));
viewButtons.forEach(b => b.addEventListener("click", () => {
  state.bg.view = b.dataset.view;
  updateViewButtons();
  renderSourcePreview();
}));
swatches.forEach(s => s.setAttribute("aria-pressed", String(s.dataset.color === DEFAULT_BG_COLOR)));
updateViewButtons();

/* --------------------------------------------------------- presets ---- */

const presetGrid = el("preset-grid");
function renderPresets() {
  presetGrid.innerHTML = "";
  PRESETS.forEach(p => {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "preset-card" + (p === state.selectedPreset ? " selected" : "");
    card.innerHTML = `<p class="preset-name">${p.name}</p><p class="preset-dims">${p.w} × ${p.h} mm</p>`;
    card.addEventListener("click", () => {
      state.selectedPreset = p;
      renderPresets();
      rebuildOutput();
    });
    presetGrid.appendChild(card);
  });
}
renderPresets();

el("btn-apply-custom").addEventListener("click", () => {
  const w = parseFloat(el("custom-w").value);
  const h = parseFloat(el("custom-h").value);
  if (w > 0 && h > 0) {
    state.selectedPreset = { id: "custom", name: "Custom", w, h };
    renderPresets();
    rebuildOutput();
  }
});

/* ------------------------------------------------------------ paper ---- */

const paperSelect = el("paper-select");
const marginSelect = el("margin-select");
const gapSelect = el("gap-select");
const paperCustomStatus = el("paper-custom-status");

paperSelect.addEventListener("change", () => {
  const opt = paperSelect.selectedOptions[0];
  state.paper = { w: parseFloat(opt.dataset.w), h: parseFloat(opt.dataset.h) };
  rebuildOutput();
});
state.paper = { w: 210, h: 297 };

marginSelect.addEventListener("change", e => {
  state.marginMM = parseFloat(e.target.value);
  rebuildOutput();
});
gapSelect.addEventListener("change", e => {
  state.gapMM = parseFloat(e.target.value);
  rebuildOutput();
});
el("btn-apply-paper-custom").addEventListener("click", () => {
  const w = parseFloat(el("custom-paper-w").value);
  const h = parseFloat(el("custom-paper-h").value);
  const margin = parseFloat(el("custom-margin").value);
  const gap = parseFloat(el("custom-gap").value);
  if (![w, h, margin, gap].every(Number.isFinite) || w < 20 || h < 20 || margin < 0 || gap < 0) {
    paperCustomStatus.textContent = "Enter valid dimensions. Paper must be at least 20 mm on each side; margin and spacing cannot be negative.";
    paperCustomStatus.className = "field-message warn";
    return;
  }
  if (margin * 2 >= w || margin * 2 >= h) {
    paperCustomStatus.textContent = "The margin is too large for this paper size.";
    paperCustomStatus.className = "field-message warn";
    return;
  }
  state.paper = { w, h };
  state.marginMM = margin;
  state.gapMM = gap;
  paperSelect.value = "custom";
  marginSelect.value = "custom";
  gapSelect.value = "custom";
  paperCustomStatus.textContent = `Using ${w} × ${h} mm paper with ${margin} mm margins and ${gap} mm spacing.`;
  paperCustomStatus.className = "field-message ok";
  rebuildOutput();
});
el("toggle-guides").addEventListener("change", rebuildOutput);
el("toggle-enhance").addEventListener("change", e => {
  state.enhance = e.target.checked;
  rebuildOutput();
});

/* ------------------------------------------------------------- crop ---- */

// Crop the source image to the target aspect ratio, centered on the detected
// face using the common passport-photo rule of thumb (face height roughly
// 55-60% of the frame height, eyes around 55% down from the top of the crop).
function computeCropRect(img, targetW, targetH) {
  const targetRatio = targetW / targetH;
  const imgRatio = img.width / img.height;

  if (state.faceBox) {
    const fb = state.faceBox;
    const faceCenterX = fb.x + fb.width / 2;
    const faceCenterY = fb.y + fb.height / 2;
    // Aim for the face height to be ~50% of the crop height.
    const desiredCropH = fb.height / 0.5;
    let cropH = Math.min(desiredCropH, img.height);
    let cropW = cropH * targetRatio;
    if (cropW > img.width) {
      cropW = img.width;
      cropH = cropW / targetRatio;
    }
    // Position: face center at ~42% down from top of the crop.
    let x = faceCenterX - cropW / 2;
    let y = faceCenterY - cropH * 0.42;
    x = Math.max(0, Math.min(x, img.width - cropW));
    y = Math.max(0, Math.min(y, img.height - cropH));
    return { x, y, w: cropW, h: cropH };
  }

  // No face: centered crop matching the aspect ratio.
  let cropW, cropH;
  if (imgRatio > targetRatio) {
    cropH = img.height;
    cropW = cropH * targetRatio;
  } else {
    cropW = img.width;
    cropH = cropW / targetRatio;
  }
  return { x: (img.width - cropW) / 2, y: (img.height - cropH) / 2, w: cropW, h: cropH };
}

function buildCroppedCanvas() {
  if (!state.image) return null;
  const preset = state.selectedPreset;
  const outW = MM_TO_PX_AT_300DPI(preset.w);
  const outH = MM_TO_PX_AT_300DPI(preset.h);
  const rect = computeCropRect(state.image, outW, outH);

  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  if (state.bg.enabled && hasCutout()) {
    // output = foreground · alpha + background colour · (1 − alpha)
    const s = state.bg.cutoutScale;
    const src = [rect.x * s, rect.y * s, rect.w * s, rect.h * s];
    ctx.fillStyle = state.bg.color;
    ctx.fillRect(0, 0, outW, outH);
    ctx.drawImage(state.bg.cutout, ...src, 0, 0, outW, outH);
    if (state.enhance) {
      applyEnhancement(ctx, outW, outH);
      restoreBackgroundColor(ctx, src, outW, outH);
    }
    return canvas;
  }

  ctx.drawImage(state.image, rect.x, rect.y, rect.w, rect.h, 0, 0, outW, outH);
  if (state.enhance) applyEnhancement(ctx, outW, outH);
  return canvas;
}

// Enhancement should improve the person, not shift the chosen background colour,
// so the background is blended back in using the cutout's alpha.
function restoreBackgroundColor(ctx, src, w, h) {
  const alphaCanvas = document.createElement("canvas");
  alphaCanvas.width = w;
  alphaCanvas.height = h;
  const actx = alphaCanvas.getContext("2d", { willReadFrequently: true });
  actx.imageSmoothingEnabled = true;
  actx.imageSmoothingQuality = "high";
  actx.drawImage(state.bg.cutout, ...src, 0, 0, w, h);
  const alpha = actx.getImageData(0, 0, w, h).data;
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  const hex = state.bg.color;
  const color = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  for (let i = 0; i < d.length; i += 4) {
    const a = alpha[i + 3] / 255;
    if (a === 1) continue;
    for (let c = 0; c < 3; c++) d[i + c] = d[i + c] * a + color[c] * (1 - a);
  }
  ctx.putImageData(img, 0, 0);
}

// Simple, non-destructive-looking enhancement: mild contrast/brightness lift
// plus a light unsharp-mask style sharpen pass.
function applyEnhancement(ctx, w, h) {
  const imgData = ctx.getImageData(0, 0, w, h);
  const d = imgData.data;
  const contrast = 1.08, brightness = 6;
  for (let i = 0; i < d.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      let v = d[i + c];
      v = (v - 128) * contrast + 128 + brightness;
      d[i + c] = Math.max(0, Math.min(255, v));
    }
  }
  ctx.putImageData(imgData, 0, 0);
  sharpen(ctx, w, h, 0.25);
}

function sharpen(ctx, w, h, amount) {
  const src = ctx.getImageData(0, 0, w, h);
  const dst = ctx.createImageData(w, h);
  const sData = src.data, dData = dst.data;
  const kernel = [0, -1, 0, -1, 5, -1, 0, -1, 0];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) {
        dData[idx] = sData[idx]; dData[idx+1] = sData[idx+1]; dData[idx+2] = sData[idx+2]; dData[idx+3] = sData[idx+3];
        continue;
      }
      for (let c = 0; c < 3; c++) {
        let sum = 0, k = 0;
        for (let ky = -1; ky <= 1; ky++) {
          for (let kx = -1; kx <= 1; kx++) {
            const nIdx = ((y + ky) * w + (x + kx)) * 4 + c;
            sum += sData[nIdx] * kernel[k++];
          }
        }
        const orig = sData[idx + c];
        const sharpened = orig + (sum - orig) * amount;
        dData[idx + c] = Math.max(0, Math.min(255, sharpened));
      }
      dData[idx + 3] = sData[idx + 3];
    }
  }
  ctx.putImageData(dst, 0, 0);
}

/* --------------------------------------------------------- grid math -- */

function computeGrid() {
  const preset = state.selectedPreset;
  const usableW = state.paper.w - 2 * state.marginMM;
  const usableH = state.paper.h - 2 * state.marginMM;
  const cols = Math.max(0, Math.floor((usableW + state.gapMM) / (preset.w + state.gapMM)));
  const rows = Math.max(0, Math.floor((usableH + state.gapMM) / (preset.h + state.gapMM)));
  return { cols, rows, count: cols * rows };
}

/* -------------------------------------------------------- rendering --- */

const outputCanvas = el("output-canvas");
const outputEmpty = el("output-empty");
const gridSummary = el("grid-summary");
const downloadPdfButton = el("btn-download-pdf");
const downloadJpegButton = el("btn-download-jpeg");

function rebuildOutput() {
  if (!state.image) return;
  state.croppedCanvas = buildCroppedCanvas();
  outputEmpty.hidden = true;
  outputCanvas.hidden = false;
  const grid = computeGrid();
  const hasRoom = grid.count > 0;
  // Never export a stale photo while the requested background is still processing.
  const backgroundPending = state.bg.enabled && !hasCutout();
  downloadPdfButton.disabled = !hasRoom || backgroundPending;
  downloadJpegButton.disabled = backgroundPending;
  gridSummary.textContent = hasRoom
    ? `${grid.cols} × ${grid.rows} = ${grid.count} photo${grid.count === 1 ? "" : "s"} per ${paperLabel()} sheet.`
    : "This photo does not fit within the selected paper and margins. Choose larger paper or smaller margins.";
  gridSummary.className = "grid-summary" + (hasRoom ? "" : " warn");
  drawOutputPreview(grid);
}

function paperLabel() {
  return paperSelect.value === "custom"
    ? `${state.paper.w} × ${state.paper.h} mm`
    : paperSelect.selectedOptions[0].textContent;
}

function drawOutputPreview(grid) {
  const previewScale = 2.5; // px per mm, for on-screen preview only
  const canvas = outputCanvas;
  canvas.width = state.paper.w * previewScale;
  canvas.height = state.paper.h * previewScale;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  if (!state.croppedCanvas) return;

  const preset = state.selectedPreset;
  const cellW = preset.w * previewScale;
  const cellH = preset.h * previewScale;
  const gap = state.gapMM * previewScale;
  const margin = state.marginMM * previewScale;
  const showGuides = el("toggle-guides").checked;

  for (let r = 0; r < grid.rows; r++) {
    for (let c = 0; c < grid.cols; c++) {
      const x = margin + c * (cellW + gap);
      const y = margin + r * (cellH + gap);
      ctx.drawImage(state.croppedCanvas, x, y, cellW, cellH);
      if (showGuides) {
        ctx.strokeStyle = "#9aa3af";
        ctx.lineWidth = 1;
        ctx.strokeRect(x + 0.5, y + 0.5, cellW - 1, cellH - 1);
      }
    }
  }
}

/* --------------------------------------------------------- exports ----- */

downloadPdfButton.addEventListener("click", () => {
  if (!state.croppedCanvas) return;
  const { jsPDF } = window.jspdf;
  const grid = computeGrid();
  const orientation = state.paper.w > state.paper.h ? "landscape" : "portrait";
  const doc = new jsPDF({ unit: "mm", format: [state.paper.w, state.paper.h], orientation });

  const preset = state.selectedPreset;
  const gap = state.gapMM;
  const margin = state.marginMM;
  const imgData = state.croppedCanvas.toDataURL("image/jpeg", 0.95);
  const showGuides = el("toggle-guides").checked;

  for (let r = 0; r < grid.rows; r++) {
    for (let c = 0; c < grid.cols; c++) {
      const x = margin + c * (preset.w + gap);
      const y = margin + r * (preset.h + gap);
      doc.addImage(imgData, "JPEG", x, y, preset.w, preset.h);
      if (showGuides) {
        doc.setDrawColor(160, 160, 160);
        doc.setLineWidth(0.1);
        doc.rect(x, y, preset.w, preset.h);
      }
    }
  }
  doc.save(`passgrid-${preset.id}-${state.paper.w}x${state.paper.h}mm.pdf`);
});

downloadJpegButton.addEventListener("click", () => {
  if (!state.croppedCanvas) return;
  const link = document.createElement("a");
  link.download = `passgrid-${state.selectedPreset.id}-photo.jpg`;
  link.href = state.croppedCanvas.toDataURL("image/jpeg", 0.97);
  link.click();
});
