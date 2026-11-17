#!/usr/bin/env python3
"""Add a Game Boy Color ROM to the Brew Retro catalog.

Example:

    python3 tools/add_game.py ~/Downloads/star-hopper.gbc \\
        --title "Star Hopper" \\
        --description "Hop between asteroids and collect every star before the fuel runs out." \\
        --creator "Ada Example" --creator-url https://github.com/ada \\
        --tags arcade,platformer --license MIT --dry-run

It checks everything first, then copies the ROM to site/games/<slug>/<slug>.gbc, writes
site/games/<slug>/cover.png (your --cover, or a generated placeholder), and inserts the entry at
the top of site/games.json. Nothing is written with --dry-run or when any check fails.
"""

import argparse
import datetime
import json
import os
import re
import shutil
import sys
import unicodedata
from dataclasses import dataclass
from typing import Any, Dict, List, Optional

import gbrom
from catalog import CatalogError, catalog_path, find_index, insert_first_entry, load_games, read_catalog_text, replace_entry
from files import DEFAULT_SITE_DIR, atomic_write_bytes, atomic_write_text
from pngutil import placeholder_cover
from rules import SLUG_MAX, SLUG_RE, TAGS
from validate import check_cover_bytes, validate_fields


class AddError(Exception):
    """The game cannot be added; the message lists every problem found."""


def slugify(title: str) -> str:
    """'Star Hopper: Deluxe!' -> 'star-hopper-deluxe' (ASCII, at most 48 chars)."""
    s = unicodedata.normalize("NFKD", title).encode("ascii", "ignore").decode("ascii").lower()
    s = re.sub(r"[^a-z0-9]+", "-", s).strip("-")
    if len(s) > SLUG_MAX:
        s = s[:SLUG_MAX]
        if "-" in s:
            s = s[: s.rfind("-")]
        s = s.strip("-")
    return s


@dataclass
class GameFields:
    """Everything a catalog entry needs besides the ROM facts. Shared by add_game and review."""

    title: str
    description: str
    creator: str
    tags: List[str]
    added_at: str
    creator_url: Optional[str] = None
    slug: Optional[str] = None
    source_url: Optional[str] = None
    license: Optional[str] = None
    concept: Optional[str] = None
    controls: Optional[str] = None
    verified: bool = False
    updated_at: Optional[str] = None  # only for an update of a live game (plan_update)


def fields_from_meta(meta: Dict[str, Any], added_at: str, slug: Optional[str]) -> GameFields:
    """The fields of an approved submission, from submission.check_meta's cleaned values."""
    return GameFields(
        title=meta["title"], description=meta["description"], creator=meta["creatorName"],
        tags=meta["tags"], added_at=added_at, creator_url=meta.get("creatorUrl"), slug=slug,
        source_url=meta.get("sourceUrl"), license=meta.get("license"), concept=meta.get("concept"),
        controls=meta.get("controls"), verified=meta["verifiedOnChromatic"],
    )


def build_entry(fields: GameFields, slug: str, info: gbrom.RomInfo) -> Dict[str, Any]:
    """Entry with keys in the same order as the seeded catalog."""
    creator: Dict[str, Any] = {"name": fields.creator.strip()}
    if fields.creator_url:
        creator["url"] = fields.creator_url.strip()
    tags = [t.strip().lower() for t in fields.tags if t.strip()]
    entry: Dict[str, Any] = {
        "slug": slug,
        "title": fields.title.strip(),
        "description": fields.description.strip(),
    }
    if fields.controls and fields.controls.strip():
        entry["controls"] = fields.controls.strip()
    entry["creator"] = creator
    entry["tags"] = tags
    entry["addedAt"] = fields.added_at
    if fields.updated_at:
        entry["updatedAt"] = fields.updated_at
    entry["rom"] = {
        "path": f"games/{slug}/{slug}.gbc",
        "sizeBytes": info.size_bytes,
        "sha256": info.sha256,
        "cgb": info.cgb,
    }
    entry["cover"] = f"games/{slug}/cover.png"
    if fields.source_url:
        entry["sourceUrl"] = fields.source_url.strip()
    if fields.license:
        entry["license"] = fields.license.strip()
    entry["verifiedOnChromatic"] = bool(fields.verified)
    if fields.concept:
        entry["concept"] = fields.concept.strip()
    return entry


