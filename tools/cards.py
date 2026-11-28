#!/usr/bin/env python3
"""The link-preview images (Open Graph and Twitter cards): 1200x630 PNGs in the site's pixel style.

    python3 tools/cards.py        # rewrites site/assets/img/card.png, the site-wide card

The site card is committed: the home, About and Upload pages name it, and so does a game page
the worker does not know. Run this again if the wordmark or the shell colours change. Each
game's own card, cards/<slug>.png, is not committed: package.py draws it from the cover at build
time (and serve.py on request), so a game published from the admin page gets its card with the
deploy its commit starts. Covers are scaled by whole numbers with nearest-neighbour sampling,
so the pixel art stays sharp.
"""

import colorsys
import hashlib
import math
import os
import sys
from typing import Dict, Optional, Sequence, Tuple

from files import DEFAULT_SITE_DIR, is_same_or_inside
from pngutil import PngError, decode_png, encode_rgb

RGB = Tuple[int, int, int]

CARD_WIDTH = 1200
CARD_HEIGHT = 630
SITE_CARD = "assets/img/card.png"  # site-relative, as the pages name it

# The dark scheme's colours from site/assets/css/site.css.
PAGE = (0x12, 0x12, 0x15)  # --bg
INK = (0xED, 0xED, 0xF0)  # --ink
SCREEN = (0x0D, 0x0D, 0x10)  # --screen, behind cover art
LCD = (0x0B, 0x0D, 0x0C)  # --lcd
LCD_INK = (0xB7, 0xD8, 0xB0)  # --lcd-ink
WAVE_ACCENT = (0x21, 0x72, 0xD5)  # --accent for Wave, the wordmark's plate
ON_ACCENT = (0xFF, 0xFF, 0xFF)
# The handheld colours (SHELLS in site/assets/js/contract.js) without Midnight, which disappears
# on the dark page: cart-tint.js leaves it out for the same reason.
SHELLS = ((0x2F, 0x7F, 0xE0), (0xE0, 0x45, 0x2B), (0x3F, 0xA6, 0x5A), (0xF0, 0x6B, 0xA8), (0xF2, 0xC2, 0x30))

# The header's wordmark (the SVG in every page's header) on its 59 x 11 grid: "#" is the ink
# (BREW), "P" the plate and "h" the letters cut into it (RETRO).
WORDMARK = (
    "...........................PPPPPPPPPPPPPPPPPPPPPPPPPPPPPPP.",
    "..........................PPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPP",
    "####..####..#####.#...#...PPhhhhPPhhhhhPhhhhhPhhhhPPPhhhPPP",
    "#...#.#...#.#.....#...#...PPhPPPhPhPPPPPPPhPPPhPPPhPhPPPhPP",
    "#...#.#...#.#.....#...#...PPhPPPhPhPPPPPPPhPPPhPPPhPhPPPhPP",
    "####..####..####..#.#.#...PPhhhhPPhhhhPPPPhPPPhhhhPPhPPPhPP",
    "#...#.#.#...#.....#.#.#...PPhPhPPPhPPPPPPPhPPPhPhPPPhPPPhPP",
    "#...#.#..#..#.....##.##...PPhPPhPPhPPPPPPPhPPPhPPhPPhPPPhPP",
    "####..#...#.#####.#...#...PPhPPPhPhhhhhPPPhPPPhPPPhPPhhhPPP",
    "..........................PPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPP",
    "...........................PPPPPPPPPPPPPPPPPPPPPPPPPPPPPPP.",
)
WORDMARK_COLOURS = {"#": INK, "P": WAVE_ACCENT, "h": ON_ACCENT}


def card_path(slug: str) -> str:
    """Where a game's card is published, relative to the site root."""
    return f"cards/{slug}.png"


class Canvas:
    """A packed RGB picture with the few drawing operations the cards need. Everything is clipped."""

    def __init__(self, width: int, height: int, colour: RGB) -> None:
        self.width, self.height = width, height
        self.px = bytearray(bytes(colour) * (width * height))

    def rect(self, x0: int, y0: int, x1: int, y1: int, colour: RGB) -> None:
        x0, y0, x1, y1 = max(0, x0), max(0, y0), min(self.width, x1), min(self.height, y1)
        if x0 >= x1 or y0 >= y1:
            return
        run = bytes(colour) * (x1 - x0)
        for y in range(y0, y1):
            at = (y * self.width + x0) * 3
            self.px[at:at + len(run)] = run

    def bitmap(self, x: int, y: int, rows: Sequence[str], scale: int, colours: Dict[str, RGB]) -> None:
        for j, row in enumerate(rows):
            for i, ch in enumerate(row):
                if ch in colours:
                    self.rect(x + i * scale, y + j * scale, x + (i + 1) * scale, y + (j + 1) * scale, colours[ch])

    def picture(self, x: int, y: int, width: int, height: int, rgba: bytes, scale: int, under: RGB) -> None:
        """Paste packed RGBA pixels, `scale` times bigger, blending any transparency over `under`."""
        for j in range(height):
            run = bytearray()
            for i in range(width):
                at = (j * width + i) * 4
                r, g, b, a = rgba[at:at + 4]
                if a < 255:
                    r, g, b = (round((c * a + u * (255 - a)) / 255) for c, u in zip((r, g, b), under))
                run += bytes((r, g, b)) * scale
            for k in range(scale):
                yy = y + j * scale + k
                if 0 <= yy < self.height and 0 <= x and x + len(run) // 3 <= self.width:
                    at = (yy * self.width + x) * 3
                    self.px[at:at + len(run)] = run

    def png(self) -> bytes:
        return encode_rgb(self.width, self.height, bytes(self.px))


