import {
  findAncestorAcrossShadow,
  getUpperTag,
  isButtonCandidateElement,
  isExcludedSubtreeNode,
} from '../shared/dom-walker.mjs';
import { isStopOrStreamingElement } from './circuit-breaker.mjs';

const OBSERVER_OPTIONS = {
  childList: true,
  subtree: true,
  characterData: true,
  attributes: true,
  attributeFilter: ['disabled', 'aria-disabled', 'hidden', 'class', 'style'],
};

function isExcludedOrHudTarget(node) {
  if (!node) return true;
  const el = node.nodeType === 1 ? node : node.parentElement || node.parentNode;
  if (!el) return false;
  return Boolean(findAncestorAcrossShadow(el, isExcludedSubtreeNode));
}

function isInsideButtonCandidate(node) {
  if (!node) return false;
  const el = node.nodeType === 1 ? node : node.parentElement || node.parentNode;
  if (!el) return false;
  return Boolean(findAncestorAcrossShadow(el, (cur) => isButtonCandidateElement(cur)));
}

function containsUserQueryElement(node) {
  if (!node || node.nodeType !== 1) return false;
  if (getUpperTag(node) === 'USER-QUERY') return true;
  if (typeof node.querySelector === 'function') {
    try {
      return Boolean(node.querySelector('user-query'));
    } catch {
      return false;
    }
  }
  return false;
}

function containsStopElement(node) {
  if (!node || node.nodeType !== 1) return false;
  if (isStopOrStreamingElement(node)) return true;
  const children = node.childNodes;
  if (!children) return false;
  for (let i = 0; i < children.length; i++) {
    if (containsStopElement(children[i])) return true;
  }
  return false;
}

export function createDomMutationMonitor({
  window: win,
  observedShadowRoots,
  onContentMutation,
  onTextOnlyActivity,
  onUserPromptSubmitted,
  onStopIndicatorRemoved,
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

  function observeShadowRoot(shadowRoot) {
    if (!active || !shadowRoot || observedShadowRoots.has(shadowRoot)) return false;
    observedShadowRoots.add(shadowRoot);
    observeTarget(shadowRoot);
    return true;
  }

  function attachShadowObservers(root) {
    if (!root) return 0;
    let newlyObserved = 0;
    const stack = [root];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node) continue;

      if (node.nodeType === 1) {
        const tag = getUpperTag(node);
        if (isExcludedSubtreeNode(node, tag)) continue;
        if (node.shadowRoot) {
          if (observeShadowRoot(node.shadowRoot)) {
            newlyObserved += 1;
          }
          stack.push(node.shadowRoot);
        }
      }

      const children = node.childNodes || node.children;
      if (children && children.length > 0) {
        for (let i = children.length - 1; i >= 0; i--) {
          const child = children[i];
          if (child && (child.nodeType === 1 || child.nodeType === 11)) {
            stack.push(child);
          }
        }
      }
    }
    return newlyObserved;
  }

  function handleMutations(mutations) {
    if (!active) return;
    let hasStructuralMutation = false;
    let hasTextActivity = false;
    let userSubmittedPrompt = false;
    let stopRemoved = false;

    if (Array.isArray(mutations)) {
      for (let i = 0; i < mutations.length; i++) {
        const m = mutations[i];
        if (!m) continue;

        if (m.type === 'characterData') {
          if (!isExcludedOrHudTarget(m.target)) {
            if (isInsideButtonCandidate(m.target)) {
              hasStructuralMutation = true;
            } else {
              hasTextActivity = true;
            }
          }
          continue;
        }

        if (m.type === 'attributes' && m.target?.nodeType === 1 && isStopOrStreamingElement(m.target)) {
          stopRemoved = true;
        }
        if (m.removedNodes && m.removedNodes.length > 0) {
          for (let r = 0; r < m.removedNodes.length; r++) {
            const rem = m.removedNodes[r];
            if (rem && rem.nodeType === 1) {
              if (containsStopElement(rem)) {
                stopRemoved = true;
              } else if (!isExcludedOrHudTarget(m.target)) {
                hasStructuralMutation = true;
              }
            }
          }
        }

        if (m.addedNodes && m.addedNodes.length > 0) {
          for (let j = 0; j < m.addedNodes.length; j++) {
            const added = m.addedNodes[j];
            if (!added) continue;
            if (added.nodeType === 1) {
              if (containsUserQueryElement(added)) {
                userSubmittedPrompt = true;
              }
              if (!isExcludedOrHudTarget(added)) {
                hasStructuralMutation = true;
                attachShadowObservers(added);
              }
            } else if (added.nodeType === 3 && !isExcludedOrHudTarget(m.target)) {
              if (isInsideButtonCandidate(m.target)) {
                hasStructuralMutation = true;
              } else {
                hasTextActivity = true;
              }
            }
          }
        } else if (!m.removedNodes?.length && m.target && !isExcludedOrHudTarget(m.target)) {
          hasStructuralMutation = true;
          if (m.target.nodeType === 1 && m.target.shadowRoot) {
            attachShadowObservers(m.target);
          }
        }
      }
    } else {
      hasStructuralMutation = true;
    }

    if (userSubmittedPrompt) {
      onUserPromptSubmitted?.();
    }
    if (hasStructuralMutation || userSubmittedPrompt) {
      onContentMutation?.();
    } else if (stopRemoved) {
      onStopIndicatorRemoved?.();
    } else if (hasTextActivity) {
      onTextOnlyActivity?.();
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
    observeShadowRoot,
  };
}
