const config = require('../config');
const txMatch = require('../utils/txMatch.js');
const noticeUtil = require('../utils/notice.js');
const feedbackUtil = require('../utils/feedback.js');
const trackUtil = require('../utils/track.js');

const KEYS = {
  courses: 'ai_courses',
  todos: 'ai_todos',
  deadlines: 'ai_deadlines',
  notices: 'ai_notices',
  feedback: 'ai_feedback',
  // 埋点（阶段六）：本地环形缓冲 + 上云后清空。用独立的 key，
  // 因为它的生命周期和别的集合不同——别的都是"用户数据"，它是"遥测数据"，
  // 可以整体丢弃而不影响用户。
  track: 'ai_track',
  user: 'ai_user',
  semester: 'ai_semester'
};

let mode = 'local';
let db = null;
let user = null;

function init() {
  if (!config.CLOUD_ENV) return; // 未配置云环境 -> 本地演示模式
  if (!wx.cloud) {
    console.warn('当前基础库不支持 wx.cloud，已回退到本地存储模式');
    return;
  }
  try {
    wx.cloud.init({ env: config.CLOUD_ENV, traceUser: true });
    db = wx.cloud.database();
    mode = 'cloud';
  } catch (err) {
    // 云环境填错/不可用时不让整个页面空白，回退本地存储。
    console.error('云开发初始化失败，已回退到本地存储模式', err);
    db = null;
    mode = 'local';
  }
}

function getMode() {
  return mode;
}

function getUser() {
  return user;
}

function getSemester() {
  const saved = wx.getStorageSync(KEYS.semester);
  if (saved && saved.startDate) return saved;
  return {
    startDate: config.SEMESTER.startDate,
    totalWeeks: config.SEMESTER.totalWeeks
  };
}

function saveSemester(patch) {
  const next = Object.assign({}, getSemester(), patch);
  wx.setStorageSync(KEYS.semester, next);
  if (mode === 'cloud' && user && user._id) {
    db.collection('users').doc(user._id).update({
      data: { semesterStart: next.startDate, totalWeeks: next.totalWeeks }
    }).catch((err) => {
      console.error('同步学期设置到云端失败', err);
    });
  }
  return next;
}

function login() {
  if (mode === 'cloud') {
    return wx.cloud.callFunction({ name: 'login' })
      .then((res) => {
        user = (res.result && res.result.user) || null;
        return user;
      })
      .catch((err) => {
        console.error('login fail', err);
        user = null;
        return null;
      });
  }
  user = wx.getStorageSync(KEYS.user) || {
    _id: 'local-user',
    _openid: 'local',
    nickname: '',
    avatarUrl: '',
    dailySummaryEnabled: false,
    dailyRemindTime: '08:00'
  };
  wx.setStorageSync(KEYS.user, user);
  return Promise.resolve(user);
}

function saveUser(patch) {
  const next = Object.assign({}, user || {}, patch);
  if (mode === 'cloud') {
    user = next;
    if (next._id) {
      // 失败必须抛出：否则界面显示"已保存"、云端其实没写，用户无从察觉。
      return db.collection('users').doc(next._id).update({ data: patch })
        .then(() => next)
        .catch((err) => {
          console.error('保存用户设置失败', err);
          throw err;
        });
    }
    return Promise.resolve(next);
  }
  user = next;
  wx.setStorageSync(KEYS.user, user);
  return Promise.resolve(user);
}

// ---------- 通用 CRUD（云 / 本地双实现） ----------

// 云数据库小程序端单次 get() 默认只返回 20 条，必须分页循环取全量，
// 否则课程/待办/DDL 超过 20 条后会静默丢数据。云端单次上限 100，这里取 100。
const PAGE_SIZE = 100;
const MAX_RECORDS = 2000; // 防御性上限，避免异常情况下无限循环