# ---------------------------------------------------------------------------------------------
# Colour: the cartridge plastic, as the library's cartridges get it (site/assets/js/cart-tint.js)
# ---------------------------------------------------------------------------------------------

def shell_from_pixels(rgba: bytes) -> Optional[RGB]:
    """The cover's strongest hue at a plastic-like brightness, or None when it has too little
    colour. A port of cart-tint.js shellFromPixels, so a game's card matches its cartridge."""
    weight, xs, ys = [0.0] * 12, [0.0] * 12, [0.0] * 12
    colourful = 0
    total = len(rgba) // 4
    for at in range(0, len(rgba), 4):
        if rgba[at + 3] < 128:
            continue
        h, l, s = colorsys.rgb_to_hls(rgba[at] / 255, rgba[at + 1] / 255, rgba[at + 2] / 255)
        if s < 0.3 or l < 0.16 or l > 0.9:
            continue
        colourful += 1
        hue = h * 360
        bucket = int(hue // 30) % 12
        rad = math.radians(hue)
        weight[bucket] += s
        xs[bucket] += math.cos(rad) * s
        ys[bucket] += math.sin(rad) * s
    if not total or colourful / total < 0.15:
        return None
    top = weight.index(max(weight))
    hue = round((math.degrees(math.atan2(ys[top], xs[top])) + 360) % 360)
    # shellLightness and SATURATION in cart-tint.js
    lightness = 0.52 if 20 <= hue < 70 else 0.42 if 70 <= hue <= 190 else 0.55
    r, g, b = colorsys.hls_to_rgb(hue / 360, lightness, 0.80)
    return (round(r * 255), round(g * 255), round(b * 255))


GREY_SHELL = (0x9C, 0x9B, 0xA1)  # cart-tint.js GREY_SHELL: the original handheld's grey


def is_grey_cart(key: str) -> bool:
    """About one game in four comes in the original grey: cart-tint.js isGreyCart."""
    if not key:
        return False
    n = 0
    for ch in key:
        n = (n * 31 + ord(ch)) & 0xFFFFFFFF
    return (n // 17) % 4 == 2


def fallback_shell(key: str) -> RGB:
    """One of the brighter handheld colours, chosen by the slug: cart-tint.js fallbackShell."""
    n = 0
    for ch in key:
        n = (n * 31 + ord(ch)) & 0xFFFFFFFF
    return SHELLS[n % len(SHELLS)]


def darker(colour: RGB, black: float) -> RGB:
    """CSS color-mix(in oklab, colour, #000 <black>): in Oklab, mixing with black scales the
    linear light by (1 - black) cubed, which is what site.css does to a tinted cartridge."""
    keep = (1 - black) ** 3

    def channel(c: int) -> int:
        v = c / 255
        lin = v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4
        lin *= keep
        out = lin * 12.92 if lin <= 0.0031308 else 1.055 * lin ** (1 / 2.4) - 0.055
        return round(out * 255)

    return (channel(colour[0]), channel(colour[1]), channel(colour[2]))


# ---------------------------------------------------------------------------------------------
# Drawing
# ---------------------------------------------------------------------------------------------

def cartridge(c: Canvas, x: int, y: int, width: int, unit: int, shell: RGB, label: Tuple[int, int, int, int]) -> None:
    """A cartridge as the library draws it (.cart-shell in site.css), running off the bottom of
    the card: the cut top-right corner, grip ridges, the label's recess and the insert arrow.
    `unit` is one CSS pixel of the library's cartridge; `label` is the label's box."""
    ridge = darker(shell, 0.30)
    cut = 14 * unit
    steps = 7
    step = cut // steps
    c.rect(x, y + cut, x + width, c.height, shell)
    for i in range(steps):  # the cut corner, as stairs
        c.rect(x, y + i * step, x + width - cut + (i + 1) * step, y + (i + 1) * step, shell)
    ridge_w = round(width * 0.46)
    for k in range(3):
        top = y + (5 + 5 * k) * unit
        c.rect(x + (width - ridge_w) // 2, top, x + (width + ridge_w) // 2, top + 2 * unit, ridge)
    lx0, ly0, lx1, ly1 = label
    c.rect(lx0 - 3 * unit, ly0 - 3 * unit, lx1 + 3 * unit, ly1 + 3 * unit, ridge)
    arrow_top = ly1 + 3 * unit + 11 * unit
    centre = x + width // 2
    for i in range(9):  # 16 x 9 units, narrowing to a point
        half = round(8 * unit * (9 - i) / 9)
        c.rect(centre - half, arrow_top + i * unit, centre + half, arrow_top + (i + 1) * unit, ridge)


def lcd_sprite(c: Canvas, box: Tuple[int, int, int, int], seed: str) -> None:
    """A mirrored block sprite in the LCD's green on its dark screen, the same for the same seed."""
    x0, y0, x1, y1 = box
    c.rect(x0, y0, x1, y1, LCD)
    bits = int.from_bytes(hashlib.sha256(seed.encode()).digest(), "big")
    cols, rows = 10, 9
    cell = min((x1 - x0) // cols, (y1 - y0) // rows)
    ox = x0 + ((x1 - x0) - cell * cols) // 2
    oy = y0 + ((y1 - y0) - cell * rows) // 2
    inset = max(1, cell // 8)
    for r in range(1, rows - 1):  # a clear row at the top and bottom, like a screen's margin
        for col in range(1, cols // 2):
            if (bits >> (r * 5 + col)) & 1:
                for cc in (col, cols - 1 - col):
                    c.rect(ox + cc * cell + inset, oy + r * cell + inset,
                           ox + (cc + 1) * cell - inset, oy + (r + 1) * cell - inset, LCD_INK)


def site_card() -> bytes:
    """The site-wide card: the wordmark over a row of five cartridges in the handheld colours."""
    c = Canvas(CARD_WIDTH, CARD_HEIGHT, PAGE)
    scale = 14
    c.bitmap((CARD_WIDTH - 59 * scale) // 2, 84, WORDMARK, scale, WORDMARK_COLOURS)
    unit, width, gap = 2, 196, 30
    left = (CARD_WIDTH - (len(SHELLS) * width + (len(SHELLS) - 1) * gap)) // 2
    top = 330
    for i, shell in enumerate(SHELLS):
        x = left + i * (width + gap)
        label = (x + 18, top + 50, x + width - 18, top + 50 + 144)
        cartridge(c, x, top, width, unit, shell, label)
        lcd_sprite(c, label, f"brew-retro card {i}")
    return c.png()


def game_card(cover: Optional[bytes], slug: str) -> bytes:
    """A game's card: its cover three times over as the label of a cartridge tinted from it,
    beside the wordmark and the handheld colours. A cover that cannot be read leaves a blank
    screen (and the slug's fallback colour), so one odd file never stops a build."""
    pixels = None
    if cover is not None:
        try:
            pixels = decode_png(cover)
        except PngError:
            pixels = None
    if is_grey_cart(slug):
        shell = GREY_SHELL
    else:
        shell = (shell_from_pixels(pixels[2]) if pixels else None) or fallback_shell(slug)
    c = Canvas(CARD_WIDTH, CARD_HEIGHT, PAGE)
    unit = 3
    label = (66 + 39, 36 + 75, 66 + 39 + 480, 36 + 75 + 432)  # 480 x 432: a 160 x 144 cover at 3x
    cartridge(c, 66, 36, 558, unit, shell, label)
    c.rect(*label, SCREEN)
    if pixels:
        w, h, rgba = pixels
        box_w, box_h = label[2] - label[0], label[3] - label[1]
        scale = min(box_w // w, box_h // h)
        if scale >= 1:
            c.picture(label[0] + (box_w - w * scale) // 2, label[1] + (box_h - h * scale) // 2, w, h, rgba, scale, SCREEN)
    right = (624 + CARD_WIDTH) // 2  # the middle of the space beside the cartridge
    scale = 8
    c.bitmap(right - 59 * scale // 2, 236, WORDMARK, scale, WORDMARK_COLOURS)
    size, gap = 30, 14
    x = right - (len(SHELLS) * size + (len(SHELLS) - 1) * gap) // 2
    for i, colour in enumerate(SHELLS):
        c.rect(x + i * (size + gap), 372, x + i * (size + gap) + size, 372 + size, colour)
    return c.png()


def game_card_for(site_dir: str, game: dict) -> bytes:
    """The card for a catalog entry, reading its cover from the site folder (never outside it)."""
    cover = None
    rel = game.get("cover")
    if isinstance(rel, str) and rel:
        path = os.path.join(site_dir, *rel.split("/"))
        if is_same_or_inside(path, site_dir) and os.path.isfile(path):
            with open(path, "rb") as f:
                cover = f.read()
    return game_card(cover, str(game.get("slug", "")))


def main() -> int:
    path = os.path.join(DEFAULT_SITE_DIR, *SITE_CARD.split("/"))
    with open(path, "wb") as f:
        f.write(site_card())
    print(f"wrote {SITE_CARD} ({CARD_WIDTH}x{CARD_HEIGHT})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
