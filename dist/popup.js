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

// --- src/popup/popup.mjs ---
function clearChildren(el) {
  if (!el) return;
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

function isEffectiveEnabled(tab, globalEnabled) {
  if (tab.tabEnabledOverride === true) return true;
  if (tab.tabEnabledOverride === false) return false;
  return globalEnabled !== false;
}

async function sendRuntimeMessage(chromeApi, msg) {
  const fn = chromeApi?.runtime?.sendMessage;
  if (typeof fn !== 'function') return null;

  try {
    if (fn.length >= 2) {
      const res = await new Promise((resolve) => {
        fn.call(chromeApi.runtime, msg, (val) => resolve(val ?? null));
      });
      return res;
    }
    const res = await fn.call(chromeApi.runtime, msg);
    return res ?? null;
  } catch {
    return null;
  }
}

async function readPolicyFromStorage(chromeApi) {
  const fn = chromeApi?.storage?.local?.get;
  if (typeof fn !== 'function') return normalizePolicyConfig();

  try {
    let items;
    if (fn.length >= 2) {
      items = await new Promise((resolve) => {
        fn.call(chromeApi.storage.local, [STORAGE_KEY_POLICY], (val) => resolve(val ?? {}));
      });
    } else {
      items = await fn.call(chromeApi.storage.local, [STORAGE_KEY_POLICY]);
    }
    return normalizePolicyConfig(items?.[STORAGE_KEY_POLICY]);
  } catch {
    return normalizePolicyConfig();
  }
}

async function writePolicyToStorage(chromeApi, policy) {
  const fn = chromeApi?.storage?.local?.set;
  if (typeof fn !== 'function') return;

  try {
    await fn.call(chromeApi.storage.local, { [STORAGE_KEY_POLICY]: policy });
  } catch {
    // Ignore storage write failures
  }
}

function initPopup(env = globalThis) {
  const doc = env.document || globalThis.document;
  const chromeApi = env.chrome || globalThis.chrome;
  if (!doc) return null;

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
      const approvedCount = Number.isFinite(Number(tab.approvedCount)) ? Number(tab.approvedCount) : 0;

      const row = doc.createElement('div');
      row.className = 'tab-row';
      row.setAttribute?.('role', 'listitem');
      row.setAttribute?.('data-tab-id', String(tab.tabId));

      const meta = doc.createElement('div');
      meta.className = 'tab-meta';

      const title = doc.createElement('div');
      title.className = 'tab-title';

      const nameSpan = doc.createElement('span');
      nameSpan.textContent = `Tab #${tab.tabId}`;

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
      sub.textContent = tripped && tab.breakerReason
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
      toggleBtn.addEventListener?.('click', async () => {
        await sendRuntimeMessage(chromeApi, {
          type: MSG_TYPES.SET_TAB_OVERRIDE,
          tabId: tab.tabId,
          enabled: !effectiveEnabled,
        });
        await refreshTabs();
      });
      actions.appendChild(toggleBtn);

      if (tripped) {
        const resetBtn = doc.createElement('button');
        resetBtn.type = 'button';
        resetBtn.className = 'btn-sm btn-danger';
        resetBtn.setAttribute?.('data-action', 'reset-breaker');
        resetBtn.setAttribute?.('data-tab-id', String(tab.tabId));
        resetBtn.textContent = '重置熔断';
        resetBtn.addEventListener?.('click', async () => {
          await sendRuntimeMessage(chromeApi, {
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
    const res = await sendRuntimeMessage(chromeApi, { type: MSG_TYPES.QUERY_ALL_TABS });
    const tabs = Array.isArray(res?.tabs) ? res.tabs : [];
    renderTabs(tabs);
    return tabs;
  };

  const commitPolicyPatch = (patch) => {
    policy = normalizePolicyConfig({ ...policy, ...patch });
    void writePolicyToStorage(chromeApi, policy);
    renderTabs(lastTabs);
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
  customAllowLabelsEl?.addEventListener?.('change', () => {
    commitPolicyPatch({ customAllowLabels: customAllowLabelsEl.value });
  });
  refreshTabsBtn?.addEventListener?.('click', () => {
    void refreshTabs();
  });

  const ready = (async () => {
    policy = await readPolicyFromStorage(chromeApi);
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
