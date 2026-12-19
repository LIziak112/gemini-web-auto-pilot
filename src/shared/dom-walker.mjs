const EXCLUDED_TAG_NAMES = new Set([
  'MAT-SIDENAV',
  'BARD-SIDENAV',
  'CONVERSATIONS-LIST',
  'SIDE-NAVIGATION',
  'NAV',
  'HEADER',
  'RICH-TEXTAREA',
  'INPUT-AREA',
  'SUGGESTION-CHIP',
  'FOLLOW-UP-SUGGESTIONS',
  'CODE-BLOCK',
  'PRE',
  'CODE',
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'SVG',
]);

const EXCLUDED_IDS = new Set([
  'gwap-hud-host',
  'gemini-auto-allow-widget',
]);

const EXCLUDED_TEST_IDS = new Set([
  'conversations-list',
  'conversation-list',
  'all-conversations',
]);

const ICON_TAG_NAMES = new Set([
  'MAT-ICON',
  'SVG',
  'SCRIPT',
  'STYLE',
  'MD-ICON',
  'IRON-ICON',
]);

const ICON_CLASS_TOKENS = [
  'mat-icon',
  'google-symbols',
  'material-icons',
  'material-symbols-outlined',
  'material-symbols-rounded',
  'material-symbols-sharp',
];

const CANDIDATE_BUTTON_TAG_NAMES = new Set([
  'BUTTON',
  'MD-FILLED-BUTTON',
  'MD-TONAL-BUTTON',
  'MD-FILLED-TONAL-BUTTON',
  'MD-OUTLINED-BUTTON',
  'MD-TEXT-BUTTON',
  'MD-ELEVATED-BUTTON',
]);

const CANDIDATE_ROLES = new Set([
  'button',
  'menuitem',
  'option',
]);

const NON_TEXT_INPUT_TYPES = new Set([
  'hidden',
  'checkbox',
  'radio',
  'button',
  'submit',
  'reset',
]);

export function getClassStr(el) {
  if (!el) return '';
  const cn = el.className;
  if (typeof cn === 'string') return cn;
  if (cn && typeof cn.baseVal === 'string') return cn.baseVal;
  return typeof el.getAttribute === 'function' ? (el.getAttribute('class') || '') : '';
}

export function isExcludedSubtreeNode(el) {
  if (!el || el.nodeType !== 1) return false;
  const tag = (el.tagName || '').toUpperCase();
  if (EXCLUDED_TAG_NAMES.has(tag)) return true;

  const id = el.id || (typeof el.getAttribute === 'function' ? el.getAttribute('id') : '');
  if (id && EXCLUDED_IDS.has(id)) return true;

  const role = typeof el.getAttribute === 'function' ? el.getAttribute('role') : null;
  if (role === 'navigation') return true;

  const testId = typeof el.getAttribute === 'function' ? (el.getAttribute('data-test-id') || '').toLowerCase() : '';
  if (
    testId &&
    (EXCLUDED_TEST_IDS.has(testId) ||
      testId.includes('sidenav') ||
      testId.includes('suggestion'))
  ) {
    return true;
  }

  const cls = getClassStr(el);
  if (
    cls &&
    (cls.includes('input-area-container') ||
      cls.includes('suggestion-chip') ||
      cls.includes('starter-prompt'))
  ) {
    return true;
  }

  return false;
}

export function isIconOrHiddenElement(el) {
  if (!el || el.nodeType !== 1) return false;
  const tag = (el.tagName || '').toUpperCase();
  if (ICON_TAG_NAMES.has(tag)) return true;
  if (typeof el.getAttribute === 'function' && el.getAttribute('aria-hidden') === 'true') {
    return true;
  }
  const cls = getClassStr(el);
  if (!cls) return false;
  for (let i = 0; i < ICON_CLASS_TOKENS.length; i++) {
    if (cls.includes(ICON_CLASS_TOKENS[i])) return true;
  }
  return false;
}

export function isButtonCandidateElement(el) {
  if (!el || el.nodeType !== 1) return false;
  const tag = (el.tagName || '').toUpperCase();
  if (CANDIDATE_BUTTON_TAG_NAMES.has(tag)) return true;

  const role = typeof el.getAttribute === 'function' ? el.getAttribute('role') : null;
  if (role && CANDIDATE_ROLES.has(role.toLowerCase())) return true;

  if (tag === 'A') {
    const cls = getClassStr(el);
    if (cls.includes('mdc-button') || cls.includes('mat-mdc-button-base')) return true;
  }
  return false;
}

function collectCleanTextSegments(node, parts, visited) {
  if (!node || visited.has(node)) return;
  visited.add(node);

  if (node.nodeType === 3) {
    const val = node.nodeValue;
    if (val) parts.push(val);
    return;
  }

  if (node.nodeType !== 1 && node.nodeType !== 11) return;
  if (node.nodeType === 1 && isIconOrHiddenElement(node)) return;

  if (node.nodeType === 1 && (node.tagName || '').toUpperCase() === 'SLOT') {
    if (typeof node.assignedNodes === 'function') {
      const assigned = node.assignedNodes({ flatten: true });
      if (assigned && assigned.length > 0) {
        for (let i = 0; i < assigned.length; i++) {
          collectCleanTextSegments(assigned[i], parts, visited);
        }
        return;
      }
    }
  }

  const children = node.childNodes;
  if (children && children.length > 0) {
    for (let i = 0; i < children.length; i++) {
      collectCleanTextSegments(children[i], parts, visited);
    }
  }

  // Fallback into open shadowRoot whenever light-DOM yielded only whitespace/empty nodes
  const hasVisibleText = parts.some((p) => p.trim().length > 0);
  if (node.nodeType === 1 && node.shadowRoot && !hasVisibleText) {
    collectCleanTextSegments(node.shadowRoot, parts, visited);
  }
}