def plan_game(site_dir: str, fields: GameFields, rom_bytes: bytes, rom_filename: str,
              cover_bytes: Optional[bytes], cover_source: str = "") -> Dict[str, Any]:
    """Run every check on in-memory ROM/cover bytes. Returns what to write; raises AddError
    listing all problems. `cover_bytes=None` generates the placeholder cover."""
    problems: List[str] = []

    info = gbrom.parse_rom(rom_bytes, filename=rom_filename)
    problems += [f"ROM rejected: {i.message}" for i in info.errors]

    if cover_bytes is not None:
        msg = check_cover_bytes(cover_bytes)
        if msg:
            problems.append(msg)
    else:
        cover_bytes = placeholder_cover(info.sha256)
        cover_source = "generated placeholder"

    slug = fields.slug if fields.slug is not None else slugify(fields.title)
    if not slug:
        problems.append("could not derive a slug from the title; pass --slug")
    entry = build_entry(fields, slug, info)
    if info.cgb is None:
        entry["rom"]["cgb"] = None  # already reported as a ROM error
    errors, _ = validate_fields(entry)
    problems += [e for e in errors if not e.startswith("rom.cgb")]

    try:
        text = read_catalog_text(site_dir)
        games = load_games(text)
    except CatalogError as e:
        raise AddError(str(e))
    for g in games:
        if not isinstance(g, dict):
            continue
        if g.get("slug") == slug:
            problems.append(f"slug {slug!r} is already in the catalog; pass a different --slug")
        rom = g.get("rom") if isinstance(g.get("rom"), dict) else {}
        if rom.get("sha256") == info.sha256:
            problems.append(f"this ROM is already in the catalog as {g.get('slug')!r}")
    game_dir = os.path.join(site_dir, "games", slug) if slug and SLUG_RE.match(slug) else None
    if game_dir and os.path.exists(game_dir) and not any(p.startswith("slug ") for p in problems):
        problems.append(f"{os.path.relpath(game_dir)} already exists; remove it or pick another --slug")

    if problems:
        raise AddError("\n".join(f"  - {p}" for p in problems))

    new_text = insert_first_entry(text, entry)
    return {
        "entry": entry,
        "info": info,
        "rom_bytes": rom_bytes,
        "cover_bytes": cover_bytes,
        "cover_source": cover_source,
        "game_dir": game_dir,
        "catalog_text": new_text,
    }


def plan_update(site_dir: str, fields: GameFields, slug: str, rom_bytes: bytes,
                cover_bytes: bytes) -> Dict[str, Any]:
    """An approved update of the live game `slug` (review.py approve and the local publish route;
    the worker's publishUpdate): every check first, then what to write. The entry is replaced in
    place with `fields` (fields.updated_at set), keeping its slug and addedAt; the ROM and cover
    are written over the old ones, and old files under other names in the game's folder go.
    Raises AddError listing all problems."""
    problems: List[str] = []
    info = gbrom.parse_rom(rom_bytes, filename="rom.gbc")
    problems += [f"ROM rejected: {i.message}" for i in info.errors]
    msg = check_cover_bytes(cover_bytes)
    if msg:
        problems.append(msg)
    try:
        text = read_catalog_text(site_dir)
        games = load_games(text)
    except CatalogError as e:
        raise AddError(str(e))
    index = find_index(games, slug)
    if index is None:
        raise AddError(f"{slug!r} is not in the catalog any more, so there is nothing to update")
    old = games[index]
    added_at = old.get("addedAt")
    if not isinstance(added_at, str):
        raise AddError(f"the catalog entry for {slug!r} has no addedAt")
    fields.added_at = added_at
    if not fields.updated_at:
        problems.append("an update needs the date it is published (updatedAt)")
    entry = build_entry(fields, slug, info)
    errors, _ = validate_fields(entry)
    problems += errors
    for g in games:
        rom = g.get("rom") if isinstance(g, dict) and isinstance(g.get("rom"), dict) else {}
        if rom.get("sha256") == info.sha256:
            problems.append(f"this ROM is already in the catalog as {g.get('slug')!r}")
    if problems:
        raise AddError("\n".join(f"  - {p}" for p in problems))

    game_dir = os.path.join(site_dir, "games", slug)
    keep = {f"games/{slug}/{slug}.gbc", f"games/{slug}/cover.png"}
    remove = []
    for rel in (old.get("rom", {}).get("path") if isinstance(old.get("rom"), dict) else None, old.get("cover")):
        if isinstance(rel, str) and rel.startswith(f"games/{slug}/") and rel not in keep and ".." not in rel.split("/"):
            full = os.path.join(site_dir, *rel.split("/"))
            if os.path.isfile(full) and full not in remove:
                remove.append(full)
    return {
        "entry": entry,
        "old": old,
        "info": info,
        "rom_bytes": rom_bytes,
        "cover_bytes": cover_bytes,
        "game_dir": game_dir,
        "remove": remove,
        "catalog_text": replace_entry(text, index, entry),
    }


def apply_update(p: Dict[str, Any], site_dir: str) -> None:
    """Write a plan_update: the new ROM and cover, the catalog, then the old files that go."""
    slug = p["entry"]["slug"]
    os.makedirs(p["game_dir"], exist_ok=True)
    atomic_write_bytes(os.path.join(p["game_dir"], f"{slug}.gbc"), p["rom_bytes"])
    atomic_write_bytes(os.path.join(p["game_dir"], "cover.png"), p["cover_bytes"])
    atomic_write_text(catalog_path(site_dir), p["catalog_text"])
    for full in p["remove"]:
        os.remove(full)


