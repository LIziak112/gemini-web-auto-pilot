import {
  STREAMING_SKIP_TAGS,
  WALK_ACTIONS,
  findAncestorAcrossShadow,
  getUpperTag,
  isButtonCandidateElement,
  isExcludedSubtreeNode,
  isStopOrStreamingElement,
  walkShadowTree,
} from '../shared/dom-walker.mjs';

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
  return el ? Boolean(findAncestorAcrossShadow(el, isExcludedSubtreeNode)) : false;
}

function isStreamingIgnoredTarget(node) {
  if (!node) return true;
  const el = node.nodeType === 1 ? node : node.parentElement || node.parentNode;
  return el
    ? Boolean(
        findAncestorAcrossShadow(
          el,
          (cur) => STREAMING_SKIP_TAGS.has(getUpperTag(cur)) || cur.id === 'gwap-hud-host',
        ),
      )
    : false;
}

function isInsideButtonCandidate(node) {
  if (!node) return false;
  const el = node.nodeType === 1 ? node : node.parentElement || node.parentNode;
  return el ? Boolean(findAncestorAcrossShadow(el, (cur) => isButtonCandidateElement(cur))) : false;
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
  let found = false;
  walkShadowTree(node, (cur) => {
    if (cur.nodeType === 1 && isStopOrStreamingElement(cur)) {
      found = true;
      return WALK_ACTIONS.STOP;
    }
    return WALK_ACTIONS.CONTINUE;
  });
  return found;
}

export function createDomMutationMonitor({
  window: win,
  observedShadowRoots = new WeakSet(),
  onContentMutation,
  onTextOnlyActivity,
  onUserPromptSubmitted,
  onStopIndicatorRemoved,
}) {
  let sharedObserver = null;
  let active = false;

  function observeTarget(target) {
    if (!target) return null;
    if (!sharedObserver) {
      const ObserverCtor = win?.MutationObserver || globalThis.MutationObserver || null;
      if (!ObserverCtor) return null;
      sharedObserver = new ObserverCtor(handleMutations);
    }
    try {
      sharedObserver.observe(target, OBSERVER_OPTIONS);
      return sharedObserver;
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
    let count = 0;
    walkShadowTree(root, (node) => {
      if (node.nodeType !== 1) return WALK_ACTIONS.CONTINUE;
      if (isExcludedSubtreeNode(node)) return WALK_ACTIONS.SKIP_SUBTREE;
      if (node.shadowRoot && observeShadowRoot(node.shadowRoot)) count += 1;
      return WALK_ACTIONS.CONTINUE;
    });
    return count;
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
            if (isInsideButtonCandidate(m.target)) hasStructuralMutation = true;
            else hasTextActivity = true;
          }
          continue;
        }

        if (m.type === 'attributes' && m.target?.nodeType === 1 && isStopOrStreamingElement(m.target)) {
          if (!isStreamingIgnoredTarget(m.target)) {
            stopRemoved = true;
          }
          continue;
        }
        if (m.removedNodes && m.removedNodes.length > 0) {
          for (let r = 0; r < m.removedNodes.length; r++) {
            const rem = m.removedNodes[r];
            if (rem && rem.nodeType === 1) {
              if (containsStopElement(rem)) stopRemoved = true;
              else if (!isExcludedOrHudTarget(m.target)) hasStructuralMutation = true;
            }
          }
        }

        if (m.addedNodes && m.addedNodes.length > 0) {
          for (let j = 0; j < m.addedNodes.length; j++) {
            const added = m.addedNodes[j];
            if (!added) continue;
            if (added.nodeType === 1) {
              if (containsUserQueryElement(added)) userSubmittedPrompt = true;
              if (!isExcludedOrHudTarget(added)) {
                hasStructuralMutation = true;
                attachShadowObservers(added);
              }
            } else if (added.nodeType === 3 && !isExcludedOrHudTarget(m.target)) {
              if (isInsideButtonCandidate(m.target)) hasStructuralMutation = true;
              else hasTextActivity = true;
            }
          }
        } else if (!m.removedNodes?.length && m.target && !isExcludedOrHudTarget(m.target)) {
          hasStructuralMutation = true;
          if (m.target.nodeType === 1 && m.target.shadowRoot) attachShadowObservers(m.target);
        }
      }
    } else {
      hasStructuralMutation = true;
    }

    if (userSubmittedPrompt) onUserPromptSubmitted?.();
    if (hasStructuralMutation || userSubmittedPrompt) onContentMutation?.();
    else if (stopRemoved) onStopIndicatorRemoved?.();
    else if (hasTextActivity) onTextOnlyActivity?.();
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

  return { start, stop, attachShadowObservers, observeShadowRoot };
}
