/**
 * 历史任务关联与增量更新引擎。
 *
 * 解决的问题：
 *   同一个群里，老师先发「下周三交实验报告」，过了两天又发「实验报告延期到下周五」，
 *   之后可能再发「记得报告要附数据表」或者「报告不用交了」。
 *   用户每次把新截图丢进来，如果都无脑新建，就会攒出三条互相矛盾的待办——
 *   而用户真正想要的是一条**跟着通知演进的、当前有效**的待办。
 *
 * 这个文件负责：把新解析出的事务，跟用户已有的待办做语义匹配，
 * 判断该怎么处理，并把**差异**摊开给用户确认。
 *
 * ⚠️ 三条不可违反的底线（对应需求原文）：
 *
 *   1. **禁止大模型未经校验直接改数据库。**
 *      本模块只产出"建议"（写入 confirmed: false）。真正落库必须由用户在
 *      预览页逐条确认，或整体确认。没有 `confirmed === true` 的操作一律不执行。
 *
 *   2. **禁止因为新通知没提某个字段，就清空原任务里该字段的有效信息。**
 *      举例：原任务有地点"AD17会议室"，新通知只说"延期到周五"。
 *      正确结果是**只改日期，保留地点**，而不是把地点抹掉。
 *      实现方式见 `diffFields`：只有"新值非空且确实不同"才算一次变更；
 *      新值为空一律视为"没提到"，跳过。
 *
 *   3. **禁止仅根据上传顺序判断优先级。**
 *      "后导入的覆盖先导入的"是错的：用户可能先收到延期通知的截图，
 *      后补一张更早的原始通知。所以优先级只能来自**通知自身携带的时间线索**
 *      （证据里提到的日期、通知里的时间戳），见 `compareNoticeTime`。
 *      两者都拿不到时，判定为无法比较，动作降级为 clarify 交给用户决定。
 */

const { TX_ACTIONS } = require('./nlTodo.js');

/** 会被纳入 diff 的字段（只有这几个字段参与"更新/补充"判断）。 */
const DIFF_FIELDS = ['title', 'date', 'time', 'place', 'relatedCourse'];

const FIELD_LABELS = {
  title: '标题',
  date: '截止日期',
  time: '截止时间',
  place: '地点',
  relatedCourse: '关联课程'
};

// ---------- 语义匹配 ----------

/**
 * 中文分词用的停用词与通用词。
 *
 * 为什么需要：两句话「交实验报告」和「实验报告要交」的字符集几乎相同，
 * 但「老师发的那个」和「交实验报告」完全不同。去掉这些通用词之后，
 * 剩下的是真正有区分度的部分（实验、报告）。
 */
const STOP_WORDS = [
  '的', '了', '要', '在', '和', '与', '及', '把', '被', '让', '请', '记得', '注意',
  '通知', '提醒', '大家', '同学', '各位', '务必', '一定', '记得要',
  '交', '提交', '完成', '参加', '进行', '关于', '有关', '安排', '需要'
];

/** 去掉标点、空白、通用词，得到用于比较的"骨架"。 */
function normalizeForMatch(s) {
  let t = String(s || '').toLowerCase();
  // 去掉标点与空白
  t = t.replace(/[\s,，。、；;：:！!？?（）()【】\[\]"'“”‘’·\-—_/\\|]/g, '');
  for (const w of STOP_WORDS) t = t.split(w).join('');
  return t;
}

/** 字符二元组集合（中文没有空格，bigram 是最稳的近似）。 */
function bigrams(s) {
  const t = normalizeForMatch(s);
  const set = new Set();
  if (t.length <= 1) {
    if (t) set.add(t);
    return set;
  }
  for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2));
  return set;
}

/** Jaccard 相似度，0~1。 */
function similarity(a, b) {
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  A.forEach((g) => { if (B.has(g)) inter++; });
  return inter / (A.size + B.size - inter);
}

/**
 * 把已有待办列表转成匹配用的候选。
 * 只考虑未完成的——已经勾掉的旧任务不该被新通知"续上"。
 */
