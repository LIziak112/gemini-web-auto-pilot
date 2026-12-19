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
  normalizeTabOverride,
} from '../shared/contracts.mjs';
import { safeAsync, safePortPost } from '../shared/chrome-bridge.mjs';
import { TabRegistry } from './tab-registry.mjs';

export const SW_ACTIVE_POLL_INTERVAL_MS = 1500;
export const SW_WARM_IDLE_POLL_INTERVAL_MS = 10_000;
const ACTIVE_WINDOW_MS = 90_000;
const COLD_IDLE_WINDOW_MS = 300_000;

function isEntryEffectiveEnabled(entry, globalEnabled) {
  return computeEffectiveEnabled(globalEnabled, entry?.tabEnabledOverride ?? null);
}

function shouldProtectTabFromDiscard(entry, globalEnabled) {
  if (!entry || !isEntryEffectiveEnabled(entry, globalEnabled)) return false;
  return !entry.breakerState || entry.breakerState === BREAKER_STATES.CLOSED;
}

function computeTabBadge(entry, globalEnabled) {
  if (entry.breakerState && entry.breakerState !== BREAKER_STATES.CLOSED) {
    return { text: '!', color: '#d93025' };
  }
  if (!isEntryEffectiveEnabled(entry, globalEnabled)) {
    return { text: 'OFF', color: '#5f6368' };
  }
  if (entry.approvedCount > 0) {
    return { text: String(entry.approvedCount), color: '#1e8e3e' };
  }
  return { text: '', color: '' };
}

