/*
 * The only code that calls into the vendored binjgb emulator
 * (../vendor/binjgb/): instantiating it, running frames, drawing, audio,
 * joypad and cartridge RAM. Loaded on intent by engine.js.
 *
 * The emulator setup, ext RAM file-data handling, joypad calls and the
 * Web Audio buffer scheduling are adapted from binjgb's docs/simple.js:
 *   Copyright (C) 2020 Ben Smith. MIT license, see ../vendor/binjgb/LICENSE.
 * Rewind, palettes, SGB borders, save states and fast-forward are dropped.
 */
import { SCREEN_WIDTH, SCREEN_HEIGHT } from './config.js';

const CPU_TICKS_PER_SECOND = 4194304;
const EVENT_NEW_FRAME = 1;
const EVENT_AUDIO_BUFFER_FULL = 2;
const EVENT_UNTIL_TICKS = 4;

const AUDIO_FRAMES = 2048;        // sample frames per emulator audio buffer
const AUDIO_LATENCY_SEC = 0.09;   // how far ahead of the audio clock we schedule
const MAX_STEP_SEC = 0.1;         // never emulate more than this per animation frame
const CGB_COLOR_CURVE = 2;        // same default as binjgb's simple.js
const MIN_PRESS_FRAMES = 2;       // a press is held at least this many frames
const RATE_NUDGE_MAX = 0.01;      // pacing may run at most 1% fast or slow
const RATE_NUDGE_GAIN = 0.25;     // how strongly the audio queue error steers the rate
const QUEUE_SMOOTHING = 0.05;     // weight of each frame in the moving average of queued audio
const AUDIO_RESTART_MARGIN_SEC = 0.005;
const AUDIO_MAX_AHEAD_SEC = 0.5;
const SAMPLE_GAIN = 0.5;          // unsigned 8-bit samples are scaled to [0, 0.5]

const JOYP_FN = {
  up: '_set_joyp_up', down: '_set_joyp_down', left: '_set_joyp_left',
  right: '_set_joyp_right', a: '_set_joyp_A', b: '_set_joyp_B',
  start: '_set_joyp_start', select: '_set_joyp_select',
};

/** Hand binjgb a module compiled by engine.js through its documented instantiateWasm hook. */
export function instantiateBinjgb(compiled) {
  return new Promise((resolve, reject) => {
    let p;
    try {
      p = window.Binjgb({
        instantiateWasm(imports, done) {
          WebAssembly.instantiate(compiled, imports).then((inst) => done(inst), reject);
          return {};
        },
        onAbort: (what) => reject(new Error(String(what))),
        print() {},   // binjgb logs each ROM's header fields to stdout; keep the console quiet
      });
    } catch (err) {
      reject(err);
      return;
    }
    p.then(resolve, reject);
  });
}

export class GBEmulator {
  /**
   * @param {object} module    resolved Binjgb() module
   * @param {ArrayBuffer} rom
   * @param {AudioContext} audioCtx  created inside a user gesture
   * @param {HTMLCanvasElement} canvas
   */
  constructor(module, rom, audioCtx, canvas) {
    this.m = module;
    this.ctx = audioCtx;
    // binjgb wants the ROM size rounded up to 32 KiB.
    const size = (rom.byteLength + 0x7fff) & ~0x7fff;
    this.romPtr = module._malloc(size);
    this.heap(this.romPtr, size).fill(0).set(new Uint8Array(rom));
    this.e = module._emulator_new_simple(
      this.romPtr, size, audioCtx.sampleRate, AUDIO_FRAMES, CGB_COLOR_CURVE);
    if (!this.e) {
      module._free(this.romPtr);
      throw new Error('This ROM could not be started by the emulator.');
    }

    // The _set_joyp_* calls only reach the game once the default joypad
    // callback is installed (simple.js does this in its Rewind setup). It
    // records input changes into a small joypad buffer.
    this.joypadPtr = module._joypad_new();
    module._emulator_set_default_joypad_callback(this.e, this.joypadPtr);

    this.frameBufPtr = module._get_frame_buffer_ptr(this.e);
    this.frameBufSize = module._get_frame_buffer_size(this.e);
    this.audioBufPtr = module._get_audio_buffer_ptr(this.e);
    // Cached views of the frame and audio buffers, rebuilt only if wasm memory
    // grows (which detaches the old buffer), so the run loop allocates nothing.
    this.viewBuf = null;
    this.frameView = null;
    this.audioView = null;
    this.refreshViews();

    this.c2d = canvas.getContext('2d', { alpha: false });
    this.image = this.c2d.createImageData(SCREEN_WIDTH, SCREEN_HEIGHT);
    this.frameDirty = false;
    this.framesDrawn = 0;

    this.gain = audioCtx.createGain();
    this.gain.connect(audioCtx.destination);
    this.nextAudioSec = 0;
    this.queueAvg = AUDIO_LATENCY_SEC;

    this.targetTicks = this.ticks;
    this.lastMs = 0;
    this.buttons = Object.create(null);
    this.pressFrame = Object.create(null);
    this.releaseAfter = new Set();
    this.frameCount = 0;
    this.onExtRamWrite = null;
  }