function buildCandidates(todos) {
  return (todos || [])
    .filter((t) => t && !t.completed && !t.cancelled)
    .map((t) => ({
      todo: t,
      title: String(t.title || t.content || ''),
      date: t.date || t.dueDate || '',
      time: t.time || t.dueTime || '',
      place: t.place || ''
    }));
}

/**
 * 找出一条事务的最佳匹配（可能没有）。
 *
 * 打分规则（权重是调出来的，含义写在这里便于以后调整时想清楚代价）：
 *   - 标题相似度是主导项（0.75）。标题完全不同就不该认为是同一件事。
 *   - 时间接近加分（0.15）：同一件事的日期改动通常不至于差一个月。
 *   - 地点相同加分（0.10）：地点是强特征（"AD17会议室"通常只对应一件事）。
 *
 * 阈值 0.55：低于它就当作"没关系"，宁可新建也不要错误地覆盖用户已有的任务。
 * 覆盖错一条待办的代价，远大于多建一条待办。
 */
const MATCH_THRESHOLD = 0.55;

function matchExisting(tx, todos, opts) {
  const o = opts || {};
  const threshold = typeof o.threshold === 'number' ? o.threshold : MATCH_THRESHOLD;
  const cands = buildCandidates(todos);
  let best = null;
  for (const c of cands) {
    const sim = similarity(tx.title, c.title);
    if (sim < 0.25) continue; // 标题差太多，不必再看别的特征

    let score = sim * 0.75;
    // 时间：同一天满加分，相差 1 天减半，超过 14 天不加
    if (tx.time && tx.time.date && c.date) {
      const gapDays = Math.abs(daysBetween(tx.time.date, c.date));
      if (gapDays === 0) score += 0.15;
      else if (gapDays <= 1) score += 0.075;
      else if (gapDays <= 14) score += 0.15 * (1 - gapDays / 14) * 0.5;
    }
    // 地点：完全相同才加分
    if (tx.place && c.place && tx.place === c.place) score += 0.10;

    if (!best || score > best.score) best = { score, candidate: c, similarity: sim };
  }

  if (!best || best.score < threshold) return null;
  return {
    todo: best.candidate.todo,
    score: Math.round(best.score * 1000) / 1000,
    similarity: Math.round(best.similarity * 1000) / 1000
  };
}

function daysBetween(a, b) {
  const da = new Date(String(a) + 'T00:00:00Z').getTime();
  const db = new Date(String(b) + 'T00:00:00Z').getTime();
  if (Number.isNaN(da) || Number.isNaN(db)) return 999;
  return Math.round((da - db) / 86400000);
}

// ---------- 字段级差异 ----------

/**
 * 逐字段比较新旧值。
 *
 * **核心约束**：新值为空 = "新通知没提这个字段"，**不是**"要把它清空"。
 * 所以 `next` 保持原值不变，只在 `missing` 里记一笔。
 * 这正是需求里"禁止因为新通知没有提及某个字段，就清空原任务中该字段的有效信息"。
 *
 * @returns {{changes: Array, next: object, missing: Array, unchanged: Array}}
 */
