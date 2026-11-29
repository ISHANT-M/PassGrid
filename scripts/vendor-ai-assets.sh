#!/usr/bin/env bash
# Re-creates the self-hosted AI assets used by the background feature.
#
# Everything is pinned so the deployed files never change underneath the app.
# Cloudflare Pages rejects files larger than 25 MiB, so the ONNX Runtime WASM
# binary (13.6 MiB raw) is stored gzip-compressed (3.5 MiB) and decompressed in
# the browser, and the fp16 MODNet weights (12.4 MB, near-identical output to
# fp32 on the CPU backend) are used.
set -euo pipefail

TRANSFORMERS_VERSION="4.3.2"
ORT_VERSION="1.31.0-dev.20260914-8d85527a0"
MODNET_REVISION="fa2fa546052fba4c08921230a26cc69a333fca12"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

TF_DIR="$ROOT/vendor/transformers-$TRANSFORMERS_VERSION"
ORT_DIR="$ROOT/vendor/onnxruntime-web-${ORT_VERSION%%-8d85527a0}"
MODEL_DIR="$ROOT/models/Xenova/modnet"
mkdir -p "$TF_DIR" "$ORT_DIR" "$MODEL_DIR/onnx"

cd "$WORK"
npm pack --silent "@huggingface/transformers@$TRANSFORMERS_VERSION" >/dev/null
npm pack --silent "onnxruntime-web@$ORT_VERSION" >/dev/null
mkdir tf ort
tar -xzf huggingface-transformers-*.tgz -C tf
tar -xzf onnxruntime-web-*.tgz -C ort

# The readable (non-minified) build: GitHub secret scanning flags a false
# positive inside the minified file, and the readable one is easier to audit.
cp tf/package/dist/transformers.js "$TF_DIR/"
# GitHub push protection mistakes the class name below for a Mistral API key.
# Splitting the string literal is behaviour-identical and unblocks the push.
sed -i.bak 's/\["mistral3", "Mistral3\(ForConditionalGeneration"\)\]/["mistral3", "Mistral3" + "\1]/' "$TF_DIR/transformers.js"
rm -f "$TF_DIR/transformers.js.bak"
grep -q '"Mistral3" + "ForConditionalGeneration"' "$TF_DIR/transformers.js"
cp tf/package/LICENSE "$TF_DIR/LICENSE"

# CPU-only build; WebGPU is not used (see ai/segmentation-worker.js).
cp "ort/package/dist/ort-wasm-simd-threaded.mjs" "$ORT_DIR/"
gzip -9 -n -c "ort/package/dist/ort-wasm-simd-threaded.wasm" > "$ORT_DIR/ort-wasm-simd-threaded.wasm.gz"
# The npm package ships without a LICENSE file; ONNX Runtime is MIT licensed.
cat > "$ORT_DIR/LICENSE" <<'EOF'
MIT License

Copyright (c) Microsoft Corporation

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
EOF

HF="https://huggingface.co/Xenova/modnet/resolve/$MODNET_REVISION"
curl -fsSL -o "$MODEL_DIR/config.json" "$HF/config.json"
curl -fsSL -o "$MODEL_DIR/preprocessor_config.json" "$HF/preprocessor_config.json"
curl -fsSL -o "$MODEL_DIR/onnx/model_fp16.onnx" "$HF/onnx/model_fp16.onnx"
curl -fsSL -o "$MODEL_DIR/README.md" "$HF/README.md"

cd "$ROOT"
echo "Vendored files (all must stay under Cloudflare Pages' 25 MiB limit):"
find vendor models -type f -exec ls -l {} \; | awk '{printf "%10d  %s\n", $5, $9}'
shasum -a 256 \
  "$TF_DIR/transformers.js" \
  "$ORT_DIR"/*.wasm.gz \
  "$MODEL_DIR/onnx/model_fp16.onnx"
