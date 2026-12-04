# The Consolidator

A Premiere Pro panel that consolidates a project for archive/handoff: copies only
the media actually used, reorganises it, and relinks a **copy** of the project to
the new paths.

MIT licence, see `LICENSE`. The optional RAW helpers are distributed separately — see `PUBLISHING.md`.

## Testing and status — please read

This was built for one post-production team's workflow and has been tested on
that team's real projects and footage and on purpose-built test projects — not
across the full range of machines, Premiere versions, cameras and project
layouts it could meet. Treat it as working software that will still need
tweaks, which is part of it being open source: if it misbehaves on your setup,
that is useful information. It never rewrites your original project (it saves a
copy into the output folder and relinks that), but check the consolidated
project opens and plays before deleting anything it was made from.

**Exercised so far:**

- **macOS, Premiere 26.3.2 with Media Encoder 2026** (where it was built),
  driven live through the CEP debugger.
- **Analysis on real projects**: a feature-length job (1,721 items, 72
  sequences, 4 multicam clips, about 3 minutes), with the multicam angles
  followed through to their media; and a 13-sequence showreel, where the
  panel's count of media files, nests and volumes matched a count made
  independently, including files reachable only through nested sequences.
- **The full run** (copy, save as a copy, relink) on purpose-built test
  projects: image sequences, multi-part items moved to sub-bins, unused items
  removed, and all four proxy modes, with the original project left untouched.
- **Transcode** through Media Encoder with ProRes presets, with and without
  handles: the new files relinked, the start timecode carried through, and the
  clip showing the right frames afterwards.
- **Lossless trim** with the bundled ffmpeg: ProRes and long-GOP H.264 cut and
  relinked frame-accurately, the frames bit-identical to the source; an 11 GB
  XAVC-I MXF with eight audio tracks from a real job; and, with the optional
  helpers, real 8K RED and 6K BRAW footage.
- **After Effects comps** brought in through Dynamic Link: their footage found
  by reading the .aep directly (195 references in a real project).
- **227 automated tests** on the planning logic (`scripts/run-tests.sh`), plus
  `scripts/smoke-analysis.py`, which runs Analysis in every mode on the open
  panel and checks that nothing was written.

**Not yet exercised:** merged clips (no project to hand had one; they should be
listed under *Not followed* rather than dropped); Premiere versions other than
26.3 (25.6 uses the same CEP runtime, but no run on it is recorded); Intel Macs
(the installer fetches an Intel ffmpeg, but it has only run on Apple silicon);
Windows (the installers and helpers are Mac-only); a full copy-and-relink of a
large real project (the large projects above were analysed, and the full run
was checked on test projects); RAW formats other than R3D and BRAW, which are
copied whole rather than trimmed.

**Limits by design:** HEVC presets are refused: Media Encoder accepts an HEVC
job from a script and then silently produces nothing, so export HEVC by hand.
Premiere cannot relink a Dynamic Link comp by script, so the consolidated
project still points at the original .aep until it is relinked by hand (the
panel says so and names both paths); the .aep's own footage paths are not
rewritten either, and footage in a Windows-authored .aep cannot be collected
from a Mac. Trimming drops ANC data tracks (`smpte_436m_anc`), which would
otherwise break the timecode. R3D and BRAW trimming need the separately
distributed helpers (see `PUBLISHING.md`); without them RAW is copied whole.
More detail on all of this is in `docs/BUILD-NOTES.md`.

**Reporting a problem:** open an issue with your macOS version and Mac, the
Premiere version (from About Premiere Pro), what you expected and what happened,
the line at the bottom of the panel (ffmpeg version and RAW trim state), and the
`_consolidation-report-<date>.json` the run left in the output folder. The
report contains your project's file paths and names, so edit out anything you
would rather not post. Pull requests are welcome; please run
`scripts/run-tests.sh` first, and `scripts/check-host.py` after editing
`jsx/host.jsx`.

## Installing it (for everyone else)

If you just want to use the panel, don't read this file — read **[INSTALL.md](INSTALL.md)**
(or the PDF next to it) and double-click `Install The Consolidator.command`.

To regenerate the PDF after editing the guide:

```bash
python3 scripts/md-to-pdf.py INSTALL.md "The Consolidator — install and use" "The Consolidator - Install Guide.pdf"
```

