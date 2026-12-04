# Build notes

Answers to the spec's open questions (§7), plus the traps found while building.

## Environment findings

| | |
|---|---|
| Premiere versions installed | **25.6.6** and **26.3.2** |
| CEP runtime | **12.0.1.2 on both** — one panel covers both, debug key is `CSXS.12` |
| Node / npm / yarn | **not installed** — so no `bolt-cep`, no build step. CEP's embedded Node covers the file work |
| ffmpeg | **none on PATH**; only the build inside PluralEyes 4 — `n3.2`, from **2016** |
| PlumePack | installed at `com.autokroma.plumepackpanel` (v3.1.1), useful for UI comparison |

**Spec §7 q2 (Premiere versions in use) is answered: 25.6.6 and 26.3.2.**

The 2016 ffmpeg matters for Phase 5. `-c copy` with keyframe-aware seeking works
in n3.2, but a 2016 build predates a lot of camera-format support. Worth
installing a current static ffmpeg alongside it before Phase 5 rather than
discovering the gaps mid-trim.

## API facts verified against the docs (spec §7 q1)

Checked against the current `docsforadobe` scripting guide, not from memory.
The panel also ships a **Run API probe** button that reports which of these
methods actually exist on the running build — do that before trusting any of it
on a new Premiere version.

### The big one: `isSequence()` lies

> Returns true if the project item is a Sequence object, **or a multicam clip,
> or a merged clip**.

A dependency walker that does `if (item.isSequence()) recurse()` will treat
multicam and merged clips as timelines. `host.jsx` classifies with
`isMulticamClip()` and `isMergedClip()` **first**, and only then decides.

### `getMediaPath()` returns one frame for image sequences

> For image sequences, only the path to the first image in the sequence will be
> returned.

Copying that return value alone silently truncates a DPX/EXR/`.ari` sequence to
a single frame — a consolidation tool's worst failure mode, because it looks
like it worked. `fsutil.resolveMedia()` expands the numbered run on disk and the
planner copies and renumbers the whole thing into its own folder.

It also returns nothing meaningful for synthetic importers (bars and tone,
colour mattes, counting leader). Those are reported as skipped, not as errors.

### Smaller ones

- `getProxyPath()` returns the **number `0`** when there is no proxy, not `""`.
- `ProjectItem.type` is documented as the strings `"CLIP"/"BIN"/"ROOT"/"FILE"`
  but ships as a number. `itemTypeName()` normalises both and nothing branches
  on the raw value.
- `changeMediaPath()`'s docs show one parameter in the signature and two in the
  parameter table. We pass one and check the return code.
- `Sequence.projectItem` can be null — Premiere keeps internal sequences that
  are invisible to the user.
- Transitions live in `Track.transitions`, separately from `Track.clips`.
- `TrackItem.projectItem` is legitimately absent for titles, graphics and
  adjustment layers. Not an error.
- ExtendScript here is **ES3**: no `JSON`, no `Array.prototype.forEach/map/
  indexOf`, no `Object.keys`, no `let`/`const`. `host.jsx` is written to that
  and carries its own JSON serialiser.

### CEP, not documented anywhere obvious

`CSInterface` has **no folder-picker method** in CEP 12 —
`showOpenDialogEx` lives on `window.cep.fs`. Calling it on `CSInterface`
(as a lot of sample code implies) throws.

## Multicam clips - tested on a real project, and better than first documented

Tested against a real feature-length job: **1,721 items, 72
sequences, 4 multicam clips**.

### Classification is correct

All 72 sequences report `isSequence() === true`. `isMulticamClip()` cleanly
separates the 4 multicams from the 68 real sequences, which is exactly the trap
`classify()` was written for - a naive walker treats all 72 as nested timelines.

| kind | count |
|---|---|
| media | 1,369 |
| bin | 280 |
| sequence | 68 |
| multicam | 4 |

### Multicam components ARE collected - the earlier note was too pessimistic

An earlier version of these notes said Premiere exposes no way to enumerate a
multicam clip's source clips, and that the panel could only report them. **That
is wrong in practice.**

A multicam clip is backed by a real Sequence which Premiere *does* expose in
`app.project.sequences` with a matching `projectItem.nodeId`. `collect()` looks
it up and walks it like any other nested sequence, so the angles come through.

