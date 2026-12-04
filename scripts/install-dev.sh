#!/bin/bash
# Dev install: symlink this working copy into the per-user CEP extensions folder
# and enable unsigned-panel loading. No sudo, no packaging, edits are live -
# just reopen the panel (or restart Premiere) to pick up changes.
#
# For the team install, use build-zxp.sh instead (spec section 6).
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUNDLE_ID="theconsolidator"
DEST_DIR="$HOME/Library/Application Support/Adobe/CEP/extensions"
DEST="$DEST_DIR/$BUNDLE_ID"

# Premiere 2025 (25.6.6) and 2026 (26.3.2) both run CEP 12 -> CSXS.12.
# The neighbours are set too so this keeps working across an Adobe update.
for v in 10 11 12 13; do
  defaults write "com.adobe.CSXS.$v" PlayerDebugMode 1
done
killall cfprefsd >/dev/null 2>&1 || true

# Bundle the static ffmpeg unless told not to. Keeping it inside the extension
# is what makes installs on other machines a straight copy - no homebrew, no
# PATH setup, and every machine on the same pinned build.
if [ "${1:-}" = "--no-ffmpeg" ]; then
  echo "Skipping ffmpeg fetch (--no-ffmpeg)."
elif [ -x "$SRC/bin/ffmpeg" ] && [ -x "$SRC/bin/ffprobe" ]; then
  echo "ffmpeg already bundled: $("$SRC/bin/ffmpeg" -hide_banner -version | head -1 | cut -d' ' -f1-3)"
else
  "$SRC/scripts/fetch-ffmpeg.sh"
fi
echo

mkdir -p "$DEST_DIR"
rm -rf "$DEST"
ln -s "$SRC" "$DEST"

echo "Linked:  $DEST"
echo "      -> $SRC"
echo
echo "PlayerDebugMode enabled for CSXS 10-13."
echo "Restart Premiere Pro, then: Window > Extensions > The Consolidator"