The rest of this is for whoever is working on it.

## Install (development)

```bash
./scripts/install-dev.sh
```

Does three things:

1. fetches a **static, checksum-pinned ffmpeg + ffprobe** into `bin/`
   (`--no-ffmpeg` to skip; `scripts/fetch-ffmpeg.sh --force` to re-fetch);
2. **symlinks** this folder into `~/Library/Application Support/Adobe/CEP/extensions`,
   so edits here are live;
3. enables `PlayerDebugMode` for CSXS 10–13.

Note the difference from the end-user installer, which **copies** instead. If you
run `Install The Consolidator.command` on a dev machine it will replace your
symlink with a copy and your edits will stop taking effect — re-run
`install-dev.sh` to get the symlink back.

Then restart Premiere and open **Window → Extensions → The Consolidator**.

The bundled ffmpeg is what makes installing on another machine a straight copy —
no homebrew, no PATH setup, and every machine on the identical pinned build. It
picks `arm64` or `amd64` automatically.

Because it's a symlink, edits here are live — reopen the panel to pick them up.
No build step: there is no Node/npm on this machine and the panel doesn't need
one. CEP embeds its own Node runtime, which is what the file operations use.

`./scripts/uninstall-dev.sh` removes the link.

## Running the tests

No Node, so the pure logic is tested on JavaScriptCore:

```bash
./scripts/run-tests.sh
```

227 tests: `tests/plan-test.js` covers image-sequence expansion, filename collisions, all three
filename modes, all three data structure modes, multi-part classification,
per-file deduplication, the .aep RIFX parser, all four proxy modes, and the
filters, with `fs` and `path` stubbed by an in-memory disk so the real planner
code runs unmodified; `tests/scope-test.js` checks that every helper in
`js/app.js` sits where its callers can reach it.

**After editing `jsx/host.jsx`, run the static check and reload the host:**

```bash
python3 scripts/check-host.py
```

`jsc` only catches syntax errors, so a function deleted in a refactor parses fine
and fails at runtime. This catches that.

Then click **"Reload host script"** in the panel.

### Smoke test the UI paths

The unit tests cover the planning logic but cannot reach `renderReport()` or
`onProcess()`. With the panel open on a **small** project:

```bash
python3 scripts/smoke-analysis.py
```

It runs Analysis in every process mode and checks nothing was written. This
exists because a bug shipped there once: confirm-dialog text was pasted into
`renderReport` by a find-and-replace whose anchor matched three places, so every
Analysis in trim or transcode mode failed with "msg is not defined".
Reloading the panel page does *not* reload the ExtendScript — Premiere evaluates
it once at extension load, so edits are otherwise silently ignored.

## Layout

```
CSXS/manifest.xml     panel registration; declares --enable-nodejs
native/               publishable helper sources + the RAW helper contract
private/              NOT publishable - see PUBLISHING.md
index.html            panel markup
css/style.css         Premiere-dark styling
js/premiereApi.js     THE SEAM - only module that talks to Premiere
js/fsutil.js          filesystem: sizes, image sequences, copying
js/aeDeps.js          reads .aep RIFX to find After Effects footage
js/transcode.js       Media Encoder preset discovery and output watching
js/trimEngine.js      lossless ffmpeg stream-copy trim, codec-aware
js/ffmpeg.js          locates the bundled static ffmpeg/ffprobe
js/planner.js         pure: analysis + options -> concrete plan
js/app.js             UI wiring and the two queue actions
jsx/host.jsx          ExtendScript: project walk, dependency graph, relink
tests/plan-test.js    unit tests for the pure logic
```

The spec asks for the Premiere API to sit behind one service module so the port
to UXP is a single-file rewrite. That's `js/premiereApi.js` plus `jsx/host.jsx`;
nothing else references `CSInterface`, `evalScript`, or any Premiere object.

## What Process actually does, in order

1. Walk the dependency graph from the chosen sequences.
2. Build the plan (identical code path to Analysis).
3. Copy the media.
4. **`saveAs` the project into the output folder** — so your original `.prproj`
   on disk is never rewritten.
5. Relink the copy to the new paths.
6. Save, and write `_consolidation-report-<timestamp>.json`.

If step 3 fails, the project has not been touched at all.
