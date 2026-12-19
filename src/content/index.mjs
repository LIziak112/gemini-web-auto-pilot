import { STORAGE_KEY_POLICY, normalizePolicyConfig } from '../shared/contracts.mjs';
import { createContentAutoPilot } from './engine.mjs';
import { createInPageHud } from './hud.mjs';

export function bootContentScript(globalEnv = globalThis) {
  const { window: win, document: doc, chrome, navigator: nav, location } = globalEnv;
  if (!win || !doc || !chrome?.runtime?.id) {
    return null;
  }

  // Idempotency guard so chrome.scripting.executeScript onInstalled never double-mounts
  if (win.__GWAP_BOOTED__) {
    return win.__GWAP_BOOTED__;
  }

  let engine = null;
  let hud = null;
  let currentPolicy = normalizePolicyConfig();
  let lastPathname = location?.pathname || '/app';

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
    if (!hud) return;
    const snap = engine ? engine.getStateSnapshot() : {};
    hud.update({ ...snap, showInPageHud: currentPolicy.showInPageHud });
  };

  hud = createInPageHud({
    document: doc,
    window: win,
    onToggleEnabled: () => {
      if (!engine) return;
      const snap = engine.getStateSnapshot();
      engine.setTabOverride(!snap.effectiveEnabled);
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
    if (engine) return;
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
        hud.update({ ...snap, showInPageHud: currentPolicy.showInPageHud });
      },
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

  if (chrome?.storage?.onChanged && typeof chrome.storage.onChanged.addListener === 'function') {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local' || !changes?.[STORAGE_KEY_POLICY]) return;
      currentPolicy = normalizePolicyConfig(changes[STORAGE_KEY_POLICY].newValue);
      if (engine) {
        engine.updatePolicy(currentPolicy);
      }
      syncHudFromEngine();
    });
  }

  const handleRouteCheck = () => {
    const nextPathname = (location || win.location)?.pathname || '/app';
    if (nextPathname !== lastPathname) {
      lastPathname = nextPathname;
      if (engine) {
        engine.scanNow();
      }
    }
  };

  if (typeof win.addEventListener === 'function') {
    win.addEventListener('popstate', handleRouteCheck);
  }

  const instance = {
    getEngine: () => engine,
    getHud: () => hud,
  };
  win.__GWAP_BOOTED__ = instance;
  return instance;
}

if (globalThis.window && globalThis.document && globalThis.chrome?.runtime?.id) {
  bootContentScript(globalThis);
}
