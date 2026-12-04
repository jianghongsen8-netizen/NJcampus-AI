/**
 * 课程 ↔ 事务 依赖关系（阶段三）。
 *
 * 要解决的问题：
 *
 *   1. **改名即断链。** `todos.relatedCourse` 存的是课程**名字符串**
 *      （见 `utils/nlTodo.js:764-792`）。用户把「高数」改成「高等数学」之后，
 *      原来那条待办还写着旧名字，两边就对不上了 —— 界面上看不出任何异常，
 *      但"课程变更影响分析"永远找不到它。
 *   2. **改名之后不许瞎认。** 反过来也要守住：不能因为名字像就自动关联，
 *      否则「大学英语」改名后会把「大学物理」的待办也算进来。
 *
 * 所以这里的定位是**证据驱动**：
 *   - `relatedCourseId` 命中 -> `strong`（唯一可靠的联系）
 *   - 只有名字命中 -> `legacy`（改造之前写入的数据）
 *   - 签名命中才认为"值得问用户一句" -> `suspect`
 *   - 其余一律不关联
 *
 * 纯函数，不做任何 IO，也不改任何数据。真正的写入由页面在用户确认后执行。
 */

/**
 * 稳定实体 id 的前缀。
 * 用行号（`courses` 里的第几行）而不是课程名，是因为课程名正是会变的东西。
 */
const ENTITY_PREFIX = 'course-';

/** 未关联到任何课程的依赖归到这个桶，方便界面提示"去补关联"。 */
const UNLINKED = 'unlinked';

/** 关联强度，从强到弱。数字越小越强。 */
const STRENGTH = { strong: 0, legacy: 1, suspect: 2 };

/** 不该被当成"有一条待办"的记录：已取消/已完成的靠 status 判，不在这里判。 */
const LIVE_STATUSES = ['pending', 'doing', 'todo', ''];

function str(v) {
  return String(v == null ? '' : v).trim();
}

/** 归一化课程/待办里的名字，用于比较。去空白、转小写、去掉常见后缀噪声。 */
function normName(name) {
  return str(name)
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[（(].*?[)）]/g, '');
}

/**
 * 从课程名里抽"可比较的签名"。
 *
 * 中文课名常被简写，但简写方向不固定：「大学英语」可能写成「英语」，
 * 「高等数学」可能写成「高数」。所以这里不用前缀匹配，而是抽**特征字**：
 * 去掉"大学/高等/基础/专业/技术/原理/概论"这类通用词，剩下的字才算特征。
 * 只有当一门课的签名**完整地**出现在另一门课的签名里、且长度足够时，
 * 才认为"可能是同一门课改名了"。
 */
const GENERIC_WORDS = [
  '大学', '高等', '高级', '基础', '专业', '技术', '原理', '概论', '导论',
  '理论', '应用', '现代', '普通', '实验', '实践', '课程', '学', '课'
];

function nameSignature(name) {
  let s = normName(name);
  if (!s) return '';
  // 长词先替换，避免"大学"把"大学生"里的字拆坏
  const words = GENERIC_WORDS.slice().sort((a, b) => b.length - a.length);
  for (const w of words) {
    s = s.split(w).join('');
  }
  return s;
}

/**
 * 构建课程索引。
 *
 * @param {Array} courses `courses` 集合的行（一个教学时段一行）
 * @returns {{entities: Array, entityOfRow: Object}}
 *   entities 每项：`{ entityId, name, rowIds, slotCount, daySummary, weeksLabel,
 *                    nameSignature }`
 */
