# The Consolidator — install and use

A panel inside Premiere that gathers everything a project actually uses into one
folder, ready to archive or hand over. Like Project Manager, but it doesn't drop
things and it tells you what it's doing.

**It never modifies your original project.** It saves a *copy* into the folder
you choose and relinks that copy. Your working project is left exactly as it was.

---

## Install

1. Put the **The Consolidator** folder somewhere sensible — Documents is fine.
2. Double-click **`Install The Consolidator.command`**. A Terminal window opens
   and does the work; ticks are good.
3. **Quit Premiere completely** (⌘Q — not just closing the project) and reopen it.
4. In Premiere: **Window ▸ Extensions ▸ The Consolidator**.

If macOS refuses to open the installer, **right-click** it → **Open** → **Open**.
You only need to do that once.

That's it. The panel opens as a floating window; drag it into your workspace
wherever you like.

---

## Using it

### The short version

1. Open the project you want to archive.
2. **Choose…** a destination folder.
3. Tick the sequences you actually want to keep.
4. Press **Add Analysis to Queue** — this writes nothing, it just tells you what
   would happen.
5. Read the report. If the numbers look right, press **Add Process to Queue**.

**Always run Analysis first.** It takes seconds, writes nothing, and shows you
the total size before you commit. On a big project the walk can take a few
minutes — the progress bar names each sequence as it goes, and there's a Cancel
button.

### What the report tells you

- **How big** the archive will be, and how much space you've got. What that
  figure means depends on the mode — see below
- **What's unused** and won't be copied
- **Problems** — offline clips, missing files
- **Not followed** — anything it couldn't expand. Read this one. It means those
  clips' contents are *not* included.

### About the size figure

It says what kind of number it is, because the three modes are genuinely
different:

| mode | the big number | |
|---|---|---|
| **Only Copy** / **No Process** | **Archive size** | Exact. It's the media, copied. |
| **Trim** | **≈ Estimated archive size** | Worked out per clip from where each cut actually lands. Within a couple of percent in testing, and it errs slightly low. |
| **Transcode** | **Not known yet** | Media Encoder decides the size from the preset and the picture. Nothing can know it before it renders. |

In Trim and Transcode the report also shows **Source media on disk** — what
you're starting with, so you can see the saving.

**Changing the Media Encoder preset will not change the numbers in the report.**
That isn't a bug: a preset doesn't state an output size, and picking a smaller
one genuinely cannot tell you what you'll get until the render happens. If you
need to know, transcode one clip and look at it.

Note also that a transcode can come out **bigger** than the source — going from
camera H.264 to ProRes usually does. **Free at destination** is therefore
checked against the source size, not the estimate, so it stays on the safe side.

---

## The options, in plain terms

### Media Process

| | what it does |
|---|---|
| **Only Copy** | Copies your media as-is. The safe default. |
| **Trim** | Copies only the parts of clips you actually used, plus handles. Same codec, no quality loss. Much smaller. |
| **Transcode** | Re-encodes everything through Media Encoder to a format you choose (ProRes, etc). Slow. |
| **No Process** | Reorganises the project without copying media. |

### Handles (Trim and Transcode)

**Only keep the range used, plus handles** — a clip where you used 3 seconds of a
5-minute take becomes 3 seconds plus a couple of seconds either side. This is
where the big savings are.

The handle length is up to you. 2 seconds is a sensible default; more if you
think someone may want to re-trim later.

### Filter

- **Remove Unused Items** — don't copy media that isn't on a chosen timeline
- **Keep Only Chosen Sequences and Deps** — tick the sequences you care about;
  anything they use is found automatically, including nested sequences and
  multicam angles

  Rather than scrolling the list, select the sequences in Premiere's own
  project panel — or just select the **bin** they live in — and press
  **From project panel**. Bins are opened up, so a bin picks everything inside
  it, however deeply nested. The panel tells you how many it ticked and
  scrolls to the first one so you can check.

  It replaces the current ticks rather than adding to them, so the list always
  matches what you have selected in Premiere. Anything that isn't a sequence is
  named and ignored, and a selection in a *different* open project is ignored
  too — it only ever reads the project you're consolidating.
