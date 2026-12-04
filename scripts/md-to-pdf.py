#!/usr/bin/env python3
"""
Markdown -> PDF, with no dependencies at all.

    python3 scripts/md-to-pdf.py INSTALL.md "Title" out.pdf

WHY IT IS WRITTEN THIS WAY
Nothing on these machines can do it otherwise. There is no pandoc,
wkhtmltopdf, or pip; macOS's cupsfilter has only plain-text and image filters
(no HTML or RTF); and CEP's Chromium has `Page.printToPDF` stripped out, so the
panel cannot be borrowed to render it either.

So this writes the PDF directly. It uses the standard-14 fonts, which need no
embedding, with real Helvetica metrics so line wrapping lands where it should.
It handles the Markdown these docs actually use rather than pretending to be a
complete implementation.
"""
import html
import os
import re
import sys

# ---------------------------------------------------------------- page setup
PW, PH = 595.28, 841.89          # A4 in points
ML, MR, MT, MB = 52, 52, 58, 58
CW = PW - ML - MR

# Font metrics in 1/1000 em for ASCII 32..126. Without these, wrapping is a
# guess and long lines overrun the margin.
_HELV = (
    "278 278 355 556 556 889 667 191 333 333 389 584 278 333 278 278 "
    "556 556 556 556 556 556 556 556 556 556 278 278 584 584 584 556 "
    "1015 667 667 722 722 667 611 778 722 278 500 667 556 833 722 778 "
    "667 778 722 667 611 722 667 944 667 667 611 278 278 278 469 556 "
    "333 556 556 500 556 556 278 556 556 222 222 500 222 833 556 556 "
    "556 556 333 500 278 556 500 722 500 500 500 334 260 334 584")
_BOLD = (
    "278 333 474 556 556 889 722 238 333 333 389 584 278 333 278 278 "
    "556 556 556 556 556 556 556 556 556 556 333 333 584 584 584 611 "
    "975 722 722 722 722 667 611 778 722 278 556 722 611 833 722 778 "
    "667 778 722 667 611 722 667 944 667 667 611 333 278 333 584 556 "
    "333 556 611 556 611 556 333 611 611 278 278 556 278 889 611 611 "
    "611 611 389 556 333 611 556 778 556 556 500 389 280 389 584")

WIDTHS = {
    'H':  [int(w) for w in _HELV.split()],
    'B':  [int(w) for w in _BOLD.split()],
    'C':  [600] * 95,                      # Courier is monospaced
}
FONTNAME = {'H': '/F1', 'B': '/F2', 'C': '/F3'}


def text_width(s, font, size):
    table = WIDTHS[font]
    total = 0
    for ch in s:
        o = ord(ch)
        total += table[o - 32] if 32 <= o <= 126 else 556
    return total * size / 1000.0


SUBS = {'\u2014': '-', '\u2013': '-', '\u2019': "'", '\u2018': "'",
        '\u201c': '"', '\u201d': '"', '\u2192': '->', '\u25b8': '>',
        '\u00b7': '-', '\u2713': 'v', '\u00d7': 'x', '\u2026': '...',
        '\u2318': 'Cmd-', '\u2500': '-', '\u2502': '|'}


def ascii_only(s):
    """
    Fold to ASCII BEFORE anything measures it.

    This has to happen once, up front. Escaping at draw time was a real bug: a
    one-character glyph like the command symbol becomes four characters, but the
    width had already been measured from the original, so the cursor advance was
    short and the next word printed on top of it.
    """
    out = []
    for ch in s:
        if ord(ch) < 128:
            out.append(ch)
        else:
            out.append(SUBS.get(ch, '?'))
    return ''.join(out)


def esc(s):
    """Escape for a PDF literal string. Input is already ASCII."""
    return s.replace('\\', r'\\').replace('(', r'\(').replace(')', r'\)')


# ------------------------------------------------------------- markdown bits
def runs(text):
    """
    Split inline markdown into (text, font) runs. B = bold, C = code.

    Code spans are taken out first, then bold is applied to what remains, so
    **`like this`** renders as code rather than showing its backticks.
    """
    text = re.sub(r'\[([^\]]+)\]\([^)]+\)', r'\1', text)   # links -> their text

    pieces, i = [], 0
    for m in re.finditer(r'`([^`]+)`', text):
        if m.start() > i:
            pieces.append((text[i:m.start()], None))
        pieces.append((m.group(1), 'C'))
        i = m.end()
    if i < len(text):
        pieces.append((text[i:], None))

    out = []
    for chunk, forced in pieces:
        if forced:
            out.append((chunk, forced))
            continue
        j = 0
        # **bold** first, then *emphasis* on what is left, so the single-star
        # pattern cannot swallow half of a double-star pair.
        for m in re.finditer(r'\*\*(.+?)\*\*|(?<!\*)\*([^*]+)\*(?!\*)', chunk):
            if m.start() > j:
                out.append((chunk[j:m.start()], 'H'))
            out.append((m.group(1), 'B') if m.group(1) else (m.group(2), 'B'))
            j = m.end()
        if j < len(chunk):
            out.append((chunk[j:], 'H'))
    # Strip any stray emphasis markers the patterns did not consume.
    out = [(t.replace('**', ''), f) for t, f in out if t]
    return out or [(text, 'H')]


