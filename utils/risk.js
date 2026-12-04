/**
 * 风险预警（阶段四 P1）。
 *
 * 要回答的问题是："我这周有什么可能会翻车？"
 *
 * 为什么单独做一层而不是塞进页面：风险判据是**规则**，规则必须可测、可解释。
 * 每一条预警都要能说清"因为什么"，否则就是噪音——用户看到三条看不懂的
 * 红字之后，会连真正重要的那条一起忽略。
 *
 * 因此每条预警都带：
 *   - `code`：稳定的机器标识，用于埋点和评测（不要让文案当 id）
 *   - `reason`：**为什么**报这条（带具体数字或时间）
 *   - `severity`：high / medium / low，界面只对 high 用醒目色
 *
 * 纯函数，不做 IO，不读系统时间（`today` 由调用方传入，保证可测）。
 *
 * 刻意**不做**的预警：任何需要"猜"的。例如"你可能会忘记交作业"——
 * 这种没有确定依据的预测只会消耗用户的信任。
 */

/** 严重度顺序，数字越小越严重，用于排序。 */
const SEVERITY_ORDER = { high: 0, medium: 1, low: 2 };

const SEVERITY_LABEL = { high: '要紧', medium: '注意', low: '提示' };

/** 同一个时间点要做两件以上不同事情时，报"撞车"。 */
const CLASH_MIN = 2;

/** DDL 提前多少天开始预警。 */
const DUE_SOON_DAYS = 3;

function str(v) {
  return String(v == null ? '' : v).trim();
}

/** "YYYY-MM-DD" -> 天数序号。不是合法日期时返回 null（宁可不算，不要算错）。 */
function dayNumber(dateStr) {
  const s = str(dateStr);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (!y || !mo || !d || mo > 12 || d > 31) return null;
  // 用 UTC 毫秒数换算，避开本地时区与夏令时带来的 ±1 天抖动
  return Math.floor(Date.UTC(y, mo - 1, d) / 86400000);
}

function daysBetween(fromDate, toDate) {
  const a = dayNumber(fromDate);
  const b = dayNumber(toDate);
  if (a === null || b === null) return null;
  return b - a;
}

