/**
 * 提醒类云函数的公共逻辑。
 *
 * 为什么需要这个文件：
 *   `deadlineReminder` 与 `dailySummary` 都在做同一件事——
 *   把值按 dataKeys 映射成订阅消息字段（每项都要裁到 20 字以内）、
 *   然后调用 subscribeMessage.send。两处各写一遍，改一处容易漏另一处。
 *
 * ⚠️ 部署注意：微信云函数的部署单位是单个函数目录，
 *   本文件必须**各复制一份**到使用它的函数里：
 *       cloudfunctions/deadlineReminder/lib/notify.js
 *       cloudfunctions/dailySummary/lib/notify.js
 *   函数之间不能互相 require。
 */

// 微信订阅消息 thing 类型字段限制 20 字以内，超出会导致发送失败。
const THING_LIMIT = 20;

/**
 * 按模板字段规则组装订阅消息 data。
 *
 * 两条必须遵守的规则，都是被真实模板结构逼出来的：
 *
 * 1. **只有 dataKeys 里真的配了的字段才会出现在结果里。**
 *    不同模板字段数不同——实测"待办截止日期到期提醒"只有 2 个字段
 *    （time2 截止日期 + thing1 待办名称），没有"备注"。
 *    如果无条件生成 title/date/note 三个键，缺失的那个会变成
 *    `{[undefined]: ...}`，而对象字面量的计算键 undefined **会被转成
 *    字符串 "undefined"**，等于往微信发一个名叫 undefined 的字段，
 *    整条消息报 47003。这个坑很隐蔽：代码不报错，微信才报错。
 *
 * 2. **值为空串/未提供时跳过该字段。**
 *    thing 类型发空值会被判为参数不合法，一条本来能发出去的消息
 *    会因为一个空字段整条失败。空的"地点"应该让这条消息少一个字段，
 *    而不是让整条消息发不出去。
 *
 * 3. **模板里是必填的字段，调用方必须提供值。**
 *    实测「学习计划提醒」的 4 个字段（time1/thing2/thing3/time5）
 *    在 dataKeys 里配了就必须都发，漏一个会报
 *    `argument invalid! data.time5.value is empty`。
 *    这是模板自身的规则，代码没法替代——只能保证传值。
 *
 * 关于 extras：不同模板的字段个数和含义都不一样（deadline 模板 2 个、
 * daily 模板 4 个），把字段名写死在 buildData 里必然要频繁改。
 * 所以标准四字段之外，允许调用方用 extras 传"这个模板特有的字段"，
 * 键就是模板字段名（如 { time5: '08:00' }）。
 *
 * @param {object} dataKeys 形如 {title:'thing1', date:'time2', place:'thing3'}
 *                          键不存在 = 该模板没有这个字段
 * @param {object} values   形如 {title:'交实验报告', date:'20:00', place:'A101'}
 * @param {object} [extras] 模板特有字段，键为模板字段名
 */
function buildData(dataKeys, values, extras) {
  const keys = dataKeys || {};
  const value = values || {};
  const cut = (v) => String(v === undefined || v === null ? '' : v).slice(0, THING_LIMIT);
  const out = {};
  const put = (key, raw) => {
    if (!key) return;                 // 模板没有这个字段 → 不发
    const v = cut(raw);
    if (!v) return;                   // 本次没有值 → 不发
    out[key] = { value: v };
  };
  ['title', 'date', 'note', 'place'].forEach((name) => put(keys[name], value[name]));
  const ex = extras || {};
  Object.keys(ex).forEach((key) => put(key, ex[key]));
  return out;
}

/**
 * 发送一条订阅消息。调用方负责 try/catch（各函数的失败处理策略不同：
 * deadlineReminder 需要回滚标记，dailySummary 只需记日志）。
 */
function send(cloud, options) {
  return cloud.openapi.subscribeMessage.send({
    touser: options.touser,
    templateId: options.templateId,
    page: options.page,
    // extras：模板特有的字段（如 daily 模板必填的 time5），
    // 由调用方按模板字段名传入，见 buildData 的说明
    data: buildData(options.dataKeys, options.values, options.extras)
  });
}

