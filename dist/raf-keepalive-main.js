(() => {
'use strict';

  // --- src/content/raf-keepalive-main.mjs ---
  const __mod_0 = (() => {
    /**
     * MAIN-world background rAF keepalive for Gemini Web.
     *
     * - Foreground (`document.hidden === false`): delegates directly to native `requestAnimationFrame`
     *   and returns the native handle while tracking in-flight callbacks so any pending frame at the
     *   moment of a `visible -> hidden` tab switch is cancelled on native rAF and rescued into the
     *   hidden queue (preventing single-flight UI render schedulers from deadlocking on tab switch).
     * - Background (`document.hidden === true`): queues onto unpatched `setTimeout(32ms)` captured at
     *   `document_start` and drains up to 4 microtask-chained rAF batches per `RAF_WAKE_EVENT`.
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

      const INSTALLED_FLAG = Symbol.for('__gwap_raf_keepalive_v3__');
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
      const VIRTUAL_ID_MIN = 0x60000000;
      const VIRTUAL_ID_MAX = 0x7ffffff0;

      let nextVirtualId = VIRTUAL_ID_MIN;
      let lastTimestamp = 0;
      let hiddenBatchTimer = null;
      const inFlightFg = new Map();
      const pendingHidden = new Map();

      const isPaused = () => doc.documentElement?.dataset?.gwapActive === '0';
      const readNow = () =>
        win.performance && typeof win.performance.now === 'function'
          ? win.performance.now()
          : Date.now();

      const monotonicTs = (candidateTs) => {
        const raw = Number.isFinite(candidateTs) ? candidateTs : readNow();
        if (raw > lastTimestamp) lastTimestamp = raw;
        return lastTimestamp;
      };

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

      function rescueInFlightForegroundFrames() {
        if (doc.hidden !== true || inFlightFg.size === 0 || isPaused()) return false;
        const entries = Array.from(inFlightFg.entries());
        inFlightFg.clear();
        for (let i = 0; i < entries.length; i++) {
          const [nid, cb] = entries[i];
          if (typeof origCaf === 'function') {
            origCaf.call(win, nid);
          }
          pendingHidden.set(nid, cb);
        }
        return entries.length > 0;
      }

      function flushHiddenBatch() {
        hiddenBatchTimer = null;
        rescueInFlightForegroundFrames();
        if (pendingHidden.size === 0) return;

        const ids = Array.from(pendingHidden.keys());
        const ts = monotonicTs(readNow());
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
            if (doc.hidden === true) {
              if (rescueInFlightForegroundFrames()) {
                scheduleHiddenBatch();
              }
            } else if (pendingHidden.size > 0) {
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
            rescueInFlightForegroundFrames();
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
              rescueInFlightForegroundFrames();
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
          if (typeof callback !== 'function' || isPaused()) {
            return origRaf.call(win, callback);
          }
          if (doc.hidden !== true) {
            let nativeId = 0;
            let settled = false;
            let hasAssignedId = false;
            nativeId = origRaf.call(win, (ts) => {
              settled = true;
              if (hasAssignedId) inFlightFg.delete(nativeId);
              callback(monotonicTs(ts));
            });
            hasAssignedId = true;
            if (!settled) {
              inFlightFg.set(nativeId, callback);
            }
            return nativeId;
          }

          rescueInFlightForegroundFrames();
          let id = nextVirtualId;
          nextVirtualId = nextVirtualId >= VIRTUAL_ID_MAX ? VIRTUAL_ID_MIN : nextVirtualId + 1;
          while (pendingHidden.has(id)) {
            id = nextVirtualId;
            nextVirtualId = nextVirtualId >= VIRTUAL_ID_MAX ? VIRTUAL_ID_MIN : nextVirtualId + 1;
          }
          pendingHidden.set(id, callback);
          scheduleHiddenBatch();
          return id;
        },
      }.requestAnimationFrame;

      win.cancelAnimationFrame = {
        cancelAnimationFrame(handle) {
          if (inFlightFg.delete(handle)) {
            if (typeof origCaf === 'function') {
              origCaf.call(win, handle);
            }
            return;
          }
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
