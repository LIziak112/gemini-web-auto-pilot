import { STORAGE_KEY_POLICY, normalizePolicyConfig } from '../shared/contracts.mjs';
import { createContentAutoPilot } from './engine.mjs';
import { createInPageHud } from './hud.mjs';

export function bootContentScript(globalEnv = globalThis) {
  const { window: win, document: doc, chrome, navigator: nav, location } = globalEnv;
  if (!win || !doc || !chrome?.runtime?.id) {
    return null;
  }

  // Idempotency guard so chrome.scripting.executeScript onInstalled never double-mounts in the same world
  if (win.__GWAP_BOOTED__) {
    return win.__GWAP_BOOTED__;
  }

  let engine = null;
  let hud = null;
  let destroyed = false;
  let currentPolicy = normalizePolicyConfig();
  let lastPathname = location?.pathname || '/app';

  const persistGlobalEnabledAndOverride = async (nextGlobalEnabled) => {
    currentPolicy = normalizePolicyConfig({ ...currentPolicy, globalEnabled: nextGlobalEnabled });
    if (chrome?.storage?.local && typeof chrome.storage.local.set === 'function') {
      try {
        await chrome.storage.local.set({ [STORAGE_KEY_POLICY]: currentPolicy });
      } catch {
        // Ignore storage write errors in restricted contexts
      }
    }
  };

  const persistTier = async (nextTier) => {
    currentPolicy = normalizePolicyConfig({ ...currentPolicy, approvalTier: nextTier });
    if (chrome?.storage?.local && typeof chrome.storage.local.set === 'function') {
      try {
        await chrome.storage.local.set({ [STORAGE_KEY_POLICY]: currentPolicy });
      } catch {
        // Ignore storage write errors in restricted contexts
      }
    }
  };

  const syncHudFromEngine = () => {
    if (!hud || destroyed) return;
    const snap = engine ? engine.getStateSnapshot() : {};
    hud.update({ ...snap, showInPageHud: currentPolicy.showInPageHud });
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

  const onStorageChanged = (changes, areaName) => {
    if (destroyed) return;
    if (areaName !== 'local' || !changes?.[STORAGE_KEY_POLICY]) return;
    currentPolicy = normalizePolicyConfig(changes[STORAGE_KEY_POLICY].newValue);
    if (engine) {
      engine.updatePolicy(currentPolicy);
    }
    syncHudFromEngine();
  };

  const onRuntimeMessage = (msg, sender, sendResponse) => {
    if (destroyed || !engine) return false;
    return engine.handleRuntimeMessage(msg, sender, sendResponse);
  };

  const teardown = () => {
    if (destroyed) return;
    destroyed = true;
    engine?.stop();
    hud?.destroy();
    win.removeEventListener?.('popstate', handleRouteCheck);
    win.navigation?.removeEventListener?.('navigatesuccess', handleRouteCheck);
    chrome?.storage?.onChanged?.removeListener?.(onStorageChanged);
    chrome?.runtime?.onMessage?.removeListener?.(onRuntimeMessage);
    if (win.__GWAP_BOOTED__ === instance) {
      delete win.__GWAP_BOOTED__;
    }
  };

  hud = createInPageHud({
    document: doc,
    window: win,
    onToggleEnabled: () => {
      if (!engine) return;
      const snap = engine.getStateSnapshot();
      if (!currentPolicy.globalEnabled && !snap.effectiveEnabled) {
        // When global kill-switch is OFF, clicking resume on HUD re-enables global policy cleanly
        engine.setTabOverride(null);
        void persistGlobalEnabledAndOverride(true);
        return;
      }
      const nextOverride = snap.effectiveEnabled ? false : null;
      engine.setTabOverride(nextOverride);
    },
    onCycleTier: () => {
      if (!engine) return;
      const nextTier = engine.cycleApprovalTier();
      void persistTier(nextTier);
      syncHudFromEngine();
    },
    onResetBreaker: () => {
      if (!engine) return;
      engine.resetBreaker();
    },
  });

  const startWithPolicy = (rawPolicy) => {
    if (engine || destroyed) return;
    currentPolicy = normalizePolicyConfig(rawPolicy);
    hud.mount();
    engine = createContentAutoPilot({
      document: doc,
      window: win,
      chrome,
      navigator: nav,
      location: location || win.location,
      initialPolicy: currentPolicy,
      onStateChange: (snap) => {
        if (!destroyed) {
          hud.update({ ...snap, showInPageHud: currentPolicy.showInPageHud });
        }
      },
      onContextInvalidated: teardown,
    });
    engine.start();
    syncHudFromEngine();
  };

  const initFromStorage = async () => {
    if (!chrome?.storage?.local || typeof chrome.storage.local.get !== 'function') {
      startWithPolicy(undefined);
      return;
    }
    try {
      if (chrome.storage.local.get.length >= 2) {
        const items = await new Promise((resolve) => {
          chrome.storage.local.get([STORAGE_KEY_POLICY], resolve);
        });
        startWithPolicy(items?.[STORAGE_KEY_POLICY]);
      } else {
        const items = await chrome.storage.local.get([STORAGE_KEY_POLICY]);
        startWithPolicy(items?.[STORAGE_KEY_POLICY]);
      }
    } catch {
      startWithPolicy(undefined);
    }
  };

  void initFromStorage();

  chrome?.storage?.onChanged?.addListener?.(onStorageChanged);
  chrome?.runtime?.onMessage?.addListener?.(onRuntimeMessage);

  if (typeof win.addEventListener === 'function') {
    win.addEventListener('popstate', handleRouteCheck);
  }
  // Chrome 102+ Navigation API catches SPA history.pushState/replaceState transitions cleanly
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
