# RAW helper contract

Camera RAW formats need their vendor's SDK to be trimmed losslessly, and those
SDKs are C++ with licences that stop us shipping them. So RAW support is a
**plugin point**: the panel looks for a helper binary in `bin/`, and uses it if
it is there.

Bring your own SDK licence, build a helper that answers these two commands, and
RAW trimming turns itself on.

| format | binary the panel looks for |
|---|---|
| `.r3d` | `bin/r3dtrim` |
| `.braw` | `bin/brawtrim` |

If the binary is absent, that format stays on `NEVER_TRIM_CODECS` in
`js/trimEngine.js` and the media is copied whole. Nothing breaks; the archive is
just larger.

## `info`

    <helper> info <clipPath>

Print one line of JSON on stdout:

```json
{"ok":true,"format":"r3d","frames":432,"fps":25.0,
 "width":8192,"height":3456,"startTimecode":"04:59:26:07"}
```

`frames` and `fps` are required - the panel works in seconds and converts to
frame indices with them. `startTimecode` is `HH:MM:SS:FF`.

## `trim`

    r3dtrim  trim <clip> <destinationFolder> <startFrame> <endFrame>
    brawtrim trim <clip> <outputFile>        <startFrame> <frameCount>

The two differ because the SDKs do: RED's `CreateTrimFrom` takes a **folder** and
names the output itself (R3D clips can span several files), while Blackmagic's
`CreateJobTrim` takes a full output path. The panel handles both, and for RED it
**discovers** what was written rather than predicting the name.

```json
{"ok":true,"framesWritten":100,"startFrame":100,
 "sourceStartTimecode":"04:59:30:07","outputPath":"..."}
```

## Failure

Any failure prints `{"ok":false,"error":"..."}` and exits non-zero. The panel
then **copies the whole file** instead - never silently omits it.

## The one rule that really matters

**The trimmed clip must carry a correct start timecode.**

Premiere's `changeMediaPath()` does not adjust clip in/out points, so after
relinking, the panel shifts every clip by `newStartTime - oldStartTime` - and it
reads those from Premiere, which gets them from the file's timecode. A wrong
timecode means the edit silently shows the wrong frames.

Both vendor SDKs get this right on their own. Verified: an R3D trimmed from frame
100 of a clip starting `04:59:26:07` reports `04:59:30:07`, exactly 4s later at
25fps.

Progress may be written to **stderr**; stdout must stay parseable JSON.
