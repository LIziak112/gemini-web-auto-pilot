import {
  ACTION_TIERS,
  BREAKER_STATES,
  MSG_TYPES,
  PORT_NAME_KEEPALIVE,
  PORT_ROTATE_INTERVAL_MS,
  computeEffectiveEnabled,
  createTabSessionState,
  normalizePolicyConfig,
} from '../shared/contracts.mjs';
import {
  collectCandidateButtonsFast,
  extractCleanButtonLabel,
  findAncestorAcrossShadow,
  isElementVisibleAndEnabled,
  isExcludedSubtreeNode,
} from '../shared/dom-walker.mjs';
import {
  isBlockingModalElement,
  isEligibleChatRoute,
  isSafeActionContext,
  scoreActionLabel,
  selectBestActions,
} from '../shared/matcher.mjs';
import {
  evaluateCandidateWithBreaker,
  isStreamingIndicatorPresent,
  recordResponseFingerprint,
  resetTabBreaker,
} from './circuit-breaker.mjs';
import { dispatchHumanClickSequence } from './click-dispatcher.mjs';

const DEBOUNCE_MS = 120;
const PORT_RECONNECT_DELAY_MS = 60;
const PORT_RETIRING_GRACE_MS = 1500;
const APPROVAL_TIER_ORDER = ['always', 'session', 'once'];
const OBSERVER_OPTIONS = {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ['disabled', 'aria-disabled', 'hidden', 'class'],
};

function isExcludedOrHudTarget(node) {
  if (!node) return true;
  const el = node.nodeType === 1 ? node : node.parentElement || node.parentNode;
  if (!el) return false;
  return Boolean(findAncestorAcrossShadow(el, isExcludedSubtreeNode));
}

