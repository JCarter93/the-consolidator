#!/bin/bash
#
# Removes the panel. Your projects and media are never touched - this only
# deletes the panel itself.

DEST="$HOME/Library/Application Support/Adobe/CEP/extensions/theconsolidator"

say()  { printf '%s\n' "$*"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; }

clear 2>/dev/null || true
say ""
say "  The Consolidator — uninstaller"
say "  ═══════════════════════════════"
say ""

# Copies installed under an earlier bundle ID sit in another folder: find them
# by their manifest.
OLD=()
for m in "$(dirname "$DEST")"/*/CSXS/manifest.xml; do
    d="${m%/CSXS/manifest.xml}"
    [ "$d" != "$DEST" ] && grep -q 'ExtensionBundleName="The Consolidator"' "$m" 2>/dev/null && OLD+=("$d")
done

removed=0
for d in "$DEST" "${OLD[@]}"; do
    if [ -e "$d" ] || [ -L "$d" ]; then
        rm -rf "$d"
        removed=1
    fi
done
if [ "$removed" = 1 ]; then
    ok "Removed the panel"
else
    say "  · It was not installed — nothing to do"
fi

say ""
say "  Your projects, media and archives are untouched."
say "  Quit and reopen Premiere to finish."
say ""
[ -t 0 ] && read -r -p "Press Return to close… " _ || true
