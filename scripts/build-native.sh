#!/bin/bash
#
# Build the native RAW helpers and stage their runtime libraries into bin/.
#
# These exist because the RED and Blackmagic RAW SDKs are C++ only and CEP's
# JavaScript cannot call them. Each helper is a small CLI that prints JSON, so
# the panel drives them exactly the way it drives ffmpeg.
#
# LICENCE, in short (R3D SDK Licence sections 2 and 4):
#   MAY ship  - the compiled r3dtrim binary, and the four RED*.dylib files,
#               but only into a PRIVATE, non-shared folder used solely by this
#               program. bin/ inside the extension satisfies that.
#   MAY NOT   - libR3DSDK-libcpp.a (Static Library), the headers, the
#               Documentation, or the Sample Code. s2(vi).
# So this script links against the SDK where it is unpacked and copies only the
# redistributable dylibs. Point these at wherever the SDKs live:
#
#   R3D_SDK   default ~/Downloads/R3DSDKv9_2_1
#   BRAW_SDK  default /Applications/Blackmagic RAW/Blackmagic RAW SDK/Mac
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN="$ROOT/bin"
# Find the RED SDK rather than insisting on one exact path. It is a zip the
# user unpacks wherever they like, and the folder carries a version number, so
# hard-coding ~/Downloads/R3DSDKv9_2_1 only ever worked on the machine it was
# written on. Looking for the static library is what actually matters - that is
# the file the build needs.
find_r3d_sdk() {
    local c
    for c in "$HOME"/Downloads/R3DSDK* "$HOME"/R3DSDK* "$HOME"/Documents/R3DSDK* \
             /Applications/R3DSDK* /opt/R3DSDK* /Library/R3DSDK* \
             "$HOME"/Downloads/*/R3DSDK*; do
        [ -f "$c/Lib/mac64/libR3DSDK-libcpp.a" ] && { printf '%s' "$c"; return 0; }
    done
    return 1
}

R3D_SDK="${R3D_SDK:-$(find_r3d_sdk || true)}"
BRAW_SDK="${BRAW_SDK:-/Applications/Blackmagic RAW/Blackmagic RAW SDK/Mac}"

mkdir -p "$BIN"

# Each helper is optional. A missing SDK is not an error - the panel simply
# leaves that format on the never-trim list and copies it whole.
built_any=0

# ---------------------------------------------------------------- RED / R3D
# r3dtrim.cpp lives in private/ because the RED licence forbids publishing it.
# See PUBLISHING.md.
R3D_SRC="$ROOT/private/native/r3dtrim.cpp"
LIB="$R3D_SDK/Lib/mac64/libR3DSDK-libcpp.a"

if [ -f "$R3D_SRC" ] && [ -f "$LIB" ]; then
  ARCHS=""
  for a in $(lipo -archs "$LIB"); do ARCHS="$ARCHS -arch $a"; done
  echo "building r3dtrim for:$ARCHS"
  clang++ -std=c++11 -O2 $ARCHS \
      -I"$R3D_SDK/Include" \
      "$R3D_SRC" \
      "$LIB" \
      -framework CoreFoundation \
      -o "$BIN/r3dtrim"

  # InitializeSdk() loads these at runtime, and RED s2(c) requires they sit in a
  # private, non-shared folder used only by this program.
  for dylib in "$R3D_SDK/Redistributable/mac/"*.dylib; do
    [ -f "$dylib" ] && cp -f "$dylib" "$BIN/"
  done
  built_any=1
else
  echo "skipping r3dtrim:"
  [ -f "$R3D_SRC" ] || echo "  no private/native/r3dtrim.cpp (RED-encumbered, not in the public repo)"
  if [ -z "$R3D_SDK" ]; then
    echo "  no RED SDK found - unpack it anywhere sensible (~/Downloads is fine)"
    echo "  or point R3D_SDK at it"
  elif [ ! -f "$LIB" ]; then
    echo "  no RED SDK at $R3D_SDK - set R3D_SDK"
  fi
fi

# ------------------------------------------------------------ Blackmagic RAW
BRAW_SRC="$ROOT/native/brawtrim.cpp"
BRAW_DISPATCH="$BRAW_SDK/Include/BlackmagicRawAPIDispatch.cpp"

if [ -f "$BRAW_SRC" ] && [ -f "$BRAW_DISPATCH" ]; then
  echo "building brawtrim for: -arch arm64 -arch x86_64"
  # The factory entry point is NOT exported by the framework - it comes from
  # this dispatch source, which has to be compiled in. That is what the SDK's
  # own samples do, and missing it is the one link error you will hit.
  clang++ -std=c++11 -O2 -arch arm64 -arch x86_64 \
      -I"$BRAW_SDK/Include" \
      "$BRAW_SRC" "$BRAW_DISPATCH" \
      -framework CoreFoundation \
      -o "$BIN/brawtrim"

  rm -rf "$BIN/BlackmagicRawAPI.framework"
  cp -R "$BRAW_SDK/Libraries/BlackmagicRawAPI.framework" "$BIN/"
  built_any=1
else
  echo "skipping brawtrim:"
  [ -f "$BRAW_DISPATCH" ] || echo "  no Blackmagic RAW SDK at $BRAW_SDK - set BRAW_SDK"
fi

if [ "$built_any" = "0" ]; then
  echo
  echo "Nothing built. RAW formats will be copied whole, which is safe." >&2
  exit 0
fi

# Guard against the prohibited files ever ending up in bin/ - shipping the
# static library or headers would breach s2(vi).
for forbidden in "$BIN"/*.a "$BIN"/*.h; do
  if [ -e "$forbidden" ]; then
    echo "LICENCE BREACH RISK: $forbidden must not be distributed - removing" >&2
    rm -f "$forbidden"
  fi
done

echo
for h in r3dtrim brawtrim; do
  [ -x "$BIN/$h" ] && echo "built: $BIN/$h  ($(lipo -archs "$BIN/$h"))"
done
