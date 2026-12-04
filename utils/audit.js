/**
 * AI 操作溯源（阶段四）。
 *
 * 已有的事实基础：每次 AI 改待办都会往 `todos.history` 里写一条记录
 * （`utils/txMatch.js:602` 的 `makeHistoryEntry` + `services/store.js:438`
 * 的 `appendHistory`）。但这份数据**只有撤销按钮在用**，而且只在
 * "本次 AI 导入后"那一个面板里短暂可见，关掉就再也看不到 ——
 * 也就是说：数据一直在存，用户却永远看不到"这条待办为什么变成现在这样"。
 *
 * 这一层做的是把 history 翻译成**人能读的时间线**：
 *   - 每一步 AI 做了什么（新建/更新/补充/取消）
 *   - 改了哪几个字段、从什么变成什么
 *   - 依据是哪句原文（`evidence`）
 *   - 这一步现在还能不能撤销，不能的话为什么
 *
 * 纯函数，不做 IO。所有"能不能撤销"的判断都委托给 `txMatch.canUndo`，
 * 不在这里重新实现一套——两套判定迟早会不一致。
 */

let txMatch = null;

/**
 * 延迟取 txMatch。
 *
 * 为什么要延迟：`utils/txMatch.js` 会被同步到云函数目录
 * （见 `utils/nlTodo.js`），而这里如果直接 require，
 * 小程序的循环依赖分析会变得脆弱。用惰性加载让"加载顺序"不再有影响。
 */
function tm() {
  if (!txMatch) txMatch = require('./txMatch.js');
  return txMatch;
}

/** 动作的中文说法。刻意与 `txMatch.TX_ACTIONS` 的用词保持一致。 */
const ACTION_LABELS = {
  create: '新建',
  update: '更新',
  supplement: '补充',
  cancel: '取消',
  undo: '撤销',
  unknown: '变更'
};

/** 动作的语气，用于界面着色。 */
const ACTION_TONE = {
  create: 'add',
  update: 'change',
  supplement: 'change',
  cancel: 'remove',
  undo: 'undo',
  unknown: 'change'
};

const FIELD_LABELS = {
  title: '标题',
  date: '日期',
  time: '时间',
  place: '地点',
  relatedCourse: '关联课程',
  completed: '完成状态',
  cancelled: '取消状态'
};

/** 判断"这两个字段值算不算不一样"。空串和 undefined 视为同一件事。 */
function sameValue(a, b) {
  const na = a === undefined || a === null ? '' : a;
  const nb = b === undefined || b === null ? '' : b;
  if (typeof na === 'boolean' || typeof nb === 'boolean') return !!na === !!nb;
  return String(na) === String(nb);
}

/**
 * 比较两个快照，列出真正变了的字段。
 *
 * 只报**变化**的字段：把没变的字段也列出来会让"这次改了什么"淹没在噪声里。
 */
function diffSnapshot(before, after) {
  const b = before || {};
  const a = after || {};
  const out = [];
  Object.keys(FIELD_LABELS).forEach((f) => {
    if (sameValue(b[f], a[f])) return;
    out.push({
      field: f,
      label: FIELD_LABELS[f],
      from: formatValue(f, b[f]),
      to: formatValue(f, a[f])
    });
  });
  return out;
}

/** 把布尔和空值翻成人话，避免界面出现 "false → true" 这种看不懂的东西。 */
function formatValue(field, v) {
  if (field === 'completed') return v === true ? '已完成' : '未完成';
  if (field === 'cancelled') return v === true ? '已取消' : '正常';
  const s = v === undefined || v === null ? '' : String(v);
  return s || '（空）';
}

/**
 * 把一条任务的 history 组装成可读时间线。
 *
 * @param {object} todo 任务文档（要有 `history`）
 * @param {object} [opts] `{ now, seed }` —— now 用于稳定测试，seed 用于生成稳定 id
 * @returns {{events: Array, undoableCount: number, aiChangeCount: number,
 *            latestAt: number, hasHistory: boolean}}
 */
function buildTimeline(todo, opts) {
  const t = todo || {};
  const o = opts || {};
  const raw = Array.isArray(t.history) ? t.history.slice() : [];
  if (!raw.length) {
    return {
      events: [],
      undoableCount: 0,
      aiChangeCount: 0,
      latestAt: 0,
      hasHistory: false
    };
  }

  // 按时间升序：history 正常就是追加写的，但历史数据不保证有序，
  // 显式排一次比"相信写入顺序"稳妥。
  raw.sort((a, b) => (Number(a && a.at) || 0) - (Number(b && b.at) || 0));

  const events = raw.map((rec, i) => {
    const r = rec || {};
    const action = ACTION_LABELS[r.action] ? r.action : 'unknown';
    const prev = i > 0 ? raw[i - 1] : null;
    // 第一条记录没有"上一步"可比。此时只显示结果值，不显示 from ——
    // 编一个 from 会让人以为之前存在过一个别的版本。
    const changes = prev ? diffSnapshot(prev.snapshot, r.snapshot) : [];
    const id = String(t._id || 'todo') + '#' + i;
    const undo = undoStateFor(t, r);
    return {
      id: id,
      index: i,
      action: action,
      actionLabel: r.actionLabel || ACTION_LABELS[action],
      tone: ACTION_TONE[action] || 'change',
      at: Number(r.at) || 0,
      timeLabel: formatTime(r.at),
      version: Number(r.version) || 0,
      resultVersion: Number(r.resultVersion) || 0,
      // 证据是"这句原文让 AI 这么判断的"，是溯源里最重要的一栏
      evidence: String(r.evidence || ''),
      evidenceShort: shorten(String(r.evidence || ''), 60),
      changes: changes,
      changeText: changes.length
        ? changes.map((c) => c.label + ' ' + c.from + ' → ' + c.to).join('；')
        : (prev ? '字段值没有变化' : '初次记录'),
      snapshot: r.snapshot || {},
      undoable: undo.ok,
      undoReason: undo.ok ? '' : undo.reason
    };
  });

  // 最新的排最前面：用户点进来最关心"最近一次是谁改的"
  events.reverse();

  return {
    events: events,
    undoableCount: events.filter((e) => e.undoable).length,
    aiChangeCount: events.filter((e) => e.action !== 'unknown' && e.action !== 'undo').length,
    latestAt: events.length ? events[0].at : 0,
    hasHistory: true
  };
}