export function initBackgroundServiceWorker({
  chromeApi = globalThis.chrome,
  timerApi = globalThis,
  nowFn = null,
} = {}) {
  const getNow =
    typeof nowFn === 'function'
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
  let lastPersistedSignature = '';
  const lastDiscardSettingByTab = new Map();
  const lastBadgeByTab = new Map();

  const syncTabSideEffects = (entry) => {
    if (!entry || typeof entry.tabId !== 'number') return;

    if (chromeApi?.action) {
      const { text, color } = computeTabBadge(entry, policy.globalEnabled);
      const sig = `${text}|${color}`;
      if (lastBadgeByTab.get(entry.tabId) !== sig) {
        lastBadgeByTab.set(entry.tabId, sig);
        void safeAsync(() => chromeApi.action.setBadgeText?.({ tabId: entry.tabId, text }));
        if (color) {
          void safeAsync(() =>
            chromeApi.action.setBadgeBackgroundColor?.({ tabId: entry.tabId, color }),
          );
        }
      }
    }

    if (chromeApi?.tabs?.update) {
      const desiredAutoDiscardable = !shouldProtectTabFromDiscard(entry, policy.globalEnabled);
      if (lastDiscardSettingByTab.get(entry.tabId) !== desiredAutoDiscardable) {
        lastDiscardSettingByTab.set(entry.tabId, desiredAutoDiscardable);
        void safeAsync(() =>
          chromeApi.tabs.update(entry.tabId, { autoDiscardable: desiredAutoDiscardable }),
        );
      }
    }
  };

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
      timerApi?.clearInterval?.(activePollHandle);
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
    if (activePollHandle !== null && currentPollIntervalMs === desiredMs) return;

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
        // Foreground visible tabs (isHidden === false) run native timers unthrottled; only pulse hidden/unknown tabs
        if (
          entry.port &&
          entry.isHidden !== false &&
          isEntryEffectiveEnabled(entry, policy.globalEnabled) &&
          entry.breakerState === BREAKER_STATES.CLOSED
        ) {
          safePortPost(entry.port, {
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

    activePollHandle?.unref?.();
  };

  const persistSessionSnapshots = async () => {
    if (disposed || !chromeApi?.storage?.session?.set) return;
    const snapshots = registry.listSnapshots();
    const sig = JSON.stringify(
      snapshots.map((s) => [
        s.tabId,
        s.url,
        s.title,
        s.routePath,
        s.approvedCount,
        s.breakerState,
        s.breakerReason,
        s.tabEnabledOverride,
        s.isStreamingActive,
        s.connected,
      ]),
    );
    if (sig === lastPersistedSignature) return;
    lastPersistedSignature = sig;
    await safeAsync(() => chromeApi.storage.session.set({ [SESSION_KEY_TABS]: snapshots }));
  };

  const refreshAllSideEffects = () => {
    for (const entry of registry.tabs.values()) {
      syncTabSideEffects(entry);
    }
    ensureActivePoll();
  };

  const reconcileClosedGhostTabs = async () => {
    if (!chromeApi?.tabs?.query) return;
    let hasDisconnected = false;
    for (const entry of registry.tabs.values()) {
      if (!entry.port) {
        hasDisconnected = true;
        break;
      }
    }
    if (!hasDisconnected) return;

    await safeAsync(async () => {
      const openTabs = await chromeApi.tabs.query({ url: 'https://gemini.google.com/*' });
      if (!Array.isArray(openTabs)) return;
      const liveIds = new Set(openTabs.map((t) => t?.id).filter((id) => typeof id === 'number'));
      let removedAny = false;
      for (const [tabId, entry] of Array.from(registry.tabs.entries())) {
        if (!entry.port && !liveIds.has(tabId)) {
          registry.removeTab(tabId);
          lastDiscardSettingByTab.delete(tabId);
          lastBadgeByTab.delete(tabId);
          removedAny = true;
        }
      }
      if (removedAny) {
        void persistSessionSnapshots();
      }
    });
  };

  const hydrateInitialState = async () => {
    if (chromeApi?.storage?.session?.setAccessLevel) {
      await safeAsync(() =>
        chromeApi.storage.session.setAccessLevel({
          accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS',
        }),
      );
    }
    if (chromeApi?.storage?.local?.get) {
      await safeAsync(async () => {
        const stored = await chromeApi.storage.local.get(STORAGE_KEY_POLICY);
        if (!disposed && stored && STORAGE_KEY_POLICY in stored) {
          policy = normalizePolicyConfig(stored[STORAGE_KEY_POLICY]);
        }
      });
    }
    if (chromeApi?.storage?.session?.get) {
      await safeAsync(async () => {
        const sessionData = await chromeApi.storage.session.get(SESSION_KEY_TABS);
        if (!disposed && Array.isArray(sessionData?.[SESSION_KEY_TABS])) {
          registry.hydrateFromSession(sessionData[SESSION_KEY_TABS]);
        }
      });
    }
    if (!disposed) {
      await reconcileClosedGhostTabs();
      hydrated = true;
      refreshAllSideEffects();
    } else {
      hydrated = true;
    }
  };

  const ready = hydrateInitialState();

  const injectIntoExistingGeminiTabs = async () => {
    if (!chromeApi?.tabs?.query || !chromeApi?.scripting?.executeScript) return;
    await safeAsync(async () => {
      const openTabs = await chromeApi.tabs.query({ url: 'https://gemini.google.com/*' });
      if (!Array.isArray(openTabs)) return;
      for (let i = 0; i < openTabs.length; i++) {
        const tab = openTabs[i];
        if (!tab || typeof tab.id !== 'number') continue;
        if (policy.globalEnabled) {
          lastDiscardSettingByTab.set(tab.id, false);
          void safeAsync(() => chromeApi.tabs.update?.(tab.id, { autoDiscardable: false }));
        }
        await safeAsync(() =>
          chromeApi.scripting.executeScript({
            target: { tabId: tab.id },
            files: ['dist/raf-keepalive-main.js'],
            world: 'MAIN',
          }),
        );
        await safeAsync(() =>
          chromeApi.scripting.executeScript({
            target: { tabId: tab.id },
            files: ['dist/content.js'],
          }),
        );
      }
    });
  };

  const flushPendingCommandsToPort = (entry) => {
    if (!entry?.port) return;
    if (entry.pendingSyncOverride) {
      if (
        safePortPost(entry.port, {
          type: MSG_TYPES.SET_TAB_OVERRIDE,
          enabled: entry.tabEnabledOverride,
        })
      ) {
        entry.pendingSyncOverride = false;
      }
    }
    if (entry.pendingSyncReset) {
      if (safePortPost(entry.port, { type: MSG_TYPES.RESET_TAB_BREAKER })) {
        entry.pendingSyncReset = false;
      }
    }
  };

  const sendDirectTabMessage = async (tabId, payload) => {
    if (typeof chromeApi?.tabs?.sendMessage !== 'function') return false;
    try {
      await chromeApi.tabs.sendMessage(tabId, payload);
      return true;
    } catch {
      return false;
    }
  };

  const resolveTargetTabId = (msg, sender) => {
    if (typeof msg.tabId === 'number' && Number.isFinite(msg.tabId)) return msg.tabId;
    if (typeof sender?.tab?.id === 'number') return sender.tab.id;
    if (typeof msg.sessionId === 'string') return registry.findTabIdBySessionId(msg.sessionId);
    return null;
  };

  const applySingleTabOverride = (targetTabId, rawEnabled, isolateOthers = false) => {
    if (isolateOthers) {
      for (const other of registry.tabs.values()) {
        if (other.tabId === targetTabId) continue;
        if (other.tabEnabledOverride !== false) {
          registry.setTabOverride(other.tabId, false);
          syncTabSideEffects(other);
          const pausedDelivered = safePortPost(other.port, {
            type: MSG_TYPES.SET_TAB_OVERRIDE,
            enabled: false,
          });
          if (!pausedDelivered) other.pendingSyncOverride = true;
        }
      }
    }

    const effectiveGlobal = isolateOthers ? true : policy.globalEnabled;
    const normalizedOverride = normalizeTabOverride(rawEnabled, effectiveGlobal);
    const entry = registry.setTabOverride(targetTabId, normalizedOverride);
    if (!entry) return { ok: false, tabId: targetTabId, reason: 'tab_not_found', entry: null };

    if (isolateOthers && !policy.globalEnabled) {
      policy = normalizePolicyConfig({ ...policy, globalEnabled: true });
      if (chromeApi?.storage?.local?.set) {
        void safeAsync(() => chromeApi.storage.local.set({ [STORAGE_KEY_POLICY]: policy }));
      }
    }

    syncTabSideEffects(entry);
    ensureActivePoll();
    const payload = { type: MSG_TYPES.SET_TAB_OVERRIDE, enabled: normalizedOverride };
    const delivered = safePortPost(entry.port, payload);
    if (!delivered) entry.pendingSyncOverride = true;
    void persistSessionSnapshots();
    return {
      ok: delivered,
      queued: !delivered,
      tabId: targetTabId,
      enabled: normalizedOverride,
      entry,
      payload,
    };
  };

  const applyResetBreaker = (targetTabId) => {
    const entry = registry.resetBreaker(targetTabId);
    if (!entry) return { ok: false, tabId: targetTabId, reason: 'tab_not_found', entry: null };
    syncTabSideEffects(entry);
    ensureActivePoll();
    const payload = { type: MSG_TYPES.RESET_TAB_BREAKER };
    const delivered = safePortPost(entry.port, payload);
    if (!delivered) entry.pendingSyncReset = true;
    void persistSessionSnapshots();
    return { ok: delivered, queued: !delivered, tabId: targetTabId, entry, payload };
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
    refreshAllSideEffects();
  };

  const onConnect = (port) => {
    if (!port || port.name !== PORT_NAME_KEEPALIVE) return;
    const tabId = port.sender?.tab?.id;
    if (typeof tabId !== 'number' || !Number.isFinite(tabId)) return;

    const syncConnectedEntry = (targetEntry) => {
      if (!targetEntry) return;
      flushPendingCommandsToPort(targetEntry);
      syncTabSideEffects(targetEntry);
      ensureActivePoll();
      void persistSessionSnapshots();
    };

    const entry = registry.attachPort(tabId, port, {
      url: port.sender?.tab?.url,
      title: port.sender?.tab?.title,
    });
    flushPendingCommandsToPort(entry);
    syncTabSideEffects(entry);
    ensureActivePoll();

    if (hydrated) {
      void persistSessionSnapshots();
    } else {
      void (async () => {
        await ready;
        if (!disposed) syncConnectedEntry(registry.get(tabId));
      })();
    }

    const onPortMessage = (msg) => {
      if (!msg || typeof msg !== 'object') return;
      switch (msg.type) {
        case MSG_TYPES.TAB_READY:
        case MSG_TYPES.TAB_TELEMETRY: {
          const prevSessionId = registry.get(tabId)?.sessionId || '';
          const updated = registry.updateTelemetry(tabId, msg);
          if (updated) {
            if (msg.type === MSG_TYPES.TAB_READY) {
              // Full-page reloads reset Chrome's per-tab action badge; invalidate cached side-effects on new session!
              if (prevSessionId && updated.sessionId && updated.sessionId !== prevSessionId) {
                lastBadgeByTab.delete(tabId);
              }
              flushPendingCommandsToPort(updated);
            }
            syncTabSideEffects(updated);
            ensureActivePoll();
            void persistSessionSnapshots();
          }
          break;
        }
        case MSG_TYPES.SCHEDULE_TICK: {
          const reason = msg.reason ?? 'tick';
          registry.scheduleTick(tabId, msg.delayMs, reason, (currentEntry) => {
            safePortPost(currentEntry.port, {
              type: MSG_TYPES.WAKE_TICK,
              reason,
              sentAt: getNow(),
            });
          });
          ensureActivePoll();
          break;
        }
        case MSG_TYPES.PING: {
          const current = registry.get(tabId);
          safePortPost(current?.port ?? port, { type: MSG_TYPES.PONG, ts: getNow() });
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
    lastBadgeByTab.delete(tabId);
    if (registry.removeTab(tabId)) {
      ensureActivePoll();
      void persistSessionSnapshots();
    }
  };

  const executeControlMessage = (msg, sender) => {
    const targetTabId = resolveTargetTabId(msg, sender);
    if (targetTabId === null) {
      return { ok: false, tabId: msg.tabId, reason: 'tab_not_found', entry: null };
    }
    return msg.type === MSG_TYPES.RESET_TAB_BREAKER
      ? applyResetBreaker(targetTabId)
      : applySingleTabOverride(targetTabId, msg.enabled, Boolean(msg.isolateOthers));
  };

  const finalizeControlDelivery = async (msg, res, sendResponse) => {
    let delivered = res.ok;
    if (!delivered && res.entry) {
      delivered = await sendDirectTabMessage(res.entry.tabId, res.payload);
      if (delivered) {
        if (msg.type === MSG_TYPES.RESET_TAB_BREAKER) res.entry.pendingSyncReset = false;
        else res.entry.pendingSyncOverride = false;
      }
    }
    sendResponse?.({
      ok: delivered,
      queued: !delivered,
      tabId: res.tabId,
      ...(msg.type === MSG_TYPES.SET_TAB_OVERRIDE ? { enabled: res.enabled } : {}),
    });
  };

  const onRuntimeMessage = (msg, sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return false;

    if (msg.type === MSG_TYPES.QUERY_ALL_TABS) {
      if (!hydrated && registry.size === 0) {
        void (async () => {
          await ready;
          sendResponse?.({ ok: true, tabs: registry.listSnapshots() });
        })();
        return true;
      }
      sendResponse?.({ ok: true, tabs: registry.listSnapshots() });
      void reconcileClosedGhostTabs();
      return false;
    }

    if (msg.type === MSG_TYPES.RESET_TAB_BREAKER || msg.type === MSG_TYPES.SET_TAB_OVERRIDE) {
      const targetTabId = resolveTargetTabId(msg, sender);
      if (hydrated || (targetTabId !== null && registry.get(targetTabId))) {
        const syncRes = executeControlMessage(msg, sender);
        if (!syncRes.entry) {
          sendResponse?.({ ok: false, tabId: msg.tabId, reason: 'tab_not_found' });
          return false;
        }
        if (syncRes.ok || typeof chromeApi?.tabs?.sendMessage !== 'function') {
          sendResponse?.({
            ok: syncRes.ok,
            queued: syncRes.queued,
            tabId: syncRes.tabId,
            ...(msg.type === MSG_TYPES.SET_TAB_OVERRIDE ? { enabled: syncRes.enabled } : {}),
          });
          return false;
        }
        void finalizeControlDelivery(msg, syncRes, sendResponse);
        return true;
      }

      void (async () => {
        await ready;
        const res = executeControlMessage(msg, sender);
        if (!res.entry) {
          sendResponse?.({ ok: false, tabId: msg.tabId, reason: 'tab_not_found' });
          return;
        }
        await finalizeControlDelivery(msg, res, sendResponse);
      })();
      return true;
    }

    return false;
  };

  const broadcastAlarmPing = () => {
    const ts = getNow();
    for (const entry of registry.tabs.values()) {
      if (entry.port) {
        safePortPost(entry.port, {
          type: MSG_TYPES.PING,
          ts,
          rotateIntervalMs: PORT_ROTATE_INTERVAL_MS,
        });
      } else {
        void sendDirectTabMessage(entry.tabId, { type: MSG_TYPES.PING, ts });
      }
    }
  };

  const onAlarm = (alarm) => {
    if (alarm?.name !== SW_HEARTBEAT_ALARM_NAME) return;
    if (hydrated || registry.size > 0) {
      broadcastAlarmPing();
      void reconcileClosedGhostTabs();
      return;
    }
    void (async () => {
      await ready;
      await reconcileClosedGhostTabs();
      broadcastAlarmPing();
    })();
  };

  chromeApi?.runtime?.onInstalled?.addListener?.(onInstalled);
  chromeApi?.runtime?.onConnect?.addListener?.(onConnect);
  chromeApi?.runtime?.onMessage?.addListener?.(onRuntimeMessage);
  chromeApi?.tabs?.onRemoved?.addListener?.(onTabRemoved);
  chromeApi?.storage?.onChanged?.addListener?.(onStorageChanged);
  chromeApi?.alarms?.onAlarm?.addListener?.(onAlarm);

  void safeAsync(() =>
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
