#!/usr/bin/env python3
"""Draw the home-screen app icons (PNG) from the same shapes as site/assets/img/icon.svg.

    python3 tools/make_icons.py        # rewrites the three PNGs under site/assets/img/

Phones need opaque PNG icons, which the SVG favicon cannot be: iOS ignores SVG for the home
screen, and Android masks icons to a circle or squircle. So the cartridge is drawn at 62% of the
canvas on a solid background, which keeps it inside every mask's safe zone (the middle 80%).
Run this again if icon.svg changes; the shapes below are that file's, on its 32-unit grid.
"""

import os
import struct
import zlib

from files import DEFAULT_SITE_DIR

GRID = 32
SCALE = 0.62
BACKGROUND = (0x12, 0x12, 0x15)
SHELL = (0x2F, 0x7F, 0xE0)
INK = (0x17, 0x17, 0x1C)
SCREEN = (0xC9, 0xE3, 0xC3)

# (colour, x0, y0, x1, y1) on the grid, painted in order.
RECTS = (
    (SHELL, 6, 2, 26, 30),
    (INK, 9, 6, 23, 18), (SCREEN, 11, 8, 21, 16),
    (INK, 9, 22, 15, 24), (INK, 11, 20, 13, 26),  # the D-pad
    (INK, 19, 23, 21, 25), (INK, 22, 20, 24, 22),  # B and A
)
SIZES = {"icon-192.png": 192, "icon-512.png": 512, "apple-touch-icon.png": 180}


def colour_at(x: float, y: float):
    """The icon's colour at a grid point; outside the cartridge it is the background."""
    if x - 22 > y - 2:  # above the cartridge's cut corner, the diagonal from (22, 2) to (26, 6)
        return BACKGROUND
    found = BACKGROUND
    for colour, x0, y0, x1, y1 in RECTS:
        if x0 <= x < x1 and y0 <= y < y1:
            found = colour
    return found


def png(size: int) -> bytes:
    span = GRID / SCALE  # grid units across the whole canvas
    offset = (span - GRID) / 2
    rows = bytearray()
    for py in range(size):
        rows.append(0)  # filter: none
        gy = (py + 0.5) * span / size - offset
        for px in range(size):
            rows.extend(colour_at((px + 0.5) * span / size - offset, gy))

    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    header = struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0)  # 8-bit RGB
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(bytes(rows), 9)) + chunk(b"IEND", b"")


def main() -> None:
    folder = os.path.join(DEFAULT_SITE_DIR, "assets", "img")
    for name, size in SIZES.items():
        with open(os.path.join(folder, name), "wb") as f:
            f.write(png(size))
        print(f"wrote {name} ({size}x{size})")


if __name__ == "__main__":
    main()
