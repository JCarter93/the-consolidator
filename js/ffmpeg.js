/*
 * ffmpeg.js - locates the ffmpeg/ffprobe the panel should use.
 *
 * Preference order, best first:
 *   1. the static build bundled in this extension's bin/  (what the team gets)
 *   2. a system install on PATH                            (dev machines)
 *   3. binaries inside other apps                          (last resort only)
 *
 * Phase 5 (lossless trim) depends on this. The version matters: keyframe-aware
 * stream copying works far better on a current build than on the decade-old
 * ffmpeg that happens to ship inside some media apps.
 */
(function (global) {
    'use strict';

    var nodeRequire = (global.cep_node && global.cep_node.require) || global.require;
    var fs   = nodeRequire('fs');
    var path = nodeRequire('path');
    var cp   = nodeRequire('child_process');

    // Minimum we're willing to call good enough for Phase 5.
    var MIN_MAJOR = 6;

    function extensionRoot() {
        try { return new CSInterface().getSystemPath('extension'); }
        catch (e) { return ''; }
    }

    function runVersion(bin) {
        try {
            var out = cp.execFileSync(bin, ['-hide_banner', '-version'],
                                      { encoding: 'utf8', timeout: 10000 });
            var first = String(out).split('\n')[0];
            var m = first.match(/version\s+n?(\d+)\.(\d+)/i);
            return {
                ok: true,
                banner: first.trim(),
                major: m ? parseInt(m[1], 10) : null,
                minor: m ? parseInt(m[2], 10) : null
            };
        } catch (e) {
            return { ok: false, error: e.message };
        }
    }

    function isStatic(bin) {
        try {
            var out = cp.execFileSync('otool', ['-L', bin],
                                      { encoding: 'utf8', timeout: 10000 });
            var lines = String(out).split('\n').slice(1).filter(function (l) {
                return l.trim() && !/\/usr\/lib\/|\/System\/Library\//.test(l);
            });
            return lines.length === 0;
        } catch (e) { return null; }
    }

    function candidates(tool) {
        var root = extensionRoot();
        var list = [];
        if (root) { list.push({ path: path.join(root, 'bin', tool), source: 'bundled' }); }
        list.push({ path: '/opt/homebrew/bin/' + tool, source: 'homebrew' });
        list.push({ path: '/usr/local/bin/' + tool,    source: 'system' });
        // Deliberately last: these belong to other applications, may vanish on
        // uninstall, and are often ancient or the wrong architecture.
        if (tool === 'ffmpeg') {
            list.push({ path: '/Applications/MediaHuman YouTube Downloader.app/Contents/Resources/ffmpeg',
                        source: 'other-app (MediaHuman)' });
            list.push({ path: '/Applications/PluralEyes 4.app/Contents/MacOS/ffmpeg',
                        source: 'other-app (PluralEyes, 2016 build)' });
        }
        return list;
    }

    function resolve(tool) {
        var tried = [];
        var list = candidates(tool);
        for (var i = 0; i < list.length; i++) {
            var c = list[i];
            if (!fs.existsSync(c.path)) { tried.push({ path: c.path, why: 'not present' }); continue; }
            var v = runVersion(c.path);
            if (!v.ok) { tried.push({ path: c.path, why: 'will not run: ' + v.error }); continue; }
            return {
                found: true,
                path: c.path,
                source: c.source,
                banner: v.banner,
                major: v.major,
                usableForTrim: v.major !== null && v.major >= MIN_MAJOR,
                isStatic: isStatic(c.path),
                tried: tried
            };
        }
        return { found: false, tried: tried };
    }

    var cache = {};
    function get(tool) {
        if (!cache[tool]) { cache[tool] = resolve(tool); }
        return cache[tool];
    }

    global.ffmpegTools = {
        ffmpeg:  function () { return get('ffmpeg'); },
        ffprobe: function () { return get('ffprobe'); },
        refresh: function () { cache = {}; return { ffmpeg: get('ffmpeg'), ffprobe: get('ffprobe') }; },
        MIN_MAJOR: MIN_MAJOR
    };
}(window));
