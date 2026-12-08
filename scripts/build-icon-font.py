"""Build media/kasracloud-icons.woff: one glyph (U+E001) of the KasraCloud cloud logo,
flattened from media/kasracloud-dark.svg (cloud shapes minus a stroked "K").

VS Code shows a model's statusIcon (a ThemeIcon) on the chat model picker button, so the
logo has to be an icon-font glyph. Rebuild after changing the logo:

    pip install skia-pathops fonttools
    python scripts/build-icon-font.py media/kasracloud-icons.woff preview.svg
"""
import sys
import pathops
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.pens.cu2quPen import Cu2QuPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.reverseContourPen import ReverseContourPen

K = 0.5522847498

def circle(cx, cy, r):
    p = pathops.Path(); k = r * K
    p.moveTo(cx + r, cy)
    p.cubicTo(cx + r, cy + k, cx + k, cy + r, cx, cy + r)
    p.cubicTo(cx - k, cy + r, cx - r, cy + k, cx - r, cy)
    p.cubicTo(cx - r, cy - k, cx - k, cy - r, cx, cy - r)
    p.cubicTo(cx + k, cy - r, cx + r, cy - k, cx + r, cy)
    p.close(); return p

def stadium(x, y, w, h):
    r = h / 2; k = r * K; p = pathops.Path()
    p.moveTo(x + r, y); p.lineTo(x + w - r, y)
    p.cubicTo(x + w - r + k, y, x + w, y + r - k, x + w, y + r)
    p.cubicTo(x + w, y + r + k, x + w - r + k, y + h, x + w - r, y + h)
    p.lineTo(x + r, y + h)
    p.cubicTo(x + r - k, y + h, x, y + r + k, x, y + r)
    p.cubicTo(x, y + r - k, x + r - k, y, x + r, y)
    p.close(); return p

cloud = pathops.op(stadium(1, 7.4, 14, 5.6), circle(5.8, 7.6, 3.1), pathops.PathOp.UNION)
cloud = pathops.op(cloud, circle(9.9, 6.7, 3.8), pathops.PathOp.UNION)

k = pathops.Path()
k.moveTo(6.7, 6.6); k.lineTo(6.7, 11.5)
k.moveTo(10, 6.6); k.lineTo(7, 9.1); k.lineTo(10.2, 11.5)
k.stroke(1.4, pathops.LineCap.ROUND_CAP, pathops.LineJoin.ROUND_JOIN, 4)
k.convertConicsToQuads()
logo = pathops.op(cloud, k, pathops.PathOp.DIFFERENCE)

UPM = 1600
S = UPM / 16
transform = (S, 0, 0, -S, 0, UPM)  # SVG y-down 16px box -> font y-up em

glyphs = {}
pen = TTGlyphPen(None)
logo.draw(TransformPen(Cu2QuPen(ReverseContourPen(pen), 1.0, reverse_direction=False), transform))
glyphs['kasracloud'] = pen.glyph()
glyphs['.notdef'] = TTGlyphPen(None).glyph()

fb = FontBuilder(UPM, isTTF=True)
fb.setupGlyphOrder(['.notdef', 'kasracloud'])
fb.setupCharacterMap({0xE001: 'kasracloud'})
fb.setupGlyf(glyphs)
fb.setupHorizontalMetrics({'.notdef': (UPM, 0), 'kasracloud': (UPM, 0)})
fb.setupHorizontalHeader(ascent=UPM, descent=0)
fb.setupNameTable({'familyName': 'kasracloud-icons', 'styleName': 'Regular'})
fb.setupOS2(sTypoAscender=UPM, sTypoDescender=0, usWinAscent=UPM, usWinDescent=0)
fb.setupPost()
fb.font.flavor = 'woff'
fb.save(sys.argv[1])

svg = SVGPathPen(None); logo.draw(svg)
with open(sys.argv[2], 'w') as f:
    f.write(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="256" height="256"><path fill="#333" d="{svg.getCommands()}"/></svg>')
print('ok')