/**
 * 最近一次读取失败的信息，没有失败时为 null。
 *
 * 为什么需要它：`listCloud` 读失败时返回空数组，于是**"读取失败"和"没有数据"
 * 在调用方看来完全一样**。页面上表现为"今天没有课，可以自由安排时间"——
 * 把系统故障显示成"你今天很闲"。对一个提醒类工具，用户会据此认为提醒已生效
 * 而错过 DDL。
 *
 * 为什么不直接改成抛错：`readAll` / `getTodos` 等接口被大量调用方按
 * "总是返回数组"使用，改签名会波及所有页面和测试。所以这里加一个**旁路通道**：
 * 读失败时记录，页面在 `refresh()` 里读一次即可把"失败"和"空"区分开。
 * 没有失败时它始终是 null，对现有调用方零影响。
 */
let lastReadError = null;

/** 取走并清空读取失败标记（页面每次 refresh 开头调用一次）。 */
function takeReadError() {
  const e = lastReadError;
  lastReadError = null;
  return e;
}

function clearReadError() {
  lastReadError = null;
}

function listCloud(name) {
  const all = [];
  const step = (offset) => {
    if (offset >= MAX_RECORDS) return Promise.resolve(all);
    return db.collection(name).skip(offset).limit(PAGE_SIZE).get()
      .then((res) => {
        const batch = res.data || [];
        all.push.apply(all, batch);
        // 不足一页说明已经取完
        return batch.length < PAGE_SIZE ? all : step(offset + batch.length);
      });
  };
  return step(0).catch((err) => {
    console.error('读取失败', name, err);
    // 记下失败，让页面能把"读失败"和"没数据"区分开（见 takeReadError）。
    // 仍然返回空数组：不改接口行为，避免波及所有调用方。
    lastReadError = { collection: name, error: err };
    return [];
  });
}

function addCloud(name, data) {
  return db.collection(name).add({ data })
    .then((res) => Object.assign({ _id: res._id }, data))
    .catch((err) => {
      console.error('新增失败', name, err);
      throw err; // 交给调用方 .catch，避免静默失败
    });
}

// 云端返回的 createdAt 是 Date，经 JSON 序列化后变成 ISO 字符串，
// String(Date) 得到的是 "Mon Jan 01 ..." 这种不可排序的文本，
// 所以统一转成时间戳再比较。
function timeValue(v) {
  if (!v) return 0;
  if (v instanceof Date) return v.getTime();
  const t = new Date(v).getTime();
  return Number.isNaN(t) ? 0 : t;
}

function updateCloud(name, id, patch) {
  return db.collection(name).doc(id).update({ data: patch })
    .catch((err) => {
      console.error('更新失败', name, err);
      throw err;
    });
}

function removeCloud(name, id) {
  return db.collection(name).doc(id).remove()
    .catch((err) => {
      console.error('删除失败', name, err);
      throw err;
    });
}

function localList(key) {
  return wx.getStorageSync(key) || [];
}

function localSave(key, list) {
  wx.setStorageSync(key, list);
}

function genId(prefix) {
  return prefix + Date.now() + '_' + Math.floor(Math.random() * 10000);
}

function readAll(name, key) {
  return mode === 'cloud' ? listCloud(name) : Promise.resolve(localList(key));
}

/**
 * 按 id 读一条。找不到返回 null（不是抛错）——调用方要能区分
 * "记录不存在"和"读取失败"，前者是可预期的正常情况。
 *
 * 云模式下复用 listCloud 再筛，而不是用 doc().get()：doc() 在记录不存在时
 * 会抛错，还得再套一层 try/catch 去猜是不是"真的没有"。
 */
function readOne(name, key, id) {
  if (!id) return Promise.resolve(null);
  return readAll(name, key).then((list) => {
    const found = (list || []).filter((x) => x && x._id === id);
    return found.length ? found[0] : null;
  });
}

function addOne(name, key, prefix, data) {
  if (mode === 'cloud') return addCloud(name, data);
  const item = Object.assign({ _id: genId(prefix) }, data);
  const list = localList(key);
  list.push(item);
  localSave(key, list);
  return Promise.resolve(item);
}

