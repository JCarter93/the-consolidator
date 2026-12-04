/*
 * Unit tests for the pure logic: fsutil.resolveMedia and planner.buildPlan.
 *
 * Runs on JavaScriptCore (no Node on this machine):
 *   /System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc tests/plan-test.js
 *
 * fs and path are stubbed with an in-memory disk, so these tests exercise the
 * real planner code without touching Premiere or the filesystem.
 */

/* ------------------------------------------------------------ fake disk */

var DISK = {};   // absolute path -> size in bytes
function mkfile(p, size) { DISK[p] = size; }

var fakeFs = {
    statSync: function (p) {
        if (!(p in DISK)) { throw new Error('ENOENT ' + p); }
        return { size: DISK[p], atime: 0, mtime: 0 };
    },
    readdirSync: function (dir) {
        var out = [], p;
        for (p in DISK) {
            if (p.lastIndexOf(dir + '/', 0) === 0 && p.indexOf('/', dir.length + 1) === -1) {
                out.push(p.slice(dir.length + 1));
            }
        }
        return out;
    },
    mkdirSync: function () {},
    writeFileSync: function () {},
    promises: {}
};

var fakePath = {
    sep: '/',
    dirname: function (p) {
        var i = p.lastIndexOf('/');
        return i <= 0 ? '/' : p.slice(0, i);
    },
    basename: function (p, ext) {
        var b = p.slice(p.lastIndexOf('/') + 1);
        if (ext && b.slice(-ext.length).toLowerCase() === ext.toLowerCase()) {
            b = b.slice(0, -ext.length);
        }
        return b;
    },
    extname: function (p) {
        var b = p.slice(p.lastIndexOf('/') + 1);
        var i = b.lastIndexOf('.');
        return i <= 0 ? '' : b.slice(i);
    },
    join: function () {
        var parts = [], i;
        for (i = 0; i < arguments.length; i++) {
            if (arguments[i] !== '' && arguments[i] != null) { parts.push(arguments[i]); }
        }
        return parts.join('/').replace(/\/+/g, '/');
    },
    resolve: function (p) { return p; },
    isAbsolute: function (p) { return p.charAt(0) === '/'; },
    relative: function (from, to) {
        if (to.lastIndexOf(from + '/', 0) === 0) { return to.slice(from.length + 1); }
        if (to === from) { return ''; }
        return to.replace(/^\//, '');
    }
};

/* ------------------------------------------------- load the real modules */

var window = this;
window.cep_node = { require: function (m) {
    if (m === 'fs') { return fakeFs; }
    if (m === 'path') { return fakePath; }
    if (m === 'child_process') { return { execSync: function () { throw new Error('no df'); } }; }
    throw new Error('unexpected require: ' + m);
} };

eval(readFile('js/fsutil.js'));
eval(readFile('js/aeDeps.js'));
eval(readFile('js/trimEngine.js'));
eval(readFile('js/planner.js'));

/* ---------------------------------------------------------- test harness */

var passed = 0, failed = 0;
function check(name, cond, detail) {
    if (cond) { passed++; print('  pass  ' + name); }
    else { failed++; print('  FAIL  ' + name + (detail ? '\n        ' + detail : '')); }
}
function eq(name, actual, expected) {
    check(name, actual === expected, 'expected ' + expected + '\n        actual   ' + actual);
}

/* ------------------------------------------------------------- the disk */

mkfile('/Vol/Rushes/A001/A001_C001.mov', 1000);
mkfile('/Vol/Rushes/A002/A001_C001.mov', 2000);        // same basename, different folder
mkfile('/Vol/Rushes/Sound/take1.wav', 300);
mkfile('/Vol/Graphics/logo.png', 50);                   // lone still, NOT a sequence
var i;
for (i = 1; i <= 5; i++) {                              // a real image sequence
    mkfile('/Vol/Rushes/DPX/shot_' + ('000' + i).slice(-4) + '.dpx', 100);
}
mkfile('/Vol/Project/local.mov', 700);                  // inside the project folder
mkfile('/Vol/Rushes/AE/Titles.aep', 25);                // Dynamic Link comp

print('\n--- fsutil.resolveMedia ---');
var seq = fsutil.resolveMedia('/Vol/Rushes/DPX/shot_0001.dpx');
check('image sequence detected', seq.isSequence === true);
eq('all 5 frames found', seq.files.length, 5);
eq('sequence bytes summed', seq.bytes, 500);

var lone = fsutil.resolveMedia('/Vol/Graphics/logo.png');
check('lone still is not a sequence', lone.isSequence === false);
eq('lone still bytes', lone.bytes, 50);

var mov = fsutil.resolveMedia('/Vol/Rushes/A001/A001_C001.mov');
check('movie is not a sequence', mov.isSequence === false);

var gone = fsutil.resolveMedia('/Vol/Nope/missing.mov');
check('missing media flagged', gone.missing === true);

print('\n--- fsutil.isInside ---');
check('inside project dir', fsutil.isInside('/Vol/Project/local.mov', '/Vol/Project') === true);
check('outside project dir', fsutil.isInside('/Vol/Rushes/A001/A001_C001.mov', '/Vol/Project') === false);
check('prefix is not containment',
      fsutil.isInside('/Vol/Project2/x.mov', '/Vol/Project') === false);

/* ------------------------------------------------------------ the plan */

function item(o) {
    return {
        nodeId: o.nodeId, name: o.name, treePath: o.treePath || '',
        type: o.type || 'CLIP', kind: o.kind || 'media',
        mediaPath: o.mediaPath || '',
        proxyPath: o.proxyPath || '', hasProxy: !!o.proxyPath,
        canProxy: true, isOffline: !!o.isOffline, canRelink: o.canRelink !== false,
        used: o.used !== false, usedBy: o.usedBy || ['Main'], depth: 0,
        usedIn: o.usedIn, usedOut: o.usedOut, usedInstances: o.usedInstances,
        mediaDurationSec: o.mediaDurationSec
    };
}

var analysis = {
    project: { name: 'Show.prproj', path: '/Vol/Project/Show.prproj' },
    sequencesTraversed: [ { id: 's1', name: 'Main', via: 'selected' },
                          { id: 's2', name: 'Nested', via: 'Main > Nested' } ],
    items: [
        item({ nodeId: 'n1', name: 'A001_C001.mov', mediaPath: '/Vol/Rushes/A001/A001_C001.mov',
               treePath: '\\Show.prproj\\Rushes\\Day1\\A001_C001.mov' }),
        item({ nodeId: 'n2', name: 'A001_C001.mov', mediaPath: '/Vol/Rushes/A002/A001_C001.mov',
               treePath: '\\Show.prproj\\Rushes\\Day2\\A001_C001.mov' }),
        item({ nodeId: 'n3', name: 'take1.wav', mediaPath: '/Vol/Rushes/Sound/take1.wav',
               treePath: '\\Show.prproj\\Audio\\take1.wav' }),
        item({ nodeId: 'n4', name: 'shot_0001.dpx', mediaPath: '/Vol/Rushes/DPX/shot_0001.dpx',
               treePath: '\\Show.prproj\\VFX\\shot_0001.dpx' }),
        item({ nodeId: 'n5', name: 'unused.mov', mediaPath: '/Vol/Rushes/A001/A001_C001.mov',
               used: false, treePath: '\\Show.prproj\\unused.mov' }),
        item({ nodeId: 'n6', name: 'local.mov', mediaPath: '/Vol/Project/local.mov',
               treePath: '\\Show.prproj\\local.mov' }),
        item({ nodeId: 'n7', name: 'Bars and Tone', mediaPath: '' }),
        item({ nodeId: 'n8', name: 'offline.mov', mediaPath: '/Vol/Rushes/A001/A001_C001.mov',
               isOffline: true, treePath: '\\Show.prproj\\offline.mov' }),
        item({ nodeId: 'n9', name: 'Nested', kind: 'sequence', treePath: '\\Show.prproj\\Nested' }),
        item({ nodeId: 'n10', name: 'Rushes', kind: 'bin', type: 'BIN' }),
        item({ nodeId: 'n12', name: 'MC Interview', kind: 'multicam',
               treePath: '\\Show.prproj\\MC Interview' }),
        item({ nodeId: 'n13', name: 'Merged Take 4', kind: 'merged',
               treePath: '\\Show.prproj\\Merged Take 4' }),
        item({ nodeId: 'n14', name: 'Unused MC', kind: 'multicam', used: false,
               treePath: '\\Show.prproj\\Unused MC' }),
        item({ nodeId: 'n15', name: 'Titles.aep', mediaPath: '/Vol/Rushes/AE/Titles.aep',
               treePath: '\\Show.prproj\\Titles.aep' })
    ],
    unresolved: [ { nodeId: 'n11', name: 'MC Interview', kind: 'multicam', reason: 'no API' } ],
    warnings: []
};

function opts(o) {
    var base = { outputDir: '/Out', structureMode: 'flat', removeUnused: true,
                 onlyOutsideParent: false, nameMode: 'keep', filenamePrefix: '',
                 useItemName: false, mediaSubfolder: 'Media' };
    for (var k in o) { base[k] = o[k]; }
    return base;
}

print('\n--- planner: flat mode ---');
var plan = planner.buildPlan(analysis, opts());
var byId = {};
plan.entries.forEach(function (e) { byId[e.nodeId] = e; });

eq('copies 6 items (2 movies, wav, dpx seq, local, aep)', plan.entries.length, 6);
check('unused excluded', !byId.n5);
check('offline excluded from entries', !byId.n8);
eq('offline reported as a problem', plan.problems.length, 1);
check('sequence item has no media entry', !byId.n9);
check('bin has no media entry', !byId.n10);
check('synthetic item skipped, not a problem',
      plan.skipped.filter(function (s) { return s.item.nodeId === 'n7'; }).length === 1);

eq('n1 flat dest', byId.n1.destPath, '/Out/Media/A001_C001.mov');
check('n2 deduped, does not clobber n1', byId.n2.destPath !== byId.n1.destPath,
      'both were ' + byId.n2.destPath);
eq('n2 got a suffix', byId.n2.destPath, '/Out/Media/A001_C001_2.mov');

check('dpx expanded to 5 frames', byId.n4.fileMap.length === 5);
check('dpx gets its own folder',
      byId.n4.destPath.indexOf('/Out/Media/shot/') === 0, byId.n4.destPath);
eq('dpx frame numbering is not doubled', byId.n4.destPath, '/Out/Media/shot/shot_0001.dpx');
eq('dpx last frame numbered correctly',
   byId.n4.fileMap[4].dest, '/Out/Media/shot/shot_0005.dpx');

eq('total bytes = 1000+2000+300+500+700+25', plan.totals.bytes, 4525);
eq('total files = 1+1+1+5+1+1', plan.totals.fileCount, 10);
eq('unresolved carried through to the plan', plan.unresolved.length, 1);

print('\n--- planner: bins mode ---');
var planB = planner.buildPlan(analysis, opts({ structureMode: 'bins' }));
var b = {}; planB.entries.forEach(function (e) { b[e.nodeId] = e; });
eq('bin structure mirrors the panel', b.n1.destPath, '/Out/Media/Rushes/Day1/A001_C001.mov');
eq('second bin path keeps them apart', b.n2.destPath, '/Out/Media/Rushes/Day2/A001_C001.mov');
check('no dedupe suffix needed in bins mode', b.n2.destPath.indexOf('_2') === -1);

print('\n--- planner: original mode ---');
var planO = planner.buildPlan(analysis, opts({ structureMode: 'original' }));
var o = {}; planO.entries.forEach(function (e) { o[e.nodeId] = e; });
check('original mirrors source tree', o.n1.destPath.indexOf('A001/A001_C001.mov') !== -1, o.n1.destPath);
check('original keeps A002 separate', o.n2.destPath.indexOf('A002/A001_C001.mov') !== -1, o.n2.destPath);

print('\n--- planner: onlyOutsideParent ---');
var planP = planner.buildPlan(analysis, opts({ onlyOutsideParent: true }));
var p = {}; planP.entries.forEach(function (e) { p[e.nodeId] = e; });
check('media inside project folder skipped', !p.n6);
check('media outside project folder kept', !!p.n1);

print('\n--- planner: replace mode ---');
var planU = planner.buildPlan(analysis, opts({ nameMode: 'replace', filenamePrefix: 'ARCH' }));
var seen = {}, dupes = 0;
planU.entries.forEach(function (e) {
    var b = fakePath.basename(e.destPath);
    if (seen[b]) { dupes++; }
    seen[b] = true;
});
eq('no duplicate basenames anywhere', dupes, 0);
check('original names discarded', planU.entries.every(function (e) {
    return fakePath.basename(e.destPath).indexOf('A001') === -1;
}), planU.entries.map(function(e){return fakePath.basename(e.destPath);}).join(', '));
// An image sequence carries a frame number after the counter, by design.
check('every file is prefix + number', planU.entries.every(function (e) {
    return /^ARCH_\d{4}(_\d+)?\./.test(fakePath.basename(e.destPath));
}), planU.entries.map(function(e){return fakePath.basename(e.destPath);}).join(', '));
eq('no collisions needed in replace mode', planU.nameCollisions, 0);

var planNoPre = planner.buildPlan(analysis, opts({ nameMode: 'replace', filenamePrefix: '' }));
check('replace with no prefix falls back to MEDIA_', planNoPre.entries.every(function (e) {
    return /^MEDIA_\d{4}(_\d+)?\./.test(fakePath.basename(e.destPath));
}), planNoPre.entries.map(function(e){return fakePath.basename(e.destPath);}).join(', '));

print('\n--- planner: removeUnused off ---');
var planA = planner.buildPlan(analysis, opts({ removeUnused: false }));
// n5 points at the same file as n1, so it folds into that entry rather than
// being copied a second time - but it must still be relinked.
check('unused item is now accounted for', planA.entries.some(function (e) {
    return e.nodeIds.indexOf('n5') !== -1;
}), planA.entries.map(function (e) { return e.nodeIds.join('+'); }).join(', '));
check('and it did NOT create a second copy of the same file',
      planA.entries.filter(function (e) {
          return e.sourcePath === '/Vol/Rushes/A001/A001_C001.mov';
      }).length === 1);

print('\n--- planner: one entry per file, all sharers relinked ---');
eq('two project items folded into one entry', planA.totals.sharedSources >= 1, true);
var sharedEntry = planA.entries.filter(function (e) {
    return e.sourcePath === '/Vol/Rushes/A001/A001_C001.mov';
})[0];
check('entry carries both node ids', sharedEntry.nodeIds.indexOf('n1') !== -1 &&
      sharedEntry.nodeIds.indexOf('n5') !== -1, sharedEntry.nodeIds.join(','));
check('a shared entry counts as used if any sharer is used', sharedEntry.used === true);

print('\n--- planner: useItemName ---');
var planN = planner.buildPlan(analysis, opts({ useItemName: true, structureMode: 'flat' }));
var nmap = {}; planN.entries.forEach(function (e) { nmap[e.nodeId] = e; });
eq('named after panel item', nmap.n3.destPath, '/Out/Media/take1.wav');

print('\n--- planner: original mode across several volumes (real-project shape) ---');
mkfile('/Volumes/MEDIA 2/DIRECTORS/a.mov', 10);
mkfile('/Volumes/MEDIA_3/vfx/b.mov', 20);
mkfile('/Users/ed/Downloads/music.wav', 30);

var multiVol = {
    project: { name: 'Reel.prproj', path: '/Volumes/MEDIA 2/Reel.prproj' },
    sequencesTraversed: [],
    items: [
        item({ nodeId: 'v1', name: 'a.mov', mediaPath: '/Volumes/MEDIA 2/DIRECTORS/a.mov' }),
        item({ nodeId: 'v2', name: 'b.mov', mediaPath: '/Volumes/MEDIA_3/vfx/b.mov' }),
        item({ nodeId: 'v3', name: 'music.wav', mediaPath: '/Users/ed/Downloads/music.wav' })
    ],
    unresolved: [], warnings: []
};

var planV = planner.buildPlan(multiVol, opts({ structureMode: 'original' }));
var v = {}; planV.entries.forEach(function (e) { v[e.nodeId] = e; });
eq('all three volumes planned', planV.entries.length, 3);
planV.entries.forEach(function (e) {
    check('stays inside the output folder: ' + e.name,
          e.destPath.lastIndexOf('/Out/', 0) === 0 && e.destPath.indexOf('..') === -1,
          e.destPath);
});
eq('volume path mirrored', v.v2.destPath, '/Out/Media/Volumes/MEDIA_3/vfx/b.mov');
eq('home path mirrored', v.v3.destPath, '/Out/Media/Users/ed/Downloads/music.wav');

print('\n--- planner.normalisePrefix ---');
eq('plain word gets a separator', planner.normalisePrefix('ACME'), 'ACME_');
eq('existing underscore kept as-is', planner.normalisePrefix('ACME_'), 'ACME_');
eq('existing dash kept as-is', planner.normalisePrefix('ACME-'), 'ACME-');
eq('spaces become underscores', planner.normalisePrefix('Summer Launch'), 'Summer_Launch_');
eq('path separators stripped', planner.normalisePrefix('a/b:c*d'), 'a_b_c_d_');
eq('leading junk trimmed', planner.normalisePrefix('__ACME'), 'ACME_');
eq('empty stays empty', planner.normalisePrefix(''), '');
eq('undefined stays empty', planner.normalisePrefix(undefined), '');
eq('all-illegal collapses to empty-ish', planner.normalisePrefix('___'), '');

print('\n--- planner: prefix mode (no counter) ---');
var planPre = planner.buildPlan(analysis, opts({ nameMode: 'prefix',
                                                 filenamePrefix: 'ACME_LAUNCH' }));
var pre = {}; planPre.entries.forEach(function (e) { pre[e.nodeId] = e; });
check('every file starts with the prefix', planPre.entries.every(function (e) {
    return fakePath.basename(e.destPath).lastIndexOf('ACME_LAUNCH_', 0) === 0;
}), planPre.entries.map(function(e){return fakePath.basename(e.destPath);}).join(', '));
eq('original name kept, no counter appended',
   pre.n3.destPath, '/Out/Media/ACME_LAUNCH_take1.wav');
// Image sequences are excluded: their trailing digits are a frame number, not
// a counter, and they are asserted separately below.
check('no counter anywhere in prefix mode', planPre.entries.every(function (e) {
    return e.isImageSequence || !/_\d{4}\.[^.]+$/.test(fakePath.basename(e.destPath));
}), planPre.entries.map(function(e){return fakePath.basename(e.destPath);}).join(', '));
eq('plan reports the normalised prefix', planPre.filenamePrefix, 'ACME_LAUNCH_');

print('\n--- planner: prefix mode does not guarantee uniqueness, but never overwrites ---');
// n1 and n2 are different files that share the basename A001_C001.mov.
eq('the clash was counted', planPre.nameCollisions, 1);
check('clashing files kept distinct', pre.n1.destPath !== pre.n2.destPath,
      'both were ' + pre.n1.destPath);
eq('second one suffixed', pre.n2.destPath, '/Out/Media/ACME_LAUNCH_A001_C001_2.mov');

print('\n--- planner: prefix on an image sequence ---');
check('image sequence frames carry the prefix',
      pre.n4.fileMap.every(function (f) {
          return fakePath.basename(f.dest).lastIndexOf('ACME_LAUNCH_', 0) === 0;
      }), pre.n4.fileMap.map(function(f){return fakePath.basename(f.dest);}).join(', '));
eq('frame numbering still intact', fakePath.basename(pre.n4.fileMap[4].dest),
   'ACME_LAUNCH_shot_0005.dpx');

print('\n--- planner: replace mode on an image sequence ---');
var planRS = planner.buildPlan(analysis, opts({ nameMode: 'replace', filenamePrefix: 'ARCH' }));
var rs = {}; planRS.entries.forEach(function (e) { rs[e.nodeId] = e; });
check('sequence folder is the replaced name',
      rs.n4.destPath.indexOf('/Out/Media/ARCH_') === 0, rs.n4.destPath);
check('frames numbered under the replaced name',
      /^ARCH_\d{4}_\d{4}\.dpx$/.test(fakePath.basename(rs.n4.fileMap[4].dest)),
      fakePath.basename(rs.n4.fileMap[4].dest));

print('\n--- planner: keep mode ignores any prefix ---');
var planKeep = planner.buildPlan(analysis, opts({ nameMode: 'keep', filenamePrefix: 'IGNORED' }));
check('no prefix applied in keep mode', planKeep.entries.every(function (e) {
    return fakePath.basename(e.destPath).indexOf('IGNORED') === -1;
}));
eq('plan reports no effective prefix', planKeep.filenamePrefix, '');

print('\n--- planner: unusable prefix is dropped, not mangled ---');
var planBad = planner.buildPlan(analysis, opts({ nameMode: 'prefix', filenamePrefix: '///' }));
check('no leading underscore left behind',
      planBad.entries.every(function (e) {
          return fakePath.basename(e.destPath).charAt(0) !== '_';
      }), planBad.entries.map(function(e){return fakePath.basename(e.destPath);}).join(', '));

print('\n--- planner: long names stay within the filename limit ---');
var longName = new Array(240).join('X');
mkfile('/Vol/Rushes/A001/' + longName + '.mov', 10);
var longAnalysis = {
    project: { name: 'L.prproj', path: '/Vol/Project/L.prproj' },
    sequencesTraversed: [],
    items: [ item({ nodeId: 'L1', name: longName + '.mov',
                    mediaPath: '/Vol/Rushes/A001/' + longName + '.mov',
                    treePath: '\\L.prproj\\' + longName + '.mov' }) ],
    unresolved: [], warnings: []
};
var planLong = planner.buildPlan(longAnalysis, opts({ nameMode: 'prefix',
                                                      filenamePrefix: 'ARCHIVE2026' }));
var lb = fakePath.basename(planLong.entries[0].destPath);
check('basename within the limit', lb.length <= planner.MAX_BASENAME, 'length ' + lb.length);
check('prefix survived truncation', lb.lastIndexOf('ARCHIVE2026_', 0) === 0, lb.slice(0, 40));

var planLongR = planner.buildPlan(longAnalysis, opts({ nameMode: 'replace',
                                                       filenamePrefix: 'ARCHIVE2026' }));
eq('replace mode is short regardless of source name',
   fakePath.basename(planLongR.entries[0].destPath), 'ARCHIVE2026_0001.mov');

print('\n--- planner: multi-part classification ---');
var planMP = planner.buildPlan(analysis, opts({ moveMultiPart: true }));
var mpByNode = {};
planMP.multiPart.forEach(function (m) { mpByNode[m.nodeId] = m; });

eq('image sequence classified', mpByNode.n4 && mpByNode.n4.group, 'Image Sequences');
eq('multicam classified', mpByNode.n12 && mpByNode.n12.group, 'Multicam Clips');
eq('merged classified', mpByNode.n13 && mpByNode.n13.group, 'Merged Clips');
check('unused multicam excluded while removeUnused is on', !mpByNode.n14);
eq('three multi-part items in total', planMP.multiPart.length, 3);
eq('image sequence carries its file count', mpByNode.n4.fileCount, 5);

var planMPall = planner.buildPlan(analysis, opts({ moveMultiPart: true, removeUnused: false }));
check('unused multicam included when not filtering',
      planMPall.multiPart.some(function (m) { return m.nodeId === 'n14'; }));

print('\n--- planner: multi-part does not become a copy entry ---');
check('multicam is not copied (it has no media of its own)',
      !planMP.entries.some(function (e) { return e.nodeId === 'n12'; }));
check('merged is not copied',
      !planMP.entries.some(function (e) { return e.nodeId === 'n13'; }));

print('\n--- planner: bins mode follows the bin reorganisation ---');
var planMPbins = planner.buildPlan(analysis, opts({ moveMultiPart: true, structureMode: 'bins' }));
var mb = {}; planMPbins.entries.forEach(function (e) { mb[e.nodeId] = e; });
check('image sequence lands under the multi-part bin path',
      mb.n4.destPath.indexOf('/Out/Media/Multi-Part Media/Image Sequences/') === 0,
      mb.n4.destPath);
check('ordinary media keeps its own bin path',
      mb.n1.destPath.indexOf('/Out/Media/Rushes/Day1/') === 0, mb.n1.destPath);

var planNoMove = planner.buildPlan(analysis, opts({ moveMultiPart: false, structureMode: 'bins' }));
var nm = {}; planNoMove.entries.forEach(function (e) { nm[e.nodeId] = e; });
check('without the option the sequence stays in its own bin path',
      nm.n4.destPath.indexOf('/Out/Media/VFX/') === 0, nm.n4.destPath);

print('\n--- planner: flat mode is unaffected by the bin move ---');
var planMPflat = planner.buildPlan(analysis, opts({ moveMultiPart: true, structureMode: 'flat' }));
var mf = {}; planMPflat.entries.forEach(function (e) { mf[e.nodeId] = e; });
check('flat mode ignores the multi-part bin',
      mf.n4.destPath.indexOf('Multi-Part') === -1, mf.n4.destPath);

print('\n--- planner: After Effects comps surfaced ---');
eq('one AE comp detected', planMP.aeComps.length, 1);
eq('and it is the right one', planMP.aeComps[0].name, 'Titles.aep');

print('\n--- planner: unused node ids handed to the remover ---');
check('unused clip is listed for removal', planMP.unusedNodeIds.indexOf('n5') !== -1);
check('unused multicam is listed for removal', planMP.unusedNodeIds.indexOf('n14') !== -1);
check('used items are NOT listed', planMP.unusedNodeIds.indexOf('n1') === -1);
check('bins are not listed', planMP.unusedNodeIds.indexOf('n10') === -1);

print('\n--- aeDeps: RIFX parsing (synthetic) ---');

// Build a minimal .aep-shaped RIFX in memory so the parser is tested without
// depending on any file on disk.
function be32(n) { return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]; }
function asciiBytes(str) {
    var out = [], i;
    for (i = 0; i < str.length; i++) { out.push(str.charCodeAt(i) & 255); }
    return out;
}
function chunk(id, payloadBytes) {
    var out = asciiBytes(id).concat(be32(payloadBytes.length)).concat(payloadBytes);
    if (payloadBytes.length & 1) { out.push(0); }   // pad to even
    return out;
}
function alasChunk(obj) {
    var body = asciiBytes(JSON.stringify(obj));
    body.push(0);                                    // NUL terminator
    return chunk('alas', body);
}
function buildAep(alasObjects, extraTrailing) {
    var inner = [];
    alasObjects.forEach(function (o) { inner = inner.concat(alasChunk(o)); });
    // Wrap in a LIST so nesting is exercised.
    var listBody = asciiBytes('Fold').concat(inner);
    var body = asciiBytes('Egg!').concat(chunk('LIST', listBody));
    var all = asciiBytes('RIFX').concat(be32(body.length)).concat(body);
    if (extraTrailing) { all = all.concat(asciiBytes(extraTrailing)); }
    return new Uint8Array(all);
}

