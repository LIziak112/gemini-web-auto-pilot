import {
  ACTION_TIERS,
  CLICKED_AT_ATTR,
  computeEffectiveEnabled,
  normalizePolicyConfig,
} from './contracts.mjs';
import {
  PERMISSION_MENU_CONTEXT_REGEX,
  detectQuotaOrFatalError,
  hasDestructiveActionText,
  isEligibleChatRoute,
  normalizeTypographicText,
  scoreActionLabel,
} from './rules.mjs';
import {
  WALK_ACTIONS,
  collectCandidateButtonsFast,
  extractCleanButtonLabel,
  extractFullTextDeep,
  findAncestorAcrossShadow,
  getClassStr,
  getUpperTag,
  hasEditableTextInputsDeep,
  isCandidateTemporarilySettling,
  isDisabledElement,
  isElementVisibleAndEnabled,
  isExcludedSubtreeNode,
  resolveClickableTarget,
  walkShadowTree,
} from './dom-walker.mjs';

export {
  detectQuotaOrFatalError,
  isEligibleChatRoute,
  normalizeTypographicText,
  scoreActionLabel,
};

const SETTLE_RETRY_DELAY_MS = 150;

const NON_ACTION_OVERLAY_CLASS_TOKENS = [
  'mat-mdc-snack-bar',
  'mdc-snackbar',
  'mat-mdc-tooltip',
  'mdc-tooltip',
  'mat-mdc-select-panel',
  'mat-autocomplete-panel',
];

export function isBlockingModalElement(el, precomputedTag, precomputedRole) {
  if (!el || el.nodeType !== 1) return false;
  const tag = precomputedTag !== undefined ? precomputedTag : getUpperTag(el);
  if (tag === 'MAT-MDC-DIALOG-CONTAINER') return true;
  if (
    (tag === 'DIALOG' || tag === 'MD-DIALOG') &&
    typeof el.getAttribute === 'function' &&
    el.getAttribute('open') !== null
  ) {
    return true;
  }
  const role =
    precomputedRole !== undefined
      ? precomputedRole
      : typeof el.getAttribute === 'function'
        ? el.getAttribute('role')
        : null;
  if (role === 'alertdialog') return true;
  return typeof el.getAttribute === 'function' && el.getAttribute('aria-modal') === 'true';
}

export function isAnyDialogElement(el, precomputedTag, precomputedRole) {
  if (!el || el.nodeType !== 1) return false;
  const tag = precomputedTag !== undefined ? precomputedTag : getUpperTag(el);
  const role =
    precomputedRole !== undefined
      ? precomputedRole
      : typeof el.getAttribute === 'function'
        ? el.getAttribute('role')
        : null;
  if (isBlockingModalElement(el, tag, role)) return true;
  if (tag === 'MD-DIALOG' || tag === 'DIALOG') return true;
  return role === 'dialog' || role === 'alertdialog';
}

function isNonActionOverlayElement(el) {
  if (!el || el.nodeType !== 1) return false;
  const tag = getUpperTag(el);
  if (tag === 'MAT-MDC-SNACK-BAR-CONTAINER' || tag === 'SIMPLE-SNACK-BAR') return true;
  const role = typeof el.getAttribute === 'function' ? el.getAttribute('role') : null;
  if (role === 'listbox' || role === 'tooltip' || role === 'status') return true;
  const cls = getClassStr(el);
  if (!cls) return false;
  for (let i = 0; i < NON_ACTION_OVERLAY_CLASS_TOKENS.length; i++) {
    if (cls.includes(NON_ACTION_OVERLAY_CLASS_TOKENS[i])) return true;
  }
  return false;
}

export function isSemanticConfirmationCard(el) {
  if (!el || el.nodeType !== 1) return false;
  const cls = getClassStr(el);
  if (cls && (cls.includes('tool-confirmation-card') || cls.includes('confirmation-card'))) {
    return true;
  }
  if (typeof el.getAttribute === 'function') {
    const rawTestId = el.getAttribute('data-test-id');
    if (rawTestId) {
      const testId = rawTestId.toLowerCase();
      if (
        testId === 'confirmation-action-card' ||
        testId === 'confirmation-card' ||
        testId.includes('confirmation-action-card') ||
        testId.includes('tool-confirmation') ||
        testId.includes('approval-card')
      ) {
        return true;
      }
    }
    const rawCardStyle = el.getAttribute('data-card-style');
    if (rawCardStyle) {
      const cardStyle = rawCardStyle.toLowerCase();
      if (cardStyle.includes('approval') || cardStyle.includes('confirmation')) {
        return true;
      }
    }
  }
  return false;
}

