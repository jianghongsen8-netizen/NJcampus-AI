/**
 * 「通知」实体：一次用户上传的原始输入（文字或截图）及其处理状态。
 *
 * ## 为什么需要这个实体
 *
 * 升级前的数据模型里**没有"通知"这一层**。用户粘贴的一段群消息、上传的一张
 * 截图，走完 `aiParse` → `txMatch` → `store.applyPlans` 之后，落库的只有
 * 「抽取结果」（`todos.title` / `todos.evidence` / `todos.history`）。
 * 原始上传物完全不留存，事务数组只活在页面内存里（`txPlans`），关掉面板就没了。
 *
 * 后果有三个，都是产品级的：
 *
 * 1. **用户无法回看"我当时到底收到/上传了什么"**。只能看到被 AI 改写过的
 *    标题和一段截断到 200 字的引句，无法核对 AI 有没有抽错。
 * 2. **无法回答"这条待办是哪次通知产生的"**。`todos.evidence` 只是一句话，
 *    不是一条可寻址的记录。
 * 3. **"待核对"这个状态无处安放**。一次上传可能抽不出任何事务（模型说
 *    "没有待办"）、可能抽出来但用户没确认就退出——这些情况现在等于凭空消失，
 *    用户完全不知道"我上传过一张图，但它没变成待办"。
 *
 * 所以：上传这件事本身要成为一条**有状态、有 id、能回看**的记录。
 *
 * ## 状态机
 *
 * ```
 * uploaded ──> parsing ──> parsed ──> reviewing ──> applied
 *     │            │           │                       │
 *     └────────────┴───────────┴───────────────────────┴──> failed / dismissed
 * ```
 *
 * - `uploaded`  已记录，尚未开始解析
 * - `parsing`   正在调模型
 * - `parsed`    解析完成、抽到了至少一条可执行事务，等待用户核对
 * - `reviewing` 用户正在预览面板里逐条确认
 * - `applied`   用户已确认并落库（可能是部分落库）
 * - `empty`     解析成功但**确实没有**可执行事项（正常结果，不是错误）
 * - `failed`    解析失败（模型不可用 / 图片看不清）——需要用户重试
 * - `dismissed` 用户主动忽略
 *
 * `empty` 和 `failed` 必须分开：前者是"这张图里确实没有待办"，后者是
 * "我们没能读出来"。混在一起会让用户以为 AI 判断过了，其实是白跑一趟。
 *
 * ## 与"未经校验不得改库"约束的关系
 *
 * 这个模块是**纯函数**，不碰数据库。通知的记录与状态推进由
 * `services/store.js` 负责，落库仍然必须经过 `txMatch.buildPayload` 的
 * `confirmed === true` 硬闸。也就是说：**记录一条通知 ≠ 修改任何任务数据**。
 */

/** 通知的全部合法状态。顺序即生命周期顺序，便于排序与展示。 */
const NOTICE_STATUS = {
  UPLOADED: 'uploaded',
  PARSING: 'parsing',
  PARSED: 'parsed',
  REVIEWING: 'reviewing',
  APPLIED: 'applied',
  EMPTY: 'empty',
  FAILED: 'failed',
  DISMISSED: 'dismissed'
};

/** 状态中文标签，直接用于界面展示（避免各处自己拼字符串导致用词不一致）。 */
const STATUS_LABELS = {
  uploaded: '待解析',
  parsing: '解析中',
  parsed: '待核对',
  reviewing: '核对中',
  applied: '已处理',
  empty: '无待办',
  failed: '解析失败',
  dismissed: '已忽略'
};

/** 需要用户继续处理的状态（首页"待核对"计数用它）。 */
const PENDING_STATUSES = ['uploaded', 'parsing', 'parsed', 'reviewing', 'failed'];

/** 终态：不会再变化的状态。 */
const TERMINAL_STATUSES = ['applied', 'empty', 'dismissed'];

/**
 * 状态迁移表。`from -> [允许到达的 to]`。
 *
 * 为什么要把迁移写成表而不是散在各处 `if`：状态机一旦散开，就会出现
 * "从 failed 直接跳到 applied" 这种非法迁移，而且没有任何地方能拦住。
 * 集中成表之后，非法迁移会在 `canTransition` 里被拒绝并可测。
 */
