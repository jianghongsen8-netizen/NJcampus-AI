/**
 * 统一课程结构。
 *
 * 存在的理由：课表可以来自三条完全不同的路——
 *   1) 手动录入 / CSV 导入（字段本来就规整）
 *   2) 多模态模型直接看图（返回的是自由 JSON，五花八门）
 *   3) 腾讯云 OCR + 我们自己拼装（返回的是坐标表格）
 * 如果三条路各自往数据库里塞自己的形状，后面的排课、提醒、日历就都得
 * 写三套兼容代码。所以先统一到**一个结构**，再入库。
 *
 * 字段命名刻意沿用 utils/csv.js 与既有 courses 集合的既有字段
 * （name / dayOfWeek / startSection / endSection / weeks / oddEven /
 * location / teacher），这样 CSV 导入那条路完全不用改，
 * 识别出来的课也能走同一套入库逻辑。
 *
 * 设计原则：
 *   - **绝不猜**。识别不到就留空并记进 missing，由界面提示用户补。
 *     猜一个"周一"出来，用户可能就一直没发现课排错了。
 *   - 只做**归一化**（"周一"→1、"第1-2节"→1..2），不做补全。
 */

// 课程字段清单：顺序即界面展示顺序，也用于批量校验
const FIELDS = [
  'name', 'dayOfWeek', 'startSection', 'endSection',
  'weeks', 'oddEven', 'location', 'teacher'
];

// 字段中文名（界面与提示文案统一从这里取，避免各页面写法不一致）
const FIELD_LABELS = {
  name: '课程名',
  dayOfWeek: '星期',
  startSection: '开始节次',
  endSection: '结束节次',
  weeks: '周次',
  oddEven: '单双周',
  location: '地点',
  teacher: '教师'
};

const DAY_NAMES = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'];

// 中文数字：识别结果里常见"第三节""一二节"这类写法
const CN_DIGITS = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  两: 2, 〇: 0, 零: 0
};

/** 把中文数字（"三"、"十二"）转成阿拉伯数字；已经是数字就直接返回。 */
function cnToNumber(value) {
  const s = String(value || '').trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  // 十 / 十X / X十 / X十Y
  if (s.indexOf('十') >= 0) {
    const parts = s.split('十');
    const tens = parts[0] === '' ? 1 : (CN_DIGITS[parts[0]] || 0);
    const ones = parts[1] === undefined || parts[1] === '' ? 0 : (CN_DIGITS[parts[1]] || 0);
    const n = tens * 10 + ones;
    return n > 0 ? n : null;
  }
  if (Object.prototype.hasOwnProperty.call(CN_DIGITS, s)) return CN_DIGITS[s];
  return null;
}

/**
 * 归一化星期。
 * 接受：1-7、"周一"~"周日"、"星期一"、"礼拜三"、"周三"、"星期日/天"。
 * 注意"7"和"日"都指周日；"0"也常被模型用来表示周日，一并接受。
 * 无法识别时返回 null（**不猜测**）。
 */
function normalizeDayOfWeek(value) {
  if (typeof value === 'number' && value >= 0 && value <= 7) {
    if (value === 0) return 7;
    return value;
  }
  const s = String(value === undefined || value === null ? '' : value).trim();
  if (!s) return null;

  if (/^[0-7]$/.test(s)) return s === '0' ? 7 : Number(s);

  // 去掉"星期/礼拜/周"前缀，只留数字或"日/天"
  const cleaned = s.replace(/^(星期|礼拜|周)/, '');
  if (!cleaned) return null;
  if (cleaned === '日' || cleaned === '天' || cleaned === '末') return 7;

  const n = cnToNumber(cleaned);
  if (n !== null && n >= 1 && n <= 7) return n;
  // "7" 已经在上面的正则里处理过；这里兜住"07"这类
  if (/^\d+$/.test(cleaned)) {
    const num = Number(cleaned);
    if (num === 0) return 7;
    if (num >= 1 && num <= 7) return num;
  }
  return null;
}