  // Fresh view every time: wasm memory can grow and detach older views.
  heap(ptr, len) { return new Uint8Array(this.m.HEAP8.buffer, ptr, len); }

  refreshViews() {
    const buf = this.m.HEAP8.buffer;
    this.viewBuf = buf;
    this.frameView = new Uint8Array(buf, this.frameBufPtr, this.frameBufSize);
    this.audioView = new Uint8Array(buf, this.audioBufPtr, AUDIO_FRAMES * 2);
  }

  get ticks() { return this.m._emulator_get_ticks_f64(this.e); }

  setButton(name, down) {
    down = !!down;
    if (down) {
      this.releaseAfter.delete(name);
      if (this.buttons[name]) return;
      this.pressFrame[name] = this.frameCount;
    } else {
      if (!this.buttons[name]) return;
      // A tap shorter than a couple of frames would never be seen by the
      // game's once-per-frame joypad poll; hold it until it has been.
      if (this.frameCount - this.pressFrame[name] < MIN_PRESS_FRAMES) {
        this.releaseAfter.add(name);
        return;
      }
    }
    this.buttons[name] = down;
    this.m[JOYP_FN[name]](this.e, down ? 1 : 0);
  }

  applyLatchedReleases() {
    for (const name of this.releaseAfter) {
      if (this.frameCount - this.pressFrame[name] >= MIN_PRESS_FRAMES) {
        this.releaseAfter.delete(name);
        this.buttons[name] = false;
        this.m[JOYP_FN[name]](this.e, 0);
      }
    }
  }

  /** Write a byte through the memory bus, as the game would (?debug=1 save tests). */
  writeMemory(addr, value) {
    return this.m._emulator_write_mem(this.e, addr, value);
  }

  setMuted(muted) {
    // Keep feeding audio while muted so the audio clock stays in step.
    this.gain.gain.value = muted ? 0 : 1;
  }

  /* ---- cartridge RAM ---- */

  withExtRam(cb) {
    const fd = this.m._ext_ram_file_data_new(this.e);
    try {
      const ptr = this.m._get_file_data_ptr(fd);
      const size = this.m._get_file_data_size(fd);
      return cb(fd, ptr, size);
    } finally {
      this.m._file_data_delete(fd);
      // simple.js also frees the struct after file_data_delete.
      this.m._free(fd);
    }
  }

  get extRamSize() { return this.withExtRam((fd, ptr, size) => size); }

  loadExtRam(bytes) {
    if (!bytes || !bytes.byteLength) return false;
    return this.withExtRam((fd, ptr, size) => {
      if (size === 0 || size !== bytes.byteLength) return false;
      this.heap(ptr, size).set(bytes);
      this.m._emulator_read_ext_ram(this.e, fd);
      return true;
    });
  }

  readExtRam() {
    return this.withExtRam((fd, ptr, size) => {
      if (size === 0) return null;
      this.m._emulator_write_ext_ram(this.e, fd);
      return this.heap(ptr, size).slice();
    });
  }

  /* ---- timing ---- */