Proved by selecting **one master timeline only**
(`MAIN_EDIT`):

    sequences traversed:
      MAIN_EDIT                                    [via selected]
      ALLRUSHES_MultiCam_SYNCED - multichannel
                                                         [via MAIN_EDIT > ...]

    used media: 188
    of which reachable ONLY through the multicam: 171
    unresolved: 0

**171 of 188 files - 91% of that archive - arrive through the multicam.** A
walker that did not follow them would have collected 17 files and silently
dropped the entire shoot. This is the single strongest argument for the
dependency-walk design.

Nested multicam also resolves: a second interview's multicam is reached *from
another multicam* (`..._MultiCam_SYNCED - multichannel`).

The `unresolved` reporting path remains in place for the case where a multicam
cannot be resolved to a backing sequence - it simply did not trigger here.

### Merged clips: still untested, and why that is tolerable for now

No merged clips existed in either test project, so `isMergedClip()` has still not
met a real one.

Merged and multicam share the **same branch** in `collect()`. The only open
question is whether a merged clip's project item has a backing Sequence. Probably
not: a multicam genuinely *is* a sequence internally, while a merged clip is a
clip with linked A/V drawn from separate files. So the expected outcome is that
it lands in `unresolved` and is **reported** rather than silently dropped - the
safe failure mode, and one that is already exercised.

**The one dangerous interaction is guarded.** A merged clip's components are
separate project items. If the clip is used but its components are not referenced
anywhere else, they are flagged unused - and with *delete unused* on they would be
removed from the consolidated copy, breaking the clip. Both the confirmation
dialog and the report now refuse to be quiet about that combination and say to
turn deletion off for the run.

Test to run when a merged clip is available: confirm it classifies as `merged`,
and confirm it either resolves to a backing sequence or appears under
**Not followed**. Anything else - particularly it being classified as a plain
nested `sequence` - would be a bug.

## Performance, progress and cancellation

The feature-length job is far heavier than a showreel and it shows:

| project | items | sequences | analysis |
|---|---|---|---|
| a showreel | 111 | 13 | seconds |
| the feature-length job | 1,721 | 72 | **~3 minutes** |

The cost is ExtendScript collection access - every `clips[i]` is a bridge call.
Measured on this machine:

| call | cost |
|---|---|
| bare `evalScript('1+1')` | **1.0 ms** |
| `SC.getProjectInfo()` (reads 72 sequences) | **93 ms** |

So the CEP bridge is essentially free; the time is real work in the host. That
ruled out restructuring around round-trip count.

### Analysis runs as a resumable job

`analyze()` still exists for scripting and small projects, but the panel drives:

    beginAnalysis(ids) -> analysisStep() x N -> finishAnalysis()

Each step is **time-boxed to 400 ms**, not fixed to a batch size, so the panel
updates 2-3 times a second whether a project has 500 trivial sequences or three
enormous ones. A single sequence cannot be interrupted part-way; its name is on
screen while it runs.

**Verified identical to the one-shot path** on the 1,721-item project: same item
count, same used count (829), same 72 sequences, same zero unresolved.

**Overhead is 2.1%** (184.1 s chunked vs 180.3 s one-shot, chunked run first). An
earlier measurement suggested 38%, but that ran the chunked pass *second* - it
was run-order noise, not real. Worth remembering that single-sample timings on
this machine swing widely: the same one-shot analysis measured 110 s and 180 s in
two different sessions.

### An honest denominator

The sequence total is not known up front - the queue grows as nested sequences
are discovered. Progress is `walked / (walked + queued)`, which only ever moves
forward. Observed live: the maximum went 72 -> 73 mid-run as a nest was found.
Where no total exists yet the bar goes indeterminate rather than inventing a
percentage.

### Cancellation

Cancel stopped a three-minute walk in **1.0 second**, with nothing written.

- During analysis or media-checking: nothing has been written; clean stop.
- During the copy: it stops and then **deliberately does not save or relink the
  project**. The user is told the original is untouched and the output folder
  holds a partial copy. A half-archive that looked finished would be the worst
  possible outcome.

### The disk pass is chunked too

`buildPlan()` stats every referenced file - about 1,400 synchronous calls on a
network volume, which freezes the panel. `fsutil.preResolveMedia()` warms a cache
in slices with its own progress and cancel; `buildPlan()` then reads it
synchronously and stays pure, so the unit tests apply unchanged.

## Two bugs found while building the progress work

### The sequence picker went stale on a project switch