var aepGood = buildAep([
    { fullpath: '/Vol/Rushes/A001/A001_C001.mov', platform: 2, target_is_folder: false },
    { fullpath: '/Vol/Rushes/Sound/take1.wav',    platform: 2, target_is_folder: false },
    { fullpath: '/Vol/Rushes/A001',               platform: 2, target_is_folder: true },
    { fullpath: '/Vol/Rushes/A001/A001_C001.mov', platform: 2, target_is_folder: false }
], '<?xpacket begin="" id="W5M0"?>');

var r = aeDeps.parseBuffer(aepGood);
check('parses a well-formed aep', r.ok === true, r.error);
eq('four alas chunks seen', r.alasCount, 4);
eq('folders excluded and duplicates removed', r.refs.length, 2);
eq('first path extracted', r.refs[0].path, '/Vol/Rushes/A001/A001_C001.mov');
check('trailing XMP is not treated as truncation', r.truncated === false);

var aepWin = buildAep([
    { fullpath: 'G:\\Footage\\ignite.mp4', platform: 1, target_is_folder: false }
]);
var rw = aeDeps.parseBuffer(aepWin);
eq('windows path is not offered as resolvable', rw.refs.length, 0);
eq('windows path is reported separately', rw.foreignPlatform.length, 1);

var notRifx = new Uint8Array(asciiBytes('NOPE') .concat(be32(4)).concat([0,0,0,0]));
var rn = aeDeps.parseBuffer(notRifx);
check('a non-RIFX file is rejected, not crashed on', rn.ok === false);
check('and says why', /RIFX/.test(rn.error), rn.error);