function updateOne(name, key, id, patch) {
  if (mode === 'cloud') return updateCloud(name, id, patch);
  const list = localList(key);
  const idx = list.findIndex((x) => x._id === id);
  if (idx >= 0) {
    list[idx] = Object.assign({}, list[idx], patch);
    localSave(key, list);
  }
  return Promise.resolve();
}

function removeOne(name, key, id) {
  if (mode === 'cloud') return removeCloud(name, id);
  localSave(key, localList(key).filter((x) => x._id !== id));
  return Promise.resolve();
}

// ---------- 课程 ----------

function getCourses() {
  return readAll('courses', KEYS.courses);
}

function addCourse(course) {
  return addOne('courses', KEYS.courses, 'c', Object.assign({ createdAt: new Date() }, course));
}

function updateCourse(id, patch) {
  return updateOne('courses', KEYS.courses, id, patch);
}

function deleteCourse(id) {
  return removeOne('courses', KEYS.courses, id);
}

// ---------- 待办 ----------

function sortTodos(list) {
  return list.slice().sort((a, b) => {
    if (!!a.completed !== !!b.completed) return a.completed ? 1 : -1;
    const at = a.time || '99:99'; // 未设时间的（全天）排在最后
    const bt = b.time || '99:99';
    if (at !== bt) return at < bt ? -1 : 1;
    return timeValue(a.createdAt) - timeValue(b.createdAt);
  });
}

function getTodos() {
  return readAll('todos', KEYS.todos).then(sortTodos);
}

function getTodosByDate(dateStr) {
  return getTodos().then((list) => list.filter((t) => t.date === dateStr));
}

/**
 * 只更新指定字段，其余保持原样。
 *
 * 存在的理由：`applyPlans` 是"AI 事务导入"专用入口，它会带上 source/evidence
 * 等一整套字段。而阶段三的"课程改名后同步关联课程"只该动 `relatedCourse` /
 * `relatedCourseId` 两个字段 —— 用 applyPlans 会把用户自己写的时间、地点
 * 一起覆盖掉。所以单独开一个最小的按字段更新入口。
 */
function updateTodo(id, patch) {
  return updateOne('todos', KEYS.todos, id, patch);
}

function addTodo(todo) {
  const data = Object.assign({
    completed: false,
    source: 'text',
    time: '',
    // 地点：任务在哪里做/在哪里集合。订阅消息模板里有"计划地点"字段要用到它，
    // 没有时消息里该字段为空而不是报错。
    place: '',
    createdAt: new Date()
  }, todo);
  return addOne('todos', KEYS.todos, 't', data);
}

function toggleTodo(id, completed) {
  return updateOne('todos', KEYS.todos, id, {
    completed: !!completed,
    completedAt: completed ? new Date() : null
  });
}

function deleteTodo(id) {
  return removeOne('todos', KEYS.todos, id);
}

// ---------- AI 事务导入：确认后才落库 ----------
//
// 为什么单独开一组函数而不是复用 addTodo/updateTodo：
//   这批操作的输入来自模型的建议，**必须在结构上保证"未经用户确认不能写库"**。
//   把确认检查放在这一层（而不是页面里），以后新增任何入口都不会绕过它。
//   txMatch.buildPayload 本身也会拒绝未确认的操作，这里是第二道闸。

/**
 * 校验并执行一批（或一条）已确认的建议操作。
 *
 * @param {Array} plans 来自 txMatch.planUpdates 的建议列表
 *        （顶层 plan 也接受，会包装成单元素数组）
 * @param {object} [opts] 透传给 txMatch.buildPayload，例如 {fallbackDate}
 * @returns {Promise<{applied: Array, skipped: Array, history: Array}>}
 */