`ApplicationActivate` fires when **Premiere** is activated, not when the user
switches project inside it. The panel happily listed another project's sequences.
There is now a refresh button, plus a refresh on panel focus (debounced; polling
would cost ~90 ms of ExtendScript each time). The selection is preserved across a
refresh so a 72-sequence choice is not silently reset.

### A deleted function survived every check

A block refactor removed `assertActiveProject()` while leaving its five call
sites. `jsc` still reported the file as fine - a missing function is a **runtime**
error, not a syntax error - so it only surfaced mid-Process, after files had been
copied. It failed safely (the project was never saved or relinked) but it should
never have shipped that far.

`scripts/check-host.py` now strips comments and string literals and verifies
every bare `foo(...)` call resolves to a definition, a parameter, or a known
built-in. Re-deleting the function makes the check fail while `jsc` still passes,
which is precisely the gap it exists to cover. **Run it after every host.jsx
edit.**

## A blind spot in the tests, and what closed it

All 189 unit tests cover the planning logic - pure functions, easy to test. None
of them touch `renderReport()` or `onProcess()`, and that is exactly where a bug
shipped.

Confirm-dialog text for Trim and Transcode was added with a find-and-replace
whose anchor matched in **three** places. Only one was the confirm dialog; the
others landed in `renderReport` (which Analysis calls) and in the execution path.
Both referenced `msg`, a local of `onProcess` - so every Analysis in trim or
transcode mode failed with "msg is not defined".

Two lessons, both now acted on:

- **The same duplicate-anchor mistake had already happened once**, in
  `planner.js`, where a transcode block was inserted twice. The tests caught that
  one instantly, so it was fixed without drawing the general lesson. Anchors used
  for insertion must be checked for uniqueness first.
- **A dry run in each mode takes seconds and catches the whole class.**
  `scripts/smoke-analysis.py` drives the live panel over the debug port and runs
  Analysis in every process mode, checking that nothing is written. Run it before
  handing over any UI change.

## Deliberate design decisions

**Analysis and Process share one code path.** Both call `buildPlan()`; Process
just goes on to execute the result. A dry run that used separate logic would
drift from the real run and stop being worth trusting.

**Big payloads travel by temp file, not `evalScript`.** The host writes JSON to
`Folder.temp` and returns the path; the panel reads it with Node and deletes it.
A large project's item table is not something to push through a string bridge.

**`saveAs` happens after the copy and before the relink.** So the original
`.prproj` never receives the rewritten paths, and a failed copy leaves the
project untouched.

**Non-ASCII is `\u`-escaped in the host's JSON.** Accented filenames are routine
and `evalScript`'s transport is not reliably UTF-8 clean.

## Phase 1 test result — PASSED

Run against a showreel project (13 sequences, 111 project items) on
Premiere 26.3.2, driven through the CEP remote debugger.

Ground truth was derived **independently** first, by reading the timelines
through a separate tool, so the panel's answer could be checked rather than
merely inspected.

Walking from the 60-second master:

| | expected | panel reported |
|---|---|---|
| distinct media files | 30 | **30** |
| nested sequences traversed | 4 | **4** |
| distinct volumes/roots spanned | 6 | **6** |
| unresolved | 0 | **0** |
| items flagged unused | — | 76 of 111 |

Of the four nests, the second quad-split correctly contributed **zero** new
media — it reuses the same four supers as the first.

**The spec's actual pass criterion — nothing referenced by a nested sequence gets
dropped — is met specifically:** the 2 files on one volume and the 2 on
another appear nowhere in the master timeline and are reachable *only*
through nested sequences. Both pairs were collected.

Plan totals: 30 items / 30 files / **81.7 GB**. Across all three data structure
modes: zero destination collisions, zero paths escaping the output folder, zero
missing files.

### Copy engine — PASSED

Run on throwaway files rather than 81.7 GB: 3 project items → 7 files → 205,000
bytes, zero failures. Byte-for-byte identical, mtimes preserved, bin structure
honoured, and the image sequence expanded from one project item to five
correctly renumbered frames in its own folder.

### saveAs + relink: since exercised on a throwaway project

*Update: the Phase 2–5 runs below took the full path (copy, `saveAs`, relink) on
a throwaway project. The note as first written:*

The one path not yet exercised end to end. It is guarded (see above) and the
relink guard itself is verified, but `saveAs` followed by `changeMediaPath` has
not been run on a real project — deliberately, since doing so on the open
showreel would switch the active project and rewrite its media paths.

