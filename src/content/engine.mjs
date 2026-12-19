import {
  ACTION_TIERS,
  BREAKER_STATES,
  MSG_TYPES,
  PORT_NAME_KEEPALIVE,
  PORT_ROTATE_INTERVAL_MS,
  createTabSessionState,
  normalizePolicyConfig,
} from '../shared/contracts.mjs';
import {
  collectCandidateButtonsFast,
  extractCleanButtonLabel,
  findAncestorAcrossShadow,
} from '../shared/dom-walker.mjs';
import { scoreActionLabel, selectBestActions } from '../shared/matcher.mjs';
import {
  evaluateCandidateWithBreaker,
  resetTabBreaker,
} from './circuit-breaker.mjs';
import { dispatchHumanClickSequence } from './click-dispatcher.mjs';

const DEBOUNCE_MS = 120;
const APPROVAL_TIER_ORDER = ['always', 'session', 'once'];
const OBSERVER_OPTIONS = {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ['disabled', 'aria-disabled', 'hidden', 'class'],
};

function isHudNode(node) {
  if (!node || node.nodeType !== 1) return false;
  return Boolean(findAncestorAcrossShadow(node, (el) => el.id === 'gwap-hud-host'));
}

export function createContentAutoPilot(env = {}) {
  const {
    document: doc = globalThis.document,
    window: win = globalThis.window,
    chrome = globalThis.chrome,
    navigator: nav = globalThis.navigator,
    location = win?.location || globalThis.location,
    timerApi = globalThis,
    initialPolicy,
    onStateChange,
  } = env;

  const getNow = () => (typeof timerApi?.now === 'function' ? timerApi.now() : Date.now());
  const setTimer = (fn, ms) =>
    timerApi && typeof timerApi.setTimeout === 'function'
      ? timerApi.setTimeout(fn, ms)
      : setTimeout(fn, ms);
  const clearTimer = (id) => {
    if (id === null || id === undefined) return;
    if (timerApi && typeof timerApi.clearTimeout === 'function') {
      timerApi.clearTimeout(id);
    } else {
      clearTimeout(id);
    }
  };

  const tabState = createTabSessionState(location?.pathname || '/app', getNow());
  let policy = normalizePolicyConfig(initialPolicy);

  let started = false;
  let webLockAcquired = false;
  let port = null;
  let portRotateTimer = null;
  let debounceTimer = null;
  let deferTimer = null;
  const observers = [];
  const pendingClickTimers = new Set();

  function getStateSnapshot() {
    const effectiveEnabled =
      typeof tabState.tabEnabledOverride === 'boolean'
        ? tabState.tabEnabledOverride
        : policy.globalEnabled;

    return {
      sessionId: tabState.sessionId,
      routePath: tabState.routePath,
      tabEnabledOverride: tabState.tabEnabledOverride,
      effectiveEnabled,
      approvalTier: policy.approvalTier,
      breakerState: tabState.breakerState,
      breakerReason: tabState.breakerReason,
      approvedCount: tabState.approvedCount,
      consecutiveContinues: tabState.consecutiveContinues,
      lastActionLabel: tabState.lastActionLabel,
      lastDomMutationAt: tabState.lastDomMutationAt,
      isStreamingActive: tabState.isStreamingActive,
    };
  }

  function emitState() {
    const snap = getStateSnapshot();
    if (typeof onStateChange === 'function') {
      onStateChange(snap);
    }
    sendPortMessage({ type: MSG_TYPES.TAB_TELEMETRY, payload: snap });
  }

  function sendPortMessage(msg) {
    if (!port || typeof port.postMessage !== 'function') return;
    try {
      port.postMessage(msg);
    } catch {
      // Port may have been invalidated by SW restart
    }
  }

  function handlePortMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === MSG_TYPES.WAKE_TICK) {
      scanNow();
    } else if (msg.type === MSG_TYPES.RESET_TAB_BREAKER) {
      resetBreaker();
    } else if (msg.type === MSG_TYPES.SET_TAB_OVERRIDE) {
      const next = typeof msg.enabled === 'boolean' ? msg.enabled : null;
      setTabOverride(next);
    }
  }

  function disconnectPort() {
    clearTimer(portRotateTimer);
    portRotateTimer = null;
    if (port) {
      try {
        port.disconnect?.();
      } catch {
        // ignore
      }
      port = null;
    }
  }

  function connectPort() {
    clearTimer(portRotateTimer);
    portRotateTimer = null;
    const prevPort = port;
    if (!chrome?.runtime || typeof chrome.runtime.connect !== 'function') {
      disconnectPort();
      return;
    }

    try {
      const nextPort = chrome.runtime.connect({ name: PORT_NAME_KEEPALIVE });
      if (!nextPort) {
        disconnectPort();
        return;
      }
      port = nextPort;
      if (prevPort && prevPort !== nextPort) {
        try {
          prevPort.disconnect?.();
        } catch {
          // ignore
        }
      }
      if (port.onMessage && typeof port.onMessage.addListener === 'function') {
        port.onMessage.addListener(handlePortMessage);
      }
      if (port.onDisconnect && typeof port.onDisconnect.addListener === 'function') {
        port.onDisconnect.addListener(() => {
          if (port === nextPort) {
            port = null;
          }
        });
      }
      sendPortMessage({
        type: MSG_TYPES.TAB_READY,
        payload: getStateSnapshot(),
      });
      portRotateTimer = setTimer(() => {
        if (started) connectPort();
      }, PORT_ROTATE_INTERVAL_MS);
    } catch {
      port = null;
    }
  }

  function acquireWebLock() {
    if (webLockAcquired) return;
    if (!nav?.locks || typeof nav.locks.request !== 'function') return;
    webLockAcquired = true;
    try {
      const lockPromise = nav.locks.request(
        `gwap-keepalive-${tabState.sessionId}`,
        () => new Promise(() => {})
      );
      if (lockPromise && typeof lockPromise.catch === 'function') {
        lockPromise.catch(() => {
          webLockAcquired = false;
        });
      }
    } catch {
      webLockAcquired = false;
    }
  }

  function captureInitialHistoricalChips() {
    const root = doc?.body;
    if (!root) return;
    const candidates = collectCandidateButtonsFast(root);
    for (let i = 0; i < candidates.length; i++) {
      const btn = candidates[i];
      const label = extractCleanButtonLabel(btn);
      if (!label) continue;
      const match = scoreActionLabel(label, policy);
      if (match && match.tier === ACTION_TIERS.CONTINUE_STREAM) {
        tabState.initialHistoricalNodes.add(btn);
      }
    }
  }

  function scheduleDebouncedScan() {
    if (!started) return;

    if (doc?.hidden === true) {
      sendPortMessage({
        type: MSG_TYPES.SCHEDULE_TICK,
        delayMs: DEBOUNCE_MS,
        sessionId: tabState.sessionId,
        reason: 'hidden_mutation',
      });
    }

    if (debounceTimer !== null) return;
    debounceTimer = setTimer(() => {
      debounceTimer = null;
      if (started) scanNow();
    }, DEBOUNCE_MS);
  }

  function handleMutations(mutations) {
    if (!started) return;
    let hasContentMutation = false;

    if (Array.isArray(mutations)) {
      for (let i = 0; i < mutations.length; i++) {
        const m = mutations[i];
        if (!m) continue;
        if (m.target && isHudNode(m.target)) continue;
        hasContentMutation = true;

        if (m.addedNodes && m.addedNodes.length > 0) {
          for (let j = 0; j < m.addedNodes.length; j++) {
            const added = m.addedNodes[j];
            if (added && added.nodeType === 1 && !isHudNode(added)) {
              attachShadowObserversRecursive(added);
            }
          }
        }
        if (m.target && m.target.nodeType === 1 && m.target.shadowRoot) {
          attachShadowObserversRecursive(m.target);
        }
      }
    } else {
      hasContentMutation = true;
    }

    if (!hasContentMutation) return;

    tabState.lastDomMutationAt = getNow();
    if (location?.pathname && location.pathname !== tabState.routePath) {
      tabState.routePath = String(location.pathname);
    }
    scheduleDebouncedScan();
  }

  function getMutationObserverCtor() {
    return win?.MutationObserver || globalThis.MutationObserver || null;
  }

  function attachObserverToTarget(target) {
    const ObserverCtor = getMutationObserverCtor();
    if (!ObserverCtor || !target) return null;
    try {
      const obs = new ObserverCtor(handleMutations);
      obs.observe(target, OBSERVER_OPTIONS);
      observers.push(obs);
      return obs;
    } catch {
      return null;
    }
  }

  function attachShadowObserversRecursive(root) {
    if (!root) return;
    const stack = [root];

    while (stack.length > 0) {
      const node = stack.pop();
      if (!node) continue;

      if (node.nodeType === 1) {
        if (node.id === 'gwap-hud-host') continue;
        if (node.shadowRoot && !tabState.observedShadowRoots.has(node.shadowRoot)) {
          tabState.observedShadowRoots.add(node.shadowRoot);
          attachObserverToTarget(node.shadowRoot);
          stack.push(node.shadowRoot);
        }
      }

      const children = node.children || node.childNodes;
      if (children && children.length > 0) {
        for (let i = children.length - 1; i >= 0; i--) {
          const child = children[i];
          if (child && (child.nodeType === 1 || child.nodeType === 11)) {
            stack.push(child);
          }
        }
      }
    }
  }

  function scheduleDeferTick(delayMs, reason) {
    const safeDelay = Number.isFinite(delayMs) && delayMs > 0 ? Math.round(delayMs) : policy.settleWindowMs;
    sendPortMessage({
      type: MSG_TYPES.SCHEDULE_TICK,
      delayMs: safeDelay,
      sessionId: tabState.sessionId,
      reason,
    });

    if (doc?.hidden !== true && deferTimer === null) {
      deferTimer = setTimer(() => {
        deferTimer = null;
        if (started) scanNow();
      }, safeDelay);
    }
  }

  function scanNow() {
    if (location?.pathname && location.pathname !== tabState.routePath) {
      tabState.routePath = String(location.pathname);
    }

    if (tabState.breakerState !== BREAKER_STATES.CLOSED) {
      emitState();
      return { executed: 0, deferred: 0, tripped: false, blocked: true, actionsCount: 0 };
    }

    const root = doc?.body;
    if (!root) {
      return { executed: 0, deferred: 0, tripped: false, blocked: false, actionsCount: 0 };
    }

    const nowMs = getNow();
    const actions = selectBestActions(root, policy, tabState, nowMs);
    let executed = 0;
    let deferred = 0;
    let tripped = false;

    for (let i = 0; i < actions.length; i++) {
      const candidate = actions[i];
      const evalResult = evaluateCandidateWithBreaker({
        root,
        candidate,
        policyConfig: policy,
        tabState,
        nowMs: getNow(),
      });

      if (evalResult.decision === 'BLOCKED_BREAKER') {
        break;
      }

      if (evalResult.decision === 'TRIPPED') {
        tripped = true;
        emitState();
        break;
      }

      if (evalResult.decision === 'DEFER') {
        deferred += 1;
        tabState.isStreamingActive = evalResult.reason === 'streaming_active';
        scheduleDeferTick(evalResult.delayMs, evalResult.reason);
        continue;
      }

      if (evalResult.decision === 'EXECUTE_NOW') {
        tabState.isStreamingActive = false;
        tabState.clickedCooldownMap.set(candidate.button, getNow());
        executed += 1;

        const handle = dispatchHumanClickSequence(candidate.clickTarget, candidate.button, {
          delayMs: policy.clickDelayMs,
          timerApi,
          win,
          onDispatched: () => {
            pendingClickTimers.delete(handle);
            tabState.approvedCount += 1;
            tabState.lastActionLabel = candidate.label;
            if (candidate.tier === ACTION_TIERS.CONTINUE_STREAM) {
              tabState.consecutiveContinues += 1;
              if (evalResult.responseFingerprint) {
                tabState.lastResponseFingerprint = evalResult.responseFingerprint;
              }
            }
            emitState();
          },
        });
        pendingClickTimers.add(handle);
      }
    }

    return { executed, deferred, tripped, blocked: false, actionsCount: actions.length };
  }

  function start() {
    if (started) return;
    started = true;
    tabState.routePath = location?.pathname || tabState.routePath;

    captureInitialHistoricalChips();
    acquireWebLock();
    connectPort();

    if (doc?.body) {
      attachObserverToTarget(doc.body);
      attachShadowObserversRecursive(doc.body);
    }

    emitState();
    scanNow();
  }

  function stop() {
    if (!started) return;
    started = false;

    clearTimer(debounceTimer);
    debounceTimer = null;
    clearTimer(deferTimer);
    deferTimer = null;

    for (const handle of pendingClickTimers) {
      clearTimer(handle);
    }
    pendingClickTimers.clear();

    while (observers.length > 0) {
      const obs = observers.pop();
      try {
        obs?.disconnect?.();
      } catch {
        // ignore
      }
    }

    disconnectPort();
  }

  function updatePolicy(nextPolicy) {
    policy = normalizePolicyConfig(nextPolicy);
    emitState();
    if (started) scanNow();
  }

  function setTabOverride(enabledOrNull) {
    tabState.tabEnabledOverride = typeof enabledOrNull === 'boolean' ? enabledOrNull : null;
    emitState();
    if (started && tabState.tabEnabledOverride !== false) scanNow();
  }

  function cycleApprovalTier() {
    const idx = APPROVAL_TIER_ORDER.indexOf(policy.approvalTier);
    const nextTier = APPROVAL_TIER_ORDER[(idx + 1) % APPROVAL_TIER_ORDER.length];
    policy = normalizePolicyConfig({ ...policy, approvalTier: nextTier });
    emitState();
    return nextTier;
  }

  function resetBreaker() {
    resetTabBreaker(tabState);
    emitState();
    if (started) scanNow();
  }

  function notifyUserPromptSubmitted() {
    tabState.consecutiveContinues = 0;
    tabState.lastResponseFingerprint = '';
    if (
      tabState.breakerState === BREAKER_STATES.TRIPPED_CAP ||
      tabState.breakerState === BREAKER_STATES.TRIPPED_STAGNANT
    ) {
      tabState.breakerState = BREAKER_STATES.CLOSED;
      tabState.breakerReason = '';
    }
    emitState();
  }

  return {
    start,
    stop,
    scanNow,
    updatePolicy,
    setTabOverride,
    cycleApprovalTier,
    resetBreaker,
    notifyUserPromptSubmitted,
    getStateSnapshot,
  };
}
