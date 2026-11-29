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
  faceCount: 0,         // number of faces found in the current photo
  faceCheckFailed: false,
  quality: null,        // cached per-photo measurements for the readiness checks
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
    baseData: null,     // {data,width,height}: foreground RGB + predicted alpha, never modified
    cutout: null,       // canvas: baseCutout with manual corrections applied (used everywhere)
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
      state.faceCount = 0;
      state.faceCheckFailed = false;
      state.quality = null;
      clearBackgroundResult();
      readinessPanel.hidden = false;
      renderReadiness();
      // Until the new photo is processed, don't allow exporting the previous one.
      downloadPdfButton.disabled = true;
      downloadJpegButton.disabled = true;
      dropzoneInner.hidden = true;
      previewCanvas.hidden = false;
      uploadActions.hidden = false;
      aiBackground.hidden = false;
      renderSourcePreview();
      setStatus("Looking for a face…", "");
      await detectFace(img, imageId);
      if (imageId !== state.imageId) return; // a newer photo was chosen meanwhile
      state.quality = measurePhoto(img, state.faceBox, imageId);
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
  // The preview grows while refining edges so there is room to paint.
  const maxW = 620, maxH = refine.active ? 560 : 340;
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
    drawFit(previewCanvas, bg.cutout);
    alphaToGrey(previewCanvas);
  } else {
    drawFit(previewCanvas, state.image);
  }
  if (cropGuideToggle.checked && !refine.active) drawCropGuide(previewCanvas);
  if (refine.active && refine.hover) drawBrushOutline(previewCanvas, refine.hover);
}

// Shows the (corrected) mask: white = kept, black = removed.
function alphaToGrey(canvas) {
  const ctx = canvas.getContext("2d");
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    d[i] = d[i + 1] = d[i + 2] = d[i + 3];
    d[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
}

// Dashed outline of the passport crop, the detected face and the centre line.
function drawCropGuide(canvas) {
  const img = state.image;
  const preset = state.selectedPreset;
  const rect = computeCropRect(img, MM_TO_PX_AT_300DPI(preset.w), MM_TO_PX_AT_300DPI(preset.h));
  const s = canvas.width / img.width;
  const ctx = canvas.getContext("2d");
  ctx.save();
  ctx.fillStyle = "rgba(26, 33, 48, 0.35)";
  ctx.beginPath();
  ctx.rect(0, 0, canvas.width, canvas.height);
  ctx.rect(rect.x * s, rect.y * s, rect.w * s, rect.h * s);
  ctx.fill("evenodd");
  ctx.lineWidth = 1.5;
  ctx.setLineDash([6, 4]);
  ctx.strokeStyle = "#ffffff";
  ctx.strokeRect(rect.x * s, rect.y * s, rect.w * s, rect.h * s);
  ctx.beginPath();
  ctx.moveTo((rect.x + rect.w / 2) * s, rect.y * s);
  ctx.lineTo((rect.x + rect.w / 2) * s, (rect.y + rect.h) * s);
  ctx.stroke();
  if (state.faceBox) {
    const f = state.faceBox;
    ctx.setLineDash([]);
    ctx.strokeStyle = "#B5762C";
    ctx.strokeRect(f.x * s, f.y * s, f.width * s, f.height * s);
  }
  ctx.restore();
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
    // All faces are found so the readiness check can flag group photos;
    // the largest one drives the crop.
    const detections = await faceapi.detectAllFaces(
      img,
      new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.4 })
    );
    if (imageId !== state.imageId) return;
    state.faceCheckFailed = false;
    state.faceCount = detections.length;
    if (detections.length) {
      const largest = detections.reduce((a, b) => (b.box.area > a.box.area ? b : a));
      state.faceBox = largest.box;
      setStatus("Face detected — the photo will be centered automatically.", "ok");
    } else {
      state.faceBox = null;
      setStatus("No face detected. Falling back to a centered crop — adjust the source photo if this looks off.", "warn");
    }
  } catch (err) {
    console.error(err);
    if (imageId !== state.imageId) return;
    state.faceBox = null;
    state.faceCount = 0;
    state.faceCheckFailed = true;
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
const viewButtons = [...document.querySelectorAll(".view-toggle [data-view]")];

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

const formatSeconds = ms => `${(ms / 1000).toFixed(1)} s`;

function clearBackgroundResult() {
  state.bg.baseData = null;
  state.bg.cutout = null;
  state.bg.maskCanvas = null;
  state.bg.forImage = -1;
  resetRefine();
  updateViewButtons();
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
      setProgress(msg.loaded / msg.total);
      setBgStatus(`Downloading the background model, one time only (${Math.round((100 * msg.loaded) / msg.total)}%)…`, "");
    }
  } else if (msg.type === "status") {
    if (msg.stage === "runtime" || msg.stage === "model") setBgStatus("Preparing the background model…", "");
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
  canvas.getContext("2d", { willReadFrequently: true }).putImageData(new ImageData(data, width, height), 0, 0);
  return canvas;
}