export function extractCleanButtonLabel(btn) {
  if (!btn) return '';
  let labelRoot = btn;
  if (typeof btn.querySelector === 'function') {
    const innerLabel = btn.querySelector('.mdc-button__label, .mat-mdc-menu-item-text');
    if (innerLabel) labelRoot = innerLabel;
  }

  const parts = [];
  const visited = new Set();
  collectCleanTextSegments(labelRoot, parts, visited);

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
  if ((btn.tagName || '').toUpperCase() === 'BUTTON') return btn;

  // Multi-layer Shadow DOM piercing to find the innermost native <button> or [role="button"]
  let deepestClickable = null;
  const stack = btn.shadowRoot ? [{ node: btn.shadowRoot, depth: 1 }] : [];

  while (stack.length > 0) {
    const { node, depth } = stack.pop();
    if (!node || depth > 8) continue;

    if (node.nodeType === 1) {
      const tag = (node.tagName || '').toUpperCase();
      const role = typeof node.getAttribute === 'function' ? node.getAttribute('role') : null;
      if (tag === 'BUTTON') {
        return node;
      }
      if (role === 'button') {
        deepestClickable = node;
      }
      if (node.shadowRoot) {
        stack.push({ node: node.shadowRoot, depth: depth + 1 });
      }
    }

    const children = node.children || node.childNodes;
    if (children && children.length > 0) {
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (child && (child.nodeType === 1 || child.nodeType === 11)) {
          stack.push({ node: child, depth });
        }
      }
    }
  }

  return deepestClickable || btn;
}

export function hasEditableTextInputsDeep(container) {
  if (!container) return false;
  const stack = [container];

  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;

    if (node.nodeType === 1) {
      const tag = (node.tagName || '').toUpperCase();
      if (tag === 'TEXTAREA') return true;
      if (tag === 'INPUT') {
        const type = (typeof node.getAttribute === 'function' ? (node.getAttribute('type') || 'text') : 'text').toLowerCase();
        if (!NON_TEXT_INPUT_TYPES.has(type)) return true;
      }
      if (typeof node.getAttribute === 'function' && node.getAttribute('contenteditable') === 'true') {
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

export function extractFullTextDeep(container) {
  if (!container) return '';
  const parts = [];
  const stack = [container];
  const visited = new Set();

  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || visited.has(node)) continue;
    visited.add(node);

    if (node.nodeType === 3) {
      if (node.nodeValue) parts.push(node.nodeValue);
      continue;
    }

    if (node.nodeType === 1) {
      const tag = (node.tagName || '').toUpperCase();
      if (tag === 'SCRIPT' || tag === 'STYLE') continue;
      if (node.shadowRoot) {
        stack.push(node.shadowRoot);
      }
    }

    const children = node.childNodes;
    if (children && children.length > 0) {
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push(children[i]);
      }
    }
  }

  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

export function getParentAcrossShadow(node) {
  if (!node) return null;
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
    if (cur.nodeType === 1 && predicate(cur)) {
      return cur;
    }
    cur = getParentAcrossShadow(cur);
    depth += 1;
  }
  return null;
}

export function collectCandidateButtonsFast(root, out = []) {
  if (!root) return out;

  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;

    if (node.nodeType === 1) {
      if (isExcludedSubtreeNode(node)) {
        continue;
      }

      if (isButtonCandidateElement(node)) {
        out.push(node);
        const tag = (node.tagName || '').toUpperCase();
        if (CANDIDATE_BUTTON_TAG_NAMES.has(tag) && tag !== 'BUTTON') {
          continue;
        }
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

  return out;
}

export function isElementVisibleAndEnabled(btn) {
  if (!btn) return false;
  if (btn.isConnected === false) return false;
  if (btn.disabled === true) return false;
  if (typeof btn.getAttribute === 'function') {
    if (btn.getAttribute('aria-disabled') === 'true') return false;
    if (btn.getAttribute('hidden') !== null) return false;
  }

  const doc = btn.ownerDocument || globalThis.document;
  const isHiddenTab = doc?.hidden === true;
  const win = doc?.defaultView || globalThis.window;

  if (win && typeof win.getComputedStyle === 'function') {
    const style = win.getComputedStyle(btn);
    if (style) {
      if (style.display === 'none' || style.visibility === 'hidden') {
        return false;
      }
      // In foreground tabs, respect pointer-events:none and opacity:0 during enter/exit animations.
      // In hidden background tabs, Chromium freezes CSS enter-transitions at frame 0 (opacity:0),
      // so do NOT reject opacity:0 when the tab is hidden!
      if (!isHiddenTab) {
        if (
          style.pointerEvents === 'none' ||
          Number.parseFloat(style.opacity ?? '1') === 0
        ) {
          return false;
        }
      }
    }
  }

  if (!isHiddenTab && typeof btn.getBoundingClientRect === 'function') {
    const rect = btn.getBoundingClientRect();
    if (rect && (rect.width < 6 || rect.height < 6)) {
      return false;
    }
  }

  return true;
}