function containsUserQueryElement(node) {
  if (!node || node.nodeType !== 1) return false;
  if ((node.tagName || '').toUpperCase() === 'USER-QUERY') return true;
  if (typeof node.querySelector === 'function') {
    try {
      return Boolean(node.querySelector('user-query'));
    } catch {
      return false;
    }
  }
  return false;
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
    onContextInvalidated,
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
  let contextInvalidated = false;
  let webLockAcquired = false;
  let releaseWebLockFn = null;
  let port = null;
  let retiringPort = null;
  let retiringPortTimer = null;
  let isConnectingPort = false;
  let portRotateTimer = null;
  let portReconnectTimer = null;
  let debounceTimer = null;
  let deferTimer = null;
  let sharedObserver = null;
  let lastHiddenScheduleSentAt = -Infinity;
  const pendingClickTimers = new Set();

  function isExtensionContextValid() {
    if (contextInvalidated) return false;
    if (!chrome?.runtime) return false;
    if ('id' in chrome.runtime) {
      try {
        return Boolean(chrome.runtime.id);
      } catch {
        return false;
      }
    }
    return true;
  }

  function handleContextInvalidated() {
    if (contextInvalidated) return;
    contextInvalidated = true;
    stop();
    if (typeof onContextInvalidated === 'function') {
      onContextInvalidated();
    }
  }

  function isEffectiveEnabled() {
    return computeEffectiveEnabled(policy.globalEnabled, tabState.tabEnabledOverride);
  }

  function shouldHoldKeepaliveLock() {
    return (
      started &&
      !contextInvalidated &&
      isEffectiveEnabled() &&
      tabState.breakerState === BREAKER_STATES.CLOSED &&
      isEligibleChatRoute(tabState.routePath)
    );
  }

  function cancelPendingActionTimers() {
    clearTimer(debounceTimer);
    debounceTimer = null;
    clearTimer(deferTimer);
    deferTimer = null;

    for (const handle of pendingClickTimers) {
      clearTimer(handle);
    }
    pendingClickTimers.clear();
  }

  function getStateSnapshot() {
    const snap = {
      sessionId: tabState.sessionId,
      routePath: tabState.routePath,
      tabEnabledOverride: tabState.tabEnabledOverride,
      effectiveEnabled: isEffectiveEnabled(),
      approvalTier: policy.approvalTier,
      breakerState: tabState.breakerState,
      breakerReason: tabState.breakerReason,
      approvedCount: tabState.approvedCount,
      consecutiveContinues: tabState.consecutiveContinues,
      lastActionLabel: tabState.lastActionLabel,
      lastDomMutationAt: tabState.lastDomMutationAt,
      isStreamingActive: tabState.isStreamingActive,
    };
    if (typeof doc?.title === 'string' && doc.title.length > 0) {
      snap.title = doc.title;
    }
    if (typeof location?.href === 'string' && location.href.length > 0) {
      snap.url = location.href;
    }
    return snap;
  }

  function emitState() {
    if (contextInvalidated) return;
    const snap = getStateSnapshot();
    if (typeof onStateChange === 'function') {
      onStateChange(snap);
    }
    sendPortMessage({ type: MSG_TYPES.TAB_TELEMETRY, payload: snap });
  }

  function closeRetiringPort() {
    clearTimer(retiringPortTimer);
    retiringPortTimer = null;
    if (retiringPort) {
      const stale = retiringPort;
      retiringPort = null;
      try {
        stale.disconnect?.();
      } catch {
        // ignore
      }
    }
  }

  function sendPortMessage(msg) {
    if (!isExtensionContextValid()) {
      handleContextInvalidated();
      return false;
    }
    if (!port && started && !isConnectingPort) {
      connectPort();
    }
    if (!port || typeof port.postMessage !== 'function') return false;
    try {
      port.postMessage(msg);
      return true;
    } catch (err) {
      port = null;
      if (!isExtensionContextValid() || String(err?.message || '').includes('context invalidated')) {
        handleContextInvalidated();
      }
      return false;
    }
  }

  function handlePortMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    // Once the new Port receives any inbound traffic from SW, safely retire the rotated previous Port
    if (retiringPort) {
      closeRetiringPort();
    }
    if (msg.type === MSG_TYPES.WAKE_TICK || msg.type === MSG_TYPES.PING) {
      scanNow();
    } else if (msg.type === MSG_TYPES.PONG) {
      // Handshake confirmation for port rotation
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
    clearTimer(portReconnectTimer);
    portReconnectTimer = null;
    closeRetiringPort();
    if (port) {
      const toClose = port;
      port = null;
      try {
        toClose.disconnect?.();
      } catch {
        // ignore
      }
    }
  }

  function schedulePortReconnect() {
    if (!started || port !== null || portReconnectTimer !== null) return;
    if (!isExtensionContextValid()) {
      handleContextInvalidated();
      return;
    }
    portReconnectTimer = setTimer(() => {
      portReconnectTimer = null;
      if (!isExtensionContextValid()) {
        handleContextInvalidated();
        return;
      }
      if (started && !port) {
        connectPort();
      }
    }, PORT_RECONNECT_DELAY_MS);
  }

  function connectPort() {
    if (isConnectingPort) return;
    if (!isExtensionContextValid()) {
      handleContextInvalidated();
      return;
    }
    clearTimer(portRotateTimer);
    portRotateTimer = null;
    clearTimer(portReconnectTimer);
    portReconnectTimer = null;

    const prevPort = port;
    if (!chrome?.runtime || typeof chrome.runtime.connect !== 'function') {
      disconnectPort();
      return;
    }

    isConnectingPort = true;
    try {
      const nextPort = chrome.runtime.connect({ name: PORT_NAME_KEEPALIVE });
      if (!nextPort) {
        isConnectingPort = false;
        return;
      }
      port = nextPort;

      // Defer disconnecting prevPort until SW acknowledges nextPort (or grace timeout)
      // so Mojo IPC CloseMessagePort can never arrive at SW before OpenChannelToExtension!
      if (prevPort && prevPort !== nextPort) {
        closeRetiringPort();
        retiringPort = prevPort;
        retiringPortTimer = setTimer(closeRetiringPort, PORT_RETIRING_GRACE_MS);
      }

      if (port.onMessage && typeof port.onMessage.addListener === 'function') {
        port.onMessage.addListener(handlePortMessage);
      }
      if (port.onDisconnect && typeof port.onDisconnect.addListener === 'function') {
        port.onDisconnect.addListener(() => {
          if (port === nextPort) {
            port = null;
            if (!isExtensionContextValid()) {
              handleContextInvalidated();
              return;
            }
            if (started) {
              schedulePortReconnect();
            }
          }
        });
      }
      isConnectingPort = false;

      sendPortMessage({
        type: MSG_TYPES.TAB_READY,
        payload: getStateSnapshot(),
      });
      sendPortMessage({ type: MSG_TYPES.PING });

      portRotateTimer = setTimer(() => {
        if (started) connectPort();
      }, PORT_ROTATE_INTERVAL_MS);
    } catch (err) {
      isConnectingPort = false;
      port = null;
      if (!isExtensionContextValid() || String(err?.message || '').includes('context invalidated')) {
        handleContextInvalidated();
        return;
      }
      if (started) {
        schedulePortReconnect();
      }
    }
  }

  function releaseWebLock() {
    if (typeof releaseWebLockFn === 'function') {
      const release = releaseWebLockFn;
      releaseWebLockFn = null;
      webLockAcquired = false;
      release();
    }
  }

  async function acquireWebLock() {
    if (webLockAcquired || !shouldHoldKeepaliveLock()) return;
    if (!nav?.locks || typeof nav.locks.request !== 'function') return;
    webLockAcquired = true;
    try {
      await nav.locks.request(
        `gwap-keepalive-${tabState.sessionId}`,
        () =>
          new Promise((resolve) => {
            releaseWebLockFn = resolve;
            if (!shouldHoldKeepaliveLock()) {
              releaseWebLockFn = null;
              resolve();
            }
          }),
      );
    } catch {
      // ignore restricted lock contexts
    }
    webLockAcquired = false;
    releaseWebLockFn = null;
  }

  function syncKeepaliveLockState() {
    if (shouldHoldKeepaliveLock()) {
      void acquireWebLock();
    } else {
      releaseWebLock();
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

  function handleRouteTransition(nextPathname) {
    const cleanNext = String(nextPathname || '/app');
    if (cleanNext === tabState.routePath) return;

    cancelPendingActionTimers();
    tabState.routePath = cleanNext;
    tabState.consecutiveContinues = 0;
    tabState.lastResponseFingerprint = '';
    tabState.recentResponseFingerprints = [];
    tabState.lastResponseLength = 0;
    tabState.isStreamingActive = false;
    tabState.hasLiveSessionActivity = false;
    // Reset per-conversation breakers on SPA chat switch so a new chat is never permanently bricked
    if (tabState.breakerState !== BREAKER_STATES.CLOSED) {
      tabState.breakerState = BREAKER_STATES.CLOSED;
      tabState.breakerReason = '';
    }
    captureInitialHistoricalChips();
    syncKeepaliveLockState();
    emitState();
  }

  function scheduleDebouncedScan() {
    if (!started || !isEffectiveEnabled()) return;

    const now = getNow();
    if (doc?.hidden === true && now - lastHiddenScheduleSentAt >= DEBOUNCE_MS) {
      lastHiddenScheduleSentAt = now;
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
    let userSubmittedPrompt = false;

    if (Array.isArray(mutations)) {
      for (let i = 0; i < mutations.length; i++) {
        const m = mutations[i];
        if (!m) continue;

        if (m.addedNodes && m.addedNodes.length > 0) {
          for (let j = 0; j < m.addedNodes.length; j++) {
            const added = m.addedNodes[j];
            if (added && added.nodeType === 1) {
              if (containsUserQueryElement(added)) {
                userSubmittedPrompt = true;
              }
              if (!isExcludedOrHudTarget(added)) {
                hasContentMutation = true;
                attachShadowObserversRecursive(added);
              }
            } else if (added && added.nodeType === 3 && !isExcludedOrHudTarget(m.target)) {
              hasContentMutation = true;
            }
          }
        }

        if (m.target && !isExcludedOrHudTarget(m.target)) {
          hasContentMutation = true;
          if (m.target.nodeType === 1 && m.target.shadowRoot) {
            attachShadowObserversRecursive(m.target);
          }
        }
      }
    } else {
      hasContentMutation = true;
    }

    if (userSubmittedPrompt) {
      notifyUserPromptSubmitted();
    }

    if (!hasContentMutation && !userSubmittedPrompt) return;

    tabState.lastDomMutationAt = getNow();
    tabState.hasLiveSessionActivity = true;

    if (location?.pathname && location.pathname !== tabState.routePath) {
      handleRouteTransition(location.pathname);
    }
    scheduleDebouncedScan();
  }

  function getMutationObserverCtor() {
    return win?.MutationObserver || globalThis.MutationObserver || null;
  }

  function ensureSharedObserver() {
    if (sharedObserver) return sharedObserver;
    const ObserverCtor = getMutationObserverCtor();
    if (!ObserverCtor) return null;
    sharedObserver = new ObserverCtor(handleMutations);
    return sharedObserver;
  }

  function attachObserverToTarget(target) {
    const obs = ensureSharedObserver();
    if (!obs || !target) return null;
    try {
      obs.observe(target, OBSERVER_OPTIONS);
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
        // Prune excluded subtrees (sidebar, input box, code blocks, HUD) so typing/ripples never starve settleWindowMs
        if (isExcludedSubtreeNode(node)) continue;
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

    if (deferTimer !== null) {
      clearTimer(deferTimer);
      deferTimer = null;
    }
    deferTimer = setTimer(() => {
      deferTimer = null;
      if (started) scanNow();
    }, safeDelay);
  }

  function hasNewBlockingModalOpened(root) {
    if (!root) return false;
    const stack = [root];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node) continue;
      if (node.nodeType === 1) {
        if (isExcludedSubtreeNode(node)) continue;
        if (isBlockingModalElement(node) && isElementVisibleAndEnabled(node)) {
          return true;
        }
        if (node.shadowRoot) stack.push(node.shadowRoot);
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
    return false;
  }

  function scanNow() {
    clearTimer(deferTimer);
    deferTimer = null;

    if (!isExtensionContextValid()) {
      handleContextInvalidated();
      return { executed: 0, deferred: 0, tripped: false, blocked: true, actionsCount: 0 };
    }

    if (location?.pathname && location.pathname !== tabState.routePath) {
      handleRouteTransition(location.pathname);
    }

    if (!port && started && !isConnectingPort) {
      connectPort();
    }

    if (!isEffectiveEnabled()) {
      return { executed: 0, deferred: 0, tripped: false, blocked: true, actionsCount: 0 };
    }

    // Do NOT spam emitState() / storage.session writes on every WAKE_TICK while already tripped
    if (tabState.breakerState !== BREAKER_STATES.CLOSED) {
      return { executed: 0, deferred: 0, tripped: false, blocked: true, actionsCount: 0 };
    }

    const root = doc?.body;
    if (!root) {
      return { executed: 0, deferred: 0, tripped: false, blocked: false, actionsCount: 0 };
    }

    if (isStreamingIndicatorPresent(root)) {
      tabState.isStreamingActive = true;
      tabState.hasLiveSessionActivity = true;
    }

    const nowMs = getNow();
    const actions = selectBestActions(root, policy, tabState, nowMs);
    if (actions.length === 0 && Number(actions.cooldownRetryMs) > 0) {
      scheduleDeferTick(actions.cooldownRetryMs, 'cooldown_wait');
      return { executed: 0, deferred: 1, tripped: false, blocked: false, actionsCount: 0 };
    }
    const hadBlockingModalAtStart = hasNewBlockingModalOpened(root);

    let executed = 0;
    let deferred = 0;
    let tripped = false;

    for (let i = 0; i < actions.length; i++) {
      // If an earlier synchronous click in this batch opened a new blocking modal, stop batch immediately
      if (executed > 0 && !hadBlockingModalAtStart && hasNewBlockingModalOpened(root)) {
        break;
      }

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
        syncKeepaliveLockState();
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
        tabState.hasLiveSessionActivity = true;
        tabState.clickedCooldownMap.set(candidate.button, getNow());
        executed += 1;

        const isHiddenTab = doc?.hidden === true;
        const candidateInsideModal = Boolean(findAncestorAcrossShadow(candidate.button, isBlockingModalElement));
        let handle = null;
        handle = dispatchHumanClickSequence(candidate.clickTarget, candidate.button, {
          delayMs: isHiddenTab ? 0 : policy.clickDelayMs,
          syncWhenZero: isHiddenTab,
          // Re-verify button label, visibility, breaker state, modal backdrop, and safe context after foreground 180ms delay!
          shouldAbort: () => {
            if (handle !== null) {
              pendingClickTimers.delete(handle);
            }
            if (!started || !isEffectiveEnabled()) return true;
            if (tabState.breakerState !== BREAKER_STATES.CLOSED) return true;
            const liveLabel = extractCleanButtonLabel(candidate.button);
            if (liveLabel !== candidate.label) return true;
            if (!isElementVisibleAndEnabled(candidate.button)) return true;
            if (!isSafeActionContext(candidate.button, candidate, tabState.routePath)) return true;
            if (!candidateInsideModal && hasNewBlockingModalOpened(doc?.body)) return true;
            return false;
          },
          timerApi,
          win,
          onDispatched: () => {
            if (handle !== null) {
              pendingClickTimers.delete(handle);
            }
            tabState.clickedCooldownMap.set(candidate.button, getNow());
            tabState.approvedCount += 1;
            tabState.lastActionLabel = candidate.label;
            if (candidate.tier === ACTION_TIERS.CONTINUE_STREAM) {
              tabState.consecutiveContinues += 1;
              recordResponseFingerprint(
                tabState,
                evalResult.responseFingerprint,
                evalResult.responseLength,
              );
            }
            emitState();
          },
        });
        if (handle !== null) {
          pendingClickTimers.add(handle);
        }

        // Never chain a low-tier CONTINUE_STREAM click in the same synchronous scan tick right after an approval/task click
        if (candidate.tier !== ACTION_TIERS.CONTINUE_STREAM && actions.length > 1) {
          const nextTier = actions[i + 1]?.tier;
          if (nextTier === ACTION_TIERS.CONTINUE_STREAM) {
            break;
          }
        }
      }
    }

    return { executed, deferred, tripped, blocked: false, actionsCount: actions.length };
  }

  function start() {
    if (started || contextInvalidated) return;
    started = true;
    tabState.routePath = location?.pathname || tabState.routePath;

    captureInitialHistoricalChips();
    syncKeepaliveLockState();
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

    cancelPendingActionTimers();
    releaseWebLock();

    if (sharedObserver) {
      try {
        sharedObserver.disconnect?.();
      } catch {
        // ignore
      }
      sharedObserver = null;
    }
    tabState.observedShadowRoots = new WeakSet();

    disconnectPort();
  }

  function updatePolicy(nextPolicy) {
    policy = normalizePolicyConfig(nextPolicy);
    if (!isEffectiveEnabled()) {
      cancelPendingActionTimers();
    }
    syncKeepaliveLockState();
    emitState();
    if (started && isEffectiveEnabled()) scanNow();
  }

  function setTabOverride(enabledOrNull) {
    let normalized = typeof enabledOrNull === 'boolean' ? enabledOrNull : null;
    // Normalize back to null when matching globalEnabled so globalEnabled=false kill-switch is never locked out
    if (normalized === true && policy.globalEnabled === true) {
      normalized = null;
    }
    tabState.tabEnabledOverride = normalized;
    if (!isEffectiveEnabled()) {
      cancelPendingActionTimers();
    }
    syncKeepaliveLockState();
    emitState();
    if (started && isEffectiveEnabled()) scanNow();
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
    syncKeepaliveLockState();
    emitState();
    if (started && isEffectiveEnabled()) scanNow();
  }

  function notifyUserPromptSubmitted() {
    tabState.consecutiveContinues = 0;
    tabState.lastResponseFingerprint = '';
    tabState.recentResponseFingerprints = [];
    tabState.lastResponseLength = 0;
    tabState.hasLiveSessionActivity = true;
    if (
      tabState.breakerState === BREAKER_STATES.TRIPPED_CAP ||
      tabState.breakerState === BREAKER_STATES.TRIPPED_STAGNANT
    ) {
      tabState.breakerState = BREAKER_STATES.CLOSED;
      tabState.breakerReason = '';
    }
    syncKeepaliveLockState();
    emitState();
  }

  function handleRuntimeMessage(msg, _sender, sendResponse) {
    if (!msg || typeof msg !== 'object') return false;
    if (msg.type === MSG_TYPES.RESET_TAB_BREAKER) {
      resetBreaker();
      sendResponse?.({ ok: true });
      return false;
    }
    if (msg.type === MSG_TYPES.SET_TAB_OVERRIDE) {
      const next = typeof msg.enabled === 'boolean' ? msg.enabled : null;
      setTabOverride(next);
      sendResponse?.({ ok: true });
      return false;
    }
    return false;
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
    notifyRouteChanged: handleRouteTransition,
    handleRuntimeMessage,
    getStateSnapshot,
  };
}