function buildCourseIndex(courses) {
  const rows = Array.isArray(courses) ? courses : [];
  const order = [];
  const buckets = new Map();

  rows.forEach((row, i) => {
    if (!row) return;
    const name = str(row.name);
    if (!name) return; // 没有课名的脏数据不进索引，否则会造出一个"空课程"
    const key = normName(name);
    if (!buckets.has(key)) {
      buckets.set(key, { name: name, rows: [] });
      order.push(key);
    }
    buckets.get(key).rows.push({
      rowId: str(row._id) || 'idx' + i,
      dayOfWeek: Number(row.dayOfWeek) || 0,
      startSection: Number(row.startSection) || 0,
      endSection: Number(row.endSection) || 0,
      weeks: Array.isArray(row.weeks) ? row.weeks.slice() : [],
      location: str(row.location),
      teacher: str(row.teacher)
    });
  });

  const entities = order.map((key, i) => {
    const b = buckets.get(key);
    const days = [];
    const locations = [];
    const teachers = [];
    let minSection = 0;
    let maxSection = 0;
    b.rows.forEach((r) => {
      if (r.dayOfWeek && days.indexOf(r.dayOfWeek) < 0) days.push(r.dayOfWeek);
      // 一门课可能换过教室/老师，所以是列表而不是单值；
      // 但同一门课通常只有一个，绝大多数时候列表长度为 1。
      if (r.location && locations.indexOf(r.location) < 0) locations.push(r.location);
      if (r.teacher && teachers.indexOf(r.teacher) < 0) teachers.push(r.teacher);
      if (r.startSection) {
        minSection = minSection ? Math.min(minSection, r.startSection) : r.startSection;
        maxSection = Math.max(maxSection, r.endSection || r.startSection);
      }
    });
    days.sort((a, c) => a - c);
    return {
      // 行号做 id：课程名会改，行号不会
      entityId: ENTITY_PREFIX + i,
      name: b.name,
      nameSignature: nameSignature(b.name),
      rowIds: b.rows.map((r) => r.rowId),
      slotCount: b.rows.length,
      days: days,
      minSection: minSection,
      maxSection: maxSection,
      locations: locations,
      teachers: teachers,
      location: locations.join('、'),
      teacher: teachers.join('、')
    };
  });

  // 行 id -> 实体 id，供"按 _id 精确关联"时反查
  const entityOfRow = {};
  entities.forEach((e) => {
    e.rowIds.forEach((rid) => { entityOfRow[rid] = e.entityId; });
  });

  return { entities: entities, entityOfRow: entityOfRow };
}

/**
 * 找一条记录关联到的课程实体。
 *
 * @returns {{entityId: string, strength: string, reason: string}}
 *   没关联上时 entityId 为 `'unlinked'`。
 */
function resolveEntity(index, record, kind) {
  const rec = record || {};
  const entities = (index && index.entities) || [];

  // (1) 精确 id 命中 —— 唯一无歧义的证据。`relatedCourseId` 是新字段；
  //     老数据可能只在 `courseId` / `rowId` 里存过，一并认。
  const rawId = str(rec.relatedCourseId || rec.courseId);
  if (rawId) {
    const direct = entities.filter((e) => e.entityId === rawId)[0];
    if (direct) {
      return { entityId: direct.entityId, strength: 'strong', reason: '按课程编号关联' };
    }
    // 存的可能是某一个**时段行**的 _id，换算成它所属的课程
    const viaRow = index.entityOfRow && index.entityOfRow[rawId];
    if (viaRow) {
      return { entityId: viaRow, strength: 'strong', reason: '按课时段编号关联' };
    }
    // 有 id 但对不上任何课程：这说明课程被删过。**不要**退化成按名字猜，
    // 而是如实报 unlinked，让界面提示用户重新确认。
    return { entityId: UNLINKED, strength: 'none', reason: '关联的课程已不存在' };
  }

  // (2) 没有 id，只能看名字
  const name = str(rec.relatedCourse || rec.courseName);
  if (!name) return { entityId: UNLINKED, strength: 'none', reason: '未关联课程' };
  const key = normName(name);
  const byName = entities.filter((e) => normName(e.name) === key)[0];
  if (byName) {
    return {
      entityId: byName.entityId,
      strength: 'legacy',
      reason: '按课程名关联（建议补上课程编号）'
    };
  }

  // (3) 名字对不上：可能是课程改过名。只在签名**强匹配**时才标为待确认，
  //     绝不直接建立关联（"禁止模型未经校验直接改数据"同理适用于这里）。
  const sig = nameSignature(name);
  if (sig.length >= 2) {
    const maybe = entities.filter((e) =>
      e.nameSignature && (e.nameSignature.indexOf(sig) >= 0 || sig.indexOf(e.nameSignature) >= 0)
    );
    if (maybe.length === 1) {
      return {
        entityId: maybe[0].entityId,
        strength: 'suspect',
        reason: '课程「' + maybe[0].name + '」可能改过名，待你确认'
      };
    }
  }

  return { entityId: UNLINKED, strength: 'none', reason: '课程表里没有「' + name.slice(0, 20) + '」' };
}

