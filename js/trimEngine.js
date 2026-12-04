/*
 * trimEngine.js - lossless trim with frame handles, via the bundled ffmpeg.
 *
 * Two codec paths, as the spec sets out:
 *
 *   Intra-frame (ProRes, DNxHR, image sequences): every frame is a keyframe, so
 *   the cut can land exactly on the requested frame and still be a stream copy.
 *
 *   Long-GOP (H.264, H.265): frames reference each other, so a stream copy can
 *   only start at a keyframe. The cut moves BACK to the nearest keyframe at or
 *   before the in point - never forward, which would lose picture the edit uses.
 *
 * Nothing is re-encoded in either path: -c copy throughout.
 *
 * THE TIMECODE IS NOT OPTIONAL. Trimmed media starts later than the original, so
 * every clip referencing it has to be shifted by that amount. The panel measures
 * the shift as (newStartTime - oldStartTime) using Premiere's own reading of the
 * file, which only works if the output carries a correct start timecode. Write it
 * wrong and the edit silently shows the wrong frames - verified the hard way.
 */
(function (global) {
    'use strict';

    var nodeRequire = (global.cep_node && global.cep_node.require) || global.require;
    var fs   = nodeRequire('fs');
    var path = nodeRequire('path');
    var cp   = nodeRequire('child_process');

    /*
     * Codecs where every frame stands alone. Anything not listed is treated as
     * long-GOP, which is the cautious default: snapping to a keyframe on an
     * all-intra file costs nothing, while assuming intra on a long-GOP file
     * produces a broken cut.
     */
    /*
     * Formats whose essence ffmpeg cannot be trusted to cut, because reading
     * them properly needs the vendor's own SDK. MXF-wrapped ARRIRAW is the one
     * that matters here - the team receives MXF - and the spec puts it out of
     * scope for exactly this reason.
     *
     * These are never trimmed. They are copied whole and reported, rather than
     * risking an archive full of files that look fine and are not.
     *
     * Note this is about the ESSENCE, not the container: ordinary XAVC or XDCAM
     * inside .mxf trims perfectly well and is not affected.
     */
    var NEVER_TRIM_CODECS = ['arriraw', 'braw', 'blackmagic_raw', 'r3d', 'redcode',
                             'canon_raw', 'crm', 'x-ocn', 'sony_raw'];

    var INTRA_CODECS = [
        'prores', 'dnxhd', 'dnxhr', 'mjpeg', 'rawvideo', 'v210', 'v410',
        'cfhd', 'hap', 'ffv1', 'huffyuv', 'utvideo', 'jpeg2000', 'j2k',
        'dpx', 'png', 'tiff', 'targa', 'exr', 'cineform', 'dvvideo'
    ];

    /*
     * MUST be execFileSync.
     *
     * Verified in the panel: in CEP, child_process's ASYNC forms never settle -
     * execFile(callback) and exec(callback) both hang forever, while
     * execFileSync works. That is worse than the fs case, where the callback API
     * is fine and only fs.promises hangs. Do not "modernise" this to a promise.
     *
     * The cost is that the panel blocks for the duration of each ffmpeg call.
     * A stream copy is quick, and trimAll yields between files so progress still
     * paints - but a single enormous file will freeze the panel while it runs.
     */
    function run(bin, args, timeoutMs) {
        try {
            var stdout = cp.execFileSync(bin, args, {
                encoding: 'utf8',
                timeout: timeoutMs || 0,
                maxBuffer: 64 * 1024 * 1024,
                stdio: ['ignore', 'pipe', 'pipe']
            });
            return { stdout: String(stdout || ''), stderr: '' };
        } catch (e) {
            var err = new Error(e.message);
            err.stdout = String((e.stdout !== undefined && e.stdout !== null) ? e.stdout : '');
            err.stderr = String((e.stderr !== undefined && e.stderr !== null) ? e.stderr : '');
            throw err;
        }
    }

    function tools() {
        var f = global.ffmpegTools.ffmpeg();
        var p = global.ffmpegTools.ffprobe();
        if (!f.found) { throw new Error('ffmpeg not found - run scripts/fetch-ffmpeg.sh'); }
        if (!p.found) { throw new Error('ffprobe not found - run scripts/fetch-ffmpeg.sh'); }
        return { ffmpeg: f.path, ffprobe: p.path };
    }

    function parseFps(str) {
        if (!str) { return 0; }
        var bits = String(str).split('/');
        if (bits.length === 2) {
            var d = parseFloat(bits[1]);
            return d ? parseFloat(bits[0]) / d : 0;
        }
        return parseFloat(str) || 0;
    }

    // "10:00:03:12" at 25fps -> 36003.48
    function timecodeToSeconds(tc, fps) {
        if (!tc || !fps) { return 0; }
        var m = String(tc).match(/^(\d+):(\d+):(\d+)[:;](\d+)$/);
        if (!m) { return 0; }
        return parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 +
               parseInt(m[3], 10) + (parseInt(m[4], 10) / fps);
    }

    function secondsToTimecode(sec, fps) {
        if (!fps) { fps = 25; }
        var total = Math.round(sec * fps);
        var f = total % Math.round(fps);
        var totalSec = Math.floor(total / Math.round(fps));
        var s = totalSec % 60;
        var mnt = Math.floor(totalSec / 60) % 60;
        var h = Math.floor(totalSec / 3600);
        function p2(n) { return (n < 10 ? '0' : '') + n; }
        return p2(h) + ':' + p2(mnt) + ':' + p2(s) + ':' + p2(f);
    }

    function probeMedia(file) {
        var t = tools();
        var res = run(t.ffprobe, [
            '-v', 'error',
            '-select_streams', 'v:0',
            '-show_entries', 'stream=codec_name,r_frame_rate,avg_frame_rate:' +
                             'format=duration:format_tags=timecode:stream_tags=timecode',
            '-of', 'default=noprint_wrappers=1',
            file
        ]);

        var info = {};
        String(res.stdout).split('\n').forEach(function (line) {
            var i = line.indexOf('=');
            if (i > 0) { info[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
        });

        var fps = parseFps(info.r_frame_rate) || parseFps(info.avg_frame_rate) || 25;
        var codec = (info.codec_name || '').toLowerCase();
        var tc = info['TAG:timecode'] || info.timecode || '';

        return {
            file: file,
            codec: codec,
            fps: fps,
            duration: parseFloat(info.duration) || 0,
            startTimecode: tc,
            startSec: timecodeToSeconds(tc, fps),
            isIntra: INTRA_CODECS.indexOf(codec) !== -1,
            // No video stream ffprobe can name is itself a red flag - most
            // likely an essence ffmpeg cannot handle, such as ARRIRAW.
            neverTrim: (!codec || NEVER_TRIM_CODECS.indexOf(codec) !== -1),
            unreadable: !codec
        };
    }

    /*
     * Keyframes near a time. Scanning a whole long file is slow, so only a
     * window before the in point is read - far enough back to find a keyframe
     * even with a long GOP.
     */
    function keyframesBefore(file, sec, windowSec) {
        var t = tools();
        var from = Math.max(0, sec - (windowSec || 30));
        var res = run(t.ffprobe, [
            '-v', 'error',
            '-select_streams', 'v:0',
            '-skip_frame', 'nokey',
            '-show_entries', 'frame=pts_time',
            '-read_intervals', from + '%' + (sec + 0.5),
            '-of', 'csv=p=0',
            file
        ]);
        return String(res.stdout).split('\n')
            .map(function (l) { return parseFloat(l); })
            .filter(function (n) { return !isNaN(n); });
    }

    /*
     * The earliest PRESENTATION timestamp in a file.
     *
     * A stream copy of long-GOP video does not start at pts 0: B-frame
     * reordering means the first displayed frame sits a couple of frames in
     * (0.08s on a 25fps H.264 here), no matter which combination of
     * -avoid_negative_ts / -copyts / -start_at_zero is used. The frame that
     * came from the cut point is therefore at t = firstPts, not t = 0 - so the
     * file's true start is (cutStart - firstPts). Get this wrong and the trim is
     * two frames out.
     */
    function firstPts(file) {
        var t = tools();
        var res = run(t.ffprobe, [
            '-v', 'error',
            '-select_streams', 'v:0',
            '-show_entries', 'packet=pts_time',
            '-read_intervals', '%+1',
            '-of', 'csv=p=0',
            file
        ]);
        var vals = String(res.stdout).split('\n')
            .map(function (l) { return parseFloat(l); })
            .filter(function (n) { return !isNaN(n); });
        if (!vals.length) { return 0; }
        var min = vals[0], i;
        for (i = 1; i < vals.length; i++) { if (vals[i] < min) { min = vals[i]; } }
        return min;
    }

    /*
     * Decide where the cut actually lands.
     *
     * Intra: exactly where asked. Long-GOP: the last keyframe at or before the in
     * point, so no frame the edit uses is lost. If no keyframe is found in the
     * window the cut falls back to the start of the file - wasteful, never wrong.
     */
    function planCut(probe, inSec, outSec) {
        if (probe.isIntra) {
            return { start: inSec, end: outSec, snapped: false, snapBackSec: 0,
                     reason: 'intra-frame: cut exactly at the requested frame' };
        }

        var keys = keyframesBefore(probe.file, inSec, 30);
        var chosen = null, i;
        for (i = 0; i < keys.length; i++) {
            if (keys[i] <= inSec + 0.0005 && (chosen === null || keys[i] > chosen)) {
                chosen = keys[i];
            }
        }
        if (chosen === null) {
            return { start: 0, end: outSec, snapped: true, snapBackSec: inSec,
                     reason: 'long-GOP: no keyframe found in the search window, ' +
                             'kept from the start of the file' };
        }
        return {
            start: chosen,
            end: outSec,
            snapped: (Math.abs(chosen - inSec) > 0.0005),
            snapBackSec: inSec - chosen,
            reason: 'long-GOP: moved back to the keyframe at ' + chosen.toFixed(3) + 's'
        };
    }

    /*
     * Trim one file. Stream copy only.
     *
     * -ss before -i is an input seek, which for a stream copy lands on the
     * keyframe at or before the requested time - which is exactly what planCut
     * has already chosen, so the two agree.
     */
    function trimFile(job) {
        // A vendor helper handles its own format end to end; ffprobe cannot even
        // read these essences.
        var helper = helperFor(job.sourcePath);
        if (helper) {
            try { return trimRaw(job, helper); }
            catch (e) {
                return {
                    ok: false, copyWhole: true, sourcePath: job.sourcePath,
                    outputPath: '',
                    error: helper.name + ' could not trim this clip (' + e.message +
                           ') - copied whole instead'
                };
            }
        }

        var t = tools();
        var probe = job.probe || probeMedia(job.sourcePath);

        if (probe.neverTrim) {
            return {
                ok: false,
                copyWhole: true,
                sourcePath: job.sourcePath,
                outputPath: '',
                codec: probe.codec,
                error: probe.unreadable
                    ? 'ffmpeg cannot identify the video essence in this file, so it was ' +
                      'copied whole rather than cut (MXF-wrapped camera RAW behaves like this)'
                    : 'Camera RAW (' + probe.codec + ') needs the vendor SDK to cut safely, ' +
                      'so it was copied whole'
            };
        }

        var cut = job.cut || planCut(probe, job.inSec, job.outSec);

        /*
         * Snap the cut to a frame boundary, rounding DOWN, because that is where
         * ffmpeg's input seek lands. If we asked for 3.5s on a 25fps file ffmpeg
         * starts at 3.48 (frame 87) - and if the timecode were written for 3.5
         * the whole remap would be a frame out.
         */
        var fps = probe.fps || 25;
        var cutStart = Math.floor(cut.start * fps + 1e-6) / fps;
        var cutEnd = Math.ceil(cut.end * fps - 1e-6) / fps;

        var duration = cutEnd - cutStart;
        if (duration <= 0) { throw new Error('Nothing to keep for ' + job.sourcePath); }

        // Stream copy keeps the codec, so keep the container too.
        var ext = path.extname(job.sourcePath);
        var outPath = job.destStem + ext;

        var newTcSec = probe.startSec + cutStart;
        var timecode = secondsToTimecode(newTcSec, fps);

        /*
         * Map video and audio ONLY - never `-map 0`.
         *
         * `-map 0` copies the source's timecode (tmcd) data track, which then
         * OVERRIDES -timecode: the output claimed 10:00:00:00 while its content
         * actually began at 10:00:03:12. The remap would have measured a shift of
         * zero and left the edit silently wrong. Dropping the data track lets
         * -timecode write the correct one.
         *
         * It also fixes a hard failure: an mp4 will not accept the copied tmcd
         * stream at all ("Could not find tag for codec none").
         */
        /*
         * Two passes, both stream copies.
         *
         * Pass 1 cuts. Pass 2 stamps the timecode, because the correct value
         * cannot be known until pass 1 exists: it depends on where the first
         * presentation timestamp landed, which only the muxed file can tell us.
         */
        var tmpPath = job.destStem + '.__trim_tmp' + ext;

        var args = [
            '-hide_banner', '-loglevel', 'error', '-y',
            '-ss', String(cutStart),
            '-i', job.sourcePath,
            '-t', String(duration),
            '-c', 'copy',
            '-map', '0:v?',
            '-map', '0:a?',
            '-avoid_negative_ts', 'make_zero',
            tmpPath
        ];

        try {
            run(t.ffmpeg, args, 0);
        } catch (e) {
            try { fs.unlinkSync(tmpPath); } catch (e2) { /* nothing to clean */ }
            return {
                ok: false, sourcePath: job.sourcePath, outputPath: '',
                error: (e.stderr || e.message || 'ffmpeg failed').split('\n')[0]
            };
        }

        // Where the cut frame actually sits in the new file.
        var p0 = firstPts(tmpPath);
        var trueStartSec = cutStart - p0;
        timecode = secondsToTimecode(probe.startSec + trueStartSec, fps);

        try {
            run(t.ffmpeg, [
                '-hide_banner', '-loglevel', 'error', '-y',
                '-i', tmpPath,
                '-c', 'copy',
                // Same trap as pass 1: ffmpeg carries a timecode track into the
                // temp file on its own, and copying it would override -timecode
                // (mp4 refuses it outright). Map picture and sound only.
                '-map', '0:v?',
                '-map', '0:a?',
                '-timecode', timecode,
                outPath
            ], 0);
        } catch (e) {
            try { fs.unlinkSync(tmpPath); } catch (e2) { /* nothing to clean */ }
            return {
                ok: false, sourcePath: job.sourcePath, outputPath: '',
                error: 'timecode pass failed: ' +
                       (e.stderr || e.message || '').split('\n')[0]
            };
        }
        try { fs.unlinkSync(tmpPath); } catch (e) { /* leave it */ }

        var size = 0;
        try { size = fs.statSync(outPath).size; } catch (e) { size = 0; }
        if (!size) {
            return { ok: false, copyWhole: true, sourcePath: job.sourcePath,
                     outputPath: '', error: 'ffmpeg produced no output' };
        }

        /*
         * Verify rather than assume. A stream copy can produce a file that
         * exists and is unusable - and an archive of plausible-looking broken
         * media is the worst outcome this tool can have. Anything that does not
         * come back with a readable video stream and a sane duration is thrown
         * away and the source copied whole instead.
         */
        var check = probeMedia(outPath);
        var expected = duration;
        if (!check.codec || check.duration <= 0 ||
                Math.abs(check.duration - expected) > Math.max(1, expected * 0.5)) {
            try { fs.unlinkSync(outPath); } catch (e) { /* leave it */ }
            return {
                ok: false, copyWhole: true, sourcePath: job.sourcePath, outputPath: '',
                error: 'the trimmed file did not verify (expected about ' +
                       expected.toFixed(2) + 's, got ' +
                       (check.duration ? check.duration.toFixed(2) + 's' : 'nothing readable') +
                       ') - copied whole instead'
            };
        }

        return {
            ok: true,
            sourcePath: job.sourcePath,
            outputPath: outPath,
            bytes: size,
            codec: probe.codec,
            isIntra: probe.isIntra,
            requestedIn: job.inSec,
            actualStart: trueStartSec,
            firstPts: p0,
            snapped: cut.snapped,
            snapBackSec: cut.snapBackSec,
            timecode: timecode,
            reason: cut.reason
        };
    }

    /* Trim a batch, one at a time, reporting progress and honouring cancel. */
    async function trimAll(jobs, opts) {
        opts = opts || {};
        var onProgress = opts.onProgress || function () {};
        var shouldStop = opts.shouldStop || function () { return false; };
        var results = [], i;

        for (i = 0; i < jobs.length; i++) {
            if (shouldStop()) {
                return { results: results, cancelled: true,
                         completed: results.filter(function (r) { return r.ok; }).length,
                         total: jobs.length };
            }
            onProgress(i, jobs.length, jobs[i].name || path.basename(jobs[i].sourcePath));
            var r;
            try { r = trimFile(jobs[i]); }
            catch (e) {
                r = { ok: false, sourcePath: jobs[i].sourcePath, outputPath: '',
                      error: e.message };
            }
            r.nodeId = jobs[i].nodeId;
            r.name = jobs[i].name;
            results.push(r);
            // execFileSync blocked the whole panel; let it paint before the next.
            await new Promise(function (res) { setTimeout(res, 0); });
        }
        onProgress(jobs.length, jobs.length, '');
        return {
            results: results,
            completed: results.filter(function (r) { return r.ok; }).length,
            total: jobs.length,
            cancelled: false
        };
    }

    /*
     * ---------------------------------------------------------------- RAW
     *
     * Camera RAW needs its vendor's SDK, which cannot be shipped. So each format
     * is a plugin point: if the helper binary is in bin/, RAW trimming turns
     * itself on; if not, the format stays on NEVER_TRIM_CODECS and is copied
     * whole. See native/HELPER-CONTRACT.md.
     */
    var RAW_HELPERS = {
        '.r3d':  {
            binary: 'r3dtrim',  destIsFolder: true,  label: 'R3D',
            libs: 'the RED dylibs (REDR3D.dylib and friends)',
            // RED's SDK is not a public download - it is applied for - so the
            // only useful instruction is to reinstall the add-on we shipped.
            libsFrom: null
        },
        '.braw': {
            binary: 'brawtrim', destIsFolder: false, label: 'BRAW',
            libs: 'BlackmagicRawAPI.framework',
            // Blackmagic RAW is a free public download, so this one can be
            // fixed without coming back to us.
            libsFrom: {
                name: 'Blackmagic RAW',
                url: 'https://www.blackmagicdesign.com/support/',
                findIn: '/Applications/Blackmagic RAW/Blackmagic RAW SDK/Mac/Libraries/',
                // The installer builds brawtrim from this if it is here.
                sdkDir: '/Applications/Blackmagic RAW/Blackmagic RAW SDK/Mac'
            }
        }
    };

    /*
     * Where to get the helpers. They are distributed separately from this panel
     * because the RED SDK licence requires an EULA that prohibits redistribution
     * (§1.4(b)), which no open-source licence can satisfy. The panel itself
     * contains no vendor code.
     *
     * Set this to wherever the team hosts the download.
     */
    var HELPER_DOWNLOAD_URL = '';   // e.g. 'https://example.com/raw-helpers'

    function helperFor(sourcePath) {
        var spec = RAW_HELPERS[path.extname(sourcePath || '').toLowerCase()];
        if (!spec) { return null; }
        var root = '';
        try { root = new CSInterface().getSystemPath('extension'); } catch (e) { return null; }
        var bin = path.join(root, 'bin', spec.binary);
        if (!fs.existsSync(bin)) { return null; }
        return { bin: bin, destIsFolder: spec.destIsFolder, name: spec.binary };
    }

    function rawAvailable() {
        var out = {};
        for (var ext in RAW_HELPERS) {
            if (RAW_HELPERS.hasOwnProperty(ext)) { out[ext] = rawHealth(ext).state === 'ready'; }
        }
        return out;
    }

    /*
     * Whether a RAW format can actually be trimmed, as opposed to whether a file
     * called r3dtrim happens to exist.
     *
     * The helpers load their libraries lazily, so a helper whose libraries are
     * missing still starts, prints its usage and exits 0. Checking only that the
     * binary is there therefore promises R3D and BRAW trimming and then fails
     * partway through a job - which is exactly the failure a transfer that drops
     * the executable bit, or a half-copied add-on, produces.
     *
     * Both helpers answer a bogus path with structured JSON, so one process and
     * no sample media settles it. Detection keys on the LIBRARY failures, which
     * are distinctive and stable -
     *
     *     brawtrim  "could not create the Blackmagic RAW factory ..."
     *     r3dtrim   "InitializeSdk failed (code 2) looking for the RED dylibs ..."
     *
     * - rather than on the healthy message, which is worded differently by each
     * helper ("could not open clip" vs "could not load clip: could not open the
     * file") and would silently start reporting healthy tools as broken the next
     * time either string changed.
     *
     * Note the helpers exit non-zero for a missing file, so execFileSync throws
     * on the happy path here; the output we need is on the thrown error.
     */
    var LIB_FAILURE = /InitializeSdk|could not create the .*factory|\.dylib|\.framework|image not found/i;
    /*
     * Probing costs a process per format, so the answer is cached. It must be
     * possible to clear it: installing the add-on, or building a helper, changes
     * the answer under a panel that is already open, and until this could be
     * cleared the panel went on insisting BRAW was unavailable after it had been
     * built.
     */
    var healthCache = {};

    function invalidateRawHealth() { healthCache = {}; }

    function rawHealth(ext, recheck) {
        if (!recheck && healthCache.hasOwnProperty(ext)) { return healthCache[ext]; }

        var spec = RAW_HELPERS[ext];
        var res = { state: 'absent', label: spec ? spec.label : ext, detail: '',
                    sdkPresent: false };

        /*
         * Is the SDK sitting on this machine unused? That distinguishes "you
         * need to go and get something" from "everything needed is already here,
         * the installer just has not built it" - which is what an install from a
         * build that predates the build step looks like, and is otherwise
         * indistinguishable from having nothing at all.
         */
        if (spec && spec.libsFrom && spec.libsFrom.sdkDir) {
            try { res.sdkPresent = fs.existsSync(spec.libsFrom.sdkDir); } catch (e) { res.sdkPresent = false; }
        }

        if (spec) {
            var helper = helperFor('x' + ext);
            if (!helper) {
                res.state = 'absent';
            } else {
                var out = '', failed = '';
                try {
                    out = String(run(helper.bin, ['info', '/nonexistent' + ext], 15000).stdout || '');
                } catch (e) {
                    out = String((e && e.stdout) || '');
                    failed = String((e && e.message) || e);
                }

                var m = out.match(/"error"\s*:\s*"([^"]+)"/);
                var msg = m ? m[1] : out;

                if (LIB_FAILURE.test(msg)) {
                    res.state = 'needs-libs';
                    res.detail = msg.slice(0, 300);
                } else if (m || /"ok"\s*:/.test(out)) {
                    // It answered in its own JSON, so its libraries loaded.
                    res.state = 'ready';
                } else {
                    // No usable answer at all - could not even start.
                    res.state = 'needs-libs';
                    res.detail = (msg || failed || '').slice(0, 300);
                }
            }
        }
        healthCache[ext] = res;
        return res;
    }

    function rawHealthAll(recheck) {
        var out = {};
        for (var ext in RAW_HELPERS) {
            if (RAW_HELPERS.hasOwnProperty(ext)) { out[ext] = rawHealth(ext, recheck); }
        }
        return out;
    }

    function runHelper(bin, args) {
        var res = run(bin, args, 0);
        var line = String(res.stdout).split('\n').filter(function (l) { return l.trim(); }).pop();
        if (!line) { throw new Error('helper produced no output'); }
        var parsed = JSON.parse(line);
        if (!parsed.ok) { throw new Error(parsed.error || 'helper failed'); }
        return parsed;
    }

    /*
     * Trim RAW through its vendor helper.
     *
     * The panel works in seconds; the SDKs work in frames, so the helper's own
     * fps does the conversion - never a guess. The cut is floored to a frame at
     * the head so nothing the edit uses is lost.
     */
    function trimRaw(job, helper) {
        var info = runHelper(helper.bin, ['info', job.sourcePath]);
        var fps = info.fps || 25;

        var startFrame = Math.floor(job.inSec * fps);
        var endFrame = Math.ceil(job.outSec * fps);
        if (startFrame < 0) { startFrame = 0; }
        if (info.frames && endFrame > info.frames - 1) { endFrame = info.frames - 1; }
        if (endFrame < startFrame) { endFrame = startFrame; }

        var ext = path.extname(job.sourcePath);
        var result, outPath;

        if (helper.destIsFolder) {
            /*
             * RED writes into a folder and names the clip itself - an R3D can
             * span several files. So the output is discovered, never predicted,
             * the same lesson as Media Encoder's extension.
             */
            var destDir = job.destStem;
            try { fs.mkdirSync(destDir, { recursive: true }); } catch (e) { /* exists */ }
            var before = {};
            try {
                fs.readdirSync(destDir).forEach(function (f) { before[f] = true; });
            } catch (e) { /* new folder */ }

            result = runHelper(helper.bin,
                ['trim', job.sourcePath, destDir, String(startFrame), String(endFrame)]);

            var written = [];
            try {
                fs.readdirSync(destDir).forEach(function (f) {
                    if (!before[f]) { written.push(f); }
                });
            } catch (e) { /* nothing */ }
            written.sort();
            if (!written.length) { throw new Error('the helper wrote nothing into ' + destDir); }
            outPath = path.join(destDir, written[0]);
        } else {
            outPath = job.destStem + ext;
            var frameCount = (endFrame - startFrame) + 1;
            result = runHelper(helper.bin,
                ['trim', job.sourcePath, outPath, String(startFrame), String(frameCount)]);
        }

        // Same standard as ffmpeg: verify, never assume.
        var check;
        try { check = runHelper(helper.bin, ['info', outPath]); }
        catch (e) { throw new Error('the trimmed clip did not verify: ' + e.message); }
        if (!check.frames) { throw new Error('the trimmed clip reports no frames'); }

        var size = 0;
        try { size = fs.statSync(outPath).size; } catch (e) { size = 0; }

        return {
            ok: true,
            sourcePath: job.sourcePath,
            outputPath: outPath,
            bytes: size,
            codec: info.format,
            isIntra: true,                       // RAW is frame-independent
            requestedIn: job.inSec,
            actualStart: startFrame / fps,
            snapped: false,
            snapBackSec: 0,
            timecode: result.sourceStartTimecode || check.startTimecode || '',
            framesWritten: check.frames,
            viaHelper: helper.name,
            reason: 'trimmed by ' + helper.name + ' (' + info.format + ', frames ' +
                    startFrame + '-' + endFrame + ')'
        };
    }

    /*
     * How much of each source a trim will really keep, for the size estimate
     * shown before anyone commits to a run.
     *
     * A duration ratio on its own is not good enough. A long-GOP trim has to
     * start at a keyframe, and on a 10s GOP a 4s cut came out 9s - 2.3x the
     * naive estimate. planCut already works out exactly where the cut lands,
     * so the estimate asks it rather than guessing, which brought the same
     * measurement to within 2%.
     *
     * Costs two ffprobe reads per source (~50ms locally, more over a network),
     * so it runs in slices with progress and a cancel check, like the media
     * scan does.
     */
    function estimateKept(jobs, onProgress, isCancelled) {
        var out = {}, i;
        for (i = 0; i < jobs.length; i++) {
            if (isCancelled && isCancelled()) { return { kept: out, cancelled: true }; }
            var job = jobs[i];
            if (onProgress) { onProgress(i, jobs.length, job.name); }
            // planner.buildPlan emits trim jobs with flat in/out seconds.
            if (typeof job.inSec !== 'number' || typeof job.outSec !== 'number') { continue; }

            try {
                var probe = probeMedia(job.sourcePath);
                if (probe.neverTrim) {
                    // The engine will copy this one whole; say so rather than
                    // promising a saving that will not appear.
                    out[job.sourcePath] = null;
                    continue;
                }
                var cut = planCut(probe, job.inSec, job.outSec);
                var kept = cut.end - cut.start;
                out[job.sourcePath] = (kept > 0) ? kept : null;
            } catch (e) {
                // No ffprobe, unreadable file, network drop-out: fall back to
                // the duration ratio rather than failing the whole analysis.
                out[job.sourcePath] = null;
            }
        }
        return { kept: out, cancelled: false };
    }

    global.trimEngine = {
        NEVER_TRIM_CODECS: NEVER_TRIM_CODECS,
        RAW_HELPERS: RAW_HELPERS,
        helperFor: helperFor,
        rawAvailable: rawAvailable,
        rawHealth: rawHealth,
        invalidateRawHealth: invalidateRawHealth,
        rawHealthAll: rawHealthAll,
        HELPER_DOWNLOAD_URL: HELPER_DOWNLOAD_URL,
        probeMedia: probeMedia,
        keyframesBefore: keyframesBefore,
        estimateKept: estimateKept,
        planCut: planCut,
        trimFile: trimFile,
        trimAll: trimAll,
        timecodeToSeconds: timecodeToSeconds,
        secondsToTimecode: secondsToTimecode,
        INTRA_CODECS: INTRA_CODECS
    };
}(window));