function applyPlans(plans, opts) {
  const list = Array.isArray(plans) ? plans : [plans];
  const applied = [];
  const skipped = [];
  const history = [];

  // 只有被用户勾选确认的才处理。没确认的一条都不碰——这是硬约束。
  const confirmed = list.filter((p) => p && p.confirmed === true);
  list.forEach((p) => {
    if (!p || p.confirmed !== true) {
      skipped.push({ plan: p, reason: '未经用户确认' });
    }
  });

  let chain = Promise.resolve();
  confirmed.forEach((plan) => {
    chain = chain.then(() => {
      let payload;
      try {
        payload = txMatch.buildPayload(plan, opts);
      } catch (e) {
        skipped.push({ plan, reason: e.message });
        return null;
      }

      if (payload.op === 'none') {
        skipped.push({ plan, reason: '无需写入（' + plan.actionLabel + '）' });
        return null;
      }

      if (payload.op === 'create') {
        const entry = Object.assign({}, payload.data, { source: 'ai' });
        return addTodo(entry).then((created) => {
          const id = created && created._id;
          applied.push({ plan, op: 'create', id });
          // 历史记录里带上 id：撤销时才知道要动哪条（见 undoRecord）
          const record = Object.assign(
            txMatch.makeHistoryEntry(Object.assign({}, payload.data, { _id: id }), plan),
            { id });
          history.push(record);
          // 建完再补一笔历史。新建时 history 为空，所以是"设置"而不是"追加"。
          return updateOne('todos', KEYS.todos, id,
            { history: txMatch.trimHistory([record]) }).catch((e) => {
            // 历史写不进去不该让整个操作算失败：任务本身已经建好了。
            // 但要留下痕迹，否则"历史记录功能坏了"会被当成"没发生过变更"。
            console.warn('写入任务历史失败（任务已创建）', id, e && (e.errMsg || e.message));
          });
        });
      }

      if (payload.op === 'cancel') {
        // 取消不是删除：保留记录并打标记，这样撤销就是去掉标记。
        // 直接删除会让"取消"不可撤销，用户误点之后无从恢复。
        const record = Object.assign(
          txMatch.makeHistoryEntry(plan.target, plan), { id: payload.id });
        return updateOne('todos', KEYS.todos, payload.id, {
          cancelled: true,
          cancelledAt: new Date()
        }).then(() => {
          applied.push({ plan, op: 'cancel', id: payload.id });
          history.push(record);
          return appendHistory(payload.id, record);
        });
      }

      // update / supplement
      const updRecord = Object.assign(
        txMatch.makeHistoryEntry(plan.target, plan), { id: payload.id });
      return updateOne('todos', KEYS.todos, payload.id, payload.data).then(() => {
        applied.push({ plan, op: 'update', id: payload.id });
        history.push(updRecord);
        return appendHistory(payload.id, updRecord);
      });
    }).catch((err) => {
      // 单条失败不阻断后面的，但要如实上报，不能静默吞掉
      skipped.push({ plan, reason: (err && (err.errMsg || err.message)) || '写入失败' });
    });
  });

  return chain.then(() => ({ applied, skipped, history }));
}

/**
 * 把一条历史记录追加到任务的 history 数组上。
 *
 * 为什么要单独一趟写：云数据库的 update 无法"读取现有数组再追加"，
 * 客户端也没有事务。所以先读当前 history、拼好、再整体写回。
 * 并发下可能丢一条历史（不影响任务数据本身），这个取舍可以接受——
 * 反过来如果为了不丢历史就上事务，代价远大于收益。
 *
 * 历史写入失败**不影响**已经完成的任务变更，只记日志。
 */
function appendHistory(id, record) {
  return readOne('todos', KEYS.todos, id).then((doc) => {
    const all = txMatch.trimHistory([].concat((doc && doc.history) || [], [record]));
    return updateOne('todos', KEYS.todos, id, { history: all });
  }).catch((e) => {
    console.warn('写入任务历史失败', id, e && (e.errMsg || e.message));
  });
}

/**
 * 撤销一条已执行的操作。语义见 txMatch.buildUndoPayload 的注释。
 *
 * ⚠️ 必须先**读当前文档**再判断能不能撤销，不能盲写。
 * 原实现直接拿历史快照覆盖，会把"这次操作之后发生的修改"一起丢掉；
 * 判定逻辑见 txMatch.canUndo（依据版本号）。
 */
