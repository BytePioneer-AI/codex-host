"""Builds icons/status-marks.ttf, the color font behind the status dots in the macOS Dock menu.

Usage: uv run --no-project --with fonttools==4.60.1 python apps/desktop-shell/scripts/build-status-marks.py
"""

import math
from pathlib import Path

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen

# In the 13 pt menu font: a 6 pt dot in the middle of the text line, left of the text and
# centered below the check mark of the window list. The dot takes no width of its own.
CENTER, MIDDLE, RADIUS = -942, 365, 231
# Kept in step with src/main/native/dock-menu.ts. The Dock keeps drawing with a font it has used
# until it restarts, so a changed look needs new characters and a new font name in both files.
WAITING, FINISHED = 0xFCD11, 0xFCD12
NAME = "CodexHost Status Marks"
COLORS = ["F5A623", "3A83F7"]


def circle(x, y, radius, segments=8):
    def at(turn, distance):
        angle = -2 * math.pi * turn / segments
        return round(x + distance * math.cos(angle)), round(y + distance * math.sin(angle))

    pen = TTGlyphPen(None)
    pen.moveTo(at(0, radius))
    for i in range(segments):
        pen.qCurveTo(at(i + 0.5, radius / math.cos(math.pi / segments)), at(i + 1, radius))
    pen.closePath()
    return pen.glyph()


def rgba(color):
    return tuple(int(color[i : i + 2], 16) / 255 for i in (0, 2, 4)) + (1.0,)


glyphs = [".notdef", "waiting", "finished", "dot"]
font = FontBuilder(1000, isTTF=True)
font.setupGlyphOrder(glyphs)
font.setupCharacterMap({WAITING: "waiting", FINISHED: "finished"})
dot = circle(CENTER, MIDDLE, RADIUS)
font.setupGlyf({name: TTGlyphPen(None).glyph() if name == ".notdef" else dot for name in glyphs})
font.setupHorizontalMetrics(
    {name: (0, 0 if name == ".notdef" else CENTER - RADIUS) for name in glyphs}
)
font.setupHorizontalHeader(ascent=800, descent=-200)
# A leading dot hides the family from font menus.
font.setupNameTable(
    {
        "familyName": f".{NAME}",
        "styleName": "Regular",
        "uniqueFontIdentifier": f"{NAME} 1.0",
        "fullName": f".{NAME}",
        "version": "Version 1.0",
        "psName": f".{NAME.replace(' ', '')}-Regular",
    }
)
font.setupOS2(sTypoAscender=800, sTypoDescender=-200, usWinAscent=800, usWinDescent=200)
font.setupPost()
font.setupCOLR({"waiting": [("dot", 0)], "finished": [("dot", 1)]})
font.setupCPAL([[rgba(color) for color in COLORS]])
font.font["head"].created = font.font["head"].modified = 0
font.font.recalcTimestamp = False
font.save(Path(__file__).parent.parent / "icons" / "status-marks.ttf")