/** "HH:MM" -> 分钟数；认不出返回 null。 */
function minuteOf(timeStr) {
  const s = str(timeStr);
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

/** 待办是不是"还需要处理"。已勾掉、已取消、已过期的旧账都不算。 */
function isOpen(record) {
  const r = record || {};
  if (r.completed === true) return false;
  if (r.cancelled === true) return false;
  return true;
}

/**
 * 扫描风险。
 *
 * @param {object} input
 *   - `todos`：待办列表
 *   - `deadlines`：截止事项列表
 *   - `courses`：课程表行
 *   - `today`：'YYYY-MM-DD'，**必传**。不传就用 currentWeek 也传进来的话会算不准，
 *              所以这里没有默认值，逼调用方显式给。
 * @returns {{items: Array, counts: Object, highCount: number, summary: string}}
 */
function scanRisks(input) {
  const src = input || {};
  const today = str(src.today);
  const todos = (Array.isArray(src.todos) ? src.todos : []).filter(isOpen);
  const deadlines = (Array.isArray(src.deadlines) ? src.deadlines : []).filter(isOpen);
  const items = [];

  const push = (code, severity, title, reason, extra) => {
    items.push(Object.assign({
      code: code,
      severity: severity,
      severityLabel: SEVERITY_LABEL[severity],
      title: title,
      reason: reason
    }, extra || {}));
  };

  // ---- 1) 已过期还没做 ----
  if (today) {
    const overdue = todos.filter((t) => {
      const d = daysBetween(today, t.date);
      return d !== null && d < 0;
    });
    // 每条单独报，并带上"过期几天"——只说"有过期任务"用户不知道该先做哪个
    overdue.sort((a, b) => str(a.date).localeCompare(str(b.date)));
    overdue.slice(0, 5).forEach((t) => {
      const late = -daysBetween(today, t.date);
      push('overdue', 'high',
        t.title || '（无标题）',
        '已过期 ' + late + ' 天（原定 ' + t.date + '）',
        { todoId: str(t._id), date: str(t.date), kind: 'todo' });
    });
    if (overdue.length > 5) {
      push('overdue-more', 'high', '还有 ' + (overdue.length - 5) + ' 条已过期',
        '已过期任务共 ' + overdue.length + ' 条', { kind: 'todo' });
    }

    // ---- 2) DDL 临近 ----
    deadlines.forEach((d) => {
      const due = str(d.dueDate || d.date);
      const left = daysBetween(today, due);
      if (left === null || left < 0) return; // 过期由上面那条统一管
      if (left > DUE_SOON_DAYS) return;
      push('due-soon', left <= 1 ? 'high' : 'medium',
        d.title || d.content || '（无标题）',
        left === 0 ? '今天到期' : ('还有 ' + left + ' 天到期（' + due + '）'),
        { deadlineId: str(d._id), date: due, kind: 'deadline' });
    });
  }

  // ---- 3) 同一时间撞车 ----
  //
  // 只看**同一天、同一起始时间**的两条以上不同事务。不按时间区间重叠算：
  // 待办大多没有时长，编一个默认时长会造出根本不存在的冲突。
  const bySlot = {};
  todos.forEach((t) => {
    const date = str(t.date);
    const time = str(t.time);
    if (!date || !time) return; // 没写时间的没法判断先后，不猜
    const key = date + ' ' + time;
    if (!bySlot[key]) bySlot[key] = [];
    bySlot[key].push(t);
  });
  Object.keys(bySlot).forEach((key) => {
    const list = bySlot[key];
    if (list.length < CLASH_MIN) return;
    // 同名同时间的不算撞车：同一件事重复录入是"重复数据"，另有提示
    const titles = {};
    list.forEach((t) => { titles[str(t.title)] = true; });
    if (Object.keys(titles).length < CLASH_MIN) return;
    push('clash', 'medium',
      '同一时间安排了 ' + list.length + ' 件事',
      key + ' 有 ' + list.length + ' 条不同的事务：' + Object.keys(titles).slice(0, 5).join('、'),
      {
        date: str(list[0].date),
        time: str(list[0].time),
        kind: 'todo',
        todoIds: list.map((t) => str(t._id))
      });
  });

  // ---- 4) 同一件事重复录入 ----
  //
  // 标题和时间都一样 -> 大概率是重复。这类数据会让提醒发两遍，
  // 而且用户勾掉一条之后另一条还会继续提醒。
  const dupKey = {};
  todos.forEach((t) => {
    const title = str(t.title);
    if (!title) return;
    const key = title + '|' + str(t.date) + '|' + str(t.time);
    if (!dupKey[key]) dupKey[key] = [];
    dupKey[key].push(t);
  });
  Object.keys(dupKey).forEach((key) => {
    const list = dupKey[key];
    if (list.length < 2) return;
    push('duplicate', 'low',
      '「' + str(list[0].title) + '」重复了 ' + list.length + ' 次',
      '同一天同一时间有 ' + list.length + ' 条完全相同的待办，建议删掉多余的',
      { kind: 'todo', todoIds: list.map((t) => str(t._id)), date: str(list[0].date) });
  });

  // ---- 5) 信息不全，提醒会失效 ----
  //
  // 这一条是真实会咬人的：没有日期就**不会**被提醒，
  // 用户以为"记下来了就有人管"，实际什么都没有。
  const noDate = todos.filter((t) => !str(t.date));
  if (noDate.length) {
    push('missing-date', 'medium',
      noDate.length + ' 条待办没有日期',
      '没有日期的待办不会被提醒，等于没记：' + noDate.slice(0, 3).map((t) => t.title || '（无标题）').join('、'),
      { kind: 'todo', todoIds: noDate.map((t) => str(t._id)) });
  }

  // ---- 6) 课程时间与待办撞车 ----
  //
  // 课程占着的时间段里安排了别的事 —— 上课时没法同时开会。
  // 只在**周次也对得上**的时候才报，否则会误报（比如那门课这周不上）。
  const courseRows = Array.isArray(src.courses) ? src.courses : [];
  const week = Number(src.week) || 0;
  if (courseRows.length && week > 0) {
    const weekdayOf = weekdayResolver(today);
    todos.forEach((t) => {
      const date = str(t.date);
      const time = str(t.time);
      if (!date || !time) return;
      const dow = weekdayOf(date);
      if (!dow) return;
      const min = minuteOf(time);
      if (min === null) return;
      const section = sectionAtMinute(min);
      if (!section) return;
      const hit = courseRows.filter((c) => {
        if (!c) return false;
        if (Number(c.dayOfWeek) !== dow) return false;
        if (section < Number(c.startSection) || section > Number(c.endSection)) return false;
        // 周次对不上就说明这周没这门课
        const weeks = Array.isArray(c.weeks) ? c.weeks : [];
        return !weeks.length || weeks.indexOf(week) >= 0;
      });
      if (!hit.length) return;
      push('course-conflict', 'high',
        '「' + (t.title || '（无标题）') + '」撞上了上课时间',
        date + ' ' + time + ' 与「' + str(hit[0].name) + '」(' +
          str(hit[0].location || '地点未填') + ') 冲突',
        { kind: 'todo', todoId: str(t._id), date: date, time: time });
    });
  }

  // 严重度排序，同严重度按时间
  items.sort((a, b) => {
    const sa = SEVERITY_ORDER[a.severity] == null ? 9 : SEVERITY_ORDER[a.severity];
    const sb = SEVERITY_ORDER[b.severity] == null ? 9 : SEVERITY_ORDER[b.severity];
    if (sa !== sb) return sa - sb;
    return str(a.date).localeCompare(str(b.date));
  });

  const counts = { high: 0, medium: 0, low: 0 };
  items.forEach((it) => { counts[it.severity] += 1; });

  const parts = [];
  if (counts.high) parts.push(counts.high + ' 条要紧');
  if (counts.medium) parts.push(counts.medium + ' 条注意');
  if (counts.low) parts.push(counts.low + ' 条提示');

  return {
    items: items,
    counts: counts,
    highCount: counts.high,
    total: items.length,
    summary: parts.length ? parts.join('，') : '暂时没有风险'
  };
}

/** 'YYYY-MM-DD' -> 星期几（1=周一）。返回 0 表示算不出来。 */
function weekdayResolver(today) {
  // 用 today 当参照会引入"日期算错就全错"的风险，所以直接由日期本身推星期。
  return function (dateStr) {
    const n = dayNumber(dateStr);
    if (n === null) return 0;
    // 1970-01-01 是星期四 -> 4。目标是 1=周一..7=周日。
    const dow = ((n + 3) % 7) + 1;
    return dow;
  };
}

/**
 * 把"几点几分"折算成第几节课。
 *
 * 这里用的是一份**约定**的作息表，而不是从用户配置里读 —— 因为项目里
 * 目前没有作息表配置（`config.js` 只有学期起止）。约定写在这里并显式导出，
 * 将来加配置时替换这一个函数即可。
 */
const SECTION_SLOTS = [
  { section: 1, from: 8 * 60, to: 8 * 60 + 45 },
  { section: 2, from: 8 * 60 + 55, to: 9 * 60 + 40 },
  { section: 3, from: 10 * 60, to: 10 * 60 + 45 },
  { section: 4, from: 10 * 60 + 55, to: 11 * 60 + 40 },
  { section: 5, from: 14 * 60, to: 14 * 60 + 45 },
  { section: 6, from: 14 * 60 + 55, to: 15 * 60 + 40 },
  { section: 7, from: 16 * 60, to: 16 * 60 + 45 },
  { section: 8, from: 16 * 60 + 55, to: 17 * 60 + 40 },
  { section: 9, from: 19 * 60, to: 19 * 60 + 45 },
  { section: 10, from: 19 * 60 + 55, to: 20 * 60 + 40 },
  { section: 11, from: 20 * 60 + 50, to: 21 * 60 + 35 },
  { section: 12, from: 21 * 60 + 45, to: 22 * 60 + 30 }
];

/** 分钟 -> 节次。落在课间休息时返回 0（不算任何一节课，避免误报冲突）。 */
function sectionAtMinute(min) {
  for (let i = 0; i < SECTION_SLOTS.length; i++) {
    const s = SECTION_SLOTS[i];
    if (min >= s.from && min <= s.to) return s.section;
  }
  return 0;
}

module.exports = {
  SEVERITY_ORDER,
  SEVERITY_LABEL,
  DUE_SOON_DAYS,
  CLASH_MIN,
  SECTION_SLOTS,
  dayNumber,
  daysBetween,
  minuteOf,
  isOpen,
  sectionAtMinute,
  scanRisks
};
