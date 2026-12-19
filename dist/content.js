(() => {
'use strict';

// --- src/shared/contracts.mjs ---
const crypto = globalThis.crypto;
const STORAGE_KEY_POLICY = 'gwap_policy_config_v1';
const SESSION_KEY_TABS = 'gwap_session_tabs_v1';
const PORT_NAME_KEEPALIVE = 'gwap_keepalive_port_v1';
const PORT_ROTATE_INTERVAL_MS = 240_000;
const SW_HEARTBEAT_ALARM_NAME = 'gwap_sw_heartbeat_v1';
// Official Chrome 120+ alarms minimum period floor is 0.5 minutes (30s)
const SW_HEARTBEAT_PERIOD_MINUTES = 0.5;

const ACTION_TIERS = Object.freeze({
  CUSTOM_ALLOW: 'CUSTOM_ALLOW',
  PERMISSION_ALLOW: 'PERMISSION_ALLOW',
  TASK_ADVANCE: 'TASK_ADVANCE',
  CONTINUE_STREAM: 'CONTINUE_STREAM',
});

const BREAKER_STATES = Object.freeze({
  CLOSED: 'CLOSED',
  TRIPPED_QUOTA: 'TRIPPED_QUOTA',
  TRIPPED_STAGNANT: 'TRIPPED_STAGNANT',
  TRIPPED_CAP: 'TRIPPED_CAP',
});

const MSG_TYPES = Object.freeze({
  TAB_READY: 'TAB_READY',
  SCHEDULE_TICK: 'SCHEDULE_TICK',
  WAKE_TICK: 'WAKE_TICK',
  TAB_TELEMETRY: 'TAB_TELEMETRY',
  PING: 'PING',
  PONG: 'PONG',
  QUERY_ALL_TABS: 'QUERY_ALL_TABS',
  RESET_TAB_BREAKER: 'RESET_TAB_BREAKER',
  SET_TAB_OVERRIDE: 'SET_TAB_OVERRIDE',
});

const DEFAULT_POLICY_CONFIG = Object.freeze({
  globalEnabled: true,
  approvalTier: 'always', // 'always' | 'session' | 'once'
  autoAdvanceTask: true,
  autoClickContinue: true,
  showInPageHud: true,
  clickDelayMs: 180,
  settleWindowMs: 1800,
  elementCooldownMs: 2500,
  maxConsecutiveContinues: 12,
  customAllowLabels: Object.freeze([]),
});

const VALID_TIERS = new Set(['always', 'session', 'once']);

function clampInt(val, min, max, fallback) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function normalizePolicyConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  let customAllowLabels = [];
  if (Array.isArray(src.customAllowLabels)) {
    customAllowLabels = src.customAllowLabels
      .map((item) => String(item ?? '').trim())
      .filter((item) => item.length > 0 && item.length <= 48)
      .slice(0, 50);
  } else if (typeof src.customAllowLabels === 'string') {
    customAllowLabels = src.customAllowLabels
      .split(/[,，\n]/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0 && item.length <= 48)
      .slice(0, 50);
  }

  return {
    globalEnabled: typeof src.globalEnabled === 'boolean' ? src.globalEnabled : DEFAULT_POLICY_CONFIG.globalEnabled,
    approvalTier: VALID_TIERS.has(src.approvalTier) ? src.approvalTier : DEFAULT_POLICY_CONFIG.approvalTier,
    autoAdvanceTask: typeof src.autoAdvanceTask === 'boolean' ? src.autoAdvanceTask : DEFAULT_POLICY_CONFIG.autoAdvanceTask,
    autoClickContinue: typeof src.autoClickContinue === 'boolean' ? src.autoClickContinue : DEFAULT_POLICY_CONFIG.autoClickContinue,
    showInPageHud: typeof src.showInPageHud === 'boolean' ? src.showInPageHud : DEFAULT_POLICY_CONFIG.showInPageHud,
    clickDelayMs: clampInt(src.clickDelayMs, 0, 5000, DEFAULT_POLICY_CONFIG.clickDelayMs),
    settleWindowMs: clampInt(src.settleWindowMs, 300, 30_000, DEFAULT_POLICY_CONFIG.settleWindowMs),
    elementCooldownMs: clampInt(src.elementCooldownMs, 500, 60_000, DEFAULT_POLICY_CONFIG.elementCooldownMs),
    maxConsecutiveContinues: clampInt(src.maxConsecutiveContinues, 1, 200, DEFAULT_POLICY_CONFIG.maxConsecutiveContinues),
    customAllowLabels,
  };
}

function generateId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return crypto.randomUUID();
}

function createTabSessionState(pathname = '/app', nowMs = Date.now()) {
  return {
    sessionId: generateId(),
    routePath: String(pathname || '/app'),
    tabEnabledOverride: null,
    initialHistoricalNodes: new WeakSet(),
    clickedCooldownMap: new WeakMap(),
    observedShadowRoots: new WeakSet(),
    lastDomMutationAt: nowMs,
    isStreamingActive: false,
    consecutiveContinues: 0,
    approvedCount: 0,
    lastActionLabel: '',
    lastResponseFingerprint: '',
    breakerState: BREAKER_STATES.CLOSED,
    breakerReason: '',
  };
}

// --- src/shared/dom-walker.mjs ---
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

function getClassStr(el) {
  if (!el) return '';
  const cn = el.className;
  if (typeof cn === 'string') return cn;
  if (cn && typeof cn.baseVal === 'string') return cn.baseVal;
  return typeof el.getAttribute === 'function' ? (el.getAttribute('class') || '') : '';
}

