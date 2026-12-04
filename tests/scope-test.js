/**
 * Scope checks for js/app.js.
 *
 * The panel is one big IIFE, so every helper has to be declared as a sibling of
 * the functions that call it. A helper accidentally nested one level deeper is
 * still VALID JAVASCRIPT - it parses, a syntax check passes, and the panel
 * loads - and then fails at runtime with "X is not defined" the first time
 * someone runs an analysis.
 *
 * That is exactly what happened when the shared report formatting was added:
 * rrow() landed inside esc()'s replace callback, at depth 3 instead of 1. The
 * syntax check was clean. The first Analysis was not.
 *
 * Run with scripts/run-tests.sh.
 */

var src = readFile("js/app.js");

var passed = 0, failed = 0;
function ok(cond, label) {
  if (cond) passed++;
  else { failed++; print("FAIL  " + label); }
}

/**
 * Brace depth at a declaration. Crude - it counts braces in strings and regexes
 * too - but every name compared here sits in the same file under the same
 * preceding code, so the comparison between them is still sound.
 */
function depthAt(needle) {
  var i = src.indexOf(needle);
  if (i === -1) return null;
  var head = src.slice(0, i);
  return head.split("{").length - head.split("}").length;
}

// Every one of these is called from renderReport and friends, so all of them
// must sit at the same level as their callers.
var SIBLINGS = [
  "function esc(s)",
  "function rrow(name, why, kind)",
  "function renderReport(plan, opts)",
  "function sizeHeadline(plan)",
  "function readOptions()"
];

var base = depthAt(SIBLINGS[0]);
ok(base !== null, "found " + SIBLINGS[0]);

SIBLINGS.forEach(function (name) {
  var d = depthAt(name);
  ok(d !== null, name + " exists in js/app.js");
  if (d === null) return;
  ok(d === base,
     name + " must be declared at the same scope as its callers " +
     "(depth " + d + ", expected " + base + ") — a helper nested one level " +
     "deeper still parses, then dies at runtime as 'not defined'");
});

// rrow is the one that actually broke; be explicit about it.
ok(depthAt("function rrow(name, why, kind)") === depthAt("function renderReport(plan, opts)"),
   "rrow() is reachable from renderReport()");

// And the report builder must actually use it, or the formatting silently
// reverts to the old run-on lines without anything failing.
ok(/h\.push\(rrow\(/.test(src), "renderReport builds rows with rrow()");

// The rows it emits must carry the shared classes, or they lose the house style.
ok(/class="rrow notc/.test(src), "rows are marked notc (no timecode column)");
ok(/class="nm"/.test(src), "the clip name is its own element");
ok(/class="why"/.test(src), "the reason is its own element");

// Rows are divs, so they must not be left inside a <ul>.
(function () {
  var lines = src.split("\n");
  var depth = 0, bad = [];
  for (var i = 0; i < lines.length; i++) {
    depth += (lines[i].split('ul class="list"').length - 1);
    depth -= (lines[i].split("</ul>").length - 1);
    if (lines[i].indexOf("h.push(rrow(") !== -1 && depth > 0) bad.push(i + 1);
  }
  ok(bad.length === 0, "no rrow() row is emitted inside a <ul> (lines " + bad.join(", ") + ")");
})();

print("");
print(passed + " passed, " + failed + " failed");
if (failed > 0) throw new Error(failed + " test(s) failed");
