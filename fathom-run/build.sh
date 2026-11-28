#!/bin/sh
# Builds fathom-run.gbc: a 4 MiB (256-bank) MBC5 Game Boy Color cartridge.
# Needs GBDK-2020 4.x. Set GBDK to its root if it is not at the default below.
set -e
cd "$(dirname "$0")"
GBDK="${GBDK:-$HOME/Library/Application Support/modretro-chromatic/toolchain/.local/gbdk}"
LCC="$GBDK/bin/lcc"
B=build
rm -rf "$B"
mkdir -p "$B/gen" "$B/obj"
python3 gen.py "$B/gen"
export LCC B
compile() { "$LCC" -Isrc -I"$B/gen" -c -o "$B/obj/$(basename "$1" .c).o" "$1"; }
compile src/main.c
compile "$B/gen/gen.c"
ls "$B"/gen/ch_*.c | xargs -P 8 -I{} sh -c '"$LCC" -Isrc -I"$B/gen" -c -o "$B/obj/$(basename {} .c).o" {}'
# -yt0x19 = MBC5, -yo256 = 256 ROM banks (4 MiB), -yC = Game Boy Color only, -yn = header title
"$LCC" -Wm-yt0x19 -Wm-yo256 -Wm-yC -Wm-yn"FATHOM RUN" -Wl-m -Wl-j -o "$B/fathom-run.gbc" "$B"/obj/*.o
cp "$B/fathom-run.gbc" fathom-run.gbc
ls -l fathom-run.gbc