const TRANSITIONS = {
  uploaded: ['parsing', 'dismissed', 'failed'],
  parsing: ['parsed', 'empty', 'failed', 'dismissed'],
  // parsed 允许回到 parsing：用户可能点"重新解析"
  parsed: ['reviewing', 'applied', 'dismissed', 'parsing', 'failed'],
  reviewing: ['applied', 'dismissed', 'parsed', 'failed'],
  // applied 允许退回 reviewing：允许用户撤销本次落库后继续核对剩余条目
  applied: ['reviewing', 'dismissed'],
  empty: ['dismissed', 'parsing'],
  failed: ['parsing', 'dismissed'],
  dismissed: ['parsing']
};

function isValidStatus(s) {
  return Object.prototype.hasOwnProperty.call(NOTICE_STATUS, String(s).toUpperCase())
    ? true
    : Object.prototype.hasOwnProperty.call(STATUS_LABELS, s);
}

/** 这个状态是否待用户处理。 */
function isPending(status) {
  return PENDING_STATUSES.indexOf(status) >= 0;
}

/** 这个状态是否终态。 */
function isTerminal(status) {
  return TERMINAL_STATUSES.indexOf(status) >= 0;
}

/** 中文标签。未知状态原样返回，避免界面出现 undefined。 */
function statusLabel(status) {
  return STATUS_LABELS[status] || String(status || '');
}

/**
 * 判断一次状态迁移是否合法。
 *
 * @param {string} from 当前状态
 * @param {string} to   目标状态
 * @returns {boolean}
 */
function canTransition(from, to) {
  if (from === to) return true; // 幂等：重复设置同一状态不算非法
  const allowed = TRANSITIONS[from];
  if (!allowed) return false;
  return allowed.indexOf(to) >= 0;
}

/**
 * 生成稳定且**可去重**的通知 id。
 *
 * 为什么不用随机串：同一张截图/同一段文字被重复提交（用户连点、网络重试、
 * 页面重进）时，随机 id 会产生多条通知记录，通知中心里就会出现两条一模一样的
 * "待核对"，用户还得自己分辨。用内容摘要做 id，重复提交天然合并。
 *
 * 为什么加时间片：用户**故意**把同一段文字上传两次（比如隔天再记一次同样的
 * 事情）是合理需求，不能让第二次被当成重复丢掉。所以去重窗口限定在同一分钟内。
 *
 * @param {object} input {sourceType, rawText, imageFileID, imageTempPath, nowMs}
 * @returns {string} `n<base36 时间片><32 位摘要>`
 */
function buildNoticeId(input) {
  const o = input || {};
  const nowMs = Number(o.nowMs) || 0;
  // 时间片精确到分钟：同一分钟内的相同内容视为重复提交
  const slot = Math.floor(nowMs / 60000);
  const seed = [
    o.sourceType || 'text',
    // 图片优先用云存储 fileID（稳定的服务端标识）；
    // 只有本地临时路径时退而用路径，它在本机内也是稳定的
    o.imageFileID || o.imageTempPath || '',
    o.rawText || ''
  ].join('\u0001');

  return 'n' + slot.toString(36) + '-' + hash32(seed).toString(36);
}

/** 32 位 FNV-1a 摘要。纯为了去重，不做安全用途。 */
function hash32(str) {
  let h = 0x811c9dc5;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    // 乘 16777619，用移位避免大整数精度问题
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h >>> 0;
}

/** 原始文本的展示摘要。完整原文不落库，只留够核对的长度。 */
function textPreview(rawText, max) {
  const t = String(rawText || '').trim();
  const limit = max || 200;
  return t.length <= limit ? t : t.slice(0, limit);
}

/**
 * 由一次上传构造通知记录。
 *
 * 注意这里**不写 `_id`**：id 由 store 层决定（云端用 buildNoticeId，本地演示
 * 模式用普通自增），保持本模块纯粹、可单测。
 *
 * @param {object} input
 *   - sourceType: 'text' | 'image'
 *   - rawText:    文本原文（图片时可为空）
 *   - imageFileID / imageTempPath: 图片标识
 *   - nowMs:      时间戳
 *   - channel:    来源渠道，默认 'manual'
 * @returns {object} 可落库的通知文档
 */