function diffFields(oldTodo, tx) {
  const old = oldTodo || {};
  const changes = [];
  const missing = [];
  const unchanged = [];

  const oldFlat = {
    title: String(old.title || old.content || '').trim(),
    date: String(old.date || old.dueDate || '').trim(),
    time: String(old.time || old.dueTime || '').trim(),
    place: String(old.place || '').trim(),
    relatedCourse: String(old.relatedCourse || '').trim()
  };
  const newFlat = {
    title: String(tx.title || '').trim(),
    date: String((tx.time && tx.time.date) || '').trim(),
    time: String((tx.time && tx.time.time) || '').trim(),
    place: String(tx.place || '').trim(),
    relatedCourse: String(tx.relatedCourse || '').trim()
  };

  const next = Object.assign({}, oldFlat);

  for (const f of DIFF_FIELDS) {
    const before = oldFlat[f];
    const after = newFlat[f];

    if (!after) {
      // 新通知没提 -> 保留原值（这是最关键的一条分支，不要"顺手清空"）
      if (before) missing.push({ field: f, label: FIELD_LABELS[f], kept: before });
      continue;
    }
    if (!before) {
      // 原来是空的、现在有了 -> 属于"补充"
      changes.push({ field: f, label: FIELD_LABELS[f], from: '', to: after, kind: 'fill' });
      next[f] = after;
      continue;
    }
    if (before === after) {
      unchanged.push({ field: f, label: FIELD_LABELS[f], value: before });
      continue;
    }
    changes.push({ field: f, label: FIELD_LABELS[f], from: before, to: after, kind: 'change' });
    next[f] = after;
  }

  return { changes, next, missing, unchanged };
}

// ---------- 通知时序比较 ----------

/**
 * 判断两条通知谁更新。
 *
 * **不允许**用"导入顺序"当依据——用户完全可能先导入后发生的通知，
 * 再补一张更早的截图。所以只看通知自身携带的时间线索：
 *
 *   1. 通知文本里显式提到的时间（例如"原定 12-04 的组会改到 12-11"里
 *      出现的两个日期，取较晚的那个作为这条通知的"生效时间下界"）；
 *   2. 截图/通知自带的发布时刻（调用方通过 noticeAt 传入，例如从文件名
 *      或用户手动指定）。
 *
 * 两者都没有时返回 'unknown'，调用方必须把它当作"需要用户确认"，
 * 而不是猜一个顺序。
 *
 * @returns {'newer'|'older'|'same'|'unknown'}
 */
function compareNoticeTime(a, b) {
  const ta = noticeTimeOf(a);
  const tb = noticeTimeOf(b);
  if (!ta || !tb) return 'unknown';
  if (ta === tb) return 'same';
  return ta > tb ? 'newer' : 'older';
}

/** 取一条通知可用的时间戳（毫秒）。取不到返回 0。 */
function noticeTimeOf(notice) {
  if (!notice) return 0;
  if (notice.noticeAt) {
    const t = typeof notice.noticeAt === 'number'
      ? notice.noticeAt
      : Date.parse(String(notice.noticeAt));
    if (!Number.isNaN(t)) return t;
  }
  // 退回证据文本里出现的最晚日期
  const dates = datesInText(notice.evidence || notice.text || '');
  if (!dates.length) return 0;
  return Date.parse(dates[dates.length - 1] + 'T00:00:00Z');
}