- **Only Process Media Outside Project Parent Folder** — skip media already
  living next to the project

### Transform

- **Data Structure Mode** — how folders are laid out: one flat Media folder,
  mirroring your Premiere bins, or mirroring the original drives
- **Filenames** — keep them, add a prefix, or replace them with a prefix and a
  number
- **Move Multi-Part Items to Sub-Bin** — tidies image sequences, multicam and
  merged clips into their own bins

### RAW trimming (R3D and BRAW)

Trimming camera RAW needs a small extra tool per format. The installer sorts out
what it can on its own:

- **BRAW** — if [Blackmagic RAW](https://www.blackmagicdesign.com/support/) (a
  free download) is installed, the installer builds BRAW support during install.
  Nothing else to do.
- **R3D** — RED's SDK isn't a public download, so this comes as a separate RAW
  helpers add-on.

Without either, RAW still works — those clips are just copied whole, so the
archive is bigger. The grey line at the bottom of the panel always says which
you have.

If you install one of these while the panel is open, click back into the panel
and it picks it up.

### Proxies (under Advanced Copy Settings)

Copy proxies alongside the masters, or make a proxy-only archive that's a
fraction of the size. The panel warns you clearly if a mode would leave
full-resolution media out.

---

## When something looks wrong

**"could not be executed because you do not have appropriate access privileges"**

The copy over to this machine stripped the *executable bit*. USB sticks,
network shares and Finder's own "Compress" all do it. Checking permissions in
Get Info won't show anything wrong — Finder doesn't display that bit at all.

Nothing is damaged. Run the installer this one time by hand instead:

1. Open **Terminal** (⌘Space, type `Terminal`, Return)
2. Type `bash ` — the word bash and then a space
3. Drag **`Install The Consolidator.command`** from Finder into the Terminal
   window, which fills in its location for you
4. Press **Return**

It runs exactly as if you had double-clicked it, and it repairs the other
stripped files as it goes — ffmpeg and the RAW helpers get stripped by the same
transfer, and it will tell you how many it fixed.

To avoid it next time, ask whoever sent it to build the zip with
`scripts/make-dist.sh`, which keeps the bit intact.

**The panel isn't in the Extensions menu**
Quit Premiere *completely* and reopen — ⌘Q, not just closing the window. If it's
still missing, run the installer again and watch for a red ✗.

**"Choose a destination folder first"**
Press **Choose…** at the top. You can also paste a path straight into the box.

**Buttons are greyed out**
It's working. The progress bar underneath shows what it's on. Press **Cancel** if
you've changed your mind — nothing is written during Analysis.

**It says clips are "Not followed"**
It found something it couldn't open up — usually a merged clip. Those clips'
source media may not be in the archive. If you see this, **turn off "Also delete
them from the consolidated project"** before running Process. The panel warns you
about this too.

**My R3D or BRAW wasn't trimmed**
RAW trimming is an optional extra. Look at the small grey line at the bottom of
the panel. Everything still works either way — those clips are copied whole, so
the archive is just bigger — but the line tells you which of two things is
happening:

- `RAW trim: off` — no RAW support. For **BRAW** you don't need anything from
  us: install [Blackmagic RAW](https://www.blackmagicdesign.com/support/), which
  is free, then run the installer again — it builds the support itself. **R3D**
  needs the separate RAW helpers add-on.
- `RAW trim: R3D (BRAW needs its libraries)` — the helper is there but can't
  find the libraries it needs, usually because only part of the add-on was
  copied across. Turn on **Trim** and the note under the handles box tells you
  exactly what to install and where to put it.

**Media Encoder opened by itself**
That's expected with Transcode — the panel queues the jobs there.

**Something went wrong mid-copy**
Your original project is untouched. The panel will not save or relink anything if
a copy fails partway, so you'll never get a half-finished archive pretending to
be complete. Check the output folder, delete it, and start again.

---

## Every run leaves a receipt

A `_consolidation-report-<date>.json` file lands in the output folder listing
every file copied, every relink, and anything skipped. If you need to prove what
went into an archive six months later, that's the file.

---

## Uninstall

Double-click **`Uninstall The Consolidator.command`**. Projects, media and
archives are untouched — it only removes the panel.
