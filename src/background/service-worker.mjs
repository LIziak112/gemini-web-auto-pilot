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
import {
  createTimerDriver,
  invokeChromeMethod,
  queryGeminiTabs,
  readStorageKey,
  safeAsync,
  safePortPost,
  sendTabRpc,
} from '../shared/chrome-bridge.mjs';
import { isEligibleChatRoute } from '../shared/rules.mjs';
import { TabRegistry } from './tab-registry.mjs';

export const SW_ACTIVE_POLL_INTERVAL_MS = 1500;
export const SW_WARM_IDLE_POLL_INTERVAL_MS = 10_000;
export const UPDATE_QUIET_WINDOW_MS = 15_000;
const ACTIVE_WINDOW_MS = 90_000;
const COLD_IDLE_WINDOW_MS = 300_000;
const HEAL_REINJECT_COOLDOWN_MS = 2_000;
const HEAL_PING_TIMEOUT_MS = 400;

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
  const timers = createTimerDriver(timerApi);
  const getNow = typeof nowFn === 'function' ? nowFn : timers.now;

  const registry = new TabRegistry({ timerApi, nowFn: getNow });
  let policy = normalizePolicyConfig();
  let disposed = false;
  const hasAsyncTabSources = Boolean(
    chromeApi?.storage?.session?.get || chromeApi?.tabs?.query,
  );
  const hasAsyncHydration = Boolean(chromeApi?.storage?.local?.get || hasAsyncTabSources);
  let hydrated = !hasAsyncHydration;
  let tabsHydrated = !hasAsyncTabSources;
  let activePollHandle = null;
  let currentPollIntervalMs = 0;
  let lastPersistedSignature = '';
  let reconcileInFlight = null;
  let pendingUpdateVersion = null;
  let pendingUpdateTimer = null;
  const healingPromises = new Map();
  const lastInjectedAtByTab = new Map();
  let injectMutex = Promise.resolve();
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

    if (chromeApi?.tabs?.update && !entry.discarded) {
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
      if (entry.discarded || entry.frozen) continue;
      const hasAnyPort = Boolean(entry.port || entry.subframePorts?.size > 0);
      if (!hasAnyPort) continue;
      if (!isEntryEffectiveEnabled(entry, policy.globalEnabled)) continue;
      if (entry.breakerState && entry.breakerState !== BREAKER_STATES.CLOSED) continue;
      // Foreground visible tabs (isHidden === false) run native MutationObserver & timers unthrottled;
      // avoid spinning a no-op setInterval inside SW unless background/unknown tabs or scheduled timers exist.
      if (entry.isHidden === false && entry.timers.size === 0) continue;

      let subframeStreaming = false;
      if (entry.subframePorts?.size > 0) {
        for (const sub of entry.subframePorts.values()) {
          if (sub.isStreamingActive) {
            subframeStreaming = true;
            break;
          }
        }
      }
      const idleMs = Math.max(0, now - (entry.lastActivityAt || entry.lastSeenAt || now));
      if (entry.isStreamingActive || subframeStreaming || entry.timers.size > 0 || idleMs < ACTIVE_WINDOW_MS) {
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
      timers.clearPoll(activePollHandle);
      activePollHandle = null;
    }
    currentPollIntervalMs = 0;
  };

  const ensureActivePoll = () => {
    if (disposed || typeof timers.setPoll !== 'function') return;
    const desiredMs = computeDesiredPollIntervalMs();
    if (desiredMs <= 0) {
      stopActivePoll();
      return;
    }
    if (activePollHandle !== null && currentPollIntervalMs === desiredMs) return;

    stopActivePoll();
    currentPollIntervalMs = desiredMs;
    activePollHandle = timers.setPoll(() => {
      const nextDesired = computeDesiredPollIntervalMs();
      if (disposed || nextDesired <= 0) {
        stopActivePoll();
        return;
      }
      const sentAt = getNow();
      for (const entry of registry.tabs.values()) {
        if (
          !entry.discarded &&
          !entry.frozen &&
          (entry.port || entry.subframePorts?.size > 0) &&
          entry.isHidden !== false &&
          isEntryEffectiveEnabled(entry, policy.globalEnabled) &&
          entry.breakerState === BREAKER_STATES.CLOSED
        ) {
          broadcastToTabPorts(entry, {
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
    const sessionArea = chromeApi?.storage?.session;
    if (disposed || !sessionArea || typeof sessionArea.set !== 'function') return;
    const snapshots = registry.listSnapshots();
    const sig = JSON.stringify(
      snapshots.map((s) => [
        s.tabId,
        s.url,
        s.title,
        s.routePath,
        s.discarded,
        s.frozen,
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
    await invokeChromeMethod(sessionArea, sessionArea.set, { [SESSION_KEY_TABS]: snapshots });
  };

  const broadcastToTabPorts = (entry, payload) => {
    if (!entry) return false;
    let anyDelivered = false;
    if (entry.port && safePortPost(entry.port, payload)) {
      anyDelivered = true;
    }
    if (entry.subframePorts?.size > 0) {
      for (const subPort of entry.subframePorts.keys()) {
        if (safePortPost(subPort, payload)) {
          anyDelivered = true;
        }
      }
    }
    return anyDelivered;
  };

  const syncTopFrameApprovedCount = (entry) => {
    if (!entry?.port) return;
    safePortPost(entry.port, {
      type: MSG_TYPES.SYNC_APPROVED_COUNT,
      approvedCount: entry.approvedCount,
      subframeApprovedCount: entry.subframeApprovedCount || 0,
      subframeBreakerState: entry.subframeBreakerState || BREAKER_STATES.CLOSED,
      subframeBreakerReason: entry.subframeBreakerReason || '',
    });
  };

  const syncSubframeEligibility = (entry) => {
    if (!entry || !(entry.subframePorts?.size > 0)) return;
    const desiredSubOverride = isEligibleChatRoute(entry.routePath)
      ? entry.tabEnabledOverride
      : false;
    for (const subPort of entry.subframePorts.keys()) {
      safePortPost(subPort, { type: MSG_TYPES.SET_TAB_OVERRIDE, enabled: desiredSubOverride });
    }
  };

  const getRemainingUpdateBusyMs = () => {
    if (disposed || !policy.globalEnabled) return 0;
    const now = getNow();
    let maxWaitMs = 0;

    for (const entry of registry.tabs.values()) {
      if (entry.discarded || entry.frozen) continue;
      if (!isEntryEffectiveEnabled(entry, policy.globalEnabled)) continue;
      if (entry.breakerState && entry.breakerState !== BREAKER_STATES.CLOSED) continue;

      let subframeStreaming = false;
      if (entry.subframePorts?.size > 0) {
        for (const sub of entry.subframePorts.values()) {
          if (sub.isStreamingActive) {
            subframeStreaming = true;
            break;
          }
        }
      }

      if (entry.isStreamingActive || subframeStreaming || entry.timers.size > 0) {
        maxWaitMs = Math.max(maxWaitMs, UPDATE_QUIET_WINDOW_MS);
        continue;
      }
      if (entry.lastBusyActivityAt > 0) {
        const elapsed = Math.max(0, now - entry.lastBusyActivityAt);
        if (elapsed < UPDATE_QUIET_WINDOW_MS) {
          maxWaitMs = Math.max(maxWaitMs, UPDATE_QUIET_WINDOW_MS - elapsed + 25);
        }
      }
    }
    return maxWaitMs;
  };

  const clearPendingUpdateTimer = () => {
    if (pendingUpdateTimer !== null) {
      timers.clearTimer(pendingUpdateTimer);
      pendingUpdateTimer = null;
    }
  };

  const maybeApplyPendingUpdate = () => {
    if (disposed || !pendingUpdateVersion || !hydrated) return false;
    const remainingBusyMs = getRemainingUpdateBusyMs();
    if (remainingBusyMs <= 0) {
      clearPendingUpdateTimer();
      pendingUpdateVersion = null;
      void safeAsync(() => chromeApi?.runtime?.reload?.());
      return true;
    }
    clearPendingUpdateTimer();
    pendingUpdateTimer = timers.setTimer(() => {
      pendingUpdateTimer = null;
      maybeApplyPendingUpdate();
    }, remainingBusyMs);
    pendingUpdateTimer?.unref?.();
    return false;
  };

  const refreshAllSideEffects = () => {
    for (const entry of registry.tabs.values()) {
      syncTabSideEffects(entry);
    }
    ensureActivePoll();
    maybeApplyPendingUpdate();
  };

  const isWithinInjectCooldown = (tabId) => {
    const prev = lastInjectedAtByTab.get(tabId);
    if (prev === undefined) return false;
    const elapsed = getNow() - prev;
    return elapsed >= 0 && elapsed < HEAL_REINJECT_COOLDOWN_MS;
  };

  const injectScriptsIntoTab = async (tabId) => {
    if (disposed || !chromeApi?.scripting?.executeScript) return;
    if (isWithinInjectCooldown(tabId)) return;
    lastInjectedAtByTab.set(tabId, getNow());

    const prevMutex = injectMutex;
    let releaseMutex;
    injectMutex = new Promise((resolve) => {
      releaseMutex = resolve;
    });
    await prevMutex;
    try {
      if (disposed) return;
      if (policy.globalEnabled && chromeApi?.tabs?.update) {
        lastDiscardSettingByTab.set(tabId, false);
        void safeAsync(() => chromeApi.tabs.update(tabId, { autoDiscardable: false }));
      }
      await safeAsync(() =>
        chromeApi.scripting.executeScript({
          target: { tabId, allFrames: true },
          files: ['dist/raf-keepalive-main.js'],
          world: 'MAIN',
        }),
      );
      await safeAsync(() =>
        chromeApi.scripting.executeScript({
          target: { tabId, allFrames: true },
          files: ['dist/content.js'],
        }),
      );
    } finally {
      releaseMutex();
    }
  };

  const pingTabBounded = async (tabId) => {
    const rpcPromise = sendTabRpc(
      chromeApi,
      tabId,
      {
        type: MSG_TYPES.PING,
        ts: getNow(),
      },
      { frameId: 0 },
    );
    let timeoutId = null;
    try {
      const timeoutPromise = new Promise((resolve) => {
        timeoutId = timers.setTimer(() => {
          timeoutId = null;
          resolve({ ok: false, response: null, timedOut: true });
        }, HEAL_PING_TIMEOUT_MS);
      });
      return await Promise.race([rpcPromise, timeoutPromise]);
    } finally {
      if (timeoutId !== null) {
        timers.clearTimer(timeoutId);
      }
    }
  };

  const healSingleTab = async (tabId) => {
    if (disposed) return;
    const inflight = healingPromises.get(tabId);
    if (inflight) {
      await inflight;
      return;
    }
    const entry = registry.get(tabId);
    if (!entry || entry.port || entry.discarded || entry.frozen || entry.loading) return;
    if (isWithinInjectCooldown(tabId)) return;

    const task = (async () => {
      if (typeof chromeApi?.tabs?.sendMessage === 'function') {
        const pingRes = await pingTabBounded(tabId);
        if (pingRes.ok) {
          if (!disposed && pingRes.response?.telemetry) {
            const updated = registry.updateTelemetry(tabId, pingRes.response.telemetry);
            if (updated) {
              syncTabSideEffects(updated);
              ensureActivePoll();
              void persistSessionSnapshots();
            }
          }
          return;
        }
      }

      const latest = registry.get(tabId);
      if (!disposed && latest && !latest.port && !latest.discarded && !latest.frozen && !latest.loading) {
        await injectScriptsIntoTab(tabId);
      }
    })();

    healingPromises.set(tabId, task);
    try {
      await task;
    } finally {
      if (healingPromises.get(tabId) === task) {
        healingPromises.delete(tabId);
      }
    }
  };

  const healDisconnectedTabs = async (healMode = 'none') => {
    if (disposed || healMode === 'none') return;
    const tasks = [];
    for (const entry of registry.tabs.values()) {
      if (disposed) break;
      if (entry.port || entry.discarded || entry.frozen || entry.loading) continue;
      if (healMode === 'orphans') {
        if (entry.sessionId || typeof chromeApi?.scripting?.executeScript !== 'function') {
          continue;
        }
      } else if (healMode === 'active_cold_boot') {
        if (!shouldProtectTabFromDiscard(entry, policy.globalEnabled)) {
          continue;
        }
      }
      tasks.push(healSingleTab(entry.tabId));
    }
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  };

  const applyOpenTabsReconciliation = (openTabs) => {
    if (!Array.isArray(openTabs)) return false;
    const diff = registry.reconcileBrowserTabs(openTabs);
    for (let i = 0; i < diff.removedIds.length; i++) {
      const removedId = diff.removedIds[i];
      lastDiscardSettingByTab.delete(removedId);
      lastBadgeByTab.delete(removedId);
    }
    if (diff.changed) {
      refreshAllSideEffects();
      void persistSessionSnapshots();
    }
    return diff.changed;
  };

  const reconcileOpenGeminiTabs = async ({ healMode = 'none', awaitHeal = false } = {}) => {
    if (disposed || !chromeApi?.tabs?.query) {
      if (awaitHeal) await healDisconnectedTabs(healMode);
      else void healDisconnectedTabs(healMode);
      return;
    }

    if (!reconcileInFlight) {
      reconcileInFlight = (async () => {
        try {
          const openTabs = await queryGeminiTabs(chromeApi);
          if (!disposed && openTabs) {
            applyOpenTabsReconciliation(openTabs);
          }
        } finally {
          reconcileInFlight = null;
        }
      })();
    }

    await reconcileInFlight;
    if (awaitHeal) {
      await healDisconnectedTabs(healMode);
    } else {
      void healDisconnectedTabs(healMode);
    }
  };

  const hydrateInitialState = async () => {
    const [storedPolicy, storedSessionTabs, openTabs] = await Promise.all([
      readStorageKey(chromeApi?.storage?.local, chromeApi, STORAGE_KEY_POLICY),
      readStorageKey(chromeApi?.storage?.session, chromeApi, SESSION_KEY_TABS),
      chromeApi?.tabs?.query ? queryGeminiTabs(chromeApi) : Promise.resolve(null),
    ]);

    if (!disposed) {
      if (storedPolicy !== undefined) {
        policy = normalizePolicyConfig(storedPolicy);
      }
      if (Array.isArray(storedSessionTabs)) {
        registry.hydrateFromSession(storedSessionTabs);
      }
      if (Array.isArray(openTabs)) {
        applyOpenTabsReconciliation(openTabs);
      }
      tabsHydrated = true;
      hydrated = true;
      refreshAllSideEffects();
      void persistSessionSnapshots();
      if (policy.globalEnabled) {
        void healDisconnectedTabs('active_cold_boot');
      }
    } else {
      tabsHydrated = true;
      hydrated = true;
    }
  };

  const ready = hydrateInitialState();

  const injectIntoExistingGeminiTabs = async () => {
    if (!chromeApi?.tabs?.query || !chromeApi?.scripting?.executeScript) return;
    const openTabs = await queryGeminiTabs(chromeApi);
    if (!Array.isArray(openTabs)) return;
    applyOpenTabsReconciliation(openTabs);
    for (let i = 0; i < openTabs.length; i++) {
      const tab = openTabs[i];
      if (!tab || typeof tab.id !== 'number' || tab.discarded === true || tab.frozen === true) continue;
      const inflight = healingPromises.get(tab.id);
      if (inflight) {
        await inflight;
      }
      await injectScriptsIntoTab(tab.id);
    }
  };

  const flushPendingCommandsToPort = (entry, { clearFlags = true } = {}) => {
    if (!entry || (!entry.port && !(entry.subframePorts?.size > 0))) return;
    if (entry.pendingSyncOverride) {
      const ok = broadcastToTabPorts(entry, {
        type: MSG_TYPES.SET_TAB_OVERRIDE,
        enabled: entry.tabEnabledOverride,
      });
      if (ok && clearFlags) {
        entry.pendingSyncOverride = false;
      }
    }
    if (entry.pendingSyncReset) {
      const ok = broadcastToTabPorts(entry, { type: MSG_TYPES.RESET_TAB_BREAKER });
      if (ok && clearFlags) {
        entry.pendingSyncReset = false;
      }
    }
  };

  const sendDirectTabMessage = async (tabId, payload) => {
    const res = await sendTabRpc(chromeApi, tabId, payload);
    return res.ok;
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
          const pausedDelivered = broadcastToTabPorts(other, {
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
        void invokeChromeMethod(chromeApi.storage.local, chromeApi.storage.local.set, {
          [STORAGE_KEY_POLICY]: policy,
        });
      }
    }

    syncTabSideEffects(entry);
    ensureActivePoll();
    const payload = { type: MSG_TYPES.SET_TAB_OVERRIDE, enabled: normalizedOverride };
    const delivered = broadcastToTabPorts(entry, payload);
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
    const delivered = broadcastToTabPorts(entry, payload);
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

  const onStartup = () => {
    void (async () => {
      await ready;
      await reconcileOpenGeminiTabs({ healMode: 'disconnected' });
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
    const isSubframe = typeof port.sender?.frameId === 'number' && port.sender.frameId > 0;

    if (isSubframe) {
      const entry = registry.attachSubframePort(tabId, port, {
        url: port.sender?.tab?.url,
        title: port.sender?.tab?.title,
      });
      if (entry.tabEnabledOverride !== null || !isEligibleChatRoute(entry.routePath)) {
        const subEffectiveOverride = !isEligibleChatRoute(entry.routePath)
          ? false
          : entry.tabEnabledOverride;
        safePortPost(port, { type: MSG_TYPES.SET_TAB_OVERRIDE, enabled: subEffectiveOverride });
      }
      ensureActivePoll();

      const onSubframeMessage = (msg) => {
        if (!msg || typeof msg !== 'object') return;
        switch (msg.type) {
          case MSG_TYPES.TAB_READY:
          case MSG_TYPES.TAB_TELEMETRY: {
            const priorEntry = registry.get(tabId);
            const prevSubCount = priorEntry?.subframeApprovedCount ?? 0;
            const prevSubBreaker = priorEntry?.subframeBreakerState ?? BREAKER_STATES.CLOSED;
            const updated = registry.updateSubframeTelemetry(tabId, port, msg);
            if (updated) {
              if (
                updated.subframeApprovedCount !== prevSubCount ||
                updated.subframeBreakerState !== prevSubBreaker
              ) {
                syncTopFrameApprovedCount(updated);
              }
              syncTabSideEffects(updated);
              ensureActivePoll();
              maybeApplyPendingUpdate();
              void persistSessionSnapshots();
            }
            break;
          }
          case MSG_TYPES.SCHEDULE_TICK: {
            const subInfo = registry.get(tabId)?.subframePorts?.get(port);
            const subId = subInfo?.subId ?? 0;
            const reason = `sf:${subId}:${msg.reason ?? 'tick'}`;
            registry.scheduleTick(tabId, msg.delayMs, reason, () => {
              safePortPost(port, {
                type: MSG_TYPES.WAKE_TICK,
                reason: msg.reason ?? 'tick',
                sentAt: getNow(),
              });
            });
            ensureActivePoll();
            break;
          }
          case MSG_TYPES.PING: {
            safePortPost(port, { type: MSG_TYPES.PONG, ts: getNow() });
            break;
          }
          default:
            break;
        }
      };

      const onSubframeDisconnect = () => {
        const prevSubBreaker = registry.get(tabId)?.subframeBreakerState ?? BREAKER_STATES.CLOSED;
        if (registry.detachSubframePort(tabId, port)) {
          const cur = registry.get(tabId);
          if (cur && cur.subframeBreakerState !== prevSubBreaker) {
            syncTopFrameApprovedCount(cur);
            syncTabSideEffects(cur);
          }
          ensureActivePoll();
          maybeApplyPendingUpdate();
          void persistSessionSnapshots();
        }
      };

      port.onMessage?.addListener?.(onSubframeMessage);
      port.onDisconnect?.addListener?.(onSubframeDisconnect);
      return;
    }

    const syncConnectedEntry = (targetEntry, { clearFlags = false } = {}) => {
      if (!targetEntry) return;
      flushPendingCommandsToPort(targetEntry, { clearFlags });
      syncTabSideEffects(targetEntry);
      ensureActivePoll();
      void persistSessionSnapshots();
    };

    lastInjectedAtByTab.delete(tabId);
    const entry = registry.attachPort(tabId, port, {
      url: port.sender?.tab?.url,
      title: port.sender?.tab?.title,
    });
    // Keep pendingSync flags armed until TAB_READY is processed so an in-flight pre-connect TAB_READY
    // snapshot cannot overwrite an offline pause/reset command back to stale null/TRIPPED state!
    flushPendingCommandsToPort(entry, { clearFlags: false });
    if (entry.subframeApprovedCount > 0 || entry.subframeBreakerState !== BREAKER_STATES.CLOSED) {
      syncTopFrameApprovedCount(entry);
    }
    syncTabSideEffects(entry);
    ensureActivePoll();

    if (hydrated) {
      void persistSessionSnapshots();
    } else {
      void (async () => {
        await ready;
        if (!disposed) syncConnectedEntry(registry.get(tabId), { clearFlags: false });
      })();
    }

    const onPortMessage = (msg) => {
      if (!msg || typeof msg !== 'object') return;
      switch (msg.type) {
        case MSG_TYPES.TAB_READY:
        case MSG_TYPES.TAB_TELEMETRY: {
          const priorEntry = registry.get(tabId);
          const prevSessionId = priorEntry?.sessionId || '';
          const prevRoutePath = priorEntry?.routePath || '';
          const prevOverride = priorEntry?.tabEnabledOverride ?? null;
          const prevSubCount = priorEntry?.subframeApprovedCount ?? 0;
          const updated = registry.updateTelemetry(tabId, msg);
          if (updated) {
            if (msg.type === MSG_TYPES.TAB_READY) {
              if (prevSessionId && updated.sessionId && updated.sessionId !== prevSessionId) {
                lastBadgeByTab.delete(tabId);
              }
              flushPendingCommandsToPort(updated, { clearFlags: true });
              if (
                updated.subframeApprovedCount > 0 ||
                updated.subframeApprovedCount !== prevSubCount ||
                updated.subframeBreakerState !== BREAKER_STATES.CLOSED
              ) {
                syncTopFrameApprovedCount(updated);
              }
              syncSubframeEligibility(updated);
            } else {
              if (updated.subframeApprovedCount !== prevSubCount) {
                syncTopFrameApprovedCount(updated);
              }
              if (
                updated.tabEnabledOverride !== prevOverride ||
                updated.routePath !== prevRoutePath
              ) {
                syncSubframeEligibility(updated);
              }
              if (updated.pendingSyncOverride || updated.pendingSyncReset) {
                const raw =
                  msg.payload && typeof msg.payload === 'object' ? msg.payload : msg;
                if (
                  updated.pendingSyncOverride &&
                  raw.tabEnabledOverride === updated.tabEnabledOverride
                ) {
                  updated.pendingSyncOverride = false;
                }
                if (
                  updated.pendingSyncReset &&
                  raw.breakerState === BREAKER_STATES.CLOSED
                ) {
                  updated.pendingSyncReset = false;
                }
              }
            }
            syncTabSideEffects(updated);
            ensureActivePoll();
            maybeApplyPendingUpdate();
            void persistSessionSnapshots();
          }
          break;
        }
        case MSG_TYPES.SCHEDULE_TICK: {
          const reason = msg.reason ?? 'tick';
          registry.scheduleTick(tabId, msg.delayMs, reason, (currentEntry) => {
            broadcastToTabPorts(currentEntry, {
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
        maybeApplyPendingUpdate();
        void persistSessionSnapshots();
      }
    };

    port.onMessage?.addListener?.(onPortMessage);
    port.onDisconnect?.addListener?.(onPortDisconnect);
  };

  const onTabRemoved = (tabId) => {
    healingPromises.delete(tabId);
    lastInjectedAtByTab.delete(tabId);
    lastDiscardSettingByTab.delete(tabId);
    lastBadgeByTab.delete(tabId);
    if (registry.removeTab(tabId)) {
      ensureActivePoll();
      maybeApplyPendingUpdate();
      void persistSessionSnapshots();
    }
  };

  const onTabReplaced = (addedTabId, removedTabId) => {
    healingPromises.delete(removedTabId);
    lastInjectedAtByTab.delete(removedTabId);
    lastDiscardSettingByTab.delete(removedTabId);
    lastBadgeByTab.delete(removedTabId);
    const migrated = registry.replaceTab(addedTabId, removedTabId);
    if (migrated) {
      syncTabSideEffects(migrated);
      ensureActivePoll();
      maybeApplyPendingUpdate();
      void persistSessionSnapshots();
    }
    void reconcileOpenGeminiTabs({ healMode: 'none' });
  };

  const onTabUpdated = (_tabId, changeInfo, tab) => {
    if (!tab || typeof tab.id !== 'number') return;
    const effectiveUrl = tab.url || tab.pendingUrl || '';
    if (typeof effectiveUrl !== 'string' || !effectiveUrl.startsWith('https://gemini.google.com/')) {
      return;
    }
    if (
      changeInfo?.status === 'complete' ||
      typeof changeInfo?.title === 'string' ||
      typeof changeInfo?.discarded === 'boolean' ||
      typeof changeInfo?.frozen === 'boolean'
    ) {
      if (changeInfo?.status === 'complete' || changeInfo?.frozen === false) {
        lastInjectedAtByTab.delete(tab.id);
      }
      const healMode =
        changeInfo?.frozen === false
          ? 'disconnected'
          : changeInfo?.status === 'complete'
            ? 'orphans'
            : 'none';
      void reconcileOpenGeminiTabs({ healMode });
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
      const explicitHeal = msg.heal === 'disconnected' || msg.heal === 'all';
      const healMode = explicitHeal ? 'disconnected' : 'orphans';

      if (!tabsHydrated || (!hydrated && registry.size === 0)) {
        void (async () => {
          await ready;
          await reconcileOpenGeminiTabs({ healMode, awaitHeal: explicitHeal });
          sendResponse?.({ ok: true, tabs: registry.listSnapshots() });
        })();
        return true;
      }

      if ((explicitHeal || registry.size === 0) && typeof chromeApi?.tabs?.query === 'function') {
        void (async () => {
          await reconcileOpenGeminiTabs({ healMode, awaitHeal: explicitHeal });
          sendResponse?.({ ok: true, tabs: registry.listSnapshots() });
        })();
        return true;
      }

      sendResponse?.({ ok: true, tabs: registry.listSnapshots() });
      void reconcileOpenGeminiTabs({ healMode });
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

  const onUpdateAvailable = (details) => {
    if (disposed) return;
    pendingUpdateVersion =
      typeof details?.version === 'string' && details.version.length > 0
        ? details.version
        : 'pending';
    maybeApplyPendingUpdate();
  };

  const broadcastAlarmPing = () => {
    const ts = getNow();
    for (const entry of registry.tabs.values()) {
      if (entry.discarded || entry.frozen) continue;
      if (entry.port || entry.subframePorts?.size > 0) {
        broadcastToTabPorts(entry, {
          type: MSG_TYPES.PING,
          ts,
          rotateIntervalMs: PORT_ROTATE_INTERVAL_MS,
        });
      } else if (isEntryEffectiveEnabled(entry, policy.globalEnabled)) {
        void healSingleTab(entry.tabId);
      }
    }
  };

  const onAlarm = (alarm) => {
    if (alarm?.name !== SW_HEARTBEAT_ALARM_NAME) return;
    if (maybeApplyPendingUpdate()) return;
    const healMode = policy.globalEnabled ? 'disconnected' : 'none';
    if (tabsHydrated) {
      broadcastAlarmPing();
      void reconcileOpenGeminiTabs({ healMode });
      return;
    }
    void (async () => {
      await ready;
      if (maybeApplyPendingUpdate()) return;
      await reconcileOpenGeminiTabs({ healMode: policy.globalEnabled ? 'disconnected' : 'none' });
      broadcastAlarmPing();
    })();
  };

  chromeApi?.runtime?.onInstalled?.addListener?.(onInstalled);
  chromeApi?.runtime?.onUpdateAvailable?.addListener?.(onUpdateAvailable);
  chromeApi?.runtime?.onStartup?.addListener?.(onStartup);
  chromeApi?.runtime?.onConnect?.addListener?.(onConnect);
  chromeApi?.runtime?.onMessage?.addListener?.(onRuntimeMessage);
  chromeApi?.tabs?.onRemoved?.addListener?.(onTabRemoved);
  chromeApi?.tabs?.onReplaced?.addListener?.(onTabReplaced);
  chromeApi?.tabs?.onUpdated?.addListener?.(onTabUpdated);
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
    clearPendingUpdateTimer();
    pendingUpdateVersion = null;
    healingPromises.clear();
    lastInjectedAtByTab.clear();
    chromeApi?.runtime?.onInstalled?.removeListener?.(onInstalled);
    chromeApi?.runtime?.onUpdateAvailable?.removeListener?.(onUpdateAvailable);
    chromeApi?.runtime?.onStartup?.removeListener?.(onStartup);
    chromeApi?.runtime?.onConnect?.removeListener?.(onConnect);
    chromeApi?.runtime?.onMessage?.removeListener?.(onRuntimeMessage);
    chromeApi?.tabs?.onRemoved?.removeListener?.(onTabRemoved);
    chromeApi?.tabs?.onReplaced?.removeListener?.(onTabReplaced);
    chromeApi?.tabs?.onUpdated?.removeListener?.(onTabUpdated);
    chromeApi?.storage?.onChanged?.removeListener?.(onStorageChanged);
    chromeApi?.alarms?.onAlarm?.removeListener?.(onAlarm);
    registry.dispose();
  };

  return {
    registry,
    ready,
    reconcileOpenGeminiTabs,
    injectIntoExistingGeminiTabs,
    getPollIntervalMs: () => currentPollIntervalMs,
    getPendingUpdateVersion: () => pendingUpdateVersion,
    dispose,
  };
}

if (globalThis.chrome?.runtime?.onConnect) {
  initBackgroundServiceWorker();
}
