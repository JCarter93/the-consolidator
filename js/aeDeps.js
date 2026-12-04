/*
 * aeDeps.js - find the footage an After Effects project depends on, by reading
 * the .aep directly. No After Effects launch required.
 *
 * WHY THIS WORKS
 * An .aep is a RIFX container (big-endian RIFF, form "Egg!"). Every footage
 * reference is stored in an `alas` chunk whose payload is NUL-terminated JSON:
 *
 *   {"ascendcount_base":1,"ascendcount_target":4,
 *    "fullpath":"/Volumes/JOB_1/.../Logo_ToBeRemoved.psd",
 *    "platform":2,"server_volume_name":"JOB_1","target_is_folder":false}
 *
 * platform 2 = macOS (POSIX paths), platform 1 = Windows (backslash paths,
 * which cannot be resolved on this machine and are reported instead).
 *
 * Verified against real projects on this machine: 50 refs from a Windows-
 * authored project, 363 from a Mac one, 0 from pure text/shape comps.
 *
 * The alternative was scripting After Effects itself, which is authoritative but
 * needs a 60-second app launch per run and blocks on any startup dialog - it hung
 * indefinitely when tried here.
 */
(function (global) {
    'use strict';

    var nodeRequire = (global.cep_node && global.cep_node.require) || global.require;
    var fs = nodeRequire('fs');

    function u32(b, i) {
        return ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
    }

    function fourcc(b, i) {
        return String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
    }

    function bytesToString(b, start, end) {
        // The payload is ASCII/UTF-8 JSON. Build in chunks; a single
        // fromCharCode.apply over a large array blows the argument limit.
        var out = '', i, chunk;
        for (i = start; i < end; i += 4096) {
            chunk = Array.prototype.slice.call(b, i, Math.min(i + 4096, end));
            out += String.fromCharCode.apply(String, chunk);
        }
        return out;
    }

    // decodeURIComponent(escape(s)) turns UTF-8 bytes read as latin1 into real
    // characters, which matters for accented filenames.
    function utf8(s) {
        try { return decodeURIComponent(escape(s)); } catch (e) { return s; }
    }

    /*
     * Walk the RIFX tree and return the extent of every `alas` chunk.
     * A malformed or truncated file stops the walk rather than throwing - a
     * partially-read project is still worth reporting on.
     */
    function collectAlas(b) {
        var chunks = [], truncated = false;

        if (b.length < 12 || fourcc(b, 0) !== 'RIFX') {
            return { chunks: chunks, error: 'Not a RIFX file (an .aep should start with "RIFX")' };
        }

        var declared = u32(b, 4) + 8;
        var end = Math.min(b.length, declared);
        if (declared > b.length) { truncated = true; }

        /*
         * Some LIST types carry an opaque blob rather than nested chunks -
         * `btdk` (keyframe/expression data) is the common one. Descending into
         * those reads garbage that looks like a chunk header with an absurd
         * size. That is expected, not corruption, so a nested overrun just
         * stops the sub-walk; only a top-level overrun means the file is
         * genuinely truncated.
         */
        var OPAQUE_LISTS = { btdk: 1 };

        function walk(pos, stop, depth) {
            if (depth > 40) { return; }
            while (pos + 8 <= stop) {
                var id = fourcc(b, pos);
                var size = u32(b, pos + 4);
                var body = pos + 8;
                if (body + size > stop) {
                    if (depth === 0) { truncated = true; }
                    return;
                }
                if (id === 'LIST') {
                    var form = fourcc(b, body);
                    if (!OPAQUE_LISTS[form]) {
                        walk(body + 4, body + size, depth + 1);
                    }
                } else if (id === 'alas') {
                    chunks.push({ start: body, end: body + size });
                }
                pos = body + size + (size & 1);
            }
        }
        walk(12, end, 0);
        return { chunks: chunks, truncated: truncated };
    }

    var NUL = String.fromCharCode(0);

    function parseAlasPayload(text) {
        // Trim at the first NUL - the chunk is zero-padded.
        var nul = text.indexOf(NUL);
        if (nul !== -1) { text = text.slice(0, nul); }

        var obj = null;
        try { obj = JSON.parse(text); } catch (e) { obj = null; }

        if (!obj) {
            // Some records are truncated mid-object. The path is all we need, so
            // pull it out directly rather than losing the whole reference.
            var m = text.match(/"fullpath"\s*:\s*"((?:[^"\\]|\\.)*)"/);
            if (!m) { return null; }
            obj = { fullpath: m[1], _recovered: true };
            var pm = text.match(/"platform"\s*:\s*(\d+)/);
            if (pm) { obj.platform = parseInt(pm[1], 10); }
            var fm = text.match(/"target_is_folder"\s*:\s*(true|false)/);
            if (fm) { obj.target_is_folder = (fm[1] === 'true'); }
        }

        if (!obj.fullpath) { return null; }

        // JSON.parse already unescaped for us; a recovered path has not been.
        var p = obj._recovered
            ? obj.fullpath.replace(/\\\\/g, '\\').replace(/\\"/g, '"')
            : obj.fullpath;

        return {
            path: p,
            platform: (typeof obj.platform === 'number') ? obj.platform : null,
            isFolder: !!obj.target_is_folder,
            volume: obj.server_volume_name || '',
            recovered: !!obj._recovered
        };
    }

    /*
     * Returns:
     *   { ok, refs: [{path, platform, isFolder, volume}],
     *     foreignPlatform: [...]  - paths from a Windows-authored project,
     *     alasCount, truncated, error }
     *
     * refs are deduplicated and exclude folders: AE records a containing folder
     * alongside the file for image sequences.
     */
    function parseBuffer(b) {
        var found = collectAlas(b);
        if (found.error) { return { ok: false, error: found.error, refs: [], alasCount: 0 }; }

        var seen = {}, refs = [], foreign = [], i, rec;
        for (i = 0; i < found.chunks.length; i++) {
            var c = found.chunks[i];
            rec = parseAlasPayload(utf8(bytesToString(b, c.start, c.end)));
            if (!rec || !rec.path) { continue; }
            if (rec.isFolder) { continue; }

            var key = rec.path.toLowerCase();
            if (seen[key]) { continue; }
            seen[key] = true;

            // A Windows path cannot be resolved to a file on this Mac. Report it
            // rather than pretending the dependency was collected.
            if (rec.path.charAt(0) !== '/') { foreign.push(rec); }
            else { refs.push(rec); }
        }

        return {
            ok: true,
            refs: refs,
            foreignPlatform: foreign,
            alasCount: found.chunks.length,
            truncated: !!found.truncated
        };
    }

    function readAep(path) {
        var buf;
        try { buf = fs.readFileSync(path); }
        catch (e) { return { ok: false, error: 'Could not read: ' + e.message, refs: [], alasCount: 0 }; }
        return parseBuffer(buf);
    }

    global.aeDeps = { readAep: readAep, parseBuffer: parseBuffer };
}(window));
