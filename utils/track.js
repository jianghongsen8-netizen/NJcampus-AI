/**
 * 数据埋点（阶段六）。
 *
 * 定位：**不是为了"有埋点"，而是为了回答三个具体问题。**
 *
 * 一个作品集项目里最容易写成摆设的就是埋点 —— 列 24 个事件名、铺一遍
 * `track(...)` 调用，然后没有任何人看。所以这里先定"要回答什么"，
 * 事件表是从问题倒推出来的：
 *
 *   Q1  AI 到底有多准？          -> 需要每次 AI 调用的**输入特征 + 输出结构 +
 *                                    置信度 + 是否降级**，而不只是"成功/失败"。
 *                                    （对应 p_* / n_* 事件）
 *   Q2  用户信不信 AI 的结果？    -> 需要"抽到 N 条 → 用户勾选 M 条 → 真正落库 K 条"
 *                                    这条**漏斗**。M/N 和 K/M 是两个完全不同的信号：
 *                                    前者说明抽多了，后者说明校验拦住了。
 *                                    （对应 n_panel / n_submit / n_undo）
 *   Q3  出错时能不能复盘？        -> 需要每次失败都带**可读原因**和**降级标记**，
 *                                    而不是只记一个 error code。
 *                                    （对应 sys_error / sys_quota）
 *
 * 三条工程约束（写在这里是为了以后改这个文件时不破坏它们）：
 *
 *   1. **埋点绝不能拖垮业务。** 所有函数都不抛错：参数非法就丢掉这一条并返回
 *      原因，不 throw。业务代码调用埋点后不需要 try/catch —— 一旦需要，
 *      就没有人会去加埋点了。
 *   2. **不采集内容，只采集结构。** 待办正文、通知原文、课程名都不进事件体。
 *      理由是**隐私**：这些字段会离开用户设备。事件只带长度、条数、
 *      分类、置信度这类"形状"。需要看内容时看 `feedback`（用户主动提交的）
 *      或 `notices`（本来就在云上的），而不是偷偷从埋点里捞。
 *   3. **纯函数，不做 IO。** 落库由 `services/store.js` 负责，本模块只负责
 *      "构造 / 校验 / 汇总"。这样它能被单测完整覆盖，不需要 mock 云环境。
 */

/**
 * 事件表。共 **24 个**事件，分 8 组。
 *
 * 每个事件的 `fields` 声明允许携带的字段名。**声明式而不是自由格式**的理由：
 * 自由格式的埋点在两个月后一定会变成"每个地方字段名都不一样"
 * （`count` / `n` / `total` 混用），届时无法聚合。
 * `validateEvent` 会丢掉未声明的字段并在返回值里说明，便于发现拼写错误。
 *
 * 覆盖范围刻意**不做"全站点击埋点"**：24 个事件全部围绕上面三个问题。
 * 点击流数据量大、答案少，对求职作品集来说是负资产（看起来做了很多、说不出结论）。
 */