  /** Call once per animation frame while running. Allocates nothing per frame
   *  (Web Audio needs a new AudioBuffer + source node per ~46 ms audio chunk). */
  step(nowMs) {
    let dt = this.lastMs ? (nowMs - this.lastMs) / 1000 : 1 / 60;
    this.lastMs = nowMs;
    if (dt > MAX_STEP_SEC) dt = MAX_STEP_SEC;   // tab stall: skip, don't fast-forward
    if (dt < 0) dt = 0;

    // Emulation is paced by wall-clock time, nudged by at most ±1% so the
    // queue of scheduled audio stays near its target. This keeps 59.7 fps at
    // any display refresh rate and avoids drifting into audio underruns.
    let rate = 1;
    if (this.ctx.state === 'running' && this.nextAudioSec) {
      const queued = this.nextAudioSec - this.ctx.currentTime;
      this.queueAvg += (queued - this.queueAvg) * QUEUE_SMOOTHING;
      const target = AUDIO_LATENCY_SEC + (AUDIO_FRAMES / this.ctx.sampleRate) / 2;
      const err = target - this.queueAvg;
      rate = 1 + Math.max(-RATE_NUDGE_MAX, Math.min(RATE_NUDGE_MAX, err * RATE_NUDGE_GAIN));
    }

    this.targetTicks += dt * rate * CPU_TICKS_PER_SECOND;
    this.runUntil(this.targetTicks);

    if (this.frameDirty) {
      this.c2d.putImageData(this.image, 0, 0);
      this.frameDirty = false;
      this.framesDrawn++;
    }
  }

  runUntil(ticks) {
    const m = this.m, e = this.e;
    for (;;) {
      const ev = m._emulator_run_until_f64(e, ticks);
      if (ev & EVENT_NEW_FRAME) {
        this.frameCount++;
        if (this.releaseAfter.size) this.applyLatchedReleases();
        if (m.HEAP8.buffer !== this.viewBuf) this.refreshViews();
        this.image.data.set(this.frameView);
        this.frameDirty = true;
      }
      if (ev & EVENT_AUDIO_BUFFER_FULL) this.pushAudio();
      if (ev & EVENT_UNTIL_TICKS) break;
    }
    if (m._emulator_was_ext_ram_updated(e) && this.onExtRamWrite) this.onExtRamWrite();
  }

  pushAudio() {
    const ctx = this.ctx;
    if (ctx.state !== 'running') return;
    const now = ctx.currentTime;
    if (this.nextAudioSec < now + AUDIO_RESTART_MARGIN_SEC) {
      // First buffer, or we fell behind (stall): restart the queue.
      this.nextAudioSec = now + AUDIO_LATENCY_SEC;
      this.queueAvg = AUDIO_LATENCY_SEC;
    } else if (this.nextAudioSec > now + AUDIO_MAX_AHEAD_SEC) {
      return; // far ahead (should not happen); drop rather than add latency
    }
    if (this.m.HEAP8.buffer !== this.viewBuf) this.refreshViews();
    const src = this.audioView;
    const buf = ctx.createBuffer(2, AUDIO_FRAMES, ctx.sampleRate);
    const l = buf.getChannelData(0), r = buf.getChannelData(1);
    // binjgb gives unsigned 8-bit interleaved stereo.
    for (let i = 0; i < AUDIO_FRAMES; i++) {
      l[i] = src[2 * i] / 255 * SAMPLE_GAIN;
      r[i] = src[2 * i + 1] / 255 * SAMPLE_GAIN;
    }
    const node = ctx.createBufferSource();
    node.buffer = buf;
    node.connect(this.gain);
    node.start(this.nextAudioSec);
    this.nextAudioSec += AUDIO_FRAMES / ctx.sampleRate;
  }

  /** Reset pacing after a pause so we do not try to catch up. */
  resetClock() {
    this.lastMs = 0;
    this.targetTicks = this.ticks;
    this.nextAudioSec = 0;
  }

  destroy() {
    if (!this.e) return;
    this.m._emulator_delete(this.e);
    this.m._joypad_delete(this.joypadPtr);
    this.m._free(this.romPtr);
    this.e = 0;
    try { this.gain.disconnect(); } catch (_) { /* already disconnected */ }
  }
}
