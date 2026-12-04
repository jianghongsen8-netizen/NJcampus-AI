/**
 * 自然语言待办解析：把"周三下午交实验报告"这类输入交给大模型，
 * 转成待办的结构化字段。
 *
 * 设计要点（为什么不直接把用户原话丢给模型就完事）：
 *   1. **日期必须由代码兜底**。大模型算"下周三"经常算错一天，
 *      所以模型只负责*理解意图*并给出候选日期，最终日期会经过
 *      `resolveDate` 的确定性规则再归一化一次。
 *   2. **解析与调用分离**。`normalizeTask` 是纯函数，可以脱离网络测试；
 *      `parse` 才负责调用模型。这样"模型返回乱七八糟"的情况能被覆盖到。
 *   3. **失败要能回退**。用户输入"明天交作业"时，即使模型挂了，
 *      日期这部分仍可由代码解析出来（见 resolveDate 的 fallback）。
 */
// ---------- 自带的基础日期工具 ----------
// 这几个函数刻意本地定义，不 require utils/date.js：
//   本文件与云函数目录下的副本保持一致，而云函数目录里
//   只有它自己，没有 utils/date.js。写成自包含的单文件，同步才不会缺依赖。
// 只需同步这一个文件，比拖着 date.js 一起同步更不容易出错。

// 唯一的外部依赖：统一课程结构（课表识别用）。
// 它和本文件在同一个 SYNC_MAP 批次里，两边都会落到同一目录
// （小程序侧是 utils/，云函数侧是 aiParse/lib/），所以 './courseStruct.js'
// 在两种环境下都解析得到，不需要按环境分支。
const courseStruct = require('./courseStruct.js');

/** 补零。 */
function pad2(n) {
  return n < 10 ? '0' + n : '' + n;
}

/** YYYY-MM-DD（按**传入 Date 的本地分量**格式化，用于已知本地时间的场合）。 */
function formatDate(d) {
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

/**
 * 按**北京时间（UTC+8）**取当天日期字符串。
 *
 * 为什么不能直接用 `new Date()` 的本地方法（原实现是这样，是个潜在缺陷）：
 *   这个文件同时被"小程序端"和"云函数端"使用（见 SYNC_MAP）。
 *   - 小程序端：运行在**用户手机**上，中国用户手机时区就是 UTC+8，本地方法没问题。
 *   - 云函数端：运行在**腾讯云服务器**上，而腾讯云函数的时区是 **UTC**。
 *     北京时间比 UTC 早 8 小时，于是**北京时间 00:00~08:00 这段，UTC 还是前一天**。
 *     此时用户说「明天交作业」，云端会把"今天"当成昨天，于是「明天」被算成**今天**
 *     —— 整整差一天。这是本产品的核心功能（把自然语言变日期），影响面不小。
 *
 * 为什么"统一按 UTC+8"是安全的（两种环境下结果相同）：
 *   本产品的用户是中国校园用户，其设备恒在 UTC+8。所以
 *   "设备本地时区"与"UTC+8"对客户端来说是同一个东西 —— 改完之后客户端行为**不变**，
 *   云端行为从"取决于服务器时区"变成"确定按北京时间"。
 *   因此这不是"调整业务语义"，而是**把原本依赖环境的隐含假设写成明确约束**。
 *
 * 实现照抄 `cloudfunctions/dailySummary/index.js:15` 的 `beijingNow()`，
 * 保持两条链路口径一致（那个函数此前已经做过同样的修正，本文件漏了）。
 *
 * 注意：只替换"取今天"这一处（`todayStr`）；`formatDate` 仍按本地分量工作，
 * 因为它的调用方传的是已经算好的 Date（如 `parseDate` 的结果），
 * 那些场景本就不涉及"服务器时区是几点"这个问题。
 */
function todayStr() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
}

/** 解析 YYYY-MM-DD 为本地时间 Date。 */
function parseDate(str) {
  const p = String(str).split('-').map(Number);
  return new Date(p[0], p[1] - 1, p[2]);
}

/** 加天数。 */
function addDays(str, n) {
  const d = parseDate(str);
  d.setDate(d.getDate() + n);
  return formatDate(d);
}

/** 周一=1 ... 周日=7。 */
function weekday(str) {
  const w = parseDate(str).getDay();
  return w === 0 ? 7 : w;
}

/** 该日期所在周的周一。 */
function getMonday(str) {
  const d = parseDate(str);
  d.setDate(d.getDate() - (weekday(str) - 1));
  return formatDate(d);
}

const WEEK_NAMES = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

// ---------- 规则层的相对日期解析（不依赖模型） ----------

/** 中文数字 -> 数值，用于"周三/礼拜天"这类写法。 */
const CN_NUM = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7, 七: 7 };

// 中文数字字符类里也必须包含"两"，否则"两天后"匹配不到（实测踩过这个坑）。
const CN_NUM_CLASS = '[0-9一二两三四五六七八九十]';
const DAY_OFFSET_RE = new RegExp('(' + CN_NUM_CLASS + '{1,2})\\s*天\\s*(?:后|以后|之后)');
// "两周后""3个星期后"——实测模型能算对但规则算不出，2026-12-02 说"两周后"应得 12-16
const WEEK_OFFSET_RE = new RegExp('(' + CN_NUM_CLASS + '{1,2})\\s*(?:个)?\\s*(?:周|星期|礼拜)\\s*(?:后|以后|之后)');

// 独立的时段词（用于从正文里剥离）。注意：**不要用后行断言 (?<!...) 实现前置边界**，
// 实测该运行时（DevTools 自带 Node v22.16.0 / Electron）不支持后行断言，
// 会静默匹配失败。改用回调里手工判断前一个字符。
const PERIOD_RE = /(上午|早上|中午|下午|晚上|傍晚)(?![茶饭餐睡])/g;
const CJK_RE = /[\u4e00-\u9fa5]/;

/**
 * 从文本里解析"周X / 星期X / 礼拜X"，返回 1-7（周一=1）。
 * 支持"下周三""这周五"这类前缀，但**只影响基准周**，具体见 resolveDate。
 */
function weekdaysInText(text) {
  const out = [];
  const re = /(下下|下|这|本)?\s*(?:周|星期|礼拜)\s*([一二三四五六日天1-7])/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const raw = m[2];
    const day = CN_NUM[raw] || Number(raw);
    if (day >= 1 && day <= 7) {
      out.push({ prefix: m[1] || '', day });
    }
  }
  return out;
}

/** 解析"今天/明天/后天/大后天"。 */
function relativeDaysInText(text) {
  if (/大后天/.test(text)) return 3;
  if (/后天/.test(text)) return 2;
  if (/明天|明日/.test(text)) return 1;
  if (/今天|今日/.test(text)) return 0;
  return null;
}