/**
 * 归一化节次。返回 { start, end } 或 null。
 *
 * 接受：
 *   "1-2"、"1~2"、"1至2"、"第1-2节"、"一二节"、"1,2"（取最前连续段）
 *   "3"（单节 -> start=end=3）
 * 注意：**不做跨段的智能合并**。"1-2,5-6"这种不连续节次在真实课表里
 * 几乎不存在，硬合并反而会造出一门用户没上过的连堂课。
 */
function normalizeSections(value) {
  if (value === undefined || value === null || value === '') return null;

  // 数组形式（模型有时会给 [1,2]）
  if (Array.isArray(value)) {
    const nums = value.map((v) => cnToNumber(v)).filter((n) => n !== null && n > 0);
    if (!nums.length) return null;
    return { start: Math.min.apply(null, nums), end: Math.max.apply(null, nums) };
  }

  if (typeof value === 'number') {
    return value > 0 ? { start: value, end: value } : null;
  }

  const s = String(value).trim();
  if (!s) return null;

  // 先剥掉"第…节"这类包装
  const stripped = s.replace(/^第/, '').replace(/节$/, '').trim();

  // 范围写法："1-2" / "1~2" / "1至2" / "一-二"
  const range = stripped.match(/^(.+?)\s*[-~至—–]\s*(.+)$/);
  if (range) {
    const a = cnToNumber(range[1].trim());
    const b = cnToNumber(range[2].trim());
    if (a !== null && b !== null && a > 0 && b > 0) {
      return { start: Math.min(a, b), end: Math.max(a, b) };
    }
    return null;
  }

  // 连续中文写法："一二" -> 1..2、"三四" -> 3..4
  if (/^[一二三四五六七八九十两]{2,3}$/.test(stripped)) {
    const first = cnToNumber(stripped[0]);
    const last = cnToNumber(stripped[stripped.length - 1]);
    if (first !== null && last !== null && first > 0 && last > 0) {
      return { start: Math.min(first, last), end: Math.max(first, last) };
    }
  }

  const n = cnToNumber(stripped);
  if (n !== null && n > 0) return { start: n, end: n };
  return null;
}

/**
 * 归一化周次。返回升序去重的数字数组。
 *
 * 接受："1-16"、"1-16周"、"1,3,5"、"1~16"、"第1-16周"、"一至十六周"。
 * 只给单双周（"单周"）时返回空数组——周次要靠 oddEven 表达，
 * 不能自作主张填 1-16。
 */
function normalizeWeeks(value) {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) {
    const nums = [];
    value.forEach((v) => { normalizeWeeks(v).forEach((n) => nums.push(n)); });
    return Array.from(new Set(nums)).sort((a, b) => a - b);
  }

  const s = String(value).trim()
    .replace(/^第/, '')
    .replace(/周$/, '')
    .replace(/周/g, ',')       // "1-8周,10-16周" -> "1-8,10-16"
    .trim();
  if (!s) return [];

  const out = [];
  s.split(/[,，;；、\s]+/).forEach((part) => {
    if (!part) return;
    const range = part.match(/^(.+?)\s*[-~至—–]\s*(.+)$/);
    if (range) {
      const a = cnToNumber(range[1].trim());
      const b = cnToNumber(range[2].trim());
      if (a !== null && b !== null && a > 0 && b > 0) {
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        // 上限保护：一学期不会超过 30 周，防止模型给了"1-100"就生成一堆垃圾
        for (let i = lo; i <= Math.min(hi, 30); i++) out.push(i);
      }
      return;
    }
    const n = cnToNumber(part);
    if (n !== null && n > 0 && n <= 30) out.push(n);
  });
  return Array.from(new Set(out)).sort((a, b) => a - b);
}

/** 归一化单双周。返回 0=不限 / 1=单周 / 2=双周。 */
function normalizeOddEven(value) {
  if (value === undefined || value === null || value === '') return 0;
  if (typeof value === 'number') {
    if (value === 1 || value === 2) return value;
    return 0;
  }
  const s = String(value).trim();
  if (!s) return 0;
  // "单"要先判：'单双周' 里同时含"单"和"双"
  if (s.indexOf('单') >= 0) return 1;
  if (s.indexOf('双') >= 0) return 2;
  return 0;
}