function isExcludedSubtreeNode(el) {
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

function isIconOrHiddenElement(el) {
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

function isButtonCandidateElement(el) {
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

function extractCleanButtonLabel(btn) {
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

function resolveClickableTarget(btn) {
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

function hasEditableTextInputsDeep(container) {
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

function extractFullTextDeep(container) {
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

function getParentAcrossShadow(node) {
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

function findAncestorAcrossShadow(startEl, predicate) {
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

function collectCandidateButtonsFast(root, out = []) {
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

function isElementVisibleAndEnabled(btn) {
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

// --- src/shared/matcher.mjs ---
const BLOCKED_EXACT_REGEX =
  /^(不允许|不允許|拒绝|拒絕|取消|关闭|關閉|删除|刪除|移除|清空|停止|暂停|暫停|接管|接管任务|接管任務|不，谢谢|不用了|管理|设置|設置|了解详情|了解更多|编辑|修改|修改方案|编辑方案|重命名|退出|注销|断开|斷開|撤销|撤銷|举报|don't allow|do not allow|never allow|disallow|deny|reject|cancel|close|delete|remove|clear|stop|pause|take over|take over task|no thanks|not now|manage|settings|learn more|edit|edit plan|modify plan|rename|sign out|log out|disconnect|unlink|revoke|report)$/i;

const NEGATIVE_SUBSTRING_REGEX =
  /(不允许|不允許|拒绝|拒絕|取消|关闭|關閉|删除|刪除|移除|清空|停止|暂停|暫停|接管|退出登录|断开|斷開|撤销|撤銷|举报|修改方案|编辑方案|don't\s*allow|do\s*not\s*allow|never\s*allow|\bdisallow\b|\bdeny\b|\breject\b|\bcancel\b|\bclose\b|\bdelete\b|\bremove\b|\bclear\b|\bstop\b|\bpause\b|take\s*over|sign\s*out|log\s*out|\brevoke\b|\bdisconnect\b|\bunlink\b|edit\s*plan|modify\s*plan)/i;

const DESTRUCTIVE_CONTEXT_REGEX =
  /(删除此对话|刪除對話|删除对话|删除聊天|删除活动记录|确认删除|确定删除|确定要删除|永久删除|永久移除|移除扩展|断开连接|退出账号|注销账号|举报内容|撤销权限|撤销访问|删除[^\n。！？]{0,18}(?:对话|聊天|文件|数据|账号|账户|项目|记录)|永久(?:删除|移除)[^\n。！？]{0,18}(?:数据|文件|对话|账号)?|撤销[^\n。！？]{0,18}(?:权限|令牌|密钥|访问|授权)|delete\s+(?:this\s+|your\s+|the\s+|all\s+)?(?:chat|conversation|activity|account|file|files|data|project|record)|permanently\s+(?:delete|remove)|are\s+you\s+sure\s+you\s+want\s+to\s+(?:delete|remove|revoke|unlink)|remove\s+extension|\bunlink\b[^.?!]{0,24}(?:account|drive|workspace|app)|\brevoke\b[^.?!]{0,28}(?:access|token|api|permission|key))/i;

const QUOTA_OR_FATAL_ERROR_REGEX =
  /(reached your limit|you've reached your|quota exceeded|rate limit exceeded|too many requests|try again later|已达到上限|已达使用上限|达到使用上限|配额已用尽|额度已用完|请求过于频繁|请稍后再试)/i;

const EXACT_GROUPS = Object.freeze({
  always: new Set([
    '始终允许',
    '始終允許',
    '总是允许',
    '總是允許',
    'always allow',
    'allow always',
  ]),
  session: new Set([
    '允许在此对话中使用',
    '允許在此對話中使用',
    '在此对话中允许',
    '在此對話中允許',
    '本次对话允许',
    '允许用于此对话',
    '仅在此次对话中允许',
    'allow for this chat',
    'allow in this chat',
    'allow for this session',
    'allow this chat',
  ]),
  once: new Set([
    '允许一次',
    '允許一次',
    '仅允许一次',
    '僅允許一次',
    'allow once',
    'allow this time',
    'allow one time',
  ]),
  allow: new Set([
    '允许',
    '允許',
    '授权',
    '授權',
    '批准',
    'allow',
    'authorize',
    'approve',
  ]),
  taskStart: new Set([
    '开始任务',
    '開始任務',
    '继续任务',
    '繼續任務',
    '恢复任务',
    '恢復任務',
    '执行任务',
    '執行任務',
    '执行操作',
    '运行任务',
    '开始研究',
    '開始研究',
    'start task',
    'continue task',
    'resume task',
    'run task',
    'execute task',
    'start research',
    'begin research',
  ]),
  taskConfirm: new Set([
    '确认并继续',
    '確認並繼續',
    '同意并继续',
    '同意並繼續',
    '我已了解并继续',
    '确认操作',
    '確認操作',
    '确认执行',
    '確認執行',
    'acknowledge & continue',
    'acknowledge and continue',
    'agree & continue',
    'agree and continue',
    'confirm & continue',
    'confirm and continue',
    'confirm action',
    'confirm execution',
    'proceed',
  ]),
  continueStream: new Set([
    '继续',
    '繼續',
    '继续生成',
    'continue',
    'continue generating',
    '↪ yes',
    '↪ 是',
    '↵ yes',
    '↵ 是',
  ]),
});

const DYNAMIC_ALLOW_REGEX_ZH =
  /^(始终允许|始終允許|总是允许|允许|允許|授权|授權|批准)\s*(gemini\s*|chrome\s*|agent\s*)?(访问|使用|操作|执行|运行|浏览|控制|读取|连接|打开|发送|创建|修改|调用).{0,20}$/i;

const DYNAMIC_ALLOW_REGEX_EN =
  /^(always allow|allow|authorize|approve)\s+(gemini|chrome|browser|agent|tool|mcp|access|this action|this task|this tool|to\s+\w+).{0,28}$/i;

const DISALLOWED_ROUTE_SEGMENT_REGEX =
  /(?:^|\/)(?:gems|extensions|settings|saved-info|sharing|updates|faq|policies)(?:\/|$)/i;

const ELIGIBLE_CHAT_ROUTE_REGEX =
  /^\/(?:u\/\d+\/?)?(?:$|app(?:\/|$)|harness(?:\/|$))/i;

function isEligibleChatRoute(pathname = '/app') {
  const clean = String(pathname || '').trim() || '/';
  if (DISALLOWED_ROUTE_SEGMENT_REGEX.test(clean)) return false;
  return ELIGIBLE_CHAT_ROUTE_REGEX.test(clean);
}

function detectQuotaOrFatalError(text = '') {
  if (!text) return null;
  const match = String(text).match(QUOTA_OR_FATAL_ERROR_REGEX);
  return match ? match[0] : null;
}

function getTierWeights(approvalTier) {
  if (approvalTier === 'session') {
    return { session: 100, once: 90, allow: 85, always: 70 };
  }
  if (approvalTier === 'once') {
    return { once: 100, allow: 95, session: 80, always: 70 };
  }
  return { always: 100, session: 90, once: 80, allow: 75 };
}

function scoreActionLabel(rawLabel, policyConfig = {}) {
  if (!rawLabel) return null;
  const trimmed = String(rawLabel).replace(/\s+/g, ' ').trim();
  if (!trimmed || trimmed.length > 48) return null;

  const norm = trimmed.toLowerCase();
  if (BLOCKED_EXACT_REGEX.test(norm) || NEGATIVE_SUBSTRING_REGEX.test(norm)) {
    return null;
  }

  const cfg = policyConfig.approvalTier ? policyConfig : normalizePolicyConfig(policyConfig);

  if (Array.isArray(cfg.customAllowLabels) && cfg.customAllowLabels.length > 0) {
    for (let i = 0; i < cfg.customAllowLabels.length; i++) {
      if (cfg.customAllowLabels[i].toLowerCase() === norm) {
        return { score: 120, tier: ACTION_TIERS.CUSTOM_ALLOW, matchedRule: 'custom' };
      }
    }
  }

  const weights = getTierWeights(cfg.approvalTier);

  if (EXACT_GROUPS.always.has(norm)) {
    return { score: weights.always, tier: ACTION_TIERS.PERMISSION_ALLOW, matchedRule: 'always' };
  }
  if (EXACT_GROUPS.session.has(norm)) {
    return { score: weights.session, tier: ACTION_TIERS.PERMISSION_ALLOW, matchedRule: 'session' };
  }
  if (EXACT_GROUPS.once.has(norm)) {
    return { score: weights.once, tier: ACTION_TIERS.PERMISSION_ALLOW, matchedRule: 'once' };
  }
  if (EXACT_GROUPS.allow.has(norm)) {
    return { score: weights.allow, tier: ACTION_TIERS.PERMISSION_ALLOW, matchedRule: 'allow' };
  }

  if (DYNAMIC_ALLOW_REGEX_ZH.test(trimmed) || DYNAMIC_ALLOW_REGEX_EN.test(norm)) {
    const isAlways =
      norm.includes('始终') ||
      norm.includes('始終') ||
      norm.includes('总是') ||
      norm.includes('always');
    return {
      score: (isAlways ? weights.always : weights.allow) - 2,
      tier: ACTION_TIERS.PERMISSION_ALLOW,
      matchedRule: 'dynamic_allow',
    };
  }

  if (cfg.autoAdvanceTask) {
    if (EXACT_GROUPS.taskStart.has(norm)) {
      return { score: 65, tier: ACTION_TIERS.TASK_ADVANCE, matchedRule: 'task_start' };
    }
    if (EXACT_GROUPS.taskConfirm.has(norm)) {
      return { score: 55, tier: ACTION_TIERS.TASK_ADVANCE, matchedRule: 'task_confirm' };
    }
  }

  if (cfg.autoClickContinue && EXACT_GROUPS.continueStream.has(norm)) {
    return { score: 50, tier: ACTION_TIERS.CONTINUE_STREAM, matchedRule: 'continue_stream' };
  }

  return null;
}

function isDialogContainer(el) {
  const tag = (el.tagName || '').toUpperCase();
  if (tag === 'MAT-MDC-DIALOG-CONTAINER' || tag === 'MD-DIALOG') return true;
  const role = typeof el.getAttribute === 'function' ? el.getAttribute('role') : null;
  if (role === 'dialog' || role === 'alertdialog' || role === 'menu') return true;
  const cls = getClassStr(el);
  return cls.includes('cdk-overlay-pane');
}

function isMainChatWorkspace(el) {
  const tag = (el.tagName || '').toUpperCase();
  if (tag === 'MAIN' || tag === 'CHAT-WINDOW' || tag === 'MODEL-RESPONSE') return true;
  const role = typeof el.getAttribute === 'function' ? el.getAttribute('role') : null;
  if (role === 'main') return true;
  const cls = getClassStr(el);
  return cls.includes('chat-container');
}

function isCardContainer(el) {
  const tag = (el.tagName || '').toUpperCase();
  if (tag === 'MODEL-RESPONSE' || tag === 'MAT-CARD') return true;
  if (typeof el.getAttribute === 'function' && el.getAttribute('data-message-id')) return true;
  const cls = getClassStr(el);
  return (
    cls.includes('mat-mdc-card') ||
    cls.includes('tool-confirmation-card') ||
    cls.includes('confirmation-card')
  );
}

function isSafeActionContext(btn, matchInfo, pathname = '/app') {
  if (!btn || !matchInfo) return false;
  if (!isEligibleChatRoute(pathname)) return false;

  // Guard 1: Verify no ancestor across Shadow DOM boundaries is an excluded container
  const excludedAncestor = findAncestorAcrossShadow(btn, isExcludedSubtreeNode);
  if (excludedAncestor) return false;

  // Guard 2: Dialog / overlay destructive check & deep editable input form check
  const dialog = findAncestorAcrossShadow(btn, isDialogContainer);
  if (dialog) {
    const dialogText = extractFullTextDeep(dialog);
    if (DESTRUCTIVE_CONTEXT_REGEX.test(dialogText)) return false;
    if (matchInfo.score < 70 && hasEditableTextInputsDeep(dialog)) return false;
    return true;
  }

  // Guard 3: Outside dialogs, must live inside main chat area
  const mainArea = findAncestorAcrossShadow(btn, isMainChatWorkspace);
  if (!mainArea) return false;

  // Guard 4: Enclosing card full-text destructive check & deep editable input guard
  const card = findAncestorAcrossShadow(btn, isCardContainer);
  if (card) {
    const cardText = extractFullTextDeep(card);
    if (DESTRUCTIVE_CONTEXT_REGEX.test(cardText)) return false;
    if (matchInfo.score < 70 && hasEditableTextInputsDeep(card)) return false;
  }

  return true;
}

function resolveActionGroupContainer(btn) {
  const group = findAncestorAcrossShadow(btn, (el) => {
    const tag = (el.tagName || '').toUpperCase();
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

function selectBestActions(root, policyConfig, tabState = null, nowMs = Date.now()) {
  const cfg = policyConfig?.approvalTier ? policyConfig : normalizePolicyConfig(policyConfig);
  const effectiveEnabled =
    tabState && typeof tabState.tabEnabledOverride === 'boolean'
      ? tabState.tabEnabledOverride
      : cfg.globalEnabled;

  if (!effectiveEnabled || !root) return [];

  const pathname = tabState?.routePath ?? '/app';
  if (!isEligibleChatRoute(pathname)) return [];

  const candidates = collectCandidateButtonsFast(root);
  const bestByGroup = new Map();

  for (let i = 0; i < candidates.length; i++) {
    const btn = candidates[i];

    // Cheap O(1) checks before label extraction or layout checks
    if (btn.disabled === true) continue;
    if (tabState?.initialHistoricalNodes?.has(btn)) {
      continue;
    }

    const label = extractCleanButtonLabel(btn);
    if (!label) continue;

    const matchInfo = scoreActionLabel(label, cfg);
    if (!matchInfo) continue;

    // Expensive visibility & ancestor checks only run on matched positive buttons
    if (!isElementVisibleAndEnabled(btn)) continue;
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
  for (const winner of bestByGroup.values()) {
    if (tabState?.clickedCooldownMap) {
      const lastClickedAt = tabState.clickedCooldownMap.get(winner.button);
      if (lastClickedAt !== undefined && nowMs - lastClickedAt < cfg.elementCooldownMs) {
        continue;
      }
    }
    results.push(winner);
  }
  return results;
}

// --- src/content/circuit-breaker.mjs ---
const STOP_ARIA_LABEL_REGEX = /^(stop|stop generating|停止|停止生成|停止回答)$/i;

function computeTextFingerprint(text) {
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

function isStreamingIndicatorPresent(root) {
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

function extractLatestResponseText(root) {
  if (!root) return '';
  let lastResponseEl = null;
  const stack = [root];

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

function evaluateCandidateWithBreaker({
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

function resetTabBreaker(tabState) {
  tabState.breakerState = BREAKER_STATES.CLOSED;
  tabState.breakerReason = '';
  tabState.consecutiveContinues = 0;
  tabState.lastResponseFingerprint = '';
  return tabState;
}

// --- src/content/click-dispatcher.mjs ---
/**
 * Framework-compatible human-like click sequence dispatcher.
 * Strictly CSP Trusted-Types safe (no raw HTML injection or dynamic code execution).
 */

function computeClickCenter(clickTarget) {
  if (!clickTarget || typeof clickTarget.getBoundingClientRect !== 'function') {
    return { clientX: 0, clientY: 0 };
  }
  const rect = clickTarget.getBoundingClientRect();
  if (!rect) return { clientX: 0, clientY: 0 };

  const left = Number.isFinite(rect.left) ? rect.left : Number.isFinite(rect.x) ? rect.x : 0;
  const top = Number.isFinite(rect.top) ? rect.top : Number.isFinite(rect.y) ? rect.y : 0;
  const width = Number.isFinite(rect.width) ? rect.width : 0;
  const height = Number.isFinite(rect.height) ? rect.height : 0;

  return {
    clientX: left + width / 2,
    clientY: top + height / 2,
  };
}

function createSyntheticEvent(win, type, { isPointer, clientX, clientY }) {
  const buttons = type === 'pointerdown' || type === 'mousedown' ? 1 : 0;
  const baseInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX,
    clientY,
    button: 0,
    buttons,
  };

  if (isPointer) {
    const pointerInit = {
      ...baseInit,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
    };
    if (win && typeof win.PointerEvent === 'function') {
      return new win.PointerEvent(type, pointerInit);
    }
    if (win && typeof win.MouseEvent === 'function') {
      return new win.MouseEvent(type, baseInit);
    }
    return { type, ...pointerInit };
  }

  if (win && typeof win.MouseEvent === 'function') {
    return new win.MouseEvent(type, baseInit);
  }
  return { type, ...baseInit };
}

function dispatchHumanClickSequence(
  clickTarget,
  sourceButton,
  {
    delayMs = 180,
    syncWhenZero = false,
    shouldAbort = null,
    timerApi = globalThis,
    win = globalThis.window,
    onDispatched,
  } = {}
) {
  const executeClick = () => {
    if (typeof shouldAbort === 'function' && shouldAbort()) return;
    if (!sourceButton || !clickTarget) return;
    if (
      sourceButton.isConnected === false ||
      sourceButton.disabled === true ||
      clickTarget.isConnected === false ||
      clickTarget.disabled === true
    ) {
      return;
    }

    try { clickTarget.focus?.({ preventScroll: true }); } catch {}
    const { clientX, clientY } = computeClickCenter(clickTarget);

    if (typeof clickTarget.dispatchEvent === 'function') {
      const sequence = [
        { type: 'pointerdown', isPointer: true },
        { type: 'mousedown', isPointer: false },
        { type: 'pointerup', isPointer: true },
        { type: 'mouseup', isPointer: false },
      ];
      for (let i = 0; i < sequence.length; i++) {
        const evt = createSyntheticEvent(win, sequence[i].type, {
          isPointer: sequence[i].isPointer,
          clientX,
          clientY,
        });
        clickTarget.dispatchEvent(evt);
      }
    }

    if (typeof clickTarget.click === 'function') {
      clickTarget.click();
    }

    if (typeof onDispatched === 'function') {
      onDispatched({ clickTarget, sourceButton });
    }
  };

  const effectiveDelay = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
  if (effectiveDelay === 0 && syncWhenZero) {
    executeClick();
    return null;
  }

  const schedule =
    timerApi && typeof timerApi.setTimeout === 'function'
      ? timerApi.setTimeout.bind(timerApi)
      : setTimeout;

  return schedule(executeClick, effectiveDelay);
}

// --- src/content/engine.mjs ---
const DEBOUNCE_MS = 120;
const PORT_RECONNECT_DELAY_MS = 60;
const APPROVAL_TIER_ORDER = ['always', 'session', 'once'];
const OBSERVER_OPTIONS = {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ['disabled', 'aria-disabled', 'hidden', 'class'],
};

function isHudNode(node) {
  if (!node || node.nodeType !== 1) return false;
  return Boolean(findAncestorAcrossShadow(node, (el) => el.id === 'gwap-hud-host'));
}

function createContentAutoPilot(env = {}) {
  const {
    document: doc = globalThis.document,
    window: win = globalThis.window,
    chrome = globalThis.chrome,
    navigator: nav = globalThis.navigator,
    location = win?.location || globalThis.location,
    timerApi = globalThis,
    initialPolicy,
    onStateChange,
  } = env;

  const getNow = () => (typeof timerApi?.now === 'function' ? timerApi.now() : Date.now());
  const setTimer = (fn, ms) =>
    timerApi && typeof timerApi.setTimeout === 'function'
      ? timerApi.setTimeout(fn, ms)
      : setTimeout(fn, ms);
  const clearTimer = (id) => {
    if (id === null || id === undefined) return;
    if (timerApi && typeof timerApi.clearTimeout === 'function') {
      timerApi.clearTimeout(id);
    } else {
      clearTimeout(id);
    }
  };

  const tabState = createTabSessionState(location?.pathname || '/app', getNow());
  let policy = normalizePolicyConfig(initialPolicy);

  let started = false;
  let webLockAcquired = false;
  let port = null;
  let isConnectingPort = false;
  let portRotateTimer = null;
  let portReconnectTimer = null;
  let debounceTimer = null;
  let deferTimer = null;
  const observers = [];
  const pendingClickTimers = new Set();

  function isEffectiveEnabled() {
    return typeof tabState.tabEnabledOverride === 'boolean'
      ? tabState.tabEnabledOverride
      : policy.globalEnabled;
  }

  function cancelPendingActionTimers() {
    clearTimer(debounceTimer);
    debounceTimer = null;
    clearTimer(deferTimer);
    deferTimer = null;

    for (const handle of pendingClickTimers) {
      clearTimer(handle);
    }
    pendingClickTimers.clear();
  }

  function getStateSnapshot() {
    return {
      sessionId: tabState.sessionId,
      routePath: tabState.routePath,
      tabEnabledOverride: tabState.tabEnabledOverride,
      effectiveEnabled: isEffectiveEnabled(),
      approvalTier: policy.approvalTier,
      breakerState: tabState.breakerState,
      breakerReason: tabState.breakerReason,
      approvedCount: tabState.approvedCount,
      consecutiveContinues: tabState.consecutiveContinues,
      lastActionLabel: tabState.lastActionLabel,
      lastDomMutationAt: tabState.lastDomMutationAt,
      isStreamingActive: tabState.isStreamingActive,
    };
  }

  function emitState() {
    const snap = getStateSnapshot();
    if (typeof onStateChange === 'function') {
      onStateChange(snap);
    }
    sendPortMessage({ type: MSG_TYPES.TAB_TELEMETRY, payload: snap });
  }

  function sendPortMessage(msg) {
    if (!port && started && !isConnectingPort) {
      connectPort();
    }
    if (!port || typeof port.postMessage !== 'function') return false;
    try {
      port.postMessage(msg);
      return true;
    } catch {
      port = null;
      return false;
    }
  }

  function handlePortMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === MSG_TYPES.WAKE_TICK || msg.type === MSG_TYPES.PING) {
      scanNow();
    } else if (msg.type === MSG_TYPES.RESET_TAB_BREAKER) {
      resetBreaker();
    } else if (msg.type === MSG_TYPES.SET_TAB_OVERRIDE) {
      const next = typeof msg.enabled === 'boolean' ? msg.enabled : null;
      setTabOverride(next);
    }
  }

  function disconnectPort() {
    clearTimer(portRotateTimer);
    portRotateTimer = null;
    clearTimer(portReconnectTimer);
    portReconnectTimer = null;
    if (port) {
      const toClose = port;
      port = null;
      try {
        toClose.disconnect?.();
      } catch {
        // ignore
      }
    }
  }

  function schedulePortReconnect() {
    if (!started || port !== null || portReconnectTimer !== null) return;
    portReconnectTimer = setTimer(() => {
      portReconnectTimer = null;
      if (started && !port) {
        connectPort();
      }
    }, PORT_RECONNECT_DELAY_MS);
  }

  function connectPort() {
    if (isConnectingPort) return;
    clearTimer(portRotateTimer);
    portRotateTimer = null;
    clearTimer(portReconnectTimer);
    portReconnectTimer = null;

    const prevPort = port;
    if (!chrome?.runtime || typeof chrome.runtime.connect !== 'function') {
      disconnectPort();
      return;
    }

    isConnectingPort = true;
    try {
      const nextPort = chrome.runtime.connect({ name: PORT_NAME_KEEPALIVE });
      if (!nextPort) {
        isConnectingPort = false;
        return;
      }
      port = nextPort;
      if (prevPort && prevPort !== nextPort) {
        try {
          prevPort.disconnect?.();
        } catch {
          // ignore
        }
      }
      if (port.onMessage && typeof port.onMessage.addListener === 'function') {
        port.onMessage.addListener(handlePortMessage);
      }
      if (port.onDisconnect && typeof port.onDisconnect.addListener === 'function') {
        port.onDisconnect.addListener(() => {
          if (port === nextPort) {
            port = null;
            if (started) {
              schedulePortReconnect();
            }
          }
        });
      }
      isConnectingPort = false;

      sendPortMessage({
        type: MSG_TYPES.TAB_READY,
        payload: getStateSnapshot(),
      });
      portRotateTimer = setTimer(() => {
        if (started) connectPort();
      }, PORT_ROTATE_INTERVAL_MS);
    } catch {
      isConnectingPort = false;
      port = null;
      if (started) {
        schedulePortReconnect();
      }
    }
  }

  async function acquireWebLock() {
    if (webLockAcquired) return;
    if (!nav?.locks || typeof nav.locks.request !== 'function') return;
    webLockAcquired = true;
    try {
      await nav.locks.request(
        `gwap-keepalive-${tabState.sessionId}`,
        () => new Promise(() => {})
      );
    } catch {
      webLockAcquired = false;
    }
  }

  function captureInitialHistoricalChips() {
    const root = doc?.body;
    if (!root) return;
    const candidates = collectCandidateButtonsFast(root);
    for (let i = 0; i < candidates.length; i++) {
      const btn = candidates[i];
      const label = extractCleanButtonLabel(btn);
      if (!label) continue;
      const match = scoreActionLabel(label, policy);
      if (match && match.tier === ACTION_TIERS.CONTINUE_STREAM) {
        tabState.initialHistoricalNodes.add(btn);
      }
    }
  }

  function handleRouteTransition(nextPathname) {
    const cleanNext = String(nextPathname || '/app');
    if (cleanNext === tabState.routePath) return;

    cancelPendingActionTimers();
    tabState.routePath = cleanNext;
    tabState.consecutiveContinues = 0;
    tabState.lastResponseFingerprint = '';
    tabState.isStreamingActive = false;
    if (
      tabState.breakerState === BREAKER_STATES.TRIPPED_CAP ||
      tabState.breakerState === BREAKER_STATES.TRIPPED_STAGNANT
    ) {
      tabState.breakerState = BREAKER_STATES.CLOSED;
      tabState.breakerReason = '';
    }
    captureInitialHistoricalChips();
    emitState();
  }

  function scheduleDebouncedScan() {
    if (!started || !isEffectiveEnabled()) return;

    if (doc?.hidden === true) {
      sendPortMessage({
        type: MSG_TYPES.SCHEDULE_TICK,
        delayMs: DEBOUNCE_MS,
        sessionId: tabState.sessionId,
        reason: 'hidden_mutation',
      });
    }

    if (debounceTimer !== null) return;
    debounceTimer = setTimer(() => {
      debounceTimer = null;
      if (started) scanNow();
    }, DEBOUNCE_MS);
  }

  function handleMutations(mutations) {
    if (!started) return;
    let hasContentMutation = false;

    if (Array.isArray(mutations)) {
      for (let i = 0; i < mutations.length; i++) {
        const m = mutations[i];
        if (!m) continue;
        if (m.target && isHudNode(m.target)) continue;
        hasContentMutation = true;

        if (m.addedNodes && m.addedNodes.length > 0) {
          for (let j = 0; j < m.addedNodes.length; j++) {
            const added = m.addedNodes[j];
            if (added && added.nodeType === 1 && !isHudNode(added)) {
              attachShadowObserversRecursive(added);
            }
          }
        }
        if (m.target && m.target.nodeType === 1 && m.target.shadowRoot) {
          attachShadowObserversRecursive(m.target);
        }
      }
    } else {
      hasContentMutation = true;
    }

    if (!hasContentMutation) return;

    tabState.lastDomMutationAt = getNow();
    if (location?.pathname && location.pathname !== tabState.routePath) {
      handleRouteTransition(location.pathname);
    }
    scheduleDebouncedScan();
  }

  function getMutationObserverCtor() {
    return win?.MutationObserver || globalThis.MutationObserver || null;
  }

  function attachObserverToTarget(target) {
    const ObserverCtor = getMutationObserverCtor();
    if (!ObserverCtor || !target) return null;
    try {
      const obs = new ObserverCtor(handleMutations);
      obs.observe(target, OBSERVER_OPTIONS);
      observers.push(obs);
      return obs;
    } catch {
      return null;
    }
  }

  function attachShadowObserversRecursive(root) {
    if (!root) return;
    const stack = [root];

    while (stack.length > 0) {
      const node = stack.pop();
      if (!node) continue;

      if (node.nodeType === 1) {
        if (node.id === 'gwap-hud-host') continue;
        if (node.shadowRoot && !tabState.observedShadowRoots.has(node.shadowRoot)) {
          tabState.observedShadowRoots.add(node.shadowRoot);
          attachObserverToTarget(node.shadowRoot);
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
  }

  function scheduleDeferTick(delayMs, reason) {
    const safeDelay = Number.isFinite(delayMs) && delayMs > 0 ? Math.round(delayMs) : policy.settleWindowMs;
    sendPortMessage({
      type: MSG_TYPES.SCHEDULE_TICK,
      delayMs: safeDelay,
      sessionId: tabState.sessionId,
      reason,
    });

    if (deferTimer !== null) {
      clearTimer(deferTimer);
      deferTimer = null;
    }
    deferTimer = setTimer(() => {
      deferTimer = null;
      if (started) scanNow();
    }, safeDelay);
  }

  function scanNow() {
    clearTimer(deferTimer);
    deferTimer = null;

    if (location?.pathname && location.pathname !== tabState.routePath) {
      handleRouteTransition(location.pathname);
    }

    if (!port && started && !isConnectingPort) {
      connectPort();
    }

    if (!isEffectiveEnabled()) {
      return { executed: 0, deferred: 0, tripped: false, blocked: true, actionsCount: 0 };
    }

    if (tabState.breakerState !== BREAKER_STATES.CLOSED) {
      emitState();
      return { executed: 0, deferred: 0, tripped: false, blocked: true, actionsCount: 0 };
    }

    const root = doc?.body;
    if (!root) {
      return { executed: 0, deferred: 0, tripped: false, blocked: false, actionsCount: 0 };
    }

    const nowMs = getNow();
    const actions = selectBestActions(root, policy, tabState, nowMs);
    let executed = 0;
    let deferred = 0;
    let tripped = false;

    for (let i = 0; i < actions.length; i++) {
      const candidate = actions[i];
      const evalResult = evaluateCandidateWithBreaker({
        root,
        candidate,
        policyConfig: policy,
        tabState,
        nowMs: getNow(),
      });

      if (evalResult.decision === 'BLOCKED_BREAKER') {
        break;
      }

      if (evalResult.decision === 'TRIPPED') {
        tripped = true;
        emitState();
        break;
      }

      if (evalResult.decision === 'DEFER') {
        deferred += 1;
        tabState.isStreamingActive = evalResult.reason === 'streaming_active';
        scheduleDeferTick(evalResult.delayMs, evalResult.reason);
        continue;
      }

      if (evalResult.decision === 'EXECUTE_NOW') {
        tabState.isStreamingActive = false;
        tabState.clickedCooldownMap.set(candidate.button, getNow());
        executed += 1;

        const isHiddenTab = doc?.hidden === true;
        let handle = null;
        handle = dispatchHumanClickSequence(candidate.clickTarget, candidate.button, {
          delayMs: isHiddenTab ? 0 : policy.clickDelayMs,
          syncWhenZero: isHiddenTab,
          shouldAbort: () => !started || !isEffectiveEnabled(),
          timerApi,
          win,
          onDispatched: () => {
            if (handle !== null) {
              pendingClickTimers.delete(handle);
            }
            tabState.clickedCooldownMap.set(candidate.button, getNow());
            tabState.approvedCount += 1;
            tabState.lastActionLabel = candidate.label;
            if (candidate.tier === ACTION_TIERS.CONTINUE_STREAM) {
              tabState.consecutiveContinues += 1;
              if (evalResult.responseFingerprint) {
                tabState.lastResponseFingerprint = evalResult.responseFingerprint;
              }
            }
            emitState();
          },
        });
        if (handle !== null) {
          pendingClickTimers.add(handle);
        }
      }
    }

    return { executed, deferred, tripped, blocked: false, actionsCount: actions.length };
  }

  function start() {
    if (started) return;
    started = true;
    tabState.routePath = location?.pathname || tabState.routePath;

    captureInitialHistoricalChips();
    acquireWebLock();
    connectPort();

    if (doc?.body) {
      attachObserverToTarget(doc.body);
      attachShadowObserversRecursive(doc.body);
    }

    emitState();
    scanNow();
  }

  function stop() {
    if (!started) return;
    started = false;

    cancelPendingActionTimers();

    while (observers.length > 0) {
      const obs = observers.pop();
      try {
        obs?.disconnect?.();
      } catch {
        // ignore
      }
    }

    disconnectPort();
  }

  function updatePolicy(nextPolicy) {
    policy = normalizePolicyConfig(nextPolicy);
    if (!isEffectiveEnabled()) {
      cancelPendingActionTimers();
    }
    emitState();
    if (started && isEffectiveEnabled()) scanNow();
  }

  function setTabOverride(enabledOrNull) {
    tabState.tabEnabledOverride = typeof enabledOrNull === 'boolean' ? enabledOrNull : null;
    if (!isEffectiveEnabled()) {
      cancelPendingActionTimers();
    }
    emitState();
    if (started && isEffectiveEnabled()) scanNow();
  }

  function cycleApprovalTier() {
    const idx = APPROVAL_TIER_ORDER.indexOf(policy.approvalTier);
    const nextTier = APPROVAL_TIER_ORDER[(idx + 1) % APPROVAL_TIER_ORDER.length];
    policy = normalizePolicyConfig({ ...policy, approvalTier: nextTier });
    emitState();
    return nextTier;
  }

  function resetBreaker() {
    resetTabBreaker(tabState);
    emitState();
    if (started && isEffectiveEnabled()) scanNow();
  }

  function notifyUserPromptSubmitted() {
    tabState.consecutiveContinues = 0;
    tabState.lastResponseFingerprint = '';
    if (
      tabState.breakerState === BREAKER_STATES.TRIPPED_CAP ||
      tabState.breakerState === BREAKER_STATES.TRIPPED_STAGNANT
    ) {
      tabState.breakerState = BREAKER_STATES.CLOSED;
      tabState.breakerReason = '';
    }
    emitState();
  }

  return {
    start,
    stop,
    scanNow,
    updatePolicy,
    setTabOverride,
    cycleApprovalTier,
    resetBreaker,
    notifyUserPromptSubmitted,
    notifyRouteChanged: handleRouteTransition,
    getStateSnapshot,
  };
}

// --- src/content/hud.mjs ---
const HUD_HOST_ID = 'gwap-hud-host';
const DRAG_DEADZONE_PX = 4;

const TIER_LABELS = Object.freeze({
  always: '始终',
  session: '会话',
  once: '单次',
});

const BREAKER_LABELS = Object.freeze({
  [BREAKER_STATES.TRIPPED_QUOTA]: '额度上限',
  [BREAKER_STATES.TRIPPED_STAGNANT]: '响应停滞',
  [BREAKER_STATES.TRIPPED_CAP]: '次数上限',
});

const HUD_STYLES = `
:host {
  all: initial;
  position: fixed;
  right: 18px;
  bottom: 18px;
  z-index: 2147483640;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  user-select: none;
  -webkit-user-select: none;
}
.gwap-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 7px 12px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  color: #f8fafc;
  background: rgba(15, 23, 42, 0.82);
  border: 1px solid rgba(148, 163, 184, 0.28);
  box-shadow: 0 8px 24px rgba(15, 23, 42, 0.28);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  cursor: pointer;
  touch-action: none;
  white-space: nowrap;
  transition: transform 0.12s ease, background 0.15s ease, border-color 0.15s ease;
}
.gwap-pill:hover {
  background: rgba(15, 23, 42, 0.92);
  border-color: rgba(148, 163, 184, 0.48);
}
.gwap-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
  background: #22c55e;
  box-shadow: 0 0 8px rgba(34, 197, 94, 0.65);
}
.gwap-pill[data-state="paused"] .gwap-dot {
  background: #94a3b8;
  box-shadow: none;
}
.gwap-pill[data-state="tripped"] {
  border-color: rgba(239, 68, 68, 0.55);
  background: rgba(69, 10, 10, 0.88);
}
.gwap-pill[data-state="tripped"] .gwap-dot {
  background: #ef4444;
  box-shadow: 0 0 8px rgba(239, 68, 68, 0.75);
}
.gwap-label {
  letter-spacing: 0.01em;
}
.gwap-reset {
  display: none;
  padding: 2px 6px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  color: #fecaca;
  background: rgba(239, 68, 68, 0.25);
  border: 1px solid rgba(248, 113, 113, 0.45);
}
.gwap-pill[data-state="tripped"] .gwap-reset {
  display: inline-block;
}
`.trim();

function formatHudState(state = {}) {
  const breakerState = state.breakerState || BREAKER_STATES.CLOSED;
  const isTripped = breakerState !== BREAKER_STATES.CLOSED;
  const effectiveEnabled = state.effectiveEnabled !== false;
  const tier = state.approvalTier || 'always';
  const tierText = TIER_LABELS[tier] || tier;
  const count = Number.isFinite(Number(state.approvedCount)) ? Number(state.approvedCount) : 0;

  if (isTripped) {
    const reason = BREAKER_LABELS[breakerState] || state.breakerReason || '异常';
    return {
      visualState: 'tripped',
      label: `已熔断: ${reason}`,
      isTripped: true,
    };
  }

  if (!effectiveEnabled) {
    return {
      visualState: 'paused',
      label: count > 0 ? `已暂停 · ${count}` : '已暂停',
      isTripped: false,
    };
  }

  return {
    visualState: 'running',
    label: `自动推进 [${tierText}] · ${count}`,
    isTripped: false,
  };
}

function createInPageHud({
  document: doc = globalThis.document,
  window: win = globalThis.window,
  onToggleEnabled,
  onCycleTier,
  onResetBreaker,
} = {}) {
  let host = null;
  let shadowRoot = null;
  let styleEl = null;
  let pill = null;
  let dot = null;
  let label = null;
  let resetBadge = null;
  let mounted = false;

  let currentState = {
    effectiveEnabled: true,
    approvalTier: 'always',
    breakerState: BREAKER_STATES.CLOSED,
    breakerReason: '',
    approvedCount: 0,
    showInPageHud: true,
  };

  let dragging = false;
  let moved = false;
  let activePointerId = null;
  let startX = 0;
  let startY = 0;
  let startLeft = 0;
  let startTop = 0;

  const getViewport = () => ({
    width: Number.isFinite(win?.innerWidth) && win.innerWidth > 0 ? win.innerWidth : 1280,
    height: Number.isFinite(win?.innerHeight) && win.innerHeight > 0 ? win.innerHeight : 720,
  });

  const clampPosition = (left, top) => {
    const vp = getViewport();
    const rect = host && typeof host.getBoundingClientRect === 'function'
      ? host.getBoundingClientRect()
      : { width: 160, height: 32 };
    const width = Number.isFinite(rect?.width) && rect.width > 0 ? rect.width : 160;
    const height = Number.isFinite(rect?.height) && rect.height > 0 ? rect.height : 32;
    const maxLeft = Math.max(0, vp.width - width);
    const maxTop = Math.max(0, vp.height - height);
    return {
      left: Math.min(maxLeft, Math.max(0, Math.round(left))),
      top: Math.min(maxTop, Math.max(0, Math.round(top))),
    };
  };

  const applyVisibility = () => {
    if (!host?.style) return;
    host.style.display = currentState.showInPageHud === false ? 'none' : '';
  };

  const render = () => {
    if (!mounted || !pill || !label || !resetBadge) return;
    const formatted = formatHudState(currentState);
    if (typeof pill.setAttribute === 'function') {
      pill.setAttribute('data-state', formatted.visualState);
    }
    label.textContent = formatted.label;
    resetBadge.textContent = '重置';
    if (resetBadge.style) {
      resetBadge.style.display = formatted.isTripped ? 'inline-block' : 'none';
    }
    applyVisibility();
  };

  const onPointerMove = (e) => {
    if (!dragging) return;
    if (activePointerId !== null && e?.pointerId !== undefined && e.pointerId !== activePointerId) {
      return;
    }
    const clientX = Number(e?.clientX ?? 0);
    const clientY = Number(e?.clientY ?? 0);
    const dx = clientX - startX;
    const dy = clientY - startY;
    const distance = Math.hypot(dx, dy);

    if (distance >= DRAG_DEADZONE_PX) {
      moved = true;
    }
    if (moved && host?.style) {
      const clamped = clampPosition(startLeft + dx, startTop + dy);
      host.style.left = `${clamped.left}px`;
      host.style.top = `${clamped.top}px`;
      host.style.right = 'auto';
      host.style.bottom = 'auto';
    }
  };

  const detachDragListeners = () => {
    const target = win || doc;
    if (!target || typeof target.removeEventListener !== 'function') return;
    target.removeEventListener('pointermove', onPointerMove);
    target.removeEventListener('pointerup', onPointerUp);
    target.removeEventListener('pointercancel', onPointerUp);
  };

  const onPointerUp = (e) => {
    if (!dragging) return;
    if (activePointerId !== null && e?.pointerId !== undefined && e.pointerId !== activePointerId) {
      return;
    }
    const wasMoved = moved;
    dragging = false;
    moved = false;
    activePointerId = null;
    detachDragListeners();

    if (!wasMoved) {
      const isTripped = (currentState.breakerState || BREAKER_STATES.CLOSED) !== BREAKER_STATES.CLOSED;
      if (isTripped) {
        if (typeof onResetBreaker === 'function') onResetBreaker();
      } else if (typeof onToggleEnabled === 'function') {
        onToggleEnabled();
      }
    }
  };

  const onPointerDown = (e) => {
    if (typeof e?.button === 'number' && e.button !== 0) return;
    dragging = true;
    moved = false;
    activePointerId = e?.pointerId ?? null;
    startX = Number(e?.clientX ?? 0);
    startY = Number(e?.clientY ?? 0);

    const rect = host && typeof host.getBoundingClientRect === 'function'
      ? host.getBoundingClientRect()
      : null;
    const vp = getViewport();
    startLeft = Number.isFinite(rect?.left) ? rect.left : Math.max(0, vp.width - 178);
    startTop = Number.isFinite(rect?.top) ? rect.top : Math.max(0, vp.height - 50);

    const target = win || doc;
    if (target && typeof target.addEventListener === 'function') {
      target.addEventListener('pointermove', onPointerMove);
      target.addEventListener('pointerup', onPointerUp);
      target.addEventListener('pointercancel', onPointerUp);
    }
  };

  const onContextMenu = (e) => {
    e?.preventDefault?.();
    e?.stopPropagation?.();
    if (typeof onCycleTier === 'function') {
      onCycleTier();
    }
  };

  function mount() {
    if (mounted) return host;
    if (!doc?.body || typeof doc.createElement !== 'function') return null;

    host = doc.createElement('div');
    host.id = HUD_HOST_ID;
    if (host.style) {
      host.style.position = 'fixed';
      host.style.right = '18px';
      host.style.bottom = '18px';
      host.style.zIndex = '2147483640';
    }

    shadowRoot = typeof host.attachShadow === 'function' ? host.attachShadow({ mode: 'open' }) : host;

    styleEl = doc.createElement('style');
    styleEl.textContent = HUD_STYLES;

    pill = doc.createElement('div');
    pill.className = 'gwap-pill';
    if (typeof pill.setAttribute === 'function') {
      pill.setAttribute('role', 'button');
      pill.setAttribute('tabindex', '0');
      pill.setAttribute('title', '左键暂停/恢复 · 右键切换授权级别 · 拖动调整位置');
    }

    dot = doc.createElement('span');
    dot.className = 'gwap-dot';

    label = doc.createElement('span');
    label.className = 'gwap-label';

    resetBadge = doc.createElement('span');
    resetBadge.className = 'gwap-reset';
    resetBadge.textContent = '重置';

    pill.appendChild(dot);
    pill.appendChild(label);
    pill.appendChild(resetBadge);

    shadowRoot.appendChild(styleEl);
    shadowRoot.appendChild(pill);

    pill.addEventListener?.('pointerdown', onPointerDown);
    pill.addEventListener?.('contextmenu', onContextMenu);

    doc.body.appendChild(host);
    mounted = true;
    render();
    return host;
  }

  function update(nextState = {}) {
    currentState = {
      ...currentState,
      ...(nextState && typeof nextState === 'object' ? nextState : {}),
    };
    render();
  }

  function destroy() {
    detachDragListeners();
    if (pill && typeof pill.removeEventListener === 'function') {
      pill.removeEventListener('pointerdown', onPointerDown);
      pill.removeEventListener('contextmenu', onContextMenu);
    }
    if (host) {
      if (typeof host.remove === 'function') {
        host.remove();
      } else if (host.parentNode && typeof host.parentNode.removeChild === 'function') {
        host.parentNode.removeChild(host);
      }
    }
    host = null;
    shadowRoot = null;
    styleEl = null;
    pill = null;
    dot = null;
    label = null;
    resetBadge = null;
    mounted = false;
  }

  function getNodeCount() {
    if (!mounted || !host) return 0;
    let count = 1; // host element
    const root = shadowRoot === host ? null : shadowRoot;
    if (root) {
      if (typeof root.querySelectorAll === 'function') {
        count += root.querySelectorAll('*').length;
      } else if (root.children) {
        const stack = Array.from(root.children);
        while (stack.length > 0) {
          const n = stack.pop();
          if (!n) continue;
          count += 1;
          if (n.children && n.children.length > 0) {
            for (let i = 0; i < n.children.length; i++) {
              stack.push(n.children[i]);
            }
          }
        }
      }
    }
    return count;
  }

  return {
    mount,
    update,
    destroy,
    getNodeCount,
  };
}

// --- src/content/index.mjs ---
function bootContentScript(globalEnv = globalThis) {
  const { window: win, document: doc, chrome, navigator: nav, location } = globalEnv;
  if (!win || !doc || !chrome?.runtime?.id) {
    return null;
  }

  // Idempotency guard so chrome.scripting.executeScript onInstalled never double-mounts
  if (win.__GWAP_BOOTED__) {
    return win.__GWAP_BOOTED__;
  }

  let engine = null;
  let hud = null;
  let currentPolicy = normalizePolicyConfig();
  let lastPathname = location?.pathname || '/app';

  const persistTier = async (nextTier) => {
    currentPolicy = normalizePolicyConfig({ ...currentPolicy, approvalTier: nextTier });
    if (chrome?.storage?.local && typeof chrome.storage.local.set === 'function') {
      try {
        await chrome.storage.local.set({ [STORAGE_KEY_POLICY]: currentPolicy });
      } catch {
        // Ignore storage write errors in restricted contexts
      }
    }
  };

  const syncHudFromEngine = () => {
    if (!hud) return;
    const snap = engine ? engine.getStateSnapshot() : {};
    hud.update({ ...snap, showInPageHud: currentPolicy.showInPageHud });
  };

  hud = createInPageHud({
    document: doc,
    window: win,
    onToggleEnabled: () => {
      if (!engine) return;
      const snap = engine.getStateSnapshot();
      engine.setTabOverride(!snap.effectiveEnabled);
    },
    onCycleTier: () => {
      if (!engine) return;
      const nextTier = engine.cycleApprovalTier();
      void persistTier(nextTier);
      syncHudFromEngine();
    },
    onResetBreaker: () => {
      if (!engine) return;
      engine.resetBreaker();
    },
  });

  const startWithPolicy = (rawPolicy) => {
    if (engine) return;
    currentPolicy = normalizePolicyConfig(rawPolicy);
    hud.mount();
    engine = createContentAutoPilot({
      document: doc,
      window: win,
      chrome,
      navigator: nav,
      location: location || win.location,
      initialPolicy: currentPolicy,
      onStateChange: (snap) => {
        hud.update({ ...snap, showInPageHud: currentPolicy.showInPageHud });
      },
    });
    engine.start();
    syncHudFromEngine();
  };

  const initFromStorage = async () => {
    if (!chrome?.storage?.local || typeof chrome.storage.local.get !== 'function') {
      startWithPolicy(undefined);
      return;
    }
    try {
      if (chrome.storage.local.get.length >= 2) {
        const items = await new Promise((resolve) => {
          chrome.storage.local.get([STORAGE_KEY_POLICY], resolve);
        });
        startWithPolicy(items?.[STORAGE_KEY_POLICY]);
      } else {
        const items = await chrome.storage.local.get([STORAGE_KEY_POLICY]);
        startWithPolicy(items?.[STORAGE_KEY_POLICY]);
      }
    } catch {
      startWithPolicy(undefined);
    }
  };

  void initFromStorage();

  if (chrome?.storage?.onChanged && typeof chrome.storage.onChanged.addListener === 'function') {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local' || !changes?.[STORAGE_KEY_POLICY]) return;
      currentPolicy = normalizePolicyConfig(changes[STORAGE_KEY_POLICY].newValue);
      if (engine) {
        engine.updatePolicy(currentPolicy);
      }
      syncHudFromEngine();
    });
  }

  const handleRouteCheck = () => {
    const nextPathname = (location || win.location)?.pathname || '/app';
    if (nextPathname !== lastPathname) {
      lastPathname = nextPathname;
      if (engine) {
        engine.scanNow();
      }
    }
  };

  if (typeof win.addEventListener === 'function') {
    win.addEventListener('popstate', handleRouteCheck);
  }

  const instance = {
    getEngine: () => engine,
    getHud: () => hud,
  };
  win.__GWAP_BOOTED__ = instance;
  return instance;
}

if (globalThis.window && globalThis.document && globalThis.chrome?.runtime?.id) {
  bootContentScript(globalThis);
}
})();