/** 解析"3天后""两天后"这类偏移。 */
function offsetDaysInText(text) {
  const m = DAY_OFFSET_RE.exec(text);
  if (!m) return null;
  const n = CN_NUM[m[1]] || Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

/** 解析"两周后""3周后"这类周数偏移，换算成天数。 */
function offsetWeeksInText(text) {
  const m = WEEK_OFFSET_RE.exec(text);
  if (!m) return null;
  const n = CN_NUM[m[1]] || Number(m[1]);
  return Number.isFinite(n) ? n * 7 : null;
}

/**
 * 解析时间，返回 { time: 'HH:mm'|'', allDay: bool, inferred: bool }。
 * inferred=true 表示时间是从"上午/下午/晚上"这类词推出来的，不是用户明确说的钟点。
 */
function timeInText(text) {
  // 明确钟点：14:30 / 14点30 / 下午3点半 / 8点 / 下午三点 / 三点半
  const hm = /(\d{1,2})\s*[:：]\s*(\d{1,2})/.exec(text);
  if (hm) {
    return { time: pad2(Math.min(23, Number(hm[1]))) + ':' + pad2(Math.min(59, Number(hm[2]))), allDay: false, inferred: false };
  }
  // 钟点可以写成阿拉伯数字，也可以写成中文数字（"三点""十一点半"）。
  // 之前只认阿拉伯数字，于是"周三下午三点"里"三点"没被识别成钟点，
  // 直接落到下面的"只有时段词"分支给成 09:00——比不解析还糟：
  // 云端模型已经算出 15:00，却被这条错误规则覆盖掉。
  // 注意时段词可能在钟点前面（"下午三点"）也可能在后面（"三点下午"），两种都要认。
  const HOUR = '(\\d{1,2}|[一二两三四五六七八九十]{1,3})';
  const PERIOD = '(上午|早上|中午|下午|晚上|傍晚)';
  const PERIOD_RE = /^(上午|早上|中午|下午|晚上|傍晚)$/;
  // 时段词在钟点前："下午三点" / "下午3点半"
  const reBefore = new RegExp(PERIOD + '\\s*' + HOUR + '\\s*[点时]\\s*(?:半|(\\d{1,2})\\s*分?)?');
  // 时段词在钟点后："三点下午" / "3点半下午"
  const reAfter = new RegExp(HOUR + '\\s*[点时]\\s*(?:半|(\\d{1,2})\\s*分?)?\\s*' + PERIOD);
  // 没有时段词："三点" / "3点半"
  const reBare = new RegExp(HOUR + '\\s*[点时]\\s*(?:半|(\\d{1,2})\\s*分?)?');
  // 顺序很重要：只有 reBefore / reAfter 都没命中时才退回 reBare。
  // 否则"三点下午"会先被 reBare 吃掉前半截，得到 03:00 这种错答案。
  const cn = reBefore.exec(text) || reAfter.exec(text) || reBare.exec(text);
  if (cn) {
    // 三组的捕获组顺序不同：reBefore 是 [1]=时段 [2]=钟点 [3]=分，
    // reAfter / reBare 是 [1]=钟点 [2]=分 [3]=时段（reBare 没有时段）。
    // 用"第一组是不是时段词"来判断走的是哪条正则，比数 capture 个数可靠。
    const isBefore = PERIOD_RE.test(cn[1] || '') && cn.length === 4;
    const hourRaw = isBefore ? cn[2] : cn[1];
    const minuteRaw = isBefore ? cn[3] : cn[2];
    const period = isBefore ? (cn[1] || '') : (cn[3] || '');
    const hourText = /^\d+$/.test(hourRaw) ? Number(hourRaw) : cnNumValue(hourRaw);
    if (hourText !== null) {
      let h = hourText;
      const minute = minuteRaw ? Number(minuteRaw) : (/半/.test(cn[0]) ? 30 : 0);
      // 下午/晚上说"3点"指 15 点；但已经说"15点"就不要再加 12
      if ((period === '下午' || period === '晚上' || period === '傍晚') && h < 12) h += 12;
      if (period === '中午' && h < 12) h += 12;
      if (h >= 0 && h <= 23) {
        return { time: pad2(h) + ':' + pad2(Math.min(59, minute)), allDay: false, inferred: false };
      }
    }
  }
  // 只有时段词，没有钟点 -> 给一个合理默认值，并标记为"推断"
  if (/上午|早上/.test(text)) return { time: '09:00', allDay: false, inferred: true };
  if (/中午/.test(text)) return { time: '12:00', allDay: false, inferred: true };
  if (/下午/.test(text)) return { time: '15:00', allDay: false, inferred: true };
  if (/晚上|傍晚/.test(text)) return { time: '20:00', allDay: false, inferred: true };
  return { time: '', allDay: true, inferred: false };
}

/**
 * 中文数字 -> 数值，仅覆盖 1~24 这种钟点会出现的范围（"十一""二十三"）。
 * 超范围或认不出来返回 null，由调用方决定怎么兜底——**不猜**。
 */
function cnNumValue(s) {
  const str = String(s || '').trim();
  if (!str) return null;
  if (CN_NUM[str] !== undefined) return CN_NUM[str];
  // 十一 / 二十 / 二十三
  const m = /^([一二两三四五六七八九])?十([一二三四五六七八九])?$/.exec(str);
  if (m) {
    const tens = m[1] ? CN_NUM[m[1]] : 1;
    const ones = m[2] ? CN_NUM[m[2]] : 0;
    return tens * 10 + ones;
  }
  return null;
}

/**
 * 由文本 + 基准日期确定最终日期。返回 YYYY-MM-DD，无法确定则返回 ''。
 *
 * @param {string} text  用户输入
 * @param {string} today YYYY-MM-DD 基准日（注入以便测试）
 */
function resolveDate(text, today) {
  const base = today || todayStr();
  const src = String(text || '');

  const offset = offsetDaysInText(src);
  if (offset !== null) return addDays(base, offset);

  // "两周后"：必须在"周X"之前判断，否则会被当成"周"来解析
  const weeksOffset = offsetWeeksInText(src);
  if (weeksOffset !== null) return addDays(base, weeksOffset);

  const rel = relativeDaysInText(src);
  if (rel !== null) return addDays(base, rel);

  const weeks = weekdaysInText(src);
  if (weeks.length) {
    // 取第一个出现的星期
    const { prefix, day } = weeks[0];
    const cur = weekday(base); // 1-7
    if (prefix === '下下') {
      // 下下周的同一天
      return addDays(base, (7 - cur) + 7 + day);
    }
    if (prefix === '下') {
      // 下一个自然周（以周一为界）里的第 day 天
      const toNextMonday = 8 - cur; // 下周一距今的天数
      return addDays(base, toNextMonday + (day - 1));
    }
    if (prefix === '这' || prefix === '本') {
      // getMonday 返回的就是 YYYY-MM-DD 字符串，不要再套 formatDate
      const monday = getMonday(base);
      return addDays(monday, day - 1);
    }
    // 无前缀："最近的那个周X"。
    //
    // 原来的写法是"若已过则顺延到下周"（`delta >= 0 ? delta : delta + 7`），
    // 但 "已过" 和 "昨天" 不是一回事 —— 昨天同样是"已过"，却被推到了 6 天后。
    // 实测（今天 2026-12-03 周四）：
    //   "周三" -> 2026-12-09   （跳到了下周三）
    //   "本周三" -> 2026-12-02 （真实的本周三）
    //   "下周三" -> 2026-12-09 （与"周三"撞成同一天）
    // "周三" 和 "下周三" 落到同一天显然不对，而且聊天/通知里"昨天说的周三"
    // 会被算成下周。改成最近的那个：昨天就是昨天，前天及更早才理解成下周。
    const delta = day - cur;
    return addDays(base, delta >= -1 ? delta : delta + 7);
  }

  // 显式日期 2026-09-01 或 9月1日 / 9/1
  const iso = /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(src);
  if (iso) return iso[1] + '-' + pad2(Number(iso[2])) + '-' + pad2(Number(iso[3]));
  const md = /(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/.exec(src);
  if (md) {
    const year = Number(base.slice(0, 4));
    const candidate = year + '-' + pad2(Number(md[1])) + '-' + pad2(Number(md[2]));
    // 若该日期已过，认为是明年
    return candidate >= base ? candidate : (year + 1) + candidate.slice(4);
  }
  return '';
}

/** 去掉文本里的时间描述，得到待办正文。 */
function stripTimeWords(text) {
  return String(text || '')
    .replace(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/g, ' ')
    .replace(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/g, ' ')
    .replace(/(下下|下|这|本)?\s*(?:周|星期|礼拜)\s*[一二三四五六日天1-7]/g, ' ')
    .replace(/大后天|后天|明天|明日|今天|今日/g, ' ')
    .replace(new RegExp(DAY_OFFSET_RE.source, 'g'), ' ')
    .replace(new RegExp(WEEK_OFFSET_RE.source, 'g'), ' ')
    // 时间区间："10点到12点" 只取起点，终点整段丢掉（实测这里会残留一个"到"）
    .replace(/[到至]\s*\d{1,2}\s*[点时](?:\s*\d{1,2}\s*分?)?/g, ' ')
    .replace(/(上午|早上|中午|下午|晚上|傍晚)?\s*\d{1,2}\s*[:：]\s*\d{1,2}/g, ' ')
    .replace(/(上午|早上|中午|下午|晚上|傍晚)?\s*\d{1,2}\s*[点时](?:\s*\d{1,2}\s*分?|\s*半)?/g, ' ')
    // 兜底：上面几条都要求带钟点，因此"后天下午交作业"这类只有时段词的情况会残留"下午"。
    // 只在"时段词前面不是汉字"时才删除，否则会把"两天后下午开会"里的"两天后"破坏掉
    // （"…后[下午]…" 会跨词匹配）。后行断言在本运行时不可用，所以用回调判断。
    .replace(PERIOD_RE, (match, _word, offset, whole) => {
      const prev = offset > 0 ? whole.charAt(offset - 1) : '';
      return CJK_RE.test(prev) ? match : ' ';
    })
    // 收尾的介词："8点前交作业"去掉时间后还剩"前交作业"
    .replace(/(?:之前|以前|前)\s*(?=[\u4e00-\u9fa5])/g, ' ')
    .replace(/[，,。.、；;]\s*/g, ' ')
    .replace(/^\s*(要|需|需要|记得|提醒我|帮我|请)\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 地点后缀词。
 *
 * 只有带这些后缀的词才被认为是地点。这是**刻意的保守设计**：
 * 只认"AD17会议室""实验楼"这类有明确场所后缀的词，
 * 不去猜"和张老师"里的"张老师"是不是地点——猜错的地点比没有地点更糟，
 * 因为用户会照着错误的地点跑一趟。
 */
const PLACE_SUFFIXES = [
  '会议室', '教室', '实验室', '办公室', '自习室', '阅览室', '报告厅',
  '体育馆', '图书馆', '食堂', '宿舍', '操场', '礼堂', '机房', '琴房',
  '活动室', '活动中心', '篮球场', '足球场', '羽毛球馆', '游泳馆',
  '教学楼', '实验楼', '综合楼', '校医院'
];

/** 地点前缀允许出现的字符：汉字、字母、数字。 */
const PLACE_PREFIX_CHAR = /[\u4e00-\u9fa5A-Za-z0-9]/;

/**
 * 绝不能作为地点前缀的**功能词**。
 *
 * 判断标准：这些字**不可能**出现在地点名里。
 * 反面例子（踩过）：我一度把"第"也放进来，于是"第三会议室"被切成
 * "三会议室"；把"点"放进来又让"下午2点校医院"被切成"2点校医院"。
 * 所以像 第/东西南北/新老/大小/上下/一二三 这类**可能出现在地名里**的字
 * 一律不进表——宁可多带一点，也不要把地点名切碎。
 *
 * 这个词表解决的是：前缀往前扫时，不能越过动词、介词、连词、助词和标点。
 * 没有它，`改到第三会议室` 会抽成"改到第三会议室"、
 * `和室友去食堂吃饭` 会抽成"和室友去食堂"。
 */
const PLACE_PREFIX_STOP = '去到来往从在和跟与于对把被是的了着过就都也还又很太'
  // 时间量词：挡住"下午2点校医院"这类"时间+地点"连写，避免把时间当地点前缀
  + '点分秒号'
  + '，,。.、；;：:！!？?（）()【】[]《》<>"\''
  + ' \t\n';

/**
 * 从一句话里抽出地点（规则兜底）。
 *
 * 为什么需要它：模型经常把"AD17会议室开组会"整句当作事务内容，
 * place 留空。地点只是**可选**信息，丢了不影响正确性，但用户就看不到
 * "去哪做"——而"地点"正是本项目订阅消息里的一个字段。
 * 所以模型没给出时，用规则从原文里捞一次。
 *
 * 设计原则：**宁可抽不出，也不抽错**。
 * 抽错的地点比没有地点更糟——用户会照着错误的地点跑一趟。
 * 所以只认带明确场所后缀（会议室/图书馆/教学楼…）的词。
 *
 * @param {string} text 原始输入
 * @returns {string} 地点，没找到返回空字符串
 */
function extractPlaceByRules(text) {
  const s = String(text || '');
  if (!s) return '';
  let best = '';
  // 已经"属于"某个地点的位置，短后缀不许再吃它们。
  // 例：「实验楼B203」里后缀"楼"能匹配，但它的前缀扫描会把"实验楼"
  //     整个吃掉、抽出"实验楼B"；而更长的后缀"实验楼"已覆盖这段。
  // 所以位置一旦被长后缀占用，就标记出来。
  const taken = {};
  // 按后缀长度倒序，长的先匹配 => 已有的占位属于更长的地点名
  const suffixes = PLACE_SUFFIXES.slice().sort((a, b) => b.length - a.length);
  for (const suffix of suffixes) {
    let from = 0;
    for (;;) {
      const at = s.indexOf(suffix, from);
      if (at < 0) break;
      from = at + 1;
      if (taken[at]) continue;
      // 往前扫，遇到功能词或已被占用的位置就停
      let start = at;
      while (start > 0) {
        if (taken[start]) break;
        const prev = s.charAt(start - 1);
        if (!PLACE_PREFIX_CHAR.test(prev)) break;
        if (PLACE_PREFIX_STOP.indexOf(prev) >= 0) break;
        start--;
      }
      const candidate = s.slice(start, at + suffix.length);
      // 前缀最多 4 个字符（"第一""西区""AD17"都在这个范围内）。
      // 再长说明前面还有没识别出来的词，不该硬凑。
      if (candidate.length - suffix.length > 4) continue;
      // 后缀后面同属地点名的"房号"要一起带上：「实验楼B203」「A101教室」。
      // 只吃字母数字，不吃汉字——汉字交给下一个后缀自己去匹配。
      let end = at + suffix.length;
      while (end < s.length && /[A-Za-z0-9]/.test(s.charAt(end))) end++;
      const full = s.slice(start, end);
      // 标记本地点覆盖的整段，防止短后缀重复吃
      for (let i = start; i < end; i++) taken[i] = 1;
      if (full.length > best.length) best = full;
    }
  }
  return best.slice(0, 40);
}

/**
 * 把模型返回的字段归一化成待办数据。
 *
 * @param {object} raw   模型返回（可能缺字段、可能胡编日期）
 * @param {string} text  用户原始输入
 * @param {string} today 基准日
 * @returns {{content, date, time, allDay, notes: string[]}}
 */
function normalizeTask(raw, text, today) {
  const notes = [];
  const base = today || todayStr();
  const src = String(text || '');
  const r = raw || {};

  // ---- 正文 ----
  let content = String(r.content || '').trim();
  if (!content) {
    content = stripTimeWords(src);
    if (content) notes.push('正文由本地规则提取（模型未给出内容）');
  }

  // ---- 日期：模型给的先校验，不可信就用规则重算 ----
  let date = String(r.date || '').trim();
  const modelDate = date;
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    notes.push('模型返回的日期格式不合法，已改用本地规则解析');
    date = '';
  }
  const ruled = resolveDate(src, base);
  if (ruled) {
    if (date && date !== ruled) {
      // 规则可判定时以规则为准：模型的相对日期推算不可靠
      notes.push('日期以本地规则为准（模型给 ' + modelDate + '，规则算出 ' + ruled + '）');
    }
    date = ruled;
  } else if (!date) {
    date = base;
    notes.push('未能识别日期，已默认今天');
  }

  // ---- 时间 ----
  let time = String(r.time || '').trim();
  let allDay = r.allDay === true || !time;
  const ruledTime = timeInText(src);
  if (ruledTime.time) {
    if (time && time !== ruledTime.time) {
      notes.push('时间以本地规则为准（模型给 ' + time + '，规则算出 ' + ruledTime.time + '）');
    }
    time = ruledTime.time;
    allDay = false;
    if (ruledTime.inferred) notes.push('时间由「' + time.slice(0, 2) + ' 点」推断，请确认');
  } else if (!time) {
    allDay = true;
  }
  if (!time) allDay = true;

  // ---- 地点 ----
  // 单事务路径以前**完全没有** place：schema 里没有这个字段，提示词也没提，
  // 所以"AD17会议室开组会"的地点无处可放。现在补上，并加规则兜底。
  let place = String(r.place || r.location || '').trim().slice(0, 40);
  if (!place) {
    const ruledPlace = extractPlaceByRules(src);
    if (ruledPlace) {
      place = ruledPlace;
      notes.push('地点由本地规则识别，请确认');
    }
  }

  return {
    content: String(content).slice(0, 60),
    date,
    time: allDay ? '' : time,
    allDay,
    place,
    // 'ai' = 模型给了可用结果；'rule' = 完全靠本地规则（模型没给或调用失败）
    source: raw ? 'ai' : 'rule',
    notes
  };
}

// ---------- 模型调用层 ----------

function toolSchema() {
  return {
    type: 'function',
    function: {
      name: 'create_todo',
      description: '把用户的一句话转换成一条待办事项',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string', description: '待办内容，去掉时间和日期词汇，20 字以内' },
          date: { type: 'string', description: '截止日期，格式 YYYY-MM-DD' },
          time: { type: 'string', description: '时间，格式 HH:mm；没有具体时间则留空字符串' },
          allDay: { type: 'boolean', description: '是否为全天（没有具体时间）' },
          place: {
            type: 'string',
            description: '地点。原文提到具体场所就填，如「AD17会议室」「实验楼B203」；' +
              '没说就留空字符串。注意地点可能出现在句子开头且和事情连在一起' +
              '（「AD17会议室开组会」里地点是「AD17会议室」，事情是「开组会」），' +
              '这种情况也要把地点填出来。'
          }
        },
        required: ['content', 'date']
      }
    }
  };
}

/** 构造提示词：把"今天是几号、星期几"喂给模型，它才能算相对日期。 */
function buildMessages(text, today) {
  const wd = WEEK_NAMES[weekday(today) - 1];
  return [
    {
      role: 'system',
      content: buildSystemPrompt(today, wd) + '\n必须调用 create_todo 工具，不要用纯文本回答。'
    },
    { role: 'user', content: String(text) }
  ];
}

/** 系统提示词正文，文本与图片两条路径共用。 */
function buildSystemPrompt(today, wd) {
  return [
    '你是日程助手，负责把用户提供的信息转成一条待办事项。',
    '今天是 ' + today + '（' + wd + '）。',
    '规则：',
    '1. content 只保留事情本身，不要包含日期和时间词汇。',
    '2. date 一律换算成具体日期 YYYY-MM-DD。"下周三"指下一个自然周的周三。',
    '3. 只有时段（如"下午"）而没有钟点时，time 留空并把 allDay 设为 true。',
    '4. 用户没说日期时，date 用今天。',
    '5. place 填具体场所（如"AD17会议室""实验楼B203""图书馆"），没说就留空字符串。',
    '   注意地点常和事情连写在一起：「AD17会议室开组会」里地点是"AD17会议室"、',
    '   事情是"开组会"；「在实验楼B203交实验报告」里地点是"实验楼B203"。',
    '   这两种情况都要把 place 填出来。'
  ].join('\n');
}

/**
 * 构造图片（多模态）提示词。
 *
 * 图片来自聊天截图、通知海报、作业通知等，里面往往混着大量无关内容，
 * 所以提示词要明确要求"找需要执行的事项"、"忽略闲聊"、"不要复述人名"。
 */
function buildImageMessages(imageUrl, today) {
  const wd = WEEK_NAMES[weekday(today) - 1];
  const instruction = [
    buildSystemPrompt(today, wd),
    '5. 这次输入是**图片**。请先看清图里的文字，再从中找出**需要执行的事项**',
    '   （会议通知、作业截止、报名、集合等），忽略闲聊与无关内容。',
    '6. 图里的日期可能是「周五（12.4）」这类简写，必须换算成完整日期。',
    '7. 地点写进 content（如"AD17会议室开组会"），不要单独成字段。',
    // 原第 8 条是「多个可执行事项时只取最近的一个」——那会**丢信息**，
    // 用户看到只建了一条还以为识别失败。多事务走 parseTransactionsFromImage，
    // 这里（单条工具）保留一个明确的取舍说明，避免模型自由发挥。
    '8. 图里若有多件事，只返回**最先需要处理的一件**，其余交给多事务模式处理。',
    '9. 不要复述图中的人名、群名等隐私信息。',
    '必须调用 create_todo 工具，不要用纯文本回答。'
  ].join('\n');

  return [
    { role: 'system', content: instruction },
    {
      role: 'user',
      content: [
        { type: 'text', text: '请识别这张图片并生成待办。' },
        { type: 'image_url', image_url: { url: String(imageUrl) } }
      ]
    }
  ];
}

/** 从模型响应里取出 tool_call 的参数（容错：有些模型会返回纯文本 JSON）。 */
function extractArgs(response) {
  const choices = (response && response.choices) || [];
  const message = choices.length ? choices[0].message : null;
  const calls = (message && message.tool_calls) || [];
  if (calls.length) {
    const args = calls[0].function && calls[0].function.arguments;
    if (typeof args === 'string') {
      try {
        return JSON.parse(args);
      } catch (e) {
        return null;
      }
    }
    return args || null;
  }
  // 兜底：没有 tool_call 时，尝试把正文当 JSON 解析
  const content = message && message.content;
  if (typeof content === 'string') {
    const m = /\{[\s\S]*\}/.exec(content);
    if (m) {
      try {
        return JSON.parse(m[0]);
      } catch (e) {
        return null;
      }
    }
  }
  return null;
}

/**
 * 只用本地规则解析（不调用模型）。
 * 云函数在模型不可用时用它做降级；也便于前端做即时预览。
 */
function parseByRules(text, today) {
  const base = today || todayStr();
  return Object.assign(normalizeTask(null, text, base), { source: 'rule' });
}

// ---------- 多事务解析（统一事务模型）----------
//
// 为什么要从"一条待办"升级成"多条事务"：
//   聊天截图里经常一口气包含好几件事（"周五组会" + "下周交报告" + "报名截止"）。
//   旧实现强制模型只返回一条，等于**丢信息**——用户看到只建了一条，还以为
//   截图没识别全。现在的契约是：事务可以是 0 个、1 个或 N 个。
//
// 三条不可违反的规则（对应需求里的硬约束）：
//   1. **无行动性信息不创建任务**。识别不出任何需要执行的事 -> 返回空数组，
//      由上层提示"没发现待办"，而不是硬造一条。
//   2. **不确定的信息不猜测**。日期解析不出来时保留原话、把 date 置空、
//      标记缺失字段，并把建议动作降为 clarify（让用户确认），
//      而不是默认成"今天"——猜错日期的待办比没有待办更糟。
//   3. **日期校验仍然由本地规则做最终裁决**。模型负责理解语义（哪句话是事项、
//      地点是哪、关联哪门课），但"周五到底是几号"由 resolveDateByRules 说了算。

/** 事务类型。自由文本在前端展示时需要中文标签。 */
const TX_TYPES = {
  homework: '作业',
  exam: '考试',
  meeting: '会议',
  activity: '活动',
  course: '课程',
  payment: '缴费',
  other: '其它'
};

/** 建议动作。matchActions（任务5）会用同一套取值。 */
const TX_ACTIONS = {
  create: '新建',
  update: '更新',
  supplement: '补充',
  cancel: '取消',
  duplicate: '重复',
  conflict: '冲突',
  clarify: '需要确认',
  ignore: '忽略'
};

/**
 * 一条事务对象的标准结构（字段全集）。这里集中定义，避免前端/云函数
 * 各写一份校验而慢慢分叉。
 *
 * @param {object} raw 模型返回的单条原始对象
 * @param {object} ctx {today, index, courses, text, hasLocalText}
 */
function normalizeTransaction(raw, ctx) {
  const r = raw || {};
  const base = (ctx && ctx.today) || todayStr();
  const srcText = String((ctx && ctx.text) || '');

  // 规则裁决的**范围**：这条事务自己的证据原句，而不是整段输入。
  //
  // 这是一个真实 bug 的修复。原先三条规则（日期/时间/地点）都拿 srcText
  // 去跑，而 srcText 是**整段**输入，于是每条事务都解析出"全文第一个日期、
  // 全文第一个时间"，**并且反过来覆盖模型逐条给出的正确结果**：
  //
  //   输入「周三下午三点交实验报告，周五上午十点开组会」
  //   第二条事务 corrections 里写着：
  //     "日期以本地规则为准（模型给 2026-12-04，规则算出 2026-12-02）"
  //     "时间以本地规则为准（模型给 10:00，规则算出 15:00）"
  //   模型是对的（周五=12-04、十点=10:00），被"规则为准"改成了第一条的值。
  //
  // evidence.quote 本来就是"支撑这条事务的原文句子"，用它做范围既能
  // 保留"规则比模型可靠"的设计，又不会让事务之间互相污染。
  // 没有证据（模型没给）时退回全文，行为与以前一致。
  const evidenceQuote = String(
    (r.evidence && r.evidence.quote) || r.evidence || r.quote || ''
  ).trim();
  const scopeText = evidenceQuote || srcText;

  // 图片路径没有本地文字，规则引擎看不到像素，只能以模型结果为准
  const canRule = !ctx || ctx.hasLocalText !== false;
  const corrections = [];
  const missing = [];

  const id = 'tx' + (((ctx && ctx.index) || 0) + 1);

  // ---- 标题 ----
  let title = String(r.title || r.content || '').trim();
  if (!title && canRule) {
    title = stripTimeWords(srcText);
    if (title) corrections.push('标题由本地规则提取（模型未给出）');
  }
  title = title.slice(0, 60);
  if (!title) missing.push('title');

  // ---- 类型 ----
  // 用 hasOwnProperty 而不是 TX_TYPES[type]：对象键查找会把数字/字符串强制转换，
  // `TX_TYPES[0]`、`TX_TYPES['']` 这类意外输入可能命中原型上的属性。显式判断更稳。
  let type = String(r.type || '').trim();
  if (!Object.prototype.hasOwnProperty.call(TX_TYPES, type)) {
    if (type) corrections.push('模型返回的事务类型「' + type + '」不在约定范围内，已归为 other');
    type = 'other';
  }

  // ---- 时间（关键：规则裁决）----
  const modelDate = String((r.time && r.time.date) || r.date || '').trim();
  const modelTime = String((r.time && r.time.time) || r.time_raw || r.timeText || '').trim();
  const rawTimeText = String((r.time && r.time.raw) || '').trim();

  let date = '';
  let time = '';
  let precision = 'none';

  // 规则裁决日期。范围**优先取模型标注的时间表述**（`time.raw`），
  // 拿不到才退回整句证据。
  //
  // 为什么必须优先 time.raw（真机实测踩到的 bug）：
  // 模型常把**多个分句共用一句 evidence**。输入「记得周五交作业，周日交论文」时，
  // 两条事务的 evidence.quote 都是整句，而 resolveDate 取"第一个出现的星期"，
  // 于是两条都被算成周五（12-04）—— 模型明明答对了周日=12-06，却被规则覆盖：
  //   "日期以本地规则为准（模型给 2026-12-06，规则算出 2026-12-04）"
  // 把一个人的论文存到周四，是产品里最不能接受的一类错。
  // time.raw 是模型**为这一条**标注的时间表述，天然就是逐条的，不会串味。
  const dateScope = rawTimeText || scopeText;

  let ruledScope = '';
  let ruledDate = '';

  if (canRule && dateScope) {
    const ruled = resolveDateByRules(dateScope, base);
    ruledScope = ruled.scope || dateScope;
    ruledDate = (ruled && ruled.date) || '';
    if (ruledDate) {
      // 规则何时可以**驳回模型的日期**：
      //   （a）模型没给日期（规则来补），或
      //   （b）模型给了日期，且它标注的时间表述是"干净的单一时间点"——
      //       此时规则与模型描述的是同一个时间点，分歧只能是"谁算错了"，
      //       规则是确定性的，可以驳回。
      //
      // 反之，只要 raw 里含显式日期、或含两个以上星期词，就说明**两者可能描述的
      // 不是同一个时间点**（规则会改读显式日期／会取到别的分句的星期），此时必须
      // 让模型说了算 —— 模型看的是全句，能分清"周五"和"周日"分别指哪一条。
      // 这是对"规则比模型可靠"那个原设计的收窄：原来"规则认出来就用规则"，
      // 但"规则认出来了"不等于"规则认对的是这一点"。
      //
      // 两个方向都有实证：
      //   驳回正确：raw "周五16:10" 模型给 12-11，规则算出 12-04（既有用例）
      //   不可驳回：raw "本周五（12月5日）晚上7点" 模型给 12-05，规则算出 12-04（真机实测）
      //   不可驳回：raw "周日" + 共享 evidence 里的"周五"，规则取到周五（真机实测）
      const ruleCanOverride = !modelDate || isSingleCleanTimePhrase(rawTimeText);
      if (ruleCanOverride) {
        date = ruledDate;
        // 规则只认出"天"，没认出具体钟点 -> 属于 day 精度
        precision = 'day';
        if (modelDate && modelDate !== ruledDate) {
          corrections.push('日期以本地规则为准（模型给 ' + modelDate + '，规则算出 ' + ruledDate + '）');
        }
      }
    }
  }

  if (!date && modelDate) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(modelDate)) {
      date = modelDate;
      precision = 'day';
      if (canRule) {
        if (ruledDate) {
          // 规则从它自己那段字里算出了**别的**日期 —— 说明规则被别的分句带偏了。
          // 采用模型（它看的是全句，能分清"周五"和"周日"分别指哪条），
          // 但把分歧如实告诉用户：这条会进"需要确认"列表，由用户拍板。
          corrections.push('规则从「' + ruledScope.slice(0, 20) + '」算出 ' + ruledDate
            + '，与模型给的 ' + modelDate + ' 不一致，已采用模型结果，请确认');
        } else {
          corrections.push('模型给了日期但本地规则未识别，已采用模型结果 ' + modelDate + '，请确认');
        }
      }
    }
  }

  // 钟点：文本路径优先用规则（"下午4点10分"这种规则更稳），图片路径信模型
  let ruledTime = { time: '', inferred: false };
  if (canRule && scopeText) ruledTime = timeInText(scopeText);
  if (ruledTime.time) {
    time = ruledTime.time;
    precision = 'datetime';
    if (modelTime && modelTime !== ruledTime.time) {
      corrections.push('时间以本地规则为准（模型给 ' + modelTime + '，规则算出 ' + ruledTime.time + '）');
    }
    if (ruledTime.inferred) corrections.push('时间由「' + time.slice(0, 2) + ' 点」推断，请确认');
  } else if (modelTime && /^\d{1,2}:\d{2}$/.test(modelTime)) {
    time = modelTime.length === 4 ? '0' + modelTime : modelTime;
    precision = 'datetime';
  }

  if (!date && !time) missing.push('time');
  else if (!date) missing.push('date');

  // 图片路径上模型说"这是简写日期"，即使规则也认出来了，也提示用户确认一次；
  // 简写（12.4 / 下周五）是识别错误的常见来源
  if (r.time && r.time.inferred === true && corrections.indexOf('日期为简写，已按当前学年推算，请确认') < 0) {
    corrections.push('日期为简写，已按当前学年推算，请确认');
  }

  // ---- 地点 ----
  // 模型给了就用模型的；没给就用规则从原文捞一次。
  // 为什么要有规则兜底：模型经常把"AD17会议室开组会"整句当 title，
  // place 留空。地点丢了不影响正确性，但用户看不到"去哪做"——
  // 而"地点"正是订阅消息里的一个字段，空着等于这个功能白做。
  let place = String(r.place || r.location || '').trim().slice(0, 40);
  if (!place && canRule && scopeText) {
    const ruled = extractPlaceByRules(scopeText);
    if (ruled) {
      place = ruled;
      corrections.push('地点由本地规则识别，请确认');
    }
  }
  // 地点是从标题里捞出来的 -> 明确告诉用户"两处都有"，避免他以为是 bug。
  // ⚠️ 这个作用域里的提示数组叫 corrections（不是单事务路径的 notes），
  //    写错名字不会报语法错，但**每次命中都会抛 TypeError** 把整条解析搞挂。
  if (place && title && title.indexOf(place) >= 0) {
    corrections.push('地点「' + place + '」与标题重叠（标题保留原样，未做删减）');
  }

  // ---- 关联课程：只在用户自己的课程表里找，找不到就不猜 ----
  //
  // 这里刻意**不**用完整的原文本做匹配。原文本（尤其是聊天截图关联的一段话）
  // 里出现的任何课名都可能属于别的事务，用它匹配会导致"两张不同的待办都被
  // 关联到同一门课"。只认两处证据：
  //   1. 这条事务自己的标题里出现的课名；
  //   2. 模型明确写出的 relatedCourse，但必须同时能在用户课表里找到。
  //      —— 模型凭空编一个课上名时会在这里被挡掉。
  let relatedCourse = '';
  const coursePool = (ctx && ctx.courses) || [];
  if (coursePool.length) {
    const byName = {};
    coursePool.forEach((c) => {
      const name = String((c && c.name) || '').trim();
      if (name) byName[name.toLowerCase()] = name;
    });

    // (1) 标题里出现的课名优先
    const hay = (title + ' ' + String(r.relatedCourse || '')).toLowerCase();
    for (const key in byName) {
      if (hay.indexOf(key) >= 0) { relatedCourse = byName[key]; break; }
    }

    // (2) 模型给的课名对不上用户课表 -> 不采信，并明确告知
    const modelCourse = String(r.relatedCourse || '').trim();
    if (modelCourse && !byName[modelCourse.toLowerCase()]) {
      corrections.push('模型提到的课程「' + modelCourse.slice(0, 20) + '」不在你的课程表中，未做关联');
    }
  }

  // ---- 原始证据 ----
  const evidence = String((r.evidence && r.evidence.quote) || r.evidence || r.quote || '').trim().slice(0, 200);

  // ---- 建议动作 ----
  let action = String(r.action || '').trim();
  if (!Object.prototype.hasOwnProperty.call(TX_ACTIONS, action)) action = '';
  if (!action) {
    // 没给动作时按"信息是否够用"自行判断
    if (!title) action = 'ignore';
    else if (!date && !time) action = 'clarify';
    else action = 'create';
  }
  // 兜底：标题都没有却说要 create，属于模型自相矛盾，降级为 ignore
  if (action === 'create' && !title) {
    action = 'ignore';
    corrections.push('缺少标题，已从「新建」降级为「忽略」');
  }
  // 兜底：模型说 create 但**时间完全没有**时候，不能让用户以为可以直接建。
  // 需求明确要求"无法确定的信息不得猜测"，所以降为"需要确认"——
  // 用户仍可在预览页手动补日期后创建，但不会在不知情的情况下建出一条无日期待办。
  if (action === 'create' && !date && !time) {
    action = 'clarify';
    if (missing.indexOf('time') < 0) missing.push('time');
    corrections.push('模型未给出时间，已降级为「需要确认」');
  }

  const actionable = action !== 'ignore';

  return {
    id,
    title,
    type,
    typeLabel: TX_TYPES[type],
    time: {
      date,
      time,
      precision,
      raw: rawTimeText || modelTime || ''
    },
    place,
    relatedCourse,
    evidence,
    missing,
    action,
    actionLabel: TX_ACTIONS[action],
    actionable,
    confidence: typeof r.confidence === 'number' ? r.confidence : null,
    corrections
  };
}