const EVENTS = {
  // ---- 组 1：放弃（2 个）----
  // 这一组是"AI 让人放弃"的度量。只看成功率会漏掉最糟的情况：
  // 用户点了识别、等了几秒、然后直接关掉页面 —— 在成功率口径里它算"没有失败"。
  a_dismiss: {
    group: 'abandon',
    label: '用户放弃',
    desc: 'AI 结果出来后用户直接离开，既没确认也没取消',
    fields: ['flow', 'stage']
  },
  a_timeout: {
    group: 'abandon',
    label: '等待超时',
    desc: 'AI 调用超过阈值时间，用户可能已经走了',
    fields: ['flow', 'ms', 'timeoutMs']
  },

  // ---- 组 2：课表与课程档案（8 个）----
  // 阶段二（一课一档）+ 阶段三（课程变更影响分析）的度量。
  c_import: {
    group: 'course',
    label: '课表导入',
    desc: 'CSV / OCR / AI / 手动四种来源的导入结果',
    fields: ['source', 'ok', 'count', 'failCount', 'ms']
  },
  c_change_log: {
    group: 'course',
    label: '课程档案变更',
    desc: '课程档案里哪些**字段名**被改了（不记新值，避免把课名带上云）',
    fields: ['source', 'fields', 'fieldCount']
  },
  c_change: {
    group: 'course',
    label: '课程变更被察觉',
    desc: '同一门课重复导入时检测到变化、是否采纳、影响几条待办',
    fields: ['field', 'adopted', 'fromNotice', 'affected', 'withTime']
  },
  c_profile: {
    group: 'course',
    label: '课程档案查看',
    desc: '打开/编辑课程档案，以及这个档案关联了几条待办',
    fields: ['action', 'fieldCount', 'linked', 'manualLinked', 'unlinked']
  },

  // ---- 组 3：通知待核对中心（7 个）----
  // 阶段二的核心链路。漏斗的每一层都单独埋，因为每一层掉人的原因不同。
  n_up: {
    group: 'notice',
    label: '通知上传',
    desc: '上传一次通知原文或截图（只记长度/字节数，不记内容）',
    fields: ['kind', 'textLen', 'imageKB']
  },
  n_parse: {
    group: 'notice',
    label: '通知解析结果',
    desc: '解析状态：抽到几条、置信度分布、是否降级',
    fields: ['status', 'count', 'highConf', 'lowConf', 'source', 'degraded', 'reason', 'ms']
  },
  n_review: {
    group: 'notice',
    label: '收集箱核对',
    desc: '用户在待核对中心做的处理动作（重试/归档/忽略/查看）',
    fields: ['action', 'ageHours']
  },
  n_panel: {
    group: 'notice',
    label: '预览面板展示',
    desc: '抽到 N 条里，有 M 条是可勾选的（漏斗第一层）',
    fields: ['shown', 'selectable', 'clarify', 'conflict', 'duplicate']
  },
  n_submit: {
    group: 'notice',
    label: '确认执行',
    desc: '用户勾选 M 条、真正落库 K 条（漏斗第二层）',
    fields: ['chosen', 'applied', 'skipped', 'byAction']
  },
  n_undo: {
    group: 'notice',
    label: '撤销执行',
    desc: '用户撤销了刚才的批量执行（stale 表示撤销被拦下）',
    fields: ['scope', 'count', 'stale']
  },

  // ---- 组 4：单条 AI 解析（3 个）----
  p_text: {
    group: 'parse',
    label: '一句话解析',
    desc: '文字转单条待办：耗时、是否成功、抽到了哪些字段',
    fields: ['textLen', 'ms', 'ok', 'degraded', 'retry', 'hasDate', 'hasTime', 'hasPlace', 'conf', 'reason']
  },
  p_image: {
    group: 'parse',
    label: '图片解析',
    desc: '截图转单条待办',
    fields: ['imageKB', 'ms', 'ok', 'degraded', 'hasDate', 'hasTime', 'hasPlace', 'conf', 'reason']
  },
  p_accept: {
    group: 'parse',
    label: 'AI 结果被采纳',
    desc: '用户确认保存了 AI 填的表单（含用户改了几个字段）',
    fields: ['flow', 'edited', 'saved']
  },

  // ---- 组 5：提醒（2 个）----
  r_send: {
    group: 'remind',
    label: '提醒发送',
    desc: '一次定时提醒的发送结果（额度耗尽 43101 单独计数）',
    fields: ['kind', 'sent', 'failed', 'noQuota', 'skipped', 'reason']
  },
  r_read: {
    group: 'remind',
    label: '提醒被查看',
    desc: '用户点开提醒落到的那条待办/课程',
    fields: ['kind', 'targetKind', 'delayMin']
  },

  // ---- 组 6：风险预警（2 个）----
  r_warn: {
    group: 'risk',
    label: '风险预警展示',
    desc: '扫描出几条风险、几高档、展示了几条',
    fields: ['total', 'high', 'medium', 'low', 'shown']
  },
  r_warn_act: {
    group: 'risk',
    label: '风险被处理',
    desc: '用户从预警进入并完成了动作',
    fields: ['code', 'action', 'ms']
  },

  // ---- 组 7：反馈闭环（3 个）----
  f_open: {
    group: 'feedback',
    label: '打开纠错入口',
    desc: '用户点了纠错入口（但可能没提交）',
    fields: ['scene', 'from']
  },
  f_submit: {
    group: 'feedback',
    label: '提交反馈',
    desc: '提交成功/失败、是否跑去重、有没有写期望值',
    fields: ['scene', 'issue', 'hasExpect', 'hasText', 'ok', 'savedLocally']
  },
  f_case: {
    group: 'feedback',
    label: '反馈转评测用例',
    desc: '一条反馈被归档成 evals 用例',
    fields: ['scene', 'issue', 'caseId']
  },

  // ---- 组 8：系统（2 个）----
  sys_error: {
    group: 'system',
    label: '可预期的失败',
    desc: '操作失败：带可读原因与错误码，供失败率分析',
    fields: ['op', 'code', 'reason', 'page', 'fatal']
  },
  sys_quota: {
    group: 'system',
    label: '额度与降级',
    desc: 'AI 额度用尽、降级到本地规则、或云函数不可用',
    fields: ['kind', 'used', 'limit', 'fallback', 'scope']
  }
};