/** 归一化教师名。去掉"老师/教授"后缀，多个教师用、分隔统一。 */
function normalizeTeacher(value) {
  if (value === undefined || value === null) return '';
  if (Array.isArray(value)) {
    return value.map((v) => normalizeTeacher(v)).filter(Boolean).join('、');
  }
  return String(value).trim()
    .replace(/[（(].*?[)）]/g, '')  // 去掉括号里的备注，如"张三(主讲)"
    .replace(/(老师|教师|教授|讲师)$/, '')
    .replace(/[，,;；\/]+/g, '、')
    .replace(/^、|、$/g, '')
    .trim();
}

/** 归一化地点：去掉换行与多余空格，但**不删**任何内容（"待定"也是有意义的信息）。 */
function normalizeLocation(value) {
  if (value === undefined || value === null) return '';
  return String(value).replace(/\s+/g, ' ').trim();
}

/**
 * 校验：返回错误信息数组。空数组表示这门课可以进预览。
 *
 * 判定标准刻意**宽松**：只要能确定"哪门课、星期几"，就让它进预览，
 * 缺的节次/周次由用户补。理由：任务要求"信息缺失"必须让用户看见并补全，
 * 如果这里直接把缺节次的课拒掉，用户根本不知道识别漏了什么，
 * 只会以为"课表就这些课"。
 *
 * 真正无法使用的只有两种：**没有课程名**（不知道是什么课）
 * 或**没有星期**（不知道排在哪天）——这两种连"让用户补"的锚点都没有。
 */
function validateCourse(course) {
  const errors = [];
  if (!course) return ['课程数据为空'];
  if (!course.name) errors.push('缺少课程名');
  if (!course.dayOfWeek) errors.push('缺少星期');
  return errors;
}

/** 结构上是否可用于入库（不能有 0 值字段，否则会写出无效课程）。 */
function isImportable(course) {
  const c = course || {};
  return !!(c.name && c.dayOfWeek && c.startSection);
}

/**
 * 把任意来源的原始课程对象归一化成统一结构。
 *
 * @param {object} raw 原始数据，字段名可以是各种别名
 * @returns {{course: object|null, missing: string[], notes: string[], errors: string[]}}
 *   course 为 null 表示这条数据没法用（errors 里说明原因）；
 *   missing 列出识别不到、需要用户补的字段；
 *   notes   记录我们做过的归一化动作（让用户看得见"我们改了什么"）。
 */
