// --- src/shared/contracts.mjs ---
const __gwap_m0_contracts = (() => {
  const STORAGE_KEY_POLICY = 'gwap_policy_config_v1';
  const SESSION_KEY_TABS = 'gwap_session_tabs_v1';
  const PORT_NAME_KEEPALIVE = 'gwap_keepalive_port_v1';
  const PORT_ROTATE_INTERVAL_MS = 240_000;
  const SW_HEARTBEAT_ALARM_NAME = 'gwap_sw_heartbeat_v1';
  // Official Chrome 120+ alarms minimum period floor is 0.5 minutes (30s)
  const SW_HEARTBEAT_PERIOD_MINUTES = 0.5;
  const SHADOW_ATTACHED_EVENT = '__gwap_shadow_attached__';
  const CLICKED_AT_ATTR = 'data-gwap-clicked-at';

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
    SYNC_APPROVED_COUNT: 'SYNC_APPROVED_COUNT',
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
  function generateRuntimeId(prefix = 'gwap') {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
      return `${prefix}-${globalThis.crypto.randomUUID()}`;
    }
    fallbackSeq = (fallbackSeq + 1) & 0xfffff;
    return `${prefix}-${Date.now().toString(36)}-${fallbackSeq.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function computeEffectiveEnabled(globalEnabled, tabEnabledOverride) {
    if (globalEnabled === false) return false;
    return tabEnabledOverride !== false;
  }

  function createTabSessionState(pathname = '/app', nowMs = Date.now(), initial = {}) {
    const rawOverride = initial?.tabEnabledOverride;
    const tabEnabledOverride = typeof rawOverride === 'boolean' ? rawOverride : null;
    const rawApproved = initial?.approvedCount;
    const approvedCount =
      typeof rawApproved === 'number' &&
      Number.isInteger(rawApproved) &&
      rawApproved >= 0 &&
      rawApproved <= 1_000_000
        ? rawApproved
        : 0;

    return {
      sessionId: generateRuntimeId('gwap'),
      routePath: String(pathname || '/app'),
      tabEnabledOverride,
      initialHistoricalNodes: new WeakSet(),
      clickedCooldownMap: new WeakMap(),
      settlingFirstSeenMap: new WeakMap(),
      observedShadowRoots: new WeakSet(),
      lastDomMutationAt: nowMs,
      isStreamingActive: false,
      hasLiveSessionActivity: false,
      consecutiveContinues: 0,
      approvedCount,
      subframeApprovedCount: 0,
      lastActionLabel: '',
      lastResponseFingerprint: '',
      recentResponseFingerprints: [],
      lastResponseLength: 0,
      breakerState: BREAKER_STATES.CLOSED,
      breakerReason: '',
      subframeBreakerState: BREAKER_STATES.CLOSED,
      subframeBreakerReason: '',
    };
  }

  return Object.freeze({ STORAGE_KEY_POLICY, SESSION_KEY_TABS, PORT_NAME_KEEPALIVE, PORT_ROTATE_INTERVAL_MS, SW_HEARTBEAT_ALARM_NAME, SW_HEARTBEAT_PERIOD_MINUTES, SHADOW_ATTACHED_EVENT, CLICKED_AT_ATTR, ACTION_TIERS, BREAKER_STATES, MSG_TYPES, DEFAULT_POLICY_CONFIG, normalizePolicyConfig, normalizeTabOverride, generateRuntimeId, computeEffectiveEnabled, createTabSessionState });
})();

// --- src/shared/chrome-bridge.mjs ---
const __gwap_m1_chrome_bridge = (() => {
  const { STORAGE_KEY_POLICY, normalizePolicyConfig } = __gwap_m0_contracts;

  function createTimerDriver(timerApi = globalThis) {
    const useNativeGlobal = !timerApi || timerApi === globalThis;
    const now =
      typeof timerApi?.now === 'function' ? () => timerApi.now() : () => Date.now();
    const setTimer = useNativeGlobal
      ? (fn, ms) => setTimeout(fn, ms)
      : typeof timerApi.setTimeout === 'function'
        ? (fn, ms) => timerApi.setTimeout(fn, ms)
        : (fn, ms) => setTimeout(fn, ms);
    const clearTimer = useNativeGlobal
      ? (id) => {
          if (id !== null && id !== undefined) clearTimeout(id);
        }
      : (id) => {
          if (id === null || id === undefined) return;
          if (typeof timerApi.clearTimeout === 'function') timerApi.clearTimeout(id);
          else clearTimeout(id);
        };
    const setPoll = useNativeGlobal
      ? (fn, ms) => setInterval(fn, ms)
      : typeof timerApi.setInterval === 'function'
        ? (fn, ms) => timerApi.setInterval(fn, ms)
        : null;
    const clearPoll = useNativeGlobal
      ? (id) => {
          if (id !== null && id !== undefined) clearInterval(id);
        }
      : (id) => {
          if (id === null || id === undefined) return;
          timerApi.clearInterval?.(id);
        };

    return { now, setTimer, clearTimer, setPoll, clearPoll };
  }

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

  async function readStorageKey(storageArea, chromeApi, key) {
    if (!storageArea || typeof storageArea.get !== 'function') return undefined;
    try {
      let items;
      if (storageArea.get.length >= 2) {
        items = await new Promise((resolve) => {
          storageArea.get([key], (val) => {
            void chromeApi?.runtime?.lastError;
            resolve(val ?? {});
          });
        });
      } else {
        items = await storageArea.get(key);
      }
      if (items && typeof items === 'object' && key in items) {
        return items[key];
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  async function readPolicyStorage(chromeApi) {
    const raw = await readStorageKey(chromeApi?.storage?.local, chromeApi, STORAGE_KEY_POLICY);
    return normalizePolicyConfig(raw);
  }

  async function writePolicyStorage(chromeApi, policy) {
    const local = chromeApi?.storage?.local;
    if (!local || typeof local.set !== 'function') return false;
    const normalized = normalizePolicyConfig(policy);
    try {
      await invokeChromeMethod(local, local.set, { [STORAGE_KEY_POLICY]: normalized });
      return true;
    } catch {
      return false;
    }
  }

  async function queryGeminiTabs(chromeApi, urlPattern = 'https://gemini.google.com/*') {
    const tabsApi = chromeApi?.tabs;
    if (!tabsApi || typeof tabsApi.query !== 'function') return null;
    const result = await invokeChromeMethod(tabsApi, tabsApi.query, { url: urlPattern });
    return Array.isArray(result) ? result : null;
  }

  async function sendTabRpc(chromeApi, tabId, payload) {
    const tabsApi = chromeApi?.tabs;
    const fn = tabsApi?.sendMessage;
    if (typeof fn !== 'function') return { ok: false, response: null };
    try {
      if (fn.length >= 3) {
        return await new Promise((resolve) => {
          fn.call(tabsApi, tabId, payload, (val) => {
            const err = chromeApi?.runtime?.lastError;
            if (err) resolve({ ok: false, response: null });
            else resolve({ ok: true, response: val ?? null });
          });
        });
      }
      const response = await fn.call(tabsApi, tabId, payload);
      return { ok: true, response: response ?? null };
    } catch {
      return { ok: false, response: null };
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

  return Object.freeze({ createTimerDriver, safeAsync, safePortPost, invokeChromeMethod, readStorageKey, readPolicyStorage, writePolicyStorage, queryGeminiTabs, sendTabRpc, sendRuntimeRpc });
})();

// --- src/popup/popup.mjs ---
const __gwap_m2_popup = (() => {
  const { BREAKER_STATES, MSG_TYPES, SESSION_KEY_TABS, STORAGE_KEY_POLICY, computeEffectiveEnabled, normalizePolicyConfig } = __gwap_m0_contracts;
  const { createTimerDriver, invokeChromeMethod, readPolicyStorage, sendRuntimeRpc, writePolicyStorage } = __gwap_m1_chrome_bridge;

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

  function parseExplicitTabParam(win) {
    const search = win?.location?.search;
    if (typeof search !== 'string' || search.length === 0) return null;
    try {
      const raw = new URLSearchParams(search).get('tab');
      if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return null;
      const parsed = Number.parseInt(raw.trim(), 10);
      return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
    } catch {
      return null;
    }
  }

  async function resolveFocusedTabId(win, chromeApi) {
    const explicitId = parseExplicitTabParam(win);
    if (explicitId !== null) return explicitId;
    const tabsApi = chromeApi?.tabs;
    if (!tabsApi || typeof tabsApi.query !== 'function') return null;
    const activeTabs = await invokeChromeMethod(tabsApi, tabsApi.query, {
      active: true,
      currentWindow: true,
    });
    const firstId = Array.isArray(activeTabs) ? activeTabs[0]?.id : null;
    return typeof firstId === 'number' && Number.isFinite(firstId) ? firstId : null;
  }

  function initPopup(env = globalThis) {
    const doc = env.document || globalThis.document;
    const win = env.window || globalThis.window;
    const chromeApi = env.chrome || globalThis.chrome;
    const timerApi = env.timerApi || globalThis;
    if (!doc) return null;

    const { setTimer, clearTimer } = createTimerDriver(timerApi);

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
    let focusedTabId = parseExplicitTabParam(win);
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
      const nextOverride = effectiveEnabled ? false : null;

      await sendRuntimeRpc(chromeApi, {
        type: MSG_TYPES.SET_TAB_OVERRIDE,
        tabId: tab.tabId,
        enabled: nextOverride,
        ...(resumingFromGlobalOff ? { isolateOthers: true } : {}),
      });

      if (resumingFromGlobalOff) {
        policy = normalizePolicyConfig({ ...policy, globalEnabled: true });
        syncForm();
      }
      await refreshTabs();
    };

    const orderTabsForDisplay = (tabs) => {
      if (!Array.isArray(tabs) || focusedTabId === null) return tabs;
      const idx = tabs.findIndex((t) => t && t.tabId === focusedTabId);
      if (idx <= 0) return tabs;
      return [tabs[idx], ...tabs.slice(0, idx), ...tabs.slice(idx + 1)];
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

      const orderedTabs = orderTabsForDisplay(lastTabs);
      for (let i = 0; i < orderedTabs.length; i++) {
        const tab = orderedTabs[i];
        if (!tab || typeof tab.tabId !== 'number') continue;

        const isFocused = focusedTabId !== null && tab.tabId === focusedTabId;
        const tripped = Boolean(tab.breakerState && tab.breakerState !== BREAKER_STATES.CLOSED);
        const effectiveEnabled = isEffectiveEnabled(tab, policy.globalEnabled);
        const approvedCount = Number.isFinite(Number(tab.approvedCount))
          ? Number(tab.approvedCount)
          : 0;

        const row = doc.createElement('div');
        row.className = 'tab-row';
        row.setAttribute?.('role', 'listitem');
        row.setAttribute?.('data-tab-id', String(tab.tabId));
        if (isFocused) {
          row.setAttribute?.('data-focused-tab', 'true');
        }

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

        const subParts = [`已放行 ${approvedCount}`];
        if (isFocused) {
          subParts.push('当前标签页');
        }
        if (tripped && tab.breakerReason) {
          subParts.push(tab.breakerReason);
        } else if (tab.discarded === true || tab.frozen === true) {
          subParts.push('标签页休眠中');
        }

        const sub = doc.createElement('div');
        sub.className = 'tab-sub';
        sub.textContent = subParts.join(' · ');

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
      const res = await sendRuntimeRpc(chromeApi, {
        type: MSG_TYPES.QUERY_ALL_TABS,
        heal: 'disconnected',
      });
      const tabs = Array.isArray(res?.tabs) ? res.tabs : [];
      renderTabs(tabs);
      return tabs;
    };

    const onStorageChanged = (changes, areaName) => {
      if (!changes || typeof changes !== 'object') return;
      if (areaName === 'session' && SESSION_KEY_TABS in changes) {
        const nextTabs = changes[SESSION_KEY_TABS]?.newValue;
        if (Array.isArray(nextTabs)) {
          renderTabs(nextTabs);
        }
        return;
      }
      if ((!areaName || areaName === 'local') && STORAGE_KEY_POLICY in changes) {
        policy = normalizePolicyConfig(changes[STORAGE_KEY_POLICY]?.newValue);
        syncForm();
        renderTabs(lastTabs);
      }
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

    chromeApi?.storage?.onChanged?.addListener?.(onStorageChanged);

    const dispose = () => {
      if (customLabelsDebounceTimer !== null) {
        clearTimer(customLabelsDebounceTimer);
        customLabelsDebounceTimer = null;
      }
      chromeApi?.storage?.onChanged?.removeListener?.(onStorageChanged);
    };

    win?.addEventListener?.('pagehide', dispose);

    const ready = (async () => {
      const [storedPolicy, resolvedFocusId] = await Promise.all([
        readPolicyStorage(chromeApi),
        resolveFocusedTabId(win, chromeApi),
      ]);
      policy = storedPolicy;
      if (resolvedFocusId !== null) {
        focusedTabId = resolvedFocusId;
      }
      syncForm();
      await refreshTabs();
    })();

    return {
      ready,
      refreshTabs,
      renderTabs,
      dispose,
      getPolicy: () => ({ ...policy }),
      getTabs: () => lastTabs.slice(),
      getFocusedTabId: () => focusedTabId,
    };
  }

  if (globalThis.document && globalThis.chrome?.runtime?.id) {
    initPopup(globalThis);
  }

  return Object.freeze({ initPopup });
})();

const { initPopup } = __gwap_m2_popup;
export { initPopup };
