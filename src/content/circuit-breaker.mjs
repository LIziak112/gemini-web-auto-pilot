import { ACTION_TIERS, BREAKER_STATES } from '../shared/contracts.mjs';
import {
  isElementVisibleAndEnabled,
  isExcludedSubtreeNode,
} from '../shared/dom-walker.mjs';
import { detectQuotaOrFatalError } from '../shared/matcher.mjs';

const STOP_ARIA_LABEL_REGEX = /^(stop|stop generating|停止|停止生成|停止回答)$/i;

export function computeTextFingerprint(text) {
  const norm = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!norm) return '';

  // Deterministic FNV-1a 32-bit hash
  let hash = 0x811c9dc5;
  for (let i = 0; i < norm.length; i++) {
    hash ^= norm.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function getClassStr(el) {
  if (!el) return '';
  const cn = el.className;
  if (typeof cn === 'string') return cn;
  if (cn && typeof cn.baseVal === 'string') return cn.baseVal;
  return typeof el.getAttribute === 'function' ? (el.getAttribute('class') || '') : '';
}

function isStopOrStreamingElement(el) {
  if (!el || el.nodeType !== 1) return false;
  if (typeof el.getAttribute === 'function') {
    const aria = (el.getAttribute('aria-label') || '').trim();
    if (aria && STOP_ARIA_LABEL_REGEX.test(aria)) return true;

    const testId = (el.getAttribute('data-test-id') || '').trim();
    if (testId === 'stop-button') return true;

    const cls = getClassStr(el);
    if (cls && cls.includes('streaming-cursor') && el.getAttribute('hidden') === null) {
      return true;
    }
  }
  return false;
}

export function isStreamingIndicatorPresent(root) {
  if (!root) return false;
  const stack = [root];

  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;

    if (node.nodeType === 1) {
      if (isExcludedSubtreeNode(node)) continue;
      if (isStopOrStreamingElement(node) && isElementVisibleAndEnabled(node)) {
        return true;
      }
      if (node.shadowRoot) {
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

  return false;
}

export function extractLatestResponseText(root) {
  if (!root) return '';
  let lastResponseEl = null;
  const stack = [root];

  // Pre-order DFS so the last visited element is the latest in document order
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;

    if (node.nodeType === 1) {
      if (isExcludedSubtreeNode(node)) continue;

      const tag = (node.tagName || '').toUpperCase();
      const hasMsgId =
        typeof node.getAttribute === 'function' && Boolean(node.getAttribute('data-message-id'));
      if (tag === 'MODEL-RESPONSE' || hasMsgId) {
        lastResponseEl = node;
      }

      if (node.shadowRoot) {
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

  if (!lastResponseEl) return '';
  const raw = String(lastResponseEl.textContent || '');
  const norm = raw.replace(/\s+/g, ' ').trim();
  return norm.length > 2000 ? norm.slice(-2000) : norm;
}

export function evaluateCandidateWithBreaker({
  root,
  candidate,
  policyConfig,
  tabState,
  nowMs = Date.now(),
}) {
  if (tabState.breakerState !== BREAKER_STATES.CLOSED) {
    return { decision: 'BLOCKED_BREAKER', reason: tabState.breakerReason };
  }

  const latestText = extractLatestResponseText(root);
  const matchedQuotaPhrase = detectQuotaOrFatalError(latestText);
  if (matchedQuotaPhrase) {
    tabState.breakerState = BREAKER_STATES.TRIPPED_QUOTA;
    tabState.breakerReason = matchedQuotaPhrase;
    return { decision: 'TRIPPED', state: BREAKER_STATES.TRIPPED_QUOTA, reason: matchedQuotaPhrase };
  }

  if (
    candidate?.tier === ACTION_TIERS.PERMISSION_ALLOW ||
    candidate?.tier === ACTION_TIERS.CUSTOM_ALLOW ||
    candidate?.tier === ACTION_TIERS.TASK_ADVANCE
  ) {
    return { decision: 'EXECUTE_NOW' };
  }

  if (candidate?.tier === ACTION_TIERS.CONTINUE_STREAM) {
    if (isStreamingIndicatorPresent(root)) {
      return {
        decision: 'DEFER',
        delayMs: policyConfig.settleWindowMs,
        reason: 'streaming_active',
      };
    }

    const quietMs = nowMs - tabState.lastDomMutationAt;
    if (quietMs < policyConfig.settleWindowMs) {
      return {
        decision: 'DEFER',
        delayMs: policyConfig.settleWindowMs - quietMs + 40,
        reason: 'settle_wait',
      };
    }

    if (tabState.consecutiveContinues >= policyConfig.maxConsecutiveContinues) {
      tabState.breakerState = BREAKER_STATES.TRIPPED_CAP;
      tabState.breakerReason = 'max_consecutive_continues';
      return {
        decision: 'TRIPPED',
        state: BREAKER_STATES.TRIPPED_CAP,
        reason: tabState.breakerReason,
      };
    }

    const fp = computeTextFingerprint(latestText);
    if (
      fp &&
      tabState.lastResponseFingerprint &&
      fp === tabState.lastResponseFingerprint &&
      tabState.consecutiveContinues > 0
    ) {
      tabState.breakerState = BREAKER_STATES.TRIPPED_STAGNANT;
      tabState.breakerReason = 'stagnant_response_fingerprint';
      return {
        decision: 'TRIPPED',
        state: BREAKER_STATES.TRIPPED_STAGNANT,
        reason: tabState.breakerReason,
      };
    }

    return { decision: 'EXECUTE_NOW', responseFingerprint: fp };
  }

  return { decision: 'EXECUTE_NOW' };
}

export function resetTabBreaker(tabState) {
  tabState.breakerState = BREAKER_STATES.CLOSED;
  tabState.breakerReason = '';
  tabState.consecutiveContinues = 0;
  tabState.lastResponseFingerprint = '';
  return tabState;
}
