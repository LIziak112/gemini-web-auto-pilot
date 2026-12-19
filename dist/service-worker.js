// --- src/shared/contracts.mjs ---
const crypto = globalThis.crypto;
const STORAGE_KEY_POLICY = 'gwap_policy_config_v1';
const SESSION_KEY_TABS = 'gwap_session_tabs_v1';
const PORT_NAME_KEEPALIVE = 'gwap_keepalive_port_v1';
const PORT_ROTATE_INTERVAL_MS = 240_000;
const SW_HEARTBEAT_ALARM_NAME = 'gwap_sw_heartbeat_v1';
// Official Chrome 120+ alarms minimum period floor is 0.5 minutes (30s)
const SW_HEARTBEAT_PERIOD_MINUTES = 0.5;

const ACTION_TIERS = Object.freeze({
  CUSTOM_ALLOW: 'CUSTOM_ALLOW',
  PERMISSION_ALLOW: 'PERMISSION_ALLOW',
  TASK_ADVANCE: 'TASK_ADVANCE',
  CONTINUE_STREAM: 'CONTINUE_STREAM',
});

const BREAKER_STATES = Object.freeze({
  CLOSED: 'CLOSED',
  TRIPPED_QUOTA: 'TRIPPED_QUOTA',
  TRIPPED_STAGNANT: 'TRIPPED_STAGNANT',
  TRIPPED_CAP: 'TRIPPED_CAP',
});

const MSG_TYPES = Object.freeze({
  TAB_READY: 'TAB_READY',
  SCHEDULE_TICK: 'SCHEDULE_TICK',
  WAKE_TICK: 'WAKE_TICK',
  TAB_TELEMETRY: 'TAB_TELEMETRY',
  PING: 'PING',
  PONG: 'PONG',
  QUERY_ALL_TABS: 'QUERY_ALL_TABS',
  RESET_TAB_BREAKER: 'RESET_TAB_BREAKER',
  SET_TAB_OVERRIDE: 'SET_TAB_OVERRIDE',
});

const DEFAULT_POLICY_CONFIG = Object.freeze({
  globalEnabled: true,
  approvalTier: 'always', // 'always' | 'session' | 'once'
  autoAdvanceTask: true,
  autoClickContinue: true,
  showInPageHud: true,
  clickDelayMs: 180,
  settleWindowMs: 1800,
  elementCooldownMs: 2500,
  maxConsecutiveContinues: 12,
  customAllowLabels: Object.freeze([]),
});

const VALID_TIERS = new Set(['always', 'session', 'once']);

function clampInt(val, min, max, fallback) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function normalizePolicyConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  let customAllowLabels = [];
  if (Array.isArray(src.customAllowLabels)) {
    customAllowLabels = src.customAllowLabels
      .map((item) => String(item ?? '').trim())
      .filter((item) => item.length > 0 && item.length <= 48)
      .slice(0, 50);
  } else if (typeof src.customAllowLabels === 'string') {
    customAllowLabels = src.customAllowLabels
      .split(/[,，\n]/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0 && item.length <= 48)
      .slice(0, 50);
  }

  return {
    globalEnabled: typeof src.globalEnabled === 'boolean' ? src.globalEnabled : DEFAULT_POLICY_CONFIG.globalEnabled,
    approvalTier: VALID_TIERS.has(src.approvalTier) ? src.approvalTier : DEFAULT_POLICY_CONFIG.approvalTier,
    autoAdvanceTask: typeof src.autoAdvanceTask === 'boolean' ? src.autoAdvanceTask : DEFAULT_POLICY_CONFIG.autoAdvanceTask,
    autoClickContinue: typeof src.autoClickContinue === 'boolean' ? src.autoClickContinue : DEFAULT_POLICY_CONFIG.autoClickContinue,
    showInPageHud: typeof src.showInPageHud === 'boolean' ? src.showInPageHud : DEFAULT_POLICY_CONFIG.showInPageHud,
    clickDelayMs: clampInt(src.clickDelayMs, 0, 5000, DEFAULT_POLICY_CONFIG.clickDelayMs),
    settleWindowMs: clampInt(src.settleWindowMs, 300, 30_000, DEFAULT_POLICY_CONFIG.settleWindowMs),
    elementCooldownMs: clampInt(src.elementCooldownMs, 500, 60_000, DEFAULT_POLICY_CONFIG.elementCooldownMs),
    maxConsecutiveContinues: clampInt(src.maxConsecutiveContinues, 1, 200, DEFAULT_POLICY_CONFIG.maxConsecutiveContinues),
    customAllowLabels,
  };
}

