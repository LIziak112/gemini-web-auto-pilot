import { ACTION_TIERS, normalizePolicyConfig } from './contracts.mjs';
import {
  collectCandidateButtonsFast,
  extractCleanButtonLabel,
  extractFullTextDeep,
  findAncestorAcrossShadow,
  getClassStr,
  hasEditableTextInputsDeep,
  isElementVisibleAndEnabled,
  isExcludedSubtreeNode,
  resolveClickableTarget,
} from './dom-walker.mjs';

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

export function isEligibleChatRoute(pathname = '/app') {
  const clean = String(pathname || '').trim() || '/';
  if (DISALLOWED_ROUTE_SEGMENT_REGEX.test(clean)) return false;
  return ELIGIBLE_CHAT_ROUTE_REGEX.test(clean);
}

export function detectQuotaOrFatalError(text = '') {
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

export function scoreActionLabel(rawLabel, policyConfig = {}) {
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

export function isSafeActionContext(btn, matchInfo, pathname = '/app') {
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

export function resolveActionGroupContainer(btn) {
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

export function selectBestActions(root, policyConfig, tabState = null, nowMs = Date.now()) {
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
