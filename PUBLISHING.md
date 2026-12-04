# What can and cannot be published

This repo is split so that an open-source release is a matter of leaving
`private/` out, rather than untangling anything.

    PremiereConsolidator/       publishable core
      native/brawtrim.cpp       publishable - our code, Blackmagic's public API
      native/HELPER-CONTRACT.md publishable - the interface RAW helpers implement
    private/                    NOT publishable
      native/r3dtrim.cpp        RED-encumbered, see below
    bin/                        build output - never published

Nothing in the publishable core contains vendor SDK code.

## The distribution model

**GitHub gets the panel. Zona Creative Ltd hosts the RAW helpers separately.**

RED §2 permits distributing compiled Developer Programs to end users, but §2(c)(i)
requires an EULA with the seven properties in §1.4 — including §1.4(b), a
*prohibition on redistribution*. No open-source licence can satisfy that. But
nothing requires the helper to live in the repo:

| | where | licence |
|---|---|---|
| the panel | public repo | your choice; contains zero vendor code |
| `r3dtrim` + RED dylibs | separate download from Zona Creative Ltd | proprietary EULA meeting §1.4 |
| `brawtrim` + framework | same download | same |

The panel detects `bin/r3dtrim` and `bin/brawtrim` and enables those formats if
present. Absent, RAW is copied whole and the panel says so, with a link.

This is the ordinary open-core plugin arrangement, and it is better for users
than the alternatives: they get a working binary rather than needing a compiler
and an SDK licence of their own.

## Building the two halves

    ./scripts/make-dist.sh --public          the panel, for GitHub
    ./scripts/package-raw-helpers.sh         the RAW add-on, for Zona Creative Ltd to host

`make-dist.sh --public` leaves out `bin/` and `private/`, then checks the
staged tree for anything on the never-publish list below and refuses to write
the zip if it finds any — the exclude list being right is not something to take
on trust. It comes out around 200 KB against 81 MB for the internal build.

`package-raw-helpers.sh` **refuses to run** until an approved EULA exists at
`dist/EULA.md` — start from `dist/EULA-TEMPLATE.md`, which maps each clause to
the §1.4 requirement it satisfies, and have a lawyer check it. Pass `--draft`
to build a testable copy with the unapproved template: it is stamped
DRAFT — NOT APPROVED at the top of `LICENSE.md` and the filename says
`DRAFT-DO-NOT-DISTRIBUTE`, so it can be installed internally without anyone
mistaking it for the shippable article.

### Verified end to end

Installing the public zip on a machine with no helpers gives a working panel
whose footer reads `ffmpeg 9 (bundled) — RAW trim: off`; its installer fetches
its own ffmpeg, so the GPLv3 binary is never redistributed. Unpacking the
add-on over `bin/` and reopening the panel flips it to
`RAW trim: R3D + BRAW`. Nothing else changes.

## Publish a fresh repo, not this one

`private/native/r3dtrim.cpp` is **committed in this repo's history**. Removing
it from the tip does not remove it: `git log -p` recovers it, and so does every
clone and fork. Pushing this repo public would disclose it however tidy the
working tree looks.

The history here is internal working history and is worth nothing to anyone
outside, so the public repo starts clean:

    ./scripts/make-public-repo.sh

That builds the audited public zip, unpacks it, folds `.gitignore.public` into
`.gitignore`, checks the tree once more against the never-publish list, and
makes it a one-commit repo ready to push. This repo stays private and keeps the
full record.

## Why RED cannot work the way BRAW does

BRAW needs nothing from us: `brawtrim.cpp` is ours, the SDK is a free download,
and the installer builds the helper. The obvious question is why RED cannot do
the same — scan for the SDK, prompt for it, build. Three routes were considered
and only one survives.

The blocker is not the SDK, and not the dylibs. §2(c) permits distributing
Redistributable Software in original form into a private folder under a §1.4
EULA, which is what the add-on does. The blocker is publishing **our own source
file**.

RED's licence document is marked confidential, so it is not quoted here; the
clause numbers are enough to follow along with a copy in hand. §1.5 defines
"Header File Information" broadly enough to reach not just their header files
but information describing what those headers contain, and §3.2(b) forbids using
the SDK to create a program that discloses it. `r3dtrim.cpp` names RED's
functions, structs and enum values, so it falls inside that. It therefore cannot
be published — and prompting a user to download the SDK does not help, because
having downloaded it they would still need our source to build against.

