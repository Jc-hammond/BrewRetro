"""pngutil.py: reading PNG sizes and generating placeholder covers."""

import struct
import unittest
import zlib

from helpers import make_png

from pngutil import PngError, placeholder_cover, png_size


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


if __name__ == "__main__":
    unittest.main()
