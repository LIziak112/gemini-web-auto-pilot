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

const PURE_PROSE_LEAF_TAGS = new Set([
  'P',
  'SPAN',
  'STRONG',
  'EM',
  'B',
  'I',
  'CODE',
  'PRE',
  'BR',
  'HR',
  'LI',
]);

function isExcludedOrHudTarget(node) {
  if (!node) return true;
  const el = node.nodeType === 1 ? node : node.parentElement || node.parentNode;
  if (!el) return false;
  return Boolean(findAncestorAcrossShadow(el, isExcludedSubtreeNode));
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

function isInsideInteractiveControl(node) {
  if (!node) return false;
  const el = node.nodeType === 1 ? node : node.parentElement || node.parentNode;
  if (!el) return false;
  return Boolean(findAncestorAcrossShadow(el, (anc) => isButtonCandidateElement(anc)));
}

function isPureProseElementAddition(el) {
  const tag = getUpperTag(el);
  if (!PURE_PROSE_LEAF_TAGS.has(tag) || el.shadowRoot) return false;
  if (isInsideInteractiveControl(el)) return false;
  if (typeof el.getAttribute === 'function' && el.getAttribute('role') !== null) {
    return false;
  }
  const children = el.childNodes;
  if (!children || children.length === 0) return true;
  for (let i = 0; i < children.length; i++) {
    if (children[i] && children[i].nodeType !== 3) return false;
  }
  return true;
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
    let hasContentMutation = false;
    let hasStructuralOrControlMutation = false;
    let userSubmittedPrompt = false;
    let stopRemoved = false;

    if (Array.isArray(mutations)) {
      for (let i = 0; i < mutations.length; i++) {
        const m = mutations[i];
        if (!m) continue;

        const isAttrMutation = m.type === 'attributes';
        if (isAttrMutation && m.target?.nodeType === 1 && isStopOrStreamingElement(m.target)) {
          stopRemoved = true;
        }
        if (m.removedNodes && m.removedNodes.length > 0) {
          for (let r = 0; r < m.removedNodes.length; r++) {
            const rem = m.removedNodes[r];
            if (rem && rem.nodeType === 1) {
              if (containsStopElement(rem)) {
                stopRemoved = true;
              } else if (!isExcludedOrHudTarget(m.target)) {
                hasStructuralOrControlMutation = true;
              }
            }
          }
        }

        if (m.addedNodes && m.addedNodes.length > 0) {
          let sawOnlyTextOrPureProse = true;
          for (let j = 0; j < m.addedNodes.length; j++) {
            const added = m.addedNodes[j];
            if (!added) continue;
            if (added.nodeType === 1) {
              if (containsUserQueryElement(added)) {
                userSubmittedPrompt = true;
                sawOnlyTextOrPureProse = false;
              }
              if (!isExcludedOrHudTarget(added)) {
                hasContentMutation = true;
                if (!isPureProseElementAddition(added)) {
                  sawOnlyTextOrPureProse = false;
                  hasStructuralOrControlMutation = true;
                  attachShadowObservers(added);
                }
              }
            } else if (added.nodeType === 3 && !isExcludedOrHudTarget(m.target)) {
              hasContentMutation = true;
              if (isInsideInteractiveControl(m.target)) {
                sawOnlyTextOrPureProse = false;
                hasStructuralOrControlMutation = true;
              }
            }
          }
          if (!sawOnlyTextOrPureProse && !isExcludedOrHudTarget(m.target)) {
            hasStructuralOrControlMutation = true;
          }
        } else if (m.type === 'characterData') {
          if (m.target && !isExcludedOrHudTarget(m.target)) {
            hasContentMutation = true;
            if (isInsideInteractiveControl(m.target)) {
              hasStructuralOrControlMutation = true;
            }
          }
        } else if (m.target && !isExcludedOrHudTarget(m.target)) {
          hasContentMutation = true;
          if (isAttrMutation || !m.addedNodes || m.addedNodes.length === 0) {
            hasStructuralOrControlMutation = true;
          }
          if (m.target.nodeType === 1 && m.target.shadowRoot) {
            attachShadowObservers(m.target);
          }
        }
      }
    } else {
      hasContentMutation = true;
      hasStructuralOrControlMutation = true;
    }

    if (userSubmittedPrompt) {
      onUserPromptSubmitted?.();
    }
    if (hasContentMutation || userSubmittedPrompt) {
      onContentMutation?.({
        isStructural: hasStructuralOrControlMutation || userSubmittedPrompt,
      });
    } else if (stopRemoved) {
      onStopIndicatorRemoved?.();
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