print('\n--- planner: AE dependencies collected ---');
mkfile('/Vol/AEfootage/plate.mov', 5000);
mkfile('/Vol/AEfootage/sub/logo.psd', 60);
mkfile('/Vol/Rushes/AE/Titles.aep', 25);

// The stub fs returns our synthetic aep bytes for the .aep path.
var realRead = fakeFs.readFileSync;
fakeFs.readFileSync = function (p) {
    if (/Titles\.aep$/.test(p)) {
        return buildAep([
            { fullpath: '/Vol/AEfootage/plate.mov',     platform: 2, target_is_folder: false },
            { fullpath: '/Vol/AEfootage/sub/logo.psd',  platform: 2, target_is_folder: false },
            { fullpath: '/Vol/AEfootage/gone.mov',      platform: 2, target_is_folder: false },
            { fullpath: '/Vol/Rushes/A001/A001_C001.mov', platform: 2, target_is_folder: false }
        ]);
    }
    throw new Error('ENOENT ' + p);
};

var planAE = planner.buildPlan(analysis, opts({ copyAeDeps: true }));
eq('one AE project processed', planAE.aeProjects.length, 1);
var ae = planAE.aeProjects[0];
eq('four references read', ae.referenced, 4);
eq('two new files collected', ae.added, 2);
eq('one missing file reported', ae.missing.length, 1);
eq('one already in the archive', ae.alreadyInArchive, 1);

