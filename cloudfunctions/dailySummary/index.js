const cloud = require('wx-server-sdk');
const config = require('./config');
const notify = require('./lib/notify');
const codeVersion = require('./lib/codeVersion');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

function pad2(n) {
  return n < 10 ? '0' + n : '' + n;
}

// 云函数运行环境时区不固定，统一按北京时间（UTC+8）计算
function beijingNow() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return {
    date: d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate()),
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes()
  };
}

function weekday(dateStr) {
  const parts = dateStr.split('-').map(Number);
  const w = new Date(parts[0], parts[1] - 1, parts[2]).getDay();
  return w === 0 ? 7 : w;
}

function weekNumber(dateStr, start) {
  const s = new Date(start);
  const e = new Date(dateStr);
  return Math.max(1, Math.floor((e - s) / 86400000 / 7) + 1);
}

exports.main = async (event) => {
  // 版本握手（发布收尾）：传 {"ping": true} 返回当前部署代码的版本。
  // 见 lib/codeVersion.js 顶部的说明：没有这个入口就无法确认线上是哪一版。
  if (event && event.ping) {
    return Object.assign({ ok: true, fn: 'dailySummary', ping: true }, codeVersion.info());
  }

  if (!config.templateId) {
    return { sent: 0, skipped: '模板未配置，请填写 dailySummary/config.js 的 templateId' };
  }

  const now = beijingNow();
  const today = now.date;
  const usersRes = await db.collection('users')
    .where({ dailySummaryEnabled: true })
    .limit(100)
    .get();

  let sent = 0;
  let failed = 0;
  const failures = [];
  for (const u of usersRes.data) {
    if (u.lastSummaryDate === today) continue;

    // 按用户设定的时间匹配。
    // 原实现用 [userMin, userMin+10) 固定 10 分钟窗口，与每 10 分钟的扫描周期硬绑定：
    // 用户把时间设在 23:51~23:59 时窗口跨零点，23:50 与次日 00:00 都不命中，
    // 结果是**永远收不到**。这里改为"已经到达设定时间就发送"，
    // 由下面的抢占标记保证一天只发一次，因此不会重复发送。
    const remindTime = u.dailyRemindTime || config.defaultDailyRemindTime || '08:00';
    const parts = String(remindTime).split(':').map(Number);
    const userMin = (parts[0] || 0) * 60 + (parts[1] || 0);
    if (now.minutes < userMin) continue;

    // 先抢占"今天已发"标记，再发送——和 deadlineReminder 同一套做法。
    //
    // 为什么必须抢占而不是"发完再标记"：
    //   定时触发器是每 10 分钟一次，但云函数可能因为超时或平台调度而**重叠执行**。
    //   原先的写法是"先检查 lastSummaryDate → 发送 → 再写入 lastSummaryDate"，
    //   两个实例会同时通过检查、各发一条，用户收到重复的每日摘要。
    //   条件更新（lastSummaryDate 不等于今天）保证只有一个实例抢得到。
    let claimed = false;
    try {
      const up = await db.collection('users')
        .where({ _id: u._id, lastSummaryDate: _.neq(today) })
        .update({ data: { lastSummaryDate: today } });
      claimed = !!(up.stats && up.stats.updated > 0);
    } catch (e) {
      console.error('dailySummary 抢占发送权失败', u._id, e && (e.errMsg || e.message));
      continue;
    }
    if (!claimed) continue; // 已被其它实例处理

    const wd = weekday(today);
    const week = weekNumber(today, u.semesterStart || config.semesterStart);

    const [todosRes, coursesRes] = await Promise.all([
      db.collection('todos').where({ _openid: u._openid, date: today, completed: false }).limit(50).get(),
      db.collection('courses').where({ _openid: u._openid }).limit(200).get()
    ]);

    // 课程过滤规则在 lib/notify.js 里（纯函数，便于直接测单双周/周次逻辑）
    const todayCourses = notify.todayCoursesOf(coursesRes.data, week, wd);

    // 「地　点」{{thing10.DATA}}
    // 优先级：
    //   1) 有明确时间的待办的地点——用户是要去某个地方做某件事
    //   2) 第一门课的上课地点——没待办时，下一节课在哪也是当天最有用的位置信息
    // 两者都没有就留空，由 buildData **跳过**这个字段。
    // 跳过是安全的：实测本模板允许缺字段；反过来，往 thing 发空串会被微信
    // 判为参数不合法，那才会让整条消息失败。所以宁可少一个字段，不要发空值。
    const timedTodos = todosRes.data
      .filter((t) => t.place && t.time)
      .sort((a, b) => String(a.time).localeCompare(String(b.time)));
    const placeTodo = timedTodos[0] || todosRes.data.filter((t) => t.place)[0];
    const placeText = (placeTodo && placeTodo.place)
      || (todayCourses[0] && todayCourses[0].location)
      || '';

    // 「任务时长」{{short_thing50.DATA}}
    //
    // short_thing 类型比 thing 更严格（官方上限 5 个字），所以**不能**把
    // "今日待办 2 项；课程：高数、英语"这种长句塞进去，会被判参数不合法。
    //
    // 课程数据里只有"第几节"、没有钟点，算不出真实分钟数，
    // 所以填节次数（如「2节」「1-2节」），短而诚实——**不编造精确时长**。
    const firstCourse = todayCourses[0];
    const sectionCount = firstCourse && firstCourse.startSection && firstCourse.endSection
      ? Math.abs(firstCourse.endSection - firstCourse.startSection) + 1
      : 0;
    const durationText = sectionCount > 1 ? '共' + sectionCount + '节' : '1节';

    try {
      // 字段组装与发送统一在 lib/notify.js
      //
      // ⚠️ 只传本模板真实拥有的字段（date4 / thing10 / short_thing50）。
      //    模板里没有的字段名**一个都不能发**：buildData 会按 dataKeys 过滤，
      //    但 values 里多余的键会被忽略——真正会出事的是在 dataKeys 里多配，
      //    那会往微信发一个模板不认识的字段名，整条消息 47003。
      await notify.send(cloud, {
        touser: u._openid,
        templateId: config.templateId,
        page: 'pages/index/index',
        dataKeys: config.dataKeys,
        values: {
          date: today,
          place: placeText
        },
        // 模板里不在标准字段内的：{{short_thing50.DATA}} 任务时长
        extras: config.extraKeys
          ? { [config.extraKeys.duration]: durationText }
          : undefined
      });
      sent++;
    } catch (e) {
      // 分类失败原因。"没有授权额度"是**正常状态**（一次性订阅，发一条消耗一次），
      // 不是系统故障；只有分类之后才能区分该引导用户重新授权、还是该去查配置。
      const info = notify.describeError(e);
      failed++;
      failures.push({ kind: info.kind, errCode: info.errCode });
      console.error('每日摘要发送失败', u._openid, info.kind, info.errCode, info.raw);

      if (info.kind === 'no-quota') {
        // 额度问题：回滚标记，等用户重新授权后下次扫描还能发。
        // 其它类型（模板配置错、页面不存在）重试也没用，保留标记避免每 10 分钟刷一次日志。
        try {
          await db.collection('users').doc(u._id).update({
            data: { lastSummaryDate: _.remove() }
          });
        } catch (e2) {
          console.error('dailySummary 回滚标记失败', u._id, e2 && (e2.errMsg || e2.message));
        }
      }
    }
  }

  // 汇总失败分类：线上排查时一眼能看出是"没授权"还是"模板配错了"
  const summary = { sent: sent, failed: failed };
  if (failures.length) summary.failures = failures;
  console.log('dailySummary 完成', JSON.stringify(summary));
  return summary;
};