function onSegmentationResult(msg) {
  const bg = state.bg;
  if (bg.pending === msg.id) bg.pending = -1;
  if (msg.id !== state.imageId) return; // stale result for an older photo

  // Raw pixels are kept because canvases store premultiplied alpha, which would
  // lose the colour of fully transparent pixels that the user may paint back.
  bg.baseData = msg.cutout;
  bg.cutout = toCanvas(msg.cutout);
  bg.cutoutScale = msg.cutout.width / state.image.width;
  resetRefine();
  bg.maskCanvas = toCanvas(msg.mask);
  bg.forImage = msg.id;
  bg.runs += 1;

  // Technical measurements stay in the developer console rather than the UI.
  const s = msg.stats;
  console.info("[PassGrid] MODNet", {
    backend: s.backend,
    initMs: Math.round(s.initMs),
    inferenceMs: Math.round(s.inferenceMs),
    edgeRefinementMs: Math.round(s.postMs),
    modelInput: s.inputDims.join("×"),
    photo: `${state.image.width}×${state.image.height}`,
    inferenceRuns: bg.runs,
  });
  setProgress(null);
  setBgStatus(`Background replaced on this device in ${formatSeconds(s.inferenceMs + s.postMs)}.`, "ok");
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

/* ----------------------------------------------------- refine edges --- */

// Brush corrections are stored as strokes (vector data) and painted into a
// separate layer, so undo/redo replays strokes instead of keeping copies of
// full-size images in memory.
const MaskEdit = window.PassGridMaskEdit;
const refinePanel = el("refine");
const toolButtons = [...document.querySelectorAll("[data-tool]")];
const brushSize = el("brush-size");
const brushSoftness = el("brush-softness");
const undoButton = el("btn-undo");
const redoButton = el("btn-redo");
const resetEditsButton = el("btn-reset-edits");

const refine = {
  active: false,
  tool: "keep",
  strokes: [],   // applied strokes, oldest first
  redo: [],      // undone strokes
  layer: null,   // correction layer canvas, same size as the cutout
  current: null, // stroke being drawn
  dirty: null,   // area of the cutout that needs recomputing
  hover: null,   // brush outline position in preview pixels
  frame: 0,
};
const dabCache = new Map();

function resetRefine() {
  refine.strokes = [];
  refine.redo = [];
  refine.layer = null;
  refine.current = null;
  refine.dirty = null;
  dabCache.clear();
  updateRefineButtons();
}

function updateRefineButtons() {
  if (!undoButton) return;
  undoButton.disabled = refine.strokes.length === 0;
  redoButton.disabled = refine.redo.length === 0;
  resetEditsButton.disabled = refine.strokes.length === 0 && refine.redo.length === 0;
  toolButtons.forEach(b => b.setAttribute("aria-pressed", String(b.dataset.tool === refine.tool)));
}

function ensureLayer() {
  const cut = state.bg.cutout;
  if (!refine.layer || refine.layer.width !== cut.width || refine.layer.height !== cut.height) {
    refine.layer = document.createElement("canvas");
    refine.layer.width = cut.width;
    refine.layer.height = cut.height;
  }
  return refine.layer.getContext("2d", { willReadFrequently: true });
}

// Pre-rendered round brush: opaque centre fading to transparent at the rim.
function getDab(radius, softness, keep) {
  const r = Math.max(1, Math.round(radius));
  const key = `${r}|${softness}|${keep}`;
  if (dabCache.has(key)) return dabCache.get(key);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = r * 2;
  const ctx = canvas.getContext("2d");
  const rgb = keep ? "255,255,255" : "0,0,0";
  const grad = ctx.createRadialGradient(r, r, 0, r, r, r);
  grad.addColorStop(0, `rgba(${rgb},1)`);
  grad.addColorStop(MaskEdit.hardStop(softness), `rgba(${rgb},1)`);
  grad.addColorStop(1, `rgba(${rgb},0)`);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, r * 2, r * 2);
  if (dabCache.size > 24) dabCache.clear();
  dabCache.set(key, canvas);
  return canvas;
}

