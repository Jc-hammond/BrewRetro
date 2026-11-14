#!/usr/bin/env python3
"""Parse and validate a Game Boy / Game Boy Color ROM image.

Library use:

    from gbrom import parse_rom
    info = parse_rom(data, filename="game.gbc")
    if info.accepted: ...

Command line:

    python3 tools/gbrom.py path/to/game.gbc [--json]

Exit status is 0 when the ROM meets Chromatic Hub's acceptance rules, 1 otherwise.
"""

import argparse
import hashlib
import json
import os
import sys
from dataclasses import asdict, dataclass, field
from typing import Dict, List, Optional, Tuple

HEADER_END = 0x150  # first byte after the cartridge header

# Also in site/_worker.js and site/assets/js/romcheck.js (NINTENDO_LOGO).
NINTENDO_LOGO = bytes.fromhex(
    "CEED6666CC0D000B03730083000C000D"
    "0008111F8889000EDCCC6EE6DDDDD999"
    "BBBB67636E0EECCCDDDC999FBBB9333E"
)

# Cartridge type byte (0x147) -> (readable name, has battery-backed storage)
CARTRIDGE_TYPES: Dict[int, Tuple[str, bool]] = {
    0x00: ("ROM ONLY", False),
    0x01: ("MBC1", False),
    0x02: ("MBC1+RAM", False),
    0x03: ("MBC1+RAM+BATTERY", True),
    0x05: ("MBC2", False),
    0x06: ("MBC2+BATTERY", True),
    0x08: ("ROM+RAM", False),
    0x09: ("ROM+RAM+BATTERY", True),
    0x0B: ("MMM01", False),
    0x0C: ("MMM01+RAM", False),
    0x0D: ("MMM01+RAM+BATTERY", True),
    0x0F: ("MBC3+TIMER+BATTERY", True),
    0x10: ("MBC3+TIMER+RAM+BATTERY", True),
    0x11: ("MBC3", False),
    0x12: ("MBC3+RAM", False),
    0x13: ("MBC3+RAM+BATTERY", True),
    0x19: ("MBC5", False),
    0x1A: ("MBC5+RAM", False),
    0x1B: ("MBC5+RAM+BATTERY", True),
    0x1C: ("MBC5+RUMBLE", False),
    0x1D: ("MBC5+RUMBLE+RAM", False),
    0x1E: ("MBC5+RUMBLE+RAM+BATTERY", True),
    0x20: ("MBC6", False),
    0x22: ("MBC7+SENSOR+RUMBLE+RAM+BATTERY", True),
    0xFC: ("POCKET CAMERA", False),
    0xFD: ("BANDAI TAMA5", False),
    0xFE: ("HuC3", False),
    0xFF: ("HuC1+RAM+BATTERY", True),
}

# RAM size byte (0x149) -> bytes of external cartridge RAM
RAM_SIZES: Dict[int, int] = {
    0x00: 0,
    0x01: 2 * 1024,  # unofficial / unused
    0x02: 8 * 1024,
    0x03: 32 * 1024,
    0x04: 128 * 1024,
    0x05: 64 * 1024,
}

# Catalog limits, looser than the 2 MiB upload limit in rules.py.
MIN_ROM_BYTES = 32 * 1024
MAX_ROM_BYTES = 8 * 1024 * 1024
ACCEPTED_EXTENSION = ".gbc"


@dataclass
class Issue:
    """A single problem found in a ROM. `code` is stable; `message` is for people."""

    code: str
    message: str


@dataclass
class RomInfo:
    size_bytes: int
    sha256: str
    title: str = ""
    manufacturer_code: Optional[str] = None
    cgb_flag: Optional[int] = None
    cgb: Optional[str] = None  # "only" | "enhanced" | None (not a Color game)
    cartridge_type: Optional[int] = None
    cartridge_type_name: Optional[str] = None
    has_battery: bool = False
    rom_size_code: Optional[int] = None
    rom_size_from_header: Optional[int] = None
    ram_size_code: Optional[int] = None
    ram_size_bytes: Optional[int] = None
    logo_valid: bool = False
    header_checksum_stored: Optional[int] = None
    header_checksum_computed: Optional[int] = None
    global_checksum_stored: Optional[int] = None
    global_checksum_computed: Optional[int] = None
    errors: List[Issue] = field(default_factory=list)
    warnings: List[Issue] = field(default_factory=list)

    @property
    def accepted(self) -> bool:
        """True when the ROM meets every catalog acceptance rule."""
        return not self.errors

    def to_dict(self) -> dict:
        d = asdict(self)
        d["accepted"] = self.accepted
        return d