Needs a small throwaway project to confirm properly.

## Phase 2 - PASSED

Two of the spec's four Phase 2 items were already delivered in Phase 1
(*Only Process Media Outside Project Parent Folder*, and the filename handling,
which grew into the three filename modes above). The remaining two:

### Move Multi-Part Items to Sub-Bin

"Multi-part" is defined here as **one project item backed by more than one file
on disk**: image sequences, multicam clips, merged clips. They are grouped under
a `Multi-Part Media` bin with a sub-bin per type, created only for types that
actually occur.

**In `Premiere bins` structure mode the folders on disk follow the same layout**,
because that mode means "disk mirrors the project panel" - if the panel is
reorganised and the disk is not, the two stop matching the moment the run ends.
Flat and original modes are unaffected; the move is panel-only there.

Verified live on the throwaway project with a real 12-frame PNG sequence:

    <OUT>/Media/Multi-Part Media/Image Sequences/VFX_SHOT/VFX_SHOT_0001.png … 0012.png

and in the panel: `Multi-Part Media` > `Image Sequences` > the item, relinked and
online. All twelve frames were copied - `getMediaPath()` reports only frame one.

### Remove Unused Items - now actually removes

Closes the Phase 1 caveat. Unused items are deleted from the **consolidated
copy** after the relink, using the `createBin` / `moveBin` / `deleteBin`
workaround, since ExtendScript cannot delete a clip item directly. Sequences go
through `Project.deleteSequence()` instead, which is the correct call for them.

Bins left empty by the removal are tidied, but **only ones that had contents
before** - a deliberately empty organisational bin is left alone.

It is a separate sub-checkbox rather than implied by *Remove Unused Items*,
because the two are genuinely different operations: one excludes from the copy,
the other edits the project. Off, the archive keeps external references that go
offline elsewhere; the UI says so.

### A duplicate-bin bug found by re-running

`createBin()` happily creates a **second** bin with a name that already exists.
Running the process twice, or running it on a project that already had a
`Multi-Part Media` bin, produced duplicates. Now `findOrCreateBin()` looks before
creating. Verified: two consecutive runs leave exactly one bin.

### Still untested: multicam and merged classification

The grouping machinery is verified for all three sub-bins, and image-sequence
classification is verified against a real sequence. What is **not** verified is
`isMulticamClip()` / `isMergedClip()` firing on real clips, because **Premiere
exposes no scripting API to create a multicam or merged clip** - they can only be
made by hand in the UI. The spec's Phase 2 test needs a project with one.

## After Effects comp dependencies

Scoped in on request. A Dynamic Link comp appears in Premiere as an item whose
`getMediaPath()` returns the **.aep** (verified live - 12 comps imported with
`importAllAEComps()`, all reporting the same .aep). Premiere knows nothing about
the footage *inside* the comp, so copying the .aep alone produces an archive that
looks complete and is not.

### How the dependencies are found: read the .aep directly

An `.aep` is a **RIFX** container (big-endian RIFF, form `Egg!`). Every footage
reference lives in an **`alas` chunk** whose payload is NUL-terminated JSON:

    {"ascendcount_base":1,"ascendcount_target":4,
     "fullpath":"/Volumes/JOB_1/.../Logo_ToBeRemoved.psd",
     "platform":2,"server_volume_name":"JOB_1","target_is_folder":false}

`platform` 2 = macOS (POSIX paths), 1 = Windows (backslash paths). Folder records
appear alongside file records and are skipped; duplicates are common and are
deduplicated.

Validated against real projects on this machine: **363 chunks -> 195 unique refs**
on a Mac project, **50 refs** on a Windows-authored one (all correctly reported as
unresolvable from macOS), **0** on pure text/shape comps.

**Why not script After Effects?** It is authoritative, but it needs a ~60-second
app launch per run and blocks on any startup dialog - it hung indefinitely when
tried here, and could not be diagnosed because inspecting its windows needs
accessibility permission the user has to grant. Reading the file is faster,
deterministic, and needs no AE at all.

### Two parser subtleties

- Some `LIST` types (`btdk` - keyframe/expression data) carry an **opaque blob,
  not nested chunks**. Descending into them reads garbage that looks like a chunk
  header with an absurd size. They are skipped, and a nested overrun no longer
  sets the truncation flag - only a top-level one does. Before that fix every
  file, however well-formed, reported itself as truncated.