/**
 * 只从文本里解析"日 + 时"，确定性规则，不调用模型。
 *
 * 与 resolveDate 的区别：resolveDate 认不出来时返回空串（旧流程里由
 * normalizeTask 补"今天"）；这里额外补了几个 resolveDate 没覆盖的口语说法
 * （周末 / 月底 / 月初 / 12.4 这类月.日简写），**但依然绝不补默认值**——
 * 调用方需要能区分"认出来了"和"没认出来"，因为猜错日期的待办比没有待办更糟。
 *
 * 实现上刻意复用 resolveDate，而不是重写一遍星期/相对日的推算：
 * 那些规则已经踩过坑（"两周后"必须在"周X"之前判断、getMonday 已返回字符串等），
 * 重写一遍只会把老 bug 再引入一次。
 *
 * @returns {{date: string, time: string, precision: string}} date 为空表示未识别
 */
function resolveDateByRules(text, today) {
  const base = today || todayStr();
  const src = String(text || '');
  if (!src) return { date: '', time: '', precision: 'none', scope: '' };

  // 先走已验证的通用规则
  let date = resolveDate(src, base) || '';

  // resolveDate 未覆盖的口语说法，按优先级补齐
  if (!date) {
    // "周末" -> 本周日（已过则顺延到下周日）。取周日是因为中文语境下
    // "周末"通常指休息日，而周日是本周最后一天，落在这里最不容易"提前"。
    if (/(?:这|本|下)?\s*周末/.test(src)) {
      const sun = 7;
      const cur = weekday(base);
      let delta = sun - cur;
      if (/下\s*周末/.test(src)) delta = (7 - cur) + sun;
      else if (delta < 0) delta += 7;
      date = addDays(base, delta);
    } else if (/月底|月末/.test(src)) {
      const y = Number(base.slice(0, 4));
      const m = Number(base.slice(5, 7));
      const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
      date = y + '-' + pad2(m) + '-' + pad2(last);
    } else if (/月初/.test(src)) {
      const y = Number(base.slice(0, 4));
      const m = Number(base.slice(5, 7));
      let cand = y + '-' + pad2(m) + '-01';
      if (cand < base) {
        const nm = m === 12 ? 1 : m + 1;
        const ny = m === 12 ? y + 1 : y;
        cand = ny + '-' + pad2(nm) + '-01';
      }
      date = cand;
    } else {
      // "12.4" / "12/4" 这类月.日简写（聊天截图里非常常见）。
      // 注意必须排除版本号、分数等误匹配，所以要求两侧不是数字。
      const short = /(?:^|[^\d])(\d{1,2})\s*[./]\s*(\d{1,2})\s*(?![\d.])/.exec(src);
      if (short) {
        const m = Number(short[1]);
        const d = Number(short[2]);
        if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
          const y = Number(base.slice(0, 4));
          let cand = y + '-' + pad2(m) + '-' + pad2(d);
          // 已过去的日期按"下一年"理解
          if (cand < base) cand = (y + 1) + '-' + pad2(m) + '-' + pad2(d);
          date = cand;
        }
      }
    }
  }

  const t = timeInText(src);
  return {
    date: date,
    time: t.time || '',
    precision: date && t.time ? 'datetime' : (date ? 'day' : 'none'),
    // 回带实际用于裁决的文本。调用方（normalizeTransaction）要靠它记录
    // "规则是拿哪段字算出来的" —— 出了问题能直接看出是不是被别的分句带偏了。
    scope: src
  };
}