function generateId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return crypto.randomUUID();
}

function createTabSessionState(pathname = '/app', nowMs = Date.now()) {
  return {
    sessionId: generateId(),
    routePath: String(pathname || '/app'),
    tabEnabledOverride: null,
    initialHistoricalNodes: new WeakSet(),
    clickedCooldownMap: new WeakMap(),
    observedShadowRoots: new WeakSet(),
    lastDomMutationAt: nowMs,
    isStreamingActive: false,
    consecutiveContinues: 0,
    approvedCount: 0,
    lastActionLabel: '',
    lastResponseFingerprint: '',
    breakerState: BREAKER_STATES.CLOSED,
    breakerReason: '',
  };
}

// --- src/background/tab-registry.mjs ---
const MIN_TICK_DELAY_MS = 20;
const MAX_TICK_DELAY_MS = 60_000;

function clampDelayMs(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return MIN_TICK_DELAY_MS;
  return Math.min(MAX_TICK_DELAY_MS, Math.max(MIN_TICK_DELAY_MS, Math.round(num)));
}

class TabRegistry {
  constructor({ timerApi = globalThis, nowFn = () => Date.now() } = {}) {
    this.timerApi = timerApi;
    this.nowFn = nowFn;
    this.tabs = new Map();
  }

  get size() {
    return this.tabs.size;
  }

  get(tabId) {
    return this.tabs.get(tabId) ?? null;
  }

  hydrateFromSession(snapshots = []) {
    if (!Array.isArray(snapshots)) return 0;
    let restored = 0;
    const now = this.nowFn();

    for (let i = 0; i < snapshots.length; i++) {
      const snap = snapshots[i];
      if (!snap || typeof snap.tabId !== 'number' || !Number.isFinite(snap.tabId)) continue;
      if (this.tabs.has(snap.tabId)) continue;

      this.tabs.set(snap.tabId, {
        tabId: snap.tabId,
        port: null,
        url: typeof snap.url === 'string' ? snap.url : '',
        title: typeof snap.title === 'string' ? snap.title : '',
        approvedCount:
          typeof snap.approvedCount === 'number' && Number.isFinite(snap.approvedCount)
            ? Math.max(0, Math.floor(snap.approvedCount))
            : 0,
        breakerState:
          typeof snap.breakerState === 'string' && snap.breakerState.length > 0
            ? snap.breakerState
            : BREAKER_STATES.CLOSED,
        breakerReason: typeof snap.breakerReason === 'string' ? snap.breakerReason : '',
        tabEnabledOverride:
          snap.tabEnabledOverride === null || typeof snap.tabEnabledOverride === 'boolean'
            ? snap.tabEnabledOverride
            : null,
        connectedAt: typeof snap.connectedAt === 'number' ? snap.connectedAt : now,
        lastSeenAt: typeof snap.lastSeenAt === 'number' ? snap.lastSeenAt : now,
        timers: new Map(),
      });
      restored += 1;
    }
    return restored;
  }

  attachPort(tabId, port, meta = {}) {
    const now = this.nowFn();
    const existing = this.tabs.get(tabId);
    if (existing) {
      existing.port = port;
      if (typeof meta.url === 'string' && meta.url.length > 0) existing.url = meta.url;
      if (typeof meta.title === 'string' && meta.title.length > 0) existing.title = meta.title;
      existing.lastSeenAt = now;
      return existing;
    }

    const entry = {
      tabId,
      port,
      url: typeof meta.url === 'string' ? meta.url : '',
      title: typeof meta.title === 'string' ? meta.title : '',
      approvedCount: 0,
      breakerState: BREAKER_STATES.CLOSED,
      breakerReason: '',
      tabEnabledOverride: null,
      connectedAt: now,
      lastSeenAt: now,
      timers: new Map(),
    };
    this.tabs.set(tabId, entry);
    return entry;
  }