function paintDabs(stroke, points) {
  const ctx = ensureLayer();
  const dab = getDab(stroke.radius, stroke.softness, stroke.tool === "keep");
  const r = dab.width / 2;
  for (const p of points) ctx.drawImage(dab, p.x - r, p.y - r);
  const cut = state.bg.cutout;
  return MaskEdit.dabBounds(points, r + 1, cut.width, cut.height);
}

// Recomputes the corrected cutout inside `rect` from the untouched prediction.
function updateCutout(rect) {
  if (!rect) return;
  const base = state.bg.baseData;
  const baseRect = new Uint8ClampedArray(rect.w * rect.h * 4);
  for (let y = 0; y < rect.h; y++) {
    const start = ((rect.y + y) * base.width + rect.x) * 4;
    baseRect.set(base.data.subarray(start, start + rect.w * 4), y * rect.w * 4);
  }
  const layer = ensureLayer().getImageData(rect.x, rect.y, rect.w, rect.h).data;
  const cutCtx = state.bg.cutout.getContext("2d", { willReadFrequently: true });
  const out = cutCtx.createImageData(rect.w, rect.h);
  MaskEdit.applyCorrections(baseRect, layer, out.data);
  cutCtx.putImageData(out, rect.x, rect.y);
}

function scheduleRefineFrame() {
  if (refine.frame) return;
  refine.frame = requestAnimationFrame(() => {
    refine.frame = 0;
    if (refine.dirty) {
      updateCutout(refine.dirty);
      refine.dirty = null;
    }
    renderSourcePreview();
  });
}

// Maps a pointer position to cutout pixels, whatever size the preview is shown at.
function pointerToImage(e) {
  const r = previewCanvas.getBoundingClientRect();
  const cut = state.bg.cutout;
  return {
    x: ((e.clientX - r.left) / r.width) * cut.width,
    y: ((e.clientY - r.top) / r.height) * cut.height,
    scale: cut.width / r.width,
    preview: {
      x: ((e.clientX - r.left) / r.width) * previewCanvas.width,
      y: ((e.clientY - r.top) / r.height) * previewCanvas.height,
      radius: (Number(brushSize.value) / 2) * (previewCanvas.width / r.width),
    },
  };
}