function undoRecord(record) {
  let payload;
  try {
    payload = txMatch.buildUndoPayload(record);
  } catch (e) {
    return Promise.reject(e);
  }
  return readOne('todos', KEYS.todos, payload.id).then((current) => {
    const gate = txMatch.canUndo(record, current);
    if (!gate.ok) {
      const err = new Error(gate.reason || '当前状态下不能撤销');
      err.kind = 'stale-undo';
      err.currentVersion = gate.currentVersion;
      throw err;
    }
    if (payload.op === 'remove') return deleteTodo(payload.id);
    return updateOne('todos', KEYS.todos, payload.id, payload.data);
  });
}

// ---------- DDL ----------

function sortDeadlines(list) {
  return list.slice().sort((a, b) => {
    if (!!a.completed !== !!b.completed) return a.completed ? 1 : -1;
    const at = a.dueDate + ' ' + (a.dueTime || '23:59');
    const bt = b.dueDate + ' ' + (b.dueTime || '23:59');
    if (at !== bt) return at < bt ? -1 : 1;
    return 0;
  });
}

function getDeadlines() {
  return readAll('deadlines', KEYS.deadlines).then(sortDeadlines);
}

function getDeadlinesByDate(dateStr) {
  return getDeadlines().then((list) => list.filter((d) => d.dueDate === dateStr));
}

function addDeadline(deadline) {
  const data = Object.assign({
    completed: false,
    remindNodes: [],
    notifiedNodes: [],
    note: '',
    // 地点：与 todos.place 同义，供订阅消息的"计划地点"字段使用
    place: '',
    createdAt: new Date()
  }, deadline);
  return addOne('deadlines', KEYS.deadlines, 'd', data);
}

function updateDeadline(id, patch) {
  return updateOne('deadlines', KEYS.deadlines, id, patch);
}

function deleteDeadline(id) {
  return removeOne('deadlines', KEYS.deadlines, id);
}

// ---------- 通知（「通知待核对中心」的数据层）----------
//
// 语义见 utils/notice.js 的文件头。这里只负责存取与**状态迁移校验**，
// 不含任何业务判断。
//
// 与"未经校验不得改库"约束的关系：记录/推进一条**通知**的状态，
// 不等于修改任何任务数据。任务数据的写入仍然只能走 txMatch.buildPayload
// 那道 `confirmed === true` 硬闸。

/**
 * 新增一条通知。
 *
 * 幂等：云端用 `noticeUtil.buildNoticeId` 生成的稳定 id（同一分钟内、
 * 同一内容/同一张图得到同一个 id），因此连点或重试不会产生重复记录。
 * 本地演示模式没有唯一键约束，所以先查一遍已存在的 id。
 */
function addNotice(input) {
  const nowMs = Date.now();
  const doc = noticeUtil.buildNotice(Object.assign({ nowMs: nowMs }, input));
  const id = noticeUtil.buildNoticeId(Object.assign({ nowMs: nowMs }, input));

  if (mode === 'cloud') {
    // 已存在就直接返回，不重复插入（用户连点 / 网络重试 / 页面重进）
    return readOne('notices', KEYS.notices, id).then((existing) => {
      if (existing) return existing;
      return addCloud('notices', Object.assign({ _id: id }, doc)).catch((err) => {
        // 并发下两个请求可能同时通过上面的存在性检查，撞 _id 是正常的，
        // 此时读回已存在的那条即可，不该向上抛错让用户看到失败。
        const msg = (err && (err.errMsg || err.message)) || '';
        if (/duplicate|exist/i.test(msg)) {
          return readOne('notices', KEYS.notices, id);
        }
        throw err;
      });
    });
  }

  const list = localList(KEYS.notices);
  const found = list.filter((x) => x && x._id === id);
  if (found.length) return Promise.resolve(found[0]);
  const item = Object.assign({ _id: id }, doc);
  list.push(item);
  localSave(KEYS.notices, list);
  return Promise.resolve(item);
}

