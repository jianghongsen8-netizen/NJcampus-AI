/**
 * 课程档案（「一课一档」）：把 `courses` 里一行行**教学时段**聚合成用户眼中的
 * 「一门课」，作为阶段三「课程变更影响分析」的基础。
 *
 * ## 为什么需要这一层
 *
 * `courses` 集合里的每一行其实是**一个教学时段**（周几 + 第几节 + 周次范围 + 地点），
 * 而不是"一门课"。举例，把「高等数学 周二 3-4 节 教一101」和
 * 「高等数学 周四 3-4 节 教一102」录进课表，得到的是**两行**。
 *
 * 这对课表渲染是对的——画格子本来就需要时段。但对下面几件事就错了：
 *
 * 1. **用户问"我这学期有哪些课"** 会得到"高等数学、高等数学"这种答案；
 * 2. **变更影响分析**。"高数换教室了"这句话影响的是**一门课的多个时段**，
 *    只改一行会让课表自相矛盾（周二在新教室、周四还在旧教室）；
 * 3. **一周课时统计、学分/教师信息**没有地方安放，因为它们属于课程而不属于时段。
 *
 * 所以中间必须有一层"课程档案"。它**由时段派生**（不单独落库），
 * 唯一真相仍然是 `courses`——这样就不会出现"档案说 3 个时段、实际有 4 行"
 * 这种两边不一致的问题。
 *
 * ## 为什么按「课程名」聚合
 *
 * 这是唯一在所有数据来源里都存在的字段：手工表单要填、CSV 有"课程名"列、
 * 截图识别也必须识别出课程名（`normalizeCourse` 缺课程名直接拒绝，见
 * courseStruct.js 的"缺少课程名"）。地点/教师都可能缺失或换人，
 * 拿它们当聚合键会把同一门课拆成两份。
 *
 * 代价：两门真正同名但不同的课（比如"专业英语"由两个学院分别开）会被合并。
 * 这种情况下一次变更会同时改到两边——但因为变更最终仍要**用户在预览里确认**，
 * 用户能看到影响范围并取消，所以属于可接受的降级，而不是静默出错。
 *
 * ## 与"禁止大模型未经校验直接改库"的关系
 *
 * 本模块是**纯函数**，只读不写。它算出来的"影响范围"只是给用户看的预览，
 * 真正落库仍要走 `txMatch.buildPayload` 的 `confirmed === true` 硬闸。
 */

/** 一个时段可能缺失周次（表示"未限定"）。用满学期周数兜底。 */
const DEFAULT_TOTAL_WEEKS = 20;

/**
 * 把 "1-16" / "1,3,5" / "1-8,10-16" 这类写法解析成周次数组。
 *
 * 允许被 null/空数组调用：课程可能没填周次，此时视为"整学期都上"。
 *
 * @param {string|Array|number} input
 * @param {number} totalWeeks 学期总周数，决定"未限定"时的上界
 * @returns {number[]} 升序去重的周次
 */
function parseWeeksFlexible(input, totalWeeks) {
  const total = Number(totalWeeks) > 0 ? Number(totalWeeks) : DEFAULT_TOTAL_WEEKS;

  // 已经是数组就直接用（云端存的就是数组）
  if (Array.isArray(input)) {
    const out = [];
    input.forEach((w) => {
      const n = Number(w);
      if (Number.isFinite(n) && n >= 1 && n <= total && out.indexOf(n) < 0) out.push(n);
    });
    return out.sort((a, b) => a - b);
  }

  const text = String(input === undefined || input === null ? '' : input).trim();
  if (!text) return [];

  const out = [];
  text.split(/[,，、;；\s]+/).forEach((part) => {
    if (!part) return;
    const m = part.match(/^(\d+)\s*[-~到]\s*(\d+)$/);
    if (m) {
      let a = Number(m[1]);
      let b = Number(m[2]);
      if (a > b) { const t = a; a = b; b = t; }
      for (let w = a; w <= b; w++) {
        if (w >= 1 && w <= total && out.indexOf(w) < 0) out.push(w);
      }
      return;
    }
    const n = Number(part);
    if (Number.isFinite(n) && n >= 1 && n <= total && out.indexOf(n) < 0) out.push(n);
  });
  return out.sort((a, b) => a - b);
}

