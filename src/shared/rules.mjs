import { ACTION_TIERS, normalizePolicyConfig } from './contracts.mjs';

export function normalizeTypographicText(raw = '') {
  return String(raw ?? '')
    .replace(/[\u2018\u2019\u2032\uFF07]/g, "'")
    .replace(/[\u201C\u201D\uFF02]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

const BLOCKED_EXACT_REGEX =
  /^(不允许|不允許|永不允许|永不允許|拒绝|拒絕|取消|关闭|關閉|删除|刪除|移除|清空|停止|暂停|暫停|接管|接手|人工接管|人工干预|人工干預|接管任务|接管任務|不，谢谢|不,谢谢|不用了|管理|设置|設置|設定|了解详情|了解更多|编辑|編輯|修改|修改方案|编辑方案|編輯方案|重命名|退出|登出|注销|註銷|断开|斷開|撤销|撤銷|举报|舉報|don't allow|do not allow|never allow|disallow|deny|reject|cancel|close|delete|remove|clear|stop|pause|take over|take control|take over task|no thanks|not now|manage|settings|learn more|edit|edit plan|modify plan|rename|sign out|log out|disconnect|unlink|revoke|report)$/i;

const NEGATIVE_SUBSTRING_REGEX =
  /(不允许|不允許|拒绝|拒絕|取消|关闭|關閉|删除|刪除|移除|清空|停止|暂停|暫停|接管|接手|人工干预|人工干預|退出登录|登出|断开|斷開|撤销|撤銷|举报|舉報|修改方案|编辑方案|編輯方案|放弃更改|放棄變更|销毁|銷毀|don't\s*allow|do\s*not\s*allow|never\s*allow|\bdisallow\b|\bdeny\b|\breject\b|\bcancel\b|\bclose\b|\bdelete\b|\bremove\b|\bclear\b|\bdrop\b|\bdestroy\b|\boverwrite\b|\bdiscard\b|\bstop\b|\bpause\b|take\s*(?:over|control)|sign\s*out|log\s*out|\brevoke\b|\bdisconnect\b|\bunlink\b|edit\s*plan|modify\s*plan)/i;

const SENSITIVE_DYNAMIC_ALLOW_REGEX =
  /(麦克风|麥克風|摄像头|攝影機|相機|位置信息|位置資訊|地理位置|剪贴板|剪貼簿|系统设置|系統設定|付款|支付|扣费|扣費|购买|購買|订阅服务|訂閱服務|(?:发送|傳送|开启|開啟)通知|(?:浏览器|瀏覽器)通知|通讯录|通訊錄|联系人|聯絡人|(?:共享|分享|录制|錄製)(?:您的)?(?:屏幕|螢幕|画面|畫面)|\bmicrophone\b|\bcamera\b|\bwebcam\b|\bgeolocation\b|(?:access(?:\s+to)?|use|share|track)\s+(?:your\s+|my\s+|device\s+)?location\b|\bclipboard\b|(?:access|read|sync)\s+(?:your\s+|my\s+|google\s+)?contacts\b|(?:share|record|capture)\s+(?:your\s+|my\s+|entire\s+)?screen\b|(?:send|show|push|enable|desktop|browser)\s+notifications?\b|notifications?\s+permission|\bpay(?:ment)?\b|\bpurchase\b|\bbilling\b|\bsubscribe\b)/i;

const DESTRUCTIVE_ZH_REGEX =
  /(?<!不会|不會|未|没有|沒有|无需|無需)(?:删除此对话|刪除此對話|刪除對話|删除对话|删除聊天|刪除聊天|删除活动记录|刪除活動記錄|确认删除|確認刪除|确定删除|確定刪除|确定要删除|確定要刪除|永久删除|永久刪除|永久移除|移除扩展|移除擴充功能|断开连接|斷開連線|退出账号|退出帳號|注销账号|註銷帳號|举报内容|舉報內容|撤销权限|撤銷權限|撤销访问|撤銷存取|(?:删除|刪除|清空|销毁|銷毀)[^\n。！？，,()（）]{0,18}(?:此|该|該|本|所有|全部)?(?:对话|對話|聊天|文件|檔案|数据|資料|账号|帳號|账户|帳戶|项目|項目|记录|記錄|历史|歷史|仓库|儲存庫|数据库|資料庫)|永久(?:删除|刪除|移除)[^\n。！？]{0,18}(?:数据|資料|文件|檔案|对话|對話|账号|帳號)?|(?:覆盖|覆寫)(?:现有|現有|本地|远程|遠端|已存在)(?:的)?(?:文件|檔案|数据|資料|分支|代码|程式碼)|(?:放弃|放棄|丢弃|丟棄)(?:未保存的?|所有)?(?:更改|變更|修改)|(?:撤销|撤銷)[^\n。！？]{0,18}(?:权限|權限|令牌|密钥|金鑰|访问|存取|授权|授權)|(?:断开|斷開)[^\n。！？]{0,18}(?:连接|連線|账号|帳號|云端硬碟|云盘)|(?:确认|確認|授权|授權|批准)(?:付款|支付|购买|購買|扣费|扣費|订阅|訂閱)|开启\s*Gemini\s*应用活动记录|開啟\s*Gemini\s*應用程式活動記錄|(?:允许|允許)\s*Gemini\s*(?:发送|傳送)通知)/i;

const DESTRUCTIVE_EN_REGEX =
  /(?<!not\s|never\s)(?:delete\s+(?:this\s+|your\s+|the\s+|all\s+)?(?:chat|conversation|activity|account|file|files|data|project|record|repository|database)|permanently\s+(?:delete|remove)|are\s+you\s+sure\s+you\s+want\s+to\s+(?:delete|remove|revoke|unlink|discard|overwrite|reset)|discard\s+(?:unsaved\s+|all\s+)?changes|(?:will\s+|permanently\s+)?overwrite\s+(?:existing\s+|current\s+|local\s+)?(?:file|files|data|repo|branch)|force[\s-]push|drop\s+(?:table|database)|remove\s+extension|\bunlink\b[^.?!]{0,24}(?:account|drive|workspace|app)|\brevoke\b[^.?!]{0,28}(?:access|token|api|permission|key)|(?:confirm|authorize|approve)\s+(?:payment|purchase|billing|subscription)|confirm\s+payment\s+of|turn\s+on\s+gemini\s+apps?\s+activity|allow\s+gemini\s+to\s+send\s+notifications)/i;

const QUOTA_OR_FATAL_ERROR_REGEX =
  /(reached your (?:daily |usage )?limit|you've reached your|quota exceeded|rate limit exceeded|too many requests|try again later|已达到上限|已達到上限|已达使用上限|已達使用上限|达到使用上限|達到使用上限|配额已用尽|配額已用盡|额度已用完|額度已用完|请求过于频繁|請求過於頻繁|请稍后再试|請稍後再試)/i;

export const PERMISSION_MENU_CONTEXT_REGEX =
  /(always allow|allow for this chat|allow in this chat|allow for this session|allow once|don't allow|never allow|始终允许|始終允許|允许在此对话中使用|允許在此對話中使用|在此对话中允许|在此對話中允許|允许一次|允許一次|不允许|不允許)/i;

const EXACT_GROUPS = Object.freeze({
  always: new Set(['始终允许', '始終允許', '总是允许', '總是允許', 'always allow', 'allow always']),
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
  allow: new Set(['允许', '允許', '授权', '授權', '批准', 'allow', 'authorize', 'approve']),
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
    '執行操作',
    '运行任务',
    '運行任務',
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
    '我已瞭解並繼續',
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
  continueStream: new Set(['继续', '繼續', '继续生成', '繼續生成', 'continue', 'continue generating']),
  quickYesChips: new Set(['↪ yes', '↪ 是', '↵ yes', '↵ 是']),
});

const DYNAMIC_ALLOW_REGEX_ZH =
  /^(始终允许|始終允許|总是允许|總是允許|允许|允許|授权|授權|批准)\s*(gemini\s*|chrome\s*|agent\s*)?(访问|存取|使用|操作|执行|執行|运行|運行|浏览|瀏覽|控制|读取|讀取|连接|連線|打开|打開|开启|開啟|发送|傳送|创建|建立|修改|调用|呼叫).{0,20}$/i;

const DYNAMIC_ALLOW_REGEX_EN =
  /^(always allow|allow|authorize|approve)\s+(gemini|chrome|browser|agent|tool|mcp|access|this action|this task|this tool|to\s+\w+).{0,28}$/i;

const DISALLOWED_ROUTE_SEGMENT_REGEX =
  /(?:^|\/)(?:gems|extensions|customize|settings|saved-info|sharing|updates|faq|policies|about|pricing|scheduled-actions)(?:\/|$)/i;

const TIER_WEIGHTS = Object.freeze({
  always: Object.freeze({ always: 100, session: 90, once: 80, allow: 75 }),
  session: Object.freeze({ session: 100, once: 90, allow: 85, always: 70 }),
  once: Object.freeze({ once: 100, allow: 95, session: 80, always: 70 }),
});

export function isEligibleChatRoute(pathname = '/app') {
  const raw = String(pathname || '').trim() || '/';
  if (!raw.startsWith('/') || raw.startsWith('//')) return false;
  const cleanPath = raw.split(/[?#]/, 1)[0] || '/';
  if (DISALLOWED_ROUTE_SEGMENT_REGEX.test(cleanPath)) return false;
  return true;
}

export function hasDestructiveActionText(rawText = '') {
  if (!rawText) return false;
  const normalized = normalizeTypographicText(rawText);
  if (!normalized) return false;
  return DESTRUCTIVE_ZH_REGEX.test(normalized) || DESTRUCTIVE_EN_REGEX.test(normalized);
}

export function detectQuotaOrFatalError(text = '') {
  if (!text) return null;
  const normalized = normalizeTypographicText(text);
  const match = normalized.match(QUOTA_OR_FATAL_ERROR_REGEX);
  return match ? match[0] : null;
}

export function scoreActionLabel(rawLabel, policyConfig = {}) {
  if (!rawLabel) return null;
  const trimmed = normalizeTypographicText(rawLabel);
  if (!trimmed || trimmed.length > 48) return null;

  const norm = trimmed.toLowerCase();
  if (BLOCKED_EXACT_REGEX.test(norm) || NEGATIVE_SUBSTRING_REGEX.test(norm)) {
    return null;
  }

  const cfg =
    policyConfig && typeof policyConfig.allowQuickYesChips === 'boolean' && policyConfig.approvalTier
      ? policyConfig
      : normalizePolicyConfig(policyConfig);

  if (Array.isArray(cfg.customAllowLabels) && cfg.customAllowLabels.length > 0) {
    for (let i = 0; i < cfg.customAllowLabels.length; i++) {
      if (normalizeTypographicText(cfg.customAllowLabels[i]).toLowerCase() === norm) {
        return { score: 120, tier: ACTION_TIERS.CUSTOM_ALLOW, matchedRule: 'custom' };
      }
    }
  }

  const weights = TIER_WEIGHTS[cfg.approvalTier] || TIER_WEIGHTS.always;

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
    if (SENSITIVE_DYNAMIC_ALLOW_REGEX.test(trimmed)) {
      return null;
    }
    const isAlways =
      norm.includes('始终') ||
      norm.includes('始終') ||
      norm.includes('总是') ||
      norm.includes('總是') ||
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

  if (cfg.autoClickContinue) {
    if (EXACT_GROUPS.continueStream.has(norm)) {
      return { score: 50, tier: ACTION_TIERS.CONTINUE_STREAM, matchedRule: 'continue_stream' };
    }
    if (cfg.allowQuickYesChips && EXACT_GROUPS.quickYesChips.has(norm)) {
      return { score: 50, tier: ACTION_TIERS.CONTINUE_STREAM, matchedRule: 'continue_stream' };
    }
  }

  return null;
}
