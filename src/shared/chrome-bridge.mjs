import { STORAGE_KEY_POLICY, normalizePolicyConfig } from './contracts.mjs';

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

export async function readPolicyStorage(chromeApi) {
  const local = chromeApi?.storage?.local;
  if (!local || typeof local.get !== 'function') {
    return normalizePolicyConfig();
  }
  try {
    let items;
    if (local.get.length >= 2) {
      items = await new Promise((resolve) => {
        local.get([STORAGE_KEY_POLICY], (val) => {
          void chromeApi?.runtime?.lastError;
          resolve(val ?? {});
        });
      });
    } else {
      items = await local.get([STORAGE_KEY_POLICY]);
    }
    if (items && typeof items === 'object' && STORAGE_KEY_POLICY in items) {
      return normalizePolicyConfig(items[STORAGE_KEY_POLICY]);
    }
    return normalizePolicyConfig();
  } catch {
    return normalizePolicyConfig();
  }
}

export async function writePolicyStorage(chromeApi, policy) {
  const local = chromeApi?.storage?.local;
  if (!local || typeof local.set !== 'function') return false;
  const normalized = normalizePolicyConfig(policy);
  try {
    await local.set({ [STORAGE_KEY_POLICY]: normalized });
    return true;
  } catch {
    return false;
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
