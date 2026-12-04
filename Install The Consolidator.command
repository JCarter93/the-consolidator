#!/bin/bash
#
# Double-clickable installer for people who should not have to open Terminal.
#
# macOS runs a .command file in Terminal when you double-click it, so this is
# the whole install: copy the panel into place, let Premiere load it, fetch
# ffmpeg if it is missing, and say plainly whether it worked.
#
# Everything it does is reversible - see "Uninstall The Consolidator.command".

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUNDLE_ID="theconsolidator"
DEST_DIR="$HOME/Library/Application Support/Adobe/CEP/extensions"
DEST="$DEST_DIR/$BUNDLE_ID"

say()  { printf '%s\n' "$*"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
bad()  { printf '  \033[31m✗\033[0m %s\n' "$*"; }

finish() {
    say ""
    say "────────────────────────────────────────────────────────"
    say "$1"
    say "────────────────────────────────────────────────────────"
    say ""
    say "You can close this window."
    # Keep the window open if it was double-clicked, so errors stay readable.
    [ -t 0 ] && { say ""; read -r -p "Press Return to close… " _ || true; }
    exit "${2:-0}"
}

clear 2>/dev/null || true
say ""
say "  The Consolidator — installer"
say "  ═════════════════════════════"
say ""

# ── 1. Sanity ───────────────────────────────────────────────────────────────
if [ ! -f "$SRC/CSXS/manifest.xml" ]; then
    bad "This script is not sitting next to the panel files."
    say ""
    say "  Keep the whole Consolidator folder together and run the"
    say "  installer from inside it."
    finish "Nothing was installed." 1
fi
ok "Found the panel files"

if ! ls -d /Applications/Adobe\ Premiere\ Pro* >/dev/null 2>&1; then
    warn "No Adobe Premiere Pro found in /Applications"
    say "    Installing anyway — it will work once Premiere is installed."
else
    for p in /Applications/Adobe\ Premiere\ Pro*; do
        ok "Found $(basename "$p")"
    done
fi

# ── 2. Allow Premiere to load the panel ─────────────────────────────────────
# The panel is not signed by Adobe, so Premiere needs this switch. It is a
# per-user preference and affects nothing else.
for v in 10 11 12 13; do
    defaults write "com.adobe.CSXS.$v" PlayerDebugMode 1 2>/dev/null
done
killall cfprefsd >/dev/null 2>&1
ok "Allowed Premiere to load the panel"

# ── 3. Copy it into place ───────────────────────────────────────────────────
mkdir -p "$DEST_DIR"
if [ -e "$DEST" ] || [ -L "$DEST" ]; then
    warn "An older copy was already installed — replacing it"
    rm -rf "$DEST"
fi

# Copies installed under an earlier bundle ID sit in another folder. Left in
# place, Premiere would list two Consolidators, so find them by their manifest.
for m in "$DEST_DIR"/*/CSXS/manifest.xml; do
    d="${m%/CSXS/manifest.xml}"
    [ "$d" != "$DEST" ] || continue
    if grep -q 'ExtensionBundleName="The Consolidator"' "$m" 2>/dev/null; then
        warn "Removing a copy installed under the panel's old name"
        rm -rf "$d"
    fi
done

if ! cp -R "$SRC" "$DEST" 2>/dev/null; then
    bad "Could not copy the panel into place."
    say "    Tried: $DEST"
    finish "Install failed." 1
fi
# The installer itself does not need to live inside the installed copy.
rm -f "$DEST/Install The Consolidator.command" \
      "$DEST/Uninstall The Consolidator.command" 2>/dev/null
ok "Installed to your Adobe extensions folder"

# Anything downloaded from a server is quarantined by macOS, which stops the
# bundled tools running with an unhelpful error.
if xattr -dr com.apple.quarantine "$DEST" 2>/dev/null; then
    ok "Cleared the macOS download flag"
fi

# ── 3b. Restore the executable bit ──────────────────────────────────────────
# Copying through a USB stick, an SMB share, or a zip tool that does not keep
# POSIX modes silently drops the executable bit. That is what makes this very
# script refuse to run ("you do not have appropriate access privileges"), and
# the same transfer strips the bundled tools too - so fix them here rather
# than leaving Trim to fail later with a confusing error.
#
# Mach-O is the test rather than a hard-coded list, so tools added later are
# covered without anyone remembering to update this.
#
# Must run BEFORE the ffmpeg check below, which tests -x and would otherwise
# decide a perfectly good ffmpeg is missing and fetch it again.
restored=0
while IFS= read -r f; do
    [ -n "$f" ] || continue
    [ -x "$f" ] && continue
    if file -b "$f" 2>/dev/null | grep -q 'Mach-O'; then
        chmod +x "$f" 2>/dev/null && restored=$((restored + 1))
    fi
done <<EOF
$(find "$DEST/bin" -type f 2>/dev/null)
EOF
for f in "$DEST"/scripts/*.sh; do
    [ -f "$f" ] || continue
    [ -x "$f" ] && continue
    chmod +x "$f" 2>/dev/null && restored=$((restored + 1))
done
if [ "$restored" -gt 0 ]; then
    ok "Restored the executable bit on $restored file(s) the copy had stripped"
fi

# ── 4. ffmpeg ───────────────────────────────────────────────────────────────
if [ -x "$DEST/bin/ffmpeg" ] && [ -x "$DEST/bin/ffprobe" ]; then
    ok "Video tools already included"
elif [ -x "$DEST/scripts/fetch-ffmpeg.sh" ]; then
    say "  … downloading video tools (about 130 MB, one time)"
    if (cd "$DEST" && ./scripts/fetch-ffmpeg.sh >/dev/null 2>&1); then
        ok "Downloaded the video tools"
    else
        warn "Could not download the video tools"
        say "    Everything works except Trim. Check your internet"
        say "    connection and run the installer again."
    fi
fi

# ── 5. Build the RAW helpers, if the SDKs are here ──────────────────────────
# Blackmagic RAW is a free download that plenty of edit machines already have,
# and brawtrim.cpp is ours, so BRAW trimming can just work rather than being a
# separate step somebody has to be told about. Only build what is missing, and
# treat every failure as "carry on without it" - RAW trimming is optional and
# nothing here is worth failing an install over.
if [ ! -x "$DEST/bin/brawtrim" ] || [ ! -x "$DEST/bin/r3dtrim" ]; then
    BRAW_SDK_DIR="${BRAW_SDK:-/Applications/Blackmagic RAW/Blackmagic RAW SDK/Mac}"

    # build-native.sh does the RED SDK hunt; just ask whether it found one.
    R3D_SDK_DIR=""
    for c in "$HOME"/Downloads/R3DSDK* "$HOME"/R3DSDK* "$HOME"/Documents/R3DSDK* \
             /Applications/R3DSDK* /opt/R3DSDK* /Library/R3DSDK*; do
        [ -f "$c/Lib/mac64/libR3DSDK-libcpp.a" ] && { R3D_SDK_DIR="$c"; break; }
    done

    have_sdk=0
    [ -d "$BRAW_SDK_DIR" ] && have_sdk=1
    [ -n "$R3D_SDK_DIR" ] && [ -f "$DEST/private/native/r3dtrim.cpp" ] && have_sdk=1

    if [ "$have_sdk" -eq 1 ] && [ -x "$DEST/scripts/build-native.sh" ]; then
        if ! command -v clang++ >/dev/null 2>&1; then
            warn "Found a RAW SDK but no compiler, so RAW trimming is off"
            say  "    Run this, then run the installer again:"
            say  "      xcode-select --install"
        else
            say "  … building RAW support from the SDKs on this machine"
            if (cd "$DEST" && ./scripts/build-native.sh >/tmp/consolidator-build.log 2>&1); then
                ok "Built RAW support"
            else
                warn "Could not build RAW support — everything else still works"
                say  "    Details: /tmp/consolidator-build.log"
            fi
        fi
    fi
fi

# ── 6. Report what RAW support ended up available ───────────────────────────
if [ -x "$DEST/bin/r3dtrim" ] || [ -x "$DEST/bin/brawtrim" ]; then
    have=""
    [ -x "$DEST/bin/r3dtrim" ]  && have="RED"
    [ -x "$DEST/bin/brawtrim" ] && have="${have:+$have and }Blackmagic"
    ok "RAW trimming available for $have"
else
    say "  · RAW trimming (RED / Blackmagic) not available — optional"
    say "    For BRAW: install Blackmagic RAW (free) and run this installer"
    say "    again — it will build the support itself."
fi

# ── 7. Done ─────────────────────────────────────────────────────────────────
say ""
say "  ─────────────────────────────────────────────────────"
say "  Installed. Two more steps:"
say ""
say "    1. Quit Premiere Pro completely, then open it again"
say "    2. In Premiere:  Window ▸ Extensions ▸ The Consolidator"
say ""
say "  ─────────────────────────────────────────────────────"
finish "Done." 0
