/**
 * 用户反馈（阶段四）。
 *
 * 定位：这是**AI 评测体系的真实数据来源**，不是"意见箱"。
 *
 * 为什么这样定位：除人造用例外，还有付费真模型用例，
 * 但两者都回答不了"真实用户觉得 AI 哪里错"。用户反馈填上这一块：
 * 每条反馈都携带"模型当时给出的原文 + 用户认为正确的样子"，
 * 可以直接变成回归用例。
 *
 * 因此每条反馈必须带够**可复盘**的信息：
 *   - 场景（解析待办 / 识别课表 / 匹配通知 / 提醒）
 *   - AI 当时给出的结果（快照，不只是一句话评价）
 *   - 用户认为错在哪（分类，而不是只有自由文本）
 *   - 自由描述（可选）
 *
 * 纯函数：只负责"构造 / 校验 / 汇总"，写入由 `services/store.js` 负责。
 */

/** 反馈场景。`code` 是稳定标识（用于埋点与评测归档），`label` 是给人看的。 */
const SCENES = {
  txParse: { label: '解析通知里的待办', hint: '文字或截图转待办的结果不对' },
  courseOcr: { label: '识别课程表', hint: '截图识别出的课程有错' },
  courseAi: { label: 'AI 识别课表', hint: '不用 OCR 的识别结果有错' },
  txMatch: { label: '匹配到已有待办', hint: '该更新的没更新，或更新错了对象' },
  reminder: { label: '提醒', hint: '该提醒的没提醒 / 提醒内容不对' },
  courseDeps: { label: '课程与待办的关联', hint: '关联错了或没关联上' },
  other: { label: '其它问题', hint: '不属于上面任何一类' }
};

/**
 * 错误分类。
 *
 * 刻意用"现象"而不是"原因"命名（比如用"漏了信息"而不是"提示词缺陷"）——
 * 用户不知道我们的提示词长什么样，让他选原因只会得到一堆 `other`。
 */
const ISSUE_KINDS = {
  missed: { label: '漏了信息', hint: '原文里有，但没抽出来' },
  wrongValue: { label: '抽错了', hint: '抽出来了，但内容不对' },
  extra: { label: '多了不该有的', hint: '原文没有，却凭空多出一条' },
  wrongDate: { label: '时间错了', hint: '日期或时间算错' },
  wrongTarget: { label: '改错了对象', hint: '本该更新 A，却改了 B' },
  overwritten: { label: '覆盖了原有信息', hint: '原本有的内容被清掉或改掉了' },
  other: { label: '其它', hint: '上面都不符合' }
};

/** 处理状态。用于归档时区分"已复盘 / 待复盘"。 */
const STATUSES = {
  open: '待处理',
  reviewed: '已复盘',
  archived: '已归档为评测用例',
  rejected: '不需要处理'
};

const MAX_TEXT = 200;
const MAX_SNAPSHOT = 2000;

/** 反馈里的原始结果快照不能无限大：云数据库单文档有上限。 */
function clampSnapshot(value) {
  // 没给值就是"没给"，不能变成字符串 'null' —— 否则 `toEvalCase` 会把
  // 一个"用户什么都没填"的反馈当成"用户写明了期望结果"，凑出一条空用例。
  if (value === undefined || value === null) return '';
  if (typeof value === 'string' && !value.trim()) return '';
  let text;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch (e) {
    // 循环引用等无法序列化的情况：如实记为不可序列化，而不是丢掉整条反馈
    return '（无法序列化的结果）';
  }
  const s = String(text == null ? '' : text);
  return s.length <= MAX_SNAPSHOT ? s : s.slice(0, MAX_SNAPSHOT) + '…（已截断）';
}

function str(v) {
  return String(v == null ? '' : v).trim();
}

/** 稳定 id：同一条反馈重复提交时不会产生两条。 */
function buildFeedbackId(scene, seed) {
  const s = str(seed);
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return 'fb-' + str(scene).slice(0, 12) + '-' + h.toString(36);
}

