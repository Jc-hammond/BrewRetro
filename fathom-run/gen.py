#!/usr/bin/env python3
"""Generates Fathom Run's art and its 254 chambers as C sources under build/gen/.

Every chamber (maze cells, drawn tilemap, colour attributes, palette, name, jellyfish
patrols) is emitted into a ROM bank of its own: chamber N lives in bank N + 2, so the
chambers fill banks 2..255 of the 256-bank (4 MiB) MBC5 cartridge.

All art here is original, drawn as ASCII pixel grids or produced procedurally.
"""
import colorsys
import os
import random
import sys
from collections import deque

OUT = sys.argv[1] if len(sys.argv) > 1 else "build/gen"
N_CHAMBERS = 254
FIRST_BANK = 2

# ---------------------------------------------------------------- pixel helpers

def grid(text):
    rows = [r for r in text.strip("\n").split("\n")]
    assert len(rows) == 16, len(rows)
    out = []
    for r in rows:
        assert len(r) == 16, (r, len(r))
        out.append([0 if c == "." else int(c) for c in r])
    return out


def tile_bytes(px):  # px: 8 rows of 8 colour indexes -> 16 bytes of 2bpp
    b = []
    for row in px:
        lo = hi = 0
        for x, c in enumerate(row):
            lo |= (c & 1) << (7 - x)
            hi |= ((c >> 1) & 1) << (7 - x)
        b += [lo, hi]
    return b


def quad(img, x, y):
    return [row[x:x + 8] for row in img[y:y + 8]]


def block_tiles(img):   # BG block: TL, TR, BL, BR
    return [tile_bytes(quad(img, x, y)) for (x, y) in ((0, 0), (8, 0), (0, 8), (8, 8))]


def sprite_tiles(img):  # 8x16 sprite pair: left top, left bottom, right top, right bottom
    return [tile_bytes(quad(img, x, y)) for (x, y) in ((0, 0), (0, 8), (8, 0), (8, 8))]


def rgb555(r, g, b):
    return (int(r * 31 + .5)) | (int(g * 31 + .5) << 5) | (int(b * 31 + .5) << 10)


def hsv(h, s, v):
    return rgb555(*colorsys.hsv_to_rgb(h / 360.0, s, v))

# ---------------------------------------------------------------- font

FONT = {
    "A": ".###. #...# #...# ##### #...# #...# #...#", "B": "####. #...# #...# ####. #...# #...# ####.",
    "C": ".#### #.... #.... #.... #.... #.... .####", "D": "####. #...# #...# #...# #...# #...# ####.",
    "E": "##### #.... #.... ####. #.... #.... #####", "F": "##### #.... #.... ####. #.... #.... #....",
    "G": ".#### #.... #.... #.### #...# #...# .###.", "H": "#...# #...# #...# ##### #...# #...# #...#",
    "I": "##### ..#.. ..#.. ..#.. ..#.. ..#.. #####", "J": "..### ...#. ...#. ...#. ...#. #..#. .##..",
    "K": "#...# #..#. #.#.. ##... #.#.. #..#. #...#", "L": "#.... #.... #.... #.... #.... #.... #####",
    "M": "#...# ##.## #.#.# #.#.# #...# #...# #...#", "N": "#...# ##..# #.#.# #..## #...# #...# #...#",
    "O": ".###. #...# #...# #...# #...# #...# .###.", "P": "####. #...# #...# ####. #.... #.... #....",
    "Q": ".###. #...# #...# #...# #.#.# #..#. .##.#", "R": "####. #...# #...# ####. #.#.. #..#. #...#",
    "S": ".#### #.... #.... .###. ....# ....# ####.", "T": "##### ..#.. ..#.. ..#.. ..#.. ..#.. ..#..",
    "U": "#...# #...# #...# #...# #...# #...# .###.", "V": "#...# #...# #...# #...# #...# .#.#. ..#..",
    "W": "#...# #...# #...# #.#.# #.#.# ##.## #...#", "X": "#...# #...# .#.#. ..#.. .#.#. #...# #...#",
    "Y": "#...# #...# .#.#. ..#.. ..#.. ..#.. ..#..", "Z": "##### ....# ...#. ..#.. .#... #.... #####",
    "0": ".###. #...# #..## #.#.# ##..# #...# .###.", "1": "..#.. .##.. ..#.. ..#.. ..#.. ..#.. .###.",
    "2": ".###. #...# ....# ...#. ..#.. .#... #####", "3": "####. ....# ....# .###. ....# ....# ####.",
    "4": "...#. ..##. .#.#. #..#. ##### ...#. ...#.", "5": "##### #.... ####. ....# ....# #...# .###.",
    "6": ".###. #.... #.... ####. #...# #...# .###.", "7": "##### ....# ...#. ..#.. .#... .#... .#...",
    "8": ".###. #...# #...# .###. #...# #...# .###.", "9": ".###. #...# #...# .#### ....# ....# .###.",
    ".": "..... ..... ..... ..... ..... .##.. .##..", "!": "..#.. ..#.. ..#.. ..#.. ..#.. ..... ..#..",
    ":": "..... .##.. .##.. ..... .##.. .##.. .....", "-": "..... ..... ..... ##### ..... ..... .....",
    "/": "....# ....# ...#. ..#.. .#... #.... #....", " ": "..... ..... ..... ..... ..... ..... .....",
}
CHARSET = " ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.!:-/"