function normalizeCourse(raw) {
  const notes = [];
  const missing = [];

  if (!raw || typeof raw !== 'object') {
    return { course: null, missing: [], notes: [], errors: ['课程数据不是对象'] };
  }

  // ---- 课程名：接受 name/course/courseName/title 等别名 ----
  const name = String(
    raw.name !== undefined ? raw.name
      : raw.courseName !== undefined ? raw.courseName
        : raw.course !== undefined ? raw.course
          : raw.title !== undefined ? raw.title : ''
  ).trim();
  if (!name) missing.push('name');

  // ---- 星期 ----
  const dayRaw = raw.dayOfWeek !== undefined ? raw.dayOfWeek
    : raw.weekday !== undefined ? raw.weekday
      : raw.day !== undefined ? raw.day : raw.week;
  const dayOfWeek = normalizeDayOfWeek(dayRaw);
  if (!dayOfWeek) {
    missing.push('dayOfWeek');
    if (dayRaw !== undefined && dayRaw !== null && String(dayRaw).trim() !== '') {
      // 给了但认不出来，要说出来——这通常意味着模型给了一个奇怪的值
      notes.push('无法识别的星期写法：' + String(dayRaw).slice(0, 10));
    }
  }

  // ---- 节次：接受 startSection/endSection，也接受 sections/section/period ----
  let startSection = null;
  let endSection = null;
  const rawStart = raw.startSection !== undefined ? raw.startSection
    : raw.start !== undefined ? raw.start
      : raw.section !== undefined ? raw.section
        : raw.sections !== undefined ? raw.sections
          : raw.period !== undefined ? raw.period : raw.periods;

  if (rawStart !== undefined && rawStart !== null && rawStart !== '') {
    const sec = normalizeSections(rawStart);
    if (sec) {
      startSection = sec.start;
      // 显式给了 endSection 就以它为准，否则用范围解析出的 end
      const rawEnd = raw.endSection !== undefined ? raw.endSection : raw.end;
      if (rawEnd !== undefined && rawEnd !== null && rawEnd !== '') {
        const e = cnToNumber(rawEnd);
        if (e !== null && e >= sec.start) {
          endSection = e;
        } else {
          notes.push('结束节次无法识别，已按 ' + sec.start + '-' + sec.end + ' 处理');
          endSection = sec.end;
        }
      } else {
        endSection = sec.end;
      }
    } else {
      notes.push('无法识别的节次写法：' + String(rawStart).slice(0, 10));
    }
  } else if (raw.endSection !== undefined && raw.endSection !== null && raw.endSection !== '') {
    // 只给了结束节次 -> 当作单节
    const e = cnToNumber(raw.endSection);
    if (e !== null) {
      startSection = e;
      endSection = e;
      notes.push('只有结束节次，已按单节 ' + e + ' 处理');
    }
  }
  if (!startSection) missing.push('startSection');
  if (!endSection) missing.push('endSection');

  // ---- 周次 ----
  const rawWeeks = raw.weeks !== undefined ? raw.weeks
    : raw.weekRange !== undefined ? raw.weekRange
      : raw.weekList !== undefined ? raw.weekList : raw.weekNo;
  const weeks = normalizeWeeks(rawWeeks);
  if (!weeks.length) missing.push('weeks');

  // ---- 单双周 ----
  const oddEven = normalizeOddEven(
    raw.oddEven !== undefined ? raw.oddEven
      : raw.parity !== undefined ? raw.parity : raw.weekType
  );

  // ---- 地点 / 教师 ----
  const location = normalizeLocation(
    raw.location !== undefined ? raw.location
      : raw.place !== undefined ? raw.place
        : raw.room !== undefined ? raw.room : raw.classroom
  );
  const teacher = normalizeTeacher(
    raw.teacher !== undefined ? raw.teacher : raw.teachers
  );

  const course = {
    name: name,
    dayOfWeek: dayOfWeek || 0,
    startSection: startSection || 0,
    endSection: endSection || (startSection || 0),
    weeks: weeks,
    oddEven: oddEven,
    location: location,
    teacher: teacher
  };

  const errors = validateCourse({
    name: course.name,
    dayOfWeek: course.dayOfWeek,
    startSection: course.startSection,
    endSection: course.endSection
  });

  if (errors.length) return { course: null, missing: missing, notes: notes, errors: errors };
  return { course: course, missing: missing, notes: notes, errors: [] };
}

/**
 * 批量归一化。带 `_src` 原始行号，方便界面回指到"第 N 条识别结果"。
 *
 * @returns {{courses: Array, rejected: Array, missingCount: number, importable: number}}
 *   courses    —— 能进预览的（至少有课程名 + 星期）。可能仍缺节次/周次，
 *                 由用户在界面上补；每条带 `_importable` 标记是否已完整。
 *   rejected   —— 连名字或星期都没有的，**不静默丢弃**：
 *                 静默丢弃会让用户以为"课表就这些课"，其实是有几条没识别出来。
 *   importable —— 其中可以直接入库的条数，界面据此给出"还有 N 条要补"的提示。
 */
function normalizeCourses(rawList) {
  const list = Array.isArray(rawList) ? rawList : [];
  const courses = [];
  const rejected = [];
  let missingCount = 0;
  let importable = 0;

  list.forEach((raw, i) => {
    const r = normalizeCourse(raw);
    if (r.course) {
      const ready = isImportable(r.course);
      if (ready) importable++;
      courses.push(Object.assign({}, r.course, {
        // 记下每条课缺了什么、我们改过什么，界面据此给提示
        _missing: r.missing,
        _notes: r.notes,
        _src: i,
        _importable: ready
      }));
      if (r.missing.length) missingCount++;
    } else {
      rejected.push({ index: i, raw: raw, errors: r.errors });
    }
  });

  return {
    courses: courses,
    rejected: rejected,
    missingCount: missingCount,
    importable: importable
  };
}

