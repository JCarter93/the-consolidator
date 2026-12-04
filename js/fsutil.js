/*
 * fsutil.js - filesystem reasoning. Runs on the Node runtime that CEP embeds,
 * so there is no system Node dependency.
 */
(function (global) {
    'use strict';

    var nodeRequire = (global.cep_node && global.cep_node.require) || global.require;
    var fs   = nodeRequire('fs');
    var path = nodeRequire('path');

    // Extensions where a numbered run of files is one logical clip.
    // .ari is here on purpose: loose-frame ARRIRAW is an image sequence and
    // needs no SDK (spec Phase 5 note).
    var STILL_EXT = ['.dpx', '.exr', '.ari', '.tif', '.tiff', '.tga', '.png',
                     '.jpg', '.jpeg', '.cin', '.psd', '.bmp', '.j2c', '.jp2'];

    function isStillExt(p) {
        return STILL_EXT.indexOf(path.extname(p).toLowerCase()) !== -1;
    }

    function statSafe(p) {
        try { return fs.statSync(p); } catch (e) { return null; }
    }

    function exists(p) { return statSafe(p) !== null; }

    /*
     * getMediaPath() hands back only the FIRST frame of an image sequence.
     * Copying that alone would silently truncate the clip to one frame, so
     * expand the numbered run here.
     *
     * Returns {isSequence, files[], bytes, pattern} - files always contains at
     * least the original path.
     */
    /*
     * resolveMedia stats the disk, and on a network volume with a thousand-odd
     * files that is slow enough to freeze the panel if done in one synchronous
     * pass. preResolveMedia() warms this cache in chunks with progress, so
     * buildPlan can stay pure and synchronous and still be instant.
     */
    var resolveCache = {};

    function resolveMedia(mediaPath) {
        if (resolveCache.hasOwnProperty(mediaPath)) { return resolveCache[mediaPath]; }
        var out = resolveMediaUncached(mediaPath);
        resolveCache[mediaPath] = out;
        return out;
    }

    function clearResolveCache() { resolveCache = {}; }

    /*
     * Warm the cache a slice at a time, yielding to the event loop so the panel
     * can paint and stay cancellable. onProgress(done, total) is called per
     * chunk; returning false from shouldStop aborts.
     */
    function preResolveMedia(paths, onProgress, shouldStop) {
        var unique = [], seen = {}, i;
        for (i = 0; i < paths.length; i++) {
            var p = paths[i];
            if (!p || seen[p] || resolveCache.hasOwnProperty(p)) { continue; }
            seen[p] = true;
            unique.push(p);
        }

        var idx = 0;
        function chunk() {
            var end = Math.min(idx + 40, unique.length);
            for (; idx < end; idx++) { resolveMedia(unique[idx]); }
            if (onProgress) { onProgress(idx, unique.length); }
            if (idx >= unique.length) { return Promise.resolve({ resolved: unique.length }); }
            if (shouldStop && shouldStop()) { return Promise.resolve({ cancelled: true }); }
            return new Promise(function (r) { setTimeout(r, 0); }).then(chunk);
        }
        if (!unique.length) { return Promise.resolve({ resolved: 0 }); }
        return chunk();
    }

    function resolveMediaUncached(mediaPath) {
        var st = statSafe(mediaPath);
        if (!st) {
            return { isSequence: false, files: [mediaPath], bytes: 0, missing: true };
        }
        if (!isStillExt(mediaPath)) {
            return { isSequence: false, files: [mediaPath], bytes: st.size };
        }

        var dir  = path.dirname(mediaPath);
        var base = path.basename(mediaPath);
        var ext  = path.extname(base);
        var stem = base.slice(0, base.length - ext.length);

        // Trailing digits are the frame number.
        var m = stem.match(/^(.*?)(\d+)$/);
        if (!m) {
            return { isSequence: false, files: [mediaPath], bytes: st.size };
        }
        var prefix = m[1];
        var digits = m[2].length;

        var re = new RegExp('^' + prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') +
                            '(\\d{' + digits + '})' +
                            ext.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i');

        var entries;
        try { entries = fs.readdirSync(dir); } catch (e) {
            return { isSequence: false, files: [mediaPath], bytes: st.size };
        }

        var matched = entries.filter(function (f) { return re.test(f); }).sort();
        if (matched.length < 2) {
            return { isSequence: false, files: [mediaPath], bytes: st.size };
        }

        var files = matched.map(function (f) { return path.join(dir, f); });
        var bytes = files.reduce(function (a, f) {
            var s = statSafe(f);
            return a + (s ? s.size : 0);
        }, 0);

        return {
            isSequence: true,
            files: files,
            bytes: bytes,
            pattern: prefix + '[' + digits + ' digits]' + ext,
            frameCount: files.length
        };
    }

    function ensureDir(dir) {
        fs.mkdirSync(dir, { recursive: true });
    }

    // Copy preserving mtime. Returns bytes written.
    function copyOne(src, dest) {
        ensureDir(path.dirname(dest));
        fs.copyFileSync(src, dest);
        var st = statSafe(src);
        if (st) {
            try { fs.utimesSync(dest, st.atime, st.mtime); } catch (e) { /* non-fatal */ }
        }
        return st ? st.size : 0;
    }

    function humanBytes(n) {
        if (!n) { return '0 B'; }
        var u = ['B', 'KB', 'MB', 'GB', 'TB'], i = 0, v = n;
        while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
        return (i === 0 ? v : v.toFixed(v < 10 ? 2 : 1)) + ' ' + u[i];
    }

    /*
     * Free space where the host writes its analysis payload. That is a
     * different volume from the archive destination, and it fills up first on a
     * machine whose boot disk is tight - which is how this surfaced: a full
     * boot disk produced "Could not open temp file for writing" and nothing
     * else to go on.
     */
    function freeSpaceForTemp() {
        try { return freeSpaceFor(nodeRequire('os').tmpdir()); }
        catch (e) { return null; }
    }

    function freeSpaceFor(dir) {
        try {
            var cp = nodeRequire('child_process');
            var out = cp.execSync('df -k ' + JSON.stringify(dir)).toString();
            var line = out.trim().split('\n').pop().split(/\s+/);
            return parseInt(line[3], 10) * 1024;
        } catch (e) { return null; }
    }

    // Is `child` inside `parent`? Used by "Only Process Media Outside Project
    // Parent Folder". Compares resolved paths, not strings.
    function isInside(child, parent) {
        if (!parent) { return false; }
        var c = path.resolve(child);
        var p = path.resolve(parent);
        if (p.charAt(p.length - 1) !== path.sep) { p += path.sep; }
        return c.toLowerCase().indexOf(p.toLowerCase()) === 0;
    }

    /*
     * DO NOT USE fs.promises HERE.
     *
     * Verified on Premiere 26.3.2 / CEP 12.0.1.2: fs.promises.copyFile()
     * performs the copy - the file appears on disk - but the returned promise
     * NEVER SETTLES. Node resolves it on its own microtask queue, which CEF's
     * V8 context does not drain, so an `await` on it hangs forever with no
     * error. A copy loop built on fs.promises stops dead on the first file
     * while looking like it is still working.
     *
     * The callback API resolves normally, so wrap that in a browser Promise.
     */
    function promisify(fn) {
        return function () {
            var args = Array.prototype.slice.call(arguments);
            return new Promise(function (resolve, reject) {
                args.push(function (err, value) {
                    if (err) { reject(err); } else { resolve(value); }
                });
                fn.apply(fs, args);
            });
        };
    }

    var asyncFs = {
        mkdir:    promisify(fs.mkdir),
        copyFile: promisify(fs.copyFile),
        utimes:   promisify(fs.utimes)
    };

    global.fsutil = {
        asyncFs: asyncFs,
        resolveMedia: resolveMedia,
        preResolveMedia: preResolveMedia,
        clearResolveCache: clearResolveCache,
        ensureDir: ensureDir,
        copyOne: copyOne,
        humanBytes: humanBytes,
        freeSpaceFor: freeSpaceFor,
        freeSpaceForTemp: freeSpaceForTemp,
        isInside: isInside,
        exists: exists,
        statSafe: statSafe,
        isStillExt: isStillExt,
        path: path,
        fs: fs
    };
}(window));