/**
 * 从课程表里筛出"某天实际要上的课"。
 *
 * 抽成独立纯函数是为了**可测试**。原先这段逻辑内联在 dailySummary 里，
 * 只能靠"在发出的消息文本里搜课程名"来间接验证——那个测法有两个毛病：
 *   1. 换模板就没用了（新模板的字段里根本没有课程名）；
 *   2. 它验证的是"消息里有没有这几个字"，而不是"过滤规则对不对"。
 * 现在直接断言函数返回值，与模板无关。
 *
 * 三条规则，缺一不可：
 *   - weeks 为空数组 = 每周都上；非空则必须包含当前周
 *   - oddEven 1 = 单周课，奇数周才上
 *   - oddEven 2 = 双周课，偶数周才上
 *
 * @param {Array} courses 课程数组
 * @param {number} week 当前是第几周（从 1 开始）
 * @param {number} dayOfWeek 星期几（1=周一 … 7=周日）
 */
function todayCoursesOf(courses, week, dayOfWeek) {
  return (courses || []).filter((c) => {
    const weeks = c.weeks || [];
    if (weeks.length && weeks.indexOf(week) < 0) return false;
    if (c.oddEven === 1 && week % 2 === 0) return false;
    if (c.oddEven === 2 && week % 2 === 1) return false;
    return c.dayOfWeek === dayOfWeek;
  });
}

/**
 * 微信订阅消息的错误码 → 人话。
 *
 * 为什么需要它：
 *   订阅消息失败时微信只给一个 errCode，线上表现是"提醒不响"——
 *   用户看不到原因，开发者也很难从日志判断到底是"没授权"还是"模板不对"。
 *   这几种失败的处理方式**完全不同**（重新授权 / 去后台申请模板 / 改字段名），
 *   所以必须分类，而不是一律记一句 "发送失败"。
 *
 * 关键前提（决定了本项目的提醒产品逻辑）：
 *   **一次性订阅 = 授权一次只能发一条。** 没有任何"授权一次就长期可发"的路径，
 *   除非申请到"长期订阅"模板（仅对政务/医疗等特定行业开放，普通小程序申请不到）。
 *   所以本项目必须按"每发一条消耗一次授权"来设计：授权额度用完是**正常状态**，
 *   不是异常，需要引导用户重新点授权，而不是报"系统错误"。
 */
const ERROR_HINTS = {
  43101: {
    kind: 'no-quota',
    // 用户在弹窗里点了拒绝，或授权额度已用完
    message: '没有可用的订阅授权了，请在页面上重新点一次授权'
  },
  47003: {
    kind: 'bad-template',
    // 模板字段名与 dataKeys 不匹配，或模板 ID 不属于当前小程序
    message: '消息模板不匹配（字段名或模板 ID 不对），请在云函数配置里核对'
  },
  40003: {
    kind: 'bad-openid',
    message: '用户 openid 无效'
  },
  40037: {
    kind: 'bad-template',
    message: '模板 ID 无效'
  },
  41030: {
    kind: 'bad-page',
    message: '消息跳转页面不存在'
  }
};

/**
 * 把微信返回的错误归一化成 {kind, message, errCode}。
 * 未知错误码一律归为 'unknown'，但**保留原始 errMsg** 便于排查。
 */
function describeError(err) {
  const raw = (err && (err.errMsg || err.message)) || String(err || '');
  const errCode = Number(err && err.errCode) || null;
  const hit = errCode ? ERROR_HINTS[errCode] : null;
  if (hit) {
    return { kind: hit.kind, message: hit.message, errCode: errCode, raw: raw };
  }
  // 有些情况下 errCode 取不到，只能从 errMsg 里抠
  const m = /errCode:\s*(-?\d+)/.exec(raw);
  if (m) {
    const code = Number(m[1]);
    const byMsg = ERROR_HINTS[code];
    if (byMsg) return { kind: byMsg.kind, message: byMsg.message, errCode: code, raw: raw };
  }
  return { kind: 'unknown', message: '发送失败：' + raw, errCode: errCode, raw: raw };
}

/** 这个失败是否值得重试（额度问题重试无用，必须让用户重新授权）。 */
function isRetryable(described) {
  return described && (described.kind === 'unknown' || described.kind === 'bad-openid');
}

module.exports = {
  THING_LIMIT,
  buildData,
  send,
  todayCoursesOf,
  describeError,
  isRetryable,
  ERROR_HINTS
};
