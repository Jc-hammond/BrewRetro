/* Fathom Run - an original Game Boy Color game for the ModRetro Chromatic.
 *
 * A dive is eight chambers drawn at random from the 254 stored on the cartridge.
 * Every chamber sits in its own ROM bank (banks 2..255 of a 4 MiB MBC5 cart), so
 * each chamber load switches to that bank and reads its map, palette and patrols.
 */
#include <gb/gb.h>
#include <gb/cgb.h>
#include <gb/hardware.h>
#include <string.h>
#include <rand.h>
#include "gen.h"

#define DIVE_LENGTH 8
#define AIR_MAX     128
#define VIEW_H      136          /* play area height; the HUD is the bottom row */
#define PAL_TEXT    7

static const uint16_t pal_text[4]   = { RGB(0, 0, 0), RGB(1, 3, 9), RGB(6, 14, 20), RGB(31, 31, 31) };
static const uint16_t pal_title[8]  = { RGB(1, 3, 9), RGB(3, 8, 16), RGB(6, 20, 14), RGB(22, 28, 31),
                                        RGB(2, 2, 4), RGB(8, 9, 13), RGB(14, 16, 20), RGB(23, 25, 28) };
static const uint16_t pal_sprite[8] = { RGB(0, 0, 0), RGB(3, 2, 6), RGB(31, 20, 4), RGB(24, 31, 31),
                                        RGB(0, 0, 0), RGB(10, 3, 14), RGB(30, 12, 24), RGB(31, 27, 31) };

/* current chamber, copied out of its bank */
uint8_t cells[256];
char ch_name[18];
uint8_t hatch_x, hatch_y, drain, n_jellies;
uint16_t pal_buf[20];

typedef struct { uint8_t x, y, axis, lo, hi, dir; } jelly_t;
jelly_t jellies[4];

uint8_t dive[DIVE_LENGTH];
uint8_t depth, pearls;
uint8_t px, py, moving, facing_left, has_pearl, invuln, air, drain_ctr, anim;
int8_t mdx, mdy;
uint8_t cam_x, cam_y;
uint16_t secs, best = 0xFFFF;
uint8_t frame60;

/* ------------------------------------------------------------------ sound */

static void sfx(uint8_t sweep, uint8_t env, uint16_t freq) {
    NR10_REG = sweep;
    NR11_REG = 0x80;
    NR12_REG = env;
    NR13_REG = (uint8_t)freq;
    NR14_REG = 0x80 | (uint8_t)(freq >> 8);
}

static void sfx_noise(void) {
    NR41_REG = 0x20;
    NR42_REG = 0xF2;
    NR43_REG = 0x55;
    NR44_REG = 0xC0;
}

/* ------------------------------------------------------------------ text */

static void put_text(uint8_t x, uint8_t y, const char *s) {
    while (*s) {
        uint8_t c = *s++;
        VBK_REG = 1;
        set_bkg_tile_xy(x, y, PAL_TEXT);
        VBK_REG = 0;
        set_bkg_tile_xy(x++, y, (c >= 32 && c < 96) ? ascii_map[c - 32] : 0);
    }
}

static void put_num(uint8_t x, uint8_t y, uint16_t v, uint8_t digits) {
    x += digits;
    while (digits--) {
        set_bkg_tile_xy(--x, y, ascii_map['0' - 32] + (uint8_t)(v % 10));
        v /= 10;
    }
}

static void put_time(uint8_t x, uint8_t y, uint16_t s) {
    put_num(x, y, s / 60, 2);
    put_text(x + 2, y, ":");
    put_num(x + 3, y, s % 60, 2);
}

static void hide_sprites(void) {
    uint8_t i;
    for (i = 0; i != 12; i++) move_sprite(i, 0, 0);
}