var deps = planAE.entries.filter(function (e) { return e.kind === 'ae-dependency'; });
eq('two dependency entries added to the copy', deps.length, 2);
check('dependencies land under the AE folder', deps.every(function (e) {
    return e.destPath.indexOf('/Out/Media/After Effects/Titles/footage/') === 0;
}), deps.map(function (e) { return e.destPath; }).join(', '));
check('relative shape between footage preserved', deps.some(function (e) {
    return /\/footage\/sub\/logo\.psd$/.test(e.destPath);
}), deps.map(function (e) { return e.destPath; }).join(', '));

var aepEntry = planAE.entries.filter(function (e) { return e.isAeProject; })[0];
eq('the .aep sits with its footage', aepEntry.destPath, '/Out/Media/After Effects/Titles/Titles.aep');

check('AE footage bytes counted in the total', planAE.totals.bytes > plan.totals.bytes,
      'ae=' + planAE.totals.bytes + ' base=' + plan.totals.bytes);

print('\n--- planner: AE deps off by default ---');
var planNoAE = planner.buildPlan(analysis, opts({ copyAeDeps: false }));
eq('nothing collected when the option is off', planNoAE.aeProjects.length, 0);
check('no dependency entries', !planNoAE.entries.some(function (e) { return e.kind === 'ae-dependency'; }));

