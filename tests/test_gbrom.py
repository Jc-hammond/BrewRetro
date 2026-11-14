"""gbrom.py: ROM header parsing and the catalog acceptance rules."""

import hashlib
import unittest

from helpers import TempDirTestCase, make_rom, run_cli

import gbrom


def codes(issues):
    return {i.code for i in issues}


class ParseTests(unittest.TestCase):
    def test_valid_cgb_only(self):
        rom = make_rom(title=b"METEOR_MAYHEM")
        info = gbrom.parse_rom(rom, filename="x.gbc")
        self.assertTrue(info.accepted, info.errors)
        self.assertEqual(info.errors, [])
        self.assertEqual(info.warnings, [])
        self.assertEqual(info.title, "METEOR_MAYHEM")
        self.assertIsNone(info.manufacturer_code)
        self.assertEqual(info.cgb, "only")
        self.assertEqual(info.cgb_flag, 0xC0)
        self.assertEqual(info.size_bytes, 32768)
        self.assertEqual(info.sha256, hashlib.sha256(rom).hexdigest())
        self.assertTrue(info.logo_valid)
        self.assertEqual(info.cartridge_type_name, "ROM ONLY")
        self.assertFalse(info.has_battery)
        self.assertEqual(info.rom_size_from_header, 32768)
        self.assertEqual(info.ram_size_bytes, 0)
        self.assertEqual(info.header_checksum_stored, info.header_checksum_computed)
        self.assertEqual(info.global_checksum_stored, info.global_checksum_computed)

    def test_enhanced_and_battery_cart(self):
        rom = make_rom(size=128 * 1024, cgb=0x80, cart_type=0x1B, ram_code=0x03)
        info = gbrom.parse_rom(rom, filename="x.GBC")
        self.assertTrue(info.accepted, info.errors)
        self.assertEqual(info.cgb, "enhanced")
        self.assertEqual(info.rom_size_code, 0x02)
        self.assertEqual(info.cartridge_type_name, "MBC5+RAM+BATTERY")
        self.assertTrue(info.has_battery)
        self.assertEqual(info.ram_size_bytes, 32 * 1024)

    def test_full_15_char_title_is_not_split(self):
        info = gbrom.parse_rom(make_rom(title=b"MIDNIGHTCOURIER"))
        self.assertEqual(info.title, "MIDNIGHTCOURIER")
        self.assertIsNone(info.manufacturer_code)

    def test_manufacturer_code(self):
        info = gbrom.parse_rom(make_rom(title=b"SHORT\x00\x00\x00\x00\x00\x00ABCD"))
        self.assertEqual(info.title, "SHORT")
        self.assertEqual(info.manufacturer_code, "ABCD")

    def test_dmg_title_uses_16_bytes(self):
        rom = bytearray(make_rom(cgb=0x00, title=b"ABCDEFGHIJKLMNO"))
        info = gbrom.parse_rom(bytes(rom))
        self.assertTrue(info.title.startswith("ABCDEFGHIJKLMNO"))

    def test_bad_logo(self):
        info = gbrom.parse_rom(make_rom(logo=False))
        self.assertIn("logo", codes(info.errors))
        self.assertFalse(info.accepted)

    def test_bad_header_checksum(self):
        info = gbrom.parse_rom(make_rom(fix_header=False))
        self.assertIn("header_checksum", codes(info.errors))

    def test_not_cgb(self):
        info = gbrom.parse_rom(make_rom(cgb=0x00))
        self.assertIn("not_cgb", codes(info.errors))
        self.assertIsNone(info.cgb)

    def test_size_not_power_of_two(self):
        rom = make_rom(size=48 * 1024, rom_size_code=0x01)
        self.assertIn("file_size", codes(gbrom.parse_rom(rom).errors))

    def test_size_too_small_and_too_big(self):
        small = make_rom(size=16 * 1024, rom_size_code=0x00)
        self.assertIn("file_size", codes(gbrom.parse_rom(small).errors))
        big = make_rom(size=16 * 1024 * 1024, rom_size_code=0x09)
        self.assertIn("file_size", codes(gbrom.parse_rom(big).errors))

    def test_size_mismatch_with_header(self):
        rom = make_rom(size=64 * 1024, rom_size_code=0x00)
        self.assertIn("rom_size_mismatch", codes(gbrom.parse_rom(rom).errors))

    def test_unknown_rom_size_code(self):
        rom = make_rom(rom_size_code=0x52)
        self.assertIn("rom_size_code", codes(gbrom.parse_rom(rom).errors))

    def test_bad_extension(self):
        info = gbrom.parse_rom(make_rom(), filename="game.gb")
        self.assertEqual(codes(info.errors), {"extension"})

    def test_truncated_file(self):
        info = gbrom.parse_rom(b"\x00" * 100, filename="a.gbc")
        self.assertEqual(codes(info.errors), {"too_small"})

    def test_global_checksum_is_only_a_warning(self):
        info = gbrom.parse_rom(make_rom(fix_global=False), filename="a.gbc")
        self.assertTrue(info.accepted)
        self.assertEqual(codes(info.warnings), {"global_checksum"})

    def test_unknown_cart_type_and_ram_are_warnings(self):
        info = gbrom.parse_rom(make_rom(cart_type=0x77, ram_code=0x09))
        self.assertTrue(info.accepted)
        self.assertEqual(codes(info.warnings), {"cartridge_type", "ram_size_code"})


class CliTests(TempDirTestCase):
    def test_cli_exit_codes(self):
        good = self.write("good.gbc", make_rom())
        bad = self.write("bad.gbc", make_rom(cgb=0))
        self.assertEqual(run_cli(gbrom.main, [good])[0], 0)
        code, out, _ = run_cli(gbrom.main, [good, bad, "--json"])
        self.assertEqual(code, 1)
        self.assertIn('"accepted": false', out)


if __name__ == "__main__":
    unittest.main()
