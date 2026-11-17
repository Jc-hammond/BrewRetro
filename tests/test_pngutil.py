"""pngutil.py: reading PNG sizes, decoding and encoding PNGs, and generating placeholder covers."""

import struct
import unittest
import zlib

from helpers import make_png

from pngutil import PngError, decode_png, encode_png, encode_rgb, placeholder_cover, png_size


class PngSizeTests(unittest.TestCase):
    def test_reads_dimensions(self):
        self.assertEqual(png_size(make_png(160, 144)), (160, 144))
        self.assertEqual(png_size(make_png(3, 7)), (3, 7))

    def test_rejects_non_png(self):
        with self.assertRaises(PngError):
            png_size(b"GIF89a" + b"\x00" * 40)

    def test_rejects_short_file(self):
        with self.assertRaises(PngError):
            png_size(b"\x89PNG\r\n\x1a\n")

    def test_rejects_corrupt_ihdr(self):
        data = bytearray(make_png(160, 144))
        data[20] ^= 0xFF  # flip a width byte; CRC no longer matches
        with self.assertRaises(PngError):
            png_size(bytes(data))

    def test_rejects_missing_ihdr(self):
        body = b"\x00" * 13
        chunk = struct.pack(">I", 13) + b"tEXt" + body + struct.pack(">I", zlib.crc32(b"tEXt" + body))
        with self.assertRaises(PngError):
            png_size(b"\x89PNG\r\n\x1a\n" + chunk)


class PlaceholderTests(unittest.TestCase):
    def _decode(self, data):
        """Minimal decoder for our own output: returns the raw RGB rows."""
        pos, idat = 8, b""
        while pos < len(data):
            (length,) = struct.unpack(">I", data[pos:pos + 4])
            ctype = data[pos + 4:pos + 8]
            body = data[pos + 8:pos + 8 + length]
            (crc,) = struct.unpack(">I", data[pos + 8 + length:pos + 12 + length])
            self.assertEqual(zlib.crc32(ctype + body) & 0xFFFFFFFF, crc)
            if ctype == b"IDAT":
                idat += body
            pos += 12 + length
        raw = zlib.decompress(idat)
        self.assertEqual(len(raw), 144 * (1 + 160 * 3))
        return raw

    def test_valid_160x144_png(self):
        data = placeholder_cover("ab" * 32)
        self.assertEqual(png_size(data), (160, 144))
        raw = self._decode(data)
        stride = 1 + 160 * 3
        self.assertTrue(all(raw[y * stride] == 0 for y in range(144)))
        colours = {raw[y * stride + i:y * stride + i + 3] for y in range(144) for i in range(1, stride, 3)}
        self.assertGreater(len(colours), 10)  # a gradient plus blocks, not a flat fill

    def test_deterministic_and_distinct(self):
        a1 = placeholder_cover("12" * 32)
        a2 = placeholder_cover("12" * 32)
        b = placeholder_cover("9f" * 32)
        self.assertEqual(a1, a2)
        self.assertNotEqual(a1, b)

    def test_rejects_bad_hash(self):
        with self.assertRaises(ValueError):
            placeholder_cover("abc")


def chunk(kind: bytes, body: bytes) -> bytes:
    return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body) & 0xFFFFFFFF)


def paeth(a, b, c):
    p = a + b - c
    pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
    return a if pa <= pb and pa <= pc else (b if pb <= pc else c)


def filtered(line: bytes, prev: bytes, ftype: int, bpp: int) -> bytes:
    """One scanline written with PNG filter `ftype` (the encoder side of what decode_png undoes)."""
    out = bytearray([ftype])
    for i, x in enumerate(line):
        a = line[i - bpp] if i >= bpp else 0
        b = prev[i]
        c = prev[i - bpp] if i >= bpp else 0
        pred = (0, a, b, (a + b) >> 1, paeth(a, b, c))[ftype]
        out.append((x - pred) & 0xFF)
    return bytes(out)


def build_png(width, height, ctype, depth, lines, extra=b"", interlace=0, filters=(0,)):
    """A PNG from already-packed scanlines (for Adam7: the passes' scanlines in order, with
    their sizes in `lines` as (pass width, [lines]))."""
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[ctype]
    bpp = max(1, channels * depth // 8)
    raw = bytearray()
    groups = lines if interlace else [lines]
    n = 0
    for group in groups:
        prev = bytes(len(group[0])) if group else b""
        for line in group:
            raw += filtered(line, prev, filters[n % len(filters)], bpp)
            prev = line
            n += 1
    ihdr = struct.pack(">IIBBBBB", width, height, depth, ctype, 0, 0, interlace)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + extra + chunk(b"IDAT", zlib.compress(bytes(raw)))
            + chunk(b"IEND", b""))