/**
 * 构造一条反馈。**不负责写库**，只产出实体。
 *
 * @param {object} input
 *   - `scene`：SCENES 的键，未知值归到 'other'
 *   - `issue`：ISSUE_KINDS 的键，未知值归到 'other'
 *   - `text`：自由描述（可选，截断到 200 字）
 *   - `aiResult`：AI 当时给出的结果（对象或字符串）
 *   - `userExpect`：用户认为正确的样子（可选）
 *   - `source`：来源上下文，例如 `{noticeId, todoId, page}`
 *   - `appVersion`：版本号，评测归档要按版本对比
 * @returns {object} 反馈实体（不含 `_id`，由 store 决定）
 */
function buildFeedback(input) {
  const i = input || {};
  const scene = SCENES[i.scene] ? i.scene : 'other';
  const issue = ISSUE_KINDS[i.issue] ? i.issue : 'other';
  const text = str(i.text).slice(0, MAX_TEXT);
  const source = i.source && typeof i.source === 'object' ? i.source : {};
  const at = Number(i.at) || Date.now();

  // 用户只选了一个分类、没写字，这是**有效**反馈（分类本身就是信息），
  // 所以这里不强制要求 text。
  return {
    id: buildFeedbackId(scene, text + '|' + clampSnapshot(i.aiResult) + '|' + scene + '|' + at),
    scene: scene,
    sceneLabel: SCENES[scene].label,
    issue: issue,
    issueLabel: ISSUE_KINDS[issue].label,
    text: text,
    aiResult: clampSnapshot(i.aiResult),
    userExpect: clampSnapshot(i.userExpect),
    source: {
      noticeId: str(source.noticeId),
      todoId: str(source.todoId),
      page: str(source.page)
    },
    appVersion: str(i.appVersion),
    status: 'open',
    createdAt: at
  };
}

/**
 * 汇总一批反馈，给出"AI 最常错在哪"。
 *
 * 这是给人看的运营视图，也是回归选题的依据：
 * 数量最多的那一类，就是下一个该补评测用例的地方。
 *
 * @returns {{total, byScene: Array, byIssue: Array, topIssue, openCount}}
 */
function summarize(list) {
  const arr = Array.isArray(list) ? list.filter(Boolean) : [];
  const sceneTally = {};
  const issueTally = {};

  arr.forEach((f) => {
    const s = str(f.scene) || 'other';
    const k = str(f.issue) || 'other';
    sceneTally[s] = (sceneTally[s] || 0) + 1;
    issueTally[k] = (issueTally[k] || 0) + 1;
  });

  const toSorted = (tally, labels) => Object.keys(tally)
    .map((key) => ({
      key: key,
      label: (labels[key] && labels[key].label) || key,
      count: tally[key]
    }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));

  const byIssue = toSorted(issueTally, ISSUE_KINDS);
  return {
    total: arr.length,
    byScene: toSorted(sceneTally, SCENES),
    byIssue: byIssue,
    topIssue: byIssue.length ? byIssue[0] : null,
    openCount: arr.filter((f) => (str(f.status) || 'open') === 'open').length
  };
}

/**
 * 把一条反馈转成回归用例的形状。
 *
 * 这一层让"用户反馈"真正流进评测体系，而不是躺在数据库里。
 * 字段名与现有用例保持一致。
 *
 * 只有"能写清期望结果"的反馈才转得动：
 * 用户没写 `userExpect` 时，这条反馈只能作为定性线索，转不成可断言的用例。
 *
 * @returns {object|null} 用例对象；信息不足时返回 null（不硬凑）
 */
function toEvalCase(feedback) {
  const f = feedback || {};
  const expect = str(f.userExpect);
  const input = str(f.aiResult);
  if (!expect) return null;
  return {
    id: 'fb-' + str(f.id).replace(/^fb-/, ''),
    source: 'user-feedback',
    scene: str(f.scene),
    input: input,
    expected: expect,
    // 备注带上用户选的现象分类：复盘时先看分类，再看自由描述
    note: str(f.text) || (ISSUE_KINDS[str(f.issue)] ? '用户反馈：' + ISSUE_KINDS[str(f.issue)].label : ''),
    appVersion: str(f.appVersion),
    recordedAt: Number(f.createdAt) || 0
  };
}

module.exports = {
  SCENES,
  ISSUE_KINDS,
  STATUSES,
  MAX_TEXT,
  MAX_SNAPSHOT,
  clampSnapshot,
  buildFeedbackId,
  buildFeedback,
  summarize,
  toEvalCase
};