/** 事件名列表（稳定顺序，便于文档与快照对比）。 */
const EVENT_NAMES = Object.keys(EVENTS);

/**
 * 每个事件必须带的字段。缺失即视为**非法事件**（不是"用默认值补齐"）。
 *
 * 为什么宁可丢事件也不补默认值：补默认值会造出一批"看起来正常"的假数据
 * （比如 `count` 缺失补 0，聚合出来就是"AI 一条都没抽到"）。
 * 埋点数据一旦假了，比没有更危险 —— 会驱动错误的决策。
 * 这里只对**非空校验**（`!!`），不校验取值范围：范围问题由各字段的
 * `type` 声明在 `validateEvent` 里处理。
 */
const REQUIRED = {
  a_dismiss: ['flow', 'stage'],
  a_timeout: ['flow', 'ms'],
  c_import: ['source', 'ok'],
  c_change_log: ['source', 'fields'],
  c_change: ['field', 'adopted'],
  c_profile: ['action'],
  n_up: ['kind'],
  n_parse: ['status'],
  n_review: ['action'],
  n_panel: ['shown', 'selectable'],
  n_submit: ['chosen', 'applied'],
  n_undo: ['scope', 'count'],
  p_text: ['ok'],
  p_image: ['ok'],
  p_accept: ['flow', 'saved'],
  r_send: ['kind', 'sent'],
  r_read: ['kind'],
  r_warn: ['total', 'high'],
  r_warn_act: ['code', 'action'],
  f_open: ['scene'],
  f_submit: ['scene', 'issue', 'ok'],
  f_case: ['scene', 'issue'],
  sys_error: ['op', 'reason'],
  sys_quota: ['kind']
};

/** 数值字段：必须是非负有限数，且做上界截断（防止把 1e9 写进聚合）。 */
const NUMERIC = [
  'ms', 'timeoutMs', 'count', 'failCount', 'fieldCount',
  'affected', 'linked', 'manualLinked', 'unlinked',
  'textLen', 'imageKB', 'highConf', 'lowConf', 'ageHours',
  'shown', 'selectable', 'clarify', 'conflict', 'duplicate', 'chosen',
  'applied', 'skipped', 'byAction', 'total', 'high', 'medium', 'low',
  'sent', 'failed', 'noQuota', 'delayMin', 'used', 'limit', 'edited'
];

/** 枚举字段：取值必须在白名单内，否则丢掉这一条（不猜、不归到 other）。 */
const ENUMS = {
  flow: ['phrase', 'image', 'tx', 'txImage', 'course', 'courseOcr'],
  stage: ['preview', 'panel', 'form'],
  kind: [
    'text', 'image',
    'deadline', 'course', 'todo',
    'daily', 'remind',
    'deadlineReminder', 'dailySummary'
  ],
  source: ['ai', 'ocr', 'csv', 'manual', 'rule', 'cloud'],
  status: ['parsed', 'empty', 'failed', 'pending', 'parsing'],
  action: [
    'open', 'edit', 'save', 'delete', 'archive', 'confirm', 'snooze',
    'done', 'view', 'retry', 'ignore'
  ],
  scope: ['plan', 'todo', 'course', 'batch'],
  code: [
    'overdue', 'overdue-more', 'due-soon', 'clash', 'duplicate',
    'missing-date', 'course-conflict',
    'network', 'timeout', 'auth', 'quota', 'invalid', 'not-found', 'unknown'
  ],
  page: ['index', 'todos', 'schedule', 'calendar', 'notices', 'noticeDetail', 'mine', 'audit', 'feedback', 'legal'],
  // 反馈场景与问题类型。取值必须与 utils/feedback.js 的 SCENES / ISSUE_KINDS
  // 的 key 一致 —— 否则"按场景统计反馈"就会把某类问题永久漏掉。
  // 这两个字段是 f_open / f_submit / f_case 的**必需字段**（见 REQUIRED），
  // 再者它们本来就直接落进反馈记录（页面上用户看到的就是这些 label），
  // 所以校验受益大于"整条丢弃"的风险。
  scene: ['txParse', 'courseOcr', 'courseAi', 'txMatch', 'reminder', 'courseDeps', 'other'],
  issue: ['missed', 'wrongValue', 'extra', 'wrongDate', 'wrongTarget', 'overwritten', 'other']
};