function isDedicatedConfirmationCard(el) {
  if (!el || el.nodeType !== 1) return false;
  if (isSemanticConfirmationCard(el)) return true;
  const tag = getUpperTag(el);
  if (tag === 'MAT-CARD') return true;
  return getClassStr(el).includes('mat-mdc-card');
}

function isResponseTurnContainer(el) {
  if (!el || el.nodeType !== 1) return false;
  if (getUpperTag(el) === 'MODEL-RESPONSE') return true;
  return typeof el.getAttribute === 'function' && Boolean(el.getAttribute('data-message-id'));
}

function isMainChatWorkspace(el) {
  const tag = getUpperTag(el);
  if (tag === 'MAIN' || tag === 'CHAT-WINDOW' || tag === 'MODEL-RESPONSE') return true;
  if (typeof el.getAttribute === 'function') {
    const role = el.getAttribute('role');
    if (role === 'main' || role === 'log') return true;
    if (el.getAttribute('data-message-id')) return true;
    const rawTestId = el.getAttribute('data-test-id');
    if (rawTestId) {
      const testId = rawTestId.toLowerCase();
      if (
        testId.includes('chat') ||
        testId.includes('conversation') ||
        testId.includes('thread') ||
        testId.includes('agent') ||
        testId.includes('response') ||
        testId.includes('turn')
      ) {
        return true;
      }
    }
  }
  return getClassStr(el).includes('chat-container');
}

export function findTopmostBlockingModal(root) {
  if (!root) return null;
  let topmost = null;
  let hasOverlayBackdrop = false;
  let lastOverlayDialog = null;

  walkShadowTree(root, (node) => {
    if (node.nodeType !== 1) return WALK_ACTIONS.CONTINUE;
    const tag = getUpperTag(node);
    if (isExcludedSubtreeNode(node, tag)) return WALK_ACTIONS.SKIP_SUBTREE;
    const cls = getClassStr(node);
    const role = typeof node.getAttribute === 'function' ? node.getAttribute('role') : null;

    if (
      cls &&
      cls.includes('cdk-overlay-backdrop') &&
      (cls.includes('cdk-overlay-backdrop-showing') || isElementVisibleAndEnabled(node))
    ) {
      hasOverlayBackdrop = true;
    }
    if (isBlockingModalElement(node, tag, role) && isElementVisibleAndEnabled(node)) {
      topmost = node;
    } else if (
      cls &&
      cls.includes('cdk-overlay-pane') &&
      isAnyDialogElement(node, tag, role) &&
      isElementVisibleAndEnabled(node)
    ) {
      lastOverlayDialog = node;
    }
    return WALK_ACTIONS.CONTINUE;
  });

  if (topmost) return topmost;
  if (hasOverlayBackdrop && lastOverlayDialog) return lastOverlayDialog;
  return null;
}

function isSafeControlSurface(container, { excludeMarkdownProse = false } = {}) {
  const text = extractFullTextDeep(container, { excludeCode: true, excludeMarkdownProse });
  if (text && hasDestructiveActionText(text)) return false;
  if (hasEditableTextInputsDeep(container)) return false;
  return true;
}

