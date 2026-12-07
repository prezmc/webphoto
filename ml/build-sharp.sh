#!/bin/sh
# Compiles sharp (in ./node_modules/sharp) against the libvips that
# build-libvips.sh put in /opt/vips, so it runs on any x86-64 CPU. sharp loads
# this build (src/build/Release) before its prebuilt package. Does nothing where
# no libvips was built (arm64 keeps sharp's prebuilt binaries).
#
# Kept in sync with docker/build-sharp.sh (separate Docker build context).
set -eu

if [ ! -x /opt/vips/bin/vips ]; then
  echo "[sharp] using prebuilt binaries"
  exit 0
fi

# Build-only tools, outside the app's node_modules.
TOOLS=/tmp/sharp-build
npm install --prefix "$TOOLS" --no-audit --no-fund --no-save node-addon-api@8 node-gyp@12 >/dev/null

cd node_modules/sharp
PATH="$TOOLS/node_modules/.bin:$PATH" \
NODE_PATH="$TOOLS/node_modules" \
PKG_CONFIG_PATH=/opt/vips/lib/pkgconfig \
SHARP_FORCE_GLOBAL_LIBVIPS=1 \
  node install/build.js
cd - >/dev/null
rm -rf "$TOOLS" /root/.cache/node-gyp

# Fail the image build now rather than at runtime if it didn't take.
node -e "
  const s = require('sharp');
  if (!s.versions || !s.versions.vips) throw new Error('sharp did not load');
  console.log('[sharp] built from source against libvips', s.versions.vips);
"