/** 单个事件体的硬上限：超过就截断字段名列表，避免云文档超限。 */
const MAX_FIELDS_PER_EVENT = 24;
const MAX_FIELD_ARRAY = 12;

/** 事件名的长度上限（防止有人拼一个超长名字进来）。 */
const MAX_NAME_LEN = 40;

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * 校验并规范化一条事件体。
 *
 * 返回 `{ok, event, dropped, reason}`：
 *   - `ok: false` 时 `event` 为 null，`reason` 是人类可读的拒绝原因。
 *   - `dropped` 是"被丢掉的字段名"，即使 `ok: true` 也可能非空 ——
 *     这用于发现拼写错误（写 `cnt` 而不是 `count` 会被丢掉并报出来）。
 *
 * **不抛错**：任何非法输入都走 `ok: false` 分支。
 */
function validateEvent(name, fields) {
  const n = String(name == null ? '' : name).trim();
  if (!n) return { ok: false, event: null, dropped: [], reason: '缺少事件名' };
  if (n.length > MAX_NAME_LEN) {
    return { ok: false, event: null, dropped: [], reason: '事件名过长：' + n.length };
  }
  const spec = EVENTS[n];
  if (!spec) return { ok: false, event: null, dropped: [], reason: '未登记的事件名：' + n };

  const input = isPlainObject(fields) ? fields : {};
  const allowed = {};
  spec.fields.forEach((f) => { allowed[f] = true; });

  const out = {};
  const dropped = [];

  // 先按声明过滤（顺带把拼错的字段名收集出来）
  Object.keys(input).forEach((k) => {
    if (!allowed[k]) { dropped.push(k); return; }
    out[k] = input[k];
  });

  // 必需字段
  const missing = (REQUIRED[n] || []).filter((f) => {
    const v = out[f];
    if (v === undefined || v === null || v === '') return true;
    if (typeof v === 'boolean') return false; // false 是合法值，不能用 !! 判缺
    return false;
  });
  if (missing.length) {
    return {
      ok: false,
      event: null,
      dropped: dropped,
      reason: '缺少必需字段：' + missing.join(',')
    };
  }

  // 数值字段：非法就丢掉这个字段（而不是整条事件）——
  // 数值通常是"补充信息"，缺了事件仍然有意义。
  NUMERIC.forEach((f) => {
    if (out[f] === undefined) return;
    const v = Number(out[f]);
    if (!isFinite(v) || v < 0) {
      dropped.push(f + '(非法数值)');
      delete out[f];
      return;
    }
    // 1e9 作为上界：任何真实计数都不可能到这个量级，
    // 出现说明调用方算错了（比如把时间戳当成了条数）
    out[f] = Math.min(Math.round(v), 1e9);
  });

  // 枚举字段：非法值**丢掉整条事件**。
  // 与数值字段的处理不同，理由是：枚举通常是这个事件的**分类维度**，
  // 分类值是脏的，这条数据在聚合里就归错桶了，留着不如不要。
  //
  // ★ 但**空串按"没给"处理**，不按"值非法"处理。
  //
  // 这一条是实测踩出来的真实缺陷（阶段六）：调用方写 `page: ctx.page`
  // 而上游没传 page 时，值是空串。原实现让空串走"非法枚举"分支，
  // 于是**整条事件被丢掉** —— 结果是"用户没走某个入口"这类事件
  // 一条都记不上，而失败是静默的（只在 console.warn 里）。
  // 观测数据"看起来正常"却整片缺失，比报错难查得多。
  //
  // 语义上也成立：空串不携带任何分类信息，等价于"这个字段没提供"。
  const enumBad = [];
  const enumBlank = [];
  Object.keys(ENUMS).forEach((f) => {
    const raw = out[f];
    if (raw === undefined || raw === null) return;
    const list = ENUMS[f];
    const v = String(raw).trim();
    if (!v) {
      // 空值：丢掉字段但保留事件，并记入 dropped 便于发现调用方的遗漏
      enumBlank.push(f);
      delete out[f];
      return;
    }
    if (!list.length) return; // 空白名单表示"不校验"（保留字段以便文档完整）
    if (list.indexOf(v) < 0) { enumBad.push(f + '=' + v); return; }
    out[f] = v;
  });
  enumBlank.forEach((f) => dropped.push(f + '(空值)'));
  if (enumBad.length) {
    return {
      ok: false,
      event: null,
      dropped: dropped,
      reason: '枚举值不在白名单：' + enumBad.join(',')
    };
  }

  // 字段名数组（c_change_log 的 fields）：去重 + 截断 + 只留短字符串
  if (Array.isArray(out.fields)) {
    const seen = {};
    out.fields = out.fields
      .map((x) => String(x == null ? '' : x).trim())
      .filter((x) => {
        if (!x || x.length > 24 || seen[x]) return false;
        seen[x] = true;
        return true;
      })
      .slice(0, MAX_FIELD_ARRAY);
  }

  if (Object.keys(out).length > MAX_FIELDS_PER_EVENT) {
    return { ok: false, event: null, dropped: dropped, reason: '字段过多' };
  }

  // 自由文本字段统一截断：reason 是给人看的错误原因，可能很长
  ['reason'].forEach((f) => {
    if (typeof out[f] === 'string' && out[f].length > 120) out[f] = out[f].slice(0, 120);
  });

  return { ok: true, event: out, dropped: dropped, reason: '' };
}

