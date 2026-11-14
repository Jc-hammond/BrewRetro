/*
 * Diagnostics: load timings (always recorded, one number per milestone) and
 * the ?debug=1 window hooks that expose them with read-only stats.
 */

const timings = {};

/** Record the first time a milestone is reached, in ms since navigation start. */
export function mark(name) {
  if (!(name in timings)) timings[name] = Math.round(performance.now());
}

/**
 * @param {() => object} snapshot  current player stats, in display order
 * @param {() => object|null} emulator  the running GBEmulator, if any
 */
export function installDebugHooks(snapshot, emulator) {
  window.brewRetroPlayerDebug = () => Object.assign(snapshot(), { timings: Object.assign({}, timings) });
  // Write a byte through the memory bus like a game would, and read back the
  // start of cartridge RAM: enough to test battery saves end to end.
  window.chromaticPlayerPoke = (addr, val) => {
    const emu = emulator();
    return emu && emu.writeMemory(addr, val);
  };
  window.chromaticPlayerExtRam = (n = 8) => {
    const emu = emulator();
    return emu ? Array.from(emu.readExtRam() || []).slice(0, n) : null;
  };
}
