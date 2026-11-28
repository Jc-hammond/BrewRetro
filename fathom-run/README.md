# Fathom Run

An original Game Boy Color game for the ModRetro Chromatic, built as the 4 MiB publish test for Brew Retro.

- `fathom-run.gbc`: the ROM. MBC5, 256 banks, exactly 4,194,304 bytes, CGB only.
- `cover.png`: 160x144 capture of the title screen.
- `gen.py`: draws the art and generates the 254 chambers, one per ROM bank (chamber N is in bank N + 2, so banks 2 to 255).
- `src/main.c`, `src/chamber.h`: the game (GBDK-2020 4.5).
- `./build.sh`: rebuilds everything into `build/` and copies the ROM here. The build is deterministic.

Each dive picks eight of the 254 chambers at random, so every chamber load switches to that chamber's bank and reads its map, attribute map, palette, name and jellyfish patrols from it.

## Upload form

- Title: Fathom Run
- Description: Dive through flooded caves on one tank of air. Each dive draws eight chambers from the 254 on the cartridge: take the pearl in each to unlock its hatch, dodge the jellyfish, and surface as fast as you can.
- How to play: D-pad: swim. Take the pearl to open the hatch, then swim into it. Bubbles refill air; jellyfish drain it. START or A: begin, skip screens.
- Tags: arcade, action
