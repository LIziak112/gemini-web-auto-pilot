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

function isAsyncFunction(fn) {
  return typeof fn === 'function' && fn.constructor?.name === 'AsyncFunction';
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
    if (!isAsyncFunction(method) && method.length > args.length) {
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
    if (!isAsyncFunction(storageArea.get) && storageArea.get.length >= 2) {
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

function isGeminiTabCandidate(tab) {
  if (!tab || typeof tab.id !== 'number' || !Number.isFinite(tab.id)) return false;
  const rawUrl =
    typeof tab.url === 'string' && tab.url.length > 0
      ? tab.url
      : typeof tab.pendingUrl === 'string'
        ? tab.pendingUrl
        : '';
  return rawUrl.startsWith('https://gemini.google.com/');
}

export async function queryGeminiTabs(chromeApi, urlPattern = 'https://gemini.google.com/*') {
  const tabsApi = chromeApi?.tabs;
  if (!tabsApi || typeof tabsApi.query !== 'function') return null;
  const result = await invokeChromeMethod(tabsApi, tabsApi.query, { url: urlPattern });
  if (Array.isArray(result) && result.length > 0) {
    return result;
  }
  const allTabs = await invokeChromeMethod(tabsApi, tabsApi.query, {});
  if (Array.isArray(allTabs)) {
    const matched = allTabs.filter(isGeminiTabCandidate);
    if (matched.length > 0) return matched;
  }
  return Array.isArray(result) ? result : null;
}

export async function checkGeminiHostPermission(chromeApi) {
  const permsApi = chromeApi?.permissions;
  if (!permsApi || typeof permsApi.contains !== 'function') return true;
  const granted = await invokeChromeMethod(permsApi, permsApi.contains, {
    origins: ['https://gemini.google.com/*'],
  });
  return granted !== false;
}

export async function sendTabRpc(chromeApi, tabId, payload, options = undefined) {
  const tabsApi = chromeApi?.tabs;
  const fn = tabsApi?.sendMessage;
  if (typeof fn !== 'function') return { ok: false, response: null };
  const callArgs = options !== undefined ? [tabId, payload, options] : [tabId, payload];
  try {
    if (!isAsyncFunction(fn) && fn.length > callArgs.length) {
      return await new Promise((resolve) => {
        fn.call(tabsApi, ...callArgs, (val) => {
          const err = chromeApi?.runtime?.lastError;
          if (err) resolve({ ok: false, response: null });
          else resolve({ ok: true, response: val ?? null });
        });
      });
    }
    const response = await fn.call(tabsApi, ...callArgs);
    return { ok: true, response: response ?? null };
  } catch {
    return { ok: false, response: null };
  }
}

async function invokeRuntimeSendMessage(chromeApi, msg) {
  const runtime = chromeApi?.runtime;
  const fn = runtime?.sendMessage;
  if (typeof fn !== 'function') return null;
  try {
    if (!isAsyncFunction(fn) && fn.length >= 2) {
      const res = await new Promise((resolve) => {
        fn.call(runtime, msg, (val) => {
          const err = chromeApi?.runtime?.lastError;
          if (err) resolve(null);
          else resolve(val ?? null);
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

export async function sendRuntimeRpc(chromeApi, msg, { timeoutMs = 0, timerApi = globalThis } = {}) {
  const rpcPromise = invokeRuntimeSendMessage(chromeApi, msg);
  if (!(timeoutMs > 0)) {
    return await rpcPromise;
  }
  const { setTimer, clearTimer } = createTimerDriver(timerApi);
  let timerId = null;
  try {
    const timeoutPromise = new Promise((resolve) => {
      timerId = setTimer(() => {
        timerId = null;
        resolve(null);
      }, timeoutMs);
    });
    return await Promise.race([rpcPromise, timeoutPromise]);
  } finally {
    if (timerId !== null) {
      clearTimer(timerId);
    }
  }
}
