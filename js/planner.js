/*
 * planner.js - turns a host analysis + UI options into a concrete plan.
 *
 * Pure data in, pure data out: no Premiere calls, no writes. This is what makes
 * "Add Analysis to Queue" a genuine dry run rather than a second code path that
 * can drift from the real one - Analysis and Process build the SAME plan, and
 * only Process executes it.
 */
(function (global) {
    'use strict';

    var F = global.fsutil;
    var path = F.path;

    /*
     * "Multi-part" = one project item backed by more than one file on disk.
     * Those are the items most likely to confuse whoever opens the archive
     * later, so they get grouped into their own corner of the project panel.
     */
    var MULTIPART_GROUPS = {
        imageSequence: 'Image Sequences',
        multicam:      'Multicam Clips',
        merged:        'Merged Clips'
    };

    /*
     * A video preset aimed at a .wav produces a failed job, not an archive. Those
     * are copied instead of transcoded, and the report says so. This is a
     * filename heuristic, which is exactly what the proxy code refuses to do -
     * but proxy attachment is exposed on the project item and "does this file
     * contain video" is not, so an extension check is the honest best available.
     */
    var AUDIO_ONLY_EXT = ['.wav', '.aif', '.aiff', '.mp3', '.m4a', '.aac', '.flac'];

    /*
     * Work out what to keep of a source file: the union of the ranges actually
     * used on the timeline, padded by handles.
     *
     * Returns null when the item has no recorded range - a clip in the project
     * panel but not on any timeline, for instance. Callers must treat null as
     * "keep the whole file" rather than "keep nothing"; getting that backwards
     * silently truncates media to zero.
     */
    function usedRange(item, handleSeconds) {
        if (typeof item.usedIn !== 'number' || typeof item.usedOut !== 'number') { return null; }
        var pad = handleSeconds || 0;
        var start = item.usedIn - pad;
        if (start < 0) { start = 0; }          // cannot pad before the file starts
        var end = item.usedOut + pad;          // may exceed the file; the tool clamps
        if (end <= start) { return null; }
        return {
            inSec: start,
            outSec: end,
            durationSec: end - start,
            instances: item.usedInstances || 1,
            padded: pad
        };
    }

    function isAudioOnly(p) {
        return AUDIO_ONLY_EXT.indexOf(path.extname(p || '').toLowerCase()) !== -1;
    }

    // macOS allows 255 bytes per filename. Stay well under it: these are long
    // delivery names to begin with, and a prefix plus a counter can push a
    // borderline name over, which would fail the copy mid-run.
    var MAX_BASENAME = 200;

    function sanitise(name) {
        return String(name).replace(/[\/\\:*?"<>|]/g, '_').replace(/\s+$/, '');
    }

    /*
     * Normalise a user-typed filename prefix: strip anything illegal in a path,
     * trim surrounding whitespace, and make sure it ends in a separator so it
     * reads as a prefix rather than running into the filename.
     *
     * Returns '' for input that is empty or becomes empty once cleaned, so the
     * caller can tell the user their prefix was unusable instead of silently
     * producing '_name_0001'.
     */
    function normalisePrefix(raw) {
        if (!raw) { return ''; }
        var p = sanitise(String(raw))
                    .replace(/^[\s_.\-]+/, '')
                    .replace(/\s+$/, '')
                    .replace(/\s+/g, '_');
        if (!p) { return ''; }
        if (!/[_.\-]$/.test(p)) { p += '_'; }
        return p;
    }

    // "\\Project.prproj\\Media\\MXF\\file.mxf" -> ["Media","MXF"]
    function binPathFromTreePath(treePath) {
        if (!treePath) { return []; }
        var parts = String(treePath).split('\\').filter(function (s) { return s.length; });
        // First element is the project file, last is the item itself.
        return parts.slice(1, Math.max(1, parts.length - 1)).map(sanitise);
    }

    function commonRoot(paths) {
        if (!paths.length) { return ''; }
        var split = paths.map(function (p) { return path.dirname(p).split(path.sep); });
        var first = split[0], out = [];
        for (var i = 0; i < first.length; i++) {
            var seg = first[i];
            if (split.every(function (s) { return s[i] === seg; })) { out.push(seg); }
            else { break; }
        }
        return out.join(path.sep);
    }

    /*
     * opts:
     *   outputDir            string
     *   structureMode        'flat' | 'bins' | 'original'
     *   removeUnused         bool   - copy only items used by chosen sequences
     *   onlyOutsideParent    bool   - skip media already under the project folder
     *   nameMode             'keep' | 'prefix' | 'replace'
     *                          keep    - original filename untouched
     *                          prefix  - <prefix>_<original name>, NO counter:
     *                                    the original name already tells files
     *                                    apart, so a number would be noise
     *                          replace - <prefix>_0001, the original name is
     *                                    discarded so the counter is the only
     *                                    thing keeping files distinct
     *   filenamePrefix       string - user text, normalised before use
     *   useItemName          bool   - derive the name from the project panel
     *                                 item instead of the source file; ignored
     *                                 in 'replace' mode
     *   mediaSubfolder       string - default 'Media'
     *   processMode          'copy' | 'trim' | 'transcode' | 'none'
     *   useHandles           bool   - restrict media to the range actually used
     *   handleSeconds        number - padding either side of that range
     *   proxyMode            'none' | 'both' | 'proxyPreferred' | 'proxyOnly'
     *                          none          - ignore proxies entirely
     *                          both          - full-res plus the proxy where one
     *                                          is attached
     *                          proxyPreferred- the proxy instead of the full-res
     *                                          where one exists, full-res otherwise
     *                          proxyOnly     - the proxy only; an item with no
     *                                          proxy is skipped entirely
     *   proxyFolder          'separate' | 'alongside'
     *   copyAeDeps           bool   - also collect the footage used INSIDE any
     *                                 Dynamic Link After Effects comp
     *   moveMultiPart        bool   - group multi-part items into sub-bins
     *   multiPartBinName     string - default 'Multi-Part Media'
     */
    function buildPlan(analysis, opts) {
        var outRoot   = opts.outputDir;
        var mediaRoot = path.join(outRoot, opts.mediaSubfolder || 'Media');
        var proxyRoot = path.join(outRoot, opts.proxySubfolder || 'Proxies');
        var projectDir = analysis.project.path ? path.dirname(analysis.project.path) : '';

        var entries = [], skipped = [], problems = [];
        var bySourcePath = {};   // lowercased source path -> entry
        var shared = 0;          // project items folded into an existing entry
        var proxyOnlyItems = []; // items archived as proxy only, full-res left behind
        var keptProxyRefs = [];  // proxies NOT copied, whose attachment still dangles

        var candidates = analysis.items.filter(function (it) {
            if (it.kind === 'bin') { return false; }
            if (it.kind === 'sequence') { return false; }   // no media of its own
            if (!it.mediaPath) {
                // Synthetic importers (bars and tone, counting leader, colour
                // mattes) genuinely have no file. Not an error.
                if (it.kind === 'media') {
                    skipped.push({ item: it, reason: 'No media path (synthetic or generated item)' });
                }
                return false;
            }
            return true;
        });

        var proxyMode = opts.proxyMode || 'none';

        candidates.forEach(function (it) {
            if (opts.removeUnused && !it.used) {
                skipped.push({ item: it, reason: 'Unused by the selected sequences' });
                return;
            }
            if (opts.onlyOutsideParent && projectDir && F.isInside(it.mediaPath, projectDir)) {
                skipped.push({ item: it, reason: 'Already inside the project parent folder' });
                return;
            }
            if (it.isOffline) {
                problems.push({ item: it, reason: 'Item is OFFLINE in Premiere - cannot be copied' });
                return;
            }

            /*
             * Proxy attachment is read off the project item, never guessed from
             * filenames - a file called "..._proxy.mp4" may not be attached as
             * one, and an attached proxy may be named anything at all.
             */
            var hasProxy = !!(it.hasProxy && it.proxyPath);
            var wantMain = true, wantProxy = false;

            if (proxyMode === 'both') {
                wantProxy = hasProxy;
            } else if (proxyMode === 'proxyPreferred') {
                if (hasProxy) { wantMain = false; wantProxy = true; }
            } else if (proxyMode === 'proxyOnly') {
                if (hasProxy) {
                    wantMain = false;
                    wantProxy = true;
                } else {
                    skipped.push({ item: it,
                        reason: 'No proxy attached, and the proxy mode never copies full-resolution media' });
                    return;
                }
            }

            if (wantProxy) {
                var pmedia = F.resolveMedia(it.proxyPath);
                if (pmedia.missing) {
                    wantProxy = false;
                    /*
                     * 'proxyPreferred' means "the proxy where there is one" - a
                     * proxy that has gone missing on disk is no proxy, so the
                     * full-res is the right fallback.
                     *
                     * 'proxyOnly' means NEVER main. Quietly pulling in a 100 GB
                     * ProRes master because a 40 MB proxy was missing would
                     * defeat the whole point of choosing that mode, so the item
                     * is reported and left out instead.
                     */
                    if (proxyMode === 'proxyOnly') {
                        problems.push({ item: it,
                            reason: 'Attached proxy not found on disk, and this mode never ' +
                                    'copies full-resolution media, so nothing was archived ' +
                                    'for this clip: ' + it.proxyPath });
                        return;
                    }
                    problems.push({ item: it,
                        reason: 'Attached proxy not found on disk, falling back to the ' +
                                'full-resolution media: ' + it.proxyPath });
                    wantMain = true;
                } else {
                    var pkey = it.proxyPath.toLowerCase();
                    if (bySourcePath[pkey]) {
                        var pex = bySourcePath[pkey];
                        pex.nodeIds.push(it.nodeId);
                        if (it.used) { pex.used = true; }
                        shared++;
                    } else {
                        var pentry = {
                            nodeId: it.nodeId,
                            nodeIds: [it.nodeId],
                            name: path.basename(it.proxyPath),
                            kind: 'proxy',
                            isProxy: true,
                            proxyForName: it.name,
                            used: it.used,
                            usedBy: it.usedBy.slice(),
                            treePath: it.treePath,
                            sourcePath: it.proxyPath,
                            files: pmedia.files,
                            bytes: pmedia.bytes,
                            isImageSequence: pmedia.isSequence,
                            frameCount: pmedia.frameCount || 1,
                            // Proxies are re-attached with attachProxy(), not
                            // repointed with changeMediaPath().
                            canRelink: false
                        };
                        bySourcePath[pkey] = pentry;
                        entries.push(pentry);
                    }
                }
            }

            if (!wantMain) {
                proxyOnlyItems.push({ name: it.name, originalMain: it.mediaPath });
                return;
            }

            var media = F.resolveMedia(it.mediaPath);
            if (media.missing) {
                problems.push({ item: it, reason: 'Media file not found on disk: ' + it.mediaPath });
                return;
            }

            /*
             * Several project items can share ONE file: a subclip and its
             * master, or - very visibly - every Dynamic Link comp from the same
             * .aep, which all report that .aep as their media path. Twelve comps
             * would otherwise mean twelve copies of the same project file.
             *
             * So there is one entry per distinct FILE, carrying every project
             * item that points at it, and the relink step repoints all of them
             * at the single copy.
             */
            var key = it.mediaPath.toLowerCase();
            if (bySourcePath[key]) {
                var existing = bySourcePath[key];
                existing.nodeIds.push(it.nodeId);
                if (it.used) { existing.used = true; }
                it.usedBy.forEach(function (u) {
                    if (existing.usedBy.indexOf(u) === -1) { existing.usedBy.push(u); }
                });
                // Two project items sharing a file may use different parts of
                // it. The kept range has to cover both, or one of them breaks.
                if (opts.useHandles) {
                    var extra = usedRange(it, opts.handleSeconds);
                    if (extra) {
                        if (!existing.range) { existing.range = extra; }
                        else {
                            if (extra.inSec < existing.range.inSec) { existing.range.inSec = extra.inSec; }
                            if (extra.outSec > existing.range.outSec) { existing.range.outSec = extra.outSec; }
                            existing.range.durationSec = existing.range.outSec - existing.range.inSec;
                        }
                    } else {
                        // One sharer has no range: keep the whole file.
                        existing.range = null;
                        existing.wholeFileRequired = true;
                    }
                }
                shared++;
                return;
            }

            var range = opts.useHandles ? usedRange(it, opts.handleSeconds) : null;

            var entry = {
                nodeId: it.nodeId,
                nodeIds: [it.nodeId],
                range: range,
                name: it.name,
                kind: it.kind,
                used: it.used,
                usedBy: it.usedBy.slice(),
                treePath: it.treePath,
                sourcePath: it.mediaPath,
                files: media.files,
                bytes: media.bytes,
                mediaDurationSec: (typeof it.mediaDurationSec === 'number' &&
                                   it.mediaDurationSec > 0) ? it.mediaDurationSec : null,
                isImageSequence: media.isSequence,
                frameCount: media.frameCount || 1,
                canRelink: it.canRelink
            };
            if (proxyMode === 'none' && hasProxy) {
                keptProxyRefs.push({ name: it.name, proxyPath: it.proxyPath });
            }

            bySourcePath[key] = entry;
            entries.push(entry);
        });

        /*
         * ---- After Effects dependencies ------------------------------------
         *
         * A Dynamic Link comp appears in Premiere as an item pointing at a .aep.
         * Premiere knows nothing about the footage INSIDE that comp, so copying
         * the .aep alone produces an archive that looks complete and is not.
         * aeDeps.js reads the .aep directly to find them.
         *
         * These are copied into their own folder rather than following the
         * global Data Structure Mode, because the relative layout between an
         * .aep and its footage is what lets After Effects find it again.
         */
        var aeProjects = [];
        if (opts.copyAeDeps && global.aeDeps) {
            var bySource = {};
            entries.forEach(function (e) { bySource[e.sourcePath.toLowerCase()] = true; });
            // entries are already one-per-file, so each .aep is parsed once

            var aepEntries = entries.filter(function (e) {
                return /\.aep$/i.test(e.sourcePath);
            });

            aepEntries.forEach(function (e) {
                var groupName = sanitise(path.basename(e.sourcePath, path.extname(e.sourcePath)));
                e.aeGroup = groupName;
                e.isAeProject = true;

                var parsed = global.aeDeps.readAep(e.sourcePath);
                var rec = {
                    name: e.name,
                    path: e.sourcePath,
                    group: groupName,
                    ok: !!parsed.ok,
                    error: parsed.error || '',
                    referenced: parsed.refs ? parsed.refs.length : 0,
                    added: 0,
                    bytes: 0,
                    missing: [],
                    foreign: (parsed.foreignPlatform || []).map(function (r) { return r.path; }),
                    alreadyInArchive: 0,
                    truncated: !!parsed.truncated,
                    /*
                     * Premiere reports canChangeMediaPath() === false for a
                     * Dynamic Link comp, so changeMediaPath() cannot repoint it.
                     * The consolidated project therefore still references the
                     * ORIGINAL .aep, and that has to be said out loud - delete
                     * the original and the comps die.
                     */
                    relinkable: !!e.canRelink,
                    originalPath: e.sourcePath,
                    archivePath: ''
                };

                (parsed.refs || []).forEach(function (r) {
                    var key = r.path.toLowerCase();
                    // Already being copied as ordinary Premiere media. Do not
                    // copy an 80 GB file twice; AE needs relinking either way.
                    if (bySource[key]) { rec.alreadyInArchive++; return; }

                    var media = F.resolveMedia(r.path);
                    if (media.missing) { rec.missing.push(r.path); return; }

                    bySource[key] = true;
                    rec.added++;
                    rec.bytes += media.bytes;
                    entries.push({
                        nodeId: '',                       // not a Premiere project item
                        nodeIds: [],
                        name: path.basename(r.path),
                        kind: 'ae-dependency',
                        used: true,
                        usedBy: [e.name],
                        treePath: '',
                        sourcePath: r.path,
                        files: media.files,
                        bytes: media.bytes,
                        isImageSequence: media.isSequence,
                        frameCount: media.frameCount || 1,
                        canRelink: false,                 // nothing in Premiere to relink
                        aeGroup: groupName,
                        aeParent: e.name
                    });
                });

                aeProjects.push(rec);
            });
        }

        // ---- destination paths -------------------------------------------
        // AE entries are excluded: they have their own folder rule, and letting
        // them into the common-root calculation would distort 'original' mode.
        var root = opts.structureMode === 'original'
            ? commonRoot(entries.filter(function (e) { return !e.aeGroup; })
                                .map(function (e) { return e.sourcePath; }))
            : '';

        // Per-AE-project common root, so footage keeps its relative shape
        // without mirroring the whole absolute path.
        var aeRoots = {};
        aeProjects.forEach(function (rec) {
            var deps = entries.filter(function (e) {
                return e.aeGroup === rec.group && !e.isAeProject;
            }).map(function (e) { return e.sourcePath; });
            aeRoots[rec.group] = deps.length ? commonRoot(deps) : '';
        });

        var taken = {};   // lowercased dest path -> true

        var prefix = normalisePrefix(opts.filenamePrefix);
        var mode = opts.nameMode || 'keep';
        var collisions = 0;

        entries.forEach(function (e, idx) {
            var ext = path.extname(e.sourcePath);
            var base;

            if (mode === 'replace') {
                /*
                 * The original name is discarded, so the counter is the ONLY
                 * thing keeping files apart - it is load-bearing here, unlike in
                 * prefix mode where the original name already distinguishes them.
                 */
                var stem = prefix.replace(/[_.\-]+$/, '');
                if (!stem) { stem = 'MEDIA'; }
                base = stem + '_' + String(idx + 1).padStart(4, '0');

            } else {
                base = opts.useItemName
                    ? sanitise(e.name).replace(new RegExp(ext.replace('.', '\\.') + '$', 'i'), '')
                    : path.basename(e.sourcePath, ext);

                // An image sequence's basename already ends in a frame number
                // ("shot_0001"). Strip the digits AND the separator before them,
                // so the stem is clean and separators are added exactly once.
                if (e.isImageSequence) {
                    base = base.replace(/\d+$/, '').replace(/[_.\-\s]+$/, '') || 'sequence';
                }

                var pre = (mode === 'prefix') ? prefix : '';

                // Trim the source name, never the prefix.
                var budget = MAX_BASENAME - pre.length - ext.length;
                if (e.isImageSequence) { budget -= 8; }   // room for the frame number
                if (base.length > budget) { base = base.slice(0, Math.max(1, budget)); }

                base = pre + base;
            }

            /*
             * A proxy either mirrors the main media's layout inside its own
             * top-level folder, or sits next to the file it belongs to. Separate
             * is the default: it keeps the archive obviously two-tier, and it
             * removes any chance of a proxy colliding with its own full-res file
             * when the two share a basename.
             */
            var baseRoot = (e.isProxy && (opts.proxyFolder || 'separate') === 'separate')
                ? proxyRoot : mediaRoot;

            var subdir;
            if (e.aeGroup) {
                var aeRoot = path.join(mediaRoot, 'After Effects', e.aeGroup);
                if (e.isAeProject) {
                    subdir = aeRoot;
                } else {
                    var depRoot = aeRoots[e.aeGroup] || '';
                    var depDir = path.dirname(e.sourcePath);
                    var depRel = depRoot ? path.relative(depRoot, depDir) : '';
                    if (!depRoot || depRel.slice(0, 2) === '..' || path.isAbsolute(depRel)) {
                        depRel = depDir.replace(/^\/+/, '');
                    }
                    subdir = path.join(aeRoot, 'footage', depRel);
                }
            } else if (opts.structureMode === 'bins') {
                /*
                 * Bins mode means "disk mirrors the project panel". So if the
                 * panel is about to be reorganised, the disk layout has to follow
                 * it, or the two stop matching the moment the run finishes.
                 * Flat and original modes are unaffected - the bin move is a
                 * panel-only change there.
                 */
                if (opts.moveMultiPart && e.isImageSequence) {
                    subdir = path.join(baseRoot, opts.multiPartBinName || 'Multi-Part Media',
                                       MULTIPART_GROUPS.imageSequence);
                } else {
                    subdir = path.join.apply(path, [baseRoot].concat(binPathFromTreePath(e.treePath)));
                }
            } else if (opts.structureMode === 'original') {
                // Real projects pull media from several volumes at once, which
                // leaves no common root. path.relative('', ...) would resolve
                // against the cwd and walk OUT of the output folder with '..',
                // so fall back to mirroring the absolute path instead.
                var srcDir = path.dirname(e.sourcePath);
                var rel = root ? path.relative(root, srcDir) : '';
                if (!root || rel.slice(0, 2) === '..' || path.isAbsolute(rel)) {
                    rel = srcDir.replace(/^\/+/, '');
                }
                subdir = path.join(baseRoot, rel);
            } else {
                subdir = baseRoot;
            }

            // An image sequence keeps its own folder, or the frames of two
            // sequences would interleave in one directory.
            if (e.isImageSequence) {
                subdir = path.join(subdir, base);
            }

            var dest = path.join(subdir, base + ext);

            /*
             * Never overwrite a different source with the same name.
             *
             * This matters most in 'prefix' and 'keep' modes, where nothing
             * guarantees uniqueness - two different CAM_B_001.mp4 from different
             * folders land on the same name in flat mode. Count them so the
             * report can say it happened rather than leaving it silent.
             */
            var key = dest.toLowerCase(), n = 1;
            if (taken[key]) { collisions++; }
            while (taken[key]) {
                dest = path.join(subdir, base + '_' + (++n) + ext);
                key = dest.toLowerCase();
            }
            taken[key] = true;

            e.destPath = dest;
            e.destDir  = subdir;

            if (e.isImageSequence) {
                // Rename frames in step with the clip, preserving frame numbers.
                e.fileMap = e.files.map(function (f, frameIdx) {
                    var fb = path.basename(f);
                    var fe = path.extname(fb);
                    var num = fb.slice(0, fb.length - fe.length).match(/(\d+)$/);
                    var frameNo = num ? num[1] : String(frameIdx + 1).padStart(4, '0');
                    return {
                        src: f,
                        dest: path.join(subdir, base + '_' + frameNo + fe)
                    };
                });
                // The relink target is the first frame.
                e.destPath = e.fileMap[0].dest;
            } else {
                e.fileMap = [{ src: e.sourcePath, dest: dest }];
            }
        });

        /*
         * Multi-part items for the bin reorganisation.
         *
         * Image sequences come from the copy plan (we know their file count).
         * Multicam and merged clips come straight off the analysis: they have no
         * media path of their own, so they never become copy entries, but they
         * are still project items that need grouping.
         */
        var multiPart = [];
        entries.forEach(function (e) {
            if (e.isImageSequence) {
                multiPart.push({ nodeId: e.nodeId, name: e.name, kind: 'imageSequence',
                                 group: MULTIPART_GROUPS.imageSequence, fileCount: e.files.length });
            }
        });
        analysis.items.forEach(function (it) {
            if (it.kind !== 'multicam' && it.kind !== 'merged') { return; }
            if (opts.removeUnused && !it.used) { return; }
            multiPart.push({
                nodeId: it.nodeId, name: it.name, kind: it.kind,
                group: it.kind === 'multicam' ? MULTIPART_GROUPS.multicam : MULTIPART_GROUPS.merged,
                fileCount: null
            });
        });

        /*
         * After Effects compositions reached through Dynamic Link. The .aep is
         * copied like any other file, but the footage INSIDE the comp is not -
         * that needs the AE project parsed or AE scripted, which this does not
         * do. Surface them so an incomplete archive is visible rather than
         * discovered months later.
         */
        var aeComps = analysis.items.filter(function (it) {
            if (opts.removeUnused && !it.used) { return false; }
            return /\.aep$/i.test(it.mediaPath || '');
        }).map(function (it) {
            return { nodeId: it.nodeId, name: it.name, path: it.mediaPath };
        });

        /*
         * Transcode marking, after destinations are known.
         *
         * AME ignores the extension you ask for - a ProRes preset asked for
         * "clip.mov" wrote "clip.mxf" - so an entry carries a destStem and the
         * real path is discovered once the render lands.
         */
        /*
         * Trim: lossless stream copy of just the used range. Same eligibility
         * rules as transcode, and the same reason for each exclusion - an image
         * sequence is trimmed by copying fewer frames, not by cutting a file.
         */
        var trimJobs = [], trimSkipped = [];
        if (opts.processMode === 'trim') {
            entries.forEach(function (e) {
                if (e.isProxy) { return; }
                if (e.isImageSequence) {
                    trimSkipped.push({ name: e.name,
                        reason: 'Image sequence - copied frame-for-frame instead' });
                    return;
                }
                if (/\.aep$/i.test(e.sourcePath)) {
                    trimSkipped.push({ name: e.name,
                        reason: 'After Effects project - copied instead' });
                    return;
                }
                if (!e.range) {
                    trimSkipped.push({ name: e.name,
                        reason: 'No timeline range recorded - whole file copied' });
                    return;
                }
                e.trim = true;
                e.destStem = e.destPath.slice(0, e.destPath.length - path.extname(e.destPath).length);
                trimJobs.push({
                    nodeId: (e.nodeIds && e.nodeIds[0]) || '',
                    name: e.name,
                    sourcePath: e.sourcePath,
                    destStem: e.destStem,
                    inSec: e.range.inSec,
                    outSec: e.range.outSec
                });
            });
        }

        var transcodeJobs = [], transcodeSkipped = [];
        if (opts.processMode === 'transcode') {
            entries.forEach(function (e) {
                if (e.isProxy) { return; }                 // proxies stay as they are
                if (!e.nodeIds || !e.nodeIds.length || !e.nodeIds[0]) {
                    transcodeSkipped.push({ name: e.name,
                        reason: 'Not a Premiere project item (AE dependency) - copied instead' });
                    return;
                }
                if (isAudioOnly(e.sourcePath)) {
                    transcodeSkipped.push({ name: e.name,
                        reason: 'Audio-only file - copied instead of transcoded' });
                    return;
                }
                if (e.isImageSequence) {
                    transcodeSkipped.push({ name: e.name,
                        reason: 'Image sequence - copied frame-for-frame instead of transcoded' });
                    return;
                }
                if (/\.aep$/i.test(e.sourcePath)) {
                    transcodeSkipped.push({ name: e.name,
                        reason: 'After Effects project - copied instead' });
                    return;
                }

                e.transcode = true;
                e.destStem = e.destPath.slice(0, e.destPath.length - path.extname(e.destPath).length);
                transcodeJobs.push({
                    nodeId: e.nodeIds[0],
                    name: e.name,
                    stem: e.destStem,
                    sourcePath: e.sourcePath,
                    sourceBytes: e.bytes,
                    // null means encode the whole clip
                    range: e.range || null
                });
            });
        }

        aeProjects.forEach(function (rec) {
            var aep = entries.filter(function (e) {
                return e.isAeProject && e.aeGroup === rec.group;
            })[0];
            if (aep) { rec.archivePath = aep.destPath; }
        });

        /*
         * What the archive will actually weigh, as opposed to what the source
         * media weighs now. These are not the same number and reporting the
         * source size as though it were the archive size is how you talk
         * someone into an archive twice the size they planned for.
         *
         * Only a plain copy is known exactly. A trim keeps a measurable slice
         * of each file, so duration gives a fair estimate - close on constant
         * bitrate and long-GOP sources, rougher where the bitrate swings
         * across a clip, and always a little low because the trim starts at a
         * keyframe. A transcode is decided by Media Encoder from the preset
         * and the picture itself; nothing here can predict it, so it is
         * reported as unknown rather than guessed at.
         */
        sizeEntries(entries);

        var totalBytes = entries.reduce(
            function (a, e) { return a + e.bytes; }, 0);

        return {
            outputDir: outRoot,
            mediaRoot: mediaRoot,
            projectDir: projectDir,
            projectName: analysis.project.name,
            analysedProjectPath: analysis.project.path,
            nameMode: mode,
            filenamePrefix: (mode === 'keep') ? '' : prefix,
            filenamePrefixRequested: (mode === 'keep') ? '' : (opts.filenamePrefix || ''),
            nameCollisions: collisions,
            processMode: opts.processMode || 'copy',
            useHandles: !!opts.useHandles,
            handleSeconds: opts.handleSeconds || 0,
            transcodeJobs: transcodeJobs,
            transcodeSkipped: transcodeSkipped,
            trimJobs: trimJobs,
            trimSkipped: trimSkipped,
            proxyMode: proxyMode,
            proxyFolder: opts.proxyFolder || 'separate',
            proxyOnlyItems: proxyOnlyItems,
            keptProxyRefs: keptProxyRefs,
            aeProjects: aeProjects,
            copyAeDeps: !!opts.copyAeDeps,
            multiPart: multiPart,
            multiPartBinName: opts.multiPartBinName || 'Multi-Part Media',
            moveMultiPart: !!opts.moveMultiPart,
            aeComps: aeComps,
            unusedNodeIds: analysis.items.filter(function (it) {
                return !it.used && it.kind !== 'bin';
            }).map(function (it) { return it.nodeId; }),
            entries: entries,
            skipped: skipped,
            problems: problems,
            unresolved: analysis.unresolved || [],
            warnings: analysis.warnings || [],
            sequencesTraversed: analysis.sequencesTraversed || [],
            totals: {
                fileCount: entries.reduce(function (a, e) { return a + e.files.length; }, 0),
                itemCount: entries.length,
                sharedSources: shared,
                toTranscode: transcodeJobs.length,
                toTrim: trimJobs.length,
                proxies: entries.filter(function (e) { return e.isProxy; }).length,
                proxyBytes: entries.filter(function (e) { return e.isProxy; })
                                   .reduce(function (a, e) { return a + e.bytes; }, 0),
                bytes: totalBytes,
                sourceBytes: totalBytes,
                // Sum of every entry we can size. Excludes transcodes, so on a
                // transcode run this is a floor, not a total.
                estimatedBytes: sized(entries).estimatedBytes,
                estimateUnknown: sized(entries).unknownCount,
                estimateUnknownSourceBytes: sized(entries).unknownSourceBytes,
                estimateIsApproximate: sized(entries).approximate,
                skipped: skipped.length,
                problems: problems.length
            }
        };
    }

    /*
     * Give every entry an estBytes: what we expect it to weigh in the archive,
     * or null when only Media Encoder can say.
     *
     * measuredKept maps a source path to the seconds a trim will really keep,
     * as worked out by trimEngine.estimateKept. Without it this falls back to
     * the requested range, which reads low on long-GOP media because the cut
     * has to start at a keyframe.
     */
    function sizeEntries(entries, measuredKept) {
        entries.forEach(function (e) {
            if (e.transcode) { e.estBytes = null; e.estExact = false; return; }

            if (!e.trim || !e.range || !e.mediaDurationSec) {
                e.estBytes = e.bytes;
                e.estExact = true;         // copied whole - not an estimate at all
                return;
            }

            var kept = e.range.durationSec;
            var measured = false;
            if (measuredKept && typeof measuredKept[e.sourcePath] === 'number' &&
                    measuredKept[e.sourcePath] > 0) {
                kept = measuredKept[e.sourcePath];
                measured = true;
            }

            var frac = kept / e.mediaDurationSec;
            if (!(frac > 0)) { frac = 1; }
            if (frac > 1) { frac = 1; }    // handles can run past the file end
            e.estBytes = Math.round(e.bytes * frac);
            e.estMeasured = measured;
            e.estExact = (frac >= 1);
        });
    }

    function sized(entries) {
        var out = { estimatedBytes: 0, unknownCount: 0,
                    unknownSourceBytes: 0, approximate: false };
        entries.forEach(function (e) {
            if (e.estBytes === null) {
                out.unknownCount++;
                out.unknownSourceBytes += e.bytes;
                return;
            }
            out.estimatedBytes += e.estBytes;
            if (!e.estExact) { out.approximate = true; }
        });
        return out;
    }

    /*
     * Re-size a finished plan once the trim cuts have actually been measured.
     * Mutates totals in place - the caller already rendered nothing, so there
     * is no stale figure to worry about.
     */
    function applyMeasuredTrim(plan, measuredKept) {
        sizeEntries(plan.entries, measuredKept);
        var s = sized(plan.entries);
        plan.totals.estimatedBytes = s.estimatedBytes;
        plan.totals.estimateUnknown = s.unknownCount;
        plan.totals.estimateUnknownSourceBytes = s.unknownSourceBytes;
        plan.totals.estimateIsApproximate = s.approximate;
        plan.totals.estimateMeasured = true;
        return plan;
    }

    global.planner = {
        buildPlan: buildPlan,
        applyMeasuredTrim: applyMeasuredTrim,
        binPathFromTreePath: binPathFromTreePath,
        normalisePrefix: normalisePrefix,
        usedRange: usedRange,
        MULTIPART_GROUPS: MULTIPART_GROUPS,
        MAX_BASENAME: MAX_BASENAME
    };
}(window));
