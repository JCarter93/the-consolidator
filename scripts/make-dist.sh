#!/bin/bash
#
# Build a zip of the panel to hand to another machine.
#
# WHY THIS EXISTS
# Finder's "Compress", most GUI zip tools, USB sticks formatted exFAT and SMB
# shares all drop the POSIX executable bit. The panel then arrives on the other
# machine unable to run its own installer -
#
#     "Install The Consolidator.command" could not be executed because you do
#      not have appropriate access privileges
#
# - and, less obviously, with ffmpeg, ffprobe and the RAW helpers stripped too.
# ditto keeps modes and extended attributes, so a zip built here arrives intact.
# (The installer repairs the bits anyway, but it has to be able to run first.)
#
#     ./scripts/make-dist.sh
#
# The other machine unpacks it by double-clicking, then runs the installer.

set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="$SRC/dist"

# --public builds what can go on GitHub: no vendor binaries, no RED-encumbered
# source. See PUBLISHING.md - bin/ is entirely build output and vendor code
# (RED dylibs, the Blackmagic framework, GPLv3 ffmpeg), and private/ holds
# r3dtrim.cpp, which the R3D licence forbids publishing.
PUBLIC=0
case "${1:-}" in
    --public) PUBLIC=1 ;;
    "")       ;;
    *)        echo "usage: $(basename "$0") [--public]" >&2; exit 1 ;;
esac

if [ "$PUBLIC" -eq 1 ]; then
    NAME="The Consolidator"
    ZIP_BASE="The Consolidator (open source)"
else
    NAME="The Consolidator"
    ZIP_BASE="The Consolidator"
fi
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

say()  { printf '%s\n' "$*"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; }
bad()  { printf '  \033[31m✗\033[0m %s\n' "$*"; }

say ""
if [ "$PUBLIC" -eq 1 ]; then
    say "  Packaging $NAME — PUBLIC build"
else
    say "  Packaging $NAME — internal build"
fi
say "  ═════════════════════════════"
say ""

# ── Refuse to ship something already broken ─────────────────────────────────
# If the working copy has lost its own execute bits there is no point wrapping
# them up carefully - say so rather than shipping a dud.
missing=0
if [ "$PUBLIC" -eq 1 ]; then
    # A public build ships no binaries at all, so there is nothing to check.
    :
else
while IFS= read -r f; do
    [ -n "$f" ] || continue
    if file -b "$f" 2>/dev/null | grep -q 'Mach-O' && [ ! -x "$f" ]; then
        bad "not executable: ${f#$SRC/}"
        missing=$((missing + 1))
    fi
done <<EOF
$(find "$SRC/bin" -type f 2>/dev/null)
EOF
fi
for f in "$SRC"/*.command "$SRC"/scripts/*.sh; do
    [ -f "$f" ] || continue
    [ -x "$f" ] || { bad "not executable: ${f#$SRC/}"; missing=$((missing + 1)); }
done
if [ "$missing" -gt 0 ]; then
    say ""
    say "  $missing file(s) have lost the executable bit in the working copy."
    say "  Fix them first:  chmod +x <file>"
    say ""
    exit 1
fi
ok "Executable bits are intact"

# ── Stage a clean copy ──────────────────────────────────────────────────────
mkdir -p "$STAGE/$NAME"
EXCLUDES=(
    --exclude='./.git'
    --exclude='./dist'
    --exclude='./node_modules'
    --exclude='.DS_Store'
    --exclude='./.debug'
    --exclude='__pycache__'
    --exclude='*.pyc'
)
if [ "$PUBLIC" -eq 1 ]; then
    EXCLUDES+=( --exclude='./bin' --exclude='./private' )
fi
(cd "$SRC" && tar -cf - "${EXCLUDES[@]}" . ) | (cd "$STAGE/$NAME" && tar -xf -)
ok "Staged a clean copy"

if [ "$PUBLIC" -eq 1 ]; then
    # Belt and braces: prove the things that must never be published are gone,
    # rather than trusting the exclude list to have been right.
    leaked=0
    while IFS= read -r f; do
        [ -n "$f" ] || continue
        bad "MUST NOT PUBLISH: ${f#$STAGE/$NAME/}"
        leaked=$((leaked + 1))
    done <<EOF
$(find "$STAGE/$NAME" \( \
      -name 'r3dtrim' -o -name 'brawtrim' -o -name 'RED*.dylib' \
      -o -name 'ffmpeg' -o -name 'ffprobe' \
      -o -name '*.epr' -o -name 'r3dtrim.cpp' \
      -o -name 'BlackmagicRawAPI.framework' -o -name 'R3DSDK*' \) 2>/dev/null)
EOF
    if [ "$leaked" -gt 0 ]; then
        say ""
        say "  $leaked item(s) that PUBLISHING.md forbids publishing are still staged."
        say "  Nothing was written."
        exit 1
    fi
    ok "Verified: no vendor binaries, no RED-encumbered source"
    ok "ffmpeg is fetched per machine by the installer (GPLv3 — not bundled)"
else
    if [ -d "$STAGE/$NAME/private" ]; then
        ok "Includes private/ — internal build, do NOT publish this zip"
    fi
fi

# ── Pack, preserving modes ──────────────────────────────────────────────────
mkdir -p "$OUT_DIR"
ZIP="$OUT_DIR/$ZIP_BASE.zip"
rm -f "$ZIP"
ditto -c -k --sequesterRsrc --keepParent "$STAGE/$NAME" "$ZIP"
ok "Wrote $(basename "$ZIP")  ($(du -h "$ZIP" | cut -f1 | tr -d ' '))"

# ── Prove the round-trip keeps the bits ─────────────────────────────────────
CHECK="$STAGE/check"
mkdir -p "$CHECK"
ditto -x -k "$ZIP" "$CHECK"
inst="$CHECK/$NAME/Install $NAME.command"
if [ "$PUBLIC" -eq 1 ]; then
    probe="$CHECK/$NAME/scripts/fetch-ffmpeg.sh"
else
    probe="$CHECK/$NAME/bin/ffmpeg"
fi
if [ -x "$probe" ] && [ -x "$inst" ]; then
    ok "Verified: unpacks with the executable bit intact"
else
    bad "The zip does NOT round-trip cleanly - do not ship it"
    exit 1
fi

say ""
say "  ─────────────────────────────────────────────────────"
say "  $ZIP"
say ""
say "  On the other machine: double-click to unpack, then run"
say "  \"Install $NAME.command\" from inside the folder."
say "  ─────────────────────────────────────────────────────"
say ""