/** 把周次数组压成可读文本："1-16" / "1,3,5" / "1-8,10-16"。 */
function formatWeeks(weeks) {
  const list = (Array.isArray(weeks) ? weeks : []).slice().sort((a, b) => a - b);
  if (!list.length) return '';
  const parts = [];
  let start = list[0];
  let prev = list[0];
  for (let i = 1; i <= list.length; i++) {
    const cur = list[i];
    if (cur !== prev + 1) {
      parts.push(start === prev ? String(start) : start + '-' + prev);
      start = cur;
    }
    prev = cur;
  }
  return parts.join(',');
}

/** 合并多个周次数组，去重升序。 */
function mergeWeeks(lists) {
  const seen = {};
  const out = [];
  (lists || []).forEach((list) => {
    (list || []).forEach((w) => {
      if (!seen[w]) { seen[w] = true; out.push(w); }
    });
  });
  return out.sort((a, b) => a - b);
}

/** 从周次数组推出"连堂/单双周"的自然语言描述。 */
function weeksLabel(weeks, totalWeeks) {
  const total = Number(totalWeeks) > 0 ? Number(totalWeeks) : DEFAULT_TOTAL_WEEKS;
  const list = Array.isArray(weeks) ? weeks : [];
  if (!list.length) return '整学期';
  // 全选视为"整学期"，比"1-20"更好读
  if (list.length === total && list[0] === 1 && list[list.length - 1] === total) {
    return '整学期';
  }
  // 纯单周 / 纯双周单独说，用户更容易核对。
  // 这里刻意用**起止范围**（"单周 1-7"）而不是逐周列（"单周 1,3,5,7"）：
  // 课表本身就是这么印的，逐周列会在通知消息那种一行文字里变得很长。
  const allOdd = list.every((w) => w % 2 === 1);
  const allEven = list.every((w) => w % 2 === 0);
  if (allOdd && list.length >= 2) {
    return '单周 ' + (list.length === 1 ? list[0] : list[0] + '-' + list[list.length - 1]);
  }
  if (allEven && list.length >= 2) {
    return '双周 ' + (list.length === 1 ? list[0] : list[0] + '-' + list[list.length - 1]);
  }
  return '第 ' + formatWeeks(list) + ' 周';
}

/** 时段排序：先周一..周日，再开始节次，最后结束节次。 */
function compareSlots(a, b) {
  const x = a || {};
  const y = b || {};
  if ((x.dayOfWeek || 0) !== (y.dayOfWeek || 0)) return (x.dayOfWeek || 0) - (y.dayOfWeek || 0);
  if ((x.startSection || 0) !== (y.startSection || 0)) {
    return (x.startSection || 0) - (y.startSection || 0);
  }
  return (x.endSection || 0) - (y.endSection || 0);
}

/** 去掉空值并去重，保持原顺序。 */
function uniqStrings(values) {
  const out = [];
  (values || []).forEach((v) => {
    const s = String(v === undefined || v === null ? '' : v).trim();
    if (s && out.indexOf(s) < 0) out.push(s);
  });
  return out;
}

const DAY_SHORT = ['', '一', '二', '三', '四', '五', '六', '日'];
const DAY_FULL = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'];

/**
 * 判断两个时段是不是"同一天同一节"——用于发现课表里的时间冲突。
 * 周次也要有交集才算真冲突（1-8 周的课和 10-16 周的课不冲突）。
 */
