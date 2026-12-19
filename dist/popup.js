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

// --- src/popup/popup.mjs ---
const __gwap_m2_popup = (() => {
  const { BREAKER_STATES, MSG_TYPES, computeEffectiveEnabled, normalizePolicyConfig } = __gwap_m0_contracts;
  const { readPolicyStorage, sendRuntimeRpc, writePolicyStorage } = __gwap_m1_chrome_bridge;

  const CUSTOM_LABELS_DEBOUNCE_MS = 250;

  function clearChildren(el) {
    if (!el) return;
    while (el.firstChild) {
      el.removeChild(el.firstChild);
    }
  }

  function isEffectiveEnabled(tab, globalEnabled) {
    return computeEffectiveEnabled(globalEnabled, tab?.tabEnabledOverride ?? null);
  }

  function formatTabDisplayName(tab) {
    const rawTitle = typeof tab?.title === 'string' ? tab.title.trim() : '';
    if (rawTitle) {
      const truncated = rawTitle.length > 28 ? `${rawTitle.slice(0, 27)}…` : rawTitle;
      return `${truncated} (#${tab.tabId})`;
    }
    return `Tab #${tab.tabId}`;
  }

  function initPopup(env = globalThis) {
    const doc = env.document || globalThis.document;
    const chromeApi = env.chrome || globalThis.chrome;
    const timerApi = env.timerApi || globalThis;
    if (!doc) return null;

    const setTimer =
      typeof timerApi?.setTimeout === 'function'
        ? timerApi.setTimeout.bind(timerApi)
        : setTimeout;
    const clearTimer =
      typeof timerApi?.clearTimeout === 'function'
        ? timerApi.clearTimeout.bind(timerApi)
        : clearTimeout;

    const globalEnabledEl = doc.getElementById('globalEnabled');
    const approvalTierEl = doc.getElementById('approvalTier');
    const autoAdvanceTaskEl = doc.getElementById('autoAdvanceTask');
    const autoClickContinueEl = doc.getElementById('autoClickContinue');
    const showInPageHudEl = doc.getElementById('showInPageHud');
    const customAllowLabelsEl = doc.getElementById('customAllowLabels');
    const refreshTabsBtn = doc.getElementById('refreshTabsBtn');
    const tabsListEl = doc.getElementById('tabsList');

    let policy = normalizePolicyConfig();
    let lastTabs = [];
    let customLabelsDebounceTimer = null;

    const syncForm = () => {
      if (globalEnabledEl) globalEnabledEl.checked = Boolean(policy.globalEnabled);
      if (approvalTierEl) approvalTierEl.value = policy.approvalTier;
      if (autoAdvanceTaskEl) autoAdvanceTaskEl.checked = Boolean(policy.autoAdvanceTask);
      if (autoClickContinueEl) autoClickContinueEl.checked = Boolean(policy.autoClickContinue);
      if (showInPageHudEl) showInPageHudEl.checked = Boolean(policy.showInPageHud);
      if (customAllowLabelsEl) {
        customAllowLabelsEl.value = Array.isArray(policy.customAllowLabels)
          ? policy.customAllowLabels.join('\n')
          : '';
      }
    };

    const commitPolicyPatch = (patch) => {
      policy = normalizePolicyConfig({ ...policy, ...patch });
      void writePolicyStorage(chromeApi, policy);
      renderTabs(lastTabs);
    };

    const handleToggleSingleTab = async (tab, effectiveEnabled) => {
      const resumingFromGlobalOff = !policy.globalEnabled && !effectiveEnabled;
      if (resumingFromGlobalOff) {
        // Isolate resume: pause all sibling tabs before flipping globalEnabled ON so only THIS tab resumes!
        for (let k = 0; k < lastTabs.length; k++) {
          const sibling = lastTabs[k];
          if (sibling && typeof sibling.tabId === 'number' && sibling.tabId !== tab.tabId) {
            await sendRuntimeRpc(chromeApi, {
              type: MSG_TYPES.SET_TAB_OVERRIDE,
              tabId: sibling.tabId,
              enabled: false,
            });
          }
        }
        commitPolicyPatch({ globalEnabled: true });
        syncForm();
      }

      const nextOverride = effectiveEnabled ? false : null;
      await sendRuntimeRpc(chromeApi, {
        type: MSG_TYPES.SET_TAB_OVERRIDE,
        tabId: tab.tabId,
        enabled: nextOverride,
        ...(resumingFromGlobalOff ? { isolateOthers: true } : {}),
      });
      await refreshTabs();
    };

    const renderTabs = (tabs = []) => {
      lastTabs = Array.isArray(tabs) ? tabs : [];
      if (!tabsListEl) return;
      clearChildren(tabsListEl);

      if (lastTabs.length === 0) {
        const empty = doc.createElement('div');
        empty.className = 'tabs-empty';
        empty.textContent = '暂无活跃 Gemini 标签页 / No active Gemini tabs';
        tabsListEl.appendChild(empty);
        return;
      }

      for (let i = 0; i < lastTabs.length; i++) {
        const tab = lastTabs[i];
        if (!tab || typeof tab.tabId !== 'number') continue;

        const tripped = Boolean(tab.breakerState && tab.breakerState !== BREAKER_STATES.CLOSED);
        const effectiveEnabled = isEffectiveEnabled(tab, policy.globalEnabled);
        const approvedCount = Number.isFinite(Number(tab.approvedCount))
          ? Number(tab.approvedCount)
          : 0;

        const row = doc.createElement('div');
        row.className = 'tab-row';
        row.setAttribute?.('role', 'listitem');
        row.setAttribute?.('data-tab-id', String(tab.tabId));

        const meta = doc.createElement('div');
        meta.className = 'tab-meta';

        const title = doc.createElement('div');
        title.className = 'tab-title';

        const nameSpan = doc.createElement('span');
        nameSpan.textContent = formatTabDisplayName(tab);
        if (typeof tab.title === 'string' && tab.title.length > 0) {
          nameSpan.setAttribute?.('title', tab.title);
        }

        const badge = doc.createElement('span');
        if (tripped) {
          badge.className = 'badge badge-tripped';
          badge.textContent = '已熔断';
        } else if (effectiveEnabled) {
          badge.className = 'badge badge-running';
          badge.textContent = '运行中';
        } else {
          badge.className = 'badge badge-paused';
          badge.textContent = '已暂停';
        }

        title.appendChild(nameSpan);
        title.appendChild(badge);

        const sub = doc.createElement('div');
        sub.className = 'tab-sub';
        sub.textContent =
          tripped && tab.breakerReason
            ? `已放行 ${approvedCount} · ${tab.breakerReason}`
            : `已放行 ${approvedCount}`;

        meta.appendChild(title);
        meta.appendChild(sub);

        const actions = doc.createElement('div');
        actions.className = 'tab-actions';

        const toggleBtn = doc.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'btn-sm';
        toggleBtn.setAttribute?.('data-action', 'toggle-tab');
        toggleBtn.setAttribute?.('data-tab-id', String(tab.tabId));
        toggleBtn.textContent = effectiveEnabled ? '暂停' : '恢复';
        toggleBtn.addEventListener?.('click', () => handleToggleSingleTab(tab, effectiveEnabled));
        actions.appendChild(toggleBtn);

        if (tripped) {
          const resetBtn = doc.createElement('button');
          resetBtn.type = 'button';
          resetBtn.className = 'btn-sm btn-danger';
          resetBtn.setAttribute?.('data-action', 'reset-breaker');
          resetBtn.setAttribute?.('data-tab-id', String(tab.tabId));
          resetBtn.textContent = '重置熔断';
          resetBtn.addEventListener?.('click', async () => {
            await sendRuntimeRpc(chromeApi, {
              type: MSG_TYPES.RESET_TAB_BREAKER,
              tabId: tab.tabId,
            });
            await refreshTabs();
          });
          actions.appendChild(resetBtn);
        }

        row.appendChild(meta);
        row.appendChild(actions);
        tabsListEl.appendChild(row);
      }
    };

    const refreshTabs = async () => {
      const res = await sendRuntimeRpc(chromeApi, { type: MSG_TYPES.QUERY_ALL_TABS });
      const tabs = Array.isArray(res?.tabs) ? res.tabs : [];
      renderTabs(tabs);
      return tabs;
    };

    globalEnabledEl?.addEventListener?.('change', () => {
      commitPolicyPatch({ globalEnabled: Boolean(globalEnabledEl.checked) });
    });
    approvalTierEl?.addEventListener?.('change', () => {
      commitPolicyPatch({ approvalTier: approvalTierEl.value });
    });
    autoAdvanceTaskEl?.addEventListener?.('change', () => {
      commitPolicyPatch({ autoAdvanceTask: Boolean(autoAdvanceTaskEl.checked) });
    });
    autoClickContinueEl?.addEventListener?.('change', () => {
      commitPolicyPatch({ autoClickContinue: Boolean(autoClickContinueEl.checked) });
    });
    showInPageHudEl?.addEventListener?.('change', () => {
      commitPolicyPatch({ showInPageHud: Boolean(showInPageHudEl.checked) });
    });
    customAllowLabelsEl?.addEventListener?.('input', () => {
      if (customLabelsDebounceTimer !== null) {
        clearTimer(customLabelsDebounceTimer);
      }
      customLabelsDebounceTimer = setTimer(() => {
        customLabelsDebounceTimer = null;
        commitPolicyPatch({ customAllowLabels: customAllowLabelsEl.value });
      }, CUSTOM_LABELS_DEBOUNCE_MS);
    });
    customAllowLabelsEl?.addEventListener?.('change', () => {
      if (customLabelsDebounceTimer !== null) {
        clearTimer(customLabelsDebounceTimer);
        customLabelsDebounceTimer = null;
      }
      commitPolicyPatch({ customAllowLabels: customAllowLabelsEl.value });
    });
    refreshTabsBtn?.addEventListener?.('click', () => {
      void refreshTabs();
    });

    const ready = (async () => {
      policy = await readPolicyStorage(chromeApi);
      syncForm();
      await refreshTabs();
    })();

    return {
      ready,
      refreshTabs,
      renderTabs,
      getPolicy: () => ({ ...policy }),
      getTabs: () => lastTabs.slice(),
    };
  }

  if (globalThis.document && globalThis.chrome?.runtime?.id) {
    initPopup(globalThis);
  }

  return Object.freeze({ initPopup });
})();

const { initPopup } = __gwap_m2_popup;
export { initPopup };