export function isSafeActionContext(btn, matchInfo, pathname = '/app') {
  if (!btn || !matchInfo || !isEligibleChatRoute(pathname)) return false;

  if (findAncestorAcrossShadow(btn, isExcludedSubtreeNode)) return false;
  if (findAncestorAcrossShadow(btn, isNonActionOverlayElement)) return false;

  const semanticCard = findAncestorAcrossShadow(btn, isSemanticConfirmationCard);
  if (semanticCard && matchInfo.tier !== ACTION_TIERS.CONTINUE_STREAM) {
    const enclosingBlockingModal = findAncestorAcrossShadow(semanticCard, isBlockingModalElement);
    if (enclosingBlockingModal && !isSafeControlSurface(enclosingBlockingModal)) {
      return false;
    }
    return isSafeControlSurface(semanticCard);
  }

  const dialog = findAncestorAcrossShadow(btn, isAnyDialogElement);
  if (dialog) {
    if (matchInfo.tier === ACTION_TIERS.CONTINUE_STREAM) return false;
    return isSafeControlSurface(dialog);
  }

  const menu = findAncestorAcrossShadow(
    btn,
    (el) => typeof el.getAttribute === 'function' && el.getAttribute('role') === 'menu',
  );
  if (menu) {
    if (
      matchInfo.tier !== ACTION_TIERS.PERMISSION_ALLOW &&
      matchInfo.tier !== ACTION_TIERS.CUSTOM_ALLOW
    ) {
      return false;
    }
    if (!isSafeControlSurface(menu)) return false;
    const menuText = normalizeTypographicText(extractFullTextDeep(menu, { excludeCode: true }));
    return PERMISSION_MENU_CONTEXT_REGEX.test(menuText);
  }

  const overlayPane = findAncestorAcrossShadow(btn, (el) =>
    getClassStr(el).includes('cdk-overlay-pane'),
  );
  if (overlayPane) {
    const overlayCard = findAncestorAcrossShadow(btn, isDedicatedConfirmationCard);
    if (!overlayCard || matchInfo.tier === ACTION_TIERS.CONTINUE_STREAM) return false;
    return isSafeControlSurface(overlayCard);
  }

  if (!findAncestorAcrossShadow(btn, isMainChatWorkspace)) return false;

  const dedicatedCard = findAncestorAcrossShadow(btn, isDedicatedConfirmationCard);
  if (dedicatedCard) {
    return isSafeControlSurface(dedicatedCard);
  }

  const responseTurn = findAncestorAcrossShadow(btn, isResponseTurnContainer);
  if (responseTurn) {
    if (matchInfo.tier === ACTION_TIERS.CONTINUE_STREAM) {
      return !hasEditableTextInputsDeep(responseTurn);
    }
    return isSafeControlSurface(responseTurn, { excludeMarkdownProse: true });
  }

  return true;
}

export function resolveActionGroupContainer(btn) {
  const group = findAncestorAcrossShadow(btn, (el) => {
    if (isDedicatedConfirmationCard(el)) return true;
    const tag = getUpperTag(el);
    if (
      tag === 'MAT-DIALOG-ACTIONS' ||
      tag === 'MAT-MDC-DIALOG-CONTAINER' ||
      tag === 'MD-DIALOG' ||
      tag === 'MAT-CARD' ||
      tag === 'MODEL-RESPONSE'
    ) {
      return true;
    }
    const role = typeof el.getAttribute === 'function' ? el.getAttribute('role') : null;
    if (role === 'dialog' || role === 'alertdialog' || role === 'menu') return true;
    if (typeof el.getAttribute === 'function' && el.getAttribute('data-message-id')) return true;
    const cls = getClassStr(el);
    return (
      cls.includes('mat-mdc-dialog-actions') ||
      cls.includes('mat-mdc-card') ||
      cls.includes('tool-confirmation-card') ||
      cls.includes('confirmation-card')
    );
  });
  return group || btn.parentElement || btn;
}

