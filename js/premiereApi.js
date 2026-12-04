/*
 * premiereApi.js - the ONLY module that talks to Premiere (spec section 3).
 *
 * Everything above this line is plain JS working on plain data. If we ever port
 * to UXP, this file is what gets rewritten; nothing else should need to change.
 */
(function (global) {
    'use strict';

    var nodeRequire = (global.cep_node && global.cep_node.require) || global.require;
    var fs = nodeRequire('fs');

    var cs = new CSInterface();

    function evalScript(code) {
        return new Promise(function (resolve) {
            cs.evalScript(code, function (raw) { resolve(raw); });
        });
    }

    // Every host entry point returns {ok,...}. Unwrap it, pulling the payload
    // off disk when the host chose the temp-file path.
    async function call(fn, args) {
        var argList = (args || []).map(function (a) {
            return JSON.stringify(String(a));
        }).join(',');

        var raw = await evalScript('SC.' + fn + '(' + argList + ')');

        if (raw === 'EvalScript error.') {
            throw new Error('ExtendScript failed to evaluate SC.' + fn +
                '(). The host script probably did not load - check jsx/host.jsx for a syntax error.');
        }
        if (!raw) {
            throw new Error('Empty response from SC.' + fn + '().');
        }

        var parsed;
        try {
            parsed = JSON.parse(raw);
        } catch (e) {
            throw new Error('Unparseable response from SC.' + fn + '(): ' + raw.slice(0, 400));
        }

        if (!parsed.ok) { throw new Error(parsed.error || 'Unknown host error'); }

        if (parsed.file) {
            var text = fs.readFileSync(parsed.file, 'utf8');
            try { fs.unlinkSync(parsed.file); } catch (e) { /* leave it in temp */ }
            return JSON.parse(text);
        }
        return parsed.data;
    }

    global.premiereApi = {
        probe:            function ()          { return call('probeApi'); },
        getProjectInfo:   function ()          { return call('getProjectInfo'); },
        getPanelSelection: function ()         { return call('getPanelSelection'); },
        analyze:          function (seqIds)    {
            return call('analyze', [seqIds === 'ALL' ? 'ALL' : JSON.stringify(seqIds)]);
        },

        // Chunked analysis - see host.jsx. beginAnalysis, then pump
        // analysisStep until finished, then finishAnalysis.
        beginAnalysis: function (seqIds) {
            return call('beginAnalysis', [seqIds === 'ALL' ? 'ALL' : JSON.stringify(seqIds)]);
        },
        analysisStep:   function () { return call('analysisStep'); },
        finishAnalysis: function () { return call('finishAnalysis'); },
        cancelAnalysis: function () { return call('cancelAnalysis'); },
        // expectedProjectPath is the guard against the active project having
        // changed since the analysis - always pass it from a real run.
        saveProjectCopyTo: function (path, expectedProjectPath) {
            return call('saveProjectCopyTo', [path, expectedProjectPath || '']);
        },
        relink: function (pairs, expectedProjectPath) {
            return call('relink', [JSON.stringify(pairs), expectedProjectPath || '']);
        },
        removeUnusedItems: function (nodeIds, expectedProjectPath) {
            return call('removeUnusedItems', [JSON.stringify(nodeIds), expectedProjectPath || '']);
        },
        organiseMultiPart: function (groups, binName, expectedProjectPath) {
            return call('organiseMultiPart',
                        [JSON.stringify(groups), binName || 'Multi-Part Media',
                         expectedProjectPath || '']);
        },
        attachProxies: function (pairs, expectedProjectPath) {
            return call('attachProxies', [JSON.stringify(pairs), expectedProjectPath || '']);
        },
        queueTranscodes: function (jobs, presetPath, expectedProjectPath) {
            return call('queueTranscodes',
                        [JSON.stringify(jobs), presetPath, expectedProjectPath || '']);
        },
        captureStartTimes: function (nodeIds) {
            return call('captureStartTimes', [JSON.stringify(nodeIds)]);
        },
        remapTrimmedClips: function (pairs, expectedProjectPath) {
            return call('remapTrimmedClips', [JSON.stringify(pairs), expectedProjectPath || '']);
        },
        saveProject:       function ()         { return call('saveProject'); },

        /*
         * Re-evaluate jsx/host.jsx in the ExtendScript engine.
         *
         * Reloading the panel page does NOT reload the host script - Premiere
         * evaluates it once when the extension loads, so an edited host.jsx is
         * ignored until the extension is reloaded or Premiere restarts. This
         * redefines SC in place instead.
         */
        reloadHost: function () {
            return new Promise(function (resolve, reject) {
                var p = cs.getSystemPath('extension') + '/jsx/host.jsx';
                cs.evalScript('$.evalFile("' + p + '"); (typeof SC === "object") ? "ok" : "failed"',
                    function (r) {
                        if (r === 'ok') { resolve(true); }
                        else { reject(new Error('Host reload failed: ' + r)); }
                    });
            });
        },

        _cs: cs
    };
}(window));