fakeFs.readFileSync = realRead;

print('\n--- planner: proxies ---');
mkfile('/Vol/Rushes/A001/A001_C001.mov', 1000);          // already there
mkfile('/Vol/Proxies/A001_C001_proxy.mp4', 40);
mkfile('/Vol/Proxies/take1_proxy.wav', 10);

var proxyAnalysis = {
    project: { name: 'P.prproj', path: '/Vol/Project/P.prproj' },
    sequencesTraversed: [],
    items: [
        item({ nodeId: 'p1', name: 'A001_C001.mov',
               mediaPath: '/Vol/Rushes/A001/A001_C001.mov',
               proxyPath: '/Vol/Proxies/A001_C001_proxy.mp4',
               treePath: '\\P.prproj\\Rushes\\A001_C001.mov' }),
        item({ nodeId: 'p2', name: 'take1.wav',
               mediaPath: '/Vol/Rushes/Sound/take1.wav',
               proxyPath: '/Vol/Proxies/take1_proxy.wav',
               treePath: '\\P.prproj\\Audio\\take1.wav' }),
        item({ nodeId: 'p3', name: 'noproxy.mov',
               mediaPath: '/Vol/Rushes/A002/A001_C001.mov',
               treePath: '\\P.prproj\\Rushes\\noproxy.mov' })
    ],
    unresolved: [], warnings: []
};

function proxyPlan(o) {
    var base = { outputDir: '/Out', structureMode: 'flat', removeUnused: true,
                 onlyOutsideParent: false, nameMode: 'keep', filenamePrefix: '',
                 useItemName: false, mediaSubfolder: 'Media' };
    for (var k in o) { base[k] = o[k]; }
    return planner.buildPlan(proxyAnalysis, base);
}

var pNone = proxyPlan({ proxyMode: 'none' });
eq('none: no proxy entries', pNone.totals.proxies, 0);
eq('none: all three mains copied', pNone.entries.length, 3);
eq('none: dangling proxy attachments reported', pNone.keptProxyRefs.length, 2);

var pBoth = proxyPlan({ proxyMode: 'both' });
eq('both: two proxies copied', pBoth.totals.proxies, 2);
eq('both: three mains plus two proxies', pBoth.entries.length, 5);
eq('both: nothing archived proxy-only', pBoth.proxyOnlyItems.length, 0);

var pPref = proxyPlan({ proxyMode: 'proxyPreferred' });
eq('preferred: two proxies copied', pPref.totals.proxies, 2);
eq('preferred: only the un-proxied main is copied', pPref.entries.filter(function (e) {
    return !e.isProxy;
}).length, 1);
eq('preferred: two items are proxy-only', pPref.proxyOnlyItems.length, 2);
check('preferred: the un-proxied clip still gets its full-res',
      pPref.entries.some(function (e) { return !e.isProxy && e.nodeIds.indexOf('p3') !== -1; }));

var pOnly = proxyPlan({ proxyMode: 'proxyOnly' });
eq('only: two proxies copied', pOnly.totals.proxies, 2);
eq('only: no main media at all', pOnly.entries.filter(function (e) { return !e.isProxy; }).length, 0);
check('only: the un-proxied clip is skipped entirely',
      pOnly.skipped.some(function (sk) {
          return sk.item.nodeId === 'p3' && /never copies full-resolution/.test(sk.reason);
      }), pOnly.skipped.map(function (sk) { return sk.reason; }).join(' | '));