function getNotices() {
  return readAll('notices', KEYS.notices).then((list) =>
    (list || []).slice().sort((a, b) => timeValue(b.createdAt) - timeValue(a.createdAt)));
}

function getNotice(id) {
  return readOne('notices', KEYS.notices, id);
}

/**
 * 推进通知状态。**非法迁移会被拒绝**（返回 rejected 而不是抛错，
 * 因为调用方通常在异步流程里，抛错容易变成未捕获异常）。
 *
 * 为什么要在这里再校验一次：`utils/notice.js` 的迁移表是"设计意图"，
 * 而这里是"最后一道闸"。一旦某处代码写错目标状态，宁可不改也不要写进
 * 一个自相矛盾的状态（例如 empty -> applied）。
 *
 * @returns {Promise<{ok:boolean, reason?:string, notice?:object}>}
 */
function setNoticeStatus(id, status, extra) {
  if (!noticeUtil.isValidStatus(status)) {
    return Promise.resolve({ ok: false, reason: '未知的通知状态：' + status });
  }
  return getNotice(id).then((cur) => {
    if (!cur) return { ok: false, reason: '通知不存在' };
    if (!noticeUtil.canTransition(cur.status, status)) {
      return {
        ok: false,
        reason: '不允许的状态变更：' + cur.status + ' -> ' + status
      };
    }
    const patch = Object.assign({ status: status, updatedAt: new Date() }, extra || {});
    // statusReason 为空时不要把它覆盖成一个空串（会丢掉上一次的失败原因）
    if (extra && extra.statusReason === '') delete patch.statusReason;
    return updateOne('notices', KEYS.notices, id, patch)
      .then(() => ({ ok: true, notice: Object.assign({}, cur, patch) }));
  });
}

/** 待核对的通知数量（首页角标用它）。 */
function countPendingNotices() {
  return getNotices().then((list) => list.filter((n) => noticeUtil.isPending(n.status)).length);
}

// ---------- 用户反馈（阶段四：「AI 哪里错了」的真实数据来源）----------
//
// 设计取舍：**写入永不失败**。用户愿意花时间反馈已经很难得，
// 因为"集合不存在""网络抖了一下"就把反馈丢掉，会让他以后不再反馈。
// 所以失败时回落到本地存一份，返回 `{ok:false, savedLocally:true}`，
// 页面据此提示"已暂时保存在本机"，而不是报错。
//
// 语义见 `utils/feedback.js` 的文件头。

/** 新增一条反馈。幂等（id 由内容 + 时间派生）。 */
function addFeedback(input) {
  const doc = feedbackUtil.buildFeedback(input);
  if (mode === 'cloud') {
    return readOne('feedback', KEYS.feedback, doc.id).then((existing) => {
      if (existing) return { ok: true, feedback: existing, savedLocally: false };
      return addCloud('feedback', Object.assign({ _id: doc.id }, doc))
        .then((created) => ({
          ok: true,
          feedback: Object.assign({}, doc, { _id: (created && created._id) || doc.id }),
          savedLocally: false
        }))
        .catch((err) => {
          console.warn('反馈写入云端失败，改存本机', err && (err.errMsg || err.message));
          localAppend(KEYS.feedback, Object.assign({ _id: doc.id }, doc));
          return { ok: false, feedback: doc, savedLocally: true,
            reason: (err && (err.errMsg || err.message)) || '写入失败' };
        });
    });
  }
  const list = localList(KEYS.feedback);
  const found = list.filter((x) => x && x._id === doc.id);
  if (found.length) return Promise.resolve({ ok: true, feedback: found[0], savedLocally: false });
  localAppend(KEYS.feedback, Object.assign({ _id: doc.id }, doc));
  return Promise.resolve({ ok: true, feedback: doc, savedLocally: false });
}

function getFeedback() {
  return readAll('feedback', KEYS.feedback).then((list) =>
    (list || []).slice().sort((a, b) => timeValue(b.createdAt) - timeValue(a.createdAt)));
}