def glyph_rows(ch):
    rows = FONT[ch].split()
    assert len(rows) == 7 and all(len(r) == 5 for r in rows), ch
    return rows


def font_tile(ch):       # background colour 1, ink colour 3 (never colour 0: see HUD priority)
    px = [[1] * 8 for _ in range(8)]
    for y, r in enumerate(glyph_rows(ch)):
        for x, c in enumerate(r):
            if c == "#":
                px[y][x + 1] = 3
    return tile_bytes(px)


def big_letter(ch):      # 2x glyph with a drop shadow, as a 16x16 block
    img = [[1] * 16 for _ in range(16)]
    ink = set()
    for y, r in enumerate(glyph_rows(ch)):
        for x, c in enumerate(r):
            if c == "#":
                for dy in (0, 1):
                    for dx in (0, 1):
                        ink.add((3 + x * 2 + dx, 1 + y * 2 + dy))
    for (x, y) in ink:
        if (x + 1, y + 1) not in ink and x + 1 < 16 and y + 1 < 16:
            img[y + 1][x + 1] = 2
    for (x, y) in ink:
        img[y][x] = 3
    return block_tiles(img)


def bar_tile(n):         # air gauge segment with n of 8 columns filled
    px = [[1] * 8 for _ in range(8)]
    for y in range(1, 7):
        for x in range(8):
            px[y][x] = 3 if x < n else 2
    return tile_bytes(px)

# ---------------------------------------------------------------- blocks

def rock(seed):
    r = random.Random(seed)
    img = [[2] * 16 for _ in range(16)]
    for _ in range(r.randrange(10, 22)):          # pits
        x, y = r.randrange(2, 14), r.randrange(2, 14)
        img[y][x] = 1
        if r.random() < .5:
            img[y][x + 1] = 1
    for _ in range(r.randrange(2, 5)):            # pale flecks
        x, y = r.randrange(2, 13), r.randrange(2, 13)
        img[y][x] = 3
    for _ in range(r.randrange(1, 3)):            # wandering cracks
        x, y = r.randrange(3, 12), r.randrange(3, 12)
        horiz = r.random() < .5
        for _ in range(r.randrange(3, 7)):
            if 1 <= x <= 14 and 1 <= y <= 14:
                img[y][x] = 0
            if horiz:
                x += 1
                y += r.choice((-1, 0, 0, 1))
            else:
                y += 1
                x += r.choice((-1, 0, 0, 1))
    for i in range(16):
        img[0][i] = 3
        img[i][0] = 3
    for i in range(16):
        img[15][i] = 0
        img[i][15] = 0
    return img


