"""Shared fixtures: synthetic ROMs, PNGs and throwaway site folders. Nothing here touches site/."""

import contextlib
import functools
import hashlib
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
from typing import Any, Dict, List, Optional, Tuple

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TOOLS = os.path.join(ROOT, "tools")
REAL_SITE = os.path.join(ROOT, "site")
if TOOLS not in sys.path:
    sys.path.insert(0, TOOLS)

import gbrom  # noqa: E402
from pngutil import encode_png  # noqa: E402


def make_rom(
    size: int = 32 * 1024,
    cgb: int = 0xC0,
    title: bytes = b"TESTGAME",
    cart_type: int = 0x00,
    ram_code: int = 0x00,
    rom_size_code: Optional[int] = None,
    seed: int = 1,
    logo: bool = True,
    fix_header: bool = True,
    fix_global: bool = True,
) -> bytes:
    """A synthetic ROM with a correct header (unless told otherwise). `seed` varies the body."""
    # The low byte repeats every 256 bytes, even for multi-megabyte fixtures.
    block = bytearray((i * 31 + seed * 97) & 0xFF for i in range(256))
    data = block * (size // 256)
    data.extend(block[:size % 256])
    if size >= gbrom.HEADER_END:
        data[0x100:0x104] = b"\x00\xC3\x50\x01"
        data[0x104:0x134] = gbrom.NINTENDO_LOGO if logo else bytes(48)
        data[0x134:0x143] = title[:15].ljust(15, b"\x00")
        data[0x143] = cgb
        data[0x144:0x147] = b"00\x00"
        data[0x147] = cart_type
        if rom_size_code is None:
            rom_size_code = max(0, (size // (32 * 1024)).bit_length() - 1)
        data[0x148] = rom_size_code
        data[0x149] = ram_code
        data[0x14A:0x14D] = b"\x01\x33\x00"
        data[0x14D] = gbrom.compute_header_checksum(bytes(data)) if fix_header else 0
        g = gbrom.compute_global_checksum(bytes(data))
        if not fix_global:
            g ^= 0x1234
        data[0x14E] = g >> 8
        data[0x14F] = g & 0xFF
    return bytes(data)


@functools.lru_cache(maxsize=16)
def make_png(width: int = 160, height: int = 144, colour: Tuple[int, int, int] = (40, 90, 160)) -> bytes:
    return encode_png(width, height, [[colour] * width for _ in range(height)])


def make_entry(slug: str, rom: bytes, **overrides: Any) -> Dict[str, Any]:
    """A valid catalog entry for `rom` at games/<slug>/, with any field overridden."""
    entry: Dict[str, Any] = {
        "slug": slug,
        "title": slug.replace("-", " ").title(),
        "description": "A test game.",
        "creator": {"name": "Tester", "url": "https://example.com/tester"},
        "tags": ["arcade"],
        "addedAt": "2026-11-01",
        "rom": {
            "path": f"games/{slug}/{slug}.gbc",
            "sizeBytes": len(rom),
            "sha256": hashlib.sha256(rom).hexdigest(),
            "cgb": "only" if rom[0x143] == 0xC0 else "enhanced",
        },
        "cover": f"games/{slug}/cover.png",
        "license": "MIT",
        "verifiedOnChromatic": False,
    }
    entry.update(overrides)
    return entry


def write_site(site_dir: str, games: List[Tuple[Dict[str, Any], bytes, bytes]]) -> None:
    """Create site_dir with games.json plus each game's ROM and cover."""
    os.makedirs(os.path.join(site_dir, "games"), exist_ok=True)
    for entry, rom, cover in games:
        d = os.path.join(site_dir, "games", entry["slug"])
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, f"{entry['slug']}.gbc"), "wb") as f:
            f.write(rom)
        with open(os.path.join(d, "cover.png"), "wb") as f:
            f.write(cover)
    write_catalog(site_dir, [g[0] for g in games])


def write_catalog(site_dir: str, entries: List[Any], version: Any = 1) -> None:
    with open(os.path.join(site_dir, "games.json"), "w", encoding="utf-8") as f:
        f.write(json.dumps({"version": version, "games": entries}, indent=2) + "\n")


def read_bytes(path: str) -> bytes:
    with open(path, "rb") as f:
        return f.read()


def run_cli(main, argv: List[str]) -> Tuple[int, str, str]:
    """Run a tool's main(argv); returns (exit code, stdout, stderr)."""
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        try:
            code = main(argv)
        except SystemExit as e:  # argparse errors
            code = e.code if isinstance(e.code, int) else 1
    return code, out.getvalue(), err.getvalue()


class TempDirTestCase(unittest.TestCase):
    """A fresh temporary folder per test, removed afterwards."""

    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="chub-test-")
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)

    def path(self, *parts: str) -> str:
        return os.path.join(self.tmp, *parts)

    def write(self, name: str, data: bytes) -> str:
        p = self.path(name)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "wb") as f:
            f.write(data)
        return p
