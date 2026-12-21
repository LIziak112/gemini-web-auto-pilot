import {
  BREAKER_STATES,
  MSG_TYPES,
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
  if (!ds) {
    return {
      tabEnabledOverride: null,
      approvedCount: 0,
      breakerState: BREAKER_STATES.CLOSED,
      breakerReason: '',
    };
  }

  const rawOverride = ds.gwapTabOverride;
  const tabEnabledOverride =
    rawOverride === 'false' ? false : rawOverride === 'true' ? true : null;

  const rawCount = ds.gwapApprovedCount;
  const parsedCount =
    typeof rawCount === 'string' && /^\d+$/.test(rawCount) ? Number.parseInt(rawCount, 10) : 0;
  const approvedCount =
    Number.isInteger(parsedCount) && parsedCount >= 0 && parsedCount <= 1_000_000
      ? parsedCount
      : 0;

  const rawBreaker = ds.gwapBreakerState;
  const breakerState =
    typeof rawBreaker === 'string' && Object.values(BREAKER_STATES).includes(rawBreaker)
      ? rawBreaker
      : BREAKER_STATES.CLOSED;
  const breakerReason =
    breakerState !== BREAKER_STATES.CLOSED && typeof ds.gwapBreakerReason === 'string'
      ? ds.gwapBreakerReason
      : '';

  return { tabEnabledOverride, approvedCount, breakerState, breakerReason };
}

export function bootContentScript(globalEnv = globalThis) {
  const { window: win, document: doc, navigator: nav, chrome, location } = globalEnv;
  if (!win || !doc || !chrome?.runtime?.id) return null;
  if (win.__GWAP_BOOTED__) return win.__GWAP_BOOTED__;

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

  const initialTabState = isTopFrame
    ? readHotReloadHandoverState(doc)
    : { tabEnabledOverride: null, approvedCount: 0 };
  const instanceOwnerToken = generateRuntimeId('owner');
  let engine = null;
  let hud = null;
  let destroyed = false;
  let currentPolicy = normalizePolicyConfig();
  let pendingPolicyFromEvent = null;
  let lastPathname = location?.pathname || '/app';

  const syncDomHandoverDataset = (active, { releaseOwnership = false, snapshot = null } = {}) => {
    if (!isTopFrame) return;
    const ds = doc?.documentElement?.dataset;
    if (!ds) return;
    if (ds.gwapOwner && ds.gwapOwner !== instanceOwnerToken) return;
    if (releaseOwnership) {
      delete ds.gwapOwner;
      ds.gwapActive = '0';
      return;
    }
    ds.gwapOwner = instanceOwnerToken;
    ds.gwapActive = active ? '1' : '0';
    if (snapshot) {
      if (snapshot.tabEnabledOverride === false) ds.gwapTabOverride = 'false';
      else if (snapshot.tabEnabledOverride === true) ds.gwapTabOverride = 'true';
      else delete ds.gwapTabOverride;
      if (typeof snapshot.approvedCount === 'number' && Number.isFinite(snapshot.approvedCount)) {
        ds.gwapApprovedCount = String(Math.max(0, Math.floor(snapshot.approvedCount)));
      }
      if (snapshot.breakerState && snapshot.breakerState !== BREAKER_STATES.CLOSED) {
        ds.gwapBreakerState = snapshot.breakerState;
        ds.gwapBreakerReason = String(snapshot.breakerReason || '');
      } else {
        delete ds.gwapBreakerState;
        delete ds.gwapBreakerReason;
      }
    }
  };

  if (isTopFrame && doc?.documentElement?.dataset) {
    doc.documentElement.dataset.gwapOwner = instanceOwnerToken;
  }

  const syncHudFromEngine = () => {
    if (destroyed || !engine) return;
    const snap = engine.getStateSnapshot();
    syncDomHandoverDataset(snap.effectiveEnabled !== false, { snapshot: snap });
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
    if (!destroyed && engine) engine.notifyVisibilityOrResume();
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
    if (!isTopFrame && msg?.type === MSG_TYPES.PING) {
      const expectedSwId = typeof msg.swInstanceId === 'string' ? msg.swInstanceId : '';
      engine.notifyVisibilityOrResume({
        forceReconnect: Boolean(msg.reconnectPort && !expectedSwId),
        expectedSwId,
      });
      return false;
    }
    return engine.handleRuntimeMessage(msg, sender, sendResponse);
  };

  const teardown = () => {
    if (destroyed) return;
    destroyed = true;
    syncDomHandoverDataset(false, { releaseOwnership: true });
    engine?.stop();
    hud?.destroy();
    doc.removeEventListener?.('visibilitychange', handleVisibilityOrResume);
    win.removeEventListener?.('pageshow', handleVisibilityOrResume);
    win.removeEventListener?.('popstate', handleRouteCheck);
    win.navigation?.removeEventListener?.('navigatesuccess', handleRouteCheck);
    chrome?.storage?.onChanged?.removeListener?.(onStorageChanged);
    chrome?.runtime?.onMessage?.removeListener?.(onRuntimeMessage);
    if (win.__GWAP_BOOTED__ === instance) delete win.__GWAP_BOOTED__;
  };

  hud = isTopFrame
    ? createInPageHud({
        document: doc,
        window: win,
        onToggleEnabled: () => {
          if (!engine) return;
          const snap = engine.getStateSnapshot();
          if (!currentPolicy.globalEnabled && !snap.effectiveEnabled) {
            engine.setTabOverride(null);
            void (async () => {
              const swAck = await sendRuntimeRpc(chrome, {
                type: MSG_TYPES.SET_TAB_OVERRIDE,
                enabled: null,
                isolateOthers: true,
              });
              if (swAck === null) {
                await commitPolicy({ globalEnabled: true });
              }
            })();
            return;
          }
          const nextOverride = snap.effectiveEnabled ? false : null;
          engine.setTabOverride(nextOverride);
          void sendRuntimeRpc(chrome, {
            type: MSG_TYPES.SET_TAB_OVERRIDE,
            enabled: nextOverride,
          });
        },
        onCycleTier: () => {
          if (!engine) return;
          const nextTier = engine.cycleApprovalTier();
          void commitPolicy({ approvalTier: nextTier });
          syncHudFromEngine();
        },
        onResetBreaker: () => {
          if (!engine) return;
          engine.resetBreaker();
          void sendRuntimeRpc(chrome, { type: MSG_TYPES.RESET_TAB_BREAKER });
        },
      })
    : null;

  void (async () => {
    const storedPolicy = await readPolicyStorage(chrome);
    if (engine || destroyed) return;
    currentPolicy = normalizePolicyConfig(pendingPolicyFromEvent ?? storedPolicy);
    hud?.mount();
    engine = createContentAutoPilot({
      document: doc,
      window: win,
      navigator: nav || win.navigator,
      chrome,
      location: location || win.location,
      isTopFrame,
      initialPolicy: currentPolicy,
      initialTabState,
      onStateChange: (snap) => {
        if (!destroyed) {
          syncDomHandoverDataset(snap.effectiveEnabled !== false, { snapshot: snap });
          hud?.update({ ...snap, showInPageHud: currentPolicy.showInPageHud });
        }
      },
      onContextInvalidated: teardown,
    });
    engine.start();
    syncHudFromEngine();
  })();

  chrome?.storage?.onChanged?.addListener?.(onStorageChanged);
  chrome?.runtime?.onMessage?.addListener?.(onRuntimeMessage);
  doc.addEventListener?.('visibilitychange', handleVisibilityOrResume);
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
