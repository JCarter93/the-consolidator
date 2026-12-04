#!/usr/bin/env python3
"""
Drive the live panel and run Analysis in every process mode.

WHY THIS EXISTS
tests/plan-test.js covers the planning logic, which is pure and easy to test. It
cannot reach renderReport() or onProcess() - the panel's UI paths - and that is
precisely where a bug shipped: confirm-dialog text was pasted into renderReport
by a find-and-replace whose anchor matched in three places, so every Analysis in
trim or transcode mode died with "msg is not defined".

A dry run in each mode takes seconds and catches that whole class of fault.
Analysis writes nothing, so this is safe to run against any open project.

Requires: the panel open in Premiere with remote debugging (.debug, port 8099).

    python3 scripts/smoke-analysis.py

Use a SMALL project. Each mode runs a full dependency walk, and on a
1,700-item project that is minutes per mode.
"""
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cdp  # noqa: E402

MODES = [
    ('copy',      False),
    ('copy',      True),
    ('none',      False),
    ('trim',      True),
    ('transcode', True),
    ('transcode', False),
]

SETUP = """(function () {
  theConsolidator.setOutputDir('%s');
  document.getElementById('keepChosen').checked = false;
  document.getElementById('removeUnused').checked = true;
  Array.prototype.forEach.call(document.querySelectorAll('input[name="process"]'), function (r) {
    r.checked = (r.value === '%s');
  });
  var sel = document.querySelector('input[name="process"]:checked');
  if (sel) { sel.dispatchEvent(new Event('change')); }
  var u = document.getElementById('useHandles');
  u.checked = %s; u.dispatchEvent(new Event('change'));
  if (document.getElementById('presetSelect').options.length) {
    document.getElementById('presetSelect').selectedIndex = 0;
  }
  document.getElementById('btnAnalyse').click();
  return 1;
})()"""

STATE = """JSON.stringify({
  s: document.getElementById('status').textContent,
  b: document.getElementById('btnAnalyse').disabled
})"""


def main():
    out_dir = '/private/tmp/consolidator-smoke'
    c = cdp.connect()

    name = c.evaluate("document.getElementById('projectLine').textContent")
    seqs = c.evaluate("document.querySelectorAll('.seqchk').length")
    print('project  : %s' % str(name)[:70])
    print('sequences: %s\n' % seqs)

    failures = []
    for mode, handles in MODES:
        label = mode + (' +handles' if handles else '')
        c.evaluate(SETUP % (out_dir, mode, 'true' if handles else 'false'),
                   await_promise=False)
        settled = False
        for _ in range(600):                     # up to 10 minutes per mode
            time.sleep(1)
            d = json.loads(c.evaluate(STATE))
            if not d['b']:
                settled = True
                ok = 'failed' not in d['s'].lower()
                print('  %s  %-20s %s' % ('PASS' if ok else 'FAIL', label, d['s']))
                if not ok:
                    failures.append((label, d['s']))
                break
        if not settled:
            print('  TIMEOUT %s' % label)
            failures.append((label, 'timed out'))

    if os.path.isdir(out_dir) and os.listdir(out_dir):
        print('\nFAIL: a dry run wrote into %s' % out_dir)
        failures.append(('dry-run', 'wrote output'))

    print()
    if failures:
        print('SMOKE TEST FAILED:')
        for label, why in failures:
            print('  %-20s %s' % (label, why))
        return 1
    print('SMOKE TEST PASSED - Analysis works in every mode, and wrote nothing')
    return 0


if __name__ == '__main__':
    sys.exit(main())
