import {
  BREAKER_STATES,
  MSG_TYPES,
  STORAGE_KEY_POLICY,
  normalizePolicyConfig,
} from '../shared/contracts.mjs';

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

function sendRuntimeMessage(chromeApi, msg) {
  return new Promise((resolve) => {
    if (!chromeApi?.runtime || typeof chromeApi.runtime.sendMessage !== 'function') {
      resolve(null);
      return;
    }
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      resolve(res ?? null);
    };
    try {
      const maybePromise = chromeApi.runtime.sendMessage(msg, finish);
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(finish).catch(() => finish(null));
      }
    } catch {
      finish(null);
    }
  });
}

function readPolicyFromStorage(chromeApi) {
  return new Promise((resolve) => {
    if (!chromeApi?.storage?.local || typeof chromeApi.storage.local.get !== 'function') {
      resolve(normalizePolicyConfig());
      return;
    }
    let settled = false;
    const finish = (items) => {
      if (settled) return;
      settled = true;
      resolve(normalizePolicyConfig(items?.[STORAGE_KEY_POLICY]));
    };
    try {
      const maybePromise = chromeApi.storage.local.get([STORAGE_KEY_POLICY], finish);
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(finish).catch(() => finish({}));
      }
    } catch {
      finish({});
    }
  });
}

function writePolicyToStorage(chromeApi, policy) {
  if (!chromeApi?.storage?.local || typeof chromeApi.storage.local.set !== 'function') {
    return;
  }
  try {
    const maybePromise = chromeApi.storage.local.set({ [STORAGE_KEY_POLICY]: policy });
    if (maybePromise && typeof maybePromise.catch === 'function') {
      maybePromise.catch(() => {});
    }
  } catch {
    // Ignore storage write failures
  }
}

export function initPopup(env = globalThis) {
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
    writePolicyToStorage(chromeApi, policy);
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
    refreshTabs();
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