/**
 * `time.raw` 是不是"干净的单一时间表述"——即规则能安全地独立解读它。
 *
 * 两个必要条件：
 *
 * 1. **不含显式日期**。含 `2026-12-05` / `12月5日` 这类写法时，规则会改读那个
 *    显式日期，于是必然与模型给的日期不一致 —— 那是"规则读的是另一个日期"，
 *    不是"规则算错了"。这种情况必须让模型的结果说了算（模型读到的就是那个日期）。
 *    反例（真机实测）：`raw: "本周五（12月5日）晚上7点"`，规则算出 12-04，
 *    模型给 12-05 —— 模型是对的。
 *
 * 2. **不含第二个星期词**。有第二个就说明模型把多个分句塞进了一条，
 *    规则取"第一个出现的星期"就会算错（会算到另一条事务的日期上）。
 *    反例（真机实测）：`raw: "周五周日"`，规则算出 12-04，模型给 12-06 —— 模型是对的。
 *
 * 两项都通过时，这段字只描述**一个**时间点，规则与模型的分歧就是纯粹的
 * "谁算错了"，此时规则更可靠（它是确定性的，且能正确处理"下周三前"这类
 * 截止语义）。正例（既有用例）：`raw: "周五16:10"`，模型给 12-11 是错的，
 * 规则算出 12-04 必须能纠正它。
 */
