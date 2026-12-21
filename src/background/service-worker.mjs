import {
  STORAGE_KEY_POLICY,
  PORT_NAME_KEEPALIVE,
  PORT_ROTATE_INTERVAL_MS,
  SW_HEARTBEAT_ALARM_NAME,
  SW_HEARTBEAT_PERIOD_MINUTES,
  BREAKER_STATES,
  MSG_TYPES,
  computeEffectiveEnabled,
  extractGeminiPathname,
  generateRuntimeId,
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

export const SW_ACTIVE_POLL_INTERVAL_MS = 1500;
const HEAL_REINJECT_COOLDOWN_MS = 2_000;
const HEAL_PING_TIMEOUT_MS = 400;

function computeTabBadge(entry, globalEnabled) {
  if (entry.breakerState && entry.breakerState !== BREAKER_STATES.CLOSED) {
    return { text: '!', color: '#d93025' };
  }
  if (!computeEffectiveEnabled(globalEnabled, entry.tabEnabledOverride)) {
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

  const swInstanceId = generateRuntimeId('sw');
  const tabs = new Map();
  let policy = normalizePolicyConfig();
  let disposed = false;
  let activePollHandle = null;
  let currentPollIntervalMs = 0;
  let reconcileInFlight = null;
  const healingPromises = new Map();
  const lastInjectedAtByTab = new Map();
  let injectMutex = Promise.resolve();
  const lastDiscardSettingByTab = new Map();
  const lastBadgeByTab = new Map();

  const ensureEntry = (tabId, meta = {}) => {
    let entry = tabs.get(tabId);
    if (!entry) {
      entry = {
        tabId,
        sessionId: '',
        url: typeof meta.url === 'string' ? meta.url : '',
        title: typeof meta.title === 'string' ? meta.title : '',
        routePath: extractGeminiPathname(meta.url) || '/app',
        discarded: meta.discarded === true,
        frozen: meta.frozen === true,
        loading: meta.loading === true,
        port: null,
        subframePorts: new Set(),
        approvedCount: 0,
        breakerState: BREAKER_STATES.CLOSED,
        breakerReason: '',
        tabEnabledOverride: null,
      };
      tabs.set(tabId, entry);
    }
    return entry;
  };

  const broadcastToTabPorts = (entry, payload, { subframesOnly = false } = {}) => {
    if (!entry) return false;
    let delivered = false;
    if (!subframesOnly && entry.port && safePortPost(entry.port, payload)) {
      delivered = true;
    }
    for (const subPort of entry.subframePorts) {
      if (safePortPost(subPort, payload)) delivered = true;
    }
    return delivered;
  };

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
      const protect =
        computeEffectiveEnabled(policy.globalEnabled, entry.tabEnabledOverride) &&
        entry.breakerState === BREAKER_STATES.CLOSED;
      const desiredAutoDiscardable = !protect;
      if (lastDiscardSettingByTab.get(entry.tabId) !== desiredAutoDiscardable) {
        lastDiscardSettingByTab.set(entry.tabId, desiredAutoDiscardable);
        void safeAsync(() =>
          chromeApi.tabs.update(entry.tabId, { autoDiscardable: desiredAutoDiscardable }),
        );
      }
    }
  };

  const isPollableTabEntry = (entry) =>
    !entry.discarded &&
    !entry.frozen &&
    (Boolean(entry.port) || entry.subframePorts.size > 0) &&
    isEligibleChatRoute(entry.routePath) &&
    computeEffectiveEnabled(policy.globalEnabled, entry.tabEnabledOverride) &&
    entry.breakerState === BREAKER_STATES.CLOSED;

  const hasActiveConnectedTab = () => {
    if (disposed || !policy.globalEnabled) return false;
    for (const entry of tabs.values()) {
      if (isPollableTabEntry(entry)) return true;
    }
    return false;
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
    if (!hasActiveConnectedTab()) {
      stopActivePoll();
      return;
    }
    if (activePollHandle !== null) return;

    currentPollIntervalMs = SW_ACTIVE_POLL_INTERVAL_MS;
    activePollHandle = timers.setPoll(() => {
      if (!hasActiveConnectedTab()) {
        stopActivePoll();
        return;
      }
      const sentAt = getNow();
      for (const entry of tabs.values()) {
        if (isPollableTabEntry(entry)) {
          broadcastToTabPorts(entry, {
            type: MSG_TYPES.WAKE_TICK,
            reason: 'sw_active_poll',
            sentAt,
            swInstanceId,
          });
        }
      }
    }, SW_ACTIVE_POLL_INTERVAL_MS);
    activePollHandle?.unref?.();
  };

  const applyTelemetry = (entry, raw) => {
    const patch = raw?.payload && typeof raw.payload === 'object' ? raw.payload : raw || {};
    const prevSession = entry.sessionId;
    entry.discarded = false;
    entry.frozen = false;
    entry.loading = false;
    if (typeof patch.sessionId === 'string' && patch.sessionId) entry.sessionId = patch.sessionId;
    if (typeof patch.url === 'string' && patch.url.startsWith('https://gemini.google.com/')) {
      entry.url = patch.url;
    }
    if (typeof patch.title === 'string' && patch.title) entry.title = patch.title;
    if (typeof patch.routePath === 'string' && patch.routePath.startsWith('/')) {
      entry.routePath = patch.routePath;
    }
    if (typeof patch.approvedCount === 'number' && Number.isFinite(patch.approvedCount)) {
      entry.approvedCount = Math.max(0, Math.floor(patch.approvedCount));
    }
    if (typeof patch.breakerState === 'string' && patch.breakerState) {
      entry.breakerState = patch.breakerState;
      entry.breakerReason = typeof patch.breakerReason === 'string' ? patch.breakerReason : '';
    }
    if (!prevSession && entry.tabEnabledOverride === false && patch.tabEnabledOverride === null) {
      safePortPost(entry.port, { type: MSG_TYPES.SET_TAB_OVERRIDE, enabled: false });
    } else if (patch.tabEnabledOverride === null || typeof patch.tabEnabledOverride === 'boolean') {
      entry.tabEnabledOverride = patch.tabEnabledOverride;
    }
    if (prevSession && entry.sessionId && prevSession !== entry.sessionId) {
      lastBadgeByTab.delete(entry.tabId);
    }
    if (entry.subframePorts.size > 0) {
      const subOverride = isEligibleChatRoute(entry.routePath) ? entry.tabEnabledOverride : false;
      broadcastToTabPorts(entry, { type: MSG_TYPES.SET_TAB_OVERRIDE, enabled: subOverride }, { subframesOnly: true });
    }
    syncTabSideEffects(entry);
    ensureActivePoll();
  };

  const isWithinInjectCooldown = (tabId) => {
    const prev = lastInjectedAtByTab.get(tabId);
    return prev !== undefined && getNow() - prev >= 0 && getNow() - prev < HEAL_REINJECT_COOLDOWN_MS;
  };

  const injectScriptsIntoTab = async (tabId) => {
    if (disposed || !chromeApi?.scripting?.executeScript || isWithinInjectCooldown(tabId)) return;
    lastInjectedAtByTab.set(tabId, getNow());

    const prevMutex = injectMutex;
    let releaseMutex;
    injectMutex = new Promise((resolve) => { releaseMutex = resolve; });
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

  const pingTopFrameBounded = async (tabId) => {
    const rpcPromise = sendTabRpc(
      chromeApi,
      tabId,
      { type: MSG_TYPES.PING, ts: getNow(), reconnectPort: true, swInstanceId },
      { frameId: 0 },
    );
    let timeoutId = null;
    try {
      const timeoutPromise = new Promise((resolve) => {
        timeoutId = timers.setTimer(() => {
          timeoutId = null;
          resolve({ ok: false, response: null });
        }, HEAL_PING_TIMEOUT_MS);
      });
      return await Promise.race([rpcPromise, timeoutPromise]);
    } finally {
      if (timeoutId !== null) timers.clearTimer(timeoutId);
    }
  };

  const healSingleTab = async (tabId) => {
    if (disposed) return;
    const inflight = healingPromises.get(tabId);
    if (inflight) return inflight;

    const entry = tabs.get(tabId);
    if (!entry || entry.port || entry.discarded || entry.frozen || entry.loading) return;
    if (isWithinInjectCooldown(tabId)) return;

    const task = (async () => {
      if (typeof chromeApi?.tabs?.sendMessage === 'function') {
        const pingRes = await pingTopFrameBounded(tabId);
        if (pingRes.ok) {
          if (!disposed && pingRes.response?.telemetry) applyTelemetry(entry, pingRes.response.telemetry);
          return;
        }
      }
      const latest = tabs.get(tabId);
      if (!disposed && latest && !latest.port && !latest.discarded && !latest.frozen && !latest.loading) {
        await injectScriptsIntoTab(tabId);
      }
    })();

    healingPromises.set(tabId, task);
    try {
      await task;
    } finally {
      if (healingPromises.get(tabId) === task) healingPromises.delete(tabId);
    }
  };

  const reconcileOpenGeminiTabs = async ({ heal = false } = {}) => {
    if (disposed || !chromeApi?.tabs?.query) return;
    if (!reconcileInFlight) {
      reconcileInFlight = (async () => {
        try {
          const openTabs = await queryGeminiTabs(chromeApi);
          if (disposed || !Array.isArray(openTabs)) return;
          const liveIds = new Set();
          for (const bTab of openTabs) {
            if (!bTab || typeof bTab.id !== 'number') continue;
            liveIds.add(bTab.id);
            const rawUrl = bTab.url || bTab.pendingUrl || '';
            const pathname = extractGeminiPathname(rawUrl) || '/app';
            if (!tabs.has(bTab.id) && !isEligibleChatRoute(pathname)) continue;
            const entry = ensureEntry(bTab.id, { url: rawUrl, title: bTab.title });
            if (rawUrl) entry.url = rawUrl;
            if (bTab.title) entry.title = bTab.title;
            if (!entry.port) entry.routePath = pathname;
            entry.discarded = bTab.discarded === true;
            entry.frozen = bTab.frozen === true;
            entry.loading = bTab.status === 'loading';
            syncTabSideEffects(entry);
          }
          for (const [id, entry] of Array.from(tabs.entries())) {
            if (!entry.port && entry.subframePorts.size === 0 && !liveIds.has(id)) {
              tabs.delete(id);
              lastDiscardSettingByTab.delete(id);
              lastBadgeByTab.delete(id);
            }
          }
          ensureActivePoll();
        } finally {
          reconcileInFlight = null;
        }
      })();
    }
    await reconcileInFlight;

    if (heal && policy.globalEnabled) {
      const tasks = [];
      for (const entry of tabs.values()) {
        if (!entry.port && !entry.discarded && !entry.frozen && !entry.loading) {
          if (computeEffectiveEnabled(policy.globalEnabled, entry.tabEnabledOverride)) {
            tasks.push(healSingleTab(entry.tabId));
          }
        }
      }
      if (tasks.length > 0) await Promise.all(tasks);
    }
  };

  const ready = (async () => {
    const storedPolicy = await readStorageKey(chromeApi?.storage?.local, chromeApi, STORAGE_KEY_POLICY);
    if (!disposed && storedPolicy !== undefined) {
      policy = normalizePolicyConfig(storedPolicy);
    }
    if (!disposed) {
      await reconcileOpenGeminiTabs({ heal: true });
    }
  })();

  const injectIntoExistingGeminiTabs = async () => {
    if (!chromeApi?.tabs?.query || !chromeApi?.scripting?.executeScript) return;
    const openTabs = await queryGeminiTabs(chromeApi);
    if (!Array.isArray(openTabs)) return;
    for (const tab of openTabs) {
      if (!tab || typeof tab.id !== 'number' || tab.discarded === true || tab.frozen === true) continue;
      const inflight = healingPromises.get(tab.id);
      if (inflight) await inflight;
      await injectScriptsIntoTab(tab.id);
    }
  };

  const onConnect = (port) => {
    if (!port || port.name !== PORT_NAME_KEEPALIVE) return;
    const tabId = port.sender?.tab?.id;
    if (typeof tabId !== 'number' || !Number.isFinite(tabId)) return;
    const isSubframe = typeof port.sender?.frameId === 'number' && port.sender.frameId > 0;
    const entry = ensureEntry(tabId, {
      url: port.sender?.tab?.url,
      title: port.sender?.tab?.title,
    });
    entry.discarded = false;
    entry.frozen = false;
    entry.loading = false;

    if (isSubframe) {
      entry.subframePorts.add(port);
      safePortPost(port, { type: MSG_TYPES.PONG, ts: getNow(), swInstanceId });
      const subOverride = isEligibleChatRoute(entry.routePath) ? entry.tabEnabledOverride : false;
      if (subOverride !== null) {
        safePortPost(port, { type: MSG_TYPES.SET_TAB_OVERRIDE, enabled: subOverride });
      }
      ensureActivePoll();

      port.onMessage?.addListener?.((msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === MSG_TYPES.SUBFRAME_EVENT) {
          if (!safePortPost(entry.port, msg)) {
            void sendTabRpc(chromeApi, tabId, msg, { frameId: 0 });
          }
        } else if (msg.type === MSG_TYPES.PING) {
          safePortPost(port, { type: MSG_TYPES.PONG, ts: getNow(), swInstanceId });
        }
      });
      port.onDisconnect?.addListener?.(() => {
        entry.subframePorts.delete(port);
        ensureActivePoll();
      });
      return;
    }

    lastInjectedAtByTab.delete(tabId);
    entry.port = port;
    safePortPost(port, { type: MSG_TYPES.PONG, ts: getNow(), swInstanceId });
    syncTabSideEffects(entry);
    ensureActivePoll();

    port.onMessage?.addListener?.((msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === MSG_TYPES.TAB_READY || msg.type === MSG_TYPES.TAB_TELEMETRY) {
        applyTelemetry(entry, msg);
      } else if (msg.type === MSG_TYPES.PING) {
        safePortPost(entry.port ?? port, { type: MSG_TYPES.PONG, ts: getNow(), swInstanceId });
      }
    });

    port.onDisconnect?.addListener?.(() => {
      if (entry.port === port) {
        entry.port = null;
        ensureActivePoll();
      }
    });
  };

  const onRuntimeMessage = (msg, sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return false;
    const targetTabId =
      typeof msg.tabId === 'number' && Number.isFinite(msg.tabId)
        ? msg.tabId
        : typeof sender?.tab?.id === 'number'
          ? sender.tab.id
          : null;

    if (msg.type === MSG_TYPES.SUBFRAME_EVENT && targetTabId !== null) {
      const entry = tabs.get(targetTabId);
      if (!safePortPost(entry?.port, msg)) {
        void sendTabRpc(chromeApi, targetTabId, msg, { frameId: 0 });
      }
      sendResponse?.({ ok: true });
      return false;
    }

    if ((msg.type === MSG_TYPES.SET_TAB_OVERRIDE || msg.type === MSG_TYPES.RESET_TAB_BREAKER) && targetTabId !== null) {
      if (msg.type === MSG_TYPES.SET_TAB_OVERRIDE && msg.isolateOthers) {
        for (const other of tabs.values()) {
          if (other.tabId === targetTabId) continue;
          other.tabEnabledOverride = false;
          syncTabSideEffects(other);
          if (!broadcastToTabPorts(other, { type: MSG_TYPES.SET_TAB_OVERRIDE, enabled: false })) {
            void sendTabRpc(chromeApi, other.tabId, { type: MSG_TYPES.SET_TAB_OVERRIDE, enabled: false });
          }
        }
        if (!policy.globalEnabled) {
          policy = normalizePolicyConfig({ ...policy, globalEnabled: true });
          if (chromeApi?.storage?.local?.set) {
            void invokeChromeMethod(chromeApi.storage.local, chromeApi.storage.local.set, {
              [STORAGE_KEY_POLICY]: policy,
            });
          }
        }
      }

      const entry = ensureEntry(targetTabId);
      let payload;
      if (msg.type === MSG_TYPES.RESET_TAB_BREAKER) {
        entry.breakerState = BREAKER_STATES.CLOSED;
        entry.breakerReason = '';
        payload = { type: MSG_TYPES.RESET_TAB_BREAKER };
      } else {
        const effectiveGlobal = msg.isolateOthers ? true : policy.globalEnabled;
        entry.tabEnabledOverride = normalizeTabOverride(msg.enabled, effectiveGlobal);
        payload = { type: MSG_TYPES.SET_TAB_OVERRIDE, enabled: entry.tabEnabledOverride };
      }

      syncTabSideEffects(entry);
      ensureActivePoll();
      const delivered = broadcastToTabPorts(entry, payload);
      if (typeof chromeApi?.tabs?.sendMessage === 'function') {
        if (!delivered) {
          void (async () => {
            const res = await sendTabRpc(chromeApi, targetTabId, payload);
            sendResponse?.({ ok: res.ok, tabId: targetTabId });
          })();
          return true;
        }
        void sendTabRpc(chromeApi, targetTabId, payload);
      }
      sendResponse?.({ ok: delivered, tabId: targetTabId });
      return false;
    }

    return false;
  };

  const onTabRemoved = (tabId) => {
    healingPromises.delete(tabId);
    lastInjectedAtByTab.delete(tabId);
    lastDiscardSettingByTab.delete(tabId);
    lastBadgeByTab.delete(tabId);
    if (tabs.delete(tabId)) ensureActivePoll();
  };

  const onTabReplaced = (addedTabId, removedTabId) => {
    onTabRemoved(removedTabId);
    void reconcileOpenGeminiTabs({ heal: false });
    void addedTabId;
  };

  const onTabUpdated = (_tabId, changeInfo, tab) => {
    if (!tab || typeof tab.id !== 'number') return;
    const rawUrl = tab.url || tab.pendingUrl || '';
    if (typeof rawUrl !== 'string' || !rawUrl.startsWith('https://gemini.google.com/')) return;
    if (
      changeInfo?.status === 'complete' ||
      typeof changeInfo?.title === 'string' ||
      typeof changeInfo?.discarded === 'boolean' ||
      typeof changeInfo?.frozen === 'boolean'
    ) {
      if (changeInfo?.status === 'complete' || changeInfo?.frozen === false) {
        lastInjectedAtByTab.delete(tab.id);
      }
      void reconcileOpenGeminiTabs({
        heal: changeInfo?.status === 'complete' || changeInfo?.frozen === false,
      });
    }
  };

  const onStorageChanged = (changes, areaName) => {
    if (areaName && areaName !== 'local') return;
    if (!changes || !(STORAGE_KEY_POLICY in changes)) return;
    policy = normalizePolicyConfig(changes[STORAGE_KEY_POLICY]?.newValue);
    for (const entry of tabs.values()) syncTabSideEffects(entry);
    ensureActivePoll();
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
      await reconcileOpenGeminiTabs({ heal: true });
    })();
  };

  const onAlarm = (alarm) => {
    if (alarm?.name !== SW_HEARTBEAT_ALARM_NAME) return;
    const ts = getNow();
    for (const entry of tabs.values()) {
      if (entry.discarded || entry.frozen) continue;
      if (entry.port || entry.subframePorts.size > 0) {
        broadcastToTabPorts(entry, {
          type: MSG_TYPES.PING,
          ts,
          rotateIntervalMs: PORT_ROTATE_INTERVAL_MS,
          swInstanceId,
        });
      }
      if (
        policy.globalEnabled &&
        isEligibleChatRoute(entry.routePath) &&
        computeEffectiveEnabled(policy.globalEnabled, entry.tabEnabledOverride) &&
        typeof chromeApi?.tabs?.sendMessage === 'function'
      ) {
        void sendTabRpc(chromeApi, entry.tabId, { type: MSG_TYPES.PING, ts, swInstanceId });
      }
    }
    void reconcileOpenGeminiTabs({ heal: true });
  };

  chromeApi?.runtime?.onInstalled?.addListener?.(onInstalled);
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
    healingPromises.clear();
    lastInjectedAtByTab.clear();
    chromeApi?.runtime?.onInstalled?.removeListener?.(onInstalled);
    chromeApi?.runtime?.onStartup?.removeListener?.(onStartup);
    chromeApi?.runtime?.onConnect?.removeListener?.(onConnect);
    chromeApi?.runtime?.onMessage?.removeListener?.(onRuntimeMessage);
    chromeApi?.tabs?.onRemoved?.removeListener?.(onTabRemoved);
    chromeApi?.tabs?.onReplaced?.removeListener?.(onTabReplaced);
    chromeApi?.tabs?.onUpdated?.removeListener?.(onTabUpdated);
    chromeApi?.storage?.onChanged?.removeListener?.(onStorageChanged);
    chromeApi?.alarms?.onAlarm?.removeListener?.(onAlarm);
    tabs.clear();
  };

  return {
    tabs,
    ready,
    reconcileOpenGeminiTabs,
    injectIntoExistingGeminiTabs,
    getPollIntervalMs: () => currentPollIntervalMs,
    dispose,
  };
}

if (globalThis.chrome?.runtime?.onConnect) {
  initBackgroundServiceWorker();
}
