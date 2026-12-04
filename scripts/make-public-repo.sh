#!/bin/bash
#
# Create a fresh git repo containing only what may be published.
#
# WHY NOT JUST PUSH THIS REPO
# private/native/r3dtrim.cpp is committed in this repo's history. Deleting it
# from the tip does not remove it - `git log -p` recovers it, and so does any
# fork or clone. The R3D SDK licence §3.2(b) forbids disclosing header
# information and §4 covers confidentiality, so publishing that history would
# breach both.
#
# History here is internal working history and worth nothing to anyone outside,
# so the public repo starts clean rather than being rewritten. This repo stays
# private and keeps the full record.
#
#   ./scripts/make-public-repo.sh [targetDir]
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NAME="The Consolidator"
TARGET="${1:-$ROOT/dist/public-repo}"
ZIP="$ROOT/dist/$NAME (open source).zip"

say()  { printf '%s\n' "$*"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; }
bad()  { printf '  \033[31m✗\033[0m %s\n' "$*"; }

say ""
say "  Public repo for $NAME"
say "  ═════════════════════════════"
say ""

# Always build from the audited artifact, never from the working tree.
"$ROOT/scripts/make-dist.sh" --public >/dev/null
ok "Built the public zip"

rm -rf "$TARGET"
mkdir -p "$TARGET"
ditto -x -k "$ZIP" "$TARGET/.unpack"
mv "$TARGET/.unpack/$NAME"/* "$TARGET"/ 2>/dev/null || true
mv "$TARGET/.unpack/$NAME"/.[!.]* "$TARGET"/ 2>/dev/null || true
rm -rf "$TARGET/.unpack"
ok "Unpacked it"

# .gitignore.public carries the extra rule that keeps private/ out.
if [ -f "$TARGET/.gitignore.public" ]; then
    cat "$TARGET/.gitignore.public" >> "$TARGET/.gitignore"
    rm -f "$TARGET/.gitignore.public"
    ok "Merged .gitignore.public into .gitignore"
fi

# Last line of defence, checked in the tree that is about to become commit one.
leak=0
while IFS= read -r f; do
    [ -n "$f" ] || continue
    bad "MUST NOT PUBLISH: ${f#$TARGET/}"
    leak=$((leak + 1))
done <<EOF
$(find "$TARGET" \( -name 'r3dtrim*' -o -name 'RED*.dylib' -o -name 'ffmpeg' \
     -o -name 'ffprobe' -o -name 'brawtrim' -o -name 'R3DSDK*' \
     -o -name 'BlackmagicRawAPI.framework' \) 2>/dev/null)
EOF
if [ "$leak" -gt 0 ]; then
    say ""; say "  Nothing was committed."; say ""
    exit 1
fi
ok "Verified: nothing on the never-publish list"

git -C "$TARGET" init -q
git -C "$TARGET" add -A
git -C "$TARGET" -c user.name="JCarter93" -c user.email="88195486+JCarter93@users.noreply.github.com" \
    commit -q -m "The Consolidator — Premiere project consolidation panel

Contains no vendor SDK code. R3D and BRAW trimming are an optional add-on
distributed separately; see PUBLISHING.md.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
ok "Committed as a fresh history ($(git -C "$TARGET" rev-list --count HEAD) commit)"

say ""
say "  ─────────────────────────────────────────────────────"
say "  $TARGET"
say ""
say "  Check it, then publish:"
say ""
say "    cd \"$TARGET\""
say "    gh repo create the-consolidator --public --source=. --push"
say "  ─────────────────────────────────────────────────────"
say ""