export function selectBestActions(
  root,
  policyConfig,
  tabState = null,
  nowMs = Date.now(),
  pageSnapshot = null,
) {
  const cfg =
    policyConfig?.approvalTier && typeof policyConfig.allowQuickYesChips === 'boolean'
      ? policyConfig
      : normalizePolicyConfig(policyConfig);
  const effectiveEnabled = computeEffectiveEnabled(
    cfg.globalEnabled,
    tabState?.tabEnabledOverride ?? null,
  );

  if (!effectiveEnabled || !root) return [];

  const pathname = tabState?.routePath ?? '/app';
  if (!isEligibleChatRoute(pathname)) return [];

  let candidates;
  if (pageSnapshot && Array.isArray(pageSnapshot.candidates)) {
    candidates = pageSnapshot.candidates;
  } else {
    const blockingModal = findTopmostBlockingModal(root);
    const scanRoot = blockingModal || root;
    candidates = collectCandidateButtonsFast(scanRoot);
  }

  const recentMutationAgeMs =
    tabState?.hasLiveSessionActivity && typeof tabState.lastDomMutationAt === 'number'
      ? Math.max(0, nowMs - tabState.lastDomMutationAt)
      : Infinity;
  const settlingFirstSeenMap = tabState?.settlingFirstSeenMap ?? null;

  const bestByGroup = new Map();
  let hasSettlingCandidate = false;

  for (let i = 0; i < candidates.length; i++) {
    const btn = candidates[i];
    if (tabState?.initialHistoricalNodes?.has(btn)) continue;

    const label = extractCleanButtonLabel(btn);
    if (!label) continue;

    const matchInfo = scoreActionLabel(label, cfg);
    if (!matchInfo) continue;

    if (isDisabledElement(btn) || !isElementVisibleAndEnabled(btn)) {
      if (
        !hasSettlingCandidate &&
        isCandidateTemporarilySettling(btn, {
          nowMs,
          recentMutationAgeMs,
          settlingFirstSeenMap,
        }) &&
        isSafeActionContext(btn, matchInfo, pathname)
      ) {
        hasSettlingCandidate = true;
      }
      continue;
    }

    if (!isSafeActionContext(btn, matchInfo, pathname)) continue;

    const group = resolveActionGroupContainer(btn);
    const existing = bestByGroup.get(group);
    if (!existing || matchInfo.score > existing.score) {
      bestByGroup.set(group, {
        button: btn,
        clickTarget: resolveClickableTarget(btn),
        label,
        score: matchInfo.score,
        tier: matchInfo.tier,
        matchedRule: matchInfo.matchedRule,
        group,
      });
    }
  }

  const results = [];
  let nextCooldownRemainingMs = 0;
  let earliestCooldownExpiryMs = 0;
  for (const winner of bestByGroup.values()) {
    let lastClickedAt = tabState?.clickedCooldownMap?.get(winner.button);
    if (lastClickedAt === undefined && typeof winner.button?.getAttribute === 'function') {
      const rawAttr = winner.button.getAttribute(CLICKED_AT_ATTR);
      if (typeof rawAttr === 'string' && rawAttr.length > 0) {
        const parsed = Number(rawAttr);
        if (Number.isFinite(parsed)) {
          if (parsed <= nowMs) {
            lastClickedAt = parsed;
          } else if (parsed - nowMs <= cfg.elementCooldownMs) {
            lastClickedAt = nowMs;
          }
        }
      }
    }
    if (lastClickedAt !== undefined) {
        const elapsed = nowMs - lastClickedAt;
        if (elapsed < cfg.elementCooldownMs) {
          const expiresAt = lastClickedAt + cfg.elementCooldownMs;
          if (earliestCooldownExpiryMs === 0 || expiresAt < earliestCooldownExpiryMs) {
            earliestCooldownExpiryMs = expiresAt;
          }
          if (
            winner.tier === ACTION_TIERS.CONTINUE_STREAM &&
            typeof tabState.lastDomMutationAt === 'number' &&
            tabState.lastDomMutationAt > lastClickedAt
          ) {
            const remaining = cfg.elementCooldownMs - elapsed + 25;
            if (nextCooldownRemainingMs === 0 || remaining < nextCooldownRemainingMs) {
              nextCooldownRemainingMs = remaining;
            }
          }
          continue;
        }
    }
    results.push(winner);
  }

  results.sort((a, b) => b.score - a.score);
  if (earliestCooldownExpiryMs > 0) {
    results.cooldownExpiresAtMs = earliestCooldownExpiryMs;
  }
  if (results.length === 0 && nextCooldownRemainingMs > 0) {
    results.cooldownRetryMs = nextCooldownRemainingMs;
  }
  if (hasSettlingCandidate) {
    results.settleRetryMs = SETTLE_RETRY_DELAY_MS;
  }
  return results;
}
