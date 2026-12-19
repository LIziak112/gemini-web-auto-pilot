import { STORAGE_KEY_POLICY, normalizePolicyConfig } from '../shared/contracts.mjs';
import { createContentAutoPilot } from './engine.mjs';
import { createInPageHud } from './hud.mjs';

export function bootContentScript(globalEnv = globalThis) {
  const { window: win, document: doc, chrome, navigator: nav, location } = globalEnv;
  if (!win || !doc || !chrome?.runtime?.id) {
    return null;
  }

  let engine = null;
  let hud = null;
  let currentPolicy = normalizePolicyConfig();
  let lastPathname = location?.pathname || '/app';

  const persistTier = (nextTier) => {
    currentPolicy = normalizePolicyConfig({ ...currentPolicy, approvalTier: nextTier });
    if (chrome?.storage?.local && typeof chrome.storage.local.set === 'function') {
      try {
        chrome.storage.local.set({ [STORAGE_KEY_POLICY]: currentPolicy });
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
      persistTier(nextTier);
      syncHudFromEngine();
    },
    onResetBreaker: () => {
      if (!engine) return;
      engine.resetBreaker();
    },
  });

  const startWithPolicy = (rawPolicy) => {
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

  if (chrome?.storage?.local && typeof chrome.storage.local.get === 'function') {
    chrome.storage.local.get([STORAGE_KEY_POLICY], (items) => {
      startWithPolicy(items?.[STORAGE_KEY_POLICY]);
    });
  } else {
    startWithPolicy(undefined);
  }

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

  return {
    getEngine: () => engine,
    getHud: () => hud,
  };
}

if (globalThis.window && globalThis.document && globalThis.chrome?.runtime?.id) {
  bootContentScript(globalThis);
}