def plan(args: argparse.Namespace) -> Dict[str, Any]:
    """Read the files named on the command line, then run plan_game."""
    try:
        with open(args.rom, "rb") as f:
            rom_bytes = f.read()
    except OSError as e:
        raise AddError(f"cannot read ROM: {e}")
    cover_bytes: Optional[bytes] = None
    if args.cover:
        try:
            with open(args.cover, "rb") as f:
                cover_bytes = f.read()
        except OSError as e:
            raise AddError(f"cannot read cover: {e}")
    fields = GameFields(
        title=args.title, description=args.description, creator=args.creator,
        tags=args.tags.split(","), added_at=args.added_at, creator_url=args.creator_url,
        slug=args.slug, source_url=args.source_url, license=args.license, concept=args.concept,
        controls=args.controls, verified=args.verified,
    )
    return plan_game(args.site_dir, fields, rom_bytes, args.rom, cover_bytes, args.cover or "")


def apply(p: Dict[str, Any], site_dir: str) -> None:
    slug = p["entry"]["slug"]
    game_dir = p["game_dir"]
    os.makedirs(game_dir)
    try:
        with open(os.path.join(game_dir, f"{slug}.gbc"), "wb") as f:
            f.write(p["rom_bytes"])
        with open(os.path.join(game_dir, "cover.png"), "wb") as f:
            f.write(p["cover_bytes"])
        atomic_write_text(catalog_path(site_dir), p["catalog_text"])
    except BaseException:
        shutil.rmtree(game_dir, ignore_errors=True)
        raise


def parse_args(argv: Optional[List[str]]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Add a Game Boy Color ROM to the Brew Retro catalog (site/games.json). "
        "All checks run before anything is written.",
        epilog="Example: python3 tools/add_game.py star-hopper.gbc --title 'Star Hopper' "
        "--description 'Hop between asteroids.' --creator 'Ada Example' --tags arcade --dry-run",
    )
    parser.add_argument("rom", help="path to the .gbc ROM file")
    parser.add_argument("--title", required=True, help="game title, 1-60 characters")
    parser.add_argument("--description", required=True, help="plain-text description, 1-280 characters")
    parser.add_argument("--creator", required=True, help="creator's name")
    parser.add_argument("--tags", required=True, help=f"1-3 comma-separated tags from: {', '.join(TAGS)}")
    parser.add_argument("--creator-url", help="creator's http(s) link")
    parser.add_argument("--slug", help="URL name, e.g. star-hopper (default: derived from the title)")
    parser.add_argument("--cover", help="160x144 PNG cover (default: generate a placeholder from the ROM hash)")
    parser.add_argument("--source-url", help="http(s) link to the game's source code")
    parser.add_argument("--license", help="license name, at most 40 characters, e.g. MIT")
    parser.add_argument("--concept", help="longer concept used by the Remix prompt, at most 600 characters")
    parser.add_argument("--controls", help="one line on how to play, shown under the player, at most 160 "
                        "characters, e.g. 'D-pad moves, A jumps. Start pauses.'")
    parser.add_argument("--verified", action="store_true", help="mark as verified on a real Chromatic")
    parser.add_argument("--added-at", default=datetime.date.today().isoformat(),
                        help="date added as YYYY-MM-DD (default: today)")
    parser.add_argument("--dry-run", action="store_true", help="check everything and show the entry without writing")
    parser.add_argument("--site-dir", default=DEFAULT_SITE_DIR,
                        help="site folder to add to (default: the site/ folder next to tools/)")
    return parser.parse_args(argv)


def main(argv: Optional[List[str]] = None) -> int:
    args = parse_args(argv)
    try:
        p = plan(args)
    except AddError as e:
        print(f"Not added:\n{e}" if str(e).startswith("  - ") else f"Not added: {e}", file=sys.stderr)
        return 1
    except CatalogError as e:
        print(f"Not added: {e}", file=sys.stderr)
        return 1

    entry = p["entry"]
    slug = entry["slug"]
    info = p["info"]
    rel_dir = f"games/{slug}/"
    print(f"{'Would add' if args.dry_run else 'Adding'} {entry['title']!r} as {slug!r}")
    print(f"  ROM:   {info.size_bytes} bytes, colour {info.cgb}, {info.cartridge_type_name} -> site/{rel_dir}{slug}.gbc")
    print(f"  cover: {p['cover_source']} -> site/{rel_dir}cover.png")
    for w in info.warnings:
        print(f"  warning: {w.message}")
    if args.dry_run:
        print("Catalog entry (dry run, nothing written):")
        print(json.dumps(entry, indent=2, ensure_ascii=False))
        return 0
    try:
        apply(p, args.site_dir)
    except OSError as e:
        print(f"Not added: {e}", file=sys.stderr)
        return 1
    print(f"Done. Run python3 tools/validate.py, then preview game.html?g={slug}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
