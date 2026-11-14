"""Tiny PNG helpers using only the standard library.

- `png_size(data)` reads width and height from the IHDR chunk.
- `encode_png(width, height, rows)` writes an 8-bit RGB PNG.
- `placeholder_cover(sha256_hex)` makes a deterministic 160x144 cover from a ROM hash.
"""

import colorsys
import struct
import zlib
from typing import List, Sequence, Tuple

from rules import COVER_HEIGHT, COVER_WIDTH

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"

RGB = Tuple[int, int, int]


class PngError(ValueError):
    """Raised when bytes are not a readable PNG."""


def png_size(data: bytes) -> Tuple[int, int]:
    """Return (width, height) from a PNG's IHDR chunk, checking signature and CRC."""
    if len(data) < 33 or data[:8] != PNG_SIGNATURE:
        raise PngError("not a PNG file (bad signature)")
    length, ctype = struct.unpack(">I4s", data[8:16])
    if ctype != b"IHDR" or length != 13:
        raise PngError("PNG does not start with a valid IHDR chunk")
    body = data[16:29]
    (crc,) = struct.unpack(">I", data[29:33])
    if zlib.crc32(ctype + body) & 0xFFFFFFFF != crc:
        raise PngError("PNG IHDR chunk is corrupt (CRC mismatch)")
    width, height = struct.unpack(">II", body[:8])
    if width == 0 or height == 0:
        raise PngError("PNG has zero width or height")
    return width, height


def _chunk(ctype: bytes, body: bytes) -> bytes:
    return (
        struct.pack(">I", len(body))
        + ctype
        + body
        + struct.pack(">I", zlib.crc32(ctype + body) & 0xFFFFFFFF)
    )


def encode_png(width: int, height: int, rows: Sequence[Sequence[RGB]]) -> bytes:
    """Encode `rows` (height rows of width RGB tuples) as an 8-bit truecolour PNG."""
    if len(rows) != height or any(len(r) != width for r in rows):
        raise ValueError("rows do not match width x height")
    raw = bytearray()
    for row in rows:
        raw.append(0)  # filter type: none
        for r, g, b in row:
            raw += bytes((r, g, b))
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return PNG_SIGNATURE + _chunk(b"IHDR", ihdr) + _chunk(b"IDAT", zlib.compress(bytes(raw), 9)) + _chunk(b"IEND", b"")


def _hsl(h: float, s: float, l: float) -> RGB:
    r, g, b = colorsys.hls_to_rgb(h % 1.0, l, s)
    return (round(r * 255), round(g * 255), round(b * 255))


def _mix(a: RGB, b: RGB, t: float) -> RGB:
    return (
        round(a[0] + (b[0] - a[0]) * t),
        round(a[1] + (b[1] - a[1]) * t),
        round(a[2] + (b[2] - a[2]) * t),
    )


def placeholder_cover(sha256_hex: str) -> bytes:
    """A 160x144 PNG: a two-tone vertical gradient with a mirrored block pattern on top.

    Colours and the pattern come from the hash, so the same ROM always gets the same cover
    and different ROMs get visibly different ones.
    """
    seed = bytes.fromhex(sha256_hex)
    if len(seed) != 32:
        raise ValueError("expected a 64-character SHA-256 hex digest")
    hue = seed[0] / 255.0
    top = _hsl(hue, 0.55, 0.30)
    bottom = _hsl(hue + 0.08, 0.60, 0.16)
    accent = _hsl(hue + 0.35 + (seed[1] / 255.0) * 0.3, 0.70, 0.62)
    accent_dark = _mix(accent, bottom, 0.45)

    # 10 x 9 grid of 16px cells; columns 5-9 mirror 0-4 so the shape looks like a sprite.
    cell = 16
    cols, rows_n = COVER_WIDTH // cell, COVER_HEIGHT // cell
    bits = int.from_bytes(seed[2:], "big")
    on: List[List[bool]] = []
    for r in range(rows_n):
        half = []
        for c in range(cols // 2):
            half.append(bool((bits >> (r * 5 + c)) & 1))
        on.append(half + half[::-1])

    rows: List[List[RGB]] = []
    for y in range(COVER_HEIGHT):
        bg = _mix(top, bottom, y / (COVER_HEIGHT - 1))
        cy, iy = divmod(y, cell)
        row: List[RGB] = []
        for x in range(COVER_WIDTH):
            cx, ix = divmod(x, cell)
            if on[cy][cx] and 2 <= ix < cell - 2 and 2 <= iy < cell - 2:
                # inset block with a darker lower-right edge for a little depth
                row.append(accent_dark if ix >= cell - 4 or iy >= cell - 4 else accent)
            else:
                row.append(bg)
        rows.append(row)
    return encode_png(COVER_WIDTH, COVER_HEIGHT, rows)