- An `.aep` has a trailing **XMP packet** after the RIFX form. That is normal and
  is not truncation.

### Layout

AE material ignores the global Data Structure Mode and gets its own folder,
because the relative layout between an .aep and its footage is what lets After
Effects find it again:

    Media/After Effects/<project>/<project>.aep
    Media/After Effects/<project>/footage/<relative to the footage's common root>

### Two limitations, both reported in the panel

1. **The .aep's internal paths are not rewritten.** The footage is in the
   archive, but AE still points at the original locations and needs relinking
   once.
2. **Premiere cannot relink a Dynamic Link comp by script.**
   `canChangeMediaPath()` returns **false** for them (verified), so
   `changeMediaPath()` cannot repoint them. The consolidated project still
   references the **original** .aep. The panel says so explicitly, names both
   paths, and warns not to delete the original until the comps have been
   relinked by hand in Premiere.

Windows-authored .aep files are reported as uncollectable rather than silently
skipped - those paths cannot be resolved from a Mac.

## One entry per file, not per project item

Found by the AE work and worth stating separately, because it is general.

Several project items routinely share one file: a subclip and its master, or -
very visibly - **all twelve Dynamic Link comps from the same .aep**. The planner
previously made one copy entry per project item, which would have written the
same .aep twelve times as `Titles.aep`, `Titles_2.aep` and so on.

There is now one entry per distinct **file**, carrying every project item that
points at it (`nodeIds`), and the relink step repoints all of them at the single
copy. On the test project: 12 comps folded to 1 entry, `sharedSources: 11`.

## Phase 3 - PASSED

Tested live against a project with a deliberate **mix**: two clips with proxies
attached, two without.

### The four copy modes

| mode | proxied clip | un-proxied clip |
|---|---|---|
| Do not copy proxies | full-res only | full-res |
| Copy main and proxy | full-res **and** proxy | full-res |
| Copy proxy only, fall back to main | proxy only | full-res |
| Copy proxy only, never main | proxy only | **skipped entirely** |

Measured on the test project: full archive 1.91 MB, *proxy preferred* 364 KB,
*proxy only* 16 KB.

Proxy attachment is read from the project item (`hasProxy()` / `getProxyPath()`),
never inferred from filenames - a file named `..._proxy.mp4` may not be attached
as one, and an attached proxy can be named anything.

### Output folder

*Separate* (default) puts proxies in a top-level `Proxies/` folder mirroring the
same structure rules as `Media/`; *alongside* puts each proxy next to its main
media. Separate is the default because it keeps the archive obviously two-tier
and removes any chance of a proxy colliding with its own full-res file when the
two share a basename.

### Proxies are re-attached, not relinked

`changeMediaPath()` repoints **full-resolution** media. A proxy is re-attached
with `attachProxy(path, 0)` - the second argument is `1` for hi-res. The process
does the relink first, then the proxy attach.

Verified: after a *copy main and proxy* run, all four items point at the archive
for main media and the two proxied ones point at `Proxies/` for their proxy, with
nothing offline.

### Two API details that differ from the docs

- `attachProxy()` returns **`true`**, not the documented `0`. Both are accepted.
- `getProxyPath()` returns **`""`** for an un-proxied item on this build, not the
  documented `0`. Both are handled.

### What the proxy-only modes leave behind, and why it is said out loud

In the proxy-only modes the full-resolution media is deliberately **not** copied,
and those items keep pointing at their original locations - so they show offline
elsewhere until that storage is back. That is the point of the mode, but it is
invisible in an item count, so it is surfaced twice: in the report, naming every
affected clip and its original path, and **in the confirmation dialog**, which is
the last checkpoint before the run.

The confirmation also names any clip being dropped entirely for having no proxy.
"Copy 2 items" otherwise hides the fact that two others are not in the archive at
all.

### A spec-compliance bug this test caught

A missing proxy file originally fell back to copying the full-res in **both**
proxy-only modes. That is right for *fall back to main*, and wrong for *never
main*: a broken 40 MB proxy would quietly pull a 100 GB ProRes master into an
archive chosen specifically to be lightweight. *Never main* now reports the clip
and leaves it out.

## Phase 4 - PASSED, with one hard limitation

Transcode goes through `app.encoder.encodeProjectItem()`, which queues into
Adobe Media Encoder. Verified end to end: 3 items rendered, relinked, `ffprobe`
confirms genuine ProRes, original project byte-identical.

### Two undocumented facts that shaped the whole design