/**
 * 构造一条可入库的埋点记录。
 *
 * 时间戳由调用方传入（`at`），**不在这个函数里读 Date.now()** ——
 * 这样测试可以完全确定性地断言，不需要 mock 时间。
 *
 * @returns {{ok, record, reason}}
 */
function buildEvent(name, fields, at) {
  const r = validateEvent(name, fields);
  if (!r.ok) return { ok: false, record: null, reason: r.reason };
  const t = Number(at);
  return {
    ok: true,
    reason: '',
    dropped: r.dropped,
    record: {
      name: name,
      group: EVENTS[name].group,
      fields: r.event,
      at: isFinite(t) && t > 0 ? t : 0
    }
  };
}

/**
 * 本地环形缓冲：埋点先落在内存里，页面空闲时再批量上云。
 *
 * 为什么需要它（而不是每次 emit 都直接写云）：
 *   1. 一次"识别 → 核对 → 提交"会产生 6~8 个事件，逐个写云就是 8 次网络往返，
 *      用户能感觉到卡顿；批量写是 1 次。
 *   2. 云不可用/离线时事件不能丢，否则最需要数据的场景（出问题的时候）反而没数据。
 *
 * 容量取舍：500 条。按每条约 200 字节算约 100KB，远小于本地存储上限，
 * 也不会因为长期不清理而撑爆。**超出时丢最旧的**（保留最近的行为轨迹更有价值）。
 */
const BUFFER_LIMIT = 500;

function createBuffer(limit) {
  const cap = Number(limit) > 0 ? Math.floor(Number(limit)) : BUFFER_LIMIT;
  let items = [];
  return {
    /** 追加一条。返回当前长度。 */
    push(record) {
      if (!record) return items.length;
      items.push(record);
      if (items.length > cap) items = items.slice(items.length - cap);
      return items.length;
    },
    /** 取走全部（用于批量上云）；取走后缓冲清空。 */
    takeAll() {
      const out = items;
      items = [];
      return out;
    },
    /** 只看不取（用于本地留存/调试）。 */
    peek() {
      return items.slice();
    },
    /** 只取最近 n 条（用于"额度超限时降级为只留最近若干条"）。 */
    takeLast(n) {
      const k = Number(n) > 0 ? Math.floor(Number(n)) : 0;
      if (!k) return [];
      const out = items.slice(Math.max(0, items.length - k));
      items = items.slice(0, Math.max(0, items.length - k));
      return out;
    },
    size() {
      return items.length;
    },
    clear() {
      items = [];
    }
  };
}

/**
 * 聚合一批事件，产出"能回答那三个问题"的指标。
 *
 * 这是埋点的**消费端**。没有这一步，埋点就只是数据堆积。
 *
 * 特意返回**分位数**而不只是平均值：AI 耗时是长尾分布（多数 1s，偶尔 20s），
 * 平均值会把"偶尔卡到 20 秒"这个最影响体验的事实抹平。
 */
