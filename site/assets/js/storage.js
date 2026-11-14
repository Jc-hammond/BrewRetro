// Web Storage that never throws. Storage can be blocked (privacy settings, sandboxed frames) or
// full: reads then return undefined and writes return false, so callers can fall back to memory.

function guarded(areaName) {
  return {
    /** The stored string, null when the key is absent, undefined when storage is unavailable. */
    get(key) {
      try { return window[areaName].getItem(key); } catch { return undefined; }
    },
    set(key, value) {
      try { window[areaName].setItem(key, value); return true; } catch { return false; }
    },
    remove(key) {
      try { window[areaName].removeItem(key); return true; } catch { return false; }
    },
  };
}

export const local = guarded('localStorage');
export const session = guarded('sessionStorage');
