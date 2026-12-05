#!/usr/bin/env bash
# Extract the DLSS 5 NR weights from NVIDIA's official RTX Remix 1.6.1 release into $NR_MODEL_DIR.
# Runs once (init container); the weights stay on the user's device and are never redistributed.
set -euo pipefail
OUT=${NR_MODEL_DIR:-/models/nr}
URL=https://github.com/NVIDIAGameWorks/rtx-remix/releases/download/remix-1.6.1/rtx-remix-for-x64-games-release-remix-1.6.1.zip
DLL_SHA=2bc19bc09a7b89dd44f73e2ac0108fcc586e2154bdd0830f242f4f040e28789f
if [ -f "$OUT/manifest.json" ] && [ -d "$OUT/model" ]; then
  echo "NR weights already present in $OUT"; exit 0
fi
TMP=$(dirname "$OUT")/.nr-download
mkdir -p "$TMP"
echo "Downloading NVIDIA RTX Remix 1.6.1 (~560 MB)…"
curl -fL --retry 5 --retry-delay 5 -C - -o "$TMP/remix.zip" "$URL"
unzip -o -j "$TMP/remix.zip" nvngx_dlssnr.dll -d "$TMP"
echo "$DLL_SHA  $TMP/nvngx_dlssnr.dll" | sha256sum -c -
rm -rf "$OUT.tmp"
node /opt/rpnr/model-scripts/scripts/extract-model.mjs "$TMP/nvngx_dlssnr.dll" "$OUT.tmp"
rm -rf "$OUT" && mv "$OUT.tmp" "$OUT"
rm -rf "$TMP"
echo "NR weights ready in $OUT"