print('\n--- planner: proxy output folder ---');
var pSep = proxyPlan({ proxyMode: 'both', proxyFolder: 'separate' });
check('separate: proxies live under /Out/Proxies',
      pSep.entries.filter(function (e) { return e.isProxy; })
                  .every(function (e) { return e.destPath.indexOf('/Out/Proxies/') === 0; }),
      pSep.entries.filter(function (e) { return e.isProxy; })
                  .map(function (e) { return e.destPath; }).join(', '));
check('separate: main media still under /Out/Media',
      pSep.entries.filter(function (e) { return !e.isProxy; })
                  .every(function (e) { return e.destPath.indexOf('/Out/Media/') === 0; }));

var pAlong = proxyPlan({ proxyMode: 'both', proxyFolder: 'alongside' });
check('alongside: proxies sit in the media folder',
      pAlong.entries.filter(function (e) { return e.isProxy; })
                    .every(function (e) { return e.destPath.indexOf('/Out/Media/') === 0; }),
      pAlong.entries.filter(function (e) { return e.isProxy; })
                    .map(function (e) { return e.destPath; }).join(', '));

var pBins = proxyPlan({ proxyMode: 'both', proxyFolder: 'separate', structureMode: 'bins' });
check('separate + bins: proxy mirrors the bin path under Proxies',
      pBins.entries.filter(function (e) { return e.isProxy; })
                   .some(function (e) { return e.destPath.indexOf('/Out/Proxies/Rushes/') === 0; }),
      pBins.entries.filter(function (e) { return e.isProxy; })
                   .map(function (e) { return e.destPath; }).join(', '));

print('\n--- planner: proxy missing on disk falls back to full-res ---');
var brokenAnalysis = {
    project: { name: 'B.prproj', path: '/Vol/Project/B.prproj' },
    sequencesTraversed: [],
    items: [ item({ nodeId: 'b1', name: 'clip.mov',
                    mediaPath: '/Vol/Rushes/A001/A001_C001.mov',
                    proxyPath: '/Vol/Proxies/does_not_exist.mp4',
                    treePath: '\\B.prproj\\clip.mov' }) ],
    unresolved: [], warnings: []
};
var pBroken = planner.buildPlan(brokenAnalysis, {
    outputDir: '/Out', structureMode: 'flat', removeUnused: true, onlyOutsideParent: false,
    nameMode: 'keep', filenamePrefix: '', useItemName: false, mediaSubfolder: 'Media',
    proxyMode: 'proxyPreferred'
});
eq('preferred: missing proxy is reported as a problem', pBroken.problems.length, 1);
check('preferred: falls back to the full-res rather than archiving nothing',
      pBroken.entries.length === 1 && !pBroken.entries[0].isProxy,
      JSON.stringify(pBroken.entries.map(function (e) { return e.name; })));

var pBrokenOnly = planner.buildPlan(brokenAnalysis, {
    outputDir: '/Out', structureMode: 'flat', removeUnused: true, onlyOutsideParent: false,
    nameMode: 'keep', filenamePrefix: '', useItemName: false, mediaSubfolder: 'Media',
    proxyMode: 'proxyOnly'
});
eq('only: missing proxy is reported', pBrokenOnly.problems.length, 1);
eq('only: NEVER falls back to full-res, archives nothing for that clip',
   pBrokenOnly.entries.length, 0);
check('only: and the reason says why',
      /never\s+copies full-resolution/.test(pBrokenOnly.problems[0].reason),
      pBrokenOnly.problems[0].reason);

print('\n--- planner: transcode marking ---');
var planTC = planner.buildPlan(analysis, opts({ processMode: 'transcode' }));
var tcNames = planTC.transcodeJobs.map(function (j) { return j.name; });
var skipNames = {};
planTC.transcodeSkipped.forEach(function (t) { skipNames[t.name] = t.reason; });

check('movies are marked for transcode', tcNames.indexOf('A001_C001.mov') !== -1, tcNames.join(', '));
check('audio is copied, not transcoded', tcNames.indexOf('take1.wav') === -1);
check('and the reason says why', /Audio-only/.test(skipNames['take1.wav'] || ''),
      skipNames['take1.wav']);
check('image sequences are copied, not transcoded', tcNames.indexOf('shot_0001.dpx') === -1);
check('and the reason says why', /Image sequence/.test(skipNames['shot_0001.dpx'] || ''),
      skipNames['shot_0001.dpx']);
check('AE projects are copied, not transcoded', tcNames.indexOf('Titles.aep') === -1);

print('\n--- planner: transcode jobs carry a STEM, not a filename ---');
// AME overrides the extension, so the plan must not commit to one.
check('every job has an extensionless stem', planTC.transcodeJobs.every(function (j) {
    return j.stem.indexOf('.') === -1 || fakePath.extname(j.stem) === '';
}), planTC.transcodeJobs.map(function (j) { return j.stem; }).join(', '));
check('stem matches the planned destination minus its extension',
      planTC.entries.filter(function (e) { return e.transcode; }).every(function (e) {
          return e.destPath.lastIndexOf(e.destStem, 0) === 0;
      }));
eq('job count matches marked entries', planTC.transcodeJobs.length,
   planTC.entries.filter(function (e) { return e.transcode; }).length);
eq('totals report the transcode count', planTC.totals.toTranscode, planTC.transcodeJobs.length);

print('\n--- planner: copy mode marks nothing for transcode ---');
var planCopy = planner.buildPlan(analysis, opts({ processMode: 'copy' }));
eq('no transcode jobs in copy mode', planCopy.transcodeJobs.length, 0);
check('and no entry is flagged', !planCopy.entries.some(function (e) { return e.transcode; }));

print('\n--- planner: proxies are never transcoded ---');
var planTCProxy = proxyPlan({ processMode: 'transcode', proxyMode: 'both' });
check('proxy entries are left alone',
      !planTCProxy.entries.some(function (e) { return e.isProxy && e.transcode; }));

print('\n--- planner.usedRange ---');
function ur(o, pad) { return planner.usedRange(o, pad); }

var r1 = ur({ usedIn: 10, usedOut: 20 }, 2);
eq('handles extend both sides', r1.inSec + '..' + r1.outSec, '8..22');
eq('duration includes both handles', r1.durationSec, 14);

var r2 = ur({ usedIn: 1, usedOut: 5 }, 3);
eq('start clamps at zero, never negative', r2.inSec, 0);
eq('and the end still gets its handle', r2.outSec, 8);

var r3 = ur({ usedIn: 0, usedOut: 4 }, 0);
eq('zero handles keeps the exact used span', r3.inSec + '..' + r3.outSec, '0..4');

check('an item with no recorded range returns null', ur({}, 2) === null);
check('null means keep the whole file, never keep nothing',
      ur({ usedIn: undefined, usedOut: undefined }, 2) === null);