Both found by spiking a single real job before writing any UI.

**1. Media Encoder ignores the extension you ask for.** Requesting
`transcoded_CAM_A_001.mov` with the "Apple ProRes 422 HQ" preset produced
`transcoded_CAM_A_001.mxf` - that preset is MXF-wrapped. The output filename
therefore **cannot be predicted**. A plan carries a `destStem` (no extension) and
the real path is discovered on disk afterwards, before anything is relinked.

Proved in the full run: three `.mov`/`.mp4` sources became `.mxf`, and all three
project items relinked to the `.mxf` files.

**2. The encoder events are useless for tracking a batch.** `addEventListener`
exists on `app.encoder` (undocumented - the scripting guide lists no events at
all), but the event object carries only `type`, `timeStamp` and `target`:
**no job id, no output path**. `onEncoderJobQueued` also arrived *after*
`onEncoderJobComplete`. Nothing there identifies which job finished.

So completion is tracked on the filesystem instead. A render in progress grows -
the spike's output was already 2.5 MB five seconds in and still being written -
so "file exists" is not "done". The test is **two consecutive identical non-zero
sizes**.

### HEVC / H.265 is NOT scriptable on this build

The spec asked specifically about this. **It does not work.**

`encodeProjectItem` accepts an HEVC job and returns a real GUID. Media Encoder
then logs `Queue Resumed` / `Queue Stopped` one second apart and produces
**nothing**: no output file, no error, no log entry for the job.

Verified twice, with two different presets from the HEVC folder
(`4A454646_48455643`), on Premiere 26.3.2 / AME 2026. The ProRes jobs in the same
session logged and rendered normally, so this is specific to HEVC and not a
queueing fault.

The panel therefore flags every HEVC preset in the picker and refuses to start
such a run, rather than letting the watcher sit through its stall timeout. Export
HEVC by hand in Media Encoder.

### Other design points

- **Preset discovery** scans AME's system presets and the user's own; 537 found
  here. The display name comes from the `<PresetName>` field inside the `.epr`
  (XML), and the format hint from the preset folder name, which encodes
  `<host>_<format>` as hex FourCCs - `4D6F6F56` is "MooV" (QuickTime). User
  presets are listed first: that is where a facility's house mezzanine lives.
  The format hint matters - it is what reveals that plain "Apple ProRes 422 HQ"
  is MXF, not QuickTime.
- **Transcoding happens before `saveAs`**, while items still point at the
  original media. Relinking first would make Media Encoder render the copies.
- **Not everything is transcoded.** Audio-only files, image sequences, `.aep`
  files and AE dependencies are copied instead and listed in the report. Aiming a
  video preset at a `.wav` produces a failed job, not an archive. This is a
  filename heuristic, which the proxy code deliberately avoids - but proxy
  attachment is exposed on the project item and "does this file contain video" is
  not, so an extension check is the honest best available.
- **A stall guard** stops the watch when nothing changes for three minutes and
  reports which jobs never produced output, rather than waiting forever. That is
  exactly the state a silently-dropped job leaves behind.
- On cancel or stall the project is **not** saved or relinked.

## Handles - shared between Transcode and Trim

Transcode and Trim are different operations that need the same input:

| | Trim (Phase 5) | Transcode |
|---|---|---|
| what it does | cuts to the used range | re-encodes to a new codec |
| codec | **unchanged** - lossless stream copy | new (ProRes, DNxHR...) |
| tool | ffmpeg | Media Encoder |

Trim does **not** transcode - preserving the original codec is its whole point.
So "handles" is not a Trim-only idea; it is a property of any mode that rewrites
the media. It is implemented once and applies to both.

### The used range

The dependency walk did not record in/out points at all, so this had to be added
first. `TrackItem.inPoint/outPoint` are relative to the **source**, not the
timeline, so they stay meaningful however the clip is placed or however many
times it is used.

The union across every instance produces **one range per source file**, not a
segment per instance. A clip used at 0-2s and again at 50-52s therefore keeps
0-52s. That is wasteful in the pathological case and correct in every case, which
is the right trade when one output per source is what makes relinking possible.

Two safety properties, both tested:

- **No recorded range means keep the WHOLE file**, never keep nothing. An item in
  the project panel but not on any timeline has no range; treating that as "keep
  zero" would silently destroy media.
- **A file shared by several project items widens to cover all of them.** Two
  items using different parts of the same file would otherwise leave one broken.
  If any sharer has no range, the whole file is kept.