function summarize(records) {
  const list = Array.isArray(records) ? records.filter((r) => r && r.name) : [];
  const byName = {};
  const byGroup = {};
  list.forEach((r) => {
    byName[r.name] = (byName[r.name] || 0) + 1;
    const g = r.group || (EVENTS[r.name] && EVENTS[r.name].group) || 'unknown';
    byGroup[g] = (byGroup[g] || 0) + 1;
  });

  /** 取某事件某数值字段的分位数。 */
  const quantile = (name, field, q) => {
    const xs = list
      .filter((r) => r.name === name && r.fields && typeof r.fields[field] === 'number')
      .map((r) => r.fields[field])
      .sort((a, b) => a - b);
    if (!xs.length) return null;
    const idx = Math.min(xs.length - 1, Math.max(0, Math.ceil(q * xs.length) - 1));
    return xs[idx];
  };

  /** 某事件的"某布尔字段为真的比例"。 */
  const rateOf = (name, field) => {
    const rows = list.filter((r) => r.name === name && r.fields && typeof r.fields[field] === 'boolean');
    if (!rows.length) return null;
    const yes = rows.filter((r) => r.fields[field] === true).length;
    return { yes: yes, total: rows.length, rate: yes / rows.length };
  };

  // ---- Q2 的漏斗：抽到 -> 可勾选 -> 用户勾选 -> 真正落库 ----
  // 每一步都可能掉人，且掉的原因完全不同，所以必须分开算。
  const sumField = (name, field) => list
    .filter((r) => r.name === name && r.fields && typeof r.fields[field] === 'number')
    .reduce((s, r) => s + r.fields[field], 0);

  const parsedCount = sumField('n_parse', 'count');
  const shownCount = sumField('n_panel', 'shown');
  const selectableCount = sumField('n_panel', 'selectable');
  const chosenCount = sumField('n_submit', 'chosen');
  const appliedCount = sumField('n_submit', 'applied');

  // 只取"有面板展示记录"的那些提交，避免把两条不同批次的数据混在一起
  const hasFunnel = shownCount > 0 || chosenCount > 0;

  return {
    total: list.length,
    byName: byName,
    byGroup: byGroup,
    // 成功率：只统计"该有明确成败"的事件
    parseOkRate: rateOf('p_text', 'ok'),
    imageOkRate: rateOf('p_image', 'ok'),
    // 降级率：AI 不可用回退到本地规则的比例。这个数高说明服务不稳，
    // 但**用户仍拿到了结果**——所以要和失败率分开看。
    degradedRate: (() => {
      const rows = list.filter((r) => r.name === 'p_text' || r.name === 'p_image')
        .filter((r) => r.fields && typeof r.fields.degraded === 'boolean');
      if (!rows.length) return null;
      const yes = rows.filter((r) => r.fields.degraded === true).length;
      return { yes: yes, total: rows.length, rate: yes / rows.length };
    })(),
    // 耗时：平均值会掩盖长尾，所以给 p50/p90/max
    latency: {
      textMs: {
        p50: quantile('p_text', 'ms', 0.5),
        p90: quantile('p_text', 'ms', 0.9),
        max: quantile('p_text', 'ms', 1)
      },
      imageMs: {
        p50: quantile('p_image', 'ms', 0.5),
        p90: quantile('p_image', 'ms', 0.9),
        max: quantile('p_image', 'ms', 1)
      }
    },
    // 字段抽取能力：这三个比例是"AI 到底读懂了多少"的直接度量
    fieldFill: {
      date: rateOf('p_text', 'hasDate'),
      time: rateOf('p_text', 'hasTime'),
      place: rateOf('p_text', 'hasPlace')
    },
    funnel: hasFunnel ? {
      parsed: parsedCount,
      shown: shownCount,
      selectable: selectableCount,
      chosen: chosenCount,
      applied: appliedCount,
      // 可勾选率：抽出来的东西里有多少是"能用"的（低说明抽了一堆要用户决策的）
      selectableRate: shownCount ? selectableCount / shownCount : null,
      // 采纳率：用户从可勾选项里勾了多少（低说明用户不信任 AI 的匹配）
      acceptRate: selectableCount ? chosenCount / selectableCount : null,
      // 落库率：勾了的里面真写进去多少（低说明校验拦得多）
      applyRate: chosenCount ? appliedCount / chosenCount : null
    } : null,
    // 失败原因分布：这是 Q3 的答案
    errorReasons: (() => {
      const m = {};
      list.filter((r) => r.name === 'sys_error' && r.fields && r.fields.reason)
        .forEach((r) => {
          const k = r.fields.code || 'unknown';
          m[k] = (m[k] || 0) + 1;
        });
      return m;
    })(),
    // 额度耗尽次数：这个数 > 0 就要去看"提醒到底有没有发出去"
    noQuotaCount: sumField('r_send', 'noQuota')
  };
}