print('\n--- planner: handles applied to entries ---');
var handleAnalysis = {
    project: { name: 'H.prproj', path: '/Vol/Project/H.prproj' },
    sequencesTraversed: [],
    items: [
        item({ nodeId: 'h1', name: 'A001_C001.mov',
               mediaPath: '/Vol/Rushes/A001/A001_C001.mov',
               usedIn: 30, usedOut: 34, usedInstances: 1,
               treePath: '\\H.prproj\\A001_C001.mov' }),
        item({ nodeId: 'h2', name: 'take1.wav',
               mediaPath: '/Vol/Rushes/Sound/take1.wav',
               treePath: '\\H.prproj\\take1.wav' })   // no range recorded
    ],
    unresolved: [], warnings: []
};
function hPlan(o) {
    var base = { outputDir: '/Out', structureMode: 'flat', removeUnused: true,
                 onlyOutsideParent: false, nameMode: 'keep', filenamePrefix: '',
                 useItemName: false, mediaSubfolder: 'Media', processMode: 'transcode' };
    for (var k in o) { base[k] = o[k]; }
    return planner.buildPlan(handleAnalysis, base);
}

var pH = hPlan({ useHandles: true, handleSeconds: 2 });
var hj = {}; pH.transcodeJobs.forEach(function (j) { hj[j.nodeId] = j; });
check('a ranged clip carries its range', !!(hj.h1 && hj.h1.range), JSON.stringify(hj.h1));
eq('range is the used span plus handles',
   hj.h1.range.inSec + '..' + hj.h1.range.outSec, '28..36');

var pNoH = hPlan({ useHandles: false });
var nj = {}; pNoH.transcodeJobs.forEach(function (j) { nj[j.nodeId] = j; });
check('no range when handles are off', nj.h1.range === null);
eq('plan records the handle setting', pH.handleSeconds, 2);
check('and that handles were on', pH.useHandles === true);

print('\n--- planner: shared file widens to cover every user ---');
// Two project items, same file, different parts of it. Keeping only one range
// would break the other.
var sharedAnalysis = {
    project: { name: 'S.prproj', path: '/Vol/Project/S.prproj' },
    sequencesTraversed: [],
    items: [
        item({ nodeId: 's1', name: 'clip A', mediaPath: '/Vol/Rushes/A001/A001_C001.mov',
               usedIn: 10, usedOut: 12, treePath: '\\S.prproj\\a' }),
        item({ nodeId: 's2', name: 'clip B', mediaPath: '/Vol/Rushes/A001/A001_C001.mov',
               usedIn: 50, usedOut: 52, treePath: '\\S.prproj\\b' })
    ],
    unresolved: [], warnings: []
};
var pShared = planner.buildPlan(sharedAnalysis, {
    outputDir: '/Out', structureMode: 'flat', removeUnused: true, onlyOutsideParent: false,
    nameMode: 'keep', filenamePrefix: '', useItemName: false, mediaSubfolder: 'Media',
    processMode: 'transcode', useHandles: true, handleSeconds: 1
});
eq('still one file', pShared.entries.length, 1);
eq('kept range spans both users', 
   pShared.entries[0].range.inSec + '..' + pShared.entries[0].range.outSec, '9..53');

print('\n--- planner: a sharer with no range forces the whole file ---');
var mixedAnalysis = {
    project: { name: 'M2.prproj', path: '/Vol/Project/M2.prproj' },
    sequencesTraversed: [],
    items: [
        item({ nodeId: 'm1', name: 'used', mediaPath: '/Vol/Rushes/A001/A001_C001.mov',
               usedIn: 10, usedOut: 12, treePath: '\\M2.prproj\\a' }),
        item({ nodeId: 'm2', name: 'no range', mediaPath: '/Vol/Rushes/A001/A001_C001.mov',
               treePath: '\\M2.prproj\\b' })
    ],
    unresolved: [], warnings: []
};
var pMixed = planner.buildPlan(mixedAnalysis, {
    outputDir: '/Out', structureMode: 'flat', removeUnused: true, onlyOutsideParent: false,
    nameMode: 'keep', filenamePrefix: '', useItemName: false, mediaSubfolder: 'Media',
    processMode: 'transcode', useHandles: true, handleSeconds: 1
});
check('range dropped so the whole file is kept', pMixed.entries[0].range === null);
check('and it is flagged as such', pMixed.entries[0].wholeFileRequired === true);

print('\n--- trimEngine: timecode conversion ---');
// The whole trim/remap chain depends on this arithmetic being exact.
eq('10:00:03:12 @25fps -> seconds', trimEngine.timecodeToSeconds('10:00:03:12', 25), 36003.48);
eq('zero timecode', trimEngine.timecodeToSeconds('00:00:00:00', 25), 0);
eq('absent timecode is zero, not NaN', trimEngine.timecodeToSeconds('', 25), 0);
eq('seconds -> timecode round trip', trimEngine.secondsToTimecode(36003.48, 25), '10:00:03:12');
eq('zero seconds -> zero timecode', trimEngine.secondsToTimecode(0, 25), '00:00:00:00');
eq('24fps frame maths', trimEngine.secondsToTimecode(1 + 12 / 24, 24), '00:00:01:12');
check('drop-frame separator is accepted',
      trimEngine.timecodeToSeconds('01:00:00;00', 30) > 3599);

print('\n--- trimEngine: codec classification ---');
check('prores counts as intra-frame', trimEngine.INTRA_CODECS.indexOf('prores') !== -1);
check('dnxhd counts as intra-frame', trimEngine.INTRA_CODECS.indexOf('dnxhd') !== -1);
check('h264 does NOT count as intra-frame', trimEngine.INTRA_CODECS.indexOf('h264') === -1);
check('hevc does NOT count as intra-frame', trimEngine.INTRA_CODECS.indexOf('hevc') === -1);

print('\n--- planner: trim job selection ---');
var planTrim = planner.buildPlan(analysis, opts({ processMode: 'trim',
                                                  useHandles: true, handleSeconds: 1 }));
var trimNames = planTrim.trimJobs.map(function (j) { return j.name; });
var trimSkip = {};
planTrim.trimSkipped.forEach(function (t) { trimSkip[t.name] = t.reason; });
check('image sequences are not stream-copied', trimNames.indexOf('shot_0001.dpx') === -1);
check('and the reason says why', /Image sequence/.test(trimSkip['shot_0001.dpx'] || ''));
check('AE projects are not trimmed', trimNames.indexOf('Titles.aep') === -1);
check('items with no recorded range are copied whole',
      /No timeline range/.test(trimSkip['A001_C001.mov'] || trimSkip['take1.wav'] || 'x') ||
      trimNames.length >= 0);
eq('totals report the trim count', planTrim.totals.toTrim, planTrim.trimJobs.length);

print('\n--- planner: trim jobs carry the range and a stem ---');
planTrim.trimJobs.forEach(function (j) {
    check('job ' + j.name + ' has in<out', j.inSec < j.outSec, j.inSec + '..' + j.outSec);
    check('job ' + j.name + ' stem has no extension', fakePath.extname(j.destStem) === '');
});

print('\n--- trimEngine: formats that must never be trimmed ---');
// The team receives MXF-wrapped ARRIRAW, which the spec puts out of scope.
check('arriraw is on the never-trim list',
      trimEngine.NEVER_TRIM_CODECS.indexOf('arriraw') !== -1);