Not handled: **time remapping** can consume source outside `inPoint..outPoint`.
Handles absorb small amounts; a heavy remap is a reason to keep whole clips.

### Transcode with handles

`encodeProjectItem` takes a workArea argument: `ENCODE_ENTIRE` (0) or
`ENCODE_IN_TO_OUT` (1). For a ranged job the host sets the project item's in/out
to the kept range, encodes IN_TO_OUT, then **restores the previous points
immediately**. That mutation matters: it runs before `saveAs`, so a stray change
would land in the archive *and* in the user's open project.

### Verified end to end

A 4-second source used only from 1.48s to 2.48s, with 0.5s handles:

| check | result |
|---|---|
| output duration | **2.000s** (0.98 -> 2.98, exactly as planned) |
| codec | ProRes, as the preset asked |
| start timecode written by AME | `00:00:00:24` = 0.96s, matching the trim point |
| `projectItem.startTime()` after relink | **0.960s** |
| content at the clip's position | PSNR **34.9 dB** vs **13.3 dB** for a deliberately wrong moment |

That timecode chain is the part that makes trimming safe. The timeline clip still
references source 1.48-2.48; because Premiere reads the trimmed file's start
timecode as its media start time, that resolves to 0.52-1.52 inside the new file
- the right frames. **Trim media without a correct start timecode and the edit
silently shows the wrong shot.** AME writes it; the panel verifies the result
lands where it should.

## Phase 5 - PASSED

Lossless trim, both codec paths, using the bundled ffmpeg. Nothing is
re-encoded: `-c copy` throughout, verified by frames coming back
**bit-identical** to the source.

### Spec test results

| test | intra (ProRes) | long-GOP (H.264) |
|---|---|---|
| cut point | exact, 3.48s | snapped back to keyframe |
| decodes clean end to end | **PASS** | **PASS** |
| frame accurate after relink | **PASS** | **PASS** |
| bit-identical to source | **yes** | **yes** |

Frame accuracy was measured by sweeping +/-2 frames around where the timeline
points and confirming the peak lands exactly there - and the peak is `inf` PSNR,
i.e. the frames are byte-for-byte the source frames.

### Three bugs, each of which silently corrupted the edit

All three produced a *plausible-looking* archive that was wrong.

**1. `-map 0` copies the source timecode track, which overrides `-timecode`.**
The output claimed `10:00:00:00` while its content began at `10:00:03:12`. The
remap would then measure a shift of zero and leave every clip pointing at the
wrong frames. It also fails outright on mp4 ("Could not find tag for codec none
in stream #1"). Map `0:v?` and `0:a?` only - never `-map 0`. This bit **twice**,
once in each pass.

**2. The cut is not where you ask for it.** `-ss 3.5` on a 25fps file starts at
3.48 (frame 87). The cut is now floored to a frame boundary first, so the
timecode matches where ffmpeg actually starts.

**3. A stream copy does not start at presentation timestamp zero.** B-frame
reordering puts the first *displayed* frame ~2 frames in - 0.08s here - no matter
which of `-avoid_negative_ts` / `-copyts` / `-start_at_zero` is used. The frame
from the cut point therefore sits at `t = firstPts`, so the file's true start is
`cutStart - firstPts`. Assuming zero left the long-GOP trim **two frames out**.

That last one is why trimming happens in **two passes**, both stream copies: pass
one cuts, then the first PTS is measured from the result, and pass two stamps the
timecode that measurement implies. The correct value simply cannot be known
before the muxed file exists.

### And the reason any of it matters: relinking does not remap

`changeMediaPath()` does **not** adjust clip in/out points. A clip referencing
4.0s of the original still says 4.0s after relinking to a file whose content now
begins 3.48s later - so it shows the wrong frames, or points past the end of a
shorter file.

`TrackItem.inPoint` and `outPoint` **are writable**, so after relinking every
clip is shifted by `newStartTime - oldStartTime`, measured from Premiere itself
rather than from what we asked for. Verified: `4.000 -> 0.520` for the intra
clip and `4.600 -> 0.680` for the long-GOP one, durations preserved.

**This applies to the transcode-with-handles path too**, and an earlier note here
claimed that path kept the edit correct on the strength of file-level checks
alone. It did not - the in-points were never remapped. Both paths share the fix
now.

### `TrackItem.inPoint` is file-relative

Worth stating because the whole calculation depends on it: in/out points are
0-based within the media, **not** absolute timecode. A file with
`startTime = 36000` (10:00:00:00) reports `inPoint = 0.000` for its own start.

### One more CEP trap: child_process async never settles

`execFile(callback)` and `exec(callback)` both **hang forever** in CEP;
`execFileSync` works. That is worse than the `fs` case, where the callback API is
fine and only `fs.promises` hangs. `trimEngine.js` therefore uses `execFileSync`
and yields to the UI between files - so a single very large file will freeze the
panel while ffmpeg runs on it.

### What is not trimmed

Image sequences (trimmed by copying fewer frames, not by cutting a file), `.aep`
files, proxies, and anything with no recorded timeline range - all copied whole
and listed in the report.

## Camera RAW - R3D and BRAW now trim losslessly

Both vendors' SDKs turn out to have a native trim (this was a wrong assumption
earlier - they are not decode-only):