/** 待办、DDL 的标题字段名不统一，这里统一取一个。 */
function titleOf(record) {
  const r = record || {};
  return str(r.title || r.content || r.name);
}

/**
 * 收集依赖关系。
 *
 * @param {object} index buildCourseIndex 的结果
 * @param {object} sources `{ todos: [...], deadlines: [...] }`
 * @returns {{byEntity: Object, unlinked: Array, needsBackfill: Array, total: number}}
 */
function collectDependencies(index, sources) {
  const src = sources || {};
  const specs = [
    { key: 'todos', label: '待办', list: src.todos },
    { key: 'deadlines', label: '截止事项', list: src.deadlines }
  ];

  const byEntity = {};
  const unlinked = [];
  const needsBackfill = [];
  let total = 0;

  specs.forEach((spec) => {
    const list = Array.isArray(spec.list) ? spec.list : [];
    list.forEach((rec, i) => {
      if (!rec) return;
      const res = resolveEntity(index, rec, spec.key);
      total += 1;
      const item = {
        kind: spec.key,
        kindLabel: spec.label,
        id: str(rec._id) || spec.key + '-' + i,
        // 保留原始记录：调用方要拿它算"改了课程之后这条待办要跟着改成什么"
        raw: rec,
        title: titleOf(rec),
        date: str(rec.date || rec.dueDate),
        time: str(rec.time || rec.dueTime),
        place: str(rec.place),
        status: str(rec.status),
        strength: res.strength,
        reason: res.reason,
        // 旧数据只有名字、没有编号：可以安全地补一个编号，不需要用户决策
        canBackfill: res.strength === 'legacy' && !str(rec.relatedCourseId)
      };
      if (res.entityId === UNLINKED) unlinked.push(item);
      else {
        if (!byEntity[res.entityId]) byEntity[res.entityId] = [];
        byEntity[res.entityId].push(item);
        if (item.canBackfill) needsBackfill.push(item);
      }
    });
  });

  return { byEntity: byEntity, unlinked: unlinked, needsBackfill: needsBackfill, total: total };
}

/**
 * 排序：**最可靠的关联排前面**。
 *
 * 这里是刻意的选择。影响分析界面的用途是"课程改了，哪些事务要跟着处理"，
 * 而 `strong`（有课程编号）正是用户最该先看到、也最不需要怀疑的那一批。
 * 把 `suspect` 排前面会让用户先面对最不确定的几条，反而看不到确定的。
 * 强度相同时按日期升序，最近的排前面。
 */
function sortByStrength(list) {
  return (list || []).slice().sort((a, b) => {
    const sa = STRENGTH[a.strength] == null ? 9 : STRENGTH[a.strength];
    const sb = STRENGTH[b.strength] == null ? 9 : STRENGTH[b.strength];
    if (sa !== sb) return sa - sb;
    return String(a.date || '').localeCompare(String(b.date || ''));
  });
}

/** 取一门课的依赖。返回的列表已排序、已带 `entityName`。 */
function dependenciesOf(index, coll, entityId) {
  const e = ((index && index.entities) || []).filter((x) => x.entityId === entityId)[0];
  const list = (coll && coll.byEntity && coll.byEntity[entityId]) || [];
  return sortByStrength(list).map((it) =>
    Object.assign({}, it, { entityId: entityId, entityName: e ? e.name : '' })
  );
}