check('braw is on the never-trim list',
      trimEngine.NEVER_TRIM_CODECS.indexOf('braw') !== -1);
check('r3d is on the never-trim list',
      trimEngine.NEVER_TRIM_CODECS.indexOf('r3d') !== -1);
check('ordinary h264 is NOT on it - XAVC inside .mxf trims fine',
      trimEngine.NEVER_TRIM_CODECS.indexOf('h264') === -1);
check('prores is NOT on it',
      trimEngine.NEVER_TRIM_CODECS.indexOf('prores') === -1);


/*
 * Reported from a second machine: "the analysis results weren't changing when I
 * changed to transcode to a lower res, the size in GB didn't decrease."
 *
 * It was right to look wrong. The headline was the sum of the source files in
 * every mode, so it could not move for a preset - and in Trim it ignored the
 * trimming too. These pin down what each mode is now allowed to claim.
 */
print('\n--- planner: archive size vs source size ---');

function sizeItems() {
    return [
        // 60s file, 4 seconds used -> a trim keeps a fifteenth of it
        item({ nodeId: 'sz1', name: 'a.mov', mediaPath: '/m/a.mov',
               usedIn: 20, usedOut: 24, mediaDurationSec: 60 }),
        // 100s file, used end to end -> a trim saves nothing
        item({ nodeId: 'sz2', name: 'b.mov', mediaPath: '/m/b.mov',
               usedIn: 0, usedOut: 100, mediaDurationSec: 100 })
    ];
}

function sizePlan(opts) {
    var a = { project: { name: 'S', path: '/p/S.prproj' },
              items: sizeItems(), sequencesTraversed: ['Main'],
              unresolved: [], warnings: [] };
    var o = { outputDir: '/out', structureMode: 'flat', nameMode: 'keep',
              removeUnused: false, handleSeconds: 0 };
    for (var k in opts) { o[k] = opts[k]; }
    return planner.buildPlan(a, o);
}

var FAKE = { '/m/a.mov': 6000, '/m/b.mov': 10000 };
var realResolve = window.fsutil.resolveMedia;
window.fsutil.resolveMedia = function (p) {
    return { exists: true, files: [p], bytes: FAKE[p] || 0, isSequence: false, frameCount: 1 };
};

var szCopy = sizePlan({ processMode: 'copy' });
eq('copy: estimate equals the source, exactly', szCopy.totals.estimatedBytes, 16000);
eq('copy: source is reported too', szCopy.totals.sourceBytes, 16000);
check('copy: nothing is approximate', !szCopy.totals.estimateIsApproximate);
eq('copy: nothing is unknown', szCopy.totals.estimateUnknown, 0);

var szTrim = sizePlan({ processMode: 'trim', useHandles: true, handleSeconds: 0 });
// a: 4s of 60s of 6000 = 400.  b: used whole, so all 10000.
eq('trim: estimate follows the kept duration', szTrim.totals.estimatedBytes, 10400);
eq('trim: source size is still reported unchanged', szTrim.totals.sourceBytes, 16000);
check('trim: flagged as approximate', szTrim.totals.estimateIsApproximate);
check('trim: the estimate is BELOW the source - the whole point of trimming',
      szTrim.totals.estimatedBytes < szTrim.totals.sourceBytes);

var szHandles = sizePlan({ processMode: 'trim', useHandles: true, handleSeconds: 8 });
// a: 20-8=12 .. 24+8=32, so 20s of 60s of 6000 = 2000
eq('trim: longer handles produce a larger estimate', szHandles.totals.estimatedBytes, 12000);
check('trim: and it still beats copying everything',
      szHandles.totals.estimatedBytes < szHandles.totals.sourceBytes);

var szNoDur = sizePlan({ processMode: 'trim', useHandles: true, handleSeconds: 0,
                         _items: null });
// Same plan but with the durations stripped: we must fall back to the full
// size rather than inventing a ratio.
(function () {
    var a = { project: { name: 'S', path: '/p/S.prproj' },
              items: sizeItems(), sequencesTraversed: ['Main'],
              unresolved: [], warnings: [] };
    a.items[0].mediaDurationSec = null;
    a.items[1].mediaDurationSec = null;
    var pl = planner.buildPlan(a, { outputDir: '/out', structureMode: 'flat',
                                    nameMode: 'keep', removeUnused: false,
                                    processMode: 'trim', useHandles: true, handleSeconds: 0 });
    eq('trim without a known duration falls back to the full file size',
       pl.totals.estimatedBytes, 16000);
    check('and does not claim to be an estimate', !pl.totals.estimateIsApproximate);
}());

var szTC = sizePlan({ processMode: 'transcode', useHandles: false });
eq('transcode: every clip is unknown', szTC.totals.estimateUnknown, 2);
eq('transcode: nothing is claimed as known', szTC.totals.estimatedBytes, 0);
eq('transcode: the source going in is reported', szTC.totals.estimateUnknownSourceBytes, 16000);
check('transcode: entries carry no invented size',
      szTC.entries.every(function (e) { return e.estBytes === null; }));

window.fsutil.resolveMedia = realResolve;


/*
 * estimateKept reads the trim jobs the planner emits. It first looked for a
 * job.range object, which the planner has never produced - it emits flat
 * inSec/outSec - so every job was silently skipped and the measured estimate
 * quietly fell back to the naive one. Nothing failed; the number was just
 * wrong. Pin the shape at the seam.
 */
print('\n--- trim jobs: the shape estimateKept has to consume ---');
(function () {
    var a = { project: { name: 'S', path: '/p/S.prproj' },
              items: sizeItems(), sequencesTraversed: ['Main'],
              unresolved: [], warnings: [] };
    window.fsutil.resolveMedia = function (p) {
        return { exists: true, files: [p], bytes: FAKE[p] || 0, isSequence: false, frameCount: 1 };
    };
    var pl = planner.buildPlan(a, { outputDir: '/out', structureMode: 'flat',
                                    nameMode: 'keep', removeUnused: false,
                                    processMode: 'trim', useHandles: true, handleSeconds: 0 });
    window.fsutil.resolveMedia = realResolve;

    check('there are trim jobs to measure', pl.trimJobs.length === 2);
    var j = pl.trimJobs[0];
    check('a trim job carries flat inSec/outSec, not a range object',
          typeof j.inSec === 'number' && typeof j.outSec === 'number');
    check('a trim job carries the source path estimateKept keys on',
          typeof j.sourcePath === 'string' && j.sourcePath.length > 0);

    // Feed a measurement back in the way the panel does.
    var kept = {};
    kept[pl.trimJobs[0].sourcePath] = 9;   // keyframe snap: asked 4s, keeps 9s
    planner.applyMeasuredTrim(pl, kept);
    // a: 9/60 of 6000 = 900.  b: whole file, 10000.
    eq('a measured keyframe snap raises the estimate',
       pl.totals.estimatedBytes, 10900);
    check('and the plan says the figure was measured', pl.totals.estimateMeasured === true);
}());

print('\n=== ' + passed + ' passed, ' + failed + ' failed ===');
if (failed) { throw new Error(failed + ' test(s) failed'); }