function buildNotice(input) {
  const o = input || {};
  const sourceType = o.sourceType === 'image' ? 'image' : 'text';
  const nowMs = Number(o.nowMs) || Date.now();
  return {
    sourceType: sourceType,
    channel: o.channel || 'manual',
    status: NOTICE_STATUS.UPLOADED,
    // 文本原文的摘要（完整原文可能很长，云数据库单文档有大小上限）
    rawText: textPreview(o.rawText, 500),
    // 图片：优先存云存储 fileID（可长期回看），本地临时路径仅作兜底
    imageFileID: o.imageFileID || '',
    imageTempPath: o.imageTempPath || '',
    txCount: 0,
    appliedCount: 0,
    statusReason: '',
    createdAt: new Date(nowMs),
    updatedAt: new Date(nowMs)
  };
}

/**
 * 计算一条通知在界面上的下一步提示。让"待核对中心"能给出可操作的引导，
 * 而不是只显示一个冷冰冰的状态词。
 */
function nextActionHint(status, txCount) {
  switch (status) {
    case 'uploaded': return '点开开始解析';
    case 'parsing': return '正在解析，请稍候';
    case 'parsed':
      return '抽到 ' + (Number(txCount) || 0) + ' 条待办，点开核对';
    case 'reviewing': return '还有未确认的条目，点开继续核对';
    case 'applied': return '已处理完成';
    case 'empty': return '这条通知里没有需要处理的事';
    case 'failed': return '解析失败，可重试';
    case 'dismissed': return '已忽略';
    default: return '';
  }
}

/** 通知里最多保留多少条待核对事务快照。超过的部分不存。 */
const MAX_TX_SNAPSHOT = 50;

/**
 * 把待核对的事务快照处理成**可以安全落库**的形式。
 *
 * ## 为什么必须把 `confirmed` 强制归零
 *
 * `confirmed === true` 是 `txMatch.buildPayload` 唯一的执行许可。快照会被写进
 * 数据库、之后又被读回来重建成预览面板——如果沿用了落库前用户勾过的状态，
 * 就等于**把"用户已经确认"这件事持久化了**。下一次打开这条通知时，
 * 那些条目会带着 confirmed:true 出现，而用户可能根本没看就点了提交。
 * 那正是"大模型未经校验直接改数据库"要防的情形，只不过绕了一圈从数据库回来。
 *
 * 所以：快照里一律 confirmed=false。确认必须是一次性的、当场做出的动作。
 *
 * ## 为什么限制条数
 *
 * 云数据库单文档有大小上限。一段超长通知可能抽出上百条事务，
 * 全量存进去会写入失败——而写入失败会让整条通知的状态推进一起失败，
 * 用户反而丢掉"我上传过"这个更重要的信息。所以宁可截断。
 *
 * @param {Array} plans `txMatch.planUpdates` 的产物
 * @returns {Array} 可 JSON 序列化的安全快照
 */
function sanitizePlansForStorage(plans) {
  const list = Array.isArray(plans) ? plans : [];
  return list.slice(0, MAX_TX_SNAPSHOT).map((p) => {
    const o = p || {};
    return {
      planId: o.planId || '',
      tx: o.tx || null,
      // ★ 永远归零：确认必须是当场做出的动作，不能从库里"继承"
      confirmed: false,
      action: o.action || 'create',
      actionLabel: o.actionLabel || '',
      reason: o.reason || '',
      // diff 是给人看的差异表，可空
      diff: o.diff || null,
      // target 只保留 id：它指向已有的待办，留着 id 足够重建"这条要改谁"
      target: o.target && o.target._id ? { _id: o.target._id } : null
    };
  });
}

module.exports = {
  NOTICE_STATUS,
  STATUS_LABELS,
  PENDING_STATUSES,
  TERMINAL_STATUSES,
  TRANSITIONS,
  MAX_TX_SNAPSHOT,
  isValidStatus,
  isPending,
  isTerminal,
  statusLabel,
  canTransition,
  buildNoticeId,
  hash32,
  textPreview,
  buildNotice,
  nextActionHint,
  sanitizePlansForStorage
};
