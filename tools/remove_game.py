#!/usr/bin/env python3
"""Remove a game from the Brew Retro catalog.

    python3 tools/remove_game.py star-hopper --dry-run
    python3 tools/remove_game.py star-hopper --yes

Removes the entry from site/games.json (other entries are left byte-for-byte as they were) and
deletes the folder site/games/<slug>/. Without --yes it asks for confirmation when run in a
terminal and refuses otherwise. Afterwards it prints the review.py command that bans the ROM's
SHA-256, so the game cannot simply be submitted again (it does not contact the server itself).

The usual way is Remove under Library on the admin page, which makes the same change as one commit
(and can ban the ROM); this is the offline way, followed by a commit and push.
"""

import argparse
import os
import shlex
import shutil
import sys
from typing import List, Optional

from catalog import CatalogError, catalog_path, find_index, load_games, read_catalog_text, remove_entry
from files import DEFAULT_SITE_DIR, atomic_write_text
from rules import SHA256_RE, SLUG_RE


def parse_args(argv: Optional[List[str]]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Remove a game from the Brew Retro catalog: its entry in site/games.json and "
        "its site/games/<slug>/ folder.",
    )
    parser.add_argument("slug", help="slug of the game to remove, e.g. star-hopper")
    parser.add_argument("--yes", action="store_true", help="do it without asking")
    parser.add_argument("--dry-run", action="store_true", help="show what would be removed and stop")
    parser.add_argument("--site-dir", default=DEFAULT_SITE_DIR,
                        help="site folder to edit (default: the site/ folder next to tools/)")
    return parser.parse_args(argv)


def main(argv: Optional[List[str]] = None) -> int:
    args = parse_args(argv)
    slug = args.slug
    if not SLUG_RE.match(slug):
        print(f"Not removed: {slug!r} is not a valid slug", file=sys.stderr)
        return 1
    try:
        text = read_catalog_text(args.site_dir)
        games = load_games(text)
        index = find_index(games, slug)
        if index is None:
            print(f"Not removed: no game with slug {slug!r} in the catalog", file=sys.stderr)
            return 1
        new_text = remove_entry(text, index)
    except CatalogError as e:
        print(f"Not removed: {e}", file=sys.stderr)
        return 1

    game_dir = os.path.join(args.site_dir, "games", slug)
    files: List[str] = []
    if os.path.isdir(game_dir):
        for root, _, names in os.walk(game_dir):
            files += sorted(os.path.relpath(os.path.join(root, n), args.site_dir) for n in names)

    title = games[index].get("title", slug)
    print(f"{'Removing' if args.yes and not args.dry_run else 'Would remove'} {title!r} ({slug}):")
    print(f"  catalog entry #{index} in games.json")
    if files:
        for f in files:
            print(f"  site/{f}")
    else:
        print(f"  (no folder at site/games/{slug}/)")
    if args.dry_run:
        print("Dry run: nothing changed.")
        return 0

    if not args.yes:
        if not sys.stdin.isatty():
            print("Not removed: pass --yes to confirm.", file=sys.stderr)
            return 1
        answer = input("Remove it? [y/N] ").strip().lower()
        if answer not in ("y", "yes"):
            print("Not removed.")
            return 1

    try:
        atomic_write_text(catalog_path(args.site_dir), new_text)
        if os.path.isdir(game_dir):
            shutil.rmtree(game_dir)
    except OSError as e:
        print(f"Error while removing: {e}", file=sys.stderr)
        return 1
    print("Done.")
    rom = games[index].get("rom")
    sha = rom.get("sha256") if isinstance(rom, dict) else None
    if isinstance(sha, str) and SHA256_RE.match(sha):
        reason = shlex.quote(f"Removed {slug} from the library")
        print("To stop the same ROM being submitted again, ban it on the live site:")
        print(f"  python3 tools/review.py ban {sha} --reason {reason}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
