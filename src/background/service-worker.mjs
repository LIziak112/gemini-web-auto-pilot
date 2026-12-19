import {
  STORAGE_KEY_POLICY,
  SESSION_KEY_TABS,
  PORT_NAME_KEEPALIVE,
  PORT_ROTATE_INTERVAL_MS,
  SW_HEARTBEAT_ALARM_NAME,
  SW_HEARTBEAT_PERIOD_MINUTES,
  BREAKER_STATES,
  MSG_TYPES,
  normalizePolicyConfig,
} from '../shared/contracts.mjs';
import { TabRegistry } from './tab-registry.mjs';

export const SW_ACTIVE_POLL_INTERVAL_MS = 1500;

async function safeInvokeAsync(fn) {
  try {
    await fn();
  } catch {
    // Ignore errors from mock/non-supporting environments or closed tabs/ports
  }
}

function safePostMessage(port, payload) {
  if (!port || typeof port.postMessage !== 'function') return;
  void safeInvokeAsync(() => port.postMessage(payload));
}

function setAutoDiscardableFalse(chromeApi, tabId) {
  if (!chromeApi?.tabs?.update) return;
  void safeInvokeAsync(() => chromeApi.tabs.update(tabId, { autoDiscardable: false }));
}

function isEffectiveEnabled(entry, globalEnabled) {
  if (entry.tabEnabledOverride === true) return true;
  if (entry.tabEnabledOverride === false) return false;
  return globalEnabled !== false;
}

function updateTabBadge(chromeApi, tabId, entry, globalEnabled) {
  if (!chromeApi?.action || !entry) return;

  let text = '';
  let color = '';
  if (entry.breakerState && entry.breakerState !== BREAKER_STATES.CLOSED) {
    text = '!';
    color = '#d93025';
  } else if (!isEffectiveEnabled(entry, globalEnabled)) {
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
} = {}) {
  const registry = new TabRegistry({ timerApi });
  let policy = normalizePolicyConfig();
  let disposed = false;
  let activePollHandle = null;

  const hasConnectedPort = () => {
    for (const entry of registry.tabs.values()) {
      if (entry.port) return true;
    }
    return false;
  };

  const stopActivePoll = () => {
    if (activePollHandle !== null) {
      if (typeof timerApi?.clearInterval === 'function') {
        timerApi.clearInterval(activePollHandle);
      }
      activePollHandle = null;
    }
  };

  const ensureActivePoll = () => {
    if (disposed || typeof timerApi?.setInterval !== 'function') return;
    if (!hasConnectedPort()) {
      stopActivePoll();
      return;
    }
    if (activePollHandle !== null) return;

    activePollHandle = timerApi.setInterval(() => {
      if (disposed || !hasConnectedPort()) {
        stopActivePoll();
        return;
      }
      const sentAt = Date.now();
      for (const entry of registry.tabs.values()) {
        if (entry.port) {
          safePostMessage(entry.port, {
            type: MSG_TYPES.WAKE_TICK,
            reason: 'sw_active_poll',
            sentAt,
          });
        }
      }
    }, SW_ACTIVE_POLL_INTERVAL_MS);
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

  const refreshAllBadges = () => {
    for (const entry of registry.tabs.values()) {
      updateTabBadge(chromeApi, entry.tabId, entry, policy.globalEnabled);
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
      refreshAllBadges();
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
        setAutoDiscardableFalse(chromeApi, tab.id);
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
    void injectIntoExistingGeminiTabs();
  };

  const onStorageChanged = (changes, areaName) => {
    if (areaName && areaName !== 'local') return;
    if (!changes || !(STORAGE_KEY_POLICY in changes)) return;
    policy = normalizePolicyConfig(changes[STORAGE_KEY_POLICY]?.newValue);
    refreshAllBadges();
  };

  const onConnect = (port) => {
    if (!port || port.name !== PORT_NAME_KEEPALIVE) return;
    const tabId = port.sender?.tab?.id;
    if (typeof tabId !== 'number' || !Number.isFinite(tabId)) return;

    const entry = registry.attachPort(tabId, port, {
      url: port.sender?.tab?.url,
      title: port.sender?.tab?.title,
    });
    setAutoDiscardableFalse(chromeApi, tabId);
    updateTabBadge(chromeApi, tabId, entry, policy.globalEnabled);
    ensureActivePoll();
    void persistSessionSnapshots();

    const onPortMessage = (msg) => {
      if (!msg || typeof msg !== 'object') return;
      switch (msg.type) {
        case MSG_TYPES.TAB_READY: {
          const updated = registry.updateTelemetry(tabId, msg);
          if (updated) {
            updateTabBadge(chromeApi, tabId, updated, policy.globalEnabled);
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
              sentAt: Date.now(),
            });
          });
          break;
        }
        case MSG_TYPES.TAB_TELEMETRY: {
          const updated = registry.updateTelemetry(tabId, msg);
          if (updated) {
            updateTabBadge(chromeApi, tabId, updated, policy.globalEnabled);
            void persistSessionSnapshots();
          }
          break;
        }
        case MSG_TYPES.PING: {
          const current = registry.get(tabId);
          safePostMessage(current?.port ?? port, {
            type: MSG_TYPES.PONG,
            ts: Date.now(),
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
    if (registry.removeTab(tabId)) {
      ensureActivePoll();
      void persistSessionSnapshots();
    }
  };

  const onRuntimeMessage = (msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return false;

    if (msg.type === MSG_TYPES.QUERY_ALL_TABS) {
      sendResponse?.({ ok: true, tabs: registry.listSnapshots() });
      return false;
    }

    if (msg.type === MSG_TYPES.RESET_TAB_BREAKER) {
      const entry = registry.resetBreaker(msg.tabId);
      if (entry) {
        updateTabBadge(chromeApi, entry.tabId, entry, policy.globalEnabled);
        safePostMessage(entry.port, { type: MSG_TYPES.RESET_TAB_BREAKER });
        void persistSessionSnapshots();
      }
      sendResponse?.({ ok: Boolean(entry), tabId: msg.tabId });
      return false;
    }

    if (msg.type === MSG_TYPES.SET_TAB_OVERRIDE) {
      const entry = registry.setTabOverride(msg.tabId, msg.enabled);
      if (entry) {
        updateTabBadge(chromeApi, entry.tabId, entry, policy.globalEnabled);
        safePostMessage(entry.port, {
          type: MSG_TYPES.SET_TAB_OVERRIDE,
          enabled: msg.enabled,
        });
        void persistSessionSnapshots();
      }
      sendResponse?.({ ok: Boolean(entry), tabId: msg.tabId, enabled: msg.enabled });
      return false;
    }

    return false;
  };

  const onAlarm = (alarm) => {
    if (alarm?.name !== SW_HEARTBEAT_ALARM_NAME) return;
    const ts = Date.now();
    for (const entry of registry.tabs.values()) {
      if (entry.port) {
        safePostMessage(entry.port, {
          type: MSG_TYPES.PING,
          ts,
          rotateIntervalMs: PORT_ROTATE_INTERVAL_MS,
        });
      }
    }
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

  return { registry, ready, injectIntoExistingGeminiTabs, dispose };
}

if (globalThis.chrome?.runtime?.onConnect) {
  initBackgroundServiceWorker();
}
