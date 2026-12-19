import { STORAGE_KEY_POLICY } from '../shared/contracts.mjs';
import { createContentAutoPilot } from './engine.mjs';

export function bootContentScript(globalEnv = globalThis) {
  const { window: win, document: doc, chrome, navigator: nav, location } = globalEnv;
  if (!win || !doc || !chrome?.runtime?.id) {
    return null;
  }

  let engine = null;
  let lastPathname = location?.pathname || '/app';

  const startWithPolicy = (rawPolicy) => {
    engine = createContentAutoPilot({
      document: doc,
      window: win,
      chrome,
      navigator: nav,
      location: location || win.location,
      initialPolicy: rawPolicy,
    });
    engine.start();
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
      if (engine) {
        engine.updatePolicy(changes[STORAGE_KEY_POLICY].newValue);
      }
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
  };
}

if (globalThis.window && globalThis.document && globalThis.chrome?.runtime?.id) {
  bootContentScript(globalThis);
}