def compute_header_checksum(data: bytes) -> int:
    """The checksum the boot ROM verifies, over 0x134-0x14C."""
    x = 0
    for b in data[0x134:0x14D]:
        x = (x - b - 1) & 0xFF
    return x


def compute_global_checksum(data: bytes) -> int:
    """16-bit sum of every byte except the two global checksum bytes."""
    return (sum(data) - data[0x14E] - data[0x14F]) & 0xFFFF


def rom_size_for_code(code: int) -> Optional[int]:
    """Bytes of ROM declared by header byte 0x148, or None for unknown codes."""
    if 0x00 <= code <= 0x08:
        return MIN_ROM_BYTES << code
    return None


def _is_power_of_two(n: int) -> bool:
    return n > 0 and (n & (n - 1)) == 0


def _decode_ascii(raw: bytes) -> str:
    raw = raw.split(b"\x00", 1)[0]
    return "".join(chr(b) if 0x20 <= b < 0x7F else "?" for b in raw).rstrip()


def _parse_title(data: bytes, cgb_flag: int) -> Tuple[str, Optional[str]]:
    """Return (title, manufacturer code).

    Pre-CGB carts use 16 title bytes (0x134-0x143). Colour carts use 0x143 as the CGB flag,
    leaving 15 bytes; later carts shrink the title to 11 bytes and put a 4-character
    manufacturer code at 0x13F-0x142. We only read a manufacturer code when the title ends
    (a NUL) inside the first 11 bytes and the 4 bytes look like an uppercase code, so a
    full 15-character title is never split.
    """
    if cgb_flag in (0x80, 0xC0):
        area = data[0x134:0x143]
        code = area[11:15]
        if (
            b"\x00" in area[:11]
            and all(0x30 <= b <= 0x39 or 0x41 <= b <= 0x5A for b in code)
        ):
            return _decode_ascii(area[:11]), code.decode("ascii")
        return _decode_ascii(area), None
    return _decode_ascii(data[0x134:0x144]), None