def parse(md):
    blocks, lines, i = [], md.split('\n'), 0
    while i < len(lines):
        ln = lines[i]
        if not ln.strip():
            i += 1
            continue
        if set(ln.strip()) == {'-'} and len(ln.strip()) >= 3:
            blocks.append(('hr', None)); i += 1; continue
        m = re.match(r'^(#{1,4})\s+(.*)', ln)
        if m:
            blocks.append(('h%d' % len(m.group(1)), m.group(2))); i += 1; continue
        if ln.startswith('|') and i + 1 < len(lines) and re.match(r'^\|[\s:|-]+\|$', lines[i + 1]):
            def cells(r): return [c.strip() for c in r.strip().strip('|').split('|')]
            rows = [cells(ln)]; i += 2
            while i < len(lines) and lines[i].startswith('|'):
                rows.append(cells(lines[i])); i += 1
            blocks.append(('table', rows)); continue
        # A wrapped list item continues on an indented line. Without this the
        # continuation became its own paragraph at the left margin.
        def gather(marker):
            items = []
            j = i
            while j < len(lines) and re.match(marker, lines[j]):
                text = re.sub(marker, '', lines[j]); j += 1
                while (j < len(lines) and lines[j].strip()
                       and lines[j].startswith((' ', '\t'))
                       and not re.match(r'^\s*([-*]|\d+\.)\s+', lines[j])):
                    text += ' ' + lines[j].strip(); j += 1
                items.append(text)
            return items, j

        if re.match(r'^\s*[-*]\s+', ln):
            items, i = gather(r'^\s*[-*]\s+')
            blocks.append(('ul', items)); continue
        if re.match(r'^\s*\d+\.\s+', ln):
            items, i = gather(r'^\s*\d+\.\s+')
            blocks.append(('ol', items)); continue
        para = []
        while i < len(lines) and lines[i].strip() and not re.match(
                r'^(#{1,4}\s|\||\s*[-*]\s|\s*\d+\.\s|---)', lines[i]):
            para.append(lines[i].strip()); i += 1
        if para:
            blocks.append(('p', ' '.join(para)))
        else:
            i += 1
    return blocks


def wrap(rs, size, width):
    """Wrap styled runs to a width, returning lines of (text, font)."""
    lines, cur, x = [], [], 0.0
    for txt, font in rs:
        for word in re.split(r'(\s+)', txt):
            if not word:
                continue
            w = text_width(word, font, size)
            if word.isspace():
                if cur and x + w <= width:
                    cur.append((word, font)); x += w
                continue
            if x + w > width and cur:
                lines.append(cur); cur, x = [], 0.0
            cur.append((word, font)); x += w
    if cur:
        lines.append(cur)
    return lines or [[('', 'H')]]


