/*
 * transcode.js - Media Encoder preset discovery, and watching for the outputs.
 *
 * Two facts discovered by spiking a real job drive everything here:
 *
 *   1. AME ignores the extension you ask for. Requesting "clip.mov" with a
 *      ProRes preset produced "clip.mxf". So an output is identified by its
 *      STEM (directory + basename without extension) and the real extension is
 *      discovered afterwards.
 *
 *   2. The encoder events carry no job id and no path, so they cannot tell you
 *      which job finished. The filesystem is the only reliable signal.
 */
(function (global) {
    'use strict';

    var nodeRequire = (global.cep_node && global.cep_node.require) || global.require;
    var fs   = nodeRequire('fs');
    var path = nodeRequire('path');
    var os   = nodeRequire('os');

    /*
     * Preset folders are named <hostFourCC>_<formatFourCC> in hex, e.g.
     * 3F3F3F3F_4D6F6F56 -> "????"/"MooV" (QuickTime). The format half is a
     * useful hint for the user, but never a promise about the extension.
     */
    var FORMAT_NAMES = {
        'MooV': 'QuickTime',
        'PMXF': 'MXF',
        'MXF ': 'MXF',
        'H264': 'H.264',
        'HEVC': 'HEVC / H.265',
        'WAVE': 'WAV',
        'AIFF': 'AIFF',
        'MP3 ': 'MP3',
        'DPX ': 'DPX',
        'PNG ': 'PNG',
        'TIFF': 'TIFF',
        'JPEG': 'JPEG',
        'AVIV': 'AVI',
        'WMV ': 'WMV',
        'MPG2': 'MPEG-2'
    };

    function hexToAscii(hex) {
        var out = '', i;
        for (i = 0; i + 1 < hex.length; i += 2) {
            out += String.fromCharCode(parseInt(hex.substr(i, 2), 16));
        }
        return out;
    }

    function formatFromFolder(folderName) {
        var parts = String(folderName).split('_');
        if (parts.length < 2) { return ''; }
        var fourcc = hexToAscii(parts[1]);
        return FORMAT_NAMES[fourcc] || fourcc.replace(/[^\x20-\x7e]/g, '').trim();
    }

    /*
     * The display name lives in the .epr XML, wrapped in Adobe's localisation
     * syntax:  <PresetName>($$$/AME/.../PresetName=Apple ProRes 422 HQ)</PresetName>
     * Fall back to the filename when that is absent.
     */
    function presetName(file) {
        try {
            var head = fs.readFileSync(file, 'utf8').slice(0, 4096);
            var m = head.match(/<PresetName>([\s\S]*?)<\/PresetName>/);
            if (m) {
                var raw = m[1];
                var eq = raw.lastIndexOf('=');
                var name = (eq !== -1) ? raw.slice(eq + 1) : raw;
                name = name.replace(/\)\s*$/, '').trim();
                if (name) { return name; }
            }
        } catch (e) { /* fall through */ }
        return path.basename(file, '.epr');
    }

    function listDirSafe(dir) {
        try { return fs.readdirSync(dir); } catch (e) { return []; }
    }

    function isDir(p) {
        try { return fs.statSync(p).isDirectory(); } catch (e) { return false; }
    }

    /*
     * Find every .epr on the machine worth offering: AME's system presets, plus
     * the user's own, which is where a facility's house mezzanine preset lives.
     */
    function findPresets() {
        var roots = [];

        // AME system presets, newest version first.
        listDirSafe('/Applications')
            .filter(function (n) { return /^Adobe Media Encoder/.test(n); })
            .sort().reverse()
            .forEach(function (n) {
                roots.push({
                    dir: path.join('/Applications', n, n + '.app', 'Contents',
                                   'MediaIO', 'systempresets'),
                    source: 'system'
                });
            });

        // User presets.
        var userBase = path.join(os.homedir(), 'Documents', 'Adobe',
                                 'Adobe Media Encoder');
        listDirSafe(userBase).forEach(function (v) {
            roots.push({ dir: path.join(userBase, v, 'Presets'), source: 'user' });
        });

        var presets = [], seen = {};
        roots.forEach(function (root) {
            if (!isDir(root.dir)) { return; }
            listDirSafe(root.dir).forEach(function (entry) {
                var sub = path.join(root.dir, entry);
                if (isDir(sub)) {
                    var format = formatFromFolder(entry);
                    listDirSafe(sub).forEach(function (f) {
                        if (!/\.epr$/i.test(f)) { return; }
                        var full = path.join(sub, f);
                        var name = presetName(full);
                        var key = (name + '|' + format).toLowerCase();
                        if (seen[key]) { return; }
                        seen[key] = true;
                        presets.push({ path: full, name: name, format: format,
                                       source: root.source,
                                       knownBroken: (format === 'HEVC / H.265') });
                    });
                } else if (/\.epr$/i.test(entry)) {
                    var full2 = sub;
                    var name2 = presetName(full2);
                    var key2 = (name2 + '|user').toLowerCase();
                    if (seen[key2]) { return; }
                    seen[key2] = true;
                    presets.push({ path: full2, name: name2, format: '',
                                   source: root.source });
                }
            });
        });

        presets.sort(function (a, b) {
            if (a.source !== b.source) { return a.source === 'user' ? -1 : 1; }
            if (a.format !== b.format) { return a.format < b.format ? -1 : 1; }
            return a.name < b.name ? -1 : 1;
        });
        return presets;
    }

    /*
     * Find whatever AME actually wrote for a given stem. Returns the path, or ''
     * if nothing is there yet. Ignores AME's in-progress scratch files so a
     * half-written render is never mistaken for a finished one.
     */
    function findOutput(stemPath) {
        var dir = path.dirname(stemPath);
        var stem = path.basename(stemPath).toLowerCase();
        var entries = listDirSafe(dir);
        var best = '';
        entries.forEach(function (f) {
            var lower = f.toLowerCase();
            var dot = lower.lastIndexOf('.');
            var base = (dot === -1) ? lower : lower.slice(0, dot);
            if (base !== stem) { return; }
            if (/\.(tmp|part|opn|prv|xmp)$/i.test(lower)) { return; }
            best = path.join(dir, f);
        });
        return best;
    }

    function sizeOf(p) {
        try { return fs.statSync(p).size; } catch (e) { return -1; }
    }

    /*
     * Watch a batch of stems until each has produced a file whose size has
     * stopped changing.
     *
     * A render in progress grows, so "exists" alone is not done - the spike's
     * output was already 2.5 MB five seconds in and still being written. Two
     * consecutive equal sizes is the completion test.
     *
     * stallMs guards against a job AME silently refused: if nothing at all
     * changes for that long, stop waiting and report what is missing rather than
     * hanging forever.
     */
    function watchOutputs(jobs, opts) {
        opts = opts || {};
        var pollMs = opts.pollMs || 2000;
        var stallMs = opts.stallMs || 180000;
        var onProgress = opts.onProgress || function () {};
        var shouldStop = opts.shouldStop || function () { return false; };

        var state = {};
        jobs.forEach(function (j) { state[j.stem] = { lastSize: -1, stable: 0, done: false, path: '' }; });

        var lastChange = Date.now();

        function tick() {
            var doneCount = 0, changed = false;

            jobs.forEach(function (j) {
                var st = state[j.stem];
                if (st.done) { doneCount++; return; }

                var found = findOutput(j.stem);
                if (!found) { return; }

                var size = sizeOf(found);
                if (size !== st.lastSize) {
                    st.lastSize = size;
                    st.stable = 0;
                    changed = true;
                } else if (size > 0) {
                    st.stable++;
                    changed = true;
                }
                // Two consecutive identical non-zero sizes: finished writing.
                if (st.stable >= 2 && size > 0) {
                    st.done = true;
                    st.path = found;
                    doneCount++;
                }
            });

            if (changed) { lastChange = Date.now(); }
            onProgress(doneCount, jobs.length);

            if (doneCount >= jobs.length) { return Promise.resolve(summarise()); }
            if (shouldStop()) { return Promise.resolve(summarise(true)); }
            if (Date.now() - lastChange > stallMs) { return Promise.resolve(summarise(false, true)); }

            return new Promise(function (r) { setTimeout(r, pollMs); }).then(tick);
        }

        function summarise(cancelled, stalled) {
            var results = jobs.map(function (j) {
                var st = state[j.stem];
                return {
                    nodeId: j.nodeId,
                    name: j.name,
                    stem: j.stem,
                    ok: st.done,
                    outputPath: st.path,
                    bytes: st.done ? st.lastSize : 0
                };
            });
            return {
                results: results,
                completed: results.filter(function (r) { return r.ok; }).length,
                total: jobs.length,
                cancelled: !!cancelled,
                stalled: !!stalled
            };
        }

        if (!jobs.length) { return Promise.resolve({ results: [], completed: 0, total: 0 }); }
        return tick();
    }

    /*
     * Verified on Premiere 26.3.2 / AME 2026, twice, with two different presets:
     * an HEVC job is ACCEPTED by encodeProjectItem (it returns a real GUID),
     * then Media Encoder logs "Queue Resumed / Queue Stopped" and produces
     * nothing at all - no output, no error, no log entry for the job.
     *
     * The spec asked whether HEVC is scriptable here. It is not. Warn before the
     * run rather than letting the watcher sit through its stall timeout.
     */
    function presetIsKnownBroken(preset) {
        return !!(preset && preset.knownBroken);
    }

    global.transcode = {
        presetIsKnownBroken: presetIsKnownBroken,
        findPresets: findPresets,
        findOutput: findOutput,
        watchOutputs: watchOutputs,
        formatFromFolder: formatFromFolder,
        presetName: presetName
    };
}(window));