/**
 * 把事件数组转成"按天 × 事件名"的计数，用于跨天趋势。
 *
 * @param {Array} records
 * @param {string} tzOffsetHours 时区偏移（默认 +8，本项目只面向国内校园）
 */
function byDay(records, tzOffsetHours) {
  const off = Number(tzOffsetHours);
  const shift = (isFinite(off) ? off : 8) * 3600 * 1000;
  const list = Array.isArray(records) ? records : [];
  const days = {};
  list.forEach((r) => {
    if (!r || !r.name || !r.at) return;
    // 用"本地日"而不是 UTC 日：按 UTC 分日会让 00:00~08:00 的行为记到前一天
    const d = new Date(Number(r.at) + shift);
    if (isNaN(d.getTime())) return;
    const key = d.toISOString().slice(0, 10);
    if (!days[key]) days[key] = { total: 0, byName: {} };
    days[key].total += 1;
    days[key].byName[r.name] = (days[key].byName[r.name] || 0) + 1;
  });
  return Object.keys(days).sort().map((k) => ({
    date: k, total: days[k].total, byName: days[k].byName
  }));
}

/**
 * 一个极简的"输入指纹"计数器，用于识别**用户重复识别同一段输入**。
 *
 * 为什么需要它：`p_text.retry` 这个字段要回答"用户是不是点了两次"。
 * 直接比较字符串在真实场景里不可靠（用户可能多加一个字再点），
 * 所以这里用长度 + 前 8 个字符的简化指纹，并只认**短时间内**的重复。
 *
 * 为什么不做成通用缓存：它只服务一个字段，做成通用的反而要处理失效、
 * 并发、内存上限一堆问题。这里 `createRetryProbe(60000)` 就够用 ——
 * 超过 60 秒的重复点击算"换了件事重来"，不算重试。
 *
 * 用法：
 *   const probe = createRetryProbe(60000);
 *   probe.mark('短语');      // 第一次 -> true（是新一轮）
 *   probe.mark('短语');      // 紧接着 -> false（重复）
 */
function createRetryProbe(windowMs) {
  const win = Number(windowMs) > 0 ? Number(windowMs) : 60000;
  let lastKey = '';
  let lastAt = 0;
  return {
    /** 记录一次输入。返回 true 表示"这是一个新的输入（不是重试）"。 */
    mark(input) {
      const s = String(input == null ? '' : input);
      const key = s.length + '|' + s.slice(0, 8);
      const now = Date.now();
      const isRepeat = key === lastKey && (now - lastAt) <= win;
      lastKey = key;
      lastAt = now;
      return !isRepeat;
    },
    reset() { lastKey = ''; lastAt = 0; }
  };
}

/**
 * 计算两个对象之间"哪些字段真的变了"，返回字段名数组。
 *
 * 用于 `c_change_log` / `a_dismiss` 这类需要"改了哪几个字段"的事件。
 * 只比对调用方关心的字段（由 `keys` 指定），这样课程对象里那些
 * 无关的元数据（`_id` / `createdAt` / `colorIndex`）不会污染计数。
 */
function changedFields(before, after, keys) {
  const b = isPlainObject(before) ? before : {};
  const a = isPlainObject(after) ? after : {};
  const list = Array.isArray(keys) ? keys : [];
  return list.filter((k) => {
    const x = b[k];
    const y = a[k];
    // 数组按内容比：课表的 weeks 是数组，引用不同但内容相同不该算变化
    if (Array.isArray(x) || Array.isArray(y)) {
      return JSON.stringify(x || []) !== JSON.stringify(y || []);
    }
    const nx = x == null ? '' : x;
    const ny = y == null ? '' : y;
    return String(nx) !== String(ny);
  });
}

module.exports = {
  EVENTS,
  EVENT_NAMES,
  REQUIRED,
  BUFFER_LIMIT,
  MAX_FIELD_ARRAY,
  validateEvent,
  buildEvent,
  createBuffer,
  createRetryProbe,
  changedFields,
  summarize,
  byDay
};
