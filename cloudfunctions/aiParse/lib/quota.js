/**
 * 按用户限制 AI 解析调用频率。
 *
 * 为什么必须有：
 *   `aiParse` 是**开放给任意登录用户直接调用**的云函数（小程序端
 *   `wx.cloud.callFunction`）。在加上这一层之前，任何一个用户都可以写个脚本
 *   反复调用它，把你账号下的 LLM 额度刷光。输入校验只能防"单次过大"，
 *   防不住"次数很多"。
 *
 * 设计取舍：
 *
 * 1. **配额放在服务端**。客户端不做任何限制——客户端能改，服务端不能，
 *    所以真正的限制只能在服务端。
 *
 * 2. **计数逻辑故障时不阻断主流程**。如果 `ai_quota` 集合不存在、或读写报错，
 *    我们选择**放行**并记日志，而不是拒绝。理由：配额是"防滥用"的手段，
 *    不该因为计数系统本身的故障，让所有正常用户的功能不可用。
 *    代价是这段时间没有配额保护——这个取舍是明确的。
 *
 * 3. **计数必须是原子的**（这一条踩过坑）。原实现是"先读文档、算出 next、
 *    再写回"，而 `doc().update()` 是**无条件写入**。于是两个并发请求会同时
 *    读到 count=0、各自写 1，实际只记了 1 次却消耗了 2 次配额——
 *    **限流可被并发绕过**，写个并发脚本就能刷光额度。文件头注释当时还声称
 *    "用条件更新实现原子自增"，与代码不符。
 *    现在改成真正的原子条件更新：`where({date, count: _.lt(LIMIT)}).update({count: _.inc(1)})`。
 *    判断"是否放行"看的是**实际匹配并修改的文档数**（`stats.updated`），
 *    而不是"我先读到的值"——这正是原子性的来源。
 *
 * 4. **建文档走 `add()` 而不是 `update()`**。首次使用时文档还不存在，
 *    条件更新匹配 0 条永远不会建文档；而 `add()` 撞 `_id` 冲突会因为
 *    `_id = openid` 而失败。所以流程是：条件自增 → 匹配到就结束；
 *    匹配 0 条 → `add()` 建文档；`add()` 冲突说明别人刚建好了 → 回头再条件自增。
 *
 * 5. 需要 `ai_quota` 集合。缺失时见第 2 条，功能不会被破坏。
 */
const COLLECTION = 'ai_quota';

// 每天允许的解析次数。正常使用一天记几条，50 次余量充足；
// 就算用户整天在试图片识别也不容易撞到。
const DAILY_LIMIT = 50;
// 两次调用之间的最小间隔（毫秒）。防脚本连打，正常手动操作完全不受影响。
const MIN_INTERVAL_MS = 3000;

/** 北京时间的日期串（云函数时区不固定，必须显式换算）。 */
function todayInBeijing(nowMs) {
  const d = new Date(nowMs + 8 * 3600 * 1000);
  const p = (n) => (n < 10 ? '0' + n : '' + n);
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate());
}

/**
 * 取本次更新真正影响的文档数。
 *
 * ⚠️ 取不到时返回 **null（"未知"）而不是 0**。
 *   这个区别很关键：返回 0 会被上层当成"条件没匹配到 → 没有名额 → 拒绝"，
 *   而返回 null 表示"我看不懂这个响应形状"，上层必须先重读文档再决定。
 *   早先的写法一律返回 0，于是 wx-server-sdk 的响应结构一变，
 *   `affected() === 0` 会静默走到 fail-open 分支把请求全部放行——
 *   限流悄悄失效，日志里什么都看不到。
 */
function affected(res) {
  if (!res) return null;
  const s = res.stats || res;
  if (typeof s.updated === 'number') return s.updated;
  if (typeof s.modified === 'number') return s.modified;
  return null;
}

/**
 * 检查并占用一次配额。**原子**：并发调用不会重复占用同一个名额。
 *
 * @param {object} db     云数据库实例（注入以便测试）。需支持 `db.command`
 * @param {string} openid 调用者 openid
 * @param {number} nowMs  当前时间戳（注入以便测试）
 * @returns {Promise<{ok: boolean, message?: string, used?: number}>}
 *          ok=false 时 message 可直接展示给用户
 */
