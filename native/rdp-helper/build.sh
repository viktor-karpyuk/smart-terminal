#!/bin/sh
# Builds Remote Control's RDP helper: FreeRDP, compiled small and static, and
# helper.c on top of it — one program with nothing to install beside it.
#
#   native/rdp-helper/build.sh          build what is missing
#   native/rdp-helper/build.sh --clean  build FreeRDP again from nothing
#
# Needs cmake, a C compiler, and OpenSSL's static libraries (on a Mac:
# `brew install cmake openssl@3`; on Linux: cmake, gcc, libssl-dev, zlib1g-dev).
# The result is native/rdp-helper/out/rc-rdp-helper, which the app looks for.
set -eu

HERE="$(cd "$(dirname "$0")" && pwd)"
VERSION=3.35.1
SHA256=ac5139949c079ffb1ad8ff3dd25df0746f15bd41efd072dbbd66eb0e229e9e77
BUILD="$HERE/.build"
PREFIX="$BUILD/prefix"
SRC="$BUILD/FreeRDP-$VERSION"

[ "${1:-}" = "--clean" ] && rm -rf "$BUILD/build" "$PREFIX"
mkdir -p "$BUILD" "$HERE/out"

# H.264 is decoded by the system on a Mac (VideoToolbox), so it costs no library; elsewhere it is left out.
case "$(uname -s)" in
  Darwin) OPENSSL="${OPENSSL_ROOT_DIR:-$(brew --prefix openssl@3)}"; VIDEOTOOLBOX=ON ;;
  *) OPENSSL="${OPENSSL_ROOT_DIR:-/usr}"; VIDEOTOOLBOX=OFF ;;
esac

if [ ! -d "$SRC" ]; then
  echo "Fetching FreeRDP $VERSION"
  curl -fsSL -o "$BUILD/freerdp.tar.gz" "https://github.com/FreeRDP/FreeRDP/archive/refs/tags/$VERSION.tar.gz"
  # The archive is checked against the hash this script was written with: what is compiled into the app is what was read.
  echo "$SHA256  $BUILD/freerdp.tar.gz" | shasum -a 256 -c - >/dev/null
  tar xzf "$BUILD/freerdp.tar.gz" -C "$BUILD"
fi

if [ ! -f "$PREFIX/lib/libfreerdp3.a" ]; then
  echo "Building FreeRDP (static, no window system, no audio, no video libraries)"
  cmake -S "$SRC" -B "$BUILD/build" -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$PREFIX" \
    -DBUILD_SHARED_LIBS=OFF -DBUILD_TESTING=OFF \
    -DWITH_CLIENT=OFF -DWITH_CLIENT_SDL=OFF -DWITH_CLIENT_COMMON=ON -DWITH_SERVER=OFF -DWITH_SAMPLE=OFF \
    -DWITH_PROXY=OFF -DWITH_SHADOW=OFF -DWITH_PLATFORM_SERVER=OFF \
    -DWITH_X11=OFF -DWITH_FFMPEG=OFF -DWITH_SWSCALE=OFF -DWITH_CAIRO=OFF -DWITH_JPEG=OFF -DWITH_CUPS=OFF \
    -DWITH_PCSC=OFF -DWITH_FUSE=OFF -DWITH_KRB5=OFF -DWITH_PKCS11=OFF -DWITH_MANPAGES=OFF -DWITH_WINPR_TOOLS=OFF \
    -DWITH_AAD=OFF -DWITH_WEBVIEW=OFF -DWITH_UNICODE_BUILTIN=ON -DWITH_JSON_DISABLED=ON -DWITH_SMARTCARD_EMULATE=OFF \
    -DWITH_OPUS=OFF -DWITH_OPENH264=OFF -DWITH_DSP_FFMPEG=OFF -DWITH_VIDEO_FFMPEG=OFF -DWITH_LIBSYSTEMD=OFF \
    -DWITH_TIMEZONE_ICU=OFF -DWITH_ALSA=OFF -DWITH_PULSE=OFF -DWITH_OSS=OFF \
    -DCHANNEL_URBDRC=OFF -DCHANNEL_URBDRC_CLIENT=OFF \
    -DWITH_APPLE_VIDEOTOOLBOX="$VIDEOTOOLBOX" \
    -DOPENSSL_ROOT_DIR="$OPENSSL" -DOPENSSL_USE_STATIC_LIBS=TRUE >"$BUILD/configure.log" 2>&1
  cmake --build "$BUILD/build" -j 8 >"$BUILD/build.log" 2>&1
  cmake --install "$BUILD/build" >/dev/null
fi

case "$(uname -s)" in
  Darwin)
    SSL="$OPENSSL/lib/libssl.a $OPENSSL/lib/libcrypto.a"
    SYSTEM="-lz -framework CoreFoundation -framework Security -framework Foundation -framework Cocoa -framework IOKit -framework SystemConfiguration -framework CoreMedia -framework CoreVideo -framework VideoToolbox -framework AudioToolbox -framework CoreAudio -framework AVFoundation"
    ;;
  *)
    SSL="-Wl,-Bstatic -lssl -lcrypto -Wl,-Bdynamic"
    SYSTEM="-lz -lm -lpthread -ldl -lrt"
    ;;
esac

echo "Building the helper"
# shellcheck disable=SC2086
${CC:-cc} -O2 -Wall -Wno-deprecated-declarations -I"$PREFIX/include/freerdp3" -I"$PREFIX/include/winpr3" \
  "$HERE/helper.c" -o "$HERE/out/rc-rdp-helper" \
  "$PREFIX/lib/libfreerdp-client3.a" "$PREFIX/lib/libfreerdp3.a" "$PREFIX/lib/libwinpr3.a" "$PREFIX"/lib/freerdp3/*.a \
  $SSL $SYSTEM
[ "$(uname -s)" = "Darwin" ] && strip -x "$HERE/out/rc-rdp-helper"
echo "Built $HERE/out/rc-rdp-helper"