(Zona Creative Ltd's own copy of the reasoning, with the clauses set out in full, is in
`private/legal/`.)

What was considered and rejected:

| approach | why not |
|---|---|
| ship only the compiled helper, no dylibs | still a Developer Program under §2(c)(i), so still needs the EULA — no gain, just a smaller download |
| generate the glue from the user's own headers at build time | the generator has to encode which symbols to look for, which is the same disclosure wearing a hat |
| `dlopen`/`dlsym` so the source holds only symbol-name strings | those strings are header information too, and C++ mangling makes it worse |

What works, and is built:

- **Publish the interface, not the implementation.** `native/HELPER-CONTRACT.md`
  documents what a helper must do — argv in, JSON out — and contains no RED
  information. Anyone with their own SDK licence can write a conforming
  `r3dtrim` and drop it in `bin/`.
- **Ship a prebuilt helper** under a §1.4 EULA, per §2(c). That is the add-on.
- **Ask RED.** §13 allows the terms to be varied, but only by RED's express
  consent in a writing signed by an authorised signatory — an informal yes from
  support would not do. If they agree, `r3dtrim.cpp` moves to `native/`, the
  split disappears and RED behaves exactly like BRAW. Draft request in
  `private/legal/`.

Note also §2(a): the licence permits use only for developing Developer
Programs internally. Zona Creative Ltd building r3dtrim on its own
machines is squarely that — which is why the installer *does* scan for the RED SDK and build
the helper on our own machines. It is only publication that is closed off.

## Why `r3dtrim.cpp` is in `private/`

The R3D SDK Licence §3.2(b) forbids creating a program that discloses Header
File Information, and §1.5 defines that to include information describing what
the header files contain. `r3dtrim.cpp` names RED enum
values and function signatures, so publishing it would breach that, and §4
confidentiality, even though every line is ours.

**If RED grants written permission** (§13 allows the terms to be varied by an
authorised signatory) this file can move into `native/` and the split disappears.
That is a short email, and it is the difference between "RED users must write
their own C++" and "RED just works".

## Why `brawtrim.cpp` is publishable

Blackmagic's licence carries no equivalent of RED's header-information clause,
and its confidentiality wording covers *their* software in source form, not
ours. Our own code calling their documented public API is fine.

**The framework may be shipped with it.** An earlier version of this document
said the opposite — "not ours to ship; users install the SDK" — and that was
wrong. The licence defines "API Libraries" as *"the **redistributable** API
libraries in object code form"*, and clause 1.1(d) grants the right to be
"sublicensing and distributing in the object code form the API Libraries … to
end users", to the extent required for use with our software. Clause 1.3
removes the doubt: *"For the avoidance of doubt, the Licensee may distribute and
sublicense API Libraries … as a Permitted Use in accordance with clause
1.1(d)."*

What may **not** be distributed is the Developer SDK — the headers, binary files
and documentation — and the SDK as a whole. `package-raw-helpers.sh` ships the
framework and no headers, which is the right side of that line.

## Never publish, either way

| item | why |
|---|---|
| `bin/r3dtrim`, `bin/brawtrim` | build outputs; rebuild per machine |
| `bin/RED*.dylib` | RED Redistributable Software - internal distribution only |
| the Blackmagic *Developer SDK* — headers, docs | distributing the SDK itself is not a Permitted Use |
| the SDKs themselves, or any header | prohibited by both licences |
| `bin/ffmpeg`, `bin/ffprobe` | **GPLv3** - see below |

## ffmpeg

The bundled build is configured `--enable-gpl --enable-version3`, so it is
**GPLv3**. The panel runs it as a separate process over a command line, which is
the ordinary arm's-length case, so the panel itself is not a derivative work -
but *distributing the binary* carries GPLv3's corresponding-source obligation.

The clean answer, and what the repo already does: ship
`scripts/fetch-ffmpeg.sh`, not the binary. Each machine fetches its own,
checksum-verified.

## CSInterface.js

Adobe's, redistributable with its licence header intact. It came from Adobe's own
CEP-Resources repository. Leave the notice alone.

## A note on `js/aeDeps.js`

It parses the `.aep` RIFX container by observing bytes in files the user already
owns. No Adobe SDK, no decompilation - clean-room from data, which is a different
thing from reverse-engineering software.

---

None of this is legal advice. It is a careful reading of the licence texts, and
anything consequential deserves a proper check.