/**
 * 转成 CSV 行数组，复用既有 CSV 导入通道：
 * 课程名,星期,开始节次,结束节次,周次,单双周,地点,教师
 *
 * 这样"AI 识别的课表"和"用户自己写的 CSV"走的是同一套入库逻辑，
 * 不会出现两条路行为不一致的问题。
 */
function courseToRow(course) {
  const c = course || {};
  const oddEven = c.oddEven === 1 ? '单周' : c.oddEven === 2 ? '双周' : '';
  return [
    c.name || '',
    c.dayOfWeek ? DAY_NAMES[c.dayOfWeek] : '',
    c.startSection ? String(c.startSection) : '',
    c.endSection ? String(c.endSection) : '',
    (c.weeks && c.weeks.length) ? weeksToText(c.weeks) : '',
    oddEven,
    c.location || '',
    c.teacher || ''
  ];
}

/** 周次数组 -> 紧凑文本（1,2,3,7,8 -> "1-3,7-8"），便于界面显示与落库。 */
function weeksToText(weeks) {
  const nums = (Array.isArray(weeks) ? weeks : [])
    .map((n) => Number(n))
    .filter((n) => n > 0)
    .sort((a, b) => a - b);
  if (!nums.length) return '';

  const uniq = Array.from(new Set(nums));
  const parts = [];
  let start = uniq[0];
  let prev = uniq[0];
  for (let i = 1; i < uniq.length; i++) {
    if (uniq[i] === prev + 1) {
      prev = uniq[i];
      continue;
    }
    parts.push(start === prev ? String(start) : start + '-' + prev);
    start = uniq[i];
    prev = uniq[i];
  }
  parts.push(start === prev ? String(start) : start + '-' + prev);
  return parts.join(',');
}

/**
 * 给界面用的一句话摘要，如"周一 1-2节 · 1-16周 · A101"。
 * 页面只负责摆放，文案在这里统一生成，便于测试。
 */
function describeCourse(course) {
  const c = course || {};
  const bits = [];
  if (c.dayOfWeek && DAY_NAMES[c.dayOfWeek]) bits.push(DAY_NAMES[c.dayOfWeek]);
  if (c.startSection) {
    // endSection 缺失或与 start 相同时按单节显示，不要输出 "5-undefined节"
    const end = c.endSection || c.startSection;
    bits.push(end === c.startSection
      ? c.startSection + '节'
      : c.startSection + '-' + end + '节');
  }
  if (c.weeks && c.weeks.length) bits.push(weeksToText(c.weeks) + '周');
  if (c.oddEven === 1) bits.push('单周');
  if (c.oddEven === 2) bits.push('双周');
  if (c.location) bits.push(c.location);
  if (c.teacher) bits.push(c.teacher);
  return bits.join(' · ');
}

/**
 * 判断同一门课是否重复（用于识别结果内部去重、以及与已有课程比对）。
 * 比较 name + dayOfWeek + startSection + endSection。
 * 注意：地点/教师不同仍算同一门课——同一门课换教室很常见，
 * 应该让用户决定是改还是加，不该由代码静默判重。
 */
function courseKey(course) {
  const c = course || {};
  return [c.name || '', c.dayOfWeek || 0,
    c.startSection || 0, c.endSection || 0].join('|');
}

/**
 * 跟已有课程比对，标出哪些是新增、哪些疑似重复。
 * 只给标记，**不自动合并**——合并是用户的决定。
 */
function compareWithExisting(courses, existing) {
  const existSet = {};
  (Array.isArray(existing) ? existing : []).forEach((c) => {
    existSet[courseKey(c)] = true;
  });
  return (Array.isArray(courses) ? courses : []).map((c) => Object.assign({}, c, {
    duplicate: existSet[courseKey(c)] === true
  }));
}

module.exports = {
  FIELDS,
  FIELD_LABELS,
  DAY_NAMES,
  cnToNumber,
  normalizeDayOfWeek,
  normalizeSections,
  normalizeWeeks,
  normalizeOddEven,
  normalizeTeacher,
  normalizeLocation,
  validateCourse,
  isImportable,
  normalizeCourse,
  normalizeCourses,
  courseToRow,
  weeksToText,
  describeCourse,
  courseKey,
  compareWithExisting
};
