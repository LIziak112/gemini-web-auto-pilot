import {
  STORAGE_KEY_POLICY,
  SESSION_KEY_TABS,
  PORT_NAME_KEEPALIVE,
  PORT_ROTATE_INTERVAL_MS,
  SW_HEARTBEAT_ALARM_NAME,
  SW_HEARTBEAT_PERIOD_MINUTES,
  BREAKER_STATES,
  MSG_TYPES,
  computeEffectiveEnabled,
  normalizePolicyConfig,
} from '../shared/contracts.mjs';
import { TabRegistry } from './tab-registry.mjs';

export const SW_ACTIVE_POLL_INTERVAL_MS = 1500;
export const SW_WARM_IDLE_POLL_INTERVAL_MS = 10_000;
const ACTIVE_WINDOW_MS = 90_000;
const COLD_IDLE_WINDOW_MS = 300_000;

async function safeInvokeAsync(fn) {
  try {
    await fn();
  } catch {
    // Ignore errors from mock/non-supporting environments or closed tabs/ports
  }
}

function safePostMessage(port, payload) {
  if (!port || typeof port.postMessage !== 'function') return false;
  try {
    port.postMessage(payload);
    return true;
  } catch {
    return false;
  }
}

function setTabAutoDiscardable(chromeApi, tabId, autoDiscardable) {
  if (!chromeApi?.tabs?.update) return;
  void safeInvokeAsync(() => chromeApi.tabs.update(tabId, { autoDiscardable }));
}

function isEntryEffectiveEnabled(entry, globalEnabled) {
  return computeEffectiveEnabled(globalEnabled, entry?.tabEnabledOverride ?? null);
}

function shouldProtectTabFromDiscard(entry, globalEnabled) {
  if (!entry) return false;
  if (!isEntryEffectiveEnabled(entry, globalEnabled)) return false;
  if (entry.breakerState && entry.breakerState !== BREAKER_STATES.CLOSED) return false;
  return true;
}

function updateTabBadge(chromeApi, tabId, entry, globalEnabled) {
  if (!chromeApi?.action || !entry) return;

  let text = '';
  let color = '';
  if (entry.breakerState && entry.breakerState !== BREAKER_STATES.CLOSED) {
    text = '!';
    color = '#d93025';
  } else if (!isEntryEffectiveEnabled(entry, globalEnabled)) {
    text = 'OFF';
    color = '#5f6368';
  } else if (entry.approvedCount > 0) {
    text = String(entry.approvedCount);
    color = '#1e8e3e';
  }

  void safeInvokeAsync(() => chromeApi.action.setBadgeText?.({ tabId, text }));
  if (color) {
    void safeInvokeAsync(() => chromeApi.action.setBadgeBackgroundColor?.({ tabId, color }));
  }
}