function slotsOverlap(a, b) {
  if (!a || !b) return false;
  if ((a.dayOfWeek || 0) !== (b.dayOfWeek || 0)) return false;
  const aStart = a.startSection || 0;
  const aEnd = a.endSection || aStart;
  const bStart = b.startSection || 0;
  const bEnd = b.endSection || bStart;
  if (aEnd < bStart || bEnd < aStart) return false;
  // 周次无交集则不算冲突
  const aw = a.weeks || [];
  const bw = b.weeks || [];
  if (aw.length && bw.length) {
    return aw.some((w) => bw.indexOf(w) >= 0);
  }
  return true;
}

/**
 * 把时段数组聚合成课程档案数组。
 *
 * @param {Array}  courses     `courses` 集合的行（每个是一条教学时段）
 * @param {object} opts
 *   - totalWeeks: 学期总周数（config.SEMESTER.totalWeeks）
 * @returns {Array} 每门课一份档案：
 *   {
 *     name, slots, slotCount, weeklyCount,
 *     days[], dayLabels[], sectionSpan{from,to},
 *     weeks[], weeksLabel, teachers[], locations[],
 *     color, colorIndex, weekHours,
 *     missing: string[],   // 缺哪些信息（供"档案待补全"提示）
 *     conflicts: Array     // 本课时段之间的时间冲突
 *   }
 */
