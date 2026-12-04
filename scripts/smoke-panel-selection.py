#!/usr/bin/env python3
"""
Check "From project panel" against what is really selected in Premiere.

WHY THIS EXISTS
The feature spans three layers that cannot be unit-tested together: ExtendScript
reading Premiere's project view, the nodeId -> sequenceID mapping, and the panel
ticking checkboxes. The interesting failures are all at the seams - notably that
more than one project can be open, and reading the wrong view would tick
sequences from a project nobody asked to consolidate.

This selects things in Premiere itself, presses the button, and compares the
result with ground truth counted independently.

Nothing is written and no project is modified - it only changes what is
selected in the project panel, which the editor can undo by clicking anywhere.

Requires: the panel open in Premiere with remote debugging (.debug, port 8099),
and a project with at least one bin containing sequences.

    python3 scripts/smoke-panel-selection.py
"""
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cdp  # noqa: E402

WAIT_MS = 9000

# Ground truth: the biggest bin of sequences, counted without using any of the
# code under test, then selected.
PICK_BIN = r'''
(function () {
  var seqs = app.project.sequences, byNode = {}, i;
  for (i = 0; i < seqs.numSequences; i++) {
    var pi = null; try { pi = seqs[i].projectItem; } catch (e) {}
    if (pi) { byNode[String(pi.nodeId)] = 1; }
  }
  var best = null, bestN = 0;
  function count(b, d) {
    if (d > 6) { return 0; }
    var n = 0;
    for (var j = 0; j < b.children.numItems; j++) {
      var k = b.children[j];
      if (k.type === ProjectItemType.BIN) { n += count(k, d + 1); continue; }
      if (byNode[String(k.nodeId)]) { n++; }
    }
    return n;
  }
  function walk(b, d) {
    if (d > 4) { return; }
    for (var j = 0; j < b.children.numItems; j++) {
      var k = b.children[j];
      if (k.type !== ProjectItemType.BIN) { continue; }
      var n = count(k, 0);
      if (n > bestN) { bestN = n; best = k; }
      walk(k, d + 1);
    }
  }
  walk(app.project.rootItem, 0);
  if (!best) { return JSON.stringify({ ok: false, why: 'no bin with sequences in it' }); }
  best.select();
  return JSON.stringify({ ok: true, bin: String(best.name), expected: bestN });
})()
'''

SELECT_MEDIA = r'''
(function () {
  var root = app.project.rootItem;
  for (var i = 0; i < root.children.numItems; i++) {
    var c = root.children[i];
    if (c.type === ProjectItemType.BIN) { continue; }
    var mp = ''; try { mp = String(c.getMediaPath()); } catch (e) {}
    if (mp && mp !== '0') { c.select(); return JSON.stringify({ ok: true, name: String(c.name) }); }
  }
  return JSON.stringify({ ok: false, why: 'no plain media item at the project root' });
})()
'''

# Selecting in another open project must NOT be picked up.
SELECT_OTHER_PROJECT = r'''
(function () {
  for (var i = 0; i < app.projects.numProjects; i++) {
    var p = app.projects[i];
    if (p.path === app.project.path) { continue; }
    if (!p.rootItem.children.numItems) { continue; }
    p.rootItem.children[0].select();
    return JSON.stringify({ ok: true, project: String(p.name),
                            item: String(p.rootItem.children[0].name) });
  }
  return JSON.stringify({ ok: false, why: 'no second project open with items in it' });
})()
'''

READ = """(function () {
  var n = document.getElementById('seqPickerNote');
  var t = 0;
  Array.prototype.forEach.call(document.querySelectorAll('.seqchk'), function (b) {
    if (b.checked) { t++; }
  });
  return JSON.stringify({ ticked: t,
                          keep: document.getElementById('keepChosen').checked,
                          note: n.hidden ? '' : n.textContent });
})()"""


def main():
    c = cdp.connect()

    # jsx/host.jsx is not reloaded by reloading the panel, so a stale host would
    # quietly test the previous version of the code under test.
    c.evaluate("new Promise(function (r) {"
               "document.getElementById('btnReload').click();"
               "setTimeout(function () { r(1); }, 3000); })")

    def jsx(src):
        return json.loads(c.evaluate(
            "new Promise(function(r){ new CSInterface().evalScript(%s, r); })"
            % json.dumps(src)))

    def press():
        c.evaluate("new Promise(function(r){"
                   "document.getElementById('seqFromPanel').click();"
                   "setTimeout(function(){r(1)}, %d);})" % WAIT_MS)
        return json.loads(c.evaluate(READ))

    def set_ticks(n):
        c.evaluate("Array.prototype.forEach.call("
                   "document.querySelectorAll('.seqchk'), function (b, i) {"
                   "b.checked = (i < %d); }); 1" % n, await_promise=False)

    failures = []

    def check(label, cond, detail=''):
        print('  %s  %s%s' % ('PASS' if cond else 'FAIL', label,
                              ('' if cond else '  -- ' + detail)))
        if not cond:
            failures.append(label)

    print('\nA bin of sequences')
    got = jsx(PICK_BIN)
    if not got['ok']:
        print('  SKIP  %s' % got['why'])
    else:
        r = press()
        check('a selected bin ticks every sequence inside it',
              r['ticked'] == got['expected'],
              'bin %r holds %d, ticked %d' % (got['bin'], got['expected'], r['ticked']))
        check('and turns on "Keep Only Chosen Sequences"', r['keep'] is True)
        check('and says how many it ticked', 'Ticked' in r['note'], r['note'])

    print('\nA plain media clip')
    got = jsx(SELECT_MEDIA)
    if not got['ok']:
        print('  SKIP  %s' % got['why'])
    else:
        r = press()
        check('nothing is ticked for a non-sequence', r['ticked'] == 0, r['note'])
        check('and the item is named, not silently dropped',
              got['name'] in r['note'], r['note'])

    print('\nA selection in a DIFFERENT open project')
    got = jsx(SELECT_OTHER_PROJECT)
    if not got['ok']:
        print('  SKIP  %s' % got['why'])
    else:
        set_ticks(3)
        r = press()
        check('another project\'s selection is ignored', r['ticked'] == 3,
              'expected the 3 existing ticks untouched, got %d' % r['ticked'])
        check('and it says nothing is selected', 'Nothing is selected' in r['note'],
              r['note'])

    print('')
    if failures:
        print('PANEL SELECTION TEST FAILED - %d check(s): %s'
              % (len(failures), ', '.join(failures)))
        sys.exit(1)
    print('PANEL SELECTION TEST PASSED')


if __name__ == '__main__':
    main()
