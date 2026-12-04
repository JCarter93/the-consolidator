# Native RAW helpers

The RED and Blackmagic RAW SDKs are C++ only, and CEP's JavaScript cannot call
them. Each helper here is a small CLI that prints JSON, so the panel can drive it
exactly the way it drives ffmpeg.

## Why this is worth doing

Both SDKs can **losslessly trim their own format** — this is not a re-encode:

| SDK | call | notes |
|---|---|---|
| RED | `Clip::CreateTrimFrom(source, destFolder, startFrame, endFrame, includeAudio, cb)` | async, frame-accurate, writes a real R3D clip |
| Blackmagic | `IBlackmagicRawClip::CreateJobTrim(file, frameIndex, frameCount, …)` | async job, `TrimProgress` / `TrimComplete` callbacks |

That means R3D and BRAW could come off `NEVER_TRIM_CODECS` in `js/trimEngine.js`.

## Building

```bash
./scripts/build-native.sh
```

Override `R3D_SDK` if the SDK is not at `~/Downloads/R3DSDKv9_2_1`.

## The three things that make the RED SDK awkward to start with

1. Link **`Lib/mac64/libR3DSDK-libcpp.a`** — the `-libcpp` one, and it is already
   universal (x86_64 + arm64), so it links fine on Apple Silicon.
2. Copy the four dylibs from **`Redistributable/mac/`** next to your binary. RED
   explicitly asks that they are *not* installed anywhere central, because they
   would clash with other SDK-based applications.
3. `InitializeSdk()` takes the **folder containing those dylibs**, not a file
   path. Getting it wrong returns code 2 (`ISR3DSDKLibraryNotFound`) — which
   looks like a broken SDK and is really just a path.

`build-native.sh` does all three. `r3dtrim` falls back to looking beside itself,
and `R3DSDK_LIBS` overrides that.

## Licensing — the RED terms, read against what we actually do

From the R3D SDK Licence Agreement (Form 960-0062 Rev A).

**Allowed**

- Building and using `r3dtrim` internally — §2(a), "Use the Software for the sole
  purpose of internally developing Developer Programs".
- Shipping the **compiled `r3dtrim` binary** to team machines. It is a Developer
  Program (§1.2), and §4 permits disclosure to employees who need to know and are
  under a confidentiality obligation.
- Shipping the four `RED*.dylib` files with it — they are "Redistributable
  Software" (§1.9), distributable in original form as a component of a Developer
  Program.

**The condition that constrains the layout**

§2(c) requires the dylibs be "installed only in a **private (non-shared)
directory** location that is used only by Your Developer Programs". `bin/` inside
the extension folder satisfies that, and it is also what RED's own "How to use
the SDK" advises. Do not move them to `/usr/local/lib` or any shared location.

**Must never be distributed** — §2(vi)

`libR3DSDK-libcpp.a` (the Static Library), the headers, the Documentation, and
the Sample Code. `build-native.sh` links against the SDK where it is unpacked
rather than vendoring any of it, and deletes any `.a`/`.h` that appears in `bin/`.

**Also**

- §2(ii): the Developer Program must carry a copyright notice reflecting our
  ownership — it is at the top of `r3dtrim.cpp`.
- §2(iv): must not claim the tool is "certified" or that RED guarantees its
  performance. Keep panel wording factual.
- §2(v): do not use RED's name or marks to market it. Descriptive use ("RED R3D")
  in an internal tool is not marketing.
- §3.2(b) and §4: `r3dtrim.cpp` names SDK enum values and signatures, so it must
  not go into a public repository.
- §12: do not license this to the US Government without RED's written consent.

**Blackmagic** is more permissive on this point: its licence explicitly allows
"making copies of, and distributing, the SDK internally to employees, agents and
contractors of the Licensee".

### What §7 and §8 mean for an archive tool

The SDK is licensed "AS IS" with no warranty of results (§7), and RED's total
liability is capped at **fifty dollars** (§8). For a tool whose entire purpose is
producing archives, that is a reason to keep the existing safety net rather than
trust the trim: verify every output, and fall back to copying the file whole if
verification fails. That is already how `js/trimEngine.js` behaves for ffmpeg, and
RAW trimming should be held to the same standard or stricter.

## Status - both verified on real footage

| | source | trimmed | result |
|---|---|---|---|
| RED 8K (8192x3456, 432 frames) | 2.2 GB | 526 MB | 100 frames, TC `04:59:26:07` -> `04:59:30:07` |
| BRAW 6K (6048x4032, 715 frames) | 5.3 GB | 766 MB | 100 frames, TC `06:34:25:07` -> `06:34:29:11` |

Both trims took about a second, and both **carry a correct start timecode**,
which is what lets the panel's existing remap work unchanged.

End to end through the panel, on a sequence using an interior slice of each:

    R3D   clip in 5.000 -> 0.520   media start 17966.280 -> 17970.760
    BRAW  clip in 6.000 -> 0.500   media start 23665.292 -> 23670.792

7.5 GB of source became a 1.29 GB archive, both clips online and correctly
aligned.

### Two things worth knowing

**RED writes into a folder and names the clip itself** (an R3D can span several
files); Blackmagic takes a full output path. The panel discovers what RED wrote
rather than predicting it - the same lesson as Media Encoder's extension.

That difference caused a real bug: destination matching originally compared the
output path minus its extension against the planned stem, which works for ffmpeg
and BRAW but never matches for RED. The R3D trimmed correctly and then failed to
relink. Matching is now keyed on the **source** path, which is unambiguous.

**The Blackmagic factory entry point is not exported by the framework.**
`CreateBlackmagicRawFactoryInstanceFromPath` comes from
`BlackmagicRawAPIDispatch.cpp`, which has to be compiled in - that is what the
SDK's own samples do, and it is the one link error you will hit.
