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

  const instanceOwnerToken = generateRuntimeId('owner');
  let engine = null;
  let hud = null;
  let destroyed = false;
  let currentPolicy = normalizePolicyConfig();
  let lastPathname = location?.pathname || '/app';

  const claimMainWorldOwnership = () => {
    const rootEl = doc?.documentElement;
    if (!rootEl?.dataset) return;
    rootEl.dataset.gwapOwner = instanceOwnerToken;
  };

  const syncMainWorldEnableHint = (active, { releaseOwnership = false } = {}) => {
    const rootEl = doc?.documentElement;
    if (!rootEl?.dataset) return;
    if (releaseOwnership) {
      if (rootEl.dataset.gwapOwner && rootEl.dataset.gwapOwner !== instanceOwnerToken) {
        return;
      }
      delete rootEl.dataset.gwapOwner;
      rootEl.dataset.gwapActive = '0';
      return;
    }
    rootEl.dataset.gwapOwner = instanceOwnerToken;
    rootEl.dataset.gwapActive = active ? '1' : '0';
  };

  // Claim ownership token synchronously on boot without flipping gwapActive='1' before storage hydration,
  // preventing stale teardown() clobbers on hot-reload while respecting persisted globalEnabled=false.
  claimMainWorldOwnership();

  const syncHudFromEngine = () => {
    if (destroyed) return;
    const snap = engine ? engine.getStateSnapshot() : {};
    syncMainWorldEnableHint(snap.effectiveEnabled !== false);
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
    engine?.updatePolicy(currentPolicy);
    syncHudFromEngine();
  };

  const onRuntimeMessage = (msg, sender, sendResponse) => {
    if (destroyed || !engine) return false;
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
      onStateChange: (snap) => {
        if (!destroyed) {
          syncMainWorldEnableHint(snap.effectiveEnabled !== false);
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
    startWithPolicy(storedPolicy);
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