/** 反馈汇总（"AI 最常错在哪"）。读失败时返回空汇总，不让页面炸掉。 */
function getFeedbackSummary() {
  return getFeedback()
    .then((list) => feedbackUtil.summarize(list))
    .catch(() => feedbackUtil.summarize([]));
}

/** 推进反馈的处理状态。状态不在 STATUSES 里时拒绝。 */
function setFeedbackStatus(id, status) {
  if (!feedbackUtil.STATUSES[status]) {
    return Promise.resolve({ ok: false, reason: '未知的反馈状态：' + status });
  }
  return readOne('feedback', KEYS.feedback, id).then((cur) => {
    if (!cur) return { ok: false, reason: '反馈不存在' };
    return updateOne('feedback', KEYS.feedback, id, { status: status, updatedAt: new Date() })
      .then(() => ({ ok: true, feedback: Object.assign({}, cur, { status: status }) }));
  });
}

/** 本地追加的公共写法：读-拼-写，和通知那边保持一致的取舍。 */
function localAppend(key, item) {
  const list = localList(key);
  list.push(item);
  localSave(key, list);
  return item;
}

// ---------- 埋点（阶段六）----------
//
// 三件事在这里被决定，其余都在 utils/track.js（纯函数）里：
//   1. 埋点事件先落**本地环形缓冲**，再批量上云。
//      为什么不当场写云：一次"识别→核对→提交"会产生 6~8 个事件，
//      逐个写就是 8 次网络往返。批量写 1 次。
//   2. 埋点**永远不抛错、永远不影响业务**。`track()` 返回 `{ok}`，
//      调用方不需要 catch —— 一旦埋点需要 catch，就没人会去加埋点了。
//   3. flush 失败**不丢数据**：事件留在缓冲里，下次再试。

let trackBuffer = null;

function getTrackBuffer() {
  if (!trackBuffer) trackBuffer = trackUtil.createBuffer(trackUtil.BUFFER_LIMIT);
  return trackBuffer;
}

/**
 * 记一条埋点。
 *
 * @param {string} name   utils/track.js 里登记的事件名
 * @param {object} fields 事件字段
 * @returns {{ok: boolean, reason: string}} **不抛错**
 */
function track(name, fields) {
  try {
    const r = trackUtil.buildEvent(name, fields, Date.now());
    if (!r.ok) {
      // 非法事件只在开发期可见。生产环境静默丢弃：埋点的问题不该弹到用户面前
      console.warn('[track] 丢弃非法事件', name, r.reason);
      return { ok: false, reason: r.reason };
    }
    const buf = getTrackBuffer();
    const kind = mode === 'cloud' ? 'cloud' : 'local';
    buf.push(r.record);
    // 本地模式下没有"上云"这一步，直接落本地存储留存（便于在真机上导出排查）
    if (kind === 'local') saveTrackBuffer();
    return { ok: true, reason: '' };
  } catch (err) {
    // 兜底：连 track 自己出问题也不许影响业务
    console.warn('[track] 异常', err && err.message);
    return { ok: false, reason: (err && err.message) || '未知错误' };
  }
}

/** 把缓冲写进本地存储（只在本地模式用；云模式下靠 flush 上云）。 */
function saveTrackBuffer() {
  try {
    localSave(KEYS.track, getTrackBuffer().peek());
  } catch (e) {
    // 本地存储满 / 被禁用：丢掉最旧的，不抛
    console.warn('[track] 本地留存失败，已忽略', e && e.message);
  }
}

function getTrackBufferSize() {
  return getTrackBuffer().size();
}

/**
 * 把缓冲里的事件批量写到云数据库的 `track` 集合。
 *
 * 设计取舍：
 *   - **失败不清空缓冲**。网络抖动导致的数据丢失，恰好发生在"用户网络不好"
 *     这个最需要观测的场景，所以宁可下次重试。
 *   - **缓冲满时由 createBuffer 丢最旧的**，不会无限增长。
 *   - 云模式下每次 flush 最多带走整个缓冲；事件体本身已经过校验，尺寸可控。
 *
 * @returns {Promise<{ok, sent, remaining, reason}>}
 */