async function consume(db, openid, nowMs) {
  if (!db) return { ok: true, skipped: 'no-db' };
  if (!openid) return { ok: true, skipped: 'no-openid' };

  const today = todayInBeijing(nowMs);
  const col = db.collection(COLLECTION);
  const _ = db.command;

  /** 读一次当前文档。读不到（含不存在）返回 null。 */
  const readDoc = () => col.doc(openid).get()
    .then((res) => (res && res.data) || null)
    .catch(() => null);

  /** 跨天重置。用 where 限定旧日期，保证并发下只有一次生效。 */
  const resetForNewDay = async (oldDate) => {
    try {
      const res = await col.where({ _id: openid, date: oldDate }).update({
        data: { date: today, count: 1, lastCallAt: nowMs }
      });
      const n = affected(res);
      // null = 响应形状看不懂，当作"可能成功"，按放行处理（宁可少限一次）
      return n === null || n > 0;
    } catch (e) {
      console.warn('aiParse 配额跨天重置失败', openid, e && (e.errMsg || e.message));
      return false;
    }
  };

  /** 同一天的原子自增。返回 true 表示确实占到了一个名额。 */
  const tryInc = async () => {
    const res = await col.where({
      _id: openid, date: today, count: _.lt(DAILY_LIMIT)
    }).update({
      data: { count: _.inc(1), lastCallAt: nowMs }
    });
    const n = affected(res);
    if (n === null) {
      // 响应形状异常：无法确认是否占到名额。重读一次，按真实计数判断，
      // **绝不默认放行**（那正是限流被绕过的成因）。
      const fresh = await readDoc();
      if (fresh && fresh.date === today && Number(fresh.count) >= DAILY_LIMIT) return false;
      if (fresh && fresh.date === today && Number(fresh.count) > 0) return true;
      return false;
    }
    return n > 0;
  };

  const initial = await readDoc();

  // 最小间隔：这一项不做原子化。间隔是"防脚本连打"的软限制，
  // 即使并发下有两个请求同时通过，也只多花一次调用，代价可控。
  if (initial) {
    const lastMs = Number(initial.lastCallAt) || 0;
    const gap = nowMs - lastMs;
    if (gap >= 0 && gap < MIN_INTERVAL_MS) {
      const wait = Math.ceil((MIN_INTERVAL_MS - gap) / 1000);
      return {
        ok: false,
        message: '操作太快了，请等 ' + wait + ' 秒后再试',
        retryAfterSec: wait
      };
    }
  }

  // ① 原子自增。条件里带 count < LIMIT，所以"到上限"和"跨天"都匹配 0 条。
  //    失败时**有界重试**：并发下可能恰好被别人抢走名额，
  //    但绝不因为"没匹配到"就放行——那是无限放行。
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (await tryInc()) {
        const used = (initial && initial.date === today ? Number(initial.count) || 0 : 0) + 1;
        return { ok: true, used: used };
      }
      lastErr = null;
      break; // 条件明确没匹配到，重试也不会变，去下面判断原因
    } catch (e) {
      lastErr = e;
    }
  }
  if (lastErr) {
    console.warn('aiParse 配额自增失败，本次放行', openid, lastErr && (lastErr.errMsg || lastErr.message));
    return { ok: true, skipped: 'update-failed' };
  }

  // ② 没占到名额。**必须重读**再判断原因，不能用并发前那份陈旧快照——
  //    踩过的坑：5 个并发请求都读到 count=49，只有 1 个真正占到名额，
  //    另外 4 个若拿旧快照判断就会认为"还没到上限"而全部放行。
  const fresh = await readDoc();

  if (fresh) {
    const freshCount = Number(fresh.count) || 0;
    if (fresh.date === today && freshCount >= DAILY_LIMIT) {
      return {
        ok: false,
        message: '今天的 AI 识别次数已用完（每天 ' + DAILY_LIMIT + ' 次），明天再来',
        used: freshCount
      };
    }
    if (fresh.date !== today) {
      // 跨天：重置计数
      if (await resetForNewDay(fresh.date)) return { ok: true, used: 1 };
      return { ok: false, message: '配额状态正在更新，请稍后重试' };
    }
    // 同日、未到上限、却没占到名额 —— 状态自相矛盾，多半是并发中间态。
    // 这里**拒绝**而不是放行：多拒绝一次只让用户重试一下，
    // 而放行一次就是一次真实的 LLM 花费，且可被并发脚本无限放大。
    return { ok: false, message: '操作太频繁，请稍等 1 秒再试', retryAfterSec: 1 };
  }

  // ③ 文档不存在（首次使用）：`_id = openid` 保证并发下只会成功建一条
  try {
    await col.add({
      data: { _id: openid, date: today, count: 1, lastCallAt: nowMs }
    });
    return { ok: true, used: 1 };
  } catch (e) {
    // 撞 `_id` 说明并发的另一个请求刚建好文档 —— 回头做一次条件自增
    try {
      if (await tryInc()) return { ok: true, used: 1 };
      return { ok: false, message: '操作太频繁，请稍等 1 秒再试', retryAfterSec: 1 };
    } catch (e2) {
      console.warn('aiParse 配额初始化失败，本次放行', openid,
        e2 && (e2.errMsg || e2.message));
      return { ok: true, skipped: 'init-failed' };
    }
  }
}

module.exports = { consume, DAILY_LIMIT, MIN_INTERVAL_MS, todayInBeijing, COLLECTION };