/**
 * 课程变更影响分析。
 *
 * @param {object} before 变更前的课程实体（`{name, days, minSection, maxSection, location, teacher, slotCount}`）
 * @param {object} after  变更后的
 * @param {Array}  deps   该课程的依赖（`dependenciesOf` 的结果）
 * @returns {{changes: Array, affected: Array, counts: Object, level: string, summary: string}}
 */
function analyzeCourseChange(before, after, deps) {
  const b = before || {};
  const a = after || {};
  const changes = [];

  const nameChanged = str(b.name) !== str(a.name) && str(a.name) !== '';
  const daysChanged = String(b.days || '') !== String(a.days || '');
  const sectionsChanged = Number(b.minSection) !== Number(a.minSection) ||
    Number(b.maxSection) !== Number(a.maxSection);
  const placeChanged = str(b.location) !== str(a.location) && str(a.location) !== '';
  const teacherChanged = str(b.teacher) !== str(a.teacher) && str(a.teacher) !== '';

  if (nameChanged) {
    changes.push({ field: 'name', label: '课程名', from: str(b.name), to: str(a.name) });
  }
  if (daysChanged) {
    changes.push({
      field: 'days',
      label: '上课星期',
      from: str(b.days) || '未填',
      to: str(a.days) || '未填'
    });
  }
  if (sectionsChanged) {
    changes.push({
      field: 'sections',
      label: '节次',
      from: b.minSection ? b.minSection + '-' + b.maxSection + ' 节' : '未填',
      to: a.minSection ? a.minSection + '-' + a.maxSection + ' 节' : '未填'
    });
  }
  if (placeChanged) {
    changes.push({ field: 'location', label: '上课地点', from: str(b.location) || '未填', to: str(a.location) });
  }
  if (teacherChanged) {
    changes.push({ field: 'teacher', label: '任课教师', from: str(b.teacher) || '未填', to: str(a.teacher) });
  }

  // 时间相关的改动才会让"跟着课程走的待办"失效；地点/教师只影响展示。
  const timeTouched = nameChanged || daysChanged || sectionsChanged;

  const affected = sortByStrength(deps).map((it) => {
    // 每条依赖各自给出"建议动作"，而不是笼统说"有 N 条受影响"
    let advice = '仅展示信息，无需改动';
    let needsAction = false;
    if (it.strength === 'suspect') {
      advice = '先确认这条待办是不是这门课的';
      needsAction = true;
    } else if (it.canBackfill) {
      advice = '补上课程编号，以后改名不会再断链';
      needsAction = true;
    }
    if (timeTouched && it.date) {
      advice = nameChanged ? '课程改名了，待办里记的还是旧名字' : '上课时间变了，待办的时间可能要改';
      needsAction = true;
    }
    return Object.assign({}, it, { advice: advice, needsAction: needsAction });
  });

  const counts = {
    total: affected.length,
    needsAction: affected.filter((x) => x.needsAction).length,
    suspect: affected.filter((x) => x.strength === 'suspect').length,
    backfill: affected.filter((x) => x.canBackfill).length
  };

  // 等级只用于界面着色：high = 必须看一眼；medium = 建议看一下；low = 只是通知
  let level = 'low';
  if (counts.suspect > 0 || (timeTouched && counts.total > 0)) level = 'high';
  else if (counts.backfill > 0 || counts.needsAction > 0) level = 'medium';

  const parts = [];
  if (changes.length) parts.push('改动：' + changes.map((c) => c.label).join('、'));
  else parts.push('没有实质改动');
  if (counts.total) {
    parts.push('关联事务 ' + counts.total + ' 条' +
      (counts.needsAction ? '（其中 ' + counts.needsAction + ' 条建议处理）' : ''));
  } else {
    parts.push('没有关联事务');
  }

  return {
    changes: changes,
    affected: affected,
    counts: counts,
    level: level,
    timeTouched: timeTouched,
    summary: parts.join('；')
  };
}

/**
 * 算出一条依赖在课程改名后应该被改成什么。
 *
 * 只动"关联课程名"这一个字段 —— 其余字段（日期、时间、地点）是用户自己
 * 或通知里写死的，课程改名不该顺手改掉它们。
 *
 * @returns {object|null} 需要写入的补丁；不需要改时返回 null
 */