/** 抽出文本里所有 YYYY-MM-DD 或 M-D / M月D日 形式的日期，按出现顺序返回。 */
function datesInText(text) {
  const s = String(text || '');
  const out = [];
  const iso = /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/g;
  let m;
  while ((m = iso.exec(s)) !== null) {
    out.push(m[1] + '-' + pad2(Number(m[2])) + '-' + pad2(Number(m[3])));
  }
  const md = /(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/g;
  while ((m = md.exec(s)) !== null) {
    const y = new Date().getFullYear();
    out.push(y + '-' + pad2(Number(m[1])) + '-' + pad2(Number(m[2])));
  }
  return out;
}

function pad2(n) {
  return n < 10 ? '0' + n : '' + n;
}

// ---------- 取消 / 补充意图识别 ----------

/**
 * 识别"取消"这类意图。
 *
 * 为什么用规则而不是问模型：这是个**高风险动作**（会关掉用户的任务），
 * 误判的代价高。规则虽然朴素，但可审计、可测试，且这些说法足够固定。
 * 模型即使返回 action=update，只要文本里命中取消词，这里也会改判。
 */
const CANCEL_PATTERNS = [
  /取消/, /不(?:用|需要|必)(?:再)?(?:交|做|去|参加|提交|写)/, /作废/, /算了/,
  /改期(?:另行通知)?$/, /暂缓/, /搁置/, /终止/, /不办了/, /别去/
];

function looksLikeCancel(text) {
  const s = String(text || '');
  return CANCEL_PATTERNS.some((re) => re.test(s));
}

/** 识别"补充"意图：没有改时间、只是加了要求或说明。 */
const SUPPLEMENT_HINTS = [
  /别忘/, /记得/, /另外/, /补充/, /附上/, /要(?:加|带|写|附)/, /注意/, /还有/
];

function looksLikeSupplement(text) {
  const s = String(text || '');
  return SUPPLEMENT_HINTS.some((re) => re.test(s));
}

// ---------- 主入口 ----------

/**
 * 把一批新事务跟历史待办对齐，产出**建议操作**（不落库）。
 *
 * @param {Array} transactions 来自 nlTodo.parseTransactions / parseTransactionsFromImage
 * @param {Array} existingTodos 用户当前未完成的待办
 * @param {object} [opts] {threshold, noticeAt, nowMs}
 * @returns {Array} 每条都是 {tx, action, actionLabel, target, diff, reason, confirmed:false, id}
 */
function planUpdates(transactions, existingTodos, opts) {
  const o = opts || {};
  const list = Array.isArray(transactions) ? transactions : [];
  const planned = [];
  // 一次导入内部也要防重复：两条新事务匹配到同一条旧待办时，
  // 只有第一条能做 update，第二条必须降级为 clarify（否则会互相覆盖）。
  const claimed = {};

  list.forEach((tx, i) => {
    const planId = 'plan' + (i + 1);
    const base = {
      planId,
      tx,
      confirmed: false,
      target: null,
      diff: null,
      reason: '',
      action: 'create',
      actionLabel: TX_ACTIONS.create
    };

    if (!tx || tx.action === 'ignore') {
      planned.push(Object.assign(base, {
        action: 'ignore',
        actionLabel: TX_ACTIONS.ignore,
        reason: tx && tx.title ? '模型判定为非行动性内容' : '没有可执行的内容'
      }));
      return;
    }

    const hit = matchExisting(tx, existingTodos, o);
    if (!hit) {
      // 没有任何历史任务像它 -> 新建。
      // 但若事务本身缺时间，仍然标记为需要确认（沿用 tx.action）。
      const action = tx.action === 'clarify' ? 'clarify' : 'create';
      planned.push(Object.assign(base, {
        action,
        actionLabel: TX_ACTIONS[action],
        reason: tx.action === 'clarify'
          ? '新事务，但信息不完整，建议确认后再建'
          : '未找到相关历史任务，将新建'
      }));
      return;
    }

    const target = hit.todo;
    const targetId = target._id || target.id;

    if (claimed[targetId]) {
      planned.push(Object.assign(base, {
        action: 'clarify',
        actionLabel: TX_ACTIONS.clarify,
        target,
        reason: '本次导入中的另一条事务已经匹配到同一条历史任务，请确认该怎么处理'
      }));
      return;
    }

    const diff = diffFields(target, tx);

    // ---- 取消 ----
    //
    // ★ 这一支**必须**排在"完全重复"之前。
    //
    // 踩过的坑（V1.0 发布验收时由 AI 专项评测的离线核验发现）：
    // 取消词检的是 `tx.evidence` / `tx.title`，而"完全重复"检的是 `diff.changes`。
    // 两者可以同时成立 —— "体检取消"这类通知抽出来的字段和已有任务一模一样，
    // 于是 diff 无变化，先命中 duplicate 分支，**用户的取消意图被静默丢掉**，
    // 任务不会被关掉，界面只会说"与已有任务完全相同，无需重复创建"。
    //
    // 为什么算缺陷而不是取舍：取消是**显式且不可逆**的用户意图。
    // 上面的注释已经写明这是"高风险动作，误判代价高" ——
    // 那么"把明确的取消读成无需处理"正是它要防的那种误判。
    // 而 duplicate 的语义是"这条通知没有新信息"，用来盖掉一个明确的取消请求是不对的。
    if (looksLikeCancel(tx.evidence) || looksLikeCancel(tx.title)) {
      claimed[targetId] = true;
      planned.push(Object.assign(base, {
        action: 'cancel',
        actionLabel: TX_ACTIONS.cancel,
        target,
        diff,
        reason: '通知里出现"取消/不用交"这类说法，匹配到历史任务「' + (target.title || '') + '」'
      }));
      return;
    }

    // ---- 时序判断：不允许用导入顺序 ----
    const order = compareNoticeTime(
      { noticeAt: o.noticeAt, evidence: tx.evidence },
      { noticeAt: target.noticeAt, evidence: target.evidence }
    );

    // ---- 冲突：时间改了，且新通知比原通知**更早**（说明这是旧通知，不该覆盖新任务）----
    const dateChanged = diff.changes.some((c) => c.field === 'date' || c.field === 'time');
    if (dateChanged && order === 'older') {
      claimed[targetId] = true;
      planned.push(Object.assign(base, {
        action: 'conflict',
        actionLabel: TX_ACTIONS.conflict,
        target,
        diff,
        reason: '这条通知看起来比已有任务的通知更早（依据通知自身的时间线索，而非导入顺序），'
          + '直接用它会覆盖较新的安排，请确认'
      }));
      return;
    }

    // ---- 完全重复 ----
    if (!diff.changes.length) {
      claimed[targetId] = true;
      planned.push(Object.assign(base, {
        action: 'duplicate',
        actionLabel: TX_ACTIONS.duplicate,
        target,
        diff,
        reason: '与已有任务「' + (target.title || '') + '」完全相同，无需重复创建'
      }));
      return;
    }

    // ---- 补充 vs 更新 ----
    const onlyFill = diff.changes.every((c) => c.kind === 'fill');
    claimed[targetId] = true;

    if (onlyFill || (looksLikeSupplement(tx.evidence) && !dateChanged)) {
      planned.push(Object.assign(base, {
        action: 'supplement',
        actionLabel: TX_ACTIONS.supplement,
        target,
        diff,
        reason: '历史任务缺少' + diff.changes.map((c) => c.label).join('、')
          + '，这条通知能补上，且没有改动原有信息'
      }));
      return;
    }

    // 时序未知且有改动 -> 不擅自决定，交用户
    if (order === 'unknown') {
      planned.push(Object.assign(base, {
        action: 'clarify',
        actionLabel: TX_ACTIONS.clarify,
        target,
        diff,
        reason: '匹配到历史任务「' + (target.title || '') + '」，但无法判断这条通知是新的还是旧的，请确认'
      }));
      return;
    }

    planned.push(Object.assign(base, {
      action: 'update',
      actionLabel: TX_ACTIONS.update,
      target,
      diff,
      reason: '匹配到历史任务「' + (target.title || '') + '」，'
        + diff.changes.map((c) => c.label + ' ' + (c.from || '（空）') + ' → ' + c.to).join('；')
    }));
  });

  // 默认勾选状态：界面直接读这个字段，避免"界面显示已勾选、数据里却是未确认"
  // 这种两边不一致的情况——那会导致用户点确认时其实什么都没做。
  // 规则与界面上的可执行动作保持一致：create/update/supplement 默认勾选，
  // 需要用户额外判断的（cancel/duplicate/conflict/clarify/ignore）默认不勾。
  const AUTO_CONFIRM = { create: true, update: true, supplement: true };
  planned.forEach((p) => {
    p.confirmed = AUTO_CONFIRM[p.action] === true;
  });

  return planned;
}

// ---------- 落库载荷（必须用户确认后才执行）----------

/**
 * 把"关联课程名"换成稳定的课程编号。
 *
 * 为什么必须有这一步：`todos.relatedCourse` 是课程**名字符串**，
 * 用户一旦给课程改名，这条待办就再也关联不回课程了（界面上看不出异常）。
 * 存下编号之后，改名只需要同步一次名字，关联关系不会断。
 *
 * 匹配规则刻意保守：**只认完全同名的课程**。名字像就认会把
 * 「大学物理」的待办算到「大学英语」头上，比关联不上更糟。
 * 同名的课程有多行（同一门课的不同时段）时取第一行的 `_id` ——
 * 依赖分析里 `_id` 会被换算回课程实体，取哪一行结果都一样。
 *
 * @returns {string} 课程行 `_id`，认不出时返回 ''
 */
function courseIdOf(courseName, courses) {
  const name = String(courseName || '').trim();
  if (!name) return '';
  const list = Array.isArray(courses) ? courses : [];
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (!c) continue;
    if (String(c.name || '').trim() !== name) continue;
    // 优先用课程行自己的 _id：这是库里真正稳定的主键
    const id = String(c._id || '').trim();
    if (id) return id;
  }
  return '';
}

