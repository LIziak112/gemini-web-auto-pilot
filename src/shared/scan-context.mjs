import {
  CANDIDATE_BUTTON_TAG_NAMES,
  getClassStr,
  getUpperTag,
  isButtonCandidateElement,
  isElementVisibleAndEnabled,
  isExcludedSubtreeNode,
} from './dom-walker.mjs';
import { isAnyDialogElement, isBlockingModalElement } from './matcher.mjs';
import { isStopOrStreamingElement } from '../content/circuit-breaker.mjs';

const STREAMING_PRUNE_TAGS = new Set([
  'MAT-SIDENAV',
  'BARD-SIDENAV',
  'CONVERSATIONS-LIST',
  'SIDE-NAVIGATION',
  'NAV',
  'CODE-BLOCK',
  'PRE',
  'CODE',
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'SVG',
]);

// Subtree state bitflags propagated down the single-pass DFS stack:
const FLAG_EXCLUDED_FOR_ACTIONS = 1; // Inside <input-area> (only scanned for Stop button)
const FLAG_INSIDE_USER_QUERY = 2; // Inside <user-query> (excluded from latestResponseEl fallback)
const FLAG_INSIDE_ALERT = 4; // Inside an already-captured alert banner (prevents nested alert duplication)
const FLAG_INSIDE_MODEL_RESPONSE = 8; // Inside <model-response> (prevents nested elements overwriting enclosing turn)

function isDescendantAcrossShadow(node, ancestor) {
  let cur = node;
  let depth = 0;
  while (cur && depth < 64) {
    if (cur === ancestor) return true;
    cur =
      cur.parentElement ||
      (cur.parentNode
        ? cur.parentNode.nodeType === 1
          ? cur.parentNode
          : cur.parentNode.host || null
        : null) ||
      (typeof cur.getRootNode === 'function' ? cur.getRootNode()?.host || null : null);
    depth += 1;
  }
  return false;
}

export function collectPageScanSnapshot(root, onShadowRoot = null) {
  const snapshot = {
    isStreaming: false,
    blockingModal: null,
    candidates: [],
    alertNodes: [],
    latestResponseEl: null,
  };
  if (!root) return snapshot;

  let topmostModal = null;
  let hasOverlayBackdrop = false;
  let lastOverlayDialog = null;
  let lastModelResponse = null;
  let lastFallbackMsg = null;
  const allCandidates = [];

  const stackNodes = [root];
  const stackFlags = [0];

  while (stackNodes.length > 0) {
    const node = stackNodes.pop();
    const flags = stackFlags.pop();
    if (!node) continue;

    let nextFlags = flags;

    if (node.nodeType === 1) {
      const tag = getUpperTag(node);
      if (STREAMING_PRUNE_TAGS.has(tag) || node.id === 'gwap-hud-host') {
        continue;
      }

      if (!snapshot.isStreaming && isStopOrStreamingElement(node) && isElementVisibleAndEnabled(node)) {
        snapshot.isStreaming = true;
      }

      if ((nextFlags & FLAG_EXCLUDED_FOR_ACTIONS) === 0 && isExcludedSubtreeNode(node, tag)) {
        if (
          !snapshot.isStreaming &&
          (tag === 'INPUT-AREA' || getClassStr(node).includes('input-area-container'))
        ) {
          nextFlags |= FLAG_EXCLUDED_FOR_ACTIONS;
        } else {
          continue;
        }
      }

      if ((nextFlags & FLAG_EXCLUDED_FOR_ACTIONS) === 0) {
        const cls = getClassStr(node);
        const role = typeof node.getAttribute === 'function' ? node.getAttribute('role') : null;

        if (tag === 'USER-QUERY') {
          nextFlags |= FLAG_INSIDE_USER_QUERY;
        }

        if (
          cls &&
          cls.includes('cdk-overlay-backdrop') &&
          (cls.includes('cdk-overlay-backdrop-showing') || isElementVisibleAndEnabled(node))
        ) {
          hasOverlayBackdrop = true;
        }
        if (isBlockingModalElement(node, tag, role) && isElementVisibleAndEnabled(node)) {
          topmostModal = node;
        } else if (
          cls &&
          cls.includes('cdk-overlay-pane') &&
          isAnyDialogElement(node, tag, role) &&
          isElementVisibleAndEnabled(node)
        ) {
          lastOverlayDialog = node;
        }

        if (
          (nextFlags & FLAG_INSIDE_ALERT) === 0 &&
          (role === 'alert' ||
            tag === 'MAT-MDC-SNACK-BAR-CONTAINER' ||
            (cls &&
              (cls.includes('error-banner') ||
                cls.includes('quota-banner') ||
                cls.includes('rate-limit'))))
        ) {
          if (isElementVisibleAndEnabled(node)) {
            snapshot.alertNodes.push(node);
            nextFlags |= FLAG_INSIDE_ALERT;
          }
        }

        if ((nextFlags & FLAG_INSIDE_USER_QUERY) === 0) {
          if (tag === 'MODEL-RESPONSE') {
            if ((nextFlags & FLAG_INSIDE_MODEL_RESPONSE) === 0) {
              lastModelResponse = node;
              nextFlags |= FLAG_INSIDE_MODEL_RESPONSE;
            }
          } else if (
            (nextFlags & FLAG_INSIDE_MODEL_RESPONSE) === 0 &&
            typeof node.getAttribute === 'function' &&
            node.getAttribute('data-message-id')
          ) {
            lastFallbackMsg = node;
          }
        }

        if (isButtonCandidateElement(node, tag, role, cls)) {
          allCandidates.push(node);
          if (CANDIDATE_BUTTON_TAG_NAMES.has(tag) && tag !== 'BUTTON') {
            if (node.shadowRoot && typeof onShadowRoot === 'function') {
              onShadowRoot(node.shadowRoot);
            }
            continue;
          }
        }
      }

      if (node.shadowRoot) {
        if (typeof onShadowRoot === 'function') {
          onShadowRoot(node.shadowRoot);
        }
        stackNodes.push(node.shadowRoot);
        stackFlags.push(nextFlags);
      }
    }

    const children = node.childNodes || node.children;
    if (children && children.length > 0) {
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (child && (child.nodeType === 1 || child.nodeType === 11)) {
          stackNodes.push(child);
          stackFlags.push(nextFlags);
        }
      }
    }
  }

  const blockingModal = topmostModal || (hasOverlayBackdrop ? lastOverlayDialog : null);
  snapshot.blockingModal = blockingModal;
  snapshot.latestResponseEl = lastModelResponse || lastFallbackMsg;

  if (blockingModal) {
    for (let i = 0; i < allCandidates.length; i++) {
      if (isDescendantAcrossShadow(allCandidates[i], blockingModal)) {
        snapshot.candidates.push(allCandidates[i]);
      }
    }
  } else {
    snapshot.candidates = allCandidates;
  }

  return snapshot;
}
