export const STREAMING_SKIP_TAGS = new Set([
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

const EXCLUDED_TAG_NAMES = new Set([
  ...STREAMING_SKIP_TAGS,
  'HEADER',
  'RICH-TEXTAREA',
  'INPUT-AREA',
  'SUGGESTION-CHIP',
  'FOLLOW-UP-SUGGESTIONS',
]);

const MAX_SETTLE_WINDOW_MS = 1500;
const CODE_CONTAINER_TAG_NAMES = new Set(['CODE-BLOCK', 'PRE', 'CODE']);
const PROSE_MARKDOWN_CLASS_TOKENS = ['markdown-main-panel', 'response-content-markdown'];
const EXCLUDED_IDS = new Set(['gwap-hud-host', 'gemini-auto-allow-widget']);
const EXCLUDED_TEST_IDS = new Set(['conversations-list', 'conversation-list', 'all-conversations']);
const ICON_TAG_NAMES = new Set(['MAT-ICON', 'SVG', 'SCRIPT', 'STYLE', 'MD-ICON', 'IRON-ICON']);
const ICON_CLASS_TOKENS = [
  'mat-icon',
  'google-symbols',
  'material-icons',
  'material-symbols-outlined',
  'material-symbols-rounded',
  'material-symbols-sharp',
];
const EXIT_ANIMATION_CLASS_TOKENS = [
  'ng-leave',
  'mat-mdc-dialog-container-exit',
  'mdc-dialog--closing',
  'mat-mdc-snack-bar-handset-exit',
];

export const CANDIDATE_BUTTON_TAG_NAMES = new Set([
  'BUTTON',
  'MD-FILLED-BUTTON',
  'MD-TONAL-BUTTON',
  'MD-FILLED-TONAL-BUTTON',
  'MD-OUTLINED-BUTTON',
  'MD-TEXT-BUTTON',
  'MD-ELEVATED-BUTTON',
]);

const CANDIDATE_ROLES = new Set(['button', 'menuitem', 'option']);
const NON_TEXT_INPUT_TYPES = new Set(['hidden', 'checkbox', 'radio', 'button', 'submit', 'reset']);
const STOP_ARIA_LABEL_REGEX =
  /^(stop|stop generating|stop response|停止|停止生成|停止回答|停止回应|停止回應|停止运行|停止執行)$/i;

export const WALK_ACTIONS = Object.freeze({
  CONTINUE: 0,
  SKIP_SUBTREE: 1,
  STOP: 2,
});

export function getUpperTag(el) {
  return typeof el?.tagName === 'string' ? el.tagName.toUpperCase() : '';
}

export function getClassStr(el) {
  if (!el) return '';
  const cn = el.className;
  if (typeof cn === 'string') return cn;
  if (cn && typeof cn.baseVal === 'string') return cn.baseVal;
  return typeof el.getAttribute === 'function' ? el.getAttribute('class') || '' : '';
}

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

export function isStopOrStreamingElement(el) {
  if (!el || el.nodeType !== 1) return false;
  if (typeof el.getAttribute === 'function') {
    const testId = el.getAttribute('data-test-id');
    if (testId && testId.trim() === 'stop-button') return true;
    const aria = el.getAttribute('aria-label');
    if (aria && STOP_ARIA_LABEL_REGEX.test(aria.trim())) return true;
    const cls = getClassStr(el);
    if (cls && cls.includes('streaming-cursor') && el.getAttribute('hidden') === null) {
      return true;
    }
  }
  return false;
}

export function walkShadowTree(root, visitor, { includeTextNodes = false, maxDepth = Infinity } = {}) {
  if (!root || typeof visitor !== 'function') return;
  const useDepth = Number.isFinite(maxDepth);
  const stack = useDepth ? [{ node: root, depth: 0 }] : [root];

  while (stack.length > 0) {
    const item = stack.pop();
    const node = useDepth ? item.node : item;
    const depth = useDepth ? item.depth : 0;
    if (!node || (useDepth && depth > maxDepth)) continue;

    const action = visitor(node, depth);
    if (action === WALK_ACTIONS.STOP) return;
    if (action === WALK_ACTIONS.SKIP_SUBTREE) continue;

    if (node.nodeType === 1 && node.shadowRoot) {
      stack.push(useDepth ? { node: node.shadowRoot, depth: depth + 1 } : node.shadowRoot);
    }

    const children = node.childNodes || node.children;
    if (children && children.length > 0) {
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (!child) continue;
        if (includeTextNodes || child.nodeType === 1 || child.nodeType === 11) {
          stack.push(useDepth ? { node: child, depth } : child);
        }
      }
    }
  }
}

export function isExcludedSubtreeNode(el, precomputedTag) {
  if (!el || el.nodeType !== 1) return false;
  const tag = precomputedTag !== undefined ? precomputedTag : getUpperTag(el);
  if (EXCLUDED_TAG_NAMES.has(tag)) return true;

  const id = el.id || (typeof el.getAttribute === 'function' ? el.getAttribute('id') : '');
  if (id && EXCLUDED_IDS.has(id)) return true;

  if (typeof el.getAttribute === 'function') {
    if (el.getAttribute('role') === 'navigation') return true;
    const rawTestId = el.getAttribute('data-test-id');
    if (rawTestId) {
      const testId = rawTestId.toLowerCase();
      if (
        EXCLUDED_TEST_IDS.has(testId) ||
        testId.includes('sidenav') ||
        testId.includes('suggestion') ||
        testId.includes('input-area') ||
        testId.includes('composer') ||
        testId.includes('prompt-input')
      ) {
        return true;
      }
    }
  }

  const cls = getClassStr(el);
  return Boolean(
    cls &&
      (cls.includes('input-area-container') ||
        cls.includes('suggestion-chip') ||
        cls.includes('starter-prompt')),
  );
}

export function isIconOrHiddenElement(el) {
  if (!el || el.nodeType !== 1) return false;
  if (ICON_TAG_NAMES.has(getUpperTag(el))) return true;
  if (typeof el.getAttribute === 'function') {
    if (el.getAttribute('aria-hidden') === 'true') return true;
    if (el.getAttribute('hidden') !== null) return true;
  }
  const cls = getClassStr(el);
  if (!cls) return false;
  for (let i = 0; i < ICON_CLASS_TOKENS.length; i++) {
    if (cls.includes(ICON_CLASS_TOKENS[i])) return true;
  }
  return false;
}

export function isButtonCandidateElement(el, precomputedTag, precomputedRole, precomputedCls) {
  if (!el || el.nodeType !== 1) return false;
  const tag = precomputedTag !== undefined ? precomputedTag : getUpperTag(el);
  if (CANDIDATE_BUTTON_TAG_NAMES.has(tag)) return true;

  const role =
    precomputedRole !== undefined
      ? precomputedRole
      : typeof el.getAttribute === 'function'
        ? el.getAttribute('role')
        : null;
  if (role && CANDIDATE_ROLES.has(role.toLowerCase())) return true;

  if (tag === 'A') {
    const cls = precomputedCls !== undefined ? precomputedCls : getClassStr(el);
    if (cls && (cls.includes('mdc-button') || cls.includes('mat-mdc-button-base'))) return true;
  }
  return false;
}

function collectCleanTextSegments(node, parts, visited) {
  if (!node || visited.has(node)) return;
  visited.add(node);

  if (node.nodeType === 3) {
    if (node.nodeValue) parts.push(node.nodeValue);
    return;
  }
  if (node.nodeType !== 1 && node.nodeType !== 11) return;
  if (node.nodeType === 1 && isIconOrHiddenElement(node)) return;

  if (node.nodeType === 1 && getUpperTag(node) === 'SLOT' && typeof node.assignedNodes === 'function') {
    const assigned = node.assignedNodes({ flatten: true });
    if (assigned && assigned.length > 0) {
      for (let i = 0; i < assigned.length; i++) {
        collectCleanTextSegments(assigned[i], parts, visited);
      }
      return;
    }
  }

  const startLen = parts.length;
  const children = node.childNodes;
  if (children && children.length > 0) {
    for (let i = 0; i < children.length; i++) {
      collectCleanTextSegments(children[i], parts, visited);
    }
  }

  let yieldedText = false;
  for (let i = startLen; i < parts.length; i++) {
    if (parts[i].trim().length > 0) {
      yieldedText = true;
      break;
    }
  }
  if (node.nodeType === 1 && node.shadowRoot && !yieldedText) {
    collectCleanTextSegments(node.shadowRoot, parts, visited);
  }
}

export function extractCleanButtonLabel(btn) {
  if (!btn) return '';
  const childNodes = btn.childNodes;
  if ((!childNodes || childNodes.length === 0) && !btn.shadowRoot) {
    const aria = typeof btn.getAttribute === 'function' ? btn.getAttribute('aria-label') : '';
    return aria ? aria.replace(/\s+/g, ' ').trim() : '';
  }
  if (childNodes && childNodes.length === 1 && childNodes[0]?.nodeType === 3 && !btn.shadowRoot) {
    const text = (childNodes[0].nodeValue || '').replace(/\s+/g, ' ').trim();
    if (text) return text;
    const aria = typeof btn.getAttribute === 'function' ? btn.getAttribute('aria-label') : '';
    return aria ? aria.replace(/\s+/g, ' ').trim() : '';
  }

  let labelRoot = btn;
  if (typeof btn.querySelector === 'function') {
    const innerLabel = btn.querySelector('.mdc-button__label, .mat-mdc-menu-item-text');
    if (innerLabel) labelRoot = innerLabel;
  }

  const parts = [];
  collectCleanTextSegments(labelRoot, parts, new Set());
  const cleaned = parts.join(' ').replace(/\s+/g, ' ').trim();
  if (cleaned) return cleaned;

  if (typeof btn.getAttribute === 'function') {
    const aria = (btn.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
    if (aria) return aria;
  }
  return '';
}

export function resolveClickableTarget(btn) {
  if (!btn) return null;
  if (getUpperTag(btn) === 'BUTTON' || !btn.shadowRoot) return btn;

  let nativeButton = null;
  let deepestRoleButton = null;
  walkShadowTree(
    btn.shadowRoot,
    (node) => {
      if (node.nodeType !== 1) return WALK_ACTIONS.CONTINUE;
      if (getUpperTag(node) === 'BUTTON') {
        nativeButton = node;
        return WALK_ACTIONS.STOP;
      }
      if (typeof node.getAttribute === 'function' && node.getAttribute('role') === 'button') {
        deepestRoleButton = node;
      }
      return WALK_ACTIONS.CONTINUE;
    },
    { maxDepth: 8 },
  );
  return nativeButton || deepestRoleButton || btn;
}

export function isDisabledElement(el) {
  if (!el) return true;
  if (el.disabled === true) return true;
  if (typeof el.hasAttribute === 'function' && el.hasAttribute('disabled')) return true;
  if (typeof el.getAttribute === 'function') {
    if (el.getAttribute('disabled') !== null) return true;
    if (el.getAttribute('aria-disabled') === 'true') return true;
  }
  if (typeof el.matches === 'function') {
    try {
      if (el.matches(':disabled')) return true;
    } catch {
      // Ignore synthetic elements without selector support
    }
  }
  return false;
}

function isExitingElement(el) {
  if (!el || el.nodeType !== 1) return false;
  if (typeof el.getAttribute === 'function') {
    const state = el.getAttribute('data-state');
    if (state === 'closed' || state === 'closing') return true;
  }
  const cls = getClassStr(el);
  if (!cls) return false;
  for (let i = 0; i < EXIT_ANIMATION_CLASS_TOKENS.length; i++) {
    if (cls.includes(EXIT_ANIMATION_CLASS_TOKENS[i])) return true;
  }
  return false;
}

function isUnslottedLightDomChild(el) {
  const parent = el?.parentNode;
  if (!parent || parent.nodeType !== 1 || !parent.shadowRoot) return false;
  if ('assignedSlot' in el) return el.assignedSlot === null;
  if (typeof parent.shadowRoot.querySelector === 'function') {
    return parent.shadowRoot.querySelector('slot') === null;
  }
  return false;
}

export function getParentAcrossShadow(node) {
  if (!node) return null;
  if (node.assignedSlot) return node.assignedSlot;
  if (node.parentElement) return node.parentElement;
  if (node.parentNode) {
    if (node.parentNode.nodeType === 1) return node.parentNode;
    if (node.parentNode.host) return node.parentNode.host;
  }
  if (typeof node.getRootNode === 'function') {
    const root = node.getRootNode();
    if (root && root.host) return root.host;
  }
  return null;
}

export function findAncestorAcrossShadow(startEl, predicate) {
  let cur = startEl;
  let depth = 0;
  while (cur && depth < 64) {
    if (cur.nodeType === 1 && predicate(cur)) return cur;
    cur = getParentAcrossShadow(cur);
    depth += 1;
  }
  return null;
}

function isHardHiddenOrExitingAncestor(el, win, checkComputedVisibility = true) {
  if (el.inert === true) return true;
  if (typeof el.getAttribute === 'function') {
    if (el.getAttribute('hidden') !== null || el.getAttribute('inert') !== null) return true;
    if (el.getAttribute('aria-hidden') === 'true') return true;
    if (getUpperTag(el) === 'FIELDSET' && el.getAttribute('disabled') !== null) return true;
  } else if (typeof el.hasAttribute === 'function' && (el.hasAttribute('hidden') || el.hasAttribute('inert'))) {
    return true;
  }
  if (el.tagName && getUpperTag(el) === 'FIELDSET' && el.disabled === true) return true;
  if (isExitingElement(el)) return true;

  if (checkComputedVisibility) {
    if (isUnslottedLightDomChild(el)) return true;
    if (win && typeof win.getComputedStyle === 'function') {
      const st = win.getComputedStyle(el);
      if (st && (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse')) {
        return true;
      }
    }
  }
  return false;
}

export function isElementVisibleAndEnabled(btn) {
  if (!btn || btn.isConnected === false || isDisabledElement(btn)) return false;

  const doc = btn.ownerDocument || globalThis.document;
  const isHiddenTab = doc?.hidden === true;
  const win = doc?.defaultView || globalThis.window;

  const hasNativeCheckVisibility = typeof btn.checkVisibility === 'function';
  if (hasNativeCheckVisibility) {
    const isFlatTreeVisible = btn.checkVisibility({
      checkOpacity: !isHiddenTab,
      checkVisibilityCSS: true,
      contentVisibilityAuto: false,
    });
    if (!isFlatTreeVisible) return false;
  }

  if (findAncestorAcrossShadow(btn, (el) => isHardHiddenOrExitingAncestor(el, win, !hasNativeCheckVisibility))) {
    return false;
  }

  if (!isHiddenTab) {
    if (win && typeof win.getComputedStyle === 'function') {
      const style = win.getComputedStyle(btn);
      if (style && (Number.parseFloat(style.opacity ?? '1') === 0 || style.pointerEvents === 'none')) {
        return false;
      }
    }
    if (typeof btn.getBoundingClientRect === 'function') {
      const rect = btn.getBoundingClientRect();
      if (rect && (rect.width < 6 || rect.height < 6)) return false;
    }
  }

  const innerTarget = resolveClickableTarget(btn);
  if (innerTarget && innerTarget !== btn) {
    if (isDisabledElement(innerTarget)) return false;
    const innerHasNativeVis = typeof innerTarget.checkVisibility === 'function';
    if (
      innerHasNativeVis &&
      !innerTarget.checkVisibility({
        checkOpacity: !isHiddenTab,
        checkVisibilityCSS: true,
        contentVisibilityAuto: false,
      })
    ) {
      return false;
    }
    if (
      findAncestorAcrossShadow(innerTarget, (el) =>
        isHardHiddenOrExitingAncestor(el, win, !innerHasNativeVis),
      )
    ) {
      return false;
    }
  }
  return true;
}

export function isCandidateTemporarilySettling(btn, { recentMutationAgeMs = Infinity } = {}) {
  if (!btn || btn.isConnected === false || isDisabledElement(btn)) return false;
  const doc = btn.ownerDocument || globalThis.document;
  if (doc?.hidden === true || !(recentMutationAgeMs < MAX_SETTLE_WINDOW_MS)) return false;
  const win = doc?.defaultView || globalThis.window;
  return !findAncestorAcrossShadow(btn, (el) => isHardHiddenOrExitingAncestor(el, win, true));
}

export function hasEditableTextInputsDeep(container) {
  if (!container) return false;
  let found = false;

  walkShadowTree(container, (node) => {
    if (node.nodeType !== 1) return WALK_ACTIONS.CONTINUE;
    const tag = getUpperTag(node);
    let isTextControl = false;

    if (tag === 'TEXTAREA') {
      isTextControl = true;
    } else if (tag === 'INPUT') {
      const type = (typeof node.getAttribute === 'function' ? node.getAttribute('type') || 'text' : 'text').toLowerCase();
      if (!NON_TEXT_INPUT_TYPES.has(type)) isTextControl = true;
    } else if (node.isContentEditable === true) {
      isTextControl = true;
    } else if (typeof node.getAttribute === 'function') {
      const ce = node.getAttribute('contenteditable');
      if (ce !== null) {
        const ceNorm = ce.trim().toLowerCase();
        if (ceNorm === '' || ceNorm === 'true' || ceNorm === 'plaintext-only') isTextControl = true;
      }
    }

    if (isTextControl) {
      const isReadOnly =
        node.readOnly === true ||
        (typeof node.hasAttribute === 'function' && node.hasAttribute('readonly')) ||
        (typeof node.getAttribute === 'function' && node.getAttribute('readonly') !== null);
      if (!isReadOnly && isElementVisibleAndEnabled(node)) {
        found = true;
        return WALK_ACTIONS.STOP;
      }
    }
    return WALK_ACTIONS.CONTINUE;
  });

  return found;
}

function isMarkdownProsePanel(el, tag) {
  if (tag === 'MESSAGE-CONTENT') return true;
  const cls = getClassStr(el);
  if (!cls) return false;
  for (let i = 0; i < PROSE_MARKDOWN_CLASS_TOKENS.length; i++) {
    if (cls.includes(PROSE_MARKDOWN_CLASS_TOKENS[i])) return true;
  }
  return false;
}

export function extractFullTextDeep(
  container,
  { excludeCode = false, excludeBlockquotes = false, excludeMarkdownProse = false, skipNode = null } = {},
) {
  if (!container) return '';
  const parts = [];
  walkShadowTree(
    container,
    (node) => {
      if (node.nodeType === 3) {
        if (node.nodeValue) parts.push(node.nodeValue);
        return WALK_ACTIONS.CONTINUE;
      }
      if (node.nodeType === 1) {
        if (skipNode && node === skipNode) return WALK_ACTIONS.SKIP_SUBTREE;
        const tag = getUpperTag(node);
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return WALK_ACTIONS.SKIP_SUBTREE;
        if (excludeCode && CODE_CONTAINER_TAG_NAMES.has(tag)) return WALK_ACTIONS.SKIP_SUBTREE;
        if (excludeBlockquotes && tag === 'BLOCKQUOTE') return WALK_ACTIONS.SKIP_SUBTREE;
        if (excludeMarkdownProse && isMarkdownProsePanel(node, tag)) return WALK_ACTIONS.SKIP_SUBTREE;
      }
      return WALK_ACTIONS.CONTINUE;
    },
    { includeTextNodes: true },
  );
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

export function collectCandidateButtonsFast(root, out = []) {
  if (!root) return out;
  walkShadowTree(root, (node) => {
    if (node.nodeType !== 1) return WALK_ACTIONS.CONTINUE;
    const tag = getUpperTag(node);
    if (isExcludedSubtreeNode(node, tag)) return WALK_ACTIONS.SKIP_SUBTREE;
    if (isButtonCandidateElement(node, tag)) {
      out.push(node);
      if (CANDIDATE_BUTTON_TAG_NAMES.has(tag) && tag !== 'BUTTON') {
        return WALK_ACTIONS.SKIP_SUBTREE;
      }
    }
    return WALK_ACTIONS.CONTINUE;
  });
  return out;
}
