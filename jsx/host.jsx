/*
 * The Consolidator - ExtendScript host
 *
 * Target: Premiere Pro 25.x / 26.x, ExtendScript (ES3 - no JSON, no Array.map,
 * no Object.keys, no let/const, no trailing commas).
 *
 * This file is the ONLY place that touches the Premiere API (spec section 3).
 * The panel talks to it exclusively through the SC.* entry points below, and
 * every one of them returns a JSON string:
 *     {"ok":true,"data":...}   or   {"ok":false,"error":"..."}
 * Large payloads are written to a temp file instead, and come back as
 *     {"ok":true,"file":"/abs/path.json"}
 * so we never push a multi-megabyte string back through evalScript.
 *
 * Deliberately NOT done here: filesystem reasoning (sizes, image-sequence
 * expansion, copying). That all lives on the Node side of the panel, which is
 * far better at it. This file extracts the graph and nothing else.
 */

// eslint-disable-next-line no-unused-vars
var SC = (function () {

    /* ---------------------------------------------------------------- utils */

    function isArray(v) {
        // Only ever called on arrays this file builds, so instanceof is exact
        // and cannot misfire on a Premiere collection object.
        return v instanceof Array;
    }

    function esc(s) {
        var out = '', i, c, code;
        for (i = 0; i < s.length; i++) {
            c = s.charAt(i);
            code = s.charCodeAt(i);
            if (c === '"') { out += '\\"'; }
            else if (c === '\\') { out += '\\\\'; }
            else if (c === '\n') { out += '\\n'; }
            else if (c === '\r') { out += '\\r'; }
            else if (c === '\t') { out += '\\t'; }
            else if (code < 0x20 || code > 0x7e) {
                // Escape control chars AND anything non-ASCII. Accented
                // filenames are routine here and evalScript's transport is not
                // reliably UTF-8 clean, so \u-escape everything above ASCII.
                var h = code.toString(16);
                while (h.length < 4) { h = '0' + h; }
                out += '\\u' + h;
            }
            else { out += c; }
        }
        return out;
    }

    function stringify(v) {
        var t = typeof v, i, parts, k, first;
        if (v === null || v === undefined) { return 'null'; }
        if (t === 'boolean') { return v ? 'true' : 'false'; }
        if (t === 'number') {
            if (isNaN(v) || !isFinite(v)) { return 'null'; }
            return String(v);
        }
        if (t === 'string') { return '"' + esc(v) + '"'; }
        if (isArray(v)) {
            parts = [];
            for (i = 0; i < v.length; i++) { parts.push(stringify(v[i])); }
            return '[' + parts.join(',') + ']';
        }
        if (t === 'object') {
            parts = [];
            for (k in v) {
                if (v.hasOwnProperty(k)) {
                    parts.push('"' + esc(k) + '":' + stringify(v[k]));
                }
            }
            return '{' + parts.join(',') + '}';
        }
        return 'null';
    }

    // Premiere throws from a surprising number of getters (graphics items with
    // no backing media, offline clips, synthetic importers). Every API read
    // below goes through this.
    function safe(fn, fallback) {
        try { return fn(); } catch (e) { return fallback; }
    }

    function ok(data) { return stringify({ ok: true, data: data }); }
    function err(e) {
        var msg = (e && e.message) ? e.message : String(e);
        if (e && e.line) { msg += ' (host.jsx line ' + e.line + ')'; }
        return stringify({ ok: false, error: msg });
    }

    function tempPath(tag) {
        var f = new File(Folder.temp.fsName + '/consolidator-' + tag + '-' +
                         (new Date()).getTime() + '.json');
        return f.fsName;
    }

    /*
     * Hand back big payloads via disk, not through evalScript.
     *
     * A full disk is a first-class failure for this panel - its whole job is
     * moving large amounts of media - and it shows up here first, because the
     * analysis payload is the first thing written. Two things matter:
     *
     * 1. Folder.temp may name a directory that does not exist yet, so create it
     *    rather than reporting a permissions-sounding error for a missing path.
     * 2. File.write() can fail or write short when the volume is full, and
     *    ExtendScript will not throw. Returning ok:true then hands the panel a
     *    truncated JSON file, which fails later and somewhere less obvious. So
     *    check the write landed, and take the half-written file away if it did
     *    not.
     */
    function okViaFile(data, tag) {
        var path = tempPath(tag);

        var dir = new Folder(Folder.temp.fsName);
        if (!dir.exists) { safe(function () { return dir.create(); }, false); }

        var body = stringify(data);
        var f = new File(path);
        f.encoding = 'UTF-8';

        if (!f.open('w')) {
            return err(new Error('Could not open a temp file for writing:\n' + path +
                                 '\n\nThe usual cause is a full disk. ' + diskHint()));
        }

        var wrote = safe(function () { return f.write(body); }, false);
        f.close();

        // length is in bytes and the payload is UTF-8, so this is a floor, not
        // an equality - a short write still shows up as a smaller file.
        var landed = safe(function () { return f.length; }, -1);
        if (!wrote || landed < 0 || landed < body.length) {
            safe(function () { return f.remove(); }, false);
            return err(new Error('Could not write the temp file - it came out ' +
                                 (landed < 0 ? 'unreadable' : landed + ' bytes instead of ' +
                                  body.length) + '.\n\nThe usual cause is a full disk. ' +
                                 diskHint()));
        }
        return stringify({ ok: true, file: path });
    }

    /* Free space on the volume holding the temp folder, as a readable string. */
    function diskHint() {
        var out = safe(function () {
            return String(system.callSystem('/bin/df -h ' + Folder.temp.fsName.replace(/ /g, '\\ ')));
        }, '');
        var line = out.split('\n')[1];
        if (!line) { return ''; }
        var cols = line.replace(/^\s+/, '').split(/\s+/);
        return (cols.length > 3) ? ('Free on that volume: ' + cols[3] + '.') : '';
    }

    /* -------------------------------------------------------- project model */

    // ProjectItem.type is documented as the strings "CLIP"/"BIN"/"ROOT"/"FILE"
    // but ships as a number. Normalise both, and never branch on the raw value.
    function itemTypeName(item) {
        var t = safe(function () { return item.type; }, null);
        if (t === null || t === undefined) { return 'UNKNOWN'; }
        if (typeof t === 'string') { return t; }
        if (t === 1) { return 'CLIP'; }
        if (t === 2) { return 'BIN'; }
        if (t === 3) { return 'ROOT'; }
        if (t === 4) { return 'FILE'; }
        return 'UNKNOWN(' + t + ')';
    }

    function isBin(item) { return itemTypeName(item) === 'BIN'; }

    // The single most important correctness detail in this file.
    //
    // isSequence() returns true for real sequences, multicam clips AND merged
    // clips. Recursing into all three as if they were timelines is wrong; so is
    // treating all three as flat media. Classify first, then decide.
    function classify(item) {
        var isSeq   = safe(function () { return item.isSequence(); }, false);
        var isMulti = safe(function () { return item.isMulticamClip(); }, false);
        var isMerged= safe(function () { return item.isMergedClip(); }, false);

        if (isBin(item)) { return 'bin'; }
        if (isMulti)  { return 'multicam'; }
        if (isMerged) { return 'merged'; }
        if (isSeq)    { return 'sequence'; }
        return 'media';
    }

    /*
     * Media duration in seconds, or null when it cannot be worked out.
     *
     * getOutPoint() looks like the obvious source and is not: an in/out set on
     * the master clip moves it. Verified against a 30s file with a 5-12s master
     * in/out - getOutPoint() reported 12, while the intrinsic XMP column still
     * reported 30. Only the intrinsic column describes the file itself.
     */
    function mediaDurationSeconds(item) {
        var md = safe(function () { return String(item.getProjectMetadata()); }, '');
        if (!md) { return null; }
        var dm = md.match(/Column\.Intrinsic\.MediaDuration[^>]*>([^<]*)</);
        if (!dm) { return null; }
        var tm = md.match(/Column\.Intrinsic\.MediaTimebase[^>]*>\s*([0-9.]+)/);
        var fps = tm ? parseFloat(tm[1]) : 0;
        if (!(fps > 0)) { return null; }

        // HH:MM:SS:FF, or HH;MM;SS;FF for drop-frame.
        var parts = String(dm[1]).replace(/;/g, ':').split(':');
        if (parts.length < 4) { return null; }
        var h = parseInt(parts[0], 10), m = parseInt(parts[1], 10),
            s = parseInt(parts[2], 10), f = parseInt(parts[3], 10);
        if (isNaN(h) || isNaN(m) || isNaN(s) || isNaN(f)) { return null; }

        // Timecode counts whole frames each second, so the frame total uses the
        // rounded rate; dividing by the real rate turns it back into seconds.
        var frames = ((h * 60 + m) * 60 + s) * Math.round(fps) + f;
        var secs = frames / fps;
        return (secs > 0) ? secs : null;
    }

    function describeItem(item) {
        var kind = classify(item);
        var mediaPath = safe(function () {
            var p = item.getMediaPath();
            return (p && p !== '0' && p !== 0) ? String(p) : '';
        }, '');
        var proxyPath = safe(function () {
            // Documented to return the literal number 0 when there is no proxy.
            var p = item.getProxyPath();
            return (p && p !== 0 && p !== '0') ? String(p) : '';
        }, '');

        return {
            nodeId:      safe(function () { return String(item.nodeId); }, ''),
            name:        safe(function () { return String(item.name); }, '(unnamed)'),
            treePath:    safe(function () { return String(item.treePath); }, ''),
            type:        itemTypeName(item),
            kind:        kind,
            mediaPath:   mediaPath,
            proxyPath:   proxyPath,
            hasProxy:    safe(function () { return !!item.hasProxy(); }, false),
            canProxy:    safe(function () { return !!item.canProxy(); }, false),
            isOffline:   safe(function () { return !!item.isOffline(); }, false),
            canRelink:   safe(function () { return !!item.canChangeMediaPath(); }, false),
            // Only footage has a duration worth reading, and the metadata call
            // is not free on a large project - skip it for bins and sequences.
            mediaDurationSec: mediaPath ? mediaDurationSeconds(item) : null
        };
    }

    // Walk rootItem depth-first. Bins are recorded (we need their tree shape for
    // the "Premiere bins" data structure mode) but are not media.
    function walkTree(item, out, depth) {
        var children = safe(function () { return item.children; }, null);
        if (!children) { return; }
        var n = safe(function () { return children.numItems; }, 0);
        var i, child;
        for (i = 0; i < n; i++) {
            child = safe(function () { return children[i]; }, null);
            if (!child) { continue; }
            var d = describeItem(child);
            d.depth = depth;
            out.push(d);
            if (isBin(child)) {
                walkTree(child, out, depth + 1);
            }
        }
    }

    function allSequences() {
        var out = [], i;
        var seqs = app.project.sequences;
        var n = safe(function () { return seqs.numSequences; }, 0);
        for (i = 0; i < n; i++) {
            var s = safe(function () { return seqs[i]; }, null);
            if (!s) { continue; }
            out.push(s);
        }
        return out;
    }

    // nodeId of a sequence's ProjectItem -> the Sequence object, so a nested
    // sequence found on a track can be resolved back to a timeline we can walk.
    // Note: Premiere keeps internal sequences with no projectItem; those are
    // skipped here and can never be a nesting target from a user timeline.
    function sequenceIndex() {
        var map = {}, byName = {}, list = allSequences(), i;
        for (i = 0; i < list.length; i++) {
            var s = list[i];
            var pi = safe(function () { return s.projectItem; }, null);
            if (pi) {
                var nid = safe(function () { return String(pi.nodeId); }, '');
                if (nid) { map[nid] = s; }
            }
            var nm = safe(function () { return String(s.name); }, '');
            if (nm && !byName[nm]) { byName[nm] = s; }
        }
        return { byNodeId: map, byName: byName };
    }

    /* ------------------------------------------------- the dependency walk */

    /*
     * Breadth-first over sequences; depth-first would blow the ExtendScript
     * stack on deeply nested projects.
     *
     * Every project item reachable from the chosen sequences is marked used.
     * Anything we cannot resolve is pushed to `unresolved` rather than dropped
     * silently - a consolidation tool that quietly omits media is worse than
     * one that refuses to run.
     *
     * This runs as a RESUMABLE JOB rather than one long call. On a 1,700-item
     * project a single pass takes minutes, during which the panel can neither
     * show progress nor be cancelled. The panel drives collectStep() in a loop
     * instead and reports as it goes.
     */

    var job = null;   // survives between evalScript calls

    function jobMarkUsed(nodeId, viaName) {
        if (!nodeId) { return false; }
        var isNew = !job.used[nodeId];
        job.used[nodeId] = true;
        if (!job.usedBy[nodeId]) { job.usedBy[nodeId] = []; }
        var j, seen = false;
        for (j = 0; j < job.usedBy[nodeId].length; j++) {
            if (job.usedBy[nodeId][j] === viaName) { seen = true; break; }
        }
        if (!seen) { job.usedBy[nodeId].push(viaName); }
        return isNew;
    }

    /*
     * Record how much of a clip's SOURCE is actually used.
     *
     * TrackItem.inPoint/outPoint are relative to the source, not the timeline,
     * so they stay meaningful regardless of where the clip sits or how many
     * times it is used. The union across every instance is what a trim or an
     * in-to-out transcode needs.
     *
     * The union deliberately produces ONE range per source file rather than a
     * segment per instance: one output per source keeps relinking possible.
     * A clip used at 0-2s and again at 50-52s therefore keeps 0-52s. That is
     * wasteful in the pathological case and correct in every case, which is the
     * right trade for an archive.
     *
     * Not handled: time remapping can consume source outside inPoint..outPoint.
     * Handles absorb small amounts; large remaps are a reason to keep more.
     */
    function jobRecordRange(pi, clip) {
        var nodeId = safe(function () { return String(pi.nodeId); }, '');
        if (!nodeId) { return; }

        var inSec  = safe(function () { return Number(clip.inPoint.seconds); }, null);
        var outSec = safe(function () { return Number(clip.outPoint.seconds); }, null);
        if (inSec === null || outSec === null || isNaN(inSec) || isNaN(outSec)) { return; }
        if (outSec < inSec) { var t = inSec; inSec = outSec; outSec = t; }

        var r = job.ranges[nodeId];
        if (!r) {
            job.ranges[nodeId] = { inSec: inSec, outSec: outSec, instances: 1 };
            return;
        }
        if (inSec  < r.inSec)  { r.inSec  = inSec; }
        if (outSec > r.outSec) { r.outSec = outSec; }
        r.instances++;
    }

    function jobHandleItem(pi, viaName) {
        if (!pi) { return; }
        var nodeId = safe(function () { return String(pi.nodeId); }, '');
        var name   = safe(function () { return String(pi.name); }, '(unnamed)');
        var isNew  = jobMarkUsed(nodeId, viaName);
        if (!isNew) { return; }   // already expanded; avoids cycles

        var kind = classify(pi);

        if (kind === 'sequence') {
            var nested = job.idx.byNodeId[nodeId];
            if (!nested) {
                nested = job.idx.byName[name] || null;
                if (nested) {
                    job.warnings.push('Nested sequence "' + name + '" was matched ' +
                        'by name, not id - verify it resolved to the right timeline.');
                }
            }
            if (nested) {
                job.queue.push({ seq: nested, via: viaName + ' > ' + name });
            } else {
                job.unresolved.push({
                    nodeId: nodeId, name: name, kind: kind,
                    reason: 'Nested sequence could not be resolved to a timeline; ' +
                            'its contents were NOT scanned.'
                });
            }
            return;
        }

        if (kind === 'multicam' || kind === 'merged') {
            /*
             * A multicam clip IS backed by a real Sequence that Premiere exposes
             * in app.project.sequences, so this lookup normally succeeds and the
             * angles are collected - verified on a real project where 171 of 188
             * files for one timeline arrived this way.
             *
             * A merged clip may not be sequence-backed. If the lookup fails the
             * item is reported rather than silently skipped.
             */
            var backing = job.idx.byNodeId[nodeId] || null;
            if (backing) {
                job.queue.push({ seq: backing, via: viaName + ' > ' + name });
            } else {
                job.unresolved.push({
                    nodeId: nodeId, name: name, kind: kind,
                    reason: 'Premiere exposes no API to enumerate the source clips of this ' +
                            kind + ' clip, and it has no backing sequence. Its components are ' +
                            'NOT included automatically - add them by hand, and do not delete ' +
                            'unused items on this run.'
                });
            }
            return;
        }

        // Plain media. Nothing further to expand; the Node side resolves the
        // path (including image-sequence expansion) and the size.
    }

    function collectBegin(selectedSequenceIds) {
        var idx = sequenceIndex();
        var wanted = {}, i;
        for (i = 0; i < selectedSequenceIds.length; i++) {
            wanted[selectedSequenceIds[i]] = true;
        }

        job = {
            idx: idx,
            queue: [],
            visitedSeq: {},
            used: {},
            usedBy: {},
            unresolved: [],
            warnings: [],
            order: [],
            ranges: {},
            guard: 0,
            cancelled: false,
            itemStack: [{ item: app.project.rootItem, depth: 0 }],
            items: []
        };

        var seqs = allSequences();
        for (i = 0; i < seqs.length; i++) {
            var sid = safe(function () { return String(seqs[i].sequenceID); }, '');
            if (wanted[sid]) { job.queue.push({ seq: seqs[i], via: 'selected' }); }
        }
        return job.queue.length;
    }

    /* Walk one sequence off the queue. Returns true while there is more to do. */
    function collectStep() {
        if (!job || job.cancelled) { return false; }
        if (!job.queue.length) { return false; }
        if (++job.guard > 5000) {
            job.warnings.push('Aborted traversal after 5000 sequences - probable cycle.');
            return false;
        }

        var jobItem = job.queue.shift();
        var seq = jobItem.seq;
        var seqId = safe(function () { return String(seq.sequenceID); }, '');
        if (seqId && job.visitedSeq[seqId]) { return job.queue.length > 0; }
        if (seqId) { job.visitedSeq[seqId] = true; }

        var seqName = safe(function () { return String(seq.name); }, '(unnamed sequence)');
        job.order.push({ id: seqId, name: seqName, via: jobItem.via });

        var seqPi = safe(function () { return seq.projectItem; }, null);
        if (seqPi) {
            jobMarkUsed(safe(function () { return String(seqPi.nodeId); }, ''), jobItem.via);
        }

        var groups = [
            safe(function () { return seq.videoTracks; }, null),
            safe(function () { return seq.audioTracks; }, null)
        ];

        var g, t, c;
        for (g = 0; g < groups.length; g++) {
            var tracks = groups[g];
            if (!tracks) { continue; }
            var numTracks = safe(function () { return tracks.numTracks; }, 0);
            for (t = 0; t < numTracks; t++) {
                var track = safe(function () { return tracks[t]; }, null);
                if (!track) { continue; }
                var clips = safe(function () { return track.clips; }, null);
                if (!clips) { continue; }
                var numClips = safe(function () { return clips.numItems; }, 0);
                for (c = 0; c < numClips; c++) {
                    var clip = safe(function () { return clips[c]; }, null);
                    if (!clip) { continue; }
                    // Titles, graphics and adjustment layers legitimately have
                    // no projectItem - not an error, just nothing to copy.
                    var pi = safe(function () { return clip.projectItem; }, null);
                    if (pi) {
                        jobRecordRange(pi, clip);
                        jobHandleItem(pi, seqName);
                    }
                }
            }
        }
        return job.queue.length > 0;
    }

    /* Walk up to `budget` project items. Returns true while there is more. */
    function itemsStep(budget) {
        if (!job || job.cancelled) { return false; }
        var processed = 0;
        while (job.itemStack.length && processed < budget) {
            var frame = job.itemStack[job.itemStack.length - 1];
            var children = safe(function () { return frame.item.children; }, null);
            if (!children) { job.itemStack.pop(); continue; }
            if (frame.i === undefined) { frame.i = 0; frame.n = safe(function () { return children.numItems; }, 0); }
            if (frame.i >= frame.n) { job.itemStack.pop(); continue; }

            var child = safe(function () { return children[frame.i]; }, null);
            frame.i++;
            processed++;
            if (!child) { continue; }

            var d = describeItem(child);
            d.depth = frame.depth;
            job.items.push(d);
            if (isBin(child)) {
                job.itemStack.push({ item: child, depth: frame.depth + 1 });
            }
        }
        return job.itemStack.length > 0;
    }

    function collectResult() {
        var i;
        for (i = 0; i < job.items.length; i++) {
            var nid = job.items[i].nodeId;
            job.items[i].used = !!job.used[nid];
            job.items[i].usedBy = job.usedBy[nid] || [];
            var r = job.ranges[nid];
            if (r) {
                job.items[i].usedIn = r.inSec;
                job.items[i].usedOut = r.outSec;
                job.items[i].usedInstances = r.instances;
            }
        }
        return {
            items: job.items,
            sequencesTraversed: job.order,
            unresolved: job.unresolved,
            warnings: job.warnings
        };
    }

    /* Run the whole job in one call - kept for scripting and small projects. */
    function collect(selectedSequenceIds) {
        collectBegin(selectedSequenceIds);
        while (itemsStep(100000)) { /* all items */ }
        while (collectStep()) { /* all sequences */ }
        return collectResult();
    }

    /* nodeId -> live ProjectItem, for every item in the project. */
    function buildItemIndex() {
        var byId = {}, bins = [];
        var stack = [app.project.rootItem];
        while (stack.length) {
            var it = stack.pop();
            var ch = safe(function () { return it.children; }, null);
            if (!ch) { continue; }
            var n = safe(function () { return ch.numItems; }, 0);
            for (var k = 0; k < n; k++) {
                var c = safe(function () { return ch[k]; }, null);
                if (!c) { continue; }
                var nid = safe(function () { return String(c.nodeId); }, '');
                if (nid) { byId[nid] = c; }
                if (isBin(c)) {
                    bins.push({ item: c, nodeId: nid,
                                hadChildren: safe(function () { return c.children.numItems; }, 0) });
                    stack.push(c);
                }
            }
        }
        return { byId: byId, bins: bins };
    }

    /* Pull a flat list of quoted strings out of a JSON array, ES3-style. */
    function parseStringArray(json) {
        var out = [], re = /"((?:[^"\\]|\\.)*)"/g, m;
        while ((m = re.exec(json)) !== null) {
            out.push(m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\'));
        }
        return out;
    }

    /*
     * createBin() will happily make a SECOND bin with a name that already
     * exists, so re-running the process, or running it on a project that
     * already has a "Multi-Part Media" bin, would produce duplicates. Always
     * look before creating.
     */
    function findOrCreateBin(parent, name) {
        var ch = safe(function () { return parent.children; }, null);
        if (ch) {
            var n = safe(function () { return ch.numItems; }, 0);
            for (var i = 0; i < n; i++) {
                var c = safe(function () { return ch[i]; }, null);
                if (c && isBin(c) && safe(function () { return String(c.name); }, '') === name) {
                    return c;
                }
            }
        }
        return safe(function () { return parent.createBin(name); }, null);
    }

    /*
     * ExtendScript has no way to delete a clip ProjectItem - there is deleteBin()
     * and Project.deleteSequence(), and nothing else. The workaround, verified on
     * 26.3.2: move the items into a throwaway bin and delete the bin, which takes
     * its contents with it.
     */
    function deleteItemsViaBin(items) {
        if (!items.length) { return 0; }
        var bin = safe(function () {
            return app.project.rootItem.createBin('__CONSOLIDATOR_DELETE__');
        }, null);
        if (!bin) { return -1; }

        var moved = 0, i;
        for (i = 0; i < items.length; i++) {
            var it = items[i];
            var ok2 = safe(function () { it.moveBin(bin); return true; }, false);
            if (ok2) { moved++; }
        }
        safe(function () { bin.deleteBin(); return true; }, false);
        return moved;
    }

    /*
     * Everything in this file acts on app.project - the ACTIVE project. If the
     * user switched projects between the analysis and the process run, acting
     * on the active one would consolidate the wrong project. Callers pass the
     * path they analysed and we refuse to proceed if it no longer matches.
     */
    function assertActiveProject(expectedPath) {
        if (!expectedPath) { return null; }   // caller opted out
        var actual = safe(function () { return String(app.project.path); }, '');
        if (actual !== expectedPath) {
            return 'Active project changed since the analysis ran.\n' +
                   'Expected: ' + expectedPath + '\n' +
                   'Active:   ' + (actual || '(none)') + '\n' +
                   'Nothing was modified. Re-run the analysis on the project you want.';
        }
        return null;
    }

    function parseSelection(selectedIdsJson) {
        var selected = [], z;
        if (selectedIdsJson === 'ALL' || !selectedIdsJson) {
            var all = allSequences();
            for (z = 0; z < all.length; z++) {
                selected.push(safe(function () { return String(all[z].sequenceID); }, ''));
            }
            return selected;
        }
        // Minimal ES3 parse of a flat string array - no JSON here.
        var body = selectedIdsJson.replace(/^\s*\[/, '').replace(/\]\s*$/, '');
        var parts = body.split(',');
        for (var q = 0; q < parts.length; q++) {
            var v = parts[q].replace(/^\s*"?/, '').replace(/"?\s*$/, '');
            if (v) { selected.push(v); }
        }
        return selected;
    }

    function assembleAnalysis(selected) {
        var res = collectResult();
        return {
            project: {
                name: safe(function () { return String(app.project.name); }, ''),
                path: safe(function () { return String(app.project.path); }, '')
            },
            selectedSequenceIds: selected,
            sequencesTraversed: res.sequencesTraversed,
            items: res.items,
            unresolved: res.unresolved,
            warnings: res.warnings
        };
    }

    /* ----------------------------------------------------------- API surface */

    return {

        /*
         * Reports which of the methods we depend on actually exist on this
         * build. Answers spec section 7 question 1 empirically instead of
         * trusting the docs - run this before anything else on a new Premiere
         * version.
         */
        probeApi: function () {
            try {
                var report = {
                    hostVersion: safe(function () { return String(app.version); }, '?'),
                    build: safe(function () { return String(app.build); }, '?'),
                    projectOpen: safe(function () { return !!app.project; }, false),
                    methods: {},
                    notes: []
                };

                var probeItem = null;
                var found = [];
                var i;
                walkTree(app.project.rootItem, found, 0);

                // Find a live media item to probe against.
                (function () {
                    var stack = [app.project.rootItem];
                    while (stack.length) {
                        var it = stack.pop();
                        var ch = safe(function () { return it.children; }, null);
                        if (!ch) { continue; }
                        var n = safe(function () { return ch.numItems; }, 0);
                        for (var k = 0; k < n; k++) {
                            var c = safe(function () { return ch[k]; }, null);
                            if (!c) { continue; }
                            if (isBin(c)) { stack.push(c); }
                            else if (!probeItem && classify(c) === 'media') { probeItem = c; }
                        }
                    }
                })();

                var itemMethods = ['getMediaPath', 'getProxyPath', 'hasProxy', 'canProxy',
                                   'attachProxy', 'changeMediaPath', 'canChangeMediaPath',
                                   'isSequence', 'isMulticamClip', 'isMergedClip',
                                   'isOffline', 'refreshMedia', 'createBin', 'moveBin',
                                   'getFootageInterpretation', 'findItemsMatchingMediaPath',
                                   'getProjectMetadata', 'getXMPMetadata', 'select',
                                   'setOffline', 'videoComponents'];
                var target = probeItem || app.project.rootItem;
                for (i = 0; i < itemMethods.length; i++) {
                    var m = itemMethods[i];
                    report.methods['ProjectItem.' + m] =
                        (typeof target[m] === 'function') ? 'present' : 'MISSING';
                }
                report.methods['ProjectItem.type_raw'] =
                    safe(function () { return String(typeof target.type) + ':' + String(target.type); }, '?');

                var projMethods = ['saveAs', 'save', 'consolidateDuplicates',
                                   'importFiles', 'getInsertionBin', 'exportFinalCutProXML',
                                   'closeDocument'];
                for (i = 0; i < projMethods.length; i++) {
                    report.methods['Project.' + projMethods[i]] =
                        (typeof app.project[projMethods[i]] === 'function') ? 'present' : 'MISSING';
                }

                var seqs = allSequences();
                if (seqs.length) {
                    var s0 = seqs[0];
                    report.methods['Sequence.projectItem'] =
                        safe(function () { return s0.projectItem ? 'present' : 'null'; }, 'THREW');
                    report.methods['Sequence.sequenceID'] =
                        safe(function () { return String(s0.sequenceID); }, 'THREW');
                    var vt = safe(function () { return s0.videoTracks; }, null);
                    report.methods['Track.numTracks'] =
                        vt ? String(safe(function () { return vt.numTracks; }, 'THREW')) : 'no tracks';
                } else {
                    report.notes.push('No sequences in project - sequence probes skipped.');
                }

                report.methods['app.encoder'] = (typeof app.encoder === 'object') ? 'present' : 'MISSING';
                report.itemCount = found.length;
                report.sequenceCount = seqs.length;
                if (!probeItem) {
                    report.notes.push('No plain media item found - ProjectItem probes ran ' +
                                      'against rootItem and are less meaningful.');
                }
                return ok(report);
            } catch (e) { return err(e); }
        },

        /*
         * The sequences currently selected in Premiere's own project panel.
         *
         * The picker lists every sequence in the project, which on a real job
         * means scrolling 134 of them to tick four. Selecting them in the bin
         * where they already live is the natural gesture, so read that instead.
         *
         * Two traps, both hit while building this:
         *
         * 1. More than one project can be open, and getProjectViewIDs() returns
         *    a view per project. Reading the wrong one would silently pick
         *    sequences from a project we are not consolidating. Every candidate
         *    is therefore checked against a nodeId map built from THIS
         *    project's sequences - membership is enforced by the map, so an
         *    item from another project cannot get through even if a view slips
         *    past the project check.
         *
         * 2. The selection survives the panel taking focus (verified), so the
         *    button can be clicked without the user losing what they picked.
         */
        getPanelSelection: function () {
            try {
                if (!app.project) { return err(new Error('No project is open.')); }

                // nodeId -> sequenceID, for the active project only.
                var seqs = allSequences(), byNode = {}, i, n = 0;
                for (i = 0; i < seqs.length; i++) {
                    var sq = seqs[i];
                    var pi = safe(function () { return sq.projectItem; }, null);
                    if (!pi) { continue; }
                    var nid = safe(function () { return String(pi.nodeId); }, '');
                    var sid = safe(function () { return String(sq.sequenceID); }, '');
                    if (nid && sid) { byNode[nid] = sid; n++; }
                }

                /*
                 * Identify the project by documentID, not by path.
                 *
                 * nodeIds are per-project and DO collide across projects -
                 * two open projects both reported rootNodeId 000f4240 - so a
                 * nodeId is not proof of ownership and the map above cannot be
                 * relied on to keep another project's items out. Matching the
                 * view to the project is the real guard. Path is no good for
                 * it either: two unsaved projects both have an empty path.
                 */
                var activeId = safe(function () { return String(app.project.documentID); }, '');
                var activePath = safe(function () { return String(app.project.path); }, '');

                function isActiveProject(pj) {
                    if (!pj) { return false; }
                    var pid = safe(function () { return String(pj.documentID); }, '');
                    if (activeId && pid) { return pid === activeId; }
                    // Older builds without documentID: fall back to path, and
                    // refuse the match when it is empty and so proves nothing.
                    var ppath = safe(function () { return String(pj.path); }, '');
                    return !!activePath && ppath === activePath;
                }

                var candidates = [], seenNode = {};

                function offer(list) {
                    if (!list) { return; }
                    for (var k = 0; k < list.length; k++) {
                        var it = list[k];
                        if (!it) { continue; }
                        var id = safe(function () { return String(it.nodeId); }, '');
                        if (id && seenNode[id]) { continue; }
                        if (id) { seenNode[id] = true; }
                        candidates.push(it);
                    }
                }

                // Views belonging to the active project.
                var viewIds = safe(function () { return app.getProjectViewIDs(); }, null);
                if (viewIds) {
                    for (i = 0; i < viewIds.length; i++) {
                        var vid = viewIds[i];
                        var vp = safe(function () { return app.getProjectFromViewID(vid); }, null);
                        if (!isActiveProject(vp)) { continue; }
                        offer(safe(function () { return app.getProjectViewSelection(vid); }, null));
                    }
                }
                /*
                 * A bin opened in its own tab is not always one of those views,
                 * so fall back to the current view - but only with a single
                 * project open. That selection carries no project of its own to
                 * check, and with two projects open a wrong guess ticks
                 * sequences from a project nobody asked about.
                 */
                var openProjects = safe(function () { return app.projects.numProjects; }, 1);
                if (openProjects <= 1) {
                    offer(safe(function () { return app.getCurrentProjectViewSelection(); }, null));
                }

                var foundIds = [], seenSeq = {}, ignored = [], ignoredCount = 0;
                var bins = 0, guard = 0;
                var stack = [], c;
                for (i = 0; i < candidates.length; i++) { stack.push(candidates[i]); }

                while (stack.length && guard < 20000) {
                    guard++;
                    c = stack.pop();
                    var cid = safe(function () { return String(c.nodeId); }, '');
                    var cname = safe(function () { return String(c.name); }, '(unnamed)');

                    if (byNode[cid]) {
                        if (!seenSeq[byNode[cid]]) {
                            seenSeq[byNode[cid]] = true;
                            foundIds.push(byNode[cid]);
                        }
                        continue;
                    }
                    if (isBin(c)) {
                        bins++;
                        var kids = safe(function () { return c.children; }, null);
                        var kn = kids ? safe(function () { return kids.numItems; }, 0) : 0;
                        for (var j = 0; j < kn; j++) {
                            var kid = safe(function () { return kids[j]; }, null);
                            if (kid) { stack.push(kid); }
                        }
                        continue;
                    }
                    ignoredCount++;
                    // Keep a sample for the message, not the whole list.
                    if (ignored.length < 8) { ignored.push(cname); }
                }

                return ok({
                    sequenceIds: foundIds,
                    selectionCount: candidates.length,
                    binsExpanded: bins,
                    ignored: ignored,
                    ignoredCount: ignoredCount,
                    projectSequences: n
                });
            } catch (e) { return err(e); }
        },

        /* Lightweight: project identity plus the sequence picker contents. */
        getProjectInfo: function () {
            try {
                if (!app.project) { return err(new Error('No project is open.')); }
                var seqs = allSequences(), i, out = [];
                for (i = 0; i < seqs.length; i++) {
                    var s = seqs[i];
                    out.push({
                        id:   safe(function () { return String(s.sequenceID); }, ''),
                        name: safe(function () { return String(s.name); }, '(unnamed)'),
                        hasProjectItem: safe(function () { return !!s.projectItem; }, false)
                    });
                }
                var p = app.project;
                return ok({
                    name: safe(function () { return String(p.name); }, ''),
                    path: safe(function () { return String(p.path); }, ''),
                    sequences: out
                });
            } catch (e) { return err(e); }
        },

        /*
         * The Phase 1 analysis. Returns the whole project item table plus the
         * used/unused split for the chosen sequences. Written to a temp file.
         *
         * selectedIdsJson: JSON array of sequenceIDs, or "ALL".
         */
        analyze: function (selectedIdsJson) {
            try {
                if (!app.project) { return err(new Error('No project is open.')); }
                var selected = parseSelection(selectedIdsJson);
                collect(selected);
                return okViaFile(assembleAnalysis(selected), 'analysis');
            } catch (e) { return err(e); }
        },

        /*
         * Chunked analysis, for projects big enough that one blocking call is
         * unacceptable. The panel calls beginAnalysis once, then pumps
         * analysisStep() until it reports finished, then finishAnalysis().
         *
         * The work is identical to analyze(); only the call boundaries differ.
         */
        beginAnalysis: function (selectedIdsJson) {
            try {
                if (!app.project) { return err(new Error('No project is open.')); }
                var selected = parseSelection(selectedIdsJson);
                var seeded = collectBegin(selected);
                job.selected = selected;
                return ok({ phase: 'items', seededSequences: seeded });
            } catch (e) { return err(e); }
        },

        /*
         * One slice of work. Items are walked in batches; sequences one at a
         * time, because a sequence is the natural unit and its name is what the
         * user wants to see. Returns enough to drive a progress bar.
         */
        analysisStep: function () {
            try {
                if (!job) { return err(new Error('No analysis in progress.')); }
                if (job.cancelled) { return ok({ finished: true, cancelled: true }); }

                /*
                 * Each step is TIME-boxed rather than count-boxed, so the panel
                 * updates at a steady ~2-3 times a second whether a project has
                 * 500 trivial sequences or three enormous ones. A fixed batch
                 * size gets one or the other wrong.
                 *
                 * A single sequence cannot be interrupted part-way, so one very
                 * large timeline can still overrun the budget - its name is on
                 * screen while it does.
                 */
                var STEP_BUDGET_MS = 400;
                var began = (new Date()).getTime();

                if (job.itemStack.length) {
                    while (job.itemStack.length &&
                           (new Date()).getTime() - began < STEP_BUDGET_MS) {
                        itemsStep(200);
                    }
                    if (job.itemStack.length) {
                        return ok({
                            phase: 'items',
                            itemsSeen: job.items.length,
                            finished: false,
                            label: 'Reading project items - ' + job.items.length
                        });
                    }
                    // Stack just emptied - fall through into the sequence phase
                    // rather than spending a round trip saying nothing.
                }

                // Name the sequence BEFORE walking it, so the label says what is
                // being worked on rather than what just finished.
                var current = job.queue.length
                    ? safe(function () { return String(job.queue[0].seq.name); }, '')
                    : '';

                var moreSeq = collectStep();
                while (moreSeq && (new Date()).getTime() - began < STEP_BUDGET_MS) {
                    moreSeq = collectStep();
                }

                return ok({
                    phase: 'sequences',
                    itemsSeen: job.items.length,
                    sequencesWalked: job.order.length,
                    queued: job.queue.length,
                    current: current,
                    finished: !moreSeq,
                    label: current
                        ? 'Walking ' + current
                        : 'Walked ' + job.order.length + ' sequences'
                });
            } catch (e) { return err(e); }
        },

        finishAnalysis: function () {
            try {
                if (!job) { return err(new Error('No analysis in progress.')); }
                var payload = assembleAnalysis(job.selected || []);
                job = null;
                return okViaFile(payload, 'analysis');
            } catch (e) { return err(e); }
        },

        cancelAnalysis: function () {
            try {
                if (job) { job.cancelled = true; job = null; }
                return ok({ cancelled: true });
            } catch (e) { return err(e); }
        },

        /*
         * Save the open project to the output folder BEFORE any relinking, so
         * the user's original .prproj on disk is never rewritten with the new
         * media paths.
         *
         * expectedPath guards against the active project having changed since
         * the analysis ran - without it, switching projects mid-run would
         * saveAs and relink the WRONG project.
         */
        saveProjectCopyTo: function (newProjectPath, expectedPath) {
            try {
                var guardErr = assertActiveProject(expectedPath);
                if (guardErr) { return err(new Error(guardErr)); }
                app.project.saveAs(newProjectPath);
                return ok({
                    path: safe(function () { return String(app.project.path); }, newProjectPath)
                });
            } catch (e) { return err(e); }
        },

        /*
         * Relink. mapJson is [{"nodeId":"..","newPath":".."}, ...] serialised by
         * the panel; parsed here with a small tolerant scanner because
         * ExtendScript has no JSON.
         */
        relink: function (mapJson, expectedPath) {
            try {
                var guardErr = assertActiveProject(expectedPath);
                if (guardErr) { return err(new Error(guardErr)); }

                var pairs = [];
                var re = /\{\s*"nodeId"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,\s*"newPath"\s*:\s*"((?:[^"\\]|\\.)*)"\s*\}/g;
                var m;
                while ((m = re.exec(mapJson)) !== null) {
                    pairs.push({
                        nodeId: m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\'),
                        newPath: m[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\')
                    });
                }

                // nodeId -> live ProjectItem
                var byId = {};
                (function () {
                    var stack = [app.project.rootItem];
                    while (stack.length) {
                        var it = stack.pop();
                        var ch = safe(function () { return it.children; }, null);
                        if (!ch) { continue; }
                        var n = safe(function () { return ch.numItems; }, 0);
                        for (var k = 0; k < n; k++) {
                            var c = safe(function () { return ch[k]; }, null);
                            if (!c) { continue; }
                            var nid = safe(function () { return String(c.nodeId); }, '');
                            if (nid) { byId[nid] = c; }
                            if (isBin(c)) { stack.push(c); }
                        }
                    }
                })();

                var results = [], i;
                for (i = 0; i < pairs.length; i++) {
                    var p = pairs[i];
                    var item = byId[p.nodeId];
                    if (!item) {
                        results.push({ nodeId: p.nodeId, ok: false, error: 'Item not found in project' });
                        continue;
                    }
                    if (!safe(function () { return item.canChangeMediaPath(); }, false)) {
                        results.push({
                            nodeId: p.nodeId, ok: false,
                            name: safe(function () { return String(item.name); }, ''),
                            error: 'Premiere reports this item cannot be relinked'
                        });
                        continue;
                    }
                    var rc = safe(function () { return item.changeMediaPath(p.newPath); }, -1);
                    results.push({
                        nodeId: p.nodeId,
                        name: safe(function () { return String(item.name); }, ''),
                        ok: (rc === 0 || rc === true),
                        code: rc
                    });
                }
                return okViaFile({ results: results }, 'relink');
            } catch (e) { return err(e); }
        },

        /*
         * Actually remove unused items from the consolidated copy.
         *
         * Without this, an item excluded from the copy stays in the project
         * pointing at its ORIGINAL path - so the archive has a dangling
         * external reference and goes offline on another machine.
         *
         * Only ever called after saveAs, so this edits the copy, never the
         * user's original project.
         */
        removeUnusedItems: function (nodeIdsJson, expectedPath) {
            try {
                var guardErr = assertActiveProject(expectedPath);
                if (guardErr) { return err(new Error(guardErr)); }

                var ids = parseStringArray(nodeIdsJson);
                var idx = buildItemIndex();
                var seqIdx = sequenceIndex();

                var clips = [], sequencesRemoved = 0, notFound = 0, i;

                for (i = 0; i < ids.length; i++) {
                    var item = idx.byId[ids[i]];
                    if (!item) { notFound++; continue; }
                    if (isBin(item)) { continue; }   // bins handled below

                    // A sequence has its own delete call; using the bin trick on
                    // one can leave the timeline behind.
                    var asSeq = seqIdx.byNodeId[ids[i]];
                    if (asSeq) {
                        var done = safe(function () {
                            app.project.deleteSequence(asSeq); return true;
                        }, false);
                        if (done) { sequencesRemoved++; }
                        continue;
                    }
                    clips.push(item);
                }

                var clipsRemoved = deleteItemsViaBin(clips);

                /*
                 * Tidy up bins left empty by the removal - but only ones that
                 * actually had contents before, so a deliberately empty
                 * organisational bin is left alone.
                 */
                var binsRemoved = 0;
                var pass, changed = true, guard = 0;
                while (changed && guard++ < 20) {
                    changed = false;
                    var fresh = buildItemIndex();
                    for (pass = 0; pass < idx.bins.length; pass++) {
                        var rec = idx.bins[pass];
                        if (!rec.hadChildren || rec.removed) { continue; }
                        var live = fresh.byId[rec.nodeId];
                        if (!live) { rec.removed = true; continue; }
                        var count = safe(function () { return live.children.numItems; }, -1);
                        if (count === 0) {
                            if (safe(function () { live.deleteBin(); return true; }, false)) {
                                rec.removed = true;
                                binsRemoved++;
                                changed = true;
                            }
                        }
                    }
                }

                return ok({
                    requested: ids.length,
                    clipsRemoved: clipsRemoved,
                    sequencesRemoved: sequencesRemoved,
                    emptyBinsRemoved: binsRemoved,
                    notFound: notFound
                });
            } catch (e) { return err(e); }
        },

        /*
         * Group multi-part items into sub-bins.
         *
         * "Multi-part" means one project item backed by more than one file:
         * image sequences, multicam clips and merged clips. In a consolidated
         * project these are the items most likely to confuse someone opening
         * the archive later, so they get their own corner of the panel.
         *
         * groupsJson: [{"nodeId":"..","group":"Image Sequences"}, ...]
         */
        organiseMultiPart: function (groupsJson, parentBinName, expectedPath) {
            try {
                var guardErr = assertActiveProject(expectedPath);
                if (guardErr) { return err(new Error(guardErr)); }

                var pairs = [];
                var re = /\{\s*"nodeId"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,\s*"group"\s*:\s*"((?:[^"\\]|\\.)*)"\s*\}/g;
                var m;
                while ((m = re.exec(groupsJson)) !== null) {
                    pairs.push({ nodeId: m[1], group: m[2] });
                }
                if (!pairs.length) { return ok({ moved: 0, groups: [] }); }

                var idx = buildItemIndex();
                var parent = findOrCreateBin(app.project.rootItem,
                                             parentBinName || 'Multi-Part Media');
                if (!parent) { return err(new Error('Could not create the parent bin.')); }

                var subBins = {}, moved = 0, failed = [], i;
                for (i = 0; i < pairs.length; i++) {
                    var p = pairs[i];
                    var item = idx.byId[p.nodeId];
                    if (!item) { failed.push({ nodeId: p.nodeId, why: 'not found' }); continue; }

                    if (!subBins[p.group]) {
                        subBins[p.group] = findOrCreateBin(parent, p.group);
                    }
                    var target = subBins[p.group];
                    if (!target) { failed.push({ nodeId: p.nodeId, why: 'sub-bin failed' }); continue; }

                    var okMove = safe(function () { item.moveBin(target); return true; }, false);
                    if (okMove) { moved++; } else { failed.push({ nodeId: p.nodeId, why: 'move failed' }); }
                }

                var groupNames = [];
                for (var g in subBins) {
                    if (subBins.hasOwnProperty(g) && subBins[g]) { groupNames.push(g); }
                }

                return ok({ moved: moved, groups: groupNames, failed: failed,
                            parentBin: parentBinName || 'Multi-Part Media' });
            } catch (e) { return err(e); }
        },

        /*
         * Re-point proxy attachments at the copied proxy files.
         *
         * A proxy is NOT relinked with changeMediaPath() - that repoints the
         * full-resolution media. attachProxy(path, 0) attaches as proxy;
         * the second argument is 1 for hi-res.
         *
         * pairsJson: [{"nodeId":"..","proxyPath":".."}, ...]
         */
        attachProxies: function (pairsJson, expectedPath) {
            try {
                var guardErr = assertActiveProject(expectedPath);
                if (guardErr) { return err(new Error(guardErr)); }

                var pairs = [];
                var re = /\{\s*"nodeId"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,\s*"proxyPath"\s*:\s*"((?:[^"\\]|\\.)*)"\s*\}/g;
                var m;
                while ((m = re.exec(pairsJson)) !== null) {
                    pairs.push({
                        nodeId: m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\'),
                        proxyPath: m[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\')
                    });
                }
                if (!pairs.length) { return ok({ attached: 0, results: [] }); }

                var idx = buildItemIndex();
                var results = [], attached = 0, i;

                for (i = 0; i < pairs.length; i++) {
                    var p = pairs[i];
                    var item = idx.byId[p.nodeId];
                    if (!item) {
                        results.push({ nodeId: p.nodeId, ok: false, error: 'Item not found' });
                        continue;
                    }
                    if (!safe(function () { return item.canProxy(); }, false)) {
                        results.push({
                            nodeId: p.nodeId, ok: false,
                            name: safe(function () { return String(item.name); }, ''),
                            error: 'Premiere reports this item cannot take a proxy'
                        });
                        continue;
                    }
                    var rc = safe(function () { return item.attachProxy(p.proxyPath, 0); }, -1);
                    var good = (rc === 0 || rc === true);
                    if (good) { attached++; }
                    results.push({
                        nodeId: p.nodeId,
                        name: safe(function () { return String(item.name); }, ''),
                        ok: good,
                        code: rc
                    });
                }
                return okViaFile({ attached: attached, results: results }, 'proxies');
            } catch (e) { return err(e); }
        },

        /*
         * Queue transcode jobs with Adobe Media Encoder.
         *
         * Two things learned by spiking this against a real job, neither of them
         * documented, and both of which shape the design:
         *
         * 1. AME IGNORES THE EXTENSION YOU ASK FOR. Requesting "clip.mov" with a
         *    ProRes preset produced "clip.mxf", because that preset is
         *    MXF-wrapped. The output filename therefore cannot be predicted and
         *    must be discovered afterwards.
         *
         * 2. THE ENCODER EVENTS CARRY NO JOB ID and no output path - just type
         *    and timestamp - and onEncoderJobQueued arrived AFTER
         *    onEncoderJobComplete. They cannot tell you which job finished, so
         *    they are useless for tracking a batch.
         *
         * So this only QUEUES the work and hands back the job ids. The panel
         * watches the filesystem for the outputs, which is authoritative.
         *
         * jobsJson: [{"nodeId":"..","outputPath":".."}, ...]
         */
        queueTranscodes: function (jobsJson, presetPath, expectedPath) {
            try {
                var guardErr = assertActiveProject(expectedPath);
                if (guardErr) { return err(new Error(guardErr)); }

                if (!app.encoder) { return err(new Error('app.encoder is not available.')); }
                var preset = new File(presetPath);
                if (!preset.exists) {
                    return err(new Error('Preset not found: ' + presetPath));
                }

                var pairs = [];
                // Optional in/out follow the path: {"nodeId":..,"outputPath":..,"inSec":n,"outSec":n}
                var re = /\{\s*"nodeId"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,\s*"outputPath"\s*:\s*"((?:[^"\\]|\\.)*)"\s*(?:,\s*"inSec"\s*:\s*([0-9.]+)\s*,\s*"outSec"\s*:\s*([0-9.]+)\s*)?\}/g;
                var m;
                while ((m = re.exec(jobsJson)) !== null) {
                    pairs.push({
                        nodeId: m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\'),
                        outputPath: m[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\'),
                        inSec: (m[3] === undefined) ? null : parseFloat(m[3]),
                        outSec: (m[4] === undefined) ? null : parseFloat(m[4])
                    });
                }
                if (!pairs.length) { return ok({ queued: 0, jobs: [] }); }

                // Sidecar/embedded XMP off: an archive wants the media, not a
                // scattering of .xmp files beside every output.
                safe(function () { app.encoder.setSidecarXMPEnabled(0); return 1; }, 0);
                safe(function () { app.encoder.setEmbeddedXMPEnabled(0); return 1; }, 0);

                var idx = buildItemIndex();
                var out = [], queued = 0, i;

                for (i = 0; i < pairs.length; i++) {
                    var p = pairs[i];
                    var item = idx.byId[p.nodeId];
                    if (!item) {
                        out.push({ nodeId: p.nodeId, ok: false, error: 'Item not found in project' });
                        continue;
                    }
                    /*
                     * Handles: set the project item's in/out to the range we want
                     * kept, then encode ENCODE_IN_TO_OUT (1) instead of
                     * ENCODE_ENTIRE (0).
                     *
                     * This MUTATES the project item, so the previous points are
                     * restored immediately afterwards - the user's own in/out
                     * marks are theirs, and this runs before saveAs, which means
                     * a stray change would otherwise land in the archive AND be
                     * visible in the open project.
                     */
                    var ranged = (p.inSec !== null && p.outSec !== null);
                    var hadIn = null, hadOut = null;
                    if (ranged) {
                        hadIn  = safe(function () { return item.getInPoint(); }, null);
                        hadOut = safe(function () { return item.getOutPoint(); }, null);
                        ranged = safe(function () {
                            item.setInPoint(p.inSec, 4);    // 4 = all media types
                            item.setOutPoint(p.outSec, 4);
                            return true;
                        }, false);
                    }

                    // removeUponCompletion = 0 so a failed job stays visible in
                    // the AME queue for the user to inspect.
                    var workArea = ranged ? 1 : 0;   // ENCODE_IN_TO_OUT : ENCODE_ENTIRE
                    var jobId = safe(function () {
                        return app.encoder.encodeProjectItem(item, p.outputPath, presetPath,
                                                             workArea, 0);
                    }, 0);

                    if (ranged) {
                        // Put the user's in/out back exactly as they were.
                        safe(function () {
                            if (hadIn !== null) { item.setInPoint(hadIn.seconds, 4); }
                            else { item.clearInPoint(); }
                            return true;
                        }, false);
                        safe(function () {
                            if (hadOut !== null) { item.setOutPoint(hadOut.seconds, 4); }
                            else { item.clearOutPoint(); }
                            return true;
                        }, false);
                    }

                    var good = (jobId && String(jobId) !== '0');
                    if (good) { queued++; }
                    out.push({
                        nodeId: p.nodeId,
                        name: safe(function () { return String(item.name); }, ''),
                        jobId: String(jobId),
                        outputPath: p.outputPath,
                        ranged: ranged,
                        inSec: p.inSec,
                        outSec: p.outSec,
                        ok: good,
                        error: good ? '' : 'Media Encoder refused the job (returned 0)'
                    });
                }

                safe(function () { app.encoder.startBatch(); return 1; }, 0);

                return okViaFile({ queued: queued, jobs: out }, 'transcode');
            } catch (e) { return err(e); }
        },

        /*
         * Read each item's media start time. Called BEFORE relinking, so the
         * shift caused by trimming can be measured afterwards.
         */
        captureStartTimes: function (nodeIdsJson) {
            try {
                var ids = parseStringArray(nodeIdsJson);
                var idx = buildItemIndex();
                var out = [], i;
                for (i = 0; i < ids.length; i++) {
                    var item = idx.byId[ids[i]];
                    if (!item) { continue; }
                    var st = safe(function () { return Number(item.startTime().seconds); }, null);
                    if (st === null || isNaN(st)) { continue; }
                    out.push({ nodeId: ids[i], startSec: st });
                }
                return okViaFile({ startTimes: out }, 'starttimes');
            } catch (e) { return err(e); }
        },

        /*
         * Repair the timeline after media has been TRIMMED.
         *
         * changeMediaPath() does NOT adjust clip in/out points. A clip that
         * referenced 4.0s of the original still says 4.0s after relinking to a
         * file whose content now begins 3.48s later - so it shows the wrong
         * frames, or points past the end of a shorter file. Verified: without
         * this the edit is silently wrong.
         *
         * The shift is measured from Premiere itself rather than guessed from
         * what we asked for - Media Encoder rounds the cut to a frame boundary
         * (3.5s requested became 3.48s), and the in-points must follow where the
         * media ACTUALLY starts.
         *
         *     shift = newStartTime - oldStartTime
         *
         * pairsJson: [{"nodeId":"..","oldStart":n}, ...]
         */
        remapTrimmedClips: function (pairsJson, expectedPath) {
            try {
                var guardErr = assertActiveProject(expectedPath);
                if (guardErr) { return err(new Error(guardErr)); }

                var pairs = [];
                var re = /\{\s*"nodeId"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,\s*"oldStart"\s*:\s*(-?[0-9.]+)\s*\}/g;
                var m;
                while ((m = re.exec(pairsJson)) !== null) {
                    pairs.push({ nodeId: m[1], oldStart: parseFloat(m[2]) });
                }
                if (!pairs.length) { return ok({ shifted: 0, clips: 0, details: [] }); }

                var idx = buildItemIndex();
                var shifts = {}, details = [], i;

                for (i = 0; i < pairs.length; i++) {
                    var item = idx.byId[pairs[i].nodeId];
                    if (!item) { continue; }
                    var newStart = safe(function () { return Number(item.startTime().seconds); }, null);
                    if (newStart === null || isNaN(newStart)) { continue; }
                    var shift = newStart - pairs[i].oldStart;
                    // Sub-frame noise is not a trim; ignore anything trivial.
                    if (Math.abs(shift) < 0.001) { continue; }
                    shifts[pairs[i].nodeId] = shift;
                    details.push({
                        nodeId: pairs[i].nodeId,
                        name: safe(function () { return String(item.name); }, ''),
                        oldStart: pairs[i].oldStart,
                        newStart: newStart,
                        shift: shift
                    });
                }

                var clipsChanged = 0, seqs = allSequences(), s, g, t, c;
                for (s = 0; s < seqs.length; s++) {
                    var seq = seqs[s];
                    var groups = [
                        safe(function () { return seq.videoTracks; }, null),
                        safe(function () { return seq.audioTracks; }, null)
                    ];
                    for (g = 0; g < groups.length; g++) {
                        var tracks = groups[g];
                        if (!tracks) { continue; }
                        var nT = safe(function () { return tracks.numTracks; }, 0);
                        for (t = 0; t < nT; t++) {
                            var track = safe(function () { return tracks[t]; }, null);
                            if (!track) { continue; }
                            var clips = safe(function () { return track.clips; }, null);
                            if (!clips) { continue; }
                            var nC = safe(function () { return clips.numItems; }, 0);
                            for (c = 0; c < nC; c++) {
                                var clip = safe(function () { return clips[c]; }, null);
                                if (!clip) { continue; }
                                var pi = safe(function () { return clip.projectItem; }, null);
                                if (!pi) { continue; }
                                var nid = safe(function () { return String(pi.nodeId); }, '');
                                if (!shifts.hasOwnProperty(nid)) { continue; }

                                var sh = shifts[nid];
                                var curIn  = safe(function () { return Number(clip.inPoint.seconds); }, null);
                                var curOut = safe(function () { return Number(clip.outPoint.seconds); }, null);
                                if (curIn === null || curOut === null) { continue; }

                                var done = safe(function () {
                                    clip.inPoint  = curIn  - sh;
                                    clip.outPoint = curOut - sh;
                                    return true;
                                }, false);
                                if (done) { clipsChanged++; }
                            }
                        }
                    }
                }

                return okViaFile({ shifted: details.length, clips: clipsChanged,
                                   details: details }, 'remap');
            } catch (e) { return err(e); }
        },

        saveProject: function () {
            try { app.project.save(); return ok({ saved: true }); }
            catch (e) { return err(e); }
        }
    };
}());
