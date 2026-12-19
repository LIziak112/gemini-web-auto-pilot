(() => {
'use strict';

  // --- src/content/raf-keepalive-main.mjs ---
  (() => {
    /**
     * MAIN-world background rAF unfreezer for Gemini Web (Angular / Lit / Material Web).
     *
     * Key invariants:
     * 1. Captures unpatched setTimeout/clearTimeout at document_start BEFORE Angular Zone.js loads.
     * 2. Fast-paths straight to native `origRaf` with zero wrapper allocations when the extension is paused
     *    (`documentElement.dataset.gwapActive === '0'`) and no hidden migration frames are in flight.
     * 3. Eliminates per-frame `{ nativeId, callback }` wrapper object allocations via flat parallel Maps.
     * 4. Preserves HTML `unsigned long > 0` handles, same-frame `cancelAnimationFrame`, `visible -> hidden`
     *    in-flight frame rescue, and monotonic timestamps across `hidden <-> visible` transitions.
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

      const pendingHidden = new Map();
      const fgCallbacks = new Map();
      const fgNativeIds = new Map();

      const isExtensionExplicitlyPaused = () => doc.documentElement?.dataset?.gwapActive === '0';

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
        fgCallbacks.set(vid, callback);
        const nativeId = origRaf.call(win, (nativeTs) => {
          const fn = fgCallbacks.get(vid);
          if (!fn) return;
          fgCallbacks.delete(vid);
          fgNativeIds.delete(vid);
          invokeFrameCallback(fn, monotonicNow(nativeTs));
        });
        // Guard against synchronous mock origRaf invocation that already cleared vid
        if (fgCallbacks.has(vid)) {
          fgNativeIds.set(vid, nativeId);
        }
      };

      const flushHiddenBatch = () => {
        hiddenBatchTimer = null;
        if (pendingHidden.size === 0) return;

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

        const frameIds = Array.from(pendingHidden.keys());
        const frameTs = monotonicNow();

        for (let i = 0; i < frameIds.length; i++) {
          const vid = frameIds[i];
          const cb = pendingHidden.get(vid);
          if (!cb) continue;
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
            if (doc.hidden === true && fgCallbacks.size > 0 && !isExtensionExplicitlyPaused()) {
              for (const [vid, callback] of Array.from(fgCallbacks.entries())) {
                const nativeId = fgNativeIds.get(vid);
                fgCallbacks.delete(vid);
                fgNativeIds.delete(vid);
                if (nativeId !== undefined && typeof origCaf === 'function') {
                  origCaf.call(win, nativeId);
                }
                pendingHidden.set(vid, callback);
              }
              scheduleHiddenBatch();
            } else if (doc.hidden !== true && pendingHidden.size > 0) {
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

          // Zero-overhead native bypass when Auto-Pilot is explicitly paused and no hidden state is active
          if (
            isExtensionExplicitlyPaused() &&
            doc.hidden !== true &&
            pendingHidden.size === 0 &&
            fgCallbacks.size === 0 &&
            lastTimestamp === 0
          ) {
            return origRaf.call(win, callback);
          }

          const vid = nextVirtualId;
          nextVirtualId = nextVirtualId >= VIRTUAL_ID_MAX ? VIRTUAL_ID_MIN : nextVirtualId + 1;

          if (doc.hidden === true && !isExtensionExplicitlyPaused()) {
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
            if (
              pendingHidden.size === 0 &&
              hiddenBatchTimer !== null &&
              typeof origClearTimeout === 'function'
            ) {
              origClearTimeout.call(win, hiddenBatchTimer);
              hiddenBatchTimer = null;
            }
            return;
          }
          if (fgCallbacks.delete(handle)) {
            const nativeId = fgNativeIds.get(handle);
            fgNativeIds.delete(handle);
            if (nativeId !== undefined && typeof origCaf === 'function') {
              origCaf.call(win, nativeId);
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
