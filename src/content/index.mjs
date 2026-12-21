import {
  MSG_TYPES,
  SHADOW_ATTACHED_EVENT,
  STORAGE_KEY_POLICY,
  generateRuntimeId,
  normalizePolicyConfig,
} from '../shared/contracts.mjs';
import {
  readPolicyStorage,
  sendRuntimeRpc,
  writePolicyStorage,
} from '../shared/chrome-bridge.mjs';
import { createContentAutoPilot } from './engine.mjs';
import { createInPageHud } from './hud.mjs';

function readHotReloadHandoverState(doc) {
  const ds = doc?.documentElement?.dataset;
  if (!ds) return { tabEnabledOverride: null, approvedCount: 0 };

  const rawOverride = ds.gwapTabOverride;
  const tabEnabledOverride =
    rawOverride === 'false' ? false : rawOverride === 'true' ? true : null;

  const rawCount = ds.gwapApprovedCount;
  const parsedCount =
    typeof rawCount === 'string' && /^\d+$/.test(rawCount)
      ? Number.parseInt(rawCount, 10)
      : 0;
  const approvedCount =
    Number.isInteger(parsedCount) && parsedCount >= 0 && parsedCount <= 1_000_000
      ? parsedCount
      : 0;

  return { tabEnabledOverride, approvedCount };
}