# ------------------------------------------------------------------ layout
class Doc:
    def __init__(self, title):
        self.title = title
        self.pages, self.ops, self.y = [], [], PH - MT

    def _newpage(self):
        if self.ops:
            self.pages.append(''.join(self.ops))
        self.ops, self.y = [], PH - MT

    def space(self, n):
        if self.y - n < MB:
            self._newpage()
        else:
            self.y -= n

    def need(self, n):
        if self.y - n < MB:
            self._newpage()

    def line(self, parts, size, indent=0, leading=None):
        leading = leading or size * 1.42
        self.need(leading)
        self.y -= leading
        x = ML + indent
        self.ops.append('BT\n')
        for txt, font in parts:
            if not txt:
                continue
            grey = ' 0.25 0.25 0.25 rg' if font == 'C' else ' 0 0 0 rg'
            self.ops.append('%s %g Tf%s\n1 0 0 1 %g %g Tm\n(%s) Tj\n'
                            % (FONTNAME[font], size, grey, x, self.y, esc(txt)))
            x += text_width(txt, font, size)
        self.ops.append('ET\n')

    def rule(self, colour=0.8):
        self.need(10); self.y -= 8
        self.ops.append('%g G 0.6 w %g %g m %g %g l S\n'
                        % (colour, ML, self.y, PW - MR, self.y))
        self.y -= 4

    def render(self, blocks):
        for kind, data in blocks:
            if kind == 'hr':
                self.rule()
            elif kind == 'h1':
                self.space(4)
                self.line(runs(data), 21, leading=25)
                self.space(2)
            elif kind == 'h2':
                self.space(14); self.need(40)
                self.line([(data, 'B')], 13.5, leading=17)
                self.rule(0.85); self.space(1)
            elif kind in ('h3', 'h4'):
                self.space(9); self.need(30)
                self.line([(data, 'B')], 11, leading=14)
            elif kind == 'p':
                self.space(4)
                for ln in wrap(runs(data), 10, CW):
                    self.line(ln, 10)
            elif kind in ('ul', 'ol'):
                self.space(4)
                for n, item in enumerate(data, 1):
                    bullet = ('%d.' % n) if kind == 'ol' else '-'
                    wrapped = wrap(runs(item), 10, CW - 16)
                    for j, ln in enumerate(wrapped):
                        if j == 0:
                            self.line([(bullet, 'H')] + [('  ', 'H')] + ln, 10, indent=8)
                        else:
                            self.line(ln, 10, indent=8 + text_width(bullet + '  ', 'H', 10))
            elif kind == 'table':
                self.space(6)
                cols = max(len(r) for r in data)
                cw = CW / cols
                for ri, row in enumerate(data):
                    font = 'B' if ri == 0 else 'H'
                    cells = [wrap(runs(c), 9, cw - 10) for c in row]
                    height = max(len(c) for c in cells) * 12.5 + 5   # row padding
                    self.need(height + 4)
                    top = self.y
                    for ci, cell in enumerate(cells):
                        self.y = top
                        for ln in cell:
                            styled = [(t, font if f == 'H' else f) for t, f in ln]
                            self.line(styled, 9, indent=ci * cw + 4, leading=12.5)
                    self.y = top - height
                    if ri == 0:
                        self.rule(0.85)
                self.space(4)
        self._newpage()
        return self.pages


# -------------------------------------------------------------- PDF writer
def build(pages, title):
    objs, out = [], []

    def add(body):
        objs.append(body)
        return len(objs)

    font_ids = {
        'F1': add(b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'),
        'F2': add(b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'),
        'F3': add(b'<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>'),
    }
    res = add(('<< /Font << /F1 %d 0 R /F2 %d 0 R /F3 %d 0 R >> >>'
               % (font_ids['F1'], font_ids['F2'], font_ids['F3'])).encode())

    pages_id = len(objs) + 1 + 2 * len(pages)      # reserved below
    page_ids = []
    for content in pages:
        data = content.encode('latin-1', 'replace')
        cid = add(b'<< /Length %d >>stream\n' % len(data) + data + b'\nendstream')
        page_ids.append(add(('<< /Type /Page /Parent %d 0 R /MediaBox [0 0 %g %g] '
                             '/Resources %d 0 R /Contents %d 0 R >>'
                             % (pages_id, PW, PH, res, cid)).encode()))

    actual_pages = add(('<< /Type /Pages /Count %d /Kids [%s] >>'
                        % (len(page_ids), ' '.join('%d 0 R' % p for p in page_ids))).encode())
    root = add(('<< /Type /Catalog /Pages %d 0 R >>' % actual_pages).encode())
    info = add(('<< /Title (%s) /Producer (The Consolidator md-to-pdf) >>'
                % esc(title)).encode())

    # Page objects referenced the Pages node before it existed; fix the number.
    for pid in page_ids:
        objs[pid - 1] = objs[pid - 1].replace(b'/Parent %d 0 R' % pages_id,
                                              b'/Parent %d 0 R' % actual_pages)

    out.append(b'%PDF-1.4\n%\xe2\xe3\xcf\xd3\n')
    offsets = [0]
    pos = len(out[0])
    for n, body in enumerate(objs, 1):
        chunk = b'%d 0 obj\n' % n + body + b'\nendobj\n'
        offsets.append(pos)
        pos += len(chunk)
        out.append(chunk)

    xref = pos
    table = [b'xref\n0 %d\n' % (len(objs) + 1), b'0000000000 65535 f \n']
    for off in offsets[1:]:
        table.append(b'%010d 00000 n \n' % off)
    out.append(b''.join(table))
    out.append(b'trailer\n<< /Size %d /Root %d 0 R /Info %d 0 R >>\nstartxref\n%d\n%%%%EOF\n'
               % (len(objs) + 1, root, info, xref))
    return b''.join(out)


def main():
    if len(sys.argv) < 3:
        print(__doc__)
        return 2
    src, title = sys.argv[1], sys.argv[2]
    dest = sys.argv[3] if len(sys.argv) > 3 else os.path.splitext(src)[0] + '.pdf'

    blocks = parse(ascii_only(open(src, encoding='utf-8').read()))
    pages = Doc(title).render(blocks)
    open(dest, 'wb').write(build(pages, title))
    print('%s  (%d pages, %.0f KB)' % (dest, len(pages), os.path.getsize(dest) / 1024.0))
    return 0


if __name__ == '__main__':
    sys.exit(main())
