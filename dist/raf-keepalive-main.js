(() => {
'use strict';

  // --- src/content/raf-keepalive-main.mjs ---
  (() => {
    /**
     * MAIN-world background rAF unfreezer for Gemini Web (Angular / Lit / Material Web).
     * Chromium pauses window.requestAnimationFrame (0 FPS) when document.hidden === true,
     * stalling Angular dialog/card hydration until the user focuses the tab.
     *
     * Key invariants:
     * 1. Captures native unpatched setTimeout/clearTimeout at document_start BEFORE Angular Zone.js loads,
     *    preventing extra Zone.js macrotask registration.
     * 2. Issues positive 32-bit integer virtual handles (0x40000000+) satisfying HTML `unsigned long > 0`.
     * 3. Coalesces hidden callbacks per frame batch (32ms) and checks per-callback cancellation inside the loop
     *    so same-frame `cancelAnimationFrame(id2)` called from `cb1` works per WHATWG HTML spec.
     * 4. Migrates in-flight foreground rAF callbacks when transitioning `visible -> hidden` so already-queued
     *    frames never freeze, and enforces monotonic frame timestamps across `hidden <-> visible` transitions.
     * 5. Uses non-enumerable Symbol marker with native function names (`requestAnimationFrame` / `cancelAnimationFrame`).
     */
    function installMainWorldRafKeepalive(win = globalThis.window, doc = globalThis.document) {
      const INSTALLED_FLAG = Symbol.for('__gwap_raf_keepalive_v2__');
      if (!win || !doc || win[INSTALLED_FLAG]) return false;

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
      const VIRTUAL_ID_MIN = 0x40000000;
      const VIRTUAL_ID_MAX = 0x7ffffff0;

      let nextVirtualId = VIRTUAL_ID_MIN;
      let lastTimestamp = 0;
      let hiddenBatchTimer = null;

      // Map<virtualId, callback>
      const pendingHidden = new Map();
      // Map<virtualId, { nativeId: number, callback: Function }>
      const pendingForeground = new Map();

      const monotonicNow = (candidateTs) => {
        const raw = Number.isFinite(candidateTs)
          ? candidateTs
          : win.performance && typeof win.performance.now === 'function'
            ? win.performance.now()
            : Date.now();
        if (raw > lastTimestamp) {
          lastTimestamp = raw;
        }
        return lastTimestamp;
      };

      const invokeFrameCallback = (cb, ts) => {
        try {
          cb(ts);
        } catch (err) {
          if (typeof win.reportError === 'function') {
            win.reportError(err);
          } else {
            origSetTimeout.call(win, () => {
              throw err;
            }, 0);
          }
        }
      };

      const scheduleForegroundNative = (vid, callback) => {
        const nativeId = origRaf.call(win, (nativeTs) => {
          if (!pendingForeground.delete(vid)) return;
          invokeFrameCallback(callback, monotonicNow(nativeTs));
        });
        pendingForeground.set(vid, { nativeId, callback });
      };

      const flushHiddenBatch = () => {
        hiddenBatchTimer = null;
        if (pendingHidden.size === 0) return;

        // If tab became visible before timer fired, hand pending callbacks back to native vsync rAF
        if (doc.hidden !== true) {
          const snapshotIds = Array.from(pendingHidden.keys());
          for (let i = 0; i < snapshotIds.length; i++) {
            const vid = snapshotIds[i];
            const cb = pendingHidden.get(vid);
            if (cb && pendingHidden.delete(vid)) {
              scheduleForegroundNative(vid, cb);
            }
          }
          return;
        }

        // Snapshot ONLY current-frame virtual IDs so newly scheduled rAFs inside callbacks run in the NEXT frame,
        // while keeping pendingHidden populated so same-frame cancelAnimationFrame(laterId) deletes before invocation!
        const frameIds = Array.from(pendingHidden.keys());
        const frameTs = monotonicNow();

        for (let i = 0; i < frameIds.length; i++) {
          const vid = frameIds[i];
          const cb = pendingHidden.get(vid);
          if (!cb) continue; // Cancelled by an earlier callback in the same frame!
          pendingHidden.delete(vid);
          invokeFrameCallback(cb, frameTs);
        }

        if (pendingHidden.size > 0 && doc.hidden === true) {
          scheduleHiddenBatch();
        }
      };

      function scheduleHiddenBatch() {
        if (hiddenBatchTimer !== null) return;
        hiddenBatchTimer = origSetTimeout.call(win, flushHiddenBatch, HIDDEN_FRAME_INTERVAL_MS);
      }

      if (typeof doc.addEventListener === 'function') {
        doc.addEventListener(
          'visibilitychange',
          () => {
            if (doc.hidden === true && pendingForeground.size > 0) {
              // Tab just hid: rescue in-flight native rAFs that would otherwise freeze at 0 FPS
              for (const [vid, entry] of Array.from(pendingForeground.entries())) {
                pendingForeground.delete(vid);
                if (typeof origCaf === 'function') {
                  origCaf.call(win, entry.nativeId);
                }
                pendingHidden.set(vid, entry.callback);
              }
              scheduleHiddenBatch();
            } else if (doc.hidden !== true && pendingHidden.size > 0) {
              // Tab returned to foreground: cancel fallback timer and migrate cleanly to native vsync
              if (hiddenBatchTimer !== null && typeof origClearTimeout === 'function') {
                origClearTimeout.call(win, hiddenBatchTimer);
                hiddenBatchTimer = null;
              }
              flushHiddenBatch();
            }
          },
          true,
        );
      }

      const patchedRaf = {
        requestAnimationFrame(callback) {
          if (typeof callback !== 'function') {
            return origRaf.call(win, callback);
          }
          const vid = nextVirtualId;
          nextVirtualId = nextVirtualId >= VIRTUAL_ID_MAX ? VIRTUAL_ID_MIN : nextVirtualId + 1;

          if (doc.hidden === true) {
            pendingHidden.set(vid, callback);
            scheduleHiddenBatch();
            return vid;
          }

          scheduleForegroundNative(vid, callback);
          return vid;
        },
      }.requestAnimationFrame;

      const patchedCaf = {
        cancelAnimationFrame(handle) {
          if (pendingHidden.delete(handle)) {
            if (pendingHidden.size === 0 && hiddenBatchTimer !== null && typeof origClearTimeout === 'function') {
              origClearTimeout.call(win, hiddenBatchTimer);
              hiddenBatchTimer = null;
            }
            return;
          }
          const fg = pendingForeground.get(handle);
          if (fg) {
            pendingForeground.delete(handle);
            if (typeof origCaf === 'function') {
              origCaf.call(win, fg.nativeId);
            }
            return;
          }
          if (typeof origCaf === 'function') {
            origCaf.call(win, handle);
          }
        },
      }.cancelAnimationFrame;

      win.requestAnimationFrame = patchedRaf;
      win.cancelAnimationFrame = patchedCaf;

      return true;
    }

    if (globalThis.window && globalThis.document) {
      installMainWorldRafKeepalive(globalThis.window, globalThis.document);
    }
  })();
})();