function isSingleCleanTimePhrase(rawTimeText) {
  const t = String(rawTimeText || '').trim();
  if (!t) return false;
  // （1）显式日期：交给模型，规则不抢
  if (/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.test(t)) return false;
  if (/\d{1,2}\s*月\s*\d{1,2}\s*[日号]/.test(t)) return false;
  // （2）两个及以上星期词：分不清哪个属于哪条，交给模型
  if (weekdaysInText(t).length >= 2) return false;
  return true;
}

/**
 * 批量归一化模型返回的事务数组。
 *
 * @param {Array} list 模型返回的原始数组
 * @param {object} ctx  {today, courses, text, hasLocalText}
 */
function normalizeTransactions(list, ctx) {
  const arr = Array.isArray(list) ? list : [];
  const out = [];
  arr.forEach((raw, i) => {
    const tx = normalizeTransaction(raw, Object.assign({}, ctx, { index: i }));
    out.push(tx);
  });
  // 去重：模型偶尔会把同一件事拆成两条（标题+日期完全一致）
  const seen = {};
  const deduped = [];
  out.forEach((tx) => {
    const key = tx.title + '|' + tx.time.date + '|' + tx.time.time;
    if (tx.title && seen[key]) {
      seen[key].corrections.push('与另一条识别结果重复，已合并');
      return;
    }
    if (tx.title) seen[key] = tx;
    deduped.push(tx);
  });
  return deduped;
}