WATER0 = grid("""
................
................
...11...........
................
................
..........11....
................
................
................
....1...........
.....1..........
................
............1...
.............1..
................
................
""")
WATER1 = grid("""
................
.........1......
........1.......
................
................
..11............
................
................
...........11...
................
................
................
....11..........
................
................
................
""")
WATER2 = grid("""
................
................
................
................
.......2........
......2.........
......2..2......
.......2.2......
.......2..2.....
....2..2..2.....
....2.2..2......
.....22..2......
.....2..22......
.....2..2.......
....12..21......
...1111111......
""")
BUBBLE = grid("""
................
................
.....3333.......
....3....3......
...3.22...3.....
...3.2....3.....
...3......3.....
...3......3.....
....3....3..33..
.....3333..3..3.
...........3..3.
..33........33..
.3..3...........
.3..3...........
..33............
................
""")
PEARL = grid("""
................
................
................
................
.....222222.....
...2211111122...
..211111111112..
..211133331112..
.2111333333111 2
.1223333333322 1
.1112233332211 1
..111122221111..
...1111111111...
.....111111.....
................
................
""".replace(" ", "."))
HATCH = grid("""
0000000000000000
0111111111111110
0122222222222210
0121111111111210
0121222222221210
0121211111121210
0121212222121210
0121212332121210
0121212332121210
0121212222121210
0121211111121210
0121222222221210
0121111111111210
0122222222222210
0111111111111110
0000000000000000
""".replace("3", "2").replace("0", "."))
# closed hatch shows a red lamp (colour 2 centre is metal; lamp drawn below), open shows a dark shaft
HATCH_OPEN = grid("""
................
.11111111111111.
.12222222222221.
.12............1
.12.3333333333.1
.12.3........3.1
.12.3........3.1
.12.3...33...3.1
.12.3...33...3.1
.12.3........3.1
.12.3........3.1
.12.3333333333.1
.12............1
.12222222222221.
.11111111111111.
................
""".replace(".1\n", "21\n"))

DIVER_A = grid("""
................
......11111.....
.....1222221....
....122333321...
....122333331...
....122333321...
.11..1222221....
1221..11111.....
12211222221.....
122122222221....
.11122222221....
...12222221.....
...1221122111...
..1221..122221..
..1111...11111..
................
""")
DIVER_B = grid("""
................
......11111.....
.....1222221....
....122333321...
....122333331...
....122333321...
.11..1222221....
1221..11111.....
12211222221.....
122122222221....
.11122222221....
...12222221.....
..11221122111...
.122221..1221...
.11111...1111...
................
""")
JELLY_A = grid("""
................
.....111111.....
...1122222211...
..122332222221..
.12233222222221.
.12232222222221.
.12222222222221.
.12222222222221.
..111111111111..
..1.21.21.21.1..
..12.12.12.12...
..1.21.21.21.1..
...2.12.12.12...
..1.2..2..2.1...
.....1..1..1....
................
""")
JELLY_B = grid("""
................
................
.....111111.....
...1122222211...
..122332222221..
.12233222222221.
.12232222222221.
.12222222222221.
..111111111111..
..12.12.12.12...
..1.21.21.21.1..
..12.12.12.12...
..1.21.21.21.1..
...2.1..1..12...
....1..1..1.....
................
""")
# the closed hatch gets a small lamp in colour 3's place: draw it with colour 2 ring, colour 1 core
for (x, y) in ((7, 7), (8, 7), (7, 8), (8, 8)):
    HATCH[y][x] = 3

# ---------------------------------------------------------------- tile set layout

bg = []          # list of 16-byte tiles
ids = {}


def add(name, tiles):
    ids[name] = len(bg)
    bg.extend(tiles)


add("T_FONT", [font_tile(c) for c in CHARSET])
add("T_BAR", [bar_tile(n) for n in range(9)])
BIG = "FATHOMRUN"
add("T_BIG", [t for c in BIG for t in big_letter(c)])
add("B_ROCK", [t for s in (11, 22, 33) for t in block_tiles(rock(s))])
add("B_WATER", [t for w in (WATER0, WATER1, WATER2) for t in block_tiles(w)])
add("B_BUBBLE", block_tiles(BUBBLE))
add("B_PEARL", block_tiles(PEARL))
add("B_HATCH", block_tiles(HATCH))
add("B_HATCH_OPEN", block_tiles(HATCH_OPEN))
assert len(bg) <= 256, len(bg)

spr = []
for img in (DIVER_A, DIVER_B, JELLY_A, JELLY_B):
    spr.extend(sprite_tiles(img))

# ---------------------------------------------------------------- chambers

FLOOR, WALL, BUBBLE_C, PEARL_C, HATCH_C = 0, 1, 2, 3, 4
ADJ = ["SILENT", "AMBER", "HOLLOW", "DRIFTING", "SUNKEN", "GLASS", "COLD", "TWISTED",
       "QUIET", "BRIGHT", "NARROW", "LOST", "MOSSY", "BROKEN", "PALE", "WINDING"]
NOUN = ["GROTTO", "TRENCH", "GALLERY", "CISTERN", "HOLLOW", "REEF", "VAULT", "PASSAGE",
        "BASIN", "ARCHIVE", "GARDEN", "CHANNEL", "WELL", "SHELF", "CAVERN", "KEEP"]