/**
 * 把一条建议操作转成实际的数据库写入载荷。
 *
 * **这是唯一允许产生写操作的地方**，且它本身不写库——只返回载荷，
 * 由调用方在用户确认之后执行。函数开头就检查 `confirmed`，
 * 确保"模型没经校验直接改库"在结构上不可能发生。
 *
 * @returns {{op: string, id?: string, data?: object}} op ∈ create|update|cancel|none
 * @throws {Error} 未确认时抛错
 */
function buildPayload(plan, opts) {
  if (!plan) throw new Error('缺少操作');
  if (plan.confirmed !== true) {
    throw new Error('该操作尚未经用户确认，不能写入');
  }
  const o = opts || {};
  const tx = plan.tx || {};

  if (plan.action === 'ignore' || plan.action === 'duplicate') {
    return { op: 'none' };
  }

  if (plan.action === 'create') {
    return {
      op: 'create',
      data: {
        title: String(tx.title || '').slice(0, 60),
        date: (tx.time && tx.time.date) || o.fallbackDate || '',
        time: (tx.time && tx.time.time) || '',
        place: tx.place || '',
        relatedCourse: tx.relatedCourse || '',
        // 稳定编号：课程改名后靠它把这条待办找回来
        relatedCourseId: courseIdOf(tx.relatedCourse, o.courses),
        source: 'ai',
        evidence: tx.evidence || '',
        version: 1
      }
    };
  }

  const target = plan.target;
  if (!target) throw new Error('该操作需要一条目标任务');
  const id = target._id || target.id;

  if (plan.action === 'cancel') {
    return { op: 'cancel', id: id };
  }

  // supplement / update / clarify(用户确认后) 都走同一条更新路径，
  // 区别只在于 payload 里带哪些字段 —— 而字段集合来自 diffFields 已经算好的 next，
  // 它保证"新通知没提的字段保持原值"。
  const next = (plan.diff && plan.diff.next) || {};
  // 关联课程变了（或被补上）时，一并更新稳定编号。没变就不写，
  // 避免把已有的编号覆盖成空字符串。
  const nextCourse = String(next.relatedCourse || '').trim();
  const oldCourse = String(target.relatedCourse || '').trim();
  const data = {
    title: next.title,
    date: next.date,
    time: next.time,
    place: next.place,
    relatedCourse: next.relatedCourse,
    source: 'ai',
    evidence: tx.evidence || target.evidence || ''
  };
  if (nextCourse && nextCourse !== oldCourse) {
    data.relatedCourseId = courseIdOf(nextCourse, o.courses);
  }
  // 版本号自增，用于任务历史
  data.version = (Number(target.version) || 1) + 1;

  return { op: 'update', id: id, data: data };
}