/**
 * 把事务数组汇总成给用户看的统计。
 * 上层用它决定"要不要提示用户确认"以及"有几条真的会被创建"。
 */
function summarizeTransactions(list) {
  const items = Array.isArray(list) ? list : [];
  const creatable = items.filter((t) => t.action === 'create' && t.title);
  const needConfirm = items.filter((t) => t.action === 'clarify' || t.corrections.length > 0);
  return {
    total: items.length,
    creatable: creatable.length,
    ignored: items.filter((t) => t.action === 'ignore').length,
    needConfirm: needConfirm.length,
    hasDateMissing: items.filter((t) => t.missing.indexOf('time') >= 0).length
  };
}

// ---------- 多事务的模型调用层 ----------

/** 多事务工具 schema。一次返回 0..N 条。 */
function txToolSchema() {
  return {
    type: 'function',
    function: {
      name: 'extract_transactions',
      description: '从输入中提取**所有**需要执行的事务（可以是 0 条、1 条或多条）',
      parameters: {
        type: 'object',
        properties: {
          transactions: {
            type: 'array',
            description: '事务列表。没有任何需要执行的事项时返回空数组。',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string', description: '事务标题，去掉时间地点词，40 字以内' },
                type: {
                  type: 'string',
                  enum: Object.keys(TX_TYPES),
                  description: '事务类型'
                },
                time: {
                  type: 'object',
                  description: '时间信息。完全没有时间线索时 date/time 都留空字符串。',
                  properties: {
                    date: { type: 'string', description: '日期 YYYY-MM-DD；不确定必须留空，禁止猜' },
                    time: { type: 'string', description: '钟点 HH:mm；只有时段没有钟点则留空' },
                    raw: { type: 'string', description: '原文里的时间说法，如「周五（12.4）下午4点」' },
                    inferred: { type: 'boolean', description: '日期是否为简写/推算而来，需要用户确认' }
                  },
                  required: ['raw']
                },
                place: {
                  type: 'string',
                  description: '地点，从原文摘出；地点写在标题里也要抽出来' +
                    '（「AD17会议室开组会」→ "AD17会议室"）。原文没提就留空字符串'
                },
                relatedCourse: { type: 'string', description: '关联的课程名；没有就留空' },
                evidence: {
                  type: 'object',
                  description: '原始证据：支撑这条事务的原文片段',
                  properties: { quote: { type: 'string', description: '原文原句，不要改写' } },
                  required: ['quote']
                },
                action: {
                  type: 'string',
                  enum: ['create', 'clarify', 'ignore'],
                  description: 'create=信息足够可建；clarify=缺关键信息需确认；ignore=无行动性'
                },
                confidence: { type: 'number', description: '0~1 的把握程度' }
              },
              required: ['title', 'type', 'time', 'action']
            }
          }
        },
        required: ['transactions']
      }
    }
  };
}

/** 多事务系统提示词（文本与图片共用，图片另加几条）。 */
function buildTxSystemPrompt(today, wd) {
  return [
    '你是日程助手，把输入里的**所有**待办事务提取成结构化结果。',
    '今天是 ' + today + '（' + wd + '）。',
    '',
    '必须遵守：',
    '1. 提取**每一条**需要执行的事，不要只挑一条。一件事一条记录。',
    '2. **没有需要执行的事就返回空数组**。闲聊、寒暄、"收到""好的"不属于事务。',
    '3. **不确定的信息留空，绝对不要猜**。日期算不出来就把 time.date 留成空字符串，',
    '   并把 action 设为 clarify；猜错的日期比留空危害更大。',
    '4. date 用 YYYY-MM-DD。相对日期（明天/下周三）按今天换算。',
    '   只有时段（"下午"）没有钟点时 time.time 留空。',
    '5. evidence.quote 必须**原样抄录**原文里支撑这条事务的句子，不要改写、不要总结。',
    '6. place 填具体场所，**地点写在标题里也要抽出来**。',
    '   例：「AD17会议室开组会」→ title 是"AD17会议室开组会"，place 是"AD17会议室"；',
    '   「在实验楼B203交实验报告」→ place 是"实验楼B203"。',
    '   注意 place 是从原文里**摘出来**的，不要去改写或补全它。',
    '   ★ title 里**不要带地点**：title 只写"做什么"，地点一律放进 place。',
    '   例：「第一教学楼A101上课」→ title 是"上课"，place 是"第一教学楼A101"；',
    '   「食堂吃饭」→ title 是"吃饭"，place 是"食堂"；',
    '   「去图书馆还书」→ title 是"还书"，place 是"图书馆"（动词"去"也不要留在 title 里）。',
    '   （2026-12 评测实测：不写这一条时，多条事务的输入里模型会把地点留在 title，',
    '     40 条多轮用例里有 4 条踩到；单条事务路径的 schema 里写了这句，多事务没写。）',
    '   原文没提地点就留空字符串，不要猜。relatedCourse 只在能对上课程名时才填。',
    '7. action：信息完整用 create；缺日期等关键信息用 clarify；非行动性用 ignore。'
  ].join('\n');
}