/* A blank screen of text tiles, display left off for the caller to draw on. */
static void text_screen(void) {
    DISPLAY_OFF;
    HIDE_WIN;
    hide_sprites();
    VBK_REG = 1;
    fill_bkg_rect(0, 0, 32, 32, PAL_TEXT);
    VBK_REG = 0;
    fill_bkg_rect(0, 0, 32, 32, T_FONT);
    SCX_REG = 0;
    SCY_REG = 0;
    set_bkg_palette(PAL_TEXT, 1, pal_text);
}

static void put_block(uint8_t cx, uint8_t cy, uint8_t base, uint8_t pal) {
    uint8_t x = cx << 1, y = cy << 1;
    VBK_REG = 1;
    set_bkg_tile_xy(x, y, pal);
    set_bkg_tile_xy(x + 1, y, pal);
    set_bkg_tile_xy(x, y + 1, pal);
    set_bkg_tile_xy(x + 1, y + 1, pal);
    VBK_REG = 0;
    set_bkg_tile_xy(x, y, base);
    set_bkg_tile_xy(x + 1, y, base + 1);
    set_bkg_tile_xy(x, y + 1, base + 2);
    set_bkg_tile_xy(x + 1, y + 1, base + 3);
}

static void wait_release(void) {
    while (joypad()) vsync();
}

/* Waits up to `frames` frames (0 = forever) for START or A. */
static void wait_press(uint16_t frames) {
    wait_release();
    while (1) {
        vsync();
        if (joypad() & (J_START | J_A)) break;
        if (frames && --frames == 0) break;
    }
    wait_release();
}

/* ------------------------------------------------------------------ title */

static void set_sprite16(uint8_t n, uint8_t tile, uint8_t x, uint8_t y, uint8_t prop) {
    if (prop & S_FLIPX) {
        set_sprite_tile(n, tile + 2);
        set_sprite_tile(n + 1, tile);
    } else {
        set_sprite_tile(n, tile);
        set_sprite_tile(n + 1, tile + 2);
    }
    set_sprite_prop(n, prop);
    set_sprite_prop(n + 1, prop);
    move_sprite(n, x, y);
    move_sprite(n + 1, x + 8, y);
}

static const uint8_t big_fathom[6] = { 0, 1, 2, 3, 4, 5 };
static const uint8_t big_run[3]    = { 6, 7, 8 };

static void put_big(uint8_t cx, uint8_t cy, const uint8_t *letters, uint8_t n) {
    while (n--) put_block(cx++, cy, T_BIG + (*letters++ << 2), PAL_TEXT);
}

static void title(void) {
    uint8_t x, y, t = 0;
    uint16_t seed = 0;
    text_screen();
    set_bkg_palette(0, 2, pal_title);
    for (y = 0; y != 9; y++)
        for (x = 0; x != 10; x++) {
            if (y == 0 || y == 8) put_block(x, y, B_ROCK + (((x * 7 + y) % 3) << 2), 1);
            else put_block(x, y, B_WATER + (((x * 5 + y * 3) % 7 == 0) ? 4 : 0), 0);
        }
    put_block(3, 7, B_WATER + 8, 0);
    put_block(7, 7, B_WATER + 8, 0);
    put_block(8, 7, B_WATER + 8, 0);
    put_big(2, 2, big_fathom, 6);
    put_big(5, 3, big_run, 3);
    put_block(1, 1, B_BUBBLE, 2);
    put_block(8, 5, B_BUBBLE, 2);
    put_block(4, 7, B_PEARL, 3);
    pal_buf[0] = pal_title[0]; pal_buf[1] = RGB(8, 14, 26); pal_buf[2] = RGB(16, 24, 31); pal_buf[3] = RGB(31, 31, 31);
    pal_buf[4] = pal_title[0]; pal_buf[5] = RGB(12, 6, 16); pal_buf[6] = RGB(28, 14, 22); pal_buf[7] = RGB(31, 31, 31);
    set_bkg_palette(2, 2, pal_buf);
    put_text(4, 10, "PRESS  START");
    put_text(1, 12, "254 CHARTED CAVES");
    put_text(1, 13, "EIGHT IN EACH DIVE");
    if (best != 0xFFFF) {
        put_text(4, 15, "BEST");
        put_time(9, 15, best);
    }
    DISPLAY_ON;
    wait_release();
    while (!(joypad() & (J_START | J_A))) {
        vsync();
        seed++;
        t++;
        set_sprite16(0, (t & 16) ? 4 : 0, 16 + 8, 112 + 16 - ((t >> 5) & 1), 0);
        set_sprite16(2, (t & 32) ? 12 : 8, 132 + 8, 60 + 16 - ((t >> 5) & 1), 1);
    }
    initrand(seed ^ ((uint16_t)DIV_REG << 8));
    sfx(0x16, 0xF3, 1650);
    wait_release();
}

