import {
  BREAKER_STATES,
  MSG_TYPES,
  SESSION_KEY_TABS,
  STORAGE_KEY_POLICY,
  computeEffectiveEnabled,
  normalizePolicyConfig,
} from '../shared/contracts.mjs';
import {
  createTimerDriver,
  invokeChromeMethod,
  readPolicyStorage,
  sendRuntimeRpc,
  writePolicyStorage,
} from '../shared/chrome-bridge.mjs';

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

export function initPopup(env = globalThis) {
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