function buildTxMessages(text, today) {
  const wd = WEEK_NAMES[weekday(today) - 1];
  return [
    {
      role: 'system',
      content: buildTxSystemPrompt(today, wd) +
        '\n必须调用 extract_transactions 工具，不要用纯文本回答。'
    },
    { role: 'user', content: String(text) }
  ];
}

function buildTxImageMessages(imageUrl, today) {
  const wd = WEEK_NAMES[weekday(today) - 1];
  return [
    {
      role: 'system',
      content: [
        buildTxSystemPrompt(today, wd),
        '',
        '8. 这次输入是**图片**（聊天截图 / 通知 / 海报）。请先逐行读图里的文字，',
        '   再挑出其中需要执行的事项。**一张图里经常有好几件事，必须全部提取。**',
        '9. 图里的日期常写作「周五（12.4）」「12月4日 16:10」这类简写，',
        '   必须换算成完整日期。换算依据不充分时把 inferred 设为 true 并把 action 设为 clarify。',
        '10. 不要复述人名；"XX说""@某人"这类信息不属于事务内容。',
        '11. 图片里没有需要执行的事（例如纯闲聊截图），返回空数组。',
        '必须调用 extract_transactions 工具。'
      ].join('\n')
    },
    {
      role: 'user',
      content: [
        { type: 'text', text: '请提取这张图里所有需要执行的事务。' },
        { type: 'image_url', image_url: { url: imageUrl } }
      ]
    }
  ];
}

/** 从模型响应里取出 transactions 数组（兼容工具未生效时返回纯 JSON 的情况）。 */
function extractTransactionList(response) {
  const args = extractArgs(response);
  if (!args) return null;
  if (Array.isArray(args)) return args;
  if (Array.isArray(args.transactions)) return args.transactions;
  // 兜底：模型把单条事务直接返回成了对象
  if (args.title || args.content) return [args];
  return [];
}

/**
 * 文本 -> 多条事务。
 *
 * @param {object} deps {chatWithTools}
 * @param {string} text
 * @param {string} today
 * @param {object} [opts] {courses}
 * @returns {Promise<{transactions:Array, summary:object, source:string}>}
 */
function parseTransactions(deps, text, today, opts) {
  const base = today || todayStr();
  const input = String(text || '').trim();
  if (!input) return Promise.reject(new Error('请先输入内容'));
  if (input.length > 300) return Promise.reject(new Error('内容太长了，请精简到 300 字以内'));

  const ctx = {
    today: base,
    text: input,
    hasLocalText: true,
    courses: (opts && opts.courses) || []
  };

  return deps.chatWithTools(buildTxMessages(input, base), [txToolSchema()])
    .then((response) => {
      const list = extractTransactionList(response);
      if (list === null) {
        // 模型没给出结构化结果 -> 退回单条规则解析，行为与旧版一致，
        // 保证"至少不会比升级前更差"
        const one = normalizeTask(null, input, base);
        // `place` 必须显式搬过来。踩过的坑：这里原来只搬了 title/time/action，
        // 于是 `one` 里刚由规则抽到的地点被丢掉，`normalizeTransaction` 只能
        // 拿**整段文本**（回退构造的对象没有 evidence.quote，scopeText 退化为全文）
        // 再捞一次。多句文本里它会挑最长的场所串，等于把别的事务的地点安到这条上
        // —— 正是当初修过的"地点跨事务串味"。
        const tx = normalizeTransactions(
          [{ title: one.content, place: one.place,
             time: { date: one.date, time: one.time, raw: '' },
             action: one.content ? 'create' : 'ignore' }], ctx);
        tx.forEach((t) => t.corrections.push('模型未返回结构化结果，已用本地规则解析'));
        return { transactions: tx, summary: summarizeTransactions(tx), source: 'rule' };
      }
      const norm = normalizeTransactions(list, ctx);
      return { transactions: norm, summary: summarizeTransactions(norm), source: 'ai' };
    });
}

/**
 * 图片 -> 多条事务。
 *
 * **不降级**：图里的字只能靠模型读，规则引擎看不到像素。
 * 模型没给出结果时如实报错，而不是返回空数组假装"图里没有待办"——
 * 那会让用户以为识别成功了。
 */
function parseTransactionsFromImage(deps, imageUrl, today, opts) {
  const base = today || todayStr();
  const url = String(imageUrl || '').trim();
  if (!url) return Promise.reject(new Error('请先选择图片'));
  if (!/^data:image\//.test(url)) return Promise.reject(new Error('图片格式不支持，请重新选择'));

  const ctx = {
    today: base,
    text: '',
    // 图片路径没有本地文字可查，规则引擎不能参与裁决
    hasLocalText: false,
    courses: (opts && opts.courses) || []
  };

  return deps.chatWithTools(buildTxImageMessages(url, base), [txToolSchema()])
    .then((response) => {
      const list = extractTransactionList(response);
      if (list === null) {
        throw new Error('没能从图片里识别出内容，换张更清晰的图试试');
      }
      const norm = normalizeTransactions(list, ctx);
      if (!norm.length) {
        // 空数组是**合法结果**（图里确实没有待办），但必须让上层能区分
        // "识别成功但没事项" 与 "识别失败"，所以带上 recognized 标记。
        return {
          transactions: [],
          summary: summarizeTransactions([]),
          source: 'ai',
          recognized: true
        };
      }
      return {
        transactions: norm,
        summary: summarizeTransactions(norm),
        source: 'ai',
        recognized: true
      };
    });
}

/**
 * 课表识别：多模态直接读图 -> 统一课程结构。
 *
 * 与 ocrSchedule（腾讯云 OCR）的关系：**两条独立的技术路线**，不是替代。
 *   - 多模态：模型直接看图。优点是不依赖腾讯云账号、无需申请 OCR 服务；
 *     缺点是对复杂合并单元格/手写体可能不稳。
 *   - OCR：先出坐标表格，再由代码按行列拼装。优点是版面结构准确；
 *     缺点是要开通腾讯云 OCR 并配密钥，且合并单元格仍要自己处理。
 * 这里只做多模态这条，OCR 那条保持原样可用（见离线识别对照实验
 * 的对照脚本）。用户先有多模态可用，不必为了试功能先去买服务。
 *
 * 结构化字段固定为 6 项（任务要求）：课程名称/教师/星期/节次/周次/地点。
 * 归一化交给 utils/courseStruct.js，模型只负责"读出字面内容"。
 */
function courseToolSchema() {
  return {
    type: 'function',
    function: {
      name: 'emit_courses',
      description: '输出从课表图片/文字里识别到的全部课程',
      parameters: {
        type: 'object',
        properties: {
          courses: {
            type: 'array',
            description: '识别到的课程列表；一门课一周上多次就输出多条',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', description: '课程名称，照抄图上文字' },
                teacher: { type: 'string', description: '教师姓名；图上没有就留空字符串' },
                dayOfWeek: {
                  type: 'string',
                  description: '星期，写 "周一"…"周日" 或 1-7；看不出来就留空'
                },
                startSection: { type: 'string', description: '开始节次，如 "1"、""第3节""' },
                endSection: { type: 'string', description: '结束节次；单节课与开始节次相同' },
                weeks: { type: 'string', description: '周次，如 "1-16"、"1-8,10-16"；看不出就留空' },
                oddEven: { type: 'string', description: '单周/双周/空字符串' },
                location: { type: 'string', description: '上课地点/教室；没有就留空字符串' }
              },
              required: ['name']
            }
          },
          notes: {
            type: 'array',
            description: '识别过程中的不确定之处，例如"周三那格有合并单元格，无法确定节次"',
            items: { type: 'string' }
          }
        },
        required: ['courses']
      }
    }
  };
}