/**
 * 某一步现在还能不能撤销。
 *
 * 只有**最新一步**可撤销：撤销中间某一步会把之后的有效修改一起丢掉
 * （`txMatch.canUndo` 的注释里记录了完整的失效场景）。
 * 这里把这个规则显式表达出来，并区分两种情况，好让界面给出不同的话术：
 *   - 'stale'：不是最新一步 -> "已经被后来的变更覆盖"
 *   - 'gone'：任务已不存在 -> "任务已删除"
 */
function undoStateFor(todo, record) {
  const t = todo || {};
  const history = Array.isArray(t.history) ? t.history : [];
  const last = history.length ? history[history.length - 1] : null;
  if (!last) return { ok: false, reason: '没有可撤销的历史' };
  // 用引用比较找出"这一步是不是最后一步"。history 里存的是对象，
  // 这里传进来的 record 就是数组里的同一个对象（buildTimeline 直接遍历原数组）。
  if (record && last !== record) {
    return { ok: false, reason: '这一步之后还有别的变更，撤销会丢掉后面的修改' };
  }
  // 复用引擎的判定，不在这里重新实现版本号规则
  return tm().canUndo({ history: [last] }, t);
}

/** 时间戳 -> "12-02 15:04"。用户看的是"什么时候改的"，不需要秒和年份。 */
function formatTime(ms) {
  const n = Number(ms) || 0;
  if (!n) return '';
  const d = new Date(n);
  const p = (x) => (x < 10 ? '0' + x : String(x));
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

/** 截断长文本，用省略号表示"后面还有"。没截断就不加省略号。 */
function shorten(s, max) {
  const str = String(s || '');
  const n = max || 60;
  return str.length <= n ? str : str.slice(0, n) + '…';
}

/**
 * 汇总一批任务的操作痕迹，用于"最近 AI 改动过哪些任务"。
 *
 * @param {Array} todos 任务列表（每项可带 history）
 * @param {object} [opts] `{ limit }`
 * @returns {{items: Array, total: number, undoable: number}}
 *   items 每项：`{todoId, title, action, actionLabel, tone, at, timeLabel,
 *                changeText, evidenceShort, undoable, undoReason, stepCount}`
 */
function buildChangeLog(todos, opts) {
  const o = opts || {};
  const limit = Number(o.limit) > 0 ? Number(o.limit) : 50;
  const items = [];

  (Array.isArray(todos) ? todos : []).forEach((todo) => {
    const t = todo || {};
    const timeline = buildTimeline(t, o);
    if (!timeline.hasHistory) return;
    // 每条任务只取最新一步：变更日志是"最近发生了什么"，不是完整审计
    const head = timeline.events[0];
    items.push({
      todoId: String(t._id || ''),
      title: t.title || t.content || '（无标题）',
      action: head.action,
      actionLabel: head.actionLabel,
      tone: head.tone,
      at: head.at,
      timeLabel: head.timeLabel,
      changeText: head.changeText,
      evidenceShort: head.evidenceShort,
      undoable: head.undoable,
      undoReason: head.undoReason,
      stepCount: timeline.events.length,
      todo: t
    });
  });

  items.sort((a, b) => b.at - a.at);
  return {
    items: items.slice(0, limit),
    total: items.length,
    undoable: items.filter((x) => x.undoable).length
  };
}

/**
 * 生成"这条待办是怎么来的"一句话说明。
 *
 * 用在待办列表的角标上：用户扫一眼就知道这条是 AI 建的还是自己敲的、
 * 有没有被 AI 改过。没有历史时返回 `null`，调用方据此不显示角标。
 */
function provenanceOf(todo) {
  const t = todo || {};
  const timeline = buildTimeline(t);
  if (!timeline.hasHistory) return null;
  const head = timeline.events[0];
  const created = timeline.events.filter((e) => e.action === 'create').length > 0;
  let text = created ? 'AI 新建' : 'AI 改过';
  if (head.action === 'create') text = 'AI 新建';
  else if (head.action === 'cancel') text = 'AI 已取消';
  else if (timeline.events.length > 1) text = 'AI 改过 ' + timeline.events.length + ' 次';
  else text = 'AI ' + head.actionLabel;
  return {
    text: text,
    tone: head.tone,
    lastAt: head.at,
    lastTimeLabel: head.timeLabel,
    stepCount: timeline.events.length,
    undoable: head.undoable
  };
}

module.exports = {
  ACTION_LABELS,
  ACTION_TONE,
  FIELD_LABELS,
  sameValue,
  diffSnapshot,
  formatValue,
  formatTime,
  shorten,
  buildTimeline,
  buildChangeLog,
  provenanceOf
};