def rgba_at(decoded, x, y):
    width, _, px = decoded
    at = (y * width + x) * 4
    return tuple(px[at:at + 4])


class DecodeTests(unittest.TestCase):
    def test_round_trips_our_own_encoders(self):
        rows = [[((x * 40) % 256, (y * 70) % 256, (x * y) % 256) for x in range(5)] for y in range(4)]
        for data in (encode_png(5, 4, rows), encode_rgb(5, 4, b"".join(bytes(c) for r in rows for c in r))):
            w, h, px = decode_png(data)
            self.assertEqual((w, h), (5, 4))
            self.assertEqual(rgba_at((w, h, px), 3, 2), rows[2][3] + (255,))

    def test_every_row_filter(self):
        lines = [bytes((x * 13 + y * 29 + i) % 256 for x in range(6) for i in range(4)) for y in range(6)]
        data = build_png(6, 6, 6, 8, lines, filters=(0, 1, 2, 3, 4))
        decoded = decode_png(data)
        for y in range(6):
            for x in range(6):
                self.assertEqual(rgba_at(decoded, x, y), tuple(lines[y][x * 4:x * 4 + 4]))

    def test_palette_with_transparency_and_low_bit_depths(self):
        plte = chunk(b"PLTE", bytes([255, 0, 0, 0, 255, 0, 0, 0, 255, 9, 9, 9]))
        trns = chunk(b"tRNS", bytes([0, 128]))
        # 2-bit indexes 0 1 2 3 0 in one row (packed high bits first).
        data = build_png(5, 1, 3, 2, [bytes([0b00011011, 0b00000000])], extra=plte + trns)
        decoded = decode_png(data)
        self.assertEqual([rgba_at(decoded, x, 0) for x in range(5)],
                         [(255, 0, 0, 0), (0, 255, 0, 128), (0, 0, 255, 255), (9, 9, 9, 255), (255, 0, 0, 0)])
        gray = decode_png(build_png(3, 1, 0, 1, [bytes([0b10100000])]))
        self.assertEqual([rgba_at(gray, x, 0) for x in range(3)], [(255, 255, 255, 255), (0, 0, 0, 255), (255, 255, 255, 255)])

    def test_sixteen_bit_and_grey_alpha(self):
        data = build_png(1, 1, 6, 16, [bytes([0x12, 0x34, 0x56, 0x78, 0x9A, 0xBC, 0xDE, 0xF0])])
        self.assertEqual(rgba_at(decode_png(data), 0, 0), (0x12, 0x56, 0x9A, 0xDE))
        data = build_png(2, 1, 4, 8, [bytes([10, 200, 30, 0])])
        self.assertEqual([rgba_at(decode_png(data), x, 0) for x in range(2)], [(10, 10, 10, 200), (30, 30, 30, 0)])

    def test_adam7_interlacing(self):
        w, h = 10, 9
        colour = lambda x, y: (x * 20, y * 25, (x + y) * 7)  # noqa: E731
        passes = ((0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8), (2, 0, 4, 4), (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2))
        groups = []
        for x0, y0, dx, dy in passes:
            xs, ys = range(x0, w, dx), range(y0, h, dy)
            if xs and ys:
                groups.append([b"".join(bytes(colour(x, y)) for x in xs) for y in ys])
        decoded = decode_png(build_png(w, h, 2, 8, groups, interlace=1, filters=(1, 2, 3, 4)))
        for y in range(h):
            for x in range(w):
                self.assertEqual(rgba_at(decoded, x, y), colour(x, y) + (255,), (x, y))

    def test_rejects_what_it_cannot_read(self):
        with self.assertRaises(PngError):
            decode_png(b"not a png")
        good = encode_png(2, 2, [[(1, 2, 3)] * 2] * 2)
        at = good.index(b"IDAT") + 4
        with self.assertRaises(PngError):
            decode_png(good[:at] + b"\x00\x01\x02" + good[at + 3:])  # corrupt deflate data
        with self.assertRaises(PngError):
            decode_png(build_png(2, 2, 2, 8, [bytes(6)]))  # one row of two: truncated
        with self.assertRaises(PngError):
            decode_png(build_png(2, 1, 3, 8, [bytes([0, 5])], extra=chunk(b"PLTE", bytes(3))))  # index past the palette


if __name__ == "__main__":
    unittest.main()