function planRelink(record, entity) {
  const rec = record || {};
  const e = entity || {};
  if (!e.entityId || !e.name) return null;
  const patch = {};
  if (str(rec.relatedCourseId) !== e.entityId) patch.relatedCourseId = e.entityId;
  if (str(rec.relatedCourse) !== e.name) patch.relatedCourse = e.name;
  return Object.keys(patch).length ? patch : null;
}

/**
 * 找出"关联课程名已经不在课程表里"的依赖。
 *
 * 这是改名之后最容易被忽略的一类脏数据：待办还挂着旧名字，
 * 界面看起来正常，但再也关联不回任何课程。
 */
function findStaleNames(index, coll) {
  const entities = (index && index.entities) || [];
  const known = {};
  entities.forEach((e) => { known[normName(e.name)] = e.name; });
  // 用签名兜一层：能猜出可能改成了哪门课的，也一并列出来给用户确认
  const out = [];
  Object.keys((coll && coll.byEntity) || {}).forEach((eid) => {
    (coll.byEntity[eid] || []).forEach((it) => { out.push(it); });
  });
  (coll && coll.unlinked ? coll.unlinked : []).forEach((it) => { out.push(it); });

  return out.filter((it) => {
    const name = str(it.raw && (it.raw.relatedCourse || it.raw.courseName));
    if (!name) return false;
    // 名字仍然对得上某门课 -> 不算脏
    return !known[normName(name)] && it.strength !== 'strong';
  }).map((it) => {
    const res = resolveEntity(index, it.raw);
    return Object.assign({}, it, {
      staleName: str(it.raw.relatedCourse || it.raw.courseName),
      guessEntityId: res.entityId === UNLINKED ? '' : res.entityId,
      guessReason: res.reason
    });
  }).sort((a, b) => (a.guessEntityId ? -1 : 1) - (b.guessEntityId ? -1 : 1));
}

/** 依赖总数按课程汇总，用于"课程档案"上显示"关联 N 条"。 */
function dependencyCounts(index, coll) {
  const out = {};
  ((index && index.entities) || []).forEach((e) => {
    const list = (coll && coll.byEntity && coll.byEntity[e.entityId]) || [];
    out[e.entityId] = {
      total: list.length,
      suspect: list.filter((x) => x.strength === 'suspect').length,
      backfill: list.filter((x) => x.canBackfill).length
    };
  });
  return out;
}

/**
 * 把一组依赖整理成"要写哪些记录、每条写什么"。
 *
 * 同一次课程改名会让多条依赖都指向同一个新名字，所以补丁内容是一样的；
 * 但每条依赖要落到**不同的记录**上，必须各自成一条。
 * 同一条记录被重复收集到（理论上不会发生）时只保留第一条，避免重复写入。
 *
 * @param {Array} deps `dependenciesOf` 的结果
 * @param {object} entity 变更后的课程实体
 * @returns {{patches: Array, skipped: number, targetCount: number}}
 *   patches 每项：`{kind, id, patch, title}`
 */
function planRelinkMany(deps, entity) {
  const patches = [];
  const seen = {};
  let skipped = 0;
  (deps || []).forEach((it) => {
    if (!it || !it.id) { skipped += 1; return; }
    const key = it.kind + ':' + it.id;
    if (seen[key]) { skipped += 1; return; }
    seen[key] = true;
    const patch = planRelink(it.raw, entity);
    if (!patch) { skipped += 1; return; }
    patches.push({ kind: it.kind, id: it.id, patch: patch, title: it.title });
  });
  return { patches: patches, skipped: skipped, targetCount: patches.length };
}

module.exports = {
  ENTITY_PREFIX,
  UNLINKED,
  STRENGTH,
  LIVE_STATUSES,
  normName,
  nameSignature,
  buildCourseIndex,
  resolveEntity,
  collectDependencies,
  dependenciesOf,
  dependencyCounts,
  analyzeCourseChange,
  planRelink,
  planRelinkMany,
  findStaleNames,
  sortByStrength,
  titleOf
};