function drawBrushOutline(canvas, p) {
  const ctx = canvas.getContext("2d");
  ctx.save();
  ctx.lineWidth = 1;
  ctx.strokeStyle = "rgba(255,255,255,0.95)";
  ctx.beginPath();
  ctx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
  ctx.stroke();
  ctx.strokeStyle = "rgba(26,33,48,0.9)";
  ctx.beginPath();
  ctx.arc(p.x, p.y, p.radius + 1, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

const canRefine = () => refine.active && state.bg.enabled && hasCutout();

previewCanvas.addEventListener("pointerdown", e => {
  if (!canRefine()) return;
  e.preventDefault();
  e.stopPropagation();
  try {
    previewCanvas.setPointerCapture(e.pointerId);
  } catch (_) {
    // Capture is a convenience; painting still works without it.
  }
  const p = pointerToImage(e);
  const stroke = {
    tool: refine.tool,
    radius: (Number(brushSize.value) / 2) * p.scale,
    softness: Number(brushSoftness.value) / 100,
    points: [{ x: p.x, y: p.y }],
    bounds: null,
  };
  refine.current = stroke;
  stroke.bounds = paintDabs(stroke, stroke.points);
  refine.dirty = MaskEdit.unionRect(refine.dirty, stroke.bounds);
  refine.hover = p.preview;
  scheduleRefineFrame();
});

previewCanvas.addEventListener("pointermove", e => {
  if (!canRefine()) return;
  const p = pointerToImage(e);
  refine.hover = p.preview;
  const stroke = refine.current;
  if (stroke) {
    const last = stroke.points[stroke.points.length - 1];
    const pts = MaskEdit.interpolate(last, p, stroke.radius * 0.3);
    stroke.points.push(...pts);
    const rect = paintDabs(stroke, pts);
    stroke.bounds = MaskEdit.unionRect(stroke.bounds, rect);
    refine.dirty = MaskEdit.unionRect(refine.dirty, rect);
  }
  scheduleRefineFrame();
});

function finishStroke() {
  const stroke = refine.current;
  if (!stroke) return;
  refine.current = null;
  if (stroke.bounds) {
    refine.strokes.push(stroke);
    refine.redo = [];
  }
  // Apply any pending paint now so the crop, grid and exports see it.
  if (refine.dirty) {
    updateCutout(refine.dirty);
    refine.dirty = null;
  }
  updateRefineButtons();
  scheduleRefineFrame();
  rebuildOutput();
}
previewCanvas.addEventListener("pointerup", finishStroke);
previewCanvas.addEventListener("pointercancel", finishStroke);
previewCanvas.addEventListener("pointerleave", () => {
  if (!refine.active) return;
  refine.hover = null;
  scheduleRefineFrame();
});

// Undo/redo repaint the layer from the stroke list and refresh only the affected area.
function replayLayer() {
  const ctx = ensureLayer();
  ctx.clearRect(0, 0, refine.layer.width, refine.layer.height);
  for (const s of refine.strokes) paintDabs(s, s.points);
}

undoButton.addEventListener("click", () => {
  const stroke = refine.strokes.pop();
  if (!stroke) return;
  refine.redo.push(stroke);
  replayLayer();
  updateCutout(stroke.bounds);
  afterEditChange();
});

redoButton.addEventListener("click", () => {
  const stroke = refine.redo.pop();
  if (!stroke) return;
  refine.strokes.push(stroke);
  paintDabs(stroke, stroke.points);
  updateCutout(stroke.bounds);
  afterEditChange();
});

resetEditsButton.addEventListener("click", () => {
  if (!hasCutout()) return;
  const base = state.bg.baseData;
  state.bg.cutout.getContext("2d", { willReadFrequently: true })
    .putImageData(new ImageData(base.data, base.width, base.height), 0, 0);
  resetRefine();
  afterEditChange();
});

function afterEditChange() {
  updateRefineButtons();
  renderSourcePreview();
  rebuildOutput();
}

toolButtons.forEach(b => b.addEventListener("click", () => {
  refine.tool = b.dataset.tool;
  updateRefineButtons();
}));

refinePanel.addEventListener("toggle", () => {
  refine.active = refinePanel.open;
  refine.hover = null;
  previewCanvas.classList.toggle("is-refining", refine.active);
  if (refine.active && state.bg.view === "original") {
    state.bg.view = "processed";
    updateViewButtons();
  }
  renderSourcePreview();
});
updateRefineButtons();

/* -------------------------------------------------- photo readiness --- */

const Quality = window.PassGridQuality;
const readinessPanel = el("readiness");
const readinessList = el("readiness-list");
const readinessOverall = el("readiness-overall");
const cropGuideToggle = el("toggle-crop-guide");
// The face is resampled to about the height it will be printed at, so the
// sharpness score means the same thing for small and large photos.
const FACE_SAMPLE_HEIGHT = 256;

function readPixels(source, sx, sy, sw, sh, dw, dh) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(dw));
  canvas.height = Math.max(1, Math.round(dh));
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

// Measurements that depend only on the photo and face, computed once per upload.
function measurePhoto(img, face, imageId) {
  let region;
  if (face) {
    // Sample the inner 80% of the face box so hair and background don't count.
    const padX = face.width * 0.1, padY = face.height * 0.1;
    const x = Math.max(0, face.x + padX), y = Math.max(0, face.y + padY);
    region = {
      x, y,
      w: Math.min(img.width, face.x + face.width - padX) - x,
      h: Math.min(img.height, face.y + face.height - padY) - y,
    };
  } else {
    region = { x: img.width * 0.25, y: img.height * 0.2, w: img.width * 0.5, h: img.height * 0.5 };
  }
  const scale = FACE_SAMPLE_HEIGHT / region.h;
  const px = readPixels(img, region.x, region.y, region.w, region.h, region.w * scale, FACE_SAMPLE_HEIGHT);
  const gray = Quality.toGray(px.data, px.width, px.height);
  return {
    forImage: imageId,
    sharpness: Quality.sharpnessScore(gray, px.width, px.height),
    exposure: Quality.exposureStats(gray, px.width, px.height),
    // True when the face is so small in the photo that it had to be enlarged to sample it.
    upscaled: scale > 1,
    bgCache: null,
  };
}

// Background colour spread inside the passport crop, from the existing mask.
function backgroundStats(rect) {
  const q = state.quality;
  const mask = state.bg.maskCanvas;
  if (!q || !mask || !hasCutout()) return null;
  const key = `${state.imageId}|${Math.round(rect.x)}|${Math.round(rect.y)}|${Math.round(rect.w)}|${Math.round(rect.h)}`;
  if (q.bgCache && q.bgCache.key === key) return q.bgCache.stats;
  const img = state.image;
  const sx = mask.width / img.width, sy = mask.height / img.height;
  const mx = rect.x * sx, my = rect.y * sy, mw = rect.w * sx, mh = rect.h * sy;
  const photo = readPixels(img, rect.x, rect.y, rect.w, rect.h, mw, mh);
  const matte = readPixels(mask, mx, my, mw, mh, mw, mh);
  const alpha = new Float32Array(photo.width * photo.height);
  for (let i = 0; i < alpha.length; i++) alpha[i] = matte.data[i * 4] / 255;
  const stats = Quality.backgroundStats(photo.data, alpha, photo.width, photo.height);
  q.bgCache = { key, stats };
  return stats;
}

const STATUS_ICON = { pass: "✓", warn: "!", info: "–" };
const STATUS_LABEL = { pass: "Passed", warn: "Needs attention", info: "Not checked" };

function renderReadiness() {
  if (!state.image) return;
  readinessList.innerHTML = "";
  const q = state.quality;
  if (!q || q.forImage !== state.imageId) {
    readinessOverall.textContent = "Checking the photo…";
    readinessOverall.className = "readiness-overall";
    return;
  }
  const img = state.image;
  const preset = state.selectedPreset;
  const rect = computeCropRect(img, MM_TO_PX_AT_300DPI(preset.w), MM_TO_PX_AT_300DPI(preset.h));
  const replaced = state.bg.enabled && hasCutout();
  const items = [
    Quality.checkFaces(state.faceCount, state.faceCheckFailed),
    Quality.checkPosition(state.faceBox, rect),
    Quality.checkHeadSize(state.faceBox, rect),
    Quality.checkResolution(rect.h, preset.h),
    Quality.checkSharpness(q.sharpness),
    Quality.checkExposure(q.exposure),
    Quality.checkBackground(replaced ? null : backgroundStats(rect), replaced),
  ];
  for (const it of items) {
    const li = document.createElement("li");
    li.className = `check ${it.status}`;
    li.dataset.check = it.id;
    const icon = document.createElement("span");
    icon.className = "check-icon";
    icon.textContent = STATUS_ICON[it.status];
    icon.setAttribute("aria-label", STATUS_LABEL[it.status]);
    icon.setAttribute("role", "img");
    const body = document.createElement("div");
    const title = document.createElement("p");
    title.className = "check-title";
    title.textContent = it.title;
    body.appendChild(title);
    if (it.detail) {
      const detail = document.createElement("p");
      detail.className = "check-detail";
      detail.textContent = it.detail;
      body.appendChild(detail);
    }
    li.append(icon, body);
    readinessList.appendChild(li);
  }
  const verdict = Quality.overall(items);
  readinessOverall.textContent = verdict === "good"
    ? "Overall: looks good. These are general photo checks, not an official approval."
    : "Overall: needs review. See the notes above.";
  readinessOverall.className = "readiness-overall " + (verdict === "good" ? "ok" : "warn");
}

cropGuideToggle.addEventListener("change", renderSourcePreview);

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
  renderReadiness();
  if (cropGuideToggle.checked) renderSourcePreview(); // the guide follows the selected size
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
