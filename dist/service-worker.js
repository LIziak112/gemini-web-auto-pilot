// --- src/shared/contracts.mjs ---
const __gwap_m0_contracts = (() => {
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
    allowQuickYesChips: true,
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

  function parseCustomAllowLabels(rawLabels) {
    const items = Array.isArray(rawLabels)
      ? rawLabels
      : typeof rawLabels === 'string'
        ? rawLabels.split(/[,，\n]/)
        : [];
    if (items.length === 0) return [];

    const out = [];
    const seen = new Set();
    for (let i = 0; i < items.length && out.length < 50; i++) {
      const trimmed = String(items[i] ?? '').trim();
      if (!trimmed || trimmed.length > 48) continue;
      const dedupeKey = trimmed.toLowerCase();
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      out.push(trimmed);
    }
    return out;
  }

  function normalizePolicyConfig(raw = {}) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
      globalEnabled:
        typeof src.globalEnabled === 'boolean'
          ? src.globalEnabled
          : DEFAULT_POLICY_CONFIG.globalEnabled,
      approvalTier: VALID_TIERS.has(src.approvalTier)
        ? src.approvalTier
        : DEFAULT_POLICY_CONFIG.approvalTier,
      autoAdvanceTask:
        typeof src.autoAdvanceTask === 'boolean'
          ? src.autoAdvanceTask
          : DEFAULT_POLICY_CONFIG.autoAdvanceTask,
      autoClickContinue:
        typeof src.autoClickContinue === 'boolean'
          ? src.autoClickContinue
          : DEFAULT_POLICY_CONFIG.autoClickContinue,
      allowQuickYesChips:
        typeof src.allowQuickYesChips === 'boolean'
          ? src.allowQuickYesChips
          : DEFAULT_POLICY_CONFIG.allowQuickYesChips,
      showInPageHud:
        typeof src.showInPageHud === 'boolean'
          ? src.showInPageHud
          : DEFAULT_POLICY_CONFIG.showInPageHud,
      clickDelayMs: clampInt(src.clickDelayMs, 0, 5000, DEFAULT_POLICY_CONFIG.clickDelayMs),
      settleWindowMs: clampInt(src.settleWindowMs, 300, 30_000, DEFAULT_POLICY_CONFIG.settleWindowMs),
      elementCooldownMs: clampInt(
        src.elementCooldownMs,
        500,
        60_000,
        DEFAULT_POLICY_CONFIG.elementCooldownMs,
      ),
      maxConsecutiveContinues: clampInt(
        src.maxConsecutiveContinues,
        1,
        200,
        DEFAULT_POLICY_CONFIG.maxConsecutiveContinues,
      ),
      customAllowLabels: parseCustomAllowLabels(src.customAllowLabels),
    };
  }

  function normalizeTabOverride(enabledOrNull, globalEnabled = true) {
    const normalized = typeof enabledOrNull === 'boolean' ? enabledOrNull : null;
    if (normalized === true && globalEnabled === true) {
      return null;
    }
    return normalized;
  }

  let fallbackSeq = 0;
  function generateId() {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
      return globalThis.crypto.randomUUID();
    }
    fallbackSeq = (fallbackSeq + 1) & 0xfffff;
    return `gwap-${Date.now().toString(36)}-${fallbackSeq.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function computeEffectiveEnabled(globalEnabled, tabEnabledOverride) {
    if (globalEnabled === false) return false;
    return tabEnabledOverride !== false;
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
      hasLiveSessionActivity: false,
      consecutiveContinues: 0,
      approvedCount: 0,
      lastActionLabel: '',
      lastResponseFingerprint: '',
      recentResponseFingerprints: [],
      lastResponseLength: 0,
      breakerState: BREAKER_STATES.CLOSED,
      breakerReason: '',
    };
  }

  return Object.freeze({ STORAGE_KEY_POLICY, SESSION_KEY_TABS, PORT_NAME_KEEPALIVE, PORT_ROTATE_INTERVAL_MS, SW_HEARTBEAT_ALARM_NAME, SW_HEARTBEAT_PERIOD_MINUTES, ACTION_TIERS, BREAKER_STATES, MSG_TYPES, DEFAULT_POLICY_CONFIG, normalizePolicyConfig, normalizeTabOverride, computeEffectiveEnabled, createTabSessionState });
})();

// --- src/shared/chrome-bridge.mjs ---
const __gwap_m1_chrome_bridge = (() => {
  const { STORAGE_KEY_POLICY, normalizePolicyConfig } = __gwap_m0_contracts;

  async function safeAsync(fn) {
    try {
      return await fn();
    } catch {
      return undefined;
    }
  }

  function safePortPost(port, payload) {
    if (!port || typeof port.postMessage !== 'function') return false;
    try {
      port.postMessage(payload);
      return true;
    } catch {
      return false;
    }
  }

  async function invokeChromeMethod(target, method, ...args) {
    if (!target || typeof method !== 'function') return undefined;
    try {
      if (method.length > args.length) {
        return await new Promise((resolve) => {
          method.call(target, ...args, (val) => {
            void globalThis.chrome?.runtime?.lastError;
            resolve(val);
          });
        });
      }
      return await method.call(target, ...args);
    } catch {
      return undefined;
    }
  }

  async function readPolicyStorage(chromeApi) {
    const local = chromeApi?.storage?.local;
    if (!local || typeof local.get !== 'function') {
      return normalizePolicyConfig();
    }
    try {
      let items;
      if (local.get.length >= 2) {
        items = await new Promise((resolve) => {
          local.get([STORAGE_KEY_POLICY], (val) => {
            void chromeApi?.runtime?.lastError;
            resolve(val ?? {});
          });
        });
      } else {
        items = await local.get([STORAGE_KEY_POLICY]);
      }
      if (items && typeof items === 'object' && STORAGE_KEY_POLICY in items) {
        return normalizePolicyConfig(items[STORAGE_KEY_POLICY]);
      }
      return normalizePolicyConfig();
    } catch {
      return normalizePolicyConfig();
    }
  }

  async function writePolicyStorage(chromeApi, policy) {
    const local = chromeApi?.storage?.local;
    if (!local || typeof local.set !== 'function') return false;
    const normalized = normalizePolicyConfig(policy);
    try {
      await local.set({ [STORAGE_KEY_POLICY]: normalized });
      return true;
    } catch {
      return false;
    }
  }

  async function sendRuntimeRpc(chromeApi, msg) {
    const runtime = chromeApi?.runtime;
    const fn = runtime?.sendMessage;
    if (typeof fn !== 'function') return null;
    try {
      if (fn.length >= 2) {
        const res = await new Promise((resolve) => {
          fn.call(runtime, msg, (val) => {
            void chromeApi?.runtime?.lastError;
            resolve(val ?? null);
          });
        });
        return res;
      }
      const res = await fn.call(runtime, msg);
      return res ?? null;
    } catch {
      return null;
    }
  }

  return Object.freeze({ safeAsync, safePortPost, invokeChromeMethod, readPolicyStorage, writePolicyStorage, sendRuntimeRpc });
})();

// --- src/background/tab-registry.mjs ---
const __gwap_m2_tab_registry = (() => {
  const { BREAKER_STATES } = __gwap_m0_contracts;

  const MIN_TICK_DELAY_MS = 20;
  const MAX_TICK_DELAY_MS = 60_000;

  function clampDelayMs(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return MIN_TICK_DELAY_MS;
    return Math.min(MAX_TICK_DELAY_MS, Math.max(MIN_TICK_DELAY_MS, Math.round(num)));
  }

  function createEmptyEntry(tabId, now, meta = {}) {
    return {
      tabId,
      sessionId: typeof meta.sessionId === 'string' ? meta.sessionId : '',
      port: null,
      url: typeof meta.url === 'string' ? meta.url : '',
      title: typeof meta.title === 'string' ? meta.title : '',
      routePath: typeof meta.routePath === 'string' && meta.routePath ? meta.routePath : '/app',
      approvedCount:
        typeof meta.approvedCount === 'number' && Number.isFinite(meta.approvedCount)
          ? Math.max(0, Math.floor(meta.approvedCount))
          : 0,
      breakerState:
        typeof meta.breakerState === 'string' && meta.breakerState.length > 0
          ? meta.breakerState
          : BREAKER_STATES.CLOSED,
      breakerReason: typeof meta.breakerReason === 'string' ? meta.breakerReason : '',
      tabEnabledOverride:
        meta.tabEnabledOverride === null || typeof meta.tabEnabledOverride === 'boolean'
          ? meta.tabEnabledOverride
          : null,
      isStreamingActive: meta.isStreamingActive === true,
      isHidden: typeof meta.isHidden === 'boolean' ? meta.isHidden : null,
      lastDomMutationAt: typeof meta.lastDomMutationAt === 'number' ? meta.lastDomMutationAt : now,
      lastActivityAt: typeof meta.lastActivityAt === 'number' ? meta.lastActivityAt : now,
      connectedAt: typeof meta.connectedAt === 'number' ? meta.connectedAt : now,
      lastSeenAt: typeof meta.lastSeenAt === 'number' ? meta.lastSeenAt : now,
      pendingSyncOverride: false,
      pendingSyncReset: false,
      timers: new Map(),
    };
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

    findTabIdBySessionId(sessionId) {
      if (!sessionId || typeof sessionId !== 'string') return null;
      for (const entry of this.tabs.values()) {
        if (entry.sessionId === sessionId) return entry.tabId;
      }
      return null;
    }

    hydrateFromSession(snapshots = []) {
      if (!Array.isArray(snapshots)) return 0;
      let restored = 0;
      const now = this.nowFn();

      for (let i = 0; i < snapshots.length; i++) {
        const snap = snapshots[i];
        if (!snap || typeof snap.tabId !== 'number' || !Number.isFinite(snap.tabId)) continue;
        const existing = this.tabs.get(snap.tabId);
        if (existing) {
          if (!existing.url && typeof snap.url === 'string') existing.url = snap.url;
          if (!existing.title && typeof snap.title === 'string') existing.title = snap.title;
          if (!existing.sessionId && typeof snap.sessionId === 'string') {
            existing.sessionId = snap.sessionId;
          }
          if (
            typeof snap.approvedCount === 'number' &&
            Number.isFinite(snap.approvedCount) &&
            existing.approvedCount === 0
          ) {
            existing.approvedCount = Math.max(0, Math.floor(snap.approvedCount));
          }
          if (
            !existing.pendingSyncReset &&
            existing.breakerState === BREAKER_STATES.CLOSED &&
            typeof snap.breakerState === 'string' &&
            snap.breakerState !== BREAKER_STATES.CLOSED
          ) {
            existing.breakerState = snap.breakerState;
            existing.breakerReason = typeof snap.breakerReason === 'string' ? snap.breakerReason : '';
          }
          if (
            !existing.pendingSyncOverride &&
            existing.tabEnabledOverride === null &&
            typeof snap.tabEnabledOverride === 'boolean'
          ) {
            existing.tabEnabledOverride = snap.tabEnabledOverride;
            existing.pendingSyncOverride = true;
          }
          continue;
        }

        this.tabs.set(snap.tabId, createEmptyEntry(snap.tabId, now, snap));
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
        existing.lastActivityAt = now;
        return existing;
      }

      const entry = createEmptyEntry(tabId, now, meta);
      entry.port = port;
      this.tabs.set(tabId, entry);
      return entry;
    }

    detachPort(tabId, disconnectedPort) {
      const entry = this.tabs.get(tabId);
      if (!entry || entry.port !== disconnectedPort) return false;

      this.clearTabTimers(tabId);
      entry.port = null;
      entry.lastSeenAt = this.nowFn();
      return true;
    }

    updateTelemetry(tabId, rawPatch = {}) {
      const entry = this.tabs.get(tabId);
      if (!entry) return null;
      const now = this.nowFn();
      const patch =
        rawPatch && typeof rawPatch.payload === 'object' && rawPatch.payload !== null
          ? { ...rawPatch, ...rawPatch.payload }
          : rawPatch || {};

      if (typeof patch.sessionId === 'string' && patch.sessionId.length > 0) {
        entry.sessionId = patch.sessionId;
      }
      if (typeof patch.url === 'string' && patch.url.length > 0) entry.url = patch.url;
      if (typeof patch.title === 'string' && patch.title.length > 0) entry.title = patch.title;
      if (typeof patch.routePath === 'string' && patch.routePath.length > 0) {
        entry.routePath = patch.routePath;
      }
      if (typeof patch.isHidden === 'boolean') {
        entry.isHidden = patch.isHidden;
      }
      if (typeof patch.approvedCount === 'number' && Number.isFinite(patch.approvedCount)) {
        const nextCount = Math.max(0, Math.floor(patch.approvedCount));
        if (nextCount !== entry.approvedCount) {
          entry.lastActivityAt = now;
        }
        entry.approvedCount = nextCount;
      }
      if (!entry.pendingSyncReset) {
        if (typeof patch.breakerState === 'string' && patch.breakerState.length > 0) {
          entry.breakerState = patch.breakerState;
        }
        if (typeof patch.breakerReason === 'string') {
          entry.breakerReason = patch.breakerReason;
        }
      }
      if (
        !entry.pendingSyncOverride &&
        (patch.tabEnabledOverride === null || typeof patch.tabEnabledOverride === 'boolean')
      ) {
        entry.tabEnabledOverride = patch.tabEnabledOverride;
      }
      if (typeof patch.isStreamingActive === 'boolean') {
        entry.isStreamingActive = patch.isStreamingActive;
        if (patch.isStreamingActive) entry.lastActivityAt = now;
      }
      if (typeof patch.lastDomMutationAt === 'number' && Number.isFinite(patch.lastDomMutationAt)) {
        if (patch.lastDomMutationAt > entry.lastDomMutationAt) {
          entry.lastActivityAt = now;
        }
        entry.lastDomMutationAt = patch.lastDomMutationAt;
      }
      entry.lastSeenAt = now;
      return entry;
    }

    resetBreaker(tabId) {
      const entry = this.tabs.get(tabId);
      if (!entry) return null;
      const now = this.nowFn();
      entry.breakerState = BREAKER_STATES.CLOSED;
      entry.breakerReason = '';
      entry.lastSeenAt = now;
      entry.lastActivityAt = now;
      return entry;
    }

    setTabOverride(tabId, enabled) {
      const entry = this.tabs.get(tabId);
      if (!entry) return null;
      const now = this.nowFn();
      entry.tabEnabledOverride = typeof enabled === 'boolean' ? enabled : null;
      entry.lastSeenAt = now;
      entry.lastActivityAt = now;
      return entry;
    }

    scheduleTick(tabId, delayMs, reason, onFire) {
      const entry = this.tabs.get(tabId);
      if (!entry || typeof onFire !== 'function') return false;

      entry.lastActivityAt = this.nowFn();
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
          sessionId: entry.sessionId,
          url: entry.url,
          title: entry.title,
          routePath: entry.routePath,
          approvedCount: entry.approvedCount,
          breakerState: entry.breakerState,
          breakerReason: entry.breakerReason,
          tabEnabledOverride: entry.tabEnabledOverride,
          isStreamingActive: entry.isStreamingActive,
          isHidden: entry.isHidden,
          lastDomMutationAt: entry.lastDomMutationAt,
          lastActivityAt: entry.lastActivityAt,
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

  return Object.freeze({ TabRegistry });
})();

// --- src/background/service-worker.mjs ---
const __gwap_m3_service_worker = (() => {
  const { STORAGE_KEY_POLICY, SESSION_KEY_TABS, PORT_NAME_KEEPALIVE, PORT_ROTATE_INTERVAL_MS, SW_HEARTBEAT_ALARM_NAME, SW_HEARTBEAT_PERIOD_MINUTES, BREAKER_STATES, MSG_TYPES, computeEffectiveEnabled, normalizePolicyConfig, normalizeTabOverride } = __gwap_m0_contracts;
  const { safeAsync, safePortPost } = __gwap_m1_chrome_bridge;
  const { TabRegistry } = __gwap_m2_tab_registry;

  const SW_ACTIVE_POLL_INTERVAL_MS = 1500;
  const SW_WARM_IDLE_POLL_INTERVAL_MS = 10_000;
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

  function initBackgroundServiceWorker({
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

  return Object.freeze({ SW_ACTIVE_POLL_INTERVAL_MS, SW_WARM_IDLE_POLL_INTERVAL_MS, initBackgroundServiceWorker });
})();

const { SW_ACTIVE_POLL_INTERVAL_MS, SW_WARM_IDLE_POLL_INTERVAL_MS, initBackgroundServiceWorker } = __gwap_m3_service_worker;
export { SW_ACTIVE_POLL_INTERVAL_MS, SW_WARM_IDLE_POLL_INTERVAL_MS, initBackgroundServiceWorker };
