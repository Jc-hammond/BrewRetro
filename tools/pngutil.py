"""Tiny PNG helpers using only the standard library.

- `png_size(data)` reads width and height from the IHDR chunk.
- `encode_png(width, height, rows)` writes an 8-bit RGB PNG.
- `encode_rgb(width, height, pixels)` does the same from packed RGB bytes (fast for big images).
- `decode_png(data)` reads any standard PNG into packed RGBA bytes (the link-preview cards).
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


def encode_rgb(width: int, height: int, pixels: bytes) -> bytes:
    """Encode packed RGB bytes (width * height * 3, rows top to bottom) as an 8-bit truecolour PNG."""
    stride = width * 3
    if len(pixels) != stride * height:
        raise ValueError("pixels do not match width x height")
    raw = bytearray()
    for y in range(height):
        raw.append(0)  # filter type: none
        raw += pixels[y * stride:(y + 1) * stride]
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return PNG_SIGNATURE + _chunk(b"IHDR", ihdr) + _chunk(b"IDAT", zlib.compress(bytes(raw), 9)) + _chunk(b"IEND", b"")


# Decoding. Covers come from the upload page (8-bit RGBA) or from the owner's own tools (any
# PNG), so every standard colour type, bit depth and Adam7 interlacing is read.
_CHANNELS = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}  # colour type -> samples per pixel
_ADAM7 = ((0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8), (2, 0, 4, 4), (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2))


def _paeth(a: int, b: int, c: int) -> int:
    p = a + b - c
    pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    return b if pb <= pc else c


def _unfilter(data: bytes, pos: int, width: int, height: int, bits_pp: int) -> Tuple[List[bytes], int]:
    """Undo the per-row filters of one (sub)image starting at data[pos]. Returns (rows, next pos)."""
    stride = (width * bits_pp + 7) // 8
    bpp = max(1, bits_pp // 8)
    prev = bytearray(stride)
    rows = []
    for _ in range(height):
        if pos + 1 + stride > len(data):
            raise PngError("PNG image data is truncated")
        ftype = data[pos]
        line = bytearray(data[pos + 1:pos + 1 + stride])
        pos += 1 + stride
        if ftype == 1:
            for i in range(bpp, stride):
                line[i] = (line[i] + line[i - bpp]) & 0xFF
        elif ftype == 2:
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 0xFF
        elif ftype == 3:
            for i in range(stride):
                left = line[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + ((left + prev[i]) >> 1)) & 0xFF
        elif ftype == 4:
            for i in range(stride):
                left = line[i - bpp] if i >= bpp else 0
                up_left = prev[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + _paeth(left, prev[i], up_left)) & 0xFF
        elif ftype != 0:
            raise PngError(f"PNG uses an unknown row filter ({ftype})")
        rows.append(bytes(line))
        prev = line
    return rows, pos


def _samples(line: bytes, count: int, depth: int) -> List[int]:
    """The first `count` samples of a row as plain numbers; 16-bit samples keep their high byte."""
    if depth == 8:
        return list(line[:count])
    if depth == 16:
        return [line[2 * i] for i in range(count)]  # the high byte is the 8-bit value
    per_byte = 8 // depth
    mask = (1 << depth) - 1
    return [(line[i // per_byte] >> (8 - depth * (i % per_byte + 1))) & mask for i in range(count)]


def decode_png(data: bytes) -> Tuple[int, int, bytes]:
    """Read a PNG into (width, height, packed RGBA bytes). Raises PngError when it cannot."""
    width, height = png_size(data)
    depth, ctype, _, _, interlace = struct.unpack(">BBBBB", data[24:29])
    if ctype not in _CHANNELS or depth not in (1, 2, 4, 8, 16) or interlace not in (0, 1):
        raise PngError("PNG uses an unsupported format")
    if width * height > 16_000_000:
        raise PngError("PNG is too large to read")
    palette, trns, idat = b"", b"", bytearray()
    pos = 8
    while pos + 8 <= len(data):
        length, kind = struct.unpack(">I4s", data[pos:pos + 8])
        body = data[pos + 8:pos + 8 + length]
        if kind == b"PLTE":
            palette = body
        elif kind == b"tRNS":
            trns = body
        elif kind == b"IDAT":
            idat += body
        elif kind == b"IEND":
            break
        pos += 12 + length
    try:
        raw = zlib.decompress(bytes(idat))
    except zlib.error as e:
        raise PngError(f"PNG image data is corrupt ({e})") from None
    channels = _CHANNELS[ctype]
    bits_pp = channels * depth
    passes = _ADAM7 if interlace else ((0, 0, 1, 1),)
    out = bytearray(width * height * 4)
    pos = 0
    for x0, y0, dx, dy in passes:
        pw = (width - x0 + dx - 1) // dx
        ph = (height - y0 + dy - 1) // dy
        if pw <= 0 or ph <= 0:
            continue
        rows, pos = _unfilter(raw, pos, pw, ph, bits_pp)
        for j, line in enumerate(rows):
            s = _samples(line, pw * channels, depth)
            y = y0 + j * dy
            for i in range(pw):
                v = s[i * channels:(i + 1) * channels]
                if ctype == 3:
                    k = v[0]
                    if 3 * k + 3 > len(palette):
                        raise PngError("PNG palette index out of range")
                    rgba = (palette[3 * k], palette[3 * k + 1], palette[3 * k + 2], trns[k] if k < len(trns) else 255)
                elif ctype == 0:
                    g = v[0] * 255 // ((1 << depth) - 1) if depth < 8 else v[0]
                    rgba = (g, g, g, 255)
                elif ctype == 4:
                    rgba = (v[0], v[0], v[0], v[1])
                elif ctype == 2:
                    rgba = (v[0], v[1], v[2], 255)
                else:
                    rgba = (v[0], v[1], v[2], v[3])
                at = ((y * width) + x0 + i * dx) * 4
                out[at:at + 4] = bytes(rgba)
    return width, height, bytes(out)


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
