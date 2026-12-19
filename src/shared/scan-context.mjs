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

/**
 * Single-pass flat-tree DOM snapshot collector.
 * Replaces 6 separate full-document DFS walks (`isStreamingIndicatorPresent` x2,
 * `findTopmostBlockingModal` x2, `collectCandidateButtonsFast`, `extractSystemQuotaCandidateText`,
 * and `findLatestResponseElement` x2) with ONE iterative zero-closure pass.
 */
export function collectPageScanSnapshot(root) {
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

  // Bitmask flags per stack item: 1 = insideExcludedForButtons (e.g., <input-area> where Stop button lives)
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

      // 1. Streaming indicator check (runs even inside <input-area>!)
      if (!snapshot.isStreaming && isStopOrStreamingElement(node) && isElementVisibleAndEnabled(node)) {
        snapshot.isStreaming = true;
      }

      // 2. Determine whether subtree is excluded from action button / modal / response collection
      if ((nextFlags & 1) === 0 && isExcludedSubtreeNode(node, tag)) {
        // Only descend into <input-area> / .input-area-container if we haven't found a streaming indicator yet
        if (
          !snapshot.isStreaming &&
          (tag === 'INPUT-AREA' || getClassStr(node).includes('input-area-container'))
        ) {
          nextFlags |= 1;
        } else {
          continue;
        }
      }

      if ((nextFlags & 1) === 0) {
        const cls = getClassStr(node);
        const role = typeof node.getAttribute === 'function' ? node.getAttribute('role') : null;

        // 3. Blocking modal & CDK backdrop tracking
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

        // 4. System alert / quota banner tracking
        if (
          role === 'alert' ||
          tag === 'MAT-MDC-SNACK-BAR-CONTAINER' ||
          (cls &&
            (cls.includes('error-banner') ||
              cls.includes('quota-banner') ||
              cls.includes('rate-limit')))
        ) {
          if (isElementVisibleAndEnabled(node)) {
            snapshot.alertNodes.push(node);
          }
        }

        // 5. Latest response element tracking
        if (tag === 'MODEL-RESPONSE') {
          lastModelResponse = node;
        } else if (
          tag !== 'USER-QUERY' &&
          typeof node.getAttribute === 'function' &&
          node.getAttribute('data-message-id')
        ) {
          lastFallbackMsg = node;
        }

        // 6. Action button candidate collection
        if (isButtonCandidateElement(node, tag, role, cls)) {
          allCandidates.push(node);
          if (CANDIDATE_BUTTON_TAG_NAMES.has(tag) && tag !== 'BUTTON') {
            continue;
          }
        }
      }

      if (node.shadowRoot) {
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
