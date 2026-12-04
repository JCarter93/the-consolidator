#!/bin/bash
#
# Package the RAW helpers for distribution, separately from the open-source panel.
#
# WHY SEPARATELY
# The R3D SDK licence permits distributing compiled Developer Programs to end
# users (§2), but only under an EULA that PROHIBITS redistribution (§1.4(b)).
# No open-source licence can satisfy that, so the helper cannot live in a public
# repo. It can be a separate download, which is what this builds.
#
# The panel itself contains no RED or Blackmagic code and stays fully open
# source; it simply detects bin/r3dtrim and bin/brawtrim and enables those
# formats when present.
#
#   ./scripts/package-raw-helpers.sh [--draft] [outputDir]
#
# --draft builds the same package with the UNAPPROVED template EULA, stamped as
# a draft and named so it cannot be mistaken for the real thing. It is for
# testing the install on your own machines. The guard below still stands for
# anything that leaves the building.
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN="$ROOT/bin"

DRAFT=0
if [ "${1:-}" = "--draft" ]; then DRAFT=1; shift; fi

OUT="${1:-$ROOT/dist}"
if [ "$DRAFT" -eq 1 ]; then
  BASENAME="the-consolidator-raw-helpers-DRAFT-DO-NOT-DISTRIBUTE"
else
  BASENAME="the-consolidator-raw-helpers"
fi
STAGE="$OUT/$BASENAME"

command -v ditto >/dev/null || { echo "needs macOS (ditto)" >&2; exit 1; }

if [ ! -x "$BIN/r3dtrim" ] && [ ! -x "$BIN/brawtrim" ]; then
  echo "No helpers built. Run scripts/build-native.sh first." >&2
  exit 1
fi

rm -rf "$STAGE"
mkdir -p "$STAGE/bin"

echo "staging helpers"
[ -x "$BIN/r3dtrim" ]  && cp "$BIN/r3dtrim"  "$STAGE/bin/"
[ -x "$BIN/brawtrim" ] && cp "$BIN/brawtrim" "$STAGE/bin/"

# RED §2(c): the redistributable dylibs may ship, but only into a private,
# non-shared folder used solely by this program. bin/ is exactly that.
for dylib in "$BIN"/RED*.dylib; do
  [ -f "$dylib" ] && cp "$dylib" "$STAGE/bin/"
done
[ -d "$BIN/BlackmagicRawAPI.framework" ] && \
  ditto "$BIN/BlackmagicRawAPI.framework" "$STAGE/bin/BlackmagicRawAPI.framework"

# §2(c)(i) requires an EULA to accompany this. Refuse to package without one,
# rather than quietly shipping something non-compliant.
if [ -f "$ROOT/dist/EULA.md" ]; then
  cp "$ROOT/dist/EULA.md" "$STAGE/LICENSE.md"
elif [ "$DRAFT" -eq 1 ]; then
  {
    echo "# DRAFT — NOT APPROVED — DO NOT DISTRIBUTE"
    echo
    echo "This package was built with \`--draft\`. The text below is the"
    echo "UNREVIEWED template from dist/EULA-TEMPLATE.md, included only so the"
    echo "add-on can be installed and tested internally."
    echo
    echo "The R3D SDK licence §2(c)(i) requires distribution under an EULA"
    echo "meeting §1.4. Until a lawyer has approved one and it is saved as"
    echo "dist/EULA.md, this package must not go to anyone outside the company."
    echo
    echo "---"
    echo
    cat "$ROOT/dist/EULA-TEMPLATE.md"
  } > "$STAGE/LICENSE.md"
else
  echo >&2
  echo "REFUSING TO PACKAGE: dist/EULA.md not found." >&2
  echo "The R3D SDK licence §2(c)(i) requires distribution under an EULA meeting" >&2
  echo "§1.4. Take dist/EULA-TEMPLATE.md to a lawyer, then save the approved" >&2
  echo "version as dist/EULA.md and run this again." >&2
  rm -rf "$STAGE"
  exit 1
fi

cat > "$STAGE/INSTALL.md" <<'ENDMD'
# The Consolidator — RAW Helpers

Optional add-on. It lets the consolidator trim **R3D** and **BRAW** losslessly
instead of copying whole clips. Without it everything still works; RAW media is
simply copied in full.

## Install

Copy the contents of `bin/` into the consolidator's own `bin/` folder:

    ~/Library/Application Support/Adobe/CEP/extensions/theconsolidator/bin/

Then reopen the panel. The footer should read **RAW trim: R3D + BRAW**.

Keep the libraries in that folder. They must stay in a private location used
only by this program — that is a condition of the RED licence, and they can
clash with other applications if installed centrally.

## Licence

See `LICENSE.md`. In short: use it on your own machines, do not redistribute it.
The consolidator panel itself is open source and separate.

## Checking it works

    ./bin/r3dtrim  info /path/to/clip.R3D
    ./bin/brawtrim info /path/to/clip.braw

Each prints one line of JSON. Anything else means the libraries are not
alongside the binary.
ENDMD

# Never ship these - §2(vi).
find "$STAGE" \( -name "*.a" -o -name "*.h" -o -name "*.cpp" \) -delete 2>/dev/null || true

ARCHIVE="$OUT/$BASENAME.zip"
rm -f "$ARCHIVE"
(cd "$OUT" && ditto -c -k --sequesterRsrc --keepParent \
    "$BASENAME" "$(basename "$ARCHIVE")")

echo
if [ "$DRAFT" -eq 1 ]; then
  echo "  *** DRAFT BUILD - unapproved EULA - internal testing only ***"
  echo
fi
echo "packaged: $ARCHIVE  ($(du -h "$ARCHIVE" | cut -f1))"
echo "contents:"
find "$STAGE" -type f -not -path "*/BlackmagicRawAPI.framework/*" | sed "s|$STAGE|  .|"
[ -d "$STAGE/bin/BlackmagicRawAPI.framework" ] && echo "  ./bin/BlackmagicRawAPI.framework/ (framework bundle)"
echo
shasum -a 256 "$ARCHIVE" | sed 's/^/  sha256: /'
