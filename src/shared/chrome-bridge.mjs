import { STORAGE_KEY_POLICY, normalizePolicyConfig } from './contracts.mjs';

export function createTimerDriver(timerApi = globalThis) {
  const useNativeGlobal = !timerApi || timerApi === globalThis;
  const now =
    typeof timerApi?.now === 'function' ? () => timerApi.now() : () => Date.now();
  const setTimer = useNativeGlobal
    ? (fn, ms) => setTimeout(fn, ms)
    : typeof timerApi.setTimeout === 'function'
      ? (fn, ms) => timerApi.setTimeout(fn, ms)
      : (fn, ms) => setTimeout(fn, ms);
  const clearTimer = useNativeGlobal
    ? (id) => {
        if (id !== null && id !== undefined) clearTimeout(id);
      }
    : (id) => {
        if (id === null || id === undefined) return;
        if (typeof timerApi.clearTimeout === 'function') timerApi.clearTimeout(id);
        else clearTimeout(id);
      };
  const setPoll = useNativeGlobal
    ? (fn, ms) => setInterval(fn, ms)
    : typeof timerApi.setInterval === 'function'
      ? (fn, ms) => timerApi.setInterval(fn, ms)
      : null;
  const clearPoll = useNativeGlobal
    ? (id) => {
        if (id !== null && id !== undefined) clearInterval(id);
      }
    : (id) => {
        if (id === null || id === undefined) return;
        timerApi.clearInterval?.(id);
      };

  return { now, setTimer, clearTimer, setPoll, clearPoll };
}

export async function safeAsync(fn) {
  try {
    return await fn();
  } catch {
    return undefined;
  }
}

export function safePortPost(port, payload) {
  if (!port || typeof port.postMessage !== 'function') return false;
  try {
    port.postMessage(payload);
    return true;
  } catch {
    return false;
  }
}

export async function invokeChromeMethod(target, method, ...args) {
  if (!target || typeof method !== 'function') return undefined;
  try {
    if (method.length > args.length) {
      return await new Promise((resolve) => {
        method.call(target, ...args, (val) => {
          void globalThis.chrome?.runtime?.lastError;
          resolve(val);
        });
      });
    }
    return await method.call(target, ...args);
  } catch {
    return undefined;
  }
}

export async function readStorageKey(storageArea, chromeApi, key) {
  if (!storageArea || typeof storageArea.get !== 'function') return undefined;
  try {
    let items;
    if (storageArea.get.length >= 2) {
      items = await new Promise((resolve) => {
        storageArea.get([key], (val) => {
          void chromeApi?.runtime?.lastError;
          resolve(val ?? {});
        });
      });
    } else {
      items = await storageArea.get(key);
    }
    if (items && typeof items === 'object' && key in items) {
      return items[key];
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export async function readPolicyStorage(chromeApi) {
  const raw = await readStorageKey(chromeApi?.storage?.local, chromeApi, STORAGE_KEY_POLICY);
  return normalizePolicyConfig(raw);
}

export async function writePolicyStorage(chromeApi, policy) {
  const local = chromeApi?.storage?.local;
  if (!local || typeof local.set !== 'function') return false;
  const normalized = normalizePolicyConfig(policy);
  try {
    await invokeChromeMethod(local, local.set, { [STORAGE_KEY_POLICY]: normalized });
    return true;
  } catch {
    return false;
  }
}

export async function queryGeminiTabs(chromeApi, urlPattern = 'https://gemini.google.com/*') {
  const tabsApi = chromeApi?.tabs;
  if (!tabsApi || typeof tabsApi.query !== 'function') return null;
  const result = await invokeChromeMethod(tabsApi, tabsApi.query, { url: urlPattern });
  return Array.isArray(result) ? result : null;
}

export async function sendTabRpc(chromeApi, tabId, payload) {
  const tabsApi = chromeApi?.tabs;
  const fn = tabsApi?.sendMessage;
  if (typeof fn !== 'function') return { ok: false, response: null };
  try {
    if (fn.length >= 3) {
      return await new Promise((resolve) => {
        fn.call(tabsApi, tabId, payload, (val) => {
          const err = chromeApi?.runtime?.lastError;
          if (err) resolve({ ok: false, response: null });
          else resolve({ ok: true, response: val ?? null });
        });
      });
    }
    const response = await fn.call(tabsApi, tabId, payload);
    return { ok: true, response: response ?? null };
  } catch {
    return { ok: false, response: null };
  }
}

export async function sendRuntimeRpc(chromeApi, msg) {
  const runtime = chromeApi?.runtime;
  const fn = runtime?.sendMessage;
  if (typeof fn !== 'function') return null;
  try {
    if (fn.length >= 2) {
      const res = await new Promise((resolve) => {
        fn.call(runtime, msg, (val) => {
          void chromeApi?.runtime?.lastError;
          resolve(val ?? null);
        });
      });
      return res;
    }
    const res = await fn.call(runtime, msg);
    return res ?? null;
  } catch {
    return null;
  }
}
