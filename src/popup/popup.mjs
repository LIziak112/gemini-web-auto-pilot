import {
  BREAKER_STATES,
  MSG_TYPES,
  SESSION_KEY_TABS,
  STORAGE_KEY_POLICY,
  computeEffectiveEnabled,
  normalizePolicyConfig,
} from '../shared/contracts.mjs';
import {
  checkGeminiHostPermission,
  createTimerDriver,
  invokeChromeMethod,
  queryGeminiTabs,
  readPolicyStorage,
  readStorageKey,
  safeAsync,
  sendRuntimeRpc,
  sendTabRpc,
  writePolicyStorage,
} from '../shared/chrome-bridge.mjs';
import { isEligibleChatRoute } from '../shared/rules.mjs';

const CUSTOM_LABELS_DEBOUNCE_MS = 250;
const SW_QUERY_TIMEOUT_MS = 450;

function clearChildren(el) {
  if (!el) return;
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

function isEffectiveEnabled(tab, globalEnabled) {
  return computeEffectiveEnabled(globalEnabled, tab?.tabEnabledOverride ?? null);
}

function extractPathnameFromUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return '';
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname !== 'gemini.google.com') return '';
    return parsed.pathname || '/';
  } catch {
    return '';
  }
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

function mergeTelemetryIntoSnapshot(base, telemetry) {
  if (!telemetry || typeof telemetry !== 'object') return base;
  const nextCount =
    typeof telemetry.displayApprovedCount === 'number' && Number.isFinite(telemetry.displayApprovedCount)
      ? Math.max(0, Math.floor(telemetry.displayApprovedCount))
      : typeof telemetry.approvedCount === 'number' && Number.isFinite(telemetry.approvedCount)
        ? Math.max(0, Math.floor(telemetry.approvedCount))
        : base.approvedCount;

  return {
    ...base,
    sessionId: typeof telemetry.sessionId === 'string' && telemetry.sessionId ? telemetry.sessionId : base.sessionId,
    url:
      typeof telemetry.url === 'string' && telemetry.url.startsWith('https://gemini.google.com/')
        ? telemetry.url
        : base.url,
    title: typeof telemetry.title === 'string' && telemetry.title.trim() ? telemetry.title : base.title,
    routePath:
      typeof telemetry.routePath === 'string' && telemetry.routePath.startsWith('/')
        ? telemetry.routePath
        : base.routePath,
    approvedCount: nextCount,
    breakerState:
      typeof telemetry.breakerState === 'string' && telemetry.breakerState
        ? telemetry.breakerState
        : base.breakerState,
    breakerReason:
      typeof telemetry.breakerReason === 'string' ? telemetry.breakerReason : base.breakerReason,
    tabEnabledOverride:
      telemetry.tabEnabledOverride === null || typeof telemetry.tabEnabledOverride === 'boolean'
        ? telemetry.tabEnabledOverride
        : base.tabEnabledOverride,
    connected: true,
  };
}