function buildProfiles(courses, opts) {
  const o = opts || {};
  const totalWeeks = Number(o.totalWeeks) > 0 ? Number(o.totalWeeks) : DEFAULT_TOTAL_WEEKS;
  const list = Array.isArray(courses) ? courses : [];

  // 用 Map 而不是对象当桶：课程名可能等于 "__proto__" 之类的字符串，
  // 用普通对象会撞到原型链，导致课程凭空消失。
  const buckets = new Map();
  const order = [];

  list.forEach((raw) => {
    const c = raw || {};
    const name = String(c.name || '').trim();
    // 没有课程名的行不进档案：它在课表里也没法显示成"一门课"。
    // （normalizeCourse 会拒绝这种数据，但历史数据可能已经存在。）
    if (!name) return;
    if (!buckets.has(name)) {
      buckets.set(name, []);
      order.push(name);
    }
    const slot = {
      _id: c._id || '',
      dayOfWeek: Number(c.dayOfWeek) || 0,
      startSection: Number(c.startSection) || 0,
      endSection: Number(c.endSection) || Number(c.startSection) || 0,
      weeks: Array.isArray(c.weeks) && c.weeks.length
        ? c.weeks.slice().sort((a, b) => a - b)
        : [],
      oddEven: Number(c.oddEven) || 0,
      location: String(c.location || '').trim(),
      teacher: String(c.teacher || '').trim(),
      colorIndex: c.colorIndex
    };
    buckets.get(name).push(slot);
  });

  return order.map((name) => {
    const slots = buckets.get(name).slice().sort(compareSlots);

    // 单双周信息要合进周次里：oddEven=1 表示"单周上课"，
    // 它和周次范围是**两个独立字段**，用户看到的"上哪几周"必须是两者的交集。
    const slotsWithWeeks = slots.map((s) => {
      let weeks = s.weeks;
      if (weeks.length) {
        if (s.oddEven === 1) weeks = weeks.filter((w) => w % 2 === 1);
        if (s.oddEven === 2) weeks = weeks.filter((w) => w % 2 === 0);
      } else if (s.oddEven === 1 || s.oddEven === 2) {
        // 没填周次但填了单双周 -> 按整学期的对应周
        const all = [];
        for (let w = 1; w <= totalWeeks; w++) {
          if (s.oddEven === 1 && w % 2 === 1) all.push(w);
          if (s.oddEven === 2 && w % 2 === 0) all.push(w);
        }
        weeks = all;
      }
      return Object.assign({}, s, { effectiveWeeks: weeks });
    });

    const allWeeks = mergeWeeks(slotsWithWeeks.map((s) => s.effectiveWeeks));
    const days = [];
    const dayLabels = [];
    let minSection = 0;
    let maxSection = 0;
    let weekHours = 0;

    slotsWithWeeks.forEach((s) => {
      if (s.dayOfWeek && days.indexOf(s.dayOfWeek) < 0) {
        days.push(s.dayOfWeek);
        dayLabels.push(DAY_FULL[s.dayOfWeek] || ('周' + s.dayOfWeek));
      }
      if (s.startSection) {
        minSection = minSection ? Math.min(minSection, s.startSection) : s.startSection;
      }
      const end = s.endSection || s.startSection;
      if (end) maxSection = Math.max(maxSection, end);
      // 每周课时 = 节数 × 该时段实际上的周数
      const span = end && s.startSection ? (end - s.startSection + 1) : 0;
      const weekCount = s.effectiveWeeks.length || totalWeeks;
      weekHours += span * weekCount;
    });

    days.sort((a, b) => a - b);

    // 缺信息提示：让用户知道"这档案不完整"，而不是等排课出问题
    const missing = [];
    if (!slotsWithWeeks.some((s) => s.location)) missing.push('location');
    if (!slotsWithWeeks.some((s) => s.teacher)) missing.push('teacher');
    if (!allWeeks.length) missing.push('weeks');
    if (!minSection) missing.push('sections');

    // 本课时段之间的冲突（同一门课排在同一时间的两行，通常是重复录入）
    const conflicts = [];
    for (let i = 0; i < slotsWithWeeks.length; i++) {
      for (let j = i + 1; j < slotsWithWeeks.length; j++) {
        if (slotsOverlap(slotsWithWeeks[i], slotsWithWeeks[j])) {
          conflicts.push({ a: slotsWithWeeks[i], b: slotsWithWeeks[j] });
        }
      }
    }

    return {
      name: name,
      slots: slotsWithWeeks,
      slotCount: slotsWithWeeks.length,
      // 每周上几次：不同星期数就是每周次数（同一门课同一天上两次也算两次，
      // 所以数的是时段数而不是天数）
      weeklyCount: slotsWithWeeks.length,
      days: days,
      dayLabels: dayLabels,
      daySummary: dayLabels.length ? dayLabels.join('、') : '未设置',
      sectionSpan: { from: minSection || 0, to: maxSection || 0 },
      sectionSummary: minSection ? (minSection + '-' + maxSection + ' 节') : '未设置',
      weeks: allWeeks,
      weeksLabel: weeksLabel(allWeeks, totalWeeks),
      teachers: uniqStrings(slotsWithWeeks.map((s) => s.teacher)),
      locations: uniqStrings(slotsWithWeeks.map((s) => s.location)),
      colorIndex: slots[0] ? slots[0].colorIndex : undefined,
      weekHours: weekHours,
      missing: missing,
      conflicts: conflicts,
      // 一行摘要，列表里直接显示省得拼字符串
      summary: (dayLabels.length ? dayLabels.join('、') : '未设置')
        + ' · ' + (minSection ? (minSection + '-' + maxSection + ' 节') : '未设置')
        + ' · ' + weeksLabel(allWeeks, totalWeeks)
    };
  }).sort((a, b) => {
    // 按第一次上课时间排，和课表里的视觉顺序一致
    const at = a.slots[0];
    const bt = b.slots[0];
    if (at && bt) return compareSlots(at, bt);
    if (at) return -1;
    if (bt) return 1;
    return a.name < b.name ? -1 : 1;
  });
}

/**
 * 找一份档案。找不到返回 null（不是抛错）——调用方通常要说"这门课不在课表里"。
 */
function profileOf(profiles, name) {
  const target = String(name || '').trim();
  if (!target) return null;
  const found = (Array.isArray(profiles) ? profiles : []).filter((p) => p.name === target);
  return found.length ? found[0] : null;
}