  detachPort(tabId, disconnectedPort) {
    const entry = this.tabs.get(tabId);
    if (!entry) return false;
    if (entry.port !== disconnectedPort) return false;

    this.clearTabTimers(tabId);
    this.tabs.delete(tabId);
    return true;
  }

  updateTelemetry(tabId, rawPatch = {}) {
    const entry = this.tabs.get(tabId);
    if (!entry) return null;
    const patch =
      rawPatch && typeof rawPatch.payload === 'object' && rawPatch.payload !== null
        ? { ...rawPatch, ...rawPatch.payload }
        : rawPatch || {};

    if (typeof patch.url === 'string') entry.url = patch.url;
    if (typeof patch.title === 'string') entry.title = patch.title;
    if (typeof patch.approvedCount === 'number' && Number.isFinite(patch.approvedCount)) {
      entry.approvedCount = Math.max(0, Math.floor(patch.approvedCount));
    }
    if (typeof patch.breakerState === 'string' && patch.breakerState.length > 0) {
      entry.breakerState = patch.breakerState;
    }
    if (typeof patch.breakerReason === 'string') {
      entry.breakerReason = patch.breakerReason;
    }
    if (patch.tabEnabledOverride === null || typeof patch.tabEnabledOverride === 'boolean') {
      entry.tabEnabledOverride = patch.tabEnabledOverride;
    }
    entry.lastSeenAt = this.nowFn();
    return entry;
  }

  resetBreaker(tabId) {
    const entry = this.tabs.get(tabId);
    if (!entry) return null;
    entry.breakerState = BREAKER_STATES.CLOSED;
    entry.breakerReason = '';
    entry.lastSeenAt = this.nowFn();
    return entry;
  }

  setTabOverride(tabId, enabled) {
    const entry = this.tabs.get(tabId);
    if (!entry) return null;
    entry.tabEnabledOverride = typeof enabled === 'boolean' ? enabled : null;
    entry.lastSeenAt = this.nowFn();
    return entry;
  }

  scheduleTick(tabId, delayMs, reason, onFire) {
    const entry = this.tabs.get(tabId);
    if (!entry || typeof onFire !== 'function') return false;

    const reasonKey = String(reason || 'tick');
    const existingTimerId = entry.timers.get(reasonKey);
    if (existingTimerId !== undefined) {
      this.timerApi.clearTimeout(existingTimerId);
      entry.timers.delete(reasonKey);
    }

    const clamped = clampDelayMs(delayMs);
    const timerId = this.timerApi.setTimeout(() => {
      const current = this.tabs.get(tabId);
      if (!current) return;
      current.timers.delete(reasonKey);
      onFire(current);
    }, clamped);

    entry.timers.set(reasonKey, timerId);
    return true;
  }

  clearTabTimers(tabId) {
    const entry = this.tabs.get(tabId);
    if (!entry) return 0;
    let cleared = 0;
    for (const timerId of entry.timers.values()) {
      this.timerApi.clearTimeout(timerId);
      cleared += 1;
    }
    entry.timers.clear();
    return cleared;
  }

  removeTab(tabId) {
    if (!this.tabs.has(tabId)) return false;
    this.clearTabTimers(tabId);
    this.tabs.delete(tabId);
    return true;
  }

  activeTimerCount() {
    let total = 0;
    for (const entry of this.tabs.values()) {
      total += entry.timers.size;
    }
    return total;
  }

  listSnapshots() {
    return Array.from(this.tabs.values())
      .sort((a, b) => a.tabId - b.tabId)
      .map((entry) => ({
        tabId: entry.tabId,
        url: entry.url,
        title: entry.title,
        approvedCount: entry.approvedCount,
        breakerState: entry.breakerState,
        breakerReason: entry.breakerReason,
        tabEnabledOverride: entry.tabEnabledOverride,
        connectedAt: entry.connectedAt,
        lastSeenAt: entry.lastSeenAt,
        pendingTimers: entry.timers.size,
        connected: Boolean(entry.port),
      }));
  }

  dispose() {
    for (const tabId of Array.from(this.tabs.keys())) {
      this.clearTabTimers(tabId);
    }
    this.tabs.clear();
  }
}

// --- src/background/service-worker.mjs ---
const SW_ACTIVE_POLL_INTERVAL_MS = 1500;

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

function initBackgroundServiceWorker({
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