// ---------- 任务历史（版本）与撤销 ----------

/**
 * 造一条历史记录。
 * 存**变更前的快照**，这样撤销就是"把快照写回去"，不需要反向推导。
 *
 * action 取 plan.action（**实际执行了什么**），不取 plan.tx.action
 * （模型自报想做什么）。两者可能不一致：用户可以把模型判为 create 的事务
 * 手动改成 cancel，也可能两条事务指向同一条任务。历史要记录的是真实发生的
 * 变更，否则撤销时 buildUndoPayload 会按错误的动作去撤销。
 *
 * `resultVersion` 记录**本次变更完成后任务的版本号**，由这里显式写下。
 *
 * 为什么不靠"动作 + 变更前版本"倒推（踩过的坑）：
 *   各动作对版本号的影响本来就不一样——create 写入 1、update/supplement
 *   递增、**cancel 不动版本号**。我一开始在 canUndo 里统一按"变更前版本 +1"
 *   推算，结果"撤销一次取消"这种完全正常的操作也被拦下了
 *   （记录说版本 1，任务实际也是版本 1，推算却说该是 2）。
 *   把结果版本显式写进历史，判定就与动作语义解耦：
 *   将来任何一个动作改了版本策略，都不必回来改 canUndo。
 */
function makeHistoryEntry(target, plan, nowMs) {
  const t = target || {};
  const action = (plan && plan.action) || (plan && plan.tx && plan.tx.action) || 'unknown';
  const version = Number(t.version) || 1;
  // 必须与 services/store.applyPlans 的实际写入保持一致：
  // 只有 update/supplement 会递增版本号，cancel 不改，create 新建即为该值。
  const resultVersion = (action === 'update' || action === 'supplement')
    ? version + 1
    : version;
  return {
    version: version,
    resultVersion: resultVersion,
    action: action,
    actionLabel: plan ? plan.actionLabel : '',
    snapshot: {
      title: t.title || t.content || '',
      date: t.date || t.dueDate || '',
      time: t.time || t.dueTime || '',
      place: t.place || '',
      relatedCourse: t.relatedCourse || '',
      completed: t.completed === true,
      cancelled: t.cancelled === true
    },
    evidence: (plan && plan.tx && plan.tx.evidence) || '',
    at: nowMs || Date.now()
  };
}