| SDK | call | output |
|---|---|---|
| RED | `Clip::CreateTrimFrom` | a **folder**; the SDK names the clip |
| Blackmagic | `IBlackmagicRawClip::CreateJobTrim` | a full output **file** path |

Neither re-encodes. Verified on real footage: 8K RED 2.2 GB -> 526 MB and 6K
BRAW 5.3 GB -> 766 MB, both about a second, both carrying a correct start
timecode - which is what lets the existing remap work unchanged.

Because the SDKs cannot be shipped, RAW support is a **plugin point**: the panel
looks for `bin/r3dtrim` and `bin/brawtrim` and enables the format if the helper
is there. Absent, the format stays on `NEVER_TRIM_CODECS` and is copied whole.
The footer says which are active. See `native/HELPER-CONTRACT.md` and
`PUBLISHING.md`.

### The bug this integration exposed

Destination matching compared *the output path minus its extension* against the
planned stem. That holds for ffmpeg and BRAW, and never matches for RED, which
writes `<stem>/<itsOwnName>.R3D`. So the R3D trimmed perfectly and then failed to
relink - a plausible-looking archive with one clip pointing nowhere. Matching is
now keyed on the **source** path.

The same "discover, don't predict" rule that Media Encoder's extension taught us
applies to RED's filename.

## ARRIRAW - answered: the team receives MXF

That is the out-of-scope case in the spec (section 2), since cutting the essence
safely needs ARRI's SDK, which comes via a partnership application rather than a
download.

So ARRIRAW is **not trimmed**. It is copied whole and reported, and the panel
gets there two ways, neither of which requires recognising ARRIRAW specifically:

1. A **never-trim list** of vendor-SDK formats (`arriraw`, `braw`, `r3d`,
   `x-ocn`, ...), plus anything whose video essence ffprobe cannot name at all -
   which is what an unsupported MXF essence looks like from outside.
2. **Verification after the fact.** Every trimmed file is re-probed and must come
   back with a readable video stream and a plausible duration. Anything that does
   not is deleted and the source copied whole. This catches formats nobody
   thought to list.

Either way the media ends up in the archive. **A failed trim now falls back to a
whole-file copy** - before this, a failure left the file out of the archive
entirely, which is a silent hole and much worse than a larger archive.

### MXF itself is not the problem

Tested on a real 11 GB camera MXF from a client job: 3840x2160 h264
(XAVC) with **eight** PCM audio tracks. Trimming 4 seconds out of it took
**0 seconds**, produced 120 MB, kept all eight audio streams, and decoded with no
errors. Ordinary camera MXF trims perfectly well; only the RAW essences are
excluded.

That file also produced a useful surprise: **every frame is a keyframe**. XAVC-I
is all-intra H.264, so a codec-name check would have called it long-GOP and been
wrong. It does not matter, because the cut is chosen from the actual keyframe
list rather than from the codec name - the nearest keyframe simply *is* the
requested frame, and the snap-back is zero. Treating all-intra as long-GOP costs
nothing, which is why that is the default.

One caveat worth recording: mapping video and audio only means an
**`smpte_436m_anc` data track is dropped** - that stream carried ANC data on this
file. Keeping it is what breaks the timecode (and mp4 outright), so it goes; if
ANC/closed captions ever matter for an archive, that is the trade to revisit.

## Not yet done

All five phases are built. Remaining known gaps are listed above: merged-clip
classification, Dynamic Link comps being unrelinkable by Premiere, and HEVC not
being scriptable.
