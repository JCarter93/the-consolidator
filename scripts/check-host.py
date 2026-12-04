#!/usr/bin/env python3
"""
Static sanity check for jsx/host.jsx.

jsc only catches SYNTAX errors, so a function deleted during a refactor parses
fine and blows up at runtime instead - which is exactly how assertActiveProject
went missing and only surfaced mid-Process, after files had already been copied.

This strips comments and string literals, then checks that every bare `foo(...)`
call resolves to a function defined in the file, a method on the returned API
object, a local parameter, or a known built-in.
"""
import re
import sys
import os

HOST = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'jsx', 'host.jsx')

KNOWN = {
    'if', 'for', 'while', 'switch', 'catch', 'return', 'typeof', 'function',
    'new', 'throw', 'delete', 'in', 'instanceof',
    'Array', 'String', 'Number', 'Boolean', 'Object', 'Date', 'Math', 'RegExp',
    'Error', 'parseInt', 'parseFloat', 'isNaN', 'isFinite',
    'encodeURI', 'decodeURI', 'encodeURIComponent', 'decodeURIComponent',
    'escape', 'unescape', 'alert', 'File', 'Folder', 'app', 'JSON',
}

def strip_noise(src):
    """Remove block comments, line comments and string/regex literals."""
    out, i, n = [], 0, len(src)
    while i < n:
        c = src[i]
        nxt = src[i + 1] if i + 1 < n else ''
        if c == '/' and nxt == '*':
            j = src.find('*/', i + 2)
            i = n if j == -1 else j + 2
            out.append(' ')
        elif c == '/' and nxt == '/':
            j = src.find('\n', i)
            i = n if j == -1 else j
            out.append(' ')
        elif c in '"\'':
            quote, j = c, i + 1
            while j < n:
                if src[j] == '\\':
                    j += 2
                    continue
                if src[j] == quote:
                    break
                j += 1
            i = j + 1
            out.append('""')
        else:
            out.append(c)
            i += 1
    return ''.join(out)

def main():
    src = open(HOST, encoding='utf-8').read()
    code = strip_noise(src)

    defined = set(re.findall(r'\bfunction\s+([A-Za-z_]\w*)', code))
    # methods on the returned object: "analyze: function ("
    defined |= set(re.findall(r'([A-Za-z_]\w*)\s*:\s*function', code))
    # local vars holding functions: "var foo = function"
    defined |= set(re.findall(r'\bvar\s+([A-Za-z_]\w*)\s*=\s*function', code))
    # parameters, which may be invoked (e.g. safe(fn) -> fn())
    for params in re.findall(r'\bfunction\s*[A-Za-z_]\w*\s*\(([^)]*)\)', code):
        defined |= {p.strip() for p in params.split(',') if p.strip()}
    for params in re.findall(r'\bfunction\s*\(([^)]*)\)', code):
        defined |= {p.strip() for p in params.split(',') if p.strip()}

    # bare calls only: not preceded by a dot
    called = set(re.findall(r'(?<![.\w])([A-Za-z_]\w*)\s*\(', code))

    missing = sorted(called - defined - KNOWN)
    if missing:
        print('UNDEFINED function(s) called in host.jsx: ' + ', '.join(missing),
              file=sys.stderr)
        return 1
    print('host.jsx: %d bare calls, all resolve to a definition' % len(called))
    return 0

if __name__ == '__main__':
    sys.exit(main())