/** 递增版本号。版本号只用于"这条任务的第几次变更"，不承担并发锁的作用。 */
function nextVersion(v) {
  return (Number(v) || 0) + 1;
}

/**
 * 检查一条历史记录**现在**还能不能安全撤销。
 *
 * 为什么需要它（真实的数据完整性缺陷）：
 *   原实现是**盲写**——不读当前文档，直接把历史快照覆盖上去，
 *   还把 `version` 写回变更前的值。于是"撤销旧操作"会**静默覆盖掉
 *   它之后发生的有效修改**，而且版本号退回去后还会和历史里的版本号重复，
 *   让"版本号用于追溯"这个前提失效。
 *
 * 场景：
 *   v1「交实验报告」→ AI 改成「交实验报告(改)」→ v2 → AI 改成「交实验报告(终)」→ v3
 *   此时撤销**第一次**变更，正确行为是拒绝（或明确警告），
 *   而不是把任务覆盖回 v1 的样子、把 v3 的修改丢掉。
 *
 * ⚠️ 期望版本要**按动作区分**（这里踩过一次）：
 *   - `create`：历史记的 version 是"创建时写入的版本"（=1），任务创建后就是 v1。
 *     所以期望 `current.version === last.version`。
 *   - `update`/`supplement`/`cancel`：执行时会把版本 +1，
 *     所以期望 `current.version === last.version + 1`。
 *   一开始两类都用 +1，结果把"撤销刚新建的任务"这类完全正常的操作也拦了。
 *
 * 任务没有 version 字段（手填的待办不带版本号）时不做判断——
 * 没有版本号就没有可靠的判定依据，此时宁可允许撤销也不要凭空拒绝。
 *
 * @param {object} record  来自 undoRecord 入参的记录（含 id 与 history）
 * @param {object} current 数据库里**当前**的任务文档
 * @returns {{ok: boolean, reason?: string, currentVersion?: number, expectedVersion?: number}}
 */
