/*
 * app.js - UI wiring and the two queue actions.
 *
 * Analysis and Process run the identical pipeline (analyze -> buildPlan);
 * Process simply continues on to execute the plan. Keeping one code path is
 * what makes the dry run trustworthy.
 */
(function (global) {
    'use strict';

    var api = global.premiereApi;
    var F   = global.fsutil;
    var path = F.path;
    var fsp  = F.asyncFs;

    var el = function (id) { return document.getElementById(id); };
    var state = { project: null, sequences: [], outputDir: '', busy: false,
                  cancelled: false, presets: [] };

    function CancelledError() { this.cancelled = true; this.message = 'Cancelled.'; }

    /*
     * Progress is driven from real counts, never a fake animation - on a
     * three-minute walk the user needs to be able to tell "working" from "hung".
     * When the total is not yet known the bar goes indeterminate rather than
     * inventing a percentage.
     */
    function progress(label, done, total) {
        var wrap = el('progWrap'), bar = el('prog');
        wrap.hidden = false;
        el('progLabel').textContent = label || '';
        if (typeof total === 'number' && total > 0) {
            bar.max = total;
            bar.value = Math.min(done, total);
        } else {
            bar.removeAttribute('value');   // indeterminate
        }
    }

    function hideProgress() {
        el('progWrap').hidden = true;
        el('prog').value = 0;
    }

    function checkCancelled() {
        if (state.cancelled) { throw new CancelledError(); }
    }

    // Let the browser paint between slices of work.
    function yieldToUi() {
        return new Promise(function (r) { setTimeout(r, 0); });
    }

    function status(msg, cls) {
        var s = el('status');
        s.textContent = msg || '';
        s.className = 'status ' + (cls || '');
    }

    function setBusy(b) {
        state.busy = b;
        if (b) { state.cancelled = false; }
        el('btnAnalyse').disabled = b;
        el('btnProcess').disabled = b;
        el('btnProbe').disabled = b;
        var reload = el('btnReload');
        if (reload) { reload.disabled = b; }
        if (!b) { hideProgress(); }
    }

    function esc(s) {
        return String(s).replace(/[&<>"]/g, function (c) {
            return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c];
        });
    }

    /**
     * One item in a report: WHAT it is and WHY — two separate things rather
     * than one run-on line. House style shared with The Onliner and The
     * Conformer; the reason gets its own line because that is the part
     * someone acts on, and as "name — reason" it read as an afterthought.
     *
     * "notc": these reports are not timeline-based, so there is no timecode
     * column and the reason lines up under the name.
     */
    function rrow(name, why, kind) {
        var h = '<div class="rrow notc' + (kind ? ' ' + kind : '') + '">' +
                '<div class="rrow-top"><span class="nm">' + esc(name) + '</span></div>';
        if (why) { h += '<div class="why">' + esc(why) + '</div>'; }
        return h + '</div>';
    }

    /* ------------------------------------------------------------- startup */

    async function loadProject() {
        /*
         * Re-check the tools as well as the project. Someone who installs the
         * RAW add-on, or builds a helper, does it with the panel open - and
         * without this the footer and the handles note keep reporting whatever
         * was true when the panel first loaded.
         */
        if (global.trimEngine && global.trimEngine.invalidateRawHealth) {
            global.trimEngine.invalidateRawHealth();
        }
        showFfmpeg();
        updateHandlesNote();

        try {
            var info = await api.getProjectInfo();
            state.project = info;
            state.sequences = info.sequences;
            el('projectLine').textContent = info.name +
                (info.path ? '  —  ' + path.dirname(info.path) : '  —  unsaved');
            el('projectLine').className = '';
            renderSequencePicker();
        } catch (e) {
            el('projectLine').textContent = 'Could not read project: ' + e.message;
            el('projectLine').className = 'bad';
        }
    }

    function renderSequencePicker() {
        var wrap = el('seqPicker');

        // Keep whatever was ticked, so a refresh does not silently reset the
        // selection on a 72-sequence project.
        var previously = {}, hadSelection = false;
        Array.prototype.forEach.call(document.querySelectorAll('.seqchk'), function (b) {
            previously[b.value] = b.checked;
            if (b.checked) { hadSelection = true; }
        });

        if (!state.sequences.length) {
            wrap.className = 'picker muted';
            wrap.innerHTML = '<span class="muted">No sequences in this project.</span>';
            return;
        }
        wrap.className = 'picker';
        wrap.innerHTML = state.sequences.map(function (s) {
            var known = previously.hasOwnProperty(s.id);
            var on = hadSelection ? (known && previously[s.id]) : true;
            return '<label><input type="checkbox" class="seqchk" value="' + esc(s.id) + '"' +
                   (on ? ' checked' : '') + '> ' + esc(s.name) + '</label>';
        }).join('');
    }

    function seqNote(text, cls) {
        var n = el('seqPickerNote');
        n.className = 'pickernote ' + (cls || 'muted');
        n.innerHTML = text;
        n.hidden = !text;
    }

    /*
     * Tick whatever is selected in Premiere's own project panel.
     *
     * On a 134-sequence project the picker is a scroll-and-hunt exercise, while
     * the sequences are already sitting selected in the bin the editor was just
     * looking at. Bins are opened up, so selecting a bin takes every sequence
     * inside it - which is usually the whole point.
     *
     * This REPLACES the current ticks rather than adding to them, so what the
     * panel shows always matches what is selected in Premiere. Anything that is
     * not a sequence is reported rather than quietly dropped.
     */
    async function applyPanelSelection() {
        try {
            // The list must be current or there is nothing to tick.
            await loadProject();

            var res = await api.getPanelSelection();
            var ids = res.sequenceIds || [];

            if (!res.selectionCount) {
                seqNote('Nothing is selected in Premiere\u2019s project panel. Select the ' +
                        'sequences (or a bin of them) there, then press this again.', 'warn');
                return;
            }

            var boxes = document.querySelectorAll('.seqchk');
            var want = {}, i;
            for (i = 0; i < ids.length; i++) { want[ids[i]] = true; }

            var ticked = 0, firstTicked = null;
            Array.prototype.forEach.call(boxes, function (b) {
                b.checked = !!want[b.value];
                if (b.checked) { ticked++; if (!firstTicked) { firstTicked = b; } }
            });

            /*
             * On a 134-sequence list the ticks can land far off screen, leaving
             * the editor with a count and no way to check it without scrolling
             * the lot. Put the first one in front of them.
             */
            if (firstTicked && firstTicked.parentNode.scrollIntoView) {
                firstTicked.parentNode.scrollIntoView({ block: 'nearest' });
            }

            if (!ticked) {
                seqNote('Nothing in that selection is a sequence' +
                        (res.ignoredCount ? ' \u2014 ' + res.ignoredCount + ' item(s) ignored: ' +
                                            esc(res.ignored.join(', ')) : '') +
                        '. The ticks have been cleared.', 'warn');
                return;
            }

            // Picking sequences only means something with this on.
            if (!el('keepChosen').checked) {
                el('keepChosen').checked = true;
                el('keepChosen').dispatchEvent(new Event('change'));
            }

            var msg = 'Ticked ' + ticked + ' sequence' + (ticked === 1 ? '' : 's') +
                      ' from the project panel';
            if (res.binsExpanded) {
                msg += ', found in ' + res.binsExpanded + ' bin' +
                       (res.binsExpanded === 1 ? '' : 's');
            }
            msg += '.';
            if (res.ignoredCount) {
                msg += ' ' + res.ignoredCount + ' non-sequence item(s) ignored: ' +
                       esc(res.ignored.join(', ')) +
                       (res.ignoredCount > res.ignored.length ? '\u2026' : '') + '.';
            }
            /*
             * ids we could not find a checkbox for: a sequence that exists in
             * the project but is not in the list means the list is stale, and
             * silently ticking fewer than the user selected would be worse than
             * saying so.
             */
            if (ticked < ids.length) {
                msg += ' ' + (ids.length - ticked) + ' selected sequence(s) are not in the ' +
                       'list above \u2014 press Refresh.';
            }
            seqNote(msg, ticked < ids.length ? 'warn' : '');
        } catch (e) {
            seqNote('Could not read the project panel selection: ' + esc(String(e.message || e)), 'warn');
        }
    }

    function selectedSequenceIds() {
        var boxes = document.querySelectorAll('.seqchk');
        var out = [];
        Array.prototype.forEach.call(boxes, function (b) { if (b.checked) { out.push(b.value); } });
        return out;
    }

    function readOptions() {
        return {
            outputDir: state.outputDir,
            structureMode: el('structureMode').value,
            removeUnused: el('removeUnused').checked,
            onlyOutsideParent: el('onlyOutside').checked,
            nameMode: selectedNameMode(),
            filenamePrefix: el('filenamePrefix').value,
            useItemName: el('useItemName').checked,
            processMode: selectedProcessMode(),
            useHandles: el('useHandles').checked,
            handleSeconds: parseFloat(el('handleSeconds').value) || 0,
            proxyMode: el('proxyMode').value,
            proxyFolder: el('proxyFolder').value,
            copyAeDeps: el('copyAeDeps').checked,
            moveMultiPart: el('moveMultiPart').checked,
            multiPartBinName: 'Multi-Part Media',
            mediaSubfolder: 'Media'
        };
    }

    /* -------------------------------------------------------- plan + report */

    // Below this, the host cannot reliably write its analysis payload and the
    // run dies partway through with a message about a temp file.
    var MIN_TEMP_BYTES = 200 * 1024 * 1024;

    async function buildPlan() {
        var keepChosen = el('keepChosen').checked;
        var ids = keepChosen ? selectedSequenceIds() : 'ALL';
        if (keepChosen && !ids.length) {
            throw new Error('Select at least one sequence, or untick "Keep Only Chosen Sequences".');
        }

        /*
         * Check the scratch volume before starting, not after several minutes of
         * walking. A full boot disk is what produced "Could not open temp file
         * for writing" with nothing else to go on, and on an edit machine it is
         * a normal Tuesday rather than an exotic failure.
         */
        var tempFree = F.freeSpaceForTemp();
        if (tempFree !== null && tempFree < MIN_TEMP_BYTES) {
            throw new Error('Not enough free space on the system disk to run an analysis — ' +
                            F.humanBytes(tempFree) + ' left.\n\n' +
                            'The panel writes its working file there, separately from wherever ' +
                            'the archive is going. Free up a few GB and try again.');
        }

        /*
         * Driven in slices rather than one blocking call. A 1,700-item project
         * takes minutes in ExtendScript, and a single evalScript gives no
         * progress and no way out of it.
         */
        status('Analysing…');
        progress('Starting…', 0, 0);
        await api.beginAnalysis(ids);

        var steps = 0;
        while (true) {
            checkCancelled();
            var st = await api.analysisStep();
            steps++;

            if (st.phase === 'items') {
                progress(st.label, st.itemsSeen, 0);
            } else {
                // Total is not known up front: the queue grows as nested
                // sequences are discovered. Walked / (walked + queued) is an
                // honest denominator that only ever moves forward.
                progress(st.label, st.sequencesWalked,
                         st.sequencesWalked + st.queued);
            }

            if (st.finished) { break; }
            if (steps % 4 === 0) { await yieldToUi(); }
        }

        checkCancelled();
        progress('Collecting results…', 0, 0);
        var analysis = await api.finishAnalysis();

        /*
         * Stat every referenced file before planning. On a network volume this
         * is the second slow phase, so it gets its own progress and is warmed
         * into a cache that buildPlan() then reads synchronously.
         */
        var paths = [];
        analysis.items.forEach(function (it) {
            if (it.mediaPath) { paths.push(it.mediaPath); }
            if (it.proxyPath) { paths.push(it.proxyPath); }
        });

        status('Checking media on disk…');
        var pre = await F.preResolveMedia(paths, function (done, total) {
            progress('Checking media on disk — ' + done + ' / ' + total, done, total);
        }, function () { return state.cancelled; });
        if (pre && pre.cancelled) { throw new CancelledError(); }

        checkCancelled();
        progress('Building the plan…', 0, 0);
        var plan = global.planner.buildPlan(analysis, readOptions());

        /*
         * Measure where the trim cuts really land before quoting a size. A cut
         * has to start at a keyframe, so the requested range understates a
         * long-GOP archive - by 2.3x on a 10s GOP in testing. Two ffprobe reads
         * per source, so it gets the same progress and cancel treatment as the
         * media scan.
         */
        if (plan.trimJobs && plan.trimJobs.length) {
            status('Measuring the trims…');
            var measured = global.trimEngine.estimateKept(
                plan.trimJobs,
                function (done, total, name) {
                    progress('Measuring the trims — ' + (done + 1) + ' / ' + total +
                             (name ? ' · ' + name : ''), done, total);
                },
                function () { return state.cancelled; });
            if (measured.cancelled) { throw new CancelledError(); }
            global.planner.applyMeasuredTrim(plan, measured.kept);
            await new Promise(function (r) { setTimeout(r, 0); });
        }

        return plan;
    }

    /*
     * The headline number, and an honest account of what it is.
     *
     * This used to be the sum of the source files in every mode, captioned as
     * though it were the archive size. In Trim it ignored the trimming, and in
     * Transcode it did not move when you picked a different preset - which is
     * exactly what it looked like: a broken number. It was not consulting the
     * preset at all, and it could not have: Media Encoder decides output size
     * from the preset and the picture, and no preset file states it up front.
     *
     * So: say what is known, estimate what can be estimated, and say plainly
     * when a number cannot be given rather than showing one that is wrong.
     */
    function sizeHeadline(plan) {
        var t = plan.totals;

        if (t.estimateUnknown > 0) {
            var partial = t.estimateUnknown < t.itemCount;
            return {
                figure: partial ? F.humanBytes(t.estimatedBytes) + ' + transcodes'
                                : 'Not known yet',
                label: partial
                    ? 'Copied media only — ' + t.estimateUnknown + ' clips are being transcoded'
                    : 'Every clip is being transcoded',
                showSource: true,
                note: 'Media Encoder decides the size of a transcode from the preset and ' +
                      'the picture itself, so it cannot be known until it renders. ' +
                      '<strong>Changing the preset will not change the figures above.</strong> ' +
                      'A lower resolution will usually come out smaller than the ' +
                      F.humanBytes(t.estimateUnknownSourceBytes) + ' of source going in — but ' +
                      'ProRes and other mastering codecs regularly come out larger.'
            };
        }

        if (t.estimateIsApproximate) {
            return {
                figure: '≈ ' + F.humanBytes(t.estimatedBytes),
                label: 'Estimated archive size',
                showSource: true,
                note: t.estimateMeasured
                    ? 'Worked out from where each cut actually lands — a trim has to ' +
                      'start at a keyframe, so it keeps a little more than the range you ' +
                      'asked for. Measured within about 2% on test media; expect the real ' +
                      'archive to come out a shade larger, not smaller.'
                    : 'Estimated from how much of each clip is kept. This reads low on ' +
                      'long-GOP media, which has to keep back to the nearest keyframe.'
            };
        }

        return {
            figure: F.humanBytes(t.estimatedBytes),
            label: 'Archive size',
            showSource: false,
            note: ''
        };
    }

    function renderReport(plan, opts) {
        opts = opts || {};
        var t = plan.totals;
        var free = plan.outputDir ? F.freeSpaceFor(path.dirname(plan.outputDir)) : null;
        var h = [];

        var size = sizeHeadline(plan);

        h.push('<div class="card"><h3>' + (opts.executed ? 'Result' : 'Analysis — dry run, nothing written') + '</h3>');
        h.push('<div class="big">' + esc(size.figure) + '</div>');
        h.push('<div class="muted">' + esc(size.label) + '</div>');
        if (size.note) { h.push('<div class="muted">' + size.note + '</div>'); }
        if (size.showSource) {
            h.push('<div class="kv"><span>Source media on disk</span><span>' +
                   F.humanBytes(t.sourceBytes) + '</span></div>');
        }
        h.push('<div class="kv"><span>Items to copy</span><span>' + t.itemCount + '</span></div>');
        h.push('<div class="kv"><span>Files on disk</span><span>' + t.fileCount + '</span></div>');
        h.push('<div class="kv"><span>Sequences traversed</span><span>' + plan.sequencesTraversed.length + '</span></div>');
        h.push('<div class="kv"><span>Skipped</span><span>' + t.skipped + '</span></div>');
        if (free !== null) {
            /*
             * Compare against the source size, not the estimate. A transcode
             * can land larger than the source (camera H.264 out to ProRes is
             * the everyday case), and an estimate that says "plenty of room"
             * before a run that fills the disk is worse than no estimate.
             */
            var okSpace = free > t.sourceBytes * 1.05;
            h.push('<div class="kv"><span>Free at destination</span><span class="' +
                   (okSpace ? 'good' : 'bad') + '">' + F.humanBytes(free) + '</span></div>');
        }
        h.push('</div>');

        if (plan.nameMode !== 'keep') {
            var sample = plan.entries.length ? path.basename(plan.entries[0].destPath) : '(no files)';
            if (plan.nameMode === 'prefix' && !plan.filenamePrefix) {
                h.push('<div class="card"><h3 class="warn">Prefix ignored</h3><div class="muted">' +
                       (plan.filenamePrefixRequested
                          ? '“' + esc(plan.filenamePrefixRequested) + '” has no usable characters once ' +
                            'path-illegal ones are removed, so filenames are unchanged.'
                          : 'No prefix was entered, so filenames are unchanged.') +
                       '</div></div>');
            } else {
                h.push('<div class="card"><h3>Filenames</h3>' +
                       '<div class="kv"><span>Mode</span><span>' +
                       (plan.nameMode === 'prefix' ? 'prefix, original name kept'
                                                   : 'replaced with prefix + number') + '</span></div>' +
                       (plan.filenamePrefix
                          ? '<div class="kv"><span>Prefix</span><span>' + esc(plan.filenamePrefix) + '</span></div>'
                          : '') +
                       '<div class="muted">First file: ' + esc(sample) + '</div></div>');
            }
        }

        if (plan.nameCollisions) {
            h.push('<div class="card"><h3 class="warn">Name collisions resolved (' +
                   plan.nameCollisions + ')</h3><div class="muted">' + plan.nameCollisions +
                   ' file(s) would have landed on a name already taken, so a numeric suffix ' +
                   'was added. Nothing was overwritten. Use “Replace filename with prefix + ' +
                   'number”, or a folder-based Data Structure Mode, to avoid this.</div></div>');
        }

        if (plan.processMode === 'trim') {
            h.push('<div class="card"><h3>Trim (lossless)</h3>');
            h.push('<div class="kv"><span>To trim</span><span>' + plan.trimJobs.length + '</span></div>');
            if (opts.trim) {
                h.push('<div class="kv"><span>Trimmed</span><span class="' +
                       (opts.trim.completed === opts.trim.total ? 'good' : 'bad') + '">' +
                       opts.trim.completed + ' / ' + opts.trim.total + '</span></div>');
                var snapped = opts.trim.results.filter(function (r) { return r.ok && r.snapped; });
                var exact = opts.trim.results.filter(function (r) { return r.ok && !r.snapped; });
                if (exact.length) {
                    h.push('<div class="kv"><span>Cut exactly (intra-frame)</span><span>' +
                           exact.length + '</span></div>');
                }
                if (snapped.length) {
                    h.push('<div class="kv"><span>Snapped to a keyframe (long-GOP)</span><span>' +
                           snapped.length + '</span></div>');
                    var worst = snapped.reduce(function (a, r) {
                        return r.snapBackSec > a ? r.snapBackSec : a; }, 0);
                    h.push('<div class="muted">Kept up to ' + worst.toFixed(2) +
                           's extra ahead of the in point so the cut lands on a keyframe — ' +
                           'still a stream copy, nothing re-encoded.</div>');
                }
                if (opts.trim.fellBackToCopy) {
                    h.push('<div class="kv"><span class="warn">Copied whole instead</span><span>' +
                           opts.trim.fellBackToCopy + '</span></div>' +
                           '<div class="muted">These could not be cut safely, so the full file ' +
                           'is in the archive rather than nothing.</div>');
                }
                var failed = opts.trim.results.filter(function (r) { return !r.ok; });
                if (failed.length) {
                    h.push('<ul class="list">');
                    failed.slice(0, 8).forEach(function (r) {
                        h.push('<li class="bad">' + esc(r.name || r.sourcePath) + ' — ' +
                               esc(r.error) + '</li>');
                    });
                    h.push('</ul>');
                }
            }
            if (plan.trimSkipped.length) {
                h.push('<div class="muted" style="margin-top:6px">' + plan.trimSkipped.length +
                       ' item(s) copied whole:</div>');
                plan.trimSkipped.slice(0, 8).forEach(function (t) {
                    h.push(rrow(t.name, t.reason));
                });
            }
            h.push('</div>');
        }

        if (plan.processMode === 'transcode') {
            h.push('<div class="card"><h3>Transcode</h3>');
            h.push('<div class="kv"><span>To transcode</span><span>' +
                   plan.transcodeJobs.length + '</span></div>');
            if (plan.useHandles) {
                var ranged = plan.transcodeJobs.filter(function (j) { return j.range; });
                var whole = plan.transcodeJobs.length - ranged.length;
                var keptSec = ranged.reduce(function (a, j) { return a + j.range.durationSec; }, 0);
                h.push('<div class="kv"><span>Handles</span><span>' +
                       plan.handleSeconds + 's either side</span></div>');
                h.push('<div class="kv"><span>Trimmed to used range</span><span>' +
                       ranged.length + '</span></div>');
                if (keptSec) {
                    h.push('<div class="kv"><span>Total kept</span><span>' +
                           Math.round(keptSec) + 's</span></div>');
                }
                if (whole) {
                    h.push('<div class="kv"><span class="warn">Whole clip kept</span><span>' +
                           whole + '</span></div>' +
                           '<div class="muted">No timeline range was recorded for these — ' +
                           'kept in full rather than risk truncating them.</div>');
                }
            }
            if (opts.transcode) {
                var w = opts.transcode.watch;
                h.push('<div class="kv"><span>Rendered</span><span class="' +
                       (w.completed === w.total ? 'good' : 'bad') + '">' +
                       w.completed + ' / ' + w.total + '</span></div>');
                if (opts.transcode.refused.length) {
                    h.push('<div class="kv"><span class="bad">Refused by Media Encoder</span><span>' +
                           opts.transcode.refused.length + '</span></div>');
                }
                var missed = w.results.filter(function (r) { return !r.ok; });
                if (missed.length) {
                    h.push('<ul class="list">');
                    missed.slice(0, 10).forEach(function (r) {
                        h.push('<li class="bad">' + esc(r.name) + ' — no output produced</li>');
                    });
                    h.push('</ul>');
                }
                var sample = w.results.filter(function (r) { return r.ok; })[0];
                if (sample) {
                    h.push('<div class="muted">Media Encoder wrote: ' +
                           esc(path.basename(sample.outputPath)) + '</div>');
                }
            }
            if (opts.remap) {
                h.push('<div class="kv"><span>Timeline re-aligned</span><span class="' +
                       (opts.remap.clips ? 'good' : 'muted') + '">' +
                       opts.remap.clips + ' clip(s)</span></div>');
                if (opts.remap.details && opts.remap.details.length) {
                    var d0 = opts.remap.details[0];
                    h.push('<div class="muted">Media now starts ' + d0.shift.toFixed(2) +
                           's later; clip in/out points were shifted to match, so the edit ' +
                           'still shows the same frames.</div>');
                }
            }
            if (plan.transcodeSkipped.length) {
                h.push('<div class="muted" style="margin-top:6px">' + plan.transcodeSkipped.length +
                       ' item(s) copied rather than transcoded:</div>');
                plan.transcodeSkipped.slice(0, 10).forEach(function (t) {
                    h.push(rrow(t.name, t.reason));
                });
            }
            h.push('</div>');
        }

        if (plan.proxyMode !== 'none' || plan.keptProxyRefs.length) {
            h.push('<div class="card"><h3>Proxies</h3>');
            h.push('<div class="kv"><span>Mode</span><span>' + esc(plan.proxyMode) + '</span></div>');
            if (plan.totals.proxies) {
                h.push('<div class="kv"><span>Proxy files</span><span>' + plan.totals.proxies + '</span></div>');
                h.push('<div class="kv"><span>Proxy size</span><span>' +
                       F.humanBytes(plan.totals.proxyBytes) + '</span></div>');
                h.push('<div class="kv"><span>Folder</span><span>' +
                       (plan.proxyFolder === 'separate' ? 'separate Proxies folder'
                                                        : 'next to the main media') + '</span></div>');
            }
            if (opts.proxies) {
                var pf = opts.proxies.results.filter(function (r) { return !r.ok; });
                h.push('<div class="kv"><span>Re-attached</span><span class="good">' +
                       opts.proxies.attached + '</span></div>');
                if (pf.length) {
                    h.push('<div class="kv"><span class="bad">Attach failures</span><span>' +
                           pf.length + '</span></div>');
                    pf.slice(0, 8).forEach(function (r) {
                        h.push(rrow(r.name || r.nodeId, r.error || ('code ' + r.code), 'bad'));
                    });
                }
            }
            if (plan.proxyOnlyItems.length) {
                h.push('<div class="warn" style="margin-top:6px"><b>' + plan.proxyOnlyItems.length +
                       ' item(s) archived as proxy only.</b> Their full-resolution media is not in ' +
                       'this archive and stays referenced at its original location — it will show ' +
                       'offline until that storage is available again.</div>');
                plan.proxyOnlyItems.slice(0, 12).forEach(function (i) {
                    h.push(rrow(i.name, i.originalMain));
                });
                if (plan.proxyOnlyItems.length > 12) {
                    h.push('<div class="rrow notc"><div class="why">and ' + (plan.proxyOnlyItems.length - 12) + ' more</div></div>');
                }
            }
            if (plan.keptProxyRefs.length) {
                h.push('<div class="warn" style="margin-top:6px">' + plan.keptProxyRefs.length +
                       ' item(s) keep a proxy attachment pointing at the original location, ' +
                       'because proxies are not being copied. Premiere simply will not find those ' +
                       'proxies in the archive.</div>');
            }
            h.push('</div>');
        }

        if (plan.multiPart.length) {
            var byGroup = {};
            plan.multiPart.forEach(function (m) {
                byGroup[m.group] = (byGroup[m.group] || 0) + 1;
            });
            h.push('<div class="card"><h3>Multi-part items (' + plan.multiPart.length + ')</h3>');
            Object.keys(byGroup).forEach(function (g) {
                h.push('<div class="kv"><span>' + esc(g) + '</span><span>' + byGroup[g] + '</span></div>');
            });
            h.push('<div class="muted">' + (plan.moveMultiPart
                ? 'Will be grouped under “' + esc(plan.multiPartBinName) + '”.'
                : 'Not being grouped — tick “Move Multi-Part Items to Sub-Bin”.') + '</div>');
            if (opts.grouping) {
                h.push('<div class="kv"><span>Moved</span><span class="good">' +
                       opts.grouping.moved + '</span></div>');
                if (opts.grouping.failed && opts.grouping.failed.length) {
                    h.push('<div class="kv"><span>Failed to move</span><span class="bad">' +
                           opts.grouping.failed.length + '</span></div>');
                }
            }
            h.push('</div>');
        }

        if (plan.aeProjects && plan.aeProjects.length) {
            plan.aeProjects.forEach(function (a) {
                var bad = a.missing.length || a.foreign.length || !a.ok;
                h.push('<div class="card"><h3' + (bad ? ' class="warn"' : '') + '>After Effects: ' +
                       esc(a.name) + '</h3>');
                if (!a.ok) {
                    h.push('<div class="bad">Could not read this project: ' + esc(a.error) + '</div>');
                } else {
                    h.push('<div class="kv"><span>Footage referenced</span><span>' + a.referenced + '</span></div>');
                    h.push('<div class="kv"><span>Collected</span><span class="good">' + a.added + '</span></div>');
                    if (a.alreadyInArchive) {
                        h.push('<div class="kv"><span>Already in the archive</span><span>' +
                               a.alreadyInArchive + '</span></div>');
                    }
                    if (a.missing.length) {
                        h.push('<div class="kv"><span class="bad">Missing on disk</span><span>' +
                               a.missing.length + '</span></div><ul class="list">');
                        a.missing.slice(0, 10).forEach(function (m) { h.push('<li>' + esc(m) + '</li>'); });
                        h.push('</ul>');
                    }
                    if (a.foreign.length) {
                        h.push('<div class="kv"><span class="bad">Windows paths, cannot resolve</span><span>' +
                               a.foreign.length + '</span></div>' +
                               '<div class="muted">This .aep was saved on Windows. Those files ' +
                               'cannot be located from this Mac and were NOT collected.</div>');
                    }
                    h.push('<div class="muted">The .aep still needs relinking once in After ' +
                           'Effects — its internal paths are not rewritten.</div>');
                    if (!a.relinkable) {
                        h.push('<div class="bad" style="margin-top:6px">' +
                               '<b>Premiere cannot relink this comp by script.</b> ' +
                               'canChangeMediaPath() is false for Dynamic Link items, so the ' +
                               'consolidated project still points at the ORIGINAL .aep:<br>' +
                               '<span class="muted">' + esc(a.originalPath) + '</span><br>' +
                               'The copy is in the archive' +
                               (a.archivePath ? ' at <span class="muted">' + esc(a.archivePath) + '</span>' : '') +
                               ', but you must relink each comp in Premiere by hand ' +
                               '(right-click → Link Media) after moving the archive. ' +
                               'Do not delete the original until you have.</div>');
                    }
                }
                h.push('</div>');
            });
        }

        if (!plan.copyAeDeps && plan.aeComps.length) {
            h.push('<div class="card"><h3 class="warn">After Effects comps (' +
                   plan.aeComps.length + ')</h3><div class="muted">The .aep files are copied, ' +
                   'but the footage used <em>inside</em> those comps is NOT — that needs the AE ' +
                   'project parsed or After Effects scripted, which this panel does not do. ' +
                   'Consolidate them from After Effects as well, or the archive is incomplete.' +
                   '</div><ul class="list">');
            plan.aeComps.slice(0, 20).forEach(function (a) {
                h.push('<li>' + esc(a.name) + '</li>');
            });
            h.push('</ul></div>');
        }

        if (opts.removal) {
            h.push('<div class="card"><h3>Unused items removed</h3>' +
                   '<div class="kv"><span>Clips</span><span>' + opts.removal.clipsRemoved + '</span></div>' +
                   '<div class="kv"><span>Sequences</span><span>' + opts.removal.sequencesRemoved + '</span></div>' +
                   '<div class="kv"><span>Empty bins tidied</span><span>' + opts.removal.emptyBinsRemoved + '</span></div>' +
                   (opts.removal.notFound
                      ? '<div class="kv"><span class="warn">Not found</span><span>' + opts.removal.notFound + '</span></div>'
                      : '') +
                   '<div class="muted">Applied to the consolidated copy only.</div></div>');
        }

        var seqCount = plan.entries.filter(function (e) { return e.isImageSequence; }).length;
        if (seqCount) {
            h.push('<div class="card"><h3>Image sequences</h3><div class="muted">' + seqCount +
                   ' item(s) expanded from a single frame to the full numbered run. ' +
                   'Premiere’s getMediaPath() only reports frame one.</div></div>');
        }

        if (plan.problems.length) {
            h.push('<div class="card"><h3 class="bad">Problems (' + plan.problems.length + ')</h3>');
            plan.problems.forEach(function (p) {
                h.push(rrow(p.item.name, p.reason, 'bad'));
            });
            h.push('</div>');
        }

        if (plan.unresolved.length) {
            h.push('<div class="card"><h3 class="warn">Not followed (' + plan.unresolved.length + ')</h3>');
            if (el('removeUnused').checked && el('deleteUnused').checked) {
                h.push('<div class="bad"><b>Deleting unused items is ON.</b> The component ' +
                       'clips of these items were never identified as used, so they will be ' +
                       'removed from the consolidated project and these clips will break. ' +
                       'Turn that option off for this run.</div>');
            }
            h.push('<div class="muted">These were reached but could not be expanded. ' +
                   'Their contents are NOT in the totals above.</div>');
            plan.unresolved.forEach(function (u) {
                h.push(rrow(u.name + ' (' + u.kind + ')', u.reason, 'warn'));
            });
            h.push('</div>');
        }

        if (plan.warnings.length) {
            h.push('<div class="card"><h3 class="warn">Warnings</h3><ul class="list">');
            plan.warnings.forEach(function (w) { h.push('<li>' + esc(w) + '</li>'); });
            h.push('</ul></div>');
        }

        var unused = plan.skipped.filter(function (s) { return /Unused/.test(s.reason); });
        if (unused.length) {
            h.push('<div class="card"><h3>Unused, will not be copied (' + unused.length + ')</h3><ul class="list">');
            unused.slice(0, 40).forEach(function (s) { h.push('<li>' + esc(s.item.name) + '</li>'); });
            if (unused.length > 40) { h.push('<li class="muted">…and ' + (unused.length - 40) + ' more</li>'); }
            h.push('</ul></div>');
        }

        h.push('<div class="card"><h3>Sequences traversed</h3>');
        plan.sequencesTraversed.forEach(function (s) {
            h.push(rrow(s.name, 'via ' + s.via));
        });
        h.push('</div>');

        el('report').innerHTML = h.join('');
        el('reportSection').hidden = false;
        el('reportSection').scrollIntoView({ behavior: 'smooth' });
    }

    /* ------------------------------------------------------------ execution */

    async function copyPlan(plan) {
        var jobs = [];
        plan.entries.forEach(function (e) {
            // A transcoded entry is rendered by Media Encoder, not copied.
            if (e.transcode || e.trim) { return; }
            e.fileMap.forEach(function (fm) { jobs.push(fm); });
        });

        var done = 0, bytes = 0, failures = [];
        for (var i = 0; i < jobs.length; i++) {
            var j = jobs[i];
            try {
                await fsp.mkdir(path.dirname(j.dest), { recursive: true });
                await fsp.copyFile(j.src, j.dest);
                var st = F.statSafe(j.src);
                if (st) {
                    bytes += st.size;
                    try { await fsp.utimes(j.dest, st.atime, st.mtime); } catch (e) { /* non-fatal */ }
                }
            } catch (e) {
                failures.push({ src: j.src, dest: j.dest, error: e.message });
            }
            done++;
            if (done % 5 === 0 || done === jobs.length) {
                progress('Copying — ' + done + ' / ' + jobs.length + ' files, ' +
                         F.humanBytes(bytes), done, jobs.length);
                status('Copying…');
                await yieldToUi();
            }
            if (state.cancelled) {
                return { copied: done - failures.length, failures: failures,
                         bytes: bytes, cancelled: true, remaining: jobs.length - done };
            }
        }
        return { copied: done - failures.length, failures: failures, bytes: bytes };
    }

    function writeReportFiles(plan, extra) {
        var stamp = new Date().toISOString().replace(/[:.]/g, '-');
        var jsonPath = path.join(plan.outputDir, '_consolidation-report-' + stamp + '.json');
        F.fs.writeFileSync(jsonPath, JSON.stringify({ plan: plan, result: extra }, null, 2), 'utf8');
        return jsonPath;
    }

    /* -------------------------------------------------------------- actions */

    async function onAnalyse() {
        if (!state.outputDir) { status('Choose a destination folder first.', 'warn'); return; }
        setBusy(true);
        try {
            var plan = await buildPlan();
            renderReport(plan);
            status('Analysis complete — nothing was written.', 'good');
        } catch (e) {
            if (e.cancelled) { status('Cancelled — nothing was written.', 'muted'); }
            else { status('Analysis failed: ' + e.message, 'bad'); }
        } finally { setBusy(false); }
    }

    async function onProcess() {
        if (!state.outputDir) { status('Choose a destination folder first.', 'warn'); return; }
        setBusy(true);
        try {
            var plan = await buildPlan();
            renderReport(plan);

            var sizeText = plan.totals.estimateUnknown > 0
                ? F.humanBytes(plan.totals.sourceBytes) + ' of source, output size set by Media Encoder'
                : (plan.totals.estimateIsApproximate ? '≈ ' : '') +
                  F.humanBytes(plan.totals.estimatedBytes);
            var msg = 'Copy ' + plan.totals.itemCount + ' items (' +
                      sizeText + ', ' + plan.totals.fileCount +
                      ' files) to:\n\n' + plan.outputDir +
                      '\n\nThe open project will then be SAVED AS a copy in that folder and ' +
                      'relinked to the new media. Your original .prproj on disk is not modified.';
            if (plan.problems.length) {
                msg += '\n\n' + plan.problems.length + ' problem(s) will be skipped — see the report.';
            }

            /*
             * The proxy-only modes deliberately leave media out of the archive.
             * The item/size counts alone hide that, and this dialog is the last
             * checkpoint before a run that is awkward to undo.
             */
            if (plan.processMode === 'trim' && plan.trimJobs.length) {
                msg += '\n\nTRIM: ' + plan.trimJobs.length + ' item(s) will be cut to the ' +
                       'range used plus ' + plan.handleSeconds + 's handles, by lossless ' +
                       'stream copy. The original codec is kept and nothing is re-encoded. ' +
                       'The archive will NOT contain the unused parts of these clips.';
            }

            if (plan.processMode === 'transcode' && plan.transcodeJobs.length) {
                var pre = selectedPreset();
                msg += '\n\nTRANSCODE: ' + plan.transcodeJobs.length + ' item(s) will be ' +
                       'rendered by Adobe Media Encoder using "' +
                       (pre ? pre.name : '(no preset)') + '". This launches Media Encoder and ' +
                       'can take a long time. The archive will contain the transcodes, NOT the ' +
                       'original media.';
            }

            if (plan.proxyOnlyItems.length) {
                msg += '\n\nPROXY ONLY: ' + plan.proxyOnlyItems.length + ' item(s) will be ' +
                       'archived at proxy resolution. Their full-resolution media is NOT ' +
                       'copied and stays referenced at its original location.';
            }
            var droppedNoProxy = plan.skipped.filter(function (sk) {
                return /never copies full-resolution/.test(sk.reason);
            });
            if (droppedNoProxy.length) {
                msg += '\n\nWARNING: ' + droppedNoProxy.length + ' clip(s) have no proxy and ' +
                       'will NOT be in the archive at all:\n  ' +
                       droppedNoProxy.slice(0, 8).map(function (sk) { return sk.item.name; }).join('\n  ') +
                       (droppedNoProxy.length > 8 ? '\n  …and ' + (droppedNoProxy.length - 8) + ' more' : '');
            }
            if (plan.unresolved.length) {
                msg += '\n\nWARNING: ' + plan.unresolved.length +
                       ' item(s) could not be expanded and their contents are NOT included:\n  ' +
                       plan.unresolved.slice(0, 6).map(function (u) {
                           return u.name + ' (' + u.kind + ')';
                       }).join('\n  ');

                /*
                 * The dangerous combination. A merged or multicam clip that
                 * could not be expanded has component items we never marked as
                 * used - so with deletion on they get removed from the copy and
                 * the clip is broken. Deleting is not undoable from here.
                 */
                if (el('removeUnused').checked && el('deleteUnused').checked) {
                    msg += '\n\nSTOP AND READ: you are also deleting unused items. The ' +
                           'component clips of the item(s) above were never identified as ' +
                           'used, so they will be REMOVED from the consolidated project and ' +
                           'those clips will break.\n\nTurn off "Also delete them from the ' +
                           'consolidated project" before running this.';
                }
            }
            if (!global.confirm(msg)) { status('Cancelled.', 'muted'); return; }

            F.ensureDir(plan.outputDir);

            /*
             * Transcode before saveAs, while the project items still point at the
             * ORIGINAL media - that is what Media Encoder reads. Relinking first
             * would have it render the copies.
             */
            var trimResult = null;
            if (plan.processMode === 'trim' && plan.trimJobs.length) {
                if (!plan.useHandles) {
                    throw new Error('Trim needs "Only keep the range used" switched on — ' +
                                    'otherwise there is nothing to trim to.');
                }
                status('Recording media start times…');
                var stT = await api.captureStartTimes(
                    plan.trimJobs.map(function (j) { return j.nodeId; })
                                 .filter(function (n) { return n; }));
                plan.startTimesBefore = stT.startTimes;

                plan.trimJobs.forEach(function (j) { F.ensureDir(path.dirname(j.destStem)); });

                status('Trimming (lossless stream copy)…');
                trimResult = await global.trimEngine.trimAll(plan.trimJobs, {
                    onProgress: function (done, total, name) {
                        progress('Trimming — ' + done + ' / ' + total +
                                 (name ? '  ' + name : ''), done, total);
                    },
                    shouldStop: function () { return state.cancelled; }
                });

                if (trimResult.cancelled) {
                    status('Cancelled during trimming. The project was NOT saved or ' +
                           'relinked; the output folder holds a partial set.', 'warn');
                    return;
                }

                /*
                 * Anything that could not be trimmed falls back to a whole-file
                 * copy. Without this the archive would simply be MISSING that
                 * media - a silent hole, which is worse than a bigger archive.
                 */
                var fellBack = 0;
                trimResult.results.forEach(function (r) {
                    if (r.ok) { return; }
                    plan.entries.forEach(function (e) {
                        if (e.trim && e.sourcePath === r.sourcePath) {
                            e.trim = false;          // copyPlan will pick it up
                            fellBack++;
                        }
                    });
                });
                trimResult.fellBackToCopy = fellBack;

                /*
                 * Point each entry at what was actually written.
                 *
                 * Match on SOURCE path, not on the destination stem. ffmpeg keeps
                 * the container so the stem matches, but RED writes into a folder
                 * and names the clip itself - so stem-matching silently failed
                 * there and the relink went to a path that did not exist.
                 */
                trimResult.results.forEach(function (r) {
                    if (!r.ok || !r.outputPath) { return; }
                    plan.entries.forEach(function (e) {
                        if (e.trim && e.sourcePath === r.sourcePath) {
                            e.destPath = r.outputPath;
                        }
                    });
                });
            }

            var transcodeResult = null;
            if (plan.processMode === 'transcode' && plan.transcodeJobs.length) {
                var preset = selectedPreset();
                if (!preset) { throw new Error('Choose a Media Encoder preset first.'); }
                if (global.transcode.presetIsKnownBroken(preset)) {
                    throw new Error('HEVC / H.265 does not work through scripting on this ' +
                                    'build — Media Encoder accepts the job and produces ' +
                                    'nothing. Choose another format.');
                }

                /*
                 * Media start times BEFORE anything changes. Trimming shifts
                 * where a file begins, and every clip referencing it has to be
                 * shifted by the same amount afterwards or the edit shows the
                 * wrong frames. Measured, not assumed - the encoder rounds the
                 * cut to a frame boundary.
                 */
                if (plan.useHandles) {
                    status('Recording media start times…');
                    var st = await api.captureStartTimes(
                        plan.transcodeJobs.map(function (j) { return j.nodeId; }));
                    plan.startTimesBefore = st.startTimes;
                }

                status('Queueing ' + plan.transcodeJobs.length + ' transcode job(s)…');
                plan.transcodeJobs.forEach(function (j) {
                    F.ensureDir(path.dirname(j.stem));
                });

                var queued = await api.queueTranscodes(
                    plan.transcodeJobs.map(function (j) {
                        var job = { nodeId: j.nodeId, outputPath: j.stem };
                        // Omitting in/out means "encode the whole clip", which is
                        // the safe reading of "no recorded range".
                        if (j.range) {
                            job.inSec = j.range.inSec;
                            job.outSec = j.range.outSec;
                        }
                        return job;
                    }),
                    preset.path,
                    plan.analysedProjectPath);

                var refused = queued.jobs.filter(function (j) { return !j.ok; });

                status('Media Encoder is rendering…');
                var watch = await global.transcode.watchOutputs(
                    plan.transcodeJobs.filter(function (j) {
                        return queued.jobs.some(function (q) {
                            return q.nodeId === j.nodeId && q.ok;
                        });
                    }),
                    {
                        onProgress: function (done, total) {
                            progress('Transcoding — ' + done + ' / ' + total + ' rendered',
                                     done, total);
                        },
                        shouldStop: function () { return state.cancelled; }
                    });

                transcodeResult = {
                    queued: queued.queued,
                    refused: refused,
                    watch: watch
                };

                if (watch.cancelled) {
                    status('Cancelled. Media Encoder may still be rendering queued jobs — ' +
                           'check its queue. The project was NOT saved or relinked.', 'warn');
                    return;
                }
                if (watch.stalled) {
                    status('Media Encoder stopped producing output with ' +
                           (watch.total - watch.completed) + ' job(s) unfinished. The project ' +
                           'was NOT saved or relinked — check the Media Encoder queue.', 'bad');
                    renderReport(plan, { executed: false, transcode: transcodeResult });
                    return;
                }

                /*
                 * AME chose the real filenames, so the plan's destinations are
                 * updated to whatever actually landed before anything relinks.
                 */
                watch.results.forEach(function (r) {
                    if (!r.ok || !r.outputPath) { return; }
                    plan.entries.forEach(function (e) {
                        if (e.transcode && e.destStem === r.stem) {
                            e.destPath = r.outputPath;
                        }
                    });
                });
            }

            var copyResult = await copyPlan(plan);
            if (copyResult.cancelled) {
                status('Cancelled after ' + copyResult.copied + ' file(s). The project was ' +
                       'NOT saved or relinked — your original is untouched, and the output ' +
                       'folder holds a partial copy.', 'warn');
                return;
            }

            status('Saving project copy…');
            var projName = (plan.projectName || 'Consolidated').replace(/\.prproj$/i, '');
            var newProjectPath = path.join(plan.outputDir, projName + '.prproj');
            await api.saveProjectCopyTo(newProjectPath, plan.analysedProjectPath);

            status('Relinking…');
            // One entry can stand for several project items that shared a file,
            // so every one of them has to be repointed at the single copy.
            var pairs = [];
            plan.entries.forEach(function (e) {
                if (!e.canRelink) { return; }
                (e.nodeIds || [e.nodeId]).forEach(function (id) {
                    if (id) { pairs.push({ nodeId: id, newPath: e.destPath }); }
                });
            });
            // Guard against the wrong project: after saveAs, the active project
            // is the new copy, so that is what relink must match.
            var relinkResult = await api.relink(pairs, newProjectPath);
            var relinkFailed = relinkResult.results.filter(function (r) { return !r.ok; });

            /*
             * Everything below edits the CONSOLIDATED COPY, which is now the
             * active project. The original was saved out before the relink and
             * is never touched by any of it.
             */
            /*
             * Trimmed media begins later than the original, so every clip that
             * referenced it must have its in/out shifted to match. This runs
             * after the relink, when startTime() reports the NEW media.
             */
            var remapResult = null;
            if (plan.useHandles && plan.startTimesBefore && plan.startTimesBefore.length &&
                (plan.processMode === 'transcode' || plan.processMode === 'trim')) {
                status('Re-aligning the timeline to the trimmed media…');
                remapResult = await api.remapTrimmedClips(
                    plan.startTimesBefore.map(function (s) {
                        return { nodeId: s.nodeId, oldStart: s.startSec };
                    }),
                    newProjectPath);
            }

            var removal = null, grouping = null, proxyResult = null;

            var proxyPairs = [];
            plan.entries.forEach(function (e) {
                if (!e.isProxy) { return; }
                (e.nodeIds || []).forEach(function (id) {
                    if (id) { proxyPairs.push({ nodeId: id, proxyPath: e.destPath }); }
                });
            });
            if (proxyPairs.length) {
                status('Re-attaching proxies…');
                proxyResult = await api.attachProxies(proxyPairs, newProjectPath);
            }

            if (el('removeUnused').checked && el('deleteUnused').checked && plan.unusedNodeIds.length) {
                status('Removing unused items…');
                removal = await api.removeUnusedItems(plan.unusedNodeIds, newProjectPath);
            }

            if (plan.moveMultiPart && plan.multiPart.length) {
                status('Grouping multi-part items…');
                grouping = await api.organiseMultiPart(
                    plan.multiPart.map(function (m) { return { nodeId: m.nodeId, group: m.group }; }),
                    plan.multiPartBinName, newProjectPath);
            }

            await api.saveProject();

            var reportPath = writeReportFiles(plan, {
                copy: copyResult,
                relink: relinkResult.results,
                removal: removal,
                grouping: grouping,
                remap: remapResult,
                transcode: transcodeResult,
                trim: trimResult,
                proxies: proxyResult,
                projectPath: newProjectPath
            });

            renderReport(plan, { executed: true, removal: removal, grouping: grouping,
                                 proxies: proxyResult, transcode: transcodeResult,
                                 remap: remapResult, trim: trimResult });

            var summary = 'Done. ' + copyResult.copied + ' files copied (' +
                          F.humanBytes(copyResult.bytes) + ').';
            if (transcodeResult) {
                summary += ' Transcoded ' + transcodeResult.watch.completed + '/' +
                           transcodeResult.watch.total + '.';
            }
            if (trimResult) {
                summary += ' Trimmed ' + trimResult.completed + '/' + trimResult.total + '.';
            }
            if (remapResult && remapResult.clips) {
                summary += ' Re-aligned ' + remapResult.clips + ' clip(s) to the trimmed media.';
            }
            if (copyResult.failures.length) { summary += ' ' + copyResult.failures.length + ' copy failure(s).'; }
            if (relinkFailed.length) { summary += ' ' + relinkFailed.length + ' relink failure(s).'; }
            if (removal) {
                summary += ' Removed ' + removal.clipsRemoved + ' unused item(s)';
                if (removal.sequencesRemoved) { summary += ' and ' + removal.sequencesRemoved + ' sequence(s)'; }
                summary += '.';
            }
            if (grouping) { summary += ' Grouped ' + grouping.moved + ' multi-part item(s).'; }
            if (proxyResult) {
                var pFail = proxyResult.results.filter(function (r) { return !r.ok; }).length;
                summary += ' Re-attached ' + proxyResult.attached + ' prox' +
                           (proxyResult.attached === 1 ? 'y' : 'ies') + '.';
                if (pFail) { summary += ' ' + pFail + ' proxy attach failure(s).'; }
            }
            summary += ' Report: ' + path.basename(reportPath);
            status(summary, (copyResult.failures.length || relinkFailed.length) ? 'warn' : 'good');

        } catch (e) {
            if (e.cancelled) {
                status('Cancelled. Anything already copied is still on disk — check the ' +
                       'output folder before re-running.', 'warn');
            } else {
                status('Process failed: ' + e.message, 'bad');
            }
        } finally { setBusy(false); }
    }

    async function onProbe() {
        setBusy(true);
        try {
            var r = await api.probe();
            var h = ['<div class="card"><h3>API probe</h3>'];
            h.push('<div class="kv"><span>Premiere</span><span>' + esc(r.hostVersion) + '</span></div>');
            h.push('<div class="kv"><span>Project items</span><span>' + r.itemCount + '</span></div>');
            h.push('<div class="kv"><span>Sequences</span><span>' + r.sequenceCount + '</span></div>');
            h.push('</div><div class="card"><h3>Methods</h3>');
            Object.keys(r.methods).forEach(function (k) {
                var v = r.methods[k];
                var cls = (v === 'MISSING' || v === 'THREW') ? 'bad' : 'muted';
                h.push('<div class="kv"><span>' + esc(k) + '</span><span class="' + cls + '">' + esc(v) + '</span></div>');
            });
            h.push('</div>');
            if (r.notes.length) {
                h.push('<div class="card"><h3>Notes</h3><ul class="list">');
                r.notes.forEach(function (n) { h.push('<li>' + esc(n) + '</li>'); });
                h.push('</ul></div>');
            }
            el('report').innerHTML = h.join('');
            el('reportSection').hidden = false;
            status('Probe complete.', 'good');
        } catch (e) {
            status('Probe failed: ' + e.message, 'bad');
        } finally { setBusy(false); }
    }

    /* ----------------------------------------------------------------- wire */

    /*
     * The folder picker lives on window.cep.fs, NOT on CSInterface - CEP 12's
     * CSInterface.js has no showOpenDialog of any kind. Try the richer Ex form,
     * fall back to the plain one, and leave the field typeable if neither is
     * present so the panel is never a dead end.
     */
    function pickOutput() {
        var cepfs = global.cep && global.cep.fs;
        if (!cepfs || !(cepfs.showOpenDialogEx || cepfs.showOpenDialog)) {
            status('No folder dialog available - type or paste the destination path.', 'warn');
            el('outputDir').removeAttribute('readonly');
            el('outputDir').focus();
            return;
        }

        var res;
        try {
            res = cepfs.showOpenDialogEx
                ? cepfs.showOpenDialogEx(false, true, 'Choose a destination folder', '')
                : cepfs.showOpenDialog(false, true, 'Choose a destination folder', '');
        } catch (e) {
            status('Folder dialog failed: ' + e.message, 'bad');
            return;
        }

        var dir = (res && res.data && res.data.length) ? res.data[0] : null;
        if (!dir) { return; }                       // user cancelled

        // macOS returns a plain POSIX path, but some builds return a file:// URL.
        dir = String(dir);
        if (dir.indexOf('file://') === 0) { dir = decodeURI(dir.slice(7)); }
        setOutputDir(dir);
    }

    function setOutputDir(dir) {
        state.outputDir = dir;
        el('outputDir').value = dir;
        if (dir && !F.exists(dir)) {
            status('That folder does not exist yet - it will be created.', 'warn');
        } else {
            status('');
        }
    }

    // Phase 5 will need this; showing it now means a broken or missing binary
    // is visible long before a trim run depends on it.
    function showFfmpeg() {
        var line = el('ffmpegLine');
        if (!line || !global.ffmpegTools) { return; }
        var f = global.ffmpegTools.ffmpeg();
        if (!f.found) {
            line.textContent = 'ffmpeg: not found - run scripts/fetch-ffmpeg.sh (needed for Phase 5)';
            line.className = 'tiny warn';
            return;
        }
        var bits = ['ffmpeg ' + (f.major !== null ? f.major : '?') + ' (' + f.source + ')'];
        if (f.isStatic === false) { bits.push('not static'); }
        if (!f.usableForTrim) { bits.push('too old for lossless trim'); }

        // RAW trimming is a plugin point: say plainly whether it is switched on,
        // because otherwise "why was my R3D copied whole?" is a mystery.
        if (global.trimEngine && global.trimEngine.rawHealthAll) {
            var raw = global.trimEngine.rawHealthAll();
            var have = [], broken = [];
            for (var rext in raw) {
                if (!raw.hasOwnProperty(rext)) { continue; }
                if (raw[rext].state === 'ready') { have.push(raw[rext].label); }
                else if (raw[rext].state === 'needs-libs') { broken.push(raw[rext].label); }
            }
            var rawBit = have.length ? 'RAW trim: ' + have.join(' + ') : 'RAW trim: off';
            // Say "installed but not working" rather than "off" - they are
            // different problems with different fixes.
            if (broken.length) { rawBit += ' (' + broken.join(' and ') + ' needs its libraries)'; }
            bits.push(rawBit);
        }

        line.textContent = bits.join(' — ');
        line.className = 'tiny ' + (f.usableForTrim ? 'muted' : 'warn');
    }

    /*
     * The proxy-only modes leave the full-resolution media out of the archive.
     * That is the point of them, but it is a big enough consequence to say
     * before the run rather than discover after it.
     */
    function updateProxyUi() {
        var mode = el('proxyMode').value;
        var note = el('proxyModeNote');
        var folder = el('proxyFolder');

        folder.disabled = (mode === 'none');

        if (mode === 'none') {
            note.textContent = 'Proxies are ignored. Any proxy already attached stays ' +
                               'pointing at its original location.';
            note.className = 'note';
        } else if (mode === 'both') {
            note.textContent = 'Full archive: main media plus proxies.';
            note.className = 'note';
        } else if (mode === 'proxyPreferred') {
            note.textContent = 'Lightweight archive. Full-resolution media is NOT copied for ' +
                               'anything that has a proxy — it stays referenced at its original ' +
                               'location and will show offline elsewhere until that storage is back.';
            note.className = 'note warn';
        } else {
            note.textContent = 'Lightweight archive. Full-resolution media is NEVER copied, and ' +
                               'any item without a proxy is skipped entirely — those clips will ' +
                               'not be in the archive at all.';
            note.className = 'note warn';
        }
    }

    function selectedProcessMode() {
        var r = document.querySelector('input[name="process"]:checked');
        return r ? r.value : 'copy';
    }

    function selectedPreset() {
        var sel = el('presetSelect');
        if (!sel || sel.selectedIndex < 0) { return null; }
        return state.presets[parseInt(sel.options[sel.selectedIndex].value, 10)] || null;
    }

    /*
     * Preset discovery is a few hundred file reads, so it happens once, lazily,
     * the first time Transcode is chosen - not on every panel load.
     */
    function loadPresets() {
        if (state.presets.length) { return; }
        try { state.presets = global.transcode.findPresets(); }
        catch (e) { state.presets = []; }
        renderPresets();
    }

    function renderPresets() {
        var sel = el('presetSelect');
        var filter = el('presetFilter').value.toLowerCase().trim();
        var shown = 0;
        sel.innerHTML = state.presets.map(function (p, i) {
            var label = p.name + (p.format ? '  —  ' + p.format : '') +
                        (p.source === 'user' ? '  (yours)' : '');
            if (filter && label.toLowerCase().indexOf(filter) === -1) { return ''; }
            shown++;
            return '<option value="' + i + '">' + esc(label) + '</option>';
        }).join('');
        if (sel.options.length) { sel.selectedIndex = 0; }
        updatePresetNote(shown);
    }

    function updatePresetNote(shown) {
        var note = el('presetNote');
        if (!state.presets.length) {
            note.textContent = 'No Media Encoder presets found — is Adobe Media Encoder installed?';
            note.className = 'note warn';
            return;
        }
        var p = selectedPreset();

        if (p && global.transcode.presetIsKnownBroken(p)) {
            note.textContent = 'HEVC / H.265 does NOT work through scripting on this build. ' +
                               'Media Encoder accepts the job and then silently produces ' +
                               'nothing — verified twice with different presets. Pick another ' +
                               'format, or export HEVC by hand in Media Encoder.';
            note.className = 'note bad';
            return;
        }

        var bits = [shown + ' of ' + state.presets.length + ' presets'];
        if (p) {
            // The spike proved AME overrides the extension, so promise nothing.
            bits.push('Media Encoder decides the container and file extension — ' +
                      'the panel relinks to whatever it actually writes.');
        }
        note.textContent = bits.join('. ');
        note.className = 'note';
    }

    function updateProcessUi() {
        var mode = selectedProcessMode();
        el('transcodeWrap').hidden = (mode !== 'transcode');
        // Handles apply to any mode that re-writes the media. Plain copying
        // cannot trim, so the option would be a lie there.
        el('handlesWrap').hidden = (mode !== 'transcode' && mode !== 'trim');
        if (mode === 'transcode') { loadPresets(); }
        updateHandlesNote();
    }

    function updateHandlesNote() {
        var note = el('handlesNote');
        if (!note) { return; }
        var on = el('useHandles').checked;
        el('handleSeconds').disabled = !on;
        if (!on) {
            note.textContent = 'Whole clips are processed, however little of them is used.';
            note.className = 'note';
            return;
        }
        var h = parseFloat(el('handleSeconds').value) || 0;
        var text = 'Each clip is cut to the span actually used across every timeline, ' +
                   'plus ' + h + 's either side. A clip used twice far apart keeps ' +
                   'everything between, so one file per source still relinks.';

        /*
         * Say what is missing and what to do about it. Camera RAW is copied
         * whole without its helper, which is safe but can mean an archive many
         * times larger than expected - worth knowing before the run, not after.
         */
        var missing = [];
        if (global.trimEngine && global.trimEngine.rawHealthAll) {
            var health = global.trimEngine.rawHealthAll();
            var specs = global.trimEngine.RAW_HELPERS || {};
            for (var ext in specs) {
                if (!specs.hasOwnProperty(ext)) { continue; }
                if (health[ext] && health[ext].state !== 'ready') {
                    missing.push({ ext: ext, spec: specs[ext], health: health[ext] });
                }
            }
        }
        if (missing.length) {
            var labels = missing.map(function (m) { return m.spec.label; });
            text += '  ' + labels.join(' and ') + ' cannot be trimmed here and will be ' +
                    'copied whole.';

            /*
             * Two different problems, two different fixes. Saying "the helper is
             * not installed" when it IS installed and merely cannot find its
             * libraries sends people looking in the wrong place.
             */
            missing.forEach(function (m) {
                if (m.health.state === 'needs-libs') {
                    text += '  ' + m.spec.label + ': the helper is installed but cannot ' +
                            'find ' + m.spec.libs + '.';
                    if (m.spec.libsFrom) {
                        text += '  Install ' + m.spec.libsFrom.name + ' from ' +
                                m.spec.libsFrom.url + ', then copy ' + m.spec.libs +
                                ' from ' + m.spec.libsFrom.findIn + ' into the panel\u2019s ' +
                                'own bin folder.';
                    } else {
                        text += '  Re-install the RAW helpers add-on, keeping every file ' +
                                'in the same folder as the helper.';
                    }
                }
            });

            var stillAbsent = missing.filter(function (m) { return m.health.state === 'absent'; });

            /*
             * "Not installed" is the wrong advice when the SDK is already here:
             * the installer builds the helper from it, so the fix is to run the
             * installer again, not to go and download anything.
             */
            var buildable = stillAbsent.filter(function (m) { return m.health.sdkPresent; });
            buildable.forEach(function (m) {
                text += '  ' + m.spec.label + ': ' + m.spec.libsFrom.name + ' is installed on ' +
                        'this machine, so support can be built from it \u2014 run the ' +
                        'installer again and it will do that. (An installer older than ' +
                        'September 2026 cannot; use a current copy.)';
            });

            var needDownload = stillAbsent.filter(function (m) { return !m.health.sdkPresent; });
            if (needDownload.length) {
                var withSource = needDownload.filter(function (m) { return m.spec.libsFrom; });
                withSource.forEach(function (m) {
                    text += '  ' + m.spec.label + ': install ' + m.spec.libsFrom.name +
                            ' (free) from ' + m.spec.libsFrom.url +
                            ', then run the installer again \u2014 it builds the support itself.';
                });
                var noSource = needDownload.filter(function (m) { return !m.spec.libsFrom; });
                if (noSource.length) {
                    var url = global.trimEngine && global.trimEngine.HELPER_DOWNLOAD_URL;
                    text += '  ' + noSource.map(function (m) { return m.spec.label; }).join(' and ') +
                            ': needs the optional RAW helper add-on' +
                            (url ? ' (' + url + ')' : '') + '.';
                }
            }
        }
        note.textContent = text;
        note.className = 'note' + (missing.length ? ' warn' : '');
    }

    function selectedNameMode() {
        var r = document.querySelector('input[name="nameMode"]:checked');
        return r ? r.value : 'keep';
    }

    /*
     * Two renaming modes, and they differ in whether the counter is load-bearing:
     *
     *   prefix  - the original filename still distinguishes the files, so a
     *             counter would be pure noise. No counter.
     *   replace - the original name is thrown away, so the counter is the only
     *             thing keeping files apart. Always numbered.
     *
     * The prefix field is disabled in 'keep' mode rather than silently ignored,
     * and the preview shows the ACTUAL normalised result so illegal characters
     * are visible before the run rather than after 80 GB of copying.
     */
    function updatePrefixUi() {
        var mode = selectedNameMode();
        var wrap = el('prefixWrap');
        var field = el('filenamePrefix');
        var preview = el('prefixPreview');
        var itemNameNote = el('useItemNameNote');

        var on = (mode !== 'keep');
        wrap.className = on ? 'subfield' : 'subfield disabled';
        field.disabled = !on;

        // In replace mode the original name is discarded, so naming from the
        // project panel item cannot do anything.
        el('useItemName').disabled = (mode === 'replace');
        itemNameNote.hidden = (mode !== 'replace');

        if (!on) {
            preview.textContent = 'Example: A001_C001.mov (unchanged)';
            preview.className = 'note';
            return;
        }

        var raw = field.value;
        var clean = global.planner.normalisePrefix(raw);

        if (mode === 'replace') {
            var stem = clean.replace(/[_.\-]+$/, '') || 'MEDIA';
            preview.textContent = 'Example: ' + stem + '_0001.mov';
            preview.className = 'note' + (clean ? '' : ' warn');
            if (!clean) {
                preview.textContent += raw.trim()
                    ? '  — that prefix has no usable characters'
                    : '  — set a prefix, or files are just numbered';
            }
            return;
        }

        if (!raw.trim()) {
            preview.textContent = 'Example: A001_C001.mov — type a prefix above';
            preview.className = 'note warn';
        } else if (!clean) {
            preview.textContent = 'That prefix has no usable characters and will be ignored.';
            preview.className = 'note warn';
        } else {
            preview.textContent = 'Example: ' + clean + 'A001_C001.mov';
            preview.className = 'note';
        }
    }

    function init() {
        el('pickOutput').addEventListener('click', pickOutput);
        el('outputDir').addEventListener('change', function () {
            setOutputDir(this.value.trim());
        });
        el('btnAnalyse').addEventListener('click', onAnalyse);
        el('btnProcess').addEventListener('click', onProcess);
        el('btnProbe').addEventListener('click', onProbe);
        el('btnCancel').addEventListener('click', async function () {
            state.cancelled = true;
            el('progLabel').textContent = 'Cancelling…';
            try { await api.cancelAnalysis(); } catch (e) { /* nothing in flight */ }
        });
        el('btnReload').addEventListener('click', async function () {
            try {
                await api.reloadHost();
                await loadProject();
                status('Host script reloaded.', 'good');
            } catch (e) { status(e.message, 'bad'); }
        });
        el('seqAll').addEventListener('click', function () {
            Array.prototype.forEach.call(document.querySelectorAll('.seqchk'), function (b) { b.checked = true; });
        });
        el('seqNone').addEventListener('click', function () {
            Array.prototype.forEach.call(document.querySelectorAll('.seqchk'), function (b) { b.checked = false; });
        });
        el('seqFromPanel').addEventListener('click', applyPanelSelection);
        Array.prototype.forEach.call(document.querySelectorAll('input[name="nameMode"]'),
            function (r) { r.addEventListener('change', updatePrefixUi); });
        el('filenamePrefix').addEventListener('input', updatePrefixUi);
        el('proxyMode').addEventListener('change', updateProxyUi);
        Array.prototype.forEach.call(document.querySelectorAll('input[name="process"]'),
            function (r) { r.addEventListener('change', updateProcessUi); });
        el('presetFilter').addEventListener('input', renderPresets);
        el('useHandles').addEventListener('change', updateHandlesNote);
        el('handleSeconds').addEventListener('input', updateHandlesNote);
        el('presetSelect').addEventListener('change', function () { updatePresetNote(); });
        el('removeUnused').addEventListener('change', function () {
            el('deleteUnusedWrap').className = this.checked ? 'subfield' : 'subfield disabled';
            el('deleteUnused').disabled = !this.checked;
        });
        el('keepChosen').addEventListener('change', function () {
            el('seqPickerWrap').style.opacity = this.checked ? '1' : '.4';
        });

        /*
         * Keeping the sequence picker in step with Premiere.
         *
         * ApplicationActivate only fires when Premiere itself is activated - NOT
         * when the user switches project inside it. Left at that, the picker
         * silently lists another project's sequences. Refresh on panel focus as
         * well, and give an explicit button, rather than polling: each read
         * costs ~90ms of ExtendScript.
         */
        api._cs.addEventListener('com.adobe.csxs.events.ApplicationActivate', loadProject);

        var lastRefresh = 0;
        window.addEventListener('focus', function () {
            var now = Date.now();
            if (state.busy || now - lastRefresh < 1500) { return; }
            lastRefresh = now;
            loadProject();
        });

        el('btnRefresh').addEventListener('click', function () {
            if (state.busy) { return; }
            lastRefresh = Date.now();
            loadProject();
        });

        loadProject();
        showFfmpeg();
        updatePrefixUi();
        updateProxyUi();
        updateProcessUi();
    }

    document.addEventListener('DOMContentLoaded', init);

    /*
     * Exposed so the copy engine can be driven from the CEP remote debugger
     * (see docs/BUILD-NOTES.md). Nothing in the panel calls these, and reaching
     * them requires an attached debugger - but it means the execution path can
     * be tested on throwaway files instead of only on a real 80 GB project.
     */
    global.theConsolidator = {
        copyPlan: copyPlan,
        buildPlan: buildPlan,
        readOptions: readOptions,
        setOutputDir: setOutputDir,
        state: state
    };
}(window));