export function initBackgroundServiceWorker({
  chromeApi = globalThis.chrome,
  timerApi = globalThis,
  nowFn = null,
} = {}) {
  const getNow = typeof nowFn === 'function'
    ? nowFn
    : typeof timerApi?.now === 'function'
      ? () => timerApi.now()
      : () => Date.now();

  const registry = new TabRegistry({ timerApi, nowFn: getNow });
  let policy = normalizePolicyConfig();
  let disposed = false;
  const hasAsyncHydration = Boolean(
    chromeApi?.storage?.local?.get || chromeApi?.storage?.session?.get,
  );
  let hydrated = !hasAsyncHydration;
  let activePollHandle = null;
  let currentPollIntervalMs = 0;
  const lastDiscardSettingByTab = new Map();

  const syncTabDiscardProtection = (entry) => {
    if (!entry || typeof entry.tabId !== 'number') return;
    const desiredAutoDiscardable = !shouldProtectTabFromDiscard(entry, policy.globalEnabled);
    if (lastDiscardSettingByTab.get(entry.tabId) === desiredAutoDiscardable) return;
    lastDiscardSettingByTab.set(entry.tabId, desiredAutoDiscardable);
    setTabAutoDiscardable(chromeApi, entry.tabId, desiredAutoDiscardable);
  };

  // Compute 3-tier adaptive polling interval:
  // - 1500ms (ACTIVE_TASK): active streaming, pending timers, or activity within 90s
  // - 10000ms (WARM_IDLE): connected & enabled tab idle for 90s..300s
  // - 0 (COLD_IDLE -> stop interval so MV3 SW sleeps; MutationObserver wakes on demand): >300s idle or all paused/tripped
  const computeDesiredPollIntervalMs = () => {
    if (disposed || !policy.globalEnabled) return 0;
    const now = getNow();
    let hasWarmTab = false;

    for (const entry of registry.tabs.values()) {
      if (!entry.port) continue;
      if (!isEntryEffectiveEnabled(entry, policy.globalEnabled)) continue;
      if (entry.breakerState && entry.breakerState !== BREAKER_STATES.CLOSED) continue;

      const idleMs = Math.max(0, now - (entry.lastActivityAt || entry.lastSeenAt || now));
      if (entry.isStreamingActive || entry.timers.size > 0 || idleMs < ACTIVE_WINDOW_MS) {
        return SW_ACTIVE_POLL_INTERVAL_MS;
      }
      if (idleMs < COLD_IDLE_WINDOW_MS) {
        hasWarmTab = true;
      }
    }

    return hasWarmTab ? SW_WARM_IDLE_POLL_INTERVAL_MS : 0;
  };

  const stopActivePoll = () => {
    if (activePollHandle !== null) {
      if (typeof timerApi?.clearInterval === 'function') {
        timerApi.clearInterval(activePollHandle);
      }
      activePollHandle = null;
    }
    currentPollIntervalMs = 0;
  };

  const ensureActivePoll = () => {
    if (disposed || typeof timerApi?.setInterval !== 'function') return;
    const desiredMs = computeDesiredPollIntervalMs();
    if (desiredMs <= 0) {
      stopActivePoll();
      return;
    }
    if (activePollHandle !== null && currentPollIntervalMs === desiredMs) {
      return;
    }

    stopActivePoll();
    currentPollIntervalMs = desiredMs;
    activePollHandle = timerApi.setInterval(() => {
      const nextDesired = computeDesiredPollIntervalMs();
      if (disposed || nextDesired <= 0) {
        stopActivePoll();
        return;
      }
      const sentAt = getNow();
      for (const entry of registry.tabs.values()) {
        if (
          entry.port &&
          isEntryEffectiveEnabled(entry, policy.globalEnabled) &&
          entry.breakerState === BREAKER_STATES.CLOSED
        ) {
          safePostMessage(entry.port, {
            type: MSG_TYPES.WAKE_TICK,
            reason: 'sw_active_poll',
            sentAt,
          });
        }
      }
      if (nextDesired !== currentPollIntervalMs) {
        ensureActivePoll();
      }
    }, desiredMs);

    if (activePollHandle && typeof activePollHandle.unref === 'function') {
      activePollHandle.unref();
    }
  };

  const persistSessionSnapshots = async () => {
    if (disposed || !chromeApi?.storage?.session?.set) return;
    await safeInvokeAsync(async () => {
      await chromeApi.storage.session.set({
        [SESSION_KEY_TABS]: registry.listSnapshots(),
      });
    });
  };

  const refreshAllBadgesAndLocks = () => {
    for (const entry of registry.tabs.values()) {
      updateTabBadge(chromeApi, entry.tabId, entry, policy.globalEnabled);
      syncTabDiscardProtection(entry);
    }
    ensureActivePoll();
  };

  const reconcileClosedGhostTabs = async () => {
    if (!chromeApi?.tabs?.query) return;
    let hasDisconnectedEntry = false;
    for (const entry of registry.tabs.values()) {
      if (!entry.port) {
        hasDisconnectedEntry = true;
        break;
      }
    }
    if (!hasDisconnectedEntry) return;

    try {
      const openTabs = await chromeApi.tabs.query({ url: 'https://gemini.google.com/*' });
      if (!Array.isArray(openTabs)) return;
      const liveIds = new Set(
        openTabs.map((t) => t?.id).filter((id) => typeof id === 'number'),
      );
      let removedAny = false;
      for (const [tabId, entry] of Array.from(registry.tabs.entries())) {
        if (!entry.port && !liveIds.has(tabId)) {
          registry.removeTab(tabId);
          lastDiscardSettingByTab.delete(tabId);
          removedAny = true;
        }
      }
      if (removedAny) {
        void persistSessionSnapshots();
      }
    } catch {
      // Ignore query failures in mock environments
    }
  };

  const hydrateInitialState = async () => {
    if (chromeApi?.storage?.local?.get) {
      await safeInvokeAsync(async () => {
        const stored = await chromeApi.storage.local.get(STORAGE_KEY_POLICY);
        if (!disposed && stored && STORAGE_KEY_POLICY in stored) {
          policy = normalizePolicyConfig(stored[STORAGE_KEY_POLICY]);
        }
      });
    }

    if (chromeApi?.storage?.session?.get) {
      await safeInvokeAsync(async () => {
        const sessionData = await chromeApi.storage.session.get(SESSION_KEY_TABS);
        if (!disposed && Array.isArray(sessionData?.[SESSION_KEY_TABS])) {
          registry.hydrateFromSession(sessionData[SESSION_KEY_TABS]);
        }
      });
    }

    if (!disposed) {
      await reconcileClosedGhostTabs();
      hydrated = true;
      refreshAllBadgesAndLocks();
    } else {
      hydrated = true;
    }
  };

  const ready = hydrateInitialState();

  const injectIntoExistingGeminiTabs = async () => {
    if (!chromeApi?.tabs?.query || !chromeApi?.scripting?.executeScript) return;
    await safeInvokeAsync(async () => {
      const openTabs = await chromeApi.tabs.query({ url: 'https://gemini.google.com/*' });
      if (!Array.isArray(openTabs)) return;
      for (let i = 0; i < openTabs.length; i++) {
        const tab = openTabs[i];
        if (!tab || typeof tab.id !== 'number') continue;
        if (policy.globalEnabled) {
          lastDiscardSettingByTab.set(tab.id, false);
          setTabAutoDiscardable(chromeApi, tab.id, false);
        }
        await safeInvokeAsync(async () => {
          await chromeApi.scripting.executeScript({
            target: { tabId: tab.id },
            files: ['dist/raf-keepalive-main.js'],
            world: 'MAIN',
          });
        });
        await safeInvokeAsync(async () => {
          await chromeApi.scripting.executeScript({
            target: { tabId: tab.id },
            files: ['dist/content.js'],
          });
        });
      }
    });
  };

  const onInstalled = () => {
    void (async () => {
      await ready;
      await injectIntoExistingGeminiTabs();
    })();
  };

  const onStorageChanged = (changes, areaName) => {
    if (areaName && areaName !== 'local') return;
    if (!changes || !(STORAGE_KEY_POLICY in changes)) return;
    policy = normalizePolicyConfig(changes[STORAGE_KEY_POLICY]?.newValue);
    refreshAllBadgesAndLocks();
  };

  const flushPendingCommandsToPort = (entry) => {
    if (!entry?.port) return;
    if (entry.pendingSyncOverride) {
      if (
        safePostMessage(entry.port, {
          type: MSG_TYPES.SET_TAB_OVERRIDE,
          enabled: entry.tabEnabledOverride,
        })
      ) {
        entry.pendingSyncOverride = false;
      }
    }
    if (entry.pendingSyncReset) {
      if (safePostMessage(entry.port, { type: MSG_TYPES.RESET_TAB_BREAKER })) {
        entry.pendingSyncReset = false;
      }
    }
  };

  const onConnect = (port) => {
    if (!port || port.name !== PORT_NAME_KEEPALIVE) return;
    const tabId = port.sender?.tab?.id;
    if (typeof tabId !== 'number' || !Number.isFinite(tabId)) return;

    const entry = registry.attachPort(tabId, port, {
      url: port.sender?.tab?.url,
      title: port.sender?.tab?.title,
    });
    flushPendingCommandsToPort(entry);
    syncTabDiscardProtection(entry);
    updateTabBadge(chromeApi, tabId, entry, policy.globalEnabled);
    ensureActivePoll();
    if (hydrated) {
      void persistSessionSnapshots();
    } else {
      void (async () => {
        await ready;
        if (disposed) return;
        const current = registry.get(tabId);
        if (current) {
          flushPendingCommandsToPort(current);
          syncTabDiscardProtection(current);
          updateTabBadge(chromeApi, tabId, current, policy.globalEnabled);
          ensureActivePoll();
          void persistSessionSnapshots();
        }
      })();
    }

    const onPortMessage = (msg) => {
      if (!msg || typeof msg !== 'object') return;
      switch (msg.type) {
        case MSG_TYPES.TAB_READY: {
          const updated = registry.updateTelemetry(tabId, msg);
          if (updated) {
            flushPendingCommandsToPort(updated);
            syncTabDiscardProtection(updated);
            updateTabBadge(chromeApi, tabId, updated, policy.globalEnabled);
            ensureActivePoll();
            void persistSessionSnapshots();
          }
          break;
        }
        case MSG_TYPES.SCHEDULE_TICK: {
          const reason = msg.reason ?? 'tick';
          registry.scheduleTick(tabId, msg.delayMs, reason, (currentEntry) => {
            safePostMessage(currentEntry.port, {
              type: MSG_TYPES.WAKE_TICK,
              reason,
              sentAt: getNow(),
            });
          });
          ensureActivePoll();
          break;
        }
        case MSG_TYPES.TAB_TELEMETRY: {
          const updated = registry.updateTelemetry(tabId, msg);
          if (updated) {
            syncTabDiscardProtection(updated);
            updateTabBadge(chromeApi, tabId, updated, policy.globalEnabled);
            ensureActivePoll();
            void persistSessionSnapshots();
          }
          break;
        }
        case MSG_TYPES.PING: {
          const current = registry.get(tabId);
          safePostMessage(current?.port ?? port, {
            type: MSG_TYPES.PONG,
            ts: getNow(),
          });
          break;
        }
        default:
          break;
      }
    };

    const onPortDisconnect = () => {
      if (registry.detachPort(tabId, port)) {
        ensureActivePoll();
        void persistSessionSnapshots();
      }
    };

    port.onMessage?.addListener?.(onPortMessage);
    port.onDisconnect?.addListener?.(onPortDisconnect);
  };

  const onTabRemoved = (tabId) => {
    lastDiscardSettingByTab.delete(tabId);
    if (registry.removeTab(tabId)) {
      ensureActivePoll();
      void persistSessionSnapshots();
    }
  };

  const deliverControlCommand = async (entry, payload) => {
    if (entry.port && safePostMessage(entry.port, payload)) {
      return true;
    }
    if (typeof chromeApi?.tabs?.sendMessage === 'function') {
      try {
        await chromeApi.tabs.sendMessage(entry.tabId, payload);
        return true;
      } catch {
        // Tab content script may reconnect shortly via Port; keep pendingSync flag set
      }
    }
    return false;
  };

  const applyControlCommandSync = (msg) => {
    if (msg.type === MSG_TYPES.RESET_TAB_BREAKER) {
      const entry = registry.resetBreaker(msg.tabId);
      if (!entry) return { ok: false, tabId: msg.tabId, reason: 'tab_not_found' };
      updateTabBadge(chromeApi, entry.tabId, entry, policy.globalEnabled);
      syncTabDiscardProtection(entry);
      ensureActivePoll();
      const delivered = safePostMessage(entry.port, { type: MSG_TYPES.RESET_TAB_BREAKER });
      if (!delivered) entry.pendingSyncReset = true;
      void persistSessionSnapshots();
      return { ok: delivered, queued: !delivered, tabId: msg.tabId, entry };
    }

    if (msg.type === MSG_TYPES.SET_TAB_OVERRIDE) {
      const normalizedOverride =
        msg.enabled === true && policy.globalEnabled === true
          ? null
          : typeof msg.enabled === 'boolean'
            ? msg.enabled
            : null;
      const entry = registry.setTabOverride(msg.tabId, normalizedOverride);
      if (!entry) return { ok: false, tabId: msg.tabId, reason: 'tab_not_found' };
      updateTabBadge(chromeApi, entry.tabId, entry, policy.globalEnabled);
      syncTabDiscardProtection(entry);
      ensureActivePoll();
      const payload = { type: MSG_TYPES.SET_TAB_OVERRIDE, enabled: normalizedOverride };
      const delivered = safePostMessage(entry.port, payload);
      if (!delivered) entry.pendingSyncOverride = true;
      void persistSessionSnapshots();
      return { ok: delivered, queued: !delivered, tabId: msg.tabId, enabled: normalizedOverride, entry };
    }

    return { ok: false };
  };

  const onRuntimeMessage = (msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return false;

    if (msg.type === MSG_TYPES.QUERY_ALL_TABS) {
      // Cold-boot guard: if initial storage hydration is still in flight and no ports connected yet, await ready!
      if (!hydrated && registry.size === 0) {
        void (async () => {
          await ready;
          sendResponse?.({ ok: true, tabs: registry.listSnapshots() });
        })();
        return true;
      }

      // Already hydrated (or live ports already attached): respond immediately & reconcile any stale ghosts in background
      sendResponse?.({ ok: true, tabs: registry.listSnapshots() });
      void reconcileClosedGhostTabs();
      return false;
    }

    if (msg.type === MSG_TYPES.RESET_TAB_BREAKER || msg.type === MSG_TYPES.SET_TAB_OVERRIDE) {
      if (hydrated || registry.get(msg.tabId)) {
        const syncRes = applyControlCommandSync(msg);
        if (!syncRes.entry) {
          sendResponse?.({ ok: false, tabId: msg.tabId, reason: 'tab_not_found' });
          return false;
        }
        if (syncRes.ok || typeof chromeApi?.tabs?.sendMessage !== 'function') {
          sendResponse?.({
            ok: syncRes.ok,
            queued: syncRes.queued,
            tabId: msg.tabId,
            ...(msg.type === MSG_TYPES.SET_TAB_OVERRIDE ? { enabled: syncRes.enabled } : {}),
          });
          return false;
        }
        const payload =
          msg.type === MSG_TYPES.RESET_TAB_BREAKER
            ? { type: MSG_TYPES.RESET_TAB_BREAKER }
            : { type: MSG_TYPES.SET_TAB_OVERRIDE, enabled: syncRes.enabled };
        void (async () => {
          const delivered = await deliverControlCommand(syncRes.entry, payload);
          if (delivered) {
            if (msg.type === MSG_TYPES.RESET_TAB_BREAKER) syncRes.entry.pendingSyncReset = false;
            else syncRes.entry.pendingSyncOverride = false;
          }
          sendResponse?.({
            ok: delivered,
            queued: !delivered,
            tabId: msg.tabId,
            ...(msg.type === MSG_TYPES.SET_TAB_OVERRIDE ? { enabled: syncRes.enabled } : {}),
          });
        })();
        return true;
      }

      void (async () => {
        await ready;
        const res = applyControlCommandSync(msg);
        if (!res.entry) {
          sendResponse?.({ ok: false, tabId: msg.tabId, reason: 'tab_not_found' });
          return;
        }
        let delivered = res.ok;
        if (!delivered && typeof chromeApi?.tabs?.sendMessage === 'function') {
          const payload =
            msg.type === MSG_TYPES.RESET_TAB_BREAKER
              ? { type: MSG_TYPES.RESET_TAB_BREAKER }
              : { type: MSG_TYPES.SET_TAB_OVERRIDE, enabled: res.enabled };
          delivered = await deliverControlCommand(res.entry, payload);
          if (delivered) {
            if (msg.type === MSG_TYPES.RESET_TAB_BREAKER) res.entry.pendingSyncReset = false;
            else res.entry.pendingSyncOverride = false;
          }
        }
        sendResponse?.({
          ok: delivered,
          queued: !delivered,
          tabId: msg.tabId,
          ...(msg.type === MSG_TYPES.SET_TAB_OVERRIDE ? { enabled: res.enabled } : {}),
        });
      })();
      return true;
    }

    return false;
  };

  const onAlarm = (alarm) => {
    if (alarm?.name !== SW_HEARTBEAT_ALARM_NAME) return;
    if (hydrated || registry.size > 0) {
      const ts = getNow();
      for (const entry of registry.tabs.values()) {
        if (entry.port) {
          safePostMessage(entry.port, {
            type: MSG_TYPES.PING,
            ts,
            rotateIntervalMs: PORT_ROTATE_INTERVAL_MS,
          });
        } else if (typeof chromeApi?.tabs?.sendMessage === 'function') {
          void safeInvokeAsync(() =>
            chromeApi.tabs.sendMessage(entry.tabId, {
              type: MSG_TYPES.PING,
              ts,
            }),
          );
        }
      }
      void reconcileClosedGhostTabs();
      return;
    }

    void (async () => {
      await ready;
      await reconcileClosedGhostTabs();
      const ts = getNow();
      for (const entry of registry.tabs.values()) {
        if (entry.port) {
          safePostMessage(entry.port, {
            type: MSG_TYPES.PING,
            ts,
            rotateIntervalMs: PORT_ROTATE_INTERVAL_MS,
          });
        } else if (typeof chromeApi?.tabs?.sendMessage === 'function') {
          await safeInvokeAsync(() =>
            chromeApi.tabs.sendMessage(entry.tabId, {
              type: MSG_TYPES.PING,
              ts,
            }),
          );
        }
      }
    })();
  };

  chromeApi?.runtime?.onInstalled?.addListener?.(onInstalled);
  chromeApi?.runtime?.onConnect?.addListener?.(onConnect);
  chromeApi?.runtime?.onMessage?.addListener?.(onRuntimeMessage);
  chromeApi?.tabs?.onRemoved?.addListener?.(onTabRemoved);
  chromeApi?.storage?.onChanged?.addListener?.(onStorageChanged);
  chromeApi?.alarms?.onAlarm?.addListener?.(onAlarm);

  void safeInvokeAsync(() =>
    chromeApi?.alarms?.create?.(SW_HEARTBEAT_ALARM_NAME, {
      periodInMinutes: SW_HEARTBEAT_PERIOD_MINUTES,
    }),
  );

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    stopActivePoll();
    chromeApi?.runtime?.onInstalled?.removeListener?.(onInstalled);
    chromeApi?.runtime?.onConnect?.removeListener?.(onConnect);
    chromeApi?.runtime?.onMessage?.removeListener?.(onRuntimeMessage);
    chromeApi?.tabs?.onRemoved?.removeListener?.(onTabRemoved);
    chromeApi?.storage?.onChanged?.removeListener?.(onStorageChanged);
    chromeApi?.alarms?.onAlarm?.removeListener?.(onAlarm);
    registry.dispose();
  };

  return {
    registry,
    ready,
    injectIntoExistingGeminiTabs,
    getPollIntervalMs: () => currentPollIntervalMs,
    dispose,
  };
}

if (globalThis.chrome?.runtime?.onConnect) {
  initBackgroundServiceWorker();
}