export function initPopup(env = globalThis) {
  const doc = env.document || globalThis.document;
  const win = env.window || globalThis.window;
  const chromeApi = env.chrome || globalThis.chrome;
  const timerApi = env.timerApi || globalThis;
  if (!doc) return null;

  const { now, setTimer, clearTimer } = createTimerDriver(timerApi);

  const versionBadgeEl = doc.getElementById('popupVersionBadge');
  const globalEnabledEl = doc.getElementById('globalEnabled');
  const approvalTierEl = doc.getElementById('approvalTier');
  const autoAdvanceTaskEl = doc.getElementById('autoAdvanceTask');
  const autoClickContinueEl = doc.getElementById('autoClickContinue');
  const showInPageHudEl = doc.getElementById('showInPageHud');
  const customAllowLabelsEl = doc.getElementById('customAllowLabels');
  const refreshTabsBtn = doc.getElementById('refreshTabsBtn');
  const tabsListEl = doc.getElementById('tabsList');

  const manifestVersion = chromeApi?.runtime?.getManifest?.()?.version;
  if (versionBadgeEl && typeof manifestVersion === 'string' && manifestVersion.trim()) {
    versionBadgeEl.textContent = `v${manifestVersion.trim()}`;
  }

  let policy = normalizePolicyConfig();
  let lastTabs = [];
  let hostPermissionGranted = true;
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

    const swRes = await sendRuntimeRpc(
      chromeApi,
      {
        type: MSG_TYPES.SET_TAB_OVERRIDE,
        tabId: tab.tabId,
        enabled: nextOverride,
        ...(resumingFromGlobalOff ? { isolateOthers: true } : {}),
      },
      { timeoutMs: SW_QUERY_TIMEOUT_MS, timerApi },
    );

    if (!swRes?.ok) {
      if (resumingFromGlobalOff) {
        const pauseTasks = [];
        for (let i = 0; i < lastTabs.length; i++) {
          const sibling = lastTabs[i];
          if (sibling && typeof sibling.tabId === 'number' && sibling.tabId !== tab.tabId) {
            pauseTasks.push(
              sendTabRpc(chromeApi, sibling.tabId, {
                type: MSG_TYPES.SET_TAB_OVERRIDE,
                enabled: false,
              }),
            );
          }
        }
        if (pauseTasks.length > 0) {
          await Promise.all(pauseTasks);
        }
        policy = normalizePolicyConfig({ ...policy, globalEnabled: true });
        await writePolicyStorage(chromeApi, policy);
      }
      await sendTabRpc(chromeApi, tab.tabId, {
        type: MSG_TYPES.SET_TAB_OVERRIDE,
        enabled: nextOverride,
      });
    }

    if (resumingFromGlobalOff) {
      policy = normalizePolicyConfig({ ...policy, globalEnabled: true });
      syncForm();
    }
    await refreshTabs();
  };

  const handleResetBreaker = async (tabId) => {
    const swRes = await sendRuntimeRpc(
      chromeApi,
      {
        type: MSG_TYPES.RESET_TAB_BREAKER,
        tabId,
      },
      { timeoutMs: SW_QUERY_TIMEOUT_MS, timerApi },
    );
    if (!swRes?.ok) {
      await sendTabRpc(chromeApi, tabId, { type: MSG_TYPES.RESET_TAB_BREAKER });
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
      empty.textContent = hostPermissionGranted
        ? '暂无活跃 Gemini 标签页 / No active Gemini tabs'
        : '未授予 gemini.google.com 网站访问权限，请在 chrome://extensions 扩展详情中开启网站访问权限';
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
        resetBtn.addEventListener?.('click', () => handleResetBreaker(tab.tabId));
        actions.appendChild(resetBtn);
      }

      row.appendChild(meta);
      row.appendChild(actions);
      tabsListEl.appendChild(row);
    }
  };

  const probeLiveTabFromPopup = async (snapshot, { allowLazyInject = false } = {}) => {
    if (!snapshot || snapshot.discarded || snapshot.frozen || snapshot.loading) {
      return snapshot;
    }
    if (typeof chromeApi?.tabs?.sendMessage !== 'function') {
      return snapshot;
    }
    let pingRes = await sendTabRpc(
      chromeApi,
      snapshot.tabId,
      { type: MSG_TYPES.PING, ts: now() },
      { frameId: 0 },
    );
    if (!pingRes.ok && allowLazyInject && typeof chromeApi?.scripting?.executeScript === 'function') {
      await safeAsync(() =>
        chromeApi.scripting.executeScript({
          target: { tabId: snapshot.tabId, allFrames: true },
          files: ['dist/raf-keepalive-main.js'],
          world: 'MAIN',
        }),
      );
      await safeAsync(() =>
        chromeApi.scripting.executeScript({
          target: { tabId: snapshot.tabId, allFrames: true },
          files: ['dist/content.js'],
        }),
      );
      pingRes = await sendTabRpc(
        chromeApi,
        snapshot.tabId,
        { type: MSG_TYPES.PING, ts: now() },
        { frameId: 0 },
      );
    }
    if (pingRes.ok && pingRes.response?.telemetry) {
      return mergeTelemetryIntoSnapshot(snapshot, pingRes.response.telemetry);
    }
    return snapshot;
  };

  const discoverTabsResilient = async () => {
    const swRes = await sendRuntimeRpc(
      chromeApi,
      {
        type: MSG_TYPES.QUERY_ALL_TABS,
        heal: 'disconnected',
      },
      { timeoutMs: SW_QUERY_TIMEOUT_MS, timerApi },
    );

    const swOk = Boolean(swRes?.ok && Array.isArray(swRes.tabs));
    if (swOk && swRes.tabs.length > 0) {
      hostPermissionGranted = true;
      return swRes.tabs;
    }

    if (typeof chromeApi?.tabs?.query !== 'function') {
      hostPermissionGranted = await checkGeminiHostPermission(chromeApi);
      return [];
    }

    const [openBrowserTabs, storedSessionTabs] = await Promise.all([
      queryGeminiTabs(chromeApi),
      readStorageKey(chromeApi?.storage?.session, chromeApi, SESSION_KEY_TABS),
    ]);

    const byId = new Map();
    if (Array.isArray(storedSessionTabs)) {
      for (let i = 0; i < storedSessionTabs.length; i++) {
        const s = storedSessionTabs[i];
        if (s && typeof s.tabId === 'number' && Number.isFinite(s.tabId)) {
          byId.set(s.tabId, { ...s, connected: false });
        }
      }
    }

    const liveBrowserIds = new Set();
    if (Array.isArray(openBrowserTabs)) {
      for (let i = 0; i < openBrowserTabs.length; i++) {
        const bTab = openBrowserTabs[i];
        if (!bTab || typeof bTab.id !== 'number' || !Number.isFinite(bTab.id)) continue;
        const effectiveUrl =
          typeof bTab.url === 'string' && bTab.url.length > 0
            ? bTab.url
            : typeof bTab.pendingUrl === 'string'
              ? bTab.pendingUrl
              : '';
        if (!effectiveUrl.startsWith('https://gemini.google.com/')) continue;

        liveBrowserIds.add(bTab.id);
        const pathname = extractPathnameFromUrl(effectiveUrl) || '/app';
        if (!isEligibleChatRoute(pathname)) {
          byId.delete(bTab.id);
          continue;
        }

        const existing = byId.get(bTab.id);
        byId.set(bTab.id, {
          tabId: bTab.id,
          sessionId: existing?.sessionId || '',
          url: effectiveUrl || existing?.url || '',
          title:
            typeof bTab.title === 'string' && bTab.title.trim()
              ? bTab.title
              : existing?.title || '',
          routePath: existing?.routePath || pathname,
          discarded: bTab.discarded === true,
          frozen: bTab.frozen === true,
          loading: bTab.status === 'loading',
          approvedCount:
            typeof existing?.approvedCount === 'number' && Number.isFinite(existing.approvedCount)
              ? existing.approvedCount
              : 0,
          breakerState: existing?.breakerState || BREAKER_STATES.CLOSED,
          breakerReason: existing?.breakerReason || '',
          tabEnabledOverride:
            existing?.tabEnabledOverride === null || typeof existing?.tabEnabledOverride === 'boolean'
              ? existing.tabEnabledOverride
              : null,
          connected: false,
        });
      }

      for (const id of Array.from(byId.keys())) {
        if (!liveBrowserIds.has(id)) {
          byId.delete(id);
        }
      }
    }

    const candidates = Array.from(byId.values()).sort((a, b) => a.tabId - b.tabId);
    if (candidates.length === 0) {
      hostPermissionGranted = await checkGeminiHostPermission(chromeApi);
      return [];
    }

    hostPermissionGranted = true;
    const probed = await Promise.all(
      candidates.map((item) =>
        probeLiveTabFromPopup(item, { allowLazyInject: !swOk && policy.globalEnabled }),
      ),
    );
    return probed.filter((item) => isEligibleChatRoute(item.routePath || '/app'));
  };

  const refreshTabs = async () => {
    const tabs = await discoverTabsResilient();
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