def parse_rom(data: bytes, filename: Optional[str] = None) -> RomInfo:
    """Parse a ROM image and check it against the catalog acceptance rules.

    `filename`, when given, is used only for the extension rule.
    """
    info = RomInfo(size_bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
    err = info.errors.append
    warn = info.warnings.append

    if filename is not None and os.path.splitext(filename)[1].lower() != ACCEPTED_EXTENSION:
        err(Issue("extension", f"file name must end in {ACCEPTED_EXTENSION}: {os.path.basename(filename)}"))

    if len(data) < HEADER_END:
        err(Issue("too_small", f"file is {len(data)} bytes, too small to hold a cartridge header"))
        return info

    # Nintendo logo
    info.logo_valid = data[0x104:0x134] == NINTENDO_LOGO
    if not info.logo_valid:
        err(Issue("logo", "Nintendo logo bytes at 0x104-0x133 are wrong; real hardware will not boot it"))

    # CGB flag and title
    info.cgb_flag = data[0x143]
    if info.cgb_flag == 0xC0:
        info.cgb = "only"
    elif info.cgb_flag == 0x80:
        info.cgb = "enhanced"
    else:
        err(Issue("not_cgb", f"CGB flag at 0x143 is 0x{info.cgb_flag:02X}; a Game Boy Color game needs 0x80 or 0xC0"))
    info.title, info.manufacturer_code = _parse_title(data, info.cgb_flag)

    # Cartridge type
    info.cartridge_type = data[0x147]
    known = CARTRIDGE_TYPES.get(info.cartridge_type)
    if known:
        info.cartridge_type_name, info.has_battery = known
    else:
        info.cartridge_type_name = f"unknown (0x{info.cartridge_type:02X})"
        warn(Issue("cartridge_type", f"unknown cartridge type 0x{info.cartridge_type:02X} at 0x147"))

    # ROM size: header code vs actual length
    info.rom_size_code = data[0x148]
    info.rom_size_from_header = rom_size_for_code(info.rom_size_code)
    n = len(data)
    if not (_is_power_of_two(n) and MIN_ROM_BYTES <= n <= MAX_ROM_BYTES):
        err(Issue("file_size", f"file is {n} bytes; it must be a power of two from 32 KiB to 8 MiB"))
    if info.rom_size_from_header is None:
        err(Issue("rom_size_code", f"unknown ROM size code 0x{info.rom_size_code:02X} at 0x148"))
    elif info.rom_size_from_header != n:
        err(Issue(
            "rom_size_mismatch",
            f"header says {info.rom_size_from_header} bytes (code 0x{info.rom_size_code:02X}) but file is {n} bytes",
        ))

    # RAM size
    info.ram_size_code = data[0x149]
    info.ram_size_bytes = RAM_SIZES.get(info.ram_size_code)
    if info.ram_size_bytes is None:
        warn(Issue("ram_size_code", f"unknown RAM size code 0x{info.ram_size_code:02X} at 0x149"))

    # Header checksum (the boot ROM refuses to start on a mismatch)
    info.header_checksum_stored = data[0x14D]
    info.header_checksum_computed = compute_header_checksum(data)
    if info.header_checksum_stored != info.header_checksum_computed:
        err(Issue(
            "header_checksum",
            f"header checksum at 0x14D is 0x{info.header_checksum_stored:02X}, "
            f"computed 0x{info.header_checksum_computed:02X}",
        ))

    # Global checksum (not checked by hardware; homebrew often leaves it wrong)
    info.global_checksum_stored = (data[0x14E] << 8) | data[0x14F]
    info.global_checksum_computed = compute_global_checksum(data)
    if info.global_checksum_stored != info.global_checksum_computed:
        warn(Issue(
            "global_checksum",
            f"global checksum at 0x14E is 0x{info.global_checksum_stored:04X}, "
            f"computed 0x{info.global_checksum_computed:04X} (hardware ignores this)",
        ))

    return info


def parse_rom_file(path: str) -> RomInfo:
    with open(path, "rb") as f:
        data = f.read()
    return parse_rom(data, filename=path)


def format_report(info: RomInfo, label: str) -> str:
    lines = [f"{label}: {'ACCEPTED' if info.accepted else 'REJECTED'}"]
    lines.append(f"  size      {info.size_bytes} bytes")
    lines.append(f"  sha256    {info.sha256}")
    if info.cgb_flag is not None:
        lines.append(f"  title     {info.title!r}" + (f" (maker {info.manufacturer_code})" if info.manufacturer_code else ""))
        lines.append(f"  colour    {info.cgb or 'not a Color game'} (0x{info.cgb_flag:02X})")
        lines.append(f"  cartridge {info.cartridge_type_name}" + (", battery saves" if info.has_battery else ""))
        lines.append(f"  RAM       {info.ram_size_bytes if info.ram_size_bytes is not None else '?'} bytes")
    for i in info.errors:
        lines.append(f"  error: {i.message}")
    for i in info.warnings:
        lines.append(f"  warning: {i.message}")
    return "\n".join(lines)


def parse_args(argv: Optional[List[str]]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Inspect Game Boy Color ROMs and check them against Chromatic Hub's acceptance "
        "rules (valid logo and header checksum, CGB flag 0x80/0xC0, power-of-two size 32 KiB-8 MiB "
        "matching the header, .gbc extension).",
    )
    parser.add_argument("roms", nargs="+", metavar="ROM", help="ROM file(s) to inspect")
    parser.add_argument("--json", action="store_true", help="print the report as JSON")
    return parser.parse_args(argv)


def main(argv: Optional[List[str]] = None) -> int:
    args = parse_args(argv)
    results = []
    ok = True
    for path in args.roms:
        try:
            info = parse_rom_file(path)
        except OSError as e:
            print(f"{path}: cannot read: {e}", file=sys.stderr)
            ok = False
            continue
        ok = ok and info.accepted
        if args.json:
            results.append({"path": path, **info.to_dict()})
        else:
            print(format_report(info, path))
    if args.json:
        print(json.dumps(results, indent=2))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
