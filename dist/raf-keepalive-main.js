(() => {
'use strict';

  // --- src/content/raf-keepalive-main.mjs ---
  (() => {
    /**
     * MAIN-world background rAF unfreezer & lazy ShadowRoot hook for Gemini Web (Angular / Lit / Material Web).
     *
     * Key invariants:
     * 1. Captures unpatched setTimeout/clearTimeout at document_start BEFORE Angular Zone.js loads.
     * 2. Fast-paths straight to native `origRaf` with zero wrapper allocations when the extension is paused
     *    (`documentElement.dataset.gwapActive === '0'`) and no hidden migration frames are in flight.
     * 3. Eliminates per-frame `{ nativeId, callback }` wrapper object allocations via flat parallel Maps.
     * 4. Preserves HTML `unsigned long > 0` handles, same-frame `cancelAnimationFrame`, `visible -> hidden`
     *    in-flight frame rescue, and monotonic timestamps across `hidden <-> visible` transitions.
     * 5. Hooks `Element.prototype.attachShadow` with microtask coalescing and connectedness verification
     *    so Custom Elements that lazily attach open ShadowRoots inside the live DOM deterministically notify
     *    the Isolated World while ignoring detached off-DOM elements.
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
        // cross-origin top access is safe to continue when protocol is standard web frame
      }
      const INSTALLED_FLAG = Symbol.for('__gwap_raf_keepalive_v2__');
      const SHADOW_HOOK_FLAG = Symbol.for('__gwap_shadow_hook_v1__');
      const SHADOW_ATTACHED_EVENT = '__gwap_shadow_attached__';
      const RAF_WAKE_EVENT = '__gwap_raf_wake__';

      const elemProto = win?.Element?.prototype;
      if (elemProto && typeof elemProto.attachShadow === 'function' && !elemProto[SHADOW_HOOK_FLAG]) {
        const origAttachShadow = elemProto.attachShadow;
        const origTimeoutForShadow =
          typeof win?.setTimeout === 'function' ? win.setTimeout : setTimeout;
        const pendingHostsByDoc = new WeakMap();

        try {
          Object.defineProperty(elemProto, SHADOW_HOOK_FLAG, {
            value: true,
            enumerable: false,
            configurable: false,
            writable: false,
          });
        } catch {
          elemProto[SHADOW_HOOK_FLAG] = true;
        }

        const scheduleShadowSignal = (hostEl, targetDoc, targetWin) => {
          if (!targetDoc || typeof targetDoc.dispatchEvent !== 'function') return;
          if (targetDoc.documentElement?.dataset?.gwapActive === '0') return;
          let hosts = pendingHostsByDoc.get(targetDoc);
          if (hosts) {
            hosts.push(hostEl);
            return;
          }
          hosts = [hostEl];
          pendingHostsByDoc.set(targetDoc, hosts);

          const emit = () => {
            pendingHostsByDoc.delete(targetDoc);
            if (targetDoc.documentElement?.dataset?.gwapActive === '0') return;
            let anyConnected = false;
            for (let i = 0; i < hosts.length; i++) {
              if (hosts[i] && hosts[i].isConnected !== false) {
                anyConnected = true;
                break;
              }
            }
            if (!anyConnected) return;

            const EventCtor =
              typeof targetWin?.Event === 'function'
                ? targetWin.Event
                : typeof globalThis.Event === 'function'
                  ? globalThis.Event
                  : null;
            const evt = EventCtor ? new EventCtor(SHADOW_ATTACHED_EVENT) : { type: SHADOW_ATTACHED_EVENT };
            try {
              targetDoc.dispatchEvent(evt);
            } catch {
              // ignore detached document dispatch
            }
          };

          if (typeof targetWin?.queueMicrotask === 'function') {
            targetWin.queueMicrotask(emit);
          } else if (typeof globalThis.queueMicrotask === 'function') {
            globalThis.queueMicrotask(emit);
          } else {
            origTimeoutForShadow.call(targetWin || win, emit, 0);
          }
        };

        elemProto.attachShadow = {
          attachShadow(init) {
            const sr = origAttachShadow.call(this, init);
            if (
              sr &&
              (!init || init.mode !== 'closed') &&
              this?.id !== 'gwap-hud-host'
            ) {
              const targetDoc = this?.ownerDocument || doc;
              const targetWin = targetDoc?.defaultView || win;
              scheduleShadowSignal(this, targetDoc, targetWin);
            }
            return sr;
          },
        }.attachShadow;
      }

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
        const MAX_WAKE_BATCHES = 4;
        const drainHiddenBudget = (budgetRef) => {
          while (
            budgetRef.remaining > 0 &&
            pendingHidden.size > 0 &&
            doc.hidden === true &&
            !isExtensionExplicitlyPaused()
          ) {
            budgetRef.remaining -= 1;
            if (hiddenBatchTimer !== null && typeof origClearTimeout === 'function') {
              origClearTimeout.call(win, hiddenBatchTimer);
              hiddenBatchTimer = null;
            }
            flushHiddenBatch();
          }
        };

        const enqueueMicrotask =
          typeof win?.queueMicrotask === 'function'
            ? win.queueMicrotask.bind(win)
            : typeof globalThis.queueMicrotask === 'function'
              ? globalThis.queueMicrotask.bind(globalThis)
              : null;

        let wakeMicrotaskInFlight = false;
        doc.addEventListener(
          RAF_WAKE_EVENT,
          () => {
            if (doc.hidden !== true || isExtensionExplicitlyPaused()) return;
            const budgetRef = { remaining: MAX_WAKE_BATCHES };
            drainHiddenBudget(budgetRef);
            if (!enqueueMicrotask || wakeMicrotaskInFlight || budgetRef.remaining <= 0) return;
            wakeMicrotaskInFlight = true;
            let hop = 0;
            const stepMicrotaskDrain = () => {
              hop += 1;
              if (doc.hidden !== true || isExtensionExplicitlyPaused() || budgetRef.remaining <= 0) {
                wakeMicrotaskInFlight = false;
                return;
              }
              if (pendingHidden.size > 0) {
                drainHiddenBudget(budgetRef);
              }
              if (
                hop < 6 &&
                budgetRef.remaining > 0 &&
                doc.hidden === true &&
                !isExtensionExplicitlyPaused()
              ) {
                enqueueMicrotask(stepMicrotaskDrain);
              } else {
                wakeMicrotaskInFlight = false;
              }
            };
            enqueueMicrotask(stepMicrotaskDrain);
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
