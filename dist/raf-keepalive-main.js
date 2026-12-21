(() => {
'use strict';

  // --- src/content/raf-keepalive-main.mjs ---
  const __mod_0 = (() => {
    /**
     * MAIN-world background rAF keepalive for Gemini Web.
     *
     * When `document.hidden === false` (foreground), passes straight through to native
     * `requestAnimationFrame` with zero wrapper allocations or virtual-ID maps.
     * When `document.hidden === true` (background) and Auto-Pilot is active, falls back
     * to unpatched `setTimeout(32ms)` and drains up to 4 chained rAF batches on `RAF_WAKE_EVENT`.
     */
    function installMainWorldRafKeepalive(win = globalThis.window, doc = globalThis.document) {
      if (!win || !doc) return false;
      try {
        if (win.top && win !== win.top) {
          const proto = win.location?.protocol;
          if (
            typeof proto === 'string' &&
            proto !== 'https:' &&
            proto !== 'http:' &&
            proto !== 'about:' &&
            proto !== 'blob:'
          ) {
            return false;
          }
        }
      } catch {
        // Cross-origin top frame check is safe to continue on standard web protocols
      }

      const INSTALLED_FLAG = Symbol.for('__gwap_raf_keepalive_v2__');
      const RAF_WAKE_EVENT = '__gwap_raf_wake__';
      if (win[INSTALLED_FLAG]) return false;

      const origRaf = win.requestAnimationFrame;
      const origCaf = win.cancelAnimationFrame;
      const origSetTimeout = win.setTimeout;
      const origClearTimeout = win.clearTimeout;
      if (typeof origRaf !== 'function' || typeof origSetTimeout !== 'function') return false;

      try {
        Object.defineProperty(win, INSTALLED_FLAG, {
          value: true,
          enumerable: false,
          configurable: false,
          writable: false,
        });
      } catch {
        win[INSTALLED_FLAG] = true;
      }

      const HIDDEN_FRAME_INTERVAL_MS = 32;
      const MAX_WAKE_BATCHES = 4;
      const VIRTUAL_ID_MIN = 0x40000000;
      const VIRTUAL_ID_MAX = 0x7ffffff0;

      let nextVirtualId = VIRTUAL_ID_MIN;
      let hiddenBatchTimer = null;
      const pendingHidden = new Map();

      const isPaused = () => doc.documentElement?.dataset?.gwapActive === '0';
      const readNow = () =>
        win.performance && typeof win.performance.now === 'function'
          ? win.performance.now()
          : Date.now();

      const invokeCallback = (cb, ts) => {
        try {
          cb(ts);
        } catch (err) {
          if (typeof win.reportError === 'function') win.reportError(err);
          else origSetTimeout.call(win, () => { throw err; }, 0);
        }
      };

      function scheduleHiddenBatch() {
        if (hiddenBatchTimer !== null) return;
        hiddenBatchTimer = origSetTimeout.call(win, flushHiddenBatch, HIDDEN_FRAME_INTERVAL_MS);
      }

      function flushHiddenBatch() {
        hiddenBatchTimer = null;
        if (pendingHidden.size === 0) return;

        const ids = Array.from(pendingHidden.keys());
        const ts = readNow();
        for (let i = 0; i < ids.length; i++) {
          const id = ids[i];
          const cb = pendingHidden.get(id);
          if (!cb) continue;
          pendingHidden.delete(id);
          invokeCallback(cb, ts);
        }
        if (pendingHidden.size > 0 && doc.hidden === true && !isPaused()) {
          scheduleHiddenBatch();
        }
      }

      if (typeof doc.addEventListener === 'function') {
        doc.addEventListener(
          'visibilitychange',
          () => {
            if (doc.hidden !== true && pendingHidden.size > 0) {
              if (hiddenBatchTimer !== null && typeof origClearTimeout === 'function') {
                origClearTimeout.call(win, hiddenBatchTimer);
                hiddenBatchTimer = null;
              }
              flushHiddenBatch();
            }
          },
          true,
        );

        const enqueueMicrotask =
          typeof win.queueMicrotask === 'function'
            ? win.queueMicrotask.bind(win)
            : typeof globalThis.queueMicrotask === 'function'
              ? globalThis.queueMicrotask.bind(globalThis)
              : null;

        let wakeMicrotaskInFlight = false;
        doc.addEventListener(
          RAF_WAKE_EVENT,
          () => {
            if (doc.hidden !== true || isPaused()) return;
            let remaining = MAX_WAKE_BATCHES;
            const drain = () => {
              while (remaining > 0 && pendingHidden.size > 0 && doc.hidden === true && !isPaused()) {
                remaining -= 1;
                if (hiddenBatchTimer !== null && typeof origClearTimeout === 'function') {
                  origClearTimeout.call(win, hiddenBatchTimer);
                  hiddenBatchTimer = null;
                }
                flushHiddenBatch();
              }
            };
            drain();
            if (!enqueueMicrotask || wakeMicrotaskInFlight || remaining <= 0) return;
            wakeMicrotaskInFlight = true;
            let hop = 0;
            const step = () => {
              hop += 1;
              if (doc.hidden !== true || isPaused() || remaining <= 0) {
                wakeMicrotaskInFlight = false;
                return;
              }
              if (pendingHidden.size > 0) drain();
              if (hop < 6 && remaining > 0 && doc.hidden === true && !isPaused()) {
                enqueueMicrotask(step);
              } else {
                wakeMicrotaskInFlight = false;
              }
            };
            enqueueMicrotask(step);
          },
          true,
        );
      }

      win.requestAnimationFrame = {
        requestAnimationFrame(callback) {
          if (typeof callback !== 'function' || doc.hidden !== true || isPaused()) {
            return origRaf.call(win, callback);
          }
          const id = nextVirtualId;
          nextVirtualId = nextVirtualId >= VIRTUAL_ID_MAX ? VIRTUAL_ID_MIN : nextVirtualId + 1;
          pendingHidden.set(id, callback);
          scheduleHiddenBatch();
          return id;
        },
      }.requestAnimationFrame;

      win.cancelAnimationFrame = {
        cancelAnimationFrame(handle) {
          if (pendingHidden.delete(handle)) {
            if (pendingHidden.size === 0 && hiddenBatchTimer !== null && typeof origClearTimeout === 'function') {
              origClearTimeout.call(win, hiddenBatchTimer);
              hiddenBatchTimer = null;
            }
            return;
          }
          if (typeof origCaf === 'function') {
            origCaf.call(win, handle);
          }
        },
      }.cancelAnimationFrame;

      return true;
    }

    if (globalThis.window && globalThis.document) {
      installMainWorldRafKeepalive(globalThis.window, globalThis.document);
    }

    return { installMainWorldRafKeepalive };
  })();
})();