/* ------------------------------------------------------------------ chambers */

/* Copies the chamber's small data out of its bank; the tilemap is read later. */
static void load_chamber_info(uint8_t idx) {
    const chamber_t *ch = chambers[idx];
    uint8_t i;
    SWITCH_ROM(idx + FIRST_BANK);
    memcpy(ch_name, ch->name, 18);
    memcpy(cells, ch->cells, 256);
    memcpy(pal_buf, ch->pal, 16);
    px = ch->start_x << 4;
    py = ch->start_y << 4;
    hatch_x = ch->hatch_x;
    hatch_y = ch->hatch_y;
    drain = ch->drain;
    n_jellies = ch->n_jellies;
    for (i = 0; i != 4; i++) {
        jellies[i].x = ch->jellies[i].x << 4;
        jellies[i].y = ch->jellies[i].y << 4;
        jellies[i].axis = ch->jellies[i].axis;
        jellies[i].lo = ch->jellies[i].lo << 4;
        jellies[i].hi = ch->jellies[i].hi << 4;
        jellies[i].dir = i & 1;
    }
    SWITCH_ROM(1);
}

/* Draws the chamber: tilemap and attribute map straight from the chamber's bank. */
static void load_chamber_map(uint8_t idx) {
    const chamber_t *ch = chambers[idx];
    DISPLAY_OFF;
    SWITCH_ROM(idx + FIRST_BANK);
    VBK_REG = 1;
    set_bkg_tiles(0, 0, 32, 32, ch->attrs);
    VBK_REG = 0;
    set_bkg_tiles(0, 0, 32, 32, ch->tiles);
    SWITCH_ROM(1);
    /* pickups share the chamber's water colour as their backdrop */
    pal_buf[8]  = pal_buf[0]; pal_buf[9]  = RGB(8, 14, 26);  pal_buf[10] = RGB(16, 24, 31); pal_buf[11] = RGB(31, 31, 31);
    pal_buf[12] = pal_buf[0]; pal_buf[13] = RGB(12, 6, 16);  pal_buf[14] = RGB(28, 14, 22); pal_buf[15] = RGB(31, 31, 31);
    pal_buf[16] = pal_buf[0]; pal_buf[17] = RGB(5, 5, 7);    pal_buf[18] = RGB(15, 16, 19); pal_buf[19] = RGB(31, 6, 4);
    set_bkg_palette(0, 5, pal_buf);
    set_bkg_palette(PAL_TEXT, 1, pal_text);
}

static void draw_air(void) {
    uint8_t i, a = air, v;
    for (i = 0; i != 8; i++) {
        if (a >= 16) { v = 8; a -= 16; }
        else { v = a >> 1; a = 0; }
        set_win_tile_xy(4 + i, 0, T_BAR + v);
    }
}

static void draw_hud(void) {
    uint8_t i;
    static const char label[] = "AIR         DIVE  / ";
    VBK_REG = 1;
    for (i = 0; i != 20; i++) set_win_tile_xy(i, 0, 0x80 | PAL_TEXT);
    VBK_REG = 0;
    for (i = 0; i != 20; i++) set_win_tile_xy(i, 0, ascii_map[label[i] - 32]);
    set_win_tile_xy(17, 0, ascii_map['0' - 32] + depth + 1);
    set_win_tile_xy(19, 0, ascii_map['0' - 32] + DIVE_LENGTH);
    draw_air();
}

