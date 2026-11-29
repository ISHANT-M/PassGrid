/*
 * PassGrid on-device background segmentation worker.
 *
 * Runs MODNet (portrait matting) with Transformers.js + ONNX Runtime Web,
 * entirely inside this browser tab. Every file it loads is a static asset
 * served from PassGrid's own origin; photos and masks never leave the device.
 */
import { env, AutoModel, AutoProcessor, RawImage } from "../vendor/transformers-4.3.2/transformers.js";
import { resizeBilinear, estimateBackground, buildCutout, matteToGreyscale } from "./matting.js";

const MODEL_ID = "Xenova/modnet";
// fp16 weights halve the download (12.4 MB) and match fp32 output closely on the CPU backend.
const MODEL_DTYPE = "fp16";
// WebGPU was evaluated and produced corrupted mattes with these fp16 weights (holes across
// the body), so inference runs on the validated WASM (CPU) backend in every browser.
const DEVICE = "wasm";
const ORT_DIR = new URL("../vendor/onnxruntime-web-1.31.0-dev.20260914/", import.meta.url);
const ORT_VARIANT = "ort-wasm-simd-threaded";

// Load models from /models/ only — never from the Hugging Face Hub.
env.allowRemoteModels = false;
env.allowLocalModels = true;
env.localModelPath = new URL("../models/", import.meta.url).href;
env.useBrowserCache = true;

let modelPromise = null;

const post = (msg, transfer) => self.postMessage(msg, transfer || []);

/** Fetches a gzip-compressed WASM binary (stored compressed to stay under Cloudflare's 25 MiB file limit). */
async function fetchWasm(url) {
  let cache = null;
  try { cache = await caches.open("passgrid-ai-runtime-v1"); } catch { /* Cache API unavailable */ }
  let response = cache ? await cache.match(url) : undefined;
  if (!response) {
    response = await fetch(url);
    if (!response.ok) throw new Error(`Could not load the AI runtime (${response.status}).`);
    if (cache) await cache.put(url, response.clone()).catch(() => {});
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  // If a proxy already decoded the gzip stream, the WASM magic is visible directly.
  if (bytes[0] === 0x00 && bytes[1] === 0x61) return bytes.buffer;
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}

/** Points ONNX Runtime at the self-hosted WASM build. */
async function prepareRuntime() {
  const wasm = env.backends.onnx.wasm;
  wasm.wasmBinary = await fetchWasm(new URL(`${ORT_VARIANT}.wasm.gz`, ORT_DIR).href);
  wasm.wasmPaths = { mjs: new URL(`${ORT_VARIANT}.mjs`, ORT_DIR).href };
  // Multi-threading needs cross-origin isolation headers, which would break the
  // site's third-party scripts, so a single thread (inside this worker) is used.
  wasm.numThreads = 1;
  wasm.proxy = false;
}

function progress(info) {
  if (info.status === "progress" && info.file && info.file.endsWith(".onnx")) {
    post({ type: "progress", loaded: info.loaded, total: info.total });
  }
}

async function loadModel() {
  const started = performance.now();
  if (typeof WebAssembly !== "object") throw new Error("This browser does not support WebAssembly.");
  post({ type: "status", stage: "runtime" });
  await prepareRuntime();
  post({ type: "status", stage: "model" });
  const processor = await AutoProcessor.from_pretrained(MODEL_ID);
  const model = await AutoModel.from_pretrained(MODEL_ID, {
    device: DEVICE,
    dtype: MODEL_DTYPE,
    progress_callback: progress,
  });
  return { model, processor, initMs: performance.now() - started };
}

function getModel() {
  if (!modelPromise) {
    modelPromise = loadModel().catch(err => {
      modelPromise = null; // allow a retry after a transient failure
      throw err;
    });
  }
  return modelPromise;
}

async function runMatte(model, processor, small) {
  const image = new RawImage(small.data, small.width, small.height, 4).rgb();
  const { pixel_values } = await processor(image);
  const t0 = performance.now();
  const { output } = await model({ input: pixel_values });
  const inferenceMs = performance.now() - t0;
  const [, , mh, mw] = output.dims;
  const matte = output.data instanceof Float32Array ? output.data : Float32Array.from(output.data);
  return { matte, mw, mh, inferenceMs, inputDims: [pixel_values.dims[3], pixel_values.dims[2]] };
}

const isValidMatte = matte => {
  let sum = 0;
  for (let i = 0; i < matte.length; i += 97) {
    const v = matte[i];
    if (!Number.isFinite(v)) return false;
    sum += v;
  }
  return sum > 0;
};

async function segment({ id, small, full }) {
  const { model, processor, initMs } = await getModel();
  const result = await runMatte(model, processor, small);
  if (!isValidMatte(result.matte)) throw new Error("The AI model did not find a person in this photo.");

  const t1 = performance.now();
  const { matte, mw, mh } = result;
  // Background colour estimate at matte resolution, used to remove colour spill on soft edges.
  const smallAtMatte = resizeBilinear(small.data, small.width, small.height, 4, mw, mh);
  const radius = Math.max(4, Math.round(Math.max(mw, mh) * 0.03));
  const bg = estimateBackground(smallAtMatte, matte, mw, mh, radius);
  const cutout = buildCutout(full.data, full.width, full.height, matte, mw, mh, bg);
  const maskView = matteToGreyscale(matte, mw, mh);
  const postMs = performance.now() - t1;

  post({
    type: "result",
    id,
    cutout: { data: cutout, width: full.width, height: full.height },
    mask: { data: maskView, width: mw, height: mh },
    stats: { backend: DEVICE, initMs, inferenceMs: result.inferenceMs, postMs, inputDims: result.inputDims },
  }, [cutout.buffer, maskView.buffer]);
}

self.addEventListener("message", async event => {
  const msg = event.data;
  if (msg.type !== "segment") return;
  try {
    await segment(msg);
  } catch (err) {
    console.error(err);
    post({ type: "error", id: msg.id, message: err && err.message ? err.message : String(err) });
  }
});