export function bootContentScript(globalEnv = globalThis) {
  const { window: win, document: doc, chrome, navigator: nav, location } = globalEnv;
  if (!win || !doc || !chrome?.runtime?.id) {
    return null;
  }

  // Idempotency guard so chrome.scripting.executeScript never double-mounts in the same Isolated World
  if (win.__GWAP_BOOTED__) {
    return win.__GWAP_BOOTED__;
  }

  const isTopFrame = (() => {
    try {
      return !win.top || win === win.top;
    } catch {
      return false;
    }
  })();

  if (!isTopFrame) {
    const proto = (location || win.location)?.protocol;
    if (
      typeof proto === 'string' &&
      proto !== 'https:' &&
      proto !== 'http:' &&
      proto !== 'about:' &&
      proto !== 'blob:'
    ) {
      return null;
    }
  }

  const initialTabState = readHotReloadHandoverState(doc);
  const instanceOwnerToken = generateRuntimeId('owner');
  let engine = null;
  let hud = null;
  let destroyed = false;
  let currentPolicy = normalizePolicyConfig();
  let pendingPolicyFromEvent = null;
  let lastPathname = location?.pathname || '/app';

  const claimMainWorldOwnership = () => {
    const rootEl = doc?.documentElement;
    if (!rootEl?.dataset) return;
    rootEl.dataset.gwapOwner = instanceOwnerToken;
  };

  const syncMainWorldEnableHint = (
    active,
    { releaseOwnership = false, snapshot = null } = {},
  ) => {
    const rootEl = doc?.documentElement;
    if (!rootEl?.dataset) return;
    if (rootEl.dataset.gwapOwner && rootEl.dataset.gwapOwner !== instanceOwnerToken) {
      return;
    }
    if (releaseOwnership) {
      delete rootEl.dataset.gwapOwner;
      rootEl.dataset.gwapActive = '0';
      return;
    }
    rootEl.dataset.gwapOwner = instanceOwnerToken;
    rootEl.dataset.gwapActive = active ? '1' : '0';
    if (snapshot && typeof snapshot === 'object') {
      if ('tabEnabledOverride' in snapshot) {
        if (snapshot.tabEnabledOverride === false) {
          rootEl.dataset.gwapTabOverride = 'false';
        } else if (snapshot.tabEnabledOverride === true) {
          rootEl.dataset.gwapTabOverride = 'true';
        } else {
          delete rootEl.dataset.gwapTabOverride;
        }
      }
      if (typeof snapshot.approvedCount === 'number' && Number.isFinite(snapshot.approvedCount)) {
        rootEl.dataset.gwapApprovedCount = String(Math.max(0, Math.floor(snapshot.approvedCount)));
      }
    }
  };

  // Claim ownership token synchronously on boot without flipping gwapActive='1' before storage hydration,
  // preventing stale teardown() clobbers on hot-reload while respecting persisted globalEnabled=false.
  claimMainWorldOwnership();

  const syncHudFromEngine = () => {
    if (destroyed || !engine) return;
    const snap = engine.getStateSnapshot();
    syncMainWorldEnableHint(snap.effectiveEnabled !== false, { snapshot: snap });
    hud?.update({ ...snap, showInPageHud: currentPolicy.showInPageHud });
  };

  const commitPolicy = async (patch) => {
    currentPolicy = normalizePolicyConfig({ ...currentPolicy, ...patch });
    await writePolicyStorage(chrome, currentPolicy);
  };

  const handleRouteCheck = () => {
    if (destroyed) return;
    const nextPathname = (location || win.location)?.pathname || '/app';
    if (nextPathname !== lastPathname) {
      lastPathname = nextPathname;
      if (engine) {
        engine.notifyRouteChanged(nextPathname);
        engine.scanNow();
      }
    }
  };

  const handleVisibilityOrResume = () => {
    if (destroyed || !engine) return;
    engine.notifyVisibilityOrResume();
  };

  const handleShadowAttached = () => {
    if (destroyed || !engine) return;
    engine.notifyShadowRootAttached();
  };

  const onStorageChanged = (changes, areaName) => {
    if (destroyed || areaName !== 'local' || !changes?.[STORAGE_KEY_POLICY]) return;
    currentPolicy = normalizePolicyConfig(changes[STORAGE_KEY_POLICY].newValue);
    if (!engine) {
      pendingPolicyFromEvent = currentPolicy;
      return;
    }
    engine.updatePolicy(currentPolicy);
    syncHudFromEngine();
  };

  const onRuntimeMessage = (msg, sender, sendResponse) => {
    if (destroyed || !engine) return false;
    // Prevent child about:blank / subframes from hijacking tab-level PING responses and clobbering top-frame telemetry
    if (!isTopFrame && msg?.type === MSG_TYPES.PING) {
      engine.notifyVisibilityOrResume();
      return false;
    }
    return engine.handleRuntimeMessage(msg, sender, sendResponse);
  };

  const teardown = () => {
    if (destroyed) return;
    destroyed = true;
    syncMainWorldEnableHint(false, { releaseOwnership: true });
    engine?.stop();
    hud?.destroy();
    doc.removeEventListener?.('visibilitychange', handleVisibilityOrResume);
    doc.removeEventListener?.(SHADOW_ATTACHED_EVENT, handleShadowAttached);
    win.removeEventListener?.('pageshow', handleVisibilityOrResume);
    win.removeEventListener?.('popstate', handleRouteCheck);
    win.navigation?.removeEventListener?.('navigatesuccess', handleRouteCheck);
    chrome?.storage?.onChanged?.removeListener?.(onStorageChanged);
    chrome?.runtime?.onMessage?.removeListener?.(onRuntimeMessage);
    if (win.__GWAP_BOOTED__ === instance) {
      delete win.__GWAP_BOOTED__;
    }
  };

  hud = isTopFrame ? createInPageHud({
    document: doc,
    window: win,
    onToggleEnabled: () => {
      if (!engine) return;
      const snap = engine.getStateSnapshot();
      if (!currentPolicy.globalEnabled && !snap.effectiveEnabled) {
        engine.setTabOverride(null);
        void sendRuntimeRpc(chrome, {
          type: MSG_TYPES.SET_TAB_OVERRIDE,
          sessionId: snap.sessionId,
          enabled: null,
          isolateOthers: true,
        });
        void commitPolicy({ globalEnabled: true });
        return;
      }
      const nextOverride = snap.effectiveEnabled ? false : null;
      engine.setTabOverride(nextOverride);
    },
    onCycleTier: () => {
      if (!engine) return;
      const nextTier = engine.cycleApprovalTier();
      void commitPolicy({ approvalTier: nextTier });
      syncHudFromEngine();
    },
    onResetBreaker: () => {
      if (!engine) return;
      const snap = engine.getStateSnapshot();
      engine.resetBreaker();
      void sendRuntimeRpc(chrome, {
        type: MSG_TYPES.RESET_TAB_BREAKER,
        sessionId: snap.sessionId,
      });
    },
  }) : null;

  const startWithPolicy = (resolvedPolicy) => {
    if (engine || destroyed) return;
    currentPolicy = normalizePolicyConfig(resolvedPolicy);
    hud?.mount();
    engine = createContentAutoPilot({
      document: doc,
      window: win,
      chrome,
      navigator: nav,
      location: location || win.location,
      initialPolicy: currentPolicy,
      initialTabState,
      onStateChange: (snap) => {
        if (!destroyed) {
          syncMainWorldEnableHint(snap.effectiveEnabled !== false, { snapshot: snap });
          hud?.update({ ...snap, showInPageHud: currentPolicy.showInPageHud });
        }
      },
      onContextInvalidated: teardown,
    });
    engine.start();
    syncHudFromEngine();
  };

  void (async () => {
    const storedPolicy = await readPolicyStorage(chrome);
    startWithPolicy(pendingPolicyFromEvent ?? storedPolicy);
  })();

  chrome?.storage?.onChanged?.addListener?.(onStorageChanged);
  chrome?.runtime?.onMessage?.addListener?.(onRuntimeMessage);
  doc.addEventListener?.('visibilitychange', handleVisibilityOrResume);
  doc.addEventListener?.(SHADOW_ATTACHED_EVENT, handleShadowAttached);
  win.addEventListener?.('pageshow', handleVisibilityOrResume);
  win.addEventListener?.('popstate', handleRouteCheck);
  win.navigation?.addEventListener?.('navigatesuccess', handleRouteCheck);

  const instance = {
    getEngine: () => engine,
    getHud: () => hud,
    teardown,
  };
  win.__GWAP_BOOTED__ = instance;
  return instance;
}

if (globalThis.window && globalThis.document && globalThis.chrome?.runtime?.id) {
  bootContentScript(globalThis);
}