def bfs(cells, src, blocked=()):
    dist = {src: 0}
    q = deque([src])
    while q:
        x, y = q.popleft()
        for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            n = (x + dx, y + dy)
            if n in dist or n in blocked or cells[n[1]][n[0]] == WALL:
                continue
            dist[n] = dist[(x, y)] + 1
            q.append(n)
    return dist


def make_chamber(i):
    r = random.Random(0xFA7 * 1000 + i)
    c = [[WALL] * 16 for _ in range(16)]
    # depth-first maze over the 7x7 nodes at odd coordinates
    seen = {(1, 1)}
    c[1][1] = FLOOR
    stack = [(1, 1)]
    while stack:
        x, y = stack[-1]
        opts = [(dx, dy) for dx, dy in ((2, 0), (-2, 0), (0, 2), (0, -2))
                if 1 <= x + dx <= 13 and 1 <= y + dy <= 13 and (x + dx, y + dy) not in seen]
        if not opts:
            stack.pop()
            continue
        dx, dy = r.choice(opts)
        c[y + dy // 2][x + dx // 2] = FLOOR
        c[y + dy][x + dx] = FLOOR
        seen.add((x + dx, y + dy))
        stack.append((x + dx, y + dy))
    # knock extra openings so there are loops, side pockets and small rooms
    opened = 0
    while opened < 22:
        x, y = r.randrange(1, 15), r.randrange(1, 15)
        if c[y][x] == WALL and any(c[y + dy][x + dx] == FLOOR for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1))):
            c[y][x] = FLOOR
            opened += 1
    floor = [(x, y) for y in range(16) for x in range(16) if c[y][x] == FLOOR]
    start = r.choice(floor)
    d0 = bfs(c, start)
    far = max(d0.values())
    pearl = r.choice([p for p in floor if d0[p] >= far * .6])
    d1 = bfs(c, pearl)
    far1 = max(v for p, v in d1.items() if p != start)
    hatch = r.choice([p for p in floor if p != start and p != pearl and d1[p] >= far1 * .5])
    c[pearl[1]][pearl[0]] = PEARL_C
    c[hatch[1]][hatch[0]] = HATCH_C
    # jellyfish patrol straight runs that the diver can always route around
    jellies = []
    used = set()
    for _ in range(60):
        if len(jellies) == 4:
            break
        x, y = r.choice(floor)
        axis = r.randrange(2)
        dx, dy = (1, 0) if axis == 0 else (0, 1)
        span = [(x, y)]
        for s in (1, -1):
            nx, ny = x + dx * s, y + dy * s
            while 0 < nx < 15 and 0 < ny < 15 and c[ny][nx] == FLOOR and len(span) < 6:
                span.append((nx, ny))
                nx, ny = nx + dx * s, ny + dy * s
        span.sort()
        if len(span) < 3 or used & set(span):
            continue
        if any(abs(px - start[0]) + abs(py - start[1]) < 3 for px, py in span):
            continue
        if c[y][x] != FLOOR or any(c[py][px] != FLOOR for px, py in span):
            continue
        blocked = used | set(span)
        dd = bfs(c, start, blocked)
        if pearl not in dd or hatch not in dd:
            continue
        used = blocked
        lo, hi = (span[0][axis], span[-1][axis])
        jellies.append((x, y, axis, lo, hi))
    free = [p for p in floor if p not in (start, pearl, hatch) and d0[p] >= 4]
    for p in r.sample(free, min(len(free), r.randrange(3, 6))):
        c[p[1]][p[0]] = BUBBLE_C
    perfect = (d0[pearl] + d1[hatch]) * 8
    drain = max(14, min(45, -(-perfect * 7 // (2 * 128))))
    # palette: water then rock
    wh = r.choice((205, 220, 235, 250, 190, 265))
    rh = r.randrange(360)
    rs = r.choice((.25, .35, .45))
    pal = [hsv(wh, .85, .20), hsv(wh, .7, .34), hsv(r.choice((120, 140, 160, 320)), .6, .55), hsv(wh, .3, .85),
           hsv(rh, rs, .10), hsv(rh, rs, .32), hsv(rh, rs, .52), hsv(rh, rs * .6, .80)]
    # drawn tilemap and attribute map
    tiles = [[0] * 32 for _ in range(32)]
    attrs = [[0] * 32 for _ in range(32)]
    for y in range(16):
        for x in range(16):
            v = c[y][x]
            if v == WALL:
                base, pa = ids["B_ROCK"] + 4 * r.choice((0, 0, 1, 1, 2)), 1
            elif v == BUBBLE_C:
                base, pa = ids["B_BUBBLE"], 2
            elif v == PEARL_C:
                base, pa = ids["B_PEARL"], 3
            elif v == HATCH_C:
                base, pa = ids["B_HATCH"], 4
            else:
                k = r.random()
                below_wall = c[y + 1][x] == WALL
                base, pa = ids["B_WATER"] + 4 * (2 if (k < .18 and below_wall) else 1 if k < .5 else 0), 0
            for j, (ox, oy) in enumerate(((0, 0), (1, 0), (0, 1), (1, 1))):
                tiles[y * 2 + oy][x * 2 + ox] = base + j
                attrs[y * 2 + oy][x * 2 + ox] = pa
    name = "%s %s" % (ADJ[i % 16], NOUN[(i // 16 + i * 5) % 16])
    return dict(cells=c, start=start, hatch=hatch, jellies=jellies, drain=drain, pal=pal,
                tiles=tiles, attrs=attrs, name=name)


def carr(vals, per=24):
    return ",\n".join("  " + ",".join(str(v) for v in vals[i:i + per]) for i in range(0, len(vals), per))


os.makedirs(OUT, exist_ok=True)
names = set()
for i in range(N_CHAMBERS):
    ch = make_chamber(i)
    names.add(ch["name"])
    assert len(ch["name"]) <= 17
    js = ch["jellies"] + [(0, 0, 0, 0, 0)] * (4 - len(ch["jellies"]))
    with open(os.path.join(OUT, "ch_%03d.c" % i), "w") as f:
        f.write("#pragma bank %d\n#include \"chamber.h\"\n" % (i + FIRST_BANK))
        f.write("const chamber_t chamber_%03d = {\n" % i)
        f.write("  \"%s\",\n" % ch["name"])
        f.write("  %d, %d, %d, %d, %d, %d,\n" % (ch["start"] + ch["hatch"] + (ch["drain"], len(ch["jellies"]))))
        f.write("  {" + ",".join("{%d,%d,%d,%d,%d}" % j for j in js) + "},\n")
        f.write("  {" + ",".join(str(p) for p in ch["pal"]) + "},\n")
        f.write("  {\n" + carr([v for row in ch["cells"] for v in row]) + "\n  },\n")
        f.write("  {\n" + carr([v for row in ch["tiles"] for v in row]) + "\n  },\n")
        f.write("  {\n" + carr([v for row in ch["attrs"] for v in row]) + "\n  }\n};\n")
assert len(names) == N_CHAMBERS, len(names)

ascii_map = [CHARSET.index(chr(a)) if chr(a) in CHARSET else 0 for a in range(32, 96)]
with open(os.path.join(OUT, "gen.h"), "w") as f:
    f.write("#ifndef GEN_H\n#define GEN_H\n#include <stdint.h>\n#include \"chamber.h\"\n")
    for k, v in ids.items():
        f.write("#define %s %d\n" % (k, v))
    f.write("#define BG_TILE_COUNT %d\n#define SPR_TILE_COUNT %d\n" % (len(bg), len(spr)))
    f.write("#define N_CHAMBERS %d\n#define FIRST_BANK %d\n" % (N_CHAMBERS, FIRST_BANK))
    f.write("extern const uint8_t bg_tiles[];\nextern const uint8_t spr_tiles[];\n")
    f.write("extern const uint8_t ascii_map[64];\nextern const chamber_t * const chambers[N_CHAMBERS];\n")
    f.write("#endif\n")
with open(os.path.join(OUT, "gen.c"), "w") as f:
    f.write("#include \"gen.h\"\n")
    f.write("const uint8_t bg_tiles[] = {\n" + carr([b for t in bg for b in t], 16) + "\n};\n")
    f.write("const uint8_t spr_tiles[] = {\n" + carr([b for t in spr for b in t], 16) + "\n};\n")
    f.write("const uint8_t ascii_map[64] = {\n" + carr(ascii_map) + "\n};\n")
    for i in range(N_CHAMBERS):
        f.write("extern const chamber_t chamber_%03d;\n" % i)
    f.write("const chamber_t * const chambers[N_CHAMBERS] = {\n" +
            ",\n".join("  &chamber_%03d" % i for i in range(N_CHAMBERS)) + "\n};\n")
print("generated %d chambers, %d bg tiles, %d sprite tiles" % (N_CHAMBERS, len(bg), len(spr)))