static void update_view(void) {
    uint8_t i, tile, prop;
    int16_t sx, sy;
    cam_x = (px < 72) ? 0 : (px > 168) ? 96 : px - 72;
    cam_y = (py < 60) ? 0 : (py > 180) ? 120 : py - 60;
    SCX_REG = cam_x;
    SCY_REG = cam_y;
    if (invuln & 4) {
        move_sprite(0, 0, 0);
        move_sprite(1, 0, 0);
    } else {
        set_sprite16(0, (anim & 8) ? 4 : 0, px - cam_x + 8, py - cam_y + 16, facing_left ? S_FLIPX : 0);
    }
    tile = (anim & 16) ? 12 : 8;
    for (i = 0; i != 4; i++) {
        uint8_t n = 2 + (i << 1);
        sx = (int16_t)jellies[i].x - cam_x;
        sy = (int16_t)jellies[i].y - cam_y;
        if (i >= n_jellies || sx < -15 || sx > 159 || sy < -15 || sy > VIEW_H - 1) {
            move_sprite(n, 0, 0);
            move_sprite(n + 1, 0, 0);
        } else {
            prop = 1;
            set_sprite16(n, tile, (uint8_t)(sx + 8), (uint8_t)(sy + 16), prop);
        }
    }
}

#define RESULT_NEXT 0
#define RESULT_DROWNED 1

static uint8_t play_chamber(void) {
    uint8_t joy, i, idx, c, d;
    moving = 0; has_pearl = 0; invuln = 0; facing_left = 0; anim = 0;
    air = AIR_MAX; drain_ctr = 0;
    draw_hud();
    WX_REG = 7;
    WY_REG = VIEW_H;
    update_view();
    SHOW_WIN;
    DISPLAY_ON;
    while (1) {
        vsync();
        joy = joypad();
        anim++;
        if (!moving) {
            mdx = 0; mdy = 0;
            if (joy & J_LEFT) { mdx = -1; facing_left = 1; }
            else if (joy & J_RIGHT) { mdx = 1; facing_left = 0; }
            else if (joy & J_UP) mdy = -1;
            else if (joy & J_DOWN) mdy = 1;
            if (mdx || mdy) {
                idx = (uint8_t)(((py >> 4) + mdy) << 4) + (uint8_t)((px >> 4) + mdx);
                c = cells[idx];
                if (c == C_WALL) { mdx = 0; mdy = 0; }
                else if (c == C_HATCH && !has_pearl) {
                    mdx = 0; mdy = 0;
                    if (!(anim & 31)) sfx(0x00, 0x82, 600);
                } else moving = 8;
            }
        }
        if (moving) {
            px += mdx << 1;
            py += mdy << 1;
            if (--moving == 0) {
                idx = (py & 0xF0) | (px >> 4);
                c = cells[idx];
                if (c == C_BUBBLE) {
                    cells[idx] = C_FLOOR;
                    air = (air > AIR_MAX - 40) ? AIR_MAX : air + 40;
                    put_block(px >> 4, py >> 4, B_WATER, 0);
                    draw_air();
                    sfx(0x17, 0xF2, 1500);
                } else if (c == C_PEARL) {
                    cells[idx] = C_FLOOR;
                    has_pearl = 1;
                    pearls++;
                    put_block(px >> 4, py >> 4, B_WATER, 0);
                    put_block(hatch_x, hatch_y, B_HATCH_OPEN, 4);
                    pal_buf[19] = RGB(8, 31, 12);
                    set_bkg_palette(4, 1, pal_buf + 16);
                    sfx(0x26, 0xF4, 1800);
                } else if (c == C_HATCH) {
                    sfx(0x15, 0xF5, 1400);
                    return RESULT_NEXT;
                }
            }
        }
        for (i = 0; i != n_jellies; i++) {
            jelly_t *j = &jellies[i];
            if (anim & 1) {
                uint8_t *p = j->axis ? &j->y : &j->x;
                if (j->dir) { if (*p >= j->hi) j->dir = 0; else (*p)++; }
                else { if (*p <= j->lo) j->dir = 1; else (*p)--; }
            }
            if (!invuln) {
                d = (j->x > px) ? j->x - px : px - j->x;
                if (d < 11) {
                    d = (j->y > py) ? j->y - py : py - j->y;
                    if (d < 11) {
                        air = (air > 24) ? air - 24 : 0;
                        invuln = 90;
                        draw_air();
                        sfx_noise();
                    }
                }
            }
        }
        if (invuln) invuln--;
        if (++drain_ctr >= drain) {
            drain_ctr = 0;
            if (air) air--;
            draw_air();
            if (air == 24) sfx(0x00, 0xA1, 900);
        }
        if (++frame60 == 60) { frame60 = 0; if (secs != 5999) secs++; }
        update_view();
        if (air == 0) return RESULT_DROWNED;
    }
}

