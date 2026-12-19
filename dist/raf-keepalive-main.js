(() => {
'use strict';

// --- src/content/raf-keepalive-main.mjs ---
/**
 * MAIN-world background rAF unfreezer for Gemini Web (Angular / Lit / Material Web).
 * Chromium pauses window.requestAnimationFrame (0 FPS) when document.hidden === true,
 * stalling Angular dialog/card hydration until the user focuses the tab.
 * When hidden, falls back to setTimeout(32ms); when visible, uses native 60/120Hz rAF untouched.
 */
function installMainWorldRafKeepalive(win = globalThis.window, doc = globalThis.document) {
  if (!win || !doc || win.__GWAP_RAF_KEEPALIVE__) return false;
  const origRaf = win.requestAnimationFrame;
  const origCaf = win.cancelAnimationFrame;
  if (typeof origRaf !== 'function') return false;

  win.__GWAP_RAF_KEEPALIVE__ = true;
  const fallbackTimers = new Map();
  let nextFallbackId = -1;

  win.requestAnimationFrame = function gwapRequestAnimationFrame(callback) {
    if (typeof callback !== 'function') {
      return origRaf.call(win, callback);
    }
    if (doc.hidden === true) {
      const id = nextFallbackId;
      nextFallbackId -= 1;
      const timerId = win.setTimeout(() => {
        fallbackTimers.delete(id);
        const now = win.performance && typeof win.performance.now === 'function'
          ? win.performance.now()
          : Date.now();
        callback(now);
      }, 32);
      fallbackTimers.set(id, timerId);
      return id;
    }
    return origRaf.call(win, callback);
  };

  win.cancelAnimationFrame = function gwapCancelAnimationFrame(handle) {
    if (typeof handle === 'number' && handle < 0 && fallbackTimers.has(handle)) {
      win.clearTimeout(fallbackTimers.get(handle));
      fallbackTimers.delete(handle);
      return;
    }
    if (typeof origCaf === 'function') {
      origCaf.call(win, handle);
    }
  };

  return true;
}

if (globalThis.window && globalThis.document) {
  installMainWorldRafKeepalive(globalThis.window, globalThis.document);
}
})();