/**
 * 模糊找档案：用于把通知里的"高数""大英"对上档案里的"高等数学""大学英语"。
 *
 * 为什么需要：老师发的通知很少写全称。但**不允许瞎猜**——只有
 * "通知里的词是课程名的子串"或"课程名是通知里词的子串"这种可解释的关系才算命中；
 * 也要求命中唯一，命中多个就返回 null 让上层去问用户。
 *
 * @returns {{profile: object|null, reason: string}}
 */
function findProfileByName(profiles, query) {
  const q = String(query || '').trim();
  if (!q) return { profile: null, reason: '没有提供课程名' };
  const list = Array.isArray(profiles) ? profiles : [];

  const exact = list.filter((p) => p.name === q);
  if (exact.length === 1) return { profile: exact[0], reason: '课程名完全一致' };

  const partial = list.filter((p) => p.name.indexOf(q) >= 0 || q.indexOf(p.name) >= 0);
  if (partial.length === 1) {
    return { profile: partial[0], reason: '课程名部分匹配：' + partial[0].name };
  }
  if (partial.length > 1) {
    return {
      profile: null,
      reason: '「' + q + '」可能指多门课（'
        + partial.map((p) => p.name).join('、') + '），需要你指定'
    };
  }
  return { profile: null, reason: '课表里没有匹配「' + q + '」的课程' };
}

/**
 * 两个档案之间的差异（阶段三"课程变更影响分析"的输入之一）。
 *
 * 比较的是**同一门课的两份档案**，例如"变更前的高数"与"变更后的高数"。
 * 只报事实，不判断该不该改。
 */
function diffProfiles(before, after) {
  const b = before || {};
  const a = after || {};
  const changes = [];

  const bDays = (b.days || []).join(',');
  const aDays = (a.days || []).join(',');
  if (bDays !== aDays) {
    changes.push({
      field: 'days',
      label: '上课星期',
      from: b.daySummary || '',
      to: a.daySummary || ''
    });
  }

  const bSec = (b.sectionSpan && b.sectionSpan.from) + '-' + (b.sectionSpan && b.sectionSpan.to);
  const aSec = (a.sectionSpan && a.sectionSpan.from) + '-' + (a.sectionSpan && a.sectionSpan.to);
  if (bSec !== aSec) {
    changes.push({
      field: 'sections',
      label: '节次',
      from: b.sectionSummary || '',
      to: a.sectionSummary || ''
    });
  }

  if (formatWeeks(b.weeks) !== formatWeeks(a.weeks)) {
    changes.push({
      field: 'weeks',
      label: '周次',
      from: b.weeksLabel || '',
      to: a.weeksLabel || ''
    });
  }

  // 地点/教师用集合比较："换教室"和"两个教室变成三个"是不同的事
  const bLoc = (b.locations || []).join(',');
  const aLoc = (a.locations || []).join(',');
  if (bLoc !== aLoc) {
    changes.push({
      field: 'locations',
      label: '地点',
      from: (b.locations || []).join('、'),
      to: (a.locations || []).join('、')
    });
  }

  const bTea = (b.teachers || []).join(',');
  const aTea = (a.teachers || []).join(',');
  if (bTea !== aTea) {
    changes.push({
      field: 'teachers',
      label: '教师',
      from: (b.teachers || []).join('、'),
      to: (a.teachers || []).join('、')
    });
  }

  if ((b.slotCount || 0) !== (a.slotCount || 0)) {
    changes.push({
      field: 'slotCount',
      label: '每周时段数',
      from: String(b.slotCount || 0),
      to: String(a.slotCount || 0)
    });
  }

  return changes;
}

module.exports = {
  DEFAULT_TOTAL_WEEKS,
  DAY_SHORT,
  DAY_FULL,
  parseWeeksFlexible,
  formatWeeks,
  mergeWeeks,
  weeksLabel,
  compareSlots,
  slotsOverlap,
  buildProfiles,
  profileOf,
  findProfileByName,
  diffProfiles
};