function flushTrack() {
  const buf = getTrackBuffer();
  if (mode !== 'cloud' || !db) {
    // 本地模式：事件留在本地存储里，供真机导出，不计入"未发送"
    saveTrackBuffer();
    return Promise.resolve({ ok: true, sent: 0, remaining: buf.size(), reason: '本地模式，未上云' });
  }
  const pending = buf.takeAll();
  if (!pending.length) {
    return Promise.resolve({ ok: true, sent: 0, remaining: 0, reason: '' });
  }

  // 逐条 add 而不是 add({data: [...]})：云数据库客户端 add 只接受单文档。
  // 用 Promise.all 并发，8 条事件也就是一次往返的等待时间。
  //
  // 先 takeAll 再写：如果写失败，要把这一批**放回**缓冲最前面，
  // 否则"网络不好"这个最该被观测的场景反而会丢数据。
  const jobs = pending.map((rec) => db.collection('track').add({ data: rec }));
  return Promise.all(jobs)
    .then(() => ({ ok: true, sent: pending.length, remaining: buf.size(), reason: '' }))
    .catch((err) => {
      pending.forEach((rec) => buf.push(rec));
      const reason = (err && (err.errMsg || err.message)) || '写入失败';
      console.warn('[track] 上云失败，已放回缓冲', reason);
      return { ok: false, sent: 0, remaining: buf.size(), reason: reason };
    });
}

/** 读回埋点（云优先，失败回落本地）。用于评测与运营看板。 */
function getTrack() {
  return readAll('track', KEYS.track).then((list) =>
    (list || []).slice().sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0)));
}

/** 埋点汇总（"AI 到底有多准 / 用户信不信 / 出错时能不能复盘"）。读失败返回空汇总。 */
function getTrackSummary() {
  return getTrack()
    .then((list) => trackUtil.summarize(list))
    .catch(() => trackUtil.summarize([]));
}

/** 按天聚合（跨天趋势）。 */
function getTrackByDay(tzOffsetHours) {
  return getTrack()
    .then((list) => trackUtil.byDay(list, tzOffsetHours))
    .catch(() => []);
}

/** 清空本地缓冲（评测/调试用；不删云端记录）。 */
function clearTrack() {
  getTrackBuffer().clear();
  try { localSave(KEYS.track, []); } catch (e) { /* 忽略 */ }
}

module.exports = {
  init,
  getMode,
  getUser,
  login,
  saveUser,
  getSemester,
  saveSemester,
  getCourses,
  addCourse,
  updateCourse,
  deleteCourse,
  getTodos,
  getTodosByDate,
  // 读取失败可观测通道：让页面把"读失败"和"没数据"区分开（见 takeReadError）
  takeReadError,
  clearReadError,
  addTodo,
  toggleTodo,
  deleteTodo,
  // 按字段更新（阶段三：课程改名后同步关联课程，不动其它字段）
  updateTodo,
  // AI 事务导入：确认后才落库
  applyPlans,
  undoRecord,
  getDeadlines,
  getDeadlinesByDate,
  addDeadline,
  updateDeadline,
  deleteDeadline,
  // 「通知待核对中心」：一次上传的原始输入及其处理状态（见 utils/notice.js）
  addNotice,
  getNotices,
  getNotice,
  setNoticeStatus,
  countPendingNotices,
  // 用户反馈（阶段四）：AI 出错的真实记录，也是评测用例的来源（见 utils/feedback.js）
  addFeedback,
  getFeedback,
  getFeedbackSummary,
  setFeedbackStatus,
  // 埋点（阶段六）：事件先落本地环形缓冲，再批量上云（见 utils/track.js）
  track,
  flushTrack,
  getTrack,
  getTrackSummary,
  getTrackByDay,
  getTrackBufferSize,
  clearTrack
};