function buildCourseSystemPrompt(today) {
  return [
    '你是一个课表结构化助手。用户会给你一张课表截图（或课表文字）。',
    '',
    '任务：把课表里的**每一门课**都提取出来，输出结构化数据。',
    '',
    '硬性要求：',
    '1. 只输出你在图里**真实看到**的内容。看不清、被遮挡、模糊的字段一律留空字符串，',
    '   绝对不要根据常识推测。猜一个教室或教师，用户可能一学期都发现不了错。',
    '2. 一门课在一周里出现几次就输出几条记录。',
    '3. 课程名照抄图上文字，不要改写、不要补全简称。',
    '4. 节次要写成"开始节次/结束节次"两个值。图上只写"3-4节"就填 3 和 4；',
    '   只写"5"就两个都填 5。',
    '5. 周次照抄，例如"1-16周"填 "1-16"。图上没写周次就留空。',
    '6. 地点写教室名（如"A101"、"实验楼302"），不要带上课程名。',
    '7. 如果这张图**不是课表**（例如是聊天记录、通知、风景照），返回空数组，',
    '   并在 notes 里说明看到了什么。',
    '8. 有合并单元格导致某门课的节次/星期无法确定时，把能确定的填上，',
    '   把不确定的部分留空，并在 notes 里说明是哪一门课。',
    '',
    '日期基准：' + (today || todayStr()) + '（课表通常不含具体日期，一般用不到）',
    '',
    '必须调用 emit_courses 工具返回结果。'
  ].join('\n');
}

function buildCourseMessages(imageUrl, today) {
  return [
    { role: 'system', content: buildCourseSystemPrompt(today) },
    {
      role: 'user',
      content: [
        { type: 'text', text: '这是课表截图，请提取全部课程。' },
        { type: 'image_url', image_url: { url: imageUrl } }
      ]
    }
  ];
}

function buildCourseTextMessages(text, today) {
  return [
    { role: 'system', content: buildCourseSystemPrompt(today) },
    { role: 'user', content: '这是课表文字，请提取全部课程：\n' + text }
  ];
}

/** 从模型响应里取出课程数组；没给结构化结果时返回 null（区别于"空数组"）。 */
function extractCourseList(response) {
  const args = extractArgs(response);
  if (!args) return null;
  if (Array.isArray(args)) return args;
  if (Array.isArray(args.courses)) return args.courses;
  // 兜底：模型把单门课直接返回成对象
  if (args.name) return [args];
  return [];
}

/** 从响应里取 notes（模型的自我说明）。 */
function extractCourseNotes(response) {
  const args = extractArgs(response);
  if (!args || Array.isArray(args) || !Array.isArray(args.notes)) return [];
  return args.notes.filter((n) => n && String(n).trim()).map((n) => String(n).trim());
}

/**
 * 课表图片 -> 统一课程结构。
 *
 * @param {object} deps {chatWithTools}
 * @param {string} imageUrl data URL
 * @param {object} [opts] {existingCourses} 用于标记疑似重复
 * @returns {Promise<{courses, rejected, notes, missingCount, recognized}>}
 *   失败时 reject（**不降级**：规则引擎看不到像素，造出假课表比报错更糟）。
 */
function parseCoursesFromImage(deps, imageUrl, opts) {
  const url = String(imageUrl || '').trim();
  if (!url) return Promise.reject(new Error('请先选择图片'));
  if (!/^data:image\//.test(url)) return Promise.reject(new Error('图片格式不支持，请重新选择'));

  return deps.chatWithTools(buildCourseMessages(url, todayStr()), [courseToolSchema()])
    .then((response) => finishCourses(response, opts));
}

/** 课表文字 -> 统一课程结构（给"粘贴课表文本"用，也便于测试）。 */
function parseCoursesFromText(deps, text, opts) {
  const input = String(text || '').trim();
  if (!input) return Promise.reject(new Error('请先输入课表内容'));
  return deps.chatWithTools(buildCourseTextMessages(input, todayStr()), [courseToolSchema()])
    .then((response) => finishCourses(response, opts));
}

/** 两条路径共用的收尾，避免"图片路径忘了标 recognized"这类分叉缺陷。 */
function finishCourses(response, opts) {
  const list = extractCourseList(response);
  if (list === null) {
    throw new Error('没能从课表里识别出结构，换张更清晰的图或手动录入');
  }
  const norm = courseStruct.normalizeCourses(list);
  const notes = extractCourseNotes(response);

  // 被拒的条目要带上原因，让用户知道"有几条没读出来"
  const rejected = norm.rejected.map((r) => ({
    index: r.index,
    errors: r.errors,
    // 带上原始文字片段，方便用户对照图片找问题
    preview: previewRawCourse(r.raw)
  }));

  const courses = courseStruct.compareWithExisting(
    norm.courses, (opts && opts.existingCourses) || []);

  return {
    courses: courses,
    rejected: rejected,
    notes: notes,
    missingCount: norm.missingCount,
    // 空课表是**合法结果**（图里确实没有课），用 recognized 区分于"识别失败"
    recognized: true,
    source: 'ai'
  };
}

/** 把一条原始课程数据压成一行短文字，用于错误提示。 */
function previewRawCourse(raw) {
  if (!raw || typeof raw !== 'object') return String(raw || '').slice(0, 40);
  const bits = [raw.name, raw.teacher, raw.dayOfWeek, raw.startSection, raw.location]
    .filter((x) => x !== undefined && x !== null && String(x).trim() !== '')
    .map((x) => String(x).trim());
  return bits.join(' ').slice(0, 40);
}

/**
 * 把模型响应统一加工成任务对象。
 *
 * 文本与图片两条路径共用，避免"图片路径忘了打 source 标记"这类分叉缺陷。
 *
 * @param {object|null} args    模型返回的结构化参数（可能为 null）
 * @param {string} fallbackText 完全依赖规则时使用的原始文本
 * @param {string} base         基准日期
 * @param {string} [note]       命中兜底时追加的说明
 */
function finishTask(args, fallbackText, base, note) {
  const hasArgs = !!args;
  const task = normalizeTask(args, fallbackText, base);
  task.source = 'ai';
  if (!hasArgs) task.notes.push(note || '模型未返回结构化结果，已完全依赖本地规则');
  return task;
}

/**
 * 主入口：解析自然语言为待办。
 *
 * @param {object} deps
 * @param {(messages:Array, tools:Array) => Promise<object>} deps.chatWithTools
 *        注入的模型调用函数，便于测试与替换
 * @param {string} text  用户输入
 * @param {string} today 基准日期
 */
function parse(deps, text, today) {
  const base = today || todayStr();
  const input = String(text || '').trim();
  if (!input) {
    return Promise.reject(new Error('请先输入内容'));
  }
  if (input.length > 100) {
    return Promise.reject(new Error('内容太长了，请精简到 100 字以内'));
  }

  return deps.chatWithTools(buildMessages(input, base), [toolSchema()])
    .then((response) => finishTask(extractArgs(response), input, base));
}

/**
 * 从图片解析待办（多模态）。
 *
 * 与 parse 的区别：
 *   1. 入参是 data URL（`data:image/jpeg;base64,...`），不是文本；
 *   2. **没有**本地规则兜底——图里的字只能靠模型读，规则引擎看不到像素。
 *      所以模型没给出结构化结果时如实报错，而不是返回一条日期瞎猜的待办。
 *
 * @param {object} deps
 * @param {(messages:Array, tools:Array) => Promise<object>} deps.chatWithTools
 * @param {string} imageUrl data URL
 * @param {string} today    基准日期
 */
function parseImage(deps, imageUrl, today) {
  const base = today || todayStr();
  const url = String(imageUrl || '').trim();
  if (!url) {
    return Promise.reject(new Error('请先选择图片'));
  }
  if (!/^data:image\//.test(url)) {
    return Promise.reject(new Error('图片格式不支持，请重新选择'));
  }

  return deps.chatWithTools(buildImageMessages(url, base), [toolSchema()])
    .then((response) => {
      const args = extractArgs(response);
      if (!args) {
        // 不降级：宁可靠诉用户"没认出来"，也不要塞一条乱猜日期的待办
        throw new Error('没能从图片里识别出待办事项，换张更清晰的图试试');
      }
      return finishTask(args, '', base);
    });
}

module.exports = {
  parse,
  parseImage,
  parseByRules,
  normalizeTask,
  resolveDate,
  timeInText,
  stripTimeWords,
  extractPlaceByRules,
  extractArgs,
  buildMessages,
  buildImageMessages,
  toolSchema,
  weekdaysInText,
  relativeDaysInText,
  offsetDaysInText,
  // ---- 多事务（统一事务模型）----
  TX_TYPES,
  TX_ACTIONS,
  parseTransactions,
  parseTransactionsFromImage,
  normalizeTransaction,
  normalizeTransactions,
  summarizeTransactions,
  resolveDateByRules,
  // 导出 todayStr 是为了**可测**：它是本文件所有日期解析的默认基准
  // （未显式传 today 时用它），而"基准日算错一天"是本文件最危险的缺陷类型。
  // 不导出的话，测试只能通过解析结果间接推断，且必须伪造当前时间才能覆盖默认路径。
  todayStr,
  txToolSchema,
  buildTxMessages,
  buildTxImageMessages,
  buildTxSystemPrompt,
  extractTransactionList,
  // 课表识别（任务3）：统一课程结构
  courseToolSchema,
  buildCourseSystemPrompt,
  buildCourseMessages,
  buildCourseTextMessages,
  extractCourseList,
  extractCourseNotes,
  parseCoursesFromImage,
  parseCoursesFromText
};
