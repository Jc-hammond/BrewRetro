#ifndef CHAMBER_H
#define CHAMBER_H
#include <stdint.h>

/* Cell kinds in chamber_t.cells (16 x 16 cells, each drawn as 2 x 2 tiles). */
#define C_FLOOR  0
#define C_WALL   1
#define C_BUBBLE 2
#define C_PEARL  3
#define C_HATCH  4

typedef struct {
    uint8_t x, y;       /* starting cell */
    uint8_t axis;       /* 0 = swims left/right, 1 = up/down */
    uint8_t lo, hi;     /* patrol limits along the axis, in cells */
} jelly_def_t;

/* One chamber. Each lives alone in its own ROM bank (chamber N in bank N + 2). */
typedef struct {
    char name[18];
    uint8_t start_x, start_y;
    uint8_t hatch_x, hatch_y;
    uint8_t drain;              /* frames per unit of air lost */
    uint8_t n_jellies;
    jelly_def_t jellies[4];
    uint16_t pal[8];            /* water palette, then rock palette */
    uint8_t cells[256];
    uint8_t tiles[1024];        /* 32 x 32 background tilemap */
    uint8_t attrs[1024];        /* 32 x 32 CGB attribute map */
} chamber_t;

#endif
