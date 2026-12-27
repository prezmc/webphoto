#!/bin/sh
# Builds libvips from source into /opt/vips for x86-64 (amd64) images.
#
# Why: sharp's prebuilt linux-x64 binaries require an x86-64-v2 CPU, so they
# crash on older CPUs and on VMs with a generic CPU type (e.g. Proxmox kvm64).
# Built here with the compiler's baseline target, libvips runs on any x86-64
# CPU and still picks faster code paths (SSE4/AVX2/AVX-512) at runtime through
# Google Highway, the same SIMD library sharp's prebuilt binaries use. ORC is
# left out: it generates machine code at runtime, which some emulators (e.g.
# Rosetta on Apple Silicon) mistranslate. sharp is then compiled against it
# (see the Dockerfiles).
#
# On other architectures (arm64) sharp's prebuilt binaries are used and this
# only creates an empty /opt/vips so later COPY steps work everywhere.
#
# Writes /opt/vips/runtime-packages: the Debian runtime libraries libvips links
# against, for the final image to install.
#
# Kept in sync with docker/build-libvips.sh (separate Docker build context).
set -eu

# Versions and the SHA-256 of their source archives: change them together.
VIPS_VERSION="${VIPS_VERSION:-8.18.8}"
VIPS_SHA256="${VIPS_SHA256:-7871fc98498d90879d866b7de46cb52209dc859de7662dd6f596e7b0ff95014b}"
HWY_VERSION="${HWY_VERSION:-1.2.0}"
HWY_SHA256="${HWY_SHA256:-58e9d5d41d6573ad15245ad76aec53a69499ca7480c092d899c4424812ed906f}"
PREFIX=/opt/vips
mkdir -p "$PREFIX"
: > "$PREFIX/runtime-packages"

arch="$(dpkg --print-architecture)"
if [ "$arch" != "amd64" ]; then
  echo "[libvips] $arch: using sharp's prebuilt binaries"
  exit 0
fi

apt-get update
apt-get install -y --no-install-recommends \
  ca-certificates curl xz-utils build-essential cmake meson ninja-build pkg-config \
  libglib2.0-dev libexpat1-dev libjpeg62-turbo-dev libpng-dev libspng-dev \
  libwebp-dev libtiff-dev libexif-dev liblcms2-dev libheif-dev libimagequant-dev \
  libcgif-dev

# fetch URL SHA256 FILE: download, and stop the build if the contents changed.
fetch() {
  curl -fsSL --retry 3 -o "$3" "$1"
  echo "$2  $3" | sha256sum -c -
}

cd /tmp
# Highway (static, position-independent: linked into libvips, nothing to ship).
fetch "https://github.com/google/highway/releases/download/${HWY_VERSION}/highway-${HWY_VERSION}.tar.gz" "$HWY_SHA256" highway.tar.gz
tar -xzf highway.tar.gz && rm highway.tar.gz
cmake -S "highway-${HWY_VERSION}" -B hwy-build -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_INSTALL_PREFIX="$PREFIX" -DCMAKE_INSTALL_LIBDIR=lib -DBUILD_SHARED_LIBS=OFF \
  -DCMAKE_POSITION_INDEPENDENT_CODE=ON -DBUILD_TESTING=OFF -DHWY_ENABLE_TESTS=OFF \
  -DHWY_ENABLE_EXAMPLES=OFF -DHWY_ENABLE_CONTRIB=OFF -DHWY_ENABLE_INSTALL=ON
cmake --build hwy-build && cmake --install hwy-build
rm -rf "highway-${HWY_VERSION}" hwy-build
export PKG_CONFIG_PATH="$PREFIX/lib/pkgconfig"

fetch "https://github.com/libvips/libvips/releases/download/v${VIPS_VERSION}/vips-${VIPS_VERSION}.tar.xz" "$VIPS_SHA256" vips.tar.xz
tar -xJf vips.tar.xz && rm vips.tar.xz
cd "vips-${VIPS_VERSION}"
meson setup build --prefix="$PREFIX" --libdir=lib --buildtype=release \
  -Dintrospection=disabled -Dmodules=disabled -Dexamples=false -Ddeprecated=false \
  -Dmagick=disabled -Dpoppler=disabled -Drsvg=disabled -Dopenslide=disabled \
  -Dmatio=disabled -Dcfitsio=disabled -Dfftw=disabled -Dpdfium=disabled \
  -Dopenexr=disabled -Dopenjpeg=disabled -Djpeg-xl=disabled -Dnifti=disabled \
  -Dorc=disabled -Dhighway=enabled
ninja -C build install
cd /tmp && rm -rf "vips-${VIPS_VERSION}"

echo "$PREFIX/lib" > /etc/ld.so.conf.d/vips.conf
ldconfig

# Runtime libraries needed by libvips, as Debian package names, plus libheif's AVIF
# encoder: a plugin loaded at run time (so ldd can't see it) that libheif1 only recommends.
{
echo libheif-plugin-aomenc
for lib in $(ldd "$PREFIX"/lib/libvips.so.42 "$PREFIX"/lib/libvips-cpp.so.42 | awk '/=> \//{print $3}' | sort -u); do
  case "$lib" in "$PREFIX"/*) continue ;; esac
  dpkg -S "*/$(basename "$lib")" 2>/dev/null | head -n1 | cut -d: -f1
done
} | sort -u > "$PREFIX/runtime-packages"

echo "[libvips] built $("$PREFIX"/bin/vips --version) for baseline x86-64; runtime packages:"
tr '\n' ' ' < "$PREFIX/runtime-packages"; echo