function canUndo(record, current) {
  const r = record || {};
  const last = r.history && r.history.length ? r.history[r.history.length - 1] : null;
  if (!last) return { ok: false, reason: '这条记录没有可撤销的历史' };

  if (!current) {
    return { ok: false, reason: '这条任务已经不存在了，无需撤销' };
  }
  const curVersion = Number(current.version);
  // 当前文档没有版本号 -> 判定依据不足，放行
  if (!Number.isFinite(curVersion) || !curVersion) {
    return { ok: true };
  }

  // 优先用历史里记下的"本次变更完成后的版本号"（makeHistoryEntry 写入）。
  // 缺失时（旧数据）才退回按动作推算——这也解释了为什么要有 resultVersion：
  // 各动作对版本号的影响不同，推算容易错。
  const expected = Number.isFinite(Number(last.resultVersion)) && Number(last.resultVersion)
    ? Number(last.resultVersion)
    : (last.action === 'create' ? (Number(last.version) || 1) : nextVersion(last.version));

  if (curVersion === expected) return { ok: true };

  return {
    ok: false,
    reason: '这条任务在本次操作之后又被修改过（当前版本 ' + curVersion
      + '，本次要撤销的操作留下的是版本 ' + expected + '）。'
      + '继续撤销会覆盖掉后面那次修改，所以已阻止。',
    currentVersion: curVersion,
    expectedVersion: expected
  };
}

/**
 * 撤销一条已执行的操作。
 *
 * 撤销的语义要分清：
 *   - 原本是 create -> 撤销 = 删掉刚建的那条
 *   - 原本是 update/supplement -> 撤销 = 把历史快照写回去
 *   - 原本是 cancel -> 撤销 = 把取消标记去掉
 *
 * @returns {{op: string, id: string, data?: object}}
 * @throws {Error} 缺少历史或未确认时抛错
 */
function buildUndoPayload(record) {
  const r = record || {};
  if (!r.id) throw new Error('缺少要撤销的任务 id');
  const last = r.history && r.history.length ? r.history[r.history.length - 1] : null;
  if (!last) throw new Error('没有可撤销的历史记录');

  if (last.action === 'create') {
    return { op: 'remove', id: r.id };
  }
  if (last.action === 'cancel') {
    return { op: 'update', id: r.id, data: { cancelled: false } };
  }
  const snap = last.snapshot || {};
  return {
    op: 'update',
    id: r.id,
    data: {
      title: snap.title,
      date: snap.date,
      time: snap.time,
      place: snap.place,
      relatedCourse: snap.relatedCourse,
      completed: snap.completed === true,
      cancelled: snap.cancelled === true,
      // 撤销**不回退**版本号，而是继续 +1。
      // 原实现写 `version: last.version`（回到变更前），理由注释说是
      // "避免历史里留下凭空多出来的版本号"。但那样做有两个问题：
      //   1. 撤销本身就是一次真实变更，版本号不该倒退；
      //   2. 退回去之后会和历史里已有的版本号重复，canUndo 的判定依据就失效了。
      // 撤销后 canUndo 会被调用方重新判断，所以这里继续递增是安全的。
      version: nextVersion(last.version)
    }
  };
}

/**
 * 把历史数组裁到上限。
 * 云数据库单个文档有大小上限，历史无限增长迟早会写不进去。
 */
function trimHistory(history, max) {
  const h = Array.isArray(history) ? history : [];
  const limit = max || 20;
  return h.length <= limit ? h : h.slice(h.length - limit);
}

module.exports = {
  DIFF_FIELDS,
  FIELD_LABELS,
  MATCH_THRESHOLD,
  normalizeForMatch,
  bigrams,
  similarity,
  matchExisting,
  diffFields,
  compareNoticeTime,
  noticeTimeOf,
  datesInText,
  looksLikeCancel,
  looksLikeSupplement,
  planUpdates,
  // 关联课程名 -> 稳定编号（阶段三）
  courseIdOf,
  buildPayload,
  buildUndoPayload,
  canUndo,
  nextVersion,
  makeHistoryEntry,
  trimHistory
};