static void chamber_card(uint8_t idx) {
    uint8_t len = 0;
    text_screen();
    put_text(5, 4, "DIVE   OF 8");
    put_num(10, 4, depth + 1, 1);
    put_text(4, 7, "CHAMBER");
    put_num(12, 7, idx + 1, 3);
    while (ch_name[len]) len++;
    put_text((20 - len) >> 1, 9, ch_name);
    put_text(1, 13, "TAKE THE PEARL TO");
    put_text(1, 14, "UNLOCK THE HATCH");
    DISPLAY_ON;
    wait_press(150);
}

static void pick_dive(void) {
    uint8_t i, j, r, ok;
    for (i = 0; i != DIVE_LENGTH; i++) {
        do {
            r = rand();
            ok = r < N_CHAMBERS;
            for (j = 0; j != i; j++) if (dive[j] == r) ok = 0;
        } while (!ok);
        dive[i] = r;
    }
}

static void game_over(void) {
    text_screen();
    put_text(5, 5, "OUT OF AIR");
    put_text(3, 8, "REACHED DIVE");
    put_num(16, 8, depth + 1, 1);
    put_text(3, 10, "PEARLS");
    put_num(16, 10, pearls, 1);
    put_text(4, 14, "PRESS  START");
    DISPLAY_ON;
    sfx(0x1E, 0xF7, 1200);
    wait_press(0);
}

static void victory(void) {
    if (secs < best) best = secs;
    text_screen();
    put_text(3, 4, "YOU SURFACED!");
    put_text(3, 7, "PEARLS    8/8");
    put_text(3, 9, "TIME");
    put_time(11, 9, secs);
    put_text(3, 11, "BEST");
    put_time(11, 11, best);
    put_text(4, 15, "PRESS  START");
    DISPLAY_ON;
    sfx(0x27, 0xF7, 1700);
    wait_press(0);
}

void main(void) {
    uint8_t r;
    DISPLAY_OFF;
    NR52_REG = 0x80;
    NR50_REG = 0x77;
    NR51_REG = 0xFF;
    SPRITES_8x16;
    set_bkg_data(0, BG_TILE_COUNT, bg_tiles);
    set_sprite_data(0, SPR_TILE_COUNT, spr_tiles);
    set_sprite_palette(0, 2, pal_sprite);
    SHOW_BKG;
    SHOW_SPRITES;
    while (1) {
        title();
        pick_dive();
        pearls = 0; secs = 0; frame60 = 0;
        r = RESULT_NEXT;
        for (depth = 0; depth != DIVE_LENGTH; depth++) {
            load_chamber_info(dive[depth]);
            chamber_card(dive[depth]);
            load_chamber_map(dive[depth]);
            r = play_chamber();
            if (r == RESULT_DROWNED) break;
        }
        if (r == RESULT_DROWNED) game_over();
        else victory();
    }
}
