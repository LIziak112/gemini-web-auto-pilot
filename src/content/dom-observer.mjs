import {
  WALK_ACTIONS,
  findAncestorAcrossShadow,
  isExcludedSubtreeNode,
  walkShadowTree,
} from '../shared/dom-walker.mjs';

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

export function createDomMutationMonitor({
  window: win,
  observedShadowRoots,
  onContentMutation,
  onUserPromptSubmitted,
}) {
  let sharedObserver = null;
  let active = false;

  function ensureObserver() {
    if (sharedObserver) return sharedObserver;
    const ObserverCtor = win?.MutationObserver || globalThis.MutationObserver || null;
    if (!ObserverCtor) return null;
    sharedObserver = new ObserverCtor(handleMutations);
    return sharedObserver;
  }

  function observeTarget(target) {
    const obs = ensureObserver();
    if (!obs || !target) return null;
    try {
      obs.observe(target, OBSERVER_OPTIONS);
      return obs;
    } catch {
      return null;
    }
  }

  function attachShadowObservers(root) {
    if (!root) return;
    walkShadowTree(root, (node) => {
      if (node.nodeType !== 1) return WALK_ACTIONS.CONTINUE;
      if (isExcludedSubtreeNode(node)) return WALK_ACTIONS.SKIP_SUBTREE;
      if (node.shadowRoot && !observedShadowRoots.has(node.shadowRoot)) {
        observedShadowRoots.add(node.shadowRoot);
        observeTarget(node.shadowRoot);
      }
      return WALK_ACTIONS.CONTINUE;
    });
  }

  function handleMutations(mutations) {
    if (!active) return;
    let hasContentMutation = false;
    let userSubmittedPrompt = false;

    if (Array.isArray(mutations)) {
      for (let i = 0; i < mutations.length; i++) {
        const m = mutations[i];
        if (!m) continue;

        if (m.addedNodes && m.addedNodes.length > 0) {
          for (let j = 0; j < m.addedNodes.length; j++) {
            const added = m.addedNodes[j];
            if (!added) continue;
            if (added.nodeType === 1) {
              if (containsUserQueryElement(added)) {
                userSubmittedPrompt = true;
              }
              if (!isExcludedOrHudTarget(added)) {
                hasContentMutation = true;
                attachShadowObservers(added);
              }
            } else if (added.nodeType === 3 && !isExcludedOrHudTarget(m.target)) {
              hasContentMutation = true;
            }
          }
        }

        if (m.target && !isExcludedOrHudTarget(m.target)) {
          hasContentMutation = true;
          if (m.target.nodeType === 1 && m.target.shadowRoot) {
            attachShadowObservers(m.target);
          }
        }
      }
    } else {
      hasContentMutation = true;
    }

    if (userSubmittedPrompt) {
      onUserPromptSubmitted?.();
    }
    if (hasContentMutation || userSubmittedPrompt) {
      onContentMutation?.();
    }
  }

  function start(rootBody) {
    active = true;
    if (rootBody) {
      observeTarget(rootBody);
      attachShadowObservers(rootBody);
    }
  }

  function stop() {
    active = false;
    if (sharedObserver) {
      try {
        sharedObserver.disconnect?.();
      } catch {
        // ignore
      }
      sharedObserver = null;
    }
  }

  return {
    start,
    stop,
    attachShadowObservers,
  };
}
